import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_UI_PREFERENCES, type UiBridge } from "@hikoo-core/ai-law-contracts";
import { UiBridgeProvider } from "./bridge.js";
import { DirectoryPickerField } from "./inputs.js";

class MiniNode {
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  private _text: string;
  constructor(public nodeType: number, public nodeName: string, public ownerDocument: MiniDoc | null, text = "") {
    this._text = text;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get nodeValue() { return this._text; }
  set nodeValue(v: string) { this._text = String(v ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v && this.ownerDocument) this.appendChild(this.ownerDocument.createTextNode(v));
  }
  appendChild<T extends MiniNode>(child: T): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    child.parentNode?.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniEl extends MiniNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  value = "";
  disabled = false;
  constructor(tag: string, doc: MiniDoc) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (n: MiniNode) => {
      if (n instanceof MiniEl && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class MiniDoc extends MiniNode {
  defaultView: unknown = null;
  documentElement: MiniEl;
  body: MiniEl;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new MiniEl("html", this);
    this.body = new MiniEl("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) { return new MiniEl(tag, this); }
  createElementNS(_ns: string, tag: string) { return new MiniEl(tag, this); }
  createTextNode(text: string) { return new MiniNode(3, "#text", this, text); }
  addEventListener() {}
  removeEventListener() {}
}

function reactProps(el: MiniEl): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function dispatchKeyDownBubble(
  el: MiniEl,
  opts: { key: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean },
): { prevented: boolean } {
  let prevented = false;
  let cur: MiniNode | null = el;
  const ev = {
    key: opts.key,
    keyCode: opts.keyCode ?? (opts.key === "Enter" ? 13 : 0),
    shiftKey: Boolean(opts.shiftKey),
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    nativeEvent: { isComposing: Boolean(opts.isComposing) },
    target: el,
    currentTarget: el,
    preventDefault() { prevented = true; },
    stopPropagation() {},
  };
  while (cur instanceof MiniEl) {
    const props = reactProps(cur);
    if (typeof props.onKeyDown === "function") {
      ev.currentTarget = cur;
      (props.onKeyDown as (e: unknown) => void)(ev);
    }
    cur = cur.parentNode;
  }
  return { prevented };
}

describe("W3-25 DirectoryPickerField onEnter & W3-20 ConfirmDialog CSS guards", () => {
  it("W3-25: invokes onEnter only on input non-composing Enter, expands ~ to real homeDir, and leaves Choose button Enter untouched", async () => {
    const realTempHome = mkdtempSync(join(tmpdir(), "hikoo-w3-25-home-"));
    const realParentDir = mkdtempSync(join(tmpdir(), "hikoo-w3-25-parent-"));
    const g = globalThis as Record<string, unknown>;
    const keys = [
      "window", "document", "Node", "Element", "HTMLElement", "HTMLInputElement",
      "HTMLButtonElement", "HTMLIFrameElement", "SVGElement", "IS_REACT_ACT_ENVIRONMENT",
    ] as const;
    const saved = new Map<string, unknown>();
    for (const k of keys) if (k in g) saved.set(k, g[k]);

    const doc = new MiniDoc();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const win = {
      document: doc,
      Node: MiniNode,
      Element: MiniEl,
      HTMLElement: MiniEl,
      HTMLInputElement: MiniEl,
      HTMLButtonElement: MiniEl,
      HTMLIFrameElement: MiniEl,
      SVGElement: MiniEl,
      addEventListener() {},
      removeEventListener() {},
    };
    doc.defaultView = win;
    Object.assign(g, {
      window: win, document: doc, Node: MiniNode, Element: MiniEl, HTMLElement: MiniEl,
      HTMLInputElement: MiniEl, HTMLButtonElement: MiniEl, HTMLIFrameElement: MiniEl,
      SVGElement: MiniEl, IS_REACT_ACT_ENVIRONMENT: true,
    });

    const entered: string[] = [];
    const picked: string[] = [];
    const bridge: UiBridge = {
      platform: "darwin",
      homeDir: realTempHome,
      nodeId: "local",
      invoke: async <T,>() => ({}) as T,
      onEvent: () => () => {},
      getPreferences: async () => DEFAULT_UI_PREFERENCES,
      setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
      onPreferencesChange: () => () => {},
      chooseDirectory: async () => `${realParentDir}/child`,
    };

    function Harness() {
      const [val, setVal] = useState(realParentDir);
      return (
        <UiBridgeProvider bridge={bridge} scrollbars="native">
          <DirectoryPickerField
            id="w3-25-picker"
            value={val}
            chooseLabel="选择目录…"
            onChange={setVal}
            onEnter={(next) => entered.push(next)}
            onPick={(chosen) => picked.push(chosen)}
          />
        </UiBridgeProvider>
      );
    }

    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
      });

      const input = container.findAll((el) => el.tagName === "INPUT")[0]!;
      const chooseBtn = container.findAll((el) => el.tagName === "BUTTON")[0]!;
      assert.ok(input && chooseBtn);

      // 1) Pressing Enter on "选择目录…" button must NOT trigger onEnter or preventDefault
      const btnKey = dispatchKeyDownBubble(chooseBtn, { key: "Enter" });
      assert.equal(btnKey.prevented, false);
      assert.deepEqual(entered, []);

      // 2) Pressing Enter on input during IME composition (isComposing / keyCode 229) must NOT trigger onEnter
      const ime1 = dispatchKeyDownBubble(input, { key: "Enter", isComposing: true });
      const ime2 = dispatchKeyDownBubble(input, { key: "Enter", keyCode: 229 });
      assert.equal(ime1.prevented, false);
      assert.equal(ime2.prevented, false);
      assert.deepEqual(entered, []);

      // 3) Shift+Enter on input must NOT trigger onEnter
      const shiftEnter = dispatchKeyDownBubble(input, { key: "Enter", shiftKey: true });
      assert.equal(shiftEnter.prevented, false);
      assert.deepEqual(entered, []);

      // 4) Plain Enter on input triggers onEnter with real parent path
      const plainEnter = dispatchKeyDownBubble(input, { key: "Enter" });
      assert.equal(plainEnter.prevented, true);
      assert.deepEqual(entered, [realParentDir]);

      // 5) Typing "~" and pressing Enter expands to realTempHome before passing to onEnter
      await act(async () => {
        input.value = "~";
        (reactProps(input).onChange as (e: unknown) => void)({ target: input, currentTarget: input });
      });
      await act(async () => {
        dispatchKeyDownBubble(input, { key: "Enter" });
      });
      assert.deepEqual(entered, [realParentDir, realTempHome]);

      // 6) Clicking "选择目录…" button still picks directory normally
      await act(async () => {
        (reactProps(chooseBtn).onClick as () => void)();
        await Promise.resolve();
      });
      assert.deepEqual(picked, [`${realParentDir}/child`]);
    } finally {
      await act(async () => { root.unmount(); });
      for (const k of keys) {
        if (saved.has(k)) g[k] = saved.get(k);
        else delete g[k];
      }
      rmSync(realTempHome, { recursive: true, force: true });
      rmSync(realParentDir, { recursive: true, force: true });
    }
  });

  it("W3-20: feedback.css & responsive.css enforce border-box, minmax(0,1fr), anywhere wrapping, and flex-wrap on ConfirmDialog", () => {
    const stylesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../styles");
    const feedback = readFileSync(join(stylesDir, "feedback.css"), "utf8");
    const responsive = readFileSync(join(stylesDir, "responsive.css"), "utf8");

    assert.match(feedback, /\.sp-confirm\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(feedback, /\.sp-confirm\s*\{[^}]*box-sizing:\s*border-box/);
    assert.match(feedback, /\.sp-confirm-title\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(feedback, /\.sp-confirm-text\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(feedback, /\.sp-confirm-actions\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(responsive, /\.sp-confirm-backdrop\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(responsive, /\.sp-confirm-backdrop\s*\{[^}]*box-sizing:\s*border-box/);
    assert.match(responsive, /@media\s*\(max-width:\s*768px\)[\s\S]*\.sp-confirm-backdrop\s*\{[^}]*padding:\s*16px\s+8px/);
    assert.match(responsive, /@media\s*\(max-width:\s*768px\)[\s\S]*\.sp-confirm--modal\s*\{[^}]*box-sizing:\s*border-box/);
  });
});
