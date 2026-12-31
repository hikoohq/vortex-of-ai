import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AVATAR_MAX_INPUT_BYTES,
  AVATAR_MAX_UPLOAD_BYTES,
  CHAT_IMAGE_MAX_INPUT_BYTES,
  CHAT_IMAGE_MAX_UPLOAD_BYTES,
  bytesToBase64,
  computeFitDimensions,
  detectChatImageMime,
  detectRasterImageMime,
  prepareAvatarUpload,
  prepareChatImageUpload,
  sanitizeAttachmentName,
} from "./image-upload.js";
import { ChatAttachmentGallery, ChatImageLightbox } from "./chat-attachments.js";

const PNG_1X1 = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_HEADER = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const GIF_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

describe("#6 image-upload helpers and prepareAvatarUpload", () => {
  it("detects PNG, JPEG, and WebP magic bytes and rejects SVG/GIF/garbage", () => {
    assert.equal(detectRasterImageMime(PNG_HEADER), "image/png");
    assert.equal(detectRasterImageMime(JPEG_HEADER), "image/jpeg");
    assert.equal(detectRasterImageMime(WEBP_HEADER), "image/webp");
    assert.equal(detectRasterImageMime(GIF_HEADER), null);
    assert.equal(detectRasterImageMime(new TextEncoder().encode("<svg></svg>")), null);
    assert.equal(detectRasterImageMime(new Uint8Array([1, 2, 3])), null);
  });

  it("scales dimensions proportionally without upscaling", () => {
    assert.deepEqual(computeFitDimensions(200, 120, 384), { width: 200, height: 120 });
    assert.deepEqual(computeFitDimensions(1920, 1080, 384), { width: 384, height: 216 });
    assert.deepEqual(computeFitDimensions(1000, 2000, 384), { width: 192, height: 384 });
    assert.deepEqual(computeFitDimensions(4000, 10, 384), { width: 384, height: 1 });
  });

  it("passes valid <= 512 KB raster files through and rejects truncated small files when decoder is present", async () => {
    const res = await prepareAvatarUpload(new Blob([PNG_1X1], { type: "image/png" }));
    assert.deepEqual([res.mimeType, res.bytes, res.compressed, res.dataBase64], ["image/png", PNG_1X1.byteLength, false, bytesToBase64(PNG_1X1)]);
    const prev = (globalThis as Record<string, unknown>).createImageBitmap;
    let closed = 0;
    (globalThis as Record<string, unknown>).createImageBitmap = async (blob: Blob) => {
      if (blob.size < 24) throw new Error("truncated");
      return { width: 1, height: 1, close: () => { closed += 1; } };
    };
    try {
      const ok = await prepareAvatarUpload(new Blob([PNG_1X1], { type: "image/png" }));
      assert.deepEqual([ok.compressed, ok.width, ok.height, closed], [false, 1, 1, 1]);
      await assert.rejects(() => prepareAvatarUpload(new Blob([PNG_HEADER], { type: "image/png" })), /无法解析所选图片/);
    } finally {
      if (prev === undefined) delete (globalThis as Record<string, unknown>).createImageBitmap;
      else (globalThis as Record<string, unknown>).createImageBitmap = prev;
    }
  });

  it("rejects empty, > 20 MB, SVG, GIF, and disguised magic-byte files with clear Chinese messages", async () => {
    await assert.rejects(() => prepareAvatarUpload(new Blob([], { type: "image/png" })), /为空/);
    await assert.rejects(
      () => prepareAvatarUpload(new Blob(["<svg/>"], { type: "image/svg+xml" })),
      /仅支持 PNG、JPEG 或 WebP/,
    );
    await assert.rejects(
      () => prepareAvatarUpload(new Blob([GIF_HEADER], { type: "image/gif" })),
      /仅支持 PNG、JPEG 或 WebP/,
    );
    // Disguised SVG declaring image/png must fail magic-byte validation.
    await assert.rejects(
      () => prepareAvatarUpload(new Blob(["<svg/>"], { type: "image/png" })),
      /仅支持 PNG、JPEG 或 WebP/,
    );
    // Oversized (> maxInputBytes) rejected before reading.
    const fakeHuge = { size: AVATAR_MAX_INPUT_BYTES + 1, type: "image/png" } as Blob;
    await assert.rejects(() => prepareAvatarUpload(fakeHuge), /超过 20 MB/);
    // > 512 KB in headless Node without DOM reports decode/canvas failure cleanly.
    const bigPng = new Uint8Array(AVATAR_MAX_UPLOAD_BYTES + 32);
    bigPng.set(PNG_HEADER, 0);
    await assert.rejects(
      () => prepareAvatarUpload(new Blob([bigPng], { type: "image/png" })),
      /无法解析所选图片|不支持图片压缩/,
    );
  });

  it("prepares chat images (GIF passthrough <= 2MB, rejects >2MB GIF / >12MB / SVG) and renders gallery/lightbox", async () => {
    assert.equal(detectChatImageMime(GIF_HEADER), "image/gif");
    assert.equal(sanitizeAttachmentName("foo\n\rbar.png"), "foo bar.png");
    const gifRes = await prepareChatImageUpload(new File([GIF_HEADER], "anim.gif", { type: "image/gif" }));
    assert.deepEqual([gifRes.mimeType, gifRes.compressed, gifRes.name], ["image/gif", false, "anim.gif"]);
    const bigGif = new Uint8Array(CHAT_IMAGE_MAX_UPLOAD_BYTES + 16);
    bigGif.set(GIF_HEADER, 0);
    await assert.rejects(() => prepareChatImageUpload(new Blob([bigGif], { type: "image/gif" })), /GIF 图片超过 10 MB/);
    await assert.rejects(() => prepareChatImageUpload({ size: CHAT_IMAGE_MAX_INPUT_BYTES + 1, type: "image/png" } as Blob), /超过 12 MB/);
    await assert.rejects(() => prepareChatImageUpload(new Blob(["<svg/>"], { type: "image/svg+xml" })), /仅支持 PNG/);
    const atts = [
      { id: "aaaaaaaaaaaaaaaa.png", mimeType: "image/png" as const, bytes: 1024, width: 800, height: 600, name: "a.png" },
      { id: "bbbbbbbbbbbbbbbb.gif", mimeType: "image/gif" as const, bytes: 2048, name: "b.gif" },
    ];
    const html = renderToStaticMarkup(createElement(ChatAttachmentGallery, {
      attachments: atts,
      resolveSrc: (a) => a.id.startsWith("a") ? { status: "ready" as const, src: "blob:a" } : { status: "missing" as const },
    }));
    assert.match(html, /data-count="multi"/);
    assert.match(html, /blob:a/);
    assert.match(html, /图片文件已不存在/);
    const lb = renderToStaticMarkup(createElement(ChatImageLightbox, {
      open: true, images: atts, index: 0, onIndexChange: () => undefined, onClose: () => undefined,
      resolveSrc: () => ({ status: "ready" as const, src: "blob:a" }),
    }));
    assert.match(lb, /1 \/ 2/);
    assert.match(lb, /800×600/);
    assert.match(lb, /data-lightbox-control="image-mode"/);
  });

  it("preserves 6.5 MiB high-res original without forced compression when browser decoder is present and closes bitmap", async () => {
    const raw = new Uint8Array(Math.round(6.5 * 1024 * 1024));
    raw.set(PNG_HEADER, 0);
    const prev = (globalThis as Record<string, unknown>).createImageBitmap;
    let closed = 0;
    (globalThis as Record<string, unknown>).createImageBitmap = async () => ({
      width: 4096,
      height: 3072,
      close: () => { closed += 1; },
    });
    try {
      const res = await prepareChatImageUpload(new File([raw], "storyboard.png", { type: "image/png" }), {
        preserveOriginal: true,
      });
      assert.equal(res.compressed, false);
      assert.equal(res.mimeType, "image/png");
      assert.equal(res.bytes, raw.byteLength);
      assert.equal(res.width, 4096);
      assert.equal(res.height, 3072);
      assert.equal(res.name, "storyboard.png");
      assert.equal(closed, 1);
      // BEAR-03: rawBytes exposed directly so chunked upload skips full-image Base64 encode+decode roundtrip
      assert.ok(res.rawBytes instanceof Uint8Array);
      assert.equal(res.rawBytes.byteLength, raw.byteLength);
      assert.equal(Buffer.from(res.rawBytes.subarray(0, 8)).equals(Buffer.from(PNG_HEADER)), true);
    } finally {
      if (prev === undefined) delete (globalThis as Record<string, unknown>).createImageBitmap;
      else (globalThis as Record<string, unknown>).createImageBitmap = prev;
    }
  });

  it("rejects > 10 MiB images in preserveOriginal mode with clear size limit message", async () => {
    const oversized = { size: CHAT_IMAGE_MAX_UPLOAD_BYTES + 1, type: "image/png" } as Blob;
    await assert.rejects(
      () => prepareChatImageUpload(oversized, { preserveOriginal: true }),
      /图片超过 10 MB 上限/,
    );
  });
});
