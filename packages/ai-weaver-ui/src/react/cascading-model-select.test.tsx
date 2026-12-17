import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CascadingModelSelect,
  ModelEffortCascader,
  filterCascadingModels,
  normalizeCascadingModelOptions,
  partitionCascadingModels,
  resolveCascadingViewMode,
  resolveDerivedInheritedBaseDefaults,
  toCascadingModelOptions,
  type CascadingModelOption,
} from "./cascading-model-select.js";
import { i18n } from "../i18n.js";
import { formatQuotaWindowLabel } from "./quota-window-labels.js";
import { targetLabel } from "./usage/usage-format.js";
import { QuotaMetricGrid } from "./quota-components/QuotaMetricGrid.js";
import { AccountQuotaSlot } from "./quota-display.js";
import { resolveBaseCoreSpecs, resolveDerivedCoreSpecs } from "./identity-workbench/model.js";
import { resolveQuickDerivePreviewModel } from "./quick-derive-identity-dialog.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("CascadingModelSelect pure grouping, Plan A view modes & search helpers", () => {
  it("never guesses vendors from model prefixes; only groups when grouping === 'provider' and >= 2 real providers", () => {
    const mixedIds: CascadingModelOption[] = [
      { id: "claude-sonnet-4-5", contextLength: 200_000, isDefault: true, reasoningEfforts: ["low", "high"] },
      { id: "gpt-5", contextLength: 400_000, reasoningEfforts: ["medium", "high"] },
      { id: "gemini-2.5-pro", contextLength: 1_000_000, reasoningEfforts: [] },
      { id: "anthropic/claude-opus-4" },
    ];
    // Default grouping = "none" => 0 fake vendor buckets
    const nonePart = partitionCascadingModels(mixedIds);
    assert.equal(nonePart.providerGrouped, false);
    assert.equal(nonePart.groups.length, 0);
    assert.equal(nonePart.flat[0]?.contextBadge, "200K");
    assert.equal(nonePart.flat[2]?.contextBadge, "1M");

    // grouping = "provider" with < 2 real providers => degrades cleanly to single column
    const singleProvider = partitionCascadingModels(
      [
        { id: "claude-sonnet-4-5", group: "Anthropic" },
        { id: "claude-opus-4", group: "anthropic" },
      ],
      "provider",
    );
    assert.equal(singleProvider.providerGrouped, false);
    assert.equal(singleProvider.groups.length, 0);

    // grouping = "provider" with >= 2 real providers => two-column real provider buckets
    const multiProvider = partitionCascadingModels(
      [
        { id: "claude-sonnet-4-5", group: "Anthropic" },
        { id: "gpt-5", group: "OpenAI" },
        { id: "gemini-2.5-pro", group: "Google" },
        { id: "mystery-model-1" },
      ],
      "provider",
    );
    assert.equal(multiProvider.providerGrouped, true);
    assert.deepEqual(
      multiProvider.groups.map((g) => g.label),
      ["Anthropic", "OpenAI", "Google", "其他模型"],
    );

    // Mode resolution: Model -> Effort vs Provider -> Model vs Single
    assert.equal(
      resolveCascadingViewMode({ partition: nonePart, effortEnabled: true }),
      "model-effort",
    );
    assert.equal(
      resolveCascadingViewMode({ partition: multiProvider, effortEnabled: true }),
      "provider-model",
    );
    assert.equal(
      resolveCascadingViewMode({
        partition: partitionCascadingModels([{ id: "m-1", reasoningEfforts: [] }]),
        effortEnabled: true,
        capabilities: { modelOverride: true, reasoningEfforts: ["high"] },
      }),
      "single",
    );
  });

  it("renders English aria-labels, titles, and hints in EN locale with zero Chinese fallback (R6 / UX-3)", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("en");
      const selectHtml = renderToStaticMarkup(
        createElement(CascadingModelSelect, {
          value: "gpt-5",
          options: [{ id: "gpt-5" }, { id: "claude-sonnet-4-5" }],
          onChange: () => {},
          clearable: true,
        }),
      );
      assert.equal(selectHtml.includes('aria-label="Clear"'), true);
      assert.equal(selectHtml.includes('title="Clear"'), true);
      assert.equal(selectHtml.includes('aria-label="Toggle model list"'), true);
      assert.equal(/[\u4e00-\u9fff]/.test(selectHtml), false, `EN CascadingModelSelect leaked Chinese: ${selectHtml}`);

      const cascaderHtml = renderToStaticMarkup(
        createElement(ModelEffortCascader, {
          modelValue: "",
          effortValue: "",
          candidates: [{ id: "gpt-5", reasoningEfforts: ["low", "high"] }],
          capabilities: { modelOverride: true, reasoningEfforts: ["low", "high"] },
          onModelChange: () => {},
          onEffortChange: () => {},
        }),
      );
      assert.equal(cascaderHtml.includes('aria-label="Toggle model list"'), true);
      assert.equal(/[\u4e00-\u9fff]/.test(cascaderHtml), false, `EN ModelEffortCascader leaked Chinese: ${cascaderHtml}`);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("supports flat multi-token fuzzy search prioritizing exact and prefix matches", () => {
    const flat = normalizeCascadingModelOptions([
      { id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
      { id: "claude-sonnet-4", label: "Claude Sonnet 4" },
      { id: "openai/gpt-5", label: "GPT-5" },
      { id: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    ]);

    const hits = filterCascadingModels(flat, "claude 4.5");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, "anthropic/claude-sonnet-4-5");

    const prefixHits = filterCascadingModels(flat, "claude-sonnet-4");
    assert.equal(prefixHits[0]?.id, "claude-sonnet-4");
    assert.equal(prefixHits.length, 2);

    const vendorHits = filterCascadingModels(flat, "google");
    assert.equal(vendorHits.length, 1);
    assert.equal(vendorHits[0]?.id, "google/gemini-2.5-pro");
  });

  it("converts ModelCandidateItem[] into CascadingModelOption[] preserving tri-state reasoningEfforts", () => {
    const opts = toCascadingModelOptions(
      [
        {
          id: "gpt-5",
          providerId: "openai",
          contextLength: 256_000,
          protocols: ["openai-responses"],
          recommended: true,
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          id: "claude-haiku-4-5",
          reasoningEfforts: [],
        },
        {
          id: "legacy-model",
        },
      ],
      "gpt-5",
    );
    assert.equal(opts.length, 3);
    assert.equal(opts[0]?.group, "openai");
    assert.equal(opts[0]?.isDefault, true);
    assert.equal(opts[0]?.recommended, true);
    assert.equal(opts[0]?.contextLength, 256_000);
    assert.deepEqual(opts[0]?.reasoningEfforts, ["low", "medium", "high"]);
    assert.deepEqual(opts[1]?.reasoningEfforts, [], "empty [] must be preserved distinctly from undefined");
    assert.equal(opts[2]?.reasoningEfforts, undefined);
  });

  it("renders Plan A unified ModelEffortCascader with single trigger, effort pill, and zero duplicate effort dropdown", () => {
    const html = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        idPrefix: "plan-a",
        modelValue: "claude-sonnet-4-5",
        onModelChange: () => {},
        effortValue: "high",
        onEffortChange: () => {},
        candidates: [
          { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", reasoningEfforts: ["low", "medium", "high"] },
          { id: "gpt-5", label: "GPT-5", reasoningEfforts: ["low", "high"] },
        ],
        capabilities: { modelOverride: true, reasoningEfforts: ["low", "medium", "high"] },
      }),
    );
    assert.equal(html.includes("<select"), false);
    assert.equal(html.includes("<datalist"), false);
    assert.equal(html.includes('role="combobox"'), true);
    assert.equal(html.includes('data-me-cascader="form"'), true);
    assert.equal(html.includes('data-me-view="model-effort"'), true);
    assert.equal(html.includes('data-cmodel-effort-pill="high"'), true);
    assert.equal(html.includes("plan-a-effort"), false, "Plan A must NOT render duplicate side-by-side effort dropdown");

    const inlineHtml = renderToStaticMarkup(
      createElement(CascadingModelSelect, {
        value: "gpt-5",
        options: [{ id: "gpt-5" }, { id: "claude-sonnet-4-5" }],
        onChange: () => {},
        clearable: true,
      }),
    );
    assert.equal(inlineHtml.includes('role="combobox"'), true);
  });
});

describe("Track 2 TODO #4, #5, #6 UI regressions", () => {
  it("#4 maps antigravity-cli targetId and compact quota window keys/adapter labels in both zh-CN and en while preserving custom labels", () => {
    assert.equal(targetLabel("antigravity-cli"), "Antigravity CLI");
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-5h" }), "Gemini 5h");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly" }), "Gemini 7d");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly", label: "Gemini Weekly" }), "Gemini 7d");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly", label: "Gemini 7d" }), "Gemini 7d");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-argon-wtu-weekly" }), "Gemini Argon 7d");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-argon-wtu-weekly", label: "Gemini Argon Weekly" }), "Gemini Argon 7d");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-argon-wtu-weekly", label: "Gemini Argon 7d" }), "Gemini Argon 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h" }), "第三方 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "3P Models 5h" }), "第三方 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "Claude 5h" }), "Claude 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly" }), "第三方 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P Models Weekly" }), "第三方 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "Claude 7d" }), "Claude 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "3P 5h" }), "第三方 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P 7d" }), "第三方 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P Weekly" }), "第三方 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "GPT 5h" }), "GPT 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "GPT 7d" }), "GPT 7d");
      assert.equal(formatQuotaWindowLabel({ key: "5h" }), "5h");
      assert.equal(formatQuotaWindowLabel({ key: "five_hour" }), "5h");
      assert.equal(formatQuotaWindowLabel({ key: "7d" }), "7d");
      assert.equal(formatQuotaWindowLabel({ key: "seven_day" }), "7d");
      assert.equal(formatQuotaWindowLabel({ key: "5h", label: "5h Window" }), "5h");
      assert.equal(formatQuotaWindowLabel({ key: "7d", label: "7d Window" }), "7d");
      assert.equal(formatQuotaWindowLabel({ key: "7d-opus" }), "Opus 7d");
      assert.equal(formatQuotaWindowLabel({ key: "seven_day_opus", label: "Opus Weekly" }), "Opus 7d");
      assert.equal(formatQuotaWindowLabel({ key: "7d-sonnet", label: "Sonnet 7d" }), "Sonnet 7d");
      assert.equal(formatQuotaWindowLabel({ key: "seven_day_sonnet", label: "Sonnet Weekly" }), "Sonnet 7d");
      assert.equal(formatQuotaWindowLabel({ key: "spark-5h" }), "Spark 5h");
      assert.equal(formatQuotaWindowLabel({ key: "spark-5h", label: "Spark 5h Window" }), "Spark 5h");
      assert.equal(formatQuotaWindowLabel({ key: "spark-7d", label: "Spark Weekly" }), "Spark 7d");
      assert.equal(formatQuotaWindowLabel({ key: "spark-7d", label: "Spark 7d Window" }), "Spark 7d");
      assert.equal(formatQuotaWindowLabel({ key: "30d", label: "Monthly" }), "月额度");
      assert.equal(formatQuotaWindowLabel({ key: "daily" }), "日额度");
      assert.equal(formatQuotaWindowLabel({ key: "weekly" }), "周额度");
      assert.equal(formatQuotaWindowLabel({ key: "session" }), "会话额度");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-5h", label: "Custom Gemini Window" }), "Custom Gemini Window");

      i18n.set("en");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly", label: "Gemini Weekly" }), "Gemini 7d");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-argon-wtu-weekly", label: "Gemini Argon Weekly" }), "Gemini Argon 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h" }), "3P 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "3P Models 5h" }), "3P 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "Claude 5h" }), "Claude 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly" }), "3P 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P Models Weekly" }), "3P 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "Claude 7d" }), "Claude 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "3P 5h" }), "3P 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P 7d" }), "3P 7d");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "GPT 5h" }), "GPT 5h");
      assert.equal(formatQuotaWindowLabel({ key: "5h", label: "5h Window" }), "5h");
      assert.equal(formatQuotaWindowLabel({ key: "7d", label: "7d Window" }), "7d");
      assert.equal(formatQuotaWindowLabel({ key: "7d-opus", label: "Opus Weekly" }), "Opus 7d");
      assert.equal(formatQuotaWindowLabel({ key: "spark-7d", label: "Spark 7d Window" }), "Spark 7d");
      assert.equal(formatQuotaWindowLabel({ key: "30d", label: "Monthly" }), "Monthly");
      assert.equal(formatQuotaWindowLabel({ key: "daily" }), "Daily");
      assert.equal(formatQuotaWindowLabel({ key: "weekly" }), "Weekly");
      assert.equal(formatQuotaWindowLabel({ key: "session" }), "Session");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#5 never locks Refresh button or shows artificial cooldown copy on legacy manual cooldownUntil, while preserving real 429 rate_limited notice", () => {
    const futureIso = new Date(Date.now() + 9 * 60_000).toISOString();
    const okWithLegacyCooldown = {
      scope: "account" as const,
      scopeId: "acc-1",
      state: "ok" as const,
      source: "adapter-query" as const,
      checkedAt: new Date().toISOString(),
      cooldownUntil: futureIso,
      windows: [{ key: "5h", usedPercent: 20 }],
    };

    const gridHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        title: "剩余额度",
        snapshot: okWithLegacyCooldown,
        onRefresh: () => {},
      }),
    );
    assert.equal(gridHtml.includes("手动查询冷却中"), false);
    assert.equal(/<button[^>]*disabled[^>]*>[^<]*刷新/.test(gridHtml), false);

    const slotHtml = renderToStaticMarkup(
      createElement(AccountQuotaSlot, {
        title: "剩余额度",
        quota: okWithLegacyCooldown,
        onRefresh: () => {},
      }),
    );
    assert.equal(slotHtml.includes("手动查询冷却中"), false);

    const rateLimitedHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        title: "剩余额度",
        snapshot: {
          scope: "gateway",
          scopeId: "gw-1",
          state: "rate_limited",
          source: "runtime-error",
          checkedAt: new Date().toISOString(),
          cooldownUntil: futureIso,
        },
        onRefresh: () => {},
      }),
    );
    assert.equal(rateLimitedHtml.includes('data-quota-rate-limited="true"'), true);
    assert.equal(rateLimitedHtml.includes("手动查询冷却中"), false);
  });

  it("#6 reflects base harness defaultModel/defaultReasoningEffort and NEVER inherits base model on gateway routes", () => {
    const baseSpecs = resolveBaseCoreSpecs({
      engineName: "Claude Code",
      defaultModel: "claude-sonnet-4-5",
      defaultReasoningEffort: "high",
      capabilities: { modelOverride: true, reasoningEfforts: ["low", "medium", "high"] },
    });
    assert.equal(baseSpecs.find((s) => s.key === "model")?.value, "claude-sonnet-4-5");
    assert.equal(baseSpecs.find((s) => s.key === "effort")?.value, "high");

    const nativeDerivedSpecs = resolveDerivedCoreSpecs({
      draft: {
        supplyMode: "native",
        gateway: "",
        accountId: "",
        model: "",
        reasoningEffort: "",
        harness: "claude",
      },
      engineName: "Claude Code",
      candidates: [],
      capabilities: { modelOverride: true, reasoningEfforts: ["low", "medium", "high"] },
      harnessDefaultModel: "claude-sonnet-4-5",
      harnessDefaultEffort: "high",
    });
    assert.equal(nativeDerivedSpecs.find((s) => s.key === "model")?.value, "claude-sonnet-4-5");
    assert.equal(nativeDerivedSpecs.find((s) => s.key === "effort")?.value, "high");

    const gatewayDerivedSpecs = resolveDerivedCoreSpecs({
      draft: {
        supplyMode: "gateway",
        gateway: "gw-openai",
        accountId: "",
        model: "",
        reasoningEffort: "",
        harness: "claude",
      },
      engineName: "Claude Code",
      gateway: { id: "gw-openai", name: "OpenAI", defaultModel: "gpt-5", protocol: "openai-responses" },
      candidates: [],
      capabilities: {
        modelOverride: true,
        reasoningEfforts: ["low", "medium", "high"],
        supportedModelProtocols: ["openai-responses"],
      },
      harnessDefaultModel: "claude-sonnet-4-5",
      harnessDefaultEffort: "high",
    });
    assert.equal(gatewayDerivedSpecs.find((s) => s.key === "model")?.value, "gpt-5");
    assert.notEqual(gatewayDerivedSpecs.find((s) => s.key === "effort")?.value, "high");

    assert.deepEqual(
      resolveDerivedInheritedBaseDefaults({
        supplyMode: "gateway",
        harnessDefaultModel: "claude-sonnet-4-5",
        harnessDefaultEffort: "high",
      }),
      { inheritedBaseModel: undefined, inheritedBaseEffort: undefined },
    );
    assert.deepEqual(
      resolveDerivedInheritedBaseDefaults({
        supplyMode: "native",
        harnessDefaultModel: "claude-sonnet-4-5",
        harnessDefaultEffort: "high",
      }),
      { inheritedBaseModel: "claude-sonnet-4-5", inheritedBaseEffort: "high" },
    );

    const quickNative = resolveQuickDerivePreviewModel({
      mode: "harness",
      model: "",
      supply: "native",
      gatewayId: "",
      accountId: "",
      harnessDefaultModel: "claude-sonnet-4-5",
      candidates: [],
    });
    assert.equal(quickNative.inheritedPlaceholderModel, "claude-sonnet-4-5");

    const quickGateway = resolveQuickDerivePreviewModel({
      mode: "harness",
      model: "",
      supply: "gateway",
      gatewayId: "gw-openai",
      accountId: "",
      preferredGatewayDefault: "gpt-5",
      harnessDefaultModel: "claude-sonnet-4-5",
      candidates: [],
    });
    assert.equal(quickGateway.inheritedPlaceholderModel, "gpt-5");

    const quickGatewayNoDefault = resolveQuickDerivePreviewModel({
      mode: "harness",
      model: "",
      supply: "gateway",
      gatewayId: "gw-empty",
      accountId: "",
      preferredGatewayDefault: undefined,
      harnessDefaultModel: "claude-sonnet-4-5",
      candidates: [],
    });
    assert.equal(quickGatewayNoDefault.inheritedPlaceholderModel, undefined);

    const undeclaredEffortFormHtml = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        idPrefix: "t2-undeclared-effort",
        modelValue: "",
        effortValue: "",
        candidates: [],
        onModelChange: () => {},
        onEffortChange: () => {},
        capabilities: { modelOverride: true },
      }),
    );
    assert.equal(undeclaredEffortFormHtml.includes("no-effort"), true);
    assert.equal(undeclaredEffortFormHtml.includes("t2-undeclared-effort-effort"), false);

    const emptyEffortFormHtml = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        idPrefix: "t2-empty-effort",
        modelValue: "",
        effortValue: "",
        candidates: [],
        onModelChange: () => {},
        onEffortChange: () => {},
        capabilities: { modelOverride: true, reasoningEfforts: [] },
      }),
    );
    assert.equal(emptyEffortFormHtml.includes("no-effort"), true);
    assert.equal(emptyEffortFormHtml.includes("t2-empty-effort-effort"), false);

    // Legacy unsupported effort on model-capable engine surfaces inline clear action without a duplicate second dropdown
    const legacyEffortFormHtml = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        idPrefix: "t2-legacy-effort",
        modelValue: "",
        effortValue: "high",
        candidates: [],
        onModelChange: () => {},
        onEffortChange: () => {},
        capabilities: { modelOverride: true, reasoningEfforts: [] },
      }),
    );
    assert.equal(legacyEffortFormHtml.includes("no-effort"), true);
    assert.equal(legacyEffortFormHtml.includes("sp-me-effort-clear-link"), true);

    // Supported effort uses unified Plan A single control (no second dropdown)
    const supportedEffortFormHtml = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        idPrefix: "t2-supported-effort",
        modelValue: "",
        effortValue: "",
        candidates: [],
        onModelChange: () => {},
        onEffortChange: () => {},
        capabilities: { modelOverride: true, reasoningEfforts: ["off", "low", "high"] },
      }),
    );
    assert.equal(supportedEffortFormHtml.includes("no-effort"), true);
    assert.equal(supportedEffortFormHtml.includes('data-me-view="model-effort"'), true);
    assert.equal(supportedEffortFormHtml.includes("t2-supported-effort-effort"), false);

    // Freeform fallback with non-empty effort and zero candidates preserves editable effort input
    const freeformEffortFormHtml = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        idPrefix: "t2-freeform-effort",
        modelValue: "",
        effortValue: "custom-level",
        candidates: [],
        onModelChange: () => {},
        onEffortChange: () => {},
        capabilities: { modelOverride: true },
      }),
    );
    assert.equal(freeformEffortFormHtml.includes("no-effort"), false);
    assert.equal(freeformEffortFormHtml.includes("t2-freeform-effort-effort"), true);
  });
});

describe("CascadingModelSelect static CSS craft gates", () => {
  it("has zero hardcoded hex colors, zero transition: all, and theme.css tokens only", async () => {
    const cssPath = join(__dirname, "..", "..", "styles", "cascading-model-select.css");
    const css = await readFile(cssPath, "utf8");
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(withoutComments), false, "must have zero hardcoded hex colors");
    assert.equal(/\btransition\s*:\s*all\b/i.test(withoutComments), false, "must have zero transition: all");
    assert.equal(withoutComments.includes("--sp-dur-micro"), false, "must use theme.css --sp-duration instead of --sp-dur-micro");
    assert.equal(withoutComments.includes("--sp-ease-out-fast"), false, "must use theme.css --motion instead of --sp-ease-out-fast");
  });

  it("guards narrow mobile containers against horizontal overflow (R12 / UX-2)", async () => {
    const harnessCss = await readFile(join(__dirname, "..", "..", "styles", "harness-panel.css"), "utf8");
    const workbenchCss = await readFile(join(__dirname, "..", "..", "styles", "identity-workbench.css"), "utf8");
    assert.equal(harnessCss.includes("grid-template-columns: minmax(0, 1fr);"), true);
    assert.equal(workbenchCss.includes(".sp-idw-usage-jump"), true);
    assert.equal(workbenchCss.includes("overflow: hidden;"), true);
  });
});

/* ---- Interactive DOM Harness for B1 / B4 / B10 Real Event Regressions ---- */

class CModelFakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: CModelFakeDocument | null;
  parentNode: CModelFakeNode | null = null;
  childNodes: CModelFakeNode[] = [];
  private _text = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: CModelFakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }

  get firstChild(): CModelFakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): CModelFakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): CModelFakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): CModelFakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get parentElement(): CModelFakeElement | null {
    return this.parentNode instanceof CModelFakeElement ? this.parentNode : null;
  }
  get nodeValue(): string {
    return this._text;
  }
  set nodeValue(val: string) {
    this._text = String(val ?? "");
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(val ?? "");
      return;
    }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new CModelFakeNode(3, "#text", this.ownerDocument, String(val)));
  }
  appendChild<T extends CModelFakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends CModelFakeNode>(child: T, ref: CModelFakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends CModelFakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(other: CModelFakeNode | null): boolean {
    let cur: CModelFakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class CModelFakeElement extends CModelFakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty: () => {},
    removeProperty: () => {},
    getPropertyValue: () => "",
  };
  dataset: Record<string, string> = {};
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  disabled = false;
  readOnly = false;
  tabIndex = 0;
  inert = false;
  offsetWidth = 360;
  offsetHeight = 280;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName: string, ownerDocument: CModelFakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }

  get children(): CModelFakeElement[] {
    return this.childNodes.filter((n): n is CModelFakeElement => n instanceof CModelFakeElement);
  }
  get isConnected(): boolean {
    let cur: CModelFakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", val);
  }
  get classList() {
    const read = () => new Set((this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean));
    const write = (set: Set<string>) => {
      if (set.size === 0) this.attributes.delete("class");
      else this.attributes.set("class", [...set].join(" "));
    };
    return {
      contains: (name: string) => read().has(name),
      add: (...names: string[]) => {
        const set = read();
        for (const n of names) if (n) set.add(n);
        write(set);
      },
      remove: (...names: string[]) => {
        const set = read();
        for (const n of names) set.delete(n);
        write(set);
      },
    };
  }
  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(val: string) {
    this.attributes.set("id", val);
  }
  get name(): string {
    return this.attributes.get("name") ?? "";
  }
  set name(val: string) {
    this.attributes.set("name", String(val ?? ""));
  }
  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === "disabled") this.disabled = true;
    if (name === "readonly") this.readOnly = true;
    if (name === "tabindex") this.tabIndex = Number(str);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "readonly") this.readOnly = false;
    if (name === "tabindex") this.tabIndex = 0;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  matchesSingle(part: string): boolean {
    const s = part.trim();
    if (!s) return false;
    if (s.startsWith(".")) {
      return s
        .slice(1)
        .split(".")
        .filter(Boolean)
        .every((cls) => this.classList.contains(cls));
    }
    if (s.startsWith("#")) return this.id === s.slice(1);
    const attrEq = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(s);
    if (attrEq) return this.getAttribute(attrEq[1]!) === attrEq[2];
    const attrHas = /^\[([^\]]+)\]$/.exec(s);
    if (attrHas) return this.hasAttribute(attrHas[1]!);
    if (s === "button:not(:disabled)") return this.tagName === "BUTTON" && !this.disabled;
    if (s === 'input:not(:disabled):not([type="hidden"])') {
      return this.tagName === "INPUT" && !this.disabled && this.getAttribute("type") !== "hidden";
    }
    if (s === "select:not(:disabled)") return this.tagName === "SELECT" && !this.disabled;
    if (s === "textarea:not(:disabled)") return this.tagName === "TEXTAREA" && !this.disabled;
    if (s === '[tabindex]:not([tabindex="-1"])') {
      return this.hasAttribute("tabindex") && this.getAttribute("tabindex") !== "-1";
    }
    return this.tagName === s.toUpperCase();
  }
  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSingle(part));
  }
  closest(selector: string): CModelFakeElement | null {
    let cur: CModelFakeNode | null = this;
    while (cur) {
      if (cur instanceof CModelFakeElement && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: { type: string }): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }
  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  scrollIntoView(opts?: unknown): void {
    this.ownerDocument?.scrollCalls.push({ el: this, id: this.id, opts });
  }
  getBoundingClientRect() {
    return { top: 40, left: 20, right: 320, bottom: 72, width: 300, height: 32, x: 20, y: 40, toJSON: () => ({}) };
  }
  findAll(predicate: (el: CModelFakeElement) => boolean): CModelFakeElement[] {
    const out: CModelFakeElement[] = [];
    const walk = (node: CModelFakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof CModelFakeElement) {
          if (predicate(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): CModelFakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): CModelFakeElement[] {
    return this.findAll((el) => el.matches(selector));
  }
}

class CModelFakeDocument extends CModelFakeNode {
  documentElement: CModelFakeElement;
  body: CModelFakeElement;
  activeElement: CModelFakeElement | null = null;
  defaultView: Record<string, unknown> | null = null;
  scrollCalls: Array<{ el: CModelFakeElement; id: string; opts: unknown }> = [];
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    super(9, "#document", null);
    this.documentElement = new CModelFakeElement("html", this);
    this.documentElement.offsetWidth = 1280;
    (this.documentElement as unknown as { clientWidth: number }).clientWidth = 1280;
    this.body = new CModelFakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string): CModelFakeElement {
    return new CModelFakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): CModelFakeElement {
    return new CModelFakeElement(tag, this, ns);
  }
  createTextNode(text: string): CModelFakeNode {
    return new CModelFakeNode(3, "#text", this, String(text));
  }
  createComment(text: string): CModelFakeNode {
    return new CModelFakeNode(8, "#comment", this, String(text));
  }
  getElementById(id: string): CModelFakeElement | null {
    return this.documentElement.findAll((el) => el.id === id)[0] ?? null;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchDocumentEvent(type: string, event: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ type, ...event });
    }
  }
  querySelector(selector: string): CModelFakeElement | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): CModelFakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

async function withCModelFakeDom<T>(
  fn: (env: { document: CModelFakeDocument; container: CModelFakeElement }) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "SVGElement",
    "IS_REACT_ACT_ENVIRONMENT",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) {
    if (key in g) saved.set(key, g[key]);
  }
  class FakeIFrameElement extends CModelFakeElement {}
  const document = new CModelFakeDocument();
  const fakeWindow: Record<string, unknown> = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    Node: CModelFakeNode,
    Element: CModelFakeElement,
    HTMLElement: CModelFakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: CModelFakeElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ maxWidth: "", getPropertyValue: () => "" }),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };
  document.defaultView = fakeWindow;
  g.window = fakeWindow;
  g.document = document;
  g.Node = CModelFakeNode;
  g.Element = CModelFakeElement;
  g.HTMLElement = CModelFakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = CModelFakeElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.requestAnimationFrame = fakeWindow.requestAnimationFrame;
  g.cancelAnimationFrame = fakeWindow.cancelAnimationFrame;

  const container = document.createElement("div");
  document.body.appendChild(container);
  try {
    return await fn({ document, container });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

function getReactProps(el: CModelFakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? (el as unknown as Record<string, Record<string, unknown>>)[key] : undefined;
}

function fireClick(document: CModelFakeDocument, el: CModelFakeElement) {
  document.dispatchDocumentEvent("pointerdown", { target: el });
  let cur: CModelFakeElement | null = el;
  let stopped = false;
  const event = {
    target: el,
    currentTarget: el,
    preventDefault: () => {},
    stopPropagation: () => {
      stopped = true;
    },
  };
  while (cur && !stopped) {
    const onClick = getReactProps(cur)?.onClick as ((e: typeof event) => void) | undefined;
    if (onClick) onClick({ ...event, currentTarget: cur });
    cur = cur.parentElement;
  }
}

function fireChange(el: CModelFakeElement, nextValue: string) {
  el.value = nextValue;
  el.selectionStart = nextValue.length;
  el.selectionEnd = nextValue.length;
  const onChange = getReactProps(el)?.onChange as ((e: { target: CModelFakeElement }) => void) | undefined;
  onChange?.({ target: el });
}

function fireKeyDown(
  el: CModelFakeElement,
  key: string,
  opts: { shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
) {
  let defaultPrevented = false;
  const event = {
    key,
    shiftKey: Boolean(opts.shiftKey),
    keyCode: opts.keyCode ?? 0,
    target: el,
    currentTarget: el,
    nativeEvent: { isComposing: Boolean(opts.isComposing) },
    preventDefault: () => {
      defaultPrevented = true;
    },
    stopPropagation: () => {},
  };
  let cur: CModelFakeElement | null = el;
  while (cur) {
    const onKeyDown = getReactProps(cur)?.onKeyDown as ((e: typeof event) => void) | undefined;
    if (onKeyDown) onKeyDown({ ...event, currentTarget: cur });
    cur = cur.parentElement;
  }
  return { defaultPrevented };
}

describe("CascadingModelSelect real interactive regressions (B1 / B4 / B10)", () => {
  it("B1: unifies committable target across keyboard, mouse, allowCustom=false, exact-ID Enter, and IME", async () => {
    await withCModelFakeDom(async ({ document, container }) => {
      const pairs: Array<[string, string]> = [];
      const options: CascadingModelOption[] = [
        { id: "plain", label: "Plain Model", reasoningEfforts: [] },
        { id: "smart", label: "Smart Model", reasoningEfforts: ["low", "high"] },
      ];
      const capabilities = { modelOverride: true, reasoningEfforts: ["high"] };

      function Harness({ initialModel, allowCustom }: { initialModel: string; allowCustom: boolean }) {
        const [model, setModel] = useState(initialModel);
        const [effort, setEffort] = useState("");
        return createElement(CascadingModelSelect, {
          id: "b1-trigger",
          value: model,
          effortValue: effort,
          options,
          capabilities,
          allowCustom,
          onChange: setModel,
          onSelectPair: (m: string, e: string) => {
            pairs.push([m, e]);
            setModel(m);
            setEffort(e);
          },
        });
      }

      const root = createRoot(container as unknown as Element);

      // 1) Selected plain:[], search 0-match "custom-z" -> keyboard (->, Down, Enter) and mouse click commit ("custom-z", "high")
      await act(async () => {
        root.render(createElement(Harness, { initialModel: "plain", allowCustom: true }));
      });
      const trigger = document.getElementById("b1-trigger")!;
      await act(async () => {
        fireClick(document, trigger);
      });
      let search = document.querySelector(".sp-cmodel-search-input")!;
      await act(async () => {
        fireChange(search, "custom-z");
      });
      assert.equal(document.querySelector(".sp-cmodel-efforts-model")?.textContent, "custom-z");
      await act(async () => {
        fireKeyDown(search, "ArrowRight");
      });
      await act(async () => {
        fireKeyDown(search, "ArrowDown");
      });
      await act(async () => {
        fireKeyDown(search, "Enter");
      });
      assert.deepEqual(pairs, [["custom-z", "high"]]);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");

      // Re-open, search "custom-z", click "high" button directly -> identical pair ("custom-z", "high")
      pairs.length = 0;
      await act(async () => {
        root.render(createElement(Harness, { key: "mouse-run", initialModel: "plain", allowCustom: true }));
      });
      await act(async () => {
        fireClick(document, document.getElementById("b1-trigger")!);
      });
      search = document.querySelector(".sp-cmodel-search-input")!;
      await act(async () => {
        fireChange(search, "custom-z");
      });
      const highBtn = document.querySelector('[data-cmodel-effort="high"]')!;
      await act(async () => {
        fireClick(document, highBtn);
      });
      assert.deepEqual(pairs, [["custom-z", "high"]]);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");

      // 2) allowCustom=false + 0-match search -> ZERO clickable effort buttons, keyboard ->/Enter yields 0 callbacks
      pairs.length = 0;
      await act(async () => {
        root.render(createElement(Harness, { key: "nocustom", initialModel: "plain", allowCustom: false }));
      });
      await act(async () => {
        fireClick(document, document.getElementById("b1-trigger")!);
      });
      search = document.querySelector(".sp-cmodel-search-input")!;
      await act(async () => {
        fireChange(search, "custom-z");
      });
      assert.equal(document.querySelectorAll("[data-cmodel-effort]").length, 0);
      await act(async () => {
        fireKeyDown(search, "ArrowRight");
        fireKeyDown(search, "Enter");
      });
      assert.deepEqual(pairs, []);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");

      // 3) Selected smart, type exact ID "plain" + Enter -> commits ("plain", "") and closes (never silent close)
      //    Also verify IME composing Enter is ignored.
      pairs.length = 0;
      await act(async () => {
        root.render(createElement(Harness, { key: "exact", initialModel: "smart", allowCustom: true }));
      });
      await act(async () => {
        fireClick(document, document.getElementById("b1-trigger")!);
      });
      search = document.querySelector(".sp-cmodel-search-input")!;
      await act(async () => {
        fireChange(search, "plain");
      });
      await act(async () => {
        fireKeyDown(search, "Enter", { isComposing: true });
      });
      assert.deepEqual(pairs, []);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "true");
      await act(async () => {
        fireKeyDown(search, "Enter");
      });
      assert.deepEqual(pairs, [["plain", ""]]);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");

      await act(async () => {
        root.unmount();
      });
    });
  });

  it("B4: supports keyboard-only Mode 2 provider + inline effort selection with ARIA activedescendant and scroll sync", async () => {
    await withCModelFakeDom(async ({ document, container }) => {
      const pairs: Array<[string, string]> = [];
      const options: CascadingModelOption[] = [
        { id: "p1-model", label: "P1 Model", group: "ProviderOne", reasoningEfforts: ["low", "high"] },
        { id: "p2-model", label: "P2 Model", group: "ProviderTwo", reasoningEfforts: ["low", "high"] },
      ];

      function Harness() {
        const [model, setModel] = useState("");
        const [effort, setEffort] = useState("");
        return createElement(CascadingModelSelect, {
          id: "b4-trigger",
          value: model,
          effortValue: effort,
          options,
          grouping: "provider",
          onChange: setModel,
          onSelectPair: (m: string, e: string) => {
            pairs.push([m, e]);
            setModel(m);
            setEffort(e);
          },
        });
      }

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(Harness));
      });
      const trigger = document.getElementById("b4-trigger")!;
      trigger.focus();

      // Open via Enter on trigger
      await act(async () => {
        fireKeyDown(trigger, "Enter");
      });
      const search = document.querySelector(".sp-cmodel-search-input")!;
      assert.equal(document.activeElement, search);
      assert.ok(search.getAttribute("aria-controls"), "search input must declare aria-controls");
      const initialDesc = search.getAttribute("aria-activedescendant");
      assert.ok(initialDesc && document.getElementById(initialDesc), "initial aria-activedescendant must resolve");

      // Switch to second provider via ArrowRight
      document.scrollCalls.length = 0;
      await act(async () => {
        fireKeyDown(search, "ArrowRight");
      });
      const activeGroupTab = document.querySelector(".sp-cmodel-group-btn.is-active");
      assert.equal(activeGroupTab?.getAttribute("data-cmodel-group"), "ProviderTwo");
      assert.ok(document.scrollCalls.length > 0, "switching provider must scroll active items into view");

      // Enter inline effort chips -> ArrowRight (low) -> ArrowRight (high)
      await act(async () => {
        fireKeyDown(search, "Enter");
      });
      const chip0Id = search.getAttribute("aria-activedescendant");
      assert.ok(chip0Id?.includes("-inline-effort-") && document.getElementById(chip0Id));

      await act(async () => {
        fireKeyDown(search, "ArrowRight");
      });
      await act(async () => {
        fireKeyDown(search, "ArrowRight");
      });
      const highChipId = search.getAttribute("aria-activedescendant");
      const highChip = highChipId ? document.getElementById(highChipId) : null;
      assert.equal(highChip?.getAttribute("data-cmodel-inline-effort"), "high");

      // Commit ("p2-model", "high") via Enter
      await act(async () => {
        fireKeyDown(search, "Enter");
      });
      assert.deepEqual(pairs, [["p2-model", "high"]]);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");
      assert.equal(document.activeElement, trigger);

      // Verify Escape closes and restores focus without firing callbacks
      pairs.length = 0;
      await act(async () => {
        fireKeyDown(trigger, "ArrowDown");
      });
      const search2 = document.querySelector(".sp-cmodel-search-input")!;
      await act(async () => {
        fireKeyDown(search2, "Escape");
      });
      assert.deepEqual(pairs, []);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");
      assert.equal(document.activeElement, trigger);

      await act(async () => {
        root.unmount();
      });
    });
  });

  it("B10: toggles cleanly via chevron without bouncing and hands Tab/Shift+Tab focus off cleanly", async () => {
    await withCModelFakeDom(async ({ document, container }) => {
      const options: CascadingModelOption[] = [
        { id: "m-1", label: "Model One" },
        { id: "m-2", label: "Model Two" },
      ];

      function PageHarness() {
        const [val, setVal] = useState("m-1");
        return createElement(
          "div",
          null,
          createElement("input", { id: "prev-field", type: "text" }),
          createElement(CascadingModelSelect, {
            id: "b10-trigger",
            value: val,
            options,
            clearable: true,
            onChange: setVal,
          }),
          createElement("button", { id: "next-field", type: "button" }, "Next"),
        );
      }

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(PageHarness));
      });
      const trigger = document.getElementById("b10-trigger")!;
      const chevron = document.querySelector(".sp-cmodel-chevron-btn")!;
      const prevField = document.getElementById("prev-field")!;
      const nextField = document.getElementById("next-field")!;

      // Open via trigger, then click chevron once -> must close and STAY closed (no true->false->true bounce)
      await act(async () => {
        fireClick(document, trigger);
      });
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "true");
      await act(async () => {
        fireClick(document, chevron);
      });
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");

      // Click chevron again -> opens cleanly
      await act(async () => {
        fireClick(document, chevron);
      });
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "true");

      // Tab from search input -> closes and moves focus to #next-field (NOT document.body)
      let search = document.querySelector(".sp-cmodel-search-input")!;
      assert.equal(document.activeElement, search);
      let tabRes: { defaultPrevented: boolean } = { defaultPrevented: false };
      await act(async () => {
        tabRes = fireKeyDown(search, "Tab");
      });
      assert.equal(tabRes.defaultPrevented, true);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");
      assert.equal(document.activeElement, nextField);

      // Re-open, Shift+Tab from search input -> closes and moves focus to #prev-field (NOT document.body)
      await act(async () => {
        fireClick(document, trigger);
      });
      search = document.querySelector(".sp-cmodel-search-input")!;
      await act(async () => {
        tabRes = fireKeyDown(search, "Tab", { shiftKey: true });
      });
      assert.equal(tabRes.defaultPrevented, true);
      assert.equal(document.querySelector(".sp-cmodel")?.getAttribute("data-cmodel-open"), "false");
      assert.equal(document.activeElement, prevField);

      await act(async () => {
        root.unmount();
      });
    });
  });
});
