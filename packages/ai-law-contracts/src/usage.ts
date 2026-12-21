import type { GatewayProtocol } from "./harness.js";
import type { QuotaScopeRef, RowQuotaConsumptionSummary, UnifiedQuotaConsumptionSummary } from "./quota.js";
import type { CustomModelPriceRule } from "./usage-pricing-presets.js";

export * from "./usage-pricing-presets.js";

export const USAGE_RETENTION_DAYS = 90;

export interface SessionUsageAttribution {
  workspaceId?: string;
  memberId?: string;
  secretaryId?: string;
  identityId?: string;
  accountId?: string;
  harnessId?: string;
  targetId: string;
  gatewayId?: string;
  routeMode: "gateway" | "account" | "native";
  workspacePath?: string;
  recordId: string;
  configuredModel?: string;
  /** The measured quota pool can be shared by several Harness installations. */
  quotaScope?: QuotaScopeRef;
}

export interface RuntimeTurnUsageRecord extends Omit<SessionUsageAttribution, "configuredModel"> {
  id: string;
  startedAt: string;
  ts: string;
  nativeSessionId?: string;
  nativeTurnId?: string;
  messageId?: string;
  responseIds?: string[];
  model: string;
  source: string;
  inputTokens: number;
  outputTokens: number;
  freshInputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  visibleOutputTokens: number;
  reasoningTokens?: number;
  estimatedCostUsd?: number;
}

export type RuntimeUsageRange = "today" | "7d" | "30d" | "90d";

export interface RuntimeUsageTotals {
  requests: number;
  usageKnownRequests: number;
  inputTokens: number | null;
  freshInputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  visibleOutputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  unpricedRequests: number;
  cacheHitRate: number | null;
}

export interface RuntimeUsageRow extends RuntimeUsageTotals {
  memberId?: string;
  identityId?: string;
  source: "gateway" | "native" | "mixed";
  priceSource?: UnifiedUsagePriceSource;
  billing?: "subscription";
}

export interface RuntimeUsageSummary {
  fromDate: string;
  toDate: string;
  totals: RuntimeUsageTotals;
  rows: RuntimeUsageRow[];
  updatedAt?: string;
}

export type UnifiedUsageEntrySource = "gateway" | "account-pool" | "native";
export type UnifiedUsageSourceFilter = "all" | UnifiedUsageEntrySource;
export type UnifiedUsageRowSource = UnifiedUsageEntrySource | "mixed";
export type UnifiedUsageRange = RuntimeUsageRange | "24h" | "custom";
export type UnifiedUsageGroupBy = "workspace" | "member" | "secretary" | "identity" | "account" | "target" | "model"
  | "source" | "provider" | "group" | "external-key" | "date" | "detail";
export type UnifiedUsagePriceSource = "custom" | "ollama-free" | "default" | "native" | "unpriced" | "subscription" | "mixed";
export type UnifiedUsageErrorKind = "429" | "5xx" | "timeout" | "network" | "other";
export type UnifiedUsageLedgerSortBy = "ts" | "totalTokens" | "estimatedCostUsd" | "ttftMs" | "durationMs" | "tps";

export interface UnifiedUsageFilters {
  workspaceId?: string;
  workspacePath?: string;
  memberId?: string;
  secretaryId?: string;
  recordId?: string;
  identityId?: string;
  accountId?: string;
  targetId?: string;
  model?: string;
  gatewayId?: string;
  groupId?: string;
  externalKeyId?: string;
}

export interface UnifiedUsageQuery extends UnifiedUsageFilters {
  range?: UnifiedUsageRange;
  groupBy?: UnifiedUsageGroupBy;
  source?: UnifiedUsageSourceFilter;
  fromDate?: string;
  toDate?: string;
}

export interface UnifiedUsageErrorBreakdown {
  rateLimit: number;
  server: number;
  timeout: number;
  network: number;
  other: number;
}

export interface UnifiedUsageTotals extends RuntimeUsageTotals {
  errors: number;
  failoverSaves: number;
  usageUnknownRequests: number;
  cacheSavedUsd: number | null;
  reasoningRatio: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  durationP50Ms: number | null;
  durationP95Ms: number | null;
  avgTps: number | null;
  medianTps: number | null;
  errorBreakdown: UnifiedUsageErrorBreakdown;
}

interface UnifiedUsageAttribution extends UnifiedUsageFilters {
  workspaceName?: string;
  memberName?: string;
  secretaryName?: string;
  identityName?: string;
  accountLabel?: string;
  externalKeyName?: string;
  upstreamModel?: string;
}

export interface UnifiedUsageRow extends UnifiedUsageAttribution, UnifiedUsageTotals {
  key: string;
  label: string;
  gatewayId: string;
  model: string;
  date?: string;
  source: UnifiedUsageRowSource;
  priceSource: UnifiedUsagePriceSource;
  billing?: "api" | "subscription" | "mixed";
  quotaConsumption?: RowQuotaConsumptionSummary;
}

export interface UnifiedUsageSeriesPoint {
  key: string;
  label: string;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  visibleOutputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  cacheHitRate: number | null;
  requests: number;
  errors: number;
  ttftP50Ms: number | null;
  avgTps: number | null;
}

export interface UnifiedUsageHeatmapCell {
  weekday: number;
  hour: number;
  tokens: number;
  requests: number;
}

export interface UnifiedUsageFacets {
  workspaces: Array<{ workspaceId?: string; workspacePath?: string; workspaceName: string }>;
  members: Array<{ workspaceId?: string; workspacePath?: string; memberId: string; memberName: string }>;
  secretaries?: Array<{ secretaryId: string; secretaryName: string }>;
  identities: Array<{ identityId: string; identityName: string }>;
  accounts: Array<{ accountId: string; accountLabel: string }>;
  targets: string[];
  models: string[];
  gateways: Array<{ gatewayId: string; gatewayName: string }>;
  externalKeys: Array<{ externalKeyId: string; externalKeyName: string }>;
}

export interface UnifiedUsageNativeMeta {
  scannedAt?: string;
  cacheHit: boolean;
  scanDurationMs: number;
  filesScanned: number;
  dedupedNativeCount: number;
  ledgerWindowStart?: string;
  notices?: string[];
  targets: Record<string, { files: number; records: number }>;
}

export interface UnifiedUsageBudgetConfig {
  specVersion: "1";
  dailyUsd?: number | null;
  monthlyUsd?: number | null;
  dailyTokens?: number | null;
  monthlyTokens?: number | null;
  updatedAt?: string;
}

export interface UnifiedUsageBudgetStatus {
  config: UnifiedUsageBudgetConfig;
  todayUsd: number;
  todayUnpricedRequests?: number;
  todayUsdKnown?: boolean;
  todayTokens: number;
  monthUsd: number;
  monthUnpricedRequests?: number;
  monthUsdKnown?: boolean;
  monthTokens: number;
  dailyBurnUsd: number;
  dailyBurnTokens: number;
  projectedMonthUsd: number;
  projectedMonthTokens: number;
  dailyUsdRatio: number | null;
  monthlyUsdRatio: number | null;
  dailyTokensRatio: number | null;
  monthlyTokensRatio: number | null;
  alertLevel: "none" | "warn" | "over";
}

export interface UnifiedUsageSummary {
  range: UnifiedUsageRange;
  groupBy: UnifiedUsageGroupBy;
  source: UnifiedUsageSourceFilter;
  gatewayId?: string;
  fromDate: string;
  toDate: string;
  updatedAt?: string;
  gatewayAvailable: boolean;
  totals: UnifiedUsageTotals;
  previousTotals: UnifiedUsageTotals;
  rows: UnifiedUsageRow[];
  series: UnifiedUsageSeriesPoint[];
  heatmap: UnifiedUsageHeatmapCell[];
  facets?: UnifiedUsageFacets;
  nativeMeta?: UnifiedUsageNativeMeta;
  hasLegacyBuckets?: boolean;
  quotaConsumption?: UnifiedQuotaConsumptionSummary;
}

export interface UnifiedUsageLedgerQuery extends UnifiedUsageQuery {
  date?: string;
  status?: "all" | "success" | "ok" | "error" | UnifiedUsageErrorKind | number;
  failoverOnly?: boolean;
  preset?: "top-tokens" | "slow-ttft" | "errors-failover";
  sortBy?: UnifiedUsageLedgerSortBy;
  sortDir?: "asc" | "desc";
  limit?: number;
}

export interface UnifiedUsageLedgerEntry extends UnifiedUsageAttribution {
  id: string;
  ts: string;
  source: UnifiedUsageEntrySource;
  nativeOrigin?: "runtime" | "offline";
  protocol?: GatewayProtocol;
  model: string;
  billing?: "api" | "subscription";
  priceSource?: UnifiedUsagePriceSource;
  unpricedRequests?: number;
  httpStatus?: number;
  error: boolean;
  errorKind?: UnifiedUsageErrorKind;
  errorCode?: string;
  failoverAttempts?: number;
  failoverSaved?: boolean;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  visibleOutputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  cacheSavedUsd?: number | null;
  ttftMs?: number;
  durationMs?: number;
  tps?: number;
}

export interface UnifiedUsageLedgerResult {
  totalMatched: number;
  entries: UnifiedUsageLedgerEntry[];
  series: UnifiedUsageSeriesPoint[];
  gatewayAvailable: boolean;
}

type UsageHistogram = Record<number, [count: number, sum: number]>;

/** Priced gateway counters before grouping, with histograms for computing merged percentiles. */
export interface GatewayUsageFeedBucket extends UnifiedUsageAttribution {
  date: string;
  hour?: number;
  source: "gateway";
  gatewayId: string;
  model: string;
  billing?: "api" | "subscription";
  priceSource: UnifiedUsagePriceSource;
  estimatedCostUsd: number | null;
  cacheSavedUsd: number | null;
  unpricedRequests: number;
  requests: number;
  errors: number;
  failoverSaves: number;
  usageKnownRequests: number;
  usageUnknownRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  hasCacheRead?: true;
  hasCacheWrite?: true;
  tpsCount: number;
  tpsSum: number;
  errorBreakdown?: Partial<UnifiedUsageErrorBreakdown>;
  ttftHist?: UsageHistogram;
  durHist?: UsageHistogram;
  tpsHist?: UsageHistogram;
}

export interface GatewayUsageFeed {
  buckets: GatewayUsageFeedBucket[];
  recentLedger: Array<UnifiedUsageLedgerEntry & { source: "gateway" }>;
  dayHours: Record<string, Record<string, Partial<Record<number, [tokens: number, requests: number]>>>>;
  gatewayNames: Record<string, string>;
  earliestGatewayBucketMs?: number;
  updatedAt?: string;
  customRules?: CustomModelPriceRule[];
}
