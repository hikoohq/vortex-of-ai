import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BURN_SPARK_TIMES,
  PARTITION_COLUMNS,
  PARTITION_DURATION_MS,
  PARTITION_ROWS,
  PARTITION_STAGES,
  TAB_BURN_DURATION_MS,
  TAB_PARTITION_DURATION_MS,
  cancelAllDissolves,
  dissolveHash,
  dissolveNoise,
  planBurnPoints,
  registerDissolveCanceler,
} from "../dissolve.js";
import { alignCapturedFrame, resolveDissolveTarget, snapBookSheetGeometry } from "./tab-dissolve.js";

describe("dissolve pixel math helpers", () => {
  it("keeps exact 1:1 partition and spark schedule constants", () => {
    assert.equal(PARTITION_COLUMNS, 224);
    assert.equal(PARTITION_ROWS, 140);
    assert.equal(PARTITION_DURATION_MS, 1250);
    assert.equal(PARTITION_STAGES, 19);
    assert.deepEqual([...BURN_SPARK_TIMES], [310, 575, 795, 975, 1115, 1225, 1310, 1380]);
    assert.ok(TAB_PARTITION_DURATION_MS > 0 && TAB_PARTITION_DURATION_MS <= 300);
    assert.ok(TAB_BURN_DURATION_MS > 0 && TAB_BURN_DURATION_MS <= 320);
  });

  it("produces deterministic bounded hash and noise samples in [0, 1]", () => {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const h = dissolveHash(x, y, 42);
        const n = dissolveNoise(x * 0.37, y * 0.53, 42);
        assert.ok(h >= 0 && h <= 1);
        assert.ok(n >= 0 && n <= 1);
      }
    }
    assert.equal(dissolveHash(11, 23, 99), dissolveHash(11, 23, 99));
  });

  it("plans initial burn origin plus up to 8 secondary sparks with monotonic offsets", () => {
    let state = 1337;
    const seeded = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const speed = Math.hypot(1080, 700) * 0.00016;
    const points = planBurnPoints(1080, 700, 220, 40, speed, seeded);
    assert.ok(points.length >= 2 && points.length <= 9);
    assert.deepEqual(points[0], { x: 220, y: 40, offset: 0 });
    for (let i = 1; i < points.length; i++) {
      assert.ok(points[i].offset > points[i - 1].offset);
      assert.ok(points[i].x >= 1080 * 0.06 && points[i].x <= 1080 * 0.94);
      assert.ok(points[i].y >= 700 * 0.22 && points[i].y <= 700 * 0.94);
    }
  });
});

describe("snapBookSheetGeometry", () => {
  it("snaps subpixel book-sheet rect outward to integer DIPs with exact inward clip insets", () => {
    const geom = snapBookSheetGeometry(
      { left: 62.75, top: 125.5, right: 1143.25, bottom: 817 },
      { width: 1280, height: 860 },
    );
    assert.ok(geom);
    assert.deepEqual(geom.frame, { x: 62, y: 125, width: 1082, height: 692 });
    assert.deepEqual(geom.captureRect, geom.frame);
    assert.deepEqual(geom.insets, [0.5, 0.75, 0, 0.75]);
  });

  it("returns null for degenerate rects", () => {
    assert.equal(
      snapBookSheetGeometry({ left: 100, top: 100, right: 100, bottom: 200 }, { width: 1280, height: 860 }),
      null,
    );
  });

  it("cancels registered in-flight requests via cancelAllDissolves and unregisters cleanly", () => {
    let calls = 0;
    const unregister = registerDissolveCanceler(() => {
      calls += 1;
    });
    cancelAllDissolves();
    assert.equal(calls, 1);
    unregister();
    cancelAllDissolves();
    assert.equal(calls, 1);
  });

  it("aligns captured DIP bounds back to CSS px and recomputes exact sheet clip insets", () => {
    // zoom = 1.25: sheet [50.175, 100.4375, 914.45, 653.6], captured DIP [62, 125, 1082, 693] / 1.25
    const target = snapBookSheetGeometry(
      { left: 50.175, top: 100.4375, right: 914.45, bottom: 653.6 },
      { width: 1024, height: 688 },
    );
    assert.ok(target);
    const aligned = alignCapturedFrame(target, { x: 49.6, y: 100, width: 865.6, height: 554.4 });
    assert.deepEqual(aligned.frame, { x: 49.6, y: 100, width: 865.6, height: 554.4 });
    assert.ok(Math.abs(aligned.insets[0] - 0.4375) < 1e-9);
    assert.ok(Math.abs(aligned.insets[1] - 0.75) < 1e-9);
    assert.ok(Math.abs(aligned.insets[2] - 0.8) < 1e-9);
    assert.ok(Math.abs(aligned.insets[3] - 0.575) < 1e-9);
    // Fallback without bounds preserves snapped CSS frame and insets.
    assert.deepEqual(alignCapturedFrame(target), { frame: target.frame, insets: target.insets });
  });

  it("excludes the .paper-tablist strip from dissolve target bounds so the sliding ink bar stays visible (M4-4)", () => {
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const fakeTablist = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 1200, bottom: 42 }) };
    const fakeContainer = {
      querySelector: () => fakeTablist,
    } as unknown as HTMLElement;
    const fakeWorkArea = {
      contains: () => true,
      getBoundingClientRect: () => ({ left: 60, top: 100, right: 1140, bottom: 820 }),
    };
    (globalThis as Record<string, unknown>).window = { innerWidth: 1200, innerHeight: 900 };
    try {
      // Standalone / embedded view (no #work-area)
      (globalThis as Record<string, unknown>).document = { getElementById: () => null };
      const standalone = resolveDissolveTarget(fakeContainer);
      assert.ok(standalone);
      assert.equal(standalone.frame.y, 42);
      assert.equal(standalone.frame.height, 858);

      // Book-shell view (#work-area present, tablist bottom = 142)
      fakeTablist.getBoundingClientRect = () => ({ left: 60, top: 100, right: 1140, bottom: 142 });
      (globalThis as Record<string, unknown>).document = { getElementById: () => fakeWorkArea };
      const book = resolveDissolveTarget(fakeContainer);
      assert.ok(book);
      assert.equal(book.frame.y, 142);
      assert.equal(book.frame.height, 678);
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });
});
