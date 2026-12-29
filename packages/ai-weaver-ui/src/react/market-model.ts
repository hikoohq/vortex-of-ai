import { formatMarketCategoryLabel } from "./dual-tag-fields.js";
import type { FilterField } from "./filter-bar.js";
import type { FilterState } from "./workbench-model.js";

export interface MarketRevocation {
  severity: "advisory" | "yank" | "critical";
  reason: string;
  fixedVersion?: string;
}

export function blocksMarketAdoption(severity?: MarketRevocation["severity"] | "clear"): boolean {
  return severity === "yank" || severity === "critical";
}

/** Only the fields used to render published directory entries. */
export interface MarketCatalogRow {
  id: string;
  version: string;
  commit_sha: string;
  type: string;
  name: string;
  summary: string;
  market_group?: string;
  source: string;
  owner_github?: string;
  categories?: readonly string[];
  tags?: readonly string[];
  dependency_lock?: readonly unknown[];
  revocation?: MarketRevocation;
  local_status?: "installed" | "updatable";
  local_copies?: number;
  card_profile?: {
    kind?: string; avatar?: string; identity_name?: string; soul_title?: string; soul_summary?: string;
    guidelines?: readonly string[]; member_count?: number; lead_name?: string; model_summary?: readonly string[]; patrol_enabled?: boolean;
  };
}

export interface MarketRows<T extends MarketCatalogRow = MarketCatalogRow> {
  items: readonly T[];
  releases?: readonly Pick<MarketCatalogRow, "id" | "version" | "commit_sha">[];
  taxonomy?: { officialCategories?: unknown };
}

export const marketTypeLabels: Record<string, string> = {
  system_plugin: "系统功能插件", skill: "Skill", mcp: "MCP", identity_template: "身份模板", group_template: "项目组模板",
  secretary_template: "秘书模板", provider_preset: "模型供应商预设", harness_adapter: "AI 引擎适配器", channel: "外部渠道",
};
const englishTypes: Record<string, string> = {
  system_plugin: "System plugin", skill: "Skill", mcp: "MCP", identity_template: "Identity template", group_template: "Group template",
  secretary_template: "Secretary template", provider_preset: "Provider preset", harness_adapter: "AI engine adapter", channel: "External channel",
};

const MARKET_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  extensions: ["扩展能力", "Extensions"],
  gear: ["工具与网关", "Tools & Gateways"],
  team: ["团队协作", "Team & Collaboration"],
  roles: ["身份与角色", "Identities & Roles"],
  installed: ["已安装", "Installed"],
  updatable: ["可更新", "Update available"],
  not_installed: ["未安装", "Not installed"],
  official: ["官方", "Official"],
  community: ["社区", "Community"],
  bundled: ["随壳内置", "Bundled"],
  available: ["待安装", "Available"],
  disabled: ["已停用", "Disabled"],
  error: ["加载异常", "Load error"],
};

export function marketTypeName(type: string, english = false): string {
  return (english ? englishTypes : marketTypeLabels)[type] ?? type;
}

export function formatMarketGroupLabel(group: string, english = false): string {
  const clean = group.trim().replace(/^group:/i, "");
  return MARKET_LABELS[clean.toLowerCase()]?.[english ? 1 : 0] ?? clean;
}

export function formatMarketTagLabel(raw: string, english = false): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^group:/i.test(trimmed)) return formatMarketGroupLabel(trimmed, english);
  const key = trimmed.replace(/^type:/i, "").toLowerCase();
  if (key in marketTypeLabels) return marketTypeName(key, english);
  return MARKET_LABELS[key]?.[english ? 1 : 0] ?? formatMarketCategoryLabel(trimmed);
}

const MARKET_TYPE_ORDER = ["identity_template", "secretary_template", "group_template", "skill", "mcp", "provider_preset", "channel", "harness_adapter"] as const;
const MARKET_INSTALL_ORDER = ["updatable", "installed", "not_installed"] as const;
const MARKET_FILTER_FIELD_ORDER = ["type", "install", "category", "tag", "source"] as const;

function values(item: MarketCatalogRow): Record<string, readonly string[]> {
  const install = item.local_status === "updatable" ? ["installed", "updatable"] : item.local_status === "installed" ? ["installed"] : ["not_installed"];
  return { group: item.market_group ? [item.market_group] : [], type: [item.type], install, category: item.categories ?? [], tag: item.tags ?? [], source: [item.source] };
}

export function formatGroupTemplateModelSummary(models: readonly string[] | undefined, en = false): string | undefined {
  const cleaned = (models ?? []).map(item => item.trim()).filter(Boolean);
  const tail = cleaned.length > 1 && /^\+\d+$/.test(cleaned[cleaned.length - 1]!) ? ` ${cleaned.pop()}` : "";
  return cleaned.length > 0 ? `${en ? "Models: " : "模型："}${cleaned.join(" / ")}${tail}` : undefined;
}

function matchesMarketQuery(item: MarketCatalogRow, options: Record<string, readonly string[]>, query: string): boolean {
  if (!query) return true;
  return [
    item.name, item.id, item.summary, item.owner_github, item.type,
    marketTypeName(item.type), marketTypeName(item.type, true),
    item.card_profile?.soul_title, item.card_profile?.soul_summary, item.card_profile?.lead_name,
    ...(item.card_profile?.guidelines ?? []), ...(item.card_profile?.model_summary ?? []),
    ...options.category, ...options.tag,
    ...options.tag.flatMap(t => [formatMarketTagLabel(t, false), formatMarketTagLabel(t, true)]),
  ].join(" ").toLocaleLowerCase().includes(query);
}

function filterMarketItemsExcluding<T extends MarketCatalogRow>(
  items: readonly T[],
  filter: FilterState | undefined,
  excludeField?: string,
  includeQuery = true,
): T[] {
  if (!filter) return [...items];
  const query = includeQuery ? filter.query.trim().toLocaleLowerCase() : "";
  const activeEntries = Object.entries(filter.values).filter(
    ([field, selected]) => field !== excludeField && selected.length > 0,
  );
  if (!query && activeEntries.length === 0) return [...items];
  return items.filter(item => {
    const options = values(item);
    return (
      activeEntries.every(([field, selected]) =>
        selected.some(value => options[field]?.includes(value)),
      ) && matchesMarketQuery(item, options, query)
    );
  });
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameFilterValues(
  a: Readonly<Record<string, readonly string[]>>,
  b: Readonly<Record<string, readonly string[]>>,
): boolean {
  const aKeys = Object.keys(a).filter(key => (a[key]?.length ?? 0) > 0);
  const bKeys = Object.keys(b).filter(key => (b[key]?.length ?? 0) > 0);
  return aKeys.length === bKeys.length && aKeys.every(key => sameStringList(a[key], b[key]));
}

export function marketFilters(
  catalog: MarketRows,
  quickField = "type",
  english = false,
  filter?: FilterState,
): FilterField[] {
  const fields: { id: string; label: string; hidden?: boolean; format?: (v: string) => string }[] = [
    { id: "group", label: english ? "Group" : "分组", hidden: true, format: v => formatMarketGroupLabel(v, english) },
    { id: "type", label: english ? "Type" : "资源类型", format: v => marketTypeName(v, english) },
    { id: "install", label: english ? "Status" : "安装状态", format: v => formatMarketTagLabel(v, english) },
    { id: "category", label: english ? "Category" : "分类", format: formatMarketCategoryLabel },
    { id: "tag", label: english ? "Tag" : "标签", format: v => formatMarketTagLabel(v, english) },
    { id: "source", label: english ? "Source" : "来源", format: v => formatMarketTagLabel(v, english) },
  ];
  const hasAnyInstalled = catalog.items.some(item => Boolean(item.local_status)) || Boolean(filter?.values.install?.length);
  const taxonomy = catalog.taxonomy?.officialCategories;
  const orderFor = (id: string, counts: Map<string, number>, keys: string[]) => {
    const pref = id === "type" ? MARKET_TYPE_ORDER
      : id === "install" ? MARKET_INSTALL_ORDER
      : id === "category" && Array.isArray(taxonomy) ? taxonomy.filter((v): v is string => typeof v === "string") : [];
    return pref.length > 0 ? [...new Set([...pref.filter(v => counts.has(v)), ...keys])] : keys;
  };
  return fields.map(({ id, label, hidden, format }) => {
    const counts = new Map<string, number>();
    for (const item of filterMarketItemsExcluding(catalog.items, filter, id, true)) {
      for (const value of new Set(values(item)[id])) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    for (const selectedValue of filter?.values[id] ?? []) {
      if (!counts.has(selectedValue)) counts.set(selectedValue, 0);
    }
    const ordered = orderFor(id, counts, [...counts.keys()]);
    return {
      id,
      label,
      multiple: true,
      quick: id === quickField,
      ...(hidden ? { hidden: true } : {}),
      options: ordered.map(value => ({ value, label: format ? format(value) : value, count: counts.get(value) })),
    };
  }).filter(field =>
    field.options.length > 0 &&
    (field.id !== "install" || hasAnyInstalled) &&
    (field.id !== "group" || Boolean(filter?.values.group?.length)),
  );
}

export function filterMarketItems<T extends MarketCatalogRow>(items: readonly T[], filter: FilterState): T[] {
  return filterMarketItemsExcluding(items, filter, undefined, true);
}

function keepValidFacets<T extends MarketCatalogRow>(
  items: readonly T[],
  source: Readonly<Record<string, readonly string[]>>,
  orderedFields: readonly string[],
  kept: Record<string, readonly string[]>,
): void {
  for (const field of orderedFields) {
    const selected = source[field];
    if (!selected?.length) continue;
    const candidates = filterMarketItemsExcluding(items, { query: "", values: kept }, undefined, false);
    const available = new Set<string>();
    for (const item of candidates) {
      for (const value of values(item)[field] ?? []) available.add(value);
    }
    const valid = selected.filter(value => available.has(value));
    if (valid.length > 0) kept[field] = valid;
  }
}

export function reconcileMarketFilter<T extends MarketCatalogRow>(
  items: readonly T[],
  previous: FilterState,
  next: FilterState,
): FilterState {
  const changedFields = [...new Set([...Object.keys(previous.values), ...Object.keys(next.values)])]
    .filter(field => !sameStringList(previous.values[field], next.values[field]));
  if (changedFields.length === 0) return next;
  const kept: Record<string, readonly string[]> = {};
  for (const field of changedFields) {
    if (next.values[field]?.length) kept[field] = [...next.values[field]];
  }
  const orderedOthers = [
    ...MARKET_FILTER_FIELD_ORDER.filter(f => !changedFields.includes(f)),
    ...Object.keys(next.values).filter(f => !changedFields.includes(f) && !(MARKET_FILTER_FIELD_ORDER as readonly string[]).includes(f)),
  ];
  keepValidFacets(items, next.values, orderedOthers, kept);
  return sameFilterValues(next.values, kept) ? next : { ...next, values: kept };
}

export function pruneStaleMarketFilter<T extends MarketCatalogRow>(
  items: readonly T[],
  filter: FilterState,
): FilterState {
  const entries = Object.entries(filter.values).filter(([, selected]) => selected.length > 0);
  if (entries.length === 0) return filter;
  const kept: Record<string, readonly string[]> = {};
  const orderedFields = [
    ...MARKET_FILTER_FIELD_ORDER,
    ...entries.map(([f]) => f).filter(f => !(MARKET_FILTER_FIELD_ORDER as readonly string[]).includes(f)),
  ];
  keepValidFacets(items, filter.values, orderedFields, kept);
  return sameFilterValues(filter.values, kept) ? filter : { ...filter, values: kept };
}

export function marketPin(item: Pick<MarketCatalogRow, "id" | "version" | "commit_sha">) {
  return { id: item.id, version: item.version, commit: item.commit_sha };
}

export function nextSelectionAfterCatalogRefresh(
  previous: { id: string; version: string; commit: string } | undefined,
  previousCatalog: { items: readonly Pick<MarketCatalogRow, "id" | "version" | "commit_sha">[] } | undefined,
  nextCatalog: {
    items: readonly Pick<MarketCatalogRow, "id" | "version" | "commit_sha">[];
    releases: readonly Pick<MarketCatalogRow, "id" | "version" | "commit_sha">[];
  },
  forceFollowLatest?: boolean,
): { id: string; version: string; commit: string } | undefined {
  if (!previous) return undefined;
  const matches = (row: Pick<MarketCatalogRow, "id" | "version" | "commit_sha">) =>
    row.id === previous.id && row.version === previous.version && row.commit_sha === previous.commit;
  const wasLatest = forceFollowLatest ?? (previousCatalog?.items.some(matches) ?? false);
  if (wasLatest) {
    const latestRow = nextCatalog.items.find(item => item.id === previous.id);
    if (latestRow) return marketPin(latestRow);
  }
  if (nextCatalog.items.some(matches) || nextCatalog.releases.some(matches)) return previous;
  return undefined;
}
