/*
 * MIT License — Copyright (c) 2026 JavocSoft (grabfold)
 * Pure TypeScript soft-sheet folding geometry and DOM renderer.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface ShadeStrip {
  x: number;
  y: number;
  angle: number;
  span: number;
  length: number;
}

export interface FoldGeometryInput {
  spine: "left" | "right";
  width: number;
  height: number;
  progress: number;
  grabY: number;
  lift: number;
}

export interface FoldGeometryResult {
  leaf: Point2D[];
  uncovered: Point2D[];
  flap: Point2D[];
  place: { x: number; y: number; angle: number };
  roll: ShadeStrip;
  cast: ShadeStrip;
  crease: { through: Point2D; normal: Point2D };
}

export interface FoldingSheetShading {
  shadow: number;
  gutter: number;
  lift: number;
}

const SHADOW_SPAN = 0.42;
const ROLL_SHARE = 0.75;
const LEAST_MOVE = 0.5;
const MAX_LEAN = 1.6;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function clipHalfPlane(polygon: readonly Point2D[], side: (pt: Point2D) => number): Point2D[] {
  const kept: Point2D[] = [];
  for (let index = 0; index < polygon.length; index++) {
    const from = polygon[index];
    const to = polygon[(index + 1) % polygon.length];
    const here = side(from);
    const there = side(to);
    if (here >= 0) kept.push(from);
    if (here >= 0 !== there >= 0) {
      const at = here / (here - there);
      kept.push({
        x: from.x + (to.x - from.x) * at,
        y: from.y + (to.y - from.y) * at,
      });
    }
  }
  return kept;
}

function reflect(point: Point2D, through: Point2D, normal: Point2D): Point2D {
  const square = normal.x * normal.x + normal.y * normal.y;
  const over = ((point.x - through.x) * normal.x + (point.y - through.y) * normal.y) / square;
  return {
    x: point.x - 2 * over * normal.x,
    y: point.y - 2 * over * normal.y,
  };
}

function makeStrip(through: Point2D, normal: Point2D, span: number, length: number): ShadeStrip {
  const size = Math.hypot(normal.x, normal.y);
  const acrossX = -normal.x / size;
  const acrossY = -normal.y / size;
  const alongX = -acrossY;
  const alongY = acrossX;
  return {
    x: through.x - alongX * (length / 2),
    y: through.y - alongY * (length / 2),
    angle: Math.atan2(acrossY, acrossX),
    span,
    length,
  };
}

export function foldGeometry(input: FoldGeometryInput): FoldGeometryResult {
  const { spine, width, height } = input;
  const progress = clamp(input.progress, 0, 1);

  const carried = Math.max(LEAST_MOVE, width * 2 * progress);
  const grab: Point2D = { x: spine === "left" ? width : 0, y: input.grabY };
  const reached = spine === "left" ? width - carried : carried;

  const spineX = spine === "left" ? 0 : width;
  const gap = reached - spineX;
  const roomAt = (cornerY: number): number => {
    const bound = Math.hypot(width, input.grabY - cornerY);
    return Math.sqrt(Math.max(0, bound * bound - gap * gap));
  };
  const fromTop = roomAt(0);
  const fromBottom = roomAt(height);

  const lean = MAX_LEAN * carried;
  const point: Point2D = {
    x: reached,
    y: clamp(
      input.grabY + input.lift,
      Math.max(-fromTop, height - fromBottom, input.grabY - lean),
      Math.min(fromTop, height + fromBottom, input.grabY + lean),
    ),
  };

  const normal: Point2D = { x: point.x - grab.x, y: point.y - grab.y };
  const middle: Point2D = {
    x: (grab.x + point.x) / 2,
    y: (grab.y + point.y) / 2,
  };

  const page: Point2D[] = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];

  const side = (at: Point2D): number =>
    (at.x - middle.x) * normal.x + (at.y - middle.y) * normal.y;

  const leaf = clipHalfPlane(page, side);
  const uncovered = clipHalfPlane(page, (at) => -side(at));

  const mirror = (at: Point2D): Point2D => ({ x: width - at.x, y: at.y });
  const carry = (at: Point2D): Point2D => reflect(mirror(at), middle, normal);

  const origin = carry({ x: 0, y: 0 });
  const along = carry({ x: 1, y: 0 });

  const depth = Math.sin(Math.PI * progress);
  const span = SHADOW_SPAN * width * depth;
  const reach = 2 * Math.hypot(width, height);
  const normLen = Math.hypot(normal.x, normal.y) || 1;

  return {
    leaf,
    uncovered,
    flap: uncovered.map(mirror),
    place: {
      x: origin.x,
      y: origin.y,
      angle: Math.atan2(along.y - origin.y, along.x - origin.x),
    },
    roll: makeStrip(mirror(middle), { x: -normal.x, y: normal.y }, span * ROLL_SHARE, reach),
    cast: makeStrip(middle, normal, span, reach),
    crease: {
      through: middle,
      normal: { x: normal.x / normLen, y: normal.y / normLen },
    },
  };
}

export function foldDepth(progress: number): number {
  return Math.sin(Math.PI * clamp(progress, 0, 1));
}

function polygonCss(points: readonly Point2D[]): string {
  if (points.length < 3) return "polygon(0 0, 0 0, 0 0)";
  return `polygon(${points.map((pt) => `${pt.x.toFixed(2)}px ${pt.y.toFixed(2)}px`).join(", ")})`;
}

function placeBand(
  band: HTMLElement,
  strip: ShadeStrip,
  gradient: string,
  updateHeight: boolean,
): void {
  band.style.width = `${strip.span.toFixed(2)}px`;
  if (updateHeight) band.style.height = `${strip.length.toFixed(2)}px`;
  band.style.transform = `translate(${strip.x.toFixed(2)}px, ${strip.y.toFixed(2)}px) rotate(${strip.angle.toFixed(4)}rad)`;
  band.style.backgroundImage = gradient;
}

function gutterGradient(side: "left" | "right", strength: number): string {
  if (strength <= 0) return "none";
  const towards = side === "left" ? "to right" : "to left";
  return `linear-gradient(${towards}, rgba(0,0,0,${strength}), rgba(0,0,0,${(
    strength * 0.34
  ).toFixed(3)}) 8%, rgba(0,0,0,0) 24%)`;
}

function createLayer(doc: Document, className: string): HTMLDivElement {
  const el = doc.createElement("div");
  el.className = className;
  el.style.position = "absolute";
  el.style.left = "0";
  el.style.top = "0";
  el.style.width = "100%";
  el.style.height = "100%";
  return el;
}

function createOverlay(doc: Document, className: string): HTMLSpanElement {
  const el = doc.createElement("span");
  el.className = className;
  el.style.position = "absolute";
  el.style.left = "0";
  el.style.top = "0";
  el.style.pointerEvents = "none";
  return el;
}

export class FoldingSheet {
  readonly root: HTMLDivElement;
  readonly restingSlot: HTMLDivElement;
  readonly turnedSlot: HTMLDivElement;

  private readonly cast: HTMLDivElement;
  private readonly castBand: HTMLSpanElement;
  private readonly leaf: HTMLDivElement;
  private readonly leafGutter: HTMLDivElement;
  private readonly flap: HTMLDivElement;
  private readonly flapGutter: HTMLDivElement;
  private readonly rollBand: HTMLSpanElement;
  private shading: FoldingSheetShading;
  private lastBandLength = "";
  private lastGutterKey = "";

  constructor(doc: Document, shading: FoldingSheetShading) {
    this.shading = shading;

    this.root = doc.createElement("div");
    this.root.className = "grabfold-sheet";
    this.root.setAttribute("aria-hidden", "true");
    Object.assign(this.root.style, {
      position: "absolute",
      top: "0",
      zIndex: "3",
      pointerEvents: "none",
      display: "none",
    });

    this.cast = createLayer(doc, "grabfold-cast");
    this.cast.style.pointerEvents = "none";
    this.cast.style.willChange = "clip-path";
    this.castBand = createOverlay(doc, "grabfold-band");
    this.castBand.style.transformOrigin = "0 0";
    this.castBand.style.willChange = "transform";
    this.cast.append(this.castBand);

    this.leaf = createLayer(doc, "grabfold-leaf");
    this.leaf.style.background = "var(--grabfold-paper, #fbf8f1)";
    this.leaf.style.overflow = "hidden";
    this.leaf.style.willChange = "clip-path";
    this.restingSlot = createLayer(doc, "grabfold-slot");
    this.leafGutter = createLayer(doc, "grabfold-gutter");
    this.leafGutter.style.pointerEvents = "none";
    this.leaf.append(this.restingSlot, this.leafGutter);

    this.flap = createLayer(doc, "grabfold-flap");
    this.flap.style.transformOrigin = "0 0";
    this.flap.style.overflow = "hidden";
    this.flap.style.willChange = "transform, clip-path";
    this.turnedSlot = createLayer(doc, "grabfold-slot");
    this.flapGutter = createLayer(doc, "grabfold-gutter");
    this.flapGutter.style.pointerEvents = "none";
    this.rollBand = createOverlay(doc, "grabfold-band");
    this.rollBand.style.transformOrigin = "0 0";
    this.rollBand.style.willChange = "transform";
    this.flap.append(this.turnedSlot, this.flapGutter, this.rollBand);

    this.root.append(this.cast, this.leaf, this.flap);
  }

  setShading(shading: FoldingSheetShading): void {
    this.shading = shading;
  }

  place(left: number, width: number, height: number): void {
    this.root.style.left = `${left}px`;
    this.root.style.width = `${width}px`;
    this.root.style.height = `${height}px`;
  }

  show(): void {
    this.root.style.display = "block";
  }

  hide(): void {
    this.root.style.display = "none";
  }

  draw(frame: FoldGeometryInput): void {
    const fold = foldGeometry(frame);
    const depth = foldDepth(frame.progress);
    const dark = this.shading.shadow * depth;
    const { spine } = frame;
    const bandLengthKey = fold.cast.length.toFixed(2);
    const updateBandHeight = bandLengthKey !== this.lastBandLength;
    if (updateBandHeight) this.lastBandLength = bandLengthKey;

    this.cast.style.clipPath = polygonCss(fold.uncovered);
    placeBand(
      this.castBand,
      fold.cast,
      `linear-gradient(to right, rgba(0,0,0,${dark.toFixed(3)}), rgba(0,0,0,0))`,
      updateBandHeight,
    );

    this.leaf.style.clipPath = polygonCss(fold.leaf);
    const gutterKey = `${spine}:${this.shading.gutter}`;
    if (gutterKey !== this.lastGutterKey) {
      this.lastGutterKey = gutterKey;
      this.leafGutter.style.background = gutterGradient(spine, this.shading.gutter);
      this.flapGutter.style.background = gutterGradient(
        spine === "left" ? "right" : "left",
        this.shading.gutter,
      );
    }

    this.flap.style.backgroundColor = `color-mix(in oklab, var(--grabfold-lift, #ffffff) ${(
      this.shading.lift * depth
    ).toFixed(1)}%, var(--grabfold-paper, #fbf8f1))`;
    this.flap.style.clipPath = polygonCss(fold.flap);
    this.flap.style.transform = `translate(${fold.place.x.toFixed(2)}px, ${fold.place.y.toFixed(2)}px) rotate(${fold.place.angle.toFixed(4)}rad)`;
    placeBand(
      this.rollBand,
      fold.roll,
      `linear-gradient(to right, rgba(0,0,0,${dark.toFixed(3)}) 0%, rgba(0,0,0,${(
        dark * 0.62
      ).toFixed(3)}) 7%, rgba(255,255,255,${(0.2 * depth).toFixed(3)}) 18%, rgba(0,0,0,${(
        dark * 0.4
      ).toFixed(3)}) 40%, rgba(0,0,0,0) 100%)`,
      updateBandHeight,
    );
  }
}
