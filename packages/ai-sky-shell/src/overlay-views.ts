import type { BrowserWindow, WebContentsView } from "electron";
import type { EmbeddedViewBounds, UiPreferences } from "@hikoo-core/ai-law-contracts";
import { SKY_IPC } from "./channels.js";
import { guardNavigation, sameDocument } from "./ipc.js";
import type { PreferencesStore } from "./preferences.js";
import type { StaticProtocolRegistry } from "./protocol.js";
import {
  QUICK_FEEDBACK_OPEN_EVENT,
  type QuickFeedbackOverlaySession,
  type QuickFeedbackOverlayState,
} from "./quick-feedback-contract.js";
import type { EmbeddedViewManager, ShellOverlayLayer } from "./views.js";
import { applyZoomFactor, normalizeZoomFactor, scaleAnchorToDip, scaleBoundsToDip } from "./zoom.js";

export type ManagedOverlayLayer = ShellOverlayLayer;

export interface ShellOverlayAnchor {
  right: number;
  bottom: number;
}

export interface ShellOverlayState {
  notificationOpen: boolean;
  notificationAvailable: boolean;
  terminalOpen: boolean;
  evaluationOpen: boolean;
  marketPublishOpen: boolean;
  quickFeedbackOpen: boolean;
  quickFeedbackAvailable: boolean;
}

export interface EvaluationOverlayDocument {
  url: URL;
  meta?: unknown;
}

export type EvaluationOverlayRequest = Record<string, unknown>;
export type MarketPublishOverlayRequest = Record<string, unknown>;

export const DEFAULT_TERMINAL_RATIO = 0.38;
export const MIN_TERMINAL_RATIO = 0.2;
export const MAX_TERMINAL_RATIO = 0.68;
export const MIN_TERMINAL_HEIGHT_PX = 180;
export const BELL_TOGGLE_DEBOUNCE_MS = 320;

const OVERLAY_HTML: Partial<Record<ManagedOverlayLayer, string>> = {
  "terminal-drawer": "terminal-drawer.html",
  "notification-center": "notification-center.html",
  "quick-feedback": "quick-feedback.html",
};

export function computeEvaluationDrawerBounds(stage: EmbeddedViewBounds): EmbeddedViewBounds {
  return {
    x: Math.round(stage.x),
    y: Math.round(stage.y),
    width: Math.max(0, Math.round(stage.width)),
    height: Math.max(0, Math.round(stage.height)),
  };
}

export const computeQuickFeedbackBounds = computeEvaluationDrawerBounds;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function clampTerminalRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_RATIO;
  return clamp(value, MIN_TERMINAL_RATIO, MAX_TERMINAL_RATIO);
}

export function computeTerminalDrawerBounds(
  stage: EmbeddedViewBounds,
  ratio: number,
): EmbeddedViewBounds {
  const safeRatio = clampTerminalRatio(ratio);
  const maxH = Math.max(1, Math.floor(stage.height * MAX_TERMINAL_RATIO));
  const minH = Math.min(maxH, Math.max(MIN_TERMINAL_HEIGHT_PX, Math.round(stage.height * MIN_TERMINAL_RATIO)));
  const height = clamp(Math.round(stage.height * safeRatio), minH, maxH);
  return {
    x: Math.round(stage.x),
    y: Math.round(stage.y + stage.height - height),
    width: Math.max(0, Math.round(stage.width)),
    height,
  };
}

export function computeNotificationBounds(
  windowBounds: { width: number; height: number },
  stage: EmbeddedViewBounds,
  anchor?: ShellOverlayAnchor,
): EmbeddedViewBounds {
  const pad = 4;
  const shadowGutter = 10;
  const maxWidth = Math.max(240, Math.min(windowBounds.width - pad * 2, stage.width - pad * 2));
  const width = Math.min(412, maxWidth);
  const maxHeight = Math.max(200, Math.min(windowBounds.height - pad * 2, stage.height - 16));
  const height = Math.min(620, maxHeight);
  const anchorRight =
    anchor && Number.isFinite(anchor.right) ? anchor.right + shadowGutter : stage.x + stage.width - pad;
  const anchorBottom = anchor && Number.isFinite(anchor.bottom) ? anchor.bottom : Math.max(36, stage.y);
  const x = clamp(Math.round(anchorRight - width), pad, Math.max(pad, Math.round(windowBounds.width - width - pad)));
  const y = clamp(Math.round(anchorBottom + 4), pad, Math.max(pad, Math.round(windowBounds.height - height - pad)));
  return { x, y, width: Math.round(width), height: Math.round(height) };
}

interface OverlaySlot {
  layer: ManagedOverlayLayer;
  view: WebContentsView;
  url: URL;
  loaded: boolean;
  loading?: Promise<void>;
  pendingEvents: Array<[string, unknown]>;
}

export interface ShellOverlayViewsOptions {
  window: BrowserWindow;
  views: EmbeddedViewManager;
  preferences: Pick<PreferencesStore, "get">;
  staticProtocol: StaticProtocolRegistry;
  preloadPath: string;
  homeArguments: readonly string[] | (() => readonly string[]);
  initialPrefsArg?: () => string;
  hasQuickFeedbackOverlay?: boolean;
  WebContentsView: typeof WebContentsView;
  resolveEvaluationDocument?: () => Promise<EvaluationOverlayDocument | undefined>;
  resolveMarketPublishDocument?: () => Promise<EvaluationOverlayDocument | undefined>;
  bindOverlayView: (view: WebContentsView, url: URL, layer: ManagedOverlayLayer, meta?: unknown) => void;
  onStateChange: (state: ShellOverlayState) => void;
  /** Current global page zoom (CSS → DIP factor for overlay geometry). */
  zoomFactor?: () => number;
  now?: () => number;
}

export class ShellOverlayViewsController {
  private readonly slots = new Map<ManagedOverlayLayer, OverlaySlot>();
  private readonly now: () => number;
  private stageBounds?: EmbeddedViewBounds;
  private notificationAnchor?: ShellOverlayAnchor;
  // Zoom at which the renderer-reported CSS geometry was captured; used to rescale immediately
  // when zoom changes, before the host renderer reports fresh CSS rects.
  private stageBoundsZoom = 1;
  private notificationAnchorZoom = 1;
  private terminalRatio = DEFAULT_TERMINAL_RATIO;
  private terminalDrag?: { startScreenY: number; startHeight: number };
  private notificationOpen = false;
  private notificationFailed = false;
  private terminalOpen = false;
  private evaluationOpen = false;
  private evaluationRequest: EvaluationOverlayRequest | null = null;
  private evaluationOpenSeq = 0;
  private marketPublishOpen = false;
  private marketPublishRequest: MarketPublishOverlayRequest | null = null;
  private marketPublishOpenSeq = 0;
  private quickFeedbackSession: QuickFeedbackOverlaySession | null = null;
  private quickFeedbackFailed = false;
  private quickFeedbackTemporarilyHidden = false;
  private quickFeedbackSuspended = false;
  private modalSuspended = false;
  private restoreTerminalAfterModal = false;
  private restoreEvaluationAfterModal = false;
  private restoreMarketPublishAfterModal = false;
  private notificationClosedAt = 0;
  private disposed = false;

  constructor(private readonly options: ShellOverlayViewsOptions) {
    this.now = options.now ?? Date.now;
  }

  private zoom(): number {
    const raw = this.options.zoomFactor?.() ?? this.options.window.webContents.getZoomFactor?.() ?? 1;
    return normalizeZoomFactor(raw);
  }

  /** Re-applies a zoom change to every mounted overlay and refreshes its DIP bounds. */
  applyZoom(zoom: number): void {
    const factor = normalizeZoomFactor(zoom);
    for (const slot of this.slots.values()) {
      if (slot.view.webContents.isDestroyed()) continue;
      applyZoomFactor(slot.view.webContents, factor);
    }
    const scaleCss = (bounds: EmbeddedViewBounds, from: number): EmbeddedViewBounds => {
      if (from === factor) return bounds;
      const ratio = from / factor;
      return {
        x: Math.round(bounds.x * ratio),
        y: Math.round(bounds.y * ratio),
        width: Math.round(bounds.width * ratio),
        height: Math.round(bounds.height * ratio),
      };
    };
    if (this.stageBounds) this.stageBounds = scaleCss(this.stageBounds, this.stageBoundsZoom);
    this.stageBoundsZoom = factor;
    if (this.notificationAnchor) {
      const ratio = this.notificationAnchorZoom / factor;
      this.notificationAnchor = {
        right: Math.round(this.notificationAnchor.right * ratio),
        bottom: Math.round(this.notificationAnchor.bottom * ratio),
      };
    }
    this.notificationAnchorZoom = factor;
    this.refreshBounds();
  }

  isNotificationAvailable(): boolean {
    return !this.notificationFailed && !this.disposed;
  }

  isQuickFeedbackAvailable(): boolean {
    return this.options.hasQuickFeedbackOverlay === true && !this.quickFeedbackFailed && !this.disposed;
  }

  private get quickFeedbackOpen(): boolean {
    return this.quickFeedbackSession !== null && !this.quickFeedbackSuspended;
  }

  getState(): ShellOverlayState {
    return {
      notificationOpen: this.notificationOpen,
      notificationAvailable: this.isNotificationAvailable(),
      terminalOpen: this.terminalOpen,
      evaluationOpen: this.evaluationOpen,
      marketPublishOpen: this.marketPublishOpen,
      quickFeedbackOpen: this.quickFeedbackOpen,
      quickFeedbackAvailable: this.isQuickFeedbackAvailable(),
    };
  }

  getQuickFeedbackState(): QuickFeedbackOverlayState {
    return {
      available: this.isQuickFeedbackAvailable(),
      open: this.quickFeedbackOpen,
      session: this.quickFeedbackSession,
    };
  }

  getEvaluationState(): { open: boolean; request: EvaluationOverlayRequest | null } {
    return {
      open: this.evaluationOpen,
      request: this.evaluationRequest,
    };
  }

  getMarketPublishState(): { open: boolean; request: MarketPublishOverlayRequest | null } {
    return {
      open: this.marketPublishOpen,
      request: this.marketPublishRequest,
    };
  }

  private findSlotByWebContentsId(webContentsId: number): OverlaySlot | undefined {
    for (const slot of this.slots.values()) {
      if (!slot.view.webContents.isDestroyed() && slot.view.webContents.id === webContentsId) {
        return slot;
      }
    }
    return undefined;
  }

  isOverlayWebContents(webContentsId: number): ManagedOverlayLayer | null {
    return this.findSlotByWebContentsId(webContentsId)?.layer ?? null;
  }

  sendToWebContents(webContentsId: number, topic: string, payload: unknown): boolean {
    const slot = this.findSlotByWebContentsId(webContentsId);
    return slot ? this.sendToSlot(slot, topic, payload) : false;
  }

  sendToLayer(layer: ManagedOverlayLayer, topic: string, payload: unknown): boolean {
    const slot = this.slots.get(layer);
    if (!slot) return false;
    return this.sendToSlot(slot, topic, payload);
  }

  broadcastEvent(topic: string, payload: unknown): void {
    for (const slot of this.slots.values()) {
      this.sendToSlot(slot, topic, payload);
    }
  }

  broadcastPreferences(prefs: UiPreferences): void {
    for (const slot of this.slots.values()) {
      const contents = slot.view.webContents;
      if (!slot.loaded || contents.isDestroyed() || !sameDocument(slot.url, contents.getURL())) continue;
      contents.send(SKY_IPC.PREFS_CHANGED, prefs);
    }
  }

  syncLayout(params: {
    stageBounds?: EmbeddedViewBounds;
    notificationAnchor?: ShellOverlayAnchor;
    terminalRatio?: number;
  }): void {
    if (params.stageBounds) {
      const { x, y, width, height } = params.stageBounds;
      if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
        this.stageBounds = { x, y, width, height };
        this.stageBoundsZoom = this.zoom();
      }
    }
    if (params.notificationAnchor) {
      const { right, bottom } = params.notificationAnchor;
      if (Number.isFinite(right) && Number.isFinite(bottom)) {
        this.notificationAnchor = { right, bottom };
        this.notificationAnchorZoom = this.zoom();
      }
    }
    if (typeof params.terminalRatio === "number" && Number.isFinite(params.terminalRatio)) {
      this.terminalRatio = clampTerminalRatio(params.terminalRatio);
    }
    this.refreshBounds();
  }

  setModalSuspended(suspended: boolean, suspendQuickFeedback = suspended): void {
    if (this.disposed) return;
    const quickFeedbackChanged = this.quickFeedbackSuspended !== suspendQuickFeedback;
    this.quickFeedbackSuspended = suspendQuickFeedback;
    this.setDrawerModalSuspended(suspended);
    if (quickFeedbackChanged && this.quickFeedbackSession) {
      this.syncQuickFeedbackVisibility();
      this.publishQuickFeedbackState();
    }
  }

  private setDrawerModalSuspended(suspended: boolean): void {
    if (this.modalSuspended === suspended) return;
    this.modalSuspended = suspended;
    if (suspended) {
      this.restoreTerminalAfterModal = this.terminalOpen;
      this.restoreEvaluationAfterModal = this.evaluationOpen;
      this.restoreMarketPublishAfterModal = this.marketPublishOpen;
      if (this.notificationOpen) this.applyNotificationOpen(false, false);
      let stateChanged = false;
      if (this.terminalOpen) {
        this.terminalDrag = undefined;
        this.terminalOpen = false;
        stateChanged = true;
        const slot = this.slots.get("terminal-drawer");
        if (slot && !slot.view.webContents.isDestroyed()) {
          this.sendToSlot(slot, "shell.overlay.state", this.getState());
          slot.view.setVisible(false);
          slot.view.webContents.setBackgroundThrottling?.(true);
        }
      }
      if (this.evaluationOpen) {
        this.evaluationOpen = false;
        stateChanged = true;
        const slot = this.slots.get("evaluation-drawer");
        if (slot && !slot.view.webContents.isDestroyed()) {
          this.sendToSlot(slot, "shell.overlay.state", this.getState());
          slot.view.setVisible(false);
          slot.view.webContents.setBackgroundThrottling?.(true);
        }
      }
      if (this.marketPublishOpen) {
        this.marketPublishOpen = false;
        stateChanged = true;
        const slot = this.slots.get("market-publish-drawer");
        if (slot && !slot.view.webContents.isDestroyed()) {
          this.sendToSlot(slot, "shell.overlay.state", this.getState());
          slot.view.setVisible(false);
          slot.view.webContents.setBackgroundThrottling?.(true);
        }
      }
      if (stateChanged) this.options.onStateChange(this.getState());
      return;
    }
    if (this.restoreTerminalAfterModal) {
      this.restoreTerminalAfterModal = false;
      this.setTerminal({ open: true });
    }
    if (this.restoreEvaluationAfterModal) {
      this.restoreEvaluationAfterModal = false;
      void this.setEvaluation({ open: true });
    }
    if (this.restoreMarketPublishAfterModal) {
      this.restoreMarketPublishAfterModal = false;
      void this.setMarketPublish({ open: true });
    }
  }

  setNotification(params: { open?: boolean; toggle?: boolean }): ShellOverlayState {
    if (this.disposed || !this.isNotificationAvailable()) return this.getState();
    let next: boolean;
    if (params.toggle) {
      if (!this.notificationOpen && this.notificationClosedAt > 0 &&
          this.now() - this.notificationClosedAt < BELL_TOGGLE_DEBOUNCE_MS) {
        this.notificationClosedAt = 0;
        return this.getState();
      }
      next = !this.notificationOpen;
    } else if (typeof params.open === "boolean") {
      next = params.open;
    } else {
      return this.getState();
    }
    if (next && this.modalSuspended) return this.getState();
    if (next) this.notificationClosedAt = 0;
    this.applyNotificationOpen(next, false);
    return this.getState();
  }

  prepareQuickFeedback(): void {
    if (this.isQuickFeedbackAvailable() && !this.modalSuspended) this.ensureSlot("quick-feedback");
  }

  waitForQuickFeedbackLoad(): Promise<void> | undefined {
    return this.slots.get("quick-feedback")?.loading;
  }

  setQuickFeedback(params: { open: true; session: QuickFeedbackOverlaySession } | { open: false }): ShellOverlayState {
    if (this.disposed) return this.getState();
    if (params.open) {
      if (!this.isQuickFeedbackAvailable() || this.modalSuspended || this.quickFeedbackSession) return this.getState();
      if (this.notificationOpen) this.applyNotificationOpen(false, false);
      const slot = this.ensureSlot("quick-feedback");
      this.options.views.setOverlayView("quick-feedback", slot.view);
      this.quickFeedbackSession = params.session;
      if (slot.loaded) this.sendToSlot(slot, QUICK_FEEDBACK_OPEN_EVENT, params.session);
    } else {
      if (!this.quickFeedbackSession) return this.getState();
      this.quickFeedbackSession = null;
      this.quickFeedbackTemporarilyHidden = false;
    }
    this.syncQuickFeedbackVisibility();
    this.publishQuickFeedbackState();
    if (!params.open && !this.modalSuspended) this.restorePageFocus();
    return this.getState();
  }

  setQuickFeedbackTemporarilyHidden(hidden: boolean): void {
    if (!this.quickFeedbackSession || this.quickFeedbackTemporarilyHidden === hidden) return;
    this.quickFeedbackTemporarilyHidden = hidden;
    this.syncQuickFeedbackVisibility();
  }

  setTerminal(params: {
    open?: boolean;
    toggle?: boolean;
    focusTerminalId?: string;
  }): ShellOverlayState {
    if (this.disposed) return this.getState();
    const next = params.toggle ? !this.terminalOpen : typeof params.open === "boolean" ? params.open : this.terminalOpen;
    if (next && this.modalSuspended) return this.getState();
    const changed = next !== this.terminalOpen;
    this.terminalOpen = next;
    if (next) {
      const slot = this.ensureSlot("terminal-drawer");
      this.positionSlot(slot);
      slot.view.webContents.setBackgroundThrottling?.(false);
      if (slot.loaded) {
        slot.view.setVisible(true);
        this.options.views.ensureOverlayOnTop();
      }
      this.sendToSlot(slot, "shell.overlay.state", this.getState());
      if (params.focusTerminalId) {
        this.sendToSlot(slot, "shell.terminal.focus", { terminalId: params.focusTerminalId });
      }
      if (slot.loaded && !slot.view.webContents.isDestroyed() && !this.quickFeedbackOpen) {
        slot.view.webContents.focus();
      }
    } else {
      this.terminalDrag = undefined;
      this.restoreTerminalAfterModal = false;
      const slot = this.slots.get("terminal-drawer");
      if (slot && !slot.view.webContents.isDestroyed()) {
        this.sendToSlot(slot, "shell.overlay.state", this.getState());
        slot.view.setVisible(false);
        slot.view.webContents.setBackgroundThrottling?.(true);
      }
      if (!this.quickFeedbackOpen) this.options.views.restoreFocus();
    }
    if (changed) this.options.onStateChange(this.getState());
    return this.getState();
  }

  async setEvaluation(params: {
    open?: boolean;
    toggle?: boolean;
    request?: EvaluationOverlayRequest;
  }): Promise<ShellOverlayState> {
    if (this.disposed) return this.getState();
    const next = params.toggle
      ? !this.evaluationOpen
      : typeof params.open === "boolean"
        ? params.open
        : this.evaluationOpen;
    if (params.request !== undefined) {
      this.evaluationRequest = { ...params.request, seq: ++this.evaluationOpenSeq };
    }
    if (next && this.modalSuspended) {
      this.restoreEvaluationAfterModal = true;
      this.restoreMarketPublishAfterModal = false;
      return this.getState();
    }
    const changed = next !== this.evaluationOpen;
    if (next) {
      const slot = await this.ensureEvaluationSlot();
      if (!slot || this.disposed) return this.getState();
      this.evaluationOpen = true;
      this.positionSlot(slot);
      slot.view.webContents.setBackgroundThrottling?.(false);
      if (slot.loaded) {
        slot.view.setVisible(true);
        this.options.views.ensureOverlayOnTop();
      }
      this.sendToSlot(slot, "shell.overlay.state", this.getState());
      if (this.evaluationRequest) {
        this.sendToSlot(slot, "shell.evaluation.open", this.evaluationRequest);
      }
      if (slot.loaded && !slot.view.webContents.isDestroyed() && !this.quickFeedbackOpen) {
        slot.view.webContents.focus();
      }
    } else {
      this.evaluationOpen = false;
      this.restoreEvaluationAfterModal = false;
      const slot = this.slots.get("evaluation-drawer");
      if (slot && !slot.view.webContents.isDestroyed()) {
        this.sendToSlot(slot, "shell.overlay.state", this.getState());
        slot.view.setVisible(false);
        slot.view.webContents.setBackgroundThrottling?.(true);
      }
      if (!this.quickFeedbackOpen) this.options.views.restoreFocus();
    }
    if (changed) this.options.onStateChange(this.getState());
    return this.getState();
  }

  async setMarketPublish(params: {
    open?: boolean;
    toggle?: boolean;
    request?: MarketPublishOverlayRequest;
  }): Promise<ShellOverlayState> {
    if (this.disposed) return this.getState();
    const next = params.toggle
      ? !this.marketPublishOpen
      : typeof params.open === "boolean"
        ? params.open
        : this.marketPublishOpen;
    if (params.request !== undefined) {
      this.marketPublishRequest = { ...params.request, seq: ++this.marketPublishOpenSeq };
    }
    if (next && this.modalSuspended) {
      this.restoreMarketPublishAfterModal = true;
      this.restoreEvaluationAfterModal = false;
      return this.getState();
    }
    const changed = next !== this.marketPublishOpen;
    if (next) {
      const slot = await this.ensureMarketPublishSlot();
      if (!slot || this.disposed) return this.getState();
      this.marketPublishOpen = true;
      this.positionSlot(slot);
      slot.view.webContents.setBackgroundThrottling?.(false);
      if (slot.loaded) {
        slot.view.setVisible(true);
        this.options.views.ensureOverlayOnTop();
      }
      this.sendToSlot(slot, "shell.overlay.state", this.getState());
      if (this.marketPublishRequest) {
        this.sendToSlot(slot, "shell.marketPublish.open", this.marketPublishRequest);
      }
      if (slot.loaded && !slot.view.webContents.isDestroyed() && !this.quickFeedbackOpen) {
        slot.view.webContents.focus();
      }
    } else {
      this.marketPublishOpen = false;
      this.restoreMarketPublishAfterModal = false;
      const slot = this.slots.get("market-publish-drawer");
      if (slot && !slot.view.webContents.isDestroyed()) {
        this.sendToSlot(slot, "shell.overlay.state", this.getState());
        slot.view.setVisible(false);
        slot.view.webContents.setBackgroundThrottling?.(true);
      }
      if (!this.quickFeedbackOpen) this.options.views.restoreFocus();
    }
    if (changed) this.options.onStateChange(this.getState());
    return this.getState();
  }

  disposeLayer(layer: ManagedOverlayLayer): void {
    const slot = this.slots.get(layer);
    if (!slot) return;
    this.slots.delete(layer);
    this.options.views.setOverlayView(layer, null);
    if (!this.options.window.isDestroyed()) {
      try {
        this.options.window.contentView.removeChildView(slot.view);
      } catch {
        // Ignore teardown errors when window is closing.
      }
    }
    if (!slot.view.webContents.isDestroyed()) {
      slot.view.webContents.close();
    }
    if (layer === "evaluation-drawer" && this.evaluationOpen) {
      this.evaluationOpen = false;
      this.options.onStateChange(this.getState());
    } else if (layer === "market-publish-drawer" && this.marketPublishOpen) {
      this.marketPublishOpen = false;
      this.options.onStateChange(this.getState());
    } else if (layer === "quick-feedback") {
      const hadSession = this.quickFeedbackSession !== null;
      this.quickFeedbackSession = null;
      this.quickFeedbackTemporarilyHidden = false;
      if (hadSession && !this.modalSuspended) this.restorePageFocus();
      this.options.onStateChange(this.getState());
    }
  }

  dragTerminal(params: { action: "start" | "move" | "end"; screenY: number }): { ratio: number; height: number } {
    // Pointer screen coordinates are DIP, so the drag math runs on DIP stage bounds.
    const stage = this.resolveStageBoundsDip();
    if (!Number.isFinite(params.screenY) || stage.height <= 0) {
      const current = computeTerminalDrawerBounds(stage, this.terminalRatio);
      return { ratio: this.terminalRatio, height: current.height };
    }
    if (params.action === "start") {
      const current = computeTerminalDrawerBounds(stage, this.terminalRatio);
      this.terminalDrag = { startScreenY: params.screenY, startHeight: current.height };
      return { ratio: this.terminalRatio, height: current.height };
    }
    if (!this.terminalDrag) {
      const current = computeTerminalDrawerBounds(stage, this.terminalRatio);
      return { ratio: this.terminalRatio, height: current.height };
    }
    const deltaUp = this.terminalDrag.startScreenY - params.screenY;
    const rawHeight = this.terminalDrag.startHeight + deltaUp;
    const nextRatio = clampTerminalRatio(rawHeight / stage.height);
    this.terminalRatio = Math.round(nextRatio * 10_000) / 10_000;
    const bounds = computeTerminalDrawerBounds(stage, this.terminalRatio);
    const slot = this.slots.get("terminal-drawer");
    if (slot && this.terminalOpen && !slot.view.webContents.isDestroyed()) {
      slot.view.setBounds(bounds);
    }
    if (params.action === "end") {
      this.terminalDrag = undefined;
    }
    return { ratio: this.terminalRatio, height: bounds.height };
  }

  refreshBounds(): void {
    if (this.disposed || this.options.window.isDestroyed()) return;
    for (const slot of this.slots.values()) {
      if (slot.view.webContents.isDestroyed()) continue;
      if ((slot.layer === "terminal-drawer" && this.terminalOpen) ||
          (slot.layer === "evaluation-drawer" && this.evaluationOpen) ||
          (slot.layer === "market-publish-drawer" && this.marketPublishOpen) ||
          (slot.layer === "quick-feedback" && this.quickFeedbackOpen) ||
          (slot.layer === "notification-center" && this.notificationOpen)) {
        this.positionSlot(slot);
      }
    }
  }

  resetRuntime(): void {
    this.terminalDrag = undefined;
    this.notificationOpen = false;
    this.terminalOpen = false;
    this.evaluationOpen = false;
    this.evaluationRequest = null;
    this.marketPublishOpen = false;
    this.marketPublishRequest = null;
    this.restoreEvaluationAfterModal = false;
    this.restoreMarketPublishAfterModal = false;
    this.quickFeedbackSession = null;
    this.quickFeedbackTemporarilyHidden = false;
    for (const [layer, slot] of this.slots) {
      this.options.views.setOverlayView(layer, null);
      if (!this.options.window.isDestroyed()) {
        try {
          this.options.window.contentView.removeChildView(slot.view);
        } catch {
          // Ignore teardown errors when window is closing.
        }
      }
      if (!slot.view.webContents.isDestroyed()) {
        slot.view.webContents.close();
      }
    }
    this.slots.clear();
    if (!this.disposed) this.options.onStateChange(this.getState());
  }

  dispose(): void {
    this.disposed = true;
    this.resetRuntime();
  }

  private applyNotificationOpen(next: boolean, recordClosedAt: boolean): void {
    if (next && this.quickFeedbackSession) this.setQuickFeedback({ open: false });
    const changed = next !== this.notificationOpen;
    this.notificationOpen = next;
    if (next) {
      const slot = this.ensureSlot("notification-center");
      this.positionSlot(slot);
      slot.view.webContents.setBackgroundThrottling?.(false);
      if (slot.loaded) {
        slot.view.setVisible(true);
        this.options.views.ensureOverlayOnTop();
      }
      this.sendToSlot(slot, "shell.overlay.state", this.getState());
      if (slot.loaded && !slot.view.webContents.isDestroyed()) {
        slot.view.webContents.focus();
      }
    } else {
      if (recordClosedAt) this.notificationClosedAt = this.now();
      const slot = this.slots.get("notification-center");
      if (slot && !slot.view.webContents.isDestroyed()) {
        this.sendToSlot(slot, "shell.overlay.state", this.getState());
        slot.view.setVisible(false);
        slot.view.webContents.setBackgroundThrottling?.(true);
      }
      if (!recordClosedAt && !this.modalSuspended) {
        this.restorePageFocus();
      }
    }
    if (changed) this.options.onStateChange(this.getState());
  }

  private failNotification(slot: OverlaySlot): void {
    if (this.disposed || this.slots.get("notification-center") !== slot) return;
    this.notificationFailed = true;
    this.notificationOpen = false;
    this.disposeLayer("notification-center");
    this.options.onStateChange(this.getState());
  }

  private failQuickFeedback(slot: OverlaySlot): void {
    if (this.disposed || this.slots.get("quick-feedback") !== slot) return;
    this.quickFeedbackFailed = true;
    this.disposeLayer("quick-feedback");
  }

  private restorePageFocus(): void {
    const { views, window } = this.options;
    if (!views.restoreFocus() && !window.isDestroyed()) window.webContents.focus();
  }

  private syncQuickFeedbackVisibility(): void {
    const slot = this.slots.get("quick-feedback");
    if (!slot || slot.view.webContents.isDestroyed()) return;
    const show = this.quickFeedbackOpen && !this.quickFeedbackTemporarilyHidden;
    slot.view.setVisible(show && slot.loaded);
    slot.view.webContents.setBackgroundThrottling?.(!show);
    if (show && slot.loaded) {
      this.positionSlot(slot);
      this.options.views.ensureOverlayOnTop();
      slot.view.webContents.focus();
    }
  }

  private publishQuickFeedbackState(): void {
    const state = this.getState();
    const slot = this.slots.get("quick-feedback");
    if (slot?.loaded) this.sendToSlot(slot, "shell.overlay.state", state);
    this.options.onStateChange(state);
  }

  /** Stored stage bounds are host CSS pixels; the window-bounds fallback is already DIP. */
  private resolveStageBoundsDip(): EmbeddedViewBounds {
    if (this.stageBounds && this.stageBounds.width > 0 && this.stageBounds.height > 0) {
      return scaleBoundsToDip(this.stageBounds, this.zoom());
    }
    const { width, height } = this.options.window.getContentBounds();
    return { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) };
  }

  private positionSlot(slot: OverlaySlot): void {
    // Stored stage/anchor are CSS pixels from the host renderer; compute DIP bounds for Electron.
    const zoom = this.zoom();
    const stage = this.resolveStageBoundsDip();
    if (slot.layer === "terminal-drawer") {
      slot.view.setBounds(computeTerminalDrawerBounds(stage, this.terminalRatio));
      return;
    }
    if (slot.layer === "evaluation-drawer" || slot.layer === "market-publish-drawer") {
      slot.view.setBounds(computeEvaluationDrawerBounds(stage));
      return;
    }
    if (slot.layer === "quick-feedback") {
      slot.view.setBounds(computeQuickFeedbackBounds(stage));
      return;
    }
    const winBounds = this.options.window.getContentBounds();
    const anchor = this.notificationAnchor ? scaleAnchorToDip(this.notificationAnchor, zoom) : undefined;
    slot.view.setBounds(computeNotificationBounds(winBounds, stage, anchor));
  }

  private sendToSlot(slot: OverlaySlot, topic: string, payload: unknown): boolean {
    const contents = slot.view.webContents;
    if (contents.isDestroyed()) return false;
    if (!slot.loaded) {
      slot.pendingEvents.push([topic, payload]);
      if (slot.pendingEvents.length > 32) slot.pendingEvents.shift();
      return true;
    }
    if (!sameDocument(slot.url, contents.getURL())) return false;
    contents.send(SKY_IPC.EVENT, topic, payload);
    return true;
  }

  private async ensureEvaluationSlot(): Promise<OverlaySlot | null> {
    const existing = this.slots.get("evaluation-drawer");
    if (existing && !existing.view.webContents.isDestroyed()) return existing;
    const resolved = await this.options.resolveEvaluationDocument?.();
    if (!resolved || this.disposed) return null;
    const again = this.slots.get("evaluation-drawer");
    if (again && !again.view.webContents.isDestroyed()) return again;
    return this.createSlot("evaluation-drawer", resolved.url, resolved.meta);
  }

  private async ensureMarketPublishSlot(): Promise<OverlaySlot | null> {
    const existing = this.slots.get("market-publish-drawer");
    if (existing && !existing.view.webContents.isDestroyed()) return existing;
    const resolved = await this.options.resolveMarketPublishDocument?.();
    if (!resolved || this.disposed) return null;
    const again = this.slots.get("market-publish-drawer");
    if (again && !again.view.webContents.isDestroyed()) return again;
    return this.createSlot("market-publish-drawer", resolved.url, resolved.meta);
  }

  private ensureSlot(layer: Exclude<ManagedOverlayLayer, "evaluation-drawer" | "market-publish-drawer">): OverlaySlot {
    const existing = this.slots.get(layer);
    if (existing && !existing.view.webContents.isDestroyed()) return existing;
    const html = OVERLAY_HTML[layer];
    const url = new URL(this.options.staticProtocol.urlFor("app", html!));
    return this.createSlot(layer, url);
  }

  private createSlot(layer: ManagedOverlayLayer, url: URL, meta?: unknown): OverlaySlot {
    const { WebContentsView, preloadPath, staticProtocol, preferences, views, homeArguments, initialPrefsArg } = this.options;
    const zoomFactor = this.zoom();
    const view = new WebContentsView({
      webPreferences: {
        preload: preloadPath,
        partition: `persist:vortex-overlay-${layer}`,
        additionalArguments: [
          ...(layer === "quick-feedback" ? [] : typeof homeArguments === "function" ? homeArguments() : homeArguments),
          ...(initialPrefsArg ? [initialPrefsArg()] : []),
        ],
        zoomFactor,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    const contents = view.webContents;
    applyZoomFactor(contents, zoomFactor);
    contents.on("did-finish-load", () => applyZoomFactor(contents, this.zoom()));
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    staticProtocol.useSession(contents.session.protocol);
    guardNavigation(contents, url);
    this.options.bindOverlayView(view, url, layer, meta);

    const slot: OverlaySlot = { layer, view, url, loaded: false, pendingEvents: [] };
    this.slots.set(layer, slot);
    // Keep the feedback view out of the capture tree until the session opens.
    if (layer !== "quick-feedback") views.setOverlayView(layer, view);

    if (layer === "notification-center") {
      contents.on("blur", () => {
        if (this.notificationOpen) this.applyNotificationOpen(false, true);
      });
      contents.once("render-process-gone", () => this.failNotification(slot));
    } else if (layer === "quick-feedback") {
      contents.once("render-process-gone", () => this.failQuickFeedback(slot));
      contents.once("destroyed", () => this.failQuickFeedback(slot));
    }

    contents.once("destroyed", () => {
      if (this.slots.get(layer) === slot) {
        this.slots.delete(layer);
        views.setOverlayView(layer, null);
        if (layer === "notification-center" && this.notificationOpen) {
          this.notificationOpen = false;
          this.options.onStateChange(this.getState());
        } else if (layer === "terminal-drawer" && this.terminalOpen) {
          this.terminalOpen = false;
          this.options.onStateChange(this.getState());
        } else if (layer === "evaluation-drawer" && this.evaluationOpen) {
          this.evaluationOpen = false;
          this.options.onStateChange(this.getState());
        } else if (layer === "market-publish-drawer" && this.marketPublishOpen) {
          this.marketPublishOpen = false;
          this.options.onStateChange(this.getState());
        }
      }
    });

    this.positionSlot(slot);
    slot.loading = contents.loadURL(url.href).then(
      () => {
        if (this.slots.get(layer) !== slot || contents.isDestroyed()) return;
        slot.loaded = true;
        contents.send(SKY_IPC.PREFS_CHANGED, preferences.get());
        const queued = slot.pendingEvents.splice(0);
        for (const [topic, payload] of queued) {
          if (sameDocument(slot.url, contents.getURL())) {
            contents.send(SKY_IPC.EVENT, topic, payload);
          }
        }
        if (layer === "quick-feedback") {
          if (this.quickFeedbackSession) this.sendToSlot(slot, QUICK_FEEDBACK_OPEN_EVENT, this.quickFeedbackSession);
          this.sendToSlot(slot, "shell.overlay.state", this.getState());
          this.syncQuickFeedbackVisibility();
          return;
        }
        const shouldShow =
          layer === "terminal-drawer"
            ? this.terminalOpen
            : layer === "evaluation-drawer"
              ? this.evaluationOpen
              : layer === "market-publish-drawer"
                ? this.marketPublishOpen
                : this.notificationOpen;
        this.positionSlot(slot);
        view.setVisible(shouldShow);
        contents.setBackgroundThrottling?.(!shouldShow);
        if (shouldShow) {
          views.ensureOverlayOnTop();
          if (!this.quickFeedbackOpen) contents.focus();
        }
      },
      () => {
        if (layer === "notification-center") {
          this.failNotification(slot);
          return;
        }
        if (layer === "quick-feedback") {
          this.failQuickFeedback(slot);
          return;
        }
        if (this.slots.get(layer) === slot) {
          this.slots.delete(layer);
          views.setOverlayView(layer, null);
          let stateChanged = false;
          if (layer === "terminal-drawer" && this.terminalOpen) {
            this.terminalOpen = false;
            stateChanged = true;
          } else if (layer === "evaluation-drawer" && this.evaluationOpen) {
            this.evaluationOpen = false;
            stateChanged = true;
          } else if (layer === "market-publish-drawer" && this.marketPublishOpen) {
            this.marketPublishOpen = false;
            stateChanged = true;
          }
          if (stateChanged) this.options.onStateChange(this.getState());
          if (!contents.isDestroyed()) contents.close();
        }
      },
    );

    return slot;
  }
}
