import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CascadingModelSelect,
  ModelEffortCascader,
  filterCascadingModels,
  inferModelGroup,
  normalizeCascadingModelOptions,
  partitionCascadingModels,
  resolveCascadingEnterAction,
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

describe("CascadingModelSelect pure grouping & search helpers", () => {
  it("infers provider and model families cleanly and preserves explicit group names", () => {
    assert.equal(inferModelGroup("claude-sonnet-4-5"), "Anthropic");
    assert.equal(inferModelGroup("gpt-5"), "OpenAI");
    assert.equal(inferModelGroup("o3-mini"), "OpenAI");
    assert.equal(inferModelGroup("gemini-2.5-pro"), "Google");
    assert.equal(inferModelGroup("deepseek-r1"), "DeepSeek");
    assert.equal(inferModelGroup("anthropic/claude-opus-4"), "Anthropic");
    assert.equal(inferModelGroup("openai/gpt-4.1"), "OpenAI");
    assert.equal(inferModelGroup("custom-model", "My Custom Vendor"), "My Custom Vendor");
    assert.equal(inferModelGroup("custom-model", "xai"), "xAI");
  });

  it("partitions multi-vendor lists into two-column groups and degrades single-group catalogs to singleColumn", () => {
    const multi: CascadingModelOption[] = [
      { id: "claude-sonnet-4-5", contextLength: 200_000, isDefault: true },
      { id: "gpt-5", contextLength: 400_000 },
      { id: "gemini-2.5-pro", contextLength: 1_000_000 },
      { id: "mystery-model-1" },
    ];
    const part = partitionCascadingModels(multi);
    assert.equal(part.singleColumn, false);
    assert.deepEqual(
      part.groups.map((g) => g.label),
      ["Anthropic", "OpenAI", "Google", "其他模型"],
    );
    assert.equal(part.flat[0]?.contextBadge, "200K");
    assert.equal(part.flat[2]?.contextBadge, "1M");

    const single = partitionCascadingModels([
      { id: "claude-sonnet-4-5" },
      { id: "claude-opus-4" },
      { id: "claude-haiku-4" },
    ]);
    assert.equal(single.singleColumn, true);
    assert.equal(single.groups.length, 1);
    assert.equal(single.groups[0]?.label, "Anthropic");

    // P2-D4: vendor prefix casing merges into a single selectable group
    const mixedCase = partitionCascadingModels([
      { id: "acme/test" },
      { id: "ACME/model" },
    ]);
    assert.equal(mixedCase.singleColumn, true);
    assert.equal(mixedCase.groups.length, 1);
    assert.deepEqual(
      mixedCase.groups[0]?.items.map((item) => item.id),
      ["acme/test", "ACME/model"],
    );
  });

  it("handles Enter key inside forms without unintended submit and respects IME composition (R5)", () => {
    assert.deepEqual(
      resolveCascadingEnterAction({
        isComposing: true,
        showMenu: true,
        activeIndex: 0,
        visibleCount: 2,
        allowCustom: true,
        trimmedValue: "gpt-5",
        hasOnCommit: false,
      }),
      { kind: "ignore" },
    );
    assert.deepEqual(
      resolveCascadingEnterAction({
        isComposing: false,
        showMenu: true,
        activeIndex: 1,
        visibleCount: 2,
        allowCustom: true,
        trimmedValue: "gpt-5",
        hasOnCommit: false,
      }),
      { kind: "select", index: 1 },
    );
    assert.deepEqual(
      resolveCascadingEnterAction({
        isComposing: false,
        showMenu: true,
        activeIndex: -1,
        visibleCount: 0,
        allowCustom: true,
        trimmedValue: "my-custom-model",
        hasOnCommit: false,
      }),
      { kind: "commit-custom", value: "my-custom-model" },
    );
    assert.deepEqual(
      resolveCascadingEnterAction({
        isComposing: false,
        showMenu: false,
        activeIndex: -1,
        visibleCount: 0,
        allowCustom: true,
        trimmedValue: "my-custom-model",
        hasOnCommit: true,
      }),
      { kind: "commit-custom", value: "my-custom-model" },
    );
    assert.deepEqual(
      resolveCascadingEnterAction({
        isComposing: false,
        showMenu: true,
        activeIndex: -1,
        visibleCount: 0,
        allowCustom: true,
        trimmedValue: "",
        hasOnCommit: false,
      }),
      { kind: "close" },
    );
    assert.deepEqual(
      resolveCascadingEnterAction({
        isComposing: false,
        showMenu: false,
        activeIndex: -1,
        visibleCount: 0,
        allowCustom: true,
        trimmedValue: "gpt-5",
        hasOnCommit: false,
      }),
      { kind: "passthrough" },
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

  it("converts ModelCandidateItem[] into CascadingModelOption[] preserving metadata", () => {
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
      ],
      "gpt-5",
    );
    assert.equal(opts.length, 1);
    assert.equal(opts[0]?.group, "openai");
    assert.equal(opts[0]?.isDefault, true);
    assert.equal(opts[0]?.recommended, true);
    assert.equal(opts[0]?.contextLength, 256_000);
  });

  it("renders CascadingModelSelect and ModelEffortCascader with zero native <select> or <datalist>", () => {
    const html = renderToStaticMarkup(
      createElement(ModelEffortCascader, {
        modelValue: "claude-sonnet-4-5",
        onModelChange: () => {},
        effortValue: "high",
        onEffortChange: () => {},
        candidates: [
          { id: "claude-sonnet-4-5", reasoningEfforts: ["low", "medium", "high"] },
          { id: "gpt-5", reasoningEfforts: ["low", "high"] },
        ],
        capabilities: { modelOverride: true, reasoningEfforts: ["low", "medium", "high"] },
      }),
    );
    assert.equal(html.includes("<select"), false);
    assert.equal(html.includes("<datalist"), false);
    assert.equal(html.includes('role="combobox"'), true);
    assert.equal(html.includes('data-me-cascader="form"'), true);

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
  it("#4 maps antigravity-cli targetId and quota window keys/adapter labels in both zh-CN and en while preserving bare 5h/7d", () => {
    assert.equal(targetLabel("antigravity-cli"), "Antigravity CLI");
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-5h" }), "Gemini 5h");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly" }), "Gemini 周额度");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly", label: "Gemini Weekly" }), "Gemini 周额度");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-argon-wtu-weekly", label: "Gemini Argon Weekly" }), "Gemini Argon 周额度");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "3P Models 5h" }), "第三方模型 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P Models Weekly" }), "第三方模型周额度");
      assert.equal(formatQuotaWindowLabel({ key: "5h" }), "5h");
      assert.equal(formatQuotaWindowLabel({ key: "7d" }), "7d");
      assert.equal(formatQuotaWindowLabel({ key: "5h", label: "5h Window" }), "5h 窗口");
      assert.equal(formatQuotaWindowLabel({ key: "7d", label: "7d Window" }), "7d 窗口");
      assert.equal(formatQuotaWindowLabel({ key: "30d", label: "Monthly" }), "月额度");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-5h", label: "Custom Gemini Window" }), "Custom Gemini Window");

      i18n.set("en");
      assert.equal(formatQuotaWindowLabel({ key: "gemini-weekly", label: "Gemini Weekly" }), "Gemini Weekly");
      assert.equal(formatQuotaWindowLabel({ key: "3p-5h", label: "3P Models 5h" }), "3P Models 5h");
      assert.equal(formatQuotaWindowLabel({ key: "3p-weekly", label: "3P Models Weekly" }), "3P Models Weekly");
      assert.equal(formatQuotaWindowLabel({ key: "5h", label: "5h Window" }), "5h Window");
      assert.equal(formatQuotaWindowLabel({ key: "30d", label: "Monthly" }), "Monthly");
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
    assert.equal(legacyEffortFormHtml.includes("no-effort"), false);
    assert.equal(legacyEffortFormHtml.includes("t2-legacy-effort-effort"), true);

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
    assert.equal(supportedEffortFormHtml.includes("no-effort"), false);
    assert.equal(supportedEffortFormHtml.includes("t2-supported-effort-effort"), true);
  });
});

describe("CascadingModelSelect static CSS craft gates", () => {
  it("has zero hardcoded hex colors and zero transition: all", async () => {
    const cssPath = join(__dirname, "..", "..", "styles", "cascading-model-select.css");
    const css = await readFile(cssPath, "utf8");
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(withoutComments), false, "must have zero hardcoded hex colors");
    assert.equal(/\btransition\s*:\s*all\b/i.test(withoutComments), false, "must have zero transition: all");
  });

  it("guards narrow mobile containers against horizontal overflow (R12 / UX-2)", async () => {
    const harnessCss = await readFile(join(__dirname, "..", "..", "styles", "harness-panel.css"), "utf8");
    const workbenchCss = await readFile(join(__dirname, "..", "..", "styles", "identity-workbench.css"), "utf8");
    assert.equal(harnessCss.includes("grid-template-columns: minmax(0, 1fr);"), true);
    assert.equal(workbenchCss.includes(".sp-idw-usage-jump"), true);
    assert.equal(workbenchCss.includes("overflow: hidden;"), true);
  });
});
