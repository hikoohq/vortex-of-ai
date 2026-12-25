import { createPrivateKey, type KeyObject } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  failedPrecondition, forbidden, HOST_PREFERENCES_CHANGED_EVENT, invalidArgument, isLocalRemotePairingMethod,
  isMarketScopedMethod, isValidPluginId, isVortexError, MAX_SELECTED_RUNTIME_NODES, MOBILE_DEVICE_ID, MOBILE_HOST_ID,
  notFound, REMOTE_MUTUAL_PAIRED_EVENT, SHELL_NODE_EVENT, SHELL_RUNTIME_CHANGED_EVENT, unavailable,
  type BoundHostProfile, type MultiNodeViewMode, type MutualPairingAccept, type MutualPairingOffer,
  type MutualPairingResult, type RemoteGatewayStatus, type RpcCallContext, type RuntimeTargetSnapshot,
  type ShellRuntimePairResult, type ShellRuntimeState, type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { isCoreMethod, RemoteThroneClient } from "@hikoo-core/ai-throne-runtime";
import {
  decodeMobilePairingCode, generateMobileSigningKey, mobileIdentityId, mobileMutualAcceptTranscript, mobileVerify,
  parseWithSchema, readJsonFile, SerialQueue, writeJsonAtomic, z,
} from "@hikoo-core/ai-tide-core";
import { uiCoreMethod } from "./core-ui-method.js";
import { invalidatePluginPages, type SkyThrone } from "./plugin-page.js";
import { PreferencesStore } from "./preferences.js";

type Listener = Parameters<NonNullable<SkyThrone["onEvent"]>>[0];

export class SwitchableSkyThrone implements SkyThrone {
  private readonly listeners = new Set<Listener>();
  private current: SkyThrone;
  private unsubscribe?: () => void;

  constructor(private readonly local: SkyThrone) {
    this.current = local;
    this.use(local);
  }

  use(throne: SkyThrone) {
    this.unsubscribe?.();
    this.current = throne;
    this.unsubscribe = throne.onEvent?.((...args) => {
      if (!isRuntimeEvent(args[0])) this.emit(...args);
    });
  }

  onEvent(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  emit(...args: Parameters<Listener>): void {
    for (const listener of this.listeners) {
      try { listener(...args); } catch { /* isolate window listeners */ }
    }
  }

  dispose() { this.unsubscribe?.(); this.listeners.clear(); }

  onRequest(...args: Parameters<NonNullable<SkyThrone["onRequest"]>>) { return this.local.onRequest?.(...args) ?? (() => {}); }
  get active() { return this.current; }
  listPlugins() { return this.current.listPlugins(); }
  listCapabilities() { return this.current.listCapabilities(); }
  getPluginManifest(id: string) { return this.current.getPluginManifest(id); }
  getPluginDescriptor(id: string) { return Promise.resolve(this.current.getPluginDescriptor?.(id)); }
  getPluginBaseDir(id: string) { return this.current.getPluginBaseDir(id); }
  call(...args: Parameters<SkyThrone["call"]>) { return this.current.call(...args); }
  callCapability(...args: Parameters<SkyThrone["callCapability"]>) { return this.current.callCapability(...args); }
  get getPluginInventory() { return this.current.getPluginInventory?.bind(this.current); }
  get verifyPluginRelease() { return this.current.verifyPluginRelease?.bind(this.current); }
  get installPlugin() { return this.current.installPlugin?.bind(this.current); }
  get setPluginEnabled() { return this.current.setPluginEnabled?.bind(this.current); }
  get uninstallPlugin() { return this.current.uninstallPlugin?.bind(this.current); }
  get installBundledPlugin() { return this.current.installBundledPlugin?.bind(this.current); }
  get rollbackPlugin() { return this.current.rollbackPlugin?.bind(this.current); }
  get trustPublisher() { return this.current.trustPublisher?.bind(this.current); }
  get untrustPublisher() { return this.current.untrustPublisher?.bind(this.current); }
  get reviewMarketPublisher() { return this.current.reviewMarketPublisher?.bind(this.current); }
  get confirmMarketPublisher() { return this.current.confirmMarketPublisher?.bind(this.current); }
  get uninstallCommunityPlugin() { return this.current.uninstallCommunityPlugin?.bind(this.current); }
}

const boundNodes = z.array(z.object({
  hostId: z.string().regex(MOBILE_HOST_ID), hostAlias: z.string(), hostSigningPublicKey: z.string(),
  deviceId: z.string().regex(MOBILE_DEVICE_ID),
  endpoints: z.object({ lan: z.array(z.string()), privateNet: z.array(z.string()), relayUrl: z.string().optional() }),
  pairedAt: z.string(), lastOnlineAt: z.string().optional(), lastActiveTier: z.enum(["lan", "private", "relay"]).optional(),
}));

const localCaller = { callerId: "host", callerKind: "host", windowKind: "host" } as const;
const selectionSchema = z.object({
  selectedNodeIds: z.array(z.string()).min(1).max(MAX_SELECTED_RUNTIME_NODES),
  primaryNodeId: z.string(),
  multiViewMode: z.enum(["merged", "overview"]),
});
const defaultSelection: Selection = { selectedNodeIds: ["local"], primaryNodeId: "local", multiViewMode: "merged" };
const pairingIdentity = z.object({ hid: z.string().regex(MOBILE_HOST_ID), mutual: z.boolean().optional() });
const mutualAccept = z.object({
  deviceId: z.string().regex(MOBILE_DEVICE_ID), devicePub: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  deviceName: z.string().min(1).max(32).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  ts: z.number().int().safe(), hostSig: z.string(), deviceSig: z.string(),
});

type Selection = z.infer<typeof selectionSchema>;
type PairingAttempt = ReturnType<RuntimeSwitcher["begin"]>;
type NodeCaller = RpcCallContext & { pluginId?: string; webContentsId: number };
type RemoteSlot = {
  snapshot: RuntimeTargetSnapshot;
  controller: AbortController;
  preferences: PreferencesStore;
  failures: number;
  client?: RemoteThroneClient;
  pending?: Promise<void>;
  timer?: NodeJS.Timeout;
};

function isRuntimeEvent(topic: string) {
  return topic === SHELL_NODE_EVENT || topic === SHELL_RUNTIME_CHANGED_EVENT || topic === REMOTE_MUTUAL_PAIRED_EVENT;
}

function errorCode(error: unknown): string | undefined {
  if (!isVortexError(error)) return;
  return typeof error.details?.code === "string" ? error.details.code : error.code;
}

function offlineTarget(snapshot: RuntimeTargetSnapshot) {
  return snapshot.status === "revoked"
    ? forbidden("This device is no longer paired.", { code: "MOBILE_DEVICE_REVOKED" })
    : unavailable("The selected runtime node is offline.");
}

function savedClientKey(encoded: string) {
  const der = Buffer.from(encoded, "base64");
  try {
    const key = createPrivateKey({ key: der, type: "pkcs8", format: "der" });
    if (key.asymmetricKeyType !== "ed25519") throw failedPrecondition("Invalid remote client key.");
    return key;
  } finally { der.fill(0); }
}

class RuntimeBindings {
  private readonly file: string;
  private readonly keyFile: string;
  readonly loaded: Promise<void>;
  readonly queue = new SerialQueue();
  readonly listeners = new Set<() => void>();
  nodes: BoundHostProfile[] = [];
  private identity?: Promise<KeyObject>;
  private offEvents?: () => void;

  constructor(userDataDir: string, private readonly local: SkyThrone) {
    this.file = join(userDataDir, "remote-nodes.json");
    this.keyFile = join(userDataDir, "remote-client-key.json");
    this.loaded = readJsonFile(this.file).then(value => {
      if (value !== undefined) this.nodes = boundNodes.parse(value);
    });
    this.offEvents = local.onEvent?.(topic => {
      if (topic === REMOTE_MUTUAL_PAIRED_EVENT || topic === "throne.reconnected") void this.drain().catch(() => {});
    });
    void this.drain().catch(() => {});
  }

  dispose() { this.offEvents?.(); }

  async save(nodes: BoundHostProfile[]) {
    await writeJsonAtomic(this.file, nodes, { mode: 0o600 });
    this.nodes = nodes;
    for (const listener of this.listeners) listener();
  }

  merge(profile: BoundHostProfile, nodes = this.nodes): BoundHostProfile[] {
    const old = nodes.find(node => node.hostId === profile.hostId);
    if (!old) return [...nodes, profile];
    return nodes.map(node => node === old ? { ...old, ...profile, pairedAt: old.pairedAt } : node);
  }

  private async drain() {
    await this.loaded;
    await this.loadKey();
    await this.queue.run(async () => {
      const pending = await this.local.call("vortex.core", "remote.client.drainMutualNodes", {}, localCaller) as
        { receipt: string; profile: BoundHostProfile }[] | undefined;
      if (!Array.isArray(pending) || !pending.length) return;
      let nodes = this.nodes;
      for (const { profile } of pending) nodes = this.merge(profile, nodes);
      await this.save(boundNodes.parse(nodes));
      await this.local.call("vortex.core", "remote.client.drainMutualNodes", { claimed: pending.map(node => node.receipt) }, localCaller);
    });
  }

  loadKey(): Promise<KeyObject> {
    return this.identity ??= (async () => {
      const info = await lstat(this.keyFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      let key: KeyObject | undefined;
      let encoded: string | undefined;
      if (info) {
        if (!info.isFile()) throw failedPrecondition("Invalid remote client key file.");
        encoded = (await readJsonFile<{ key: string }>(this.keyFile))?.key;
        if (typeof encoded !== "string") throw failedPrecondition("Invalid remote client key.");
        key = savedClientKey(encoded);
      }
      const result = await this.local.call("vortex.core", "remote.client.ensureKey", encoded === undefined ? {} : { key: encoded }, localCaller)
        .catch(error => {
          if (errorCode(error) !== "NOT_FOUND") throw error;
          return undefined;
        }) as { key?: string } | undefined;
      if (key && info && (info.mode & 0o777) === 0o600) return key;
      if (encoded === undefined && typeof result?.key === "string") {
        encoded = result.key;
        key = savedClientKey(encoded);
      }
      key ??= generateMobileSigningKey();
      const bytes = key.export({ type: "pkcs8", format: "der" });
      try {
        await writeJsonAtomic(this.keyFile, { key: bytes.toString("base64") }, { mode: 0o600 });
        return key;
      } finally { bytes.fill(0); }
    })().catch(error => { this.identity = undefined; throw error; });
  }
}

export function electronShellCapabilities(remote = false, powerSaveBlocker = true) {
  return {
    container: "electron",
    runtimeLocation: remote ? "remote" : "local",
    nativeFileDialog: !remote,
    nativeDirectoryTarget: !remote,
    nativeWindowControls: !remote,
    nativePreviewView: !remote,
    powerSaveBlocker: !remote && powerSaveBlocker,
  } as const;
}

export class RuntimeSwitcher {
  readonly throne: SwitchableSkyThrone;
  private readonly prefsListeners = new Set<(prefs: UiPreferences) => void>();
  private readonly bindings: RuntimeBindings;
  private readonly selectionFile?: string;
  private readonly loaded: Promise<void>;
  private readonly localTarget: RuntimeTargetSnapshot;
  private readonly remoteClients = new Map<string, RemoteSlot>();
  private selection = defaultSelection;
  private prefs: PreferencesStore;
  private offPrefs?: () => void;
  private offLocalEvents?: () => void;
  private abort?: AbortController;
  private disposed = false;

  constructor(private readonly options: {
    userDataDir: string;
    hikooHome: string;
    local: SkyThrone;
    localPreferences: PreferencesStore;
    powerSaveBlocker: boolean;
    beforeSwitch(): void;
    windowTarget?: { hostId: string; parent: RuntimeSwitcher };
  }) {
    const { windowTarget } = options;
    const bindings = this.bindings = windowTarget?.parent.bindings ?? new RuntimeBindings(options.userDataDir, options.local);
    this.selectionFile = windowTarget ? undefined : join(options.userDataDir, "remote-selection.json");
    this.prefs = options.localPreferences;
    this.localTarget = { kind: "local", hostId: "local", hostAlias: hostname(), platform: process.platform,
      homeDir: homedir(), hikooHome: options.hikooHome, status: "connected" };
    this.throne = new SwitchableSkyThrone(options.local);
    this.watchPreferences(this.prefs);
    this.offLocalEvents = options.local.onEvent?.((...args) => this.nodeEvent("local", ...args));
    this.bindings.listeners.add(this.onBindingsChanged);
    this.loaded = (async () => {
      await bindings.loaded;
      const saved = this.selectionFile && selectionSchema.safeParse(await readJsonFile(this.selectionFile));
      if (this.disposed) return;
      if (windowTarget && !this.isBound(windowTarget.hostId)) throw notFound("Unknown runtime node.");
      this.applySelection(windowTarget ? {
        ...defaultSelection, selectedNodeIds: [windowTarget.hostId], primaryNodeId: windowTarget.hostId,
      } : saved && saved.success ? this.availableSelection(saved.data) : defaultSelection);
    })();
    void this.loaded.catch(() => {});
  }

  ready() { return this.loaded; }
  get preferences() { return this.prefs; }
  get remote() { return this.remoteClients.get(this.selection.primaryNodeId)?.client; }
  get capabilities() {
    return electronShellCapabilities(this.selection.primaryNodeId !== "local", this.options.powerSaveBlocker);
  }
  get target() { return this.snapshot(this.selection.primaryNodeId); }

  forWindow(hostId: string, beforeSwitch: () => void) {
    return new RuntimeSwitcher({ ...this.options, beforeSwitch, windowTarget: { hostId, parent: this } });
  }

  async describeTarget(hostId: string) {
    await this.loaded;
    if (!this.isBound(hostId)) throw notFound("Unknown runtime node.");
    return this.snapshot(hostId);
  }

  onPreferences(listener: (prefs: UiPreferences) => void) {
    this.prefsListeners.add(listener);
    return () => { this.prefsListeners.delete(listener); };
  }

  async invoke(method: "shell.runtime.pair", params: Record<string, unknown>): Promise<ShellRuntimePairResult>;
  async invoke(method: string, params: Record<string, unknown>): Promise<ShellRuntimeState>;
  async invoke(method: string, params: Record<string, unknown>): Promise<ShellRuntimeState | ShellRuntimePairResult> {
    switch (method) {
      case "shell.runtime.getState":
        await this.loaded;
        break;
      case "shell.runtime.pair": {
        if (typeof params.code !== "string") throw invalidArgument("A pairing code is required.");
        if (params.mutual !== undefined && typeof params.mutual !== "boolean")
          throw invalidArgument("Mutual pairing needs an explicit boolean.");
        const mutualResult = await this.pair(params.code, params.mutual === true);
        return { ...this.state(), mutualResult };
      }
      case "shell.runtime.switch": {
        if (typeof params.target !== "string") throw invalidArgument("A runtime target is required.");
        const target = params.target;
        await this.changeSelection(() => ({
          ...this.selection, primaryNodeId: target,
          selectedNodeIds: params.keepMultiSelection === true ? this.selection.selectedNodeIds : [target],
        }));
        break;
      }
      case "shell.runtime.setSelection":
        await this.changeSelection(() => {
          const ids = params.nodeIds;
          if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string"))
            throw invalidArgument("A list of runtime node IDs is required.");
          const selectedNodeIds = [...new Set(ids)];
          const primaryNodeId = params.primaryNodeId === undefined
            ? selectedNodeIds.includes(this.selection.primaryNodeId) ? this.selection.primaryNodeId : selectedNodeIds[0]
            : params.primaryNodeId;
          return parseWithSchema(selectionSchema, {
            selectedNodeIds, primaryNodeId,
            multiViewMode: params.multiViewMode === undefined ? this.selection.multiViewMode : params.multiViewMode,
          });
        });
        break;
      case "shell.runtime.setViewMode": {
        const mode = params.multiViewMode;
        if (mode !== "merged" && mode !== "overview") throw invalidArgument("Unknown multi-node view mode.");
        await this.loaded;
        await this.bindings.queue.run(() => this.commitSelection({ ...this.selection, multiViewMode: mode }));
        break;
      }
      case "shell.runtime.remove": {
        if (typeof params.hostId !== "string") throw invalidArgument("A remote host ID is required.");
        const attempt = this.begin();
        await this.loaded;
        await this.bindings.queue.run(async () => {
          attempt.check();
          const next = this.bindings.nodes.filter(node => node.hostId !== params.hostId);
          if (next.length === this.bindings.nodes.length) return;
          await this.bindings.save(next);
          await this.persistSelection(this.selection);
        });
        break;
      }
      case "shell.runtime.retry":
        await this.loaded;
        await this.retry(params.hostId);
        break;
      default: throw notFound("Unknown runtime method.");
    }
    return this.state();
  }

  async callNode(nodeId: string, method: string, params: Record<string, unknown>, context: NodeCaller,
    stillCurrent: () => boolean = () => true): Promise<unknown> {
    await this.loaded;
    const { throne, check } = this.nodeThrone(nodeId);
    const pluginId = context.pluginId;
    const ensureCurrent = () => {
      check();
      if (!stillCurrent()) throw unavailable("The requesting document changed.");
    };
    ensureCurrent();
    if (!pluginId && method === "throne.listPlugins") return throne.listPlugins();
    if (!pluginId && method === "throne.listCapabilities") return throne.listCapabilities();
    if (!pluginId && (method === "throne.call" || method === "throne.callCapability")) {
      const targetMethod = params.method;
      const id = params.pluginId ?? params.id;
      const capability = params.capability;
      if (typeof targetMethod !== "string" || !targetMethod || (id !== undefined && !isValidPluginId(id)))
        throw invalidArgument("Invalid scoped runtime call.");
      const inner = params.params;
      if (inner !== undefined && (!inner || typeof inner !== "object" || Array.isArray(inner)))
        throw invalidArgument("Invalid scoped runtime parameters.");
      assertScopedMethod(targetMethod);
      const payload = (inner ?? {}) as Record<string, unknown>;
      if (method === "throne.call" && isValidPluginId(id)) return throne.call(id, targetMethod, payload, context);
      if (method === "throne.callCapability" && typeof capability === "string" && capability)
        return throne.callCapability(capability, targetMethod, payload, isValidPluginId(id) ? id : undefined, context);
      throw invalidArgument("Invalid scoped runtime call.");
    }
    assertScopedMethod(method);
    const core = !pluginId && isCoreMethod(method) ? method : uiCoreMethod(method, pluginId);
    const id = core ? "vortex.core" : pluginId;
    if (!id) throw notFound("Unknown scoped runtime method.");
    const manifest = pluginId === undefined ? undefined : await throne.getPluginManifest(pluginId);
    ensureCurrent();
    if (pluginId && (!manifest?.ui || manifest.id !== pluginId))
      throw notFound("The plugin UI is unavailable on the selected node.");
    return throne.call(id, core ?? method, params, { ...context, expectedPluginVersion: manifest?.version });
  }

  fetchAvatar(file: string, nodeId = this.target.hostId) {
    if (nodeId === "local") return undefined;
    const client = this.remoteClients.get(nodeId)?.client;
    if (client?.target.status !== "connected") return Promise.resolve(undefined);
    return client.fetchAvatar(file).then(asset => this.remoteClients.get(nodeId)?.client === client &&
      client.target.status === "connected" ? asset : undefined);
  }

  dispose() {
    this.disposed = true;
    this.abort?.abort(unavailable("Runtime switch cancelled."));
    this.offPrefs?.();
    this.offLocalEvents?.();
    this.bindings.listeners.delete(this.onBindingsChanged);
    if (!this.options.windowTarget) this.bindings.dispose();
    for (const id of this.remoteClients.keys()) this.closeSlot(id);
    this.prefsListeners.clear();
    this.throne.dispose();
  }

  private begin() {
    const cancelled = unavailable("Runtime switch cancelled.");
    this.abort?.abort(cancelled);
    const abort = this.abort = new AbortController();
    if (this.disposed) abort.abort(cancelled);
    return { signal: abort.signal, check: () => abort.signal.throwIfAborted() };
  }

  private async pair(code: string, mutual: boolean): Promise<MutualPairingResult> {
    const attempt = this.begin();
    await this.loaded;
    attempt.check();
    const local = this.options.local;
    const status = await local.call("vortex.core", "remote.config.get", {}, localCaller).catch(error => {
      if (mutual || (errorCode(error) !== "NOT_FOUND" && errorCode(error) !== "NOT_SUPPORTED")) throw error;
      return undefined;
    }) as RemoteGatewayStatus | undefined;
    if (mutual && status?.enabled !== true)
      throw failedPrecondition("Enable access on the runtime node.", { code: "MOBILE_GATEWAY_DISABLED" });
    let offered = false;
    if (status?.hostId || mutual) {
      const result = pairingIdentity.safeParse(decodePairingIdentity(code));
      if (!result.success)
        throw failedPrecondition("Create a new pairing code on the runtime node.", { code: "MOBILE_PAIRING_INVALID" });
      if (result.data.hid === status?.hostId)
        throw invalidArgument("A runtime node cannot pair with itself.", { code: "REMOTE_MUTUAL_SELF_PAIR" });
      offered = result.data.mutual === true;
    }
    const options = await this.connectionOptions(attempt.signal);
    attempt.check();
    const client = await RemoteThroneClient.pair(code, options);
    let adopted = false;
    try {
      attempt.check();
      await this.bindings.queue.run(async () => {
        attempt.check();
        if (client.target.status !== "connected") throw unavailable("Remote runtime disconnected during pairing.");
        const id = client.profile.hostId;
        await this.bindings.save(this.bindings.merge(client.profile));
        attempt.check();
        await this.commitSelection({ ...this.selection, selectedNodeIds: [id], primaryNodeId: id }, client);
        adopted = true;
      });
      if (!mutual) return { requested: false, completed: false };
      if (!offered || !status) return { requested: true, completed: false, errorCode: "REMOTE_MUTUAL_NOT_OFFERED" };
      return await this.completeMutual(client, status.hostId, attempt);
    } finally {
      if (!adopted) client.close();
    }
  }

  private async completeMutual(client: RemoteThroneClient, localHostId: string, attempt: PairingAttempt): Promise<MutualPairingResult> {
    try {
      const local = this.options.local;
      const { hostId, deviceId, hostSigningPublicKey } = client.profile;
      attempt.check();
      const offer = await local.call("vortex.core", "remote.pairing.prepareMutual",
        { peerHostId: hostId, peerDeviceId: deviceId }, localCaller) as MutualPairingOffer;
      attempt.check();
      const value = await client.request<MutualPairingAccept>("remote.pairing.mutualExchange", { ...offer }, 10_000);
      const result = mutualAccept.safeParse(value);
      if (!result.success) throw invalidArgument("Invalid mobile frame.", { code: "MOBILE_INVALID_FRAME" });
      const accept = result.data;
      const transcript = mobileMutualAcceptTranscript(hostId, deviceId, localHostId, offer.nonce, accept);
      if (Math.abs(Date.now() - accept.ts) > 120_000 || !mobileVerify(hostSigningPublicKey, transcript, accept.hostSig) ||
          !mobileVerify(accept.devicePub, transcript, accept.deviceSig) ||
          mobileIdentityId("dev", accept.devicePub) !== accept.deviceId)
        throw invalidArgument("Invalid mobile frame.", { code: "MOBILE_INVALID_FRAME" });
      attempt.check();
      await local.call("vortex.core", "remote.pairing.commitMutual", { nonce: offer.nonce, accept }, localCaller);
      return { requested: true, completed: true };
    } catch (error) {
      return { requested: true, completed: false, errorCode: errorCode(error) ?? "INTERNAL" };
    }
  }

  private isBound(nodeId: string) {
    return nodeId === "local" || this.bindings.nodes.some(node => node.hostId === nodeId);
  }

  private availableSelection(selection: Selection): Selection {
    const selectedNodeIds = [...new Set(selection.selectedNodeIds)].filter(id => this.isBound(id));
    if (!selectedNodeIds.length) selectedNodeIds.push("local");
    const primaryNodeId = selectedNodeIds.includes(selection.primaryNodeId) ? selection.primaryNodeId : selectedNodeIds[0];
    return { ...selection, selectedNodeIds, primaryNodeId };
  }

  private state(): ShellRuntimeState {
    const { selectedNodeIds, multiViewMode } = this.selection;
    return { activeTarget: this.target, capabilities: this.capabilities, boundNodes: [...this.bindings.nodes],
      selectedNodeIds: [...selectedNodeIds], selectedTargets: selectedNodeIds.map(id => this.snapshot(id)), multiViewMode };
  }

  private snapshot(nodeId: string): RuntimeTargetSnapshot {
    if (nodeId === "local") return this.localTarget;
    const slot = this.remoteClients.get(nodeId);
    const profile = this.bindings.nodes.find(node => node.hostId === nodeId);
    return slot?.client?.target ?? slot?.snapshot ?? {
      kind: "remote", hostId: nodeId, hostAlias: profile?.hostAlias ?? nodeId, platform: "", status: "offline",
      lastOnlineAt: profile?.lastOnlineAt,
    };
  }

  private nodeThrone(nodeId: string) {
    if (!this.isBound(nodeId)) throw notFound("Unknown runtime node.");
    if (nodeId === "local") return { throne: this.options.local, check: () => {
      if (this.disposed) throw unavailable("The runtime window closed.");
    } };
    const slot = this.remoteClients.get(nodeId);
    const client = slot?.client;
    if (client?.target.status !== "connected") throw offlineTarget(this.snapshot(nodeId));
    return { throne: client, check: () => {
      if (this.remoteClients.get(nodeId) !== slot || client.target.status !== "connected")
        throw offlineTarget(this.snapshot(nodeId));
    } };
  }

  private async changeSelection(select: () => Selection) {
    const attempt = this.begin();
    await this.loaded;
    await this.bindings.queue.run(async () => {
      attempt.check();
      const next = select();
      if (!next.selectedNodeIds.length || next.selectedNodeIds.length > MAX_SELECTED_RUNTIME_NODES ||
          !next.selectedNodeIds.includes(next.primaryNodeId))
        throw invalidArgument("Select one to eight runtime nodes, including the primary node.");
      if (next.selectedNodeIds.some(id => !this.isBound(id))) throw notFound("Unknown runtime node.");
      await this.commitSelection(next);
    });
  }

  private async persistSelection(next: Selection) {
    if (this.selectionFile) await writeJsonAtomic(this.selectionFile, next, { mode: 0o600 });
  }

  private async commitSelection(next: Selection, paired?: RemoteThroneClient) {
    await this.persistSelection(next);
    if (this.disposed) throw unavailable("The runtime window closed.");
    this.applySelection(next, paired);
  }

  private readonly onBindingsChanged = () => {
    if (this.disposed) return;
    this.applySelection(this.availableSelection(this.selection));
  };

  private applySelection(next: Selection, paired?: RemoteThroneClient) {
    const activeChanged = this.selection.primaryNodeId !== next.primaryNodeId || paired !== undefined;
    if (activeChanged) this.options.beforeSwitch();
    this.selection = next;
    for (const id of this.remoteClients.keys()) {
      if (!next.selectedNodeIds.includes(id) || id === paired?.profile.hostId) this.closeSlot(id);
    }
    for (const id of next.selectedNodeIds) {
      if (id === "local" || this.remoteClients.has(id)) continue;
      const slot = this.createSlot(id);
      this.remoteClients.set(id, slot);
      if (id === paired?.profile.hostId) this.attachClient(id, slot, paired);
      else void this.connectSlot(id, slot);
    }
    if (activeChanged) this.usePrimary();
    this.broadcast(activeChanged);
  }

  private createSlot(id: string): RemoteSlot {
    const snapshot = { ...this.snapshot(id), status: "probing" } as const;
    const slot: RemoteSlot = {
      snapshot, controller: new AbortController(), failures: 0,
      preferences: new PreferencesStore({
        defaults: { locale: this.options.localPreferences.get().locale }, writeThroughReturnsFullSnapshot: true,
        writeThrough: patch => slot.client?.request("preferences.update", patch as Record<string, unknown>) ??
          Promise.reject(offlineTarget(slot.snapshot)),
      }),
    };
    return slot;
  }

  private closeSlot(id: string) {
    const slot = this.remoteClients.get(id);
    if (!slot) return;
    this.remoteClients.delete(id);
    slot.controller.abort(unavailable("The runtime node was deselected."));
    clearTimeout(slot.timer);
    slot.client?.close();
    slot.preferences.dispose();
  }

  private async connectionOptions(signal: AbortSignal) {
    return { identity: await this.bindings.loadKey(), cacheRoot: join(this.options.userDataDir, "remote-asset-cache"), signal };
  }

  private connectSlot(id: string, slot: RemoteSlot): Promise<void> {
    if (slot.pending) return slot.pending;
    clearTimeout(slot.timer);
    const profile = this.bindings.nodes.find(node => node.hostId === id);
    if (!profile || slot.controller.signal.aborted) return Promise.resolve();
    const { signal } = slot.controller;
    slot.snapshot = { ...slot.snapshot, status: "probing", errorCode: undefined };
    const pending = (async () => {
      try {
        const options = await this.connectionOptions(signal);
        signal.throwIfAborted();
        const client = await RemoteThroneClient.connect(profile, options);
        if (signal.aborted) { client.close(); return; }
        this.attachClient(id, slot, client);
        if (id === this.selection.primaryNodeId) this.usePrimary();
        this.broadcast(id === this.selection.primaryNodeId);
        this.saveProfile(id, slot, client);
      } catch (error) {
        if (signal.aborted) return;
        const code = errorCode(error);
        slot.snapshot = { ...slot.snapshot, status: code === "MOBILE_DEVICE_REVOKED" ? "revoked" : "offline", errorCode: code };
        this.broadcast();
        if (slot.snapshot.status === "revoked") return;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(slot.failures++, 5));
        slot.timer = setTimeout(() => { void this.connectSlot(id, slot); }, delay);
        slot.timer.unref();
      }
    })().finally(() => { slot.pending = undefined; });
    slot.pending = pending;
    return pending;
  }

  private attachClient(id: string, slot: RemoteSlot, client: RemoteThroneClient) {
    slot.client = client;
    const refresh = () => {
      void client.request<UiPreferences>("preferences.get", { defaultLocale: slot.preferences.get().locale }).then(prefs => {
        if (this.remoteClients.get(id) === slot) return slot.preferences.applyExternal(prefs, { replace: true, saved: true });
      }).catch(() => {});
    };
    client.onStateChanged(state => {
      if (this.remoteClients.get(id) !== slot) return;
      if (state.status === "connected") {
        refresh();
        this.saveProfile(id, slot, client);
      }
      this.broadcast();
    });
    client.onEvent((topic, payload, owner, terminalId) => {
      if (this.remoteClients.get(id) !== slot) return;
      if (topic === HOST_PREFERENCES_CHANGED_EVENT && owner === undefined && payload && typeof payload === "object") {
        void slot.preferences.applyExternal(payload as Partial<UiPreferences>, { replace: true, saved: true }).catch(() => {});
      }
      this.nodeEvent(id, topic, payload, owner, terminalId);
    });
    refresh();
  }

  private saveProfile(id: string, slot: RemoteSlot, client: RemoteThroneClient) {
    void this.bindings.queue.run(async () => {
      if (this.remoteClients.get(id) !== slot || client.target.status !== "connected" || !this.isBound(id)) return;
      await this.bindings.save(this.bindings.merge(client.profile));
    }).catch(() => {});
  }

  private async retry(requested: unknown) {
    if (requested !== undefined && typeof requested !== "string") throw invalidArgument("Invalid runtime node ID.");
    if (requested !== undefined && !this.isBound(requested)) throw notFound("Unknown runtime node.");
    const ids = requested === undefined ? this.selection.selectedNodeIds : [requested];
    const attempts = ids.flatMap(id => {
      const slot = this.remoteClients.get(id);
      if (!slot || this.snapshot(id).status !== "offline") return [];
      return [slot.client?.retry() ?? this.connectSlot(id, slot)];
    });
    this.broadcast();
    await Promise.allSettled(attempts);
  }

  private usePrimary() {
    const { primaryNodeId } = this.selection;
    const slot = this.remoteClients.get(primaryNodeId);
    if (!slot) {
      this.throne.use(this.options.local);
    } else if (slot.client) {
      this.throne.use(slot.client);
    } else {
      const reject = async () => { throw offlineTarget(this.snapshot(primaryNodeId)); };
      this.throne.use({
        listPlugins: () => [], listCapabilities: () => [], getPluginManifest: () => undefined,
        getPluginBaseDir: () => undefined, call: reject, callCapability: reject,
      });
    }
    invalidatePluginPages(this.throne);
    this.watchPreferences(slot?.preferences ?? this.options.localPreferences);
    this.notifyPreferences(this.prefs.get());
  }

  private nodeEvent(nodeId: string, topic: string, payload: unknown, owner?: string, terminalId?: number) {
    if (!this.selection.selectedNodeIds.includes(nodeId) || isRuntimeEvent(topic)) return;
    this.throne.emit(SHELL_NODE_EVENT, { nodeId, topic, payload }, owner, terminalId);
  }

  private broadcast(reconnected = false) {
    this.throne.emit(SHELL_RUNTIME_CHANGED_EVENT, this.state());
    if (reconnected) this.throne.emit("throne.reconnected", {});
  }

  private notifyPreferences(prefs: UiPreferences) {
    for (const listener of this.prefsListeners) {
      try { listener(prefs); } catch { /* isolate window listeners */ }
    }
  }

  private watchPreferences(prefs: PreferencesStore) {
    this.offPrefs?.();
    this.prefs = prefs;
    this.offPrefs = prefs.subscribe(next => this.notifyPreferences(next));
  }
}

function assertScopedMethod(method: string) {
  if (method.startsWith("shell.") || method.startsWith("throne.") || isLocalRemotePairingMethod(method) ||
      isMarketScopedMethod(method) || method.startsWith("market.community."))
    throw forbidden("The scoped runtime call is unavailable to this document.");
}

function decodePairingIdentity(code: string): unknown {
  try { return decodeMobilePairingCode(code); }
  catch { return undefined; }
}
