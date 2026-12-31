import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import {
  DETAIL_CODES, busy, callerKey,
  CHANNEL_PROVIDER_CAPABILITY,
  EVALUATION_CAPABILITY,
  MARKET_CAPABILITY,
  MARKET_CATALOG_REFRESHED_EVENT,
  MARKET_PLUGIN_ID,
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
  THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT,
  THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT,
  forbidden,
  failedPrecondition,
  invalidArgument,
  isVortexError,
  isMarketCaller,
  isMarketScopedMethod,
  isValidPluginId,
  CORE_QUOTA_CHANGED_EVENT,
  GATEWAY_AUTH_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  HOST_MCP_STALE_EVENT,
  HOST_PREFERENCES_CHANGED_EVENT,
  NOTIFICATIONS_CHANGED_EVENT,
  WORKSPACE_SERVICES_CHANGED_EVENT,
  MOBILE_WAKE_TOPIC,
  MOBILE_HOST_ID,
  REMOTE_ENV_TASKS_CHANGED_EVENT,
  REMOTE_EXECUTION_PHASE_EVENT,
  REMOTE_MUTUAL_PAIRED_EVENT,
  REMOTE_NODES_CHANGED_EVENT,
  REMOTE_TARGETS_CHANGED_EVENT,
  RUNTIME_ACTIVITY_CHANGED_EVENT,
  type HostMcpStaleStatus,
  type ExternalMcpStatusResult,
  type PluginManifest,
  type OfficialPluginHotUpdateEntry,
  type PluginHotUpdateBlockReason,
  type UnifiedQuotaSnapshot,
  TERMINAL_HOST_EVENTS,
  notSupported,
  unavailable,
  type ChannelStatusResponse,
  type DispatchBaselineManifest,
  type RemoteAsyncJobSummary, type RemoteEnvCommandResult, type RemoteLeaseForceReleaseResult,
  type RemoteExecutionPhase,
  type RemoteLaneMount,
  type RpcCallContext,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
  type TerminalStateEvent,
} from "@hikoo-core/ai-law-contracts";
import { checkId, directories, groupLaneBranch, inspectWorkspacePath, legacyPermissionIdentity, object, readCatalog, readExternalMcpEnabled, readSessionIndex,
  resolveEffectivePermissionMode, resolveMemberExecutionScope, string as nonEmptyString,
  workspaceTransferPath, type Group, type GroupMember, type WorkspaceAssetDirSpec, type WorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { bundledPluginsDirectory, communityPinSchema, configureWindowsJobHelper, ensureMacLoginShellPath, isExecutableFile,
  JsonRpcPeer, KeyedSerialQueue, LineTransport, mobileIdentityId, mobilePublicKey, parseWithSchema, readJsonFile, z,
  unpackedPath, writeJsonAtomic, type CommunityPin } from "@hikoo-core/ai-tide-core";
import { ChaseRuntime, createChasePlugin } from "@hikoo-core/ai-chase-runtime";
import { SessionHistory } from "./session-history.js";
import { SessionRecords, workspaceMember } from "./session-records.js";
import { isExternalMcpMethod, SECRETARY_REPLY_COMPLETED_EVENT, ThroneRuntime, WRITTEN_PLUGIN_ID } from "./runtime.js";
import { servicePaths } from "./local-security.js";
import { protocolMajor, takeDaemonLock, type ClientRole } from "./client.js";
import { adapterInstaller } from "./adapter-client.js";
import { isCoreMethod, isUiCoreMethod, type CoreAuthority } from "./core-policy.js";
import { OpenResources } from "./resources.js";
import { buildExternalMcpSnippets, externalMcpLauncherPath, refreshExternalMcpLauncher } from "./external-mcp-launcher.js";
import { SecretVault } from "./vault.js";
import { MemberKeys, type MemberBinding } from "./member-keys.js";
import { PluginInstaller, type PluginSwitchRequest, type ReleaseSignature } from "./installer.js";
import { ThinShellStaticServer } from "./thin-shell-static.js";
import { marketPluginInstallation, useCommunityStage } from "./market-plugins.js";
import { watchResources } from "./resource-watch.js";
import { HostMcpState } from "./host-mcp-state.js";
import { PtyManager, resolveTerminalPtyHelper } from "./pty-manager.js";
import type { TerminalPeer } from "./pty-session.js";
import { createSecretaryDelegate } from "./secretary-delegate.js";
import { usageDirectories } from "./usage-dirs.js";
import { defaultLogger, setProcessLogBatching, withRpcInternalLogging } from "./plugin-logger.js";
import { RemoteNodeGateway } from "./remote-node-gateway.js";
import { RemoteNodePool } from "./remote-node-pool.js";
import { RemoteMemberHost, remoteMemberCallerPrefix, remoteMemberEvent, remoteMemberOwner } from "./remote-member-host.js";
import { assertWorkspaceTransferPaths, ownedRemoteDirectory, RemoteWorkspaceSync, remoteRepoRelativePath } from "./remote-workspace-sync.js";
import { RemoteAssetStore } from "./remote-assets.js";
import { RuntimeActivityMonitor } from "./runtime-activity.js";
import { deviceLeaseInput, RemoteDeviceLeaseTable } from "./remote-device-leases.js";
import { collectRemoteArtifact, RemoteEnvHost } from "./remote-env-host.js";
import { assetSource, assetSubscribers, checkAssetManifest, checkOutputManifest, relayAsset, RemoteAssetBridge,
  type AssetManifest, type AssetSource } from "./remote-asset-bridge.js";
import { holdRemotePreparation } from "./turn-rpc.js";
import { WakeInhibitor } from "./wake-inhibitor.js";

const DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS = 8_000;
const CLI_DISCONNECTED_EVENT = "throne.cli.disconnected";
const MAX_SOCKET_BACKLOG_BYTES = 4 * 1024 * 1024;
const DROPPABLE_HARNESS_EVENT_TYPES = new Set(["text-delta", "reasoning-delta"]);
const isPlatformAccountEvent = (topic: string) =>
  topic === PLATFORM_ACCOUNT_CHANGED_EVENT || topic === PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT;
const isOfficialEvent = (topic: string) =>
  topic === CORE_QUOTA_CHANGED_EVENT || topic === NOTIFICATIONS_CHANGED_EVENT || topic === WORKSPACE_SERVICES_CHANGED_EVENT ||
  topic === REMOTE_NODES_CHANGED_EVENT || topic === REMOTE_ENV_TASKS_CHANGED_EVENT || topic === REMOTE_TARGETS_CHANGED_EVENT ||
  topic === REMOTE_EXECUTION_PHASE_EVENT || topic === remoteMemberEvent;

function isDroppableStreamEvent(topic: string, payload: unknown): boolean {
  if (topic === "terminal.data") return (payload as TerminalDataEvent | undefined)?.resync !== true;
  if (topic !== "harness.session.event") return false;
  const eventType = (payload as { event?: { type?: unknown } } | null)?.event?.type;
  return typeof eventType === "string" && DROPPABLE_HARNESS_EVENT_TYPES.has(eventType);
}

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
}

async function removeIfOwnedJson(file: string, matches: (data: Record<string, unknown>) => boolean) {
  try {
    const st = await lstat(file, { bigint: true });
    if (!st.isFile()) return;
    const data = await readJsonFile<Record<string, unknown>>(file);
    if (!data || typeof data !== "object" || Array.isArray(data) || !matches(data)) return;
    const current = await lstat(file, { bigint: true });
    if (current.dev === st.dev && current.ino === st.ino) await rm(file, { force: true });
  } catch (error) {
    if (!(error instanceof SyntaxError)) ignoreMissing(error as NodeJS.ErrnoException);
  }
}

async function resolveShellUiDir(override?: string): Promise<string | undefined> {
  const configured = override ?? process.env.HIKOO_SHELL_UI_DIR;
  if (configured) return configured;
  for (const candidate of ["../../ai-sky-shell/desktop/ui", "../../../../desktop/ui"]) {
    const dir = fileURLToPath(new URL(candidate, import.meta.url)).replace(
      /([\\/])app\.asar\.unpacked(?=[\\/]desktop[\\/]ui$)/, "$1app.asar",
    );
    if ((await stat(join(dir, "index.html")).catch(() => undefined))?.isFile()) return dir;
  }
}

export function attachDaemonShutdown(daemon: { stop(): Promise<void> }, {
  signals = process,
  timeoutMs = DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS,
  logger = defaultLogger("daemon"),
  exit = code => process.exit(code),
}: {
  signals?: Pick<NodeJS.EventEmitter, "on">;
  timeoutMs?: number;
  logger?: Pick<ReturnType<typeof defaultLogger>, "warn" | "error">;
  exit?: (code: number) => void;
} = {}) {
  let finished = false;
  let timer: NodeJS.Timeout | undefined;

  function onStopping() {
    if (timer || finished) return;
    setProcessLogBatching(false);
    // Keep the process alive if shutdown is waiting on a promise with no active handles.
    timer = setTimeout(() => {
      logger.warn("Daemon shutdown timed out.", { timeoutMs });
      finish();
    }, timeoutMs);
  }

  function onSignal() {
    onStopping();
    void daemon.stop().catch(error => logger.error("Could not stop the daemon.", { error }));
  }

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    setProcessLogBatching(false);
    exit(0);
  }

  signals.on("SIGTERM", onSignal);
  signals.on("SIGINT", onSignal);
  return { onStopping, finish };
}

export async function resolveDaemonVersion(entryUrl: string | URL, env = process.env): Promise<string | undefined> {
  if (/[\\/](?:app\.asar(?:\.unpacked)?|node_modules[\\/]@hikoo-core[\\/]ai-throne-runtime[\\/]dist)[\\/]/.test(fileURLToPath(entryUrl))) {
    // The daemon entry may be unpacked, while the desktop manifest stays in the ASAR archive.
    const manifest = fileURLToPath(new URL("../../../../desktop/package.json", entryUrl))
      .replace(/([\\/])app\.asar\.unpacked(?=[\\/]desktop[\\/]package\.json$)/, "$1app.asar");
    const desktop = await readJsonFile<{ version?: unknown } | null>(manifest);
    if (desktop !== undefined) {
      const version = desktop?.version;
      return typeof version === "string" ? semver.valid(version.trim()) ?? undefined : undefined;
    }
  }
  return semver.valid(env.HIKOO_APP_VERSION?.trim()) ?? undefined;
}

export async function startThroneDaemon(
  options: { home?: string; officialKey?: string; adapterPackages?: string[];
    version?: string;
    thinShellPort?: number; allowLoopbackPluginHotUpdate?: boolean;
    revocationAuthority?: string; marketOrigin?: string; openMarketBrowser?: (url: string) => Promise<void>;
    shellUiDir?: string;
    idleTimeoutMs?: number; adapterIdleTimeoutMs?: number; onStopping?: () => void } = {},
) {
  const rpcLogger = defaultLogger("daemon");
  const rawVersion = Object.hasOwn(options, "version") ? options.version : process.env.HIKOO_APP_VERSION;
  const version = semver.valid(rawVersion?.trim()) ?? undefined;
  const smokeUpdates = process.env.HIKOO_ENABLE_SMOKE_UPDATES === "1" && !!process.env.HIKOO_SMOKE_READY_FILE;
  const thinShellPort = options.thinShellPort ?? (process.env.HIKOO_THIN_SHELL_PORT
    ? Number(process.env.HIKOO_THIN_SHELL_PORT) : process.env.HIKOO_ENABLE_THIN_SHELL === "1" ? 0 : undefined);
  if (thinShellPort !== undefined && (!Number.isInteger(thinShellPort) || thinShellPort < 0 || thinShellPort > 65_535))
    throw invalidArgument("Invalid thin-shell server port.");
  const paths = await servicePaths(options.home);
  const lock = await takeDaemonLock(paths);
  if (!lock) return;
  if (process.platform === "win32") {
    const helper = resolveTerminalPtyHelper();
    if (await isExecutableFile(helper)) configureWindowsJobHelper(helper);
  }
  // Preserve the same short home alias or temporary base that servicePaths used for the Unix socket.
  const homeSocket = process.platform !== "win32" && basename(paths.endpoint) === "throne.sock";
  const launcherHome = homeSocket ? dirname(dirname(paths.endpoint)) : paths.home;
  const socketTempDir = process.platform !== "win32" && !homeSocket ? dirname(dirname(paths.endpoint)) : undefined;
  const refreshExternalMcp = async () => {
    try {
      await refreshExternalMcpLauncher(launcherHome, { socketTempDir });
      return true;
    } catch (error) {
      rpcLogger.warn("Could not refresh the external MCP launcher.", { error });
      return false;
    }
  };
  const handlers = new Set<(topic: string, payload: unknown, owner?: string, terminalPeer?: TerminalPeer) => void>();
  const emit = (topic: string, payload: unknown, owner?: string, terminalPeer?: TerminalPeer) => {
    for (const fn of handlers) fn(topic, payload, owner, terminalPeer);
  };
  let adaptersReady: Promise<unknown> = Promise.resolve();
  let installerRef: PluginInstaller | undefined;
  let authorityRef: CoreAuthority | undefined;
  let refreshRegisteredHostMcp: (() => void) | undefined;
  let resources: OpenResources | undefined;
  let remote: RemoteNodeGateway | undefined;
  let remotePool: RemoteNodePool | undefined;
  let remoteMembers: RemoteMemberHost | undefined;
  let remoteEnv: RemoteEnvHost | undefined;
  const remoteWake = new WakeInhibitor();
  const deviceLeases = new RemoteDeviceLeaseTable(() => emit(REMOTE_TARGETS_CHANGED_EVENT, {}));
  let offRemoteMembers: (() => void) | undefined;
  let activity: RuntimeActivityMonitor | undefined;
  let offActivity: (() => void) | undefined;
  const downloadProxy = async (target: URL) => resources?.downloadProxy(target);
  const cliConnections = new Map<string, { callerId: string; socket: Socket }>();
  const runtime: ThroneRuntime = new ThroneRuntime({
    rootDir: paths.home,
    downloadProxy,
    isCliConnectionLive: (callerId, connectionId) => {
      const peer = cliConnections.get(connectionId);
      return peer?.callerId === callerId && !peer.socket.destroyed;
    },
    idleTimeoutMs: options.idleTimeoutMs,
    adapterIdleTimeoutMs: options.adapterIdleTimeoutMs,
    canReclaim: async (manifest, instance) => {
      if (manifest.kind === "harness-adapter") {
        const targetId = manifest.adapterInfo?.targetId ?? [...providers].find(([, id]) => id === manifest.id)?.[0];
        const supportsHandover = manifest.capabilities?.some(c => c.methods?.includes("adapter.gateway.handoverActive")) ||
          manifest.adapterInfo?.capabilities.externalKeyConfig === "qoder-pty-wizard";
        if (supportsHandover && installerRef?.isOfficial(manifest.id)) {
          const active = await Promise.resolve(instance.methods?.["adapter.gateway.handoverActive"]?.({},
            { callerKind: "host", callerId: "host" })).catch(() => false);
          if (active === true) {
            // Reschedule after the current reclamation check clears its timer.
            setTimeout(() => runtime.touchIdle(manifest.id), 0).unref();
            return false;
          }
        }
        return !targetId || !hostMcp?.isPinned(targetId);
      }
      if (!manifest.capabilities?.some(({ name }) => name === CHANNEL_PROVIDER_CAPABILITY)) return true;
      const status = await instance.methods?.["channel.status"]?.({}, { callerKind: "host", callerId: "host" }) as ChannelStatusResponse | undefined;
      return status?.accounts?.every(account => account.enabled !== true && (!account.state || account.state === "stopped")) ?? false;
    },
    publishEvent: (topic, payload, owner) => {
      if (topic === MOBILE_WAKE_TOPIC) return;
      if (topic === MARKET_CATALOG_REFRESHED_EVENT) {
        if (owner === callerKey({ callerKind: "plugin", callerId: MARKET_PLUGIN_ID }) &&
            authorityRef?.hasPrivilege(MARKET_PLUGIN_ID, "market")) emit(topic, payload);
        return;
      }
      if (owner || topic === HARNESS_ACCOUNTS_CHANGED_EVENT || topic === GATEWAY_AUTH_CHANGED_EVENT ||
          isOfficialEvent(topic) || topic === HOST_MCP_STALE_EVENT || topic === "throne.registry.changed" ||
          topic === "throne.community.revoked")
        emit(topic, payload, owner);
    },
    canObserveEvent: (topic, pluginId) => {
      if (topic === MOBILE_WAKE_TOPIC) return false;
      if (topic === PLATFORM_ACCOUNT_CHANGED_EVENT) {
        return Boolean(authorityRef?.hasPrivilege(pluginId, "market") || authorityRef?.hasPrivilege(pluginId, "evaluation"));
      }
      if (topic === PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT) {
        return Boolean(authorityRef?.hasPrivilege(pluginId, "market"));
      }
      return (topic !== CLI_DISCONNECTED_EVENT && !isOfficialEvent(topic)) || Boolean(authorityRef?.isOfficial(pluginId));
    },
    resolveCallerPrivileges: (pluginId, manifest = runtime.getPluginManifest(pluginId)) =>
      installerRef?.isOfficial(pluginId) ? (manifest?.privileges ?? []) : [],
    beforeStart: async (manifest) => {
      if (manifest.activation === "eager" && manifest.kind !== "harness-adapter" && installerRef?.isOfficial(manifest.id)) {
        await adaptersReady;
      }
    },
  });
  const openDataChanged = (payload: { kind: string; id?: string }) => {
    runtime.emitEvent("opendata.changed", payload);
    emit("opendata.changed", payload);
    if (payload.kind === "harness" && chase.adapters.list().some(a => a.syncHostMcp)) refreshRegisteredHostMcp?.();
  };
  const providers = new Map<string, string>();
  const chase = new ChaseRuntime({
    refreshDiscoveryPath: ensureMacLoginShellPath,
    onTurnUsage: capture => resources?.turnUsage.record(capture),
    async usageExtraDirs(adapter) {
      const targetId = adapter.targetId;
      const provider = providers.get(targetId);
      if (!provider || !await installerRef?.isVerifiedOfficialAdapter(provider)) return;
      const catalog = await readCatalog(paths.home, ["identity", "workspace"]);
      const dirs = await usageDirectories(paths.home, paths.privateRoot, targetId, catalog.resources);
      if (providers.get(targetId) === provider && chase.adapters.get(targetId) === adapter) return dirs;
    },
  });
  const connections = new Set<Socket>();
  const shellPeers = new Map<Socket, { peer: JsonRpcPeer; standalone: boolean }>();
  const hasMainShell = () => remote?.hasSubscribedPeers() === true ||
    [...shellPeers.values()].some(({ peer, standalone }) => !standalone && !peer.isClosed);
  const pty = new PtyManager();
  pty.onOpened((event, owner) => emit("terminal.opened", event, owner));
  pty.onData((event, owner, terminalPeer) => {
    if (terminalPeer || pty.isAttached(event.terminalId)) emit("terminal.data", event, owner, terminalPeer);
  });
  pty.onExit((event, owner) => emit("terminal.exit", event, owner));
  pty.onState((event, owner) => emit("terminal.state", event, owner));
  const pluginCalls = new Map<string, Set<Promise<unknown>>>();
  let restartScheduled = false;
  const trackPluginCall = <T>(pluginId: string, promise: Promise<T>): Promise<T> => {
    let set = pluginCalls.get(pluginId);
    if (!set) pluginCalls.set(pluginId, (set = new Set()));
    set.add(promise);
    const cleanup = () => {
      set.delete(promise);
      if (!set.size) pluginCalls.delete(pluginId);
    };
    promise.then(cleanup, cleanup);
    return promise;
  };
  const service = createServer();
  let unwatch: (() => void) | undefined;
  let memberKeys: MemberKeys | undefined;
  let hostMcp: HostMcpState | undefined;
  let thinShell: ThinShellStaticServer | undefined;
  let acknowledgeStop!: () => void;
  const closed = new Promise<void>((done) => {
    acknowledgeStop = done;
  });
  const token = randomBytes(32).toString("hex"), hostToken = randomBytes(32).toString("hex");
  let boundSocket: { dev: bigint; ino: bigint } | undefined;
  const cleanupOwnedArtifacts = async () => {
    if (boundSocket) {
      const current = await lstat(paths.endpoint, { bigint: true }).catch(ignoreMissing);
      if (current && current.isSocket() && current.dev === boundSocket.dev && current.ino === boundSocket.ino)
        await rm(paths.endpoint, { force: true });
    }
    await removeIfOwnedJson(paths.discovery, data => data.token === token && data.pid === process.pid);
    await removeIfOwnedJson(paths.hostToken, data => data.token === hostToken);
  };
  let stopping: Promise<void> | undefined;
  const stop = (cleanShutdown = true) =>
    (stopping ??= (async () => {
      options.onStopping?.();
      const finishHotUpdates = installerRef?.prepareHotUpdateShutdown();
      offActivity?.();
      offRemoteMembers?.();
      await remoteEnv?.close();
      remoteMembers?.close();
      remoteWake.close();
      remotePool?.close();
      await remote?.stop().catch(error => rpcLogger.warn("Could not stop the remote gateway.", { error }));
      resources?.setQuotaAutoRefresh(false);
      unwatch?.();
      hostMcp?.dispose();
      for (const s of connections) s.end();
      await new Promise<void>((resolve) => setImmediate(resolve));
      for (const s of connections) s.destroy();
      if (service.listening) await new Promise<void>((done) => service.close(() => done()));
      let clean = false;
      try {
        try {
          try {
            await thinShell?.close();
            try { await cleanupOwnedArtifacts(); }
            finally { await chase.shutdown(); }
          } finally { await resources?.dispose(); }
        } finally { await memberKeys?.close(); }
        clean = cleanShutdown;
      } catch (error) {
        rpcLogger.error("Could not stop the daemon.", { error });
        throw error;
      } finally {
        try {
          await runtime.stopAll();
          await finishHotUpdates?.(clean);
        }
        finally { await lock.close(); acknowledgeStop(); }
      }
    })());
  try {
    const vault = await SecretVault.open(paths.privateRoot);
    const entryPath = fileURLToPath(import.meta.url);
    const bundled = bundledPluginsDirectory(entryPath);
    let official = options.officialKey ?? (smokeUpdates ? process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM?.trim() : undefined);
    if (!official) {
      const resources = /^(.*?)[\\/]app\.asar(?:\.unpacked)?[\\/]/.exec(entryPath)?.[1];
      const keys = [
        ...(resources ? [join(resources, "official-key.pem")] : []),
        unpackedPath(fileURLToPath(new URL("../official-key.pem", import.meta.url))),
      ];
      for (const key of keys) {
        try {
          official = await readFile(key, "utf8");
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    const revocationAuthority = options.revocationAuthority ?? await readFile(new URL("../revocations-key.pem", import.meta.url), "utf8")
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return undefined; });
    const prepareAdapter = adapterInstaller(runtime, chase, providers, {
      cacheFile: join(paths.privateRoot, "adapter-info-cache.json"),
      activeSha256: id => installerRef?.activeSha256(id),
    });
    const installer = new PluginInstaller(runtime, paths.privateRoot, official, prepareAdapter, downloadProxy,
      id => {
        for (const [target, provider] of providers) {
          if (provider !== id) continue;
          providers.delete(target);
          chase.adapters.unregister(target);
        }
        void hostMcp?.refresh().catch(error => console.error("[throne:daemon] Could not refresh host MCP:", error));
      },
      vault, revocationAuthority, {
        allowLoopbackHttp: options.allowLoopbackPluginHotUpdate ?? smokeUpdates,
        packagedMac: process.platform === "darwin" && /[\\/]app\.asar(?:\.unpacked)?[\\/]/.test(entryPath),
        checkActivity(id) {
          const targets = new Set([...providers].filter(([, provider]) => provider === id).map(([target]) => target));
          const activity = chase.getPluginSwitchActivity(id, targets);
          const reasons: PluginHotUpdateBlockReason[] = [];
          if (activity.activeTurn) reasons.push("active-turn");
          if (activity.openingSession) reasons.push("opening-session");
          if (activity.boundSession && (id === WRITTEN_PLUGIN_ID || id.startsWith("vortex.adapter."))) reasons.push("active-session");
          if (pluginCalls.get(id)?.size) reasons.push("in-flight-rpc");
          if (pty.list().some(terminal => terminal.status === "running" &&
            (terminal.meta?.workbench || terminal.activity !== "idle"))) reasons.push("active-terminal");
          return reasons;
        },
      });
    installerRef = installer;
    runtime.registerModule(marketPluginInstallation(paths.home, installer, (c) =>
      Boolean(c && c.callerKind === "plugin" && authorityRef?.hasPrivilege(c.callerId, "market"))));
    const pluginHost = {
      inventory: ({ locale }: Record<string, unknown> = {}) => installer.inventory(typeof locale === "string" ? locale : undefined),
      list: () => runtime.listPlugins(),
      installBundled: (p: Record<string, unknown>) => installer.installBundled(nonEmptyString(p.id, "id"), false),
      setEnabled: (p: Record<string, unknown>) => {
        if (typeof p.enabled !== "boolean") throw invalidArgument("Expected an enabled boolean.");
        return installer.setEnabled(nonEmptyString(p.id, "id"), p.enabled);
      },
      uninstall: (p: Record<string, unknown>) => installer.uninstall(nonEmptyString(p.id, "id")),
      rollback: (p: Record<string, unknown>) =>
        installer.rollback(nonEmptyString(p.id, "id"), nonEmptyString(p.version, "version"), nonEmptyString(p.target, "target")),
    };
    memberKeys = new MemberKeys(paths.home, paths.privateRoot);
    const authority: CoreAuthority = {
      isOfficial: (pluginId) => installer.isOfficial(pluginId),
      hasPrivilege: (pluginId, privilege) =>
        installer.isOfficial(pluginId) && Boolean(runtime.getPluginManifest(pluginId)?.privileges?.includes(privilege)),
    };
    authorityRef = authority;
    const officialCaller = (c: RpcCallContext) =>
      c.callerKind === "host" || (c.callerKind === "plugin" && authority.isOfficial(c.callerId));
    const isGroups = (pluginId: string) => authority.hasPrivilege(pluginId, "groups");
    const isMarket = (pluginId: string) => authority.hasPrivilege(pluginId, "market");
    const isEvaluation = (pluginId: string) => authority.hasPrivilege(pluginId, "evaluation");
    const resolveMarketProviderId = (): string | undefined => {
      const candidates = runtime.capabilities
        .listProviders(MARKET_CAPABILITY)
        .filter((p) => isMarket(p.pluginId));
      return candidates[0]?.pluginId;
    };
    const resolveEvaluationProviderId = (): string | undefined => {
      const candidates = runtime.capabilities
        .listProviders(EVALUATION_CAPABILITY)
        .filter((p) => isEvaluation(p.pluginId));
      return candidates[0]?.pluginId;
    };
    const marketEventOwner = () => {
      const id = resolveMarketProviderId();
      return id ? callerKey({ callerKind: "plugin", callerId: id }) : undefined;
    };
    const emitPlatformAccountChanged = (payload: unknown) => {
      const owners = new Set<string>();
      const marketId = resolveMarketProviderId();
      if (marketId) owners.add(callerKey({ callerKind: "plugin", callerId: marketId }));
      const evalId = resolveEvaluationProviderId();
      if (evalId) owners.add(callerKey({ callerKind: "plugin", callerId: evalId }));
      if (owners.size === 0) {
        runtime.emitEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, payload, undefined);
      } else {
        for (const owner of owners) runtime.emitEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, payload, owner);
      }
    };
    const hostMcpState = hostMcp = new HostMcpState(runtime, () => chase.adapters.list(), isGroups, async () => {
      const { resources: harnesses } = await readCatalog(paths.home, ["harness"]);
      return new Set(harnesses.flatMap(h => h.kind === "harness" ? [h.targetId] : []));
    }, () => openResources.desktopRestartTargets(), targets => {
      for (const target of targets) {
        const provider = providers.get(target);
        if (provider) runtime.touchIdle(provider);
      }
    });
    const usageRecords = new SessionRecords(paths.home, paths.privateRoot);
    const secretaryDelegate = createSecretaryDelegate({
      home: paths.home, runtime, authority, plugins: pluginHost, trackPluginCall,
      emit: (topic, preferences) => {
        resources?.setQuotaAutoRefresh(preferences.quotaAutoRefresh !== false);
        emit(topic, preferences);
      },
      shellPeers: () => [...shellPeers.values()].reverse().map(({ peer }) => peer).filter(peer => !peer.isClosed),
    });
    const openResources: OpenResources = resources = new OpenResources(
      paths.home,
      vault,
      async (target) => {
        await adaptersReady;
        const provider = providers.get(target);
        if (!provider) throw invalidArgument("No registered adapter for " + target);
        return provider;
      },
      paths.privateRoot,
      {
        authority,
        memberKeys,
        daemonEndpoint: paths.endpoint,
        chase,
        workspaceDesktop: { shellPeers: () => [...shellPeers.values()].reverse().map(({ peer }) => peer).filter(peer => !peer.isClosed) },
        terminals: { pty, chase, shellOnline: hasMainShell,
          publish: (topic, payload, owner) => runtime.emitEvent(topic, payload, owner) },
        delegateSecretary: secretaryDelegate,
        adaptersReady: () => adaptersReady,
        nativeUsage: {
          async targets() {
            await adaptersReady;
            return chase.adapters.list().filter(adapter => adapter.readUsage).map(adapter => adapter.targetId);
          },
          async read(targetId, options) {
            const results = await chase.readUsage(options, targetId);
            return results[0];
          },
          scopeUsage: results => usageRecords.scopeUsage(results),
        },
        adapterFor: (target) => chase.adapters.require(target),
        isVerifiedOfficialAdapter: async (target, provider, adapter) => {
          const current = () => providers.get(target) === provider && chase.adapters.get(target) === adapter;
          return current() && await installer.isVerifiedOfficialAdapter(provider) && current();
        },
        quota: { emit: (payload) => runtime.emitEvent(CORE_QUOTA_CHANGED_EVENT, payload) },
        gatewayAuth: {
          adapterFor: async (target) => { await adaptersReady; return chase.adapters.get(target); },
          emit: (payload) => runtime.emitEvent(GATEWAY_AUTH_CHANGED_EVENT, payload),
        },
        harnessAccounts: {
          adapterFor: async (target) => { await adaptersReady; return chase.adapters.get(target); },
          emit: (payload) => runtime.emitEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, payload),
        },
        platformAccount: {
          ...(options.marketOrigin ? { origin: options.marketOrigin } : {}),
          ...(options.openMarketBrowser ? { openBrowser: options.openMarketBrowser } : {}),
          allowedMarket: (c) => c.callerKind === "host" ||
            (c.callerKind === "plugin" && isMarket(c.callerId)),
          allowedEvaluation: (c) => c.callerKind === "host" ||
            (c.callerKind === "plugin" && isEvaluation(c.callerId)),
          emit: emitPlatformAccountChanged,
          emitContributionAuth: (payload) => runtime.emitEvent(PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT, payload, marketEventOwner()),
        },
        hostMcpStatus: () => hostMcpState.status(),
        refreshHostMcp: () => hostMcpState.refresh(),
        notificationsChanged: snapshot => runtime.emitEvent(NOTIFICATIONS_CHANGED_EVENT, snapshot),
        runtimeDir: paths.runtime,
        workspaceServicesChanged: payload => runtime.emitEvent(WORKSPACE_SERVICES_CHANGED_EVENT, payload),
        workspaceActivityChanged: () => { activity?.status(); },
        listBuiltinMcp: () => hostMcpState.listBuiltin(),
        openDataChanged,
        gatewayProvider: () => {
          const gwProviders = runtime.capabilities
            .listProviders("gateway")
            .filter((p) => authority.hasPrivilege(p.pluginId, "gateway"));
          if (gwProviders.length !== 1) {
            throw failedPrecondition("An official model gateway plugin is required.", {
              code: DETAIL_CODES.GATEWAY_PROVIDER_UNAVAILABLE,
            });
          }
          return gwProviders[0].pluginId;
        },
        toolingProvider: () => {
          const providers = runtime.capabilities.listProviders("tooling")
            .filter(({ pluginId }) => authority.hasPrivilege(pluginId, "tooling"));
          if (providers.length !== 1) return undefined;
          const [{ pluginId, capability: { methods } }] = providers;
          return methods?.includes("core.tool.get") && methods.includes("core.tool.save") ? pluginId : undefined;
        },
        leasePlugin: (pluginId) => runtime.lease(pluginId),
        memberOwner: (c) => {
          if (c.callerKind === "plugin") return c.callerId;
          if (c.callerId.startsWith(remoteMemberCallerPrefix)) return remoteMemberOwner;
          const owners = runtime.capabilities.listProviders("groups").filter((p) => isGroups(p.pluginId));
          if (owners.length !== 1) throw failedPrecondition("An official project-group provider is required for host MCP.");
          return owners[0].pluginId;
        },
        requestRestart: (c) => {
          if (!hasMainShell()) {
            throw notSupported("No desktop shell is connected to restart Hikoo.");
          }
          if (!restartScheduled) {
            restartScheduled = true;
            const pending = c.callerKind === "plugin" ? [...(pluginCalls.get(c.callerId) ?? [])] : [];
            const settled = pending.length
              ? Promise.race([
                  Promise.allSettled(pending),
                  new Promise<void>((resolve) => setTimeout(resolve, 2000).unref()),
                ])
              : Promise.resolve();
            void settled.then(() => {
              setImmediate(() => {
                restartScheduled = false;
                if (!stopping && hasMainShell()) emit("daemon.restarting", {});
              });
            });
          }
          return { restarting: true as const };
        },
      },
    );
    await openResources.migrateLegacyUserTags().catch(error =>
      console.error("[throne:daemon] Failed to migrate legacy user tags:", error));
    await openResources.recover();
    const notifications = openResources.notifications;
    const notify = (operation: Promise<unknown>) => {
      void operation.catch(error => console.error("[throne:daemon] Could not update notifications:", error));
    };
    const pluginNotice = (code: string, title: string, id: string) => notify(notifications.system(code, id, title, id, [
      { kind: "navigate", label: "插件与市场 → 已安装", payload: { pageId: "market", tab: "installed", itemId: id } },
    ]));
    const adapterLoadFailed = (id: string) => pluginNotice("ADAPTER_LOAD_FAILED", "Adapter could not load", id);
    const adapterLoadResolved = (id: string) => notify(notifications.resolve("system:ADAPTER_LOAD_FAILED:" + id));
    runtime.onEvent(HOST_MCP_STALE_EVENT, raw => {
      const { items } = raw as { items: HostMcpStaleStatus[] };
      notify(notifications.hostMcp(items));
    });
    const gateway = "hikoo.gate-of-ai";
    runtime.onEvent(gateway + ".quota.changed", (raw, owner) => {
      if (!authority.isOfficial(gateway) || owner !== callerKey({ callerKind: "plugin", callerId: gateway })) return;
      const { snapshot, gatewayId } = (raw ?? {}) as { snapshot?: UnifiedQuotaSnapshot; gatewayId?: string };
      if (snapshot?.scope === "gateway" && snapshot.scopeId === gatewayId)
        notify(notifications.quota(snapshot));
    });
    runtime.onEvent("throne.community.revoked", raw => {
      const { pluginId } = raw as { pluginId: string };
      pluginNotice("PLUGIN_REVOKED", "Plugin revoked", pluginId);
    });
    const sessionHistory = new SessionHistory(paths.home, paths.privateRoot, vault, chase,
      (caller, privilege) => caller.callerKind === "plugin" && authority.hasPrivilege(caller.callerId, privilege),
      (harness) => openResources.confirmHistoryHarness(harness), openResources.harnessAccounts);
    function shellCaller(p: Record<string, unknown>, connectionId: string): RpcCallContext {
      const c = p.window as (RpcCallContext & { webContentsId?: number }) | undefined;
      const terminalPeer = { connectionId, webContentsId: Number.isSafeInteger(c?.webContentsId) ? c!.webContentsId : undefined };
      const targetId = typeof p.id === "string" ? p.id : undefined;
      const scoped = Boolean(c && targetId && isMarket(targetId) && isMarketScopedMethod(p.method) && isMarketCaller(c));
      if (c?.marketCaller && !scoped) throw forbidden("Invalid Marketplace delegation.");
      if (!c || (c.callerKind === "host" && c.callerId === "host"))
        return { callerId: "host", callerKind: "host", windowKind: c?.windowKind === "standalone" ? "standalone" : "host",
          terminalPeer,
          ...(scoped ? { marketCaller: c?.marketCaller } : {}) };
      const manifest = isValidPluginId(c.callerId) ? runtime.getPluginManifest(c.callerId) : undefined;
      if (c.callerKind !== "ui" || !manifest?.ui ||
          (c.callerId !== p.id && !scoped && !(p.id === "vortex.core" && isUiCoreMethod(p.method))))
        throw forbidden("Invalid delegated window.");
      if (c.expectedPluginVersion !== manifest.version)
        throw failedPrecondition("Window plugin version changed.");
      return {
        callerKind: "ui",
        callerId: c.callerId,
        windowKind: c.windowKind === "standalone" || c.windowKind === "embedded" ? c.windowKind : undefined,
        expectedPluginVersion: c.callerId === p.id ? c.expectedPluginVersion : undefined,
        terminalPeer,
        ...(scoped ? { marketCaller: c.marketCaller } : {}),
      };
    }
    type WindowCaller = (params: Record<string, unknown>) => RpcCallContext;
    type CallSignal = (id: string | undefined, method: string) => AbortSignal | undefined;
    const callPlugin = async (p: Record<string, unknown>, caller: WindowCaller, signal?: CallSignal) => {
      const id = nonEmptyString(p.id, "id"), method = nonEmptyString(p.method, "method");
      const params = p.params === undefined ? {} : object(p.params, "params");
      if (id === "vortex.chase") await adaptersReady;
      return trackPluginCall(id, runtime.call(id, method, params, caller(p), signal?.(id, method)));
    };
    const callCapability = async (p: Record<string, unknown>, caller: WindowCaller, signal?: CallSignal) => {
      const cap = nonEmptyString(p.capability, "capability"), method = nonEmptyString(p.method, "method");
      const params = p.params === undefined ? {} : object(p.params, "params");
      const preferred = p.id === undefined ? undefined : nonEmptyString(p.id, "id");
      if (cap === "harness.runtime") await adaptersReady;
      let resolved: string | undefined;
      try { resolved = runtime.resolveCapabilityProvider(cap, preferred); } catch {}
      const call = runtime.callCapability(cap, method, params, preferred,
        caller(resolved ? { ...p, id: resolved } : p), signal?.(resolved, method));
      return resolved ? trackPluginCall(resolved, call) : call;
    };
    const versionLabel = version ?? "0";
    const appUi = await resolveShellUiDir(options.shellUiDir);
    const remoteAssets = new RemoteAssetStore({
      app: appUi ? { baseDir: appUi, entry: "index.html", version: versionLabel } : undefined,
      avatarsDir: join(paths.home, "avatars"),
      plugin: id => {
        const descriptor = runtime.getPluginDescriptor(id);
        if (descriptor?.manifest.ui) return { baseDir: descriptor.baseDir,
          entry: descriptor.manifest.ui.entry, version: descriptor.manifest.version };
      },
    });
    const remotePlugins = {
      "throne.plugins.inventory": pluginHost.inventory,
      "throne.plugins.setEnabled": pluginHost.setEnabled,
      "throne.plugins.rollback": pluginHost.rollback,
      "throne.plugins.uninstall": pluginHost.uninstall,
      "throne.plugins.installBundled": pluginHost.installBundled,
    };
    async function remoteInvoke(method: string, p: Record<string, unknown>, connectionId: string, deviceId: string) {
      const caller = (params: Record<string, unknown>) => shellCaller(params, connectionId);
      if (method.startsWith("remote.asset.")) {
        if (!remoteMembers || !remoteEnv) throw unavailable("Remote workspace storage is starting.", { code: "REMOTE_WORKSPACE_RECOVERING" });
        remoteEnv.assertReady();
        if (!remote?.isDuplex(connectionId)) throw forbidden("Asset transfer requires a paired duplex node.");
        await remote.assertStorageReady();
        const hostId = await localHostId();
        if (!remote.isDuplex(connectionId)) throw forbidden("The node connection has ended.");
        const op = method.slice("remote.asset.".length);
        if (op === "manifest" || op === "readChunk" || op.startsWith("output.")) {
          const { sourceScope } = parseWithSchema(assetSource, p);
          if (sourceScope.kind === "remote-job" && sourceScope.hostId === hostId)
            return remoteEnv.jobAssets(deviceId, op.replace(/^output\./, ""), p, op.startsWith("output."));
        }
        return remoteMembers.assetOperation(deviceId, op, p, hostId);
      }
      if (method.startsWith("remote.env.") && method !== "remote.env.listActive" && method !== "remote.env.interrupt") {
        if (!remoteEnv) throw unavailable("Remote workspace storage is starting.", { code: "REMOTE_WORKSPACE_RECOVERING" });
        remoteEnv.assertReady();
        if (!remote?.isDuplex(connectionId)) throw forbidden("Environment borrowing requires a paired duplex node.");
        await remote.assertStorageReady();
        if (!remote.isDuplex(connectionId)) throw forbidden("The node connection has ended.");
        return remoteEnv.invoke(deviceId, connectionId, method.slice("remote.env.".length), p);
      }
      if (method.startsWith("remote.workspace.") || method.startsWith("remote.member.") || method === "remote.leases.manage") {
        if (!remoteMembers || !remoteEnv) throw unavailable("Remote workspace storage is starting.", { code: "REMOTE_WORKSPACE_RECOVERING" });
        remoteEnv.assertReady();
        if ((method === "remote.leases.manage" || method === "remote.workspace.snapshot" || (method === "remote.workspace.prepareContext" && p.lane)) &&
            !remote?.isDuplex(connectionId)) throw forbidden("This remote operation requires a paired duplex node.");
        await remote?.assertStorageReady();
        if (!remote?.isDeviceConnected(connectionId, deviceId)) throw forbidden("The node connection has ended.");
        if (method === "remote.workspace.cleanup") {
          if (p.force === true && !remote?.isDuplex(connectionId)) throw forbidden("Forced cleanup requires a paired duplex node.");
          return remoteEnv!.cleanupWorkspace(deviceId, checkId(p.workspaceId), p.force === true,
            () => remoteMembers!.invoke(deviceId, method, p));
        }
        return remoteMembers.invoke(deviceId, method, p);
      }
      switch (method) {
        case "throne.listPlugins":
          return pluginHost.list();
        case "throne.listCapabilities":
          return runtime.listCapabilities();
        case "throne.pluginManifest": {
          const id = nonEmptyString(p.id, "id");
          const manifest = runtime.getPluginManifest(id);
          if (!manifest) return null;
          if (!manifest.ui) return { manifest };
          try {
            const { mountKey, entryPath } = await remoteAssets.manifest({ scope: "plugin", pluginId: id });
            return { manifest, ui: { mountKey, entryPath } };
          } catch (error) {
            rpcLogger.warn("Could not describe remote plugin assets.", { pluginId: id, error });
            return { manifest };
          }
        }
        case "throne.call":
          return callPlugin(p, caller);
        case "throne.callCapability":
          return callCapability(p, caller);
        case "preferences.get":
        case "preferences.update":
          return secretaryDelegate({ target: "host", method, params: p }, caller({}));
        default:
          if (Object.hasOwn(remotePlugins, method)) {
            const context = caller({ ...p, id: MARKET_PLUGIN_ID });
            if (context.callerKind !== "host" &&
                !(context.callerId === MARKET_PLUGIN_ID && isMarket(MARKET_PLUGIN_ID))) {
              throw forbidden("Insufficient plugin management authority.");
            }
            return remotePlugins[method as keyof typeof remotePlugins](p);
          }
          if ((method.startsWith("remote.") || method === "activity.status") && isCoreMethod(method)) {
            return runtime.call("vortex.core", method, p, caller({}));
          }
          throw notSupported("Unknown remote RPC method.");
      }
    }
    activity = new RuntimeActivityMonitor({
      sessions: () => chase.activeSessionCount() + (remoteEnv?.list().length ?? 0),
      services: () => openResources.activeWorkspaceServiceCount(),
      changed: status => emit(RUNTIME_ACTIVITY_CHANGED_EVENT, status),
    });
    offActivity = chase.onActivityChanged(() => { activity?.status(); });
    remote = await RemoteNodeGateway.open({
      privateRoot: paths.privateRoot,
      hikooHome: paths.home,
      assets: remoteAssets,
      signingKey: () => vault.getMobileSigningKey(),
      clientSigningKey: () => vault.ensureMobileClientSigningKey(),
      onMutualPaired: async profile => {
        await remotePool?.adoptMutual(profile);
        emit(REMOTE_MUTUAL_PAIRED_EVENT, {});
      },
      version,
      warn: (message, error) => rpcLogger.warn(message, { error }),
      invoke: withRemoteLogging,
      detachPeer: peer => pty.detachPeer(peer),
      detachRemote: (connectionId, deviceId, stillDuplex) => {
        void remoteEnv?.disconnect(connectionId).catch(error => rpcLogger.warn("Could not finish the disconnected command.", { error }));
        if (!stillDuplex) remoteMembers?.disconnect(deviceId);
      },
      revokeRemoteDevice: async deviceId => {
        await Promise.all([remoteEnv?.revokeDevice(deviceId), remoteMembers?.revokeDevice(deviceId)]);
      },
      hasActiveRemoteWork: () => Boolean(remoteMembers?.active || remoteEnv?.count || remoteEnv?.listJobs().length),
      storageChanged: () => remoteMembers?.storageChanged(),
      borrowDisabled: async () => { await remoteEnv?.close(); },
    }).catch(error => {
      rpcLogger.warn("Private remote settings could not be loaded.", { error });
      return undefined;
    });
    const remoteCapabilities = openResources.remoteCapabilities(() => remote?.customTags ?? []);
    const remoteSync = new RemoteWorkspaceSync(), remoteSyncQueue = new KeyedSerialQueue(), assetBridge = new RemoteAssetBridge();
    const envRequests = new Map<string, { hostId: string; workspaceId: string; memberId: string; submit?: Promise<unknown> }>();
    remoteCapabilities.attach({ config: () => remote?.config, leases: deviceLeases, version,
      activeCount: () => remoteEnv?.list().length ?? 0 });
    remoteEnv = new RemoteEnvHost({
      storageRoot: () => remote?.storageRoot ?? paths.home, enabled: () => remote?.config.allowEnvBorrow === true,
      wake: remoteWake, capabilities: remoteCapabilities, leases: deviceLeases,
      changed: job => {
        activity?.status();
        const payload = { tasks: remoteEnv?.list() ?? [], ...(job && { workspaceId: job.workspaceId, jobId: job.jobId }) };
        emit(REMOTE_ENV_TASKS_CHANGED_EVENT, payload);
        if (job) remote?.observePeer(job.hubHostId.replace("hk_host_", "hk_dev_"), REMOTE_ENV_TASKS_CHANGED_EVENT,
          { workspaceId: job.workspaceId, jobId: job.jobId });
      },
      phase: (deviceId, payload) => remote?.observePeer(deviceId, REMOTE_EXECUTION_PHASE_EVENT, payload),
      mount: key => remote!.authorizedAssetMount(key),
      error: error => rpcLogger.warn("Remote environment cleanup or bookkeeping failed.", { error }),
    });
    remoteMembers = new RemoteMemberHost({
      home: paths.home,
      storageRoot: () => remote?.storageRoot ?? paths.home,
      wake: remoteWake, leases: deviceLeases, targets: () => remoteCapabilities.targets(),
      mount: key => remote!.authorizedAssetMount(key),
      authorized: deviceId => remote?.isDevicePaired(deviceId) === true,
      call: (plugin, method, params, caller) => runtime.call(plugin, method, params, caller),
      reverse: (deviceId, method, params) => {
        if (!remote) throw unavailable("Remote gateway is unavailable.");
        return remote.callPeer(deviceId, method, params);
      },
      event: (deviceId, topic, params) => remote?.observePeer(deviceId, topic, params),
      revokeWorkspaceKeys: workspaceId => memberKeys!.revokeWorkspace(workspaceId),
    });
    offRemoteMembers = chase.onSessionEvent((sessionId, event, owner) => remoteMembers?.observe(owner, sessionId, event));
    const localHostId = async () => mobileIdentityId("host", mobilePublicKey(await vault.getMobileSigningKey()));
    await remoteEnv.recover(remote && new Set(remote.listDevices().map(device => device.deviceId)));
    remotePool = await RemoteNodePool.open({
      privateRoot: paths.privateRoot,
      version,
      localHostId,
      clientSigningKey: () => vault.ensureMobileClientSigningKey(),
      local: force => remoteCapabilities.read(force),
      changed: (hostId, removed) => runtime.emitEvent(REMOTE_NODES_CHANGED_EVENT, { hostId, ...(removed && { removed }) }),
      event: (hostId, topic, payload) => {
        if (topic === remoteMemberEvent) runtime.emitEvent(topic, { ...object(payload, "remote member event"), hostId });
        if (topic === REMOTE_ENV_TASKS_CHANGED_EVENT) {
          const { workspaceId, jobId } = object(payload, "remote job event");
          runtime.emitEvent(topic, { hostId, workspaceId, jobId });
        }
        if (topic === REMOTE_EXECUTION_PHASE_EVENT) {
          const { runId, phase } = object(payload, "remote environment phase");
          const request = typeof runId === "string" ? envRequests.get(runId) : undefined;
          if (request?.hostId === hostId && (phase === "waiting-device-lease" || phase === "executing"))
            runtime.emitEvent(topic, { hostId, workspaceId: request.workspaceId, memberId: request.memberId, runId, phase });
        }
      },
      forcedCleanup: (hostId, workspaceId, requestedAt) => runtime.emitEvent(REMOTE_ENV_TASKS_CHANGED_EVENT,
        { hostId, workspaceId, forcedCleanupRequestedAt: requestedAt }),
      hostMcp: (hostId, input) => {
        if (!isGroups(WRITTEN_PLUGIN_ID)) throw forbidden("Remote group tools require the official project-group plugin.");
        return runtime.call(WRITTEN_PLUGIN_ID, "remote.hostMcp.invoke", { ...input, hostId }, { callerKind: "host", callerId: "vortex.core" });
      },
      warn: (message, error) => rpcLogger.warn(message, { error }),
    }).catch(error => {
      rpcLogger.warn("Private remote node bindings could not be loaded.", { error });
      return undefined;
    });

    const remoteRequest = (hostId: string) => <T>(method: string, params: Record<string, unknown>) => remotePool!.request<T>(hostId, method, params);
    async function resolveAuthoritativeSnapshot(root: string, workspace: WorkspaceFile, group: Group, member: GroupMember, outputPaths: string[] = []) {
      const scope = resolveMemberExecutionScope(group, member);
      if (scope.kind === "root-local")
        return remoteSync.snapshot(root, workspace, root, member.cwd && join(root, member.cwd), member.id, outputPaths);
      const lane = scope.kind !== "legacy-seat" ? scope.lane : undefined;
      const source = scope.kind === "legacy-seat" ? scope.nodeId : scope.lane.executionNodeId;
      if (!source) {
        const mount = { id: scope.laneId, branch: scope.branch, mode: "lane-writer" } as const;
        const localRoot = join(root, "lanes", scope.laneId);
        await remoteSyncQueue.run(workspace.id + ":local:" + scope.laneId, () => remoteSync.prepareLocalLane(root, workspace, mount));
        return remoteSync.snapshot(root, workspace, localRoot, member.nodeId ? undefined : member.cwd && join(localRoot, member.cwd), member.id, outputPaths);
      }
      const writer = scope.kind === "lane-mirror" ? group.members
        .find(row => row.laneId === scope.laneId && row.nodeId === source && row.disabled !== true) : member;
      if (!writer) throw failedPrecondition("No enabled member is assigned to the authoritative lane.");
      remotePool!.requireFeature(source, "lanes-v1");
      if (workspace.assetDirs?.length) remotePool!.requireFeature(source, "asset-sync-v1");
      if (outputPaths.length) remotePool!.requireFeature(source, "generic-artifact-v1");
      const call = remoteRequest(source);
      const mount = { id: scope.laneId, branch: lane ? groupLaneBranch(lane) : scope.branch,
        mode: scope.kind === "legacy-seat" ? "legacy-seat" : "lane-writer" } as const;
      const snapshot = await remoteSyncQueue.run(workspace.id + ":" + source + ":" + mount.id, async () => {
        const coords = { workspaceId: workspace.id, memberId: writer.id, dispatchId: randomUUID(), mount };
        const request = () => call<DispatchBaselineManifest | { needsBaseline: true }>("remote.workspace.snapshot",
          { ...coords, outputPaths, assetDirs: workspace.assetDirs });
        let result = await request();
        if ("needsBaseline" in result) {
          const { extraWritePaths: _paths, allowedLocalPorts: _ports, ...sandbox } = workspace.sandbox ?? {};
          await call("remote.workspace.prepareContext", { workspaceId: workspace.id, workspaceName: workspace.name, leaseId: randomUUID(),
            adoptLease: true, member: writer, lane: mount, rules: group.rules, sharedTools: group.sharedTools,
            repos: workspace.repos.map(({ id, path, defaultBranch }) => ({ id, relativePath: remoteRepoRelativePath(root, path), defaultBranch })),
            sandbox, services: workspace.services, portRange: workspace.portRange, assetDirs: workspace.assetDirs });
          await remoteSync.sync(root, workspace, writer.id, coords.dispatchId, (method, params) => call(method, {
            ...params, ...(method === "remote.workspace.applyBaseline" && { outputPaths, assetDirs: workspace.assetDirs }),
          }), undefined, outputPaths);
          result = await request();
        }
        if ("needsBaseline" in result) throw failedPrecondition("The authoritative lane is not ready.");
        return result;
      });
      // Even on the same node, a writer's new objects are private to its lane.
      return remoteSync.snapshotOnHub(root, workspace, writer.id, snapshot.repos,
        (method, params) => call(method, { ...params, mount }));
    }

    type RemoteCall = ReturnType<typeof remoteRequest>;
    type RemoteOutputCall = (op: string, input: Record<string, unknown>) => Promise<unknown>;
    const transferPaths = z.array(z.string().transform(workspaceTransferPath)).default([]);
    const jobIdInput = z.string().uuid();

    function memberAssetSource(group: Group, member: GroupMember): AssetSource["sourceScope"] {
      const scope = resolveMemberExecutionScope(group, member);
      if (scope.kind === "root-local") return { kind: "hub-local" };
      if (scope.kind === "legacy-seat") return { kind: "remote-seat", hostId: scope.nodeId, memberId: member.id,
        lane: { id: scope.laneId, branch: scope.branch, mode: "legacy-seat" } };
      const hostId = scope.lane.executionNodeId;
      if (!hostId) return { kind: "hub-local", laneId: scope.laneId };
      const writer = scope.kind === "lane-writer" ? member :
        group.members.find(row => row.laneId === scope.laneId && row.nodeId === hostId && row.disabled !== true);
      if (!writer) throw failedPrecondition("No enabled member is assigned to the authoritative asset lane.");
      return { kind: "remote-seat", hostId, memberId: writer.id, lane: { id: scope.laneId, branch: scope.branch, mode: "lane-writer" } };
    }

    async function openAssetSource(root: string, workspace: WorkspaceFile, group: Group, asset: WorkspaceAssetDirSpec, source: AssetSource) {
      const scope = source.sourceScope;
      if (scope.kind === "hub-local") {
        if (scope.laneId && !group.lanes?.some(lane => lane.id === scope.laneId && !lane.executionNodeId))
          throw forbidden("The requested asset lane is not local to this workspace.");
        const canonical = await realpath(root);
        const directory = scope.laneId ? (await inspectWorkspacePath(canonical, "lanes/" + scope.laneId)).path : canonical;
        await assertWorkspaceTransferPaths(root, workspace, directory);
        return { manifest: () => assetBridge.manifest(directory, source, [asset.path]),
          release: () => assetBridge.forgetSource(directory, source),
          read: (path: string, offset: number, manifestVersion: string) => assetBridge.read(directory, { ...source, path, offset, manifestVersion }) };
      }
      if (scope.kind === "remote-seat") {
        const owner = group.members.find(row => row.id === scope.memberId && row.nodeId === scope.hostId);
        if (!owner || JSON.stringify(memberAssetSource(group, owner)) !== JSON.stringify(scope))
          throw forbidden("The requested seat is not the authoritative asset source.");
      }
      remotePool!.requireFeature(scope.hostId, "asset-sync-v1");
      if (scope.kind === "remote-job") remotePool!.requireFeature(scope.hostId, "async-job-v1");
      const call = remoteRequest(scope.hostId);
      return { manifest: () => call<AssetManifest>("remote.asset.manifest", { ...source, asset }),
        read: (path: string, offset: number, manifestVersion: string) =>
          call("remote.asset.readChunk", { ...source, path, offset, manifestVersion, asset }) };
    }

    async function transferAsset(root: string, workspace: WorkspaceFile, group: Group, asset: WorkspaceAssetDirSpec, source: AssetSource,
      target: RemoteCall) {
      const reader = await openAssetSource(root, workspace, group, asset, source);
      try {
        const manifest = checkAssetManifest(await reader.manifest());
        if (JSON.stringify(parseWithSchema(assetSource, manifest)) !== JSON.stringify(source))
          throw failedPrecondition("The requested asset source changed.", { code: "ASSET_SOURCE_CHANGED" });
        await relayAsset(manifest, (path, offset) => reader.read(path, offset, manifest.manifestVersion), target);
      } finally { reader.release?.(); }
    }

    async function collectEnvironmentOutputs(root: string, workspaceId: string, hostId: string, jobId: string, outputPaths: string[],
      read: RemoteOutputCall, resumable: boolean) {
      const source = { workspaceId, assetId: "outputs", sourceScope: { kind: "remote-job", hostId, jobId } } as const;
      const manifest = checkOutputManifest(await read("manifest", source));
      if (JSON.stringify(parseWithSchema(assetSource, manifest)) !== JSON.stringify(source))
        throw failedPrecondition("The output manifest belongs to another job.");
      const base = await ownedRemoteDirectory(root, join(root, ".hikoo", "remote-output-parts", jobId));
      let complete = false;
      try {
        await relayAsset(manifest, (path, offset) => read("readChunk", { ...source, path, offset, manifestVersion: manifest.manifestVersion }),
          <T>(method: string, params: Record<string, unknown>) =>
            assetBridge.receive({ root, cache: base, scope: base, ephemeral: true }, method, params, outputPaths) as Promise<T>);
        complete = true;
      } finally {
        assetBridge.forgetTarget(base);
        if (complete || !resumable) await rm(base, { recursive: true, force: true });
      }
      return manifest.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
    }

    async function invokeRemoteTeam(method: string, p: Record<string, unknown>) {
      if (method !== "remote.env.job.submit") return dispatchRemoteTeam(method, p);
      const runId = parseWithSchema(jobIdInput, p.jobId);
      const hostId = nonEmptyString(p.hostId, "hostId"), workspaceId = checkId(p.workspaceId), memberId = checkId(p.memberId);
      const existing = envRequests.get(runId);
      if (existing) {
        if (existing.submit && existing.hostId === hostId && existing.workspaceId === workspaceId && existing.memberId === memberId)
          return existing.submit;
        throw busy("This remote job ID is already in use.", { code: "JOB_SUBMITTING" });
      }
      const submit = dispatchRemoteTeam(method, p);
      envRequests.set(runId, { hostId, workspaceId, memberId, submit });
      try { return await submit; }
      finally { envRequests.delete(runId); }
    }

    async function dispatchRemoteTeam(method: string, p: Record<string, unknown>) {
      if (method === "remote.targets.list") return remoteCapabilities.targets(p.force === true);
      if (method === "remote.env.listActive") return remoteEnv!.list();
      if (method === "remote.env.interrupt") return remoteEnv!.interrupt(nonEmptyString(p.runId, "runId"));
      if (method === "remote.leases.forceRelease") {
        const result = await deviceLeases.forceRelease({ deviceId: nonEmptyString(p.deviceId, "deviceId"),
          expectedHolderKey: p.expectedHolderKey === undefined ? undefined : nonEmptyString(p.expectedHolderKey, "expectedHolderKey"),
          expectedAcquiredAt: p.expectedAcquiredAt === undefined ? undefined : nonEmptyString(p.expectedAcquiredAt, "expectedAcquiredAt"),
        }, async lease => {
          if (lease.mode === "task")
            return (await remoteEnv!.interrupt(lease.holderKey.split(":").at(-1)!, lease.hubHostId)).interrupted;
          if (await remoteMembers!.stopLease(lease.holderKey)) return true;
          if (lease.hubHostId !== await localHostId()) return false;
          const { root } = await workspaceMember(paths.home, lease.workspaceId, lease.memberId);
          const records = await readSessionIndex(root, lease.memberId);
          const owner = callerKey({ callerKind: "plugin", callerId: WRITTEN_PLUGIN_ID });
          const sessions = (await chase.listSessions(owner)).filter(({ id }) => records?.records.some(
            record => record.id === chase.sessionRecordId(id, owner)));
          if (!sessions.length) return false;
          await Promise.all(sessions.map(({ id }) => chase.closeSession(id, owner)));
          return true;
        });
        if (result.stale) return { released: false, stale: true } satisfies RemoteLeaseForceReleaseResult;
        return { released: Boolean(result.lease) } satisfies RemoteLeaseForceReleaseResult;
      }
      if (method.startsWith("remote.env.job.") && method !== "remote.env.job.submit" && method !== "remote.env.job.collect") {
        const op = method.slice("remote.env.job.".length);
        if (p.hostId === undefined) return remoteEnv!.jobOperation(op, p);
        const hostId = nonEmptyString(p.hostId, "hostId");
        if (!remotePool) throw unavailable("Remote node pool is unavailable.");
        remotePool.requireFeature(hostId, "async-job-v1");
        try { return await remoteRequest(hostId)(method, { jobId: p.jobId, ...(op === "logs" && { offset: p.offset, maxBytes: p.maxBytes }) }); }
        catch (error) {
          if (op === "status" && typeof p.jobId === "string" && envRequests.get(p.jobId)?.hostId === hostId &&
              isVortexError(error) && error.details?.code === "JOB_NOT_FOUND")
            throw unavailable("The remote job is being submitted.", { code: "JOB_SUBMITTING" });
          throw error;
        }
      }
      if (!remotePool) throw unavailable("Remote node pool is unavailable.");
      const workspaceId = checkId(p.workspaceId), memberId = checkId(p.memberId);
      const { root, workspace, member, group } = await workspaceMember(paths.home, workspaceId, memberId);
      const scope = resolveMemberExecutionScope(group, member);
      if (method === "remote.workspace.laneTargets") {
        if (scope.kind === "root-local" || scope.kind === "legacy-seat" || !scope.lane.targetEnvIds?.length) return [];
        const hostId = scope.lane.executionNodeId;
        const { targets } = hostId ? await remoteRequest(hostId)<Awaited<ReturnType<typeof remoteCapabilities.targets>>>("remote.targets.list", {})
          : await remoteCapabilities.targets();
        return targets.filter(target => scope.lane.targetEnvIds?.includes(target.id));
      }
      if (method === "remote.workspace.prepareLocal") {
        if (member.nodeId) throw forbidden("This member executes on another node.");
        if (scope.kind === "root-local" || scope.kind === "legacy-seat") return;
        const mount = { id: scope.laneId, branch: scope.branch, mode: scope.kind };
        const sources = scope.kind === "lane-mirror" ? await resolveAuthoritativeSnapshot(root, workspace, group, member) : undefined;
        return remoteSyncQueue.run(workspaceId + ":local:" + scope.laneId, () =>
          remoteSync.prepareLocalLane(root, workspace, mount, sources, p.preserveSnapshot === true));
      }
      const hostId = p.hostId === undefined && method === "remote.leases.manage" ? member.nodeId : nonEmptyString(p.hostId, "hostId");
      if (hostId !== undefined && !MOBILE_HOST_ID.test(hostId)) throw invalidArgument("Invalid remote node ID.");
      const retiring = method === "remote.member.call" && (p.method === "harness.closeSession" || p.method === "harness.listSessions");
      if (method === "remote.env.job.collect") {
        remotePool.requireFeature(hostId!, "async-job-v1");
        const call = remoteRequest(hostId!);
        const jobId = parseWithSchema(jobIdInput, p.jobId);
        const job = await call<RemoteAsyncJobSummary>("remote.env.job.status", { jobId });
        if (job.workspaceId !== workspaceId || job.memberId !== memberId) throw forbidden("The remote job belongs to another seat.");
        if (job.deliveryState !== "pending_collect") return { job };
        const outputs = parseWithSchema(transferPaths, p.outputPaths);
        if (outputs.length) remotePool.requireFeature(hostId!, "generic-artifact-v1");
        if (outputs.length) await assertWorkspaceTransferPaths(root, workspace, root, outputs);
        const outputFiles = outputs.length ? await collectEnvironmentOutputs(root, workspaceId, hostId!, jobId, outputs,
          (op, input) => call("remote.asset.output." + op, input), true) : undefined;
        const returnedRefs = p.collectChanges === true ? await remoteSync.collect(root, workspace, memberId,
          (name, input) => call(name.replace("remote.workspace.", "remote.env.job."), { ...input, jobId }),
          { id: job.callerScope, branch: "env/" + job.callerScope, mode: "lane-writer" }, "env") : undefined;
        if (returnedRefs?.some(ref => ref.pendingIndex))
          throw failedPrecondition("远端暂存区仍有未回传的内容，请先保存暂存区。", { code: "JOB_PENDING_INDEX" });
        return { job, outputFiles, returnedRefs };
      }
      if (method === "remote.env.run" || method === "remote.env.job.submit" || method === "remote.leases.manage") {
        const asyncJob = method === "remote.env.job.submit";
        const { resources } = await readCatalog(paths.home, ["identity"]);
        const readOnly = scope.kind === "lane-mirror" ||
          resolveEffectivePermissionMode(member.permissionMode, legacyPermissionIdentity(member, resources)?.permissionMode) === "read-only";
        if (member.disabled === true || workspace.archived || (group.lifecycle !== undefined && group.lifecycle !== "active") ||
            (readOnly && (method !== "remote.leases.manage" || p.action !== "list")))
          throw forbidden("This seat cannot run remote commands or change device leases.");
        if (method === "remote.leases.manage") {
          if (!member.nodeId) {
            const hubHostId = await localHostId();
            if (hostId && hostId !== hubHostId) throw forbidden("Seat leases are managed on the member’s execution node.");
            const { action, deviceIds } = deviceLeaseInput(p);
            const targets = action === "release" ? [] : (await remoteCapabilities.targets()).targets;
            if (action === "list") return { targets };
            const owner = callerKey({ callerKind: "plugin", callerId: WRITTEN_PLUGIN_ID });
            const turn = typeof p.recordId === "string" && chase.memberTurnSignal(workspaceId, memberId, p.recordId, owner);
            if (!turn) throw busy("A device lease requires an active member turn.");
            const holderKey = "seat:" + [hubHostId, workspaceId, memberId].join(":");
            if (action === "release") return { released: deviceLeases.release(holderKey, deviceIds) };
            if (!deviceIds?.length) throw invalidArgument("Pick at least one device.");
            return { targets: deviceLeases.acquire(targets, deviceIds, { holderKey, mode: "seat", hubHostId, workspaceId, memberId }, turn) };
          }
          if (!hostId || hostId !== member.nodeId) throw forbidden("Seat leases are managed on the member’s execution node.");
          remotePool.requireFeature(hostId, "device-lease-v1");
          return remoteRequest(hostId)(method, { workspaceId, memberId, action: p.action, deviceIds: p.deviceIds });
        }
        remotePool.requireFeature(hostId!, "env-borrow-v1");
        if (asyncJob) remotePool.requireFeature(hostId!, "async-job-v1");
        const outputPaths = parseWithSchema(transferPaths, p.outputPaths);
        if (outputPaths.length) remotePool.requireFeature(hostId!, "generic-artifact-v1");
        if (outputPaths.length) await assertWorkspaceTransferPaths(root, workspace, root, outputPaths);
        const assets = assetSubscribers(workspace.assetDirs, hostId!).filter(asset => p.syncWorkspace !== false || asset.hostMountKey);
        if (assets.length) remotePool.requireFeature(hostId!, "asset-sync-v1");
        const call = remoteRequest(hostId!);
        const runId = asyncJob ? parseWithSchema(jobIdInput, p.jobId)
          : typeof p.runId === "string" && /^[0-9a-f-]{36}$/.test(p.runId) ? p.runId : randomUUID();
        if (asyncJob) {
          try {
            const job = await call<RemoteAsyncJobSummary>("remote.env.job.status", { jobId: runId });
            if (job.workspaceId !== workspaceId || job.memberId !== memberId) throw forbidden("The remote job belongs to another seat.");
            return job;
          } catch (error) {
            if (!isVortexError(error) || error.details?.code !== "JOB_NOT_FOUND") throw error;
          }
        } else if (envRequests.has(runId)) throw invalidArgument("An environment command with that ID is already active.");
        const coords = { runId, workspaceId, memberId };
        const phase = (phase: RemoteExecutionPhase) => runtime.emitEvent(REMOTE_EXECUTION_PHASE_EVENT, { ...coords, hostId, phase });
        const sync = p.syncWorkspace !== false;
        const mount = { id: scope.kind === "root-local" ? "seat-" + memberId : scope.laneId,
          branch: scope.kind === "root-local" ? "seat/" + memberId : scope.branch, mode: "lane-writer" } as const;
        const envCall = <T>(name: string, params: Record<string, unknown>) =>
          call<T>(name.replace("remote.workspace.", "remote.env."), { ...params, runId });
        const stopHeartbeat = remotePool.supports(hostId!, "async-job-v1")
          ? holdRemotePreparation(() => call("remote.env.heartbeat", coords)) : undefined;
        if (!asyncJob) envRequests.set(runId, { hostId: hostId!, workspaceId, memberId });
        try {
          phase("preparing-env");
          const gateway = await remote?.configGet();
          await call("remote.env.prepare", { ...p, ...coords, callerScope: mount.id, async: asyncJob, outputPaths,
            assetDirs: assets, excludedPaths: workspace.assetDirs?.map(asset => asset.path),
            collectChanges: sync && p.collectChanges === true, repoIds: sync ? workspace.repos.map(repo => repo.id) : [],
            hubAlias: gateway?.hostAlias, workspaceName: workspace.name, memberName: member.name });
          if (sync) {
            phase("syncing-code");
            const pins = await resolveAuthoritativeSnapshot(root, workspace, group, member, outputPaths);
            await remoteSync.sync(root, workspace, memberId, randomUUID(), envCall, pins, outputPaths);
          }
          for (const asset of sync ? assets : []) {
            const source = { workspaceId, assetId: asset.id, sourceScope: memberAssetSource(group, member) };
            await transferAsset(root, workspace, group, asset, source, (op, input) => call("remote.env.asset." + op, { ...input, ...coords }));
          }
          const current = await workspaceMember(paths.home, workspaceId, memberId);
          const { resources } = await readCatalog(paths.home, ["identity"]);
          if (current.member.disabled === true || current.workspace.archived ||
              (current.group.lifecycle !== undefined && current.group.lifecycle !== "active") ||
              resolveEffectivePermissionMode(current.member.permissionMode, legacyPermissionIdentity(current.member, resources)?.permissionMode) === "read-only")
            throw forbidden("The seat can no longer run remote commands.");
          stopHeartbeat?.();
          if (asyncJob) {
            return await call("remote.env.job.submit", { ...coords, jobId: runId, callerScope: mount.id, command: p.command,
              hardTimeoutMs: p.hardTimeoutMs, outputPaths, collectChanges: sync && p.collectChanges === true });
          }
          const result = await call<RemoteEnvCommandResult>("remote.env.run", { ...coords, timeoutMs: p.timeoutMs });
          phase("collecting-output");
          const artifacts: unknown[] = [];
          const artifactErrors: { path: string; message: string }[] = [];
          if (!result.interrupted && Array.isArray(p.artifactPaths)) {
            for (const index of p.artifactPaths.keys()) {
              try {
                const artifact = await collectRemoteArtifact(offset => call("remote.env.artifact", { ...coords, index, offset }));
                if (artifact) artifacts.push(artifact);
              } catch (error) {
                artifactErrors.push({ path: p.artifactPaths[index], message: error instanceof Error ? error.message : String(error) });
              }
            }
          }
          const outputFiles = outputPaths.length && !result.interrupted ? await collectEnvironmentOutputs(root, workspaceId, hostId!, runId, outputPaths,
            (op, input) => call("remote.env.output." + op, { ...input, ...coords }), false) : undefined;
          const returnedRefs = sync && p.collectChanges === true && !result.interrupted
            ? await remoteSync.collect(root, workspace, memberId, envCall, mount, "env") : undefined;
          return { ...result, artifacts, returnedRefs, ...(outputFiles && { outputFiles }), ...(artifactErrors.length && { artifactErrors }) };
        } finally {
          stopHeartbeat?.();
          if (!asyncJob) envRequests.delete(runId);
          await call("remote.env.finish", coords).catch(() => {});
        }
      }
      if (hostId === undefined || (member.nodeId !== hostId && !retiring)) throw forbidden("The remote node is not assigned to this seat.");
      const call = remoteRequest(hostId);
      if (method === "remote.member.call") return call(method, { workspaceId, memberId, method: p.method, params: p.params });
      let mount: RemoteLaneMount | undefined;
      if (scope.kind === "lane-writer" || scope.kind === "lane-mirror") {
        remotePool.requireFeature(hostId, "lanes-v1");
        mount = { id: scope.laneId, branch: scope.branch, mode: scope.kind, targetEnvIds: scope.lane.targetEnvIds };
      } else if (scope.kind === "legacy-seat" && remotePool.supports(hostId, "lanes-v1")) {
        mount = { id: scope.laneId, branch: scope.branch, mode: scope.kind };
      }
      const mirrorSources = method === "remote.workspace.sync" && scope.kind === "lane-mirror"
        ? await resolveAuthoritativeSnapshot(root, workspace, group, member) : undefined;
      const assetFields = remotePool.supports(hostId, "asset-sync-v1") ? { assetDirs: workspace.assetDirs ?? [] } : {};
      const workspaceCall: RemoteCall = (name, input) => call(name, name === "remote.workspace.applyBaseline" ||
        name === "remote.workspace.bundle.collect" ? { ...input, ...assetFields } : input);
      return remoteSyncQueue.run(workspaceId + ":" + hostId + ":" + (mount?.id ?? memberId), async () => {
        if (method === "remote.workspace.prepareContext") {
          if (workspace.assetDirs?.length) remotePool!.requireFeature(hostId, "asset-sync-v1");
          const context = object(p.context, "context");
          return call(method, { ...context, workspaceId, lane: mount, ...(workspace.assetDirs?.length && { assetDirs: workspace.assetDirs }),
            member: { ...object(context.member, "member"), id: memberId,
            ...(scope.kind === "lane-mirror" && { permissionMode: "read-only" }) } });
        }
        if (method === "remote.workspace.sync") {
          if (workspace.assetDirs?.length) remotePool!.requireFeature(hostId, "asset-sync-v1");
          const manifest = await remoteSync.sync(root, workspace, memberId, checkId(p.dispatchId), workspaceCall, mirrorSources);
          const sourceScope = memberAssetSource(group, member);
          if (sourceScope.kind === "hub-local" || sourceScope.hostId !== hostId) {
            for (const asset of assetSubscribers(workspace.assetDirs, hostId)) {
              remotePool!.requireFeature(hostId, "asset-sync-v1");
              await transferAsset(root, workspace, group, asset, { workspaceId, assetId: asset.id, sourceScope }, (op, input) =>
                call("remote.asset." + op, { ...input, memberId, asset }));
            }
          }
          if (scope.kind !== "lane-writer" || p.laneReturns === undefined) return manifest;
          const integratedReturns = await remoteSync.integratedReturns(root, workspace, manifest, p.laneReturns);
          return { ...manifest, integratedReturns };
        }
        if (method === "remote.workspace.collect") {
          if (member.permissionMode === "read-only" || scope.kind === "lane-mirror") return [];
          if (workspace.assetDirs?.length) remotePool!.requireFeature(hostId, "asset-sync-v1");
          return remoteSync.collect(root, workspace, memberId, workspaceCall, mount);
        }
        throw notSupported("Unknown remote group operation.");
      });
    }
    async function withRemoteLogging(method: string, params: Record<string, unknown>, connectionId: string, deviceId: string) {
      return withRpcInternalLogging(rpcLogger, p => ({
        method, targetPlugin: p.id, targetCapability: p.capability, targetMethod: p.method, callerRole: "remote",
      }), p => remoteInvoke(method, p, connectionId, deviceId))(params);
    }
    if (remote) {
      handlers.add((topic, payload, owner, terminalPeer) => {
        if (topic === REMOTE_MUTUAL_PAIRED_EVENT || topic === REMOTE_ENV_TASKS_CHANGED_EVENT ||
            topic === REMOTE_TARGETS_CHANGED_EVENT || topic === REMOTE_EXECUTION_PHASE_EVENT) return;
        if (topic === "throne.registry.changed") remoteAssets.invalidatePlugins();
        if (!owner?.startsWith("host:" + remoteMemberCallerPrefix)) remote?.observe(topic, payload, owner, terminalPeer);
      });
      const writtenOwner = callerKey({ callerKind: "plugin", callerId: WRITTEN_PLUGIN_ID });
      runtime.onEvent(MOBILE_WAKE_TOPIC, (payload, owner) => {
        if (owner === writtenOwner && authority.isOfficial(WRITTEN_PLUGIN_ID)) {
          void remote?.wake(payload).catch(error => rpcLogger.warn("Could not send a remote wake.", { error }));
        }
      });
    }
    runtime.registerModule(openResources.plugin(sessionHistory, async (): Promise<ExternalMcpStatusResult> => {
      const [enabled, launcherReady] = await Promise.all([readExternalMcpEnabled(paths.home), refreshExternalMcp()]);
      const launcherPath = externalMcpLauncherPath(paths.home);
      return {
        enabled,
        daemonReady: true,
        writtenPluginReady: authority.isOfficial(WRITTEN_PLUGIN_ID) && runtime.getPluginStatus(WRITTEN_PLUGIN_ID)?.state === "running",
        launcherReady,
        launcherPath,
        ...buildExternalMcpSnippets(launcherPath),
      };
    }, remote, activity, { pool: remotePool, capabilities: remoteCapabilities, invoke: invokeRemoteTeam }));
    runtime.registerModule(
      createChasePlugin(
        chase,
        (p, c, mode) => openResources.plan(p, c, mode),
        (p, c) => openResources.activeInWorkspace(p, c),
        sessionHistory,
        officialCaller,
        (results, caller) => caller.callerKind === "host" || authority.hasPrivilege(caller.callerId, "gateway")
          ? usageRecords.enrichUsage(results) : Promise.resolve(results),
        (p, c) => openResources.activeInWorkspaces(p, c),
      ),
    );
    await installer.load(adapterLoadFailed);
    if (bundled) await installer.preinstall(bundled);
    if (thinShellPort !== undefined) {
      thinShell = new ThinShellStaticServer(runtime);
      await thinShell.start(thinShellPort);
    }
    for (const pkg of options.adapterPackages ?? []) {
      let manifest: Pick<PluginManifest, "id" | "kind"> | undefined;
      try {
        const dir = isAbsolute(pkg) ? pkg : dirname(dirname(fileURLToPath(import.meta.resolve(pkg))));
        manifest = await readJsonFile<Pick<PluginManifest, "id" | "kind">>(join(dir, "plugin.json"));
        if (manifest && !installer.isDisabled(manifest.id) && !runtime.getPluginManifest(manifest.id))
          runtime.registerManifest(manifest, dir);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (manifest?.kind === "harness-adapter" && isValidPluginId(manifest.id)) adapterLoadFailed(manifest.id);
        console.error(`[throne:daemon] Failed to register adapter package "${pkg}": ${message}`);
      }
    }
    const syncHostMcp = () => hostMcpState.refresh().catch((error) => {
      if (!stopping) console.error("[throne:daemon] Could not sync host MCP catalog:", error);
    });
    const preparePlugins = (ids: string[]) => Promise.allSettled(
      ids.map(async (id) => {
        const manifest = runtime.getPluginManifest(id);
        if (manifest?.kind !== "harness-adapter") return;
        try {
          const register = await prepareAdapter(manifest);
          if (runtime.getPluginManifest(id) !== manifest) return;
          register();
          installer.loadErrors.delete(id);
          adapterLoadResolved(id);
        } catch (error) {
          if (runtime.getPluginManifest(id) !== manifest) return;
          const message = error instanceof Error ? error.message : String(error);
          installer.loadErrors.set(id, message);
          console.error(`[throne:daemon] Failed to prepare adapter "${id}": ${message}`);
          adapterLoadFailed(id);
        }
      }),
    );
    const startEagerPlugins = (ids: string[]) => stopping ? Promise.resolve([]) : Promise.allSettled(
      ids.map(async (id) => {
        const manifest = runtime.getPluginManifest(id);
        if (!manifest || manifest.activation !== "eager" || !installer.isOfficial(id)) return;
        try {
          await runtime.start(id);
          await installer.resumeReadyChannel(id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          installer.loadErrors.set(id, message);
          if (manifest.kind === "harness-adapter") adapterLoadFailed(id);
          console.error(`[throne:daemon] Failed to eager-start plugin "${id}": ${message}`);
        }
      }),
    );
    runtime.onEvent("throne.plugin.updated", (raw) => {
      emit("throne.plugin.updated", raw);
      const { pluginId } = raw as { pluginId: string };
      const adapter = runtime.getPluginManifest(pluginId)?.kind === "harness-adapter";
      if (adapter) adapterLoadResolved(pluginId);
      if (isGroups(pluginId) || adapter) {
        void eagerReady.then(syncHostMcp);
      }
    });
    for (const topic of [THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT, THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT])
      runtime.onEvent(topic, raw => emit(topic, raw));
    const invalidateCatalog = (event: { kind: string; id?: string }) => openResources.invalidateCatalog(event.kind, event.id);
    unwatch = await watchResources(paths.home, (event) => {
      if (Object.hasOwn(directories, event.kind)) invalidateCatalog(event);
      openDataChanged(event);
    }, invalidateCatalog);
    openResources.enableCatalogWatch();
    service.on("connection", (socket) => {
      connections.add(socket);
      const connectionId = randomUUID();
      const closed = new AbortController();
      const abort = () => closed.abort(unavailable("外部 MCP 连接已断开。"));
      const externalMcpSignal = (id: string | undefined, method: string) => {
        if (role !== "cli" || !isExternalMcpMethod(id, method)) return;
        if (socket.destroyed) abort();
        return closed.signal;
      };
      let cliId = "";
      let member: MemberBinding | undefined;
      let memberKey: string | undefined;
      let role: ClientRole | undefined;
      let standaloneShell = false;
      let authenticated = false;
      let trust: { token: string; pin: CommunityPin; pluginId: string; archiveSha256: string; expires: number;
        expectedPreviousSpkiSha256: string | null; expectedNextSpkiSha256: string; revocationRevision: number } | undefined;
      const transport = new LineTransport({ input: socket, output: socket });
      const peer = new JsonRpcPeer(transport);
      const timer = setTimeout(() => socket.destroy(), 5000);
      const skippedTerminalBytes = new Map<string, { terminalId: string; attachId?: string; bytes: number; seq: number; owner?: string }>();
      const acknowledgeSkippedOutput = () => {
        for (const { terminalId, attachId, bytes, seq, owner } of skippedTerminalBytes.values()) {
          pty.ack(terminalId, bytes, attachId);
          // Ordinary terminals have no attachment-level resync and the skipped chunk may be the last.
          if (!attachId && !transport.isClosed)
            peer.notify("event", { topic: "terminal.data", payload: { terminalId, seq, data: "", resync: true }, owner });
        }
        skippedTerminalBytes.clear();
      };
      const deliver = (topic: string, payload: unknown, owner?: string, terminalPeer?: TerminalPeer) => {
        if (terminalPeer && terminalPeer.connectionId !== connectionId) return;
        if (topic === SECRETARY_REPLY_COMPLETED_EVENT && (role !== "shell" || standaloneShell)) return;
        if (standaloneShell && topic.startsWith("terminal.")) {
          if (owner !== undefined) return;
          if (topic === "terminal.data") {
            if (!terminalPeer || pty.info((payload as TerminalDataEvent).terminalId)?.meta?.workbench !== true) return;
          } else if (topic === "terminal.opened") {
            if ((payload as TerminalOpenedEvent).session.meta?.workbench !== true) return;
          } else if (topic === "terminal.state") {
            if ((payload as TerminalStateEvent).workbench !== true) return;
          } else if (topic !== "terminal.exit" || (payload as TerminalExitEvent).workbench !== true) return;
        }
        if (
          authenticated &&
          role !== "member" &&
          (topic !== REMOTE_MUTUAL_PAIRED_EVENT || role === "shell") &&
          (!isOfficialEvent(topic) || role === "shell" || role === "control") &&
          (!isPlatformAccountEvent(topic) || role === "shell" || role === "control") &&
          (role === "shell" || terminalPeer || (topic !== HOST_PREFERENCES_CHANGED_EVENT && !TERMINAL_HOST_EVENTS.some(event => event === topic))) &&
          (!owner ||
            role === "shell" ||
            (role === "control" && isPlatformAccountEvent(topic)) ||
            owner ===
              callerKey({
                callerKind: role === "control" ? "host" : "cli",
                callerId: role === "control" ? "cli-control" : cliId,
              }))
        ) {
          if (socket.writableLength > MAX_SOCKET_BACKLOG_BYTES && isDroppableStreamEvent(topic, payload)) {
            if (topic === "terminal.data") {
              const { terminalId, data, attachId, seq } = payload as TerminalDataEvent;
              const key = attachId ?? terminalId;
              if (skippedTerminalBytes.size === 0) socket.once("drain", acknowledgeSkippedOutput);
              skippedTerminalBytes.set(key, { terminalId, attachId, seq, owner,
                bytes: (skippedTerminalBytes.get(key)?.bytes ?? 0) + Buffer.byteLength(data) });
            }
            return;
          }
          peer.notify("event", { topic, payload, owner, terminalWebContentsId: terminalPeer?.webContentsId });
        }
      };
      handlers.add(deliver);
      transport.onClose(() => { socket.destroy(); abort(); });
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        clearTimeout(timer);
        connections.delete(socket);
        cliConnections.delete(connectionId);
        handlers.delete(deliver);
        socket.off("drain", acknowledgeSkippedOutput);
        skippedTerminalBytes.clear();
        if (authenticated && role === "cli") runtime.emitEvent(CLI_DISCONNECTED_EVENT, { callerId: cliId, connectionId });
        pty.detachPeer({ connectionId });
        if (shellPeers.delete(socket) && shellPeers.size === 0 && !remote?.hasSubscribedPeers()) pty.detach();
      });
      peer.onRequest("auth", withRpcInternalLogging(rpcLogger, () => ({ method: "auth", callerRole: role }), async (p) => {
        if (authenticated) throw failedPrecondition("Incompatible handshake.");
        if (p.protocol !== protocolMajor)
          throw failedPrecondition("Incompatible handshake.", { code: "PROTOCOL_INCOMPATIBLE" });
        if (typeof p.role !== "string" || !["cli", "shell", "control", "member"].includes(p.role))
          throw forbidden("Throne authentication failed.");
        const requested = p.role as ClientRole;
        // The open discovery token admits only `cli`. Host roles need the private token; members use their own keys.
        const hostRole = requested === "shell" || requested === "control";
        if (requested !== "member" && p.token !== (hostRole ? hostToken : token)) throw forbidden("Throne authentication failed.");
        if (requested === "cli") {
          if (typeof p.clientId !== "string" || !/^cli\/[a-zA-Z0-9._-]{1,64}$/.test(p.clientId))
            throw forbidden("Invalid CLI client ID.");
          cliId = p.clientId;
        } else if (requested === "member") {
          if (typeof p.recordId !== "string" || typeof p.memberKey !== "string" || !p.memberKey)
            throw forbidden("Member session key is required.");
          member = await memberKeys!.require(p.recordId, p.memberKey);
          memberKey = p.memberKey;
          cliId = "member:" + member.recordId;
        }
        role = requested;
        standaloneShell = requested === "shell" && p.standalone === true;
        if (requested === "shell") shellPeers.set(socket, { peer, standalone: standaloneShell });
        if (requested === "cli") cliConnections.set(connectionId, { callerId: cliId, socket });
        authenticated = true;
        clearTimeout(timer);
        return true;
      }));
      function handle(method: string, fn: (p: Record<string, unknown>) => unknown, admin = false) {
        peer.onRequest(method, withRpcInternalLogging(rpcLogger, p => ({
          method, targetPlugin: p.id, targetCapability: p.capability, targetMethod: p.method, callerRole: role,
        }), async (p) => {
          if (!authenticated || (admin && (role === "cli" || role === "member")))
            throw forbidden("Insufficient service authority.");
          if (role === "member") {
            member = (await memberKeys!.authorize(member!.recordId, memberKey, method, p)).member;
          }
          return fn(p);
        }));
      }
      function caller(p: Record<string, unknown>): RpcCallContext {
        if (role === "member") return { callerId: cliId, callerKind: "member", member };
        if (role !== "shell")
          return {
            callerKind: role === "control" ? "host" : "cli",
            callerId: role === "control" ? "cli-control" : cliId,
            ...(role === "cli" && { connectionId }),
            ...(role === "control" && { terminalPeer: { connectionId } }),
          };
        return shellCaller(p, connectionId);
      }
      handle("daemon.status", () => ({
        pid: process.pid,
        protocol: protocolMajor,
        ...(version && { version }),
        home: paths.home,
        ...(installer.loadErrors.size ? { pluginErrors: Object.fromEntries(installer.loadErrors) } : {}),
      }));
      handle(
        "daemon.shutdown",
        () => {
          emit("daemon.quitting", {});
          setImmediate(() => { void stop().catch(error => rpcLogger.error("Could not stop the daemon.", { error })); });
          return true;
        },
        true,
      );
      handle("plugins.list", pluginHost.list);
      handle("capabilities.list", () => runtime.listCapabilities());
      handle("plugins.describe", (p) => runtime.getPluginDescriptor(nonEmptyString(p.id, "id")) ?? null, true);
      handle("plugins.manifest", (p) => runtime.getPluginManifest(nonEmptyString(p.id, "id")) ?? null);
      handle("plugins.directory", (p) => runtime.getPluginBaseDir(nonEmptyString(p.id, "id")) ?? null, true);
      handle("plugins.call", p => member?.remoteBridge
        ? remoteMembers!.hostMcp(member, nonEmptyString(p.method, "method"), object(p.params, "params"))
        : callPlugin(p, caller, externalMcpSignal));
      handle("capabilities.call", p => callCapability(p, caller, externalMcpSignal));
      handle("plugins.inventory", pluginHost.inventory, true);
      handle("plugins.hotUpdate.syncManifest", p => {
        if (p.channel !== "stable" && p.channel !== "beta") throw invalidArgument("Unknown official update channel.");
        return installer.syncPluginHotUpdateManifest(p.channel, p.manifest);
      }, true);
      handle("plugins.hotUpdate.stage", p => installer.stagePluginHotUpdate(
        object(p.entry, "entry") as unknown as OfficialPluginHotUpdateEntry, nonEmptyString(p.source, "source")), true);
      const optional = (p: Record<string, unknown>, key: string) =>
        p[key] === undefined ? undefined : nonEmptyString(p[key], key);
      const switchRequest = (p: Record<string, unknown>): PluginSwitchRequest => {
        if (typeof p.uiIdle !== "boolean") throw invalidArgument("Missing shell switch admission state.");
        const reasons: PluginHotUpdateBlockReason[] = [];
        if (Array.isArray(p.uiBlockReasons)) {
          for (const reason of p.uiBlockReasons) {
            if (reason === "dirty-view" || reason === "modal-open" || reason === "page-turn") reasons.push(reason);
          }
        }
        return { pluginId: nonEmptyString(p.pluginId, "pluginId"), uiIdle: p.uiIdle, uiBlockReasons: reasons };
      };
      handle("plugins.hotUpdate.discardStaged", p => installer.discardStagedPluginHotUpdate({
        pluginId: nonEmptyString(p.pluginId, "pluginId"), version: optional(p, "version"),
        target: optional(p, "target"), sha256: optional(p, "sha256"),
      }), true);
      handle("plugins.hotUpdate.checkAdmission", p => installer.checkPluginSwitchAdmission(switchRequest(p)), true);
      handle("plugins.hotUpdate.updateUiActivity", p => installer.updatePluginHotUpdateUiActivity(switchRequest(p)), true);
      handle("plugins.hotUpdate.commit", p => installer.commitPluginHotUpdate({
        ...switchRequest(p), version: nonEmptyString(p.version, "version"), target: nonEmptyString(p.target, "target"),
        sha256: nonEmptyString(p.sha256, "sha256"),
      }), true);
      handle("plugins.hotUpdate.applyWithdrawnRollback", p => installer.applyWithdrawnPluginRollback({
        ...switchRequest(p), version: nonEmptyString(p.version, "version"), target: optional(p, "target"),
        sha256: optional(p, "sha256"), rollbackToVersion: optional(p, "rollbackToVersion"),
      }), true);
      handle("plugins.reportUiHealth", p => {
        if (typeof p.healthy !== "boolean") throw invalidArgument("Missing plugin UI health state.");
        const { state } = p;
        if (state !== undefined && state !== "mounting" && state !== "loaded" && state !== "failed" && state !== "cancelled")
          throw invalidArgument("Unknown plugin UI lifecycle state.");
        return installer.reportPluginUiHealth({
          pluginId: nonEmptyString(p.pluginId, "pluginId"), mountKey: nonEmptyString(p.mountKey, "mountKey"), healthy: p.healthy,
          state, viewId: optional(p, "viewId"),
        });
      }, true);
      handle("plugins.hotUpdate.state", () => installer.getPluginHotUpdateDaemonState(), true);
      handle("thinShell.info", () => thinShell?.info() ?? { enabled: false }, true);
      handle("plugins.verify", (p) => installer.verify({
        source: typeof p.source === "string" ? p.source : "",
        signature: p.signature,
        signaturePath: typeof p.signaturePath === "string" || p.signaturePath === undefined ? p.signaturePath : "",
      }), true);
      const stageCommunity = (pin: CommunityPin) => {
        const provider = resolveMarketProviderId();
        if (!provider) throw failedPrecondition("An official marketplace provider is required.");
        return runtime.call(provider, "market.community.stage", pin);
      };
      handle("plugins.marketTrustReview", async (params) => {
        if (role !== "shell") throw forbidden("Community publisher confirmation requires the desktop host.");
        trust = undefined;
        const pin = communityPinSchema.parse(params);
        return useCommunityStage(paths.home, pin, await stageCommunity(pin), async input => {
          const { source, signature, type, community } = input;
          const report = await installer.verifyMarket(source, signature, type, community);
          if (!report.trustIntent) throw failedPrecondition(report.reasons.join(" ") || "Publisher review is unavailable.");
          trust = { token: randomBytes(24).toString("hex"), pin, pluginId: signature.pluginId, archiveSha256: signature.sha256,
            expectedPreviousSpkiSha256: report.localPinnedSpkiSha256, expectedNextSpkiSha256: report.catalogPublisherSpkiSha256,
            revocationRevision: report.revocationRevision, expires: Date.now() + 5 * 60_000 };
          return { token: trust.token, pluginId: trust.pluginId, version: signature.version, archiveSha256: trust.archiveSha256,
            ownerGithub: community.ownerGithub, ownerGithubId: community.release.owner_github_id, build: community.build,
            egressHosts: community.egressHosts, targetId: community.release.target_id, kind: type,
            previousSpki: trust.expectedPreviousSpkiSha256, nextSpki: trust.expectedNextSpkiSha256 };
        });
      }, true);
      handle("plugins.marketTrustCommit", async params => {
        if (role !== "shell") throw forbidden("Community publisher confirmation requires the desktop host.");
        const choice = trust;
        trust = undefined;
        if (!choice || choice.token !== params.token || choice.expires <= Date.now()) throw failedPrecondition("Publisher review expired.");
        if (params.confirmed !== true) return false;
        return useCommunityStage(paths.home, choice.pin, await stageCommunity(choice.pin), input => {
          if (input.signature.pluginId !== choice.pluginId || input.signature.sha256 !== choice.archiveSha256) {
            throw failedPrecondition("Publisher review no longer matches the pinned archive.");
          }
          return installer.trustCommunityPin(input.source, input.signature, input.type, input.community, choice);
        });
      }, true);
      handle("plugins.uninstallCommunity", params => installer.uninstallCommunity(String(params.id)), true);
      handle("plugins.trust", (p) => {
        const id = nonEmptyString(p.id, "id");
        return p.publicKeyPath === undefined
          ? installer.trust(id, nonEmptyString(p.publicKey, "publicKey"))
          : installer.trustFile(id, nonEmptyString(p.publicKeyPath, "publicKeyPath").trim());
      }, true);
      handle("plugins.untrust", (p) => installer.untrust(nonEmptyString(p.id, "id")), true);
      handle("plugins.setEnabled", pluginHost.setEnabled, true);
      handle("plugins.uninstall", pluginHost.uninstall, true);
      handle("plugins.install", (p) => {
        if (p.allowAdapter !== undefined && typeof p.allowAdapter !== "boolean")
          throw invalidArgument("allowAdapter must be a boolean.");
        return installer.install(nonEmptyString(p.source, "source"), p.signature as ReleaseSignature, p.allowAdapter);
      }, true);
      handle("plugins.rollback", pluginHost.rollback, true);
      handle("plugins.installBundled", (p) => installer.installBundled(nonEmptyString(p.id, "id"), p.allowRecoveryDowngrade === true), true);
      handle("plugins.preinstallBundled", async (p) => {
        const dir = nonEmptyString(p.dir, "dir");
        if (!isAbsolute(dir) || !(await stat(dir).catch(() => undefined))?.isDirectory())
          throw invalidArgument("Bundled plugins directory must be an existing absolute directory.");
        const installed = await installer.preinstall(dir);
        if (installed.length && !stopping) {
          await adaptersReady;
          await preparePlugins(installed);
          await startEagerPlugins(installed);
          if (installed.some(id => isGroups(id) || runtime.getPluginManifest(id)?.kind === "harness-adapter")) {
            void syncHostMcp();
          }
        }
        return { installed };
      }, true);
    });
    // libuv unlinks the path passed to listen() when closing a Unix socket.
    const bindPath = process.platform === "win32" ? paths.endpoint
      : join(dirname(paths.endpoint), ".s" + randomBytes(3).toString("hex"));
    await new Promise<void>((ok, fail) => {
      service.once("error", fail);
      service.listen(bindPath, () => {
        service.off("error", fail);
        ok();
      });
    });
    if (process.platform !== "win32") {
      await chmod(bindPath, 0o600);
      const st = await lstat(bindPath, { bigint: true });
      const current = await lstat(paths.endpoint).catch(ignoreMissing);
      if (current && !current.isSocket()) throw forbidden("Unexpected local socket file.");
      await rename(bindPath, paths.endpoint);
      boundSocket = { dev: st.dev, ino: st.ino };
    }
    await refreshExternalMcp();
    // The host token goes first, so a client that finds the discovery record also finds the token.
    await writeJsonAtomic(paths.hostToken, { token: hostToken }, { mode: 0o600 });
    await writeJsonAtomic(paths.discovery, {
      protocol: protocolMajor,
      ...(version && { version }),
      endpoint: paths.endpoint,
      token,
      pid: process.pid,
    });
    // Prepare adapters and eager official plugins after listening so a hung plugin never blocks status or rollback.
    adaptersReady = preparePlugins(runtime.listPlugins().map(p => p.id));
    void openResources.startQuotaPolling().catch(error => rpcLogger.error("Could not start quota polling.", { error }));
    const eagerReady = adaptersReady.then(() => startEagerPlugins(runtime.listPlugins().map(p => p.id)));
    refreshRegisteredHostMcp = () => { void eagerReady.then(syncHostMcp); };
    void eagerReady.then(() => stopping ? undefined : openResources.reconcileNativeAssets()).catch(() => {});
    return { stop, closed, ready: Promise.allSettled([adaptersReady, eagerReady.then(syncHostMcp)]) };
  } catch (e) {
    await stop(false);
    throw e;
  }
}
