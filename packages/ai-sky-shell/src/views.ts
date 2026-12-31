import type { BrowserWindow, NativeImage, WebContentsView } from "electron";
import {
  callerKey,
  CORE_QUOTA_CHANGED_EVENT,
  forbidden,
  invalidArgument,
  isOfficialPluginId,
  isVortexError,
  NOTIFICATIONS_CHANGED_EVENT,
  WORKSPACE_SERVICES_CHANGED_EVENT,
  unavailable,
  type EmbeddedViewBounds,
  type ShellCapturedViewImage,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { guardNavigation, sameDocument } from "./ipc.js";
import { capturePageWithTimeout, createCaptureGate, sharedCaptureGate, type CaptureGate } from "./capture-image.js";
import { SKY_IPC } from "./channels.js";
import { settleWithin } from "./settle.js";
import { applyZoomFactor, normalizeZoomFactor, scaleBoundsToDip } from "./zoom.js";

export interface EmbeddedViewFactory {
  createView(options: { preloadPath: string; partition: string; official: boolean; zoomFactor: number }): WebContentsView;
}

export interface MountEmbeddedViewOptions {
  id: string;
  url: string;
  /** Optional plugin ID that scopes IPC calls from this embedded view strictly to that plugin. */
  pluginId?: string;
  bounds?: EmbeddedViewBounds;
  visible?: boolean;
}

/** Longest a plugin page may take to bind and load before the mount fails with a retryable error. */
export const MOUNT_TIMEOUT_MS = 15_000;
const MAIN_APP_VIEW_ID = "plugin-hikoo-as-ai-has-written";
export const GATEWAY_QUOTA_CHANGED_EVENT = "hikoo.gate-of-ai.quota.changed";

export function canReceiveGatewayQuota(ownerCallerId: string | undefined, pluginId: string | undefined, standalone = false): boolean {
  return ownerCallerId === "plugin:hikoo.gate-of-ai" &&
    ((!standalone && !pluginId) || pluginId === "hikoo.gate-of-ai" || pluginId === "hikoo.as-ai-has-written");
}

export type ShellOverlayLayer =
  | "terminal-drawer"
  | "evaluation-drawer"
  | "market-publish-drawer"
  | "notification-center"
  | "quick-feedback";

export const SHELL_OVERLAY_ORDER: readonly ShellOverlayLayer[] = Object.freeze([
  "terminal-drawer",
  "evaluation-drawer",
  "market-publish-drawer",
  "notification-center",
  "quick-feedback",
]);

export type EmbeddedViewEvent =
  | { state: "gone"; reason: string; exitCode?: number }
  | { state: "unresponsive" }
  | { state: "responsive" }
  | { state: "reclaimed"; idleMs: number; hash?: string };

export interface EmbeddedPluginUiHealthEvent {
  id: string;
  pluginId: string;
  mountKey?: string;
  healthy: boolean;
  reason: "mounting" | "loaded" | "cancelled" | "load-failed" | "render-process-gone" | "unresponsive" | "mount-timeout";
}

function isAbortedLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; errno?: unknown; message?: unknown };
  return err.code === "ERR_ABORTED" || err.errno === -3 ||
    (typeof err.message === "string" && /ERR_ABORTED|\(-3\)/.test(err.message));
}

function extractMountKey(url: URL): string | undefined {
  if (url.protocol !== "vortex:") return undefined;
  const first = url.pathname.split("/").filter(Boolean)[0];
  if (!first) return undefined;
  try { return decodeURIComponent(first); } catch { return first; }
}

interface ManagedView {
  id: string;
  pluginId?: string;
  mountKey?: string;
  pendingHealth?: boolean;
  url: URL;
  ready: Promise<void>;
  loaded: boolean;
  view: WebContentsView;
  visible: boolean;
  keepAliveSupported: boolean;
  keepAlive: boolean;
  modalOpen: boolean;
  blockingModalOpen: boolean;
  hiddenAt?: number;
  lastActiveAt: number;
  bounds: EmbeddedViewBounds;
}

export class EmbeddedViewManager {
  private readonly hostWindow: BrowserWindow;
  private readonly preloadPath: string;
  private readonly createView: EmbeddedViewFactory["createView"];
  private readonly bindView?: (view: WebContentsView, url: URL, pluginId?: string) => Promise<void>;
  private readonly encodeCapture?: (image: NativeImage) => string;
  private readonly captureGate: CaptureGate;
  private readonly mountTimeoutMs: number;
  private readonly onViewEvent?: (id: string, event: EmbeddedViewEvent) => void;
  private readonly onPluginUiHealth?: (event: EmbeddedPluginUiHealthEvent) => void;
  private readonly onActiveModalChange?: () => void;
  private readonly onActivityChange?: (pluginId?: string) => void;
  private readonly reclaimExemptIds: ReadonlySet<string>;
  private readonly reclaimRetainCount: number;
  private readonly reclaimIdleMs: number;
  private readonly reclaimIntervalMs: number;
  private readonly now: () => number;
  private reclaimTimer?: ReturnType<typeof setInterval>;
  private readonly views = new Map<string, ManagedView>();
  private readonly pendingEvents = new Map<string, Map<string, unknown>>();
  private readonly overlayViews = new Map<ShellOverlayLayer, WebContentsView>();
  private activeTarget: "host" | string = "host";
  private blurTarget: "host" | string | null = null;
  /** Global page zoom; saved view bounds stay in renderer CSS pixels and are scaled on apply. */
  private zoomFactor: number;

  private readonly onHostBlur = (): void => {
    this.blurTarget = this.activeTarget;
  };

  private readonly onHostFocus = (): void => {
    this.restoreFocus();
  };

  private readonly onHostWebContentsFocus = (): void => {
    if (this.blurTarget !== null) return;
    if (!this.hostWindow.isDestroyed() && this.hostWindow.isFocused()) {
      this.activeTarget = "host";
    }
  };

  constructor(options: {
    window: BrowserWindow;
    bindView?: (view: WebContentsView, url: URL, pluginId?: string) => Promise<void>;
    preloadPath: string;
    createView: EmbeddedViewFactory["createView"];
    encodeCapture?: (image: NativeImage) => string;
    captureGate?: CaptureGate;
    captureTimeoutMs?: number;
    mountTimeoutMs?: number;
    /** Called when a mounted page's renderer exits or stops/resumes answering input. */
    onViewEvent?: (id: string, event: EmbeddedViewEvent) => void;
    onPluginUiHealth?: (event: EmbeddedPluginUiHealthEvent) => void;
    onActiveModalChange?: () => void;
    onActivityChange?: (pluginId?: string) => void;
    reclaimExemptIds?: readonly string[];
    reclaimRetainCount?: number;
    reclaimIdleMs?: number;
    reclaimIntervalMs?: number;
    zoomFactor?: number;
    now?: () => number;
  }) {
    this.hostWindow = options.window;
    this.zoomFactor = normalizeZoomFactor(options.zoomFactor);
    this.bindView = options.bindView;
    this.preloadPath = options.preloadPath;
    this.createView = options.createView;
    this.encodeCapture = options.encodeCapture;
    this.captureGate = options.captureGate ??
      (options.captureTimeoutMs ? createCaptureGate({ timeoutMs: options.captureTimeoutMs }) : sharedCaptureGate);
    this.mountTimeoutMs = options.mountTimeoutMs ?? MOUNT_TIMEOUT_MS;
    this.onViewEvent = options.onViewEvent;
    this.onPluginUiHealth = options.onPluginUiHealth;
    this.onActiveModalChange = options.onActiveModalChange;
    this.onActivityChange = options.onActivityChange;
    this.reclaimExemptIds = new Set([MAIN_APP_VIEW_ID, ...(options.reclaimExemptIds ?? [])]);
    this.reclaimRetainCount = options.reclaimRetainCount ?? 2;
    this.reclaimIdleMs = options.reclaimIdleMs ?? 5 * 60_000;
    this.reclaimIntervalMs = options.reclaimIntervalMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.hostWindow.on("blur", this.onHostBlur);
    this.hostWindow.on("focus", this.onHostFocus);
    this.hostWindow.webContents.on("focus", this.onHostWebContentsFocus);
  }

  restoreFocus(): boolean {
    const target = this.blurTarget ?? this.activeTarget;
    this.blurTarget = null;
    if (!target || target === "host") return false;
    const managed = this.views.get(target);
    if (!managed || !managed.visible || managed.view.webContents.isDestroyed()) {
      if (this.activeTarget === target) this.activeTarget = "host";
      return false;
    }
    this.activeTarget = target;
    managed.view.webContents.focus();
    return true;
  }

  async mount(options: MountEmbeddedViewOptions): Promise<{ id: string; url: string }> {
    const id = options.id.trim();
    if (!id) throw invalidArgument("Embedded view id must be non-empty.");

    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      throw invalidArgument(`Invalid embedded view URL: ${options.url}`);
    }
    if (!["http:", "https:", "vortex:"].includes(parsed.protocol)) {
      throw forbidden(`Unsupported embedded view protocol: ${parsed.protocol}`);
    }

    const existing = this.views.get(id);
    if (existing) {
      if (!sameDocument(existing.url, parsed.href) || existing.pluginId !== options.pluginId?.trim()) {
        throw forbidden("View ID is already bound to another document.");
      }
      if (options.bounds) this.setBounds(id, options.bounds);
      if (options.visible === true) this.show(id);
      else if (options.visible === false) this.hide(id);
      await existing.ready;
      return { id, url: existing.url.href };
    }

    const view = this.createView({
      preloadPath: this.preloadPath,
      partition: `persist:vortex-view-${id}`,
      official: isOfficialPluginId(options.pluginId?.trim()),
      zoomFactor: this.zoomFactor,
    });
    applyZoomFactor(view.webContents, this.zoomFactor);

    guardNavigation(view.webContents, parsed);

    const bounds: EmbeddedViewBounds = options.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
    view.setBackgroundColor?.("#00000000");
    view.setBounds(scaleBoundsToDip(bounds, this.zoomFactor));
    view.setVisible(options.visible !== false);
    this.hostWindow.contentView.addChildView(view);
    this.ensureOverlayOnTop();

    const pluginId = options.pluginId?.trim() || undefined;
    const mountKey = extractMountKey(parsed);
    let loadFailureReported = false;
    const reportPluginHealth = (healthy: boolean, reason: EmbeddedPluginUiHealthEvent["reason"]) => {
      if (!pluginId) return;
      if (!healthy && (reason === "load-failed" || reason === "mount-timeout")) {
        if (loadFailureReported) return;
        loadFailureReported = true;
      }
      this.onPluginUiHealth?.({ id, pluginId, ...(mountKey ? { mountKey } : {}), healthy, reason });
    };

    const loading = Promise.resolve().then(async () => {
      await this.bindView?.(view, parsed, pluginId);
      if (this.views.get(id) !== managed || view.webContents.isDestroyed()) return;
      await view.webContents.loadURL(parsed.href);
      if (this.views.get(id) !== managed) return;
      managed.loaded = true;
      managed.pendingHealth = false;
      reportPluginHealth(true, "loaded");
      const pending = this.pendingEvents.get(id);
      this.pendingEvents.delete(id);
      if (pending) for (const [topic, payload] of pending) this.sendEvent(id, topic, payload);
      if (!managed.visible) {
        this.pause(managed, this.now());
        this.syncReclaimTimer();
      }
    });
    const now = this.now();
    const managed: ManagedView = {
      id,
      pluginId,
      mountKey,
      pendingHealth: Boolean(pluginId && mountKey),
      url: parsed,
      ready: settleWithin(loading, this.mountTimeoutMs, () =>
        unavailable("插件页面加载超时，请重试。", { viewId: id, timeoutMs: this.mountTimeoutMs })),
      loaded: false,
      view,
      visible: options.visible !== false,
      keepAliveSupported: false,
      keepAlive: false,
      modalOpen: false,
      blockingModalOpen: false,
      lastActiveAt: now,
      bounds,
    };
    this.views.set(id, managed);
    if (managed.pendingHealth) reportPluginHealth(true, "mounting");
    this.syncReclaimTimer();
    this.onActiveModalChange?.();
    const report = (event: EmbeddedViewEvent) => {
      if (this.views.get(id) === managed) this.onViewEvent?.(id, event);
    };
    view.webContents.on("did-finish-load", () => applyZoomFactor(view.webContents, this.zoomFactor));
    view.webContents.on("did-fail-load", (_event, errorCode, _desc, _url, isMainFrame) => {
      if (this.views.get(id) !== managed || !isMainFrame || errorCode === -3) return;
      managed.pendingHealth = false;
      reportPluginHealth(false, "load-failed");
    });
    view.webContents.on("render-process-gone", (_event, details) => {
      if (this.views.get(id) !== managed) return;
      managed.pendingHealth = false;
      if (details.reason !== "clean-exit") reportPluginHealth(false, "render-process-gone");
      this.dispose(id);
      this.onViewEvent?.(id, { state: "gone", reason: details.reason, exitCode: details.exitCode });
    });
    view.webContents.on("unresponsive", () => {
      if (this.views.get(id) === managed) reportPluginHealth(false, "unresponsive");
      report({ state: "unresponsive" });
    });
    view.webContents.on("responsive", () => report({ state: "responsive" }));
    view.webContents.on("focus", () => {
      if (this.blurTarget !== null) return;
      if (
        !this.hostWindow.isDestroyed() &&
        this.hostWindow.isFocused() &&
        this.views.get(id) === managed &&
        managed.visible
      ) {
        this.activeTarget = id;
      }
    });

    try {
      await managed.ready;
    } catch (error) {
      const stillCurrent = this.views.get(id) === managed && !managed.view.webContents.isDestroyed();
      const timedOut = isVortexError(error) && error.details?.timeoutMs !== undefined;
      if (stillCurrent) {
        if (!timedOut && isAbortedLoadError(error)) {
          if (managed.pendingHealth) {
            managed.pendingHealth = false;
            reportPluginHealth(true, "cancelled");
          }
        } else {
          managed.pendingHealth = false;
          reportPluginHealth(false, timedOut ? "mount-timeout" : "load-failed");
        }
        this.dispose(id);
      }
      throw error;
    }
    return { id, url: parsed.href };
  }

  getPluginIdForWebContents(webContentsId: number): string | undefined {
    for (const managed of this.views.values()) {
      if (!managed.view.webContents.isDestroyed() && managed.view.webContents.id === webContentsId) {
        return managed.pluginId;
      }
    }
    return undefined;
  }

  isVisibleWebContents(webContentsId: number): boolean {
    for (const managed of this.views.values()) {
      if (managed.view.webContents.id === webContentsId) return managed.visible && managed.loaded;
    }
    return false;
  }

  previewParentBounds(webContentsId: number): EmbeddedViewBounds | undefined {
    const managed = [...this.views.values()].find(item => item.view.webContents.id === webContentsId);
    if (managed?.visible && managed.loaded && !managed.modalOpen) return scaleBoundsToDip(managed.bounds, this.zoomFactor);
  }

  getZoomFactor(): number {
    return this.zoomFactor;
  }

  /** Applies a global zoom change to every mounted view and repositions them without a remount. */
  setZoomFactor(zoom: number): void {
    const next = normalizeZoomFactor(zoom);
    const previous = this.zoomFactor;
    this.zoomFactor = next;
    // Stored CSS bounds still reflect the previous zoom until the renderer re-reports its layout.
    const ratio = previous / next;
    for (const managed of this.views.values()) {
      if (managed.view.webContents.isDestroyed()) continue;
      if (previous !== next) {
        managed.bounds = {
          x: managed.bounds.x * ratio,
          y: managed.bounds.y * ratio,
          width: managed.bounds.width * ratio,
          height: managed.bounds.height * ratio,
        };
      }
      applyZoomFactor(managed.view.webContents, next);
      managed.view.setBounds(scaleBoundsToDip(managed.bounds, next));
    }
  }

  sendToWebContents(webContentsId: number, topic: string, payload: unknown): boolean {
    for (const [id, managed] of this.views) {
      if (managed.view.webContents.id === webContentsId) return this.sendEvent(id, topic, payload);
    }
    return false;
  }

  /** `bounds` arrive in host renderer CSS pixels and are stored unscaled for zoom re-application. */
  setBounds(id: string, bounds: EmbeddedViewBounds): void {
    const managed = this.views.get(id);
    if (!managed) return;
    managed.bounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    };
    managed.view.setBounds(scaleBoundsToDip(managed.bounds, this.zoomFactor));
  }

  show(id: string): void {
    const managed = this.views.get(id);
    if (!managed) return;
    if (!managed.visible) {
      managed.visible = true;
      managed.hiddenAt = undefined;
      managed.lastActiveAt = this.now();
      managed.view.setVisible(true);
      managed.view.webContents.setBackgroundThrottling?.(false);
      this.dispatchEvent(id, "shell.visibility", { visible: true });
    }
    this.ensureOverlayOnTop();
    this.syncReclaimTimer();
    this.onActiveModalChange?.();
  }

  hide(id: string): void {
    const managed = this.views.get(id);
    if (!managed || !managed.visible) return;
    managed.visible = false;
    if (this.activeTarget === id) this.activeTarget = "host";
    if (this.blurTarget === id) this.blurTarget = null;
    managed.view.setVisible(false);
    if (managed.loaded) this.pause(managed, this.now());
    else this.pendingEvents.get(id)?.delete("shell.visibility");
    this.syncReclaimTimer();
    this.onActiveModalChange?.();
  }

  private pause(managed: ManagedView, now: number): void {
    managed.hiddenAt = now;
    managed.lastActiveAt = now;
    managed.view.webContents.setBackgroundThrottling?.(true);
    this.dispatchEvent(managed.id, "shell.visibility", { visible: false });
  }

  isActiveViewModalOpen(): boolean {
    const active = this.getVisibleViewInfo();
    return active !== null && this.views.get(active.id)?.modalOpen === true;
  }

  isActiveViewBlockingModalOpen(): boolean {
    const active = this.getVisibleViewInfo();
    return active !== null && this.views.get(active.id)?.blockingModalOpen === true;
  }

  getPluginUiActivity(pluginId: string): { idle: boolean; reasons: Array<"dirty-view" | "modal-open"> } {
    const reasons = new Set<"dirty-view" | "modal-open">();
    for (const managed of this.views.values()) {
      if (managed.pluginId !== pluginId || managed.view.webContents.isDestroyed()) continue;
      if (managed.keepAlive) reasons.add("dirty-view");
      if (managed.modalOpen || managed.blockingModalOpen) reasons.add("modal-open");
    }
    return { idle: reasons.size === 0, reasons: [...reasons] };
  }

  getMountedPluginMountKeys(pluginId: string): string[] {
    const keys = new Set<string>();
    for (const managed of this.views.values()) {
      if (managed.pluginId !== pluginId || managed.view.webContents.isDestroyed()) continue;
      const key = extractMountKey(managed.url);
      if (key) keys.add(key);
    }
    return [...keys];
  }

  setKeepAliveForWebContents(
    webContentsId: number,
    keepAlive: boolean,
    _reason?: string,
    modalOpen = false,
    blockingModalOpen = modalOpen,
  ): void {
    const managed = [...this.views.values()].find(({ view }) => view.webContents.id === webContentsId);
    if (!managed) return;
    if (!managed.visible && managed.keepAlive && !keepAlive) managed.hiddenAt = this.now();
    const activityChanged = managed.keepAlive !== keepAlive || managed.modalOpen !== modalOpen || managed.blockingModalOpen !== blockingModalOpen;
    const modalChanged = managed.modalOpen !== modalOpen || managed.blockingModalOpen !== blockingModalOpen;
    managed.keepAliveSupported = true;
    managed.keepAlive = keepAlive;
    managed.modalOpen = modalOpen;
    managed.blockingModalOpen = blockingModalOpen;
    this.syncReclaimTimer();
    if (managed.visible && modalChanged) this.onActiveModalChange?.();
    if (activityChanged) this.onActivityChange?.(managed.pluginId);
  }

  private reclaimCandidates(): ManagedView[] {
    return [...this.views.values()]
      .filter(view => !view.visible && !this.reclaimExemptIds.has(view.id))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .slice(this.reclaimRetainCount)
      .filter(view => view.keepAliveSupported && !view.keepAlive);
  }

  private syncReclaimTimer(): void {
    const needsTimer = this.reclaimCandidates().length > 0;
    if (needsTimer && !this.reclaimTimer) {
      this.reclaimTimer = setInterval(() => this.reclaimIdleViews(), this.reclaimIntervalMs);
      this.reclaimTimer.unref?.();
    } else if (!needsTimer && this.reclaimTimer) {
      clearInterval(this.reclaimTimer);
      this.reclaimTimer = undefined;
    }
  }

  private reclaimIdleViews(): void {
    const now = this.now();
    for (const { id, view, hiddenAt } of this.reclaimCandidates()) {
      if (hiddenAt === undefined || now - hiddenAt < this.reclaimIdleMs) continue;
      let hash: string | undefined;
      try { hash = new URL(view.webContents.getURL()).hash; } catch {}
      const idleMs = Math.max(0, now - hiddenAt);
      this.dispose(id);
      this.onViewEvent?.(id, { state: "reclaimed", idleMs, ...(hash ? { hash } : {}) });
    }
    this.syncReclaimTimer();
  }

  setOverlayView(layer: ShellOverlayLayer, view: WebContentsView | null): void {
    if (view) this.overlayViews.set(layer, view);
    else this.overlayViews.delete(layer);
    this.ensureOverlayOnTop();
  }

  ensureOverlayOnTop(): void {
    if (this.overlayViews.size === 0 || this.hostWindow.isDestroyed()) return;
    const ordered: WebContentsView[] = [];
    for (const layer of SHELL_OVERLAY_ORDER) {
      const view = this.overlayViews.get(layer);
      if (view && !view.webContents.isDestroyed()) ordered.push(view);
    }
    if (ordered.length === 0) return;
    const content = this.hostWindow.contentView;
    const children = content.children;
    const start = children.length - ordered.length;
    const alreadyOrdered =
      start >= 0 && ordered.every((view, index) => children[start + index] === view);
    if (alreadyOrdered) return;
    for (const view of ordered) content.addChildView(view);
  }

  /** Bounds are reported in DIP so they align with DIP window captures (feedback composite, overlays). */
  getVisibleViewInfo(): { id: string; bounds: EmbeddedViewBounds } | null {
    for (const managed of Array.from(this.views.values()).reverse()) {
      if (managed.visible && !managed.view.webContents.isDestroyed() && managed.bounds.width > 0 && managed.bounds.height > 0)
        return { id: managed.id, bounds: scaleBoundsToDip(managed.bounds, this.zoomFactor) };
    }
    return null;
  }

  async capture(id: string, timeoutMs?: number): Promise<ShellCapturedViewImage | null> {
    const managed = this.views.get(id);
    if (!managed || !managed.visible || managed.view.webContents.isDestroyed()) return null;
    if (managed.bounds.width <= 0 || managed.bounds.height <= 0) return null;
    try {
      const image = timeoutMs !== undefined
        ? await capturePageWithTimeout(() => managed.view.webContents.capturePage(), timeoutMs)
        : await this.captureGate(() => managed.view.webContents.capturePage(), managed.view.webContents.id);
      if (!image || image.isEmpty() || managed.view.webContents.isDestroyed()) return null;
      const dip = scaleBoundsToDip(managed.bounds, this.zoomFactor);
      return {
        dataUrl: this.encodeCapture?.(image) ?? image.toDataURL(),
        width: dip.width,
        height: dip.height,
      };
    } catch {
      return null;
    }
  }

  broadcastPreferences(prefs: UiPreferences): void {
    for (const managed of this.views.values()) {
      if (managed.pluginId && !managed.view.webContents.isDestroyed() && sameDocument(managed.url, managed.view.webContents.getURL())) {
        managed.view.webContents.send(SKY_IPC.PREFS_CHANGED, prefs);
      }
    }
  }

  sendEvent(id: string, topic: string, payload: unknown): boolean {
    const managed = this.views.get(id);
    if (!managed) return false;
    const contents = managed.view.webContents;
    if (contents.isDestroyed() || !sameDocument(managed.url, contents.getURL())) return false;
    contents.send(SKY_IPC.EVENT, topic, payload);
    return true;
  }

  dispatchEvent(id: string, topic: string, payload: unknown): void {
    if (this.views.get(id)?.loaded && this.sendEvent(id, topic, payload)) return;
    let pending = this.pendingEvents.get(id);
    if (!pending) this.pendingEvents.set(id, (pending = new Map()));
    pending.set(topic, payload);
  }

  /** `staggerMs` spaces deliveries out (visible views first) so all pages do not refetch at once. */
  broadcastEvent(topic: string, payload: unknown, ownerCallerId?: string, staggerMs = 0): void {
    if (topic === NOTIFICATIONS_CHANGED_EVENT) return;
    const officialOnly = topic === CORE_QUOTA_CHANGED_EVENT || topic === WORKSPACE_SERVICES_CHANGED_EVENT;
    const targets = [...this.views.values()]
      .filter(({ pluginId }) => {
        if (!pluginId) return false;
        if (topic === GATEWAY_QUOTA_CHANGED_EVENT) return canReceiveGatewayQuota(ownerCallerId, pluginId);
        return (!officialOnly || isOfficialPluginId(pluginId)) &&
          (!ownerCallerId || ownerCallerId === callerKey({ callerKind: "plugin", callerId: pluginId }));
      })
      .sort((a, b) => Number(b.visible) - Number(a.visible));
    targets.forEach((managed, index) => {
      if (!staggerMs || index === 0) this.sendEvent(managed.id, topic, payload);
      else setTimeout(() => this.sendEvent(managed.id, topic, payload), index * staggerMs).unref?.();
    });
  }

  /** Hides every view, e.g. before the host page reloads and rebuilds its own view state. */
  hideAll(): void {
    for (const id of this.views.keys()) this.hide(id);
  }

  dispose(id: string): void {
    this.pendingEvents.delete(id);
    if (this.activeTarget === id) this.activeTarget = "host";
    if (this.blurTarget === id) this.blurTarget = null;
    const managed = this.views.get(id);
    if (!managed) return;
    this.views.delete(id);
    if (managed.pendingHealth && managed.pluginId) {
      managed.pendingHealth = false;
      this.onPluginUiHealth?.({
        id,
        pluginId: managed.pluginId,
        ...(managed.mountKey ? { mountKey: managed.mountKey } : {}),
        healthy: true,
        reason: "cancelled",
      });
    }
    try {
      this.hostWindow.contentView.removeChildView(managed.view);
    } catch {
      // ignore if window is already closing
    }
    if (!managed.view.webContents.isDestroyed()) {
      managed.view.webContents.close();
    }
    this.syncReclaimTimer();
    this.onActiveModalChange?.();
    this.onActivityChange?.(managed.pluginId);
  }

  disposePlugin(pluginId: string): void {
    for (const view of this.views.values()) if (view.pluginId === pluginId) this.dispose(view.id);
  }

  resetRuntime(): void {
    this.activeTarget = "host";
    this.blurTarget = null;
    this.pendingEvents.clear();
    for (const id of Array.from(this.views.keys())) {
      this.dispose(id);
    }
    this.syncReclaimTimer();
  }

  disposeAll(): void {
    if (!this.hostWindow.isDestroyed()) {
      this.hostWindow.off("blur", this.onHostBlur);
      this.hostWindow.off("focus", this.onHostFocus);
      if (!this.hostWindow.webContents.isDestroyed()) {
        this.hostWindow.webContents.off("focus", this.onHostWebContentsFocus);
      }
    }
    this.overlayViews.clear();
    this.resetRuntime();
  }
}
