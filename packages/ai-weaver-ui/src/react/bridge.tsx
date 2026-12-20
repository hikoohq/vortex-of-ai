import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  DEFAULT_CHAT_IMAGE_LIMIT,
  normalizeAiContextBadgeIcon,
  uiPreferencesEqual,
  VORTEX_BRIDGE_GLOBAL,
  type ShellHostBridge,
  type ShellInvokeEnvelope,
  type UiBridge,
  type UiPreferences,
  type ViewportTier,
} from "@hikoo-core/ai-law-contracts";
import { isBrowser } from "../html.js";
import { i18n, tr } from "../i18n.js";
import { initOverlayScrollbars } from "../overlay-scrollbars.js";
import { formatVortexError } from "./errors.js";
import { useSaveBarBottomLift } from "./page-save-bar.js";
import { sound } from "../sound.js";
import { applyUiPreferences, density, motion, theme } from "../theme.js";
import { dialogStack } from "./dialog-stack.js";
import { detectHostSurface } from "./workbench-model.js";
import {
  acquireKeepViewAlive,
  getKeepViewAliveSnapshot,
  subscribeKeepViewAlive,
} from "./keep-alive.js";

function readInitialPreferences(): UiPreferences {
  const ds = isBrowser() ? document.documentElement.dataset : undefined;
  return {
    locale: i18n.get(),
    theme: ds?.spTheme === "night" ? "night" : ds?.spTheme === "day" ? "day" : theme.get(),
    density: ds?.spDensity === "comfortable" ? "comfortable" : ds?.spDensity === "compact" ? "compact" : density.get(),
    motion: motion.get(),
    sound: sound.enabled(),
    startupLanding: "catalog",
    sendShortcut: "enter",
    tabTransition: "partition",
    windowFrame: ds?.spFrame === "borderless" ? "borderless" : "book",
    transcriptLayout: ds?.spTranscriptLayout === "editorial" ? "editorial" : "bubble",
    aiContextBadgeIcon: normalizeAiContextBadgeIcon(ds?.spAiContextIcon),
    chatImageLimit: DEFAULT_CHAT_IMAGE_LIMIT,
    showEvalDistillActions: false,
    quotaAutoRefresh: true,
    confirmBeforeSave: false,
    feedbackOrb: true,
  };
}

interface UiPreferencesContextValue {
  readonly preferences: UiPreferences;
  readonly preferencesReady: boolean;
  setPreferences(patch: Partial<UiPreferences>): Promise<UiPreferences>;
}

// Two contexts so components that only need the bridge (every `useUiEvent`) do not re-render
// when a preference changes.
const UiBridgeContext = createContext<UiBridge | null>(null);
const UiPreferencesContext = createContext<UiPreferencesContextValue>({
  preferences: readInitialPreferences(),
  preferencesReady: true,
  setPreferences: async (patch) => ({ ...readInitialPreferences(), ...patch }),
});

function stripTrailingPathSeparators(input: string): string {
  if (/^[/\\]+$/.test(input)) return input[0] ?? input;
  if (/^[A-Za-z]:[/\\]+$/.test(input)) return input.slice(0, 3);
  return input.replace(/[/\\]+$/, "");
}

/**
 * Formats the active Hikoo instance data root for user-facing display.
 * Uses `~/.hikoo` only when it matches the default home location or when unavailable;
 * custom `HIKOO_HOME` / isolated sandbox instances always show their real resolved path.
 */
export function formatHikooHomeDisplay(hikooHome?: string, homeDir?: string): string {
  const trimmed = hikooHome?.trim();
  if (!trimmed) return "~/.hikoo";
  const normalized = stripTrailingPathSeparators(trimmed);
  const home = homeDir?.trim();
  if (home) {
    const normalizedHome = stripTrailingPathSeparators(home);
    if (normalized === `${normalizedHome}/.hikoo` || normalized === `${normalizedHome}\\.hikoo`) {
      return "~/.hikoo";
    }
  }
  return normalized;
}

function unwrapShellEnvelope<T>(
  envelope: ShellInvokeEnvelope<T> | undefined,
  fallbackMessage: string,
): T {
  if (!envelope?.ok) {
    const error = new Error(
      envelope?.error?.message || fallbackMessage,
    ) as Error & { code?: string; details?: Record<string, unknown> };
    error.code = envelope?.error?.code ?? "INTERNAL";
    if (envelope?.error?.details !== undefined) error.details = envelope.error.details;
    throw error;
  }
  return envelope.result as T;
}

/**
 * Adapts the desktop preload `__vortexShell` into a transport-agnostic `UiBridge`.
 * Business UI modules must never access `window.__vortexShell` directly.
 */
export function createShellUiBridge(source?: ShellHostBridge | null): UiBridge | null {
  const raw =
    source === undefined
      ? isBrowser()
        ? ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
            | ShellHostBridge
            | undefined)
        : undefined
      : source;
  if (!raw) return null;

  const bridge: UiBridge = {
    platform: raw.platform,
    nodeId: raw.nodeId ?? "local",
    ...(raw.homeDir ? { homeDir: raw.homeDir } : {}),
    ...(raw.hikooHome ? { hikooHome: raw.hikooHome } : {}),
    invoke: async <TResult = unknown>(method: string, params?: Record<string, unknown>) => {
      if (typeof raw.invokeEnvelope === "function") {
        return unwrapShellEnvelope(
          await raw.invokeEnvelope<TResult>(method, params ?? {}),
          `Shell call failed: ${method}`,
        );
      }
      return raw.invoke<TResult>(method, params ?? {});
    },
    onEvent: (topic, listener) => raw.onEvent(topic, listener),
    getPreferences: () => raw.getPreferences(),
    setPreferences: async (patch) => {
      if (typeof raw.setPreferencesEnvelope === "function") {
        return unwrapShellEnvelope(
          await raw.setPreferencesEnvelope(patch),
          "Shell call failed: preferences.set",
        );
      }
      return raw.setPreferences(patch);
    },
    onPreferencesChange: (listener) => raw.onPreferencesChange(listener),
    ...(typeof raw.chooseDirectory === "function"
      ? { chooseDirectory: (options) => raw.chooseDirectory(options) }
      : {}),
    ...(typeof raw.chooseDirectoryTarget === "function"
      ? { chooseDirectoryTarget: (options) => raw.chooseDirectoryTarget!(options) }
      : {}),
    ...(typeof raw.chooseFile === "function"
      ? { chooseFile: (options) => raw.chooseFile(options) }
      : {}),
    ...(typeof raw.openExternal === "function"
      ? { openExternal: (target) => raw.openExternal(target) }
      : {}),
    ...(typeof raw.capturePage === "function"
      ? { capturePage: (rect) => raw.capturePage!(rect) }
      : {}),
    ...(typeof raw.feedbackCaptureAndOpen === "function"
      ? { feedbackCaptureAndOpen: (originPageId) => raw.feedbackCaptureAndOpen!(originPageId) }
      : {}),
    ...(typeof raw.setViewKeepAlive === "function"
      ? {
          setViewKeepAlive: (keepAlive, reason, modalOpen, blockingModalOpen) =>
            raw.setViewKeepAlive!(keepAlive, reason, modalOpen, blockingModalOpen),
        }
      : {}),
  };

  return Object.freeze(bridge);
}

export interface UiBridgeProviderProps {
  bridge: UiBridge | null;
  fallback?: ReactNode;
  /** 2.0: `overlay` (default) swaps every native scrollbar for the paper overlay thumb. */
  scrollbars?: "overlay" | "native";
  children: ReactNode;
}

/** Mounts the project-wide overlay scrollbars while the calling component lives. */
export function useOverlayScrollbars(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const controller = initOverlayScrollbars();
    return () => controller.destroy();
  }, [enabled]);
}

function EmbeddedFeedbackOrb({
  bridge,
}: {
  bridge: UiBridge | null;
}) {
  useUiLocale();
  const [capturing, setCapturing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const capturingRef = useRef(false);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveBarLift = useSaveBarBottomLift(16, 12);
  const captureFn = bridge?.feedbackCaptureAndOpen;

  useEffect(() => {
    return () => {
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    };
  }, []);

  if (!captureFn) return null;

  const label = tr("shared.feedbackOrb.label", "提反馈");
  const title = capturing
    ? tr("shared.feedbackOrb.capturing", "正在截取当前页面…")
    : tr("shared.feedbackOrb.title", "一键截屏并提交问题反馈");

  const showFailure = (err: unknown) => {
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    setErrorText(
      formatVortexError(err) ||
        tr("shared.feedbackOrb.failed", "截屏打开反馈失败，请从书阁进入意见反馈页面。"),
    );
    errorTimerRef.current = setTimeout(() => setErrorText(null), 5000);
  };

  const handleClick = () => {
    if (capturingRef.current) return;
    capturingRef.current = true;
    setCapturing(true);
    setErrorText(null);
    void captureFn()
      .catch((err) => {
        showFailure(err);
      })
      .finally(() => {
        capturingRef.current = false;
        setCapturing(false);
      });
  };

  const wrapStyle = saveBarLift > 0
    ? ({ "--sp-feedback-orb-lift": `${saveBarLift}px` } as CSSProperties)
    : undefined;

  return (
    <div
      className="sp-feedback-orb-anchor"
      style={wrapStyle}
      data-save-bar-lift={saveBarLift > 0 ? String(saveBarLift) : undefined}
    >
      {errorText && (
        <div className="sp-feedback-orb-error" role="alert">
          <span>{errorText}</span>
          <button
            type="button"
            className="sp-feedback-orb-error-close"
            aria-label={tr("shared.close", "关闭")}
            onClick={() => setErrorText(null)}
          >
            ×
          </button>
        </div>
      )}
      <button
        type="button"
        className="sp-feedback-orb"
        data-action="feedback-orb-capture"
        title={title}
        aria-label={title}
        aria-busy={capturing || undefined}
        disabled={capturing}
        onClick={handleClick}
      >
        <svg
          className="sp-feedback-orb-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path d="M5 17.5 4.2 20.5l3.4-1.2H17a2.5 2.5 0 0 0 2.5-2.5V7A2.5 2.5 0 0 0 17 4.5H7A2.5 2.5 0 0 0 4.5 7v8c0 .95.2 1.8.5 2.5Z" />
          <path d="M9 10.2h6" />
          <path d="M9 13.8h3.8" />
        </svg>
        <span className="sp-feedback-orb-label">{label}</span>
      </button>
    </div>
  );
}

export function UiBridgeProvider({
  bridge,
  fallback,
  scrollbars = "overlay",
  children,
}: UiBridgeProviderProps) {
  useOverlayScrollbars(scrollbars === "overlay");
  const [preferences, setPreferencesState] = useState<UiPreferences>(
    readInitialPreferences,
  );
  const [preferencesReady, setPreferencesReady] = useState<boolean>(() => !bridge);
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;
  const appliedRef = useRef(false);

  const commit = useCallback((next: UiPreferences) => {
    if (appliedRef.current && uiPreferencesEqual(next, prefsRef.current)) return;
    appliedRef.current = true;
    applyUiPreferences(next);
    prefsRef.current = next;
    setPreferencesState(next);
  }, []);

  useEffect(() => {
    if (!bridge) {
      setPreferencesReady(true);
      return;
    }
    setPreferencesReady(false);
    let active = true;
    const sync = (next: UiPreferences) => {
      if (active) commit(next);
    };

    void bridge
      .getPreferences()
      .then(sync)
      .catch(() => undefined)
      .finally(() => {
        if (active) setPreferencesReady(true);
      });
    const unsubscribe = bridge.onPreferencesChange(sync);
    // Embedded pages hear when the shell hides them; theme.css pauses animations while hidden.
    const unsubscribeVisibility = bridge.onEvent("shell.visibility", (payload) => {
      if (!isBrowser()) return;
      const root = document.documentElement;
      if ((payload as { visible?: unknown } | null)?.visible === false) root.dataset.spViewHidden = "true";
      else delete root.dataset.spViewHidden;
    });
    // Aggregate modal & dirty keep-alive state and emit one initial handshake plus edge transitions.
    let releaseModal: (() => void) | null = null;
    const syncModalHold = () => {
      const open = dialogStack.size() > 0;
      if (open && !releaseModal) releaseModal = acquireKeepViewAlive("modal");
      else if (!open && releaseModal) {
        releaseModal();
        releaseModal = null;
      }
    };
    syncModalHold();
    const reportKeepAlive = bridge.setViewKeepAlive;
    let keepAliveSent = false;
    let lastKeepAlive = false;
    let lastModalOpen = false;
    let lastBlockingModalOpen = false;
    const flushKeepAlive = () => {
      syncModalHold();
      if (!reportKeepAlive) return;
      const snap = getKeepViewAliveSnapshot();
      const blockingModalOpen = dialogStack.size() > 0;
      const modalOpen = blockingModalOpen || dialogStack.overlayCount() > 0;
      if (
        keepAliveSent &&
        snap.keepAlive === lastKeepAlive &&
        modalOpen === lastModalOpen &&
        blockingModalOpen === lastBlockingModalOpen
      ) {
        return;
      }
      keepAliveSent = true;
      lastKeepAlive = snap.keepAlive;
      lastModalOpen = modalOpen;
      lastBlockingModalOpen = blockingModalOpen;
      void reportKeepAlive(snap.keepAlive, snap.reason, modalOpen, blockingModalOpen).catch(() => undefined);
    };
    flushKeepAlive();
    const unsubscribeKeepAlive = subscribeKeepViewAlive(flushKeepAlive);
    const unsubscribeDialog = dialogStack.subscribe(flushKeepAlive);
    return () => {
      active = false;
      unsubscribe();
      unsubscribeVisibility();
      unsubscribeKeepAlive();
      unsubscribeDialog();
      releaseModal?.();
    };
  }, [bridge, commit]);

  const setPreferences = useCallback(
    async (patch: Partial<UiPreferences>): Promise<UiPreferences> => {
      const next = bridge ? await bridge.setPreferences(patch) : { ...prefsRef.current, ...patch };
      commit(next);
      return next;
    },
    [bridge, commit],
  );

  const preferencesValue = useMemo<UiPreferencesContextValue>(
    () => ({ preferences, preferencesReady, setPreferences }),
    [preferences, preferencesReady, setPreferences],
  );

  const showEmbeddedOrb =
    isBrowser() &&
    detectHostSurface() === "embedded" &&
    typeof bridge?.feedbackCaptureAndOpen === "function" &&
    preferences.feedbackOrb !== false;

  return (
    <UiBridgeContext.Provider value={bridge}>
      <UiPreferencesContext.Provider value={preferencesValue}>
        {!bridge && fallback !== undefined ? fallback : children}
        {showEmbeddedOrb && <EmbeddedFeedbackOrb bridge={bridge} />}
      </UiPreferencesContext.Provider>
    </UiBridgeContext.Provider>
  );
}

const subscribeLocale = (onChange: () => void) => i18n.subscribe(() => onChange());
const getLocaleSnapshot = () => i18n.get();

export function useUiLocale(): string {
  return useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot);
}

export function useUiBridge(): UiBridge | null {
  return useContext(UiBridgeContext);
}

export function useUiPreferences(): {
  preferences: UiPreferences;
  preferencesReady: boolean;
  setPreferences: (patch: Partial<UiPreferences>) => Promise<UiPreferences>;
} {
  const { preferences, preferencesReady, setPreferences } = useContext(UiPreferencesContext);
  return { preferences, preferencesReady, setPreferences };
}

export function useUiEvent<T = unknown>(
  topic: string,
  listener: (payload: T) => void,
): void {
  const bridge = useUiBridge();
  const listenerRef = useRef(listener);
  listenerRef.current = listener;

  useEffect(() => {
    if (!bridge || !topic) return;
    return bridge.onEvent(topic, (payload) => {
      listenerRef.current(payload as T);
    });
  }, [bridge, topic]);
}

export function resolveViewportTier(width: number): ViewportTier {
  if (width < 640) return "mobile";
  if (width < 1024) return "tablet";
  return "desktop";
}

function readBrowserTier(): ViewportTier {
  if (!isBrowser()) return "desktop";
  return resolveViewportTier(window.innerWidth);
}

export function useViewportTier(): ViewportTier {
  const [tier, setTier] = useState<ViewportTier>(readBrowserTier);

  useEffect(() => {
    if (!isBrowser() || typeof window.matchMedia !== "function") return;
    const mobileQuery = window.matchMedia("(max-width: 639px)");
    const tabletQuery = window.matchMedia("(max-width: 1023px)");
    const update = () => {
      setTier(
        mobileQuery.matches ? "mobile" : tabletQuery.matches ? "tablet" : "desktop",
      );
    };
    update();
    mobileQuery.addEventListener?.("change", update);
    tabletQuery.addEventListener?.("change", update);
    return () => {
      mobileQuery.removeEventListener?.("change", update);
      tabletQuery.removeEventListener?.("change", update);
    };
  }, []);

  return tier;
}
