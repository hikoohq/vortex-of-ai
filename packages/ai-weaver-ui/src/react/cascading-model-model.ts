import { formatContextWindowTokens } from "@hikoo-core/ai-law-contracts";
import { cmodelTr } from "./cascading-model-messages.js";
import {
  GATEWAY_PROTOCOL_SHORT,
  formatGatewayProtocolsShort,
  type ModelCandidateItem,
} from "./model-effort-model.js";

export interface CascadingModelOption {
  id: string;
  label?: string;
  /** Provider or model family used for the left-column cascade. */
  group?: string;
  description?: string;
  reasoningEfforts?: readonly string[];
  contextLength?: number;
  isDefault?: boolean;
  recommended?: boolean;
  disabled?: boolean;
}

export interface NormalizedCascadingModelOption extends CascadingModelOption {
  resolvedGroup: string;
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
  /** True when only one group exists, so the UI degrades cleanly to a single column. */
  singleColumn: boolean;
}

const KNOWN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  claude: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  gemini: "Google",
  vertex: "Google",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  alibaba: "Qwen",
  dashscope: "Qwen",
  xai: "xAI",
  "x-ai": "xAI",
  grok: "xAI",
  moonshot: "Moonshot",
  moonshotai: "Moonshot",
  kimi: "Moonshot",
  zhipu: "GLM",
  zai: "GLM",
  "z-ai": "GLM",
  glm: "GLM",
  minimax: "MiniMax",
  meta: "Meta",
  "meta-llama": "Meta",
  mistral: "Mistral",
  mistralai: "Mistral",
  cohere: "Cohere",
  perplexity: "Perplexity",
  bytedance: "ByteDance",
  volcengine: "ByteDance",
  doubao: "ByteDance",
  tencent: "Tencent",
  hunyuan: "Tencent",
  baidu: "Baidu",
  stepfun: "StepFun",
  "01-ai": "01.AI",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  vllm: "vLLM",
  openrouter: "OpenRouter",
  azure: "Azure OpenAI",
  bedrock: "AWS Bedrock",
  amazon: "Amazon",
  nvidia: "NVIDIA",
  microsoft: "Microsoft",
  github: "GitHub",
  copilot: "GitHub Copilot",
};

const MODEL_PREFIX_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:claude|anthropic)[-_./:\s]/i, "Anthropic"],
  [/^(?:claude)$/i, "Anthropic"],
  [/^(?:gpt|chatgpt|codex|o[134](?:[-_.]|$)|davinci|text-embedding)/i, "OpenAI"],
  [/^(?:gemini|gemma|learnlm|imagen|veo)/i, "Google"],
  [/^(?:deepseek)/i, "DeepSeek"],
  [/^(?:qwen|qwq|qvq)/i, "Qwen"],
  [/^(?:grok)/i, "xAI"],
  [/^(?:kimi|moonshot)/i, "Moonshot"],
  [/^(?:glm|chatglm|codegeex)/i, "GLM"],
  [/^(?:minimax|abab)/i, "MiniMax"],
  [/^(?:llama|codellama)/i, "Meta"],
  [/^(?:mistral|mixtral|codestral|devstral|pixtral|ministral|magistral)/i, "Mistral"],
  [/^(?:doubao|seed[-_]|ep-)/i, "ByteDance"],
  [/^(?:hunyuan)/i, "Tencent"],
  [/^(?:ernie)/i, "Baidu"],
  [/^(?:step[-_])/i, "StepFun"],
  [/^(?:yi[-_])/i, "01.AI"],
  [/^(?:sonar|pplx)/i, "Perplexity"],
  [/^(?:command|c4ai)/i, "Cohere"],
  [/^(?:nova[-_]|titan[-_])/i, "Amazon"],
  [/^(?:phi[-_])/i, "Microsoft"],
  [/^(?:nemotron)/i, "NVIDIA"],
];

function prettifyProviderToken(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  if (KNOWN_PROVIDER_LABELS[lower]) return KNOWN_PROVIDER_LABELS[lower];
  return cleaned;
}

/**
 * Infers a clean provider or model-family group label from explicit `group` metadata,
 * slash-prefixed vendor namespaces (e.g. `anthropic/claude-sonnet-4`), or known model prefixes.
 */
export function inferModelGroup(id: string, explicitGroup?: string): string {
  const explicit = explicitGroup?.trim();
  if (explicit) return prettifyProviderToken(explicit);

  const trimmedId = id.trim();
  const slashIdx = trimmedId.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmedId.length - 1) {
    const prefix = trimmedId.slice(0, slashIdx).trim();
    if (prefix && !prefix.includes(" ")) {
      const normalized = KNOWN_PROVIDER_LABELS[prefix.toLowerCase()];
      if (normalized) return normalized;
      // Capitalize short ASCII vendor slugs like "fireworks" -> "Fireworks"
      if (/^[a-z][a-z0-9_-]{1,24}$/.test(prefix)) {
        return prefix.charAt(0).toUpperCase() + prefix.slice(1);
      }
      return prefix;
    }
  }

  for (const [pattern, family] of MODEL_PREFIX_FAMILIES) {
    if (pattern.test(trimmedId)) return family;
  }

  return cmodelTr("shared.cmodel.groupOther", "其他模型");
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
      resolvedGroup: inferModelGroup(id, item.group),
      ...(contextBadge ? { contextBadge } : {}),
    });
  }
  return out;
}

/**
 * Partitions normalized model options into ordered provider/family groups.
 * Automatically degrades to single-column mode when there is only 1 group (or empty).
 */
export function partitionCascadingModels(
  options: readonly CascadingModelOption[],
): CascadingModelPartition {
  const flat = normalizeCascadingModelOptions(options);
  if (flat.length === 0) {
    return { groups: [], flat: [], singleColumn: true };
  }
  const otherLabel = cmodelTr("shared.cmodel.groupOther", "其他模型");
  const otherKey = otherLabel.toLowerCase();
  const byKey = new Map<string, { label: string; items: NormalizedCascadingModelOption[] }>();
  const keyOrder: string[] = [];
  for (const item of flat) {
    const groupKey = item.resolvedGroup.toLowerCase();
    let bucket = byKey.get(groupKey);
    if (!bucket) {
      bucket = { label: item.resolvedGroup, items: [] };
      byKey.set(groupKey, bucket);
      keyOrder.push(groupKey);
    }
    bucket.items.push(item);
  }
  // Place fallback "Other Models" group at the end when mixed with named groups.
  const orderedKeys = [
    ...keyOrder.filter((key) => key !== otherKey),
    ...keyOrder.filter((key) => key === otherKey),
  ];
  const groups: CascadingModelGroup[] = orderedKeys.map((key) => {
    const bucket = byKey.get(key)!;
    return {
      id: key,
      label: bucket.label,
      items: bucket.items,
    };
  });
  const singleColumn = groups.length <= 1;
  return { groups, flat, singleColumn };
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

export type CascadingEnterAction =
  | { kind: "ignore" }
  | { kind: "select"; index: number }
  | { kind: "commit-custom"; value: string }
  | { kind: "close" }
  | { kind: "passthrough" };

export function resolveCascadingEnterAction(input: {
  isComposing: boolean;
  showMenu: boolean;
  activeIndex: number;
  visibleCount: number;
  allowCustom: boolean;
  trimmedValue: string;
  hasOnCommit: boolean;
}): CascadingEnterAction {
  if (input.isComposing) return { kind: "ignore" };
  if (input.showMenu && input.activeIndex >= 0 && input.activeIndex < input.visibleCount) {
    return { kind: "select", index: input.activeIndex };
  }
  if (input.allowCustom && input.trimmedValue && (input.showMenu || input.hasOnCommit)) {
    return { kind: "commit-custom", value: input.trimmedValue };
  }
  if (input.showMenu) {
    return { kind: "close" };
  }
  return { kind: "passthrough" };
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
    const group = item.resolvedGroup.toLowerCase();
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
      ...(item.reasoningEfforts?.length ? { reasoningEfforts: item.reasoningEfforts } : {}),
      ...(typeof contextLength === "number" && Number.isSafeInteger(contextLength) && contextLength > 0
        ? { contextLength }
        : {}),
      ...(defaultId && item.id === defaultId ? { isDefault: true } : {}),
      ...(item.recommended ? { recommended: true } : {}),
    };
  });
}
