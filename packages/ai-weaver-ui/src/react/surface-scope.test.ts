import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDialogStack } from "./dialog-stack.js";
import { SurfaceScopeProvider, useSurfacePortalContainer, useSurfaceScopeActive } from "./surface-scope.js";

function ScopeProbe() {
  const host = useSurfacePortalContainer() as { id?: string } | null;
  return createElement("span", { "data-active": String(useSurfaceScopeActive()), "data-host": host?.id ?? "" });
}

interface FakeEl {
  tagName: string;
  inert: boolean;
  tabIndex: number;
  isConnected: boolean;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeEl[];
  classList: { contains: () => boolean };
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

function fakeEl(tagName = "DIV", attrs: Record<string, string> = {}): FakeEl {
  const map = new Map<string, string>(Object.entries(attrs));
  const children: FakeEl[] = [];
  const el: FakeEl = {
    tagName,
    inert: false,
    tabIndex: tagName === "BUTTON" ? 0 : -1,
    isConnected: true,
    dataset: {},
    style: {},
    children,
    classList: { contains: () => false },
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
    querySelectorAll: () => children.filter((c) => c.tagName === "BUTTON"),
    focus: () => undefined,
  };
  return el;
}

function makeDoc() {
  const appRoot = fakeEl("DIV", { "data-dialog-inert-root": "" });
  const body = fakeEl("BODY");
  body.children.push(appRoot);
  const listeners: Array<(e: KeyboardEvent) => void> = [];
  const doc = {
    body,
    activeElement: body,
    querySelectorAll: (sel: string) => (sel === "[data-dialog-inert-root]" ? [appRoot] : []),
    addEventListener: (_t: string, fn: (e: KeyboardEvent) => void) => { listeners.push(fn); },
    removeEventListener: (_t: string, fn: (e: KeyboardEvent) => void) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as Document;
  const fireEsc = () => {
    const ev = {
      key: "Escape",
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      preventDefault: () => undefined,
      stopImmediatePropagation: () => undefined,
    } as unknown as KeyboardEvent;
    for (const fn of [...listeners]) fn(ev);
  };
  return { appRoot, doc, fireEsc };
}

describe("#3 SurfaceScopeProvider & scoped dialog stack", () => {
  it("defaults to active and combines nested scopes with logical AND", () => {
    assert.match(renderToStaticMarkup(createElement(ScopeProbe)), /data-active="true"/);
    assert.match(
      renderToStaticMarkup(
        createElement(SurfaceScopeProvider, {
          active: false,
          children: createElement(SurfaceScopeProvider, { active: true, children: createElement(ScopeProbe) }),
        }),
      ),
      /data-active="false"/,
    );
    const host = { id: "work-area" } as unknown as HTMLElement;
    assert.match(
      renderToStaticMarkup(
        createElement(SurfaceScopeProvider, {
          active: true,
          portalContainer: host,
          children: createElement(SurfaceScopeProvider, { active: true, children: createElement(ScopeProbe) }),
        }),
      ),
      /data-active="true" data-host="work-area"/,
    );
  });

  it("releases inert & Escape on tab hide and restores nested dialog order across 6 switches", () => {
    const { appRoot, doc, fireEsc } = makeDoc();
    const stack = createDialogStack(doc);
    const parentToken = {};
    const childToken = {};
    const parentLayer = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const childLayer = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const tabBLayer = fakeEl("DIV", { "data-dialog-stack-layer": "true" });
    const closed: string[] = [];

    const pushTabA = () => {
      // Simulate React bottom-up useLayoutEffect: nested child mounts before parent.
      const cid = stack.push({
        getLayerElement: () => childLayer as unknown as HTMLElement,
        getDialogElement: () => childLayer as unknown as HTMLElement,
        isBusy: () => false,
        onRequestClose: () => { closed.push("tabA-child"); },
        token: childToken,
        parentToken,
      });
      const pid = stack.push({
        getLayerElement: () => parentLayer as unknown as HTMLElement,
        getDialogElement: () => parentLayer as unknown as HTMLElement,
        isBusy: () => false,
        onRequestClose: () => { closed.push("tabA-parent"); },
        token: parentToken,
        parentToken: null,
      });
      return { pid, cid };
    };

    for (let i = 0; i < 6; i += 1) {
      const { pid, cid } = pushTabA();
      assert.equal(appRoot.inert, true);
      assert.equal(stack.isTop(cid), true);
      assert.equal(stack.isTop(pid), false);
      assert.equal(parentLayer.inert, true);
      assert.equal(childLayer.inert, false);

      // Hide Tab A -> stack empties and appRoot unlocks cleanly.
      stack.pop(cid);
      stack.pop(pid);
      assert.equal(stack.size(), 0);
      assert.equal(appRoot.inert, false);

      // Escape while on Tab B must NOT close Tab A's hidden dialogs.
      fireEsc();
      assert.equal(closed.length, 0);

      // Dialog in Tab B handles Escape exclusively without affecting Tab A.
      const bid = stack.push({
        getLayerElement: () => tabBLayer as unknown as HTMLElement,
        getDialogElement: () => tabBLayer as unknown as HTMLElement,
        isBusy: () => false,
        onRequestClose: () => { closed.push(`tabB-${i}`); },
      });
      fireEsc();
      assert.deepEqual(closed, [`tabB-${i}`]);
      stack.pop(bid);
      closed.length = 0;
      assert.equal(appRoot.inert, false);
    }

    stack.destroy();
  });
});
