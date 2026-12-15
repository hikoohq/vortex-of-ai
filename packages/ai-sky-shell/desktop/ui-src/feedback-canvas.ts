import type { FeedbackAttachmentInput, FeedbackCaptureSnapshot } from "@hikoo-core/ai-law-contracts";

export const MAX_FEEDBACK_ATTACHMENTS = 4;
export const MAX_FEEDBACK_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const TARGET_FEEDBACK_ATTACHMENT_BYTES = 380 * 1024;
export const MAX_CAPTURE_LONG_EDGE = 1920;
export const DEFAULT_MOSAIC_BLOCK_SIZE = 12;

export interface FeedbackAttachmentItem extends FeedbackAttachmentInput {
  id: string;
  width: number;
  height: number;
  byteSize: number;
  captured?: boolean;
  redacted?: boolean;
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  const base64 = dataUrl.slice(comma + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image."));
    img.src = src;
  });
}

export interface EncodedCanvasImage {
  dataUrl: string;
  mimeType: "image/webp" | "image/jpeg" | "image/png";
  width: number;
  height: number;
  byteSize: number;
}

const COMPACT_QUALITY_STEPS = [0.82, 0.72, 0.62, 0.52] as const;
const DOWNSCALE_STEPS = [0.8, 0.65, 0.5] as const;
const DOWNSCALE_QUALITIES = [0.76, 0.64, 0.52] as const;

function tryEncodeCanvas(
  canvas: HTMLCanvasElement,
  mimeType: "image/webp" | "image/jpeg",
  quality: number,
): EncodedCanvasImage | null {
  const dataUrl = canvas.toDataURL(mimeType, quality);
  if (!dataUrl.startsWith(`data:${mimeType};base64,`)) return null;
  return {
    dataUrl,
    mimeType,
    width: canvas.width,
    height: canvas.height,
    byteSize: estimateDataUrlBytes(dataUrl),
  };
}

export function encodeCanvasWithinLimit(canvas: HTMLCanvasElement): EncodedCanvasImage | null {
  let bestWithinHardLimit: EncodedCanvasImage | null = null;
  const consider = (candidate: EncodedCanvasImage | null): EncodedCanvasImage | null => {
    if (!candidate || candidate.byteSize > MAX_FEEDBACK_ATTACHMENT_BYTES) return null;
    if (!bestWithinHardLimit || candidate.byteSize < bestWithinHardLimit.byteSize) {
      bestWithinHardLimit = candidate;
    }
    return candidate.byteSize <= TARGET_FEEDBACK_ATTACHMENT_BYTES ? candidate : null;
  };

  // Prefer WebP (sharp UI text at ~150-350 KB), falling back to JPEG if unsupported or larger.
  for (const mime of ["image/webp", "image/jpeg"] as const) {
    for (const quality of COMPACT_QUALITY_STEPS) {
      const hit = consider(tryEncodeCanvas(canvas, mime, quality));
      if (hit) return hit;
    }
  }

  for (const factor of DOWNSCALE_STEPS) {
    const w = Math.max(1, Math.round(canvas.width * factor));
    const h = Math.max(1, Math.round(canvas.height * factor));
    const scaled = document.createElement("canvas");
    scaled.width = w;
    scaled.height = h;
    const ctx = scaled.getContext("2d");
    if (!ctx) continue;
    ctx.drawImage(canvas, 0, 0, w, h);
    for (const mime of ["image/webp", "image/jpeg"] as const) {
      for (const quality of DOWNSCALE_QUALITIES) {
        const hit = consider(tryEncodeCanvas(scaled, mime, quality));
        if (hit) return hit;
      }
    }
  }

  if (bestWithinHardLimit) return bestWithinHardLimit;

  const pngUrl = canvas.toDataURL("image/png");
  const pngBytes = estimateDataUrlBytes(pngUrl);
  if (pngBytes <= MAX_FEEDBACK_ATTACHMENT_BYTES) {
    return { dataUrl: pngUrl, mimeType: "image/png", width: canvas.width, height: canvas.height, byteSize: pngBytes };
  }
  return null;
}

export function canvasPixelsEqual(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.byteLength !== b.byteLength) return false;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0 && a.byteLength % 4 === 0) {
    const u32A = new Uint32Array(a.buffer, a.byteOffset, a.byteLength / 4);
    const u32B = new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    for (let i = 0; i < u32A.length; i++) {
      if (u32A[i] !== u32B[i]) return false;
    }
    return true;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function compositeCaptureToAttachment(
  capture: FeedbackCaptureSnapshot,
  id: string,
): Promise<FeedbackAttachmentItem | null> {
  const hasShell = Boolean(capture.shell?.dataUrl);
  const hasEmbedded = Boolean(capture.embedded?.image.dataUrl);
  if (!hasShell && !hasEmbedded) return null;

  const [shellImg, embeddedImg] = await Promise.all([
    capture.shell?.dataUrl ? loadHtmlImage(capture.shell.dataUrl).catch(() => null) : Promise.resolve(null),
    capture.embedded?.image.dataUrl ? loadHtmlImage(capture.embedded.image.dataUrl).catch(() => null) : Promise.resolve(null),
  ]);
  if (!shellImg && !embeddedImg) return null;

  const logicalW = Math.max(1, capture.viewport.width || capture.shell?.width || capture.embedded?.bounds.width || shellImg?.naturalWidth || embeddedImg?.naturalWidth || 1280);
  const logicalH = Math.max(1, capture.viewport.height || capture.shell?.height || capture.embedded?.bounds.height || shellImg?.naturalHeight || embeddedImg?.naturalHeight || 800);

  // Preserve Retina clarity while capping the output long edge to <= 1920px.
  const nativeScale = shellImg && logicalW > 0
    ? Math.max(1, shellImg.naturalWidth / logicalW)
    : embeddedImg && capture.embedded?.bounds.width
      ? Math.max(1, embeddedImg.naturalWidth / capture.embedded.bounds.width)
      : 1;
  const rawW = shellImg ? logicalW * nativeScale : (embeddedImg?.naturalWidth ?? logicalW);
  const rawH = shellImg ? logicalH * nativeScale : (embeddedImg?.naturalHeight ?? logicalH);
  const shrink = Math.min(1, MAX_CAPTURE_LONG_EDGE / Math.max(rawW, rawH));

  const outW = Math.max(1, Math.round(rawW * shrink));
  const outH = Math.max(1, Math.round(rawH * shrink));
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  if (shellImg) {
    ctx.drawImage(shellImg, 0, 0, outW, outH);
    if (embeddedImg && capture.embedded) {
      const { x, y, width, height } = capture.embedded.bounds;
      const sx = outW / logicalW;
      const sy = outH / logicalH;
      ctx.drawImage(embeddedImg, x * sx, y * sy, width * sx, height * sy);
    }
  } else if (embeddedImg) {
    ctx.drawImage(embeddedImg, 0, 0, outW, outH);
  }

  const encoded = encodeCanvasWithinLimit(canvas);
  if (!encoded) return null;
  const ext = encoded.mimeType === "image/webp" ? "webp" : encoded.mimeType === "image/jpeg" ? "jpg" : "png";
  return {
    id,
    name: `screenshot.${ext}`,
    mimeType: encoded.mimeType,
    dataUrl: encoded.dataUrl,
    width: encoded.width,
    height: encoded.height,
    byteSize: encoded.byteSize,
    captured: true,
    redacted: false,
  };
}

const SUPPORTED_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export async function fileToFeedbackAttachment(
  file: File,
  id: string,
): Promise<FeedbackAttachmentItem | null> {
  const mimeType = file.type.toLowerCase();
  if (!SUPPORTED_MIMES.has(mimeType) || file.size <= 0 || file.size > MAX_FEEDBACK_ATTACHMENT_BYTES) {
    return null;
  }
  const dataUrl = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
  if (!dataUrl) return null;
  const img = await loadHtmlImage(dataUrl).catch(() => null);
  if (!img) return null;
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
  return {
    id,
    name: file.name?.trim() || `pasted-${Date.now()}.${ext}`,
    mimeType: mimeType as FeedbackAttachmentInput["mimeType"],
    dataUrl,
    width: img.naturalWidth,
    height: img.naturalHeight,
    byteSize: estimateDataUrlBytes(dataUrl),
    captured: false,
    redacted: false,
  };
}

export async function measureAttachment(
  input: FeedbackAttachmentInput,
  id: string,
): Promise<FeedbackAttachmentItem> {
  const img = await loadHtmlImage(input.dataUrl).catch(() => null);
  return {
    ...input,
    id,
    width: img?.naturalWidth ?? 0,
    height: img?.naturalHeight ?? 0,
    byteSize: estimateDataUrlBytes(input.dataUrl),
  };
}

/**
 * Irreversibly pixelates a canvas region aligned to a fixed grid of `blockSize` CSS/image pixels
 * by replacing every pixel inside each block with that block's averaged RGBA color.
 */
export function applyMosaicRect(
  ctx: CanvasRenderingContext2D,
  rawX: number,
  rawY: number,
  rawW: number,
  rawH: number,
  blockSize = DEFAULT_MOSAIC_BLOCK_SIZE,
): boolean {
  const canvasW = ctx.canvas.width;
  const canvasH = ctx.canvas.height;
  const step = Math.max(4, Math.round(blockSize));
  const x0 = Math.max(0, Math.floor(Math.min(rawX, rawX + rawW) / step) * step);
  const y0 = Math.max(0, Math.floor(Math.min(rawY, rawY + rawH) / step) * step);
  const x1 = Math.min(canvasW, Math.ceil(Math.max(rawX, rawX + rawW) / step) * step);
  const y1 = Math.min(canvasH, Math.ceil(Math.max(rawY, rawY + rawH) / step) * step);
  const regionW = x1 - x0;
  const regionH = y1 - y0;
  if (regionW <= 0 || regionH <= 0) return false;

  const imageData = ctx.getImageData(x0, y0, regionW, regionH);
  const pixels = imageData.data;

  for (let by = 0; by < regionH; by += step) {
    const bh = Math.min(step, regionH - by);
    for (let bx = 0; bx < regionW; bx += step) {
      const bw = Math.min(step, regionW - bx);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      const count = bw * bh;
      for (let py = by; py < by + bh; py++) {
        let offset = (py * regionW + bx) * 4;
        for (let px = 0; px < bw; px++) {
          r += pixels[offset];
          g += pixels[offset + 1];
          b += pixels[offset + 2];
          a += pixels[offset + 3];
          offset += 4;
        }
      }
      const avgR = Math.round(r / count);
      const avgG = Math.round(g / count);
      const avgB = Math.round(b / count);
      const avgA = Math.round(a / count);
      for (let py = by; py < by + bh; py++) {
        let offset = (py * regionW + bx) * 4;
        for (let px = 0; px < bw; px++) {
          pixels[offset] = avgR;
          pixels[offset + 1] = avgG;
          pixels[offset + 2] = avgB;
          pixels[offset + 3] = avgA;
          offset += 4;
        }
      }
    }
  }

  ctx.putImageData(imageData, x0, y0);
  return true;
}

export function applyMosaicBrush(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius = 20,
  blockSize = DEFAULT_MOSAIC_BLOCK_SIZE,
): boolean {
  return applyMosaicRect(ctx, cx - radius, cy - radius, radius * 2, radius * 2, blockSize);
}
