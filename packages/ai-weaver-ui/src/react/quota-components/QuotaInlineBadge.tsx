import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { PopoverPortal } from "../popover.js";
import {
  buildQuotaTooltipWindows,
  formatCompactResetSlot,
  formatCurrencyAmountIntl,
  formatExactTimestamp,
  formatFreshnessAgo,
  formatQuotaMessage,
  formatQuotaPercent,
  formatQuotaReset,
  groupQuotaWindows,
  type QuotaTooltipWindowRow,
} from "../quota-display.js";
import { shouldOmitQuotaBucketPrefix } from "../quota-window-labels.js";
import { useSurfaceScopeActive } from "../surface-scope.js";
import { useQuotaExpiryWakeup, useQuotaLocalClock } from "./hooks.js";
import {
  earliestDisplayResetMs,
  effectiveRateLimitCooldownUntil,
  formatQuotaDisplayStateLabel,
  formatUnsupportedReasonCopy,
  hasRenderableQuotaMetrics,
  projectDisplayQuota,
  resolveQuotaVisualTone,
  resolveSourceBadgeInfo,
  summarizeDisplayQuota,
  type QuotaDisplaySnapshot,
  type QuotaInlineBadgeProps,
  type QuotaInlinePoolItem,
  type QuotaVisualTone,
} from "./types.js";

const HOVER_ENTER_DELAY_MS = 90;
const HOVER_LEAVE_DELAY_MS = 120;

function matchesFocusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

function summarizePool(
  items: readonly QuotaInlinePoolItem[],
  locale: string,
  nowMs: number,
  explicitSummary?: string,
  omitBucketPrefix = false,
): { text: string; tone: QuotaVisualTone; enabledCount: number } {
  const enabledItems = items.filter((item) => item.enabled);
  const enabledCount = enabledItems.length;
  const isAuthErrorItem = (i: QuotaInlinePoolItem) => i.snapshot?.errorKind === "auth";
  if (explicitSummary?.trim()) {
    const active = items.find((i) => i.active && i.enabled) ?? items.find((i) => i.active);
    const allBlocked =
      enabledCount > 0 &&
      enabledItems.every((i) => !isAuthErrorItem(i) && (i.state === "exhausted" || i.state === "rate_limited"));
    const hasAuthError = enabledItems.some(isAuthErrorItem);
    const tone: QuotaVisualTone = !enabledCount
      ? "idle"
      : active
        ? resolveQuotaVisualTone(active.state, {
            errorKind: active.snapshot?.errorKind,
            paidCreditsFallback: active.paidCreditsFallback || active.snapshot?.paidCreditsFallback,
            stale: active.snapshot?.stale,
          })
        : allBlocked
          ? enabledItems.some((i) => !isAuthErrorItem(i) && i.state === "rate_limited")
            ? "warn"
            : "error"
          : hasAuthError
            ? "error"
            : enabledItems.some((i) => i.state === "ok" && !i.snapshot?.stale && i.snapshot?.errorKind !== "transient")
              ? "ok"
              : enabledItems.some(
                    (i) =>
                      i.state === "low" ||
                      i.state === "rate_limited" ||
                      i.paidCreditsFallback ||
                      i.snapshot?.stale ||
                      i.snapshot?.errorKind === "transient",
                  )
                ? "warn"
                : "idle";
    return { text: explicitSummary.trim(), tone, enabledCount };
  }
  if (enabledCount === 0) {
    return {
      text: tr("shared.quota.inline.poolNoneEnabled", "未启用成员"),
      tone: "idle",
      enabledCount: 0,
    };
  }
  const active =
    items.find((i) => i.active && i.enabled) ??
    items.find((i) => i.active);

  const allAuthError = enabledItems.every(isAuthErrorItem);
  const allBlocked = enabledItems.every(
    (i) => !isAuthErrorItem(i) && (i.state === "exhausted" || i.state === "rate_limited"),
  );
  if (!active) {
    if (allAuthError) {
      return {
        text: tr("shared.quota.state.authError", "凭据异常"),
        tone: "error",
        enabledCount,
      };
    }
    const anyRateLimited = enabledItems.some((i) => !isAuthErrorItem(i) && i.state === "rate_limited");
    if (allBlocked) {
      return {
        text: anyRateLimited
          ? tr("shared.quota.state.rateLimited", "触发限流")
          : tr("shared.quota.inline.poolExhausted", "顺序池已耗尽"),
        tone: anyRateLimited ? "warn" : "error",
        enabledCount,
      };
    }
    const hasAuthError = enabledItems.some(isAuthErrorItem);
    if (hasAuthError) {
      return {
        text: tr("shared.quota.state.authError", "凭据异常"),
        tone: "error",
        enabledCount,
      };
    }
    const hasHardError = enabledItems.some((i) => i.state === "exhausted");
    return {
      text: tr("shared.quota.inline.poolNoActive", "暂无可用成员"),
      tone: hasHardError ? "error" : "warn",
      enabledCount,
    };
  }

  const target = active;
  const isPaid = Boolean(target.paidCreditsFallback || target.snapshot?.paidCreditsFallback);
  const tone = resolveQuotaVisualTone(target.state, {
    errorKind: target.snapshot?.errorKind,
    paidCreditsFallback: isPaid,
    stale: target.snapshot?.stale,
  });

  if (target.summaryText?.trim()) {
    return {
      text: `#${target.rank} · ${target.summaryText.trim()}`,
      tone,
      enabledCount,
    };
  }
  if (target.snapshot && hasRenderableQuotaMetrics(target.snapshot, nowMs)) {
    const summary = summarizeDisplayQuota(target.snapshot, locale, nowMs, {
      omitBucketPrefix: omitBucketPrefix && shouldOmitQuotaBucketPrefix(target.snapshot.windows),
    });
    return {
      text: `#${target.rank} · ${summary.text}`,
      tone: summary.tone,
      enabledCount,
    };
  }
  if (isPaid) {
    return {
      text: tr("shared.quota.inline.poolPaid", "#{rank} 付费积分", { rank: target.rank }),
      tone: "warn",
      enabledCount,
    };
  }
  return {
    text: tr("shared.quota.inline.poolSummary", "#{rank} 生效", { rank: target.rank }),
    tone,
    enabledCount,
  };
}

function poolItemDotModifier(item: QuotaInlinePoolItem, nowMs: number): {
  tone: QuotaVisualTone;
  state: string;
  isPaid: boolean;
} {
  const projected = item.snapshot ? projectDisplayQuota(item.snapshot, nowMs) : null;
  const effectiveState = projected?.state ?? item.state;
  const isPaid = Boolean(item.paidCreditsFallback || projected?.paidCreditsFallback);
  const tone = item.enabled
    ? resolveQuotaVisualTone(effectiveState, {
        errorKind: projected?.errorKind,
        paidCreditsFallback: isPaid,
        stale: projected?.stale,
      })
    : "idle";
  return { tone, state: effectiveState, isPaid };
}

function earliestPoolExpiryMs(
  items: readonly QuotaInlinePoolItem[] | undefined,
  nowMs: number,
): number | null {
  if (!items?.length) return null;
  let earliest = Infinity;
  for (const item of items) {
    const ms = earliestDisplayResetMs(item.snapshot, nowMs);
    if (ms !== null && ms < earliest) earliest = ms;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/**
 * Form 1: Compact inline quota badge / sequential pool dot matrix with Portal hover card.
 * Uses `PopoverPortal` (`document.body`) so hover cards are never clipped by `PaperCard`
 * or narrow scrolling sidebars, and keeps touch taps non-hijacking.
 */
export function QuotaInlineBadge({
  mode = "auto",
  snapshot,
  fullSnapshot,
  omitBucketPrefix = false,
  items,
  emptyLabel,
  hideWhenEmpty = false,
  maxDots = 8,
  showSourceBadge = false,
  sourceLabel,
  sourceKind,
  summaryText,
  hoverSummaryTitle,
  showHoverCard = true,
  focusable = true,
  onClick,
  className = "",
}: QuotaInlineBadgeProps) {
  const locale = useUiLocale();
  const scopeActive = useSurfaceScopeActive();
  const cardId = useId();
  const anchorRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const enterTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const [hoverOpen, setHoverOpen] = useState(false);

  const isPoolMode = mode === "pool" || (mode === "auto" && (items?.length ?? 0) > 0);
  const poolItems = items ?? [];

  const hasTimed = isPoolMode
    ? poolItems.some((item) =>
        Boolean(
          item.snapshot &&
            (item.snapshot.resetsAt ||
              effectiveRateLimitCooldownUntil(item.snapshot) ||
              item.snapshot.windows?.some((w) => Boolean(w.resetsAt))),
        ),
      )
    : Boolean(
        snapshot &&
          snapshot.state !== "unsupported" &&
          (snapshot.resetsAt ||
            effectiveRateLimitCooldownUntil(snapshot) ||
            snapshot.windows?.some((w) => Boolean(w.resetsAt))),
      );

  const nowMs = useQuotaLocalClock(hasTimed || hoverOpen);
  const projected = isPoolMode ? null : projectDisplayQuota(snapshot, nowMs);
  const expiryMs = isPoolMode
    ? earliestPoolExpiryMs(poolItems, nowMs)
    : earliestDisplayResetMs(projected, nowMs);
  useQuotaExpiryWakeup(expiryMs);

  const clearTimers = useCallback(() => {
    if (enterTimerRef.current !== null) {
      window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const closeHover = useCallback(() => {
    clearTimers();
    setHoverOpen(false);
  }, [clearTimers]);

  const scheduleOpen = useCallback(() => {
    if (!showHoverCard || !scopeActive) return;
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (hoverOpen || enterTimerRef.current !== null) return;
    enterTimerRef.current = window.setTimeout(() => {
      enterTimerRef.current = null;
      setHoverOpen(true);
    }, HOVER_ENTER_DELAY_MS);
  }, [showHoverCard, scopeActive, hoverOpen]);

  const scheduleClose = useCallback(() => {
    if (enterTimerRef.current !== null) {
      window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) return;
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      setHoverOpen(false);
    }, HOVER_LEAVE_DELAY_MS);
  }, []);

  useEffect(() => {
    if (!scopeActive || !showHoverCard) closeHover();
  }, [scopeActive, showHoverCard, closeHover]);

  useEffect(() => clearTimers, [clearTimers]);

  const placeCard = useCallback(() => {
    const anchor = anchorRef.current;
    const card = cardRef.current;
    if (!anchor || !card) return;
    const rect = anchor.getBoundingClientRect();
    const viewW = document.documentElement.clientWidth;
    const viewH = window.innerHeight;
    const pad = 8;
    const offset = 8;

    card.style.left = "0px";
    card.style.top = "0px";
    const origin = card.getBoundingClientRect();
    const width = origin.width;
    const height = origin.height;

    const spaceBelow = viewH - rect.bottom - offset - pad;
    const spaceAbove = rect.top - offset - pad;
    const openAbove = height > spaceBelow && spaceAbove > spaceBelow;

    const rawLeft = rect.left;
    const left = Math.min(Math.max(pad, rawLeft), Math.max(pad, viewW - width - pad));
    const rawTop = openAbove ? rect.top - height - offset : rect.bottom + offset;
    const top = Math.min(Math.max(pad, rawTop), Math.max(pad, viewH - height - pad));

    card.style.left = `${Math.round(left - origin.left)}px`;
    card.style.top = `${Math.round(top - origin.top)}px`;
    card.style.transformOrigin = `left ${openAbove ? "bottom" : "top"}`;
    card.dataset.placement = openAbove ? "top" : "bottom";
    card.dataset.placed = "true";
  }, []);

  useLayoutEffect(() => {
    if (hoverOpen) placeCard();
  }, [hoverOpen, placeCard, poolItems.length, projected?.checkedAt]);

  useEffect(() => {
    if (!hoverOpen) return;
    let ro: ResizeObserver | null = null;
    const card = cardRef.current;
    if (typeof ResizeObserver !== "undefined" && card) {
      ro = new ResizeObserver(() => placeCard());
      ro.observe(card);
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeHover();
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && cardRef.current?.contains(event.target)) return;
      closeHover();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        (anchorRef.current?.contains(event.target) || cardRef.current?.contains(event.target))
      ) {
        return;
      }
      closeHover();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", placeCard);
    return () => {
      ro?.disconnect();
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", placeCard);
    };
  }, [hoverOpen, placeCard, closeHover]);

  // Empty check
  const singleHasData = Boolean(
    projected &&
      (hasRenderableQuotaMetrics(projected, nowMs) ||
        Boolean(projected.statusLabel?.trim()) ||
        (projected.state === "ok" && Boolean(projected.checkedAt))),
  );
  const isEmpty = isPoolMode ? poolItems.length === 0 : !singleHasData;
  if (isEmpty && hideWhenEmpty) return null;

  const resolvedSource = showSourceBadge
    ? resolveSourceBadgeInfo(
        sourceKind ?? (isPoolMode ? "pool" : projected?.scope),
        sourceLabel,
      )
    : null;

  const singleFullSnapshot = fullSnapshot ?? projected?.fullSnapshot ?? null;
  const singleSummary = !isPoolMode
    ? projected && !isEmpty
      ? summarizeDisplayQuota(projected, locale, nowMs, { omitBucketPrefix: omitBucketPrefix && shouldOmitQuotaBucketPrefix(projected.windows) })
      : {
          text:
            summaryText?.trim() ||
            emptyLabel?.trim() ||
            (projected?.unsupportedReason
              ? formatUnsupportedReasonCopy(projected.unsupportedReason).badge
              : tr("shared.quota.state.notQueried", "未查询")),
          resetCompact: null,
          tone: "idle" as QuotaVisualTone,
          primaryRemainingPct: null,
        }
    : null;

  const poolSummary = isPoolMode
    ? summarizePool(poolItems, locale, nowMs, summaryText, omitBucketPrefix)
    : null;

  const badgeTone: QuotaVisualTone = isPoolMode
    ? poolSummary!.tone
    : singleSummary!.tone;

  const singleEffectiveText = !isPoolMode
    ? summaryText?.trim() || singleSummary!.text
    : "";

  const canRenderHoverContent =
    showHoverCard &&
    scopeActive &&
    (isPoolMode ? poolItems.length > 0 : Boolean(projected));

  const handlePointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    if (canRenderHoverContent) scheduleOpen();
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    scheduleClose();
  };

  const handleFocus = (event: FocusEvent<HTMLElement>) => {
    if (!canRenderHoverContent) return;
    if (event.target instanceof HTMLElement && matchesFocusVisible(event.target)) {
      clearTimers();
      setHoverOpen(true);
    }
  };

  const handleBlur = () => {
    scheduleClose();
  };

  const safeMaxDots = Math.max(1, maxDots);
  const visibleDots = isPoolMode ? poolItems.slice(0, safeMaxDots) : [];
  const hiddenDotCount = isPoolMode ? Math.max(0, poolItems.length - visibleDots.length) : 0;

  const ariaSummary = isPoolMode
    ? `${hoverSummaryTitle || tr("shared.quota.inline.poolTitle", "顺序池状态")} · ${poolSummary!.text}`
    : `${hoverSummaryTitle || tr("shared.quota.inline.singleTitle", "额度详情")} · ${singleEffectiveText}`;

  const rootClasses = [
    "sp-qbadge",
    isPoolMode ? "sp-qbadge--pool" : "sp-qbadge--single",
    `is-${badgeTone}`,
    projected?.state === "rate_limited" ? "is-rate-limited" : "",
    projected?.paidCreditsFallback ? "is-paid" : "",
    projected?.stale ? "is-stale" : "",
    isEmpty ? "is-empty" : "",
    onClick ? "is-clickable" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const innerContent = isPoolMode ? (
    <>
      {resolvedSource && (
        <span className={`sp-qbadge-src is-${resolvedSource.kind}`}>{resolvedSource.label}</span>
      )}
      {poolItems.length > 0 ? (
        <>
          <span className="sp-qbadge-dots" aria-hidden="true">
            {visibleDots.map((item) => {
              const dot = poolItemDotModifier(item, nowMs);
              return (
                <span
                  key={item.id}
                  className={[
                    "sp-qbadge-dot",
                    `is-${dot.tone}`,
                    item.active ? "is-active" : "",
                    !item.enabled ? "is-disabled" : "",
                    dot.state === "rate_limited" ? "is-rate-limited" : "",
                    dot.isPaid ? "is-paid" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  data-quota-dot-state={dot.state}
                  data-active={item.active ? "true" : undefined}
                  data-enabled={item.enabled ? "true" : "false"}
                />
              );
            })}
            {hiddenDotCount > 0 && (
              <span className="sp-qbadge-more sp-mono">
                {tr("shared.quota.inline.moreItems", "+{count}", { count: hiddenDotCount })}
              </span>
            )}
          </span>
          <span className="sp-qbadge-text sp-mono">
            {poolSummary!.text.split(" · ").map((seg, idx) => (
              <span key={idx} className="sp-qbadge-seg">
                {idx > 0 && <span className="sp-qbadge-sep" aria-hidden="true">·</span>}
                {seg}
              </span>
            ))}
          </span>
        </>
      ) : (
        <span className="sp-qbadge-text">
          {emptyLabel?.trim() || tr("shared.quota.matrix.emptyAccounts", "尚未添加官方账号")}
        </span>
      )}
    </>
  ) : (
    <>
      <span
        className={[
          "sp-qbadge-dot",
          `is-${badgeTone}`,
          projected?.state === "rate_limited" ? "is-rate-limited" : "",
          projected?.paidCreditsFallback ? "is-paid" : "",
          isEmpty ? "is-empty" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-hidden="true"
      />
      {resolvedSource && (
        <span className={`sp-qbadge-src is-${resolvedSource.kind}`}>{resolvedSource.label}</span>
      )}
      <span className="sp-qbadge-text sp-mono">
        {singleEffectiveText.split(" · ").map((seg, idx) => (
          <span key={idx} className="sp-qbadge-seg">
            {idx > 0 && <span className="sp-qbadge-sep" aria-hidden="true">·</span>}
            {seg}
          </span>
        ))}
      </span>
      {singleSummary?.primaryRemainingPct !== null && singleSummary?.primaryRemainingPct !== undefined && (
        <span className="sp-qbadge-mini-track" aria-hidden="true">
          <span
            className="sp-qbadge-mini-fill"
            style={{
              transform: `scaleX(${Math.max(0, Math.min(1, singleSummary.primaryRemainingPct / 100))})`,
            }}
          />
        </span>
      )}
      {singleSummary?.resetCompact && (
        <span className="sp-qbadge-reset sp-mono">{singleSummary.resetCompact}</span>
      )}
    </>
  );

  const hoverCard =
    hoverOpen && canRenderHoverContent ? (
      <PopoverPortal>
        <div
          ref={cardRef}
          id={cardId}
          role="tooltip"
          className="sp-qhover-card"
          data-quota-hover-mode={isPoolMode ? "pool" : "single"}
          onPointerEnter={() => {
            if (leaveTimerRef.current !== null) {
              window.clearTimeout(leaveTimerRef.current);
              leaveTimerRef.current = null;
            }
          }}
          onPointerLeave={scheduleClose}
        >
          {isPoolMode ? (
            <PoolHoverCardContent
              title={hoverSummaryTitle || tr("shared.quota.inline.poolTitle", "顺序池状态")}
              items={poolItems}
              omitBucketPrefix={omitBucketPrefix}
              locale={locale}
              nowMs={nowMs}
            />
          ) : (
            <SingleHoverCardContent
              title={hoverSummaryTitle || tr("shared.quota.inline.singleTitle", "额度详情")}
              snapshot={projected!}
              fullSnapshot={singleFullSnapshot}
              omitBucketPrefix={omitBucketPrefix}
              locale={locale}
              nowMs={nowMs}
            />
          )}
        </div>
      </PopoverPortal>
    ) : null;

  if (onClick) {
    return (
      <>
        <button
          ref={(el) => {
            anchorRef.current = el;
          }}
          type="button"
          className={rootClasses}
          aria-label={ariaSummary}
          aria-describedby={hoverOpen ? cardId : undefined}
          data-quota-mode={isPoolMode ? "pool" : "single"}
          data-quota-state={projected?.state}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onClick={(event) => {
            event.stopPropagation();
            closeHover();
            onClick();
          }}
        >
          {innerContent}
        </button>
        {hoverCard}
      </>
    );
  }

  const spanFocusable = focusable && canRenderHoverContent;

  return (
    <>
      <span
        ref={(el) => {
          anchorRef.current = el;
        }}
        className={rootClasses}
        tabIndex={spanFocusable ? 0 : undefined}
        aria-label={ariaSummary}
        aria-describedby={hoverOpen ? cardId : undefined}
        data-quota-mode={isPoolMode ? "pool" : "single"}
        data-quota-state={projected?.state}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={spanFocusable ? handleFocus : undefined}
        onBlur={spanFocusable ? handleBlur : undefined}
      >
        {innerContent}
      </span>
      {hoverCard}
    </>
  );
}

function PoolHoverCardContent({
  title,
  items,
  omitBucketPrefix = false,
  locale,
  nowMs,
}: {
  title: string;
  items: readonly QuotaInlinePoolItem[];
  omitBucketPrefix?: boolean;
  locale: string;
  nowMs: number;
}) {
  const enabledCount = items.filter((i) => i.enabled).length;
  return (
    <div className="sp-qhover-body">
      <div className="sp-qhover-head">
        <span className="sp-qhover-title">{title}</span>
        <span className="sp-qhover-meta sp-mono">
          {tr("shared.quota.inline.poolCount", "{enabled}/{total} 启用", {
            enabled: enabledCount,
            total: items.length,
          })}
        </span>
      </div>
      <div className="sp-qhover-pool-list">
        {items.map((item) => {
          const dot = poolItemDotModifier(item, nowMs);
          const projected = item.snapshot ? projectDisplayQuota(item.snapshot, nowMs) : null;
          const itemOmitPrefix = omitBucketPrefix && shouldOmitQuotaBucketPrefix(projected?.windows);
          const summary = projected
            ? summarizeDisplayQuota(projected, locale, nowMs, { omitBucketPrefix: itemOmitPrefix })
            : null;
          const itemFullTip = projected
            ? buildQuotaTooltipWindows(projected, item.fullSnapshot ?? projected.fullSnapshot ?? null, nowMs)
            : { rows: [], expanded: false };
          const grouped =
            item.enabled &&
            projected &&
            !itemFullTip.expanded &&
            !item.summaryText?.trim() &&
            !projected.statusLabel?.trim() &&
            !projected.errorKind &&
            projected.state !== "rate_limited"
              ? groupQuotaWindows(projected.windows, projected.bucketsGrouped, { omitBucketPrefix: itemOmitPrefix })
              : [];
          const metricText = !item.enabled
            ? tr("shared.quota.state.disabled", "已停用")
            : item.summaryText?.trim() ||
              summary?.text ||
              formatQuotaDisplayStateLabel({
                state: item.state,
                paidCreditsFallback: item.paidCreditsFallback,
              });
          return (
            <div
              key={item.id}
              className={`sp-qhover-pool-row is-${dot.tone}${item.active ? " is-active" : ""}${!item.enabled ? " is-disabled" : ""}`}
            >
              <div className="sp-qhover-pool-top">
                <span className="sp-qhover-rank sp-mono">#{item.rank}</span>
                <span
                  className={[
                    "sp-qbadge-dot",
                    `is-${dot.tone}`,
                    item.active ? "is-active" : "",
                    !item.enabled ? "is-disabled" : "",
                    dot.state === "rate_limited" ? "is-rate-limited" : "",
                    dot.isPaid ? "is-paid" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  aria-hidden="true"
                />
                <span className="sp-qhover-item-name" title={item.label}>
                  {item.label}
                </span>
                {item.active && (
                  <span className="sp-qhover-chip is-active">
                    {tr("shared.quota.inline.active", "当前")}
                  </span>
                )}
                {!item.active && item.isPrimary && (
                  <span className="sp-qhover-chip">
                    {tr("shared.quota.inline.primary", "优先")}
                  </span>
                )}
              </div>
              {item.enabled && itemFullTip.expanded ? (
                <div className="sp-qhover-pool-wins sp-qhover-windows--full" data-quota-full-buckets="true">
                  {itemFullTip.rows.map((row) => (
                    <div
                      key={row.id}
                      className={`sp-qhover-pool-win is-${row.tone}${row.active ? " is-active-bucket" : ""}`}
                      data-quota-window={row.key}
                      data-quota-active-bucket={row.active ? "true" : undefined}
                    >
                      <span className="sp-qhover-pool-win-label" title={row.label}>
                        {row.label}
                        {row.active ? ` · ${tr("shared.quota.fullTooltip.active", "当前消耗")}` : ""}
                      </span>
                      <span className="sp-qhover-pool-win-val sp-mono">
                        {row.remainingPct !== null ? `${formatQuotaPercent(row.remainingPct)}%` : "—"}
                      </span>
                      {row.resetCompact && (
                        <span className="sp-qhover-pool-win-reset sp-mono" title={row.resetFull ?? undefined}>
                          {row.resetCompact}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              ) : grouped.length > 0 ? (
                <div className="sp-qhover-pool-wins">
                  {projected?.paidCreditsFallback && summary?.text && (
                    <div className="sp-qhover-pool-win is-warn">
                      <span className="sp-qhover-pool-win-label">{summary.text}</span>
                    </div>
                  )}
                  {grouped.map((row) => {
                    const pctText = row.remainingPct !== null ? `${formatQuotaPercent(row.remainingPct)}%` : "—";
                    const compactReset = formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct);
                    const fullReset = formatQuotaReset(row.resetsAt, locale, nowMs, "reset");
                    return (
                      <div key={row.id} className={`sp-qhover-pool-win is-${row.tone}`}>
                        <span className="sp-qhover-pool-win-label" title={row.label}>{row.label}</span>
                        <span className="sp-qhover-pool-win-val sp-mono">{pctText}</span>
                        {compactReset && (
                          <span className="sp-qhover-pool-win-reset sp-mono" title={fullReset ?? undefined}>
                            {compactReset}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className={`sp-qhover-item-metric sp-mono is-${dot.tone}`}>
                  {metricText}
                  {summary?.resetCompact ? ` · ${summary.resetCompact}` : ""}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SingleHoverCardContent({
  title,
  snapshot,
  fullSnapshot,
  omitBucketPrefix = false,
  locale,
  nowMs,
}: {
  title: string;
  snapshot: QuotaDisplaySnapshot;
  fullSnapshot?: QuotaDisplaySnapshot | null;
  omitBucketPrefix?: boolean;
  locale: string;
  nowMs: number;
}) {
  const fullTip = buildQuotaTooltipWindows(snapshot, fullSnapshot, nowMs);
  const omitPrefix = omitBucketPrefix && shouldOmitQuotaBucketPrefix(snapshot.windows);
  const grouped = groupQuotaWindows(
    snapshot.windows,
    snapshot.bucketsGrouped,
    { omitBucketPrefix: omitPrefix },
  );
  const isDeterministicErr =
    snapshot.errorKind === "auth" || snapshot.errorKind === "retired" || snapshot.errorKind === "parse";
  const freshness = isDeterministicErr ? null : formatFreshnessAgo(snapshot.checkedAt, nowMs);
  const exactCheckedAt = !isDeterministicErr ? formatExactTimestamp(snapshot.checkedAt, locale) : null;
  const freshnessTitle = exactCheckedAt
    ? tr("shared.quota.freshExact", "上次更新：{time}", { time: exactCheckedAt })
    : undefined;
  const tone = resolveQuotaVisualTone(snapshot.state, {
    errorKind: snapshot.errorKind,
    paidCreditsFallback: snapshot.paidCreditsFallback,
    stale: snapshot.stale,
  });
  const stateLabel = formatQuotaDisplayStateLabel(snapshot);
  const hasAmount = typeof snapshot.remaining === "number" && Number.isFinite(snapshot.remaining);
  const formattedAmount = hasAmount
    ? formatCurrencyAmountIntl(snapshot.remaining!, snapshot.unit, locale)
    : null;
  const isRetryCooldown =
    snapshot.state === "rate_limited" || snapshot.source === "runtime-error";
  const hasAnyWindowReset = (fullTip.expanded ? fullTip.rows : grouped).some((row) => Boolean(row.resetsAt));
  const resetText =
    isRetryCooldown || !hasAnyWindowReset
      ? formatQuotaReset(
          isRetryCooldown
            ? (snapshot.resetsAt ?? effectiveRateLimitCooldownUntil(snapshot))
            : snapshot.resetsAt,
          locale,
          nowMs,
          isRetryCooldown ? "retry" : "reset",
        )
      : null;
  const message =
    snapshot.guidance?.trim() ||
    (snapshot.state === "unsupported" && snapshot.unsupportedReason
      ? formatUnsupportedReasonCopy(snapshot.unsupportedReason).guidance
      : formatQuotaMessage({
          ...snapshot,
          scope: snapshot.scope ?? "harness",
          scopeId: snapshot.scopeId ?? "",
          state: snapshot.state === "rate_limited" ? "exhausted" : snapshot.state,
          source: snapshot.source ?? "adapter-query",
          checkedAt: snapshot.checkedAt ?? "",
        }));

  return (
    <div className="sp-qhover-body">
      <div className="sp-qhover-head">
        <span className="sp-qhover-title">{snapshot.planLabel || title}</span>
        <span className={`sp-qhover-state is-${tone}`}>{stateLabel}</span>
      </div>

      {fullTip.expanded ? (
        <div className="sp-qhover-windows sp-qhover-windows--full" data-quota-full-buckets="true">
          {fullTip.rows.map((row) => (
            <FullBucketTooltipRow key={row.id} row={row} nowMs={nowMs} />
          ))}
        </div>
      ) : grouped.length > 0 && (
        <div className="sp-qhover-windows">
          {grouped.map((row) => {
            const pctText = row.remainingPct !== null ? `${formatQuotaPercent(row.remainingPct)}%` : "—";
            const compactReset = formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct);
            const fullReset = formatQuotaReset(row.resetsAt, locale, nowMs, "reset");
            return (
              <div key={row.id} className={`sp-qhover-win-row is-${row.tone}`}>
                <span className="sp-qhover-win-label" title={row.label}>{row.label}</span>
                <span className="sp-qhover-win-track" aria-hidden="true">
                  <span
                    className="sp-qhover-win-fill"
                    style={{
                      transform: `scaleX(${Math.max(0, Math.min(1, (row.remainingPct ?? 0) / 100))})`,
                    }}
                  />
                </span>
                <span className="sp-qhover-win-val sp-mono">{pctText}</span>
                {compactReset && (
                  <span className="sp-qhover-win-reset sp-mono" title={fullReset ?? undefined}>
                    {compactReset}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {formattedAmount && (
        <div className="sp-qhover-kv">
          <span className="sp-qhover-kv-label">{tr("shared.quota.grid.balanceTitle", "可用余额")}</span>
          <span className={`sp-qhover-kv-val sp-mono is-${tone}`}>{formattedAmount}</span>
        </div>
      )}

      {message && <p className="sp-qhover-note">{message}</p>}

      {(resetText || freshness) && (
        <div className="sp-qhover-foot">
          {resetText && <span className="sp-mono">{resetText}</span>}
          {freshness && (
            <time dateTime={snapshot.checkedAt} title={freshnessTitle}>
              {freshness}
            </time>
          )}
        </div>
      )}
    </div>
  );
}

function FullBucketTooltipRow({
  row,
  nowMs,
}: {
  row: QuotaTooltipWindowRow;
  nowMs: number;
}) {
  void nowMs;
  const pctText = row.remainingPct !== null ? `${formatQuotaPercent(row.remainingPct)}%` : "—";
  return (
    <div
      className={`sp-qhover-win-row is-${row.tone}${row.active ? " is-active-bucket" : ""}`}
      data-quota-window={row.key}
      data-quota-active-bucket={row.active ? "true" : undefined}
    >
      <span className="sp-qhover-win-label" title={row.label}>
        {row.label}
      </span>
      <span className="sp-qhover-win-track" aria-hidden="true">
        <span
          className="sp-qhover-win-fill"
          style={{
            transform: `scaleX(${Math.max(0, Math.min(1, (row.remainingPct ?? 0) / 100))})`,
          }}
        />
      </span>
      <span className="sp-qhover-win-val sp-mono">{pctText}</span>
      {row.resetCompact && (
        <span className="sp-qhover-win-reset sp-mono" title={row.resetFull ?? undefined}>
          {row.resetCompact}
        </span>
      )}
      {row.active && (
        <span className="sp-qhover-chip is-active sp-qhover-win-active">
          {tr("shared.quota.fullTooltip.active", "当前消耗")}
        </span>
      )}
    </div>
  );
}
