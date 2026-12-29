import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HarnessEntry } from "./harness-manager.js";
import { IdentityCoreSpecsBar } from "./identity-workbench/IdentityCoreSpecsBar.js";
import { IdentityDerivedDetail } from "./identity-workbench/IdentityDerivedDetail.js";
import { IdentityTreeSidebar } from "./identity-workbench/IdentityTreeSidebar.js";
import { PermissionModeField } from "./identity-workbench/PermissionModeField.js";
import {
  buildDerivedSupplyOptions,
  resolveDerivedSupplyDisabledReasons,
  resolveHarnessProbeStatus,
} from "./identity-workbench/harness-probe-status.js";
import {
  buildDerivedIdentitySaveRequest,
  buildIdentityCreateDocument,
  buildIdentityFullDocument,
  buildIdentityInheritanceTree,
  buildQuickLaunchRequest,
  createDraftFromIdentity,
  describeIdentityOverrides,
  evaluatePermissionModeSupport,
  evaluateIdentitySupplyDiagnostics,
  evaluateQuickLaunchState,
  formatDesktopLaunchNotice,
  formatShortDirectoryName,
  getSelectablePermissionModes,
  isIdentityBasicDirty,
  isIdentityEntranceDirty,
  matchHarnessNativeAssets,
  middleTruncatePath,
  normalizeWorkbenchItem,
  partitionIdentitiesForCombination,
  partitionSidebarOverrideChips,
  permissionModeBadgeLabel,
  permissionModeLabel,
  readIdentityUserTags,
  reconcileIdentityDraftAfterCreate,
  resolveBaseCoreSpecs,
  resolveDerivedCoreSpecs,
  resolveDerivedModelEffortPair,
  resolveEffectiveContextSpec,
  resolveEffectiveHarnessCapabilities,
  resolveHandoffResumeIds,
  resolveInheritedContextWindow,
  resolvePermissionModeKeyNavigation,
  shouldApplyIdentitySaveToDraft,
  suggestForkedIdentityId,
  type IdentityGatewaySummary,
  type IdentityWorkbenchItem,
} from "./identity-workbench/model.js";
import { resolveDraftAfterConfirmedDiscard } from "./identity-workbench/use-identity-workbench.js";
import {
  applyWorkbenchSessionState,
  buildMigrationRecoveryRequest,
  classifyTerminalSeq,
  countRunningWorkbenchSessions,
  extractMigrationRetryRecordId,
  formatWorkbenchCapsuleLabel,
  isWorkbenchTerminalSession,
  markWorkbenchSessionExited,
  mergeWorkbenchSessionList,
  partitionCliLaunchCards,
  upsertWorkbenchSession,
  type WorkbenchTerminalSession,
} from "../terminal/cli-workbench-model.js";
import { createI18n, i18n, tr } from "../i18n.js";
import { createDialogStack } from "./dialog-stack.js";
import { formatVortexError } from "./errors.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const stylesDir = join(__dirname, "..", "..", "styles");

function makeHarness(id: string, targetId = "claude-code-cli", name = id): HarnessEntry {
  return {
    id,
    name,
    targetId,
    entryPath: `/usr/local/bin/${targetId}`,
    available: true,
    granted: true,
    resolvedEntry: `/usr/local/bin/${targetId}`,
    usedBy: [],
  };
}

function makeDerived(
  id: string,
  harnessId: string,
  overrides: Partial<IdentityWorkbenchItem> = {},
): IdentityWorkbenchItem {
  return normalizeWorkbenchItem({
    ref: { identity: id },
    id,
    name: overrides.name ?? id,
    default: false,
    harnessId,
    userTags: overrides.userTags ?? [],
    fromMarket: false,
    marketCategories: [],
    issues: overrides.issues ?? [],
    document: {
      specVersion: "1",
      harness: harnessId,
      name: overrides.name ?? id,
      ...(overrides.gateway ? { gateway: overrides.gateway } : {}),
      ...(overrides.accountId ? { accountId: overrides.accountId } : {}),
      ...(overrides.model ? { model: overrides.model } : {}),
      ...(overrides.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
      ...(overrides.permissionMode ? { permissionMode: overrides.permissionMode } : {}),
      ...(overrides.tools ? { tools: overrides.tools } : {}),
      ...(overrides.systemPrompt ? { systemPrompt: overrides.systemPrompt } : {}),
    },
    ...overrides,
  });
}

describe("IdentityWorkbench pure model", () => {
  it("explains why a healthy parent engine cannot connect directly to a gateway", () => {
    const harness = makeHarness("legacy");
    const probeStatus = resolveHarnessProbeStatus({ harness });
    for (const supportsGateway of [false, true]) {
      const reasons = resolveDerivedSupplyDisabledReasons({ harness, probeStatus, supportsAccounts: true, supportsGateway });
      const gateway = buildDerivedSupplyOptions({
        matchedHarness: harness, draftSupplyMode: "native", supportsAccounts: true, supportsGateway, reasons,
      }).find((option) => option.value === "gateway");
      assert.ok(gateway);
      assert.equal(gateway.disabled, !supportsGateway);
      assert.equal(gateway.title, supportsGateway ? undefined : tr(
        "shared.identity.gatewayUnsupportedHint", "当前引擎不支持直挂网关模型组。",
      ));
    }
  });

  it("groups derived identities under base harnesses and isolates missing-base orphans", () => {
    const harnesses = [makeHarness("claude", "claude-code-cli", "Claude Code"), makeHarness("codex", "codex-cli", "Codex")];
    const identities = [
      makeDerived("frontend", "claude", { name: "Frontend Dev", model: "claude-sonnet-4" }),
      makeDerived("reviewer", "claude", { name: "Code Reviewer", gateway: "gw-1" }),
      makeDerived("orphan-bot", "deleted-harness", { name: "Orphan Bot" }),
    ];

    const groups = buildIdentityInheritanceTree(harnesses, identities, { query: "" });
    assert.equal(groups.length, 3);
    assert.equal(groups[0].harnessId, "claude");
    assert.deepEqual(groups[0].children.map((c) => c.id), ["reviewer", "frontend"]);
    assert.equal(groups[1].harnessId, "codex");
    assert.equal(groups[1].children.length, 0);
    assert.equal(groups[2].isOrphan, true);
    assert.deepEqual(groups[2].children.map((c) => c.id), ["orphan-bot"]);
  });

  it("summarizes override chips relative to base harness with raw effort and context values", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const gwMap = new Map<string, IdentityGatewaySummary>([
        ["gw-deepseek", { id: "gw-deepseek", name: "DeepSeek", protocol: "openai-chat" }],
      ]);
      const item = makeDerived("arch", "codex", {
        gateway: "gw-deepseek",
        model: "deepseek-chat",
        reasoningEffort: "high",
        tools: [{ kind: "combination", id: "web-kit" }, { kind: "skill", id: "emil" }],
        systemPrompt: "Be concise.",
      });
      const chips = describeIdentityOverrides(item, new Map(), gwMap);
      assert.deepEqual(chips.map((c) => c.key), ["supply", "model", "effort", "context", "tools", "prompt"]);
      assert.equal(chips[0].tone, "accent");
      const effortChip = chips.find((c) => c.key === "effort");
      assert.equal(effortChip?.label, "high");
      assert.equal(effortChip?.title, "思考档位 · high");
      const contextChip = chips.find((c) => c.key === "context");
      assert.equal(contextChip?.label, "128K");
      assert.equal(contextChip?.title, "上下文窗口 · 128K（128,000 tokens）");
    } finally {
      i18n.set(prev);
    }
  });

  it("strips legacy permissionMode from identity saves, omits permission chips, and evaluates capability-driven permission support", () => {
    const gwMap = new Map<string, IdentityGatewaySummary>([
      ["gw-1", { id: "gw-1", name: "Primary", protocol: "openai-chat" }],
    ]);

    // Legacy identity JSON with permissionMode must NOT emit a permission chip or dirty state
    const legacyItem = makeDerived("builder", "claude", {
      gateway: "gw-1",
      permissionMode: "full-access",
      document: {
        specVersion: "1",
        harness: "claude",
        name: "Builder",
        gateway: "gw-1",
        permissionMode: "full-access",
      },
    });
    const legacyChips = describeIdentityOverrides(legacyItem, new Map(), gwMap);
    assert.equal(legacyChips.some((c) => c.label.includes("权限") || c.label.includes("完全自主")), false);
    assert.deepEqual(legacyChips.map((c) => c.key), ["supply"]);

    const draft = createDraftFromIdentity("claude", legacyItem);
    assert.equal("permissionMode" in draft, false);
    assert.equal(isIdentityBasicDirty(draft, legacyItem), false);
    assert.equal(isIdentityEntranceDirty(draft, legacyItem), false);

    // Saving an edited legacy identity cleans out legacy permissionMode from its document
    const savedDoc = buildIdentityFullDocument({ ...draft, systemPrompt: "Updated prompt" }, legacyItem);
    assert.equal("permissionMode" in savedDoc, false);
    assert.equal(savedDoc.systemPrompt, "Updated prompt");

    // D1-10: editing/renaming a non-market identity preserves public open-format tags, categories, and x-* extensions.
    const taggedItem = makeDerived("tagged", "claude", {
      name: "Original Name",
      document: {
        specVersion: "1",
        harness: "claude",
        name: "Original Name",
        tags: ["coding", "local"],
        categories: ["engineering"],
        "x-keep": "preserved",
        userTags: ["legacy-personal"],
        localCategories: ["legacy-local"],
      },
    });
    const renamedDoc = buildIdentityFullDocument(
      { ...createDraftFromIdentity("claude", taggedItem), name: "Renamed" },
      taggedItem,
    );
    assert.equal(renamedDoc.name, "Renamed");
    assert.deepEqual(renamedDoc.tags, ["coding", "local"]);
    assert.deepEqual(renamedDoc.categories, ["engineering"]);
    assert.equal(renamedDoc["x-keep"], "preserved");
    assert.equal("userTags" in renamedDoc, false);
    assert.equal("localCategories" in renamedDoc, false);
    assert.equal("permissionMode" in renamedDoc, false);

    const createDoc = buildIdentityCreateDocument(createDraftFromIdentity("claude"));
    assert.equal("permissionMode" in createDoc, false);

    // Shared seat/secretary permission support evaluation and human-readable badge labels
    assert.deepEqual(evaluatePermissionModeSupport("full-access", undefined), {
      known: false,
      supported: true,
      supportedModes: [],
    });
    assert.equal(
      evaluatePermissionModeSupport("read-only", { permissionModes: ["read-only", "edits", "full-access"] }).supported,
      true,
    );
    assert.equal(
      evaluatePermissionModeSupport("full-access", { permissionModes: ["full-access"] }).supported,
      true,
    );
    assert.deepEqual(
      evaluatePermissionModeSupport("read-only", { permissionModes: ["full-access"] }),
      { known: true, supported: false, supportedModes: ["full-access"] },
    );
    assert.deepEqual(
      evaluatePermissionModeSupport("edits", { permissionModes: undefined }),
      { known: true, supported: false, supportedModes: [] },
    );
    assert.equal(
      evaluatePermissionModeSupport("inherit", { permissionModes: undefined }).supported,
      true,
    );
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(permissionModeBadgeLabel("read-only"), "只读");
      assert.equal(permissionModeBadgeLabel("edits"), "改文件");
      assert.equal(permissionModeBadgeLabel("full-access"), "完全自主");
      assert.equal(permissionModeLabel("inherit"), "跟随引擎默认");
      i18n.set("en");
      assert.equal(permissionModeBadgeLabel("read-only"), "Read-only");
      assert.equal(permissionModeBadgeLabel("edits"), "Edits");
      assert.equal(permissionModeBadgeLabel("full-access"), "Full auto");

      // PermissionModeField renders generalized seat & secretary scopes, single legacy migration hint, and capability warning
      i18n.set("zh-CN");
      const seatHtml = renderToStaticMarkup(
        createElement(PermissionModeField, {
          idPrefix: "seat-test",
          scope: "seat",
          value: "full-access",
          legacyInheritedMode: "full-access",
          capability: { permissionModes: ["read-only", "edits", "full-access"] },
          engineName: "Claude Code",
          onChange: () => {},
        }),
      );
      assert.match(seatHtml, /data-permission-scope="seat"/);
      assert.match(seatHtml, /data-legacy-permission-hint=""/);
      assert.match(seatHtml, /当前沿用旧版身份遗留权限（完全自主执行），保存后固定/);
      assert.equal(seatHtml.includes("固定至本席位"), false);
      assert.match(seatHtml, /sp-perm-card is-selected/);

      const secHtml = renderToStaticMarkup(
        createElement(PermissionModeField, {
          idPrefix: "sec-test",
          scope: "secretary",
          value: "read-only",
          capability: { permissionModes: ["full-access"] },
          engineName: "Codex CLI",
          onChange: () => {},
        }),
      );
      assert.match(secHtml, /data-permission-scope="secretary"/);
      assert.match(secHtml, /Codex CLI 不支持只读模式/);
      assert.equal(secHtml.includes("data-legacy-permission-hint"), false);

      // allowInherit=false omits "inherit" and wraps arrow navigation across visible modes only
      const explicitModes = getSelectablePermissionModes(false);
      assert.deepEqual(explicitModes, ["read-only", "edits", "full-access"]);
      assert.deepEqual(resolvePermissionModeKeyNavigation(explicitModes, 2, "ArrowRight"), {
        nextIndex: 0,
        mode: "read-only",
      });
      assert.deepEqual(resolvePermissionModeKeyNavigation(explicitModes, 0, "ArrowLeft"), {
        nextIndex: 2,
        mode: "full-access",
      });
      assert.deepEqual(resolvePermissionModeKeyNavigation(explicitModes, 1, "End"), {
        nextIndex: 2,
        mode: "full-access",
      });
      const noInheritHtml = renderToStaticMarkup(
        createElement(PermissionModeField, {
          idPrefix: "sec-create-test",
          scope: "secretary",
          allowInherit: false,
          value: "edits",
          onChange: () => {},
        }),
      );
      assert.equal(noInheritHtml.includes('data-permission-mode="inherit"'), false);
      assert.match(noInheritHtml, /data-permission-mode="read-only"/);
      assert.match(noInheritHtml, /data-permission-mode="edits"/);
      assert.match(noInheritHtml, /data-permission-mode="full-access"/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("partitions identities for combination quick launch (zero temp override) & suggests unique IDs", () => {
    const mounted = makeDerived("dev-a", "claude", {
      tools: [{ kind: "combination", id: "ui-polish-kit" }],
    });
    const plain = makeDerived("dev-b", "claude", { tools: [] });
    const part = partitionIdentitiesForCombination([plain, mounted], "ui-polish-kit");
    assert.deepEqual(part.mounted.map((i) => i.id), ["dev-a"]);
    assert.deepEqual(part.others.map((i) => i.id), ["dev-b"]);

    const existing = new Set(["dev-b-ui-polish-kit"]);
    const suggested = suggestForkedIdentityId("dev-b", "ui-polish-kit", existing);
    assert.equal(suggested, "dev-b-ui-polish-kit-2");
    assert.match(suggested, /^[a-z0-9][a-z0-9_-]*$/);
  });

  it("formats short directory names & middle truncates long paths cleanly", () => {
    assert.equal(formatShortDirectoryName("/Users/alice/projects/vortex-of-ai/"), "vortex-of-ai");
    const longPath = "/Users/aleksandra-wisniewska/workspace/very-deep-monorepo/packages/sub-app";
    const truncated = middleTruncatePath(longPath, 36);
    assert.ok(truncated.length <= 36);
    assert.ok(truncated.includes("…"));
    assert.ok(truncated.endsWith("sub-app"));
  });

  it("forwards nativeSessionId for Echoes native handoff (--resume) and prefers recordId for managed sessions", () => {
    const ref = { harness: "claude" } as const;
    const nativeResume = resolveHandoffResumeIds({ mode: "handoff", lockedIdentity: ref, targetRef: ref, nativeSessionId: "nat-session-42" });
    assert.deepEqual(nativeResume, { nativeSessionId: "nat-session-42" });
    assert.deepEqual(buildQuickLaunchRequest({ terminalApp: "cli-workbench", targetRef: ref, cwd: "/work/repo", ...nativeResume }), {
      method: "sessions.openTui",
      params: { surface: "workbench", harness: "claude", cwd: "/work/repo", nativeSessionId: "nat-session-42" },
    });
    assert.deepEqual(buildQuickLaunchRequest({ terminalApp: "iterm2", targetRef: ref, cwd: "/work/repo", ...nativeResume }), {
      method: "sessions.openTuiExternal",
      params: { terminalApp: "iterm2", harness: "claude", cwd: "/work/repo", nativeSessionId: "nat-session-42" },
    });

    const recordResume = resolveHandoffResumeIds({ mode: "handoff", lockedIdentity: ref, targetRef: ref, recordId: "rec-9", nativeSessionId: "nat-session-9" });
    assert.deepEqual(recordResume, { recordId: "rec-9" });
    assert.deepEqual(buildQuickLaunchRequest({ terminalApp: "cli-workbench", targetRef: ref, cwd: "/work/repo", ...recordResume }), {
      method: "sessions.openTui",
      params: { surface: "workbench", recordId: "rec-9" },
    });
    assert.deepEqual(
      buildQuickLaunchRequest({
        terminalApp: "cli-workbench",
        targetRef: ref,
        cwd: "/work/repo",
        workspaceIsolation: true,
      }),
      {
        method: "sessions.openTui",
        params: { surface: "workbench", harness: "claude", cwd: "/work/repo", workspaceIsolation: true },
      },
    );
    assert.deepEqual(
      buildQuickLaunchRequest({
        terminalApp: "iterm2",
        targetRef: ref,
        cwd: "/work/repo",
        workspaceIsolation: true,
      }),
      {
        method: "sessions.openTuiExternal",
        params: { terminalApp: "iterm2", harness: "claude", cwd: "/work/repo", workspaceIsolation: true },
      },
    );
    assert.deepEqual(
      buildQuickLaunchRequest({
        terminalApp: "cli-workbench",
        targetRef: ref,
        cwd: "/work/repo",
        recordId: "rec-9",
        workspaceIsolation: true,
      }),
      {
        method: "sessions.openTui",
        params: { surface: "workbench", recordId: "rec-9" },
      },
    );
    assert.deepEqual(resolveHandoffResumeIds({ mode: "identity", lockedIdentity: { identity: "arch" }, targetRef: { identity: "arch" }, recordId: "rec-9", nativeSessionId: "nat-9" }), {});
  });

  it("evaluates all 8 unified quick-launch capability/route states and builds desktop requests honestly", () => {
    const baseInput = {
      hasTarget: true,
      routeMode: "native" as const,
      isHandoffResume: false,
      isCombination: false,
      preferredTerminal: "cli-workbench" as const,
      selectedTarget: "cli-workbench" as const,
    };

    // 1. Pure CLI
    const pureCli = evaluateQuickLaunchState({ ...baseInput, capabilities: { openTui: true, openDesktop: false } });
    assert.deepEqual(
      [pureCli.canLaunch, pureCli.canTui, pureCli.canDesktop, pureCli.resolvedTarget, pureCli.requiresCwd],
      [true, true, false, "cli-workbench", true],
    );

    // 2. Pure Desktop supporting directory (auto-selects native-desktop, cwd optional)
    const pureDesktopDir = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: false, openDesktop: true, openDesktopDirectory: true },
    });
    assert.deepEqual(
      [pureDesktopDir.canLaunch, pureDesktopDir.resolvedTarget, pureDesktopDir.showCwdField, pureDesktopDir.requiresCwd, pureDesktopDir.showDesktopNoDirNotice],
      [true, "native-desktop", true, false, false],
    );

    // 3. Pure Desktop NOT supporting directory (hides cwd, shows no-dir notice)
    const pureDesktopNoDir = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: false, openDesktop: true, openDesktopDirectory: false },
    });
    assert.deepEqual(
      [pureDesktopNoDir.canLaunch, pureDesktopNoDir.resolvedTarget, pureDesktopNoDir.showCwdField, pureDesktopNoDir.requiresCwd, pureDesktopNoDir.showDesktopNoDirNotice],
      [true, "native-desktop", false, false, true],
    );

    // 4. Dual capability (native): defaults to terminal, allows switching to native-desktop
    const dualDefault = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true },
    });
    assert.deepEqual([dualDefault.canLaunch, dualDefault.resolvedTarget, dualDefault.desktopSelectable], [true, "cli-workbench", true]);
    const dualDesktop = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true },
      selectedTarget: "native-desktop",
    });
    assert.deepEqual([dualDesktop.canLaunch, dualDesktop.resolvedTarget, dualDesktop.effectiveIsDesktop, dualDesktop.requiresCwd], [true, "native-desktop", true, false]);

    // 5. Dual capability + gateway/account: falls back from native-desktop to terminal, never locks CLI!
    for (const routeMode of ["gateway", "account"] as const) {
      const dualIsolated = evaluateQuickLaunchState({
        ...baseInput,
        routeMode,
        capabilities: { openTui: true, openDesktop: true },
        selectedTarget: "native-desktop",
      });
      assert.deepEqual(
        [dualIsolated.canLaunch, dualIsolated.resolvedTarget, dualIsolated.desktopSelectable, dualIsolated.desktopDisabledReason],
        [true, "cli-workbench", false, routeMode],
      );
    }

    // 6. Pure desktop + gateway/account: blocked with explicit physical boundary reason
    const pureDesktopGw = evaluateQuickLaunchState({
      ...baseInput,
      routeMode: "gateway",
      capabilities: { openTui: false, openDesktop: true },
    });
    assert.deepEqual([pureDesktopGw.canLaunch, pureDesktopGw.blockReason], [false, "pure-desktop-gateway"]);
    const pureDesktopAcc = evaluateQuickLaunchState({
      ...baseInput,
      routeMode: "account",
      capabilities: { openTui: false, openDesktop: true },
    });
    assert.deepEqual([pureDesktopAcc.canLaunch, pureDesktopAcc.blockReason], [false, "pure-desktop-account"]);

    // 7. Historical handoff resume: requires tuiResume, excludes desktop;
    // only recordId skips cwd while nativeSessionId-only handoff still requires cwd (Bull-9)
    const handoffNoResume = evaluateQuickLaunchState({
      ...baseInput,
      isHandoffResume: true,
      isRecordResume: false,
      capabilities: { openTui: true, tuiResume: false, openDesktop: true },
    });
    assert.deepEqual(
      [handoffNoResume.canLaunch, handoffNoResume.canDesktop, handoffNoResume.showCwdField, handoffNoResume.blockReason],
      [false, false, false, "handoff-resume-unsupported"],
    );
    const handoffNativeOnly = evaluateQuickLaunchState({
      ...baseInput,
      isHandoffResume: true,
      isRecordResume: false,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true },
      selectedTarget: "native-desktop",
    });
    assert.deepEqual(
      [handoffNativeOnly.canLaunch, handoffNativeOnly.canDesktop, handoffNativeOnly.resolvedTarget, handoffNativeOnly.showCwdField, handoffNativeOnly.requiresCwd],
      [true, false, "cli-workbench", true, true],
    );
    const handoffRecordOk = evaluateQuickLaunchState({
      ...baseInput,
      isHandoffResume: true,
      isRecordResume: true,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true },
      selectedTarget: "native-desktop",
    });
    assert.deepEqual(
      [handoffRecordOk.canLaunch, handoffRecordOk.showCwdField, handoffRecordOk.requiresCwd],
      [true, false, false],
    );
    const handoffRecordNoTarget = evaluateQuickLaunchState({
      ...baseInput,
      hasTarget: false,
      isHandoffResume: true,
      isRecordResume: true,
      capabilities: undefined,
      selectedTarget: "native-desktop",
    });
    assert.deepEqual(
      [handoffRecordNoTarget.canLaunch, handoffRecordNoTarget.resolvedTarget, handoffRecordNoTarget.showCwdField, handoffRecordNoTarget.requiresCwd],
      [true, "cli-workbench", false, false],
    );

    // 8. Neither supported + combination desktop warning
    const neither = evaluateQuickLaunchState({ ...baseInput, capabilities: { openTui: false, openDesktop: false } });
    assert.deepEqual([neither.canLaunch, neither.blockReason], [false, "engine-unsupported"]);

    const comboDesktop = evaluateQuickLaunchState({
      ...baseInput,
      isCombination: true,
      capabilities: { openTui: true, openDesktop: true },
      selectedTarget: "native-desktop",
    });
    assert.equal(comboDesktop.showCombinationDesktopWarning, true);

    // 9. Windows embedded-terminal degradation: cli-workbench redirects to external terminal, never sessions.openTui
    const winCliWithExternal = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, openDesktop: false },
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: true,
    });
    assert.deepEqual(
      [winCliWithExternal.canLaunch, winCliWithExternal.canTui, winCliWithExternal.resolvedTarget, winCliWithExternal.blockReason],
      [true, true, "auto", null],
    );
    assert.deepEqual(
      buildQuickLaunchRequest({ terminalApp: winCliWithExternal.resolvedTarget!, targetRef: { harness: "claude" }, cwd: "C:\\work\\app" }),
      { method: "sessions.openTuiExternal", params: { terminalApp: "auto", harness: "claude", cwd: "C:\\work\\app" } },
    );
    const winCliExplicitWt = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, openDesktop: false },
      selectedTarget: "windows-terminal",
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: true,
      availableExternalTerminalIds: ["windows-terminal", "powershell"],
    });
    assert.deepEqual(
      [winCliExplicitWt.canLaunch, winCliExplicitWt.resolvedTarget],
      [true, "windows-terminal"],
    );
    const winCliStalePreference = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, openDesktop: false },
      preferredTerminal: "windows-terminal",
      selectedTarget: "windows-terminal",
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: true,
      availableExternalTerminalIds: ["powershell"],
    });
    assert.deepEqual(
      [winCliStalePreference.canLaunch, winCliStalePreference.resolvedTarget],
      [true, "auto"],
    );
    const winCliNoExternal = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, openDesktop: false },
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: false,
    });
    assert.deepEqual(
      [winCliNoExternal.canLaunch, winCliNoExternal.canTui, winCliNoExternal.resolvedTarget, winCliNoExternal.blockReason],
      [false, false, null, "terminal-platform-unsupported"],
    );
    const winDualNoExternal = evaluateQuickLaunchState({
      ...baseInput,
      capabilities: { openTui: true, openDesktop: true, openDesktopDirectory: true },
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: false,
    });
    assert.deepEqual(
      [winDualNoExternal.canLaunch, winDualNoExternal.canTui, winDualNoExternal.resolvedTarget],
      [true, false, "native-desktop"],
    );
    const winRecordNoTarget = evaluateQuickLaunchState({
      ...baseInput,
      hasTarget: false,
      isHandoffResume: true,
      isRecordResume: true,
      capabilities: undefined,
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: true,
    });
    assert.deepEqual([winRecordNoTarget.canLaunch, winRecordNoTarget.resolvedTarget], [true, "auto"]);
    const winRecordNoExternal = evaluateQuickLaunchState({
      ...baseInput,
      hasTarget: false,
      isHandoffResume: true,
      isRecordResume: true,
      capabilities: undefined,
      embeddedTerminalSupported: false,
      hasLaunchableExternalTerminal: false,
    });
    assert.deepEqual(
      [winRecordNoExternal.canLaunch, winRecordNoExternal.resolvedTarget, winRecordNoExternal.blockReason],
      [false, null, "terminal-platform-unsupported"],
    );

    // Desktop RPC builder respects cwd & openDesktopDirectory=false
    assert.deepEqual(
      buildQuickLaunchRequest({ terminalApp: "native-desktop", targetRef: { harness: "cursor" }, cwd: "/work/app", supportsDesktopDirectory: true }),
      { method: "locations.openDesktop", params: { harness: "cursor", cwd: "/work/app" } },
    );
    assert.deepEqual(
      buildQuickLaunchRequest({ terminalApp: "native-desktop", targetRef: { harness: "cursor" }, cwd: "   ", supportsDesktopDirectory: true }),
      { method: "locations.openDesktop", params: { harness: "cursor" } },
    );
    assert.deepEqual(
      buildQuickLaunchRequest({ terminalApp: "native-desktop", targetRef: { harness: "ag" }, cwd: "/work/app", supportsDesktopDirectory: false }),
      { method: "locations.openDesktop", params: { harness: "ag" } },
    );

    assert.equal(formatDesktopLaunchNotice({ cwd: "/work/app", directoryApplied: true }).tone, "ok");
    assert.equal(formatDesktopLaunchNotice({ cwd: "/work/app", directoryApplied: false }).tone, "info");
    assert.equal(formatDesktopLaunchNotice({}).tone, "ok");
  });
});

describe("CliWorkbench pure session state", () => {
  const makeSession = (id: string, cwd: string, status: "running" | "exited" = "running"): WorkbenchTerminalSession => ({
    terminalId: id,
    kind: "tui",
    title: "Claude",
    cwd,
    cols: 120,
    rows: 36,
    status,
    createdAt: "2026-12-05T09:00:00.000Z",
    meta: { workbench: true, identityId: "neon1", identityName: "Neon1 Architect", harnessId: "claude" },
  });

  it("keeps same-identity multi-directory capsules separate and preserves exited sessions until closed", () => {
    const s1 = makeSession("term-1", "/work/repo-a");
    const s2 = makeSession("term-2", "/work/repo-b");
    const nonWorkbench: WorkbenchTerminalSession = {
      ...s1,
      terminalId: "inline-1",
      meta: { inline: true, workspaceId: "ws-1" },
    };

    assert.equal(isWorkbenchTerminalSession(s1), true);
    assert.equal(isWorkbenchTerminalSession(nonWorkbench), false);

    let list = upsertWorkbenchSession([], s1);
    list = upsertWorkbenchSession(list, s2);
    list = upsertWorkbenchSession(list, nonWorkbench);
    assert.equal(list.length, 2);
    assert.equal(countRunningWorkbenchSessions(list), 2);

    list = markWorkbenchSessionExited(list, {
      terminalId: "term-1",
      exitCode: 1,
      signal: null,
      exitedAt: "2026-12-05T09:05:00.000Z",
    });
    assert.equal(countRunningWorkbenchSessions(list), 1);

    // Server refresh omitting already-exited term-1 must retain it until user dismisses;
    // authoritative reconnect trusts the server list so closed ghosts do not revive.
    const merged = mergeWorkbenchSessionList(list, [s2], new Set());
    assert.equal(merged.length, 2);
    assert.equal(merged.find((s) => s.terminalId === "term-1")?.status, "exited");
    assert.deepEqual(mergeWorkbenchSessionList(list, [s2], new Set(), { authoritative: true }).map((s) => s.terminalId), ["term-2"]);

    // Global close event with removed: true removes the capsule across all windows immediately.
    const afterGlobalClose = markWorkbenchSessionExited(merged, {
      terminalId: "term-1",
      exitCode: 1,
      signal: null,
      exitedAt: "2026-12-05T09:06:00.000Z",
      removed: true,
    });
    assert.equal(afterGlobalClose.length, 1);
    assert.equal(afterGlobalClose[0]?.terminalId, "term-2");

    const label = formatWorkbenchCapsuleLabel(s2);
    assert.equal(label.identityLabel, "Neon1 Architect");
    assert.equal(label.dirShort, "repo-b");

    // P1-3 seq gap & explicit resync trigger re-attach without rendering a truncated stream.
    assert.equal(classifyTerminalSeq(null, 1), "ignore");
    assert.equal(classifyTerminalSeq(10, 10), "ignore");
    assert.equal(classifyTerminalSeq(10, 11), "apply");
    assert.equal(classifyTerminalSeq(10, 12), "gap");
    assert.equal(classifyTerminalSeq(22, 22, true), "gap");
    assert.equal(classifyTerminalSeq(22, 30, true), "gap");

    // P1-5 failed migration preserves recordId and targets record-based resume / external retry.
    const errWithRecord = Object.assign(new Error("move failed"), { details: { recordId: "rec-orig" } });
    assert.equal(extractMigrationRetryRecordId(errWithRecord, "rec-fallback"), "rec-orig");
    assert.equal(extractMigrationRetryRecordId(new Error("plain"), "rec-fallback"), "rec-fallback");
    assert.deepEqual(buildMigrationRecoveryRequest("resume", "rec-orig"), {
      method: "sessions.openTui",
      params: { surface: "workbench", recordId: "rec-orig" },
    });
    assert.deepEqual(buildMigrationRecoveryRequest("retryExternal", "rec-orig", "iterm2"), {
      method: "sessions.openTuiExternal",
      params: { terminalApp: "iterm2", recordId: "rec-orig" },
    });

    // F-08: terminal.state backfills nativeSessionId onto running session; later events omitting it never unbind.
    const codexUnbound: WorkbenchTerminalSession = {
      ...s2,
      terminalId: "term-codex",
      meta: { workbench: true, harnessId: "codex-cli", recordId: "rec-codex" },
    };
    const afterBind = applyWorkbenchSessionState([codexUnbound], {
      terminalId: "term-codex",
      workbench: true,
      activity: "active",
      nativeSessionId: "codex-native-1",
    });
    assert.equal(afterBind[0]?.meta?.nativeSessionId, "codex-native-1");
    const afterIdle = applyWorkbenchSessionState(afterBind, {
      terminalId: "term-codex",
      workbench: true,
      activity: "idle",
    });
    assert.equal(afterIdle[0]?.meta?.nativeSessionId, "codex-native-1");
    // Slow in-flight terminal.list (both normal and authoritative reconnect) preserves bound nativeSessionId for same recordId.
    const afterSlowList = mergeWorkbenchSessionList(afterIdle, [codexUnbound], new Set());
    assert.equal(afterSlowList[0]?.meta?.nativeSessionId, "codex-native-1");
    const afterAuthList = mergeWorkbenchSessionList(afterIdle, [codexUnbound], new Set(), { authoritative: true });
    assert.equal(afterAuthList[0]?.meta?.nativeSessionId, "codex-native-1");
    const differentRecord = { ...codexUnbound, meta: { ...codexUnbound.meta, recordId: "rec-other" } };
    assert.equal(
      mergeWorkbenchSessionList(afterIdle, [differentRecord], new Set(), { authoritative: true })[0]?.meta?.nativeSessionId,
      undefined,
    );
  });

  it("tracks anchored overlay count without pushing modals (P0-5) and resolves EN strings (P2-2/P2-3)", () => {
    const stack = createDialogStack();
    let notifications = 0;
    const unsub = stack.subscribe(() => { notifications += 1; });
    const release = stack.registerOverlay();
    assert.equal(stack.size(), 0);
    assert.equal(stack.overlayCount(), 1);
    release();
    release(); // idempotent
    assert.equal(stack.overlayCount(), 0);
    assert.equal(notifications, 2);
    unsub();
    stack.destroy();

    const en = createI18n({ initialLocale: "en", observeDom: false });
    for (const key of [
      "shared.identity.saved",
      "shared.identity.issue.accountMissingTitle",
      "shared.identity.fieldPermission",
      "shared.identity.perm.inherit",
      "shared.identity.perm.readOnly",
      "shared.identity.perm.edits",
      "shared.identity.perm.fullAccess",
      "shared.identity.perm.fullAccessWarnTitle",
      "shared.identity.perm.fallbackReadOnly",
      "shared.identity.perm.fallbackNone",
      "shared.identity.perm.fallbackPartial",
      "shared.perm.fieldSeatHint",
      "shared.perm.fieldSecretaryHint",
      "shared.perm.fullAccessWarnSecretaryText",
      "shared.perm.legacyHint",
      "shared.perm.badgeReadOnly",
      "shared.perm.badgeEdits",
      "shared.perm.badgeFullAccess",
      "shared.identity.override.effortTitle",
      "shared.identity.override.contextTitle",
      "shared.identity.override.contextOverrideTitle",
      "shared.launch.cwdRememberHint",
      "shared.launch.resumeRecordTitle",
      "shared.tui.unsupportedHint",
      "shared.tui.resumeUnsupportedHint",
      "shared.tui.desktopOnlyBadge",
      "shared.launch.fieldLaunchMode",
      "shared.launch.fieldTerminalApp",
      "shared.launch.modeCli",
      "shared.launch.modeDesktop",
      "shared.launch.modeCliHint",
      "shared.launch.modeDesktopHint",
      "shared.launch.externalTerminalOverrideHint",
      "shared.launch.unsupportedHint",
      "shared.launch.desktopGatewayBoundary",
      "shared.launch.desktopAccountBoundary",
      "shared.launch.desktopPureGatewayBoundary",
      "shared.launch.desktopPureAccountBoundary",
      "shared.launch.desktopComboBoundary",
      "shared.launch.desktopComboBoundaryPureDesktop",
      "shared.launch.desktopNoDirNotice",
      "shared.launch.cwdDesktopOptionalHint",
      "shared.launch.desktopOpenedWithDirNotice",
      "shared.launch.desktopOpenedNoDirNotice",
      "shared.launch.errDesktopOpenFailed",
      "shared.launch.ctaLaunchDesktop",
      "shared.identity.baseLaunchDesktopNoDirSub",
      "shared.identity.baseLaunchUnsupportedSub",
      "shared.identity.secLaunchSubUnified",
      "shared.identity.secLaunchSubDesktopDir",
      "shared.identity.secLaunchSubDesktopNoDir",
      "shared.identity.secLaunchSubDesktopBlocked",
      "shared.identity.secLaunchSubUnsupported",
      "shared.identity.launchUnifiedPrimary",
      "shared.identity.launchDesktopPrimary",
      "shared.identity.launchDesktopDirect",
      "shared.action.close",
      "shared.cli.desktopOnlyCardHint",
      "shared.launch.terminalWorkbenchUnsupported",
      "shared.launch.terminalAutoRecommended",
      "shared.launch.windowsExternalNotice",
      "shared.launch.windowsExternalNoticeGeneric",
      "shared.launch.windowsNoTerminalBlock",
      "shared.launch.shellDebugExternal",
      "shared.launch.workspaceIsolationLabelWin",
      "shared.launch.workspaceIsolationHintWin",
      "shared.cli.externalModePill",
      "shared.cli.windowsExternalBanner",
      "shared.cli.windowsExternalBannerGeneric",
      "shared.cli.windowsNoExternalBanner",
      "shared.cli.launchExternalShort",
      "shared.cli.launchExternalCardTitle",
      "shared.cli.externalLaunchedNotice",
      "shared.cli.openExternalLaunch",
      "shared.cli.desktopOnlyBarHint",
      "shared.cli.desktopOnlyEmptyTitle",
      "shared.cli.desktopOnlyEmptyText",
      "shared.cli.noTuiIdentitiesYet",
      "shared.cli.gotoPathOfAi",
      "shared.identity.specs.aria",
      "shared.identity.specs.provider",
      "shared.identity.specs.model",
      "shared.identity.specs.effort",
      "shared.identity.specs.context",
      "shared.identity.specs.inheritedTag",
      "shared.identity.specs.engineDefault",
      "shared.identity.specs.unsupported",
      "shared.identity.specs.contextUndeclared",
      "shared.identity.specs.contextFollowDefault",
      "shared.identity.specs.contextUndeclaredFull",
      "shared.quota.resetElapsed",
      "shared.quota.resetElapsedTip",
      "shared.quota.slotTitle",
      "shared.quota.emptyCompactHint",
    ]) {
      const val = en.translate(key);
      assert.ok(val !== key && !/[\u4e00-\u9fff]/.test(val), `Expected EN translation for ${key}, got ${val}`);
    }
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED" } }),
        /Windows.*外部终端/,
      );
      const sandboxErrZh = formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "WORKSPACE_SANDBOX_UNAVAILABLE" } });
      assert.match(sandboxErrZh, /系统级目录写锁定/);
      assert.match(sandboxErrZh, /绕过代理|直接联网/);
      assert.doesNotMatch(sandboxErrZh, /ConPTY|Job Object|直连 Socket|\bhelper\b/i);
      i18n.set("en");
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED" } }),
        /Windows.*external terminal/i,
      );
      const sandboxErrEn = formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "WORKSPACE_SANDBOX_UNAVAILABLE" } });
      assert.match(sandboxErrEn, /OS-level folder write locking/i);
      assert.match(sandboxErrEn, /without blocking direct connections/i);
      assert.doesNotMatch(sandboxErrEn, /ConPTY|Job Object|direct sockets|\bhelper\b/i);
    } finally {
      i18n.set(prevLocale);
    }
    assert.equal(/Claude Code \/ Codex \/ OpenCode/.test(en.translate("shared.tui.unsupportedHint")), false);
    assert.equal(en.translate("shared.identity.desktopRouteDisabledShort"), "shared.identity.desktopRouteDisabledShort");
    assert.equal(en.translate("shared.launch.desktopOverrideHint"), "shared.launch.desktopOverrideHint");
    en.destroy();
  });
});

describe("UI craft CSS static red-line audit (identity-workbench.css + terminal.css + harness-accounts.css)", () => {
  for (const filename of ["identity-workbench.css", "terminal.css", "harness-accounts.css"]) {
    it(`${filename} obeys zero-hex, zero transition:all, zero scale(0) rules`, () => {
      const css = readFileSync(join(stylesDir, filename), "utf8");
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${filename} must not hardcode hex colors`);
      assert.equal(/transition\s*:\s*all\b/i.test(css), false, `${filename} must not use transition: all`);
      assert.equal(/scale\(\s*0\s*\)/.test(css), false, `${filename} must not animate from scale(0)`);
      assert.equal(/prefers-reduced-motion/.test(css), true, `${filename} must honor prefers-reduced-motion`);
      if (filename === "identity-workbench.css") {
        assert.equal(
          css.includes(".sp-iql-hint-slot"),
          true,
          `${filename} must style reserved .sp-iql-hint-slot for zero-jitter primary mode hints`,
        );
      }
    });
  }

  it("form.css .sp-perm-* rules obey zero-hex, zero transition:all, zero scale(0), and disable motion under both reduced-motion guards", () => {
    const css = readFileSync(join(stylesDir, "form.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const permRules: { selector: string; body: string; media?: string }[] = [];
    const collect = (source: string, media?: string) => {
      let idx = 0;
      while (idx < source.length) {
        const open = source.indexOf("{", idx);
        if (open < 0) break;
        const header = source.slice(idx, open).trim();
        let depth = 1;
        let end = open + 1;
        while (end < source.length && depth > 0) {
          if (source[end] === "{") depth += 1;
          else if (source[end] === "}") depth -= 1;
          end += 1;
        }
        const inner = source.slice(open + 1, end - 1);
        if (header.startsWith("@media")) collect(inner, header);
        else if (header.startsWith("@container")) collect(inner, media);
        else if (header.includes(".sp-perm-")) permRules.push({ selector: header, body: inner, media });
        idx = end;
      }
    };
    collect(css);
    assert.ok(permRules.length >= 10, "Expected parsed .sp-perm-* CSS rules in form.css");
    for (const rule of permRules) {
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(rule.body), false, `No hardcoded hex in ${rule.selector}`);
      assert.equal(/transition\s*:\s*all\b/i.test(rule.body), false, `No transition:all in ${rule.selector}`);
      assert.equal(/scale\(\s*0\s*\)/.test(rule.body), false, `No scale(0) in ${rule.selector}`);
    }
    const disablesTransition = (body: string) => /transition-duration\s*:\s*0\.01ms/.test(body);
    const disablesTransform = (body: string) => /transform\s*:\s*none/.test(body);
    assert.ok(
      permRules.some((r) => r.media?.includes("prefers-reduced-motion") && r.selector.includes(".sp-perm-card") && disablesTransition(r.body)),
      "prefers-reduced-motion must disable .sp-perm-card transition duration",
    );
    assert.ok(
      permRules.some((r) => r.media?.includes("prefers-reduced-motion") && r.selector.includes(".sp-perm-card:active") && disablesTransform(r.body)),
      "prefers-reduced-motion must disable .sp-perm-card active scale",
    );
    assert.ok(
      permRules.some((r) => r.selector.includes('[data-sp-reduced-motion="true"]') && r.selector.includes(".sp-perm-card") && disablesTransition(r.body)),
      'data-sp-reduced-motion="true" must disable .sp-perm-card transition duration',
    );
    assert.ok(
      permRules.some((r) => r.selector.includes('[data-sp-reduced-motion="true"]') && r.selector.includes(".sp-perm-card:active") && disablesTransform(r.body)),
      'data-sp-reduced-motion="true" must disable .sp-perm-card active scale',
    );
  });
});

describe("R2 CLI launch card partitioning & R3A 4-core-specs resolution", () => {
  it("partitionCliLaunchCards keeps only TUI-launchable cards and counts desktop-only identities separately", () => {
    const cards = [
      { key: "harness:codex", tuiSupported: true, desktopSupported: false },
      { key: "harness:antigravity", tuiSupported: false, desktopSupported: true },
      { key: "identity:dev", tuiSupported: true, desktopSupported: false },
      { key: "harness:workbuddy", tuiSupported: false, desktopSupported: true },
      { key: "harness:legacy", tuiSupported: false, desktopSupported: false },
    ];
    const part = partitionCliLaunchCards(cards, 6);
    assert.deepEqual(part.launchable.map((c) => c.key), ["harness:codex", "identity:dev"]);
    assert.equal(part.desktopOnlyCount, 2);
    assert.equal(part.unsupportedCount, 1);

    const desktopOnly = partitionCliLaunchCards(
      [{ key: "harness:ag", tuiSupported: false, desktopSupported: true }],
      6,
    );
    assert.deepEqual(desktopOnly.launchable, []);
    assert.equal(desktopOnly.desktopOnlyCount, 1);
  });

  it("resolveDerivedCoreSpecs always emits 4 fixed specs and resolves context in 3 honest tiers", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const gateway: IdentityGatewaySummary = {
        id: "openrouter",
        name: "OpenRouter 主力",
        protocol: "openai-chat",
        defaultModel: "claude-sonnet-4-6",
        endpoints: {
          "openai-chat": {
            enabled: true,
            defaultModel: "custom-fast",
            models: [
              { id: "custom-fast", requestModel: "vendor/custom-fast", contextLength: 320_000 },
              { id: "alias-claude", requestModel: "claude-sonnet-4-6[1m]" },
            ],
          },
          "anthropic-messages": {
            enabled: true,
            defaultModel: "claude-opus-4-6",
            models: [{ id: "claude-opus-4-6", contextLength: 1_048_576 }],
          },
        },
      };

      // Tier 1: gateway explicit contextLength matched by preferred protocol endpoint
      const tier1 = resolveDerivedCoreSpecs({
        draft: {
          supplyMode: "gateway",
          gateway: "openrouter",
          accountId: "",
          model: "",
          reasoningEffort: "high",
          harness: "claude",
        },
        engineName: "Claude Code",
        gateway,
        candidates: [],
        capabilities: { modelOverride: true, supportedModelProtocols: ["anthropic-messages"], reasoningEfforts: ["low", "high"] },
      });
      assert.deepEqual(tier1.map((s) => s.key), ["provider", "model", "effort", "context"]);
      assert.equal(tier1[0].value, "网关 · OpenRouter 主力");
      assert.equal(tier1[1].value, "claude-opus-4-6");
      assert.equal(tier1[1].badge, "继承");
      assert.equal(tier1[2].value, "high");
      assert.equal(tier1[3].value, "1M");

      // Tier 2: mapped requestModel falls back to shared resolveModelContextWindow (1m suffix -> 1M)
      const tier2Alias = resolveDerivedCoreSpecs({
        draft: {
          supplyMode: "gateway",
          gateway: "openrouter",
          accountId: "",
          model: "alias-claude",
          reasoningEffort: "",
          harness: "codex",
        },
        engineName: "Codex",
        gateway,
        candidates: [],
        capabilities: { modelOverride: true, supportedModelProtocols: ["openai-chat"], reasoningEfforts: ["low", "high"] },
      });
      assert.equal(tier2Alias[1].value, "alias-claude");
      assert.equal(tier2Alias[1].badge, undefined);
      assert.equal(tier2Alias[2].value, "引擎默认");
      assert.equal(tier2Alias[3].value, "1M");

      // Tier 1 from HarnessListModelsResult.contextWindowTokens
      const fromHarnessList = resolveEffectiveContextSpec({
        effectiveModel: "unknown-local-model",
        supplyMode: "native",
        discovered: {
          source: "cli",
          models: [{ id: "unknown-local-model", contextWindowTokens: 512_000 }],
        },
      });
      assert.equal(fromHarnessList.value, "512K");

      // Tier 3: unknown / unconfirmed model (e.g. gpt-6) honestly reports undeclared + unsupported effort
      const tier3 = resolveDerivedCoreSpecs({
        draft: {
          supplyMode: "native",
          gateway: "",
          accountId: "",
          model: "gpt-6-preview",
          reasoningEffort: "",
          harness: "desktop-app",
        },
        engineName: "Antigravity",
        candidates: [],
        capabilities: { modelOverride: false, reasoningEfforts: [] },
      });
      assert.equal(tier3[0].value, "引擎原生 · Antigravity");
      assert.equal(tier3[2].value, "不支持");
      assert.equal(tier3[3].value, "未声明");
      assert.equal(tier3[3].subtext, "跟随模型默认");

      // BULL-P1-4: never cross-borrow contextLength from another protocol endpoint, and prefer requestModel over alias id
      const multiEndpointGateway: IdentityGatewaySummary = {
        id: "dual-proto",
        name: "Dual Proto",
        protocol: "openai-chat",
        endpoints: {
          "openai-chat": {
            enabled: true,
            models: [
              { id: "shared-id", requestModel: "gemini-2.5-pro", contextLength: 1_000_000 },
              { id: "gpt-4o", requestModel: "claude-sonnet-4" },
            ],
          },
          "anthropic-messages": {
            enabled: true,
            models: [{ id: "shared-id", requestModel: "claude-sonnet-4" }],
          },
        },
      };
      const noCrossBorrow = resolveEffectiveContextSpec({
        effectiveModel: "shared-id",
        supplyMode: "gateway",
        gateway: multiEndpointGateway,
        supportedProtocols: ["anthropic-messages"],
        candidates: [{ id: "shared-id", contextLength: 1_000_000 }],
      });
      assert.equal(noCrossBorrow.value, "200K");

      const aliasPrefersRequestModel = resolveEffectiveContextSpec({
        effectiveModel: "gpt-4o",
        supplyMode: "gateway",
        gateway: multiEndpointGateway,
        supportedProtocols: ["openai-chat"],
      });
      assert.equal(aliasPrefersRequestModel.value, "200K");

      // BULL-P2-3: non-integer contextLength (0.5) must not block static fallback, and unsupported adapter overrides stale effort
      const invalidFloatFallback = resolveEffectiveContextSpec({
        effectiveModel: "claude-sonnet-4",
        supplyMode: "native",
        discovered: { source: "cli", models: [{ id: "claude-sonnet-4", contextWindowTokens: 0.5 }] },
      });
      assert.equal(invalidFloatFallback.value, "200K");

      const staleEffortUnsupported = resolveDerivedCoreSpecs({
        draft: {
          supplyMode: "native",
          gateway: "",
          accountId: "",
          model: "claude-sonnet-4",
          reasoningEffort: "high",
          harness: "desktop-app",
        },
        engineName: "Cursor",
        candidates: [],
        capabilities: { modelOverride: false, reasoningEfforts: [] },
      });
      assert.equal(staleEffortUnsupported[2].value, "不支持");

      // Base harness always emits 4 fixed cells
      const baseSpecs = resolveBaseCoreSpecs({
        engineName: "Codex CLI",
        capabilities: { modelOverride: true, reasoningEfforts: ["low", "medium", "high"] },
      });
      assert.deepEqual(baseSpecs.map((s) => s.key), ["provider", "model", "effort", "context"]);
      assert.equal(baseSpecs[0].value, "引擎原生 · Codex CLI");
      assert.equal(baseSpecs[1].value, "引擎默认");
      assert.equal(baseSpecs[2].value, "引擎默认");
      assert.equal(baseSpecs[3].value, "未声明");

      // Explicit contextWindowTokens override takes priority ONLY when adapter supports contextWindowOverride=true
      const explicitOverrideSpecs = resolveDerivedCoreSpecs({
        draft: {
          supplyMode: "gateway",
          gateway: "openrouter",
          accountId: "",
          model: "custom-fast",
          reasoningEffort: "",
          contextWindowTokens: "1M",
          harness: "codex",
        },
        engineName: "Codex",
        gateway,
        candidates: [],
        capabilities: {
          modelOverride: true,
          contextWindowOverride: true,
          supportedModelProtocols: ["openai-chat"],
        },
      });
      assert.equal(explicitOverrideSpecs[3].value, "1M");
      assert.equal(explicitOverrideSpecs[3].badge, "覆写");

      // Unsupported engine never lies in CoreSpecsBar even if stale contextWindowTokens exists in draft
      const unsupportedStaleSpecs = resolveDerivedCoreSpecs({
        draft: {
          supplyMode: "gateway",
          gateway: "openrouter",
          accountId: "",
          model: "custom-fast",
          reasoningEffort: "",
          contextWindowTokens: "1000000",
          harness: "antigravity",
        },
        engineName: "Antigravity",
        gateway,
        candidates: [],
        capabilities: {
          modelOverride: true,
          contextWindowOverride: false,
          supportedModelProtocols: ["openai-chat"],
        },
      });
      assert.equal(unsupportedStaleSpecs[3].value, "320K");
      assert.equal(unsupportedStaleSpecs[3].badge, undefined);

      // Inherited context window accurately distinguishes explicit gateway config vs static estimate vs native
      assert.deepEqual(
        resolveInheritedContextWindow({
          effectiveModel: "custom-fast",
          supplyMode: "gateway",
          gateway,
          supportedProtocols: ["openai-chat"],
        }),
        { tokens: 320_000, source: "gateway" },
      );
      assert.deepEqual(
        resolveInheritedContextWindow({
          effectiveModel: "deepseek-v4",
          supplyMode: "gateway",
          gateway,
          supportedProtocols: ["openai-chat"],
        }),
        { tokens: 1_000_000, source: "static" },
      );
      assert.deepEqual(
        resolveInheritedContextWindow({
          effectiveModel: "gpt-5-codex",
          supplyMode: "native",
          candidates: [{ id: "gpt-5-codex", contextWindowTokens: 272_000 }],
        }),
        { tokens: 272_000, source: "native" },
      );

      // Draft dirty check, full document save/clear/capability filtering, and prefix-free context chip
      const withCtxItem = makeDerived("big-ctx", "codex", {
        model: "gpt-5-codex",
        contextWindowTokens: 1_000_000,
        document: {
          specVersion: "1",
          harness: "codex",
          name: "Big Ctx",
          model: "gpt-5-codex",
          contextWindowTokens: 1_000_000,
        },
      });
      const ctxDraft = createDraftFromIdentity("codex", withCtxItem);
      assert.equal(ctxDraft.contextWindowTokens, "1000000");
      assert.equal(isIdentityBasicDirty(ctxDraft, withCtxItem), false);
      const chipsWithCtx = describeIdentityOverrides(withCtxItem, new Map(), new Map());
      assert.equal(chipsWithCtx.some((c) => c.label.includes("上下文") || c.label.includes("Context")), false);
      const ctxChip = chipsWithCtx.find((c) => c.key === "context");
      assert.equal(ctxChip?.label, "1M");
      assert.match(ctxChip?.title ?? "", /上下文窗口 · 1M.*覆写.*1,000,000/);

      const editedCtxDraft = { ...ctxDraft, contextWindowTokens: "512K" };
      assert.equal(isIdentityBasicDirty(editedCtxDraft, withCtxItem), true);
      const savedEditedDoc = buildIdentityFullDocument(editedCtxDraft, withCtxItem, {
        supportsContextWindowOverride: true,
      });
      assert.equal(savedEditedDoc.contextWindowTokens, 512_000);

      // Switching to / saving on an engine without contextWindowOverride strips contextWindowTokens
      const savedUnsupportedDoc = buildIdentityFullDocument(
        { ...editedCtxDraft, harness: "antigravity" },
        withCtxItem,
        { supportsContextWindowOverride: false },
      );
      assert.equal("contextWindowTokens" in savedUnsupportedDoc, false);

      const clearedCtxDraft = { ...ctxDraft, contextWindowTokens: "" };
      const savedClearedDoc = buildIdentityFullDocument(clearedCtxDraft, withCtxItem);
      assert.equal("contextWindowTokens" in savedClearedDoc, false);

      const createdWithCtx = buildIdentityCreateDocument(
        {
          ...createDraftFromIdentity("codex"),
          id: "ctx-new",
          contextWindowTokens: "256000",
        },
        { supportsContextWindowOverride: true },
      );
      assert.equal(createdWithCtx.contextWindowTokens, 256_000);

      const createdUnsupported = buildIdentityCreateDocument(
        {
          ...createDraftFromIdentity("antigravity"),
          id: "ctx-unsupported",
          contextWindowTokens: "256000",
        },
        { supportsContextWindowOverride: false },
      );
      assert.equal("contextWindowTokens" in createdUnsupported, false);
    } finally {
      i18n.set(prev);
    }
  });
});

describe("Per-install capability resolution & primary launch mode state", () => {
  it("resolves harness capabilities with strict priority and cleans dependent flags", () => {
    const adapterCaps = {
      detect: true,
      launch: true,
      resume: true,
      interrupt: true,
      history: true,
      mcp: true,
      skills: true,
      modelOverride: true,
      isolatedProfile: true,
      identityLogin: true,
      openTui: true,
      tuiResume: true,
      openDesktop: true,
      openDesktopDirectory: true,
      supportedModelProtocols: ["openai-responses" as const],
    };
    const adaptersByTarget = new Map([["codex-cli", { capabilities: adapterCaps }]]);
    const adapterCapabilities = {
      "codex-cli": { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true, supportedModelProtocols: ["openai-responses" as const] },
    };
    const harnessCapabilities = {
      "codex-cli-only": { openTui: true, openDesktop: false, supportedModelProtocols: ["openai-responses" as const] },
      "kimi-app": { openTui: false, openDesktop: true, openDesktopDirectory: false, supportedModelProtocols: [] },
    };

    // Priority: harness.capabilities > harnessCapabilities > adapterCapabilities > adaptersByTarget
    const pureCliCodex = resolveEffectiveHarnessCapabilities({
      harnessId: "codex-cli-only",
      targetId: "codex-cli",
      harnessCapabilities,
      adapterCapabilities,
      adaptersByTarget,
    });
    assert.equal(pureCliCodex?.openTui, true);
    assert.equal(pureCliCodex?.openDesktop, false);
    assert.equal(pureCliCodex?.openDesktopDirectory, false, "openDesktop=false must force openDesktopDirectory=false");
    assert.equal(pureCliCodex?.identityLogin, true, "adapter-level metadata must still be preserved");

    const kimiApp = resolveEffectiveHarnessCapabilities({
      harnessId: "kimi-app",
      targetId: "kimi-cli",
      harnessCapabilities,
      adapterCapabilities: {
        "kimi-cli": { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: false, supportedModelProtocols: ["openai-chat"] },
      },
    });
    assert.equal(kimiApp?.openTui, false);
    assert.equal(kimiApp?.tuiResume, false, "openTui=false must force tuiResume=false");
    assert.equal(kimiApp?.openDesktop, true);
    assert.deepEqual(kimiApp?.supportedModelProtocols, []);

    const entryOverride = resolveEffectiveHarnessCapabilities({
      harnessId: "codex-cli-only",
      targetId: "codex-cli",
      harness: {
        id: "codex-cli-only",
        targetId: "codex-cli",
        capabilities: {
          openTui: true,
          tuiResume: true,
          openDesktop: true,
          openDesktopDirectory: true,
          modelOverride: true,
          supportedModelProtocols: ["openai-responses"],
        },
      },
      harnessCapabilities,
      adapterCapabilities,
      adaptersByTarget,
    });
    assert.equal(entryOverride?.openDesktop, true, "harness.capabilities takes highest precedence over harnessCapabilities");

    // Per-install empty supportedModelProtocols rejects gateway binding in supply diagnostics
    const kimiHarness: HarnessEntry = {
      ...makeHarness("kimi-app", "kimi-cli", "Kimi (Kimi.app)"),
      capabilities: {
        openTui: false,
        tuiResume: false,
        openDesktop: true,
        openDesktopDirectory: false,
        modelOverride: false,
        supportedModelProtocols: [],
      },
    };
    const kimiAdapter = { targetId: "kimi-cli", displayName: "Kimi", capabilities: adapterCaps };
    const diag = evaluateIdentitySupplyDiagnostics(
      { ...createDraftFromIdentity("kimi-app"), supplyMode: "gateway", gateway: "gw-1" },
      [kimiHarness],
      new Map([["kimi-cli", kimiAdapter]]),
      new Map([["gw-1", { id: "gw-1", name: "GW", protocol: "openai-responses", protocols: ["openai-responses"] }]]),
      new Map(),
    );
    assert.equal(diag?.tone, "error");
  });

  it("exposes primaryMode and showPrimaryModeSwitch accurately across dual, pure-desktop, pure-cli, gateway, and handoff states", () => {
    const base = {
      hasTarget: true,
      routeMode: "native" as const,
      isHandoffResume: false,
      isCombination: false,
      preferredTerminal: "cli-workbench" as const,
      selectedTarget: "cli-workbench" as const,
    };

    const dualCli = evaluateQuickLaunchState({
      ...base,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true },
    });
    assert.deepEqual([dualCli.primaryMode, dualCli.showPrimaryModeSwitch], ["cli", true]);

    const dualDesktop = evaluateQuickLaunchState({
      ...base,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true },
      selectedTarget: "native-desktop",
    });
    assert.deepEqual([dualDesktop.primaryMode, dualDesktop.showPrimaryModeSwitch], ["desktop", true]);

    const dualGateway = evaluateQuickLaunchState({
      ...base,
      routeMode: "gateway",
      capabilities: { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true },
      selectedTarget: "native-desktop",
    });
    assert.deepEqual(
      [dualGateway.primaryMode, dualGateway.showPrimaryModeSwitch, dualGateway.desktopSelectable, dualGateway.desktopDisabledReason],
      ["cli", true, false, "gateway"],
    );

    const pureCli = evaluateQuickLaunchState({
      ...base,
      capabilities: { openTui: true, tuiResume: true, openDesktop: false },
    });
    assert.deepEqual([pureCli.primaryMode, pureCli.showPrimaryModeSwitch], ["cli", false]);

    const pureDesktop = evaluateQuickLaunchState({
      ...base,
      capabilities: { openTui: false, openDesktop: true, openDesktopDirectory: false },
    });
    assert.deepEqual([pureDesktop.primaryMode, pureDesktop.showPrimaryModeSwitch], ["desktop", false]);

    const pureDesktopBlocked = evaluateQuickLaunchState({
      ...base,
      routeMode: "gateway",
      capabilities: { openTui: false, openDesktop: true },
    });
    assert.deepEqual([pureDesktopBlocked.primaryMode, pureDesktopBlocked.showPrimaryModeSwitch], [null, false]);

    const handoffDual = evaluateQuickLaunchState({
      ...base,
      isHandoffResume: true,
      capabilities: { openTui: true, tuiResume: true, openDesktop: true },
    });
    assert.deepEqual([handoffDual.primaryMode, handoffDual.showPrimaryModeSwitch], ["cli", false]);

    const loadingNonResume = evaluateQuickLaunchState({
      ...base,
      hasTarget: false,
      capabilities: undefined,
    });
    assert.deepEqual(
      [loadingNonResume.canTui, loadingNonResume.canDesktop, loadingNonResume.showCwdField, loadingNonResume.canLaunch, loadingNonResume.primaryMode],
      [false, false, false, false, null],
    );
  });

  it("B10: buildDerivedIdentitySaveRequest omits untouched legacy >40-char userTags and sends explicit [] when cleared", () => {
    const legacyTag = "a".repeat(41);
    const item = makeDerived("legacy-tag-id", "claude", {
      name: "Original",
      userTags: [legacyTag],
    });
    const baseDraft = createDraftFromIdentity("claude", item);

    // Renaming without modifying tags must omit `userTags` so backend preserves legacy tags
    const renameReq = buildDerivedIdentitySaveRequest({ ...baseDraft, name: "Renamed" }, item);
    assert.equal(renameReq.id, "legacy-tag-id");
    assert.equal(renameReq.create, false);
    assert.equal(renameReq.document.name, "Renamed");
    assert.equal("userTags" in renameReq, false);

    // Modifying tags includes `userTags`
    const editedTagsReq = buildDerivedIdentitySaveRequest({ ...baseDraft, draftUserTags: ["valid-tag"] }, item);
    assert.deepEqual(editedTagsReq.userTags, ["valid-tag"]);

    // Clearing tags explicitly sends `[]`
    const clearedTagsReq = buildDerivedIdentitySaveRequest({ ...baseDraft, draftUserTags: [] }, item);
    assert.deepEqual(clearedTagsReq.userTags, []);
  });

  it("B04: shouldApplyIdentitySaveToDraft refuses late responses when user edited further or switched entities", () => {
    const itemA = makeDerived("id-a", "claude", { name: "Alpha" });
    const submittedDraft = { ...createDraftFromIdentity("claude", itemA), name: "Alpha Saved" };

    // Same identity & unchanged draft -> safe to reset draft from server response
    assert.equal(
      shouldApplyIdentitySaveToDraft({
        currentSelection: { kind: "derived", identityId: "id-a" },
        currentDraft: { ...submittedDraft },
        submittedIdentityId: "id-a",
        submittedDraft,
      }),
      true,
    );

    // Same identity but user kept typing while save was in flight -> must NOT clobber newer edit
    assert.equal(
      shouldApplyIdentitySaveToDraft({
        currentSelection: { kind: "derived", identityId: "id-a" },
        currentDraft: { ...submittedDraft, name: "Alpha Newer Edit" },
        submittedIdentityId: "id-a",
        submittedDraft,
      }),
      false,
    );

    // Switched to identity B -> must NOT overwrite B's draft
    assert.equal(
      shouldApplyIdentitySaveToDraft({
        currentSelection: { kind: "derived", identityId: "id-b" },
        currentDraft: { ...submittedDraft },
        submittedIdentityId: "id-a",
        submittedDraft,
      }),
      false,
    );

    // Switched to base harness -> must NOT touch draft
    assert.equal(
      shouldApplyIdentitySaveToDraft({
        currentSelection: { kind: "base", identityId: undefined },
        currentDraft: { ...submittedDraft },
        submittedIdentityId: "id-a",
        submittedDraft,
      }),
      false,
    );
  });

  it("B05: matchHarnessNativeAssets drops stale assets belonging to a different harness id", () => {
    const assetsA = {
      id: "harness-a",
      targetId: "codex-cli",
      supported: true,
      isolatedProfile: true,
      shareNativeAssets: true,
      nativeExtensions: true,
      skills: [],
      mcps: [],
      plugins: [],
      warnings: [],
    };
    assert.equal(matchHarnessNativeAssets(assetsA, "harness-a"), assetsA);
    assert.equal(matchHarnessNativeAssets(assetsA, "harness-b"), null);
    assert.equal(matchHarnessNativeAssets(null, "harness-b"), null);
    assert.equal(matchHarnessNativeAssets(assetsA, null), null);
  });
});

describe("IdentityTreeSidebar derived override chips (#287)", () => {
  it("resolves context chip with strict priority (explicit > gateway > static) and omits when unknown", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const gateway: IdentityGatewaySummary = {
        id: "gw-multi",
        name: "Multi GW",
        protocol: "openai-chat",
        endpoints: {
          "openai-chat": {
            enabled: true,
            defaultModel: "gw-custom-512k",
            models: [
              { id: "gw-custom-512k", contextLength: 512_000 },
              { id: "claude-opus-4", contextLength: 512_000 },
              { id: "alias-1m", requestModel: "claude-sonnet-4-6[1m]" },
            ],
          },
          "anthropic-messages": {
            enabled: true,
            defaultModel: "claude-opus-4",
            models: [{ id: "claude-opus-4", contextLength: 200_000 }],
          },
        },
      };
      const gwMap = new Map<string, IdentityGatewaySummary>([[gateway.id, gateway]]);

      // 1. Explicit contextWindowTokens overrides gateway contextLength & static table
      const explicitItem = makeDerived("explicit-1m", "codex", {
        gateway: "gw-multi",
        model: "claude-opus-4",
        reasoningEffort: "xhigh",
        contextWindowTokens: 1_000_000,
        document: {
          specVersion: "1",
          harness: "codex",
          name: "Explicit 1M",
          gateway: "gw-multi",
          model: "claude-opus-4",
          reasoningEffort: "xhigh",
          contextWindowTokens: 1_000_000,
        },
      });
      const explicitChips = describeIdentityOverrides(explicitItem, new Map(), gwMap, {
        capabilities: { contextWindowOverride: true, supportedModelProtocols: ["openai-chat"] },
      });
      assert.equal(explicitChips.find((c) => c.key === "effort")?.label, "xhigh");
      assert.equal(explicitChips.find((c) => c.key === "effort")?.title, "思考档位 · xhigh");
      assert.equal(explicitChips.find((c) => c.key === "context")?.label, "1M");
      assert.equal(explicitChips.find((c) => c.key === "context")?.title, "上下文窗口 · 1M（覆写，1,000,000 tokens）");

      // 1b. When engine explicitly forbids contextWindowOverride, stale override falls back to gateway endpoint
      const unsupportedChips = describeIdentityOverrides(explicitItem, new Map(), gwMap, {
        capabilities: { contextWindowOverride: false, supportedModelProtocols: ["anthropic-messages"] },
      });
      assert.equal(unsupportedChips.find((c) => c.key === "context")?.label, "200K");
      assert.equal(unsupportedChips.find((c) => c.key === "context")?.title, "上下文窗口 · 200K（200,000 tokens）");

      // 2. Gateway contextLength wins over static model table and works via gateway defaultModel
      const gwDefaultItem = makeDerived("gw-default", "codex", {
        gateway: "gw-multi",
        reasoningEffort: "max",
      });
      const gwDefaultChips = describeIdentityOverrides(gwDefaultItem, new Map(), gwMap, {
        capabilities: { supportedModelProtocols: ["openai-chat"] },
      });
      assert.equal(gwDefaultChips.find((c) => c.key === "effort")?.label, "max");
      assert.equal(gwDefaultChips.find((c) => c.key === "context")?.label, "512K");

      // 3. Static resolveModelContextWindow fallback (direct model, alias requestModel, and inherited base defaultModel)
      const aliasItem = makeDerived("gw-alias", "codex", { gateway: "gw-multi", model: "alias-1m" });
      assert.equal(
        describeIdentityOverrides(aliasItem, new Map(), gwMap, {
          capabilities: { supportedModelProtocols: ["openai-chat"] },
        }).find((c) => c.key === "context")?.label,
        "1M",
      );
      const inheritedBaseItem = makeDerived("base-inherit-model", "claude", {});
      const baseHarness = { ...makeHarness("claude", "claude-code-cli", "Claude Code"), defaultModel: "claude-sonnet-4" };
      assert.equal(
        describeIdentityOverrides(inheritedBaseItem, new Map(), new Map(), { harness: baseHarness }).find(
          (c) => c.key === "context",
        )?.label,
        "200K",
      );

      // 4. Unknown model omits context chip completely
      const unknownItem = makeDerived("unknown-model", "codex", { model: "internal-preview-v0", reasoningEffort: "high" });
      const unknownChips = describeIdentityOverrides(unknownItem, new Map(), new Map());
      assert.equal(unknownChips.some((c) => c.key === "context"), false);
      assert.equal(unknownChips.find((c) => c.key === "effort")?.label, "high");

      // 5. EN locale keeps raw values and localized titles
      i18n.set("en");
      const enChips = describeIdentityOverrides(explicitItem, new Map(), gwMap, {
        capabilities: { contextWindowOverride: true, supportedModelProtocols: ["openai-chat"] },
      });
      assert.equal(enChips.find((c) => c.key === "effort")?.label, "xhigh");
      assert.equal(enChips.find((c) => c.key === "effort")?.title, "Reasoning effort · xhigh");
      assert.equal(enChips.find((c) => c.key === "context")?.label, "1M");
      assert.equal(enChips.find((c) => c.key === "context")?.title, "Context window · 1M (override, 1,000,000 tokens)");
    } finally {
      i18n.set(prev);
    }
  });

  it("never folds core chips into +N and folds only tools/prompt when exceeding inline budget", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const gwMap = new Map<string, IdentityGatewaySummary>([
        ["gw-1", { id: "gw-1", name: "Primary", protocol: "openai-responses" }],
      ]);

      // All 4 core chips + 2 secondary -> all 4 core stay visible, only tools & prompt fold into +2
      const fullItem = makeDerived("full-4-core", "codex", {
        gateway: "gw-1",
        model: "gpt-5-codex",
        reasoningEffort: "high",
        contextWindowTokens: 1_000_000,
        tools: [{ kind: "combination", id: "kit-a" }, { kind: "skill", id: "skill-b" }],
        systemPrompt: "Be strict.",
        document: {
          specVersion: "1",
          harness: "codex",
          name: "Full 4 Core",
          gateway: "gw-1",
          model: "gpt-5-codex",
          reasoningEffort: "high",
          contextWindowTokens: 1_000_000,
          tools: [{ kind: "combination", id: "kit-a" }, { kind: "skill", id: "skill-b" }],
          systemPrompt: "Be strict.",
        },
      });
      const fullPart = partitionSidebarOverrideChips(describeIdentityOverrides(fullItem, new Map(), gwMap));
      assert.deepEqual(fullPart.visible.map((c) => c.key), ["supply", "model", "effort", "context"]);
      assert.deepEqual(fullPart.folded.map((c) => c.key), ["tools", "prompt"]);
      assert.equal(fullPart.foldedTitle, "2 项工具 · 系统提示词");

      // 4 core chips with no secondary -> zero +N
      const coreOnly = describeIdentityOverrides(fullItem, new Map(), gwMap).filter(
        (c) => c.key !== "tools" && c.key !== "prompt",
      );
      const coreOnlyPart = partitionSidebarOverrideChips(coreOnly);
      assert.equal(coreOnlyPart.visible.length, 4);
      assert.equal(coreOnlyPart.folded.length, 0);

      // Secondary-only (tools + prompt, 0 core) -> never folded into a lonely +2
      const toolsOnlyItem = makeDerived("tools-only", "cursor", {
        tools: [{ kind: "combination", id: "ui-kit" }],
        systemPrompt: "Review UI.",
      });
      const toolsOnlyPart = partitionSidebarOverrideChips(describeIdentityOverrides(toolsOnlyItem, new Map(), gwMap));
      assert.deepEqual(toolsOnlyPart.visible.map((c) => c.key), ["tools", "prompt"]);
      assert.equal(toolsOnlyPart.folded.length, 0);

      // Compact row with 3 total (supply + tools + prompt) stays inline without pointless +N
      const compact3 = makeDerived("compact-3", "cursor", {
        gateway: "gw-1",
        tools: [{ kind: "skill", id: "lint" }],
        systemPrompt: "Check lint.",
      });
      const compact3Part = partitionSidebarOverrideChips(describeIdentityOverrides(compact3, new Map(), gwMap));
      assert.deepEqual(compact3Part.visible.map((c) => c.key), ["supply", "tools", "prompt"]);
      assert.equal(compact3Part.folded.length, 0);
    } finally {
      i18n.set(prev);
    }
  });

  it("renders all core chips in IdentityTreeSidebar without prefixes and avoids duplicating them in IdentityCoreSpecsBar", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const harness = makeHarness("codex", "codex-cli", "Codex CLI");
      const gwMap = new Map<string, IdentityGatewaySummary>([
        ["gw-main", { id: "gw-main", name: "主力网关", protocol: "openai-responses" }],
      ]);
      const item = makeDerived("refactor-bot", "codex", {
        name: "重构助手",
        gateway: "gw-main",
        model: "gpt-5-codex",
        reasoningEffort: "xhigh",
        contextWindowTokens: 1_000_000,
        tools: [{ kind: "combination", id: "ui-polish-kit" }],
        systemPrompt: "Strict refactor mode.",
        document: {
          specVersion: "1",
          harness: "codex",
          name: "重构助手",
          gateway: "gw-main",
          model: "gpt-5-codex",
          reasoningEffort: "xhigh",
          contextWindowTokens: 1_000_000,
          tools: [{ kind: "combination", id: "ui-polish-kit" }],
          systemPrompt: "Strict refactor mode.",
        },
      });

      const sidebarHtml = renderToStaticMarkup(
        createElement(IdentityTreeSidebar, {
          harnesses: [harness],
          identities: [item],
          accountsById: new Map(),
          gatewaysById: gwMap,
          harnessCapabilities: {
            codex: { modelOverride: true, contextWindowOverride: true, supportedModelProtocols: ["openai-responses"] },
          },
          allTags: [],
          selection: { kind: "derived", identityId: "refactor-bot" },
          loading: false,
          filter: { query: "", values: {}, sort: "" },
          onFilterChange: () => {},
          onSelectBase: () => {},
          onSelectDerived: () => {},
          onCreateDerived: () => {},
          onScanHarness: () => {},
          onRegisterHarness: () => {},
          onRefresh: () => {},
          onQuickLaunch: () => {},
        }),
      );

      for (const key of ["supply", "model", "effort", "context"]) {
        assert.match(sidebarHtml, new RegExp(`data-override-chip="${key}"`), `expected core chip ${key}`);
      }
      assert.equal(sidebarHtml.includes('data-override-chip="permission"'), false);
      assert.match(sidebarHtml, /data-override-chip="effort" title="思考档位 · xhigh">xhigh</);
      assert.match(sidebarHtml, /data-override-chip="context" title="上下文窗口 · 1M（覆写，1,000,000 tokens）">1M</);
      assert.match(sidebarHtml, /data-override-overflow="2" title="1 项工具 · 系统提示词"[^>]*>\+2</);
      assert.equal(sidebarHtml.includes(">思考 ·"), false);
      assert.equal(sidebarHtml.includes(">上下文 ·"), false);

      // Right-hand IdentityCoreSpecsBar secondaryOverrides keeps only tools/prompt (never duplicates effort/context)
      const allOverrides = describeIdentityOverrides(item, new Map(), gwMap);
      const secondaryOverrides = allOverrides.filter(
        (chip) => chip.key === "tools" || chip.key === "prompt",
      );
      assert.deepEqual(secondaryOverrides.map((c) => c.key), ["tools", "prompt"]);
      const barHtml = renderToStaticMarkup(
        createElement(IdentityCoreSpecsBar, {
          specs: resolveDerivedCoreSpecs({
            draft: createDraftFromIdentity("codex", item),
            engineName: "Codex",
            gateway: gwMap.get("gw-main"),
            candidates: [],
            capabilities: { modelOverride: true, contextWindowOverride: true, reasoningEfforts: ["high", "xhigh"] },
          }),
          secondaryOverrides,
        }),
      );
      assert.equal((barHtml.match(/sp-idw-override-list[\s\S]*?<\/div>/)?.[0] ?? "").includes("xhigh"), false);
      assert.equal((barHtml.match(/sp-idw-override-list[\s\S]*?<\/div>/)?.[0] ?? "").includes(">1M<"), false);

      // CSS ensures natural wrapping instead of horizontal clipping
      const css = readFileSync(join(stylesDir, "identity-workbench.css"), "utf8");
      const overrideRowRule = css.match(/\.sp-idw-override-row\s*\{[^}]*\}/)?.[0] ?? "";
      assert.match(overrideRowRule, /flex-wrap\s*:\s*wrap/);
      assert.equal(/overflow\s*:\s*hidden/.test(overrideRowRule), false);
    } finally {
      i18n.set(prev);
    }
  });

  it("renders official account hints and disabled button titles across harness states in zh-CN and en", () => {
    const prev = i18n.get();
    const noop = () => {};
    const supportedHarness = makeHarness("codex", "codex-cli", "Codex");
    const unsupportedHarness = makeHarness("legacy", "legacy-cli", "Legacy");
    const renderDetail = (harness: string, accountPool: boolean) =>
      renderToStaticMarkup(
        createElement(IdentityDerivedDetail, {
          creating: true,
          selected: null,
          draft: {
            id: "dev",
            name: "Dev",
            avatar: "",
            harness,
            model: "",
            reasoningEffort: "",
            contextWindowTokens: "",
            supplyMode: "account",
            accountPool,
            accountId: "",
            gateway: "",
            systemPrompt: "",
            draftUserTags: [],
            tools: [],
          },
          basicDirty: false,
          toolsPromptDirty: false,
          draftChangeToken: 0,
          saving: false,
          busyKey: null,
          checkingAccountId: null,
          harnesses: [supportedHarness, unsupportedHarness],
          adaptersByTarget: new Map([
            ["codex-cli", { targetId: "codex-cli", displayName: "Codex", kind: "cli" }],
            ["legacy-cli", { targetId: "legacy-cli", displayName: "Legacy", kind: "cli" }],
          ]),
          harnessCapabilities: {
            codex: { modelOverride: true, identityLogin: true, supportedModelProtocols: [] },
            legacy: { modelOverride: true, identityLogin: false, supportedModelProtocols: [] },
          },
          tools: [],
          gateways: [],
          gatewaysById: new Map(),
          accounts: [],
          accountsById: new Map(),
          harnessQuotasById: new Map(),
          allTags: [],
          isMobile: false,
          onBack: noop,
          onCancelCreate: noop,
          onDraftChange: noop,
          onCreateSave: noop,
          onJumpBase: noop,
          onRefreshAccountStatus: noop,
          onReloadAccounts: noop,
          onRefreshCatalog: noop,
          onCopy: noop,
          onRemove: noop,
          onLaunch: noop,
          onOpenDesktop: noop,
          onOpenBrowser: noop,
          onOpenShellDebug: noop,
        }),
      );
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        const needHarnessText = tr("shared.identity.accountNeedHarnessHint", "");
        const unsupportedText = tr("shared.identity.accountUnsupportedHint", "");
        const routingLabel = tr("shared.identity.accountModeLabel", "");
        const routingHelpLabel = tr("shared.helpTip.ariaNamed", "", { field: routingLabel });
        assert.ok(needHarnessText.length > 0);
        assert.ok(unsupportedText.length > 0);
        assert.ok(routingLabel.length > 0 && routingHelpLabel.length > 0);

        for (const pool of [true, false]) {
          const noHarnessHtml = renderDetail("", pool);
          assert.ok(noHarnessHtml.includes(needHarnessText));
          assert.ok(noHarnessHtml.includes(`title="${needHarnessText}"`));

          const unsupportedHtml = renderDetail("legacy", pool);
          assert.ok(unsupportedHtml.includes(unsupportedText));
          assert.ok(unsupportedHtml.includes(`title="${unsupportedText}"`));

          const supportedHtml = renderDetail("codex", pool);
          assert.ok(supportedHtml.includes(`aria-label="${routingHelpLabel}"`));
          assert.equal(supportedHtml.includes(needHarnessText), false);
          assert.equal(supportedHtml.includes(`title="${unsupportedText}"`), false);
        }
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("W6-12: explicit Follow default clears reasoningEffort while auto model switch clamps, and empty effort omits reasoningEffort on save", () => {
    const clamp = (requested: string) => requested;
    // Explicit inherit on model-b (supports only low/medium while prev was high) -> must NOT clamp to medium
    assert.deepEqual(
      resolveDerivedModelEffortPair({
        prevModel: "model-a",
        prevEffort: "high",
        nextModel: "model-b",
        nextEffort: "",
        effortSource: "explicit",
        supportedEfforts: ["low", "medium"],
        clampEffort: clamp,
      }),
      { model: "model-b", reasoningEffort: "" },
    );
    // Auto model-only switch from high to low/medium -> preserves downward clamp to medium
    assert.deepEqual(
      resolveDerivedModelEffortPair({
        prevModel: "model-a",
        prevEffort: "high",
        nextModel: "model-b",
        nextEffort: "",
        effortSource: "auto",
        supportedEfforts: ["low", "medium"],
        clampEffort: clamp,
      }),
      { model: "model-b", reasoningEffort: "medium" },
    );
    // Saved identity document omits reasoningEffort when empty
    const saved = buildIdentityFullDocument(
      {
        id: "d1", name: "D1", avatar: "", harness: "codex", model: "model-b", reasoningEffort: "",
        contextWindowTokens: "", supplyMode: "native", accountPool: false, accountId: "", gateway: "",
        tools: [], systemPrompt: "", draftUserTags: [],
      } as Parameters<typeof buildIdentityFullDocument>[0],
      {
        id: "d1", ref: { identity: "d1" }, default: false,
        document: { specVersion: "1", harness: "codex", model: "model-a", reasoningEffort: "high" },
      } as unknown as Parameters<typeof buildIdentityFullDocument>[1],
    );
    assert.equal(saved.model, "model-b");
    assert.equal("reasoningEffort" in saved, false);
  });

  it("W7-20: reconcileIdentityDraftAfterCreate carries post-submit edits while keeping saved id immutable and supply fields atomic", () => {
    const submitted = {
      ...createDraftFromIdentity("codex-main"),
      id: "arch-1",
      name: "Arch v1",
      systemPrompt: "v1",
      supplyMode: "native" as const,
    };
    const savedBase = {
      ...submitted,
      name: "Arch v1",
      model: "gpt-5",
      draftUserTags: ["base"],
    };
    const current = {
      ...submitted,
      id: "mutated-id-ignored",
      name: "Arch v2",
      systemPrompt: "follow-up rules",
      supplyMode: "gateway" as const,
      gateway: "gw-1",
    };
    const merged = reconcileIdentityDraftAfterCreate(current, submitted, savedBase);
    assert.equal(merged.id, "arch-1");
    assert.equal(merged.name, "Arch v2");
    assert.equal(merged.systemPrompt, "follow-up rules");
    assert.equal(merged.model, "gpt-5");
    assert.deepEqual(merged.draftUserTags, ["base"]);
    assert.equal(merged.supplyMode, "gateway");
    assert.equal(merged.gateway, "gw-1");
    assert.equal(merged.accountId, "");
  });

  it("W17-D5-04: confirmed discard restores derived draft from saved document so subsequent rename never submits discarded prompt", () => {
    const savedIdentity = {
      id: "dev-1",
      name: "Dev",
      ref: { identity: "dev-1" },
      default: false,
      harnessId: "codex-main",
      document: { specVersion: "1", name: "Dev", harness: "codex-main", systemPrompt: "saved prompt" },
    } as unknown as IdentityWorkbenchItem;
    const harnesses = [{ id: "codex-main", name: "Codex" }] as unknown as HarnessEntry[];
    const dirtyDraft = {
      ...createDraftFromIdentity("codex-main", savedIdentity),
      systemPrompt: "discarded prompt edit",
    };

    const restored = resolveDraftAfterConfirmedDiscard({
      selection: { kind: "derived", identityId: "dev-1" },
      identities: [savedIdentity],
      harnesses,
      currentDraft: dirtyDraft,
    });
    assert.equal(restored.systemPrompt, "saved prompt");
    const renamedSave = buildDerivedIdentitySaveRequest({ ...restored, name: "Dev Renamed" }, savedIdentity);
    assert.equal(renamedSave.document.name, "Dev Renamed");
    assert.equal(renamedSave.document.systemPrompt, "saved prompt");

    // Canceling discard keeps currentDraft untouched (only confirm calls resolveDraftAfterConfirmedDiscard);
    // creating-derived discard resets to blank draft for parent harness.
    const resetCreate = resolveDraftAfterConfirmedDiscard({
      selection: { kind: "create-derived", parentHarnessId: "codex-main" },
      identities: [savedIdentity],
      harnesses,
      currentDraft: { ...dirtyDraft, name: "Unsaved New" },
    });
    assert.equal(resetCreate.name, "");
    assert.equal(resetCreate.systemPrompt, "");
  });
});
