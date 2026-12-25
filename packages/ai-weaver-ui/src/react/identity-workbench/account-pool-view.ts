import { useRef } from "react";
import {
  classifyQuotaState,
  isPeriodicQuotaWindow,
  isRuntimeQuotaCooldown,
  normalizeModelFamilyBucket,
  normalizeQuotaBuckets,
  projectQuotaForBuckets,
  projectQuotaForModel,
  projectQuotaSnapshot,
  quotaWindowResetAt,
  resolveHarnessAccountPool,
  resolveModelQuotaBucketsFromCatalog,
  runtimeQuotaCooldownEndsAt,
  type HarnessAccountPoolDecision,
  type HarnessAccountPoolRefreshResult,
  type HarnessAccountPoolTier,
  type HarnessAccountSummary,
  type HarnessModelCatalogEntry,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import {
  formatHarnessAccountDisplayLabel,
  nativeHarnessAccountSubtitle,
} from "../account-display.js";
import type { NoticeTone } from "../controls.js";
import { isFreshValidQuotaSnapshot } from "../quota-components/auto-refresh-scheduler.js";
import { useQuotaExpiryWakeup } from "../quota-components/hooks.js";
import type { QuotaRefreshResult } from "../quota-display.js";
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
  const allQuotaBlocked = enabledCandidates.every((c) => c.tier === "exhausted" || c.tier === "cooldown");
  if (allQuotaBlocked) {
    return enabledCandidates.some((c) => c.tier === "cooldown") ? "rate-limited" : "exhausted";
  }
  return "auth-required";
}

/**
 * Converts a `UnifiedQuotaSnapshot` (gateway, harness, or account) into the
 * unified `QuotaDisplaySnapshot` contract, projecting expired windows/cooldowns
 * at `nowMs`, optionally filtering by declared model `buckets`, and preserving
 * `rate_limited` metadata.
 */
export function quotaToDisplaySnapshot(
  quota: UnifiedQuotaSnapshot | null | undefined,
  nowMs = Date.now(),
  buckets?: readonly string[] | null,
): QuotaDisplaySnapshot | null {
  if (!quota) return null;
  const timeProjected = quota.state === "unsupported" ? quota : projectQuotaSnapshot(quota, nowMs);
  const projected = projectQuotaForBuckets(timeProjected, buckets);
  const isRateLimited =
    projected.state !== "unsupported" &&
    (projected.rateLimited === true || isRuntimeQuotaCooldown(projected));
  const state: QuotaDisplayState = isRateLimited ? "rate_limited" : projected.state;
  const { rateLimited: _dropRateLimited, ...rest } = projected;
  return {
    ...rest,
    state,
    ...(isRateLimited ? { rateLimited: true } : {}),
    fullSnapshot: { ...timeProjected, state: timeProjected.state },
  };
}

/**
 * Converts a `HarnessAccountSummary`'s cached quota snapshot + pool tier into the
 * unified `QuotaDisplaySnapshot` contract, projecting at `nowMs`, optionally filtering
 * by declared model `buckets`, preserving `rate_limited` vs `exhausted`, and clearing
 * stale `paidCreditsFallback` once no full periodic subscription window remains.
 * When `buckets` is specified without a matching bucket-scoped `tierOverride`, the
 * unfiltered `account.poolTier` is intentionally ignored so excluded buckets cannot
 * override the projected health state.
 */
export function accountQuotaToDisplaySnapshot(
  account: Pick<HarnessAccountSummary, "id" | "quota" | "poolTier" | "lastAuthState">,
  tierOverride?: HarnessAccountPoolTier,
  nowMs = Date.now(),
  buckets?: readonly string[] | null,
): QuotaDisplaySnapshot | null {
  const normalizedBuckets = normalizeQuotaBuckets(buckets);
  const tier =
    tierOverride !== undefined
      ? tierOverride
      : normalizedBuckets?.length
        ? undefined
        : account.poolTier;
  if (!account.quota) return null;
  const base = account.quota;
  const timeProjected = base.state === "unsupported" ? base : projectQuotaSnapshot(base, nowMs);
  const projected = projectQuotaForModel(timeProjected, normalizedBuckets);

  let state: QuotaDisplayState = projected.state;
  if (
    projected.state !== "unsupported" &&
    (tier === "cooldown" || projected.rateLimited === true || isRuntimeQuotaCooldown(projected))
  ) {
    state = "rate_limited";
  }

  const windows = projected.windows ?? [];
  const textWindows = windows.filter((w) => w.group === "text");
  const stateWindows = textWindows.length > 0 ? textWindows : windows;
  const hasPeriodicWindows = stateWindows.some((w) => isPeriodicQuotaWindow(w, projected.source));
  const hasFullPeriodicWindow = stateWindows.some(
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
    fullSnapshot: projectQuotaSnapshot(base, nowMs),
  };
}

export interface DraftQuotaBucketsSyncResolution {
  /** Resolved buckets when determined synchronously, or `undefined` for unrestricted / pending RPC. */
  buckets: readonly string[] | undefined;
  /** True when the draft model is unlisted and needs an adapter RPC lookup (`harnesses.resolveModelQuotaBuckets`). */
  needsRpc: boolean;
}

/**
 * Synchronously resolves a derived identity draft's quota buckets in canonical priority order:
 * 1. Gateway supply → unrestricted (`undefined`, no RPC)
 * 2. Exact hit in `discoveredModels` → `resolveModelQuotaBucketsFromCatalog`
 * 3. Unchanged non-gateway saved model with server-provided `savedQuotaBuckets` → reuse directly
 * 4. Otherwise → caller invokes `harnesses.resolveModelQuotaBuckets` with caching & stale-request guards
 */
export function resolveDraftQuotaBucketsSync(input: {
  supplyMode: "native" | "account" | "gateway";
  targetId?: string | null;
  effectiveModel?: string | null;
  discoveredModels?: readonly Pick<HarnessModelCatalogEntry, "id" | "quotaBuckets">[] | null;
  savedMatch?: boolean;
  savedQuotaBuckets?: readonly string[] | null;
}): DraftQuotaBucketsSyncResolution {
  if (input.supplyMode === "gateway") {
    return { buckets: undefined, needsRpc: false };
  }
  const targetId = input.targetId?.trim() ?? "";
  const model = input.effectiveModel?.trim() ?? "";
  if (!targetId || !model) {
    return { buckets: undefined, needsRpc: false };
  }
  const fromCatalog = resolveModelQuotaBucketsFromCatalog(model, input.discoveredModels ?? undefined);
  if (fromCatalog !== undefined) {
    return { buckets: fromCatalog, needsRpc: false };
  }
  if (input.savedMatch) {
    const saved = normalizeQuotaBuckets(input.savedQuotaBuckets);
    if (saved !== undefined) {
      return { buckets: saved, needsRpc: false };
    }
  }
  return { buckets: undefined, needsRpc: true };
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

const CLOCK_STEP_MS = 30_000;

/**
 * Schedules a single wake-up at the earliest upcoming account-pool window or
 * cooldown expiry so parent pool decisions flip automatically without external events.
 * The returned time only moves past such an expiry or after 30 s, so rows and views
 * that take it stay unchanged through the renders in between.
 */
export function useAccountPoolExpiryClock(
  accounts: readonly Pick<HarnessAccountSummary, "quota">[],
): number {
  const nowMs = Date.now();
  const clockRef = useRef(nowMs);
  let expiryMs = earliestAccountPoolExpiryMs(accounts, clockRef.current);
  if ((expiryMs !== null && expiryMs <= nowMs) || nowMs - clockRef.current >= CLOCK_STEP_MS) {
    clockRef.current = nowMs;
    expiryMs = earliestAccountPoolExpiryMs(accounts, nowMs);
  }
  useQuotaExpiryWakeup(expiryMs);
  return clockRef.current;
}

export interface PoolRefreshSummary {
  total: number;
  succeeded: number;
  failed: number;
  empty: number;
  /** Present when the caller knows which accounts had a previous cache; omitted for legacy summaries. */
  retainedCache?: number;
}

export function summarizePoolRefreshResults(
  results: readonly HarnessAccountPoolRefreshResult["results"][number][],
  hadCache?: (accountId: string) => boolean,
  prevCheckedById?: ReadonlyMap<string, string | null | undefined> | ((accountId: string) => string | null | undefined),
): PoolRefreshSummary {
  let succeeded = 0;
  let failed = 0;
  let empty = 0;
  let retainedCache = 0;
  const resolvePrevCheckedAt = (accountId: string): string | null | undefined =>
    typeof prevCheckedById === "function" ? prevCheckedById(accountId) : prevCheckedById?.get(accountId);
  const trackCache = Boolean(hadCache || prevCheckedById);
  for (const item of results) {
    if (item.error) {
      failed += 1;
      continue;
    }
    const prevCheckedAt = resolvePrevCheckedAt(item.accountId) ?? null;
    if (isFreshValidQuotaSnapshot(item.snapshot, prevCheckedAt)) {
      succeeded += 1;
      continue;
    }
    const hadPrior = hadCache ? hadCache(item.accountId) : Boolean(prevCheckedAt);
    if (item.snapshot?.errorKind && !item.snapshot.stale && (!hadPrior || item.snapshot.errorKind !== "transient")) {
      failed += 1;
      continue;
    }
    empty += 1;
    if (hadPrior || item.snapshot?.stale === true) {
      retainedCache += 1;
    }
  }
  return {
    total: results.length,
    succeeded,
    failed,
    empty,
    ...(trackCache ? { retainedCache } : {}),
  };
}

export function poolRefreshSummaryToButtonResult(summary: PoolRefreshSummary): QuotaRefreshResult {
  if (
    summary.total > 0 &&
    summary.succeeded === summary.total &&
    summary.failed === 0 &&
    summary.empty === 0 &&
    (summary.retainedCache ?? 0) === 0
  ) {
    return "refreshed";
  }
  if (summary.failed > 0 && summary.succeeded === 0 && summary.empty === 0) return "error";
  return "unchanged";
}

export function formatBatchQuotaRefreshNotice(
  input: PoolRefreshSummary,
  locale: string,
): { tone: NoticeTone; text: string } {
  const summary = { ...input, retainedCache: input.retainedCache ?? input.empty };
  const noCache = Math.max(0, summary.empty - summary.retainedCache);
  if (summary.failed === 0 && summary.empty === 0 && summary.succeeded > 0) {
    return {
      tone: "ok",
      text: tr("shared.quota.batchRefreshedOk", "已刷新 {count} 项实时额度。", {
        count: summary.succeeded,
      }),
    };
  }
  if (summary.failed > 0 && summary.succeeded === 0 && summary.empty === 0) {
    return {
      tone: "error",
      text: tr(
        "shared.quota.batchRefreshedAllFailed",
        "实时额度刷新失败：{failed} 项均未能获取额度。",
        { failed: summary.failed },
      ),
    };
  }
  if (summary.succeeded === 0 && summary.failed === 0) {
    if (summary.retainedCache === 0) {
      return {
        tone: "warn",
        text: tr("shared.quota.batchRefreshedNoQuota", "暂未获取到额度记录，请发起一次对话或稍后再试。"),
      };
    }
    if (noCache === 0) {
      return {
        tone: "warn",
        text: tr("shared.quota.batchRefreshedKeptCache", "未取得最新额度，已保留 {count} 项上次缓存。", {
          count: summary.retainedCache,
        }),
      };
    }
    return {
      tone: "warn",
      text: tr(
        "shared.quota.batchRefreshedNoDataMixed",
        "{cached} 项未取得最新额度，已保留上次缓存；{fresh} 项暂未获取到额度记录。",
        { cached: summary.retainedCache, fresh: noCache },
      ),
    };
  }
  const sep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
  const parts: string[] = [];
  if (summary.succeeded > 0) {
    parts.push(tr("shared.quota.batchRefreshPartOk", "{count} 项成功", { count: summary.succeeded }));
  }
  if (summary.failed > 0) {
    parts.push(tr("shared.quota.batchRefreshPartFailed", "{count} 项失败", { count: summary.failed }));
  }
  if (noCache > 0) {
    parts.push(tr("shared.quota.batchRefreshPartEmpty", "{count} 项无数据", { count: noCache }));
  }
  if (summary.retainedCache > 0) {
    parts.push(tr("shared.quota.batchRefreshPartKept", "{count} 项保留缓存", { count: summary.retainedCache }));
  }
  return {
    tone: "warn",
    text: tr("shared.quota.batchRefreshedPartial", "额度刷新部分完成：{parts}。", {
      parts: parts.join(sep),
    }),
  };
}

export function formatPoolRefreshNotice(
  input: PoolRefreshSummary,
  locale: string,
): { tone: NoticeTone; text: string } {
  const summary = { ...input, retainedCache: input.retainedCache ?? input.empty };
  const noCache = summary.empty - summary.retainedCache;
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
    if (summary.retainedCache === 0) {
      return {
        tone: "warn",
        text: tr("shared.harnessAccounts.poolRefreshedNoQuota", "暂未获取到额度记录，请发起一次对话或稍后再试。"),
      };
    }
    if (noCache === 0) {
      return {
        tone: "warn",
        text: tr("shared.harnessAccounts.poolRefreshedKeptCache", "未取得最新额度，已保留 {count} 个账号的上次缓存。", {
          count: summary.retainedCache,
        }),
      };
    }
    return {
      tone: "warn",
      text: tr(
        "shared.harnessAccounts.poolRefreshedNoDataMixed",
        "{cached} 个账号未取得最新额度，已保留上次缓存；{fresh} 个账号暂未获取到额度记录。",
        { cached: summary.retainedCache, fresh: noCache },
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
  if (noCache > 0) {
    parts.push(
      tr("shared.harnessAccounts.poolRefreshPartEmpty", "{count} 个无数据", {
        count: noCache,
      }),
    );
  }
  if (summary.retainedCache > 0) {
    parts.push(
      tr("shared.harnessAccounts.poolRefreshPartKept", "{count} 个保留缓存", {
        count: summary.retainedCache,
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
 * for a given `targetId` using the canonical `resolveHarnessAccountPool` rule,
 * optionally scoped to declared model `buckets`.
 */
export function buildAccountPoolView(
  targetId: string,
  allAccounts: readonly HarnessAccountSummary[],
  nowMs = Date.now(),
  buckets?: readonly string[] | null,
): {
  orderedAccounts: HarnessAccountSummary[];
  decision: HarnessAccountPoolDecision;
  statusKind: AccountPoolStatusKind;
  activeAccount: HarnessAccountSummary | null;
  inlineItems: QuotaInlinePoolItem[];
} {
  const normalizedBuckets = normalizeQuotaBuckets(buckets);
  const targetAccounts = allAccounts.filter((acc) => acc.targetId === targetId);
  const decision = resolveHarnessAccountPool(targetId, targetAccounts, nowMs, normalizedBuckets);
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
    const snapshot = accountQuotaToDisplaySnapshot(acc, cand.tier, nowMs, normalizedBuckets);

    let itemState: QuotaDisplayState = snapshot?.state ?? "unknown";
    if (!cand.enabled || acc.lastAuthState === "logged-out" || acc.quota?.errorKind === "auth") {
      itemState = "unknown";
    } else if (cand.tier === "cooldown") {
      itemState = "rate_limited";
    } else if (cand.tier === "exhausted") {
      itemState = "exhausted";
    } else if (cand.tier === "paid-credits") {
      itemState = "low";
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
      label: formatHarnessAccountDisplayLabel(acc),
      ...(acc.isNative === true
        ? { subtitle: nativeHarnessAccountSubtitle(acc) }
        : acc.accountLabel
          ? { subtitle: acc.accountLabel }
          : {}),
      enabled: cand.enabled,
      active: isActive,
      isPrimary: idx === 0,
      state: itemState,
      paidCreditsFallback: cand.tier === "paid-credits" || Boolean(snapshot?.paidCreditsFallback),
      snapshot,
      fullSnapshot: snapshot?.fullSnapshot ?? null,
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

/**
 * Resolves the effective native-harness quota snapshot for a derived identity's model,
 * preserving bucket/family isolation for runtime 429 cooldown snapshots (e.g. Antigravity Desktop
 * `bucket: "claude"`) so one family's 429 never overwrites the base harness or taints sibling families.
 */
export function resolveHarnessQuotaForIdentity(
  harnessQuotasById: ReadonlyMap<string, UnifiedQuotaSnapshot> | undefined,
  harnessId: string | null | undefined,
  model?: string | null,
  fallbackQuota?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
  explicitScopeBucket?: string | null,
): UnifiedQuotaSnapshot | null {
  const hId = harnessId?.trim();
  if (!hId) return null;
  const family = explicitScopeBucket?.trim() || normalizeModelFamilyBucket(model);
  if (family) {
    const bucketed = harnessQuotasById?.get(`${hId}:${family}`);
    if (bucketed) {
      if (bucketed.source === "runtime-error") {
        const projected = projectQuotaSnapshot(bucketed, nowMs);
        const cooldownActive =
          isRuntimeQuotaCooldown(projected) && runtimeQuotaCooldownEndsAt(projected) > nowMs;
        if (cooldownActive || projected.state === "exhausted" || projected.state === "low") {
          return bucketed;
        }
      } else {
        return bucketed;
      }
    }
  }
  const base = harnessQuotasById?.get(hId);
  if (base && !base.bucket) return base;
  if (fallbackQuota && (!fallbackQuota.bucket || (family && fallbackQuota.bucket === family))) {
    return fallbackQuota;
  }
  return null;
}
