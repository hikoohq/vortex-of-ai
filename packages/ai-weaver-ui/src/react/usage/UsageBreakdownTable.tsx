import { useMemo, type ReactNode } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button, EmptyState, StatusBadge } from "../controls.js";
import { PaperSegmented } from "../sliding-indicator.js";
import type {
  UnifiedUsageFilters,
  UnifiedUsageRow,
  UnifiedUsageSourceFilter,
  UnifiedUsageTotals,
  UsageDimensionGroupBy,
  UsagePerspective,
  UsageTableSortKey,
} from "./types.js";
import {
  fmtCompactTokens,
  fmtCount,
  fmtEquivUsd,
  fmtMs,
  fmtPercent,
  fmtTps,
  formatRowQuotaConsumption,
  priceSourceLabel,
  priceSourceTone,
  quotaAttributionLabel,
  quotaAttributionTip,
  quotaAttributionTone,
  sourceTagLabel,
  sourceTagTone,
} from "./usage-format.js";
import {
  formatUsageRowDisplay,
  getUsageGroupByOptions,
  getUsagePerspectiveConfig,
} from "./usage-options.js";

export interface UsageBreakdownTableProps {
  perspective: UsagePerspective;
  groupBy: UsageDimensionGroupBy;
  onGroupByChange: (next: UsageDimensionGroupBy) => void;
  rows: readonly UnifiedUsageRow[];
  totals?: UnifiedUsageTotals | null;
  loading?: boolean;
  effectiveSource: UnifiedUsageSourceFilter;
  activeFilters?: UnifiedUsageFilters;
  hasActiveFilters?: boolean;
  sortKey: UsageTableSortKey;
  sortDir: "asc" | "desc";
  onSort: (key: UsageTableSortKey) => void;
  onSelectRow: (row: UnifiedUsageRow) => void;
  onQuickFilterWorkspace?: (row: UnifiedUsageRow) => void;
  renderRowExtra?: (row: UnifiedUsageRow, ctx: { groupBy: UsageDimensionGroupBy }) => ReactNode;
}

export function UsageBreakdownTable({
  perspective,
  groupBy,
  onGroupByChange,
  rows,
  totals = null,
  loading = false,
  effectiveSource,
  activeFilters,
  hasActiveFilters = false,
  sortKey,
  sortDir,
  onSort,
  onSelectRow,
  onQuickFilterWorkspace,
  renderRowExtra,
}: UsageBreakdownTableProps) {
  const locale = useUiLocale();
  const cfg = getUsagePerspectiveConfig(perspective);
  const groupByOptions = useMemo(() => getUsageGroupByOptions(perspective), [locale, perspective]);
  const dimensionMeta = groupByOptions.find((opt) => opt.value === groupBy) ?? groupByOptions[0];

  const sortedRows = useMemo(() => {
    const metricOf = (r: UnifiedUsageRow): number => {
      switch (sortKey) {
        case "totalTokens":
          return r.totalTokens ?? -1;
        case "estimatedCostUsd":
          return r.estimatedCostUsd ?? -1;
        case "cacheHitRate":
          return r.cacheHitRate ?? -1;
        case "ttftP50Ms":
          return r.ttftP50Ms ?? -1;
        case "avgTps":
          return r.avgTps ?? -1;
        case "errorRate":
          return r.requests > 0 ? r.errors / r.requests : -1;
        case "requests":
          return r.requests;
      }
    };
    const factor = sortDir === "desc" ? -1 : 1;
    return [...rows].sort((a, b) => {
      const diff = (metricOf(a) - metricOf(b)) * factor;
      return diff !== 0 ? diff : b.requests - a.requests || a.key.localeCompare(b.key);
    });
  }, [rows, sortDir, sortKey]);

  const renderSortHead = (key: UsageTableSortKey, label: string) => {
    const active = sortKey === key;
    return (
      <button
        type="button"
        className={`sp-usage-sort-btn${active ? " is-active" : ""}`}
        data-sort-key={key}
        onClick={() => onSort(key)}
      >
        <span>{label}</span>
        <span className="sp-usage-sort-arrow" aria-hidden="true">
          {active ? (sortDir === "desc" ? "↓" : "↑") : "↕"}
        </span>
      </button>
    );
  };

  const emptyText = hasActiveFilters
    ? tr("shared.usage.table.emptyFiltered", "当前筛选条件下没有匹配的用量记录。")
    : perspective === "account-pool"
      ? tr("shared.usage.table.emptyAccountPool", "当前区间暂无官方账号池用量记录。")
      : perspective === "gateway"
        ? tr("shared.usage.table.emptyGateway", "当前区间暂无万径通网关用量记录。")
        : tr("shared.usage.table.emptyAll", "当前区间暂无用量记录。");

  return (
    <div className="sp-usage-table-section">
      <div className="sp-usage-table-head">
        <PaperSegmented
          role="group"
          size="small"
          overflow="wrap"
          className="sp-usage-dimensions"
          ariaLabel={tr("shared.usage.dim.aria", "统计维度")}
          options={groupByOptions}
          value={groupBy}
          onChange={onGroupByChange}
        />
        <span className="sp-meta">
          {loading
            ? tr("shared.usage.table.loading", "正在读取用量统计…")
            : tr("shared.usage.table.hint", "点击任意行下钻查看脱敏请求/回合明细")}
        </span>
      </div>

      {totals && (totals.usageUnknownRequests > 0 || (cfg.showCost && totals.unpricedRequests > 0)) && (
        <div className="sp-usage-notes">
          {totals.usageUnknownRequests > 0 && (
            <span className="sp-field-hint">
              {tr("shared.usage.table.unknownNote", "* 含 {count} 次未回报 Token 数的请求，实际消耗可能略高于统计值。", {
                count: fmtCount(totals.usageUnknownRequests),
              })}
            </span>
          )}
          {cfg.showCost && totals.unpricedRequests > 0 && (
            <span className="sp-field-hint">
              {tr(
                "shared.usage.table.unpricedNote",
                "* 含 {count} 次未匹配参考单价的请求，等效费用列仅统计已定价部分（订阅折算不代表实际扣款）。",
                { count: fmtCount(totals.unpricedRequests) },
              )}
            </span>
          )}
        </div>
      )}

      {loading && sortedRows.length === 0 ? (
        <div
          className="table-wrap sp-usage-table-wrap"
          role="status"
          aria-busy="true"
          aria-label={tr("shared.usage.table.loading", "正在读取用量统计…")}
          data-loading="true"
        >
          <table className="sp-table sp-usage-table" data-testid="usage-dimension-table" data-loading="true">
            <thead>
              <tr>
                <th>{dimensionMeta.columnHeader}</th>
                <th>{tr("shared.usage.table.th.totalTokens", "总 Token")}</th>
                {cfg.showCost && <th>{tr("shared.usage.table.th.estCost", "等效 API 费用")}</th>}
                <th>{tr("shared.usage.table.th.cacheHit", "缓存命中")}</th>
                {cfg.showPerf && (
                  <>
                    <th>{tr("shared.usage.table.th.ttftP50", "P50 TTFT")}</th>
                    <th>{tr("shared.usage.table.th.avgTps", "平均 TPS")}</th>
                  </>
                )}
                {cfg.showReliability && <th>{tr("shared.usage.table.th.errorRate", "错误率")}</th>}
                <th>{tr("shared.usage.table.th.requests", "请求/回合")}</th>
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: 4 }, (_, idx) => (
                <tr key={`skeleton-${idx}`} className="sp-table-skeleton-row" aria-hidden="true">
                  <td><span className="sp-skeleton-line sp-table-skeleton-line is-mid" /></td>
                  <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>
                  {cfg.showCost && <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>}
                  <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>
                  {cfg.showPerf && (
                    <>
                      <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>
                      <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>
                    </>
                  )}
                  {cfg.showReliability && <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>}
                  <td><span className="sp-skeleton-line sp-table-skeleton-line is-short" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : sortedRows.length > 0 ? (
        <div className="table-wrap sp-usage-table-wrap">
          <table className="sp-table sp-usage-table" data-testid="usage-dimension-table">
            <thead>
              <tr>
                <th>{dimensionMeta.columnHeader}</th>
                <th>{renderSortHead("totalTokens", tr("shared.usage.table.th.totalTokens", "总 Token"))}</th>
                {cfg.showCost && (
                  <th>{renderSortHead("estimatedCostUsd", tr("shared.usage.table.th.estCost", "等效 API 费用"))}</th>
                )}
                <th>{renderSortHead("cacheHitRate", tr("shared.usage.table.th.cacheHit", "缓存命中"))}</th>
                {cfg.showPerf && (
                  <>
                    <th>{renderSortHead("ttftP50Ms", tr("shared.usage.table.th.ttftP50", "P50 TTFT"))}</th>
                    <th>{renderSortHead("avgTps", tr("shared.usage.table.th.avgTps", "平均 TPS"))}</th>
                  </>
                )}
                {cfg.showReliability && (
                  <th>{renderSortHead("errorRate", tr("shared.usage.table.th.errorRate", "错误率"))}</th>
                )}
                <th>{renderSortHead("requests", tr("shared.usage.table.th.requests", "请求/回合"))}</th>
              </tr>
            </thead>
            <tbody>
              {sortedRows.map((row) => {
                const errRate = row.requests > 0 ? row.errors / row.requests : 0;
                const rowDisplay = formatUsageRowDisplay(row, groupBy, activeFilters);
                const canQuickFilterWorkspace = groupBy === "workspace" && Boolean(onQuickFilterWorkspace);
                const extraNode = renderRowExtra ? renderRowExtra(row, { groupBy }) : null;
                const rowQuotaText = formatRowQuotaConsumption(row.quotaConsumption);
                const isSubRow =
                  row.billing === "subscription" ||
                  row.source === "account-pool" ||
                  row.priceSource === "subscription";
                const costBadgeLabel = isSubRow
                  ? tr("shared.usage.priceSrc.sub", "订阅折算")
                  : priceSourceLabel(row.priceSource);
                const costBadgeTone = isSubRow ? "info" : priceSourceTone(row.priceSource);
                const costTitle = isSubRow
                  ? tr("shared.usage.priceSrc.subTooltip", "按 API 参考价折算，不代表实际扣款")
                  : undefined;
                return (
                  <tr
                    key={row.key}
                    className="sp-usage-row"
                    data-drill-key={row.key}
                    onClick={() => onSelectRow(row)}
                  >
                    <td className="sp-usage-dim-td">
                      <div className="sp-usage-row-cell">
                        <button
                          type="button"
                          className="sp-usage-row-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectRow(row);
                          }}
                        >
                          <span className="sp-usage-dim-cell">
                            <span className="sp-usage-dim-primary" title={rowDisplay.primary}>
                              {rowDisplay.primary}
                            </span>
                            {rowDisplay.secondary && (
                              <span className="sp-usage-dim-secondary sp-meta sp-mono" title={rowDisplay.secondary}>
                                {rowDisplay.secondary}
                              </span>
                            )}
                            {((perspective === "global" && effectiveSource === "all" && groupBy !== "source") ||
                              rowQuotaText) && (
                              <span className="sp-usage-row-tags">
                                {perspective === "global" && effectiveSource === "all" && groupBy !== "source" && (
                                  <StatusBadge tone={sourceTagTone(row.source)} plain>
                                    {sourceTagLabel(row.source)}
                                  </StatusBadge>
                                )}
                                {rowQuotaText && row.quotaConsumption && (
                                  <span
                                    className="sp-usage-row-quota-tag sp-mono"
                                    title={quotaAttributionTip(row.quotaConsumption.attributionMode)}
                                  >
                                    <span>{rowQuotaText}</span>
                                    <StatusBadge
                                      tone={quotaAttributionTone(row.quotaConsumption.attributionMode)}
                                      plain
                                    >
                                      {quotaAttributionLabel(row.quotaConsumption.attributionMode)}
                                    </StatusBadge>
                                  </span>
                                )}
                              </span>
                            )}
                          </span>
                          <span className="sp-usage-row-chevron" aria-hidden="true">›</span>
                        </button>
                        {extraNode && (
                          <div className="sp-usage-row-extra" onClick={(e) => e.stopPropagation()}>
                            {extraNode}
                          </div>
                        )}
                        {canQuickFilterWorkspace && (
                          <Button
                            size="small"
                            variant="quiet"
                            className="sp-usage-row-filter-btn"
                            data-action="filter-workspace-row"
                            title={tr("shared.usage.table.filterWorkspaceTitle", "筛选到该项目组并按成员拆解")}
                            onClick={(e) => {
                              e.stopPropagation();
                              onQuickFilterWorkspace?.(row);
                            }}
                          >
                            {tr("shared.usage.table.filterWorkspaceBtn", "按成员看")}
                          </Button>
                        )}
                      </div>
                    </td>
                    <td className="sp-mono sp-usage-num-td">
                      <span className="sp-usage-dim-cell">
                        <strong>{fmtCompactTokens(row.totalTokens)}</strong>
                        <span className="sp-meta">
                          {tr("shared.usage.table.rowInOut", "入 {in} / 出 {out}", {
                            in: fmtCompactTokens(row.inputTokens),
                            out: fmtCompactTokens(row.outputTokens),
                          })}
                        </span>
                      </span>
                    </td>
                    {cfg.showCost && (
                      <td className="sp-mono sp-usage-num-td" title={costTitle}>
                        <span className="sp-usage-cost-cell">
                          <span>
                            {row.estimatedCostUsd == null
                              ? "—"
                              : fmtEquivUsd(row.estimatedCostUsd, row.unpricedRequests)}
                          </span>
                          <StatusBadge tone={costBadgeTone} plain>
                            {costBadgeLabel}
                          </StatusBadge>
                        </span>
                      </td>
                    )}
                    <td className="sp-mono sp-usage-num-td">{fmtPercent(row.cacheHitRate)}</td>
                    {cfg.showPerf && (
                      <>
                        <td className="sp-mono sp-usage-num-td">{fmtMs(row.ttftP50Ms)}</td>
                        <td className="sp-mono sp-usage-num-td">{fmtTps(row.avgTps)}</td>
                      </>
                    )}
                    {cfg.showReliability && (
                      <td className="sp-mono sp-usage-num-td">
                        {row.errors > 0 ? (
                          <span className="sp-usage-err-text">{`${fmtPercent(errRate)} (${row.errors})`}</span>
                        ) : (
                          "0%"
                        )}
                      </td>
                    )}
                    <td className="sp-mono sp-usage-num-td">
                      {cfg.showReliability && row.failoverSaves > 0
                        ? tr("shared.usage.table.rowFailover", "{count}（切路 {saves}）", {
                            count: fmtCount(row.requests),
                            saves: row.failoverSaves,
                          })
                        : fmtCount(row.requests)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState inline text={emptyText} />
      )}
    </div>
  );
}
