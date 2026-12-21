import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeEquivalentApiCost, DEFAULT_QUOTA_TOKEN_WEIGHTS, REFERENCE_MODEL_PRICES,
  resolveEffectiveModelPrice, resolveQuotaTierWeightProfile, resolveReferenceModelPrice,
} from "../dist/index.js";

test("text references match the most specific model and its provider, version and snapshot aliases", () => {
  for (const [model, pattern] of [
    ["models/OpenAI/GPT-5-4-2026-03-05", "gpt-5.4"],
    ["openai/gpt-5-mini", "gpt-5-mini"],
    ["o3-mini-2025-01-31", "o3-mini"],
    ["anthropic/claude-opus-4.6@latest", "claude-opus-4-6"],
    ["claude-opus-4-20250514", "claude-opus-4"],
    ["models/gemini-2-5-flash-lite", "gemini-2.5-flash-lite"],
    ["qwen3-coder-plus", "qwen3-coder"],
    ["moonshot/kimi-k2-5", "kimi-k2.5"],
    ["glm-4.5-air", "glm-4.5-air"],
  ]) assert.equal(resolveReferenceModelPrice(model)?.pattern, pattern);
  assert.equal(resolveReferenceModelPrice("unmapped", "deepseek/deepseek-r1")?.pattern, "deepseek-r1");
  assert.equal(resolveReferenceModelPrice("gpt-50"), undefined);
  for (const preset of REFERENCE_MODEL_PRICES) assert.equal(resolveReferenceModelPrice(preset.pattern), preset);
});

test("custom overrides free and native in scope order, then built-in prices and unknown costs", () => {
  const rates = { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5, cacheWritePerM: 2.5 };
  const request = { gatewayId: "gateway", model: "Alias", upstreamModel: "gpt-5", isLocalFree: true, hasNativeCost: true };
  const rules = [
    { gatewayId: "gateway", model: "ALIAS" }, { gatewayId: "gateway", model: "gpt-5" },
    { gatewayId: "gateway" }, { model: "alias" }, { model: "gpt-5" },
  ].map((scope, index) => ({ ...rates, ...scope, id: String(index) }));
  for (const [index, rule] of rules.entries()) {
    assert.deepEqual(resolveEffectiveModelPrice(request, rules.slice(index)), { price: rule, priceSource: "custom" });
  }
  const free = resolveEffectiveModelPrice(request);
  assert.deepEqual([free.priceSource, free.price.inputPerM], ["ollama-free", 0]);
  assert.deepEqual(resolveEffectiveModelPrice({ ...request, isLocalFree: false }), { price: null, priceSource: "native" });
  assert.equal(resolveEffectiveModelPrice({ model: "gpt-5" }).priceSource, "default");
  assert.deepEqual(resolveEffectiveModelPrice({ model: "unknown" }), { price: null, priceSource: "unpriced" });
  assert.deepEqual(computeEquivalentApiCost({
    inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 400_000, cacheWriteTokens: 200_000,
  }, rates), { estimatedCostUsd: 9.5, cacheSavedUsd: 0.6 });
  assert.equal(computeEquivalentApiCost({ inputTokens: 1, outputTokens: 0 }, rates).cacheSavedUsd, null);
  assert.equal(computeEquivalentApiCost({ inputTokens: 1, outputTokens: 0, cacheReadTokens: 0 }, rates).cacheSavedUsd, 0);
});

test("Claude long-context suffix uses the same reference and keeps custom model rules exact", () => {
  const model = "anthropic/claude-opus-4-6[1m]";
  for (const name of [model, "models/ANTHROPIC/CLAUDE-OPUS-4.6[1M]"]) {
    const { pattern, inputPerM, outputPerM } = resolveReferenceModelPrice(name);
    assert.deepEqual([pattern, inputPerM, outputPerM], ["claude-opus-4-6", 5, 25]);
  }
  const rule = { id: "long-context", model, inputPerM: 10, outputPerM: 50, cacheReadPerM: 1, cacheWritePerM: 12.5 };
  assert.equal(resolveEffectiveModelPrice({ model }, [rule]).priceSource, "custom");
  assert.equal(resolveEffectiveModelPrice({ model: "anthropic/claude-opus-4-6" }, [rule]).priceSource, "default");
});

test("dimensionless quota tier weights never fabricate USD prices for unpriced models", () => {
  assert.deepEqual(DEFAULT_QUOTA_TOKEN_WEIGHTS, { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1, cacheWritePerM: 1.25 });
  for (const unpriced of [
    "gemini-4-neon-xhigh", "gemini-4-carbon-high", "gemini-4-argon-high", "gemini-helium-low", "claude-opus-5-5-high",
  ]) {
    assert.deepEqual(resolveEffectiveModelPrice({ model: unpriced }), { price: null, priceSource: "unpriced" });
  }
  assert.deepEqual(resolveQuotaTierWeightProfile("claude-opus-5-5-high"), { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25 });
  assert.deepEqual(resolveQuotaTierWeightProfile("claude-sonnet-5"), { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 });
  assert.deepEqual(resolveQuotaTierWeightProfile("claude-haiku-5"), { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1, cacheWritePerM: 1.25 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gemini-helium-low"), { inputPerM: 0.25, outputPerM: 1.5, cacheReadPerM: 0.025, cacheWritePerM: 0.25 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gemini-4-flash-lite"), { inputPerM: 0.25, outputPerM: 1.5, cacheReadPerM: 0.025, cacheWritePerM: 0.25 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gemini-4-flash"), { inputPerM: 0.5, outputPerM: 3, cacheReadPerM: 0.05, cacheWritePerM: 0.5 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gemini-4-carbon-high"), { inputPerM: 2, outputPerM: 12, cacheReadPerM: 0.2, cacheWritePerM: 2 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gemini-4-neon-xhigh"), { inputPerM: 2, outputPerM: 12, cacheReadPerM: 0.2, cacheWritePerM: 2 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gemini-4-argon-high"), { inputPerM: 2, outputPerM: 12, cacheReadPerM: 0.2, cacheWritePerM: 2 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gpt-6-nano"), { inputPerM: 0.05, outputPerM: 0.4, cacheReadPerM: 0.005, cacheWritePerM: 0.05 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gpt-6-mini"), { inputPerM: 0.25, outputPerM: 2, cacheReadPerM: 0.025, cacheWritePerM: 0.25 });
  assert.deepEqual(resolveQuotaTierWeightProfile("gpt-6"), { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 });
  assert.deepEqual(resolveEffectiveModelPrice({ model: "gpt-6" }), { price: null, priceSource: "unpriced" });
  assert.deepEqual(resolveQuotaTierWeightProfile("codex-spark"), { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 });
  assert.deepEqual(resolveQuotaTierWeightProfile("claude-sonnet-4-6"), { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 });
  assert.equal(resolveQuotaTierWeightProfile("gpt-5", undefined, { isLocalFree: true }), undefined);
  assert.equal(resolveQuotaTierWeightProfile("unknown"), undefined);
  assert.equal(resolveQuotaTierWeightProfile("(unknown)"), undefined);
});
