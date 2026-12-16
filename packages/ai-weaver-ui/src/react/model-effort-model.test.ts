import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HarnessesListModelsResult } from "@hikoo-core/ai-law-contracts";
import {
  buildGroupedGatewayOptions,
  CONTEXT_WINDOW_PRESETS,
  extractGatewayModelCandidates,
  formatGatewayProtocolsShort,
  getGatewayNativeProtocolsUi,
  isGatewayCompatibleWithProtocols,
  parseContextWindowTokensInput,
  resolveContextWindowFieldState,
  resolveModelCandidates,
  resolveModelCatalogGrouping,
  resolvePreferredGatewayDefaultModel,
  resolveReasoningEffortOptions,
  shouldProbeHarnessModels,
  toModelComboboxOptions,
} from "./model-effort-model.js";

describe("Phase 2B model and reasoningEffort linkage helpers", () => {
  it("extracts gateway models in gateway supply mode and ignores harness discovered models", () => {
    const gateway = {
      id: "gw-1",
      defaultModel: "claude-sonnet-4-5",
      virtualModels: [
        { id: "fast", displayName: "Fast Tier", exposed: true },
        { id: "hidden-internal", displayName: "Hidden", exposed: false },
      ],
      models: [
        { id: "claude-sonnet-4-5", label: "Sonnet" },
        { id: "claude-opus-4-1", label: "Opus" },
      ],
      routes: [
        { model: "deepseek-chat", enabled: true },
        { model: "disabled-route-model", enabled: false },
      ],
    };
    const discovered: HarnessesListModelsResult = {
      models: [{ id: "native-only-model" }],
      source: "cli",
    };

    const candidates = resolveModelCandidates({
      supplyMode: "gateway",
      gateway,
      discovered,
      modelOverride: true,
    });
    assert.deepEqual(
      candidates.map((m) => m.id),
      ["claude-sonnet-4-5", "fast", "claude-opus-4-1", "deepseek-chat"],
    );
    assert.equal(candidates[1]?.label, "Fast Tier");
    const combobox = toModelComboboxOptions(candidates, gateway.defaultModel);
    assert.equal(combobox[0]?.value, "claude-sonnet-4-5");
    assert.match(combobox[0]?.description ?? "", /默认|default/);
    assert.equal(extractGatewayModelCandidates(null).length, 0);
  });

  it("uses discovered models for native/account modes and degrades cleanly on degraded result", () => {
    const discovered: HarnessesListModelsResult = {
      models: [
        { id: "gpt-5.4", label: "GPT-5.4", providerId: "openai", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-5.4", label: "Duplicate" },
      ],
      reasoningEfforts: ["low", "medium", "high"],
      source: "protocol",
    };
    const candidates = resolveModelCandidates({
      supplyMode: "native",
      discovered,
      modelOverride: true,
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.id, "gpt-5.4");
    assert.deepEqual(candidates[0]?.reasoningEfforts, ["low", "medium", "high", "xhigh"]);

    const degraded = resolveModelCandidates({
      supplyMode: "account",
      discovered: { models: [], degraded: true },
      modelOverride: true,
    });
    assert.deepEqual(degraded, []);
  });

  it("uses declared engine grouping and groups gateway catalogs only across distinct providers", () => {
    const discovered: HarnessesListModelsResult = {
      grouping: "provider",
      models: [{ id: "one", providerId: "provider-one" }, { id: "two", providerId: "provider-two" }],
      source: "protocol",
    };
    assert.equal(resolveModelCatalogGrouping({ supplyMode: "native", discovered }), "provider");
    assert.equal(resolveModelCatalogGrouping({ supplyMode: "account", discovered: { ...discovered, grouping: undefined } }), "none");
    assert.equal(resolveModelCatalogGrouping({ supplyMode: "account", discovered: { models: [], degraded: true } }), "none");

    const gateway = {
      entryKind: "group" as const,
      defaultModel: "one",
      models: [
        { id: "one", providerId: "source-one", providerName: " Primary " },
        { id: "alias", providerName: "primary" },
        { id: "two", providerId: " source-two ", providerName: " " },
      ],
    };
    const candidates = resolveModelCandidates({ supplyMode: "gateway", gateway });
    assert.deepEqual(candidates.map(({ providerId }) => providerId), ["Primary", "primary", "source-two"]);
    assert.equal(resolveModelCatalogGrouping({ supplyMode: "gateway", gateway, candidates }), "provider");
    assert.equal(resolveModelCatalogGrouping({ supplyMode: "gateway", gateway, candidates: candidates.slice(0, 2) }), "none");
    assert.equal(resolveModelCatalogGrouping({ supplyMode: "gateway", gateway: { ...gateway, entryKind: "provider" }, candidates }), "none");
  });

  it("disables model and effort overrides when adapter modelOverride is false without losing saved value", () => {
    const candidates = resolveModelCandidates({
      supplyMode: "native",
      discovered: { models: [{ id: "should-ignore" }], source: "static" },
      modelOverride: false,
    });
    assert.deepEqual(candidates, []);

    const effort = resolveReasoningEffortOptions({
      model: "legacy-model",
      candidates: [],
      capabilities: { modelOverride: false, reasoningEfforts: ["high"] },
      currentValue: "high",
    });
    assert.equal(effort.mode, "unsupported");
    assert.equal(effort.disabled, true);
    assert.equal(effort.unsupportedCurrent, true);
    assert.deepEqual(effort.supported, []);
    assert.equal(effort.options.some((o) => o.value === "high"), true);
  });

  it("resolves reasoningEfforts by priority (model > discovered > capability), allows freeform when unknown, and disables when explicitly empty", () => {
    const discovered: HarnessesListModelsResult = {
      models: [
        { id: "o3", reasoningEfforts: ["low", "high"] },
        { id: "plain-model" },
      ],
      reasoningEfforts: ["low", "medium", "high"],
      source: "protocol",
    };
    const candidates = resolveModelCandidates({ supplyMode: "native", discovered, modelOverride: true });

    const byModel = resolveReasoningEffortOptions({
      model: "o3",
      candidates,
      discovered,
      capabilities: { modelOverride: true, reasoningEfforts: ["minimal"] },
      currentValue: "",
    });
    assert.equal(byModel.mode, "select");
    assert.deepEqual(byModel.supported, ["low", "high"]);
    assert.equal(byModel.disabled, false);

    const byDiscovered = resolveReasoningEffortOptions({
      model: "plain-model",
      candidates,
      discovered,
      capabilities: { modelOverride: true, reasoningEfforts: ["minimal"] },
      currentValue: "",
    });
    assert.equal(byDiscovered.mode, "select");
    assert.deepEqual(byDiscovered.supported, ["low", "medium", "high"]);

    const byCap = resolveReasoningEffortOptions({
      model: "custom-model",
      candidates: [],
      discovered: { models: [], degraded: true },
      capabilities: { modelOverride: true, reasoningEfforts: ["low", "max"] },
      currentValue: "",
    });
    assert.equal(byCap.mode, "select");
    assert.deepEqual(byCap.supported, ["low", "max"]);

    const unknownFreeform = resolveReasoningEffortOptions({
      model: "custom-model",
      candidates: [],
      discovered: { models: [], degraded: true },
      capabilities: { modelOverride: true },
      currentValue: "",
    });
    assert.equal(unknownFreeform.mode, "freeform");
    assert.deepEqual(unknownFreeform.supported, []);
    assert.equal(unknownFreeform.disabled, false);
    assert.equal(unknownFreeform.unsupportedCurrent, false);

    const explicitlyUnsupported = resolveReasoningEffortOptions({
      model: "custom-model",
      candidates: [],
      discovered: { models: [], degraded: true },
      capabilities: { modelOverride: true, reasoningEfforts: [] },
      currentValue: "",
    });
    assert.equal(explicitlyUnsupported.mode, "unsupported");
    assert.deepEqual(explicitlyUnsupported.supported, []);
    assert.equal(explicitlyUnsupported.disabled, true);
  });

  it("preserves out-of-range saved reasoningEffort value when switching harness or model", () => {
    const state = resolveReasoningEffortOptions({
      model: "gpt-5",
      candidates: [],
      capabilities: { modelOverride: true, reasoningEfforts: ["low", "high"] },
      currentValue: "xhigh",
    });
    assert.equal(state.mode, "select");
    assert.equal(state.disabled, false);
    assert.equal(state.unsupportedCurrent, true);
    assert.equal(state.options.some((opt) => opt.value === "xhigh"), true);
    assert.equal(state.options[0]?.value, "");

    const legacyOnExplicitUnsupported = resolveReasoningEffortOptions({
      model: "",
      candidates: [],
      capabilities: { modelOverride: true, reasoningEfforts: [] },
      currentValue: "medium",
    });
    assert.equal(legacyOnExplicitUnsupported.mode, "unsupported");
    assert.equal(legacyOnExplicitUnsupported.disabled, false);
    assert.equal(legacyOnExplicitUnsupported.unsupportedCurrent, true);
    assert.deepEqual(
      legacyOnExplicitUnsupported.options.map((opt) => opt.value),
      ["", "medium"],
    );
  });

  it("offers clearing a saved effort on an unsupported model and stops at an empty catalog declaration", () => {
    const discovered: HarnessesListModelsResult = {
      models: [{ id: "claude-haiku", reasoningEfforts: [] }],
      reasoningEfforts: ["high"],
      source: "protocol",
    };
    const candidates = resolveModelCandidates({ supplyMode: "native", discovered });
    const capabilities = { reasoningEfforts: ["high"] };
    const modelEffort = resolveReasoningEffortOptions({
      model: "claude-haiku", currentValue: "high", candidates, discovered, capabilities,
    });
    assert.equal(modelEffort.mode, "unsupported");
    assert.equal(modelEffort.unsupportedCurrent, true);
    assert.equal(modelEffort.disabled, false);
    assert.deepEqual(modelEffort.supported, []);
    assert.deepEqual(modelEffort.options.map(({ value }) => value), ["", "high"]);

    const catalogEffort = resolveReasoningEffortOptions({
      model: "undeclared", candidates, discovered: { ...discovered, reasoningEfforts: [] }, capabilities,
    });
    assert.deepEqual(catalogEffort, {
      mode: "unsupported", supported: [], options: [], unsupportedCurrent: false, disabled: true,
    });
  });

  it("gates harness model probing strictly by supplyMode, capability, and required identifiers", () => {
    assert.equal(shouldProbeHarnessModels({ supplyMode: "native", harnessId: "codex", capabilities: { modelOverride: true } }), true);
    assert.equal(shouldProbeHarnessModels({ supplyMode: "account", harnessId: "codex", accountId: "acc-1", capabilities: { modelOverride: true } }), true);
    assert.equal(shouldProbeHarnessModels({ supplyMode: "account", harnessId: "codex", accountId: "", capabilities: { modelOverride: true } }), false);
    assert.equal(shouldProbeHarnessModels({ supplyMode: "gateway", harnessId: "codex", capabilities: { modelOverride: true } }), false);
    assert.equal(shouldProbeHarnessModels({ supplyMode: "native", harnessId: "workbuddy", capabilities: { modelOverride: false } }), false);
    assert.equal(shouldProbeHarnessModels({ supplyMode: "native", harnessId: "codex", readOnly: true }), false);
  });

  it("aggregates multi-protocol gateway models, prioritizes native harness protocol, and resolves per-protocol defaults", () => {
    const opencodeGo = {
      id: "opencode-go",
      protocol: "openai-chat" as const,
      defaultModel: "gpt-5.4",
      endpoints: {
        "openai-chat": { upstreamUrl: "https://opencode.ai/inference/go/openai/v1", defaultModel: "gpt-5.4", models: [{ id: "gpt-5.4" }] },
        "openai-responses": { upstreamUrl: "https://opencode.ai/inference/go/openai/v1", defaultModel: "gpt-5.4-codex", models: [{ id: "gpt-5.4-codex" }] },
        "anthropic-messages": { upstreamUrl: "https://opencode.ai/inference/go/anthropic/v1", defaultModel: "claude-sonnet-4-6", models: [{ id: "claude-sonnet-4-6" }, { id: "kimi-k2.5" }] },
      },
    };
    const enabled = getGatewayNativeProtocolsUi(opencodeGo);
    assert.deepEqual(enabled, ["openai-chat", "openai-responses", "anthropic-messages"]);
    assert.equal(formatGatewayProtocolsShort(enabled), "Chat · Responses · Anthropic");
    assert.equal(resolvePreferredGatewayDefaultModel(opencodeGo, ["anthropic-messages"]), "claude-sonnet-4-6");

    const claudeModels = extractGatewayModelCandidates(opencodeGo, ["anthropic-messages"]);
    assert.deepEqual(claudeModels.map((m) => m.id), ["claude-sonnet-4-6", "kimi-k2.5", "gpt-5.4", "gpt-5.4-codex"]);
    assert.equal(claudeModels[0]?.recommended, true);
    assert.equal(claudeModels[2]?.recommended, undefined);

    const options = toModelComboboxOptions(claudeModels, "claude-sonnet-4-6");
    assert.match(options[0]?.description ?? "", /Anthropic.*(推荐|recommended).*(默认|default)/);
    assert.equal(options[2]?.description, "Chat");
  });

  it("handles protocol-agnostic model groups, aggregatedModels, and 3-section grouped dropdown", () => {
    const customGroup = {
      id: "multi-group",
      name: "Multi Route Group",
      entryKind: "group" as const,
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"] as const,
      nativeProtocols: ["anthropic-messages", "openai-chat"] as const,
      routeCount: 2,
      virtualModelCount: 2,
      aggregatedModels: [
        { id: "deepseek-chat", providerId: "deepseek", providerName: "DeepSeek",
          contextLength: 131072, protocols: ["openai-chat"] as const },
        { id: "claude-sonnet-4-6", providerId: "anthropic", providerName: "Anthropic", displayName: "Sonnet 4.6",
          contextLength: 200000, protocols: ["anthropic-messages"] as const },
      ],
    };
    const defaultProvider = {
      id: "deepseek",
      name: "DeepSeek",
      entryKind: "provider" as const,
      protocol: "openai-chat" as const,
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"] as const,
      nativeProtocols: ["openai-chat"] as const,
      defaultModel: "deepseek-chat",
    };
    const externalGw = {
      id: "ext-chat",
      name: "External Chat",
      entryKind: "external" as const,
      protocol: "openai-chat" as const,
      protocols: ["openai-chat"] as const,
    };

    assert.equal(isGatewayCompatibleWithProtocols(customGroup, ["openai-responses"]), true);
    assert.equal(isGatewayCompatibleWithProtocols(defaultProvider, ["openai-responses"]), true);
    assert.equal(isGatewayCompatibleWithProtocols(externalGw, ["openai-responses"]), false);
    assert.equal(isGatewayCompatibleWithProtocols(customGroup, []), false);

    const models = extractGatewayModelCandidates(customGroup, ["anthropic-messages"]);
    assert.deepEqual(models.map((m) => m.id), ["claude-sonnet-4-6", "deepseek-chat"]);
    assert.deepEqual(models.map((m) => m.providerId), ["Anthropic", "DeepSeek"]);
    assert.equal(models[0]?.contextLength, 200000);
    assert.equal(models[0]?.recommended, true);
    assert.equal(models[1]?.contextLength, 131072);

    const grouped = buildGroupedGatewayOptions([externalGw, defaultProvider, customGroup], {
      supportedProtocols: ["anthropic-messages"],
    });
    assert.deepEqual(grouped.map((o) => o.value), ["multi-group", "deepseek", "ext-chat"]);
    assert.ok(grouped[0]?.group && grouped[1]?.group && grouped[2]?.group);
    assert.notEqual(grouped[0]?.group, grouped[1]?.group);
    assert.notEqual(grouped[1]?.group, grouped[2]?.group);

    // B02: Hidden/stale defaultModel must never leak into candidates or preferred default when authoritative catalog or virtualModels exist.
    const hiddenDefaultAgg = { ...customGroup, defaultModel: "hidden-old", aggregatedModels: [{ id: "public", protocols: ["openai-chat" as const], contextLength: 32768 }] };
    assert.deepEqual(extractGatewayModelCandidates(hiddenDefaultAgg).map((m) => m.id), ["public"]);
    assert.equal(resolvePreferredGatewayDefaultModel(hiddenDefaultAgg), "public");
    const allHiddenAgg = { ...customGroup, defaultModel: "hidden-old", aggregatedModels: [] as const };
    assert.deepEqual(extractGatewayModelCandidates(allHiddenAgg), []);
    assert.equal(resolvePreferredGatewayDefaultModel(allHiddenAgg), undefined);
  });

  it("parses contextWindowTokens presets/custom positive integers strictly and enforces honest capability gating", () => {
    assert.deepEqual(
      CONTEXT_WINDOW_PRESETS.map((p) => [p.label, p.tokens]),
      [
        ["128K", 128_000],
        ["200K", 200_000],
        ["256K", 256_000],
        ["512K", 512_000],
        ["1M", 1_000_000],
      ],
    );

    assert.deepEqual(parseContextWindowTokensInput(""), { kind: "empty" });
    assert.deepEqual(parseContextWindowTokensInput("   "), { kind: "empty" });
    assert.deepEqual(parseContextWindowTokensInput("200000"), { kind: "valid", tokens: 200_000 });
    assert.deepEqual(parseContextWindowTokensInput("1,000,000"), { kind: "valid", tokens: 1_000_000 });
    assert.deepEqual(parseContextWindowTokensInput("256_000"), { kind: "valid", tokens: 256_000 });
    assert.deepEqual(parseContextWindowTokensInput("128k"), { kind: "valid", tokens: 128_000 });
    assert.deepEqual(parseContextWindowTokensInput("1M"), { kind: "valid", tokens: 1_000_000 });
    assert.deepEqual(parseContextWindowTokensInput("512 K"), { kind: "valid", tokens: 512_000 });
    // Malformed separators, decimals, zero, negatives, and non-numeric strings are strictly rejected
    assert.deepEqual(parseContextWindowTokensInput("0"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("0K"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("-128000"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1,5M"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1,,0"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1,_2"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1,23"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1_000,000"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1.5m"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("204.8K"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("12.5"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("abc"), { kind: "invalid" });

    const supportedValid = resolveContextWindowFieldState({
      value: "1M",
      capabilities: { modelOverride: true, contextWindowOverride: true },
      inheritedTokens: 272_000,
    });
    assert.equal(supportedValid.supported, true);
    assert.equal(supportedValid.invalid, false);
    assert.equal(supportedValid.effectiveOverrideTokens, 1_000_000);
    assert.equal(supportedValid.inheritedTokens, 272_000);

    const supportedInvalid = resolveContextWindowFieldState({
      value: "0",
      capabilities: { modelOverride: true, contextWindowOverride: true },
    });
    assert.equal(supportedInvalid.invalid, true);
    assert.equal(supportedInvalid.effectiveOverrideTokens, undefined);

    const unsupported = resolveContextWindowFieldState({
      value: "1000000",
      capabilities: { modelOverride: true, contextWindowOverride: false },
      inheritedTokens: 200_000,
    });
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.invalid, false);
    assert.equal(unsupported.effectiveOverrideTokens, undefined);
  });
});
