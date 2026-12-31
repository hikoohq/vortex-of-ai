import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { busy, callerKey, forbidden, invalidArgument, isRemoteCallerScopeId, isSupplyEntryId, isValidHikooId, MAX_CHAT_IMAGE_LIMIT, MOBILE_DEVICE_ID,
  CHAT_IMAGE_MIME_TYPES, notFound, notSupported, type DispatchBaselineManifest, type HarnessSessionStatus, type HarnessTurnResult,
  type AuthorizedAssetMountSpec, type RemoteExecutionContext, type RemoteLaneMount, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { legacyPermissionIdentity, readCatalog, readGroup, readResource, removeResource, readSessionIndex, resolveEffectivePermissionMode,
  readWorkspaceFile, resolveWorkspaceExtraWritePaths, validateGroup, validateWorkspaceAssetDirs, validateWorkspaceFile,
  workspaceTransferPath, writeGroup, writeResource, writeWorkspaceFile, memberPaths,
  type Group, type WorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, KeyedSerialQueue, parseWithSchema, readJsonFile, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { assertWorkspaceTransferPaths, existingRemoteDirectory, RemoteWorkspaceSync, manifestSchema, ownedRemoteDirectory, remoteRepoRelativePath,
  rollbackCheckout } from "./remote-workspace-sync.js";
import { assetSource, RemoteAssetBridge, type AssetMount } from "./remote-asset-bridge.js";
import type { MemberBinding } from "./member-keys.js";
import { deviceLeaseInput, RemoteDeviceLeaseTable } from "./remote-device-leases.js";
import { WakeInhibitor } from "./wake-inhibitor.js";
import type { RemoteTargetsListResult } from "@hikoo-core/ai-law-contracts";

export const remoteMemberOwner = "vortex.core";
export const remoteMemberCallerPrefix = "remote-member/";
export const remoteMemberEvent = "core.remoteMembers.event";
const id = z.string().refine(isValidHikooId);
const coordinates = z.object({ workspaceId: id, memberId: id });
const argsSchema = z.record(z.string(), z.unknown());
const laneSchema = z.object({
  id: z.string().refine(isRemoteCallerScopeId),
  branch: z.string().min(1).max(255), mode: z.enum(["lane-writer", "lane-mirror", "legacy-seat"]),
  targetEnvIds: z.array(z.string().min(1).max(256)).optional(),
});
const rpcMethods = new Set([
  "sessions.openMember", "sessions.resume", "sessions.listRecords", "sessions.history", "sessions.nativeCandidates",
  "harness.listSessions", "harness.listAdapters", "harness.send", "harness.steer", "harness.command", "harness.interrupt", "harness.status",
  "harness.sessionFileSize", "harness.history", "harness.closeSession",
]);
const deliveryMethods = new Set(["harness.send", "harness.steer", "harness.command"]);

// The Hub needs session state and lineage. Account, provider and model bindings stay on the Worker.
function portableStatus(value: unknown) {
  const { state, nativeSessionId, reason, availableCommands, metrics } = value as HarnessSessionStatus;
  const { model: _model, ...usage } = metrics ?? {};
  return { state, nativeSessionId, reason, availableCommands, ...(metrics && { metrics: usage }) };
}

function portableSession(value: unknown) {
  const { id, recordId, targetId, nativeSessionId, status, warnings } = value as Record<string, unknown>;
  return { id, recordId, targetId, nativeSessionId, status: status && portableStatus(status), warnings };
}

const serviceMethods = {
  start: "workspace.services.start", stop: "workspace.services.stop", restart: "workspace.services.restart", logs: "workspace.services.logs",
} as const;

interface Seat {
  deviceId: string;
  workspaceId: string;
  memberId: string;
  workspaceKey: string;
  seatKey: string;
  lane?: RemoteLaneMount;
  caller: RpcCallContext;
  root: string;
  cache: string;
  sends: Map<string, Promise<unknown>>;
  calls: number;
  working: boolean;
  leaseId?: string;
  heartbeat?: NodeJS.Timeout;
  wake?: () => void;
}

interface HostOptions {
  home: string;
  storageRoot?(): string;
  wake?: WakeInhibitor;
  leases?: RemoteDeviceLeaseTable;
  targets?(): Promise<RemoteTargetsListResult>;
  mount?(key: string): Promise<AuthorizedAssetMountSpec>;
  authorized?(deviceId: string): boolean;
  call(plugin: string, method: string, params: Record<string, unknown>, caller: RpcCallContext): Promise<unknown>;
  reverse<T>(deviceId: string, method: string, params: Record<string, unknown>): Promise<T>;
  event(deviceId: string, topic: string, params: unknown): void;
  revokeWorkspaceKeys(workspaceId: string): Promise<void>;
}

export class RemoteMemberHost {
  private readonly sync = new RemoteWorkspaceSync();
  private readonly assets = new RemoteAssetBridge();
  private readonly seats = new Map<string, Seat>();
  private readonly writes = new KeyedSerialQueue();
  private readonly wake: WakeInhibitor;
  private readonly leases: RemoteDeviceLeaseTable;
  private readonly revoking = new Set<string>();
  private readonly authorization = new Map<string, number>();
  private readonly preparing = new Map<string, Set<Promise<unknown>>>();
  private readonly revocationPending = new Map<string, Seat>();

  constructor(private readonly options: HostOptions) {
    this.wake = options.wake ?? new WakeInhibitor();
    this.leases = options.leases ?? new RemoteDeviceLeaseTable();
  }

  private storageRoot() { return this.options.storageRoot?.() ?? this.options.home; }

  private authorized(deviceId: string, generation = this.authorization.get(deviceId) ?? 0) {
    return !this.revoking.has(deviceId) && this.options.authorized?.(deviceId) !== false &&
      generation === (this.authorization.get(deviceId) ?? 0);
  }

  private requireAuthorization(deviceId: string, generation?: number) {
    if (!this.authorized(deviceId, generation)) throw forbidden("This node pairing is no longer authorized.");
  }

  private base(deviceId: string, workspaceId: string) {
    if (!MOBILE_DEVICE_ID.test(deviceId)) throw forbidden("Remote workspace access requires a paired node.");
    const hub = deviceId.replace("hk_dev_", "hk_host_");
    return join(this.storageRoot(), "remote-workspaces", hub, id.parse(workspaceId));
  }

  private workspaceKey(deviceId: string, workspaceId: string, memberId: string) {
    return "rmt-" + createHash("sha256").update(JSON.stringify([deviceId, workspaceId, memberId])).digest("hex").slice(0, 32);
  }

  private resolveSeat(deviceId: string, workspaceId: string, memberId: string, lane?: RemoteLaneMount): Seat {
    const base = this.base(deviceId, workspaceId);
    const seatKey = this.workspaceKey(deviceId, workspaceId, id.parse(memberId));
    const shared = lane && lane.mode !== "legacy-seat";
    const zone = lane?.mode === "lane-mirror" ? "mirrors" : "lanes";
    const workspaceKey = shared ? "rmt-" + zone + "-" + this.workspaceKey(deviceId, workspaceId, lane.id).slice(4) : seatKey;
    const caller: RpcCallContext = { callerKind: "host", callerId: remoteMemberCallerPrefix + seatKey };
    return this.seats.get(seatKey) ?? {
      deviceId, workspaceId, memberId, workspaceKey, seatKey, lane, caller,
      root: shared ? join(base, zone, id.parse(lane.id)) : join(base, "seats", memberId), cache: join(base, "cache"),
      sends: new Map<string, Promise<unknown>>(), calls: 0, working: false,
    } satisfies Seat;
  }

  get active() { return [...this.seats.values()].some(seat => seat.calls > 0 || seat.working); }
  private activeInTree(seat: Seat) {
    return [...this.seats.values()].some(open => open.root === seat.root && (open.calls > 0 || open.working));
  }

  async invoke(deviceId: string, method: string, raw: Record<string, unknown>): Promise<unknown> {
    this.requireAuthorization(deviceId);
    if (method === "remote.workspace.prepareContext") return this.prepare(deviceId, raw as unknown as RemoteExecutionContext);
    if (method === "remote.workspace.cleanup") return this.cleanup(deviceId, id.parse(raw.workspaceId));
    const { workspaceId, memberId } = parseWithSchema(coordinates, raw);
    const snapshot = (method === "remote.workspace.snapshot" || ["snapshot", "read", "drop"].some(op => method === "remote.workspace.bundle." + op)) &&
      raw.mount !== undefined ? parseWithSchema(laneSchema, raw.mount) : undefined;
    const seat = this.resolveSeat(deviceId, workspaceId, memberId, snapshot);
    if (snapshot && (snapshot.mode === "lane-mirror" || seat.lane && seat.lane.id !== snapshot.id))
      throw forbidden("The requested lane is outside this snapshot scope.");
    if (!snapshot && !this.seats.has(seat.seatKey))
      throw notFound("Remote seat context has not been prepared.", { code: "REMOTE_SEAT_NOT_PREPARED" });
    if (method === "remote.member.call") return this.callMember(seat, raw);
    if (method === "remote.leases.manage") return this.manageDeviceLease(seat, raw);
    if (method === "remote.workspace.snapshot") {
      if (seat.lane?.mode === "lane-mirror") throw forbidden("A mirror is not the authoritative lane.");
      return this.writes.run(this.base(deviceId, workspaceId), async () => {
        const workspace = await readWorkspaceFile(seat.root);
        if (!workspace || (workspace.repos.length && !await this.manifest(seat))) return { needsBaseline: true };
        const member = (await readGroup(seat.root))?.members.find(row => row.id === memberId);
        const outputs = parseWithSchema(z.array(z.string().transform(workspaceTransferPath)).default([]), raw.outputPaths);
        const assetDirs = raw.assetDirs === undefined ? workspace.assetDirs : validateWorkspaceAssetDirs(raw.assetDirs);
        const sources = await this.sync.snapshot(seat.root, { ...workspace, assetDirs }, seat.root,
          member?.cwd && resolve(seat.root, member.cwd), memberId, outputs);
        return { workspaceId, memberId, dispatchId: id.parse(raw.dispatchId), repos: sources.map(source => source.pin) };
      });
    }
    return this.writes.run(this.base(deviceId, workspaceId), async () => {
      if (!snapshot && !this.seats.has(seat.seatKey)) throw notFound("Remote seat context has been removed.");
      const previous = await this.manifest(seat);
      if (method === "remote.workspace.applyBaseline") {
        const { assetDirs: _assets, outputPaths: _outputs, ...input } = raw;
        const manifest = parseWithSchema(manifestSchema, input);
        if (previous?.dispatchId === manifest.dispatchId) return previous;
        if (this.activeInTree(seat)) {
          if (seat.lane?.mode === "lane-writer" && previous) return { ...previous, memberId };
          if (seat.lane?.mode === "lane-mirror" && previous?.repos.length === manifest.repos.length &&
              previous.repos.every(pin => manifest.repos.some(row => row.repoId === pin.repoId && row.dispatchBaseOid === pin.dispatchBaseOid)))
            return { ...previous, memberId };
          throw busy("The remote seat is running a turn.");
        }
        const workspace = await this.workspace(seat);
        const paths = this.transferPaths(workspace, raw);
        if (manifest.repos.length !== workspace.repos.length || manifest.repos.some(pin =>
          !workspace.repos.some(repo => repo.id === pin.repoId && join(seat.root, pin.relativePath) === repo.path)))
          throw invalidArgument("Git baseline does not match the prepared remote repositories.");
        if (seat.lane) {
          const undo: Array<() => Promise<unknown>> = [];
          const applied = await this.sync.checkoutLane(seat.cache, seat.root, manifest, seat.lane, previous, false, undo,
            paths);
          try { await writeJsonAtomic(this.manifestPath(seat), applied, { mode: 0o600 }); }
          catch (error) { return rollbackCheckout(undo, error); }
          return applied;
        }
        await this.sync.checkout(seat.cache, seat.root, manifest, previous,
          () => writeJsonAtomic(this.manifestPath(seat), manifest, { mode: 0o600 }), paths);
        return manifest;
      }
      if (method.startsWith("remote.workspace.bundle.")) {
        const operation = method.slice("remote.workspace.bundle.".length);
        if (operation === "collect") {
          if (seat.lane?.mode === "lane-mirror" || !await this.canWrite(seat)) return null;
          if (this.activeInTree(seat)) throw busy("The remote checkout still has an active turn.");
        }
        const workspace = await this.workspace(seat);
        if (!workspace.repos.some(repo => repo.id === raw.repoId)) throw invalidArgument("Unknown remote repository.");
        return this.sync.bundle(seat.cache, seat.root, operation, raw, previous, seat.lane,
          operation === "collect" ? this.transferPaths(workspace, raw) : undefined);
      }
      throw notSupported("Unknown remote workspace operation.");
    });
  }

  private transferPaths(workspace: WorkspaceFile, raw: Record<string, unknown>) {
    const assets = raw.assetDirs === undefined ? workspace.assetDirs ?? [] : validateWorkspaceAssetDirs(raw.assetDirs);
    const outputs = parseWithSchema(z.array(z.string().transform(workspaceTransferPath)).default([]), raw.outputPaths);
    return [...assets.map(asset => asset.path), ...outputs];
  }

  async assetOperation(deviceId: string, method: string, raw: Record<string, unknown>, hostId: string) {
    const generation = this.authorization.get(deviceId) ?? 0;
    this.requireAuthorization(deviceId, generation);
    const source = parseWithSchema(assetSource, raw);
    const read = method === "manifest" || method === "readChunk";
    const scope = source.sourceScope;
    if (read && (scope.kind !== "remote-seat" || scope.hostId !== hostId)) throw forbidden("This is not the requested asset source.");
    const from = read && scope.kind === "remote-seat" ? scope : undefined;
    const memberId = from?.memberId ?? id.parse(raw.memberId);
    const seat = this.resolveSeat(deviceId, source.workspaceId, memberId, from?.lane);
    if (from && (seat.lane?.mode === "lane-mirror" || from.lane?.id !== seat.lane?.id || from.lane?.branch !== seat.lane?.branch))
      throw forbidden("The requested lane is outside this asset scope.");
    const assetFor = async () => {
      const root = await existingRemoteDirectory(this.storageRoot(), seat.root);
      const workspace = await this.workspace(seat);
      await this.member(seat);
      const asset = raw.asset === undefined ? workspace.assetDirs?.find(row => row.id === source.assetId)
        : validateWorkspaceAssetDirs([raw.asset])[0];
      if (asset?.id !== source.assetId || (!read && asset.nodeIds && !asset.nodeIds.includes(hostId)))
        throw forbidden("This asset is outside the requested workspace or subscription.");
      let mount: AssetMount | undefined;
      if (asset.hostMountKey) {
        const authorized = await this.options.mount?.(asset.hostMountKey);
        if (!authorized) throw forbidden("The asset mount must be authorized on this node.");
        mount = { root: authorized.hostPath, readOnly: authorized.mode === "ro", prefix: asset.path };
      }
      return { root, workspace, asset, mount };
    };
    if (method === "readChunk") {
      const { root, mount, asset } = await assetFor();
      if (!String(raw.path).startsWith(asset.path + "/")) throw forbidden("The file is outside this asset directory.");
      const chunk = await this.assets.read(root, raw, mount);
      this.requireAuthorization(deviceId, generation);
      return chunk;
    }
    return this.writes.run(this.base(deviceId, source.workspaceId), async () => {
      this.requireAuthorization(deviceId, generation);
      const { root, workspace, asset, mount } = await assetFor();
      if (method === "manifest" || method === "begin" || method === "finish")
        await assertWorkspaceTransferPaths(seat.root, { ...workspace, assetDirs: [asset] });
      if (method === "manifest") return this.assets.manifest(root, source, [asset.path], { mount });
      if (method === "finish" && this.activeInTree(seat)) throw busy("The remote checkout still has an active turn.");
      const cache = await existingRemoteDirectory(this.storageRoot(), seat.cache);
      return this.assets.receive({ root, cache, scope: root, mount }, method, raw, [asset.path]);
    });
  }

  private async prepare(deviceId: string, context: RemoteExecutionContext & { assetDirs?: unknown }) {
    const workspaceId = id.parse(context.workspaceId), memberId = id.parse(context.member?.id);
    const generation = this.authorization.get(deviceId) ?? 0;
    const pending = this.preparing.get(deviceId) ?? new Set<Promise<unknown>>();
    const preparing = this.writes.run(this.base(deviceId, workspaceId), async () => {
      this.requireAuthorization(deviceId, generation);
      const lane = parseWithSchema(laneSchema.optional(), context.lane);
      let seat = this.resolveSeat(deviceId, workspaceId, memberId, lane);
      if (this.revocationPending.has(seat.seatKey)) throw busy("Remote seat revocation has not finished.");
      if (lane?.mode === "lane-mirror" && context.member.permissionMode !== "read-only")
        throw forbidden("An out-of-node lane member must be read-only.");
      if (seat.lane?.id !== lane?.id || seat.lane?.branch !== lane?.branch || seat.lane?.mode !== lane?.mode) {
        if (seat.calls || seat.working) throw busy("Wait for the active member turn before moving it to another lane.");
        await this.retire(seat);
        seat = this.resolveSeat(deviceId, workspaceId, memberId, lane);
      }
      const { member, sharedTools, repos, sandbox, portRange, services, rules, workspaceName } = context;
      const leaseId = parseWithSchema(z.string().uuid(), context.leaseId);
      if (!Array.isArray(repos) || typeof rules !== "string") throw invalidArgument("Invalid remote execution context.");
      const config: WorkspaceFile = {
        specVersion: "1", id: seat.workspaceKey, name: workspaceName,
        repos: repos.map(repo => ({ id: repo.id, path: join(seat.root, remoteRepoRelativePath(seat.root, repo.relativePath)), defaultBranch: repo.defaultBranch })),
        sandbox: sandbox && { ...sandbox }, portRange, services, assetDirs: validateWorkspaceAssetDirs(context.assetDirs),
      };
      if (config.repos.some(repo => config.repos.some(other => repo !== other && isPathWithin(repo.path, other.path))))
        throw invalidArgument("Remote repositories must use separate directories.");
      const known = new Set((await readCatalog(this.options.home, ["skill", "mcp", "combination"])).resources.map(tool => tool.kind + ":" + tool.id));
      const tools = (selections: typeof sharedTools) => selections?.filter(tool => known.has(tool.kind + ":" + tool.id));
      const stored = await readGroup(seat.root);
      const group: Group = { specVersion: "1", name: workspaceName, leadMemberId: memberId, rules,
        sharedTools: tools(sharedTools), members: [...(stored?.members.filter(row => row.id !== memberId) ?? []), {
          id: memberId, name: member.name, role: member.role, identity: member.identity, harness: member.harness,
          cwd: member.cwd, instructions: member.instructions, permissionMode: member.permissionMode, tools: tools(member.tools),
          ...(member.fallbackOrigin && { fallbackOrigin: member.fallbackOrigin }),
        }] };
      validateGroup(group);
      validateWorkspaceFile(config);
      const open = this.seats.get(seat.seatKey);
      const hasBaseline = !config.repos.length || Boolean(await this.manifest(seat));
      this.requireAuthorization(deviceId, generation);
      if (open?.calls || open?.working) return { workspaceId: seat.workspaceKey, deferred: true, leaseId: open.leaseId, hasBaseline };
      const workspaceBefore = this.activeInTree(seat) && await this.workspace(seat);
      if (workspaceBefore && JSON.stringify(workspaceBefore.repos) !== JSON.stringify(config.repos))
        throw busy("Wait for the active lane turns before editing its repositories.");
      await ownedRemoteDirectory(this.storageRoot(), seat.root);
      await ownedRemoteDirectory(this.storageRoot(), seat.cache);
      await writeWorkspaceFile(seat.root, config);
      await writeGroup(seat.root, group);
      this.requireAuthorization(deviceId, generation);
      await writeResource(this.options.home, "workspace", seat.workspaceKey, { name: workspaceName, rootPath: seat.root });
      if (!this.authorized(deviceId, generation)) {
        this.revocationPending.set(seat.seatKey, seat);
        this.requireAuthorization(deviceId, generation);
      }
      seat.lane = lane;
      seat.leaseId = context.adoptLease === true ? open?.leaseId ?? leaseId : leaseId;
      this.seats.set(seat.seatKey, seat);
      const skipped = [...(sharedTools ?? []), ...(member.tools ?? [])].filter(tool => !known.has(tool.kind + ":" + tool.id));
      return { workspaceId: seat.workspaceKey, leaseId: seat.leaseId, hasBaseline, skippedTools: skipped.map(tool => tool.id) };
    });
    this.preparing.set(deviceId, pending);
    pending.add(preparing);
    try { return await preparing; }
    finally {
      pending.delete(preparing);
      if (!pending.size) this.preparing.delete(deviceId);
    }
  }

  private manifestPath(seat: Seat) { return join(seat.root, ".hikoo", seat.lane?.mode === "lane-writer" ? "lane-baseline.json" : "dispatch.json"); }
  private manifest(seat: Seat) { return readJsonFile<DispatchBaselineManifest>(this.manifestPath(seat)); }

  private async recordIndex(seat: Seat) {
    const index = await readSessionIndex(seat.root, seat.memberId);
    if (!index) return;
    const records = index.records.map(({ id, identity, harness, harnessId, targetId, harnessDir, nativeSessionId, createdAt, 'x-vortex': extension }) => {
      const predecessor = extension?.predecessorRecordId;
      const pending = nativeSessionId === "" && isSupplyEntryId(extension?.boundSupplyEntry);
      return { id, identity, harness, harnessId, targetId, harnessDir, nativeSessionId, createdAt,
        ...((pending || typeof predecessor === "string") && { "x-vortex": {
          ...(typeof predecessor === "string" && { predecessorRecordId: predecessor }),
          ...(pending && { remoteNativePending: true }),
        } }) };
    });
    return { specVersion: index.specVersion, current: index.current, records };
  }

  private async workspace(seat: Seat) {
    const config = await readWorkspaceFile(seat.root);
    if (!config) throw notFound("Remote seat workspace has been removed.");
    return config;
  }

  private async member(seat: Seat) {
    const member = (await readGroup(seat.root))?.members.find(row => row.id === seat.memberId);
    if (!member) throw notFound("Remote seat context has been removed.");
    return member;
  }

  private async canWrite(seat: Seat) {
    const member = await this.member(seat);
    const { resources } = await readCatalog(this.options.home, ["identity"]);
    return resolveEffectivePermissionMode(member.permissionMode, legacyPermissionIdentity(member, resources)?.permissionMode) !== "read-only";
  }

  private async callMember(seat: Seat, raw: Record<string, unknown>) {
    const { method, params } = parseWithSchema(z.object({ method: z.string(), params: argsSchema.default({}) }), raw);
    if (method === "worktree.manage")
      return this.writes.run(this.base(seat.deviceId, seat.workspaceId), () => this.manageWorktree(seat, params));
    if (method === "remote.recordIndex") return this.recordIndex(seat);
    if (method === "attachments.store") {
      const { dataBase64, mimeType, name } = parseWithSchema(z.strictObject({ dataBase64: z.string().min(1).max(4 * Math.ceil(2 * 1024 * 1024 / 3)),
        mimeType: z.enum(CHAT_IMAGE_MIME_TYPES), name: z.string().optional() }), params);
      const bytes = Buffer.from(dataBase64, "base64");
      if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw invalidArgument("Invalid remote image size.");
      const type = mimeType.split("/")[1];
      const dir = await ownedRemoteDirectory(seat.root, join(seat.root, ".hikoo", "attachments"));
      const path = join(dir, createHash("sha256").update(bytes).digest("hex") + "." + type);
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 }).catch(error => { if (error.code !== "EEXIST") throw error; });
      if (!(await lstat(path)).isFile()) throw forbidden("Remote attachment must be a regular file.");
      return { path, mimeType, bytes: bytes.length, name };
    }
    if (!rpcMethods.has(method)) throw forbidden("The RPC is outside the remote seat scope.");
    const call = (name: string, input: Record<string, unknown>) => this.options.call("vortex.chase", name, input, seat.caller);
    if (method === "harness.listSessions") return (await call(method, params) as unknown[]).map(portableSession);
    if (method === "harness.status") return portableStatus(await call(method, params));
    if (method.startsWith("sessions.")) {
      return this.writes.run(this.base(seat.deviceId, seat.workspaceId), async () => {
        if (this.seats.get(seat.seatKey) !== seat) throw notFound("Remote seat context has been removed.");
        const target = { workspaceId: seat.workspaceKey, memberId: seat.memberId };
        if (method === "sessions.openMember" || method === "sessions.resume") {
          if ((await this.workspace(seat)).repos.length && !await this.manifest(seat))
            throw invalidArgument("Prepare a dispatch baseline before opening a remote session.");
          const extra = parseWithSchema(z.object({ systemPrompt: z.string().optional(), title: z.string().optional() }).optional(), params.extra);
          if (method === "sessions.openMember" && extra?.systemPrompt !== undefined) {
            const { identity } = await this.member(seat);
            const resource = identity && await readResource(this.options.home, "identity", identity);
            if (resource && resource.kind === "identity" && resource.systemPrompt)
              extra.systemPrompt = [resource.systemPrompt, extra.systemPrompt].filter(Boolean).join("\n\n");
          }
          const input = method === "sessions.resume" ? { ...target, recordId: params.recordId } : {
            ...target, hostMcp: [{ name: "hikoo-group-chat" }], ...(extra && { extra }),
            ...(params.handoff !== undefined && { handoff: params.handoff }),
            ...(params.predecessorRecordId !== undefined && { predecessorRecordId: params.predecessorRecordId }),
          };
          const result = await call(method, input);
          try { return { ...portableSession(result), records: await this.recordIndex(seat) }; }
          catch (error) {
            const sessionId = (result as { id?: string }).id;
            if (sessionId) await call("harness.closeSession", { sessionId });
            throw error;
          }
        }
        return call(method, { ...params, ...target });
      });
    }
    if (!deliveryMethods.has(method)) return call(method, params);
    const messageId = parseWithSchema(z.string().min(1).max(240), params.messageId);
    const key = method + ":" + messageId;
    const pending = seat.sends.get(key);
    if (pending) return pending;
    const result = this.deliver(seat, key, () => call(method, params));
    seat.sends.set(key, result);
    const done = () => { if (seat.sends.get(key) === result) seat.sends.delete(key); };
    void result.then(done, done);
    return result;
  }

  private async deliver(seat: Seat, key: string, call: () => Promise<unknown>) {
    const path = join(seat.lane && seat.lane.mode !== "legacy-seat"
      ? memberPaths(seat.root, seat.memberId).harness : join(seat.root, ".hikoo"), "remote-receipts.json");
    const read = () => readJsonFile<Array<{ key: string; result: HarnessTurnResult }>>(path, []);
    const prior = (await read()).find(row => row.key === key);
    if (prior) return prior.result;
    await this.writes.run(this.base(seat.deviceId, seat.workspaceId), async () => {
      if (this.seats.get(seat.seatKey) !== seat) throw notFound("Remote seat context has been removed.");
      seat.calls++;
      this.updateActivity(seat);
    });
    try {
      const result = await call() as HarnessTurnResult;
      await this.writes.run(path, async () => writeJsonAtomic(path, [...(await read()).slice(-255), { key, result }], { mode: 0o600 }));
      return result;
    } finally { seat.calls--; this.updateActivity(seat); }
  }

  observe(owner: string, sessionId: string, event: unknown) {
    if (!owner.startsWith("host:" + remoteMemberCallerPrefix)) return;
    const seat = this.seats.get(owner.slice(("host:" + remoteMemberCallerPrefix).length));
    if (!seat) return;
    const type = (event as { type?: string })?.type;
    const terminal = type === "turn-completed" || type === "turn-failed" || type === "turn-cancelled" || type === "session-closed";
    if (type === "turn-started") seat.working = true;
    if (terminal) {
      seat.working = false;
      this.releaseDevices(seat);
    }
    this.updateActivity(seat);
    const forward = () => this.options.event(seat.deviceId, remoteMemberEvent, { workspaceId: seat.workspaceId, memberId: seat.memberId, sessionId, event });
    if (terminal && seat.sends.size) {
      const { result, messageId = result?.messageId } = event as { result?: HarnessTurnResult; messageId?: string };
      const pending = seat.sends.get("harness.send:" + messageId) ?? seat.sends.get("harness.command:" + messageId);
      if (pending) { void pending.then(forward, forward); return; }
      if (type === "session-closed") { void Promise.allSettled(seat.sends.values()).then(forward); return; }
    }
    forward();
  }

  private updateActivity(seat: Seat) {
    if (seat.calls > 0 || seat.working) seat.wake ??= this.wake.hold();
    else {
      seat.wake?.();
      seat.wake = undefined;
      this.releaseDevices(seat);
    }
  }

  private deviceKey(seat: Seat) {
    return "seat:" + [seat.deviceId.replace("hk_dev_", "hk_host_"), seat.workspaceId, seat.memberId].join(":");
  }

  private releaseDevices(seat: Seat) {
    clearInterval(seat.heartbeat);
    seat.heartbeat = undefined;
    this.leases.release(this.deviceKey(seat));
  }

  private async manageDeviceLease(seat: Seat, input: Record<string, unknown>) {
    const { action, deviceIds } = deviceLeaseInput(input);
    if (!this.options.targets) throw notSupported("Mounted device probes are unavailable.");
    if (action === "list") return { targets: (await this.options.targets()).targets };
    const generation = this.authorization.get(seat.deviceId) ?? 0;
    if (!await this.canWrite(seat)) throw forbidden("A read-only member cannot change device leases.");
    this.requireAuthorization(seat.deviceId, generation);
    const holderKey = this.deviceKey(seat);
    if (action === "release") return { released: this.leases.release(holderKey, deviceIds) };
    if (!deviceIds?.length) throw invalidArgument("Pick at least one device.");
    const { targets } = await this.options.targets();
    this.requireAuthorization(seat.deviceId, generation);
    if (this.seats.get(seat.seatKey) !== seat) throw forbidden("The remote seat is no longer active.");
    if (!seat.working && !seat.calls) throw busy("A device lease requires an active member turn.");
    const selected = this.leases.acquire(targets, deviceIds, { holderKey, mode: "seat",
      hubHostId: seat.deviceId.replace("hk_dev_", "hk_host_"), workspaceId: seat.workspaceId, memberId: seat.memberId });
    seat.heartbeat ??= setInterval(() => this.leases.renew(holderKey), 20_000).unref();
    return { targets: selected };
  }

  disconnect(deviceId: string) {
    for (const seat of this.seats.values()) if (seat.deviceId === deviceId && !seat.calls && !seat.working) this.releaseDevices(seat);
  }

  async revokeDevice(deviceId: string) {
    this.revoking.add(deviceId);
    this.authorization.set(deviceId, (this.authorization.get(deviceId) ?? 0) + 1);
    try {
      await Promise.allSettled(this.preparing.get(deviceId) ?? []);
      for (const seat of this.seats.values()) if (seat.deviceId === deviceId) this.revocationPending.set(seat.seatKey, seat);
      const outcomes = await Promise.allSettled([...this.revocationPending.values()].filter(seat => seat.deviceId === deviceId).map(seat =>
        this.writes.run(this.base(deviceId, seat.workspaceId), async () => {
          this.assets.forgetDirectory(seat.root);
          const workspace = await this.workspace(seat).catch(() => undefined);
          const stopped = await Promise.allSettled([
            this.retire(seat), this.options.revokeWorkspaceKeys(seat.workspaceKey),
            ...(workspace?.services?.map(({ id: serviceId }) =>
              this.options.call("vortex.core", "workspace.services.stop", { workspaceId: seat.workspaceKey, serviceId }, seat.caller)) ?? []),
          ]);
          const failure = stopped.find(result => result.status === "rejected");
          if (failure) throw failure.reason;
          await removeResource(this.options.home, "workspace", seat.workspaceKey);
          this.revocationPending.delete(seat.seatKey);
        })));
      const failure = outcomes.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    } finally { this.revoking.delete(deviceId); }
  }

  async stopLease(holderKey: string) {
    const seat = [...this.seats.values()].find(row => this.deviceKey(row) === holderKey);
    if (!seat) return false;
    await this.writes.run(this.base(seat.deviceId, seat.workspaceId), () => this.retire(seat));
    return true;
  }

  private async retire(seat: Seat) {
    const sessions = await this.options.call("vortex.chase", "harness.listSessions", {}, seat.caller) as Array<{ id: string }>;
    await Promise.all(sessions.map(({ id: sessionId }) => this.options.call("vortex.chase", "harness.closeSession", { sessionId }, seat.caller)));
    seat.wake?.();
    seat.wake = undefined;
    this.releaseDevices(seat);
    this.seats.delete(seat.seatKey);
  }

  async storageChanged() {
    await Promise.all([...this.seats.values()].map(seat => this.retire(seat)));
  }

  close() {
    for (const seat of this.seats.values()) {
      seat.wake?.();
      seat.wake = undefined;
      this.releaseDevices(seat);
    }
    if (!this.options.wake) this.wake.close();
  }

  private cleanup(deviceId: string, workspaceId: string) {
    const base = this.base(deviceId, workspaceId);
    return this.writes.run(base, async () => {
      const actual = await realpath(base).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (!actual) return { removed: false };
      if (actual !== base) throw forbidden("Remote workspace cache crosses a filesystem link.");
      const members = await readdir(join(base, "seats"), { withFileTypes: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      const seats = new Map(members.filter(row => row.isDirectory() && isValidHikooId(row.name))
        .map(row => [row.name, this.resolveSeat(deviceId, workspaceId, row.name)]));
      for (const seat of this.seats.values()) if (seat.deviceId === deviceId && seat.workspaceId === workspaceId) seats.set(seat.memberId, seat);
      for (const seat of seats.values()) {
        const call = (method: string, params: Record<string, unknown>) => this.options.call("vortex.chase", method, params, seat.caller);
        const sessions = await call("harness.listSessions", {}) as Array<{ id: string }>;
        await Promise.all(sessions.map(({ id: sessionId }) => call("harness.closeSession", { sessionId })));
        await Promise.allSettled((await this.workspace(seat).catch(() => null))?.services?.map(({ id: serviceId }) =>
          this.options.call("vortex.core", "workspace.services.stop", { workspaceId: seat.workspaceKey, serviceId }, seat.caller)) ?? []);
        await this.options.revokeWorkspaceKeys(seat.workspaceKey);
        await removeResource(this.options.home, "workspace", seat.workspaceKey);
        this.releaseDevices(seat);
        seat.wake?.();
        this.seats.delete(seat.seatKey);
      }
      this.assets.forgetDirectory(base);
      await rm(base, { recursive: true, force: true });
      return { removed: true };
    });
  }

  async hostMcp(binding: MemberBinding, method: string, raw: Record<string, unknown>) {
    const seat = [...this.seats.values()].find(row => row.workspaceKey === binding.workspaceId && row.memberId === binding.memberId);
    if (!seat?.leaseId || seat.memberId !== binding.memberId || binding.ownerPluginId !== remoteMemberOwner)
      throw forbidden("Remote member authority is no longer active.");
    this.requireAuthorization(seat.deviceId);
    const envelope = { workspaceId: seat.workspaceId, memberId: seat.memberId, recordId: binding.recordId, leaseId: seat.leaseId };
    const reverse = (input: Record<string, unknown>) => this.options.reverse(seat.deviceId, "remote.hostMcp.invoke", { ...envelope, ...input });
    const params = raw.arguments === undefined ? raw : parseWithSchema(argsSchema, raw.arguments);
    if (method === "hostMcp.call" && typeof raw.tool === "string") {
      const tool = raw.tool;
      if (tool === "manage_device_lease") return this.toolResult(await this.manageDeviceLease(seat, params));
      if (tool === "manage_worktree") return this.toolResult(await this.manageWorktree(seat, params));
      if (tool === "list_services" || tool === "manage_service" || tool === "manage_port") {
        const { action, ...rest } = params;
        const name = tool === "list_services" ? "workspace.services.list" : tool === "manage_service" &&
          typeof action === "string" && Object.hasOwn(serviceMethods, action) ? serviceMethods[action as keyof typeof serviceMethods]
          : tool === "manage_port" && (action === "allocate" || action === "register" || action === "release") ? "workspace.ports." + action : undefined;
        if (!name) throw invalidArgument("Invalid remote service operation.");
        return this.toolResult(await this.options.call("vortex.core", name, { ...rest, workspaceId: seat.workspaceKey }, seat.caller));
      }
      if (tool === "request_boundary_access" && params.extraWritePaths !== undefined) {
        const paths = parseWithSchema(z.array(z.string()).max(32), params.extraWritePaths);
        if (paths.some(path => !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)))
          throw invalidArgument("Expected an absolute path on the remote node.");
        params.extraWritePaths = await resolveWorkspaceExtraWritePaths(paths, this.options.home);
      }
      if (tool === "send_message" && params.attachmentPaths !== undefined) {
        const paths = parseWithSchema(z.array(z.string()).max(MAX_CHAT_IMAGE_LIMIT), params.attachmentPaths);
        const images = [];
        for (const path of paths) images.push(await reverse({ action: "uploadImage", image: await this.readImage(seat, path) }));
        const { attachmentPaths: _paths, ...message } = params;
        return reverse({ action: "mcp", method, params: { ...raw, arguments: message }, images });
      }
    }
    return reverse({ action: "mcp", method, params: raw });
  }

  private toolResult(value: unknown) { return { content: [{ type: "text", text: JSON.stringify(value) }] }; }

  private async manageWorktree(seat: Seat, params: Record<string, unknown>) {
    if (params.action !== "list" && !await this.canWrite(seat)) throw forbidden("Read-only seats cannot change worktrees.");
    const { repos } = await this.workspace(seat);
    return this.sync.manageWorktree(seat.root, seat.memberId, repos, params, await this.manifest(seat));
  }

  private async readImage(seat: Seat, path: string) {
    const local = resolve(seat.root, (await this.member(seat)).cwd ?? ".", path);
    const actual = await realpath(local);
    if ((!isPathWithin(seat.root, actual) && !isPathWithin(await realpath(tmpdir()), actual)) || !(await lstat(local)).isFile())
      throw forbidden("Images must be regular files in the remote workspace or temporary directory.");
    const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat(), max = 2 * 1024 * 1024;
      if (!stat.isFile() || stat.size < 8 || stat.size > max) throw invalidArgument("Invalid remote image size.");
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) throw invalidArgument("Remote image changed while reading.");
      const data = buffer.subarray(0, bytesRead);
      const mimeType = data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "image/png"
        : data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ? "image/jpeg"
        : data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP" ? "image/webp"
        : ["GIF87a", "GIF89a"].includes(data.toString("latin1", 0, 6)) ? "image/gif" : undefined;
      if (!mimeType) throw invalidArgument("Unsupported remote image.");
      return { mimeType, dataBase64: data.toString("base64"), name: basename(path) };
    } finally { await file.close(); }
  }
}
