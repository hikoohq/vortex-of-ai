import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  DraftFlipGhost,
  isReducedMotionActive,
  measureCardTargetRect,
  shouldIgnoreFormEsc,
  useDraftFlipMotion,
  type DraftFlipMotionController,
  type FlipRect,
} from "./draft-motion.js";

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private _text = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }

  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get nodeValue(): string { return this._text; }
  set nodeValue(val: string) { this._text = String(val ?? ""); }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(val ?? ""); return; }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(val)));
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

interface AnimateCall {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  resolve: () => void;
  cancelled: boolean;
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = {
    setProperty(name: string, val: string) { this[name] = val; },
    removeProperty(name: string) { delete this[name]; return ""; },
  };
  rect: FlipRect = { left: 0, top: 0, width: 200, height: 60 };
  animate?: (keyframes: Keyframe[], options: KeyframeAnimationOptions) => { finished: Promise<void>; cancel: () => void };

  constructor(tagName: string, ownerDocument: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get className(): string { return this.attributes.get("class") ?? ""; }
  set className(val: string) { this.attributes.set("class", val); }
  get hidden(): boolean { return this.hasAttribute("hidden"); }
  set hidden(val: boolean) {
    if (val) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  get inert(): boolean { return this.hasAttribute("inert"); }
  set inert(val: boolean) {
    if (val) this.setAttribute("inert", "");
    else this.removeAttribute("inert");
  }

  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attributes.set(name, str);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  addEventListener(): void {}
  removeEventListener(): void {}
  getBoundingClientRect() {
    const { left, top, width, height } = this.rect;
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) };
  }
  matches(selector: string): boolean {
    return selector.split(",").some((raw) => {
      const part = raw.trim();
      if (!part) return false;
      const clsAttr = /^\.([A-Za-z0-9_-]+)\[([^\]]+)\]$/.exec(part);
      if (clsAttr) {
        return this.className.split(/\s+/).includes(clsAttr[1]) && this.hasAttribute(clsAttr[2]);
      }
      const multiAttr = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(part);
      if (multiAttr) {
        return this.getAttribute(multiAttr[1]) === multiAttr[2] && this.getAttribute(multiAttr[3]) === multiAttr[4];
      }
      const attrEq = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(part);
      if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
      const attrOnly = /^\[([^\]]+)\]$/.exec(part);
      if (attrOnly) return this.hasAttribute(attrOnly[1]);
      if (part.startsWith(".")) return this.className.split(/\s+/).includes(part.slice(1));
      return this.tagName === part.toUpperCase();
    });
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (predicate(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector: string): FakeElement[] {
    return this.findAll((el) => el.matches(selector));
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: Record<string, unknown> | null = null;
  onCreateElement?: (el: FakeElement) => void;

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    const el = new FakeElement(tag, this);
    this.onCreateElement?.(el);
    return el;
  }
  createElementNS(ns: string, tag: string): FakeElement { return new FakeElement(tag, this, ns); }
  createTextNode(text: string): FakeNode { return new FakeNode(3, "#text", this, String(text)); }
  createComment(text: string): FakeNode { return new FakeNode(8, "#comment", this, String(text)); }
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelector(selector: string): FakeElement | null { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector: string): FakeElement[] { return this.documentElement.querySelectorAll(selector); }
}

async function withFakeDom<T>(
  fn: (env: {
    document: FakeDocument;
    container: FakeElement;
    setMatchMediaReduced: (value: boolean) => void;
    animateCalls: AnimateCall[];
    enableAnimate: (enabled: boolean) => void;
  }) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "SVGElement", "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

  let matchMediaReduced = false;
  let animateEnabled = true;
  const animateCalls: AnimateCall[] = [];
  const document = new FakeDocument();
  document.onCreateElement = (el) => {
    if (!animateEnabled) return;
    el.animate = (keyframes, options) => {
      let resolve!: () => void;
      const finished = new Promise<void>((res) => { resolve = res; });
      const call: AnimateCall = { keyframes, options, resolve, cancelled: false };
      animateCalls.push(call);
      return {
        finished,
        cancel: () => { call.cancelled = true; },
      };
    };
  };

  class FakeIFrameElement extends FakeElement {}
  const fakeWindow: Record<string, unknown> = {
    document,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    matchMedia: (query: string) => ({
      matches: query.includes("prefers-reduced-motion: reduce") ? matchMediaReduced : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  document.defaultView = fakeWindow;

  g.window = fakeWindow;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = document.createElement("div");
  document.body.appendChild(container);
  try {
    return await fn({
      document,
      container,
      setMatchMediaReduced: (v) => { matchMediaReduced = v; },
      animateCalls,
      enableAnimate: (v) => { animateEnabled = v; },
    });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

describe("draft-motion shared primitives & FLIP controller", () => {
  it("detects reduced motion from SSR, explicit dataset flag, and media query", async () => {
    assert.equal(isReducedMotionActive(), true, "SSR without document defaults to reduced motion");

    await withFakeDom(async ({ document, setMatchMediaReduced }) => {
      assert.equal(isReducedMotionActive(), false);
      document.documentElement.dataset.spReducedMotion = "true";
      assert.equal(isReducedMotionActive(), true);
      delete document.documentElement.dataset.spReducedMotion;
      assert.equal(isReducedMotionActive(), false);
      setMatchMediaReduced(true);
      assert.equal(isReducedMotionActive(), true);
    });
  });

  it("ignores form Esc during IME composition, expanded comboboxes, or open overlays", async () => {
    await withFakeDom(async ({ document }) => {
      const input = document.createElement("input");
      document.body.appendChild(input);

      assert.equal(shouldIgnoreFormEsc({ key: "Enter", defaultPrevented: false, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: true, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, isComposing: true, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, keyCode: 229, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), false);

      // Expanded combobox blocks Esc
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-expanded", "true");
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), true);
      input.removeAttribute("aria-expanded");
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), false);

      // Open popover/dialog blocks Esc
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      document.body.appendChild(dialog);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), true);
    });
  });

  it("F-01: blocks Esc for active .paper-popover / menu / alertdialog and ignores hidden/inert/closing background dialogs", async () => {
    await withFakeDom(async ({ document }) => {
      const input = document.createElement("input");
      document.body.appendChild(input);
      const escEvent = () => ({ key: "Escape", defaultPrevented: false, target: input }) as unknown as KeyboardEvent;

      // 1. Active .paper-popover, .sp-menu-list, [role="menu"], [role="alertdialog"] must block form Esc
      for (const setup of [
        (el: FakeElement) => { el.className = "paper-popover"; },
        (el: FakeElement) => { el.className = "sp-menu-list"; },
        (el: FakeElement) => { el.setAttribute("role", "menu"); },
        (el: FakeElement) => { el.setAttribute("role", "alertdialog"); },
      ]) {
        const overlay = document.createElement("div");
        setup(overlay);
        document.body.appendChild(overlay);
        assert.equal(shouldIgnoreFormEsc(escEvent()), true);
        document.body.removeChild(overlay);
      }

      // 2. Background keep-alive tab / hidden / inert / closing dialogs must NOT block form Esc
      for (const markInactive of [
        (panel: FakeElement) => { panel.hidden = true; },
        (panel: FakeElement) => { panel.setAttribute("data-scope-active", "false"); },
        (panel: FakeElement) => { panel.inert = true; },
        (panel: FakeElement) => { panel.setAttribute("aria-hidden", "true"); },
        (panel: FakeElement) => { panel.setAttribute("data-state", "closing"); },
      ]) {
        const bgTab = document.createElement("div");
        markInactive(bgTab);
        const hiddenDialog = document.createElement("div");
        hiddenDialog.setAttribute("role", "dialog");
        bgTab.appendChild(hiddenDialog);
        document.body.appendChild(bgTab);
        assert.equal(shouldIgnoreFormEsc(escEvent()), false);
        document.body.removeChild(bgTab);
      }

      // 3. Anti-case: host dialog excludes itself when passed as `container`, but still blocks on nested/portaled overlays
      const drawer = document.createElement("div");
      drawer.className = "publish-drawer-root";
      drawer.setAttribute("role", "dialog");
      const drawerInput = document.createElement("input");
      drawer.appendChild(drawerInput);
      document.body.appendChild(drawer);
      const drawerEsc = () => ({ key: "Escape", defaultPrevented: false, target: drawerInput }) as unknown as KeyboardEvent;

      assert.equal(shouldIgnoreFormEsc(drawerEsc(), drawer as unknown as HTMLElement), false);

      const childPopover = document.createElement("div");
      childPopover.className = "paper-popover";
      drawer.appendChild(childPopover);
      assert.equal(shouldIgnoreFormEsc(drawerEsc(), drawer as unknown as HTMLElement), true);
      drawer.removeChild(childPopover);

      const confirmAlert = document.createElement("div");
      confirmAlert.setAttribute("role", "alertdialog");
      document.body.appendChild(confirmAlert);
      assert.equal(shouldIgnoreFormEsc(drawerEsc(), drawer as unknown as HTMLElement), true);
      document.body.removeChild(confirmAlert);
      document.body.removeChild(drawer);
    });
  });

  it("measures target card rect only when visible inside an unhidden list panel", async () => {
    await withFakeDom(async ({ document }) => {
      const panel = document.createElement("div");
      panel.className = "sld-list-panel";
      panel.rect = { left: 20, top: 60, width: 320, height: 400 };
      const wrap = document.createElement("div");
      const cell = document.createElement("div");
      cell.className = "paper-cardlist-cell";
      cell.setAttribute("data-card-key", "item-1");
      cell.rect = { left: 28, top: 120, width: 304, height: 64 };
      wrap.appendChild(cell);
      panel.appendChild(wrap);
      document.body.appendChild(panel);

      assert.deepEqual(measureCardTargetRect(wrap as unknown as HTMLElement, "item-1"), {
        left: 28,
        top: 120,
        width: 304,
        height: 64,
      });
      assert.equal(measureCardTargetRect(wrap as unknown as HTMLElement, "missing"), null);
      assert.equal(measureCardTargetRect(null, "item-1"), null);

      // Hidden panel returns null
      panel.setAttribute("aria-hidden", "true");
      assert.equal(measureCardTargetRect(wrap as unknown as HTMLElement, "item-1"), null);
      panel.removeAttribute("aria-hidden");

      // Scrolled completely below panel returns null
      cell.rect = { left: 28, top: 520, width: 304, height: 64 };
      assert.equal(measureCardTargetRect(wrap as unknown as HTMLElement, "item-1"), null);
    });
  });

  it("animates FLIP ghost with exact Beat-3 parameters, clears on finish, and honors reduced-motion & selection-drift anti-cases", async () => {
    await withFakeDom(async ({ document, container, animateCalls }) => {
      let ctrl!: DraftFlipMotionController;
      let panelEl!: FakeElement;
      let cardEl!: FakeElement;

      function Harness({
        createOpen,
        selectedId,
        selectedVisible,
      }: {
        createOpen: boolean;
        selectedId: string | null;
        selectedVisible: boolean;
      }) {
        const listWrapRef = useRef<HTMLDivElement | null>(null);
        ctrl = useDraftFlipMotion({ listWrapRef, createOpen, selectedId, selectedVisible });
        return (
          <div
            className="sld-list-panel"
            ref={(el) => {
              if (el) {
                panelEl = el as unknown as FakeElement;
                panelEl.rect = { left: 10, top: 50, width: 320, height: 500 };
              }
            }}
          >
            <div ref={listWrapRef}>
              {selectedVisible && selectedId && (
                <div
                  className="paper-cardlist-cell"
                  data-card-key={selectedId}
                  ref={(el) => {
                    if (el) {
                      cardEl = el as unknown as FakeElement;
                      cardEl.rect = { left: 20, top: 180, width: 300, height: 42 };
                    }
                  }}
                />
              )}
            </div>
            <DraftFlipGhost ghost={ctrl.flipGhost} ghostRef={ctrl.flipGhostRef} density="compact" />
          </div>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} selectedVisible={false} />);
        });

        // 1. Happy path: stage flip with tall sourceRect (height clamped to 84) -> close create & reveal card
        ctrl.stageFlip({
          id: "ws-1",
          title: "Workspace Alpha",
          meta: "1 repo",
          sourceRect: { left: 400, top: 100, width: 600, height: 500 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-1" selectedVisible />);
        });
        assert.equal(animateCalls.length, 1);
        const call1 = animateCalls[0]!;
        assert.equal(call1.options.duration, 300);
        assert.equal(call1.options.easing, "cubic-bezier(0.23, 1, 0.32, 1)");
        assert.equal(call1.options.fill, "forwards");
        assert.equal(call1.keyframes[0]?.transform, "translate3d(0, 0, 0) scale(1, 1)");
        assert.equal(call1.keyframes[0]?.opacity, 0.96);
        // dx = 20 - 400 = -380, dy = 180 - 100 = 80, sx = 300 / 600 = 0.5, sy = 42 / 84 = 0.5
        assert.equal(call1.keyframes[1]?.transform, "translate3d(-380px, 80px, 0) scale(0.5, 0.5)");
        assert.equal(call1.keyframes[1]?.opacity, 0.14);
        const ghostEl = document.body.findAll((el) => el.className.includes("paper-flip-ghost"))[0];
        assert.ok(ghostEl, "expected .paper-flip-ghost portal element");
        assert.equal(ghostEl.style.left, "400px");
        assert.equal(ghostEl.style.top, "100px");
        assert.equal(ghostEl.style.width, "600px");
        assert.equal(ghostEl.style.height, "84px", "sourceRect height must clamp to 84px");

        // Resolving WAAPI animation unmounts the ghost cleanly
        await act(async () => {
          call1.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        assert.equal(document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length, 0);

        // 2. Anti-case: user switches selection to another item before create closes -> pending flip dropped
        await act(async () => {
          root.render(<Harness createOpen selectedId="ws-1" selectedVisible />);
        });
        ctrl.stageFlip({
          id: "ws-2",
          title: "Workspace Beta",
          meta: "0 repos",
          sourceRect: { left: 400, top: 100, width: 600, height: 200 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-other" selectedVisible />);
        });
        assert.equal(animateCalls.length, 1, "stale pending flip must not animate onto a different selected item");

        // 3. Anti-case: reduced motion active skips flip completely
        document.documentElement.dataset.spReducedMotion = "true";
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} selectedVisible={false} />);
        });
        ctrl.stageFlip({
          id: "ws-3",
          title: "Workspace Gamma",
          meta: "0 repos",
          sourceRect: { left: 400, top: 100, width: 600, height: 200 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-3" selectedVisible />);
        });
        assert.equal(animateCalls.length, 1, "reduced motion must short-circuit FLIP animation");
        delete document.documentElement.dataset.spReducedMotion;

        // 4. Anti-case: resetFlip mid-animation cancels WAAPI animation and unmounts ghost
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} selectedVisible={false} />);
        });
        ctrl.stageFlip({
          id: "ws-4",
          title: "Workspace Delta",
          meta: "2 repos",
          sourceRect: { left: 400, top: 100, width: 600, height: 70 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-4" selectedVisible />);
        });
        assert.equal(animateCalls.length, 2);
        const call2 = animateCalls[1]!;
        assert.equal(call2.cancelled, false);
        await act(async () => {
          ctrl.resetFlip();
        });
        assert.equal(call2.cancelled, true, "resetFlip must cancel in-flight WAAPI animation");
        assert.equal(document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length, 0);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("clears flip ghost gracefully when element.animate is unavailable", async () => {
    await withFakeDom(async ({ document, container, enableAnimate }) => {
      enableAnimate(false);
      let ctrl!: DraftFlipMotionController;

      function Harness({ createOpen, selectedId }: { createOpen: boolean; selectedId: string | null }) {
        const listWrapRef = useRef<HTMLDivElement | null>(null);
        ctrl = useDraftFlipMotion({
          listWrapRef,
          createOpen,
          selectedId,
          selectedVisible: Boolean(selectedId),
        });
        return (
          <div className="sld-list-panel">
            <div ref={listWrapRef}>
              {selectedId && <div className="paper-cardlist-cell" data-card-key={selectedId} />}
            </div>
            <DraftFlipGhost ghost={ctrl.flipGhost} ghostRef={ctrl.flipGhostRef} />
          </div>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} />);
        });
        ctrl.stageFlip({
          id: "no-waapi",
          title: "Fallback Card",
          meta: "meta",
          sourceRect: { left: 300, top: 80, width: 500, height: 60 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="no-waapi" />);
        });
        assert.equal(document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length, 0);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});
