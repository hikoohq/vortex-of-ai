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
  NOTIFICATIONS_CHANGED_EVENT,
  type FeedbackOriginPageId,
  type FeedbackPrefillPayload,
  type NotificationCenterSnapshot,
  type ShellViewsBridge,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
  type TerminalSessionInfo,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import {
  cancelAllDissolves,
  createBook,
  initPaperScroll,
  theme,
  tr,
  type BookCapabilityDescriptor,
  type BookController,
} from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  NotificationCenterPanel,
  SurfaceScopeProvider,
  dialogStack,
  formatVortexError,
  isSafeHttpsUrl,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
} from "@hikoo-core/ai-weaver-ui/react";
import { CliWorkbench, type CliWorkbenchLaunchIntent } from "@hikoo-core/ai-weaver-ui/terminal";
import {
  BUILTIN_PAGE_IDS,
  queryBookSlots,
  renderBookPageShell,
  type BookPortalSlots,
} from "./bookSlots.js";
import { CatalogStatusBar, CatalogView } from "./CatalogView.js";
import { EvaluationComingSoon } from "./EvaluationComingSoon.js";
import { FeedbackView, type FeedbackDraftState } from "./FeedbackView.js";
import { QuickFeedbackPanel, type QuickFeedbackLocalDraft } from "./QuickFeedbackPanel.js";
import { RailFeedbackButton } from "./RailFeedbackButton.js";
import {
  FEEDBACK_HANDOFF_EVENT,
  QUICK_FEEDBACK_TOGGLE_COOLDOWN_MS,
  type QuickFeedbackHandoffDraft,
  type QuickFeedbackHandoffEnvelope,
  type QuickFeedbackOverlaySession,
  type ShellQuickFeedbackAnchor,
} from "../../src/quick-feedback-contract.js";
import {
  resolveSettingsTabId,
  SettingsView,
  type CredentialsFocusRequest,
  type SettingsTabId,
} from "./SettingsView.js";
import { EmbeddedPlaceholder, useSkyChrome } from "./skyChrome.js";
import { isDockManagedTerminal, TerminalDock, type TerminalDockSummary } from "./TerminalDock.js";
import {
  SHELL_SLOTS,
  coreCall,
  hasPluginIssue,
  isSlotInstalled,
  normalizeFocusPayload,
  slotForPageId,
  slotFullTitle,
  slotRailLabel,
  viewIdForPageId,
  type PluginInventory,
  type ResourceItem,
  type ShellFocusPayload,
  type ToolEntry,
} from "./types.js";
import { useEmbeddedViews } from "./useEmbeddedViews.js";

const subscribeTheme = (onChange: () => void) => theme.subscribe(() => onChange());
/** Rapid browsing writes the landing page once it settles, not once per page turned. */
const LAST_PAGE_WRITE_DELAY_MS = 800;
const NON_MANUAL_REFRESH_DEBOUNCE_MS = 450;
const getResolvedTheme = () => theme.mode();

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

function readQuickFeedbackAnchor(): ShellQuickFeedbackAnchor | undefined {
  if (typeof document === "undefined") return undefined;
  const btn = document.getElementById("btn-rail-feedback-capture");
  const rect = btn?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return undefined;
  return {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    right: Math.round(rect.right),
    bottom: Math.round(rect.bottom),
  };
}

function normalizeOriginPageId(pageId: string): FeedbackOriginPageId {
  return pageId === "catalog" || Boolean(slotForPageId(pageId))
    ? (pageId as FeedbackOriginPageId)
    : "unknown";
}

export function BookShellApp({ views }: { views: ShellViewsBridge | null }) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();
  const resolvedTheme = useSyncExternalStore(subscribeTheme, getResolvedTheme, getResolvedTheme);
  const windowFrame: "book" | "borderless" =
    preferences.windowFrame === "borderless" ? "borderless" : "book";

  const [tools, setTools] = useState<ToolEntry[]>([]);
  const [toolsLoaded, setToolsLoaded] = useState(false);
  const [resources, setResources] = useState<ResourceItem[]>([]);
  const [resourcesLoaded, setResourcesLoaded] = useState(false);
  const [landingResolved, setLandingResolved] = useState(false);
  const [pluginInventory, setPluginInventory] = useState<PluginInventory | null>(null);
  const [recoveringMarket, setRecoveringMarket] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [hubError, setHubError] = useState("");
  const [activePageId, setActivePageId] = useState("catalog");
  const [lastOriginPageId, setLastOriginPageId] = useState<FeedbackOriginPageId>("written-chat");
  const [feedbackPrefill, setFeedbackPrefill] = useState<{
    seq: number;
    payload: FeedbackPrefillPayload;
  } | null>(null);
  const [feedbackHandoff, setFeedbackHandoff] = useState<QuickFeedbackHandoffEnvelope | null>(null);
  const [quickFeedbackCapturing, setQuickFeedbackCapturing] = useState(false);
  const [quickFeedbackOpen, setQuickFeedbackOpen] = useState(false);
  const [quickFeedbackAvailable, setQuickFeedbackAvailable] = useState(Boolean(views));
  const [quickFeedbackRecapturing, setQuickFeedbackRecapturing] = useState(false);
  const [fallbackQuickFeedbackSession, setFallbackQuickFeedbackSession] =
    useState<QuickFeedbackOverlaySession | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
  const [cliRunningCount, setCliRunningCount] = useState(0);
  const [cliFocusTerminalId, setCliFocusTerminalId] = useState<string | null>(null);
  const [cliLaunchIntent, setCliLaunchIntent] = useState<CliWorkbenchLaunchIntent | null>(null);
  const [harnessFallbackFocus, setHarnessFallbackFocus] = useState<{
    seq: number;
    harnessId?: string;
    scan?: boolean;
    returnPageId?: ShellFocusPayload["returnPageId"];
  } | null>(null);
  const [credentialsFocus, setCredentialsFocus] = useState<CredentialsFocusRequest | null>(null);
  const [slots, setSlots] = useState<BookPortalSlots | null>(null);
  const [terminalToggleSignal, setTerminalToggleSignal] = useState(0);
  const [updateBanner, setUpdateBanner] = useState<{
    status: string;
    version?: string;
    minSupportedVersion?: string;
    downloadPageUrl?: string;
  } | null>(null);
  const [nativeOverlaysAvailable, setNativeOverlaysAvailable] = useState(Boolean(views));
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [notificationUnreadCount, setNotificationUnreadCount] = useState(0);
  const [dockSessions, setDockSessions] = useState<TerminalSessionInfo[]>([]);
  const [nativeTerminalOpen, setNativeTerminalOpen] = useState(false);
  const [fallbackTerminalSummary, setFallbackTerminalSummary] = useState<TerminalDockSummary>({
    open: false,
    runningCount: 0,
    tuiCount: 0,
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
    return { open: nativeTerminalOpen, runningCount, tuiCount: 0 };
  }, [nativeOverlaysAvailable, fallbackTerminalSummary, dockSessions, nativeTerminalOpen]);
  const notificationSummary = useMemo(
    () => ({ open: notificationOpen, unreadCount: notificationUnreadCount }),
    [notificationOpen, notificationUnreadCount],
  );
  const useNativeQuickFeedback = nativeOverlaysAvailable && quickFeedbackAvailable;
  const bookRef = useRef<BookController | null>(null);
  const activePageRef = useRef(activePageId);
  const lastOriginPageRef = useRef<FeedbackOriginPageId>(lastOriginPageId);
  const feedbackDraftRef = useRef<FeedbackDraftState | null>(null);
  const quickFeedbackDraftCacheRef = useRef<QuickFeedbackLocalDraft | null>(null);
  const quickFeedbackInFlightRef = useRef(false);
  const quickFeedbackRequestTokenRef = useRef(0);
  const quickFeedbackToggleAtRef = useRef(0);
  const quickFeedbackOpenRef = useRef(quickFeedbackOpen);
  const useNativeQuickFeedbackRef = useRef(useNativeQuickFeedback);
  const fallbackSessionSeqRef = useRef(0);
  const localHandoffSeqRef = useRef(0);
  const receivedHostHandoffSeqRef = useRef(0);
  const prefillSeqRef = useRef(0);
  const cliPrefillSeqRef = useRef(0);
  const harnessFallbackSeqRef = useRef(0);
  const credentialsFocusSeqRef = useRef(0);
  const toolsRef = useRef(tools);
  const prefsRef = useRef<UiPreferences>(preferences);
  const windowFrameRef = useRef<"book" | "borderless">(windowFrame);
  const snapshotContextRef = useRef({ theme: resolvedTheme, windowFrame, locale });
  const initializedLandingRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const landingInFlightRef = useRef(false);
  const pendingFocusRef = useRef<ShellFocusPayload | null>(null);
  const pendingTurnTargetRef = useRef<string | null>(null);

  const cancelPendingQuickFeedbackOpen = useCallback(() => {
    quickFeedbackRequestTokenRef.current += 1;
    quickFeedbackInFlightRef.current = false;
    setQuickFeedbackCapturing(false);
  }, []);

  const handleToggleTerminal = useCallback(() => {
    if (nativeOverlaysAvailable && bridge) {
      void bridge.invoke("shell.overlay.setTerminal", { toggle: true }).catch(() => undefined);
      return;
    }
    setTerminalToggleSignal((n) => n + 1);
  }, [nativeOverlaysAvailable, bridge]);
  const handleToggleNotifications = useCallback(() => {
    if (nativeOverlaysAvailable && bridge) {
      if (!useNativeQuickFeedbackRef.current) {
        cancelPendingQuickFeedbackOpen();
        if (quickFeedbackOpenRef.current) {
          quickFeedbackOpenRef.current = false;
          setQuickFeedbackOpen(false);
        }
      }
      void bridge.invoke("shell.overlay.setNotification", { toggle: true }).catch(() => undefined);
      return;
    }
    setNotificationOpen((prev) => {
      const next = !prev;
      if (next) {
        cancelPendingQuickFeedbackOpen();
        quickFeedbackOpenRef.current = false;
        setQuickFeedbackOpen(false);
      }
      return next;
    });
  }, [nativeOverlaysAvailable, bridge, cancelPendingQuickFeedbackOpen]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [serviceOffline, setServiceOffline] = useState(false);
  const mountedRef = useRef(true);
  const refreshInFlightRef = useRef(false);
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
  if (activePageId !== "feedback" && !feedbackHandoff) {
    lastOriginPageRef.current = normalizeOriginPageId(activePageId);
  }
  toolsRef.current = tools;
  prefsRef.current = preferences;
  windowFrameRef.current = windowFrame;
  snapshotContextRef.current = { theme: resolvedTheme, windowFrame, locale };
  quickFeedbackOpenRef.current = quickFeedbackOpen;
  useNativeQuickFeedbackRef.current = useNativeQuickFeedback;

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

  useEffect(() => {
    if (!notificationOpen) return;
    return dialogStack.registerOverlay();
  }, [notificationOpen]);

  useEffect(() => {
    if (!quickFeedbackOpen) return;
    return dialogStack.registerOverlay();
  }, [quickFeedbackOpen]);

  const openFallbackQuickFeedback = useCallback(
    async (originRaw: string, options?: { reuseOverlaySession?: boolean }) => {
      if (
        activePageRef.current === "feedback" ||
        prefsRef.current.feedbackOrb === false ||
        quickFeedbackInFlightRef.current
      ) {
        return;
      }
      const expectedPageId = activePageRef.current;
      const requestToken = ++quickFeedbackRequestTokenRef.current;
      const isRequestValid = () =>
        quickFeedbackRequestTokenRef.current === requestToken &&
        activePageRef.current === expectedPageId &&
        activePageRef.current !== "feedback" &&
        prefsRef.current.feedbackOrb !== false;

      quickFeedbackInFlightRef.current = true;
      setQuickFeedbackCapturing(true);
      try {
        if (nativeOverlaysAvailable && bridge) {
          void bridge.invoke("shell.overlay.setNotification", { open: false }).catch(() => undefined);
        }
        setNotificationOpen(false);
        const normalizedOrigin = normalizeOriginPageId(originRaw);

        // When falling back from a failed native overlay open, preserve its already-captured screenshot
        // from shell.overlay.quickFeedbackState instead of recapturing.
        if (options?.reuseOverlaySession && bridge) {
          const existingState = await bridge
            .invoke<{
              available?: boolean;
              open?: boolean;
              session?: QuickFeedbackOverlaySession | null;
            }>("shell.overlay.quickFeedbackState", {})
            .catch(() => null);
          if (!isRequestValid()) return;
          if (
            existingState?.session?.capture &&
            (!existingState.session.originPageId || existingState.session.originPageId === normalizedOrigin)
          ) {
            const reused = existingState.session;
            const seq = Math.max(fallbackSessionSeqRef.current + 1, reused.seq);
            fallbackSessionSeqRef.current = seq;
            setFallbackQuickFeedbackSession({
              seq,
              originPageId: reused.originPageId || normalizedOrigin,
              capture: reused.capture,
            });
            quickFeedbackOpenRef.current = true;
            setQuickFeedbackOpen(true);
            return;
          }
        }

        let captured: FeedbackPrefillPayload | null = null;
        if (bridge) {
          captured = await bridge
            .invoke<FeedbackPrefillPayload | null>("shell.feedback.capture", {
              originPageId: normalizedOrigin,
            })
            .catch(() => null);
        }
        if (!isRequestValid()) return;
        const seq = ++fallbackSessionSeqRef.current;
        setFallbackQuickFeedbackSession({
          seq,
          originPageId: captured?.originPageId ?? normalizedOrigin,
          capture: captured?.capture ?? null,
        });
        quickFeedbackOpenRef.current = true;
        setQuickFeedbackOpen(true);
      } finally {
        if (quickFeedbackRequestTokenRef.current === requestToken) {
          quickFeedbackInFlightRef.current = false;
          setQuickFeedbackCapturing(false);
        }
      }
    },
    [bridge, nativeOverlaysAvailable],
  );

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{
        available?: boolean;
        notificationOpen?: boolean;
        terminalOpen?: boolean;
        quickFeedbackOpen?: boolean;
        quickFeedbackAvailable?: boolean;
      }>("shell.overlay.state", {})
      .then((res) => {
        if (!alive || !res) return;
        const overlaysOk = Boolean(res.available);
        const qfOk = typeof res.quickFeedbackAvailable === "boolean" ? res.quickFeedbackAvailable : false;
        setNativeOverlaysAvailable(overlaysOk);
        setQuickFeedbackAvailable(qfOk);
        useNativeQuickFeedbackRef.current = overlaysOk && qfOk;
        if (typeof res.notificationOpen === "boolean") setNotificationOpen(res.notificationOpen);
        if (typeof res.terminalOpen === "boolean") setNativeTerminalOpen(res.terminalOpen);
        if (overlaysOk && qfOk && typeof res.quickFeedbackOpen === "boolean") {
          setQuickFeedbackOpen(res.quickFeedbackOpen);
        }
      })
      .catch(() => {
        if (alive) {
          setNativeOverlaysAvailable(false);
          setQuickFeedbackAvailable(false);
          useNativeQuickFeedbackRef.current = false;
        }
      });
    return () => {
      alive = false;
    };
  }, [bridge]);

  useUiEvent<{
    notificationOpen?: boolean;
    terminalOpen?: boolean;
    quickFeedbackOpen?: boolean;
    quickFeedbackAvailable?: boolean;
  }>("shell.overlay.state", (payload) => {
    if (typeof payload?.terminalOpen === "boolean") setNativeTerminalOpen(payload.terminalOpen);
    if (typeof payload?.notificationOpen === "boolean") {
      setNotificationOpen(payload.notificationOpen);
      if (payload.notificationOpen) {
        cancelPendingQuickFeedbackOpen();
        if (typeof payload.quickFeedbackAvailable === "boolean") {
          setQuickFeedbackAvailable(payload.quickFeedbackAvailable);
          if (!payload.quickFeedbackAvailable) useNativeQuickFeedbackRef.current = false;
        }
        quickFeedbackOpenRef.current = false;
        setQuickFeedbackOpen(false);
        return;
      }
    }
    const wasUsingNative = useNativeQuickFeedbackRef.current;
    if (typeof payload?.quickFeedbackAvailable === "boolean") {
      setQuickFeedbackAvailable(payload.quickFeedbackAvailable);
      if (!payload.quickFeedbackAvailable) {
        useNativeQuickFeedbackRef.current = false;
        if (wasUsingNative && (quickFeedbackInFlightRef.current || quickFeedbackOpenRef.current)) {
          quickFeedbackOpenRef.current = false;
          void openFallbackQuickFeedback(activePageRef.current, { reuseOverlaySession: true });
          return;
        }
      }
    }
    if (typeof payload?.quickFeedbackOpen === "boolean" && useNativeQuickFeedbackRef.current) {
      quickFeedbackOpenRef.current = payload.quickFeedbackOpen;
      setQuickFeedbackOpen(payload.quickFeedbackOpen);
    }
  });

  const syncHostTerminalCount = useCallback(async () => {
    if (!bridge || !nativeOverlaysAvailable) return;
    try {
      const res = await coreCall<{ sessions: TerminalSessionInfo[] }>(bridge, "terminal.list");
      setDockSessions((res?.sessions ?? []).filter(isDockManagedTerminal));
    } catch {
      // Ignore transient daemon startup gaps.
    }
  }, [bridge, nativeOverlaysAvailable]);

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
    void syncNotificationUnread();
  }, [syncNotificationUnread]);

  useUiEvent<NotificationCenterSnapshot>(NOTIFICATIONS_CHANGED_EVENT, (payload) => {
    if (typeof payload?.unreadCount === "number") setNotificationUnreadCount(payload.unreadCount);
  });

  useUiEvent<TerminalOpenedEvent>("terminal.opened", (payload) => {
    const session = payload?.session;
    if (!nativeOverlaysAvailable || !session?.terminalId || !isDockManagedTerminal(session)) return;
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

  useUiEvent<TerminalExitEvent>("terminal.exit", (ev) => {
    if (!nativeOverlaysAvailable || !ev?.terminalId) return;
    setDockSessions((prev) =>
      prev.map((s) =>
        s.terminalId === ev.terminalId
          ? { ...s, status: "exited", exitCode: ev.exitCode, signal: ev.signal, exitedAt: ev.exitedAt }
          : s,
      ),
    );
  });

  const showRailFeedback = preferences.feedbackOrb !== false && activePageId !== "feedback";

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
        const bell = document.getElementById("btn-sky-notifications");
        const bellRect = bell?.getBoundingClientRect();
        const notificationAnchor =
          bellRect && bellRect.width > 0 && bellRect.height > 0
            ? { right: Math.round(bellRect.right), bottom: Math.round(bellRect.bottom) }
            : undefined;
        const quickFeedbackAnchor = readQuickFeedbackAnchor();
        void bridge
          .invoke("shell.overlay.syncLayout", {
            stageBounds,
            ...(notificationAnchor ? { notificationAnchor } : {}),
            ...(quickFeedbackAnchor ? { quickFeedbackAnchor } : {}),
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
  }, [bridge, windowFrame, locale, nativeOverlaysAvailable, showRailFeedback, slots]);

  const {
    embedErrors,
    staleViewIds,
    loadedViewIds,
    setPageTurnInFlight,
    hideAll,
    dispatchFocusForPage,
    syncActive,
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
    `${windowFrame}:${slots ? 1 : 0}`,
    toolsRef,
    snapshotContextRef,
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
    serviceOffline,
    onToggleNotifications: handleToggleNotifications,
    onToggleTerminal: handleToggleTerminal,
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
          cancelPendingQuickFeedbackOpen();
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

  const runRefresh = useCallback(
    async (scope: { tools: boolean; resources: boolean; inventory: boolean; manual?: boolean }) => {
      if (!bridge) {
        setToolsLoaded(true);
        setHubError(tr("sky.bridgeUnavailable", "页面暂时无法连接 Hikoo 后台服务。请重新打开页面或重启 Hikoo。"));
        return;
      }
      if (refreshInFlightRef.current) {
        queuedScopeRef.current.tools ||= scope.tools;
        queuedScopeRef.current.resources ||= scope.resources;
        queuedScopeRef.current.inventory ||= scope.inventory;
        queuedScopeRef.current.manual ||= Boolean(scope.manual);
        return;
      }
      refreshInFlightRef.current = true;
      try {
        const needLanding = !initializedLandingRef.current;
        const fetchTools = scope.tools || needLanding;
        const fetchResources = scope.resources || needLanding;
        const fetchInventory = scope.inventory || needLanding;
        if (fetchResources) dirtyFlagsRef.current.resources = false;
        if (fetchInventory) dirtyFlagsRef.current.inventory = false;

        let nextTools = toolsRef.current;
        const hadTools = lastSignaturesRef.current.tools !== "";
        const hadResources = lastSignaturesRef.current.resources !== "";
        const hadInventory = lastSignaturesRef.current.inventory !== "";
        const manualErrors: string[] = [];

        const [toolsRes, catalogRes, invRes, prefsRes] = await Promise.allSettled([
          fetchTools ? bridge.invoke<ToolEntry[]>("shell.listTools") : Promise.resolve(null),
          fetchResources ? coreCall<{ resources: ResourceItem[] }>(bridge, "resources.list") : Promise.resolve(null),
          fetchInventory ? bridge.invoke<PluginInventory>("throne.plugins.inventory") : Promise.resolve(null),
          needLanding ? bridge.getPreferences() : Promise.resolve(prefsRef.current),
        ]);

        if (fetchTools) {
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
        }
        if (fetchResources) {
          if (catalogRes.status === "fulfilled" && catalogRes.value !== null) {
            hubErrorsRef.current.resources = "";
            const nextResources = catalogRes.value?.resources ?? [];
            const sig = JSON.stringify(nextResources);
            if (sig !== lastSignaturesRef.current.resources) {
              lastSignaturesRef.current.resources = sig;
              setResources(nextResources);
            }
            setResourcesLoaded(true);
            setLastUpdated(new Date());
          } else if (catalogRes.status === "rejected") {
            dirtyFlagsRef.current.resources = true;
            const msg = formatVortexError(catalogRes.reason);
            if (hadResources) manualErrors.push(msg);
            else hubErrorsRef.current.resources = msg;
          }
        }
        if (fetchTools || fetchResources) {
          setHubError(hubErrorsRef.current.tools || hubErrorsRef.current.resources);
        }
        if (fetchInventory) {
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
        }
        if (scope.manual && manualErrors.length > 0) {
          toast.push({ id: "sky-hub-refresh-err", tone: "error", text: manualErrors[0]! });
        }

        if (fetchTools && toolsRes.status === "fulfilled") {
          await pruneStale(nextTools);
        }

        if (needLanding) {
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
          setLandingResolved(true);
        } else if (fetchTools && activePageRef.current !== "catalog") {
          void syncActive(activePageRef.current, nextTools);
        }
      } finally {
        refreshInFlightRef.current = false;
        const queued = queuedScopeRef.current;
        if (queued.tools || queued.resources || queued.inventory) {
          const next = { ...queued };
          queued.tools = false;
          queued.resources = false;
          queued.inventory = false;
          queued.manual = false;
          if (next.manual) {
            void runRefresh(next);
          } else {
            scheduleRefreshRef.current(next, false);
          }
        }
      }
    },
    [bridge, pruneStale, setPreferences, syncActive, toast],
  );

  const scheduleRefresh = useCallback(
    (scope: Partial<{ tools: boolean; resources: boolean; inventory: boolean; manual?: boolean }>, immediate = false) => {
      if (!mountedRef.current) return;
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
      if (refreshInFlightRef.current) {
        queuedScopeRef.current.tools ||= Boolean(scope.tools);
        queuedScopeRef.current.resources ||= Boolean(scope.resources);
        queuedScopeRef.current.inventory ||= Boolean(scope.inventory);
        return;
      }
      pendingDebounceRef.current.tools ||= Boolean(scope.tools);
      pendingDebounceRef.current.resources ||= Boolean(scope.resources);
      pendingDebounceRef.current.inventory ||= Boolean(scope.inventory);
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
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
    mountedRef.current = true;
    refresh();
    return () => {
      mountedRef.current = false;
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

  const handleGotoPage = useCallback((pageId: string, focus?: Omit<ShellFocusPayload, "pageId">) => {
    if (!initializedLandingRef.current) userNavigatedRef.current = true;
    const slot = slotForPageId(pageId);
    if (slot?.pageId === "cli-workbench" && (focus?.cwd || focus?.selectedHarnessId || focus?.action)) {
      setCliLaunchIntent({
        seq: ++cliPrefillSeqRef.current,
        allowAutoLaunch: true,
        ...(focus.cwd ? { cwd: focus.cwd } : {}),
        ...(focus.selectedHarnessId ? { harnessId: focus.selectedHarnessId } : {}),
        ...(focus.action ? { action: focus.action } : {}),
      });
    }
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
    void bookRef.current?.selectPage(pageId, true);
  }, [dispatchFocusForPage]);

  const handleOpenMarketInstalled = useCallback((itemId?: string) => {
    const id = typeof itemId === "string" && itemId.trim() ? itemId.trim() : undefined;
    handleGotoPage("market", { tab: "installed", ...(id ? { itemId: id } : {}) });
  }, [handleGotoPage]);

  const handleRecoverMarket = useCallback(async () => {
    if (!bridge || recoveringMarket) return;
    setRecoveringMarket(true);
    try {
      await bridge.invoke("throne.plugins.installBundled", { id: "hikoo.market" });
      toast.push({
        id: "sky-recover-market-ok",
        tone: "ok",
        text: tr("sky.chrome.restoreMarketOk", "已恢复随壳内置「插件与市场」中心，正在重新载入…"),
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

  const handleConsumeHandoff = useCallback((seq: number) => {
    setFeedbackHandoff((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const applyQuickFeedbackHandoff = useCallback(
    (draft: QuickFeedbackHandoffDraft, hostSeq?: number) => {
      const originCandidate = draft.lastOriginPageId;
      if (
        originCandidate === "catalog" ||
        (originCandidate !== "feedback" && Boolean(slotForPageId(originCandidate)))
      ) {
        lastOriginPageRef.current = originCandidate;
        setLastOriginPageId(originCandidate);
      }
      const nextSeq = Math.max(localHandoffSeqRef.current + 1, hostSeq ?? 0);
      localHandoffSeqRef.current = nextSeq;
      quickFeedbackDraftCacheRef.current = null;
      cancelPendingQuickFeedbackOpen();
      quickFeedbackOpenRef.current = false;
      setQuickFeedbackOpen(false);
      setNotificationOpen(false);
      setFeedbackHandoff({ seq: nextSeq, draft });
      if (activePageRef.current !== "feedback") {
        void bookRef.current?.selectPage("feedback", true);
      }
    },
    [cancelPendingQuickFeedbackOpen],
  );

  const handleConsumeCliLaunchIntent = useCallback((seq: number) => {
    setCliLaunchIntent((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleReturnPreviousPage = useCallback(() => {
    const candidate = lastOriginPageRef.current;
    const target =
      candidate === "catalog" || (candidate !== "feedback" && Boolean(slotForPageId(candidate)))
        ? candidate
        : "catalog";
    handleGotoPage(target);
  }, [handleGotoPage]);

  const handleCloseFallbackQuickFeedback = useCallback(() => {
    cancelPendingQuickFeedbackOpen();
    quickFeedbackOpenRef.current = false;
    setQuickFeedbackOpen(false);
  }, [cancelPendingQuickFeedbackOpen]);

  const handleQuickFeedbackToggle = useCallback(async () => {
    if (activePageRef.current === "feedback" || prefsRef.current.feedbackOrb === false) return;
    const now = Date.now();
    if (now - quickFeedbackToggleAtRef.current < QUICK_FEEDBACK_TOGGLE_COOLDOWN_MS) return;
    quickFeedbackToggleAtRef.current = now;

    if (useNativeQuickFeedbackRef.current && bridge) {
      if (quickFeedbackOpenRef.current) {
        cancelPendingQuickFeedbackOpen();
        void bridge.invoke("shell.overlay.setQuickFeedback", { open: false }).catch(() => undefined);
        return;
      }
      if (quickFeedbackInFlightRef.current) return;
      const expectedPageId = activePageRef.current;
      const requestToken = ++quickFeedbackRequestTokenRef.current;
      const isRequestValid = () =>
        quickFeedbackRequestTokenRef.current === requestToken &&
        activePageRef.current === expectedPageId &&
        activePageRef.current !== "feedback" &&
        prefsRef.current.feedbackOrb !== false;

      quickFeedbackInFlightRef.current = true;
      setQuickFeedbackCapturing(true);
      let fellBack = false;
      try {
        const quickFeedbackAnchor = readQuickFeedbackAnchor();
        if (quickFeedbackAnchor) {
          void bridge.invoke("shell.overlay.syncLayout", { quickFeedbackAnchor }).catch(() => undefined);
        }
        const nextState = await bridge.invoke<{
          quickFeedbackOpen?: boolean;
          quickFeedbackAvailable?: boolean;
        }>("shell.overlay.setQuickFeedback", {
          toggle: true,
          capture: true,
          originPageId: expectedPageId,
        });
        if (!isRequestValid()) return;
        if (nextState?.quickFeedbackAvailable === false || !useNativeQuickFeedbackRef.current) {
          fellBack = true;
          useNativeQuickFeedbackRef.current = false;
          setQuickFeedbackAvailable(false);
        } else if (typeof nextState?.quickFeedbackOpen === "boolean") {
          quickFeedbackOpenRef.current = nextState.quickFeedbackOpen;
          setQuickFeedbackOpen(nextState.quickFeedbackOpen);
        }
      } catch {
        if (!isRequestValid()) return;
        fellBack = true;
        useNativeQuickFeedbackRef.current = false;
        setQuickFeedbackAvailable(false);
      } finally {
        if (quickFeedbackRequestTokenRef.current === requestToken) {
          quickFeedbackInFlightRef.current = false;
          setQuickFeedbackCapturing(false);
        }
      }
      if (fellBack && isRequestValid()) {
        await openFallbackQuickFeedback(expectedPageId, { reuseOverlaySession: true });
      }
      return;
    }

    if (quickFeedbackOpenRef.current) {
      handleCloseFallbackQuickFeedback();
      return;
    }
    if (quickFeedbackInFlightRef.current) return;
    await openFallbackQuickFeedback(activePageRef.current);
  }, [bridge, cancelPendingQuickFeedbackOpen, handleCloseFallbackQuickFeedback, openFallbackQuickFeedback]);

  const handleFallbackQuickFeedbackRecapture = useCallback(
    async (origin: FeedbackOriginPageId): Promise<FeedbackPrefillPayload | null> => {
      setQuickFeedbackRecapturing(true);
      try {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
        if (!bridge) return null;
        return await bridge
          .invoke<FeedbackPrefillPayload | null>("shell.feedback.capture", { originPageId: origin })
          .catch(() => null);
      } finally {
        setQuickFeedbackRecapturing(false);
      }
    },
    [bridge],
  );

  // Cancel pending open & auto-close DOM fallback popover on page switch, entering feedback, or feedbackOrb=false.
  const prevActivePageForQfRef = useRef(activePageId);
  useEffect(() => {
    const changed = prevActivePageForQfRef.current !== activePageId;
    prevActivePageForQfRef.current = activePageId;
    if (changed || activePageId === "feedback") {
      cancelPendingQuickFeedbackOpen();
      if (!useNativeQuickFeedbackRef.current && quickFeedbackOpenRef.current) {
        quickFeedbackOpenRef.current = false;
        setQuickFeedbackOpen(false);
      }
    }
  }, [activePageId, cancelPendingQuickFeedbackOpen]);

  useEffect(() => {
    if (preferences.feedbackOrb === false) {
      cancelPendingQuickFeedbackOpen();
      if (!useNativeQuickFeedbackRef.current && quickFeedbackOpenRef.current) {
        quickFeedbackOpenRef.current = false;
        setQuickFeedbackOpen(false);
      }
    }
  }, [preferences.feedbackOrb, cancelPendingQuickFeedbackOpen]);

  useLayoutEffect(() => {
    const footer = slots?.capabilityRailFooter;
    if (footer) footer.hidden = !showRailFeedback;
  }, [slots, showRailFeedback]);

  const handleRecapturePreviousPage = useCallback(async () => {
    if (!bridge) return;
    const candidate = lastOriginPageRef.current;
    const target: FeedbackOriginPageId =
      candidate && candidate !== "feedback" && candidate !== "unknown" ? candidate : "catalog";
    if (bookRef.current && activePageRef.current !== target) {
      await bookRef.current.selectPage(target, false);
      await syncActive(target, toolsRef.current);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    await bridge.invoke("shell.feedback.captureAndOpen", { originPageId: target }).catch(() => undefined);
  }, [bridge, syncActive]);

  useUiEvent<FeedbackPrefillPayload>(FEEDBACK_PREFILL_EVENT, (payload) => {
    if (!payload?.capture) return;
    const seq = ++prefillSeqRef.current;
    setFeedbackPrefill({ seq, payload });
  });

  // Pull pending handoff on mount + subscribe to Push handoff events (monotonically deduplicated by seq).
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<QuickFeedbackHandoffEnvelope | null>("shell.feedback.consumeHandoff", {})
      .then((envelope) => {
        if (!alive || !envelope || typeof envelope.seq !== "number" || !envelope.draft) return;
        if (envelope.seq <= receivedHostHandoffSeqRef.current) return;
        receivedHostHandoffSeqRef.current = envelope.seq;
        applyQuickFeedbackHandoff(envelope.draft, envelope.seq);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge, applyQuickFeedbackHandoff]);

  useUiEvent<QuickFeedbackHandoffEnvelope>(FEEDBACK_HANDOFF_EVENT, (envelope) => {
    if (!envelope || typeof envelope.seq !== "number" || !envelope.draft) return;
    if (envelope.seq <= receivedHostHandoffSeqRef.current) return;
    receivedHostHandoffSeqRef.current = envelope.seq;
    applyQuickFeedbackHandoff(envelope.draft, envelope.seq);
    void bridge?.invoke("shell.feedback.consumeHandoff", { seq: envelope.seq }).catch(() => undefined);
  });

  useEffect(() => {
    const btn = document.getElementById("tab-cli-workbench");
    if (!btn) return;
    let badge = btn.querySelector<HTMLElement>(".sky-bookmark-badge");
    if (cliRunningCount > 0) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "sky-bookmark-badge";
        badge.setAttribute("aria-hidden", "true");
        btn.append(badge);
      }
      badge.textContent = String(cliRunningCount);
    } else if (badge) {
      badge.remove();
    }
  }, [cliRunningCount, bookSignature]);

  useUiEvent<unknown>("shell.navigate", (raw) => {
    const focus = normalizeFocusPayload(raw);
    if (!focus) return;
    if (!initializedLandingRef.current) userNavigatedRef.current = true;
    if (focus.pageId === "cli-workbench") {
      if (focus.itemId) setCliFocusTerminalId(focus.itemId);
      if (focus.cwd || focus.selectedHarnessId || focus.action) {
        setCliLaunchIntent({
          seq: ++cliPrefillSeqRef.current,
          allowAutoLaunch: false,
          ...(focus.cwd ? { cwd: focus.cwd } : {}),
          ...(focus.selectedHarnessId ? { harnessId: focus.selectedHarnessId } : {}),
          ...(focus.action ? { action: focus.action } : {}),
        });
      }
    }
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
    void bookRef.current?.selectPage(focus.pageId, true);
  });
  useUiEvent("opendata.changed", () => {
    if (activePageRef.current === "catalog") {
      scheduleRefresh({ resources: true });
    } else {
      dirtyFlagsRef.current.resources = true;
    }
  });
  useUiEvent("throne.plugin.updated", () => {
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
  const syncUpdateNotification = useCallback(
    (next: {
      status?: string;
      latest?: { version?: string };
      minSupportedVersion?: string;
      downloadPageUrl?: string;
    }) => {
      if (!bridge) return;
      const dedupKey = "system:APP_UPDATE_AVAILABLE:hikoo";
      if (next.status === "update-required" || next.status === "update-available") {
        const version = next.latest?.version?.trim() || undefined;
        const required = next.status === "update-required";
        setUpdateBanner({
          status: next.status,
          version,
          minSupportedVersion: next.minSupportedVersion,
          downloadPageUrl: next.downloadPageUrl,
        });
        const actions: Array<
          | { kind: "navigate"; label: string; payload: { pageId: "settings"; tab: "system" } }
          | { kind: "open-external"; label: string; url: string }
        > = [
          {
            kind: "navigate",
            label: tr("sky.update.bannerGoSettings", "前往更新"),
            payload: { pageId: "settings", tab: "system" },
          },
        ];
        if (next.downloadPageUrl && isSafeHttpsUrl(next.downloadPageUrl)) {
          actions.push({
            kind: "open-external",
            label: tr("sky.update.bannerDownloadPage", "下载页"),
            url: next.downloadPageUrl.trim(),
          });
        }
        const copy = required
          ? tr("sky.update.bannerRequired", "当前客户端低于最低兼容版本（v{min}），请升级至 v{version} 以继续使用完整服务。", {
              min: next.minSupportedVersion ?? version ?? "",
              version: version ?? "",
            })
          : tr("sky.update.bannerAvailable", "发现 Hikoo 新版本 v{version}，可在设置中下载并通过 SHA-256 校验后安装。", {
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
      } else if (next.status === "up-to-date") {
        setUpdateBanner(null);
        void bridge.invoke("notifications.resolve", { dedupKey }).catch(() => undefined);
      }
    },
    [bridge],
  );

  useUiEvent("shell.update.changed", (payload) => {
    if (!payload || typeof payload !== "object") return;
    syncUpdateNotification(
      payload as {
        status?: string;
        latest?: { version?: string };
        minSupportedVersion?: string;
        downloadPageUrl?: string;
      },
    );
  });
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{
        status?: string;
        latest?: { version?: string };
        minSupportedVersion?: string;
        downloadPageUrl?: string;
      }>("shell.update.status", {})
      .then((res) => {
        if (alive && res) syncUpdateNotification(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge, syncUpdateNotification]);
  const handleOpenSettingsUpdates = useCallback(() => {
    setSettingsTab("system");
    void bookRef.current?.selectPage("settings", true);
  }, []);
  useUiEvent("throne.reconnected", () => {
    setServiceOffline(false);
    dirtyFlagsRef.current.resources = true;
    dirtyFlagsRef.current.inventory = true;
    void syncHostTerminalCount();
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

  useEffect(() => {
    const btn = document.getElementById("tab-market");
    if (!btn) return;
    let badge = btn.querySelector<HTMLElement>(".sky-bookmark-badge");
    if (pluginErrorCount > 0) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "sky-bookmark-badge sky-bookmark-badge--alert";
        btn.append(badge);
      }
      badge.textContent = "!";
      badge.setAttribute("aria-label", tr("sky.catalog.needsAttention", "有异常需要处理"));
    } else if (badge) {
      badge.remove();
    }
  }, [pluginErrorCount, bookSignature, locale]);

  const pathInstalled = useMemo(() => {
    const pathSlot = slotForPageId("plugin-hikoo-path-of-ai");
    return Boolean(pathSlot && isSlotInstalled(pathSlot, tools));
  }, [tools]);

  return (
    <>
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

      {slots?.catalogStatusbar &&
        createPortal(
          <CatalogStatusBar resources={resources} lastUpdated={lastUpdated} />,
          slots.catalogStatusbar,
        )}

      {slots?.cliWorkbenchContent &&
        createPortal(
          <SurfaceScopeProvider active={activePageId === "cli-workbench"} portalContainer={slots.workArea}>
            <CliWorkbench
              surface="host"
              active={activePageId === "cli-workbench"}
              focusTerminalId={cliFocusTerminalId}
              launchIntent={cliLaunchIntent}
              onConsumeLaunchIntent={handleConsumeCliLaunchIntent}
              onRunningCountChange={setCliRunningCount}
              onOpenIdentities={() => (pathInstalled ? handleGotoPage("plugin-hikoo-path-of-ai") : handleOpenSettingsHarness())}
            />
          </SurfaceScopeProvider>,
          slots.cliWorkbenchContent,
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
              handoff={feedbackHandoff}
              onConsumeHandoff={handleConsumeHandoff}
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
              active={activePageId === "settings"}
              activeTab={settingsTab}
              onTabChange={setSettingsTab}
              pathInstalled={pathInstalled}
              onOpenPath={() => handleGotoPage("plugin-hikoo-path-of-ai")}
              onHarnessChanged={() => scheduleRefresh({ resources: true }, true)}
              harnessFocusRequest={harnessFallbackFocus}
              credentialsFocusRequest={credentialsFocus}
              onReturnFromHarnessScan={(targetPageId, selectedHarnessId) =>
                handleGotoPage(
                  targetPageId,
                  selectedHarnessId ? { action: "scan-complete", selectedHarnessId } : undefined,
                )
              }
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
          return createPortal(
            <EmbeddedPlaceholder
              key={`${slot.pageId}:${viewId}`}
              slot={slot}
              installed={installed}
              hasViews={Boolean(views)}
              catalogLoading={!toolsLoaded}
              loadError={loadError}
              onOpenTool={handleOpenTool}
              onOpenPlugins={() => handleOpenMarketInstalled()}
              onRecoverMarket={slot.pageId === "market" ? () => void handleRecoverMarket() : undefined}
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
          if (!staleSlot || !staleViewIds[viewId]) return null;
          return createPortal(
            <div className="hikoo-embed-stale-bar" role="status" key={`stale-${slot.pageId}-${viewId}`}>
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
            </div>,
            staleSlot,
          );
        })}

      {slots?.capabilityRailFooter &&
        createPortal(
          <RailFeedbackButton
            visible={showRailFeedback}
            open={quickFeedbackOpen}
            capturing={quickFeedbackCapturing}
            onCapture={() => void handleQuickFeedbackToggle()}
          />,
          slots.capabilityRailFooter,
        )}

      {slots?.workArea &&
        updateBanner &&
        updateBanner.status === "update-required" &&
        createPortal(
          <div className="sky-update-banner is-required" role="alert">
            <span>
              {tr("sky.update.bannerRequired", "当前客户端低于最低兼容版本（v{min}），请升级至 v{version} 以继续使用完整服务。", {
                min: updateBanner.minSupportedVersion ?? updateBanner.version ?? "",
                version: updateBanner.version ?? "",
              })}
            </span>
            <div className="sky-update-banner-actions">
              <Button size="small" variant="primary" onClick={handleOpenSettingsUpdates}>
                {tr("sky.update.bannerGoSettings", "前往更新")}
              </Button>
              {updateBanner.downloadPageUrl && isSafeHttpsUrl(updateBanner.downloadPageUrl) && (
                <Button size="small" variant="quiet" onClick={() => void bridge?.openExternal?.(updateBanner.downloadPageUrl!)}>
                  {tr("sky.update.bannerDownloadPage", "下载页")}
                </Button>
              )}
            </div>
          </div>,
          slots.workArea,
        )}

      {!nativeOverlaysAvailable &&
        notificationOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="sky-nc-fallback-popover" data-dialog-stack-layer="true">
            <NotificationCenterPanel
              visible={notificationOpen}
              onClose={() => setNotificationOpen(false)}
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

      {!useNativeQuickFeedback &&
        quickFeedbackOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="sky-qf-fallback-popover"
            data-dialog-stack-layer="true"
            hidden={quickFeedbackRecapturing}
          >
            <QuickFeedbackPanel
              mode="fallback"
              visible={quickFeedbackOpen && !quickFeedbackRecapturing}
              session={fallbackQuickFeedbackSession}
              capturing={quickFeedbackCapturing}
              draftCacheRef={quickFeedbackDraftCacheRef}
              onClose={handleCloseFallbackQuickFeedback}
              onRecapture={handleFallbackQuickFeedbackRecapture}
              onExpandToFull={(draft) => {
                quickFeedbackDraftCacheRef.current = null;
                applyQuickFeedbackHandoff(draft);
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
