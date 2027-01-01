import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  DEFAULT_CHAT_IMAGE_LIMIT,
  normalizeAiContextBadgeIcon,
  SHELL_MOBILE_DETAIL_CHANGED_EVENT,
  SHELL_NODE_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  uiPreferencesEqual,
  VORTEX_BRIDGE_GLOBAL,
  type RuntimeTargetSnapshot,
  type ShellCapabilities,
  type ShellHostBridge,
  type ShellInvokeEnvelope,
  type ShellNodeEvent,
  type ShellRuntimeChanged,
  type UiBridge,
  type UiPreferences,
  type ViewportTier,
} from "@hikoo-core/ai-law-contracts";
import { isBrowser } from "../html.js";
import { i18n } from "../i18n.js";
import { initOverlayScrollbars } from "../overlay-scrollbars.js";
import { sound } from "../sound.js";
import { applyUiPreferences, density, motion, theme } from "../theme.js";
import { dialogStack } from "./dialog-stack.js";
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

export const DEFAULT_SHELL_CAPABILITIES: ShellCapabilities = Object.freeze({
  container: "electron",
  runtimeLocation: "local",
  nativeFileDialog: true,
  nativeDirectoryTarget: true,
  nativeWindowControls: true,
  nativePreviewView: true,
  powerSaveBlocker: true,
});

function inferFallbackCapabilities(bridge: UiBridge | null): ShellCapabilities {
  if (!bridge) {
    return Object.freeze({
      container: "web",
      runtimeLocation: "remote",
      nativeFileDialog: false,
      nativeDirectoryTarget: false,
      nativeWindowControls: false,
      nativePreviewView: false,
      powerSaveBlocker: false,
    });
  }
  const isRemote = Boolean(bridge.nodeId && bridge.nodeId !== "local");
  return Object.freeze({
    container: isRemote ? "web" : "electron",
    runtimeLocation: isRemote ? "remote" : "local",
    nativeFileDialog: !isRemote,
    nativeDirectoryTarget: !isRemote && typeof bridge.chooseDirectoryTarget === "function",
    nativeWindowControls: !isRemote,
    nativePreviewView: !isRemote,
    powerSaveBlocker: !isRemote,
  });
}

function shellCapabilitiesEqual(a: ShellCapabilities, b: ShellCapabilities): boolean {
  return (
    a.container === b.container &&
    a.runtimeLocation === b.runtimeLocation &&
    a.nativeFileDialog === b.nativeFileDialog &&
    a.nativeDirectoryTarget === b.nativeDirectoryTarget &&
    a.nativeWindowControls === b.nativeWindowControls &&
    a.nativePreviewView === b.nativePreviewView &&
    a.powerSaveBlocker === b.powerSaveBlocker
  );
}

interface RuntimeBridgeIdentity {
  readonly hostId?: string;
  readonly platform?: string;
  readonly homeDir?: string;
  readonly hikooHome?: string;
}

function runtimeIdentityEqual(
  a: RuntimeBridgeIdentity | null,
  b: RuntimeBridgeIdentity | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.hostId === b.hostId &&
    a.platform === b.platform &&
    a.homeDir === b.homeDir &&
    a.hikooHome === b.hikooHome
  );
}

// Separate contexts so components that only need the bridge or capabilities do not re-render
// when a preference changes.
const UiBridgeContext = createContext<UiBridge | null>(null);
const ShellCapabilitiesContext = createContext<ShellCapabilities>(DEFAULT_SHELL_CAPABILITIES);
const OperatorPlatformContext = createContext<string | undefined>(undefined);
const ActiveRuntimeNodeIdContext = createContext<{ readonly current: string } | null>(null);
const UiPreferencesContext = createContext<UiPreferencesContextValue>({
  preferences: readInitialPreferences(),
  preferencesReady: true,
  setPreferences: async (patch) => ({ ...readInitialPreferences(), ...patch }),
});

/**
 * Detects the operator's physical OS platform for local keyboard shortcut display/matching.
 * Real browsers / Electron renderers read `navigator` first so remote host `bridge.platform`
 * never overrides the operator's keyboard; headless/jsdom unit tests fall back cleanly to
 * the originating operator platform (`fallbackPlatform`).
 */
export function detectOperatorPlatform(fallbackPlatform?: string): string | undefined {
  if (typeof navigator !== "undefined") {
    const ua = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
    const navPlatform = typeof navigator.platform === "string" ? navigator.platform : "";
    const isSyntheticEnv = /jsdom|node\.js/i.test(ua);
    if (!isSyntheticEnv) {
      const hint = `${navPlatform} ${ua}`.trim();
      if (hint) {
        if (/Mac|iPhone|iPad|iPod/i.test(hint)) return "darwin";
        if (/Win/i.test(hint)) return "win32";
        if (/Android/i.test(hint)) return "android";
        if (/Linux|X11/i.test(hint)) return "linux";
      }
    }
  }
  return fallbackPlatform;
}

export function isOperatorMacPlatform(fallbackPlatform?: string): boolean {
  const platform = detectOperatorPlatform(fallbackPlatform);
  if (platform) return platform === "darwin";
  if (typeof navigator !== "undefined") {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
}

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
    ...(typeof raw.nativePreviewView === "boolean" ? { nativePreviewView: raw.nativePreviewView } : {}),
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
    ...(typeof raw.getShellCapabilities === "function"
      ? { getShellCapabilities: () => raw.getShellCapabilities!() }
      : {}),
    ...(typeof raw.resolveAssetUrl === "function"
      ? { resolveAssetUrl: (url: string) => raw.resolveAssetUrl!(url) }
      : {}),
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
    ...(typeof raw.registerBackHandler === "function"
      ? {
          registerBackHandler: (handler, options) =>
            raw.registerBackHandler!(handler, options),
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
  const [capabilities, setCapabilities] = useState<ShellCapabilities>(() =>
    inferFallbackCapabilities(bridge),
  );
  const [runtimeIdentity, setRuntimeIdentity] = useState<RuntimeBridgeIdentity | null>(null);
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;
  const appliedRef = useRef(false);
  const prefSyncSeqRef = useRef(0);
  const activeNodeIdRef = useRef<string>(bridge?.nodeId ?? "local");
  if (!runtimeIdentity?.hostId) {
    activeNodeIdRef.current = bridge?.nodeId ?? "local";
  }

  const commit = useCallback((next: UiPreferences) => {
    if (appliedRef.current && uiPreferencesEqual(next, prefsRef.current)) return;
    appliedRef.current = true;
    applyUiPreferences(next);
    prefsRef.current = next;
    setPreferencesState(next);
  }, []);

  useEffect(() => {
    prefSyncSeqRef.current += 1;
    activeNodeIdRef.current = bridge?.nodeId ?? "local";
    const fallbackCaps = inferFallbackCapabilities(bridge);
    setCapabilities((prev) => (shellCapabilitiesEqual(prev, fallbackCaps) ? prev : fallbackCaps));
    setRuntimeIdentity((prev) => (prev === null ? prev : null));
    if (!bridge) {
      setPreferencesReady(true);
      return;
    }
    setPreferencesReady(false);
    let active = true;
    const sync = (next: UiPreferences) => {
      if (!active) return;
      prefSyncSeqRef.current += 1;
      commit(next);
    };

    void bridge
      .getPreferences()
      .then(sync)
      .catch(() => undefined)
      .finally(() => {
        if (active) setPreferencesReady(true);
      });
    if (typeof bridge.getShellCapabilities === "function") {
      void bridge
        .getShellCapabilities()
        .then((caps) => {
          if (active && caps && typeof caps === "object") {
            setCapabilities((prev) => (shellCapabilitiesEqual(prev, caps) ? prev : caps));
          }
        })
        .catch(() => undefined);
    }
    if (isBrowser()) {
      const initPrefs = (window as unknown as Record<string, unknown>).__hikooInitialPrefs as
        | { mobileShell?: unknown }
        | undefined;
      if (capabilities.container === "capacitor" || initPrefs?.mobileShell === true) {
        document.documentElement.dataset.spMobileShell = "true";
      }
    }
    const unsubscribeRuntime = bridge.onEvent(SHELL_RUNTIME_CHANGED_EVENT, (payload) => {
      if (!active || !payload || typeof payload !== "object") return;
      const ev = payload as Partial<ShellRuntimeChanged>;
      if (ev.capabilities && typeof ev.capabilities === "object") {
        const nextCaps = ev.capabilities;
        if (isBrowser() && nextCaps.container === "capacitor") {
          document.documentElement.dataset.spMobileShell = "true";
        }
        setCapabilities((prev) => (shellCapabilitiesEqual(prev, nextCaps) ? prev : nextCaps));
      }
      if (ev.activeTarget && typeof ev.activeTarget === "object") {
        const nextIdentity: RuntimeBridgeIdentity = {
          hostId: ev.activeTarget.hostId,
          platform: ev.activeTarget.platform,
          homeDir: ev.activeTarget.homeDir,
          hikooHome: ev.activeTarget.hikooHome,
        };
        if (nextIdentity.hostId && nextIdentity.hostId !== activeNodeIdRef.current) {
          activeNodeIdRef.current = nextIdentity.hostId;
          prefSyncSeqRef.current += 1;
        }
        setRuntimeIdentity((prev) => (runtimeIdentityEqual(prev, nextIdentity) ? prev : nextIdentity));
      }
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
      unsubscribeRuntime();
      unsubscribeVisibility();
      unsubscribeKeepAlive();
      unsubscribeDialog();
      releaseModal?.();
    };
  }, [bridge, commit]);

  const stripDialogs = Boolean(
    bridge &&
      !capabilities.nativeFileDialog &&
      (bridge.chooseDirectory !== undefined || bridge.chooseFile !== undefined),
  );
  const stripDirTarget = Boolean(
    bridge &&
      (!capabilities.nativeFileDialog || !capabilities.nativeDirectoryTarget) &&
      bridge.chooseDirectoryTarget !== undefined,
  );
  const targetPlatform = runtimeIdentity?.platform ?? bridge?.platform;
  const targetHomeDir = runtimeIdentity ? runtimeIdentity.homeDir : bridge?.homeDir;
  const targetHikooHome = runtimeIdentity ? runtimeIdentity.hikooHome : bridge?.hikooHome;
  const targetNodeId = runtimeIdentity?.hostId ?? bridge?.nodeId;

  const effectiveBridge = useMemo<UiBridge | null>(() => {
    if (!bridge) return null;
    const unchanged =
      !stripDialogs &&
      !stripDirTarget &&
      targetPlatform === bridge.platform &&
      targetHomeDir === bridge.homeDir &&
      targetHikooHome === bridge.hikooHome &&
      targetNodeId === bridge.nodeId;
    if (unchanged) return bridge;

    const adapted: UiBridge = {
      ...bridge,
      ...(targetPlatform ? { platform: targetPlatform } : {}),
      ...(targetHomeDir ? { homeDir: targetHomeDir } : { homeDir: undefined }),
      ...(targetHikooHome ? { hikooHome: targetHikooHome } : { hikooHome: undefined }),
      ...(targetNodeId ? { nodeId: targetNodeId } : {}),
      ...(stripDialogs ? { chooseDirectory: undefined, chooseFile: undefined } : {}),
      ...(stripDirTarget ? { chooseDirectoryTarget: undefined } : {}),
    };
    return Object.freeze(adapted);
  }, [
    bridge,
    stripDialogs,
    stripDirTarget,
    targetPlatform,
    targetHomeDir,
    targetHikooHome,
    targetNodeId,
  ]);

  const setPreferences = useCallback(
    async (patch: Partial<UiPreferences>): Promise<UiPreferences> => {
      const startSeq = prefSyncSeqRef.current;
      const next = bridge ? await bridge.setPreferences(patch) : { ...prefsRef.current, ...patch };
      if (prefSyncSeqRef.current === startSeq) {
        commit(next);
        return next;
      }
      return prefsRef.current;
    },
    [bridge, commit],
  );

  const preferencesValue = useMemo<UiPreferencesContextValue>(
    () => ({ preferences, preferencesReady, setPreferences }),
    [preferences, preferencesReady, setPreferences],
  );

  const operatorPlatform = useMemo(
    () => detectOperatorPlatform(bridge?.platform),
    [bridge?.platform],
  );

  return (
    <OperatorPlatformContext.Provider value={operatorPlatform}>
      <ActiveRuntimeNodeIdContext.Provider value={activeNodeIdRef}>
        <UiBridgeContext.Provider value={effectiveBridge}>
          <ShellCapabilitiesContext.Provider value={capabilities}>
            <UiPreferencesContext.Provider value={preferencesValue}>
              {!bridge && fallback !== undefined ? fallback : children}
            </UiPreferencesContext.Provider>
          </ShellCapabilitiesContext.Provider>
        </UiBridgeContext.Provider>
      </ActiveRuntimeNodeIdContext.Provider>
    </OperatorPlatformContext.Provider>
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

export function useOperatorPlatform(): string | undefined {
  const ctxPlatform = useContext(OperatorPlatformContext);
  const bridge = useContext(UiBridgeContext);
  return detectOperatorPlatform(ctxPlatform ?? bridge?.platform);
}

export function useOperatorIsMac(): boolean {
  const ctxPlatform = useContext(OperatorPlatformContext);
  const bridge = useContext(UiBridgeContext);
  return isOperatorMacPlatform(ctxPlatform ?? bridge?.platform);
}

export function useActiveRuntimeNodeIdRef(): { readonly current: string } | null {
  return useContext(ActiveRuntimeNodeIdContext);
}

export function useShellCapabilities(): ShellCapabilities {
  return useContext(ShellCapabilitiesContext);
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

function isShellHostPassthroughMethod(method: string): boolean {
  return (
    method === "shell.navigate" ||
    method === "shell.focusTerminal" ||
    method === "shell.node.invoke" ||
    method === "shell.setBookmarkPage" ||
    method === "shell.setMainSection" ||
    method === "shell.setMobileDetailState" ||
    method === "shell.dispatchFocus" ||
    method === "shell.syncHostContext" ||
    method.startsWith("shell.runtime.") ||
    method.startsWith("shell.overlay.") ||
    method.startsWith("shell.feedback.")
  );
}

function isShellHostPassthroughTopic(topic: string): boolean {
  return (
    topic === SHELL_RUNTIME_CHANGED_EVENT ||
    topic === SHELL_NODE_EVENT ||
    topic === SHELL_MOBILE_DETAIL_CHANGED_EVENT ||
    topic === "shell.visibility" ||
    topic === "shell.focus" ||
    topic === "shell.section" ||
    topic === "shell.navigate" ||
    topic === "shell.overlay.state"
  );
}

function resolveScopedAssetUrl(baseBridge: UiBridge, nodeId: string, rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  const trimmed = rawUrl.trim();
  let avatarFile: string | null = null;
  if (trimmed.startsWith("avatar://")) {
    avatarFile = trimmed.slice("avatar://".length);
  } else if (trimmed.startsWith("vortex://avatars/")) {
    try {
      const parsed = new URL(trimmed);
      avatarFile = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    } catch {
      avatarFile = null;
    }
  }
  if (avatarFile && !avatarFile.includes("..") && !/[\\/\x00]/.test(avatarFile)) {
    const tagged = `vortex://avatars/${encodeURIComponent(avatarFile)}?nodeId=${encodeURIComponent(nodeId)}`;
    return typeof baseBridge.resolveAssetUrl === "function" ? baseBridge.resolveAssetUrl(tagged) : tagged;
  }
  return typeof baseBridge.resolveAssetUrl === "function" ? baseBridge.resolveAssetUrl(rawUrl) : rawUrl;
}

export function createNodeScopedBridge(
  baseBridge: UiBridge,
  target: RuntimeTargetSnapshot,
  baseCapabilities?: ShellCapabilities,
): { bridge: UiBridge; capabilities: ShellCapabilities } {
  const parentCaps = baseCapabilities ?? inferFallbackCapabilities(baseBridge);
  const isRemote = target.kind === "remote";
  const capabilities: ShellCapabilities = Object.freeze({
    ...parentCaps,
    runtimeLocation: isRemote ? "remote" : "local",
    nativeFileDialog: isRemote ? false : parentCaps.nativeFileDialog,
    nativeDirectoryTarget: isRemote ? false : parentCaps.nativeDirectoryTarget,
    nativePreviewView: isRemote ? false : parentCaps.nativePreviewView,
    powerSaveBlocker: isRemote ? false : parentCaps.powerSaveBlocker,
  });

  const scoped: UiBridge = {
    ...baseBridge,
    platform: target.platform || baseBridge.platform,
    nodeId: target.hostId,
    homeDir: target.homeDir,
    hikooHome: target.hikooHome,
    getShellCapabilities: async () => capabilities,
    resolveAssetUrl: (url: string) => resolveScopedAssetUrl(baseBridge, target.hostId, url),
    invoke: <TResult = unknown>(method: string, params?: Record<string, unknown>) => {
      if (isShellHostPassthroughMethod(method)) {
        return baseBridge.invoke<TResult>(method, params);
      }
      return baseBridge.invoke<TResult>("shell.node.invoke", {
        nodeId: target.hostId,
        method,
        params: params ?? {},
      });
    },
    onEvent: (topic, listener) => {
      if (isShellHostPassthroughTopic(topic)) {
        return baseBridge.onEvent(topic, listener);
      }
      return baseBridge.onEvent(SHELL_NODE_EVENT, (raw) => {
        if (!raw || typeof raw !== "object") return;
        const ev = raw as Partial<ShellNodeEvent>;
        if (ev.nodeId !== target.hostId || ev.topic !== topic) return;
        listener(ev.payload);
      });
    },
    ...(!capabilities.nativeFileDialog ? { chooseDirectory: undefined, chooseFile: undefined } : {}),
    ...(!capabilities.nativeFileDialog || !capabilities.nativeDirectoryTarget
      ? { chooseDirectoryTarget: undefined }
      : {}),
  };

  return { bridge: Object.freeze(scoped), capabilities };
}

export interface NodeScopedBridgeProviderProps {
  baseBridge?: UiBridge | null;
  target: RuntimeTargetSnapshot;
  children: ReactNode;
}

/**
 * Isolates a multi-node detail subtree to a single runtime node:
 * routes all business RPCs through `shell.node.invoke`, filters events strictly
 * from `shell.node.event` by `target.hostId`, scopes avatar URLs with `?nodeId=`,
 * and degrades local-only desktop capabilities when targeting a remote node.
 */
export function NodeScopedBridgeProvider({
  baseBridge,
  target,
  children,
}: NodeScopedBridgeProviderProps) {
  const parentBridge = useUiBridge();
  const parentCaps = useShellCapabilities();
  const effectiveBase = baseBridge ?? parentBridge;

  const scoped = useMemo(() => {
    if (!effectiveBase) return null;
    return createNodeScopedBridge(effectiveBase, target, parentCaps);
  }, [
    effectiveBase,
    target.hostId,
    target.kind,
    target.hostAlias,
    target.platform,
    target.homeDir,
    target.hikooHome,
    parentCaps,
  ]);

  if (!scoped) return <>{children}</>;

  return (
    <UiBridgeContext.Provider value={scoped.bridge}>
      <ShellCapabilitiesContext.Provider value={scoped.capabilities}>
        {children}
      </ShellCapabilitiesContext.Provider>
    </UiBridgeContext.Provider>
  );
}

export const MOBILE_COMPACT_MAX_WIDTH = 768;
export const MOBILE_COMPACT_LANDSCAPE_MAX_HEIGHT = 540;
export const MOBILE_COMPACT_LANDSCAPE_MAX_WIDTH = 1024;

export function isMobileCompactViewport(
  width: number,
  height: number = Infinity,
  isMobileShell = false,
): boolean {
  if (width <= MOBILE_COMPACT_MAX_WIDTH) return true;
  if (
    height <= MOBILE_COMPACT_LANDSCAPE_MAX_HEIGHT &&
    (width <= MOBILE_COMPACT_LANDSCAPE_MAX_WIDTH || Boolean(isMobileShell))
  ) {
    return true;
  }
  return false;
}

export function resolveViewportTier(
  width: number,
  height: number = Infinity,
  isMobileShell = false,
): ViewportTier {
  if (isMobileCompactViewport(width, height, isMobileShell)) return "mobile";
  if (width < 1024) return "tablet";
  return "desktop";
}

function isBrowserMobileShell(container?: string): boolean {
  if (container === "capacitor") return true;
  if (!isBrowser()) return false;
  if (document.documentElement.dataset.spMobileShell === "true") return true;
  const initPrefs = (window as unknown as Record<string, unknown>).__hikooInitialPrefs as
    | { mobileShell?: unknown }
    | undefined;
  return initPrefs?.mobileShell === true;
}

function readBrowserTier(isMobileShell: boolean): ViewportTier {
  if (!isBrowser()) return "desktop";
  const width = typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const height = typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : Infinity;
  return resolveViewportTier(width, height, isMobileShell);
}

export function useViewportTier(): ViewportTier {
  const { container } = useShellCapabilities();
  const isMobileShell = isBrowserMobileShell(container);
  const [tier, setTier] = useState<ViewportTier>(() => readBrowserTier(isMobileShell));
  const useSyncEffect = isBrowser() ? useLayoutEffect : useEffect;

  useSyncEffect(() => {
    if (!isBrowser()) return;
    if (isMobileShell) {
      document.documentElement.dataset.spMobileShell = "true";
    }
    const update = () => {
      const next = readBrowserTier(isMobileShell);
      document.documentElement.dataset.spViewport = next;
      setTier((prev) => (prev === next ? prev : next));
    };
    update();
    const queries =
      typeof window.matchMedia === "function"
        ? [
            window.matchMedia("(max-width: 768px)"),
            window.matchMedia("(max-height: 540px) and (max-width: 1024px)"),
            window.matchMedia("(max-height: 540px)"),
            window.matchMedia("(max-width: 1023px)"),
          ]
        : [];
    for (const mq of queries) mq.addEventListener?.("change", update);
    window.addEventListener?.("resize", update);
    document.addEventListener?.("visibilitychange", update);
    const ro =
      typeof ResizeObserver === "function" && document.documentElement
        ? new ResizeObserver(update)
        : null;
    ro?.observe(document.documentElement);
    return () => {
      for (const mq of queries) mq.removeEventListener?.("change", update);
      window.removeEventListener?.("resize", update);
      document.removeEventListener?.("visibilitychange", update);
      ro?.disconnect();
    };
  }, [isMobileShell]);

  return tier;
}
