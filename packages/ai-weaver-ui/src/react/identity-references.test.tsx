import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import {
  buildIdentityReferenceNavigatePayload,
  IdentityReferencesSection,
  type IdentityReferenceItem,
} from "./identity-workbench/IdentityReferencesSection.js";
import {
  classifyIdentityReferencesOutcome,
  resolveRemoveIdentityDeleteGate,
} from "./identity-workbench/IdentityWorkbenchDrawers.js";

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  listeners = new Map<string, Set<(event: unknown) => void>>();
  private _text = "";
  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null;
  }
  get nodeValue() { return this._text; }
  set nodeValue(val: string) { this._text = String(val ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(val ?? ""); return; }
    for (const c of this.childNodes) c.parentNode = null;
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
    const i = this.childNodes.indexOf(ref);
    if (i < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(i, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) { this.childNodes.splice(i, 1); child.parentNode = null; }
    return child;
  }
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
  }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(val: string) { this.attributes.set("class", val); }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  dispatchEvent(event: Record<string, unknown>) {
    const type = String(event.type ?? "");
    const ev = { target: this, currentTarget: this, bubbles: true, cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...event };
    let cur: FakeNode | null = this;
    while (cur) {
      const set = cur.listeners.get(type);
      if (set) for (const fn of [...set]) fn(ev);
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
  findAll(pred: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    for (const c of this.childNodes) {
      if (c instanceof FakeElement) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
    }
    return out;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  defaultView: Record<string, unknown> | null = null;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, this); }
  createTextNode(text: string) { return new FakeNode(3, "#text", this, text); }
  createComment(text: string) { return new FakeNode(8, "#comment", this, text); }
}

class FakeIFrameElement extends FakeElement {}

async function withFakeDom(run: (ctx: { container: FakeElement }) => Promise<void>) {
  const prev = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    Element: (globalThis as Record<string, unknown>).Element,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    Node: (globalThis as Record<string, unknown>).Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument();
  const win = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  doc.defaultView = win;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  Object.assign(globalThis, {
    window: win,
    document: doc,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  try {
    await run({ container });
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = v;
    }
  }
}

function makeBridge(handler: (method: string, params?: Record<string, unknown>) => Promise<unknown>): UiBridge {
  const prefs: UiPreferences = {
    locale: "zh-CN",
    theme: "day",
    density: "compact",
    motion: "system",
  };
  return {
    invoke: <T = unknown>(method: string, params?: Record<string, unknown>) => handler(method, params) as Promise<T>,
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

describe("IdentityReferencesSection", () => {
  it("builds shell.navigate payloads with returnPageId for template, secretary, and group targets", () => {
    assert.deepEqual(
      buildIdentityReferenceNavigatePayload({ kind: "template", targetId: "tpl-flagship", name: "旗舰组", match: "primary" }),
      { pageId: "written-templates", section: "templates", tab: "mine", itemId: "tpl-flagship", returnPageId: "plugin-hikoo-path-of-ai" },
    );
    assert.deepEqual(
      buildIdentityReferenceNavigatePayload({ kind: "secretary", targetId: "sec-neko", name: "实习秘书猫猫", match: "primary" }),
      { pageId: "written-secretary", section: "secretary", tab: "mine", secretaryId: "sec-neko", returnPageId: "plugin-hikoo-path-of-ai" },
    );
    assert.deepEqual(
      buildIdentityReferenceNavigatePayload({ kind: "group", targetId: "ws-todo-o", name: "书签重排组", match: "fallback" }),
      { pageId: "written-groups", section: "groups", workspaceId: "ws-todo-o", returnPageId: "plugin-hikoo-path-of-ai" },
    );
  });

  it("stays silent when standalone host rejects and never flashes empty state while loading or at 0 references", async () => {
    await withFakeDom(async ({ container }) => {
      const calls: string[] = [];
      let rejectStandalone = true;
      let resolveRefs: ((value: unknown) => void) | null = null;
      const bridge = makeBridge((method) => {
        calls.push(method);
        if (method === "shell.identityReferences") {
          if (rejectStandalone) return Promise.reject(new Error("NOT_SUPPORTED"));
          return new Promise((resolve) => { resolveRefs = resolve; });
        }
        return Promise.resolve(true);
      });
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityReferencesSection key="standalone" identityId="neko" surface="standalone" active />
            </UiBridgeProvider>,
          );
        });
        assert.deepEqual(calls, ["shell.identityReferences"]);
        assert.equal(container.textContent, "");

        calls.length = 0;
        rejectStandalone = false;
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityReferencesSection key="embedded" identityId="neko" surface="embedded" active />
            </UiBridgeProvider>,
          );
        });
        assert.deepEqual(calls, ["shell.identityReferences"]);
        // Loading must never flash an empty state.
        assert.equal(container.textContent, "");

        await act(async () => {
          resolveRefs?.({ available: true, items: [] });
          await Promise.resolve();
        });
        // 0 references stays quiet and takes 0 vertical clutter.
        assert.equal(container.textContent, "");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("renders readable reference pills without raw IDs and navigates on click", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const navCalls: Array<Record<string, unknown>> = [];
        const items: IdentityReferenceItem[] = [
          { kind: "template", targetId: "tpl-secret-raw-id", name: "旗舰研发模板", match: "primary" },
          { kind: "secretary", targetId: "sec-secret-raw-id", name: "实习秘书猫猫", match: "fallback" },
          { kind: "group", targetId: "ws-secret-raw-id", name: "书签与跳转专项组", match: "both" },
        ];
        const bridge = makeBridge(async (method, params) => {
          if (method === "shell.identityReferences") return { available: true, items };
          if (method === "shell.navigate") {
            navCalls.push(params ?? {});
            return true;
          }
          return null;
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <IdentityReferencesSection identityId="neko" surface="embedded" active />
              </UiBridgeProvider>,
            );
            await Promise.resolve();
          });
          const text = container.textContent;
          assert.ok(text.includes("关联使用"));
          assert.ok(text.includes("旗舰研发模板"));
          assert.ok(text.includes("实习秘书猫猫"));
          assert.ok(text.includes("替补"));
          assert.ok(text.includes("书签与跳转专项组"));
          assert.ok(text.includes("主/替补"));
          assert.equal(text.includes("tpl-secret-raw-id"), false);
          assert.equal(text.includes("sec-secret-raw-id"), false);
          assert.equal(text.includes("ws-secret-raw-id"), false);

          const buttons = container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-ref-target") !== null);
          assert.equal(buttons.length, 3);
          for (const btn of buttons) {
            const propsKey = Object.keys(btn).find((k) => k.startsWith("__reactProps$"));
            const onClick = propsKey
              ? ((btn as unknown as Record<string, Record<string, unknown>>)[propsKey]?.onClick as
                  | ((event: { preventDefault: () => void; stopPropagation: () => void }) => void)
                  | undefined)
              : undefined;
            assert.ok(onClick, "expected React onClick handler on reference button");
            await act(async () => {
              onClick({ preventDefault: () => {}, stopPropagation: () => {} });
              await Promise.resolve();
            });
          }
          assert.deepEqual(navCalls, [
            { pageId: "written-templates", section: "templates", tab: "mine", itemId: "tpl-secret-raw-id", returnPageId: "plugin-hikoo-path-of-ai" },
            { pageId: "written-secretary", section: "secretary", tab: "mine", secretaryId: "sec-secret-raw-id", returnPageId: "plugin-hikoo-path-of-ai" },
            { pageId: "written-groups", section: "groups", workspaceId: "ws-secret-raw-id", returnPageId: "plugin-hikoo-path-of-ai" },
          ]);

          // Standalone surface renders read-only spans without navigation buttons or jump arrows (P1-4).
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <IdentityReferencesSection identityId="neko" surface="standalone" active />
              </UiBridgeProvider>,
            );
            await Promise.resolve();
          });
          assert.equal(container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-ref-target") !== null).length, 0);
          assert.equal(container.findAll((el) => el.tagName === "SPAN" && el.getAttribute("data-ref-target") !== null).length, 3);
          assert.equal(container.textContent.includes("↗"), false);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("governs standalone informed delete unlock while preserving embedded & real-error blocks", () => {
    assert.deepEqual(classifyIdentityReferencesOutcome({ available: true, items: [] }), { status: "ok", items: [] });
    assert.deepEqual(classifyIdentityReferencesOutcome({ available: false, items: [] }), { status: "unavailable" });
    assert.deepEqual(classifyIdentityReferencesOutcome(undefined), { status: "failed" });

    // Standalone + missing provider: blocked until user explicitly acknowledges, then unlocked.
    assert.deepEqual(
      resolveRemoveIdentityDeleteGate({
        hasIdentityId: true,
        surface: "standalone",
        refsStatus: "unavailable",
        refsMatched: true,
        acknowledgedUnavailable: false,
      }),
      { blocked: true, canAcknowledgeUnavailable: true },
    );
    assert.deepEqual(
      resolveRemoveIdentityDeleteGate({
        hasIdentityId: true,
        surface: "standalone",
        refsStatus: "unavailable",
        refsMatched: true,
        acknowledgedUnavailable: true,
      }),
      { blocked: false, canAcknowledgeUnavailable: true },
    );

    // Embedded + missing provider: keeps existing main-app protection (no bypass).
    assert.deepEqual(
      resolveRemoveIdentityDeleteGate({
        hasIdentityId: true,
        surface: "embedded",
        refsStatus: "unavailable",
        refsMatched: true,
        acknowledgedUnavailable: true,
      }),
      { blocked: true, canAcknowledgeUnavailable: false },
    );

    // Real lookup error stays blocked in both standalone and embedded surfaces.
    for (const surface of ["standalone", "embedded"] as const) {
      assert.deepEqual(
        resolveRemoveIdentityDeleteGate({
          hasIdentityId: true,
          surface,
          refsStatus: "failed",
          refsMatched: true,
          acknowledgedUnavailable: true,
        }),
        { blocked: true, canAcknowledgeUnavailable: false },
      );
    }

    const prevLocale = i18n.get();
    try {
      i18n.set("en");
      assert.equal(tr("shared.identity.refs.labelSep", "："), ": ");
      assert.equal(
        tr("shared.identity.removeActiveRefsTitle", "", { count: 1 }),
        "Referenced by 1 active item — deleting will immediately break this binding",
      );
      assert.equal(
        tr("shared.identity.removeActiveRefsTitle", "", { count: 2 }),
        "Referenced by 2 active items — deleting will immediately break these bindings",
      );
    } finally {
      i18n.set(prevLocale);
    }
  });
});
