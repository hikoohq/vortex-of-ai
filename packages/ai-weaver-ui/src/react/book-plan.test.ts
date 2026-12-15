import * as assert from "node:assert/strict";
import { test } from "node:test";
import { planPageTurn } from "../book.js";

test("page turns riffle at most two sheets, and one sheet to or from the home page", () => {
  const pages = ["home", "a", "b", "c", "d", "e"];
  assert.deepEqual(planPageTurn(pages, "a", "b", "home"), { ids: ["a", "b"], targetId: "b", forward: true });
  assert.deepEqual(planPageTurn(pages, "a", "e", "home"), { ids: ["a", "b", "e"], targetId: "e", forward: true });
  assert.deepEqual(planPageTurn(pages, "e", "a", "home"), { ids: ["e", "d", "a"], targetId: "a", forward: false });
  assert.deepEqual(planPageTurn(pages, "home", "e", "home"), { ids: ["home", "e"], targetId: "e", forward: true });
  assert.equal(planPageTurn(pages, "a", "missing", "home"), null);
});
