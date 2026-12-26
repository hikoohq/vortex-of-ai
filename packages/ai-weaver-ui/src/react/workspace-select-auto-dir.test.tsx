import * as assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  type DirectoryDialogOptions,
  type UiBridge,
  type UiPreferences,
  type WorkspaceInspectTargetsResult,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { PaperToastProvider } from "./paper-toast.js";
import { DefaultWorkspacesDirSettingRow, StandaloneSettingsPanel, formatDefaultWorkspacesDirError } from "./standalone-settings.js";
import {
  WorkspaceSelect,
  findWorkspaceByRootPath,
  type WorkspaceOption,
  type WorkspaceQuickCreateInput,
  type WorkspaceSelectHandle,
} from "./workspace-select.js";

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
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get nodeValue(): string { return this._text; }
  set nodeValue(val: string) { this._text = String(val ?? ""); }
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
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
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
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  value = "";
  disabled = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tag: string, ownerDocument: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
  }

  get className(): string { return this.attributes.get("class") ?? ""; }
  set className(val: string) { this.attributes.set("class", val); }
  get id(): string { return this.attributes.get("id") ?? ""; }
  set id(val: string) { this.attributes.set("id", String(val ?? "")); }
  get placeholder(): string { return this.attributes.get("placeholder") ?? ""; }
  set placeholder(val: string) { this.attributes.set("placeholder", String(val ?? "")); }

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
      preventDefault() { this.defaultPrevented = true; },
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

class FakeInputElement extends FakeElement {}
class FakeButtonElement extends FakeElement {}
class FakeIFrameElement extends FakeElement {}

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
    const lower = tag.toLowerCase();
    if (lower === "input") return new FakeInputElement(tag, this);
    if (lower === "button") return new FakeButtonElement(tag, this);
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement { return new FakeElement(tag, this, ns); }
  createTextNode(text: string): FakeNode { return new FakeNode(3, "#text", this, String(text)); }
  createComment(text: string): FakeNode { return new FakeNode(8, "#comment", this, String(text)); }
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
  getElementById(id: string): FakeElement | null {
    return this.documentElement.findAll((el) => el.id === id)[0] ?? null;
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
}

function pasteReactInput(el: FakeElement, text: string): boolean {
  let defaultPrevented = false;
  const props = reactProps(el);
  if (typeof props.onPaste === "function") {
    (props.onPaste as (event: unknown) => void)({
      target: el,
      currentTarget: el,
      clipboardData: { getData: (type: string) => (type === "text" || type === "text/plain" ? text : "") },
      preventDefault() { defaultPrevented = true; },
      stopPropagation() {},
    });
  }
  return defaultPrevented;
}

function blurElement(el: FakeElement): void {
  const props = reactProps(el);
  if (typeof props.onBlur === "function") {
    (props.onBlur as (event: unknown) => void)({ target: el, currentTarget: el });
    return;
  }
  el.dispatchEvent({ type: "blur", target: el });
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

function pressKey(el: FakeElement, key: string, extra: { isComposing?: boolean; keyCode?: number } = {}): void {
  let cur: FakeNode | null = el;
  const event = {
    key,
    keyCode: extra.keyCode ?? (key === "Enter" ? 13 : 0),
    nativeEvent: { isComposing: Boolean(extra.isComposing) },
    target: el,
    currentTarget: el,
    preventDefault() {},
    stopPropagation() {},
  };
  while (cur instanceof FakeElement) {
    const props = reactProps(cur);
    if (typeof props.onKeyDown === "function") {
      event.currentTarget = cur;
      (props.onKeyDown as (ev: unknown) => void)(event);
    }
    cur = cur.parentNode;
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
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
    "HTMLButtonElement",
    "SVGElement",
    "IS_REACT_ACT_ENVIRONMENT",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

  const document = new FakeDocument();
  const fakeWindow: Record<string, unknown> = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInputElement,
    HTMLTextAreaElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    HTMLButtonElement: FakeButtonElement,
    SVGElement: FakeElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  };
  document.defaultView = fakeWindow;

  g.window = fakeWindow;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeInputElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.HTMLButtonElement = FakeButtonElement;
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

function makeBridge(options: {
  homeDir?: string;
  platform?: string;
  initialPrefs?: Partial<UiPreferences>;
  onSetPreferences?: (patch: Partial<UiPreferences>, current: UiPreferences) => Promise<UiPreferences> | UiPreferences;
  onChooseDirectory?: (opts?: DirectoryDialogOptions) => Promise<string | null> | string | null;
} = {}) {
  let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, ...options.initialPrefs };
  const patches: Array<Partial<UiPreferences>> = [];
  const dialogCalls: Array<DirectoryDialogOptions | undefined> = [];
  const prefListeners = new Set<(next: UiPreferences) => void>();

  const bridge: UiBridge = {
    platform: options.platform ?? "darwin",
    homeDir: options.homeDir ?? "/Users/tester",
    nodeId: "local",
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      patches.push(patch);
      if (options.onSetPreferences) {
        prefs = await options.onSetPreferences(patch, prefs);
      } else {
        const next = { ...prefs, ...patch };
        if (Object.hasOwn(patch, "defaultWorkspacesDir") && !patch.defaultWorkspacesDir?.trim()) {
          delete next.defaultWorkspacesDir;
        }
        prefs = next;
      }
      for (const listener of prefListeners) listener(prefs);
      return prefs;
    },
    onPreferencesChange: (listener) => {
      prefListeners.add(listener);
      return () => prefListeners.delete(listener);
    },
    chooseDirectory: async (opts) => {
      dialogCalls.push(opts);
      return options.onChooseDirectory ? await options.onChooseDirectory(opts) : null;
    },
  };
  return { bridge, patches, dialogCalls, getPrefs: () => prefs };
}

describe("DefaultWorkspacesDirSettingRow", () => {
  it("formats validation reasons cleanly in both zh-CN and en without mixing locales", () => {
    const err = Object.assign(new Error("Protected folder"), {
      code: "INVALID_ARGUMENT",
      details: { code: "DEFAULT_WORKSPACES_DIR_INVALID", reason: "protected_path" },
    });
    const zhMsg = formatDefaultWorkspacesDirError(err, true);
    const enMsg = formatDefaultWorkspacesDirError(err, false);
    assert.match(zhMsg, /受保护路径/);
    assert.doesNotMatch(enMsg, /[\u4e00-\u9fff]/);
    assert.match(enMsg, /protected folder/i);
  });

  it("displays default ~/hikoo-workspaces, has 0 inline save buttons, drafts chosen directory, validates/saves/restores default via bottom PageSaveBar", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const { bridge, patches } = makeBridge({
          homeDir: "/Users/tester",
          onSetPreferences: (patch, current) => {
            if (patch.defaultWorkspacesDir?.includes(".hikoo")) {
              throw Object.assign(new Error("Protected"), {
                code: "INVALID_ARGUMENT",
                details: { code: "DEFAULT_WORKSPACES_DIR_INVALID", reason: "protected_path" },
              });
            }
            const next = { ...current, ...patch };
            if (Object.hasOwn(patch, "defaultWorkspacesDir") && !patch.defaultWorkspacesDir?.trim()) {
              delete next.defaultWorkspacesDir;
            }
            return next;
          },
          onChooseDirectory: () => "/Volumes/Work/hikoo-ws",
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <DefaultWorkspacesDirSettingRow />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          const badge = container.findAll((el) => el.hasAttribute("data-wsdir-mode"))[0]!;
          assert.equal(badge.getAttribute("data-wsdir-mode"), "default");
          assert.match(badge.textContent, /~\/hikoo-workspaces/);
          assert.ok(badge.className.includes("sp-tag"));

          const currentCode = container.findAll((el) => el.className.includes("sp-wsdir-current"))[0]!;
          assert.equal(currentCode.textContent, "/Users/tester/hikoo-workspaces");

          // UX Issue 1 + Wave A: zero inline save / reset buttons; clean state hides PageSaveBar (dirty-only default)
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "save-default-workspaces-dir").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "reset-default-workspaces-dir").length, 0);
          const getSaveBar = () => container.findAll((el) => el.getAttribute("data-page-save-bar") === "true")[0];
          assert.equal(getSaveBar(), undefined, "clean edit state must not render idle PageSaveBar");

          // Typing protected path reveals bottom PageSaveBar without immediate submit
          const dirInput = container.findAll((el) => el.id === "sp-setting-default-workspaces-dir")[0]!;
          await act(async () => {
            setReactInputValue(dirInput, "/Users/tester/.hikoo/workspaces");
          });
          const chooseBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("选择目录"))[0]!;
          await act(async () => {
            pressKey(chooseBtn, "Enter");
            pressKey(dirInput, "Enter");
            await flushMicrotasks();
          });
          assert.equal(patches.length, 0, "Enter must not bypass bottom PageSaveBar");
          assert.equal(getSaveBar()?.getAttribute("data-dirty"), "true");

          // Single-click save on PageSaveBar -> rejects protected path without clobbering config
          const pageSaveBtn = () => container.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
          await act(async () => {
            clickElement(pageSaveBtn());
            await flushMicrotasks();
          });

          assert.equal(container.findAll((el) => el.className.includes("sp-notice")).length, 0);
          const alertEl = document.body.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-toast"))[0];
          assert.ok(alertEl, "validation error toast must render");
          assert.match(alertEl.textContent, /受保护路径/);
          const barAlertEl = container.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-page-save-bar-error"))[0];
          assert.ok(barAlertEl, "PageSaveBar inline error alert must render");
          assert.match(barAlertEl.textContent, /受保护路径/);
          assert.equal(getSaveBar()?.getAttribute("data-has-error"), "true");
          assert.equal(currentCode.textContent, "/Users/tester/hikoo-workspaces");
          assert.equal(badge.getAttribute("data-wsdir-mode"), "default");

          // Pick a valid directory via chooseDirectory -> fills draft ONLY (0 immediate save!)
          const patchCountBeforePick = patches.length;
          await act(async () => {
            clickElement(chooseBtn);
            await flushMicrotasks();
          });
          assert.equal(patches.length, patchCountBeforePick, "onPick must fill draft instead of saving immediately");
          assert.equal(dirInput.value, "/Volumes/Work/hikoo-ws");
          assert.equal(getSaveBar()?.getAttribute("data-dirty"), "true");

          // Single-click save via bottom PageSaveBar -> persists custom path and hides clean bar
          await act(async () => {
            clickElement(pageSaveBtn());
            await flushMicrotasks();
          });
          assert.equal(currentCode.textContent, "/Volumes/Work/hikoo-ws");
          assert.equal(badge.getAttribute("data-wsdir-mode"), "custom");
          assert.equal(getSaveBar(), undefined);

          // Clear path and single-click save via bottom PageSaveBar -> restores system default
          await act(async () => {
            setReactInputValue(dirInput, "");
          });
          assert.equal(getSaveBar()?.getAttribute("data-dirty"), "true");
          await act(async () => {
            clickElement(pageSaveBtn());
            await flushMicrotasks();
          });

          assert.equal(patches.at(-1)?.defaultWorkspacesDir, "");
          assert.equal(currentCode.textContent, "/Users/tester/hikoo-workspaces");
          assert.equal(badge.getAttribute("data-wsdir-mode"), "default");

          // StandaloneSettingsPanel hides PageSaveBar while clean and reveals it when defaultWorkspacesDir becomes dirty
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <StandaloneSettingsPanel />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          const panelDirInput = container.findAll((el) => el.id === "sp-setting-default-workspaces-dir")[0]!;
          await act(async () => {
            setReactInputValue(panelDirInput, "/Volumes/Work/custom-ws");
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 1);
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <StandaloneSettingsPanel showDefaultWorkspacesDir={false} />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("WorkspaceSelect auto-prefill quick-create flow", () => {
  const EXISTING: WorkspaceOption[] = [
    {
      id: "alpha-app",
      name: "Alpha App",
      rootPath: "/private/var/folders/demo/hikoo-workspaces/alpha-app",
      hasGroup: false,
    },
    {
      id: "legacy-manual",
      name: "Legacy Manual",
      rootPath: "/private/var/folders/demo/legacy-manual",
      archived: true,
      hasGroup: false,
    },
  ];

  it("matches macOS /var and /private/var symlink aliases in findWorkspaceByRootPath (UX-2)", () => {
    assert.equal(
      findWorkspaceByRootPath(EXISTING, "/var/folders/demo/legacy-manual", "darwin")?.id,
      "legacy-manual",
    );
    assert.equal(
      findWorkspaceByRootPath(EXISTING, "/var/folders/demo/legacy-manual/")?.id,
      "legacy-manual",
    );
  });

  it("supports blank auto-dir preview, archived reuse detection, isolated-copy & Rule A convergence, and honest non-ASCII preview", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const createdInputs: WorkspaceQuickCreateInput[] = [];
        const pickQueue = [
          "/var/folders/demo/legacy-manual",
          "/Volumes/FastSSD/hikoo-custom",
        ];
        const { bridge, dialogCalls } = makeBridge({
          homeDir: "/var/folders/demo",
          platform: "darwin",
          onChooseDirectory: () => pickQueue.shift() ?? null,
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceSelect
                  options={EXISTING}
                  allWorkspaces={EXISTING}
                  value=""
                  onChange={() => {}}
                  onInspectTargets={async ({ paths }) => {
                    if (paths.includes("/var/folders/demo/monorepo") && paths.includes("/var/folders/demo/monorepo/sub")) {
                      return {
                        normalizedTargets: [
                          {
                            sourcePath: "/private/var/folders/demo/monorepo",
                            suggestedName: "monorepo",
                            isGitRepo: true,
                            relation: "monorepo-parent",
                          },
                          {
                            sourcePath: "/private/var/folders/demo/monorepo/sub",
                            suggestedName: "monorepo-sub",
                            isGitRepo: false,
                            relation: "nested-in-git-parent",
                            parentSourcePath: "/private/var/folders/demo/monorepo",
                            conflictNote: "该目录属于已选 Git 仓库。",
                          },
                        ],
                        warnings: [],
                        errors: [],
                      };
                    }
                    return {
                      normalizedTargets: paths.map((p) => ({
                        sourcePath: p.replace(/^\/var\//, "/private/var/"),
                        suggestedName: p.split("/").pop() || "repo",
                        isGitRepo: true,
                        relation: "standalone",
                      })),
                      warnings: [],
                      errors: [],
                    };
                  }}
                  onCreateWorkspace={async (input) => {
                    createdInputs.push(input);
                    return {
                      id: input.id ?? "ws-new",
                      name: input.name,
                      rootPath: input.rootPath ?? "/private/var/folders/demo/hikoo-workspaces/ws-new",
                    };
                  }}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          // Open inline quick-create card
          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });

          const nameInput = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          const previewCode = () => container.findAll((el) => el.hasAttribute("data-ws-storage-preview"))[0]!;
          assert.equal(previewCode().textContent, "/var/folders/demo/hikoo-workspaces/workspace");
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "auto").length, 1);

          // Typing colliding name auto-increments demoted storage preview to -2 across /var vs /private/var
          await act(async () => { setReactInputValue(nameInput, "Alpha App"); });
          assert.equal(previewCode().textContent, "/var/folders/demo/hikoo-workspaces/alpha-app-2");
          assert.equal(container.findAll((el) => el.className.includes("sp-wsselect-dup")).length, 0);

          // Choosing an already-registered archived directory detects reuse across /var vs /private/var
          const chooseTargetBtn = container.findAll((el) => el.getAttribute("data-action") === "choose-workspace-target")[0]!;
          await act(async () => {
            clickElement(chooseTargetBtn);
            await flushMicrotasks();
          });
          assert.equal(dialogCalls.length, 1);
          assert.equal(
            container.findAll((el) => el.className.split(/\s+/).includes("sp-wsselect-dup")).length,
            1,
          );

          // Remove the target -> back to blank workspace mode
          const removeBtn = container.findAll((el) => el.className.includes("sp-wstargets-remove"))[0]!;
          await act(async () => {
            clickElement(removeBtn);
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.className.split(/\s+/).includes("sp-wsselect-dup")).length, 0);
          assert.equal(previewCode().textContent, "/var/folders/demo/hikoo-workspaces/alpha-app-2");

          // Submitting blank ASCII draft sends the displayed & validated derived ID (consistency)
          const submitBtn1 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn1);
            await flushMicrotasks();
          });
          assert.equal(createdInputs.length, 1);
          assert.equal(createdInputs[0]?.name, "Alpha App");
          assert.equal(createdInputs[0]?.id, "alpha-app-2");
          assert.equal(Object.hasOwn(createdInputs[0]!, "rootPath"), false);
          assert.equal(Object.hasOwn(createdInputs[0]!, "targets"), false);

          // Re-open quick create: test Rule A nested overlap blocking + 1-click convergence + isolated-copy + storage override
          const quickBtn2 = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn2); });
          const targetInput = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addTargetBtn = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;

          await act(async () => { setReactInputValue(targetInput, "/var/folders/demo/monorepo"); });
          await act(async () => {
            clickElement(addTargetBtn);
            await flushMicrotasks();
          });
          await act(async () => { setReactInputValue(targetInput, "/var/folders/demo/monorepo/sub"); });
          await act(async () => {
            clickElement(addTargetBtn);
            await flushMicrotasks();
          });

          // Submit button must be disabled while Rule A overlap is unresolved
          const submitBtnOverlap = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          assert.equal(submitBtnOverlap.disabled, true);

          // Converge via "仅保留父仓库（推荐）"
          const keepParentBtn = container.findAll((el) => el.getAttribute("data-action") === "converge-keep-parent")[0]!;
          await act(async () => {
            clickElement(keepParentBtn);
            await flushMicrotasks();
          });

          // Override one-off storage location via "单独切换位置…"
          const changeStorageBtn = container.findAll((el) => el.getAttribute("data-action") === "change-workspace-storage")[0]!;
          await act(async () => {
            clickElement(changeStorageBtn);
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "custom").length, 1);

          const submitBtn2 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          assert.equal(submitBtn2.disabled, false);
          await act(async () => {
            clickElement(submitBtn2);
            await flushMicrotasks();
          });
          assert.equal(createdInputs.length, 2);
          assert.equal(createdInputs[1]?.name, "monorepo");
          assert.equal(createdInputs[1]?.targetMode, "isolated-copy");
          assert.deepEqual(createdInputs[1]?.targets, [{ sourcePath: "/var/folders/demo/monorepo" }]);
          assert.equal(createdInputs[1]?.storageParentDir, "/Volumes/FastSSD/hikoo-custom");

          // Re-open quick create: pure Chinese name derives a deterministic ws-xxxx ID matching preview and payload
          const quickBtn3 = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn3); });
          const nameInput3 = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          const idInput3 = container.findAll((el) => el.id.endsWith("-create-id"))[0]!;
          await act(async () => { setReactInputValue(nameInput3, "中文工作区"); });
          const derivedZhId = idInput3.value;
          assert.match(derivedZhId, /^ws-[a-z0-9]{4,}$/);
          assert.equal(previewCode().textContent, `/var/folders/demo/hikoo-workspaces/${derivedZhId}`);

          const submitBtn3 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          assert.equal(submitBtn3.disabled, false);
          await act(async () => {
            clickElement(submitBtn3);
            await flushMicrotasks();
          });
          assert.equal(createdInputs.length, 3);
          assert.equal(createdInputs[2]?.name, "中文工作区");
          assert.equal(createdInputs[2]?.id, derivedZhId);
          assert.equal(Object.hasOwn(createdInputs[2]!, "rootPath"), false);

          // Explicitly clearing the ID input switches to backend auto-dynamic preview (ws-<自动生成>) and omits id
          const quickBtn4 = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn4); });
          const nameInput4 = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          const idInput4 = container.findAll((el) => el.id.endsWith("-create-id"))[0]!;
          await act(async () => { setReactInputValue(nameInput4, "中文工作区"); });
          await act(async () => { setReactInputValue(idInput4, ""); });
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "auto-dynamic").length, 1);
          assert.equal(previewCode().textContent, "/var/folders/demo/hikoo-workspaces/ws-<自动生成>");
          const submitBtn4 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn4);
            await flushMicrotasks();
          });
          assert.equal(createdInputs.length, 4);
          assert.equal(createdInputs[3]?.name, "中文工作区");
          assert.equal(Object.hasOwn(createdInputs[3]!, "id"), false);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("shows cross-volume warning, 1-click same-volume switch, 0ms in-place mask, and multi-volume suggestions", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const inspectCalls: Array<{ paths: string[]; mode: string; storageParentDir?: string }> = [];
        let holdNextInspect: (() => void) | null = null;
        const { bridge } = makeBridge({
          homeDir: "/var/folders/demo",
          platform: "darwin",
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceSelect
                  options={EXISTING}
                  allWorkspaces={EXISTING}
                  value=""
                  onChange={() => {}}
                  onInspectTargets={async (input) => {
                    inspectCalls.push(input);
                    if (holdNextInspect) {
                      await new Promise<void>((resolve) => {
                        holdNextInspect = resolve;
                      });
                    }
                    const effectiveStorage = input.storageParentDir || "/var/folders/demo/hikoo-workspaces";
                    const isExternalStorage = effectiveStorage.startsWith("/Volumes/Projects");
                    const hasExt = input.paths.some((p) => p.startsWith("/Volumes/Projects"));
                    const hasSys = input.paths.some((p) => !p.startsWith("/Volumes/Projects"));
                    const normalizedTargets = input.paths.map((p) => {
                      const ext = p.startsWith("/Volumes/Projects");
                      const isCross =
                        input.mode === "isolated-copy" && ((ext && !isExternalStorage) || (!ext && isExternalStorage));
                      return {
                        sourcePath: p,
                        suggestedName: p.split("/").pop() || "repo",
                        isGitRepo: true,
                        relation: "standalone" as const,
                        ...(isCross ? { crossVolume: true } : {}),
                      };
                    });
                    const crossPaths = normalizedTargets.filter((r) => r.crossVolume).map((r) => r.sourcePath);
                    if (input.mode !== "isolated-copy" || crossPaths.length === 0) {
                      return { normalizedTargets, warnings: [], errors: [] };
                    }
                    const volumes = [];
                    if (hasExt) {
                      volumes.push({
                        volumeRoot: "/Volumes/Projects",
                        suggestedStorageParentDir: "/Volumes/Projects/hikoo-workspaces",
                        sourcePaths: input.paths.filter((p) => p.startsWith("/Volumes/Projects")),
                        matchesStorage: isExternalStorage,
                      });
                    }
                    if (hasSys) {
                      volumes.push({
                        volumeRoot: "/",
                        suggestedStorageParentDir: "/var/folders/demo/hikoo-workspaces",
                        sourcePaths: input.paths.filter((p) => !p.startsWith("/Volumes/Projects")),
                        matchesStorage: !isExternalStorage,
                      });
                    }
                    const primary = volumes.find((v) => !v.matchesStorage && v.suggestedStorageParentDir);
                    return {
                      normalizedTargets,
                      warnings: [],
                      errors: [],
                      crossVolume: {
                        storageParentDir: effectiveStorage,
                        crossVolumeSourcePaths: crossPaths,
                        multipleSourceVolumes: volumes.length > 1,
                        ...(primary?.suggestedStorageParentDir
                          ? { suggestedStorageParentDir: primary.suggestedStorageParentDir }
                          : {}),
                        volumes,
                      },
                    };
                  }}
                  onCreateWorkspace={async (input) => ({
                    id: input.id ?? "ws-xvol",
                    name: input.name,
                    rootPath: `${input.storageParentDir ?? "/var/folders/demo/hikoo-workspaces"}/ws-xvol`,
                  })}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          // Open quick-create and add an external-volume repository
          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });
          const targetInput = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;

          await act(async () => { setReactInputValue(targetInput, "/Volumes/Projects/ext-alpha"); });
          await act(async () => {
            clickElement(addBtn);
            await flushMicrotasks();
          });

          // Cross-volume callout & row badge appear, while Create stays enabled (non-blocking)
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 1);
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-target-cross-volume")).length, 1);
          const submitBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          assert.equal(submitBtn.disabled, false);

          // 1-click switch to suggested external storage dir triggers re-inspect and clears alert immediately
          const switchBtn = container.findAll((el) => el.getAttribute("data-action") === "switch-same-volume-storage")[0]!;
          assert.equal(switchBtn.getAttribute("data-target-storage"), "/Volumes/Projects/hikoo-workspaces");
          await act(async () => {
            clickElement(switchBtn);
            await flushMicrotasks();
          });
          assert.equal(inspectCalls.at(-1)?.storageParentDir, "/Volumes/Projects/hikoo-workspaces");
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 0);
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-target-cross-volume")).length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "custom").length, 1);

          // Add a system-volume source too -> multi-volume breakdown with 1-click reset back to default dir
          await act(async () => { setReactInputValue(targetInput, "/var/folders/demo/sys-gamma"); });
          await act(async () => {
            clickElement(addBtn);
            await flushMicrotasks();
          });
          const xvolBanner = container.findAll((el) => el.hasAttribute("data-ws-cross-volume"))[0]!;
          assert.equal(xvolBanner.getAttribute("data-multi-volume"), "true");
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume-row")).length, 2);

          // Clicking the system-volume button matching effectiveDefaultDir cleanly clears custom storage ("auto")
          const switchBackBtn = container.findAll(
            (el) => el.getAttribute("data-action") === "switch-same-volume-storage",
          )[0]!;
          assert.equal(switchBackBtn.getAttribute("data-target-storage"), "/var/folders/demo/hikoo-workspaces");
          await act(async () => {
            clickElement(switchBackBtn);
            await flushMicrotasks();
          });
          assert.equal(inspectCalls.at(-1)?.storageParentDir, undefined);
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "auto").length, 1);
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 1);

          // 006-B01: During in-flight re-inspect after removing external target, stale switch button is disabled
          holdNextInspect = () => {};
          const removeExtBtn = container.findAll((el) => el.className.includes("sp-wstargets-remove"))[0]!;
          await act(async () => {
            clickElement(removeExtBtn);
          });
          const staleSwitchBtn = container.findAll(
            (el) => el.getAttribute("data-action") === "switch-same-volume-storage",
          )[0];
          assert.equal(staleSwitchBtn?.disabled, true);
          const releaseRemove = holdNextInspect as (() => void) | null;
          holdNextInspect = null;
          await act(async () => {
            releaseRemove?.();
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 0);

          // Re-add external source, then verify 0ms immediate unmount when switching to in-place (006-B12)
          await act(async () => { setReactInputValue(targetInput, "/Volumes/Projects/ext-alpha"); });
          await act(async () => {
            clickElement(addBtn);
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 1);

          holdNextInspect = () => {};
          const inPlaceBtn = container.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0]!;
          await act(async () => {
            clickElement(inPlaceBtn);
          });
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 0);
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-target-cross-volume")).length, 0);
          // Stale-while-revalidate keeps existing row badges rendered without showing "正在检查…" flash
          assert.equal(container.findAll((el) => el.className.includes("sp-wstargets-status")).length, 0);
          assert.ok(container.findAll((el) => el.className.includes("sp-wstargets-badge")).length >= 2);
          const release = holdNextInspect as (() => void) | null;
          holdNextInspect = null;
          await act(async () => {
            release?.();
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.hasAttribute("data-ws-cross-volume")).length, 0);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // 006-B02: Closing quick-create cancels in-flight inspection so stale responses cannot overwrite the next card
      await withFakeDom(async ({ container }) => {
        const created: WorkspaceQuickCreateInput[] = [];
        let resolveCardA: ((res: WorkspaceInspectTargetsResult) => void) | null = null;
        const { bridge } = makeBridge({ homeDir: "/var/folders/demo", platform: "darwin" });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceSelect
                  options={EXISTING}
                  allWorkspaces={EXISTING}
                  value=""
                  onChange={() => {}}
                  onInspectTargets={async ({ paths }) => {
                    if (paths.includes("/Volumes/Projects/card-a-stale")) {
                      return await new Promise<WorkspaceInspectTargetsResult>((resolve) => {
                        resolveCardA = resolve;
                      });
                    }
                    return {
                      normalizedTargets: paths.map((p) => ({
                        sourcePath: p,
                        suggestedName: "card-b-fresh",
                        isGitRepo: true,
                        relation: "standalone" as const,
                      })),
                      warnings: [],
                      errors: [],
                    };
                  }}
                  onCreateWorkspace={async (input) => {
                    created.push(input);
                    return { id: input.id ?? "ws-b", name: input.name };
                  }}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          // Card A: add target (inspect stays in-flight), then cancel card A
          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });
          const inputA = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addA = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          await act(async () => { setReactInputValue(inputA, "/Volumes/Projects/card-a-stale"); });
          await act(async () => { clickElement(addA); });
          assert.ok(resolveCardA);
          const cancelA = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "取消")[0]!;
          await act(async () => { clickElement(cancelA); });

          // Card B: reopen, add fresh target, let B finish, then resolve stale card A promise
          await act(async () => { clickElement(quickBtn); });
          const inputB = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addB = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          await act(async () => { setReactInputValue(inputB, "/var/folders/demo/card-b-fresh"); });
          await act(async () => {
            clickElement(addB);
            await flushMicrotasks();
          });
          const nameB = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          await act(async () => { setReactInputValue(nameB, "Fresh Card B"); });

          // Now settle stale card A response -> must NOT touch card B's name/ID/inspection or submit payload
          const settleA = resolveCardA as ((res: WorkspaceInspectTargetsResult) => void) | null;
          await act(async () => {
            settleA?.({
              normalizedTargets: [
                {
                  sourcePath: "/Volumes/Projects/card-a-stale",
                  suggestedName: "card-a-stale",
                  isGitRepo: true,
                  relation: "standalone",
                },
              ],
              warnings: [],
              errors: [],
            });
            await flushMicrotasks();
          });
          assert.equal(nameB.value, "Fresh Card B");
          const submitB = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitB);
            await flushMicrotasks();
          });
          assert.equal(created.length, 1);
          assert.equal(created[0]?.name, "Fresh Card B");
          assert.deepEqual(created[0]?.targets, [{ sourcePath: "/var/folders/demo/card-b-fresh" }]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // Read-only source volume in EN locale renders honest hint with no switch button
      i18n.set("en");
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeBridge({
          homeDir: "/var/folders/demo",
          platform: "darwin",
          initialPrefs: { locale: "en" },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <WorkspaceSelect
                  options={EXISTING}
                  allWorkspaces={EXISTING}
                  value=""
                  onChange={() => {}}
                  onInspectTargets={async ({ paths }) => ({
                    normalizedTargets: paths.map((p) => ({
                      sourcePath: p,
                      suggestedName: "readonly-repo",
                      isGitRepo: true,
                      relation: "standalone" as const,
                      crossVolume: true,
                    })),
                    warnings: [],
                    errors: [],
                    crossVolume: {
                      storageParentDir: "/var/folders/demo/hikoo-workspaces",
                      crossVolumeSourcePaths: paths,
                      multipleSourceVolumes: false,
                      volumes: [
                        {
                          volumeRoot: "/Volumes/ReadOnlyDMG",
                          sourcePaths: paths,
                          matchesStorage: false,
                        },
                      ],
                    },
                  })}
                  onCreateWorkspace={async (input) => ({ id: input.id ?? "ws-ro", name: input.name })}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });
          const targetInput = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          await act(async () => { setReactInputValue(targetInput, "/Volumes/ReadOnlyDMG/repo"); });
          await act(async () => {
            clickElement(addBtn);
            await flushMicrotasks();
          });
          const xvol = container.findAll((el) => el.hasAttribute("data-ws-cross-volume"))[0]!;
          assert.match(xvol.textContent, /Copy-on-Write unavailable/);
          assert.match(xvol.textContent, /No writable same-volume parent folder/);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "switch-same-volume-storage").length, 0);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("F-12: pasting a target path without pressing Enter submits it after inspection and blocks invalid or failing paths", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "ws-f12-"));
    const realTargetDir = realpathSync(tmpBase);
    try {
      await withFakeDom(async ({ container, document }) => {
        const created: WorkspaceQuickCreateInput[] = [];
        const inspectedPaths: string[][] = [];
        const { bridge } = makeBridge({ homeDir: realTargetDir, platform: process.platform });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <WorkspaceSelect
                    options={EXISTING}
                    allWorkspaces={EXISTING}
                    value=""
                    onChange={() => {}}
                    onInspectTargets={async ({ paths }) => {
                      inspectedPaths.push([...paths]);
                      if (paths.some((p) => p.includes("missing-dir"))) {
                        return {
                          normalizedTargets: [],
                          warnings: [],
                          errors: [{ sourcePath: paths[0]!, code: "TARGET_NOT_FOUND", message: "目标目录不存在。" }],
                        };
                      }
                      return {
                        normalizedTargets: paths.map((p) => ({
                          sourcePath: p,
                          suggestedName: "pasted-repo",
                          isGitRepo: true,
                          relation: "standalone" as const,
                        })),
                        warnings: [],
                        errors: [],
                      };
                    }}
                    onCreateWorkspace={async (input) => {
                      created.push(input);
                      return { id: input.id ?? "ws-f12", name: input.name };
                    }}
                  />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });
          const targetInput = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const nameInput = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;

          // 1. Original bug: paste quoted real path without pressing Enter, enter name, click submit
          let prevented = false;
          await act(async () => {
            prevented = pasteReactInput(targetInput, `"${realTargetDir}/"`);
          });
          assert.equal(prevented, true, "WorkspaceTargetsEditor intercepts paste via preventDefault");
          await act(async () => { setReactInputValue(nameInput, "Pasted Workspace"); });
          const submitBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn);
            await flushMicrotasks();
          });
          assert.equal(created.length, 1);
          assert.deepEqual(created[0]?.targets, [{ sourcePath: `${realTargetDir}/` }]);
          assert.equal(inspectedPaths.length, 1);

          // 2. Anti-case: invalid relative path pasted without Enter blocks submit and focuses target input
          await act(async () => { clickElement(quickBtn); });
          const targetInput2 = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const nameInput2 = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          await act(async () => { pasteReactInput(targetInput2, "relative/repo"); });
          await act(async () => { setReactInputValue(nameInput2, "Invalid Pending"); });
          const submitBtn2 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn2);
            await flushMicrotasks();
          });
          assert.equal(created.length, 1, "invalid pending target must block workspace creation");
          assert.equal(document.activeElement, targetInput2, "invalid pending target must focus target input");

          // 3. Anti-case: pasted nonexistent path fails inspectTargets and blocks workspace creation
          await act(async () => { pasteReactInput(targetInput2, `${realTargetDir}/missing-dir`); });
          await act(async () => {
            clickElement(submitBtn2);
            await flushMicrotasks();
          });
          assert.equal(created.length, 1, "inspectTargets error on pasted target must block workspace creation");
          assert.equal(document.activeElement, targetInput2, "inspectTargets failure must focus target input");

          // 4. Anti-case: pasting a macOS isomorphic duplicate of an already-added path deduplicates cleanly on submit
          const cancelBtn2 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "取消")[0]!;
          await act(async () => { clickElement(cancelBtn2); });
          await act(async () => { clickElement(quickBtn); });
          const targetInput3 = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn3 = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          const nameInput3 = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          await act(async () => { setReactInputValue(targetInput3, "/private/var/tmp/dup-repo"); });
          await act(async () => {
            clickElement(addBtn3);
            await flushMicrotasks();
          });
          await act(async () => { pasteReactInput(targetInput3, '"/var/tmp/dup-repo/"'); });
          await act(async () => { setReactInputValue(nameInput3, "Deduped Workspace"); });
          const submitBtn3 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn3);
            await flushMicrotasks();
          });
          assert.equal(created.length, 2);
          assert.deepEqual(created[1]?.targets, [{ sourcePath: "/private/var/tmp/dup-repo" }]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("B13: registered directory + pending input validates pending path, never silently drops valid 2nd dir, and still reuses isomorphic duplicate", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "ws-b13-"));
    const secondDir = realpathSync(tmpBase);
    try {
      await withFakeDom(async ({ container, document }) => {
        const created: WorkspaceQuickCreateInput[] = [];
        const inspectedPaths: string[][] = [];
        const selectedIds: string[] = [];
        const actionRef: { current: WorkspaceSelectHandle | null } = { current: null };
        const { bridge } = makeBridge({ homeDir: secondDir, platform: "darwin" });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <WorkspaceSelect
                    options={EXISTING}
                    allWorkspaces={EXISTING}
                    value=""
                    onChange={(id) => { selectedIds.push(id); }}
                    actionRef={actionRef}
                    onInspectTargets={async ({ paths }) => {
                      inspectedPaths.push([...paths]);
                      return {
                        normalizedTargets: paths.map((p) => ({
                          sourcePath: p,
                          suggestedName: "multi-repo",
                          isGitRepo: true,
                          relation: "standalone" as const,
                        })),
                        warnings: [],
                        errors: [],
                      };
                    }}
                    onCreateWorkspace={async (input) => {
                      created.push(input);
                      return { id: input.id ?? "ws-b13-multi", name: input.name };
                    }}
                  />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });
          const targetInput = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;

          // Step 1: Add already-registered selectable workspace alpha-app
          await act(async () => { setReactInputValue(targetInput, EXISTING[0]!.rootPath!); });
          await act(async () => {
            clickElement(addBtn);
            await flushMicrotasks();
          });

          // Case A (Original B13 bug): Paste invalid relative path without Enter -> parent form submit must block, NOT reuse alpha-app
          await act(async () => { pasteReactInput(targetInput, "relative/repo"); });
          let validationErr: string | null = null;
          let committed: string | null = "unexpected";
          await act(async () => {
            validationErr = actionRef.current!.validatePendingCreate();
            committed = await actionRef.current!.commitPendingCreate();
            await flushMicrotasks();
          });
          assert.ok(validationErr, "invalid pending path after registered dir must fail validatePendingCreate");
          assert.equal(committed, null, "invalid pending path must block commitPendingCreate instead of reusing alpha-app");
          assert.equal(selectedIds.length, 0, "must NOT silently select alpha-app when pending path is invalid");
          assert.equal(document.activeElement, targetInput, "invalid pending path must focus target input");

          // Case B (Valid 2nd distinct dir): Paste valid 2nd directory without Enter -> becomes 2-target create, NOT alpha-app reuse
          await act(async () => { pasteReactInput(targetInput, secondDir); });
          const nameInput = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          assert.ok(nameInput, "name input must be visible when effective targets exceed single registered dir");
          await act(async () => { setReactInputValue(nameInput, "Alpha Plus Beta"); });
          await act(async () => {
            validationErr = actionRef.current!.validatePendingCreate();
            committed = await actionRef.current!.commitPendingCreate();
            await flushMicrotasks();
          });
          assert.equal(validationErr, null, "valid 2nd pending directory + name should pass validation");
          assert.equal(committed, "alpha-plus-beta", "must create new 2-target workspace instead of reusing alpha-app");
          assert.notEqual(committed, "alpha-app");
          assert.equal(created.length, 1);
          assert.deepEqual(created[0]?.targets, [
            { sourcePath: EXISTING[0]!.rootPath! },
            { sourcePath: secondDir },
          ]);
          assert.deepEqual(inspectedPaths[inspectedPaths.length - 1], [EXISTING[0]!.rootPath!, secondDir]);

          // Case C (Isomorphic duplicate of registered dir): Add alpha-app, paste /var alias with trailing slash -> reuses alpha-app
          await act(async () => { clickElement(quickBtn); });
          const targetInput2 = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn2 = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          await act(async () => { setReactInputValue(targetInput2, EXISTING[0]!.rootPath!); });
          await act(async () => {
            clickElement(addBtn2);
            await flushMicrotasks();
          });
          await act(async () => {
            pasteReactInput(targetInput2, '"/var/folders/demo/hikoo-workspaces/alpha-app/"');
          });
          await act(async () => {
            validationErr = actionRef.current!.validatePendingCreate();
            committed = await actionRef.current!.commitPendingCreate();
            await flushMicrotasks();
          });
          assert.equal(validationErr, null, "isomorphic duplicate of registered dir must pass validation");
          assert.equal(committed, "alpha-app", "isomorphic duplicate of registered dir must cleanly reuse alpha-app");
          assert.equal(selectedIds[selectedIds.length - 1], "alpha-app");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("resets targetMode to isolated-copy and preserves storageParentDir when removing last in-place target before pasting a new directory", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "ws-target-reset-"));
    const realBase = realpathSync(tmpBase);
    const dirA = join(realBase, "repo-a");
    const dirB = join(realBase, "repo-b");
    const customStorage = join(realBase, "managed-storage");
    try {
      await withFakeDom(async ({ container }) => {
        const created: WorkspaceQuickCreateInput[] = [];
        const inspectCalls: Array<{ paths: string[]; mode: string; storageParentDir?: string }> = [];
        const { bridge } = makeBridge({
          homeDir: realBase,
          platform: process.platform,
          onChooseDirectory: () => customStorage,
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <WorkspaceSelect
                    options={EXISTING}
                    allWorkspaces={EXISTING}
                    value=""
                    onChange={() => {}}
                    onInspectTargets={async (input) => {
                      inspectCalls.push({ ...input, paths: [...input.paths] });
                      return {
                        normalizedTargets: input.paths.map((p) => ({
                          sourcePath: p,
                          suggestedName: p.split("/").pop() || "repo",
                          isGitRepo: true,
                          relation: "standalone" as const,
                        })),
                        warnings: [],
                        errors: [],
                      };
                    }}
                    onCreateWorkspace={async (input) => {
                      created.push(input);
                      return { id: input.id ?? "ws-reset-test", name: input.name };
                    }}
                  />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          // Open quick-create, set custom storageParentDir, add dirA, and switch to in-place
          const quickBtn = container.findAll((el) => el.className.includes("sp-wsselect-quick-btn"))[0]!;
          await act(async () => { clickElement(quickBtn); });
          const changeStorageBtn = container.findAll((el) => el.getAttribute("data-action") === "change-workspace-storage")[0]!;
          await act(async () => {
            clickElement(changeStorageBtn);
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "custom").length, 1);

          const targetInput = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          await act(async () => { setReactInputValue(targetInput, dirA); });
          await act(async () => {
            clickElement(addBtn);
            await flushMicrotasks();
          });
          const inPlaceBtn = container.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0]!;
          await act(async () => {
            clickElement(inPlaceBtn);
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "in-place").length, 1);

          // Remove the last target dirA -> mode must reset to isolated-copy while keeping customStorage
          const removeBtn = container.findAll((el) => el.className.includes("sp-wstargets-remove"))[0]!;
          await act(async () => {
            clickElement(removeBtn);
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-root-mode") === "custom").length, 1);

          // Paste dirB without pressing Enter and submit directly -> must NOT inherit stale in-place mode
          await act(async () => { pasteReactInput(targetInput, dirB); });
          const nameInput = container.findAll((el) => el.id.endsWith("-create-name"))[0]!;
          await act(async () => { setReactInputValue(nameInput, "Repo B Isolated"); });
          const submitBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn);
            await flushMicrotasks();
          });

          assert.equal(inspectCalls.at(-1)?.mode, "isolated-copy");
          assert.equal(inspectCalls.at(-1)?.storageParentDir, customStorage);
          assert.equal(created.length, 1);
          assert.equal(created[0]?.targetMode, "isolated-copy");
          assert.equal(created[0]?.storageParentDir, customStorage);
          assert.deepEqual(created[0]?.targets, [{ sourcePath: dirB }]);

          // Explicit add of dirB followed by explicit selection of in-place still submits in-place
          await act(async () => { clickElement(quickBtn); });
          const targetInput2 = container.findAll((el) => el.id.endsWith("-create-targets"))[0]!;
          const addBtn2 = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0]!;
          await act(async () => { setReactInputValue(targetInput2, dirB); });
          await act(async () => {
            clickElement(addBtn2);
            await flushMicrotasks();
          });
          const inPlaceBtn2 = container.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0]!;
          await act(async () => {
            clickElement(inPlaceBtn2);
            await flushMicrotasks();
          });
          const submitBtn2 = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并选中"))[0]!;
          await act(async () => {
            clickElement(submitBtn2);
            await flushMicrotasks();
          });
          assert.equal(created.length, 2);
          assert.equal(created[1]?.targetMode, "in-place");
          assert.equal(created[1]?.storageParentDir, undefined);
          assert.deepEqual(created[1]?.targets, [{ sourcePath: dirB }]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
