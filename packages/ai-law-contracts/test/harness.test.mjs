import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/** @typedef {Extract<import("../dist/index.js").HarnessTurnEvent, { type: "async-reply" }>} AsyncReply */

test("the public async-reply contract accepts replies with zero, one, or multiple turn origins", () => {
  /** @type {AsyncReply} */
  const legacy = { type: "async-reply", replyId: "reply-1", text: "Done" };
  /** @type {AsyncReply} */
  const attributed = { ...legacy, originMessageId: "turn-1" };
  /** @type {AsyncReply} */
  const merged = { ...attributed, originMessageIds: ["turn-1", "turn-2"] };
  assert.equal(legacy.originMessageId, undefined);
  assert.equal(legacy.originMessageIds, undefined);
  assert.equal(attributed.originMessageId, "turn-1");
  assert.equal(attributed.originMessageIds, undefined);
  assert.equal(merged.originMessageId, "turn-1");
  assert.deepEqual(merged.originMessageIds, ["turn-1", "turn-2"]);

  const tsc = fileURLToPath(import.meta.resolve("typescript/lib/tsc.js"));
  execFileSync(process.execPath, [tsc, "--module", "nodenext", "--strict", "--skipLibCheck", "--noEmit", "--checkJs",
    fileURLToPath(import.meta.url)], { stdio: "inherit" });
});
