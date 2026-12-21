import { tr } from "../../i18n.js";
import { isNativeHarnessAccountId } from "@hikoo-core/ai-law-contracts";
import { nativeHarnessAccountSlotLabel } from "../account-display.js";
import type {
  UnifiedUsageFilters,
  UnifiedUsageLedgerSortBy,
  UnifiedUsageRange,
  UnifiedUsageRow,
  UnifiedUsageRowSource,
  UnifiedUsageSourceFilter,
  UsageChartView,
  UsageDimensionGroupBy,
  UsagePerspective,
  UsagePerspectiveConfig,
} from "./types.js";
import { sourceTagLabel, targetLabel } from "./usage-format.js";

export const UNATTRIBUTED_SENTINEL = "__unattributed__" as const;

const PERSPECTIVE_CONFIGS: Readonly<Record<UsagePerspective, UsagePerspectiveConfig>> = {
  global: {
    defaultSource: "all",
    defaultGroupBy: "workspace",
    groupByOptions: ["workspace", "secretary", "member", "identity", "account", "provider", "target", "model", "source", "date"],
    chartViews: ["tokens", "cost", "cache", "requests"],
    filterFields: ["workspace", "secretary", "member", "identity", "account", "model", "target"],
    showSourceSwitcher: true,
    showCost: true,
    showPerf: false,
    showReliability: false,
  },
  "account-pool": {
    defaultSource: "account-pool",
    fixedSource: "account-pool",
    defaultGroupBy: "account",
    groupByOptions: ["account", "identity", "target", "model", "date"],
    chartViews: ["tokens", "cost", "cache", "requests"],
    filterFields: ["account", "identity", "target", "model"],
    showSourceSwitcher: false,
    showCost: true,
    showPerf: false,
    showReliability: false,
  },
  gateway: {
    defaultSource: "gateway",
    fixedSource: "gateway",
    defaultGroupBy: "model",
    groupByOptions: ["provider", "group", "model", "external-key", "target", "workspace", "member", "identity", "date"],
    chartViews: ["tokens", "cost", "cache", "requests", "perf"],
    filterFields: ["workspace", "identity", "model", "target"],
    showSourceSwitcher: false,
    showCost: true,
    showPerf: true,
    showReliability: true,
  },
};

export function getUsagePerspectiveConfig(perspective: UsagePerspective): UsagePerspectiveConfig {
  return PERSPECTIVE_CONFIGS[perspective];
}

export function encodeWorkspaceFilterValue(item: {
  workspaceId?: string;
  workspacePath?: string;
}): string {
  if (item.workspaceId === UNATTRIBUTED_SENTINEL || item.workspacePath === UNATTRIBUTED_SENTINEL) {
    return UNATTRIBUTED_SENTINEL;
  }
  if (item.workspaceId) return `ws:${item.workspaceId}`;
  if (item.workspacePath) return `path:${item.workspacePath}`;
  return UNATTRIBUTED_SENTINEL;
}

export function decodeWorkspaceFilterValue(
  value: string,
): Pick<UnifiedUsageFilters, "workspaceId" | "workspacePath"> {
  if (!value) return {};
  if (value === UNATTRIBUTED_SENTINEL) return { workspaceId: UNATTRIBUTED_SENTINEL };
  if (value.startsWith("ws:")) {
    const id = value.slice(3);
    return id ? { workspaceId: id } : {};
  }
  if (value.startsWith("path:")) {
    const p = value.slice(5);
    return p ? { workspacePath: p } : {};
  }
  return { workspaceId: value };
}

export function formatUsageRowDisplay(
  row: UnifiedUsageRow,
  groupBy: UsageDimensionGroupBy,
  activeFilters?: UnifiedUsageFilters,
): { primary: string; secondary?: string } {
  const unattributed = tr("shared.usage.unattributed", "未归因");
  if (groupBy === "target") {
    return { primary: targetLabel(row.targetId ?? row.key) };
  }
  if (groupBy === "source") {
    return { primary: sourceTagLabel((row.source || row.key) as UnifiedUsageRowSource) };
  }
  if (groupBy === "account") {
    const isUnattr =
      row.key === UNATTRIBUTED_SENTINEL ||
      row.accountId === UNATTRIBUTED_SENTINEL ||
      (!row.accountId && !row.accountLabel);
    if (isUnattr) return { primary: unattributed };
    if (isNativeHarnessAccountId(row.accountId)) return { primary: nativeHarnessAccountSlotLabel() };
    const primary = row.accountLabel || row.label || row.accountId || row.key;
    const secondary = row.accountId && row.accountId !== primary ? row.accountId : undefined;
    return { primary, secondary };
  }
  if (groupBy === "external-key") {
    const isUnattr =
      row.key === UNATTRIBUTED_SENTINEL ||
      row.externalKeyId === UNATTRIBUTED_SENTINEL ||
      (!row.externalKeyId && !row.externalKeyName);
    if (isUnattr) return { primary: unattributed };
    const primary = row.externalKeyName || row.label || row.externalKeyId || row.key;
    const secondary = row.externalKeyId && row.externalKeyId !== primary ? row.externalKeyId : undefined;
    return { primary, secondary };
  }
  if (groupBy === "provider") {
    const primary = row.label || row.key;
    const secondary = row.gatewayId && primary !== row.gatewayId ? row.gatewayId : undefined;
    return { primary, secondary };
  }
  if (groupBy === "workspace") {
    const isUnattr =
      row.key === UNATTRIBUTED_SENTINEL ||
      row.workspaceId === UNATTRIBUTED_SENTINEL ||
      (!row.workspaceId && !row.workspacePath && !row.workspaceName);
    if (isUnattr) return { primary: unattributed };
    const primary = row.workspaceName || row.label || row.workspaceId || row.workspacePath || row.key;
    const secondary =
      row.workspacePath && row.workspacePath !== primary
        ? row.workspacePath
        : row.workspaceId && row.workspaceId !== primary
          ? row.workspaceId
          : undefined;
    return { primary, secondary };
  }
  if (groupBy === "secretary") {
    const isUnattr =
      row.key === UNATTRIBUTED_SENTINEL ||
      row.secretaryId === UNATTRIBUTED_SENTINEL ||
      (!row.secretaryId && !row.secretaryName);
    if (isUnattr) return { primary: unattributed };
    const primary = row.secretaryName || row.label || row.secretaryId || row.key;
    const secondary = row.secretaryId && row.secretaryId !== primary ? row.secretaryId : undefined;
    return { primary, secondary };
  }
  if (groupBy === "identity") {
    const isUnattr =
      row.key === UNATTRIBUTED_SENTINEL ||
      row.identityId === UNATTRIBUTED_SENTINEL ||
      (!row.identityId && !row.identityName);
    if (isUnattr) return { primary: unattributed };
    const primary = row.identityName || row.label || row.identityId || row.key;
    return { primary };
  }
  if (groupBy === "member") {
    const memberPart =
      row.memberName && row.memberName !== UNATTRIBUTED_SENTINEL
        ? row.memberName
        : row.memberId && row.memberId !== UNATTRIBUTED_SENTINEL
          ? row.memberId
          : "";
    const identityPart =
      row.identityName && row.identityName !== UNATTRIBUTED_SENTINEL
        ? row.identityName
        : row.identityId && row.identityId !== UNATTRIBUTED_SENTINEL
          ? row.identityId
          : "";
    let primary: string;
    if (!memberPart && !identityPart) {
      primary = unattributed;
    } else if (memberPart && identityPart && memberPart !== identityPart) {
      primary = `${memberPart} · ${identityPart}`;
    } else {
      primary = memberPart || identityPart;
    }
    const workspaceFiltered = Boolean(activeFilters?.workspaceId || activeFilters?.workspacePath);
    const wsLabel =
      row.workspaceName && row.workspaceName !== UNATTRIBUTED_SENTINEL
        ? row.workspaceName
        : row.workspaceId && row.workspaceId !== UNATTRIBUTED_SENTINEL
          ? row.workspaceId
          : row.workspacePath && row.workspacePath !== UNATTRIBUTED_SENTINEL
            ? row.workspacePath
            : undefined;
    const secondary = !workspaceFiltered && wsLabel && wsLabel !== primary ? wsLabel : undefined;
    return { primary, secondary };
  }
  return { primary: row.label || row.key };
}

export function getUsageSourceOptions(): ReadonlyArray<{ value: UnifiedUsageSourceFilter; label: string }> {
  return [
    { value: "all", label: tr("shared.usage.src.all", "全部来源") },
    { value: "gateway", label: tr("shared.usage.src.gateway", "网关") },
    { value: "account-pool", label: tr("shared.usage.src.accountPool", "官方账号池") },
    { value: "native", label: tr("shared.usage.src.native", "本机原生") },
  ];
}

export function getUsageRangeOptions(): ReadonlyArray<{ value: UnifiedUsageRange; label: string }> {
  return [
    { value: "today", label: tr("shared.usage.range.today", "今日") },
    { value: "24h", label: tr("shared.usage.range.24h", "24小时") },
    { value: "7d", label: tr("shared.usage.range.7d", "7天") },
    { value: "30d", label: tr("shared.usage.range.30d", "30天") },
    { value: "90d", label: tr("shared.usage.range.90d", "90天") },
    { value: "custom", label: tr("shared.usage.range.custom", "自定义") },
  ];
}

function groupByMeta(value: UsageDimensionGroupBy): { value: UsageDimensionGroupBy; label: string; columnHeader: string } {
  switch (value) {
    case "workspace":
      return { value, label: tr("shared.usage.dim.workspace", "按项目组 / 工作区"), columnHeader: tr("shared.usage.col.workspace", "项目组 / 工作区") };
    case "secretary":
      return { value, label: tr("shared.usage.dim.secretary", "按秘书"), columnHeader: tr("shared.usage.col.secretary", "秘书") };
    case "member":
      return { value, label: tr("shared.usage.dim.member", "按成员"), columnHeader: tr("shared.usage.col.member", "成员 / 身份") };
    case "identity":
      return { value, label: tr("shared.usage.dim.identity", "按身份"), columnHeader: tr("shared.usage.col.identity", "身份") };
    case "account":
      return { value, label: tr("shared.usage.dim.account", "按官方账号"), columnHeader: tr("shared.usage.col.account", "官方账号") };
    case "target":
      return { value, label: tr("shared.usage.dim.target", "按引擎"), columnHeader: tr("shared.usage.col.target", "引擎") };
    case "model":
      return { value, label: tr("shared.usage.dim.model", "按模型"), columnHeader: tr("shared.usage.col.model", "模型") };
    case "source":
      return { value, label: tr("shared.usage.dim.source", "按来源"), columnHeader: tr("shared.usage.col.source", "来源") };
    case "provider":
      return { value, label: tr("shared.usage.dim.provider", "按供应商"), columnHeader: tr("shared.usage.col.provider", "供应商 / 来源") };
    case "group":
      return { value, label: tr("shared.usage.dim.group", "按模型组"), columnHeader: tr("shared.usage.col.group", "模型组") };
    case "external-key":
      return { value, label: tr("shared.usage.dim.externalKey", "按导出 Key"), columnHeader: tr("shared.usage.col.externalKey", "导出 Key") };
    case "date":
      return { value, label: tr("shared.usage.dim.date", "按日期"), columnHeader: tr("shared.usage.col.date", "日期") };
  }
}

export function getUsageGroupByOptions(
  perspective?: UsagePerspective,
): ReadonlyArray<{ value: UsageDimensionGroupBy; label: string; columnHeader: string }> {
  const dims: readonly UsageDimensionGroupBy[] = perspective
    ? PERSPECTIVE_CONFIGS[perspective].groupByOptions
    : ["workspace", "secretary", "member", "identity", "account", "target", "model", "source", "provider", "group", "external-key", "date"];
  return dims.map(groupByMeta);
}

export function getUsageChartViews(
  perspective?: UsagePerspective,
): ReadonlyArray<{ value: UsageChartView; label: string }> {
  const all: Record<UsageChartView, string> = {
    tokens: tr("shared.usage.chart.tokens", "Token 构成"),
    cost: tr("shared.usage.chart.cost", "费用"),
    cache: tr("shared.usage.chart.cache", "缓存命中"),
    requests: tr("shared.usage.chart.requests", "请求量"),
    perf: tr("shared.usage.chart.perf", "延迟 / 吞吐"),
  };
  const list: readonly UsageChartView[] = perspective
    ? PERSPECTIVE_CONFIGS[perspective].chartViews
    : ["tokens", "cost", "cache", "requests", "perf"];
  return list.map((value) => ({ value, label: all[value] }));
}

export function getLedgerSortOptions(
  perspective?: UsagePerspective,
): ReadonlyArray<{ value: UnifiedUsageLedgerSortBy; label: string }> {
  const cfg = perspective ? PERSPECTIVE_CONFIGS[perspective] : undefined;
  const items: Array<{ value: UnifiedUsageLedgerSortBy; label: string }> = [
    { value: "ts", label: tr("shared.usage.sort.ts", "按时间") },
    { value: "totalTokens", label: tr("shared.usage.sort.tokens", "按 Token") },
  ];
  if (!cfg || cfg.showCost) {
    items.push({ value: "estimatedCostUsd", label: tr("shared.usage.sort.cost", "按费用") });
  }
  if (!cfg || cfg.showPerf) {
    items.push(
      { value: "ttftMs", label: tr("shared.usage.sort.ttft", "按 TTFT") },
      { value: "durationMs", label: tr("shared.usage.sort.duration", "按耗时") },
      { value: "tps", label: tr("shared.usage.sort.tps", "按速度") },
    );
  }
  return items;
}

export function getWeekdayLabels(): readonly string[] {
  return [
    tr("shared.usage.weekday.0", "周一"),
    tr("shared.usage.weekday.1", "周二"),
    tr("shared.usage.weekday.2", "周三"),
    tr("shared.usage.weekday.3", "周四"),
    tr("shared.usage.weekday.4", "周五"),
    tr("shared.usage.weekday.5", "周六"),
    tr("shared.usage.weekday.6", "周日"),
  ];
}
