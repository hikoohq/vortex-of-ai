import { isBrowser } from "./html.js";
import { motion } from "./theme.js";

export type DissolveEffect = "partition" | "focusEdge";

export interface DissolveFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DissolveInsets = readonly [top: number, right: number, bottom: number, left: number];

export interface BurnPoint {
  x: number;
  y: number;
  offset: number;
}

export interface DissolveController {
  prepare(source: string, frame: DissolveFrame, insets: DissolveInsets): Promise<boolean>;
  play(
    effect: DissolveEffect,
    originX: number,
    originY: number,
    isValid?: () => boolean,
    durationMs?: number,
  ): Promise<void>;
  cancel(): void;
  isActive(): boolean;
  destroy(): void;
}

interface OffscreenLayer {
  layer: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  image: ImageData;
}

export const PARTITION_COLUMNS = 224;
export const PARTITION_ROWS = 140;
export const PARTITION_DURATION_MS = 1250;
export const TAB_PARTITION_DURATION_MS = 220;
export const TAB_BURN_DURATION_MS = 280;
export const PARTITION_STAGES = 19;
export const BURN_SPARK_TIMES = [310, 575, 795, 975, 1115, 1225, 1310, 1380] as const;

const activeCancelers = new Set<() => void>();

/** Synchronously cancels every active dissolve overlay (e.g. when a book page turn starts). */
export function cancelAllDissolves(): void {
  for (const stop of [...activeCancelers]) stop();
}

/** Registers an in-flight dissolve canceler so `cancelAllDissolves()` also aborts pending captures. */
export function registerDissolveCanceler(stop: () => void): () => void {
  activeCancelers.add(stop);
  return () => {
    activeCancelers.delete(stop);
  };
}

const clamp = (value: number): number => Math.max(0, Math.min(1, value));
const smooth = (value: number): number => value * value * (3 - 2 * value);

export function dissolveHash(x: number, y: number, seed: number): number {
  let value = Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed;
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

export function dissolveNoise(x: number, y: number, seed: number): number {
  const column = Math.floor(x);
  const row = Math.floor(y);
  const horizontal = smooth(x - column);
  const vertical = smooth(y - row);
  const upper =
    dissolveHash(column, row, seed) * (1 - horizontal) +
    dissolveHash(column + 1, row, seed) * horizontal;
  const lower =
    dissolveHash(column, row + 1, seed) * (1 - horizontal) +
    dissolveHash(column + 1, row + 1, seed) * horizontal;
  return upper * (1 - vertical) + lower * vertical;
}

export function planBurnPoints(
  width: number,
  height: number,
  startX: number,
  startY: number,
  speed: number,
  random: () => number = Math.random,
): BurnPoint[] {
  const diagonal = Math.hypot(width, height);
  const points: BurnPoint[] = [{ x: startX, y: startY, offset: 0 }];
  for (const time of BURN_SPARK_TIMES) {
    const offset = 6 + time * speed;
    let best = -Infinity;
    let candidate: BurnPoint | undefined;
    for (let attempt = 0; attempt < 28; attempt++) {
      const x = width * (0.06 + 0.88 * random());
      const y = height * (0.22 + 0.72 * random());
      let front = Infinity;
      let spacing = Infinity;
      for (const point of points) {
        const distance = Math.hypot(x - point.x, y - point.y);
        front = Math.min(front, point.offset + distance);
        spacing = Math.min(spacing, distance);
      }
      const room = Math.min(front - offset, spacing - diagonal * 0.11);
      if (room > best) {
        best = room;
        candidate = { x, y, offset };
      }
      if (room > diagonal * 0.12) break;
    }
    if (best > 17 && candidate) points.push(candidate);
  }
  return points;
}

function createBuffer(width: number, height: number): OffscreenLayer | null {
  const layer = document.createElement("canvas");
  layer.width = width;
  layer.height = height;
  const context = layer.getContext("2d");
  if (!context) return null;
  return { layer, context, image: context.createImageData(width, height) };
}

/**
 * 1:1 Canvas pixel dissolve renderer for real captured snapshots:
 * - `partition`: 224x140 dual-octave value-noise organic clusters, 4 staggered waves, 19 stages over 1250ms.
 * - `focusEdge`: 0.7x dual offscreen mask + scorch buffers, up to 8 secondary spark points, 3-band ember/char/scorch edge.
 */
export function createDissolveController(): DissolveController {
  let canvas: HTMLCanvasElement | null = null;
  let output: CanvasRenderingContext2D | null = null;
  let snapshot: HTMLImageElement | null = null;
  let cancelPlayback: (() => void) | null = null;
  let generation = 0;

  function ensureCanvas(): boolean {
    if (!isBrowser()) return false;
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.className = "paper-dissolve-canvas";
      canvas.setAttribute("aria-hidden", "true");
      output = canvas.getContext("2d");
    }
    if (!output) return false;
    if (!canvas.isConnected) document.body.appendChild(canvas);
    return true;
  }

  function detachCanvas(): void {
    if (output && canvas) {
      output.globalCompositeOperation = "source-over";
      output.clearRect(0, 0, canvas.width, canvas.height);
    }
    if (canvas?.isConnected) canvas.remove();
    if (canvas) {
      delete canvas.dataset.paperDissolveMode;
      delete canvas.dataset.paperDissolveState;
    }
  }

  function paintSnapshot(): void {
    if (!output || !canvas) return;
    output.globalCompositeOperation = "source-over";
    output.clearRect(0, 0, canvas.width, canvas.height);
    if (snapshot) output.drawImage(snapshot, 0, 0, canvas.width, canvas.height);
  }

  function maskSnapshot(mask: OffscreenLayer, scorch?: OffscreenLayer): void {
    if (!output || !canvas) return;
    paintSnapshot();
    output.globalCompositeOperation = "destination-in";
    output.drawImage(mask.layer, 0, 0, canvas.width, canvas.height);
    output.globalCompositeOperation = "source-over";
    if (scorch) output.drawImage(scorch.layer, 0, 0, canvas.width, canvas.height);
  }

  function createPartitionPainter(
    width: number,
    height: number,
    originX: number,
    originY: number,
    durationMs = PARTITION_DURATION_MS,
  ) {
    const columns = PARTITION_COLUMNS;
    const rows = PARTITION_ROWS;
    const mask = createBuffer(columns, rows);
    if (!mask) return () => false;
    const grain = new Float32Array(columns * rows);
    const starts = new Uint8Array(grain.length);
    const seed = Math.floor(Math.random() * 4294967296);
    const firstRadius = Math.max(1, Math.min(width, height) * 0.09);
    const farthest = Math.max(
      1,
      Math.hypot(Math.max(originX, width - originX), Math.max(originY, height - originY)),
    );
    for (let row = 0, index = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++, index++) {
        const horizontal = column / columns;
        const vertical = row / rows;
        const cluster =
          0.55 * dissolveNoise(horizontal * 3.35, vertical * 3.35, seed) +
          0.2475 * dissolveNoise(horizontal * 7.2025 + 11.7, vertical * 7.2025 + 5.9, seed + 131);
        const distance = Math.hypot(
          ((column + 0.5) * width) / columns - originX,
          ((row + 0.5) * height) / rows - originY,
        );
        const firstRegion = distance <= firstRadius * (0.72 + cluster * 0.7);
        const order = clamp(distance / farthest + (cluster - 0.4) * 0.4);
        starts[index] = firstRegion ? 0 : 1 + Math.min(3, Math.floor(order * 4));
        const fleck = dissolveHash(column, row, seed ^ 2654435761);
        grain[index] = firstRegion ? fleck * clamp(distance / (firstRadius * 0.5)) : fleck;
      }
    }
    const effectiveDuration = Math.max(1, durationMs);
    let stage = -1;
    const maskData = mask.image.data;
    const invStages = 1 / PARTITION_STAGES;
    return (elapsed: number): boolean => {
      if (elapsed >= effectiveDuration) return false;
      const nextStage = Math.floor((elapsed / effectiveDuration) * PARTITION_STAGES);
      if (nextStage === stage) return true;
      stage = nextStage;
      const stageFrac = (stage + 1) * invStages;
      for (let index = 0, byte = 3; index < grain.length; index++, byte += 4) {
        const local = clamp((stageFrac - starts[index] * 0.14) / 0.32);
        maskData[byte] = (255 * clamp((grain[index] - local * 1.03 + 0.03) / 0.03)) | 0;
      }
      mask.context.putImageData(mask.image, 0, 0);
      maskSnapshot(mask);
      return true;
    };
  }

  function createBurnPainter(
    width: number,
    height: number,
    x: number,
    y: number,
    durationMs?: number,
  ) {
    const scale = Math.min(0.55, 520 / Math.max(width, height, 1));
    const columns = Math.max(1, Math.ceil(width * scale));
    const rows = Math.max(1, Math.ceil(height * scale));
    const mask = createBuffer(columns, rows);
    const scorch = createBuffer(columns, rows);
    if (!mask || !scorch) return () => false;
    const alpha = mask.image.data;
    const edge = scorch.image.data;
    for (let byte = 3; byte < alpha.length; byte += 4) alpha[byte] = 255;
    mask.context.putImageData(mask.image, 0, 0);

    const speed = Math.hypot(width, height) * 0.00016;
    const points = planBurnPoints(width, height, x, y, speed);
    const pointCount = points.length;
    const px = new Float32Array(pointCount);
    const py = new Float32Array(pointCount);
    const poff = new Float32Array(pointCount);
    for (let i = 0; i < pointCount; i++) {
      px[i] = points[i].x;
      py[i] = points[i].y;
      poff[i] = points[i].offset;
    }

    const threshold = new Float32Array(columns * rows);
    const grain = new Float32Array(threshold.length);
    const rowMin = new Float32Array(rows);
    const rowMax = new Float32Array(rows);
    const rowState = new Uint8Array(rows);
    const seed = Math.floor(Math.random() * 1000000);
    const noiseSeed = Math.imul(87, 374761393) + Math.imul(53, 668265263) + seed;
    const inv37 = 1 / 37;
    const inv11 = 1 / 11;
    const inv91 = 1 / 91;
    const colScale = width / columns;
    const rowScale = height / rows;
    let farthest = 0;
    for (let row = 0, index = 0; row < rows; row++) {
      const pixelY = (row + 0.5) * rowScale;
      const ny37 = pixelY * inv37;
      const ny11 = pixelY * inv11;
      let rMin = Infinity;
      let rMax = -Infinity;
      for (let column = 0; column < columns; column++, index++) {
        const pixelX = (column + 0.5) * colScale;
        const fleck = dissolveHash(column + 87, row + 53, seed);
        const roughness =
          66 * (dissolveNoise(pixelX * inv37, ny37, noiseSeed) - 0.5) +
          25 * (dissolveNoise(pixelX * inv11, ny11, noiseSeed + 181) - 0.5) +
          9 * (fleck - 0.5);
        let arrival = Infinity;
        for (let i = 0; i < pointCount; i++) {
          const horizontal = pixelX - px[i];
          const vertical = pixelY - py[i];
          const distance = Math.sqrt(horizontal * horizontal + vertical * vertical);
          const ramp = distance < 91 ? distance * inv91 : 1;
          const candidate = poff[i] + distance + roughness * ramp;
          if (candidate < arrival) arrival = candidate;
        }
        threshold[index] = arrival;
        grain[index] = fleck;
        if (arrival < rMin) rMin = arrival;
        if (arrival > rMax) rMax = arrival;
      }
      rowMin[row] = rMin;
      rowMax[row] = rMax;
      if (rMax > farthest) farthest = rMax;
    }

    const playSpeed =
      typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
        ? Math.max(speed, (farthest + 16) / durationMs)
        : speed;
    const rowBytes = columns * 4;
    return (elapsed: number): boolean => {
      const reach = 6 + playSpeed * elapsed;
      if (reach >= farthest + 3) return false;
      let dirtyTop = rows;
      let dirtyBottom = -1;
      for (let row = 0; row < rows; row++) {
        if (rowState[row] === 2) continue;
        if (rowMin[row] - reach > 14) continue;
        if (row < dirtyTop) dirtyTop = row;
        dirtyBottom = row;
        const startIndex = row * columns;
        const startByte = row * rowBytes;
        if (rowMax[row] - reach < -2.4) {
          alpha.fill(0, startByte, startByte + rowBytes);
          edge.fill(0, startByte, startByte + rowBytes);
          rowState[row] = 2;
          continue;
        }
        rowState[row] = 1;
        for (let column = 0, index = startIndex, byte = startByte; column < columns; column++, index++, byte += 4) {
          const gap = threshold[index] - reach;
          if (gap > 14) continue;
          if (gap < -2.4) {
            if (alpha[byte + 3] | edge[byte + 3]) {
              alpha[byte + 3] = 0;
              edge[byte + 3] = 0;
            }
            continue;
          }
          const fleck = grain[index];
          alpha[byte + 3] = gap >= 1.2 ? 255 : gap <= -1 ? 0 : ((255 * (gap + 1)) / 2.2) | 0;
          if (gap < 1.9) {
            const ember = fleck > 0.34;
            edge[byte] = ember ? 224 : 117;
            edge[byte + 1] = ember ? 120 : 53;
            edge[byte + 2] = ember ? 53 : 26;
            const fade = gap >= 0.5 ? 1 : (gap + 2.4) / 2.9;
            edge[byte + 3] = (231 * fade * (0.41 + fleck * 0.59)) | 0;
          } else if (gap < 6.2) {
            edge[byte] = (57 + fleck * 36) | 0;
            edge[byte + 1] = (29 + fleck * 18) | 0;
            edge[byte + 2] = (14 + fleck * 10) | 0;
            edge[byte + 3] = ((219 - (gap - 2) * 25) * (0.77 + fleck * 0.23)) | 0;
          } else {
            const u = 1 - (gap - 6.2) / 7.8;
            edge[byte] = 132;
            edge[byte + 1] = 68;
            edge[byte + 2] = 30;
            edge[byte + 3] = (106 * u * Math.sqrt(u) * (0.45 + fleck * 0.55)) | 0;
          }
        }
      }
      if (dirtyBottom >= dirtyTop) {
        const dirtyHeight = dirtyBottom - dirtyTop + 1;
        mask.context.putImageData(mask.image, 0, 0, 0, dirtyTop, columns, dirtyHeight);
        scorch.context.putImageData(scorch.image, 0, 0, 0, dirtyTop, columns, dirtyHeight);
        maskSnapshot(mask, scorch);
      }
      return true;
    };
  }

  function cancel(): void {
    generation++;
    cancelPlayback?.();
    snapshot = null;
    detachCanvas();
    activeCancelers.delete(cancel);
  }

  async function prepare(
    source: string,
    frame: DissolveFrame,
    insets: DissolveInsets,
  ): Promise<boolean> {
    cancel();
    if (!isBrowser() || frame.width <= 0 || frame.height <= 0) return false;
    const request = generation;
    const image = new Image();
    image.src = source;
    try {
      await image.decode();
    } catch {
      return false;
    }
    if (request !== generation || image.naturalWidth <= 0 || image.naturalHeight <= 0) return false;
    if (!ensureCanvas() || !canvas) return false;
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const hasInset = insets.some((value) => value > 0);
    Object.assign(canvas.style, {
      left: `${frame.x}px`,
      top: `${frame.y}px`,
      width: `${frame.width}px`,
      height: `${frame.height}px`,
      clipPath: hasInset ? `inset(${insets.map((value) => `${value}px`).join(" ")})` : "none",
    });
    canvas.dataset.paperDissolveState = "prepared";
    delete canvas.dataset.paperDissolveMode;
    snapshot = image;
    activeCancelers.add(cancel);
    paintSnapshot();
    return true;
  }

  function play(
    effect: DissolveEffect,
    originX: number,
    originY: number,
    isValid?: () => boolean,
    durationMs?: number,
  ): Promise<void> {
    if (!snapshot || !canvas || !output) return Promise.resolve();
    const { width, height } = canvas.getBoundingClientRect();
    if (width <= 0 || height <= 0) {
      cancel();
      return Promise.resolve();
    }
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const startX = clamp(originX / width) * width;
    const startY = clamp(originY / height) * height;
    const reduced =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : { matches: false };
    if (reduced.matches || motion.reduced() || (isValid && !isValid())) {
      cancel();
      return Promise.resolve();
    }
    canvas.dataset.paperDissolveMode = effect;
    canvas.dataset.paperDissolveState = "playing";
    const paint =
      effect === "focusEdge"
        ? createBurnPainter(width, height, startX, startY, durationMs)
        : createPartitionPainter(width, height, startX, startY, durationMs);
    return new Promise((resolve) => {
      const started = performance.now();
      let frame = 0;
      cancelPlayback = () => {
        cancelAnimationFrame(frame);
        cancelPlayback = null;
        resolve();
      };
      function draw(now: number): void {
        if (
          !reduced.matches &&
          !motion.reduced() &&
          viewportWidth === window.innerWidth &&
          viewportHeight === window.innerHeight &&
          (!isValid || isValid()) &&
          paint(Math.max(0, now - started))
        ) {
          frame = requestAnimationFrame(draw);
          return;
        }
        cancel();
      }
      draw(started);
    });
  }

  function isActive(): boolean {
    return Boolean(snapshot || cancelPlayback || canvas?.isConnected);
  }

  function destroy(): void {
    cancel();
    canvas = null;
    output = null;
  }

  return { prepare, play, cancel, isActive, destroy };
}
