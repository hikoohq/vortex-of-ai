import {
  DEFAULT_QUOTA_FORECAST_LOOKBACK,
  QUOTA_FORECAST_LOOKBACKS,
  type QuotaForecastLookback,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import type { QuotaForecastItem } from "./quota-forecast-model.js";

export interface QuotaBurnForecastBoardProps {
  items: readonly QuotaForecastItem[];
  lookback: QuotaForecastLookback;
  capsuleVisible?: boolean;
  pinnedItemId?: string;
  onUpdatePreferences: (patch: Partial<UiPreferences>) => void | Promise<unknown>;
  className?: string;
}

/**
 * Shared global quota burn forecast board mounted at the top of the Usage overview page.
 * Shares persistent `UiPreferences` (7-tier lookback & top-bar capsule visibility) with `QuotaForecastCapsule`.
 */
export function QuotaBurnForecastBoard({
  items,
  lookback = DEFAULT_QUOTA_FORECAST_LOOKBACK,
  capsuleVisible = true,
  pinnedItemId,
  onUpdatePreferences,
  className = "",
}: QuotaBurnForecastBoardProps) {
  useUiLocale();

  return (
    <section
      className={`sp-qf-board${className ? ` ${className}` : ""}`}
      data-quota-forecast-board=""
      data-lookback={lookback}
      aria-label={tr("shared.quotaForecast.boardTitle", "全局额度消耗与耗尽预测")}
    >
      <div className="sp-qf-board-head">
        <div className="sp-qf-board-copy">
          <div className="sp-qf-board-title-row">
            <h2 className="sp-qf-board-title">
              {tr("shared.quotaForecast.boardTitle", "全局额度消耗与耗尽预测")}
            </h2>
            {items.length > 0 ? (
              <span className="sp-qf-badge">
                {tr("shared.quotaForecast.itemsCount", "共 {count} 项监控", { count: items.length })}
              </span>
            ) : null}
          </div>
          <p className="sp-qf-board-subtitle">
            {tr(
              "shared.quotaForecast.boardSubtitle",
              "按所选回看时长线性平均速率推算预计用完耗时，切换偏好即刻全站同步。",
            )}
          </p>
        </div>

        <div className="sp-qf-board-controls">
          <div className="sp-qf-lookback-bar">
            <span className="sp-qf-lookback-caption">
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
                  data-action="qf-board-lookback"
                  data-lookback-option={option}
                  aria-pressed={lookback === option}
                  onClick={() => void onUpdatePreferences({ quotaForecastLookback: option })}
                >
                  {option}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={capsuleVisible}
            className="sp-qf-capsule-toggle"
            data-action="qf-board-capsule-visible"
            onClick={() => void onUpdatePreferences({ quotaForecastCapsuleVisible: !capsuleVisible })}
          >
            <span className="sp-qf-toggle-dot" aria-hidden="true" />
            <span>{tr("shared.quotaForecast.showCapsuleShort", "顶栏胶囊")}</span>
          </button>
        </div>
      </div>

      {items.length === 0 ? (
        <p className="sp-qf-board-empty" data-quota-forecast-empty="">
          {tr(
            "shared.quotaForecast.emptyBoard",
            "暂未采集到可用额度快照；发起对话或刷新额度后将自动按所选回看时长展示线性消耗速率与预计用完耗时。",
          )}
        </p>
      ) : (
        <div className="sp-qf-board-grid">
          {items.map((item) => {
            const isPinned = Boolean(pinnedItemId && pinnedItemId === item.id);
            return (
              <article
                key={item.id}
                className={`sp-qf-card is-${item.tone}`}
                data-forecast-card={item.id}
              >
                <div className="sp-qf-card-head">
                  <div className="sp-qf-card-title-wrap">
                    <span className={`sp-qf-dot is-${item.tone}`} aria-hidden="true" />
                    <span className="sp-qf-card-name" title={item.name}>
                      {item.name}
                    </span>
                  </div>
                  <div className="sp-qf-card-tags">
                    {item.planLabel ? <span className="sp-qf-badge is-gold">{item.planLabel}</span> : null}
                    <span className="sp-qf-badge">{item.scopeLabel}</span>
                    <button
                      type="button"
                      className={`sp-qf-pin-btn${isPinned ? " is-pinned" : ""}`}
                      data-action="qf-board-pin"
                      data-item-id={item.id}
                      aria-pressed={isPinned}
                      aria-label={
                        isPinned
                          ? tr("shared.quotaForecast.unpinItemAria", "取消钉住「{name}」并恢复自动轮播", {
                              name: item.name,
                            })
                          : tr("shared.quotaForecast.pinItemAria", "将「{name}」钉在顶栏胶囊", {
                              name: item.name,
                            })
                      }
                      onClick={() =>
                        void onUpdatePreferences({ quotaForecastPinnedItemId: isPinned ? "" : item.id })
                      }
                    >
                      {isPinned
                        ? tr("shared.quotaForecast.unpinBtn", "取消钉住")
                        : tr("shared.quotaForecast.pinBtn", "钉住")}
                    </button>
                  </div>
                </div>

                <div className="sp-qf-card-table">
                  <div className="sp-qf-col-head sp-qf-card-col-head">
                    <span>{tr("shared.quotaForecast.colPeriod", "周期水位")}</span>
                    <span className="sp-qf-col-num">{tr("shared.quotaForecast.colRate", "线性速率")}</span>
                    <span className="sp-qf-col-num">{tr("shared.quotaForecast.colEta", "预计用完")}</span>
                    <span className="sp-qf-col-num">{tr("shared.quotaForecast.colReset", "重置时间")}</span>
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
                      <div
                        key={win.key}
                        className={`sp-qf-win-row is-${win.tone}`}
                        data-forecast-window={win.key}
                      >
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
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
