import {
  EVALUATION_CAPABILITY,
  MARKET_CAPABILITY,
  MARKET_PLUGIN_ID,
  isEvaluationFeatureEnabled,
  isHistorianFeatureEnabled,
  isValidHikooId,
  normalizeLegacyBookmarkPageId,
  normalizeScenarioRef,
  SHELL_BOOKMARK_PAGE_IDS,
  type QuickSwitchShortcut,
  type SendShortcut,
  type ShellBookmarkPageId,
  type ShellFocusPayload,
  type ShellMainSection,
  type StartupLanding,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";

export type { QuickSwitchShortcut, SendShortcut, ShellBookmarkPageId, ShellFocusPayload, StartupLanding };
export type MainAppSection = ShellMainSection;

export type DesktopUpdateInstallFormat = "deb" | "tar.gz" | "appimage" | (string & {});

export type DesktopBuildTrustReason =
  | "official"
  | "unpackaged"
  | "ephemeral-key"
  | "missing-key"
  | "third-party-key"
  | "macos-signature-untrusted";

export interface DesktopBuildTrust {
  reason: DesktopBuildTrustReason;
  repositoryUrl: string;
  releasesUrl: string;
}

export interface DesktopUpdateRelease {
  version: string;
  downloadUrl: string;
  githubReleaseUrl?: string;
  sha256: string;
  fileSize?: number;
  minSupportedVersion?: string;
  notesMd?: string;
}

export interface DesktopUpdateStatus {
  currentVersion: string;
  channel: "stable" | "beta";
  os: string;
  arch: string;
  downloadPageUrl: string;
  status: "idle" | "checking" | "up-to-date" | "update-available" | "update-required" | "unavailable" | "error";
  latest?: DesktopUpdateRelease;
  minSupportedVersion?: string;
  checkedAt?: string;
  error?: string;
  downloadState: "idle" | "downloading" | "verified" | "error";
  downloadedBytes: number;
  totalBytes: number;
  downloadedPath?: string;
  verifiedSha256?: string;
  downloadError?: string;
  installState?: "idle" | "installing" | "error";
  installError?: string;
  canAutoInstall?: boolean;
  installFormat?: DesktopUpdateInstallFormat;
  manualChannelUpgradeOnly?: boolean;
  buildTrust?: DesktopBuildTrust;
}

export interface ToolEntry {
  id: string;
  title: string;
  version?: string;
  description?: string;
  capabilities?: string[];
  modes?: ("standalone" | "embedded")[];
  embeddedUrl?: string;
}

export interface ResourceItem {
  kind: "skill" | "mcp" | "combination" | "harness" | "identity" | "workspace" | "gateway";
  id: string;
  name?: string;
  label?: string;
  entryKind?: string;
  targetId?: string;
  nativeExtensions?: boolean;
  harness?: string;
  accountId?: string;
  accountPool?: boolean;
  description?: string;
  digest?: string;
  entryPath?: string;
  rootPath?: string;
}

export interface ReleaseSignature {
  pluginId: string;
  version: string;
  target: string;
  sha256: string;
  signature: string;
}

export type PluginPublisherKind = "official" | "trusted" | "untrusted";
export type PluginSignatureStatus = "verified" | "bundled" | "unrecorded" | "untrusted-key" | "invalid";
export type PluginLifecycleViewState =
  | "registered"
  | "starting"
  | "running"
  | "stopped"
  | "disabled"
  | "disabled-revoked"
  | "error"
  | "load-error"
  | "available";

export interface PluginVersionRecord {
  version: string;
  target: string;
  sha256: string;
  compatible: boolean;
  active: boolean;
}

export interface MarketRecoveryCandidate {
  kind: "rollback" | "bundled";
  version: string;
  target?: string;
}

export interface PluginInventoryItem {
  id: string;
  name: string;
  kind?: "capability" | "harness-adapter" | "ui" | "composite";
  description?: string;
  capabilities?: string[];
  source: "installed" | "bundled" | "available";
  publisher: PluginPublisherKind;
  enabled?: boolean;
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  signatureStatus: PluginSignatureStatus;
  state: PluginLifecycleViewState;
  error?: string;
  versions: PluginVersionRecord[];
  marketRecovery?: MarketRecoveryCandidate;
}

export interface TrustedPublisherRecord {
  pluginId: string;
  fingerprint: string;
}

export interface PluginInventory {
  officialKeyConfigured: boolean;
  officialKeyTrusted?: boolean;
  officialKeyFingerprint?: string;
  platformTarget: string;
  plugins: PluginInventoryItem[];
  trustedPublishers: TrustedPublisherRecord[];
}

export interface MainSectionNavPayload {
  section: MainAppSection;
  workspaceId?: string;
  secretaryId?: string;
}

export type ShellSlotKind =
  | "main-section"
  | "plugin"
  | "builtin-evaluation-coming-soon"
  | "builtin-feedback"
  | "builtin-settings";

export interface ShellBookmarkSlot {
  readonly pageId: ShellBookmarkPageId;
  readonly kind: ShellSlotKind;
  readonly pluginId?: string;
  readonly capability?: string;
  readonly section?: MainAppSection;
  readonly viewParam?: string;
  readonly standaloneTarget?: string;
  readonly canStandalone: boolean;
  readonly emblemId: string;
  readonly sigil: string;
  readonly icon: string;
  readonly tone: "seal" | "gold" | "ink";
  readonly hasTileTitle?: boolean;
}

export const MAIN_APP_PLUGIN_ID = "hikoo.as-ai-has-written" as const;
export const MAIN_APP_VIEW_ID = "plugin-hikoo-as-ai-has-written" as const;

const SLOT_DEFS: Readonly<Record<ShellBookmarkPageId, Omit<ShellBookmarkSlot, "pageId">>> = {
  "written-chat": {
    kind: "main-section",
    pluginId: MAIN_APP_PLUGIN_ID,
    section: "chat",
    canStandalone: false,
    emblemId: "written-chat",
    sigil: "书",
    icon: "chat",
    tone: "gold",
  },
  "written-secretary": {
    kind: "main-section",
    pluginId: MAIN_APP_PLUGIN_ID,
    section: "secretary",
    canStandalone: false,
    emblemId: "written-secretary",
    sigil: "秘",
    icon: "secretary",
    tone: "gold",
  },
  "written-groups": {
    kind: "main-section",
    pluginId: MAIN_APP_PLUGIN_ID,
    section: "groups",
    canStandalone: false,
    emblemId: "written-groups",
    sigil: "组",
    icon: "groups",
    tone: "seal",
  },
  "plugin-hikoo-library-of-ai": {
    kind: "plugin",
    pluginId: "hikoo.library-of-ai",
    standaloneTarget: "hikoo.library-of-ai",
    canStandalone: true,
    emblemId: "hikoo.library-of-ai",
    sigil: "馆",
    icon: "library",
    tone: "seal",
  },
  "plugin-hikoo-echoes-of-ai": {
    kind: "plugin",
    pluginId: "hikoo.echoes-of-ai",
    standaloneTarget: "hikoo.echoes-of-ai",
    canStandalone: true,
    emblemId: "hikoo.echoes-of-ai",
    sigil: "响",
    icon: "book-mark",
    tone: "ink",
  },
  "plugin-hikoo-path-of-ai": {
    kind: "plugin",
    pluginId: "hikoo.path-of-ai",
    standaloneTarget: "hikoo.path-of-ai",
    canStandalone: true,
    emblemId: "hikoo.path-of-ai",
    sigil: "命",
    icon: "compass",
    tone: "seal",
  },
  "written-templates": {
    kind: "main-section",
    pluginId: MAIN_APP_PLUGIN_ID,
    section: "templates",
    canStandalone: false,
    emblemId: "written-templates",
    sigil: "模",
    icon: "templates",
    tone: "ink",
  },
  "plugin-hikoo-gate-of-ai": {
    kind: "plugin",
    pluginId: "hikoo.gate-of-ai",
    standaloneTarget: "hikoo.gate-of-ai",
    canStandalone: true,
    emblemId: "hikoo.gate-of-ai",
    sigil: "径",
    icon: "gateway",
    tone: "gold",
  },
  "plugin-hikoo-hand-of-ai": {
    kind: "plugin",
    pluginId: "hikoo.hand-of-ai",
    standaloneTarget: "hikoo.hand-of-ai",
    canStandalone: true,
    emblemId: "hikoo.hand-of-ai",
    sigil: "手",
    icon: "layers",
    tone: "ink",
  },
  market: {
    kind: "plugin",
    capability: MARKET_CAPABILITY,
    viewParam: "market",
    canStandalone: false,
    emblemId: "market",
    sigil: "市",
    icon: "market",
    tone: "gold",
  },
  "written-usage": {
    kind: "main-section",
    pluginId: MAIN_APP_PLUGIN_ID,
    section: "usage",
    canStandalone: false,
    emblemId: "written-usage",
    sigil: "量",
    icon: "activity",
    tone: "gold",
  },
  "written-historian": {
    kind: "main-section",
    pluginId: MAIN_APP_PLUGIN_ID,
    section: "historian",
    canStandalone: false,
    emblemId: "written-historian",
    sigil: "知",
    icon: "historian",
    tone: "seal",
  },
  evaluation: {
    kind: isEvaluationFeatureEnabled() ? "plugin" : "builtin-evaluation-coming-soon",
    capability: EVALUATION_CAPABILITY,
    viewParam: "evaluation",
    canStandalone: false,
    emblemId: "evaluation",
    sigil: "评",
    icon: "evaluation",
    tone: "seal",
  },
  feedback: {
    kind: "builtin-feedback",
    canStandalone: false,
    emblemId: "feedback",
    sigil: "馈",
    icon: "feedback",
    tone: "seal",
  },
  settings: {
    kind: "builtin-settings",
    canStandalone: false,
    emblemId: "settings",
    sigil: "设",
    icon: "sliders",
    tone: "ink",
  },
};

/**
 * Single-source 15 outer bookmark & catalog slots derived directly from `SHELL_BOOKMARK_PAGE_IDS`.
 * 13 destination bookmarks (#1–#13, including independent `market` and `evaluation` slots) plus `feedback` (#14) and `settings` (#15).
 */
export const SHELL_SLOTS: readonly ShellBookmarkSlot[] = Object.freeze(
  SHELL_BOOKMARK_PAGE_IDS.map((pageId) => Object.freeze({ pageId, ...SLOT_DEFS[pageId] })),
);

export const SHELL_SLOTS_BY_ID: ReadonlyMap<string, ShellBookmarkSlot> = new Map(
  SHELL_SLOTS.map((slot) => [slot.pageId, slot]),
);

export function slotRailLabel(slot: ShellBookmarkSlot): string {
  return tr(`sky.slot.${slot.pageId}.rail`, slot.pageId);
}

export function slotTitle(slot: ShellBookmarkSlot): string {
  return tr(`sky.slot.${slot.pageId}.title`, slot.pageId);
}

export function slotTileTitle(slot: ShellBookmarkSlot): string {
  return slot.hasTileTitle
    ? tr(`sky.slot.${slot.pageId}.tileTitle`, slotTitle(slot))
    : slotTitle(slot);
}

export function slotSubtitle(slot: ShellBookmarkSlot): string {
  return tr(`sky.slot.${slot.pageId}.sub`, "");
}

export function slotFullTitle(slot: ShellBookmarkSlot): string {
  return tr(`sky.slot.${slot.pageId}.full`, slotTitle(slot));
}

export function slotDescription(slot: ShellBookmarkSlot): string {
  return tr(`sky.slot.${slot.pageId}.desc`, "");
}

export function isZhLocale(locale?: string): boolean {
  return !locale || locale.toLowerCase().startsWith("zh");
}

export function coreCall<T = unknown>(
  bridge: UiBridge,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return bridge.invoke<T>("throne.call", { pluginId: "vortex.core", method, params });
}

export function slotForPageId(pageId: string): ShellBookmarkSlot | undefined {
  return SHELL_SLOTS_BY_ID.get(pageId);
}

export function pageIdForMainSection(section: MainAppSection): string {
  return `written-${section}`;
}

export function normalizeFocusPayload(raw: unknown): ShellFocusPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const rawSection: MainAppSection | undefined =
    input.section === "chat" ||
    input.section === "secretary" ||
    input.section === "groups" ||
    input.section === "templates" ||
    input.section === "historian" ||
    input.section === "usage"
      ? input.section
      : undefined;
  const opt = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const rawPageId = opt(input.pageId);
  const rawTab = opt(input.tab);
  const legacySettingsPlugins = rawPageId === "settings" && rawTab === "plugins";
  const legacyCliWorkbench = rawPageId === "cli-workbench";
  const tab = legacySettingsPlugins ? "installed" : rawTab ?? (legacyCliWorkbench ? "cli-groups" : undefined);
  const legacyMarketEval =
    rawPageId === "market" && (rawTab === "evaluate" || rawTab === "evaluation" || rawTab === "scenarios");
  const legacyPathEval = rawPageId === "plugin-hikoo-path-of-ai" && rawTab === "evaluate";
  const legacyPathPublish = rawPageId === "plugin-hikoo-path-of-ai" && rawTab === "publish";
  const mappedPageId = legacySettingsPlugins
    ? "market"
    : legacyCliWorkbench
      ? "written-chat"
      : legacyMarketEval || legacyPathEval
        ? "evaluation"
        : legacyPathPublish
          ? "market"
          : normalizeLegacyBookmarkPageId(rawPageId);
  const targetPageId = mappedPageId || (rawSection ? pageIdForMainSection(rawSection) : undefined);
  if (!targetPageId) return null;
  const slot = slotForPageId(targetPageId);
  if (!slot) return null;
  const section = slot.kind === "main-section" ? slot.section : undefined;
  if (rawSection && section && rawSection !== section) return null;
  const workspaceId = opt(input.workspaceId);
  const secretaryId = opt(input.secretaryId);
  const itemId = opt(input.itemId);
  const intentId = opt(input.intentId);
  const intentVersion = opt(input.intentVersion);
  const intentCommit = opt(input.intentCommit);
  const action = opt(input.action);
  const rawReturnPageId = opt(input.returnPageId);
  const migratedReturnPageId = normalizeLegacyBookmarkPageId(rawReturnPageId);
  const normalizedReturnPageId =
    migratedReturnPageId === "evaluation" || (rawReturnPageId === "cli-workbench" && migratedReturnPageId === "written-chat")
      ? migratedReturnPageId
      : rawReturnPageId;
  const returnPageId = normalizedReturnPageId
    ? SHELL_BOOKMARK_PAGE_IDS.find((id) => id === normalizedReturnPageId)
    : undefined;
  const companionScenarioRef = normalizeScenarioRef(input.companionScenarioRef);
  const rawSelectedHarnessId = opt(input.selectedHarnessId);
  const selectedHarnessId =
    rawSelectedHarnessId && isValidHikooId(rawSelectedHarnessId) ? rawSelectedHarnessId : undefined;
  const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
  const cwd =
    rawCwd && rawCwd.length <= 1024 && !/[\x00-\x1f\x7f-\x9f]/.test(rawCwd) ? rawCwd : undefined;
  const firstTask =
    typeof input.firstTask === "string" && input.firstTask.trim() && input.firstTask.length <= 2000
      ? input.firstTask.trim()
      : undefined;
  const quickSwitchIndex =
    slot.pageId === "written-chat" &&
    typeof input.quickSwitchIndex === "number" &&
    Number.isInteger(input.quickSwitchIndex) &&
    input.quickSwitchIndex >= 1 &&
    input.quickSwitchIndex <= 9
      ? input.quickSwitchIndex
      : undefined;
  return {
    pageId: slot.pageId,
    ...(section ? { section } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(secretaryId ? { secretaryId } : {}),
    ...(tab ? { tab } : {}),
    ...(itemId ? { itemId } : {}),
    ...(intentId ? { intentId } : {}),
    ...(intentVersion ? { intentVersion } : {}),
    ...(intentCommit ? { intentCommit } : {}),
    ...(action ? { action } : {}),
    ...(returnPageId ? { returnPageId } : {}),
    ...(companionScenarioRef ? { companionScenarioRef } : {}),
    ...(selectedHarnessId ? { selectedHarnessId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(firstTask ? { firstTask } : {}),
    ...(quickSwitchIndex !== undefined ? { quickSwitchIndex } : {}),
  };
}

export function isMainSectionPageId(pageId: string): boolean {
  return slotForPageId(pageId)?.kind === "main-section";
}

export function isBuiltinSlot(slot: Pick<ShellBookmarkSlot, "kind">): boolean {
  return (
    slot.kind === "builtin-evaluation-coming-soon" ||
    slot.kind === "builtin-feedback" ||
    slot.kind === "builtin-settings"
  );
}

export function viewIdForPageId(pageId: string): string {
  const slot = slotForPageId(pageId);
  if (slot?.kind === "main-section") return MAIN_APP_VIEW_ID;
  return pageId;
}

export function toolForSlot(tools: readonly ToolEntry[], slot: ShellBookmarkSlot): ToolEntry | undefined {
  if (isBuiltinSlot(slot)) return undefined;
  if (slot.capability) {
    const matched = tools.find((tool) => tool.capabilities?.includes(slot.capability!));
    if (matched) return matched;
  }
  if (!slot.pluginId) return undefined;
  return tools.find((tool) => tool.id === slot.pluginId);
}

export function isSlotInstalled(slot: ShellBookmarkSlot, tools: readonly ToolEntry[]): boolean {
  if (isBuiltinSlot(slot)) return true;
  const tool = toolForSlot(tools, slot);
  return Boolean(tool?.embeddedUrl);
}

export function isSlotComingSoon(slot: Pick<ShellBookmarkSlot, "pageId" | "kind">): boolean {
  if (slot.pageId === "written-historian") return !isHistorianFeatureEnabled();
  if (slot.pageId === "evaluation") return slot.kind === "builtin-evaluation-coming-soon" || !isEvaluationFeatureEnabled();
  return false;
}

export function fullPageTitle(pageId: string): string {
  if (pageId === "catalog") return tr("sky.chrome.catalogTitle", "书阁目录");
  const slot = slotForPageId(pageId);
  if (slot) return slotFullTitle(slot);
  return tr("sky.chrome.defaultTitle", "如AI所书");
}

export function hasPluginIssue(item: PluginInventoryItem): boolean {
  if (item.source === "available") return false;
  return (
    item.state === "load-error" ||
    item.state === "error" ||
    item.state === "disabled-revoked" ||
    item.signatureStatus === "invalid" ||
    item.signatureStatus === "untrusted-key"
  );
}

/**
 * Resolves which Market tab/item to open for a plugin ID:
 * - Installed plugins (e.g. disabled or load-error) open in Installed so the user can enable or repair them.
 * - Uninstalled bundled (`source === "available"`) or absent plugins open in Discover with item focus for manual install.
 */
export function resolveMarketTargetForPlugin(
  pluginId: string | undefined,
  inventory: PluginInventory | null | undefined,
): { tab: "market" | "installed"; itemId?: string } {
  const id = typeof pluginId === "string" && pluginId.trim() ? pluginId.trim() : undefined;
  if (!id) return { tab: "installed" };
  const row = inventory?.plugins.find((item) => item.id === id);
  if (row && row.source !== "available") {
    return { tab: "installed", itemId: id };
  }
  return { tab: "market", itemId: id };
}

export interface MarketRecoveryPlan {
  kind: "rollback" | "bundled-downgrade" | "bundled";
  currentVersion?: string;
  targetVersion?: string;
  target?: string;
}

export function resolveMarketRecoveryPlan(marketPlugin?: PluginInventoryItem): MarketRecoveryPlan {
  const candidate = marketPlugin?.marketRecovery;
  if (candidate?.kind === "rollback" && candidate.version) {
    return {
      kind: "rollback",
      currentVersion: marketPlugin?.activeVersion,
      targetVersion: candidate.version,
      ...(candidate.target ? { target: candidate.target } : {}),
    };
  }
  if (candidate?.kind === "bundled" && candidate.version) {
    return {
      kind: "bundled-downgrade",
      currentVersion: marketPlugin?.activeVersion,
      targetVersion: candidate.version,
      ...(candidate.target ? { target: candidate.target } : {}),
    };
  }
  return {
    kind: "bundled",
    ...(marketPlugin?.activeVersion ? { currentVersion: marketPlugin.activeVersion } : {}),
  };
}

export function buildMarketRecoveryRpc(plan: MarketRecoveryPlan): {
  method: "throne.plugins.rollback" | "throne.plugins.installBundled";
  params: Record<string, unknown>;
} {
  if (plan.kind === "rollback" && plan.targetVersion) {
    return {
      method: "throne.plugins.rollback",
      params: {
        id: MARKET_PLUGIN_ID,
        version: plan.targetVersion,
        ...(plan.target ? { target: plan.target } : {}),
      },
    };
  }
  if (plan.kind === "bundled-downgrade") {
    return {
      method: "throne.plugins.installBundled",
      params: { id: MARKET_PLUGIN_ID, allowRecoveryDowngrade: true },
    };
  }
  return {
    method: "throne.plugins.installBundled",
    params: { id: MARKET_PLUGIN_ID },
  };
}

export interface WorkbenchCliSessionSummary {
  runningCount: number;
  awaitingCount: number;
  errorExitedCount: number;
  attentionCount: number;
}

export function summarizeWorkbenchCliSessions(
  sessions: readonly {
    status: string;
    activity?: string;
    exitCode?: number | null;
    signal?: string | null;
  }[],
): WorkbenchCliSessionSummary {
  let runningCount = 0;
  let awaitingCount = 0;
  let errorExitedCount = 0;
  for (const session of sessions) {
    if (session.status === "running") {
      runningCount += 1;
      if (session.activity === "awaiting-input") awaitingCount += 1;
    } else if (session.status === "exited") {
      const hasErrorExit =
        (typeof session.exitCode === "number" && session.exitCode !== 0) ||
        Boolean(session.signal);
      if (hasErrorExit) errorExitedCount += 1;
    }
  }
  return {
    runningCount,
    awaitingCount,
    errorExitedCount,
    attentionCount: awaitingCount + errorExitedCount,
  };
}
