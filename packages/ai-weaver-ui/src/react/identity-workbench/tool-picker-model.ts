import { resolveAccountEngineName } from "../account-auth-dialog.js";
import type { IdentityToolSummary } from "./model.js";

export type ToolPickerCategory = "combination" | "skill" | "mcp" | "all";

export const HIKOO_MANAGED_SOURCE_KEY = "__hikoo__";
export const TOOL_TAG_COLLAPSE_LIMIT = 10;

export interface ResolvedToolSource {
  key: string;
  label: string;
  isNative: boolean;
  targetId?: string;
  harnessId?: string;
}

export interface ToolCategoryCounts {
  combination: number;
  skill: number;
  mcp: number;
  all: number;
}

export interface ToolTagFacet {
  tag: string;
  count: number;
}

export interface ToolSourceFacet {
  key: string;
  label: string;
  isNative: boolean;
  count: number;
}

export interface ToolSourceGroup {
  sourceKey: string;
  sourceLabel: string;
  isNative: boolean;
  items: IdentityToolSummary[];
  selectedCount: number;
}

export interface ToolPickerViewSection {
  kind: "combination" | "skill" | "mcp";
  totalCount: number;
  selectedCount: number;
  items: IdentityToolSummary[];
  sourceGroups: ToolSourceGroup[];
}

export interface FilterToolPickerParams {
  tools: readonly IdentityToolSummary[];
  category: ToolPickerCategory;
  query: string;
  selectedTags: readonly string[];
  selectedSources: readonly string[];
  selectedToolKeys: ReadonlySet<string>;
  hikooLabel: string;
}

export interface FilterToolPickerResult {
  sections: ToolPickerViewSection[];
  totalMatched: number;
  totalMatchedAllCategories: number;
}

export function identityToolKey(tool: Pick<IdentityToolSummary, "kind" | "id">): string {
  return `${tool.kind}:${tool.id}`;
}

export function collectToolTags(tool: Pick<IdentityToolSummary, "tags" | "userTags">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const append = (list?: readonly string[]) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const norm = trimmed.toLocaleLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push(trimmed);
    }
  };
  append(tool.userTags);
  append(tool.tags);
  return out;
}

export function resolveToolSource(
  tool: Pick<IdentityToolSummary, "kind" | "harnessSource">,
  hikooLabel: string,
): ResolvedToolSource {
  if (tool.kind === "combination") {
    return { key: HIKOO_MANAGED_SOURCE_KEY, label: hikooLabel, isNative: false };
  }
  const src = tool.harnessSource;
  const targetId = src?.targetId?.trim() || "";
  const harnessId = src?.harnessId?.trim() || "";
  const rawDisplay = src?.displayName?.trim() || "";
  if (targetId || harnessId || rawDisplay) {
    const label =
      rawDisplay && rawDisplay !== targetId
        ? rawDisplay
        : targetId
          ? resolveAccountEngineName(targetId)
          : rawDisplay || harnessId;
    const keyToken = (targetId || harnessId || label).toLocaleLowerCase();
    return {
      key: `native:${keyToken}`,
      label,
      isNative: true,
      ...(targetId ? { targetId } : {}),
      ...(harnessId ? { harnessId } : {}),
    };
  }
  return { key: HIKOO_MANAGED_SOURCE_KEY, label: hikooLabel, isNative: false };
}

export function summarizeToolCounts(tools: readonly IdentityToolSummary[]): ToolCategoryCounts {
  let combination = 0;
  let skill = 0;
  let mcp = 0;
  for (const tool of tools) {
    if (tool.kind === "combination") combination += 1;
    else if (tool.kind === "skill") skill += 1;
    else if (tool.kind === "mcp") mcp += 1;
  }
  return { combination, skill, mcp, all: combination + skill + mcp };
}

export function resolveDefaultToolCategory(tools: readonly IdentityToolSummary[]): ToolPickerCategory {
  const counts = summarizeToolCounts(tools);
  if (counts.combination > 0) return "combination";
  if (counts.skill > 0) return "skill";
  if (counts.mcp > 0) return "mcp";
  return "combination";
}

export function collectToolTagFacets(tools: readonly IdentityToolSummary[]): ToolTagFacet[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const tool of tools) {
    const tags = collectToolTags(tool);
    for (const tag of tags) {
      const norm = tag.toLocaleLowerCase();
      const existing = counts.get(norm);
      if (existing) existing.count += 1;
      else counts.set(norm, { label: tag, count: 1 });
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    })
    .map((entry) => ({ tag: entry.label, count: entry.count }));
}

export function collectToolSourceFacets(
  tools: readonly IdentityToolSummary[],
  category: ToolPickerCategory,
  hikooLabel: string,
): ToolSourceFacet[] {
  if (category === "combination") return [];
  const buckets = new Map<string, ToolSourceFacet>();
  for (const tool of tools) {
    if (category === "skill" && tool.kind !== "skill") continue;
    if (category === "mcp" && tool.kind !== "mcp") continue;
    if (category === "all" && tool.kind === "combination") continue;
    const src = resolveToolSource(tool, hikooLabel);
    const existing = buckets.get(src.key);
    if (existing) existing.count += 1;
    else buckets.set(src.key, { key: src.key, label: src.label, isNative: src.isNative, count: 1 });
  }
  return Array.from(buckets.values()).sort((a, b) => {
    if (a.key === HIKOO_MANAGED_SOURCE_KEY && b.key !== HIKOO_MANAGED_SOURCE_KEY) return -1;
    if (b.key === HIKOO_MANAGED_SOURCE_KEY && a.key !== HIKOO_MANAGED_SOURCE_KEY) return 1;
    if (b.count !== a.count) return b.count - a.count;
    return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  });
}

function sortToolsStable(items: readonly IdentityToolSummary[]): IdentityToolSummary[] {
  return [...items].sort((a, b) => {
    const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    if (byName !== 0) return byName;
    return a.id.localeCompare(b.id, undefined, { sensitivity: "base" });
  });
}

function groupBySource(
  items: readonly IdentityToolSummary[],
  selectedToolKeys: ReadonlySet<string>,
  hikooLabel: string,
): ToolSourceGroup[] {
  const bySource = new Map<string, { label: string; isNative: boolean; items: IdentityToolSummary[] }>();
  for (const item of items) {
    const src = resolveToolSource(item, hikooLabel);
    const bucket = bySource.get(src.key);
    if (bucket) bucket.items.push(item);
    else bySource.set(src.key, { label: src.label, isNative: src.isNative, items: [item] });
  }
  return Array.from(bySource.entries())
    .sort(([keyA, a], [keyB, b]) => {
      if (keyA === HIKOO_MANAGED_SOURCE_KEY && keyB !== HIKOO_MANAGED_SOURCE_KEY) return -1;
      if (keyB === HIKOO_MANAGED_SOURCE_KEY && keyA !== HIKOO_MANAGED_SOURCE_KEY) return 1;
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    })
    .map(([sourceKey, group]) => {
      const sorted = sortToolsStable(group.items);
      let selectedCount = 0;
      for (const item of sorted) {
        if (selectedToolKeys.has(identityToolKey(item))) selectedCount += 1;
      }
      return {
        sourceKey,
        sourceLabel: group.label,
        isNative: group.isNative,
        items: sorted,
        selectedCount,
      };
    });
}

export function filterAndGroupTools(params: FilterToolPickerParams): FilterToolPickerResult {
  const { tools, category, query, selectedTags, selectedSources, selectedToolKeys, hikooLabel } = params;
  const q = query.trim().toLocaleLowerCase();
  const tagSet = selectedTags.length > 0 ? new Set(selectedTags.map((t) => t.trim().toLocaleLowerCase())) : null;
  const sourceSet = selectedSources.length > 0 ? new Set(selectedSources) : null;

  const matchesBaseFilters = (tool: IdentityToolSummary, applySourceFilter: boolean): boolean => {
    const tags = collectToolTags(tool);
    if (tagSet) {
      let hasTag = false;
      for (const tag of tags) {
        if (tagSet.has(tag.toLocaleLowerCase())) {
          hasTag = true;
          break;
        }
      }
      if (!hasTag) return false;
    }

    const src = resolveToolSource(tool, hikooLabel);
    if (applySourceFilter && sourceSet && !sourceSet.has(src.key)) {
      return false;
    }

    if (q) {
      const haystack = [
        tool.name,
        tool.id,
        tool.kind,
        tool.description ?? "",
        src.label,
        src.targetId ?? "",
        ...tags,
      ]
        .join(" ")
        .toLocaleLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  };

  const allCategoryBuckets: Record<"combination" | "skill" | "mcp", IdentityToolSummary[]> = {
    combination: [],
    skill: [],
    mcp: [],
  };

  for (const tool of tools) {
    const applySource = category !== "combination" && tool.kind !== "combination";
    if (matchesBaseFilters(tool, applySource)) {
      allCategoryBuckets[tool.kind].push(tool);
    }
  }

  // When filtering by source in "all" view, combinations only remain if Hikoo-managed is in the source selection.
  if (category === "all" && sourceSet && !sourceSet.has(HIKOO_MANAGED_SOURCE_KEY)) {
    allCategoryBuckets.combination = [];
  }

  const totalMatchedAllCategories =
    allCategoryBuckets.combination.length + allCategoryBuckets.skill.length + allCategoryBuckets.mcp.length;

  const visibleKinds: ReadonlyArray<"combination" | "skill" | "mcp"> =
    category === "all" ? ["combination", "skill", "mcp"] : [category];

  const sections: ToolPickerViewSection[] = [];
  let totalMatched = 0;

  for (const kind of visibleKinds) {
    const rawItems = allCategoryBuckets[kind];
    if (rawItems.length === 0) continue;
    const sortedItems = sortToolsStable(rawItems);
    let selectedCount = 0;
    for (const item of sortedItems) {
      if (selectedToolKeys.has(identityToolKey(item))) selectedCount += 1;
    }
    const sourceGroups =
      kind === "combination" ? [] : groupBySource(sortedItems, selectedToolKeys, hikooLabel);
    sections.push({
      kind,
      totalCount: sortedItems.length,
      selectedCount,
      items: sortedItems,
      sourceGroups,
    });
    totalMatched += sortedItems.length;
  }

  return { sections, totalMatched, totalMatchedAllCategories };
}
