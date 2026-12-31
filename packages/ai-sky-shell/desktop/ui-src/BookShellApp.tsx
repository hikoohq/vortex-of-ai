import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  FEEDBACK_PREFILL_EVENT,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  MARKET_PLUGIN_ID,
  NOTIFICATIONS_CHANGED_EVENT,
  SHELL_MOBILE_DETAIL_CHANGED_EVENT,
  supportsEmbeddedTerminal,
  type FeedbackOriginPageId,
  type FeedbackPrefillPayload,
  type HarnessAccountSummary,
  type NotificationCenterSnapshot,
  type ShellRuntimeState,
  type ShellViewsBridge,
  type TerminalAppsResult,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
  type TerminalSessionInfo,
  type TerminalStateEvent,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import {
  cancelAllDissolves,
  createBook,
  initPaperScroll,
  sound,
  theme,
  tr,
  type BookCapabilityDescriptor,
  type BookController,
} from "@hikoo-core/ai-weaver-ui";
import {
  ActionMenu,
  Button,
  NotificationCenterPanel,
  QuotaForecastCapsule,
  resolveSubscriptionNavigateTarget,
  SurfaceScopeProvider,
  dialogStack,
  formatVortexError,
  isMobileCompactViewport,
  isSafeHttpsUrl,
  useOverlayFocusAndEscape,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  useViewportTier,
  type ActionMenuItem,
  type HarnessEntry,
  type SubscriptionExpirySubject,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  BUILTIN_PAGE_IDS,
  queryBookSlots,
  renderBookPageShell,
  type BookPortalSlots,
} from "./bookSlots.js";
import {
  MCP_PREVIEW_CONCURRENCY,
  createConcurrencyLimiter,
  invalidateSharedHarnessesList,
  invokeSharedHarnessesList,
  mapWithConcurrencySettled,
  type ConcurrencyLimiter,
} from "./book-shell-perf.js";
import { CatalogView } from "./CatalogView.js";
import {
  summarizeCredentialsCatalog,
  type ExternalGatewaySecretStatusItem,
  type McpPreviewResponse,
} from "./credentials-model.js";
import { EvaluationComingSoon } from "./EvaluationComingSoon.js";
import { FeedbackView, type FeedbackDraftState } from "./FeedbackView.js";
import {
  compareDisplaySemver,
  isExternalMcpFocusTab,
  resolveSettingsTabId,
  SettingsView,
  type CredentialsFocusRequest,
  type ExternalMcpFocusRequest,
  type SettingsTabId,
  type SystemUpdatesFocusRequest,
} from "./SettingsView.js";
import { RailFeedbackButton } from "./RailFeedbackButton.js";
import { RuntimeSwitcherControl, SingleNodeScopeBar } from "./RuntimeSwitcherControl.js";
import {
  computeUpdateDownloadPercent,
  EmbeddedPlaceholder,
  useSkyChrome,
  type SkyUpdateChromeSummary,
} from "./skyChrome.js";
import {
  derivePluginHotUpdateChrome,
  formatHotUpdateRollbackCopy,
  formatManualChannelCopy,
  formatUpdateFailureReason,
  normalizePluginHotUpdateState,
  normalizeUpdateCenterMarketSnapshot,
  pluginHotUpdateSignature,
  resolveHotUpdatePluginTitle,
  resolveManualUpgradeUrl,
  summarizeHotUpdateItems,
  type PluginHotUpdateState,
  type ShellUpdateState,
  type UpdateCenterMarketBatchResult,
  type UpdateCenterMarketItem,
  type UpdateCenterMarketSingleResult,
  type UpdateCenterMarketSnapshot,
} from "./update-ui-helpers.js";
import { UpdateCenterPopover } from "./UpdateCenterPopover.js";
import { isDockManagedTerminal, TerminalDock, type TerminalDockSummary } from "./TerminalDock.js";
import {
  MAIN_APP_PLUGIN_ID,
  SHELL_SLOTS,
  buildMarketRecoveryRpc,
  coreCall,
  hasPluginIssue,
  isSlotInstalled,
  normalizeFocusPayload,
  resolveMarketTargetForPlugin,
  slotForPageId,
  slotFullTitle,
  slotRailLabel,
  slotTitle,
  summarizeWorkbenchCliSessions,
  toolForSlot,
  viewIdForPageId,
  type MarketRecoveryPlan,
  type PluginInventory,
  type ResourceItem,
  type ShellBookmarkSlot,
  type ShellFocusPayload,
  type ToolEntry,
} from "./types.js";
import { useEmbeddedViews } from "./useEmbeddedViews.js";
import { useShellQuotaForecast } from "./useShellQuotaForecast.js";

const subscribeTheme = (onChange: () => void) => theme.subscribe(() => onChange());
/** Rapid browsing writes the landing page once it settles, not once per page turned. */
const LAST_PAGE_WRITE_DELAY_MS = 800;
const NON_MANUAL_REFRESH_DEBOUNCE_MS = 450;
const DISMISSED_UPDATE_BANNER_STORAGE_KEY = "hikoo.sky.dismissedUpdateBannerVersion";
const getResolvedTheme = () => theme.mode();

interface ShellUpdateEventPayload {
  currentVersion?: string;
  channel?: string;
  status?: string;
  latest?: { version?: string; minSupportedVersion?: string; sha256?: string; githubReleaseUrl?: string; notesMd?: string };
  minSupportedVersion?: string;
  downloadPageUrl?: string;
  downloadState?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  downloadError?: string;
  installState?: string;
  installError?: string;
  canAutoInstall?: boolean;
  installFormat?: string;
  manualChannelUpgradeOnly?: boolean;
}

function normalizeUpdateVersion(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/^v/i, "");
  return trimmed || undefined;
}

function normalizeUpdateSha256(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  return trimmed || undefined;
}

function buildShellUpdateState(
  status: ShellUpdateState["status"],
  channel: string | undefined,
  version: string | undefined,
  sha256: string | undefined,
  next: ShellUpdateEventPayload,
  fallback?: ShellUpdateState | null,
): ShellUpdateState {
  return {
    status,
    channel: channel ?? fallback?.channel,
    version,
    sha256: sha256 ?? fallback?.sha256,
    notesMd: next.latest?.notesMd ?? fallback?.notesMd,
    minSupportedVersion: next.minSupportedVersion ?? next.latest?.minSupportedVersion ?? fallback?.minSupportedVersion,
    downloadPageUrl: next.downloadPageUrl ?? fallback?.downloadPageUrl,
    githubReleaseUrl: next.latest?.githubReleaseUrl ?? fallback?.githubReleaseUrl,
    downloadState: normalizeUpdateDownloadState(next.downloadState),
    downloadedBytes:
      typeof next.downloadedBytes === "number" && Number.isFinite(next.downloadedBytes)
        ? next.downloadedBytes
        : 0,
    totalBytes:
      typeof next.totalBytes === "number" && Number.isFinite(next.totalBytes)
        ? next.totalBytes
        : 0,
    downloadError: typeof next.downloadError === "string" && next.downloadError ? next.downloadError : undefined,
    installState: normalizeUpdateInstallState(next.installState),
    installError: typeof next.installError === "string" && next.installError ? next.installError : undefined,
    canAutoInstall: typeof next.canAutoInstall === "boolean" ? next.canAutoInstall : fallback?.canAutoInstall,
    installFormat: typeof next.installFormat === "string" && next.installFormat ? next.installFormat : fallback?.installFormat,
    manualChannelUpgradeOnly:
      typeof next.manualChannelUpgradeOnly === "boolean"
        ? next.manualChannelUpgradeOnly
        : fallback?.manualChannelUpgradeOnly,
  };
}

function readDismissedUpdateVersion(): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(DISMISSED_UPDATE_BANNER_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeDismissedUpdateVersion(version: string | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (version) window.localStorage.setItem(DISMISSED_UPDATE_BANNER_STORAGE_KEY, version);
    else window.localStorage.removeItem(DISMISSED_UPDATE_BANNER_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions in headless or restricted contexts.
  }
}

function normalizeUpdateDownloadState(raw: unknown): ShellUpdateState["downloadState"] {
  return raw === "downloading" || raw === "verified" || raw === "error" ? raw : "idle";
}

function normalizeUpdateInstallState(raw: unknown): ShellUpdateState["installState"] {
  return raw === "installing" || raw === "error" ? raw : "idle";
}

function resolveStartupPageId(
  prefs: UiPreferences,
  tools: readonly ToolEntry[],
): string {
  const mode = prefs.startupLanding ?? "catalog";
  if (mode === "catalog") return "catalog";
  if (mode === "last") {
    const saved = prefs.lastPageId;
    if (!saved || saved === "catalog") return "catalog";
    const slot = slotForPageId(saved);
    return slot && isSlotInstalled(slot, tools) ? slot.pageId : "catalog";
  }
  const chatSlot = slotForPageId("written-chat");
  return chatSlot && isSlotInstalled(chatSlot, tools) ? "written-chat" : "catalog";
}

function readNotificationAnchor(): { right: number; bottom: number } | undefined {
  if (typeof document === "undefined") return undefined;
  const bell = document.getElementById("btn-sky-notifications");
  const bellRect = bell?.getBoundingClientRect();
  if (!bellRect || bellRect.width <= 0 || bellRect.height <= 0) return undefined;
  return { right: Math.round(bellRect.right), bottom: Math.round(bellRect.bottom) };
}

function normalizeOriginPageId(pageId: string): FeedbackOriginPageId {
  return pageId === "catalog" || Boolean(slotForPageId(pageId))
    ? (pageId as FeedbackOriginPageId)
    : "unknown";
}

export function BookShellApp({ views }: { views: ShellViewsBridge | null }) {
  const bridge = useUiBridge();
  const shellCapabilities = useShellCapabilities();
  const locale = useUiLocale();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const mobileDrawerOpenRef = useRef(mobileDrawerOpen);
  mobileDrawerOpenRef.current = mobileDrawerOpen;
  const viewportTier = useViewportTier();
  const isMobileCompact = viewportTier === "mobile";
  const [mobileDetailState, setMobileDetailState] = useState<{ active: boolean; pageId?: string }>({
    active: false,
  });
  const [runtimeState, setRuntimeState] = useState<ShellRuntimeState | null>(null);
  const localUpdatesEnabled =
    shellCapabilities.nativeWindowControls && shellCapabilities.runtimeLocation === "local";
  const activeRuntimeNodeId = runtimeState?.activeTarget.hostId ?? bridge?.nodeId ?? "local";
  const activeRuntimeConnected = !runtimeState || runtimeState.activeTarget.status === "connected";
  const targetPlatform = runtimeState?.activeTarget.platform || bridge?.platform;
  const resolvedTheme = useSyncExternalStore(subscribeTheme, getResolvedTheme, getResolvedTheme);
  const windowFrame: "book" | "borderless" =
    preferences.windowFrame === "borderless" ? "borderless" : "book";

  const [tools, setTools] = useState<ToolEntry[]>([]);
  const [toolsLoaded, setToolsLoaded] = useState(false);
  const [resources, setResources] = useState<ResourceItem[]>([]);
  const [resourcesLoaded, setResourcesLoaded] = useState(false);
  const [landingResolved, setLandingResolved] = useState(false);
  const [pluginInventory, setPluginInventory] = useState<PluginInventory | null>(null);
  const pluginInventoryRef = useRef<PluginInventory | null>(pluginInventory);
  pluginInventoryRef.current = pluginInventory;
  const [recoveringMarket, setRecoveringMarket] = useState(false);
  const [installingBundledPluginId, setInstallingBundledPluginId] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [hubError, setHubError] = useState("");
  const [activePageId, setActivePageId] = useState("catalog");
  const [lastOriginPageId, setLastOriginPageId] = useState<FeedbackOriginPageId>("written-chat");
  const [feedbackPrefill, setFeedbackPrefill] = useState<{
    seq: number;
    payload: FeedbackPrefillPayload;
    mode: "append" | "cross-page";
  } | null>(null);
  const [feedbackOrbCapturing, setFeedbackOrbCapturing] = useState(false);
  const feedbackOrbBusyRef = useRef(false);
  const recapturePendingRef = useRef(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
  const [workbenchSessions, setWorkbenchSessions] = useState<TerminalSessionInfo[]>([]);
  const [harnessFallbackFocus, setHarnessFallbackFocus] = useState<{
    seq: number;
    harnessId?: string;
    scan?: boolean;
    returnPageId?: ShellFocusPayload["returnPageId"];
  } | null>(null);
  const [credentialsFocus, setCredentialsFocus] = useState<CredentialsFocusRequest | null>(null);
  const [externalMcpFocus, setExternalMcpFocus] = useState<ExternalMcpFocusRequest | null>(null);
  const [systemUpdatesFocus, setSystemUpdatesFocus] = useState<SystemUpdatesFocusRequest | null>(null);
  const [slots, setSlots] = useState<BookPortalSlots | null>(null);
  const [terminalToggleSignal, setTerminalToggleSignal] = useState(0);
  const [updateState, setUpdateState] = useState<ShellUpdateState | null>(null);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(() => readDismissedUpdateVersion());
  const updateStateRef = useRef<ShellUpdateState | null>(updateState);
  updateStateRef.current = updateState;
  const updateEventSeqRef = useRef(0);
  const [pluginHotUpdateState, setPluginHotUpdateState] = useState<PluginHotUpdateState | null>(null);
  const [marketUpdates, setMarketUpdates] = useState<UpdateCenterMarketSnapshot | null>(null);
  const [updateCenterOpen, setUpdateCenterOpen] = useState(false);
  const updateCenterRef = useRef<HTMLDivElement | null>(null);
  const prevUpdateCenterOpenRef = useRef(false);
  const [checkingAllUpdates, setCheckingAllUpdates] = useState(false);
  const [marketBusyLocalId, setMarketBusyLocalId] = useState<string | null>(null);
  const [marketBatchBusy, setMarketBatchBusy] = useState(false);
  const [marketBatchSummary, setMarketBatchSummary] = useState<UpdateCenterMarketBatchResult | null>(null);
  const [dismissedHotUpdateSig, setDismissedHotUpdateSig] = useState<string | null>(null);
  const autoReloadPluginIdsRef = useRef<Set<string>>(new Set());
  const lastUpdateNotifKeyRef = useRef<string | null>(null);
  const lastUpdateChannelRef = useRef<string | null>(null);
  const lastUpdateVersionRef = useRef<string | null>(null);
  const lastUpdateArtifactKeyRef = useRef<string | null>(null);
  const downloadOpSeqRef = useRef(0);
  const installOpSeqRef = useRef(0);
  const [nativeOverlaysAvailable, setNativeOverlaysAvailable] = useState(Boolean(views));
  const [notificationAvailable, setNotificationAvailable] = useState(Boolean(views));
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [quickFeedbackAvailable, setQuickFeedbackAvailable] = useState(Boolean(views));
  const [quickFeedbackOpen, setQuickFeedbackOpen] = useState(false);
  const [notificationUnreadCount, setNotificationUnreadCount] = useState(0);
  const [blockingDots, setBlockingDots] = useState<{ path: boolean; settings: boolean }>({
    path: false,
    settings: false,
  });
  const [dockSessions, setDockSessions] = useState<TerminalSessionInfo[]>([]);
  const [nativeTerminalOpen, setNativeTerminalOpen] = useState(false);
  const [nativeTerminalEmbeddedSupported, setNativeTerminalEmbeddedSupported] = useState<boolean>(() =>
    supportsEmbeddedTerminal(bridge?.platform),
  );
  const [fallbackTerminalSummary, setFallbackTerminalSummary] = useState<TerminalDockSummary>({
    open: false,
    runningCount: 0,
    tuiCount: 0,
    embeddedSupported: supportsEmbeddedTerminal(bridge?.platform),
  });
  const terminalHostEl = useMemo(
    () => (typeof document !== "undefined" ? document.getElementById("terminal-dock-root") : null),
    [],
  );
  const terminalSummary = useMemo<TerminalDockSummary>(() => {
    if (!nativeOverlaysAvailable) return fallbackTerminalSummary;
    let runningCount = 0;
    for (const session of dockSessions) {
      if (session.status === "running") runningCount += 1;
    }
    return {
      open: nativeTerminalOpen,
      runningCount,
      tuiCount: 0,
      embeddedSupported: nativeTerminalEmbeddedSupported,
    };
  }, [
    nativeOverlaysAvailable,
    fallbackTerminalSummary,
    dockSessions,
    nativeTerminalOpen,
    nativeTerminalEmbeddedSupported,
  ]);
  const {
    runningCount: cliRunningCount,
    attentionCount: cliAttentionCount,
  } = useMemo(() => summarizeWorkbenchCliSessions(workbenchSessions), [workbenchSessions]);
  const notificationSummary = useMemo(
    () => ({ open: notificationOpen, unreadCount: notificationUnreadCount }),
    [notificationOpen, notificationUnreadCount],
  );
  const [notificationFallbackOpen, setNotificationFallbackOpen] = useState(false);
  const useNativeNotification = nativeOverlaysAvailable && notificationAvailable && !notificationFallbackOpen;
  const bookRef = useRef<BookController | null>(null);
  const activePageRef = useRef(activePageId);
  const lastOriginPageRef = useRef<FeedbackOriginPageId>(lastOriginPageId);
  const feedbackDraftRef = useRef<FeedbackDraftState | null>(null);
  const prefillSeqRef = useRef(0);
  const harnessFallbackSeqRef = useRef(0);
  const credentialsFocusSeqRef = useRef(0);
  const externalMcpFocusSeqRef = useRef(0);
  const systemUpdatesFocusSeqRef = useRef(0);
  const settingsTabRef = useRef<SettingsTabId>(settingsTab);
  settingsTabRef.current = settingsTab;
  const toolsRef = useRef(tools);
  const prefsRef = useRef<UiPreferences>(preferences);
  const windowFrameRef = useRef<"book" | "borderless">(windowFrame);
  const snapshotContextRef = useRef({ theme: resolvedTheme, windowFrame, locale });
  const initializedLandingRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const landingInFlightRef = useRef(false);
  const pendingFocusRef = useRef<ShellFocusPayload | null>(null);
  const pendingTurnTargetRef = useRef<string | null>(null);
  const useNativeNotificationRef = useRef(useNativeNotification);
  useNativeNotificationRef.current = useNativeNotification;
  const notificationOpenRef = useRef(notificationOpen);
  notificationOpenRef.current = notificationOpen;
  const quickFeedbackOpenRef = useRef(quickFeedbackOpen);
  quickFeedbackOpenRef.current = quickFeedbackOpen;
  const desiredNotificationOpenRef = useRef(false);
  const notificationFallbackRef = useRef<HTMLDivElement | null>(null);
  const prevNotificationOpenRef = useRef(false);

  const restoreNotificationButtonFocus = useCallback(() => {
    if (typeof document === "undefined") return;
    if (dialogStack.size() > 0) return;
    document.getElementById("btn-sky-notifications")?.focus();
  }, []);

  const handleCloseNotifications = useCallback(() => {
    desiredNotificationOpenRef.current = false;
    if (nativeOverlaysAvailable && notificationAvailable && !notificationFallbackOpen && bridge) {
      void bridge
        .invoke("shell.overlay.setNotification", { open: false })
        .catch(() => undefined);
    }
    setNotificationFallbackOpen(false);
    setNotificationOpen(false);
  }, [bridge, nativeOverlaysAvailable, notificationAvailable, notificationFallbackOpen]);

  const handleToggleTerminal = useCallback(() => {
    if (nativeOverlaysAvailable && bridge) {
      void bridge.invoke("shell.overlay.setTerminal", { toggle: true }).catch(() => undefined);
      return;
    }
    setTerminalToggleSignal((n) => n + 1);
  }, [nativeOverlaysAvailable, bridge]);
  const handleToggleNotifications = useCallback(() => {
    const nextDesired = !notificationOpenRef.current;
    desiredNotificationOpenRef.current = nextDesired;
    if (nativeOverlaysAvailable && notificationAvailable && !notificationFallbackOpen && bridge) {
      const notificationAnchor = readNotificationAnchor();
      if (notificationAnchor) {
        void bridge.invoke("shell.overlay.syncLayout", { notificationAnchor }).catch(() => undefined);
      }
      void bridge
        .invoke<{ notificationOpen?: boolean; notificationAvailable?: boolean }>(
          "shell.overlay.setNotification",
          { toggle: true },
        )
        .then((nextState) => {
          if (nextState?.notificationAvailable === false) {
            setNotificationAvailable(false);
            setNotificationOpen(desiredNotificationOpenRef.current);
          }
        })
        .catch(() => {
          // Transient IPC failure falls back to DOM for this open cycle without permanently disabling native overlay.
          setNotificationFallbackOpen(nextDesired);
          setNotificationOpen(nextDesired);
        });
      return;
    }
    if (!nextDesired) setNotificationFallbackOpen(false);
    setNotificationOpen(nextDesired);
  }, [bridge, nativeOverlaysAvailable, notificationAvailable, notificationFallbackOpen]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [serviceOffline, setServiceOffline] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const channelInFlightRef = useRef<{ tools: boolean; resources: boolean; inventory: boolean }>({
    tools: false,
    resources: false,
    inventory: false,
  });
  const channelSeqRef = useRef<{ tools: number; resources: number; inventory: number }>({
    tools: 0,
    resources: 0,
    inventory: 0,
  });
  const queuedScopeRef = useRef<{ tools: boolean; resources: boolean; inventory: boolean; manual: boolean }>({
    tools: false,
    resources: false,
    inventory: false,
    manual: false,
  });
  const pendingDebounceRef = useRef<{ tools: boolean; resources: boolean; inventory: boolean }>({
    tools: false,
    resources: false,
    inventory: false,
  });
  const scheduleRefreshRef = useRef<
    (
      scope: Partial<{ tools: boolean; resources: boolean; inventory: boolean; manual?: boolean }>,
      immediate?: boolean,
    ) => void
  >(() => undefined);
  const dirtyFlagsRef = useRef<{ resources: boolean; inventory: boolean }>({
    resources: false,
    inventory: false,
  });
  const hubErrorsRef = useRef<{ tools: string; resources: string }>({
    tools: "",
    resources: "",
  });
  const lastSignaturesRef = useRef<{ tools: string; resources: string; inventory: string }>({
    tools: "",
    resources: "",
    inventory: "",
  });
  const flushDirtyForPageRef = useRef<(pageId: string) => void>(() => undefined);

  activePageRef.current = activePageId;
  if (activePageId !== "feedback") {
    lastOriginPageRef.current = normalizeOriginPageId(activePageId);
  }
  toolsRef.current = tools;
  prefsRef.current = preferences;
  windowFrameRef.current = windowFrame;
  snapshotContextRef.current = { theme: resolvedTheme, windowFrame, locale };

  const syncHostContext = useCallback(
    (patch: {
      activePageId?: string;
      pageTurnInFlight?: boolean;
      dialogOpen?: boolean;
      blockingModalOpen?: boolean;
      terminalDockOpen?: boolean;
    }) => {
      if (!bridge) return;
      void bridge.invoke("shell.syncHostContext", patch).catch(() => undefined);
    },
    [bridge],
  );

  useEffect(() => {
    const syncDialog = () =>
      syncHostContext({
        dialogOpen: dialogStack.size() > 0 || dialogStack.overlayCount() > 0,
        blockingModalOpen: dialogStack.size() > 0,
      });
    syncDialog();
    return dialogStack.subscribe(syncDialog);
  }, [syncHostContext]);

  useEffect(() => {
    syncHostContext({ terminalDockOpen: Boolean(terminalSummary.open) });
  }, [terminalSummary.open, syncHostContext]);

  useEffect(() => {
    if (activePageId !== "feedback") {
      setLastOriginPageId(normalizeOriginPageId(activePageId));
    }
    syncHostContext({ activePageId });
  }, [activePageId, syncHostContext]);

  useOverlayFocusAndEscape({
    open: notificationOpen,
    containerRef: notificationFallbackRef,
    autoFocus: !useNativeNotification,
    onRequestClose: handleCloseNotifications,
  });

  useEffect(() => {
    const wasOpen = prevNotificationOpenRef.current;
    prevNotificationOpenRef.current = notificationOpen;
    if (!notificationOpen) {
      if (wasOpen && typeof document !== "undefined") {
        const activeEl = document.activeElement;
        if (!activeEl || activeEl === document.body || activeEl === document.documentElement) {
          restoreNotificationButtonFocus();
        }
      }
      return;
    }
    return dialogStack.registerOverlay();
  }, [notificationOpen, restoreNotificationButtonFocus]);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{
        available?: boolean;
        notificationOpen?: boolean;
        notificationAvailable?: boolean;
        quickFeedbackOpen?: boolean;
        quickFeedbackAvailable?: boolean;
        terminalOpen?: boolean;
      }>("shell.overlay.state", {})
      .then((res) => {
        if (!alive || !res) return;
        const overlaysOk = Boolean(res.available);
        const notifOk = typeof res.notificationAvailable === "boolean" ? res.notificationAvailable : overlaysOk;
        const qfOk = typeof res.quickFeedbackAvailable === "boolean" ? res.quickFeedbackAvailable : overlaysOk;
        setNativeOverlaysAvailable(overlaysOk);
        setNotificationAvailable(notifOk);
        setQuickFeedbackAvailable(qfOk);
        if (typeof res.notificationOpen === "boolean") setNotificationOpen(res.notificationOpen);
        if (typeof res.quickFeedbackOpen === "boolean") setQuickFeedbackOpen(res.quickFeedbackOpen);
        if (typeof res.terminalOpen === "boolean") setNativeTerminalOpen(res.terminalOpen);
      })
      .catch(() => {
        if (alive) {
          setNativeOverlaysAvailable(false);
          setNotificationAvailable(false);
          setQuickFeedbackAvailable(false);
          setQuickFeedbackOpen(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [bridge]);

  useUiEvent<{
    notificationOpen?: boolean;
    notificationAvailable?: boolean;
    quickFeedbackOpen?: boolean;
    quickFeedbackAvailable?: boolean;
    terminalOpen?: boolean;
  }>("shell.overlay.state", (payload) => {
    if (typeof payload?.terminalOpen === "boolean") setNativeTerminalOpen(payload.terminalOpen);
    if (typeof payload?.quickFeedbackAvailable === "boolean") {
      setQuickFeedbackAvailable(payload.quickFeedbackAvailable);
    }
    if (typeof payload?.quickFeedbackOpen === "boolean") {
      setQuickFeedbackOpen(payload.quickFeedbackOpen);
    }
    if (typeof payload?.notificationAvailable === "boolean") {
      setNotificationAvailable(payload.notificationAvailable);
      if (payload.notificationAvailable) setNotificationFallbackOpen(false);
    }
    if (payload?.notificationAvailable === false && payload?.notificationOpen === false) {
      // Async native overlay crash/load failure: honor user's latest open intent via DOM fallback.
      setNotificationOpen(desiredNotificationOpenRef.current);
      return;
    }
    if (typeof payload?.notificationOpen === "boolean") {
      desiredNotificationOpenRef.current = payload.notificationOpen;
      setNotificationOpen(payload.notificationOpen);
    }
  });

  const syncHostTerminalCount = useCallback(async () => {
    if (!bridge || !nativeOverlaysAvailable) return;
    try {
      const [listRes, appsRes] = await Promise.allSettled([
        coreCall<{ sessions: TerminalSessionInfo[] }>(bridge, "terminal.list"),
        targetPlatform === "win32"
          ? coreCall<TerminalAppsResult>(bridge, "locations.terminalApps", {})
          : Promise.resolve<TerminalAppsResult | null>(null),
      ]);
      if (listRes.status === "fulfilled") {
        setDockSessions((listRes.value?.sessions ?? []).filter(isDockManagedTerminal));
      }
      if (targetPlatform === "win32") {
        if (appsRes.status === "fulfilled" && typeof appsRes.value?.embeddedSupported === "boolean") {
          setNativeTerminalEmbeddedSupported(appsRes.value.embeddedSupported);
        }
      } else {
        setNativeTerminalEmbeddedSupported(supportsEmbeddedTerminal(targetPlatform));
      }
    } catch {
      // Ignore transient daemon startup gaps.
    }
  }, [bridge, nativeOverlaysAvailable, targetPlatform]);

  const syncWorkbenchTerminals = useCallback(async () => {
    if (!bridge) return;
    try {
      // Invoke directly (not via coreCall/throne.call) so shell.ts delegate() registers mainWindow in workbenchWindows.
      const res = await bridge.invoke<{ sessions: TerminalSessionInfo[] }>("terminal.list", {
        scope: "workbench",
      });
      setWorkbenchSessions((res?.sessions ?? []).filter((s) => s.meta?.workbench === true));
    } catch {
      // Ignore transient daemon startup gaps.
    }
  }, [bridge]);

  const syncNotificationUnread = useCallback(async () => {
    if (!bridge) return;
    try {
      const res = await bridge.invoke<NotificationCenterSnapshot>("notifications.list", {});
      if (typeof res?.unreadCount === "number") setNotificationUnreadCount(res.unreadCount);
    } catch {
      // Ignore if daemon lacks notifications.list.
    }
  }, [bridge]);

  useEffect(() => {
    void syncHostTerminalCount();
  }, [syncHostTerminalCount]);

  useEffect(() => {
    void syncWorkbenchTerminals();
  }, [syncWorkbenchTerminals]);

  useEffect(() => {
    void syncNotificationUnread();
  }, [syncNotificationUnread]);

  useUiEvent<NotificationCenterSnapshot>(NOTIFICATIONS_CHANGED_EVENT, (payload) => {
    if (typeof payload?.unreadCount === "number") setNotificationUnreadCount(payload.unreadCount);
  });

  useUiEvent<{ cue?: unknown }>("shell.sound.cue", (payload) => {
    const cue = payload?.cue;
    if (cue === "knock" || cue === "stamp" || cue === "thud" || cue === "chime") {
      sound.play(cue, { enabled: true });
    }
  });

  useUiEvent<TerminalOpenedEvent>("terminal.opened", (payload) => {
    const session = payload?.session;
    if (!session?.terminalId) return;
    if (session.meta?.workbench === true) {
      setWorkbenchSessions((prev) => {
        const idx = prev.findIndex((s) => s.terminalId === session.terminalId);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = session;
          return next;
        }
        return [...prev, session];
      });
      return;
    }
    if (!nativeOverlaysAvailable || !isDockManagedTerminal(session)) return;
    setDockSessions((prev) => {
      const idx = prev.findIndex((s) => s.terminalId === session.terminalId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = session;
        return next;
      }
      return [...prev, session];
    });
  });

  useUiEvent<TerminalStateEvent>("terminal.state", (ev) => {
    if (!ev?.terminalId || ev.workbench !== true) return;
    setWorkbenchSessions((prev) => {
      const idx = prev.findIndex((s) => s.terminalId === ev.terminalId);
      if (idx < 0) return prev;
      const cur = prev[idx]!;
      if (cur.activity === ev.activity && cur.lastOutputAt === ev.lastOutputAt) return prev;
      const next = [...prev];
      next[idx] = {
        ...cur,
        activity: ev.activity,
        ...(ev.lastOutputAt ? { lastOutputAt: ev.lastOutputAt } : {}),
      };
      return next;
    });
  });

  useUiEvent<TerminalExitEvent>("terminal.exit", (ev) => {
    if (!ev?.terminalId) return;
    if (ev.workbench === true) {
      setWorkbenchSessions((prev) => {
        if (ev.removed === true) return prev.filter((s) => s.terminalId !== ev.terminalId);
        const idx = prev.findIndex((s) => s.terminalId === ev.terminalId);
        if (idx < 0) return prev;
        const next = [...prev];
        next[idx] = {
          ...next[idx]!,
          status: "exited",
          activity: "exited",
          exitCode: ev.exitCode,
          signal: ev.signal,
          exitedAt: ev.exitedAt,
        };
        return next;
      });
      return;
    }
    if (!nativeOverlaysAvailable) return;
    setDockSessions((prev) =>
      prev.map((s) =>
        s.terminalId === ev.terminalId
          ? { ...s, status: "exited", exitCode: ev.exitCode, signal: ev.signal, exitedAt: ev.exitedAt }
          : s,
      ),
    );
  });

  useEffect(() => {
    if (!bridge) return;
    let rafId = 0;
    const publishBounds = () => {
      rafId = 0;
      const area = document.getElementById("work-area");
      if (!area) return;
      const rect = area.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const stageBounds = {
        x: Math.ceil(rect.left),
        y: Math.ceil(rect.top),
        width: Math.max(0, Math.floor(rect.right) - Math.ceil(rect.left)),
        height: Math.max(0, Math.floor(rect.bottom) - Math.ceil(rect.top)),
      };
      if (nativeOverlaysAvailable) {
        const notificationAnchor = readNotificationAnchor();
        void bridge
          .invoke("shell.overlay.syncLayout", {
            stageBounds,
            ...(notificationAnchor ? { notificationAnchor } : {}),
          })
          .catch(() => undefined);
      }
    };
    const scheduleBounds = () => {
      if (!rafId) rafId = requestAnimationFrame(publishBounds);
    };
    publishBounds();
    const area = document.getElementById("work-area");
    const observer = area && typeof ResizeObserver === "function" ? new ResizeObserver(scheduleBounds) : null;
    if (area && observer) observer.observe(area);
    window.addEventListener("resize", scheduleBounds);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [bridge, windowFrame, locale, nativeOverlaysAvailable, slots, activePageId]);

  const handleOpenSettingsUpdates = useCallback(() => {
    setSettingsTab("system");
    const requestFocus = () => {
      setSystemUpdatesFocus({ seq: ++systemUpdatesFocusSeqRef.current, section: "appUpdates" });
    };
    requestFocus();
    const pending = bookRef.current?.selectPage("settings", true);
    if (pending && typeof pending.then === "function") {
      void pending.then(() => requestFocus());
    }
  }, []);

  const requestExternalMcpFocus = useCallback(() => {
    setExternalMcpFocus({ seq: ++externalMcpFocusSeqRef.current, expandGuide: true });
  }, []);

  const syncUpdateNotification = useCallback(
    (next: ShellUpdateEventPayload) => {
      if (!bridge) return;
      const dedupKey = "system:APP_UPDATE_AVAILABLE:hikoo";
      const nextChannel = typeof next.channel === "string" && next.channel.trim() ? next.channel.trim() : undefined;
      const channelChanged = Boolean(
        nextChannel && lastUpdateChannelRef.current && nextChannel !== lastUpdateChannelRef.current,
      );
      if (nextChannel) lastUpdateChannelRef.current = nextChannel;
      if (channelChanged) lastUpdateNotifKeyRef.current = null;

      const clearUpdateUi = () => {
        setUpdateState(null);
        lastUpdateNotifKeyRef.current = null;
        lastUpdateVersionRef.current = null;
        lastUpdateArtifactKeyRef.current = null;
        downloadOpSeqRef.current += 1;
        installOpSeqRef.current += 1;
      };
      const syncArtifactKey = (artifactKey: string) => {
        if (lastUpdateArtifactKeyRef.current !== artifactKey) {
          lastUpdateArtifactKeyRef.current = artifactKey;
          downloadOpSeqRef.current += 1;
          installOpSeqRef.current += 1;
        }
      };

      if (next.status === "update-required" || next.status === "update-available") {
        const version = normalizeUpdateVersion(next.latest?.version);
        const sha256 = normalizeUpdateSha256(next.latest?.sha256);
        const required = next.status === "update-required";
        const isManualChannel = Boolean(next.manualChannelUpgradeOnly);
        lastUpdateVersionRef.current = version ?? null;
        syncArtifactKey(`${nextChannel ?? ""}:${version ?? ""}:${sha256 ?? ""}`);
        setUpdateState(buildShellUpdateState(next.status, nextChannel, version, sha256, next));
        const notifKey = `${next.status}:${version ?? ""}:${next.minSupportedVersion ?? ""}:${isManualChannel ? "manual" : "auto"}`;
        if (lastUpdateNotifKeyRef.current !== notifKey) {
          lastUpdateNotifKeyRef.current = notifKey;
          const actions: Array<
            | { kind: "navigate"; label: string; payload: { pageId: "settings"; tab: "system" } }
            | { kind: "open-external"; label: string; url: string }
          > = [
            {
              kind: "navigate",
              label: isManualChannel
                ? tr("sky.update.bannerManualChannelBtn", "查看升级指引")
                : tr("sky.update.bannerGoSettings", "前往更新"),
              payload: { pageId: "settings", tab: "system" },
            },
          ];
          const externalUrl = isManualChannel
            ? resolveManualUpgradeUrl(next.latest?.githubReleaseUrl, next.downloadPageUrl)
            : resolveManualUpgradeUrl(undefined, next.downloadPageUrl);
          if (externalUrl) {
            actions.push({
              kind: "open-external",
              label: tr("sky.update.bannerDownloadPage", "下载页"),
              url: externalUrl,
            });
          }
          const copy = isManualChannel
            ? formatManualChannelCopy({
                required,
                version: version ?? "",
                minSupportedVersion: next.minSupportedVersion,
                installFormat: next.installFormat,
              })
            : required
              ? tr("sky.update.bannerRequired", "当前客户端低于最低兼容版本（v{min}），请升级至 v{version} 以继续使用完整服务。", {
                  min: next.minSupportedVersion ?? version ?? "",
                  version: version ?? "",
                })
              : tr("sky.update.bannerAvailable", "发现 Hikoo 新版本 v{version}，可一键下载并自动校验后安装。", {
                  version: version ?? "",
                });
          void bridge
            .invoke("notifications.upsert", {
              dedupKey,
              category: "system",
              severity: required ? "error" : "warn",
              code: required ? "APP_UPDATE_REQUIRED" : "APP_UPDATE_AVAILABLE",
              ...(version ? { fingerprint: version } : {}),
              title: copy,
              body: copy,
              actions,
            })
            .catch(() => undefined);
        }
      } else if (next.status === "checking" || next.status === "error") {
        const version = normalizeUpdateVersion(next.latest?.version);
        if (!version) {
          if (next.status === "error" || channelChanged) {
            clearUpdateUi();
          }
          return;
        }
        const sha256 = normalizeUpdateSha256(next.latest?.sha256);
        const currentVersion = normalizeUpdateVersion(next.currentVersion);
        const minSupported = normalizeUpdateVersion(next.minSupportedVersion ?? next.latest?.minSupportedVersion);
        const versionCmp = currentVersion ? compareDisplaySemver(currentVersion, version) : null;
        const minCmp = currentVersion && minSupported ? compareDisplaySemver(currentVersion, minSupported) : null;
        const isHigherThanCurrent = versionCmp !== null && versionCmp < 0;
        const isRequiredByMin = minCmp !== null && minCmp < 0;
        const isSameVersion = Boolean(lastUpdateVersionRef.current && lastUpdateVersionRef.current === version);
        if (!isSameVersion && !isHigherThanCurrent && !isRequiredByMin) {
          if (next.status === "error") clearUpdateUi();
          return;
        }
        lastUpdateVersionRef.current = version;
        syncArtifactKey(`${nextChannel ?? ""}:${version}:${sha256 ?? ""}`);
        setUpdateState((prev) => {
          const isSameAsPrev = Boolean(prev?.version && prev.version === version);
          const derivedStatus: ShellUpdateState["status"] =
            isRequiredByMin || (isSameAsPrev && prev!.status === "update-required")
              ? "update-required"
              : "update-available";
          return buildShellUpdateState(
            derivedStatus,
            nextChannel,
            version,
            sha256,
            next,
            isSameAsPrev ? prev : undefined,
          );
        });
      } else if (next.status === "up-to-date" || next.status === "unavailable") {
        clearUpdateUi();
        if (next.status === "up-to-date") {
          setDismissedUpdateVersion(null);
          writeDismissedUpdateVersion(null);
          void bridge.invoke("notifications.resolve", { dedupKey }).catch(() => undefined);
        }
      }
    },
    [bridge],
  );

  const handleStartUpdateDownload = useCallback(() => {
    if (!bridge) return;
    const opSeq = ++downloadOpSeqRef.current;
    const activeVersion = updateStateRef.current?.version;
    const activeSha256 = updateStateRef.current?.sha256;
    if (activeVersion && dismissedUpdateVersion === activeVersion) {
      setDismissedUpdateVersion(null);
      writeDismissedUpdateVersion(null);
    }
    setUpdateState((prev) =>
      prev && (prev.downloadState === "idle" || prev.downloadState === "error")
        ? { ...prev, downloadState: "downloading", downloadError: undefined }
        : prev,
    );
    void bridge
      .invoke<ShellUpdateEventPayload>("shell.update.download", {})
      .then((res) => {
        if (res && opSeq === downloadOpSeqRef.current) syncUpdateNotification(res);
      })
      .catch((error) => {
        if (opSeq !== downloadOpSeqRef.current) return;
        const rawMessage = error instanceof Error ? error.message : String(error);
        setUpdateState((prev) =>
          prev &&
          prev.downloadState === "downloading" &&
          (!activeVersion || prev.version === activeVersion) &&
          (!activeSha256 || prev.sha256 === activeSha256)
            ? { ...prev, downloadState: "error", downloadError: rawMessage }
            : prev,
        );
      });
  }, [bridge, dismissedUpdateVersion, syncUpdateNotification]);

  const handleInstallAndRestartUpdate = useCallback(() => {
    if (!bridge) return;
    const opSeq = ++installOpSeqRef.current;
    const activeVersion = updateStateRef.current?.version;
    const activeSha256 = updateStateRef.current?.sha256;
    setUpdateState((prev) =>
      prev && prev.downloadState === "verified" && prev.installState !== "installing"
        ? { ...prev, installState: "installing", installError: undefined }
        : prev,
    );
    void bridge
      .invoke("shell.update.installAndRestart", {})
      .catch((error) => {
        if (opSeq !== installOpSeqRef.current) return;
        const rawMessage = error instanceof Error ? error.message : String(error);
        setUpdateState((prev) =>
          prev &&
          prev.installState === "installing" &&
          (!activeVersion || prev.version === activeVersion) &&
          (!activeSha256 || prev.sha256 === activeSha256)
            ? { ...prev, installState: "error", installError: rawMessage }
            : prev,
        );
      });
  }, [bridge]);

  const handleCloseUpdateCenter = useCallback(() => {
    setUpdateCenterOpen(false);
  }, []);

  useOverlayFocusAndEscape({
    open: updateCenterOpen,
    containerRef: updateCenterRef,
    onRequestClose: handleCloseUpdateCenter,
    autoFocus: false,
  });

  useLayoutEffect(() => {
    if (!updateCenterOpen) return;
    updateCenterRef.current?.focus({ preventScroll: true });
  }, [updateCenterOpen]);

  useEffect(() => {
    if (!updateCenterOpen) return;
    return dialogStack.registerOverlay();
  }, [updateCenterOpen]);

  const handleApplyPluginHotUpdates = useCallback(
    (pluginId?: string) => {
      if (!bridge) return;
      void bridge
        .invoke<PluginHotUpdateState>("shell.pluginHotUpdate.apply", pluginId ? { pluginId } : {})
        .then((res) => {
          const normalized = normalizePluginHotUpdateState(res);
          if (normalized) setPluginHotUpdateState(normalized);
        })
        .catch((error) => {
          toast.push({ tone: "error", text: formatVortexError(error) });
        });
    },
    [bridge, toast],
  );

  const handleDismissPluginRollbackNotice = useCallback(
    (noticeId: string) => {
      if (!bridge) return;
      void bridge
        .invoke<PluginHotUpdateState>("shell.pluginHotUpdate.dismissNotice", { noticeId })
        .then((res) => {
          const normalized = normalizePluginHotUpdateState(res);
          if (normalized) setPluginHotUpdateState(normalized);
        })
        .catch(() => {});
    },
    [bridge],
  );

  const handleCheckAllUpdates = useCallback(async () => {
    if (!bridge || checkingAllUpdates) return;
    setCheckingAllUpdates(true);
    setMarketBatchSummary(null);
    const seqBefore = updateEventSeqRef.current;
    try {
      const res = await bridge.invoke<ShellUpdateEventPayload>("shell.update.check", {});
      if (res && updateEventSeqRef.current === seqBefore) syncUpdateNotification(res);
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setCheckingAllUpdates(false);
    }
  }, [bridge, checkingAllUpdates, syncUpdateNotification, toast]);

  const handleMarketUpdateAllSafe = useCallback(async () => {
    if (!bridge || marketBatchBusy || marketBusyLocalId !== null) return;
    setMarketBatchBusy(true);
    setMarketBatchSummary(null);
    try {
      const result = await bridge.invoke<UpdateCenterMarketBatchResult>("shell.update.marketUpdateAll", {});
      if (result) setMarketBatchSummary(result);
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setMarketBatchBusy(false);
    }
  }, [bridge, marketBatchBusy, marketBusyLocalId, toast]);

  const handleUpdatePillAction = useCallback(() => {
    setUpdateCenterOpen((open) => !open);
  }, []);

  const handleDismissUpdateBanner = useCallback(() => {
    const cur = updateStateRef.current;
    if (!cur || cur.status === "update-required") return;
    const version = cur.version?.trim();
    if (!version) return;
    setDismissedUpdateVersion(version);
    writeDismissedUpdateVersion(version);
  }, []);

  const pluginHotUpdateChrome = useMemo(
    () => derivePluginHotUpdateChrome(pluginHotUpdateState),
    [pluginHotUpdateState],
  );

  const marketUpdateCount = marketUpdates?.items.length ?? 0;

  const updateSummary = useMemo<SkyUpdateChromeSummary | null>(() => {
    if (!localUpdatesEnabled) return null;
    if (updateState) {
      const version = updateState.version ?? updateState.minSupportedVersion ?? "";
      if (version) {
        return {
          kind: "desktop",
          status: updateState.status,
          version,
          downloadState: updateState.downloadState,
          downloadedBytes: updateState.downloadedBytes,
          totalBytes: updateState.totalBytes,
          installState: updateState.installState,
          canAutoInstall: updateState.canAutoInstall,
          installFormat: updateState.installFormat,
          manualChannelUpgradeOnly: updateState.manualChannelUpgradeOnly,
        };
      }
    }
    if (pluginHotUpdateChrome) {
      return {
        kind: "plugin-hot-update",
        ...pluginHotUpdateChrome,
      };
    }
    if (marketUpdateCount > 0) {
      return {
        kind: "market-subtle",
        count: marketUpdateCount,
      };
    }
    return null;
  }, [localUpdatesEnabled, updateState, pluginHotUpdateChrome, marketUpdateCount]);

  const updateBannerVisible = Boolean(
    localUpdatesEnabled &&
      updateState &&
      (updateState.status === "update-required" ||
        (updateState.status === "update-available" &&
          (!updateState.version || dismissedUpdateVersion !== updateState.version))),
  );

  const effectiveMobileDetail = Boolean(
    isMobileCompact &&
      mobileDetailState.active &&
      activePageId.startsWith("written-") &&
      activePageId !== "written-usage" &&
      (!mobileDetailState.pageId || mobileDetailState.pageId === activePageId) &&
      !mobileDrawerOpen,
  );

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const workspace = document.getElementById("workspace");
    if (workspace) {
      workspace.dataset.mobileDetail = effectiveMobileDetail ? "true" : "false";
    }
  }, [effectiveMobileDetail]);

  const activeRollbackNotice = pluginHotUpdateState?.recentRollbacks?.[0] ?? null;
  const queuedHotUpdateItems = useMemo(
    () => (pluginHotUpdateState?.items ?? []).filter((item) => item.phase === "queued-apply"),
    [pluginHotUpdateState],
  );
  const readyHotUpdateItems = useMemo(
    () => (pluginHotUpdateState?.items ?? []).filter((item) => item.phase === "ready"),
    [pluginHotUpdateState],
  );
  const readyHotUpdateSig = useMemo(
    () => (readyHotUpdateItems.length > 0 ? pluginHotUpdateSignature(readyHotUpdateItems) : ""),
    [readyHotUpdateItems],
  );
  const pluginHotUpdateBannerMode: "rollback" | "queued" | "ready" | null =
    !localUpdatesEnabled
      ? null
      : updateState?.status === "update-required"
        ? null
        : activeRollbackNotice
          ? "rollback"
          : updateBannerVisible
            ? null
            : queuedHotUpdateItems.length > 0
              ? "queued"
              : readyHotUpdateItems.length > 0 && dismissedHotUpdateSig !== readyHotUpdateSig
                ? "ready"
                : null;
  const anyBannerVisible = updateBannerVisible || pluginHotUpdateBannerMode !== null;

  const overlaySuspendsViewRef = useRef(false);

  const {
    embedErrors,
    staleViewIds,
    loadedViewIds,
    setPageTurnInFlight,
    hideAll,
    dispatchFocusForPage,
    syncActive: rawSyncActive,
    reloadStaleView,
    captureForTurn,
    invalidateSnapshots,
    pruneStale,
    retryView,
  } = useEmbeddedViews(
    views,
    bridge,
    activePageRef,
    pendingFocusRef,
    `${windowFrame}:${slots ? 1 : 0}:${anyBannerVisible ? 1 : 0}:${effectiveMobileDetail ? 1 : 0}:${isMobileCompact ? 1 : 0}`,
    toolsRef,
    snapshotContextRef,
    () => !overlaySuspendsViewRef.current,
  );

  const syncActive = useCallback(
    (pageId: string, nextTools: readonly ToolEntry[]) =>
      overlaySuspendsViewRef.current ? Promise.resolve() : rawSyncActive(pageId, nextTools),
    [rawSyncActive],
  );

  useEffect(() => {
    invalidateSnapshots();
  }, [resolvedTheme, windowFrame, locale, invalidateSnapshots]);

  const capabilities = useMemo<BookCapabilityDescriptor[]>(
    () =>
      SHELL_SLOTS.map((slot) => ({
        id: slot.pageId,
        label: slotRailLabel(slot),
        title: slotFullTitle(slot),
        icon: slot.icon,
      })),
    [locale],
  );

  const embeddedSlots = useMemo(
    () => SHELL_SLOTS.filter((slot) => !BUILTIN_PAGE_IDS.has(slot.pageId)),
    [],
  );

  const bookSignature = useMemo(
    () => JSON.stringify({ locale, caps: capabilities.map((c) => [c.id, c.label, c.title, c.icon]) }),
    [locale, capabilities],
  );

  useSkyChrome({
    activePageId,
    activePageRef,
    tools,
    toolsRef,
    locale,
    resolvedTheme,
    windowFrame,
    windowFrameRef,
    bridge,
    setPreferences,
    terminalSummary,
    notificationSummary,
    updateSummary,
    updateCenterOpen,
    serviceOffline,
    nativeWindowControls: shellCapabilities.nativeWindowControls,
    onToggleNotifications: handleToggleNotifications,
    onToggleTerminal: handleToggleTerminal,
    onUpdateAction: handleUpdatePillAction,
    onError: setHubError,
  });

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
  }, [preferences.locale]);

  useEffect(() => {
    const scrollCtrl = initPaperScroll();
    return () => scrollCtrl.destroy();
  }, []);

  useLayoutEffect(() => {
    const pages = [{ id: "catalog" }, ...capabilities.map((c) => ({ id: c.id }))];
    const desired = pages.some((p) => p.id === activePageRef.current)
      ? activePageRef.current
      : "catalog";

    activePageRef.current = desired;
    setActivePageId(desired);

    const controller = createBook({
      pages,
      capabilities,
      homePageId: "catalog",
      initialPage: desired,
      pageMarkup: renderBookPageShell,
      onPageTransitionStart(id) {
        cancelAllDissolves();
        if (id !== activePageRef.current) {
          if (!initializedLandingRef.current && !landingInFlightRef.current) {
            userNavigatedRef.current = true;
          }
        }
        activePageRef.current = id;
        pendingTurnTargetRef.current = id;
        setActivePageId(id);
      },
      async onPreparePageTurn({ plan, rect }) {
        if (windowFrameRef.current === "borderless") return { cancelAnimation: true };
        syncHostContext({ pageTurnInFlight: true });
        pendingTurnTargetRef.current = plan.targetId;
        return captureForTurn(plan, rect);
      },
      async onPageTurnBegin() {
        await hideAll();
        const targetId = pendingTurnTargetRef.current;
        if (targetId) {
          const focus = pendingFocusRef.current?.pageId === targetId ? pendingFocusRef.current : undefined;
          await dispatchFocusForPage(targetId, focus);
        }
      },
      onPageTurnCancel() {
        setPageTurnInFlight(false);
        syncHostContext({ activePageId: activePageRef.current, pageTurnInFlight: false });
        pendingTurnTargetRef.current = null;
      },
      onPageSettled(id) {
        setPageTurnInFlight(false);
        syncHostContext({ activePageId: id, pageTurnInFlight: false });
        pendingTurnTargetRef.current = null;
        activePageRef.current = id;
        setActivePageId(id);
        void syncActive(id, toolsRef.current);
        flushDirtyForPageRef.current(id);
        if (initializedLandingRef.current) {
          if (lastPageTimerRef.current) clearTimeout(lastPageTimerRef.current);
          lastPageTimerRef.current = setTimeout(() => {
            lastPageTimerRef.current = null;
            const settled = activePageRef.current;
            if (prefsRef.current.lastPageId !== settled) void setPreferences({ lastPageId: settled });
          }, LAST_PAGE_WRITE_DELAY_MS);
        }
      },
    });
    bookRef.current = controller;

    setSlots(queryBookSlots(embeddedSlots.map((slot) => slot.pageId)));
    void syncActive(desired, toolsRef.current);

    return () => {
      controller.destroy();
      if (bookRef.current === controller) bookRef.current = null;
    };
    // Rebuild book frame strictly when locale changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookSignature]);

  // Keep Feedback as a single rail entry: when the pinned rail footer button is enabled
  // and the in-place quick-feedback overlay is available, hide the duplicate `#tab-feedback`
  // in the scrollable tab list; when disabled or unavailable, unhide `#tab-feedback` so full
  // Feedback stays directly reachable without forcing an unexpected page navigation.
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const feedbackTab = document.getElementById("tab-feedback");
    if (feedbackTab) {
      feedbackTab.hidden =
        preferences.feedbackOrb !== false &&
        nativeOverlaysAvailable &&
        quickFeedbackAvailable;
    }
  }, [slots, preferences.feedbackOrb, nativeOverlaysAvailable, quickFeedbackAvailable, bookSignature]);

  const runRefresh = useCallback(
    async (scope: { tools: boolean; resources: boolean; inventory: boolean; manual?: boolean }) => {
      if (!bridge) {
        setToolsLoaded(true);
        setHubError(tr("sky.bridgeUnavailable", "页面暂时无法连接 Hikoo 后台服务。请重新打开页面或重启 Hikoo。"));
        return;
      }
      if (scope.manual) {
        invalidateSharedHarnessesList(bridge);
      }

      const needLanding = !initializedLandingRef.current;
      const wantTools = scope.tools || needLanding;
      const wantResources = scope.resources || needLanding;
      const wantInventory = scope.inventory || needLanding;

      let launchTools = false;
      let launchResources = false;
      let launchInventory = false;

      if (wantTools) {
        if (channelInFlightRef.current.tools) {
          queuedScopeRef.current.tools = true;
          queuedScopeRef.current.manual ||= Boolean(scope.manual);
        } else {
          channelInFlightRef.current.tools = true;
          launchTools = true;
        }
      }
      if (wantResources) {
        if (channelInFlightRef.current.resources) {
          queuedScopeRef.current.resources = true;
          queuedScopeRef.current.manual ||= Boolean(scope.manual);
        } else {
          channelInFlightRef.current.resources = true;
          dirtyFlagsRef.current.resources = false;
          launchResources = true;
        }
      }
      if (wantInventory) {
        if (channelInFlightRef.current.inventory) {
          queuedScopeRef.current.inventory = true;
          queuedScopeRef.current.manual ||= Boolean(scope.manual);
        } else {
          channelInFlightRef.current.inventory = true;
          dirtyFlagsRef.current.inventory = false;
          launchInventory = true;
        }
      }

      if (!launchTools && !launchResources && !launchInventory) return;

      const drainQueued = () => {
        if (!mountedRef.current) return;
        const queued = queuedScopeRef.current;
        const nextTools = queued.tools && !channelInFlightRef.current.tools;
        const nextResources = queued.resources && !channelInFlightRef.current.resources;
        const nextInventory = queued.inventory && !channelInFlightRef.current.inventory;
        if (!nextTools && !nextResources && !nextInventory) return;
        const nextManual = queued.manual;
        if (nextTools) queued.tools = false;
        if (nextResources) queued.resources = false;
        if (nextInventory) queued.inventory = false;
        if (!queued.tools && !queued.resources && !queued.inventory) queued.manual = false;
        const nextScope = {
          tools: nextTools,
          resources: nextResources,
          inventory: nextInventory,
          manual: nextManual,
        };
        if (nextManual) {
          void runRefresh(nextScope);
        } else {
          scheduleRefreshRef.current(nextScope, false);
        }
      };

      const manualErrors: string[] = [];
      const hadTools = lastSignaturesRef.current.tools !== "";
      const hadResources = lastSignaturesRef.current.resources !== "";
      const hadInventory = lastSignaturesRef.current.inventory !== "";

      // Start all requested RPCs concurrently in the same tick; each channel settles and commits independently.
      const toolsSeq = launchTools ? ++channelSeqRef.current.tools : 0;
      const resourcesSeq = launchResources ? ++channelSeqRef.current.resources : 0;
      const inventorySeq = launchInventory ? ++channelSeqRef.current.inventory : 0;

      const toolsReq = launchTools ? bridge.invoke<ToolEntry[]>("shell.listTools") : null;
      const prefsReq = launchTools && needLanding ? bridge.getPreferences() : null;
      const resourcesReq = launchResources
        ? coreCall<{ resources: ResourceItem[] }>(bridge, "resources.list")
        : null;
      const inventoryReq = launchInventory
        ? bridge.invoke<PluginInventory>("throne.plugins.inventory")
        : null;

      const branches: Promise<void>[] = [];

      if (launchTools && toolsReq) {
        branches.push(
          (async () => {
            try {
              const [toolsRes, prefsRes] = await Promise.allSettled([
                toolsReq,
                prefsReq ?? Promise.resolve(prefsRef.current),
              ]);
              if (!mountedRef.current || toolsSeq !== channelSeqRef.current.tools) return;

              let nextTools = toolsRef.current;
              if (toolsRes.status === "fulfilled" && toolsRes.value !== null) {
                nextTools = toolsRes.value ?? [];
                toolsRef.current = nextTools;
                hubErrorsRef.current.tools = "";
                const sig = JSON.stringify(nextTools);
                if (sig !== lastSignaturesRef.current.tools) {
                  lastSignaturesRef.current.tools = sig;
                  setTools(nextTools);
                }
              } else if (toolsRes.status === "rejected") {
                const msg = formatVortexError(toolsRes.reason);
                if (hadTools) manualErrors.push(msg);
                else hubErrorsRef.current.tools = msg;
              }
              setToolsLoaded(true);
              setHubError(hubErrorsRef.current.tools || hubErrorsRef.current.resources);

              if (toolsRes.status === "fulfilled") {
                await pruneStale(nextTools);
                if (!mountedRef.current || toolsSeq !== channelSeqRef.current.tools) return;
                if (autoReloadPluginIdsRef.current.size > 0) {
                  const activeSlot = slotForPageId(activePageRef.current);
                  const activeTool = activeSlot ? toolForSlot(nextTools, activeSlot) : undefined;
                  if (activeTool && autoReloadPluginIdsRef.current.has(activeTool.id)) {
                    autoReloadPluginIdsRef.current.delete(activeTool.id);
                    await reloadStaleView(activePageRef.current, nextTools);
                    if (!mountedRef.current || toolsSeq !== channelSeqRef.current.tools) return;
                  }
                  autoReloadPluginIdsRef.current.clear();
                }
              }

              if (needLanding && !initializedLandingRef.current) {
                if (toolsRes.status !== "fulfilled" || prefsRes.status !== "fulfilled") {
                  if (activePageRef.current !== "catalog" && toolsRes.status === "fulfilled") {
                    void syncActive(activePageRef.current, nextTools);
                  }
                  return;
                }
                initializedLandingRef.current = true;
                const latestPrefs = prefsRes.value;
                prefsRef.current = latestPrefs;
                if (!userNavigatedRef.current) {
                  const landing = resolveStartupPageId(latestPrefs, nextTools);
                  if (landing !== activePageRef.current && bookRef.current) {
                    landingInFlightRef.current = true;
                    try {
                      await bookRef.current.selectPage(landing, false);
                    } finally {
                      landingInFlightRef.current = false;
                    }
                  } else {
                    void syncActive(activePageRef.current, nextTools);
                  }
                } else {
                  void syncActive(activePageRef.current, nextTools);
                  if (latestPrefs.lastPageId !== activePageRef.current) {
                    void setPreferences({ lastPageId: activePageRef.current });
                  }
                }
                if (mountedRef.current) setLandingResolved(true);
              } else if (activePageRef.current !== "catalog") {
                void syncActive(activePageRef.current, nextTools);
              }
            } finally {
              channelInFlightRef.current.tools = false;
              drainQueued();
            }
          })(),
        );
      }

      if (launchResources && resourcesReq) {
        branches.push(
          (async () => {
            try {
              const [catalogRes] = await Promise.allSettled([resourcesReq]);
              if (!mountedRef.current || resourcesSeq !== channelSeqRef.current.resources) return;

              if (catalogRes.status === "fulfilled" && catalogRes.value !== null) {
                hubErrorsRef.current.resources = "";
                const nextResources = catalogRes.value?.resources ?? [];
                const sig = JSON.stringify(nextResources);
                const sigChanged = sig !== lastSignaturesRef.current.resources;
                if (sigChanged) {
                  lastSignaturesRef.current.resources = sig;
                  setResources(nextResources);
                }
                setResourcesLoaded(true);
                if ((hadResources && sigChanged) || scope.manual) {
                  setLastUpdated((prev) => new Date(Math.max(Date.now(), (prev?.getTime() ?? 0) + 1)));
                }
              } else if (catalogRes.status === "rejected") {
                dirtyFlagsRef.current.resources = true;
                const msg = formatVortexError(catalogRes.reason);
                if (hadResources) manualErrors.push(msg);
                else hubErrorsRef.current.resources = msg;
              }
              setHubError(hubErrorsRef.current.tools || hubErrorsRef.current.resources);
            } finally {
              channelInFlightRef.current.resources = false;
              drainQueued();
            }
          })(),
        );
      }

      if (launchInventory && inventoryReq) {
        branches.push(
          (async () => {
            try {
              const [invRes] = await Promise.allSettled([inventoryReq]);
              if (!mountedRef.current || inventorySeq !== channelSeqRef.current.inventory) return;

              if (invRes.status === "fulfilled" && invRes.value !== null) {
                const nextInv = invRes.value ?? null;
                const sig = JSON.stringify(nextInv);
                if (sig !== lastSignaturesRef.current.inventory) {
                  lastSignaturesRef.current.inventory = sig;
                  setPluginInventory(nextInv);
                }
              } else if (invRes.status === "rejected") {
                dirtyFlagsRef.current.inventory = true;
                const msg = formatVortexError(invRes.reason);
                if (hadInventory) manualErrors.push(msg);
              }
            } finally {
              channelInFlightRef.current.inventory = false;
              drainQueued();
            }
          })(),
        );
      }

      await Promise.all(branches);
      if (mountedRef.current && scope.manual && manualErrors.length > 0) {
        toast.push({ id: "sky-hub-refresh-err", tone: "error", text: manualErrors[0]! });
      }
    },
    [bridge, pruneStale, setPreferences, syncActive, toast],
  );

  const scheduleRefresh = useCallback(
    (scope: Partial<{ tools: boolean; resources: boolean; inventory: boolean; manual?: boolean }>, immediate = false) => {
      if (immediate) {
        if (refreshTimerRef.current) {
          clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = null;
        }
        const merged = {
          tools: Boolean(scope.tools || pendingDebounceRef.current.tools),
          resources: Boolean(scope.resources || pendingDebounceRef.current.resources),
          inventory: Boolean(scope.inventory || pendingDebounceRef.current.inventory),
          manual: Boolean(scope.manual),
        };
        pendingDebounceRef.current.tools = false;
        pendingDebounceRef.current.resources = false;
        pendingDebounceRef.current.inventory = false;
        void runRefresh(merged);
        return;
      }
      pendingDebounceRef.current.tools ||= Boolean(scope.tools);
      pendingDebounceRef.current.resources ||= Boolean(scope.resources);
      pendingDebounceRef.current.inventory ||= Boolean(scope.inventory);
      if (refreshTimerRef.current) return;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        const next = { ...pendingDebounceRef.current };
        pendingDebounceRef.current.tools = false;
        pendingDebounceRef.current.resources = false;
        pendingDebounceRef.current.inventory = false;
        if (next.tools || next.resources || next.inventory) void runRefresh(next);
      }, NON_MANUAL_REFRESH_DEBOUNCE_MS);
    },
    [runRefresh],
  );
  scheduleRefreshRef.current = scheduleRefresh;

  const refresh = useCallback((manual = false) => {
    scheduleRefresh({ tools: true, resources: true, inventory: true, manual }, true);
  }, [scheduleRefresh]);

  flushDirtyForPageRef.current = (pageId: string) => {
    const needResources = pageId === "catalog" && dirtyFlagsRef.current.resources;
    const needInventory = (pageId === "catalog" || pageId === "market") && dirtyFlagsRef.current.inventory;
    if (needResources || needInventory) {
      scheduleRefresh({ resources: needResources, inventory: needInventory }, true);
    }
  };

  useEffect(() => {
    refresh();
    return () => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      if (lastPageTimerRef.current) {
        clearTimeout(lastPageTimerRef.current);
        lastPageTimerRef.current = null;
      }
    };
  }, [refresh]);

  const handleOpenTool = useCallback(
    (pluginId: string) => {
      if (!bridge) return;
      void bridge.invoke("shell.openTool", { pluginId }).catch((error) => {
        toast.push({ id: "sky-open-tool-err", tone: "error", text: formatVortexError(error) });
      });
    },
    [bridge, toast],
  );

  const redirectMissingWrittenCliGroups = useCallback(
    (pageId: string, focus?: Omit<ShellFocusPayload, "pageId">): boolean => {
      if (pageId !== "written-chat" || focus?.tab !== "cli-groups") return false;
      const chatSlot = slotForPageId("written-chat");
      if (!chatSlot || isSlotInstalled(chatSlot, toolsRef.current)) return false;
      toast.push({
        id: "sky-cli-written-missing",
        tone: "warn",
        text: tr("sky.chrome.writtenRequiredForCli", "请先在「插件与市场」安装「如AI所书」以使用 CLI 组。"),
      });
      const marketTarget = resolveMarketTargetForPlugin(MAIN_APP_PLUGIN_ID, pluginInventoryRef.current);
      const marketPayload: ShellFocusPayload = { pageId: "market", ...marketTarget };
      pendingFocusRef.current = marketPayload;
      if (activePageRef.current === "market") {
        void dispatchFocusForPage("market", marketPayload);
      } else {
        void bookRef.current?.selectPage("market", true);
      }
      return true;
    },
    [dispatchFocusForPage, toast],
  );

  const handleGotoPage = useCallback((pageId: string, focus?: Omit<ShellFocusPayload, "pageId">) => {
    if (!initializedLandingRef.current) userNavigatedRef.current = true;
    const slot = slotForPageId(pageId);
    if (slot && redirectMissingWrittenCliGroups(slot.pageId, focus)) return;
    let shouldFocusExternalMcp = false;
    if (slot?.pageId === "settings") {
      const targetTab = resolveSettingsTabId(focus?.tab);
      if (targetTab) {
        setSettingsTab(targetTab);
        if (targetTab === "credentials" && focus?.itemId) {
          const section =
            focus.tab === "external-gateways" || focus.tab === "externalGateways"
              ? "external-gateways"
              : focus.tab === "mcp"
                ? "pending-mcp"
                : undefined;
          setCredentialsFocus({
            seq: ++credentialsFocusSeqRef.current,
            itemId: focus.itemId,
            ...(section ? { section } : {}),
          });
        } else if (isExternalMcpFocusTab(focus?.tab)) {
          shouldFocusExternalMcp = true;
          requestExternalMcpFocus();
        }
      }
    }
    if (slot && focus) {
      const payload: ShellFocusPayload = { pageId: slot.pageId, ...focus };
      pendingFocusRef.current = payload;
      if (activePageRef.current === slot.pageId) {
        void dispatchFocusForPage(slot.pageId, payload);
        return;
      }
    }
    const pendingTurn = bookRef.current?.selectPage(pageId, true);
    if (shouldFocusExternalMcp && pendingTurn && typeof pendingTurn.then === "function") {
      void pendingTurn.then(() => {
        if (mountedRef.current && activePageRef.current === "settings" && settingsTabRef.current === "general") {
          requestExternalMcpFocus();
        }
      });
    }
  }, [dispatchFocusForPage, redirectMissingWrittenCliGroups, requestExternalMcpFocus]);

  const handleOpenMarketInstalled = useCallback((itemId?: string) => {
    const target = resolveMarketTargetForPlugin(itemId, pluginInventoryRef.current);
    handleGotoPage("market", target);
  }, [handleGotoPage]);

  const handleMarketUpdateOne = useCallback(
    async (item: UpdateCenterMarketItem) => {
      if (!bridge || marketBatchBusy || marketBusyLocalId !== null) return;
      setMarketBusyLocalId(item.localId);
      setMarketBatchSummary(null);
      try {
        const res = await bridge.invoke<UpdateCenterMarketSingleResult>("shell.update.marketUpdateOne", {
          type: item.type,
          localId: item.localId,
          marketId: item.marketId,
          version: item.targetVersion,
          commit: item.targetCommit,
        });
        if (res?.requiresManual) {
          setUpdateCenterOpen(false);
          handleGotoPage("market", { tab: "installed", itemId: `adopted:${item.type}/${item.localId}` });
          return;
        }
        if (res?.ok) {
          toast.push({
            id: `market-update-one-${item.localId}`,
            tone: "ok",
            text: tr("sky.updateCenter.singleUpdatedToast", "「{name}」已更新至 v{version}。", {
              name: item.name || item.localId,
              version: (res.version ?? item.targetVersion).replace(/^v/i, ""),
            }),
          });
        } else if (res?.message) {
          toast.push({ tone: "error", text: res.message });
        }
      } catch (error) {
        toast.push({ tone: "error", text: formatVortexError(error) });
      } finally {
        setMarketBusyLocalId(null);
      }
    },
    [bridge, handleGotoPage, marketBatchBusy, marketBusyLocalId, toast],
  );

  const handleMarketReviewItem = useCallback(
    (item: UpdateCenterMarketItem) => {
      setUpdateCenterOpen(false);
      handleGotoPage("market", { tab: "installed", itemId: `adopted:${item.type}/${item.localId}` });
    },
    [handleGotoPage],
  );

  const handleInstallBundledSlot = useCallback(async (slot: ShellBookmarkSlot) => {
    const pluginId = slot.pluginId;
    if (!bridge || !pluginId || installingBundledPluginId) return;
    setInstallingBundledPluginId(pluginId);
    try {
      await bridge.invoke("throne.plugins.installBundled", { id: pluginId });
      toast.push({
        id: `sky-install-bundled-${pluginId}`,
        tone: "ok",
        text: tr("sky.chrome.installBundledOk", "已重新安装随壳内置插件「{title}」，正在载入…", {
          title: slotTitle(slot),
        }),
      });
      await runRefresh({ tools: true, inventory: true, resources: false });
      await retryView(slot.pageId, toolsRef.current);
    } catch (error) {
      toast.push({ id: `sky-install-bundled-err-${pluginId}`, tone: "error", text: formatVortexError(error) });
    } finally {
      setInstallingBundledPluginId(null);
    }
  }, [bridge, installingBundledPluginId, retryView, runRefresh, toast]);

  const handleRecoverMarket = useCallback(async (plan: MarketRecoveryPlan) => {
    if (!bridge || recoveringMarket) return;
    const rpc = buildMarketRecoveryRpc(plan);
    setRecoveringMarket(true);
    try {
      await bridge.invoke(rpc.method, rpc.params);
      toast.push({
        id: "sky-recover-market-ok",
        tone: "ok",
        text:
          plan.kind === "rollback" && plan.targetVersion
            ? tr("sky.chrome.rollbackMarketOk", "已将「插件与市场」回滚至 v{version}，正在重新载入…", {
                version: plan.targetVersion,
              })
            : tr("sky.chrome.restoreMarketOk", "已恢复随壳内置「插件与市场」中心，正在重新载入…"),
      });
      await runRefresh({ tools: true, inventory: true, resources: false });
      await retryView("market", toolsRef.current);
    } catch (error) {
      toast.push({ id: "sky-recover-market-err", tone: "error", text: formatVortexError(error) });
    } finally {
      setRecoveringMarket(false);
    }
  }, [bridge, recoveringMarket, retryView, runRefresh, toast]);

  const handleOpenSettingsHarness = useCallback(() => {
    if (!initializedLandingRef.current) userNavigatedRef.current = true;
    setSettingsTab("harness");
    setHarnessFallbackFocus({ seq: ++harnessFallbackSeqRef.current, scan: true });
    void bookRef.current?.selectPage("settings", true);
  }, []);

  const handleConsumePrefill = useCallback((seq: number) => {
    setFeedbackPrefill((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleReturnPreviousPage = useCallback(() => {
    const candidate = lastOriginPageRef.current;
    const target =
      candidate === "catalog" || (candidate !== "feedback" && Boolean(slotForPageId(candidate)))
        ? candidate
        : "catalog";
    handleGotoPage(target);
  }, [handleGotoPage]);

  const handleCaptureFeedbackOrb = useCallback(async () => {
    if (!bridge || feedbackOrbBusyRef.current || activePageRef.current === "feedback") return;
    const warnUnavailable = () => {
      toast.push({
        id: "quick-feedback-unavailable",
        tone: "warn",
        text: tr(
          "sky.feedback.quickOverlayUnavailable",
          "快速反馈弹窗暂不可用，请点击右侧「反馈」书签提交。",
        ),
      });
    };
    if (quickFeedbackOpenRef.current) {
      feedbackOrbBusyRef.current = true;
      try {
        const nextState = await bridge.invoke<{
          quickFeedbackOpen?: boolean;
          quickFeedbackAvailable?: boolean;
        }>("shell.overlay.setQuickFeedback", { open: false });
        if (typeof nextState?.quickFeedbackAvailable === "boolean") {
          setQuickFeedbackAvailable(nextState.quickFeedbackAvailable);
        }
        setQuickFeedbackOpen(Boolean(nextState?.quickFeedbackOpen));
      } catch {
        setQuickFeedbackOpen(false);
      } finally {
        feedbackOrbBusyRef.current = false;
      }
      return;
    }
    if (!nativeOverlaysAvailable || !quickFeedbackAvailable) {
      warnUnavailable();
      return;
    }
    feedbackOrbBusyRef.current = true;
    setFeedbackOrbCapturing(true);
    try {
      const origin = normalizeOriginPageId(activePageRef.current);
      const nextState = await bridge.invoke<{
        quickFeedbackOpen?: boolean;
        quickFeedbackAvailable?: boolean;
      }>("shell.overlay.setQuickFeedback", { open: true, originPageId: origin });
      if (typeof nextState?.quickFeedbackAvailable === "boolean") {
        setQuickFeedbackAvailable(nextState.quickFeedbackAvailable);
      }
      if (typeof nextState?.quickFeedbackOpen === "boolean") {
        setQuickFeedbackOpen(nextState.quickFeedbackOpen);
      }
      if (nextState?.quickFeedbackAvailable === false) {
        warnUnavailable();
      }
    } catch {
      setQuickFeedbackAvailable(false);
      setQuickFeedbackOpen(false);
      warnUnavailable();
    } finally {
      feedbackOrbBusyRef.current = false;
      setFeedbackOrbCapturing(false);
    }
  }, [bridge, nativeOverlaysAvailable, quickFeedbackAvailable, toast]);

  const handleRecapturePreviousPage = useCallback(async () => {
    if (!bridge) return;
    const candidate = lastOriginPageRef.current;
    const target: FeedbackOriginPageId =
      candidate && candidate !== "feedback" && candidate !== "unknown" ? candidate : "catalog";
    recapturePendingRef.current = true;
    if (bookRef.current && activePageRef.current !== target) {
      await bookRef.current.selectPage(target, false);
      await syncActive(target, toolsRef.current);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    try {
      await bridge.invoke("shell.feedback.captureAndOpen", { originPageId: target });
    } catch {
      recapturePendingRef.current = false;
    }
  }, [bridge, syncActive]);

  useUiEvent<FeedbackPrefillPayload>(FEEDBACK_PREFILL_EVENT, (payload) => {
    if (!payload?.capture) return;
    const seq = ++prefillSeqRef.current;
    const mode: "append" | "cross-page" = recapturePendingRef.current ? "append" : "cross-page";
    recapturePendingRef.current = false;
    setFeedbackPrefill({ seq, payload, mode });
  });

  const blockingDotsProbe = useMemo(() => {
    const credSummary = summarizeCredentialsCatalog(resources);
    const boundHarnessIds = new Set<string>();
    const boundAccountIds = new Set<string>();
    let hasPoolIdentity = false;
    for (const item of resources) {
      if (item.kind !== "identity") continue;
      const hId = typeof item.harness === "string" ? item.harness.trim() : "";
      if (hId) boundHarnessIds.add(hId);
      const acc = typeof item.accountId === "string" ? item.accountId.trim() : "";
      if (acc) boundAccountIds.add(acc);
      if (item.accountPool === true) hasPoolIdentity = true;
    }
    const keyedExtIds = credSummary.externalGateways
      .filter((gw) => Boolean(gw.apiKeySecretRef))
      .map((gw) => gw.id)
      .sort();
    const previewBindings = credSummary.referencedBindings
      .filter((b) => !b.harnessMissing)
      .sort((a, b) => `${a.mcpId}/${a.harnessId}`.localeCompare(`${b.mcpId}/${b.harnessId}`));
    const signature = JSON.stringify({
      h: [...boundHarnessIds].sort(),
      a: [...boundAccountIds].sort(),
      p: hasPoolIdentity,
      g: keyedExtIds,
      m: previewBindings.map((b) => `${b.mcpId}/${b.harnessId}`),
    });
    return { boundHarnessIds, boundAccountIds, hasPoolIdentity, keyedExtIds, previewBindings, signature };
  }, [resources]);

  const blockingDotsProbeRef = useRef(blockingDotsProbe);
  blockingDotsProbeRef.current = blockingDotsProbe;
  const blockingDotsSeqRef = useRef(0);
  const previewLimiterRef = useRef<ConcurrencyLimiter | null>(null);
  if (!previewLimiterRef.current) {
    previewLimiterRef.current = createConcurrencyLimiter(MCP_PREVIEW_CONCURRENCY);
  }

  const syncBlockingDots = useCallback(async () => {
    if (!bridge) return;
    const seq = ++blockingDotsSeqRef.current;
    const { boundHarnessIds, boundAccountIds, hasPoolIdentity, keyedExtIds, previewBindings } =
      blockingDotsProbeRef.current;
    try {
      const [harnessesRes, accountsRes, extRes, previewResults] = await Promise.all([
        (boundHarnessIds.size > 0
          ? invokeSharedHarnessesList(bridge)
          : Promise.resolve({ harnesses: [] as HarnessEntry[] })
        ).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        ),
        (boundAccountIds.size > 0 || hasPoolIdentity
          ? bridge.invoke<{ accounts?: HarnessAccountSummary[] }>("harnessAccounts.list", {})
          : Promise.resolve({ accounts: [] as HarnessAccountSummary[] })
        ).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        ),
        (keyedExtIds.length > 0
          ? coreCall<ExternalGatewaySecretStatusItem[]>(bridge, "gateway.external.secrets.status", {
              gatewayIds: keyedExtIds,
            })
          : Promise.resolve([] as ExternalGatewaySecretStatusItem[])
        ).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        ),
        mapWithConcurrencySettled(
          previewBindings,
          MCP_PREVIEW_CONCURRENCY,
          (b) =>
            coreCall<McpPreviewResponse>(bridge, "mcp.preview", {
              mcpId: b.mcpId,
              harnessId: b.harnessId,
            }),
          () => seq === blockingDotsSeqRef.current,
          previewLimiterRef.current ?? undefined,
        ),
      ]);
      if (seq !== blockingDotsSeqRef.current) return;

      let pathBlockedFound = false;
      const pathProbesFailed = harnessesRes.status === "rejected" || accountsRes.status === "rejected";
      if (harnessesRes.status === "fulfilled") {
        for (const entry of harnessesRes.value?.harnesses ?? []) {
          if (!boundHarnessIds.has(entry.id)) continue;
          if (
            !entry.available ||
            !entry.granted ||
            entry.approvalState === "pending" ||
            entry.approvalState === "changed"
          ) {
            pathBlockedFound = true;
            break;
          }
        }
      }
      if (!pathBlockedFound && accountsRes.status === "fulfilled") {
        for (const acc of accountsRes.value?.accounts ?? []) {
          const bound = boundAccountIds.has(acc.id) || (acc.usedBy?.length ?? 0) > 0;
          if (bound && acc.lastAuthState === "logged-out") {
            pathBlockedFound = true;
            break;
          }
        }
      }

      let settingsBlockedFound = false;
      const settingsProbesFailed =
        extRes.status === "rejected" || previewResults.some((res) => res.status === "rejected");
      if (extRes.status === "fulfilled") {
        for (const row of Array.isArray(extRes.value) ? extRes.value : []) {
          if (row.destinationChanged) {
            settingsBlockedFound = true;
            break;
          }
        }
      }
      if (!settingsBlockedFound) {
        for (const res of previewResults) {
          if (res.status === "fulfilled" && res.value && res.value.granted === false) {
            settingsBlockedFound = true;
            break;
          }
        }
      }

      setBlockingDots((prev) => {
        const nextPath = pathBlockedFound ? true : pathProbesFailed ? prev.path : false;
        const nextSettings = settingsBlockedFound ? true : settingsProbesFailed ? prev.settings : false;
        return prev.path === nextPath && prev.settings === nextSettings
          ? prev
          : { path: nextPath, settings: nextSettings };
      });
    } catch {
      // Preserve known dot states on unexpected error.
    }
  }, [bridge]);

  useEffect(() => {
    void syncBlockingDots();
  }, [blockingDotsProbe.signature, syncBlockingDots]);

  useUiEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, () => {
    invalidateSharedHarnessesList(bridge);
    void syncBlockingDots();
  });

  useUiEvent("harnesses.changed", () => {
    invalidateSharedHarnessesList(bridge);
    void syncBlockingDots();
  });

  useUiEvent<unknown>("shell.navigate", (raw) => {
    const focus = normalizeFocusPayload(raw);
    if (!focus) return;
    if (!initializedLandingRef.current) userNavigatedRef.current = true;
    if (redirectMissingWrittenCliGroups(focus.pageId, focus)) return;
    const requestHarnessFallback = (payload: ShellFocusPayload) => {
      setSettingsTab("harness");
      if (payload.action === "scan" || payload.itemId || payload.returnPageId) {
        setHarnessFallbackFocus({
          seq: ++harnessFallbackSeqRef.current,
          harnessId: payload.itemId,
          scan: payload.action === "scan",
          returnPageId: payload.returnPageId,
        });
      }
    };
    let shouldFocusExternalMcp = false;
    if (focus.pageId === "settings") {
      const targetTab = resolveSettingsTabId(focus.tab);
      if (targetTab === "harness") {
        const pathSlot = slotForPageId("plugin-hikoo-path-of-ai");
        if (pathSlot && isSlotInstalled(pathSlot, toolsRef.current)) {
          const routed: ShellFocusPayload = { ...focus, pageId: "plugin-hikoo-path-of-ai" };
          pendingFocusRef.current = routed;
          if (activePageRef.current === "plugin-hikoo-path-of-ai") {
            void dispatchFocusForPage("plugin-hikoo-path-of-ai", routed);
            return;
          }
          void bookRef.current?.selectPage("plugin-hikoo-path-of-ai", true);
          return;
        }
        requestHarnessFallback(focus);
      } else if (targetTab) {
        setSettingsTab(targetTab);
        if (targetTab === "credentials" && focus.itemId) {
          const section =
            focus.tab === "external-gateways" || focus.tab === "externalGateways"
              ? "external-gateways"
              : focus.tab === "mcp"
                ? "pending-mcp"
                : undefined;
          setCredentialsFocus({
            seq: ++credentialsFocusSeqRef.current,
            itemId: focus.itemId,
            ...(section ? { section } : {}),
          });
        } else if (isExternalMcpFocusTab(focus.tab)) {
          shouldFocusExternalMcp = true;
          requestExternalMcpFocus();
        }
      }
    }
    if (focus.pageId === "plugin-hikoo-path-of-ai") {
      const pathSlot = slotForPageId("plugin-hikoo-path-of-ai");
      if (pathSlot && !isSlotInstalled(pathSlot, toolsRef.current)) {
        requestHarnessFallback(focus);
        void bookRef.current?.selectPage("settings", true);
        return;
      }
    }
    if (activePageRef.current === focus.pageId) {
      pendingFocusRef.current = focus;
      void dispatchFocusForPage(focus.pageId, focus);
      return;
    }
    pendingFocusRef.current = focus;
    const pendingTurn = bookRef.current?.selectPage(focus.pageId, true);
    if (shouldFocusExternalMcp && pendingTurn && typeof pendingTurn.then === "function") {
      void pendingTurn.then(() => {
        if (mountedRef.current && activePageRef.current === "settings" && settingsTabRef.current === "general") {
          requestExternalMcpFocus();
        }
      });
    }
  });
  useUiEvent<{ kind?: string }>("opendata.changed", (payload) => {
    const kind = typeof payload?.kind === "string" ? payload.kind : "";
    const affectsTopBarForecast =
      prefsRef.current.quotaForecastCapsuleVisible !== false &&
      (!kind || kind === "gateway" || kind === "harness");
    if (activePageRef.current === "catalog" || affectsTopBarForecast) {
      scheduleRefresh({ resources: true });
    } else {
      dirtyFlagsRef.current.resources = true;
    }
  });
  useUiEvent("throne.plugin.updated", (payload) => {
    const info = payload as { pluginId?: unknown; hotUpdate?: unknown; rolledBack?: unknown } | undefined;
    const isHotOrRollback = Boolean(info && (info.hotUpdate === true || info.rolledBack === true));
    if (isHotOrRollback && typeof info?.pluginId === "string" && info.pluginId) {
      autoReloadPluginIdsRef.current.add(info.pluginId);
    }
    const onInventoryPage = activePageRef.current === "catalog" || activePageRef.current === "market";
    if (!onInventoryPage) dirtyFlagsRef.current.inventory = true;
    scheduleRefresh({ tools: true, inventory: onInventoryPage }, isHotOrRollback);
  });
  useUiEvent("throne.registry.changed", () => {
    const onInventoryPage = activePageRef.current === "catalog" || activePageRef.current === "market";
    if (!onInventoryPage) dirtyFlagsRef.current.inventory = true;
    scheduleRefresh({ tools: true, inventory: onInventoryPage });
  });
  useUiEvent<{ action?: string; pluginId?: string }>("shell.plugins.changed", () => {
    scheduleRefresh({ tools: true, inventory: true }, true);
  });
  useUiEvent("throne.community.revoked", () => {
    scheduleRefresh({ tools: true, inventory: true }, true);
  });
  useUiEvent("throne.disconnected", () => setServiceOffline(true));

  useUiEvent("shell.update.changed", (payload) => {
    if (!localUpdatesEnabled || !payload || typeof payload !== "object") return;
    updateEventSeqRef.current += 1;
    syncUpdateNotification(payload as ShellUpdateEventPayload);
  });
  useUiEvent<{ active?: unknown; pageId?: unknown }>(SHELL_MOBILE_DETAIL_CHANGED_EVENT, (payload) => {
    if (!payload || typeof payload !== "object" || typeof payload.active !== "boolean") return;
    const active = payload.active;
    const pageId = typeof payload.pageId === "string" && payload.pageId.trim() ? payload.pageId.trim() : undefined;
    setMobileDetailState((prev) =>
      prev.active === active && prev.pageId === pageId
        ? prev
        : { active, ...(pageId ? { pageId } : {}) },
    );
  });

  // Mobile compact bookmark navigation drawer lifecycle, inert guard & quick theme/locale controls
  useEffect(() => {
    setMobileDrawerOpen(false);
    if (!activePageId.startsWith("written-") || activePageId === "written-usage") {
      setMobileDetailState((prev) => (prev.active ? { active: false } : prev));
    }
  }, [activePageId]);

  useEffect(() => {
    if (isMobileCompact && mobileDetailState.active) {
      setMobileDrawerOpen(false);
    }
  }, [isMobileCompact, mobileDetailState.active]);

  // Register hierarchical host back handlers (overlay phase -> non-root bookmark navigation phase)
  useEffect(() => {
    if (!bridge?.registerBackHandler) return;
    const unregOverlay = bridge.registerBackHandler(
      () => {
        if (dialogStack.dismissTop() || dialogStack.size() > 0) return true;
        if (mobileDrawerOpenRef.current) {
          setMobileDrawerOpen(false);
          return true;
        }
        return false;
      },
      { phase: "overlay" },
    );
    const unregNav = bridge.registerBackHandler(
      () => {
        const chatSlot = slotForPageId("written-chat");
        const hasWritten = Boolean(chatSlot && isSlotInstalled(chatSlot, toolsRef.current));
        const rootPageId = hasWritten ? "written-chat" : "catalog";
        if (activePageRef.current !== rootPageId) {
          void bookRef.current?.selectPage(rootPageId, true);
          return true;
        }
        return false;
      },
      { phase: "navigation" },
    );
    return () => {
      unregOverlay();
      unregNav();
    };
  }, [bridge]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const workspace = document.getElementById("workspace");
    const scrim = document.getElementById("sky-mobile-drawer-scrim");
    const btn = document.getElementById("btn-mobile-drawer");
    const rail = document.getElementById("capability-rail") as (HTMLElement & { inert?: boolean }) | null;
    if (workspace) workspace.dataset.mobileDrawer = mobileDrawerOpen ? "open" : "closed";
    if (scrim) scrim.dataset.open = mobileDrawerOpen ? "true" : "false";
    if (rail) {
      const hiddenOffscreen = isMobileCompact && !mobileDrawerOpen;
      rail.inert = hiddenOffscreen;
      if (hiddenOffscreen) rail.setAttribute("aria-hidden", "true");
      else rail.removeAttribute("aria-hidden");
    }

    const drawerThemeIcon = document.getElementById("sky-drawer-theme-icon")?.querySelector("use");
    const drawerThemeLabel = document.getElementById("sky-drawer-theme-label");
    const drawerLocaleLabel = document.getElementById("sky-drawer-locale-label");
    const drawerCloseBtn = document.getElementById("btn-drawer-close");
    if (drawerThemeIcon) {
      drawerThemeIcon.setAttribute("href", resolvedTheme === "night" ? "#i-sun" : "#i-moon");
    }
    if (drawerThemeLabel) {
      drawerThemeLabel.textContent =
        resolvedTheme === "night"
          ? tr("sky.chrome.themeDay", "日间")
          : tr("sky.chrome.themeNight", "夜间");
    }
    if (drawerLocaleLabel) {
      drawerLocaleLabel.textContent = locale.toLowerCase().startsWith("en") ? "中文" : "EN";
    }
    if (drawerCloseBtn) {
      drawerCloseBtn.setAttribute("aria-label", tr("sky.chrome.drawerCloseAria", "收起书签目录"));
    }
    if (btn) {
      btn.setAttribute("aria-expanded", String(mobileDrawerOpen));
      btn.setAttribute(
        "aria-label",
        mobileDrawerOpen
          ? tr("sky.chrome.drawerCloseAria", "收起书签目录")
          : tr("sky.chrome.drawerOpenAria", "展开书签目录"),
      );
    }
    if (shellCapabilities.container === "electron") {
      if (mobileDrawerOpen) {
        void hideAll();
      } else {
        void syncActive(activePageRef.current, toolsRef.current);
      }
    }
  }, [mobileDrawerOpen, isMobileCompact, locale, resolvedTheme, shellCapabilities.container, hideAll, syncActive]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const btn = document.getElementById("btn-mobile-drawer");
    const scrim = document.getElementById("sky-mobile-drawer-scrim");
    const rail = document.getElementById("capability-rail");
    const closeBtn = document.getElementById("btn-drawer-close");
    const themeBtn = document.getElementById("btn-drawer-theme");
    const localeBtn = document.getElementById("btn-drawer-locale");
    const onToggle = () => setMobileDrawerOpen((prev) => !prev);
    const onClose = () => setMobileDrawerOpen(false);
    const onThemeToggle = () => {
      const nextTheme = theme.mode() === "night" ? "day" : "night";
      void setPreferences({ theme: nextTheme });
    };
    const onLocaleToggle = () => {
      const nextLocale = locale.toLowerCase().startsWith("en") ? "zh-CN" : "en";
      void setPreferences({ locale: nextLocale });
    };
    const onRailClick = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-page]")) setMobileDrawerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileDrawerOpen(false);
    };
    btn?.addEventListener("click", onToggle);
    scrim?.addEventListener("click", onClose);
    closeBtn?.addEventListener("click", onClose);
    themeBtn?.addEventListener("click", onThemeToggle);
    localeBtn?.addEventListener("click", onLocaleToggle);
    rail?.addEventListener("click", onRailClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      btn?.removeEventListener("click", onToggle);
      scrim?.removeEventListener("click", onClose);
      closeBtn?.removeEventListener("click", onClose);
      themeBtn?.removeEventListener("click", onThemeToggle);
      localeBtn?.removeEventListener("click", onLocaleToggle);
      rail?.removeEventListener("click", onRailClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [locale, setPreferences]);

  useEffect(() => {
    const wasOpen = prevUpdateCenterOpenRef.current;
    prevUpdateCenterOpenRef.current = updateCenterOpen;
    if (wasOpen && !updateCenterOpen && typeof document !== "undefined" && dialogStack.size() === 0) {
      const pill = document.getElementById("btn-sky-update") as HTMLButtonElement | null;
      if (pill && !pill.hidden) pill.focus();
    }
  }, [updateCenterOpen]);

  useUiEvent("shell.update.marketChanged", (payload) => {
    if (!localUpdatesEnabled) return;
    const normalized = normalizeUpdateCenterMarketSnapshot(payload);
    if (normalized) setMarketUpdates(normalized);
  });
  useUiEvent("shell.pluginHotUpdate.changed", (payload) => {
    if (!localUpdatesEnabled) return;
    const normalized = normalizePluginHotUpdateState(payload);
    if (normalized) setPluginHotUpdateState(normalized);
  });

  useEffect(() => {
    if (!bridge || !localUpdatesEnabled) {
      setUpdateCenterOpen(false);
      setUpdateState(null);
      setPluginHotUpdateState(null);
      setMarketUpdates(null);
      setMarketBatchSummary(null);
      lastUpdateNotifKeyRef.current = null;
      lastUpdateVersionRef.current = null;
      lastUpdateArtifactKeyRef.current = null;
      return;
    }
    let alive = true;
    const seqBefore = updateEventSeqRef.current;
    void bridge
      .invoke<ShellUpdateEventPayload>("shell.update.status", {})
      .then((res) => {
        if (alive && res && updateEventSeqRef.current === seqBefore) syncUpdateNotification(res);
      })
      .catch(() => {});
    void bridge
      .invoke<PluginHotUpdateState>("shell.pluginHotUpdate.status", {})
      .then((res) => {
        const normalized = normalizePluginHotUpdateState(res);
        if (alive && normalized) setPluginHotUpdateState(normalized);
      })
      .catch(() => {});
    void bridge
      .invoke<UpdateCenterMarketSnapshot>("shell.update.marketStatus", {})
      .then((res) => {
        const normalized = normalizeUpdateCenterMarketSnapshot(res);
        if (alive && normalized) setMarketUpdates(normalized);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge, localUpdatesEnabled, syncUpdateNotification]);
  useUiEvent("throne.reconnected", () => {
    setServiceOffline(false);
    dirtyFlagsRef.current.resources = true;
    dirtyFlagsRef.current.inventory = true;
    void syncHostTerminalCount();
    void syncWorkbenchTerminals();
    void syncNotificationUnread();
    const onCatalog = activePageRef.current === "catalog";
    const onMarket = activePageRef.current === "market";
    scheduleRefresh({
      tools: true,
      resources: onCatalog,
      inventory: onCatalog || onMarket,
    });
  });

  const pluginErrorCount = useMemo(
    () => (pluginInventory?.plugins ?? []).filter(hasPluginIssue).length,
    [pluginInventory],
  );

  const pathInstalled = useMemo(() => {
    const pathSlot = slotForPageId("plugin-hikoo-path-of-ai");
    return Boolean(pathSlot && isSlotInstalled(pathSlot, tools));
  }, [tools]);

  const gateInstalled = useMemo(() => {
    const gateSlot = slotForPageId("plugin-hikoo-gate-of-ai");
    return Boolean(gateSlot && isSlotInstalled(gateSlot, tools));
  }, [tools]);

  useEffect(() => {
    const activeDots = new Map<string, string>();
    const blockingAria = tr("sky.chrome.blockingDotAria", "有阻塞项待处理");
    if (blockingDots.path) {
      activeDots.set(pathInstalled ? "plugin-hikoo-path-of-ai" : "settings", blockingAria);
    }
    if (blockingDots.settings) {
      activeDots.set("settings", blockingAria);
    }
    if (pluginErrorCount > 0) {
      activeDots.set("market", blockingAria);
    }
    if (cliAttentionCount > 0) {
      activeDots.set("written-chat", tr("sky.chrome.cliAttentionDotAria", "有 CLI 窗格等待输入或异常退出"));
    }
    for (const slot of SHELL_SLOTS) {
      const btn = document.getElementById(`tab-${slot.pageId}`);
      if (!btn) continue;
      if (slot.pageId === "written-chat") {
        const baseTitle = slotFullTitle(slot);
        const existingBadge = btn.querySelector<HTMLElement>(".sky-bookmark-count");
        if (cliRunningCount > 0) {
          btn.title = baseTitle + tr("sky.chrome.cliRunningTitleSuffix", "（{count} 个 CLI 运行中）", {
            count: cliRunningCount,
          });
          btn.dataset.cliRunning = String(cliRunningCount);
          const badge = existingBadge ?? document.createElement("span");
          badge.className = "sky-bookmark-count";
          badge.setAttribute("aria-hidden", "true");
          badge.textContent = cliRunningCount > 99 ? "99+" : String(cliRunningCount);
          if (!existingBadge) btn.append(badge);
        } else {
          btn.title = baseTitle;
          delete btn.dataset.cliRunning;
          existingBadge?.remove();
        }
      }
      const existing = btn.querySelector<HTMLElement>(".sky-bookmark-dot");
      const dotAria = activeDots.get(slot.pageId);
      if (dotAria) {
        const dot = existing ?? document.createElement("span");
        dot.className = "sky-bookmark-dot";
        dot.setAttribute("aria-label", dotAria);
        dot.setAttribute("title", dotAria);
        if (!existing) btn.append(dot);
      } else if (existing) {
        existing.remove();
      }
    }
  }, [
    blockingDots.path,
    blockingDots.settings,
    cliAttentionCount,
    cliRunningCount,
    pathInstalled,
    pluginErrorCount,
    bookSignature,
    locale,
  ]);

  const activeSlot = slotForPageId(activePageId);
  const activeTool = activeSlot ? toolForSlot(tools, activeSlot) : undefined;
  const activeCanStandalone = Boolean(
    shellCapabilities.nativeWindowControls &&
      activeSlot?.canStandalone &&
      activeSlot.standaloneTarget &&
      isSlotInstalled(activeSlot, tools) &&
      (!activeTool?.modes || activeTool.modes.includes("standalone")),
  );

  const narrowMoreItems = useMemo<readonly ActionMenuItem[]>(() => {
    const termCount = terminalSummary.runningCount;
    const termLabel =
      termCount > 0
        ? `${tr("sky.chrome.terminalLabel", "终端")} (${termCount})`
        : tr("sky.chrome.terminalLabel", "终端");
    return [
      {
        id: "terminal",
        label: termLabel,
        checked: Boolean(terminalSummary.open),
        onSelect: () => handleToggleTerminal(),
      },
      {
        id: "borderless",
        label: tr("sky.chrome.frameBorderless", "无边框"),
        checked: windowFrame === "borderless",
        onSelect: () => {
          const next = windowFrameRef.current === "borderless" ? "book" : "borderless";
          void setPreferences({ windowFrame: next });
        },
      },
      {
        id: "night-theme",
        label: tr("sky.chrome.nightThemeLabel", "夜间主题"),
        checked: resolvedTheme === "night",
        onSelect: () => {
          const next = theme.mode() === "night" ? "day" : "night";
          void setPreferences({ theme: next });
        },
      },
      {
        id: "popout",
        label: tr("sky.chrome.popoutLabel", "独立窗口"),
        hidden: !activeCanStandalone,
        separatorBefore: true,
        onSelect: () => {
          if (activeSlot?.standaloneTarget) handleOpenTool(activeSlot.standaloneTarget);
        },
      },
    ];
  }, [
    activeCanStandalone,
    activeSlot?.standaloneTarget,
    handleOpenTool,
    handleToggleTerminal,
    locale,
    resolvedTheme,
    setPreferences,
    terminalSummary.open,
    terminalSummary.runningCount,
    windowFrame,
  ]);

  const quotaForecast = useShellQuotaForecast({
    enabled:
      Boolean(slots?.quotaForecastSlot) &&
      preferences.quotaForecastCapsuleVisible !== false &&
      activeRuntimeConnected,
    runtimeKey: activeRuntimeNodeId,
    resources,
    resourcesLoaded,
    preferences,
  });

  // QF-B09: Native Electron WebContentsView sits above mainWindow DOM; when a shell overlay
  // (quota forecast card/popover or the Unified Update Center) opens over an embedded plugin page,
  // capture a crisp live backdrop image into the embedded host container and temporarily hide the
  // child WebContentsView so the entire overlay is unoccluded and clickable, then restore the live
  // view immediately on close.
  const [quotaOverlayOpen, setQuotaOverlayOpen] = useState(false);
  const overlaySuspendsView = quotaOverlayOpen || updateCenterOpen;
  overlaySuspendsViewRef.current = overlaySuspendsView;
  const quotaOverlaySeqRef = useRef(0);
  const quotaSuspendedViewRef = useRef(false);
  const quotaBackdropElRef = useRef<HTMLImageElement | null>(null);

  const clearQuotaOverlayBackdrop = useCallback(() => {
    const el = quotaBackdropElRef.current;
    if (el) {
      el.remove();
      quotaBackdropElRef.current = null;
    }
  }, []);

  useEffect(() => {
    const seq = ++quotaOverlaySeqRef.current;
    if (!views) return;

    if (overlaySuspendsView) {
      const pageId = activePageRef.current;
      if (BUILTIN_PAGE_IDS.has(pageId)) return;
      const viewId = viewIdForPageId(pageId);
      void (async () => {
        const captured = await views.capture(viewId).catch(() => null);
        if (seq !== quotaOverlaySeqRef.current) return;
        clearQuotaOverlayBackdrop();
        if (captured?.dataUrl && typeof document !== "undefined") {
          const host = document.querySelector<HTMLElement>(`[data-embedded-host="${CSS.escape(pageId)}"]`);
          if (host) {
            const img = document.createElement("img");
            img.className = "sky-quota-overlay-backdrop";
            img.setAttribute("data-quota-overlay-backdrop", pageId);
            img.alt = "";
            img.src = captured.dataUrl;
            host.appendChild(img);
            quotaBackdropElRef.current = img;
          }
        }
        quotaSuspendedViewRef.current = true;
        await hideAll();
        if (seq !== quotaOverlaySeqRef.current && quotaSuspendedViewRef.current) {
          quotaSuspendedViewRef.current = false;
          void rawSyncActive(activePageRef.current, toolsRef.current).finally(clearQuotaOverlayBackdrop);
        }
      })();
      return;
    }

    if (quotaSuspendedViewRef.current) {
      quotaSuspendedViewRef.current = false;
      void rawSyncActive(activePageRef.current, toolsRef.current).finally(clearQuotaOverlayBackdrop);
    } else {
      clearQuotaOverlayBackdrop();
    }
  }, [overlaySuspendsView, views, hideAll, rawSyncActive, clearQuotaOverlayBackdrop]);

  // Preserve the live backdrop image if locale/theme rebuilds the book host DOM while an overlay is open.
  useLayoutEffect(() => {
    if (!overlaySuspendsView || typeof document === "undefined") return;
    const img = quotaBackdropElRef.current;
    if (!img || img.isConnected) return;
    const pageId = activePageRef.current;
    if (BUILTIN_PAGE_IDS.has(pageId)) return;
    const host = document.querySelector<HTMLElement>(`[data-embedded-host="${CSS.escape(pageId)}"]`);
    if (host) host.appendChild(img);
  }, [slots, overlaySuspendsView]);

  useEffect(() => () => {
    quotaOverlaySeqRef.current += 1;
    clearQuotaOverlayBackdrop();
  }, [clearQuotaOverlayBackdrop]);

  const handleRuntimeSwitched = useCallback(() => {
    setMobileDrawerOpen(false);
    setQuotaOverlayOpen(false);
    setUpdateCenterOpen(false);
    setServiceOffline(false);
    channelSeqRef.current.tools += 1;
    channelSeqRef.current.resources += 1;
    channelSeqRef.current.inventory += 1;
    lastSignaturesRef.current = { tools: "", resources: "", inventory: "" };
    setResources([]);
    setResourcesLoaded(false);
    invalidateSnapshots();
    invalidateSharedHarnessesList(bridge);
    void hideAll();
    dirtyFlagsRef.current.resources = true;
    dirtyFlagsRef.current.inventory = true;
    void syncHostTerminalCount();
    void syncWorkbenchTerminals();
    void syncNotificationUnread();
    scheduleRefresh({ tools: true, resources: true, inventory: true, manual: true }, true);
  }, [bridge, hideAll, invalidateSnapshots, scheduleRefresh, syncHostTerminalCount, syncNotificationUnread, syncWorkbenchTerminals]);

  const handleNavigateSubscription = useCallback(
    (subject: SubscriptionExpirySubject) => {
      const target = resolveSubscriptionNavigateTarget(subject);
      if (target.pageId === "plugin-hikoo-path-of-ai") {
        const pathSlot = slotForPageId("plugin-hikoo-path-of-ai");
        if (pathSlot && !isSlotInstalled(pathSlot, toolsRef.current)) {
          setSettingsTab("harness");
          if (target.itemId) {
            setHarnessFallbackFocus({
              seq: ++harnessFallbackSeqRef.current,
              harnessId: target.itemId,
            });
          }
          void bookRef.current?.selectPage("settings", true);
          return;
        }
      }
      const { pageId, ...focus } = target;
      handleGotoPage(pageId, focus);
    },
    [handleGotoPage],
  );

  const handleOpenUsagePage = useCallback(() => {
    handleGotoPage("written-usage", { section: "usage" });
  }, [handleGotoPage]);

  return (
    <>
      {slots?.quotaForecastSlot &&
        quotaForecast.capsuleVisible &&
        (quotaForecast.items.length > 0 || quotaForecast.urgentSubscriptionCount > 0) &&
        createPortal(
          <QuotaForecastCapsule
            items={quotaForecast.items}
            subscriptions={quotaForecast.subscriptionSubjects}
            lookback={quotaForecast.lookback}
            windowPolicy={quotaForecast.windowPolicy}
            capsuleVisible={quotaForecast.capsuleVisible}
            pinnedItemId={quotaForecast.pinnedItemId}
            disabledItemIds={quotaForecast.disabledItemIds}
            onUpdatePreferences={setPreferences}
            onNavigateSubscription={handleNavigateSubscription}
            onOpenUsage={handleOpenUsagePage}
            onOverlayOpenChange={setQuotaOverlayOpen}
          />,
          slots.quotaForecastSlot,
        )}

      {slots?.runtimeSlot &&
        createPortal(
          <RuntimeSwitcherControl
            renderBannerPortal={(node) => {
              const target = slots.updateBannerSlot ?? slots.workArea;
              return target ? createPortal(node, target) : null;
            }}
            onOpenRemoteSettings={() => {
              setSettingsTab("remote");
              void bookRef.current?.selectPage("settings", true);
            }}
            onRuntimeSwitched={handleRuntimeSwitched}
            onRuntimeStateChange={setRuntimeState}
          />,
          slots.runtimeSlot,
        )}

      {slots?.utilityMoreSlot &&
        createPortal(
          <ActionMenu
            className="sky-utility-more-menu"
            ariaLabel={tr("sky.chrome.moreMenuAria", "更多窗口操作")}
            align="end"
            items={narrowMoreItems}
          />,
          slots.utilityMoreSlot,
        )}

      {slots?.catalogContent &&
        createPortal(
          <SurfaceScopeProvider active={activePageId === "catalog"} portalContainer={slots.workArea}>
            <CatalogView
              active={activePageId === "catalog" && landingResolved}
              tools={tools}
              toolsLoaded={toolsLoaded}
              resources={resources}
              resourcesLoaded={resourcesLoaded}
              pluginInventory={pluginInventory}
              refreshKey={lastUpdated?.getTime() ?? 0}
              hubError={hubError}
              pluginErrorCount={pluginErrorCount}
              cliRunningCount={cliRunningCount}
              onRefresh={() => void refresh(true)}
              onGotoPage={handleGotoPage}
              onOpenMarketInstalled={handleOpenMarketInstalled}
              onOpenSettingsHarness={handleOpenSettingsHarness}
              onOpenTool={handleOpenTool}
            />
          </SurfaceScopeProvider>,
          slots.catalogContent,
        )}

      {slots?.evaluationComingSoonContent &&
        createPortal(
          <SurfaceScopeProvider active={activePageId === "evaluation"} portalContainer={slots.workArea}>
            <EvaluationComingSoon />
          </SurfaceScopeProvider>,
          slots.evaluationComingSoonContent,
        )}

      {slots?.feedbackContent &&
        createPortal(
          <SurfaceScopeProvider active={activePageId === "feedback"} portalContainer={slots.workArea}>
            <FeedbackView
              active={activePageId === "feedback"}
              lastOriginPageId={lastOriginPageId}
              draftRef={feedbackDraftRef}
              prefill={feedbackPrefill}
              onConsumePrefill={handleConsumePrefill}
              onRecapturePreviousPage={handleRecapturePreviousPage}
              onReturnPreviousPage={handleReturnPreviousPage}
            />
          </SurfaceScopeProvider>,
          slots.feedbackContent,
        )}

      {slots?.settingsContent &&
        createPortal(
          <SurfaceScopeProvider active={activePageId === "settings"} portalContainer={slots.workArea}>
            <SettingsView
              key={runtimeState?.activeTarget.hostId ?? bridge?.nodeId ?? "local"}
              active={activePageId === "settings"}
              activeTab={settingsTab}
              onTabChange={setSettingsTab}
              pathInstalled={pathInstalled}
              onOpenPath={() => handleGotoPage("plugin-hikoo-path-of-ai")}
              gateInstalled={gateInstalled}
              onOpenGateProxy={() =>
                gateInstalled
                  ? handleGotoPage("plugin-hikoo-gate-of-ai", { tab: "proxy" })
                  : handleOpenMarketInstalled("hikoo.gate-of-ai")
              }
              onHarnessChanged={() => {
                invalidateSharedHarnessesList(bridge);
                scheduleRefresh({ resources: true }, true);
                void syncBlockingDots();
              }}
              onCredentialsChanged={() => {
                invalidateSharedHarnessesList(bridge);
                void syncBlockingDots();
              }}
              harnessFocusRequest={harnessFallbackFocus}
              credentialsFocusRequest={credentialsFocus}
              externalMcpFocusRequest={externalMcpFocus}
              systemUpdatesFocusRequest={systemUpdatesFocus}
              onReturnFromHarnessScan={(targetPageId, selectedHarnessId) =>
                handleGotoPage(
                  targetPageId,
                  selectedHarnessId ? { action: "scan-complete", selectedHarnessId } : undefined,
                )
              }
              runtimeState={runtimeState}
            />
          </SurfaceScopeProvider>,
          slots.settingsContent,
        )}

      {slots &&
        embeddedSlots.map((slot) => {
          if (slot.pageId !== activePageId) return null;
          const host = slots.embeddedHosts[slot.pageId];
          if (!host) return null;
          const viewId = viewIdForPageId(slot.pageId);
          const installed = isSlotInstalled(slot, tools);
          const loadError = embedErrors[viewId];
          if (installed && views && !loadError && loadedViewIds[viewId]) return null;
          const marketPlugin =
            slot.pageId === "market"
              ? pluginInventory?.plugins.find((p) => p.id === MARKET_PLUGIN_ID)
              : undefined;
          const slotPlugin = slot.pluginId
            ? pluginInventory?.plugins.find((p) => p.id === slot.pluginId)
            : undefined;
          const availableBundled = Boolean(slotPlugin?.source === "available");
          return createPortal(
            <EmbeddedPlaceholder
              key={`${slot.pageId}:${viewId}`}
              slot={slot}
              installed={installed}
              hasViews={Boolean(views)}
              catalogLoading={!toolsLoaded}
              loadError={loadError}
              marketPlugin={marketPlugin}
              availableBundled={availableBundled}
              onOpenTool={handleOpenTool}
              onOpenPlugins={() => handleOpenMarketInstalled(slot.pluginId)}
              onInstallBundled={
                availableBundled && slot.pluginId
                  ? () => void handleInstallBundledSlot(slot)
                  : undefined
              }
              installingBundled={Boolean(slot.pluginId && installingBundledPluginId === slot.pluginId)}
              onRecoverMarket={slot.pageId === "market" ? (plan) => void handleRecoverMarket(plan) : undefined}
              recoveringMarket={recoveringMarket}
              onRetry={() => void retryView(slot.pageId, toolsRef.current)}
            />,
            host,
          );
        })}

      {slots &&
        embeddedSlots.map((slot) => {
          const staleSlot = slots.embeddedStaleSlots[slot.pageId];
          const viewId = viewIdForPageId(slot.pageId);
          const isSingleNodePluginPage =
            slot.pageId !== "written-chat" &&
            slot.pageId !== "written-secretary" &&
            slot.pageId !== "written-groups" &&
            slot.pageId !== "written-templates" &&
            slot.pageId !== "written-historian" &&
            slot.pageId !== "written-usage";
          const showScopeBar = Boolean(
            isSingleNodePluginPage && runtimeState && runtimeState.selectedNodeIds.length >= 2,
          );
          const showStale = Boolean(staleViewIds[viewId]);
          if (!staleSlot || (!showStale && !showScopeBar)) return null;
          return createPortal(
            <div key={`slot-top-${slot.pageId}-${viewId}`}>
              {showScopeBar ? <SingleNodeScopeBar runtimeState={runtimeState} /> : null}
              {showStale ? (
                <div className="hikoo-embed-stale-bar" role="status">
                  <span>
                    {tr("sky.chrome.staleNotice", "工具已更新，当前草稿已保留，点此重新载入新版。")}
                  </span>
                  <Button
                    size="small"
                    variant="primary"
                    onClick={() => void reloadStaleView(slot.pageId, toolsRef.current)}
                  >
                    {tr("sky.chrome.reload", "重新载入")}
                  </Button>
                </div>
              ) : null}
            </div>,
            staleSlot,
          );
        })}

      {slots?.capabilityRailFooter &&
        shellCapabilities.container === "electron" &&
        preferences.feedbackOrb !== false &&
        createPortal(
          <RailFeedbackButton
            visible
            active={activePageId === "feedback"}
            popupOpen={quickFeedbackOpen}
            capturing={feedbackOrbCapturing}
            onCapture={() => {
              if (activePageId === "feedback") return;
              void handleCaptureFeedbackOrb();
            }}
          />,
          slots.capabilityRailFooter,
        )}

      {(slots?.updateBannerSlot ?? slots?.workArea) &&
        pluginHotUpdateBannerMode === "rollback" &&
        activeRollbackNotice &&
        createPortal(
          <div
            className="sky-update-banner is-available"
            role="status"
            data-hot-update-banner="rollback"
            data-plugin-id={activeRollbackNotice.pluginId}
          >
            <span className="sky-update-banner-copy">{formatHotUpdateRollbackCopy(activeRollbackNotice)}</span>
            <div className="sky-update-banner-actions">
              <Button
                size="small"
                variant="quiet"
                data-action="hot-update-open-settings"
                onClick={handleOpenSettingsUpdates}
              >
                {tr("sky.hotUpdate.bannerDetailsBtn", "查看详情")}
              </Button>
              <Button
                size="small"
                variant="primary"
                data-action="hot-update-dismiss-rollback"
                onClick={() => handleDismissPluginRollbackNotice(activeRollbackNotice.id)}
              >
                {tr("sky.hotUpdate.bannerDismissBtn", "知道了")}
              </Button>
            </div>
          </div>,
          (slots?.updateBannerSlot ?? slots?.workArea)!,
        )}

      {(slots?.updateBannerSlot ?? slots?.workArea) &&
        pluginHotUpdateBannerMode === "queued" &&
        createPortal(
          <div
            className="sky-update-banner is-available"
            role="status"
            data-hot-update-banner="queued"
          >
            <span className="sky-update-banner-copy">
              {tr("sky.hotUpdate.bannerQueued", "已准备应用热更新，待当前回合结束或保存草稿后自动生效。")}
            </span>
            <div className="sky-update-banner-actions">
              <Button
                size="small"
                variant="quiet"
                data-action="hot-update-open-settings"
                onClick={handleOpenSettingsUpdates}
              >
                {tr("sky.hotUpdate.bannerDetailsBtn", "查看详情")}
              </Button>
            </div>
          </div>,
          (slots?.updateBannerSlot ?? slots?.workArea)!,
        )}

      {(slots?.updateBannerSlot ?? slots?.workArea) &&
        pluginHotUpdateBannerMode === "ready" &&
        createPortal(
          <div
            className="sky-update-banner is-ready"
            role="status"
            data-hot-update-banner="ready"
          >
            <span className="sky-update-banner-copy">
              {tr("sky.hotUpdate.bannerReady", "有插件热更新就绪（{summary}），点击应用即可平滑生效，无需重启。", {
                summary: summarizeHotUpdateItems(readyHotUpdateItems),
              })}
            </span>
            <div className="sky-update-banner-actions">
              <Button
                size="small"
                variant="primary"
                data-action="hot-update-apply-now"
                onClick={() => handleApplyPluginHotUpdates()}
              >
                {tr("sky.hotUpdate.bannerApplyBtn", "点击应用")}
              </Button>
              <Button
                size="small"
                variant="quiet"
                data-action="hot-update-open-settings"
                onClick={handleOpenSettingsUpdates}
              >
                {tr("sky.hotUpdate.bannerDetailsBtn", "查看详情")}
              </Button>
              <Button
                size="small"
                variant="quiet"
                data-action="hot-update-dismiss-ready"
                aria-label={tr("sky.hotUpdate.bannerLaterAria", "稍后应用插件热更新（顶栏入口仍保留）")}
                onClick={() => setDismissedHotUpdateSig(readyHotUpdateSig)}
              >
                {tr("sky.update.bannerLater", "稍后")}
              </Button>
            </div>
          </div>,
          (slots?.updateBannerSlot ?? slots?.workArea)!,
        )}

      {(slots?.updateBannerSlot ?? slots?.workArea) &&
        pluginHotUpdateBannerMode !== "rollback" &&
        updateBannerVisible &&
        updateState &&
        (() => {
          const required = updateState.status === "update-required";
          const isManualChannel = Boolean(updateState.manualChannelUpgradeOnly);
          const manualUpgradeUrl = resolveManualUpgradeUrl(updateState.githubReleaseUrl, updateState.downloadPageUrl);
          const version = updateState.version ?? updateState.minSupportedVersion ?? "";
          const pct = computeUpdateDownloadPercent(updateState.downloadedBytes, updateState.totalBytes);
          const isDownloadError = !isManualChannel && updateState.downloadState === "error";
          const isInstallError = !isManualChannel && !isDownloadError && updateState.installState === "error";
          const isError = isDownloadError || isInstallError;
          const isInstalling = !isManualChannel && updateState.installState === "installing";
          const isReady = !isManualChannel && !isError && !isInstalling && updateState.downloadState === "verified";
          const isDownloading = !isManualChannel && !isError && !isInstalling && updateState.downloadState === "downloading";
          const errorReason = isError
            ? formatUpdateFailureReason(
                isInstallError ? "install" : "download",
                isInstallError ? updateState.installError : updateState.downloadError,
              )
            : "";
          const copy = isManualChannel
            ? formatManualChannelCopy({
                required,
                version,
                minSupportedVersion: updateState.minSupportedVersion,
                installFormat: updateState.installFormat,
              })
            : isError
              ? tr("sky.update.bannerFailed", "Hikoo v{version} 更新失败：{reason}", {
                  version,
                  reason: errorReason,
                })
              : required
                ? tr("sky.update.bannerRequired", "当前客户端低于最低兼容版本（v{min}），请升级至 v{version} 以继续使用完整服务。", {
                    min: updateState.minSupportedVersion ?? version,
                    version,
                  })
                : isReady
                  ? updateState.canAutoInstall
                    ? tr("sky.update.bannerReady", "Hikoo v{version} 已准备就绪，点击立即重启更新。", {
                        version,
                      })
                    : updateState.installFormat === "tar.gz"
                      ? tr(
                          "sky.update.bannerReadyTarGz",
                          "Hikoo v{version} 更新包已校验完成，点击打开压缩包并退出，请解压后运行 install.sh 原地升级。",
                          { version },
                        )
                      : tr(
                          "sky.update.bannerReadyManual",
                          "Hikoo v{version} 安装包已校验完成，点击打开安装包并退出完成升级。",
                          { version },
                        )
                  : isDownloading
                    ? tr("sky.update.bannerDownloading", "正在下载 Hikoo v{version}{progress}…", {
                        version,
                        progress: pct !== null ? ` (${pct}%)` : "",
                      })
                    : tr("sky.update.bannerAvailableCompact", "发现新版本 v{version}，点击立即下载并自动校验更新。", {
                        version,
                      });
          const bannerClasses = [
            "sky-update-banner",
            required ? "is-required" : "is-available",
            isReady ? "is-ready" : "",
            isError ? "is-error" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return createPortal(
            <div
              className={bannerClasses}
              role={required ? "alert" : "status"}
              data-update-status={updateState.status}
              data-update-version={version}
            >
              <span className="sky-update-banner-copy">{copy}</span>
              <div className="sky-update-banner-actions">
                {isManualChannel ? (
                  manualUpgradeUrl ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="update-open-download-page"
                      onClick={() => void bridge?.openExternal?.(manualUpgradeUrl)}
                    >
                      {tr("sky.settings.updateOpenDownloadPageUpgrade", "前往下载页升级")}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="update-open-settings"
                      onClick={handleOpenSettingsUpdates}
                    >
                      {tr("sky.update.bannerManualChannelBtn", "查看升级指引")}
                    </Button>
                  )
                ) : isError ? (
                  <Button
                    size="small"
                    variant="primary"
                    data-action="update-open-settings"
                    onClick={handleOpenSettingsUpdates}
                  >
                    {tr("sky.update.bannerGoSettings", "前往更新")}
                  </Button>
                ) : isReady || isInstalling ? (
                  <Button
                    size="small"
                    variant="primary"
                    data-action="update-install-restart"
                    busy={isInstalling}
                    disabled={isInstalling}
                    onClick={handleInstallAndRestartUpdate}
                  >
                    {isInstalling
                      ? updateState.canAutoInstall
                        ? tr("sky.update.pillInstalling", "正在安装…")
                        : tr("sky.update.pillOpening", "正在打开…")
                      : updateState.canAutoInstall
                        ? tr("sky.update.bannerRestartNow", "重启更新")
                        : updateState.installFormat === "tar.gz"
                          ? tr("sky.update.bannerOpenArchiveNow", "打开压缩包并退出")
                          : tr("sky.update.bannerOpenInstallerNow", "打开安装包并退出")}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    variant="primary"
                    data-action="update-download-now"
                    busy={isDownloading}
                    disabled={isDownloading}
                    onClick={handleStartUpdateDownload}
                  >
                    {isDownloading
                      ? pct !== null
                        ? tr("sky.update.pillDownloadingPct", "下载中 {percent}%", { percent: pct })
                        : tr("sky.update.pillDownloading", "下载中…")
                      : tr("sky.update.bannerUpdateNow", "立即更新")}
                  </Button>
                )}
                {!isError && !(isManualChannel && !manualUpgradeUrl) && (
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="update-open-settings"
                    onClick={handleOpenSettingsUpdates}
                  >
                    {isManualChannel
                      ? tr("sky.update.bannerManualChannelBtn", "查看升级指引")
                      : tr("sky.update.bannerNotesSettings", "更新说明")}
                  </Button>
                )}
                {!isManualChannel && required && updateState.downloadPageUrl && isSafeHttpsUrl(updateState.downloadPageUrl) && (
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => void bridge?.openExternal?.(updateState.downloadPageUrl!)}
                  >
                    {tr("sky.update.bannerDownloadPage", "下载页")}
                  </Button>
                )}
                {!required && (
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="dismiss-update-banner"
                    aria-label={tr("sky.update.bannerDismissAria", "稍后提醒 v{version} 更新（顶栏入口仍保留）", {
                      version,
                    })}
                    onClick={handleDismissUpdateBanner}
                  >
                    {tr("sky.update.bannerLater", "稍后")}
                  </Button>
                )}
              </div>
            </div>,
            (slots?.updateBannerSlot ?? slots?.workArea)!,
          );
        })()}

      {localUpdatesEnabled &&
        updateCenterOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <UpdateCenterPopover
            containerRef={updateCenterRef}
            checking={checkingAllUpdates}
            desktopUpdate={updateState}
            pluginHotUpdate={pluginHotUpdateState}
            marketUpdates={marketUpdates}
            marketBusyLocalId={marketBusyLocalId}
            marketBatchBusy={marketBatchBusy}
            marketBatchSummary={marketBatchSummary}
            onClose={handleCloseUpdateCenter}
            onCheckAll={() => void handleCheckAllUpdates()}
            onOpenSettingsUpdates={handleOpenSettingsUpdates}
            onOpenExternal={(url) => void bridge?.openExternal?.(url)}
            onDesktopDownload={handleStartUpdateDownload}
            onDesktopInstallAndRestart={handleInstallAndRestartUpdate}
            onApplyHotUpdate={(id) => handleApplyPluginHotUpdates(id)}
            onDismissRollbackNotice={handleDismissPluginRollbackNotice}
            onMarketUpdateOne={(item) => void handleMarketUpdateOne(item)}
            onMarketReviewItem={handleMarketReviewItem}
            onMarketUpdateAllSafe={() => void handleMarketUpdateAllSafe()}
          />,
          document.body,
        )}

      {!useNativeNotification &&
        notificationOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={notificationFallbackRef}
            tabIndex={-1}
            className="sky-nc-fallback-popover"
            data-dialog-stack-layer="true"
          >
            <NotificationCenterPanel
              visible={notificationOpen}
              onClose={handleCloseNotifications}
              onSnapshotChange={(snap) => setNotificationUnreadCount(snap.unreadCount)}
              onNavigate={(payload) => {
                const focus = normalizeFocusPayload(payload);
                if (focus) {
                  const { pageId, ...rest } = focus;
                  handleGotoPage(pageId, rest);
                }
              }}
            />
          </div>,
          document.body,
        )}

      {!nativeOverlaysAvailable &&
        terminalHostEl &&
        createPortal(
          <TerminalDock
            mode="fallback"
            resolvedTheme={resolvedTheme}
            toggleSignal={terminalToggleSignal}
            onSummaryChange={setFallbackTerminalSummary}
            onError={setHubError}
          />,
          terminalHostEl,
        )}
    </>
  );
}
