#!/usr/bin/env node
/**
 * Reproducible vector generator for Hikoo's animated macOS/desktop tray book icon frames.
 *
 * Zero external dependencies (Node >= 20 built-ins only).
 * Defines all 7 animation keyframes on a shared 20x20 logical grid and renders pixel-aligned,
 * 16x16 supersampled pure-black RGBA template PNGs at both 1x (20x20) and @2x (40x40),
 * plus fallback tray.png / tray@2x.png copies of the open frame.
 *
 * Usage:
 *   node packages/ai-sky-shell/scripts/generate-tray-icons.mjs
 *   node packages/ai-sky-shell/scripts/generate-tray-icons.mjs --preview <path.png>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, "..", "desktop");

// ---------------------------------------------------------------------------
// Minimal deterministic RGBA PNG encoder (color_type=6, bit_depth=8)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// Analytical 2D vector geometry helpers (20x20 logical coordinate space)
// ---------------------------------------------------------------------------
function quadPoints(p0, p1, p2, steps = 28) {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    out.push([
      mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
      mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}

function buildPath(commands) {
  const pts = [];
  let cur = [0, 0];
  for (const cmd of commands) {
    const [op, ...args] = cmd;
    if (op === "M" || op === "L") {
      cur = [args[0], args[1]];
      pts.push(cur);
    } else if (op === "Q") {
      const seg = quadPoints(cur, [args[0], args[1]], [args[2], args[3]]);
      for (let i = 1; i < seg.length; i++) pts.push(seg[i]);
      cur = [args[2], args[3]];
    }
  }
  return pts;
}

function starPolygon(cx, cy, rx, ry, innerRatio = 0.24) {
  // Concave 4-pointed compass star echoing Hikoo's closed-cover & open-book emblem.
  const pts = [];
  const top = [cx, cy - ry];
  const right = [cx + rx, cy];
  const bottom = [cx, cy + ry];
  const left = [cx - rx, cy];
  const c1 = [cx + rx * innerRatio, cy - ry * innerRatio];
  const c2 = [cx + rx * innerRatio, cy + ry * innerRatio];
  const c3 = [cx - rx * innerRatio, cy + ry * innerRatio];
  const c4 = [cx - rx * innerRatio, cy - ry * innerRatio];
  const arcs = [
    quadPoints(top, c1, right, 16),
    quadPoints(right, c2, bottom, 16),
    quadPoints(bottom, c3, left, 16),
    quadPoints(left, c4, top, 16),
  ];
  for (const arc of arcs) {
    for (let i = 0; i < arc.length - 1; i++) pts.push(arc[i]);
  }
  return pts;
}

function distSqToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return (px - ax) ** 2 + (py - ay) ** 2;
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) ** 2 + (py - cy) ** 2;
}

function pointInStroke(px, py, pts, halfWidth) {
  const rSq = halfWidth * halfWidth;
  for (let i = 0; i < pts.length - 1; i++) {
    if (distSqToSegment(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= rSq) {
      return true;
    }
  }
  return false;
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function hitOp(op, px, py) {
  if (px < op.minX || px > op.maxX || py < op.minY || py > op.maxY) return false;
  if (op.kind === "stroke") return pointInStroke(px, py, op.pts, op.halfWidth);
  if (op.kind === "fill") return pointInPolygon(px, py, op.pts);
  return false;
}

function prepareOps(ops) {
  return ops.map((op) => {
    const pts = op.pts;
    const pad = op.kind === "stroke" ? op.halfWidth : 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return { ...op, minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad };
  });
}

function strokeOp(commands, width, mode = "add") {
  return { kind: "stroke", pts: buildPath(commands), halfWidth: width / 2, mode };
}

function fillOp(commandsOrPts, mode = "add") {
  const pts = Array.isArray(commandsOrPts[0]) && typeof commandsOrPts[0][0] === "string"
    ? buildPath(commandsOrPts)
    : commandsOrPts;
  return { kind: "fill", pts, mode };
}

function renderTemplateFrame(ops, size, samples = 16) {
  const prepared = prepareOps(ops);
  const rgba = new Uint8Array(size * size * 4);
  const scale = 20 / size;
  const invSamples = 1 / samples;
  const total = samples * samples;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        const y = (py + (sy + 0.5) * invSamples) * scale;
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) * invSamples) * scale;
          let ink = false;
          for (let k = 0; k < prepared.length; k++) {
            const op = prepared[k];
            if (op.mode === "add") {
              if (!ink && hitOp(op, x, y)) ink = true;
            } else if (ink && hitOp(op, x, y)) {
              ink = false;
            }
          }
          if (ink) covered++;
        }
      }
      const alpha = Math.round((covered / total) * 255);
      const idx = (py * size + px) * 4;
      // Pure black RGB for all pixels (macOS template mask + crisp cross-platform alpha).
      rgba[idx] = 0;
      rgba[idx + 1] = 0;
      rgba[idx + 2] = 0;
      rgba[idx + 3] = alpha < 3 ? 0 : alpha;
    }
  }
  return rgba;
}

// ---------------------------------------------------------------------------
// Shared open-book base geometry (anchored rock-solid across open & flip-1/2/3)
// Single clean SF-Symbols-grade contour: zero muddy double lines at 1x 20px.
// Outer walls at x=1.75 & x=18.25 -> 100% solid pixel columns on both 1x & @2x.
// ---------------------------------------------------------------------------
const PRIMARY_W = 1.5;
const SPINE_W = 1.3;
const FLIP_W = 1.35;

function openBookBaseOps() {
  return [
    // Crisp symmetric arched open-book contour (bottom spine at y=17.75 -> 1.5px safe margin)
    strokeOp(
      [
        ["M", 1.75, 16.2],
        ["L", 1.75, 8.8],
        ["Q", 5.8, 7.8, 10.0, 10.2],
        ["Q", 14.2, 7.8, 18.25, 8.8],
        ["L", 18.25, 16.2],
        ["Q", 14.2, 15.4, 10.0, 17.75],
        ["Q", 5.8, 15.4, 1.75, 16.2],
      ],
      PRIMARY_W,
    ),
    // Center spine crease
    strokeOp(
      [
        ["M", 10.0, 10.2],
        ["L", 10.0, 17.75],
      ],
      SPINE_W,
    ),
  ];
}

// ---------------------------------------------------------------------------
// All 7 animation keyframes (20x20 logical coordinate space)
// Motion arc:
//   closed (0%) -> half-1 (33%) -> half-2 (67%) -> open (100%)
//   open -> flip-1 (right lift) -> flip-2 (center billowing crest) -> flip-3 (left settle) -> open
// ---------------------------------------------------------------------------
const FRAMES = {
  // 1. Closed resting book (background / unfocused) — hardcover silhouette + cover compass star
  "tray-book-closed": () => [
    // Outer hardcover frame with rounded left spine and clean bottom page trough
    strokeOp(
      [
        ["M", 15.75, 14.25],
        ["L", 15.75, 3.0],
        ["Q", 15.75, 2.25, 15.0, 2.25],
        ["L", 5.8, 2.25],
        ["Q", 4.25, 2.25, 4.25, 3.85],
        ["L", 4.25, 16.1],
        ["Q", 4.25, 17.65, 5.75, 17.65],
        ["L", 15.75, 17.65],
      ],
      PRIMARY_W,
    ),
    // Front cover bottom edge curving cleanly into spine, leaving crisp 1.9px transparent page channel
    strokeOp(
      [
        ["M", 4.25, 15.7],
        ["Q", 4.35, 14.25, 5.8, 14.25],
        ["L", 15.75, 14.25],
      ],
      PRIMARY_W,
    ),
    // Crisp left vertical spine binding seam (aligned to col 6 at 1x)
    strokeOp(
      [
        ["M", 6.5, 2.6],
        ["L", 6.5, 13.9],
      ],
      1.0,
    ),
    // Hikoo 4-pointed compass star centered inside front cover [7..15] x [3..13.5]
    fillOp(starPolygon(11.0, 8.5, 2.55, 2.9, 0.22)),
  ],

  // 2. Half-open 1 (~33% open) — front cover lifted steeply leftward, narrow 3/4 opening, star waking
  "tray-book-half-1": () => [
    // Right page block standing taller and narrower than open (aligned x=15.75)
    strokeOp(
      [
        ["M", 8.8, 9.4],
        ["Q", 12.2, 7.0, 15.75, 7.8],
        ["L", 15.75, 15.6],
        ["Q", 12.3, 15.3, 8.8, 17.75],
      ],
      PRIMARY_W,
    ),
    // Front cover swinging steeply open to the left, occluding behind (aligned x=4.25)
    fillOp(
      [
        ["M", 8.8, 9.4],
        ["L", 4.4, 4.0],
        ["L", 4.1, 13.7],
        ["L", 8.8, 17.75],
      ],
      "erase",
    ),
    strokeOp(
      [
        ["M", 8.8, 17.75],
        ["Q", 6.4, 15.3, 4.25, 13.8],
        ["L", 4.25, 4.4],
        ["Q", 6.7, 5.9, 8.8, 9.4],
        ["L", 8.8, 17.75],
      ],
      PRIMARY_W,
    ),
    // Crisp small waking star pixel-aligned at (9.5, 4.5) just above the parting pages
    fillOp(starPolygon(9.5, 4.5, 1.95, 2.1, 0.24)),
  ],

  // 3. Half-open 2 (~67% open) — crisp lifted V-wings unfurling wider, star rising & growing
  "tray-book-half-2": () => [
    // Outer walls at x=3.25 & x=16.75 (exact pixel alignment on 1x & @2x!), visibly tilted upward
    strokeOp(
      [
        ["M", 3.25, 15.0],
        ["L", 3.25, 7.0],
        ["Q", 6.5, 7.0, 10.0, 10.3],
        ["Q", 13.5, 7.0, 16.75, 7.0],
        ["L", 16.75, 15.0],
        ["Q", 13.5, 14.9, 10.0, 17.75],
        ["Q", 6.5, 14.9, 3.25, 15.0],
      ],
      PRIMARY_W,
    ),
    strokeOp(
      [
        ["M", 10.0, 10.3],
        ["L", 10.0, 17.75],
      ],
      SPINE_W,
    ),
    // Rising star growing cleanly toward full hovering height
    fillOp(starPolygon(10.0, 4.25, 2.25, 2.45, 0.24)),
  ],

  // 4. Open resting book (foreground focused & fallback tray.png)
  "tray-book-open": () => [
    ...openBookBaseOps(),
    // Pixel-aligned y=3.5 horizontal rays, 0.8px safe top margin, 4.0px clean gap above spine valley
    fillOp(starPolygon(10.0, 3.65, 2.75, 2.8, 0.23)),
  ],

  // 5. Page flip 1 — right page peeling cleanly up (~40 deg) from right stack
  "tray-book-flip-1": () => [
    ...openBookBaseOps(),
    // Cleanly occlude underlying right-page top arch behind the lifting sheet
    fillOp(
      [
        ["M", 10.0, 10.2],
        ["Q", 12.1, 6.4, 14.5, 6.4],
        ["L", 14.5, 14.1],
        ["Q", 12.3, 15.0, 10.0, 17.75],
      ],
      "erase",
    ),
    // Crisp lifted page aligned at x=14.5 (generous 3.75px gap to resting right wall x=18.25)
    strokeOp(
      [
        ["M", 10.0, 10.2],
        ["Q", 12.1, 6.4, 14.5, 6.4],
        ["L", 14.5, 14.1],
        ["Q", 12.3, 15.0, 10.0, 17.75],
        ["L", 10.0, 10.2],
      ],
      FLIP_W,
    ),
    // Buoyant star floating slightly higher on the breeze
    fillOp(starPolygon(10.0, 3.5, 2.75, 2.75, 0.23)),
  ],

  // 6. Page flip 2 — billowing turning page cresting past center spine (~100 deg)
  "tray-book-flip-2": () => [
    ...openBookBaseOps(),
    // Occlude center-left area behind the billowing mid-turn page
    fillOp(
      [
        ["M", 10.0, 10.2],
        ["Q", 9.8, 7.0, 8.2, 6.6],
        ["Q", 7.1, 10.6, 7.6, 14.5],
        ["Q", 8.8, 15.8, 10.0, 17.75],
      ],
      "erase",
    ),
    // Sweeping wind-curved turning page bowing cleanly left of spine (clear transparent interior)
    strokeOp(
      [
        ["M", 10.0, 10.2],
        ["Q", 9.8, 7.0, 8.2, 6.6],
        ["Q", 7.1, 10.6, 7.6, 14.5],
        ["Q", 8.8, 15.8, 10.0, 17.75],
        ["L", 10.0, 10.2],
      ],
      FLIP_W,
    ),
    // Crisp star floating slightly higher (y=3.35, top tip y=0.8) with clean clearance above page apex
    fillOp(starPolygon(10.0, 3.35, 2.6, 2.55, 0.23)),
  ],

  // 7. Page flip 3 — turning page settling softly down (~140 deg) onto left stack
  "tray-book-flip-3": () => [
    ...openBookBaseOps(),
    // Cleanly occlude underlying left-page top arch behind the landing sheet
    fillOp(
      [
        ["M", 10.0, 10.2],
        ["Q", 7.9, 6.6, 5.5, 6.7],
        ["L", 5.5, 14.3],
        ["Q", 7.7, 15.1, 10.0, 17.75],
      ],
      "erase",
    ),
    // Mirror-echo landing page aligned at x=5.5 (generous 3.75px gap to resting left wall x=1.75)
    strokeOp(
      [
        ["M", 10.0, 10.2],
        ["Q", 7.9, 6.6, 5.5, 6.7],
        ["L", 5.5, 14.3],
        ["Q", 7.7, 15.1, 10.0, 17.75],
        ["L", 10.0, 10.2],
      ],
      FLIP_W,
    ),
    // Star gliding back toward resting height
    fillOp(starPolygon(10.0, 3.5, 2.75, 2.75, 0.23)),
  ],
};

const FRAME_ORDER = [
  "tray-book-closed",
  "tray-book-half-1",
  "tray-book-half-2",
  "tray-book-open",
  "tray-book-flip-1",
  "tray-book-flip-2",
  "tray-book-flip-3",
];

// ---------------------------------------------------------------------------
// Compact 5x7 bitmap font + preview contact-sheet renderer (--preview <path>)
// ---------------------------------------------------------------------------
const FONT_5X7 = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "-": [0, 0, 0, 31, 0, 0, 0],
  "+": [0, 4, 4, 31, 4, 4, 0],
  ">": [16, 8, 4, 2, 4, 8, 16],
  ":": [0, 4, 4, 0, 4, 4, 0],
  "/": [1, 2, 2, 4, 8, 8, 16],
  ".": [0, 0, 0, 0, 0, 12, 12],
  "(": [2, 4, 8, 8, 8, 4, 2],
  ")": [8, 4, 2, 2, 2, 4, 8],
  "@": [14, 17, 23, 21, 23, 16, 14],
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 6, 8, 16, 31],
  "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
};

function makeCanvas(width, height, bg) {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = bg[0];
    buf[i * 4 + 1] = bg[1];
    buf[i * 4 + 2] = bg[2];
    buf[i * 4 + 3] = 255;
  }
  return { width, height, buf };
}

function fillRect(canvas, x0, y0, w, h, color) {
  const xStart = Math.max(0, x0);
  const yStart = Math.max(0, y0);
  const xEnd = Math.min(canvas.width, x0 + w);
  const yEnd = Math.min(canvas.height, y0 + h);
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const i = (y * canvas.width + x) * 4;
      canvas.buf[i] = color[0];
      canvas.buf[i + 1] = color[1];
      canvas.buf[i + 2] = color[2];
      canvas.buf[i + 3] = 255;
    }
  }
}

function drawText(canvas, text, x0, y0, color, scale = 2) {
  let x = x0;
  for (const ch of text.toUpperCase()) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[" "];
    for (let r = 0; r < 7; r++) {
      const bits = glyph[r];
      for (let c = 0; c < 5; c++) {
        if ((bits >> (4 - c)) & 1) {
          fillRect(canvas, x + c * scale, y0 + r * scale, scale, scale, color);
        }
      }
    }
    x += 6 * scale;
  }
}

function blitTemplate(canvas, srcRgba, srcSize, dstX, dstY, zoom, tintRgb) {
  for (let sy = 0; sy < srcSize; sy++) {
    for (let sx = 0; sx < srcSize; sx++) {
      const a = srcRgba[(sy * srcSize + sx) * 4 + 3] / 255;
      if (a <= 0) continue;
      for (let zy = 0; zy < zoom; zy++) {
        const y = dstY + sy * zoom + zy;
        if (y < 0 || y >= canvas.height) continue;
        for (let zx = 0; zx < zoom; zx++) {
          const x = dstX + sx * zoom + zx;
          if (x < 0 || x >= canvas.width) continue;
          const i = (y * canvas.width + x) * 4;
          canvas.buf[i] = Math.round(tintRgb[0] * a + canvas.buf[i] * (1 - a));
          canvas.buf[i + 1] = Math.round(tintRgb[1] * a + canvas.buf[i + 1] * (1 - a));
          canvas.buf[i + 2] = Math.round(tintRgb[2] * a + canvas.buf[i + 2] * (1 - a));
        }
      }
    }
  }
}

function buildPreviewSheet(rendered) {
  const cols = FRAME_ORDER.length;
  const colW = 112;
  const padX = 28;
  const width = padX * 2 + cols * colW;
  const height = 678;
  const canvas = makeCanvas(width, height, [245, 245, 247]);

  const lightBar = [235, 236, 240];
  const lightBorder = [206, 208, 214];
  const darkBar = [30, 31, 36];
  const darkBorder = [58, 60, 68];
  const lightInk = [24, 24, 28];
  const darkInk = [244, 245, 248];
  const labelColor = [62, 66, 76];
  const shortLabels = ["CLOSED", "HALF-1", "HALF-2", "OPEN", "FLIP-1", "FLIP-2", "FLIP-3"];

  drawText(canvas, "HIKOO TRAY BOOK ANIMATION FRAMES (1X 20PX + @2X 40PX)", padX, 18, [20, 22, 28], 2);

  for (let c = 0; c < cols; c++) {
    const label = shortLabels[c];
    const labelW = label.length * 12 - 2;
    const cx = padX + c * colW + Math.floor((colW - labelW) / 2);
    drawText(canvas, label, cx, 48, labelColor, 2);
  }

  // Row 1: 1:1 Real 20px on Light & Dark macOS menu bar strips
  drawText(canvas, "1:1 REAL 20PX - LIGHT MENU BAR / DARK MENU BAR", padX, 78, labelColor, 1);
  fillRect(canvas, padX, 94, cols * colW, 28, lightBar);
  fillRect(canvas, padX, 94, cols * colW, 1, lightBorder);
  fillRect(canvas, padX, 121, cols * colW, 1, lightBorder);
  fillRect(canvas, padX, 130, cols * colW, 28, darkBar);
  fillRect(canvas, padX, 130, cols * colW, 1, darkBorder);
  fillRect(canvas, padX, 157, cols * colW, 1, darkBorder);
  for (let c = 0; c < cols; c++) {
    const name = FRAME_ORDER[c];
    const cx = padX + c * colW + Math.floor((colW - 20) / 2);
    blitTemplate(canvas, rendered[name].x1, 20, cx, 98, 1, lightInk);
    blitTemplate(canvas, rendered[name].x1, 20, cx, 134, 1, darkInk);
  }

  // Row 2: 1:1 Real 40px (@2x Retina) on Light & Dark bars
  drawText(canvas, "1:1 REAL 40PX (@2X RETINA) - LIGHT / DARK", padX, 174, labelColor, 1);
  fillRect(canvas, padX, 190, cols * colW, 52, lightBar);
  fillRect(canvas, padX, 190, cols * colW, 1, lightBorder);
  fillRect(canvas, padX, 241, cols * colW, 1, lightBorder);
  fillRect(canvas, padX, 250, cols * colW, 52, darkBar);
  fillRect(canvas, padX, 250, cols * colW, 1, darkBorder);
  fillRect(canvas, padX, 301, cols * colW, 1, darkBorder);
  for (let c = 0; c < cols; c++) {
    const name = FRAME_ORDER[c];
    const cx = padX + c * colW + Math.floor((colW - 40) / 2);
    blitTemplate(canvas, rendered[name].x2, 40, cx, 196, 1, lightInk);
    blitTemplate(canvas, rendered[name].x2, 40, cx, 256, 1, darkInk);
  }

  // Row 3: 4x Zoom of 1x (20px -> 80px) on Light & Dark cards
  drawText(canvas, "4X ZOOM OF 1X (20PX -> 80PX) - LIGHT / DARK", padX, 320, labelColor, 1);
  for (let c = 0; c < cols; c++) {
    const name = FRAME_ORDER[c];
    const cellX = padX + c * colW + 8;
    fillRect(canvas, cellX, 336, 96, 96, lightBorder);
    fillRect(canvas, cellX + 1, 337, 94, 94, lightBar);
    blitTemplate(canvas, rendered[name].x1, 20, cellX + 8, 344, 4, lightInk);

    fillRect(canvas, cellX, 440, 96, 96, darkBorder);
    fillRect(canvas, cellX + 1, 441, 94, 94, darkBar);
    blitTemplate(canvas, rendered[name].x1, 20, cellX + 8, 448, 4, darkInk);
  }

  // Row 4: 2x Zoom of @2x (40px -> 80px) on Light cards (Retina curve fidelity)
  drawText(canvas, "2X ZOOM OF @2X (40PX -> 80PX) - RETINA CURVE DETAIL", padX, 550, labelColor, 1);
  for (let c = 0; c < cols; c++) {
    const name = FRAME_ORDER[c];
    const cellX = padX + c * colW + 8;
    fillRect(canvas, cellX, 566, 96, 96, lightBorder);
    fillRect(canvas, cellX + 1, 567, 94, 94, lightBar);
    blitTemplate(canvas, rendered[name].x2, 40, cellX + 8, 574, 2, lightInk);
  }

  return encodePng(canvas.width, canvas.height, canvas.buf);
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
let previewPath = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--preview" && args[i + 1]) {
    previewPath = resolve(args[++i]);
  }
}

const rendered = {};
for (const name of FRAME_ORDER) {
  const ops = FRAMES[name]();
  const x1 = renderTemplateFrame(ops, 20, 16);
  const x2 = renderTemplateFrame(ops, 40, 16);
  rendered[name] = { x1, x2 };
  writeFileSync(join(desktopDir, `${name}.png`), encodePng(20, 20, x1));
  writeFileSync(join(desktopDir, `${name}@2x.png`), encodePng(40, 40, x2));
}

// Compatibility fallback: open resting frame -> tray.png / tray@2x.png
writeFileSync(join(desktopDir, "tray.png"), encodePng(20, 20, rendered["tray-book-open"].x1));
writeFileSync(join(desktopDir, "tray@2x.png"), encodePng(40, 40, rendered["tray-book-open"].x2));

if (previewPath) {
  mkdirSync(dirname(previewPath), { recursive: true });
  writeFileSync(previewPath, buildPreviewSheet(rendered));
  console.log(`Preview written to ${previewPath}`);
}

console.log(`Generated ${FRAME_ORDER.length * 2 + 2} tray PNGs in ${desktopDir}`);
