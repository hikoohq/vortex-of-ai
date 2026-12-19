import type { HarnessAuthFlowKind, HarnessAuthStartResult, HarnessAuthState } from "./harness.js";
import { isValidHikooId } from "./ids.js";
import {
  isPeriodicQuotaWindow, isRuntimeQuotaCooldown, projectQuotaForBuckets, projectQuotaSnapshot, quotaWindowResetAt,
  type UnifiedQuotaSnapshot,
} from "./quota.js";

export const HARNESS_ACCOUNTS_CHANGED_EVENT = "harness.accounts.changed" as const;
export const NATIVE_HARNESS_ACCOUNT_PREFIX = "native-" as const;
export const NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL = "本机原生" as const;

export function nativeHarnessAccountId(targetId: string): string {
  return `${NATIVE_HARNESS_ACCOUNT_PREFIX}${targetId}`;
}

export function isNativeHarnessAccountId(accountId: string | null | undefined): boolean {
  return typeof accountId === "string" && accountId.startsWith(NATIVE_HARNESS_ACCOUNT_PREFIX);
}

export function nativeHarnessAccountTargetId(accountId: string): string | undefined {
  if (!isNativeHarnessAccountId(accountId)) return undefined;
  const targetId = accountId.slice(NATIVE_HARNESS_ACCOUNT_PREFIX.length);
  return isValidHikooId(targetId) ? targetId : undefined;
}

export function isNativeHarnessAccount(
  account: Pick<HarnessAccountRecord, "id" | "isNative"> | null | undefined,
): boolean {
  return account?.isNative === true || isNativeHarnessAccountId(account?.id);
}

export interface HarnessAccountRecord {
  id: string;
  targetId: string;
  label: string;
  /** Built-in read-only local native login slot. */
  isNative?: true;
  accountLabel?: string;
  lastAuthState?: HarnessAuthState;
  lastCheckedAt?: string;
  priority?: number;
  enabled?: boolean;
  accountFingerprint?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HarnessAccountUsageRef {
  identityId: string;
  identityName: string;
  harnessId: string;
}

export type HarnessAccountPendingFlowSummary = { flowId: string; state: "pending"; startedAt: string };

export interface HarnessAccountSummary extends HarnessAccountRecord {
  rank: number;
  enabled: boolean;
  isPoolActive?: boolean;
  poolTier?: HarnessAccountPoolTier;
  usedBy: HarnessAccountUsageRef[];
  quota?: UnifiedQuotaSnapshot | null;
  pendingFlow?: HarnessAccountPendingFlowSummary;
}

export interface HarnessAccountsListResult { accounts: HarnessAccountSummary[] }

export type HarnessAccountPoolTier = "free-window" | "paid-credits" | "cooldown" | "exhausted" | "unavailable";

export interface HarnessAccountPoolCandidate {
  accountId: string;
  rank: number;
  enabled: boolean;
  tier: HarnessAccountPoolTier;
  reason?: "disabled" | "logged-out" | "auth" | "profile-unavailable" | "login-check-failed";
  resetsAt?: string;
}

export interface HarnessAccountPoolResolution {
  targetId: string;
  selectedAccountId: string | null;
  fallbackUsed: boolean;
  exhausted: boolean;
  earliestResetAt?: string;
  candidates: HarnessAccountPoolCandidate[];
}

export type HarnessAccountPoolDecision = HarnessAccountPoolResolution;

export interface HarnessAccountsOrderResult extends HarnessAccountsListResult {
  pool: HarnessAccountPoolDecision;
}

export interface HarnessAccountPoolRefreshResult {
  targetId: string;
  results: Array<{ accountId: string; snapshot: UnifiedQuotaSnapshot | null; error?: string }>;
  pool: HarnessAccountPoolDecision;
}

function poolCandidate(
  account: HarnessAccountRecord & { quota?: UnifiedQuotaSnapshot | null }, rank: number, nowMs: number,
  buckets?: readonly string[] | null,
): HarnessAccountPoolCandidate {
  const candidate = { accountId: account.id, rank, enabled: account.enabled !== false };
  if (!candidate.enabled) return { ...candidate, tier: "unavailable", reason: "disabled" };
  if (account.lastAuthState === "logged-out") return { ...candidate, tier: "unavailable", reason: "logged-out" };
  if (account.quota?.errorKind === "auth") return { ...candidate, tier: "unavailable", reason: "auth" };
  if (!account.quota) return { ...candidate, tier: "free-window" };

  const quota = projectQuotaForBuckets(projectQuotaSnapshot(account.quota, nowMs), buckets);
  const full = quota.windows?.filter(window => window.status === "exhausted" ||
    (window.remaining ?? Infinity) <= 0 || (window.usedPercent ?? 0) >= 100) ?? [];
  const subscriptionFull = full.some(window => isPeriodicQuotaWindow(window, quota.source));
  const balanceEmpty = quota.remaining !== undefined && quota.remaining <= 0;
  const paidFallback = !full.some(window => window.status === "exhausted") &&
    (quota.paidCreditsFallback === true || (quota.state === "low" &&
      ((quota.remaining ?? 0) > 0 || /(?:当前消耗付费积分|using paid credits)/i.test(quota.message ?? ""))));
  const runtimeCooldown = isRuntimeQuotaCooldown(quota);
  if (!runtimeCooldown && !balanceEmpty && subscriptionFull && paidFallback) return { ...candidate, tier: "paid-credits" };
  let tier: HarnessAccountPoolTier = "free-window";
  if (runtimeCooldown || (!balanceEmpty && full.length && !subscriptionFull)) tier = "cooldown";
  else if (balanceEmpty || subscriptionFull || quota.state === "exhausted") tier = "exhausted";
  if (tier === "free-window") return { ...candidate, tier };
  const resetTimes = full.length ? full.map(window => quotaWindowResetAt(window, quota)) : [Date.parse(quota.resetsAt ?? "")];
  if (runtimeCooldown || balanceEmpty || !resetTimes.some(time => time > nowMs)) resetTimes.push(Date.parse(quota.resetsAt ?? ""));
  const reset = Math.min(...resetTimes.filter(time => time > nowMs));
  return { ...candidate, tier, ...(Number.isFinite(reset) && { resetsAt: new Date(reset).toISOString() }) };
}

export function resolveHarnessAccountPool(
  targetId: string,
  accounts: readonly (HarnessAccountRecord & { quota?: UnifiedQuotaSnapshot | null })[],
  nowMs = Date.now(),
  buckets?: readonly string[] | null,
): HarnessAccountPoolDecision {
  const candidates = accounts.filter(account => account.targetId === targetId)
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    .map((account, index) => poolCandidate(account, index + 1, nowMs, buckets));
  const selected = candidates.find(candidate => candidate.tier === "free-window") ??
    candidates.find(candidate => candidate.tier === "paid-credits");
  const earliestResetAt = selected ? undefined : candidates.flatMap(candidate => candidate.resetsAt ?? []).sort()[0];
  return {
    targetId, selectedAccountId: selected?.accountId ?? null, fallbackUsed: selected?.tier === "paid-credits",
    exhausted: !selected, candidates, ...(earliestResetAt && { earliestResetAt }),
  };
}

export interface HarnessAccountAuthStatusResult {
  accountId: string;
  targetId: string;
  supported: boolean;
  state: HarnessAuthState;
  accountLabel?: string;
  accountFingerprint?: string;
  method?: HarnessAuthFlowKind;
  checkedAt?: string;
  reason?: string;
  pendingFlow?: HarnessAuthStartResult & { startedAt: string };
}

export interface HarnessAccountsChangedEvent {
  accountId: string;
  targetId?: string;
  action: "created" | "updated" | "removed" | "auth-changed" | "reordered";
  state?: HarnessAuthState;
  reason?: string;
}
