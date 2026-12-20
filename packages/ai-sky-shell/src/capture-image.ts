import type { NativeImage, nativeImage } from "electron";

export const MAX_CAPTURE_EDGE = 1600;
const CAPTURE_JPEG_QUALITY = 82;

export const CAPTURE_PAGE_TIMEOUT_MS = 280;
export const CAPTURE_COOLDOWN_MS = 3_000;
const STALE_CAPTURE_MS = 10_150;

/** `key` names the captured page (e.g. its webContents id); different pages may capture together. */
export type CaptureGate = (capture: () => Promise<NativeImage>, key?: string | number) => Promise<NativeImage | null>;

/**
 * Lets one native capture per page run at a time. A capture that misses the deadline keeps running
 * in the GPU process, so that page is refused until it settles, and every page waits out a cooldown
 * after any timeout: under GPU pressure page turns switch directly instead of queueing readbacks.
 */
export function createCaptureGate(
  options: { timeoutMs?: number; cooldownMs?: number; onTimeout?: (timeoutMs: number) => void } = {},
): CaptureGate {
  const timeoutMs = options.timeoutMs ?? CAPTURE_PAGE_TIMEOUT_MS;
  const cooldownMs = options.cooldownMs ?? CAPTURE_COOLDOWN_MS;
  const inFlight = new Map<string | number, { native: Promise<unknown>; since: number }>();
  let blockedUntil = 0;
  return async (capture, key = "") => {
    const now = Date.now();
    const running = inFlight.get(key);
    // A readback that never settles is abandoned after a while so captures can recover.
    if ((running && now - running.since < STALE_CAPTURE_MS) || now < blockedUntil) return null;
    let native: Promise<NativeImage | null>;
    try {
      native = Promise.resolve(capture()).catch(() => null);
    } catch {
      return null;
    }
    const entry = { native, since: now };
    inFlight.set(key, entry);
    void native.finally(() => { if (inFlight.get(key) === entry) inFlight.delete(key); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([native, deadline]).finally(() => clearTimeout(timer));
    if (result !== "timeout") return result;
    blockedUntil = Date.now() + cooldownMs;
    options.onTimeout?.(timeoutMs);
    return null;
  };
}

/** One capture with a deadline and no shared single-flight or cooldown, for explicit user actions. */
export function capturePageWithTimeout(capture: () => Promise<NativeImage>, timeoutMs = CAPTURE_PAGE_TIMEOUT_MS) {
  return createCaptureGate({ timeoutMs, cooldownMs: 0 })(capture);
}

/** Shared by every window and both capture paths, since they all load the same GPU process. */
export const sharedCaptureGate = createCaptureGate({
  onTimeout: (ms) => console.warn(`${new Date().toISOString()} [WARN] [shell] capturePage missed ${ms} ms; captures paused for ${CAPTURE_COOLDOWN_MS} ms`),
});

export function createCaptureEncoder(_factory?: Pick<typeof nativeImage, "createFromBuffer">) {
  return (image: NativeImage): string => {
    let target = image;
    if (typeof image.getSize === "function" && typeof image.resize === "function") {
      const rawFactors = image.getScaleFactors?.() ?? [];
      const scaleFactor = rawFactors.reduce((max, f) => (Number.isFinite(f) && f > max ? f : max), 1);
      const physical = image.getSize(scaleFactor);
      if (physical.width > 0 && physical.height > 0) {
        let width = Math.max(1, Math.round(physical.width / scaleFactor));
        let height = Math.max(1, Math.round(physical.height / scaleFactor));
        const longest = Math.max(width, height);
        if (longest > MAX_CAPTURE_EDGE) {
          const ratio = MAX_CAPTURE_EDGE / longest;
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        if (physical.width > width || physical.height > height) {
          target = image.resize({ width, height, quality: "good" });
        }
      }
    }
    if (typeof target.toJPEG === "function") {
      const jpeg = target.toJPEG(CAPTURE_JPEG_QUALITY);
      if (jpeg.length > 0) return "data:image/jpeg;base64," + jpeg.toString("base64");
    }
    return target.toDataURL();
  };
}
