import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_UI_PREFERENCES, type UiBridge } from "@hikoo-core/ai-law-contracts";
import { type FakeElement, getReactProps, withFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { MarketCatalogList } from "./market-catalog-list.js";
import { filterMarketItems } from "./market-model.js";
import { formatMarketChoiceRouteLabel, formatMarketFieldLabel, MarketInstallPanel, prunePackageChoices } from "./market-install-panel.js";
import { PaperToastProvider } from "./paper-toast.js";
import {
  buildNewBindChoiceForRoute,
  buildQuickModeBindings,
  partitionMarketConfirmations,
  resolveSecretaryIdentityConflictState,
  type MarketChange,
  type MarketIdentitySelectionPlan,
  type MarketInstaller,
  type MarketLocalReadyRouteOption,
  type MarketOptions,
  type MarketPackage,
  type MarketPin,
} from "./market-preview-model.js";

const noop = () => {};

describe("4-choice placement & readable label pure helpers", () => {
  it("buildNewBindChoiceForRoute prefills same model, allows cheap substitute, and clamps effort", () => {
    const gatewayRoute: MarketLocalReadyRouteOption = {
      routeKey: "gateway:claude-code:opencode-go",
      harnessId: "claude-code",
      harnessName: "Claude Code",
      supply: { mode: "gateway", gatewayId: "opencode-go" },
      gatewayName: "OpenCode Go",
      canOverrideModel: true,
      models: [
        { id: "deepseek-chat", supportedEfforts: [] },
        { id: "anthropic/claude-opus-5-5", supportedEfforts: ["low", "medium", "high"] },
      ],
    };

    const sameModel = buildNewBindChoiceForRoute(gatewayRoute, { model: "claude-opus-5-5", reasoningEffort: "max" });
    assert.deepEqual(sameModel, {
      mode: "new-bind",
      harnessId: "claude-code",
      supply: { mode: "gateway", gatewayId: "opencode-go" },
      modelChoice: { mode: "explicit", model: "anthropic/claude-opus-5-5" },
      reasoningEffortChoice: "high",
    });

    const cheapSub = buildNewBindChoiceForRoute(gatewayRoute, { model: "claude-opus-5-5", reasoningEffort: "max" }, "deepseek-chat");
    assert.deepEqual(cheapSub, {
      mode: "new-bind",
      harnessId: "claude-code",
      supply: { mode: "gateway", gatewayId: "opencode-go" },
      modelChoice: { mode: "explicit", model: "deepseek-chat" },
      reasoningEffortChoice: null,
    });
  });

  it("buildQuickModeBindings omits unmatched identities so empty chains trigger backend SEAT_IDENTITY_REQUIRED", () => {
    const plan: MarketIdentitySelectionPlan = {
      isUpgrade: false,
      localReadyIdentities: [{ localId: "b-local", name: "圣女", harnessId: "antigravity-cli", model: "claude-opus-5-5", reasoningEffort: "high" }],
      localReadyRoutes: [],
      identities: [
        { depMarketId: "identity-templates/a", templateIdentityId: "a", name: "猫猫", usedBySeats: ["lead"], rankedLocalIdentities: [{ localId: "b-local", tier: "other-ready", sameEngine: false, exactEffortMatch: false }], effectiveChoice: { mode: "pending" }, userSelected: false },
        { depMarketId: "identity-templates/b", templateIdentityId: "b", name: "圣女", usedBySeats: ["lead"], rankedLocalIdentities: [{ localId: "b-local", tier: "same-model-diff", sameEngine: false, exactEffortMatch: false, recommendedEffort: "max" }], effectiveChoice: { mode: "pending" }, userSelected: false },
        { depMarketId: "identity-templates/c", templateIdentityId: "c", name: "大肥鱼", usedBySeats: ["lead"], rankedLocalIdentities: [{ localId: "b-local", tier: "other-ready", sameEngine: false, exactEffortMatch: false }], effectiveChoice: { mode: "pending" }, userSelected: false },
        { depMarketId: "identity-templates/d", templateIdentityId: "d", name: "龙女", usedBySeats: ["ops"], rankedLocalIdentities: [{ localId: "b-local", tier: "other-ready", sameEngine: false, exactEffortMatch: false }], effectiveChoice: { mode: "pending" }, userSelected: false },
      ],
      seats: [
        {
          seatKey: "lead", seatName: "负责人", effectiveFallbacks: ["b", "c"], allOmitted: false,
          entries: [
            { depMarketId: "identity-templates/a", templateIdentityId: "a", name: "猫猫", role: "primary", position: 0, effectiveChoice: { mode: "pending" } },
            { depMarketId: "identity-templates/b", templateIdentityId: "b", name: "圣女", role: "fallback", position: 1, effectiveChoice: { mode: "pending" } },
            { depMarketId: "identity-templates/c", templateIdentityId: "c", name: "大肥鱼", role: "fallback", position: 2, effectiveChoice: { mode: "pending" } },
          ],
        },
        {
          seatKey: "ops", seatName: "运维", effectiveFallbacks: [], allOmitted: false,
          entries: [
            { depMarketId: "identity-templates/d", templateIdentityId: "d", name: "龙女", role: "primary", position: 0, effectiveChoice: { mode: "pending" } },
          ],
        },
      ],
    };

    const localOnly = buildQuickModeBindings(plan, "local-only");
    assert.deepEqual(localOnly["identity-templates/a"], { mode: "omit" });
    assert.deepEqual(localOnly["identity-templates/b"], { mode: "use-existing", localId: "b-local" });
    assert.deepEqual(localOnly["identity-templates/c"], { mode: "omit" });
    // B6①: Seat "ops" has no matched local identity -> omitted rather than silently creating pending.
    assert.deepEqual(localOnly["identity-templates/d"], { mode: "omit" });

    const restored = buildQuickModeBindings({
      ...plan,
      identities: plan.identities.map((i) => ({ ...i, effectiveChoice: localOnly[i.depMarketId] })),
    }, "all");
    assert.deepEqual(restored["identity-templates/a"], { mode: "pending" });
    assert.deepEqual(restored["identity-templates/b"], { mode: "use-existing", localId: "b-local" });
    assert.deepEqual(restored["identity-templates/c"], { mode: "pending" });
    assert.deepEqual(restored["identity-templates/d"], { mode: "pending" });
  });

  it("formatMarketFieldLabel translates nested dot and bracket member/fallback paths cleanly in ZH and EN", () => {
    assert.equal(formatMarketFieldLabel("group-template", "fallback.mode", false), "降级模式");
    assert.equal(formatMarketFieldLabel("group-template", "fallback.maxWaitHours", false), "自动降级阈值");
    assert.equal(formatMarketFieldLabel("group-template", "members.tech-lead.fallbackIdentities", false), "岗位「tech-lead」替补身份链");
    assert.equal(formatMarketFieldLabel("group-template", "members[tech-lead].fallbackIdentities", false), "岗位「tech-lead」替补身份链");
    assert.equal(formatMarketFieldLabel("group-template", "members[tech-lead].fallbackIdentities", true), 'Role "tech-lead" · Fallback identities');
    assert.equal(formatMarketFieldLabel("secretary", "fallbackIdentityHints[saintess].model", false), "替补「saintess」推荐 · 模型");
    assert.equal(formatMarketFieldLabel("skill", "files.SKILL\\.md.contentBase64", false), "SKILL.md 正文");
    assert.equal(formatMarketFieldLabel("skill", "files.SKILL\\.md.contentBase64", true), "SKILL.md content");
    assert.equal(formatMarketFieldLabel("skill", "files.scripts/run\\.sh.mode", false), "文件权限 · scripts/run.sh");
  });

  it("F-11: formatMarketChoiceRouteLabel preserves gateway and account route labels even when absent from ready routes", () => {
    const routes: MarketLocalReadyRouteOption[] = [
      { routeKey: "native:codex-main", harnessId: "codex-main", harnessName: "Codex", supply: { mode: "native" }, canOverrideModel: true, models: [] },
      { routeKey: "gateway:codex-main:gw-paid", harnessId: "codex-main", harnessName: "Codex", supply: { mode: "gateway", gatewayId: "gw-paid" }, gatewayName: "Paid GW", canOverrideModel: true, models: [] },
    ];
    const gatewaysById = new Map([["gw-offline", { id: "gw-offline", name: "Offline Paid GW" }]]);

    assert.equal(formatMarketChoiceRouteLabel({ mode: "new-bind", harnessId: "codex-main", supply: { mode: "gateway", gatewayId: "gw-paid" } }, routes, gatewaysById, false), "Codex · Paid GW");
    assert.equal(formatMarketChoiceRouteLabel({ mode: "new-bind", harnessId: "codex-main", supply: { mode: "gateway", gatewayId: "gw-offline" } }, routes, gatewaysById, false), "Codex · Offline Paid GW");
    assert.equal(formatMarketChoiceRouteLabel({ mode: "new-bind", harnessId: "codex-main", supply: { mode: "account", accountId: "acct-pro" } }, routes, gatewaysById, false), "Codex · 已绑定订阅号");
    assert.equal(formatMarketChoiceRouteLabel({ mode: "new-bind", harnessId: "codex-main", supply: { mode: "account", accountId: "acct-pro" } }, routes, gatewaysById, true), "Codex · Bound account");
    assert.equal(formatMarketChoiceRouteLabel({ mode: "new-bind", harnessId: "codex-main", supply: { mode: "native" } }, routes, gatewaysById, false), "Codex（原生）");
    assert.equal(formatMarketChoiceRouteLabel({ mode: "new-bind", harnessId: "codex-main", supply: { mode: "native" } }, routes, gatewaysById, true), "Codex (Native)");
  });

  it("partitionMarketConfirmations isolates dangling-combination reviews from generic security reviews", () => {
    const danglingChange: MarketChange = {
      packageId: "mcps/playwright",
      target: { kind: "mcp", id: "playwright" },
      action: "create",
      fields: [],
      confirmed: false,
      confirmationId: "rev-dangling-1",
      suggestedLocalId: "playwright-2",
      danglingCombinations: [{ id: "combo-web", name: "网页工具组" }],
    };
    const reviews = [
      { confirmationId: "rev-dangling-1", confirmed: false },
      { confirmationId: "rev-community-mcp", confirmed: false },
    ];

    const pending = partitionMarketConfirmations(reviews, [danglingChange]);
    assert.equal(pending.danglingChanges.length, 1);
    assert.equal(pending.unconfirmedDanglingChanges.length, 1);
    assert.deepEqual(
      pending.unconfirmedSecurityReviews.map((r) => r.confirmationId),
      ["rev-community-mcp"],
    );

    const danglingConfirmed = partitionMarketConfirmations(
      [
        { confirmationId: "rev-dangling-1", confirmed: true },
        { confirmationId: "rev-community-mcp", confirmed: false },
      ],
      [{ ...danglingChange, confirmed: true }],
    );
    assert.equal(danglingConfirmed.unconfirmedDanglingChanges.length, 0);
    assert.deepEqual(
      danglingConfirmed.unconfirmedSecurityReviews.map((r) => r.confirmationId),
      ["rev-community-mcp"],
    );

    // Combination set changed (new confirmationId) or missing confirmationId must stay fail-closed.
    const changed = partitionMarketConfirmations(
      [{ confirmationId: "rev-dangling-2", confirmed: false }],
      [{ ...danglingChange, confirmed: true, confirmationId: "rev-dangling-2" }],
    );
    assert.equal(changed.unconfirmedDanglingChanges.length, 1);
    const missingId = partitionMarketConfirmations([], [{ ...danglingChange, confirmed: true, confirmationId: undefined }]);
    assert.equal(missingId.unconfirmedDanglingChanges.length, 1);
  });

  it("W18-D4-02: resolves secretary identity upgrade conflict state and prunes stale choice on binding edits", () => {
    const preview = {
      target: { id: "secretary-templates/chief", type: "secretary_template" } as MarketPackage,
      upgrades: [
        {
          packageId: "secretary-templates/chief",
          type: "secretary_template",
          name: "主秘书",
          localId: "chief",
          targetVersion: "2.0.0",
          status: "conflicts" as const,
          fields: [
            { id: "identity", path: "identity", kind: "conflict" as const, base: "id-a", local: "id-b", upstream: "id-a", defaultChoice: null },
          ],
        },
      ],
    };

    const pending = resolveSecretaryIdentityConflictState(preview, {});
    assert.equal(pending?.choice, null);
    assert.equal(pending?.resolvedLocalId, null);

    const keptLocal = resolveSecretaryIdentityConflictState(preview, {
      choices: { "secretary-templates/chief": { identity: "keep-local" } },
    });
    assert.equal(keptLocal?.choice, "keep-local");
    assert.equal(keptLocal?.resolvedLocalId, "id-b");

    const adoptedUpstream = resolveSecretaryIdentityConflictState(preview, {
      choices: { "secretary-templates/chief": { identity: "use-upstream" } },
    });
    assert.equal(adoptedUpstream?.choice, "use-upstream");
    assert.equal(adoptedUpstream?.resolvedLocalId, "id-a");

    assert.equal(
      prunePackageChoices({ "secretary-templates/chief": { identity: "keep-local" } }, ["secretary-templates/chief"], "identity"),
      undefined,
    );
    assert.deepEqual(
      prunePackageChoices({ "secretary-templates/chief": { identity: "keep-local", soul: "use-upstream" } }, ["secretary-templates/chief"], "identity"),
      { "secretary-templates/chief": { soul: "use-upstream" } },
    );
  });
});

describe("Market UI IA overhaul & catalog cleanup", () => {
  it("MarketCatalogList removes Pinned dependencies jargon from discover cards", () => {
    const html = renderToStaticMarkup(
      <MarketCatalogList
        title="市场"
        catalog={{
          items: [{
            id: "group-templates/flagship",
            name: "旗舰研发组",
            summary: "双方向并行研发编组",
            type: "group_template",
            version: "1.2.0",
            commit_sha: "a".repeat(40),
            source: "official",
            owner_github: "official",
            dependency_lock: [{ id: "identity-templates/neko", version: "1.0.0", commit_sha: "b".repeat(40), content_sha256: "0".repeat(64) }],
          }],
        }}
        loading={false}
        error=""
        onRefresh={noop}
        onOpen={noop}
      />,
    );
    assert.ok(html.includes("旗舰研发组"));
    assert.equal(html.includes("锁定依赖"), false);
    assert.equal(html.includes("Pinned dependencies"), false);
  });

  it("MarketCatalogList renders group_template role count and model_summary (ZH/EN) and indexes model_summary for search", () => {
    const groupRow = {
      id: "group-templates/hikoo-fullstack",
      name: "日常全栈研发组",
      summary: "适用于跨前后端的日常功能迭代。",
      type: "group_template",
      version: "2.0.3",
      commit_sha: "a".repeat(40),
      source: "official",
      owner_github: "official",
      card_profile: {
        kind: "group_template",
        member_count: 9,
        lead_name: "项目调度",
        model_summary: ["Claude Opus", "Gemini Pro", "GPT-5"],
        patrol_enabled: true,
      },
    };
    const legacyRow = {
      id: "group-templates/legacy-squad",
      name: "旧版模板",
      summary: "不含 model_summary 字段的存量模板。",
      type: "group_template",
      version: "1.0.0",
      commit_sha: "b".repeat(40),
      source: "community",
      owner_github: "alice",
      card_profile: {
        kind: "group_template",
        member_count: 4,
        patrol_enabled: true,
      },
    };

    try {
      i18n.set("zh-CN");
      const zhHtml = renderToStaticMarkup(
        <MarketCatalogList
          title="团队模板市场"
          catalog={{ items: [groupRow, legacyRow] }}
          loading={false}
          error=""
          onRefresh={noop}
          onOpen={noop}
        />,
      );
      assert.ok(zhHtml.includes("9 个岗位 · 模型：Claude Opus / Gemini Pro / GPT-5"));
      assert.ok(zhHtml.includes("4 个岗位 · 定时巡检"));

      i18n.set("en");
      const enHtml = renderToStaticMarkup(
        <MarketCatalogList
          title="Group Template Market"
          catalog={{ items: [groupRow, legacyRow] }}
          loading={false}
          error=""
          onRefresh={noop}
          onOpen={noop}
        />,
      );
      assert.ok(enHtml.includes("9 roles · Models: Claude Opus / Gemini Pro / GPT-5"));
      assert.ok(enHtml.includes("4 roles · Scheduled patrol"));

      const matchedByModel = filterMarketItems([groupRow, legacyRow], { query: "gemini pro", values: {} });
      assert.deepEqual(matchedByModel.map((row) => row.id), ["group-templates/hikoo-fullstack"]);
      const matchedByLead = filterMarketItems([groupRow, legacyRow], { query: "项目调度", values: {} });
      assert.deepEqual(matchedByLead.map((row) => row.id), ["group-templates/hikoo-fullstack"]);
    } finally {
      i18n.set("zh-CN");
    }
  });

  it("MarketInstallPanel renders single Hero card, bottom collapsed advanced drawer, and zero top hash clutter", () => {
    const pin: MarketPin = { id: "group-templates/demo", version: "2.0.0", commit: "c".repeat(40) };
    const html = renderToStaticMarkup(
      <MarketInstallPanel
        pin={pin}
        versions={[{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: "1".repeat(64) }]}
        installer={null}
        onSelect={noop}
        active
        onCancel={noop}
        onInstalled={noop}
        onBusy={noop}
      />,
    );
    assert.ok(html.includes("market-hero"));
    assert.ok(html.includes("高级选项与版本校验"));
    assert.equal(html.includes("模板内容预览"), false);
    assert.equal(html.includes("版本与校验详情"), false);
    const heroEnd = html.indexOf("</header>");
    const commitIdx = html.indexOf(pin.commit);
    assert.ok(heroEnd > 0 && commitIdx > heroEnd, "commit hash must live only inside the bottom advanced drawer, never in the top hero");
  });

  it("interactive DOM: 4-choice selector sends identityBindings across all 4 modes, preserves substitutes, and renders human-readable diffs", async () => {
    await withFakeDom(async ({ doc, window: win, container }) => {
      const patchEl = (el: FakeElement) => {
        el.offsetHeight = 120;
        return el;
      };
      const origCreate = doc.createElement.bind(doc);
      const origCreateNS = doc.createElementNS.bind(doc);
      doc.createElement = (tag: string) => patchEl(origCreate(tag));
      doc.createElementNS = (ns: string, tag: string) => patchEl(origCreateNS(ns, tag));
      patchEl(doc.documentElement);
      patchEl(doc.body);
      patchEl(container);
      win.getComputedStyle = () => ({
        getPropertyValue: () => "",
        position: "static",
        overflow: "visible",
        overflowY: "visible",
        overflowX: "visible",
        transform: "none",
      });

      const clickEl = async (el: FakeElement) => {
        const onClick = getReactProps(el)?.onClick as ((e: { preventDefault: () => void; stopPropagation: () => void }) => void) | undefined;
        assert.ok(onClick, `missing onClick on "${el.textContent}"`);
        await act(async () => { onClick({ preventDefault() {}, stopPropagation() {} }); await Promise.resolve(); });
      };

      let root: ReturnType<typeof createRoot> | null = null;
      try {
      const seenOptions: Array<MarketOptions | undefined> = [];
      const pin: MarketPin = { id: "group-templates/dev-squad", version: "2.0.0", commit: "e".repeat(40) };
      const pkg: MarketPackage = {
        ...pin,
        name: "旗舰研发组",
        type: "group_template",
        content_sha256: "f".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "group-template", id: "dev-squad" }],
        groupSource: {
          description: "双方向并行研发与审查组。",
          leadMemberId: "lead",
          fallback: { mode: "prompt", maxWaitHours: 2 },
          rules: "- 先验真后汇报\n- 严禁越权推仓",
          members: [
            { id: "lead", name: "负责人", role: "统筹与交付", identity: "a", fallbackIdentities: ["b", "c"] },
          ],
        },
      };
      const basePlan: MarketIdentitySelectionPlan = {
        isUpgrade: true,
        localReadyIdentities: [
          { localId: "saintess-ag", name: "圣女", harnessId: "antigravity-cli", model: "claude-opus-5-5", reasoningEffort: "high" },
          { localId: "cheap-mini", name: "便宜平替", harnessId: "codex-cli", model: "gpt-5-mini", reasoningEffort: "medium" },
        ],
        localReadyRoutes: [
          {
            routeKey: "gateway:claude-code:opencode-go",
            harnessId: "claude-code",
            harnessName: "Claude Code",
            supply: { mode: "gateway", gatewayId: "opencode-go" },
            gatewayName: "OpenCode Go",
            canOverrideModel: true,
            models: [
              { id: "anthropic/claude-opus-5-5", supportedEfforts: ["low", "medium", "high"] },
              { id: "deepseek-chat", supportedEfforts: [] },
            ],
          },
        ],
        identities: [
          {
            depMarketId: "identity-templates/a", templateIdentityId: "a", name: "猫猫", usedBySeats: ["lead"],
            hint: { model: "claude-opus-5-5", reasoningEffort: "max" }, upgradeDiff: "new",
            rankedLocalIdentities: [
              { localId: "saintess-ag", tier: "same-model-diff", sameEngine: false, exactEffortMatch: false, recommendedEffort: "max" },
              { localId: "cheap-mini", tier: "other-ready", sameEngine: false, exactEffortMatch: false },
            ],
            defaultNewBind: { routeKey: "gateway:claude-code:opencode-go", model: "anthropic/claude-opus-5-5", reasoningEffort: "high", effortClamped: true, recommendedEffort: "max", sameModel: true },
            effectiveChoice: { mode: "pending" }, userSelected: false,
          },
          {
            depMarketId: "identity-templates/b", templateIdentityId: "b", name: "圣女", usedBySeats: ["lead"],
            hint: { model: "claude-opus-5-5", reasoningEffort: "max" }, upgradeDiff: "unchanged",
            rankedLocalIdentities: [
              { localId: "saintess-ag", tier: "same-model-diff", sameEngine: false, exactEffortMatch: false, recommendedEffort: "max" },
              { localId: "cheap-mini", tier: "other-ready", sameEngine: false, exactEffortMatch: false },
            ],
            effectiveChoice: { mode: "use-existing", localId: "saintess-ag" }, userSelected: false,
            lockedHistorical: { localId: "saintess-ag", kind: "reused-existing" },
          },
          {
            depMarketId: "identity-templates/c", templateIdentityId: "c", name: "大肥鱼", usedBySeats: ["lead"],
            upgradeDiff: "previously-omitted",
            rankedLocalIdentities: [{ localId: "cheap-mini", tier: "other-ready", sameEngine: false, exactEffortMatch: false }],
            effectiveChoice: { mode: "omit" }, userSelected: false,
          },
        ],
        seats: [
          {
            seatKey: "lead", seatName: "负责人", seatRole: "统筹与交付", fallbackPolicy: { mode: "prompt", maxWaitHours: 2 },
            effectivePrimary: "a", effectiveFallbacks: ["saintess-ag"], allOmitted: false,
            entries: [
              { depMarketId: "identity-templates/a", templateIdentityId: "a", name: "猫猫", role: "primary", position: 0, upgradeDiff: "new", effectiveChoice: { mode: "pending" } },
              { depMarketId: "identity-templates/b", templateIdentityId: "b", name: "圣女", role: "fallback", position: 1, upgradeDiff: "unchanged", effectiveChoice: { mode: "use-existing", localId: "saintess-ag" } },
              { depMarketId: "identity-templates/c", templateIdentityId: "c", name: "大肥鱼", role: "fallback", position: 2, upgradeDiff: "previously-omitted", effectiveChoice: { mode: "omit" } },
            ],
          },
        ],
      };

      const installer: MarketInstaller<MarketPackage> = {
        preview: async (req) => {
          seenOptions.push(req.options);
          return {
            pin, catalog_revision: 5, previewId: "prev-squad", ready: true,
            packages: [pkg], target: pkg, gateways: [], harnesses: [], reviews: [], issues: [],
            changes: [],
            upgrades: [{
              packageId: pin.id, type: "group_template", name: "旗舰研发组", localId: "dev-squad",
              baseVersion: "1.0.0", targetVersion: "2.0.0", status: "conflicts",
              fields: [
                { id: "fb-hours", path: "fallback.maxWaitHours", kind: "conflict", base: 1, local: 3, upstream: 2, defaultChoice: "keep-local" },
                { id: "lead-fb", path: "members[lead].fallbackIdentities", kind: "conflict", base: ["b"], local: ["b"], upstream: ["b", "c"], defaultChoice: "keep-local" },
              ],
            }],
            seatIdentityPlan: basePlan,
          };
        },
        install: async () => ({ ok: true, target: pkg, packages: [pkg] }),
      };

      const bridge: UiBridge = {
        invoke: (async () => ({})) as UiBridge["invoke"],
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async () => DEFAULT_UI_PREFERENCES,
        onPreferencesChange: () => () => {},
      };

      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel pin={pin} versions={[
                { id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: pkg.content_sha256 },
                { id: pin.id, version: "1.0.0", commit_sha: "1".repeat(40), content_sha256: "2".repeat(64) },
              ]}
                installer={installer} onSelect={noop} active onCancel={noop} onInstalled={noop} onBusy={noop} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 25)); });

      // 1. Verify Hero + U2/B11② prompt threshold + pending wording + U4 single version control + B11① bracket path
      assert.ok(doc.body.textContent.includes("超 2h 提示人工确认降级"));
      assert.ok(doc.body.textContent.includes("暂留待配（未配置时自动降级）"));
      assert.ok(doc.body.textContent.includes("新版新增"));
      assert.ok(doc.body.textContent.includes("上次已剔除"));
      assert.ok(doc.body.textContent.includes("自动降级阈值"));
      assert.ok(doc.body.textContent.includes("3 小时"));
      assert.ok(doc.body.textContent.includes("岗位「lead」替补身份链"));
      const staticVersionChips = doc.body.findAll((el) => el.tagName === "SPAN" && el.className.includes("market-chip") && el.textContent.trim() === `v${pin.version}`);
      assert.equal(staticVersionChips.length, 0, "multi-version Hero must not duplicate static version badge next to version selector");

      // 2. Quick toggle: "仅拉取本机已有" omits primary a & backup c, promotes b
      const localOnlyBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-quick-mode") === "local-only")[0];
      assert.ok(localOnlyBtn);
      await clickEl(localOnlyBtn);
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      assert.equal(seenOptions.at(-1)?.identityBindings?.["identity-templates/a"]?.mode, "omit");
      assert.deepEqual(seenOptions.at(-1)?.identityBindings?.["identity-templates/b"], { mode: "use-existing", localId: "saintess-ag" });
      assert.equal(seenOptions.at(-1)?.identityBindings?.["identity-templates/c"]?.mode, "omit");
      assert.ok(doc.body.textContent.includes("已取消原主身份，落盘时由「圣女」递补为主身份。"));

      // 3. Expand 4-choice picker on "a" and switch to "新建并直绑" -> clamps max -> high automatically
      const changeBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "更改落点")[0];
      assert.ok(changeBtn);
      await clickEl(changeBtn);
      const newBindModeBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("role") === "radio" && el.textContent.includes("新建并直绑"))[0];
      assert.ok(newBindModeBtn);
      await clickEl(newBindModeBtn);
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      assert.deepEqual(seenOptions.at(-1)?.identityBindings?.["identity-templates/a"], {
        mode: "new-bind",
        harnessId: "claude-code",
        supply: { mode: "gateway", gatewayId: "opencode-go" },
        modelChoice: { mode: "explicit", model: "anthropic/claude-opus-5-5" },
        reasoningEffortChoice: "high",
      });
      assert.ok(doc.body.textContent.includes("思考档位已向下对齐为 high（模板推荐 max）"));

      // 4. Switch model inside new-bind to cheap substitute (deepseek-chat, no reasoning effort)
      const modelTrigger = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-haspopup") === "listbox" && el.textContent.includes("模型（可自由选平替）"))[0];
      assert.ok(modelTrigger, "expected PaperSelect trigger for model choice");
      await clickEl(modelTrigger);
      const deepseekOpt = doc.body.findAll((el) => el.getAttribute("role") === "option" && el.textContent.includes("deepseek-chat"))[0];
      assert.ok(deepseekOpt, "expected model option exposing cheap substitute deepseek-chat");
      await clickEl(deepseekOpt);
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      assert.deepEqual(seenOptions.at(-1)?.identityBindings?.["identity-templates/a"], {
        mode: "new-bind",
        harnessId: "claude-code",
        supply: { mode: "gateway", gatewayId: "opencode-go" },
        modelChoice: { mode: "explicit", model: "deepseek-chat" },
        reasoningEffortChoice: null,
      });

      // 5. Switch to "复用本机身份" and pick cheap substitute local identity (cheap-mini is NOT hidden!)
      const useExistingBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("role") === "radio" && el.textContent.includes("复用本机身份"))[0];
      assert.ok(useExistingBtn, "expected use-existing radio button");
      await clickEl(useExistingBtn);
      const localIdentityTrigger = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-haspopup") === "listbox" && el.textContent.includes("选择本机身份"))[0];
      assert.ok(localIdentityTrigger, "expected PaperSelect trigger for local identity");
      await clickEl(localIdentityTrigger);
      const cheapMiniOpt = doc.body.findAll((el) => el.getAttribute("role") === "option" && el.textContent.includes("便宜平替"))[0];
      assert.ok(cheapMiniOpt, "expected non-same-model local ready identity cheap-mini to remain visible");
      await clickEl(cheapMiniOpt);
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      assert.deepEqual(seenOptions.at(-1)?.identityBindings?.["identity-templates/a"], {
        mode: "use-existing",
        localId: "cheap-mini",
      });
      } finally {
        if (root) {
          await act(async () => { root!.unmount(); });
        }
      }
    });
  });
});
