import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button } from "../controls.js";
import { formatVortexError } from "../errors.js";
import { PaperSegmented } from "../sliding-indicator.js";
import type {
  UnifiedUsageBudgetStatus,
  UnifiedUsageFacets,
  UnifiedUsageFilters,
  UnifiedUsageQuery,
  UnifiedUsageRange,
  UnifiedUsageRow,
  UnifiedUsageSourceFilter,
  UnifiedUsageSummary,
  UsageActiveFilterChip,
  UsageChartView,
  UsageDashboardActionContext,
  UsageDashboardProps,
  UsageDimensionGroupBy,
  UsageTableSortKey,
} from "./types.js";
import { usePaperToast } from "../paper-toast.js";
import { UsageBreakdownTable } from "./UsageBreakdownTable.js";
import { TokenStructureBar, UsageBurnHeatmap, UsageTrendChart } from "./UsageCharts.js";
import { buildActiveFilterChips, UsageFilterBar, type UsageFilterBarValues } from "./UsageFilterBar.js";
import { UsageKpiGrid } from "./UsageKpiGrid.js";
import { UsageLedgerDrawer } from "./UsageLedgerDrawer.js";
import { shouldShowUsageNativeMetaStrip, UsageNativeMetaStrip, UsageStatusBanners } from "./UsageStatusBanners.js";
import { localDateIso, shiftLocalDateIso } from "./usage-format.js";
import {
  decodeWorkspaceFilterValue,
  encodeWorkspaceFilterValue,
  getUsagePerspectiveConfig,
  getUsageRangeOptions,
  getUsageSourceOptions,
} from "./usage-options.js";

function toFilterBarValues(filters?: UnifiedUsageFilters): UsageFilterBarValues {
  const workspace =
    filters?.workspaceId || filters?.workspacePath
      ? encodeWorkspaceFilterValue({
          workspaceId: filters.workspaceId,
          workspacePath: filters.workspacePath,
        })
      : "";
  return {
    workspace,
    secretary: filters?.secretaryId ?? "",
    member: filters?.memberId ?? "",
    identity: filters?.identityId ?? "",
    account: filters?.accountId ?? "",
    target: filters?.targetId ?? "",
    model: filters?.model ?? "",
  };
}

function readSummaryBudget(summary: UnifiedUsageSummary | null): UnifiedUsageBudgetStatus | null {
  if (!summary || !("budgetStatus" in summary)) return null;
  const candidate = (summary as { budgetStatus?: UnifiedUsageBudgetStatus | null }).budgetStatus;
  return candidate ?? null;
}

export function UsageDashboard<TSummary extends UnifiedUsageSummary = UnifiedUsageSummary>({
  dataSource,
  perspective,
  initialSource,
  initialRange,
  initialGroupBy,
  initialFilters,
  scopedGatewayId,
  jumpSeq = 0,
  refreshSeq = 0,
  budgetStatus,
  headerActions,
  topSlot,
  renderRowExtra,
  onQueryChange,
  onSummaryLoaded,
  onStatus,
  className = "",
  id,
}: UsageDashboardProps<TSummary>) {
  const locale = useUiLocale();
  const toast = usePaperToast();
  const cfg = getUsagePerspectiveConfig(perspective);
  const hasInitialWorkspace = Boolean(initialFilters?.workspaceId || initialFilters?.workspacePath);
  const hasInitialSecretary = Boolean(initialFilters?.secretaryId);
  const hasInitialScopedFocus = hasInitialWorkspace || hasInitialSecretary;

  const [source, setSource] = useState<UnifiedUsageSourceFilter>(
    () => cfg.fixedSource ?? initialSource ?? cfg.defaultSource,
  );
  const [range, setRange] = useState<UnifiedUsageRange>(
    () => initialRange ?? (hasInitialScopedFocus ? "90d" : "7d"),
  );
  const [customFrom, setCustomFrom] = useState<string>(() => shiftLocalDateIso(-6));
  const [customTo, setCustomTo] = useState<string>(() => localDateIso());
  const [groupBy, setGroupBy] = useState<UsageDimensionGroupBy>(
    () =>
      initialGroupBy ??
      (hasInitialWorkspace
        ? "member"
        : hasInitialSecretary && cfg.groupByOptions.includes("model")
          ? "model"
          : cfg.defaultGroupBy),
  );
  const [filterValues, setFilterValues] = useState<UsageFilterBarValues>(() => toFilterBarValues(initialFilters));
  const [chartView, setChartView] = useState<UsageChartView>("tokens");
  const [sortKey, setSortKey] = useState<UsageTableSortKey>("totalTokens");
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");

  const [summaryState, setSummaryState] = useState<{ data: TSummary; filterKey: string } | null>(null);
  const summaryStateRef = useRef(summaryState);
  summaryStateRef.current = summaryState;
  const [cachedFacets, setCachedFacets] = useState<UnifiedUsageFacets | null>(null);
  const [loading, setLoading] = useState(false);
  const [settledQueryKey, setSettledQueryKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drillRow, setDrillRow] = useState<UnifiedUsageRow | null>(null);
  const [nativeMetaOpen, setNativeMetaOpen] = useState(false);

  const requestSeq = useRef(0);
  const lastJumpSeqRef = useRef(jumpSeq);
  const onQueryChangeRef = useRef(onQueryChange);
  const onSummaryLoadedRef = useRef(onSummaryLoaded);
  const onStatusRef = useRef(onStatus);
  onQueryChangeRef.current = onQueryChange;
  onSummaryLoadedRef.current = onSummaryLoaded;
  onStatusRef.current = onStatus;

  useEffect(() => {
    if (cfg.fixedSource) setSource(cfg.fixedSource);
    setGroupBy((prev) => (cfg.groupByOptions.includes(prev) ? prev : cfg.defaultGroupBy));
    setChartView((prev) => (cfg.chartViews.includes(prev) ? prev : "tokens"));
    setSortKey((prev) => {
      if (!cfg.showCost && prev === "estimatedCostUsd") return "totalTokens";
      if (!cfg.showPerf && (prev === "ttftP50Ms" || prev === "avgTps")) return "totalTokens";
      if (!cfg.showReliability && prev === "errorRate") return "totalTokens";
      return prev;
    });
  }, [cfg]);

  useEffect(() => {
    if (jumpSeq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpSeq;
    setDrillRow(null);
    const nextFilters = toFilterBarValues(initialFilters);
    const wsPresent = Boolean(initialFilters?.workspaceId || initialFilters?.workspacePath);
    const secPresent = Boolean(initialFilters?.secretaryId);
    if (!cfg.fixedSource && initialSource) setSource(initialSource);
    else if (!cfg.fixedSource && (wsPresent || secPresent)) setSource("all");
    if (initialRange) setRange(initialRange);
    else if (wsPresent || secPresent) setRange("90d");
    setFilterValues(nextFilters);
    if (initialGroupBy && cfg.groupByOptions.includes(initialGroupBy)) setGroupBy(initialGroupBy);
    else if (wsPresent && cfg.groupByOptions.includes("member")) setGroupBy("member");
    else if (secPresent && cfg.groupByOptions.includes("model")) setGroupBy("model");
  }, [cfg, initialFilters, initialGroupBy, initialRange, initialSource, jumpSeq]);

  const sourceOptions = useMemo(() => getUsageSourceOptions(), [locale]);
  const rangeOptions = useMemo(() => getUsageRangeOptions(), [locale]);

  const effectiveSource: UnifiedUsageSourceFilter = cfg.fixedSource ?? (scopedGatewayId ? "gateway" : source);
  const validCustom = range !== "custom" || (Boolean(customFrom) && Boolean(customTo) && customFrom <= customTo);

  const activeFilters = useMemo<UnifiedUsageFilters>(() => {
    const ws = decodeWorkspaceFilterValue(filterValues.workspace);
    return {
      ...ws,
      ...(filterValues.secretary ? { secretaryId: filterValues.secretary } : {}),
      ...(filterValues.member ? { memberId: filterValues.member } : {}),
      ...(filterValues.identity ? { identityId: filterValues.identity } : {}),
      ...(filterValues.account ? { accountId: filterValues.account } : {}),
      ...(filterValues.target ? { targetId: filterValues.target } : {}),
      ...(filterValues.model ? { model: filterValues.model } : {}),
    };
  }, [filterValues]);

  const activeFilterKey = useMemo(
    () =>
      JSON.stringify({
        wsId: activeFilters.workspaceId ?? "",
        wsPath: activeFilters.workspacePath ?? "",
        sec: activeFilters.secretaryId ?? "",
        member: activeFilters.memberId ?? "",
        id: activeFilters.identityId ?? "",
        acc: activeFilters.accountId ?? "",
        tgt: activeFilters.targetId ?? "",
        model: activeFilters.model ?? "",
      }),
    [activeFilters],
  );

  const currentQuery = useMemo<UnifiedUsageQuery>(
    () => ({
      source: effectiveSource,
      range,
      ...(range === "custom" ? { fromDate: customFrom, toDate: customTo } : {}),
      groupBy,
      ...(scopedGatewayId ? { gatewayId: scopedGatewayId } : {}),
      ...activeFilters,
    }),
    [activeFilters, customFrom, customTo, effectiveSource, groupBy, range, scopedGatewayId],
  );
  const currentQueryKey = useMemo(() => JSON.stringify(currentQuery), [currentQuery]);

  useEffect(() => {
    onQueryChangeRef.current?.(currentQuery);
  }, [currentQuery]);

  const loadUsage = useCallback(
    async (refreshNative = false) => {
      if (!validCustom) {
        requestSeq.current += 1;
        setLoading(false);
        setSettledQueryKey(currentQueryKey);
        setError(null);
        setSummaryState(null);
        onSummaryLoadedRef.current?.(null);
        return;
      }
      const req = ++requestSeq.current;
      setLoading(true);
      setError(null);
      try {
        if (refreshNative && dataSource.refreshNative && perspective !== "gateway") {
          await dataSource.refreshNative().catch(() => undefined);
        }
        const res = await dataSource.fetchSummary(currentQuery);
        if (req === requestSeq.current) {
          setSummaryState({ data: res, filterKey: activeFilterKey });
          if (res.facets) setCachedFacets(res.facets);
          onSummaryLoadedRef.current?.(res);
        }
      } catch (err) {
        if (req === requestSeq.current) {
          const msg = formatVortexError(err);
          const cur = summaryStateRef.current;
          const matchesSameContext = Boolean(
            cur &&
              cur.filterKey === activeFilterKey &&
              cur.data.range === range &&
              (range !== "custom" || (cur.data.fromDate === customFrom && cur.data.toDate === customTo)) &&
              cur.data.groupBy === groupBy &&
              cur.data.gatewayId === scopedGatewayId &&
              (cur.data.source ?? effectiveSource) === effectiveSource,
          );
          if (matchesSameContext) {
            toast.push({ id: "usage-refresh-err", tone: "error", text: msg });
          } else {
            setSummaryState(null);
            setError(msg);
            onSummaryLoadedRef.current?.(null);
          }
          onStatusRef.current?.(msg, true);
        }
      } finally {
        if (req === requestSeq.current) {
          setLoading(false);
          setSettledQueryKey(currentQueryKey);
        }
      }
    },
    [activeFilterKey, currentQuery, currentQueryKey, customFrom, customTo, dataSource, effectiveSource, groupBy, perspective, range, scopedGatewayId, toast, validCustom],
  );

  useEffect(() => {
    void loadUsage(false);
    return () => {
      requestSeq.current += 1;
    };
  }, [loadUsage, refreshSeq]);

  const summary = summaryState?.data ?? null;
  const scopedSummary =
    summaryState &&
    validCustom &&
    summaryState.filterKey === activeFilterKey &&
    summaryState.data.range === range &&
    (range !== "custom" || (summaryState.data.fromDate === customFrom && summaryState.data.toDate === customTo)) &&
    summaryState.data.gatewayId === scopedGatewayId &&
    (summaryState.data.source ?? effectiveSource) === effectiveSource
      ? summaryState.data
      : null;

  const facets = scopedSummary?.facets ?? cachedFacets;
  const activeFilterChips = useMemo<UsageActiveFilterChip[]>(
    () =>
      buildActiveFilterChips(
        facets,
        filterValues,
        (field) => setFilterValues((prev) => ({ ...prev, [field]: "" })),
      ),
    [facets, filterValues, locale],
  );

  const activeFilterChipLabels = useMemo(() => activeFilterChips.map((chip) => chip.label), [activeFilterChips]);
  const hasActiveFilters = activeFilterChips.length > 0;

  const handleFilterChange = useCallback((patch: Partial<UsageFilterBarValues>) => {
    setFilterValues((prev) => {
      const resetMember =
        patch.workspace !== undefined &&
        patch.workspace !== prev.workspace &&
        patch.member === undefined;
      return { ...prev, ...patch, ...(resetMember ? { member: "" } : {}) };
    });
  }, []);

  const handleClearFilters = useCallback(() => {
    setFilterValues({ workspace: "", secretary: "", member: "", identity: "", account: "", target: "", model: "" });
  }, []);

  const handleQuickFilterWorkspace = useCallback(
    (row: UnifiedUsageRow) => {
      const encoded = encodeWorkspaceFilterValue({
        workspaceId: row.workspaceId,
        workspacePath: row.workspacePath,
      });
      setFilterValues((prev) => ({ ...prev, workspace: encoded, member: "" }));
      if (cfg.groupByOptions.includes("member")) setGroupBy("member");
    },
    [cfg.groupByOptions],
  );

  const handleSort = useCallback((key: UsageTableSortKey) => {
    setSortKey((prevKey) => {
      if (prevKey === key) {
        setSortDir((prevDir) => (prevDir === "desc" ? "asc" : "desc"));
        return prevKey;
      }
      setSortDir("desc");
      return key;
    });
  }, []);

  const effectiveBudget = budgetStatus !== undefined ? budgetStatus : readSummaryBudget(scopedSummary ?? summary);
  const totals = scopedSummary?.totals ?? null;
  const nativeMeta = scopedSummary?.nativeMeta;
  const awaitingScopedSummary = validCustom && !error && !scopedSummary && (loading || settledQueryKey !== currentQueryKey);
  const tableRows = scopedSummary && scopedSummary.groupBy === groupBy ? scopedSummary.rows : [];
  const tableLoading = awaitingScopedSummary || (scopedSummary !== null && scopedSummary.groupBy !== groupBy);
  const showDegradedNotice =
    perspective !== "gateway" && scopedSummary !== null && scopedSummary.gatewayAvailable === false;

  const actionCtx = useMemo<UsageDashboardActionContext<TSummary>>(
    () => ({
      query: currentQuery,
      summary: scopedSummary ?? summary,
      validCustom,
      loading,
      error,
      reload: loadUsage,
    }),
    [currentQuery, error, loadUsage, loading, scopedSummary, summary, validCustom],
  );

  const resolvedHeaderActions = typeof headerActions === "function" ? headerActions(actionCtx) : headerActions;
  const resolvedTopSlot = typeof topSlot === "function" ? topSlot(actionCtx) : topSlot;

  return (
    <div
      className={`sp-usage-root${className ? ` ${className}` : ""}`}
      id={id}
      data-perspective={perspective}
      data-testid="usage-dashboard"
    >
      <div className="sp-usage-controls">
        <div className="sp-usage-control-group">
          {cfg.showSourceSwitcher && !scopedGatewayId && (
            <PaperSegmented
              role="group"
              size="small"
              overflow="wrap"
              ariaLabel={tr("shared.usage.src.aria", "用量来源筛选")}
              options={sourceOptions}
              value={source}
              onChange={setSource}
            />
          )}
          <PaperSegmented
            role="group"
            size="small"
            overflow="wrap"
            className="sp-usage-ranges"
            ariaLabel={tr("shared.usage.range.aria", "时间范围")}
            options={rangeOptions}
            value={range}
            onChange={setRange}
          />
          {range === "custom" && (
            <div className="sp-usage-custom-dates">
              <input
                type="date"
                className="sp-input sp-input--mono sp-usage-date-input"
                aria-label={tr("shared.usage.fromDateAria", "开始日期")}
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
              <span className="sp-meta">{tr("shared.usage.dateSep", "至")}</span>
              <input
                type="date"
                className="sp-input sp-input--mono sp-usage-date-input"
                aria-label={tr("shared.usage.toDateAria", "结束日期")}
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
              />
            </div>
          )}
        </div>

        <div className="sp-usage-actions">
          {resolvedHeaderActions}
          <Button size="small" busy={loading} disabled={!validCustom} onClick={() => void loadUsage(true)}>
            {tr("shared.usage.refresh", "刷新")}
          </Button>
        </div>
      </div>

      <UsageStatusBanners
        perspective={perspective}
        validCustom={validCustom}
        error={error}
        showDegradedNotice={showDegradedNotice}
        budgetStatus={effectiveBudget}
        hasLegacyBuckets={Boolean(summary?.hasLegacyBuckets)}
      />

      {resolvedTopSlot}

      <UsageFilterBar
        perspective={perspective}
        facets={facets}
        values={filterValues}
        onChange={handleFilterChange}
        onClearAll={handleClearFilters}
        chips={activeFilterChips}
      />

      {nativeMeta && shouldShowUsageNativeMetaStrip(perspective, effectiveSource, nativeMeta) && (
        <UsageNativeMetaStrip
          nativeMeta={nativeMeta}
          effectiveSource={effectiveSource}
          open={nativeMetaOpen}
          onOpenChange={setNativeMetaOpen}
        />
      )}

      {awaitingScopedSummary && (
        <div
          className="sp-usage-kpi-skeleton"
          role="status"
          aria-busy="true"
          aria-label={tr("shared.usage.table.loading", "正在读取用量统计…")}
          data-loading="true"
        >
          {Array.from({ length: 4 }, (_, idx) => (
            <div key={idx} className="sp-usage-kpi-skeleton-card" aria-hidden="true">
              <span className="sp-skeleton-line is-short" />
              <span className="sp-skeleton-line is-title" />
              <span className="sp-skeleton-line is-mid" />
            </div>
          ))}
        </div>
      )}

      {totals && (
        <UsageKpiGrid
          perspective={perspective}
          totals={totals}
          previousTotals={scopedSummary?.previousTotals ?? null}
          rows={scopedSummary?.rows ?? []}
          facets={facets}
          gatewayAvailable={scopedSummary?.gatewayAvailable ?? true}
          budgetStatus={effectiveBudget}
          quotaConsumption={scopedSummary?.quotaConsumption ?? null}
        />
      )}

      {scopedSummary && (
        <div className="sp-usage-visuals">
          <UsageTrendChart
            series={scopedSummary.series ?? []}
            totals={totals}
            view={chartView}
            onViewChange={setChartView}
            perspective={perspective}
            title={
              range === "24h"
                ? tr("shared.usage.charts.trend24h", "近 24 小时趋势")
                : tr("shared.usage.charts.trendDaily", "按日用量趋势")
            }
          />
          <div className="sp-usage-visual-split">
            <div className="sp-usage-heatmap-col">
              <UsageBurnHeatmap cells={scopedSummary.heatmap ?? []} />
              {hasActiveFilters &&
                (range === "30d" || range === "90d" || range === "custom") &&
                (totals?.requests ?? 0) > 0 &&
                (scopedSummary.heatmap ?? []).every((cell) => cell.tokens === 0 && cell.requests === 0) && (
                  <p className="sp-field-hint">
                    {tr(
                      "shared.usage.charts.heatmapFilteredNote",
                      "按筛选条件查看热力图时，仅统计近 7 天内明细可还原的时段分布。",
                    )}
                  </p>
                )}
            </div>
            {totals && <TokenStructureBar totals={totals} />}
          </div>
        </div>
      )}

      {validCustom && (
        <UsageBreakdownTable
          perspective={perspective}
          groupBy={groupBy}
          onGroupByChange={setGroupBy}
          rows={tableRows}
          totals={totals}
          loading={tableLoading}
          effectiveSource={effectiveSource}
          activeFilters={activeFilters}
          hasActiveFilters={hasActiveFilters}
          sortKey={sortKey}
          sortDir={sortDir}
          onSort={handleSort}
          onSelectRow={setDrillRow}
          onQuickFilterWorkspace={cfg.groupByOptions.includes("member") ? handleQuickFilterWorkspace : undefined}
          renderRowExtra={renderRowExtra}
        />
      )}

      <UsageLedgerDrawer
        open={Boolean(drillRow) && validCustom}
        perspective={perspective}
        row={drillRow}
        groupBy={groupBy}
        source={effectiveSource}
        range={range}
        fromDate={range === "custom" ? customFrom : undefined}
        toDate={range === "custom" ? customTo : undefined}
        scopedGatewayId={scopedGatewayId}
        filters={activeFilters}
        filterChips={activeFilterChipLabels}
        fetchLedger={dataSource.fetchLedger}
        onClose={() => setDrillRow(null)}
      />
    </div>
  );
}
