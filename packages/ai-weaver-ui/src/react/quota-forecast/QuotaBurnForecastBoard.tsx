import {
  DEFAULT_QUOTA_FORECAST_LOOKBACK,
  QUOTA_FORECAST_LOOKBACKS,
  type QuotaForecastLookback,
  type QuotaScopeKind,
  type UiPreferences,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { SubscriptionExpiryControl } from "../quota-components/SubscriptionExpiryControl.js";
import type { SubscriptionExpirySubject } from "../quota-subscription-model.js";
import { ForecastWindowColumnHead, ForecastWindowRows } from "./ForecastWindowTable.js";
import type { QuotaForecastItem } from "./quota-forecast-model.js";

export interface QuotaBurnForecastBoardProps {
  items: readonly QuotaForecastItem[];
  /** Active subjects with a valid subscription expiry but no quota readings yet. */
  subscriptionOnlyItems?: readonly SubscriptionExpirySubject[];
  lookback: QuotaForecastLookback;
  capsuleVisible?: boolean;
  pinnedItemId?: string;
  onUpdatePreferences: (patch: Partial<UiPreferences>) => void | Promise<unknown>;
  onSubscriptionUpdated?: (scope: QuotaScopeKind, scopeId: string, snapshot: UnifiedQuotaSnapshot | null) => void;
  className?: string;
}

/**
 * Shared global quota burn forecast board mounted at the top of the Usage overview page.
 * Shares persistent `UiPreferences` (7-tier lookback & top-bar capsule visibility) with `QuotaForecastCapsule`.
 */
export function QuotaBurnForecastBoard({
  items,
  subscriptionOnlyItems = [],
  lookback = DEFAULT_QUOTA_FORECAST_LOOKBACK,
  capsuleVisible = true,
  pinnedItemId,
  onUpdatePreferences,
  onSubscriptionUpdated,
  className = "",
}: QuotaBurnForecastBoardProps) {
  useUiLocale();
  const totalCount = items.length + subscriptionOnlyItems.length;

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
            {totalCount > 0 ? (
              <span className="sp-qf-badge">
                {tr("shared.quotaForecast.itemsCount", "共 {count} 项监控", { count: totalCount })}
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
            <span className="sp-qf-toggle-state">
              {capsuleVisible
                ? tr("shared.quotaForecast.capsuleStateShown", "已显示")
                : tr("shared.quotaForecast.capsuleStateHidden", "已隐藏")}
            </span>
          </button>
        </div>
      </div>

      {totalCount === 0 ? (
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
                    {capsuleVisible ? (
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
                    ) : null}
                  </div>
                </div>

                <div className="sp-qf-card-sub-row">
                  <SubscriptionExpiryControl
                    scope={item.scope}
                    scopeId={item.scopeId}
                    subjectName={item.name}
                    subscriptionExpiresAt={item.subscriptionExpiresAt}
                    subscriptionOverride={item.subscriptionOverride}
                    variant="compact"
                    showShortDate
                    onSaved={(snap) => onSubscriptionUpdated?.(item.scope, item.scopeId, snap)}
                  />
                </div>

                <div className="sp-qf-card-table">
                  <ForecastWindowColumnHead className="sp-qf-card-col-head" />
                  <ForecastWindowRows windows={item.windows} includeDataAttr />
                </div>
              </article>
            );
          })}

          {subscriptionOnlyItems.map((sub) => {
            const cardTone =
              sub.expiry.status === "expired"
                ? "error"
                : sub.expiry.status === "expiring"
                  ? "warn"
                  : "ok";
            return (
              <article
                key={sub.id}
                className={`sp-qf-card is-${cardTone}`}
                data-forecast-subscription-card={sub.id}
              >
                <div className="sp-qf-card-head">
                  <div className="sp-qf-card-title-wrap">
                    <span className={`sp-qf-dot is-${cardTone}`} aria-hidden="true" />
                    <span className="sp-qf-card-name" title={sub.name}>
                      {sub.name}
                    </span>
                  </div>
                  <div className="sp-qf-card-tags">
                    {sub.planLabel ? <span className="sp-qf-badge is-gold">{sub.planLabel}</span> : null}
                    <span className="sp-qf-badge">{sub.scopeLabel}</span>
                  </div>
                </div>

                <div className="sp-qf-card-sub-row">
                  <SubscriptionExpiryControl
                    scope={sub.scope}
                    scopeId={sub.scopeId}
                    subjectName={sub.name}
                    subscriptionExpiresAt={sub.subscriptionExpiresAt}
                    subscriptionOverride={sub.subscriptionOverride}
                    variant="compact"
                    showShortDate
                    onSaved={(snap) => onSubscriptionUpdated?.(sub.scope, sub.scopeId, snap)}
                  />
                </div>

                <p className="sp-qf-card-unobserved">
                  {tr("shared.quotaSub.unobservedHint", "暂无额度采样，已跟踪订阅到期。")}
                </p>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
