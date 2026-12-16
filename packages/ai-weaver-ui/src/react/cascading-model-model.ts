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
  const needle = query.trim().toLowerCase();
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

    let score = 3;
    if (id === needle || label === needle) score = 0;
    else if (id.startsWith(needle) || label.startsWith(needle)) score = 1;
    else if (group.startsWith(needle) || id.includes(`/${needle}`) || id.includes(`-${needle}`)) score = 2;

    scored.push({ item, score, index: i });
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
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
