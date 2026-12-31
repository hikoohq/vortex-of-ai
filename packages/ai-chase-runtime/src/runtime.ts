import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  appendDesktopSoftConstraint,
  busy,
  callerKey,
  conflict,
  DESKTOP_APPROVAL_STALL_CODE,
  DESKTOP_STALL_DEFAULT_MS,
  DETAIL_CODES,
  failedPrecondition,
  invalidArgument,
  isSupplyEntryId,
  formatDesktopStallNotice,
  isVortexError,
  normalizeModelFamilyBucket,
  notFound,
  notSupported,
  runtimeQuotaCooldownEndsAt,
  unavailable,
  type HarnessAdapter,
  type HarnessEnvironmentSpec,
  type HarnessQuotaBucketMode,
  type HarnessHistoryOptions,
  type HarnessQuotaUpdate,
  type HarnessReadUsageOptions,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionMetrics,
  type HarnessSessionOptions,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
  type HarnessTurnUsage,
  type HarnessTuiConnection,
  type HarnessUsageReadResult,
  type SessionUsageAttribution,
  type SessionsRebindSupplyResult,
  type SupplyActiveBinding,
  type TerminalSessionMeta,
} from "@hikoo-core/ai-law-contracts";
import { AdapterRegistry } from "./registry.js";

export const HARNESS_RUNTIME_CAPABILITY = "harness.runtime";
const MAX_CLOSED_ROLLBACKS = 64;
const HANDOFF_IDLE_TIMEOUT_MS = 180_000;
const HANDOFF_TOTAL_TIMEOUT_MS = 900_000;
export interface SessionSummary {
  id: string;
  targetId: string;
  nativeSessionId: string | null;
  status: HarnessSessionStatus;
  activeBinding?: SupplyActiveBinding;
}
export interface ChaseRuntimeOptions {
  adapters?: HarnessAdapter[];
  desktopStallTimeoutMs?: number;
  handoffIdleTimeoutMs?: number;
  refreshDiscoveryPath?(options: { force: boolean }): Promise<unknown>;
  onTurnUsage?(capture: TurnUsageCapture): boolean | Promise<boolean> | undefined;
  usageExtraDirs?(adapter: HarnessAdapter): Promise<HarnessReadUsageOptions["extraDirs"]>;
}
export interface TurnUsageCapture {
  attribution: SessionUsageAttribution;
  usage: HarnessTurnUsage;
  startedAtMs: number;
  endedAtMs: number;
  nativeSessionId?: string;
  nativeTurnId?: string;
  messageId: string;
  replyId?: string;
  model: string;
}
type UsageOutcome = Pick<HarnessTurnResult, "messageId" | "turnUsage" | "observedModel" | "servedModel" | "nativeTurnId"> & { replyId?: string };

export interface SessionPlan {
  targetId: string;
  options: HarnessSessionOptions;
  configuredContextWindowTokens?: number;
  recordId?: string;
  usageAttribution?: SessionUsageAttribution;
  initialPrompt?: string;
  continuation?: string;
  workbenchMeta?: Pick<TerminalSessionMeta, "identityId" | "harnessId" | "identityName" | "supplySummary" | "toolCount" | "workspaceIsolation">;
  quotaScope?: { scope: "account" | "harness"; scopeId: string; bucket?: string; accountFingerprint?: string };
  warnings?: { code: string; message?: string }[];
  serializeOpen?<T>(work: () => Promise<T>): Promise<T>;
  retryOnLaunchError?(error: unknown, options: HarnessSessionOptions): HarnessSessionOptions | undefined;
  bindNative?(id: string): Promise<void>;
  tuiLauncher?(endpoint: string): Promise<string | undefined>;
  rollbackOpen?(): Promise<void>;
  stageOpen?(): Promise<void>;
  commitOpen?(check?: () => void): Promise<void>;
  release?(): Promise<void>;
  onInvalidated?(listener: (reason: string) => void): () => void;
  supply?: SessionSupplyBinding;
  prepareNextTurn?(current: {
    session: HarnessSession;
    recordId?: string;
    command: boolean;
    quotaScopeIsCurrent(): boolean;
    supplyFailure?: SessionSupplyFailure;
  }): Promise<SessionPlan | undefined>;
}

type SupplyActivity = { lastTurnAtMs?: number; pendingPinnedSupplyId?: string | null; pinnedSupplyId?: string; activeProviderId?: string };
type SessionSupplyFailure = { kind: "source"; retryAtMs: number } | { kind: "full-context" };
export interface SessionSupplyBinding extends SupplyActiveBinding, SupplyActivity {
  bindingEpoch: number;
  persist(changes: SupplyActivity): Promise<void>;
}
type SessionMeta = Omit<SessionPlan, "targetId" | "options" | "warnings">;

type BufferedTurnUsage = {
  nativeSessionId?: string; nativeTurnId?: string; servedModel?: string;
  metricsModel?: string; error?: string; turnUsage: HarnessTurnUsage;
};
const validTokenCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const hasMeasurableUsage = (u?: HarnessTurnUsage): u is HarnessTurnUsage =>
  u !== undefined && validTokenCount(u.inputTokens) && (validTokenCount(u.outputTokens) || validTokenCount(u.reasoningOutputTokens));
function usageTotal(u: HarnessTurnUsage): number {
  if (validTokenCount(u.totalTokens)) return u.totalTokens;
  const cache = (u.cachedInputTokens ?? 0) + (u.cacheWriteInputTokens ?? 0);
  const input = u.source.startsWith("opencode_") ? (u.inputTokens ?? 0) + cache : Math.max(u.inputTokens ?? 0, cache);
  return input + Math.max(u.outputTokens ?? 0, u.reasoningOutputTokens ?? 0);
}
const usageDetails = (u: HarnessTurnUsage) =>
  [u.cachedInputTokens, u.cacheWriteInputTokens, u.reasoningOutputTokens, u.totalTokens, u.estimatedCost].filter(v => v !== undefined).length;
function pickTurnUsage(primary?: HarnessTurnUsage, secondary?: HarnessTurnUsage): HarnessTurnUsage | undefined {
  if (hasMeasurableUsage(primary) !== hasMeasurableUsage(secondary)) return hasMeasurableUsage(primary) ? primary : secondary;
  if (!primary || !secondary) return primary ?? secondary;
  const idsDiff = (secondary.responseIds?.length ?? 0) - (primary.responseIds?.length ?? 0);
  if (idsDiff !== 0) return idsDiff > 0 ? secondary : primary;
  const totalDiff = usageTotal(secondary) - usageTotal(primary);
  if (totalDiff !== 0) return totalDiff > 0 ? secondary : primary;
  return usageDetails(secondary) > usageDetails(primary) ? secondary : primary;
}
function mergeBufferedUsage(prev: BufferedTurnUsage | undefined, next: {
  nativeSessionId?: string; nativeTurnId?: string; servedModel?: string; observedModel?: string;
  metrics?: HarnessSessionMetrics; error?: string; turnUsage?: HarnessTurnUsage;
}, sessionId: string): BufferedTurnUsage | undefined {
  if (!next.turnUsage) return prev;
  const incoming: BufferedTurnUsage = {
    nativeSessionId: next.nativeSessionId && next.nativeSessionId !== sessionId ? next.nativeSessionId : undefined,
    nativeTurnId: next.nativeTurnId, servedModel: next.observedModel ?? next.servedModel,
    metricsModel: next.metrics?.model, error: next.error, turnUsage: next.turnUsage,
  };
  if (!prev) return incoming;
  const turnUsage = pickTurnUsage(incoming.turnUsage, prev.turnUsage) ?? prev.turnUsage;
  const a = turnUsage === incoming.turnUsage ? incoming : prev, b = a === incoming ? prev : incoming;
  return {
    nativeSessionId: a.nativeSessionId ?? b.nativeSessionId, nativeTurnId: a.nativeTurnId ?? b.nativeTurnId,
    servedModel: a.servedModel ?? b.servedModel, metricsModel: a.metricsModel ?? b.metricsModel,
    error: a.error ?? b.error, turnUsage,
  };
}
function turnFailedEvent(messageId: string, error: string, meta?: {
  stopReason?: HarnessTurnResult["stopReason"];
  nativeSessionId?: string; nativeTurnId?: string; servedModel?: string; turnUsage?: HarnessTurnUsage;
}, sessionId?: string): Extract<HarnessTurnEvent, { type: "turn-failed" }> {
  const nativeSessionId = meta?.nativeSessionId && meta.nativeSessionId !== sessionId ? meta.nativeSessionId : undefined;
  return {
    type: "turn-failed", messageId, error: error || "Turn did not complete.",
    ...(meta?.stopReason && { stopReason: meta.stopReason }),
    ...(nativeSessionId && { nativeSessionId }), ...(meta?.nativeTurnId && { nativeTurnId: meta.nativeTurnId }),
    ...(meta?.servedModel && { servedModel: meta.servedModel }),
    ...((hasMeasurableUsage(meta?.turnUsage) || (meta?.stopReason && meta.turnUsage)) && { turnUsage: meta.turnUsage }),
  };
}

interface SendingTurn {
  messageId: string;
  lifetime?: AbortController;
  startedAtMs: number;
  usageRecording?: Promise<boolean>;
  supplyRecording?: Promise<void>;
  usageSettled?: boolean;
  bufferedUsage?: BufferedTurnUsage;
  dispatched?: true;
  cancelled?: true;
  started: boolean;
  finished: boolean;
  settled?: boolean;
  prevMetrics?: HarnessSessionMetrics;
  desktopStall?: { reset(): void; clear(): void };
}

interface SessionEntry {
  session: HarnessSession;
  owner: string;
  watchDesktopStall: boolean;
  launch: Pick<HarnessSessionOptions, "entryPath" | "cwd" | "environment" | "title" | "assessmentWorkspace" | "omitTools" | "contextWindowTokens" | "permissionMode">;
  configuredContextWindowTokens?: number;
  recordId?: string;
  usageAttribution?: SessionUsageAttribution;
  quotaScope?: SessionPlan["quotaScope"];
  bindNative?: SessionPlan["bindNative"];
  rollbackOpen?: SessionPlan["rollbackOpen"];
  prepareNextTurn?: SessionPlan["prepareNextTurn"];
  tuiLauncher?: SessionPlan["tuiLauncher"];
  continuation?: string;
  boundNativeId?: string;
  binding?: { nativeId: string; done: Promise<string | undefined> };
  closing?: Promise<void>;
  closedEvent?: Extract<HarnessTurnEvent, { type: "session-closed" }>;
  release?: () => Promise<void>;
  off: () => void;
  offInvalidated?: () => void;
  sending?: SendingTurn;
  supply?: SessionSupplyBinding;
  supplyFailure?: SessionSupplyFailure;
  rebinding?: Promise<void>;
  lastMetrics?: HarnessSessionMetrics;
}

function turnSupplyFailure(error: unknown): SessionEntry["supplyFailure"] {
  const details = isVortexError(error) ? error.details : undefined;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (details?.code === DETAIL_CODES.GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT ||
      message.includes(DETAIL_CODES.GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT)) return { kind: "full-context" };
  if ([401, 402, 429].includes(Number(details?.status ?? details?.statusCode)) || details?.code === DETAIL_CODES.LOGIN_REQUIRED ||
      /\bHTTP\s+(?:401|402|429)\b/i.test(message)) {
    const now = Date.now();
    const after = details?.retryAfterMs;
    const reset = typeof details?.resetsAt === "string" ? Date.parse(details.resetsAt) : NaN;
    const delayed = typeof after === "number" && after >= 0 ? new Date(now + after).getTime() : NaN;
    const retryAtMs = reset > now ? reset : Number.isFinite(delayed) ? delayed : runtimeQuotaCooldownEndsAt({ checkedAt: new Date(now).toISOString() });
    return { kind: "source", retryAtMs };
  }
}

export function withConfiguredContextWindow(
  metrics: HarnessSessionMetrics | undefined,
  contextWindowTokens: number,
): HarnessSessionMetrics {
  const { contextPercent: _nativePercent, ...rest } = metrics ?? {};
  const used = rest.contextUsedTokens;
  return {
    ...rest,
    contextWindowTokens,
    ...(used !== undefined && { contextPercent: Math.round(Math.min(1, used / contextWindowTokens) * 100) }),
  };
}

function withTurnContextWindow(result: HarnessTurnResult, configuredWindow?: number): HarnessTurnResult {
  if (configuredWindow === undefined || !result.metrics) return result;
  return { ...result, metrics: withConfiguredContextWindow(result.metrics, configuredWindow) };
}

function nativeCommandNeedsContinuation() {
  return failedPrecondition("Send a regular message to continue the session before running a native command.",
    { deliveryUncertain: false });
}

function mergeMetrics(
  prev: HarnessSessionMetrics | undefined,
  patch: HarnessSessionMetrics | undefined,
  configuredWindow?: number,
): HarnessSessionMetrics | undefined {
  if (configuredWindow !== undefined) patch = withConfiguredContextWindow(patch, configuredWindow);
  if (!patch) return prev;
  if (!prev) return { ...patch };
  const model = patch.model ?? prev.model;
  const modelChanged = Boolean(patch.model && prev.model && patch.model !== prev.model);
  const tokensPerSec = patch.tokensPerSec ?? (modelChanged ? undefined : prev.tokensPerSec);
  const speedBasis = patch.tokensPerSec !== undefined ? patch.speedBasis : modelChanged ? undefined : prev.speedBasis;
  const contextUsedTokens = patch.contextUsedTokens ?? (modelChanged ? undefined : prev.contextUsedTokens);
  const contextWindowTokens = patch.contextWindowTokens ?? (modelChanged ? undefined : prev.contextWindowTokens);
  const contextPercent = contextUsedTokens !== undefined && contextWindowTokens !== undefined && contextWindowTokens > 0
    ? Math.round(Math.min(1, contextUsedTokens / contextWindowTokens) * 100)
    : patch.contextPercent ?? (modelChanged ? undefined : prev.contextPercent);
  const updatedAt = patch.updatedAt ?? prev.updatedAt;
  return {
    ...(model !== undefined && { model }),
    ...(tokensPerSec !== undefined && { tokensPerSec }),
    ...(speedBasis !== undefined && { speedBasis }),
    ...(contextUsedTokens !== undefined && { contextUsedTokens }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    ...(contextPercent !== undefined && { contextPercent }),
    ...(updatedAt !== undefined && { updatedAt }),
  };
}

function stripSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.model !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined ? rest : undefined;
}

function commitTurnMetrics(prev: HarnessSessionMetrics | undefined, patch: HarnessSessionMetrics | undefined, configuredWindow?: number) {
  const merged = mergeMetrics(prev, patch, configuredWindow);
  return patch?.tokensPerSec !== undefined ? merged : stripSpeed(merged);
}

function rollbackTurnSpeed(current: HarnessSessionMetrics | undefined, snapshot: HarnessSessionMetrics | undefined) {
  if (!current) return snapshot;
  const base = stripSpeed(current);
  const sameModel = !current.model || !snapshot?.model || current.model === snapshot.model;
  return sameModel && snapshot?.tokensPerSec !== undefined
    ? { ...base, tokensPerSec: snapshot.tokensPerSec, ...(snapshot.speedBasis !== undefined && { speedBasis: snapshot.speedBasis }) }
    : base;
}

export class ChaseRuntime {
  readonly adapters = new AdapterRegistry();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly closedRollbacks = new Map<string, {
    owner: string;
    binding?: Promise<string | undefined>;
    rollbackOpen: NonNullable<SessionPlan["rollbackOpen"]>;
  }>();
  private readonly pendingNative = new Set<string>();
  private readonly pendingAccountSessions = new Set<{ targetId: string; configDir: string; accountDir?: string }>();
  private readonly listeners = new Set<(id: string, event: HarnessTurnEvent, owner: string) => void>();
  private readonly quotaListeners = new Set<(id: string, quota: HarnessQuotaUpdate) => void>();
  private readonly quotaScopeEpochs = new Map<string, number>();
  private readonly activityListeners = new Set<() => void>();
  private pendingActivity = false;
  private readonly opening = new Set<Promise<HarnessSession>>();
  private readonly pendingHandoffs = new Set<(reason: unknown) => void>();
  private closing = false;
  constructor(private readonly options: ChaseRuntimeOptions = {}) {
    for (const adapter of options.adapters ?? []) this.adapters.register(adapter);
  }
  private recordUsage(attribution: SessionUsageAttribution | undefined, startedAtMs: number, result: UsageOutcome,
    nativeSessionId?: string, metricsModel?: string, endedAtMs = Date.now()): Promise<boolean> | undefined {
    if (!attribution || !result.turnUsage || !this.options.onTurnUsage) return;
    const capture: TurnUsageCapture = {
      attribution, usage: result.turnUsage, startedAtMs, endedAtMs, nativeSessionId,
      nativeTurnId: result.nativeTurnId, messageId: result.messageId, replyId: result.replyId,
      model: result.observedModel ?? result.servedModel ?? metricsModel ?? attribution.configuredModel ?? "(unknown)",
    };
    return this.recordUsageSafely(capture);
  }
  private async recordUsageSafely(capture: TurnUsageCapture) {
    try { return await this.options.onTurnUsage?.(capture) ?? false; }
    catch (error) {
      console.error("[chase] Could not persist turn usage:", error);
      return false;
    }
  }
  registerAdapter(adapter: HarnessAdapter, options?: { replace?: boolean }) {
    this.adapters.register(adapter, options);
  }
  listAdapters() {
    return this.adapters.summarize();
  }
  getPluginSwitchActivity(pluginId: string, adapterTargets: ReadonlySet<string>) {
    const owner = callerKey({ callerKind: "plugin", callerId: pluginId });
    let activeTurn = false;
    let boundSession = false;
    for (const session of this.sessions.values()) {
      activeTurn ||= session.sending !== undefined;
      boundSession ||= session.owner === owner || adapterTargets.has(session.session.targetId);
    }
    return { activeTurn, openingSession: this.opening.size > 0, boundSession };
  }
  async discoverInstallations(targetId?: string, { force = true }: { force?: boolean } = {}) {
    const adapters = targetId ? [this.adapters.require(targetId)] : this.adapters.list();
    await this.options.refreshDiscoveryPath?.({ force });
    return (await Promise.all(adapters.map((a) => a.discover().catch(() => [])))).flat();
  }
  probeInstallation(targetId: string, path: string) {
    return this.adapters.require(targetId).probe(path);
  }
  async readUsage(options: HarnessReadUsageOptions = {}, targetId?: string, includeExtraDirs = true): Promise<HarnessUsageReadResult[]> {
    const { extraDirs: requested, ...base } = options;
    const read = async (adapter: HarnessAdapter) => {
      if (!adapter.readUsage) return [];
      const extraDirs = includeExtraDirs
        ? this.options.usageExtraDirs ? await this.options.usageExtraDirs(adapter) : requested
        : undefined;
      return [await adapter.readUsage(extraDirs?.length ? { ...base, extraDirs } : base)];
    };
    if (targetId) return read(this.adapters.require(targetId));
    const settled = await Promise.allSettled(this.adapters.list().map(read));
    return settled.flatMap(res => res.status === "fulfilled" ? res.value : []);
  }
  sessionQuotaScope(id: string) { return this.sessions.get(id)?.quotaScope; }
  memberTurnSignal(workspaceId: string, memberId: string, recordId: string, owner: string): AbortSignal | undefined {
    for (const { sending, usageAttribution: seat, owner: sessionOwner } of this.sessions.values()) {
      if (owner === sessionOwner && seat?.recordId === recordId && seat.workspaceId === workspaceId && seat.memberId === memberId &&
          sending?.dispatched && !sending.finished && !sending.cancelled)
        return (sending.lifetime ??= new AbortController()).signal;
    }
  }
  sessionRecordId(id: string, owner?: string) {
    const entry = this.sessions.get(id);
    return entry && (owner === undefined || entry.owner === owner) ? entry.recordId : undefined;
  }

  sessionSupply(id: string, owner: string): SupplyActiveBinding | undefined {
    const entry = this.sessions.get(id);
    if (entry?.owner !== owner || !entry.supply) return;
    const { entryId, lastTurnAtMs, sessionRecordId, bindingEpoch, activeProviderId, isNative } = entry.supply;
    return { entryId, bindingEpoch, ...(lastTurnAtMs !== undefined && { lastTurnAtMs }), ...(sessionRecordId && { sessionRecordId }),
      ...(activeProviderId && { activeProviderId }), ...(isNative !== undefined && { isNative }) };
  }

  async rebindSupply(params: Record<string, unknown>, owner: string): Promise<SessionsRebindSupplyResult> {
    const { sessionId, pinnedSupplyId } = params;
    if (Object.keys(params).length !== 2 || typeof sessionId !== "string" ||
      !(pinnedSupplyId === null || isSupplyEntryId(pinnedSupplyId)))
      throw invalidArgument("Expected a session ID and a supply entry ID or null.");
    const session = this.requireSession(sessionId, owner);
    const entry = this.sessions.get(sessionId)!;
    const { supply } = entry;
    if (!supply || !entry.prepareNextTurn) throw failedPrecondition("This session does not use a supply pool.");
    if (entry.sending || entry.rebinding || entry.closing) throw busy("The session must be idle to rebind supply.");
    const pending = entry.rebinding = Promise.resolve().then(async () => {
      if ((await session.status()).state !== "idle" || entry.closing || this.sessions.get(sessionId) !== entry)
        throw busy("The session must be idle to rebind supply.");
      await supply.persist({ pendingPinnedSupplyId: pinnedSupplyId });
      supply.pendingPinnedSupplyId = pinnedSupplyId;
    });
    try { await pending; }
    finally { entry.rebinding = undefined; }
    return { pendingPinnedSupplyId: pinnedSupplyId };
  }
  turnStartedAt(id: string, messageId: string): number | undefined {
    const turn = this.sessions.get(id)?.sending;
    return turn?.dispatched && turn.messageId === messageId ? turn.startedAtMs : undefined;
  }
  sessionModel(id: string) { return this.sessions.get(id)?.lastMetrics?.model; }

  sessionQuotaBucketMode(id: string): HarnessQuotaBucketMode {
    const targetId = this.sessions.get(id)?.session.targetId;
    return (targetId ? this.adapters.get(targetId)?.capabilities.quotaBuckets : undefined) ?? "shared";
  }

  quotaScopeEpoch(scope: "account" | "harness", scopeId: string): number {
    return this.quotaScopeEpochs.get(`${scope}:${scopeId}`) ?? 0;
  }

  clearSessionQuotaScope(scope: "account" | "harness", scopeId: string): void {
    const key = `${scope}:${scopeId}`;
    this.quotaScopeEpochs.set(key, (this.quotaScopeEpochs.get(key) ?? 0) + 1);
    for (const entry of this.sessions.values()) {
      if (entry.quotaScope?.scope === scope && entry.quotaScope.scopeId === scopeId) entry.quotaScope = undefined;
    }
  }

  hasActiveQuotaTurn(scope: "account" | "harness", scopeId: string): boolean {
    for (const entry of this.sessions.values()) {
      const quotaScope = entry.quotaScope;
      if (entry.sending && !entry.sending.finished && quotaScope?.scope === scope && quotaScope.scopeId === scopeId) return true;
    }
    return false;
  }

  async readActiveSessionQuota(scope: "account" | "harness", scopeId: string, bucket?: string,
    expectedFingerprint?: string, manual = false): Promise<HarnessQuotaUpdate | null> {
    for (const [id, entry] of this.sessions) {
      const quotaScope = entry.quotaScope;
      if (quotaScope?.scope !== scope || quotaScope.scopeId !== scopeId || !entry.session.readQuota) continue;
      if (quotaScope.accountFingerprint !== undefined && expectedFingerprint !== undefined &&
          quotaScope.accountFingerprint !== expectedFingerprint) continue;
      const bucketed = scope === "harness" && this.sessionQuotaBucketMode(id) === "model-family";
      const activeBucket = bucketed ? normalizeModelFamilyBucket(this.sessionModel(id)) ?? quotaScope.bucket : undefined;
      if (activeBucket !== bucket) continue;
      try {
        const quota = await entry.session.readQuota({ manual });
        const fingerprint = quotaScope.accountFingerprint ?? expectedFingerprint;
        if (!quota || this.sessions.get(id) !== entry || entry.quotaScope !== quotaScope ||
            (fingerprint !== undefined && quota.accountFingerprint !== fingerprint)) continue;
        const reportedBucket = bucketed ? quota.bucket ?? normalizeModelFamilyBucket(quota.servedModel ?? this.sessionModel(id))
          ?? quotaScope.bucket : undefined;
        if (reportedBucket === bucket) return quota;
      } catch { /* An ended connection may disappear while the quota is read. */ }
    }
    return null;
  }

  async openSession(
    target: string,
    options: HarnessSessionOptions,
    meta: SessionMeta & { forCallerId?: string } = {},
  ) {
    if (this.closing) {
      await meta.release?.();
      throw failedPrecondition("Harness runtime is shutting down.");
    }
    return this.trackOpen(this.open(target, options, meta.forCallerId ?? "host:host", meta));
  }
  private async trackOpen(pending: Promise<HarnessSession>) {
    this.opening.add(pending);
    this.activityChanged();
    try {
      return await pending;
    } finally {
      this.opening.delete(pending);
      this.activityChanged();
    }
  }
  private nativeKey(targetId: string, nativeSessionId: string): string {
    return `${targetId}\0${nativeSessionId}`;
  }
  hasConflictingAccountSession(targetId: string, configDir: string, accountDir?: string): boolean {
    const config = resolve(configDir), account = accountDir && resolve(accountDir);
    const conflicts = (target: string, environment?: Pick<HarnessEnvironmentSpec, "configDir" | "accountDir">) =>
      target === targetId && environment?.configDir && resolve(environment.configDir) === config &&
      (environment.accountDir && resolve(environment.accountDir)) !== account;
    for (const { session, launch } of this.sessions.values())
      if (conflicts(session.targetId, launch.environment)) return true;
    for (const pending of this.pendingAccountSessions)
      if (conflicts(pending.targetId, pending)) return true;
    return false;
  }
  reserveAccountSession(targetId: string, { configDir, accountDir }: HarnessEnvironmentSpec = {}) {
    if (!configDir) return;
    if (this.hasConflictingAccountSession(targetId, configDir, accountDir))
      throw failedPrecondition("Close sessions using the previous Harness account before switching accounts.",
        { code: DETAIL_CODES.SESSION_ROUTE_CHANGED });
    const pending = { targetId, configDir, accountDir };
    this.pendingAccountSessions.add(pending);
    return () => { this.pendingAccountSessions.delete(pending); };
  }
  private hasActiveNativeSession(
    targetId: string,
    nativeSessionId: string,
    options: { excludeSessionId?: string } = {},
  ): boolean {
    for (const [id, entry] of this.sessions) {
      if (id === options.excludeSessionId) continue;
      if (entry.session.targetId !== targetId) continue;
      const activeId = entry.session.nativeSessionId || entry.boundNativeId;
      if (activeId === nativeSessionId) return true;
    }
    return false;
  }
  async syncNativeId(id: string, nativeSessionId?: string | null): Promise<string | undefined> {
    const entry = this.sessions.get(id);
    const nid = nativeSessionId || entry?.session.nativeSessionId;
    if (!entry || !nid || !entry.bindNative) return entry?.boundNativeId;
    if (entry.boundNativeId === nid) return nid;
    if (entry.binding?.nativeId === nid) return entry.binding.done;
    const key = this.nativeKey(entry.session.targetId, nid);
    if (this.pendingNative.has(key) || this.hasActiveNativeSession(entry.session.targetId, nid, { excludeSessionId: id })) {
      throw busy("This native session is already active.");
    }
    this.pendingNative.add(key);
    // Waiting on the last binding during rollback also waits for earlier writes.
    const prev = entry.binding?.done;
    const done = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(async () => {
      if (!entry.bindNative || (this.sessions.has(id) && this.sessions.get(id) !== entry)) return entry.boundNativeId;
      await entry.bindNative(nid);
      entry.boundNativeId = nid;
      return nid;
    });
    entry.binding = { nativeId: nid, done };
    try {
      return await done;
    } finally {
      this.pendingNative.delete(key);
      if (entry.binding?.done === done) entry.binding = undefined;
    }
  }
  private async open(
    target: string,
    options: HarnessSessionOptions,
    owner: string,
    { release, bindNative, rollbackOpen, stageOpen, commitOpen, supply, onInvalidated, retryOnLaunchError, recordId, serializeOpen, quotaScope, initialPrompt,
      usageAttribution, configuredContextWindowTokens, prepareNextTurn, continuation, tuiLauncher }: SessionMeta,
    replacement?: { id: string; previous: SessionEntry },
  ) {
    let cleanup: Promise<void> | undefined;
    const releaseOnce = () => (cleanup ??= release?.() ?? Promise.resolve());
    let invalidatedReason: string | null = null;
    let registeredSessionId: string | null = null;
    let offInvalidated: (() => void) | undefined;
    let cancelHandoff: ((reason: unknown) => void) | undefined;
    let reservedKey: string | undefined;
    let releaseAccountSession: (() => void) | undefined;
    try {
      const adapter = this.adapters.require(target);
      if (options.nativeSessionId) {
        const key = this.nativeKey(target, options.nativeSessionId);
        if (this.pendingNative.has(key) || this.hasActiveNativeSession(target, options.nativeSessionId))
          throw busy("This native session is already active.");
        this.pendingNative.add(key);
        reservedKey = key;
      }
      if (onInvalidated) {
        offInvalidated = onInvalidated((reason) => {
          if (invalidatedReason !== null) return;
          invalidatedReason = reason || "Gateway session invalidated.";
          cancelHandoff?.(unavailable(invalidatedReason));
          if (registeredSessionId && this.sessions.get(registeredSessionId)?.release === releaseOnce) {
            void this.closeSession(registeredSessionId, owner).catch(() => {});
          }
        });
      }
      if (invalidatedReason !== null) {
        offInvalidated?.();
        throw unavailable(invalidatedReason);
      }
      const prepareLaunch = (candidate: HarnessSessionOptions) => {
        if (!adapter.capabilities.skills && candidate.skills?.length) {
          const { skills: _skills, ...rest } = candidate;
          candidate = rest;
        }
        if (adapter.kind === "desktop" && !candidate.omitTools && !candidate.assessmentWorkspace) {
          return { ...candidate, systemPrompt: appendDesktopSoftConstraint(candidate.systemPrompt) };
        }
        return candidate;
      };
      let launchOptions = prepareLaunch(options);
      const openAdapter = () => {
        releaseAccountSession?.();
        releaseAccountSession = this.reserveAccountSession(target, launchOptions.environment);
        return adapter.openSession(launchOptions);
      };
      const launch = () => openAdapter().catch((error) => {
        if (invalidatedReason !== null) throw error;
        const retry = retryOnLaunchError?.(error, launchOptions);
        if (!retry) throw error;
        launchOptions = prepareLaunch(retry);
        return openAdapter();
      });
      const s = await (serializeOpen ? serializeOpen(launch) : launch());
      const id = replacement?.id ?? s.id;
      let nativeSessionId = s.nativeSessionId;
      let initialMetrics: HarnessSessionMetrics | undefined;
      if (initialPrompt) {
        const controller = new AbortController(), startedAtMs = Date.now(), handoffMessageId = randomUUID();
        let handoffBuffered: BufferedTurnUsage | undefined, handoffRejected = false;
        let rejectHandoff!: (reason: unknown) => void;
        const aborted = new Promise<never>((_, reject) => { rejectHandoff = reject; });
        const abort = (reason: unknown) => {
          if (controller.signal.aborted) return;
          controller.abort(reason);
          rejectHandoff(reason);
        };
        cancelHandoff = abort;
        this.pendingHandoffs.add(abort);
        const timeout = () => abort(new DOMException("The handoff prompt timed out.", "TimeoutError"));
        let idleTimer: NodeJS.Timeout | undefined, totalTimer: NodeJS.Timeout | undefined;
        const stopWatchdog = () => {
          clearTimeout(idleTimer);
          clearTimeout(totalTimer);
          this.pendingHandoffs.delete(abort);
          cancelHandoff = undefined;
        };
        const touch = () => {
          if (!cancelHandoff || controller.signal.aborted) return;
          clearTimeout(idleTimer);
          idleTimer = setTimeout(timeout, this.options.handoffIdleTimeoutMs ?? HANDOFF_IDLE_TIMEOUT_MS).unref();
        };
        let offHandoff: (() => void) | undefined;
        try {
          offHandoff = s.onEvent(event => {
            if (event.type === "turn-failed" && event.messageId === handoffMessageId)
              handoffBuffered = mergeBufferedUsage(handoffBuffered, event, s.id);
            if (event.type === "metrics" && event.messageId === undefined ||
                (event.type === "turn-started" || event.type === "text-delta" || event.type === "reasoning-delta" ||
                 event.type === "tool-update" || event.type === "metrics") && event.messageId === handoffMessageId) touch();
          });
          touch();
          totalTimer = setTimeout(timeout, HANDOFF_TOTAL_TIMEOUT_MS).unref();
          const outcome = await Promise.race([
            aborted,
            Promise.resolve().then(async () => {
              await stageOpen?.();
              if (this.closing) throw unavailable("Harness runtime is shutting down.");
              if (invalidatedReason !== null) throw unavailable(invalidatedReason);
              controller.signal.throwIfAborted();
              return s.send(initialPrompt, { messageId: handoffMessageId, signal: controller.signal });
            }),
          ]).finally(stopWatchdog);
          nativeSessionId = s.nativeSessionId ?? outcome.nativeSessionId ?? null;
          if (!outcome.accepted) { handoffRejected = true; throw failedPrecondition(outcome.error || "The new session did not accept the handoff."); }
          handoffBuffered = mergeBufferedUsage(handoffBuffered, outcome, s.id);
          if (!outcome.complete || outcome.error) throw failedPrecondition(outcome.error || "The new session did not accept the handoff.");
          if (!nativeSessionId) throw failedPrecondition("The new session has no native record.");
          if (supply) supply.lastTurnAtMs = Date.now();
          if (hasMeasurableUsage(handoffBuffered?.turnUsage)) {
            await this.recordUsage(usageAttribution, startedAtMs, {
              ...outcome, messageId: outcome.messageId || handoffMessageId,
              servedModel: outcome.servedModel ?? handoffBuffered.servedModel,
              nativeTurnId: outcome.nativeTurnId ?? handoffBuffered.nativeTurnId,
              turnUsage: handoffBuffered.turnUsage,
            }, nativeSessionId, outcome.metrics?.model ?? handoffBuffered.metricsModel);
          }
          initialMetrics = outcome.metrics;
        } catch (error) {
          await s.close().catch(() => {});
          if (!handoffRejected && hasMeasurableUsage(handoffBuffered?.turnUsage)) {
            await this.recordUsage(usageAttribution, startedAtMs, { ...handoffBuffered, messageId: handoffMessageId },
              handoffBuffered.nativeSessionId ?? (s.nativeSessionId !== s.id ? s.nativeSessionId ?? undefined : undefined),
              handoffBuffered.metricsModel);
          }
          throw error;
        } finally {
          stopWatchdog();
          offHandoff?.();
        }
      }
      if (invalidatedReason !== null) {
        offInvalidated?.();
        await s.close().catch(() => {});
        throw unavailable(invalidatedReason);
      }
      let earlyClosed = false;
      let offNative: (() => void) | undefined;
      let offQuota: (() => void) | undefined;
      const off = () => { offEvent(); offNative?.(); offQuota?.(); };
      const offEvent = s.onEvent((event) => {
        if (event.type === "session-closed") earlyClosed = true;
        const entry = this.sessions.get(id);
        if (entry?.session !== s) return;
        if (event.type === "session-closed") {
          const activeTurn = entry.sending;
          activeTurn?.lifetime?.abort();
          activeTurn?.desktopStall?.clear();
          entry.closedEvent = event;
          if (entry.closing) return;
          if (s.nativeSessionId && s.nativeSessionId !== s.id && s.nativeSessionId !== entry.boundNativeId) {
            void this.syncNativeId(id, s.nativeSessionId).catch(() => {});
          }
          if (activeTurn?.dispatched && !activeTurn.finished) {
            this.startTurn(id, activeTurn, owner);
            this.emit(id, turnFailedEvent(activeTurn.messageId, activeTurn.bufferedUsage?.error ?? event.reason ?? "Session closed.",
              activeTurn.bufferedUsage, s.id), owner);
            activeTurn.finished = true;
          }
          this.sessions.delete(id);
          if (entry.rollbackOpen) {
            // The open reply may still be on its way to the owner.
            this.closedRollbacks.set(id, {
              owner: entry.owner, binding: entry.binding?.done, rollbackOpen: entry.rollbackOpen,
            });
            entry.rollbackOpen = undefined;
            if (this.closedRollbacks.size > MAX_CLOSED_ROLLBACKS) {
              const oldest = this.closedRollbacks.keys().next();
              if (!oldest.done) this.closedRollbacks.delete(oldest.value);
            }
          }
          this.emit(id, event, owner);
          off();
          offInvalidated?.();
          void Promise.resolve().then(() => Promise.resolve()).then(async () => {
            if (activeTurn?.dispatched) this.settleTurnUsage(entry, activeTurn);
            await Promise.allSettled([entry.binding?.done, activeTurn?.usageRecording, activeTurn?.supplyRecording, entry.rebinding]);
            await releaseOnce();
          }).catch(() => {});
          return;
        }
        const sending = entry.sending;
        const eventMessageId = event.type === "turn-completed" ? event.result.messageId :
          "messageId" in event ? event.messageId : undefined;
        const matchesSending = !eventMessageId || !sending || eventMessageId === sending.messageId;
        const eventNativeId = matchesSending
          ? (event.type === "turn-completed" ? event.result.nativeSessionId
            : event.type === "turn-failed" ? event.nativeSessionId : undefined)
          : undefined;
        const candidateNativeId = (eventNativeId && eventNativeId !== s.id ? eventNativeId : undefined) ??
          (s.nativeSessionId && s.nativeSessionId !== s.id ? s.nativeSessionId : undefined);
        if (candidateNativeId && candidateNativeId !== entry.boundNativeId) {
          void this.syncNativeId(id, candidateNativeId).catch(() => {});
        }
        if (configuredContextWindowTokens !== undefined && (event.type === "metrics" || event.type === "async-reply") && event.metrics) {
          event = { ...event, metrics: withConfiguredContextWindow(event.metrics, configuredContextWindowTokens) };
        }
        if (event.type === "metrics") {
          entry.lastMetrics = event.resetContext ? event.metrics : mergeMetrics(entry.lastMetrics, event.metrics);
        } else if (event.type === "async-reply") {
          if (event.metrics) entry.lastMetrics = commitTurnMetrics(entry.lastMetrics, event.metrics);
          void this.recordUsage(entry.usageAttribution, Date.now(), { ...event, messageId: event.replyId },
            s.nativeSessionId ?? entry.boundNativeId, entry.lastMetrics?.model);
        } else if (event.type === "turn-completed") {
          const result = withTurnContextWindow(event.result, configuredContextWindowTokens);
          if (result !== event.result) event = { ...event, result };
          const incomplete = !result.complete || Boolean(result.error);
          entry.lastMetrics = incomplete
            ? rollbackTurnSpeed(entry.lastMetrics, sending?.prevMetrics)
            : commitTurnMetrics(entry.lastMetrics, result.metrics);
          if (sending && eventMessageId === sending.messageId) {
            sending.settled = true;
            if (result.accepted) sending.bufferedUsage = mergeBufferedUsage(sending.bufferedUsage, result, s.id);
            if (!incomplete && result.accepted) this.recordSupplyActivity(entry, sending);
          }
          if (incomplete) {
            event = turnFailedEvent(result.messageId, result.error || "Turn did not complete.", {
              ...result, turnUsage: result.accepted ? result.turnUsage : undefined,
            }, s.id);
          }
        } else if (event.type === "turn-failed" && sending && eventMessageId === sending.messageId) {
          entry.lastMetrics = rollbackTurnSpeed(entry.lastMetrics, sending.prevMetrics);
          sending.settled = true;
          sending.bufferedUsage = mergeBufferedUsage(sending.bufferedUsage, event, s.id);
        }
        if (sending && eventMessageId === sending.messageId) {
          if (event.type === "turn-completed" || event.type === "turn-failed") {
            if (sending.finished) return;
            sending.finished = true;
            sending.desktopStall?.clear();
          } else if (event.type === "text-delta" || event.type === "reasoning-delta" || event.type === "tool-update") {
            sending.desktopStall?.reset();
          }
          if (event.type === "turn-started") {
            this.startTurn(id, sending, owner);
            return;
          }
          this.startTurn(id, sending, owner);
        }
        this.emit(id, event, owner);
      });
      if (replacement) {
        try {
          const { state } = await replacement.previous.session.status();
          if (state !== "idle" && state !== "error")
            throw busy("The current account session is active.");
          if (replacement.previous.sending?.cancelled) throw failedPrecondition("The turn was interrupted before dispatch.");
          if (earlyClosed) throw failedPrecondition("The replacement session closed during startup.");
        } catch (error) {
          off();
          await s.close().catch(() => {});
          throw error;
        }
      }
      let boundNativeId: string | undefined;
      if (nativeSessionId) {
        const actualKey = this.nativeKey(s.targetId, nativeSessionId);
        const pendingConflict = actualKey !== reservedKey && this.pendingNative.has(actualKey);
        if (pendingConflict || this.hasActiveNativeSession(s.targetId, nativeSessionId)) {
          off();
          offInvalidated?.();
          await s.close().catch(() => {});
          throw busy("This native session is already active.");
        }
        if (actualKey !== reservedKey) {
          if (reservedKey) this.pendingNative.delete(reservedKey);
          this.pendingNative.add(actualKey);
          reservedKey = actualKey;
        }
        try {
          await bindNative?.(nativeSessionId);
          boundNativeId = nativeSessionId;
        } catch (error) {
          off();
          offInvalidated?.();
          await s.close().catch(() => {});
          throw error;
        }
      }
      const checkRegistration = (checkInterrupt = true) => {
        const existing = this.sessions.get(id);
        if (this.closing || earlyClosed || invalidatedReason !== null || existing !== replacement?.previous || existing?.closing ||
            (checkInterrupt && replacement?.previous.sending?.cancelled) || (id !== s.id && this.sessions.has(s.id))) {
          throw invalidatedReason !== null ? unavailable(invalidatedReason) : failedPrecondition("Cannot register this session.");
        }
      };
      try {
        if (commitOpen) {
          await commitOpen(checkRegistration);
          checkRegistration(false);
        } else checkRegistration();
      } catch (error) {
        off();
        offInvalidated?.();
        await s.close().catch(() => {});
        throw error;
      }
      registeredSessionId = id;
      const { entryPath, cwd, environment, title, assessmentWorkspace, omitTools, contextWindowTokens, permissionMode } = launchOptions;
      this.closedRollbacks.delete(id);
      this.sessions.set(id, { session: s, owner, recordId, quotaScope, usageAttribution, configuredContextWindowTokens,
        watchDesktopStall: adapter.kind === "desktop" && !adapter.capabilities.dispatchOnly,
        launch: { entryPath, cwd, environment, title, assessmentWorkspace, omitTools,
          ...(!omitTools && !assessmentWorkspace && permissionMode !== undefined && { permissionMode }),
          ...(contextWindowTokens !== undefined && { contextWindowTokens }) },
        release: releaseOnce, bindNative, rollbackOpen, boundNativeId, off, offInvalidated,
        prepareNextTurn, continuation, tuiLauncher, sending: replacement?.previous.sending, supply,
        lastMetrics: commitTurnMetrics(undefined, initialMetrics, configuredContextWindowTokens) });
      offNative = s.onNativeSession?.((nativeId) => {
        if (this.sessions.get(id)?.session === s) void this.syncNativeId(id, nativeId).catch(() => {});
      });
      if (quotaScope) offQuota = s.onQuota?.((quota) => {
        const entry = this.sessions.get(id);
        if (entry?.session !== s || entry.quotaScope !== quotaScope ||
            (quotaScope.accountFingerprint !== undefined && quota.accountFingerprint !== quotaScope.accountFingerprint)) return;
        for (const listener of this.quotaListeners) {
          try { listener(id, quota); } catch {}
        }
      });
      return s;
    } catch (e) {
      offInvalidated?.();
      try { await rollbackOpen?.(); }
      finally { await releaseOnce(); }
      throw e;
    } finally {
      if (reservedKey) this.pendingNative.delete(reservedKey);
      releaseAccountSession?.();
    }
  }
  getSession(id: string, owner = "host:host") {
    const r = this.sessions.get(id);
    return r?.owner === owner ? r.session : undefined;
  }
  async sessionFileSize(id: string, owner = "host:host"): Promise<number | null> {
    const session = this.getSession(id, owner);
    if (!session?.fileSize) return null;
    try {
      const size = await session.fileSize();
      return this.getSession(id, owner) === session && typeof size === "number" && Number.isSafeInteger(size) && size >= 0
        ? size : null;
    } catch (error) {
      if (isVortexError(error) && (error.code === "NOT_FOUND" || error.code === "UNAVAILABLE")) return null;
      throw error;
    }
  }
  async tuiConnection(id: string, owner = "host:host"): Promise<HarnessTuiConnection | null> {
    const session = this.getSession(id, owner);
    if (!session?.tuiConnection || !session.nativeSessionId) return null;
    try {
      const connection = await session.tuiConnection();
      return this.getSession(id, owner) === session ? connection ?? null : null;
    } catch (error) {
      if (isVortexError(error) && (error.code === "NOT_FOUND" || error.code === "UNAVAILABLE")) return null;
      throw error;
    }
  }
  tuiPlan(id: string, owner = "host:host"): SessionPlan | undefined {
    const entry = this.sessions.get(id);
    if (entry?.owner !== owner || !entry.session.nativeSessionId) return;
    return { targetId: entry.session.targetId, recordId: entry.recordId,
      ...(entry.tuiLauncher && { tuiLauncher: entry.tuiLauncher }),
      options: { ...entry.launch, action: "resume", nativeSessionId: entry.session.nativeSessionId } };
  }
  reserveTui(targetId: string, nativeSessionId: string) {
    const key = this.nativeKey(targetId, nativeSessionId);
    if (this.pendingNative.has(key) || this.hasActiveNativeSession(targetId, nativeSessionId))
      throw busy("This native session is already active.");
    this.pendingNative.add(key);
    return () => { this.pendingNative.delete(key); };
  }
  findLiveHistory(query: { sessionId: string } | { targetId: string; nativeSessionId: string }) {
    const entry = "sessionId" in query ? this.sessions.get(query.sessionId)
      : [...this.sessions.values()].find(({ session, boundNativeId }) => session.targetId === query.targetId &&
          (session.nativeSessionId || boundNativeId) === query.nativeSessionId);
    if (!entry) return;
    return { owner: entry.owner, history: entry.session.history?.bind(entry.session) };
  }
  requireSession(id: string, owner = "host:host") {
    const s = this.getSession(id, owner);
    if (!s) throw notFound("Harness session not found.");
    return s;
  }
  async listSessions(owner = "host:host"): Promise<SessionSummary[]> {
    return Promise.all(
      [...this.sessions]
        .filter(([, entry]) => entry.owner === owner)
        .map(async ([id, entry]) => {
          const s = entry.session;
          let status: HarnessSessionStatus;
          try {
            status = await s.status();
            if (this.sessions.get(id) === entry && (status.nativeSessionId || s.nativeSessionId)) {
              await this.syncNativeId(id, status.nativeSessionId).catch(() => {});
            }
          } catch {
            status = {
              state: "unknown",
              nativeSessionId: s.nativeSessionId ?? entry.boundNativeId ?? null,
              reason: "Failed to query session status.",
            };
          }
          const metrics = mergeMetrics(entry.lastMetrics, status.metrics, entry.configuredContextWindowTokens);
          return {
            id,
            targetId: s.targetId,
            nativeSessionId: s.nativeSessionId ?? status.nativeSessionId ?? entry.boundNativeId ?? null,
            status: metrics ? { ...status, metrics } : status,
            ...(entry.supply && { activeBinding: this.sessionSupply(id, owner) }),
          };
        }),
    );
  }
  async status(id: string, owner = "host:host"): Promise<HarnessSessionStatus & { activeBinding?: SupplyActiveBinding }> {
    const s = this.requireSession(id, owner);
    const entry = this.sessions.get(id);
    const result = await s.status();
    if (this.sessions.get(id) === entry && (result.nativeSessionId || s.nativeSessionId)) {
      await this.syncNativeId(id, result.nativeSessionId);
    }
    const metrics = mergeMetrics(entry?.lastMetrics, result.metrics, entry?.configuredContextWindowTokens);
    const activeBinding = this.sessionSupply(id, owner);
    return { ...result, ...(metrics && { metrics }), ...(activeBinding && { activeBinding }) };
  }
  async send(id: string, text: string, options?: HarnessSendOptions, owner = "host:host") {
    if (options?.nativeCommand === true && this.getSession(id, owner) && this.sessions.get(id)?.continuation)
      throw nativeCommandNeedsContinuation();
    return this.runTurn(id, owner, options, (session, sendOptions, continuation) =>
      session.send(continuation ? continuation + "\n\n本轮用户消息：\n" + text : text, sendOptions));
  }

  async command(id: string, name: string, args?: string, messageId?: string, owner = "host:host") {
    const session = this.requireSession(id, owner);
    this.sessions.get(id)!.rollbackOpen = undefined;
    if (!session.invokeCommand) throw notSupported("Native command RPC unavailable.");
    const status = await session.status();
    if (this.getSession(id, owner) !== session) throw notFound("Harness session closed before command dispatch.");
    if (status.state !== "idle") throw busy("Native commands require an idle session.");
    const staticCommands = this.adapters.require(session.targetId).capabilities.nativeCommands ?? [];
    if (![...staticCommands, ...(status.availableCommands ?? [])].some(command => command.name === name && command.dispatch === "rpc"))
      throw notSupported("This native command is unavailable.");
    return this.runTurn(id, owner, { messageId }, (session, options) => session.invokeCommand!(name, args, options), true);
  }

  private async runTurn(id: string, owner: string, options: HarnessSendOptions | undefined,
    invoke: (session: HarnessSession, options: HarnessSendOptions, continuation?: string) => Promise<HarnessTurnResult>, command = false) {
    let s = this.requireSession(id, owner);
    let entry = this.sessions.get(id)!;
    entry.rollbackOpen = undefined;
    if (entry.sending || entry.rebinding) throw conflict("This session already has an active turn or supply rebind.");
    const messageId = options?.messageId ?? randomUUID();
    const turn: SendingTurn = { messageId, startedAtMs: Date.now(), started: false, finished: false, prevMetrics: entry.lastMetrics };
    const interrupted = (): HarnessTurnResult => ({
      messageId, nativeSessionId: s.nativeSessionId ?? "", accepted: false, complete: false, error: "The turn was interrupted before dispatch.",
    });
    entry.sending = turn;
    this.activityChanged();
    try {
      if (entry.prepareNextTurn) {
        const quotaScope = entry.quotaScope;
        const plan = await entry.prepareNextTurn({
          session: s, recordId: entry.recordId, command, quotaScopeIsCurrent: () => quotaScope !== undefined && entry.quotaScope === quotaScope,
          supplyFailure: entry.supplyFailure,
        });
        if (turn.cancelled) {
          await plan?.release?.().catch(() => {});
          return interrupted();
        }
        if (plan) {
          const previous = entry;
          s = await this.trackOpen(this.open(plan.targetId, plan.options, owner, plan, { id, previous }));
          previous.sending = undefined;
          previous.off();
          previous.offInvalidated?.();
          await previous.binding?.done.catch(() => {});
          if (previous.supply?.pendingPinnedSupplyId !== undefined) {
            await previous.supply.persist({ pendingPinnedSupplyId: undefined }).catch(error => {
              console.error("Could not clear the previous session's pending supply:", error);
            });
          }
          await previous.session.close().catch(() => {});
          await previous.release?.().catch(() => {});
          const current = this.sessions.get(id);
          if (current?.session !== s || current.closing) throw notFound("Harness session closed before dispatch.");
          entry = current;
          if (entry.quotaScope !== plan.quotaScope) throw failedPrecondition("The replacement account changed during startup.");
          turn.prevMetrics = entry.lastMetrics;
          this.emit(id, entry.supply ? { type: "notice", level: "info", code: "SUPPLY_POOL_SWITCHED", text: "已切换会话供给源。" }
            : { type: "notice", level: "info", code: "ACCOUNT_POOL_SWITCHED", text: "已切换到顺序池中的另一账号。" }, owner);
        }
        if (this.sessions.get(id) !== entry || entry.closing) throw notFound("Harness session closed before dispatch.");
        if (options?.nativeCommand === true && entry.continuation) throw nativeCommandNeedsContinuation();
      }
      if (turn.cancelled) return interrupted();
      turn.dispatched = true;
      turn.startedAtMs = Date.now();
      const timeoutMs = this.options.desktopStallTimeoutMs ?? DESKTOP_STALL_DEFAULT_MS;
      if (entry.watchDesktopStall && timeoutMs > 0) {
        let timer: NodeJS.Timeout;
        turn.desktopStall = {
          reset: () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              this.startTurn(id, turn, owner);
              this.emit(id, { type: "notice", messageId, level: "warn", code: DESKTOP_APPROVAL_STALL_CODE,
                text: formatDesktopStallNotice() }, owner);
            }, timeoutMs).unref();
          },
          clear: () => {
            clearTimeout(timer);
            turn.desktopStall = undefined;
          },
        };
        turn.desktopStall.reset();
      }
      let outcome: HarnessTurnResult;
      try {
        outcome = await invoke(s, { ...options, messageId }, command ? undefined : entry.continuation);
      } finally {
        turn.desktopStall?.clear();
      }
      const result = withTurnContextWindow(outcome, entry.configuredContextWindowTokens);
      if (!command && result.accepted) entry.continuation = undefined;
      if (entry.closing || entry.closedEvent) {
        if (!result.accepted) turn.usageSettled = true;
        else turn.bufferedUsage = mergeBufferedUsage(turn.bufferedUsage, result, s.id);
        if (entry.closing) await entry.closing.catch(() => {});
        if (result.accepted) this.settleTurnUsage(entry, turn, result);
        return result;
      }
      const incomplete = Boolean(result.error) || !result.complete;
      if (!incomplete && result.accepted) this.recordSupplyActivity(entry, turn);
      else if (entry.supply) entry.supplyFailure = turnSupplyFailure(result.error) ?? entry.supplyFailure;
      if (!turn.settled) {
        entry.lastMetrics = incomplete
          ? rollbackTurnSpeed(entry.lastMetrics, turn.prevMetrics)
          : commitTurnMetrics(entry.lastMetrics, result.metrics);
        turn.settled = true;
      }
      if (!turn.finished) {
        this.startTurn(id, turn, owner);
        const emittedUsage = result.accepted ? pickTurnUsage(result.turnUsage, turn.bufferedUsage?.turnUsage) : undefined;
        this.emit(id, incomplete
          ? turnFailedEvent(messageId, result.error || "Turn did not complete.", { ...result, turnUsage: emittedUsage }, s.id)
          : { type: "turn-completed", result: { ...result, messageId } }, owner);
        turn.finished = true;
      }
      this.settleTurnUsage(entry, turn, result);
      const nid = (result.nativeSessionId && result.nativeSessionId !== s.id ? result.nativeSessionId : undefined)
        ?? (s.nativeSessionId && s.nativeSessionId !== s.id ? s.nativeSessionId : undefined);
      if (nid) await this.syncNativeId(id, nid);
      return result;
    } catch (error) {
      if (turn.cancelled && !turn.dispatched) return interrupted();
      if (turn.dispatched && entry.supply) entry.supplyFailure = turnSupplyFailure(error) ?? entry.supplyFailure;
      const refused = !turn.dispatched || (!turn.started && isVortexError(error) && (error.code === "BUSY" || error.code === "CONFLICT" ||
        error.details?.code === DETAIL_CODES.ACCOUNT_POOL_EXHAUSTED ||
        (command && (error.code === "INVALID_ARGUMENT" || error.code === "NOT_SUPPORTED" || error.code === "NOT_FOUND"))));
      if ((entry.closing || entry.closedEvent) && !refused) {
        if (entry.closing) await entry.closing.catch(() => {});
        if (!entry.closing) this.settleTurnUsage(entry, turn);
        throw error;
      }
      if (!turn.settled && !refused) {
        entry.lastMetrics = rollbackTurnSpeed(entry.lastMetrics, turn.prevMetrics);
        turn.settled = true;
      }
      if (!turn.finished && !refused) {
        this.startTurn(id, turn, owner);
        this.emit(id, turnFailedEvent(messageId, error instanceof Error ? error.message : String(error), turn.bufferedUsage, s.id), owner);
        turn.finished = true;
      }
      if (!refused) this.settleTurnUsage(entry, turn);
      throw error;
    } finally {
      turn.lifetime?.abort();
      if (turn.usageRecording) await turn.usageRecording;
      if (turn.supplyRecording) await turn.supplyRecording;
      if (entry.binding && entry.bindNative) await entry.binding.done.catch(() => undefined);
      if (entry.sending === turn) entry.sending = undefined;
      this.activityChanged();
    }
  }

  private recordSupplyActivity(entry: SessionEntry, turn: SendingTurn) {
    const { supply } = entry;
    if (!supply || !turn.dispatched || turn.supplyRecording) return;
    const lastTurnAtMs = Date.now();
    supply.lastTurnAtMs = lastTurnAtMs;
    entry.supplyFailure = undefined;
    turn.supplyRecording = supply.persist({ lastTurnAtMs }).catch(error => {
      console.error("Could not persist session supply activity:", error);
    });
  }
  private settleTurnUsage(entry: SessionEntry, turn: SendingTurn, outcome?: HarnessTurnResult) {
    if (turn.usageSettled) return;
    if (outcome && !outcome.accepted) { turn.usageSettled = true; return; }
    const buffered = turn.bufferedUsage;
    const bestUsage = outcome ? pickTurnUsage(outcome.turnUsage, buffered?.turnUsage) : buffered?.turnUsage;
    if (!hasMeasurableUsage(bestUsage)) { if (outcome) turn.usageSettled = true; return; }
    turn.usageSettled = true;
    const s = entry.session;
    const nativeId = (outcome?.nativeSessionId && outcome.nativeSessionId !== s.id ? outcome.nativeSessionId : undefined)
      ?? buffered?.nativeSessionId ?? (s.nativeSessionId && s.nativeSessionId !== s.id ? s.nativeSessionId : undefined) ?? entry.boundNativeId;
    const endedAtMs = Date.now();
    const model = outcome?.metrics?.model ?? buffered?.metricsModel ?? entry.lastMetrics?.model;
    const persist = () => this.recordUsage(entry.usageAttribution, turn.startedAtMs, {
      ...outcome, messageId: turn.messageId,
      nativeTurnId: outcome?.nativeTurnId ?? buffered?.nativeTurnId,
      servedModel: outcome?.servedModel ?? buffered?.servedModel,
      turnUsage: bestUsage,
    }, nativeId, model, endedAtMs);
    turn.usageRecording = turn.usageRecording?.then(saved => saved || persist() || false) ?? persist();
  }
  private startTurn(id: string, turn: SendingTurn, owner: string) {
    if (turn.started) return;
    turn.started = true;
    this.emit(id, { type: "turn-started", messageId: turn.messageId }, owner);
  }
  async steer(id: string, text: string, options?: HarnessSteerOptions, owner = "host:host"): Promise<HarnessSteerResult> {
    const s = this.requireSession(id, owner);
    this.sessions.get(id)!.rollbackOpen = undefined;
    if (!s.steer) throw notSupported("Steer unavailable.");
    const result = await s.steer(text, options);
    if (result.accepted) {
      this.emit(id, { type: "notice", messageId: options?.messageId, level: "info", code: "STEER_ACCEPTED", text }, owner);
    }
    return result;
  }
  async history(id: string, options?: HarnessHistoryOptions, owner = "host:host") {
    const s = this.requireSession(id, owner);
    if (!s.history) throw notSupported("History unavailable.");
    return s.history(options);
  }
  async interrupt(id: string, owner = "host:host") {
    const s = this.requireSession(id, owner);
    const turn = this.sessions.get(id)?.sending;
    if (turn && !turn.dispatched) {
      turn.cancelled = true;
      return;
    }
    if (!s.interrupt) throw notSupported("Interrupt unavailable.");
    await s.interrupt();
  }
  async closeSession(id: string, owner = "host:host", rollbackHandoff = false) {
    const current = this.sessions.get(id);
    if (!current) {
      const pending = rollbackHandoff ? this.closedRollbacks.get(id) : undefined;
      if (pending?.owner === owner) {
        this.closedRollbacks.delete(id);
        await pending.binding?.catch(() => {});
        await pending.rollbackOpen();
        return;
      }
    }
    if (!current || current.owner !== owner) throw notFound("Harness session not found.");
    const s = current.session;
    current.sending?.desktopStall?.clear();
    if (rollbackHandoff) current.bindNative = undefined;
    return current.closing ??= Promise.resolve().then(async () => {
      let failure: { error: unknown } | undefined;
      try {
        await s.close();
      } catch (error) {
        failure = { error };
      } finally {
        await Promise.resolve();
        const turn = current.sending;
        if (turn?.dispatched) {
          if (!turn.finished) {
            this.startTurn(id, turn, current.owner);
            const buffered = turn.bufferedUsage;
            this.emit(id, turnFailedEvent(turn.messageId, buffered?.error ?? "Session closed.",
              { ...buffered, turnUsage: turn.usageSettled ? undefined : buffered?.turnUsage }, s.id), current.owner);
            turn.finished = true;
          }
          this.settleTurnUsage(current, turn);
        }
        if (current.bindNative) {
          const observedNativeId = turn?.bufferedUsage?.nativeSessionId ??
            (s.nativeSessionId && s.nativeSessionId !== s.id ? s.nativeSessionId : undefined);
          if (observedNativeId && observedNativeId !== current.boundNativeId) {
            await this.syncNativeId(id, observedNativeId).catch(() => {});
          }
          await current.binding?.done.catch(() => {});
        }
        await turn?.usageRecording?.catch(() => false);
        await Promise.allSettled([turn?.supplyRecording, current.rebinding]);
        const removed = this.sessions.get(id) === current;
        if (removed) this.sessions.delete(id);
        const rollback = rollbackHandoff ? current.rollbackOpen : undefined;
        current.rollbackOpen = undefined;
        try {
          if (removed) {
            current.off();
            current.offInvalidated?.();
          }
          if (rollback) {
            await current.binding?.done.catch(() => {});
            await rollback();
          }
        } catch (error) {
          failure ??= { error };
        } finally {
          try {
            await current.release?.();
          } finally {
            if (removed) this.emit(id, {
              ...(current.closedEvent ?? { type: "session-closed" }),
              ...(failure && { reason: failure.error instanceof Error ? failure.error.message : String(failure.error) }),
            }, current.owner);
          }
        }
      }
      if (failure) throw failure.error;
    });
  }
  activeSessionCount(): number {
    let count = this.opening.size;
    for (const entry of this.sessions.values()) if (entry.sending && !entry.sending.finished) count++;
    return count;
  }

  onActivityChanged(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  }

  private activityChanged() {
    if (this.pendingActivity || this.activityListeners.size === 0) return;
    this.pendingActivity = true;
    queueMicrotask(() => {
      this.pendingActivity = false;
      for (const listener of this.activityListeners) {
        try { listener(); } catch { /* isolate observers */ }
      }
    });
  }

  onSessionEvent(fn: (id: string, event: HarnessTurnEvent, owner: string) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  onSessionQuota(fn: (id: string, quota: HarnessQuotaUpdate) => void) {
    this.quotaListeners.add(fn);
    return () => { this.quotaListeners.delete(fn); };
  }

  private emit(id: string, event: HarnessTurnEvent, owner: string) {
    if (event.type === "turn-completed" || event.type === "turn-failed" || event.type === "session-closed") this.activityChanged();
    for (const listener of this.listeners) {
      try { listener(id, event, owner); } catch {}
    }
  }
  async shutdown() {
    this.closing = true;
    for (const cancel of this.pendingHandoffs) cancel(unavailable("Harness runtime is shutting down."));
    await Promise.allSettled(this.opening);
    await Promise.allSettled(Array.from(this.sessions, ([id, s]) => this.closeSession(id, s.owner)));
    this.closedRollbacks.clear();
  }
}
