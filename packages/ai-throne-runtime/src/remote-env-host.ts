import { constants, type Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { failedPrecondition, forbidden, invalidArgument, isValidHikooId, notFound, REMOTE_ASSET_CHUNK_BYTES, REMOTE_ENV_ARTIFACT_MAX_BYTES,
  type DispatchBaselineManifest, type RemoteEnvCommandResult, type RemoteEnvTaskSummary, type RemoteExecutionPhase } from "@hikoo-core/ai-law-contracts";
import { probeWorkspaceSandbox, seatbeltExecutable, workspaceRelativePath } from "@hikoo-core/ai-scroll-spec";
import { buildIsolatedEnv, isPathWithin, KeyedSerialQueue, parseWithSchema, runProcess, z } from "@hikoo-core/ai-tide-core";
import type { RemoteDeviceLeaseTable } from "./remote-device-leases.js";
import { adbExecutable, warmAdbServer, type RemoteNodeCapabilities } from "./remote-node-capabilities.js";
import { manifestSchema, ownedRemoteDirectory, remoteRepoRelativePath, RemoteWorkspaceSync } from "./remote-workspace-sync.js";
import type { WakeInhibitor } from "./wake-inhibitor.js";

const id = z.string().refine(isValidHikooId);
const coordinates = z.object({ runId: z.string().uuid(), workspaceId: id, memberId: id });
const deviceIds = z.array(z.string().min(1).max(256)).max(32);
const taskSchema = coordinates.extend({
  callerScope: z.string().refine(value => isValidHikooId(value.startsWith("seat-") ? value.slice(5) : value)),
  workspaceName: z.string().max(256).optional(),
  memberName: z.string().max(256).optional(),
  hubAlias: z.string().max(256).optional(),
  command: z.string().min(1).max(16_384).refine(text => text.trim().length > 0 && !text.includes("\0")),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().positive().max(900_000).default(120_000),
  outputBytes: z.number().int().min(1024).max(256 * 1024).default(64 * 1024),
  deviceIds: deviceIds.default([]),
  artifactPaths: z.array(z.string().min(1)).max(4).default([]),
  repoIds: z.array(id),
});
type Task = z.infer<typeof taskSchema> & {
  connectionId: string; deviceId: string; root: string; cache: string; controller: AbortController;
  holderKey: string; hubHostId: string; heartbeat?: NodeJS.Timeout;
  done: Promise<void>; release(): void; timer?: NodeJS.Timeout; run?: Promise<RemoteEnvCommandResult>;
  summary?: RemoteEnvTaskSummary; manifest?: DispatchBaselineManifest;
  priorArtifacts?: (string | undefined)[];
  artifactVersions?: string[];
};
const mime = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"]]);
const inlineLimit = 2 * 1024 * 1024;
const chunkBytes = REMOTE_ASSET_CHUNK_BYTES;
const artifactOffset = z.number().int().nonnegative().lt(REMOTE_ENV_ARTIFACT_MAX_BYTES).multipleOf(chunkBytes);
const screenshot = z.strictObject({ dataBase64: z.string().min(1).max(4 * Math.ceil(inlineLimit / 3)),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]), name: z.string() });
const screenshotChunk = screenshot.extend({ offset: artifactOffset, totalBytes: z.number().int().positive().max(REMOTE_ENV_ARTIFACT_MAX_BYTES) });
const artifactVersion = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");

export async function collectRemoteArtifact(read: (offset: number) => Promise<unknown>) {
  const first = parseWithSchema(z.union([screenshotChunk, screenshot]).nullable(), await read(0));
  // Older hosts ignore offset and return the entire small screenshot.
  if (!first || !("offset" in first)) return first;
  const { totalBytes, mimeType, name } = first;
  const parts: Buffer[] = [];
  for (let offset = 0; offset < totalBytes; offset += chunkBytes) {
    const part = offset === 0 ? first : parseWithSchema(screenshotChunk, await read(offset));
    const bytes = Buffer.from(part.dataBase64, "base64");
    if (part.offset !== offset || part.totalBytes !== totalBytes || part.mimeType !== mimeType || part.name !== name ||
        bytes.length !== Math.min(chunkBytes, totalBytes - offset) || bytes.toString("base64") !== part.dataBase64)
      throw failedPrecondition("Invalid remote screenshot chunk.");
    parts.push(bytes);
  }
  return { dataBase64: Buffer.concat(parts).toString("base64"), mimeType, name };
}

const windowsJobPrefix = String.raw`try {
  Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class HikooBorrowJob {
  public static IntPtr Job;
  private const uint KillOnJobClose = 0x2000;
  private const int JobObjectExtendedLimitInformation = 9;

  [StructLayout(LayoutKind.Sequential)]
  private struct BasicLimits {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct ExtendedLimits {
    public BasicLimits BasicLimitInformation;
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  private static extern IntPtr GetCurrentProcess();

  public static void Bind() {
    Job = CreateJobObject(IntPtr.Zero, null);
    if (Job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    var limits = new ExtendedLimits();
    limits.BasicLimitInformation.LimitFlags = KillOnJobClose;
    if (!SetInformationJobObject(Job, JobObjectExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    if (!AssignProcessToJobObject(Job, GetCurrentProcess())) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@ | Out-Null
  [HikooBorrowJob]::Bind()
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
$global:LASTEXITCODE = $null
`;

export function windowsBorrowCommand(command: string) {
  return ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    windowsJobPrefix + command + "\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"];
}

function deferred() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export class RemoteEnvHost {
  private readonly tasks = new Map<string, Task>();
  private readonly scopes = new KeyedSerialQueue();
  private readonly operations = new KeyedSerialQueue();
  private readonly sync = new RemoteWorkspaceSync();

  constructor(private readonly options: {
    storageRoot(): string;
    enabled(): boolean;
    changed(): void;
    phase?(deviceId: string, payload: { workspaceId: string; memberId: string; runId: string; phase: RemoteExecutionPhase }): void;
    wake: WakeInhibitor;
    capabilities: Pick<RemoteNodeCapabilities, "targets">;
    leases: RemoteDeviceLeaseTable;
  }) {}

  get count() { return this.tasks.size; }
  list() { return [...this.tasks.values()].flatMap(task => task.summary ? [task.summary] : []); }

  private key(deviceId: string, runId: string) { return deviceId + ":" + runId; }

  private async finish(task: Task) {
    task.controller.abort();
    const key = this.key(task.deviceId, task.runId);
    await this.operations.run(key, async () => {
      clearTimeout(task.timer);
      if (this.tasks.get(key) !== task) return;
      this.releaseDevices(task);
      this.tasks.delete(key);
      task.release();
      this.options.changed();
    });
  }

  async interrupt(runId: string, hubHostId?: string) {
    const tasks = [...this.tasks.values()].filter(task => task.runId === runId &&
      (hubHostId === undefined || task.deviceId === hubHostId.replace("hk_host_", "hk_dev_")));
    await Promise.all(tasks.map(task => this.finish(task)));
    return { interrupted: tasks.length > 0 };
  }

  disconnect(connectionId: string) {
    return Promise.all([...this.tasks.values()].filter(task => task.connectionId === connectionId).map(task => this.finish(task)));
  }

  close() { return Promise.all([...this.tasks.values()].map(task => this.finish(task))); }

  closeWorkspace(deviceId: string, workspaceId: string) {
    return Promise.all([...this.tasks.values()].filter(task => task.deviceId === deviceId && task.workspaceId === workspaceId)
      .map(task => this.finish(task)));
  }

  private async prepare(deviceId: string, connectionId: string, raw: Record<string, unknown>) {
    const input = parseWithSchema(taskSchema, raw);
    const key = this.key(deviceId, input.runId);
    if (this.tasks.has(key)) throw invalidArgument("This remote environment task already exists.");
    const storage = this.options.storageRoot();
    const hubHostId = deviceId.replace("hk_dev_", "hk_host_");
    const base = join(storage, "remote-workspaces", hubHostId, input.workspaceId);
    const root = join(base, "envs", input.callerScope), cache = join(base, "cache");
    const done = deferred();
    const holderKey = "task:" + [hubHostId, input.workspaceId, input.memberId, input.runId].join(":");
    const task: Task = { ...input, connectionId, deviceId, hubHostId, holderKey, root, cache, controller: new AbortController(),
      done: done.promise, release: done.resolve };
    this.tasks.set(key, task);
    task.timer = setTimeout(() => { void this.finish(task); }, 120_000);
    task.timer.unref();
    try {
      if (task.deviceIds.length) {
        await this.acquireDevices(task);
        task.controller.signal.throwIfAborted();
        task.heartbeat = setInterval(() => this.options.leases.renew(holderKey), 20_000).unref();
      }
      const ready = deferred();
      task.controller.signal.addEventListener("abort", () => ready.reject(forbidden("The remote environment task ended.")), { once: true });
      void this.scopes.run(root, async () => {
        task.controller.signal.throwIfAborted();
        await ownedRemoteDirectory(storage, root);
        await ownedRemoteDirectory(storage, cache);
        task.controller.signal.throwIfAborted();
        ready.resolve();
        await task.done;
      }).catch(ready.reject);
      await ready.promise;
      return true;
    } catch (error) {
      await this.finish(task);
      throw error;
    }
  }

  private async acquireDevices(task: Task) {
    const { holderKey, hubHostId, workspaceId, memberId, command, deviceIds } = task;
    if (!deviceIds.length) return [];
    const { targets } = await this.options.capabilities.targets();
    task.controller.signal.throwIfAborted();
    return this.options.leases.acquire(targets, deviceIds,
      { holderKey, hubHostId, workspaceId, memberId, mode: "task", summary: command.slice(0, 280) });
  }

  private releaseDevices(task: Task) {
    clearInterval(task.heartbeat);
    task.heartbeat = undefined;
    if (task.deviceIds.length) this.options.leases.release(task.holderKey);
  }

  async invoke(deviceId: string, connectionId: string, method: string, raw: Record<string, unknown>) {
    if (!this.options.enabled()) throw forbidden("This computer has disabled environment borrowing.");
    if (method === "prepare") return this.prepare(deviceId, connectionId, raw);
    const { runId, workspaceId, memberId } = parseWithSchema(coordinates, raw);
    const task = this.tasks.get(this.key(deviceId, runId));
    if (!task || task.connectionId !== connectionId || task.workspaceId !== workspaceId || task.memberId !== memberId)
      throw notFound("The remote environment task has ended.");
    if (method === "finish") { await this.finish(task); return true; }
    return this.operations.run(this.key(deviceId, runId), () => this.taskOperation(task, method, raw));
  }

  private async taskOperation(task: Task, method: string, raw: Record<string, unknown>) {
    task.controller.signal.throwIfAborted();
    if (method === "run") return task.run ??= this.run(task);
    if (method === "artifact" && task.run) return this.artifact(task, parseWithSchema(z.number().int().min(0).max(3), raw.index),
      parseWithSchema(artifactOffset.optional(), raw.offset));
    if (method === "applyBaseline" && !task.run) {
      const manifest = parseWithSchema(manifestSchema, Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "runId")));
      if (manifest.repos.length !== task.repoIds.length || manifest.repos.some(pin => !task.repoIds.includes(pin.repoId)))
        throw invalidArgument("Remote environment repositories do not match the task.");
      task.manifest = await this.sync.checkoutLane(task.cache, task.root, manifest,
        { id: task.callerScope, branch: "env/" + task.callerScope, mode: "lane-mirror" }, undefined, true);
      return task.manifest;
    }
    if (method.startsWith("bundle.")) {
      const operation = method.slice("bundle.".length);
      if (!task.repoIds.includes(String(raw.repoId)) || operation === "snapshot" ||
          (task.run && !["collect", "read", "ack", "drop"].includes(operation))) throw forbidden("The Git transfer is outside this task.");
      if (task.run) await task.run;
      return this.sync.bundle(task.cache, task.root, operation, raw, task.manifest);
    }
    throw invalidArgument("Unknown remote environment operation.");
  }

  private async run(task: Task): Promise<RemoteEnvCommandResult> {
    const signal = task.controller.signal;
    clearTimeout(task.timer);
    const { runId, hubHostId, workspaceId, memberId, workspaceName, memberName, hubAlias, command, deviceIds } = task;
    const phase = (phase: RemoteExecutionPhase) => this.options.phase?.(task.deviceId, { workspaceId, memberId, runId, phase });
    let releaseWake: (() => void) | undefined;
    try {
      const root = await realpath(task.root);
      const cwd = await this.inside(root, task.cwd);
      const temp = await ownedRemoteDirectory(task.root, join(task.root, ".hikoo", "tmp"));
      if (deviceIds.length) phase("waiting-device-lease");
      const devices = await this.acquireDevices(task);
      signal.throwIfAborted();
      releaseWake = this.options.wake.hold();
      task.summary = { runId, hubHostId, hubAlias, workspaceId, workspaceName, memberId, memberName,
        command, deviceIds, startedAt: new Date().toISOString() };
      phase("executing");
      this.options.changed();
      const hostPaths = ["HOME", "USERPROFILE", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME",
        ...(process.platform === "win32" ? ["LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "SystemDrive"] : [])];
      const env = buildIsolatedEnv(process.env, {
        ...Object.fromEntries(hostPaths.map(name => [name, process.env[name]])), TEMP: temp, TMP: temp, TMPDIR: temp,
      });
      const adb = await adbExecutable();
      if (adb) {
        // A server first started inside the PowerShell job would be killed on job close.
        if (process.platform === "win32" && (deviceIds.some(id => id.startsWith("adb:")) || /(?<![\w-])adb(?:\.exe)?(?![\w-])/i.test(command)))
          await warmAdbServer(adb);
        const key = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
        env[key] = [dirname(adb), env[key]].filter(Boolean).join(delimiter);
      }
      const [executable, ...args] = await this.sandboxedCommand(task, cwd);
      task.priorArtifacts = await Promise.all(task.artifactPaths.map(relative =>
        this.artifactPath(root, cwd, relative).then(path => stat(path)).then(info => info.mtimeMs + ":" + info.size, () => undefined)));
      const result = await runProcess(executable, args, { cwd, env, signal, timeoutMs: task.timeoutMs,
        maxOutputBytes: task.outputBytes, headAndTail: true, stopTreeOnExit: true });
      if (result.terminationConfirmed === false) throw failedPrecondition("The borrowed process tree could not be confirmed stopped.");
      return { runId, exitCode: result.code, stdout: result.stdout, stderr: result.stderr || result.error || "",
        timedOut: result.timedOut, interrupted: signal.aborted, targets: devices.map(({ lease: _lease, ...target }) => target) };
    } finally {
      this.releaseDevices(task);
      releaseWake?.();
      task.summary = undefined;
      task.timer = setTimeout(() => { void this.finish(task); }, 60_000);
      task.timer.unref();
      this.options.changed();
    }
  }

  private async sandboxedCommand(task: Task, cwd: string) {
    if (process.platform === "win32") return windowsBorrowCommand(task.command);
    const shell = ["/bin/sh", "-c", task.command];
    const probe = await probeWorkspaceSandbox();
    if (!probe.supported) return shell;
    const root = await realpath(task.root);
    if (probe.platform === "darwin") return [seatbeltExecutable, "-p",
      '(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ' + JSON.stringify(root) +
        ') (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))', ...shell];
    if ("bwrap" in probe && probe.bwrap) return [probe.bwrap, "--ro-bind", "/", "/", "--bind", root, root,
      "--dev", "/dev", "--dev-bind-try", "/dev/bus/usb", "/dev/bus/usb", "--chdir", cwd, "--", ...shell];
    return shell;
  }

  private async inside(root: string, path: string | undefined) {
    const resolved = await realpath(path && path !== "." ? resolve(root, workspaceRelativePath(path)) : root);
    if (!isPathWithin(await realpath(root), resolved)) throw forbidden("Path must stay inside the borrowed environment.");
    return resolved;
  }

  private artifactPath(root: string, cwd: string, relative: string) {
    return this.inside(root, remoteRepoRelativePath(root, join(cwd, relative)));
  }

  private async artifact(task: Task, index: number, offset?: number) {
    await task.run;
    const relative = task.artifactPaths[index];
    if (!relative) return null;
    const root = await realpath(task.root);
    const cwd = await this.inside(root, task.cwd);
    const path = await this.artifactPath(root, cwd, relative).catch(error => {
      if (error.code === "ENOENT") throw notFound("The command did not produce this screenshot.");
      throw error;
    });
    const type = mime.get(extname(path).toLowerCase());
    if (!type) throw invalidArgument("Only PNG, JPEG and WebP screenshots can be returned.");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (task.priorArtifacts?.[index] === info.mtimeMs + ":" + info.size)
        throw failedPrecondition("The command did not update this screenshot.");
      const limit = offset === undefined ? inlineLimit : REMOTE_ENV_ARTIFACT_MAX_BYTES;
      if (!info.isFile() || info.size < 1 || info.size > limit)
        throw invalidArgument(`Screenshot size must be between 1 byte and ${limit / 1024 ** 2} MiB.`);
      const start = offset ?? 0;
      if (start >= info.size) throw invalidArgument("Screenshot offset is out of range.");
      const version = artifactVersion(info);
      if (start && task.artifactVersions?.[index] !== version) throw failedPrecondition("The screenshot changed while being read.");
      const data = Buffer.alloc(offset === undefined ? info.size : Math.min(chunkBytes, info.size - start));
      const { bytesRead } = await file.read(data, 0, data.length, start);
      if (bytesRead !== data.length || artifactVersion(await file.stat()) !== version)
        throw failedPrecondition("The screenshot changed while being read.");
      if (offset === 0) (task.artifactVersions ??= [])[index] = version;
      return { dataBase64: data.toString("base64"), mimeType: type, name: basename(path),
        ...(offset !== undefined && { offset, totalBytes: info.size }) };
    } finally { await file.close(); }
  }
}
