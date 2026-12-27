import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  type TerminalAppsResult,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { type MessageBundle } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";

interface LoadedDockModule {
  TerminalDock: ComponentType<{
    mode: "overlay" | "fallback";
    resolvedTheme: "day" | "night";
    controlledOpen?: boolean;
    onRequestClose?: () => void;
    onSummaryChange?: (summary: { open: boolean; runningCount: number; tuiCount: number; embeddedSupported?: boolean }) => void;
  }>;
  shouldTerminalDockDismissOnEscape: (
    event: {
      key: string;
      defaultPrevented: boolean;
      isComposing: boolean;
      keyCode: number;
      altKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      target: unknown;
    },
    shellEl: { querySelector(selector: string): unknown } | null,
    activeElement?: unknown,
  ) => boolean;
  useSkyChrome: (input: Record<string, unknown>) => void;
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

let loadedPromise: Promise<LoadedDockModule> | undefined;

function loadDockModule(): Promise<LoadedDockModule> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    const tmpFile = join(here, `.tmp-terminal-dock-ui-${process.pid}-${randomUUID()}.mjs`);
    try {
      await build({
        stdin: {
          contents: 'export * from "./TerminalDock.tsx";\nexport * from "./skyChrome.tsx";\nexport * from "./i18n.ts";\n',
          resolveDir: uiSrcDir,
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        platform: "node",
        target: "es2022",
        jsx: "automatic",
        external: [
          "react",
          "react-dom",
          "react-dom/client",
          "react/jsx-runtime",
          "@hikoo-core/ai-law-contracts",
          "@hikoo-core/ai-weaver-ui",
          "@hikoo-core/ai-weaver-ui/react",
        ],
        plugins: [
          {
            name: "stub-xterm-and-bundle-terminal",
            setup(b) {
              b.onResolve({ filter: /^@xterm\// }, () => ({ path: "xterm", namespace: "stub" }));
              b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/terminal$/ }, () => ({
                path: join(pkgRoot, "..", "ai-weaver-ui", "dist", "terminal", "index.js"),
              }));
              b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
                contents: `
                  export class Terminal {
                    constructor(opts = {}) { this.options = opts; this.cols = 80; this.rows = 24; }
                    loadAddon() {}
                    open() {}
                    attachCustomKeyEventHandler() {}
                    onData() { return { dispose() {} }; }
                    write(_data, cb) { cb?.(); }
                    reset() {}
                    clear() {}
                    focus() {}
                    hasSelection() { return false; }
                    getSelection() { return ""; }
                    clearSelection() {}
                    paste() {}
                    dispose() {}
                  }
                  export class FitAddon {
                    fit() {}
                    proposeDimensions() { return { cols: 80, rows: 24 }; }
                    dispose() {}
                  }
                  export class WebLinksAddon {
                    dispose() {}
                  }
                `,
                loader: "js",
              }));
            },
          },
        ],
        outfile: tmpFile,
      });
      const mod = (await import(pathToFileURL(tmpFile).href)) as LoadedDockModule;
      mod.registerSkyI18n();
      return mod;
    } finally {
      await rm(tmpFile, { force: true });
    }
  })();
  return loadedPromise;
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

  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get nodeValue(): string { return this._text; }
  set nodeValue(val: string) { this._text = String(val ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8
      ? this._text
      : this.childNodes.map((child) => child.textContent).join("");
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
  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attrs = new Map<string, string>();
  style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => {} };
  dataset: Record<string, string> = {};
  disabled = false;
  title = "";

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }

  get id(): string { return this.attrs.get("id") ?? ""; }
  set id(val: string) { this.attrs.set("id", String(val ?? "")); }
  get className(): string { return this.attrs.get("class") ?? ""; }
  set className(val: string) { this.attrs.set("class", String(val ?? "")); }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (cls: string) => tokens().includes(cls),
      add: (...cls: string[]) => {
        const set = new Set(tokens());
        for (const c of cls) set.add(c);
        this.className = [...set].join(" ");
      },
      remove: (...cls: string[]) => {
        const drop = new Set(cls);
        this.className = tokens().filter((t) => !drop.has(t)).join(" ");
      },
      toggle: (cls: string, force?: boolean) => {
        const has = tokens().includes(cls);
        const want = force ?? !has;
        if (want && !has) this.className = [...tokens(), cls].join(" ");
        else if (!want && has) this.className = tokens().filter((t) => t !== cls).join(" ");
        return want;
      },
    };
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "disabled") this.disabled = true;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  addEventListener(): void {}
  removeEventListener(): void {}

  findAll(predicate: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) out.push(child);
        child.findAll(predicate, out);
      }
    }
    return out;
  }
}

class FakeIFrameElement extends FakeElement {
  constructor(ownerDocument: FakeDocument) {
    super("iframe", ownerDocument);
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: unknown;

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    return tag.toLowerCase() === "iframe" ? new FakeIFrameElement(this) : new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement { return new FakeElement(tag, this, ns); }
  createTextNode(text: string): FakeNode { return new FakeNode(3, "#text", this, String(text)); }
  createComment(text: string): FakeNode { return new FakeNode(8, "#comment", this, String(text)); }
  getElementById(id: string): FakeElement | null {
    return this.body.findAll((el) => el.id === id)[0] ?? null;
  }
  querySelector(): FakeElement | null { return null; }
  addEventListener(): void {}
  removeEventListener(): void {}
}

async function withFakeDom<T>(fn: (ctx: { document: FakeDocument; container: FakeElement }) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "SVGElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) {
    if (key in g) saved.set(key, g[key]);
  }
  const document = new FakeDocument();
  const fakeWindow = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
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

function getReactProps(el: FakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe("TerminalDock Windows honest degradation", () => {
  it("never calls terminal.open on Windows and opens external terminal in one click", async () => {
    const { TerminalDock } = await loadDockModule();
    await withFakeDom(async ({ document, container }) => {
      const coreMethods: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let appsResponse: TerminalAppsResult = {
        apps: [
          { id: "windows-terminal", name: "Windows Terminal", launchable: true },
          { id: "powershell", name: "PowerShell", launchable: true },
        ],
        defaultApp: "windows-terminal",
        embeddedSupported: false,
      };
      const bridge: UiBridge = {
        nodeId: "local",
        platform: "win32",
        homeDir: "C:\\Users\\demo",
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "throne.call") {
            const coreMethod = String(params?.method ?? "");
            const coreParams = params?.params as Record<string, unknown> | undefined;
            coreMethods.push({ method: coreMethod, params: coreParams });
            if (coreMethod === "locations.terminalApps") return appsResponse as T;
            if (coreMethod === "terminal.openExternal") return { opened: true, mode: "external" } as T;
            if (coreMethod === "terminal.open") throw new Error("terminal.open must never be invoked on Windows");
          }
          return {} as T;
        },
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
        onPreferencesChange: () => () => {},
      };

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: createElement(
              PaperToastProvider,
              null,
              createElement(TerminalDock, { mode: "overlay", resolvedTheme: "day", controlledOpen: true }),
            ),
          }),
        );
      });
      await act(async () => { await flushMicrotasks(); });

      assert.equal(coreMethods.some((c) => c.method === "terminal.open"), false);
      assert.match(document.body.textContent, /当前环境无法启用内置终端/);
      assert.equal(
        document.body.findAll((el) => el.className.includes("sky-term-unsupported-hide")).length,
        0,
        "body must not duplicate the header hide button",
      );
      const openBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "dock-open-external",
      )[0];
      assert.ok(openBtn && !openBtn.disabled);
      assert.match(openBtn.textContent, /在 Windows Terminal 中打开/);

      const onClick = getReactProps(openBtn)?.onClick as (() => void) | undefined;
      assert.ok(onClick);
      await act(async () => {
        onClick();
        await flushMicrotasks();
      });
      const extCall = coreMethods.find((c) => c.method === "terminal.openExternal");
      assert.deepEqual(extCall, { method: "terminal.openExternal", params: { cwd: "C:\\Users\\demo" } });
      assert.match(document.body.textContent, /已在外部终端（Windows Terminal）打开/);
      assert.equal(
        container.findAll((el) => el.className.includes("sky-term-unsupported-status")).length,
        0,
        "external open receipt must surface via Toast without inserting a DOM paragraph",
      );

      // Works even when bridge.homeDir is absent (falls back to daemon homedir via {})
      coreMethods.length = 0;
      const bridgeNoHome: UiBridge = { ...bridge, homeDir: undefined };
      await act(async () => { root.unmount(); });
      const rootNoHome = createRoot(container as unknown as Element);
      await act(async () => {
        rootNoHome.render(
          createElement(UiBridgeProvider, {
            bridge: bridgeNoHome,
            scrollbars: "native",
            children: createElement(TerminalDock, { mode: "overlay", resolvedTheme: "day", controlledOpen: true }),
          }),
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const noHomeBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "dock-open-external",
      )[0];
      assert.ok(noHomeBtn && !noHomeBtn.disabled, "primary external button must stay enabled without bridge.homeDir");
      const noHomeClick = getReactProps(noHomeBtn)?.onClick as (() => void) | undefined;
      assert.ok(noHomeClick);
      await act(async () => {
        noHomeClick();
        await flushMicrotasks();
      });
      assert.deepEqual(coreMethods.find((c) => c.method === "terminal.openExternal"), {
        method: "terminal.openExternal",
        params: {},
      });
      await act(async () => { rootNoHome.unmount(); });

      // Re-mount with zero launchable external terminals -> CTA disabled + honest guidance
      appsResponse = { apps: [], defaultApp: null, embeddedSupported: false };
      const root2 = createRoot(container as unknown as Element);
      await act(async () => {
        root2.render(
          createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: createElement(TerminalDock, { mode: "overlay", resolvedTheme: "day", controlledOpen: true }),
          }),
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const disabledBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "dock-open-external",
      )[0];
      assert.equal(disabledBtn?.disabled, true);
      assert.match(document.body.textContent, /未检测到可用的 Windows Terminal 或 PowerShell/);
      await act(async () => { root2.unmount(); });
    });
  });

  it("mounts embedded TerminalPanel on ConPTY-capable Windows and reports embeddedSupported=true in summary", async () => {
    const { TerminalDock } = await loadDockModule();
    await withFakeDom(async ({ document, container }) => {
      const coreMethods: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const summaries: Array<{ open: boolean; runningCount: number; tuiCount: number; embeddedSupported?: boolean }> = [];
      const winSession = {
        terminalId: "win-conpty-shell-1",
        kind: "shell" as const,
        title: "PowerShell",
        cwd: "C:\\Users\\demo",
        cols: 80,
        rows: 24,
        status: "running" as const,
        createdAt: "2026-12-26T00:00:00.000Z",
      };
      const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
      let liveSessions: Array<typeof winSession> = [];
      let replayText = "";
      let replaySeq = 0;
      const bridge: UiBridge = {
        nodeId: "local",
        platform: "win32",
        homeDir: "C:\\Users\\demo",
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "throne.call") {
            const coreMethod = String(params?.method ?? "");
            const coreParams = params?.params as Record<string, unknown> | undefined;
            coreMethods.push({ method: coreMethod, params: coreParams });
            if (coreMethod === "locations.terminalApps") {
              return {
                apps: [
                  { id: "windows-terminal", name: "Windows Terminal", launchable: true },
                  { id: "powershell", name: "PowerShell", launchable: true },
                ],
                defaultApp: "windows-terminal",
                embeddedSupported: true,
              } as T;
            }
            if (coreMethod === "terminal.list") return { sessions: liveSessions } as T;
            if (coreMethod === "terminal.open") {
              liveSessions = [winSession];
              return { session: winSession } as T;
            }
            if (coreMethod === "terminal.attach") {
              return { session: winSession, replay: replayText, seq: replaySeq, attachId: `att-${replaySeq}` } as T;
            }
            if (coreMethod === "terminal.resize" || coreMethod === "terminal.ack") {
              return { ok: true } as T;
            }
          }
          return {} as T;
        },
        onEvent: (name, cb) => {
          const set = eventListeners.get(name) ?? new Set();
          set.add(cb);
          eventListeners.set(name, set);
          return () => { set.delete(cb); };
        },
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
        onPreferencesChange: () => () => {},
      };

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: createElement(
              PaperToastProvider,
              null,
              createElement(TerminalDock, {
                mode: "overlay",
                resolvedTheme: "day",
                controlledOpen: true,
                onSummaryChange: (summary) => { summaries.push(summary); },
              }),
            ),
          }),
        );
      });
      await act(async () => { await flushMicrotasks(12); });

      assert.equal(coreMethods.some((c) => c.method === "terminal.open"), true, "ConPTY-enabled Windows must open embedded shell");
      assert.equal(
        document.body.findAll((el) => el.className.includes("sky-term-unsupported")).length,
        0,
        "ConPTY-enabled Windows must not render unsupported external-only panel",
      );
      assert.equal(summaries.at(-1)?.embeddedSupported, true);
      assert.equal(summaries.at(-1)?.runningCount, 1);

      // Addendum Rev 4: mid-session ConPTY degradation preserves live TerminalPanel and routes new "+" launch externally
      let failNextOpen = true;
      let degradedCaps = false;
      const origInvoke = bridge.invoke;
      bridge.invoke = async <T,>(method: string, params?: Record<string, unknown>) => {
        if (method === "throne.call") {
          const coreMethod = String(params?.method ?? "");
          if (coreMethod === "terminal.open" && failNextOpen) {
            degradedCaps = true;
            throw { code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED", conptyDegraded: true } };
          }
          if (coreMethod === "locations.terminalApps" && degradedCaps) {
            return {
              apps: [{ id: "windows-terminal", name: "Windows Terminal", launchable: true }],
              defaultApp: "windows-terminal",
              embeddedSupported: false,
            } as T;
          }
          if (coreMethod === "terminal.openExternal") {
            coreMethods.push({ method: coreMethod, params: params?.params as Record<string, unknown> | undefined });
            return { opened: true, mode: "external" } as T;
          }
        }
        return origInvoke(method, params);
      };
      const newBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.className.includes("sp-term-add-btn"),
      )[0];
      assert.ok(newBtn, "expected + new terminal button inside TerminalPanel");
      await act(async () => {
        (getReactProps(newBtn)?.onClick as (() => void) | undefined)?.();
        await flushMicrotasks(10);
      });
      assert.equal(
        document.body.findAll((el) => el.className.includes("sky-term-unsupported")).length,
        0,
        "Rev 4: live embedded session must remain visible after mid-session ConPTY degradation",
      );
      assert.equal(summaries.at(-1)?.embeddedSupported, false);
      assert.equal(summaries.at(-1)?.runningCount, 1);
      // Clicking + again now routes directly to external terminal
      failNextOpen = false;
      await act(async () => {
        (getReactProps(newBtn)?.onClick as (() => void) | undefined)?.();
        await flushMicrotasks(10);
      });
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.openExternal"),
        true,
        "Rev 4: new terminal action after degradation must route to terminal.openExternal",
      );

      // BULL-04 regression: after partial degradation, hiding dock -> receiving output while hidden -> reopening & reconnecting
      // must still run terminal.list + re-attach + replay on original terminalId with ZERO new terminal.open calls.
      const renderDock = (controlledOpen: boolean) =>
        createElement(UiBridgeProvider, {
          bridge,
          scrollbars: "native",
          children: createElement(
            PaperToastProvider,
            null,
            createElement(TerminalDock, {
              mode: "overlay",
              resolvedTheme: "day",
              controlledOpen,
              onSummaryChange: (summary) => { summaries.push(summary); },
            }),
          ),
        });

      await act(async () => {
        root.render(renderDock(false));
        await flushMicrotasks(8);
      });
      // Output arrives while hidden (ignored by UI while closed, persisted on server replay)
      replayText = "hidden-output-line\r\n";
      replaySeq = 2;
      for (const cb of eventListeners.get("terminal.data") ?? []) {
        cb({ terminalId: winSession.terminalId, seq: 2, data: replayText });
      }
      coreMethods.length = 0;

      // Reopen dock while embeddedSupported is false
      await act(async () => {
        root.render(renderDock(true));
        await flushMicrotasks(12);
      });
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.list"),
        true,
        "BULL-04: reopening degraded dock must still discover existing sessions via terminal.list",
      );
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.attach" && c.params?.terminalId === winSession.terminalId),
        true,
        "BULL-04: reopening degraded dock must re-attach existing session for replay & resize",
      );
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.open"),
        false,
        "BULL-04: reopening degraded dock must issue zero terminal.open calls",
      );
      assert.equal(
        document.body.findAll((el) => el.className.includes("sky-term-unsupported")).length,
        0,
        "BULL-04: live session panel must stay mounted on reopen",
      );

      // Simulate daemon reconnect while degraded
      coreMethods.length = 0;
      replaySeq = 3;
      replayText = "post-reconnect-output\r\n";
      await act(async () => {
        for (const cb of eventListeners.get("throne.reconnected") ?? []) cb({});
        await flushMicrotasks(12);
      });
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.list"),
        true,
        "BULL-04: throne.reconnected while degraded must still call terminal.list",
      );
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.attach" && c.params?.terminalId === winSession.terminalId),
        true,
        "BULL-04: throne.reconnected while degraded must re-attach existing session",
      );
      assert.equal(
        coreMethods.some((c) => c.method === "terminal.open"),
        false,
        "BULL-04: throne.reconnected while degraded must issue zero terminal.open calls",
      );

      await act(async () => { root.unmount(); });
    });
  });

  it("skyChrome terminal button follows terminalSummary.embeddedSupported instead of hardcoding win32", async () => {
    const { useSkyChrome } = await loadDockModule();
    await withFakeDom(async ({ document, container }) => {
      const termBtn = document.createElement("button");
      termBtn.id = "btn-sky-terminal";
      document.body.appendChild(termBtn);
      const winBridge: UiBridge = {
        nodeId: "local",
        platform: "win32",
        invoke: async <T,>() => ({} as T),
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
        onPreferencesChange: () => () => {},
      };
      function ChromeHarness({ embeddedSupported }: { embeddedSupported: boolean }) {
        useSkyChrome({
          activePageId: "catalog",
          activePageRef: { current: "catalog" },
          tools: [],
          toolsRef: { current: [] },
          locale: "zh-CN",
          resolvedTheme: "day",
          windowFrame: "book",
          windowFrameRef: { current: "book" },
          bridge: winBridge,
          setPreferences: async () => DEFAULT_UI_PREFERENCES,
          terminalSummary: { open: false, runningCount: 0, tuiCount: 0, embeddedSupported },
          onError: () => {},
        });
        return null;
      }
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(ChromeHarness, { embeddedSupported: true }));
      });
      assert.match(termBtn.getAttribute("aria-label") ?? "", /内嵌终端/);
      await act(async () => {
        root.render(createElement(ChromeHarness, { embeddedSupported: false }));
      });
      assert.match(termBtn.getAttribute("aria-label") ?? "", /外部终端/);
      await act(async () => { root.unmount(); });
    });
  });

  it("terminal-dock.css keeps zero hex colors, zero transition:all, and dual reduced-motion rules", async () => {
    const css = (await readFile(join(uiSrcDir, "terminal-dock.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false);
    assert.equal(/transition\s*:\s*all\b/i.test(css), false);
    assert.equal(css.includes("prefers-reduced-motion"), true);
    assert.equal(css.includes(':root[data-sp-reduced-motion="true"]'), true);
  });

  it("M-01: leaves Escape for active xterm input while preserving confirm dialog and header dismissal", async () => {
    const { shouldTerminalDockDismissOnEscape } = await loadDockModule();
    const baseEvent = {
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      keyCode: 27,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };
    const noDialogShell = { querySelector: () => null };
    const withDialogShell = { querySelector: () => ({}) };
    const activeTermTextarea = {
      closest: (sel: string) => (sel === '.sp-term-slot[data-active="true"]' ? {} : null),
    };
    const headerButton = { closest: () => null };

    assert.equal(
      shouldTerminalDockDismissOnEscape({ ...baseEvent, target: activeTermTextarea }, noDialogShell),
      false,
    );
    assert.equal(
      shouldTerminalDockDismissOnEscape({ ...baseEvent, target: headerButton }, withDialogShell),
      false,
    );
    assert.equal(
      shouldTerminalDockDismissOnEscape({ ...baseEvent, target: headerButton }, noDialogShell),
      true,
    );
  });
});
