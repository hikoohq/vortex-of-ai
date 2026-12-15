import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import type { HarnessCapabilities } from "@hikoo-core/ai-law-contracts";
import { createI18n } from "../i18n.js";
import type { HarnessAdapterSummary, HarnessEntry } from "./harness-manager.js";
import {
  buildHarnessCapabilityMatrix,
  filterHarnessMatrixRows,
  summarizeHarnessMatrix,
} from "./identity-workbench/harness-capability-matrix-model.js";

function makeCaps(overrides: Partial<HarnessCapabilities> = {}): HarnessCapabilities {
  return {
    detect: true,
    launch: true,
    resume: true,
    interrupt: true,
    history: true,
    mcp: true,
    skills: false,
    modelOverride: true,
    isolatedProfile: true,
    supportedModelProtocols: [],
    ...overrides,
  };
}

function makeAdapter(
  targetId: string,
  displayName: string,
  kind: "cli" | "desktop",
  caps: Partial<HarnessCapabilities>,
  extra: Pick<HarnessAdapterSummary, "supportsUsage" | "supportsOfflineQuota"> = {},
): HarnessAdapterSummary {
  return {
    targetId,
    displayName,
    kind,
    capabilities: makeCaps(caps),
    ...extra,
  };
}

function makeHarness(id: string, targetId: string, available = true): HarnessEntry {
  return {
    id,
    name: id,
    targetId,
    entryPath: `/usr/local/bin/${targetId}`,
    available,
    granted: true,
    resolvedEntry: `/usr/local/bin/${targetId}`,
    usedBy: [],
  };
}

/** Realistic 21-adapter dataset aligned with the 0.3.19-A public-release matrix. */
const ALL_21_ADAPTERS: readonly HarnessAdapterSummary[] = [
  makeAdapter("codex-cli", "Codex (Desktop / CLI)", "cli", {
    releaseTier: "ga",
    quotaMode: "offline",
    openTui: true,
    tuiResume: true,
    openDesktop: true,
    identityLogin: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-responses"],
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
  }, { supportsUsage: true, supportsOfflineQuota: true }),
  makeAdapter("claude-code-cli", "Claude (Desktop / CLI)", "cli", {
    releaseTier: "ga",
    quotaMode: "offline",
    openTui: true,
    tuiResume: true,
    openDesktop: true,
    identityLogin: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["anthropic-messages"],
    reasoningEfforts: ["low", "medium", "high", "max"],
  }, { supportsUsage: true, supportsOfflineQuota: true }),
  makeAdapter("opencode-cli", "OpenCode CLI", "cli", {
    releaseTier: "ga",
    openTui: true,
    tuiResume: true,
    identityLogin: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("kimi-cli", "Kimi (Desktop / CLI)", "cli", {
    releaseTier: "ga",
    openDesktop: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("zcode-cli", "ZCode (Desktop / CLI)", "cli", {
    releaseTier: "ga",
    openDesktop: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("dsh-cli", "DeepSeek Harness (dsh)", "cli", {
    releaseTier: "ga",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("qwen-code-cli", "Qwen Code", "cli", {
    releaseTier: "ga",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("trae-cn-cli", "Trae CN", "cli", {
    releaseTier: "ga",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("grok-cli", "Grok Build (CLI)", "cli", {
    releaseTier: "ga",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("minimax-code-cli", "MiniMax Code", "cli", {
    releaseTier: "ga",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  }, { supportsUsage: true }),
  makeAdapter("antigravity-cli", "Antigravity CLI", "cli", {
    releaseTier: "beta",
    quotaMode: "manual-online",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: [],
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
  }, { supportsOfflineQuota: true }),
  makeAdapter("codebuddy-cli", "CodeBuddy Code", "cli", {
    releaseTier: "beta",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses"],
    externalKeyConfig: "codebuddy-models-json",
  }, { supportsUsage: true }),
  makeAdapter("codebuddy-cn-cli", "CodeBuddy Code CN", "cli", {
    releaseTier: "beta",
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses"],
    externalKeyConfig: "codebuddy-models-json",
  }, { supportsUsage: true }),
  makeAdapter("qoder-cli", "Qoder CLI", "cli", {
    releaseTier: "beta",
    skills: true,
    skillInjection: "native-directory",
    externalKeyConfig: "qoder-pty-wizard",
  }),
  makeAdapter("qoder-cn-cli", "Qoder CLI CN", "cli", {
    releaseTier: "beta",
    skills: true,
    skillInjection: "native-directory",
    externalKeyConfig: "qoder-pty-wizard",
  }),
  makeAdapter("trae-cli", "Trae CLI", "cli", {
    detect: false,
    launch: false,
    skills: false,
    supportedModelProtocols: [],
  }),
  makeAdapter("antigravity-desktop", "Antigravity Desktop", "desktop", {
    mcp: false,
    skills: true,
    skillInjection: "prompt",
    isolatedProfile: false,
    openDesktop: true,
  }),
  makeAdapter("workbuddy-desktop", "WorkBuddy", "desktop", {
    releaseTier: "beta",
    dispatchOnly: true,
    modelOverride: true,
    isolatedProfile: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses"],
    externalKeyConfig: "workbuddy-models-json",
    openDesktop: true,
  }, { supportsUsage: true }),
  makeAdapter("workbuddy-ai-desktop", "WorkBuddy AI", "desktop", {
    releaseTier: "beta",
    dispatchOnly: true,
    modelOverride: true,
    isolatedProfile: true,
    skills: true,
    skillInjection: "native-directory",
    supportedModelProtocols: ["openai-chat", "openai-responses"],
    externalKeyConfig: "workbuddy-models-json",
    openDesktop: true,
  }, { supportsUsage: true }),
  makeAdapter("traework-desktop", "TRAE", "desktop", {
    releaseTier: "beta",
    dispatchOnly: true,
    modelOverride: false,
    isolatedProfile: true,
    skills: true,
    skillInjection: "native-directory",
    externalKeyConfig: "trae-desktop-wizard",
    openDesktop: true,
  }),
  makeAdapter("traework-cn-desktop", "TRAE CN", "desktop", {
    releaseTier: "beta",
    dispatchOnly: true,
    modelOverride: false,
    isolatedProfile: true,
    skills: true,
    skillInjection: "native-directory",
    externalKeyConfig: "trae-desktop-wizard",
    openDesktop: true,
  }),
];

describe("HarnessCapabilityMatrix live 21-adapter projection", () => {
  it("projects all 21 adapters with honest release tiers, quota modes, and isolation distinctions", () => {
    const harnesses = [
      makeHarness("codex", "codex-cli"),
      makeHarness("claude", "claude-code-cli"),
      makeHarness("wb", "workbuddy-desktop"),
    ];
    const rows = buildHarnessCapabilityMatrix(ALL_21_ADAPTERS, harnesses);
    const byId = new Map(rows.map((r) => [r.targetId, r]));

    assert.equal(rows.length, 21);

    const summary = summarizeHarnessMatrix(rows);
    assert.deepEqual(summary, {
      total: 21,
      installed: 3,
      ga: 11, // 10 GA CLIs + Antigravity Desktop
      managed: 18, // 15 verified CLIs + Antigravity Desktop + 2 WorkBuddy hybrid headless
      gateway: 14, // 10 direct CLI + 2 CodeBuddy direct/models.json + 2 WorkBuddy direct/models.json
    });

    // T1 full-managed GA CLI with TUI workbench + account pool + usage + offline quota
    const codex = byId.get("codex-cli")!;
    assert.equal(codex.releaseTier, "ga");
    assert.equal(codex.accessMode, "cli");
    assert.deepEqual(codex.accessTags, ["可唤起桌面"]);
    assert.equal(codex.supportsFullManaged, true);
    assert.equal(codex.scenario.label, "全托管 · 秘书 · 接力 · 工作台");
    assert.equal(codex.isolation.label, "多账号池");
    assert.equal(codex.isolation.detail, "独立配置隔离");
    assert.equal(codex.gatewayMode, "direct");
    assert.equal(codex.gateway.detail, "Responses");
    assert.equal(codex.skill.tone, "ok");
    assert.equal(codex.skill.label, "原生目录");
    assert.equal(codex.usageQuota.tone, "ok");
    assert.equal(codex.usageQuota.label, "用量 + 离线额度");

    // Non-TUI GA CLI does NOT falsely claim CLI Workbench; any non-legacy CLI declaring openTui: true DOES.
    const dsh = byId.get("dsh-cli")!;
    assert.equal(dsh.scenario.label, "全托管 · 秘书 · 接力");
    assert.equal(dsh.isolation.label, "独立配置目录");

    const customTuiRows = buildHarnessCapabilityMatrix([
      makeAdapter("gemini-cli", "Gemini CLI", "cli", { releaseTier: "ga", openTui: true, tuiResume: false }),
      makeAdapter("claude-code-cli", "Claude No-TUI Fixture", "cli", { releaseTier: "ga", openTui: false }),
    ], []);
    assert.equal(customTuiRows.find((r) => r.targetId === "gemini-cli")?.scenario.label, "全托管 · 秘书 · 接力 · 工作台");
    assert.equal(customTuiRows.find((r) => r.targetId === "claude-code-cli")?.scenario.label, "全托管 · 秘书 · 接力");

    // OpenCode: usage only (no offline quota)
    const opencode = byId.get("opencode-cli")!;
    assert.equal(opencode.usageQuota.label, "历史用量");
    assert.equal(opencode.gateway.detail, "Chat · Responses · Messages");

    // Antigravity CLI: Beta + honest manual-online quota (never claims offline quota)
    const agCli = byId.get("antigravity-cli")!;
    assert.equal(agCli.releaseTier, "beta");
    assert.equal(agCli.scenario.tone, "info");
    assert.equal(agCli.scenario.detail, "公测 · 需厂商登录");
    assert.equal(agCli.usageQuota.label, "手动查额度");
    assert.equal(agCli.usageQuota.detail, "在线查询 · 需登录");
    assert.equal(agCli.usageQuota.tone, "waiting");

    // Antigravity Desktop: local API, managed, prompt skills, no gateway
    const agDesktop = byId.get("antigravity-desktop")!;
    assert.equal(agDesktop.accessMode, "desktop-local");
    assert.equal(agDesktop.supportsFullManaged, true);
    assert.equal(agDesktop.gatewayMode, "unsupported");
    assert.equal(agDesktop.skill.tone, "info");
    assert.equal(agDesktop.skill.label, "提示词挂载");

    // WorkBuddy: Beta Desktop AX + bundled headless CLI direct gateway + models.json + native skills + usage
    const wb = byId.get("workbuddy-desktop")!;
    assert.equal(wb.releaseTier, "beta");
    assert.equal(wb.accessMode, "desktop-local");
    assert.equal(wb.accessLabel, "桌面 AX · 无头 CLI");
    assert.equal(wb.supportsFullManaged, true);
    assert.equal(wb.gatewayMode, "direct");
    assert.equal(wb.gateway.tone, "ok");
    assert.equal(wb.gateway.detail, "Chat · Responses · models.json");
    assert.equal(wb.skill.label, "原生目录");
    assert.equal(wb.isolation.label, "独立配置目录");
    assert.equal(wb.usageQuota.label, "历史用量");

    // TRAE desktop: Beta AX dispatch + isolated profile + native skills + wizard
    const tw = byId.get("traework-desktop")!;
    assert.equal(tw.releaseTier, "beta");
    assert.equal(tw.accessMode, "desktop-local");
    assert.equal(tw.accessLabel, "桌面 AX 派发");
    assert.equal(tw.gatewayMode, "desktop-wizard");
    assert.equal(tw.supportsGateway, false);
    assert.equal(tw.skill.label, "原生目录");
    assert.equal(tw.isolation.label, "独立配置目录");

    // CodeBuddy: Beta + direct headless gateway + models.json + native skills + local usage
    const cb = byId.get("codebuddy-cli")!;
    assert.equal(cb.releaseTier, "beta");
    assert.equal(cb.gatewayMode, "direct");
    assert.equal(cb.gateway.detail, "Chat · Responses · models.json");
    assert.equal(cb.supportsGateway, true);
    assert.equal(cb.skill.label, "原生目录");
    assert.equal(cb.usageQuota.label, "历史用量");

    // Unverified adapter (trae-cli): entire row downgraded, never lights up green badges
    const unverified = byId.get("trae-cli")!;
    assert.equal(unverified.unverified, true);
    assert.equal(unverified.releaseTier, "unverified");
    assert.equal(unverified.accessMode, "unverified");
    assert.equal(unverified.supportsFullManaged, false);
    assert.equal(unverified.supportsGateway, false);
    assert.equal(unverified.mcp.label, "—");
    assert.equal(unverified.mcp.tone, "idle");
    assert.equal(unverified.model.label, "—");
    assert.equal(unverified.isolation.label, "—");
    assert.equal(unverified.skill.label, "—");
    assert.equal(rows[rows.length - 1]?.targetId, "trae-cli", "unverified adapter sorts last");
  });

  it("downgrades unverified experimental PTY and desktop wizards to honest manual-in-app status", () => {
    const l3Adapters = [
      makeAdapter("qoder-cli", "Qoder", "cli", {
        releaseTier: "beta",
        externalKeyConfig: "qoder-pty-wizard",
      }),
      makeAdapter("traework-desktop", "TRAE", "desktop", {
        releaseTier: "launcher-only",
        dispatchOnly: true,
        externalKeyConfig: "trae-desktop-wizard",
        openDesktop: true,
      }),
    ];
    const rows = buildHarnessCapabilityMatrix(l3Adapters, []);
    const byId = new Map(rows.map((r) => [r.targetId, r]));
    assert.equal(byId.get("qoder-cli")?.gatewayMode, "pty-wizard");
    assert.equal(byId.get("qoder-cli")?.supportsGateway, false);
    assert.equal(byId.get("qoder-cli")?.gateway.label, "账号内手动配");
    assert.equal(byId.get("qoder-cli")?.gateway.detail, "实验 PTY 向导待实测");
    assert.equal(byId.get("traework-desktop")?.gatewayMode, "desktop-wizard");
    assert.equal(byId.get("traework-desktop")?.supportsGateway, false);
    assert.equal(byId.get("traework-desktop")?.gateway.label, "账号内手动配");
    assert.equal(byId.get("traework-desktop")?.gateway.detail, "实验 AX 向导待实测");
  });

  it("filters cleanly across presets, search queries, and worst-case data (break-ui)", () => {
    const worstCase: HarnessAdapterSummary[] = [
      ...ALL_21_ADAPTERS,
      {
        targetId: "ultra-long-experimental-harness-identifier-2026-preview-build",
        displayName: "Experimental Multi-Protocol Enterprise Harness (Long Title Stress Case)",
        kind: "cli",
        // Missing capabilities intentionally tested
      },
    ];
    const rows = buildHarnessCapabilityMatrix(worstCase, [makeHarness("c1", "codex-cli"), makeHarness("c2", "codex-cli")]);
    assert.equal(rows.find((r) => r.targetId === "codex-cli")?.installedCount, 2);

    const missingCaps = rows.find((r) => r.targetId.startsWith("ultra-long"))!;
    assert.equal(missingCaps.unverified, false);
    assert.equal(missingCaps.supportsFullManaged, false);
    assert.equal(missingCaps.gatewayMode, "unsupported");

    assert.equal(filterHarnessMatrixRows(rows, "installed", "").length, 1);
    assert.equal(filterHarnessMatrixRows(rows, "ga", "").length, 12);
    assert.equal(filterHarnessMatrixRows(rows, "managed", "").length, 18);
    assert.equal(filterHarnessMatrixRows(rows, "gateway", "").length, 14);
    assert.equal(filterHarnessMatrixRows(rows, "all", "responses").length, 12);
    assert.equal(filterHarnessMatrixRows(rows, "all", "beta").length, 9);
    assert.equal(filterHarnessMatrixRows(rows, "all", "nonexistent-engine-xyz").length, 0);
  });

  it("provides full EN translations for matrix labels", () => {
    const en = createI18n({ initialLocale: "en", observeDom: false });
    for (const key of [
      "shared.matrix.title",
      "shared.matrix.filterGa",
      "shared.matrix.tierGa",
      "shared.matrix.tierBeta",
      "shared.matrix.tierLauncherOnly",
      "shared.matrix.scenarioBetaHint",
      "shared.matrix.scenarioBetaByokHint",
      "shared.matrix.scenarioCliManaged",
      "shared.matrix.scenarioDesktopHybrid",
      "shared.matrix.scenarioDesktopDispatch",
      "shared.matrix.scenarioDesktopDispatchSharedHint",
      "shared.matrix.colEngine",
      "shared.matrix.colGateway",
      "shared.matrix.colIsolation",
      "shared.matrix.accessDesktopHybrid",
      "shared.matrix.accessDesktopAx",
      "shared.matrix.accessDesktopLaunch",
      "shared.matrix.gatewayDirect",
      "shared.matrix.gatewayOneClick",
      "shared.matrix.isoAccountPool",
      "shared.matrix.isoProfileOnly",
      "shared.matrix.skillNative",
      "shared.matrix.skillPrompt",
      "shared.matrix.usageAndQuota",
      "shared.matrix.onlineQuotaOnly",
      "shared.matrix.onlineQuotaHint",
      "shared.matrix.betaNoticeTitle",
      "shared.matrix.desktopBetaNoticeTitle",
      "shared.identity.openGateKeygenManualHint",
      "shared.matrix.openDetailTitle",
      "shared.matrix.scanTargetTitle",
    ]) {
      const val = en.translate(key);
      assert.ok(val !== key && !/[\u4e00-\u9fff]/.test(val), `Expected EN translation for ${key}, got ${val}`);
    }
    en.destroy();
  });

  it("projects the full 38-adapter catalog (21 original + 17 added in 0.3.16) with honest capabilities", () => {
    const ADDED_17_ADAPTERS: readonly HarnessAdapterSummary[] = [
      makeAdapter("gemini-cli", "Gemini CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: [],
      }, { supportsUsage: true }),
      makeAdapter("copilot-cli", "GitHub Copilot CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      }),
      makeAdapter("cursor-cli", "Cursor Agent CLI", "cli", {
        releaseTier: "ga",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: [],
      }),
      makeAdapter("kiro-cli", "Kiro CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: [],
      }),
      makeAdapter("amp-cli", "Amp CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: [],
      }),
      makeAdapter("droid-cli", "Factory Droid CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      }),
      makeAdapter("auggie-cli", "Auggie CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: [],
      }),
      makeAdapter("goose-cli", "Goose CLI", "cli", {
        releaseTier: "beta",
        identityLogin: false,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      }),
      makeAdapter("aider-cli", "Aider", "cli", {
        releaseTier: "beta",
        identityLogin: false,
        mcp: false,
        skills: true,
        skillInjection: "prompt",
        supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      }),
      makeAdapter("cline-cli", "Cline CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      }),
      makeAdapter("vibe-cli", "Mistral Vibe CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      }),
      makeAdapter("openhands-cli", "OpenHands CLI", "cli", {
        releaseTier: "beta",
        identityLogin: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      }),
      makeAdapter("pi-cli", "Pi Coding Agent", "cli", {
        releaseTier: "ga",
        identityLogin: true,
        steer: true,
        skills: true,
        skillInjection: "native-directory",
        supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      }, { supportsUsage: true }),
      makeAdapter("cursor-desktop", "Cursor", "desktop", {
        releaseTier: "beta",
        dispatchOnly: true,
        modelOverride: false,
        isolatedProfile: true,
        mcp: true,
        skills: true,
        skillInjection: "native-directory",
        openDesktop: true,
      }),
      makeAdapter("windsurf-desktop", "Windsurf", "desktop", {
        releaseTier: "beta",
        dispatchOnly: true,
        modelOverride: false,
        isolatedProfile: true,
        mcp: true,
        skills: true,
        skillInjection: "native-directory",
        openDesktop: true,
      }),
      makeAdapter("kiro-desktop", "Kiro", "desktop", {
        releaseTier: "beta",
        dispatchOnly: true,
        modelOverride: false,
        isolatedProfile: true,
        mcp: true,
        skills: true,
        skillInjection: "native-directory",
        openDesktop: true,
      }),
      makeAdapter("zed-desktop", "Zed", "desktop", {
        releaseTier: "beta",
        dispatchOnly: true,
        modelOverride: false,
        isolatedProfile: false,
        mcp: true,
        skills: false,
        openDesktop: true,
      }),
    ];

    const all38 = [...ALL_21_ADAPTERS, ...ADDED_17_ADAPTERS];
    const rows = buildHarnessCapabilityMatrix(all38, [makeHarness("pi", "pi-cli"), makeHarness("cur", "cursor-cli")]);
    const byId = new Map(rows.map((r) => [r.targetId, r]));

    assert.equal(rows.length, 38);
    const summary = summarizeHarnessMatrix(rows);
    assert.deepEqual(summary, {
      total: 38,
      installed: 2,
      ga: 13, // 11 existing GA + cursor-cli + pi-cli
      managed: 31, // 18 existing + 13 new CLIs
      gateway: 22, // 14 existing + 8 direct-gateway CLIs (copilot, droid, goose, aider, cline, vibe, openhands, pi)
    });

    const pi = byId.get("pi-cli")!;
    assert.equal(pi.releaseTier, "ga");
    assert.equal(pi.gatewayMode, "direct");
    assert.equal(pi.gateway.detail, "Chat · Responses · Messages");
    assert.equal(pi.isolation.label, "多账号池");
    assert.equal(pi.usageQuota.label, "历史用量");

    const aider = byId.get("aider-cli")!;
    assert.equal(aider.releaseTier, "beta");
    assert.equal(aider.scenario.detail, "公测 · 支持直连网关 / API Key");
    assert.equal(aider.mcp.label, "暂不支持");
    assert.equal(aider.skill.label, "提示词挂载");
    assert.equal(aider.gateway.detail, "Chat · Messages");

    const zed = byId.get("zed-desktop")!;
    assert.equal(zed.releaseTier, "beta");
    assert.equal(zed.accessLabel, "桌面 AX 派发");
    assert.equal(zed.scenario.detail, "公测 · 无障碍派发（共享配置）");
    assert.equal(zed.isolation.label, "暂不支持");
    assert.equal(zed.skill.label, "暂不支持");
    assert.equal(zed.mcp.label, "支持");
  });

  it("honestly reflects contextWindowOverride in model capability cell and searchText", () => {
    const adapters = [
      makeAdapter("codex-cli", "Codex", "cli", {
        modelOverride: true,
        contextWindowOverride: true,
        reasoningEfforts: ["low", "high"],
      }),
      makeAdapter("opencode-cli", "OpenCode", "cli", {
        modelOverride: true,
        contextWindowOverride: true,
      }),
      makeAdapter("antigravity-cli", "Antigravity CLI", "cli", {
        modelOverride: true,
        contextWindowOverride: false,
        reasoningEfforts: ["high"],
      }),
    ];
    const rows = buildHarnessCapabilityMatrix(adapters, []);
    const byId = new Map(rows.map((r) => [r.targetId, r]));

    assert.equal(byId.get("codex-cli")?.model.detail, "含推理档位 · 含上下文覆写");
    assert.equal(byId.get("opencode-cli")?.model.detail, "含上下文覆写");
    assert.equal(byId.get("antigravity-cli")?.model.detail, "含推理档位");

    const filtered = filterHarnessMatrixRows(rows, "all", "上下文覆写");
    assert.deepEqual(
      filtered.map((r) => r.targetId).sort(),
      ["codex-cli", "opencode-cli"],
    );
  });
});
