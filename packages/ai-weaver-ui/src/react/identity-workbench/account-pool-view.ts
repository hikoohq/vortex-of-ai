import {
  classifyQuotaState,
  isPeriodicQuotaWindow,
  isRuntimeQuotaCooldown,
  projectQuotaSnapshot,
  quotaWindowResetAt,
  resolveHarnessAccountPool,
  runtimeQuotaCooldownEndsAt,
  type HarnessAccountPoolDecision,
  type HarnessAccountPoolRefreshResult,
  type HarnessAccountPoolTier,
  type HarnessAccountSummary,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import type { NoticeTone } from "../controls.js";
import { useQuotaExpiryWakeup } from "../quota-components/hooks.js";
import type {
  QuotaDisplaySnapshot,
  QuotaDisplayState,
  QuotaInlinePoolItem,
} from "../quota-components/types.js";

const MAX_POOL_EXPIRY_TIMER_MS = 24 * 60 * 60 * 1000;

export type AccountPoolStatusKind =
  | "empty"
  | "active"
  | "all-disabled"
  | "auth-required"
  | "rate-limited"
  | "exhausted";

/**
 * Classifies a `HarnessAccountPoolDecision` into an honest UI status that
 * distinguishes logged-out / auth-error and all-disabled pools from true
 * quota exhaustion or temporary rate-limit cooldown.
 */
export function classifyAccountPoolStatus(
  decision: HarnessAccountPoolDecision,
): AccountPoolStatusKind {
  if (decision.candidates.length === 0) return "empty";
  if (decision.selectedAccountId !== null) return "active";
  const enabledCandidates = decision.candidates.filter((c) => c.enabled);
  if (enabledCandidates.length === 0) return "all-disabled";
  if (enabledCandidates.some((c) => c.tier === "exhausted")) return "exhausted";
  if (enabledCandidates.some((c) => c.tier === "cooldown")) return "rate-limited";
  return "auth-required";
}

/**
 * Converts a `UnifiedQuotaSnapshot` (gateway, harness, or account) into the
 * unified `QuotaDisplaySnapshot` contract, projecting expired windows/cooldowns
 * at `nowMs` and preserving `rate_limited` metadata.
 */
export function quotaToDisplaySnapshot(
  quota: UnifiedQuotaSnapshot | null | undefined,
  nowMs = Date.now(),
): QuotaDisplaySnapshot | null {
  if (!quota) return null;
  const projected = quota.state === "unsupported" ? quota : projectQuotaSnapshot(quota, nowMs);
  const isRateLimited =
    projected.state !== "unsupported" &&
    (projected.rateLimited === true || isRuntimeQuotaCooldown(projected));
  const state: QuotaDisplayState = isRateLimited ? "rate_limited" : projected.state;
  const { rateLimited: _dropRateLimited, ...rest } = projected;
  return {
    ...rest,
    state,
    ...(isRateLimited ? { rateLimited: true } : {}),
  };
}

/**
 * Converts a `HarnessAccountSummary`'s cached quota snapshot + pool tier into the
 * unified `QuotaDisplaySnapshot` contract, projecting at `nowMs`, preserving
 * `rate_limited` vs `exhausted`, and clearing stale `paidCreditsFallback` once
 * no full periodic subscription window remains.
 */
export function accountQuotaToDisplaySnapshot(
  account: Pick<HarnessAccountSummary, "id" | "quota" | "poolTier" | "lastAuthState">,
  tierOverride?: HarnessAccountPoolTier,
  nowMs = Date.now(),
): QuotaDisplaySnapshot | null {
  const tier = tierOverride ?? account.poolTier;
  if (!account.quota) return null;
  const base = account.quota;
  const projected = base.state === "unsupported" ? base : projectQuotaSnapshot(base, nowMs);

  let state: QuotaDisplayState = projected.state;
  if (
    projected.state !== "unsupported" &&
    (tier === "cooldown" || projected.rateLimited === true || isRuntimeQuotaCooldown(projected))
  ) {
    state = "rate_limited";
  }

  const windows = projected.windows ?? [];
  const hasPeriodicWindows = windows.some((w) => isPeriodicQuotaWindow(w, projected.source));
  const hasFullPeriodicWindow = windows.some(
    (w) => isPeriodicQuotaWindow(w, projected.source) && classifyQuotaState({ windows: [w] }) === "exhausted",
  );
  const paidCreditsFallback =
    state === "low" &&
    (hasPeriodicWindows
      ? hasFullPeriodicWindow && (tier === "paid-credits" || projected.paidCreditsFallback === true)
      : tier === "paid-credits" || projected.paidCreditsFallback === true);

  const { paidCreditsFallback: _dropPaid, rateLimited: _dropRateLimited, ...rest } = projected;
  return {
    ...rest,
    state,
    ...(state === "rate_limited" ? { rateLimited: true } : {}),
    ...(paidCreditsFallback ? { paidCreditsFallback: true } : {}),
  };
}

/**
 * Computes the earliest future reset or cooldown timestamp across a set of accounts
 * so parent views can wake up and recompute pool selection/paid-fallback at expiry.
 */
export function earliestAccountPoolExpiryMs(
  accounts: readonly Pick<HarnessAccountSummary, "quota">[],
  nowMs = Date.now(),
): number | null {
  let earliest = Infinity;
  const considerMs = (ms: number) => {
    if (Number.isFinite(ms) && ms > nowMs && ms < earliest) earliest = ms;
  };
  const considerIso = (iso?: string) => {
    if (!iso) return;
    considerMs(Date.parse(iso));
  };
  for (const acc of accounts) {
    const q = acc.quota;
    if (!q || q.state === "unsupported") continue;
    considerIso(q.resetsAt);
    if (q.source === "runtime-error") considerIso(q.cooldownUntil);
    if (isRuntimeQuotaCooldown(q)) {
      considerMs(runtimeQuotaCooldownEndsAt(q));
    }
    if (q.windows) {
      for (const win of q.windows) {
        considerMs(quotaWindowResetAt(win, q));
      }
    }
  }
  if (!Number.isFinite(earliest) || earliest - nowMs > MAX_POOL_EXPIRY_TIMER_MS) return null;
  return earliest;
}

/**
 * Schedules a single wake-up at the earliest upcoming account-pool window or
 * cooldown expiry so parent pool decisions flip automatically without external events.
 */
export function useAccountPoolExpiryClock(
  accounts: readonly Pick<HarnessAccountSummary, "quota">[],
): number {
  const nowMs = Date.now();
  const expiryMs = earliestAccountPoolExpiryMs(accounts, nowMs);
  useQuotaExpiryWakeup(expiryMs);
  return nowMs;
}

export interface PoolRefreshSummary {
  total: number;
  succeeded: number;
  failed: number;
  empty: number;
}

export function summarizePoolRefreshResults(
  results: readonly HarnessAccountPoolRefreshResult["results"][number][],
): PoolRefreshSummary {
  let succeeded = 0;
  let failed = 0;
  let empty = 0;
  for (const item of results) {
    if (item.error) failed += 1;
    else if (item.snapshot) succeeded += 1;
    else empty += 1;
  }
  return { total: results.length, succeeded, failed, empty };
}

export function formatPoolRefreshNotice(
  summary: PoolRefreshSummary,
  locale: string,
): { tone: NoticeTone; text: string } {
  if (summary.failed === 0 && summary.empty === 0 && summary.succeeded > 0) {
    return {
      tone: "ok",
      text: tr("shared.harnessAccounts.poolRefreshedOk", "已刷新 {count} 个账号的实时额度。", {
        count: summary.succeeded,
      }),
    };
  }
  if (summary.failed > 0 && summary.succeeded === 0 && summary.empty === 0) {
    return {
      tone: "error",
      text: tr(
        "shared.harnessAccounts.poolRefreshedAllFailed",
        "实时额度刷新失败：{failed} 个账号均未能获取额度。",
        { failed: summary.failed },
      ),
    };
  }
  if (summary.succeeded === 0 && summary.failed === 0) {
    return {
      tone: "warn",
      text: tr(
        "shared.harnessAccounts.poolRefreshedNoData",
        "已完成刷新，但 {empty} 个账号暂无可展示额度数据。",
        { empty: summary.empty },
      ),
    };
  }
  const sep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
  const parts: string[] = [];
  if (summary.succeeded > 0) {
    parts.push(
      tr("shared.harnessAccounts.poolRefreshPartOk", "{count} 个成功", {
        count: summary.succeeded,
      }),
    );
  }
  if (summary.failed > 0) {
    parts.push(
      tr("shared.harnessAccounts.poolRefreshPartFailed", "{count} 个失败", {
        count: summary.failed,
      }),
    );
  }
  if (summary.empty > 0) {
    parts.push(
      tr("shared.harnessAccounts.poolRefreshPartEmpty", "{count} 个无数据", {
        count: summary.empty,
      }),
    );
  }
  return {
    tone: "warn",
    text: tr("shared.harnessAccounts.poolRefreshedPartial", "额度刷新部分完成：{parts}。", {
      parts: parts.join(sep),
    }),
  };
}

/**
 * Builds ordered `QuotaInlinePoolItem[]` and resolves the current pool winner
 * for a given `targetId` using the canonical `resolveHarnessAccountPool` rule.
 */
export function buildAccountPoolView(
  targetId: string,
  allAccounts: readonly HarnessAccountSummary[],
  nowMs = Date.now(),
): {
  orderedAccounts: HarnessAccountSummary[];
  decision: HarnessAccountPoolDecision;
  statusKind: AccountPoolStatusKind;
  activeAccount: HarnessAccountSummary | null;
  inlineItems: QuotaInlinePoolItem[];
} {
  const targetAccounts = allAccounts.filter((acc) => acc.targetId === targetId);
  const decision = resolveHarnessAccountPool(targetId, targetAccounts, nowMs);
  const statusKind = classifyAccountPoolStatus(decision);
  const byId = new Map<string, HarnessAccountSummary>();
  for (const acc of targetAccounts) byId.set(acc.id, acc);

  const orderedAccounts: HarnessAccountSummary[] = [];
  const inlineItems: QuotaInlinePoolItem[] = [];

  for (let idx = 0; idx < decision.candidates.length; idx += 1) {
    const cand = decision.candidates[idx]!;
    const acc = byId.get(cand.accountId);
    if (!acc) continue;
    const isActive = decision.selectedAccountId === acc.id;
    const snapshot = accountQuotaToDisplaySnapshot(acc, cand.tier, nowMs);

    let itemState: QuotaDisplayState = snapshot?.state ?? "unknown";
    if (!cand.enabled || acc.lastAuthState === "logged-out") {
      itemState = "unknown";
    } else if (cand.tier === "cooldown") {
      itemState = "rate_limited";
    } else if (cand.tier === "exhausted") {
      itemState = "exhausted";
    } else if (cand.tier === "paid-credits") {
      itemState = "low";
    } else if (acc.quota?.errorKind === "auth") {
      itemState = "exhausted";
    }

    orderedAccounts.push({
      ...acc,
      rank: cand.rank,
      enabled: cand.enabled,
      isPoolActive: isActive,
      poolTier: cand.tier,
    });

    inlineItems.push({
      id: acc.id,
      rank: cand.rank,
      label: acc.label,
      subtitle: acc.accountLabel,
      enabled: cand.enabled,
      active: isActive,
      isPrimary: idx === 0,
      state: itemState,
      paidCreditsFallback: cand.tier === "paid-credits" || Boolean(snapshot?.paidCreditsFallback),
      snapshot,
    });
  }

  const activeAccount =
    decision.selectedAccountId ? orderedAccounts.find((a) => a.id === decision.selectedAccountId) ?? null : null;

  return {
    orderedAccounts,
    decision,
    statusKind,
    activeAccount,
    inlineItems,
  };
}
