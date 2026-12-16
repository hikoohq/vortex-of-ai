export type QuotaScopeKind = "gateway" | "account" | "harness";
export interface QuotaScopeRef { scope: QuotaScopeKind; id: string; bucket?: string }
export type QuotaModelFamily = "gemini" | "claude" | "openai" | "deepseek" | "other";
export type QuotaState = "ok" | "low" | "exhausted" | "unknown" | "unsupported";
export type QuotaSource = "adapter-query" | "response-header" | "harness-event" | "runtime-error";
export type QuotaUnit = "usd" | "cny" | "credits" | "requests" | "tokens" | "percent";
export type QuotaAlertLevel = "low" | "exhausted";
export const CORE_QUOTA_CHANGED_EVENT = "core.quota.changed" as const;
export const QUOTA_AUTO_REFRESH_OFFLINE_MS = 60_000;
export const QUOTA_AUTO_REFRESH_ONLINE_MS = 5 * 60_000;

export interface QuotaRefreshInput {
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  /** Applies automatic freshness, backoff, concurrency, and cached fallback. */
  auto?: boolean;
}

export interface QuotaWindow {
  key: string;
  label?: string;
  poolId?: string;
  group?: string;
  models?: string[];
  windowMinutes?: number;
  usedPercent?: number;
  remaining?: number;
  limit?: number;
  unit?: QuotaUnit;
  resetsAt?: string;
  /** Set on read when the observed reset has elapsed. Omitted from persisted observations. */
  resetElapsed?: boolean;
}

export function isPeriodicQuotaWindow(
  { key, windowMinutes }: Pick<QuotaWindow, "key" | "windowMinutes">,
  source?: QuotaSource,
): boolean {
  if (source === "runtime-error" || /(?:^|[-_])(?:rpm|tpm|itpm|otpm)$/i.test(key)) return false;
  if (windowMinutes !== undefined && Number.isFinite(windowMinutes) && windowMinutes > 0) return windowMinutes >= 60;
  return /^(?:.+[-_])?(?:\d+[hdw]|daily|weekly|monthly|rpd|tpd|tpmonth)$/i.test(key);
}

/** Projects a periodic window whose observed resetsAt has elapsed. */
export function projectExpiredPeriodicWindow(window: QuotaWindow): QuotaWindow {
  const { resetsAt, remaining, ...values } = window;
  return {
    ...values,
    usedPercent: 0,
    resetElapsed: true,
    ...(values.limit !== undefined && Number.isFinite(values.limit) && values.limit > 0 && { remaining: values.limit }),
  };
}

export interface QuotaMetadata {
  planLabel?: string;
  stale?: boolean;
  errorKind?: "transient" | "auth" | "retired" | "parse";
  consoleUrl?: string;
  bucketsGrouped?: boolean;
  cooldownUntil?: string;
  paidCreditsFallback?: boolean;
  rateLimited?: boolean;
  accountFingerprint?: string;
  burnRate?: {
    windowKey?: string;
    percentPerHour: number;
    projectedExhaustedAt?: string;
    confidence: "medium" | "high";
  };
  balanceBreakdown?: Array<{
    label: string;
    amount: number;
    unit: QuotaUnit;
    kind?: "cash" | "grant" | "credits" | "key-limit" | "account-credits";
  }>;
}

export interface UnifiedQuotaSnapshot extends QuotaMetadata {
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  state: QuotaState;
  windows?: QuotaWindow[];
  remaining?: number;
  limit?: number;
  unit?: QuotaUnit;
  resetsAt?: string;
  source: QuotaSource;
  checkedAt: string;
  message?: string;
}

export type HarnessQuotaUpdate = Omit<UnifiedQuotaSnapshot, "scope" | "scopeId"> & { servedModel?: string };
export interface QuotaListResult { items: UnifiedQuotaSnapshot[]; }
export interface QuotaGetResult { snapshot: UnifiedQuotaSnapshot | null; }

export interface QuotaChangedEvent {
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  snapshot: UnifiedQuotaSnapshot;
}

export interface QuotaAlertDedupInput {
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  windowKey?: string;
  resetsAt?: string;
  level: QuotaAlertLevel;
  now?: Date;
}

const modelFamilies = [
  { bucket: "gemini", provider: "google", model: /(?:^|[^a-z0-9])(?:gemini|imagen|veo|gemma|palm)(?:$|[^a-z0-9])/ },
  { bucket: "claude", provider: "anthropic", model: /(?:^|[^a-z0-9])(?:claude|opus|sonnet|haiku)(?:$|[^a-z0-9])/ },
  { bucket: "openai", provider: "openai", model: /(?:^|[^a-z0-9])(?:gpt|chatgpt|codex|o1|o3|o4)(?:$|[^a-z0-9])/ },
  { bucket: "deepseek", provider: "deepseek", model: /(?:^|[^a-z0-9])deepseek(?:$|[^a-z0-9])/ },
] as const;

export function normalizeModelFamilyBucket(model?: string | null): QuotaModelFamily | undefined {
  const value = model?.trim().toLowerCase();
  if (!value) return undefined;
  const id = value.replace(/^(?:models\/)+/, "");
  const slash = id.indexOf("/");
  const provider = slash < 0 ? undefined : modelFamilies.find(family => family.provider === id.slice(0, slash));
  const name = provider ? id.slice(slash + 1) : id;
  return modelFamilies.find(family => family.model.test(name))?.bucket ?? provider?.bucket ?? "other";
}

export function quotaScopeKey({ scope, id, bucket }: QuotaScopeRef): string {
  return bucket ? `${scope}:${id}:${bucket}` : `${scope}:${id}`;
}

export function isValidQuotaBucket(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

export function isValidAccountFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
}

const finite = (value: number | undefined): value is number => Number.isFinite(value);
const depleted = (value: number | undefined) => finite(value) && value <= 0;
const lowRatio = (remaining: number | undefined, limit: number | undefined) =>
  finite(remaining) && finite(limit) && limit > 0 && remaining / limit <= 0.15;

export function classifyQuotaState({
  remaining, limit, windows = [], lowBalanceThreshold,
}: { remaining?: number; limit?: number; windows?: readonly QuotaWindow[]; lowBalanceThreshold?: number }): QuotaState {
  if (depleted(remaining) || windows.some(window =>
    depleted(window.remaining) || (!finite(window.remaining) && finite(window.usedPercent) && window.usedPercent >= 100))) return "exhausted";
  if (lowRatio(remaining, limit) || (finite(remaining) && finite(lowBalanceThreshold) && remaining <= lowBalanceThreshold) ||
      windows.some(window => (finite(window.usedPercent) && window.usedPercent >= 80) || lowRatio(window.remaining, window.limit))) {
    return "low";
  }
  return finite(remaining) || windows.some(window => finite(window.remaining) || finite(window.limit) || finite(window.usedPercent))
    ? "ok" : "unknown";
}

export function canKeepQuotaLowState({ state, source, remaining }: Pick<HarnessQuotaUpdate, "state" | "source" | "remaining">): boolean {
  return state === "low" && source !== "runtime-error" && !depleted(remaining);
}

export function isRuntimeQuotaCooldown({ source, state }: Pick<UnifiedQuotaSnapshot, "source" | "state">): boolean {
  return source === "runtime-error" && state === "exhausted";
}

export function runtimeQuotaCooldownEndsAt({ resetsAt, checkedAt }: Pick<UnifiedQuotaSnapshot, "resetsAt" | "checkedAt">): number {
  return resetsAt ? Date.parse(resetsAt) : Date.parse(checkedAt) + 120_000;
}

export function quotaWindowResetAt(window: QuotaWindow, snapshot: UnifiedQuotaSnapshot): number {
  if (window.resetsAt !== undefined) return Date.parse(window.resetsAt);
  const minutes = window.windowMinutes;
  if (!isPeriodicQuotaWindow(window, snapshot.source) && minutes !== undefined && minutes > 0 && Number.isInteger(minutes)) {
    return Date.parse(snapshot.checkedAt) + minutes * 60_000;
  }
  return isRuntimeQuotaCooldown(snapshot) ? runtimeQuotaCooldownEndsAt(snapshot) : NaN;
}

function textQuotaWindows(windows?: readonly QuotaWindow[]): QuotaWindow[] {
  return windows?.filter(window => window.group === "text") ?? [];
}

/** Projects expiration without changing the stored observation. */
export function projectQuotaSnapshot(snapshot: UnifiedQuotaSnapshot, nowMs: number): UnifiedQuotaSnapshot {
  if (snapshot.state === "unsupported") return snapshot;
  const { windows, resetsAt: observedReset, message, remaining, paidCreditsFallback, rateLimited, ...rest } = snapshot;
  const runtimeError = isRuntimeQuotaCooldown(snapshot);
  const cooldownEnd = runtimeError ? runtimeQuotaCooldownEndsAt(snapshot) : NaN;
  const resetsAt = observedReset ?? (Number.isFinite(cooldownEnd) ? new Date(cooldownEnd).toISOString() : undefined);
  const expiredReset = resetsAt !== undefined && Date.parse(resetsAt) <= nowMs;
  let expiredWindow = false;
  const projected = windows?.flatMap(window => {
    if (!(quotaWindowResetAt(window, snapshot) <= nowMs)) return [window];
    expiredWindow = true;
    return isPeriodicQuotaWindow(window, rest.source) ? [projectExpiredPeriodicWindow(window)] : [];
  });
  if (!expiredWindow && !expiredReset) return resetsAt === observedReset ? snapshot : { ...snapshot, resetsAt };
  const reset = expiredReset
    ? projected?.flatMap(window => window.resetsAt ?? []).sort()[0]
    : resetsAt;
  const balance = runtimeError && expiredReset && remaining === 0 ? undefined : remaining;
  const projectedText = textQuotaWindows(projected);
  const stateWindows = projectedText.length ? projectedText : projected;
  const observedStateWindows = projectedText.length ? textQuotaWindows(windows) : windows;
  const classified = stateWindows?.length || balance !== undefined
    ? classifyQuotaState({ remaining: balance, limit: rest.limit, windows: stateWindows })
    : windows?.length || rest.state === "exhausted" || rest.state === "low" ? "ok" : rest.state;
  const hadFullWindowLow = canKeepQuotaLowState(snapshot) &&
    observedStateWindows?.some(window => classifyQuotaState({ windows: [window] }) === "exhausted");
  const state = runtimeError && !expiredReset ? "exhausted" : hadFullWindowLow && classified === "exhausted" ? "low" : classified;
  const keepMessage = message && (rest.source !== "runtime-error" || (!expiredReset && state !== "ok"))
    && (!hadFullWindowLow || classified === "exhausted");
  const hasFullSubscriptionWindow = stateWindows?.some(window =>
    isPeriodicQuotaWindow(window, rest.source) && classifyQuotaState({ windows: [window] }) === "exhausted");
  return { ...rest, state, ...(balance !== undefined && { remaining: balance }),
    ...(projected?.length && { windows: projected }), ...(reset && { resetsAt: reset }),
    ...(keepMessage && { message }), ...(hasFullSubscriptionWindow && paidCreditsFallback !== undefined && { paidCreditsFallback }),
    ...(!expiredReset && state !== "ok" && rateLimited !== undefined && { rateLimited }) };
}

export function quotaAlertLevel(state: QuotaState): QuotaAlertLevel | undefined {
  return state === "low" || state === "exhausted" ? state : undefined;
}

const windowOrder: readonly string[] = ["5h", "7d", "30d", "rpm", "tpm"];
function windowRank(key: string): number {
  const index = windowOrder.indexOf(key);
  return index === -1 ? windowOrder.length : index;
}

function windowPressure({ remaining, limit, usedPercent }: QuotaWindow): number {
  if (depleted(remaining)) return 100;
  if (finite(remaining) && finite(limit) && limit > 0) return (1 - remaining / limit) * 100;
  return finite(usedPercent) ? usedPercent : -Infinity;
}

export function primaryQuotaWindowKey({ windows }: Pick<UnifiedQuotaSnapshot, "windows">): string {
  let primary: QuotaWindow | undefined, pressure = -Infinity;
  for (const window of windows ?? []) {
    const nextPressure = windowPressure(window);
    if (!primary || nextPressure > pressure || (nextPressure === pressure && windowRank(window.key) < windowRank(primary.key))) {
      primary = window;
      pressure = nextPressure;
    }
  }
  return primary?.key ?? "balance";
}

export function quotaAlertDedupKey({ scope, scopeId, bucket, windowKey, resetsAt, level, now }: QuotaAlertDedupInput): string {
  const cycle = resetsAt || (now ?? new Date()).toISOString().slice(0, 10);
  return [quotaScopeKey({ scope, id: scopeId, bucket }), windowKey || "balance", cycle, level].join(":");
}
