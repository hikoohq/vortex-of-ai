import type { DesktopUpdateState } from "./update-service.js";

/** Active desktop update polling interval (20 minutes). */
export const UPDATE_POLL_INTERVAL_MS = 20 * 60 * 1000;

export interface UpdatePowerMonitorLike {
  on(event: "resume" | "unlock-screen", listener: () => void): unknown;
  off?(event: "resume" | "unlock-screen", listener: () => void): unknown;
  removeListener?(event: "resume" | "unlock-screen", listener: () => void): unknown;
}

export interface UpdatePollerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface UpdatePollerService {
  getState(): Pick<DesktopUpdateState, "status" | "downloadState" | "installState">;
  checkForUpdates(): Promise<unknown>;
  isCheckInFlight?(): boolean;
  isDownloadInFlight?(): boolean;
}

export interface DesktopUpdatePollerOptions {
  service: UpdatePollerService;
  intervalMs?: number;
  powerMonitor?: UpdatePowerMonitorLike;
  isAlive?: () => boolean;
  clock?: Partial<UpdatePollerClock>;
  onError?: (error: unknown) => void;
}

function unrefTimer(handle: unknown): void {
  if (handle && typeof handle === "object" && "unref" in handle && typeof (handle as { unref?: unknown }).unref === "function") {
    (handle as { unref: () => void }).unref();
  }
}

export class DesktopUpdatePoller {
  private readonly service: UpdatePollerService;
  private readonly intervalMs: number;
  private readonly powerMonitor?: UpdatePowerMonitorLike;
  private readonly isAlive?: () => boolean;
  private readonly clock: UpdatePollerClock;
  private readonly onError?: (error: unknown) => void;
  private readonly onWakeBound: () => void;

  private started = false;
  private disposed = false;
  private inFlight = false;
  private lastAttemptAt?: number;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;

  constructor(options: DesktopUpdatePollerOptions) {
    this.service = options.service;
    this.intervalMs =
      typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs) && options.intervalMs > 0
        ? options.intervalMs
        : UPDATE_POLL_INTERVAL_MS;
    this.powerMonitor = options.powerMonitor;
    this.isAlive = options.isAlive;
    this.onError = options.onError;
    const customClock = options.clock;
    this.clock = {
      now: customClock?.now ? () => customClock.now!() : () => Date.now(),
      setTimeout: customClock?.setTimeout ? (fn, ms) => customClock.setTimeout!(fn, ms) : (fn, ms) => setTimeout(fn, ms),
      clearTimeout: customClock?.clearTimeout ? (handle) => customClock.clearTimeout!(handle) : (handle) => clearTimeout(handle),
      setInterval: customClock?.setInterval ? (fn, ms) => customClock.setInterval!(fn, ms) : (fn, ms) => setInterval(fn, ms),
      clearInterval: customClock?.clearInterval ? (handle) => customClock.clearInterval!(handle) : (handle) => clearInterval(handle),
    };
    this.onWakeBound = () => this.handleWake();
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;

    this.initialTimer = this.clock.setTimeout(() => {
      this.initialTimer = undefined;
      void this.pollOnce();
    }, 0);
    unrefTimer(this.initialTimer);

    this.intervalTimer = this.clock.setInterval(() => {
      void this.pollOnce();
    }, this.intervalMs);
    unrefTimer(this.intervalTimer);

    if (this.powerMonitor) {
      this.powerMonitor.on("resume", this.onWakeBound);
      this.powerMonitor.on("unlock-screen", this.onWakeBound);
    }
  }

  private handleWake(): void {
    if (this.disposed) return;
    if (this.isAlive && !this.isAlive()) return;
    const elapsed = this.lastAttemptAt === undefined ? this.intervalMs : this.clock.now() - this.lastAttemptAt;
    if (elapsed >= this.intervalMs) {
      void this.pollOnce();
    }
  }

  async pollOnce(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.isAlive && !this.isAlive()) return false;

    const state = this.service.getState();
    if (
      this.inFlight ||
      this.service.isCheckInFlight?.() ||
      this.service.isDownloadInFlight?.() ||
      state.status === "checking" ||
      state.downloadState === "downloading" ||
      state.installState === "installing"
    ) {
      return false;
    }

    this.inFlight = true;
    this.lastAttemptAt = this.clock.now();
    try {
      await this.service.checkForUpdates();
      return true;
    } catch (error) {
      this.onError?.(error);
      return false;
    } finally {
      this.inFlight = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.initialTimer !== undefined) {
      this.clock.clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.intervalTimer !== undefined) {
      this.clock.clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    if (this.started && this.powerMonitor) {
      const detach = this.powerMonitor.off?.bind(this.powerMonitor) ?? this.powerMonitor.removeListener?.bind(this.powerMonitor);
      detach?.("resume", this.onWakeBound);
      detach?.("unlock-screen", this.onWakeBound);
    }
  }
}
