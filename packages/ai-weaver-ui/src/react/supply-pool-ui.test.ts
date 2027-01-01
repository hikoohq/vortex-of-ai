import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  HarnessSupplyPoolDocument,
  IdentitySupplyConfig,
  SupplyIdentityOverride,
  UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import {
  buildIdentityFullDocument,
  buildIdentityInheritanceTree,
  buildQuickLaunchRequest,
  createDraftFromIdentity,
  describeIdentityOverrides,
  getIdentitySupplyMode,
  isIdentityBasicDirty,
  normalizeWorkbenchItem,
  resolveDerivedCoreSpecs,
  type IdentityGatewaySummary,
} from "./identity-workbench/model.js";
import { IdentityTreeRow } from "./identity-workbench/IdentityTreeRow.js";
import {
  buildReverseOverridesSummary,
  buildSupplyPoolAccountsSyncKey,
  enableSupplyEntryInDraft,
  extractUniqueLockedWhitelistModel,
  formatCompactSupplyQuotaLabel,
  formatThresholdDraftValue,
  listCompatibleManagedGateways,
  listGatewayLockableModels,
  pruneStaleFollowBaseOffOverrides,
  resolveUniqueLockedModel,
  thresholdsToDraft,
  validateThresholdDraft,
  withPendingGatewayWhitelistEntries,
} from "./identity-workbench/supply-pool-model.js";
import { quotaToDisplaySnapshot } from "./identity-workbench/account-pool-view.js";

describe("Supply Pool UI pure model & rendering invariants", () => {
  it("keeps soft/hard thresholds blank (0% disabled) by default and strictly enforces 0 <= hard <= soft <= 100", () => {
    assert.equal(formatThresholdDraftValue(undefined), "");
    assert.equal(formatThresholdDraftValue(null), "");
    assert.equal(formatThresholdDraftValue(0), "");
    assert.deepEqual(thresholdsToDraft(undefined), { soft: "", hard: "" });
    assert.deepEqual(thresholdsToDraft({ softThresholdPercent: 0, hardThresholdPercent: 0 }), {
      soft: "",
      hard: "",
    });

    const blankCheck = validateThresholdDraft({ soft: "", hard: "" });
    assert.equal(blankCheck.valid, true);
    if (blankCheck.valid) {
      assert.deepEqual(blankCheck.value, { softThresholdPercent: 0, hardThresholdPercent: 0 });
    }

    const softOnly = validateThresholdDraft({ soft: "20", hard: "" });
    assert.equal(softOnly.valid, true);
    if (softOnly.valid) {
      assert.deepEqual(softOnly.value, { softThresholdPercent: 20, hardThresholdPercent: 0 });
    }

    const both = validateThresholdDraft({ soft: "20", hard: "5" });
    assert.equal(both.valid, true);
    if (both.valid) {
      assert.deepEqual(both.value, { softThresholdPercent: 20, hardThresholdPercent: 5 });
    }

    // Rejects hard > soft (including blank soft + positive hard) and out-of-range values with per-field invalidField
    const hardGtBlankSoft = validateThresholdDraft({ soft: "", hard: "5" });
    assert.equal(hardGtBlankSoft.valid, false);
    if (!hardGtBlankSoft.valid) assert.equal(hardGtBlankSoft.invalidField, "both");

    const hardGtSoft = validateThresholdDraft({ soft: "10", hard: "15" });
    assert.equal(hardGtSoft.valid, false);
    if (!hardGtSoft.valid) assert.equal(hardGtSoft.invalidField, "both");

    const softNeg = validateThresholdDraft({ soft: "-1", hard: "0" });
    assert.equal(softNeg.valid, false);
    if (!softNeg.valid) assert.equal(softNeg.invalidField, "soft");

    const softOver = validateThresholdDraft({ soft: "101", hard: "5" });
    assert.equal(softOver.valid, false);
    if (!softOver.valid) assert.equal(softOver.invalidField, "soft");

    const softNaN = validateThresholdDraft({ soft: "abc", hard: "0" });
    assert.equal(softNaN.valid, false);
    if (!softNaN.valid) assert.equal(softNaN.invalidField, "soft");

    const hardNaN = validateThresholdDraft({ soft: "20", hard: "xyz" });
    assert.equal(hardNaN.valid, false);
    if (!hardNaN.valid) assert.equal(hardNaN.invalidField, "hard");
  });

  it("excludes external gateways and wildcard '*' models from lockable base supply pool candidates", () => {
    const gateways: IdentityGatewaySummary[] = [
      {
        id: "gw-ext",
        name: "External Direct",
        entryKind: "external",
        protocol: "openai-responses",
        models: [{ id: "gpt-5" }],
      },
      {
        id: "gw-group",
        name: "OpenCode Group",
        entryKind: "group",
        protocols: ["openai-chat"],
        models: [{ id: "*" }, { id: "kimi-k2.5" }, { id: "deepseek-r1" }],
      },
      {
        id: "gw-incompat",
        name: "Anthropic Only",
        entryKind: "provider",
        protocols: ["anthropic-messages"],
        models: [{ id: "claude-sonnet-4" }],
      },
    ];

    const compatible = listCompatibleManagedGateways(gateways, {
      modelOverride: true,
      supportedModelProtocols: ["openai-chat", "openai-responses"],
    });
    assert.deepEqual(compatible.map((g) => g.id), ["gw-group"]);
    assert.deepEqual(listGatewayLockableModels(compatible[0]), ["kimi-k2.5", "deepseek-r1"]);
  });

  it("aggregates IDE reverse overrides (force-on/off, legacy native lock, dedicated whitelist, advanced) and resolves locked models", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const pool: HarnessSupplyPoolDocument = {
        specVersion: "1",
        targetId: "codex-cli",
        entries: [
          { id: "acct:native-codex-cli", kind: "account", accountId: "native-codex-cli", enabled: true },
          { id: "gw:gw-go:kimi-k2.5", kind: "gateway", gatewayId: "gw-go", lockedModelId: "kimi-k2.5", enabled: false },
        ],
        policy: { strategy: "priority", softThresholdPercent: 0, hardThresholdPercent: 0 },
      };
      const overrides: SupplyIdentityOverride[] = [
        {
          identityId: "legacy-native",
          name: "旧原生身份",
          supply: { mode: "locked-whitelist", whitelist: ["acct:native-codex-cli"] },
        },
        {
          identityId: "go-whale",
          name: "大肥鱼",
          supply: { mode: "locked-whitelist", whitelist: ["gw:gw-go:kimi-k2.5"] },
        },
        {
          identityId: "custom-cat",
          name: "定制猫猫",
          supply: {
            mode: "follow-base",
            overrides: { "gw:gw-go:kimi-k2.5": "on" },
            strategyOverride: "free-first",
          },
        },
      ];
      const gwMap = new Map<string, IdentityGatewaySummary>([
        ["gw-go", { id: "gw-go", name: "OpenCode Go", entryKind: "group", protocols: ["openai-chat"] }],
      ]);
      const summary = buildReverseOverridesSummary(pool, overrides, {
        accountsById: new Map(),
        gatewaysById: gwMap,
      });
      assert.equal(summary.totalIdentities, 3);
      assert.equal(summary.identities.find((i) => i.identityId === "legacy-native")?.isLegacyNativeLock, true);
      assert.equal(summary.byEntryId.get("gw:gw-go:kimi-k2.5")?.length, 2);

      // Single locked gateway model locks identity model selector; mixed entries keep selector unlocked.
      assert.equal(
        resolveUniqueLockedModel(pool, { mode: "locked-whitelist", whitelist: ["gw:gw-go:kimi-k2.5"] }).lockedModelId,
        "kimi-k2.5",
      );
      assert.equal(
        resolveUniqueLockedModel(pool, {
          mode: "follow-base",
          overrides: { "gw:gw-go:kimi-k2.5": "on" },
        }).lockedModelId,
        null,
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("persists IdentitySupplyConfig cleanly and forwards pinnedSupplyId only for non-resume CLI launches", () => {
    const supply: IdentitySupplyConfig = {
      mode: "follow-base",
      overrides: { "gw:gw-go:kimi-k2.5": "on" },
    };
    const item = normalizeWorkbenchItem({
      ref: { identity: "dev-1" },
      id: "dev-1",
      default: false,
      name: "Dev",
      harnessId: "codex-main",
      targetId: "codex-cli",
      supply,
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: { specVersion: "1", harness: "codex-main", name: "Dev", supply },
    });
    const draft = createDraftFromIdentity("codex-main", item);
    assert.equal(isIdentityBasicDirty(draft, item), false);
    const edited = { ...draft, supply: { mode: "locked-whitelist" as const, whitelist: ["gw:gw-go:kimi-k2.5"] } };
    assert.equal(isIdentityBasicDirty(edited, item), true);
    const doc = buildIdentityFullDocument(edited, item);
    assert.deepEqual(doc.supply, { mode: "locked-whitelist", whitelist: ["gw:gw-go:kimi-k2.5"] });
    assert.equal("gateway" in doc, false);
    assert.equal("accountId" in doc, false);

    const cliReq = buildQuickLaunchRequest({
      terminalApp: "cli-workbench",
      targetRef: { identity: "dev-1" },
      cwd: "/tmp/work",
      pinnedSupplyId: "gw:gw-go:kimi-k2.5",
    });
    assert.equal(cliReq.method, "sessions.openTui");
    assert.equal("pinnedSupplyId" in cliReq.params ? cliReq.params.pinnedSupplyId : undefined, "gw:gw-go:kimi-k2.5");

    const resumeReq = buildQuickLaunchRequest({
      terminalApp: "cli-workbench",
      targetRef: { identity: "dev-1" },
      recordId: "rec-1",
      pinnedSupplyId: "gw:gw-go:kimi-k2.5",
    });
    assert.equal("pinnedSupplyId" in resumeReq.params, false);
  });

  it("renders IdentityTreeRow resolved supply binding with 5H 80% and zero '剩' character", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const now = Date.now();
      const snapshot: UnifiedQuotaSnapshot = {
        scope: "account",
        scopeId: "acc-1",
        state: "ok",
        source: "adapter-query",
        checkedAt: new Date(now - 30_000).toISOString(),
        windows: [{ key: "5h", usedPercent: 20, resetsAt: new Date(now + 3 * 3_600_000).toISOString() }],
      };
      const displaySnap = quotaToDisplaySnapshot(snapshot, now);
      const compact = formatCompactSupplyQuotaLabel(displaySnap, "zh-CN", now);
      assert.equal(compact, "5H 80%");
      assert.equal(compact?.includes("剩"), false);

      const item = normalizeWorkbenchItem({
        ref: { identity: "cat-1" },
        id: "cat-1",
        default: false,
        name: "猫猫",
        harnessId: "codex-main",
        targetId: "codex-cli",
        supply: { mode: "follow-base" },
        userTags: [],
        fromMarket: false,
        marketCategories: [],
        issues: [],
        document: { specVersion: "1", harness: "codex-main", name: "猫猫", supply: { mode: "follow-base" } },
      });
      const html = renderToStaticMarkup(
        createElement(IdentityTreeRow, {
          item,
          harness: null,
          resolvedSupply: {
            sourceLabel: "主力订阅",
            sourceKind: "account",
            snapshot: displaySnap,
          },
          accountsLoaded: true,
          nowMs: now,
          selected: false,
          launchBlocked: false,
          onSelect: () => {},
          onQuickLaunch: () => {},
        }),
      );
      assert.match(html, /主力订阅/);
      assert.match(html, /5H 80%/);
      assert.equal(html.includes("剩"), false);
    } finally {
      i18n.set(prev);
    }
  });

  it("F-04: display filter hides only deleted follow-base force-off accounts while keeping live and non-off refs", () => {
    const knownAccounts = new Set(["acct:native-codex-cli", "acct:live"]);
    assert.deepEqual(
      pruneStaleFollowBaseOffOverrides(
        {
          mode: "follow-base",
          overrides: { "acct:deleted-off": "off", "acct:live": "off" },
          orderOverride: ["acct:native-codex-cli", "acct:deleted-off", "acct:dangling-no-off"],
          entryThresholdsOverride: {
            "acct:deleted-off": { softThresholdPercent: 20, hardThresholdPercent: 5 },
            "acct:dangling-no-off": { softThresholdPercent: 30, hardThresholdPercent: 10 },
          },
        },
        knownAccounts,
      ),
      {
        mode: "follow-base",
        overrides: { "acct:live": "off" },
        orderOverride: ["acct:native-codex-cli", "acct:dangling-no-off"],
        entryThresholdsOverride: { "acct:dangling-no-off": { softThresholdPercent: 30, hardThresholdPercent: 10 } },
      },
    );
  });

  it("F-06: projects pending locked-whitelist gateway model into displayed pool before save and ignores wildcard/unknown gateways", () => {
    const pool: HarnessSupplyPoolDocument = {
      specVersion: "1",
      targetId: "codex-cli",
      entries: [{ id: "acct:native-codex-cli", kind: "account", accountId: "native-codex-cli", enabled: true }],
      policy: { strategy: "priority", softThresholdPercent: 0, hardThresholdPercent: 0 },
    };
    const gatewaysById = new Map<string, IdentityGatewaySummary>([
      ["gw-multi", { id: "gw-multi", name: "Multi GW", entryKind: "provider", protocols: ["openai-responses"] }],
    ]);
    const supply: IdentitySupplyConfig = { mode: "locked-whitelist", whitelist: ["gw:gw-multi:gpt-5"] };
    const displayPool = withPendingGatewayWhitelistEntries(pool, supply, gatewaysById);
    assert.equal(displayPool.entries.some((e) => e.id === "gw:gw-multi:gpt-5" && !e.enabled), true);
    assert.equal(resolveUniqueLockedModel(displayPool, supply).lockedModelId, "gpt-5");

    assert.equal(
      withPendingGatewayWhitelistEntries(pool, { mode: "locked-whitelist", whitelist: ["gw:gw-multi:*", "gw:unknown:gpt-5"] }, gatewaysById),
      pool,
    );
  });

  it("F-05: enableSupplyEntryInDraft preserves unsaved force-off and overrides when adding a new source", () => {
    const unsavedFollow: IdentitySupplyConfig = {
      mode: "follow-base",
      overrides: { "acct:native-codex-cli": "off" },
      strategyOverride: "free-first",
    };
    assert.deepEqual(enableSupplyEntryInDraft(unsavedFollow, "gw:gw-go:kimi-k2.5"), {
      mode: "follow-base",
      overrides: { "acct:native-codex-cli": "off", "gw:gw-go:kimi-k2.5": "on" },
      strategyOverride: "free-first",
    });

    const locked: IdentitySupplyConfig = { mode: "locked-whitelist", whitelist: ["acct:native-codex-cli"] };
    assert.deepEqual(enableSupplyEntryInDraft(locked, "gw:gw-go:kimi-k2.5"), {
      mode: "locked-whitelist",
      whitelist: ["acct:native-codex-cli", "gw:gw-go:kimi-k2.5"],
    });
  });

  it("H1/H2: classifies locked-whitelist gateway identities as gateway and surfaces locked model over inherited base model", () => {
    const gwSupply: IdentitySupplyConfig = { mode: "locked-whitelist", whitelist: ["gw:gw-f06:claude-opus-4-6"] };
    const item = normalizeWorkbenchItem({
      ref: { identity: "f06-id" },
      id: "f06-id",
      default: false,
      name: "F06",
      harnessId: "claude-main",
      targetId: "claude-code",
      model: "claude-sonnet-4-6",
      supply: gwSupply,
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: { specVersion: "1", harness: "claude-main", name: "F06", supply: gwSupply },
    });
    assert.equal(getIdentitySupplyMode(item), "gateway");
    const groups = buildIdentityInheritanceTree(
      [{ id: "claude-main", name: "Claude", targetId: "claude-code", entryPath: "/bin/claude", resolvedEntry: "/bin/claude", available: true, granted: true, defaultModel: "claude-sonnet-4-6", usedBy: [] }],
      [item],
      { query: "", supply: ["gateway"] },
    );
    assert.deepEqual(groups.flatMap((g) => g.children.map((c) => c.id)), ["f06-id"]);
    const chips = describeIdentityOverrides(item, new Map(), new Map([["gw-f06", { id: "gw-f06", name: "F06 GW", entryKind: "provider" }]]));
    assert.equal(chips.find((c) => c.key === "model")?.label, "claude-opus-4-6");
    // Combo whitelist (account + locked gateway, regardless of order) extracts the unique locked gateway model without needing resolvedSupply.
    const comboSupply: IdentitySupplyConfig = { mode: "locked-whitelist", whitelist: ["acct:w23-r2-private", "gw:gw-f06:claude-opus-4-6"] };
    assert.equal(extractUniqueLockedWhitelistModel(comboSupply), "claude-opus-4-6");
    assert.equal(extractUniqueLockedWhitelistModel({ mode: "locked-whitelist", whitelist: ["gw:gw-f06:claude-opus-4-6", "acct:w23-r2-private"] }), "claude-opus-4-6");
    assert.equal(extractUniqueLockedWhitelistModel({ mode: "locked-whitelist", whitelist: ["acct:w23-r2-private"] }), null);
    assert.equal(extractUniqueLockedWhitelistModel({ mode: "locked-whitelist", whitelist: ["gw:g1:claude-opus-4-6", "gw:g2:claude-sonnet-4-6"] }), null);
    const comboItem = normalizeWorkbenchItem({ ...item, supply: comboSupply });
    assert.equal(describeIdentityOverrides(comboItem, new Map(), new Map()).find((c) => c.key === "model")?.label, "claude-opus-4-6");
    const specs = resolveDerivedCoreSpecs({
      draft: createDraftFromIdentity("claude-main", item),
      engineName: "Claude",
      candidates: [],
      harnessDefaultModel: "claude-sonnet-4-6",
      lockedModelId: "claude-opus-4-6",
    });
    assert.equal(specs.find((s) => s.key === "model")?.value, "claude-opus-4-6");
  });

  it("D2-05: tracks enabled state in supply pool sync key and subscribes to HARNESS_ACCOUNTS_CHANGED_EVENT", () => {
    const before = buildSupplyPoolAccountsSyncKey([
      { id: "native-codex-cli", enabled: true },
      { id: "acct-a", enabled: true },
    ]);
    const toggledOff = buildSupplyPoolAccountsSyncKey([
      { id: "native-codex-cli", enabled: true },
      { id: "acct-a", enabled: false },
    ]);
    const reordered = buildSupplyPoolAccountsSyncKey([
      { id: "acct-a", enabled: true },
      { id: "native-codex-cli", enabled: true },
    ]);
    assert.notEqual(before, toggledOff);
    assert.notEqual(before, reordered);
    const panelJs = readFileSync(new URL("./identity-workbench/HarnessSupplyPoolPanel.js", import.meta.url), "utf8");
    assert.doesNotMatch(panelJs, /"harnessAccounts\.changed"/);
    assert.match(panelJs, /HARNESS_ACCOUNTS_CHANGED_EVENT/);
  });
});
