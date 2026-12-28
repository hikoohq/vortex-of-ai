import { isAbsolute } from "node:path";
import {
  CHAT_IMAGE_MIME_TYPES,
  MAX_CHAT_IMAGE_LIMIT,
  callerKey,
  failedPrecondition,
  forbidden,
  invalidArgument,
  notSupported,
  type HarnessImageAttachment,
  type HarnessReadUsageOptions,
  type HarnessSendOptions,
  type HarnessSessionStatus,
  type PluginModule,
  type RpcCallContext,
  type SessionsActiveInWorkspacesResult,
  type SessionsHistoryResult,
  type SessionsListRecordsResult,
  type WorkspaceActiveSession,
} from "@hikoo-core/ai-law-contracts";
import { ChaseRuntime, HARNESS_RUNTIME_CAPABILITY, withConfiguredContextWindow, type SessionPlan } from "./runtime.js";

type SessionPlanner = (params: Record<string, unknown>, context: RpcCallContext, mode: "open" | "openMember" | "resume") => Promise<SessionPlan>;

function text(v: unknown) {
  if (typeof v !== "string" || !v.trim()) throw invalidArgument("Missing string parameter.");
  return v;
}
function caller(ctx?: RpcCallContext) {
  if (!ctx?.callerId) throw forbidden("Missing authenticated caller.");
  return callerKey(ctx);
}
function sendOptions(p: Record<string, unknown>): HarnessSendOptions {
  const { attachments, messageId, nativeCommand } = p;
  const options = { messageId: messageId as string | undefined,
    ...(typeof nativeCommand === "boolean" && { nativeCommand }) };
  if (attachments === undefined) return options;
  if (!Array.isArray(attachments) || attachments.length > MAX_CHAT_IMAGE_LIMIT)
    throw invalidArgument(`Expected up to ${MAX_CHAT_IMAGE_LIMIT} image attachments.`);
  return { ...options, attachments: attachments.map((input: Partial<HarnessImageAttachment> | null) => {
    const { path, mimeType, bytes, name } = input ?? {};
    const mime = CHAT_IMAGE_MIME_TYPES.find(type => type === mimeType);
    if (typeof path !== "string" || !isAbsolute(path) || !mime)
      throw invalidArgument("Expected an absolute image path and a supported MIME type.");
    return { path, mimeType: mime, ...(typeof bytes === "number" && { bytes }), ...(typeof name === "string" && { name }) };
  }) };
}
const methods = [
  "listAdapters",
  "discover",
  "probe",
  "readUsage",
  "listSessions",
  "status",
  "sessionFileSize",
  "send",
  "command",
  "steer",
  "history",
  "interrupt",
  "closeSession",
].map((m) => "harness." + m);
methods.push("sessions.open", "sessions.openMember", "sessions.resume", "sessions.activeInWorkspace", "sessions.activeInWorkspaces",
  "sessions.listRecords", "sessions.history", "sessions.nativeCandidates");
export function createChasePlugin(runtime?: ChaseRuntime, plan?: SessionPlanner,
  activeInWorkspace?: (params: Record<string, unknown>, caller: RpcCallContext) => Promise<WorkspaceActiveSession[]>,
  sessionHistory?: {
    nativeCandidates?(params: Record<string, unknown>, caller: RpcCallContext): Promise<unknown>;
    listRecords(params: Record<string, unknown>, caller: RpcCallContext): Promise<SessionsListRecordsResult>;
    history(params: Record<string, unknown>, caller: RpcCallContext): Promise<SessionsHistoryResult>;
  },
  canProbe: (caller: RpcCallContext) => boolean = (c) => c.callerKind === "host",
  enrichUsage?: (results: Awaited<ReturnType<ChaseRuntime["readUsage"]>>, caller: RpcCallContext) =>
    Promise<Awaited<ReturnType<ChaseRuntime["readUsage"]>>>,
  activeInWorkspaces?: (params: Record<string, unknown>, caller: RpcCallContext) => Promise<SessionsActiveInWorkspacesResult>,
): PluginModule {
  return {
    manifest: {
      manifestVersion: 1,
      protocolMajor: 1,
      id: "vortex.chase",
      name: "AIChase",
      version: "0.1.0",
      kind: "capability",
      capabilities: [{ name: HARNESS_RUNTIME_CAPABILITY, version: 1, methods }],
    },
    activate(context) {
      const chase = runtime ?? new ChaseRuntime();
      const off = chase.onSessionEvent((sessionId, event, ownerCallerId) =>
        context.host.emitEvent("harness.session.event", { sessionId, event, ownerCallerId,
          ...(event.type === "notice" && event.code === "ACCOUNT_POOL_SWITCHED" &&
            { recordId: chase.sessionRecordId(sessionId, ownerCallerId) }) }),
      );
      const open = async (p: Record<string, unknown>, c: RpcCallContext | undefined, mode: "open" | "openMember" | "resume") => {
        const owner = caller(c);
        if (!plan) throw notSupported("Session planning is unavailable.");
        const ready = await plan(p, c!, mode);
        const s = await chase.openSession(ready.targetId, ready.options, {
          forCallerId: owner,
          recordId: ready.recordId,
          configuredContextWindowTokens: ready.configuredContextWindowTokens,
          usageAttribution: ready.usageAttribution,
          quotaScope: ready.quotaScope,
          release: ready.release,
          bindNative: ready.bindNative,
          rollbackOpen: ready.rollbackOpen,
          initialPrompt: ready.initialPrompt,
          continuation: ready.continuation,
          prepareNextTurn: ready.prepareNextTurn,
          tuiLauncher: ready.tuiLauncher,
          onInvalidated: ready.onInvalidated,
          retryOnLaunchError: ready.retryOnLaunchError,
          serializeOpen: ready.serializeOpen,
        });
        let status: HarnessSessionStatus;
        try {
          status = await s.status();
        } catch {
          status = {
            state: "unknown",
            nativeSessionId: s.nativeSessionId,
            reason: "Failed to query session status.",
          };
        }
        if (ready.configuredContextWindowTokens !== undefined) {
          status = { ...status, metrics: withConfiguredContextWindow(status.metrics, ready.configuredContextWindowTokens) };
        }
        let nativeSessionId = s.nativeSessionId ?? status.nativeSessionId ?? null;
        try {
          nativeSessionId = (await chase.syncNativeId(s.id, nativeSessionId)) ?? nativeSessionId;
          if (ready.initialPrompt && chase.getSession(s.id, owner) !== s)
            throw failedPrecondition("The new session exited before handoff completed.");
        } catch (error) {
          try { await ready.rollbackOpen?.(); }
          finally { await chase.closeSession(s.id, owner).catch(() => {}); }
          throw error;
        }
        for (const { code, message } of ready.warnings ?? []) {
          if (message) context.host.emitEvent("harness.session.event", {
            sessionId: s.id, ownerCallerId: owner, event: { type: "notice", level: "warn", code, text: message },
          });
        }
        return {
          id: s.id,
          targetId: s.targetId,
          nativeSessionId,
          status,
          recordId: ready.recordId,
          ...(ready.quotaScope?.bucket && { quotaScope: {
            scope: ready.quotaScope.scope, id: ready.quotaScope.scopeId, bucket: ready.quotaScope.bucket,
          } }),
          warnings: ready.warnings ?? [],
        };
      };
      return {
        methods: {
          "harness.listAdapters": () => chase.listAdapters(),
          "harness.discover": (p) => {
            if (p.force !== undefined && typeof p.force !== "boolean") throw invalidArgument("force must be a boolean.");
            return chase.discoverInstallations(p.targetId as string | undefined, { force: p.force });
          },
          "harness.probe": (p, c) => {
            if (!c || !canProbe(c)) throw forbidden("Harness probing requires the host or an official plugin.");
            return chase.probeInstallation(text(p.targetId), text(p.entryPath));
          },
          "harness.readUsage": async (p, c) => {
            if (!c || !canProbe(c)) throw forbidden("Native usage reading requires the host or an official plugin.");
            const targetId = typeof p.targetId === "string" && p.targetId.trim() ? p.targetId.trim() : undefined;
            const since = typeof p.since === "number" && Number.isFinite(p.since) ? p.since : undefined;
            const knownFiles = p.knownFiles && typeof p.knownFiles === "object" && !Array.isArray(p.knownFiles)
              ? (p.knownFiles as HarnessReadUsageOptions["knownFiles"])
              : undefined;
            const results = await chase.readUsage({ since, knownFiles }, targetId, c.callerKind === "host" || c.callerId === "vortex.core");
            return enrichUsage ? enrichUsage(results, c) : results;
          },
          "sessions.open": (p, c) => open(p, c, "open"),
          "sessions.openMember": (p, c) => open(p, c, "openMember"),
          "sessions.resume": (p, c) => open(p, c, "resume"),
          "sessions.activeInWorkspace": (p, c) => {
            caller(c);
            if (!activeInWorkspace) throw notSupported("Workspace session lookup is unavailable.");
            return activeInWorkspace(p, c!);
          },
          "sessions.activeInWorkspaces": (p, c) => {
            caller(c);
            if (!activeInWorkspaces) throw notSupported("Workspace session lookup is unavailable.");
            return activeInWorkspaces(p, c!);
          },
          "sessions.nativeCandidates": (p, c) => {
            caller(c);
            return sessionHistory?.nativeCandidates?.(p, c!) ?? { items: [], status: "unsupported" };
          },
          "sessions.listRecords": (p, c) => {
            caller(c);
            if (!sessionHistory) throw notSupported("Session records unavailable.");
            return sessionHistory.listRecords(p, c!);
          },
          "sessions.history": (p, c) => {
            caller(c);
            if (!sessionHistory) throw notSupported("Session history unavailable.");
            return sessionHistory.history(p, c!);
          },
          "harness.listSessions": (_, c) => chase.listSessions(caller(c)),
          "harness.status": (p, c) => chase.status(text(p.sessionId), caller(c)),
          "harness.sessionFileSize": (p, c) => chase.sessionFileSize(text(p.sessionId), caller(c)),
          "harness.send": (p, c) =>
            chase.send(
              text(p.sessionId),
              text(p.text),
              sendOptions(p),
              caller(c),
            ),
          "harness.command": (p, c) => {
            if ((p.args !== undefined && typeof p.args !== "string") || (p.messageId !== undefined && typeof p.messageId !== "string"))
              throw invalidArgument("Invalid command arguments or messageId.");
            return chase.command(text(p.sessionId), text(p.name), p.args, p.messageId, caller(c));
          },
          "harness.steer": (p, c) =>
            chase.steer(
              text(p.sessionId),
              text(p.text),
              sendOptions(p),
              caller(c),
            ),
          "harness.interrupt": (p, c) => chase.interrupt(text(p.sessionId), caller(c)),
          "harness.history": (p, c) =>
            chase.history(text(p.sessionId), { limit: p.limit as number | undefined, beforeId: p.beforeId as string | undefined }, caller(c)),
          "harness.closeSession": (p, c) => {
            const { sessionId, rollbackHandoff } = p;
            if (Object.keys(p).some(key => key !== "sessionId" && key !== "rollbackHandoff"))
              throw invalidArgument("Unsupported closeSession parameter.");
            if (rollbackHandoff !== undefined && typeof rollbackHandoff !== "boolean")
              throw invalidArgument("rollbackHandoff must be a boolean.");
            return chase.closeSession(text(sessionId), caller(c), rollbackHandoff);
          },
        },
        async dispose() {
          off();
          await chase.shutdown();
        },
      };
    },
  };
}
