import { randomUUID } from "node:crypto";
import {
  DETAIL_CODES, forbidden, unavailable,
  invalidArgument,
  normalizeQuotaBuckets,
  notFound,
  notSupported,
  type HarnessAdapter,
  type HarnessArchiveSessionOptions,
  type HarnessAuthCancelOptions,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
  type HarnessConfigureGatewayOptions,
  type HarnessConfigureGatewayResult,
  type HarnessDiscoverNativeAssetsOptions,
  type HarnessImageAttachment,
  type HarnessListNativeSessionsOptions,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessListModelsOptions,
  type HarnessModelCatalogEntry,
  type HarnessLoginStatusOptions,
  type HarnessOpenDesktopOptions,
  type HarnessQuotaEvent,
  type HarnessReadHistoryOptions,
  type HarnessReadQuotaOptions,
  type HarnessReadUsageOptions,
  type HarnessRecoverOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiCleanupOptions,
  type HarnessTuiCleanupResult,
  type HarnessTuiPreparedLaunch,
  type HarnessTuiPrepareOptions,
  type HarnessTuiPrepareResult,
  type HostMcpCatalog,
  type PluginContext,
  type PluginInstance,
} from "@hikoo-core/ai-law-contracts";
import { limitHistory } from "./history.js";
import { redactLogText } from "./config.js";
import { closeQoderHandovers, hasQoderHandover } from "./qoder-pty.js";

const configureStatuses = new Set(["done", "skipped", "waiting-login", "aborted", "failed"]);
const configureErrors = new Set(["LOGIN_REQUIRED", "LOOPBACK_ABORT", "UNSUPPORTED", "DRIVER_UNAVAILABLE", "FAILED"]);
export type GatewayConfigureOptions = HarnessConfigureGatewayOptions & { phase?: "probe" | "commit"; probeToken?: string };

async function configureGateway(adapter: HarnessAdapter, raw: Record<string, unknown>): Promise<HarnessConfigureGatewayResult> {
  const p = raw as unknown as GatewayConfigureOptions;
  const url = typeof p.baseUrl === "string" ? URL.parse(p.baseUrl) : null;
  if (!url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/v1)?\/?$/.test(p.baseUrl)
      || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password ||
      url.search || url.hash || !url.port || !["", "/", "/v1", "/v1/"].includes(url.pathname) ||
      typeof p.modelId !== "string" || p.modelId.length < 1 || p.modelId.length > 512 ||
      /[\p{Cc}\p{Cf}]/u.test(p.modelId) || (p.apiKey !== undefined &&
      (typeof p.apiKey !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(p.apiKey))) ||
      (p.probeToken !== undefined && (typeof p.probeToken !== "string" || !/^hikoo-loopback-probe-[a-f0-9]{24}$/.test(p.probeToken))) ||
      (p.phase !== undefined && p.phase !== "probe" && p.phase !== "commit") ||
      (p.phase === "probe" && (!p.probeToken || p.apiKey !== undefined)) ||
      (p.phase === "commit" && (!p.probeToken || !p.apiKey))) {
    throw invalidArgument("Gateway configuration requires a local loopback address and valid model.");
  }
  const clean = (value: unknown) => typeof value === "string" ? redactLogText([p.apiKey, p.probeToken]
    .reduce<string>((text, token) => token ? text.replaceAll(token, "[redacted]") : text, value)).slice(0, 256) : undefined;
  try {
    const options: GatewayConfigureOptions = {
      baseUrl: url.origin + "/v1", modelId: p.modelId, apiKey: p.apiKey, protocol: p.protocol,
      modelName: p.modelName, entryPath: p.entryPath, timeoutMs: p.timeoutMs,
      phase: p.phase, probeToken: p.probeToken,
    };
    const result = await adapter.configureGateway!(options);
    return {
      ok: result.ok === true, saved: result.saved === true, stage: clean(result.stage) ?? "failed",
      stages: (result.stages ?? []).slice(0, 24).filter(item => configureStatuses.has(item.status))
        .map(({ stage, status, detail }) => ({ stage: clean(stage) ?? "failed", status, detail: clean(detail) })),
      ...(result.requiresLogin === true && { requiresLogin: true }),
      ...(result.errorCode && configureErrors.has(result.errorCode) && { errorCode: result.errorCode }),
      ...(result.message !== undefined && { message: clean(result.message) }),
    };
  } catch {
    return { ok: false, saved: false, stage: "failed", stages: [], errorCode: "FAILED" };
  }
}

export const adapterMethods = [
  "adapter.info",
  "adapter.discover",
  "adapter.nativeAssets.discover",
  "adapter.probe",
  "adapter.location.resolve",
  "adapter.login.share",
  "adapter.login.status",
  "adapter.auth.start",
  "adapter.auth.cancel",
  "adapter.auth.logout",
  "adapter.desktop.open",
  "adapter.recover",
  "adapter.hostMcp.sync",
  "adapter.session.open",
  "adapter.session.status",
  "adapter.session.tuiConnection",
  "adapter.session.send",
  "adapter.session.steer",
  "adapter.session.interrupt",
  "adapter.session.history",
  "adapter.session.close",
  "adapter.history.read",
  "adapter.history.list",
];
export function serveHarnessAdapter(adapter: HarnessAdapter, context: PluginContext): PluginInstance {
  const qoder = adapter.capabilities?.externalKeyConfig === "qoder-pty-wizard";
  const sessions = new Map<string, { session: HarnessSession; offNative?: () => void; offQuota?: () => void }>();
  const tuiLaunches = new Map<string, Pick<HarnessTuiPreparedLaunch, "cleanup" | "discoverNativeSession">>();
  const pendingTui = new Set<Promise<unknown>>();
  let disposing = false;
  function trackTui<T>(run: () => Promise<T>) {
    const pending = Promise.resolve().then(run);
    pendingTui.add(pending);
    const forget = () => pendingTui.delete(pending);
    void pending.then(forget, forget);
    return pending;
  }
  const flows = new Set<string>();
  const starts = new Set<Promise<HarnessAuthStartResult>>();
  const early = new Set<string>();
  const unsupported = () => notSupported("Isolated login unavailable.", { code: DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED });
  const offAuth = adapter.onAuthEvent?.((event) => {
    if (!flows.delete(event.flowId) && starts.size) early.add(event.flowId);
    context.host.emitEvent("adapter.auth.event", event);
  });
  const offHostMcp = adapter.onHostMcpChange?.((result) => context.host.emitEvent("adapter.hostMcp.changed", result));
  const session = (id: unknown) => {
    const entry = sessions.get(String(id));
    if (!entry) throw notFound("Unknown adapter session.");
    return entry.session;
  };
  const remove = (id: string) => {
    sessions.get(id)?.offNative?.();
    sessions.get(id)?.offQuota?.();
    sessions.delete(id);
  };
  return {
    methods: {
      ...(qoder && {
        "adapter.gateway.handoverActive": (_params: unknown, caller?: { callerKind: string }) => {
          if (caller?.callerKind !== "host") throw forbidden("Qoder handover status is host only.");
          return hasQoderHandover();
        },
      }),
      "adapter.info": () => ({
        targetId: adapter.targetId,
        displayName: adapter.displayName,
        ...(adapter.installGuide && { installGuide: adapter.installGuide }),
        kind: adapter.kind,
        capabilities: adapter.capabilities,
        ...(adapter.subscriptionProfile ? { subscriptionProfile: adapter.subscriptionProfile } : {}),
        cliVersionRange: adapter.cliVersionRange,
        loginSharing: adapter.loginSharing,
      }),
      "adapter.discover": (p, caller) => {
        if (process.platform === "darwin" && caller?.callerKind === "plugin" && caller.callerId === "vortex.chase" &&
          typeof p.pathEnv === "string") process.env.PATH = p.pathEnv;
        return adapter.discover();
      },
      ...(adapter.discoverNativeAssets && {
        "adapter.nativeAssets.discover": (p: Record<string, unknown>) => adapter.discoverNativeAssets!(p as unknown as HarnessDiscoverNativeAssetsOptions),
      }),
      ...(adapter.readUsage && {
        "adapter.usage.read": (p: Record<string, unknown>) => adapter.readUsage!(p as unknown as HarnessReadUsageOptions),
      }),
      ...(adapter.readQuotaOffline && {
        "adapter.quota.readOffline": (p: Record<string, unknown>) => adapter.readQuotaOffline!(p as unknown as HarnessReadQuotaOptions),
      }),
      ...(adapter.readAccountFingerprint && {
        "adapter.auth.fingerprint": (p: Record<string, unknown>) =>
          adapter.readAccountFingerprint!(p as Parameters<NonNullable<HarnessAdapter["readAccountFingerprint"]>>[0]),
      }),
      ...(adapter.configureGateway && {
        "adapter.gateway.configure": (p: Record<string, unknown>) => configureGateway(adapter, p),
      }),
      "adapter.probe": (p) => adapter.probe(String(p.entryPath)),
      ...(adapter.listModels && {
        "adapter.models.list": (p: Record<string, unknown>) => adapter.listModels!(p as unknown as HarnessListModelsOptions),
      }),
      ...(adapter.resolveModelQuotaBuckets && {
        "adapter.quota.resolveModelBuckets": async (p: Record<string, unknown>) => {
          const result = await adapter.resolveModelQuotaBuckets!(
            typeof p.model === "string" ? p.model : "",
            Array.isArray(p.catalog) ? p.catalog as HarnessModelCatalogEntry[] : undefined,
          );
          return normalizeQuotaBuckets(result);
        },
      }),
      "adapter.location.resolve": (p) => adapter.resolveLocation(p as unknown as HarnessLocationOptions),
      "adapter.login.share": (p) => adapter.shareLogin(p as unknown as HarnessLoginShareOptions),
      "adapter.login.status": (p) => adapter.loginStatus(p as unknown as HarnessLoginStatusOptions),
      "adapter.auth.start": async (p) => {
        if (!adapter.authStart) throw unsupported();
        const start = Promise.resolve().then(() => adapter.authStart!(p as unknown as HarnessAuthStartOptions));
        starts.add(start);
        try {
          const result = await start;
          if (!early.delete(result.flowId)) flows.add(result.flowId);
          return result;
        } finally {
          starts.delete(start);
          if (!starts.size) early.clear();
        }
      },
      "adapter.auth.cancel": async (p) => {
        if (!adapter.authCancel) throw unsupported();
        const options = p as unknown as HarnessAuthCancelOptions;
        const result = await adapter.authCancel(options);
        flows.delete(options.flowId);
        return result;
      },
      "adapter.auth.logout": (p) => {
        if (!adapter.authLogout) throw unsupported();
        return adapter.authLogout(p as unknown as HarnessAuthLogoutOptions);
      },
      "adapter.desktop.open": (p) => {
        if (!adapter.openDesktop) throw notSupported("Desktop launch unavailable.");
        return adapter.openDesktop(p as unknown as HarnessOpenDesktopOptions);
      },
      ...(adapter.prepareTuiLaunch && adapter.capabilities.openTui === true && {
        "adapter.tui.prepare": (p, caller): Promise<HarnessTuiPrepareResult> => {
          if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.chase")
            throw forbidden("Only the Harness runtime may prepare a TUI launch.");
          if (disposing) throw unavailable("The adapter is shutting down.");
          return trackTui(async () => {
            const { cleanup, discoverNativeSession, command, args, cwd, env, mode, nativeSessionId } =
              await adapter.prepareTuiLaunch!(p as unknown as HarnessTuiPrepareOptions);
            const result = { args, env, mode, ...(command !== undefined && { command }),
              ...(cwd !== undefined && { cwd }), ...(nativeSessionId !== undefined && { nativeSessionId }) };
            if (!cleanup && !discoverNativeSession) return result;
            const cleanupToken = randomUUID();
            tuiLaunches.set(cleanupToken, { cleanup, discoverNativeSession });
            return { ...result, cleanupToken, ...(discoverNativeSession && { canDiscoverNativeSession: true as const }) };
          });
        },
        "adapter.tui.discover": async (p, caller) => {
          if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.chase")
            throw forbidden("Only the Harness runtime may discover a TUI session.");
          const probe = typeof p.token === "string" && tuiLaunches.get(p.token)?.discoverNativeSession;
          if (!probe || disposing) return {};
          return { nativeSessionId: await trackTui(probe) };
        },
        "adapter.tui.cleanup": async (p, caller): Promise<HarnessTuiCleanupResult> => {
          if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.chase")
            throw forbidden("Only the Harness runtime may clean up a TUI launch.");
          const { token } = p as unknown as HarnessTuiCleanupOptions;
          if (typeof token !== "string" || !token.trim()) throw invalidArgument("Expected a TUI cleanup token.");
          const launch = tuiLaunches.get(token);
          if (!launch || disposing) return { cleaned: false };
          tuiLaunches.delete(token);
          if (launch.cleanup) await trackTui(launch.cleanup);
          return { cleaned: true };
        },
      }),
      "adapter.recover": (p) => {
        if (!adapter.recover) throw notSupported("Host recovery unavailable.");
        return adapter.recover(p as unknown as HarnessRecoverOptions);
      },
      ...(adapter.syncHostMcp && {
        "adapter.hostMcp.sync": (p, caller) => {
          if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.chase")
            throw forbidden("Only the Harness runtime may synchronize host MCP.");
          return adapter.syncHostMcp!(p as unknown as HostMcpCatalog);
        },
      }),
      "adapter.session.open": async (p) => {
        const options = p.options as HarnessSessionOptions;
        if (!options || typeof options.entryPath !== "string")
          throw invalidArgument("Missing harness entryPath.");
        const installation = await adapter.probe(options.entryPath);
        if (!installation.available) throw notSupported(installation.reason ?? "Harness unavailable.");
        const s = await adapter.openSession(options);
        const offNative = s.onNativeSession?.((nativeSessionId) => {
          context.host.emitEvent("adapter.session.event", { id: s.id, nativeSessionId });
        });
        const offQuota = s.onQuota?.((quota) => {
          const event: HarnessQuotaEvent = { type: "quota", quota };
          context.host.emitEvent("adapter.session.event", { id: s.id, nativeSessionId: s.nativeSessionId, event });
        });
        sessions.set(s.id, { session: s, offNative, offQuota });
        s.onEvent((event) => {
          context.host.emitEvent("adapter.session.event", { id: s.id, nativeSessionId: s.nativeSessionId, event });
          if (event.type === "session-closed") remove(s.id);
        });
        return { id: s.id, nativeSessionId: s.nativeSessionId };
      },
      "adapter.session.status": (p) => session(p.id).status(),
      "adapter.session.fileSize": (p) => session(p.id).fileSize?.() ?? null,
      "adapter.session.quota.read": (p) => session(p.id).readQuota?.({ manual: p.manual === true }) ?? null,
      "adapter.session.tuiConnection": (p, caller) => {
        if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.chase")
          throw forbidden("Only the Harness runtime may read a TUI connection.");
        return session(p.id).tuiConnection?.() ?? null;
      },
      "adapter.session.send": (p) =>
        session(p.id).send(String(p.text), {
          messageId: typeof p.messageId === "string" ? p.messageId : undefined,
          ...(p.attachments === undefined ? {} : { attachments: p.attachments as HarnessImageAttachment[] }),
          ...(typeof p.nativeCommand === "boolean" && { nativeCommand: p.nativeCommand }),
        }),
      "adapter.session.command": (p, caller) => {
        if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.chase")
          throw forbidden("Only the Harness runtime may invoke native commands.");
        const s = session(p.id);
        if (!s.invokeCommand) throw notSupported("Native command RPC unavailable.");
        if (typeof p.name !== "string" || (p.args !== undefined && typeof p.args !== "string"))
          throw invalidArgument("Expected a command name and optional text arguments.");
        return s.invokeCommand(p.name, p.args, { messageId: typeof p.messageId === "string" ? p.messageId : undefined });
      },
      "adapter.session.steer": (p) => {
        const s = session(p.id);
        if (!s.steer) throw notSupported("Steer unavailable.");
        return s.steer(String(p.text), {
          messageId: typeof p.messageId === "string" ? p.messageId : undefined,
          ...(p.attachments === undefined ? {} : { attachments: p.attachments as HarnessImageAttachment[] }),
        });
      },
      "adapter.session.interrupt": (p) => {
        const s = session(p.id);
        if (!s.interrupt) throw notSupported("Interrupt unavailable.");
        return s.interrupt();
      },
      "adapter.session.history": async (p) => {
        const s = session(p.id);
        if (!s.history) throw notSupported("History unavailable.");
          return limitHistory(await s.history({
            limit: typeof p.limit === "number" ? p.limit : undefined,
            beforeId: typeof p.beforeId === "string" ? p.beforeId : undefined,
          }));
      },
      "adapter.session.close": async (p) => {
        const s = session(p.id);
        await s.close();
        remove(s.id);
      },
      ...(adapter.archiveSession && {
        "adapter.session.archive": (p: Record<string, unknown>) => adapter.archiveSession!(p as unknown as HarnessArchiveSessionOptions),
      }),
        "adapter.history.read": async (p) => {
          if (!adapter.readHistory) throw notSupported("Offline history unavailable.");
          return limitHistory(await adapter.readHistory(p as unknown as HarnessReadHistoryOptions));
        },
        "adapter.history.list": (p) => {
          if (!adapter.listNativeSessions) throw notSupported("Native session discovery unavailable.");
          return adapter.listNativeSessions(p as unknown as HarnessListNativeSessionsOptions);
        },
    },
    async dispose() {
      disposing = true;
      await Promise.allSettled(pendingTui);
      const launches = [...tuiLaunches.values()];
      tuiLaunches.clear();
      await Promise.allSettled(launches.map(({ cleanup }) => Promise.resolve().then(cleanup)));
      if (qoder) await closeQoderHandovers();
      await Promise.allSettled(starts);
      await Promise.allSettled(Array.from(flows, (flowId) => adapter.authCancel?.({ flowId })));
      flows.clear();
      offAuth?.();
      offHostMcp?.();
      await Promise.allSettled(Array.from(sessions.values(), ({ session: s }) => s.close()));
      for (const id of sessions.keys()) remove(id);
    },
  };
}
