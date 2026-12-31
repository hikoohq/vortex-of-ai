import { constants, type Stats } from "node:fs";
import { open, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { busy, failedPrecondition, forbidden, invalidArgument, isValidHikooId, isVortexError, MOBILE_DEVICE_ID, MOBILE_HOST_ID, notFound,
  REMOTE_ASSET_CHUNK_BYTES, REMOTE_ENV_ARTIFACT_MAX_BYTES, REMOTE_ASYNC_JOB_DEFAULT_TIMEOUT_MS, REMOTE_ASYNC_JOB_MAX_TIMEOUT_MS,
  REMOTE_ASYNC_JOB_MAX_LOG_READ_BYTES, type AuthorizedAssetMountSpec, type DispatchBaselineManifest, type RemoteAsyncJobSummary,
  type RemoteEnvCommandResult, type RemoteEnvTaskSummary, type RemoteExecutionPhase } from "@hikoo-core/ai-law-contracts";
import { inspectWorkspacePath, probeWorkspaceSandbox, seatbeltExecutable, validateWorkspaceAssetDirs, workspaceRelativePath,
  workspaceTransferPath } from "@hikoo-core/ai-scroll-spec";
import { buildIsolatedEnv, isPathWithin, KeyedSerialQueue, parseWithSchema, readJsonFile, runProcess, spawnOwned, stopOwnedPid,
  writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { assetSource, RemoteAssetBridge, type AssetMount } from "./remote-asset-bridge.js";
import type { RemoteDeviceLeaseTable } from "./remote-device-leases.js";
import { adbExecutable, warmAdbServer, type RemoteNodeCapabilities } from "./remote-node-capabilities.js";
import { existingRemoteDirectory, manifestSchema, ownedRemoteDirectory, remoteRepoRelativePath, RemoteWorkspaceSync } from "./remote-workspace-sync.js";
import type { WakeInhibitor } from "./wake-inhibitor.js";

const id = z.string().refine(isValidHikooId);
const coordinates = z.object({ runId: z.string().uuid(), workspaceId: id, memberId: id });
const deviceIds = z.array(z.string().min(1).max(256)).max(32);
const jobIdSchema = z.string().uuid();
const scopeSchema = z.string().refine(value => isValidHikooId(value.startsWith("seat-") ? value.slice(5) : value));
const outputPathsSchema = z.array(z.string().transform(workspaceTransferPath)).default([]);
const taskSchema = coordinates.extend({
  callerScope: scopeSchema,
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
  async: z.boolean().default(false),
  outputPaths: outputPathsSchema,
  collectChanges: z.boolean().default(false),
  hardTimeoutMs: z.number().int().positive().max(REMOTE_ASYNC_JOB_MAX_TIMEOUT_MS).default(REMOTE_ASYNC_JOB_DEFAULT_TIMEOUT_MS),
  assetDirs: z.unknown().transform(validateWorkspaceAssetDirs).default([]),
  excludedPaths: outputPathsSchema,
});
type Job = {
  summary: RemoteAsyncJobSummary;
  outputPaths: string[];
  assetDirs: ReturnType<typeof validateWorkspaceAssetDirs>;
  collectChanges: boolean;
  excludedPaths: string[];
  manifest?: DispatchBaselineManifest;
  logBytes: number;
};
type Task = z.infer<typeof taskSchema> & {
  connectionId: string; deviceId: string; root: string; cache: string; controller: AbortController;
  holderKey: string; hubHostId: string; heartbeat?: NodeJS.Timeout;
  done: Promise<void>; release(): void; timer?: NodeJS.Timeout; run?: Promise<RemoteEnvCommandResult>;
  summary?: RemoteEnvTaskSummary; manifest?: DispatchBaselineManifest;
  priorArtifacts?: (string | undefined)[];
  artifactVersions?: string[];
  base: string;
  prepareDeadline: number;
  job?: Job;
  releaseWake?(): void;
  unconfirmed?: boolean;
  retryStop?(): Promise<boolean>;
  outcome?: { result?: RemoteEnvCommandResult; error?: unknown };
};
const retainMs = 72 * 60 * 60_000;
const logLimit = 64 * 1024 * 1024;
export const remotePrepareLimitMs = 60 * 60_000;
const remotePrepareIdleMs = 120_000;
const outputLimits = { maxFile: 2 * 1024 ** 3, maxTotal: 10 * 1024 ** 3 };
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const jobPending = (job: Job) => job.summary.execState === "running" || job.summary.deliveryState === "pending_collect";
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

  public static void WatchParent() {
    var watcher = new System.Threading.Thread(() => {
      try {
        using (var input = Console.OpenStandardInput()) {
          while (input.ReadByte() != -1) {}
        }
      }
      finally { Environment.Exit(1); }
    });
    watcher.IsBackground = true;
    watcher.Start();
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

export function windowsBorrowCommand(command: string, watchParent = false) {
  return ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    windowsJobPrefix + (watchParent ? "[HikooBorrowJob]::WatchParent()\n" : "") + command +
      "\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"];
}

const unixBorrowGuard = [
  "exec 3<&0",
  "( trap '' TERM; /bin/cat <&3; /bin/kill -TERM -- -$$; /bin/sleep 0.5; /bin/kill -KILL -- -$$ ) >/dev/null 2>&1 &",
  '"$@" </dev/null 3<&-',
].join("\n");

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
  private readonly assets = new RemoteAssetBridge();
  private readonly jobs = new Map<string, Job>();
  private readonly submitting = new Map<string, Promise<RemoteAsyncJobSummary>>();
  private readonly jobWrites = new KeyedSerialQueue();
  private readonly logWrites = new KeyedSerialQueue();
  private readonly retention = new Map<Job, NodeJS.Timeout>();
  private readonly cleaning = new Set<string>();
  private readonly revoking = new Set<string>();

  constructor(private readonly options: {
    storageRoot(): string;
    enabled(): boolean;
    changed(job?: RemoteAsyncJobSummary): void;
    phase?(deviceId: string, payload: { workspaceId: string; memberId: string; runId: string; phase: RemoteExecutionPhase }): void;
    wake: WakeInhibitor;
    capabilities: Pick<RemoteNodeCapabilities, "targets">;
    leases: RemoteDeviceLeaseTable;
    mount?(key: string): Promise<AuthorizedAssetMountSpec>;
    error?(error: unknown): void;
  }) {}

  get count() { return this.tasks.size; }
  list() { return [...this.tasks.values()].flatMap(task => task.summary ? [task.summary] : []); }

  private key(deviceId: string, runId: string) { return deviceId + ":" + runId; }

  private base(deviceId: string, workspaceId: string) {
    if (!MOBILE_DEVICE_ID.test(deviceId)) throw forbidden("Environment borrowing requires a paired node.");
    return join(this.options.storageRoot(), "remote-workspaces", deviceId.replace("hk_dev_", "hk_host_"), workspaceId);
  }

  private jobPath(job: Job) {
    const { hubHostId, workspaceId, jobId } = job.summary;
    return join(this.base(hubHostId.replace("hk_host_", "hk_dev_"), workspaceId), "jobs", jobId);
  }

  private async persist(job: Job, summary = job.summary) {
    const path = await ownedRemoteDirectory(this.options.storageRoot(), this.jobPath(job));
    await writeJsonAtomic(join(path, "job.json"), { ...job, summary }, { mode: 0o600 });
    job.summary = summary;
    this.options.changed(summary);
  }

  async recover(pairedDevices?: ReadonlySet<string>) {
    const storage = this.options.storageRoot();
    const roots = join(storage, "remote-workspaces");
    const directories = async (path: string) => {
      const entry = await stat(path).catch(missing);
      if (!entry) return [];
      const canonical = await ownedRemoteDirectory(storage, path);
      return (await readdir(canonical, { withFileTypes: true })).filter(row => row.isDirectory()).map(row => row.name);
    };
    for (const hub of (await directories(roots)).filter(name => MOBILE_HOST_ID.test(name))) {
      const device = hub.replace("hk_host_", "hk_dev_");
      for (const workspace of (await directories(join(roots, hub))).filter(isValidHikooId)) {
        const folder = join(roots, hub, workspace, "jobs");
        for (const id of (await directories(folder)).filter(name => jobIdSchema.safeParse(name).success)) {
          const job = await readJsonFile<Job>(join(folder, id, "job.json"));
          if (job?.summary?.jobId !== id || job.summary.hubHostId !== hub || job.summary.workspaceId !== workspace ||
              !scopeSchema.safeParse(job.summary.callerScope).success) continue;
          const key = this.key(device, id);
          if (this.jobs.has(key)) continue;
          if (job.summary.execState === "running" && (!pairedDevices || pairedDevices.has(device))) {
            job.logBytes = (await stat(join(folder, id, "output.log")).catch(missing))?.size ?? 0;
            await this.persist(job, { ...job.summary, execState: "interrupted_by_reboot", deliveryState: "discarded",
              finishedAt: new Date().toISOString(), exitCode: null });
          }
          this.jobs.set(key, job);
          if (!pairedDevices || pairedDevices.has(device)) await this.expire(job);
        }
      }
      if (pairedDevices && !pairedDevices.has(device)) await this.revokeDevice(device);
    }
  }

  listJobs(deviceId?: string) {
    const hub = deviceId?.replace("hk_dev_", "hk_host_");
    return [...this.jobs.values()].filter(job => (!hub || job.summary.hubHostId === hub) && jobPending(job))
      .map(job => job.summary).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  private findJob(id: string, deviceId?: string) {
    return deviceId ? this.jobs.get(this.key(deviceId, id)) :
      [...this.jobs.values()].find(job => job.summary.jobId === id);
  }

  private expire(job: Job) {
    return this.jobWrites.run(this.jobPath(job), async () => {
      clearTimeout(this.retention.get(job));
      this.retention.delete(job);
      const { deliveryState, retainUntil } = job.summary;
      if (deliveryState !== "pending_collect" || !retainUntil) return;
      const remaining = Date.parse(retainUntil) - Date.now();
      if (remaining > 0) {
        this.retention.set(job, setTimeout(() => {
          void this.expire(job).catch(this.options.error ?? console.error);
        }, remaining).unref());
        return;
      }
      await this.releaseJob(job, "expired");
    });
  }

  private async releaseJob(job: Job, deliveryState: "discarded" | "expired" | "acknowledged") {
    const path = this.jobPath(job);
    const clearBundles = rm(join(path, "bundles"), { recursive: true, force: true });
    if (deliveryState === "expired") {
      const report = this.options.error ?? console.error;
      await Promise.all([clearBundles.catch(report), rm(join(path, "output.log"), { force: true }).catch(report),
        this.removeExpiredOutputs(job).catch(report)]);
    } else await clearBundles;
    await this.persist(job, { ...job.summary, deliveryState });
    clearTimeout(this.retention.get(job));
    this.retention.delete(job);
  }

  private async removeExpiredOutputs(job: Job) {
    if (!job.outputPaths.length) return;
    const root = await existingRemoteDirectory(this.options.storageRoot(), this.jobRoot(job));
    const assets = job.assetDirs.map(asset => asset.path.toLowerCase());
    for (const output of job.outputPaths) {
      const path = output.toLowerCase();
      if (assets.some(asset => asset === path || asset.startsWith(path + "/") || path.startsWith(asset + "/"))) continue;
      const entry = await inspectWorkspacePath(root, workspaceTransferPath(output)).catch(error => {
        if (!isVortexError(error) || error.code !== "NOT_FOUND") throw error;
      });
      if (entry) await rm(entry.path, { recursive: true, force: true });
    }
  }

  private async finish(task: Task) {
    task.controller.abort();
    const key = this.key(task.deviceId, task.runId);
    await this.operations.run(key, async () => {
      clearTimeout(task.timer);
      if (this.tasks.get(key) !== task) return;
      await task.run?.catch(() => {});
      if (task.unconfirmed && (!task.retryStop || !await task.retryStop()))
        throw failedPrecondition("The borrowed process tree could not be confirmed stopped.");
      task.unconfirmed = false;
      this.releaseDevices(task);
      task.releaseWake?.();
      this.tasks.delete(key);
      task.release();
      this.options.changed();
    });
  }

  async interrupt(runId: string, hubHostId?: string) {
    const tasks = [...this.tasks.values()].filter(task => task.runId === runId &&
      (hubHostId === undefined || task.deviceId === hubHostId.replace("hk_host_", "hk_dev_")));
    await Promise.all(tasks.map(task => task.job ? this.cancelJob(task.job) : this.finish(task)));
    return { interrupted: tasks.length > 0 };
  }

  disconnect(connectionId: string) {
    return Promise.all([...this.tasks.values()].filter(task => task.connectionId === connectionId && !task.job).map(task => this.finish(task)));
  }

  async close() {
    const tasks = [...this.tasks.values()];
    await Promise.all(tasks.map(task => task.job ? this.cancelJob(task.job) : this.finish(task)));
    await Promise.all([...this.jobs.values()].filter(jobPending).map(job => this.changeDelivery(job, "discarded")));
  }

  async revokeDevice(deviceId: string) {
    this.revoking.add(deviceId);
    try {
      const tasks = [...this.tasks.values()].filter(task => task.deviceId === deviceId);
      await Promise.all(tasks.map(task => task.job ? this.cancelJob(task.job) : this.finish(task)));
      const workspaces = new Set(tasks.map(task => task.workspaceId));
      for (const [key, job] of this.jobs) {
        if (!key.startsWith(deviceId + ":")) continue;
        workspaces.add(job.summary.workspaceId);
        await this.jobWrites.run(this.jobPath(job), async () => {
          clearTimeout(this.retention.get(job));
          this.retention.delete(job);
          await rm(this.jobPath(job), { recursive: true, force: true });
          this.jobs.delete(key);
        });
        this.options.changed(job.summary);
      }
      for (const workspaceId of workspaces) await rm(join(this.base(deviceId, workspaceId), "envs"), { recursive: true, force: true });
    } finally { this.revoking.delete(deviceId); }
  }

  async cleanupWorkspace<T>(deviceId: string, workspaceId: string, force: boolean, cleanup: () => Promise<T>) {
    const base = this.base(deviceId, workspaceId);
    if (this.cleaning.has(base)) throw busy("The remote workspace is being cleaned.");
    this.cleaning.add(base);
    try {
      const jobs = [...this.jobs.entries()].filter(([key, job]) => key.startsWith(deviceId + ":") && job.summary.workspaceId === workspaceId)
        .map(([, job]) => job);
      const blocking = jobs.find(jobPending);
      if (blocking && !force) throw busy("A remote job still owns this workspace.", { jobId: blocking.summary.jobId });
      const tasks = [...this.tasks.values()].filter(task => task.deviceId === deviceId && task.workspaceId === workspaceId);
      if (!force && tasks.some(task => task.async)) throw busy("An async job is preparing this workspace.");
      await Promise.all(tasks.map(task => task.job ? this.cancelJob(task.job) : this.finish(task)));
      const result = await cleanup();
      for (const job of jobs) {
        clearTimeout(this.retention.get(job));
        this.retention.delete(job);
        this.jobs.delete(this.key(deviceId, job.summary.jobId));
      }
      return result;
    } finally { this.cleaning.delete(base); }
  }

  private renewPreparation(task: Task) {
    clearTimeout(task.timer);
    const stop = () => { void this.finish(task).catch(this.options.error ?? console.error); };
    task.timer = setTimeout(stop, Math.max(0, Math.min(remotePrepareIdleMs, task.prepareDeadline - Date.now()))).unref();
  }

  private async prepare(deviceId: string, connectionId: string, raw: Record<string, unknown>): Promise<boolean> {
    const input = parseWithSchema(taskSchema, raw);
    const key = this.key(deviceId, input.runId);
    if (this.tasks.has(key)) throw invalidArgument("This remote environment task already exists.");
    const storage = this.options.storageRoot();
    const hubHostId = deviceId.replace("hk_dev_", "hk_host_");
    const base = this.base(deviceId, input.workspaceId);
    if (this.cleaning.has(base) || this.revoking.has(deviceId)) throw busy("The remote workspace is being released.");
    const root = join(base, "envs", input.callerScope), cache = join(base, "cache");
    const active = [...this.tasks.values()].find(task => task.base === base && task.callerScope === input.callerScope && (input.async || task.async));
    const pending = [...this.jobs.values()].find(job => jobPending(job) && job.summary.hubHostId === hubHostId &&
      job.summary.workspaceId === input.workspaceId && job.summary.callerScope === input.callerScope);
    if (pending?.summary.deliveryState === "pending_collect" && Date.parse(pending.summary.retainUntil!) <= Date.now()) {
      await this.expire(pending);
      return this.prepare(deviceId, connectionId, raw);
    }
    if (active || pending) throw busy("A remote job already owns this environment.", { jobId: active?.runId ?? pending?.summary.jobId });
    const done = deferred();
    const holderKey = "task:" + [hubHostId, input.workspaceId, input.memberId, input.runId].join(":");
    const task: Task = { ...input, connectionId, deviceId, hubHostId, holderKey, root, cache, base, controller: new AbortController(),
      done: done.promise, release: done.resolve, prepareDeadline: Date.now() + remotePrepareLimitMs };
    this.tasks.set(key, task);
    this.renewPreparation(task);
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
        task.root = await ownedRemoteDirectory(storage, root);
        task.cache = await ownedRemoteDirectory(storage, cache);
        if ((task.async && task.assetDirs.length) || [...this.jobs.values()].some(job => job.assetDirs.length &&
            job.summary.workspaceId === task.workspaceId && job.summary.hubHostId === task.hubHostId && job.summary.callerScope === task.callerScope)) {
          const metadata = await ownedRemoteDirectory(task.root, join(task.root, ".hikoo"));
          await writeJsonAtomic(join(metadata, "environment-generation.json"), task.runId, { mode: 0o600 });
        }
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
    if (this.revoking.has(deviceId)) throw forbidden("The device pairing is being revoked.");
    if (method.startsWith("job.") && method !== "job.submit") return this.jobOperation(method.slice(4), raw, deviceId);
    if (!this.options.enabled()) throw forbidden("This computer has disabled environment borrowing.");
    if (method === "prepare") return this.prepare(deviceId, connectionId, raw);
    if (method === "job.submit") return this.submit(deviceId, connectionId, raw);
    const { runId, workspaceId, memberId } = parseWithSchema(coordinates, raw);
    const task = this.tasks.get(this.key(deviceId, runId));
    if (!task || task.connectionId !== connectionId || task.workspaceId !== workspaceId || task.memberId !== memberId)
      throw notFound("The remote environment task has ended.");
    if (method === "finish") {
      if (!task.job) await this.finish(task);
      return true;
    }
    if (method === "heartbeat" && !task.run) {
      task.controller.signal.throwIfAborted();
      this.renewPreparation(task);
      return true;
    }
    return this.operations.run(this.key(deviceId, runId), () => this.taskOperation(task, method, raw));
  }

  private async submit(deviceId: string, connectionId: string, raw: Record<string, unknown>) {
    const jobId = parseWithSchema(jobIdSchema, raw.jobId);
    const key = this.key(deviceId, jobId);
    const prior = this.submitting.get(key);
    if (prior) {
      const summary = await prior;
      if (summary.workspaceId !== raw.workspaceId || summary.memberId !== raw.memberId) throw forbidden("The job coordinates do not match.");
      return summary;
    }
    const ready = this.tasks.has(key) || this.jobs.has(key) ? Promise.resolve()
      : this.prepare(deviceId, connectionId, { ...raw, runId: jobId, async: true, repoIds: [] });
    const receipt = ready.then(() => this.operations.run(key, async () => {
      const existing = this.jobs.get(key);
      if (existing) {
        if (existing.summary.workspaceId !== raw.workspaceId || existing.summary.memberId !== raw.memberId)
          throw forbidden("The job coordinates do not match.");
        return existing.summary;
      }
      const task = this.tasks.get(key);
      if (!task?.async || task.connectionId !== connectionId || task.workspaceId !== raw.workspaceId || task.memberId !== raw.memberId)
        throw notFound("Prepare the remote job before submitting it.", { code: "JOB_NOT_FOUND" });
      task.controller.signal.throwIfAborted();
      const { hubHostId, hubAlias, workspaceId, workspaceName, memberId, memberName, callerScope, command, deviceIds } = task;
      const started = Date.now();
      const job: Job = { summary: { jobId, hubHostId, hubAlias, workspaceId, workspaceName, memberId, memberName, callerScope, command, deviceIds,
        execState: "running", deliveryState: "waiting_exec", startedAt: new Date(started).toISOString(),
        deadlineAt: new Date(started + task.hardTimeoutMs).toISOString() },
        manifest: task.manifest, outputPaths: task.outputPaths, assetDirs: task.assetDirs, collectChanges: task.collectChanges,
        excludedPaths: task.excludedPaths, logBytes: 0 };
      task.job = job;
      clearTimeout(task.timer);
      try { await this.persist(job); }
      catch (error) { task.job = undefined; this.renewPreparation(task); throw error; }
      this.jobs.set(key, job);
      task.run = this.run(task, job);
      const complete = (result: RemoteEnvCommandResult | undefined, error?: unknown) => {
        task.outcome = { result, error };
        return this.completeJob(task, job, result, error);
      };
      void task.run.then(result => complete(result), error => complete(undefined, error))
        .catch(this.options.error ?? console.error);
      return job.summary;
    }));
    this.submitting.set(key, receipt);
    try { return await receipt; }
    finally { if (this.submitting.get(key) === receipt) this.submitting.delete(key); }
  }

  async jobOperation(method: string, raw: Record<string, unknown>, deviceId?: string): Promise<unknown> {
    if (method === "list") return this.listJobs(deviceId);
    const id = parseWithSchema(jobIdSchema, raw.jobId);
    if (deviceId) await this.submitting.get(this.key(deviceId, id))?.catch(() => {});
    const job = this.findJob(id, deviceId);
    if (!job) throw notFound("The remote job does not exist.", { code: "JOB_NOT_FOUND" });
    const task = this.tasks.get(this.key(job.summary.hubHostId.replace("hk_host_", "hk_dev_"), id));
    if (job.summary.execState === "running" && task?.outcome && !task.unconfirmed)
      await this.completeJob(task, job, task.outcome.result, task.outcome.error);
    if (job.summary.deliveryState === "pending_collect" && Date.parse(job.summary.retainUntil!) <= Date.now()) await this.expire(job);
    if (method === "cancel") return this.cancelJob(job);
    if (method === "ack" || method === "discard") return this.changeDelivery(job, method === "ack" ? "acknowledged" : "discarded");
    if (job.summary.deliveryState === "expired") throw notFound("The remote job output retention period has elapsed.", { code: "JOB_OUTPUT_EXPIRED" });
    if (method === "status") return job.summary;
    if (method === "logs") return this.readJobLog(job, raw);
    if (method.startsWith("bundle.")) {
      const op = method.slice("bundle.".length);
      this.requirePending(job);
      if (!job.collectChanges || !["collect", "read", "ack", "drop"].includes(op) ||
          !job.manifest?.repos.some(pin => pin.repoId === raw.repoId))
        throw forbidden("The Git transfer is outside this job.");
      const root = this.jobRoot(job);
      return this.jobWrites.run(this.jobPath(job), async () => {
        this.requirePending(job);
        return this.sync.bundle(join(dirname(dirname(root)), "cache"), root, op, { ...raw, memberId: job.summary.memberId },
          job.manifest, undefined, this.transferPaths(job), this.jobPath(job));
      });
    }
    throw invalidArgument("Unknown remote job operation.");
  }

  private jobRoot(job: Job) { return join(dirname(dirname(this.jobPath(job))), "envs", job.summary.callerScope); }

  private transferPaths(task: Pick<Task, "assetDirs" | "outputPaths" | "excludedPaths">) {
    return [...new Set([...task.assetDirs.map(asset => asset.path), ...task.outputPaths, ...(task.excludedPaths ?? [])])];
  }

  private requirePending(job: Job) {
    if (job.summary.deliveryState !== "pending_collect") throw failedPrecondition("This job has no retained outputs.");
  }

  private async cancelJob(job: Job) {
    const { hubHostId, jobId } = job.summary;
    const task = this.tasks.get(this.key(hubHostId.replace("hk_host_", "hk_dev_"), jobId));
    if (task && job.summary.execState === "running") {
      await this.finish(task);
      await this.completeJob(task, job, await task.run?.catch(() => undefined));
    }
    return job.summary;
  }

  private async completeJob(task: Task, job: Job, result?: RemoteEnvCommandResult, error?: unknown) {
    const path = this.jobPath(job);
    await this.jobWrites.run(path, async () => {
      if (job.summary.execState !== "running" || task.unconfirmed) return;
      const exitCode = result?.exitCode ?? null;
      const execState = result?.timedOut ? "timed_out" : task.controller.signal.aborted ? "cancelled" :
        exitCode === 0 ? "succeeded" : "failed";
      if (error) await this.appendJobLog(job, Buffer.from(String(error) + "\n")).catch(this.options.error ?? console.error);
      const pending = job.outputPaths.length > 0 || job.collectChanges;
      const now = Date.now();
      await this.persist(job, { ...job.summary, exitCode, execState, finishedAt: new Date(now).toISOString(),
        deliveryState: pending ? "pending_collect" : "acknowledged",
        ...(pending && { retainUntil: new Date(now + retainMs).toISOString() }) });
      if (this.tasks.get(this.key(task.deviceId, task.runId)) === task) {
        this.tasks.delete(this.key(task.deviceId, task.runId));
        task.release();
      }
    });
    await this.expire(job);
  }

  private async changeDelivery(job: Job, state: "acknowledged" | "discarded") {
    return this.jobWrites.run(this.jobPath(job), async () => {
      if (job.summary.execState === "running") throw busy("Stop the job before releasing its outputs.", { jobId: job.summary.jobId });
      if (job.summary.deliveryState === "expired") throw notFound("The job outputs expired.", { code: "JOB_OUTPUT_EXPIRED" });
      if (job.summary.deliveryState === "pending_collect") await this.releaseJob(job, state);
      return job.summary;
    });
  }

  private async assetMount(asset: Task["assetDirs"][number]): Promise<AssetMount | undefined> {
    if (!asset.hostMountKey) return;
    const authorized = await this.options.mount?.(asset.hostMountKey);
    if (!authorized) throw forbidden("The asset mount must be authorized on this node.");
    return { root: authorized.hostPath, prefix: asset.path, readOnly: authorized.mode === "ro" };
  }

  async jobAssets(deviceId: string, method: string, raw: Record<string, unknown>, output = false) {
    const source = parseWithSchema(assetSource, raw);
    if (source.sourceScope.kind !== "remote-job") throw invalidArgument("Expected a remote job asset source.");
    const job = this.findJob(source.sourceScope.jobId, deviceId);
    if (!job || source.workspaceId !== job.summary.workspaceId) throw notFound("The remote job does not exist.");
    if (output || job.summary.deliveryState !== "acknowledged") this.requirePending(job);
    const asset = output ? undefined : job.assetDirs.find(asset => asset.id === source.assetId);
    if (!output && !asset) throw notFound("The job did not declare this asset.");
    const mount = asset && await this.assetMount(asset);
    const root = await existingRemoteDirectory(this.options.storageRoot(), this.jobRoot(job));
    const ensureGeneration = async () => {
      if (asset && await readJsonFile<string>(join(root, ".hikoo", "environment-generation.json")) !== job.summary.jobId)
        throw failedPrecondition("The borrowed environment has been reused.", { code: "ASSET_SOURCE_CHANGED" });
    };
    await ensureGeneration();
    const paths = asset ? [asset.path] : job.outputPaths;
    if (output && source.assetId !== "outputs") throw forbidden("The requested source is not a job output manifest.");
    if (method === "manifest") {
      const manifest = await this.assets.manifest(root, source, paths,
        { mount, ...(output && { ...outputLimits, namespace: "outputs-" + job.summary.jobId }) });
      await ensureGeneration();
      return manifest;
    }
    if (method === "readChunk") {
      const path = workspaceTransferPath(raw.path);
      if (!paths.some(allowed => path === allowed || path.startsWith(allowed + "/")))
        throw forbidden("The file is outside the retained job paths.");
      const chunk = await this.assets.read(root, raw, mount);
      await ensureGeneration();
      return chunk;
    }
    throw invalidArgument("Unknown job asset operation.");
  }

  private async taskOperation(task: Task, method: string, raw: Record<string, unknown>) {
    task.controller.signal.throwIfAborted();
    if (method === "run" && !task.async) return task.run ??= this.run(task);
    if (method.startsWith("asset.") && !task.run) {
      const asset = task.assetDirs.find(asset => asset.id === raw.assetId);
      if (!asset) throw forbidden("This asset is outside the prepared environment.");
      const result = await this.assets.receive({ root: task.root, cache: task.cache, scope: task.runId, mount: await this.assetMount(asset) },
        method.slice(6), raw, [asset.path]);
      this.renewPreparation(task);
      return result;
    }
    if (method === "output.manifest" || method === "output.readChunk") {
      if (!task.run || task.async || !task.outputPaths.length) throw forbidden("There are no output paths for this command.");
      await task.run;
      return method === "output.manifest"
        ? this.assets.manifest(task.root, parseWithSchema(assetSource, raw), task.outputPaths, { ...outputLimits, namespace: "outputs-" + task.runId })
        : this.assets.read(task.root, raw);
    }
    if (method === "artifact" && task.run) return this.artifact(task, parseWithSchema(z.number().int().min(0).max(3), raw.index),
      parseWithSchema(artifactOffset.optional(), raw.offset));
    if (method === "applyBaseline" && !task.run) {
      const manifest = parseWithSchema(manifestSchema, Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "runId")));
      if (manifest.repos.length !== task.repoIds.length || manifest.repos.some(pin => !task.repoIds.includes(pin.repoId)))
        throw invalidArgument("Remote environment repositories do not match the task.");
      task.manifest = await this.sync.checkoutLane(task.cache, task.root, manifest,
        { id: task.callerScope, branch: "env/" + task.callerScope, mode: "lane-mirror" }, undefined, true, [], this.transferPaths(task));
      return task.manifest;
    }
    if (method.startsWith("bundle.")) {
      const operation = method.slice("bundle.".length);
      if (!task.repoIds.includes(String(raw.repoId)) || operation === "snapshot" ||
          (task.run && !["collect", "read", "ack", "drop"].includes(operation))) throw forbidden("The Git transfer is outside this task.");
      if (task.run) await task.run;
      const result = await this.sync.bundle(task.cache, task.root, operation, raw, task.manifest, undefined, this.transferPaths(task),
        task.job && this.jobPath(task.job));
      if (operation === "write") this.renewPreparation(task);
      return result;
    }
    throw invalidArgument("Unknown remote environment operation.");
  }

  private async appendJobLog(job: Job, bytes: Buffer) {
    const path = this.jobPath(job);
    await this.logWrites.run(path, async () => {
      const file = await open(join(path, "output.log"), constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        const offset = job.logBytes % logLimit;
        const first = Math.min(bytes.length, logLimit - offset);
        if ((await file.write(bytes, 0, first, offset)).bytesWritten !== first ||
            (first !== bytes.length && (await file.write(bytes, first, bytes.length - first, 0)).bytesWritten !== bytes.length - first))
          throw failedPrecondition("The remote job log could not be fully written.");
        job.logBytes += bytes.length;
      } finally { await file.close(); }
    });
  }

  private async readJobLog(job: Job, raw: Record<string, unknown>) {
    const { offset: requested, maxBytes } = parseWithSchema(z.object({
      offset: z.number().int().nonnegative().safe(),
      maxBytes: z.number().int().positive().max(REMOTE_ASYNC_JOB_MAX_LOG_READ_BYTES).default(REMOTE_ASYNC_JOB_MAX_LOG_READ_BYTES),
    }), raw);
    const path = this.jobPath(job);
    return this.logWrites.run(path, async () => {
      const { logBytes } = job;
      const offset = Math.max(logBytes - logLimit, Math.min(logBytes, requested), 0);
      const length = Math.min(maxBytes, logBytes - offset);
      const bytes = Buffer.alloc(length);
      if (length) {
        const file = await open(join(path, "output.log"), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const start = offset % logLimit, first = Math.min(length, logLimit - start);
          if ((await file.read(bytes, 0, first, start)).bytesRead !== first ||
              (first !== length && (await file.read(bytes, first, length - first, 0)).bytesRead !== length - first))
            throw failedPrecondition("The remote job log changed while reading.");
        } finally { await file.close(); }
      }
      return { jobId: job.summary.jobId, offset, nextOffset: offset + length, eof: offset + length === logBytes, data: bytes.toString("utf8") };
    });
  }

  private async runJobProcess(task: Task, job: Job, command: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const signal = task.controller.signal;
    signal.throwIfAborted();
    if (Date.now() >= Date.parse(job.summary.deadlineAt))
      return { code: null, stdout: "", stderr: "", timedOut: true, terminationConfirmed: true };
    const [executable, ...args] = process.platform === "win32" ? command : ["/bin/sh", "-c", unixBorrowGuard, "hikoo-borrow", ...command];
    const child = await spawnOwned(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], independentLifecycle: true });
    child.stdin?.on("error", () => {});
    task.retryStop = () => {
      child.stdin?.destroy();
      return process.platform === "win32" && (child.exitCode !== null || child.signalCode !== null)
        ? Promise.resolve(true) : stopOwnedPid(child.pid!);
    };
    const drain = async (stream: NodeJS.ReadableStream | null) => {
      if (stream) for await (const chunk of stream) await this.appendJobLog(job, Buffer.from(chunk));
    };
    const output = Promise.all([drain(child.stdout), drain(child.stderr)]);
    const stop = deferred();
    const abort = () => stop.resolve();
    const exit = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    const timer = setTimeout(abort, Math.max(0, Date.parse(job.summary.deadlineAt) - Date.now())).unref();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    let timedOut = false, exitCode: number | null = null;
    try {
      // A disk write failure must stop the tree instead of leaving a blocked writer.
      await Promise.race([exit, stop.promise, output.then(() => exit)]);
      exitCode = child.exitCode;
      timedOut = exitCode === null && !signal.aborted && Date.now() >= Date.parse(job.summary.deadlineAt);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      task.unconfirmed = !await task.retryStop();
      if (task.unconfirmed) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      await output;
    }
    return { code: exitCode, stdout: "", stderr: "", timedOut, terminationConfirmed: !task.unconfirmed };
  }

  private async run(task: Task, job?: Job): Promise<RemoteEnvCommandResult> {
    const signal = task.controller.signal;
    clearTimeout(task.timer);
    const { runId, hubHostId, workspaceId, memberId, workspaceName, memberName, hubAlias, command, deviceIds } = task;
    const phase = (phase: RemoteExecutionPhase) => this.options.phase?.(task.deviceId, { workspaceId, memberId, runId, phase });
    try {
      const root = await realpath(task.root);
      const cwd = await this.inside(root, task.cwd);
      const temp = await ownedRemoteDirectory(task.root, join(task.root, ".hikoo", "tmp"));
      if (deviceIds.length) phase("waiting-device-lease");
      const devices = await this.acquireDevices(task);
      signal.throwIfAborted();
      task.releaseWake = this.options.wake.hold();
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
      const mounts = (await Promise.all(task.assetDirs.map(asset => this.assetMount(asset)))).filter(
        (mount): mount is AssetMount => mount !== undefined);
      if (mounts.length) env.HIKOO_ASSET_MOUNTS = JSON.stringify(Object.fromEntries(mounts.map(mount =>
        [mount.prefix, process.platform === "linux" ? join(root, mount.prefix) : mount.root])));
      const [executable, ...args] = await this.sandboxedCommand(task, cwd, mounts, devices);
      task.priorArtifacts = await Promise.all(task.artifactPaths.map(relative =>
        this.artifactPath(root, cwd, relative).then(path => stat(path)).then(info => info.mtimeMs + ":" + info.size, () => undefined)));
      const result = job ? await this.runJobProcess(task, job, [executable, ...args], cwd, env)
        : await runProcess(executable, args, { cwd, env, signal, timeoutMs: task.timeoutMs,
          maxOutputBytes: task.outputBytes, headAndTail: true, stopTreeOnExit: true });
      task.unconfirmed = result.terminationConfirmed === false;
      if (task.unconfirmed) throw failedPrecondition("The borrowed process tree could not be confirmed stopped.");
      return { runId, exitCode: result.code, stdout: result.stdout, stderr: result.stderr || ("error" in result ? result.error : "") || "",
        timedOut: result.timedOut, interrupted: signal.aborted, targets: devices.map(({ lease: _lease, ...target }) => target) };
    } finally {
      if (!task.unconfirmed) {
        this.releaseDevices(task);
        task.releaseWake?.();
        task.releaseWake = undefined;
      }
      task.summary = undefined;
      if (!job && !task.unconfirmed) task.timer = setTimeout(() => {
        void this.finish(task).catch(this.options.error ?? console.error);
      }, task.outputPaths.length ? remotePrepareLimitMs : 60_000).unref();
      this.options.changed();
    }
  }

  private async sandboxedCommand(task: Task, cwd: string, mounts: AssetMount[],
    targets: Awaited<ReturnType<RemoteEnvHost["acquireDevices"]>>) {
    if (process.platform === "win32") return windowsBorrowCommand(task.command, task.async);
    const shell = ["/bin/sh", "-c", task.command];
    const probe = await probeWorkspaceSandbox();
    if (!probe.supported) {
      if (process.platform === "linux" && (mounts.length || targets.some(target => target.kind === "gpu")))
        throw failedPrecondition("The Linux sandbox is required for asset mounts and GPU access.");
      return shell;
    }
    const root = await realpath(task.root);
    if (probe.platform === "darwin") return [seatbeltExecutable, "-p",
      '(version 1)(allow default)(deny file-write*)(allow file-write* ' +
        [root, ...mounts.filter(mount => !mount.readOnly).map(mount => mount.root)].map(path => "(subpath " + JSON.stringify(path) + ")").join(" ") +
        ' (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))', ...shell];
    if ("bwrap" in probe && probe.bwrap) {
      const bind = [];
      for (const mount of mounts) {
        const destination = await ownedRemoteDirectory(root, join(root, mount.prefix));
        bind.push(mount.readOnly ? "--ro-bind" : "--bind", mount.root, destination);
      }
      const devicePaths = [...new Set(targets.flatMap(target => target.kind === "gpu" ? target.details?.devicePaths?.split(",") ?? [] : []))];
      if (devicePaths.some(path => path.startsWith("/dev/dri/"))) bind.push("--dir", "/dev/dri");
      for (const path of devicePaths) bind.push("--dev-bind", path, path);
      if (task.async) for (const name of [".hikoo", ".ssh", ".aws", ".gnupg"]) {
        const directory = join(homedir(), name);
        if ((await stat(directory).catch(missing))?.isDirectory()) bind.push("--tmpfs", directory);
      }
      return [probe.bwrap, "--ro-bind", "/", "/", "--bind", root, root,
        "--dev", "/dev", "--dev-bind-try", "/dev/bus/usb", "/dev/bus/usb", ...bind, "--chdir", cwd, "--", ...shell];
    }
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
