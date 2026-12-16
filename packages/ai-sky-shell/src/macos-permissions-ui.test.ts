import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_UI_PREFERENCES, type UiBridge, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { i18n, type MessageBundle } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import type { MacosPermissionsStatus } from "./macos-permissions.js";

interface LoadedUiModule {
  MacosPermissionsRow: ComponentType<{ active: boolean }>;
  MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS: number;
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

let loadedPromise: Promise<LoadedUiModule> | undefined;

function loadUiModule(): Promise<LoadedUiModule> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    const tmpFile = join(here, `.tmp-macos-perm-ui-${process.pid}-${randomUUID()}.mjs`);
    try {
      await build({
        stdin: {
          contents: 'export * from "./MacosPermissionsRow.tsx";\nexport * from "./i18n.ts";\n',
          resolveDir: uiSrcDir,
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        platform: "node",
        target: "es2022",
        jsx: "automatic",
        packages: "external",
        outfile: tmpFile,
      });
      const mod = (await import(pathToFileURL(tmpFile).href)) as LoadedUiModule;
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
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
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
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  disabled = false;
  style = {
    setProperty() {},
    removeProperty() {},
    getPropertyValue() { return ""; },
  };
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get className(): string { return this.attributes.get("class") ?? ""; }
  set className(val: string) { this.attributes.set("class", val); }
  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === "disabled") this.disabled = true;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: { type: string }): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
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
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: Record<string, unknown> | null = null;
  lang = "zh-CN";
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
  createElementNS(ns: string, tag: string): FakeElement { return new FakeElement(tag, this, ns); }
  createTextNode(text: string): FakeNode { return new FakeNode(3, "#text", this, String(text)); }
  createComment(text: string): FakeNode { return new FakeNode(8, "#comment", this, String(text)); }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
}

interface FakeDomEnv {
  document: FakeDocument;
  container: FakeElement;
  dispatchWindowEvent: (type: string) => void;
  windowListenerCount: (type: string) => number;
}

async function withFakeDom<T>(fn: (env: FakeDomEnv) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "SVGElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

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
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      winListeners.get(type)?.delete(listener);
    },
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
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
    return await fn({
      document,
      container,
      dispatchWindowEvent: (type: string) => {
        for (const listener of [...(winListeners.get(type) ?? [])]) listener({ type });
      },
      windowListenerCount: (type: string) => winListeners.get(type)?.size ?? 0,
    });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function getReactProps(el: FakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function clickButton(btn: FakeElement): Promise<void> {
  assert.equal(btn.disabled, false, `expected button "${btn.textContent}" to be enabled`);
  const onClick = getReactProps(btn)?.onClick as
    | ((event: { preventDefault: () => void; stopPropagation: () => void }) => void)
    | undefined;
  assert.ok(onClick, `expected onClick handler on button "${btn.textContent}"`);
  await act(async () => {
    onClick({ preventDefault() {}, stopPropagation() {} });
    await flushMicrotasks();
  });
}

function makeStatus(overrides: Partial<MacosPermissionsStatus> = {}): MacosPermissionsStatus {
  const supported = overrides.supported ?? true;
  return {
    platform: supported ? "darwin" : "linux",
    supported,
    accessibility: supported ? { detectable: true, granted: false } : { detectable: false, granted: null },
    automation: {
      detectable: false,
      granted: null,
      reason: supported ? "macos-no-static-enumeration" : "unsupported-platform",
    },
    checkedAt: "2026-12-10T07:00:00.000Z",
    ...overrides,
  };
}

function makeBridge({
  platform = "darwin",
  locale = "zh-CN",
  invoke,
}: {
  platform?: NodeJS.Platform;
  locale?: string;
  invoke: UiBridge["invoke"];
}): UiBridge {
  let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale };
  return {
    platform,
    nodeId: "local",
    invoke,
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      prefs = { ...prefs, ...patch };
      return prefs;
    },
    onPreferencesChange: () => () => {},
  };
}

function renderRow(
  bridge: UiBridge,
  Row: ComponentType<{ active: boolean }>,
  active: boolean,
) {
  return createElement(UiBridgeProvider, {
    bridge,
    scrollbars: "native",
    children: createElement(PaperToastProvider, null, createElement(Row, { active })),
  });
}

describe("MacosPermissionsRow UI behavior", () => {
  it("renders ungranted & granted accessibility states, honest automation info badge, buttons, and toast error notices", async () => {
    const { MacosPermissionsRow } = await loadUiModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
        let nextStatus = makeStatus({ accessibility: { detectable: true, granted: false } });
        let failNextOpen = false;

        const bridge = makeBridge({
          platform: "darwin",
          locale: "zh-CN",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            calls.push({ method, params });
            if (method === "shell.macosPermissions.status") return nextStatus as T;
            if (method === "shell.macosPermissions.open") {
              if (failNextOpen) throw new Error("System Settings unavailable");
              return { opened: true, supported: true, pane: params?.pane } as T;
            }
            throw new Error(`Unexpected invoke: ${method}`);
          },
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(renderRow(bridge, MacosPermissionsRow, true));
            await flushMicrotasks();
          });

          assert.deepEqual(calls, [{ method: "shell.macosPermissions.status", params: { prompt: false } }]);

          const text = container.textContent;
          for (const app of ["Cursor", "Windsurf", "Kiro", "Zed", "WorkBuddy", "TRAE", "8 款"]) {
            assert.ok(text.includes(app), `expected guide copy to mention ${app}`);
          }
          assert.match(text, /全局指挥官桌面控制/);
          assert.match(text, /选中旧的 Hikoo 条目点击「−」移除/);

          const axItem = container.findAll((el) => el.getAttribute("data-macos-permission") === "accessibility")[0];
          const autoItem = container.findAll((el) => el.getAttribute("data-macos-permission") === "automation")[0];
          assert.ok(axItem && autoItem);

          const axLive = axItem.findAll((el) => el.getAttribute("role") === "status" && el.getAttribute("aria-live") === "polite")[0];
          assert.ok(axLive, "accessibility status badge should be announced via polite status region");
          const axBadge = axItem.findAll((el) => el.className.includes("sp-status"))[0];
          const autoBadge = autoItem.findAll((el) => el.className.includes("sp-status"))[0];
          assert.equal(axBadge?.getAttribute("data-tone"), "waiting");
          assert.equal(axBadge?.textContent, "未授权");
          assert.equal(autoBadge?.getAttribute("data-tone"), "info", "automation must never show a fake green ok badge");
          assert.doesNotMatch(autoItem.textContent, /已授权状态|已开启/);
          assert.match(autoItem.textContent, /不会伪造「已授权」状态/);

          const openAxBtn = container.findAll((el) => el.getAttribute("data-action") === "open-macos-accessibility")[0];
          const promptBtn = container.findAll((el) => el.getAttribute("data-action") === "prompt-macos-accessibility")[0];
          const recheckBtn = container.findAll((el) => el.getAttribute("data-action") === "recheck-macos-permissions")[0];
          const openAutoBtn = container.findAll((el) => el.getAttribute("data-action") === "open-macos-automation")[0];
          assert.ok(openAxBtn && promptBtn && recheckBtn && openAutoBtn);
          assert.ok(openAxBtn.className.includes("sp-button--primary"), "ungranted open button should be primary");
          assert.ok(!openAutoBtn.className.includes("sp-button--quiet"), "automation open button should be bordered default");

          await clickButton(openAxBtn);
          await clickButton(openAutoBtn);
          assert.deepEqual(calls.slice(1), [
            { method: "shell.macosPermissions.open", params: { pane: "accessibility" } },
            { method: "shell.macosPermissions.open", params: { pane: "automation" } },
          ]);

          // Explicit prompt button sends prompt: true and transitions to granted state.
          nextStatus = makeStatus({ accessibility: { detectable: true, granted: true } });
          await clickButton(promptBtn);
          assert.deepEqual(calls.at(-1), { method: "shell.macosPermissions.status", params: { prompt: true } });

          const grantedBadge = axItem.findAll((el) => el.className.includes("sp-status"))[0];
          assert.equal(grantedBadge?.getAttribute("data-tone"), "ok");
          assert.equal(grantedBadge?.textContent, "已授权");
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "prompt-macos-accessibility").length,
            0,
            "prompt button should hide once accessibility is granted",
          );
          assert.ok(
            !openAxBtn.className.includes("sp-button--primary") && !openAxBtn.className.includes("sp-button--quiet"),
            "granted open button should demote to bordered default",
          );

          // Manual recheck always sends prompt: false.
          await clickButton(recheckBtn);
          assert.deepEqual(calls.at(-1), { method: "shell.macosPermissions.status", params: { prompt: false } });

          // Open failure surfaces a floating error toast without inserting an inline notice.
          failNextOpen = true;
          await clickButton(openAutoBtn);
          const alert = document.body.findAll((el) => el.getAttribute("role") === "alert")[0];
          assert.ok(alert, "expected error toast when open fails");
          assert.match(alert.textContent, /System Settings unavailable/);
          assert.equal(
            container.findAll((el) => el.className.includes("sp-notice")).length,
            0,
            "open failure must not insert a jitter-causing inline notice",
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("hides completely on non-macOS (supported: false) and registers no focus listener", async () => {
    const { MacosPermissionsRow } = await loadUiModule();
    await withFakeDom(async ({ container, windowListenerCount }) => {
      let statusCalls = 0;
      const bridge = makeBridge({
        platform: "linux",
        invoke: async <T,>(method: string): Promise<T> => {
          assert.equal(method, "shell.macosPermissions.status");
          statusCalls += 1;
          return makeStatus({ supported: false, platform: "linux" }) as T;
        },
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(renderRow(bridge, MacosPermissionsRow, true));
          await flushMicrotasks();
        });
        assert.equal(statusCalls, 1);
        assert.equal(container.findAll((el) => el.getAttribute("data-setting-row") === "macosPermissions").length, 0);
        assert.equal(windowListenerCount("focus"), 0);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("debounces rapid window focus events, prevents concurrent re-entry, and cleans up on deactivate/unmount", async () => {
    const { MacosPermissionsRow, MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS } = await loadUiModule();
    assert.ok(
      MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS >= 250 && MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS <= 400,
      "debounce interval must stay within 250-400ms",
    );
    await withFakeDom(async ({ container, dispatchWindowEvent, windowListenerCount }) => {
      const calls: Array<Record<string, unknown> | undefined> = [];
      let resolveInFlight: ((value: MacosPermissionsStatus) => void) | null = null;
      let holdNext = false;

      const bridge = makeBridge({
        platform: "darwin",
        invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
          assert.equal(method, "shell.macosPermissions.status");
          calls.push(params);
          if (holdNext) {
            holdNext = false;
            return (await new Promise<MacosPermissionsStatus>((resolve) => {
              resolveInFlight = resolve;
            })) as T;
          }
          return makeStatus({
            accessibility: { detectable: true, granted: calls.length >= 2 },
          }) as T;
        },
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(renderRow(bridge, MacosPermissionsRow, true));
          await flushMicrotasks();
        });
        assert.equal(calls.length, 1);
        assert.equal(windowListenerCount("focus"), 1);

        // Rapid burst of focus events collapses into a single silent status({ prompt: false }) call.
        await act(async () => {
          dispatchWindowEvent("focus");
          dispatchWindowEvent("focus");
          dispatchWindowEvent("focus");
          await delay(MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS + 60);
          await flushMicrotasks();
        });
        assert.equal(calls.length, 2, "burst focus events should coalesce into 1 refresh");
        assert.deepEqual(calls[1], { prompt: false });

        // In-flight guard prevents concurrent duplicate focus refresh.
        holdNext = true;
        await act(async () => {
          dispatchWindowEvent("focus");
          await delay(MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS + 60);
          await flushMicrotasks();
        });
        assert.equal(calls.length, 3);
        assert.ok(resolveInFlight, "expected 3rd refresh to be held in flight");

        await act(async () => {
          dispatchWindowEvent("focus");
          await delay(MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS + 60);
          await flushMicrotasks();
        });
        assert.equal(calls.length, 3, "in-flight guard must block overlapping silent focus refresh");

        await act(async () => {
          resolveInFlight!(makeStatus({ accessibility: { detectable: true, granted: true } }));
          await flushMicrotasks();
        });

        // Deactivating tab removes listener and cancels any pending debounce timer.
        await act(async () => {
          dispatchWindowEvent("focus");
          root.render(renderRow(bridge, MacosPermissionsRow, false));
          await flushMicrotasks();
        });
        assert.equal(windowListenerCount("focus"), 0, "focus listener must detach when tab is inactive");
        await act(async () => {
          await delay(MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS + 60);
          await flushMicrotasks();
        });
        assert.equal(calls.length, 3, "pending debounce timer must be cleared when tab becomes inactive");
      } finally {
        await act(async () => { root.unmount(); });
      }
      assert.equal(windowListenerCount("focus"), 0, "focus listener must be cleared after unmount");
    });
  });

  it("keeps retry enabled after initial status failure even when opening settings succeeds (M1 regression)", async () => {
    const { MacosPermissionsRow } = await loadUiModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container, windowListenerCount }) => {
        let statusAttempt = 0;
        const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
        const bridge = makeBridge({
          platform: "darwin",
          locale: "zh-CN",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            calls.push({ method, params });
            if (method === "shell.macosPermissions.status") {
              statusAttempt += 1;
              if (statusAttempt === 1) throw new Error("Initial status check failed");
              if (statusAttempt === 2) return null as unknown as T;
              return makeStatus({ accessibility: { detectable: true, granted: true } }) as T;
            }
            if (method === "shell.macosPermissions.open") {
              return { opened: true, supported: true, pane: params?.pane } as T;
            }
            throw new Error(`Unexpected invoke: ${method}`);
          },
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(renderRow(bridge, MacosPermissionsRow, true));
            await flushMicrotasks();
          });

          const axItem = container.findAll((el) => el.getAttribute("data-macos-permission") === "accessibility")[0];
          const recheckBtn = container.findAll((el) => el.getAttribute("data-action") === "recheck-macos-permissions")[0];
          const openAutoBtn = container.findAll((el) => el.getAttribute("data-action") === "open-macos-automation")[0];
          assert.ok(axItem && recheckBtn && openAutoBtn);
          assert.equal(axItem.findAll((el) => el.className.includes("sp-status"))[0]?.textContent, "暂不可检测");
          assert.equal(recheckBtn.disabled, false);
          assert.equal(windowListenerCount("focus"), 0);

          // Opening settings after initial failure must NOT flip the card back to "Checking…" or lock retry.
          await clickButton(openAutoBtn);
          const badgeAfterOpen = axItem.findAll((el) => el.className.includes("sp-status"))[0];
          assert.equal(badgeAfterOpen?.getAttribute("data-tone"), "idle");
          assert.equal(badgeAfterOpen?.textContent, "暂不可检测");
          assert.equal(recheckBtn.disabled, false, "recheck button must remain enabled after opening settings");
          assert.equal(openAutoBtn.disabled, false);

          // Invalid non-object response must also stay in recoverable error state (never stuck checking).
          await clickButton(recheckBtn);
          assert.equal(axItem.findAll((el) => el.className.includes("sp-status"))[0]?.textContent, "暂不可检测");
          assert.equal(recheckBtn.disabled, false);

          // Next retry succeeds, recovers to Granted, clears error notice, and attaches focus listener.
          await clickButton(recheckBtn);
          const recoveredBadge = axItem.findAll((el) => el.className.includes("sp-status"))[0];
          assert.equal(recoveredBadge?.getAttribute("data-tone"), "ok");
          assert.equal(recoveredBadge?.textContent, "已授权");
          assert.equal(container.findAll((el) => el.getAttribute("role") === "alert").length, 0);
          assert.equal(windowListenerCount("focus"), 1);
          assert.deepEqual(calls.map((c) => c.method), [
            "shell.macosPermissions.status",
            "shell.macosPermissions.open",
            "shell.macosPermissions.status",
            "shell.macosPermissions.status",
          ]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("supports complete zh-CN and en i18n bundles and contains zero setInterval polling", async () => {
    const { MacosPermissionsRow, SKY_MESSAGES } = await loadUiModule();
    const expectedKeys = [
      "sky.settings.macosPermTitle",
      "sky.settings.macosPermDesc",
      "sky.settings.macosPermAxTitle",
      "sky.settings.macosPermAxDesc",
      "sky.settings.macosPermAxGranted",
      "sky.settings.macosPermAxNotGranted",
      "sky.settings.macosPermAxUnavailable",
      "sky.settings.macosPermChecking",
      "sky.settings.macosPermAxOpen",
      "sky.settings.macosPermAxPrompt",
      "sky.settings.macosPermRecheck",
      "sky.settings.macosPermAutoTitle",
      "sky.settings.macosPermAutoBadge",
      "sky.settings.macosPermAutoDesc",
      "sky.settings.macosPermAutoOpen",
      "sky.settings.macosPermTroubleshoot",
    ];
    for (const key of expectedKeys) {
      const entry = SKY_MESSAGES[key];
      assert.ok(entry && typeof entry["zh-CN"] === "string" && entry["zh-CN"].trim(), `missing zh-CN for ${key}`);
      assert.ok(entry && typeof entry.en === "string" && entry.en.trim(), `missing en for ${key}`);
    }

    const source = await readFile(join(uiSrcDir, "MacosPermissionsRow.tsx"), "utf8");
    assert.doesNotMatch(source, /\bsetInterval\b/, "MacosPermissionsRow.tsx must never poll with setInterval");

    const prevLocale = i18n.get();
    i18n.set("en");
    try {
      await withFakeDom(async ({ container }) => {
        const bridge = makeBridge({
          platform: "darwin",
          locale: "en",
          invoke: async <T,>(): Promise<T> =>
            makeStatus({ accessibility: { detectable: true, granted: false } }) as T,
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(renderRow(bridge, MacosPermissionsRow, true));
            await flushMicrotasks();
          });
          const text = container.textContent;
          assert.match(text, /macOS Desktop Permissions/);
          assert.match(text, /Not granted/);
          assert.match(text, /Open Accessibility Settings/);
          assert.match(text, /Prompt System Dialog/);
          assert.match(text, /Re-check/);
          assert.match(text, /Per-app system prompt/);
          assert.match(text, /Open Automation Settings/);
          assert.doesNotMatch(text, /[\u4e00-\u9fff]/, "English view must not leak untranslated Chinese characters");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
