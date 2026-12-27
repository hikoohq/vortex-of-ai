import * as assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";
import type { QuickSwitchShortcut } from "@hikoo-core/ai-law-contracts";
import { isMacShortcutPlatform } from "../terminal/cli-workbench-model.js";

/**
 * Isolated test file for createXtermInstance's custom key event handler.
 * Keeps the module loader hook scoped to its own Node test worker process.
 */
describe("createXtermInstance quick-switch shortcut interception", () => {
  it("tracks dynamic quickSwitchShortcut without leaking matched shortcuts into PTY", async () => {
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

    // M-02: host shortcut handled in xterm prevents default + stops propagation and is ignored by outer matcher
    const { matchTerminalHostShortcut } = await import("../terminal/cli-workbench-model.js");
    const hostActions: string[] = [];
    const mountedWithHost = createXtermInstance({
      host: {} as HTMLDivElement,
      fontSize: 13,
      theme: {},
      getFontSize: () => 13,
      onFontSizeChange: () => {},
      onData: () => {},
      onHostShortcut: (action) => {
        hostActions.push(action);
        return true;
      },
    });
    const hostHandler = (mountedWithHost.term as unknown as { _customKeyHandler: (ev: KeyboardEvent) => boolean })._customKeyHandler;
    let prevented = false;
    let stopped = false;
    const zoomEv = {
      type: "keydown",
      key: "Enter",
      code: "Enter",
      metaKey: true,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      get defaultPrevented() { return prevented; },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    } as unknown as KeyboardEvent;

    assert.equal(matchTerminalHostShortcut(zoomEv), "zoom");
    assert.equal(hostHandler(zoomEv), false);
    assert.deepEqual(hostActions, ["zoom"]);
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(matchTerminalHostShortcut(zoomEv), null);
  });
});
