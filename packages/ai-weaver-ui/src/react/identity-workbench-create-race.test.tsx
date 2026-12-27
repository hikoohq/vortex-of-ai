import * as assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_UI_PREFERENCES, type CoreIdentityItem, type UiBridge } from "@hikoo-core/ai-law-contracts";
import { UiBridgeProvider } from "./bridge.js";
import { PaperToastProvider } from "./paper-toast.js";
import { useIdentityWorkbenchController } from "./identity-workbench/use-identity-workbench.js";
import type { IdentityDraft } from "./identity-workbench/model.js";

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  _text: string;
  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] ?? null : null;
  }
  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur === this.ownerDocument || cur === this.ownerDocument?.documentElement;
  }
  get nodeValue() { return this._text; }
  set nodeValue(v: string) { this._text = String(v ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3) this._text = String(v ?? "");
    else {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
    }
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  append(...nodes: Array<FakeNode | string>) {
    for (const n of nodes) {
      if (typeof n === "string") this.appendChild(new FakeNode(3, "#text", this.ownerDocument, n));
      else if (n) this.appendChild(n);
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(other: FakeNode | null) {
    let cur = other;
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
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style = { setProperty() {}, removeProperty() {} };
  disabled = false;
  value = "";
  checked = false;
  inert = false;
  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
  }
  get id() { return this.attrs.get("id") ?? ""; }
  set id(v: string) { this.attrs.set("id", String(v)); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", String(v)); }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  blur() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 32, width: 200, height: 32 }; }
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

class FakeDocument extends FakeNode {
  activeElement: FakeElement | null = null;
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: any = null;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, this); }
  createTextNode(text: string) { return new FakeNode(3, "#text", this, text); }
  createDocumentFragment() { return new FakeNode(11, "#document-fragment", this); }
  addEventListener() {}
  removeEventListener() {}
}

async function withFakeDom<T>(fn: (ctx: { container: FakeElement }) => Promise<T>): Promise<T> {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0);
  const cancelRaf = (id: any) => clearTimeout(id);
  class FakeIFrame extends FakeElement {}
  const win = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    SVGElement: FakeElement,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  doc.defaultView = win;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "SVGElement",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, any>();
  for (const k of keys) if (k in globalThis) saved.set(k, (globalThis as any)[k]);
  Object.assign(globalThis, {
    window: win,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    SVGElement: FakeElement,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  try {
    return await fn({ container });
  } finally {
    for (const k of keys) {
      if (saved.has(k)) (globalThis as any)[k] = saved.get(k);
      else delete (globalThis as any)[k];
    }
  }
}

const flush = async (ms = 20) => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, ms));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDerivedIdentity(id: string, name: string, extraDoc: Record<string, unknown> = {}): CoreIdentityItem {
  return {
    id,
    ref: { identity: id },
    default: false,
    name,
    harnessId: "codex-main",
    targetId: "codex-cli",
    fromMarket: false,
    marketCategories: [],
    issues: [],
    document: {
      specVersion: "1",
      harness: "codex-main",
      name,
      ...extraDoc,
    },
    userTags: [],
  };
}

test("W7-20: creating derived identity carries edits typed during catalog refresh into edit mode without duplicate create", async () => {
  const existing = makeDerivedIdentity("existing-id", "Existing");
  const createdServer = makeDerivedIdentity("arch-1", "Arch v1");
  let catalogCalls = 0;
  const postCreateCatalog = deferred<any>();
  const saveCalls: Array<{ id: string; create: boolean; name?: string }> = [];

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params?: any) => {
      if (method === "core.identities.catalog") {
        catalogCalls += 1;
        if (catalogCalls === 1) {
          return {
            identities: [existing],
            harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli" }],
            issues: [],
            tools: [],
            gateways: [],
          } as T;
        }
        return (await postCreateCatalog.promise) as T;
      }
      if (method === "harnesses.list") {
        return {
          harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli", entryPath: "/bin/codex", resolvedEntry: "/bin/codex", available: true, granted: true, usedBy: [] }],
          adapters: [],
          issues: [],
        } as T;
      }
      if (method === "harnessAccounts.list") return { accounts: [] } as T;
      if (method === "quota.list") return { items: [] } as T;
      if (method === "core.identities.save") {
        saveCalls.push({ id: params.id, create: Boolean(params.create), name: params.document?.name });
        if (params.create) return createdServer as T;
        return makeDerivedIdentity(params.id, params.document?.name ?? "Updated", {
          ...(params.document?.systemPrompt ? { systemPrompt: params.document.systemPrompt } : {}),
        }) as T;
      }
      return {} as T;
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  let wb: ReturnType<typeof useIdentityWorkbenchController> | null = null;
  function Harness() {
    wb = useIdentityWorkbenchController({ active: true });
    return null;
  }

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            children: createElement(PaperToastProvider, {
              children: createElement(Harness),
            }),
          }),
        );
        await flush();
      });

      await act(async () => {
        wb!.startCreateDerived("codex-main");
        await flush();
      });
      await act(async () => {
        wb!.updateDraft((prev: IdentityDraft) => ({ ...prev, id: "arch-1", name: "Arch v1" }));
        await flush();
      });

      let createPromise!: Promise<void>;
      await act(async () => {
        createPromise = wb!.createDerivedIdentity();
        await flush();
      });

      // Catalog refresh is still pending; user keeps editing name & systemPrompt
      await act(async () => {
        wb!.updateDraft((prev: IdentityDraft) => ({ ...prev, name: "Arch v2", systemPrompt: "follow-up rules" }));
        await flush();
      });

      await act(async () => {
        postCreateCatalog.resolve({
          identities: [existing, createdServer],
          harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli" }],
          issues: [],
          tools: [],
          gateways: [],
        });
        await createPromise;
        await flush();
      });

      assert.deepEqual(wb!.selection, { kind: "derived", identityId: "arch-1" });
      assert.equal(wb!.draft.name, "Arch v2", "post-create name edit must carry into derived edit mode");
      assert.equal(wb!.draft.systemPrompt, "follow-up rules", "post-create prompt edit must carry into derived edit mode");
      assert.equal(wb!.anyDirty, true, "carried-over edits must remain dirty");

      // Subsequent save must update existing identity (create: false), never duplicate create
      await act(async () => {
        await wb!.saveDerivedIdentity();
        await flush();
      });
      assert.equal(saveCalls.length, 2);
      assert.equal(saveCalls[0]?.create, true);
      assert.equal(saveCalls[1]?.create, false);
      assert.equal(saveCalls[1]?.name, "Arch v2");
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

test("W7-20: switching selection or starting a new create during catalog refresh prevents stale create from hijacking selection", async () => {
  const existing = makeDerivedIdentity("existing-id", "Existing");
  const createdServer = makeDerivedIdentity("arch-1", "Arch v1");
  let catalogCalls = 0;
  const postCreateCatalog = deferred<any>();

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params?: any) => {
      if (method === "core.identities.catalog") {
        catalogCalls += 1;
        if (catalogCalls === 1) {
          return {
            identities: [existing],
            harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli" }],
            issues: [],
            tools: [],
            gateways: [],
          } as T;
        }
        return (await postCreateCatalog.promise) as T;
      }
      if (method === "harnesses.list") {
        return {
          harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli", entryPath: "/bin/codex", resolvedEntry: "/bin/codex", available: true, granted: true, usedBy: [] }],
          adapters: [],
          issues: [],
        } as T;
      }
      if (method === "harnessAccounts.list") return { accounts: [] } as T;
      if (method === "quota.list") return { items: [] } as T;
      if (method === "core.identities.save") return createdServer as T;
      return {} as T;
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  let wb: ReturnType<typeof useIdentityWorkbenchController> | null = null;
  function Harness() {
    wb = useIdentityWorkbenchController({ active: true });
    return null;
  }

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            children: createElement(PaperToastProvider, {
              children: createElement(Harness),
            }),
          }),
        );
        await flush();
      });

      await act(async () => {
        wb!.startCreateDerived("codex-main");
        await flush();
      });
      await act(async () => {
        wb!.updateDraft((prev: IdentityDraft) => ({ ...prev, id: "arch-1", name: "Arch v1" }));
        await flush();
      });

      let createPromise!: Promise<void>;
      await act(async () => {
        createPromise = wb!.createDerivedIdentity();
        await flush();
      });

      // While post-create catalog refresh is still pending, user switches to an existing identity
      await act(async () => {
        wb!.selectDerived("existing-id");
        await flush();
      });
      if (wb!.pendingNav) {
        await act(async () => {
          wb!.confirmPendingNav();
          await flush();
        });
      }
      assert.deepEqual(wb!.selection, { kind: "derived", identityId: "existing-id" });

      // Stale create finishes loadAll() -> MUST NOT hijack selection back to arch-1!
      await act(async () => {
        postCreateCatalog.resolve({
          identities: [existing, createdServer],
          harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli" }],
          issues: [],
          tools: [],
          gateways: [],
        });
        await createPromise;
        await flush();
      });

      assert.deepEqual(
        wb!.selection,
        { kind: "derived", identityId: "existing-id" },
        "stale create completion must NOT switch user away from the currently selected identity",
      );
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

test("W7-20: starting a second create while the first create's catalog refresh is in flight preserves the new draft", async () => {
  const existing = makeDerivedIdentity("existing-id", "Existing");
  const createdServer = makeDerivedIdentity("arch-1", "Arch v1");
  let catalogCalls = 0;
  const postCreateCatalog = deferred<any>();

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string) => {
      if (method === "core.identities.catalog") {
        catalogCalls += 1;
        if (catalogCalls === 1) {
          return {
            identities: [existing],
            harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli" }],
            issues: [],
            tools: [],
            gateways: [],
          } as T;
        }
        return (await postCreateCatalog.promise) as T;
      }
      if (method === "harnesses.list") {
        return {
          harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli", entryPath: "/bin/codex", resolvedEntry: "/bin/codex", available: true, granted: true, usedBy: [] }],
          adapters: [],
          issues: [],
        } as T;
      }
      if (method === "harnessAccounts.list") return { accounts: [] } as T;
      if (method === "quota.list") return { items: [] } as T;
      if (method === "core.identities.save") return createdServer as T;
      return {} as T;
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  let wb: ReturnType<typeof useIdentityWorkbenchController> | null = null;
  function Harness() {
    wb = useIdentityWorkbenchController({ active: true });
    return null;
  }

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            children: createElement(PaperToastProvider, {
              children: createElement(Harness),
            }),
          }),
        );
        await flush();
      });

      await act(async () => {
        wb!.startCreateDerived("codex-main");
        await flush();
      });
      await act(async () => {
        wb!.updateDraft((prev: IdentityDraft) => ({ ...prev, id: "arch-1", name: "Arch v1" }));
        await flush();
      });

      let createPromise!: Promise<void>;
      await act(async () => {
        createPromise = wb!.createDerivedIdentity();
        await flush();
      });

      // Start a brand-new create session while the first create's catalog load is still pending
      await act(async () => {
        wb!.startCreateDerived("codex-main");
        await flush();
      });
      await act(async () => {
        wb!.updateDraft((prev: IdentityDraft) => ({ ...prev, id: "arch-2", name: "Second Draft" }));
        await flush();
      });

      await act(async () => {
        postCreateCatalog.resolve({
          identities: [existing, createdServer],
          harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli" }],
          issues: [],
          tools: [],
          gateways: [],
        });
        await createPromise;
        await flush();
      });

      assert.equal(wb!.selection?.kind, "create-derived", "stale create must not hijack a newly started create flow");
      assert.equal(wb!.draft.id, "arch-2");
      assert.equal(wb!.draft.name, "Second Draft");
      assert.equal(wb!.anyDirty, true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
