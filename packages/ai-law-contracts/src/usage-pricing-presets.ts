import type { UnifiedUsagePriceSource } from "./usage.js";

export interface UsageModelPrice {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
}

export interface ReferenceModelPricePreset extends UsageModelPrice {
  pattern: string;
  label: string;
}

export interface CustomModelPriceRule extends UsageModelPrice {
  id: string;
  gatewayId?: string;
  model?: string;
  note?: string;
}

const price = (inputPerM: number, outputPerM: number, cacheReadPerM: number, cacheWritePerM = inputPerM): UsageModelPrice =>
  ({ inputPerM, outputPerM, cacheReadPerM, cacheWritePerM });
const preset = (pattern: string, label: string, inputPerM: number, outputPerM: number,
  cacheReadPerM: number, cacheWritePerM?: number): ReferenceModelPricePreset =>
  ({ pattern, label, ...price(inputPerM, outputPerM, cacheReadPerM, cacheWritePerM) });

// Standard text rates in USD per million tokens, including historical family references.
// Claude uses 5-minute cache writes. Tiered models use the shortest context tier.
export const REFERENCE_MODEL_PRICES: readonly ReferenceModelPricePreset[] = [
  preset("gpt-5-nano", "GPT-5 nano", 0.05, 0.4, 0.005),
  preset("gpt-5-mini", "GPT-5 mini", 0.25, 2, 0.025),
  preset("gpt-5-codex", "GPT-5 Codex", 1.25, 10, 0.125),
  preset("gpt-5.4", "GPT-5.4", 2.5, 15, 0.25),
  preset("gpt-5.3", "GPT-5.3 (Codex reference)", 1.75, 14, 0.175),
  preset("gpt-5.2", "GPT-5.2", 1.75, 14, 0.175),
  preset("gpt-5.1", "GPT-5.1", 1.25, 10, 0.125),
  preset("gpt-5", "GPT-5", 1.25, 10, 0.125),
  preset("gpt-4.1-nano", "GPT-4.1 nano", 0.1, 0.4, 0.025),
  preset("gpt-4.1-mini", "GPT-4.1 mini", 0.4, 1.6, 0.1),
  preset("gpt-4.1", "GPT-4.1", 2, 8, 0.5),
  preset("gpt-4o-mini", "GPT-4o mini", 0.15, 0.6, 0.075),
  preset("gpt-4o", "GPT-4o", 2.5, 10, 1.25),
  preset("o4-mini", "o4-mini", 1.1, 4.4, 0.275),
  preset("o3-mini", "o3-mini", 1.1, 4.4, 0.55),
  preset("o3", "o3", 2, 8, 0.5),
  preset("codex-mini", "Codex mini", 1.5, 6, 0.375),
  preset("claude-opus-4-6", "Claude Opus 4.6", 5, 25, 0.5, 6.25),
  preset("claude-opus-4-5", "Claude Opus 4.5", 5, 25, 0.5, 6.25),
  preset("claude-opus-4", "Claude Opus 4", 15, 75, 1.5, 18.75),
  preset("claude-sonnet-4-6", "Claude Sonnet 4.6", 3, 15, 0.3, 3.75),
  preset("claude-sonnet-4-5", "Claude Sonnet 4.5", 3, 15, 0.3, 3.75),
  preset("claude-sonnet-4", "Claude Sonnet 4", 3, 15, 0.3, 3.75),
  preset("claude-haiku-4-5", "Claude Haiku 4.5", 1, 5, 0.1, 1.25),
  preset("claude-haiku-4", "Claude Haiku 4 (4.5 reference)", 1, 5, 0.1, 1.25),
  preset("claude-3-5-sonnet", "Claude Sonnet 3.5", 3, 15, 0.3, 3.75),
  preset("claude-3-5-haiku", "Claude Haiku 3.5", 0.8, 4, 0.08, 1),
  preset("gemini-3.1-pro", "Gemini 3.1 Pro", 2, 12, 0.2),
  preset("gemini-3.1-flash", "Gemini 3.1 Flash (Flash-Lite reference)", 0.25, 1.5, 0.025),
  preset("gemini-3-pro", "Gemini 3 Pro", 2, 12, 0.2),
  preset("gemini-3-flash", "Gemini 3 Flash", 0.5, 3, 0.05),
  preset("gemini-3", "Gemini 3 (Pro reference)", 2, 12, 0.2),
  preset("gemini-2.5-pro", "Gemini 2.5 Pro", 1.25, 10, 0.125),
  preset("gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", 0.1, 0.4, 0.01),
  preset("gemini-2.5-flash", "Gemini 2.5 Flash", 0.3, 2.5, 0.03),
  preset("deepseek-reasoner", "DeepSeek Reasoner (Flash reference)", 0.15, 0.6, 0.003),
  preset("deepseek-r1", "DeepSeek R1", 0.55, 2.19, 0.14),
  preset("deepseek-chat", "DeepSeek Chat (Flash reference)", 0.15, 0.6, 0.003),
  preset("deepseek-v3", "DeepSeek V3", 0.27, 1.1, 0.07),
  preset("qwen3-coder", "Qwen3 Coder (Plus reference)", 1, 5, 0.2, 1.25),
  preset("qwen-coder", "Qwen Coder (Plus reference)", 1, 5, 0.2, 1.25),
  preset("qwen3", "Qwen3 (Max reference)", 1.2, 6, 0.24, 1.5),
  preset("kimi-k2.5", "Kimi K2.5", 0.6, 3, 0.1),
  preset("kimi-k2", "Kimi K2 (0905 reference)", 0.6, 2.5, 0.15),
  preset("minimax-m2", "MiniMax M2", 0.3, 1.2, 0.03, 0.375),
  preset("minimax-m1", "MiniMax M1", 0.4, 2.2, 0.4),
  preset("grok-4", "Grok 4", 3, 15, 0.75),
  preset("grok-3-mini", "Grok 3 mini", 0.3, 0.5, 0.075),
  preset("grok-3", "Grok 3", 3, 15, 0.75),
  preset("glm-4.6", "GLM-4.6", 0.6, 2.2, 0.11),
  preset("glm-4.5-air", "GLM-4.5 Air", 0.2, 1.1, 0.03),
  preset("glm-4.5", "GLM-4.5", 0.6, 2.2, 0.11),
].sort((a, b) => b.pattern.length - a.pattern.length);

const modelKey = (value?: string) => value?.trim().toLowerCase() || undefined;
const versionKey = (value: string) => value.replace(/(\d)\.(?=\d)/g, "$1-");
const referenceKeys = REFERENCE_MODEL_PRICES.map(row => ({ row, key: versionKey(row.pattern) }));
const zeroPrice = price(0, 0, 0);
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLocalUsageFree(
  { authMode, upstreamUrl }: { adapter?: string; authMode?: string; upstreamUrl?: string }, model?: string,
) {
  return authMode === "none" && upstreamUrl !== undefined && URL.canParse(upstreamUrl) &&
    loopbackHosts.has(new URL(upstreamUrl).hostname) && !/[:-]cloud$/i.test(model?.trim() ?? "");
}

export function resolveReferenceModelPrice(model?: string, upstreamModel?: string): ReferenceModelPricePreset | undefined {
  for (const candidate of [upstreamModel, model]) {
    const name = modelKey(candidate)?.split("/").at(-1);
    if (!name) continue;
    const normalized = versionKey(name.replace(/\[1m\]$/i, ""));
    const match = referenceKeys.find(({ key }) => normalized === key ||
      normalized.startsWith(key) && "-.@".includes(normalized[key.length] ?? ""));
    if (match) return match.row;
  }
}

export function resolveEffectiveModelPrice(
  { model, upstreamModel, gatewayId, isLocalFree, hasNativeCost }: {
    model?: string; upstreamModel?: string; gatewayId?: string; isLocalFree?: boolean; hasNativeCost?: boolean;
  }, customRules: readonly CustomModelPriceRule[] = [],
): { price: UsageModelPrice | null; priceSource: Exclude<UnifiedUsagePriceSource, "mixed" | "subscription"> } {
  const find = (id?: string, name?: string) => id || name ? customRules.find(rule =>
    rule.gatewayId === id && modelKey(rule.model) === name) : undefined;
  const name = modelKey(model), upstream = modelKey(upstreamModel);
  const custom = (gatewayId && name ? find(gatewayId, name) : undefined)
    ?? (gatewayId && upstream ? find(gatewayId, upstream) : undefined)
    ?? find(gatewayId) ?? find(undefined, name) ?? find(undefined, upstream);
  if (custom) return { price: custom, priceSource: "custom" };
  if (isLocalFree) return { price: zeroPrice, priceSource: "ollama-free" };
  if (hasNativeCost) return { price: null, priceSource: "native" };
  const reference = resolveReferenceModelPrice(model, upstreamModel);
  return { price: reference ?? null, priceSource: reference ? "default" : "unpriced" };
}

export function computeEquivalentApiCost(
  { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens = 0, hasCacheRead }: {
    inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; hasCacheRead?: boolean;
  }, { inputPerM, outputPerM, cacheReadPerM, cacheWritePerM }: UsageModelPrice,
): { estimatedCostUsd: number; cacheSavedUsd: number | null } {
  const reads = cacheReadTokens ?? 0;
  const fresh = Math.max(0, inputTokens - reads - cacheWriteTokens);
  return {
    estimatedCostUsd: (fresh * inputPerM + outputTokens * outputPerM + reads * cacheReadPerM + cacheWriteTokens * cacheWritePerM) / 1e6,
    cacheSavedUsd: (hasCacheRead ?? cacheReadTokens !== undefined) ? reads * Math.max(0, inputPerM - cacheReadPerM) / 1e6 : null,
  };
}

// Dimensionless relative weights for apportioning quota deltas when USD pricing is unavailable.
export const DEFAULT_QUOTA_TOKEN_WEIGHTS: Readonly<UsageModelPrice> = price(1, 5, 0.1, 1.25);

const QUOTA_TIER_WEIGHT_PROFILES = {
  claudeOpus: price(5, 25, 0.5, 6.25),
  claudeSonnet: price(3, 15, 0.3, 3.75),
  claudeHaiku: price(1, 5, 0.1, 1.25),
  geminiLite: price(0.25, 1.5, 0.025, 0.25),
  geminiFlash: price(0.5, 3, 0.05, 0.5),
  geminiFlagship: price(2, 12, 0.2, 2),
  openaiNano: price(0.05, 0.4, 0.005, 0.05),
  openaiMini: price(0.25, 2, 0.025, 0.25),
  openaiFlagship: price(1.25, 10, 0.125, 1.25),
} as const;

export function resolveQuotaTierWeightProfile(
  model?: string,
  upstreamModel?: string,
  options?: { gatewayId?: string; isLocalFree?: boolean; customRules?: readonly CustomModelPriceRule[] },
): UsageModelPrice | undefined {
  const effective = resolveEffectiveModelPrice({
    model,
    upstreamModel,
    gatewayId: options?.gatewayId,
    isLocalFree: options?.isLocalFree,
  }, options?.customRules);
  if (effective.price && effective.priceSource !== "ollama-free") {
    const { inputPerM, outputPerM, cacheReadPerM, cacheWritePerM } = effective.price;
    return price(inputPerM, outputPerM, cacheReadPerM, cacheWritePerM);
  }
  if (effective.priceSource === "ollama-free") return undefined;
  for (const candidate of [model, upstreamModel]) {
    const name = modelKey(candidate)?.split("/").at(-1);
    if (!name) continue;
    const normalized = versionKey(name.replace(/\[1m\]$/i, ""));
    if (normalized.startsWith("claude-")) {
      if (/(?:^|[^a-z0-9])opus(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.claudeOpus;
      if (/(?:^|[^a-z0-9])sonnet(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.claudeSonnet;
      if (/(?:^|[^a-z0-9])haiku(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.claudeHaiku;
      continue;
    }
    if (normalized.startsWith("gemini-")) {
      if (/(?:^|[^a-z0-9])(?:helium|flash-lite|lite)(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.geminiLite;
      if (/(?:^|[^a-z0-9])flash(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.geminiFlash;
      if (/(?:^|[^a-z0-9])(?:neon|carbon|hydrogen|argon|pro|ultra)(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.geminiFlagship;
      continue;
    }
    if (normalized.startsWith("gpt-")) {
      if (/(?:^|[^a-z0-9])nano(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.openaiNano;
      if (/(?:^|[^a-z0-9])mini(?:$|[^a-z0-9])/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.openaiMini;
      if (/^gpt-(?:[5-9]|\d{2})/.test(normalized)) return QUOTA_TIER_WEIGHT_PROFILES.openaiFlagship;
      continue;
    }
    if (normalized.startsWith("codex")) return QUOTA_TIER_WEIGHT_PROFILES.openaiFlagship;
  }
  return undefined;
}
