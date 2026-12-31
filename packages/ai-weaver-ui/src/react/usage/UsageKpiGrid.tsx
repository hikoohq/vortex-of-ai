import { useMemo } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { StatusBadge } from "../controls.js";
import { CountUpMetric } from "../motion-primitives.js";
import type {
  UnifiedQuotaConsumptionSummary,
  UnifiedUsageBudgetStatus,
  UnifiedUsageFacets,
  UnifiedUsageRow,
  UnifiedUsageTotals,
  UsagePerspective,
} from "./types.js";
import { TokenMiniStrip } from "./UsageCharts.js";
import {
  fmtCompactTokens,
  fmtCount,
  fmtDelta,
  fmtEquivUsd,
  fmtMs,
  fmtPercent,
  fmtProjectedBudgetUsd,
  formatQuotaWindowConsumption,
  fmtToken,
  fmtTps,
  fmtUsd,
  quotaAttributionLabel,
  quotaAttributionTip,
  quotaAttributionTone,
  type DeltaBadge,
} from "./usage-format.js";
import { getUsagePerspectiveConfig } from "./usage-options.js";

function DeltaPill({ delta, inverse = false }: { delta: DeltaBadge | null; inverse?: boolean }) {
  if (!delta) return null;
  const toneClass =
    delta.dir === "flat"
      ? "is-flat"
      : (delta.dir === "up") !== inverse
        ? "is-good"
        : "is-warn";
  return <span className={`sp-usage-delta sp-mono ${toneClass}`}>{delta.text}</span>;
}

export interface UsageKpiGridProps {
  perspective: UsagePerspective;
  totals: UnifiedUsageTotals;
  previousTotals?: UnifiedUsageTotals | null;
  rows?: readonly UnifiedUsageRow[];
  facets?: UnifiedUsageFacets | null;
  gatewayAvailable?: boolean;
  budgetStatus?: UnifiedUsageBudgetStatus | null;
  quotaConsumption?: UnifiedQuotaConsumptionSummary | null;
}

export function UsageKpiGrid({
  perspective,
  totals,
  previousTotals = null,
  rows = [],
  facets = null,
  gatewayAvailable = true,
  budgetStatus = null,
  quotaConsumption = null,
}: UsageKpiGridProps) {
  const locale = useUiLocale();
  const cfg = getUsagePerspectiveConfig(perspective);

  const hasSubscriptionRows = useMemo(
    () =>
      perspective === "account-pool" ||
      rows.some(
        (r) =>
          r.billing === "subscription" ||
          r.billing === "mixed" ||
          r.source === "account-pool" ||
          r.priceSource === "subscription",
      ),
    [perspective, rows],
  );

  const segTokenSum =
    (totals.freshInputTokens ?? 0) +
    (totals.cacheReadTokens ?? 0) +
    (totals.cacheWriteTokens ?? 0) +
    (totals.visibleOutputTokens ?? 0) +
    (totals.reasoningTokens ?? 0);
  const effectiveTotalTokens =
    typeof totals.totalTokens === "number" && Number.isFinite(totals.totalTokens) && totals.totalTokens > 0
      ? totals.totalTokens
      : segTokenSum > 0
        ? segTokenSum
        : totals.totalTokens;

  const tokenDelta = useMemo(
    () => fmtDelta(effectiveTotalTokens, previousTotals?.totalTokens),
    [locale, effectiveTotalTokens, previousTotals?.totalTokens],
  );
  const costDelta = useMemo(
    () => fmtDelta(totals.estimatedCostUsd, previousTotals?.estimatedCostUsd),
    [locale, totals.estimatedCostUsd, previousTotals?.estimatedCostUsd],
  );
  const cacheDelta = useMemo(
    () => fmtDelta(totals.cacheHitRate, previousTotals?.cacheHitRate, "pp"),
    [locale, totals.cacheHitRate, previousTotals?.cacheHitRate],
  );
  const reqDelta = useMemo(
    () => fmtDelta(totals.requests, previousTotals?.requests),
    [locale, totals.requests, previousTotals?.requests],
  );
  const ttftDelta = useMemo(
    () => fmtDelta(totals.ttftP50Ms, previousTotals?.ttftP50Ms),
    [locale, totals.ttftP50Ms, previousTotals?.ttftP50Ms],
  );
  const tpsDelta = useMemo(
    () => fmtDelta(totals.avgTps, previousTotals?.avgTps),
    [locale, totals.avgTps, previousTotals?.avgTps],
  );

  const successRate = totals.requests > 0 ? (totals.requests - totals.errors) / totals.requests : null;
  const cacheRwRatio =
    totals.cacheReadTokens !== null && totals.cacheWriteTokens !== null && totals.cacheWriteTokens > 0
      ? `${(totals.cacheReadTokens / totals.cacheWriteTokens).toFixed(1)}×`
      : null;

  const budgetProgressRatio = budgetStatus
    ? Math.max(
        budgetStatus.monthlyUsdRatio ?? 0,
        budgetStatus.dailyUsdRatio ?? 0,
        budgetStatus.monthlyTokensRatio ?? 0,
        budgetStatus.dailyTokensRatio ?? 0,
      )
    : 0;
  const hasBudgetLimit = Boolean(
    budgetStatus &&
      (budgetStatus.config.dailyUsd != null ||
        budgetStatus.config.monthlyUsd != null ||
        budgetStatus.config.dailyTokens != null ||
        budgetStatus.config.monthlyTokens != null),
  );

  const errorSummaryParts = useMemo(() => {
    const b = totals.errorBreakdown;
    if (!b) return [];
    const parts: string[] = [];
    if (b.rateLimit > 0) parts.push(`429:${b.rateLimit}`);
    if (b.server > 0) parts.push(`5xx:${b.server}`);
    if (b.timeout > 0) parts.push(tr("shared.usage.errPart.timeout", "超时:{n}", { n: b.timeout }));
    if (b.network > 0) parts.push(tr("shared.usage.errPart.network", "网络:{n}", { n: b.network }));
    if (b.other > 0) parts.push(tr("shared.usage.errPart.other", "其他:{n}", { n: b.other }));
    return parts;
  }, [locale, totals.errorBreakdown]);

  const gridClass =
    perspective === "account-pool" || perspective === "global"
      ? "sp-usage-kpis sp-usage-kpis--4"
      : "sp-usage-kpis sp-usage-kpis--6";

  const costSubText = () => {
    if (totals.estimatedCostUsd === null && totals.unpricedRequests > 0) {
      const n = fmtCount(totals.unpricedRequests);
      if (totals.requests > 0 && totals.unpricedRequests >= totals.requests) {
        return totals.unpricedRequests === 1
          ? tr("shared.usage.kpi.allUnpricedOne", "1 次请求未匹配参考单价")
          : tr("shared.usage.kpi.allUnpriced", "{n} 次请求均未匹配参考单价", { n });
      }
      return totals.unpricedRequests === 1
        ? tr("shared.usage.kpi.moreUnpricedOne", "另有 1 次请求未匹配参考单价")
        : tr("shared.usage.kpi.moreUnpriced", "另有 {n} 次请求未匹配参考单价", { n });
    }
    if (perspective === "account-pool") {
      return tr("shared.usage.kpi.subBill", "按 API 参考价折算，不代表实际扣款");
    }
    if (perspective === "gateway" && budgetStatus) {
      const projected = fmtProjectedBudgetUsd(
        budgetStatus.projectedMonthUsd,
        budgetStatus.monthUnpricedRequests,
        budgetStatus.monthUsdKnown,
      );
      const hasPredictableCost =
        projected !== null &&
        (totals.requests > 0 || budgetStatus.monthUsd > 0 || budgetStatus.projectedMonthUsd > 0) &&
        (totals.estimatedCostUsd !== null || budgetStatus.monthUsd > 0);
      if (!hasPredictableCost) {
        return tr("shared.usage.kpi.noProjection", "暂无可预测用量");
      }
      return tr("shared.usage.kpi.projected", "真实 API 预测月底 {usd}{saved}{suffix}", {
        usd: projected,
        saved: totals.cacheSavedUsd
          ? tr("shared.usage.kpi.savedSuffix", " · 缓存省 {usd}", { usd: fmtUsd(totals.cacheSavedUsd) })
          : "",
        suffix: hasSubscriptionRows ? tr("shared.usage.kpi.subSuffix", "（预算不含订阅）") : "",
      });
    }
    if (!gatewayAvailable && perspective === "global") {
      return hasSubscriptionRows
        ? tr("shared.usage.kpi.subMixedNote", "含订阅折算（不代表实际扣款）")
        : tr("shared.usage.kpi.gwOfflineCost", "网关离线，按内置主流模型参考价估算");
    }
    return hasSubscriptionRows || perspective === "global"
      ? tr("shared.usage.kpi.apiRefNote", "按 API 参考价折算，订阅不代表实际扣款")
      : tr("shared.usage.kpi.localPriceNote", "按自定义单价与内置参考价估算");
  };

  const quotaWindows = quotaConsumption?.windows.filter((w) => w.consumedPercent > 0) ?? [];

  return (
    <>
    <div className={gridClass} data-testid="usage-kpis" data-perspective={perspective}>
      <div className="sp-usage-kpi">
        <div className="sp-usage-kpi-head">
          <span className="sp-usage-kpi-label">{tr("shared.usage.kpi.totalTokens", "总 Token 消耗")}</span>
          <DeltaPill delta={tokenDelta} inverse />
        </div>
        <strong className="sp-usage-kpi-val sp-mono">
          <CountUpMetric
            value={effectiveTotalTokens}
            format={(n) => `${fmtCompactTokens(Math.round(n))}${totals.usageUnknownRequests > 0 ? "*" : ""}`}
            fallback={fmtToken(effectiveTotalTokens, totals.usageUnknownRequests)}
          />
        </strong>
        <TokenMiniStrip totals={totals} />
        <span className="sp-usage-kpi-sub sp-mono">
          {tr("shared.usage.kpi.inOut", "输入 {in} · 输出 {out}", {
            in: fmtCompactTokens(totals.inputTokens),
            out: fmtCompactTokens(totals.outputTokens),
          })}
        </span>
      </div>

      {cfg.showCost && (
        <div className="sp-usage-kpi" data-testid="usage-kpi-cost">
          <div className="sp-usage-kpi-head">
            <span className="sp-usage-kpi-label">{tr("shared.usage.kpi.estCost", "等效 API 费用")}</span>
            <DeltaPill delta={costDelta} inverse />
          </div>
          <strong className="sp-usage-kpi-val sp-mono">
            <CountUpMetric
              value={totals.estimatedCostUsd}
              format={(n) => fmtEquivUsd(n, totals.unpricedRequests)}
              fallback={fmtEquivUsd(totals.estimatedCostUsd, totals.unpricedRequests)}
            />
          </strong>
          {perspective === "gateway" && hasBudgetLimit && (
            <div className="sp-usage-budget-bar" aria-hidden="true">
              <span
                className={`sp-usage-budget-fill${
                  budgetStatus?.alertLevel === "over"
                    ? " is-over"
                    : budgetStatus?.alertLevel === "warn"
                      ? " is-warn"
                      : ""
                }`}
                style={{ width: `${Math.min(100, Math.max(4, budgetProgressRatio * 100))}%` }}
              />
            </div>
          )}
          <span className="sp-usage-kpi-sub">{costSubText()}</span>
        </div>
      )}

      <div className="sp-usage-kpi">
        <div className="sp-usage-kpi-head">
          <span className="sp-usage-kpi-label">{tr("shared.usage.kpi.cacheRate", "缓存命中率")}</span>
          <DeltaPill delta={cacheDelta} />
        </div>
        <strong className="sp-usage-kpi-val sp-mono">{fmtPercent(totals.cacheHitRate)}</strong>
        <span className="sp-usage-kpi-sub sp-mono">
          {cfg.showCost && totals.cacheSavedUsd !== null && totals.cacheSavedUsd > 0
            ? tr("shared.usage.kpi.cacheSaved", "已省 {usd}{rw}", {
                usd: fmtUsd(totals.cacheSavedUsd),
                rw: cacheRwRatio ? tr("shared.usage.kpi.cacheRw", " · 读写比 {ratio}", { ratio: cacheRwRatio }) : "",
              })
            : totals.cacheReadTokens !== null && totals.cacheReadTokens > 0
              ? tr("shared.usage.kpi.cacheRead", "缓存读取 {tokens}{rw}", {
                  tokens: fmtCompactTokens(totals.cacheReadTokens),
                  rw: cacheRwRatio ? tr("shared.usage.kpi.cacheRw", " · 读写比 {ratio}", { ratio: cacheRwRatio }) : "",
                })
              : tr("shared.usage.kpi.noCache", "暂无缓存命中记录")}
        </span>
      </div>

      <div className="sp-usage-kpi">
        <div className="sp-usage-kpi-head">
          <span className="sp-usage-kpi-label">
            {cfg.showReliability
              ? tr("shared.usage.kpi.reliability", "请求与可靠性")
              : tr("shared.usage.kpi.requests", "请求 / 回合数")}
          </span>
          <DeltaPill delta={reqDelta} />
        </div>
        <strong className="sp-usage-kpi-val sp-mono">
          {tr("shared.usage.kpi.reqCount", "{count} 次{rate}", {
            count: fmtCount(totals.requests),
            rate: cfg.showReliability && successRate !== null ? ` · ${fmtPercent(successRate, 1)}` : "",
          })}
        </strong>
        <span className="sp-usage-kpi-sub">
          {perspective === "account-pool" && facets && (facets.accounts.length > 0 || facets.models.length > 0)
            ? tr("shared.usage.kpi.accountSummary", "{accounts} 个账号 · {models} 个模型", {
                accounts: fmtCount(facets.accounts.length),
                models: fmtCount(facets.models.length),
              })
            : errorSummaryParts.length > 0 || totals.failoverSaves > 0
              ? [
                  errorSummaryParts.length > 0 ? errorSummaryParts.join(" ") : null,
                  totals.failoverSaves > 0
                    ? tr("shared.usage.kpi.failoverSaves", "切路挽救 {count} 次", {
                        count: fmtCount(totals.failoverSaves),
                      })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : totals.requests > 0
                ? tr("shared.usage.kpi.allOk", "全部正常完成")
                : tr("shared.usage.kpi.noReq", "当前区间暂无记录")}
        </span>
      </div>

      {cfg.showPerf && (
        <>
          <div className="sp-usage-kpi">
            <div className="sp-usage-kpi-head">
              <span className="sp-usage-kpi-label">{tr("shared.usage.kpi.latency", "首字延迟 (P50)")}</span>
              <DeltaPill delta={ttftDelta} inverse />
            </div>
            <strong className="sp-usage-kpi-val sp-mono">
              {totals.ttftP50Ms !== null
                ? fmtMs(totals.ttftP50Ms)
                : totals.durationP50Ms !== null
                  ? fmtMs(totals.durationP50Ms)
                  : "—"}
            </strong>
            <span className="sp-usage-kpi-sub sp-mono">
              {totals.ttftP50Ms !== null || totals.durationP50Ms !== null
                ? tr("shared.usage.kpi.latencySub", "P95 {ttft95} · 耗时 {dur50} / {dur95}", {
                    ttft95: fmtMs(totals.ttftP95Ms),
                    dur50: fmtMs(totals.durationP50Ms),
                    dur95: fmtMs(totals.durationP95Ms),
                  })
                : tr("shared.usage.kpi.gwOnlyMetric", "仅网关流式请求统计")}
            </span>
          </div>

          <div className="sp-usage-kpi">
            <div className="sp-usage-kpi-head">
              <span className="sp-usage-kpi-label">{tr("shared.usage.kpi.tps", "输出吞吐")}</span>
              <DeltaPill delta={tpsDelta} />
            </div>
            <strong className="sp-usage-kpi-val sp-mono">{fmtTps(totals.avgTps)}</strong>
            <span className="sp-usage-kpi-sub sp-mono">
              {totals.avgTps !== null
                ? tr("shared.usage.kpi.tpsSub", "中位 {med} · 推理占比 {ratio}", {
                    med: fmtTps(totals.medianTps),
                    ratio: fmtPercent(totals.reasoningRatio),
                  })
                : totals.reasoningRatio !== null && totals.reasoningTokens && totals.reasoningTokens > 0
                  ? tr("shared.usage.kpi.reasoningSub", "推理 Token 占比 {ratio}", {
                      ratio: fmtPercent(totals.reasoningRatio),
                    })
                  : tr("shared.usage.kpi.gwOnlyMetric", "仅网关流式请求统计")}
            </span>
          </div>
        </>
      )}
    </div>
    {quotaWindows.length > 0 && (
      <div className="sp-usage-quota-strip" data-testid="usage-quota-consumption">
        <span className="sp-usage-quota-title">
          {tr("shared.usage.quota.stripTitle", "周期额度消耗")}
        </span>
        <div className="sp-usage-quota-pills">
          {quotaWindows.map((win) => (
            <span
              key={win.windowKey || win.windowKind}
              className="sp-usage-quota-pill"
              title={quotaAttributionTip(win.attributionMode)}
            >
              <strong className="sp-mono">{formatQuotaWindowConsumption(win)}</strong>
              <StatusBadge tone={quotaAttributionTone(win.attributionMode)} plain>
                {quotaAttributionLabel(win.attributionMode)}
              </StatusBadge>
            </span>
          ))}
        </div>
        {quotaConsumption?.hasApportioned && (
          <span className="sp-usage-quota-note sp-meta">
            {tr("shared.usage.quota.apportionedNote", "含多席位并发共用账号池，按同窗等效 API 费用/Token 占比加权估算。")}
          </span>
        )}
      </div>
    )}
    </>
  );
}
