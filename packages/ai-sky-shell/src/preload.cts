import electron = require("electron");
import type { IpcRendererEvent } from "electron";
import type {
  DirectoryDialogOptions,
  EmbeddedViewBounds,
  FileDialogOptions,
  ShellCapturedViewImage,
  ShellEmbeddedViewMount,
  ShellHostBridge,
  ShellInvokeEnvelope,
  ShellCapabilities,
  UiPreferences,
} from "@hikoo-core/ai-law-contracts";

const { contextBridge, ipcRenderer } = electron;

const homeArgPrefix = "--hikoo-user-home=";
const homeDir = process.argv.find(argument => argument.startsWith(homeArgPrefix))?.slice(homeArgPrefix.length);
const hikooHomeArgPrefix = "--hikoo-home=";
const hikooHome = process.argv.find(argument => argument.startsWith(hikooHomeArgPrefix))?.slice(hikooHomeArgPrefix.length);
const platform = process.argv.find(argument => argument.startsWith("--hikoo-platform="))?.slice("--hikoo-platform=".length);
const nodeId = process.argv.find(argument => argument.startsWith("--hikoo-node-id="))?.slice("--hikoo-node-id=".length);
const initialPrefsPrefix = "--hikoo-initial-prefs=";
const initialPrefsArg = process.argv.find(argument => argument.startsWith(initialPrefsPrefix));
if (initialPrefsArg) {
  try {
    const { frame, theme, density, appVersion } = JSON.parse(initialPrefsArg.slice(initialPrefsPrefix.length));
    if ((frame === "book" || frame === "borderless") && (theme === "day" || theme === "night") &&
        (density === "compact" || density === "comfortable")) {
      const version = typeof appVersion === "string" && appVersion.trim() ? appVersion.trim() : undefined;
      contextBridge.exposeInMainWorld(
        "__hikooInitialPrefs",
        Object.freeze({ frame, theme, density, ...(version ? { appVersion: version } : {}) }),
      );
    }
  } catch { /* The document's static defaults cover malformed startup preferences. */ }
}

// Keep IPC names inline so this sandboxed preload has zero non-electron runtime requires.
const BRIDGE_GLOBAL = "__vortexShell";
const CH_INVOKE = "vortex:invoke";
const CH_EVENT = "vortex:event";
const CH_PREFS_GET = "vortex:prefs:get";
const CH_PREFS_SET = "vortex:prefs:set";
const CH_PREFS_CHANGED = "vortex:prefs:changed";
const CH_ZOOM_COMMAND = "vortex:zoom:command";
const CH_DIALOG_DIRECTORY = "vortex:dialog:directory";
const CH_DIALOG_DIRECTORY_TARGET = "vortex:dialog:directoryTarget";
const CH_DIALOG_FILE = "vortex:dialog:file";
const CH_OPEN_EXTERNAL = "vortex:shell:openExternal";
const CH_CAPTURE_PAGE = "vortex:shell:capturePage";
const CH_FEEDBACK_CAPTURE_AND_OPEN = "vortex:feedback:captureAndOpen";
const FEEDBACK_PREFILL_EVENT = "feedback.prefill";
const CH_VIEW_MOUNT = "vortex:view:mount";
const CH_VIEW_KEEP_ALIVE = "vortex:view:keepAlive";
const CH_VIEW_BOUNDS = "vortex:view:bounds";
const CH_VIEW_SHOW = "vortex:view:show";
const CH_VIEW_HIDE = "vortex:view:hide";
const CH_VIEW_DISPOSE = "vortex:view:dispose";
const CH_VIEW_CAPTURE = "vortex:view:capture";

type EventListener = (payload: unknown) => void;
const eventListeners = new Map<string, Set<EventListener>>();
const pendingEvents = new Map<string, unknown>();
const stickyEvents = new Map<string, unknown>();

function mirrorShellVisibility(payload: unknown): void {
  const visible = (payload as { visible?: unknown } | null)?.visible;
  if (typeof visible !== "boolean") return;
  const doc = (globalThis as { document?: { documentElement?: { dataset?: Record<string, string> } } }).document;
  const dataset = doc?.documentElement?.dataset;
  if (dataset) dataset.spViewHidden = visible ? "false" : "true";
}

ipcRenderer.on(CH_EVENT, (_event: IpcRendererEvent, topic: string, payload: unknown) => {
  if (topic === "shell.runtime.changed") stickyEvents.set(topic, payload);
  if (topic === "shell.visibility") {
    stickyEvents.set(topic, payload);
    mirrorShellVisibility(payload);
  }
  const listeners = eventListeners.get(topic);
  if (listeners?.size) {
    pendingEvents.delete(topic);
    for (const listener of [...listeners]) {
      // One failing page handler must not stop the others from seeing the same event.
      try { listener(payload); } catch (error) { console.error(`[shell] "${topic}" listener failed:`, error); }
    }
  } else if (topic === "shell.focus" || topic === "shell.section" || topic === "shell.navigate" ||
      topic === "shell.sound.cue" || topic === FEEDBACK_PREFILL_EVENT) {
    pendingEvents.set(topic, payload);
  }
});

function unwrap<TResult>(envelope: ShellInvokeEnvelope<TResult>, method: string): TResult {
  if (envelope?.ok) return envelope.result as TResult;
  const error = new Error(envelope?.error?.message || `Shell call failed: ${method}`) as Error & {
    code?: string;
    details?: Record<string, unknown>;
  };
  error.code = envelope?.error?.code ?? "INTERNAL";
  if (envelope?.error?.details !== undefined) error.details = envelope.error.details;
  throw error;
}

function setPreferencesEnvelope(patch: Partial<UiPreferences>): Promise<ShellInvokeEnvelope<UiPreferences>> {
  return ipcRenderer.invoke(CH_PREFS_SET, patch ?? {}) as Promise<ShellInvokeEnvelope<UiPreferences>>;
}

const bridge: ShellHostBridge = {
  setViewKeepAlive(keepAlive: boolean, reason?: string, modalOpen?: boolean, blockingModalOpen?: boolean): Promise<void> {
    return ipcRenderer.invoke(
      CH_VIEW_KEEP_ALIVE,
      Boolean(keepAlive),
      reason,
      Boolean(modalOpen),
      typeof blockingModalOpen === "boolean" ? blockingModalOpen : undefined,
    ) as Promise<void>;
  },
  platform: platform ?? process.platform,
  ...(homeDir && { homeDir }),
  ...(hikooHome && { hikooHome }),
  ...(nodeId && { nodeId }),
  async getShellCapabilities(): Promise<ShellCapabilities> {
    return unwrap(await ipcRenderer.invoke(CH_INVOKE, "shell.runtime.getCapabilities", {}), "shell.runtime.getCapabilities");
  },
  resolveAssetUrl(url: string): string {
    return url.startsWith("avatar://") ? "vortex://avatars/" + url.slice("avatar://".length) : url;
  },

  invokeEnvelope<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<ShellInvokeEnvelope<TResult>> {
    return ipcRenderer.invoke(
      CH_INVOKE,
      method,
      params ?? {},
    ) as Promise<ShellInvokeEnvelope<TResult>>;
  },

  async invoke<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult> {
    const envelope = (await ipcRenderer.invoke(
      CH_INVOKE,
      method,
      params ?? {},
    )) as ShellInvokeEnvelope<TResult>;
    return unwrap(envelope, method);
  },

  onEvent(topic: string, listener: EventListener): () => void {
    const listeners = eventListeners.get(topic) ?? new Set<EventListener>();
    eventListeners.set(topic, listeners);
    const handler = (payload: unknown) => listener(payload);
    listeners.add(handler);
    if (stickyEvents.has(topic)) {
      queueMicrotask(() => {
        if (!listeners.has(handler) || !stickyEvents.has(topic)) return;
        handler(stickyEvents.get(topic));
      });
    } else if (pendingEvents.has(topic)) {
      queueMicrotask(() => {
        if (!listeners.has(handler) || !pendingEvents.has(topic)) return;
        const payload = pendingEvents.get(topic);
        pendingEvents.delete(topic);
        handler(payload);
      });
    }
    return () => {
      listeners.delete(handler);
      if (!listeners.size && eventListeners.get(topic) === listeners) eventListeners.delete(topic);
    };
  },

  getPreferences(): Promise<UiPreferences> {
    return ipcRenderer.invoke(CH_PREFS_GET) as Promise<UiPreferences>;
  },

  async setPreferences(patch: Partial<UiPreferences>): Promise<UiPreferences> {
    return unwrap(await setPreferencesEnvelope(patch), CH_PREFS_SET);
  },
  setPreferencesEnvelope,

  onPreferencesChange(listener: (prefs: UiPreferences) => void): () => void {
    const handler = (_event: IpcRendererEvent, prefs: UiPreferences) => {
      listener(prefs);
    };
    ipcRenderer.on(CH_PREFS_CHANGED, handler);
    return () => ipcRenderer.removeListener(CH_PREFS_CHANGED, handler);
  },

  chooseDirectory(options?: DirectoryDialogOptions): Promise<string | null> {
    return ipcRenderer.invoke(CH_DIALOG_DIRECTORY, options ?? {}) as Promise<string | null>;
  },

  chooseDirectoryTarget(options?: DirectoryDialogOptions): Promise<{
    path: string;
    dev: string;
    ino: string;
    parentDev: string;
    parentIno: string;
  } | null> {
    return ipcRenderer.invoke(CH_DIALOG_DIRECTORY_TARGET, options ?? {}) as Promise<{
      path: string;
      dev: string;
      ino: string;
      parentDev: string;
      parentIno: string;
    } | null>;
  },

  chooseFile(options?: FileDialogOptions): Promise<string[] | null> {
    return ipcRenderer.invoke(CH_DIALOG_FILE, options ?? {}) as Promise<string[] | null>;
  },

  openExternal(target: string): Promise<void> {
    return ipcRenderer.invoke(CH_OPEN_EXTERNAL, target) as Promise<void>;
  },

  capturePage(rect?: EmbeddedViewBounds): Promise<ShellCapturedViewImage | null> {
    return ipcRenderer.invoke(CH_CAPTURE_PAGE, rect) as Promise<ShellCapturedViewImage | null>;
  },

  feedbackCaptureAndOpen(originPageId?: string): Promise<boolean> {
    return ipcRenderer.invoke(CH_FEEDBACK_CAPTURE_AND_OPEN, originPageId) as Promise<boolean>;
  },

  views: Object.freeze({
    mount(options: ShellEmbeddedViewMount): Promise<{ id: string; url: string }> {
      return ipcRenderer.invoke(CH_VIEW_MOUNT, options) as Promise<{ id: string; url: string }>;
    },
    setBounds(id: string, bounds: EmbeddedViewBounds): Promise<void> {
      return ipcRenderer.invoke(CH_VIEW_BOUNDS, id, bounds) as Promise<void>;
    },
    show(id: string): Promise<void> {
      return ipcRenderer.invoke(CH_VIEW_SHOW, id) as Promise<void>;
    },
    hide(id: string): Promise<void> {
      return ipcRenderer.invoke(CH_VIEW_HIDE, id) as Promise<void>;
    },
    dispose(id: string): Promise<void> {
      return ipcRenderer.invoke(CH_VIEW_DISPOSE, id) as Promise<void>;
    },
    capture(id: string): Promise<ShellCapturedViewImage | null> {
      return ipcRenderer.invoke(CH_VIEW_CAPTURE, id) as Promise<ShellCapturedViewImage | null>;
    },
  }),
};

type ZoomShortcutEvent = {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
  composedPath?: () => unknown[];
  preventDefault?: () => void;
  stopPropagation?: () => void;
};

function zoomShortcutAction(event: ZoomShortcutEvent): "in" | "out" | "reset" | null {
  const isMac = process.platform === "darwin";
  const modifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier || event.altKey || event.isComposing) return null;
  if (event.code === "Equal" || event.code === "NumpadAdd" || event.key === "=" || event.key === "+") return "in";
  if (event.code === "Minus" || event.code === "NumpadSubtract" || event.key === "-" || event.key === "_") return "out";
  if (event.code === "Digit0" || event.code === "Numpad0" || event.key === "0") return "reset";
  return null;
}

function isTerminalShortcutEvent(event: ZoomShortcutEvent): boolean {
  const nodes = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
  return nodes.some((node) => {
    const classList = (node as { classList?: { contains?: (name: string) => boolean } } | null)?.classList;
    return Boolean(classList && typeof classList.contains === "function" && classList.contains("xterm"));
  });
}

// Global desktop zoom shortcuts. The built-in terminal owns these chords for its own font size, so
// events originating inside xterm (or already handled by the page) are left untouched.
const keyboardTarget = globalThis as unknown as {
  addEventListener?: (type: string, listener: (event: ZoomShortcutEvent) => void) => void;
};
keyboardTarget.addEventListener?.("keydown", (event) => {
  if (event.defaultPrevented) return;
  const action = zoomShortcutAction(event);
  if (!action || isTerminalShortcutEvent(event)) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  void ipcRenderer.invoke(CH_ZOOM_COMMAND, action).catch(() => undefined);
});

contextBridge.exposeInMainWorld(BRIDGE_GLOBAL, Object.freeze(bridge));
