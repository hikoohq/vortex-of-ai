import { createPrivateKey, type KeyObject } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  failedPrecondition, forbidden, HOST_PREFERENCES_CHANGED_EVENT, HOST_RUNTIME_PREFERENCE_KEYS, invalidArgument, isLocalRemotePairingMethod, isLocalRemotePoolMethod,
  isMarketScopedMethod, isValidPluginId, isVortexError, MAX_SELECTED_RUNTIME_NODES, MOBILE_DEVICE_ID, MOBILE_HOST_ID,
  mergeClientAndHostPreferences, notFound, REMOTE_MUTUAL_PAIRED_EVENT, REMOTE_NODES_CHANGED_EVENT, SECRETARY_REPLY_COMPLETED_EVENT,
  SHELL_NODE_EVENT, SHELL_RUNTIME_CHANGED_EVENT, splitUiPreferencesPatch, uiPreferencesEqual, unavailable,
  type BoundHostProfile, type MultiNodeViewMode, type MutualPairingAccept, type MutualPairingOffer,
  type MutualPairingResult, type RemoteGatewayStatus, type RpcCallContext, type RuntimeTargetSnapshot,
  type ShellRuntimePairResult, type ShellRuntimeState, type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { isCoreMethod, readRemoteClientKey, RemoteThroneClient, servicePaths } from "@hikoo-core/ai-throne-runtime";
import {
  decodeMobilePairingCode, generateMobileSigningKey, mobileIdentityId, mobileMutualAcceptTranscript, mobilePublicKey, mobileVerify,
  parseWithSchema, readJsonFile, SerialQueue, writeJsonAtomic, z,
} from "@hikoo-core/ai-tide-core";
import { uiCoreMethod } from "./core-ui-method.js";
import { invalidatePluginPages, type SkyThrone } from "./plugin-page.js";
import type { PreferencesStore } from "./preferences.js";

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
      if (!isRuntimeEvent(args[0]) && (throne === this.local || args[0] !== HOST_PREFERENCES_CHANGED_EVENT)) this.emit(...args);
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
const poolBindings = z.object({ bindings: boundNodes, legacyImported: z.boolean() });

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
  deviceId: string;
  pairedAt: string;
  snapshot: RuntimeTargetSnapshot;
  controller: AbortController;
  hostPreferences: Partial<UiPreferences>;
  hostPreferencesRevision: number;
  preferenceWrites: SerialQueue;
  pluginVersions: Map<string, Promise<string>>;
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

function encodeClientKey(key: KeyObject) {
  const bytes = key.export({ type: "pkcs8", format: "der" });
  try { return bytes.toString("base64"); }
  finally { bytes.fill(0); }
}

class RuntimeBindings {
  private readonly file: string;
  private readonly keyFile: string;
  readonly loaded: Promise<void>;
  readonly queue = new SerialQueue();
  readonly listeners = new Set<() => void>();
  nodes: BoundHostProfile[] = [];
  private identities?: ReturnType<RuntimeBindings["loadIdentities"]>;
  private offEvents?: () => void;
  private poolBacked = false;
  private disposed = false;
  private pendingSync?: boolean;
  private syncQueued = false;

  constructor(userDataDir: string, private readonly hikooHome: string, private readonly local: SkyThrone) {
    this.file = join(userDataDir, "remote-nodes.json");
    this.keyFile = join(userDataDir, "remote-client-key.json");
    this.loaded = this.queue.run(async () => {
      const value = await readJsonFile(this.file);
      if (value !== undefined) this.nodes = boundNodes.parse(value);
      await this.clientIdentities();
      await this.synchronize(true);
    });
    this.offEvents = local.onEvent?.((topic, _payload, owner) => {
      if (owner !== undefined) return;
      const claimMutual = topic === REMOTE_MUTUAL_PAIRED_EVENT || topic === "throne.reconnected";
      if (claimMutual || topic === REMOTE_NODES_CHANGED_EVENT) this.scheduleSync(claimMutual);
    });
  }

  dispose() { this.disposed = true; this.offEvents?.(); }

  get authoritative() { return this.poolBacked; }

  private scheduleSync(claimMutual: boolean) {
    if (this.disposed) return;
    this.pendingSync = this.pendingSync === true || claimMutual;
    if (this.syncQueued) return;
    this.syncQueued = true;
    void this.queue.run(async () => {
      try {
        if (this.pendingSync !== undefined) await this.synchronize(false);
      } finally {
        this.syncQueued = false;
        if (this.pendingSync !== undefined) this.scheduleSync(this.pendingSync);
      }
    }).catch(() => {});
  }

  private async save(nodes: BoundHostProfile[]) {
    if (this.disposed || isDeepStrictEqual(nodes, this.nodes)) return;
    await writeJsonAtomic(this.file, nodes, { mode: 0o600 });
    this.nodes = nodes;
    for (const listener of this.listeners) listener();
  }

  private merge(profile: BoundHostProfile, nodes = this.nodes): BoundHostProfile[] {
    const old = nodes.find(node => node.hostId === profile.hostId);
    if (!old) return [...nodes, profile];
    return nodes.map(node => node === old ? { ...old, ...profile, pairedAt: old.pairedAt } : node);
  }

  async upsert(profile: BoundHostProfile, updateOnly = false) {
    if (!this.poolBacked) return this.save(this.merge(profile));
    await this.local.call("vortex.core", "remote.nodes.upsert", { binding: profile, updateOnly }, localCaller);
    if (!updateOnly) await this.synchronize(false);
  }

  async remove(hostId: string) {
    if (!this.poolBacked) return this.save(this.nodes.filter(node => node.hostId !== hostId));
    await this.local.call("vortex.core", "remote.nodes.remove", { hostId }, localCaller);
    await this.synchronize(false);
  }

  private async callCompatible(method: string, params: Record<string, unknown>) {
    try { return await this.local.call("vortex.core", method, params, localCaller); }
    catch (error) {
      const code = errorCode(error);
      if (code !== "NOT_FOUND" && code !== "NOT_SUPPORTED") throw error;
      return undefined;
    }
  }

  private async listPool() {
    const value = await this.callCompatible("remote.nodes.list", { bindingsOnly: true }).catch(error => {
      if (errorCode(error) !== "INVALID_ARGUMENT") throw error;
      return this.callCompatible("remote.nodes.list", { includeBindings: true });
    });
    const result = poolBindings.safeParse(value);
    return result.success ? result.data : undefined;
  }

  private async synchronize(claimMutual: boolean) {
    if (this.disposed) return;
    const drainMutual = claimMutual || this.pendingSync === true;
    this.pendingSync = undefined;
    const [pool, inbox] = await Promise.all([
      this.listPool(), drainMutual ? this.callCompatible("remote.client.drainMutualNodes", {}) : undefined,
    ]);
    if (this.disposed) return;
    const pending = Array.isArray(inbox) ? inbox as { receipt: string; profile: BoundHostProfile }[] : [];
    if (!pool && this.poolBacked) throw unavailable("Remote node pool is unavailable.");
    if (pool) this.poolBacked = true;

    let nodes = pool?.bindings ?? this.nodes;
    if (pool?.legacyImported === false) {
      const candidates = pending.reduce((merged, { profile }) => this.merge(profile, merged), this.nodes);
      const { legacy } = await this.clientIdentities();
      await this.local.call("vortex.core", "remote.nodes.importLegacy", {
        nodes: boundNodes.parse(candidates), ...(legacy && { key: encodeClientKey(legacy.key) }),
      }, localCaller);
      const imported = await this.listPool();
      if (!imported) throw unavailable("Remote node pool is unavailable.");
      nodes = imported.bindings;
    } else if (!pool) {
      nodes = pending.reduce((merged, { profile }) => this.merge(profile, merged), nodes);
    }

    await this.save(boundNodes.parse(nodes));
    if (!this.disposed && pending.length) {
      await this.local.call("vortex.core", "remote.client.drainMutualNodes", { claimed: pending.map(node => node.receipt) }, localCaller);
    }
  }

  async loadKey(deviceId?: string): Promise<KeyObject> {
    const { key, legacy } = await this.clientIdentities();
    if (legacy && legacy.deviceId === deviceId) return legacy.key;
    if (this.poolBacked && deviceId && mobileIdentityId("dev", mobilePublicKey(key)) !== deviceId) {
      const { privateRoot } = await servicePaths(this.hikooHome, { create: false });
      return readRemoteClientKey(privateRoot, deviceId);
    }
    return key;
  }

  private clientIdentities() {
    return this.identities ??= this.loadIdentities().catch(error => {
      this.identities = undefined;
      throw error;
    });
  }

  private async loadIdentities() {
    const info = await lstat(this.keyFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    let legacyKey: KeyObject | undefined;
    let encoded: string | undefined;
    if (info) {
      if (!info.isFile()) throw failedPrecondition("Invalid remote client key file.");
      encoded = (await readJsonFile<{ key: string }>(this.keyFile))?.key;
      if (typeof encoded !== "string") throw failedPrecondition("Invalid remote client key.");
      legacyKey = savedClientKey(encoded);
    }
    const result = await this.callCompatible("remote.client.ensureKey", encoded === undefined ? {} : { key: encoded }) as { key?: string } | undefined;
    const key = typeof result?.key === "string" && result.key !== encoded
      ? savedClientKey(result.key)
      : legacyKey ?? generateMobileSigningKey();
    if (!info || (info.mode & 0o777) !== 0o600) {
      await writeJsonAtomic(this.keyFile, { key: encodeClientKey(legacyKey ?? key) }, { mode: 0o600 });
    }
    // Bindings made before the upgrade may still require the identity from the desktop file.
    const legacy = legacyKey && legacyKey !== key
      ? { deviceId: mobileIdentityId("dev", mobilePublicKey(legacyKey)), key: legacyKey }
      : undefined;
    return { key, legacy };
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
  readonly preferences: Pick<PreferencesStore, "load" | "get" | "update" | "subscribe"> = {
    load: async () => this.mergePreferences(await this.options.localPreferences.load()),
    get: () => this.mergePreferences(this.options.localPreferences.get()),
    update: patch => this.updatePreferences(patch),
    subscribe: listener => this.onPreferences(listener),
  };
  private readonly prefsListeners = new Set<(prefs: UiPreferences) => void>();
  private readonly bindings: RuntimeBindings;
  private readonly selectionFile?: string;
  private readonly loaded: Promise<void>;
  private readonly localTarget: RuntimeTargetSnapshot;
  private readonly localPluginVersions = new Map<string, Promise<string>>();
  private readonly remoteClients = new Map<string, RemoteSlot>();
  private selection = defaultSelection;
  private lastBroadcastPreferences: UiPreferences;
  private readonly offPrefs: () => void;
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
    const bindings = this.bindings = windowTarget?.parent.bindings ?? new RuntimeBindings(options.userDataDir, options.hikooHome, options.local);
    this.selectionFile = windowTarget ? undefined : join(options.userDataDir, "remote-selection.json");
    this.lastBroadcastPreferences = options.localPreferences.get();
    this.localTarget = { kind: "local", hostId: "local", hostAlias: hostname(), platform: process.platform,
      homeDir: homedir(), hikooHome: options.hikooHome, status: "connected" };
    this.throne = new SwitchableSkyThrone(options.local);
    this.offPrefs = options.localPreferences.subscribe(() => this.notifyPreferences(this.selection.primaryNodeId === "local"));
    this.offLocalEvents = options.local.onEvent?.((...args) => this.nodeEvent("local", ...args));
    this.bindings.listeners.add(this.onBindingsChanged);
    this.loaded = (async () => {
      await Promise.all([bindings.loaded, options.localPreferences.load()]);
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

  private mergePreferences(local: UiPreferences): UiPreferences {
    const { primaryNodeId } = this.selection;
    if (primaryNodeId === "local") return local;
    return mergeClientAndHostPreferences(local, this.remoteClients.get(primaryNodeId)?.hostPreferences ?? {});
  }

  private async updatePreferences(patch: Partial<UiPreferences>): Promise<UiPreferences> {
    const { primaryNodeId: id } = this.selection;
    const { localPreferences } = this.options;
    if (id === "local") {
      await localPreferences.update(patch);
      return this.preferences.get();
    }

    const { clientPatch, hostPatch, hasClientKeys, hasHostKeys } = splitUiPreferencesPatch(patch);
    const localWrite = hasClientKeys ? localPreferences.update(clientPatch) : localPreferences.load();
    if (!hasHostKeys) {
      await localWrite;
      return this.preferences.get();
    }

    const slot = this.remoteClients.get(id);
    const client = slot?.client;
    if (!slot || client?.target.status !== "connected") {
      const error = offlineTarget(this.snapshot(id));
      await localWrite;
      throw error;
    }
    if (Object.hasOwn(hostPatch, "defaultWorkspacesDir")) hostPatch.defaultWorkspacesDir ??= "";
    const checkConnection = () => {
      if (this.remoteClients.get(id) !== slot || slot.client !== client || client.target.status !== "connected")
        throw offlineTarget(this.snapshot(id));
    };
    await Promise.all([localWrite, slot.preferenceWrites.run(async () => {
      await localWrite;
      if (this.selection.primaryNodeId !== id) throw unavailable("The selected runtime node changed.");
      checkConnection();
      const revision = slot.hostPreferencesRevision;
      const prefs = await client.request<Partial<UiPreferences>>("preferences.update", hostPatch);
      checkConnection();
      if (slot.hostPreferencesRevision === revision) {
        slot.hostPreferencesRevision++;
        this.setHostPreferences(id, slot, splitUiPreferencesPatch(prefs).hostPatch);
      }
    })]);
    return this.preferences.get();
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
        const { hostId } = params;
        if (typeof hostId !== "string") throw invalidArgument("A remote host ID is required.");
        const attempt = this.begin();
        await this.loaded;
        await this.bindings.queue.run(async () => {
          attempt.check();
          if (!this.bindings.nodes.some(node => node.hostId === hostId)) return;
          await this.bindings.remove(hostId);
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
    const { throne, check, pluginVersions } = this.nodeThrone(nodeId);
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
    let expectedPluginVersion: string | undefined;
    if (pluginId !== undefined) {
      let pending = pluginVersions.get(pluginId);
      if (!pending) {
        pending = Promise.resolve(throne.getPluginManifest(pluginId)).then(manifest => {
          if (!manifest?.ui || manifest.id !== pluginId)
            throw notFound("The plugin UI is unavailable on the selected node.");
          return manifest.version;
        });
        pluginVersions.set(pluginId, pending);
      }
      try { expectedPluginVersion = await pending; }
      catch (error) {
        if (pluginVersions.get(pluginId) === pending) pluginVersions.delete(pluginId);
        throw error;
      }
      ensureCurrent();
      if (pluginVersions.get(pluginId) !== pending) throw unavailable("The plugin registry changed on the selected node.");
    }
    return throne.call(id, core ?? method, params, { ...context, expectedPluginVersion });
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
    this.offPrefs();
    this.offLocalEvents?.();
    this.bindings.listeners.delete(this.onBindingsChanged);
    if (!this.options.windowTarget) this.bindings.dispose();
    for (const id of this.remoteClients.keys()) this.closeSlot(id);
    this.localPluginVersions.clear();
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
        await this.bindings.upsert(client.profile);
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
    if (nodeId === "local") return { throne: this.options.local, pluginVersions: this.localPluginVersions, check: () => {
      if (this.disposed) throw unavailable("The runtime window closed.");
    } };
    const slot = this.remoteClients.get(nodeId);
    const client = slot?.client;
    if (!slot || client?.target.status !== "connected") throw offlineTarget(this.snapshot(nodeId));
    return { throne: client, pluginVersions: slot.pluginVersions, check: () => {
      if (this.remoteClients.get(nodeId) !== slot || slot.client !== client || client.target.status !== "connected")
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

  private needsNewConnection(id: string, slot: RemoteSlot) {
    const node = this.bindings.nodes.find(binding => binding.hostId === id);
    return node !== undefined && (node.deviceId !== slot.deviceId ||
      (this.bindings.authoritative && node.pairedAt !== slot.pairedAt && (slot.client?.target ?? slot.snapshot).status === "revoked"));
  }

  private applySelection(next: Selection, paired?: RemoteThroneClient) {
    const replaced = new Set([...this.remoteClients].filter(([id, slot]) => this.needsNewConnection(id, slot)).map(([id]) => id));
    const activeChanged = this.selection.primaryNodeId !== next.primaryNodeId || paired !== undefined || replaced.has(next.primaryNodeId);
    if (activeChanged) this.options.beforeSwitch();
    this.selection = next;
    for (const id of this.remoteClients.keys()) {
      if (!next.selectedNodeIds.includes(id) || id === paired?.profile.hostId || replaced.has(id)) this.closeSlot(id);
    }
    for (const id of next.selectedNodeIds) {
      if (id === "local" || this.remoteClients.has(id)) continue;
      const profile = this.bindings.nodes.find(node => node.hostId === id);
      if (!profile) continue;
      const slot = this.createSlot(profile);
      this.remoteClients.set(id, slot);
      if (id === paired?.profile.hostId) this.attachClient(id, slot, paired);
      else void this.connectSlot(id, slot);
    }
    if (activeChanged) this.usePrimary();
    this.broadcast(activeChanged);
  }

  private createSlot(profile: BoundHostProfile): RemoteSlot {
    const snapshot = { ...this.snapshot(profile.hostId), status: "probing" } as const;
    return {
      deviceId: profile.deviceId, pairedAt: profile.pairedAt, snapshot, controller: new AbortController(), failures: 0, pluginVersions: new Map(),
      hostPreferences: {}, hostPreferencesRevision: 0, preferenceWrites: new SerialQueue(),
    };
  }

  private closeSlot(id: string) {
    const slot = this.remoteClients.get(id);
    if (!slot) return;
    this.remoteClients.delete(id);
    slot.controller.abort(unavailable("The runtime node was deselected."));
    clearTimeout(slot.timer);
    slot.client?.close();
  }

  private async connectionOptions(signal: AbortSignal, deviceId?: string) {
    return { identity: await this.bindings.loadKey(deviceId), cacheRoot: join(this.options.userDataDir, "remote-asset-cache"), signal };
  }

  private connectSlot(id: string, slot: RemoteSlot): Promise<void> {
    if (slot.pending) return slot.pending;
    clearTimeout(slot.timer);
    const profile = this.bindings.nodes.find(node => node.hostId === id);
    if (!profile || slot.controller.signal.aborted) return Promise.resolve();
    const { signal } = slot.controller;
    slot.pairedAt = profile.pairedAt;
    slot.snapshot = { ...slot.snapshot, status: "probing", errorCode: undefined };
    const pending = (async () => {
      try {
        const options = await this.connectionOptions(signal, profile.deviceId);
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
        if (slot.snapshot.status === "revoked") {
          if (this.needsNewConnection(id, slot)) this.onBindingsChanged();
          return;
        }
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
    slot.pluginVersions.clear();
    const isCurrent = () => this.remoteClients.get(id) === slot && slot.client === client;
    const refresh = () => {
      const revision = ++slot.hostPreferencesRevision;
      void client.request<Partial<UiPreferences>>("preferences.get").then(prefs => {
        if (isCurrent() && client.target.status === "connected" && slot.hostPreferencesRevision === revision)
          this.setHostPreferences(id, slot, splitUiPreferencesPatch(prefs).hostPatch);
      }).catch(() => {});
    };
    client.onStateChanged(state => {
      if (!isCurrent()) return;
      if (state.status === "revoked" && this.needsNewConnection(id, slot)) {
        this.onBindingsChanged();
        return;
      }
      if (state.status !== "connected") slot.pluginVersions.clear();
      if (state.status === "connected") {
        refresh();
        this.saveProfile(id, slot, client);
      }
      this.broadcast();
    });
    client.onEvent((topic, payload, owner, terminalId) => {
      if (!isCurrent()) return;
      if (topic === HOST_PREFERENCES_CHANGED_EVENT) {
        if (owner === undefined && payload && typeof payload === "object") {
          const { hostPatch, hasHostKeys } = splitUiPreferencesPatch(payload as Partial<UiPreferences>);
          if (hasHostKeys) {
            // A full host snapshot omits the workspace directory after a reset.
            const full = HOST_RUNTIME_PREFERENCE_KEYS.every(key => key === "defaultWorkspacesDir" || Object.hasOwn(hostPatch, key));
            slot.hostPreferencesRevision++;
            this.setHostPreferences(id, slot, full ? hostPatch : { ...slot.hostPreferences, ...hostPatch });
          }
        }
        return;
      }
      this.nodeEvent(id, topic, payload, owner, terminalId);
    });
    refresh();
  }

  private saveProfile(id: string, slot: RemoteSlot, client: RemoteThroneClient) {
    void this.bindings.queue.run(async () => {
      if (this.remoteClients.get(id) !== slot || client.target.status !== "connected" || !this.isBound(id)) return;
      await this.bindings.upsert(client.profile, true);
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
    this.notifyPreferences(primaryNodeId === "local");
  }

  private setHostPreferences(id: string, slot: RemoteSlot, prefs: Partial<UiPreferences>) {
    slot.hostPreferences = prefs;
    if (id === this.selection.primaryNodeId) this.notifyPreferences();
  }

  private nodeEvent(nodeId: string, topic: string, payload: unknown, owner?: string, terminalId?: number) {
    if (topic === "throne.registry.changed" || topic === "throne.reconnected" || topic === "throne.disconnected") {
      const versions = nodeId === "local" ? this.localPluginVersions : this.remoteClients.get(nodeId)?.pluginVersions;
      versions?.clear();
    }
    if (!this.selection.selectedNodeIds.includes(nodeId) || isRuntimeEvent(topic) || topic === SECRETARY_REPLY_COMPLETED_EVENT) return;
    this.throne.emit(SHELL_NODE_EVENT, { nodeId, topic, payload }, owner, terminalId);
  }

  private broadcast(reconnected = false) {
    this.throne.emit(SHELL_RUNTIME_CHANGED_EVENT, this.state());
    if (reconnected) this.throne.emit("throne.reconnected", {});
  }

  private notifyPreferences(force = false) {
    const prefs = this.preferences.get();
    if (!force && uiPreferencesEqual(this.lastBroadcastPreferences, prefs)) return;
    this.lastBroadcastPreferences = prefs;
    for (const listener of this.prefsListeners) {
      try { listener(prefs); } catch { /* isolate window listeners */ }
    }
  }
}

function assertScopedMethod(method: string) {
  if (method.startsWith("shell.") || method.startsWith("throne.") || isLocalRemotePairingMethod(method) || isLocalRemotePoolMethod(method) ||
      isMarketScopedMethod(method) || method.startsWith("market.community."))
    throw forbidden("The scoped runtime call is unavailable to this document.");
}

function decodePairingIdentity(code: string): unknown {
  try { return decodeMobilePairingCode(code); }
  catch { return undefined; }
}
