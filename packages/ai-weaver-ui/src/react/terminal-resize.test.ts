import * as assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";
import type { QuickSwitchShortcut } from "@hikoo-core/ai-law-contracts";
import {
  createTerminalPanelResizeRegistry,
  createTerminalResizeSync,
  fitXtermLocal,
  isMacShortcutPlatform,
  isTerminalWorkbenchQuickSwitchShortcut,
  matchTerminalHostShortcut,
  matchWorkbenchQuickSwitchDigit,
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

  it("UX-CMD-DIGIT: matches primary-mod+Digit1..9 cleanly across platforms and rejects Shift/Alt/IME/Digit0/keyup", () => {
    const mkKey = (patch: Partial<Parameters<typeof isTerminalWorkbenchQuickSwitchShortcut>[0]> = {}) => ({
      type: "keydown",
      code: "Digit1",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 49,
      ...patch,
    });

    assert.equal(isMacShortcutPlatform("MacIntel"), true);
    assert.equal(isMacShortcutPlatform("Win32"), false);
    assert.equal(isMacShortcutPlatform("Linux x86_64"), false);

    for (let n = 1; n <= 9; n += 1) {
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ metaKey: true, code: `Digit${n}` }), "MacIntel"), n);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true, code: `Digit${n}` }), "Linux x86_64"), n);
      assert.equal(isTerminalWorkbenchQuickSwitchShortcut(mkKey({ ctrlKey: true, code: `Digit${n}` }), "Win32"), true);
    }

    for (const ignored of [
      mkKey({ metaKey: true, shiftKey: true }),
      mkKey({ metaKey: true, altKey: true }),
      mkKey({ ctrlKey: true }),
      mkKey({ metaKey: true, ctrlKey: true }),
      mkKey({ metaKey: true, code: "Digit0" }),
      mkKey({ metaKey: true, isComposing: true }),
      mkKey({ metaKey: true, keyCode: 229 }),
      mkKey({ type: "keyup", metaKey: true }),
    ]) {
      assert.equal(isTerminalWorkbenchQuickSwitchShortcut(ignored, "MacIntel"), false);
    }
    assert.equal(isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true }), "Win32"), false);
  });

  it("respects quickSwitchShortcut preference (default, off, alt, ctrl) with strict single-modifier matching", () => {
    const mkKey = (patch: Partial<Parameters<typeof isTerminalWorkbenchQuickSwitchShortcut>[0]> = {}) => ({
      type: "keydown",
      code: "Digit2",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 50,
      ...patch,
    });

    // "off": disables all quick-switch modifiers on both macOS and Win/Linux
    for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ metaKey: true }), platform, "off"), null);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true }), platform, "off"), null);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ altKey: true }), platform, "off"), null);
      assert.equal(isTerminalWorkbenchQuickSwitchShortcut(mkKey({ metaKey: true }), platform, "off"), false);
      assert.equal(isTerminalWorkbenchQuickSwitchShortcut(mkKey({ ctrlKey: true }), platform, "off"), false);
    }

    // "alt": Option/Alt+Digit1..9 matches on all platforms; old default Cmd/Ctrl and combo modifiers rejected
    for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ altKey: true, code: "Digit5" }), platform, "alt"), 5);
      assert.equal(isTerminalWorkbenchQuickSwitchShortcut(mkKey({ altKey: true, code: "Digit5" }), platform, "alt"), true);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ metaKey: true }), platform, "alt"), null);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true }), platform, "alt"), null);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ altKey: true, shiftKey: true }), platform, "alt"), null);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ altKey: true, metaKey: true }), platform, "alt"), null);
      assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ altKey: true, ctrlKey: true }), platform, "alt"), null);
    }

    // "ctrl": Ctrl+Digit1..9 matches even on macOS; Cmd+Digit rejected on macOS
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true, code: "Digit3" }), "MacIntel", "ctrl"), 3);
    assert.equal(isTerminalWorkbenchQuickSwitchShortcut(mkKey({ ctrlKey: true, code: "Digit3" }), "MacIntel", "ctrl"), true);
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ metaKey: true, code: "Digit3" }), "MacIntel", "ctrl"), null);
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true, altKey: true, code: "Digit3" }), "MacIntel", "ctrl"), null);

    // "default": matches platform primary modifier only
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ metaKey: true, code: "Digit9" }), "MacIntel", "default"), 9);
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true, code: "Digit9" }), "MacIntel", "default"), null);
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ ctrlKey: true, code: "Digit9" }), "Win32", "default"), 9);
    assert.equal(matchWorkbenchQuickSwitchDigit(mkKey({ metaKey: true, code: "Digit9" }), "Win32", "default"), null);
  });

  it("createXtermInstance custom key handler tracks dynamic quickSwitchShortcut without leaking into PTY", async () => {
    const xtermStub = `
      export class Terminal {
        cols = 80;
        rows = 24;
        options = {};
        loadAddon() {}
        open() {}
        attachCustomKeyEventHandler(fn) { this._customKeyHandler = fn; }
        onData(fn) { this._onData = fn; }
        hasSelection() { return false; }
        getSelection() { return ""; }
        clearSelection() {}
        clear() {}
        dispose() {}
      }
    `;
    const fitStub = `export class FitAddon { dispose() {} proposeDimensions() { return { cols: 80, rows: 24 }; } }`;
    const linksStub = `export class WebLinksAddon { dispose() {} }`;
    const resolvedMap: Record<string, string> = {
      "@xterm/xterm": `data:text/javascript;base64,${Buffer.from(xtermStub).toString("base64")}`,
      "@xterm/addon-fit": `data:text/javascript;base64,${Buffer.from(fitStub).toString("base64")}`,
      "@xterm/addon-web-links": `data:text/javascript;base64,${Buffer.from(linksStub).toString("base64")}`,
    };
    const loaderSource = `
      const resolvedMap = ${JSON.stringify(resolvedMap)};
      export async function resolve(specifier, context, nextResolve) {
        if (Object.prototype.hasOwnProperty.call(resolvedMap, specifier)) {
          return { url: resolvedMap[specifier], shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
    `;
    register(`data:text/javascript;base64,${Buffer.from(loaderSource).toString("base64")}`);

    const { createXtermInstance } = await import("../terminal/xterm-instance.js");
    let currentPref: QuickSwitchShortcut | undefined = "default";
    const mounted = createXtermInstance({
      host: {} as HTMLDivElement,
      fontSize: 13,
      theme: {},
      getFontSize: () => 13,
      getQuickSwitchShortcut: () => currentPref,
      onFontSizeChange: () => {},
      onData: () => {},
    });
    const handler = (mounted.term as unknown as { _customKeyHandler: (ev: KeyboardEvent) => boolean })._customKeyHandler;
    assert.equal(typeof handler, "function");

    const isMac = isMacShortcutPlatform();
    const mkEv = (patch: Partial<KeyboardEvent> = {}) =>
      ({
        type: "keydown",
        key: "1",
        code: "Digit1",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 49,
        preventDefault() {},
        ...patch,
      }) as unknown as KeyboardEvent;

    const primaryEv = mkEv(isMac ? { metaKey: true } : { ctrlKey: true });
    const altEv = mkEv({ altKey: true });
    const ctrlEv = mkEv({ ctrlKey: true });

    // default: intercepts platform primary modifier (returns false), passes Alt+1 through to terminal (returns true)
    assert.equal(handler(primaryEv), false);
    assert.equal(handler(altEv), true);

    // off: does NOT swallow primary or Alt/Ctrl quick-switch keys
    currentPref = "off";
    assert.equal(handler(primaryEv), true);
    assert.equal(handler(altEv), true);
    assert.equal(handler(ctrlEv), true);

    // alt: intercepts Alt+1 (returns false so xterm does not inject ESC+1 into PTY), releases primary modifier
    currentPref = "alt";
    assert.equal(handler(altEv), false);
    assert.equal(handler(primaryEv), true);

    // ctrl: intercepts Ctrl+1 on macOS (returns false), releases Cmd+1
    currentPref = "ctrl";
    assert.equal(handler(ctrlEv), false);
    if (isMac) {
      assert.equal(handler(primaryEv), true);
    }
  });
});
