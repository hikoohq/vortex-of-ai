import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_FILTER_STATE,
  applyFilterState,
  clampSplitShare,
  resolveSplitSnap,
  countActiveFilters,
  flipReducer,
  isEmbeddedHash,
  planFilterBar,
  resetFilterState,
  resolveCardDensity,
  resolveZonedActiveId,
  setCardDensity,
  setFilterQuery,
  setFilterSort,
  toggleFilterValue,
  visibleZonedTabs,
  type FlipState,
} from "./workbench-model.js";

const tabs = [
  { id: "gateway" },
  { id: "identity", disabled: true },
  { id: "market" },
  { id: "harness", align: "end" as const, standaloneOnly: true },
  { id: "settings", align: "end" as const, standaloneOnly: true },
];

test("embedded pages hide standalone-only end tabs and fall back to the start zone", () => {
  assert.deepEqual(visibleZonedTabs(tabs, "standalone").map((tab) => tab.id), [
    "gateway", "identity", "market", "harness", "settings",
  ]);
  assert.deepEqual(visibleZonedTabs(tabs, "embedded").map((tab) => tab.id), ["gateway", "identity", "market"]);

  assert.equal(resolveZonedActiveId(tabs, "standalone", "settings"), "settings");
  assert.equal(resolveZonedActiveId(tabs, "embedded", "settings"), "gateway");
  assert.equal(resolveZonedActiveId(tabs, "embedded", "market"), "market");
  // A disabled or unknown id also lands on the first enabled start tab.
  assert.equal(resolveZonedActiveId(tabs, "embedded", "identity"), "gateway");
  assert.equal(resolveZonedActiveId(tabs, "standalone", "missing"), "gateway");
  // With only end tabs enabled, the first visible enabled tab wins.
  const onlyEnd = [{ id: "a", disabled: true }, { id: "b", align: "end" as const }];
  assert.equal(resolveZonedActiveId(onlyEnd, "embedded", "a"), "b");
  assert.equal(resolveZonedActiveId([], "embedded", "a"), undefined);
  assert.equal(isEmbeddedHash("#embedded"), true);
  assert.equal(isEmbeddedHash("#embedded?section=chat"), true);
  assert.equal(isEmbeddedHash("#embedded/secretary"), true);
  assert.equal(isEmbeddedHash("#standalone"), false);
});

test("only one card stays flipped; Esc/outside close and pruning reset it", () => {
  let state: FlipState = null;
  state = flipReducer(state, { type: "toggle", id: "a" });
  assert.equal(state, "a");
  state = flipReducer(state, { type: "toggle", id: "b" });
  assert.equal(state, "b", "flipping a second card turns the first back");
  state = flipReducer(state, { type: "close", id: "a" });
  assert.equal(state, "b", "closing a card that is not flipped is a no-op");
  state = flipReducer(state, { type: "close", id: "b" });
  assert.equal(state, null, "Esc on the flipped card restores its front");
  state = flipReducer(flipReducer(state, { type: "open", id: "c" }), { type: "close" });
  assert.equal(state, null, "a click on blank space closes whichever card is open");
  state = flipReducer("c", { type: "toggle", id: "c" });
  assert.equal(state, null);
  assert.equal(flipReducer("d", { type: "prune", ids: ["a", "d"] }), "d");
  assert.equal(flipReducer("d", { type: "prune", ids: ["a"] }), null, "a removed card cannot stay flipped");
});

test("card density defaults per view and each view remembers its own choice", () => {
  assert.equal(resolveCardDensity("list"), "expanded");
  assert.equal(resolveCardDensity("split"), "compact");
  assert.equal(resolveCardDensity("detail"), "compact");
  let prefs = setCardDensity({}, "list", "compact");
  assert.equal(resolveCardDensity("list", prefs), "compact", "the full list can shrink to brief slips");
  assert.equal(resolveCardDensity("split", prefs), "compact", "the split view keeps its default");
  prefs = setCardDensity(prefs, "split", "expanded");
  assert.equal(resolveCardDensity("split", prefs), "expanded", "the split column can open up details");
  assert.equal(resolveCardDensity("list", prefs), "compact");
  assert.equal(resolveCardDensity("list", {}, { split: "expanded", list: "compact" }), "compact", "plugins may flip the defaults");
});

test("dragging the rail keeps both panes above their minimum widths", () => {
  const bounds = { available: 1000, minList: 260, minDetail: 350 };
  assert.equal(clampSplitShare(40, bounds), 40);
  assert.equal(clampSplitShare(5, bounds), 26, "list never narrower than 260px");
  assert.equal(clampSplitShare(95, bounds), 65, "detail never narrower than 350px");
  assert.equal(clampSplitShare(50, { available: 500, minList: 260, minDetail: 350 }), 52, "too narrow: list minimum wins");
  assert.equal(resolveSplitSnap(400, 1000, 120), null);
  assert.equal(resolveSplitSnap(90, 1000, 120), "detail", "near the left edge the detail goes full width");
  assert.equal(resolveSplitSnap(900, 1000, 120), "list", "near the right edge the list goes full width");
  assert.equal(resolveSplitSnap(10, 1000, 0), null, "snapDistance 0 turns snapping off");
});

interface Row { id: string; name: string; kind: string; tags: string[]; updated: number }
const rows: Row[] = [
  { id: "1", name: "Alpha relay", kind: "http", tags: ["prod", "eu"], updated: 3 },
  { id: "2", name: "Beta mirror", kind: "ws", tags: ["dev"], updated: 9 },
  { id: "3", name: "Gamma relay", kind: "http", tags: ["dev", "eu"], updated: 1 },
];
const accessors = {
  search: (row: Row) => [row.name, row.id],
  fields: { kind: (row: Row) => row.kind, tags: (row: Row) => row.tags },
  sorters: { recent: (a: Row, b: Row) => b.updated - a.updated },
};

test("filters, tags and sort compose; reset keeps the sort order", () => {
  let state = setFilterQuery(EMPTY_FILTER_STATE, "relay");
  assert.deepEqual(applyFilterState(rows, state, accessors).map((row) => row.id), ["1", "3"]);
  state = toggleFilterValue(state, "tags", "dev");
  assert.deepEqual(applyFilterState(rows, state, accessors).map((row) => row.id), ["3"]);
  state = toggleFilterValue(setFilterQuery(state, ""), "tags", "prod");
  state = setFilterSort(state, "recent");
  assert.deepEqual(applyFilterState(rows, state, accessors).map((row) => row.id), ["2", "1", "3"]);
  assert.equal(countActiveFilters(state), 2);
  assert.deepEqual(toggleFilterValue(state, "kind", "ws", false).values.kind, ["ws"]);
  assert.deepEqual(toggleFilterValue(toggleFilterValue(state, "kind", "ws", false), "kind", "http", false).values.kind, ["http"]);
  assert.equal(toggleFilterValue(toggleFilterValue(state, "tags", "dev"), "tags", "prod").values.tags, undefined);
  const reset = resetFilterState(state);
  assert.deepEqual(reset, { query: "", values: {}, sort: "recent" });
});

test("switching split ↔ list keeps the query and every selected filter", () => {
  const fields = [{ id: "status", quick: true }, { id: "kind" }, { id: "tags", quick: true }];
  let state = setFilterQuery(EMPTY_FILTER_STATE, "relay");
  state = toggleFilterValue(toggleFilterValue(state, "tags", "eu"), "kind", "http");
  const split = planFilterBar("split", fields, state);
  assert.deepEqual(split, { inline: ["status"], tucked: ["kind", "tags"], hiddenCount: 2 });
  const list = planFilterBar("list", fields, state);
  assert.deepEqual(list, { inline: ["status", "kind", "tags"], tucked: [], hiddenCount: 0 });
  assert.equal(planFilterBar("split", fields, state, 2).hiddenCount, 1);
  // The plan never rewrites state: the same object drives both headers.
  assert.equal(state.query, "relay");
  assert.equal(countActiveFilters(state), 2);
  assert.deepEqual(applyFilterState(rows, state, accessors).map((row) => row.id), ["1", "3"]);
});
