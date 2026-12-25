import * as assert from "node:assert/strict";
import { test } from "node:test";
import { createSoundController } from "../sound.js";
import { applyUiPreferences } from "../theme.js";
import { easeOutCubic } from "./motion-primitives.js";

test("easeOutCubic clamps and eases monotonically from 0 to 1", () => {
  assert.equal(easeOutCubic(-0.5), 0);
  assert.equal(easeOutCubic(0), 0);
  assert.equal(easeOutCubic(1), 1);
  assert.equal(easeOutCubic(2), 1);
  assert.ok(easeOutCubic(0.5) > 0.5 && easeOutCubic(0.5) < 1);
  assert.ok(easeOutCubic(0.25) < easeOutCubic(0.5));
  assert.ok(easeOutCubic(0.5) < easeOutCubic(0.75));
});

test("sound controller defaults off, drops async cues on suspended ctx (M4-5), and allows gesture preview", async () => {
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  let oscillators = 0;
  let resumes = 0;
  let maxGain = 0;
  let state: "suspended" | "running" | "closed" = "suspended";

  class FakeAudioContext {
    currentTime = 0;
    destination = {};
    get state() {
      return state;
    }
    createOscillator() {
      oscillators += 1;
      return {
        type: "sine",
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        disconnect() {},
        start() {},
        stop() {},
        onended: null as null | (() => void),
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime(v: number) {
            if (v > maxGain) maxGain = v;
          },
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        disconnect() {},
      };
    }
    createBiquadFilter() {
      return {
        type: "lowpass",
        frequency: { setValueAtTime() {} },
        connect() {},
        disconnect() {},
      };
    }
    async resume() {
      resumes += 1;
      await Promise.resolve();
      state = "running";
    }
    async suspend() {
      state = "suspended";
    }
    async close() {
      state = "closed";
    }
  }

  (globalThis as Record<string, unknown>).window = { AudioContext: FakeAudioContext };
  (globalThis as Record<string, unknown>).document = { documentElement: { dataset: {} } };

  try {
    const ctrl = createSoundController(false);
    assert.equal(ctrl.enabled(), false);
    const seen: boolean[] = [];
    ctrl.subscribe((v) => seen.push(v));

    // Gesture preview works even when disabled (resumes & plays).
    ctrl.preview("stamp");
    await new Promise((r) => setImmediate(r));
    assert.equal(resumes, 1);
    assert.ok(oscillators > 0);
    assert.ok(maxGain > 0 && maxGain <= 0.1);

    // M4-5: async play while suspended calls resume() without scheduling stale oscillators.
    applyUiPreferences({ sound: true }, { soundController: ctrl });
    assert.deepEqual(seen, [true]);
    state = "suspended";
    oscillators = 0;
    ctrl.play("chime");
    assert.equal(oscillators, 0);
    assert.equal(resumes, 2);

    // Once running, play schedules cleanly.
    await new Promise((r) => setImmediate(r));
    ctrl.play("knock");
    assert.equal(oscillators, 1);

    // W4A-2: set(false) suspends ctx and set(true) symmetrically resumes it so next play never drops.
    ctrl.set(false);
    await new Promise((r) => setImmediate(r));
    assert.equal(state, "suspended");
    ctrl.set(true);
    await new Promise((r) => setImmediate(r));
    assert.equal(state, "running");
    ctrl.play("stamp");
    assert.ok(oscillators > 1);

    // Item 7: dedicated cue override plays chime even when global preferences.sound is false,
    // and respects explicit enabled: false without leaking delayed bursts.
    ctrl.set(false);
    await new Promise((r) => setImmediate(r));
    assert.equal(state, "suspended");
    const beforeOverride = oscillators;
    ctrl.play("chime", { enabled: false });
    await new Promise((r) => setImmediate(r));
    assert.equal(oscillators, beforeOverride, "explicit enabled=false must remain silent");

    ctrl.play("chime", { enabled: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(state, "running");
    assert.ok(oscillators > beforeOverride, "explicit enabled=true must play chime even while global sound is off");

    const afterChime = oscillators;
    ctrl.play("knock");
    assert.equal(oscillators, afterChime, "standard global cue must stay silent while global sound is off");
    ctrl.destroy();
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }
});
