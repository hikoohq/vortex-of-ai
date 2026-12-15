import {
  EVALUATION_CAPABILITY,
  MARKET_CAPABILITY,
  isEvaluationFeatureEnabled,
  isValidHikooId,
  normalizeLegacyBookmarkPageId,
  normalizeScenarioRef,
  SHELL_BOOKMARK_PAGE_IDS,
  type SendShortcut,
  type ShellBookmarkPageId,
  type ShellFocusPayload,
  type ShellMainSection,
  type StartupLanding,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";

export type { SendShortcut, ShellBookmarkPageId, ShellFocusPayload, StartupLanding };
export type MainAppSection = ShellMainSection;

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
  targetId?: string;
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
}

export interface TrustedPublisherRecord {
  pluginId: string;
  fingerprint: string;
}

export interface PluginInventory {
  officialKeyConfigured: boolean;
  officialKeyFingerprint?: string;
  platformTarget: string;
  plugins: PluginInventoryItem[];
  trustedPublishers: TrustedPublisherRecord[];
}

export type PluginVerifyAction = "install" | "upgrade" | "reinstall" | "downgrade-blocked";
export type PluginVerifyTrustStatus = "official" | "trusted" | "untrusted" | "official-key-missing";
export type PluginVerifyDigestStatus = "matched" | "mismatch" | "pending-download" | "unreadable" | "skipped";

export interface PluginVerifyResult {
  ok: boolean;
  sourceKind: "local" | "https" | "invalid";
  sourceValid: boolean;
  sourceError?: string;
  signatureSource?: "inline" | "file" | "sibling";
  signaturePath?: string;
  signatureMissing?: boolean;
  signatureError?: string;
  signature?: ReleaseSignature;
  targetCompatible?: boolean;
  action?: PluginVerifyAction;
  activeVersion?: string;
  trustStatus?: PluginVerifyTrustStatus;
  publisherFingerprint?: string;
  signatureValid?: boolean;
  digestStatus: PluginVerifyDigestStatus;
  actualSha256?: string;
  digestError?: string;
  isOfficial?: boolean;
  reasons: string[];
}

export interface MainSectionNavPayload {
  section: MainAppSection;
  workspaceId?: string;
  secretaryId?: string;
}

export type ShellSlotKind =
  | "main-section"
  | "plugin"
  | "builtin-cli-workbench"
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
  "cli-workbench": {
    kind: "builtin-cli-workbench",
    canStandalone: false,
    emblemId: "cli-workbench",
    sigil: "台",
    icon: "terminal",
    tone: "gold",
    hasTileTitle: true,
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
 * Single-source 16 outer bookmark & catalog slots derived directly from `SHELL_BOOKMARK_PAGE_IDS`.
 * 14 destination bookmarks (#1–#14, including independent `market` and `evaluation` slots) plus `feedback` (#15) and `settings` (#16).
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
  const tab = opt(input.tab);
  const legacyMarketEval =
    rawPageId === "market" && (tab === "evaluate" || tab === "evaluation" || tab === "scenarios");
  const legacyPathEval = rawPageId === "plugin-hikoo-path-of-ai" && tab === "evaluate";
  const legacyPathPublish = rawPageId === "plugin-hikoo-path-of-ai" && tab === "publish";
  const mappedPageId = legacyMarketEval || legacyPathEval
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
  const normalizedReturnPageId = migratedReturnPageId === "evaluation" ? migratedReturnPageId : rawReturnPageId;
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
  };
}

export function isMainSectionPageId(pageId: string): boolean {
  return slotForPageId(pageId)?.kind === "main-section";
}

export function isBuiltinSlot(slot: Pick<ShellBookmarkSlot, "kind">): boolean {
  return (
    slot.kind === "builtin-cli-workbench" ||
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

export function fullPageTitle(pageId: string): string {
  if (pageId === "catalog") return tr("sky.chrome.catalogTitle", "书阁目录");
  const slot = slotForPageId(pageId);
  if (slot) return slotFullTitle(slot);
  return tr("sky.chrome.defaultTitle", "如AI所书");
}

export function formatFingerprint(hex?: string): string {
  if (!hex) return "—";
  const clean = hex.trim().toUpperCase();
  return clean.match(/.{1,4}/g)?.join(":") ?? clean;
}

export function shortSha(sha?: string): string {
  return sha ? `${sha.slice(0, 12)}…` : "—";
}

export function hasPluginIssue(item: PluginInventoryItem): boolean {
  return (
    item.state === "load-error" ||
    item.state === "error" ||
    item.signatureStatus === "invalid" ||
    item.signatureStatus === "untrusted-key"
  );
}

/** A channel plugin is whatever provides `channel.provider`; the ID prefix only covers older daemons. */
export function isChannelPlugin(item: Pick<PluginInventoryItem, "id" | "capabilities">): boolean {
  return item.capabilities?.includes("channel.provider") ?? item.id.startsWith("hikoo.channel-");
}

export function pluginDisplayName(item: PluginInventoryItem): string {
  return tr(`sky.plugin.${item.id}`, item.name || item.id);
}
