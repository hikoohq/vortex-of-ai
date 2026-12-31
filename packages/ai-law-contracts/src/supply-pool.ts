import { invalidArgument } from "./errors.js";
import type { GatewayProtocol, HarnessModelEndpoint } from "./harness.js";
import type { CoreIdentityRef } from "./identities.js";
import { isValidHikooId } from "./ids.js";
import {
  canUsePaidQuotaFallback, classifyQuotaState, effectiveQuotaWindows, isIndefiniteGatewayExhaustion, isPeriodicQuotaWindow,
  projectQuotaSnapshot, quotaWindowResetAt, type QuotaWindow, type UnifiedQuotaSnapshot,
} from "./quota.js";

export const SUPPLY_POOL_STRATEGIES = ["priority", "free-first", "session-round-robin"] as const;
export type SupplyPoolStrategy = (typeof SUPPLY_POOL_STRATEGIES)[number];
export type SupplyEntryId = `acct:${string}` | `gw:${string}:${string}`;

export interface SoftHardThresholds {
  softThresholdPercent: number;
  hardThresholdPercent: number;
}

export type SupplyPoolEntry = { enabled: boolean; thresholds?: SoftHardThresholds } & (
  | { id: `acct:${string}`; kind: "account"; accountId: string }
  | { id: `gw:${string}:${string}`; kind: "gateway"; gatewayId: string; lockedModelId: string }
);

export interface SupplyPoolPolicy extends Partial<SoftHardThresholds> {
  strategy: SupplyPoolStrategy;
}

export interface HarnessSupplyPoolDocument {
  specVersion: "1";
  targetId: string;
  entries: SupplyPoolEntry[];
  policy: SupplyPoolPolicy;
}

export interface IdentitySupplyConfig {
  mode: "follow-base" | "locked-whitelist";
  overrides?: Record<string, "on" | "off">;
  whitelist?: string[];
  orderOverride?: string[];
  strategyOverride?: SupplyPoolStrategy;
  thresholdsOverride?: SoftHardThresholds;
  entryThresholdsOverride?: Record<string, SoftHardThresholds>;
}

export type SupplyQuotaClass = "periodic-window" | "free-exhausted-paid-credits" | "unmetered-api-key" | "unknown-observation";
export type SupplyQuotaBand = "above-soft" | "below-soft" | "below-hard" | "unavailable";
export interface GatewayThresholdPolicy extends SoftHardThresholds {
  enabled: boolean;
  mode: "enforced" | "advisory";
}

export interface GatewayIssueEndpointInput {
  gatewayId: string;
  targetId: string;
  protocol: GatewayProtocol;
  lockedModelId?: string;
  sessionAffinityKey: string;
  thresholdPolicy?: GatewayThresholdPolicy;
  identityId?: string;
  workspaceId?: string;
  memberId?: string;
  secretaryId?: string;
  recordId?: string;
  workspacePath?: string;
}

export interface GatewayIssueEndpointResult {
  leaseId: string;
  endpoint: HarnessModelEndpoint;
  executionContext?: GatewayThresholdPolicy["mode"];
}

export interface GatewayUpdateLeasePolicyInput {
  updates: { leaseId: string; thresholdPolicy: GatewayThresholdPolicy }[];
}

export interface GatewayUpdateLeasePolicyResult { updated: string[]; ignored: string[] }

export interface GatewayPoolEvaluationInput {
  entryId: string;
  gatewayId: string;
  lockedModelId: string;
  sessionAffinityKey?: string;
  policy?: GatewayThresholdPolicy | Partial<SoftHardThresholds>;
}

export interface GatewayEvaluatePoolEntriesInput { entries: GatewayPoolEvaluationInput[]; nowMs?: number }

export interface SupplyQuotaAssessment {
  available: boolean;
  band: SupplyQuotaBand;
  quotaClass: SupplyQuotaClass;
  unblockAt?: string;
  unavailableReason?: string;
}

export interface GatewayPoolEntryEvaluation extends SupplyQuotaAssessment {
  entryId: string;
  activeRoute?: { providerId: string; providerName?: string; snapshot?: UnifiedQuotaSnapshot | null };
  hasAlternativeInGroup: boolean;
}

export interface GatewayEvaluatePoolEntriesResult { entries: GatewayPoolEntryEvaluation[] }

export interface SupplyPoolCandidate extends SupplyQuotaAssessment {
  entry: SupplyPoolEntry;
  isNative?: boolean;
  policy: GatewayThresholdPolicy;
  snapshot?: UnifiedQuotaSnapshot;
  activeRoute?: GatewayPoolEntryEvaluation["activeRoute"];
  hasAlternativeInGroup?: boolean;
}

export interface PoolBlocked { reason: "all_below_hard" | "no_available_supply"; unblockAt?: string }

export interface SupplyPoolResolveResult {
  selectedEntry?: SupplyPoolEntry;
  candidates: SupplyPoolCandidate[];
  poolBlocked?: PoolBlocked;
  advisory?: { level: "soft" | "hard"; currentEntry: SupplyPoolEntry; recommendedNextEntry?: SupplyPoolEntry };
}

export interface SupplyActiveBinding {
  entryId: string;
  isNative?: boolean;
  lastTurnAtMs?: number;
  sessionRecordId?: string;
  bindingEpoch?: number;
  activeProviderId?: string;
}

export interface SupplyPoolResolveInput {
  ref: CoreIdentityRef;
  callerScope: "member" | "human";
  activeBinding?: SupplyActiveBinding;
  pinnedSupplyId?: string;
}

export interface SupplyPoolsGetInput { targetId: string }

export interface SupplyIdentityOverride { identityId: string; name: string; supply: IdentitySupplyConfig }

export interface SupplyPoolsGetResult {
  pool: HarnessSupplyPoolDocument;
  overrides: SupplyIdentityOverride[];
  diagnostics: { identityId: string; code: "GATEWAY_LOCKED_MODEL_REQUIRED"; gatewayId: string }[];
}

export interface SupplyPoolsSaveInput extends SupplyPoolsGetInput {
  entries: SupplyPoolEntry[];
  policy?: SupplyPoolPolicy;
}

/** A draft supplies only targetId to add a disabled pool entry without changing a saved identity. */
export type SupplyPoolsAddEntryFromIdentityInput = {
  entry: { kind: "account"; accountId: string } | { kind: "gateway"; gatewayId: string; lockedModelId: string };
} & (SupplyPoolsGetInput | { identityId: string; expectedDocument?: Record<string, unknown> });

export interface SupplyPoolsResetIdentityOverridesInput { identityId: string; entryId?: string }
export interface SessionsRebindSupplyInput { sessionId: string; pinnedSupplyId: string | null }
export interface SessionsRebindSupplyResult { pendingPinnedSupplyId: string | null }

export function isLockedSupplyModelId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}*]/u.test(value);
}

export function isSupplyEntryId(value: unknown): value is SupplyEntryId {
  if (typeof value !== "string") return false;
  if (value.startsWith("acct:")) return isValidHikooId(value.slice(5));
  const match = /^gw:([^:]+):(.*)$/u.exec(value);
  return !!match && isValidHikooId(match[1]) && isLockedSupplyModelId(match[2]);
}

export function parseThresholdsInput(input?: unknown): SoftHardThresholds {
  const empty = (value: unknown) => value === undefined || value === null || value === "" || value === 0;
  if (empty(input)) return { softThresholdPercent: 0, hardThresholdPercent: 0 };
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw invalidArgument("Expected soft and hard thresholds.");
  const values = input as Record<string, unknown>;
  const soft = empty(values.softThresholdPercent) ? 0 : values.softThresholdPercent;
  const hard = empty(values.hardThresholdPercent) ? 0 : values.hardThresholdPercent;
  if (typeof soft !== "number" || typeof hard !== "number" || !Number.isFinite(soft) || !Number.isFinite(hard) ||
      hard < 0 || hard > soft || soft > 100) {
    throw invalidArgument("Thresholds must satisfy 0 <= hard <= soft <= 100.");
  }
  return { softThresholdPercent: soft, hardThresholdPercent: hard };
}

export function normalizePoolThresholds(policy?: Partial<SoftHardThresholds> | null): SoftHardThresholds {
  return parseThresholdsInput(policy);
}

export function thresholdsEnabled({ softThresholdPercent, hardThresholdPercent }: SoftHardThresholds): boolean {
  return softThresholdPercent > 0 || hardThresholdPercent > 0;
}

export function effectiveThresholds(entry: SupplyPoolEntry, policy?: SupplyPoolPolicy, identity?: IdentitySupplyConfig): SoftHardThresholds {
  return identity?.entryThresholdsOverride?.[entry.id] ?? identity?.thresholdsOverride ?? entry.thresholds ?? normalizePoolThresholds(policy);
}

export function gatewayThresholdPolicy(thresholds: SoftHardThresholds, mode: GatewayThresholdPolicy["mode"]): GatewayThresholdPolicy {
  return { ...thresholds, enabled: thresholdsEnabled(thresholds), mode };
}

function remainingPercent(window: QuotaWindow): number | undefined {
  if (window.status === "exhausted" || window.remaining === 0) return 0;
  if (window.usedPercent !== undefined && Number.isFinite(window.usedPercent)) return Math.max(0, 100 - window.usedPercent);
  if (window.remaining === undefined || !Number.isFinite(window.remaining)) return;
  if (window.unit === "percent") return window.remaining;
  if (window.limit !== undefined && Number.isFinite(window.limit) && window.limit > 0) return 100 * window.remaining / window.limit;
}

function quotaWindows(snapshot: UnifiedQuotaSnapshot): QuotaWindow[] {
  return effectiveQuotaWindows(snapshot.windows);
}

export function quotaClassify(snapshot?: UnifiedQuotaSnapshot | null): SupplyQuotaClass {
  if (!snapshot) return "unknown-observation";
  const windows = quotaWindows(snapshot);
  const paidCreditsAvailable = snapshot.paidCreditsAvailable || (snapshot.paidCreditsFallback === true && (snapshot.remaining ?? 0) > 0)
    ? true : undefined;
  if (canUsePaidQuotaFallback({ ...snapshot, windows, paidCreditsAvailable })) return "free-exhausted-paid-credits";
  if (windows.some(window => isPeriodicQuotaWindow(window, snapshot.source, snapshot.runtimeErrorBuckets) && remainingPercent(window) !== undefined))
    return "periodic-window";
  return snapshot.state === "unknown" || snapshot.state === "unsupported" ? "unknown-observation" : "unmetered-api-key";
}

export function sourceUnblockAt(snapshot: UnifiedQuotaSnapshot, hard = 0, nowMs = Date.now()): string | undefined {
  if (snapshot.errorKind === "auth" || snapshot.errorKind === "retired" || snapshot.spendControlReached || isIndefiniteGatewayExhaustion(snapshot)) return;
  const deadlines = quotaWindows(snapshot).filter(window => {
    if (classifyQuotaState({ windows: [window] }) === "exhausted") return true;
    return hard > 0 && isPeriodicQuotaWindow(window, snapshot.source, snapshot.runtimeErrorBuckets) && (remainingPercent(window) ?? Infinity) <= hard;
  }).map(window => quotaWindowResetAt(window, snapshot));
  if (deadlines.some(deadline => !Number.isFinite(deadline) || deadline <= nowMs)) return;
  for (const value of [snapshot.resetsAt, snapshot.cooldownUntil]) {
    const deadline = value ? Date.parse(value) : NaN;
    if (deadline > nowMs) deadlines.push(deadline);
  }
  if (deadlines.length) return new Date(Math.max(...deadlines)).toISOString();
}

export function poolUnblockAt(values: Iterable<string | undefined>): string | undefined {
  let earliest = Infinity;
  for (const value of values) {
    const timestamp = value ? Date.parse(value) : NaN;
    if (timestamp < earliest) earliest = timestamp;
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : undefined;
}

export function assessSupplyQuota(raw: UnifiedQuotaSnapshot | null | undefined, policy: GatewayThresholdPolicy,
  nowMs: number): SupplyQuotaAssessment {
  const snapshot = raw && projectQuotaSnapshot(raw, nowMs);
  const quotaClass = quotaClassify(snapshot);
  if (!snapshot) return { available: true, band: "above-soft", quotaClass };
  const { hardThresholdPercent: hard, softThresholdPercent: soft, enabled } = policy;
  const windows = quotaWindows(snapshot);
  const paid = quotaClass === "free-exhausted-paid-credits";
  const unavailableReason = snapshot.errorKind === "auth" || snapshot.errorKind === "retired" ? snapshot.errorKind
    : snapshot.cooldownUntil && Date.parse(snapshot.cooldownUntil) > nowMs ||
      snapshot.rateLimited && (!snapshot.resetsAt || Date.parse(snapshot.resetsAt) > nowMs) ? "cooldown"
    : snapshot.spendControlReached || !paid && (snapshot.state === "exhausted" ||
      classifyQuotaState({ remaining: snapshot.remaining, limit: snapshot.limit, windows }) === "exhausted" ||
      windows.some(window => remainingPercent(window) === 0)) ? "exhausted" : undefined;
  if (unavailableReason) {
    const enforcedHard = enabled && policy.mode === "enforced" ? hard : 0;
    return { available: false, band: "unavailable", quotaClass, unavailableReason, unblockAt: sourceUnblockAt(snapshot, enforcedHard, nowMs) };
  }
  const periodic = windows.filter(window => isPeriodicQuotaWindow(window, snapshot.source, snapshot.runtimeErrorBuckets));
  const percent = Math.min(...periodic.map(window => remainingPercent(window) ?? Infinity));
  const band = !enabled ? "above-soft" : paid && policy.mode === "enforced" || hard > 0 && percent <= hard ? "below-hard"
    : soft > 0 && percent <= soft ? "below-soft" : "above-soft";
  const blocked = band === "below-hard" && policy.mode === "enforced";
  return { available: !blocked, band, quotaClass,
    ...(blocked && { unavailableReason: "all_below_hard", unblockAt: sourceUnblockAt(snapshot, hard, nowMs) }) };
}

export function cacheTtlMs(provider?: string, ttl?: string): number {
  const long = /(?:^|[\W_])(?:openai|codex|deepseek|opencode[-_ ]go)(?:$|[\W_])/i.test(provider ?? "") ||
    ttl === "1h" && /(?:anthropic|claude)/i.test(provider ?? "");
  return long ? 3_600_000 : 300_000;
}

function normalizeSupplyCandidate(row: SupplyPoolCandidate, mode: GatewayThresholdPolicy["mode"], nowMs: number): SupplyPoolCandidate {
  const { policy, band, available, unavailableReason } = row;
  const threshold = unavailableReason === "all_below_hard";
  const disabled = !policy.enabled || !thresholdsEnabled(policy);
  const genuine = band === "unavailable" || unavailableReason !== undefined && !threshold;
  if (genuine) return available || band !== "unavailable" ? { ...row, available: false, band: "unavailable" } : row;
  if (threshold && !disabled && mode === "enforced") return { ...row, available: false, band: "below-hard" };
  if (threshold || !available && (disabled || mode === "advisory") && (band === "below-soft" || band === "below-hard")) {
    const real = assessSupplyQuota(row.snapshot ?? row.activeRoute?.snapshot, { ...policy, enabled: false }, nowMs);
    if (!real.available) return { ...row, ...real };
    return { ...row, available: true, band: disabled ? "above-soft" : threshold ? "below-hard" : band,
      unavailableReason: undefined, unblockAt: undefined };
  }
  return row;
}

export function resolveSupplyPool(observed: SupplyPoolCandidate[], selection: {
  strategy: SupplyPoolStrategy;
  mode: GatewayThresholdPolicy["mode"];
  cursor?: number;
  activeEntryId?: string;
  isCacheHot?: boolean;
  pinnedSupplyId?: string;
  nowMs?: number;
}): SupplyPoolResolveResult {
  const { mode, pinnedSupplyId, strategy } = selection;
  const now = selection.nowMs ?? Date.now();
  const candidates = observed.map(row => normalizeSupplyCandidate(row, mode, now));
  const usable = (row: SupplyPoolCandidate) => row.available;
  const rankBand = (row: SupplyPoolCandidate) => row.policy.enabled && thresholdsEnabled(row.policy) ? row.band : "above-soft";
  const pinned = pinnedSupplyId && candidates.find(row => row.entry.id === pinnedSupplyId);
  const active = candidates.find(row => row.entry.id === selection.activeEntryId);
  const relevant = pinnedSupplyId ? (pinned ? [pinned] : []) : candidates;
  const eligible = relevant.filter(usable);
  const above = eligible.filter(row => rankBand(row) === "above-soft" && row.quotaClass !== "free-exhausted-paid-credits");
  const paid = eligible.filter(row => row.quotaClass === "free-exhausted-paid-credits");
  const remaining = eligible.filter(row => rankBand(row) !== "above-soft" && row.quotaClass !== "free-exhausted-paid-credits");
  const best = above.length ? above : remaining.length ? remaining : paid;
  const freeFirst = strategy === "free-first" ? best.find(row => row.quotaClass === "periodic-window") ??
    best.find(row => row.quotaClass !== "unknown-observation") : undefined;
  const retain = active && usable(active) && (mode === "advisory" || !active.policy.enabled || selection.isCacheHot ||
    rankBand(active) !== "below-soft" || !above.length);
  const selected = pinnedSupplyId ? eligible[0] : retain ? active
    : freeFirst ?? best[strategy === "session-round-robin" && best.length ? (selection.cursor ?? 0) % best.length : 0];
  if (!selected) {
    const reason = mode === "enforced" && relevant.some(row => rankBand(row) === "below-hard" && row.unavailableReason === "all_below_hard")
      ? "all_below_hard" : "no_available_supply";
    const unblockAt = poolUnblockAt(relevant.map(row => row.unblockAt));
    return { candidates, poolBlocked: { reason, ...(unblockAt && { unblockAt }) } };
  }
  const band = selected.band;
  const next = candidates.find(row => row.available && row.entry.id !== selected.entry.id && rankBand(row) === "above-soft") ??
    candidates.find(row => row.available && row.entry.id !== selected.entry.id);
  const advisory = mode === "advisory" && rankBand(selected) !== "above-soft" && (band === "below-soft" || band === "below-hard")
    ? { level: band === "below-hard" ? "hard" as const : "soft" as const, currentEntry: selected.entry,
      ...(next && { recommendedNextEntry: next.entry }) } : undefined;
  return { selectedEntry: selected.entry, candidates, ...(advisory && { advisory }) };
}
