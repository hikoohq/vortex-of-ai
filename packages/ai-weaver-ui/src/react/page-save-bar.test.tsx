import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { dialogStack } from "./dialog-stack.js";
import { UserTagEditor } from "./dual-tag-fields.js";
import { getKeepViewAliveSnapshot } from "./keep-alive.js";
import {
  computeSaveBarFocusOverlap,
  computeToastSaveBarOffset,
  deepEqualSlice,
  ensureFocusedControlAboveSaveBar,
  PageSaveBar,
  reconcilePageDraftCommit,
  reconcilePageDraftSync,
  shouldHandleSaveBarShortcut,
  stepTwoClickConfirm,
  usePageDraftState,
  type PageDraftState,
} from "./page-save-bar.js";
import { PaperCard } from "./paper-card.js";
import { PaperSelect } from "./paper-select.js";
import { SurfaceScopeProvider } from "./surface-scope.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, "..", "..");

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

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get nodeValue(): string {
    return this._text;
  }
  set nodeValue(val: string) {
    this._text = String(val ?? "");
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(val ?? "");
      return;
    }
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
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {};
  dataset: Record<string, string> = {};
  value = "";
  disabled = false;
  inert = false;
  tabIndex = 0;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", val);
  }
  get classList() {
    const read = () => new Set((this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean));
    const write = (set: Set<string>) => {
      if (set.size === 0) this.attributes.delete("class");
      else this.attributes.set("class", [...set].join(" "));
    };
    return {
      contains: (name: string) => read().has(name),
      add: (...names: string[]) => {
        const set = read();
        for (const n of names) if (n) set.add(n);
        write(set);
      },
      remove: (...names: string[]) => {
        const set = read();
        for (const n of names) set.delete(n);
        write(set);
      },
    };
  }
  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === "disabled") this.disabled = true;
    if (name === "inert") this.inert = true;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "inert") this.inert = false;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return name === "inert" ? this.inert || this.attributes.has(name) : this.attributes.has(name);
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur instanceof FakeElement) {
      if (selector.includes("hidden") && cur.hasAttribute("hidden")) return cur;
      if (selector.includes("inert") && cur.hasAttribute("inert")) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() {
    return { top: 40, bottom: 72, left: 20, right: 220, width: 200, height: 32 };
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type ?? "");
    const target = event.target ?? this;
    const enriched = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      stopImmediatePropagation() {},
      ...event,
      target,
      currentTarget: this,
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(enriched);
    if (enriched.bubbles && this.parentNode instanceof FakeElement) {
      this.parentNode.dispatchEvent(enriched);
    } else if (enriched.bubbles && this.ownerDocument) {
      this.ownerDocument.dispatchEvent(enriched);
    }
    return !enriched.defaultPrevented;
  }
  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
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
  querySelectorAll(selector: string): FakeElement[] {
    if (selector.includes("button")) {
      return this.findAll((el) => el.tagName === "BUTTON" && !el.disabled);
    }
    return this.findAll((el) => el.tagName === selector.toUpperCase());
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  defaultView: Record<string, unknown> | null = null;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }
  createTextNode(text: string): FakeNode {
    return new FakeNode(3, "#text", this, String(text));
  }
  createComment(text: string): FakeNode {
    return new FakeNode(8, "#comment", this, String(text));
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type ?? "");
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return !event.defaultPrevented;
  }
  getElementById(id: string): FakeElement | null {
    return this.documentElement.findAll((el) => el.getAttribute("id") === id)[0] ?? null;
  }
  querySelector(selector: string): FakeElement | null {
    const fieldMatch = /^\[data-field-id="([^"]+)"\]$/.exec(selector);
    if (fieldMatch) {
      return this.documentElement.findAll((el) => el.getAttribute("data-field-id") === fieldMatch[1])[0] ?? null;
    }
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

async function withFakeDom<T>(
  run: (env: { document: FakeDocument; container: FakeElement; outside: FakeElement }) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLIFrameElement",
    "SVGElement",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const k of keys) {
    if (k in g) saved.set(k, g[k]);
  }
  class FakeIFrameElement extends FakeElement {}
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  const outside = doc.createElement("div");
  doc.body.appendChild(container);
  doc.body.appendChild(outside);
  const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const cancelRaf = (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const win: Record<string, unknown> = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc.defaultView = win;
  g.window = win;
  g.document = doc;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.requestAnimationFrame = raf;
  g.cancelAnimationFrame = cancelRaf;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    return await run({ document: doc, container, outside });
  } finally {
    dialogStack.destroy();
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  }
}

function reactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function clickElement(el: FakeElement): void {
  const props = reactProps(el);
  if (typeof props.onClick === "function") {
    (props.onClick as (event: unknown) => void)({
      type: "click",
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
  }
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createBridge(overrides: Partial<UiPreferences> = {}): UiBridge {
  const prefs: UiPreferences = {
    locale: "zh-CN",
    theme: "day",
    density: "compact",
    motion: "system",
    sound: false,
    startupLanding: "catalog",
    sendShortcut: "enter",
    tabTransition: "partition",
    windowFrame: "book",
    transcriptLayout: "bubble",
    aiContextBadgeIcon: "brain",
    chatImageLimit: 4,
    showEvalDistillActions: false,
    quotaAutoRefresh: false,
    confirmBeforeSave: true,
    feedbackOrb: false,
    ...overrides,
  };
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: async () => ({} as never),
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

describe("PageSaveBar pure primitives", () => {
  it("compares primitives, arrays, Dates, Sets, Maps, and nested plain objects via deepEqualSlice", () => {
    assert.equal(deepEqualSlice(NaN, NaN), true);
    assert.equal(deepEqualSlice({ a: [1, 2], d: new Date(1000) }, { a: [1, 2], d: new Date(1000) }), true);
    assert.equal(deepEqualSlice({ a: [1, 2] }, { a: [1, 3] }), false);
    assert.equal(deepEqualSlice(new Set(["a", "b"]), new Set(["b", "a"])), true);
    assert.equal(deepEqualSlice(new Map([["k", { n: 1 }]]), new Map([["k", { n: 1 }]])), true);
    assert.equal(deepEqualSlice(new Map([["k", { n: 1 }]]), new Map([["k", { n: 2 }]])), false);
  });

  it("transitions two-click confirmation cleanly with mutual exclusion and bypass", () => {
    assert.deepEqual(stepTwoClickConfirm(null, "save", true), { nextArmed: "save", execute: null });
    assert.deepEqual(stepTwoClickConfirm("save", "save", true), { nextArmed: null, execute: "save" });
    assert.deepEqual(stepTwoClickConfirm("save", "reset", true), { nextArmed: "reset", execute: null });
    assert.deepEqual(stepTwoClickConfirm(null, "save", false), { nextArmed: null, execute: "save" });
  });

  it("reconciles page draft sync and commit snapshots without clobbering post-submit edits", () => {
    const adopted = reconcilePageDraftSync({
      draft: { title: "A", tags: ["t1"] },
      baseline: { title: "A", tags: ["t1"] },
      nextServer: { title: "A2", tags: ["t1"] },
      entityChanged: false,
    });
    assert.deepEqual(adopted, { draft: { title: "A2", tags: ["t1"] }, baseline: { title: "A2", tags: ["t1"] }, dirty: false, synced: true });

    const preserved = reconcilePageDraftSync({
      draft: { title: "Local" },
      baseline: { title: "A" },
      nextServer: { title: "Remote" },
      entityChanged: false,
    });
    assert.equal(preserved.draft.title, "Local");
    assert.equal(preserved.baseline.title, "Remote");
    assert.equal(preserved.dirty, true);

    const committed = reconcilePageDraftCommit(
      { draft: { title: "v2" }, baseline: { title: "v0" }, entityKey: "item-1", changeToken: 3 },
      { title: "v1" },
      "item-1",
    );
    assert.deepEqual(committed.draft, { title: "v2" });
    assert.deepEqual(committed.baseline, { title: "v1" });
    assert.equal(committed.changeToken, 4);

    const staleIgnored = reconcilePageDraftCommit(committed, { title: "old" }, "item-0");
    assert.equal(staleIgnored, committed);
  });

  it("gates Cmd/Ctrl+S shortcuts by SurfaceScope, dialog stack layer, IME composition, and hidden/inert state", () => {
    const doc = new FakeDocument();
    const bar = doc.createElement("div");
    doc.body.appendChild(bar);
    const modal = doc.createElement("div");
    doc.body.appendChild(modal);

    const base = {
      enableShortcut: true,
      surfaceActive: true,
      barElement: bar as unknown as HTMLElement,
      dialogStackSize: 0,
      topDialogLayer: null as HTMLElement | null,
      key: "s",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 83,
    };

    assert.equal(shouldHandleSaveBarShortcut(base), true);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, surfaceActive: false }), false);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, enableShortcut: false }), false);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, isComposing: true }), false);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, shiftKey: true }), false);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, dialogStackSize: 1, topDialogLayer: modal as unknown as HTMLElement }), false);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, dialogStackSize: 1, topDialogLayer: null }), false);

    // Bar inside the topmost dialog layer (e.g. drawer's own save bar) IS allowed
    modal.appendChild(bar);
    assert.equal(shouldHandleSaveBarShortcut({ ...base, dialogStackSize: 1, topDialogLayer: modal as unknown as HTMLElement }), true);

    // Hidden or inert ancestor blocks shortcut
    modal.setAttribute("hidden", "");
    assert.equal(shouldHandleSaveBarShortcut({ ...base, dialogStackSize: 1, topDialogLayer: modal as unknown as HTMLElement }), false);
  });
});

describe("usePageDraftState & PageSaveBar React behavior", () => {
  it("tracks dirty state, resets synchronously on entity switch, preserves post-submit edits, and manages keep-alive", async () => {
    await withFakeDom(async ({ container }) => {
      interface Draft {
        name: string;
        tags: string[];
      }
      let latest: PageDraftState<Draft> | null = null;
      const seenFrames: Array<{ entityKey: string; draftName: string; dirty: boolean }> = [];

      function Harness({ entityKey, server }: { entityKey: string; server: Draft }) {
        const state = usePageDraftState(server, { entityKey });
        latest = state;
        seenFrames.push({ entityKey, draftName: state.draft.name, dirty: state.dirty });
        return <div>{state.draft.name}</div>;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness entityKey="e1" server={{ name: "Alpha", tags: ["a"] }} />);
        });
        assert.equal(latest!.dirty, false);
        assert.equal(getKeepViewAliveSnapshot().keepAlive, false);

        // No-op patch keeps changeToken stable
        const tokenBefore = latest!.changeToken;
        await act(async () => {
          latest!.patchDraft({ name: "Alpha" });
        });
        assert.equal(latest!.changeToken, tokenBefore);

        // Real edit marks dirty and activates keep-alive
        await act(async () => {
          latest!.patchDraft({ name: "Alpha Edited", tags: ["a", "b"] });
        });
        assert.equal(latest!.dirty, true);
        assert.equal(getKeepViewAliveSnapshot().keepAlive, true);

        // Commit submitted snapshot while newer edit exists keeps dirty true
        await act(async () => {
          latest!.commit({ name: "Alpha Mid", tags: ["a"] }, "e1");
        });
        assert.equal(latest!.dirty, true);
        assert.equal(latest!.draft.name, "Alpha Edited");
        assert.equal(latest!.baseline.name, "Alpha Mid");

        // Reset reverts to baseline and releases keep-alive
        await act(async () => {
          latest!.reset();
        });
        assert.equal(latest!.dirty, false);
        assert.equal(latest!.draft.name, "Alpha Mid");
        assert.equal(getKeepViewAliveSnapshot().keepAlive, false);

        // Edit again then switch entity -> zero stale frame flash and clean state
        await act(async () => {
          latest!.patchDraft({ name: "Dirty E1" });
        });
        assert.equal(latest!.dirty, true);
        seenFrames.length = 0;

        await act(async () => {
          root.render(<Harness entityKey="e2" server={{ name: "Beta", tags: [] }} />);
        });
        assert.equal(latest!.draft.name, "Beta");
        assert.equal(latest!.dirty, false);
        assert.equal(
          seenFrames.some((f) => f.entityKey === "e2" && f.draftName !== "Beta"),
          false,
          "Switching entityKey must never render a stale frame of the previous entity",
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("handles two-click confirm, Esc/outside/changeToken disarm, dirtySections jump, and Cmd/Ctrl+S gating", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container, outside }) => {
        let saveCount = 0;
        let resetCount = 0;
        const jumped: string[] = [];
        const bridge = createBridge({ confirmBeforeSave: true });
        const root = createRoot(container as unknown as Element);

        const renderBar = async (props: Partial<Parameters<typeof PageSaveBar>[0]> & { activeScope?: boolean } = {}) => {
          const { activeScope = true, ...barProps } = props;
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <SurfaceScopeProvider active={activeScope}>
                  <PageSaveBar
                    dirty={true}
                    dirtySections={[
                      { id: "basic", label: "基础信息", onJump: () => jumped.push("basic") },
                      { id: "members", label: "成员", onJump: () => jumped.push("members") },
                    ]}
                    onSave={() => {
                      saveCount += 1;
                    }}
                    onReset={() => {
                      resetCount += 1;
                    }}
                    {...barProps}
                  />
                </SurfaceScopeProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
        };

        try {
          await renderBar({ changeToken: 1, confirmBeforeSave: true });
          assert.match(container.textContent, /有 2 处未保存改动/);

          // Jumpable section chip invokes onJump
          const chips = container.findAll((el) => el.className.includes("sp-page-save-bar-chip"));
          assert.equal(chips.length, 2);
          await act(async () => {
            clickElement(chips[1]!);
          });
          assert.deepEqual(jumped, ["members"]);

          // First click arms save; second click executes save
          const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
          await act(async () => {
            clickElement(saveBtn);
          });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "true");
          assert.equal(saveCount, 0);

          // Outside pointerdown disarms
          await act(async () => {
            document.dispatchEvent({ type: "pointerdown", target: outside });
          });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "false");

          // Arm again, then Escape disarms
          await act(async () => {
            clickElement(saveBtn);
          });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "true");
          await act(async () => {
            document.dispatchEvent({
              type: "keydown",
              key: "Escape",
              isComposing: false,
              keyCode: 27,
              preventDefault() {},
              stopImmediatePropagation() {},
            });
          });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "false");

          // Arm again, then changeToken bump disarms
          await act(async () => {
            clickElement(saveBtn);
          });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "true");
          await renderBar({ changeToken: 2, confirmBeforeSave: true });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "false");

          // Cmd+S respects two-click confirm: first arms, repeat ignored, second executes
          const fireCmdS = (repeat = false) => {
            const ev = {
              type: "keydown",
              key: "s",
              metaKey: true,
              ctrlKey: false,
              altKey: false,
              shiftKey: false,
              repeat,
              isComposing: false,
              keyCode: 83,
              defaultPrevented: false,
              preventDefault() {
                this.defaultPrevented = true;
              },
            };
            document.dispatchEvent(ev);
            return ev;
          };

          await act(async () => {
            const e1 = fireCmdS(false);
            assert.equal(e1.defaultPrevented, true);
          });
          assert.equal(saveBtn.getAttribute("data-confirm-armed"), "true");
          assert.equal(saveCount, 0);

          await act(async () => {
            const eRepeat = fireCmdS(true);
            assert.equal(eRepeat.defaultPrevented, true);
          });
          assert.equal(saveCount, 0, "Key repeat must not confirm through two-click guard");

          await act(async () => {
            fireCmdS(false);
          });
          assert.equal(saveCount, 1);

          // Inactive SurfaceScope blocks Cmd+S
          await renderBar({ activeScope: false, confirmBeforeSave: false });
          await act(async () => {
            const eInactive = fireCmdS(false);
            assert.equal(eInactive.defaultPrevented, false);
          });
          assert.equal(saveCount, 1);

          // Open blocking dialog on dialogStack blocks Cmd+S for background PageSaveBar
          await renderBar({ activeScope: true, confirmBeforeSave: false });
          const modalLayer = document.createElement("div");
          modalLayer.setAttribute("data-dialog-stack-layer", "true");
          document.body.appendChild(modalLayer);
          const dialogId = dialogStack.push({
            getLayerElement: () => modalLayer as unknown as HTMLElement,
            getDialogElement: () => modalLayer as unknown as HTMLElement,
            isBusy: () => false,
            onRequestClose: () => {},
          });
          await act(async () => {
            const eBlocked = fireCmdS(false);
            assert.equal(eBlocked.defaultPrevented, false);
          });
          assert.equal(saveCount, 1);
          dialogStack.pop(dialogId);

          // Reset confirmation is independent of confirmBeforeSave: clicking Reset opens ConfirmDialog even when confirmBeforeSave=false
          const resetBtn = container.findAll((el) => el.getAttribute("data-action") === "page-reset")[0]!;
          await act(async () => {
            clickElement(resetBtn);
          });
          assert.equal(resetCount, 0, "Reset with default confirmBeforeReset=true must ask ConfirmDialog first");
          const confirmResetBtn = document.body.findAll(
            (el) => el.tagName === "BUTTON" && el.className.includes("sp-button--danger") && el.textContent.includes("恢复已保存"),
          )[0];
          assert.ok(confirmResetBtn, "expected ConfirmDialog danger confirm button for Reset");
          await act(async () => {
            clickElement(confirmResetBtn);
          });
          assert.equal(resetCount, 1);

          // Create mode never requires two-click confirm even when preferences.confirmBeforeSave === true
          await renderBar({ mode: "create", dirty: false, canSave: true, confirmBeforeSave: undefined });
          const createBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
          await act(async () => {
            clickElement(createBtn);
          });
          assert.equal(saveCount, 2);

          // Pristine create form with unmet prerequisites hides red error bar and disables primary button;
          // once edited with remaining issues, shows one compact issue chip (no message duplication) and non-primary button.
          await renderBar({
            mode: "create",
            dirty: false,
            canSave: true,
            validationIssues: [{ fieldId: "f-url", label: "Chat 地址", message: "请输入完整地址" }],
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-validation-issues") === "true").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!.disabled, true);
          await renderBar({
            mode: "create",
            dirty: true,
            canSave: true,
            validationIssues: [{ fieldId: "f-url", label: "Chat 地址", message: "请输入完整地址" }],
          });
          const dirtyCreateBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
          assert.equal(dirtyCreateBtn.className.includes("sp-button--primary"), false);
          assert.equal(container.findAll((el) => el.getAttribute("data-validation-issue-chip") === "f-url").length, 1);
          assert.match(container.textContent, /还需完善：Chat 地址（请输入完整地址）/);
          assert.equal((container.textContent.match(/Chat 地址/g) ?? []).length, 1);

          // Default visibility is "dirty-only" (clean edit renders 0 DOM) and explicit confirmBeforeSave=false saves in 1 click
          await renderBar({ mode: "edit", dirty: false, visibility: undefined, confirmBeforeSave: undefined });
          assert.equal(container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          await renderBar({ mode: "edit", dirty: true, visibility: undefined, confirmBeforeSave: false });
          const singleClickSaveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
          await act(async () => {
            clickElement(singleClickSaveBtn);
          });
          assert.equal(saveCount, 3);

          // validationIssues waits until hidden tab panel becomes visible before scrolling/focusing, and never mutates aria-invalid imperatively
          const switchedTabs: string[] = [];
          const eventsOrder: string[] = [];
          const hiddenPanel = document.createElement("div");
          hiddenPanel.setAttribute("hidden", "");
          const targetInput = document.createElement("input");
          targetInput.setAttribute("id", "mirror-url-input");
          (targetInput as unknown as { scrollIntoView: () => void; focus: () => void }).scrollIntoView = () => {
            eventsOrder.push(`scroll:hidden=${hiddenPanel.getAttribute("hidden") !== null}`);
          };
          (targetInput as unknown as { focus: () => void }).focus = () => {
            eventsOrder.push(`focus:hidden=${hiddenPanel.getAttribute("hidden") !== null}`);
          };
          hiddenPanel.appendChild(targetInput);
          document.body.appendChild(hiddenPanel);

          const rafQueue: Array<() => void> = [];
          const prevRaf = globalThis.requestAnimationFrame;
          const prevCancelRaf = globalThis.cancelAnimationFrame;
          globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
            rafQueue.push(() => cb(0));
            return rafQueue.length;
          }) as typeof requestAnimationFrame;
          globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
          try {
            await renderBar({
              mode: "edit",
              dirty: true,
              canSave: false,
              validationIssues: [
                {
                  fieldId: "mirror-url-input",
                  label: "市场镜像地址",
                  message: "请输入以 https:// 开头的完整地址",
                  tabId: "network",
                },
              ],
              onSwitchTab: (tabId) => {
                switchedTabs.push(tabId);
                eventsOrder.push(`switch:${tabId}`);
              },
            });
            assert.match(container.textContent, /还需完善：市场镜像地址/);
            const guideSaveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
            assert.equal(guideSaveBtn.disabled, false);
            await act(async () => {
              clickElement(guideSaveBtn);
            });
            assert.equal(saveCount, 3, "clicking Save with validationIssues guides user instead of submitting");
            assert.deepEqual(switchedTabs, ["network"]);
            assert.deepEqual(eventsOrder, ["switch:network"], "must not scroll/focus while panel is still hidden");

            // Frame 1: panel still hidden -> retries on next frame
            rafQueue.shift()?.();
            assert.deepEqual(eventsOrder, ["switch:network"]);

            // Panel becomes visible -> Frame 2 scrolls and focuses without imperatively setting aria-invalid
            hiddenPanel.removeAttribute("hidden");
            rafQueue.shift()?.();
            assert.deepEqual(eventsOrder, ["switch:network", "scroll:hidden=false", "focus:hidden=false"]);
            assert.equal(targetInput.getAttribute("aria-invalid"), null, "PageSaveBar must not imperatively write aria-invalid");
          } finally {
            globalThis.requestAnimationFrame = prevRaf;
            globalThis.cancelAnimationFrame = prevCancelRaf;
          }

          // visibility="dirty-only" hides clean edit bar and renders when errorText is set
          await renderBar({ mode: "edit", dirty: false, visibility: "dirty-only" });
          assert.equal(container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          await renderBar({ mode: "edit", dirty: false, visibility: "dirty-only", errorText: "校验失败" });
          assert.equal(container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 1);
          assert.match(container.textContent, /校验失败/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("switches UserTagEditor default hint in draft mode (onChange without onSave) in both zh-CN and en", async () => {
    const prevLocale = i18n.get();
    try {
      await withFakeDom(async ({ container }) => {
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            i18n.set("zh-CN");
            root.render(<UserTagEditor itemKey="k1" userTags={["主力"]} onChange={() => {}} />);
          });
          assert.match(container.textContent, /随底部「保存」一并落盘本机/);

          await act(async () => {
            i18n.set("en");
            root.render(<UserTagEditor itemKey="k1" userTags={["primary"]} onChange={() => {}} />);
          });
          assert.match(container.textContent, /Saved locally together when you click Save below/);

          // Legacy standalone onSave retains immediate hint
          await act(async () => {
            i18n.set("zh-CN");
            root.render(<UserTagEditor itemKey="k2" userTags={["主力"]} onSave={async () => {}} />);
          });
          assert.match(container.textContent, /仅本机生效，升级不覆盖、导出不外泄。/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("PageSaveBar static CSS craft gates", () => {
  it("computes desktop toast upward avoidance offset above visible bottom PageSaveBar without affecting hidden tabs or mobile", () => {
    const mkBar = (
      rect: { top: number; bottom: number; left: number; right: number; width: number; height: number },
      opts: { hidden?: boolean; disconnected?: boolean } = {},
    ) => ({
      isConnected: !opts.disconnected,
      closest: (selector: string) => (opts.hidden && selector.includes("hidden") ? ({} as Element) : null),
      getBoundingClientRect: () => rect,
    });

    // Empty / no save bar -> 0
    assert.equal(computeToastSaveBarOffset([], 800, 1280), 0);

    // Visible 2-line save bar above 40px status bar: top=684..bottom=760 -> topFromBottom=116, +12 gap = 128, -52 base = 76
    const dirtyBar = mkBar({ top: 684, bottom: 760, left: 320, right: 1260, width: 940, height: 76 });
    assert.equal(computeToastSaveBarOffset([dirtyBar], 800, 1280), 76);

    // Hidden keep-mounted tab save bar must NOT shift toasts
    const hiddenBar = mkBar({ top: 684, bottom: 760, left: 320, right: 1260, width: 940, height: 76 }, { hidden: true });
    assert.equal(computeToastSaveBarOffset([hiddenBar], 800, 1280), 0);

    // Mobile <= 640px renders toasts at top -> 0 offset
    assert.equal(computeToastSaveBarOffset([dirtyBar], 800, 390), 0);

    // Bar sitting only in top half of viewport is ignored
    const topBar = mkBar({ top: 120, bottom: 180, left: 320, right: 1260, width: 940, height: 60 });
    assert.equal(computeToastSaveBarOffset([topBar], 800, 1280), 0);

    // Picks tallest visible overlapping save bar and clamps to <= 35% of viewport height
    const cleanBar = mkBar({ top: 704, bottom: 760, left: 320, right: 1260, width: 940, height: 56 });
    assert.equal(computeToastSaveBarOffset([cleanBar, dirtyBar], 800, 1280), 76);

    // Rework 10d: Composer bottom action bar (data-sp-toast-avoid="true") lifts toast above Send button
    const composerFoot = mkBar({ top: 619, bottom: 645, left: 363, right: 866, width: 503, height: 26 });
    assert.equal(computeToastSaveBarOffset([composerFoot], 681, 1164), 22);
  });

  it("renders PaperCard badgeTooltip inside a portal-capable PaperTooltip anchor above card hit overlay", async () => {
    await withFakeDom(async ({ container }) => {
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <PaperCard
              title="novel-lore-bible"
              status={{ tone: "ok", label: "就绪" }}
              badge={
                <>
                  <span className="paper-card-badge-icon" aria-hidden="true" />
                  <span className="paper-card-badge-text">Antigravity</span>
                </>
              }
              badgeTooltip="来自 Antigravity (Desktop) · 软链，跟随原目录实时同步"
              onOpen={() => {}}
            />,
          );
        });
        const tipAnchors = container.findAll((el) =>
          (el.getAttribute("class") ?? "").includes("paper-card-badge-tip"),
        );
        assert.equal(tipAnchors.length, 1);
        const badges = container.findAll((el) =>
          (el.getAttribute("class") ?? "").includes("paper-card-badge "),
        );
        assert.equal(badges.length, 1);
        assert.equal(badges[0].getAttribute("title"), "");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("enforces 0 hardcoded hex colors, 0 transition:all, sticky positioning, and dual reduced-motion guards", async () => {
    const css = await readFile(join(pkgRoot, "styles", "config-card.css"), "utf8");
    const hexMatches = css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
    assert.deepEqual(hexMatches, [], "config-card.css must have 0 hardcoded hex colors");
    assert.equal(/transition\s*:\s*all\b/i.test(css), false, "config-card.css must not use transition: all");
    assert.match(css, /\.sp-page-save-bar\s*\{[\s\S]*position:\s*sticky;/, "PageSaveBar must use sticky positioning");
    assert.match(css, /\.sp-page-save-bar\s*\{[\s\S]*box-sizing:\s*border-box;/, "PageSaveBar must use border-box sizing");
    assert.match(css, /\.sp-inspector:has\(>\s*\.sp-page-save-bar\)/, "Inspector with PageSaveBar must flex-grow to pin bottom bar on short views");
    assert.equal(/\.sp-page-save-bar\s*\{[^}]*position:\s*fixed/i.test(css), false, "PageSaveBar must never use position: fixed");
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.sp-page-save-bar/);
    assert.match(css, /:root\[data-sp-reduced-motion="true"\]\s*\.sp-page-save-bar/);

    for (const file of ["identity-select.css", "paper-card.css", "workspace-select.css"]) {
      const sheet = (await readFile(join(pkgRoot, "styles", file), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
      assert.deepEqual(sheet.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], `${file} must have 0 hardcoded hex colors`);
      assert.equal(/transition\s*:\s*all\b/i.test(sheet), false, `${file} must not use transition: all`);
    }

    const paperCardCss = (await readFile(join(pkgRoot, "styles", "paper-card.css"), "utf8")).replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    assert.match(
      paperCardCss,
      /\.paper-card-head:has\(>\s*\.paper-card-status\)\s*>\s*\.paper-card-badge/,
      "paper-card.css must use direct-child combinators so tooltip-wrapped badges are not double-capped",
    );
    assert.match(
      paperCardCss,
      /\.paper-card-badge-tip\s*>\s*\.paper-card-badge\s*\{[^}]*max-width:\s*100%/,
      "tooltip-wrapped badge must fill its PaperTooltip anchor up to 100%",
    );
    const idSelectCss = (await readFile(join(pkgRoot, "styles", "identity-select.css"), "utf8")).replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    assert.match(
      idSelectCss,
      /\.paper-popover\.sp-idselect-popover\s*\{[^}]*overflow:\s*hidden;/,
      "IdentitySelect popover must beat base .paper-popover specificity regardless of CSS import order",
    );
    const wsSelectCss = (await readFile(join(pkgRoot, "styles", "workspace-select.css"), "utf8")).replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    assert.match(
      wsSelectCss,
      /\.paper-popover\.sp-wsselect-popover\s*\{[^}]*overflow:\s*hidden;/,
      "WorkspaceSelect popover must beat base .paper-popover specificity regardless of CSS import order",
    );

    const paperFilterCss = (await readFile(join(pkgRoot, "styles", "paper-filter.css"), "utf8")).replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const scrollbarsCss = (await readFile(join(pkgRoot, "styles", "scrollbars.css"), "utf8")).replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const popZ = Number(paperFilterCss.match(/\.paper-popover\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? NaN);
    const scrollZ = Number(scrollbarsCss.match(/\.sp-scrollbar\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? NaN);
    const tipZ = Number(paperFilterCss.match(/\.sp-tooltip\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? NaN);
    assert.ok(
      Number.isFinite(popZ) && Number.isFinite(scrollZ) && Number.isFinite(tipZ) && tipZ > scrollZ && scrollZ > popZ,
      `Expected tooltip z-index (${tipZ}) > overlay scrollbar (${scrollZ}) > popover (${popZ})`,
    );
  });

  it("C3: tall textarea scrolls only when caret line is covered and never pushes top past viewportTop; PaperSelect clears stale value when options empty", async () => {
    // 1. Tall element top clamping via viewportTop
    assert.equal(
      computeSaveBarFocusOverlap(
        { top: 40, bottom: 720, left: 20, right: 500, width: 480, height: 680 },
        { top: 540, bottom: 600, left: 0, right: 800, width: 800, height: 60 },
        16,
        0,
      ),
      24,
      "delta must cap at top - (viewportTop + margin) so focused area top stays visible",
    );

    // 2. Tall textarea: caret on line 1 (above save bar) must NOT scroll; caret on line 23 (covered) scrolls gently
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g.document;
    let scrolledBy = 0;
    const scroller = {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 0,
      parentElement: null,
      getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 }),
      scrollBy(opts: { top: number }) {
        scrolledBy += opts.top;
        this.scrollTop += opts.top;
      },
    };
    const lines = Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n");
    const textarea = {
      tagName: "TEXTAREA",
      value: lines,
      selectionEnd: 3, // line 0 (top of textarea)
      scrollTop: 0,
      clientWidth: 0,
      parentElement: scroller,
      getBoundingClientRect: () => ({ top: 80, bottom: 760, left: 20, right: 500, width: 480, height: 680 }),
    };
    const barEl = {
      contains: () => false,
      getBoundingClientRect: () => ({ top: 540, bottom: 600, left: 0, right: 800, width: 800, height: 60 }),
    };
    g.document = { activeElement: textarea };
    try {
      const topDelta = ensureFocusedControlAboveSaveBar(barEl as unknown as HTMLElement, textarea as unknown as Element, 16);
      assert.equal(topDelta, 0, "typing at top line of a tall textarea must not scroll");
      assert.equal(scrolledBy, 0);

      // Move caret down to line 23 (~80 + 23*20 = 540..560, covered by save bar at 540)
      textarea.selectionEnd = lines.indexOf("line-23") + 2;
      const bottomDelta = ensureFocusedControlAboveSaveBar(barEl as unknown as HTMLElement, textarea as unknown as Element, 16);
      assert.ok(bottomDelta > 0 && bottomDelta < 80, `expected gentle caret-line scroll, got ${bottomDelta}`);
      assert.equal(scrolledBy, bottomDelta);
    } finally {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }

    // 3. PaperSelect: options=[] with stale non-empty value still offers emptyLabel and clears on click
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      await withFakeDom(async ({ document, container }) => {
        const changes: string[][] = [];
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <PaperSelect
                label="出口代理"
                options={[]}
                values={["stale-proxy-id"]}
                placeholder="直连（无代理）"
                onChange={(next) => changes.push(next)}
              />,
            );
          });
          const trigger = container.findAll((el) => el.tagName === "BUTTON")[0]!;
          assert.match(trigger.textContent, /直连（无代理）/);
          assert.doesNotMatch(trigger.textContent, /stale-proxy-id/);
          await act(async () => {
            clickElement(trigger);
          });
          const opts = document.body.findAll((el) => el.getAttribute("role") === "option");
          assert.equal(opts.length, 1, "stale value with empty options must still expose emptyLabel option");
          assert.equal(opts[0]!.textContent.trim(), "直连（无代理）");
          await act(async () => {
            clickElement(opts[0]!);
          });
          assert.deepEqual(changes, [[]], "selecting emptyLabel option must clear stale value");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("reconcilePageDraftSync delegates dirty three-way merge to custom mergeDraft when supplied", () => {
    interface NestedDraft {
      basic: { name: string; lifecycle: string };
      notes: string;
    }
    const baseline: NestedDraft = { basic: { name: "Alpha", lifecycle: "active" }, notes: "n1" };
    const draft: NestedDraft = { basic: { name: "Alpha Renamed", lifecycle: "active" }, notes: "n1" };
    const nextServer: NestedDraft = { basic: { name: "Alpha", lifecycle: "completed" }, notes: "n1" };
    const out = reconcilePageDraftSync({
      draft,
      baseline,
      nextServer,
      entityChanged: false,
      mergeDraft: ({ draft: d, baseline: b, nextServer: s }) => ({
        draft: {
          basic: {
            name: d.basic.name !== b.basic.name ? d.basic.name : s.basic.name,
            lifecycle: d.basic.lifecycle !== b.basic.lifecycle ? d.basic.lifecycle : s.basic.lifecycle,
          },
          notes: d.notes !== b.notes ? d.notes : s.notes,
        },
        synced: true,
      }),
    });
    assert.equal(out.synced, true);
    assert.equal(out.dirty, true);
    assert.deepEqual(out.draft, { basic: { name: "Alpha Renamed", lifecycle: "completed" }, notes: "n1" });
    assert.deepEqual(out.baseline, nextServer);
  });
});
