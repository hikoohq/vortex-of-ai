import * as assert from "node:assert/strict";
import { test } from "node:test";
import { createTrayBook } from "./tray-book.js";

function fixture() {
  let pending: { ms: number; run: () => void } | undefined;
  const frames: string[] = [];
  const state = { focused: false, reduced: false };
  const book = createTrayBook({
    isFocused: () => state.focused, prefersReducedMotion: () => state.reduced,
    setImage: frame => frames.push(frame), random: () => 0.5,
    schedule(ms, run) {
      assert.equal(pending, undefined, "only one timer");
      pending = { ms, run };
      return () => { pending = undefined; };
    },
  });
  function tick(ms: number, count = 1) {
    for (let i = 0; i < count; i++) {
      assert.ok(pending);
      assert.equal(pending.ms, ms);
      const { run } = pending;
      pending = undefined;
      run();
    }
  }
  return { ...book, tick, frames, state, pending: () => pending,
    focus(value: boolean) { state.focused = value; book.sync(); } };
}

test("the tray opens, turns two pages, reschedules only while focused and closes to idle", () => {
  const t = fixture();
  assert.equal(t.pending(), undefined);
  t.focus(true);
  t.tick(110, 3);
  t.tick(67_500);
  t.tick(60, 7);
  const page = ["flip-1", "flip-2", "flip-3", "open"];
  assert.deepEqual(t.frames, ["half-1", "half-2", "open", ...page, ...page]);
  assert.equal(t.pending()?.ms, 67_500);
  t.focus(false);
  t.tick(110, 3);
  assert.deepEqual(t.frames.slice(-3), ["half-2", "half-1", "closed"]);
  assert.equal(t.pending(), undefined);
});

test("rapid focus changes reverse from the visible frame and discard cancelled callbacks", () => {
  const t = fixture();
  t.focus(true);
  t.tick(110, 2);
  const old = t.pending();
  t.sync();
  assert.equal(t.pending(), old);
  t.focus(false);
  old!.run();
  t.tick(110);
  t.focus(true);
  t.tick(110, 2);
  assert.deepEqual(t.frames, ["half-1", "half-2", "half-1", "half-2", "open"]);
  t.tick(67_500);
  t.focus(false);
  t.tick(110, 3);
  assert.equal(t.frames.at(-1), "closed");
  assert.equal(t.pending(), undefined);
});

test("reduced motion, overlapping power events and disposal cancel all timers", () => {
  const t = fixture();
  t.focus(true);
  t.state.reduced = true;
  t.sync();
  t.focus(false);
  t.focus(true);
  assert.deepEqual(t.frames, ["open", "closed", "open"]);
  assert.equal(t.pending(), undefined);
  t.state.reduced = false;
  t.sync();
  assert.equal(t.pending()?.ms, 67_500);
  t.setPaused("lock-screen", true);
  t.setPaused("suspend", true);
  t.setPaused("suspend", false);
  assert.equal(t.frames.at(-1), "closed");
  assert.equal(t.pending(), undefined);
  t.setPaused("lock-screen", false);
  t.tick(110);
  t.dispose();
  t.dispose();
  t.focus(false);
  assert.equal(t.pending(), undefined);
});
