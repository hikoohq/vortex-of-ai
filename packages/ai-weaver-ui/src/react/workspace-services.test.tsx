import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  WORKSPACE_SERVICES_CHANGED_EVENT,
  type UiBridge,
  type UiPreferences,
  type WorkspacePortLease,
  type WorkspaceServiceSnapshot,
  type WorkspaceServiceSpec,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import {
  summarizeWorkspaceServices,
  WorkspaceServicesPanel,
  type WorkspaceServicesSummary,
} from "./workspace-services/index.js";
import {
  buildServiceSpecFromForm,
  formatCommandDisplay,
  formatServiceRuntimeError,
  formatServiceSystemLog,
  formatWorkspaceServiceError,
  isOpenableHttpUrl,
  isServiceRestartRequired,
  parseEnvLines,
  slugifyServiceId,
  validatePortRangeInputs,
  validateUrlTemplateInput,
} from "./workspace-services/types.js";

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
  style: Record<string, unknown> & {
    setProperty: (prop: string, val: string) => void;
    removeProperty: (prop: string) => void;
    getPropertyValue: (prop: string) => string;
  };
  dataset: Record<string, string> = {};
  value = "";
  checked = false;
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
  closest(_selector: string): FakeElement | null {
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
      ...event,
      target,
      currentTarget: this,
    };
    for (const listener of this.listeners.get(type) ?? []) listener(enriched);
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
  blur(): void {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  select(): void {}
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 240, bottom: 32, width: 240, height: 32, x: 0, y: 0, toJSON: () => ({}) };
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
  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type ?? "");
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return true;
  }
  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

function reactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) ?? {} : {};
}

function setReactInputValue(el: FakeElement, value: string): void {
  el.value = value;
  const props = reactProps(el);
  if (typeof props.onChange === "function") {
    (props.onChange as (event: unknown) => void)({ target: el, currentTarget: el });
    return;
  }
  el.dispatchEvent({ type: "input", target: el });
  el.dispatchEvent({ type: "change", target: el });
}

function clickElement(el: FakeElement): void {
  const props = reactProps(el);
  if (typeof props.onClick === "function") {
    (props.onClick as (event: unknown) => void)({
      target: el,
      currentTarget: el,
      button: 0,
      preventDefault() {},
      stopPropagation() {},
    });
    return;
  }
  el.dispatchEvent({ type: "click", target: el, button: 0 });
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function withFakeDom<T>(
  fn: (env: { document: FakeDocument; container: FakeElement }) => Promise<T>,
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
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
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
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    open: () => null,
  };
  document.defaultView = fakeWindow;

  g.window = fakeWindow;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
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

function createTestBridge(
  invokeImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  options: { locale?: string } = {},
) {
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const prefListeners = new Set<(prefs: UiPreferences) => void>();
  let prefs: UiPreferences = {
    locale: options.locale ?? "zh-CN",
    theme: "day",
    density: "compact",
    motion: "system",
    sound: false,
    startupLanding: "catalog",
    sendShortcut: "enter",
    tabTransition: "partition",
    windowFrame: "book",
    transcriptLayout: "bubble",
    aiContextBadgeIcon: "spark",
    chatImageLimit: 4,
    showEvalDistillActions: false,
    confirmBeforeSave: false,
    feedbackOrb: false,
  };
  const openedExternal: string[] = [];

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: <TResult = unknown>(method: string, params?: Record<string, unknown>) =>
      invokeImpl(method, params) as Promise<TResult>,
    onEvent: (topic, listener) => {
      let set = eventListeners.get(topic);
      if (!set) {
        set = new Set();
        eventListeners.set(topic, set);
      }
      set.add(listener);
      return () => {
        eventListeners.get(topic)?.delete(listener);
      };
    },
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      prefs = { ...prefs, ...patch };
      for (const fn of prefListeners) fn(prefs);
      return prefs;
    },
    onPreferencesChange: (listener) => {
      prefListeners.add(listener);
      return () => {
        prefListeners.delete(listener);
      };
    },
    openExternal: async (url) => {
      openedExternal.push(url);
    },
  };

  const emit = (topic: string, payload: unknown) => {
    for (const listener of eventListeners.get(topic) ?? []) listener(payload);
  };

  return { bridge, emit, openedExternal };
}

describe("WorkspaceServices pure helpers", () => {
  it("summarizes managed service statuses and external leases accurately", () => {
    const services: WorkspaceServiceSnapshot[] = [
      { spec: { id: "web", name: "Web", command: "pnpm dev" }, status: "ready", port: 4100, url: "http://127.0.0.1:4100" },
      { spec: { id: "api", name: "API", command: "pnpm api" }, status: "starting", port: 4101 },
      { spec: { id: "worker", name: "Worker", command: "pnpm worker" }, status: "error", lastError: "crashed" },
      { spec: { id: "docs", name: "Docs", command: "pnpm docs" }, status: "stopped" },
    ];
    const ports: WorkspacePortLease[] = [
      {
        workspaceId: "ws-1",
        serviceId: "web",
        port: 4100,
        kind: "managed",
        protocol: "http",
        url: "http://127.0.0.1:4100",
        allocatedAt: "2026-12-13T10:00:00Z",
        updatedAt: "2026-12-13T10:00:00Z",
      },
      {
        workspaceId: "ws-1",
        serviceId: "custom-db",
        port: 5432,
        kind: "external",
        protocol: "tcp",
        url: "tcp://127.0.0.1:5432",
        allocatedAt: "2026-12-13T10:00:00Z",
        updatedAt: "2026-12-13T10:00:00Z",
      },
    ];
    assert.deepEqual(summarizeWorkspaceServices("ws-1", services, ports), {
      workspaceId: "ws-1",
      totalDeclared: 4,
      runningCount: 2,
      readyCount: 1,
      errorCount: 1,
      externalPortCount: 1,
    });
  });

  it("enforces http(s)-only openability and rejects tcp://", () => {
    assert.equal(isOpenableHttpUrl("http://127.0.0.1:4100", "http"), true);
    assert.equal(isOpenableHttpUrl("https://localhost:8443/app", "https"), true);
    assert.equal(isOpenableHttpUrl("tcp://127.0.0.1:5432", "tcp"), false);
    assert.equal(isOpenableHttpUrl("http://127.0.0.1:5432", "tcp"), false);
    assert.equal(isOpenableHttpUrl("javascript:alert(1)", "http"), false);
    assert.equal(isOpenableHttpUrl(undefined, "http"), false);
  });

  it("validates env keys case-insensitively and preserves unknown fields on edited specs", () => {
    assert.equal(slugifyServiceId("Web Preview 01"), "web-preview-01");
    assert.deepEqual(parseEnvLines("FOO=bar\nDEBUG=1"), { ok: true, env: { FOO: "bar", DEBUG: "1" } });
    assert.equal(parseEnvLines("node_options=--inspect").ok, false);
    assert.equal(parseEnvLines("HIKOO_WORKSPACE_ID=evil").ok, false);

    const rangeBad = validatePortRangeInputs("5000", "4100");
    assert.equal(rangeBad.ok, false);
    assert.deepEqual(validatePortRangeInputs("", ""), { ok: true, value: null });
    assert.deepEqual(validatePortRangeInputs("4200", "4299"), { ok: true, value: { start: 4200, end: 4299 } });

    const original: WorkspaceServiceSpec = {
      id: "web",
      name: "Web",
      command: ["node", "server.mjs"],
      port: { preferred: 4100, "x-port-ext": "keep-port" },
      "x-custom": { nested: true },
    };
    const edited = buildServiceSpecFromForm(original, {
      id: "web",
      name: "Web Updated",
      commandText: "node server.mjs",
      preserveArgv: true,
      cwd: "apps/web",
      protocol: "http",
      preferredPort: 4100,
      envVar: "PORT",
      healthPath: "/health",
      urlTemplate: "",
      env: undefined,
      autoStart: true,
    });
    assert.deepEqual(edited.command, ["node", "server.mjs"]);
    assert.equal(edited["x-custom"] !== undefined, true);
    assert.equal(edited.port?.["x-port-ext"], "keep-port");
    assert.equal(edited.autoStart, true);
  });

  it("formats PORT_CONFLICT with suggestedPort in both zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhMsg = formatWorkspaceServiceError({
        code: "CONFLICT",
        details: {
          code: "PORT_CONFLICT",
          port: 4100,
          conflict: { workspaceId: "ws-other", serviceId: "api" },
          suggestedPort: 4101,
        },
      });
      assert.match(zhMsg, /4100/);
      assert.match(zhMsg, /4101/);
      assert.match(zhMsg, /ws-other/);

      i18n.set("en");
      const enMsg = formatWorkspaceServiceError({
        code: "CONFLICT",
        details: {
          code: "PORT_CONFLICT",
          port: 4100,
          conflict: { workspaceId: "ws-other", serviceId: "api" },
          suggestedPort: 4101,
        },
      });
      assert.match(enMsg, /4100/);
      assert.match(enMsg, /4101/);
      assert.match(enMsg, /Suggested free port/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("localizes standard runtime exit/timeout errors and system log lines, and preserves argv empty args & URL template rules", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        formatServiceRuntimeError({ lastError: "Service exited with code 1.", exitCode: 1 }),
        "服务异常退出（退出码 1）。",
      );
      assert.equal(
        formatServiceRuntimeError({ lastError: "Service exited with SIGKILL.", signal: "SIGKILL" }),
        "服务被信号 SIGKILL 终止。",
      );
      assert.equal(
        formatServiceRuntimeError({ lastError: "Service health check timed out." }),
        "服务健康检查超时，未能按期就绪。",
      );
      assert.equal(formatServiceRuntimeError({ lastError: "ENOENT spawn fail" }), "ENOENT spawn fail");
      assert.equal(formatServiceSystemLog("Service starting."), "服务正在启动。");
      assert.equal(formatServiceSystemLog("Service ready."), "服务已就绪。");
      assert.equal(formatServiceSystemLog("Service exited with code 1."), "服务异常退出（退出码 1）。");

      i18n.set("en");
      assert.equal(
        formatServiceRuntimeError({ lastError: "Service exited with code 1.", exitCode: 1 }),
        "Service exited with code 1.",
      );
      assert.equal(formatServiceSystemLog("Service starting."), "Service starting.");
    } finally {
      i18n.set(prevLocale);
    }

    assert.equal(formatCommandDisplay(["tool", "--empty", "", "--msg", "a b"]), 'tool --empty "" --msg "a b"');
    assert.equal(validateUrlTemplateInput("http://127.0.0.1:{port}"), true);
    assert.equal(validateUrlTemplateInput("HTTP://127.0.0.1:{port}"), false);
  });
});

describe("WorkspaceServicesPanel React behavior", () => {
  it("loads services, separates http Open vs tcp Copy-only, handles start/logs/release, and preserves dirty portRange across live events", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const summaries: WorkspaceServicesSummary[] = [];
        const dirtyHistory: boolean[] = [];
        const openedUrls: string[] = [];

        let listServices: WorkspaceServiceSnapshot[] = [
          {
            spec: {
              id: "web",
              name: "Web Preview With A Realistic Long Display Name For Stress Testing",
              command: "node preview.mjs",
              cwd: "apps/web",
              port: { preferred: 4100, protocol: "http" },
              healthPath: "/health",
            },
            status: "ready",
            pid: 4242,
            port: 4102,
            url: "http://127.0.0.1:4102",
            fallbackFromPreferred: true,
          },
          {
            spec: {
              id: "redis-tcp",
              name: "Local TCP Bus",
              command: "node tcp.mjs",
              port: { protocol: "tcp" },
            },
            status: "ready",
            pid: 4243,
            port: 4103,
            url: "tcp://127.0.0.1:4103",
          },
          {
            spec: {
              id: "api",
              name: "API Server",
              command: "pnpm api",
            },
            status: "stopped",
          },
        ];

        const externalLease: WorkspacePortLease = {
          workspaceId: "ws-alpha",
          serviceId: "vite-ext",
          port: 5173,
          kind: "external",
          protocol: "http",
          url: "http://127.0.0.1:5173",
          pid: 9001,
          label: "Custom Vite",
          allocatedAt: "2026-12-13T10:00:00Z",
          updatedAt: "2026-12-13T10:00:00Z",
        };
        let listPorts: WorkspacePortLease[] = [externalLease];

        const { bridge, emit } = createTestBridge(async (method, params) => {
          calls.push({ method, params });
          if (method === "workspace.services.list") {
            return {
              workspaceId: "ws-alpha",
              portRange: { start: 4100, end: 4199 },
              services: listServices,
              ports: listPorts,
            };
          }
          if (method === "workspace.services.start") {
            return {
              service: { ...listServices[2], status: "starting", port: 4104, url: "http://127.0.0.1:4104" },
              lease: {
                workspaceId: "ws-alpha",
                serviceId: "api",
                port: 4104,
                kind: "managed",
                protocol: "http",
                url: "http://127.0.0.1:4104",
                allocatedAt: "2026-12-13T10:01:00Z",
                updatedAt: "2026-12-13T10:01:00Z",
              },
            };
          }
          if (method === "workspace.services.logs") {
            return {
              workspaceId: "ws-alpha",
              serviceId: String(params?.serviceId ?? ""),
              lines: [
                { seq: 1, ts: "2026-12-13T10:00:01Z", stream: "stdout", text: "Server listening on :4102" },
                { seq: 2, ts: "2026-12-13T10:00:02Z", stream: "stderr", text: "Deprecation warning" },
              ],
              truncated: false,
              totalLines: 2,
            };
          }
          if (method === "workspace.ports.list") {
            return {
              leases: [
                externalLease,
                {
                  workspaceId: "ws-beta",
                  workspaceName: "Other Group",
                  serviceId: "docs",
                  port: 4200,
                  kind: "managed",
                  protocol: "http",
                  url: "http://127.0.0.1:4200",
                  allocatedAt: "2026-12-13T10:00:00Z",
                  updatedAt: "2026-12-13T10:00:00Z",
                },
              ],
            };
          }
          if (method === "workspace.ports.release") {
            listPorts = [];
            return { workspaceId: "ws-alpha", released: [externalLease] };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          // 1. Inactive mode must not fetch
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel
                  workspaceId="ws-alpha"
                  mode="detail"
                  showGlobalPorts
                  active={false}
                  onSummaryChange={(s) => summaries.push(s)}
                  onDirtyChange={(d) => dirtyHistory.push(d)}
                  onOpenUrl={(u) => openedUrls.push(u)}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.equal(calls.filter((c) => c.method === "workspace.services.list").length, 0);

          // 2. Activate -> fetches list and reports summary
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel
                  workspaceId="ws-alpha"
                  mode="detail"
                  showGlobalPorts
                  active={true}
                  onSummaryChange={(s) => summaries.push(s)}
                  onDirtyChange={(d) => dirtyHistory.push(d)}
                  onOpenUrl={(u) => openedUrls.push(u)}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          assert.equal(calls.filter((c) => c.method === "workspace.services.list").length, 1);
          assert.deepEqual(summaries.at(-1), {
            workspaceId: "ws-alpha",
            totalDeclared: 3,
            runningCount: 2,
            readyCount: 2,
            errorCount: 0,
            externalPortCount: 1,
          });

          // Fallback badge appears for web
          const webCard = container.findAll((el) => el.getAttribute("data-service-id") === "web")[0];
          assert.ok(webCard);
          assert.match(webCard.textContent, /4100/);
          assert.match(webCard.textContent, /4102/);

          // HTTP service has Open button; TCP service has Copy ONLY, zero Open button!
          const webOpenBtn = webCard.findAll((el) => el.getAttribute("data-action") === "service-open-url")[0];
          assert.ok(webOpenBtn, "HTTP service must expose Open button");
          await act(async () => {
            clickElement(webOpenBtn);
          });
          assert.deepEqual(openedUrls, ["http://127.0.0.1:4102"]);

          const tcpCard = container.findAll((el) => el.getAttribute("data-service-id") === "redis-tcp")[0];
          assert.ok(tcpCard);
          assert.equal(
            tcpCard.findAll((el) => el.getAttribute("data-action") === "service-open-url").length,
            0,
            "TCP service must never render an Open button",
          );
          assert.equal(
            tcpCard.findAll((el) => el.getAttribute("data-action") === "service-copy-url").length,
            1,
            "TCP service must still render a Copy button",
          );

          // 3. Start stopped service -> passes waitReadyMs: 0
          const apiCard = container.findAll((el) => el.getAttribute("data-service-id") === "api")[0];
          assert.ok(apiCard);
          const startBtn = apiCard.findAll((el) => el.getAttribute("data-action") === "service-start")[0];
          assert.ok(startBtn);
          await act(async () => {
            clickElement(startBtn);
            await flushMicrotasks();
          });
          const startCall = calls.find((c) => c.method === "workspace.services.start");
          assert.deepEqual(startCall?.params, {
            workspaceId: "ws-alpha",
            serviceId: "api",
            waitReadyMs: 0,
          });

          // 4. Expand logs on web -> loads and renders stdout/stderr lines
          const logsBtn = webCard.findAll((el) => el.getAttribute("data-action") === "service-logs")[0];
          assert.ok(logsBtn);
          await act(async () => {
            clickElement(logsBtn);
            await flushMicrotasks();
          });
          assert.match(webCard.textContent, /Server listening on :4102/);
          assert.match(webCard.textContent, /Deprecation warning/);

          // 5. Dirty portRange draft must survive workspace.services.changed push events!
          const startInput = container.findAll((el) => el.getAttribute("name") === "portRangeStart")[0];
          assert.ok(startInput);
          assert.equal(startInput.value, "4100");
          await act(async () => {
            setReactInputValue(startInput, "4500");
            await flushMicrotasks();
          });
          assert.equal(dirtyHistory.at(-1), true);

          listServices = listServices.map((s) =>
            s.spec.id === "api" ? { ...s, status: "ready", port: 4104, url: "http://127.0.0.1:4104" } : s,
          );
          await act(async () => {
            emit(WORKSPACE_SERVICES_CHANGED_EVENT, {
              workspaceId: "ws-alpha",
              serviceId: "api",
              reason: "service-state",
            });
            await flushMicrotasks();
          });
          assert.equal(
            startInput.value,
            "4500",
            "live workspace.services.changed refresh must not clobber unsaved portRange draft",
          );
          assert.equal(summaries.at(-1)?.readyCount, 3);

          // 6. Global ports collapsed by default; expands lazily on click
          assert.equal(calls.filter((c) => c.method === "workspace.ports.list").length, 0);
          const globalToggle = container.findAll((el) => el.getAttribute("data-action") === "global-ports-toggle")[0];
          assert.ok(globalToggle);
          await act(async () => {
            clickElement(globalToggle);
            await flushMicrotasks();
          });
          assert.equal(calls.filter((c) => c.method === "workspace.ports.list").length, 1);
          assert.match(container.textContent, /Other Group/);

          // 7. Release external lease -> opens safety ConfirmDialog -> calls workspace.ports.release
          const releaseBtn = container.findAll((el) => el.getAttribute("data-action") === "external-port-release")[0];
          assert.ok(releaseBtn);
          await act(async () => {
            clickElement(releaseBtn);
            await flushMicrotasks();
          });
          assert.match(document.body.textContent, /绝不终止外部进程/);
          const confirmBtn = document.body
            .findAll((el) => el.tagName === "BUTTON" && el.className.includes("sp-button--primary"))
            .find((el) => el.textContent.includes("释放租约"));
          assert.ok(confirmBtn);
          await act(async () => {
            clickElement(confirmBtn);
            await flushMicrotasks();
          });
          const releaseCall = calls.find((c) => c.method === "workspace.ports.release");
          assert.deepEqual(releaseCall?.params, { workspaceId: "ws-alpha", serviceId: "vite-ext" });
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

  it("renders readOnly mode and English locale cleanly without edit or lifecycle buttons", async () => {
    const prevLocale = i18n.get();
    i18n.set("en");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge } = createTestBridge(
          async (method) => {
            if (method === "workspace.services.list") {
              return {
                workspaceId: "ws-ro",
                services: [
                  {
                    spec: { id: "web", name: "Preview", command: "pnpm dev" },
                    status: "stopped",
                  },
                ],
                ports: [],
              };
            }
            return {};
          },
          { locale: "en" },
        );

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel workspaceId="ws-ro" mode="drawer" readOnly />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.match(container.textContent, /Managed Services/);
          assert.match(container.textContent, /read-only/i);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "services-add").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "service-start").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "service-edit").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "service-delete").length, 0);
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

  it("creates and edits services via modal while preserving unknown fields and saves/clears portRange", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const savedPayloads: Array<Record<string, unknown>> = [];
        let currentServices: WorkspaceServiceSnapshot[] = [
          {
            spec: {
              id: "docs",
              name: "Docs",
              command: ["node", "docs.mjs", "--flag", "x".repeat(2100), ""],
              env: { MODE: "dev\nEXTRA=value" },
              "x-keep": "preserved",
            },
            status: "stopped",
          },
        ];
        let currentRange: { start: number; end: number } | undefined = undefined;

        const { bridge } = createTestBridge(async (method, params) => {
          if (method === "workspace.services.list") {
            return {
              workspaceId: "ws-edit",
              portRange: currentRange,
              services: currentServices,
              ports: [],
            };
          }
          if (method === "workspace.services.save") {
            savedPayloads.push(params ?? {});
            if (Array.isArray(params?.services)) {
              currentServices = (params.services as WorkspaceServiceSpec[]).map((spec) => ({
                spec,
                status: "stopped" as const,
              }));
            }
            if (params?.portRange === null) currentRange = undefined;
            else if (params?.portRange) currentRange = params.portRange as { start: number; end: number };
            return {
              workspaceId: "ws-edit",
              portRange: currentRange,
              services: currentServices,
              stoppedServiceIds: [],
            };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel workspaceId="ws-edit" mode="detail" />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          // Edit existing service -> change name, leave long argv & multiline env untouched -> all preserved!
          const editBtn = container.findAll((el) => el.getAttribute("data-action") === "service-edit")[0];
          assert.ok(editBtn);
          await act(async () => {
            clickElement(editBtn);
            await flushMicrotasks();
          });
          const nameInput = document.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("name") === "name")[0];
          assert.ok(nameInput);
          await act(async () => {
            setReactInputValue(nameInput, "Docs Preview");
          });
          const form = document.body.findAll((el) => el.tagName === "FORM")[0];
          assert.ok(form);
          const formProps = reactProps(form);
          await act(async () => {
            (formProps.onSubmit as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
            await flushMicrotasks();
          });

          assert.equal(savedPayloads.length, 1);
          const savedList = savedPayloads[0]?.services as WorkspaceServiceSpec[];
          assert.equal(savedList[0]?.name, "Docs Preview");
          assert.deepEqual(savedList[0]?.command, currentServices[0]?.spec.command);
          assert.deepEqual(savedList[0]?.env, { MODE: "dev\nEXTRA=value" });
          assert.equal(savedList[0]?.["x-keep"], "preserved");

          // Verify zero legacy boundary pills and zero inline port-range save buttons
          assert.equal(
            container.findAll((el) => el.className.includes("spc-pill")).length,
            0,
            "WorkspaceServicesPanel must not render legacy boundary pills",
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "port-range-save").length,
            0,
            "WorkspaceServicesPanel must not render card-inline port-range save button",
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length,
            0,
            "Clean standalone WorkspaceServicesPanel must hide idle PageSaveBar (dirty-only default)",
          );

          // Save custom portRange via bottom PageSaveBar (single-click default) and then clear back to default
          const startInput = container.findAll((el) => el.getAttribute("name") === "portRangeStart")[0];
          const endInput = container.findAll((el) => el.getAttribute("name") === "portRangeEnd")[0];
          assert.ok(startInput && endInput);
          await act(async () => {
            setReactInputValue(startInput, "4300");
            setReactInputValue(endInput, "4399");
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length,
            1,
            "Dirty standalone WorkspaceServicesPanel must render exactly one bottom PageSaveBar",
          );
          const getSaveBarBtn = () => container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
          assert.ok(getSaveBarBtn());
          await act(async () => {
            clickElement(getSaveBarBtn()!);
            await flushMicrotasks();
          });
          assert.deepEqual(savedPayloads.at(-1), {
            workspaceId: "ws-edit",
            portRange: { start: 4300, end: 4399 },
          });

          // Clear both inputs back to empty -> bottom PageSaveBar submits portRange: null
          await act(async () => {
            setReactInputValue(startInput, "");
            setReactInputValue(endInput, "");
          });
          await act(async () => {
            clickElement(getSaveBarBtn()!);
            await flushMicrotasks();
          });
          assert.deepEqual(savedPayloads.at(-1), {
            workspaceId: "ws-edit",
            portRange: null,
          });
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

  it("supports controlled portRangeDraft + onPortRangeDraftChange without rendering standalone PageSaveBar", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const draftHistory: Array<{ start: string; end: string }> = [];
        const loadedRanges: Array<{ start: number; end: number } | undefined> = [];
        const dirtyHistory: boolean[] = [];
        let saveCalls = 0;

        const { bridge } = createTestBridge(async (method) => {
          if (method === "workspace.services.list") {
            return {
              workspaceId: "ws-ctrl",
              portRange: { start: 4400, end: 4499 },
              services: [],
              ports: [],
            };
          }
          if (method === "workspace.services.save") {
            saveCalls += 1;
            return { workspaceId: "ws-ctrl", services: [], stoppedServiceIds: [] };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel
                  workspaceId="ws-ctrl"
                  mode="detail"
                  portRangeDraft={{ start: "4400", end: "4499" }}
                  onPortRangeDraftChange={(next) => draftHistory.push(next)}
                  portRangeError="起始端口不得大于结束端口"
                  onPortRangeLoaded={(range) => loadedRanges.push(range)}
                  onDirtyChange={(dirty) => dirtyHistory.push(dirty)}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          assert.equal(
            container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length,
            0,
            "Controlled mode must hide standalone PageSaveBar so enclosing page owns the single bottom save bar",
          );
          assert.deepEqual(loadedRanges, [{ start: 4400, end: 4499 }]);
          assert.match(container.textContent, /起始端口不得大于结束端口/);

          const startInput = container.findAll((el) => el.getAttribute("name") === "portRangeStart")[0];
          assert.ok(startInput);
          assert.equal(startInput.value, "4400");
          await act(async () => {
            setReactInputValue(startInput, "4500");
            await flushMicrotasks();
          });
          assert.deepEqual(draftHistory, [{ start: "4500", end: "4499" }]);
          assert.equal(saveCalls, 0);
          assert.equal(dirtyHistory.at(-1), false, "Controlled port-range draft dirty is owned by parent");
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

  it("blocks full-array save when initial load fails and recovers cleanly after retry", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        let shouldFail = true;
        let saveCalls = 0;
        const { bridge } = createTestBridge(async (method) => {
          if (method === "workspace.services.list") {
            if (shouldFail) throw new Error("transient daemon timeout");
            return {
              workspaceId: "ws-retry",
              services: [
                {
                  spec: { id: "existing", name: "Existing", command: "node existing.mjs" },
                  status: "ready",
                  port: 4100,
                },
              ],
              ports: [],
            };
          }
          if (method === "workspace.services.save") {
            saveCalls += 1;
            return { workspaceId: "ws-retry", services: [], stoppedServiceIds: [] };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel workspaceId="ws-retry" mode="detail" />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          const addBtn = container.findAll((el) => el.getAttribute("data-action") === "services-add")[0];
          assert.ok(addBtn);
          assert.equal(addBtn.getAttribute("disabled"), "", "Add button must be disabled before valid snapshot");
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "services-empty-add").length,
            0,
            "Failed load must not render empty-state Add button",
          );
          const retryBtn = container.findAll((el) => el.getAttribute("data-action") === "services-retry")[0];
          assert.ok(retryBtn, "Failed load must offer Retry button");

          shouldFail = false;
          await act(async () => {
            clickElement(retryBtn);
            await flushMicrotasks();
          });

          assert.equal(saveCalls, 0);
          assert.equal(addBtn.getAttribute("disabled"), null, "Add button re-enables once snapshot loads");
          assert.match(container.textContent, /Existing/);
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

  it("handles throne.reconnected reload, cancels stale summary on unmount, renders constructor ID safely, and localizes exit error", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const summaries: WorkspaceServicesSummary[] = [];
        let listCount = 0;
        let resolvePendingList: ((value: unknown) => void) | null = null;
        let holdNextList = false;

        let currentSnapshot: WorkspaceServiceSnapshot = {
          spec: { id: "constructor", name: "Constructor Svc", command: "node svc.mjs" },
          status: "error",
          exitCode: 1,
          lastError: "Service exited with code 1.",
        };

        const { bridge, emit } = createTestBridge(async (method) => {
          if (method === "workspace.services.list") {
            listCount += 1;
            if (holdNextList) {
              holdNextList = false;
              return await new Promise((resolve) => {
                resolvePendingList = resolve;
              });
            }
            return {
              workspaceId: "ws-recon",
              portRange: { start: 4200, end: 4299 },
              services: [currentSnapshot],
              ports: [],
            };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel
                  workspaceId="ws-recon"
                  mode="detail"
                  onSummaryChange={(s) => summaries.push(s)}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          // Prototype-named service ID "constructor" renders cleanly and localizes exit error in zh-CN
          assert.match(container.textContent, /Constructor Svc/);
          assert.match(container.textContent, /服务异常退出（退出码 1）。/);
          assert.doesNotMatch(container.textContent, /Service exited with code 1\./);
          assert.equal(summaries.length, 1);

          // Dirty portRange survives throne.reconnected while service status refreshes
          const startInput = container.findAll((el) => el.getAttribute("name") === "portRangeStart")[0];
          assert.ok(startInput);
          await act(async () => {
            setReactInputValue(startInput, "4600");
            await flushMicrotasks();
          });

          currentSnapshot = {
            ...currentSnapshot,
            status: "ready",
            port: 4200,
            url: "http://127.0.0.1:4200",
            exitCode: undefined,
            lastError: undefined,
          };
          await act(async () => {
            emit("throne.reconnected", {});
            await flushMicrotasks();
          });
          assert.equal(listCount, 2);
          assert.equal(startInput.value, "4600");
          assert.equal(summaries.at(-1)?.readyCount, 1);

          // In-flight list resolving after unmount must NOT invoke onSummaryChange
          const countBeforeUnmount = summaries.length;
          holdNextList = true;
          await act(async () => {
            emit("throne.reconnected", {});
            await flushMicrotasks();
          });
          assert.ok(resolvePendingList);
          await act(async () => {
            root.unmount();
          });
          await act(async () => {
            resolvePendingList?.({
              workspaceId: "ws-recon",
              services: [],
              ports: [],
            });
            await flushMicrotasks();
          });
          assert.equal(summaries.length, countBeforeUnmount, "unmounted panel must ignore stale summary responses");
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

  it("isolates in-flight start and logs responses when workspaceId switches", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        let resolveStartA: ((value: unknown) => void) | null = null;
        let resolveLogsA: ((value: unknown) => void) | null = null;

        const { bridge } = createTestBridge(async (method, params) => {
          const ws = String(params?.workspaceId ?? "");
          if (method === "workspace.services.list") {
            return {
              workspaceId: ws,
              services: [
                {
                  spec: { id: "api", name: ws === "ws-a" ? "Alpha API" : "Beta API", command: `node ${ws}.mjs` },
                  status: "stopped",
                },
              ],
              ports: [],
            };
          }
          if (method === "workspace.services.start" && ws === "ws-a") {
            return await new Promise((resolve) => {
              resolveStartA = resolve;
            });
          }
          if (method === "workspace.services.logs") {
            if (ws === "ws-a") {
              return await new Promise((resolve) => {
                resolveLogsA = resolve;
              });
            }
            return {
              workspaceId: "ws-b",
              serviceId: "api",
              lines: [{ seq: 1, ts: "2026-12-13T10:00:00Z", stream: "stdout", text: "log-for-b" }],
              truncated: false,
              totalLines: 1,
            };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel workspaceId="ws-a" mode="detail" />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.match(container.textContent, /Alpha API/);

          // Trigger delayed start + delayed logs on ws-a
          const startBtnA = container.findAll((el) => el.getAttribute("data-action") === "service-start")[0];
          const logsBtnA = container.findAll((el) => el.getAttribute("data-action") === "service-logs")[0];
          assert.ok(startBtnA && logsBtnA);
          await act(async () => {
            clickElement(startBtnA);
            clickElement(logsBtnA);
            await flushMicrotasks();
          });
          assert.ok(resolveStartA && resolveLogsA);

          // Switch to ws-b and open ws-b logs
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceServicesPanel workspaceId="ws-b" mode="detail" />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.match(container.textContent, /Beta API/);
          const logsBtnB = container.findAll((el) => el.getAttribute("data-action") === "service-logs")[0];
          assert.ok(logsBtnB);
          await act(async () => {
            clickElement(logsBtnB);
            await flushMicrotasks();
          });
          assert.match(container.textContent, /log-for-b/);

          // Now release delayed ws-a responses -> must NOT clobber ws-b!
          await act(async () => {
            resolveStartA?.({
              service: { spec: { id: "api", name: "Alpha API", command: "node ws-a.mjs" }, status: "starting" },
            });
            resolveLogsA?.({
              workspaceId: "ws-a",
              serviceId: "api",
              lines: [{ seq: 1, ts: "2026-12-13T10:00:00Z", stream: "stdout", text: "log-for-a" }],
              truncated: false,
              totalLines: 1,
            });
            await flushMicrotasks();
          });
          assert.match(container.textContent, /Beta API/);
          assert.match(container.textContent, /log-for-b/);
          assert.doesNotMatch(container.textContent, /Alpha API/);
          assert.doesNotMatch(container.textContent, /log-for-a/);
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

describe("WorkspaceServicesPanel static CSS craft gates", () => {
  it("W17-D4-02: isServiceRestartRequired activates only on running/starting snapshots flagged restartRequired", () => {
    const baseSpec: WorkspaceServiceSpec = { id: "web", name: "Web", command: "pnpm dev" };
    assert.equal(isServiceRestartRequired({ spec: baseSpec, status: "ready", restartRequired: true }), true);
    assert.equal(isServiceRestartRequired({ spec: baseSpec, status: "starting", restartRequired: true }), true);
    assert.equal(isServiceRestartRequired({ spec: baseSpec, status: "stopped", restartRequired: true }), false);
    assert.equal(isServiceRestartRequired({ spec: baseSpec, status: "ready" }), false);
  });

  it("has zero hardcoded hex colors and zero transition: all", async () => {
    const css = await readFile(join(pkgRoot, "styles", "workspace-services.css"), "utf8");
    const hexMatches = css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
    assert.deepEqual(hexMatches, [], "workspace-services.css must have 0 hardcoded hex colors");
    assert.equal(/transition\s*:\s*all\b/i.test(css), false, "workspace-services.css must not use transition: all");
  });
});
