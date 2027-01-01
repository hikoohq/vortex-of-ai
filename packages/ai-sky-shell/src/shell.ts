import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type * as Electron from "electron";
import {
  callerKey,
  CHANNEL_PROVIDER_CAPABILITY,
  CORE_QUOTA_CHANGED_EVENT,
  EVALUATION_CAPABILITY,
  failedPrecondition,
  FEEDBACK_PREFILL_EVENT,
  forbidden,
  MARKET_CAPABILITY,
  MARKET_CATALOG_REFRESHED_EVENT,
  MARKET_PLUGIN_ID,
  NOTIFICATIONS_CHANGED_EVENT,
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
  PLUGIN_HOT_UPDATE_CHANGED_EVENT,
  PREVIEW_CHANGED_EVENT,
  UPDATE_CENTER_MARKET_CHANGED_EVENT,
  WORKSPACE_SERVICES_CHANGED_EVENT,
  invalidArgument,
  unavailable,
  isEvaluationFeatureEnabled,
  isOfficialPluginId,
  isMarketBrowseMethod,
  isMarketScopedMethod,
  isValidPluginId,
  isVortexError,
  notFound,
  notSupported,
  resolveQuickSwitchModifier,
  SECRETARY_REPLY_COMPLETED_EVENT,
  SHELL_BOOKMARK_PAGE_IDS,
  SHELL_MOBILE_DETAIL_CHANGED_EVENT,
  SHELL_NODE_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  stepUiZoom,
  type MarketPage,
  type OfficialPrivilege,
  type PluginHotUpdateBlockReason,
  type PluginHotUpdateChannel,
  type PluginStatus,
  type DirectoryDialogOptions,
  type EmbeddedViewBounds,
  type EvaluationFeatureMode,
  type FeedbackPrefillPayload,
  type FeedbackSubmitResult,
  type FileDialogOptions,
  type NetworkEgressEndpoint,
  type RpcCallContext,
  type SelectedDirectoryTarget,
  type ShellCapturedViewImage,
  type ShellEntryConfig,
  type ShellFocusPayload,
  type ShellInvokeEnvelope,
  type ShellMobileDetailState,
  type ShellNavigatePayload,
  type ShellNodeEvent,
  type UiPreferences,
  uiPreferencesEqual,
} from "@hikoo-core/ai-law-contracts";
import { resolveHikooHome } from "@hikoo-core/ai-scroll-spec";
import {
  flushProcessLog,
  isCoreMethod,
  type MarketExecutableType,
  type PluginInventoryItem,
} from "@hikoo-core/ai-throne-runtime";
import { bindWindowIpc, guardNavigation, sameDocument, updateWindowIpcDocumentUrl, type WindowHandlers } from "./ipc.js";
import type { DesktopAutostart } from "./autostart.js";
import { capturePageWithTimeout, createCaptureEncoder, sharedCaptureGate } from "./capture-image.js";
import { bindContextMenu } from "./context-menu.js";
import { uiCoreMethod } from "./core-ui-method.js";
import {
  capabilityPluginId,
  capabilityPluginPage,
  findCapabilityPluginId,
  invalidatePluginPages,
  listPluginTools,
  pluginManagementRoutes,
  pluginPage,
  type PluginPage,
  type SkyThrone,
} from "./plugin-page.js";
import { communityPinSchema, smokeUpdateOrigin } from "@hikoo-core/ai-tide-core";
import { SKY_IPC } from "./channels.js";
import { feedbackOriginPageId, FeedbackService } from "./feedback-service.js";
import { loadIdentityReferences } from "./identity-references.js";
import { getMacosPermissionsStatus, openMacosPermissionPane } from "./macos-permissions.js";
import {
  ShellOverlayViewsController,
  type ManagedOverlayLayer,
  type ShellOverlayAnchor,
  type ShellOverlayState,
} from "./overlay-views.js";
import { PreferencesStore, validateWorkspaceDirectoryPatch } from "./preferences.js";
import { electronShellCapabilities, type RuntimeSwitcher } from "./runtime-switcher.js";
import { PreviewViewManager } from "./preview-view-manager.js";
import { prepareSkyProtocol, registerStaticProtocol, type StaticProtocolRegistry } from "./protocol.js";
import type { QuickFeedbackOverlayState } from "./quick-feedback-contract.js";
import {
  identityReferenceTarget, mainSectionPayload, nativeNotificationPayload, normalizeNavigatePayload as parseNavigatePayload,
  pluginHostRoute, secretaryReplyNotice, terminalFocusId,
} from "./standalone-host-routing.js";
import { terminalEventAudience } from "./terminal-events.js";
import {
  PLUGIN_HOT_UPDATE_POLL_INTERVAL_MS,
  PluginHotUpdatePoller,
  PluginHotUpdateService,
} from "./plugin-hot-update-service.js";
import { UpdateCenterMarketService } from "./update-center-market.js";
import { DesktopUpdatePoller, UPDATE_POLL_INTERVAL_MS, type UpdatePollerClock } from "./update-poller.js";
import { defaultClientKeyPath, DesktopUpdateService, detectLinuxInstallFormat, resolveDesktopRelease,
  UPDATE_CHANGED_EVENT, type DesktopUpdateServiceOptions, type UpdateChannel } from "./update-service.js";
import { canReceiveGatewayQuota, EmbeddedViewManager, GATEWAY_QUOTA_CHANGED_EVENT, type MountEmbeddedViewOptions } from "./views.js";
import { forwardConsole, logShell, watchHostWindow } from "./watchdog.js";
import { applyZoomFactor, installZoomApplicationMenu, normalizeZoomFactor } from "./zoom.js";

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const MARKET_MUTATION_METHODS = new Set([
  "market.install",
  "market.uninstall",
  "market.adopted.forget",
  "market.adopted.forgetPlugin",
]);
const WRITTEN_VIEW_ID = "plugin-hikoo-as-ai-has-written";
const GROUPS_PLUGIN_ID = "hikoo.as-ai-has-written";
export { SECRETARY_REPLY_COMPLETED_EVENT };
export const SECRETARY_REPLY_EVENT_OWNER = callerKey({ callerKind: "plugin", callerId: GROUPS_PLUGIN_ID });
const RECONNECT_STAGGER_MS = 400;
const MAX_NATIVE_NOTIFICATIONS = 16;
const PLUGIN_RUNTIME_METHODS = new Set([
  "shell.runtime.getState", "shell.runtime.setViewMode", "shell.runtime.switch", "shell.runtime.retry", "shell.runtime.openWindow",
]);

function usesWorkbench(method: string, params: Record<string, unknown>, result: unknown): boolean {
  return method === "terminal.list" && params.scope === "workbench" ||
    ["terminal.open", "locations.openTerminal", "sessions.openTui"].includes(method) && params.surface === "workbench" ||
    method === "terminal.attach" && Boolean((result as { attachId?: string } | undefined)?.attachId);
}

const MARKET_BOOKMARKS = [
  { page: "skill", type: "skill", prefix: "skills/" },
  { page: "mcp", type: "mcp", prefix: "mcps/" },
  { page: "secretary", type: "secretary_template", prefix: "secretary-templates/" },
  { page: "channel", type: "channel", prefix: "channels/" },
  { page: "templates", type: "group_template", prefix: "group-templates/" },
  { page: "gate", type: "provider_preset", prefix: "provider-presets/" },
  { page: "harness", type: "harness_adapter", prefix: "harness-adapters/" },
  { page: "identity", type: "identity_template", prefix: "identity-templates/" },
] as const;
const ADOPTED_MARKET_PAGES = new Map<string, MarketPage>([
  ["written-templates", "templates"],
  ["written-secretary", "secretary"],
  ["plugin-hikoo-gate-of-ai", "gate"],
  ["plugin-hikoo-path-of-ai", "identity"],
]);
const PLUGIN_CHANGE_ACTIONS = new Set(["install", "installBundled", "rollback", "setEnabled", "uninstall"]);
const CLOSED_OVERLAY_STATE: Readonly<ShellOverlayState> = Object.freeze({
  notificationOpen: false,
  notificationAvailable: false,
  terminalOpen: false,
  evaluationOpen: false,
  marketPublishOpen: false,
  quickFeedbackOpen: false,
  quickFeedbackAvailable: false,
});
const QUICK_FEEDBACK_CHANNELS = new Set<string>([
  SKY_IPC.INVOKE,
  SKY_IPC.PREFS_GET,
  SKY_IPC.OPEN_EXTERNAL,
  SKY_IPC.VIEW_KEEP_ALIVE,
  SKY_IPC.ZOOM_COMMAND,
]);
const FEEDBACK_FILE_METHODS = new Set([
  "shell.feedback.pickImages",
  "shell.feedback.export",
  "shell.feedback.revealExport",
]);
const QUICK_FEEDBACK_METHODS = new Set([
  "shell.overlay.state",
  "shell.overlay.quickFeedbackState",
  "shell.overlay.setQuickFeedback",
  "shell.feedback.status",
  "shell.feedback.submit",
  "shell.feedback.capture",
  "shell.feedback.diagnostics",
  ...FEEDBACK_FILE_METHODS,
]);

function isLegacyEvaluationOverlayRoute(pageId: unknown, tab: unknown): boolean {
  return tab === "evaluate" && (pageId === "path-evaluation" || pageId === "plugin-hikoo-path-of-ai");
}

function normalizeNavigatePayload(params: Record<string, unknown>): ShellFocusPayload {
  return parseNavigatePayload(params, isLegacyEvaluationOverlayRoute(params.pageId, params.tab));
}

function requestedMarketPage(method: string, { types, id, type }: Record<string, unknown>): MarketPage | undefined {
  if (method === "market.list") {
    if (!Array.isArray(types) || types.length !== 1) return;
    return MARKET_BOOKMARKS.find(entry => entry.type === types[0])?.page;
  }
  if (method === "market.uninstall" || method === "market.adopted.list") {
    if (type === "channel" || type === "harness_adapter") return;
    return MARKET_BOOKMARKS.find(entry => entry.type === type)?.page;
  }
  if (typeof id === "string") return MARKET_BOOKMARKS.find(entry => id.startsWith(entry.prefix))?.page;
}

function matchesMarketPluginType(plugin: PluginInventoryItem, type: MarketExecutableType): boolean {
  if (type === "harness_adapter") return plugin.kind === "harness-adapter";
  return plugin.kind !== "harness-adapter" &&
    (plugin.capabilities?.includes(CHANNEL_PROVIDER_CAPABILITY) ?? plugin.id.startsWith("hikoo.channel-"));
}

export interface SkyInvokeContext extends RpcCallContext {
  readonly webContentsId: number;
  readonly pluginId?: string;
}

export type SkyInvokeHandler = (
  method: string,
  params: Record<string, unknown>,
  context: SkyInvokeContext,
) => Promise<unknown> | unknown;

export interface LaunchSkyShellOptions {
  entry: ShellEntryConfig;
  /** Optional directory for persisted shell preferences (defaults to Electron `app.getPath("userData")`). */
  userDataDir?: string;
  /** Resolved open data root for this Hikoo instance. */
  hikooHome?: string;
  /** Optional local directory to serve under `vortex://app/` when `entry.entryUrl` is a directory path. */
  staticRootDir?: string;
  /** Optional named static host mounts served as `vortex://<host>/...` (e.g. plugin UI directories). */
  staticMounts?: Record<string, string>;
  avatarsDir?: string;
  getShellLogPath?: () => string | undefined;
  /** Optional custom Electron preload path (defaults to Sky Shell's bundled `dist/preload.cjs`). */
  preloadPath?: string;
  /** Optional ThroneRuntime to automatically route scoped plugin/host calls and events. */
  throne?: SkyThrone;
  /** Desktop routes local completions even while the owning window is opening. */
  desktopRoutesSecretaryReplies?: boolean;
  shouldReceiveSecretaryReply?: () => boolean;
  runtime?: RuntimeSwitcher;
  runtimeWindowId?: string;
  openRuntimeWindow?: (target: string) => Promise<boolean>;
  evaluationMode?: EvaluationFeatureMode;
  preferences?: PreferencesStore;
  openTool?: (pluginId: string) => Promise<void>;
  closeTool?: (pluginId: string) => void | Promise<void>;
  emitMainEvent?: (topic: string, payload: unknown) => void;
  navigateHost?: (payload: ShellFocusPayload, evaluationOverlay?: boolean) => Promise<void>;
  focusHostTerminal?: (terminalId?: string) => Promise<void>;
  autostart?: {
    get(): Promise<{ supported: boolean; enabled: boolean }>;
    set(enabled: boolean): Promise<{ supported: boolean; enabled: boolean }>;
    listBackgroundServices?: DesktopAutostart["listBackgroundServices"];
    removeBackgroundServices?: DesktopAutostart["removeBackgroundServices"];
  };
  /** Optional custom handler for `window.__vortexShell.invoke(method, params)`. */
  invokeHandler?: SkyInvokeHandler;
  /** Semantic version of the desktop shell (defaults to Electron `app.getVersion()`). */
  appVersion?: string;
  /** Standalone plugin ID when packaged as a single-plugin sub-app. */
  standalonePlugin?: string;
  /** Optional explicit update service override (useful for testing). */
  updateService?: DesktopUpdateService;
  /** Optional explicit official plugin hot-update service override (useful for testing). */
  pluginHotUpdateService?: PluginHotUpdateService;
  /** Optional update polling interval override in milliseconds (defaults to 20 minutes). */
  updatePollIntervalMs?: number;
  /** Optional plugin hot-update polling interval override in milliseconds (defaults to 20 minutes). */
  pluginHotUpdatePollIntervalMs?: number;
  /** Optional clock override for update polling (useful for virtual-clock tests). */
  updatePollClock?: Partial<UpdatePollerClock>;
  desktopRelease?: ReturnType<typeof resolveDesktopRelease>;
  /** Optional key for a loopback smoke source. */
  releasePublicKeyPem?: string;
  /** When true, verify downloaded installers with native OS signature checks (defaults to app.isPackaged). */
  verifyNativeUpdateSignature?: boolean;
  requireWindowsAuthenticode?: boolean;
  installAndRestart?: DesktopUpdateServiceOptions["installAndRestart"];
  quitForInstaller?: DesktopUpdateServiceOptions["quitForInstaller"];
  /** Optional explicit Electron module injection (useful for testing). */
  electron?: typeof Electron;
  /** Optional runtime window icon (used on Windows/Linux so running windows show the open-book icon). */
  windowIcon?: string | Electron.NativeImage;
  /** Desktop-level hook aggregating UI activity from standalone plugin windows into main host admission. */
  getExtraPluginUiActivity?: (pluginId: string) => { idle: boolean; reasons: PluginHotUpdateBlockReason[] };
  onExtraPluginUiActivityChange?: (listener: (pluginId?: string) => void) => () => void;
  reportStandaloneUiActivity?: (
    webContentsId: number,
    state: { pluginId: string; keepAlive: boolean; modalOpen: boolean; blockingModalOpen: boolean } | null,
  ) => void;
}

type SkyPreferences = Pick<PreferencesStore, "load" | "get" | "update" | "subscribe">;

export interface SkyShellInstance {
  readonly window: Electron.BrowserWindow;
  readonly preferences: SkyPreferences;
  readonly views: EmbeddedViewManager;
  readonly staticProtocol?: StaticProtocolRegistry;
  emitEvent(topic: string, payload?: unknown, ownerCallerId?: string): void;
  dispatchNavigate(payload: ShellNavigatePayload, evaluationOverlay?: boolean): Promise<void>;
  dispatchFocusTerminal(terminalId?: string): void;
  submitSecretaryFeedback?(params: Record<string, unknown>): Promise<FeedbackSubmitResult>;
  resetRuntime?(): void;
  close(): Promise<void>;
}

export function defaultPreloadPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "preload.cjs");
}

function toEnvelopeError(error: unknown): ShellInvokeEnvelope["error"] {
  if (isVortexError(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    code: "INTERNAL",
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Navigation & host-rail state that only the host window reads; changing it must not re-render plugin pages. */
function samePagePreferences(a: UiPreferences, b: UiPreferences): boolean {
  return uiPreferencesEqual({
    ...a,
    lastPageId: b.lastPageId,
    startupLanding: b.startupLanding,
    feedbackOrbBottomRatio: b.feedbackOrbBottomRatio,
  }, b);
}

function syncNativeTheme(
  nativeTheme: Electron.NativeTheme,
  prefs: UiPreferences,
): void {
  if (prefs.theme === "day") nativeTheme.themeSource = "light";
  else if (prefs.theme === "night") nativeTheme.themeSource = "dark";
  else nativeTheme.themeSource = "system";
}

export function resolveWindowBackgroundColor(
  prefs: UiPreferences,
  standalone: boolean,
  shouldUseDarkColors: boolean,
): string {
  const isDark = prefs.theme === "night" || (prefs.theme === "system" && shouldUseDarkColors);
  return standalone || prefs.windowFrame === "borderless" ? (isDark ? "#0f1739" : "#f3ecdf") : "#04050d";
}

export function canMainWindowReceiveEvent(
  topic: string,
  ownerCallerId: string | undefined,
  standalone: boolean,
  pluginId?: string,
): boolean {
  const platformAccount = topic === PLATFORM_ACCOUNT_CHANGED_EVENT || topic === PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT;
  if (topic === NOTIFICATIONS_CHANGED_EVENT) return !ownerCallerId && !standalone && !pluginId;
  if (topic === GATEWAY_QUOTA_CHANGED_EVENT) return canReceiveGatewayQuota(ownerCallerId, pluginId, standalone);
  if (topic === CORE_QUOTA_CHANGED_EVENT || topic === WORKSPACE_SERVICES_CHANGED_EVENT)
    return !ownerCallerId && (!pluginId || isOfficialPluginId(pluginId));
  if (!ownerCallerId) return !platformAccount;
  if (!standalone && platformAccount) return true;
  return ownerCallerId === callerKey(pluginId ? { callerKind: "plugin", callerId: pluginId } : { callerKind: "host", callerId: "host" });
}

export function createNativeNotifications(NativeNotification: typeof Electron.Notification | undefined) {
  const active = new Set<Electron.Notification>();
  let disposed = false;
  const close = (notification: Electron.Notification) => {
    active.delete(notification);
    try { notification.close(); } catch {}
  };
  return {
    show(options: Electron.NotificationConstructorOptions, onClick: () => void) {
      let notification: Electron.Notification | undefined;
      try {
        if (disposed || !NativeNotification?.isSupported()) return false;
        const live = notification = new NativeNotification(options);
        live.once("close", () => active.delete(live));
        live.once("failed", () => active.delete(live));
        live.once("click", () => { if (active.delete(live)) onClick(); });
        const oldest = active.values().next().value;
        if (oldest && active.size >= MAX_NATIVE_NOTIFICATIONS) close(oldest);
        active.add(live);
        live.show();
        return active.has(live);
      } catch {
        if (notification) close(notification);
        return false;
      }
    },
    dispose() {
      disposed = true;
      for (const notification of active) close(notification);
    },
  };
}

export async function launchSkyShell(
  options: LaunchSkyShellOptions,
): Promise<SkyShellInstance> {
  const electron = options.electron ?? ((await import("electron")) as unknown as typeof Electron);
  const { app, BrowserWindow, WebContentsView: NativeWebContentsView, dialog, ipcMain, nativeTheme, powerMonitor, protocol, shell } =
    electron;

  const evaluationEnabled = isEvaluationFeatureEnabled(options.evaluationMode);
  const preloadPath = resolve(options.preloadPath ?? defaultPreloadPath());

  if (!app.isReady()) prepareSkyProtocol(protocol);
  await app.whenReady();
  await options.runtime?.ready();
  const encodeCapture = createCaptureEncoder();
  const windowPartition = options.runtimeWindowId && "vortex-node-" + options.runtimeWindowId;
  const WebContentsView = windowPartition ? class extends NativeWebContentsView {
    constructor(opts: Electron.WebContentsViewConstructorOptions = {}) {
      const partition = opts.webPreferences?.partition?.replace(/^persist:/, "") ?? "view";
      super({ ...opts, webPreferences: { ...opts.webPreferences, partition: windowPartition + "-" + partition } });
    }
  } : NativeWebContentsView;

  const dataDir = resolve(options.userDataDir ?? app.getPath("userData"));
  const preferences = options.preferences ?? new PreferencesStore({
    filePath: join(dataDir, "ui-preferences.json"),
    validatePatch: patch => validateWorkspaceDirectoryPatch(patch, options.hikooHome ?? resolveHikooHome()),
  });
  const activePreferences = (): SkyPreferences => options.runtime?.preferences ?? preferences;
  const capabilities = () => options.runtime?.capabilities ?? electronShellCapabilities(false, Boolean(electron.powerSaveBlocker));
  const initialPrefs = await activePreferences().load();
  let runtimeRevision = 0;
  let pendingRuntimeReset: (() => void) | undefined;
  const flushRuntimeReset = () => {
    const reset = pendingRuntimeReset;
    pendingRuntimeReset = undefined;
    reset?.();
  };
  syncNativeTheme(nativeTheme, initialPrefs);
  let appliedUiZoom = normalizeZoomFactor(initialPrefs.uiZoom);
  installZoomApplicationMenu(electron, preferences);
  let appliedMenuLocale = initialPrefs.locale;

  let targetUrl = options.entry.entryUrl;
  const standalone = options.entry.mode === "standalone";
  // Updates belong to the local host, even if the desktop opens on a remote runtime.
  const localThrone = options.runtime?.throne.local ?? options.throne;
  const ownsUpdates = !standalone && options.runtimeWindowId === undefined;
  const localUpdates = () => ownsUpdates && capabilities().runtimeLocation === "local";
  const builtinHarness = standalone && options.entry.builtinTarget === "harness";
  const pluginId = standalone && !builtinHarness ? options.entry.pluginId : undefined;
  if (standalone && !builtinHarness && (!isValidPluginId(pluginId) || pluginId === "app"))
    throw invalidArgument("A standalone tool requires its own plugin ID.");
  const local = !/^[a-z][a-z0-9+.-]*:\/\//i.test(targetUrl);
  const staticDir = options.staticRootDir ?? (local && existsSync(targetUrl) ? targetUrl : undefined);
  const mounts = options.avatarsDir ? { avatars: options.avatarsDir, ...options.staticMounts } : options.staticMounts;
  const windowSession = windowPartition ? electron.session.fromPartition(windowPartition) : electron.session.defaultSession;
  const staticProtocol = registerStaticProtocol(windowSession.protocol, {
    rootDir: !pluginId ? staticDir : undefined, mounts,
    ...(options.runtime && { resolveAvatar: (file: string, nodeId?: string) => options.runtime!.fetchAvatar(file, nodeId) }),
  });
  const mountedPlugins = new Set<string>();
  const mountPlugin = (id: string, mountKey: string, root: string) => {
    staticProtocol.mountVersion(id, mountKey, root);
    mountedPlugins.add(id);
  };
  const page = pluginId && options.throne ? await pluginPage(options.throne, pluginId) : undefined;
  if (builtinHarness) {
    targetUrl = staticProtocol.urlFor("app", "harness.html");
  } else if (page) {
    mountPlugin(page.id, page.mountKey, page.root);
    targetUrl = page.url;
  } else if (local && staticDir) {
    targetUrl = staticProtocol.mount(pluginId ?? "app", staticDir);
  }
  const documentUrl = new URL(targetUrl);
  if (!["vortex:", "https:", "http:"].includes(documentUrl.protocol) || documentUrl.username || documentUrl.password ||
      (documentUrl.protocol === "vortex:" && documentUrl.hostname !== (pluginId ?? "app"))) {
    throw forbidden("The entry document does not match its window identity.");
  }
  const isDark = initialPrefs.theme === "night" ||
    (initialPrefs.theme === "system" && nativeTheme.shouldUseDarkColors);
  const userHome = homedir();
  const hikooHome = options.hikooHome ?? resolveHikooHome();
  const homeArguments = () => {
    const target = options.runtime?.target;
    return [
      `--hikoo-user-home=${target?.homeDir ?? userHome}`,
      `--hikoo-home=${target?.hikooHome ?? hikooHome}`,
      `--hikoo-platform=${target?.platform ?? process.platform}`,
      `--hikoo-node-id=${target?.hostId ?? "local"}`,
    ];
  };
  const initialAppVersion = (options.appVersion ?? app.getVersion?.())?.trim();
  const mainWindow = new BrowserWindow({
    title: options.entry.title,
    width: options.entry.width ?? (standalone ? 1080 : 1380),
    height: options.entry.height ?? (standalone ? 740 : 880),
    minWidth: options.entry.minWidth ?? 760,
    minHeight: options.entry.minHeight ?? 540,
    backgroundColor:
      options.entry.backgroundColor ??
      resolveWindowBackgroundColor(initialPrefs, standalone, nativeTheme.shouldUseDarkColors),
    ...(process.platform !== "darwin" && options.windowIcon ? { icon: options.windowIcon } : {}),
    show: false,
    webPreferences: {
      preload: preloadPath,
      ...(windowPartition ? { partition: windowPartition } : pluginId ? { partition: "persist:vortex-tool-" + pluginId } : {}),
      additionalArguments: [
        ...(!pluginId || (page && isOfficialPluginId(page.id)) ? homeArguments() : []),
        ...(!standalone ? [`--hikoo-initial-prefs=${JSON.stringify({
          frame: initialPrefs.windowFrame === "borderless" ? "borderless" : "book",
          theme: isDark ? "night" : "day",
          density: initialPrefs.density === "comfortable" ? "comfortable" : "compact",
          ...(initialAppVersion ? { appVersion: initialAppVersion } : {}),
        })}`] : []),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      zoomFactor: appliedUiZoom,
    },
  });
  applyZoomFactor(mainWindow.webContents, appliedUiZoom);
  // Reloads (Cmd+R, plugin hot reload, watchdog) recreate the renderer; re-assert the live zoom.
  mainWindow.webContents.on("did-finish-load", () => applyZoomFactor(mainWindow.webContents, appliedUiZoom));

  const bindNativeContextMenu = (contents: Electron.WebContents) =>
    bindContextMenu(contents, mainWindow, electron, () => activePreferences().get().locale);
  bindNativeContextMenu(mainWindow.webContents);
  staticProtocol.useSession(mainWindow.webContents.session.protocol);
  const pages = new Map<number, { id: string; version: string; mountKey: string; documentId: string; secretaryNotifyReady?: boolean }>();
  let hostDocument = randomUUID();
  let activeBookmark = "catalog", activeFeedbackPageId = "catalog", bookmarkRevision = 0;
  let mobileDetailOwner: number | undefined;
  let preview: PreviewViewManager | undefined;
  let overlayViews: ShellOverlayViewsController | undefined;
  let quickFeedbackOpen = false;
  let pendingQuickFeedbackCapture: symbol | undefined;
  let quickFeedbackSessionSeq = 0;
  let mountedEvaluationPluginId: string | undefined;
  let mountedMarketPublishPluginId: string | undefined;
  let hostDialogOpen = false, hostBlockingModalOpen = false, notificationOpen = false, evaluationOpen = false, marketPublishOpen = false, pageTurnInFlight = false, terminalDockOpen = false, nativeDialogs = 0;
  let quickFeedbackNativeDialogs = 0;
  const workbenchWindows = new Set<number>();
  const scopedWorkbench = new Map<number, Set<string>>();
  const drawerTerminals = new Map<number, Set<string>>();
  let currentDocumentUrl = documentUrl;
  let standaloneKeepAlive = false;
  let standaloneModalOpen = false;
  let standaloneBlockingModalOpen = false;
  let standalonePendingReload: PluginPage | undefined;
  let standaloneReloadSeq = 0;
  let standalonePendingHealth: { pluginId: string; mountKey: string; viewId: string } | undefined;
  let marketMutationRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  if (page) pages.set(mainWindow.webContents.id, { ...page, documentId: randomUUID() });
  const sendMainEvent = (topic: string, payload: unknown) => {
    if (!mainWindow.isDestroyed() && sameDocument(currentDocumentUrl, mainWindow.webContents.getURL())) {
      mainWindow.webContents.send(SKY_IPC.EVENT, topic, payload);
    }
  };
  const setMobileDetailOwner = (webContentsId?: number): ShellMobileDetailState => {
    mobileDetailOwner = webContentsId;
    const state = { active: webContentsId !== undefined };
    sendMainEvent(SHELL_MOBILE_DETAIL_CHANGED_EVENT, state);
    return state;
  };
  const closeQuickFeedback = () => {
    pendingQuickFeedbackCapture = undefined;
    return overlayViews?.setQuickFeedback({ open: false }) ?? CLOSED_OVERLAY_STATE;
  };
  const navigateMain = (payload: ShellFocusPayload) => {
    closeQuickFeedback();
    sendMainEvent("shell.navigate", payload);
  };
  const isPageModalActive = () => hostBlockingModalOpen || views.isActiveViewBlockingModalOpen();
  const isBlockingModalActive = () => isPageModalActive() || nativeDialogs > 0;
  let pendingTerminalFocus: { terminalId?: string } | undefined;
  const focusMainTerminal = (terminalId?: string) => {
    if (isBlockingModalActive()) {
      pendingTerminalFocus = { terminalId };
      return;
    }
    if (overlayViews) overlayViews.setTerminal({ open: true, focusTerminalId: terminalId });
    else if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.focus();
      sendMainEvent("shell.terminal.focus", { terminalId });
    }
  };
  const syncOverlayModalSuspension = () => {
    const pageBlocked = isPageModalActive();
    const blocked = pageBlocked || nativeDialogs > 0;
    if (blocked) pendingQuickFeedbackCapture = undefined;
    overlayViews?.setModalSuspended(blocked, pageBlocked || nativeDialogs > quickFeedbackNativeDialogs);
    if (!blocked && pendingTerminalFocus) {
      const { terminalId } = pendingTerminalFocus;
      pendingTerminalFocus = undefined;
      focusMainTerminal(terminalId);
    }
    pluginHotUpdateService?.notifyShellActivityChanged();
  };
  const bindKeyboardShortcuts = (contents: Electron.WebContents, isWrittenView = false) => {
    if (standalone) return;
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const digit = !input.isComposing && /^Digit([1-9])$/.exec(input.code);
      const modifier = digit && resolveQuickSwitchModifier(activePreferences().get().quickSwitchShortcut, process.platform === "darwin");
      const quickSwitch = modifier && input.meta === (modifier === "meta") && input.alt === (modifier === "alt") &&
        input.control === (modifier === "ctrl") && !input.shift;
      const terminalShortcut = (input.control && !input.meta && !input.alt && input.code === "Backquote") ||
        (process.platform === "darwin" && input.meta && !input.control && !input.alt && !input.shift && input.key.toLowerCase() === "j");
      if (!quickSwitch && !terminalShortcut) return;
      if (quickSwitch && isWrittenView && activeBookmark === "written-chat" && contents.isFocused()) return;
      if (isBlockingModalActive()) return;
      event.preventDefault();
      if (input.isAutoRepeat || mainWindow.isDestroyed()) return;
      if (quickSwitch && digit) {
        navigateMain({ pageId: "written-chat", section: "chat", quickSwitchIndex: Number(digit[1]) });
        return;
      }
      if (overlayViews) {
        overlayViews.setTerminal({ toggle: true });
        return;
      }
      if (contents !== mainWindow.webContents && contents.isFocused()) mainWindow.webContents.focus();
      sendMainEvent("shell.terminal.toggle", { source: "shortcut" });
    });
  };
  bindKeyboardShortcuts(mainWindow.webContents);
  let pluginHotUpdateService: PluginHotUpdateService | undefined;
  const views = new EmbeddedViewManager({
    window: mainWindow,
    preloadPath,
    encodeCapture,
    zoomFactor: appliedUiZoom,
    onViewEvent(id, event) {
      if (event.state === "reclaimed") {
        logShell("info", `view reclaimed: id=${id} idleMs=${event.idleMs}`);
      } else {
        logShell(event.state === "responsive" ? "info" : event.state === "gone" ? "error" : "warn",
          `embedded view ${id} ${event.state}${event.state === "gone" ? `: ${event.reason} (exit ${event.exitCode})` : ""}`);
      }
      sendMainEvent("shell.view.state", { id, ...event });
    },
    onPluginUiHealth(event) {
      if (!event.mountKey || capabilities().runtimeLocation !== "local" || !localThrone?.reportPluginUiHealth) return;
      const healthState = event.reason === "mounting" || event.reason === "loaded" || event.reason === "cancelled"
        ? event.reason
        : "failed";
      void localThrone.reportPluginUiHealth({
        pluginId: event.pluginId,
        mountKey: event.mountKey,
        healthy: event.healthy,
        state: healthState,
        viewId: event.id,
      }).catch(() => {});
    },
    onActiveModalChange: () => {
      preview?.refresh();
      syncOverlayModalSuspension();
    },
    onActivityChange: () => {
      pluginHotUpdateService?.notifyShellActivityChanged();
    },
    async bindView(view, url, id) {
      bindNativeContextMenu(view.webContents);
      staticProtocol.useSession(view.webContents.session.protocol);
      bindKeyboardShortcuts(view.webContents, id === GROUPS_PLUGIN_ID);
      forwardConsole(view.webContents, `view ${id ?? url.host}`, ["error"]);
      if (!id) return;
      const revision = runtimeRevision;
      const page = options.throne ? await pluginPage(options.throne, id) : undefined;
      if (revision !== runtimeRevision || view.webContents.isDestroyed()) throw unavailable("Runtime changed during view mount.");
      if (!page || !sameDocument(new URL(page.url), url.href) || (page.modes && !page.modes.includes("embedded"))) {
        throw forbidden("The embedded document does not match the plugin UI entry.");
      }
      mountPlugin(id, page.mountKey, page.root);
      const contentsId = view.webContents.id;
      pages.set(contentsId, { ...page, documentId: randomUUID() });
      view.webContents.once("destroyed", () => pages.delete(contentsId));
      const handlers: WindowHandlers = !standalone && isOfficialPluginId(page.id) ? [
        ...ipcHandlers,
        [SKY_IPC.FEEDBACK_CAPTURE_AND_OPEN, () => {
          const { width, height } = view.getBounds();
          if (mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized() ||
              width <= 0 || height <= 0 || !views.isVisibleWebContents(contentsId)) {
            throw forbidden("仅当前可见的内嵌插件页可请求截屏反馈。");
          }
          return captureAndOpenFeedback();
        }],
      ] : ipcHandlers;
      bindWindowIpc(ipcMain, view.webContents, url, handlers);
      watchPage(view.webContents, { callerId: id, callerKind: "ui", windowKind: "embedded", expectedPluginVersion: page.version, webContentsId: contentsId });
    },
    createView: ({ preloadPath: viewPreload, partition, official, zoomFactor }) => {
      const view = new WebContentsView({
        webPreferences: {
          preload: viewPreload,
          partition,
          ...(official && { additionalArguments: homeArguments() }),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
          zoomFactor,
        },
      });
      return view;
    },
  });

  const sendToPage = (contentsId: number, topic: string, payload: unknown) => {
    if (contentsId === mainWindow.webContents.id) sendMainEvent(topic, payload);
    else if (!overlayViews?.sendToWebContents(contentsId, topic, payload)) {
      views.sendToWebContents(contentsId, topic, payload);
    }
  };
  if (!standalone) {
    preview = new PreviewViewManager({
      create: partition => {
        const view = new WebContentsView({
          webPreferences: { partition, sandbox: true, nodeIntegration: false, contextIsolation: true, spellcheck: false, zoomFactor: appliedUiZoom },
        });
        bindNativeContextMenu(view.webContents);
        return view;
      },
      getZoom: () => appliedUiZoom,
      mount: view => { mainWindow.contentView.addChildView(view); views.ensureOverlayOnTop(); },
      unmount: view => { if (!mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view); },
      isCurrent: ({ webContentsId, documentId }) => !mainWindow.isDestroyed() && documentId ===
        (webContentsId === mainWindow.webContents.id ? hostDocument : pages.get(webContentsId)?.documentId),
      surface: owner => {
        if (mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized() ||
          hostDialogOpen || notificationOpen || evaluationOpen || marketPublishOpen || quickFeedbackOpen ||
          pageTurnInFlight || terminalDockOpen || nativeDialogs) return;
        const { width, height } = mainWindow.getContentBounds();
        const viewport = { x: 0, y: 0, width, height };
        const parent = owner.webContentsId === mainWindow.webContents.id ? viewport : views.previewParentBounds(owner.webContentsId);
        const contents = electron.webContents.fromId(owner.webContentsId);
        if (parent && contents && !contents.isDestroyed()) return { parent, window: viewport, zoom: contents.getZoomFactor() };
      },
      changed: (owner, event) => sendToPage(owner.webContentsId, PREVIEW_CHANGED_EVENT, event),
      openExternal: url => shell.openExternal(url),
    });
    const refreshPreview = () => preview?.refresh();
    mainWindow.on("hide", refreshPreview).on("minimize", refreshPreview).on("show", refreshPreview)
      .on("restore", refreshPreview).on("resize", refreshPreview);
  }

  async function withNativeDialog<T>(show: () => Promise<T>, fromQuickFeedback = false): Promise<T> {
    nativeDialogs++;
    if (fromQuickFeedback) quickFeedbackNativeDialogs++;
    preview?.refresh();
    syncOverlayModalSuspension();
    try { return await show(); }
    finally {
      nativeDialogs--;
      if (fromQuickFeedback) quickFeedbackNativeDialogs--;
      preview?.refresh();
      syncOverlayModalSuspension();
      if (nativeDialogs === 0) pluginHotUpdateService?.notifyShellActivityChanged();
    }
  }

  function releaseDrawerTerminals(context: SkyInvokeContext) {
    const terminals = drawerTerminals.get(context.webContentsId);
    drawerTerminals.delete(context.webContentsId);
    for (const terminalId of terminals ?? [])
      void options.throne?.call("vortex.core", "terminal.ack", { terminalId, release: true }, context).catch(() => {});
  }

  function releaseScopedTerminals(webContentsId: number) {
    const nodes = scopedWorkbench.get(webContentsId);
    scopedWorkbench.delete(webContentsId);
    for (const nodeId of nodes ?? []) releaseScopedTerminal(nodeId, webContentsId);
  }

  function releaseScopedTerminal(nodeId: string, webContentsId: number) {
    void options.runtime?.callNode(nodeId, "terminal.ack", { release: true },
      { callerId: "host", callerKind: "host", windowKind: "host", webContentsId }).catch(() => {});
  }

  function watchPage(contents: Electron.WebContents, context: SkyInvokeContext) {
    const release = () => {
      if (mobileDetailOwner === context.webContentsId) setMobileDetailOwner();
      preview?.releaseOwner(context.webContentsId);
      releaseScopedTerminals(context.webContentsId);
      releaseDrawerTerminals(context);
      if (workbenchWindows.delete(context.webContentsId)) {
        void options.throne?.call("vortex.core", "terminal.ack", { release: true }, context).catch(() => {});
      }
    };
    const replaceDocument = () => {
      const bound = pages.get(context.webContentsId);
      if (bound) pages.set(context.webContentsId, { ...bound, documentId: randomUUID(), secretaryNotifyReady: false });
      else if (contents === mainWindow.webContents) {
        hostDocument = randomUUID();
        views.hideAll();
      }
      release();
    };
    contents.once("destroyed", release);
    contents.on("render-process-gone", replaceDocument);
    contents.on("did-start-navigation", (event, _url, inPage, mainFrame) => {
      if ((event.isMainFrame ?? mainFrame) && !(event.isSameDocument ?? inPage)) replaceDocument();
    });
  }

  const feedback = standalone ? undefined : new FeedbackService({
    appVersion: options.appVersion ?? app.getVersion(), window: mainWindow, dialog, shell, throne: options.throne,
    getPreferences: () => activePreferences().get(),
    getShellLogPath: options.getShellLogPath, flushShellLog: flushProcessLog,
  });
  let updateService: DesktopUpdateService | undefined;
  const updateCenterMarket = ownsUpdates && localThrone
    ? new UpdateCenterMarketService({
        throne: localThrone,
        onChange: (snapshot) => { if (localUpdates()) sendMainEvent(UPDATE_CENTER_MARKET_CHANGED_EVENT, snapshot); },
      })
    : undefined;
  const smokeOrigin = smokeUpdateOrigin();
  const smokeUpdatesEnabled = !!smokeOrigin;
  const checkShellUiIdle = (targetPluginId: string): { idle: boolean; reasons: PluginHotUpdateBlockReason[] } => {
    const reasons = new Set<PluginHotUpdateBlockReason>();
    if (pageTurnInFlight) reasons.add("page-turn");
    if (hostBlockingModalOpen || nativeDialogs > 0) reasons.add("modal-open");
    if (evaluationOpen && mountedEvaluationPluginId === targetPluginId) reasons.add("modal-open");
    if (marketPublishOpen && mountedMarketPublishPluginId === targetPluginId) reasons.add("modal-open");
    for (const reason of views.getPluginUiActivity(targetPluginId).reasons) reasons.add(reason);
    for (const reason of options.getExtraPluginUiActivity?.(targetPluginId).reasons ?? []) reasons.add(reason);
    return { idle: reasons.size === 0, reasons: [...reasons] };
  };
  const scheduleMarketUpdateRefresh = () => {
    if (!localUpdates() || !updateCenterMarket) return;
    const snap = updateCenterMarket.getSnapshot();
    if (snap.checkedAt === undefined && !snap.catalogUnavailable) return;
    if (marketMutationRefreshTimer) clearTimeout(marketMutationRefreshTimer);
    marketMutationRefreshTimer = setTimeout(() => {
      marketMutationRefreshTimer = undefined;
      void updateCenterMarket.refresh({ refreshCatalog: false }).catch(() => undefined);
    }, 120);
    marketMutationRefreshTimer.unref?.();
  };
  const flushStandalonePendingHealthCancelled = () => {
    const pending = standalonePendingHealth;
    if (!pending) return;
    standalonePendingHealth = undefined;
    void options.throne?.reportPluginUiHealth?.({
      pluginId: pending.pluginId,
      mountKey: pending.mountKey,
      healthy: true,
      state: "cancelled",
      viewId: pending.viewId,
    }).catch(() => {});
  };
  const reloadStandaloneToPage = (nextPage: PluginPage) => {
    if (!standalone || !pluginId || mainWindow.isDestroyed()) return;
    const nextUrl = new URL(nextPage.url);
    if (sameDocument(currentDocumentUrl, nextUrl.href)) return;
    if (standaloneKeepAlive || standaloneBlockingModalOpen) {
      standalonePendingReload = nextPage;
      return;
    }
    standalonePendingReload = undefined;
    flushStandalonePendingHealthCancelled();
    const seq = ++standaloneReloadSeq;
    currentDocumentUrl = nextUrl;
    updateWindowIpcDocumentUrl(ipcMain, mainWindow.webContents.id, currentDocumentUrl);
    pages.set(mainWindow.webContents.id, { id: nextPage.id, version: nextPage.version, mountKey: nextPage.mountKey, documentId: randomUUID() });
    const standaloneViewId = `standalone-${mainWindow.webContents.id}`;
    const reportHealth = (healthy: boolean, state: "mounting" | "loaded" | "failed" | "cancelled") => {
      void options.throne?.reportPluginUiHealth?.({
        pluginId: nextPage.id,
        mountKey: nextPage.mountKey,
        healthy,
        state,
        viewId: standaloneViewId,
      }).catch(() => {});
    };
    standalonePendingHealth = { pluginId: nextPage.id, mountKey: nextPage.mountKey, viewId: standaloneViewId };
    reportHealth(true, "mounting");
    void mainWindow.loadURL(nextUrl.href).then(
      () => {
        if (seq !== standaloneReloadSeq) return;
        standalonePendingHealth = undefined;
        if (mainWindow.isDestroyed()) reportHealth(true, "cancelled");
        else reportHealth(true, "loaded");
      },
      (error: unknown) => {
        if (seq !== standaloneReloadSeq) return;
        standalonePendingHealth = undefined;
        const err = error as { code?: unknown; errno?: unknown; message?: unknown } | undefined;
        const aborted = err?.code === "ERR_ABORTED" || err?.errno === -3 ||
          (typeof err?.message === "string" && /ERR_ABORTED|\(-3\)/.test(err.message));
        if (mainWindow.isDestroyed() || aborted) reportHealth(true, "cancelled");
        else reportHealth(false, "failed");
      },
    );
  };
  if (ownsUpdates) {
    const isPackaged = Boolean(app.isPackaged);
    const release = await (options.desktopRelease ?? resolveDesktopRelease(isPackaged ? process.resourcesPath : undefined, options.standalonePlugin));
    const buildTrust = smokeUpdatesEnabled ? undefined : release.buildTrust;
    const updatesBlocked = !!buildTrust && buildTrust.reason !== "official";
    const envOrigin = updatesBlocked ? undefined : smokeOrigin || process.env.HIKOO_MARKET_ORIGIN?.trim() || undefined;
    const resolvedReleasePubKey = smokeUpdatesEnabled
      ? options.releasePublicKeyPem?.trim() || process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM?.trim() || release.releasePublicKeyPem
      : release.releasePublicKeyPem;
    const egressEndpoint = async () => await localThrone?.call("vortex.core", "network.egress.endpoint", {},
      { callerKind: "host", callerId: "host", windowKind: "host" }) as NetworkEgressEndpoint | undefined;
    if (options.updateService) {
      updateService = options.updateService;
    } else {
      const resolvedVersion = options.appVersion ?? app.getVersion();
      try {
        updateService = new DesktopUpdateService({
          buildTrust, origin: envOrigin, allowLoopbackHttp: smokeUpdatesEnabled,
          currentVersion: resolvedVersion,
          standalonePlugin: options.standalonePlugin,
          linuxInstallFormat: process.platform === "linux"
            ? detectLinuxInstallFormat({ execPath: app.getPath("exe"), env: process.env, isPackaged }) : undefined,
          downloadsDir: app.getPath("downloads"),
          clientKeyPath: defaultClientKeyPath(hikooHome),
          egressEndpoint,
          releasePublicKeyPem: resolvedReleasePubKey,
          requireSignature: isPackaged,
          verifyNativeSignature: options.verifyNativeUpdateSignature ?? isPackaged,
          requireWindowsAuthenticode: options.requireWindowsAuthenticode,
          onChange: (state) => { if (localUpdates()) sendMainEvent(UPDATE_CHANGED_EVENT, state); },
          openPath: (filePath) => shell.openPath(filePath),
          showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
          installAndRestart: options.installAndRestart,
          quitForInstaller: options.quitForInstaller,
        });
      } catch (error) {
        logShell("warn", `update checker disabled: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (options.pluginHotUpdateService) {
      pluginHotUpdateService = options.pluginHotUpdateService;
    } else if (
      localThrone?.syncPluginHotUpdateManifest &&
      localThrone.stagePluginHotUpdate &&
      localThrone.discardStagedPluginHotUpdate &&
      localThrone.checkPluginSwitchAdmission &&
      localThrone.updatePluginHotUpdateUiActivity &&
      localThrone.commitPluginHotUpdate &&
      localThrone.applyWithdrawnPluginRollback &&
      localThrone.getPluginHotUpdateDaemonState
    ) {
      const hotThrone = localThrone as Required<Pick<
        SkyThrone,
        | "syncPluginHotUpdateManifest"
        | "stagePluginHotUpdate"
        | "discardStagedPluginHotUpdate"
        | "checkPluginSwitchAdmission"
        | "updatePluginHotUpdateUiActivity"
        | "commitPluginHotUpdate"
        | "applyWithdrawnPluginRollback"
        | "getPluginHotUpdateDaemonState"
      >>;
      try {
        const envChannel = process.env.HIKOO_UPDATE_CHANNEL === "beta" ? "beta" : "stable";
        pluginHotUpdateService = new PluginHotUpdateService({
          throne: hotThrone,
          origin: envOrigin, updatesBlocked,
          channel: updateService?.getState().channel ?? envChannel,
          allowLoopbackHttp: smokeUpdatesEnabled,
          releasePublicKeyPem: resolvedReleasePubKey,
          downloadsDir: join(hikooHome, "cache", "plugin-hot-updates"),
          egressEndpoint,
          checkShellUiIdle,
          onChange: (state) => { if (localUpdates()) sendMainEvent(PLUGIN_HOT_UPDATE_CHANGED_EVENT, state); },
        });
      } catch (error) {
        logShell("warn", `plugin hot-update service disabled: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const overlayRoot = staticDir ?? mounts?.app;
  if (!standalone && overlayRoot &&
      existsSync(join(overlayRoot, "notification-center.html")) &&
      existsSync(join(overlayRoot, "terminal-drawer.html"))) {
    overlayViews = new ShellOverlayViewsController({
      window: mainWindow,
      views,
      preferences: { get: () => activePreferences().get() },
      staticProtocol,
      preloadPath,
      homeArguments,
      zoomFactor: () => appliedUiZoom,
      hasQuickFeedbackOverlay: ["quick-feedback.html", "quick-feedback.js", "quick-feedback.css"]
        .every(file => existsSync(join(overlayRoot, file))),
      initialPrefsArg: () => {
        const cur = activePreferences().get();
        const dark = cur.theme === "night" || (cur.theme === "system" && nativeTheme.shouldUseDarkColors);
        return `--hikoo-initial-prefs=${JSON.stringify({
          frame: cur.windowFrame === "borderless" ? "borderless" : "book",
          theme: dark ? "night" : "day",
          density: cur.density === "comfortable" ? "comfortable" : "compact",
        })}`;
      },
      WebContentsView,
      resolveEvaluationDocument: async () => {
        if (!evaluationEnabled || !options.throne) return undefined;
        const revision = runtimeRevision;
        const evalPage = await capabilityPluginPage(options.throne, EVALUATION_CAPABILITY, "evaluation");
        if (revision !== runtimeRevision || !evalPage || (evalPage.modes && !evalPage.modes.includes("embedded"))) return undefined;
        mountPlugin(evalPage.id, evalPage.mountKey, evalPage.root);
        const evalUrl = new URL(evalPage.url);
        evalUrl.hash = "overlay=evaluation";
        return { url: evalUrl, meta: evalPage };
      },
      resolveMarketPublishDocument: async () => {
        if (!options.throne) return undefined;
        const revision = runtimeRevision;
        const marketPage = await capabilityPluginPage(options.throne, MARKET_CAPABILITY, "market");
        if (revision !== runtimeRevision || !marketPage || (marketPage.modes && !marketPage.modes.includes("embedded"))) return undefined;
        mountPlugin(marketPage.id, marketPage.mountKey, marketPage.root);
        const publishUrl = new URL(marketPage.url);
        publishUrl.hash = "overlay=publish";
        return { url: publishUrl, meta: marketPage };
      },
      bindOverlayView(view, url, layer: ManagedOverlayLayer, meta?: unknown) {
        bindNativeContextMenu(view.webContents);
        if (layer === "quick-feedback") {
          forwardConsole(view.webContents, `overlay ${layer}`, ["error"]);
          bindWindowIpc(ipcMain, view.webContents, url, ipcHandlers.filter(([channel]) => QUICK_FEEDBACK_CHANNELS.has(channel)));
          return;
        }
        if (layer === "evaluation-drawer" || layer === "market-publish-drawer") {
          const pluginOverlayPage = meta as PluginPage | undefined;
          const contentsId = view.webContents.id;
          if (pluginOverlayPage) {
            if (layer === "evaluation-drawer") mountedEvaluationPluginId = pluginOverlayPage.id;
            else mountedMarketPublishPluginId = pluginOverlayPage.id;
            pages.set(contentsId, { id: pluginOverlayPage.id, version: pluginOverlayPage.version,
              mountKey: pluginOverlayPage.mountKey, documentId: randomUUID() });
            view.webContents.once("destroyed", () => pages.delete(contentsId));
          }
          bindKeyboardShortcuts(view.webContents);
          forwardConsole(view.webContents, `overlay ${layer}`, ["error"]);
          bindWindowIpc(ipcMain, view.webContents, url, ipcHandlers);
          watchPage(view.webContents, {
            callerId: pluginOverlayPage?.id ?? "",
            callerKind: "ui",
            windowKind: "embedded",
            expectedPluginVersion: pluginOverlayPage?.version,
            webContentsId: contentsId,
          });
          return;
        }
        bindKeyboardShortcuts(view.webContents);
        forwardConsole(view.webContents, `overlay ${layer}`, ["error"]);
        bindWindowIpc(ipcMain, view.webContents, url, ipcHandlers);
        watchPage(view.webContents, {
          callerId: "host",
          callerKind: "host",
          windowKind: "host",
          webContentsId: view.webContents.id,
        });
      },
      onStateChange(state) {
        const drawerChanged = evaluationOpen !== state.evaluationOpen || marketPublishOpen !== state.marketPublishOpen;
        notificationOpen = state.notificationOpen;
        terminalDockOpen = state.terminalOpen;
        evaluationOpen = state.evaluationOpen;
        marketPublishOpen = state.marketPublishOpen;
        quickFeedbackOpen = state.quickFeedbackOpen;
        if (notificationOpen || !state.quickFeedbackAvailable) pendingQuickFeedbackCapture = undefined;
        preview?.refresh();
        sendMainEvent("shell.overlay.state", state);
        if (drawerChanged) pluginHotUpdateService?.notifyShellActivityChanged();
      },
    });
    mainWindow.on("resize", () => overlayViews?.refreshBounds());
  }
  // One global zoom factor drives the host shell, embedded views, overlays and previews together.
  const applyUiZoom = (zoom: number) => {
    appliedUiZoom = normalizeZoomFactor(zoom);
    if (!mainWindow.isDestroyed()) applyZoomFactor(mainWindow.webContents, appliedUiZoom);
    views.setZoomFactor(appliedUiZoom);
    overlayViews?.applyZoom(appliedUiZoom);
    preview?.setZoomFactor(appliedUiZoom);
  };
  const navigateWithOverlays = async (
    payload: ShellFocusPayload, evaluationOverlay: boolean, originLayer?: ManagedOverlayLayer | null,
  ) => {
    const fromEvalDrawer = originLayer === "evaluation-drawer";
    const fromMarketPublishDrawer = originLayer === "market-publish-drawer";
    const publishOverlayRoute = payload.pageId === "market" && payload.tab === "publish";
    if (fromEvalDrawer) await overlayViews?.setEvaluation({ open: false });
    if (fromMarketPublishDrawer) await overlayViews?.setMarketPublish({ open: false });
    if (overlayViews && publishOverlayRoute && !fromMarketPublishDrawer) {
      const next = await overlayViews.setMarketPublish({ open: true, request: { ...payload, originBookmark: activeBookmark } });
      if (next.marketPublishOpen) return;
    } else if (evaluationEnabled && overlayViews && !fromEvalDrawer && evaluationOverlay) {
      const next = await overlayViews.setEvaluation({ open: true, request: { ...payload, originBookmark: activeBookmark } });
      if (next.evaluationOpen) return;
    }
    navigateMain(payload);
  };
  const navigateFromTool = async (
    params: Record<string, unknown>, caller: SkyInvokeContext, originLayer?: ManagedOverlayLayer | null,
  ) => {
    const payload = normalizeNavigatePayload(params);
    if (payload.tab === "resume-seat" && (caller.pluginId !== "hikoo.library-of-ai" ||
        !pages.has(caller.webContentsId) || !(standalone ? mainWindow.isVisible() : views.isVisibleWebContents(caller.webContentsId)))) {
      throw forbidden("Seat resume navigation requires the visible Library workspace page.");
    }
    const evaluationOverlay = isLegacyEvaluationOverlayRoute(params.pageId, params.tab);
    if (standalone && options.navigateHost) await options.navigateHost(payload, evaluationOverlay);
    else await navigateWithOverlays(payload, evaluationOverlay, originLayer);
    return true;
  };
  const focusTerminalFromTool = async (params: Record<string, unknown>) => {
    const terminalId = terminalFocusId(params.terminalId);
    if (standalone) {
      if (!options.focusHostTerminal) throw forbidden("Host routing requires a host window.");
      await options.focusHostTerminal(terminalId);
    } else focusMainTerminal(terminalId);
    return true;
  };
  let feedbackCaptureInFlight = false;

  async function captureFeedbackSnapshot(
    originOverride?: unknown,
    hideQuickFeedback = false,
  ): Promise<FeedbackPrefillPayload | null> {
    if (standalone || !feedback || feedbackCaptureInFlight || mainWindow.isDestroyed()) return null;
    const controller = hideQuickFeedback ? overlayViews : undefined;
    if (hideQuickFeedback && (!controller || !quickFeedbackOpen || isBlockingModalActive())) return null;
    const recaptureRequest = hideQuickFeedback ? Symbol() : undefined;
    if (recaptureRequest) pendingQuickFeedbackCapture = recaptureRequest;
    feedbackCaptureInFlight = true;
    try {
      if (controller) {
        controller.setQuickFeedbackTemporarilyHidden(true);
        await delay(48);
        if (pendingQuickFeedbackCapture !== recaptureRequest || mainWindow.isDestroyed()) return null;
      }
      const originPageId = feedbackOriginPageId(originOverride ?? activeFeedbackPageId ?? activeBookmark);
      const capturedAt = new Date().toISOString();
      const { width, height } = mainWindow.getContentBounds();
      const visible = views.getVisibleViewInfo();
      const [image, embeddedImage] = await Promise.all([
        capturePageWithTimeout(() => mainWindow.webContents.capturePage(), 800),
        visible && views.capture(visible.id, 800),
      ]);
      if (mainWindow.isDestroyed() || (recaptureRequest && pendingQuickFeedbackCapture !== recaptureRequest)) return null;
      let shellImage: ShellCapturedViewImage | null = null;
      try {
        if (image && !image.isEmpty()) shellImage = { dataUrl: encodeCapture(image), width, height };
      } catch {}
      const embedded = visible && embeddedImage ? { viewId: visible.id, image: embeddedImage, bounds: visible.bounds } : null;
      return {
        originPageId,
        capture: {
          capturedAt, originPageId, viewport: { width, height }, shell: shellImage, embedded,
          degraded: !shellImage || Boolean(visible && !embedded),
        },
      };
    } finally {
      if (recaptureRequest && pendingQuickFeedbackCapture === recaptureRequest) pendingQuickFeedbackCapture = undefined;
      controller?.setQuickFeedbackTemporarilyHidden(false);
      feedbackCaptureInFlight = false;
    }
  }

  async function captureAndOpenFeedback(originOverride?: unknown): Promise<boolean> {
    const payload = await captureFeedbackSnapshot(originOverride);
    if (!payload || mainWindow.isDestroyed()) return false;
    activeFeedbackPageId = "feedback";
    overlayViews?.setNotification({ open: false });
    navigateMain({ pageId: "feedback" });
    sendMainEvent(FEEDBACK_PREFILL_EVENT, payload);
    return true;
  }

  function canOpenQuickFeedback(controller: ShellOverlayViewsController): boolean {
    return controller.isQuickFeedbackAvailable() && !mainWindow.isDestroyed() && !isBlockingModalActive() &&
      activeFeedbackPageId !== "feedback" && activePreferences().get().feedbackOrb !== false;
  }

  async function setQuickFeedback(params: Record<string, unknown>): Promise<Readonly<ShellOverlayState>> {
    const open = params.toggle === true ? !quickFeedbackOpen : params.open;
    if (open === false) return closeQuickFeedback();

    const controller = overlayViews;
    if (!controller) return CLOSED_OVERLAY_STATE;
    if (open !== true || quickFeedbackOpen || pendingQuickFeedbackCapture || !canOpenQuickFeedback(controller)) {
      return controller.getState();
    }

    if (notificationOpen) controller.setNotification({ open: false });
    const request = Symbol();
    pendingQuickFeedbackCapture = request;
    try {
      const originPageId = feedbackOriginPageId(params.originPageId ?? activeFeedbackPageId);
      controller.prepareQuickFeedback();
      const snapshot = params.capture === false ? null : await captureFeedbackSnapshot(originPageId);
      if (pendingQuickFeedbackCapture === request) await controller.waitForQuickFeedbackLoad();
      if (pendingQuickFeedbackCapture !== request || !canOpenQuickFeedback(controller)) return controller.getState();
      const { width, height } = mainWindow.getContentBounds();
      const capture = snapshot?.capture ?? {
        capturedAt: new Date().toISOString(), originPageId, viewport: { width, height },
        shell: null, embedded: null, degraded: true,
      };
      return controller.setQuickFeedback({ open: true, session: { seq: ++quickFeedbackSessionSeq, originPageId, capture } });
    } finally {
      if (pendingQuickFeedbackCapture === request) pendingQuickFeedbackCapture = undefined;
    }
  }

  const emitEvent = (topic: string, payload?: unknown, ownerCallerId?: string, terminalWebContentsId?: number): void => {
    if (topic === SECRETARY_REPLY_COMPLETED_EVENT) {
      if (standalone || ownerCallerId !== SECRETARY_REPLY_EVENT_OWNER) return;
      for (const [contentsId, page] of pages) {
        if (page.secretaryNotifyReady && views.getPluginIdForWebContents(contentsId) === GROUPS_PLUGIN_ID &&
            views.sendToWebContents(contentsId, topic, payload)) return;
      }
      const prefs = activePreferences().get();
      const notice = secretaryReplyNotice(payload, prefs);
      if (!notice) return;
      if (prefs.secretaryCompleteSound !== false) sendMainEvent("shell.sound.cue", { cue: "chime" });
      if (prefs.secretaryCompleteNotification !== false) showNativeNotification(notice);
      return;
    }
    if (topic === SHELL_NODE_EVENT || topic === SHELL_RUNTIME_CHANGED_EVENT) {
      if (!options.runtime || standalone || mainWindow.isDestroyed()) return;
      const event = topic === SHELL_NODE_EVENT ? payload as ShellNodeEvent : undefined;
      const original = event?.topic;
      const audience = original ? terminalEventAudience(original, event?.payload, false) : undefined;
      const mainId = mainWindow.webContents.id;
      const hasTerminal = (id: number) => !!event && (scopedWorkbench.get(id)?.has(event.nodeId) ||
        (event.nodeId === options.runtime!.target.hostId && workbenchWindows.has(id)));
      if (original && !ownerCallerId && (original === "harness.session.event" ||
          original === PLATFORM_ACCOUNT_CHANGED_EVENT || original === PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT)) return;
      const allowed = (id: number) => (terminalWebContentsId === undefined || terminalWebContentsId === id) &&
        (audience !== "peer" || terminalWebContentsId === id) &&
        (audience !== "workbench" || (!ownerCallerId && hasTerminal(id)));
      if (allowed(mainId) && (audience !== "main" || !ownerCallerId) &&
          (!original || canMainWindowReceiveEvent(original, ownerCallerId, false))) sendMainEvent(topic, payload);
      if (original !== NOTIFICATIONS_CHANGED_EVENT && (audience !== "main" || ownerCallerId)) {
        for (const [id, page] of pages) {
          if (id === mainId || !isOfficialPluginId(page.id) || !allowed(id)) continue;
          if (!ownerCallerId || ownerCallerId === callerKey({ callerKind: "plugin", callerId: page.id }))
            sendToPage(id, topic, payload);
        }
      }
      return;
    }
    const audience = terminalEventAudience(topic, payload, standalone);
    if (audience) {
      if (audience === "peer") {
        if (terminalWebContentsId !== undefined && (workbenchWindows.has(terminalWebContentsId) || options.runtime?.remote)) {
          sendToPage(terminalWebContentsId, topic, payload);
        }
        return;
      }
      if (audience === "workbench") {
        if (!ownerCallerId) for (const contents of workbenchWindows) sendToPage(contents, topic, payload);
        return;
      }
      if (audience === "main") {
        if (ownerCallerId) {
          views.broadcastEvent(topic, payload, ownerCallerId);
          return;
        }
        const openedPayload = payload as { focus?: boolean; session?: { terminalId?: string } } | undefined;
        if (topic === "terminal.opened" && openedPayload?.focus !== false && !mainWindow.isDestroyed()) {
          if (overlayViews) {
            overlayViews.setTerminal({
              open: true,
              focusTerminalId: openedPayload?.session?.terminalId,
            });
          } else {
            mainWindow.webContents.focus();
          }
        }
        sendMainEvent(topic, payload);
        overlayViews?.sendToLayer("terminal-drawer", topic, payload);
      }
      return;
    }
    if (options.throne && topic === "throne.plugin.updated") {
      const info = payload as { pluginId?: unknown; hotUpdate?: unknown; rolledBack?: unknown } | undefined;
      const id = info?.pluginId;
      const isHotOrRollback = info?.hotUpdate === true || info?.rolledBack === true;
      invalidatePluginPages(options.throne, isValidPluginId(id) ? id : undefined);
      if (isValidPluginId(id)) {
        const revision = runtimeRevision;
        void pluginPage(options.throne, id)
          .then((nextPage) => {
            if (revision !== runtimeRevision || mainWindow.isDestroyed()) return;
            if (nextPage) {
              mountPlugin(nextPage.id, nextPage.mountKey, nextPage.root);
              const keep = new Set<string>([...views.getMountedPluginMountKeys(id), nextPage.mountKey]);
              const currentStandalonePage = standalone && pluginId === id ? pages.get(mainWindow.webContents.id)?.mountKey : undefined;
              if (currentStandalonePage) keep.add(currentStandalonePage);
              staticProtocol.pruneVersions(id, keep);
              if (standalone && pluginId === id && isHotOrRollback) {
                reloadStandaloneToPage(nextPage);
              }
            } else {
              staticProtocol.pruneVersions(id, views.getMountedPluginMountKeys(id));
            }
          })
          .catch(() => {});
      }
      if (mountedEvaluationPluginId && id === mountedEvaluationPluginId) {
        mountedEvaluationPluginId = undefined;
        overlayViews?.disposeLayer("evaluation-drawer");
      }
      if (mountedMarketPublishPluginId && id === mountedMarketPublishPluginId) {
        mountedMarketPublishPluginId = undefined;
        overlayViews?.disposeLayer("market-publish-drawer");
      }
      if (localUpdates() && updateCenterMarket?.getSnapshot().checkedAt) {
        void updateCenterMarket.refresh({ refreshCatalog: false }).catch(() => undefined);
      }
    } else if (options.throne && (topic === "throne.reconnected" || topic === "throne.registry.changed")) {
      invalidatePluginPages(options.throne);
      if (topic === "throne.reconnected" && localUpdates() && updateCenterMarket?.getSnapshot().checkedAt) {
        void updateCenterMarket.refresh({ refreshCatalog: false }).catch(() => undefined);
      }
    } else if (topic === MARKET_CATALOG_REFRESHED_EVENT && localUpdates()) {
      void updateCenterMarket?.refresh({ refreshCatalog: false }).catch(() => undefined);
    }
    const platformAccountEvent = topic === PLATFORM_ACCOUNT_CHANGED_EVENT || topic === PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT;
    if ((topic === "harness.session.event" || platformAccountEvent) && !ownerCallerId) return;
    if (canMainWindowReceiveEvent(topic, ownerCallerId, standalone, pluginId)) {
      sendMainEvent(topic, payload);
      if (!ownerCallerId && topic === NOTIFICATIONS_CHANGED_EVENT) {
        overlayViews?.sendToLayer("notification-center", topic, payload);
      } else if (!ownerCallerId && topic === "throne.reconnected") {
        overlayViews?.broadcastEvent(topic, payload);
      }
    }
    if (topic !== NOTIFICATIONS_CHANGED_EVENT) {
      views.broadcastEvent(topic, payload, ownerCallerId, topic === "throne.reconnected" ? RECONNECT_STAGGER_MS : 0);
      const evalOwnerKey = mountedEvaluationPluginId
        ? callerKey({ callerKind: "plugin", callerId: mountedEvaluationPluginId })
        : undefined;
      if (!ownerCallerId || (evalOwnerKey && ownerCallerId === evalOwnerKey)) {
        overlayViews?.sendToLayer("evaluation-drawer", topic, payload);
      }
      const marketPublishOwnerKey = mountedMarketPublishPluginId
        ? callerKey({ callerKind: "plugin", callerId: mountedMarketPublishPluginId })
        : undefined;
      if (!ownerCallerId || (marketPublishOwnerKey && ownerCallerId === marketPublishOwnerKey)) {
        overlayViews?.sendToLayer("market-publish-drawer", topic, payload);
      }
    }
    if (topic === "throne.community.revoked" && ownerCallerId === undefined && !standalone && !mainWindow.isDestroyed() && options.throne) {
      const row = payload as { pluginId?: unknown; reason?: unknown } | undefined;
      const id = row?.pluginId;
      if (!isValidPluginId(id) || !id.startsWith("community.")) return;
      const throne = options.throne;
      const zh = activePreferences().get().locale.startsWith("zh");
      void withNativeDialog(() => dialog.showMessageBox(mainWindow, {
        type: "warning", title: zh ? "社区插件已停用" : "Community plugin disabled",
        message: id, detail: typeof row?.reason === "string" ? row.reason : undefined,
        buttons: zh ? ["关闭", "卸载插件", "撤销信任"] : ["Close", "Uninstall plugin", "Remove trust"], cancelId: 0, defaultId: 0,
      })).then(async ({ response }) => {
        if (response === 1) await uninstallAndForgetPlugin(id);
        else if (response === 2) await throne.untrustPublisher?.({ id });
      }).catch(error => dialog.showErrorBox(zh ? "AI 市集" : "Market of AI", error instanceof Error ? error.message : String(error)));
    }
  };

  let viewPrefs = initialPrefs;
  const onPreferences = (nextPrefs: UiPreferences) => {
    if (nextPrefs.feedbackOrb === false) closeQuickFeedback();
    syncNativeTheme(nativeTheme, nextPrefs);
    if (nextPrefs.locale !== appliedMenuLocale) {
      appliedMenuLocale = nextPrefs.locale;
      installZoomApplicationMenu(electron, preferences);
    }
    const nextZoom = normalizeZoomFactor(nextPrefs.uiZoom);
    if (nextZoom !== appliedUiZoom) applyUiZoom(nextZoom);
    if (!mainWindow.isDestroyed() && sameDocument(currentDocumentUrl, mainWindow.webContents.getURL())) {
      mainWindow.webContents.send(SKY_IPC.PREFS_CHANGED, nextPrefs);
    }
    overlayViews?.broadcastPreferences(nextPrefs);
    if (samePagePreferences(viewPrefs, nextPrefs)) return;
    viewPrefs = nextPrefs;
    views.broadcastPreferences(nextPrefs);
  };
  const unsubscribePrefs = activePreferences().subscribe(onPreferences);

  const resolveSenderContext = (sender: Electron.WebContents): SkyInvokeContext => {
    if (pendingRuntimeReset && sender.id !== mainWindow.webContents.id)
      throw unavailable("The runtime changed. Reopen the plugin to continue.");
    const embeddedPluginId = views.getPluginIdForWebContents(sender.id);
    if (embeddedPluginId) {
      return {
        callerId: embeddedPluginId,
        callerKind: "ui",
        pluginId: embeddedPluginId,
        windowKind: "embedded",
        expectedPluginVersion: pages.get(sender.id)?.version,
        webContentsId: sender.id,
      };
    }
    const overlayLayer = overlayViews?.isOverlayWebContents(sender.id);
    if (overlayLayer === "evaluation-drawer") {
      if (!mountedEvaluationPluginId) throw forbidden("No active evaluation plugin for overlay drawer.");
      return {
        callerId: mountedEvaluationPluginId,
        callerKind: "ui",
        pluginId: mountedEvaluationPluginId,
        windowKind: "embedded",
        expectedPluginVersion: pages.get(sender.id)?.version,
        webContentsId: sender.id,
      };
    }
    if (overlayLayer === "market-publish-drawer") {
      if (!mountedMarketPublishPluginId) throw forbidden("No active market plugin for publish overlay drawer.");
      return {
        callerId: mountedMarketPublishPluginId,
        callerKind: "ui",
        pluginId: mountedMarketPublishPluginId,
        windowKind: "embedded",
        expectedPluginVersion: pages.get(sender.id)?.version,
        webContentsId: sender.id,
      };
    }
    if (overlayLayer) {
      return {
        callerId: "host",
        callerKind: "host",
        windowKind: "host",
        webContentsId: sender.id,
      };
    }
    if (sender.id === mainWindow.webContents.id) {
      if (pluginId) {
        return {
          callerId: pluginId,
          callerKind: "ui",
          pluginId,
          windowKind: "standalone",
          expectedPluginVersion: pages.get(sender.id)?.version,
          webContentsId: sender.id,
        };
      }
      return {
        callerId: "host",
        callerKind: "host",
        windowKind: standalone ? "standalone" : "host",
        webContentsId: sender.id,
      };
    }
    throw forbidden("Unrecognized WebContents sender.");
  };

  function canUseMarketPage(ctx: SkyInvokeContext, page: MarketPage): boolean {
    if (standalone ? ctx.webContentsId !== mainWindow.webContents.id : !views.isVisibleWebContents(ctx.webContentsId)) return false;
    switch (ctx.pluginId) {
      case "hikoo.hand-of-ai":
        return (page === "skill" || page === "mcp") && (standalone || activeBookmark === "plugin-hikoo-hand-of-ai");
      case "hikoo.gate-of-ai": return page === "gate" && (standalone || activeBookmark === "plugin-hikoo-gate-of-ai");
      case "hikoo.path-of-ai":
        return (page === "identity" || page === "harness") && (standalone || activeBookmark === "plugin-hikoo-path-of-ai");
      case GROUPS_PLUGIN_ID:
        return (activeBookmark === "written-secretary" && (page === "secretary" || page === "channel")) ||
          (activeBookmark === "written-templates" && page === "templates");
      default: return false;
    }
  }

  function marketPageForPlugin(ctx: SkyInvokeContext, method: string, params: Record<string, unknown>): MarketPage | undefined {
    const page = method === "market.adopted.list" && params.type === undefined
      ? ADOPTED_MARKET_PAGES.get(activeBookmark) : requestedMarketPage(method, params);
    if (page && canUseMarketPage(ctx, page)) return page;
  }

  async function resolveMarketProviderId(): Promise<string | undefined> {
    if (!options.throne) return undefined;
    return capabilityPluginId(options.throne, MARKET_CAPABILITY, "market");
  }

  async function openTool(params: Record<string, unknown>) {
    if (!capabilities().nativeWindowControls) throw notSupported("Standalone windows require the local runtime.");
    if (typeof params.pluginId !== "string") throw invalidArgument("A plugin ID is required.");
    if (!options.openTool) throw notSupported("Opening a standalone tool is unavailable.");
    await options.openTool(params.pluginId);
    return true;
  }

  async function managePlugin(method: string, params: Record<string, unknown>) {
    const throne = options.throne;
    const route = pluginManagementRoutes.get(method);
    if (!throne || !route) throw notSupported(`Plugin management route "${method}" is unavailable.`);
    const action = method.slice("throne.plugins.".length);
    const changesPages = PLUGIN_CHANGE_ACTIONS.has(action);
    const id = action === "install" ? (params.signature as { pluginId?: unknown } | undefined)?.pluginId : params.id;
    if (action === "setEnabled" && params.enabled === false && isValidPluginId(id) && checkShellUiIdle(id).reasons.includes("dirty-view")) {
      throw failedPrecondition("Save or discard unsaved edits before disabling the plugin.", { pluginId: id, reason: "dirty-view" });
    }
    if (action === "rollback" && isValidPluginId(id)) {
      const { idle, reasons } = checkShellUiIdle(id);
      params = { ...params, uiIdle: idle, uiBlockReasons: reasons };
    }
    if (changesPages) invalidatePluginPages(throne);
    let response: unknown;
    try {
      const result = route(throne, params, activePreferences().get().locale);
      if (result === undefined) throw notSupported(`Plugin management route "${method}" is unavailable.`);
      response = await result;
      if (isValidPluginId(id) && (action === "uninstall" || (action === "setEnabled" && params.enabled === false))) {
        try {
          views.disposePlugin(id);
          await options.closeTool?.(id);
        } catch (error) {
          logShell("warn", `Could not close the window for ${id}: ${String(error)}`);
        }
      }
    } finally {
      if (changesPages) invalidatePluginPages(throne);
    }
    if (changesPages) {
      const emit = standalone ? options.emitMainEvent : sendMainEvent;
      emit?.("shell.plugins.changed", { action, pluginId: id });
    }
    return response;
  }

  async function readMarketPluginInventory(type: MarketExecutableType, canUsePage: (page: MarketPage) => boolean) {
    const page = type === "channel" ? "channel" : "harness";
    if (!canUsePage(page)) throw forbidden("This document cannot access this type of plugin.");
    const throne = options.throne;
    if (!throne?.getPluginInventory) throw notSupported("Plugin inventory is unavailable.");
    const { plugins } = await throne.getPluginInventory(activePreferences().get().locale);
    if (!canUsePage(page)) throw forbidden("This document can no longer access this type of plugin.");
    return plugins;
  }

  async function listMarketPlugins({ expectedType }: Record<string, unknown>, canUsePage: (page: MarketPage) => boolean) {
    if (expectedType !== "channel" && expectedType !== "harness_adapter") {
      throw invalidArgument("Expected a channel or harness adapter type.");
    }
    const inventory = await readMarketPluginInventory(expectedType, canUsePage);
    const plugins = inventory.filter(plugin => matchesMarketPluginType(plugin, expectedType)).map(({
      id, name, description, kind, source, enabled, activeVersion, versions, signatureStatus, publisher, error, capabilities,
    }) => ({
      id, name, description, kind, source, enabled, activeVersion, signatureStatus, publisher, loadError: error, capabilities,
      installedVersions: versions.map(({ version }) => ({ version })),
    }));
    return { plugins };
  }

  async function uninstallAndForgetPlugin(pluginId: string) {
    await managePlugin("throne.plugins.uninstall", { id: pluginId });
    try {
      const market = await resolveMarketProviderId();
      if (market) await options.throne?.call(market, "market.adopted.forgetPlugin", { pluginId }, { callerId: "host", callerKind: "host" });
    } catch (error) {
      logShell("warn", `Could not clear the market receipt for ${pluginId}: ${String(error)}`);
    }
  }

  async function manageMarketPlugin(method: string, params: Record<string, unknown>, canUsePage: (page: MarketPage) => boolean) {
    const { pluginId, expectedType, enabled } = params;
    if (!isValidPluginId(pluginId) || (expectedType !== "channel" && expectedType !== "harness_adapter")) {
      throw invalidArgument("Expected a plugin ID and a channel or harness adapter type.");
    }
    const inventory = await readMarketPluginInventory(expectedType, canUsePage);
    const target = inventory.find(plugin => plugin.id === pluginId);
    const install = method === "market.plugin.installBundled";
    if (!target || (target.source === "available") !== install) throw notFound(install ? "No bundled plugin available." : "Plugin is not installed.");
    if (!matchesMarketPluginType(target, expectedType)) throw forbidden("Plugin type does not match this market bookmark.");
    if (install) {
      await managePlugin("throne.plugins.installBundled", { id: pluginId });
      return { id: pluginId, installed: true };
    }
    if (method === "market.plugin.setEnabled") {
      if (typeof enabled !== "boolean") throw invalidArgument("Expected an enabled boolean.");
      await managePlugin("throne.plugins.setEnabled", { id: pluginId, enabled });
      return { id: pluginId, enabled };
    }
    await uninstallAndForgetPlugin(pluginId);
    return { id: pluginId, removed: true, dataPreserved: true };
  }

  async function delegate(id: string, method: string, params: Record<string, unknown>, context: SkyInvokeContext) {
    const throne = options.runtime?.throne.active ?? options.throne!;
    const revision = runtimeRevision;
    const result = await throne.call(id, method, params, context);
    if (id === "vortex.core" && method === "identities.remove" && typeof params.identity === "string" && params.identity) {
      try {
        const market = await capabilityPluginId(throne, MARKET_CAPABILITY, "market");
        if (market) {
          await throne.call(
            market,
            "market.adopted.forget",
            { type: "identity_template", localId: params.identity },
            { callerId: "host", callerKind: "host" },
          );
        }
      } catch (error) {
        logShell("warn", `Could not clear the market receipt for identity ${params.identity}: ${String(error)}`);
      }
    }
    if (id === "vortex.core" && typeof params.terminalId === "string" &&
        overlayViews?.isOverlayWebContents(context.webContentsId) === "terminal-drawer") {
      const terminals = drawerTerminals.get(context.webContentsId);
      if (method === "terminal.attach" && !(result as { attachId?: string } | undefined)?.attachId) {
        if (revision === runtimeRevision && electron.webContents.fromId(context.webContentsId))
          drawerTerminals.set(context.webContentsId, (terminals ?? new Set<string>()).add(params.terminalId));
        else void throne.call(id, "terminal.ack", { terminalId: params.terminalId, release: true }, context).catch(() => {});
      }
      if (method === "terminal.kill" || (method === "terminal.ack" && params.release === true)) terminals?.delete(params.terminalId);
    }
    if (id === "vortex.core" && usesWorkbench(method, params, result)) {
      if (revision === runtimeRevision && electron.webContents.fromId(context.webContentsId)) workbenchWindows.add(context.webContentsId);
      else void throne.call("vortex.core", "terminal.ack", { release: true }, context).catch(() => {});
    }
    return result;
  }

  async function reviewCommunityPublisher(params: Record<string, unknown>, stillVisible: () => boolean) {
    const throne = options.throne;
    if (!throne?.reviewMarketPublisher || !throne.confirmMarketPublisher || !activePreferences().get().showCommunityExecutablePlugins || !stillVisible()) {
      throw forbidden("This window cannot review a community publisher.");
    }
    const pin = communityPinSchema.parse(params);
    const review = await throne.reviewMarketPublisher(pin);
    const zh = activePreferences().get().locale.startsWith("zh");
    const details = [
      "@" + review.ownerGithub + " (#" + review.ownerGithubId + ")",
      "Git: " + review.build.source_repo + " @ " + review.build.source_commit,
      (zh ? "构建证明 " : "Build proof ") + review.build.build_mode,
      (zh ? "归档摘要 " : "Archive SHA-256 ") + review.archiveSha256,
      (zh ? "能力 " : "Capability ") + (review.kind === "channel" ? "channel.provider" : "harness.adapter"),
      ...(review.targetId ? [(zh ? "Harness 目标 " : "Harness target ") + review.targetId] : []),
      (zh ? "出站主机 " : "Egress hosts ") + (review.egressHosts.join(", ") || (zh ? "无" : "None")),
      ...(review.previousSpki ? [(zh ? "旧 SPKI " : "Previous SPKI ") + review.previousSpki] : []),
      (zh ? "新 SPKI " : "New SPKI ") + review.nextSpki,
    ];
    let confirmed = false;
    if (stillVisible() && !mainWindow.isDestroyed()) {
      const selection = await withNativeDialog(() => dialog.showMessageBox(mainWindow, {
        type: "warning", title: zh ? "市场发布者信任" : "Market of AI publisher trust",
        message: (review.previousSpki ? (zh ? "发布者密钥已轮换" : "Publisher key rotated") : (zh ? "信任社区发布者" : "Trust community publisher")) +
          "\n" + review.pluginId + " @ " + review.version,
        detail: details.join("\n"), buttons: zh ? ["取消", "确认信任"] : ["Cancel", "Confirm trust"], cancelId: 0, defaultId: 0,
      }));
      confirmed = selection.response === 1 && stillVisible() && activePreferences().get().showCommunityExecutablePlugins === true;
    }
    return throne.confirmMarketPublisher(review.token, confirmed);
  }

  const notifications = createNativeNotifications(electron.Notification);
  const showNativeNotification = (params: Record<string, unknown>) => {
    const { title, body, navigate } = nativeNotificationPayload(params);
    if (mainWindow.isDestroyed()) return { shown: false };
    const shown = notifications.show({ title, body, silent: true }, () => {
      if (mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      if (navigate) navigateMain(navigate);
    });
    return { shown };
  };
  const windowFocusState = (webContentsId: number) => {
    const available = !mainWindow.isDestroyed() && !mainWindow.isMinimized();
    return {
      focused: available && mainWindow.isFocused(),
      visible: available && mainWindow.isVisible(),
      viewVisible: views.isVisibleWebContents(webContentsId),
      activeBookmark,
    };
  };

  const routeInvoke = async (
    method: string,
    params: Record<string, unknown>,
    invokeContext: SkyInvokeContext,
  ): Promise<unknown> => {
    const isMainHost = invokeContext.callerKind === "host" && invokeContext.webContentsId === mainWindow.webContents.id;
    if (method === "shell.runtime.getCapabilities") return capabilities();
    const officialEmbedded = invokeContext.windowKind === "embedded" && isOfficialPluginId(invokeContext.pluginId) &&
      pages.has(invokeContext.webContentsId);
    if (method.startsWith("shell.runtime.")) {
      if (standalone || !options.runtime || (!isMainHost && !(officialEmbedded && PLUGIN_RUNTIME_METHODS.has(method))))
        throw forbidden("This window cannot access the runtime selection.");
      if (method === "shell.runtime.openWindow") {
        if (typeof params.target !== "string" || !params.target)
          throw invalidArgument("A runtime target is required.");
        if (!options.openRuntimeWindow) throw notSupported("Opening a runtime window requires the desktop host.");
        return options.openRuntimeWindow(params.target);
      }
      return options.runtime.invoke(method, params);
    }
    if (method === "shell.node.invoke") {
      if (standalone || !options.runtime || (!isMainHost && !officialEmbedded))
        throw forbidden("This window cannot access scoped runtime calls.");
      const { nodeId, method: targetMethod, params: args } = params;
      if (typeof nodeId !== "string" || !nodeId || typeof targetMethod !== "string" || !targetMethod.trim() ||
          (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))))
        throw invalidArgument("A runtime node, method and optional parameters are required.");
      const id = invokeContext.webContentsId;
      const document = isMainHost ? hostDocument : pages.get(id)?.documentId;
      const revision = runtimeRevision;
      const stillCurrent = () => revision === runtimeRevision && !mainWindow.isDestroyed() &&
        document === (isMainHost ? hostDocument : pages.get(id)?.documentId);
      const payload = (args ?? {}) as Record<string, unknown>;
      const result = await options.runtime.callNode(nodeId, targetMethod.trim(), payload, invokeContext, stillCurrent);
      if (usesWorkbench(targetMethod.trim(), payload, result)) {
        if (stillCurrent()) {
          let nodes = scopedWorkbench.get(id);
          if (!nodes) scopedWorkbench.set(id, nodes = new Set());
          nodes.add(nodeId);
        } else releaseScopedTerminal(nodeId, id);
      }
      return result;
    }
    const isQuickFeedbackOverlay = overlayViews?.isOverlayWebContents(invokeContext.webContentsId) === "quick-feedback";
    if (isQuickFeedbackOverlay && (!QUICK_FEEDBACK_METHODS.has(method) ||
      (method === "shell.overlay.setQuickFeedback" && (params.open !== false || Object.keys(params).length !== 1)))) {
      throw forbidden("The quick feedback overlay may only access feedback and close itself.");
    }
    if (isMainHost && !standalone) {
      if (method === "shell.windowFocusState") return windowFocusState(invokeContext.webContentsId);
      if (method === "shell.nativeNotify") return showNativeNotification(params);
    }
    const isHarnessHost = isMainHost && builtinHarness;
    const marketPluginRoute = method === "market.plugin.inventory" ? listMarketPlugins
      : method === "market.plugin.uninstall" || method === "market.plugin.installBundled" || method === "market.plugin.setEnabled"
        ? manageMarketPlugin.bind(null, method) : undefined;
    if (method.startsWith("preview.")) {
      if (!preview || !capabilities().nativePreviewView) throw forbidden("Native preview is unavailable for this runtime.");
      const { pluginId, windowKind, webContentsId } = invokeContext;
      if (isMainHost) return preview.invoke({ webContentsId, documentId: hostDocument }, method, params);
      const bound = pages.get(webContentsId);
      if (pluginId !== GROUPS_PLUGIN_ID || windowKind !== "embedded" || !bound || !isOfficialPluginId(pluginId))
        throw forbidden("Preview requires the official project groups document.");
      const current = options.throne && await pluginPage(options.throne, pluginId);
      if (!current?.privileges?.includes("groups") || current.mountKey !== bound.mountKey ||
        pages.get(webContentsId) !== bound) throw forbidden("The project groups document was replaced.");
      return preview.invoke({ webContentsId, documentId: bound.documentId }, method, params);
    }
    if (method === "shell.overlay.evaluationState" || method === "shell.overlay.setEvaluation") {
      const overlayLayer = overlayViews?.isOverlayWebContents(invokeContext.webContentsId);
      const allowed = !standalone && (
        invokeContext.callerKind === "host" ||
        overlayLayer === "evaluation-drawer" ||
        overlayLayer === "market-publish-drawer" ||
        (invokeContext.windowKind === "embedded" && isOfficialPluginId(invokeContext.pluginId))
      );
      if (!allowed) throw forbidden("Evaluation overlay controls require an official Hikoo window.");
      if (method === "shell.overlay.evaluationState") {
        const controller = evaluationEnabled ? overlayViews : undefined;
        return {
          available: Boolean(controller),
          ...(controller?.getEvaluationState() ?? { open: false, request: null }),
        };
      }
      const closedState = { notificationOpen: false, terminalOpen: false, evaluationOpen: false, marketPublishOpen: false };
      if (!evaluationEnabled) return { ...(overlayViews?.getState() ?? closedState), evaluationOpen: false };
      const rawReq = params.request && typeof params.request === "object" && !Array.isArray(params.request)
        ? (params.request as Record<string, unknown>)
        : undefined;
      if (params.open !== false && marketPublishOpen) {
        await overlayViews?.setMarketPublish({ open: false });
      }
      return (await overlayViews?.setEvaluation({
        open: typeof params.open === "boolean" ? params.open : undefined,
        toggle: params.toggle === true,
        request: rawReq ? { ...rawReq, originBookmark: rawReq.originBookmark ?? activeBookmark } : undefined,
      })) ?? closedState;
    }
    if (method === "shell.overlay.marketPublishState" || method === "shell.overlay.setMarketPublish") {
      const overlayLayer = overlayViews?.isOverlayWebContents(invokeContext.webContentsId);
      const allowed = !standalone && (
        invokeContext.callerKind === "host" ||
        overlayLayer === "market-publish-drawer" ||
        overlayLayer === "evaluation-drawer" ||
        (invokeContext.windowKind === "embedded" && isOfficialPluginId(invokeContext.pluginId))
      );
      if (!allowed) throw forbidden("Market publish overlay controls require an official Hikoo window.");
      if (method === "shell.overlay.marketPublishState") {
        return {
          available: Boolean(overlayViews),
          ...(overlayViews?.getMarketPublishState() ?? { open: false, request: null }),
        };
      }
      const rawReq = params.request && typeof params.request === "object" && !Array.isArray(params.request)
        ? (params.request as Record<string, unknown>)
        : undefined;
      if (params.open !== false && evaluationOpen) {
        await overlayViews?.setEvaluation({ open: false });
      }
      return (await overlayViews?.setMarketPublish({
        open: typeof params.open === "boolean" ? params.open : undefined,
        toggle: params.toggle === true,
        request: rawReq ? { ...rawReq, originBookmark: rawReq.originBookmark ?? activeBookmark } : undefined,
      })) ?? { notificationOpen: false, terminalOpen: false, evaluationOpen: false, marketPublishOpen: false };
    }
    if (method.startsWith("shell.overlay.")) {
      if (invokeContext.callerKind !== "host" || standalone) throw forbidden("Overlay controls require the main Hikoo host.");
      switch (method) {
        case "shell.overlay.state":
          return {
            available: Boolean(overlayViews),
            ...(overlayViews?.getState() ?? CLOSED_OVERLAY_STATE),
          };
        case "shell.overlay.quickFeedbackState":
          if (!isMainHost && !isQuickFeedbackOverlay) throw forbidden("Only the main host and feedback overlay may read the feedback session.");
          return overlayViews?.getQuickFeedbackState() ?? {
            available: false, open: false, session: null,
          } satisfies QuickFeedbackOverlayState;
        case "shell.overlay.setQuickFeedback":
          if (!isMainHost && !isQuickFeedbackOverlay) throw forbidden("Only the main host may open quick feedback.");
          return setQuickFeedback(params);
        case "shell.overlay.syncLayout": {
          overlayViews?.syncLayout({
            stageBounds: params.stageBounds as EmbeddedViewBounds | undefined,
            notificationAnchor: params.notificationAnchor as ShellOverlayAnchor | undefined,
            terminalRatio: typeof params.terminalRatio === "number" ? params.terminalRatio : undefined,
          });
          return true;
        }
        case "shell.overlay.setNotification":
          return overlayViews?.setNotification({
            open: typeof params.open === "boolean" ? params.open : undefined,
            toggle: params.toggle === true,
          }) ?? CLOSED_OVERLAY_STATE;
        case "shell.overlay.setTerminal":
          return overlayViews?.setTerminal({
            open: typeof params.open === "boolean" ? params.open : undefined,
            toggle: params.toggle === true,
            focusTerminalId: typeof params.focusTerminalId === "string" ? params.focusTerminalId : undefined,
          }) ?? CLOSED_OVERLAY_STATE;
        case "shell.overlay.dragTerminal": {
          const action = params.action;
          const screenY = params.screenY;
          if ((action !== "start" && action !== "move" && action !== "end") || typeof screenY !== "number") {
            throw invalidArgument("Invalid terminal drag payload.");
          }
          return overlayViews?.dragTerminal({ action, screenY }) ?? { ratio: 0.38, height: 0 };
        }
        default:
          throw notFound("Unknown overlay method.");
      }
    }
    if (method.startsWith("shell.feedback.")) {
      if (!feedback || (!isMainHost && !isQuickFeedbackOverlay)) throw forbidden("Feedback requires the main host or feedback overlay.");
      if (FEEDBACK_FILE_METHODS.has(method) && !capabilities().nativeFileDialog) {
        throw notSupported("Local feedback files require the local runtime.");
      }
      switch (method) {
        case "shell.feedback.status": return feedback.endpointStatus();
        case "shell.feedback.submit": return feedback.submitFeedback(params);
        case "shell.feedback.capture": return captureFeedbackSnapshot(params.originPageId, isQuickFeedbackOverlay);
        case "shell.feedback.diagnostics": return feedback.collectFeedbackDiagnostics(params.originPageId);
        case "shell.feedback.export":
          return isQuickFeedbackOverlay
            ? withNativeDialog(() => feedback.exportFeedbackBundle(params), true)
            : feedback.exportFeedbackBundle(params);
        case "shell.feedback.revealExport": return feedback.revealLastExportedBundle(params.filePath);
        case "shell.feedback.pickImages": return withNativeDialog(() => feedback.pickFeedbackImages(), isQuickFeedbackOverlay);
        case "shell.feedback.captureAndOpen": return captureAndOpenFeedback(params.originPageId);
        default: throw notFound("Unknown feedback method.");
      }
    }
    if (method.startsWith("shell.pluginHotUpdate.")) {
      if (!isMainHost || standalone) throw forbidden("Plugin hot-update actions require the main host window.");
      if (!localUpdates()) {
        if (method === "shell.pluginHotUpdate.status") return null;
        if (method === "shell.pluginHotUpdate.thinShellInfo" && smokeUpdatesEnabled) return { enabled: false };
        throw forbidden("Plugin hot-update actions require the local runtime.");
      }
      switch (method) {
        case "shell.pluginHotUpdate.status":
          return pluginHotUpdateService?.getState() ?? null;
        case "shell.pluginHotUpdate.apply": {
          if (!pluginHotUpdateService) return null;
          const targetId = typeof params.pluginId === "string" && isValidPluginId(params.pluginId) ? params.pluginId : undefined;
          return pluginHotUpdateService.requestApply(targetId);
        }
        case "shell.pluginHotUpdate.dismissNotice": {
          if (!pluginHotUpdateService) return null;
          if (typeof params.noticeId !== "string" || !params.noticeId.trim()) {
            throw invalidArgument("Expected a non-empty noticeId.");
          }
          return pluginHotUpdateService.dismissRollbackNotice(params.noticeId.trim());
        }
        case "shell.pluginHotUpdate.thinShellInfo":
          if (!smokeUpdatesEnabled) throw forbidden("Thin-shell info is unavailable.");
          return (await localThrone?.getThinShellInfo?.()) ?? { enabled: false };
        default:
          throw notFound("Unknown plugin hot-update method.");
      }
    }
    if (method.startsWith("shell.update.")) {
      if (!isMainHost || standalone) throw forbidden("Update checks require the main host window.");
      if (!localUpdates()) {
        if (method === "shell.update.marketStatus") return { items: [] };
        if (method === "shell.update.status") return {
          currentVersion: options.appVersion ?? app.getVersion(), appCode: "", channel: "stable", os: "", arch: "",
          origin: "", downloadPageUrl: "", status: "unavailable", downloadState: "idle",
          downloadedBytes: 0, totalBytes: 0, canAutoInstall: false,
        };
        throw forbidden("Updates require the local runtime.");
      }
      if (method === "shell.update.marketStatus") {
        if (!updateCenterMarket) return { items: [] };
        const snap = updateCenterMarket.getSnapshot();
        return snap.checkedAt || snap.catalogUnavailable ? snap : updateCenterMarket.refresh({ refreshCatalog: false });
      }
      if (method === "shell.update.marketUpdateOne") {
        if (!updateCenterMarket) throw unavailable("Market update service is unavailable.");
        const type = typeof params.type === "string" ? params.type.trim() : "";
        const localId = typeof params.localId === "string" ? params.localId.trim() : "";
        const marketId = typeof params.marketId === "string" ? params.marketId.trim() : "";
        const version = typeof params.version === "string" ? params.version.trim() : "";
        const commit = typeof params.commit === "string" ? params.commit.trim() : "";
        if (!type || !localId || !marketId || !version || !commit) {
          throw invalidArgument("Missing required market extension update parameters.");
        }
        return updateCenterMarket.updateOne({ type, localId, marketId, version, commit });
      }
      if (method === "shell.update.marketUpdateAll") {
        if (!updateCenterMarket) throw unavailable("Market update service is unavailable.");
        return updateCenterMarket.updateAllSafe();
      }
      if (!updateService) throw forbidden("Update checks require the main host window.");
      switch (method) {
        case "shell.update.status": return updateService.getState();
        case "shell.update.check": {
          const channel = params.channel === "beta" ? "beta" : params.channel === "stable" ? "stable" : undefined;
          const desktopPromise = updateService.checkForUpdates(channel ? { channel: channel as UpdateChannel } : undefined);
          const hotPromise = pluginHotUpdateService
            ? pluginHotUpdateService
                .checkForUpdates({ ...(channel ? { channel: channel as PluginHotUpdateChannel } : {}), forceNoCache: true })
                .catch(() => undefined)
            : Promise.resolve(undefined);
          const marketPromise = updateCenterMarket
            ? updateCenterMarket.refresh({ refreshCatalog: true }).catch(() => undefined)
            : Promise.resolve(undefined);
          await Promise.all([desktopPromise, hotPromise, marketPromise]);
          return updateService.getState();
        }
        case "shell.update.download": return updateService.downloadVerifiedUpdate();
        case "shell.update.open": return updateService.openDownloadedUpdate();
        case "shell.update.installAndRestart": return updateService.installAndRestart();
        case "shell.update.reveal": return updateService.revealDownloadedUpdate();
        default: throw notFound("Unknown update method.");
      }
    }
    if (isHarnessHost && options.navigateHost) {
      if (method === "shell.navigate") return navigateFromTool(params, invokeContext);
      if (method === "shell.focusTerminal") return focusTerminalFromTool(params);
    }
    if (invokeContext.pluginId) {
      const expectedPage = pages.get(invokeContext.webContentsId);
      const requestBookmarkRevision = bookmarkRevision;
      const registeredStandalone = standalone && invokeContext.webContentsId === mainWindow.webContents.id && Boolean(expectedPage);
      const hostRoute = pluginHostRoute(method, invokeContext, {
        inMainShell: !standalone, popOutWithHost: registeredStandalone && Boolean(options.navigateHost),
        canReadIdentityReferences: invokeContext.pluginId === "hikoo.path-of-ai" && (!standalone || registeredStandalone),
      });
      let listedPluginsPromise: Promise<PluginStatus[] | undefined> | undefined;
      const resolveCapabilityProvider = async (
        capability: string,
        requiredPrivilege: OfficialPrivilege,
      ): Promise<string | undefined> => {
        if (!options.throne) return undefined;
        listedPluginsPromise ??= (async () => options.throne?.listPlugins?.())();
        return findCapabilityPluginId(await listedPluginsPromise, capability, requiredPrivilege);
      };
      let marketProviderIdPromise: Promise<string | undefined> | undefined;
      const getMarketProviderId = () =>
        (marketProviderIdPromise ??= resolveCapabilityProvider(MARKET_CAPABILITY, "market"));
      let evaluationProviderIdPromise: Promise<string | undefined> | undefined;
      const getEvaluationProviderId = () =>
        (evaluationProviderIdPromise ??= resolveCapabilityProvider(EVALUATION_CAPABILITY, "evaluation"));
      const overlayLayer = overlayViews?.isOverlayWebContents(invokeContext.webContentsId);
      const isEvalOverlay = overlayLayer === "evaluation-drawer";
      const managementMethod = pluginManagementRoutes.has(method) || method === "shell.listTools" || method === "shell.openTool";
      const canManageMarket = async (): Promise<boolean> => {
        if (standalone || invokeContext.windowKind !== "embedded" || invokeContext.pluginId !== MARKET_PLUGIN_ID ||
            overlayLayer || !views.isVisibleWebContents(invokeContext.webContentsId)) {
          return false;
        }
        const marketProviderId = await getMarketProviderId();
        return Boolean(marketProviderId && invokeContext.pluginId === marketProviderId &&
          views.isVisibleWebContents(invokeContext.webContentsId));
      };
      const canOpenHarnessWindow = method === "shell.openTool" && params.pluginId === "harness" &&
        (standalone ? invokeContext.webContentsId === mainWindow.webContents.id
          : (isEvalOverlay ? evaluationOpen : views.isVisibleWebContents(invokeContext.webContentsId)));
      let openHarness = false;
      if (canOpenHarnessWindow) {
        if (isEvalOverlay || invokeContext.pluginId === "hikoo.path-of-ai") {
          openHarness = true;
        } else {
          const evaluationProviderId = await getEvaluationProviderId();
          openHarness = Boolean(evaluationProviderId && invokeContext.pluginId === evaluationProviderId) &&
            (standalone ? invokeContext.webContentsId === mainWindow.webContents.id
              : views.isVisibleWebContents(invokeContext.webContentsId));
        }
      }
      if ((method.startsWith("throne.") || method.startsWith("shell.")) &&
          !hostRoute && !openHarness && !(managementMethod && await canManageMarket()))
        throw forbidden("Host routing requires a host window.");
      const needsMarketProvider = !hostRoute && !openHarness && !managementMethod && !marketPluginRoute &&
        (method === "market.community.trust" || isMarketScopedMethod(method));
      const marketProviderId = needsMarketProvider ? await getMarketProviderId() : undefined;
      if (expectedPage && options.throne) {
        const active = await pluginPage(options.throne, invokeContext.pluginId);
        if (active?.mountKey !== expectedPage.mountKey) {
          throw failedPrecondition("The plugin was updated. Keep your draft and reopen the tool before submitting.", {
            windowVersion: expectedPage.version, activeVersion: active?.version,
          });
        }
      }
      if (hostRoute === "navigate") return navigateFromTool(params, invokeContext, overlayLayer);
      if (hostRoute === "focus") return focusTerminalFromTool(params);
      if (hostRoute === "identityReferences") return loadIdentityReferences(options.throne, identityReferenceTarget(params));
      if (hostRoute === "shell.setMobileDetailState") {
        const { webContentsId } = invokeContext;
        if (pendingRuntimeReset || !expectedPage || pages.get(webContentsId) !== expectedPage ||
            requestBookmarkRevision !== bookmarkRevision) {
          throw forbidden("Mobile detail state requires the current embedded plugin document.");
        }
        if (typeof params.active !== "boolean") throw invalidArgument("Expected a boolean active value.");
        return setMobileDetailOwner(params.active ? webContentsId : undefined);
      }
      if (hostRoute === "shell.windowFocusState" || hostRoute === "shell.nativeNotify" ||
          hostRoute === "shell.secretaryNotifyReady") {
        if (!expectedPage || pages.get(invokeContext.webContentsId) !== expectedPage)
          throw forbidden("Secretary notifications require the registered workbench document.");
        if (hostRoute === "shell.secretaryNotifyReady") {
          if (views.getPluginIdForWebContents(invokeContext.webContentsId) !== GROUPS_PLUGIN_ID)
            throw forbidden("Only the embedded workbench can handle secretary notifications.");
          if (typeof params.ready !== "boolean") throw invalidArgument("Expected a boolean readiness value.");
          expectedPage.secretaryNotifyReady = params.ready;
          return true;
        }
        return hostRoute === "shell.windowFocusState" ? windowFocusState(invokeContext.webContentsId) : showNativeNotification(params);
      }
      if (openHarness) return openTool(params);
      if (managementMethod) {
        if (!(await canManageMarket()) || !options.throne) throw forbidden("Plugin management requires the visible Market center.");
        if (method === "shell.listTools") return listPluginTools(options.throne);
        if (method === "shell.openTool") return openTool(params);
        return managePlugin(method, params);
      }
      if (marketPluginRoute) {
        const revision = bookmarkRevision;
        return marketPluginRoute(params, page => Boolean(expectedPage) && bookmarkRevision === revision &&
          pages.get(invokeContext.webContentsId) === expectedPage && canUseMarketPage(invokeContext, page));
      }
      if (method === "market.community.trust") {
        const revision = bookmarkRevision;
        const page = requestedMarketPage(method, params);
        const isMarketPlugin = Boolean(marketProviderId && invokeContext.pluginId === marketProviderId);
        const visible = () => bookmarkRevision === revision && (isMarketPlugin
          ? standalone && invokeContext.webContentsId === mainWindow.webContents.id || views.isVisibleWebContents(invokeContext.webContentsId)
          : (page === "channel" || page === "harness") && canUseMarketPage(invokeContext, page));
        if (!visible()) throw forbidden("This window cannot review a community publisher.");
        const pin = communityPinSchema.parse(params);
        return reviewCommunityPublisher(pin, visible);
      }
      if (isMarketScopedMethod(method)) {
        const isMarketPlugin = Boolean(marketProviderId && invokeContext.pluginId === marketProviderId);
        if (!isMarketPlugin) {
          if (method === "market.adopted.list" && bookmarkRevision !== requestBookmarkRevision)
            throw forbidden("The active bookmark changed during market delegation.");
          const market = marketPageForPlugin(invokeContext, method, params);
          if (!market || !expectedPage || !options.throne || !marketProviderId) throw forbidden("This document cannot invoke the market.");
          const payload = { ...params };
          if (method === "market.adopted.list") delete payload.type;
          return options.throne.call(marketProviderId, method, payload, {
            ...invokeContext, marketCaller: { page: market, document: expectedPage.documentId + ":" + bookmarkRevision },
          });
        }
      }
      if (options.throne) {
        const coreMethod = uiCoreMethod(method, invokeContext.pluginId);
        return delegate(coreMethod ? "vortex.core" : invokeContext.pluginId, coreMethod ?? method, params, invokeContext);
      }
    }
    if (method === "shell.setMobileDetailState")
      throw forbidden("Mobile detail state requires an official plugin embedded in the main shell.");
    if (method === "shell.secretaryNotifyReady")
      throw forbidden("Only the embedded workbench can handle secretary notifications.");
    if (method === "shell.windowFocusState" || method === "shell.nativeNotify")
      throw forbidden("Secretary notifications require the main shell or its workbench.");
    if (invokeContext.callerKind === "host" && !standalone && method === "shell.navigate") {
      const payload = normalizeNavigatePayload(params);
      overlayViews?.setNotification({ open: false });
      if (!mainWindow.isDestroyed()) mainWindow.webContents.focus();
      navigateMain(payload);
      return true;
    }
    if (invokeContext.callerKind === "host" && !standalone && method === "shell.focusTerminal") {
      focusMainTerminal(terminalFocusId(params.terminalId));
      return true;
    }
    if (isMainHost && !standalone && method === "shell.identityReferences")
      return loadIdentityReferences(options.throne, identityReferenceTarget(params));
    if (isMainHost && method === "shell.syncHostContext") {
      const prevBlocking = hostBlockingModalOpen;
      const prevPageTurn = pageTurnInFlight;
      if (typeof params.dialogOpen === "boolean") hostDialogOpen = params.dialogOpen;
      if (typeof params.blockingModalOpen === "boolean") hostBlockingModalOpen = params.blockingModalOpen;
      if (typeof params.pageTurnInFlight === "boolean") pageTurnInFlight = params.pageTurnInFlight;
      if (typeof params.terminalDockOpen === "boolean") terminalDockOpen = params.terminalDockOpen;
      if (typeof params.activePageId === "string" && activeFeedbackPageId !== params.activePageId) {
        closeQuickFeedback();
        activeFeedbackPageId = params.activePageId;
      }
      preview?.refresh();
      syncOverlayModalSuspension();
      if ((prevBlocking && !hostBlockingModalOpen) || (prevPageTurn && !pageTurnInFlight)) {
        pluginHotUpdateService?.notifyShellActivityChanged();
      }
      return true;
    }
    if (isMainHost && method === "shell.setBookmarkPage") {
      const page = params.pageId;
      if (standalone || (page !== "catalog" && !SHELL_BOOKMARK_PAGE_IDS.some(id => id === page))) {
        throw invalidArgument("Expected a bookmark from the main window.");
      }
      if (activeFeedbackPageId !== page || activeBookmark !== page) closeQuickFeedback();
      activeFeedbackPageId = page as string;
      if (activeBookmark !== page) {
        preview?.hide();
        void overlayViews?.setEvaluation({ open: false });
        void overlayViews?.setMarketPublish({ open: false });
        activeBookmark = page as string;
        bookmarkRevision++;
        setMobileDetailOwner();
      }
      return true;
    }
    if (isMainHost && method === "shell.setMainSection") {
      preview?.hide();
      views.dispatchEvent(WRITTEN_VIEW_ID, "shell.section", mainSectionPayload(params));
      return true;
    }
    if (isMainHost && method === "shell.dispatchFocus") {
      const payload = normalizeNavigatePayload(params);
      const targetViewId = typeof params.targetViewId === "string" &&
        (params.targetViewId.startsWith("plugin-") || params.targetViewId === "market" || params.targetViewId === "evaluation")
        ? params.targetViewId
        : payload.pageId;
      if (payload.section) {
        preview?.hide();
        if (payload.tab !== "resume-seat") views.dispatchEvent(WRITTEN_VIEW_ID, "shell.section", mainSectionPayload({ ...payload }));
        views.dispatchEvent(WRITTEN_VIEW_ID, "shell.focus", payload);
      } else if (targetViewId.startsWith("plugin-") || targetViewId === "market" || targetViewId === "evaluation") {
        views.dispatchEvent(targetViewId, "shell.focus", payload);
      }
      return true;
    }
    if (isMainHost && method === "shell.autostart.get")
      return (capabilities().nativeWindowControls ? options.autostart?.get() : undefined) ?? { supported: false, enabled: false };
    if (isMainHost && method === "shell.autostart.set") {
      if (!capabilities().nativeWindowControls) return { supported: false, enabled: false };
      if (typeof params.enabled !== "boolean") throw invalidArgument("Expected an enabled boolean.");
      return options.autostart?.set(params.enabled) ?? { supported: false, enabled: false };
    }
    if (method.startsWith("shell.backgroundServices.")) {
      if (!isMainHost || standalone) throw forbidden("后台服务管理仅供 Hikoo 主窗口使用。");
      if (method === "shell.backgroundServices.list")
        return options.autostart?.listBackgroundServices?.() ?? { supported: false, services: [] };
      if (method === "shell.backgroundServices.remove") {
        if (!Array.isArray(params.labels) || !params.labels.every(label => typeof label === "string"))
          throw invalidArgument("请选择要清理的后台服务。");
        return options.autostart?.removeBackgroundServices?.(params.labels) ?? { removed: [], skipped: [] };
      }
      throw notFound("后台服务管理操作不存在。");
    }
    if (method.startsWith("shell.macosPermissions.")) {
      if (!isMainHost || standalone) {
        throw forbidden("macOS 权限检测与系统设置跳转仅供 Hikoo 主窗口使用。");
      }
      if (method === "shell.macosPermissions.status") {
        return getMacosPermissionsStatus(params, {
          platform: process.platform,
          systemPreferences: process.platform === "darwin" ? electron.systemPreferences : undefined,
        });
      }
      if (method === "shell.macosPermissions.open") {
        return openMacosPermissionPane(params, {
          platform: process.platform,
          openExternal: (url) => shell.openExternal(url),
        });
      }
      throw notFound(`Unknown macOS permissions method "${method}".`);
    }
    if (invokeContext.callerKind === "host" && options.throne) {
      if (marketPluginRoute) {
        const document = hostDocument;
        return marketPluginRoute(params, page => page === "harness" && isHarnessHost && hostDocument === document && !mainWindow.isDestroyed());
      }
      if (method === "market.community.trust") {
        if (!isHarnessHost) throw forbidden("Community trust review requires the Harness host window.");
        const pin = communityPinSchema.parse(params);
        return reviewCommunityPublisher(pin, () => pin.id.startsWith("harness-adapters/"));
      }
      if ((method === "throne.call" || method === "throne.callCapability") && String(params.method).startsWith("market.community.")) {
        throw forbidden("Private market staging is available only to the host service.");
      }
      const wrappedMarketBrowse = ((method === "throne.callCapability" && params.capability === MARKET_CAPABILITY) ||
        method === "throne.call") && isMarketBrowseMethod(params.method);
      if (isMarketBrowseMethod(method) || wrappedMarketBrowse) {
        const marketProviderId = await resolveMarketProviderId();
        if (!marketProviderId || !isHarnessHost ||
            (wrappedMarketBrowse && params.pluginId !== undefined && params.pluginId !== marketProviderId)) {
          throw forbidden("The host market requires the active Harness bookmark.");
        }
        const marketMethod = wrappedMarketBrowse ? String(params.method) : method;
        const inner = params.params;
        const payload = wrappedMarketBrowse ? (inner && typeof inner === "object" && !Array.isArray(inner) ? inner as Record<string, unknown> : {}) : params;
        if (requestedMarketPage(marketMethod, payload) !== "harness") throw forbidden("The Harness bookmark only allows AI engine adapters.");
        return options.throne.call(marketProviderId, marketMethod, payload, {
          ...invokeContext, marketCaller: { page: "harness", document: hostDocument + ":" + bookmarkRevision },
        });
      }
      const coreMethod = isCoreMethod(method) ? method : uiCoreMethod(method);
      if (coreMethod) return delegate("vortex.core", coreMethod, params, invokeContext);
      if (isMainHost && method === "shell.listTools") return listPluginTools(options.throne);
      if (pluginManagementRoutes.has(method)) {
        if (!isMainHost) throw forbidden("Plugin management requires the main host window.");
        return managePlugin(method, params);
      }
    }
    if (isMainHost && method === "shell.openTool") return openTool(params);
    if (options.invokeHandler) return options.invokeHandler(method, params, invokeContext);
    if (options.throne) {
      if (method === "throne.listPlugins") {
        if (!isMainHost) throw forbidden("Listing plugins requires the main host window.");
        return options.throne.listPlugins();
      }
      if (method === "throne.listCapabilities") {
        if (!isMainHost) throw forbidden("Listing capabilities requires the main host window.");
        return options.throne.listCapabilities();
      }
      if (method === "throne.call") {
        const pluginId = typeof params.pluginId === "string" ? params.pluginId : "";
        if (!isMainHost && pluginId !== "vortex.core") {
          throw forbidden("Overlay views may only invoke vortex.core methods.");
        }
        const targetMethod = typeof params.method === "string" ? params.method : "";
        const inner =
          params.params && typeof params.params === "object" && !Array.isArray(params.params)
            ? (params.params as Record<string, unknown>)
            : {};
        if (pluginId === "vortex.core" && targetMethod.startsWith("terminal.")) return delegate(pluginId, targetMethod, inner, invokeContext);
        return options.throne.call(pluginId, targetMethod, inner, invokeContext);
      }
      if (method === "throne.callCapability") {
        if (!isMainHost) throw forbidden("Capability calls require the main host window.");
        const capability = typeof params.capability === "string" ? params.capability : "";
        const targetMethod = typeof params.method === "string" ? params.method : "";
        const inner =
          params.params && typeof params.params === "object" && !Array.isArray(params.params)
            ? (params.params as Record<string, unknown>)
            : {};
        const pluginId = typeof params.pluginId === "string" ? params.pluginId : undefined;
        return options.throne.callCapability(capability, targetMethod, inner, pluginId, invokeContext);
      }
    }
    throw notFound(`No shell invoke handler registered for method "${method}".`, { method });
  };

  const requireHostSender = (event: Electron.IpcMainInvokeEvent): void => {
    const ctx = resolveSenderContext(event.sender);
    if (ctx.callerKind !== "host" || ctx.webContentsId !== mainWindow.webContents.id) {
      throw forbidden("Only the host window may manage embedded views.");
    }
  };

  const ipcHandlers: WindowHandlers = [
    [
      SKY_IPC.INVOKE,
      async (
        event: Electron.IpcMainInvokeEvent,
        method: unknown,
        params: unknown,
      ): Promise<ShellInvokeEnvelope> => {
        if (typeof method !== "string" || !method.trim()) {
          return { ok: false, error: toEnvelopeError(invalidArgument("Method name is required.")) };
        }
        const safeParams =
          params && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        try {
          const invokeContext = resolveSenderContext(event.sender);
          const trimmedMethod = method.trim();
          const result = await routeInvoke(trimmedMethod, safeParams, invokeContext);
          const innerMethod = (trimmedMethod === "throne.call" || trimmedMethod === "throne.callCapability") &&
            typeof safeParams.method === "string" ? safeParams.method.trim() : trimmedMethod;
          if (MARKET_MUTATION_METHODS.has(innerMethod)) {
            scheduleMarketUpdateRefresh();
          }
          return { ok: true, result };
        } catch (error) {
          return { ok: false, error: toEnvelopeError(error) };
        }
      },
    ],
    [SKY_IPC.PREFS_GET, () => activePreferences().get()],
    [SKY_IPC.ZOOM_COMMAND, async (_event: Electron.IpcMainInvokeEvent, action: unknown) => {
      if (action !== "in" && action !== "out" && action !== "reset") return activePreferences().get();
      const nextZoom = stepUiZoom(activePreferences().get().uiZoom, action);
      return activePreferences().update({ uiZoom: nextZoom });
    }],
    [SKY_IPC.VIEW_KEEP_ALIVE, (event: Electron.IpcMainInvokeEvent, keepAlive: unknown, reason: unknown, modalOpen: unknown, blockingModalOpen?: unknown) => {
      const nextKeepAlive = Boolean(keepAlive);
      const nextModalOpen = Boolean(modalOpen);
      const nextBlockingModalOpen = typeof blockingModalOpen === "boolean" ? blockingModalOpen : nextModalOpen;
      if (standalone && pluginId && event.sender.id === mainWindow.webContents.id) {
        standaloneKeepAlive = nextKeepAlive;
        standaloneModalOpen = nextModalOpen;
        standaloneBlockingModalOpen = nextBlockingModalOpen;
        options.reportStandaloneUiActivity?.(event.sender.id, {
          pluginId,
          keepAlive: standaloneKeepAlive,
          modalOpen: standaloneModalOpen,
          blockingModalOpen: standaloneBlockingModalOpen,
        });
        if (!standaloneKeepAlive && !standaloneBlockingModalOpen && standalonePendingReload) {
          reloadStandaloneToPage(standalonePendingReload);
        }
        return;
      }
      views.setKeepAliveForWebContents(
        event.sender.id,
        nextKeepAlive,
        typeof reason === "string" ? reason : undefined,
        nextModalOpen,
        nextBlockingModalOpen,
      );
    }],
    [
      SKY_IPC.CAPTURE_PAGE,
      async (event: Electron.IpcMainInvokeEvent, rect?: unknown): Promise<ShellCapturedViewImage | null> => {
        const { sender } = event;
        if (sender.isDestroyed()) return null;
        resolveSenderContext(sender);
        const viewport = sender === mainWindow.webContents
          ? mainWindow.getContentBounds()
          : mainWindow.contentView.children.find(
              view => view instanceof WebContentsView && view.webContents === sender,
            )?.getBounds();
        if (!viewport) return null;
        const zoom = sender.getZoomFactor();
        let bounds: EmbeddedViewBounds | undefined;
        if (rect !== undefined) {
          if (!rect || typeof rect !== "object" || Array.isArray(rect)) return null;
          const { x, y, width, height } = rect as EmbeddedViewBounds;
          if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width <= 0 || height <= 0) return null;
          // Avoid rounding an exact DIP edge outward due to floating-point residue.
          const epsilon = 1e-6;
          const left = Math.floor(x * zoom + epsilon);
          const top = Math.floor(y * zoom + epsilon);
          const right = Math.ceil((x + width) * zoom - epsilon);
          const bottom = Math.ceil((y + height) * zoom - epsilon);
          if (!(left >= 0 && top >= 0 && right > left && bottom > top &&
              right <= viewport.width && bottom <= viewport.height)) return null;
          bounds = { x: left, y: top, width: right - left, height: bottom - top };
        }
        try {
          const image = await sharedCaptureGate(() => sender.capturePage(bounds), sender.id);
          if (!image || image.isEmpty() || sender.isDestroyed()) return null;
          const capturedDip = bounds ?? { x: 0, y: 0, width: viewport.width, height: viewport.height };
          const { x, y, width, height } = capturedDip;
          return {
            dataUrl: encodeCapture(image),
            width,
            height,
            bounds: { x: x / zoom, y: y / zoom, width: width / zoom, height: height / zoom },
          };
        } catch {
          return null;
        }
      },
    ],
    [
      SKY_IPC.PREFS_SET,
      async (event: Electron.IpcMainInvokeEvent, patch: Partial<UiPreferences>): Promise<ShellInvokeEnvelope<UiPreferences>> => {
        try {
          resolveSenderContext(event.sender);
          if (patch && (Object.hasOwn(patch, "externalMcpEnabled") ||
              Object.hasOwn(patch, "showCommunityExecutablePlugins") || Object.hasOwn(patch, "marketInstallPing")))
            requireHostSender(event);
          return { ok: true, result: await activePreferences().update(patch ?? {}) };
        } catch (error) {
          return { ok: false, error: toEnvelopeError(error) };
        }
      },
    ],
    [
      SKY_IPC.DIALOG_DIRECTORY,
      async (_event: Electron.IpcMainInvokeEvent, dialogOpts: DirectoryDialogOptions = {}) => {
        if (!capabilities().nativeFileDialog) return null;
        const revision = runtimeRevision;
        const properties: Array<"openDirectory" | "createDirectory"> = ["openDirectory"];
        if (dialogOpts.createDirectory !== false) properties.push("createDirectory");
        const path = dialogOpts.defaultPath;
        const expandHome = path?.startsWith("~/") || (process.platform === "win32" && path?.startsWith("~\\"));
        const result = await withNativeDialog(() => dialog.showOpenDialog(mainWindow, {
          title: dialogOpts.title,
          defaultPath: path === "~" ? userHome : expandHome && path ? join(userHome, path.slice(2)) : path,
          properties,
        }));
        return result.canceled || revision !== runtimeRevision ? null : (result.filePaths[0] ?? null);
      },
    ],
    [
      SKY_IPC.DIALOG_DIRECTORY_TARGET,
      async (_event: Electron.IpcMainInvokeEvent, dialogOpts: DirectoryDialogOptions = {}) => {
        if (!capabilities().nativeFileDialog) return null;
        const revision = runtimeRevision;
        const properties: Array<"openDirectory" | "createDirectory"> = ["openDirectory"];
        if (dialogOpts.createDirectory !== false) properties.push("createDirectory");
        const result = await withNativeDialog(() => dialog.showOpenDialog(mainWindow, {
          title: dialogOpts.title,
          defaultPath: dialogOpts.defaultPath,
          properties,
        }));
        if (result.canceled || !result.filePaths[0] || revision !== runtimeRevision) return null;
        const target = await inspectSelectedDirectoryTarget(result.filePaths[0]);
        return revision === runtimeRevision ? target : null;
      },
    ],
    [
      SKY_IPC.DIALOG_FILE,
      async (_event: Electron.IpcMainInvokeEvent, dialogOpts: FileDialogOptions = {}) => {
        if (!capabilities().nativeFileDialog) return null;
        const revision = runtimeRevision;
        const properties: Array<"openFile" | "multiSelections"> = ["openFile"];
        if (dialogOpts.multiSelect) properties.push("multiSelections");
        const result = await withNativeDialog(() => dialog.showOpenDialog(mainWindow, {
          title: dialogOpts.title,
          defaultPath: dialogOpts.defaultPath,
          filters: dialogOpts.filters,
          properties,
        }));
        return result.canceled || revision !== runtimeRevision ? null : result.filePaths;
      },
    ],
    [
      SKY_IPC.OPEN_EXTERNAL,
      async (_event: Electron.IpcMainInvokeEvent, target: unknown) => {
        if (typeof target !== "string" || !target.trim()) {
          throw invalidArgument("External URL must be a non-empty string.");
        }
        const parsed = new URL(target);
        if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
          throw forbidden(`Protocol "${parsed.protocol}" is not permitted for openExternal.`);
        }
        await shell.openExternal(parsed.href);
      },
    ],
    [
      SKY_IPC.VIEW_MOUNT,
      (event: Electron.IpcMainInvokeEvent, mountOpts: MountEmbeddedViewOptions) => {
        requireHostSender(event);
        flushRuntimeReset();
        return views.mount(mountOpts);
      },
    ],
    [
      SKY_IPC.VIEW_BOUNDS,
      (event: Electron.IpcMainInvokeEvent, id: string, bounds: EmbeddedViewBounds) => {
        requireHostSender(event);
        views.setBounds(id, bounds);
        preview?.refresh();
      },
    ],
    [
      SKY_IPC.VIEW_SHOW,
      (event: Electron.IpcMainInvokeEvent, id: string) => {
        requireHostSender(event);
        views.show(id);
      },
    ],
    [
      SKY_IPC.VIEW_HIDE,
      (event: Electron.IpcMainInvokeEvent, id: string) => {
        requireHostSender(event);
        views.hide(id);
      },
    ],
    [
      SKY_IPC.VIEW_DISPOSE,
      (event: Electron.IpcMainInvokeEvent, id: string) => {
        requireHostSender(event);
        views.dispose(id);
      },
    ],
    [
      SKY_IPC.VIEW_CAPTURE,
      (event: Electron.IpcMainInvokeEvent, id: string) => {
        requireHostSender(event);
        return views.capture(id);
      },
    ],
  ];

  bindWindowIpc(ipcMain, mainWindow.webContents, documentUrl, standalone ? ipcHandlers : [
    ...ipcHandlers,
    [SKY_IPC.FEEDBACK_CAPTURE_AND_OPEN, (_event: Electron.IpcMainInvokeEvent, originOverride?: unknown) => captureAndOpenFeedback(originOverride)],
  ]);
  guardNavigation(mainWindow.webContents, () => currentDocumentUrl);
  if (!standalone) mainWindow.on("page-title-updated", event => event.preventDefault());
  watchHostWindow(dialog, mainWindow, { label: pluginId ? `window ${pluginId}` : "host window", beforeReload: () => views.hideAll() });
  const pollUpdates = process.env.HIKOO_DISABLE_UPDATE_CHECK !== "1" && (!process.env.HIKOO_SMOKE_READY_FILE || smokeUpdatesEnabled);
  const updatePoller =
    pollUpdates && updateService && !updateService.updatesBlocked
      ? new DesktopUpdatePoller({
          service: updateService,
          intervalMs: options.updatePollIntervalMs ?? UPDATE_POLL_INTERVAL_MS,
          powerMonitor,
          isAlive: () => !mainWindow.isDestroyed() && localUpdates(),
          clock: options.updatePollClock,
        })
      : undefined;
  const envHotPollMs = Number(process.env.HIKOO_PLUGIN_HOT_UPDATE_POLL_MS);
  const pluginHotUpdatePoller =
    pollUpdates && pluginHotUpdateService && !pluginHotUpdateService.updatesBlocked
      ? new PluginHotUpdatePoller({
          service: pluginHotUpdateService,
          intervalMs: options.pluginHotUpdatePollIntervalMs ??
            (Number.isFinite(envHotPollMs) && envHotPollMs > 0 ? envHotPollMs : PLUGIN_HOT_UPDATE_POLL_INTERVAL_MS),
          powerMonitor,
          isAlive: () => !mainWindow.isDestroyed() && localUpdates(),
          clock: options.updatePollClock,
        })
      : undefined;
  if (pluginHotUpdatePoller) {
    mainWindow.on("focus", () => pluginHotUpdatePoller.triggerFocus());
  }
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    updatePoller?.start();
    pluginHotUpdatePoller?.start();
  });
  const unsubscribeExtraActivity = !standalone
    ? options.onExtraPluginUiActivityChange?.(() => pluginHotUpdateService?.notifyShellActivityChanged())
    : undefined;
  const unsubscribeHotUpdates = pluginHotUpdateService && localThrone?.onEvent?.((topic, payload) =>
    pluginHotUpdateService.handleDaemonEvent(topic, payload));
  const unsubscribeEvents = options.throne?.onEvent?.((topic, payload, owner, terminalWebContentsId) => {
    if (topic === SECRETARY_REPLY_COMPLETED_EVENT &&
        ((options.desktopRoutesSecretaryReplies && options.runtime?.target.kind !== "remote") || options.shouldReceiveSecretaryReply?.() === false)) return;
    emitEvent(topic, payload, owner, terminalWebContentsId);
  });
  watchPage(mainWindow.webContents, resolveSenderContext(mainWindow.webContents));
  const mainWebContentsId = mainWindow.webContents.id;
  const cleanup = () => {
    flushRuntimeReset();
    if (marketMutationRefreshTimer) {
      clearTimeout(marketMutationRefreshTimer);
      marketMutationRefreshTimer = undefined;
    }
    if (standalone && pluginId) {
      standaloneReloadSeq += 1;
      flushStandalonePendingHealthCancelled();
      options.reportStandaloneUiActivity?.(mainWebContentsId, null);
    }
    unsubscribeExtraActivity?.();
    unsubscribeHotUpdates?.();
    updatePoller?.dispose();
    pluginHotUpdatePoller?.dispose();
    pluginHotUpdateService?.dispose();
    notifications.dispose();
    unsubscribeEvents?.(); unsubscribePrefs(); preview?.dispose(); overlayViews?.dispose(); views.disposeAll();
    if (windowPartition) for (const id of mountedPlugins) staticProtocol.unmount(id);
    if (!standalone && !options.runtime) {
      void options.throne?.call("vortex.core", "terminal.ack", { release: true },
        { callerId: "host", callerKind: "host", windowKind: "host" }).catch(() => {});
    }
  };
  mainWindow.once("closed", cleanup);
  try { await mainWindow.loadURL(targetUrl); }
  catch (error) {
    updatePoller?.dispose();
    pluginHotUpdatePoller?.dispose();
    pluginHotUpdateService?.dispose();
    if (!mainWindow.isDestroyed()) mainWindow.destroy();
    throw error;
  }

  return {
    window: mainWindow,
    get preferences() { return activePreferences(); },
    views,
    staticProtocol,
    emitEvent,
    resetRuntime() {
      runtimeRevision++;
      closeQuickFeedback();
      preview?.dispose();
      for (const id of scopedWorkbench.keys()) releaseScopedTerminals(id);
      for (const webContentsId of drawerTerminals.keys())
        releaseDrawerTerminals({ callerId: "host", callerKind: "host", windowKind: "host", webContentsId });
      for (const webContentsId of workbenchWindows) {
        const context = { callerId: "host", callerKind: "host", windowKind: "host", webContentsId } as const;
        void options.throne?.call("vortex.core", "terminal.ack", { release: true }, context).catch(() => {});
      }
      workbenchWindows.clear();
      // Let the initiating IPC receive its result before destroying the replaced documents.
      pendingRuntimeReset = () => {
        overlayViews?.resetRuntime();
        views.resetRuntime();
        for (const id of mountedPlugins) staticProtocol.unmount(id);
        mountedPlugins.clear();
        mountedEvaluationPluginId = mountedMarketPublishPluginId = undefined;
      };
      setImmediate(flushRuntimeReset).unref();
    },
    ...(feedback && { submitSecretaryFeedback: (params: Record<string, unknown>) => feedback.submitSecretaryFeedback(params) }),
    dispatchNavigate(payload, evaluationOverlay = isLegacyEvaluationOverlayRoute(payload.pageId, payload.tab)) {
      return navigateWithOverlays(normalizeNavigatePayload({ ...payload }), evaluationOverlay);
    },
    dispatchFocusTerminal: focusMainTerminal,
    async close() {
      if (!mainWindow.isDestroyed()) mainWindow.close();
    },
  };
}

/**
 * Capture the selected directory's canonical path and OS identity (`dev`, `ino`, `parentDev`, `parentIno`)
 * immediately when the native directory chooser resolves, rejecting symlinks and non-directories.
 */
export async function inspectSelectedDirectoryTarget(rawPath: string): Promise<SelectedDirectoryTarget> {
  if (typeof rawPath !== "string" || !rawPath || !isAbsolute(rawPath) || rawPath.includes("\0")) {
    throw invalidArgument("Selected directory must be a valid absolute path.");
  }
  const resolved = resolve(rawPath);
  const oDir = fsConstants.O_DIRECTORY ?? 0;
  const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
  let dirFh: Awaited<ReturnType<typeof open>> | undefined;
  let parentFh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    let dirDev: bigint;
    let dirIno: bigint;
    if (process.platform !== "win32" && oDir) {
      dirFh = await open(resolved, fsConstants.O_RDONLY | oDir | oNoFollow);
      const st = await dirFh.stat({ bigint: true });
      if (!st.isDirectory()) throw forbidden("Selected target is not a regular directory.");
      dirDev = st.dev;
      dirIno = st.ino;
    } else {
      const st = await lstat(resolved, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) throw forbidden("Selected target must be a regular directory.");
      dirDev = st.dev;
      dirIno = st.ino;
    }
    const realDir = await realpath(resolved);
    const parentPath = dirname(realDir);
    let parentDev: bigint;
    let parentIno: bigint;
    if (process.platform !== "win32" && oDir) {
      parentFh = await open(parentPath, fsConstants.O_RDONLY | oDir | oNoFollow);
      const pst = await parentFh.stat({ bigint: true });
      if (!pst.isDirectory()) throw forbidden("Parent directory of selected target is invalid.");
      parentDev = pst.dev;
      parentIno = pst.ino;
    } else {
      const pst = await lstat(parentPath, { bigint: true });
      if (!pst.isDirectory()) throw forbidden("Parent directory of selected target is invalid.");
      parentDev = pst.dev;
      parentIno = pst.ino;
    }
    // Re-verify realDir still points to the exact same inode as opened dirFh.
    const recheck = await lstat(realDir, { bigint: true });
    if (recheck.isSymbolicLink() || !recheck.isDirectory() || recheck.dev !== dirDev || recheck.ino !== dirIno) {
      throw forbidden("Selected directory identity changed during inspection.");
    }
    return {
      path: realDir,
      dev: dirDev.toString(),
      ino: dirIno.toString(),
      parentDev: parentDev.toString(),
      parentIno: parentIno.toString(),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw forbidden("Selected target must be a regular directory, not a symlink.");
    }
    throw error;
  } finally {
    await parentFh?.close().catch(() => {});
    await dirFh?.close().catch(() => {});
  }
}
