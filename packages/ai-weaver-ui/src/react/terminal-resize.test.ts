import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import {
  createTerminalPanelResizeRegistry,
  createTerminalResizeSync,
  fitXtermLocal,
  matchTerminalHostShortcut,
  shouldFocusEmbeddedTerminal,
  type FittableXtermTarget,
  type TerminalResizeRequest,
} from "../terminal/cli-workbench-model.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeFakeXterm(initial: { cols: number; rows: number; proposed: { cols: number; rows: number } }) {
  const resized: Array<{ cols: number; rows: number }> = [];
  let proposed = { ...initial.proposed };
  const inst: FittableXtermTarget = {
    term: {
      resize(cols: number, rows: number) {
        resized.push({ cols, rows });
      },
    },
    fit: {
      proposeDimensions() {
        return { ...proposed };
      },
    },
    host: { clientWidth: 1200, clientHeight: 720 },
    lastCols: initial.cols,
    lastRows: initial.rows,
  };
  return {
    inst,
    resized,
    setProposed(cols: number, rows: number) {
      proposed = { cols, rows };
    },
  };
}

describe("#9 EmbeddedTerminalView PTY resize sync", () => {
  it("never sends terminal.resize before attach, and forces sync with real local dims after attach even when pre-fitted", async () => {
    const calls: TerminalResizeRequest[] = [];
    const sync = createTerminalResizeSync(async (payload) => {
      calls.push(payload);
    });
    const fake = makeFakeXterm({ cols: 80, rows: 24, proposed: { cols: 142, rows: 44 } });

    // Pre-attach fit: local xterm resizes to 142x44, zero remote RPC emitted.
    const preDims = fitXtermLocal(fake.inst);
    assert.deepEqual(preDims, { cols: 142, rows: 44 });
    assert.deepEqual(fake.resized, [{ cols: 142, rows: 44 }]);
    assert.equal(sync.sync(preDims), false);
    await flushMicrotasks();
    assert.equal(calls.length, 0);

    // Attach resolves: even though local xterm is already at 142x44, post-attach MUST send terminal.resize.
    sync.onAttached("term-1", "att-99");
    const postDims = fitXtermLocal(fake.inst);
    assert.deepEqual(postDims, { cols: 142, rows: 44 });
    assert.equal(fake.resized.length, 1); // local xterm did not need redundant resize
    assert.equal(sync.sync(postDims, { force: true }), true);
    await flushMicrotasks();

    assert.deepEqual(calls, [{ terminalId: "term-1", attachId: "att-99", cols: 142, rows: 44 }]);
    assert.deepEqual(sync.getSynced(), { cols: 142, rows: 44 });

    // Identical fit after confirmed sync does not spam backend.
    assert.equal(sync.sync({ cols: 142, rows: 44 }), false);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
  });

  it("retries after a failed resize and flushes latest dimensions across rapid window/fullscreen resizes", async () => {
    const calls: TerminalResizeRequest[] = [];
    let shouldFail = true;
    let releaseSecond: (() => void) | null = null;
    const sync = createTerminalResizeSync(async (payload) => {
      calls.push(payload);
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transient resize failure");
      }
      if (calls.length === 2) {
        await new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
      }
    });

    sync.onAttached("term-2", "att-2");

    // First resize fails -> synced stays null, so retrying same dims succeeds.
    assert.equal(sync.sync({ cols: 120, rows: 36 }, { force: true }), true);
    await flushMicrotasks();
    assert.equal(sync.getSynced(), null);

    // Second resize enters in-flight while window resizes through fullscreen animation.
    assert.equal(sync.sync({ cols: 120, rows: 36 }), true);
    await flushMicrotasks();
    assert.equal(sync.sync({ cols: 160, rows: 48 }), true);
    assert.equal(sync.sync({ cols: 196, rows: 58 }), true);
    assert.equal(calls.length, 2);

    // Complete in-flight resize -> coalesced latest (196x58) flushes automatically.
    releaseSecond!();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.deepEqual(calls, [
      { terminalId: "term-2", attachId: "att-2", cols: 120, rows: 36 },
      { terminalId: "term-2", attachId: "att-2", cols: 120, rows: 36 },
      { terminalId: "term-2", attachId: "att-2", cols: 196, rows: 58 },
    ]);
    assert.deepEqual(sync.getSynced(), { cols: 196, rows: 58 });

    // After release, no further resizes are sent.
    sync.onReleased();
    assert.equal(sync.sync({ cols: 200, rows: 60 }), false);
    assert.equal(sync.getSynced(), null);
  });

  it("cancels stale pending B when latest resize returns to in-flight A (A in-flight -> B -> A settle)", async () => {
    const calls: TerminalResizeRequest[] = [];
    let releaseFirst: (() => void) | null = null;
    const sync = createTerminalResizeSync(async (payload) => {
      calls.push(payload);
      if (calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    sync.onAttached("term-3", "att-3");

    // A (100x34) starts in-flight.
    assert.equal(sync.sync({ cols: 100, rows: 34 }), true);
    await flushMicrotasks();
    assert.equal(calls.length, 1);

    // Window momentarily resizes to B (173x49), then returns to A (100x34) incl. trailing-frame settle.
    assert.equal(sync.sync({ cols: 173, rows: 49 }), true);
    assert.equal(sync.sync({ cols: 100, rows: 34 }), false);
    assert.equal(sync.sync({ cols: 100, rows: 34 }), false);

    // Release in-flight A: stale pending B MUST NOT be sent; final PTY matches local A (100x34).
    releaseFirst!();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.deepEqual(calls, [{ terminalId: "term-3", attachId: "att-3", cols: 100, rows: 34 }]);
    assert.deepEqual(sync.getSynced(), { cols: 100, rows: 34 });

    // Subsequent genuine resize to C still syncs cleanly.
    assert.equal(sync.sync({ cols: 140, rows: 42 }), true);
    await flushMicrotasks();
    assert.deepEqual(calls, [
      { terminalId: "term-3", attachId: "att-3", cols: 100, rows: 34 },
      { terminalId: "term-3", attachId: "att-3", cols: 140, rows: 42 },
    ]);
    assert.deepEqual(sync.getSynced(), { cols: 140, rows: 42 });
  });

  it("dock TerminalPanel flow: 122x12 synced -> 99x12 rejected -> channel recovers -> same-size trailing frame resends 99x12 once", async () => {
    const calls: TerminalResizeRequest[] = [];
    let rejectNext = false;
    const sync = createTerminalResizeSync(async (payload) => {
      calls.push(payload);
      if (rejectNext) {
        rejectNext = false;
        throw new Error("channel temporarily rejected resize");
      }
    });
    const fake = makeFakeXterm({ cols: 80, rows: 24, proposed: { cols: 122, rows: 12 } });

    // Attached dock shell session syncs initial 122x12.
    sync.onAttached("dock-1", null);
    const d1 = fitXtermLocal(fake.inst);
    assert.deepEqual(d1, { cols: 122, rows: 12 });
    assert.equal(sync.sync(d1, { force: true }), true);
    await flushMicrotasks();
    assert.deepEqual(sync.getSynced(), { cols: 122, rows: 12 });

    // Dock resizes to 99x12 while resize RPC is rejected: local xterm updates to 99x12,
    // but confirmed synced dims MUST stay at 122x12.
    fake.setProposed(99, 12);
    rejectNext = true;
    const d2 = fitXtermLocal(fake.inst);
    assert.deepEqual(d2, { cols: 99, rows: 12 });
    assert.equal(sync.sync(d2, { force: false }), true);
    await flushMicrotasks();
    assert.deepEqual(sync.getSynced(), { cols: 122, rows: 12 });

    // Channel recovers and trailing-frame settle fires at the SAME 99x12 size:
    // MUST resend 99x12 once and update synced dims to 99x12.
    const d3 = fitXtermLocal(fake.inst);
    assert.deepEqual(d3, { cols: 99, rows: 12 });
    assert.equal(sync.sync(d3, { force: false }), true);
    await flushMicrotasks();
    assert.deepEqual(sync.getSynced(), { cols: 99, rows: 12 });
    assert.deepEqual(calls, [
      { terminalId: "dock-1", cols: 122, rows: 12 },
      { terminalId: "dock-1", cols: 99, rows: 12 },
      { terminalId: "dock-1", cols: 99, rows: 12 },
    ]);

    // Subsequent same-size fit after recovery does NOT spam backend.
    assert.equal(sync.sync({ cols: 99, rows: 12 }, { force: false }), false);
    await flushMicrotasks();
    assert.equal(calls.length, 3);
  });

  it("dock TerminalPanel delayed attach: 0 resizes before attach resolves, exactly 1 forced resize after attach", async () => {
    const calls: TerminalResizeRequest[] = [];
    const registry = createTerminalPanelResizeRegistry(async (payload) => {
      calls.push(payload);
    });
    const fake = makeFakeXterm({ cols: 80, rows: 24, proposed: { cols: 132, rows: 12 } });

    // Panel mounts & fires initial visibility fit + ResizeObserver fit + window resize BEFORE attach resolves.
    registry.onMounted("dock-2");
    assert.deepEqual(registry.fit("dock-2", fake.inst, { force: true }), { cols: 132, rows: 12 });
    assert.deepEqual(registry.fit("dock-2", fake.inst, { force: false }), { cols: 132, rows: 12 });
    await flushMicrotasks();

    // Local xterm resized to 132x12, but ZERO backend terminal.resize calls were emitted before attach!
    assert.deepEqual(fake.resized, [{ cols: 132, rows: 12 }]);
    assert.equal(calls.length, 0);
    assert.equal(registry.isAttached("dock-2"), false);
    assert.equal(registry.getSynced("dock-2"), null);

    // Delayed real terminal.attach resolves -> marks attached and forces exactly ONE sync with 132x12.
    assert.deepEqual(registry.markAttached("dock-2", "att-dock-2", fake.inst, true), { cols: 132, rows: 12 });
    await flushMicrotasks();

    assert.deepEqual(calls, [{ terminalId: "dock-2", attachId: "att-dock-2", cols: 132, rows: 12 }]);
    assert.deepEqual(registry.getSynced("dock-2"), { cols: 132, rows: 12 });

    // On hide/reconnect release -> fits emit 0 resizes until re-attached.
    registry.markReleased();
    fake.setProposed(148, 16);
    assert.deepEqual(registry.fit("dock-2", fake.inst, { force: true }), { cols: 148, rows: 16 });
    await flushMicrotasks();
    assert.equal(calls.length, 1);

    // Re-attach resolves -> immediately syncs latest 148x16 once.
    registry.markAttached("dock-2", "att-dock-3", fake.inst, true);
    await flushMicrotasks();
    assert.deepEqual(calls, [
      { terminalId: "dock-2", attachId: "att-dock-2", cols: 132, rows: 12 },
      { terminalId: "dock-2", attachId: "att-dock-3", cols: 148, rows: 16 },
    ]);
  });

  it("matches non-conflicting Cmd/Ctrl+Alt host shortcuts and never intercepts native terminal keys", () => {
    const key = (patch: Partial<Parameters<typeof matchTerminalHostShortcut>[0]>) => ({
      type: "keydown",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      code: "",
      ...patch,
    });

    // macOS Cmd+Alt and Win/Linux Ctrl+Alt host shortcuts
    assert.equal(matchTerminalHostShortcut(key({ metaKey: true, altKey: true, code: "Enter" })), "zoom");
    assert.equal(matchTerminalHostShortcut(key({ ctrlKey: true, altKey: true, code: "Enter" })), "zoom");
    assert.equal(matchTerminalHostShortcut(key({ metaKey: true, altKey: true, code: "KeyD" })), "split-right");
    assert.equal(matchTerminalHostShortcut(key({ ctrlKey: true, altKey: true, code: "KeyD" })), "split-right");
    assert.equal(matchTerminalHostShortcut(key({ metaKey: true, altKey: true, shiftKey: true, code: "KeyD" })), "split-down");
    assert.equal(matchTerminalHostShortcut(key({ ctrlKey: true, altKey: true, shiftKey: true, code: "KeyD" })), "split-down");
    assert.equal(matchTerminalHostShortcut(key({ metaKey: true, altKey: true, code: "BracketLeft" })), "focus-prev");
    assert.equal(matchTerminalHostShortcut(key({ ctrlKey: true, altKey: true, code: "BracketRight" })), "focus-next");

    // Non-keydown events and native terminal keys are NEVER intercepted
    assert.equal(matchTerminalHostShortcut(key({ type: "keyup", metaKey: true, altKey: true, code: "Enter" })), null);
    for (const nativeKey of [
      key({ code: "Escape" }),
      key({ code: "Tab" }),
      key({ shiftKey: true, code: "Tab" }),
      key({ code: "ArrowUp" }),
      key({ ctrlKey: true, code: "KeyC" }),
      key({ ctrlKey: true, code: "KeyR" }),
      key({ ctrlKey: true, code: "KeyD" }),
      key({ altKey: true, code: "KeyB" }),
      key({ altKey: true, code: "KeyF" }),
      key({ metaKey: true, code: "KeyD" }),
      key({ metaKey: true, ctrlKey: true, altKey: true, code: "Enter" }),
    ]) {
      assert.equal(matchTerminalHostShortcut(nativeKey), null);
    }
  });

  it("B06: only focuses embedded xterm when both visible and focused (prevents late sibling attach stealing focus)", () => {
    assert.equal(shouldFocusEmbeddedTerminal(true, true), true);
    assert.equal(shouldFocusEmbeddedTerminal(true, false), false);
    assert.equal(shouldFocusEmbeddedTerminal(false, true), false);
    assert.equal(shouldFocusEmbeddedTerminal(false, false), false);
  });

  it("UX-CMD-DIGIT: xterm custom key handler passes primary-mod+Digit1..9 to host without leaking to PTY or hijacking Shift/Alt/IME/Digit0", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const entry = join(here, "../../src/terminal/xterm-instance.ts");
    const bundled = await esbuild({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      plugins: [
        {
          name: "stub-xterm",
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: "stub-xterm" }));
            b.onLoad({ filter: /.*/, namespace: "stub-xterm" }, (args) => {
              if (args.path === "@xterm/xterm") {
                return {
                  loader: "js",
                  contents: `
                    export class Terminal {
                      cols = 80; rows = 24;
                      loadAddon() {}
                      open() {}
                      attachCustomKeyEventHandler(fn) { this._keyHandler = fn; }
                      onData() {}
                      hasSelection() { return false; }
                      getSelection() { return ""; }
                      clearSelection() {}
                      paste() {}
                      clear() {}
                      dispose() {}
                    }
                  `,
                };
              }
              return {
                loader: "js",
                contents: "export class FitAddon { dispose() {} } export class WebLinksAddon { dispose() {} }",
              };
            });
          },
        },
      ],
    });
    const code = bundled.outputFiles[0]!.text;
    const mod = (await import(`data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`)) as {
      createXtermInstance: (opts: Record<string, unknown>) => { term: { _keyHandler: (ev: Record<string, unknown>) => boolean } };
      isTerminalWorkbenchQuickSwitchShortcut: (ev: Record<string, unknown>, platform?: string) => boolean;
    };

    const mkKey = (patch: Record<string, unknown>) => ({
      type: "keydown",
      key: "1",
      code: "Digit1",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      preventDefault() {
        this._prevented = true;
      },
      _prevented: false,
      ...patch,
    });

    // Platform helper coverage: macOS uses Cmd+1..9, Win/Linux uses Ctrl+1..9.
    for (let n = 1; n <= 9; n += 1) {
      assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true, code: `Digit${n}`, key: String(n) }), "MacIntel"), true);
      assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ ctrlKey: true, code: `Digit${n}`, key: String(n) }), "Linux x86_64"), true);
      assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ ctrlKey: true, code: `Digit${n}`, key: String(n) }), "Win32"), true);
    }
    // Non-hijack cases
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true, shiftKey: true }), "MacIntel"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true, altKey: true }), "MacIntel"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ ctrlKey: true }), "MacIntel"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true }), "Win32"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true, ctrlKey: true }), "MacIntel"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true, code: "Digit0", key: "0" }), "MacIntel"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true, isComposing: true }), "MacIntel"), false);
    assert.equal(mod.isTerminalWorkbenchQuickSwitchShortcut(mkKey({ type: "keyup", metaKey: true }), "MacIntel"), false);

    // Real attachCustomKeyEventHandler integration
    const mounted = mod.createXtermInstance({
      host: {},
      fontSize: 13,
      theme: {},
      getFontSize: () => 13,
      onFontSizeChange: () => {},
      onData: () => {},
    });
    const handler = mounted.term._keyHandler;
    const primaryMod = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
    const quickEv = mkKey({ ...primaryMod, code: "Digit3", key: "3" });
    assert.equal(handler(quickEv), false, "primaryMod+Digit3 must return false so xterm does not swallow or write to PTY");
    assert.equal(quickEv._prevented, false, "xterm pass-through must let window keydown listener handle the shortcut");

    // Shift+primaryMod+Digit3 is NOT intercepted as quick-switch (falls through to xterm)
    const shiftEv = mkKey({ ...primaryMod, shiftKey: true, code: "Digit3", key: "#" });
    assert.equal(handler(shiftEv), true);
  });
});
