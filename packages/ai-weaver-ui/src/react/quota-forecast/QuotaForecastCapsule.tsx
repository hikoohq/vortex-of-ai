import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  DEFAULT_QUOTA_FORECAST_LOOKBACK,
  QUOTA_FORECAST_LOOKBACKS,
  QUOTA_FORECAST_WINDOW_POLICIES,
  type QuotaForecastLookback,
  type QuotaForecastWindowPolicy,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { PopoverPortal, useAnchoredPopover } from "../popover.js";
import { SubscriptionExpiryBadge } from "../quota-components/SubscriptionExpiryControl.js";
import {
  formatSubscriptionExpiryDateText,
  formatUrgentSubscriptionBadgeText,
  selectUrgentSubscriptionSubjects,
  type SubscriptionExpirySubject,
} from "../quota-subscription-model.js";
import { ForecastWindowColumnHead, ForecastWindowRows } from "./ForecastWindowTable.js";
import type { QuotaForecastItem } from "./quota-forecast-model.js";

const DEFAULT_ROTATE_INTERVAL_MS = 5_000;
const HOVER_ENTER_DELAY_MS = 90;
const HOVER_LEAVE_DELAY_MS = 160;

export interface QuotaForecastCapsuleProps {
  items: readonly QuotaForecastItem[];
  /** Deduplicated active subscription expiry subjects (including subjects without quota metrics). */
  subscriptions?: readonly SubscriptionExpirySubject[];
  lookback: QuotaForecastLookback;
  windowPolicy: QuotaForecastWindowPolicy;
  capsuleVisible?: boolean;
  pinnedItemId?: string;
  disabledItemIds?: readonly string[];
  rotateIntervalMs?: number;
  onUpdatePreferences: (patch: Partial<UiPreferences>) => void | Promise<unknown>;
  /** Navigates directly to the owning management screen for a subscription subject. */
  onNavigateSubscription?: (subject: SubscriptionExpirySubject) => void;
  /** Opens the Usage overview page to inspect all tracked subscriptions. */
  onOpenUsage?: () => void;
  /** Notifies host shell when hover card or config popover opens/closes (QF-B09 WebContentsView coordination). */
  onOverlayOpenChange?: (open: boolean) => void;
  className?: string;
}

function lookbackLabel(value: QuotaForecastLookback): string {
  return value.toUpperCase();
}

function policyLabel(policy: QuotaForecastWindowPolicy): string {
  if (policy === "5h") return tr("shared.quotaForecast.policy5h", "固定 5H");
  if (policy === "7d") return tr("shared.quotaForecast.policy7d", "固定 7D");
  return tr("shared.quotaForecast.policyAuto", "自动（最早耗尽）");
}

function placeAnchoredFixed(
  anchor: HTMLElement | null,
  popup: HTMLElement | null,
  preferredMaxW: number,
): void {
  if (!anchor || !popup || typeof window === "undefined") return;
  const rect = anchor.getBoundingClientRect();
  const viewW = document.documentElement.clientWidth || window.innerWidth || 1280;
  const viewH = window.innerHeight || 800;
  const pad = 10;
  const offset = 8;

  const popRect = popup.getBoundingClientRect();
  const popW = popRect.width > 0 ? popRect.width : Math.min(preferredMaxW, viewW - pad * 2);
  const popH = popRect.height > 0 ? popRect.height : 260;

  const desiredLeft = rect.right - popW;
  const clampedLeft = Math.max(pad, Math.min(desiredLeft, viewW - popW - pad));
  const desiredTop = rect.bottom + offset;
  const clampedTop = Math.max(pad, Math.min(desiredTop, Math.max(pad, viewH - popH - pad)));

  popup.style.left = `${Math.round(clampedLeft)}px`;
  popup.style.top = `${Math.round(clampedTop)}px`;
}

/**
 * Top-bar strictly fixed-width (220px, zero-jitter) rotating quota burn forecast capsule.
 * - Hover pauses rotation and displays all monitored items with complete multi-period metrics.
 * - Click opens the lightweight configuration popover synced via host `UiPreferences`.
 */
export function QuotaForecastCapsule({
  items,
  subscriptions = [],
  lookback = DEFAULT_QUOTA_FORECAST_LOOKBACK,
  windowPolicy = "auto",
  capsuleVisible = true,
  pinnedItemId,
  disabledItemIds = [],
  rotateIntervalMs = DEFAULT_ROTATE_INTERVAL_MS,
  onUpdatePreferences,
  onNavigateSubscription,
  onOpenUsage,
  onOverlayOpenChange,
  className = "",
}: QuotaForecastCapsuleProps) {
  useUiLocale();
  const hoverCardId = useId();
  const alertHoverCardId = useId();
  const hoverCardRef = useRef<HTMLDivElement | null>(null);
  const hoverListRef = useRef<HTMLDivElement | null>(null);
  const alertHoverCardRef = useRef<HTMLDivElement | null>(null);
  const enterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alertEnterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alertLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [hovered, setHovered] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [hoverHasMore, setHoverHasMore] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [alertHoverOpen, setAlertHoverOpen] = useState(false);
  const [alertOpen, setAlertOpen] = useState(false);
  const [rotationIndex, setRotationIndex] = useState(0);

  const handleCloseConfig = useCallback((restoreFocus: boolean) => {
    setConfigOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  const handleCloseAlert = useCallback((restoreFocus: boolean) => {
    setAlertOpen(false);
    if (restoreFocus) alertBtnRef.current?.focus();
  }, []);

  // BEAR-03: Reuse shared useAnchoredPopover for positioning, ResizeObserver reflow,
  // capture-phase pointerdown outside close, dialogStack overlay registration & Escape priority.
  const { anchorRef: buttonRef, popoverRef: configRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    configOpen,
    handleCloseConfig,
    {
      align: "end",
      placement: "bottom",
      offset: 8,
      matchWidth: false,
      minWidth: 320,
      maxWidth: 380,
    },
  );

  const { anchorRef: alertBtnRef, popoverRef: alertPopoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    alertOpen,
    handleCloseAlert,
    {
      align: "end",
      placement: "bottom",
      offset: 8,
      matchWidth: false,
      minWidth: 300,
      maxWidth: 420,
    },
  );

  const urgentSubscriptions = useMemo(
    () => selectUrgentSubscriptionSubjects(subscriptions),
    [subscriptions],
  );
  const subBySubjectId = useMemo(() => {
    const map = new Map<string, SubscriptionExpirySubject>();
    for (const sub of subscriptions) map.set(sub.id, sub);
    return map;
  }, [subscriptions]);
  const forecastSubjectIds = useMemo(
    () => new Set(items.map((item) => `${item.scope}:${item.scopeId}`)),
    [items],
  );
  const unobservedSubscriptions = useMemo(
    () => subscriptions.filter((sub) => !forecastSubjectIds.has(sub.id)),
    [subscriptions, forecastSubjectIds],
  );

  const disabledSet = useMemo(() => new Set(disabledItemIds), [disabledItemIds]);
  const enabledItems = useMemo(
    () => items.filter((item) => !disabledSet.has(item.id)),
    [items, disabledSet],
  );
  const pinnedItem = useMemo(
    () => (pinnedItemId ? items.find((item) => item.id === pinnedItemId) ?? null : null),
    [items, pinnedItemId],
  );

  const activeItem = pinnedItem ?? (enabledItems.length > 0 ? enabledItems[rotationIndex % enabledItems.length] ?? null : null);
  const isPinned = Boolean(pinnedItem);

  const clearHoverTimers = useCallback(() => {
    if (enterTimerRef.current !== null) {
      clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (alertEnterTimerRef.current !== null) {
      clearTimeout(alertEnterTimerRef.current);
      alertEnterTimerRef.current = null;
    }
    if (alertLeaveTimerRef.current !== null) {
      clearTimeout(alertLeaveTimerRef.current);
      alertLeaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);

  useEffect(() => {
    if (!capsuleVisible || (items.length === 0 && urgentSubscriptions.length === 0)) {
      clearHoverTimers();
      setHovered(false);
      setHoverOpen(false);
      setConfigOpen(false);
      setAlertHoverOpen(false);
      setAlertOpen(false);
    }
  }, [capsuleVisible, items.length, urgentSubscriptions.length, clearHoverTimers]);

  useEffect(() => {
    if (urgentSubscriptions.length === 0) {
      setAlertHoverOpen(false);
      setAlertOpen(false);
    }
  }, [urgentSubscriptions.length]);

  // Clamp index when enabled items list changes.
  useEffect(() => {
    if (enabledItems.length === 0) {
      setRotationIndex(0);
    } else {
      setRotationIndex((prev) => prev % enabledItems.length);
    }
  }, [enabledItems.length]);

  // 5s gentle carousel when not pinned, not hovered, and config popover is closed.
  useEffect(() => {
    if (!capsuleVisible || isPinned || hovered || configOpen || enabledItems.length <= 1) return;
    const timer = setInterval(() => {
      setRotationIndex((prev) => (prev + 1) % enabledItems.length);
    }, Math.max(1000, rotateIntervalMs));
    return () => clearInterval(timer);
  }, [capsuleVisible, isPinned, hovered, configOpen, enabledItems.length, rotateIntervalMs]);

  const overlayOpen =
    capsuleVisible &&
    (items.length > 0 || urgentSubscriptions.length > 0) &&
    (hoverOpen || configOpen || alertHoverOpen || alertOpen);
  const onOverlayOpenChangeRef = useRef(onOverlayOpenChange);
  onOverlayOpenChangeRef.current = onOverlayOpenChange;

  useEffect(() => {
    onOverlayOpenChangeRef.current?.(overlayOpen);
  }, [overlayOpen]);

  useEffect(() => () => {
    onOverlayOpenChangeRef.current?.(false);
  }, []);

  useEffect(() => {
    if (!alertOpen) return;
    alertPopoverRef.current?.focus();
  }, [alertOpen, alertPopoverRef]);

  useEffect(() => {
    if (!configOpen) return;
    configRef.current?.focus();
  }, [configOpen, configRef]);

  useEffect(() => {
    if ((!hoverOpen && !alertHoverOpen) || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearHoverTimers();
        setHovered(false);
        setHoverOpen(false);
        setAlertHoverOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [hoverOpen, alertHoverOpen, clearHoverTimers]);

  const syncHoverScroll = useCallback(() => {
    const listEl = hoverListRef.current;
    if (!listEl) {
      setHoverHasMore(false);
      return;
    }
    const { scrollHeight, clientHeight, scrollTop } = listEl;
    if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight) || clientHeight <= 0) {
      setHoverHasMore(false);
      return;
    }
    const top = Number.isFinite(scrollTop) ? scrollTop : 0;
    setHoverHasMore(scrollHeight - clientHeight - top > 2);
  }, []);

  useLayoutEffect(() => {
    if (!hoverOpen) {
      setHoverHasMore(false);
      return;
    }
    const sync = () => {
      placeAnchoredFixed(buttonRef.current, hoverCardRef.current, 460);
      syncHoverScroll();
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [hoverOpen, items.length, lookback, buttonRef, syncHoverScroll]);

  const handlePointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") return;
      setHovered(true);
      if (configOpen || alertOpen) return;
      if (leaveTimerRef.current !== null) {
        clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
      if (hoverOpen || enterTimerRef.current !== null) return;
      enterTimerRef.current = setTimeout(() => {
        enterTimerRef.current = null;
        setHoverOpen(true);
      }, HOVER_ENTER_DELAY_MS);
    },
    [configOpen, hoverOpen],
  );

  const handlePointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") return;
      if (enterTimerRef.current !== null) {
        clearTimeout(enterTimerRef.current);
        enterTimerRef.current = null;
      }
      if (leaveTimerRef.current !== null) return;
      leaveTimerRef.current = setTimeout(() => {
        leaveTimerRef.current = null;
        setHovered(false);
        setHoverOpen(false);
      }, HOVER_LEAVE_DELAY_MS);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!alertHoverOpen) return;
    const sync = () => {
      placeAnchoredFixed(alertBtnRef.current, alertHoverCardRef.current, 360);
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [alertHoverOpen, urgentSubscriptions.length, alertBtnRef]);

  const handleAlertPointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") return;
      if (alertOpen || configOpen) return;
      if (alertLeaveTimerRef.current !== null) {
        clearTimeout(alertLeaveTimerRef.current);
        alertLeaveTimerRef.current = null;
      }
      if (alertHoverOpen || alertEnterTimerRef.current !== null) return;
      alertEnterTimerRef.current = setTimeout(() => {
        alertEnterTimerRef.current = null;
        setAlertHoverOpen(true);
      }, HOVER_ENTER_DELAY_MS);
    },
    [alertOpen, configOpen, alertHoverOpen],
  );

  const handleAlertPointerLeave = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    if (alertEnterTimerRef.current !== null) {
      clearTimeout(alertEnterTimerRef.current);
      alertEnterTimerRef.current = null;
    }
    if (alertLeaveTimerRef.current !== null) return;
    alertLeaveTimerRef.current = setTimeout(() => {
      alertLeaveTimerRef.current = null;
      setAlertHoverOpen(false);
    }, HOVER_LEAVE_DELAY_MS);
  }, []);

  const handleToggleAlert = useCallback(() => {
    clearHoverTimers();
    setHoverOpen(false);
    setAlertHoverOpen(false);
    setConfigOpen(false);
    setAlertOpen((prev) => !prev);
  }, [clearHoverTimers]);

  const handleToggleConfig = useCallback(() => {
    clearHoverTimers();
    setHoverOpen(false);
    setAlertHoverOpen(false);
    setAlertOpen(false);
    setConfigOpen((prev) => !prev);
  }, [clearHoverTimers]);

  const handleToggleItemIncluded = useCallback(
    (itemId: string, included: boolean) => {
      const next = new Set(disabledItemIds);
      if (included) next.delete(itemId);
      else next.add(itemId);
      void onUpdatePreferences({ quotaForecastDisabledItemIds: [...next] });
    },
    [disabledItemIds, onUpdatePreferences],
  );

  const handleSetPinned = useCallback(
    (itemId: string | null) => {
      // Pass empty string to clear across both IPC and JSON-RPC preference updates.
      void onUpdatePreferences({ quotaForecastPinnedItemId: itemId ?? "" });
    },
    [onUpdatePreferences],
  );

  if (!capsuleVisible || (items.length === 0 && urgentSubscriptions.length === 0)) return null;

  const hasUrgentAlert = urgentSubscriptions.length > 0;
  const worstUrgentStatus = urgentSubscriptions.some((s) => s.expiry.status === "expired")
    ? "expired"
    : "expiring";
  const urgentBadgeText = hasUrgentAlert
    ? formatUrgentSubscriptionBadgeText(urgentSubscriptions)
    : "";

  const toneClass = activeItem ? `is-${activeItem.tone}` : "is-idle";
  const summaryLine = activeItem
    ? `${activeItem.capsuleName} · ${activeItem.primaryWindow.levelText} · ${activeItem.primaryWindow.forecast.etaText}`
    : tr("shared.quotaForecast.capsuleNoneChecked", "未勾选监控项");

  const capsuleButton = items.length > 0 ? (
    <button
      ref={buttonRef}
      type="button"
      id="btn-sky-quota-forecast"
      className={`sp-qf-capsule ${toneClass}${className ? ` ${className}` : ""}`}
      data-quota-forecast-capsule=""
      data-lookback={lookback}
      data-policy={windowPolicy}
      data-active-item-id={activeItem?.id ?? ""}
      data-pinned={isPinned ? "true" : "false"}
      data-paused={hovered || configOpen ? "true" : "false"}
      aria-haspopup="dialog"
      aria-expanded={configOpen}
      aria-describedby={hoverOpen ? hoverCardId : undefined}
      aria-label={
        activeItem
          ? tr("shared.quotaForecast.capsuleAria", "额度耗尽预测：{summary} · 点击配置回看时长与轮播项", {
              summary: summaryLine,
            })
          : tr("shared.quotaForecast.capsuleEmptyAria", "额度耗尽预测：未勾选监控项 · 点击配置")
      }
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onClick={handleToggleConfig}
    >
      <span className="sp-qf-capsule-track" key={activeItem?.id ?? "empty"}>
        <span className={`sp-qf-dot ${toneClass}`} aria-hidden="true" />
        {isPinned ? <span className="sp-qf-capsule-pin" aria-hidden="true" /> : null}
        {activeItem ? (
          <>
            <span className="sp-qf-capsule-name">{activeItem.capsuleName}</span>
            <span className="sp-qf-capsule-level">{activeItem.primaryWindow.levelText}</span>
            <span className="sp-qf-capsule-sep" aria-hidden="true">·</span>
            <span className="sp-qf-capsule-eta">{activeItem.primaryWindow.forecast.etaText}</span>
          </>
        ) : (
          <>
            <span className="sp-qf-capsule-name">
              {tr("shared.quotaForecast.capsuleNoneChecked", "未勾选监控项")}
            </span>
            <span className="sp-qf-capsule-eta">--</span>
          </>
        )}
      </span>
    </button>
  ) : null;

  const urgentAlertButton = hasUrgentAlert ? (
    <button
      ref={alertBtnRef}
      type="button"
      id="btn-sky-sub-expiry-alert"
      className={`sp-qf-sub-alert is-${worstUrgentStatus}`}
      data-subscription-expiry-alert=""
      data-subscription-alert-status={worstUrgentStatus}
      data-subscription-alert-count={urgentSubscriptions.length}
      aria-haspopup="dialog"
      aria-expanded={alertOpen}
      aria-describedby={alertHoverOpen ? alertHoverCardId : undefined}
      aria-label={tr("shared.quotaSub.alertAria", "订阅临期提醒：{summary} · 点击查看并定位主体", {
        summary: urgentBadgeText,
      })}
      onPointerEnter={handleAlertPointerEnter}
      onPointerLeave={handleAlertPointerLeave}
      onClick={handleToggleAlert}
    >
      <span
        className={`sp-qf-dot ${worstUrgentStatus === "expired" ? "is-error" : "is-warn"}`}
        aria-hidden="true"
      />
      <span className="sp-qf-sub-alert-text">{urgentBadgeText}</span>
    </button>
  ) : null;

  return (
    <>
      {hasUrgentAlert ? (
        <span className="sp-qf-slot-group">
          {urgentAlertButton}
          {capsuleButton}
        </span>
      ) : (
        capsuleButton
      )}

      {alertHoverOpen && !alertOpen && !configOpen && hasUrgentAlert && (
        <PopoverPortal>
          <div
            ref={alertHoverCardRef}
            id={alertHoverCardId}
            className="sp-qf-sub-popover"
            role="tooltip"
            data-subscription-alert-hover=""
            onPointerEnter={handleAlertPointerEnter}
            onPointerLeave={handleAlertPointerLeave}
          >
            <div className="sp-qf-hover-head">
              <span className="sp-qf-hover-title-group">
                <span className="sp-qf-hover-title">
                  {tr("shared.quotaSub.alertTitle", "订阅临期提醒")}
                </span>
                <span className="sp-qf-badge is-gold">{urgentSubscriptions.length}</span>
              </span>
              <span className="sp-qf-hover-hint">
                {tr("shared.quotaSub.alertClickHint", "点击定位主体")}
              </span>
            </div>
            <div className="sp-qf-sub-list">
              {urgentSubscriptions.map((sub) => (
                <div
                  key={sub.id}
                  className={`sp-qf-hover-sub-row`}
                  data-subscription-alert-hover-item={sub.id}
                >
                  <span className="sp-qf-hover-item-name">
                    <span
                      className={`sp-qf-dot ${sub.expiry.status === "expired" ? "is-error" : "is-warn"}`}
                      aria-hidden="true"
                    />
                    <span className="sp-qf-hover-item-label">{sub.name}</span>
                  </span>
                  <SubscriptionExpiryBadge expiry={sub.expiry} variant="compact" />
                </div>
              ))}
            </div>
          </div>
        </PopoverPortal>
      )}

      {alertOpen && hasUrgentAlert && (
        <PopoverPortal>
          <div
            ref={alertPopoverRef}
            className="sp-qf-sub-popover"
            role="dialog"
            aria-modal="false"
            aria-label={tr("shared.quotaSub.alertPopoverAria", "临期与已过期订阅列表")}
            data-subscription-alert-popover=""
            data-dialog-stack-layer="true"
            tabIndex={-1}
          >
            <div className="sp-qf-config-head">
              <strong className="sp-qf-config-title">
                {tr("shared.quotaSub.alertTitle", "订阅临期提醒")}
              </strong>
              <span className="sp-qf-badge is-gold">{urgentSubscriptions.length}</span>
            </div>
            <div className="sp-qf-sub-list">
              {urgentSubscriptions.map((sub) => (
                <button
                  key={sub.id}
                  type="button"
                  className={`sp-qf-sub-row is-${sub.expiry.status}`}
                  data-action="qf-sub-locate"
                  data-subscription-subject-id={sub.id}
                  onClick={() => {
                    setAlertOpen(false);
                    onNavigateSubscription?.(sub);
                  }}
                >
                  <span className="sp-qf-sub-row-main">
                    <span className="sp-qf-sub-row-title">
                      <span
                        className={`sp-qf-dot ${sub.expiry.status === "expired" ? "is-error" : "is-warn"}`}
                        aria-hidden="true"
                      />
                      <span className="sp-qf-sub-row-name">{sub.name}</span>
                    </span>
                    <span
                      className="sp-qf-sub-row-meta"
                      title={[sub.scopeLabel, sub.planLabel, formatSubscriptionExpiryDateText(sub.expiry)].filter(Boolean).join(" · ")}
                    >
                      {[sub.scopeLabel, sub.planLabel, formatSubscriptionExpiryDateText(sub.expiry, { seconds: false })].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="sp-qf-sub-row-end">
                    <SubscriptionExpiryBadge expiry={sub.expiry} variant="compact" />
                    {onNavigateSubscription ? (
                      <span className="sp-qf-sub-locate">
                        {tr("shared.quotaSub.locateAction", "定位 →")}
                      </span>
                    ) : null}
                  </span>
                </button>
              ))}
            </div>
            {onOpenUsage ? (
              <div className="sp-qf-sub-foot">
                <button
                  type="button"
                  className="sp-qf-sub-usage-link"
                  data-action="qf-sub-open-usage"
                  onClick={() => {
                    setAlertOpen(false);
                    onOpenUsage();
                  }}
                >
                  {tr("shared.quotaSub.openUsageLink", "在用量页查看全部 →")}
                </button>
              </div>
            ) : null}
          </div>
        </PopoverPortal>
      )}

      {hoverOpen && !configOpen && (
        <PopoverPortal>
          <div
            ref={hoverCardRef}
            id={hoverCardId}
            className="sp-qf-hover-card"
            role="tooltip"
            data-quota-forecast-hover=""
            onPointerEnter={handlePointerEnter}
            onPointerLeave={handlePointerLeave}
          >
            <div className="sp-qf-hover-head">
              <span className="sp-qf-hover-title-group">
                <span className="sp-qf-hover-title">
                  {tr("shared.quotaForecast.title", "额度消耗预测")}
                </span>
                <span className="sp-qf-badge is-gold">
                  {tr("shared.quotaForecast.lookbackShort", "{window} 均速", {
                    window: lookbackLabel(lookback),
                  })}
                </span>
                {isPinned ? (
                  <span className="sp-qf-badge">
                    {tr("shared.quotaForecast.hoverPinnedBadge", "已钉住")}
                  </span>
                ) : enabledItems.length > 1 ? (
                  <span className="sp-qf-badge">
                    {tr("shared.quotaForecast.hoverPausedBadge", "轮播已暂停")}
                  </span>
                ) : null}
              </span>
              <span className="sp-qf-hover-hint">
                {tr("shared.quotaForecast.hoverClickHint", "点击配置")}
              </span>
            </div>

            <ForecastWindowColumnHead />

            <div ref={hoverListRef} className="sp-qf-hover-list" onScroll={syncHoverScroll}>
              {items.map((item) => {
                const isCurrent = item.id === activeItem?.id;
                const isExcluded = disabledSet.has(item.id) && item.id !== pinnedItem?.id;
                const itemSub = subBySubjectId.get(`${item.scope}:${item.scopeId}`);
                return (
                  <div
                    key={item.id}
                    className={`sp-qf-hover-item${isCurrent ? " is-active" : ""}${isExcluded ? " is-muted" : ""}`}
                    data-forecast-hover-item={item.id}
                  >
                    <div className="sp-qf-hover-item-head">
                      <span className="sp-qf-hover-item-name">
                        <span className={`sp-qf-dot is-${item.tone}`} aria-hidden="true" />
                        <span className="sp-qf-hover-item-label">{item.name}</span>
                      </span>
                      <span className="sp-qf-card-tags">
                        {itemSub ? (
                          <SubscriptionExpiryBadge expiry={itemSub.expiry} variant="compact" />
                        ) : null}
                        <span className="sp-qf-badge">{item.scopeLabel}</span>
                      </span>
                    </div>

                    <ForecastWindowRows windows={item.windows} />
                  </div>
                );
              })}

              {unobservedSubscriptions.length > 0 ? (
                <div className="sp-qf-hover-sub-section" data-forecast-hover-subscriptions="">
                  <span className="sp-qf-hover-sub-title">
                    {tr("shared.quotaSub.otherTrackedTitle", "其他已跟踪订阅")}
                  </span>
                  {unobservedSubscriptions.map((sub) => (
                    <div
                      key={sub.id}
                      className="sp-qf-hover-sub-row"
                      data-forecast-hover-sub-item={sub.id}
                    >
                      <span className="sp-qf-hover-item-name">
                        <span
                          className={`sp-qf-dot ${sub.expiry.status === "expired" ? "is-error" : sub.expiry.status === "expiring" ? "is-warn" : "is-ok"}`}
                          aria-hidden="true"
                        />
                        <span className="sp-qf-hover-item-label">{sub.name}</span>
                      </span>
                      <span className="sp-qf-card-tags">
                        <SubscriptionExpiryBadge expiry={sub.expiry} variant="compact" />
                        <span className="sp-qf-badge">{sub.scopeLabel}</span>
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
            {hoverHasMore && (
              <div className="sp-qf-hover-scroll-hint" data-forecast-hover-scroll-hint="" aria-hidden="true">
                {tr("shared.quotaForecast.hoverScrollHint", "下滑查看更多（共 {count} 项）↓", {
                  count: items.length,
                })}
              </div>
            )}
          </div>
        </PopoverPortal>
      )}

      {configOpen && (
        <PopoverPortal>
          <div
            ref={configRef}
            className="sp-qf-config-popover"
            role="dialog"
            aria-modal="false"
            aria-label={tr("shared.quotaForecast.configAria", "额度耗尽预测配置浮层")}
            data-quota-forecast-config=""
            data-dialog-stack-layer="true"
            tabIndex={-1}
          >
            <div className="sp-qf-config-head">
              <strong className="sp-qf-config-title">
                {tr("shared.quotaForecast.configTitle", "额度耗尽预测配置")}
              </strong>
              <span className="sp-qf-badge is-gold">{lookbackLabel(lookback)}</span>
            </div>

            <div className="sp-qf-config-section">
              <span className="sp-qf-config-label">
                {tr("shared.quotaForecast.lookbackLabel", "回看时长")}
              </span>
              <div
                className="sp-qf-seg-group"
                role="group"
                aria-label={tr("shared.quotaForecast.lookbackAria", "选择线性消耗回看平均时长")}
              >
                {QUOTA_FORECAST_LOOKBACKS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="sp-qf-seg-btn"
                    data-action="qf-lookback"
                    data-lookback-option={option}
                    aria-pressed={lookback === option}
                    onClick={() => void onUpdatePreferences({ quotaForecastLookback: option })}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>

            <div className="sp-qf-config-section">
              <span className="sp-qf-config-label">
                {tr("shared.quotaForecast.windowPolicyLabel", "显示周期")}
              </span>
              <div
                className="sp-qf-seg-group"
                role="group"
                aria-label={tr("shared.quotaForecast.windowPolicyAria", "选择顶栏优先展示周期")}
              >
                {QUOTA_FORECAST_WINDOW_POLICIES.map((policy) => (
                  <button
                    key={policy}
                    type="button"
                    className="sp-qf-seg-btn"
                    data-action="qf-window-policy"
                    data-policy-option={policy}
                    aria-pressed={windowPolicy === policy}
                    onClick={() => void onUpdatePreferences({ quotaForecastWindowPolicy: policy })}
                  >
                    {policyLabel(policy)}
                  </button>
                ))}
              </div>
            </div>

            <div className="sp-qf-config-section sp-qf-config-section--items">
              <div className="sp-qf-config-label-row">
                <span className="sp-qf-config-label">
                  {tr("shared.quotaForecast.itemsLabel", "监控项与轮播勾选")}
                </span>
                <button
                  type="button"
                  className={`sp-qf-pin-btn${!isPinned && enabledItems.length > 0 ? " is-pinned" : ""}`}
                  data-action="qf-auto-rotate"
                  disabled={enabledItems.length === 0 && !isPinned}
                  aria-pressed={!isPinned && enabledItems.length > 0}
                  onClick={() => handleSetPinned(null)}
                >
                  {isPinned
                    ? tr("shared.quotaForecast.pinnedResumeRotation", "已钉住 · 恢复轮播")
                    : enabledItems.length === 0
                      ? tr("shared.quotaForecast.noRotatingItems", "无轮播项")
                      : tr("shared.quotaForecast.autoRotate", "自动轮播（5s）")}
                </button>
              </div>
              <div className="sp-qf-config-items">
                {items.map((item) => {
                  const included = !disabledSet.has(item.id);
                  const pinnedThis = pinnedItem?.id === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`sp-qf-config-row${pinnedThis ? " is-pinned" : ""}`}
                      data-forecast-config-item={item.id}
                    >
                      <label className="sp-qf-config-check">
                        <input
                          type="checkbox"
                          data-action="qf-toggle-item"
                          data-item-id={item.id}
                          checked={included}
                          aria-label={tr("shared.quotaForecast.includeItemAria", "勾选「{name}」参与顶栏轮播", {
                            name: item.name,
                          })}
                          onChange={(event) => handleToggleItemIncluded(item.id, event.target.checked)}
                        />
                        <span className="sp-qf-config-row-text">
                          <span className="sp-qf-config-row-name">{item.name}</span>
                          <span className="sp-qf-config-row-sub">
                            {item.primaryWindow.levelText} · {item.primaryWindow.forecast.etaText}
                          </span>
                        </span>
                      </label>
                      <button
                        type="button"
                        className={`sp-qf-pin-btn${pinnedThis ? " is-pinned" : ""}`}
                        data-action="qf-pin-item"
                        data-item-id={item.id}
                        aria-pressed={pinnedThis}
                        aria-label={
                          pinnedThis
                            ? tr("shared.quotaForecast.unpinItemAria", "取消钉住「{name}」并恢复自动轮播", {
                                name: item.name,
                              })
                            : tr("shared.quotaForecast.pinItemAria", "将「{name}」钉在顶栏胶囊", {
                                name: item.name,
                              })
                        }
                        onClick={() => handleSetPinned(pinnedThis ? null : item.id)}
                      >
                        {pinnedThis
                          ? tr("shared.quotaForecast.unpinBtn", "取消钉住")
                          : tr("shared.quotaForecast.pinBtn", "钉住")}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="sp-qf-config-foot">
              <label className="sp-qf-switch-row">
                <span>{tr("shared.quotaForecast.showCapsuleLabel", "显示顶栏额度胶囊")}</span>
                <input
                  type="checkbox"
                  data-action="qf-toggle-capsule-visible"
                  checked={capsuleVisible}
                  onChange={(event) => {
                    const nextVisible = event.target.checked;
                    if (!nextVisible) setConfigOpen(false);
                    void onUpdatePreferences({ quotaForecastCapsuleVisible: nextVisible });
                  }}
                />
              </label>
              <p className="sp-qf-foot-hint">
                {tr("shared.quotaForecast.hideCapsuleHint", "隐藏后可随时在「用量」页顶部重新开启。")}
              </p>
            </div>
          </div>
        </PopoverPortal>
      )}
    </>
  );
}
