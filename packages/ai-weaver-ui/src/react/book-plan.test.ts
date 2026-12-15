import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { computePageTurnSchedule, MAX_PAGE_TURN_SHEETS, planPageTurn } from "../book.js";

test("page turns cross every intermediate bookmark without a 2-sheet cap, and turn one sheet to/from home", () => {
  const pages = ["home", "a", "b", "c", "d", "e"];
  assert.deepEqual(planPageTurn(pages, "a", "b", "home"), { ids: ["a", "b"], targetId: "b", forward: true });
  assert.deepEqual(planPageTurn(pages, "a", "e", "home"), {
    ids: ["a", "b", "c", "d", "e"],
    targetId: "e",
    forward: true,
  });
  assert.deepEqual(planPageTurn(pages, "e", "a", "home"), {
    ids: ["e", "d", "c", "b", "a"],
    targetId: "a",
    forward: false,
  });
  assert.deepEqual(planPageTurn(pages, "home", "e", "home"), { ids: ["home", "e"], targetId: "e", forward: true });
  assert.deepEqual(planPageTurn(pages, "e", "home", "home"), { ids: ["e", "home"], targetId: "home", forward: false });
  assert.equal(planPageTurn(pages, "a", "a", "home"), null);
  assert.equal(planPageTurn(pages, "a", "missing", "home"), null);

  // Guardrail: very long bookmark rails stay bounded at MAX_PAGE_TURN_SHEETS while keeping source & target.
  const many = ["home", ...Array.from({ length: 16 }, (_, i) => `p${i + 1}`)];
  const longPlan = planPageTurn(many, "p1", "p16", "home");
  assert.ok(longPlan);
  assert.equal(longPlan.ids.length - 1, MAX_PAGE_TURN_SHEETS);
  assert.equal(longPlan.ids[0], "p1");
  assert.equal(longPlan.ids.at(-1), "p16");
});

test("multi-page turn schedule accelerates progressively and stays within a crisp total budget", () => {
  assert.deepEqual(computePageTurnSchedule(0), []);
  const single = computePageTurnSchedule(1);
  assert.equal(single.length, 1);
  assert.equal(single[0]!.start, 0);

  const four = computePageTurnSchedule(4);
  assert.equal(four.length, 4);
  const gaps = [four[1]!.start - four[0]!.start, four[2]!.start - four[1]!.start, four[3]!.start - four[2]!.start];
  assert.ok(gaps[0]! > gaps[1]! && gaps[1]! > gaps[2]!, `expected accelerating gaps, got ${gaps.join(",")}`);

  const fifteen = computePageTurnSchedule(15);
  assert.equal(fifteen.length, 15);
  const last = fifteen.at(-1)!;
  assert.ok(last.start + last.duration <= 1300, `expected bounded total duration, got ${last.start + last.duration}`);
  for (let i = 1; i < fifteen.length; i += 1) {
    assert.ok(fifteen[i]!.start >= fifteen[i - 1]!.start, "starts must be monotonic");
  }
});

test("book page-turn source removes DOM deep cloning and MAX_CLONED_ELEMENTS", async () => {
  const src = await readFile(new URL("../../src/book.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /cloneNode\s*\(/);
  assert.doesNotMatch(src, /MAX_CLONED_ELEMENTS/);
});
