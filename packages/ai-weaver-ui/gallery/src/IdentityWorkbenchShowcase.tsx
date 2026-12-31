import { useMemo, useState } from "react";
import {
  DEFAULT_CHAT_IMAGE_LIMIT,
  isValidHikooId,
  normalizeAiContextBadgeIcon,
  type AdapterCapabilitySummary,
  type CoreIdentityItem,
  type HarnessCapabilities,
  type HarnessSupplyPoolDocument,
  type IdentitySupplyConfig,
  type SupplyIdentityOverride,
  type SupplyPoolEntry,
  type SupplyPoolResolveResult,
  type SupplyPoolsGetResult,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import {
  IdentityQuickLaunchDialog,
  IdentityWorkbench,
  PublishCategoryDialog,
  QuickDeriveIdentityDialog,
  UiBridgeProvider,
  type HarnessAdapterSummary,
  type HarnessEntry,
  type IdentityGatewaySummary,
  type IdentityQuickLaunchResult,
  type IdentityToolSummary,
  type IdentityWorkbenchItem,
  type PublishCategoryReceipt,
  type PublishCategoryResult,
} from "../../src/react/index.js";
import { CliWorkbench } from "../../src/terminal/index.js";
import { Button } from "../../src/react/controls.js";
import { useT } from "./settings.js";

const BASE_CAPS: HarnessCapabilities = {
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
  supportedModelProtocols: ["anthropic-messages", "openai-responses", "openai-chat"],
  reasoningEfforts: ["low", "medium", "high"],
};

const MOCK_ADAPTERS: HarnessAdapterSummary[] = [
  {
    targetId: "claude-code-cli",
    displayName: "Claude Code",
    kind: "cli",
    capabilities: {
      ...BASE_CAPS,
      contextWindowOverride: true,
      openTui: true,
      tuiResume: true,
      openDesktop: false,
      permissionModes: ["read-only", "edits", "full-access"],
    },
  },
  {
    targetId: "codex-cli",
    displayName: "Codex",
    kind: "cli",
    capabilities: {
      ...BASE_CAPS,
      contextWindowOverride: true,
      openTui: true,
      tuiResume: true,
      openDesktop: true,
      openDesktopDirectory: true,
      supportedModelProtocols: ["openai-responses", "openai-chat"],
      permissionModes: ["read-only", "edits", "full-access"],
    },
  },
  {
    targetId: "kimi-cli",
    displayName: "Kimi",
    kind: "cli",
    capabilities: {
      ...BASE_CAPS,
      openTui: true,
      tuiResume: true,
      openDesktop: true,
      openDesktopDirectory: false,
      identityLogin: true,
      supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      reasoningEfforts: undefined,
      permissionModes: undefined,
    },
  },
  {
    targetId: "zcode-cli",
    displayName: "ZCode",
    kind: "cli",
    capabilities: {
      ...BASE_CAPS,
      openTui: true,
      tuiResume: true,
      openDesktop: true,
      openDesktopDirectory: false,
      identityLogin: false,
      supportedModelProtocols: ["openai-chat", "anthropic-messages"],
      reasoningEfforts: undefined,
      permissionModes: undefined,
    },
  },
  {
    targetId: "cursor-desktop",
    displayName: "Cursor",
    kind: "desktop",
    capabilities: {
      ...BASE_CAPS,
      openTui: false,
      openDesktop: true,
      openDesktopDirectory: true,
      identityLogin: false,
      modelOverride: false,
      dispatchOnly: true,
      reasoningEfforts: undefined,
      permissionModes: undefined,
    },
  },
  {
    targetId: "antigravity-desktop",
    displayName: "Antigravity",
    kind: "desktop",
    capabilities: {
      ...BASE_CAPS,
      openTui: false,
      openDesktop: true,
      openDesktopDirectory: false,
      identityLogin: false,
      modelOverride: false,
      reasoningEfforts: undefined,
      permissionModes: undefined,
    },
  },
  {
    targetId: "gemini-cli",
    displayName: "Gemini CLI",
    kind: "cli",
    capabilities: {
      ...BASE_CAPS,
      openTui: true,
      tuiResume: false,
      openDesktop: false,
      identityLogin: false,
      reasoningEfforts: undefined,
      permissionModes: undefined,
    },
  },
  {
    targetId: "trae-cli",
    displayName: "TRAE CLI (International)",
    kind: "cli",
    capabilities: {
      ...BASE_CAPS,
      detect: false,
      launch: false,
      openTui: false,
      openDesktop: false,
      identityLogin: false,
      reasoningEfforts: undefined,
      permissionModes: undefined,
    },
  },
];

const MOCK_CAPABILITIES: Record<string, AdapterCapabilitySummary> = Object.fromEntries(
  MOCK_ADAPTERS.map((adapter) => [
    adapter.targetId,
    {
      identityLogin: adapter.capabilities?.identityLogin,
      openDesktop: adapter.capabilities?.openDesktop,
      openDesktopDirectory: adapter.capabilities?.openDesktopDirectory,
      openTui: adapter.capabilities?.openTui,
      tuiResume: adapter.capabilities?.tuiResume,
      modelOverride: adapter.capabilities?.modelOverride ?? true,
      ...(adapter.capabilities?.contextWindowOverride !== undefined
        ? { contextWindowOverride: adapter.capabilities.contextWindowOverride }
        : {}),
      dispatchOnly: adapter.capabilities?.dispatchOnly,
      reasoningEfforts: adapter.capabilities?.reasoningEfforts,
      permissionModes: adapter.capabilities?.permissionModes,
      supportedModelProtocols: [...(adapter.capabilities?.supportedModelProtocols ?? [])],
    },
  ]),
);

const MOCK_HARNESS_CAPABILITIES: Record<string, AdapterCapabilitySummary> = {
  claude: { ...MOCK_CAPABILITIES["claude-code-cli"] },
  codex: { ...MOCK_CAPABILITIES["codex-cli"] },
  "codex-chatgpt": { ...MOCK_CAPABILITIES["codex-cli"] },
  "codex-cli-only": {
    ...MOCK_CAPABILITIES["codex-cli"],
    openDesktop: false,
    openDesktopDirectory: false,
  },
  "kimi-cli": { ...MOCK_CAPABILITIES["kimi-cli"] },
  "kimi-app": {
    ...MOCK_CAPABILITIES["kimi-cli"],
    openTui: false,
    tuiResume: false,
    openDesktop: true,
    openDesktopDirectory: false,
    identityLogin: false,
    supportedModelProtocols: [],
  },
  "zcode-cli": { ...MOCK_CAPABILITIES["zcode-cli"] },
  "zcode-app": {
    ...MOCK_CAPABILITIES["zcode-cli"],
    openTui: false,
    tuiResume: false,
    openDesktop: true,
    openDesktopDirectory: false,
    identityLogin: false,
    supportedModelProtocols: [],
  },
  cursor: { ...MOCK_CAPABILITIES["cursor-desktop"] },
  antigravity: { ...MOCK_CAPABILITIES["antigravity-desktop"] },
  gemini: { ...MOCK_CAPABILITIES["gemini-cli"] },
  trae: { ...MOCK_CAPABILITIES["trae-cli"] },
};

const MOCK_GATEWAYS: IdentityGatewaySummary[] = [
  {
    id: "gw-primary",
    name: "主力模型组 · OpenAI",
    entryKind: "group",
    protocol: "openai-responses",
    protocols: ["openai-responses", "openai-chat"],
    defaultModel: "gpt-5-codex",
    models: [
      { id: "gpt-5-codex", protocol: "openai-responses", contextLength: 272_000 },
      { id: "gpt-5", protocol: "openai-responses", contextLength: 400_000 },
    ],
  },
  {
    id: "gw-anthropic",
    name: "Anthropic 网关",
    entryKind: "provider",
    protocol: "anthropic-messages",
    protocols: ["anthropic-messages"],
    defaultModel: "claude-sonnet-4",
    models: [
      { id: "claude-sonnet-4", protocol: "anthropic-messages", contextLength: 200_000 },
      { id: "claude-opus-4[1m]", protocol: "anthropic-messages", contextLength: 1_000_000 },
      { id: "custom-reasoning-512k", protocol: "anthropic-messages", contextLength: 512_000 },
    ],
  },
  {
    id: "gw-opencode-single",
    name: "OpenCode Go · 单模",
    entryKind: "provider",
    protocol: "openai-chat",
    protocols: ["openai-chat"],
    defaultModel: "kimi-k2.5",
    models: [{ id: "kimi-k2.5", protocol: "openai-chat", contextLength: 256_000 }],
  },
  {
    id: "gw-ext-legacy",
    name: "外部直连网关（旧）",
    entryKind: "external",
    protocol: "openai-responses",
    protocols: ["openai-responses"],
    defaultModel: "gpt-5",
    models: [{ id: "gpt-5", protocol: "openai-responses", contextLength: 272_000 }],
  },
];

const MOCK_TOOLS: IdentityToolSummary[] = [
  { kind: "combination", id: "ui-polish-kit", name: "UI Polish Kit", itemCount: 4 },
  { kind: "skill", id: "code-review", name: "Code Review" },
  { kind: "mcp", id: "github-mcp", name: "GitHub MCP" },
];

function buildInitialHarnesses(): HarnessEntry[] {
  return [
    {
      id: "claude",
      name: "Claude Code CLI",
      targetId: "claude-code-cli",
      entryPath: "/opt/homebrew/bin/claude",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/opt/homebrew/bin/claude",
      capabilities: MOCK_HARNESS_CAPABILITIES.claude,
      usedBy: [
        { id: "claude-reviewer", name: "代码审查员" },
        { id: "claude-builder", name: "全自动施工员" },
        { id: "claude-gateway-512k", name: "长上下文推理师（512K）" },
        { id: "claude-plain", name: "基础继承身份" },
      ],
    },
    {
      id: "codex",
      name: "Codex CLI (Homebrew)",
      targetId: "codex-cli",
      entryPath: "/opt/homebrew/bin/codex",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/opt/homebrew/bin/codex",
      capabilities: MOCK_HARNESS_CAPABILITIES.codex,
      usedBy: [
        { id: "codex-editor", name: "架构重构助手（网关）" },
        { id: "codex-account", name: "Codex 独立账号" },
      ],
    },
    {
      id: "codex-chatgpt",
      name: "Codex (ChatGPT.app)",
      targetId: "codex-cli",
      entryPath: "/Applications/ChatGPT.app/Contents/SharedSupport/CodexCLI.app/Contents/MacOS/codex",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/Applications/ChatGPT.app/Contents/SharedSupport/CodexCLI.app/Contents/MacOS/codex",
      capabilities: MOCK_HARNESS_CAPABILITIES["codex-chatgpt"],
      usedBy: [],
    },
    {
      id: "codex-cli-only",
      name: "Codex CLI (/Volumes/Work)",
      targetId: "codex-cli",
      entryPath: "/Volumes/Work/bin/codex",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/Volumes/Work/bin/codex",
      capabilities: MOCK_HARNESS_CAPABILITIES["codex-cli-only"],
      usedBy: [],
    },
    {
      id: "kimi-cli",
      name: "Kimi CLI (Homebrew)",
      targetId: "kimi-cli",
      entryPath: "/opt/homebrew/bin/kimi",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/opt/homebrew/bin/kimi",
      capabilities: MOCK_HARNESS_CAPABILITIES["kimi-cli"],
      usedBy: [],
    },
    {
      id: "kimi-app",
      name: "Kimi (Kimi.app)",
      targetId: "kimi-cli",
      entryPath: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
      capabilities: MOCK_HARNESS_CAPABILITIES["kimi-app"],
      usedBy: [],
    },
    {
      id: "zcode-cli",
      name: "ZCode CLI (Homebrew)",
      targetId: "zcode-cli",
      entryPath: "/opt/homebrew/bin/zcode",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/opt/homebrew/bin/zcode",
      capabilities: MOCK_HARNESS_CAPABILITIES["zcode-cli"],
      usedBy: [],
    },
    {
      id: "zcode-app",
      name: "ZCode (ZCode.app)",
      targetId: "zcode-cli",
      entryPath: "/Applications/ZCode.app/Contents/Resources/bin/zcode",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/Applications/ZCode.app/Contents/Resources/bin/zcode",
      capabilities: MOCK_HARNESS_CAPABILITIES["zcode-app"],
      usedBy: [],
    },
    {
      id: "cursor",
      name: "Cursor",
      targetId: "cursor-desktop",
      entryPath: "/Applications/Cursor.app",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/Applications/Cursor.app",
      capabilities: MOCK_HARNESS_CAPABILITIES.cursor,
      usedBy: [{ id: "cursor-dev", name: "Cursor 日常开发" }],
    },
    {
      id: "antigravity",
      name: "Antigravity",
      targetId: "antigravity-desktop",
      entryPath: "/Applications/Antigravity.app",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/Applications/Antigravity.app",
      capabilities: MOCK_HARNESS_CAPABILITIES.antigravity,
      usedBy: [{ id: "ag-gateway", name: "Antigravity（网关边界测试）" }],
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      targetId: "gemini-cli",
      entryPath: "/usr/local/bin/gemini",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/usr/local/bin/gemini",
      capabilities: MOCK_HARNESS_CAPABILITIES.gemini,
      usedBy: [{ id: "gemini-longname", name: "超长名称压力测试身份 · Super-Long-Enterprise-Workspace-Identity" }],
    },
    {
      id: "trae",
      name: "TRAE CLI",
      targetId: "trae-cli",
      entryPath: "/usr/local/bin/trae",
      available: true,
      granted: true,
      approvalState: "granted",
      resolvedEntry: "/usr/local/bin/trae",
      capabilities: MOCK_HARNESS_CAPABILITIES.trae,
      usedBy: [],
    },
  ];
}

function makeDerivedItem(
  id: string,
  name: string,
  harnessId: string,
  targetId: string,
  docPatch: Record<string, unknown>,
  userTags: string[] = [],
): CoreIdentityItem {
  const document: Record<string, unknown> = {
    specVersion: "1",
    harness: harnessId,
    name,
    ...docPatch,
  };
  delete document.permissionMode;
  return {
    ref: { identity: id },
    id,
    name,
    default: false,
    harnessId,
    targetId,
    model: typeof document.model === "string" ? document.model : undefined,
    reasoningEffort: typeof document.reasoningEffort === "string" ? document.reasoningEffort : undefined,
    contextWindowTokens:
      typeof document.contextWindowTokens === "number" &&
      Number.isSafeInteger(document.contextWindowTokens) &&
      document.contextWindowTokens > 0
        ? document.contextWindowTokens
        : undefined,
    gateway: typeof document.gateway === "string" ? document.gateway : undefined,
    gatewayName:
      typeof document.gateway === "string"
        ? MOCK_GATEWAYS.find((g) => g.id === document.gateway)?.name
        : undefined,
    accountId: typeof document.accountId === "string" ? document.accountId : undefined,
    systemPrompt: typeof document.systemPrompt === "string" ? document.systemPrompt : undefined,
    userTags,
    fromMarket: false,
    marketCategories: [],
    issues: [],
    document,
  };
}

function buildInitialIdentities(): CoreIdentityItem[] {
  const bases: CoreIdentityItem[] = buildInitialHarnesses().map((h) => ({
    ref: { harness: h.id },
    id: h.id,
    name: h.name,
    default: true,
    isNativeDefault: true,
    harnessId: h.id,
    targetId: h.targetId,
    userTags: [],
    fromMarket: false,
    marketCategories: [],
    issues: [],
    document: { specVersion: "1", harness: h.id },
  }));

  return [
    ...bases,
    makeDerivedItem(
      "claude-reviewer",
      "代码审查员",
      "claude",
      "claude-code-cli",
      { model: "claude-sonnet-4", systemPrompt: "Only review code; never modify files." },
      ["审查", "安全"],
    ),
    makeDerivedItem(
      "claude-builder",
      "全自动施工员",
      "claude",
      "claude-code-cli",
      { model: "claude-opus-4", reasoningEffort: "high" },
      ["施工"],
    ),
    makeDerivedItem(
      "claude-gateway-512k",
      "长上下文推理师（512K）",
      "claude",
      "claude-code-cli",
      { gateway: "gw-anthropic", model: "custom-reasoning-512k", reasoningEffort: "max" },
      ["推理", "长上下文"],
    ),
    makeDerivedItem(
      "claude-plain",
      "基础继承身份",
      "claude",
      "claude-code-cli",
      {},
      ["默认"],
    ),
    makeDerivedItem(
      "codex-editor",
      "架构重构助手（网关）",
      "codex",
      "codex-cli",
      {
        gateway: "gw-primary",
        model: "gpt-5-codex",
        reasoningEffort: "xhigh",
        contextWindowTokens: 1_000_000,
        tools: [
          { kind: "combination", id: "ui-polish-kit" },
          { kind: "skill", id: "code-review" },
        ],
        systemPrompt: "Lead large architectural refactors with strict backwards compatibility.",
      },
      ["重构"],
    ),
    makeDerivedItem(
      "codex-account",
      "Codex 独立账号",
      "codex",
      "codex-cli",
      { accountId: "acc-codex-work", model: "internal-preview-v0" },
      ["多账号"],
    ),
    makeDerivedItem(
      "cursor-dev",
      "Cursor 日常开发",
      "cursor",
      "cursor-desktop",
      { tools: [{ kind: "combination", id: "ui-polish-kit" }] },
      ["桌面端"],
    ),
    makeDerivedItem(
      "ag-gateway",
      "Antigravity（网关边界测试）",
      "antigravity",
      "antigravity-desktop",
      { gateway: "gw-primary" },
      ["边界"],
    ),
    makeDerivedItem(
      "gemini-longname",
      "超长名称压力测试身份 · Super-Long-Enterprise-Workspace-Identity-For-Overflow-Check",
      "gemini",
      "gemini-cli",
      { model: "gemini-2.5-pro-experimental-very-long-model-identifier-v9" },
      ["压力测试"],
    ),
  ];
}

function createMockIdentityBridge(): { bridge: UiBridge } {
  const harnesses = buildInitialHarnesses();
  let identities = buildInitialIdentities().map((item) => {
    if (item.id === "claude-plain") {
      return {
        ...item,
        supply: { mode: "follow-base" as const },
        document: { ...item.document, supply: { mode: "follow-base" as const } },
      };
    }
    if (item.id === "claude-reviewer") {
      const supply: IdentitySupplyConfig = {
        mode: "follow-base",
        overrides: { "gw:gw-anthropic:claude-sonnet-4": "on" },
      };
      return { ...item, supply, document: { ...item.document, supply } };
    }
    if (item.id === "codex-editor") {
      const supply: IdentitySupplyConfig = {
        mode: "locked-whitelist",
        whitelist: ["gw:gw-primary:gpt-5-codex"],
      };
      const nextDoc: Record<string, unknown> = { ...item.document, supply };
      delete nextDoc.gateway;
      return { ...item, gateway: undefined, gatewayName: undefined, supply, document: nextDoc };
    }
    if (item.id === "codex-account") {
      const supply: IdentitySupplyConfig = {
        mode: "follow-base",
        overrides: { "acct:native-codex-cli": "off", "acct:acc-codex-work": "on" },
      };
      const nextDoc: Record<string, unknown> = { ...item.document, supply };
      delete nextDoc.accountId;
      return { ...item, accountId: undefined, supply, document: nextDoc };
    }
    return item;
  });

  const supplyPoolsByTarget = new Map<string, HarnessSupplyPoolDocument>([
    [
      "codex-cli",
      {
        specVersion: "1",
        targetId: "codex-cli",
        entries: [
          { id: "acct:native-codex-cli", kind: "account", accountId: "native-codex-cli", enabled: true },
          { id: "acct:acc-codex-work", kind: "account", accountId: "acc-codex-work", enabled: true },
          {
            id: "gw:gw-primary:gpt-5-codex",
            kind: "gateway",
            gatewayId: "gw-primary",
            lockedModelId: "gpt-5-codex",
            enabled: false,
          },
        ],
        policy: { strategy: "priority", softThresholdPercent: 0, hardThresholdPercent: 0 },
      },
    ],
    [
      "claude-code-cli",
      {
        specVersion: "1",
        targetId: "claude-code-cli",
        entries: [
          { id: "acct:native-claude-code-cli", kind: "account", accountId: "native-claude-code-cli", enabled: true },
          {
            id: "gw:gw-anthropic:claude-sonnet-4",
            kind: "gateway",
            gatewayId: "gw-anthropic",
            lockedModelId: "claude-sonnet-4",
            enabled: true,
          },
          {
            id: "gw:gw-anthropic:claude-opus-4",
            kind: "gateway",
            gatewayId: "gw-anthropic",
            lockedModelId: "claude-opus-4",
            enabled: false,
          },
        ],
        policy: { strategy: "priority", softThresholdPercent: 0, hardThresholdPercent: 0 },
      },
    ],
  ]);

  const buildMockPoolResult = (targetId: string): SupplyPoolsGetResult => {
    const existing = supplyPoolsByTarget.get(targetId) ?? {
      specVersion: "1" as const,
      targetId,
      entries: [{ id: `acct:native-${targetId}` as const, kind: "account" as const, accountId: `native-${targetId}`, enabled: true }],
      policy: { strategy: "priority" as const, softThresholdPercent: 0, hardThresholdPercent: 0 },
    };
    const overrides: SupplyIdentityOverride[] = identities
      .filter((item) => !item.default && item.targetId === targetId && item.supply)
      .filter(
        (item) =>
          item.supply!.mode === "locked-whitelist" ||
          Object.keys(item.supply!).length > 1,
      )
      .map((item) => ({ identityId: item.id, name: item.name, supply: item.supply! }));
    return { pool: existing, overrides, diagnostics: [] };
  };
  const buildMockQuotas = (now: number) => {
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const ahead = (ms: number) => new Date(now + ms).toISOString();
    return [
      {
        scope: "account" as const,
        scopeId: "acc-codex-work",
        state: "ok" as const,
        source: "harness-event" as const,
        checkedAt: ago(300_000),
        windows: [
          { key: "5h", usedPercent: 100, resetsAt: ago(60_000) },
          { key: "7d", usedPercent: 32, resetsAt: ahead(3 * 86_400_000) },
        ],
      },
      {
        scope: "harness" as const,
        scopeId: "claude",
        state: "ok" as const,
        source: "harness-event" as const,
        checkedAt: ago(120_000),
        windows: [
          { key: "5h", usedPercent: 18, resetsAt: ahead(2 * 3_600_000) },
          { key: "7d", usedPercent: 45, resetsAt: ahead(5 * 86_400_000) },
        ],
      },
      {
        scope: "harness" as const,
        scopeId: "codex",
        state: "ok" as const,
        source: "harness-event" as const,
        checkedAt: ago(60_000),
        windows: [
          { key: "5h", usedPercent: 20, resetsAt: ahead(3 * 3_600_000) },
          { key: "7d", usedPercent: 18, resetsAt: ahead(4 * 86_400_000) },
        ],
      },
      {
        scope: "gateway" as const,
        scopeId: "gw-primary",
        state: "ok" as const,
        source: "adapter-query" as const,
        checkedAt: ago(90_000),
        remaining: 42.5,
        limit: 100,
        unit: "usd" as const,
        windows: [
          { key: "5h", usedPercent: 60, resetsAt: ago(120_000) },
          { key: "7d", usedPercent: 25, resetsAt: ahead(4 * 86_400_000) },
        ],
      },
      {
        scope: "gateway" as const,
        scopeId: "gw-anthropic",
        state: "ok" as const,
        source: "adapter-query" as const,
        checkedAt: ago(90_000),
        windows: [
          { key: "5h", usedPercent: 35, resetsAt: ahead(4 * 3_600_000) },
          { key: "7d", usedPercent: 22, resetsAt: ahead(5 * 86_400_000) },
        ],
      },
    ];
  };
  let prefs: UiPreferences = {
    locale: "zh-CN",
    theme: "day",
    density: "compact",
    motion: "system",
    sound: false,
    startupLanding: "catalog",
    sendShortcut: "enter",
    tabTransition: "partition",
    windowFrame: "book",
    transcriptLayout: "editorial",
    aiContextBadgeIcon: normalizeAiContextBadgeIcon(undefined),
    chatImageLimit: DEFAULT_CHAT_IMAGE_LIMIT,
    confirmBeforeSave: true,
  };

  const syncUsedBy = () => {
    for (const h of harnesses) {
      h.usedBy = identities
        .filter((i) => !i.default && i.harnessId === h.id)
        .map((i) => ({ id: i.id, name: i.name }));
    }
  };

  const toItem = (id: string, rawDoc: Record<string, unknown>, existing?: CoreIdentityItem): CoreIdentityItem => {
    const doc = { ...rawDoc };
    delete doc.permissionMode;
    const harnessId = typeof doc.harness === "string" ? doc.harness : "";
    const matchedHarness = harnesses.find((h) => h.id === harnessId);
    const name = typeof doc.name === "string" && doc.name.trim() ? doc.name.trim() : id;
    return {
      ref: { identity: id },
      id,
      name,
      default: false,
      harnessId,
      targetId: matchedHarness?.targetId,
      model: typeof doc.model === "string" ? doc.model : undefined,
      reasoningEffort: typeof doc.reasoningEffort === "string" ? doc.reasoningEffort : undefined,
      contextWindowTokens:
        typeof doc.contextWindowTokens === "number" &&
        Number.isSafeInteger(doc.contextWindowTokens) &&
        doc.contextWindowTokens > 0
          ? doc.contextWindowTokens
          : undefined,
      gateway: typeof doc.gateway === "string" ? doc.gateway : undefined,
      gatewayName:
        typeof doc.gateway === "string"
          ? MOCK_GATEWAYS.find((g) => g.id === doc.gateway)?.name
          : undefined,
      accountId: typeof doc.accountId === "string" ? doc.accountId : undefined,
      ...(doc.supply && typeof doc.supply === "object" && !Array.isArray(doc.supply)
        ? { supply: doc.supply as IdentitySupplyConfig }
        : {}),
      systemPrompt: typeof doc.systemPrompt === "string" ? doc.systemPrompt : undefined,
      userTags: existing?.userTags ?? [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: doc,
    };
  };

  const readDomPreferences = (): UiPreferences => {
    const root = typeof document !== "undefined" ? document.documentElement : null;
    const ds = root?.dataset;
    return {
      ...prefs,
      locale: root?.lang?.startsWith("en") ? "en" : "zh-CN",
      theme: ds?.spTheme === "night" ? "night" : "day",
      motion: ds?.spReducedMotion === "true" ? "reduced" : "system",
    };
  };

  return {
    bridge: {
      platform: "darwin",
      nodeId: "gallery-preview",
    invoke: async <TResult = unknown>(method: string, params?: Record<string, unknown>): Promise<TResult> => {
      switch (method) {
        case "harnesses.list":
          syncUsedBy();
          return { harnesses: [...harnesses], adapters: MOCK_ADAPTERS, issues: [] } as TResult;
        case "core.identities.catalog":
          return {
            identities: [...identities],
            issues: [],
            tools: MOCK_TOOLS,
            gateways: MOCK_GATEWAYS,
            adapterCapabilities: MOCK_CAPABILITIES,
            harnessCapabilities: MOCK_HARNESS_CAPABILITIES,
          } as TResult;
        case "core.identities.deriveCatalog":
          return {
            harnesses: harnesses.map((h) => ({ id: h.id, name: h.name, targetId: h.targetId })),
            gateways: MOCK_GATEWAYS,
            accounts: [{ id: "acc-codex-work", label: "Work Account", harnessId: "codex" }],
            sources: identities.filter((i) => !i.default),
            adapterProtocols: Object.fromEntries(
              Object.entries(MOCK_CAPABILITIES).map(([k, v]) => [k, v.supportedModelProtocols]),
            ),
            adapterCapabilities: MOCK_CAPABILITIES,
            harnessCapabilities: MOCK_HARNESS_CAPABILITIES,
          } as TResult;
        case "core.identities.derive": {
          const id = String(params?.id ?? "").trim();
          const name = String(params?.name ?? "").trim();
          if (!isValidHikooId(id)) {
            throw Object.assign(new Error("Invalid identity ID."), { code: "INVALID_ARGUMENT" });
          }
          if (identities.some((i) => !i.default && i.ref.identity === id)) {
            throw Object.assign(new Error(`Identity already exists: ${id}`), {
              code: "ALREADY_EXISTS",
              details: { code: "ID_EXISTS", id },
            });
          }
          const src = (params?.source ?? {}) as { kind?: string; harnessId?: string; identityId?: string };
          const sourceItem =
            src.kind === "identity"
              ? identities.find((i) => !i.default && i.ref.identity === src.identityId)
              : undefined;
          const harnessId = src.kind === "harness" ? String(src.harnessId ?? "codex") : (sourceItem?.harnessId ?? "codex");
          const route = (params?.route ?? { mode: "native" }) as { mode?: string; gatewayId?: string; accountId?: string };
          const doc: Record<string, unknown> = {
            specVersion: "1",
            harness: harnessId,
            name: name || id,
            ...(typeof params?.model === "string" && params.model.trim() ? { model: params.model.trim() } : {}),
            ...(typeof params?.contextWindowTokens === "number" &&
            Number.isSafeInteger(params.contextWindowTokens) &&
            params.contextWindowTokens > 0
              ? { contextWindowTokens: params.contextWindowTokens }
              : {}),
            ...(route.mode === "gateway" && route.gatewayId ? { gateway: route.gatewayId } : {}),
            ...(route.mode === "account" && route.accountId ? { accountId: route.accountId } : {}),
          };
          const created = toItem(id, doc);
          identities = [...identities, created];
          syncUsedBy();
          return created as TResult;
        }
        case "core.identities.save": {
          const id = String(params?.id ?? "").trim();
          if (!isValidHikooId(id)) {
            throw Object.assign(new Error("Invalid identity ID."), { code: "INVALID_ARGUMENT" });
          }
          const doc = (params?.document ?? {}) as Record<string, unknown>;
          const create = Boolean(params?.create);
          const existing = identities.find((i) => !i.default && i.ref.identity === id);
          if (create && existing) {
            throw Object.assign(new Error(`Identity already exists: ${id}`), { code: "ID_EXISTS", details: { id } });
          }
          const next = toItem(id, doc, existing);
          if (Array.isArray(params?.userTags)) {
            next.userTags = params.userTags.filter((tag): tag is string => typeof tag === "string");
          }
          identities = existing
            ? identities.map((i) => (!i.default && i.ref.identity === id ? next : i))
            : [...identities, next];
          syncUsedBy();
          return next as TResult;
        }
        case "core.identities.copy": {
          const sourceId = typeof params?.identity === "string" ? params.identity : undefined;
          const sourceHarness = typeof params?.harness === "string" ? params.harness : undefined;
          const newId = String(params?.newId ?? "").trim();
          if (!isValidHikooId(newId)) {
            throw Object.assign(new Error("Invalid identity ID."), { code: "INVALID_ARGUMENT" });
          }
          if (identities.some((i) => !i.default && i.ref.identity === newId)) {
            throw Object.assign(new Error(`Identity already exists: ${newId}`), { code: "ID_EXISTS", details: { id: newId } });
          }
          const source = sourceId
            ? identities.find((i) => !i.default && i.ref.identity === sourceId)
            : undefined;
          const baseDoc = { ...(source?.document ?? { specVersion: "1", harness: sourceHarness ?? "claude" }) };
          if (typeof params?.name === "string" && params.name.trim()) baseDoc.name = params.name.trim();
          const copied = toItem(newId, baseDoc);
          identities = [...identities, copied];
          syncUsedBy();
          return copied as TResult;
        }
        case "identities.remove":
        case "core.identities.remove": {
          const id = String(params?.identity ?? "");
          identities = identities.filter((i) => i.default || i.ref.identity !== id);
          syncUsedBy();
          return { removed: true } as TResult;
        }
        case "core.identities.userTags.set": {
          const id = typeof params?.identity === "string" ? params.identity : undefined;
          const tags = Array.isArray(params?.userTags)
            ? params.userTags.filter((tag): tag is string => typeof tag === "string")
            : [];
          identities = identities.map((i) =>
            !i.default && i.ref.identity === id ? { ...i, userTags: tags } : i,
          );
          return { ref: { identity: id ?? "" }, userTags: tags } as TResult;
        }
        case "harnessAccounts.list": {
          const targetFilter = typeof params?.targetId === "string" ? params.targetId : undefined;
          const now = Date.now();
          const ago = (ms: number) => new Date(now - ms).toISOString();
          const ahead = (ms: number) => new Date(now + ms).toISOString();
          const allAccounts = [
            {
              id: "acc-codex-work",
              targetId: "codex-cli",
              label: "Work Account",
              lastAuthState: "logged-in",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-09T00:00:00.000Z",
              usedBy: [{ identityId: "codex-account", identityName: "Codex 独立账号", harnessId: "codex" }],
              quota: {
                scope: "account",
                scopeId: "acc-codex-work",
                state: "ok",
                source: "harness-event",
                checkedAt: ago(300_000),
                windows: [
                  { key: "5h", usedPercent: 100, resetsAt: ago(60_000) },
                  { key: "7d", usedPercent: 32, resetsAt: ahead(3 * 86_400_000) },
                ],
              },
            },
          ];
          return {
            accounts: targetFilter ? allAccounts.filter((acc) => acc.targetId === targetFilter) : allAccounts,
          } as TResult;
        }
        case "locations.terminalApps":
          return {
            apps: [
              { id: "terminal", name: "Terminal", launchable: true },
              { id: "iterm2", name: "iTerm2", launchable: true },
              { id: "ghostty", name: "Ghostty", launchable: false },
            ],
            defaultApp: "terminal",
            embeddedSupported: true,
          } as TResult;
        case "locations.openDesktop": {
          const harnessId =
            typeof params?.harness === "string"
              ? params.harness
              : identities.find((i) => !i.default && i.ref.identity === params?.identity)?.harnessId;
          const target = harnesses.find((h) => h.id === harnessId)?.targetId;
          const caps =
            (harnessId ? MOCK_HARNESS_CAPABILITIES[harnessId] : undefined) ??
            (target ? MOCK_CAPABILITIES[target] : undefined);
          const hasCwd = typeof params?.cwd === "string" && params.cwd.trim().length > 0;
          return {
            opened: true,
            ...(hasCwd ? { directoryApplied: caps?.openDesktopDirectory !== false } : {}),
          } as TResult;
        }
        case "sessions.openTui":
          return {
            session: {
              terminalId: "term-preview-1",
              kind: "tui",
              title: "Preview CLI",
              cwd: typeof params?.cwd === "string" ? params.cwd : "/Users/demo/project",
              cols: 120,
              rows: 36,
              status: "running",
              createdAt: "2026-12-09T00:00:00.000Z",
              meta: { workbench: true, identityName: "Preview CLI" },
            },
            mode: "resume",
            nativeSessionId: "preview-session-1",
          } as TResult;
        case "sessions.openTuiExternal":
          return {
            opened: true,
            terminalApp: typeof params?.terminalApp === "string" ? params.terminalApp : "terminal",
            recordId: "rec-preview-1",
            nativeSessionId: "preview-session-1",
          } as TResult;
        case "terminal.list":
          return { sessions: [] } as TResult;
        case "quota.list":
        case "quota.refresh": {
          const allQuotas = buildMockQuotas(Date.now());
          const scopeFilter = typeof params?.scope === "string" ? params.scope : undefined;
          if (method === "quota.refresh") {
            const scopeId = typeof params?.scopeId === "string" ? params.scopeId : "";
            const snapshot =
              allQuotas.find((q) => (!scopeFilter || q.scope === scopeFilter) && q.scopeId === scopeId) ?? null;
            return { snapshot } as TResult;
          }
          return {
            items: scopeFilter ? allQuotas.filter((q) => q.scope === scopeFilter) : allQuotas,
          } as TResult;
        }
        case "harnesses.nativeAssets": {
          const id = String(params?.id ?? "claude");
          const h = harnesses.find((entry) => entry.id === id);
          return {
            id,
            targetId: h?.targetId ?? "claude-code-cli",
            supported: true,
            nativeExtensions: true,
            shareNativeAssets: false,
            isolatedProfile: true,
            skills: [],
            mcps: [],
            plugins: [],
            warnings: [],
          } as TResult;
        }
        case "harnesses.listModels": {
          const id = String(params?.harnessId ?? params?.id ?? "");
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (id === "claude") {
            return {
              models: [
                { id: "claude-sonnet-4", label: "Claude Sonnet 4", contextWindowTokens: 200_000 },
                { id: "claude-opus-4", label: "Claude Opus 4", contextWindowTokens: 200_000 },
                { id: "claude-opus-4[1m]", label: "Claude Opus 4 (1M)", contextWindowTokens: 1_000_000 },
              ],
              source: "cli",
            } as TResult;
          }
          if (id === "codex") {
            return {
              models: [
                { id: "gpt-5-codex", label: "GPT-5 Codex", contextWindowTokens: 272_000 },
                { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 400_000 },
              ],
              source: "cli",
            } as TResult;
          }
          if (id === "gemini") {
            return {
              models: [
                { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindowTokens: 1_000_000 },
                { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", contextWindowTokens: 1_000_000 },
              ],
              source: "cli",
            } as TResult;
          }
          return { models: [], source: "static" } as TResult;
        }
        case "harnesses.discover":
          return { adapters: MOCK_ADAPTERS, discovered: [] } as TResult;
        case "supplyPools.get": {
          const targetId = String(params?.targetId ?? "");
          return buildMockPoolResult(targetId) as TResult;
        }
        case "supplyPools.save": {
          const targetId = String(params?.targetId ?? "");
          const entries = Array.isArray(params?.entries) ? (params.entries as SupplyPoolEntry[]) : [];
          const rawPolicy = (params?.policy ?? { strategy: "priority", softThresholdPercent: 0, hardThresholdPercent: 0 }) as HarnessSupplyPoolDocument["policy"];
          supplyPoolsByTarget.set(targetId, {
            specVersion: "1",
            targetId,
            entries,
            policy: {
              strategy: rawPolicy.strategy ?? "priority",
              softThresholdPercent: rawPolicy.softThresholdPercent ?? 0,
              hardThresholdPercent: rawPolicy.hardThresholdPercent ?? 0,
            },
          });
          return buildMockPoolResult(targetId) as TResult;
        }
        case "supplyPools.addEntryFromIdentity": {
          const identityId = typeof params?.identityId === "string" ? params.identityId : "";
          const rawEntry = params?.entry as { kind: "account"; accountId: string } | { kind: "gateway"; gatewayId: string; lockedModelId: string };
          const item = identityId ? identities.find((i) => !i.default && i.id === identityId) : undefined;
          const targetId = typeof params?.targetId === "string" ? params.targetId : (item?.targetId ?? "codex-cli");
          const current = buildMockPoolResult(targetId).pool;
          const entry: SupplyPoolEntry =
            rawEntry.kind === "account"
              ? { id: `acct:${rawEntry.accountId}`, kind: "account", accountId: rawEntry.accountId, enabled: false }
              : { id: `gw:${rawEntry.gatewayId}:${rawEntry.lockedModelId}`, kind: "gateway", gatewayId: rawEntry.gatewayId, lockedModelId: rawEntry.lockedModelId, enabled: false };
          if (!current.entries.some((e) => e.id === entry.id)) {
            supplyPoolsByTarget.set(targetId, { ...current, entries: [...current.entries, entry] });
          }
          if (!identityId) return buildMockPoolResult(targetId) as TResult;
          const prevSupply: IdentitySupplyConfig = item?.supply ?? { mode: "follow-base" };
          const nextSupply: IdentitySupplyConfig =
            prevSupply.mode === "follow-base"
              ? { ...prevSupply, overrides: { ...(prevSupply.overrides ?? {}), [entry.id]: "on" } }
              : { ...prevSupply, whitelist: [...new Set([...(prevSupply.whitelist ?? []), entry.id])] };
          identities = identities.map((i) =>
            i.id === identityId ? { ...i, supply: nextSupply, document: { ...i.document, supply: nextSupply } } : i,
          );
          return { ...buildMockPoolResult(targetId), supply: nextSupply } as TResult;
        }
        case "supplyPools.resetIdentityOverrides": {
          const identityId = String(params?.identityId ?? "");
          const entryId = typeof params?.entryId === "string" ? params.entryId : undefined;
          const item = identities.find((i) => !i.default && i.id === identityId);
          const targetId = item?.targetId ?? "codex-cli";
          let nextSupply: IdentitySupplyConfig = { mode: "follow-base" };
          if (entryId && item?.supply) {
            nextSupply = { ...item.supply };
            if (nextSupply.overrides) {
              const rest = Object.fromEntries(Object.entries(nextSupply.overrides).filter(([k]) => k !== entryId));
              nextSupply.overrides = Object.keys(rest).length > 0 ? rest : undefined;
            }
          }
          identities = identities.map((i) =>
            i.id === identityId ? { ...i, supply: nextSupply, document: { ...i.document, supply: nextSupply } } : i,
          );
          return { ...buildMockPoolResult(targetId), supply: nextSupply } as TResult;
        }
        case "supplyPools.resolve": {
          const ref = (params?.ref ?? {}) as { identity?: string; harness?: string };
          const item = ref.identity ? identities.find((i) => !i.default && i.id === ref.identity) : undefined;
          const harness = harnesses.find((h) => h.id === (ref.harness ?? item?.harnessId));
          const targetId = harness?.targetId ?? item?.targetId ?? "codex-cli";
          const pool = buildMockPoolResult(targetId).pool;
          const supply = item?.supply;
          // Legacy direct gateway identities without `supply` do not fall back to base native pool.
          if (item && !supply && item.gateway) {
            return { candidates: [] } as TResult;
          }
          const effective = pool.entries.filter((entry) =>
            supply?.mode === "locked-whitelist"
              ? Boolean(supply.whitelist?.includes(entry.id))
              : (supply?.overrides?.[entry.id] ?? (entry.enabled ? "on" : "off")) === "on",
          );
          const allQuotas = buildMockQuotas(Date.now());
          const lookupEntrySnapshot = (entry: SupplyPoolEntry) => {
            if (entry.kind === "gateway") {
              return allQuotas.find((q) => q.scope === "gateway" && q.scopeId === entry.gatewayId);
            }
            if (entry.id === `acct:native-${targetId}`) {
              const hid = harness?.id ?? (targetId === "claude-code-cli" ? "claude" : "codex");
              return allQuotas.find((q) => q.scope === "harness" && q.scopeId === hid);
            }
            return allQuotas.find((q) => q.scope === "account" && q.scopeId === entry.accountId);
          };
          const candidates = effective.map((entry) => {
            const snapshot = lookupEntrySnapshot(entry);
            return {
              entry,
              isNative: entry.id === `acct:native-${targetId}`,
              available: true,
              band: "above-soft" as const,
              quotaClass: "periodic-window" as const,
              policy: { enabled: false, mode: "advisory" as const, softThresholdPercent: 0, hardThresholdPercent: 0 },
              ...(snapshot ? { snapshot } : {}),
            };
          });
          const res: SupplyPoolResolveResult = {
            selectedEntry: candidates[0]?.entry,
            candidates,
          };
          return res as TResult;
        }
        default:
          return {} as TResult;
      }
    },
      onEvent: () => () => undefined,
      getPreferences: async () => readDomPreferences(),
      setPreferences: async (patch) => {
        prefs = { ...readDomPreferences(), ...patch };
        return prefs;
      },
      onPreferencesChange: () => () => undefined,
    },
  };
}

export function IdentityWorkbenchShowcase({
  surface,
  notify,
}: {
  surface: "embedded" | "standalone";
  notify: (text: string) => void;
}) {
  const t = useT();
  const { bridge } = useMemo(() => createMockIdentityBridge(), []);
  const [publishTarget, setPublishTarget] = useState<IdentityWorkbenchItem | null>(null);
  const [showcaseMode, setShowcaseMode] = useState<"identities" | "cli">("identities");
  const [identityLaunchOpen, setIdentityLaunchOpen] = useState(false);
  const [comboDialogOpen, setComboDialogOpen] = useState(false);
  const [handoffDialogOpen, setHandoffDialogOpen] = useState(false);
  const [quickDeriveOpen, setQuickDeriveOpen] = useState(false);
  const [workbenchRefreshKey, setWorkbenchRefreshKey] = useState(0);

  const handleLaunched = (res: IdentityQuickLaunchResult, skipDesktopToast = false) => {
    const label = res.identityName ?? res.identityRef.identity ?? res.identityRef.harness ?? "";
    if (res.mode === "desktop") {
      if (skipDesktopToast) return;
      notify(
        res.directoryApplied === false
          ? t([`桌面端主窗口已唤起「${label}」（不支持按目录打开）`, `Opened desktop main window for "${label}" (folder not applied)`])
          : res.cwd
            ? t([`已在原生桌面端打开「${label}」@ ${res.cwd}`, `Opened "${label}" in native desktop app @ ${res.cwd}`])
            : t([`已在原生桌面端打开「${label}」`, `Opened "${label}" in native desktop app`]),
      );
      return;
    }
    notify(
      t([
        `已触发「${label}」启动（${res.mode}${res.terminalApp ? ` · ${res.terminalApp}` : ""}）`,
        `Launched "${label}" (${res.mode}${res.terminalApp ? ` · ${res.terminalApp}` : ""})`,
      ]),
    );
  };

  const handleConfirmPublish = (res: PublishCategoryResult): PublishCategoryReceipt => {
    const doc = { ...(publishTarget?.document ?? {}) };
    const stripped: string[] = [];
    for (const field of ["permissionMode", "gateway", "accountId", "avatar", "userTags", "tags"]) {
      if (field in doc) {
        delete doc[field];
        stripped.push(field);
      }
    }
    return {
      relativePath: `identities/${publishTarget?.id ?? "identity"}/identity.json`,
      fingerprint: "sha256:preview-sanitized-0317",
      strippedFields: stripped,
      previewJson: JSON.stringify(doc, null, 2),
      catalogEntryJson: JSON.stringify(
        {
          id: publishTarget?.id ?? "identity",
          version: res.version || "1.0.0",
          categories: res.marketCategories,
        },
        null,
        2,
      ),
    };
  };

  return (
    <UiBridgeProvider bridge={bridge} scrollbars="native">
      <div
        className="gallery-showcase-bar"
        style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "10px", flexShrink: 0 }}
      >
        <Button
          size="small"
          variant={showcaseMode === "identities" ? "primary" : "quiet"}
          data-gallery-tab="identities"
          onClick={() => setShowcaseMode("identities")}
        >
          {t(["身份工作台", "Identity Workbench"])}
        </Button>
        <Button
          size="small"
          variant={showcaseMode === "cli" ? "primary" : "quiet"}
          data-gallery-tab="cli"
          onClick={() => setShowcaseMode("cli")}
        >
          {t(["CLI 工作台", "CLI Workbench"])}
        </Button>
        <Button
          size="small"
          data-gallery-action="open-identity-launch"
          onClick={() => setIdentityLaunchOpen(true)}
        >
          {t(["预览启动身份弹窗", "Preview Launch Dialog"])}
        </Button>
        <Button
          size="small"
          data-gallery-action="open-combo-launch"
          onClick={() => setComboDialogOpen(true)}
        >
          {t(["预览组合快捷启动", "Preview Combo Launch"])}
        </Button>
        <Button
          size="small"
          data-gallery-action="open-handoff-launch"
          onClick={() => setHandoffDialogOpen(true)}
        >
          {t(["预览历史续接边界", "Preview Handoff Boundary"])}
        </Button>
        <Button
          size="small"
          data-gallery-action="open-quick-derive"
          onClick={() => setQuickDeriveOpen(true)}
        >
          {t(["预览快速派生弹窗", "Preview Quick Derive"])}
        </Button>
      </div>
      <div className="gallery-workbench">
        {showcaseMode === "identities" ? (
          <IdentityWorkbench
            surface={surface}
            initialRef={{ harness: "codex" }}
            refreshKey={workbenchRefreshKey}
            onLaunched={(res) => handleLaunched(res, true)}
            onOpenPublish={(item) => setPublishTarget(item)}
          />
        ) : (
          <CliWorkbench surface="host" active onOpenIdentities={() => setShowcaseMode("identities")} />
        )}
      </div>
      <IdentityQuickLaunchDialog
        mode="identity"
        open={identityLaunchOpen}
        defaultCwd="/Users/demo/project"
        onClose={() => setIdentityLaunchOpen(false)}
        onLaunched={(res) => handleLaunched(res)}
      />
      <IdentityQuickLaunchDialog
        mode="combination"
        combinationId="ui-polish-kit"
        combinationName="UI Polish Kit"
        open={comboDialogOpen}
        defaultCwd="/Users/demo/project"
        onClose={() => setComboDialogOpen(false)}
        onLaunched={(res) => handleLaunched(res)}
      />
      <IdentityQuickLaunchDialog
        mode="handoff"
        identity={{ harness: "gemini" }}
        targetId="gemini-cli"
        nativeSessionId="hist-gemini-01"
        open={handoffDialogOpen}
        defaultCwd="/Users/demo/project"
        onClose={() => setHandoffDialogOpen(false)}
        onLaunched={(res) => handleLaunched(res)}
      />
      <QuickDeriveIdentityDialog
        open={quickDeriveOpen}
        onClose={() => setQuickDeriveOpen(false)}
        onCreated={(created) => {
          setWorkbenchRefreshKey((n) => n + 1);
          notify(
            t([
              `已快速派生身份「${created.name}」${created.contextWindowTokens ? `（上下文 ${created.contextWindowTokens.toLocaleString("en-US")}）` : ""}`,
              `Derived identity "${created.name}"${created.contextWindowTokens ? ` (context ${created.contextWindowTokens.toLocaleString("en-US")})` : ""}`,
            ]),
          );
        }}
      />
      <PublishCategoryDialog
        open={Boolean(publishTarget)}
        onClose={() => setPublishTarget(null)}
        itemTitle={publishTarget?.name ?? ""}
        itemKindLabel={t(["身份模板", "Identity Template"])}
        strippedItems={[
          t(["我的标签（userTags）", "Private local tags (userTags)"]),
          t(["本机模型网关与官方账号绑定（gateway / accountId）", "Local gateway & account binding"]),
        ]}
        onConfirm={handleConfirmPublish}
      />
    </UiBridgeProvider>
  );
}
