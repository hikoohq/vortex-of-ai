import type { BrowserWindow, WebContentsView } from "electron";
import type { EmbeddedViewBounds, UiPreferences } from "@hikoo-core/ai-law-contracts";
import { SKY_IPC } from "./channels.js";
import { guardNavigation, sameDocument } from "./ipc.js";
import type { PreferencesStore } from "./preferences.js";
import type { StaticProtocolRegistry } from "./protocol.js";
import {
  QUICK_FEEDBACK_OPEN_EVENT,
  type QuickFeedbackOverlaySession,
  type ShellQuickFeedbackAnchor,
} from "./quick-feedback-contract.js";
import type { EmbeddedViewManager, ShellOverlayLayer } from "./views.js";

export type ManagedOverlayLayer = ShellOverlayLayer;

export interface ShellOverlayAnchor {
  right: number;
  bottom: number;
}

export interface ShellOverlayState {
  notificationOpen: boolean;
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
export const BELL_TOGGLE_DEBOUNCE_MS = 200;
export const QUICK_FEEDBACK_CARD_WIDTH = 388;
export const QUICK_FEEDBACK_DEFAULT_CONTENT_HEIGHT = 468;
export const QUICK_FEEDBACK_MIN_VIEW_HEIGHT = 240;
export const QUICK_FEEDBACK_MAX_VIEW_HEIGHT = 580;
export const QUICK_FEEDBACK_GUTTER = Object.freeze({ x: 10, top: 8, bottom: 14 });
export const QUICK_FEEDBACK_EDGE_PAD = 4;
export const QUICK_FEEDBACK_ANCHOR_GAP = 8;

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

export function computeQuickFeedbackBounds(
  windowBounds: { width: number; height: number },
  stage: EmbeddedViewBounds,
  anchor?: ShellQuickFeedbackAnchor,
  preferredContentHeight = QUICK_FEEDBACK_DEFAULT_CONTENT_HEIGHT,
): EmbeddedViewBounds {
  const pad = QUICK_FEEDBACK_EDGE_PAD;
  const gap = QUICK_FEEDBACK_ANCHOR_GAP;
  const { x: gx, top: gt, bottom: gb } = QUICK_FEEDBACK_GUTTER;
  const minHeight = QUICK_FEEDBACK_MIN_VIEW_HEIGHT;
  const maxHeight = QUICK_FEEDBACK_MAX_VIEW_HEIGHT;
  const width = Math.min(QUICK_FEEDBACK_CARD_WIDTH + 2 * gx, Math.max(260, windowBounds.width - 2 * pad));
  const topFloor = Math.max(pad, Math.min(Math.round(stage.y), windowBounds.height - minHeight - pad));
  const rawHeight = Math.round(preferredContentHeight + gt + gb);
  const height = clamp(rawHeight, minHeight, Math.max(minHeight, Math.min(maxHeight, windowBounds.height - topFloor - pad)));
  const maxX = Math.max(pad, windowBounds.width - width - pad);
  const maxY = Math.max(topFloor, windowBounds.height - height - pad);

  if (anchor && [anchor.left, anchor.top, anchor.right, anchor.bottom].every(Number.isFinite)) {
    const leftX = Math.round(anchor.left - gap - (width - gx));
    if (leftX >= pad) {
      return {
        x: clamp(leftX, pad, maxX),
        y: clamp(Math.round(anchor.bottom + gb - height), topFloor, maxY),
        width,
        height,
      };
    }
    const availAbove = Math.max(minHeight, Math.round(anchor.top - gap - topFloor + gb));
    const heightAbove = clamp(rawHeight, minHeight, Math.max(minHeight, Math.min(maxHeight, availAbove, windowBounds.height - 2 * pad)));
    return {
      x: clamp(Math.round(anchor.right + gx - width), pad, maxX),
      y: clamp(Math.round(anchor.top - gap - heightAbove + gb), topFloor, Math.max(pad, windowBounds.height - heightAbove - pad)),
      width,
      height: heightAbove,
    };
  }

  return {
    x: clamp(Math.round(stage.x + stage.width - width - pad), pad, maxX),
    y: clamp(Math.round(stage.y + stage.height - height - pad), topFloor, maxY),
    width,
    height,
  };
}

interface OverlaySlot {
  layer: ManagedOverlayLayer;
  view: WebContentsView;
  url: URL;
  loaded: boolean;
  pendingEvents: Array<[string, unknown]>;
}

export interface ShellOverlayViewsOptions {
  window: BrowserWindow;
  views: EmbeddedViewManager;
  preferences: PreferencesStore;
  staticProtocol: StaticProtocolRegistry;
  preloadPath: string;
  homeArguments: readonly string[];
  initialPrefsArg?: () => string;
  WebContentsView: typeof WebContentsView;
  hasQuickFeedbackOverlay?: boolean;
  resolveEvaluationDocument?: () => Promise<EvaluationOverlayDocument | undefined>;
  resolveMarketPublishDocument?: () => Promise<EvaluationOverlayDocument | undefined>;
  bindOverlayView: (view: WebContentsView, url: URL, layer: ManagedOverlayLayer, meta?: unknown) => void;
  onStateChange: (state: ShellOverlayState) => void;
  now?: () => number;
}

export class ShellOverlayViewsController {
  private readonly slots = new Map<ManagedOverlayLayer, OverlaySlot>();
  private readonly now: () => number;
  private stageBounds?: EmbeddedViewBounds;
  private notificationAnchor?: ShellOverlayAnchor;
  private quickFeedbackAnchor?: ShellQuickFeedbackAnchor;
  private quickFeedbackHeight?: number;
  private terminalRatio = DEFAULT_TERMINAL_RATIO;
  private terminalDrag?: { startScreenY: number; startHeight: number };
  private notificationOpen = false;
  private terminalOpen = false;
  private evaluationOpen = false;
  private evaluationRequest: EvaluationOverlayRequest | null = null;
  private evaluationOpenSeq = 0;
  private marketPublishOpen = false;
  private marketPublishRequest: MarketPublishOverlayRequest | null = null;
  private marketPublishOpenSeq = 0;
  private quickFeedbackOpen = false;
  private quickFeedbackSession: QuickFeedbackOverlaySession | null = null;
  private quickFeedbackFailed = false;
  private quickFeedbackTemporarilyHidden = false;
  private modalSuspended = false;
  private restoreTerminalAfterModal = false;
  private restoreEvaluationAfterModal = false;
  private restoreMarketPublishAfterModal = false;
  private restoreQuickFeedbackAfterModal = false;
  private notificationClosedAt = 0;
  private disposed = false;

  constructor(private readonly options: ShellOverlayViewsOptions) {
    this.now = options.now ?? Date.now;
  }

  getState(): ShellOverlayState {
    return {
      notificationOpen: this.notificationOpen,
      terminalOpen: this.terminalOpen,
      evaluationOpen: this.evaluationOpen,
      marketPublishOpen: this.marketPublishOpen,
      quickFeedbackOpen: this.quickFeedbackOpen,
      quickFeedbackAvailable: this.isQuickFeedbackAvailable(),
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

  isQuickFeedbackAvailable(): boolean {
    return Boolean(this.options.hasQuickFeedbackOverlay && !this.quickFeedbackFailed && !this.disposed);
  }

  getQuickFeedbackState(): { available: boolean; open: boolean; session: QuickFeedbackOverlaySession | null } {
    return {
      available: this.isQuickFeedbackAvailable(),
      open: this.quickFeedbackOpen,
      session: this.quickFeedbackSession,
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
    quickFeedbackAnchor?: ShellQuickFeedbackAnchor;
    quickFeedbackHeight?: number;
    terminalRatio?: number;
  }): void {
    if (params.stageBounds) {
      const { x, y, width, height } = params.stageBounds;
      if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
        this.stageBounds = { x, y, width, height };
      }
    }
    if (params.notificationAnchor) {
      const { right, bottom } = params.notificationAnchor;
      if (Number.isFinite(right) && Number.isFinite(bottom)) {
        this.notificationAnchor = { right, bottom };
      }
    }
    if (params.quickFeedbackAnchor) {
      const { left, top, right, bottom } = params.quickFeedbackAnchor;
      if ([left, top, right, bottom].every(Number.isFinite)) {
        this.quickFeedbackAnchor = { left, top, right, bottom };
      }
    }
    if (typeof params.quickFeedbackHeight === "number" && Number.isFinite(params.quickFeedbackHeight) && params.quickFeedbackHeight > 0) {
      this.quickFeedbackHeight = params.quickFeedbackHeight;
    }
    if (typeof params.terminalRatio === "number" && Number.isFinite(params.terminalRatio)) {
      this.terminalRatio = clampTerminalRatio(params.terminalRatio);
    }
    this.refreshBounds();
  }

  setModalSuspended(suspended: boolean): void {
    if (this.disposed || this.modalSuspended === suspended) return;
    this.modalSuspended = suspended;
    if (suspended) {
      this.restoreTerminalAfterModal = this.terminalOpen;
      this.restoreEvaluationAfterModal = this.evaluationOpen;
      this.restoreMarketPublishAfterModal = this.marketPublishOpen;
      this.restoreQuickFeedbackAfterModal = this.quickFeedbackOpen;
      if (this.notificationOpen) this.applyNotificationOpen(false, false);
      if (this.quickFeedbackOpen) this.applyQuickFeedbackOpen(false);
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
    if (this.restoreQuickFeedbackAfterModal) {
      this.restoreQuickFeedbackAfterModal = false;
      this.setQuickFeedback({ open: true });
    }
  }

  setNotification(params: { open?: boolean; toggle?: boolean }): ShellOverlayState {
    if (this.disposed) return this.getState();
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
    if (next) {
      this.notificationClosedAt = 0;
      if (this.quickFeedbackOpen) this.applyQuickFeedbackOpen(false);
    }
    this.applyNotificationOpen(next, false);
    return this.getState();
  }

  setQuickFeedback(params: { open: boolean; session?: QuickFeedbackOverlaySession }): ShellOverlayState {
    if (this.disposed) return this.getState();
    if (params.open) {
      if (!this.isQuickFeedbackAvailable() || this.modalSuspended) return this.getState();
      if (this.notificationOpen) this.applyNotificationOpen(false, false);
      if (params.session) this.quickFeedbackSession = params.session;
      this.applyQuickFeedbackOpen(true);
      if (params.session) this.sendToLayer("quick-feedback", QUICK_FEEDBACK_OPEN_EVENT, params.session);
    } else {
      const wasOpen = this.quickFeedbackOpen;
      this.restoreQuickFeedbackAfterModal = false;
      this.quickFeedbackSession = null;
      this.applyQuickFeedbackOpen(false);
      if (wasOpen && !this.options.views.restoreFocus() && !this.options.window.isDestroyed()) {
        this.options.window.webContents.focus();
      }
    }
    return this.getState();
  }

  setQuickFeedbackTemporarilyHidden(hidden: boolean): void {
    this.quickFeedbackTemporarilyHidden = hidden;
    const slot = this.slots.get("quick-feedback");
    if (!slot || !this.quickFeedbackOpen || this.modalSuspended || this.disposed || slot.view.webContents.isDestroyed()) return;
    if (hidden) slot.view.setVisible(false);
    else this.showQuickFeedbackSlot(slot);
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
      if (slot.loaded && !slot.view.webContents.isDestroyed()) {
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
      this.options.views.restoreFocus();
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
      if (slot.loaded && !slot.view.webContents.isDestroyed()) {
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
      this.options.views.restoreFocus();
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
      if (slot.loaded && !slot.view.webContents.isDestroyed()) {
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
      this.options.views.restoreFocus();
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
    } else if (layer === "quick-feedback" && this.quickFeedbackOpen) {
      this.quickFeedbackOpen = false;
      this.options.onStateChange(this.getState());
    }
  }

  dragTerminal(params: { action: "start" | "move" | "end"; screenY: number }): { ratio: number; height: number } {
    const stage = this.resolveStageBounds();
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
          (slot.layer === "notification-center" && this.notificationOpen) ||
          (slot.layer === "quick-feedback" && this.quickFeedbackOpen)) {
        this.positionSlot(slot);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.terminalDrag = undefined;
    this.notificationOpen = false;
    this.terminalOpen = false;
    this.evaluationOpen = false;
    this.evaluationRequest = null;
    this.marketPublishOpen = false;
    this.marketPublishRequest = null;
    this.quickFeedbackOpen = false;
    this.quickFeedbackSession = null;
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
  }

  private applyNotificationOpen(next: boolean, recordClosedAt: boolean): void {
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
    }
    if (changed) this.options.onStateChange(this.getState());
  }

  private applyQuickFeedbackOpen(next: boolean): void {
    const changed = next !== this.quickFeedbackOpen;
    this.quickFeedbackOpen = next;
    if (next) {
      const slot = this.ensureSlot("quick-feedback");
      this.positionSlot(slot);
      slot.view.webContents.setBackgroundThrottling?.(false);
      this.showQuickFeedbackSlot(slot);
      this.sendToSlot(slot, "shell.overlay.state", this.getState());
    } else {
      const slot = this.slots.get("quick-feedback");
      if (slot && !slot.view.webContents.isDestroyed()) {
        slot.view.setVisible(false);
        slot.view.webContents.setBackgroundThrottling?.(true);
        this.sendToSlot(slot, "shell.overlay.state", this.getState());
      }
    }
    if (changed) this.options.onStateChange(this.getState());
  }

  private showQuickFeedbackSlot(slot: OverlaySlot): void {
    if (!slot.loaded || this.quickFeedbackTemporarilyHidden || slot.view.webContents.isDestroyed()) return;
    slot.view.setVisible(true);
    this.options.views.ensureOverlayOnTop();
    slot.view.webContents.focus();
  }

  private failQuickFeedback(slot: OverlaySlot): void {
    if (this.disposed || this.slots.get("quick-feedback") !== slot) return;
    this.quickFeedbackFailed = true;
    this.quickFeedbackOpen = false;
    if (slot.loaded) this.quickFeedbackSession = null;
    this.restoreQuickFeedbackAfterModal = false;
    this.disposeLayer("quick-feedback");
    this.options.onStateChange(this.getState());
  }

  private resolveStageBounds(): EmbeddedViewBounds {
    if (this.stageBounds && this.stageBounds.width > 0 && this.stageBounds.height > 0) {
      return this.stageBounds;
    }
    const { width, height } = this.options.window.getContentBounds();
    return { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) };
  }

  private positionSlot(slot: OverlaySlot): void {
    const stage = this.resolveStageBounds();
    if (slot.layer === "terminal-drawer") {
      slot.view.setBounds(computeTerminalDrawerBounds(stage, this.terminalRatio));
      return;
    }
    if (slot.layer === "evaluation-drawer" || slot.layer === "market-publish-drawer") {
      slot.view.setBounds(computeEvaluationDrawerBounds(stage));
      return;
    }
    const winBounds = this.options.window.getContentBounds();
    slot.view.setBounds(slot.layer === "quick-feedback"
      ? computeQuickFeedbackBounds(winBounds, stage, this.quickFeedbackAnchor, this.quickFeedbackHeight)
      : computeNotificationBounds(winBounds, stage, this.notificationAnchor));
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
    const view = new WebContentsView({
      webPreferences: {
        preload: preloadPath,
        partition: `persist:vortex-overlay-${layer}`,
        additionalArguments: [
          ...(layer === "quick-feedback" ? [] : homeArguments),
          ...(initialPrefsArg ? [initialPrefsArg()] : []),
        ],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    const contents = view.webContents;
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    staticProtocol.useSession(contents.session.protocol);
    guardNavigation(contents, url);
    this.options.bindOverlayView(view, url, layer, meta);

    const slot: OverlaySlot = { layer, view, url, loaded: false, pendingEvents: [] };
    this.slots.set(layer, slot);
    views.setOverlayView(layer, view);

    if (layer === "notification-center") {
      contents.on("blur", () => {
        if (this.notificationOpen) this.applyNotificationOpen(false, true);
      });
    } else if (layer === "quick-feedback") {
      contents.once("render-process-gone", () => this.failQuickFeedback(slot));
    }

    contents.once("destroyed", () => {
      if (this.slots.get(layer) === slot) {
        if (layer === "quick-feedback") {
          this.failQuickFeedback(slot);
          return;
        }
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
    void contents.loadURL(url.href).then(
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
        const shouldShow =
          layer === "terminal-drawer"
            ? this.terminalOpen
            : layer === "evaluation-drawer"
              ? this.evaluationOpen
              : layer === "market-publish-drawer"
                ? this.marketPublishOpen
                  : layer === "quick-feedback"
                    ? this.quickFeedbackOpen && !this.quickFeedbackTemporarilyHidden
                    : this.notificationOpen;
        this.positionSlot(slot);
        view.setVisible(shouldShow);
        contents.setBackgroundThrottling?.(!shouldShow);
        if (shouldShow) {
          views.ensureOverlayOnTop();
          contents.focus();
        }
      },
      () => {
        if (layer === "quick-feedback") {
          this.failQuickFeedback(slot);
          return;
        }
        if (this.slots.get(layer) === slot) {
          this.slots.delete(layer);
          views.setOverlayView(layer, null);
          let stateChanged = false;
          if (layer === "notification-center" && this.notificationOpen) {
            this.notificationOpen = false;
            stateChanged = true;
          } else if (layer === "terminal-drawer" && this.terminalOpen) {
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
