import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AdapterCapabilitySummary, HarnessesListModelsResult, UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import { UiBridgeProvider } from "./bridge.js";
import {
  ContextWindowOverrideField,
  ModelOverrideField,
  useModelAndEffortData,
  type ModelDiscoveryInvoker,
} from "./model-effort-fields.js";
import type { ModelCandidateItem, ModelSupplyMode } from "./model-effort-model.js";
import { PaperCombobox } from "./paper-combobox.js";
import { PaperToastProvider } from "./paper-toast.js";
import {
  QuickDeriveIdentityDialog,
  resolveQuickDerivePreviewModel,
  type DeriveCatalogResponse,
} from "./quick-derive-identity-dialog.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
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
  style: Record<string, unknown> & {
    setProperty: (prop: string, val: string) => void;
    removeProperty: (prop: string) => void;
    getPropertyValue: (prop: string) => string;
  };
  dataset: Record<string, string> = {};
  value = "";
  disabled = false;
  readOnly = false;
  tabIndex = 0;
  inert = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
    const styleProps = new Map<string, string>();
    this.style = {
      setProperty: (prop: string, val: string) => {
        styleProps.set(prop, val);
      },
      removeProperty: (prop: string) => {
        styleProps.delete(prop);
      },
      getPropertyValue: (prop: string) => styleProps.get(prop) ?? "",
    };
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
      toggle: (name: string, force?: boolean) => {
        const set = read();
        const next = force ?? !set.has(name);
        if (next) set.add(name);
        else set.delete(name);
        write(set);
        return next;
      },
    };
  }

  matches(_selector: string): boolean {
    return false;
  }

  closest(selector: string): FakeElement | null {
    const attrMatch = /^\[([^=\]]+)=['"]([^'"]+)['"]\]$/.exec(selector.trim());
    if (!attrMatch) return null;
    const [, attr, val] = attrMatch;
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.getAttribute(attr) === val) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(val: string) {
    this.attributes.set("class", val);
  }

  get name(): string {
    return this.attributes.get("name") ?? "";
  }

  set name(val: string) {
    this.attributes.set("name", String(val ?? ""));
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  set id(val: string) {
    this.attributes.set("id", val);
  }

  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === "disabled") this.disabled = true;
    if (name === "readonly") this.readOnly = true;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "readonly") this.readOnly = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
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

  dispatchEvent(event: { type: string }): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 200, bottom: 32, width: 200, height: 32, x: 0, y: 0, toJSON: () => ({}) };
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

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector.includes("data-drawer-autofocus")) {
      return this.findAll((el) => el.hasAttribute("data-drawer-autofocus") && !el.disabled);
    }
    return this.findAll((el) => el.tagName === selector.toUpperCase());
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

  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

async function withFakeDom<T>(fn: (env: { document: FakeDocument; container: FakeElement }) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "SVGElement",
    "IS_REACT_ACT_ENVIRONMENT",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) {
    if (key in g) saved.set(key, g[key]);
  }

  class FakeIFrameElement extends FakeElement {}
  const document = new FakeDocument();
  const winListeners = new Map<string, Set<(event: unknown) => void>>();
  const fakeWindow: Record<string, unknown> = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      winListeners.get(type)?.delete(listener);
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (cb: () => void) => {
      const id = setTimeout(cb, 0);
      return id;
    },
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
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
  g.requestAnimationFrame = fakeWindow.requestAnimationFrame;
  g.cancelAnimationFrame = fakeWindow.cancelAnimationFrame;

  const container = document.createElement("div");
  document.body.appendChild(container);
  try {
    return await fn({ document, container });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeCapability(overrides: AdapterCapabilitySummary): AdapterCapabilitySummary {
  return overrides;
}

function getReactProps(el: FakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? (el as unknown as Record<string, Record<string, unknown>>)[key] : undefined;
}

describe("QuickDeriveIdentityDialog & useModelAndEffortData React behavior", () => {
  it("does not probe when closed and probes exactly once for the same open selection", async () => {
    await withFakeDom(async ({ document, container }) => {
      const calls: Array<{ method: string; params: unknown }> = [];
      let renderCount = 0;

      const catalog: DeriveCatalogResponse = {
        harnesses: [{ id: "claude-native", name: "Claude Code", targetId: "claude-code-cli" }],
        gateways: [],
        accounts: [],
        sources: [],
        adapterProtocols: { "claude-code-cli": ["anthropic-messages"] },
        adapterCapabilities: {
          "claude-code-cli": makeCapability({
            identityLogin: true,
            openDesktop: false,
            supportedModelProtocols: ["anthropic-messages"],
            modelOverride: true,
            reasoningEfforts: ["low", "high"],
          }),
        },
      };

      const invoke: ModelDiscoveryInvoker = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        calls.push({ method, params });
        if (method === "core.identities.deriveCatalog") return catalog as T;
        if (method === "harnesses.listModels") {
          return {
            models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
            source: "cli",
          } as HarnessesListModelsResult as T;
        }
        throw new Error(`Unexpected RPC: ${method}`);
      };

      function Host({ open, tick }: { open: boolean; tick: number }) {
        renderCount++;
        return (
          <div data-tick={String(tick)}>
            <QuickDeriveIdentityDialog
              open={open}
              onClose={() => {}}
              onCreated={() => {}}
              invoke={invoke as QuickDeriveIdentityDialogPropsInvoke}
            />
          </div>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        // Permanently mounted in closed state (mirrors written App.tsx:1279)
        await act(async () => {
          root.render(<Host open={false} tick={0} />);
        });
        await act(async () => {
          root.render(<Host open={false} tick={1} />);
        });
        await act(async () => {
          root.render(<Host open={false} tick={2} />);
        });

        assert.equal(calls.length, 0, "closed dialog must never call deriveCatalog or harnesses.listModels");
        assert.equal(renderCount, 3, "closed dialog must not trigger self-perpetuating re-renders");

        // Open dialog -> deriveCatalog once, harnesses.listModels once
        await act(async () => {
          root.render(<Host open={true} tick={3} />);
          await flushMicrotasks();
        });

        // Re-render parent multiple times with the same open selection -> still only ONE probe
        await act(async () => {
          root.render(<Host open={true} tick={4} />);
          await flushMicrotasks();
        });
        await act(async () => {
          root.render(<Host open={true} tick={5} />);
          await flushMicrotasks();
        });

        const catalogCalls = calls.filter((c) => c.method === "core.identities.deriveCatalog");
        const modelCalls = calls.filter((c) => c.method === "harnesses.listModels");
        assert.equal(catalogCalls.length, 1);
        assert.equal(modelCalls.length, 1, "same open selection must probe harnesses.listModels exactly once");
        assert.deepEqual(modelCalls[0]?.params, { harnessId: "claude-native" });

        const modelInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.getAttribute("name") === "model");
        assert.ok(modelInput, "expected model override input when open");
        assert.equal(modelInput.disabled, false, "model override input stays editable when modelOverride=true");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("disables model input and skips probing when deriveCatalog.adapterCapabilities declares modelOverride=false", async () => {
    await withFakeDom(async ({ document, container }) => {
      const calls: Array<{ method: string; params: unknown }> = [];
      const catalog: DeriveCatalogResponse = {
        harnesses: [{ id: "wb-native", name: "WorkBuddy", targetId: "workbuddy-desktop" }],
        gateways: [],
        accounts: [],
        sources: [],
        adapterProtocols: { "workbuddy-desktop": [] },
        adapterCapabilities: {
          "workbuddy-desktop": makeCapability({
            identityLogin: false,
            openDesktop: true,
            supportedModelProtocols: [],
            modelOverride: false,
            dispatchOnly: true,
            reasoningEfforts: [],
          }),
        },
      };

      const invoke: ModelDiscoveryInvoker = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        calls.push({ method, params });
        if (method === "core.identities.deriveCatalog") return catalog as T;
        throw new Error(`Unexpected RPC: ${method}`);
      };

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <PaperToastProvider>
              <QuickDeriveIdentityDialog
                open={true}
                onClose={() => {}}
                onCreated={() => {}}
                invoke={invoke as QuickDeriveIdentityDialogPropsInvoke}
              />
            </PaperToastProvider>,
          );
          await flushMicrotasks();
        });

        const modelCalls = calls.filter((c) => c.method === "harnesses.listModels");
        assert.equal(modelCalls.length, 0, "modelOverride=false desktop adapter must not probe harnesses.listModels");

        const modelInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.getAttribute("name") === "model");
        assert.ok(modelInput, "expected model override input in QuickDeriveIdentityDialog");
        assert.equal(modelInput.disabled, true, "model override input must be disabled when modelOverride=false");
        assert.match(document.body.textContent, /当前适配器不支持模型覆写/);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("clears account A candidates immediately when switching to pending account B while preserving user input", async () => {
    await withFakeDom(async ({ container }) => {
      const pendingByAccount = new Map<string, Deferred<HarnessesListModelsResult>>();
      const probeParams: Array<Record<string, unknown> | undefined> = [];

      const invoke: ModelDiscoveryInvoker = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        assert.equal(method, "harnesses.listModels");
        probeParams.push(params);
        const key = `${String(params?.harnessId ?? "")}:${String(params?.accountId ?? "")}`;
        const d = deferred<HarnessesListModelsResult>();
        pendingByAccount.set(key, d);
        return (await d.promise) as T;
      };

      interface Snapshot {
        candidates: readonly ModelCandidateItem[];
        loading: boolean;
        inputValue: string;
      }
      const latest: { current: Snapshot } = {
        current: { candidates: [], loading: false, inputValue: "" },
      };
      const snap = (): Snapshot => latest.current;
      let setUserInput!: (val: string) => void;

      function ProbeHarness({
        supplyMode,
        harnessId,
        accountId,
      }: {
        supplyMode: ModelSupplyMode;
        harnessId: string;
        accountId?: string;
      }): ReactNode {
        const [modelValue, setModelValue] = useState("user-custom-draft");
        setUserInput = setModelValue;
        const data = useModelAndEffortData({
          supplyMode,
          harnessId,
          accountId,
          capabilities: { modelOverride: true },
          invoke,
        });
        latest.current = { candidates: data.candidates, loading: data.loading, inputValue: modelValue };
        return (
          <ModelOverrideField
            value={modelValue}
            onChange={setModelValue}
            candidates={data.candidates}
            loading={data.loading}
            modelOverride={true}
          />
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        // 1. Mount on Account A and resolve A's models
        await act(async () => {
          root.render(<ProbeHarness supplyMode="account" harnessId="codex" accountId="acc-a" />);
        });
        assert.equal(snap().loading, true);
        assert.deepEqual(snap().candidates.map((c) => c.id), []);

        await act(async () => {
          pendingByAccount.get("codex:acc-a")?.resolve({
            models: [{ id: "model-only-on-a", label: "Account A Model" }],
            source: "cli",
          });
          await flushMicrotasks();
        });
        assert.equal(snap().loading, false);
        assert.deepEqual(snap().candidates.map((c) => c.id), ["model-only-on-a"]);
        assert.equal(snap().inputValue, "user-custom-draft");

        // User edits their draft value
        await act(async () => {
          setUserInput("my-typed-model");
        });
        assert.equal(snap().inputValue, "my-typed-model");

        // 2. Switch to Account B while B's request is STILL pending
        await act(async () => {
          root.render(<ProbeHarness supplyMode="account" harnessId="codex" accountId="acc-b" />);
        });
        assert.equal(snap().loading, true, "account B should show loading while pending");
        assert.deepEqual(
          snap().candidates.map((c) => c.id),
          [],
          "account A candidates must be cleared immediately while account B is still pending",
        );
        assert.equal(snap().inputValue, "my-typed-model", "user input must be preserved across account switch");

        // 3. Resolve Account B -> only B's models appear
        await act(async () => {
          pendingByAccount.get("codex:acc-b")?.resolve({
            models: [{ id: "model-only-on-b", label: "Account B Model" }],
            source: "cli",
          });
          await flushMicrotasks();
        });
        assert.equal(snap().loading, false);
        assert.deepEqual(snap().candidates.map((c) => c.id), ["model-only-on-b"]);
        assert.equal(snap().inputValue, "my-typed-model");

        // 4. Switch harness (codex -> claude) while pending -> B's models clear immediately, late resolutions ignored
        await act(async () => {
          root.render(<ProbeHarness supplyMode="native" harnessId="claude" />);
        });
        assert.equal(snap().loading, true);
        assert.deepEqual(snap().candidates.map((c) => c.id), []);
        assert.equal(snap().inputValue, "my-typed-model");

        // Switch immediately to gemini before claude resolves; resolve claude late -> must not leak into gemini
        await act(async () => {
          root.render(<ProbeHarness supplyMode="native" harnessId="gemini" />);
        });
        await act(async () => {
          pendingByAccount.get("claude:")?.resolve({
            models: [{ id: "stale-claude-model" }],
            source: "cli",
          });
          await flushMicrotasks();
        });
        assert.equal(snap().loading, true);
        assert.deepEqual(snap().candidates.map((c) => c.id), [], "stale late response from previous harness must be ignored");

        await act(async () => {
          pendingByAccount.get("gemini:")?.resolve({
            models: [{ id: "gemini-2.5-pro" }],
            source: "cli",
          });
          await flushMicrotasks();
        });
        assert.equal(snap().loading, false);
        assert.deepEqual(snap().candidates.map((c) => c.id), ["gemini-2.5-pro"]);
        assert.equal(probeParams.length, 4);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("caches non-empty discovery results per invoker and retries degraded probes", async () => {
    await withFakeDom(async ({ container }) => {
      let calls = 0;
      let shouldDegrade = true;
      const invoke: ModelDiscoveryInvoker = async <T,>(method: string): Promise<T> => {
        assert.equal(method, "harnesses.listModels");
        calls += 1;
        if (shouldDegrade) return { models: [], degraded: true } as HarnessesListModelsResult as T;
        return { models: [{ id: "cached-model", label: "Cached Model" }], source: "cli" } as HarnessesListModelsResult as T;
      };

      let latest: { ids: string[]; loading: boolean } = { ids: [], loading: false };
      function View({ harnessId }: { harnessId: string }): ReactNode {
        const data = useModelAndEffortData({
          supplyMode: "native",
          harnessId,
          capabilities: { modelOverride: true },
          invoke,
        });
        latest = { ids: data.candidates.map((item) => item.id), loading: data.loading };
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        // 1. Degraded response is not cached -> remounting retries discovery.
        await act(async () => {
          root.render(<View harnessId="agy" />);
          await flushMicrotasks();
        });
        assert.equal(calls, 1);
        assert.deepEqual(latest, { ids: [], loading: false });

        shouldDegrade = false;
        await act(async () => {
          root.render(<div />);
        });
        await act(async () => {
          root.render(<View harnessId="agy" />);
          await flushMicrotasks();
        });
        assert.equal(calls, 2);
        assert.deepEqual(latest, { ids: ["cached-model"], loading: false });

        // 2. Successful non-empty result is cached -> remounting returns immediately without probing again.
        await act(async () => {
          root.render(<div />);
        });
        await act(async () => {
          root.render(<View harnessId="agy" />);
          await flushMicrotasks();
        });
        assert.equal(calls, 2);
        assert.deepEqual(latest, { ids: ["cached-model"], loading: false });
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("shares the bridge-keyed discovery cache across QuickDeriveIdentityDialog remounts and sibling hooks", async () => {
    await withFakeDom(async ({ container }) => {
      const modelCalls: Array<Record<string, unknown> | undefined> = [];
      const catalog: DeriveCatalogResponse = {
        harnesses: [{ id: "claude-shared", name: "Claude Code", targetId: "claude-code-cli" }],
        gateways: [],
        accounts: [],
        sources: [],
        adapterProtocols: { "claude-code-cli": ["anthropic-messages"] },
        adapterCapabilities: {
          "claude-code-cli": makeCapability({
            identityLogin: true,
            openDesktop: false,
            supportedModelProtocols: ["anthropic-messages"],
            modelOverride: true,
            reasoningEfforts: ["low", "high"],
          }),
        },
      };
      const prefs: UiPreferences = {
        locale: "zh-CN",
        theme: "day",
        density: "compact",
        motion: "system",
      };
      const bridge: UiBridge = {
        nodeId: "local",
        platform: "darwin",
        invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
          if (method === "core.identities.deriveCatalog") return catalog as T;
          if (method === "harnesses.listModels") {
            modelCalls.push(params);
            return {
              models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
              source: "protocol",
            } as HarnessesListModelsResult as T;
          }
          throw new Error(`Unexpected RPC: ${method}`);
        },
        onEvent: () => () => {},
        getPreferences: async () => prefs,
        setPreferences: async (patch) => ({ ...prefs, ...patch }),
        onPreferencesChange: () => () => {},
      };

      let siblingIds: string[] = [];
      function SiblingHookView(): ReactNode {
        const data = useModelAndEffortData({
          supplyMode: "native",
          harnessId: "claude-shared",
          capabilities: { modelOverride: true },
        });
        siblingIds = data.candidates.map((item) => item.id);
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        // 1. First mount of QuickDeriveIdentityDialog (without invokeProp) populates bridge-keyed cache.
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <QuickDeriveIdentityDialog open={true} onClose={() => {}} onCreated={() => {}} />
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });
        assert.equal(modelCalls.length, 1);

        // 2. Unmount and remount QuickDeriveIdentityDialog -> reuses bridge cache (0 extra probes).
        await act(async () => {
          root.render(<UiBridgeProvider bridge={bridge} scrollbars="native"><div /></UiBridgeProvider>);
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <QuickDeriveIdentityDialog open={true} onClose={() => {}} onCreated={() => {}} />
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });
        assert.equal(modelCalls.length, 1, "remounted QuickDeriveIdentityDialog must hit bridge cache");

        // 3. Sibling workbench hook (no invokeProp) also hits the exact same bridge cache.
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <SiblingHookView />
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });
        assert.equal(modelCalls.length, 1, "sibling hook must share bridge cache with QuickDeriveIdentityDialog");
        assert.deepEqual(siblingIds, ["claude-sonnet-4-6"]);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("PaperCombobox auto-opens dropdown when options arrive asynchronously while input remains focused, and respects blur/Escape", async () => {
    await withFakeDom(async ({ document, container }) => {
      function AsyncComboHost({ options, disabled = false }: { options: string[]; disabled?: boolean }) {
        const [val, setVal] = useState("");
        return (
          <PaperCombobox
            name="async-model"
            value={val}
            options={options}
            onChange={setVal}
            disabled={disabled}
            showAllOnFocus
          />
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        // 1. Focus while options are still empty (probing) -> no empty listbox rendered yet
        await act(async () => {
          root.render(<AsyncComboHost options={[]} />);
        });
        const input = document.body.findAll((el) => el.tagName === "INPUT")[0];
        assert.ok(input, "expected combobox input");
        assert.equal(document.body.findAll((el) => el.getAttribute("role") === "listbox").length, 0);

        await act(async () => {
          input.focus();
          (getReactProps(input)?.onFocus as (() => void) | undefined)?.();
        });
        assert.equal(document.body.findAll((el) => el.getAttribute("role") === "listbox").length, 0);

        // 2. Options arrive while still focused -> dropdown opens immediately without blur/refocus
        await act(async () => {
          root.render(<AsyncComboHost options={["gpt-5.4", "claude-sonnet-4-6"]} />);
        });
        const listboxes = document.body.findAll((el) => el.getAttribute("role") === "listbox");
        assert.equal(listboxes.length, 1, "dropdown must auto-open once async options arrive while focused");
        assert.equal(input.getAttribute("aria-expanded"), "true");
        assert.equal(document.body.findAll((el) => el.getAttribute("role") === "option").length, 2);

        // 3. Reset to empty, focus, then blur BEFORE options arrive -> must NOT auto-open on arrival
        await act(async () => {
          root.render(<AsyncComboHost options={[]} />);
        });
        await act(async () => {
          (getReactProps(input)?.onBlur as ((e: { relatedTarget: null }) => void) | undefined)?.({ relatedTarget: null });
        });
        await act(async () => {
          root.render(<AsyncComboHost options={["late-model-a", "late-model-b"]} />);
        });
        assert.equal(
          document.body.findAll((el) => el.getAttribute("role") === "listbox").length,
          0,
          "blurred combobox must never pop open when async options arrive",
        );

        // 4. Focus empty, press Escape before options arrive -> must NOT auto-open on arrival
        await act(async () => {
          root.render(<AsyncComboHost options={[]} />);
        });
        await act(async () => {
          input.focus();
          (getReactProps(input)?.onFocus as (() => void) | undefined)?.();
        });
        await act(async () => {
          (getReactProps(input)?.onKeyDown as ((e: Record<string, unknown>) => void) | undefined)?.({
            key: "Escape",
            keyCode: 27,
            nativeEvent: { isComposing: false },
            preventDefault: () => {},
          });
        });
        await act(async () => {
          root.render(<AsyncComboHost options={["after-escape-model"]} />);
        });
        assert.equal(
          document.body.findAll((el) => el.getAttribute("role") === "listbox").length,
          0,
          "Escape during empty async wait must cancel pending auto-open intent",
        );

        // 5. Focus empty, become disabled then re-enabled -> must NOT auto-open unexpectedly
        await act(async () => {
          root.render(<AsyncComboHost options={[]} />);
        });
        await act(async () => {
          input.focus();
          (getReactProps(input)?.onFocus as (() => void) | undefined)?.();
        });
        await act(async () => {
          root.render(<AsyncComboHost options={[]} disabled={true} />);
        });
        await act(async () => {
          root.render(<AsyncComboHost options={["re-enabled-model"]} disabled={false} />);
        });
        assert.equal(
          document.body.findAll((el) => el.getAttribute("role") === "listbox").length,
          0,
          "becoming disabled must clear pending open intent",
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("ContextWindowOverrideField & QuickDeriveIdentityDialog enforce capability gating, error clearing, honest attribution, and Core derive parity", async () => {
    // M4(a): Preview effectiveModel in QuickDeriveIdentityDialog matches Core identities.derive priority
    assert.deepEqual(
      resolveQuickDerivePreviewModel({
        mode: "identity",
        model: "",
        supply: "gateway",
        gatewayId: "gw-1",
        accountId: "",
        preferredGatewayDefault: "model-128k",
        candidates: [],
        selectedSource: { gateway: "gw-1", model: "model-512k" },
        allowModelOverride: true,
      }),
      { effectiveModel: "model-512k", inheritedPlaceholderModel: "model-512k" },
    );
    assert.deepEqual(
      resolveQuickDerivePreviewModel({
        mode: "identity",
        model: "",
        supply: "gateway",
        gatewayId: "gw-2",
        accountId: "",
        preferredGatewayDefault: "model-128k",
        candidates: [],
        selectedSource: { gateway: "gw-1", model: "model-512k" },
        allowModelOverride: true,
      }),
      { effectiveModel: "model-128k", inheritedPlaceholderModel: "model-128k" },
    );
    assert.deepEqual(
      resolveQuickDerivePreviewModel({
        mode: "identity",
        model: "  deepseek-v4  ",
        supply: "gateway",
        gatewayId: "gw-1",
        accountId: "",
        preferredGatewayDefault: "model-128k",
        candidates: [],
        selectedSource: { gateway: "gw-1", model: "model-512k" },
        allowModelOverride: true,
      }),
      { effectiveModel: "deepseek-v4", inheritedPlaceholderModel: "model-512k" },
    );

    await withFakeDom(async ({ document, container }) => {
      const derivePayloads: Array<Record<string, unknown>> = [];
      const catalog: DeriveCatalogResponse = {
        harnesses: [
          { id: "codex-native", name: "Codex", targetId: "codex-cli" },
          { id: "ag-native", name: "Antigravity", targetId: "antigravity-desktop" },
        ],
        gateways: [],
        accounts: [],
        sources: [
          {
            id: "ag-stale-src",
            ref: { identity: "ag-stale-src" },
            name: "AG Legacy",
            harnessId: "ag-native",
            targetId: "antigravity-desktop",
            contextWindowTokens: 1_000_000,
          },
        ],
        adapterProtocols: { "codex-cli": ["openai-responses"], "antigravity-desktop": [] },
        adapterCapabilities: {
          "codex-cli": makeCapability({
            identityLogin: true,
            supportedModelProtocols: ["openai-responses"],
            modelOverride: true,
            contextWindowOverride: true,
            reasoningEfforts: ["low", "high"],
          }),
          "antigravity-desktop": makeCapability({
            identityLogin: false,
            supportedModelProtocols: [],
            modelOverride: false,
            contextWindowOverride: false,
          }),
        },
      };

      const invoke: ModelDiscoveryInvoker = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        if (method === "core.identities.deriveCatalog") return catalog as T;
        if (method === "harnesses.listModels") {
          return { models: [{ id: "gpt-5-codex", contextWindowTokens: 272_000 }], source: "cli" } as HarnessesListModelsResult as T;
        }
        if (method === "core.identities.derive") {
          derivePayloads.push(params ?? {});
          return {
            id: String(params?.id ?? "new-id"),
            ref: { identity: String(params?.id ?? "new-id") },
            name: String(params?.name ?? "New"),
            harnessId: "codex-native",
            contextWindowTokens: typeof params?.contextWindowTokens === "number" ? params.contextWindowTokens : undefined,
          } as T;
        }
        throw new Error(`Unexpected RPC: ${method}`);
      };

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <PaperToastProvider>
              <QuickDeriveIdentityDialog
                open={true}
                onClose={() => {}}
                onCreated={() => {}}
                invoke={invoke as QuickDeriveIdentityDialogPropsInvoke}
              />
            </PaperToastProvider>,
          );
          await flushMicrotasks();
        });

        const ctxInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.getAttribute("name") === "contextWindowTokens");
        assert.ok(ctxInput, "expected contextWindowTokens combobox in QuickDeriveIdentityDialog");
        assert.equal(ctxInput.disabled, false, "contextWindowTokens input enabled when contextWindowOverride=true");

        // Focus -> preset options (128K..1M) appear
        await act(async () => {
          ctxInput.focus();
          (getReactProps(ctxInput)?.onFocus as (() => void) | undefined)?.();
        });
        const presetOptions = document.body.findAll((el) => el.getAttribute("role") === "option");
        assert.equal(presetOptions.length, 5, "expected 5 standard context window presets");

        // Enter name and invalid context window -> submission blocked + top error Notice shown
        const nameInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.hasAttribute("data-drawer-autofocus"));
        assert.ok(nameInput, "expected display name input");
        await act(async () => {
          (getReactProps(nameInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
            target: { value: "Big Context Codex" },
          });
          (getReactProps(ctxInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
            target: { value: "0" },
          });
        });
        assert.equal(ctxInput.getAttribute("aria-invalid"), "true");

        const submitBtn = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.className.includes("sp-button--primary"));
        assert.ok(submitBtn, "expected submit button");
        await act(async () => {
          (getReactProps(submitBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        assert.equal(derivePayloads.length, 0, "invalid contextWindowTokens must block derive submission");
        assert.equal(
          document.body.findAll((el) => el.classList.contains("sp-notice")).length,
          0,
          "zero-jitter submission error must not inject a top Notice banner",
        );
        assert.equal(
          document.body.findAll((el) => el.classList.contains("sp-toast") && el.getAttribute("data-tone") === "error").length,
          1,
          "expected error PaperToast after invalid submit",
        );

        // Fixing input to valid "1M" immediately clears inline field error
        await act(async () => {
          (getReactProps(ctxInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
            target: { value: "1M" },
          });
        });
        assert.equal(
          ctxInput.getAttribute("aria-invalid"),
          null,
          "inline contextWindowTokens invalid state must clear immediately when input is corrected",
        );
        await act(async () => {
          (getReactProps(submitBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        assert.equal(derivePayloads.length, 1);
        assert.equal(derivePayloads[0]?.contextWindowTokens, 1_000_000);

        // M2 (B-3): copying a source on an unsupported engine does not carry contextWindowTokens or show stale clear button
        const forkTabBtn = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.textContent.includes("复制新身份") || el.textContent.includes("Fork Identity"));
        assert.ok(forkTabBtn, "expected fork existing identity mode tab");
        await act(async () => {
          (getReactProps(forkTabBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        const forkCtxInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.getAttribute("name") === "contextWindowTokens");
        assert.ok(forkCtxInput);
        assert.equal(forkCtxInput.disabled, true);
        assert.equal(forkCtxInput.value, "");
        assert.equal(
          document.body.textContent.includes("清空覆写") || document.body.textContent.includes("已保存的覆写值"),
          false,
          "unsupported engine copy must never show stale override clear button or saved-override text",
        );

        // M4(b): ContextWindowOverrideField never attributes a static fallback estimate to Gate of AI model config
        await act(async () => {
          root.render(
            <ContextWindowOverrideField
              value=""
              onChange={() => {}}
              capabilities={{ modelOverride: true, contextWindowOverride: false }}
              supplyMode="gateway"
              inheritedTokens={1_000_000}
              inheritedSource="static"
            />,
          );
        });
        assert.equal(
          document.body.textContent.includes("已自动沿用网关模型配置"),
          false,
          "static fallback estimate must never claim Gate of AI model configuration",
        );
        assert.match(document.body.textContent, /静态估算/);

        await act(async () => {
          root.render(
            <ContextWindowOverrideField
              value=""
              onChange={() => {}}
              capabilities={{ modelOverride: true, contextWindowOverride: false }}
              supplyMode="gateway"
              inheritedTokens={320_000}
              inheritedSource="gateway"
            />,
          );
        });
        assert.match(document.body.textContent, /已自动沿用网关模型配置（320K）/);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("W5-12: QuickDeriveIdentityDialog recognizes accountPool sources, preserves model inheritance on same route, and honors explicit native switch", async () => {
    // Pure preview model checks across all 4 routes
    assert.deepEqual(
      resolveQuickDerivePreviewModel({
        mode: "identity",
        model: "",
        supply: "account",
        accountPool: true,
        gatewayId: "",
        accountId: "",
        harnessDefaultModel: "claude-sonnet-4-6",
        candidates: [],
        selectedSource: { accountPool: true, model: "claude-opus-4-6" },
        allowModelOverride: true,
      }),
      { effectiveModel: "claude-opus-4-6", inheritedPlaceholderModel: "claude-opus-4-6" },
    );
    assert.deepEqual(
      resolveQuickDerivePreviewModel({
        mode: "identity",
        model: "",
        supply: "native",
        accountPool: false,
        gatewayId: "",
        accountId: "",
        harnessDefaultModel: "claude-sonnet-4-6",
        candidates: [],
        selectedSource: { accountPool: true, model: "claude-opus-4-6" },
        allowModelOverride: true,
      }),
      { effectiveModel: "claude-sonnet-4-6", inheritedPlaceholderModel: "claude-sonnet-4-6" },
    );
    assert.deepEqual(
      resolveQuickDerivePreviewModel({
        mode: "identity",
        model: "",
        supply: "account",
        accountPool: false,
        gatewayId: "",
        accountId: "acc-1",
        harnessDefaultModel: "claude-sonnet-4-6",
        candidates: [],
        selectedSource: { accountPool: true, model: "claude-opus-4-6" },
        allowModelOverride: true,
      }),
      { effectiveModel: "claude-sonnet-4-6", inheritedPlaceholderModel: "claude-sonnet-4-6" },
    );

    await withFakeDom(async ({ document, container }) => {
      const derivePayloads: Array<Record<string, unknown>> = [];
      let rejectDeriveWith: unknown = null;
      const catalog: DeriveCatalogResponse = {
        harnesses: [
          {
            id: "claude-native",
            name: "Claude Code",
            targetId: "claude-code-cli",
            defaultModel: "claude-sonnet-4-6",
          },
          {
            id: "no-login-engine",
            name: "NoLogin CLI",
            targetId: "nologin-cli",
            defaultModel: "base-default",
          },
          {
            id: "offline-engine",
            name: "Offline Engine",
            targetId: "offline-cli",
          },
        ],
        gateways: [],
        accounts: [{ id: "acc-1", label: "Work Pro", harnessId: "claude-native" }],
        sources: [
          {
            id: "claude-pool-src",
            ref: { identity: "claude-pool-src" },
            name: "Claude Pool Lead",
            harnessId: "claude-native",
            targetId: "claude-code-cli",
            accountPool: true,
            model: "claude-opus-4-6",
          },
          {
            id: "nologin-pool-src",
            ref: { identity: "nologin-pool-src" },
            name: "Broken Pool",
            harnessId: "no-login-engine",
            targetId: "nologin-cli",
            accountPool: true,
            model: "custom-model",
          },
          {
            id: "offline-pool-src",
            ref: { identity: "offline-pool-src" },
            name: "Offline Pool",
            harnessId: "offline-engine",
            targetId: "offline-cli",
            accountPool: true,
            model: "b3-pool-model",
          },
        ],
        adapterProtocols: { "claude-code-cli": ["anthropic-messages"], "nologin-cli": [] },
        adapterCapabilities: {
          "claude-code-cli": makeCapability({
            identityLogin: true,
            supportedModelProtocols: ["anthropic-messages"],
            modelOverride: true,
            contextWindowOverride: false,
          }),
          "nologin-cli": makeCapability({
            identityLogin: false,
            supportedModelProtocols: [],
            modelOverride: true,
            contextWindowOverride: false,
          }),
        },
      };

      const invoke: ModelDiscoveryInvoker = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        if (method === "core.identities.deriveCatalog") return catalog as T;
        if (method === "harnesses.listModels") {
          return {
            models: [{ id: "claude-opus-4-6" }, { id: "claude-sonnet-4-6" }],
            source: "cli",
          } as HarnessesListModelsResult as T;
        }
        if (method === "core.identities.derive") {
          derivePayloads.push(params ?? {});
          if (rejectDeriveWith) throw rejectDeriveWith;
          const route = params?.route as { mode?: string } | undefined;
          return {
            id: String(params?.id ?? "derived"),
            ref: { identity: String(params?.id ?? "derived") },
            name: String(params?.name ?? "Derived"),
            harnessId: "claude-native",
            ...(route?.mode === "account-pool" ? { accountPool: true as const } : {}),
            model: typeof params?.model === "string" ? params.model : route?.mode === "account-pool" ? "claude-opus-4-6" : undefined,
          } as T;
        }
        throw new Error(`Unexpected RPC: ${method}`);
      };

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <PaperToastProvider>
              <QuickDeriveIdentityDialog
                open={true}
                onClose={() => {}}
                onCreated={() => {}}
                invoke={invoke as QuickDeriveIdentityDialogPropsInvoke}
              />
            </PaperToastProvider>,
          );
          await flushMicrotasks();
        });

        // 1. Switch to fork mode -> picks first source (claude-pool-src with accountPool: true)
        const forkTabBtn = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.textContent.includes("复制") || el.textContent.includes("Fork"));
        assert.ok(forkTabBtn, "expected fork identity tab button");
        await act(async () => {
          (getReactProps(forkTabBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });

        // Account pool mode is selected and model placeholder accurately states source model (U10)
        const poolModeBtn = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.textContent.includes("顺序池") || el.textContent.includes("Sequential Pool"));
        assert.ok(poolModeBtn, "expected sequential account-pool mode option");
        assert.equal(poolModeBtn.getAttribute("aria-checked") ?? poolModeBtn.getAttribute("aria-pressed"), "true");

        const getModelTriggerText = () =>
          document.body
            .findAll((el) => el.tagName === "BUTTON" && el.className.includes("sp-cmodel-trigger"))[0]
            ?.textContent ?? "";
        assert.match(getModelTriggerText(), /留空继承来源模型（claude-opus-4-6）/);

        // U10: unsupported ContextWindow placeholder does not repeat the full hint text verbatim
        const ctxInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.getAttribute("name") === "contextWindowTokens");
        assert.ok(ctxInput);
        assert.notEqual(
          ctxInput.getAttribute("placeholder"),
          "当前引擎不支持客户端覆写上下文窗口",
          "unsupported context window placeholder must not duplicate field hint verbatim",
        );

        // Fill name and submit -> sends route: { mode: "account-pool" } without explicit model
        const nameInput = document.body
          .findAll((el) => el.tagName === "INPUT")
          .find((el) => el.hasAttribute("data-drawer-autofocus"));
        assert.ok(nameInput);
        await act(async () => {
          (getReactProps(nameInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
            target: { value: "Claude Pool Copy" },
          });
        });

        const submitBtn = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.className.includes("sp-button--primary"));
        assert.ok(submitBtn);
        await act(async () => {
          (getReactProps(submitBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });

        assert.equal(derivePayloads.length, 1);
        assert.deepEqual(derivePayloads[0]?.route, { mode: "account-pool" });
        assert.equal("model" in (derivePayloads[0] ?? {}), false);

        // 2. Explicitly switch supply to native -> preview stops inheriting pool model and submits route: { mode: "native" }
        const nativeBtn = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.textContent.includes("本机原生") || el.textContent.includes("继承基类登录") || el.textContent.includes("Base Native"));
        assert.ok(nativeBtn, "expected native supply button");
        await act(async () => {
          (getReactProps(nativeBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        assert.match(getModelTriggerText(), /留空继承基类默认（claude-sonnet-4-6）/);
        assert.doesNotMatch(getModelTriggerText(), /claude-opus-4-6/);

        await act(async () => {
          (getReactProps(submitBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        assert.equal(derivePayloads.length, 2);
        assert.deepEqual(derivePayloads[1]?.route, { mode: "native" });

        // 3. Switch source to nologin-pool-src (identityLogin: false) -> M1 no duplicate error copy; blocks submit in footer without covering primary button
        const sourceTrigger = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.textContent.includes("Claude Pool Lead"));
        assert.ok(sourceTrigger, "expected source identity dropdown trigger");
        await act(async () => {
          (getReactProps(sourceTrigger)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        const brokenOpt = document.body
          .findAll((el) => el.getAttribute("role") === "option")
          .find((el) => el.textContent.includes("Broken Pool"));
        assert.ok(brokenOpt, "expected Broken Pool option");
        await act(async () => {
          (getReactProps(brokenOpt)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });

        const unsupportedMatches = document.body.textContent.match(/当前引擎不支持托管官方账号/g) ?? [];
        assert.equal(unsupportedMatches.length, 1, "M1: unsupported account error must appear once, not duplicated");
        await act(async () => {
          (getReactProps(submitBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        assert.equal(derivePayloads.length, 2, "must block submit instead of silently submitting native route");
        const footerAlert = document.body.findAll((el) => el.classList.contains("sp-qderive-submit-error"))[0];
        assert.ok(footerAlert, "U08: submit error renders inside dialog footer above actions");
        assert.equal(document.body.findAll((el) => el.classList.contains("sp-toast")).length, 0, "U08: must not overlay toast on primary button");

        // 4. U08/U09: backend IDENTITY_LOGIN_UNSUPPORTED on unregistered engine renders readable guidance in footer with zero ID-1042
        const brokenTrigger = document.body
          .findAll((el) => el.tagName === "BUTTON")
          .find((el) => el.textContent.includes("Broken Pool"));
        assert.ok(brokenTrigger);
        await act(async () => {
          (getReactProps(brokenTrigger)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        const offlineOpt = document.body
          .findAll((el) => el.getAttribute("role") === "option")
          .find((el) => el.textContent.includes("Offline Pool"));
        assert.ok(offlineOpt);
        await act(async () => {
          (getReactProps(offlineOpt)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        assert.equal(
          document.body.findAll((el) => el.classList.contains("sp-qderive-submit-error")).length,
          0,
          "switching source clears prior submit error",
        );

        rejectDeriveWith = {
          code: "FAILED_PRECONDITION",
          message: "Engine does not support managed accounts.",
          details: { code: "IDENTITY_LOGIN_UNSUPPORTED" },
        };
        await act(async () => {
          (getReactProps(submitBtn)?.onClick as (() => void) | undefined)?.();
          await flushMicrotasks();
        });
        const rpcAlert = document.body.findAll((el) => el.classList.contains("sp-qderive-submit-error"))[0];
        assert.ok(rpcAlert, "U08: RPC error must render in dialog footer above buttons");
        assert.match(rpcAlert.textContent, /不支持独立官方账号登录/);
        assert.match(rpcAlert.textContent, /继承基类登录/);
        assert.doesNotMatch(rpcAlert.textContent, /ID-1042/, "U09: must not expose raw ID-1042 error ref");
        assert.equal(document.body.findAll((el) => el.classList.contains("sp-toast")).length, 0, "U08: RPC submit error must not spawn obstructing toast");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});

type QuickDeriveIdentityDialogPropsInvoke = <T = unknown>(method: string, params?: unknown) => Promise<T>;
