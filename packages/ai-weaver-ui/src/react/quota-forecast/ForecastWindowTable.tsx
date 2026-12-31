import { tr } from "../../i18n.js";
import type { QuotaForecastWindowRow } from "./quota-forecast-model.js";

export function ForecastWindowColumnHead({ className = "" }: { className?: string }) {
  return (
    <div className={`sp-qf-col-head${className ? ` ${className}` : ""}`}>
      <span>{tr("shared.quotaForecast.colPeriod", "周期水位")}</span>
      <span className="sp-qf-col-num">{tr("shared.quotaForecast.colRate", "线性速率")}</span>
      <span className="sp-qf-col-num">{tr("shared.quotaForecast.colEta", "预计用完")}</span>
      <span className="sp-qf-col-num">{tr("shared.quotaForecast.colReset", "重置时间")}</span>
    </div>
  );
}

export function ForecastWindowRows({
  windows,
  includeDataAttr = false,
}: {
  windows: readonly QuotaForecastWindowRow[];
  includeDataAttr?: boolean;
}) {
  return (
    <>
      {windows.map((win) => {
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
            {...(includeDataAttr ? { "data-forecast-window": win.key } : {})}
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
    </>
  );
}
