import { useMemo, useState } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { PaperSegmented } from "../sliding-indicator.js";
import type {
  UnifiedUsageSeriesPoint,
  UnifiedUsageTotals,
  UsageChartView,
  UsagePerspective,
} from "./types.js";
import {
  fmtCompactTokens,
  fmtCount,
  fmtMs,
  fmtPercent,
  fmtTps,
  fmtUsd,
} from "./usage-format.js";
import { getUsageChartViews } from "./usage-options.js";

export { UsageBurnHeatmap } from "./UsageBurnHeatmap.js";

const SEGMENTS: ReadonlyArray<{
  key: "freshInputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "visibleOutputTokens" | "reasoningTokens";
  labelKey: string;
  fallback: string;
  cls: string;
}> = [
  { key: "freshInputTokens", labelKey: "shared.usage.charts.seg.fresh", fallback: "新输入", cls: "is-fresh" },
  { key: "cacheReadTokens", labelKey: "shared.usage.charts.seg.cacheRead", fallback: "缓存读", cls: "is-cache-read" },
  { key: "cacheWriteTokens", labelKey: "shared.usage.charts.seg.cacheWrite", fallback: "缓存写", cls: "is-cache-write" },
  { key: "visibleOutputTokens", labelKey: "shared.usage.charts.seg.output", fallback: "可见输出", cls: "is-output" },
  { key: "reasoningTokens", labelKey: "shared.usage.charts.seg.reasoning", fallback: "推理思考", cls: "is-reasoning" },
];

export function TokenMiniStrip({ totals }: { totals: UnifiedUsageTotals }) {
  const values = [
    totals.freshInputTokens ?? 0,
    totals.cacheReadTokens ?? 0,
    totals.cacheWriteTokens ?? 0,
    totals.visibleOutputTokens ?? 0,
    totals.reasoningTokens ?? 0,
  ];
  const sum = values.reduce((a, b) => a + b, 0);
  if (sum <= 0) return null;
  return (
    <div className="sp-usage-mini-strip" aria-hidden="true">
      {SEGMENTS.map((seg, i) => {
        const pct = (values[i] / sum) * 100;
        if (pct <= 0) return null;
        return <span key={seg.key} className={`sp-usage-seg ${seg.cls}`} style={{ width: `${pct}%` }} />;
      })}
    </div>
  );
}

export function TokenStructureBar({ totals }: { totals: UnifiedUsageTotals }) {
  useUiLocale();
  const rows = SEGMENTS.map((seg) => ({
    ...seg,
    label: tr(seg.labelKey, seg.fallback),
    value: totals[seg.key] ?? 0,
  }));
  const sum = rows.reduce((acc, r) => acc + r.value, 0);

  return (
    <div className="sp-usage-card" data-testid="usage-structure-bar">
      <div className="sp-usage-card-head">
        <span className="sp-field-label">{tr("shared.usage.charts.structTitle", "Token 构成拆解")}</span>
        <span className="sp-meta sp-mono">
          {sum > 0
            ? tr("shared.usage.charts.structTotal", "合计 {tokens}", { tokens: fmtCompactTokens(sum) })
            : tr("shared.usage.charts.structEmpty", "暂无数据")}
        </span>
      </div>

      <div
        className="sp-usage-struct-track"
        role="img"
        aria-label={tr("shared.usage.charts.structAria", "Token 构成比例条")}
      >
        {sum > 0 ? (
          rows.map((r) => {
            const pct = (r.value / sum) * 100;
            if (pct <= 0) return null;
            return (
              <div
                key={r.key}
                className={`sp-usage-seg ${r.cls}`}
                style={{ width: `${pct}%` }}
                title={`${r.label}: ${fmtCount(r.value)} (${pct.toFixed(1)}%)`}
              />
            );
          })
        ) : (
          <div className="sp-usage-struct-empty" />
        )}
      </div>

      <div className="sp-usage-legend">
        {rows.map((r) => {
          const share = sum > 0 ? `${((r.value / sum) * 100).toFixed(1)}%` : "0%";
          return (
            <div className="sp-usage-legend-item" key={r.key}>
              <span className={`sp-usage-dot ${r.cls}`} aria-hidden="true" />
              <span className="sp-usage-legend-name">{r.label}</span>
              <span className="sp-usage-legend-val sp-mono">{fmtCompactTokens(r.value)}</span>
              <span className="sp-meta sp-mono">{share}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface UsageTrendChartProps {
  series: readonly UnifiedUsageSeriesPoint[];
  totals?: Pick<UnifiedUsageTotals, "requests" | "unpricedRequests" | "estimatedCostUsd"> | null;
  view: UsageChartView;
  onViewChange?: (next: UsageChartView) => void;
  perspective?: UsagePerspective;
  allowedViews?: readonly UsageChartView[];
  compact?: boolean;
  title?: string;
}

function finiteNonNeg(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function effectivePointTotal(p: UnifiedUsageSeriesPoint): number {
  const segSum = SEGMENTS.reduce((acc, seg) => acc + finiteNonNeg(p[seg.key]), 0);
  return Math.max(finiteNonNeg(p.totalTokens), segSum);
}

export function UsageTrendChart({
  series,
  totals,
  view,
  onViewChange,
  perspective,
  allowedViews,
  compact = false,
  title,
}: UsageTrendChartProps) {
  const locale = useUiLocale();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const activeIdx = hoverIdx !== null && hoverIdx < series.length ? hoverIdx : null;
  const activePoint = activeIdx !== null ? series[activeIdx] : null;
  const effectiveTitle = title ?? tr("shared.usage.charts.trendTitle", "用量趋势");

  const chartViews = useMemo(() => {
    const base = getUsageChartViews(perspective);
    if (!allowedViews) return base;
    const set = new Set<UsageChartView>(allowedViews);
    return base.filter((opt) => set.has(opt.value));
  }, [allowedViews, locale, perspective]);

  const effectiveView: UsageChartView =
    chartViews.some((opt) => opt.value === view) ? view : (chartViews[0]?.value ?? "tokens");

  const W = 720;
  const H = compact ? 156 : 210;
  const padL = 50;
  const padR = effectiveView === "perf" ? 56 : 14;
  const padT = 14;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const hasSeriesData = useMemo(() => {
    if (series.length === 0) return false;
    if (effectiveView === "tokens") return series.some((p) => effectivePointTotal(p) > 0);
    if (effectiveView === "cost") return series.some((p) => finiteNonNeg(p.estimatedCostUsd) > 0);
    if (effectiveView === "requests") return series.some((p) => finiteNonNeg(p.requests) > 0);
    if (effectiveView === "cache") return series.some((p) => p.cacheHitRate !== null && Number.isFinite(p.cacheHitRate));
    return series.some(
      (p) => (p.ttftP50Ms !== null && Number.isFinite(p.ttftP50Ms)) || (p.avgTps !== null && Number.isFinite(p.avgTps)),
    );
  }, [effectiveView, series]);

  const hasUnpricedRequestsOnly =
    effectiveView === "cost" &&
    !hasSeriesData &&
    Boolean(
      totals &&
        finiteNonNeg(totals.requests) > 0 &&
        finiteNonNeg(totals.unpricedRequests) === finiteNonNeg(totals.requests) &&
        finiteNonNeg(totals.estimatedCostUsd) === 0,
    );

  const scale = useMemo(() => {
    if (!hasSeriesData) return { maxY: 1, maxY2: 1 };
    if (effectiveView === "tokens") return { maxY: Math.max(1, ...series.map(effectivePointTotal)), maxY2: 1 };
    if (effectiveView === "cost") {
      return { maxY: Math.max(0.0001, ...series.map((p) => finiteNonNeg(p.estimatedCostUsd))), maxY2: 1 };
    }
    if (effectiveView === "cache") return { maxY: 1, maxY2: 1 };
    if (effectiveView === "requests") return { maxY: Math.max(1, ...series.map((p) => finiteNonNeg(p.requests))), maxY2: 1 };
    return {
      maxY: Math.max(100, ...series.map((p) => finiteNonNeg(p.ttftP50Ms))),
      maxY2: Math.max(10, ...series.map((p) => finiteNonNeg(p.avgTps))),
    };
  }, [effectiveView, hasSeriesData, series]);

  const yFracs = useMemo(() => {
    const integerAxis = effectiveView === "tokens" || effectiveView === "requests";
    if (integerAxis && scale.maxY <= 1) return [0, 1];
    return [0, 0.5, 1];
  }, [effectiveView, scale.maxY]);

  const stepW = series.length > 0 ? innerW / series.length : innerW;
  const barW = Math.max(4, Math.min(28, stepW * 0.64));
  const yOf = (v: number, max = scale.maxY) => padT + innerH - Math.min(1, Math.max(0, v / max)) * innerH;
  const xCenter = (i: number) => padL + stepW * (i + 0.5);
  const labelStep = series.length > 14 ? Math.ceil(series.length / 7) : series.length > 8 ? 2 : 1;

  const fmtTpsAxis = (val: number) =>
    val >= 1_000_000 ? `${(val / 1_000_000).toFixed(1)}M/s` : val >= 1_000 ? `${(val / 1_000).toFixed(1)}K/s` : `${Math.round(val)}/s`;
  const yTickLabel = (val: number) => {
    if (effectiveView === "tokens") return fmtCompactTokens(Math.round(val));
    if (effectiveView === "cost") return fmtUsd(val);
    if (effectiveView === "cache") return `${Math.round(val * 100)}%`;
    if (effectiveView === "perf") return fmtMs(val);
    return fmtCount(Math.round(val));
  };

  const buildPolyline = (getter: (p: UnifiedUsageSeriesPoint) => number | null, maxVal: number) => {
    const pts: string[] = [];
    series.forEach((p, i) => {
      const v = getter(p);
      if (v !== null && Number.isFinite(v)) pts.push(`${xCenter(i).toFixed(1)},${yOf(v, maxVal).toFixed(1)}`);
    });
    return pts.join(" ");
  };

  const tooltipSummary = activePoint
    ? effectiveView === "tokens"
      ? tr("shared.usage.charts.tipTokens", "{label} · 总计 {total}（新入 {fresh} / 缓读 {cr} / 缓写 {cw} / 输出 {out} / 推理 {rsn}）", {
          label: activePoint.label,
          total: fmtCompactTokens(effectivePointTotal(activePoint)),
          fresh: fmtCompactTokens(activePoint.freshInputTokens),
          cr: fmtCompactTokens(activePoint.cacheReadTokens),
          cw: fmtCompactTokens(activePoint.cacheWriteTokens),
          out: fmtCompactTokens(activePoint.visibleOutputTokens),
          rsn: fmtCompactTokens(activePoint.reasoningTokens),
        })
      : effectiveView === "cost"
        ? tr("shared.usage.charts.tipCost", "{label} · 估算 {cost} · {reqs} 次请求", {
            label: activePoint.label,
            cost: fmtUsd(activePoint.estimatedCostUsd),
            reqs: fmtCount(activePoint.requests),
          })
        : effectiveView === "cache"
          ? tr("shared.usage.charts.tipCache", "{label} · 命中率 {rate} · 缓存读 {cr}", {
              label: activePoint.label,
              rate: fmtPercent(activePoint.cacheHitRate),
              cr: fmtCompactTokens(activePoint.cacheReadTokens),
            })
          : effectiveView === "requests"
            ? tr("shared.usage.charts.tipReqs", "{label} · 请求 {reqs} 次 · 错误 {errs} 次", {
                label: activePoint.label,
                reqs: fmtCount(activePoint.requests),
                errs: fmtCount(activePoint.errors),
              })
            : tr("shared.usage.charts.tipPerf", "{label} · P50 TTFT {ttft} · 吞吐 {tps}", {
                label: activePoint.label,
                ttft: fmtMs(activePoint.ttftP50Ms),
                tps: fmtTps(activePoint.avgTps),
              })
    : hasSeriesData
      ? tr("shared.usage.charts.hoverHint", "悬停或点击图表柱点查看分项明细")
      : null;

  return (
    <div className="sp-usage-card" data-testid="usage-trend-chart">
      <div className="sp-usage-card-head">
        <span className="sp-field-label">{effectiveTitle}</span>
        {onViewChange && chartViews.length > 1 && (
          <PaperSegmented
            role="group"
            size="small"
            overflow="wrap"
            ariaLabel={tr("shared.usage.charts.trendViewAria", "趋势图视角")}
            options={chartViews}
            value={effectiveView}
            onChange={onViewChange}
          />
        )}
      </div>

      {!hasSeriesData ? (
        <div className="sp-usage-chart-empty" data-empty="true" role="status">
          <strong className="sp-usage-chart-empty-title">
            {hasUnpricedRequestsOnly
              ? tr("shared.usage.charts.emptyCostUnpriced", "当前区间请求均未匹配参考单价，暂无费用趋势")
              : tr("shared.usage.charts.emptyTrend", "当前筛选区间暂无趋势数据")}
          </strong>
          {!hasUnpricedRequestsOnly && (
            <p className="sp-usage-chart-empty-hint">
              {tr(
                "shared.usage.charts.emptyTrendGuide",
                "发起对话或放大上方时间范围后，这里会自动绘制用量趋势。",
              )}
            </p>
          )}
        </div>
      ) : (
        <>
          {tooltipSummary && (
            <div className="sp-usage-tooltip-strip sp-mono" aria-live="polite">
              {tooltipSummary}
            </div>
          )}

          <div className="sp-usage-svg-wrap">
            <svg
              className="sp-usage-svg"
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={tr("shared.usage.charts.trendAria", "{title} 图表", { title: effectiveTitle })}
              onMouseLeave={() => setHoverIdx(null)}
            >
              {yFracs.map((frac) => {
            const y = padT + innerH * (1 - frac);
            return (
              <g key={frac}>
                <line className="sp-usage-grid-line" x1={padL} x2={W - padR} y1={y} y2={y} />
                <text className="sp-usage-axis-text" x={padL - 6} y={y + 3} textAnchor="end">
                  {yTickLabel(scale.maxY * frac)}
                </text>
                {effectiveView === "perf" && (
                  <text className="sp-usage-axis-text" x={W - padR + 6} y={y + 3} textAnchor="start">
                    {fmtTpsAxis(scale.maxY2 * frac)}
                  </text>
                )}
              </g>
            );
          })}

          {series.map((p, i) => {
            const cx = xCenter(i);
            const x = cx - barW / 2;
            const isHover = activeIdx === i;
            if (effectiveView === "tokens") {
              const baselineY = padT + innerH;
              let cursor = baselineY;
              return (
                <g key={p.key} className={isHover ? "is-hover" : undefined}>
                  {SEGMENTS.map((seg) => {
                    const val = finiteNonNeg(p[seg.key]);
                    if (val <= 0) return null;
                    const rawH = Math.max(1, (val / scale.maxY) * innerH);
                    const nextTop = Math.max(padT, cursor - rawH);
                    const rectH = Math.max(0, Math.min(baselineY, cursor) - nextTop);
                    cursor = nextTop;
                    if (rectH <= 0) return null;
                    return (
                      <rect
                        key={seg.key}
                        className={`sp-usage-bar ${seg.cls}`}
                        x={x}
                        y={nextTop}
                        width={barW}
                        height={rectH}
                        rx={1}
                      />
                    );
                  })}
                </g>
              );
            }
            if (effectiveView === "cost") {
              const costVal = p.estimatedCostUsd ?? 0;
              const h = costVal > 0 ? Math.max(2, (costVal / scale.maxY) * innerH) : 0;
              return (
                <rect
                  key={p.key}
                  className={`sp-usage-bar is-cost${isHover ? " is-hover" : ""}`}
                  x={x}
                  y={padT + innerH - h}
                  width={barW}
                  height={h}
                  rx={2}
                />
              );
            }
            if (effectiveView === "requests") {
              const okCount = Math.max(0, p.requests - p.errors);
              const okH = okCount > 0 ? Math.max(1.5, (okCount / scale.maxY) * innerH) : 0;
              const errH = p.errors > 0 ? Math.max(2, (p.errors / scale.maxY) * innerH) : 0;
              return (
                <g key={p.key} className={isHover ? "is-hover" : undefined}>
                  {okH > 0 && (
                    <rect className="sp-usage-bar is-fresh" x={x} y={padT + innerH - okH} width={barW} height={okH} rx={1} />
                  )}
                  {errH > 0 && (
                    <rect
                      className="sp-usage-bar is-error"
                      x={x}
                      y={Math.max(padT, padT + innerH - okH - errH)}
                      width={barW}
                      height={errH}
                      rx={1}
                    />
                  )}
                </g>
              );
            }
            return null;
          })}

          {effectiveView === "cache" && (
            <>
              <polyline className="sp-usage-line is-cache-read" points={buildPolyline((p) => p.cacheHitRate, 1)} />
              {series.map((p, i) =>
                p.cacheHitRate !== null ? (
                  <circle key={p.key} className="sp-usage-point is-cache-read" cx={xCenter(i)} cy={yOf(p.cacheHitRate, 1)} r={activeIdx === i ? 4.5 : 3} />
                ) : null,
              )}
            </>
          )}

          {effectiveView === "perf" && (
            <>
              <polyline className="sp-usage-line is-cost" points={buildPolyline((p) => p.ttftP50Ms, scale.maxY)} />
              <polyline className="sp-usage-line is-output" points={buildPolyline((p) => p.avgTps, scale.maxY2)} />
              {series.map((p, i) => (
                <g key={p.key}>
                  {p.ttftP50Ms !== null && (
                    <circle className="sp-usage-point is-cost" cx={xCenter(i)} cy={yOf(p.ttftP50Ms, scale.maxY)} r={activeIdx === i ? 4.5 : 2.8} />
                  )}
                  {p.avgTps !== null && (
                    <circle className="sp-usage-point is-output" cx={xCenter(i)} cy={yOf(p.avgTps, scale.maxY2)} r={activeIdx === i ? 4.5 : 2.8} />
                  )}
                </g>
              ))}
            </>
          )}

          {series.map((p, i) => (
            <g key={`hit-${p.key}`}>
              {activeIdx === i && (
                <line className="sp-usage-hover-rule" x1={xCenter(i)} x2={xCenter(i)} y1={padT} y2={padT + innerH} />
              )}
              {(i % labelStep === 0 || i === series.length - 1) && (
                <text className="sp-usage-axis-text" x={xCenter(i)} y={H - 7} textAnchor="middle">
                  {p.label}
                </text>
              )}
              <rect
                className="sp-usage-hit"
                x={padL + i * stepW}
                y={padT}
                width={stepW}
                height={innerH}
                onMouseEnter={() => setHoverIdx(i)}
                onClick={() => setHoverIdx(i)}
              />
            </g>
          ))}
            </svg>
          </div>
        </>
      )}
    </div>
  );
}
