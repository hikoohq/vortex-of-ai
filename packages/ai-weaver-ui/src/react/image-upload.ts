import { tr } from "../i18n.js";

export type AllowedRasterMime = "image/png" | "image/jpeg" | "image/webp";
export type ChatImageUploadMime = AllowedRasterMime | "image/gif";

export const AVATAR_MAX_INPUT_BYTES = 20 * 1024 * 1024;
export const AVATAR_MAX_UPLOAD_BYTES = 512 * 1024;
export const AVATAR_MAX_DIMENSION = 384;
export const AVATAR_WEBP_QUALITIES = [0.88, 0.72, 0.56] as const;

export const CHAT_IMAGE_MAX_INPUT_BYTES = 12 * 1024 * 1024;
export const CHAT_IMAGE_COMPRESS_THRESHOLD_BYTES = 1536 * 1024;
export const CHAT_IMAGE_STANDARD_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const CHAT_IMAGE_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const CHAT_IMAGE_MAX_DIMENSION = 2048;
export const CHAT_IMAGE_WEBP_QUALITIES = [0.86, 0.72, 0.56] as const;

const ALLOWED_RASTER_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp"]);
const ALLOWED_CHAT_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface PreparedImageUpload {
  dataBase64: string;
  mimeType: AllowedRasterMime;
  bytes: number;
  width?: number;
  height?: number;
  compressed: boolean;
}

export interface PreparedChatImageUpload {
  dataBase64: string;
  mimeType: ChatImageUploadMime;
  bytes: number;
  width?: number;
  height?: number;
  name?: string;
  compressed: boolean;
}

export interface PrepareRasterImageOptions {
  maxInputBytes: number;
  maxUploadBytes: number;
  maxDimension: number;
  webpQualities: readonly number[];
}

export type PrepareAvatarUploadOptions = Partial<PrepareRasterImageOptions>;

export interface PrepareChatImageUploadOptions {
  maxInputBytes?: number;
  compressThresholdBytes?: number;
  maxUploadBytes?: number;
  maxDimension?: number;
  webpQualities?: readonly number[];
  /** When true, skips forced downscale/recompression for valid images <= maxUploadBytes (default 10 MiB). */
  preserveOriginal?: boolean;
}

/** Inspects file header magic bytes to confirm PNG, JPEG, or WebP raster format. */
export function detectRasterImageMime(bytes: Uint8Array): AllowedRasterMime | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/** Inspects file header magic bytes to confirm PNG, JPEG, WebP, or GIF image format. */
export function detectChatImageMime(bytes: Uint8Array): ChatImageUploadMime | null {
  const raster = detectRasterImageMime(bytes);
  if (raster) return raster;
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

/** Sanitizes an attachment filename to a single control-free line (max 120 code points). */
export function sanitizeAttachmentName(name?: string): string | undefined {
  if (!name) return undefined;
  const cleaned = name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, 120).join("");
}

/** Scales dimensions proportionally to fit within `maxDimension` without upscaling. */
export function computeFitDimensions(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const limit = Math.max(1, Math.round(maxDimension));
  const longest = Math.max(safeW, safeH);
  if (longest <= limit) return { width: safeW, height: safeH };
  const ratio = limit / longest;
  return {
    width: Math.max(1, Math.round(safeW * ratio)),
    height: Math.max(1, Math.round(safeH * ratio)),
  };
}

/** Converts bytes to base64 without overflowing call stacks on large files. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa !== "function") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
}

function hasBrowserImageDecoder(): boolean {
  return (
    typeof createImageBitmap === "function" ||
    (typeof Image === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function")
  );
}

async function decodeRasterImage(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          dispose: () => bitmap.close(),
        };
      }
      bitmap.close();
    } catch {
      // Fall through to HTMLImageElement fallback.
    }
  }

  if (typeof Image === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("decode-error"));
        el.src = url;
      });
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width > 0 && height > 0) {
        return { source: img, width, height, dispose: () => URL.revokeObjectURL(url) };
      }
      URL.revokeObjectURL(url);
    } catch {
      URL.revokeObjectURL(url);
    }
  }

  throw new Error(tr("shared.imageUpload.decodeFailed", "无法解析所选图片，文件可能已损坏或格式不受支持。"));
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function encodeScaledWebp(
  decoded: DecodedImage,
  maxDimension: number,
  qualities: readonly number[],
  maxUploadBytes: number,
  allowJpegFallback = false,
): Promise<PreparedImageUpload | null> {
  if (typeof document === "undefined") {
    throw new Error(
      tr("shared.imageUpload.canvasUnavailable", "当前环境不支持图片压缩，请先将图片压缩至 {maxKb} KB 以内再上传。", {
        maxKb: Math.round(maxUploadBytes / 1024),
      }),
    );
  }
  const { width, height } = computeFitDimensions(decoded.width, decoded.height, maxDimension);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error(
      tr("shared.imageUpload.canvasUnavailable", "当前环境不支持图片压缩，请先将图片压缩至 {maxKb} KB 以内再上传。", {
        maxKb: Math.round(maxUploadBytes / 1024),
      }),
    );
  }
  try {
    // Keep canvas background transparent to preserve PNG/WebP alpha channels.
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(decoded.source, 0, 0, width, height);

    const targetMimes = allowJpegFallback ? (["image/webp", "image/jpeg"] as const) : (["image/webp"] as const);
    for (const targetMime of targetMimes) {
      for (const quality of qualities) {
        const encoded = await canvasToBlob(canvas, targetMime, quality);
        if (!encoded || encoded.size <= 0 || encoded.size > maxUploadBytes) continue;
        const outBytes = new Uint8Array(await encoded.arrayBuffer());
        const outMime = detectRasterImageMime(outBytes);
        if (!outMime) continue;
        return {
          dataBase64: bytesToBase64(outBytes),
          mimeType: outMime,
          bytes: outBytes.byteLength,
          width,
          height,
          compressed: true,
        };
      }
    }
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function prepareRasterImageUpload(
  file: Blob,
  opts: PrepareRasterImageOptions,
): Promise<PreparedImageUpload> {
  if (!file || file.size <= 0) {
    throw new Error(tr("shared.imageUpload.empty", "所选图片文件为空，请重新选择。"));
  }
  if (file.size > opts.maxInputBytes) {
    throw new Error(
      tr("shared.imageUpload.tooLarge", "图片超过 {maxMb} MB 上限，请选择更小的图片。", {
        maxMb: Math.max(1, Math.round(opts.maxInputBytes / (1024 * 1024))),
      }),
    );
  }
  const declaredType = file.type.trim().toLowerCase();
  if (declaredType && !ALLOWED_RASTER_MIMES.has(declaredType)) {
    throw new Error(
      tr("shared.imageUpload.unsupportedType", "仅支持 PNG、JPEG 或 WebP 光栅图片（不支持 SVG 或 GIF）。"),
    );
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  if (rawBytes.byteLength <= 0) {
    throw new Error(tr("shared.imageUpload.empty", "所选图片文件为空，请重新选择。"));
  }
  if (rawBytes.byteLength > opts.maxInputBytes) {
    throw new Error(
      tr("shared.imageUpload.tooLarge", "图片超过 {maxMb} MB 上限，请选择更小的图片。", {
        maxMb: Math.max(1, Math.round(opts.maxInputBytes / (1024 * 1024))),
      }),
    );
  }
  const detectedMime = detectRasterImageMime(rawBytes);
  if (!detectedMime) {
    throw new Error(
      tr("shared.imageUpload.unsupportedType", "仅支持 PNG、JPEG 或 WebP 光栅图片（不支持 SVG 或 GIF）。"),
    );
  }

  if (rawBytes.byteLength <= opts.maxUploadBytes) {
    let dimensions: { width: number; height: number } | undefined;
    if (hasBrowserImageDecoder()) {
      const verified = await decodeRasterImage(new Blob([rawBytes], { type: detectedMime }));
      dimensions = { width: verified.width, height: verified.height };
      verified.dispose();
    }
    return {
      dataBase64: bytesToBase64(rawBytes),
      mimeType: detectedMime,
      bytes: rawBytes.byteLength,
      ...(dimensions ?? {}),
      compressed: false,
    };
  }

  const decoded = await decodeRasterImage(new Blob([rawBytes], { type: detectedMime }));
  const allowJpegFallback = detectedMime === "image/jpeg";
  try {
    const primary = await encodeScaledWebp(decoded, opts.maxDimension, opts.webpQualities, opts.maxUploadBytes, allowJpegFallback);
    if (primary) return primary;

    const fallbackDim = Math.max(128, Math.round(opts.maxDimension * 0.65));
    const lowestQuality = opts.webpQualities[opts.webpQualities.length - 1] ?? 0.56;
    const secondary = await encodeScaledWebp(decoded, fallbackDim, [lowestQuality], opts.maxUploadBytes, allowJpegFallback);
    if (secondary) return secondary;
  } finally {
    decoded.dispose();
  }

  throw new Error(
    tr("shared.imageUpload.compressTooLarge", "图片压缩后仍超过 {maxKb} KB 上限，请换用更简洁的图片。", {
      maxKb: Math.round(opts.maxUploadBytes / 1024),
    }),
  );
}

/**
 * Validates and prepares an avatar image for `avatars.import`:
 * accepts PNG/JPEG/WebP up to 20 MB, passes files <= 512 KB straight through,
 * and auto-scales larger images to <= 384x384 WebP (preserving alpha) on a quality ladder.
 */
export function prepareAvatarUpload(
  file: Blob,
  options: PrepareAvatarUploadOptions = {},
): Promise<PreparedImageUpload> {
  return prepareRasterImageUpload(file, {
    maxInputBytes: options.maxInputBytes ?? AVATAR_MAX_INPUT_BYTES,
    maxUploadBytes: options.maxUploadBytes ?? AVATAR_MAX_UPLOAD_BYTES,
    maxDimension: options.maxDimension ?? AVATAR_MAX_DIMENSION,
    webpQualities: options.webpQualities ?? AVATAR_WEBP_QUALITIES,
  });
}

/**
 * Validates and prepares a chat image attachment for `attachments.upload` / `attachments.uploadChunk`:
 * accepts PNG/JPEG/WebP/GIF up to 12 MiB; passes GIF straight through (<= 10 MiB, preserving animation);
 * when `preserveOriginal` is true, passes any valid image <= 10 MiB straight through without forced compression;
 * otherwise compresses static images > 1.5 MiB or > 2048px on a quality ladder toward <= 2 MiB (max 10 MiB).
 */
export async function prepareChatImageUpload(
  file: Blob,
  options: PrepareChatImageUploadOptions = {},
): Promise<PreparedChatImageUpload> {
  const preserveOriginal = options.preserveOriginal === true;
  const maxUploadBytes = options.maxUploadBytes ?? CHAT_IMAGE_MAX_UPLOAD_BYTES;
  const maxInputBytes = options.maxInputBytes ?? (preserveOriginal ? maxUploadBytes : CHAT_IMAGE_MAX_INPUT_BYTES);
  const compressThresholdBytes = options.compressThresholdBytes ?? CHAT_IMAGE_COMPRESS_THRESHOLD_BYTES;
  const standardCompressTarget = Math.min(CHAT_IMAGE_STANDARD_MAX_UPLOAD_BYTES, maxUploadBytes);
  const maxDimension = options.maxDimension ?? CHAT_IMAGE_MAX_DIMENSION;
  const webpQualities = options.webpQualities ?? CHAT_IMAGE_WEBP_QUALITIES;

  if (!file || file.size <= 0) {
    throw new Error(tr("shared.imageUpload.empty", "所选图片文件为空，请重新选择。"));
  }
  if (file.size > maxInputBytes) {
    throw new Error(
      tr("shared.imageUpload.tooLarge", "图片超过 {maxMb} MB 上限，请选择更小的图片。", {
        maxMb: Math.max(1, Math.round(maxInputBytes / (1024 * 1024))),
      }),
    );
  }
  const declaredType = file.type.trim().toLowerCase();
  if (declaredType && !ALLOWED_CHAT_MIMES.has(declaredType)) {
    throw new Error(
      tr("shared.imageUpload.unsupportedChatType", "仅支持 PNG、JPEG、WebP 或 GIF 图片（不支持 SVG）。"),
    );
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  if (rawBytes.byteLength <= 0) {
    throw new Error(tr("shared.imageUpload.empty", "所选图片文件为空，请重新选择。"));
  }
  if (rawBytes.byteLength > maxInputBytes) {
    throw new Error(
      tr("shared.imageUpload.tooLarge", "图片超过 {maxMb} MB 上限，请选择更小的图片。", {
        maxMb: Math.max(1, Math.round(maxInputBytes / (1024 * 1024))),
      }),
    );
  }
  const detectedMime = detectChatImageMime(rawBytes);
  if (!detectedMime) {
    throw new Error(
      tr("shared.imageUpload.unsupportedChatType", "仅支持 PNG、JPEG、WebP 或 GIF 图片（不支持 SVG）。"),
    );
  }

  const rawName = "name" in file && typeof (file as File).name === "string" ? (file as File).name : undefined;
  const name = sanitizeAttachmentName(rawName);
  const namePatch = name ? { name } : {};

  if (detectedMime === "image/gif") {
    if (rawBytes.byteLength > maxUploadBytes) {
      throw new Error(
        tr("shared.imageUpload.gifTooLarge", "GIF 图片超过 {maxMb} MB 上限，请换用更小的 GIF 或静态图片。", {
          maxMb: Math.max(1, Math.round(maxUploadBytes / (1024 * 1024))),
        }),
      );
    }
    let dims: { width: number; height: number } | undefined;
    if (hasBrowserImageDecoder()) {
      const verified = await decodeRasterImage(new Blob([rawBytes], { type: detectedMime }));
      dims = { width: verified.width, height: verified.height };
      verified.dispose();
    }
    return {
      dataBase64: bytesToBase64(rawBytes),
      mimeType: "image/gif",
      bytes: rawBytes.byteLength,
      ...(dims ?? {}),
      ...namePatch,
      compressed: false,
    };
  }

  if (preserveOriginal) {
    if (rawBytes.byteLength > maxUploadBytes) {
      throw new Error(
        tr("shared.imageUpload.tooLarge", "图片超过 {maxMb} MB 上限，请选择更小的图片。", {
          maxMb: Math.max(1, Math.round(maxUploadBytes / (1024 * 1024))),
        }),
      );
    }
    let dims: { width: number; height: number } | undefined;
    if (hasBrowserImageDecoder()) {
      const verified = await decodeRasterImage(new Blob([rawBytes], { type: detectedMime }));
      dims = { width: verified.width, height: verified.height };
      verified.dispose();
    }
    return {
      dataBase64: bytesToBase64(rawBytes),
      mimeType: detectedMime,
      bytes: rawBytes.byteLength,
      ...(dims ?? {}),
      ...namePatch,
      compressed: false,
    };
  }

  if (!hasBrowserImageDecoder()) {
    if (rawBytes.byteLength <= maxUploadBytes) {
      return {
        dataBase64: bytesToBase64(rawBytes),
        mimeType: detectedMime,
        bytes: rawBytes.byteLength,
        ...namePatch,
        compressed: false,
      };
    }
    throw new Error(
      tr("shared.imageUpload.canvasUnavailable", "当前环境不支持图片压缩，请先将图片压缩至 {maxKb} KB 以内再上传。", {
        maxKb: Math.round(maxUploadBytes / 1024),
      }),
    );
  }

  const decoded = await decodeRasterImage(new Blob([rawBytes], { type: detectedMime }));
  const allowJpegFallback = detectedMime === "image/jpeg";
  try {
    const oversizedDim = decoded.width > maxDimension || decoded.height > maxDimension;
    if (rawBytes.byteLength <= compressThresholdBytes && rawBytes.byteLength <= standardCompressTarget && !oversizedDim) {
      return {
        dataBase64: bytesToBase64(rawBytes),
        mimeType: detectedMime,
        bytes: rawBytes.byteLength,
        width: decoded.width,
        height: decoded.height,
        ...namePatch,
        compressed: false,
      };
    }

    const primary = await encodeScaledWebp(decoded, maxDimension, webpQualities, standardCompressTarget, allowJpegFallback);
    if (primary) return { ...primary, ...namePatch };

    const fallbackDim = Math.max(256, Math.round(maxDimension * 0.65));
    const lowestQuality = webpQualities[webpQualities.length - 1] ?? 0.56;
    const secondary = await encodeScaledWebp(decoded, fallbackDim, [lowestQuality], standardCompressTarget, allowJpegFallback);
    if (secondary) return { ...secondary, ...namePatch };

    if (maxUploadBytes > standardCompressTarget) {
      const relaxed = await encodeScaledWebp(decoded, maxDimension, webpQualities, maxUploadBytes, allowJpegFallback);
      if (relaxed) return { ...relaxed, ...namePatch };
    }
  } finally {
    decoded.dispose();
  }

  throw new Error(
    tr("shared.imageUpload.chatCompressTooLarge", "图片体积过大或格式不受支持，请裁剪后重试。"),
  );
}
