import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_UI_PREFERENCES,
  failedPrecondition,
  invalidArgument,
  notFound,
  type AdapterCapabilitySummary,
  type HarnessCapabilities,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { formatVortexError } from "./errors.js";
import {
  buildCliWorkbenchLaunchCards,
  partitionCliLaunchCardsWithProbe,
  resolveHarnessProbeStatus,
  resolveRequestedDerivedSubTab,
} from "./identity-workbench/harness-probe-status.js";
import { SharedRemoveIdentityDrawer } from "./identity-workbench/IdentityWorkbenchDrawers.js";
import type { IdentityWorkbenchItem } from "./identity-workbench/model.js";
import { bookmarkMarketClient } from "./market-bookmark.js";
import { MarketInstallPanel } from "./market-install-panel.js";
import type { MarketPreview } from "./market-preview-model.js";
import {
  MAX_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS,
  parseContextWindowTokensInput,
} from "./model-effort-model.js";
import {
  computeToastSaveBarOffset,
  deepEqualSlice,
  reconcilePageDraftCommit,
  reconcilePageDraftSync,
  stepTwoClickConfirm,
} from "./page-draft-state.js";
import * as PageSaveBarModule from "./page-save-bar.js";
import { PaperToastProvider } from "./paper-toast.js";
import {
  isAnchorSubstantiallyClipped,
  resolveAnchoredVerticalBounds,
  useAnchoredPopover,
} from "./popover.js";
import {
  buildShellDebugRequest,
  dispatchShellDebugLaunch,
  mergeCommittedCombinationIdentity,
  preflightLaunchCwd,
} from "./quick-launch-flow.js";
import { UsageBurnHeatmap } from "./usage/UsageBurnHeatmap.js";
import { UsageNativeMetaStrip } from "./usage/UsageStatusBanners.js";
import { reorderCardsForPreferredHarness } from "../terminal/cli-workbench-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(here));

function readStyle(name: string): string {
  return readFileSync(join(pkgRoot, "styles", name), "utf8");
}

function createBridge(
  invoke: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
): UiBridge {
  return {
    platform: "darwin",
    invoke: invoke as UiBridge["invoke"],
    onEvent: () => () => {},
    getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES }),
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

function adapterCaps(partial: Partial<AdapterCapabilitySummary>): AdapterCapabilitySummary {
  return {
    modelOverride: false,
    openTui: false,
    openDesktop: false,
    supportedModelProtocols: [],
    ...partial,
  };
}

function harnessCaps(partial: Partial<HarnessCapabilities>): HarnessCapabilities {
  return {
    detect: true,
    launch: true,
    resume: false,
    interrupt: false,
    history: false,
    mcp: false,
    skills: false,
    modelOverride: false,
    isolatedProfile: false,
    openTui: false,
    openDesktop: false,
    ...partial,
  };
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private _text = "";
  constructor(nodeType: number, nodeName: string, doc: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = doc;
    this._text = text;
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get nodeValue(): string { return this._text; }
  set nodeValue(v: string) { this._text = String(v ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8
      ? this._text
      : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
  }
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.childNodes.some((child) => child.contains(other));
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
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  rect = { top: 200, bottom: 234, left: 40, right: 240, width: 200, height: 34 };
  scrollHeight = 0;
  clientHeight = 0;
  scrollWidth = 0;
  clientWidth = 0;
  offsetWidth = 200;
  offsetHeight = 160;
  hidden = false;
  tabIndex = 0;
  constructor(tag: string, doc: FakeDocument) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }
  get className(): string { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  get children(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement);
  }
  get classList() {
    return {
      add: (...tokens: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const t of tokens) if (t) set.add(t);
        this.className = [...set].join(" ");
      },
      remove: (...tokens: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const t of tokens) set.delete(t);
        this.className = [...set].join(" ");
      },
      toggle: (token: string, force?: boolean) => {
        const has = this.className.split(/\s+/).includes(token);
        const next = force ?? !has;
        if (next) this.classList.add(token);
        else this.classList.remove(token);
        return next;
      },
      contains: (token: string) => this.className.split(/\s+/).includes(token),
    };
  }
  append(...items: Array<FakeNode | string>) {
    for (const item of items) {
      if (typeof item === "string") {
        this.appendChild(new FakeNode(3, "#text", this.ownerDocument, item));
      } else {
        this.appendChild(item);
      }
    }
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  matches(_sel: string): boolean { return false; }
  querySelector(_sel: string): FakeElement | null { return null; }
  querySelectorAll(_sel: string): FakeElement[] { return []; }
  getBoundingClientRect() { return { ...this.rect }; }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k === "tabindex") this.tabIndex = Number(v);
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  hasAttribute(k: string) { return this.attributes.has(k); }
  closest(_sel: string): FakeElement | null { return null; }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string; target?: unknown; currentTarget?: unknown; defaultPrevented?: boolean; preventDefault?: () => void }) {
    ev.target = ev.target ?? this;
    ev.currentTarget = this;
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return true;
  }
  findAll(pred: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (pred(child)) out.push(child);
        child.findAll(pred, out);
      }
    }
    return out;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  defaultView: unknown = null;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.documentElement.clientWidth = 1280;
    this.body = new FakeElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, this); }
  createTextNode(text: string) { return new FakeNode(3, "#text", this, text); }
  createComment(text: string) { return new FakeNode(8, "#comment", this, text); }
  querySelector(selector: string): FakeElement | null {
    if (selector === ".sky-utility-bar") {
      return this.body.findAll((el) => el.className.split(/\s+/).includes("sky-utility-bar"))[0] ?? null;
    }
    return null;
  }
  querySelectorAll() { return []; }
  getElementById() { return null; }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string; target?: unknown }) {
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return true;
  }
}

function getReactProps(el: FakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function clickButton(btn: FakeElement): Promise<void> {
  const props = getReactProps(btn);
  const onClick = props?.onClick as ((event: { preventDefault: () => void; stopPropagation: () => void }) => void) | undefined;
  assert.ok(onClick, `expected onClick handler on button "${btn.textContent}"`);
  await act(async () => {
    onClick({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

async function withFakeDom(fn: (ctx: { document: FakeDocument; container: FakeElement }) => Promise<void>) {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "SVGElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

  class FakeIFrameElement extends FakeElement {}
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const storageMap = new Map<string, string>();
  const win = {
    document: doc,
    innerHeight: 800,
    innerWidth: 1280,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
      clear: () => { storageMap.clear(); },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    getComputedStyle: (el: FakeElement) => ({
      overflowY: el.style.overflowY ?? "visible",
      overflowX: el.style.overflowX ?? "visible",
      maxWidth: "",
      getPropertyValue: () => "",
    }),
  };
  doc.defaultView = win;

  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.window = win;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;

  try {
    await fn({ document: doc, container });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

describe("Wave 0 shared UI regressions", () => {
  it("keeps theme/modal/scrim/count/field-slot CSS tokens and guards intact", () => {
    const theme = readStyle("theme.css");
    assert.match(theme, /--sp-z-floating:\s*900;/);
    assert.match(theme, /--sp-z-modal:\s*1200;/);
    assert.match(theme, /--sp-z-popover:\s*2100;/);
    assert.match(theme, /--sp-scrim:\s*rgba\(24,\s*18,\s*12,\s*0\.36\);/);
    assert.match(theme, /--sp-scrim:\s*rgba\(4,\s*8,\s*22,\s*0\.56\);/);

    const responsive = readStyle("responsive.css");
    assert.match(responsive, /\.sp-confirm-backdrop\s*\{[\s\S]*z-index:\s*var\(--sp-z-modal,\s*1200\)/);
    assert.match(responsive, /\.sp-confirm-backdrop\s*\{[\s\S]*background:\s*var\(--sp-scrim/);

    const market = readStyle("market.css");
    assert.match(market, /\.moc-modal-backdrop\s*\{[\s\S]*z-index:\s*var\(--sp-z-modal,\s*1200\)/);
    assert.match(market, /\.moc-modal-backdrop\s*\{[\s\S]*background:\s*var\(--sp-scrim/);
    assert.equal(market.includes("color-mix(in srgb, var(--sp-ink) 45%"), false);

    const listDetail = readStyle("list-detail.css");
    assert.match(listDetail, /\.sld-root--workbench \.sld-count\s*\{[\s\S]*flex:\s*0 0 auto;/);
    assert.equal(/\.sld-root--workbench \.sld-count\s*\{[^}]*max-width:\s*50%/.test(listDetail), false);

    const form = readStyle("form.css");
    assert.match(form, /\.sp-field-slot\s*\{[\s\S]*min-height:\s*calc\(var\(--sp-field-slot-lines\) \* 1\.5em\)/);
    assert.match(form, /\.sp-field-slot\.sp-field-error[\s\S]*-webkit-line-clamp:\s*unset;[\s\S]*overflow:\s*visible;/);
  });

  it("closes anchored popovers when scrolling out of a scroll ancestor and respects top chrome", async () => {
    await withFakeDom(async ({ document, container }) => {
      const topBar = document.createElement("div");
      topBar.className = "sky-utility-bar";
      topBar.rect = { top: 6, bottom: 44, left: 0, right: 1280, width: 1280, height: 38 };
      document.body.appendChild(topBar);

      const scroller = document.createElement("div");
      scroller.style.overflowY = "auto";
      scroller.rect = { top: 56, bottom: 760, left: 0, right: 1280, width: 1280, height: 704 };
      scroller.scrollHeight = 1400;
      scroller.clientHeight = 704;
      container.appendChild(scroller);

      let closedCount = 0;
      let capturedAnchor: FakeElement | null = null;
      let capturedPopover: FakeElement | null = null;

      function Demo() {
        const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
          true,
          () => { closedCount += 1; },
          { placement: "top" },
        );
        return createElement(
          "div",
          null,
          createElement("button", {
            ref: (el: unknown) => {
              anchorRef.current = el as HTMLButtonElement | null;
              capturedAnchor = el as FakeElement | null;
            },
          }, "Trigger"),
          createElement("div", {
            ref: (el: unknown) => {
              popoverRef.current = el as HTMLDivElement | null;
              capturedPopover = el as FakeElement | null;
            },
          }, "Menu"),
        );
      }

      const root = createRoot(scroller as unknown as Element);
      await act(async () => { root.render(createElement(Demo)); });
      assert.ok(capturedAnchor && capturedPopover);
      const anchor = capturedAnchor as FakeElement;
      const popover = capturedPopover as FakeElement;
      document.body.appendChild(popover);
      anchor.rect = { top: 70, bottom: 104, left: 40, right: 240, width: 200, height: 34 };

      // Scrolling inside the popover itself must NOT dismiss it.
      await act(async () => { document.dispatchEvent({ type: "scroll", target: popover }); });
      assert.equal(closedCount, 0);

      // Scrolling the ancestor while anchor remains inside repositions and keeps top >= scroll container top.
      await act(async () => { document.dispatchEvent({ type: "scroll", target: scroller }); });
      assert.equal(closedCount, 0);
      if (popover.style.top) {
        assert.ok(Number.parseInt(popover.style.top, 10) >= 56, `popover top ${popover.style.top} must not overlap top chrome`);
      }

      // Scrolling only 2px past the scroll container top must NOT dismiss the popover.
      anchor.rect = { top: 54, bottom: 88, left: 40, right: 240, width: 200, height: 34 };
      await act(async () => { document.dispatchEvent({ type: "scroll", target: scroller }); });
      assert.equal(closedCount, 0);

      // Scrolling the ancestor so >= 50% of anchor crosses above the scroll container top dismisses it.
      anchor.rect = { top: 30, bottom: 64, left: 40, right: 240, width: 200, height: 34 };
      await act(async () => { document.dispatchEvent({ type: "scroll", target: scroller }); });
      assert.equal(closedCount, 1);

      await act(async () => { root.unmount(); });
    });

    // Pure geometry assertions for symmetric top escape and 50% clip threshold.
    assert.equal(
      isAnchorSubstantiallyClipped(
        { top: 54, bottom: 88, left: 40, right: 240, width: 200, height: 34 },
        { top: 56, bottom: 760, left: 0, right: 1280 },
      ),
      false,
    );
    assert.equal(
      isAnchorSubstantiallyClipped(
        { top: 39, bottom: 73, left: 40, right: 240, width: 200, height: 34 },
        { top: 56, bottom: 760, left: 0, right: 1280 },
      ),
      true,
    );
    const escapedTop = resolveAnchoredVerticalBounds({
      anchorTop: 520,
      anchorBottom: 554,
      viewH: 760,
      pad: 8,
      offset: 6,
      topChromeBottom: 48,
      placement: "top",
      scrollBounds: { top: 460, bottom: 700, hasVerticalScrollContainer: true },
    });
    assert.equal(escapedTop.minTop, 48);
    assert.equal(escapedTop.spaceAbove, 520 - 6 - 48);
  });

  it("clamps upward popovers inside short landscape/IME viewports so top never goes negative (UX-01)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const win = globalThis.window as unknown as {
        innerWidth: number;
        innerHeight: number;
        dispatchEvent: (ev: { type: string }) => void;
      };
      // Simulate landscape mobile viewport shrunk by soft keyboard: 865x180 with anchor near bottom (top=128)
      win.innerWidth = 865;
      win.innerHeight = 180;
      document.documentElement.clientWidth = 865;
      let capturedAnchor: FakeElement | null = null;
      let capturedPopover: FakeElement | null = null;
      let forcePlace: (() => void) | null = null;

      function Demo() {
        const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
          true,
          () => {},
          { placement: "top", offset: 6 },
        );
        forcePlace = place;
        return createElement(
          "div",
          null,
          createElement("button", {
            ref: (el: unknown) => {
              anchorRef.current = el as HTMLButtonElement | null;
              capturedAnchor = el as FakeElement | null;
            },
          }, "@"),
          createElement("div", {
            ref: (el: unknown) => {
              popoverRef.current = el as HTMLDivElement | null;
              capturedPopover = el as FakeElement | null;
            },
          }, "MentionList"),
        );
      }

      const root = createRoot(container as unknown as Element);
      await act(async () => { root.render(createElement(Demo)); });
      assert.ok(capturedAnchor && capturedPopover && forcePlace);
      const anchor = capturedAnchor as FakeElement;
      const popover = capturedPopover as FakeElement;
      document.body.appendChild(popover);
      anchor.rect = { top: 128, bottom: 156, left: 40, right: 72, width: 32, height: 28 };
      popover.offsetHeight = 220;
      popover.offsetWidth = 260;

      // Reposition after wiring realistic geometry
      await act(async () => { forcePlace?.(); });
      const maxH180 = Number.parseInt(popover.style.maxHeight || "0", 10);
      const bottom180 = Number.parseInt(popover.style.bottom || "0", 10);
      assert.ok(maxH180 > 0 && maxH180 <= 118, `expected maxHeight <= 118 in 180px viewport, got ${popover.style.maxHeight}`);
      assert.ok(180 - bottom180 - maxH180 >= 4, `expected computed top >= 4px, got ${180 - bottom180 - maxH180}`);

      // Even tighter 96px IME viewport (spaceAbove < 48): top still must never go negative!
      win.innerHeight = 96;
      anchor.rect = { top: 56, bottom: 84, left: 40, right: 72, width: 32, height: 28 };
      await act(async () => { forcePlace?.(); });
      const maxH96 = Number.parseInt(popover.style.maxHeight || "0", 10);
      const bottom96 = Number.parseInt(popover.style.bottom || "0", 10);
      assert.ok(maxH96 > 0 && maxH96 <= 88, `expected maxHeight <= 88 in 96px viewport, got ${popover.style.maxHeight}`);
      assert.ok(96 - bottom96 - maxH96 >= 4, `expected computed top >= 4px in 96px viewport, got ${96 - bottom96 - maxH96}`);

      await act(async () => { root.unmount(); });
    });
  });

  it("hides message action bars by default on touchscreens and reveals only the tapped message (UX-03)", async () => {
    const transcriptCss = readStyle("transcript.css");
    assert.doesNotMatch(
      transcriptCss,
      /@media\s*\(hover:\s*none\)\s*\{\s*\.spt-root\s+\.spt-actions\s*\{\s*opacity:\s*1;/,
      "touchscreen media rule must NOT permanently reveal every .spt-actions bar",
    );
    const { TranscriptMessage } = await import("./transcript-message.js");
    await withFakeDom(async ({ document, container }) => {
      document.documentElement.dataset.spViewport = "mobile";
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(
            "div",
            null,
            createElement(TranscriptMessage, {
              role: "assistant",
              dataMsgId: "m1",
              actions: createElement("button", null, "Reply"),
              children: "First message",
            }),
            createElement(TranscriptMessage, {
              role: "assistant",
              dataMsgId: "m2",
              actions: createElement("button", null, "Reply"),
              children: "Second message",
            }),
          ),
        );
      });
      const articles = container.findAll((el) => el.tagName === "ARTICLE");
      assert.equal(articles.length, 2);
      assert.equal(articles[0].getAttribute("data-actions-open"), null);
      assert.equal(articles[1].getAttribute("data-actions-open"), null);

      const bubbles = container.findAll((el) => el.className.includes("spt-bubble"));
      await act(async () => {
        (getReactProps(bubbles[0])?.onClick as ((ev: { target: FakeElement }) => void) | undefined)?.({ target: bubbles[0] });
      });
      assert.equal(articles[0].getAttribute("data-actions-open"), "true");
      assert.equal(articles[1].getAttribute("data-actions-open"), null);

      // Tapping message 2 switches open toolbar strictly to message 2 (only 1 visible at a time)
      await act(async () => {
        (getReactProps(bubbles[1])?.onClick as ((ev: { target: FakeElement }) => void) | undefined)?.({ target: bubbles[1] });
      });
      assert.equal(articles[0].getAttribute("data-actions-open"), null);
      assert.equal(articles[1].getAttribute("data-actions-open"), "true");

      // Parent re-rendering with fresh `actions` JSX element references must NOT collapse open bar
      await act(async () => {
        root.render(
          createElement(
            "div",
            null,
            createElement(TranscriptMessage, {
              role: "assistant",
              dataMsgId: "m1",
              actions: createElement("button", null, "Reply"),
              children: "First message",
            }),
            createElement(TranscriptMessage, {
              role: "assistant",
              dataMsgId: "m2",
              actions: createElement("button", null, "Reply"),
              children: "Second message (updated)",
            }),
          ),
        );
      });
      const articlesAfterRerender = container.findAll((el) => el.tagName === "ARTICLE");
      assert.equal(articlesAfterRerender[1].getAttribute("data-actions-open"), "true");

      // Tapping message 2 again dismisses its action bar cleanly
      const bubblesAfterRerender = container.findAll((el) => el.className.includes("spt-bubble"));
      await act(async () => {
        (getReactProps(bubblesAfterRerender[1])?.onClick as ((ev: { target: FakeElement }) => void) | undefined)?.({ target: bubblesAfterRerender[1] });
      });
      assert.equal(articlesAfterRerender[1].getAttribute("data-actions-open"), null);

      await act(async () => { root.unmount(); });
    });
  });

  it("re-exports extracted page-draft-state pure helpers from page-save-bar", () => {
    assert.equal(PageSaveBarModule.deepEqualSlice, deepEqualSlice);
    assert.equal(PageSaveBarModule.reconcilePageDraftSync, reconcilePageDraftSync);
    assert.equal(PageSaveBarModule.reconcilePageDraftCommit, reconcilePageDraftCommit);
    assert.equal(PageSaveBarModule.stepTwoClickConfirm, stepTwoClickConfirm);
    assert.equal(PageSaveBarModule.computeToastSaveBarOffset, computeToastSaveBarOffset);
  });

  it("enforces [1,024, 100,000,000] bounds on context window override inputs", () => {
    assert.equal(MIN_CONTEXT_WINDOW_TOKENS, 1_024);
    assert.equal(MAX_CONTEXT_WINDOW_TOKENS, 100_000_000);
    assert.deepEqual(parseContextWindowTokensInput(""), { kind: "empty" });
    assert.deepEqual(parseContextWindowTokensInput("1"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1023"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1024"), { kind: "valid", tokens: 1_024 });
    assert.deepEqual(parseContextWindowTokensInput("200000"), { kind: "valid", tokens: 200_000 });
    assert.deepEqual(parseContextWindowTokensInput("1M"), { kind: "valid", tokens: 1_000_000 });
    assert.deepEqual(parseContextWindowTokensInput("100M"), { kind: "valid", tokens: 100_000_000 });
    assert.deepEqual(parseContextWindowTokensInput("100000001"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("1000000000M"), { kind: "invalid" });
    assert.deepEqual(parseContextWindowTokensInput("999999999999999"), { kind: "invalid" });

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhMsg = tr("shared.identity.contextWindowInvalid", "");
      assert.match(zhMsg, /1,024–100,000,000/);
      assert.doesNotMatch(zhMsg, /1K–100M/);
      i18n.set("en");
      const enMsg = tr("shared.identity.contextWindowInvalid", "");
      assert.match(enMsg, /1,024 and 100,000,000/);
      assert.doesNotMatch(enMsg, /1K–100M/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("formats newly registered error codes and raw share-login text in zh-CN and en", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        formatVortexError(invalidArgument("missing", { code: "SANDBOX_WRITE_PATH_MISSING", path: "/no/such" })),
        /\/no\/such.*不存在/,
      );
      assert.match(
        formatVortexError(invalidArgument("protected", { code: "SANDBOX_WRITE_PATH_PROTECTED", path: "/Volumes" })),
        /\/Volumes.*受保护/,
      );
      assert.match(
        formatVortexError(notFound("missing", { code: "WORKSPACE_FILE_NOT_FOUND", path: "README.md" })),
        /README\.md.*复制保留/,
      );
      assert.match(
        formatVortexError(invalidArgument("outside", { code: "MEMBER_CWD_OUTSIDE_WORKSPACE", cwd: "../../etc" })),
        /\.\.\/\.\.\/etc.*工作区/,
      );
      assert.match(
        formatVortexError(invalidArgument("header", { code: "GATEWAY_FORBIDDEN_HEADER", header: "host" })),
        /host.*禁用请求头/,
      );
      assert.match(
        formatVortexError(invalidArgument("dup", { code: "GATEWAY_DUPLICATE_VIRTUAL_MODEL", modelId: "gpt-main" })),
        /gpt-main.*重复/,
      );
      assert.match(
        formatVortexError("Log in with the CLI before sharing credentials."),
        /无法共享.*登录状态/,
      );

      i18n.set("en");
      assert.match(
        formatVortexError(invalidArgument("protected", { code: "SANDBOX_WRITE_PATH_PROTECTED", path: "/Volumes" })),
        /\/Volumes.*protected/i,
      );
      assert.match(
        formatVortexError(invalidArgument("dup", { code: "GATEWAY_DUPLICATE_VIRTUAL_MODEL", modelId: "gpt-main" })),
        /gpt-main.*duplicated/i,
      );
      assert.match(
        formatVortexError("Log in with the CLI before sharing credentials."),
        /not signed in locally/i,
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("handles uninstalled bundled plugins without disabled badge and routes CTA to Discover", async () => {
    const bridge = createBridge(async (method) => {
      if (method === "market.list") return { catalog_revision: 1, items: [], releases: [] };
      if (method === "market.plugin.inventory") {
        return {
          plugins: [
            {
              id: "hikoo.channel-lark",
              name: "飞书 / Lark",
              description: "飞书机器人与群聊渠道",
              source: "available",
              enabled: false,
              publisher: "official",
              activeVersion: "0.1.0",
            },
            {
              id: "hikoo.channel-slack",
              name: "Slack",
              description: "Slack 渠道",
              source: "installed",
              enabled: false,
              publisher: "official",
              activeVersion: "0.1.0",
            },
          ],
        };
      }
      return {};
    });

    const client = bookmarkMarketClient(bridge, "channel");
    const catalog = await client.list(false);
    const lark = catalog.items.find((item) => item.id === "plugin:hikoo.channel-lark");
    const slack = catalog.items.find((item) => item.id === "plugin:hikoo.channel-slack");
    assert.ok(lark && slack);
    assert.deepEqual(lark.tags, ["available"]);
    assert.equal(lark.summary.includes("已停用"), false);
    assert.ok(slack.tags?.includes("disabled"));
    assert.ok(slack.summary.includes("已停用"));

    await withFakeDom(async ({ container }) => {
      const manageCalls: Array<{ itemId?: string; tab?: string }> = [];
      const preview = await client.preview({ id: "plugin:hikoo.channel-lark", version: "0.1.0", commit: "local" });
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge}>
            <PaperToastProvider>
              <MarketInstallPanel
                pin={{ id: "plugin:hikoo.channel-lark", version: "0.1.0", commit: "local" }}
                versions={[{ id: "plugin:hikoo.channel-lark", version: "0.1.0", commit_sha: "local", content_sha256: "" }]}
                expectedDigest=""
                installer={{
                  preview: async () => preview as MarketPreview,
                  install: async () => ({ ok: false as const, error: { code: "NOT_SUPPORTED", message: "" } }),
                }}
                active
                onSelect={() => {}}
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onManageInstalled={(itemId, tab) => manageCalls.push({ itemId, tab })}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await new Promise((r) => setTimeout(r, 20));
      await act(async () => {});
      const discoverBtn = container.findAll((el) => el.getAttribute("data-action") === "market-goto-discover")[0];
      assert.ok(discoverBtn, "uninstalled bundled plugin must render Discover button");
      const btnText = discoverBtn.textContent;
      assert.match(btnText, /发现|Discover/);
      await clickButton(discoverBtn);
      assert.deepEqual(manageCalls, [{ itemId: "hikoo.channel-lark", tab: "market" }]);
      await act(async () => { root.unmount(); });
    });
  });

  it("removes empty heatmap Tab stops, applies roving tabIndex when active, and keeps controlled native details open", () => {
    const emptyHtml = renderToStaticMarkup(createElement(UsageBurnHeatmap, { cells: [] }));
    assert.equal(emptyHtml.includes('tabindex="0"'), false, "empty heatmap must expose 0 Tab stops");

    const activeHtml = renderToStaticMarkup(
      createElement(UsageBurnHeatmap, {
        cells: [
          { weekday: 2, hour: 14, tokens: 12_000, requests: 3 },
          { weekday: 2, hour: 15, tokens: 4_000, requests: 1 },
        ],
      }),
    );
    const tabZeroMatches = activeHtml.match(/tabindex="0"/g) ?? [];
    assert.equal(tabZeroMatches.length, 1, "active heatmap must expose exactly 1 roving Tab stop");

    const detailsOpenHtml = renderToStaticMarkup(
      createElement(UsageNativeMetaStrip, {
        effectiveSource: "all",
        open: true,
        nativeMeta: {
          cacheHit: true,
          filesScanned: 0,
          scanDurationMs: 12,
          dedupedNativeCount: 0,
          targets: { "codex-cli": { files: 4, records: 10 } },
        },
      }),
    );
    assert.match(detailsOpenHtml, /<details[^>]*open=""/);
  });

  it("never misclassifies probe-failed CLI engines as desktop-only and maps tools deep-link tab", () => {
    const failedCli = resolveHarnessProbeStatus({
      harness: {
        id: "custom-codex",
        name: "Custom Codex",
        targetId: "codex-cli",
        available: false,
        granted: true,
        error: "probe failed",
      },
      adapter: { kind: "cli", displayName: "Codex", capabilities: harnessCaps({ openTui: true, openDesktop: true }) },
      effectiveCapabilities: { openTui: false, openDesktop: true, identityLogin: false, supportedModelProtocols: [] },
    });
    assert.equal(failedCli.probeFailed, true);
    assert.equal(failedCli.isDesktopEngine, false);
    assert.equal(failedCli.supportsDesktop, false);
    assert.equal(failedCli.supportsTui, false);

    const healthyDesktopApp = resolveHarnessProbeStatus({
      harness: {
        id: "kimi-app",
        name: "Kimi Desktop",
        targetId: "kimi-cli",
        available: true,
        granted: true,
      },
      adapter: { kind: "cli", displayName: "Kimi", capabilities: harnessCaps({ openTui: true, openDesktop: true }) },
      effectiveCapabilities: { openTui: false, openDesktop: true },
    });
    assert.equal(healthyDesktopApp.probeFailed, false);
    assert.equal(healthyDesktopApp.isDesktopEngine, true);
    assert.equal(healthyDesktopApp.supportsDesktop, true);

    const cards = buildCliWorkbenchLaunchCards({
      identities: [
        {
          id: "codex-broken",
          name: "Broken Codex",
          default: true,
          ref: { harness: "codex-broken" },
          targetId: "codex-cli",
          issues: [{ severity: "error", code: "HARNESS_UNAVAILABLE", message: "unavailable" }],
          document: {},
        } as unknown as IdentityWorkbenchItem,
      ],
      identityById: new Map(),
      recents: [],
      harnessCapabilities: { "codex-broken": adapterCaps({ openTui: false, openDesktop: false }) },
      adapterCapabilities: { "codex-cli": adapterCaps({ openTui: true, openDesktop: false }) },
      reorder: reorderCardsForPreferredHarness,
    });
    const partitioned = partitionCliLaunchCardsWithProbe(cards, 6);
    assert.equal(partitioned.probeFailedCount, 1);
    assert.equal(partitioned.desktopOnlyCount, 0);

    // Uninstalled declared desktop adapter must NOT be misclassified as CLI probe failure.
    const uninstalledDesktop = resolveHarnessProbeStatus({
      harness: {
        id: "cursor-desktop",
        targetId: "cursor-desktop",
        name: "Cursor",
        available: false,
        granted: true,
        entry: "/Applications/Cursor.app",
        error: "app not installed",
      } as never,
      adapter: { id: "cursor-desktop", kind: "desktop" } as never,
      effectiveCapabilities: harnessCaps({ openTui: false, openDesktop: true }),
    });
    assert.equal(uninstalledDesktop.probeFailed, false);
    assert.equal(uninstalledDesktop.supportsDesktop, false);
    assert.equal(uninstalledDesktop.isDesktopEngine, true);
    assert.equal(uninstalledDesktop.failureText, undefined);

    // Launchable CLI card must always take precedence in partitionCliLaunchCardsWithProbe.
    const mixed = partitionCliLaunchCardsWithProbe(
      [
        { key: "cli-ok", tuiSupported: true, probeFailed: true },
        { key: "cli-bad", tuiSupported: false, probeFailed: true },
      ],
      6,
    );
    assert.equal(mixed.launchable.length, 1);
    assert.equal(mixed.launchable[0].key, "cli-ok");
    assert.equal(mixed.probeFailedCount, 1);

    assert.equal(resolveRequestedDerivedSubTab({ tab: "tools" }), "toolsPrompt");
    assert.equal(resolveRequestedDerivedSubTab({ derivedSubTab: "launch" }), "launch");
  });

  it("displays active secretary and project group references inside SharedRemoveIdentityDrawer", async () => {
    await withFakeDom(async ({ container, document }) => {
      const bridge = createBridge(async (method) => {
        if (method === "shell.identityReferences") {
          return {
            available: true,
            items: [
              { kind: "secretary", targetId: "sec-1", name: "首席秘书", match: "primary" },
              { kind: "group", targetId: "grp-1", name: "核心研发组", match: "primary" },
            ],
          };
        }
        return {};
      });
      const target = {
        id: "dev-ident",
        name: "架构师身份",
        default: false,
        ref: { identity: "dev-ident" },
        issues: [],
        document: {},
      } as unknown as IdentityWorkbenchItem;

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge}>
            <SharedRemoveIdentityDrawer
              target={target}
              busy={false}
              onClose={() => {}}
              onSubmit={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      await new Promise((r) => setTimeout(r, 10));
      await act(async () => {});
      const refList = document.body.findAll((el) => el.hasAttribute("data-remove-identity-refs"))[0];
      assert.ok(refList, "remove drawer must render active references warning list");
      assert.match(refList.textContent, /首席秘书/);
      assert.match(refList.textContent, /核心研发组/);
      await act(async () => { root.unmount(); });
    });

    // When reference lookup fails or returns available: false, delete must remain blocked.
    await withFakeDom(async ({ container, document }) => {
      let submitted = 0;
      const failBridge = createBridge(async (method) => {
        if (method === "shell.identityReferences") {
          return { available: false, items: [] };
        }
        return {};
      });
      const target = {
        id: "dev-fail",
        name: "失败校验身份",
        default: false,
        ref: { identity: "dev-fail" },
        issues: [],
        document: {},
      } as unknown as IdentityWorkbenchItem;
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={failBridge}>
            <SharedRemoveIdentityDrawer
              target={target}
              busy={false}
              onClose={() => {}}
              onSubmit={() => { submitted += 1; }}
            />
          </UiBridgeProvider>,
        );
      });
      await new Promise((r) => setTimeout(r, 10));
      await act(async () => {});
      const submitBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("type") === "submit",
      )[0];
      assert.ok(submitBtn, "submit button should exist");
      assert.equal(submitBtn.hasAttribute("disabled"), true, "submit button must stay disabled when refs check failed");
      assert.equal(submitted, 0);
      await act(async () => { root.unmount(); });
    });
  });

  it("preflights CWD before write RPCs, merges partial-success identities, and routes shell debug targets", async () => {
    let skippedInvokeCalls = 0;
    const hiddenCwdPreflight = await preflightLaunchCwd({
      invoke: async () => {
        skippedInvokeCalls += 1;
        throw failedPrecondition("missing dir", { code: "TERMINAL_CWD_NOT_FOUND", path: "/deleted/dir" });
      },
      cwd: "/deleted/dir",
      required: true,
      checkExists: true,
      showCwdField: false,
    });
    assert.deepEqual(hiddenCwdPreflight, { ok: true, cwd: "" });
    assert.equal(skippedInvokeCalls, 0);

    const failedPreflight = await preflightLaunchCwd({
      invoke: async () => {
        throw failedPrecondition("missing dir", { code: "TERMINAL_CWD_NOT_FOUND", path: "/no/such/dir" });
      },
      cwd: "/no/such/dir",
      required: true,
      checkExists: true,
    });
    assert.equal(failedPreflight.ok, false);
    if (!failedPreflight.ok) assert.match(failedPreflight.error, /工作目录已不存在|no longer exists/i);

    const okPreflight = await preflightLaunchCwd({
      invoke: (async () => ({ cwd: "/real/dir" })) as UiBridge["invoke"],
      cwd: "/real/dir",
      required: true,
      checkExists: true,
    });
    assert.deepEqual(okPreflight, { ok: true, cwd: "/real/dir" });

    const createdItem = {
      id: "forked-id",
      name: "Forked",
      default: false,
      ref: { identity: "forked-id" },
      harnessId: "codex",
      issues: [],
      tools: [],
      document: {},
    } as unknown as IdentityWorkbenchItem;
    const merged = mergeCommittedCombinationIdentity({
      identities: [],
      committedItem: createdItem,
      combinationId: "combo-1",
    });
    assert.equal(merged.nextStrategy, "mounted");
    assert.equal(merged.nextSelectedRefKey, "identity:forked-id");
    assert.equal(merged.identities.length, 1);
    assert.deepEqual(merged.identities[0].tools, [{ kind: "combination", id: "combo-1" }]);

    assert.deepEqual(
      buildShellDebugRequest({
        targetRef: { identity: "dev-1" },
        cwd: "/work/repo",
        terminalApp: "cli-workbench",
        embeddedSupported: true,
      }),
      {
        params: { identity: "dev-1", cwd: "/work/repo", mode: "embedded", surface: "workbench" },
        targetKind: "workbench",
      },
    );

    const invoked: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const dispatchRes = await dispatchShellDebugLaunch({
      invoke: async (method, params) => {
        invoked.push({ method, params });
        return { opened: true, mode: "embedded", terminalId: "term-42" } as never;
      },
      targetRef: { identity: "dev-1" },
      cwd: "/work/repo",
      terminalApp: "cli-workbench",
      embeddedSupported: true,
    });
    assert.equal(dispatchRes.targetKind, "workbench");
    assert.equal(dispatchRes.terminalId, "term-42");
    assert.deepEqual(invoked[0], {
      method: "locations.openTerminal",
      params: { identity: "dev-1", cwd: "/work/repo", mode: "embedded", surface: "workbench" },
    });
  });
});
