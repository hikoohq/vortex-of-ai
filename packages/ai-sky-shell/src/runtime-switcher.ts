import { lstat, rename } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  failedPrecondition, HOST_PREFERENCES_CHANGED_EVENT, invalidArgument, REMOTE_NODES_CHANGED_EVENT,
  notFound, SHELL_RUNTIME_CHANGED_EVENT, unavailable, type BoundHostProfile, type PairedRemoteNodeSnapshot, type ShellRuntimeState,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { readRemoteClientKey, RemoteThroneClient, servicePaths } from "@hikoo-core/ai-throne-runtime";
import { readJsonFile, SerialQueue } from "@hikoo-core/ai-tide-core";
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
    this.unsubscribe = throne.onEvent?.((...args) => this.emit(...args));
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
  private readonly queue = new SerialQueue();
  private readonly prefsListeners = new Set<(prefs: UiPreferences) => void>();
  private readonly file: string;
  private loaded?: Promise<void>;
  private readonly localTarget: ShellRuntimeState["activeTarget"];
  private remoteThrone?: RemoteThroneClient;
  private offRemoteState?: () => void;
  private offPrefs?: () => void;
  private prefs: PreferencesStore;
  private readonly offNodes?: () => void;
  private abort?: AbortController;
  private attemptId = 0;

  constructor(private readonly options: {
    userDataDir: string;
    hikooHome: string;
    local: SkyThrone;
    localPreferences: PreferencesStore;
    powerSaveBlocker: boolean;
    beforeSwitch(): void;
  }) {
    this.file = join(options.userDataDir, "remote-nodes.json");
    void this.loadLegacy().catch(() => {});
    this.prefs = options.localPreferences;
    this.localTarget = { kind: "local", hostId: "local", hostAlias: hostname(), platform: process.platform,
      homeDir: homedir(), hikooHome: options.hikooHome, status: "connected" };
    this.throne = new SwitchableSkyThrone(options.local);
    this.offNodes = options.local.onEvent?.(topic => {
      if (topic !== REMOTE_NODES_CHANGED_EVENT) return;
      const active = this.remote;
      if (!active) { this.broadcast(); return; }
      void this.bindings().then(nodes => {
        if (this.remote === active && !nodes.some(node => node.hostId === active.profile.hostId)) this.commit();
        else this.broadcast();
      }).catch(() => {});
    });
    this.watchPreferences();
  }

  get preferences() { return this.prefs; }
  get remote() { return this.remoteThrone; }
  get capabilities() { return electronShellCapabilities(!!this.remote, this.options.powerSaveBlocker); }
  get target() { return this.remote?.target ?? this.localTarget; }

  onPreferences(listener: (prefs: UiPreferences) => void) {
    this.prefsListeners.add(listener);
    return () => { this.prefsListeners.delete(listener); };
  }

  async invoke(method: string, params: Record<string, unknown>): Promise<ShellRuntimeState> {
    switch (method) {
      case "shell.runtime.getState":
        break;
      case "shell.runtime.pair":
        if (typeof params.code !== "string") throw invalidArgument("A pairing code is required.");
        await this.activate(params.code, true);
        break;
      case "shell.runtime.switch":
        if (typeof params.target !== "string") throw invalidArgument("A runtime target is required.");
        await this.activate(params.target, false);
        break;
      case "shell.runtime.remove":
        if (typeof params.hostId !== "string") throw invalidArgument("A remote host ID is required.");
        await this.remove(params.hostId);
        break;
      case "shell.runtime.retry":
        await this.remote?.retry();
        break;
      default: throw notFound("Unknown runtime method.");
    }
    return { activeTarget: this.target, capabilities: this.capabilities, boundNodes: await this.bindings() };
  }

  dispose() {
    this.begin();
    this.offRemoteState?.();
    this.offPrefs?.();
    this.offNodes?.();
    this.remote?.close();
    if (this.prefs !== this.options.localPreferences) this.prefs.dispose();
    this.throne.dispose();
  }

  private begin() {
    this.abort?.abort(unavailable("Runtime switch cancelled."));
    const abort = this.abort = new AbortController();
    const id = ++this.attemptId;
    return { signal: abort.signal, check: () => {
      if (id !== this.attemptId) throw unavailable("Runtime switch cancelled.");
    } };
  }

  private async activate(target: string, pairing: boolean) {
    const attempt = this.begin();
    if (!pairing && target === "local") {
      if (this.remote) this.commit();
      return;
    }
    if (!pairing && this.remote?.profile.hostId === target && this.remote.target.status === "connected") return;
    await this.loadLegacy();
    attempt.check();
    const id = pairing ? (await this.core<{ node: PairedRemoteNodeSnapshot }>("remote.nodes.pair", { code: target })).node.hostId : target;
    attempt.check();
    const profile = (await this.bindings()).find(node => node.hostId === id);
    if (!profile) throw notFound("Unknown runtime node.");
    const { privateRoot } = await servicePaths(this.options.hikooHome, { create: false });
    const identity = await readRemoteClientKey(privateRoot, profile.deviceId);
    attempt.check();
    const options = { identity, cacheRoot: join(this.options.userDataDir, "remote-asset-cache"), signal: attempt.signal };
    const client = await RemoteThroneClient.connect(profile, options);
    let committed = false;
    try {
      attempt.check();
      const defaults = await client.request<UiPreferences>("preferences.get", { defaultLocale: this.prefs.get().locale });
      attempt.check();
      const preferences = new PreferencesStore({
        defaults, writeThroughReturnsFullSnapshot: true,
        writeThrough: patch => client.request("preferences.update", patch as Record<string, unknown>),
      });
      await preferences.load();
      await this.queue.run(async () => {
        const nodes = await this.bindings();
        attempt.check();
        if (!nodes.some(node => node.hostId === client.profile.hostId && node.deviceId === client.profile.deviceId)) {
          throw notFound("Runtime node was removed during connection.");
        }
        if (client.target.status !== "connected") throw unavailable("Remote runtime disconnected during switch.");
        this.commit(client, preferences);
        committed = true;
        this.broadcast(true);
      });
    } finally {
      if (!committed) client.close();
    }
  }

  private async remove(hostId: string) {
    const attempt = this.begin();
    await this.loadLegacy();
    await this.queue.run(async () => {
      attempt.check();
      const { removed } = await this.core<{ removed: boolean }>("remote.nodes.remove", { hostId });
      if (!removed) return;
      if (this.remote?.profile.hostId === hostId) this.commit();
      else this.broadcast();
    });
  }

  private commit(client?: RemoteThroneClient, preferences = this.options.localPreferences) {
    this.options.beforeSwitch();
    invalidatePluginPages(this.throne);
    const old = this.remote;
    const oldPrefs = this.prefs;
    this.offRemoteState?.();
    this.remoteThrone = client;
    this.throne.use(client ?? this.options.local);
    this.prefs = preferences;
    this.watchPreferences();
    this.notifyPreferences(this.prefs.get());
    old?.close();
    if (oldPrefs !== this.options.localPreferences && oldPrefs !== preferences) oldPrefs.dispose();
    this.offRemoteState = client?.onStateChanged(() => this.broadcast());
    if (!client) this.broadcast(true);
  }

  private broadcast(reconnected = false) {
    this.throne.emit(SHELL_RUNTIME_CHANGED_EVENT, { activeTarget: this.target, capabilities: this.capabilities });
    if (reconnected) this.throne.emit("throne.reconnected", {});
  }

  private notifyPreferences(prefs: UiPreferences) {
    for (const listener of this.prefsListeners) {
      try { listener(prefs); } catch { /* isolate window listeners */ }
    }
  }

  private watchPreferences() {
    this.offPrefs?.();
    this.offPrefs = this.prefs.subscribe(prefs => this.notifyPreferences(prefs));
    const client = this.remote;
    const store = this.prefs;
    client?.onEvent((topic, payload, owner) => {
      if (this.remote !== client) return;
      if (topic === HOST_PREFERENCES_CHANGED_EVENT && owner === undefined && payload && typeof payload === "object") {
        void store.applyExternal(payload as Partial<UiPreferences>, { replace: true, saved: true }).catch(() => {});
      } else if (topic === "throne.reconnected") {
        void client.request<UiPreferences>("preferences.get").then(prefs => {
          if (this.remote === client) return store.applyExternal(prefs, { replace: true, saved: true });
        }).catch(() => {});
      }
    });
  }

  private core<T>(method: string, params: Record<string, unknown>) {
    return this.options.local.call("vortex.core", method, params, { callerKind: "host", callerId: "host" }) as Promise<T>;
  }

  private async bindings() {
    await this.loadLegacy();
    return (await this.core<{ bindings: BoundHostProfile[] }>("remote.nodes.list", { includeBindings: true })).bindings;
  }

  private loadLegacy(): Promise<void> {
    return this.loaded ??= (async () => {
      const regular = async (path: string) => {
        const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
        if (info && !info.isFile()) throw failedPrecondition("Invalid legacy remote settings file.");
        return Boolean(info);
      };
      const archived = this.file + ".imported";
      if (!await regular(this.file) && !await regular(archived)) return;
      const keyPath = join(this.options.userDataDir, "remote-client-key.json");
      if (!await regular(this.file)) {
        if (await regular(keyPath)) await rename(keyPath, keyPath + ".imported");
        return;
      }
      const nodes = await readJsonFile<BoundHostProfile[]>(this.file);
      const key = await regular(keyPath) ? (await readJsonFile<{ key: string }>(keyPath))?.key : undefined;
      await this.core("remote.nodes.importLegacy", { nodes, key });
      await rename(this.file, archived);
      if (key) await rename(keyPath, keyPath + ".imported");
    })().catch(error => { this.loaded = undefined; throw error; });
  }
}
