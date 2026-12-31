import type { ChildProcess } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  DETAIL_CODES, failedPrecondition, forbidden, isVortexError, notFound, unavailable,
  type WorkspacePortLease, type WorkspaceServiceLogLine, type WorkspaceServiceSnapshot, type WorkspaceServiceSpec,
  type WorkspaceServicesChangedEvent, type WorkspaceServicesRpc,
} from "@hikoo-core/ai-law-contracts";
import {
  inspectWorkspacePath, isReservedWorkspaceServiceEnvKey, readWorkspaceFile, validateWorkspacePortRange,
  validateWorkspaceServices, validateWorkspaceServiceUrl, verifyWorkspacePath, writeWorkspaceFile, type WorkspaceFile,
} from "@hikoo-core/ai-scroll-spec";
import { ensureMacLoginShellPath, isProcessAlive, isProcessGroupAlive, KeyedSerialQueue, parseWithSchema, hikooIdSchema, runProcess, spawnOwned,
  stopOwned, stopOwnedPid, z } from "@hikoo-core/ai-tide-core";
import { portListeningHost, PortRegistry, workspacePortNumber, workspacePortPid, workspacePortProtocol, type LoopbackHost } from "./port-registry.js";
import { registeredWorkspace } from "./session-records.js";

const SLOW_START_MS = 30_000;
const HEALTH_TIMEOUT_MS = 600_000;
const START_WAIT_MS = 10_000;
const LOG_CAPACITY = 300;
const LOG_LINE_LIMIT = 2048;
const workspaceInput = z.strictObject({ workspaceId: hikooIdSchema });
const listPortsInput = workspaceInput.partial();
const serviceInput = workspaceInput.extend({ serviceId: hikooIdSchema });
const startInput = serviceInput.extend({ waitReadyMs: z.number().int().min(0).max(SLOW_START_MS).optional() });
const stopInput = workspaceInput.extend({ serviceId: hikooIdSchema.optional(), releaseAllPorts: z.boolean().optional() });
const saveInput = workspaceInput.extend({ services: z.unknown().optional(), portRange: z.unknown().optional() });
const logsInput = serviceInput.extend({ tailLines: z.number().int().min(1).max(LOG_CAPACITY).optional() });
const portInput = serviceInput.extend({
  protocol: workspacePortProtocol.optional(), label: z.string().optional(), pid: workspacePortPid.optional(),
});
const allocateInput = portInput.extend({ preferred: workspacePortNumber.optional(), urlTemplate: z.string().optional() });
const registerInput = portInput.extend({ port: workspacePortNumber, url: z.string().optional() });
const releaseInput = z.union([
  serviceInput.extend({ all: z.literal(false).optional() }),
  workspaceInput.extend({ all: z.literal(true) }),
]);

type Methods = { [M in keyof WorkspaceServicesRpc]: (params: Record<string, unknown>) => Promise<WorkspaceServicesRpc[M]["result"]> };
type ServiceRef = Pick<WorkspacePortLease, "workspaceId" | "serviceId">;
type Termination = Pick<WorkspaceServiceSnapshot, "exitCode" | "signal" | "lastError"> & { status: "stopped" | "error" | "exited" };

class ServiceLogs {
  private readonly lines: WorkspaceServiceLogLine[] = [];
  private totalLines = 0;

  append(stream: WorkspaceServiceLogLine["stream"], text: string): void {
    const seq = ++this.totalLines;
    this.lines[(seq - 1) % LOG_CAPACITY] = { seq, ts: new Date().toISOString(), stream, text: text.slice(0, LOG_LINE_LIMIT) };
  }

  read(tailLines: number) {
    const count = Math.min(tailLines, this.totalLines), lines: WorkspaceServiceLogLine[] = [];
    for (let i = this.totalLines - count; i < this.totalLines; i++) lines.push(this.lines[i % LOG_CAPACITY]);
    return { lines, truncated: count < this.totalLines, totalLines: this.totalLines };
  }

  pipe(source: Readable | null, stream: "stdout" | "stderr"): void {
    if (!source) return;
    let pending = "";
    const flush = () => { this.append(stream, pending.replace(/\r$/, "")); pending = ""; };
    source.setEncoding("utf8");
    source.on("data", (chunk: string) => {
      const parts = chunk.split("\n");
      for (const [index, part] of parts.entries()) {
        pending += part.slice(0, LOG_LINE_LIMIT + 1 - pending.length);
        if (index < parts.length - 1) flush();
      }
    });
    source.once("close", () => { if (pending) flush(); });
  }
}

interface ServiceRun extends ServiceRef {
  rootIdentity: string;
  snapshot: WorkspaceServiceSnapshot;
  lease: WorkspacePortLease;
  child?: ChildProcess;
  logs: ServiceLogs;
  probe: AbortController;
  healthDeadline: number;
  observedExit: boolean;
  cleanupPending: boolean;
  settled: Promise<void>;
  settle(): void;
}

interface SupervisorOptions {
  emit?(event: WorkspaceServicesChangedEvent): void;
  activityChanged?(): void;
  openDataChanged?(event: { kind: "workspace"; id: string }): void;
  healthTimeoutMs?: number;
  slowStartMs?: number;
  managedProcessStartedAt?: typeof managedProcessStartedAt;
}

const serviceKey = ({ workspaceId, serviceId }: ServiceRef) => workspaceId + "\0" + serviceId;
const running = (run: ServiceRun) => run.snapshot.status === "starting" || run.snapshot.status === "ready";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

const processColumns = "pid=,uid=,pgid=,state=,lstart=";
const processRow = (line: string) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)\s*$/.exec(line);
const processInspection = () => ({ env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeoutMs: 2_000 });

async function managedProcessStartedAt(pid: number, pgid: number | undefined): Promise<number | undefined> {
  if (process.platform === "win32") {
    const result = await runProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
      "$ErrorActionPreference = 'Stop'",
      "$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = " + pid + "'",
      "if ($null -eq $p) { exit }",
      "$owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid",
      "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      "if ($owner.ReturnValue -eq 0 -and $owner.Sid -eq $me) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }",
    ].join("; ")], { timeoutMs: 3_000 });
    if (result.code !== 0) throw new Error("Could not inspect the managed process owner.");
    const value = result.stdout.trim();
    return /^\d+$/.test(value) ? Number(value) : undefined;
  }
  const result = await runProcess("/bin/ps", ["-p", String(pid), "-o", processColumns], processInspection());
  if (result.code === 1 && !result.stdout.trim() && !result.stderr.trim()) return;
  if (result.code !== 0) throw new Error("Could not inspect the managed process owner.");
  const row = processRow(result.stdout.trim());
  if (row && Number(row[1]) === pid && Number(row[2]) === process.getuid?.() && Number(row[3]) === pgid && !row[4].startsWith("Z"))
    return Date.parse(row[5].trim() + " UTC");
}

async function isManagedOrphanGroup(lease: WorkspacePortLease, pgid: number, earliestStart: number): Promise<boolean> {
  const result = await runProcess("/bin/ps", ["-ax", "-o", processColumns], processInspection());
  if (result.code !== 0 || result.stdoutTruncated) throw new Error("Could not inspect the managed process group.");
  const group = result.stdout.split("\n").map(processRow)
    .filter((row): row is RegExpExecArray => row !== null && Number(row[3]) === pgid && !row[4].startsWith("Z"));
  // A live leader must match the original spawn window. Only use inherited service identity for leaderless groups.
  if (!group.length || group.some(row => Number(row[1]) === pgid || Number(row[2]) !== process.getuid?.())) return false;
  const markers = ["HIKOO_WORKSPACE_ID=" + lease.workspaceId, "HIKOO_SERVICE_ID=" + lease.serviceId];
  for (const row of group) {
    const [, member, , , , started] = row;
    if (!(Date.parse(started.trim() + " UTC") >= earliestStart)) continue;
    const env = process.platform === "linux"
      ? (await readFile("/proc/" + member + "/environ", "utf8").catch(() => "")).split("\0")
      : (await runProcess("/bin/ps", ["eww", "-p", member, "-o", "command="], processInspection())).stdout.split(/\s+/);
    if (markers.every(marker => env.includes(marker))) return true;
  }
  return false;
}

function workspaceNotFound(workspaceId: string) {
  return notFound("Workspace not found or its registration does not match the workspace file.", {
    code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId,
  });
}

function declaredService(workspace: WorkspaceFile, serviceId: string): WorkspaceServiceSpec {
  const spec = workspace.services?.find(item => item.id === serviceId);
  if (!spec) throw notFound("Workspace service not found.", {
    code: DETAIL_CODES.SERVICE_NOT_FOUND, workspaceId: workspace.id, serviceId,
  });
  return spec;
}

function launchSettings({ command, cwd = ".", env = {}, port, urlTemplate, healthPath, healthTimeoutMs }: WorkspaceServiceSpec) {
  const { preferred, envVar = "PORT", protocol = "http" } = port ?? {};
  return { command, cwd, env, preferred, envVar, protocol, urlTemplate, healthPath, healthTimeoutMs };
}

function preserveServiceExtensions(service: WorkspaceServiceSpec, previous?: WorkspaceServiceSpec): WorkspaceServiceSpec {
  if (!previous) return service;
  const { id, name, command, cwd, env, port, urlTemplate, healthPath, healthTimeoutMs, autoStart, ...extensions } = previous;
  const { preferred, envVar, protocol, ...portExtensions } = port ?? {};
  return {
    ...extensions,
    ...service,
    ...(service.port !== undefined || Object.keys(portExtensions).length > 0
      ? { port: { ...portExtensions, ...service.port } } : {}),
  };
}

function childEnvironment(spec: WorkspaceServiceSpec, lease: WorkspacePortLease): NodeJS.ProcessEnv {
  const portVar = spec.port?.envVar ?? "PORT";
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(?:HIKOO_|VORTEX_PLUGIN_|LD_|DYLD_)/i.test(key) && !isReservedWorkspaceServiceEnvKey(key))),
    ...spec.env,
  };
  if (process.platform === "win32") {
    for (const key of Object.keys(env))
      if (key.toUpperCase() === portVar.toUpperCase()) delete env[key];
  }
  return { ...env, [portVar]: String(lease.port), HIKOO_WORKSPACE_ID: lease.workspaceId, HIKOO_SERVICE_ID: lease.serviceId };
}

async function httpHealthy(
  protocol: "http" | "https", port: number, path: string, cancellation: AbortSignal, timeoutMs: number,
): Promise<LoopbackHost | undefined> {
  const request = protocol === "https" ? httpsRequest : httpRequest;
  const controller = new AbortController();
  const signal = AbortSignal.any([cancellation, controller.signal, AbortSignal.timeout(Math.ceil(timeoutMs))]);
  const pathname = path.replaceAll("#", "%23").replaceAll("\\", "%5C");
  const check = (host: string) => new Promise<boolean>(resolve => {
    const url = new URL(`${protocol}://${host}:${port}${pathname}`);
    const req = request(url, { agent: false, signal, headers: { host: `localhost:${port}` } }, response => {
      const code = response.statusCode ?? 0;
      response.destroy();
      resolve(code >= 200 && code < 400);
    });
    req.once("error", () => resolve(false));
    req.end();
  });
  try {
    const ipv6 = check("[::1]").catch(() => false);
    if (await check("127.0.0.1")) return "127.0.0.1";
    if (await ipv6) return "[::1]";
  } finally { controller.abort(); }
}

export class WorkspaceServiceSupervisor {
  private readonly workspaceQueue = new KeyedSerialQueue();
  private readonly serviceQueue = new KeyedSerialQueue();
  private readonly runs = new Map<string, ServiceRun>();
  private readonly ownedPgids = new Set<number>();
  private readonly mutations = new Set<Promise<unknown>>();
  private readonly ports: PortRegistry;
  private disposing?: Promise<void>;

  constructor(private readonly home: string, runtimeDir: string, private readonly options: SupervisorOptions = {}) {
    this.ports = new PortRegistry(runtimeDir, {
      onCollected: ({ workspaceId, serviceId }) => this.emit(workspaceId, "port-changed", serviceId),
    });
  }

  activeServiceCount(): number {
    let count = 0;
    for (const run of this.runs.values()) if (running(run) || run.child) count++;
    return count;
  }

  recover(): Promise<void> {
    return this.ports.recoverManaged(async lease => {
      const { pid, pgid, allocatedAt, updatedAt } = lease;
      if (!pid) return true;
      const pidAlive = isProcessAlive(pid), groupAlive = pgid !== undefined && isProcessGroupAlive(pgid);
      if (!pidAlive && !groupAlive) return true;
      if (pid === process.pid || (process.platform !== "win32" && pgid !== pid)) return false;
      try {
        // POSIX ps reports whole seconds. The recorded process must start inside its lease's spawn window.
        const allocated = Date.parse(allocatedAt);
        const earliestStart = process.platform === "win32" ? allocated : Math.floor(allocated / 1_000) * 1_000;
        const startedAt = pidAlive ? await (this.options.managedProcessStartedAt ?? managedProcessStartedAt)(pid, pgid) : undefined;
        if (startedAt === undefined || !Number.isFinite(startedAt)) {
          if (pgid === undefined || !isProcessGroupAlive(pgid)) return !isProcessAlive(pid);
          if (!await isManagedOrphanGroup(lease, pgid, earliestStart)) return false;
        } else if (startedAt < earliestStart || startedAt > Date.parse(updatedAt)) return true;
        return stopOwnedPid(pid, { pgid, graceMs: 2_000 });
      } catch (error) {
        this.backgroundError(error);
        return false;
      }
    });
  }

  listPorts(workspaceId?: string): Promise<WorkspacePortLease[]> { return this.ports.list(workspaceId); }

  methods(): Methods {
    return {
      "workspace.services.list": async p => {
        const { workspaceId } = parseWithSchema(workspaceInput, p);
        return this.workspaceQueue.run(workspaceId, async () => {
          const { workspace, rootIdentity } = await this.readWorkspace(workspaceId);
          const ports = await this.ports.list(workspaceId);
          return { workspaceId, portRange: workspace.portRange, services: this.snapshots(workspace, rootIdentity), ports };
        });
      },
      "workspace.services.save": async p => this.save(parseWithSchema(saveInput, p)),
      "workspace.services.start": async p => this.start(parseWithSchema(startInput, p)),
      "workspace.services.stop": async p => this.stop(parseWithSchema(stopInput, p)),
      "workspace.services.restart": async p => this.start(parseWithSchema(startInput, p), true),
      "workspace.services.logs": async p => {
        const { workspaceId, serviceId, tailLines = 100 } = parseWithSchema(logsInput, p);
        const { workspace, rootIdentity } = await this.readWorkspace(workspaceId);
        declaredService(workspace, serviceId);
        const logs = this.runAtRoot({ workspaceId, serviceId }, rootIdentity)?.logs;
        return { workspaceId, serviceId, ...(logs?.read(tailLines) ?? { lines: [], truncated: false, totalLines: 0 }) };
      },
      "workspace.ports.list": async p => {
        const { workspaceId } = parseWithSchema(listPortsInput, p);
        const leases = await this.listPorts(workspaceId);
        if (workspaceId !== undefined) {
          await this.readWorkspace(workspaceId);
          return { leases };
        }
        const ids = [...new Set(leases.map(lease => lease.workspaceId))];
        const names = new Map(await Promise.all(ids.map(async id =>
          [id, await registeredWorkspace(this.home, id).then(entry => entry.name, () => undefined)] as const)));
        return { leases: leases.map(lease => ({ ...lease, workspaceName: names.get(lease.workspaceId) })) };
      },
      "workspace.ports.allocate": async p => {
        const input = parseWithSchema(allocateInput, p);
        if (input.urlTemplate !== undefined) validateWorkspaceServiceUrl(input.urlTemplate, "urlTemplate");
        return this.mutate(input.workspaceId, async () => {
          const { workspace } = await this.readWorkspace(input.workspaceId);
          const result = await this.ports.allocate(input, workspace.portRange);
          this.emit(input.workspaceId, "port-changed", input.serviceId);
          return result;
        });
      },
      "workspace.ports.register": async p => {
        const input = parseWithSchema(registerInput, p);
        if (input.url !== undefined) validateWorkspaceServiceUrl(input.url, "url");
        return this.mutate(input.workspaceId, async () => {
          const { workspace } = await this.readWorkspace(input.workspaceId);
          const result = await this.ports.register(input, workspace.portRange);
          this.emit(input.workspaceId, "port-changed", input.serviceId);
          return result;
        });
      },
      "workspace.ports.release": async p => {
        const input = parseWithSchema(releaseInput, p);
        return this.mutate(input.workspaceId, async () => {
          if (!input.all) await this.readWorkspace(input.workspaceId);
          const result = await this.ports.release(input);
          if (result.released.length) this.emit(input.workspaceId, "port-changed", input.all ? undefined : input.serviceId);
          return result;
        });
      },
    };
  }

  dispose(): Promise<void> {
    return this.disposing ??= this.stopAll();
  }

  private async stopAll() {
    await Promise.allSettled(this.mutations);
    await this.stopRuns([...this.runs.values()].filter(run => run.cleanupPending));
    this.runs.clear();
  }

  private mutate<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    if (this.disposing) throw unavailable("Workspace services are shutting down.");
    const result = this.workspaceQueue.run(workspaceId, work);
    this.mutations.add(result);
    const remove = () => { this.mutations.delete(result); };
    void result.then(remove, remove);
    return result;
  }

  private emit(workspaceId: string, reason: WorkspaceServicesChangedEvent["reason"], serviceId?: string) {
    this.options.emit?.({ workspaceId, reason, ...(serviceId !== undefined && { serviceId }) });
  }

  private async readWorkspace(workspaceId: string) {
    const registration = await registeredWorkspace(this.home, workspaceId);
    try {
      const root = await realpath(registration.rootPath);
      const manifest = await inspectWorkspacePath(root, ".hikoo/workspace.json");
      const workspace = manifest.info.isFile() ? await readWorkspaceFile(root) : undefined;
      if (workspace?.id !== workspaceId) throw workspaceNotFound(workspaceId);
      await verifyWorkspacePath(root, manifest.relativePath, manifest.identity);
      const rootIdentity = root + "\0" + manifest.identity.split("/", 1)[0];
      return { root, rootIdentity, workspace, manifest };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "NOT_FOUND") throw workspaceNotFound(workspaceId);
      throw error;
    }
  }

  private runAtRoot(ref: ServiceRef, rootIdentity: string): ServiceRun | undefined {
    const key = serviceKey(ref), run = this.runs.get(key);
    if (!run || run.rootIdentity === rootIdentity) return run;
    // Keep the ownership record for a stale live process until it can be reaped.
    if (!run.cleanupPending) this.runs.delete(key);
  }

  private snapshot(workspaceId: string, spec: WorkspaceServiceSpec, rootIdentity: string): WorkspaceServiceSnapshot {
    const current = this.runAtRoot({ workspaceId, serviceId: spec.id }, rootIdentity);
    const restartRequired = current && running(current) &&
      !isDeepStrictEqual(launchSettings(current.snapshot.spec), launchSettings(spec));
    return { status: "stopped", ...current?.snapshot, spec, ...(restartRequired && { restartRequired: true }) };
  }

  private snapshots(workspace: WorkspaceFile, rootIdentity: string) {
    return (workspace.services ?? []).map(spec => this.snapshot(workspace.id, spec, rootIdentity));
  }

  private save(input: z.infer<typeof saveInput>) {
    const { workspaceId } = input;
    return this.mutate(workspaceId, async () => {
      const services = input.services === undefined ? undefined : validateWorkspaceServices(input.services);
      const range = input.portRange == null ? input.portRange : validateWorkspacePortRange(input.portRange);
      const { root, rootIdentity, workspace, manifest } = await this.readWorkspace(workspaceId);
      const next = { ...workspace };
      let removed: ServiceRef[] = [], stoppedServiceIds: string[] = [];
      if (services !== undefined) {
        const previous = new Map(workspace.services?.map(spec => [spec.id, spec]));
        next.services = services.map(spec => preserveServiceExtensions(spec, previous.get(spec.id)));
        const retained = new Set(services.map(spec => spec.id));
        const known = new Set([...previous.keys(), ...this.runsInWorkspace(workspaceId).map(run => run.serviceId)]);
        removed = [...known].filter(serviceId => !retained.has(serviceId)).map(serviceId => ({ workspaceId, serviceId }));
        ({ stoppedServiceIds } = await this.stopRuns(removed));
      }
      if (range === null) delete next.portRange;
      else if (range !== undefined) next.portRange = { ...workspace.portRange, ...range };
      await verifyWorkspacePath(root, manifest.relativePath, manifest.identity);
      await writeWorkspaceFile(root, next);
      for (const ref of removed) this.runs.delete(serviceKey(ref));
      this.options.openDataChanged?.({ kind: "workspace", id: workspaceId });
      this.emit(workspaceId, "config-saved");
      return { workspaceId, portRange: next.portRange, services: this.snapshots(next, rootIdentity), stoppedServiceIds };
    });
  }

  private async start(input: z.infer<typeof startInput>, restart = false) {
    const { workspaceId, serviceId, waitReadyMs = START_WAIT_MS } = input;
    const { run, spec } = await this.mutate(workspaceId, () => this.serviceQueue.run(serviceKey(input), async () => {
      if (restart) {
        const { workspace } = await this.readWorkspace(workspaceId);
        declaredService(workspace, serviceId);
        await this.stopOne(input);
      }
      return this.startOne(input);
    }));
    if (run.snapshot.status === "starting" && waitReadyMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([run.settled, new Promise<void>(resolve => { timer = setTimeout(resolve, waitReadyMs); })]);
      } finally { clearTimeout(timer); }
      if (run.observedExit || run.probe.signal.aborted || performance.now() >= run.healthDeadline) await run.settled;
    }
    if (!running(run)) throw this.startFailed(run);
    return { service: this.snapshot(workspaceId, spec, run.rootIdentity), lease: run.lease };
  }

  private async startOne(ref: ServiceRef) {
    const { workspaceId, serviceId } = ref, key = serviceKey(ref);
    const { root, rootIdentity, workspace } = await this.readWorkspace(workspaceId);
    const spec = declaredService(workspace, serviceId), previous = this.runAtRoot(ref, rootIdentity);
    if (previous && running(previous)) return { run: previous, spec };
    if (this.runs.get(key)?.cleanupPending) {
      await this.stopOne(ref);
      if (!previous) this.runs.delete(key);
    }
    if (process.platform === "darwin") await ensureMacLoginShellPath();
    const location = await inspectWorkspacePath(root, spec.cwd ?? "", true);
    if (!location.info.isDirectory()) throw notFound("Workspace service directory not found.");
    const { lease, fallbackFromPreferred } = await this.ports.allocate({
      workspaceId, serviceId, preferred: spec.port?.preferred, protocol: spec.port?.protocol,
      urlTemplate: spec.urlTemplate, label: spec.name,
    }, workspace.portRange, "managed");
    let settle!: () => void;
    const run: ServiceRun = {
      workspaceId, serviceId, rootIdentity, lease, logs: previous?.logs ?? new ServiceLogs(),
      snapshot: { spec, status: "starting", port: lease.port, url: lease.url, fallbackFromPreferred, startedAt: new Date().toISOString() },
      probe: new AbortController(),
      healthDeadline: performance.now() + (spec.healthTimeoutMs ?? this.options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS),
      cleanupPending: true, observedExit: false, settled: new Promise(resolve => { settle = resolve; }), settle,
    };
    this.runs.set(key, run);
    this.options.activityChanged?.();
    try {
      const latest = await this.readWorkspace(workspaceId);
      if (latest.rootIdentity !== rootIdentity) throw workspaceNotFound(workspaceId);
      declaredService(latest.workspace, serviceId);
      const current = await inspectWorkspacePath(root, location.relativePath, true);
      if (current.identity !== location.identity || !current.info.isDirectory()) throw forbidden("Workspace service directory changed.");
      const [command, ...args] = Array.isArray(spec.command) ? spec.command : process.platform === "win32"
        ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", spec.command]
        : ["/bin/sh", "-c", spec.command];
      const child = run.child = await spawnOwned(command, args, { cwd: current.path, env: childEnvironment(spec, lease), stdio: ["ignore", "pipe", "pipe"] });
      const pid = child.pid!;
      this.ownedPgids.add(pid);
      this.watchExit(run, child);
      run.logs.pipe(child.stdout, "stdout");
      run.logs.pipe(child.stderr, "stderr");
      const pgid = process.platform === "win32" ? undefined : pid;
      run.lease = await this.ports.bindManaged(ref, pid, pgid);
      run.snapshot = { ...run.snapshot, pid, pgid };
      run.logs.append("system", "Service starting.");
      this.emit(workspaceId, "service-state", serviceId);
      void this.monitorHealth(run).catch(error => this.backgroundError(error));
      return { run, spec };
    } catch (error) {
      await this.finish(run, { status: "error", lastError: message(error) }).catch(cleanupError => this.backgroundError(cleanupError));
      if (isVortexError(error) && (error.code === "FORBIDDEN" || error.code === "NOT_FOUND")) throw error;
      throw this.startFailed(run);
    }
  }

  private watchExit(run: ServiceRun, child: ChildProcess): void {
    const ended = (result: Termination) => {
      if (run.observedExit) return;
      run.observedExit = true;
      void this.workspaceQueue.run(run.workspaceId, () => this.serviceQueue.run(serviceKey(run), async () => {
        if (running(run) && run.cleanupPending) await this.finish(run, result);
      })).catch(error => this.backgroundError(error));
    };
    const exited = (exitCode: number | null, signal: NodeJS.Signals | null) => ended(exitCode === 0 && !signal
      ? { status: "exited", exitCode, signal }
      : { status: "error", exitCode, signal, lastError: `Service exited with ${signal ?? `code ${exitCode}`}.` });
    child.once("error", error => ended({ status: "error", lastError: message(error) }));
    child.once("exit", exited);
    if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode, child.signalCode);
  }

  private async monitorHealth(run: ServiceRun) {
    const { workspaceId, serviceId, lease: { protocol, port }, probe } = run;
    const { healthPath } = run.snapshot.spec, signal = probe.signal, started = performance.now();
    const slowStartAt = started + (this.options.slowStartMs ?? SLOW_START_MS);
    let host: LoopbackHost | undefined, lastError = "Service health check timed out.";
    try {
      while (!signal.aborted && !run.observedExit && performance.now() < run.healthDeadline) {
        const remaining = run.healthDeadline - performance.now();
        host = protocol !== "tcp" && healthPath
          ? await httpHealthy(protocol, port, healthPath, signal, Math.max(1, Math.min(1_000, remaining)))
          : await portListeningHost(port, signal);
        if (host && performance.now() < run.healthDeadline) break;
        host = undefined;
        if (!run.snapshot.slowStart && performance.now() >= slowStartAt && performance.now() < run.healthDeadline) {
          await this.serviceQueue.run(serviceKey(run), async () => {
            if (signal.aborted || run.observedExit || run.snapshot.status !== "starting") return;
            run.snapshot = { ...run.snapshot, slowStart: true };
            run.logs.append("system", "Service is starting slowly. Continuing health checks.");
            this.emit(workspaceId, "service-state", serviceId);
          });
        }
        const interval = performance.now() - started < 10_000 ? 250 : 1_000;
        const nextDeadline = run.snapshot.slowStart ? run.healthDeadline : Math.min(slowStartAt, run.healthDeadline);
        const wait = Math.min(interval, nextDeadline - performance.now());
        if (wait > 0 && !signal.aborted && !run.observedExit) await delay(wait, undefined, { signal });
      }
    } catch (error) {
      if (signal.aborted) return;
      lastError = message(error);
    }
    if (signal.aborted || run.observedExit) return;
    await this.workspaceQueue.run(workspaceId, () => this.serviceQueue.run(serviceKey(run), async () => {
      if (signal.aborted || run.observedExit || !running(run)) return;
      if (host) {
        try { run.lease = await this.ports.readyManaged(run.lease, host); }
        catch (error) {
          await this.finish(run, { status: "error", lastError: message(error) });
          return;
        }
        if (run.observedExit) return;
        const { slowStart: _slowStart, ...snapshot } = run.snapshot;
        run.snapshot = { ...snapshot, status: "ready", url: run.lease.url };
        run.logs.append("system", "Service ready.");
        run.settle();
        this.emit(workspaceId, "service-state", serviceId);
      } else {
        await this.finish(run, { status: "error", lastError });
      }
    }));
  }

  private startFailed(run: ServiceRun) {
    const { lastError = "Service stopped before it was ready.", exitCode, signal } = run.snapshot;
    return failedPrecondition(lastError, {
      code: DETAIL_CODES.SERVICE_START_FAILED, workspaceId: run.workspaceId, serviceId: run.serviceId, lastError, exitCode, signal,
    });
  }

  private async finish(run: ServiceRun, termination: Termination): Promise<WorkspacePortLease[]> {
    run.probe.abort();
    try {
      if (run.child) {
        const pid = run.child.pid!;
        if (!this.ownedPgids.has(pid) || !await stopOwned(run.child, { graceMs: 2_000 }))
          throw failedPrecondition("Could not confirm that the owned service process group stopped.");
        this.ownedPgids.delete(pid);
        run.child = undefined;
      }
      const released = await this.ports.releaseManaged(run);
      run.cleanupPending = false;
      return released;
    } catch (error) {
      termination = { ...termination, status: "error", lastError: message(error) };
      throw error;
    } finally {
      const { spec, startedAt, pgid, pid, url, port } = run.snapshot;
      run.snapshot = { spec, startedAt, stoppedAt: new Date().toISOString(), ...termination,
        ...(run.child && { pgid, pid, url, port }) };
      run.logs.append("system", termination.lastError ?? `Service ${termination.status}.`);
      run.settle();
      this.options.activityChanged?.();
      this.emit(run.workspaceId, "service-state", run.serviceId);
    }
  }

  private async stop(input: z.infer<typeof stopInput>) {
    const { workspaceId, serviceId, releaseAllPorts = false } = input;
    return this.mutate(workspaceId, async () => {
      if (serviceId !== undefined) {
        const { workspace, rootIdentity } = await this.readWorkspace(workspaceId);
        const spec = declaredService(workspace, serviceId);
        const result = await this.stopRuns([{ workspaceId, serviceId }]);
        return { workspaceId, ...result, service: this.snapshot(workspaceId, spec, rootIdentity) };
      }
      const runs = this.runsInWorkspace(workspaceId);
      const result = await this.stopRuns(runs.filter(run => run.cleanupPending));
      const released = await this.ports.releaseWorkspace(workspaceId, releaseAllPorts);
      for (const run of runs) this.runs.delete(serviceKey(run));
      this.emit(workspaceId, "workspace-stopped");
      return { workspaceId, ...result, releasedPorts: [...result.releasedPorts, ...released.map(lease => lease.port)] };
    });
  }

  private runsInWorkspace(workspaceId: string) {
    return [...this.runs.values()].filter(run => run.workspaceId === workspaceId);
  }

  private async stopOne(ref: ServiceRef) {
    const run = this.runs.get(serviceKey(ref));
    if (run?.cleanupPending) return { stopped: true, released: await this.finish(run, { status: "stopped" }) };
    const released = await this.ports.releaseManaged(ref);
    if (released.length) this.emit(ref.workspaceId, "port-changed", ref.serviceId);
    return { stopped: false, released };
  }

  private async stopRuns(refs: ServiceRef[]) {
    const results = await Promise.allSettled(refs.map(ref => this.serviceQueue.run(serviceKey(ref), () => this.stopOne(ref))));
    const stoppedServiceIds: string[] = [], releasedPorts: number[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      if (result.value.stopped) stoppedServiceIds.push(refs[index].serviceId);
      releasedPorts.push(...result.value.released.map(lease => lease.port));
    }
    return { stoppedServiceIds, releasedPorts };
  }

  private backgroundError(error: unknown): void {
    console.warn("[throne:workspace-services]", message(error));
  }
}
