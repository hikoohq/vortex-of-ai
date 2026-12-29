import { isDeepStrictEqual } from "node:util";
import {
  adapterInfoForPlatform,
  failedPrecondition,
  invalidArgument,
  unavailable,
  validateAdapterInfo,
  type HarnessAdapter,
  type HarnessAdapterInfo,
  type HarnessArchiveSessionOptions,
  type HarnessArchiveSessionResult,
  type HarnessAuthEvent,
  type HarnessAuthStartResult,
  type HarnessDiscoverNativeAssetsOptions,
  type HarnessNativeAssets,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessOpenDesktopOptions,
  type HarnessOpenDesktopResult,
  type HarnessQuotaEvent,
  type HarnessQuotaUpdate,
  type HarnessReadQuotaOptions,
  type HarnessConfigureGatewayOptions,
  type HarnessConfigureGatewayResult,
  type HarnessReadUsageOptions,
  type HarnessRecoverOptions,
  type HarnessRecoverResult,
  type HarnessSession,
  type HarnessSessionStatus,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
  type HarnessTuiConnection,
  type HarnessTuiPrepareOptions,
  type HarnessTuiPrepareResult,
  type HarnessTuiPreparedLaunch,
  type HarnessUsageReadResult,
  type HostMcpSyncResult,
  type PluginInstance,
  type PluginManifest,
  type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import type { ChaseRuntime } from "@hikoo-core/ai-chase-runtime";
import { readJsonFile, SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import type { ThroneRuntime } from "./runtime.js";
import { communityId, needsCommunitySandbox } from "./community-sandbox.js";
import { readCommunityHistory, saveCommunityHistory } from "./community-history.js";

const chase: RpcCallContext = { callerId: "vortex.chase", callerKind: "plugin" };
export async function remoteAdapter(
  throne: ThroneRuntime,
  provider: string,
  candidateInfo?: HarnessAdapterInfo,
  manifest?: PluginManifest,
): Promise<HarnessAdapter> {
  const community = communityId(provider);
  const call = <T>(method: string, p: Record<string, unknown> = {}) =>
    throne.call<T>(provider, method, p, chase);
  const info = adapterInfoForPlatform(validateAdapterInfo(candidateInfo ?? await call("adapter.info")), process.platform);
  const capabilities = { ...info.capabilities };
  const resolvedManifest = manifest ?? throne.getPluginManifest?.(provider);
  if (!resolvedManifest || needsCommunitySandbox(resolvedManifest)) delete capabilities.workspaceSandboxLaunch;
  const canUseTuiRpc = !community && resolvedManifest && !needsCommunitySandbox(resolvedManifest) &&
    ["adapter.tui.prepare", "adapter.tui.cleanup"].every(method =>
      resolvedManifest.capabilities?.some(cap => cap.methods?.includes(method)));
  if (!canUseTuiRpc) {
    delete capabilities.openTui;
    delete capabilities.tuiResume;
  }
  const canArchive = capabilities.archiveSession === true && !community && resolvedManifest &&
    !needsCommunitySandbox(resolvedManifest) &&
    resolvedManifest.capabilities?.some((cap) => cap.methods?.includes("adapter.session.archive"));
  if (!canArchive) delete capabilities.archiveSession;
  const authListeners = new Set<(event: HarnessAuthEvent) => void>();
  const authFlows = new Map<string, () => Promise<{ cancelled: boolean }>>();
  return {
    ...info,
    capabilities,
    discover: () => call("adapter.discover", process.platform === "darwin" && !community &&
      resolvedManifest && !needsCommunitySandbox(resolvedManifest) ? { pathEnv: process.env.PATH } : {}),
    ...(resolvedManifest?.capabilities?.some((cap) => cap.methods?.includes("adapter.nativeAssets.discover")) && {
      discoverNativeAssets: (options: HarnessDiscoverNativeAssetsOptions) => call<HarnessNativeAssets>("adapter.nativeAssets.discover", { ...options }),
    }),
    ...(resolvedManifest?.capabilities?.some((cap) => cap.methods?.includes("adapter.usage.read")) && {
      readUsage: (options?: HarnessReadUsageOptions) => call<HarnessUsageReadResult>("adapter.usage.read", { ...options }),
    }),
    ...(resolvedManifest?.capabilities?.some((cap) => cap.methods?.includes("adapter.quota.readOffline")) && {
      readQuotaOffline: (options?: HarnessReadQuotaOptions) => call<HarnessQuotaUpdate | null>("adapter.quota.readOffline", { ...options }),
    }),
    ...(!community && resolvedManifest && !needsCommunitySandbox(resolvedManifest) &&
      resolvedManifest.capabilities?.some(cap => cap.methods?.includes("adapter.auth.fingerprint")) && {
      readAccountFingerprint: (options?: Parameters<NonNullable<HarnessAdapter["readAccountFingerprint"]>>[0]) =>
        call<string | null>("adapter.auth.fingerprint", { ...options }),
    }),
    ...(!community && resolvedManifest && !needsCommunitySandbox(resolvedManifest) &&
      resolvedManifest.capabilities?.some(cap => cap.methods?.includes("adapter.gateway.configure")) && {
      configureGateway: (options: HarnessConfigureGatewayOptions) =>
        call<HarnessConfigureGatewayResult>("adapter.gateway.configure", { ...options }),
    }),
    ...(resolvedManifest?.capabilities?.some((cap) => cap.methods?.includes("adapter.models.list")) && {
      async listModels(options: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
        if (!community) return call("adapter.models.list", { ...options });
        // A community probe receives the approved executable and timeout. The host environment may contain account credentials.
        const { entryPath, timeoutMs } = options;
        const lease = await throne.leaseHarnessProbe(provider, info.targetId, entryPath);
        try { return await lease.call("adapter.models.list", { entryPath, timeoutMs }, chase); }
        finally { lease.release(); }
      },
    }),
    ...(resolvedManifest?.capabilities?.some((cap) => cap.methods?.includes("adapter.quota.resolveModelBuckets")) && {
      resolveModelQuotaBuckets: (model, catalog?) =>
        call<readonly string[] | undefined>("adapter.quota.resolveModelBuckets", { model, ...(catalog && { catalog }) }),
    }),
    async probe(entryPath) {
      if (!community) return call("adapter.probe", { entryPath });
      const lease = await throne.leaseHarnessProbe(provider, info.targetId, entryPath);
      try { return await lease.call("adapter.probe", { entryPath }, chase); }
      finally { lease.release(); }
    },
    resolveLocation: (options) => call("adapter.location.resolve", { ...options }),
    shareLogin: (options) => call("adapter.login.share", { ...options }),
    loginStatus: (options) => call("adapter.login.status", { ...options }),
    async authStart(options) {
      const lease = await throne.lease(provider);
      let flowId: string | undefined;
      let exited = false;
      let closed = false;
      const early = new Map<string, HarnessAuthEvent>();
      const finish = (event?: HarnessAuthEvent) => {
        if (closed) return;
        closed = true;
        offEvent();
        offExit?.();
        if (flowId) authFlows.delete(flowId);
        lease.release();
        if (event) for (const listener of authListeners) listener(event);
      };
      const offEvent = throne.onEvent("adapter.auth.event", (raw) => {
        const { provider: source, payload } = raw as { provider: string; payload: HarnessAuthEvent };
        if (source !== provider) return;
        if (!flowId) early.set(payload.flowId, payload);
        else if (payload.flowId === flowId) finish(payload);
      });
      let offExit: (() => void) | undefined;
      offExit = lease.onExit(() => {
        exited = true;
        finish(flowId ? { flowId, state: "failed", reason: "ADAPTER_EXITED" } : undefined);
      });
      try {
        const result = await lease.call<HarnessAuthStartResult>("adapter.auth.start", { ...options }, chase);
        if (exited) throw unavailable("Adapter exited during login.");
        flowId = result.flowId;
        const completed = early.get(flowId);
        early.clear();
        if (completed) finish(completed);
        else authFlows.set(flowId, async () => {
          try { return await lease.call<{ cancelled: boolean }>("adapter.auth.cancel", { flowId }, chase); }
          finally { finish(); }
        });
        return result;
      } catch (error) {
        finish();
        throw error;
      }
    },
    authCancel: ({ flowId }) => authFlows.get(flowId)?.() ?? Promise.resolve({ cancelled: false }),
    authLogout: (options) => call("adapter.auth.logout", { ...options }),
    onAuthEvent(listener) {
      authListeners.add(listener);
      return () => { authListeners.delete(listener); };
    },
    readHistory: (options) => community
      ? readCommunityHistory(throne.layout.rootDir, info.targetId, options.nativeSessionId, options)
        .then(history => history ?? { messages: [], truncated: false })
      : call("adapter.history.read", { ...options }),
    ...(canArchive && {
      archiveSession: (options: HarnessArchiveSessionOptions) =>
        call<HarnessArchiveSessionResult>("adapter.session.archive", { ...options }),
    }),
    listNativeSessions: (options) => call("adapter.history.list", { ...options }),
    ...(canUseTuiRpc && capabilities.openTui === true && {
      async prepareTuiLaunch(options: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch> {
        const lease = await throne.lease(provider);
        let offExit: (() => void) | undefined;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          offExit?.();
          lease.release();
        };
        try {
          const { cleanupToken, canDiscoverNativeSession, ...prepared } = await lease.call<HarnessTuiPrepareResult>("adapter.tui.prepare", { ...options }, chase);
          if (cleanupToken === undefined) {
            finish();
            return prepared;
          }
          if (typeof cleanupToken !== "string" || !cleanupToken.trim())
            throw invalidArgument("Invalid adapter TUI cleanup token.");
          offExit = lease.onExit(finish);
          if (finished) {
            offExit();
            throw unavailable("Adapter exited while preparing the TUI launch.");
          }
          let cleaned: Promise<void> | undefined;
          const discover = canDiscoverNativeSession === true &&
            resolvedManifest.capabilities?.some(cap => cap.methods?.includes("adapter.tui.discover"));
          return { ...prepared, ...(discover && { discoverNativeSession: async () => {
            if (finished || cleaned) return;
            const result = await lease.call<{ nativeSessionId?: string }>("adapter.tui.discover", { token: cleanupToken }, chase);
            return result.nativeSessionId;
          } }), cleanup: () => cleaned ??= (async () => {
            try {
              if (!finished) await lease.call("adapter.tui.cleanup", { token: cleanupToken }, chase);
            } finally { finish(); }
          })() };
        } catch (error) {
          finish();
          throw error;
        }
      },
    }),
    ...(info.capabilities.openDesktop
      ? {
          openDesktop: (options: HarnessOpenDesktopOptions) => call<HarnessOpenDesktopResult>("adapter.desktop.open", { ...options }),
        }
      : {}),
    ...(info.capabilities.recoveryActions?.length
      ? {
          recover: (options: HarnessRecoverOptions) => call<HarnessRecoverResult>("adapter.recover", { ...options }),
        }
      : {}),
    ...(resolvedManifest?.capabilities?.some((cap) => cap.methods?.includes("adapter.hostMcp.sync")) && {
      syncHostMcp: (catalog) => call<HostMcpSyncResult>("adapter.hostMcp.sync", { ...catalog }),
      onHostMcpChange: (listener) => throne.onEvent("adapter.hostMcp.changed", (raw) => {
        const { provider: source, payload } = raw as { provider: string; payload: HostMcpSyncResult };
        if (source === provider && payload?.targetId === info.targetId &&
            (!payload.adapterVersion || payload.adapterVersion === resolvedManifest.version)) listener(payload);
      }),
    } satisfies Partial<HarnessAdapter>),
    async openSession(options) {
      const lease = await (community ? throne.leaseHarnessSession(provider, options) : throne.lease(provider));
      let leaseReleased = false;
      const releaseLease = () => {
        if (leaseReleased) return;
        leaseReleased = true;
        lease.release();
      };
      const listeners = new Set<(event: HarnessTurnEvent) => void>();
      const quotaListeners = new Set<(quota: HarnessQuotaUpdate) => void>();
      const nativeListeners = new Set<(nativeSessionId: string) => void>();
      let off: (() => void) | undefined;
      let offExit: (() => void) | undefined;
      let closed = false;
      let closedReason: string | undefined;
      function finish() {
        if (closed) return;
        closed = true;
        off?.();
        offExit?.();
        nativeListeners.clear();
        quotaListeners.clear();
        releaseLease();
      }
      function emit(event: HarnessTurnEvent) {
        if (event.type === "session-closed") {
          closedReason ??= event.reason;
          finish();
        }
        for (const fn of [...listeners]) {
          try {
            fn(event);
          } catch {}
        }
        if (event.type === "session-closed") listeners.clear();
      }
      try {
        offExit = lease.onExit(() => emit({ type: "session-closed", reason: "Adapter process exited." }));
        if (closed) {
          offExit();
          throw unavailable(closedReason ?? "Adapter process exited.");
        }
        const begin = await lease.call<{ id: string; nativeSessionId: string | null }>(
          "adapter.session.open",
          { options },
          chase,
        );
        if (closed) {
          offExit();
          throw unavailable(closedReason ?? "Adapter process exited.");
        }
        const request = <T>(method: string, p: Record<string, unknown> = {}) =>
          lease.call<T>("adapter.session." + method, { ...p, id: begin.id }, chase);
        let nativeId = begin.nativeSessionId;
        off = throne.onEvent("adapter.session.event", (raw) => {
          const m = raw as { provider: string; communitySession?: string; payload: { id: string; nativeSessionId?: string; event?: HarnessTurnEvent | HarnessQuotaEvent } };
          if (m.provider === provider && m.communitySession === lease.communitySession && m.payload.id === begin.id) {
            const { nativeSessionId, event } = m.payload;
            if (nativeSessionId && nativeSessionId !== nativeId) {
              nativeId = nativeSessionId;
              for (const fn of nativeListeners) {
                try { fn(nativeSessionId); } catch {}
              }
            }
            if (event?.type === "quota") {
              for (const listener of quotaListeners) {
                try { listener(event.quota); } catch {}
              }
            } else if (event) emit(event);
          }
        });
        if (closed) {
          off();
          offExit();
          throw unavailable(closedReason ?? "Adapter process exited.");
        }
        const session: HarnessSession = {
          id: begin.id,
          targetId: info.targetId,
          get nativeSessionId() {
            return nativeId;
          },
          ...(resolvedManifest?.capabilities?.some(cap => cap.methods?.includes("adapter.session.tuiConnection")) && {
            tuiConnection: () => closed ? null : request<HarnessTuiConnection | null>("tuiConnection"),
          }),
          ...(resolvedManifest?.capabilities?.some(cap => cap.methods?.includes("adapter.session.fileSize")) && {
            fileSize: async () => closed ? null : request<number | null>("fileSize"),
          }),
          ...(resolvedManifest?.capabilities?.some(cap => cap.methods?.includes("adapter.session.quota.read")) && {
            readQuota: async (options?: Pick<HarnessReadQuotaOptions, "manual">) =>
              closed ? null : request<HarnessQuotaUpdate | null>("quota.read", options?.manual ? { manual: true } : {}),
          }),
          onQuota: (fn) => {
            if (!closed) quotaListeners.add(fn);
            return () => { quotaListeners.delete(fn); };
          },
          status: async () => {
            const s = await request<HarnessSessionStatus>("status");
            nativeId = s.nativeSessionId;
            return s;
          },
          send: async (text, o) => {
            const result = await request<HarnessTurnResult>("send", {
              text, messageId: o?.messageId, ...(o?.attachments && { attachments: o.attachments }),
              ...(o?.nativeCommand !== undefined && { nativeCommand: o.nativeCommand }),
            });
            nativeId = result.nativeSessionId;
            if (lease.communitySession && nativeId && result.messages?.length) {
              await saveCommunityHistory(throne.layout.rootDir, info.targetId, nativeId, result.messages);
            }
            return result;
          },
          ...(resolvedManifest?.capabilities?.some(cap => cap.methods?.includes("adapter.session.command")) && {
            invokeCommand: async (name, args, options) => {
              const result = await request<HarnessTurnResult>("command", { name, args, messageId: options?.messageId });
              nativeId = result.nativeSessionId;
              return result;
            },
          }),
          ...(info.capabilities.steer
            ? {
                steer: (text, o) => request<HarnessSteerResult>("steer", { text, messageId: o?.messageId, ...(o?.attachments && { attachments: o.attachments }) }),
              }
            : {}),
          history: (o) => request("history", { limit: o?.limit, beforeId: o?.beforeId }),
          ...(info.capabilities.interrupt ? { interrupt: () => request("interrupt") } : {}),
          onNativeSession: (fn) => {
            if (!closed) nativeListeners.add(fn);
            return () => { nativeListeners.delete(fn); };
          },
          onEvent: (fn) => {
            if (closed) {
              try {
                fn({ type: "session-closed", reason: closedReason ?? "Adapter process exited." });
              } catch {}
              return () => {};
            }
            listeners.add(fn);
            return () => {
              listeners.delete(fn);
            };
          },
          async close() {
            if (!closed) {
              try {
                await request("close");
              } finally {
                finish();
              }
            }
          },
        };
        return session;
      } catch (e) {
        finish();
        off?.();
        offExit?.();
        throw e;
      }
    },
  };
}

type CachedAdapterInfo = { version: string; sha256: string; info: HarnessAdapterInfo };

async function readAdapterInfoCache(file: string) {
  const entries = await readJsonFile<Record<string, CachedAdapterInfo>>(file).catch(() => undefined);
  return entries && typeof entries === "object" && !Array.isArray(entries) ? entries : {};
}

export function adapterInstaller(runtime: ThroneRuntime, chase: ChaseRuntime, providers: Map<string, string>,
  cache?: { cacheFile: string; activeSha256(id: string): string | undefined }) {
  const cacheWrites = new SerialQueue();
  const canMigrateKind = (kind: PluginManifest["kind"]) => kind === "composite" || kind === "capability";
  return async (manifest: PluginManifest, instance?: PluginInstance, runtimeTarget?: string) => {
    const previous = runtime.getPluginManifest(manifest.id);
    if (previous && previous.kind !== manifest.kind && !(canMigrateKind(previous.kind) && canMigrateKind(manifest.kind))) {
      throw failedPrecondition("Plugin kind changed.");
    }
    if (manifest.kind !== "harness-adapter") return () => {};
    const sha256 = !instance && !manifest.adapterInfo ? cache?.activeSha256(manifest.id) : undefined;
    let info = manifest.adapterInfo;
    if (instance) {
      const reported = await instance.methods?.["adapter.info"]?.({}, { callerKind: "plugin", callerId: "vortex.chase" });
      if (!reported) throw invalidArgument("Adapter information is missing.");
      info = validateAdapterInfo(reported);
      if (manifest.adapterInfo) {
        const { installGuide: _reportedGuide, ...reportedInfo } = adapterInfoForPlatform(info, process.platform);
        const { installGuide, ...declaredInfo } = adapterInfoForPlatform(manifest.adapterInfo, process.platform);
        if (!isDeepStrictEqual(reportedInfo, declaredInfo))
          throw invalidArgument("Adapter information does not match its manifest.");
        info = { ...reportedInfo, ...(installGuide && { installGuide }) };
      }
    } else if (cache && sha256) {
      const record = (await readAdapterInfoCache(cache.cacheFile))[manifest.id];
      if (record?.version === manifest.version && record.sha256 === sha256) {
        try { info = validateAdapterInfo(record.info); } catch {}
      }
    }
    const adapter = await remoteAdapter(runtime, manifest.id, info, manifest);
    if (runtimeTarget && runtimeTarget !== adapter.targetId)
      throw invalidArgument("The adapter reported a target different from the Marketplace package.");
    const current = providers.get(adapter.targetId);
    if (current && current !== manifest.id)
      throw failedPrecondition("Another provider owns harness target " + adapter.targetId);
    if (
      [...providers].some(([target, provider]) => provider === manifest.id && target !== adapter.targetId)
    )
      throw failedPrecondition("An installed adapter cannot change its target.");
    if (cache && sha256 && !info) {
      await cacheWrites.run(async () => {
        if (cache.activeSha256(manifest.id) !== sha256) return;
        const entries = await readAdapterInfoCache(cache.cacheFile);
        entries[manifest.id] = { version: manifest.version, sha256, info: validateAdapterInfo(adapter) };
        await writeJsonAtomic(cache.cacheFile, entries);
      }).catch(() => {});
    }
    return () => {
      providers.set(adapter.targetId, manifest.id);
      chase.registerAdapter(adapter, { replace: true });
    };
  };
}
