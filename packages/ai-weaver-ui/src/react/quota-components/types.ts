import type { ReactNode } from "react";
import {
  classifyQuotaState,
  isPeriodicQuotaWindow,
  primaryQuotaWindowKey,
  type QuotaScopeKind,
  type QuotaSource,
  type QuotaState,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import type { NoticeTone, StatusTone } from "../controls.js";
import {
  formatCompactResetSlot,
  formatCurrencyAmountIntl,
  formatQuotaPercent,
  groupQuotaWindows,
  isPaidCreditsQuotaFallback,
  projectQuotaForDisplay,
  windowRemainingPercent,
  windowUsedPercent,
} from "../quota-display.js";
import { shouldOmitQuotaBucketPrefix } from "../quota-window-labels.js";

export type QuotaDisplayState = QuotaState | "rate_limited";

export type QuotaUnsupportedReason =
  | "not-queried"
  | "rate-limit-headers"
  | "manual-only"
  | "retired"
  | "runtime-only"
  | "external-readonly"
  | "unsaved-draft"
  | "unsupported-engine"
  | "unsupported";

export interface QuotaDisplaySnapshot
  extends Omit<UnifiedQuotaSnapshot, "scope" | "scopeId" | "state" | "source" | "checkedAt"> {
  scope?: QuotaScopeKind;
  scopeId?: string;
  state: QuotaDisplayState;
  source?: QuotaSource;
  checkedAt?: string;
  statusLabel?: string;
  paidCreditsFallback?: boolean;
  unsupportedReason?: QuotaUnsupportedReason;
  guidance?: string;
  /** Untrimmed provider/account snapshot carried through projection for full-bucket hover tooltips. */
  fullSnapshot?: UnifiedQuotaSnapshot | null;
}

export interface QuotaInlinePoolItem {
  id: string;
  rank: number;
  label: string;
  subtitle?: string;
  enabled: boolean;
  active?: boolean;
  isPrimary?: boolean;
  state: QuotaDisplayState;
  paidCreditsFallback?: boolean;
  snapshot?: QuotaDisplaySnapshot | null;
  /** Untrimmed account snapshot; hover card expands every provider bucket with active ones pinned. */
  fullSnapshot?: QuotaDisplaySnapshot | null;
  summaryText?: string;
}

export interface QuotaInlineBadgeProps {
  mode?: "auto" | "single" | "pool";
  snapshot?: QuotaDisplaySnapshot | null;
  /** Untrimmed provider/account snapshot; hover card expands all windows when it carries extra buckets. */
  fullSnapshot?: QuotaDisplaySnapshot | null;
  /** Identity single-bucket projection: omit redundant bucket prefixes on inline capsule and hover card. */
  omitBucketPrefix?: boolean;
  items?: readonly QuotaInlinePoolItem[];
  emptyLabel?: string;
  hideWhenEmpty?: boolean;
  maxDots?: number;
  showSourceBadge?: boolean;
  sourceLabel?: string;
  sourceKind?: QuotaScopeKind | "pool";
  summaryText?: string;
  hoverSummaryTitle?: string;
  showHoverCard?: boolean;
  focusable?: boolean;
  onClick?: () => void;
  className?: string;
}

export interface QuotaMetricGridSubscriptionTarget {
  scope: QuotaScopeKind;
  scopeId: string;
  subjectName?: string;
  onSaved?: (snapshot: UnifiedQuotaSnapshot | null) => void;
}

export interface QuotaMetricGridProps {
  snapshot?: QuotaDisplaySnapshot | null;
  /** Untrimmed provider/account snapshot; used to expand full-bucket hover tooltips. */
  fullSnapshot?: QuotaDisplaySnapshot | null;
  /** Identity single-bucket projection: omit redundant bucket prefixes on primary tiles. */
  omitBucketPrefix?: boolean;
  title?: ReactNode;
  subtitle?: ReactNode;
  sourceLabel?: string;
  sourceKind?: QuotaScopeKind | "pool";
  showSourceBadge?: boolean;
  unsupportedReason?: QuotaUnsupportedReason;
  guidance?: string;
  consoleUrl?: string;
  canRefresh?: boolean;
  refreshing?: boolean;
  refreshDisabled?: boolean;
  refreshDisabledReason?: string;
  refreshLabel?: string;
  refreshFeedback?: { seq: number; result: "refreshed" | "unchanged" | "error" } | null;
  onRefresh?: () => void | Promise<unknown>;
  onSwitchGateway?: () => void;
  onRepairAuth?: () => void;
  /** Optional target enabling inline subscription expiry display & in-place popover editing. */
  subscriptionTarget?: QuotaMetricGridSubscriptionTarget;
  actions?: ReactNode;
  variant?: "default" | "overview" | "compact";
  showHonestEmpty?: boolean;
  className?: string;
}

export interface QuotaPoolMatrixRow {
  id: string;
  rank: number;
  title: string;
  /** Optional lightweight badge rendered before the row title (e.g. native slot). */
  leadingBadge?: { label: string; tone?: StatusTone };
  subtitle?: string;
  badges?: ReadonlyArray<{ label: string; tone?: StatusTone }>;
  metaText?: string;
  enabled: boolean;
  isPrimary?: boolean;
  isActive?: boolean;
  activeReason?: string;
  statusOverride?: { tone: StatusTone; label: string };
  snapshot?: QuotaDisplaySnapshot | null;
  /** Optional inline subscription expiry badge/editor rendered beside the quota pill. */
  subscriptionSlot?: ReactNode;
  canRefresh?: boolean;
  refreshing?: boolean;
  refreshDisabledReason?: string;
  refreshFeedback?: { seq: number; result: "refreshed" | "unchanged" | "error" } | null;
  expanded?: boolean;
  selected?: boolean;
  disabledReason?: string;
}

export interface QuotaPoolMatrixProps {
  kind?: "accounts" | "routes";
  title?: ReactNode;
  subtitle?: ReactNode;
  strategyLabel?: string;
  poolNotice?: {
    tone: NoticeTone;
    title?: string;
    text: string;
    earliestResetAt?: string;
    action?: ReactNode;
  } | null;
  rows: readonly QuotaPoolMatrixRow[];
  loading?: boolean;
  emptyText?: string;
  emptyState?: ReactNode;
  refreshingAll?: boolean;
  canRefreshAll?: boolean;
  refreshAllDisabled?: boolean;
  refreshAllDisabledReason?: string;
  refreshAllLabel?: string;
  onRefreshAll?: () => void | Promise<unknown>;
  onRefreshRow?: (rowId: string) => void | Promise<unknown>;
  onMoveRow?: (rowId: string, direction: "up" | "down") => void | Promise<unknown>;
  onReorderRows?: (orderedIds: string[]) => void | Promise<unknown>;
  onSetPrimary?: (rowId: string) => void | Promise<unknown>;
  onToggleEnabled?: (rowId: string, enabled: boolean) => void | Promise<unknown>;
  onRemoveRow?: (rowId: string) => void | Promise<unknown>;
  onSelectRow?: (rowId: string) => void;
  onToggleExpandRow?: (rowId: string) => void;
  busyRowId?: string | null;
  mutating?: boolean;
  renderRowTitle?: (row: QuotaPoolMatrixRow, index: number) => ReactNode;
  renderRowEditor?: (row: QuotaPoolMatrixRow, index: number) => ReactNode;
  renderRowActions?: (row: QuotaPoolMatrixRow, index: number) => ReactNode;
  renderRowFooter?: (row: QuotaPoolMatrixRow, index: number) => ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

export type QuotaVisualTone = "ok" | "warn" | "error" | "idle";

const DEFAULT_RATE_LIMIT_TTL_MS = 120_000;

function isTimestampExpired(iso: string | undefined, nowMs: number): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return !Number.isNaN(ms) && ms <= nowMs;
}

/**
 * Projects a `QuotaDisplaySnapshot` for rendering at `nowMs`.
 * Preserves `"rate_limited"` distinct from hard `"exhausted"` while active,
 * expires stale cooldowns / rate windows, resets elapsed periodic windows to 100% remaining,
 * and computes `paidCreditsFallback` accurately.
 */
/**
 * Returns `cooldownUntil` ONLY when the snapshot reflects an active upstream rate-limit
 * or runtime error cooldown — never an obsolete artificial manual-query cooldown lock.
 */
export function effectiveRateLimitCooldownUntil(
  snapshot?: Pick<QuotaDisplaySnapshot, "state" | "source" | "cooldownUntil"> | null,
): string | undefined {
  if (!snapshot?.cooldownUntil) return undefined;
  return snapshot.state === "rate_limited" || snapshot.source === "runtime-error"
    ? snapshot.cooldownUntil
    : undefined;
}

export function projectDisplayQuota(
  snapshot?: QuotaDisplaySnapshot | null,
  nowMs = Date.now(),
): QuotaDisplaySnapshot | null {
  if (!snapshot) return null;
  const {
    statusLabel,
    paidCreditsFallback: explicitPaidFallback,
    unsupportedReason,
    guidance,
    fullSnapshot: _dropFullSnapshot,
    ...rest
  } = snapshot;

  const isRateLimited = snapshot.state === "rate_limited" || snapshot.rateLimited === true;
  const baseState: QuotaState = snapshot.state === "rate_limited" ? "exhausted" : snapshot.state;

  const checkedAt = snapshot.checkedAt ?? "";
  const unified: UnifiedQuotaSnapshot = {
    ...rest,
    scope: snapshot.scope ?? "harness",
    scopeId: snapshot.scopeId ?? "",
    state: baseState,
    source: snapshot.source ?? (isRateLimited ? "runtime-error" : "adapter-query"),
    checkedAt,
    ...(explicitPaidFallback !== undefined ? { paidCreditsFallback: explicitPaidFallback } : {}),
    ...(isRateLimited ? { rateLimited: true } : {}),
  };

  if (snapshot.state === "unsupported") {
    return {
      ...snapshot,
      paidCreditsFallback: false,
    };
  }

  const projectedUnified = projectQuotaForDisplay(unified, nowMs) ?? unified;

  // Determine whether a rate_limited state is still active or has elapsed.
  let nextState: QuotaDisplayState = projectedUnified.state;
  if (isRateLimited) {
    const rateReset =
      snapshot.resetsAt ??
      snapshot.cooldownUntil ??
      (checkedAt && !Number.isNaN(Date.parse(checkedAt))
        ? new Date(Date.parse(checkedAt) + DEFAULT_RATE_LIMIT_TTL_MS).toISOString()
        : undefined);
    const rateExpired = isTimestampExpired(rateReset, nowMs);
    if (!rateExpired) {
      nextState = "rate_limited";
    } else if (projectedUnified.state === "exhausted" && !snapshot.windows?.length && snapshot.remaining === undefined) {
      nextState = "ok";
    }
  }

  const windows = projectedUnified.windows ?? [];
  const textWindows = windows.filter((w) => w.group === "text");
  const stateWindows = textWindows.length > 0 ? textWindows : windows;
  const effectiveSource = projectedUnified.source ?? snapshot.source ?? "adapter-query";
  const hasPeriodicWindows = stateWindows.some((w) => isPeriodicQuotaWindow(w, effectiveSource));
  const hasFullPeriodicWindow = stateWindows.some(
    (w) => isPeriodicQuotaWindow(w, effectiveSource) && classifyQuotaState({ windows: [w] }) === "exhausted",
  );
  const primaryKey = primaryQuotaWindowKey({ windows: stateWindows });
  const primaryWin = stateWindows.find((w) => w.key === primaryKey) ?? stateWindows[0];
  const primaryUsedPct = primaryWin ? windowUsedPercent(primaryWin) : null;

  const paidCreditsFallback =
    nextState === "low" &&
    (hasPeriodicWindows
      ? hasFullPeriodicWindow &&
        (Boolean(projectedUnified.paidCreditsFallback) ||
          isPaidCreditsQuotaFallback(projectedUnified, primaryUsedPct))
      : Boolean(explicitPaidFallback));

  const { rateLimited: _dropRateLimited, paidCreditsFallback: _dropPaid, ...projectedRest } = projectedUnified;

  return {
    ...projectedRest,
    ...(snapshot.scope ? { scope: snapshot.scope } : { scope: undefined }),
    ...(snapshot.scopeId ? { scopeId: snapshot.scopeId } : { scopeId: undefined }),
    ...(snapshot.source ? { source: snapshot.source } : { source: undefined }),
    ...(snapshot.checkedAt ? { checkedAt: snapshot.checkedAt } : { checkedAt: undefined }),
    state: nextState,
    ...(nextState === "rate_limited" ? { rateLimited: true } : {}),
    ...(statusLabel ? { statusLabel } : {}),
    ...(paidCreditsFallback ? { paidCreditsFallback: true } : {}),
    ...(unsupportedReason ? { unsupportedReason } : {}),
    ...(guidance ? { guidance } : {}),
    ...(snapshot.fullSnapshot ? { fullSnapshot: snapshot.fullSnapshot } : {}),
  };
}

export function resolveQuotaVisualTone(
  state: QuotaDisplayState,
  options?: { errorKind?: QuotaDisplaySnapshot["errorKind"]; paidCreditsFallback?: boolean; stale?: boolean },
): QuotaVisualTone {
  if (
    options?.errorKind === "auth" ||
    options?.errorKind === "retired" ||
    options?.errorKind === "parse"
  ) {
    return "error";
  }
  if (state === "exhausted") return "error";
  if (
    state === "rate_limited" ||
    state === "low" ||
    options?.paidCreditsFallback ||
    options?.stale === true ||
    options?.errorKind === "transient"
  ) {
    return "warn";
  }
  if (state === "ok") return "ok";
  return "idle";
}

export function resolveQuotaStatusTone(
  state: QuotaDisplayState,
  options?: { errorKind?: QuotaDisplaySnapshot["errorKind"]; paidCreditsFallback?: boolean; stale?: boolean },
): StatusTone {
  const tone = resolveQuotaVisualTone(state, options);
  if (tone === "error") return "error";
  if (tone === "warn") return "waiting";
  if (tone === "ok") return "ok";
  return "idle";
}

export function formatQuotaDisplayStateLabel(
  snapshot: Pick<QuotaDisplaySnapshot, "state" | "statusLabel" | "errorKind" | "paidCreditsFallback" | "unsupportedReason" | "stale"> | QuotaDisplayState,
): string {
  if (typeof snapshot === "string") {
    return formatStateString(snapshot);
  }
  if (snapshot.statusLabel?.trim()) return snapshot.statusLabel.trim();
  if (snapshot.errorKind === "auth") return tr("shared.quota.state.authError", "凭据异常");
  if (snapshot.errorKind === "retired") return tr("shared.quota.state.retired", "接口已下线");
  if (snapshot.state === "exhausted") return formatStateString("exhausted");
  if (snapshot.paidCreditsFallback) return tr("shared.quota.state.paidCredits", "使用付费积分");
  if (snapshot.stale === true || snapshot.errorKind === "transient") {
    return tr("shared.quota.state.stale", "上次缓存");
  }
  if (snapshot.state === "unsupported" && snapshot.unsupportedReason === "not-queried") {
    return tr("shared.quota.state.notQueried", "未查询");
  }
  return formatStateString(snapshot.state);
}

function formatStateString(state: QuotaDisplayState): string {
  switch (state) {
    case "ok":
      return tr("shared.quota.state.ok", "额度正常");
    case "low":
      return tr("shared.quota.state.low", "额度偏低");
    case "rate_limited":
      return tr("shared.quota.state.rateLimited", "触发限流");
    case "exhausted":
      return tr("shared.quota.state.exhausted", "已耗尽");
    case "unsupported":
      return tr("shared.quota.state.unsupported", "暂不支持");
    case "unknown":
    default:
      return tr("shared.quota.state.unknown", "额度未知");
  }
}

export function resolveSourceBadgeInfo(
  sourceKind?: QuotaScopeKind | "pool",
  sourceLabel?: string,
): { label: string; kind: QuotaScopeKind | "pool" } | null {
  if (!sourceKind && !sourceLabel?.trim()) return null;
  const kind = sourceKind ?? "harness";
  if (sourceLabel?.trim()) {
    return { label: sourceLabel.trim(), kind };
  }
  if (kind === "pool") return { label: tr("shared.quota.source.pool", "顺序池"), kind };
  if (kind === "gateway") return { label: tr("shared.quota.source.gateway", "网关"), kind };
  if (kind === "account") return { label: tr("shared.quota.source.account", "账号"), kind };
  return { label: tr("shared.quota.source.native", "原生"), kind };
}

export function formatUnsupportedReasonCopy(
  reason: QuotaUnsupportedReason,
  customGuidance?: string,
): { badge: string; title: string; guidance: string } {
  const override = customGuidance?.trim();
  switch (reason) {
    case "not-queried":
      return {
        badge: tr("shared.quota.state.notQueried", "未查询"),
        title: tr("shared.quota.unsupported.notQueried.title", "尚未拉取实时额度"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.notQueried.guidance",
            "点击「刷新额度」或发起一次对话后，将自动记录最新订阅窗口或余额快照。",
          ),
      };
    case "rate-limit-headers":
      return {
        badge: tr("shared.quota.state.unsupported", "暂不支持"),
        title: tr("shared.quota.unsupported.rateLimitHeaders.title", "仅通过请求响应头感知限流"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.rateLimitHeaders.guidance",
            "该供应商不提供余额查询接口，系统会在调用时从响应头实时捕获限流窗口与重试时间。",
          ),
      };
    case "manual-only":
      return {
        badge: tr("shared.quota.state.unsupported", "暂不支持"),
        title: tr("shared.quota.unsupported.manualOnly.title", "需在供应商控制台查看"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.manualOnly.guidance",
            "该渠道暂未开放自动余额接口，请前往官方控制台核对额度与账单。",
          ),
      };
    case "retired":
      return {
        badge: tr("shared.quota.state.retired", "接口已下线"),
        title: tr("shared.quota.unsupported.retired.title", "余额查询接口已下线"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.retired.guidance",
            "上游供应商已停用该余额查询接口，请前往官方控制台查看最新用量。",
          ),
      };
    case "runtime-only":
      return {
        badge: tr("shared.quota.state.unsupported", "暂不支持"),
        title: tr("shared.quota.unsupported.runtimeOnly.title", "仅在运行期感知额度与限流"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.runtimeOnly.guidance",
            "当前引擎仅在运行会话时回传限流状态；发生 429 或窗口更新后将自动展示。",
          ),
      };
    case "external-readonly":
      return {
        badge: tr("shared.quota.state.unsupported", "暂不支持"),
        title: tr("shared.quota.unsupported.externalReadonly.title", "外部只读配置"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.externalReadonly.guidance",
            "当前凭据由外部托管且为只读来源，无法主动拉取远端额度。",
          ),
      };
    case "unsaved-draft":
      return {
        badge: tr("shared.quota.state.notQueried", "未查询"),
        title: tr("shared.quota.unsupported.unsavedDraft.title", "保存配置后可查看额度"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.unsavedDraft.guidance",
            "当前表单尚未保存，请先保存后再点击刷新拉取实时额度。",
          ),
      };
    case "unsupported-engine":
      return {
        badge: tr("shared.quota.state.unsupported", "暂不支持"),
        title: tr("shared.quota.unsupported.unsupportedEngine.title", "当前引擎暂不支持额度查询"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.unsupportedEngine.guidance",
            "该引擎适配器未提供额度读取能力；若遇到上游限流，仍会自动记录恢复提示。",
          ),
      };
    case "unsupported":
    default:
      return {
        badge: tr("shared.quota.state.unsupported", "暂不支持"),
        title: tr("shared.quota.unsupported.generic.title", "暂不支持自动额度查询"),
        guidance:
          override ||
          tr(
            "shared.quota.unsupported.generic.guidance",
            "上游未提供可查询的额度接口，可前往官方控制台查看或等待运行期限流回报。",
          ),
      };
  }
}

export function hasRenderableQuotaMetrics(
  snapshot?: QuotaDisplaySnapshot | null,
  nowMs = Date.now(),
): boolean {
  const projected = projectDisplayQuota(snapshot, nowMs);
  if (!projected) return false;
  if (projected.state === "unsupported" && !projected.errorKind) return false;
  if ((projected.windows?.length ?? 0) > 0) return true;
  if (typeof projected.remaining === "number" && Number.isFinite(projected.remaining)) return true;
  if ((projected.balanceBreakdown?.length ?? 0) > 0) return true;
  if (projected.stale || projected.errorKind) return true;
  if (typeof projected.message === "string" && projected.message.trim().length > 0) return true;
  return (
    projected.state === "low" ||
    projected.state === "exhausted" ||
    projected.state === "rate_limited" ||
    Boolean(projected.paidCreditsFallback)
  );
}

/**
 * Produces a concise, tabular-nums single-line summary for compact badges and matrix rows.
 */
export function summarizeDisplayQuota(
  snapshot?: QuotaDisplaySnapshot | null,
  locale?: string,
  nowMs = Date.now(),
  options?: { omitBucketPrefix?: boolean },
): {
  text: string;
  resetCompact: string | null;
  tone: QuotaVisualTone;
  primaryRemainingPct: number | null;
} {
  const projected = projectDisplayQuota(snapshot, nowMs);
  if (!projected) {
    return {
      text: tr("shared.quota.state.notQueried", "未查询"),
      resetCompact: null,
      tone: "idle",
      primaryRemainingPct: null,
    };
  }

  const tone = resolveQuotaVisualTone(projected.state, {
    errorKind: projected.errorKind,
    paidCreditsFallback: projected.paidCreditsFallback,
    stale: projected.stale,
  });

  if (projected.statusLabel?.trim()) {
    const resetCompact = formatCompactResetSlot(
      projected.resetsAt ?? effectiveRateLimitCooldownUntil(projected),
      nowMs,
      projected.state === "ok" ? 100 : 0,
    );
    return {
      text: projected.statusLabel.trim(),
      resetCompact,
      tone,
      primaryRemainingPct: null,
    };
  }

  if (projected.errorKind === "auth") {
    return {
      text: tr("shared.quota.state.authError", "凭据异常"),
      resetCompact: null,
      tone: "error",
      primaryRemainingPct: null,
    };
  }
  if (projected.errorKind === "retired") {
    return {
      text: tr("shared.quota.state.retired", "接口已下线"),
      resetCompact: null,
      tone: "error",
      primaryRemainingPct: null,
    };
  }

  const omitBucketPrefix = options?.omitBucketPrefix === true && shouldOmitQuotaBucketPrefix(projected.windows);
  const grouped = groupQuotaWindows(projected.windows, projected.bucketsGrouped, { omitBucketPrefix });
  if (grouped.length > 0) {
    let first = grouped[0]!;
    let second = grouped[1];
    const isLowOrExhausted = (row: (typeof grouped)[number]): boolean => {
      if (row.remainingPct === null) return false;
      return classifyQuotaState({ windows: [{ key: row.id, usedPercent: 100 - row.remainingPct }] }) !== "ok";
    };
    const bottleneck = grouped.reduce<typeof first | null>((best, row) => {
      if (row.remainingPct === null) return best;
      if (!best || best.remainingPct === null) return row;
      if (row.remainingPct < best.remainingPct) return row;
      if (row.remainingPct === best.remainingPct) {
        const bestMs = best.resetsAt ? Date.parse(best.resetsAt) : Infinity;
        const rowMs = row.resetsAt ? Date.parse(row.resetsAt) : Infinity;
        if (Number.isFinite(rowMs) && rowMs < (Number.isFinite(bestMs) ? bestMs : Infinity)) return row;
      }
      return best;
    }, null);
    if (bottleneck && isLowOrExhausted(bottleneck) && bottleneck !== first) {
      second = first;
      first = bottleneck;
    }
    const remPct = first.remainingPct;
    const pctText = remPct !== null ? `${formatQuotaPercent(remPct)}%` : "—";
    const secondText =
      second && second.remainingPct !== null
        ? ` · ${second.label} ${formatQuotaPercent(second.remainingPct)}%`
        : "";
    // Never borrow another window's or top-level snapshot.resetsAt when the primary window lacks its own resetsAt.
    const resetCompact = formatCompactResetSlot(first.resetsAt, nowMs, remPct);

    if (projected.state === "rate_limited") {
      return {
        text: tr("shared.quota.state.rateLimited", "触发限流"),
        resetCompact:
          formatCompactResetSlot(projected.resetsAt ?? projected.cooldownUntil, nowMs, 0) ?? resetCompact,
        tone: "warn",
        primaryRemainingPct: remPct,
      };
    }

    if (projected.paidCreditsFallback) {
      const hasRem = typeof projected.remaining === "number" && Number.isFinite(projected.remaining);
      const amount = hasRem
        ? projected.unit === "credits"
          ? new Intl.NumberFormat(locale || "zh-CN", { maximumFractionDigits: 0 }).format(projected.remaining!)
          : formatCurrencyAmountIntl(projected.remaining!, projected.unit, locale)
        : null;
      return {
        text: amount
          ? `${tr("shared.quota.state.paidCreditsShort", "付费积分")} ${amount}`
          : tr("shared.quota.state.paidCredits", "使用付费积分"),
        resetCompact,
        tone: "warn",
        primaryRemainingPct: null,
      };
    }

    return {
      text: `${first.label} ${pctText}${secondText}`,
      resetCompact,
      tone,
      primaryRemainingPct: second ? null : remPct,
    };
  }

  if (typeof projected.remaining === "number" && Number.isFinite(projected.remaining)) {
    const formatted = formatCurrencyAmountIntl(projected.remaining, projected.unit, locale);
    const hasLimit =
      typeof projected.limit === "number" && Number.isFinite(projected.limit) && projected.limit > 0;
    const remPct = hasLimit ? Math.max(0, Math.min(100, (projected.remaining / projected.limit!) * 100)) : null;
    const resetCompact = formatCompactResetSlot(
      projected.resetsAt ?? effectiveRateLimitCooldownUntil(projected),
      nowMs,
      remPct,
    );
    return {
      text: formatted,
      resetCompact,
      tone,
      primaryRemainingPct: remPct,
    };
  }

  if (projected.state === "unsupported" && projected.unsupportedReason) {
    return {
      text: formatUnsupportedReasonCopy(projected.unsupportedReason).badge,
      resetCompact: null,
      tone: "idle",
      primaryRemainingPct: null,
    };
  }

  const resetCompact = formatCompactResetSlot(
    projected.resetsAt ?? effectiveRateLimitCooldownUntil(projected),
    nowMs,
    projected.state === "ok" ? 100 : 0,
  );
  return {
    text: formatQuotaDisplayStateLabel(projected),
    resetCompact,
    tone,
    primaryRemainingPct: null,
  };
}

export function earliestDisplayResetMs(
  snapshot?: QuotaDisplaySnapshot | null,
  nowMs = Date.now(),
): number | null {
  if (!snapshot || snapshot.state === "unsupported") return null;
  let earliest = Infinity;
  const consider = (iso?: string) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms) && ms > nowMs && ms < earliest) earliest = ms;
  };
  consider(snapshot.resetsAt);
  consider(effectiveRateLimitCooldownUntil(snapshot));
  if (snapshot.windows) {
    for (const win of snapshot.windows) consider(win.resetsAt);
  }
  const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
  if (!Number.isFinite(earliest) || earliest - nowMs > MAX_TIMER_MS) return null;
  return earliest;
}

export function windowRemainingForSnapshot(snapshot?: QuotaDisplaySnapshot | null): number | null {
  const first = snapshot?.windows?.[0];
  if (!first) return null;
  return windowRemainingPercent(first)?.clamped ?? null;
}
