import type { ReactNode } from "react";
import type {
  QuotaConsumptionAttributionMode,
  RowQuotaConsumptionSummary,
  UnifiedQuotaConsumptionSummary,
  UnifiedUsageBudgetConfig,
  UnifiedUsageBudgetStatus,
  UnifiedUsageEntrySource,
  UnifiedUsageErrorBreakdown,
  UnifiedUsageErrorKind,
  UnifiedUsageFacets,
  UnifiedUsageFilters,
  UnifiedUsageGroupBy,
  UnifiedUsageHeatmapCell,
  UnifiedUsageLedgerEntry,
  UnifiedUsageLedgerQuery,
  UnifiedUsageLedgerResult,
  UnifiedUsageLedgerSortBy,
  UnifiedUsageNativeMeta,
  UnifiedUsagePriceSource,
  UnifiedUsageQuery,
  UnifiedUsageRange,
  UnifiedUsageRow,
  UnifiedUsageRowSource,
  UnifiedUsageSeriesPoint,
  UnifiedUsageSourceFilter,
  UnifiedUsageSummary,
  UnifiedUsageTotals,
} from "@hikoo-core/ai-law-contracts";

export type {
  QuotaConsumptionAttributionMode,
  RowQuotaConsumptionSummary,
  UnifiedQuotaConsumptionSummary,
  UnifiedUsageBudgetConfig,
  UnifiedUsageBudgetStatus,
  UnifiedUsageEntrySource,
  UnifiedUsageErrorBreakdown,
  UnifiedUsageErrorKind,
  UnifiedUsageFacets,
  UnifiedUsageFilters,
  UnifiedUsageGroupBy,
  UnifiedUsageHeatmapCell,
  UnifiedUsageLedgerEntry,
  UnifiedUsageLedgerQuery,
  UnifiedUsageLedgerResult,
  UnifiedUsageLedgerSortBy,
  UnifiedUsageNativeMeta,
  UnifiedUsagePriceSource,
  UnifiedUsageQuery,
  UnifiedUsageRange,
  UnifiedUsageRow,
  UnifiedUsageRowSource,
  UnifiedUsageSeriesPoint,
  UnifiedUsageSourceFilter,
  UnifiedUsageSummary,
  UnifiedUsageTotals,
};

export type UsagePerspective = "global" | "account-pool" | "gateway";
export type UsageChartView = "tokens" | "cost" | "cache" | "requests" | "perf";
export type UsageDimensionGroupBy = Exclude<UnifiedUsageGroupBy, "detail">;
export type UsageTableSortKey =
  | "totalTokens"
  | "estimatedCostUsd"
  | "cacheHitRate"
  | "ttftP50Ms"
  | "avgTps"
  | "errorRate"
  | "requests";

export type UsageFilterField = "workspace" | "secretary" | "member" | "identity" | "account" | "target" | "model";

export interface UsagePerspectiveConfig {
  readonly defaultSource: UnifiedUsageSourceFilter;
  readonly fixedSource?: UnifiedUsageSourceFilter;
  readonly defaultGroupBy: UsageDimensionGroupBy;
  readonly groupByOptions: readonly UsageDimensionGroupBy[];
  readonly chartViews: readonly UsageChartView[];
  readonly filterFields: readonly UsageFilterField[];
  readonly showSourceSwitcher: boolean;
  readonly showCost: boolean;
  readonly showPerf: boolean;
  readonly showReliability: boolean;
}

export interface UsageDashboardDataSource<TSummary extends UnifiedUsageSummary = UnifiedUsageSummary> {
  fetchSummary: (query: UnifiedUsageQuery) => Promise<TSummary>;
  fetchLedger: (query: UnifiedUsageLedgerQuery) => Promise<UnifiedUsageLedgerResult>;
  refreshNative?: () => Promise<UnifiedUsageNativeMeta | void>;
}

export interface UsageDashboardActionContext<TSummary extends UnifiedUsageSummary = UnifiedUsageSummary> {
  query: UnifiedUsageQuery;
  summary: TSummary | null;
  validCustom: boolean;
  loading: boolean;
  error: string | null;
  reload: (refreshNative?: boolean) => Promise<void>;
}

export interface UsageDashboardProps<TSummary extends UnifiedUsageSummary = UnifiedUsageSummary> {
  dataSource: UsageDashboardDataSource<TSummary>;
  perspective: UsagePerspective;
  initialSource?: UnifiedUsageSourceFilter;
  initialRange?: UnifiedUsageRange;
  initialGroupBy?: UsageDimensionGroupBy;
  initialFilters?: UnifiedUsageFilters;
  scopedGatewayId?: string;
  jumpSeq?: number;
  refreshSeq?: number;
  budgetStatus?: UnifiedUsageBudgetStatus | null;
  headerActions?: ReactNode | ((ctx: UsageDashboardActionContext<TSummary>) => ReactNode);
  topSlot?: ReactNode | ((ctx: UsageDashboardActionContext<TSummary>) => ReactNode);
  renderRowExtra?: (row: UnifiedUsageRow, ctx: { groupBy: UsageDimensionGroupBy }) => ReactNode;
  onQueryChange?: (query: UnifiedUsageQuery) => void;
  onSummaryLoaded?: (summary: TSummary | null) => void;
  onStatus?: (text: string, isError?: boolean) => void;
  className?: string;
  id?: string;
}

export interface UsageActiveFilterChip {
  key: string;
  label: string;
  onClear: () => void;
}
