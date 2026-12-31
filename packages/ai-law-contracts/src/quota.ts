import type { QuotaSampleHistory } from "./quota-forecast.js";

export type QuotaScopeKind = "gateway" | "account" | "harness";
export interface QuotaScopeRef { scope: QuotaScopeKind; id: string; bucket?: string }
export type QuotaModelFamily = "gemini" | "claude" | "openai" | "deepseek" | "other";
export interface HarnessModelQuotaResolution {
  /** Declared window buckets. Omitted for unrestricted models. */
  quotaBuckets?: readonly string[];
  /** Scope bucket for adapters that report runtime quota by model family. */
  quotaScopeBucket?: QuotaModelFamily;
}
export type QuotaState = "ok" | "low" | "exhausted" | "unknown" | "unsupported";
export type QuotaSource = "adapter-query" | "response-header" | "harness-event" | "runtime-error";
export type QuotaUnit = "usd" | "cny" | "credits" | "requests" | "tokens" | "percent";
export type QuotaAlertLevel = "low" | "exhausted";
export type QuotaConsumptionWindowKind = "5h" | "7d";
export type QuotaConsumptionAttributionMode = "exact" | "apportioned" | "unattributed";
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
  /** Declared model bucket this window is limited to. Omitted = shared across every model. */
  bucket?: string;
  /** Status explicitly reported by the provider, independent of the usage reading. */
  status?: "low" | "exhausted";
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

export const QUOTA_BALANCE_SERIES_KEY = "__balance__" as const;

export function quotaWindowSeriesKey(win: Pick<QuotaWindow, "key" | "bucket">): string {
  const bucket = win.bucket?.trim();
  return bucket ? `${bucket}:${win.key}` : win.key;
}

export interface QuotaConsumptionWindowSummary {
  windowKey: string;
  windowKind: QuotaConsumptionWindowKind;
  windowLabel?: string;
  consumedPercent: number;
  attributionMode: QuotaConsumptionAttributionMode;
}

export interface RowQuotaConsumptionSummary {
  fiveHourPercent?: number;
  sevenDayPercent?: number;
  attributionMode: QuotaConsumptionAttributionMode;
}

export interface UnifiedQuotaConsumptionSummary {
  windows: QuotaConsumptionWindowSummary[];
  hasApportioned: boolean;
}

export function classifyQuotaConsumptionWindow(
  { key, label = "", windowMinutes }: Pick<QuotaWindow, "key" | "label" | "windowMinutes">,
  source?: QuotaSource,
): QuotaConsumptionWindowKind | undefined {
  const names = [key, label].map(value => value.toLowerCase().replace(/[-_]+/g, " "));
  if (source === "runtime-error" || names.some(value => /\b(?:[io]?tpm|rpm|(?:requests?|tokens?) per minute)\b/.test(value))) return;
  if (windowMinutes !== undefined) return windowMinutes === 300 ? "5h" : windowMinutes === 10_080 ? "7d" : undefined;
  if (names.some(value => /\b(?:5\s*(?:h(?:ours?)?|hr?s?)|300\s*(?:m|min(?:utes?)?)|five\s+hours?)\b/.test(value))) return "5h";
  if (names.some(value => /\b(?:7\s*d(?:ays?)?|10080\s*(?:m|min(?:utes?)?)|seven\s+days?|weekly|1\s*w(?:eek)?)\b/.test(value))) return "7d";
}

function isRuntimeErrorWindow({ bucket }: Pick<QuotaWindow, "bucket">, runtimeErrorBuckets?: readonly string[]): boolean {
  return bucket !== undefined && runtimeErrorBuckets?.includes(bucket) === true;
}

export function isPeriodicQuotaWindow(
  window: Pick<QuotaWindow, "key" | "windowMinutes" | "bucket">,
  source?: QuotaSource,
  runtimeErrorBuckets?: readonly string[],
): boolean {
  const { key, windowMinutes } = window;
  if ((runtimeErrorBuckets?.length ? isRuntimeErrorWindow(window, runtimeErrorBuckets) : source === "runtime-error") ||
      /(?:^|[-_])(?:rpm|tpm|itpm|otpm)$/i.test(key)) return false;
  if (windowMinutes !== undefined && Number.isFinite(windowMinutes) && windowMinutes > 0) return windowMinutes >= 60;
  return /^(?:.+[-_])?(?:\d+[hdw]|daily|weekly|monthly|rpd|tpd|tpmonth)$/i.test(key);
}

/** Projects a periodic window whose observed resetsAt has elapsed. */
export function projectExpiredPeriodicWindow(window: QuotaWindow): QuotaWindow {
  const { resetsAt, remaining, status, ...values } = window;
  return {
    ...values,
    usedPercent: 0,
    resetElapsed: true,
    ...(values.limit !== undefined && Number.isFinite(values.limit) && values.limit > 0 && { remaining: values.limit }),
  };
}

export type SubscriptionRenewalMode = "once" | "monthly";
export interface SubscriptionOverride {
  /** Original local calendar date (YYYY-MM-DD), including the day to restore after shorter months. */
  date: string;
  renewalMode: SubscriptionRenewalMode;
}
export interface SubscriptionExpiry extends SubscriptionOverride {
  /** Whole days remaining for manual dates; signed whole days (truncated) for automatic timestamps. */
  daysRemaining: number;
  status: "normal" | "expiring" | "expired";
  source: "manual" | "auto";
  /** Exact automatic expiry timestamp (ISO); absent for manual date-only overrides. */
  expiresAt?: string;
  /** Exact signed milliseconds until expiry (negative once expired); absent for manual date-only overrides. */
  remainingMs?: number;
}

/** A subscription without a quota observation must sort before every real reading. */
export const UNOBSERVED_QUOTA_AT = "1970-01-01T00:00:00.000Z";

function validCalendarDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

export function isSubscriptionTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    validCalendarDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
}

export function needsSubscriptionRecheck(expiresAt: unknown, nowMs = Date.now()): boolean {
  return isSubscriptionTimestamp(expiresAt) && Date.parse(expiresAt) <= nowMs + 86_400_000;
}

function localDay(date: Date): string {
  return [String(date.getFullYear()).padStart(4, "0"), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

function nextMonthlyExpiry(anchor: string, today: string): string {
  if (anchor >= today) return anchor;
  const date = new Date(today);
  const inMonth = (month: number) => {
    date.setUTCMonth(month + 1, 0);
    date.setUTCDate(Math.min(Number(anchor.slice(8)), date.getUTCDate()));
    return date.toISOString().slice(0, 10);
  };
  const month = date.getUTCMonth();
  const current = inMonth(month);
  return current >= today ? current : inMonth(month + 1);
}

const DAY_MS = 86_400_000;

export function resolveSubscriptionExpiry(meta: Pick<QuotaMetadata, "subscriptionExpiresAt" | "subscriptionOverride"> | null | undefined,
  nowMs = Date.now()): SubscriptionExpiry | null {
  const now = new Date(nowMs);
  if (!meta || !Number.isFinite(now.getTime())) return null;
  const { subscriptionOverride: override, subscriptionExpiresAt: automatic } = meta;
  const manual = override && (override.renewalMode === "once" || override.renewalMode === "monthly") &&
    validCalendarDate(override.date) ? override : undefined;
  if (manual) {
    const today = localDay(now);
    const renewalMode = manual.renewalMode;
    const date = renewalMode === "monthly" ? nextMonthlyExpiry(manual.date, today) : manual.date;
    // Date-only ISO strings use UTC, so local DST transitions cannot shorten or lengthen a day here.
    const daysRemaining = (Date.parse(date) - Date.parse(today)) / DAY_MS;
    return { date, daysRemaining, source: "manual", renewalMode,
      status: daysRemaining < 0 ? "expired" : daysRemaining <= 3 ? "expiring" : "normal" };
  }
  if (!isSubscriptionTimestamp(automatic)) return null;
  const remainingMs = Date.parse(automatic) - nowMs;
  return {
    date: localDay(new Date(automatic)),
    daysRemaining: Math.trunc(remainingMs / DAY_MS) || 0,
    source: "auto",
    renewalMode: "once",
    expiresAt: automatic,
    remainingMs,
    status: remainingMs <= 0 ? "expired" : remainingMs <= 3 * DAY_MS ? "expiring" : "normal",
  };
}

export interface QuotaMetadata {
  /** Gateway scope only. The provider itself or the available group route supplying these metrics. */
  activeGatewayId?: string;
  /** Configured provider name, when present. The scope ID still identifies the original binding. */
  activeGatewayName?: string;
  planLabel?: string;
  subscriptionExpiresAt?: string;
  subscriptionOverride?: SubscriptionOverride;
  stale?: boolean;
  errorKind?: "transient" | "auth" | "retired" | "parse";
  consoleUrl?: string;
  bucketsGrouped?: boolean;
  cooldownUntil?: string;
  /** Window buckets affected by a scoped runtime limit. */
  runtimeErrorBuckets?: string[];
  /** Account spend control persists independently of subscription windows. */
  spendControlReached?: boolean;
  paidCreditsAvailable?: true;
  paidCreditsFallback?: boolean;
  rateLimited?: boolean;
  accountFingerprint?: string;
  sampleHistory?: QuotaSampleHistory;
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
  /** core.quota.changed only. Discard the old reading and retain the manual override. */
  observationInvalidated?: true;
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

export type HarnessQuotaUpdate = Omit<UnifiedQuotaSnapshot, "scope" | "scopeId" | "observationInvalidated"> & {
  servedModel?: string;
  /** Partial report for a window bucket. Null identifies the shared windows. */
  updatedWindowBucket?: string | null;
};
export interface QuotaListResult { items: UnifiedQuotaSnapshot[]; }
export interface QuotaGetResult { snapshot: UnifiedQuotaSnapshot | null; }

export interface QuotaChangedEvent {
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  snapshot: UnifiedQuotaSnapshot | null;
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

const quotaWindowShortLabels = new Set([
  "Claude 5h", "Claude 7d", "GPT 5h", "GPT 7d", "3P 5h", "3P 7d", "Gemini 5h", "Gemini 7d", "Gemini Argon 7d",
  "Opus 7d", "Sonnet 7d", "Spark 5h", "Spark 7d", "5h", "7d",
]);

export function isQuotaWindowShortLabel(label?: string): label is string {
  return label !== undefined && quotaWindowShortLabels.has(label);
}

export function normalizeQuotaBuckets(buckets?: readonly string[] | null): readonly string[] | undefined {
  if (!buckets?.length) return undefined;
  const kept: string[] = [];
  for (const raw of buckets) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!isValidQuotaBucket(value) || kept.includes(value)) continue;
    kept.push(value);
  }
  return kept.length ? kept : undefined;
}

export function resolveModelQuotaBucketsFromCatalog(
  model: string | null | undefined,
  catalog?: readonly { id: string; quotaBuckets?: readonly string[] }[],
): readonly string[] | undefined {
  const id = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!id) return undefined;
  const entry = catalog?.find(row => typeof row?.id === "string" && row.id.trim().toLowerCase() === id);
  return normalizeQuotaBuckets(entry?.quotaBuckets);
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
    window.status === "exhausted" || depleted(window.remaining) ||
    (!finite(window.remaining) && finite(window.usedPercent) && window.usedPercent >= 100))) return "exhausted";
  if (lowRatio(remaining, limit) || (finite(remaining) && finite(lowBalanceThreshold) && remaining <= lowBalanceThreshold) ||
      windows.some(window => window.status === "low" || (finite(window.usedPercent) && window.usedPercent >= 80) || lowRatio(window.remaining, window.limit))) {
    return "low";
  }
  return finite(remaining) || windows.some(window => finite(window.remaining) || finite(window.limit) || finite(window.usedPercent))
    ? "ok" : "unknown";
}

export function canKeepQuotaLowState({ state, source, remaining, windows }: Pick<HarnessQuotaUpdate, "state" | "source" | "remaining" | "windows">): boolean {
  return state === "low" && source !== "runtime-error" && !depleted(remaining) && !windows?.some(window => window.status === "exhausted");
}

export function canUsePaidQuotaFallback({ source, remaining, windows, paidCreditsAvailable, spendControlReached }:
  Pick<HarnessQuotaUpdate, "source" | "remaining" | "windows" | "paidCreditsAvailable" | "spendControlReached">): boolean {
  return !spendControlReached && paidCreditsAvailable === true && source !== "runtime-error" && !depleted(remaining) &&
    !windows?.some(window => window.status === "exhausted") &&
    windows?.some(window => isPeriodicQuotaWindow(window, source) && classifyQuotaState({ windows: [window] }) === "exhausted") === true;
}

export function isRuntimeQuotaCooldown({ source, state }: Pick<UnifiedQuotaSnapshot, "source" | "state">): boolean {
  return source === "runtime-error" && state === "exhausted";
}

/** A gateway rejection without a provider deadline requires fresh evidence of recovery. */
export function isIndefiniteGatewayExhaustion(snapshot?: {
  scope?: QuotaScopeKind; source: QuotaSource; state: QuotaState | "rate_limited"; resetsAt?: string;
}): boolean {
  return snapshot?.scope === "gateway" && snapshot.source === "runtime-error" && snapshot.state === "exhausted" && !snapshot.resetsAt;
}

export function runtimeQuotaCooldownEndsAt({ resetsAt, checkedAt }: Pick<UnifiedQuotaSnapshot, "resetsAt" | "checkedAt">): number {
  return resetsAt ? Date.parse(resetsAt) : Date.parse(checkedAt) + 120_000;
}

export function quotaWindowResetAt(window: QuotaWindow, snapshot: UnifiedQuotaSnapshot): number {
  if (window.resetsAt !== undefined) return Date.parse(window.resetsAt);
  const minutes = window.windowMinutes;
  if (!isPeriodicQuotaWindow(window, snapshot.source, snapshot.runtimeErrorBuckets) &&
      minutes !== undefined && minutes > 0 && Number.isInteger(minutes)) {
    return Date.parse(snapshot.checkedAt) + minutes * 60_000;
  }
  if (snapshot.runtimeErrorBuckets?.length) {
    if (isRuntimeErrorWindow(window, snapshot.runtimeErrorBuckets)) {
      return runtimeQuotaCooldownEndsAt({ checkedAt: snapshot.checkedAt,
        resetsAt: isRuntimeQuotaCooldown(snapshot) ? snapshot.resetsAt : undefined });
    }
    return NaN;
  }
  return isRuntimeQuotaCooldown(snapshot) && !isIndefiniteGatewayExhaustion(snapshot) ? runtimeQuotaCooldownEndsAt(snapshot) : NaN;
}

/** Prefer text for decisions while keeping the full provider report for display. */
export function effectiveQuotaWindows(windows: QuotaWindow[] = []): QuotaWindow[] {
  const text = windows.filter(window => window.group === "text");
  return text.length ? text : windows;
}

function hasSharedQuota({ remaining, paidCreditsAvailable, windows }: UnifiedQuotaSnapshot): boolean {
  return remaining !== undefined || paidCreditsAvailable === true || windows?.some(window => !window.bucket) === true;
}

/** A scoped hard limit leaves the shared quota as the account's overall baseline. */
export function accountQuotaUsesSharedBaseline(snapshot: UnifiedQuotaSnapshot): boolean {
  return snapshot.scope === "account" && snapshot.bucket === undefined && snapshot.source !== "runtime-error" &&
    hasSharedQuota(snapshot) && (Boolean(snapshot.runtimeErrorBuckets?.length) ||
      snapshot.windows?.some(window => window.bucket && window.status === "exhausted") === true);
}

/** Projects expiration without changing the stored observation. */
export function projectQuotaSnapshot(snapshot: UnifiedQuotaSnapshot, nowMs: number): UnifiedQuotaSnapshot {
  if (snapshot.state === "unsupported" || snapshot.errorKind === "auth") return snapshot;
  const { windows, resetsAt: observedReset, message, remaining, paidCreditsFallback, rateLimited, runtimeErrorBuckets, ...rest } = snapshot;
  const runtimeError = isRuntimeQuotaCooldown(snapshot);
  const scopedError = Boolean(runtimeErrorBuckets?.length);
  const cooldownEnd = runtimeError && !isIndefiniteGatewayExhaustion(snapshot) ? runtimeQuotaCooldownEndsAt(snapshot) : NaN;
  const resetsAt = observedReset ?? (Number.isFinite(cooldownEnd) ? new Date(cooldownEnd).toISOString() : undefined);
  const expiredReset = resetsAt !== undefined && Date.parse(resetsAt) <= nowMs;
  let expiredWindow = false;
  const projected = windows?.flatMap(window => {
    if (!(quotaWindowResetAt(window, snapshot) <= nowMs)) return [window];
    expiredWindow = true;
    return isPeriodicQuotaWindow(window, rest.source, runtimeErrorBuckets) ? [projectExpiredPeriodicWindow(window)] : [];
  });
  const activeBuckets = runtimeErrorBuckets?.filter(bucket => projected?.some(window => window.bucket === bucket));
  if (!expiredWindow && !expiredReset && activeBuckets?.length === runtimeErrorBuckets?.length) {
    return resetsAt === observedReset ? snapshot : { ...snapshot, resetsAt };
  }
  const runtimeActive = runtimeError && (scopedError ? Boolean(activeBuckets?.length) : !expiredReset);
  const usesSharedBaseline = accountQuotaUsesSharedBaseline(snapshot);
  const sharedWindows = usesSharedBaseline ? projected?.filter(window => !window.bucket) : projected;
  const observedWindows = usesSharedBaseline ? windows?.filter(window => !window.bucket) : windows;
  const resetWindows = scopedError && runtimeActive ? projected?.filter(window => isRuntimeErrorWindow(window, activeBuckets)) : sharedWindows;
  const reset = expiredReset || (scopedError && runtimeError && !runtimeActive)
    ? resetWindows?.flatMap(window => window.resetsAt ?? []).sort()[0]
    : resetsAt;
  const balance = runtimeError && !scopedError && expiredReset && remaining === 0 ? undefined : remaining;
  const { source } = rest;
  const stateWindows = effectiveQuotaWindows(sharedWindows);
  const observedStateWindows = effectiveQuotaWindows(observedWindows);
  const classified = stateWindows?.length || balance !== undefined
    ? classifyQuotaState({ remaining: balance, limit: rest.limit, windows: stateWindows })
    : windows?.length || rest.state === "exhausted" || rest.state === "low" ? "ok" : rest.state;
  const hadFullWindowLow = canKeepQuotaLowState({ ...snapshot, windows: stateWindows }) &&
    observedStateWindows?.some(window => classifyQuotaState({ windows: [window] }) === "exhausted");
  const creditsFallback = canUsePaidQuotaFallback({ ...rest, source, remaining: balance, windows: stateWindows });
  const regularState = (hadFullWindowLow || creditsFallback) && classified === "exhausted" ? "low" : classified;
  const state = rest.spendControlReached || runtimeActive || (!usesSharedBaseline && activeBuckets?.length) ? "exhausted" : regularState;
  const keepMessage = message && (rest.source !== "runtime-error" || (!expiredReset && state !== "ok" && (!scopedError || runtimeActive)))
    && (!hadFullWindowLow || classified === "exhausted");
  const hasFullSubscriptionWindow = stateWindows?.some(window =>
    isPeriodicQuotaWindow(window, source) && classifyQuotaState({ windows: [window] }) === "exhausted");
  return { ...rest, state,
    ...(scopedError && activeBuckets?.length && { runtimeErrorBuckets: activeBuckets }),
    ...(balance !== undefined && { remaining: balance }),
    ...(projected?.length && { windows: projected }), ...(reset && { resetsAt: reset }),
    ...(keepMessage && { message }),
    ...(state === "low" && hasFullSubscriptionWindow && (creditsFallback || paidCreditsFallback) && { paidCreditsFallback: true }),
    ...(!expiredReset && state !== "ok" && rateLimited !== undefined && { rateLimited }) };
}

export function quotaAlertLevel(state: QuotaState): QuotaAlertLevel | undefined {
  return state === "low" || state === "exhausted" ? state : undefined;
}

/**
 * Projects a quota snapshot down to the windows visible for a model's declared buckets.
 * Always keeps shared windows (no `bucket`) plus windows whose bucket is in `buckets`.
 */
export function projectQuotaForBuckets(
  snapshot: UnifiedQuotaSnapshot,
  buckets?: readonly string[] | null,
): UnifiedQuotaSnapshot {
  const normalized = normalizeQuotaBuckets(buckets);
  return normalized ? projectQuotaWindows(snapshot, normalized) : snapshot;
}

/** Uses shared quota for models without buckets when the account has a shared baseline. */
export function projectQuotaForModel(snapshot: UnifiedQuotaSnapshot, buckets?: readonly string[] | null): UnifiedQuotaSnapshot {
  if (buckets?.length) return projectQuotaForBuckets(snapshot, buckets);
  return hasSharedQuota(snapshot) ? projectQuotaWindows(snapshot, []) : snapshot;
}

function projectQuotaWindows(snapshot: UnifiedQuotaSnapshot, buckets: readonly string[]): UnifiedQuotaSnapshot {
  if (snapshot.state === "unsupported" || snapshot.errorKind === "auth") return snapshot;
  const { bucket, windows = [], runtimeErrorBuckets, state: originalState, resetsAt: originalReset, burnRate, paidCreditsFallback,
    message, rateLimited, cooldownUntil, remaining, limit, unit, balanceBreakdown, sampleHistory, ...rest } = snapshot;
  const scopedError = Boolean(runtimeErrorBuckets?.length);
  const kept = windows.filter(window => !window.bucket || buckets.includes(window.bucket));
  const fromRuntime = snapshot.source === "runtime-error";
  const balance = fromRuntime && !scopedError ? {} : { remaining, limit, unit, balanceBreakdown };
  let projectedHistory = sampleHistory;
  if (sampleHistory) {
    const seriesKeys = new Set(kept.map(quotaWindowSeriesKey));
    for (const window of kept) {
      if (window.bucket && !Object.hasOwn(sampleHistory, quotaWindowSeriesKey(window))) seriesKeys.add(window.key);
    }
    if (balance.remaining !== undefined) seriesKeys.add(QUOTA_BALANCE_SERIES_KEY);
    const entries = Object.entries(sampleHistory);
    const keptSeries = entries.filter(([key]) => seriesKeys.has(key));
    if (keptSeries.length < entries.length) projectedHistory = keptSeries.length ? Object.fromEntries(keptSeries) : undefined;
  }
  if (!scopedError && kept.length === windows.length && (originalState === "exhausted" || !accountQuotaUsesSharedBaseline(snapshot))) {
    if (projectedHistory === sampleHistory) return snapshot;
    const projected = { ...snapshot };
    if (projectedHistory) projected.sampleHistory = projectedHistory;
    else delete projected.sampleHistory;
    return projected;
  }

  const matchingErrors = runtimeErrorBuckets?.filter(value => buckets.includes(value));
  const scopedCooldown = Boolean(matchingErrors?.length);
  const runtimeCooldown = scopedCooldown || (!scopedError && isRuntimeQuotaCooldown(snapshot) && (bucket === undefined || buckets.includes(bucket)));
  const source = scopedCooldown ? "runtime-error" : snapshot.source;
  const paidMessage = /当前消耗付费积分|using paid credits/i.test(message ?? "");
  const common = { ...rest, source, ...balance, ...(projectedHistory && { sampleHistory: projectedHistory }),
    ...(bucket !== undefined && buckets.includes(bucket) && { bucket }),
    ...(matchingErrors?.length && { runtimeErrorBuckets: matchingErrors }) };
  if (!kept.length) {
    return { ...common, state: rest.spendControlReached || runtimeCooldown ? "exhausted" : snapshot.errorKind ? originalState : classifyQuotaState(balance),
      ...(runtimeCooldown && originalReset && { resetsAt: originalReset }),
      ...(message && (runtimeCooldown || (!fromRuntime && !paidMessage)) && { message }) };
  }

  const stateWindows = effectiveQuotaWindows(kept);
  const classified = classifyQuotaState({ ...balance, windows: stateWindows });
  const hasFullSubscriptionWindow = stateWindows.some(window =>
    isPeriodicQuotaWindow(window, source, matchingErrors) && classifyQuotaState({ windows: [window] }) === "exhausted");
  const creditsFallback = canUsePaidQuotaFallback({ ...snapshot, source, windows: stateWindows });
  const hadFullWindowLow = hasFullSubscriptionWindow && canKeepQuotaLowState({ ...snapshot, source, windows: stateWindows });
  const state = rest.spendControlReached || runtimeCooldown ? "exhausted" : snapshot.errorKind ? originalState
    : (hadFullWindowLow || creditsFallback) && classified === "exhausted" ? "low" : classified;

  const keepPaidFallback = state === "low" && hasFullSubscriptionWindow && (creditsFallback || hadFullWindowLow);
  const stateMatches = stateWindows.filter(window => classifyQuotaState({ windows: [window] }) === state);
  const pool = scopedCooldown ? kept.filter(window => isRuntimeErrorWindow(window, matchingErrors))
    : (state === "low" || state === "exhausted") && stateMatches.length ? stateMatches : stateWindows;
  const primaryKey = primaryQuotaWindowKey({ windows: pool });
  const accountReset = runtimeCooldown && !scopedError && bucket === undefined ? originalReset : undefined;
  const resetsAt = accountReset ?? pool.find(window => window.key === primaryKey)?.resetsAt ??
    pool.flatMap(window => window.resetsAt ?? []).sort()[0] ?? (runtimeCooldown ? originalReset : undefined);
  const keepReportDetails = fromRuntime ? runtimeCooldown : !scopedCooldown;

  return {
    ...common,
    state,
    windows: kept,
    ...(resetsAt !== undefined && { resetsAt }),
    ...(burnRate && (!burnRate.windowKey || kept.some(window => window.key === burnRate.windowKey)) && { burnRate }),
    ...(keepPaidFallback && (creditsFallback || paidCreditsFallback) && { paidCreditsFallback: true }),
    ...(keepReportDetails && {
      ...(message && (!paidMessage || !paidCreditsFallback || keepPaidFallback) && { message }),
      ...(rateLimited !== undefined && { rateLimited }),
      ...(cooldownUntil !== undefined && { cooldownUntil }),
    }),
  };
}

const windowOrder: readonly string[] = ["5h", "7d", "30d", "rpm", "tpm"];
function windowRank(key: string): number {
  const index = windowOrder.indexOf(key);
  return index === -1 ? windowOrder.length : index;
}

function windowPressure({ remaining, limit, usedPercent, status }: QuotaWindow): number {
  if (status === "exhausted" || depleted(remaining)) return 100;
  const measured = finite(remaining) && finite(limit) && limit > 0 ? (1 - remaining / limit) * 100 : finite(usedPercent) ? usedPercent : -Infinity;
  return status === "low" ? Math.max(80, measured) : measured;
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
