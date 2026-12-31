import { createPrivateKey, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  failedPrecondition, forbidden, invalidArgument, isValidHikooId, MOBILE_DEVICE_ID, MOBILE_HOST_ID, MOBILE_MUTUAL_OFFER_TTL_MS,
  MOUNTED_TARGET_KINDS, notFound, unavailable,
  type BoundHostProfile, type NodeCapabilitiesProfile, type PairedRemoteNodeSnapshot, type RemoteFeature,
} from "@hikoo-core/ai-law-contracts";
import { generateMobileSigningKey, KeyedSerialQueue, mobileIdentityId, mobilePublicKey, parseWithSchema, readJsonFile, SerialQueue, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { RemoteThroneClient } from "./remote-throne-client.js";
import { parseRemotePairingCode } from "./remote-node-transport.js";
import { hostCallTimeoutMs } from "./turn-rpc.js";

const hostId = z.string().regex(MOBILE_HOST_ID);
const deviceId = z.string().regex(MOBILE_DEVICE_ID);
const workspaceId = z.string().refine(isValidHikooId);
const bindingSchema = z.object({
  hostId, hostAlias: z.string(), hostSigningPublicKey: z.string(), deviceId,
  endpoints: z.object({ lan: z.array(z.string()), privateNet: z.array(z.string()), relayUrl: z.string().optional() }),
  pairedAt: z.string(), lastOnlineAt: z.string().optional(), lastActiveTier: z.enum(["lan", "private", "relay"]).optional(),
});
const capabilitiesSchema = z.object({
  os: z.string(), arch: z.string(), platformTag: z.string(), osRelease: z.string(), toolTags: z.array(z.string()), customTags: z.array(z.string()).optional(),
  harnesses: z.array(z.object({ id: z.string(), name: z.string(), targets: z.array(z.object({
    targetId: z.string(), displayName: z.string(), available: z.boolean(),
  })) })),
  identities: z.array(z.object({ id: z.string(), name: z.string(), harnessId: z.string().optional(), targetId: z.string().optional(),
    avatar: z.string().optional(), available: z.boolean(), default: z.boolean().optional() })),
  targets: z.array(z.object({
    id: z.string(), kind: z.enum(MOUNTED_TARGET_KINDS),
    name: z.string(), state: z.enum(["online", "booted", "available", "offline", "unauthorized"]),
    exclusive: z.boolean(), details: z.record(z.string(), z.string()).optional(), redlineNote: z.string().optional(),
    lease: z.object({ holderKey: z.string(), hubHostId: z.string(), workspaceId: z.string(), memberId: z.string(),
      mode: z.enum(["task", "seat"]), summary: z.string().optional(), acquiredAt: z.string(), expiresAt: z.string() }).optional(),
  })).optional(),
  sandbox: z.object({ supported: z.boolean(), backend: z.string().optional(), reason: z.string().optional() }).optional(),
  envBorrow: z.object({ enabled: z.boolean(), activeCount: z.number().int().nonnegative().optional() }).optional(),
  remoteFeatures: z.array(z.string()).optional(),
  daemonVersion: z.string().optional(),
  probedAt: z.string().optional(),
});
const storeSchema = z.object({
  nodes: z.array(z.object({ binding: bindingSchema, capabilities: capabilitiesSchema.optional(), revoked: z.boolean().optional(),
    registrationDeadline: z.number().optional() })),
  pendingCleanups: z.array(z.object({ hostId, workspaceId, force: z.boolean().optional() })),
  legacyImported: z.boolean().optional(),
  removedBeforeLegacyImport: z.array(hostId).optional(),
});
const keySchema = z.object({ key: z.string(), legacy: z.record(deviceId, z.string()).optional() });
type State = z.infer<typeof storeSchema>;
type StoredNode = State["nodes"][number];
type Cleanup = State["pendingCleanups"][number];
type KeyFile = z.infer<typeof keySchema>;
const keyPath = (root: string) => join(root, "remote-client-key.json");
const nodePath = (root: string) => join(root, "remote-nodes.json");
const workspaceKey = (entry: Cleanup) => entry.hostId + ":" + entry.workspaceId;

function importKey(encoded: string): KeyObject {
  const bytes = Buffer.from(encoded, "base64");
  try {
    const key = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType === "ed25519") return key;
  } catch { /* Key decoding errors do not carry through to the caller. */ }
  finally { bytes.fill(0); }
  throw failedPrecondition("Invalid remote client key.");
}

function exportKey(key: KeyObject): string {
  const bytes = key.export({ format: "der", type: "pkcs8" });
  try { return bytes.toString("base64"); }
  finally { bytes.fill(0); }
}

function selectKey(keys: KeyFile, id?: string): KeyObject {
  const key = importKey((id && keys.legacy?.[id]) || keys.key);
  if (id && clientDeviceId(key) !== id) throw failedPrecondition("Remote binding has no matching client key.");
  return key;
}

function clientDeviceId(key: KeyObject) {
  return mobileIdentityId("dev", mobilePublicKey(key));
}

export async function readRemoteClientKey(root: string, id: string): Promise<KeyObject> {
  return selectKey(keySchema.parse(await readJsonFile(keyPath(root))), id);
}

interface PoolOptions {
  privateRoot: string;
  version?: string;
  localHostId(): Promise<string>;
  clientSigningKey?(): Promise<KeyObject>;
  local(force?: boolean): Promise<NodeCapabilitiesProfile>;
  changed(hostId: string, removed?: true): void;
  event(hostId: string, topic: string, payload: unknown): void;
  forcedCleanup?(hostId: string, workspaceId: string, requestedAt: number): void;
  hostMcp(hostId: string, input: Record<string, unknown>): Promise<unknown>;
  warn(message: string, error: unknown): void;
}

export class RemoteNodePool {
  private readonly queue = new SerialQueue();
  private readonly workspaces = new KeyedSerialQueue();
  private readonly clients = new Map<string, RemoteThroneClient>();
  private readonly missingFeatures = new Map<string, Set<RemoteFeature>>();
  private stopped = false;

  private constructor(private readonly options: PoolOptions, private state: State, private keys?: KeyFile) {}

  static async open(options: PoolOptions) {
    const [state, keys] = await Promise.all([readJsonFile(nodePath(options.privateRoot)), readJsonFile(keyPath(options.privateRoot))]);
    const pool = new RemoteNodePool(options, state === undefined ? { nodes: [], pendingCleanups: [] } : storeSchema.parse(state),
      keys === undefined ? undefined : keySchema.parse(keys));
    for (const row of pool.state.nodes) await pool.track(row);
    return pool;
  }

  private async save(next: State) {
    await writeJsonAtomic(nodePath(this.options.privateRoot), next, { mode: 0o600 });
    this.state = next;
  }

  private async saveKeys(keys: KeyFile) {
    await writeJsonAtomic(keyPath(this.options.privateRoot), keys, { mode: 0o600 });
    this.keys = keys;
  }

  private async clientIdentity(device?: string): Promise<KeyObject> {
    const primary = await this.options.clientSigningKey?.();
    if (primary && (device === undefined || clientDeviceId(primary) === device)) return primary;
    if (this.keys) return selectKey(this.keys, device);
    if (device !== undefined) throw failedPrecondition("Remote binding has no matching client key.");
    const key = generateMobileSigningKey();
    await this.saveKeys({ key: exportKey(key) });
    return key;
  }

  private clientOptions(id: string, identity: KeyObject) {
    return {
      identity, cacheRoot: join(this.options.privateRoot, "remote-asset-cache"), deviceName: "Hikoo Hub", localVersion: this.options.version,
      onHostMcp: (input: Record<string, unknown>) => {
        if (!this.state.nodes.some(node => node.binding.hostId === id) || this.stopped) throw forbidden("Remote node binding is no longer active.");
        return this.options.hostMcp(id, input);
      },
    };
  }

  private async track(row: StoredNode, client?: RemoteThroneClient) {
    const { hostId: id, deviceId: device } = row.binding;
    if (this.stopped || row.revoked) return;
    if (!client) {
      try {
        const identity = await this.clientIdentity(device);
        if (this.stopped) return;
        client = RemoteThroneClient.track(row.binding, { ...this.clientOptions(id, identity), registrationDeadline: row.registrationDeadline });
      }
      catch (error) { this.options.warn("Could not open saved remote node binding.", error); return; }
    }
    const tracked = client;
    this.clients.get(id)?.close();
    this.clients.set(id, tracked);
    tracked.onStateChanged(target => {
      if (this.clients.get(id) !== tracked || this.stopped) return;
      if (target.status === "connected") this.missingFeatures.delete(id);
      this.options.changed(id);
      if (target.status === "connected" || target.status === "revoked")
        void this.update(id, tracked).catch(error => this.options.warn("Could not update remote node profile.", error));
    });
    tracked.onEvent((topic, payload) => this.options.event(id, topic, payload));
  }

  private async update(id: string, client: RemoteThroneClient, force = false) {
    const capabilities = client.target.status === "connected"
      ? await client.request("remote.node.capabilities", { force }, 10_000).then(value => capabilitiesSchema.parse(value)).catch(() => undefined)
      : undefined;
    await this.queue.run(async () => {
      if (this.stopped || this.clients.get(id) !== client) return;
      const current = this.state.nodes.find(node => node.binding.hostId === id);
      if (!current) return;
      const row = { binding: { ...client.profile, pairedAt: current.binding.pairedAt },
        capabilities: capabilities ?? current.capabilities, revoked: client.target.status === "revoked" || undefined };
      await this.save({ ...this.state, nodes: this.state.nodes.map(node => node === current ? row : node) });
    });
    this.options.changed(id);
    if (client.target.status === "connected") {
      for (const entry of this.state.pendingCleanups.filter(item => item.hostId === id))
        await this.workspaces.run(workspaceKey(entry), () => this.finishCleanup(entry))
          .catch(error => this.options.warn("Could not retry remote workspace cleanup.", error));
    }
  }

  private binding(row: StoredNode): BoundHostProfile {
    const profile = this.clients.get(row.binding.hostId)?.profile;
    if (!profile || (profile.lastOnlineAt ?? "") < (row.binding.lastOnlineAt ?? "")) return row.binding;
    return { ...profile, pairedAt: row.binding.pairedAt };
  }

  private snapshot(row: StoredNode): PairedRemoteNodeSnapshot {
    const client = this.clients.get(row.binding.hostId);
    const { hostId: id, hostAlias, pairedAt, lastOnlineAt } = this.binding(row);
    const errorCode = client?.target.errorCode ?? (this.missingFeatures.get(id)?.size ? "REMOTE_FEATURE_UNSUPPORTED" : undefined);
    const remoteVersion = client?.target.remoteVersion ?? row.capabilities?.daemonVersion;
    const localVersion = this.options.version ?? client?.target.localVersion;
    return { hostId: id, hostAlias, pairedAt, lastOnlineAt,
      connectionStatus: row.revoked ? "revoked" : client?.target.status ?? "offline", tier: client?.target.tier ?? row.binding.lastActiveTier,
      capabilities: row.capabilities, ...(errorCode && { errorCode }), ...(remoteVersion && { remoteVersion }),
      ...(localVersion && { localVersion }) };
  }

  async list(params: Record<string, unknown> = {}) {
    const { includeBindings, bindingsOnly } = parseWithSchema(z.strictObject({
      includeBindings: z.boolean().optional(), bindingsOnly: z.boolean().optional(),
    }), params);
    const bindings = () => ({ bindings: this.state.nodes.map(row => this.binding(row)), legacyImported: this.state.legacyImported === true });
    if (bindingsOnly) return bindings();
    const local = await this.options.local();
    return { local, nodes: this.state.nodes.map(row => this.snapshot(row)), ...(includeBindings && bindings()) };
  }

  async pair(params: Record<string, unknown>) {
    const { code } = parseWithSchema(z.strictObject({ code: z.string() }), params);
    const { hid: id } = parseRemotePairingCode(code);
    const client = await this.queue.run(async () => {
      if (this.stopped) throw unavailable("Remote node pool is stopping.");
      if (id === await this.options.localHostId())
        throw invalidArgument("A runtime node cannot pair with itself.", { code: "REMOTE_MUTUAL_SELF_PAIR" });
      const client = await RemoteThroneClient.pair(code, this.clientOptions(id, await this.clientIdentity()));
      try {
        const existing = this.state.nodes.find(node => node.binding.hostId === id);
        const row = { binding: client.profile, capabilities: existing?.capabilities };
        await this.save({ ...this.state, nodes: [...this.state.nodes.filter(node => node.binding.hostId !== id), row] });
        await this.track(row, client);
        return client;
      } catch (error) { client.close(); throw error; }
    });
    await this.update(id, client);
    const row = this.state.nodes.find(node => node.binding.hostId === id);
    if (!row) throw notFound("Remote node was removed during pairing.");
    return { node: this.snapshot(row) };
  }

  upsert(params: Record<string, unknown>) {
    const { binding, updateOnly } = parseWithSchema(z.strictObject({ binding: bindingSchema, updateOnly: z.boolean().optional() }), params);
    return this.queue.run(() => this.storeBinding(binding, updateOnly === true));
  }

  adoptMutual(binding: BoundHostProfile) {
    const deadline = Date.parse(binding.pairedAt) + MOBILE_MUTUAL_OFFER_TTL_MS;
    return this.queue.run(() => this.storeBinding(binding, false, deadline));
  }

  private async storeBinding(binding: BoundHostProfile, updateOnly: boolean, registrationDeadline?: number) {
    if (this.stopped) throw unavailable("Remote node pool is stopping.");
    const id = binding.hostId;
    const old = this.state.nodes.find(row => row.binding.hostId === id);
    if (updateOnly && (!old || old.revoked || old.binding.deviceId !== binding.deviceId)) return { saved: false };
    if (mobileIdentityId("host", binding.hostSigningPublicKey) !== id) throw failedPrecondition("Invalid remote host binding.");
    const nextBinding = { ...binding, pairedAt: old && (updateOnly || !old.revoked) ? old.binding.pairedAt : binding.pairedAt };
    if (updateOnly && old && (old.binding.lastOnlineAt ?? "") > (binding.lastOnlineAt ?? "")) return { saved: true };
    const row = updateOnly ? { ...old, binding: nextBinding } : { binding: nextBinding, capabilities: old?.capabilities, registrationDeadline };
    if (updateOnly && isDeepStrictEqual(row, old)) return { saved: true };
    if (!updateOnly) await this.clientIdentity(binding.deviceId);
    const nodes = old ? this.state.nodes.map(item => item === old ? row : item) : [...this.state.nodes, row];
    await this.save({ ...this.state, nodes });
    if (!updateOnly) await this.track(row);
    this.options.changed(id);
    return { saved: true };
  }

  remove(params: Record<string, unknown>) {
    const { hostId: id } = parseWithSchema(z.strictObject({ hostId }), params);
    return this.queue.run(async () => {
      const nodes = this.state.nodes.filter(node => node.binding.hostId !== id);
      if (nodes.length === this.state.nodes.length) return { removed: false };
      const removedBeforeLegacyImport = this.state.legacyImported ? undefined :
        [...new Set([...(this.state.removedBeforeLegacyImport ?? []), id])];
      await this.save({ ...this.state, nodes, removedBeforeLegacyImport });
      const client = this.clients.get(id);
      this.clients.delete(id);
      client?.close();
      this.options.changed(id, true);
      return { removed: true };
    });
  }

  async refresh(params: Record<string, unknown>) {
    const { hostId: id, force } = parseWithSchema(z.strictObject({ hostId: hostId.optional(), force: z.boolean().optional() }), params);
    const nodes = [...this.clients].filter(([key]) => id === undefined || id === key);
    await Promise.all(nodes.map(async ([key, client]) => {
      await client.retry().catch(() => {});
      await this.update(key, client, force);
    }));
    if (force) await this.options.local(true);
    return this.list();
  }

  importLegacy(params: Record<string, unknown>) {
    const { nodes, key } = parseWithSchema(z.strictObject({ nodes: z.array(bindingSchema), key: z.string().optional() }), params);
    return this.queue.run(async () => {
      if (this.state.legacyImported) return { imported: 0 };
      const candidates = nodes.filter(node => !this.state.removedBeforeLegacyImport?.includes(node.hostId));
      const primary = candidates.length ? await this.options.clientSigningKey?.() : undefined;
      const primaryId = primary && clientDeviceId(primary);
      const legacyId = key && clientDeviceId(importKey(key));
      const keys = key && legacyId && legacyId !== primaryId
        ? (this.keys ? { ...this.keys, legacy: { ...this.keys.legacy, [legacyId]: key } } : { key }) : this.keys;
      const next = [...this.state.nodes];
      const imported: StoredNode[] = [];
      for (const binding of candidates) {
        const index = next.findIndex(row => row.binding.hostId === binding.hostId);
        const current = next[index];
        if (current) {
          if (current.binding.deviceId === binding.deviceId && Date.parse(binding.pairedAt) < Date.parse(current.binding.pairedAt)) {
            next[index] = { ...current, binding: { ...current.binding, pairedAt: binding.pairedAt } };
          }
          continue;
        }
        if (mobileIdentityId("host", binding.hostSigningPublicKey) !== binding.hostId || (!keys && binding.deviceId !== primaryId)) {
          throw failedPrecondition("A legacy node binding does not match its signing key.");
        }
        if (binding.deviceId !== primaryId && keys) selectKey(keys, binding.deviceId);
        const row = { binding };
        next.push(row);
        imported.push(row);
      }
      if (keys && keys !== this.keys) await this.saveKeys(keys);
      await this.save({ ...this.state, nodes: next, legacyImported: true, removedBeforeLegacyImport: undefined });
      for (const row of imported) { await this.track(row); this.options.changed(row.binding.hostId); }
      return { imported: imported.length };
    });
  }

  async request<TResult>(id: string, method: string, params: Record<string, unknown>): Promise<TResult> {
    const needsCleanWorkspace = method === "remote.env.prepare" || method === "remote.workspace.prepareContext" || method === "remote.workspace.applyBaseline" ||
      method === "remote.member.call" && (params.method === "sessions.openMember" || params.method === "sessions.resume" ||
        params.method === "harness.listSessions");
    if (needsCleanWorkspace) {
      const entry = { hostId: id, workspaceId: workspaceId.parse(params.workspaceId) };
      if (method === "remote.env.prepare") {
        // Preparation can wait for a prior command's directory. Hold the pool queue only for cleanup.
        const { receipt } = await this.workspaces.run(workspaceKey(entry), async () => {
          if ((await this.finishCleanup(entry)).pending) throw this.connectionError();
          return { receipt: this.requestConnected<TResult>(id, method, params) };
        });
        return receipt;
      }
      return this.workspaces.run(workspaceKey(entry), async () => {
        if ((await this.finishCleanup(entry)).pending) throw unavailable("Remote node is offline.", { code: "NODE_OFFLINE" });
        return this.requestConnected<TResult>(id, method, params);
      });
    }
    return this.requestConnected<TResult>(id, method, params);
  }

  supports(id: string, feature: RemoteFeature) { return this.clients.get(id)?.target.remoteFeatures?.includes(feature) === true; }

  requireFeature(id: string, feature: RemoteFeature) {
    const client = this.clients.get(id);
    if (!client || client.target.status !== "connected") throw this.connectionError(client);
    if (this.supports(id, feature)) return;
    const missing = this.missingFeatures.get(id) ?? new Set<RemoteFeature>();
    if (!missing.has(feature)) {
      missing.add(feature);
      this.missingFeatures.set(id, missing);
      this.options.changed(id);
    }
    throw failedPrecondition("The remote Hikoo version does not support " + feature + ". Upgrade that computer.",
      { code: "REMOTE_FEATURE_UNSUPPORTED", feature, remoteVersion: client.target.remoteVersion, localVersion: this.options.version });
  }

  private connectionError(client?: RemoteThroneClient) {
    if (client?.target.errorCode === "PROTOCOL_INCOMPATIBLE") return failedPrecondition(
      "Incompatible remote runtime. Upgrade both computers to a compatible Hikoo version.", { code: "PROTOCOL_INCOMPATIBLE",
        remoteVersion: client.target.remoteVersion, localVersion: this.options.version ?? client.target.localVersion });
    return unavailable("Remote node is offline.", { code: "NODE_OFFLINE" });
  }

  private async requestConnected<TResult>(id: string, method: string, params: Record<string, unknown>): Promise<TResult> {
    const client = this.clients.get(id);
    if (client?.target.status !== "connected") throw this.connectionError(client);
    try { return await client.request<TResult>(method, params, hostCallTimeoutMs(method, params)); }
    catch (error) {
      if (client.target.status !== "connected" || this.clients.get(id) !== client)
        throw unavailable("Remote node is offline.", { code: "NODE_OFFLINE" });
      throw error;
    }
  }

  async cleanup(input: Record<string, unknown>) {
    const entry = parseWithSchema(z.strictObject({ hostId, workspaceId, force: z.boolean().optional() }), input);
    const requestedAt = Date.now();
    return this.workspaces.run(workspaceKey(entry), async () => {
      await this.queue.run(async () => {
        const pending = this.state.pendingCleanups.find(item => workspaceKey(item) === workspaceKey(entry));
        if (!pending || (!pending.force && entry.force)) await this.save({ ...this.state,
          pendingCleanups: [...this.state.pendingCleanups.filter(item => item !== pending), entry] });
      });
      const result = await this.finishCleanup(entry);
      if (entry.force) this.options.forcedCleanup?.(entry.hostId, entry.workspaceId, requestedAt);
      return result;
    });
  }

  private async finishCleanup(entry: Cleanup) {
    const matches = (item: Cleanup) => workspaceKey(item) === workspaceKey(entry);
    const pending = this.state.pendingCleanups.find(matches);
    if (!pending) return { pending: false };
    const clear = () => this.queue.run(() => this.save({ ...this.state, pendingCleanups: this.state.pendingCleanups.filter(item => !matches(item)) }));
    try { await this.requestConnected(entry.hostId, "remote.workspace.cleanup", { workspaceId: entry.workspaceId, ...(pending.force && { force: true }) }); }
    catch (error) {
      if ((error as { details?: { code?: string } }).details?.code === "NODE_OFFLINE") return { pending: true };
      if (!pending.force && (error as { code?: string }).code === "BUSY") await clear();
      throw error;
    }
    await clear();
    return { pending: false };
  }

  close() {
    this.stopped = true;
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}
