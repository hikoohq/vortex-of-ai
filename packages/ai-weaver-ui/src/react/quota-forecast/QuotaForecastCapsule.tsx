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
import { dialogStack, useOverlayFocusAndEscape } from "../dialog-stack.js";
import { PopoverPortal } from "../popover.js";
import type { QuotaForecastItem } from "./quota-forecast-model.js";

const DEFAULT_ROTATE_INTERVAL_MS = 5_000;
const HOVER_ENTER_DELAY_MS = 90;
const HOVER_LEAVE_DELAY_MS = 160;

export interface QuotaForecastCapsuleProps {
  items: readonly QuotaForecastItem[];
  lookback: QuotaForecastLookback;
  windowPolicy: QuotaForecastWindowPolicy;
  capsuleVisible?: boolean;
  pinnedItemId?: string;
  disabledItemIds?: readonly string[];
  rotateIntervalMs?: number;
  onUpdatePreferences: (patch: Partial<UiPreferences>) => void | Promise<unknown>;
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
  lookback = DEFAULT_QUOTA_FORECAST_LOOKBACK,
  windowPolicy = "auto",
  capsuleVisible = true,
  pinnedItemId,
  disabledItemIds = [],
  rotateIntervalMs = DEFAULT_ROTATE_INTERVAL_MS,
  onUpdatePreferences,
  className = "",
}: QuotaForecastCapsuleProps) {
  useUiLocale();
  const hoverCardId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const hoverCardRef = useRef<HTMLDivElement | null>(null);
  const configRef = useRef<HTMLDivElement | null>(null);
  const enterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [hovered, setHovered] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [rotationIndex, setRotationIndex] = useState(0);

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
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);

  useEffect(() => {
    if (!capsuleVisible || items.length === 0) {
      clearHoverTimers();
      setHovered(false);
      setHoverOpen(false);
      setConfigOpen(false);
    }
  }, [capsuleVisible, items.length, clearHoverTimers]);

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

  useEffect(() => {
    if (!configOpen) return;
    return dialogStack.registerOverlay();
  }, [configOpen]);

  useOverlayFocusAndEscape({
    open: configOpen,
    containerRef: configRef,
    autoFocus: true,
    onRequestClose: () => {
      setConfigOpen(false);
      buttonRef.current?.focus();
    },
  });

  useEffect(() => {
    if (!configOpen || typeof document === "undefined") return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (configRef.current?.contains(target)) return;
      if (buttonRef.current?.contains(target)) return;
      setConfigOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [configOpen]);

  useEffect(() => {
    if (!hoverOpen || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearHoverTimers();
        setHovered(false);
        setHoverOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [hoverOpen, clearHoverTimers]);

  useLayoutEffect(() => {
    if (!hoverOpen) return;
    const sync = () => placeAnchoredFixed(buttonRef.current, hoverCardRef.current, 460);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [hoverOpen, items.length, lookback]);

  useLayoutEffect(() => {
    if (!configOpen) return;
    const sync = () => placeAnchoredFixed(buttonRef.current, configRef.current, 380);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [configOpen, items.length, lookback, windowPolicy]);

  const handlePointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") return;
      setHovered(true);
      if (configOpen) return;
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

  const handleToggleConfig = useCallback(() => {
    clearHoverTimers();
    setHoverOpen(false);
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

  if (!capsuleVisible || items.length === 0) return null;

  const toneClass = activeItem ? `is-${activeItem.tone}` : "is-idle";
  const summaryLine = activeItem
    ? `${activeItem.capsuleName} · ${activeItem.primaryWindow.levelText} · ${activeItem.primaryWindow.forecast.etaText}`
    : tr("shared.quotaForecast.capsuleNoneChecked", "未勾选监控项");

  return (
    <>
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

            <div className="sp-qf-col-head" aria-hidden="true">
              <span>{tr("shared.quotaForecast.colPeriod", "周期水位")}</span>
              <span className="sp-qf-col-num">{tr("shared.quotaForecast.colRate", "线性速率")}</span>
              <span className="sp-qf-col-num">{tr("shared.quotaForecast.colEta", "预计用完")}</span>
              <span className="sp-qf-col-num">{tr("shared.quotaForecast.colReset", "重置时间")}</span>
            </div>

            <div className="sp-qf-hover-list">
              {items.map((item) => {
                const isCurrent = item.id === activeItem?.id;
                const isExcluded = disabledSet.has(item.id) && item.id !== pinnedItem?.id;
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
                      <span className="sp-qf-badge">{item.scopeLabel}</span>
                    </div>

                    {item.windows.map((win) => {
                      const etaToneClass =
                        win.forecast.etaText === "--"
                          ? "is-muted"
                          : win.tone === "error"
                            ? "is-error"
                            : win.tone === "warn"
                              ? "is-warn"
                              : "";
                      return (
                        <div key={win.key} className={`sp-qf-win-row is-${win.tone}`}>
                          <span className="sp-qf-win-level-cell">
                            <span className={`sp-qf-win-level is-${win.tone}`}>{win.levelText}</span>
                            {win.levelPercent !== null ? (
                              <span className="sp-qf-mini-bar" aria-hidden="true">
                                <span
                                  className="sp-qf-mini-fill"
                                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, win.levelPercent / 100))})` }}
                                />
                              </span>
                            ) : null}
                          </span>
                          <span className="sp-qf-win-rate">{win.forecast.rateText}</span>
                          <span className={`sp-qf-win-eta ${etaToneClass}`}>{win.forecast.etaText}</span>
                          <span className="sp-qf-win-reset">{win.resetText ?? "--"}</span>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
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

            <div className="sp-qf-config-section">
              <div className="sp-qf-config-label-row">
                <span className="sp-qf-config-label">
                  {tr("shared.quotaForecast.itemsLabel", "监控项与轮播勾选")}
                </span>
                <button
                  type="button"
                  className={`sp-qf-pin-btn${!isPinned ? " is-pinned" : ""}`}
                  data-action="qf-auto-rotate"
                  aria-pressed={!isPinned}
                  onClick={() => handleSetPinned(null)}
                >
                  {tr("shared.quotaForecast.autoRotate", "自动轮播（5s）")}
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
