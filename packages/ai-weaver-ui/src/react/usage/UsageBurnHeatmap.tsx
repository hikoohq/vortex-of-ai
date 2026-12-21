import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import type { UnifiedUsageHeatmapCell } from "./types.js";
import { fmtCompactTokens, fmtCount } from "./usage-format.js";
import { getWeekdayLabels } from "./usage-options.js";

export function UsageBurnHeatmap({ cells }: { cells: readonly UnifiedUsageHeatmapCell[] }) {
  const locale = useUiLocale();
  const [hoverCell, setHoverCell] = useState<UnifiedUsageHeatmapCell | null>(null);
  const [activeCoord, setActiveCoord] = useState<{ weekday: number; hour: number } | null>(null);
  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const weekdays = useMemo(() => getWeekdayLabels(), [locale]);

  const { map, maxTokens, peak, hasActivity } = useMemo(() => {
    const m = new Map<string, UnifiedUsageHeatmapCell>();
    let maxT = 0;
    let best: UnifiedUsageHeatmapCell | null = null;
    for (const c of cells) {
      const tokens = typeof c.tokens === "number" && Number.isFinite(c.tokens) && c.tokens > 0 ? c.tokens : 0;
      const requests = typeof c.requests === "number" && Number.isFinite(c.requests) && c.requests > 0 ? c.requests : 0;
      const normalized = tokens === c.tokens && requests === c.requests ? c : { ...c, tokens, requests };
      m.set(`${c.weekday}:${c.hour}`, normalized);
      if (
        tokens > maxT ||
        (tokens === maxT && requests > (best?.requests ?? 0)) ||
        (!best && requests > 0)
      ) {
        maxT = tokens;
        best = normalized;
      }
    }
    return { map: m, maxTokens: maxT, peak: best, hasActivity: Boolean(best && (best.tokens > 0 || best.requests > 0)) };
  }, [cells]);

  const focusWeekday = activeCoord?.weekday ?? peak?.weekday ?? 0;
  const focusHour = activeCoord?.hour ?? peak?.hour ?? 0;

  const handleCellKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, weekday: number, hour: number) => {
      let nextW = weekday;
      let nextH = hour;
      switch (event.key) {
        case "ArrowLeft":
          nextH = (hour + 23) % 24;
          break;
        case "ArrowRight":
          nextH = (hour + 1) % 24;
          break;
        case "ArrowUp":
          nextW = (weekday + 6) % 7;
          break;
        case "ArrowDown":
          nextW = (weekday + 1) % 7;
          break;
        case "Home":
          nextH = 0;
          break;
        case "End":
          nextH = 23;
          break;
        default:
          return;
      }
      event.preventDefault();
      setActiveCoord({ weekday: nextW, hour: nextH });
      const nextCell = map.get(`${nextW}:${nextH}`) ?? { weekday: nextW, hour: nextH, tokens: 0, requests: 0 };
      setHoverCell(nextCell);
      cellRefs.current.get(`${nextW}:${nextH}`)?.focus();
    },
    [map],
  );

  const readout = hoverCell
    ? tr("shared.usage.charts.heatReadout", "{day} {hour}:00 · {tokens} Token · {reqs} 次", {
        day: weekdays[hoverCell.weekday] ?? "",
        hour: String(hoverCell.hour).padStart(2, "0"),
        tokens: fmtCompactTokens(hoverCell.tokens),
        reqs: fmtCount(hoverCell.requests),
      })
    : peak && peak.requests > 0
      ? tr("shared.usage.charts.heatPeak", "峰值 {day} {hour}:00 · {tokens} Token", {
          day: weekdays[peak.weekday] ?? "",
          hour: String(peak.hour).padStart(2, "0"),
          tokens: fmtCompactTokens(peak.tokens),
        })
      : tr("shared.usage.charts.heatEmpty", "暂无活跃时段记录");

  return (
    <div className="sp-usage-card" data-testid="usage-burn-heatmap" data-empty={hasActivity ? undefined : "true"}>
      <div className="sp-usage-card-head">
        <span className="sp-field-label">{tr("shared.usage.charts.heatmapTitle", "活跃时段热力图 (7×24)")}</span>
        <span className="sp-meta sp-mono">{readout}</span>
      </div>

      <div className="sp-usage-heatmap-scroll">
        <div
          className="sp-usage-heatmap-wrap"
          role="grid"
          aria-label={tr("shared.usage.charts.heatmapTitle", "活跃时段热力图 (7×24)")}
          onMouseLeave={() => setHoverCell(null)}
        >
          <div className="sp-usage-heatmap-hours" role="row">
            <span />
            {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => (
              <span key={h} className="sp-meta sp-mono" style={{ gridColumn: `${h + 2} / span 3` }}>
                {String(h).padStart(2, "0")}
              </span>
            ))}
          </div>
          {weekdays.map((dayLabel, w) => (
            <div className="sp-usage-heatmap-row" role="row" key={w}>
              <span className="sp-usage-heatmap-day sp-meta" role="rowheader">{dayLabel}</span>
              {Array.from({ length: 24 }, (_, h) => {
                const key = `${w}:${h}`;
                const cell = map.get(key) ?? { weekday: w, hour: h, tokens: 0, requests: 0 };
                const intensity =
                  maxTokens > 0 && cell.tokens > 0
                    ? Math.min(1, 0.16 + Math.pow(cell.tokens / maxTokens, 0.65) * 0.84)
                    : cell.requests > 0
                      ? 0.16
                      : 0;
                const isTabStop = hasActivity && w === focusWeekday && h === focusHour;
                return (
                  <button
                    key={h}
                    ref={(el) => {
                      if (el) cellRefs.current.set(key, el);
                      else cellRefs.current.delete(key);
                    }}
                    type="button"
                    role="gridcell"
                    tabIndex={isTabStop ? 0 : -1}
                    aria-disabled={hasActivity ? undefined : true}
                    className={`sp-usage-heat-cell${intensity > 0 ? " is-active" : ""}`}
                    style={intensity > 0 ? { opacity: intensity } : undefined}
                    aria-label={tr("shared.usage.charts.heatCellAria", "{day} {hour} 点，{tokens} Token，{reqs} 次请求", {
                      day: dayLabel,
                      hour: h,
                      tokens: fmtCompactTokens(cell.tokens),
                      reqs: cell.requests,
                    })}
                    onMouseEnter={() => setHoverCell(cell)}
                    onFocus={() => {
                      if (!hasActivity) return;
                      setActiveCoord({ weekday: w, hour: h });
                      setHoverCell(cell);
                    }}
                    onClick={() => {
                      if (hasActivity) setActiveCoord({ weekday: w, hour: h });
                      setHoverCell(cell);
                    }}
                    onKeyDown={hasActivity ? (event) => handleCellKeyDown(event, w, h) : undefined}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
