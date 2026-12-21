import type {
  UnifiedUsageFilters,
  UnifiedUsageLedgerQuery,
  UnifiedUsageLedgerSortBy,
  UnifiedUsageRange,
  UnifiedUsageRow,
  UnifiedUsageSourceFilter,
  UsageDimensionGroupBy,
} from "./types.js";
import { UNATTRIBUTED_SENTINEL } from "./usage-options.js";

export type UsageLedgerPreset = "all" | "top-tokens" | "slow-ttft" | "errors-failover";

export function buildUsageLedgerQuery(params: {
  row: UnifiedUsageRow;
  groupBy: UsageDimensionGroupBy;
  source: UnifiedUsageSourceFilter;
  range: UnifiedUsageRange;
  fromDate?: string;
  toDate?: string;
  scopedGatewayId?: string;
  filters?: UnifiedUsageFilters;
  preset: UsageLedgerPreset;
  sortBy: UnifiedUsageLedgerSortBy;
  limit?: number;
}): UnifiedUsageLedgerQuery {
  const {
    row,
    groupBy,
    source,
    range,
    fromDate,
    toDate,
    scopedGatewayId,
    filters,
    preset,
    sortBy,
    limit = 100,
  } = params;

  const query: UnifiedUsageLedgerQuery = {
    source,
    range,
    ...(range === "custom" && fromDate && toDate ? { fromDate, toDate } : {}),
    ...(scopedGatewayId ? { gatewayId: scopedGatewayId } : {}),
    ...(filters?.workspaceId ? { workspaceId: filters.workspaceId } : {}),
    ...(filters?.workspacePath ? { workspacePath: filters.workspacePath } : {}),
    ...(filters?.secretaryId ? { secretaryId: filters.secretaryId } : {}),
    ...(filters?.identityId ? { identityId: filters.identityId } : {}),
    ...(filters?.memberId ? { memberId: filters.memberId } : {}),
    ...(filters?.accountId ? { accountId: filters.accountId } : {}),
    ...(filters?.model ? { model: filters.model } : {}),
    ...(filters?.targetId ? { targetId: filters.targetId } : {}),
    ...(filters?.groupId ? { groupId: filters.groupId } : {}),
    ...(filters?.externalKeyId ? { externalKeyId: filters.externalKeyId } : {}),
    sortBy:
      preset === "top-tokens"
        ? "totalTokens"
        : preset === "slow-ttft"
          ? "ttftMs"
          : sortBy,
    sortDir: "desc",
    ...(preset !== "all" ? { preset } : {}),
    limit,
  };

  if (groupBy === "provider") {
    if (row.groupId) {
      query.groupId = row.groupId;
    } else if (scopedGatewayId && scopedGatewayId !== row.gatewayId && !query.groupId) {
      query.groupId = scopedGatewayId;
    }
    if (row.gatewayId) {
      query.gatewayId = row.gatewayId;
    } else {
      query.gatewayId = "";
      query.targetId = row.targetId ?? "";
    }
  } else if (groupBy === "group") {
    query.groupId = row.groupId ?? "";
  } else if (groupBy === "model") {
    query.model = row.model;
  } else if (groupBy === "target") {
    query.targetId = row.targetId ?? "";
  } else if (groupBy === "account") {
    query.accountId = row.accountId || UNATTRIBUTED_SENTINEL;
  } else if (groupBy === "external-key") {
    query.externalKeyId = row.externalKeyId || UNATTRIBUTED_SENTINEL;
  } else if (groupBy === "source") {
    if (row.source === "gateway" || row.source === "account-pool" || row.source === "native") {
      query.source = row.source;
    }
  } else if (groupBy === "workspace") {
    delete query.workspaceId;
    delete query.workspacePath;
    if (row.workspaceId) {
      query.workspaceId = row.workspaceId;
    } else if (row.workspacePath) {
      query.workspacePath = row.workspacePath;
    } else {
      query.workspaceId = UNATTRIBUTED_SENTINEL;
    }
  } else if (groupBy === "secretary") {
    query.secretaryId = row.secretaryId || UNATTRIBUTED_SENTINEL;
  } else if (groupBy === "identity") {
    query.identityId = row.identityId || UNATTRIBUTED_SENTINEL;
  } else if (groupBy === "member") {
    delete query.workspaceId;
    delete query.workspacePath;
    if (row.workspaceId) {
      query.workspaceId = row.workspaceId;
    } else if (row.workspacePath) {
      query.workspacePath = row.workspacePath;
    } else if (!filters?.workspaceId && !filters?.workspacePath) {
      query.workspaceId = UNATTRIBUTED_SENTINEL;
    } else if (filters?.workspaceId) {
      query.workspaceId = filters.workspaceId;
    } else if (filters?.workspacePath) {
      query.workspacePath = filters.workspacePath;
    }
    query.memberId = row.memberId || UNATTRIBUTED_SENTINEL;
    query.identityId = row.identityId || UNATTRIBUTED_SENTINEL;
  } else if (groupBy === "date") {
    query.date = row.date ?? row.key;
  }

  return query;
}
