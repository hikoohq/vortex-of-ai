import { mkdir, realpath, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  CHANNEL_PROVIDER_CAPABILITY,
  MARKET_CATALOG_REFRESHED_EVENT,
  MARKET_PLUGIN_ID,
  PRIVILEGED_CAPABILITIES,
  SECRETARY_REPLY_COMPLETED_EVENT,
  callerKey,
  alreadyExists,
  failedPrecondition,
  forbidden,
  isHotUpdatableOfficialPluginId,
  notFound,
  notSupported,
  unavailable,
  validatePluginManifest,
  TERMINAL_TUI_EXITED_EVENT,
  VortexError,
  isVortexError,
  type CapabilityDeclaration,
  type HarnessSessionOptions,
  type OfficialPrivilege,
  type PluginContext,
  type PluginHotUpdateBlockReason,
  type PluginHostBridge,
  type PluginInstance,
  type PluginLifecycleState,
  type PluginLogger,
  type PluginManifest,
  type PluginModule,
  type PluginStatus,
  type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import { isPathWithin, SerialQueue } from "@hikoo-core/ai-tide-core";
import { readCatalog } from "@hikoo-core/ai-scroll-spec";
import { createThroneLayout, type ThroneLayout } from "./paths.js";
import { spawnProcessPlugin } from "./process-plugin.js";
import { CapabilityRegistry } from "./registry.js";
import { defaultLogger } from "./plugin-logger.js";
import { communityCliDigest, needsCommunitySandbox, type CommunityScope } from "./community-sandbox.js";
import type { DownloadProxy } from "./public-download.js";

export interface ThroneRuntimeOptions {
  rootDir: string;
  loggerFactory?: (pluginId: string) => PluginLogger;
  publishEvent?: (topic: string, payload: unknown, owner?: string) => void;
  canObserveEvent?: (topic: string, pluginId: string) => boolean;
  resolveCallerPrivileges?: (pluginId: string, manifest?: PluginManifest) => readonly OfficialPrivilege[];
  isCliConnectionLive?: (callerId: string, connectionId: string) => boolean;
  beforeStart?: (manifest: PluginManifest) => Promise<void> | void;
  idleTimeoutMs?: number;
  adapterIdleTimeoutMs?: number;
  stopTimeoutMs?: number;
  downloadProxy?: DownloadProxy;
  canReclaim?: (manifest: PluginManifest, instance: PluginInstance) => Promise<boolean> | boolean;
}

interface ActiveInstance {
  readonly instance: PluginInstance;
  exited: boolean;
  readonly exitListeners: Set<() => void>;
}

export interface ChannelReplacement {
  stage(): Promise<void>;
  ready(instance: PluginInstance): Promise<void>;
  restore(): Promise<void>;
  committed(instance: PluginInstance): Promise<void>;
}

interface RegisteredPlugin {
  readonly manifest: PluginManifest;
  readonly baseDir?: string;
  readonly releaseSha256?: string;
  readonly module?: PluginModule;
  readonly lifecycle: SerialQueue;
  community?: { privateRoot: string; channelFile?: string; egressHosts: string[] };
  session?: { id: string; workspace?: string; cli: string; cliSha256: string; materials: string[] };
  disabled?: boolean;
  starting?: Promise<PluginStatus>;
  users: number;
  hostCalls: number;
  idleTimer?: NodeJS.Timeout;
  draining?: () => void;
  retirement?: Promise<void>;
  state: PluginLifecycleState;
  instance?: PluginInstance;
  active?: ActiveInstance;
  instanceId?: string;
  error?: string;
  gatewayPort?: GatewayPort;
}

const adapterEvent = (topic: string) =>
  topic === "adapter.session.event" || topic === "adapter.auth.event" || topic === "adapter.hostMcp.changed";
export const WRITTEN_PLUGIN_ID = "hikoo.as-ai-has-written";
const gatewayPluginId = "hikoo.gate-of-ai";
const statefulPrivileges = new Set<OfficialPrivilege>(["gateway", "groups", "sessions-archive", "identity-auth", "market"]);
const exclusivePlugin = (manifest: PluginManifest) =>
  manifest.capabilities?.some(capability => capability.name === CHANNEL_PROVIDER_CAPABILITY) ||
  (isHotUpdatableOfficialPluginId(manifest.id) && (manifest.id === WRITTEN_PLUGIN_ID ||
    manifest.privileges?.some(privilege => statefulPrivileges.has(privilege))));

type GatewayStatus = { running?: boolean; configuredPort?: number; actualPort?: number; portFallback?: boolean;
  inFlight?: number; activeLeases?: number };

type GatewayPort = { configuredPort: number; portFallback: boolean };
const gatewayPortSnapshot = (status?: GatewayStatus): GatewayPort | undefined =>
  status?.running && status.configuredPort !== undefined
    ? { configuredPort: status.configuredPort, portFallback: status.portFallback === true } : undefined;

function retainedGatewayPort(before: GatewayPort, after?: GatewayStatus) {
  if (!after?.running || after.configuredPort !== before.configuredPort) return false;
  if (after.actualPort === before.configuredPort) return after.portFallback === false;
  const port = after.actualPort;
  return before.portFallback && after.portFallback === true && port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535;
}

export const GATEWAY_PORT_NOT_RETAINED = "PLUGIN_HOT_UPDATE_GATEWAY_PORT_NOT_RETAINED";

export class PluginSwitchBlocked extends Error {
  constructor(readonly reasons: PluginHotUpdateBlockReason[]) {
    super("The plugin switch is waiting for activity to finish.");
  }
}

export interface PluginReplacementOptions {
  checkActivity?: () => PluginHotUpdateBlockReason[];
  hotUpdate?: boolean;
  rolledBack?: boolean;
  restartPreviousOnFailure?: boolean;
  releaseSha256?: string;
}
export { SECRETARY_REPLY_COMPLETED_EVENT };
const SECRETARY_REPLY_OWNER = callerKey({ callerKind: "plugin", callerId: WRITTEN_PLUGIN_ID });
export const isExternalMcpMethod = (pluginId: string | undefined, method: string) =>
  pluginId === WRITTEN_PLUGIN_ID && method.startsWith("externalMcp.");

export class ThroneRuntime {
  readonly layout: ThroneLayout;
  readonly capabilities: CapabilityRegistry;

  private readonly retired = new Set<RegisteredPlugin>();
  private readonly communitySessions = new Set<RegisteredPlugin>();
  private readonly switchingPlugins = new Set<string>();
  private readonly plugins = new Map<string, RegisteredPlugin>();
  private readonly eventListeners = new Map<string, Set<(payload: unknown, owner?: string) => void>>();
  private readonly loggerFactory: (pluginId: string) => PluginLogger;
  private initialized = false;
  private stoppingAll = false;
  private readonly publishEvent: ThroneRuntimeOptions["publishEvent"];
  private readonly beforeStart: ThroneRuntimeOptions["beforeStart"];

  constructor(private readonly options: ThroneRuntimeOptions) {
    this.layout = createThroneLayout(options.rootDir);
    this.capabilities = new CapabilityRegistry({ stateFile: this.layout.stateFile });
    this.loggerFactory = options.loggerFactory ?? defaultLogger;
    this.publishEvent = options.publishEvent;
    this.beforeStart = options.beforeStart;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.capabilities.load();
    this.initialized = true;
  }

  registerModule(pluginModule: PluginModule): PluginManifest {
    const manifest = validatePluginManifest(pluginModule.manifest);
    if (this.plugins.has(manifest.id)) {
      throw alreadyExists(`Plugin "${manifest.id}" is already registered.`, {
        pluginId: manifest.id,
      });
    }
    this.plugins.set(manifest.id, {
      manifest,
      module: pluginModule,
      lifecycle: new SerialQueue(),
      users: 0, hostCalls: 0, state: "registered",
    });
    this.capabilities.register(manifest);
    this.emitEvent("throne.registry.changed");
    return manifest;
  }

  registerManifest(manifestInput: unknown, baseDir: string, community?: RegisteredPlugin["community"], releaseSha256?: string): PluginManifest {
    const manifest = validatePluginManifest(manifestInput);
    if (needsCommunitySandbox(manifest) && !community) throw forbidden("Community plugins require an approved isolation policy.");
    if (this.plugins.has(manifest.id)) {
      throw alreadyExists(`Plugin "${manifest.id}" is already registered.`, {
        pluginId: manifest.id,
      });
    }
    this.plugins.set(manifest.id, {
      manifest,
      baseDir: resolve(baseDir),
      releaseSha256,
      community,
      lifecycle: new SerialQueue(),
      users: 0, hostCalls: 0, state: "registered",
    });
    this.capabilities.register(manifest);
    this.emitEvent("throne.registry.changed");
    return manifest;
  }

  async unregister(pluginId: string, drainMs = 0): Promise<void> {
    const entry = this.plugins.get(pluginId);
    if (!entry) return;
    this.clearIdle(entry);
    entry.starting = undefined;
    this.capabilities.unregister(pluginId);
    this.plugins.delete(pluginId);
    this.emitEvent("throne.registry.changed");
    this.retired.add(entry);
    try {
      if (drainMs && entry.users) {
        const timeout = new AbortController();
        try {
          await Promise.race([
            new Promise<void>(resolve => { entry.draining = resolve; }),
            delay(drainMs, undefined, { signal: timeout.signal }),
          ]);
        } finally {
          timeout.abort();
          entry.draining = undefined;
        }
      }
      await entry.lifecycle.run(() => this.stopEntry(entry));
    } finally { this.retired.delete(entry); }
  }

  /** Detach revoked routes synchronously, then stop the matching processes. */
  async disableCommunityReleases(pluginId: string, directories: Set<string>) {
    const entry = this.plugins.get(pluginId);
    const found = [entry, ...this.retired, ...this.communitySessions].filter((row): row is RegisteredPlugin =>
      !!row && row.manifest.id === pluginId && !!row.baseDir && directories.has(row.baseDir));
    for (const row of found) row.disabled = true;
    if (entry && found.includes(entry)) {
      this.plugins.delete(pluginId);
      this.capabilities.unregister(pluginId);
      this.emitEvent("throne.registry.changed");
    }
    await Promise.all(found.map(row => row.lifecycle.run(() => this.stopEntry(row))));
  }

  async start(pluginId: string): Promise<PluginStatus> {
    if (this.stoppingAll) throw unavailable("Runtime is stopping.");
    this.rejectSwitch(pluginId);
    const entry = this.plugins.get(pluginId);
    if (!entry) {
      throw notFound(`Plugin "${pluginId}" is not registered.`, { pluginId });
    }
    if (entry.starting) return entry.starting;
    const pending = entry.lifecycle.run(async () => {
      if (this.plugins.get(pluginId) !== entry) throw notFound("Plugin was unregistered.", { pluginId });
      if (entry.state !== "running") await this.beforeStart?.(entry.manifest);
      await this.init();
      return this.startEntry(entry);
    });
    entry.starting = pending;
    try { return await pending; } finally { if (entry.starting === pending) entry.starting = undefined; }
  }

  private async startEntry(entry: RegisteredPlugin, requiredGatewayPort?: GatewayPort): Promise<PluginStatus> {
    if (this.stoppingAll) throw unavailable("Runtime is stopping.");
    const pluginId = entry.manifest.id;
    if (entry.disabled) throw forbidden("Community plugin is disabled.", { code: "PLUGIN_REVOKED" });
    if (entry.state === "running") {
      return this.toStatus(entry);
    }

    entry.state = "starting";
    entry.error = undefined;
    entry.instanceId = randomUUID();

    try {
      const dirs = { ...await this.layout.ensurePluginDirs(pluginId) };
      if (entry.community && entry.manifest.kind === "harness-adapter") {
        const suffix = entry.session ? join("sessions", entry.session.id) : "control";
        dirs.dataDir = join(dirs.dataDir, suffix);
        dirs.cacheDir = join(dirs.cacheDir, suffix);
        await Promise.all([mkdir(dirs.dataDir, { recursive: true, mode: 0o700 }), mkdir(dirs.cacheDir, { recursive: true, mode: 0o700 })]);
      }
      const context: PluginContext = {
        pluginId, homeDir: this.layout.rootDir,
        dataDir: dirs.dataDir,
        configDir: dirs.configDir,
        cacheDir: dirs.cacheDir,
        host: this.createHostBridge(entry),
        logger: this.loggerFactory(pluginId),
      };

      const active = await this.activateEntry(entry, context);
      if (pluginId === gatewayPluginId) {
        const gateway = await this.gatewayStatus(active.instance);
        if (requiredGatewayPort && !retainedGatewayPort(requiredGatewayPort, gateway)) {
          this.notifyInstanceExit(active);
          await Promise.resolve().then(() => active.instance.dispose?.()).catch(error => context.logger.error(String(error)));
          throw failedPrecondition("The gateway could not retain its configured port.", {
            code: GATEWAY_PORT_NOT_RETAINED, configuredPort: requiredGatewayPort.configuredPort, actualPort: gateway?.actualPort,
          });
        }
        if (active.exited) throw unavailable("The gateway exited during activation.");
        entry.gatewayPort = gatewayPortSnapshot(gateway);
      }
      entry.active = active;
      entry.instance = active.instance;
      entry.state = "running";
      this.scheduleIdle(entry);
      this.emitEvent("throne.plugin.started", { pluginId });
      return this.toStatus(entry);
    } catch (error) {
      entry.active = undefined;
      entry.instance = undefined;
      entry.state = "error";
      entry.error = error instanceof Error ? error.message : String(error);
      this.emitEvent("throne.plugin.error", { pluginId, instanceId: entry.instanceId, error: entry.error });
      throw error;
    }
  }

  private notifyInstanceExit(active: ActiveInstance | undefined): void {
    if (!active || active.exited) return;
    active.exited = true;
    for (const fn of [...active.exitListeners]) {
      try {
        fn();
      } catch {}
    }
    active.exitListeners.clear();
  }

  async stop(pluginId: string): Promise<void> {
    const entry = this.plugins.get(pluginId);
    if (!entry) return;
    entry.starting = undefined;
    await entry.lifecycle.run(() => this.stopEntry(entry));
  }

  private async stopEntry(entry: RegisteredPlugin, allowTimeout = false): Promise<void> {
    this.clearIdle(entry);
    if (entry.state === "stopped" && !entry.active && !entry.instance) return;
    const pluginId = entry.manifest.id;
    const active = entry.active;
    const instance = active?.instance ?? entry.instance;
    entry.active = undefined;
    entry.instance = undefined;
    // Mark instance exited and notify lease holders before awaiting dispose(), so slow or failing
    // disposal never blocks or skips invalidation, and late onExit subscribers observe it immediately.
    this.notifyInstanceExit(active);
    try {
      if (!instance?.dispose) return;
      if (!allowTimeout) {
        await instance.dispose();
        return;
      }
      const disposing = Promise.resolve(instance.dispose());
      const timeoutMs = this.options.stopTimeoutMs ?? 6_000;
      const timeout = new AbortController();
      const timedOut = Symbol();
      try {
        if (await Promise.race([disposing, delay(timeoutMs, timedOut, { signal: timeout.signal, ref: false })]) === timedOut) {
          void disposing.catch(() => undefined);
          this.loggerFactory(pluginId).warn("Plugin disposal timed out.", { timeoutMs });
        }
      } finally {
        timeout.abort();
      }
    } finally {
      entry.state = "stopped";
      this.notifyInstanceExit(active);
      this.emitEvent("throne.plugin.stopped", { pluginId });
    }
  }

  async stopAll(): Promise<void> {
    this.stoppingAll = true;
    try {
      const entries = [...this.plugins.values(), ...this.retired, ...this.communitySessions];
      const results = await Promise.allSettled(entries.map(entry => {
        entry.starting = undefined;
        return entry.lifecycle.run(() => this.stopEntry(entry, true));
      }));
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") this.loggerFactory(entries[index].manifest.id).warn("Plugin stop failed.", { error: result.reason });
      }
      this.retired.clear();
      this.communitySessions.clear();
    } finally {
      this.stoppingAll = false;
    }
  }

  touchIdle(pluginId: string): void {
    const entry = this.plugins.get(pluginId);
    if (entry) this.scheduleIdle(entry);
  }

  private clearIdle(entry: RegisteredPlugin) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private scheduleIdle(entry: RegisteredPlugin) {
    this.clearIdle(entry);
    const { manifest } = entry;
    if (this.plugins.get(manifest.id) !== entry || entry.state !== "running" || !entry.active ||
        !entry.baseDir || !manifest.entry?.module || manifest.activation === "eager" ||
        entry.users || entry.hostCalls) return;
    const timeout = manifest.kind === "harness-adapter"
      ? this.options.adapterIdleTimeoutMs ?? 150_000 : this.options.idleTimeoutMs ?? 180_000;
    if (!(timeout > 0)) return;
    const timer = setTimeout(() => {
      void entry.lifecycle.run(async () => {
        if (entry.idleTimer !== timer || !entry.active || entry.users || entry.hostCalls) return;
        let allowed = false;
        try { allowed = await this.options.canReclaim?.(manifest, entry.active.instance) ?? true; } catch {}
        // A caller may have used the plugin while the reclaim check was in flight.
        if (entry.idleTimer !== timer || entry.users || entry.hostCalls) return;
        if (allowed) await this.stopEntry(entry);
        else this.clearIdle(entry);
      }).catch(() => {});
    }, timeout).unref();
    entry.idleTimer = timer;
  }

  async call<TResult = unknown>(
    pluginId: string,
    method: string,
    params: Record<string, unknown> = {},
    context: RpcCallContext = { callerId: "host", callerKind: "host" },
    signal?: AbortSignal,
  ): Promise<TResult> {
    if (method.startsWith("ui.") && context.callerKind !== "host" && !(context.callerKind === "ui" && context.callerId === pluginId)) throw forbidden("UI method requires its own document.");
    if (this.plugins.get(pluginId)?.manifest.kind === "harness-adapter" &&
      (context.callerKind !== "plugin" || context.callerId !== "vortex.chase")) throw forbidden("Use the session runtime to call an adapter.");
    signal?.throwIfAborted();
    const lease = await this.lease(pluginId, context.expectedPluginVersion, signal).catch(error => {
      signal?.throwIfAborted();
      if (!isExternalMcpMethod(pluginId, method)) throw error;
      const rpcError = isVortexError(error) ? error : unavailable(error instanceof Error ? error.message : String(error));
      throw new VortexError(rpcError.code, rpcError.message, { ...rpcError.details, unavailablePluginId: pluginId });
    });
    try {
      signal?.throwIfAborted();
      if (signal && context.connectionId && this.options.isCliConnectionLive?.(context.callerId, context.connectionId) === false)
        throw unavailable("外部 MCP 连接已断开。");
      return await lease.call<TResult>(method, params, context);
    } finally { lease.release(); }
  }

  async lease(pluginId: string, version?: string, signal?: AbortSignal) {
    this.rejectSwitch(pluginId);
    const entry = this.plugins.get(pluginId);
    if (!entry) throw notFound("Unknown plugin " + pluginId);
    if (version && version !== entry.manifest.version) throw failedPrecondition("Plugin updated. Reopen the tool before submitting.");
    return this.leaseEntry(entry, () => this.start(pluginId), signal);
  }

  private async leaseEntry(entry: RegisteredPlugin, start: () => Promise<PluginStatus>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.stoppingAll) throw unavailable("Runtime is stopping.");
    entry.users++;
    this.clearIdle(entry);
    const runtime = this;
    const releaseUse = () => {
      if (--entry.users !== 0) return;
      if (!entry.hostCalls) entry.draining?.();
      this.scheduleIdle(entry);
    };
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseUse();
    };
    try {
      if (!entry.active) {
        const starting = start();
        if (signal) {
          let abort!: () => void;
          const disconnected = new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
          });
          // Activation is shared. Release this connection's lease without cancelling other callers.
          try { await Promise.race([starting, disconnected]); }
          finally { signal.removeEventListener("abort", abort); }
        } else await starting;
      }
      signal?.throwIfAborted();
      const active = entry.active;
      const instance = active?.instance;
      if (!active || !instance) throw unavailable("Plugin activation did not complete.");
      return { version: entry.manifest.version, release,
        communitySession: entry.session?.id,
        onExit(fn:()=>void) {
          if (active.exited) {
            try { fn(); } catch {}
            return () => {};
          }
          active.exitListeners.add(fn);
          return () => { active.exitListeners.delete(fn); };
        },
        async call<T = unknown>(method: string, params: Record<string, unknown>, context: RpcCallContext) {
          if (released) throw unavailable("Plugin lease has been released.");
          if (entry.disabled) throw forbidden("Community plugin is disabled.", { code: "PLUGIN_REVOKED" });
          const plugin = entry.manifest.id;
          const details = isExternalMcpMethod(plugin, method) ? { unavailablePluginId: plugin } : undefined;
          if (active.exited) throw unavailable("Plugin instance has exited.", details);
          if (!instance.methods || !Object.hasOwn(instance.methods, method)) throw notSupported("Unavailable plugin method " + method, details);
          // A session can emit its close event before the last RPC response arrives.
          entry.users++;
          try {
            const result = await instance.methods[method](params, context) as T;
            if (plugin === gatewayPluginId && entry.active === active) runtime.recordGatewayPort(entry, method, result);
            return result;
          } finally { releaseUse(); }
        },
      };
    } catch (error) { release(); throw error; }
  }

  async leaseHarnessSession(pluginId: string, options: HarnessSessionOptions) {
    const control = this.plugins.get(pluginId);
    if (!control?.community) return this.lease(pluginId);
    if (control.disabled || control.manifest.kind !== "harness-adapter") throw forbidden("Community adapter unavailable.");
    const [workspace, cli, privateRoot, home] = await Promise.all([
      realpath(options.cwd), realpath(options.entryPath), realpath(control.community.privateRoot), realpath(this.layout.rootDir),
    ]);
    const overlap = (a: string, b: string) => isPathWithin(a, b) || isPathWithin(b, a);
    if (!(await stat(workspace)).isDirectory() || !(await stat(cli)).isFile() ||
      overlap(workspace, privateRoot) || overlap(workspace, home) || isPathWithin(workspace, homedir()) ||
      options.extraDirs?.length || options.mcpServers?.length) {
      throw forbidden("The community session requires one approved workspace and executable.");
    }
    const materials = await Promise.all((options.skills ?? []).map(skill => realpath(skill.dirPath)));
    if (materials.some(material => overlap(material, privateRoot))) throw forbidden("Invalid community session material root.");
    return this.leaseAdapterScope(control, { id: randomUUID(), workspace, cli, cliSha256: await communityCliDigest(cli), materials });
  }

  async leaseHarnessProbe(pluginId: string, targetId: string, entryPath: string) {
    const control = this.plugins.get(pluginId);
    if (!control?.community) return this.lease(pluginId);
    const cli = await realpath(entryPath);
    const { resources } = await readCatalog(this.layout.rootDir, ["harness"]);
    const matching = resources.filter(row => row.kind === "harness" && row.targetId === targetId);
    const registered = await Promise.all(matching.map(row => row.kind === "harness" ? realpath(row.entryPath).catch(() => undefined) : undefined));
    if (!registered.includes(cli) || !(await stat(cli)).isFile()) throw forbidden("Community adapters can probe only a registered CLI.");
    return this.leaseAdapterScope(control, { id: randomUUID(), cli, cliSha256: await communityCliDigest(cli), materials: [] });
  }

  private async leaseAdapterScope(control: RegisteredPlugin, session: NonNullable<RegisteredPlugin["session"]>) {
    const pluginId = control.manifest.id;
    if (control.disabled || this.plugins.get(pluginId) !== control) throw unavailable("The community adapter changed. Retry opening the session.");
    const anchor = await this.lease(pluginId, control.manifest.version);
    const entry: RegisteredPlugin = { manifest: control.manifest, baseDir: control.baseDir, community: control.community,
      session, lifecycle: new SerialQueue(), users: 0, hostCalls: 0, state: "registered" };
    try {
      if (this.plugins.get(pluginId) !== control) throw unavailable("The community adapter changed. Retry opening the session.");
      const workspace = session.workspace;
      if (workspace && [...this.communitySessions].some(({ session: other }) => other?.workspace && other.workspace !== workspace &&
        (isPathWithin(other.workspace, workspace) || isPathWithin(workspace, other.workspace)))) {
        throw forbidden("Concurrent community sessions require separate workspace roots.");
      }
      this.communitySessions.add(entry);
      const lease = await this.leaseEntry(entry, () => entry.lifecycle.run(() => this.startEntry(entry)));
      return { ...lease, release: () => {
        lease.release();
        void entry.lifecycle.run(() => this.stopEntry(entry)).catch(error => this.loggerFactory(pluginId).error(String(error)))
          .finally(() => { this.communitySessions.delete(entry); anchor.release(); });
      } };
    } catch (error) {
      this.communitySessions.delete(entry);
      anchor.release();
      throw error;
    }
  }

  async replace(
    manifest: PluginManifest,
    baseDir: string,
    publish: (instance: PluginInstance, instanceId: string) => Promise<void | (() => void)>,
    handoff?: ChannelReplacement,
    community?: RegisteredPlugin["community"],
    options: PluginReplacementOptions = {},
  ) {
    const old = this.plugins.get(manifest.id);
    if (needsCommunitySandbox(manifest) && !community) throw forbidden("Community plugins require an approved isolation policy.");
    const candidate: RegisteredPlugin = { manifest, baseDir, community, releaseSha256: options.releaseSha256,
      lifecycle: new SerialQueue(), users: 0, hostCalls: 0, state: "registered" };
    const gatewayHandoff = manifest.id === gatewayPluginId && (
      !!options.checkActivity || options.rolledBack === true || !!old?.instance?.methods?.["gateway.status"]);
    const checkActivity = options.checkActivity ?? (gatewayHandoff && options.rolledBack ? () => [] : undefined);
    const exclusive = old && (gatewayHandoff || exclusivePlugin(old.manifest) || exclusivePlugin(manifest)) ? old : undefined;
    this.rejectSwitch(manifest.id);
    const guarded = exclusive || handoff || options.checkActivity || options.rolledBack;
    if (guarded) this.switchingPlugins.add(manifest.id);
    if (guarded && old) this.clearIdle(old);
    let restartOld = false;
    let staged = false;
    let finishPublish: void | (() => void);
    try {
      // When the observed worker has exited, there is no instance left to sample.
      let gatewayPort = gatewayHandoff && options.rolledBack ? old?.gatewayPort : undefined;
      try {
        const check = (gatewayBusy = false) => {
          if (!checkActivity) return;
          const reasons = this.switchReasons(old, checkActivity, gatewayBusy);
          if (reasons.length) throw new PluginSwitchBlocked(reasons);
        };
        check();
        if (gatewayHandoff && old?.instance) {
          const gateway = await this.gatewayStatus(old.instance);
          check(gateway?.inFlight !== 0 || gateway.activeLeases !== 0);
          if (!gateway) throw unavailable("Gateway status is unavailable during plugin replacement.");
          gatewayPort = old.gatewayPort = gatewayPortSnapshot(gateway);
        }
        if (exclusive) {
          await exclusive.lifecycle.run(async () => {
            if (checkActivity) check();
            else await this.drainExclusive(exclusive);
            if (gatewayHandoff && checkActivity && exclusive.instance) {
              const gateway = await this.gatewayStatus(exclusive.instance);
              check(gateway?.inFlight !== 0 || gateway.activeLeases !== 0);
              gatewayPort = exclusive.gatewayPort = gatewayPortSnapshot(gateway);
            }
            restartOld = Boolean(exclusive.active);
            if (restartOld) await this.stopEntry(exclusive);
          });
        }
        if (handoff) {
          staged = true;
          await handoff.stage();
        }
        await this.startEntry(candidate, gatewayPort);
        if (!candidate.instance) throw unavailable("The candidate exited during plugin replacement.");
        if (handoff) await handoff.ready(candidate.instance!);
        if (!candidate.instance) throw unavailable("The candidate exited during plugin replacement.");
        finishPublish = await publish(candidate.instance, candidate.instanceId!);
      } catch (error) {
        const failures: unknown[] = [];
        if (candidate.active) await this.stopEntry(candidate).catch(failure => failures.push(failure));
        if (staged) await handoff?.restore().catch(failure => failures.push(failure));
        if (exclusive && restartOld && options.restartPreviousOnFailure !== false)
          await exclusive.lifecycle.run(() => this.startEntry(exclusive, gatewayPort)).catch(failure => failures.push(failure));
        if (failures.length) throw new AggregateError([error, ...failures], "Failed to replace the plugin and restore its previous version.");
        throw error;
      }
      this.plugins.set(manifest.id, candidate);
      this.scheduleIdle(candidate);
      this.capabilities.register(manifest);
      finishPublish?.();
      this.emitEvent("throne.registry.changed");
      if (old && !exclusive) {
        this.clearIdle(old);
        this.retired.add(old);
        const retire = () => {
          old.draining = undefined;
          old.retirement = old.lifecycle.run(() => this.stopEntry(old))
            .catch(error => this.loggerFactory(manifest.id).error(String(error)))
            .finally(() => this.retired.delete(old));
        };
        if (old.users || old.hostCalls) old.draining = retire; else retire();
      }
      this.emitEvent("throne.plugin.updated", { pluginId: manifest.id, version: manifest.version,
        ...(options.rolledBack ? { rolledBack: true } : options.hotUpdate ? { hotUpdate: true } : {}) });
      if (handoff) await handoff.committed(candidate.instance!);
    } finally {
      if (guarded) {
        this.switchingPlugins.delete(manifest.id);
        this.touchIdle(manifest.id);
      }
    }
  }

  private rejectSwitch(pluginId: string) {
    if (this.switchingPlugins.has(pluginId)) throw unavailable("Plugin is switching versions. Retry after the switch.");
  }

  async checkPluginSwitchAdmission(pluginId: string, checkActivity: () => PluginHotUpdateBlockReason[]) {
    if (this.switchingPlugins.has(pluginId)) return { idle: false, reasons: ["switching" as const] };
    const entry = this.plugins.get(pluginId);
    const initial = this.switchReasons(entry, checkActivity);
    if (initial.length || pluginId !== gatewayPluginId || !entry?.instance) return { idle: !initial.length, reasons: initial };
    const gateway = await this.gatewayStatus(entry.instance);
    const reasons = this.switchingPlugins.has(pluginId)
      ? ["switching" as const] : this.switchReasons(this.plugins.get(pluginId), checkActivity,
        gateway?.inFlight !== 0 || gateway.activeLeases !== 0);
    return { idle: !reasons.length, reasons };
  }

  private switchReasons(entry: RegisteredPlugin | undefined, checkActivity: () => PluginHotUpdateBlockReason[], gatewayBusy = false) {
    const reasons = new Set(checkActivity());
    if (entry && (entry.users || entry.hostCalls || entry.starting)) reasons.add("in-flight-rpc");
    if (gatewayBusy) reasons.add("gateway-busy");
    return [...reasons];
  }

  private async gatewayStatus(instance?: PluginInstance): Promise<GatewayStatus | undefined> {
    const call = instance?.methods?.["gateway.status"];
    if (!call) return;
    const deadline = new AbortController();
    try {
      return await Promise.race([
        Promise.resolve(call({}, { callerKind: "host", callerId: "host" })) as Promise<GatewayStatus>,
        delay(2_500, undefined, { signal: deadline.signal, ref: false }),
      ]);
    } catch {
      return;
    } finally {
      deadline.abort();
    }
  }

  private recordGatewayPort(entry: RegisteredPlugin, method: string, result: unknown) {
    if (method === "gateway.status" || method === "gateway.port.set") {
      const status = result as GatewayStatus | undefined;
      if (typeof status?.running === "boolean") entry.gatewayPort = gatewayPortSnapshot(status);
    } else if (method === "gateway.network.routing.save") {
      const port = (result as { listenPort?: number } | undefined)?.listenPort;
      if (typeof port === "number" && port !== entry.gatewayPort?.configuredPort)
        entry.gatewayPort = { configuredPort: port, portFallback: false };
    }
  }

  private async drainExclusive(entry: RegisteredPlugin) {
    if (!entry.users && !entry.hostCalls) return;
    const timeout = new AbortController();
    try {
      await Promise.race([
        new Promise<void>(resolve => { entry.draining = resolve; }),
        delay(10_000, undefined, { signal: timeout.signal, ref: false }).then(() => {
          throw failedPrecondition("The plugin still has active calls. Retry when its calls have finished.");
        }),
      ]);
    } finally {
      entry.draining = undefined;
      timeout.abort();
    }
  }

  resolveCapabilityProvider(capability: string, preferredPluginId?: string): string {
    const requiredPrivilege = PRIVILEGED_CAPABILITIES[capability];
    const accept = requiredPrivilege && this.options.resolveCallerPrivileges
      ? (pluginId: string) => this.options.resolveCallerPrivileges!(pluginId).includes(requiredPrivilege)
      : undefined;
    return this.capabilities.resolveProvider(capability, preferredPluginId, accept);
  }

  async callCapability<TResult = unknown>(
    capability: string,
    method: string,
    params: Record<string, unknown> = {},
    preferredPluginId?: string,
    context: RpcCallContext = { callerId: "host", callerKind: "host" },
    signal?: AbortSignal,
  ): Promise<TResult> {
    const pluginId = this.resolveCapabilityProvider(capability, preferredPluginId);
    const declaration = this.getPluginManifest(pluginId)?.capabilities?.find(c => c.name === capability);
    if (declaration?.methods && !declaration.methods.includes(method)) throw forbidden("Method is not declared by this capability.");
    return this.call<TResult>(pluginId, method, params, context, signal);
  }

  getPluginDescriptor(pluginId: string) {
    const entry = this.plugins.get(pluginId);
    return entry?.baseDir ? { manifest: entry.manifest, baseDir: entry.baseDir,
      ...(entry.releaseSha256 && { releaseSha256: entry.releaseSha256 }) } : undefined;
  }
  getPluginBaseDir(pluginId: string): string | undefined {
    return this.plugins.get(pluginId)?.baseDir;
  }

  isReleaseInUse(baseDir: string): boolean {
    return [...this.plugins.values(), ...this.retired].some(entry =>
      entry.baseDir === baseDir && (entry.users > 0 || entry.active || this.retired.has(entry)));
  }

  async waitForRetiringRelease(baseDir: string) {
    const retiring = [...this.retired].find(entry => entry.baseDir === baseDir && entry.retirement);
    await retiring?.retirement;
  }

  getPluginManifest(pluginId: string): PluginManifest | undefined {
    return this.plugins.get(pluginId)?.manifest;
  }

  getPluginInstanceId(pluginId: string): string | undefined {
    return this.plugins.get(pluginId)?.instanceId;
  }

  getPluginStatus(pluginId: string): PluginStatus | undefined {
    const entry = this.plugins.get(pluginId);
    return entry ? this.toStatus(entry) : undefined;
  }

  listPlugins(): PluginStatus[] {
    return Array.from(this.plugins.values(), (entry) => this.toStatus(entry));
  }

  listCapabilities(): CapabilityDeclaration[] {
    return this.capabilities.listAllCapabilities();
  }

  emitEvent(topic: string, payload?: unknown, owner?: string): void {
    if (topic === SECRETARY_REPLY_COMPLETED_EVENT) {
      // Completion bodies go through the desktop transport without reaching plugin subscribers.
      if (owner === SECRETARY_REPLY_OWNER && this.options.resolveCallerPrivileges?.(WRITTEN_PLUGIN_ID).includes("groups"))
        this.publishEvent?.(topic, payload, owner);
      return;
    }
    if (topic !== TERMINAL_TUI_EXITED_EVENT) this.publishEvent?.(topic, payload, owner);
    const listeners = this.eventListeners.get(topic);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(payload, owner);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  onEvent(topic: string, listener: (payload: unknown, owner?: string) => void): () => void {
    let listeners = this.eventListeners.get(topic);
    if (!listeners) {
      listeners = new Set();
      this.eventListeners.set(topic, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) {
        this.eventListeners.delete(topic);
      }
    };
  }

  private createHostBridge(entry: RegisteredPlugin): PluginHostBridge {
    const callerPluginId = entry.manifest.id;
    const communitySession = entry.session?.id;
    const callerPrivileges = this.options.resolveCallerPrivileges?.(callerPluginId, entry.manifest);
    const callerContext: RpcCallContext = {
      callerId: callerPluginId,
      callerKind: "plugin",
      ...(callerPrivileges?.length ? { callerPrivileges } : {}),
    };
    return {
      callCapability: async <T>(capability: string, method: string, params?: Record<string, unknown>, options?: { pluginId?: string }) => {
        // A worker may receive a forwarded call after its connection's disconnect event.
        if (capability === "hikoo.core" && method === "externalMcp.connectionAlive" && !options?.pluginId &&
            callerPluginId === WRITTEN_PLUGIN_ID && callerPrivileges?.includes("groups")) {
          const { callerId, connectionId } = params ?? {};
          return (typeof callerId === "string" && typeof connectionId === "string" &&
            this.options.isCliConnectionLive?.(callerId, connectionId) === true) as T;
        }
        entry.hostCalls++;
        this.clearIdle(entry);
        try { return await this.callCapability<T>(capability, method, params, options?.pluginId, callerContext); }
        finally {
          if (--entry.hostCalls === 0 && !entry.users) entry.draining?.();
          this.scheduleIdle(entry);
        }
      },
      listCapabilities: () => this.listCapabilities(),
      listCapabilityProviders: (capability) => this.capabilities.listProviders(capability),
      emitEvent: (topic, payload) => {
        this.scheduleIdle(entry);
        if (topic === MARKET_CATALOG_REFRESHED_EVENT) {
          if (callerPluginId === MARKET_PLUGIN_ID && callerPrivileges?.includes("market"))
            this.emitEvent(topic, payload, callerKey(callerContext));
        } else if (adapterEvent(topic) && entry.manifest.kind === "harness-adapter") {
          this.emitEvent(topic, { provider: callerPluginId, payload, ...(communitySession ? { communitySession } : {}) });
        }
        else if (topic === "harness.session.event" && callerPluginId === "vortex.chase") this.emitEvent(topic, payload, (payload as { ownerCallerId?: string })?.ownerCallerId);
        else if (topic.startsWith(callerPluginId + ".")) this.emitEvent(topic, payload, callerKey(callerContext));
      },
      onEvent: (topic, listener) => {
        if (adapterEvent(topic) || topic === SECRETARY_REPLY_COMPLETED_EVENT) return () => {};
        return this.onEvent(topic, (payload, owner) => {
          if (this.options.canObserveEvent && !this.options.canObserveEvent(topic, callerPluginId)) return;
          if (topic === TERMINAL_TUI_EXITED_EVENT && owner !== callerKey(callerContext)) return;
          if (topic === "harness.session.event" && (payload as { ownerCallerId?: string })?.ownerCallerId !== callerKey(callerContext)) return;
          listener(payload);
        });
      },
    };
  }

  private async activateEntry(
    entry: RegisteredPlugin,
    context: PluginContext,
  ): Promise<ActiveInstance> {
    if (entry.module) {
      const instance = await entry.module.activate(context);
      return { instance, exited: false, exitListeners: new Set() };
    }
    const spec = entry.manifest.entry;
    if (spec?.module && entry.baseDir) {
      let active: ActiveInstance | undefined;
      let exitedEarly = false;
      const instance = await spawnProcessPlugin({
        manifest: entry.manifest,
        baseDir: entry.baseDir,
        context,
        community: entry.community ? this.communityScope(entry, context) : undefined,
        downloadProxy: this.options.downloadProxy,
        onExit: () => {
          exitedEarly = true;
          if (active) {
            const wasCurrent = entry.active === active;
            if (wasCurrent) {
              this.clearIdle(entry);
              entry.active = undefined;
              entry.instance = undefined;
              entry.state = "error";
              entry.error = "Plugin process exited.";
            }
            this.notifyInstanceExit(active);
            if (wasCurrent) {
              this.emitEvent("throne.worker.exited", { pluginId: entry.manifest.id, version: entry.manifest.version,
                instanceId: entry.instanceId });
            }
          }
        },
      });
      active = { instance, exited: exitedEarly, exitListeners: new Set() };
      if (exitedEarly) {
        throw unavailable(`Plugin "${entry.manifest.id}" exited during activation.`, { pluginId: entry.manifest.id });
      }
      return active;
    }
    if (entry.manifest.kind === "ui") {
      return { instance: {}, exited: false, exitListeners: new Set() };
    }
    throw unavailable(
      `Plugin "${entry.manifest.id}" has no executable module entry.`,
      { pluginId: entry.manifest.id },
    );
  }

  private communityScope(entry: RegisteredPlugin, context: PluginContext): CommunityScope {
    const { session } = entry, channelFile = entry.community?.channelFile;
    return { read: [entry.baseDir!, ...(session?.materials ?? [])],
      write: [context.dataDir, context.cacheDir, ...(session?.workspace ? [session.workspace] : [])],
      channelFile, egressHosts: entry.community?.egressHosts ?? [],
      cli: session?.cli, cliSha256: session?.cliSha256, workspace: session?.workspace, alive: () => !entry.disabled };
  }

  private toStatus(entry: RegisteredPlugin): PluginStatus {
    const privileges = this.options.resolveCallerPrivileges
      ? [...this.options.resolveCallerPrivileges(entry.manifest.id)]
      : entry.manifest.privileges ? [...entry.manifest.privileges] : [];
    return {
      id: entry.manifest.id,
      name: entry.manifest.name,
      version: entry.manifest.version,
      kind: entry.manifest.kind,
      state: entry.state,
      capabilities: entry.manifest.capabilities ?? [],
      privileges,
      ...(entry.instance?.uiUrl ? { uiUrl: entry.instance.uiUrl } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }
}
