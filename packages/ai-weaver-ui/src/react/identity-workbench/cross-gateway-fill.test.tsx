import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import type { HarnessEntry } from "../harness-manager.js";
import {
  clampReasoningEffort,
  intersectReasoningEfforts,
  matchNormalizedModelKey,
  normalizeModelKey,
} from "../model-effort-model.js";
import { IdentityDerivedDetail } from "./IdentityDerivedDetail.js";
import {
  findCrossGatewayFillSuggestion,
  type IdentityDraft,
  type IdentityGatewaySummary,
  type IdentityWorkbenchItem,
} from "./model.js";

const noop = () => {};

function makeHarness(partial: Partial<HarnessEntry> & { id: string; targetId: string }): HarnessEntry {
  return {
    name: partial.id,
    entryPath: `/usr/local/bin/${partial.id}`,
    resolvedEntry: `/usr/local/bin/${partial.id}`,
    available: true,
    granted: true,
    usedBy: [],
    ...partial,
  };
}

describe("Contract A & B: model-effort intersection, downward clamping, and model normalization", () => {
  it("intersects model and engine reasoningEfforts preserving model order and falling back when one side is absent", () => {
    assert.deepEqual(
      intersectReasoningEfforts(["low", "medium", "high", "max"], ["low", "medium", "high"]),
      ["low", "medium", "high"],
    );
    assert.deepEqual(intersectReasoningEfforts(["low", "high"], undefined), ["low", "high"]);
    assert.deepEqual(intersectReasoningEfforts(undefined, ["medium", "high"]), ["medium", "high"]);
    assert.deepEqual(intersectReasoningEfforts([], ["low", "high"]), []);
    assert.deepEqual(intersectReasoningEfforts(["low"], []), []);
    assert.equal(intersectReasoningEfforts(undefined, undefined), undefined);
  });

  it("clamps requested reasoningEffort downward to nearest supported level per Contract A", () => {
    assert.deepEqual(clampReasoningEffort("max", ["low", "medium", "high"]), {
      value: "high",
      clamped: true,
      reason: "clamped-down",
    });
    assert.deepEqual(clampReasoningEffort("xhigh", ["low", "medium", "high"]), {
      value: "high",
      clamped: true,
      reason: "clamped-down",
    });
    assert.deepEqual(clampReasoningEffort("minimal", ["low", "medium", "high"]), {
      value: "low",
      clamped: true,
      reason: "clamped-up-lowest",
    });
    assert.deepEqual(clampReasoningEffort("HIGH", ["low", "medium", "high"]), {
      value: "high",
      clamped: false,
      reason: "exact",
    });
    assert.deepEqual(clampReasoningEffort("high", []), {
      value: undefined,
      clamped: false,
      reason: "unsupported-empty",
    });
    assert.deepEqual(clampReasoningEffort("high", undefined), {
      value: "high",
      clamped: false,
    });
    assert.deepEqual(clampReasoningEffort("turbo", ["low", "high"]), {
      value: undefined,
      clamped: false,
    });
    assert.deepEqual(clampReasoningEffort("", ["low", "high"]), {
      value: undefined,
      clamped: false,
    });
  });

  it("normalizes cross-provider model IDs and scores full vs bare matches per Contract B", () => {
    assert.deepEqual(normalizeModelKey("openai/gpt-5.4"), { full: "openai/gpt-5.4", bare: "gpt-5.4" });
    assert.deepEqual(normalizeModelKey("  GLM-5  "), { full: "glm-5", bare: "glm-5" });
    assert.equal(normalizeModelKey(""), null);
    assert.equal(matchNormalizedModelKey(normalizeModelKey("anthropic/claude-opus-4-6")!, "Anthropic/Claude-Opus-4-6"), 2);
    assert.equal(matchNormalizedModelKey(normalizeModelKey("opencode-go/glm-5")!, "glm-5"), 1);
    assert.equal(matchNormalizedModelKey(normalizeModelKey("zhipu/glm-5")!, "opencode-go/glm-5"), 1);
    assert.equal(matchNormalizedModelKey(normalizeModelKey("gpt-5.4")!, "deepseek-chat"), 0);
  });
});

describe("Identity workbench cross-gateway one-click fill discovery & UI rendering", () => {
  const opencodeGo: IdentityGatewaySummary = {
    id: "opencode-go",
    name: "OpenCode Go",
    entryKind: "provider",
    protocols: ["openai-chat", "anthropic-messages"],
    nativeProtocols: ["anthropic-messages"],
    models: [{ id: "glm-5", label: "GLM-5" }],
  };

  const authErrorGateway: IdentityGatewaySummary = {
    id: "auth-err-gw",
    name: "认证错误网关",
    entryKind: "provider",
    protocols: ["anthropic-messages"],
    nativeProtocols: ["anthropic-messages"],
    models: [{ id: "zhipu/glm-5", label: "GLM-5" }],
  };

  const noProtocolGateway: IdentityGatewaySummary = {
    id: "no-proto-gw",
    name: "未声明协议网关",
    entryKind: "provider",
    models: [{ id: "glm-5" }],
  };

  const emptyGroupGateway: IdentityGatewaySummary = {
    id: "empty-pool",
    name: "空聚合组",
    entryKind: "group",
    protocols: ["openai-chat"],
    routeCount: 0,
    virtualModels: [{ id: "glm-5", displayName: "GLM-5", exposed: true }],
  };

  const claudeHarness = makeHarness({
    id: "claude-code",
    name: "Claude Code",
    targetId: "claude-code",
    capabilities: {
      modelOverride: true,
      supportedModelProtocols: ["anthropic-messages"],
      reasoningEfforts: ["low", "medium", "high", "max"],
    },
  });

  const ungrantedHarness = makeHarness({
    id: "claude-ungranted",
    name: "Claude Ungranted",
    targetId: "claude-code",
    granted: false,
    capabilities: {
      modelOverride: true,
      supportedModelProtocols: ["anthropic-messages"],
      reasoningEfforts: ["low", "medium", "high", "max"],
    },
  });

  const noOverrideHarness = makeHarness({
    id: "fixed-cli",
    name: "Fixed CLI",
    targetId: "fixed-cli",
    capabilities: {
      modelOverride: false,
      supportedModelProtocols: ["openai-chat"],
      reasoningEfforts: ["low", "high"],
    },
  });

  const codexHarness = makeHarness({
    id: "codex",
    name: "Codex",
    targetId: "codex",
    capabilities: {
      modelOverride: true,
      supportedModelProtocols: ["openai-chat", "openai-responses"],
      reasoningEfforts: ["low", "medium", "high"],
    },
  });

  it("excludes ungranted/non-override/protocol-less routes, downranks auth-error gateways, and clamps per-model efforts", () => {
    const discoveredModelsByHarness = new Map([
      [
        "claude-code",
        {
          models: [{ id: "glm-5", reasoningEfforts: ["low", "medium", "high"] }],
          source: "cli" as const,
        },
      ],
    ]);
    const gatewayQuotasById = new Map<string, UnifiedQuotaSnapshot>([
      [
        "auth-err-gw",
        {
          scope: "gateway",
          scopeId: "auth-err-gw",
          state: "unknown",
          source: "adapter-query",
          errorKind: "auth",
          checkedAt: "2026-12-17T00:00:00Z",
          windows: [],
        },
      ],
    ]);

    // Skips ungranted harness, modelOverride=false harness, protocol-less gateway, and empty group;
    // downranks auth-error gateway even though it has exact model ID match;
    // clamps engine max -> model high via discovered per-model efforts.
    const top = findCrossGatewayFillSuggestion({
      recommendedModel: "zhipu/glm-5",
      recommendedHarness: "claude-code",
      recommendedEffort: "max",
      gateways: [noProtocolGateway, emptyGroupGateway, authErrorGateway, opencodeGo],
      harnesses: [ungrantedHarness, noOverrideHarness, codexHarness, claudeHarness],
      gatewayQuotasById,
      discoveredModelsByHarness,
    });

    assert.ok(top);
    assert.equal(top.gatewayId, "opencode-go");
    assert.equal(top.harnessId, "claude-code");
    assert.equal(top.model, "glm-5");
    assert.equal(top.reasoningEffort, "high");
    assert.equal(top.recommendedEffort, "max");
    assert.equal(top.effortClamped, true);

    // Explicitly empty model reasoningEfforts clears effort and flags effortUnsupported
    const emptyEffortTop = findCrossGatewayFillSuggestion({
      recommendedModel: "zhipu/glm-5",
      recommendedHarness: "claude-code",
      recommendedEffort: "max",
      gateways: [opencodeGo],
      harnesses: [claudeHarness],
      discoveredModelsByHarness: new Map([
        ["claude-code", { models: [{ id: "glm-5", reasoningEfforts: [] }], source: "cli" as const }],
      ]),
    });
    assert.ok(emptyEffortTop);
    assert.equal(emptyEffortTop.reasoningEffort, undefined);
    assert.equal(emptyEffortTop.effortClamped, false);
    assert.equal(emptyEffortTop.effortUnsupported, true);

    // Returns null when only ungranted / modelOverride=false / protocol-less routes exist
    assert.equal(
      findCrossGatewayFillSuggestion({
        recommendedModel: "zhipu/glm-5",
        gateways: [noProtocolGateway, emptyGroupGateway],
        harnesses: [ungrantedHarness, noOverrideHarness],
      }),
      null,
    );
  });

  it("renders single banner cross-gateway one-click fill button (no duplicate inline CTA) and clamped effort note", () => {
    const selected: IdentityWorkbenchItem = {
      id: "market-glm-agent",
      ref: { identity: "market-glm-agent" },
      name: "市场智谱助手",
      default: false,
      pendingSetup: true,
      issues: [],
      userTags: [],
      fromMarket: true,
      marketCategories: [],
      marketRecommendations: {
        harness: "codex",
        gateway: "missing-author-gateway",
        model: "zhipu/glm-5",
        reasoningEffort: "max",
      },
      document: {
        id: "market-glm-agent",
        name: "市场智谱助手",
      },
    };
    const draft: IdentityDraft = {
      id: "market-glm-agent",
      name: "市场智谱助手",
      avatar: "",
      harness: "",
      model: "",
      reasoningEffort: "",
      contextWindowTokens: "",
      permissionMode: "inherit",
      supplyMode: "native",
      accountPool: true,
      accountId: "",
      gateway: "",
      systemPrompt: "",
      draftUserTags: [],
      tools: [],
    };
    const gateways = [opencodeGo];
    const gatewaysById = new Map(gateways.map((g) => [g.id, g]));

    const adaptersByTarget = new Map([
      ["codex", { targetId: "codex", displayName: "Codex CLI", kind: "cli" as const }],
      ["claude-code", { targetId: "claude-code", displayName: "Claude Code", kind: "cli" as const }],
    ]);

    const html = renderToStaticMarkup(
      <IdentityDerivedDetail
        creating={false}
        selected={selected}
        draft={draft}
        basicDirty={false}
        toolsPromptDirty={false}
        draftChangeToken={0}
        saving={false}
        busyKey={null}
        checkingAccountId={null}
        harnesses={[{ ...codexHarness, name: "codex" }, claudeHarness]}
        adaptersByTarget={adaptersByTarget}
        tools={[]}
        gateways={gateways}
        gatewaysById={gatewaysById}
        accounts={[]}
        accountsById={new Map()}
        harnessQuotasById={new Map()}
        allTags={[]}
        isMobile={false}
        onBack={noop}
        onCancelCreate={noop}
        onDraftChange={noop}
        onCreateSave={noop}
        onJumpBase={noop}
        onRefreshAccountStatus={noop}
        onReloadAccounts={noop}
        onRefreshCatalog={noop}
        onCopy={noop}
        onRemove={noop}
        onLaunch={noop}
        onOpenDesktop={noop}
        onOpenBrowser={noop}
        onOpenShellDebug={noop}
      />,
    );

    assert.ok(html.includes("sp-idw-setup-banner"));
    assert.ok(html.includes('data-action="banner-apply-cross-gateway"'));
    assert.equal(html.includes('data-action="apply-cross-gateway-inline"'), false);
    assert.ok(html.includes(">一键填入<") || html.includes(">One-click fill<"));
    assert.ok(html.includes(">选用推荐引擎<") || html.includes(">Use recommended engine<"));
    assert.equal(html.includes("sp-button--quiet\" data-action=\"banner-apply-rec-harness\""), false);
    assert.ok(html.includes("OpenCode Go"));
    assert.ok(html.includes("Codex CLI"));
    assert.ok(html.includes("glm-5"));
    assert.ok(html.includes("由 max 对齐为 high") || html.includes("aligned from max to high"));
  });
});
