import type { NativeImage, nativeImage } from "electron";

const BMP_HEADER_BYTES = 54;
const MAX_BITMAP_BYTES = 32 * 1024 * 1024;
// One opaque red pixel to detect Electron's platform-dependent bitmap layout.
const RED_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64",
);
const RED_PIXEL_BGRA = Buffer.from([0, 0, 255, 255]);

function bitmapDataUrl(image: NativeImage, scaleFactor: number): string | undefined {
  const { width, height } = image.getSize(scaleFactor);
  const byteLength = width * height * 4;
  if (width <= 0 || height <= 0 || byteLength > MAX_BITMAP_BYTES) return;
  const pixels = image.toBitmap({ scaleFactor });
  if (pixels.length !== byteLength) return;
  // BI_RGB32 does not promise to preserve alpha in image decoders.
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return;

  const bmp = Buffer.allocUnsafe(BMP_HEADER_BYTES + byteLength);
  bmp.fill(0, 0, BMP_HEADER_BYTES);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(BMP_HEADER_BYTES, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(-height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(32, 28);
  bmp.writeUInt32LE(byteLength, 34);
  pixels.copy(bmp, BMP_HEADER_BYTES);
  return "data:image/bmp;base64," + bmp.toString("base64");
}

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

export function createCaptureEncoder(factory: Pick<typeof nativeImage, "createFromBuffer">) {
  let bgra: boolean | undefined;
  return (image: NativeImage): string => {
    const scaleFactor = Math.max(1, ...(image.getScaleFactors?.() ?? [1]));
    bgra ??= factory.createFromBuffer(RED_PIXEL_PNG).toBitmap().equals(RED_PIXEL_BGRA);
    return (bgra ? bitmapDataUrl(image, scaleFactor) : undefined) ?? image.toDataURL({ scaleFactor });
  };
}
