import { invalidArgument } from "./errors.js";
import { isValidPluginId } from "./plugin.js";
import type { ScenarioRef } from "./platform.js";
import type { BoundHostProfile, ConnectionTier, MutualPairingResult } from "./remote-node.js";
import {
  DEFAULT_QUOTA_FORECAST_LOOKBACK, isQuotaForecastLookback, isQuotaForecastWindowPolicy,
  type QuotaForecastLookback, type QuotaForecastWindowPolicy,
} from "./quota-forecast.js";
import { EXTERNAL_TERMINAL_APP_IDS, type DefaultTerminalApp } from "./terminal.js";

export const VORTEX_BRIDGE_GLOBAL = "__vortexShell" as const;

export function parseExternalHttpUrl(raw: unknown): string {
  const invalid = () => invalidArgument("Expected an HTTP or HTTPS URL without credentials.");
  const maxLength = 4096;
  if (typeof raw !== "string") throw invalid();
  const trimmed = raw.trim();
  if (trimmed.length > maxLength || /[\s\p{Cc}]/u.test(trimmed) || !/^https?:\/\/[^/\\?#]/i.test(trimmed)) throw invalid();
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw invalid(); }
  const href = parsed.href;
  if (href.length > maxLength || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname ||
      parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/i.test(trimmed)) throw invalid();
  return href;
}

export type ThemeMode = "day" | "night" | "system";
export type ResolvedTheme = "day" | "night";
export type DensityMode = "compact" | "comfortable";
/** Discrete page-zoom steps (maps onto Electron `webContents.setZoomFactor`). */
export const UI_ZOOM_LEVELS = Object.freeze([0.85, 0.9, 1, 1.1, 1.25, 1.5] as const);
export type UiZoomLevel = (typeof UI_ZOOM_LEVELS)[number];
export const DEFAULT_UI_ZOOM: UiZoomLevel = 1;
export type UiZoomAction = "in" | "out" | "reset";
export function sanitizeUiZoom(value: unknown, fallback: number = DEFAULT_UI_ZOOM): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return UI_ZOOM_LEVELS.find(level => Math.abs(level - value) < 1e-6) ?? fallback;
}
/** Steps to an adjacent zoom preset; never wraps past the ends. `reset` returns 100%. */
export function stepUiZoom(current: unknown, action: UiZoomAction): UiZoomLevel {
  const zoom = sanitizeUiZoom(current);
  if (action === "reset") return DEFAULT_UI_ZOOM;
  const index = UI_ZOOM_LEVELS.indexOf(zoom as UiZoomLevel);
  const next = action === "in" ? index + 1 : index - 1;
  return UI_ZOOM_LEVELS[Math.max(0, Math.min(UI_ZOOM_LEVELS.length - 1, next))] ?? DEFAULT_UI_ZOOM;
}
export type MotionPreference = "system" | "reduced";
export type ViewportTier = "mobile" | "tablet" | "desktop";
export type StartupLanding = "catalog" | "written-chat" | "last";
export type SendShortcut = "enter" | "mod-enter";
export type QuickSwitchShortcut = "default" | "alt" | "ctrl" | "off";
export type TabTransitionMode = "partition" | "focusEdge" | "none";
export type WindowFrameMode = "book" | "borderless";

export type RuntimeLocation = "local" | "remote";
export type ShellContainerKind = "electron" | "web" | "capacitor";

export interface RuntimeTargetSnapshot {
  readonly kind: RuntimeLocation;
  readonly hostId: string;
  readonly hostAlias: string;
  readonly platform: string;
  readonly homeDir?: string;
  readonly hikooHome?: string;
  readonly status: "connected" | "probing" | "offline" | "revoked";
  readonly tier?: ConnectionTier;
  readonly lastOnlineAt?: string;
  readonly errorCode?: string;
  readonly remoteVersion?: string;
  readonly localVersion?: string;
  readonly remoteFeatures?: string[];
}

export interface ShellCapabilities {
  readonly container: ShellContainerKind;
  readonly runtimeLocation: RuntimeLocation;
  readonly nativeFileDialog: boolean;
  readonly nativeDirectoryTarget: boolean;
  readonly nativeWindowControls: boolean;
  readonly nativePreviewView: boolean;
  readonly powerSaveBlocker: boolean;
}

export const SHELL_RUNTIME_CHANGED_EVENT = "shell.runtime.changed";
export const SHELL_NODE_EVENT = "shell.node.event";
export const MAX_SELECTED_RUNTIME_NODES = 8;

export type MultiNodeViewMode = "merged" | "overview";

export interface ShellNodeEvent {
  nodeId: string;
  topic: string;
  payload: unknown;
}

export interface ShellRuntimeChanged {
  activeTarget: RuntimeTargetSnapshot;
  capabilities: ShellCapabilities;
  selectedNodeIds?: string[];
  selectedTargets?: RuntimeTargetSnapshot[];
  multiViewMode?: MultiNodeViewMode;
}

export interface ShellRuntimeState extends ShellRuntimeChanged {
  boundNodes: BoundHostProfile[];
  selectedNodeIds: string[];
  selectedTargets: RuntimeTargetSnapshot[];
  multiViewMode: MultiNodeViewMode;
}

export interface ShellRuntimePairResult extends ShellRuntimeState {
  mutualResult: MutualPairingResult;
}

export function resolveNodeColorSlot(nodeId: string, boundNodes?: readonly BoundHostProfile[]): number {
  if (nodeId === "local") return 0;
  if (boundNodes) {
    const ordered = [...boundNodes].sort((a, b) =>
      a.pairedAt.localeCompare(b.pairedAt) || a.hostId.localeCompare(b.hostId));
    const index = ordered.findIndex(node => node.hostId === nodeId);
    if (index >= 0) return 1 + index % 5;
  }
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(nodeId)) hash = Math.imul(hash ^ byte, 0x01000193);
  return 1 + (hash >>> 0) % 5;
}

export type ShellMainSection = "chat" | "secretary" | "groups" | "templates" | "historian" | "usage";
export const SHELL_BOOKMARK_PAGE_IDS = [
  "written-chat", "written-secretary", "written-groups",
  "plugin-hikoo-library-of-ai", "plugin-hikoo-echoes-of-ai",
  "written-usage", "plugin-hikoo-gate-of-ai", "plugin-hikoo-path-of-ai",
  "written-templates", "plugin-hikoo-hand-of-ai",
  "market",
  "written-historian", "evaluation",
  "feedback", "settings",
] as const;
export type ShellBookmarkPageId = (typeof SHELL_BOOKMARK_PAGE_IDS)[number];

export function normalizeLegacyBookmarkPageId(pageId: string | undefined): string | undefined {
  if (pageId === "cli-workbench") return "written-chat";
  if (pageId === "path-evaluation") return "evaluation";
  if (pageId === "harness" || pageId === "plugin-hikoohq-path") return "plugin-hikoo-path-of-ai";
  return pageId;
}

export const ONBOARDING_ACTIONS = ["write-code", "browse-templates", "new-secretary"] as const;
export type OnboardingAction = (typeof ONBOARDING_ACTIONS)[number];

export interface ShellNavigatePayload {
  pageId?: ShellBookmarkPageId;
  section?: ShellMainSection;
  workspaceId?: string;
  secretaryId?: string;
  tab?: string;
  itemId?: string;
  intentId?: string;
  intentVersion?: string;
  intentCommit?: string;
  action?: string;
  firstTask?: string;
  returnPageId?: ShellBookmarkPageId;
  selectedHarnessId?: string;
  cwd?: string;
  quickSwitchIndex?: number;
  /** Opaque L0 scenario reference attached after evaluation completes scenario sync/publish before template publish. */
  companionScenarioRef?: ScenarioRef;
}

export interface ShellFocusPayload extends ShellNavigatePayload {
  pageId: ShellBookmarkPageId;
}

export const HOST_MCP_STALE_EVENT = "hostMcp.stale.changed" as const;
export const HOST_PREFERENCES_CHANGED_EVENT = "host.preferences.changed" as const;
export const SHELL_MOBILE_DETAIL_CHANGED_EVENT = "shell.mobileDetail.changed" as const;
export const MARKET_CATALOG_REFRESHED_EVENT = "market.catalog.refreshed" as const;
export const SECRETARY_REPLY_COMPLETED_EVENT = "hikoo.as-ai-has-written.secretary.replyCompleted" as const;
export const FEEDBACK_PREFILL_EVENT = "feedback.prefill" as const;

export interface ShellMobileDetailState {
  active: boolean;
}

function notificationLine(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/[\s\p{Cc}]+/gu, " ").replace(/[\uD800-\uDFFF]/gu, "\uFFFD").trim()
    : "";
}

function truncateNotificationLine(line: string, maxUnits: number | undefined, fallbackLimit: number): string {
  const limit = typeof maxUnits === "number" && Number.isFinite(maxUnits) ? Math.max(0, Math.floor(maxUnits)) : fallbackLimit;
  if (line.length <= limit) return line;
  if (limit === 0) return "";
  let prefix = "";
  for (const point of line) {
    if (prefix.length + point.length >= limit) break;
    prefix += point;
  }
  return prefix.trimEnd() + "…";
}

export function formatSecretaryNotificationTitle(rawTitle: unknown, fallback: string, maxUnits?: number): string {
  return truncateNotificationLine(notificationLine(rawTitle) || notificationLine(fallback) || "Secretary", maxUnits, 80);
}

export function formatSecretaryNotificationBody(rawText: unknown, fallback: string, maxUnits?: number): string {
  if (typeof rawText === "string") {
    let fence: string | undefined;
    for (const rawLine of rawText.split(/\r\n?|\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      const marker = /^(\x60{3,}|~{3,})(.*)$/su.exec(line);
      if (marker && !fence) {
        fence = marker[1];
        continue;
      }
      if (marker && fence && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
        continue;
      }
      const text = fence ? line : line
        .replace(/^#{1,6}\s+|^>\s?/u, "")
        .replace(/^(?:[-*+]|\d+[.)])\s+|^[-*_]{3,}$/u, "")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
        .replace(/\x60+([^\x60]+)\x60+/gu, "$1")
        .replace(/(^|[^\p{L}\p{N}_])(\*\*|__|~~|\*|_)(?![\s*_~])(.+?)\2(?=$|[^\p{L}\p{N}_])/gu, "$1$3");
      const summary = notificationLine(text);
      if (summary) return truncateNotificationLine(summary, maxUnits, 100);
    }
  }
  return truncateNotificationLine(notificationLine(fallback) || "[Image/Attachment reply]", maxUnits, 100);
}

export type TranscriptLayout = "bubble" | "editorial";
export type BusySendMode = "queue" | "steer" | "interrupt";
export type AiContextBadgeIcon = "spark" | "bot" | "eye" | "brain" | "off";
export const DEFAULT_CHAT_IMAGE_LIMIT = 10;
export const MAX_CHAT_IMAGE_LIMIT = 20;

export function normalizeAiContextBadgeIcon(value: unknown, fallback: AiContextBadgeIcon = "spark"): AiContextBadgeIcon {
  return value === "spark" || value === "bot" || value === "eye" || value === "brain" || value === "off" ? value : fallback;
}

export function clampChatImageLimit(value: unknown, fallback = DEFAULT_CHAT_IMAGE_LIMIT): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.min(MAX_CHAT_IMAGE_LIMIT, Math.max(1, value)) : fallback;
}

export interface UiPreferences {
  locale: string;
  theme: ThemeMode;
  density: DensityMode;
  /** Global page zoom factor applied to the shell window, embedded plugin views and overlays. */
  uiZoom?: number;
  motion: MotionPreference;
  sound?: boolean;
  secretaryCompleteSound?: boolean;
  secretaryCompleteNotification?: boolean;
  secretaryNotifyOnlyWhenUnfocused?: boolean;
  secretaryNotifySkipAutoPatrol?: boolean;
  startupLanding?: StartupLanding;
  lastPageId?: string;
  sendShortcut?: SendShortcut;
  quickSwitchShortcut?: QuickSwitchShortcut;
  busySendMode?: BusySendMode;
  tabTransition?: TabTransitionMode;
  windowFrame?: WindowFrameMode;
  transcriptLayout?: TranscriptLayout;
  aiContextBadgeIcon?: AiContextBadgeIcon;
  chatImageLimit?: number;
  showEvalDistillActions?: boolean;
  showCommunityExecutablePlugins?: boolean;
  /** Reserved for five-key host snapshots. External secretaries authorize independently. */
  externalMcpEnabled?: boolean;
  preventSleepWhileRunning?: boolean;
  quotaAutoRefresh?: boolean;
  quotaForecastLookback?: QuotaForecastLookback;
  quotaForecastCapsuleVisible?: boolean;
  quotaForecastWindowPolicy?: QuotaForecastWindowPolicy;
  quotaForecastPinnedItemId?: string;
  quotaForecastDisabledItemIds?: string[];
  /**
   * Whether installing market content sends the anonymous install count (the item ID only). On unless
   * set to false; `HIKOO_DISABLE_INSTALL_PING=1` also turns it off.
   */
  marketInstallPing?: boolean;
  unofficialBuildReminder?: boolean;
  confirmBeforeSave?: boolean;
  feedbackOrb?: boolean;
  feedbackOrbBottomRatio?: number;
  defaultTerminalApp?: DefaultTerminalApp;
  defaultWorkspacesDir?: string;
}

export type ShellPreferences = UiPreferences;

export const HOST_RUNTIME_PREFERENCE_KEYS = Object.freeze([
  "chatImageLimit", "showCommunityExecutablePlugins", "externalMcpEnabled", "marketInstallPing", "defaultWorkspacesDir",
] as const satisfies readonly (keyof UiPreferences)[]);

export type HostRuntimePreferenceKey = typeof HOST_RUNTIME_PREFERENCE_KEYS[number];
export type ClientLocalPreferenceKey = Exclude<keyof UiPreferences, HostRuntimePreferenceKey>;

export const DEFAULT_UI_PREFERENCES: UiPreferences = Object.freeze({
  locale: "zh-CN",
  theme: "day",
  density: "compact",
  uiZoom: DEFAULT_UI_ZOOM,
  motion: "system",
  sound: false,
  secretaryCompleteSound: true,
  secretaryCompleteNotification: true,
  secretaryNotifyOnlyWhenUnfocused: true,
  secretaryNotifySkipAutoPatrol: true,
  startupLanding: "catalog",
  sendShortcut: "enter",
  quickSwitchShortcut: "default",
  busySendMode: "queue",
  tabTransition: "partition",
  windowFrame: "book",
  transcriptLayout: "bubble",
  aiContextBadgeIcon: "spark",
  chatImageLimit: DEFAULT_CHAT_IMAGE_LIMIT,
  showEvalDistillActions: false,
  showCommunityExecutablePlugins: false,
  externalMcpEnabled: false,
  preventSleepWhileRunning: false,
  quotaAutoRefresh: true,
  quotaForecastLookback: DEFAULT_QUOTA_FORECAST_LOOKBACK,
  quotaForecastCapsuleVisible: true,
  quotaForecastWindowPolicy: "auto",
  quotaForecastDisabledItemIds: [],
  marketInstallPing: true,
  unofficialBuildReminder: true,
  confirmBeforeSave: false,
  feedbackOrb: true,
  defaultTerminalApp: "cli-workbench",
});

const terminalAppIds = new Set<unknown>(["cli-workbench", "auto", ...EXTERNAL_TERMINAL_APP_IDS]);

function isDefaultTerminalApp(value: unknown): value is DefaultTerminalApp {
  return terminalAppIds.has(value);
}

export function resolveSystemLocale(raw?: string): "zh-CN" | "en" {
  return raw?.trim().toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function resolveQuickSwitchModifier(
  preference: QuickSwitchShortcut | undefined, isMac: boolean,
): "meta" | "alt" | "ctrl" | null {
  if (preference === "off") return null;
  if (preference === "alt" || preference === "ctrl") return preference;
  return isMac ? "meta" : "ctrl";
}

type UiPreferencesInput = Partial<Record<keyof UiPreferences, unknown>> | Record<string, unknown>;
type UnknownUiPreferenceValue = boolean | number | string | undefined;

const MAX_UNKNOWN_UI_PREFERENCES = 32;
const unknownUiPreferenceName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function isKnownUiPreferenceKey(key: string): key is keyof UiPreferences {
  return Object.hasOwn(DEFAULT_UI_PREFERENCES, key) ||
    key === "lastPageId" || key === "quotaForecastPinnedItemId" || key === "feedbackOrbBottomRatio" || key === "defaultWorkspacesDir";
}

function unknownUiPreferences(prefs: object | undefined): Record<string, UnknownUiPreferenceValue> {
  const result: Record<string, UnknownUiPreferenceValue> = {};
  if (!prefs) return result;
  const values = prefs as Record<string, unknown>;
  let count = 0;
  for (const key of Object.keys(prefs)) {
    if (isKnownUiPreferenceKey(key) || isHostRuntimePreferenceKey(key) ||
        key === "__proto__" || key === "constructor" || key === "prototype" || !unknownUiPreferenceName.test(key)) continue;
    const value = values[key];
    if (value === undefined || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && value.length <= 256 && !/\p{Cc}/u.test(value))) {
      result[key] = value;
      if (++count === MAX_UNKNOWN_UI_PREFERENCES) break;
    }
  }
  return result;
}

function unknownUiPreferencesEqual(a: UiPreferences, b: UiPreferences): boolean {
  const left = Object.entries(unknownUiPreferences(a));
  const right = unknownUiPreferences(b);
  return left.length === Object.keys(right).length &&
    left.every(([key, value]) => Object.hasOwn(right, key) && value === right[key]);
}

function sanitizeQuotaForecastItemId(value: unknown): string | undefined {
  if (typeof value !== "string" || /\p{Cc}/u.test(value)) return;
  const id = value.trim();
  if (id.length > 0 && id.length <= 200) return id;
}

function sanitizeQuotaForecastDisabledIds(values: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const value of values) {
    const id = sanitizeQuotaForecastItemId(value);
    if (id) ids.add(id);
    if (ids.size === 200) break;
  }
  return [...ids];
}

export function sanitizeUiPreferences(
  input: UiPreferencesInput | undefined,
  base: UiPreferences = DEFAULT_UI_PREFERENCES,
): UiPreferences {
  const locale =
    typeof input?.locale === "string" && input.locale.trim()
      ? input.locale.trim()
      : base.locale;
  const theme: ThemeMode =
    input?.theme === "day" || input?.theme === "night" || input?.theme === "system"
      ? input.theme
      : base.theme;
  const density: DensityMode =
    input?.density === "compact" || input?.density === "comfortable"
      ? input.density
      : base.density;
  const uiZoom = typeof input?.uiZoom === "number"
    ? sanitizeUiZoom(input.uiZoom, sanitizeUiZoom(base.uiZoom))
    : sanitizeUiZoom(base.uiZoom);
  const motion: MotionPreference =
    input?.motion === "system" || input?.motion === "reduced"
      ? input.motion
      : base.motion;
  const sound = typeof input?.sound === "boolean" ? input.sound : Boolean(base.sound);
  const secretaryCompleteSound = typeof input?.secretaryCompleteSound === "boolean"
    ? input.secretaryCompleteSound : base.secretaryCompleteSound !== false;
  const secretaryCompleteNotification = typeof input?.secretaryCompleteNotification === "boolean"
    ? input.secretaryCompleteNotification : base.secretaryCompleteNotification !== false;
  const secretaryNotifyOnlyWhenUnfocused = typeof input?.secretaryNotifyOnlyWhenUnfocused === "boolean"
    ? input.secretaryNotifyOnlyWhenUnfocused : base.secretaryNotifyOnlyWhenUnfocused !== false;
  const secretaryNotifySkipAutoPatrol = typeof input?.secretaryNotifySkipAutoPatrol === "boolean"
    ? input.secretaryNotifySkipAutoPatrol : base.secretaryNotifySkipAutoPatrol !== false;
  const startupLanding =
    input?.startupLanding === "catalog" || input?.startupLanding === "written-chat" || input?.startupLanding === "last"
      ? input.startupLanding
      : base.startupLanding;
  const sendShortcut = input?.sendShortcut === "enter" || input?.sendShortcut === "mod-enter"
    ? input.sendShortcut
    : base.sendShortcut;
  const shortcut = input?.quickSwitchShortcut;
  const quickSwitchShortcut = shortcut === "default" || shortcut === "alt" || shortcut === "ctrl" || shortcut === "off"
    ? shortcut
    : base.quickSwitchShortcut ?? "default";
  const busySendMode = input?.busySendMode === "queue" || input?.busySendMode === "steer" || input?.busySendMode === "interrupt"
    ? input.busySendMode
    : base.busySendMode ?? "queue";
  const tabTransition: TabTransitionMode | undefined =
    input?.tabTransition === "partition" || input?.tabTransition === "focusEdge" || input?.tabTransition === "none"
      ? input.tabTransition
      : base.tabTransition;
  const frame = input?.windowFrame === undefined ? base.windowFrame : input.windowFrame;
  const windowFrame = frame === "borderless" ? "borderless" : "book";
  const transcriptLayout = input?.transcriptLayout === "bubble" || input?.transcriptLayout === "editorial"
    ? input.transcriptLayout
    : base.transcriptLayout;
  const aiContextBadgeIcon = normalizeAiContextBadgeIcon(input?.aiContextBadgeIcon, base.aiContextBadgeIcon);
  const chatImageLimit = clampChatImageLimit(input?.chatImageLimit, base.chatImageLimit);
  const showEvalDistillActions = typeof input?.showEvalDistillActions === "boolean"
    ? input.showEvalDistillActions
    : base.showEvalDistillActions === true;
  const showCommunityExecutablePlugins = typeof input?.showCommunityExecutablePlugins === "boolean"
    ? input.showCommunityExecutablePlugins
    : base.showCommunityExecutablePlugins === true;
  const preventSleepWhileRunning = typeof input?.preventSleepWhileRunning === "boolean"
    ? input.preventSleepWhileRunning
    : base.preventSleepWhileRunning === true;
  const quotaAutoRefresh = typeof input?.quotaAutoRefresh === "boolean"
    ? input.quotaAutoRefresh
    : base.quotaAutoRefresh !== false;
  const quotaForecastLookback = isQuotaForecastLookback(input?.quotaForecastLookback)
    ? input.quotaForecastLookback : base.quotaForecastLookback ?? DEFAULT_QUOTA_FORECAST_LOOKBACK;
  const quotaForecastCapsuleVisible = typeof input?.quotaForecastCapsuleVisible === "boolean"
    ? input.quotaForecastCapsuleVisible : base.quotaForecastCapsuleVisible !== false;
  const quotaForecastWindowPolicy = isQuotaForecastWindowPolicy(input?.quotaForecastWindowPolicy)
    ? input.quotaForecastWindowPolicy : base.quotaForecastWindowPolicy ?? "auto";
  const pin = input?.quotaForecastPinnedItemId;
  let quotaForecastPinnedItemId = base.quotaForecastPinnedItemId;
  if (input && Object.hasOwn(input, "quotaForecastPinnedItemId")) {
    quotaForecastPinnedItemId = pin == null || (typeof pin === "string" && !pin.trim())
      ? undefined : sanitizeQuotaForecastItemId(pin) ?? quotaForecastPinnedItemId;
  }
  const disabledIds = input?.quotaForecastDisabledItemIds;
  const quotaForecastDisabledItemIds = Array.isArray(disabledIds)
    ? sanitizeQuotaForecastDisabledIds(disabledIds)
    : [...(base.quotaForecastDisabledItemIds ?? [])];
  const marketInstallPing = typeof input?.marketInstallPing === "boolean"
    ? input.marketInstallPing
    : base.marketInstallPing !== false;
  const confirmBeforeSave = typeof input?.confirmBeforeSave === "boolean"
    ? input.confirmBeforeSave
    : base.confirmBeforeSave === true;
  const savedPageId = isValidPluginId(input?.lastPageId) ? input.lastPageId : base.lastPageId;
  const lastPageId = normalizeLegacyBookmarkPageId(savedPageId);
  const defaultTerminalApp = isDefaultTerminalApp(input?.defaultTerminalApp)
    ? input.defaultTerminalApp
    : base.defaultTerminalApp ?? "cli-workbench";
  const feedbackOrb = typeof input?.feedbackOrb === "boolean" ? input.feedbackOrb : base.feedbackOrb !== false;
  const unofficialBuildReminder = typeof input?.unofficialBuildReminder === "boolean"
    ? input.unofficialBuildReminder : base.unofficialBuildReminder !== false;
  const ratio = input?.feedbackOrbBottomRatio;
  const savedRatio = typeof ratio === "number" && Number.isFinite(ratio) ? ratio : base.feedbackOrbBottomRatio;
  const configuredDir = input?.defaultWorkspacesDir;
  let defaultWorkspacesDir = base.defaultWorkspacesDir;
  if (input && Object.hasOwn(input, "defaultWorkspacesDir")) {
    if (configuredDir == null || (typeof configuredDir === "string" && !configuredDir.trim())) {
      defaultWorkspacesDir = undefined;
    } else if (typeof configuredDir === "string" && configuredDir.trim().length <= 4096 && !/\p{Cc}/u.test(configuredDir)) {
      defaultWorkspacesDir = configuredDir.trim();
    }
  }
  const unknown = { ...unknownUiPreferences(base), ...unknownUiPreferences(input) };
  // Apply explicit clears before limiting the merged snapshot. Existing keys keep their slots.
  return {
    locale, theme, density, uiZoom, motion, sound, startupLanding, sendShortcut, quickSwitchShortcut, busySendMode, tabTransition, windowFrame, transcriptLayout,
    secretaryCompleteSound, secretaryCompleteNotification, secretaryNotifyOnlyWhenUnfocused, secretaryNotifySkipAutoPatrol,
    aiContextBadgeIcon, chatImageLimit, showEvalDistillActions, showCommunityExecutablePlugins, marketInstallPing, confirmBeforeSave,
    externalMcpEnabled: false, preventSleepWhileRunning, quotaAutoRefresh, feedbackOrb, defaultTerminalApp, unofficialBuildReminder,
    quotaForecastLookback, quotaForecastCapsuleVisible, quotaForecastWindowPolicy, quotaForecastDisabledItemIds,
    ...(quotaForecastPinnedItemId !== undefined && { quotaForecastPinnedItemId }),
    ...(lastPageId ? { lastPageId } : {}),
    ...(savedRatio === undefined ? {} : { feedbackOrbBottomRatio: Math.round(Math.max(0, Math.min(1, savedRatio)) * 10_000) / 10_000 }),
    ...(defaultWorkspacesDir === undefined ? {} : { defaultWorkspacesDir }),
    ...Object.fromEntries(Object.entries(unknown).filter(([, value]) => value !== undefined).slice(0, MAX_UNKNOWN_UI_PREFERENCES)),
  };
}

export function isHostRuntimePreferenceKey(key: string): key is HostRuntimePreferenceKey {
  return HOST_RUNTIME_PREFERENCE_KEYS.some(hostKey => hostKey === key);
}

export function splitUiPreferencesPatch<T extends UiPreferencesInput>(patch: T | undefined) {
  const clientPatch: Record<string, unknown> = unknownUiPreferences(patch);
  const hostPatch: Partial<Record<HostRuntimePreferenceKey, unknown>> = {};
  if (patch) {
    for (const key of Object.keys(patch)) {
      if (isHostRuntimePreferenceKey(key)) {
        hostPatch[key] = patch[key];
      } else if (isKnownUiPreferenceKey(key)) {
        clientPatch[key] = patch[key];
      }
    }
  }
  return {
    clientPatch: clientPatch as Partial<Omit<T, HostRuntimePreferenceKey>>,
    hostPatch: hostPatch as Partial<Pick<T, keyof T & HostRuntimePreferenceKey>>,
    hasClientKeys: Object.keys(clientPatch).length > 0,
    hasHostKeys: Object.keys(hostPatch).length > 0,
  };
}

export function mergeClientAndHostPreferences(clientPrefs: UiPreferences, hostPrefs?: Partial<UiPreferences>): UiPreferences {
  const prefs = sanitizeUiPreferences(clientPrefs);
  if (!hostPrefs) return prefs;
  const { hostPatch } = splitUiPreferencesPatch(sanitizeUiPreferences(hostPrefs));
  delete prefs.defaultWorkspacesDir;
  return { ...prefs, ...hostPatch };
}

export function uiPreferencesEqual(a: UiPreferences, b: UiPreferences): boolean {
  const aDisabledIds = a.quotaForecastDisabledItemIds ?? [];
  const bDisabledIds = b.quotaForecastDisabledItemIds ?? [];
  return a.locale === b.locale && a.theme === b.theme && a.density === b.density &&
    sanitizeUiZoom(a.uiZoom) === sanitizeUiZoom(b.uiZoom) &&
    a.motion === b.motion && a.sound === b.sound && a.startupLanding === b.startupLanding &&
    a.secretaryCompleteSound === b.secretaryCompleteSound &&
    a.secretaryCompleteNotification === b.secretaryCompleteNotification &&
    a.secretaryNotifyOnlyWhenUnfocused === b.secretaryNotifyOnlyWhenUnfocused &&
    a.secretaryNotifySkipAutoPatrol === b.secretaryNotifySkipAutoPatrol &&
    a.lastPageId === b.lastPageId && a.sendShortcut === b.sendShortcut && a.busySendMode === b.busySendMode &&
    a.quickSwitchShortcut === b.quickSwitchShortcut &&
    a.tabTransition === b.tabTransition &&
    a.windowFrame === b.windowFrame && a.transcriptLayout === b.transcriptLayout &&
    a.aiContextBadgeIcon === b.aiContextBadgeIcon && a.chatImageLimit === b.chatImageLimit &&
    a.showEvalDistillActions === b.showEvalDistillActions &&
    a.showCommunityExecutablePlugins === b.showCommunityExecutablePlugins &&
    a.externalMcpEnabled === b.externalMcpEnabled &&
    (a.preventSleepWhileRunning === true) === (b.preventSleepWhileRunning === true) &&
    a.quotaAutoRefresh === b.quotaAutoRefresh &&
    a.quotaForecastLookback === b.quotaForecastLookback &&
    a.quotaForecastCapsuleVisible === b.quotaForecastCapsuleVisible &&
    a.quotaForecastWindowPolicy === b.quotaForecastWindowPolicy &&
    a.quotaForecastPinnedItemId === b.quotaForecastPinnedItemId &&
    aDisabledIds.length === bDisabledIds.length && aDisabledIds.every((id, index) => id === bDisabledIds[index]) &&
    a.marketInstallPing === b.marketInstallPing &&
    a.unofficialBuildReminder === b.unofficialBuildReminder &&
    a.confirmBeforeSave === b.confirmBeforeSave &&
    a.feedbackOrb === b.feedbackOrb && a.feedbackOrbBottomRatio === b.feedbackOrbBottomRatio &&
    a.defaultTerminalApp === b.defaultTerminalApp && a.defaultWorkspacesDir === b.defaultWorkspacesDir &&
    unknownUiPreferencesEqual(a, b);
}

export interface ExternalMcpStatusResult {
  daemonReady: boolean;
  writtenPluginReady: boolean;
  launcherReady: boolean;
  launcherPath: string;
  platform: string;
}

export function buildExternalMcpSnippets(launcherPath: string, {
  platform = typeof process === "undefined" ? undefined : process.platform,
  secretaryId,
  serverName = "hikoo",
}: { platform?: string; secretaryId?: string; serverName?: string } = {}) {
  const windows = platform === "win32";
  const secretaryArgs = secretaryId === undefined ? [] : ["--secretary", secretaryId];
  const command = windows ? "cmd.exe" : launcherPath;
  const args = windows ? ["/c", launcherPath, ...secretaryArgs] : secretaryArgs;
  const quote = (value: string) => windows ? `"${value}"` : "'" + value.replace(/'/g, "'\\''") + "'";
  const cliArg = (value: string) => /^[a-zA-Z0-9_-]+$/.test(value) ? value : quote(value);
  const launcher = [windows ? "cmd /c " + quote(launcherPath) : quote(launcherPath), ...secretaryArgs.map(cliArg)].join(" ");
  const tomlKey = /^[a-zA-Z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName);
  return {
    claudeDesktopJson: JSON.stringify({ mcpServers: { [serverName]: { command, ...(args.length && { args }) } } }, null, 2),
    claudeCodeCommand: `claude mcp add --transport stdio --scope user ${cliArg(serverName)} -- ${launcher}`,
    codexToml: `[mcp_servers.${tomlKey}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}`,
  };
}

export interface DirectoryDialogOptions {
  title?: string;
  defaultPath?: string;
  createDirectory?: boolean;
}

export interface FileDialogFilter {
  name: string;
  extensions: string[];
}

export interface FileDialogOptions {
  title?: string;
  defaultPath?: string;
  filters?: FileDialogFilter[];
  multiSelect?: boolean;
}

export interface ShellInvokeEnvelope<TResult = unknown> {
  ok: boolean;
  result?: TResult;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface ShellEmbeddedViewMount {
  id: string;
  url: string;
  pluginId?: string;
  bounds?: EmbeddedViewBounds;
  visible?: boolean;
}

export interface ShellCapturedViewImage {
  dataUrl: string;
  width: number;
  height: number;
  /** Captured rectangle in renderer CSS pixels. */
  bounds?: EmbeddedViewBounds;
}

export interface ShellViewsBridge {
  mount(options: ShellEmbeddedViewMount): Promise<{ id: string; url: string }>;
  setBounds(id: string, bounds: EmbeddedViewBounds): Promise<void>;
  show(id: string): Promise<void>;
  hide(id: string): Promise<void>;
  dispose(id: string): Promise<void>;
  capture(id: string): Promise<ShellCapturedViewImage | null>;
}

export interface SelectedDirectoryTarget {
  path: string;
  dev: string;
  ino: string;
  parentDev: string;
  parentIno: string;
}

export const SHELL_BACK_PHASES = ["overlay", "navigation"] as const;
export type ShellBackPhase = (typeof SHELL_BACK_PHASES)[number];
export type ShellBackHandlerOptions = { phase?: ShellBackPhase };
export type ShellBackHandler = () => boolean | Promise<boolean>;

/** Transport-agnostic UI bridge for desktop, tablet, and future mobile/P2P shells (S-15). */
export interface UiBridge {
  readonly platform?: string;
  /** Only explicit false opts out of native preview on an existing bridge. */
  readonly nativePreviewView?: boolean;
  readonly homeDir?: string;
  readonly hikooHome?: string;
  readonly nodeId?: string;
  getShellCapabilities?(): Promise<ShellCapabilities>;
  resolveAssetUrl?(url: string): string;
  invoke<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult>;
  onEvent(topic: string, listener: (payload: unknown) => void): () => void;
  registerBackHandler?(handler: ShellBackHandler, options?: ShellBackHandlerOptions): () => void;
  getPreferences(): Promise<UiPreferences>;
  setPreferences(patch: Partial<UiPreferences>): Promise<UiPreferences>;
  onPreferencesChange(listener: (prefs: UiPreferences) => void): () => void;
  chooseDirectory?(options?: DirectoryDialogOptions): Promise<string | null>;
  chooseDirectoryTarget?(options?: DirectoryDialogOptions): Promise<SelectedDirectoryTarget | null>;
  chooseFile?(options?: FileDialogOptions): Promise<string[] | null>;
  openExternal?(target: string): Promise<void>;
  capturePage?(rect?: EmbeddedViewBounds): Promise<ShellCapturedViewImage | null>;
  feedbackCaptureAndOpen?(originPageId?: string): Promise<boolean>;
  setViewKeepAlive?(keepAlive: boolean, reason?: string, modalOpen?: boolean, blockingModalOpen?: boolean): Promise<void>;
}

export interface ShellHostBridge extends UiBridge {
  readonly platform: string;
  /** Structured response for preference updates across the Electron context bridge. */
  setPreferencesEnvelope?(patch: Partial<UiPreferences>): Promise<ShellInvokeEnvelope<UiPreferences>>;
  /** Structured invoke preserving error code/details across Electron contextBridge without polluting legacy invoke() messages. */
  invokeEnvelope?<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<ShellInvokeEnvelope<TResult>>;
  chooseDirectory(options?: DirectoryDialogOptions): Promise<string | null>;
  chooseDirectoryTarget?(options?: DirectoryDialogOptions): Promise<SelectedDirectoryTarget | null>;
  chooseFile(options?: FileDialogOptions): Promise<string[] | null>;
  openExternal(target: string): Promise<void>;
  feedbackCaptureAndOpen?(originPageId?: string): Promise<boolean>;
  readonly views?: ShellViewsBridge;
}

export interface ShellEntryConfig {
  mode: "main" | "standalone";
  appId: string;
  title: string;
  /** File directory or http(s) URL to render in the main window. */
  entryUrl: string;
  pluginId?: string;
  builtinTarget?: "harness";
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  backgroundColor?: string;
}

export interface EmbeddedViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
