import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import {
  conflict, DEFAULT_PORT_RANGE, DETAIL_CODES, failedPrecondition,
  type WorkspacePortLease, type WorkspacePortLeaseKind, type WorkspacePortRange, type WorkspaceServicesRpc,
} from "@hikoo-core/ai-law-contracts";
import { isProcessAlive, isProcessGroupAlive, readJsonFile, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";

export const workspacePortNumber = z.number().int().min(1024).max(65535);
export const workspacePortProtocol = z.enum(["http", "https", "tcp"]);
export const workspacePortPid = z.number().int().min(1).max(0x7fffffff);

const leaseSchema = z.object({
  workspaceId: hikooIdSchema,
  serviceId: hikooIdSchema,
  port: workspacePortNumber,
  kind: z.enum(["managed", "external"]),
  protocol: workspacePortProtocol,
  url: z.string(),
  urlIsDefault: z.boolean().optional(),
  pid: workspacePortPid.optional(),
  pgid: workspacePortPid.optional(),
  label: z.string().optional(),
  allocatedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  seenListeningAt: z.iso.datetime().optional(),
  requestedPreferred: workspacePortNumber.optional(),
});
const registrySchema = z.object({
  version: z.literal(1),
  updatedAt: z.iso.datetime(),
  leases: z.array(leaseSchema),
});

type StoredLease = z.infer<typeof leaseSchema>;
type Allocate = WorkspaceServicesRpc["workspace.ports.allocate"];
type Register = WorkspaceServicesRpc["workspace.ports.register"];
type Release = WorkspaceServicesRpc["workspace.ports.release"];
type ServiceRef = Pick<WorkspacePortLease, "workspaceId" | "serviceId">;

const leaseKey = ({ workspaceId, serviceId }: ServiceRef) => workspaceId + "\0" + serviceId;
const toLease = ({ seenListeningAt: _, requestedPreferred: __, urlIsDefault: ___, ...lease }: StoredLease): WorkspacePortLease => lease;
export type LoopbackHost = "127.0.0.1" | "[::1]";
const defaultUrl = (protocol: string, port: number, host: LoopbackHost = "127.0.0.1") => `${protocol}://${host}:${port}`;

function portConflict(lease: StoredLease, message: string, suggestedPort?: number) {
  const { port, workspaceId, serviceId, kind, label } = lease;
  return conflict(message, {
    code: DETAIL_CODES.PORT_CONFLICT, port, conflict: { workspaceId, serviceId, kind, label }, suggestedPort,
  });
}

function canBind(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolve(host === "::1" && (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT"));
    });
    server.listen({ host, port, exclusive: true, ipv6Only: host === "::1" }, () => server.close(error => resolve(!error)));
  });
}

export async function canBindPort(port: number): Promise<boolean> {
  return await canBind("127.0.0.1", port) && await canBind("::1", port);
}

function connects(host: string, port: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = createConnection({ host, port, signal });
    const fail = () => { socket.destroy(); resolve(false); };
    let timeout = setTimeout(fail, 200);
    socket.once("error", fail);
    socket.once("close", () => clearTimeout(timeout));
    socket.once("connect", () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => socket.destroy(), 150);
      socket.resume();
      socket.end();
      resolve(true);
    });
  });
}

export async function portListeningHost(port: number, signal?: AbortSignal): Promise<LoopbackHost | undefined> {
  if (await connects("127.0.0.1", port, signal)) return "127.0.0.1";
  if (await connects("::1", port, signal)) return "[::1]";
}

export async function isPortListening(port: number, signal?: AbortSignal): Promise<boolean> {
  return await portListeningHost(port, signal) !== undefined;
}

interface PortRegistryOptions {
  canBind?: typeof canBindPort;
  isListening?: typeof isPortListening;
  isAlive?: typeof isProcessAlive;
  now?: () => number;
  unboundGraceMs?: number;
  onCollected?(lease: WorkspacePortLease): void;
  warn?(message: string): void;
}

export class PortRegistry {
  private readonly file: string;
  private readonly queue = new SerialQueue();
  private readonly managed = new Set<string>();
  private readonly canBind: typeof canBindPort;
  private readonly listening: typeof portListeningHost;
  private readonly alive: typeof isProcessAlive;
  private readonly now: () => number;
  private readonly unboundGraceMs: number;
  private leases?: StoredLease[];

  constructor(runtimeDir: string, private readonly options: PortRegistryOptions = {}) {
    this.file = join(runtimeDir, "ports.json");
    this.canBind = options.canBind ?? canBindPort;
    const { isListening } = options;
    this.listening = isListening ? async (port, signal) => await isListening(port, signal) ? "127.0.0.1" : undefined
      : portListeningHost;
    this.alive = options.isAlive ?? isProcessAlive;
    this.now = options.now ?? Date.now;
    this.unboundGraceMs = options.unboundGraceMs ?? 60_000;
  }

  gc(): Promise<void> {
    return this.queue.run(async () => { await this.activeLeases(); });
  }

  recoverManaged(stop: (lease: WorkspacePortLease) => Promise<boolean>): Promise<void> {
    return this.queue.run(async () => {
      const leases = this.leases ??= await this.read();
      const retired = new Set<StoredLease>();
      for (const lease of leases) {
        if (lease.kind === "managed" && !this.managed.has(leaseKey(lease)) && await stop(toLease(lease))) retired.add(lease);
      }
      if (retired.size) {
        await this.persist(leases.filter(lease => !retired.has(lease)));
        for (const lease of retired) this.options.onCollected?.(toLease(lease));
      }
      await this.activeLeases();
    });
  }

  list(workspaceId?: string): Promise<WorkspacePortLease[]> {
    return this.queue.run(async () => (await this.activeLeases())
      .filter(lease => workspaceId === undefined || lease.workspaceId === workspaceId).map(toLease));
  }

  allocate(input: Allocate["input"], range: WorkspacePortRange = DEFAULT_PORT_RANGE,
    kind: WorkspacePortLeaseKind = "external"): Promise<Allocate["result"]> {
    return this.queue.run(async () => {
      const leases = await this.activeLeases();
      const key = leaseKey(input), previous = leases.find(lease => leaseKey(lease) === key);
      if (previous?.kind === "managed" && (kind === "external" || !this.managed.has(key))) throw this.managedPort(previous);
      if (previous?.kind === "external" && kind === "managed")
        throw portConflict(previous, "This service ID already has an active external port.");
      const { preferred } = input;
      const reusable = previous?.kind === kind &&
        (preferred === undefined || preferred === previous.port || preferred === previous.requestedPreferred) ? previous : undefined;
      const taken = new Set(leases.map(lease => lease.port));
      const port = reusable?.port ?? (preferred !== undefined && !taken.has(preferred) && await this.canBind(preferred)
        ? preferred : await this.findPort(range, taken));
      if (port === undefined) {
        throw conflict("No available port in the workspace range.", {
          code: DETAIL_CODES.PORT_RANGE_EXHAUSTED, workspaceId: input.workspaceId, range,
        });
      }
      const protocol = input.protocol ?? reusable?.protocol ?? "http";
      const previousUrl = reusable?.protocol === protocol ? reusable.url : undefined;
      const url = input.urlTemplate?.replaceAll("{port}", String(port)) ?? previousUrl ?? defaultUrl(protocol, port);
      const lease = { ...this.updatedLease(input, port, kind, protocol, url, reusable),
        urlIsDefault: input.urlTemplate === undefined && (previousUrl === undefined || reusable?.urlIsDefault === true),
        requestedPreferred: preferred ?? reusable?.requestedPreferred };
      await this.replaceLease(leases, key, lease);
      if (kind === "managed") this.managed.add(key);
      return { lease: toLease(lease), fallbackFromPreferred: !reusable && preferred !== undefined && preferred !== port,
        reused: Boolean(reusable) };
    });
  }

  register(input: Register["input"], range: WorkspacePortRange = DEFAULT_PORT_RANGE): Promise<Register["result"]> {
    return this.queue.run(async () => {
      const leases = await this.activeLeases();
      const key = leaseKey(input), previous = leases.find(lease => leaseKey(lease) === key);
      if (previous?.kind === "managed") throw this.managedPort(previous);
      if (input.pid !== undefined && !this.alive(input.pid)) throw failedPrecondition("The port owner process is not running.", { pid: input.pid });
      const occupied = leases.find(lease => lease.port === input.port && leaseKey(lease) !== key);
      if (occupied) {
        const suggestedPort = await this.findPort(range, new Set(leases.map(lease => lease.port)));
        throw portConflict(occupied, "The port is already registered to another service.", suggestedPort);
      }
      const reusable = previous?.port === input.port ? previous : undefined;
      const protocol = input.protocol ?? reusable?.protocol ?? "http";
      const host = await this.listening(input.port);
      const previousUrl = reusable?.protocol === protocol ? reusable.url : undefined;
      const urlIsDefault = input.url === undefined && (previousUrl === undefined || reusable?.urlIsDefault === true);
      const url = input.url ?? (urlIsDefault && host ? defaultUrl(protocol, input.port, host)
        : previousUrl ?? defaultUrl(protocol, input.port));
      const lease = { ...this.updatedLease(input, input.port, "external", protocol, url, reusable), urlIsDefault };
      if (host) lease.seenListeningAt = lease.updatedAt;
      else if (lease.pid !== undefined && urlIsDefault) delete lease.seenListeningAt;
      await this.replaceLease(leases, key, lease);
      return { lease: toLease(lease), listening: host !== undefined };
    });
  }

  bindManaged(input: ServiceRef, pid: number, pgid?: number): Promise<WorkspacePortLease> {
    return this.queue.run(async () => {
      const leases = await this.activeLeases(), key = leaseKey(input);
      const previous = leases.find(lease => leaseKey(lease) === key);
      if (previous?.kind !== "managed" || !this.managed.has(key)) throw failedPrecondition("Managed port reservation was lost.");
      const lease = { ...previous, pid, pgid, updatedAt: new Date(this.now()).toISOString() };
      await this.replaceLease(leases, key, lease);
      return toLease(lease);
    });
  }

  readyManaged(input: WorkspacePortLease, host: LoopbackHost): Promise<WorkspacePortLease> {
    return this.queue.run(async () => {
      const leases = this.leases ??= await this.read(), key = leaseKey(input);
      const previous = leases.find(lease => leaseKey(lease) === key);
      if (previous?.kind !== "managed" || !this.managed.has(key) || previous.pid !== input.pid || previous.port !== input.port)
        throw failedPrecondition("Managed port reservation was lost.");
      const url = defaultUrl(previous.protocol, previous.port, host);
      if (!previous.urlIsDefault || previous.url === url) return toLease(previous);
      const lease = { ...previous, url, updatedAt: new Date(this.now()).toISOString() };
      await this.replaceLease(leases, key, lease);
      return toLease(lease);
    });
  }

  release(input: Release["input"]): Promise<Release["result"]> {
    return this.queue.run(async () => {
      const { workspaceId, serviceId, all } = input;
      const leases = await this.activeLeases();
      const released = await this.removeLeases(leases, lease => {
        if (lease.workspaceId !== workspaceId || (serviceId !== undefined && lease.serviceId !== serviceId)) return false;
        if (lease.kind !== "managed") return true;
        if (all) return false;
        throw this.managedPort(lease);
      });
      return { workspaceId, released };
    });
  }

  releaseManaged(input: ServiceRef): Promise<WorkspacePortLease[]> {
    return this.queue.run(async () => {
      const key = leaseKey(input), leases = await this.activeLeases();
      const lease = leases.find(lease => lease.kind === "managed" && leaseKey(lease) === key);
      if (!lease) return [];
      if (!this.managed.has(key)) throw this.managedPort(lease);
      await this.persist(leases.filter(row => row !== lease));
      this.managed.delete(key);
      return [toLease(lease)];
    });
  }

  releaseWorkspace(workspaceId: string, releaseExternal: boolean): Promise<WorkspacePortLease[]> {
    return this.queue.run(async () => this.removeLeases(await this.activeLeases(), lease =>
      lease.workspaceId === workspaceId && (lease.kind === "external" ? releaseExternal : !this.managed.has(leaseKey(lease)))));
  }

  private managedPort(lease: WorkspacePortLease) {
    const message = this.managed.has(leaseKey(lease)) ? "Stop the managed service to release its port."
      : "A managed port from an earlier daemon is still active. Check the existing service before retrying.";
    return failedPrecondition(message, {
      code: DETAIL_CODES.SERVICE_MANAGED_PORT, workspaceId: lease.workspaceId, serviceId: lease.serviceId, port: lease.port,
    });
  }

  private async findPort(range: WorkspacePortRange, taken: ReadonlySet<number>): Promise<number | undefined> {
    for (let port = range.start; port <= range.end; port++)
      if (!taken.has(port) && await this.canBind(port)) return port;
  }

  private updatedLease(
    { workspaceId, serviceId, pid, label }: Allocate["input"],
    port: number, kind: WorkspacePortLeaseKind, protocol: WorkspacePortLease["protocol"], url: string, previous?: StoredLease,
  ): StoredLease {
    const now = new Date(this.now()).toISOString();
    return { ...previous, workspaceId, serviceId, port, kind, protocol, url, pid: pid ?? previous?.pid, label: label ?? previous?.label,
      allocatedAt: previous?.allocatedAt ?? now, updatedAt: now };
  }

  private replaceLease(leases: StoredLease[], key: string, lease: StoredLease) {
    const index = leases.findIndex(row => leaseKey(row) === key);
    const updated = [...leases];
    if (index === -1) updated.push(lease);
    else updated[index] = lease;
    return this.persist(updated);
  }

  private async removeLeases(leases: StoredLease[], matches: (lease: StoredLease) => boolean): Promise<WorkspacePortLease[]> {
    const kept: StoredLease[] = [], removed: StoredLease[] = [];
    for (const lease of leases) (matches(lease) ? removed : kept).push(lease);
    if (removed.length) await this.persist(kept);
    return removed.map(toLease);
  }

  private async read(): Promise<StoredLease[]> {
    let stored;
    try { stored = await readJsonFile<unknown>(this.file); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      stored = null;
    }
    if (stored === undefined) return [];
    const parsed = registrySchema.safeParse(stored);
    if (parsed.success) {
      const { leases } = parsed.data;
      if (new Set(leases.map(leaseKey)).size === leases.length && new Set(leases.map(lease => lease.port)).size === leases.length)
        return leases;
    }
    (this.options.warn ?? console.warn)("[throne:ports] Invalid ports.json. Rebuilding the port registry.");
    await this.persist([]);
    return [];
  }

  private async activeLeases() {
    const leases = this.leases ??= await this.read(), now = this.now();
    const kept: StoredLease[] = [], collected: StoredLease[] = [];
    let refreshed = false;
    for (const lease of leases) {
      if (lease.kind === "managed") {
        if (this.managed.has(leaseKey(lease))) {
          kept.push(lease);
          continue;
        }
        const ownerAlive = (lease.pid !== undefined && this.alive(lease.pid)) ||
          (lease.pgid !== undefined && isProcessGroupAlive(lease.pgid));
        if (ownerAlive && await this.listening(lease.port)) kept.push(lease);
        else collected.push(lease);
      } else if (lease.pid !== undefined && !this.alive(lease.pid)) {
        collected.push(lease);
      } else if (lease.pid !== undefined && (!lease.urlIsDefault || lease.seenListeningAt)) {
        kept.push(lease);
      } else {
        const host = await this.listening(lease.port);
        if (host) {
          const seenListeningAt = new Date(now).toISOString();
          const url = lease.urlIsDefault ? defaultUrl(lease.protocol, lease.port, host) : lease.url;
          kept.push({ ...lease, seenListeningAt, url });
          refreshed ||= seenListeningAt !== lease.seenListeningAt || url !== lease.url;
        } else {
          const stale = lease.pid === undefined && (lease.seenListeningAt || now - Date.parse(lease.updatedAt) > this.unboundGraceMs);
          (stale ? collected : kept).push(lease);
        }
      }
    }
    if (!collected.length && !refreshed) return leases;
    await this.persist(kept);
    for (const lease of collected) this.options.onCollected?.(toLease(lease));
    return kept;
  }

  private async persist(leases: StoredLease[]) {
    await writeJsonAtomic(this.file, { version: 1, updatedAt: new Date(this.now()).toISOString(), leases }, { mode: 0o600 });
    this.leases = leases;
  }
}
