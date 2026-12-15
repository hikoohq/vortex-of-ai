import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deepEqualSlice,
  mergeCardPatch,
  reconcileSectionCardCommit,
  reconcileSectionCardSync,
  stepTwoClickConfirm,
} from "./card-save-bar.js";
import { resolveVisibleSubTabValue } from "./config-card.js";
import {
  createDialogStack,
  DIALOG_Z_BASE,
  DIALOG_Z_STEP,
  ESCAPE_PRIORITY_POPOVER,
  ESCAPE_PRIORITY_SAVE_BAR,
} from "./dialog-stack.js";

interface FakeEl {
  tagName: string;
  inert: boolean;
  tabIndex: number;
  isConnected: boolean;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeEl[];
  classList: { contains: (c: string) => boolean; add: (c: string) => void };
  hasAttribute: (k: string) => boolean;
  getAttribute: (k: string) => string | null;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  closest: (sel: string) => FakeEl | null;
  contains: (node: unknown) => boolean;
  querySelector: () => null;
  querySelectorAll: () => FakeEl[];
  focus: () => void;
}

let activeSetter: ((el: unknown) => void) | null = null;

function fakeEl(tagName = "DIV", attrs: Record<string, string> = {}): FakeEl {
  const map = new Map<string, string>(Object.entries(attrs));
  const classes = new Set<string>();
  const children: FakeEl[] = [];
  const el: FakeEl = {
    tagName,
    inert: false,
    tabIndex: tagName === "BUTTON" || tagName === "INPUT" ? 0 : -1,
    isConnected: true,
    dataset: {},
    style: {},
    children,
    classList: { contains: (c) => classes.has(c), add: (c) => { classes.add(c); } },
    hasAttribute: (k) => (k === "inert" ? el.inert : map.has(k)),
    getAttribute: (k) => map.get(k) ?? null,
    setAttribute: (k, v) => { map.set(k, v); },
    removeAttribute: (k) => { map.delete(k); },
    closest: (sel) => {
      if (sel.includes("inert") && el.inert) return el;
      if (sel.includes("hidden") && map.has("hidden")) return el;
      return null;
    },
    contains: (node) => node === el || children.some((c) => c.contains(node)),
    querySelector: () => null,
    querySelectorAll: () => children.filter((c) => c.tagName === "BUTTON" || c.tagName === "INPUT"),
    focus: () => { if (activeSetter) activeSetter(el); },
  };
  return el;
}

function makeTestDoc() {
  const appRoot = fakeEl("DIV", { "data-dialog-inert-root": "" });
  const triggerBtn = fakeEl("BUTTON");
  appRoot.children.push(triggerBtn);
  const body = fakeEl("BODY");
  const scrollbar = fakeEl("DIV"); scrollbar.classList.add("sp-scrollbar");
  body.children.push(appRoot, scrollbar);
  const listeners: Array<(e: KeyboardEvent) => void> = [];
  let activeEl: unknown = triggerBtn;
  activeSetter = (el) => { activeEl = el; };
  const doc = {
    body,
    get activeElement() { return activeEl; },
    querySelectorAll: (sel: string) => (sel === "[data-dialog-inert-root]" ? [appRoot, scrollbar] : []),
    addEventListener: (_t: string, fn: (e: KeyboardEvent) => void) => { listeners.push(fn); },
    removeEventListener: (_t: string, fn: (e: KeyboardEvent) => void) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as Document;
  const fireKey = (key: string, shiftKey = false) => {
    let prevented = false;
    let stopped = false;
    const ev = {
      key, shiftKey, isComposing: false, keyCode: 0,
      preventDefault: () => { prevented = true; },
      stopImmediatePropagation: () => { stopped = true; },
    } as unknown as KeyboardEvent;
    for (const fn of [...listeners]) fn(ev);
    return { prevented, stopped };
  };
  return {
    appRoot, scrollbar,
    triggerBtn,
    doc,
    listeners,
    fireKey,
    getActive: () => activeEl,
    setActive: (el: unknown) => { activeEl = el; },
  };
}

describe("#26 Stage A foundation primitives", () => {
  it("enforces two-click confirmation arming, mutual exclusion, and single-click bypass", () => {
    assert.deepEqual(stepTwoClickConfirm(null, "save", true), { nextArmed: "save", execute: null });
    assert.deepEqual(stepTwoClickConfirm("save", "save", true), { nextArmed: null, execute: "save" });
    assert.deepEqual(stepTwoClickConfirm("save", "reset", true), { nextArmed: "reset", execute: null });
    assert.deepEqual(stepTwoClickConfirm("reset", "save", true), { nextArmed: "save", execute: null });
    assert.deepEqual(stepTwoClickConfirm("reset", "reset", true), { nextArmed: null, execute: "reset" });
    assert.deepEqual(stepTwoClickConfirm(null, "save", false), { nextArmed: null, execute: "save" });
    assert.deepEqual(stepTwoClickConfirm(null, "reset", false), { nextArmed: null, execute: "reset" });
  });

  it("reconciles per-card drafts cleanly without clobbering dirty siblings and merges partial patches", () => {
    const cleanSync = reconcileSectionCardSync({
      draft: { name: "A", tags: ["x"] },
      baseline: { name: "A", tags: ["x"] },
      nextServer: { name: "A2", tags: ["x"] },
      entityChanged: false,
    });
    assert.deepEqual(cleanSync, { draft: { name: "A2", tags: ["x"] }, baseline: { name: "A2", tags: ["x"] }, dirty: false, synced: true });

    const dirtyPreserved = reconcileSectionCardSync({
      draft: { name: "Local" },
      baseline: { name: "A" },
      nextServer: { name: "Remote" },
      entityChanged: false,
    });
    assert.equal(dirtyPreserved.draft.name, "Local");
    assert.equal(dirtyPreserved.baseline.name, "Remote");
    assert.equal(dirtyPreserved.dirty, true);

    const entitySwitch = reconcileSectionCardSync({
      draft: { name: "Local" },
      baseline: { name: "A" },
      nextServer: { name: "EntityB" },
      entityChanged: true,
    });
    assert.deepEqual(entitySwitch, { draft: { name: "EntityB" }, baseline: { name: "EntityB" }, dirty: false, synced: true });
    assert.deepEqual(mergeCardPatch({ id: "g1", name: "Old", rules: "R1" }, { rules: "R2" }), { id: "g1", name: "Old", rules: "R2" });
  });

  it("commits only submitted snapshots for the active entity while preserving post-submit edits", () => {
    const edited = { draft: { name: "a2" }, baseline: { name: "a0" }, entityKey: "A", changeToken: 2 };
    const afterCommit = reconcileSectionCardCommit(edited, { name: "a1" }, "A");
    assert.deepEqual(afterCommit.draft, { name: "a2" });
    assert.deepEqual(afterCommit.baseline, { name: "a1" });
    assert.equal(deepEqualSlice(afterCommit.draft, afterCommit.baseline), false);

    assert.equal(reconcileSectionCardCommit(edited, undefined as never, "A"), edited);
    const entityB = { draft: { name: "b1" }, baseline: { name: "b0" }, entityKey: "B", changeToken: 4 };
    assert.equal(reconcileSectionCardCommit(entityB, { name: "a1" }, "A"), entityB);

    const cleanAck = reconcileSectionCardCommit(
      { draft: { name: "a1" }, baseline: { name: "a0" }, entityKey: "A", changeToken: 1 },
      { name: "a1" },
      "A",
    );
    assert.equal(deepEqualSlice(cleanAck.draft, cleanAck.baseline), true);
  });

  it("falls back to first visible enabled sub-tab when the active tab becomes hidden", () => {
    const tabs = [
      { id: "basic" as const },
      { id: "members" as const, disabled: true },
      { id: "diag" as const, hidden: true },
    ];
    assert.equal(resolveVisibleSubTabValue(tabs, "diag"), "basic");
    assert.equal(resolveVisibleSubTabValue(tabs, "basic"), "basic");
    assert.equal(resolveVisibleSubTabValue([{ id: "a", hidden: true }], "a"), undefined);
  });

  it("orders ancestors below descendants on child-first mount, enforces Esc priority, and skips hidden interceptors", () => {
    const { triggerBtn, doc, fireKey, getActive } = makeTestDoc();
    const stack = createDialogStack(doc);
    const parentToken = {};
    const childToken = {};
    const parentLayer = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const parentBtn = fakeEl("BUTTON");
    parentLayer.children.push(parentBtn);
    const childLayer = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const childBtn = fakeEl("BUTTON");
    const menuAnchor = fakeEl("BUTTON");
    const saveBarEl = fakeEl("DIV");
    const hiddenBarEl = fakeEl("DIV", { hidden: "" });
    childLayer.children.push(childBtn, menuAnchor, saveBarEl, hiddenBarEl);

    const events: string[] = [];
    const childId = stack.push({
      token: childToken, parentToken,
      getLayerElement: () => childLayer as never, getDialogElement: () => childLayer as never,
      isBusy: () => false, onRequestClose: () => events.push("close-child"),
    });
    const parentId = stack.push({
      token: parentToken, parentToken: null,
      getLayerElement: () => parentLayer as never, getDialogElement: () => parentLayer as never,
      isBusy: () => false, onRequestClose: () => events.push("close-parent"),
    });

    assert.equal(stack.depthOf(parentId), 0);
    assert.equal(stack.depthOf(childId), 1);
    assert.equal(stack.isTop(childId), true);
    assert.equal(stack.topLayer(), childLayer as never);
    assert.equal(parentLayer.inert, true);
    assert.equal(childLayer.inert, false);
    assert.equal(getActive(), childBtn);

    const unMenu = stack.registerEscapeInterceptor(() => menuAnchor as never, () => { events.push("menu"); unMenu(); return true; }, ESCAPE_PRIORITY_POPOVER);
    const unBar = stack.registerEscapeInterceptor(() => saveBarEl as never, () => { events.push("bar"); unBar(); return true; }, ESCAPE_PRIORITY_SAVE_BAR);
    const unHidden = stack.registerEscapeInterceptor(() => hiddenBarEl as never, () => { events.push("hidden"); return true; }, ESCAPE_PRIORITY_POPOVER);

    fireKey("Escape");
    fireKey("Escape");
    fireKey("Escape");
    assert.deepEqual(events, ["menu", "bar", "close-child"]);
    unHidden();

    stack.pop(childId);
    assert.equal(getActive(), parentBtn);
    stack.pop(parentId);
    assert.equal(getActive(), triggerBtn);
    stack.destroy();
    activeSetter = null;
  });

  it("manages 3-layer nested DialogStack z-index, layer-by-layer inert, busy block, Tab trap, and focus return", () => {
    const { appRoot, scrollbar, triggerBtn, doc, listeners, fireKey, getActive, setActive } = makeTestDoc();
    const stack = createDialogStack(doc);
    const closed: string[] = [];
    const l0 = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const l0BtnA = fakeEl("BUTTON");
    const l0BtnB = fakeEl("BUTTON");
    l0.children.push(l0BtnA, l0BtnB);
    const id0 = stack.push({ getLayerElement: () => l0 as never, getDialogElement: () => l0 as never, isBusy: () => false, onRequestClose: () => closed.push("d0") });
    assert.deepEqual([appRoot.inert, scrollbar.inert], [true, false]);
    assert.equal(l0.style.zIndex, String(DIALOG_Z_BASE));
    assert.equal(getActive(), l0BtnA);

    setActive(l0BtnB);
    assert.equal(fireKey("Tab").prevented, true);
    assert.equal(getActive(), l0BtnA);
    assert.equal(fireKey("Tab", true).prevented, true);
    assert.equal(getActive(), l0BtnB);

    const l1 = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const l1Btn = fakeEl("BUTTON");
    l1.children.push(l1Btn);
    const id1 = stack.push({ getLayerElement: () => l1 as never, getDialogElement: () => l1 as never, isBusy: () => false, onRequestClose: () => closed.push("d1") });
    assert.equal(l0.inert, true);
    assert.equal(l1.inert, false);
    assert.equal(l1.style.zIndex, String(DIALOG_Z_BASE + DIALOG_Z_STEP));
    assert.equal(getActive(), l1Btn);

    let busy2 = true;
    const l2 = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const l2Btn = fakeEl("BUTTON");
    const saveBarEl = fakeEl("DIV");
    l2.children.push(l2Btn, saveBarEl);
    const id2 = stack.push({ getLayerElement: () => l2 as never, getDialogElement: () => l2 as never, isBusy: () => busy2, onRequestClose: () => closed.push("d2") });
    assert.equal(l1.inert, true);
    assert.equal(l2.style.zIndex, String(DIALOG_Z_BASE + 2 * DIALOG_Z_STEP));

    let disarmed = false;
    const unreg = stack.registerEscapeInterceptor(() => saveBarEl as never, () => { disarmed = true; return true; }, ESCAPE_PRIORITY_SAVE_BAR);
    fireKey("Escape");
    assert.equal(disarmed, true);
    assert.deepEqual(closed, []);
    unreg();

    fireKey("Escape");
    assert.deepEqual(closed, []);
    busy2 = false;
    fireKey("Escape");
    assert.deepEqual(closed, ["d2"]);

    stack.pop(id2);
    assert.equal(l1.inert, false);
    assert.equal(l0.inert, true);
    assert.equal(getActive(), l1Btn);

    stack.pop(id1);
    assert.equal(l0.inert, false);
    assert.equal(getActive(), l0BtnB);

    stack.pop(id0);
    assert.equal(appRoot.inert, false);
    assert.equal(getActive(), triggerBtn);
    assert.equal(listeners.length, 0);
    stack.destroy();
    activeSetter = null;
  });
});
