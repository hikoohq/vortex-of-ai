import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { failedPrecondition } from "@hikoo-core/ai-law-contracts";
import { waitForDaemonLockRelease } from "@hikoo-core/ai-throne-runtime";
import {
  SerialQueue, isPathWithin, isProcessAlive, readJsonFile, resolveElectronNodeExecPath,
  resolveOuterMacAppBundlePath, unpackedPath, writeJsonAtomic,
} from "@hikoo-core/ai-tide-core";

const exec = promisify(execFile);
type CommandError = { code?: number | string; stderr?: string };
const isMissingLaunchAgent = ({ code, stderr }: CommandError) =>
  code === 3 || code === 113 || /Could not find (?:specified )?service|No such process/i.test(stderr ?? "");
const defaultExitTimeoutMs = 15_000;
const defaultPollMs = 50;
const daemonStillStopping = () => failedPrecondition("Hikoo 后台服务仍在退出，请稍后重试。", { code: "DAEMON_STOPPING" });
const validPid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
const xml = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!,
  );
const unitArg = (s: string) =>
  '"' + s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$") + '"';

const serviceLabel = (home: string) => "com.hikoohq.throne." + createHash("sha256").update(home).digest("hex").slice(0, 12);
const labelPattern = /^com\.hikoohq\.throne\.[0-9a-f]{12}$/;
const defaultHome = () => join(homedir(), ".hikoo");
const agentsDir = () => join(homedir(), "Library", "LaunchAgents");
const jobDomain = () => "gui/" + process.getuid!();
const temporaryMacExecutable = (path: string) => path.startsWith("/Volumes/") || path.includes("/AppTranslocation/");
const absent = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  return undefined;
};
const canonical = (path: string) => realpath(path).catch(absent);
async function checkedAgentsDir() {
  const path = agentsDir();
  const entry = await lstat(path).catch(absent);
  if (!entry) return;
  if (entry.isDirectory()) {
    const resolved = await realpath(path);
    if (isPathWithin(join(await realpath(homedir()), "Library"), resolved)) return resolved;
  }
  throw failedPrecondition("后台服务目录已重定向。请检查用户 Library 下的 LaunchAgents。");
}
const temporaryRoots = async () =>
  (await Promise.all(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()].map(canonical))).filter(root => root !== undefined);

export async function isAutostartAllowed(home: string, env = process.env, platform = process.platform) {
  if (env.HIKOO_NO_LAUNCH_AGENT === "1" || env.HIKOO_DISABLE_AUTOSTART === "1") return false;
  const actual = await canonical(home);
  return actual !== undefined &&
    (platform !== "darwin" || actual === await canonical(defaultHome())) &&
    !(await temporaryRoots()).some(root => isPathWithin(root, actual));
}

type ProcessExitOptions = { timeoutMs?: number; pollMs?: number; isProcessAlive?: typeof isProcessAlive };
type AutostartOptions = Pick<ProcessExitOptions, "pollMs" | "isProcessAlive"> & { lockGraceMs?: number; exitTimeoutMs?: number };

async function waitUntil(check: () => boolean | Promise<boolean>, deadline: number, pollMs: number): Promise<boolean> {
  for (;;) {
    if (await check()) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(pollMs, remaining));
  }
}

export function waitForProcessExit(pid: number, {
  timeoutMs = defaultExitTimeoutMs, pollMs = defaultPollMs, isProcessAlive: alive = isProcessAlive,
}: ProcessExitOptions = {}): Promise<boolean> {
  return waitUntil(() => !alive(pid), performance.now() + timeoutMs, pollMs);
}

export async function waitForDaemonRestartExit(lockFile: string, {
  expectedPid, expectedToken, managedAutostart, lockTimeoutMs = 15_000, exitTimeoutMs = defaultExitTimeoutMs,
  pollMs = defaultPollMs, isProcessAlive: alive = isProcessAlive, waitForLockRelease = waitForDaemonLockRelease,
}: Pick<ProcessExitOptions, "pollMs" | "isProcessAlive"> & {
  expectedPid?: number;
  expectedToken?: string;
  managedAutostart?: Pick<DesktopAutostart, "waitForManagedExit">;
  lockTimeoutMs?: number;
  exitTimeoutMs?: number;
  waitForLockRelease?: typeof waitForDaemonLockRelease;
} = {}): Promise<{ released: boolean; exited: boolean }> {
  const released = await waitForLockRelease(lockFile, { expectedPid, expectedToken, timeoutMs: lockTimeoutMs, pollMs });
  if (!released) return { released, exited: false };
  if (!validPid(expectedPid)) return { released, exited: true };
  const options = { timeoutMs: exitTimeoutMs, pollMs };
  const exited = managedAutostart
    ? await managedAutostart.waitForManagedExit(expectedPid, options)
    : await waitForProcessExit(expectedPid, { ...options, isProcessAlive: alive });
  return { released, exited };
}

export interface BackgroundServiceEntry {
  label: string;
  plistPath: string;
  home?: string;
  state: "current" | "stale" | "protected";
  removable: boolean;
  reason?: string;
}
export interface BackgroundServicesListResult { supported: boolean; services: BackgroundServiceEntry[] }
export interface BackgroundServicesRemoveResult { removed: string[]; skipped: { label: string; reason: string }[] }

export class DesktopAutostart {
  private readonly queue = new SerialQueue();
  private readonly label: string;
  private readonly state: string;
  constructor(
    private readonly home: string,
    private readonly executable: string,
    private readonly command: (file: string, args: string[]) => Promise<{ stdout: string }> = exec,
    private readonly platform = process.platform,
    private readonly options: AutostartOptions = {},
  ) {
    this.label = serviceLabel(home);
    this.state = join(home, "desktop", "autostart.json");
  }
  async allowed() {
    if (!await isAutostartAllowed(this.home, process.env, this.platform)) return false;
    if (this.platform !== "darwin") return true;
    return !temporaryMacExecutable(this.executable) &&
      !temporaryMacExecutable(await canonical(this.executable) ?? this.executable);
  }
  private async preferenceEnabled() {
    return (await readJsonFile(this.state, { enabled: true })).enabled;
  }
  async enabled() {
    return await this.allowed() && await this.preferenceEnabled();
  }
  async waitForManagedExit(expectedPid?: number, {
    timeoutMs = this.options.exitTimeoutMs ?? defaultExitTimeoutMs, pollMs = this.options.pollMs ?? defaultPollMs,
  }: Pick<ProcessExitOptions, "timeoutMs" | "pollMs"> = {}): Promise<boolean> {
    if (!validPid(expectedPid)) return true;
    const deadline = performance.now() + timeoutMs;
    if (!await waitForProcessExit(expectedPid, { timeoutMs, pollMs, isProcessAlive: this.options.isProcessAlive })) return false;
    if (this.platform !== "darwin" || !await this.enabled()) return true;
    if (deadline <= performance.now()) return false;
    return waitUntil(() => this.listLaunchAgent().then(job => job?.pid !== expectedPid, () => false), deadline, pollMs);
  }

  ensure() {
    return this.queue.run(async () => { if (await this.enabled()) await this.apply(true); });
  }
  set(enabled: boolean) {
    return this.queue.run(async () => {
      if (!await this.allowed()) return;
      await this.apply(enabled);
      await writeJsonAtomic(this.state, { enabled });
    });
  }

  /** Returns false when this home has no service to stop. Other command failures propagate. */
  stopManagedService(): Promise<boolean> {
    return this.queue.run(async () => {
      if (!await isAutostartAllowed(this.home, process.env, this.platform)) return false;
      if (this.platform === "darwin") return this.bootout(this.label);
      if (this.platform === "linux") {
        try {
          await this.command("systemctl", ["--user", "stop", this.label + ".service"]);
          return true;
        } catch (error) {
          const { code, stderr } = error as CommandError;
          if (code === "ENOENT" || code === 5 || /Unit \S+ (?:not loaded|not found)\.\s*$/.test(stderr ?? "")) return false;
          throw error;
        }
      }
      if (this.platform === "win32") return this.endTask();
      return false;
    });
  }

  refreshService(): Promise<void> {
    return this.queue.run(async () => { if (await this.enabled()) await this.apply(true, true); });
  }

  /** Starts the existing definition, preserving the executable registered by the main app. */
  resumeManagedService(): Promise<boolean> {
    return this.queue.run(async () => {
      if (!await isAutostartAllowed(this.home, process.env, this.platform) || !await this.preferenceEnabled()) return false;
      if (this.platform === "darwin") {
        const directory = await checkedAgentsDir();
        if (!directory) return false;
        const plist = join(directory, this.label + ".plist");
        if (!(await lstat(plist).catch(absent))?.isFile()) return false;
        await this.command("launchctl", ["bootstrap", jobDomain(), plist]);
      } else if (this.platform === "linux") {
        await this.command("systemctl", ["--user", "start", this.label + ".service"]);
      } else if (this.platform === "win32") {
        await this.command("schtasks.exe", ["/Run", "/TN", this.label]);
      } else return false;
      return true;
    });
  }

  private async bootout(label: string): Promise<boolean> {
    try {
      await this.command("launchctl", ["bootout", jobDomain() + "/" + label]);
      return true;
    } catch (error) {
      if (isMissingLaunchAgent(error as CommandError)) return false;
      throw error;
    }
  }

  private async endTask(): Promise<boolean> {
    try {
      await this.command("schtasks.exe", ["/End", "/TN", this.label, "/HRESULT"]);
      return true;
    } catch (error) {
      const { code } = error as CommandError;
      if (typeof code === "number" && [0x80070002, 0x8004130b].includes(code >>> 0)) return false;
      throw error;
    }
  }

  private async serviceContext() {
    const [{ stdout }, defaultPath, temporary] = await Promise.all([
      this.command("launchctl", ["list"]), canonical(defaultHome()), temporaryRoots(),
    ]);
    const running = new Set(stdout.split("\n").flatMap(line => {
      const [pid, , label] = line.trim().split(/\s+/);
      return /^[1-9]\d*$/.test(pid) && labelPattern.test(label) ? [label] : [];
    }));
    return { running, defaultPath, temporary };
  }

  private async service(directory: string, label: string, context: Awaited<ReturnType<DesktopAutostart["serviceContext"]>>) {
    const plistPath = join(directory, label + ".plist");
    let home: string | undefined;
    const row = (state: BackgroundServiceEntry["state"], reason: string): BackgroundServiceEntry =>
      ({ label, plistPath, ...(home && { home }), state, removable: state === "stale", reason });
    if (label === this.label) {
      home = this.home;
      return row("current", "当前活跃主服务");
    }
    try {
      if (!(await lstat(plistPath)).isFile()) return row("protected", "无法确认归属");
      const { stdout } = await this.command("plutil", ["-convert", "json", "-o", "-", plistPath]);
      const { Label, ProgramArguments: args } = JSON.parse(stdout);
      if (Label !== label || !Array.isArray(args) || !args.includes("--throne-service") || !args.includes("--hikoo-home"))
        return row("protected", "无法确认归属");
      const path = args[args.indexOf("--hikoo-home") + 1];
      if (typeof path !== "string" || !isAbsolute(path)) return row("protected", "无法确认归属");
      home = path;
      if (serviceLabel(home) !== label) return row("protected", "后台服务标识与目录不一致");
      const actual = await canonical(home);
      if (actual === this.home) return row("current", "当前活跃主服务");
      if (home === defaultHome() || (actual && actual === context.defaultPath)) return row("protected", "默认主服务受保护");
      if (!actual) return row("stale", "目录已失效");
      if (context.temporary.some(root => isPathWithin(root, actual))) return row("stale", "临时测试残留");
      return context.running.has(label) ? row("protected", "其他运行中实例") : row("stale", "历史残留");
    } catch {
      return row("protected", "无法确认归属");
    }
  }

  async listBackgroundServices(): Promise<BackgroundServicesListResult> {
    if (this.platform !== "darwin") return { supported: false, services: [] };
    const directory = await checkedAgentsDir();
    if (!directory) return { supported: true, services: [] };
    const names = await readdir(directory).catch(absent) ?? [];
    const labels = names.filter(name => name.endsWith(".plist")).map(name => name.slice(0, -6)).filter(label => labelPattern.test(label));
    if (!labels.length) return { supported: true, services: [] };
    const context = await this.serviceContext();
    return { supported: true, services: await Promise.all(labels.sort().map(label => this.service(directory, label, context))) };
  }

  removeBackgroundServices(labels: string[]): Promise<BackgroundServicesRemoveResult> {
    return this.queue.run(async () => {
      const result: BackgroundServicesRemoveResult = { removed: [], skipped: [] };
      if (this.platform !== "darwin" || !labels.length) return result;
      const directory = await checkedAgentsDir();
      if (!directory) return { ...result, skipped: [...new Set(labels)].map(label => ({ label, reason: "后台服务目录不存在" })) };
      const context = await this.serviceContext();
      for (const label of new Set(labels)) {
        if (!labelPattern.test(label)) { result.skipped.push({ label, reason: "后台服务标识无效" }); continue; }
        const row = await this.service(directory, label, context);
        if (!row.removable) { result.skipped.push({ label, reason: row.reason! }); continue; }
        try {
          await this.bootout(label);
          if (await checkedAgentsDir() !== directory) throw Error("后台服务目录已变化");
          await rm(row.plistPath, { force: true });
          result.removed.push(label);
        } catch {
          result.skipped.push({ label, reason: "清理失败，请刷新后重试" });
        }
      }
      return result;
    });
  }
  private async put(path: string, content: string) {
    try {
      if ((await readFile(path, "utf8")) === content) return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(tmp, content, { mode: 0o600 });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
    return true;
  }
  private async serviceEntry() {
    const executableDir = dirname(this.executable);
    const bundle = this.platform === "darwin" ? resolveOuterMacAppBundlePath(this.executable) : undefined;
    const resources = this.platform === "darwin"
      ? join(bundle ? join(bundle, "Contents") : dirname(executableDir), "Resources")
      : join(executableDir, "resources");
    const packaged = join(resources, "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "service-entry.mjs");
    if ((await stat(packaged).catch(absent))?.isFile()) return packaged;
    return unpackedPath(fileURLToPath(new URL("./service-entry.mjs", import.meta.resolve("@hikoo-core/ai-throne-runtime"))));
  }

  private async waitForStoppedDaemon(expectedPid?: number) {
    const { exitTimeoutMs = defaultExitTimeoutMs, pollMs = defaultPollMs, isProcessAlive: alive = isProcessAlive } = this.options;
    const lock = join(this.home, "runtime", "daemon.lock");
    const deadline = performance.now() + exitTimeoutMs;
    if (!await waitForDaemonLockRelease(lock, { timeoutMs: exitTimeoutMs, pollMs, expectedPid, isProcessAlive: alive }))
      throw daemonStillStopping();
    if (validPid(expectedPid) && !await waitForProcessExit(expectedPid, {
      timeoutMs: Math.max(0, deadline - performance.now()), pollMs, isProcessAlive: alive,
    })) throw daemonStillStopping();
  }

  private async listLaunchAgent(label = this.label): Promise<{ pid?: number } | undefined> {
    try {
      const { stdout } = await this.command("launchctl", ["list", label]);
      const pid = /^\s*"PID"\s*=\s*([1-9]\d*);/m.exec(stdout)?.[1];
      return { pid: pid === undefined ? undefined : Number(pid) };
    } catch (error) {
      if (!isMissingLaunchAgent(error as CommandError)) throw error;
    }
  }

  private async cleanupSameHomeLaunchAgents(): Promise<void> {
    const directory = await checkedAgentsDir();
    if (!directory) return;
    const names = await readdir(directory).catch(absent) ?? [];
    const candidates = names
      .filter(name => name.endsWith(".plist"))
      .map(name => name.slice(0, -6))
      .filter(label => labelPattern.test(label) && label !== this.label)
      .sort();
    if (!candidates.length) return;
    const selfHome = await canonical(this.home) ?? this.home;
    for (const otherLabel of candidates) {
      const otherPlist = join(directory, otherLabel + ".plist");
      try {
        if (!(await lstat(otherPlist).catch(absent))?.isFile()) continue;
        const { stdout } = await this.command("plutil", ["-convert", "json", "-o", "-", otherPlist]);
        const parsed = JSON.parse(stdout) as { Label?: unknown; ProgramArguments?: unknown };
        const args = parsed?.ProgramArguments;
        if (
          parsed?.Label !== otherLabel ||
          !Array.isArray(args) ||
          !args.includes("--throne-service") ||
          !args.includes("--hikoo-home")
        ) continue;
        const rawHome = args[args.indexOf("--hikoo-home") + 1];
        if (typeof rawHome !== "string" || !isAbsolute(rawHome)) continue;
        const resolvedHome = rawHome === this.home ? selfHome : await canonical(rawHome);
        if (resolvedHome !== selfHome) continue;
        const loaded = await this.listLaunchAgent(otherLabel).catch(() => undefined);
        const lockPid = loaded?.pid !== undefined ? await this.readRuntimePid("daemon.lock") : undefined;
        const alive = this.options.isProcessAlive ?? isProcessAlive;
        if (loaded?.pid !== undefined && lockPid === loaded.pid && alive(loaded.pid)) continue;
        const booted = await this.bootout(otherLabel);
        if (booted && loaded?.pid !== undefined) await this.waitForStoppedDaemon(loaded.pid);
        if (await checkedAgentsDir() !== directory) return;
        await rm(otherPlist, { force: true });
      } catch {
        // Keep the residual plist if bootout/plutil fails so primary startup is not blocked.
      }
    }
  }

  private async readRuntimePid(name: string) {
    const record = await readJsonFile<{ pid?: unknown }>(join(this.home, "runtime", name)).catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
      return undefined;
    });
    return validPid(record?.pid) ? record.pid : undefined;
  }

  private async ensureLaunchAgent(file: string) {
    const { isProcessAlive: alive = isProcessAlive, lockGraceMs = 5_000, exitTimeoutMs = defaultExitTimeoutMs,
      pollMs = defaultPollMs } = this.options;
    let loaded = await this.listLaunchAgent();
    const deadline = performance.now() + lockGraceMs;
    while (loaded?.pid !== undefined) {
      const { pid } = loaded;
      const lockPid = await this.readRuntimePid("daemon.lock");
      const running = alive(pid);
      if (running && lockPid === pid && await this.readRuntimePid("daemon.json") === pid) return;

      const expired = performance.now() >= deadline;
      if (!running || expired || (lockPid !== undefined && alive(lockPid))) {
        const current = await this.listLaunchAgent();
        if (current?.pid !== pid) {
          loaded = current;
          continue;
        }
        if (expired) {
          const owner = await this.readRuntimePid("daemon.lock");
          if (owner !== undefined && alive(owner)) return;
          await this.bootout(this.label);
          if (!await waitForProcessExit(pid, { timeoutMs: exitTimeoutMs, pollMs, isProcessAlive: alive }))
            throw daemonStillStopping();
          loaded = undefined;
          break;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) await delay(Math.min(pollMs, remaining));
    }

    const domain = jobDomain();
    if (loaded) {
      try {
        await this.command("launchctl", ["kickstart", domain + "/" + this.label]);
        return;
      } catch (error) {
        if (!isMissingLaunchAgent(error as CommandError)) throw error;
      }
    }
    await this.command("launchctl", ["bootstrap", domain, file]);
  }

  private async apply(enabled: boolean, refresh = false) {
    const args = enabled
      ? [resolveElectronNodeExecPath(this.executable, { platform: this.platform }), await this.serviceEntry(), "--throne-service", "--hikoo-home", this.home]
      : [];
    if (process.env.HIKOO_PRIVATE_HOME) args.push("--hikoo-private-home", process.env.HIKOO_PRIVATE_HOME);
    if (this.platform === "darwin") {
      const file = join(agentsDir(), this.label + ".plist"),
        domain = jobDomain(),
        job = domain + "/" + this.label;
      if (!enabled) {
        await this.command("launchctl", ["disable", job]);
        return;
      }
      await this.cleanupSameHomeLaunchAgents();
      const changed = await this.put(
        file,
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>' +
          this.label +
          "</string><key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string>" +
          "</dict><key>ProgramArguments</key><array>" +
          args.map((s) => "<string>" + xml(s) + "</string>").join("") +
          "</array><key>RunAtLoad</key><true/><key>ExitTimeOut</key><integer>8</integer>" +
          "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>",
      );
      await this.command("launchctl", ["enable", job]);
      if (!changed && !refresh) return this.ensureLaunchAgent(file);
      const loaded = await this.listLaunchAgent().catch(() => undefined);
      if (loaded) {
        const alive = this.options.isProcessAlive ?? isProcessAlive;
        const owner = loaded.pid === undefined ? undefined : await this.readRuntimePid("daemon.lock");
        const current = await this.listLaunchAgent().catch(() => undefined);
        if (current?.pid !== loaded.pid || (owner !== undefined && owner !== loaded.pid && alive(owner))) {
          return this.ensureLaunchAgent(file);
        }
        if (await this.bootout(this.label) && loaded.pid !== undefined) await this.waitForStoppedDaemon(loaded.pid);
      }
      await this.command("launchctl", ["bootstrap", domain, file]);
    } else if (this.platform === "linux") {
      const name = this.label + ".service",
        file = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", name);
      if (!enabled) {
        await this.command("systemctl", ["--user", "disable", name]);
        return;
      }
      const changed = await this.put(
        file,
        "[Unit]\nDescription=Hikoo Throne\n[Service]\nEnvironment=ELECTRON_RUN_AS_NODE=1\nExecStart=" +
          args.map(unitArg).join(" ") +
          "\nRestart=on-failure\nRestartSec=3\n[Install]\nWantedBy=default.target\n",
      );
      if (changed || refresh) {
        await this.command("systemctl", ["--user", "daemon-reload"]);
        await this.command("systemctl", ["--user", "enable", name]);
        await this.command("systemctl", ["--user", "restart", name]);
      } else await this.command("systemctl", ["--user", "enable", "--now", name]);
    } else if (this.platform === "win32") {
      if (!enabled) {
        await this.command("schtasks.exe", ["/Change", "/TN", this.label, "/Disable"]);
        return;
      }
      const taskArgs = args
        .slice(1)
        .map((s) => '"' + s.replace(/(\\+)$/g, "$1$1") + '"')
        .join(" ");
      const principal = xml(
        process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" + userInfo().username : userInfo().username,
      );
      const task =
        '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><UserId>' +
        principal +
        '</UserId></LogonTrigger></Triggers><Principals><Principal id="owner"><UserId>' +
        principal +
        '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings><Actions Context="owner"><Exec><Command>' +
        xml(this.executable) +
        "</Command><Arguments>" +
        xml(taskArgs) +
        "</Arguments></Exec></Actions></Task>";
      const f = join(this.home, "desktop", "autostart-task.xml");
      const changed = task !== await readFile(f, "utf8").catch(absent);
      const reload = changed || refresh;
      if (reload && await this.endTask()) await this.waitForStoppedDaemon();
      if (changed) await this.put(f, task);
      const exists = !reload && await this.command("schtasks.exe", ["/Query", "/TN", this.label]).then(
        () => true,
        () => false,
      );
      if (!exists) await this.command("schtasks.exe", ["/Create", "/F", "/TN", this.label, "/XML", f]);
      await this.command("schtasks.exe", ["/Change", "/TN", this.label, "/Enable"]);
      await this.command("schtasks.exe", ["/Run", "/TN", this.label]);
    } else throw Error("Unsupported desktop platform.");
  }
}
