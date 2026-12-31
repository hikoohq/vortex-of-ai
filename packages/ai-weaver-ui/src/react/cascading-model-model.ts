import {
  formatContextWindowTokens,
  type HarnessModelCatalogGrouping,
  type HarnessesListModelsResult,
} from "@hikoo-core/ai-law-contracts";
import { cmodelTr } from "./cascading-model-messages.js";
import {
  GATEWAY_PROTOCOL_SHORT,
  formatGatewayProtocolsShort,
  resolveOptionReasoningEfforts,
  type ModelCandidateItem,
  type ModelEffortCapabilities,
} from "./model-effort-model.js";

export type CascadingModelGrouping = HarnessModelCatalogGrouping;
export type CascadingViewMode = "model-effort" | "provider-model" | "single";

export interface CascadingModelOption {
  id: string;
  label?: string;
  /** Explicit provider ID or name used for the provider column. */
  group?: string;
  description?: string;
  reasoningEfforts?: readonly string[];
  contextLength?: number;
  isDefault?: boolean;
  recommended?: boolean;
  disabled?: boolean;
}

export interface NormalizedCascadingModelOption extends CascadingModelOption {
  resolvedGroup?: string;
  contextBadge?: string;
}

export interface CascadingModelGroup {
  id: string;
  label: string;
  items: NormalizedCascadingModelOption[];
}

export interface CascadingModelPartition {
  groups: CascadingModelGroup[];
  flat: NormalizedCascadingModelOption[];
  providerGrouped: boolean;
}

export function normalizeCascadingModelOptions(
  options: readonly CascadingModelOption[],
): NormalizedCascadingModelOption[] {
  const seen = new Set<string>();
  const out: NormalizedCascadingModelOption[] = [];
  for (const item of options) {
    const id = item?.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const contextBadge =
      typeof item.contextLength === "number" && Number.isSafeInteger(item.contextLength) && item.contextLength > 0
        ? (formatContextWindowTokens(item.contextLength) ?? undefined)
        : undefined;
    out.push({
      ...item,
      id,
      ...(item.label?.trim() ? { label: item.label.trim() } : { label: undefined }),
      ...(item.description?.trim() ? { description: item.description.trim() } : { description: undefined }),
      resolvedGroup: item.group?.trim() || undefined,
      ...(contextBadge ? { contextBadge } : {}),
    });
  }
  return out;
}

export function partitionCascadingModels(
  options: readonly CascadingModelOption[],
  grouping: CascadingModelGrouping = "none",
): CascadingModelPartition {
  const flat = normalizeCascadingModelOptions(options);
  const ungroupedPartition: CascadingModelPartition = { groups: [], flat, providerGrouped: false };
  if (grouping !== "provider") return ungroupedPartition;

  const providers = new Map<string, CascadingModelGroup>();
  const ungrouped: NormalizedCascadingModelOption[] = [];
  for (const item of flat) {
    const label = item.resolvedGroup;
    if (!label) {
      ungrouped.push(item);
      continue;
    }
    const id = label.toLowerCase();
    const group = providers.get(id);
    if (group) group.items.push(item);
    else providers.set(id, { id, label, items: [item] });
  }
  if (providers.size < 2) return ungroupedPartition;

  const groups = [...providers.values()];
  if (ungrouped.length > 0) {
    const label = cmodelTr("shared.cmodel.groupOther", "其他模型");
    let id = label.toLowerCase();
    while (providers.has(id)) id += "-";
    groups.push({ id, label, items: ungrouped });
  }
  return { groups, flat, providerGrouped: true };
}

export function resolveCascadingViewMode(input: {
  partition: CascadingModelPartition;
  effortEnabled?: boolean;
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
  effortValue?: string;
}): CascadingViewMode {
  const { partition, discovered, capabilities } = input;
  if (partition.providerGrouped) return "provider-model";
  if (!input.effortEnabled) return "single";

  if (partition.flat.some((option) => resolveOptionReasoningEfforts({ option, discovered, capabilities }).mode === "select")) {
    return "model-effort";
  }
  const fallback = resolveOptionReasoningEfforts({ discovered, capabilities });
  if (partition.flat.length === 0 && fallback.mode === "select") return "model-effort";
  return input.effortValue?.trim() && fallback.mode !== "freeform" ? "model-effort" : "single";
}

/**
 * Resolves base harness defaults inherited by a derived identity.
 * Mirrors backend `resolveIdentity`: gateway-bound identities NEVER inherit
 * base Harness `defaultModel` or `defaultReasoningEffort`.
 */
export function resolveDerivedInheritedBaseDefaults(input: {
  supplyMode: "native" | "account" | "gateway";
  harnessDefaultModel?: string;
  harnessDefaultEffort?: string;
}): { inheritedBaseModel?: string; inheritedBaseEffort?: string } {
  if (input.supplyMode === "gateway") {
    return { inheritedBaseModel: undefined, inheritedBaseEffort: undefined };
  }
  return {
    inheritedBaseModel: input.harnessDefaultModel?.trim() || undefined,
    inheritedBaseEffort: input.harnessDefaultEffort?.trim() || undefined,
  };
}

/**
 * Flat multi-token fuzzy/substring search across id, label, group, and description.
 * Ranks exact & prefix matches ahead of word-boundary and general substring matches.
 */
export function filterCascadingModels(
  flat: readonly NormalizedCascadingModelOption[],
  query: string,
): NormalizedCascadingModelOption[] {
  const exactQuery = query.trim();
  const needle = exactQuery.toLowerCase();
  if (!needle) return [...flat];
  const tokens = needle.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: NormalizedCascadingModelOption; score: number; index: number }> = [];

  for (let i = 0; i < flat.length; i += 1) {
    const item = flat[i]!;
    const id = item.id.toLowerCase();
    const label = (item.label ?? "").toLowerCase();
    const group = item.resolvedGroup?.toLowerCase() ?? "";
    const desc = (item.description ?? "").toLowerCase();
    const haystack = `${id} ${label} ${group} ${desc}`;

    if (!tokens.every((token) => haystack.includes(token))) continue;

    let score = 5;
    if (item.id === exactQuery) score = 0;
    else if (id === needle) score = 1;
    else if (label === needle) score = 2;
    else if (id.startsWith(needle) || label.startsWith(needle)) score = 3;
    else if (group.startsWith(needle) || id.includes(`/${needle}`) || id.includes(`-${needle}`)) score = 4;

    scored.push({ item, score, index: i });
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

export type CascadingListSlot =
  | { readonly kind: "option"; readonly index: number }
  | { readonly kind: "custom" };

export type ResolvedCascadingTarget =
  | { kind: "option"; option: NormalizedCascadingModelOption; index: number }
  | { kind: "custom"; id: string }
  | { kind: "inherit"; id: string };

/**
 * Resolves the active/committable target for `CascadingModelSelect`:
 * - Explicit navigation (`activeSlot`) wins while still valid.
 * - Without explicit navigation during search: exact ID wins first; otherwise custom ID wins when
 *   `showCustomAction` is true; otherwise first enabled preset option.
 */
export function resolveCascadingTarget(input: {
  activeSlot: CascadingListSlot | null;
  visibleItems: readonly NormalizedCascadingModelOption[];
  isSearchMode: boolean;
  trimmedQuery: string;
  showCustomAction: boolean;
  highlightedModelId: string;
  trimmedValue: string;
  defaultModelHint?: string;
  flatCount: number;
  isEffortCascade: boolean;
}): ResolvedCascadingTarget | null {
  const {
    activeSlot,
    visibleItems,
    isSearchMode,
    trimmedQuery,
    showCustomAction,
    highlightedModelId,
    trimmedValue,
    defaultModelHint,
    flatCount,
    isEffortCascade,
  } = input;
  if (activeSlot?.kind === "custom" && showCustomAction) {
    return { kind: "custom", id: trimmedQuery };
  }
  const clampedActiveIndex =
    activeSlot?.kind === "option" && visibleItems.length > 0 && activeSlot.index >= 0
      ? Math.min(activeSlot.index, visibleItems.length - 1)
      : -1;
  if (clampedActiveIndex >= 0 && visibleItems[clampedActiveIndex]) {
    return { kind: "option", option: visibleItems[clampedActiveIndex]!, index: clampedActiveIndex };
  }
  if (isSearchMode) {
    const exactIdx = visibleItems.findIndex((opt) => opt.id === trimmedQuery);
    if (exactIdx >= 0) {
      return { kind: "option", option: visibleItems[exactIdx]!, index: exactIdx };
    }
    if (showCustomAction) {
      return { kind: "custom", id: trimmedQuery };
    }
    if (visibleItems.length > 0) {
      const firstEnabled = visibleItems.findIndex((opt) => !opt.disabled);
      const idx = firstEnabled >= 0 ? firstEnabled : 0;
      return { kind: "option", option: visibleItems[idx]!, index: idx };
    }
    return null;
  }
  if (visibleItems.length > 0) {
    if (highlightedModelId) {
      const idx = visibleItems.findIndex((opt) => opt.id === highlightedModelId);
      if (idx >= 0) return { kind: "option", option: visibleItems[idx]!, index: idx };
    }
    if (trimmedValue) {
      const idx = visibleItems.findIndex((opt) => opt.id === trimmedValue);
      if (idx >= 0) return { kind: "option", option: visibleItems[idx]!, index: idx };
    }
    const hint = defaultModelHint?.trim();
    if (hint) {
      const idx = visibleItems.findIndex((opt) => opt.id === hint);
      if (idx >= 0) return { kind: "option", option: visibleItems[idx]!, index: idx };
    }
    const firstEnabled = visibleItems.findIndex((opt) => !opt.disabled);
    const idx = firstEnabled >= 0 ? firstEnabled : 0;
    return { kind: "option", option: visibleItems[idx]!, index: idx };
  }
  if (flatCount === 0 && isEffortCascade) {
    return { kind: "inherit", id: trimmedValue };
  }
  return null;
}

/** Builds the unified keyboard-navigable list (enabled preset options + optional custom ID row). */
export function buildNavigableCascadingSlots(
  visibleItems: readonly NormalizedCascadingModelOption[],
  showCustomAction: boolean,
): CascadingListSlot[] {
  const slots: CascadingListSlot[] = [];
  for (let i = 0; i < visibleItems.length; i += 1) {
    if (!visibleItems[i]!.disabled) slots.push({ kind: "option", index: i });
  }
  if (showCustomAction) slots.push({ kind: "custom" });
  return slots;
}

/** Steps keyboard highlight forward/backward across enabled preset options and the custom ID row. */
export function stepCascadingListSlot(
  slots: readonly CascadingListSlot[],
  current: ResolvedCascadingTarget | null,
  step: 1 | -1,
): CascadingListSlot | null {
  if (slots.length === 0) return null;
  const curPos =
    current?.kind === "option"
      ? slots.findIndex((s) => s.kind === "option" && s.index === current.index)
      : current?.kind === "custom"
        ? slots.findIndex((s) => s.kind === "custom")
        : -1;
  const nextPos =
    curPos < 0
      ? (step > 0 ? 0 : slots.length - 1)
      : (curPos + step + slots.length) % slots.length;
  return slots[nextPos] ?? null;
}

/**
 * Converts existing `ModelCandidateItem[]` (from `useModelAndEffortData` / gateways)
 * into `CascadingModelOption[]` without duplicating metadata derivation.
 */
export function toCascadingModelOptions(
  candidates: readonly ModelCandidateItem[],
  defaultModelHint?: string,
): CascadingModelOption[] {
  const defaultId = defaultModelHint?.trim() ?? "";
  return candidates.map((item) => {
    const protoText = item.protocols?.length
      ? formatGatewayProtocolsShort(item.protocols)
      : item.protocol
        ? (GATEWAY_PROTOCOL_SHORT[item.protocol] ?? item.protocol)
        : "";
    const contextLength = item.contextLength ?? item.contextWindowTokens;
    return {
      id: item.id,
      ...(item.label && item.label !== item.id ? { label: item.label } : {}),
      ...(item.providerId ? { group: item.providerId } : {}),
      ...(protoText ? { description: protoText } : {}),
      ...(Array.isArray(item.reasoningEfforts) ? { reasoningEfforts: item.reasoningEfforts } : {}),
      ...(typeof contextLength === "number" && Number.isSafeInteger(contextLength) && contextLength > 0
        ? { contextLength }
        : {}),
      ...(defaultId && item.id === defaultId ? { isDefault: true } : {}),
      ...(item.recommended ? { recommended: true } : {}),
    };
  });
}
