import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACCOUNT_ENGINE_NAMES,
  formatAccountStatusRefresh,
  harnessAccountStateMeta,
  resolveAccountEngineName,
  resolveAuthCancelFallbackOutcome,
  resolveAuthStatusRefreshOutcome,
  resolvePendingResumeOutcome,
} from "./account-auth-dialog.js";
import { formatVortexError } from "./errors.js";
import { i18n } from "../i18n.js";
import { resolveDesktopLoginCardMeta } from "./identity-workbench/HarnessBaseDetail.js";
import type { IdentityToolSummary } from "./identity-workbench/model.js";
import {
  HIKOO_MANAGED_SOURCE_KEY,
  collectToolSourceFacets,
  collectToolTagFacets,
  collectToolTags,
  filterAndGroupTools,
  identityToolKey,
  resolveDefaultToolCategory,
  resolveToolSource,
  summarizeToolCounts,
} from "./identity-workbench/tool-picker-model.js";

const ALL_38_HIKOO_TARGETS = [
  // 29 CLI adapters (16 original + 13 added in 0.3.16)
  "claude-code-cli",
  "codex-cli",
  "opencode-cli",
  "kimi-cli",
  "zcode-cli",
  "dsh-cli",
  "qwen-code-cli",
  "trae-cli",
  "trae-cn-cli",
  "grok-cli",
  "minimax-code-cli",
  "antigravity-cli",
  "codebuddy-cli",
  "codebuddy-cn-cli",
  "qoder-cli",
  "qoder-cn-cli",
  "gemini-cli",
  "copilot-cli",
  "cursor-cli",
  "kiro-cli",
  "amp-cli",
  "droid-cli",
  "auggie-cli",
  "goose-cli",
  "aider-cli",
  "cline-cli",
  "vibe-cli",
  "openhands-cli",
  "pi-cli",
  // 9 Desktop adapters (5 original + 4 added in 0.3.16)
  "antigravity-desktop",
  "workbuddy-desktop",
  "workbuddy-ai-desktop",
  "traework-desktop",
  "traework-cn-desktop",
  "cursor-desktop",
  "windsurf-desktop",
  "kiro-desktop",
  "zed-desktop",
] as const;

describe("§1.3 All-38 engine names & desktop login card status meta", () => {
  it("maps every one of the 38 Hikoo targetIds to a friendly display name without leaking raw targetIds", () => {
    assert.equal(ALL_38_HIKOO_TARGETS.length, 38);
    for (const targetId of ALL_38_HIKOO_TARGETS) {
      assert.ok(ACCOUNT_ENGINE_NAMES[targetId], `missing ACCOUNT_ENGINE_NAMES entry for ${targetId}`);
      const resolved = resolveAccountEngineName(targetId);
      assert.notEqual(resolved, targetId, `${targetId} should not fall back to raw targetId`);
      // Passing raw targetId as fallbackName must still resolve to friendly display name.
      assert.equal(resolveAccountEngineName(targetId, targetId), resolved);
      // Explicit adapter displayName takes precedence.
      assert.equal(resolveAccountEngineName(targetId, "Custom Display"), "Custom Display");
    }
  });

  it("formats account status refresh messages with friendly engine names for newly added CLI & desktop adapters", () => {
    const qoderRes = formatAccountStatusRefresh({
      targetId: "qoder-cn-cli",
      state: "unknown",
      supported: true,
      reason: "HARNESS_UNAVAILABLE",
    });
    assert.equal(qoderRes.isError, true);
    assert.match(qoderRes.text, /Qoder CN/);
    assert.doesNotMatch(qoderRes.text, /qoder-cn-cli/);

    const wbRes = formatAccountStatusRefresh({
      targetId: "workbuddy-ai-desktop",
      state: "unsupported",
      supported: false,
      reason: "IDENTITY_LOGIN_UNSUPPORTED",
    });
    assert.equal(wbRes.isError, true);
    assert.match(wbRes.text, /WorkBuddy AI/);
    assert.doesNotMatch(wbRes.text, /workbuddy-ai-desktop/);

    const piRes = formatAccountStatusRefresh({
      targetId: "pi-cli",
      state: "unknown",
      supported: true,
      reason: "HARNESS_UNAVAILABLE",
    });
    assert.equal(piRes.isError, true);
    assert.match(piRes.text, /Pi Coding Agent/);
    assert.doesNotMatch(piRes.text, /pi-cli/);

    const zedRes = formatAccountStatusRefresh({
      targetId: "zed-desktop",
      state: "unsupported",
      supported: false,
      reason: "IDENTITY_LOGIN_UNSUPPORTED",
    });
    assert.equal(zedRes.isError, true);
    assert.match(zedRes.text, /Zed/);
    assert.doesNotMatch(zedRes.text, /zed-desktop/);
  });

  it("resolves accurate desktop login card status metadata for all 4 local states", () => {
    assert.equal(resolveDesktopLoginCardMeta({ available: false, granted: false }).tone, "error");
    assert.equal(resolveDesktopLoginCardMeta({ available: true, granted: false, approvalState: "pending" }).tone, "waiting");
    assert.equal(resolveDesktopLoginCardMeta({ available: true, granted: true, approvalState: "changed" }).tone, "waiting");
    assert.equal(resolveDesktopLoginCardMeta({ available: true, granted: true, approvalState: "granted" }).tone, "ok");
  });
});

describe("§1.4 Hierarchical mounted tool picker model", () => {
  const sampleTools: IdentityToolSummary[] = [
    {
      kind: "combination",
      id: "combo-fe",
      name: "前端全栈组合",
      description: "React + Playwright + Review",
      tags: ["frontend", "qa"],
      userTags: ["主力", "Frontend"],
      itemCount: 4,
    },
    {
      kind: "combination",
      id: "combo-ops",
      name: "发布运维组合",
      tags: ["devops"],
      itemCount: 1,
    },
    {
      kind: "skill",
      id: "skill-hikoo-review",
      name: "Code Review Pro",
      tags: ["review", "qa"],
      userTags: ["主力"],
    },
    {
      kind: "skill",
      id: "skill-claude-ui",
      name: "UI Polish Kit",
      tags: ["frontend", "design"],
      harnessSource: {
        harnessId: "claude-native",
        targetId: "claude-code-cli",
        displayName: "Claude Code",
        sourcePath: "/Users/me/.claude/skills/ui-polish",
      },
    },
    {
      kind: "skill",
      id: "skill-codex-git",
      name: "Git Bisect Helper",
      tags: ["git"],
      harnessSource: {
        harnessId: "codex-native",
        targetId: "codex-cli",
        displayName: "",
        sourcePath: "/Users/me/.codex/skills/git-bisect",
      },
    },
    {
      kind: "mcp",
      id: "mcp-hikoo-gh",
      name: "GitHub MCP",
      tags: ["git", "review"],
    },
    {
      kind: "mcp",
      id: "mcp-kimi-db",
      name: "Postgres Readonly",
      tags: ["db"],
      userTags: ["主力"],
      harnessSource: {
        harnessId: "kimi-native",
        targetId: "kimi-cli",
        displayName: "Kimi",
        sourcePath: "/Users/me/.kimi/mcp.json",
      },
    },
  ];

  it("prioritizes combinations by default and falls back cleanly when no combinations exist", () => {
    assert.equal(resolveDefaultToolCategory(sampleTools), "combination");
    assert.equal(
      resolveDefaultToolCategory(sampleTools.filter((t) => t.kind !== "combination")),
      "skill",
    );
    assert.equal(
      resolveDefaultToolCategory(sampleTools.filter((t) => t.kind === "mcp")),
      "mcp",
    );
    assert.deepEqual(summarizeToolCounts(sampleTools), {
      combination: 2,
      skill: 3,
      mcp: 2,
      all: 7,
    });
  });

  it("deduplicates userTags + tags case-insensitively and computes sorted tag facets", () => {
    assert.deepEqual(collectToolTags(sampleTools[0]!), ["主力", "Frontend", "qa"]);
    const facets = collectToolTagFacets(sampleTools);
    assert.equal(facets[0]?.tag, "主力");
    assert.equal(facets[0]?.count, 3);
    assert.ok(facets.some((f) => f.tag === "qa" && f.count === 2));
    assert.ok(facets.some((f) => f.tag.toLowerCase() === "frontend" && f.count === 2));
  });

  it("resolves source Harness badges with friendly fallback when displayName is empty", () => {
    const codexSkill = sampleTools.find((t) => t.id === "skill-codex-git")!;
    const resolved = resolveToolSource(codexSkill, "Hikoo 托管");
    assert.equal(resolved.isNative, true);
    assert.equal(resolved.label, "Codex");
    assert.equal(resolved.key, "native:codex-cli");

    const hikooSkill = sampleTools.find((t) => t.id === "skill-hikoo-review")!;
    assert.deepEqual(resolveToolSource(hikooSkill, "Hikoo 托管"), {
      key: HIKOO_MANAGED_SOURCE_KEY,
      label: "Hikoo 托管",
      isNative: false,
    });
  });

  it("groups Skills and MCPs by source Harness with Hikoo Managed first and combinations prioritized in All view", () => {
    const selected = new Set([identityToolKey(sampleTools[0]!), identityToolKey(sampleTools[3]!)]);

    const allResult = filterAndGroupTools({
      tools: sampleTools,
      category: "all",
      query: "",
      selectedTags: [],
      selectedSources: [],
      selectedToolKeys: selected,
      hikooLabel: "Hikoo 托管",
    });

    assert.deepEqual(
      allResult.sections.map((s) => s.kind),
      ["combination", "skill", "mcp"],
    );
    assert.equal(allResult.sections[0]?.selectedCount, 1);
    const skillSection = allResult.sections[1]!;
    assert.deepEqual(
      skillSection.sourceGroups.map((g) => g.sourceLabel),
      ["Hikoo 托管", "Claude Code", "Codex"],
    );
    assert.equal(skillSection.sourceGroups[1]?.selectedCount, 1);

    const skillSourceFacets = collectToolSourceFacets(sampleTools, "skill", "Hikoo 托管");
    assert.equal(skillSourceFacets[0]?.key, HIKOO_MANAGED_SOURCE_KEY);
    assert.equal(skillSourceFacets.length, 3);
  });

  it("combines query, tag, source, and category filters accurately and reports cross-category matches", () => {
    // Searching for "Kimi" while on the "combination" tab should yield 0 in current tab, 1 across all categories.
    const crossCat = filterAndGroupTools({
      tools: sampleTools,
      category: "combination",
      query: "kimi",
      selectedTags: [],
      selectedSources: [],
      selectedToolKeys: new Set(),
      hikooLabel: "Hikoo 托管",
    });
    assert.equal(crossCat.totalMatched, 0);
    assert.equal(crossCat.totalMatchedAllCategories, 1);

    // Tag + source + query intersection in Skill view.
    const narrowed = filterAndGroupTools({
      tools: sampleTools,
      category: "skill",
      query: "ui",
      selectedTags: ["frontend"],
      selectedSources: ["native:claude-code-cli"],
      selectedToolKeys: new Set(),
      hikooLabel: "Hikoo 托管",
    });
    assert.equal(narrowed.totalMatched, 1);
    assert.equal(narrowed.sections[0]?.sourceGroups[0]?.items[0]?.id, "skill-claude-ui");
  });

  it("handles worst-case break-ui catalog (140 tools, 28 tags, long unbroken strings, missing fields)", () => {
    const engines = [
      { targetId: "claude-code-cli", displayName: "Claude Code" },
      { targetId: "codex-cli", displayName: "Codex" },
      { targetId: "kimi-cli", displayName: "Kimi" },
      { targetId: "qoder-cli", displayName: "Qoder" },
      { targetId: "trae-cn-cli", displayName: "Trae CN" },
      { targetId: "codebuddy-cli", displayName: "CodeBuddy" },
      { targetId: "grok-cli", displayName: "Grok CLI" },
      { targetId: "opencode-cli", displayName: "OpenCode" },
    ];
    const stressTools: IdentityToolSummary[] = [];
    for (let i = 0; i < 12; i += 1) {
      stressTools.push({
        kind: "combination",
        id: `combo-${i}`,
        name: i === 0 ? "SuperLongUnbreakableCombinationNameWithoutSpaces_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ" : `Combo ${i}`,
        tags: [`tag-${i % 28}`, `tag-${(i + 7) % 28}`],
        itemCount: i + 1,
      });
    }
    for (let i = 0; i < 80; i += 1) {
      const eng = i % 5 === 0 ? undefined : engines[i % engines.length];
      stressTools.push({
        kind: "skill",
        id: `skill-${i}`,
        name: i === 0 ? "UnbreakableSkillName_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_LongTitle" : `Skill ${i}`,
        tags: [`tag-${i % 28}`],
        userTags: i % 3 === 0 ? [`VeryLongUnbreakableCustomUserTag_${i % 10}_ABCDEFGHIJKLMN`] : undefined,
        ...(eng
          ? {
              harnessSource: {
                harnessId: `h-${eng.targetId}`,
                targetId: eng.targetId,
                displayName: eng.displayName,
                sourcePath: `/tmp/${eng.targetId}/skill-${i}`,
              },
            }
          : {}),
      });
    }
    for (let i = 0; i < 48; i += 1) {
      const eng = i % 4 === 0 ? undefined : engines[i % engines.length];
      stressTools.push({
        kind: "mcp",
        id: `mcp-${i}`,
        name: `MCP Server ${i}`,
        ...(eng
          ? {
              harnessSource: {
                harnessId: `h-${eng.targetId}`,
                targetId: eng.targetId,
                displayName: eng.displayName,
                sourcePath: `/tmp/${eng.targetId}/mcp.json`,
              },
            }
          : {}),
      });
    }

    const facets = collectToolTagFacets(stressTools);
    assert.ok(facets.length >= 28);

    const skillGroups = filterAndGroupTools({
      tools: stressTools,
      category: "skill",
      query: "",
      selectedTags: [],
      selectedSources: [],
      selectedToolKeys: new Set(["skill:skill-0", "skill:skill-1"]),
      hikooLabel: "Hikoo 托管",
    });
    assert.equal(skillGroups.totalMatched, 80);
    assert.equal(skillGroups.sections[0]?.sourceGroups[0]?.sourceKey, HIKOO_MANAGED_SOURCE_KEY);
    assert.equal(skillGroups.sections[0]?.sourceGroups.length, 9); // Hikoo + 8 engines
    assert.equal(skillGroups.sections[0]?.selectedCount, 2);
  });
});

describe("W10-35 & W10-33 pure auth state and MCP error formatting", () => {
  it("W10-35: separates preserved logged-in cache from pending re-login across refresh, cancel, resume, and feedback", () => {
    const pending = { flowId: "flow-re-1", kind: "browser" as const, startedAt: "2026-12-27T12:00:00Z" };
    const pendingRefresh = resolveAuthStatusRefreshOutcome(
      { state: "logged-in", pendingFlow: pending },
      { startedFromLoggedIn: true, flowKind: "browser" },
    );
    assert.equal(pendingRefresh.kind, "still-pending");
    assert.equal(
      resolveAuthStatusRefreshOutcome(
        { state: "logged-in" },
        { startedFromLoggedIn: true, flowKind: "browser" },
      ).kind,
      "logged-in",
    );
    assert.equal(
      resolveAuthCancelFallbackOutcome({ state: "logged-in" }, { startedFromLoggedIn: true }).kind,
      "cancelled",
    );
    assert.equal(
      resolveAuthCancelFallbackOutcome({ state: "logged-in" }, { startedFromLoggedIn: false }).kind,
      "logged-in",
    );
    assert.equal(
      resolvePendingResumeOutcome({ state: "logged-in" }, { startedFromLoggedIn: true }).kind,
      "ready",
    );
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(harnessAccountStateMeta("logged-in", true).label, "重新登录中");
      assert.match(formatAccountStatusRefresh({ targetId: "dsh-cli", state: "logged-in", supported: true, pendingFlow: pending }, "主力").text, /重新登录/);
      i18n.set("en");
      assert.equal(harnessAccountStateMeta("logged-in", true).label, "Re-signing in");
      assert.match(formatAccountStatusRefresh({ targetId: "dsh-cli", state: "logged-in", supported: true, pendingFlow: pending }, "Main").text, /re-login/i);
    } finally {
      i18n.set(prev);
    }
  });

  it("W10-33: formats ADAPTER_MCP_UNSUPPORTED and TUI_MCP_UNSUPPORTED with friendly engine names in zh-CN and en", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const rpcZh = formatVortexError({ code: "NOT_SUPPORTED", details: { code: "ADAPTER_MCP_UNSUPPORTED", targetId: "pi-cli" } });
      assert.match(rpcZh, /Pi.*MCP.*HN-1010/);
      assert.doesNotMatch(rpcZh, /pi-cli/);
      const tuiZh = formatVortexError({ code: "NOT_SUPPORTED", details: { code: "TUI_MCP_UNSUPPORTED", targetId: "pi-cli" } });
      assert.match(tuiZh, /Pi.*终端.*MCP/);
      i18n.set("en");
      const rpcEn = formatVortexError({ code: "NOT_SUPPORTED", details: { code: "ADAPTER_MCP_UNSUPPORTED", targetId: "pi-cli" } });
      assert.match(rpcEn, /Pi.*MCP.*HN-1010/i);
      const tuiEn = formatVortexError({ code: "NOT_SUPPORTED", details: { code: "TUI_MCP_UNSUPPORTED", targetId: "pi-cli" } });
      assert.match(tuiEn, /Pi.*terminal.*MCP/i);
    } finally {
      i18n.set(prev);
    }
  });
});
