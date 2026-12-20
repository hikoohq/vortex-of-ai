import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open, readFile, realpath, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { ThroneClient, protocolMajor, servicePaths, waitForDaemonLockRelease } from "@hikoo-core/ai-throne-runtime";

export interface DaemonRecoveryResult {
  status: "recovered" | "cleaned-stale" | "refused" | "failed";
  stoppedPids: number[];
  refusedPids?: Array<{ pid: number; reason: string }>;
  reason?: string;
  message: string;
}

export interface NewerDaemonInspection {
  allowSwitch: boolean;
  protocolMismatch: boolean;
  protocol?: number;
  daemonVersion?: string;
}

export interface DaemonControlClient {
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    options?: { reconnect?: boolean },
  ): Promise<T>;
  close(): void;
}

export interface GracefulShutdownAndRecoverOptions extends RecoverIncompatibleDaemonOptions {
  connectControl?: (home: string) => Promise<DaemonControlClient>;
  waitForLockRelease?: typeof waitForDaemonLockRelease;
  gracefulTimeoutMs?: number;
  enforceProtocolMajor?: boolean;
}

export interface ShutdownDaemonAndManagedServiceOptions {
  lockFile: string;
  client?: Pick<DaemonControlClient, "request" | "close"> | null;
  stopManagedService?: () => Promise<boolean>;
  waitForLockRelease?: typeof waitForDaemonLockRelease;
  lockTimeoutMs?: number;
}

interface ProcessSnapshot {
  uid?: number;
  ownedByCurrentWindowsUser?: boolean;
  startedAt: string;
  commandLine: string;
  executable?: string;
}

export interface RecoverIncompatibleDaemonOptions {
  home: string;
  stopManagedService?: () => Promise<boolean>;
  platform?: NodeJS.Platform;
  currentUid?: number;
  currentPid?: number;
  inspectProcess?: (pid: number) => Promise<ProcessSnapshot | undefined>;
  killProcess?: (pid: number, signal: 0 | "SIGTERM" | "SIGKILL") => void;
  isEndpointAlive?: (endpoint: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

class RecoveryRefused extends Error {
  constructor(message: string, readonly pid?: number) { super(message); }
}

const exec = promisify(execFile);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function processExists(pid: number, signal: NonNullable<RecoverIncompatibleDaemonOptions["killProcess"]>) {
  try {
    signal(pid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function parsePsRow(pid: number, output: string) {
  const row = /^\s*(\d+)\s+(\d+)\s+(\S+)(?: +(.*))?$/.exec(output.replace(/\r?\n$/, ""));
  if (!row || Number(row[1]) !== pid) throw Error("无法识别进程检查结果。");
  return { uid: Number(row[2]), state: row[3], rest: row[4] ?? "" };
}

/** @internal Shared by the Darwin inspector and tests using native ps output. */
export function parseDarwinProcess(pid: number, commandRow: string, commRow: string): ProcessSnapshot | undefined {
  const { uid, state, rest } = parsePsRow(pid, commandRow);
  if (state.startsWith("Z")) return;
  const match = /^(\S+ +\S+ +\d{1,2} +\d{2}:\d{2}:\d{2} +\d{4}) +(.+)$/.exec(rest);
  const executable = commRow.replace(/\r?\n$/, "");
  if (!match || !executable || (match[2] !== executable && !match[2].startsWith(executable + " ")))
    throw Error("无法从进程检查结果确认启动参数。");
  return { uid, startedAt: match[1], executable, commandLine: match[2].slice(executable.length + 1) };
}

/** @internal Inspects a PID without sending it a termination signal. */
export async function inspectDaemonProcess(platform: NodeJS.Platform, pid: number): Promise<ProcessSnapshot | undefined> {
  if (platform === "win32") {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
      "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8",
      "$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = " + pid + "'",
      "if ($null -eq $p) { 'null'; exit }",
      "$owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid",
      "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      "@{ ownedByCurrentWindowsUser = ($owner.ReturnValue -eq 0 -and $owner.Sid -eq $me);" +
        " startedAt = $p.CreationDate.ToUniversalTime().Ticks.ToString();" +
        " commandLine = $p.CommandLine } | ConvertTo-Json -Compress",
    ].join("; ")], { timeout: 3000, windowsHide: true });
    return JSON.parse(stdout) ?? undefined;
  }
  if (platform !== "linux" && platform !== "darwin") throw Error("当前系统无法核验后台服务进程。");

  const procStat = "/proc/" + pid + "/stat";
  try {
    // Linux exposes an unambiguous argv and a start time in ticks.
    const statStart = async () => {
      const raw = await readFile(procStat, "utf8");
      return raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
    };
    const ps = (format: string) => exec("/bin/ps", ["-ww", "-o", format, "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 2000,
    }).then(result => result.stdout);
    if (platform === "darwin") {
      const commandRow = await ps("pid=,uid=,state=,lstart=,command=");
      if (parsePsRow(pid, commandRow).state.startsWith("Z")) return;
      // Only the last ps column preserves the full executable path.
      return parseDarwinProcess(pid, commandRow, await ps("comm="));
    }
    const startedAt = await statStart();
    const { uid, state } = parsePsRow(pid, await ps("pid=,uid=,state="));
    if (state.startsWith("Z")) return;
    const commandLine = await readFile("/proc/" + pid + "/cmdline", "utf8");
    if (!startedAt || startedAt !== await statStart()) throw Error("进程在检查期间发生变化。");
    return { uid, startedAt, commandLine };
  } catch (error) {
    if (!processExists(pid, process.kill)) return;
    throw error;
  }
}

function windowsArguments(line: string): string[] {
  const args: string[] = [];
  let value = "";
  let quoted = false;
  let inArgument = false;
  for (const part of line.match(/\\*"|[ \t]+|[^"\\ \t]+|\\+/g) ?? []) {
    if (part.endsWith('"')) {
      const backslashes = part.length - 1;
      value += "\\".repeat(Math.floor(backslashes / 2));
      if (backslashes % 2) value += '"';
      else quoted = !quoted;
      inArgument = true;
    } else if (!quoted && /^[ \t]/.test(part)) {
      if (inArgument) args.push(value);
      value = "";
      inArgument = false;
    } else {
      value += part;
      inArgument = true;
    }
  }
  if (inArgument) args.push(value);
  return quoted ? [] : args;
}

function processArguments(platform: NodeJS.Platform, snapshot: ProcessSnapshot): string[] {
  if (typeof snapshot.commandLine !== "string" || snapshot.commandLine.includes("\uFFFD")) return [];
  if (platform === "linux") return snapshot.commandLine.endsWith("\0") ? snapshot.commandLine.slice(0, -1).split("\0") : [];
  if (platform === "win32") return windowsArguments(snapshot.commandLine);
  if (!snapshot.executable) return [];
  // ps flattens arguments. Split only at flags and keep spaces inside paths.
  return [snapshot.executable, ...snapshot.commandLine.split(/ (?=--)/).flatMap(part => {
    const separator = part.indexOf(" ");
    return part.startsWith("--") && separator !== -1
      ? [part.slice(0, separator), part.slice(separator + 1)] : [part];
  })];
}

async function verifyProcess(
  pid: number,
  platform: NodeJS.Platform,
  currentUid: number | undefined,
  inspect: NonNullable<RecoverIncompatibleDaemonOptions["inspectProcess"]>,
  home: string,
  previous?: ProcessSnapshot,
) {
  const snapshot = await inspect(pid).catch(() => {
    throw new RecoveryRefused("无法读取进程归属或启动参数。", pid);
  });
  if (!snapshot) return;
  if (typeof snapshot.startedAt !== "string" || !snapshot.startedAt || (previous && snapshot.startedAt !== previous.startedAt))
    throw new RecoveryRefused("进程启动身份已变化或无法确认。", pid);
  const owned = platform === "win32" ? snapshot.ownedByCurrentWindowsUser === true
    : currentUid !== undefined && snapshot.uid === currentUid;
  if (!owned) throw new RecoveryRefused("进程不属于当前用户。", pid);

  const path = platform === "win32" ? win32 : posix;
  const [executable, entry, ...rest] = processArguments(platform, snapshot);
  const direct = entry && path.isAbsolute(entry) && ["daemon-entry.mjs", "service-entry.mjs"].includes(path.basename(entry)) &&
    path.basename(path.dirname(entry)) === "dist" && path.basename(path.dirname(path.dirname(entry))) === "ai-throne-runtime";
  const packaged = executable && /^hikoo(?:\.exe)?$/i.test(path.basename(executable)) && entry === "--throne-service";
  if (!executable || (!direct && !packaged)) throw new RecoveryRefused("无法确认进程入口属于 Hikoo 后台服务。", pid);
  const args = direct && rest[0] === "--throne-service" ? rest.slice(1) : rest;
  const [flag, directory, privateFlag, privateDirectory] = args;
  if (flag !== "--hikoo-home" || !directory || directory.includes("\0") || !path.isAbsolute(directory) ||
      (args.length !== 2 && (args.length !== 4 || privateFlag !== "--hikoo-private-home" || !path.isAbsolute(privateDirectory))))
    throw new RecoveryRefused("无法确认进程的 --hikoo-home 启动参数。", pid);
  if (await realpath(directory).catch(() => undefined) !== home)
    throw new RecoveryRefused("进程的 --hikoo-home 与当前数据目录不一致或无法解析。", pid);
  if (previous && (previous.commandLine !== snapshot.commandLine || previous.executable !== snapshot.executable))
    throw new RecoveryRefused("进程启动参数已变化。", pid);
  return snapshot;
}

function probeEndpoint(endpoint: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Error("后台服务端点检查超时。"));
    }, 300);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(Error("无法确认后台服务端点是否已释放。", { cause: error }));
    });
  });
}

interface Artifact {
  path: string;
  socket?: boolean;
  stat?: Stats;
}

async function artifactStat(artifact: Artifact) {
  const stat = await lstat(artifact.path).catch(error => {
    if (!missing(error)) throw error;
  });
  if (stat && !(artifact.socket ? stat.isSocket() : stat.isFile()))
    throw new RecoveryRefused(basename(artifact.path) + " 不是预期的本地运行文件。");
  return stat || undefined;
}

function sameFile(first: Stats | undefined, second: Stats) {
  return first?.dev === second.dev && first.ino === second.ino &&
    first.mtimeMs === second.mtimeMs && first.size === second.size;
}

async function unchanged(artifact: Artifact) {
  const current = await artifactStat(artifact);
  if (current && !sameFile(artifact.stat, current))
    throw new RecoveryRefused(basename(artifact.path) + " 在恢复期间发生变化。");
  return current;
}

async function readPid(artifact: Artifact): Promise<unknown> {
  if (!artifact.stat) return;
  const file = await open(artifact.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch(error => { if (!missing(error)) throw error; });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !sameFile(artifact.stat, stat))
      throw new RecoveryRefused(basename(artifact.path) + " 在读取前发生变化。");
    const raw = await file.readFile("utf8");
    try { return JSON.parse(raw)?.pid; } catch { return; }
  } finally { await file.close(); }
}

export async function recoverIncompatibleDaemon(options: RecoverIncompatibleDaemonOptions): Promise<DaemonRecoveryResult> {
  const stoppedPids: number[] = [];
  const { platform = process.platform, currentUid = process.getuid?.(), currentPid = process.pid,
    inspectProcess: inspect = pid => inspectDaemonProcess(platform, pid), killProcess: signal = process.kill,
    isEndpointAlive = probeEndpoint, now = () => performance.now(), sleep = delay } = options;
  try {
    const paths = await servicePaths(options.home);
    const lock: Artifact = { path: paths.lock };
    const discovery: Artifact = { path: paths.discovery };
    const artifacts: Artifact[] = [{ path: paths.hostToken }, discovery];
    if (platform !== "win32") artifacts.push({ path: paths.endpoint, socket: true });
    artifacts.push(lock); // Keep the lock until the other stale files are gone.
    for (const artifact of artifacts) artifact.stat = await artifactStat(artifact);

    const lockPid = await readPid(lock);
    const candidates = new Map<number, ProcessSnapshot>();
    for (const pid of new Set([lockPid, await readPid(discovery)])) {
      if (pid === undefined) continue;
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fff_ffff || pid === currentPid)
        throw new RecoveryRefused("运行文件中的进程 ID 无效，无法安全恢复。", typeof pid === "number" ? pid : undefined);
      const snapshot = await verifyProcess(pid, platform, currentUid, inspect, paths.home);
      if (snapshot) candidates.set(pid, snapshot);
    }

    const markExited = (pid: number) => {
      candidates.delete(pid);
      stoppedPids.push(pid);
    };
    const send = async (kind: "SIGTERM" | "SIGKILL") => {
      for (const [pid, previous] of candidates) {
        if (!await verifyProcess(pid, platform, currentUid, inspect, paths.home, previous)) {
          markExited(pid);
          continue;
        }
        try { signal(pid, kind); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          markExited(pid);
        }
      }
    };
    const waitForExit = async (timeout: number) => {
      const deadline = now() + timeout;
      while (candidates.size) {
        for (const pid of candidates.keys()) {
          if (!processExists(pid, signal)) markExited(pid);
        }
        const remaining = deadline - now();
        if (!candidates.size || remaining <= 0) break;
        await sleep(Math.min(remaining, 100));
      }
    };

    if (lock.stat && lockPid === undefined && Date.now() - lock.stat.mtimeMs < 15_000)
      throw new RecoveryRefused("后台服务锁刚写入，可能有实例正在启动。");
    const hasCandidate = candidates.size !== 0;
    if (hasCandidate) {
      await Promise.all(artifacts.map(unchanged));
      await options.stopManagedService?.();
      await send("SIGTERM");
      await waitForExit(5000);
      if (candidates.size) {
        await send("SIGKILL");
        await waitForExit(1000);
      }
      if (candidates.size) throw Error("无法确认后台服务进程已退出。");
    }

    if (await isEndpointAlive(paths.endpoint)) {
      if (!hasCandidate) throw new RecoveryRefused("后台服务端点仍在监听，无法确认其进程归属。");
      throw Error("后台服务端点仍在监听，运行文件已保留。");
    }
    // Check the lock first so an intervening daemon startup preserves the other files.
    await unchanged(lock);
    for (const artifact of artifacts) {
      if (await unchanged(artifact)) await unlink(artifact.path).catch(error => { if (!missing(error)) throw error; });
    }
    return stoppedPids.length
      ? { status: "recovered", stoppedPids, message: "旧版后台服务已退出，可以重新连接 Hikoo。" }
      : { status: "cleaned-stale", stoppedPids, message: "已检查并清理陈旧的后台服务文件，可以重新连接 Hikoo。" };
  } catch (error) {
    const refused = error instanceof RecoveryRefused;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: refused ? "refused" : "failed",
      stoppedPids,
      ...(refused && error.pid !== undefined ? { refusedPids: [{ pid: error.pid, reason }] } : {}),
      reason,
      message: reason + " 如有托盘图标，请选择「退出 Hikoo 与后台服务」后重试；也可以查看启动日志。",
    };
  }
}

async function readLocalJsonNoFollow(path: string): Promise<{ missing: boolean; data?: Record<string, unknown> }> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch(error => {
      if (missing(error)) return undefined;
      throw error;
    });
  if (!file) return { missing: true };
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { missing: false };
    const parsed = JSON.parse(await file.readFile("utf8"));
    if (!parsed || typeof parsed !== "object") return { missing: false };
    return { missing: false, data: parsed as Record<string, unknown> };
  } catch {
    return { missing: false };
  } finally {
    await file.close();
  }
}

/** Checks discovery.json protocol major before offering a downgrade switch on DAEMON_VERSION_NEWER. */
export async function inspectNewerDaemonRecovery(home: string): Promise<NewerDaemonInspection> {
  const paths = await servicePaths(home);
  let record: { missing: boolean; data?: Record<string, unknown> };
  try {
    record = await readLocalJsonNoFollow(paths.discovery);
  } catch {
    return { allowSwitch: false, protocolMismatch: true };
  }
  if (record.missing) return { allowSwitch: true, protocolMismatch: false };
  const data = record.data;
  const protocol = typeof data?.protocol === "number" ? data.protocol : undefined;
  const daemonVersion = typeof data?.version === "string" && data.version.trim() ? data.version.trim() : undefined;
  if (protocol === undefined || protocol !== protocolMajor) {
    return {
      allowSwitch: false,
      protocolMismatch: true,
      ...(protocol !== undefined ? { protocol } : {}),
      ...(daemonVersion ? { daemonVersion } : {}),
    };
  }
  return {
    allowSwitch: true,
    protocolMismatch: false,
    protocol,
    ...(daemonVersion ? { daemonVersion } : {}),
  };
}

/**
 * Gracefully shuts down a same-protocol newer daemon via control IPC, boots out any managed
 * LaunchAgent/service, and falls back to recoverIncompatibleDaemon if the process or files linger.
 */
export async function gracefulShutdownAndRecoverDaemon(
  options: GracefulShutdownAndRecoverOptions,
): Promise<DaemonRecoveryResult> {
  if (options.enforceProtocolMajor !== false) {
    const inspection = await inspectNewerDaemonRecovery(options.home);
    if (!inspection.allowSwitch || inspection.protocolMismatch) {
      return {
        status: "refused",
        stoppedPids: [],
        reason: "后台服务协议主版本不兼容，无法自动降级切换。",
        message: "检测到跨主协议版本的 Hikoo 后台服务，无法自动降级切换。请使用新版 Hikoo 打开。",
      };
    }
  }

  const paths = await servicePaths(options.home);
  const lockRecord = await readLocalJsonNoFollow(paths.lock).catch(() => ({ missing: true, data: undefined }));
  const expectedPid = typeof lockRecord.data?.pid === "number" ? lockRecord.data.pid : undefined;
  const expectedToken = typeof lockRecord.data?.token === "string" ? lockRecord.data.token : undefined;
  const connectControl =
    options.connectControl ??
    ((targetHome: string) => ThroneClient.connect({ home: targetHome, role: "control", existingOnly: true }));
  const waitForLock = options.waitForLockRelease ?? waitForDaemonLockRelease;

  let gracefulStopped = false;
  try {
    const control = await connectControl(options.home);
    try {
      await control.request("daemon.shutdown", {}, 5_000, { reconnect: false });
    } finally {
      control.close();
    }
    gracefulStopped = await waitForLock(paths.lock, {
      ...(expectedPid !== undefined ? { expectedPid } : {}),
      ...(expectedToken !== undefined ? { expectedToken } : {}),
      timeoutMs: options.gracefulTimeoutMs ?? 3_000,
    });
  } catch {
    // Fall through to managed bootout + recoverIncompatibleDaemon.
  }

  let managedStopCalled = false;
  const stopManagedOnce = options.stopManagedService
    ? async () => {
        if (managedStopCalled) return false;
        managedStopCalled = true;
        return options.stopManagedService!();
      }
    : undefined;

  if (gracefulStopped && stopManagedOnce) {
    try {
      await stopManagedOnce();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        status: "failed",
        stoppedPids: [],
        reason,
        message: reason + " 如有托盘图标，请选择「退出 Hikoo 与后台服务」后重试；也可以查看启动日志。",
      };
    }
  }

  const recovery = await recoverIncompatibleDaemon({
    ...options,
    stopManagedService: stopManagedOnce,
  });

  if (recovery.status === "cleaned-stale" && !managedStopCalled && stopManagedOnce) {
    try {
      await stopManagedOnce();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        status: "failed",
        stoppedPids: recovery.stoppedPids,
        reason,
        message: reason + " 如有托盘图标，请选择「退出 Hikoo 与后台服务」后重试；也可以查看启动日志。",
      };
    }
  }

  return recovery;
}

/**
 * Full tray shutdown orchestration: requests daemon.shutdown, waits for daemon.lock release,
 * and stops/boots out the managed background service without changing autostart preferences.
 */
export async function shutdownDaemonAndManagedService(
  options: ShutdownDaemonAndManagedServiceOptions,
): Promise<{ lockReleased: boolean; stoppedManaged: boolean }> {
  const {
    lockFile,
    client,
    stopManagedService,
    waitForLockRelease = waitForDaemonLockRelease,
    lockTimeoutMs = 5_000,
  } = options;
  const lockRecord = await readLocalJsonNoFollow(lockFile).catch(() => ({ missing: true, data: undefined }));
  const expectedPid = typeof lockRecord.data?.pid === "number" ? lockRecord.data.pid : undefined;
  const expectedToken = typeof lockRecord.data?.token === "string" ? lockRecord.data.token : undefined;
  try {
    await client?.request("daemon.shutdown", {}, 5_000, { reconnect: false });
  } catch {}
  try {
    client?.close();
  } catch {}
  const lockReleased = await waitForLockRelease(lockFile, {
    ...(expectedPid !== undefined ? { expectedPid } : {}),
    ...(expectedToken !== undefined ? { expectedToken } : {}),
    timeoutMs: lockTimeoutMs,
  }).catch(() => false);
  let stoppedManaged = false;
  if (stopManagedService) {
    try {
      stoppedManaged = await stopManagedService();
    } catch {}
  }
  return { lockReleased, stoppedManaged };
}
