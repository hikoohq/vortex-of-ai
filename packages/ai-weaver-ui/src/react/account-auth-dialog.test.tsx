import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  VortexError,
  type AdapterCapabilitySummary,
  type HarnessAccountAuthStatusResult,
  type HarnessAuthStartResult,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { AccountAuthDialog } from "./account-auth-dialog.js";
import { Button } from "./controls.js";
import { MarketCatalogList } from "./market-catalog-list.js";
import { MarketInstallPanel } from "./market-install-panel.js";
import { MarketPanel } from "./market-panel.js";
import { PaperToastProvider } from "./paper-toast.js";
import type { MarketInstaller, MarketPackage, MarketPin, MarketPreview } from "./market-preview-model.js";
import { UiBridgeProvider } from "./bridge.js";
import type { HarnessAdapterSummary, HarnessEntry } from "./harness-manager.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import { HarnessBaseDetail } from "./identity-workbench/HarnessBaseDetail.js";
import { IdentityDerivedDetail } from "./identity-workbench/IdentityDerivedDetail.js";
import { IdentityToolPicker } from "./identity-workbench/IdentityToolPicker.js";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  IdentityQuickLaunchDialog,
  readRememberedLaunchMode,
  recordRememberedLaunchMode,
  type IdentityQuickLaunchResult,
} from "./identity-quick-launch-dialog.js";
import { QuickDeriveIdentityDialog } from "./quick-derive-identity-dialog.js";
import { IdentityWorkbench } from "./identity-workbench/IdentityWorkbench.js";
import { DefaultTerminalSettingRow } from "./standalone-settings.js";
import {
  buildIdentityFullDocument,
  buildIdentityInheritanceTree,
  createDraftFromIdentity,
  identityIssueTone,
  isIdentityPendingSetup,
  normalizeWorkbenchItem,
  type IdentityDraft,
  type IdentityToolSelection,
  type IdentityToolSummary,
  type IdentityWorkbenchItem,
} from "./identity-workbench/model.js";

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
  get lastChild(): FakeNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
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
  get nodeValue(): string { return this._text; }
  set nodeValue(val: string) { this._text = String(val ?? ""); }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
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
  namespaceURI: string;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = {
    setProperty(name: string, val: string) {
      this[name] = val;
    },
    removeProperty(name: string) {
      delete this[name];
      return "";
    },
  };
  className = "";
  disabled = false;
  readOnly = false;
  value = "";
  checked = false;
  tabIndex = 0;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName: string, ownerDocument: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (cls: string) => tokens().includes(cls),
      add: (...cls: string[]) => {
        const set = new Set(tokens());
        for (const item of cls) if (item) set.add(item);
        this.className = Array.from(set).join(" ");
      },
      remove: (...cls: string[]) => {
        const drop = new Set(cls);
        this.className = tokens().filter((item) => !drop.has(item)).join(" ");
      },
      toggle: (cls: string, force?: boolean) => {
        const has = tokens().includes(cls);
        const next = force ?? !has;
        if (next && !has) this.className = [...tokens(), cls].join(" ");
        if (!next && has) this.className = tokens().filter((item) => item !== cls).join(" ");
        return next;
      },
    };
  }

  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === "class") this.className = str;
    if (name === "disabled") this.disabled = true;
    if (name === "readonly") this.readOnly = true;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "class") this.className = "";
    if (name === "disabled") this.disabled = false;
    if (name === "readonly") this.readOnly = false;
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
  focus(): void { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur(): void { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 200, bottom: 32, width: 200, height: 32, x: 0, y: 0, toJSON: () => ({}) };
  }
  matches(selector: string): boolean {
    return selector.split(",").some((raw) => {
      const part = raw.trim();
      if (!part) return false;
      const attrEq = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(part);
      if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
      const attrOnly = /^\[([^\]]+)\]$/.exec(part);
      if (attrOnly) return this.hasAttribute(attrOnly[1]);
      if (part.startsWith(".")) return this.classList.contains(part.slice(1));
      return this.tagName === part.toUpperCase();
    });
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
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
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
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
  querySelector(selector: string): FakeElement | null { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector: string): FakeElement[] { return this.documentElement.querySelectorAll(selector); }
}

function getReactProps(el: FakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function clickButton(btn: FakeElement): Promise<void> {
  const props = getReactProps(btn);
  const onClick = props?.onClick as ((event: { preventDefault: () => void; stopPropagation: () => void }) => void) | undefined;
  assert.ok(onClick, `expected onClick handler on button "${btn.textContent}"`);
  await act(async () => {
    onClick({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

async function withFakeDom<T>(fn: (env: { document: FakeDocument; container: FakeElement }) => Promise<T>): Promise<T> {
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
  const storageMap = new Map<string, string>();
  const fakeWindow: Record<string, unknown> = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
      clear: () => { storageMap.clear(); },
    },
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
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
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

const DEFAULT_PREFS: UiPreferences = { locale: "zh-CN", theme: "day", density: "compact", motion: "system" };

function createMockBridge(invokeImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bridge: UiBridge = {
    nodeId: "local",
    platform: "darwin",
    invoke: <T,>(method: string, params?: Record<string, unknown>) => invokeImpl(method, params) as Promise<T>,
    onEvent: (topic, listener) => {
      let set = listeners.get(topic);
      if (!set) { set = new Set(); listeners.set(topic, set); }
      set.add(listener);
      return () => { set?.delete(listener); };
    },
    getPreferences: async () => DEFAULT_PREFS,
    setPreferences: async (patch) => ({ ...DEFAULT_PREFS, ...patch }),
    onPreferencesChange: () => () => {},
  };
  const emit = (topic: string, payload: unknown) => {
    for (const listener of listeners.get(topic) ?? []) listener(payload);
  };
  return { bridge, emit };
}

describe("AccountAuthDialog P0-11 status-read resilience & MarketInstallPanel error formatting (#5 W5-A)", () => {
  it("preserves pending flow and shows Refresh Status instead of LOGIN_FAILED when auth.status fails", async () => {
    await withFakeDom(async ({ document, container }) => {
      let statusCallCount = 0;
      let authenticatedCount = 0;
      let closedCount = 0;

      const { bridge, emit } = createMockBridge(async (method) => {
        if (method === "harnessAccounts.auth.start") {
          const res: HarnessAuthStartResult = {
            flowId: "flow-1",
            kind: "device-code",
            userCode: "ABCD-1234",
            verificationUri: "https://example.test/device",
          };
          return res;
        }
        if (method === "harnessAccounts.auth.status") {
          statusCallCount += 1;
          if (statusCallCount <= 2) {
            throw new VortexError("INTERNAL", "fetch failed");
          }
          const ok: HarnessAccountAuthStatusResult = {
            accountId: "acc-1",
            targetId: "codex-cli",
            supported: true,
            state: "logged-in",
            accountLabel: "alice@example.com",
          };
          return ok;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <AccountAuthDialog
                open
                targetId="codex-cli"
                targetName="Codex"
                account={{ id: "acc-1", label: "主力 Plus", lastAuthState: "logged-out" }}
                onClose={() => { closedCount += 1; }}
                onAuthenticated={() => { authenticatedCount += 1; }}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await Promise.resolve(); });

      // Pending flow should display the one-time device code.
      assert.match(document.body.textContent, /ABCD-1234/);

      // Emit a non-terminal auth-changed event; status RPC rejects -> must NOT clear flow or show LOGIN_FAILED.
      await act(async () => {
        emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
          action: "auth-changed",
          accountId: "acc-1",
          targetId: "codex-cli",
          state: "unknown",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      const afterFirstFail = document.body.textContent;
      assert.equal(statusCallCount, 1);
      assert.match(afterFirstFail, /ABCD-1234/, "device code flow must remain intact");
      assert.match(afterFirstFail, /暂时没能查到最新登录状态/);
      assert.doesNotMatch(afterFirstFail, /登录失败/);
      assert.doesNotMatch(afterFirstFail, /重试登录/);

      // Clicking 「刷新状态」 when RPC still fails keeps the flow open.
      const refreshBtn1 = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("刷新状态"))[0];
      assert.ok(refreshBtn1, "Refresh Status button must be rendered for non-terminal flow after read failure");
      await clickButton(refreshBtn1);
      assert.equal(statusCallCount, 2);
      assert.match(document.body.textContent, /ABCD-1234/);
      assert.doesNotMatch(document.body.textContent, /登录失败/);

      // Clicking 「刷新状态」 once backend recovers completes login cleanly.
      const refreshBtn2 = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("刷新状态"))[0];
      assert.ok(refreshBtn2);
      await clickButton(refreshBtn2);
      assert.equal(statusCallCount, 3);
      assert.equal(authenticatedCount, 1);
      assert.equal(closedCount, 1);

      await act(async () => { root.unmount(); });
    });
  });

  it("keeps pending flow and lets Refresh Status confirm logged-in when status returns unknown without reason (#W5-A #1)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const statusCalls: Array<{ accountId?: string; refresh?: boolean }> = [];
      let authenticatedCount = 0;
      let closedCount = 0;

      const { bridge, emit } = createMockBridge(async (method, params) => {
        if (method === "harnessAccounts.auth.start") {
          return {
            flowId: "flow-unknown-1",
            kind: "browser",
            authUrl: "https://example.test/browser-auth",
          } satisfies HarnessAuthStartResult;
        }
        if (method === "harnessAccounts.auth.status") {
          const callParams = (params ?? {}) as { accountId?: string; refresh?: boolean };
          statusCalls.push(callParams);
          if (statusCalls.length === 1) {
            return {
              accountId: "acc-u1",
              targetId: "codex-cli",
              supported: true,
              state: "unknown",
            } satisfies HarnessAccountAuthStatusResult;
          }
          return {
            accountId: "acc-u1",
            targetId: "codex-cli",
            supported: true,
            state: "logged-in",
            accountLabel: "bob@example.com",
          } satisfies HarnessAccountAuthStatusResult;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <AccountAuthDialog
              open
              targetId="codex-cli"
              targetName="Codex"
              account={{ id: "acc-u1", label: "主力账号", lastAuthState: "logged-out" }}
              onClose={() => { closedCount += 1; }}
              onAuthenticated={() => { authenticatedCount += 1; }}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await Promise.resolve(); });
      assert.match(document.body.textContent, /https:\/\/example\.test\/browser-auth/);

      // Core cleared pendingFlow and emitted unknown without reason after temporary status read failure.
      await act(async () => {
        emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
          action: "auth-changed",
          accountId: "acc-u1",
          targetId: "codex-cli",
          state: "unknown",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      assert.equal(statusCalls.length, 1);
      assert.match(document.body.textContent, /https:\/\/example\.test\/browser-auth/, "browser flow must stay open");
      assert.doesNotMatch(document.body.textContent, /登录失败|重试登录/);

      const refreshBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("刷新状态"))[0];
      assert.ok(refreshBtn, "Refresh Status button must be shown when state is unknown without reason");
      await clickButton(refreshBtn);

      assert.equal(statusCalls.length, 2);
      assert.equal(statusCalls[1]?.refresh, true);
      assert.equal(authenticatedCount, 1);
      assert.equal(closedCount, 1);

      await act(async () => { root.unmount(); });
    });
  });

  it("returns to ready state with PaperToast on explicit LOGIN_EXPIRED event (no inline error screen)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const { bridge, emit } = createMockBridge(async (method) => {
        if (method === "harnessAccounts.auth.start") {
          return { flowId: "flow-2", kind: "browser", authUrl: "https://example.test/auth" } satisfies HarnessAuthStartResult;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <AccountAuthDialog
                open
                targetId="claude-code-cli"
                account={{ id: "acc-2", label: "团队 Pro", lastAuthState: "logged-out" }}
                onClose={() => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await Promise.resolve(); });
      assert.match(document.body.textContent, /https:\/\/example\.test\/auth/);

      await act(async () => {
        emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
          action: "auth-changed",
          accountId: "acc-2",
          targetId: "claude-code-cli",
          state: "logged-out",
          reason: "LOGIN_EXPIRED",
        });
        await Promise.resolve();
      });

      const toastEl = document.body.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-toast"))[0];
      assert.ok(toastEl, "LOGIN_EXPIRED must notify via PaperToast");
      assert.match(toastEl.textContent, /登录授权已超时/);
      assert.equal(
        document.body.findAll((el) => el.className.includes("sp-notice") && el.getAttribute("data-tone") === "error").length,
        0,
        "must not render an inline error screen/banner",
      );
      assert.match(document.body.textContent, /团队 Pro/);
      assert.match(document.body.textContent, /重试登录/);
      assert.doesNotMatch(document.body.textContent, /https:\/\/example\.test\/auth/);

      await act(async () => { root.unmount(); });
    });
  });

  it("formats MarketInstallPanel ok:false errors through formatVortexError without raw English or code suffix", async () => {
    await withFakeDom(async ({ document, container }) => {
      const pin: MarketPin = { id: "skills/demo", version: "1.0.0", commit: "a".repeat(40) };
      const pkg: MarketPackage = {
        ...pin,
        name: "Demo Skill",
        type: "skill",
        content_sha256: "b".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "skill", id: "demo" }],
      };
      const preview: MarketPreview<MarketPackage> = {
        pin,
        catalog_revision: 1,
        previewId: "prev-1",
        ready: true,
        packages: [pkg],
        target: pkg,
        gateways: [],
        changes: [],
        harnesses: [],
        reviews: [],
        issues: [],
      };
      const installer: MarketInstaller<MarketPackage> = {
        preview: async () => preview,
        install: async () => ({
          ok: false,
          error: { code: "INTERNAL", message: "fetch failed" },
        }),
      };
      const { bridge } = createMockBridge(async () => ({}));

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                pin={pin}
                versions={[{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: pkg.content_sha256 }]}
                installer={installer}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      // Wait for preview timer (0ms) + promise resolution
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      const installBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-install-primary")[0];
      assert.ok(installBtn, "expected primary download/install button");
      await clickButton(installBtn);

      const toastEl = document.body.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-toast"))[0];
      assert.ok(toastEl, "expected error toast on install failure");
      assert.match(toastEl.textContent, /这次操作没能完成/);
      assert.doesNotMatch(toastEl.textContent, /fetch failed|\(INTERNAL\)/i);
      assert.equal(
        container.findAll((el) => el.className.includes("market-issue") && el.getAttribute("role") === "alert").length,
        0,
        "install failure must not insert an inline alert banner",
      );
      assert.equal(installBtn.disabled, true, "ready must remain blocked until preview is refreshed");
      assert.ok(
        container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("重新预览")).length > 0,
        "expected Refresh preview button after install failure",
      );

      await act(async () => { root.unmount(); });
    });
  });

  it("renders friendly engine name for newly added CLI target and browser auth URL copy button (§1.3)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const { bridge } = createMockBridge(async (method) => {
        if (method === "harnessAccounts.auth.start") {
          const started: HarnessAuthStartResult = {
            flowId: "flow-qoder-1",
            kind: "browser",
            authUrl: "https://auth.qoder.example/oauth/authorize?state=xyz123",
          };
          return started;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <AccountAuthDialog
              open
              targetId="qoder-cn-cli"
              account={{ id: "acc-q1", label: "Qoder 主力账号", lastAuthState: "logged-out" }}
              onClose={() => {}}
            />
          </UiBridgeProvider>,
        );
      });

      const bodyText = document.body.textContent;
      assert.match(bodyText, /Qoder CN/);
      assert.doesNotMatch(bodyText, /qoder-cn-cli/);
      assert.match(bodyText, /https:\/\/auth\.qoder\.example\/oauth\/authorize\?state=xyz123/);
      const copyBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("复制链接"))[0];
      assert.ok(copyBtn, "expected Copy URL button for browser auth flow");

      await act(async () => { root.unmount(); });
    });
  });

  it("renders dedicated local desktop login card with prominent WorkBuddy keygen and zero hollow quota card (§1.3)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const { bridge } = createMockBridge(async () => ({}));
      const workbuddyHarness: HarnessEntry = {
        id: "workbuddy-main",
        name: "WorkBuddy",
        targetId: "workbuddy-desktop",
        entryPath: "/Applications/WorkBuddy.app",
        resolvedEntry: "/Applications/WorkBuddy.app",
        available: true,
        granted: true,
        approvalState: "granted",
        usedBy: [],
        quota: null,
      };
      const baseCaps = {
        detect: true,
        launch: true,
        resume: false,
        interrupt: false,
        history: false,
        mcp: false,
        skills: false,
        modelOverride: false,
        isolatedProfile: false,
      };
      const adapters: HarnessAdapterSummary[] = [
        {
          targetId: "workbuddy-desktop",
          displayName: "WorkBuddy",
          kind: "desktop",
          capabilities: {
            ...baseCaps,
            identityLogin: false,
            openDesktop: true,
            externalKeyConfig: "workbuddy-models-json",
          },
          supportsOfflineQuota: false,
        },
        {
          targetId: "custom-apikey-cli",
          displayName: "Custom API CLI",
          kind: "cli",
          capabilities: {
            ...baseCaps,
            identityLogin: false,
          },
          supportsOfflineQuota: false,
        },
      ];

      let openDesktopCount = 0;
      let keygenCount = 0;
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <HarnessBaseDetail
              harness={workbuddyHarness}
              adapters={adapters}
              derivedChildren={[]}
              issues={[]}
              notice={null}
              busyKey={null}
              nativeAssets={null}
              nativeLoading={false}
              nativeBusy={false}
              isMobile={false}
              requestedSubTab={{ seq: 1, tab: "accounts" }}
              onBack={() => {}}
              onApprove={() => {}}
              onSaved={async () => {}}
              onRequestRemove={() => {}}
              onSyncNative={() => {}}
              onRefreshQuota={() => {}}
              onOpenGateKeygen={() => { keygenCount += 1; }}
              onAccountsChanged={() => {}}
              onDirtyChange={() => {}}
              onSelectDerived={() => {}}
              onCreateDerived={() => {}}
              onLaunch={() => {}}
              onOpenDesktop={() => { openDesktopCount += 1; }}
              onOpenShellDebug={() => {}}
            />
          </UiBridgeProvider>,
        );
      });

      const desktopCard = document.body.findAll(
        (el) => el.getAttribute("data-desktop-login-card") === "workbuddy-desktop",
      )[0];
      assert.ok(desktopCard, "expected dedicated desktop login card for workbuddy-desktop");
      assert.doesNotMatch(document.body.textContent, /暂未提供/);
      assert.doesNotMatch(document.body.textContent, /本机原装额度/);

      const openAppBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "desktop-login-open",
      )[0];
      assert.ok(openAppBtn, "expected Open desktop app CTA button");
      await clickButton(openAppBtn);
      assert.equal(openDesktopCount, 1);

      const keygenBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "open-gate-keygen",
      )[0];
      assert.ok(keygenBtn, "expected prominent Gate of AI keygen button for WorkBuddy");
      await clickButton(keygenBtn);
      assert.equal(keygenCount, 1);

      // Re-render for pure API Key non-desktop CLI engine -> dedicated API Key card, zero 暂未提供.
      const apiKeyHarness: HarnessEntry = {
        ...workbuddyHarness,
        id: "apikey-main",
        name: "Custom API CLI",
        targetId: "custom-apikey-cli",
        entryPath: "/usr/local/bin/custom-cli",
        resolvedEntry: "/usr/local/bin/custom-cli",
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <HarnessBaseDetail
              harness={apiKeyHarness}
              adapters={adapters}
              derivedChildren={[]}
              issues={[]}
              notice={null}
              busyKey={null}
              nativeAssets={null}
              nativeLoading={false}
              nativeBusy={false}
              isMobile={false}
              requestedSubTab={{ seq: 2, tab: "accounts" }}
              onBack={() => {}}
              onApprove={() => {}}
              onSaved={async () => {}}
              onRequestRemove={() => {}}
              onSyncNative={() => {}}
              onRefreshQuota={() => {}}
              onAccountsChanged={() => {}}
              onDirtyChange={() => {}}
              onSelectDerived={() => {}}
              onCreateDerived={() => {}}
              onLaunch={() => {}}
              onOpenDesktop={() => {}}
              onOpenShellDebug={() => {}}
            />
          </UiBridgeProvider>,
        );
      });

      const apiKeyCard = document.body.findAll(
        (el) => el.getAttribute("data-apikey-engine-card") === "custom-apikey-cli",
      )[0];
      assert.ok(apiKeyCard, "expected dedicated API Key mode card for non-desktop CLI without identityLogin");
      assert.doesNotMatch(document.body.textContent, /暂未提供/);

      await act(async () => { root.unmount(); });
    });
  });

  it("renders IdentityToolPicker with combinations prioritized, Harness source groups, and live tag filtering (§1.4)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const { bridge } = createMockBridge(async () => ({}));
      const catalogTools: IdentityToolSummary[] = [
        { kind: "combination", id: "combo-fe", name: "前端组合", tags: ["frontend"], itemCount: 4 },
        { kind: "skill", id: "skill-hikoo", name: "Hikoo Review", tags: ["review"] },
        {
          kind: "skill",
          id: "skill-claude",
          name: "Claude UI Polish",
          tags: ["frontend"],
          userTags: ["主力"],
          harnessSource: {
            harnessId: "claude-native",
            targetId: "claude-code-cli",
            displayName: "Claude Code",
            sourcePath: "/Users/me/.claude/skills/ui",
          },
        },
        {
          kind: "mcp",
          id: "mcp-kimi",
          name: "Kimi Docs MCP",
          tags: ["docs"],
          harnessSource: {
            harnessId: "kimi-native",
            targetId: "kimi-cli",
            displayName: "Kimi",
            sourcePath: "/Users/me/.kimi/mcp.json",
          },
        },
      ];
      const toggled: IdentityToolSelection[] = [];
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <IdentityToolPicker
              idPrefix="test-picker"
              tools={catalogTools}
              selectedTools={[{ kind: "combination", id: "combo-fe" }]}
              onToggleTool={(kind, id) => { toggled.push({ kind, id }); }}
            />
          </UiBridgeProvider>,
        );
      });

      // Default tab prioritizes combinations with item count badge.
      assert.ok(
        document.body.findAll((el) => el.getAttribute("data-tool-section") === "combination").length === 1,
        "expected combination section active by default",
      );
      assert.match(document.body.textContent, /4 项/);

      // Switch to Skill tab -> secondary grouping by Hikoo Managed and Claude Code.
      const skillTab = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.textContent.includes("Skill (2)"),
      )[0];
      assert.ok(skillTab, "expected Skill (2) tab");
      await clickButton(skillTab);

      const hikooGroup = document.body.findAll(
        (el) => el.getAttribute("data-tool-source-group") === "__hikoo__",
      )[0];
      const claudeGroup = document.body.findAll(
        (el) => el.getAttribute("data-tool-source-group") === "native:claude-code-cli",
      )[0];
      assert.ok(hikooGroup, "expected Hikoo Managed source group");
      assert.ok(claudeGroup, "expected Claude Code source group");

      // Click tag pill #主力 -> narrows Skill view to only Claude UI Polish.
      const tagBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.textContent.includes("#主力"),
      )[0];
      assert.ok(tagBtn, "expected #主力 tag filter pill");
      await clickButton(tagBtn);
      assert.equal(
        document.body.findAll((el) => el.getAttribute("data-tool-id") === "skill-claude").length,
        1,
      );
      assert.equal(
        document.body.findAll((el) => el.getAttribute("data-tool-id") === "skill-hikoo").length,
        0,
      );

      // Click tool chip -> calls onToggleTool with exact kind & id.
      const chip = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-tool-id") === "skill-claude",
      )[0];
      assert.ok(chip);
      await clickButton(chip);
      assert.deepEqual(toggled, [{ kind: "skill", id: "skill-claude" }]);

      await act(async () => { root.unmount(); });
    });
  });

  it("collapses install form when target release is already installed and up to date", async () => {
    await withFakeDom(async ({ document, container }) => {
      const pin: MarketPin = { id: "identity-templates/architect-lead", version: "1.0.0", commit: "a".repeat(40) };
      const pkg: MarketPackage = {
        ...pin,
        name: "架构负责人",
        type: "identity_template",
        content_sha256: "b".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "identity", id: "architect-lead" }],
        identityInstances: [{
          localId: "architect-lead",
          base: { version: pin.version },
        }],
      };
      const preview: MarketPreview<MarketPackage> = {
        pin,
        catalog_revision: 1,
        previewId: "prev-installed",
        ready: true,
        packages: [pkg],
        target: pkg,
        gateways: [],
        changes: [{
          packageId: pin.id,
          action: "reuse",
          target: { kind: "identity", id: "architect-lead" },
          fields: [],
          confirmed: true,
        }],
        harnesses: [],
        reviews: [],
        issues: [],
      };
      const installer: MarketInstaller<MarketPackage> = {
        preview: async () => preview,
        install: async () => ({ ok: true, target: pkg, packages: [pkg] }),
      };
      const { bridge } = createMockBridge(async () => ({}));

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketInstallPanel
              pin={pin}
              versions={[{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: pkg.content_sha256 }]}
              installer={installer}
              onSelect={() => {}}
              active
              onCancel={() => {}}
              onInstalled={() => {}}
              onBusy={() => {}}
              onViewLocal={() => {}}
              onUninstallLocal={async () => {}}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      assert.match(document.body.textContent, /已安装在本机/);
      assert.match(document.body.textContent, /architect-lead/);
      assert.equal(document.body.findAll((el) => el.tagName === "FIELDSET").length, 0, "setup fieldset should stay collapsed");
      assert.equal(
        document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-install-primary").length,
        0,
        "redundant download button should be hidden when already installed",
      );

      const expandBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("另装新副本"))[0];
      assert.ok(expandBtn, "expected expand reinstall options button");
      await clickButton(expandBtn);
      assert.equal(document.body.findAll((el) => el.tagName === "FIELDSET").length, 1, "setup fieldset should expand on demand");

      await act(async () => { root.unmount(); });
    });
  });

  it("renders browserProfile Option A notice with one-click switch and passes removeBrowsers on identity uninstall", async () => {
    await withFakeDom(async ({ container, document }) => {
      const pin = { id: "identity-templates/chief-secretary", version: "1.0.0", commit: "c".repeat(40) };
      const previewCalls: Array<Record<string, unknown> | undefined> = [];
      const uninstalled: Array<{ target: { kind: string; id: string }; options?: { removeBrowsers?: boolean } }> = [];
      const basePkg: MarketPackage = {
        ...pin,
        name: "Chief Secretary",
        type: "identity_template",
        content_sha256: "d".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "identity", id: "chief-secretary" }],
        identityInstances: [{ localId: "chief-secretary", base: { version: "1.0.0" } }],
        browserProfile: {
          localId: "chief-secretary",
          status: "reused-same-origin",
          suggestedLocalId: "chief-secretary-2",
          priorMarketId: pin.id,
        },
      };
      const installer: MarketInstaller<MarketPackage> = {
        preview: async (request) => {
          previewCalls.push(request.options as Record<string, unknown> | undefined);
          return {
            pin,
            catalog_revision: 2,
            previewId: "prev-browser-option-a",
            ready: true,
            packages: [basePkg],
            target: basePkg,
            gateways: [],
            changes: [{
              packageId: pin.id,
              action: "create",
              target: { kind: "identity", id: "chief-secretary" },
              fields: [],
              confirmed: true,
            }],
            harnesses: [],
            reviews: [],
            issues: [],
          };
        },
        install: async () => ({ ok: true, target: basePkg, packages: [basePkg] }),
      };
      const { bridge } = createMockBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketInstallPanel
              pin={pin}
              versions={[{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: basePkg.content_sha256 }]}
              installer={installer}
              onSelect={() => {}}
              active
              onCancel={() => {}}
              onInstalled={() => {}}
              onBusy={() => {}}
              onUninstallLocal={async (target, options) => {
                uninstalled.push({ target, options });
              }}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

      assert.match(document.body.textContent, /将复用本机残留的/);
      const switchBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("改用全新 ID（chief-secretary-2）"))[0];
      assert.ok(switchBtn, "expected one-click switch to clean local ID button");
      await clickButton(switchBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
      assert.deepEqual(previewCalls.at(-1)?.localIds, { [pin.id]: "chief-secretary-2" });

      const uninstallBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载")[0];
      assert.ok(uninstallBtn, "expected Uninstall button");
      await clickButton(uninstallBtn);
      assert.match(document.body.textContent, /同时删除独立浏览器资料/);
      const checkbox = document.body.findAll((el) => el.tagName === "INPUT" && getReactProps(el)?.type === "checkbox")[0];
      assert.ok(checkbox, "expected removeBrowsers checkbox in uninstall confirm");
      const onChange = getReactProps(checkbox)?.onChange as ((event: { target: { checked: boolean } }) => void) | undefined;
      assert.ok(onChange, "expected onChange handler on removeBrowsers checkbox");
      await act(async () => {
        onChange({ target: { checked: true } });
        await Promise.resolve();
      });
      const confirmBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("确认卸载"))[0];
      assert.ok(confirmBtn, "expected Confirm uninstall button");
      await clickButton(confirmBtn);
      assert.deepEqual(uninstalled, [{ target: { kind: "identity", id: "chief-secretary" }, options: { removeBrowsers: true } }]);

      await act(async () => { root.unmount(); });
    });
  });

  it("renders group template blueprint overview and plain-language overwrite choices (keep existing / save as new copy)", async () => {
    await withFakeDom(async ({ document, container }) => {
      const pin: MarketPin = { id: "group-templates/hands-on-lead-squad", version: "1.0.0", commit: "c".repeat(40) };
      const identPkg: MarketPackage = {
        id: "identity-templates/architect-lead",
        name: "架构负责人",
        type: "identity_template",
        version: "1.0.0",
        commit: "d".repeat(40),
        content_sha256: "e".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "identity", id: "architect-lead" }],
      };
      const groupPkg: MarketPackage = {
        id: pin.id,
        name: "全能负责人精干小队",
        type: "group_template",
        version: pin.version,
        commit: pin.commit,
        content_sha256: "f".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "group-template", id: "hands-on-lead-squad" }],
        groupSource: {
          description: "适合小规模、目标明确、以结果为导向的项目。",
          leadMemberId: "lead",
          rules: "负责人统一承接明确目标并拍板交付。",
          members: [
            {
              id: "lead",
              name: "全能负责人",
              role: "统筹分工与进度，同时负责业务方案与拍板。",
              identity: "architect-lead",
              instructions: "收到目标后自主拆解分工。",
            },
          ],
        },
      };
      const previewCalls: Array<Record<string, unknown> | undefined> = [];
      const installer: MarketInstaller = {
        preview: async (request) => {
          previewCalls.push(request.options as Record<string, unknown> | undefined);
          const kept = request.options?.keepExisting?.includes(identPkg.id);
          const renamed = request.options?.localIds?.[identPkg.id];
          return {
            pin,
            catalog_revision: 1,
            previewId: "2".repeat(64),
            ready: Boolean(kept || renamed),
            packages: [identPkg, groupPkg],
            target: groupPkg,
            gateways: [],
            changes: [
              {
                packageId: identPkg.id,
                action: kept ? "reuse" : renamed ? "create" : "replace",
                target: { kind: "identity", id: renamed ?? "architect-lead" },
                fields: kept ? [] : [{ path: "harness", before: "codex-cli", after: "claude-code-cli" }],
                confirmationId: kept || renamed ? undefined : "3".repeat(64),
                confirmed: Boolean(kept || renamed),
                canKeepExisting: !kept && !renamed,
                suggestedLocalId: !kept && !renamed ? "architect-lead-2" : undefined,
              },
              {
                packageId: groupPkg.id,
                action: "create",
                target: { kind: "group-template", id: "hands-on-lead-squad" },
                fields: [{ path: "name", after: "全能负责人精干小队" }],
                confirmed: true,
              },
            ],
            harnesses: [],
            reviews: [],
            issues: [],
          };
        },
        install: async () => ({ ok: true, target: groupPkg, packages: [identPkg, groupPkg] }),
      };
      const { bridge } = createMockBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketInstallPanel
              pin={pin}
              versions={[{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: groupPkg.content_sha256 }]}
              installer={installer}
              onSelect={() => {}}
              active
              onCancel={() => {}}
              onInstalled={() => {}}
              onBusy={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

      const text = document.body.textContent;
      assert.match(text, /岗位与替补链/);
      assert.match(text, /适合小规模、目标明确、以结果为导向的项目/);
      assert.match(text, /统筹分工与进度，同时负责业务方案与拍板/);
      assert.match(text, /负责人统一承接明确目标并拍板交付/);
      assert.match(text, /本机已有同名身份配置「架构负责人（architect-lead）」/);

      const keepBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("保留本机现有配置"))[0];
      assert.ok(keepBtn, "expected keep-existing button");
      await clickButton(keepBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
      assert.deepEqual(previewCalls.at(-1)?.keepExisting, [identPkg.id]);
      assert.match(document.body.textContent, /已选择保留本机现有配置/);

      const undoBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("改回查看选项"))[0];
      assert.ok(undoBtn, "expected undo keep-existing button");
      await clickButton(undoBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });

      const copyBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("另存为新副本（architect-lead-2）"))[0];
      assert.ok(copyBtn, "expected save-as-new-copy button");
      await clickButton(copyBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
      assert.deepEqual(previewCalls.at(-1)?.localIds, { [identPkg.id]: "architect-lead-2" });

      await act(async () => { root.unmount(); });
    });
  });

  it("resets installed receipt and refreshes preview when MarketInstallPanel becomes active again, and flags stale preview on option error", async () => {
    await withFakeDom(async ({ document, container }) => {
      const pin: MarketPin = { id: "skills/refresh-demo", version: "1.0.0", commit: "c".repeat(40) };
      const pkg: MarketPackage = {
        ...pin,
        name: "Refresh Demo Skill",
        type: "skill",
        content_sha256: "d".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "skill", id: "refresh-demo" }],
      };
      const basePreview: MarketPreview<MarketPackage> = {
        pin,
        catalog_revision: 1,
        previewId: "prev-refresh-1",
        ready: true,
        packages: [pkg],
        target: pkg,
        gateways: [],
        changes: [],
        harnesses: [],
        reviews: [],
        issues: [],
      };
      let previewCount = 0;
      let failNextPreview = false;
      const installer: MarketInstaller<MarketPackage> = {
        preview: async () => {
          previewCount += 1;
          if (failNextPreview) throw new Error("无效的本地 ID");
          return { ...basePreview, previewId: `prev-refresh-${previewCount}` };
        },
        install: async () => ({
          ok: true,
          target: pkg,
          packages: [pkg],
        }),
      };
      const { bridge } = createMockBridge(async () => ({}));
      const versions = [{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: pkg.content_sha256 }];

      const renderPanel = (active: boolean) => (
        <UiBridgeProvider bridge={bridge} scrollbars="native">
          <MarketInstallPanel
            pin={pin}
            versions={versions}
            installer={installer}
            onSelect={() => {}}
            active={active}
            onCancel={() => {}}
            onInstalled={() => {}}
            onBusy={() => {}}
          />
        </UiBridgeProvider>
      );

      const root = createRoot(container as unknown as Element);
      await act(async () => { root.render(renderPanel(true)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(previewCount, 1);

      // Install succeeds and renders the installed receipt view.
      const installBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-install-primary")[0];
      assert.ok(installBtn, "expected primary download/install button");
      await clickButton(installBtn);
      await act(async () => { await Promise.resolve(); });
      assert.match(document.body.textContent, /已下载并安装 Refresh Demo Skill/);

      // Leaving and returning to the Market tab resets the stale receipt and triggers a fresh preview.
      await act(async () => { root.render(renderPanel(false)); });
      await act(async () => { root.render(renderPanel(true)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(previewCount, 2);
      assert.doesNotMatch(document.body.textContent, /已落盘 1 项资源/);

      // If editing options causes preview to fail, the error banner clearly flags the stale preview below.
      failNextPreview = true;
      const retryOrInput = document.body.findAll((el) => el.tagName === "INPUT" && Boolean(el.getAttribute("class")?.includes("sp-input")))[0];
      assert.ok(retryOrInput, "expected local ID input");
      const onInputChange = getReactProps(retryOrInput)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
      assert.ok(onInputChange, "expected onChange handler on local ID input");
      await act(async () => {
        onInputChange({ target: { value: "bad id" } });
        await Promise.resolve();
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
      const alertEl = document.body.findAll((el) => el.getAttribute("role") === "alert")[0];
      assert.ok(alertEl, "expected preview error alert");
      assert.match(alertEl.textContent, /下方预览仍为修改参数前的旧结果/);

      await act(async () => { root.unmount(); });
    });
  });

  it("groups pendingSetup market identities separately with waiting tone and keeps draft.harness empty", () => {
    const harness: HarnessEntry = {
      id: "antigravity-local",
      name: "Antigravity",
      targetId: "antigravity-desktop",
      entryPath: "/usr/local/bin/antigravity",
      resolvedEntry: "/usr/local/bin/antigravity",
      available: true,
      granted: true,
      approvalState: "granted",
      usedBy: [],
      quota: null,
    };
    const pendingItem = normalizeWorkbenchItem({
      ref: { identity: "neko-architect" },
      id: "neko-architect",
      name: "架构猫猫",
      default: false,
      userTags: [],
      fromMarket: true,
      marketCategories: [],
      pendingSetup: true,
      marketRecommendations: {
        harness: "antigravity-desktop",
        model: "gemini-4-neon-xhigh",
        reasoningEffort: "high",
      },
      issues: [{ code: "HARNESS_UNCONFIGURED", severity: "error", details: { recommendedTargetId: "antigravity-desktop" } }],
      document: { specVersion: "1", name: "架构猫猫", model: "gemini-4-neon-xhigh" },
    });
    const brokenOrphan = normalizeWorkbenchItem({
      ref: { identity: "broken-id" },
      id: "broken-id",
      name: "损坏基类身份",
      default: false,
      harnessId: "deleted-harness",
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [{ code: "HARNESS_NOT_FOUND", severity: "error", details: { id: "deleted-harness" } }],
      document: { specVersion: "1", name: "损坏基类身份", harness: "deleted-harness" },
    });

    assert.equal(isIdentityPendingSetup(pendingItem), true);
    assert.equal(isIdentityPendingSetup(brokenOrphan), false);
    assert.equal(identityIssueTone(pendingItem.issues), "waiting");
    assert.equal(identityIssueTone(brokenOrphan.issues), "error");

    const groups = buildIdentityInheritanceTree([harness], [pendingItem, brokenOrphan], { query: "" });
    const pendingGroup = groups.find((g) => g.isPendingSetup);
    const orphanGroup = groups.find((g) => g.isOrphan);
    assert.ok(pendingGroup, "expected dedicated pendingSetup group");
    assert.deepEqual(pendingGroup.children.map((c) => c.id), ["neko-architect"]);
    assert.ok(orphanGroup, "expected separate orphan group for missing harness IDs");
    assert.deepEqual(orphanGroup.children.map((c) => c.id), ["broken-id"]);

    const existingDraft = createDraftFromIdentity(harness.id, pendingItem);
    assert.equal(existingDraft.harness, "", "pendingSetup identity must not silently prefill unrelated first harness");
    const newDraft = createDraftFromIdentity(harness.id);
    assert.equal(newDraft.harness, harness.id, "newly created identity should still default to first harness");
  });

  it("MarketPanel uses refresh:false on initial/re-entry loads and refresh:true only on manual refresh", async () => {
    await withFakeDom(async ({ container }) => {
      const listCalls: Array<{ refresh?: boolean; types?: string[] }> = [];
      const commit1 = "a".repeat(40);
      const commit2 = "b".repeat(40);
      const makeCatalog = (version: string, commit: string) => ({
        catalog_revision: version === "1.0.0" ? 1 : 2,
        items: [{
          id: "skills/alpha",
          name: "Alpha Skill",
          summary: "desc",
          type: "skill",
          version,
          commit_sha: commit,
          content_sha256: "e".repeat(64),
          source: "official",
          categories: ["研发"],
          tags: ["git"],
          dependency_lock: [],
        }],
        releases: [{
          id: "skills/alpha",
          version,
          commit_sha: commit,
          content_sha256: "e".repeat(64),
        }],
        taxonomy: {},
      });

      const { bridge } = createMockBridge(async (method, params) => {
        if (method === "market.list") {
          const p = (params ?? {}) as { refresh?: boolean; types?: string[] };
          listCalls.push(p);
          return listCalls.length === 1 ? makeCatalog("1.0.0", commit1) : makeCatalog("1.1.0", commit2);
        }
        return {};
      });

      const renderMarket = (active: boolean) => (
        <UiBridgeProvider bridge={bridge} scrollbars="native">
          <MarketPanel bookmark="skill" active={active} onInstalled={() => {}} />
        </UiBridgeProvider>
      );

      const root = createRoot(container as unknown as Element);
      await act(async () => { root.render(renderMarket(true)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(listCalls.length, 1);
      assert.equal(listCalls[0].refresh, false);

      // Deactivate and reactivate: automatic re-entry reads local snapshot (refresh: false).
      await act(async () => { root.render(renderMarket(false)); });
      await act(async () => { root.render(renderMarket(true)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(listCalls.length, 2);
      assert.equal(listCalls[1].refresh, false);

      // Manual refresh button explicitly triggers refresh: true.
      const refreshBtn = container.findAll((el) => el.getAttribute("data-action") === "refresh-catalog")[0] ?? null;
      assert.ok(refreshBtn, "expected refresh button");
      await clickButton(refreshBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(listCalls.length, 3);
      assert.equal(listCalls[2].refresh, true);

      await act(async () => { root.unmount(); });
    });
  });

  it("MarketPanel renders icon refresh button and reports manual refresh outcomes", async () => {
    await withFakeDom(async ({ document, container }) => {
      let calls = 0;
      const commit1 = "c".repeat(40);
      const commit2 = "d".repeat(40);
      const makeCatalog = (rev: number, version: string, commit: string) => ({
        catalog_revision: rev,
        items: [{
          id: "skills/alpha",
          name: "Alpha Skill",
          summary: "desc",
          type: "skill",
          version,
          commit_sha: commit,
          content_sha256: "f".repeat(64),
          source: "official",
          categories: ["研发"],
          tags: ["git"],
          dependency_lock: [],
        }],
        releases: [{
          id: "skills/alpha",
          version,
          commit_sha: commit,
          content_sha256: "f".repeat(64),
        }],
        taxonomy: {},
      });

      const { bridge } = createMockBridge(async (method) => {
        if (method === "market.list") {
          calls += 1;
          // 1st (initial) & 2nd (manual, unchanged) -> rev 1; 3rd (manual, updated) -> rev 2
          return calls <= 2 ? makeCatalog(1, "1.0.0", commit1) : makeCatalog(2, "1.1.0", commit2);
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketPanel bookmark="skill" active onInstalled={() => {}} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(calls, 1);

      const refreshBtn = container.findAll((el) => el.getAttribute("data-action") === "refresh-catalog")[0] ?? null;
      assert.ok(refreshBtn, "Expected refresh catalog button");
      assert.ok(
        refreshBtn.findAll((el) => el.tagName === "SVG" && el.className.includes("sp-market-refresh-icon")).length === 1,
        "Expected refresh icon inside button",
      );

      // Manual refresh with no changes -> info toast
      await clickButton(refreshBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(calls, 2);
      assert.ok(document.body.textContent.includes("目录已是最新"), "Expected up-to-date toast");

      // Manual refresh with catalog update -> ok toast
      await clickButton(refreshBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(calls, 3);
      assert.ok(document.body.textContent.includes("目录已更新"), "Expected refreshed toast");

      await act(async () => { root.unmount(); });
    });
  });

  it("MarketCatalogList refresh button keeps its own concentric spinning icon visible while loading", async () => {
    await withFakeDom(async ({ container }) => {
      const { bridge } = createMockBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);

      const renderLoading = async (loading: boolean) => {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <MarketCatalogList
                title="市场"
                catalog={{ items: [] }}
                loading={loading}
                error=""
                onRefresh={() => {}}
                onOpen={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
      };

      await renderLoading(true);
      const refreshBtn = container.findAll((el) => el.getAttribute("data-action") === "refresh-catalog")[0] ?? null;
      assert.ok(refreshBtn, "Expected refresh catalog button");
      assert.equal(refreshBtn.disabled, true);
      assert.equal(refreshBtn.getAttribute("aria-busy"), null);
      assert.equal(refreshBtn.getAttribute("data-loading"), "true");
      const svg = refreshBtn.findAll((el) => el.tagName === "SVG")[0] ?? null;
      assert.ok(svg, "Expected refresh SVG");
      assert.ok(svg.className.includes("sp-market-refresh-icon--spin"), "Expected spinning icon class while loading");
      const labelEl = refreshBtn.findAll((el) => el.className.includes("sp-market-refresh-label"))[0] ?? null;
      assert.ok(labelEl, "Expected refresh label span");
      assert.equal(labelEl.textContent, "刷新中…");
      assert.equal(labelEl.getAttribute("data-sizer"), "刷新目录");

      await renderLoading(false);
      const idleBtn = container.findAll((el) => el.getAttribute("data-action") === "refresh-catalog")[0] ?? null;
      assert.ok(idleBtn);
      assert.equal(idleBtn.disabled, false);
      assert.equal(idleBtn.getAttribute("aria-busy"), null);
      assert.equal(idleBtn.getAttribute("data-loading"), null);
      const idleSvg = idleBtn.findAll((el) => el.tagName === "SVG")[0] ?? null;
      assert.ok(idleSvg && !idleSvg.className.includes("sp-market-refresh-icon--spin"));

      await act(async () => { root.unmount(); });
    });
  });

  it("MarketCatalogList keeps open detail intact and shows a notice when filters hide the selected item", async () => {
    await withFakeDom(async ({ document, container }) => {
      const opened: string[] = [];
      let cleared = 0;
      const items = [
        {
          id: "skills/alpha",
          name: "Alpha Skill",
          summary: "first",
          type: "skill",
          version: "1.0.0",
          commit_sha: "1".repeat(40),
          source: "official",
          categories: ["研发"],
          tags: ["alpha"],
        },
        {
          id: "skills/beta",
          name: "Beta Skill",
          summary: "second",
          type: "skill",
          version: "1.0.0",
          commit_sha: "2".repeat(40),
          source: "official",
          categories: ["产品"],
          tags: ["beta"],
        },
      ];
      const { bridge } = createMockBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketCatalogList
              title="市场"
              catalog={{ items }}
              loading={false}
              error=""
              selectionKey="skills/alpha"
              selectedId="skills/alpha"
              onRefresh={() => {}}
              onOpen={(row) => opened.push(row.id)}
              onClearSelection={() => { cleared += 1; }}
              detail={<section className="market-inspector">Alpha Detail Content</section>}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await Promise.resolve(); });

      // Search for "beta" hides "skills/alpha" from the list, but must NOT auto-jump or clear detail.
      const searchInput = document.body.findAll((el) => el.tagName === "INPUT" && getReactProps(el)?.type === "search")[0];
      assert.ok(searchInput, "expected search input");
      const onSearchChange = getReactProps(searchInput)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
      assert.ok(onSearchChange, "expected search onChange handler");
      await act(async () => {
        onSearchChange({ target: { value: "beta" } });
        await Promise.resolve();
      });

      assert.deepEqual(opened, []);
      assert.equal(cleared, 0);
      assert.match(document.body.textContent, /Alpha Detail Content/);
      assert.match(document.body.textContent, /当前筛选无此条目/);

      // Clicking "全部" on TagBookmarkBar while search still hides Alpha must NOT auto-jump to Beta either.
      const allBookmarkBtn = document.body.findAll((el) => el.tagName === "BUTTON" && Boolean(el.getAttribute("class")?.includes("sp-tbm-tab--all")))[0];
      assert.ok(allBookmarkBtn, "expected All tab on TagBookmarkBar");
      await clickButton(allBookmarkBtn);
      assert.deepEqual(opened, []);
      assert.equal(cleared, 0);
      assert.match(document.body.textContent, /Alpha Detail Content/);
      assert.match(document.body.textContent, /当前筛选无此条目/);

      await act(async () => { root.unmount(); });
    });
  });

  it("MarketCatalogList distinguishes historical releases hidden by filters from items removed from catalog", async () => {
    await withFakeDom(async ({ document, container }) => {
      const { bridge } = createMockBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);

      // Selected item exists only in catalog.releases (historical pin) and is filtered out.
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketCatalogList
              title="市场"
              catalog={{
                items: [{
                  id: "skills/beta", name: "Beta", summary: "second", type: "skill",
                  version: "1.0.0", commit_sha: "2".repeat(40), source: "official", categories: ["产品"], tags: ["beta"],
                }],
                releases: [{
                  id: "skills/legacy", version: "0.9.0", commit_sha: "9".repeat(40),
                }],
              }}
              loading={false}
              error=""
              selectionKey="skills/legacy"
              selectedId="skills/legacy"
              onRefresh={() => {}}
              onOpen={() => {}}
              detail={<section className="market-inspector">Legacy Detail</section>}
            />
          </UiBridgeProvider>,
        );
      });
      const searchInput = document.body.findAll((el) => el.tagName === "INPUT" && getReactProps(el)?.type === "search")[0];
      assert.ok(searchInput, "expected search input");
      const onSearchChange = getReactProps(searchInput)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
      await act(async () => {
        onSearchChange?.({ target: { value: "beta" } });
        await Promise.resolve();
      });
      assert.match(document.body.textContent, /当前筛选无此条目/);

      // Selected item exists in neither items nor releases -> show explicit removed-from-catalog notice.
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketCatalogList
              title="市场"
              catalog={{
                items: [{
                  id: "skills/beta", name: "Beta", summary: "second", type: "skill",
                  version: "1.0.0", commit_sha: "2".repeat(40), source: "official", categories: ["产品"], tags: ["beta"],
                }],
                releases: [],
              }}
              loading={false}
              error=""
              selectionKey="skills/deleted"
              selectedId="skills/deleted"
              onRefresh={() => {}}
              onOpen={() => {}}
              detail={<section className="market-inspector">Deleted Detail</section>}
            />
          </UiBridgeProvider>,
        );
      });
      assert.match(document.body.textContent, /该条目已不在当前目录中/);

      await act(async () => { root.unmount(); });
    });
  });

  it("MarketPanel protects dirty edits across refresh and catches up to latest once edits clear", async () => {
    await withFakeDom(async ({ document, container }) => {
      const commit1 = "1".repeat(40);
      const commit2 = "2".repeat(40);
      const sha1 = "a".repeat(64);
      const sha2 = "b".repeat(64);
      let listCount = 0;
      const makePkg = (version: string, commit: string, sha: string): MarketPackage => ({
        id: "skills/alpha",
        name: "Alpha Skill",
        type: "skill",
        version,
        commit,
        content_sha256: sha,
        dependency_lock: [],
        targets: [{ kind: "skill", id: "alpha" }],
      });
      const { bridge } = createMockBridge(async (method, params) => {
        if (method === "market.list") {
          listCount += 1;
          const v2 = listCount >= 2;
          return {
            catalog_revision: v2 ? 2 : 1,
            items: [{
              id: "skills/alpha", name: "Alpha Skill", summary: "desc", type: "skill",
              version: v2 ? "1.1.0" : "1.0.0", commit_sha: v2 ? commit2 : commit1, content_sha256: v2 ? sha2 : sha1,
              source: "official", categories: ["研发"], tags: ["git"], dependency_lock: [],
            }],
            releases: [
              { id: "skills/alpha", version: "1.0.0", commit_sha: commit1, content_sha256: sha1 },
              ...(v2 ? [{ id: "skills/alpha", version: "1.1.0", commit_sha: commit2, content_sha256: sha2 }] : []),
            ],
            taxonomy: {},
          };
        }
        if (method === "market.preview") {
          const req = params as { id: string; version: string; commit: string };
          const pkg = req.version === "1.1.0" ? makePkg("1.1.0", commit2, sha2) : makePkg("1.0.0", commit1, sha1);
          return {
            pin: { id: req.id, version: req.version, commit: req.commit },
            catalog_revision: req.version === "1.1.0" ? 2 : 1,
            previewId: `prev-${req.version}`,
            ready: true,
            packages: [pkg],
            target: pkg,
            gateways: [],
            changes: [],
            harnesses: [],
            reviews: [],
            issues: [],
          } satisfies MarketPreview<MarketPackage>;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketPanel bookmark="skill" active onInstalled={() => {}} />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

      // Open Alpha v1.0.0 (following latest).
      const cardBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Alpha Skill"))[0];
      assert.ok(cardBtn, "expected Alpha Skill card");
      await clickButton(cardBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      assert.match(document.body.textContent, /v1\.0\.0/);

      // Edit local ID so the panel becomes dirty.
      const idInput = document.body.findAll((el) => el.tagName === "INPUT" && Boolean(el.getAttribute("class")?.includes("sp-input--mono")))[0];
      assert.ok(idInput, "expected local ID input");
      const onIdChange = getReactProps(idInput)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
      await act(async () => {
        onIdChange?.({ target: { value: "alpha-custom" } });
        await Promise.resolve();
      });

      // Click Refresh catalog -> v1.1.0 arrives, but dirty panel MUST stay on v1.0.0!
      const refreshBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("刷新目录"))[0];
      assert.ok(refreshBtn, "expected Refresh catalog button");
      await clickButton(refreshBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
      assert.match(document.body.textContent, /v1\.0\.0/);
      assert.equal(getReactProps(idInput)?.value, "alpha-custom");

      // Clear local ID edit (dirty -> false) -> selection immediately catches up to v1.1.0!
      await act(async () => {
        onIdChange?.({ target: { value: "" } });
        await Promise.resolve();
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
      assert.match(document.body.textContent, /v1\.1\.0/);

      await act(async () => { root.unmount(); });
    });
  });

  it("MarketPanel opens templates and updatable rows in place without shell.navigate and handles community MCP security confirmation", async () => {
    await withFakeDom(async ({ document, container }) => {
      const commit = "3".repeat(40);
      const sha = "c".repeat(64);
      const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
      const installedResults: Array<unknown> = [];
      const { bridge } = createMockBridge(async (method, params) => {
        calls.push({ method, params });
        if (method === "market.list") {
          const isIdentity = Array.isArray(params?.types) && (params.types as string[]).includes("identity_template");
          const row = isIdentity
            ? { id: "identity-templates/dev", name: "Dev Identity", summary: "id", type: "identity_template", version: "1.2.0", commit_sha: commit, content_sha256: sha, source: "official", categories: [], tags: [], dependency_lock: [] }
            : { id: "mcps/community-audit", name: "Community Audit MCP", summary: "mcp", type: "mcp", version: "2.0.0", commit_sha: commit, content_sha256: sha, source: "community", owner_github: "community-demo", categories: [], tags: [], dependency_lock: [], local_status: "updatable" };
          return { catalog_revision: 1, items: [row], releases: [{ id: row.id, version: row.version, commit_sha: commit, content_sha256: sha }], taxonomy: {} };
        }
        if (method === "market.preview") {
          const p = (params ?? {}) as { id: string; version: string; commit: string; options?: { confirmations?: string[] } };
          if (p.id === "identity-templates/dev") {
            const pkg: MarketPackage = {
              id: p.id, version: p.version, commit: p.commit, content_sha256: sha,
              name: "Dev Identity", type: "identity_template", source: "official",
              dependency_lock: [], targets: [{ kind: "identity", id: "dev" }],
              identitySource: { description: "Dev role" },
            };
            return {
              pin: { id: p.id, version: p.version, commit: p.commit },
              catalog_revision: 1, previewId: "prev-id-1", ready: true,
              packages: [pkg], target: pkg, gateways: [], harnesses: [], reviews: [], issues: [],
              changes: [{ packageId: p.id, target: { kind: "identity", id: "dev" }, action: "create", fields: [], confirmed: true }],
            } satisfies MarketPreview<MarketPackage>;
          }
          const confirmed = Boolean(p.options?.confirmations?.includes("rev-community-mcp"));
          const pkg: MarketPackage = {
            id: p.id, version: p.version, commit: p.commit, content_sha256: sha,
            name: "Community Audit MCP", type: "mcp", source: "community", ownerGithub: "community-demo",
            dependency_lock: [], targets: [{ kind: "mcp", id: "community-audit" }],
            mcpSource: { transport: "stdio", command: "npx", args: ["-y", "audit-mcp"], envKeys: ["AUDIT_API_TOKEN"] },
          };
          return {
            pin: { id: p.id, version: p.version, commit: p.commit },
            catalog_revision: 1, previewId: confirmed ? "prev-mcp-confirmed" : "prev-mcp-unconfirmed",
            ready: confirmed,
            packages: [pkg], target: pkg, gateways: [], harnesses: [], issues: [],
            reviews: [{ confirmationId: "rev-community-mcp", packageId: p.id, kind: "tools", label: "允许运行社区 MCP", value: "npx -y audit-mcp (@community-demo)", confirmed }],
            changes: [{ packageId: p.id, target: { kind: "mcp", id: "community-audit" }, action: "create", fields: [], confirmed: true }],
          } satisfies MarketPreview<MarketPackage>;
        }
        if (method === "market.install") {
          const p = (params ?? {}) as { id: string; version: string; commit: string; previewId: string };
          const pkg: MarketPackage = {
            id: p.id, version: p.version, commit: p.commit, content_sha256: sha,
            name: "Community Audit MCP", type: "mcp", source: "community", ownerGithub: "community-demo",
            dependency_lock: [], targets: [{ kind: "mcp", id: "community-audit" }],
          };
          return { ok: true, target: pkg, packages: [pkg] };
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketPanel bookmark="identity" active onInstalled={(r) => { installedResults.push(r); }} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

      const idCard = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Dev Identity"))[0];
      assert.ok(idCard, "expected Dev Identity card");
      await clickButton(idCard);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      assert.equal(calls.some((c) => c.method === "shell.navigate"), false, "must NOT navigate away to shell market");
      assert.equal(calls.some((c) => c.method === "market.preview" && c.params?.id === "identity-templates/dev"), true);

      // Switch to mcp bookmark with a community MCP: clicking install opens single security dialog, confirm executes preview + install,
      // and post-install auto list reload MUST preserve the success page & single deduplicated CTA (T2-R1 + T2-R3).
      let postActionClicks = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketPanel
                bookmark="mcp"
                active
                onInstalled={(r) => { installedResults.push(r); }}
                onViewLocal={() => { postActionClicks += 1; }}
                renderPostInstallActions={(pkg) => (
                  <Button key={`custom-${pkg.id}`} size="small" variant="primary" onClick={() => { postActionClicks += 10; }}>
                    前往 AI之手 查看
                  </Button>
                )}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

      const mcpCard = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Community Audit MCP"))[0];
      assert.ok(mcpCard, "expected Community Audit MCP card");
      await clickButton(mcpCard);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      assert.equal(calls.some((c) => c.method === "shell.navigate"), false);

      const primaryBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-install-primary")[0];
      assert.ok(primaryBtn, "expected primary download button");
      await clickButton(primaryBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(calls.some((c) => c.method === "market.install"), false, "must not install before confirming security dialog");
      assert.match(document.body.textContent, /@community-demo/);
      assert.match(document.body.textContent, /AUDIT_API_TOKEN/);
      // Card already covers this package — review list must not duplicate the same command/source line.
      assert.equal(document.body.findAll((el) => el.className.includes("market-security-review-list")).length, 0);

      const previewCountBeforeConfirm = calls.filter((c) => c.method === "market.preview").length;
      const confirmBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-security-confirm")[0];
      assert.ok(confirmBtn, "expected security confirm button");
      await clickButton(confirmBtn);
      // Wait well past post-install automatic market.list(false) reload to verify success page persists (B1/UX-1 regression).
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
      const installCall = calls.find((c) => c.method === "market.install");
      assert.ok(installCall, "expected market.install after confirmation");
      assert.equal(installCall?.params?.previewId, "prev-mcp-confirmed");
      assert.equal(installedResults.length, 1);
      // Only 1 additional preview (the confirmed preview before install); post-install list reload must NOT re-trigger preview.
      assert.equal(calls.filter((c) => c.method === "market.preview").length, previewCountBeforeConfirm + 1);
      const customPostBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("前往 AI之手 查看"))[0];
      assert.ok(customPostBtn, "expected host post-install CTA to remain visible after auto reload");
      const dupDefaultBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("在本机查看"));
      assert.equal(dupDefaultBtn.length, 0, "must NOT duplicate default View Local button when custom CTA is provided");
      await clickButton(customPostBtn);
      assert.equal(postActionClicks, 10);

      await act(async () => { root.unmount(); });
    });
  });

  it("handles multi-copy suppression, gateway reuse & plugin view-local, choice pruning, security verification, and pendingSetup contextWindow preservation", async () => {
    // T2-R5: pendingSetup identity (empty harness) preserves contextWindowTokens when renaming
    const pendingItem: IdentityWorkbenchItem = {
      id: "identity:pending-ctx",
      ref: { identity: "pending-ctx" },
      default: false,
      name: "Pending Ctx",
      pendingSetup: true,
      contextWindowTokens: 128000,
      document: { name: "Pending Ctx", model: "claude-sonnet-4-6", contextWindowTokens: 128000 },
      issues: [{ code: "HARNESS_UNCONFIGURED", severity: "error", details: {} }],
      userTags: [],
      fromMarket: false,
      marketCategories: [],
    };
    const draft = createDraftFromIdentity("claude-code", pendingItem);
    assert.equal(draft.harness, "");
    assert.equal(draft.contextWindowTokens, "128000");
    const docUndefinedCap = buildIdentityFullDocument({ ...draft, name: "Renamed Pending" }, pendingItem, {
      supportsContextWindowOverride: undefined,
    });
    assert.equal(docUndefinedCap.name, "Renamed Pending");
    assert.equal(docUndefinedCap.contextWindowTokens, 128000);
    const docExplicitFalseCap = buildIdentityFullDocument({ ...draft, harness: "no-ctx-cli" }, pendingItem, {
      supportsContextWindowOverride: false,
    });
    assert.equal(docExplicitFalseCap.contextWindowTokens, undefined);

    await withFakeDom(async ({ document, container }) => {
      const { bridge } = createMockBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);

      // T2-R1 (multi-copy) + T2-R8 (installed plugin view-only without uninstall) + RV-1 (onViewLocal passes pkg)
      const viewed: Array<{ kind: string; id: string; pkgType: string }> = [];
      const adapterPin: MarketPin = { id: "harness-adapters/demo-cli", version: "1.0.0", commit: "4".repeat(40) };
      const adapterPkg: MarketPackage = {
        id: adapterPin.id, version: adapterPin.version, commit: adapterPin.commit, content_sha256: "d".repeat(64),
        name: "Demo CLI Adapter", type: "harness_adapter", source: "community", ownerGithub: "demo-author",
        dependency_lock: [], targets: [{ kind: "plugin", id: "hikoo.adapter-demo" }],
        pluginRelease: {
          pluginId: "hikoo.adapter-demo", version: "1.0.0", target: "any", targetCompatible: true,
          action: "reinstall", activeVersion: "1.0.0", activeTarget: "any",
          archiveSha256: "e".repeat(64), signatureValid: true,
        },
        communityPluginRelease: {
          ownerGithub: "demo-author", ownerGithubId: "42", sourceRepo: "demo/adapter", sourceCommit: "f".repeat(40),
          buildMode: "github-actions", catalogPublisherSpkiSha256: "1234567890abcdef1234567890abcdef",
          localPinnedSpkiSha256: "1234567890abcdef1234567890abcdef", localTrustStatus: "trusted",
          isolationSupport: "enforced", declaredCapabilities: ["harness"],
          egressHosts: ["api.demo.invalid"], revocationStatus: "clear", adoptable: true, trustIntent: false,
        },
      };
      const adapterInstaller: MarketInstaller = {
        preview: async () => ({
          pin: adapterPin, catalog_revision: 1, previewId: "prev-adapter", ready: false,
          packages: [adapterPkg], target: adapterPkg, gateways: [], harnesses: [], issues: [],
          reviews: [{ confirmationId: "rev-adapter", packageId: adapterPin.id, kind: "tools", label: "允许运行社区插件", value: "demo", confirmed: false }],
          changes: [{ packageId: adapterPin.id, target: { kind: "plugin", id: "hikoo.adapter-demo" }, action: "replace", fields: [], confirmed: true }],
        }),
        install: async () => ({ ok: true, target: adapterPkg, packages: [adapterPkg] }),
      };

      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                pin={adapterPin}
                versions={[{ id: adapterPin.id, version: adapterPin.version, commit_sha: adapterPin.commit, content_sha256: adapterPkg.content_sha256 }]}
                installer={adapterInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onViewLocal={(target, pkg) => { viewed.push({ ...target, pkgType: pkg?.type ?? "" }); }}
                onUninstallLocal={async () => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });

      // Installed adapter plugin shows View Local + Uninstall (with ~/.hikoo data-preservation confirmation)
      const viewLocalBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("去本地查看"))[0];
      assert.ok(viewLocalBtn, "expected View Local button for installed plugin adapter");
      const adapterUninstallBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载")[0];
      assert.ok(adapterUninstallBtn, "expected Uninstall button for installed harness_adapter plugin");
      await clickButton(adapterUninstallBtn);
      assert.match(document.body.textContent, /~\/\.hikoo/);
      const adapterCancelBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "取消")[0];
      assert.ok(adapterCancelBtn);
      await clickButton(adapterCancelBtn);
      await clickButton(viewLocalBtn);
      assert.deepEqual(viewed, [{ kind: "plugin", id: "hikoo.adapter-demo", pkgType: "harness_adapter" }]);

      // Installed channel plugin also forwards pkg.type === "channel" to onViewLocal and unlocks in-place Uninstall
      const uninstalledTargets: Array<{ kind: string; id: string }> = [];
      const chanPin: MarketPin = { id: "channels/community-trusted-webhook", version: "1.0.0", commit: "8".repeat(40) };
      const chanPkg: MarketPackage = {
        id: chanPin.id, version: chanPin.version, commit: chanPin.commit, content_sha256: "f".repeat(64),
        name: "Trusted Webhook", type: "channel", source: "community", ownerGithub: "trusteddemo",
        dependency_lock: [], targets: [{ kind: "plugin", id: "community.trusteddemo.community-trusted-webhook" }],
        pluginRelease: {
          pluginId: "community.trusteddemo.community-trusted-webhook", version: "1.0.0", target: "any", targetCompatible: true,
          action: "reinstall", activeVersion: "1.0.0", activeTarget: "any",
          archiveSha256: "e".repeat(64), signatureValid: true,
        },
      };
      const chanInstaller: MarketInstaller = {
        preview: async () => ({
          pin: chanPin, catalog_revision: 1, previewId: "prev-chan", ready: true,
          packages: [chanPkg], target: chanPkg, gateways: [], harnesses: [], reviews: [], issues: [], changes: [],
        }),
        install: async () => ({ ok: true, target: chanPkg, packages: [chanPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="channel-plugin-case"
                pin={chanPin}
                versions={[{ id: chanPin.id, version: chanPin.version, commit_sha: chanPin.commit, content_sha256: chanPkg.content_sha256 }]}
                installer={chanInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onViewLocal={(target, pkg) => { viewed.push({ ...target, pkgType: pkg?.type ?? "" }); }}
                onUninstallLocal={async (target) => { uninstalledTargets.push(target); }}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      const chanViewBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("去本地查看"))[0];
      assert.ok(chanViewBtn, "expected View Local button for installed channel plugin");
      const chanUninstallBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载")[0];
      assert.ok(chanUninstallBtn, "expected Uninstall button for installed channel plugin");
      await clickButton(chanUninstallBtn);
      const confirmChanUninstallBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "确认卸载")[0];
      assert.ok(confirmChanUninstallBtn);
      await clickButton(confirmChanUninstallBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
      assert.deepEqual(uninstalledTargets, [{ kind: "plugin", id: "community.trusteddemo.community-trusted-webhook" }]);
      await clickButton(chanViewBtn);
      assert.deepEqual(viewed.at(-1), { kind: "plugin", id: "community.trusteddemo.community-trusted-webhook", pkgType: "channel" });

      // Anti-lockout: hikoo.market system plugin MUST NOT expose Uninstall button.
      const marketSelfPin: MarketPin = { id: "system-plugins/market", version: "1.0.0", commit: "7".repeat(40) };
      const marketSelfPkg: MarketPackage = {
        id: marketSelfPin.id, version: marketSelfPin.version, commit: marketSelfPin.commit, content_sha256: "b".repeat(64),
        name: "Plugins & Market", type: "system_plugin", source: "official", dependency_lock: [],
        targets: [{ kind: "plugin", id: "hikoo.market" }],
        pluginRelease: {
          pluginId: "hikoo.market", version: "1.0.0", target: "any", targetCompatible: true,
          action: "reinstall", activeVersion: "1.0.0", activeTarget: "any",
          archiveSha256: "e".repeat(64), signatureValid: true,
        },
      };
      const marketSelfInstaller: MarketInstaller = {
        preview: async () => ({
          pin: marketSelfPin, catalog_revision: 1, previewId: "prev-self", ready: true,
          packages: [marketSelfPkg], target: marketSelfPkg, gateways: [], harnesses: [], reviews: [], issues: [], changes: [],
        }),
        install: async () => ({ ok: true, target: marketSelfPkg, packages: [marketSelfPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="market-self-lockout"
                pin={marketSelfPin}
                versions={[{ id: marketSelfPin.id, version: marketSelfPin.version, commit_sha: marketSelfPin.commit, content_sha256: marketSelfPkg.content_sha256 }]}
                installer={marketSelfInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onUninstallLocal={async () => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.equal(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载").length, 0, "hikoo.market must not show Uninstall");

      // Separate secretary template fixture: SOUL.md plain overview, top back button (UX-2), and accurate non-plugin uninstall copy (B2).
      const secretaryPin: MarketPin = { id: "secretary-templates/chief", version: "1.0.0", commit: "8".repeat(40) };
      const secretaryPkg: MarketPackage = {
        id: secretaryPin.id, version: secretaryPin.version, commit: secretaryPin.commit, content_sha256: "c".repeat(64),
        name: "Chief Secretary", type: "secretary_template", source: "official", dependency_lock: [],
        targets: [{ kind: "secretary", id: "chief" }],
        templateInstances: [{ localId: "chief", resourceType: "secretary_template", base: { version: "1.0.0" } }],
        secretarySource: {
          name: "Chief",
          description: "Ops assistant",
          soul: "# 沉稳大管家\n\n先给结论再附清单。\n\n- 严禁未经确认执行破坏性操作\n- 优先核验事实与日志",
          memory: "- 记住用户偏好简洁汇报",
        },
      };
      const secretaryInstaller: MarketInstaller = {
        preview: async () => ({
          pin: secretaryPin, catalog_revision: 1, previewId: "prev-sec", ready: true,
          packages: [secretaryPkg], target: secretaryPkg, gateways: [], harnesses: [], reviews: [], issues: [], changes: [],
        }),
        install: async () => ({ ok: true, target: secretaryPkg, packages: [secretaryPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="secretary-soul-case"
                pin={secretaryPin}
                versions={[{ id: secretaryPin.id, version: secretaryPin.version, commit_sha: secretaryPin.commit, content_sha256: secretaryPkg.content_sha256 }]}
                installer={secretaryInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onUninstallLocal={async () => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.ok(document.body.textContent.includes("秘书人格与工作准则（SOUL.md）"));
      assert.ok(document.body.textContent.includes("沉稳大管家"));
      assert.ok(document.body.textContent.includes("严禁未经确认执行破坏性操作"));
      assert.equal(document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-detail-back").length, 1);
      const secUninstallBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载")[0];
      assert.ok(secUninstallBtn);
      await clickButton(secUninstallBtn);
      assert.ok(document.body.textContent.includes("移除该本机条目定义及其专属配置"));

      // Bull B1: provider_preset reuse without receipt (legacy) displays view-local only (0 Uninstall), keepExisting hides installed box, real receipt shows Uninstall.
      const gwReceiptPin: MarketPin = { id: "provider-presets/anthropic", version: "1.0.0", commit: "9".repeat(40) };
      const gwKeptPkg: MarketPackage = {
        id: gwReceiptPin.id, version: gwReceiptPin.version, commit: gwReceiptPin.commit, content_sha256: "d".repeat(64),
        name: "Anthropic", type: "provider_preset", source: "official", dependency_lock: [],
        targets: [{ kind: "gateway", id: "anthropic" }],
      };
      const gwKeptInstaller: MarketInstaller = {
        preview: async () => ({
          pin: gwReceiptPin, catalog_revision: 1, previewId: "prev-gw-kept", ready: true,
          packages: [gwKeptPkg], target: gwKeptPkg, gateways: [], harnesses: [], reviews: [], issues: [],
          changes: [{ packageId: gwReceiptPin.id, target: { kind: "gateway", id: "anthropic" }, action: "reuse", fields: [], confirmed: true }],
        }),
        install: async () => ({ ok: true, target: gwKeptPkg, packages: [gwKeptPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="gw-reuse-no-receipt"
                pin={gwReceiptPin}
                versions={[{ id: gwReceiptPin.id, version: gwReceiptPin.version, commit_sha: gwReceiptPin.commit, content_sha256: gwKeptPkg.content_sha256 }]}
                installer={gwKeptInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onUninstallLocal={async () => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.ok(document.body.textContent.includes("已安装在本机"), "legacy gateway reuse still renders installed section");
      assert.equal(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载").length, 0, "gateway reuse without receipt must not be uninstallable");

      const gwAdoptedPkg: MarketPackage = {
        ...gwKeptPkg,
        templateInstances: [{ localId: "anthropic", resourceType: "provider_preset", base: { version: "1.0.0" } }],
      };
      const gwAdoptedInstaller: MarketInstaller = {
        preview: async () => ({
          pin: gwReceiptPin, catalog_revision: 1, previewId: "prev-gw-adopted", ready: true,
          packages: [gwAdoptedPkg], target: gwAdoptedPkg, gateways: [], harnesses: [], reviews: [], issues: [], changes: [],
        }),
        install: async () => ({ ok: true, target: gwAdoptedPkg, packages: [gwAdoptedPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="gw-adopted-receipt"
                pin={gwReceiptPin}
                versions={[{ id: gwReceiptPin.id, version: gwReceiptPin.version, commit_sha: gwReceiptPin.commit, content_sha256: gwAdoptedPkg.content_sha256 }]}
                installer={gwAdoptedInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onUninstallLocal={async () => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.equal(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "卸载").length, 1, "adopted gateway with receipt must show Uninstall");

      // MarketPanel Pop-out standalone host routing & hostless fallback toast vs embedded shell.navigate + secretary card SOUL summary
      const navCalls: Array<Record<string, unknown>> = [];
      let rejectStandaloneNav = true;
      const { bridge: panelBridge } = createMockBridge(async (method, params) => {
        if (method === "shell.navigate") {
          navCalls.push(params ?? {});
          if (rejectStandaloneNav) throw new Error("NOT_SUPPORTED");
          return {};
        }
        if (method === "market.list") {
          return {
            catalog_revision: 1,
            items: [{
              id: "secretary-templates/chief", name: "Chief Secretary", summary: "Ops",
              type: "secretary_template", version: "1.0.0", commit_sha: "7".repeat(40), content_sha256: "b".repeat(64),
              source: "official", categories: [], tags: [], dependency_lock: [],
              card_profile: { soul_title: "沉稳大管家", soul_summary: "先给结论再附清单", guidelines: ["先核验事实"] },
            }],
            releases: [{ id: "secretary-templates/chief", version: "1.0.0", commit_sha: "7".repeat(40), content_sha256: "b".repeat(64) }],
            taxonomy: {},
          };
        }
        return {};
      });
      let backed = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={panelBridge} scrollbars="native">
            <PaperToastProvider>
              <MarketPanel bookmark="secretary" surface="standalone" active onBack={() => { backed += 1; }} onInstalled={() => {}} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.ok(document.body.textContent.includes("沉稳大管家"));
      assert.ok(document.body.textContent.includes("先核验事实"));
      const backBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-back")[0];
      assert.ok(backBtn);
      await clickButton(backBtn);
      assert.equal(backed, 1);
      const manageBtnStandalone = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-manage-installed")[0];
      assert.ok(manageBtnStandalone);
      await clickButton(manageBtnStandalone);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      assert.deepEqual(navCalls, [{ pageId: "market", tab: "installed" }]);
      assert.ok(document.body.textContent.includes("当前为独立应用窗口"));

      navCalls.length = 0;
      rejectStandaloneNav = false;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={panelBridge} scrollbars="native">
            <PaperToastProvider>
              <MarketPanel bookmark="secretary" surface="embedded" active onInstalled={() => {}} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      const manageBtnEmbedded = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-manage-installed")[0];
      assert.ok(manageBtnEmbedded);
      await clickButton(manageBtnEmbedded);
      assert.deepEqual(navCalls, [{ pageId: "market", tab: "installed" }]);

      // Re-render adapter panel to test T2-R10 security confirmation dialog
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="adapter-security-case"
                pin={adapterPin}
                versions={[{ id: adapterPin.id, version: adapterPin.version, commit_sha: adapterPin.commit, content_sha256: adapterPkg.content_sha256 }]}
                installer={adapterInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onViewLocal={(target, pkg) => { viewed.push({ ...target, pkgType: pkg?.type ?? "" }); }}
                onUninstallLocal={async () => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });

      // T2-R10: opening security dialog shows signature verification, trust status, SPKI short fingerprint, and no duplicate review list
      const primaryAdapterBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "market-install-primary")[0];
      assert.ok(primaryAdapterBtn);
      await clickButton(primaryAdapterBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.match(document.body.textContent, /宿主验签/);
      assert.match(document.body.textContent, /1234567890abcdef/);
      assert.match(document.body.textContent, /已信任/);
      assert.equal(document.body.findAll((el) => el.className.includes("market-security-review-list")).length, 0);

      // T2-R4 (stale choice pruning on localId change) + T2-R11 (auto-isolated removes dead switch-back button)
      const seenOptions: Array<Record<string, unknown> | undefined> = [];
      const conflictPin: MarketPin = { id: "identity-templates/writer", version: "2.0.0", commit: "5".repeat(40) };
      const conflictPkg: MarketPackage = {
        id: conflictPin.id, version: conflictPin.version, commit: conflictPin.commit, content_sha256: "a".repeat(64),
        name: "Writer", type: "identity_template", source: "official", dependency_lock: [],
        targets: [{ kind: "identity", id: "writer-a" }],
        browserProfile: { status: "auto-isolated", localId: "writer-2", collidedLocalId: "writer" },
      };
      const conflictInstaller: MarketInstaller = {
        preview: async (req) => {
          seenOptions.push(req.options as Record<string, unknown> | undefined);
          return {
            pin: conflictPin, catalog_revision: 1, previewId: "prev-conflict", ready: true,
            packages: [conflictPkg], target: conflictPkg, gateways: [], harnesses: [], reviews: [], issues: [],
            changes: [{ packageId: conflictPin.id, target: { kind: "identity", id: req.options?.localIds?.[conflictPin.id] ?? "writer-a" }, action: "replace", fields: [], confirmed: false, collision: true, canKeepExisting: true, suggestedLocalId: "writer-b" }],
            upgrades: [{
              packageId: conflictPin.id, type: "identity_template", name: "Writer", localId: req.options?.localIds?.[conflictPin.id] ?? "writer-a",
              baseVersion: "1.0.0", targetVersion: "2.0.0", status: "conflicts",
              fields: [{ id: "name", path: "name", kind: "conflict", base: "v1", local: "custom-A", upstream: "v2", defaultChoice: null }],
            }],
          };
        },
        install: async () => ({ ok: true, target: conflictPkg, packages: [conflictPkg] }),
      };

      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="conflict-case"
                pin={conflictPin}
                versions={[{ id: conflictPin.id, version: conflictPin.version, commit_sha: conflictPin.commit, content_sha256: conflictPkg.content_sha256 }]}
                installer={conflictInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });

      // T2-R11: dead switch-back button MUST NOT exist
      assert.equal(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("改回 writer")).length, 0);

      // Select "采纳新版" for copy A, then switch target via "另存为新副本（writer-b）": stale choice MUST be cleared!
      const useUpstreamRadio = document.body.findAll((el) => el.tagName === "INPUT" && getReactProps(el)?.type === "radio")[1];
      assert.ok(useUpstreamRadio, "expected use-upstream radio input");
      const radioOnChange = getReactProps(useUpstreamRadio)?.onChange as (() => void) | undefined;
      await act(async () => { radioOnChange?.(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
      assert.deepEqual((seenOptions.at(-1)?.choices as Record<string, unknown> | undefined)?.[conflictPin.id], { name: "use-upstream" });

      const saveCopyBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("另存为新副本（writer-b）"))[0];
      assert.ok(saveCopyBtn, "expected save as new copy button");
      await clickButton(saveCopyBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
      assert.equal((seenOptions.at(-1)?.localIds as Record<string, string> | undefined)?.[conflictPin.id], "writer-b");
      assert.equal((seenOptions.at(-1)?.choices as Record<string, unknown> | undefined)?.[conflictPin.id], undefined, "switching local copy MUST clear stale choices");

      // T2-R4 + D1 R2: keepExistingPkg MUST preserve explicit localIds[pkgId] instead of deleting it
      const keepBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("保留本机现有配置"))[0];
      if (keepBtn) {
        await clickButton(keepBtn);
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
        assert.equal((seenOptions.at(-1)?.localIds as Record<string, string> | undefined)?.[conflictPin.id], "writer-b");
        assert.deepEqual(seenOptions.at(-1)?.keepExisting, [conflictPin.id]);
      }

      // T2-R1 (multi-copy MARKET_COPY_REQUIRED suppression) + T2-R2 (provider_preset gateway reuse fallback)
      const gwPin: MarketPin = { id: "provider-presets/cerebras", version: "1.0.0", commit: "6".repeat(40) };
      const gwPkg: MarketPackage = {
        id: gwPin.id, version: gwPin.version, commit: gwPin.commit, content_sha256: "b".repeat(64),
        name: "Cerebras", type: "provider_preset", source: "official", dependency_lock: [],
        targets: [{ kind: "gateway", id: "cerebras" }],
      };
      const gwInstaller: MarketInstaller = {
        preview: async () => ({
          pin: gwPin, catalog_revision: 1, previewId: "prev-gw", ready: true,
          packages: [gwPkg], target: gwPkg, gateways: [], harnesses: [], reviews: [], issues: [],
          changes: [{ packageId: gwPin.id, target: { kind: "gateway", id: "cerebras" }, action: "reuse", fields: [], confirmed: true }],
        }),
        install: async () => ({ ok: true, target: gwPkg, packages: [gwPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="gw-reuse-case"
                pin={gwPin}
                versions={[{ id: gwPin.id, version: gwPin.version, commit_sha: gwPin.commit, content_sha256: gwPkg.content_sha256 }]}
                installer={gwInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onViewLocal={(target, pkg) => { viewed.push({ ...target, pkgType: pkg?.type ?? "" }); }}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.match(document.body.textContent, /已安装在本机/);
      assert.match(document.body.textContent, /去本地查看/);
      assert.doesNotMatch(document.body.textContent, /下载并安装/);

      const multiPin: MarketPin = { id: "mcps/community-audit", version: "1.0.0", commit: "7".repeat(40) };
      const multiPkg: MarketPackage = {
        id: multiPin.id, version: multiPin.version, commit: multiPin.commit, content_sha256: "c".repeat(64),
        name: "Community Audit", type: "mcp", source: "community", ownerGithub: "community-demo", dependency_lock: [],
        targets: [],
        mcpInstances: [
          { localId: "community-audit", base: { version: "1.0.0" } },
          { localId: "community-audit-t2", base: { version: "1.0.0" } },
        ],
      };
      const multiInstaller: MarketInstaller = {
        preview: async () => ({
          pin: multiPin, catalog_revision: 1, previewId: "prev-multi", ready: false,
          packages: [multiPkg], target: multiPkg, gateways: [], harnesses: [], reviews: [],
          issues: [{ code: "MARKET_COPY_REQUIRED", message: "请选择要操作的本机副本，或另填本机 ID。" }],
          changes: [],
        }),
        install: async () => ({ ok: true, target: multiPkg, packages: [multiPkg] }),
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <MarketInstallPanel
                key="multi-copy-case"
                pin={multiPin}
                versions={[{ id: multiPin.id, version: multiPin.version, commit_sha: multiPin.commit, content_sha256: multiPkg.content_sha256 }]}
                installer={multiInstaller}
                onSelect={() => {}}
                active
                onCancel={() => {}}
                onInstalled={() => {}}
                onBusy={() => {}}
                onViewLocal={(target, pkg) => { viewed.push({ ...target, pkgType: pkg?.type ?? "" }); }}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
      assert.match(document.body.textContent, /community-audit-t2/);
      assert.doesNotMatch(document.body.textContent, /MARKET_COPY_REQUIRED/);
      assert.doesNotMatch(document.body.textContent, /安装前需处理/);

      await act(async () => { root.unmount(); });
    });
  });

  it("enables unified launch for pure desktop & dual-capability engines and enforces route/combo boundaries in DOM", async () => {
    await withFakeDom(async ({ container, document }) => {
      const invoked: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
      const launched: IdentityQuickLaunchResult[] = [];
      const baseCaps = {
        detect: true,
        launch: true,
        resume: true,
        interrupt: true,
        history: true,
        mcp: true,
        skills: true,
        modelOverride: true,
        isolatedProfile: true,
      };
      const cursorHarness: HarnessEntry = {
        id: "cursor",
        name: "Cursor",
        targetId: "cursor-desktop",
        entryPath: "/Applications/Cursor.app",
        available: true,
        granted: true,
        approvalState: "granted",
        resolvedEntry: "/Applications/Cursor.app",
        usedBy: [],
      };
      const codexHarness: HarnessEntry = {
        id: "codex",
        name: "Codex",
        targetId: "codex-cli",
        entryPath: "/usr/local/bin/codex",
        available: true,
        granted: true,
        approvalState: "granted",
        resolvedEntry: "/usr/local/bin/codex",
        usedBy: [],
      };
      const adapters: HarnessAdapterSummary[] = [
        {
          targetId: "cursor-desktop",
          displayName: "Cursor",
          kind: "desktop",
          capabilities: { ...baseCaps, openTui: false, openDesktop: true, openDesktopDirectory: true },
        },
        {
          targetId: "antigravity-desktop",
          displayName: "Antigravity",
          kind: "desktop",
          capabilities: { ...baseCaps, openTui: false, openDesktop: true, openDesktopDirectory: false },
        },
        {
          targetId: "codex-cli",
          displayName: "Codex",
          kind: "cli",
          capabilities: { ...baseCaps, openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true },
        },
      ];
      const capabilitiesByTarget: Record<string, AdapterCapabilitySummary> = Object.fromEntries(
        adapters.map((a) => [
          a.targetId,
          {
            modelOverride: a.capabilities?.modelOverride ?? true,
            openTui: a.capabilities?.openTui,
            tuiResume: a.capabilities?.tuiResume,
            openDesktop: a.capabilities?.openDesktop,
            openDesktopDirectory: a.capabilities?.openDesktopDirectory,
            supportedModelProtocols: ["openai-responses" as const],
          },
        ]),
      );

      let desktopOpenResult: { opened: boolean; directoryApplied?: boolean } | null = null;
      const { bridge } = createMockBridge(async (method, params) => {
        invoked.push({ method, params });
        if (method === "core.identities.catalog") {
          return {
            identities: [
              {
                ref: { harness: "cursor" },
                id: "cursor",
                name: "Cursor",
                default: true,
                harnessId: "cursor",
                targetId: "cursor-desktop",
                userTags: [],
                fromMarket: false,
                marketCategories: [],
                issues: [],
                document: { specVersion: "1", harness: "cursor" },
              },
              {
                ref: { harness: "antigravity" },
                id: "antigravity",
                name: "Antigravity",
                default: true,
                harnessId: "antigravity",
                targetId: "antigravity-desktop",
                userTags: [],
                fromMarket: false,
                marketCategories: [],
                issues: [],
                document: { specVersion: "1", harness: "antigravity" },
              },
              {
                ref: { identity: "codex-gw" },
                id: "codex-gw",
                name: "Codex Gateway",
                default: false,
                harnessId: "codex",
                targetId: "codex-cli",
                gateway: "gw-1",
                userTags: [],
                fromMarket: false,
                marketCategories: [],
                issues: [],
                document: { specVersion: "1", harness: "codex", gateway: "gw-1" },
              },
            ],
            adapterCapabilities: capabilitiesByTarget,
            issues: [],
            tools: [],
            gateways: [],
          };
        }
        if (method === "harnesses.list") {
          return { harnesses: [cursorHarness, codexHarness], adapters };
        }
        if (method === "locations.terminalApps") {
          return { apps: [{ id: "terminal", name: "Terminal", launchable: true }], defaultApp: "terminal" };
        }
        if (method === "locations.openDesktop") {
          return desktopOpenResult ?? { opened: true, directoryApplied: params?.cwd ? true : undefined };
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);

      // 1. HarnessBaseDetail for pure desktop Cursor -> top-bar Launch button MUST be enabled!
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <HarnessBaseDetail
              harness={cursorHarness}
              adapters={adapters}
              derivedChildren={[]}
              issues={[]}
              notice={null}
              busyKey={null}
              nativeAssets={null}
              nativeLoading={false}
              nativeBusy={false}
              isMobile={false}
              onBack={() => {}}
              onApprove={() => {}}
              onSaved={async () => {}}
              onRequestRemove={() => {}}
              onSyncNative={() => {}}
              onRefreshQuota={() => {}}
              onAccountsChanged={() => {}}
              onDirtyChange={() => {}}
              onSelectDerived={() => {}}
              onCreateDerived={() => {}}
              onLaunch={() => {}}
              onOpenDesktop={() => {}}
              onOpenShellDebug={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      const baseLaunchBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "launch-base-identity",
      )[0];
      assert.ok(baseLaunchBtn, "expected base launch button");
      assert.equal(baseLaunchBtn.getAttribute("disabled"), null, "pure desktop base harness launch must be enabled");

      // 2. IdentityDerivedDetail for dual-capability Codex + gateway -> top-bar Launch ENABLED, desktop shortcut DISABLED with boundary!
      const codexGwItem = normalizeWorkbenchItem({
        ref: { identity: "codex-gw" },
        id: "codex-gw",
        name: "Codex Gateway",
        default: false,
        harnessId: "codex",
        targetId: "codex-cli",
        gateway: "gw-1",
        userTags: [],
        fromMarket: false,
        marketCategories: [],
        issues: [],
        document: { specVersion: "1", harness: "codex", name: "Codex Gateway", gateway: "gw-1" },
      });
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <IdentityDerivedDetail
              creating={false}
              selected={codexGwItem}
              draft={createDraftFromIdentity("codex", codexGwItem)}
              basicDirty={false}
              toolsPromptDirty={false}
              draftChangeToken={1}
              saving={false}
              busyKey={null}
              checkingAccountId={null}
              notice={null}
              harnesses={[cursorHarness, codexHarness]}
              adaptersByTarget={new Map(adapters.map((a) => [a.targetId, a]))}
              adapterCapabilities={capabilitiesByTarget}
              tools={[]}
              gateways={[{ id: "gw-1", name: "GW", protocol: "openai-responses", protocols: ["openai-responses"] }]}
              gatewaysById={new Map([["gw-1", { id: "gw-1", name: "GW", protocol: "openai-responses", protocols: ["openai-responses"] }]])}
              accounts={[]}
              accountsById={new Map()}
              harnessQuotasById={new Map()}
              allTags={[]}
              isMobile={false}
              onBack={() => {}}
              onCancelCreate={() => {}}
              onDraftChange={() => {}}
              onCreateSave={() => {}}
              onJumpBase={() => {}}
              onRefreshAccountStatus={() => {}}
              onReloadAccounts={() => {}}
              onRefreshCatalog={() => {}}
              onCopy={() => {}}
              onRemove={() => {}}
              onLaunch={() => {}}
              onOpenDesktop={() => {}}
              onOpenBrowser={() => {}}
              onOpenShellDebug={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      const derivedLaunchBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "launch-derived-identity",
      )[0];
      assert.ok(derivedLaunchBtn, "expected derived launch button");
      assert.equal(derivedLaunchBtn.getAttribute("disabled"), null, "dual-capability gateway identity must keep CLI launch enabled");
      const supplyBeforeModel = document.body.findAll(
        (el) =>
          el.classList.contains("sp-idw-supply-box") ||
          ((el.tagName === "INPUT" || el.getAttribute("role") === "combobox") &&
            (el.getAttribute("id") ?? "").endsWith("-model")),
      );
      assert.equal(supplyBeforeModel.length, 2, "expected both supply box and model input");
      assert.ok(
        supplyBeforeModel[0]?.classList.contains("sp-idw-supply-box"),
        "supply mode box must render before model override field",
      );

      // 3. IdentityQuickLaunchDialog for pure desktop Cursor with directory -> auto-selects native-desktop & invokes locations.openDesktop with cwd
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <IdentityQuickLaunchDialog
              mode="identity"
              open
              identity={{ harness: "cursor" }}
              defaultCwd="/work/demo"
              onClose={() => {}}
              onLaunched={(res) => { launched.push(res); }}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      const bodyEl = document.body.findAll((el) => el.getAttribute("data-quick-launch-mode") === "identity")[0];
      assert.equal(bodyEl?.getAttribute("data-launch-target"), "native-desktop");
      assert.equal(
        document.body.findAll((el) => el.getAttribute("aria-label") === "启动方式").length,
        0,
        "pure-desktop single-option launch target select must stay hidden (Bear-B2)",
      );
      const submitBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quick-launch-submit",
      )[0];
      assert.ok(submitBtn && submitBtn.getAttribute("disabled") === null, "pure desktop quick-launch submit should be enabled");
      await clickButton(submitBtn);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      const desktopCall = invoked.find((c) => c.method === "locations.openDesktop");
      assert.deepEqual(desktopCall?.params, { harness: "cursor", cwd: "/work/demo" });
      assert.equal(launched[0]?.mode, "desktop");
      assert.equal(launched[0]?.directoryApplied, true);

      // 4. IdentityQuickLaunchDialog for Antigravity (openDesktopDirectory: false) -> hides cwd, shows no-dir notice, omits cwd on launch
      invoked.length = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <IdentityQuickLaunchDialog
              mode="identity"
              open={false}
              identity={{ harness: "antigravity" }}
              onClose={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <IdentityQuickLaunchDialog
              mode="identity"
              open
              identity={{ harness: "antigravity" }}
              defaultCwd="/work/ignored"
              onClose={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      assert.match(document.body.textContent, /不支持直接按目录打开/);
      assert.equal(
        document.body.findAll((el) => el.getAttribute("aria-label") === "启动方式").length,
        0,
        "pure-desktop no-dir dialog must hide single-option target select",
      );
      const agSubmit = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quick-launch-submit",
      )[0];
      await clickButton(agSubmit);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.deepEqual(invoked.find((c) => c.method === "locations.openDesktop")?.params, { harness: "antigravity" });

      // 5. Bull-10 UI guard + zero-jitter toast red line: opened: false surfaces toast alert & keeps dialog open without inline alert
      desktopOpenResult = { opened: false, directoryApplied: false };
      let closedOnFailure = false;
      let launchedOnFailure = false;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <IdentityQuickLaunchDialog
                mode="identity"
                open={false}
                identity={{ harness: "cursor" }}
                onClose={() => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <IdentityQuickLaunchDialog
                mode="identity"
                open
                identity={{ harness: "cursor" }}
                defaultCwd="/work/fail"
                onClose={() => { closedOnFailure = true; }}
                onLaunched={() => { launchedOnFailure = true; }}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      const failSubmit = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quick-launch-submit",
      )[0];
      await clickButton(failSubmit);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(closedOnFailure, false, "dialog must stay open when openDesktop returns opened: false");
      assert.equal(launchedOnFailure, false, "onLaunched must not fire when openDesktop returns opened: false");
      const inlineFailWrap = document.body.findAll((el) => el.hasAttribute("data-iql-action-error"))[0];
      const inlineFailAlert = inlineFailWrap?.findAll((el) => el.getAttribute("role") === "alert")[0];
      assert.ok(inlineFailAlert, "launch failure must surface via inline error notice above footer");
      assert.match(inlineFailAlert.textContent, /未能打开原生桌面端/);
      assert.equal(
        document.body.findAll((el) => el.classList.contains("sp-toast") && el.getAttribute("role") === "alert").length,
        0,
        "launch failure must NOT pop a bottom-right PaperToast alert over the submit button",
      );
      desktopOpenResult = null;

      // 6. Bear-B1: pure-desktop no-dir Launch tab primary button invokes onOpenDesktop directly with no duplicate desktop button
      const agHarness: HarnessEntry = {
        ...cursorHarness,
        id: "antigravity",
        name: "Antigravity",
        targetId: "antigravity-desktop",
        entryPath: "/Applications/Antigravity.app",
        resolvedEntry: "/Applications/Antigravity.app",
      };
      let agDirectOpenCount = 0;
      let agDialogLaunchCount = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <HarnessBaseDetail
              harness={agHarness}
              adapters={adapters}
              derivedChildren={[]}
              issues={[]}
              notice={null}
              busyKey={null}
              nativeAssets={null}
              nativeLoading={false}
              nativeBusy={false}
              isMobile={false}
              requestedSubTab={{ seq: 1, tab: "launch" }}
              onBack={() => {}}
              onApprove={() => {}}
              onSaved={async () => {}}
              onRequestRemove={() => {}}
              onSyncNative={() => {}}
              onRefreshQuota={() => {}}
              onAccountsChanged={() => {}}
              onDirtyChange={() => {}}
              onSelectDerived={() => {}}
              onCreateDerived={() => {}}
              onLaunch={() => { agDialogLaunchCount += 1; }}
              onOpenDesktop={() => { agDirectOpenCount += 1; }}
              onOpenShellDebug={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      const agPrimaryLaunch = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "launch-base-cli",
      )[0];
      assert.ok(agPrimaryLaunch, "expected launch tab primary button for Antigravity");
      await clickButton(agPrimaryLaunch);
      assert.equal(agDirectOpenCount, 1, "pure-desktop no-dir primary button must call onOpenDesktop directly");
      assert.equal(agDialogLaunchCount, 0, "pure-desktop no-dir primary button must not open empty modal");
      assert.equal(
        document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "打开原生桌面端").length,
        0,
        "must not render duplicate secondary Open Desktop App button when primary already invokes desktop directly",
      );

      await act(async () => { root.unmount(); });
    });
  });

  it("honestly degrades DefaultTerminalSettingRow, IdentityQuickLaunchDialog, and CliWorkbench on Windows", async () => {
    await withFakeDom(async ({ document, container }) => {
      const invoked: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let savedPrefs: UiPreferences = { ...DEFAULT_PREFS, defaultTerminalApp: "cli-workbench" };
      const winApps = [
        { id: "windows-terminal" as const, name: "Windows Terminal", launchable: true },
        { id: "powershell" as const, name: "PowerShell", launchable: true },
      ];
      const baseBridge = createMockBridge(async (method, params) => {
        invoked.push({ method, params });
        if (method === "locations.terminalApps") {
          return { apps: winApps, defaultApp: "windows-terminal", embeddedSupported: false };
        }
        if (method === "terminal.list") return { sessions: [] };
        if (method === "core.identities.catalog") {
          return {
            identities: [
              {
                ref: { harness: "claude" },
                id: "claude",
                name: "Claude Code",
                default: true,
                targetId: "claude-code-cli",
                harnessId: "claude",
                issues: [],
                document: { specVersion: "1", harness: "claude" },
              },
            ],
            adapterCapabilities: {
              "claude-code-cli": { openTui: true, tuiResume: true, openDesktop: false },
            },
            issues: [],
            tools: [],
            gateways: [],
          };
        }
        if (method === "harnesses.list") {
          return {
            harnesses: [{ id: "claude", name: "Claude Code", targetId: "claude-code-cli", entryPath: "C:\\Tools\\claude.exe" }],
            adapters: [{ targetId: "claude-code-cli", capabilities: { openTui: true, tuiResume: true, openDesktop: false } }],
          };
        }
        if (method === "sessions.openTuiExternal") {
          return { opened: true, terminalApp: "windows-terminal", recordId: "rec-win-1", nativeSessionId: null };
        }
        if (method === "sessions.openTui") {
          throw new Error("sessions.openTui must never be invoked on Windows");
        }
        return {};
      }).bridge;
      const winBridge: UiBridge = {
        ...baseBridge,
        platform: "win32",
        homeDir: "C:\\Users\\demo",
        getPreferences: async () => savedPrefs,
        setPreferences: async (patch) => {
          savedPrefs = { ...savedPrefs, ...patch };
          return savedPrefs;
        },
      };

      const flushMicrotasks = async (rounds = 8) => {
        for (let i = 0; i < rounds; i += 1) await Promise.resolve();
      };
      const root = createRoot(container as unknown as Element);

      // 1. DefaultTerminalSettingRow disables cli-workbench, defaults check to auto on Windows, and allows Windows Terminal
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={winBridge} scrollbars="native">
            <DefaultTerminalSettingRow />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const radios = document.body.findAll((el) => {
        if (el.tagName !== "INPUT") return false;
        const props = getReactProps(el);
        return props?.name === "sp-setting-defaultTerminalApp" || el.getAttribute("name") === "sp-setting-defaultTerminalApp";
      });
      const radioVal = (el: FakeElement) => String(getReactProps(el)?.value ?? (el.value || el.getAttribute("value") || ""));
      const wbRadio = radios.find((el) => radioVal(el) === "cli-workbench");
      const autoRadio = radios.find((el) => radioVal(el) === "auto");
      const wtRadio = radios.find((el) => radioVal(el) === "windows-terminal");
      const psRadio = radios.find((el) => radioVal(el) === "powershell");
      assert.equal(wbRadio?.disabled, true, "cli-workbench radio must be disabled when ConPTY is unavailable");
      assert.equal(getReactProps(autoRadio!)?.checked, true, "auto radio should be checked by default when degraded");
      assert.equal(wtRadio?.disabled, false, "windows-terminal radio must be enabled on Windows");
      assert.equal(psRadio?.disabled, false, "powershell radio must be enabled on Windows");
      assert.match(document.body.textContent, /当前环境不可用|无法启用内置终端/);
      assert.doesNotMatch(document.body.textContent, /ConPTY|Job Object|直连 Socket|\bhelper\b/i);

      // UX-09: macOS DefaultTerminalSettingRow disambiguates system Terminal from built-in Terminal drawer
      const macTermBridge = {
        ...winBridge,
        platform: "darwin",
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "locations.terminalApps") {
            return {
              apps: [{ id: "terminal", name: "Terminal", launchable: true }],
              defaultApp: "terminal",
              embeddedSupported: true,
            } as T;
          }
          return winBridge.invoke<T>(method, params);
        },
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={macTermBridge} scrollbars="native">
            <DefaultTerminalSettingRow />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      assert.match(document.body.textContent, /Terminal\.app/);

      // 2. IdentityQuickLaunchDialog auto-routes to sessions.openTuiExternal when degraded
      let launchedResult: IdentityQuickLaunchResult | null = null;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={winBridge} scrollbars="native">
            <IdentityQuickLaunchDialog
              mode="identity"
              identity={{ harness: "claude" }}
              defaultCwd="C:\\Users\\demo\\repo"
              open
              onClose={() => {}}
              onLaunched={(res) => { launchedResult = res; }}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      assert.match(document.body.textContent, /无法启用内置终端/);
      assert.match(document.body.textContent, /系统级目录写锁定/);
      assert.match(document.body.textContent, /绕过代理|直接联网/);
      assert.doesNotMatch(document.body.textContent, /ConPTY|Job Object|直连 Socket|\bhelper\b/i);
      const submitBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quick-launch-submit",
      )[0];
      assert.ok(submitBtn && !submitBtn.disabled, "quick launch submit should be enabled with external terminal");
      await clickButton(submitBtn);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(invoked.some((c) => c.method === "sessions.openTui"), false);
      const extCall = invoked.find((c) => c.method === "sessions.openTuiExternal");
      assert.ok(extCall, "expected sessions.openTuiExternal call");
      assert.equal(extCall.params?.terminalApp, "auto");
      assert.equal((launchedResult as IdentityQuickLaunchResult | null)?.mode, "external");

      // 3. CliWorkbench renders Windows external-terminal notice and launches card via sessions.openTuiExternal
      const here = dirname(fileURLToPath(import.meta.url));
      const tmpCliBundle = join(tmpdir(), `.tmp-cli-workbench-win-${process.pid}-${randomUUID()}.mjs`);
      let CliWorkbench!: ComponentType<{
        surface: "host" | "standalone";
        active: boolean;
        prefillCwd?: { seq: number; cwd: string } | null;
      }>;
      try {
        await build({
          entryPoints: [join(here, "../terminal/CliWorkbench.js")],
          bundle: true,
          format: "esm",
          platform: "node",
          target: "es2022",
          outfile: tmpCliBundle,
          plugins: [
            {
              name: "stub-xterm-and-share-react",
              setup(b) {
                b.onResolve({ filter: /^@xterm\// }, () => ({ path: "xterm", namespace: "stub" }));
                b.onResolve({ filter: /^(react($|\/)|react-dom($|\/)|@hikoo-core\/ai-law-contracts$)/ }, (args) => ({
                  path: import.meta.resolve(args.path),
                  external: true,
                }));
                b.onResolve({ filter: /^\.\.\/(i18n|react\/)/ }, (args) => ({
                  path: pathToFileURL(join(dirname(args.importer), args.path)).href,
                  external: true,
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
        });
        ({ CliWorkbench } = (await import(pathToFileURL(tmpCliBundle).href)) as { CliWorkbench: typeof CliWorkbench });
      } finally {
        await rm(tmpCliBundle, { force: true });
      }
      invoked.length = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={winBridge} scrollbars="native">
            <PaperToastProvider>
              <CliWorkbench surface="host" active prefillCwd={{ seq: 1, cwd: "C:\\Users\\demo\\repo" }} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      assert.match(document.body.textContent, /外部终端模式/);
      assert.match(document.body.textContent, /Windows Terminal/);
      const cardBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.className.includes("sp-cli-recent-card"),
      )[0];
      assert.ok(cardBtn && !cardBtn.disabled, "expected launchable identity card");
      await clickButton(cardBtn);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(invoked.some((c) => c.method === "sessions.openTui"), false);
      const wbExtCall = invoked.find((c) => c.method === "sessions.openTuiExternal");
      assert.ok(wbExtCall, "clicking identity card on Windows must invoke sessions.openTuiExternal");
      assert.equal(wbExtCall.params?.terminalApp, "windows-terminal");
      assert.match(document.body.textContent, /已在外部终端（Windows Terminal）打开/);
      assert.equal(
        document.body.findAll((el) => el.attributes.has("data-cli-launch-notice")).length,
        0,
        "external launch receipt must render in PaperToast without inserting inline sp-term-banner",
      );

      // 4. ConPTY-enabled Windows branch: cli-workbench enabled, direct sessions.openTui works, and runtime degradation flips back cleanly
      const enabledInvoked: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let failOpenTuiWithConpty = false;
      const enabledBase = createMockBridge(async (method, params) => {
        enabledInvoked.push({ method, params });
        if (method === "locations.terminalApps") {
          return { apps: winApps, defaultApp: "windows-terminal", embeddedSupported: true };
        }
        if (method === "terminal.list") return { sessions: [] };
        if (method === "core.identities.catalog") {
          return {
            identities: [
              {
                ref: { harness: "claude" },
                id: "claude",
                name: "Claude Code",
                default: true,
                targetId: "claude-code-cli",
                harnessId: "claude",
                issues: [],
                document: { specVersion: "1", harness: "claude" },
              },
            ],
            adapterCapabilities: {
              "claude-code-cli": { openTui: true, tuiResume: true, openDesktop: false },
            },
            issues: [],
            tools: [],
            gateways: [],
          };
        }
        if (method === "harnesses.list") {
          return {
            harnesses: [{ id: "claude", name: "Claude Code", targetId: "claude-code-cli", entryPath: "C:\\Tools\\claude.exe" }],
            adapters: [{ targetId: "claude-code-cli", capabilities: { openTui: true, tuiResume: true, openDesktop: false } }],
          };
        }
        if (method === "sessions.openTui") {
          if (failOpenTuiWithConpty) {
            throw { code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED", conptyDegraded: true } };
          }
          return {
            session: {
              terminalId: "term-win-conpty-1",
              kind: "tui",
              title: "Claude Code",
              cwd: String(params?.cwd ?? "C:\\Users\\demo\\repo"),
              cols: 80,
              rows: 24,
              status: "running",
              createdAt: "2026-12-26T00:00:00.000Z",
              meta: { workbench: true, harnessId: "claude", identityName: "Claude Code" },
            },
            mode: "attach",
            nativeSessionId: null,
          };
        }
        if (method === "terminal.attach") {
          return {
            session: {
              terminalId: "term-win-conpty-1",
              kind: "tui",
              title: "Claude Code",
              cwd: "C:\\Users\\demo\\repo",
              cols: 80,
              rows: 24,
              status: "running",
              createdAt: "2026-12-26T00:00:00.000Z",
              meta: { workbench: true, harnessId: "claude", identityName: "Claude Code" },
            },
            replay: "",
            seq: 0,
            attachId: "att-win-1",
          };
        }
        return {};
      }).bridge;
      const winEnabledBridge: UiBridge = {
        ...enabledBase,
        platform: "win32",
        homeDir: "C:\\Users\\demo",
        getPreferences: async () => ({ ...DEFAULT_PREFS, defaultTerminalApp: "cli-workbench" }),
        setPreferences: async (patch) => ({ ...DEFAULT_PREFS, defaultTerminalApp: "cli-workbench", ...patch }),
      };

      // 4a. DefaultTerminalSettingRow enables cli-workbench on ConPTY-capable Windows
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={winEnabledBridge} scrollbars="native">
            <DefaultTerminalSettingRow />
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const enabledRadios = document.body.findAll((el) => {
        if (el.tagName !== "INPUT") return false;
        const props = getReactProps(el);
        return props?.name === "sp-setting-defaultTerminalApp" || el.getAttribute("name") === "sp-setting-defaultTerminalApp";
      });
      const enabledWbRadio = enabledRadios.find((el) => radioVal(el) === "cli-workbench");
      assert.equal(enabledWbRadio?.disabled, false, "cli-workbench radio must be enabled when Windows ConPTY is available");
      assert.equal(getReactProps(enabledWbRadio!)?.checked, true, "cli-workbench radio should stay checked on ConPTY-capable Windows");
      assert.doesNotMatch(document.body.textContent, /当前环境不可用/);

      // 4b. CliWorkbench launches directly via sessions.openTui on ConPTY-capable Windows
      enabledInvoked.length = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={winEnabledBridge} scrollbars="native">
            <PaperToastProvider>
              <CliWorkbench surface="host" active prefillCwd={{ seq: 2, cwd: "C:\\Users\\demo\\repo" }} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      assert.doesNotMatch(document.body.textContent, /外部终端模式/);
      assert.match(document.body.textContent, /系统级目录写锁定/);
      assert.doesNotMatch(document.body.textContent, /ConPTY|Job Object|直连 Socket|\bhelper\b/i);
      const enabledCardBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.className.includes("sp-cli-recent-card"),
      )[0];
      assert.ok(enabledCardBtn && !enabledCardBtn.disabled, "expected launchable card on ConPTY-capable Windows");
      await clickButton(enabledCardBtn);
      await act(async () => { await flushMicrotasks(); });
      const openTuiCall = enabledInvoked.find((c) => c.method === "sessions.openTui");
      assert.ok(openTuiCall, "clicking identity card on ConPTY-capable Windows must invoke sessions.openTui");
      assert.equal(openTuiCall.params?.cwd, "C:\\Users\\demo\\repo");
      assert.equal(enabledInvoked.some((c) => c.method === "sessions.openTuiExternal"), false);

      // 4c. Runtime ConPTY failure (TERMINAL_PLATFORM_UNSUPPORTED) degrades CliWorkbench to external mode cleanly
      failOpenTuiWithConpty = true;
      enabledInvoked.length = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={winEnabledBridge} scrollbars="native">
            <PaperToastProvider>
              <CliWorkbench key="degrade-check" surface="host" active prefillCwd={{ seq: 3, cwd: "C:\\Users\\demo\\repo" }} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const degradeCardBtn = document.body.findAll(
        (el) => el.tagName === "BUTTON" && el.className.includes("sp-cli-recent-card"),
      )[0];
      assert.ok(degradeCardBtn);
      await clickButton(degradeCardBtn);
      await act(async () => { await flushMicrotasks(); });
      assert.match(document.body.textContent, /外部终端模式/, "runtime TERMINAL_PLATFORM_UNSUPPORTED must degrade CliWorkbench to external mode");

      // BULL-09 (1): IdentityQuickLaunchDialog Debug Shell degrades on TERMINAL_PLATFORM_UNSUPPORTED
      // and routes the second click to mode="external" instead of repeating embedded/workbench.
      let failShellOnce = true;
      const shellCalls: Array<Record<string, unknown> | undefined> = [];
      const shellRetryBridge = {
        ...winEnabledBridge,
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "locations.openTerminal") {
            shellCalls.push(params);
            if (failShellOnce) {
              failShellOnce = false;
              throw { code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED", conptyDegraded: true } };
            }
            return { opened: true, mode: "external" } as T;
          }
          return winEnabledBridge.invoke<T>(method, params);
        },
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={shellRetryBridge} scrollbars="native">
            <PaperToastProvider>
              <IdentityQuickLaunchDialog
                mode="identity"
                identity={{ harness: "claude" }}
                defaultCwd="C:\\Users\\demo\\repo"
                open
                onClose={() => {}}
              />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const findShellBtn = () =>
        document.body.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "open-shell-debug",
        )[0];
      const shellBtn1 = findShellBtn();
      assert.ok(shellBtn1 && !shellBtn1.disabled, "expected shell debug button");
      await clickButton(shellBtn1);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(shellCalls.length, 1);
      assert.equal(shellCalls[0]?.mode, "embedded");
      assert.equal(shellCalls[0]?.surface, "workbench");
      // Second click after degradation must route to external without surface="workbench"
      const shellBtn2 = findShellBtn();
      assert.ok(shellBtn2 && !shellBtn2.disabled);
      await clickButton(shellBtn2);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(shellCalls.length, 2);
      assert.equal(shellCalls[1]?.mode, "external");
      assert.equal(shellCalls[1]?.surface, undefined);

      // BULL-09 (2): CliWorkbench exited capsule relaunch degrades on TERMINAL_PLATFORM_UNSUPPORTED
      // and routes the retry click to sessions.openTuiExternal preserving identity, cwd, and workspaceIsolation.
      const exitedWorkbenchSession = {
        terminalId: "term-exited-relaunch-1",
        kind: "tui" as const,
        title: "Claude",
        cwd: "C:\\Users\\demo\\repo",
        cols: 80,
        rows: 24,
        status: "exited" as const,
        exitCode: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        meta: {
          workbench: true as const,
          harnessId: "claude",
          identityName: "Claude",
          workspaceIsolation: true,
        },
      };
      const relaunchCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const relaunchBridge = {
        ...winEnabledBridge,
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "terminal.list") return { sessions: [exitedWorkbenchSession] } as T;
          if (method === "terminal.attach") return { session: exitedWorkbenchSession, replay: "", seq: 0 } as T;
          if (method === "terminal.kill") return { ok: true } as T;
          if (method === "sessions.openTui") {
            relaunchCalls.push({ method, params });
            throw { code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED", conptyDegraded: true } };
          }
          if (method === "sessions.openTuiExternal") {
            relaunchCalls.push({ method, params });
            return { opened: true, terminalApp: "windows-terminal" } as T;
          }
          return winEnabledBridge.invoke<T>(method, params);
        },
      };
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={relaunchBridge} scrollbars="native">
            <PaperToastProvider>
              <CliWorkbench key="relaunch-degrade-check" surface="host" active />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
      });
      await act(async () => { await flushMicrotasks(); });
      const findRelaunchBtn = () =>
        document.body.findAll(
          (el) => el.tagName === "BUTTON" && /重新启动|在外部终端重启/.test(el.textContent),
        )[0];
      const relaunchBtn1 = findRelaunchBtn();
      assert.ok(relaunchBtn1, "expected exited capsule relaunch button");
      await clickButton(relaunchBtn1);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(relaunchCalls.length, 1);
      assert.equal(relaunchCalls[0]?.method, "sessions.openTui");
      // Second click must route to sessions.openTuiExternal preserving harness, cwd, and workspaceIsolation
      const relaunchBtn2 = findRelaunchBtn();
      assert.ok(relaunchBtn2, "expected degraded relaunch button");
      assert.match(relaunchBtn2.textContent, /外部终端重启/);
      await clickButton(relaunchBtn2);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(relaunchCalls.length, 2);
      assert.equal(relaunchCalls[1]?.method, "sessions.openTuiExternal");
      assert.equal(relaunchCalls[1]?.params?.harness, "claude");
      assert.equal(relaunchCalls[1]?.params?.cwd, "C:\\Users\\demo\\repo");
      assert.equal(relaunchCalls[1]?.params?.workspaceIsolation, true);

      await act(async () => { root.unmount(); });
    });
  });

  it("renders avatar images in MarketInstallPanel header, ChangeRow, and OverwriteCard with click-to-enlarge instead of raw base64", async () => {
    await withFakeDom(async ({ document, container }) => {
      const sampleAvatar = `data:image/jpeg;base64,${Buffer.alloc(2048, 0xcd).toString("base64")}`;
      const pin: MarketPin = { id: "identity-templates/dragon-sol", version: "1.0.0", commit: "c".repeat(40) };
      const pkg: MarketPackage = {
        ...pin,
        name: "大龙女",
        type: "identity_template",
        content_sha256: "d".repeat(64),
        dependency_lock: [],
        targets: [{ kind: "identity", id: "dragon-sol" }],
        identitySource: {
          description: "纯人物基础身份",
          avatar: sampleAvatar,
        },
      };
      const preview: MarketPreview<MarketPackage> = {
        pin,
        catalog_revision: 1,
        previewId: "prev-avatar-1",
        ready: true,
        packages: [pkg],
        target: pkg,
        gateways: [],
        changes: [
          {
            packageId: pkg.id,
            target: { kind: "identity", id: "dragon-sol" },
            action: "create",
            confirmed: true,
            fields: [
              { path: "name", after: "大龙女" },
              { path: "avatar", after: sampleAvatar },
            ],
          },
          {
            packageId: pkg.id,
            target: { kind: "identity", id: "dragon-sol-copy" },
            action: "replace",
            confirmed: false,
            confirmationId: "confirm-avatar-replace",
            fields: [
              { path: "avatar", before: "avatar://local.webp", after: sampleAvatar },
            ],
          },
        ],
        harnesses: [],
        reviews: [],
        issues: [],
      };
      const installer: MarketInstaller<MarketPackage> = {
        preview: async () => preview,
        install: async () => ({ ok: true, target: pkg, packages: [pkg] }),
      };
      const { bridge } = createMockBridge(async () => ({}));

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <MarketInstallPanel
              pin={pin}
              versions={[{ id: pin.id, version: pin.version, commit_sha: pin.commit, content_sha256: pkg.content_sha256 }]}
              installer={installer}
              onSelect={() => {}}
              active
              onCancel={() => {}}
              onInstalled={() => {}}
              onBusy={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      const imgs = document.body.findAll((el) => el.tagName === "IMG");
      const dataImgs = imgs.filter((el) => el.getAttribute("src") === sampleAvatar);
      const localImgs = imgs.filter((el) => el.getAttribute("src") === "vortex://avatars/local.webp");
      // Header + ChangeRow + OverwriteCard after = 3 data URI images, plus 1 local avatar in OverwriteCard before
      assert.equal(dataImgs.length, 3, "expected header, ChangeRow, and OverwriteCard to render avatar <img>");
      assert.equal(localImgs.length, 1, "expected local avatar:// before value to render <img>");

      const pres = document.body.findAll((el) => el.tagName === "PRE");
      assert.equal(
        pres.some((el) => el.textContent.includes("data:image/jpeg;base64,")),
        false,
        "must never dump raw base64 avatar text into <pre>",
      );

      const trigger = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "点击放大查看")[0];
      assert.ok(trigger, "expected click-to-enlarge avatar button");
      assert.equal(trigger.getAttribute("aria-expanded"), "false");
      await clickButton(trigger);
      assert.equal(trigger.getAttribute("aria-expanded"), "true");

      await act(async () => { root.unmount(); });
    });
  });

  it("R2 CliWorkbench removes desktop-only grey cards and shows restrained guidance for mixed & desktop-only catalogs", async () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const tmpCliBundle = join(tmpdir(), `.tmp-cli-workbench-r2-${process.pid}-${randomUUID()}.mjs`);
      let CliWorkbench!: ComponentType<{
        surface: "host" | "standalone";
        active: boolean;
        onOpenIdentities?: () => void;
      }>;
      try {
        await build({
          entryPoints: [join(here, "../terminal/CliWorkbench.js")],
          bundle: true,
          format: "esm",
          platform: "node",
          target: "es2022",
          outfile: tmpCliBundle,
          plugins: [
            {
              name: "stub-xterm-r2",
              setup(b) {
                b.onResolve({ filter: /^@xterm\// }, () => ({ path: "xterm", namespace: "stub" }));
                b.onResolve({ filter: /^(react($|\/)|react-dom($|\/)|@hikoo-core\/ai-law-contracts$)/ }, (args) => ({
                  path: import.meta.resolve(args.path),
                  external: true,
                }));
                b.onResolve({ filter: /^\.\.\/(i18n|react\/)/ }, (args) => ({
                  path: pathToFileURL(join(dirname(args.importer), args.path)).href,
                  external: true,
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
        });
        ({ CliWorkbench } = (await import(pathToFileURL(tmpCliBundle).href)) as { CliWorkbench: typeof CliWorkbench });

        await withFakeDom(async ({ document, container }) => {
          const flushMicrotasks = async (rounds = 8) => {
            for (let i = 0; i < rounds; i += 1) await Promise.resolve();
          };
          let catalogItems: Array<Record<string, unknown>> = [
            {
              ref: { harness: "codex-main" },
              id: "codex-main",
              default: true,
              name: "Codex 本机",
              harnessId: "codex-main",
              targetId: "codex-cli",
              issues: [],
            },
            {
              ref: { harness: "ag-desktop" },
              id: "ag-desktop",
              default: true,
              name: "Antigravity 桌面",
              harnessId: "ag-desktop",
              targetId: "antigravity-desktop",
              issues: [],
            },
          ];
          const caps: Record<string, AdapterCapabilitySummary> = {
            "codex-cli": { supportedModelProtocols: ["openai-responses"], modelOverride: true, openTui: true },
            "antigravity-desktop": { supportedModelProtocols: [], modelOverride: false, openTui: false, openDesktop: true },
            "kimi-cli": { supportedModelProtocols: ["openai-chat"], modelOverride: true, openTui: true, openDesktop: true },
          };
          let harnessCaps: Record<string, AdapterCapabilitySummary> | undefined = undefined;
          const bridge = createMockBridge(async (method) => {
            if (method === "terminal.list") return { sessions: [] };
            if (method === "core.identities.catalog") {
              return {
                identities: catalogItems,
                adapterCapabilities: caps,
                ...(harnessCaps ? { harnessCapabilities: harnessCaps } : {}),
              };
            }
            if (method === "locations.terminalApps") return { apps: [], defaultApp: null, embeddedSupported: true };
            return {};
          }).bridge;

          let openedPath = 0;
          const root = createRoot(container as unknown as Element);

          // 1. Mixed catalog -> only CLI card rendered, zero desktop-only grey cards, restrained guide bar shown
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <CliWorkbench surface="host" active onOpenIdentities={() => { openedPath += 1; }} />
              </UiBridgeProvider>,
            );
          });
          await act(async () => { await flushMicrotasks(); });

          const mixedCards = document.body.findAll(
            (el) => el.tagName === "BUTTON" && el.className.includes("sp-cli-recent-card"),
          );
          assert.equal(mixedCards.length, 1, "only CLI-capable card should be rendered");
          assert.match(mixedCards[0].textContent, /Codex 本机/);
          assert.equal(document.body.findAll((el) => el.getAttribute("data-desktop-only") === "true").length, 0);
          const guideBar = document.body.findAll((el) => el.getAttribute("data-cli-desktop-guide") === "bar")[0];
          assert.ok(guideBar, "expected restrained desktop-only guidance bar");
          assert.equal(
            document.body.findAll((el) => el.getAttribute("data-action") === "cli-desktop-guide-launch").length,
            0,
            "mixed state desktop guide bar must not duplicate the + Launch button",
          );
          const pathBtn = document.body.findAll((el) => el.getAttribute("data-action") === "cli-desktop-guide-path")[0];
          assert.ok(pathBtn, "expected Path of AI quick jump button");
          await clickButton(pathBtn);
          assert.equal(openedPath, 1);

          // 2. Desktop-only catalog -> zero quick cards, clear empty guidance card (keeps primary + Launch CTA)
          catalogItems = [catalogItems[1]];
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <CliWorkbench key="desktop-only" surface="host" active onOpenIdentities={() => { openedPath += 1; }} />
              </UiBridgeProvider>,
            );
          });
          await act(async () => { await flushMicrotasks(); });

          assert.equal(
            document.body.findAll((el) => el.tagName === "BUTTON" && el.className.includes("sp-cli-recent-card")).length,
            0,
          );
          const emptyGuide = document.body.findAll((el) => el.getAttribute("data-cli-desktop-guide") === "empty")[0];
          assert.ok(emptyGuide, "expected empty desktop-only guidance card");
          assert.equal(
            document.body.findAll((el) => el.getAttribute("data-action") === "cli-desktop-guide-launch").length,
            1,
            "0-CLI empty guidance card must retain primary + Launch CTA",
          );

          // 3. Per-harness capabilities: Kimi CLI (openTui: true) stays launchable while Kimi (Kimi.app) (openTui: false, openDesktop: true) moves to desktopOnlyCount
          catalogItems = [
            {
              ref: { harness: "kimi-cli" },
              id: "kimi-cli",
              default: true,
              name: "Kimi CLI (Homebrew)",
              harnessId: "kimi-cli",
              targetId: "kimi-cli",
              issues: [],
            },
            {
              ref: { harness: "kimi-app" },
              id: "kimi-app",
              default: true,
              name: "Kimi (Kimi.app)",
              harnessId: "kimi-app",
              targetId: "kimi-cli",
              issues: [],
            },
          ];
          harnessCaps = {
            "kimi-cli": { supportedModelProtocols: ["openai-chat"], modelOverride: true, openTui: true, openDesktop: true, openDesktopDirectory: false },
            "kimi-app": { supportedModelProtocols: [], modelOverride: false, openTui: false, openDesktop: true, openDesktopDirectory: false },
          };
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <CliWorkbench key="per-install-kimi" surface="host" active onOpenIdentities={() => { openedPath += 1; }} />
              </UiBridgeProvider>,
            );
          });
          await act(async () => { await flushMicrotasks(); });

          const kimiCards = document.body.findAll(
            (el) => el.tagName === "BUTTON" && el.className.includes("sp-cli-recent-card"),
          );
          assert.equal(kimiCards.length, 1, "only Kimi CLI should appear in CLI Workbench cards");
          assert.match(kimiCards[0].textContent, /Kimi CLI \(Homebrew\)/);
          const kimiGuideBar = document.body.findAll((el) => el.getAttribute("data-cli-desktop-guide") === "bar")[0];
          assert.ok(kimiGuideBar, "Kimi (Kimi.app) must be counted in desktopOnlyCount guidance bar");
          assert.match(kimiGuideBar.textContent, /1/);

          await act(async () => { root.unmount(); });
        });
      } finally {
        await rm(tmpCliBundle, { force: true });
      }
    });

    it("R3A/R3B/R3C renders persistent 4 core specs, single-layer remaining quota with reset 5h, and removes conflicting supply pills", async () => {
      await withFakeDom(async ({ document, container }) => {
        const flushMicrotasks = async (rounds = 8) => {
          for (let i = 0; i < rounds; i += 1) await Promise.resolve();
        };
        const pastIso = new Date(Date.now() - 60_000).toISOString();
        const futureIso = new Date(Date.now() + 2 * 3_600_000).toISOString();
        const harness: HarnessEntry = {
          id: "codex-main",
          name: "Codex 本机",
          targetId: "codex-cli",
          entryPath: "/usr/local/bin/codex",
          available: true,
          granted: true,
          resolvedEntry: "/usr/local/bin/codex",
          usedBy: [],
          quota: {
            scope: "harness",
            scopeId: "codex-main",
            state: "exhausted",
            source: "adapter-query",
            checkedAt: pastIso,
            windows: [
              { key: "5h", windowMinutes: 300, usedPercent: 100, resetsAt: pastIso },
              { key: "7d", windowMinutes: 10080, usedPercent: 20, resetsAt: futureIso },
            ],
          },
        };
        const adapter: HarnessAdapterSummary = {
          targetId: "codex-cli",
          displayName: "Codex",
          kind: "cli",
          supportsOfflineQuota: true,
          capabilities: {
            detect: true,
            launch: true,
            resume: true,
            interrupt: true,
            history: true,
            mcp: true,
            skills: true,
            modelOverride: true,
            isolatedProfile: true,
            openTui: true,
            identityLogin: true,
            reasoningEfforts: ["low", "medium", "high"],
            supportedModelProtocols: ["openai-responses"],
          },
        };
        const item = normalizeWorkbenchItem({
          ref: { identity: "architect" },
          id: "architect",
          default: false,
          name: "架构猫猫",
          harnessId: "codex-main",
          targetId: "codex-cli",
          model: "gpt-5.2-codex",
          reasoningEffort: "high",
          userTags: [],
          fromMarket: false,
          marketCategories: [],
          issues: [],
          document: {
            specVersion: "1",
            harness: "codex-main",
            name: "架构猫猫",
            model: "gpt-5.2-codex",
            reasoningEffort: "high",
          },
        });
        const draft = createDraftFromIdentity("codex-main", item);
        const bridge = createMockBridge(async (method) => {
          if (method === "harnesses.listModels") return { models: [], source: "static" };
          if (method === "harnessAccounts.list") return { accounts: [] };
          return {};
        }).bridge;

        const root = createRoot(container as unknown as Element);

        // 1. IdentityDerivedDetail: 4 core specs + single-layer remaining quota + zero supply QuotaStatusPill
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityDerivedDetail
                creating={false}
                selected={item}
                draft={draft}
                basicDirty={false}
                toolsPromptDirty={false}
                draftChangeToken={0}
                saving={false}
                busyKey={null}
                checkingAccountId={null}
                notice={null}
                harnesses={[harness]}
                adaptersByTarget={new Map([[adapter.targetId, adapter]])}
                tools={[]}
                gateways={[]}
                gatewaysById={new Map()}
                accounts={[]}
                accountsById={new Map()}
                harnessQuotasById={new Map([["codex-main", harness.quota!]])}
                allTags={[]}
                isMobile={false}
                onBack={() => {}}
                onCancelCreate={() => {}}
                onDraftChange={() => {}}
                onCreateSave={() => {}}
                  onJumpBase={() => {}}
                onRefreshAccountStatus={() => {}}
                onRefreshQuotaScope={() => {}}
                onReloadAccounts={() => {}}
                onRefreshCatalog={() => {}}
                onCopy={() => {}}
                onRemove={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenBrowser={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flushMicrotasks(); });

        const derivedSpecKeys = document.body
          .findAll((el) => Boolean(el.getAttribute("data-spec-key")))
          .map((el) => el.getAttribute("data-spec-key"));
        assert.deepEqual(derivedSpecKeys, ["provider", "model", "effort", "context"]);
        assert.match(document.body.textContent, /272K/);
        // Single-layer remaining quota: expired 5h preserved as 100% + 已重置, 7d as 80%
        assert.equal(document.body.findAll((el) => el.className.includes("sp-quota-pill")).length, 0, "supply section must not render conflicting QuotaStatusPill");
        const quotaOverview = document.body.findAll((el) => el.className.includes("sp-qgrid") && el.className.includes("sp-qgrid--overview"));
        assert.equal(quotaOverview.length, 1);
        assert.match(quotaOverview[0].textContent, /100%/);
        assert.match(quotaOverview[0].textContent, /已重置/);
        assert.match(quotaOverview[0].textContent, /80%/);

        // Switching to Tools & Prompt sub-tab keeps 4 core specs & single-layer quota visible
        const toolsTab = document.body.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("role") === "tab" && /工具组合与提示词/.test(el.textContent),
        )[0];
        assert.ok(toolsTab);
        await clickButton(toolsTab);
        assert.equal(document.body.findAll((el) => Boolean(el.getAttribute("data-spec-key"))).length, 4);
        assert.equal(document.body.findAll((el) => el.className.includes("sp-qgrid") && el.className.includes("sp-qgrid--overview")).length, 1);

        // 1b. BULL-P2-2: gateway supply mode with unset gateway must NOT fall back to native harness quota
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityDerivedDetail
                creating={false}
                selected={item}
                draft={{ ...draft, supplyMode: "gateway", gateway: "" }}
                basicDirty={false}
                toolsPromptDirty={false}
                draftChangeToken={0}
                saving={false}
                busyKey={null}
                checkingAccountId={null}
                notice={null}
                harnesses={[harness]}
                adaptersByTarget={new Map([[adapter.targetId, adapter]])}
                tools={[]}
                gateways={[]}
                gatewaysById={new Map()}
                accounts={[]}
                accountsById={new Map()}
                harnessQuotasById={new Map([["codex-main", harness.quota!]])}
                gatewayQuotasById={new Map()}
                allTags={[]}
                isMobile={false}
                onBack={() => {}}
                onCancelCreate={() => {}}
                onDraftChange={() => {}}
                onCreateSave={() => {}}
                  onJumpBase={() => {}}
                onRefreshAccountStatus={() => {}}
                onRefreshQuotaScope={() => {}}
                onReloadAccounts={() => {}}
                onRefreshCatalog={() => {}}
                onCopy={() => {}}
                onRemove={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenBrowser={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flushMicrotasks(); });
        assert.equal(
          document.body.findAll((el) => el.getAttribute("data-quota-scope") === "harness").length,
          0,
          "unset gateway supply mode must not fall back to native harness quota",
        );

        // 2. HarnessBaseDetail: UX-1a merges live harnessQuota even when harness.quota is absent + no duplicate in Accounts tab + no 52px hole
        const harnessWithoutInlineQuota: HarnessEntry = {
          ...harness,
          quota: undefined,
        };
        const liveFullNoResetQuota = {
          scope: "harness" as const,
          scopeId: "codex-main",
          state: "ok" as const,
          source: "adapter-query" as const,
          checkedAt: new Date().toISOString(),
          windows: [{ key: "5h", windowMinutes: 300, usedPercent: 0 }],
        };
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <HarnessBaseDetail
                harness={harnessWithoutInlineQuota}
                harnessQuota={liveFullNoResetQuota}
                adapters={[adapter]}
                derivedChildren={[]}
                issues={[]}
                notice={null}
                busyKey={null}
                nativeAssets={null}
                nativeLoading={false}
                nativeBusy={false}
                isMobile={false}
                onBack={() => {}}
                onApprove={() => {}}
                onSaved={async () => {}}
                onRequestRemove={() => {}}
                  onSyncNative={() => {}}
                onRefreshQuota={() => {}}
                onAccountsChanged={() => {}}
                onDirtyChange={() => {}}
                onSelectDerived={() => {}}
                onCreateDerived={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flushMicrotasks(); });

        assert.deepEqual(
          document.body.findAll((el) => Boolean(el.getAttribute("data-spec-key"))).map((el) => el.getAttribute("data-spec-key")),
          ["provider", "model", "effort", "context"],
        );
        assert.equal(
          document.body.findAll((el) => el.className.includes("sp-ha-quota-reset-slot")).length,
          0,
          "full window with no countdown must not reserve a 52px trailing hole",
        );
        const accountsTab = document.body.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("role") === "tab" && /账号池与额度/.test(el.textContent),
        )[0];
        assert.ok(accountsTab);
        await clickButton(accountsTab);
        assert.equal(
          document.body.findAll((el) => el.getAttribute("data-quota-scope") === "harness").length,
          1,
          "native quota must render only once at the top overview, not duplicated in Accounts tab",
        );

        await act(async () => { root.unmount(); });
      });
    });

    it("J0, B14, B15 DOM regression: strict accountIds reorder, partial pool refresh notice, and gateway 429 vs hard exhausted rendering", async () => {
      await withFakeDom(async ({ document, container }) => {
        const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
        const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
        const updatedQuotas: Array<{ accountId: string; snapshot: unknown }> = [];
        const nowIso = new Date().toISOString();
        const futureIso = new Date(Date.now() + 90_000).toISOString();

        const makeAcc = (id: string, label: string, rank: number, priority: number) => ({
          id,
          targetId: "codex-cli",
          label,
          rank,
          priority,
          enabled: true,
          lastAuthState: "logged-in" as const,
          createdAt: nowIso,
          updatedAt: nowIso,
          usedBy: [],
          quota: {
            scope: "account" as const,
            scopeId: id,
            state: "ok" as const,
            source: "adapter-query" as const,
            checkedAt: nowIso,
            windows: [{ key: "5h", usedPercent: 20, resetsAt: futureIso }],
          },
        });

        const accounts = [
          makeAcc("acc-1", "Alpha", 1, 0),
          makeAcc("acc-2", "Beta", 2, 1),
          makeAcc("acc-3", "Gamma", 3, 2),
          makeAcc("acc-4", "Delta", 4, 3),
        ];

        const bridge: UiBridge = {
          invoke: async <T,>(method: string, params?: unknown): Promise<T> => {
            const record = (params ?? {}) as Record<string, unknown>;
            calls.push({ method, params: record });
            if (method === "harnessAccounts.reorder") {
              const keys = Object.keys(record).sort();
              if (keys.join(",") !== "accountIds,targetId") {
                throw new VortexError("INVALID_ARGUMENT", `strict schema rejected keys: ${keys.join(",")}`);
              }
              return {
                accounts,
                pool: {
                  targetId: "codex-cli",
                  selectedAccountId: "acc-2",
                  fallbackUsed: false,
                  exhausted: false,
                  candidates: [],
                },
              } as T;
            }
            if (method === "harnessAccounts.pool.refresh") {
              const refreshedAt = new Date(Date.now() + 1000).toISOString();
              return {
                targetId: "codex-cli",
                results: [
                  { accountId: "acc-1", snapshot: { ...accounts[0]!.quota!, checkedAt: refreshedAt } },
                  { accountId: "acc-2", snapshot: { ...accounts[1]!.quota!, checkedAt: refreshedAt } },
                  { accountId: "acc-3", snapshot: { ...accounts[2]!.quota!, checkedAt: refreshedAt } },
                  { accountId: "acc-4", snapshot: null, error: "FAILED_PRECONDITION" },
                ],
                pool: {
                  targetId: "codex-cli",
                  selectedAccountId: "acc-1",
                  fallbackUsed: false,
                  exhausted: false,
                  candidates: [],
                },
              } as T;
            }
            return {} as T;
          },
          onEvent: () => () => {},
          getPreferences: async () => ({} as UiPreferences),
          setPreferences: async () => ({} as UiPreferences),
          onPreferencesChange: () => () => {},
        };

        const root = createRoot(container as unknown as Element);

        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <HarnessAccountsPanel
                  harnessId="codex-main"
                  targetId="codex-cli"
                  targetName="Codex"
                  accounts={accounts}
                  loading={false}
                  onReload={async () => {}}
                  onQuotaUpdated={(accountId, snapshot) => {
                    updatedQuotas.push({ accountId, snapshot });
                  }}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });

        // J0: click move-down on row #1 -> strict bridge must receive { targetId, accountIds } (no orderedIds)
        const moveDownBtn = document.body.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quota-matrix-move-down",
        )[0];
        assert.ok(moveDownBtn, "expected move-down button");
        await clickButton(moveDownBtn);
        await act(async () => { await flush(); });

        const reorderCall = calls.find((c) => c.method === "harnessAccounts.reorder");
        assert.ok(reorderCall, "expected harnessAccounts.reorder call");
        assert.deepEqual(Object.keys(reorderCall.params).sort(), ["accountIds", "targetId"]);
        assert.deepEqual(reorderCall.params.accountIds, ["acc-2", "acc-1", "acc-3", "acc-4"]);

        // B14: click refresh-all -> 3 ok + 1 FAILED_PRECONDITION shows warn notice and does NOT wipe acc-4 snapshot
        const refreshAllBtn = document.body.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quota-matrix-refresh-all",
        )[0];
        assert.ok(refreshAllBtn, "expected refresh-all button");
        await clickButton(refreshAllBtn);
        await act(async () => { await flush(); });

        assert.deepEqual(
          updatedQuotas.map((u) => u.accountId),
          ["acc-1", "acc-2", "acc-3"],
          "failed refresh item must not overwrite existing account snapshot with null",
        );
        const warnNotices = document.body.findAll(
          (el) => el.getAttribute("data-tone") === "warn" && /3 个成功/.test(el.textContent) && /1 个失败/.test(el.textContent),
        );
        assert.ok(warnNotices.length > 0, "expected partial failure warn notice");

        // B15: IdentityDerivedDetail distinguishes gateway 429 (rateLimited: true) from hard exhausted
        const harness: HarnessEntry = {
          id: "codex-main",
          name: "Codex",
          targetId: "codex-cli",
          entryPath: "/usr/local/bin/codex",
          resolvedEntry: "/usr/local/bin/codex",
          available: true,
          granted: true,
          usedBy: [],
        };
        const adapter: HarnessAdapterSummary = {
          targetId: "codex-cli",
          displayName: "Codex",
          kind: "cli",
          supportsOfflineQuota: true,
          capabilities: {
            detect: true,
            launch: true,
            resume: true,
            interrupt: true,
            history: true,
            mcp: true,
            skills: true,
            modelOverride: true,
            isolatedProfile: true,
            openTui: true,
            identityLogin: true,
          },
        };
        const gwItem = normalizeWorkbenchItem({
          ref: { identity: "gw-coder" },
          id: "gw-coder",
          default: false,
          name: "网关编程猫",
          harnessId: "codex-main",
          targetId: "codex-cli",
          gateway: "gw-1",
          userTags: [],
          fromMarket: false,
          marketCategories: [],
          issues: [],
          document: { specVersion: "1", harness: "codex-main", name: "网关编程猫", gateway: "gw-1" },
        });
        const gwDraft = createDraftFromIdentity("codex-main", gwItem);
        const gateway = { id: "gw-1", name: "Test GW", protocol: "openai-responses" as const, enabled: true };
        const rateLimitedGwQuota = new Map([
          [
            "gw-1",
            {
              scope: "gateway" as const,
              scopeId: "gw-1",
              state: "low" as const,
              rateLimited: true,
              remaining: 18,
              unit: "usd" as const,
              source: "runtime-error" as const,
              checkedAt: nowIso,
              resetsAt: futureIso,
            },
          ],
        ]);

        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityDerivedDetail
                creating={false}
                selected={gwItem}
                draft={gwDraft}
                basicDirty={false}
                toolsPromptDirty={false}
                draftChangeToken={0}
                saving={false}
                busyKey={null}
                checkingAccountId={null}
                notice={null}
                harnesses={[harness]}
                adaptersByTarget={new Map([["codex-cli", adapter]])}
                tools={[]}
                gateways={[gateway]}
                gatewaysById={new Map([["gw-1", gateway]])}
                accounts={[]}
                accountsById={new Map()}
                harnessQuotasById={new Map()}
                gatewayQuotasById={rateLimitedGwQuota}
                allTags={[]}
                isMobile={false}
                onBack={() => {}}
                onCancelCreate={() => {}}
                onDraftChange={() => {}}
                onCreateSave={() => {}}
                  onJumpBase={() => {}}
                onRefreshAccountStatus={() => {}}
                onReloadAccounts={() => {}}
                onRefreshCatalog={() => {}}
                onCopy={() => {}}
                onRemove={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenBrowser={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });

        assert.ok(
          document.body.findAll((el) => el.getAttribute("data-quota-state") === "rate_limited").length > 0,
          "gateway 429 rateLimited snapshot must render as rate_limited in IdentityDerivedDetail",
        );

        await act(async () => { root.unmount(); });
      });
    });

    it("supports primary CLI/Desktop segmented toggle, per-install capabilities, remembered mode, and zero-jitter toast errors", async () => {
      await withFakeDom(async ({ document, container }) => {
        const invoked: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const baseCaps = {
          detect: true,
          launch: true,
          resume: true,
          interrupt: true,
          history: true,
          mcp: true,
          skills: true,
          modelOverride: true,
          isolatedProfile: true,
          identityLogin: true,
        };
        const adapters: HarnessAdapterSummary[] = [
          {
            targetId: "codex-cli",
            displayName: "Codex",
            kind: "cli",
            capabilities: {
              ...baseCaps,
              openTui: true,
              tuiResume: true,
              openDesktop: true,
              openDesktopDirectory: true,
              supportedModelProtocols: ["openai-responses"],
            },
          },
          {
            targetId: "kimi-cli",
            displayName: "Kimi",
            kind: "cli",
            capabilities: {
              ...baseCaps,
              identityLogin: true,
              openTui: true,
              tuiResume: true,
              openDesktop: true,
              openDesktopDirectory: false,
              supportedModelProtocols: ["openai-chat"],
            },
          },
        ];
        const harnessCapabilities: Record<string, AdapterCapabilitySummary> = {
          "codex-chatgpt": {
            identityLogin: true,
            openTui: true,
            tuiResume: true,
            openDesktop: true,
            openDesktopDirectory: true,
            modelOverride: true,
            supportedModelProtocols: ["openai-responses"],
          },
          "codex-cli-only": {
            identityLogin: true,
            openTui: true,
            tuiResume: true,
            openDesktop: false,
            openDesktopDirectory: false,
            modelOverride: true,
            supportedModelProtocols: ["openai-responses"],
          },
          "kimi-cli": {
            identityLogin: true,
            openTui: true,
            tuiResume: true,
            openDesktop: true,
            openDesktopDirectory: false,
            modelOverride: true,
            supportedModelProtocols: ["openai-chat"],
          },
          "kimi-app": {
            identityLogin: false,
            openTui: false,
            tuiResume: false,
            openDesktop: true,
            openDesktopDirectory: false,
            modelOverride: false,
            supportedModelProtocols: [],
          },
        };
        const harnesses: HarnessEntry[] = [
          {
            id: "codex-chatgpt",
            name: "Codex (ChatGPT.app)",
            targetId: "codex-cli",
            entryPath: "/Applications/ChatGPT.app/Contents/SharedSupport/CodexCLI.app/Contents/MacOS/codex",
            resolvedEntry: "/Applications/ChatGPT.app/Contents/SharedSupport/CodexCLI.app/Contents/MacOS/codex",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: harnessCapabilities["codex-chatgpt"],
          },
          {
            id: "codex-cli-only",
            name: "Codex CLI (/Volumes/Work)",
            targetId: "codex-cli",
            entryPath: "/Volumes/Work/bin/codex",
            resolvedEntry: "/Volumes/Work/bin/codex",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: harnessCapabilities["codex-cli-only"],
          },
          {
            id: "kimi-cli",
            name: "Kimi CLI (Homebrew)",
            targetId: "kimi-cli",
            entryPath: "/opt/homebrew/bin/kimi",
            resolvedEntry: "/opt/homebrew/bin/kimi",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: harnessCapabilities["kimi-cli"],
          },
          {
            id: "kimi-app",
            name: "Kimi (Kimi.app)",
            targetId: "kimi-cli",
            entryPath: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
            resolvedEntry: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: harnessCapabilities["kimi-app"],
          },
        ];
        const identities = [
          ...harnesses.map((h) => ({
            ref: { harness: h.id },
            id: h.id,
            name: h.name,
            default: true,
            harnessId: h.id,
            targetId: h.targetId,
            userTags: [],
            fromMarket: false,
            marketCategories: [],
            issues: [],
            document: { specVersion: "1", harness: h.id },
          })),
          {
            ref: { identity: "codex-gw" },
            id: "codex-gw",
            name: "Codex Gateway",
            default: false,
            harnessId: "codex-chatgpt",
            targetId: "codex-cli",
            gateway: "gw-1",
            userTags: [],
            fromMarket: false,
            marketCategories: [],
            issues: [],
            document: { specVersion: "1", harness: "codex-chatgpt", name: "Codex Gateway", gateway: "gw-1" },
          },
        ];

        const { bridge } = createMockBridge(async (method, params) => {
          invoked.push({ method, params });
          if (method === "core.identities.catalog") {
            return {
              identities,
              issues: [],
              tools: [],
              gateways: [],
              adapterCapabilities: {
                "codex-cli": adapters[0].capabilities,
                "kimi-cli": adapters[1].capabilities,
              },
              harnessCapabilities,
            };
          }
          if (method === "harnesses.list") {
            return { harnesses, adapters, issues: [] };
          }
          if (method === "locations.terminalApps") {
            return {
              apps: [
                { id: "terminal", name: "Terminal", launchable: true },
                { id: "iterm2", name: "iTerm2", launchable: true },
              ],
              defaultApp: "terminal",
              embeddedSupported: true,
            };
          }
          if (method === "locations.openDesktop") {
            return { opened: true, directoryApplied: params?.cwd ? true : false };
          }
          return {};
        });

        const flush = async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        };
        const root = createRoot(container as unknown as Element);

        // 1. Dual-capability Codex (ChatGPT.app): top-level segmented toggle + CLI terminal dropdown omits native-desktop + mode persistence
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  open
                  identity={{ harness: "codex-chatgpt" }}
                  defaultCwd="/work/repo"
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });

        const modeSwitch = document.body.findAll((el) => el.hasAttribute("data-launch-primary-mode-switch"))[0];
        assert.ok(modeSwitch, "dual-capability Codex (ChatGPT.app) must render top-level primary mode segmented switch");
        const cliSegBtn = modeSwitch.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "cli")[0];
        const desktopSegBtn = modeSwitch.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "desktop")[0];
        assert.ok(cliSegBtn && desktopSegBtn, "expected CLI and Native Desktop segments");
        assert.equal(desktopSegBtn.disabled, false);

        // Terminal App select is visible in CLI mode and must NOT contain native-desktop
        const findTermSelect = () =>
          document.body.findAll(
            (el) => el.tagName === "BUTTON" && (el.getAttribute("id") ?? "").endsWith("-term"),
          );
        const termSelectBtn = findTermSelect()[0];
        assert.ok(termSelectBtn, "expected Terminal App select in CLI mode");
        assert.match(termSelectBtn.getAttribute("aria-label") ?? "", /^终端应用:/);
        await clickButton(termSelectBtn);
        const popoverItems = document.body.findAll((el) => el.getAttribute("role") === "option");
        assert.equal(
          popoverItems.some((el) => el.textContent.includes("原生桌面端")),
          false,
          "Terminal App dropdown must never contain Native Desktop option",
        );
        const itermOpt = popoverItems.find((el) => el.textContent.includes("iTerm2"));
        assert.ok(itermOpt, "expected iTerm2 option");
        await clickButton(itermOpt);

        // Toggle to Native Desktop -> terminal dropdown hides, primary CTA updates, toggle back preserves iTerm2
        await clickButton(desktopSegBtn);
        assert.equal(
          findTermSelect().length,
          0,
          "Terminal App select must hide when Native Desktop mode is selected",
        );
        assert.equal(
          document.body.findAll((el) => el.getAttribute("data-action") === "quick-launch-submit")[0]?.textContent.trim(),
          "打开原生桌面端",
        );
        await clickButton(cliSegBtn);
        assert.match(
          findTermSelect()[0]?.textContent ?? "",
          /iTerm2/,
          "switching back to CLI mode must preserve previously selected terminal app",
        );

        // Switch to Native Desktop and submit -> persists hikoo.launch.lastMode.harness:codex-chatgpt = "desktop"
        await clickButton(desktopSegBtn);
        const submitDesktopBtn = document.body.findAll((el) => el.getAttribute("data-action") === "quick-launch-submit")[0];
        await clickButton(submitDesktopBtn);
        await act(async () => { await flush(); });
        assert.deepEqual(invoked.find((c) => c.method === "locations.openDesktop")?.params, {
          harness: "codex-chatgpt",
          cwd: "/work/repo",
        });
        assert.equal(readRememberedLaunchMode({ harness: "codex-chatgpt" }), "desktop");

        // Reopen same identity -> automatically restores Native Desktop mode
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  open={false}
                  identity={{ harness: "codex-chatgpt" }}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  open
                  identity={{ harness: "codex-chatgpt" }}
                  defaultCwd="/work/repo"
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });
        assert.equal(
          document.body.findAll((el) => el.classList.contains("sp-iql-body"))[0]?.getAttribute("data-launch-primary-mode"),
          "desktop",
          "reopening must restore remembered primary launch mode for the same identity",
        );

        // 2. Dual-capability Codex + gateway route -> segmented control stays visible with Native Desktop disabled & warning hint slot
        (window as unknown as { localStorage: { clear: () => void } }).localStorage.clear();
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog mode="identity" open={false} identity={{ identity: "codex-gw" }} onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog mode="identity" open identity={{ identity: "codex-gw" }} defaultCwd="" onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });
        const gwSwitch = document.body.findAll((el) => el.hasAttribute("data-launch-primary-mode-switch"))[0];
        assert.ok(gwSwitch, "gateway-bound dual identity must still show primary mode switch with honest boundary");
        const gwDesktopBtn = gwSwitch.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "desktop")[0];
        assert.equal(gwDesktopBtn?.disabled, true, "Native Desktop segment must be disabled on gateway route");
        const gwHintSlot = gwSwitch.findAll((el) => el.classList.contains("sp-iql-hint-slot"))[0];
        assert.equal(gwHintSlot?.getAttribute("data-launch-hint-tone"), "warn");
        assert.match(gwHintSlot?.textContent ?? "", /网关隔离配置/);

        // Submitting without CWD triggers inline error notice + field error without blocking submit button with bottom-right toast
        const gwSubmit = document.body.findAll((el) => el.getAttribute("data-action") === "quick-launch-submit")[0];
        await clickButton(gwSubmit);
        await act(async () => { await flush(); });
        const missingCwdWrap = document.body.findAll((el) => el.hasAttribute("data-iql-action-error"))[0];
        const missingCwdAlert = missingCwdWrap?.findAll((el) => el.getAttribute("role") === "alert")[0];
        assert.ok(missingCwdAlert, "missing CWD validation error must use inline error notice");
        assert.match(missingCwdAlert.textContent, /工作目录/);
        assert.equal(
          document.body.findAll((el) => el.classList.contains("sp-toast") && el.getAttribute("role") === "alert").length,
          0,
          "missing CWD error must not pop a bottom-right PaperToast alert over the submit button",
        );

        // 3. Pure-CLI Codex (/Volumes/Work) with per-install openDesktop=false -> hides primary switch & hides desktop button in detail
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog mode="identity" open={false} identity={{ harness: "codex-cli-only" }} onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog mode="identity" open identity={{ harness: "codex-cli-only" }} defaultCwd="/work/repo" onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });
        assert.equal(
          document.body.findAll((el) => el.hasAttribute("data-launch-primary-mode-switch")).length,
          0,
          "pure-CLI Codex installation must hide primary mode switch",
        );

        // 4. Pure-Desktop Kimi (Kimi.app) per-install openTui=false -> hides switch, terminal picker, cwd, shell debug; launches desktop cleanly
        invoked.length = 0;
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog mode="identity" open={false} identity={{ harness: "kimi-app" }} onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog mode="identity" open identity={{ harness: "kimi-app" }} defaultCwd="/work/ignored" onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });
        assert.equal(document.body.findAll((el) => el.hasAttribute("data-launch-primary-mode-switch")).length, 0);
        assert.equal(findTermSelect().length, 0);
        assert.equal(document.body.findAll((el) => el.getAttribute("data-action") === "open-shell-debug").length, 0);
        const kimiSubmit = document.body.findAll((el) => el.getAttribute("data-action") === "quick-launch-submit")[0];
        assert.equal(kimiSubmit?.textContent.trim(), "打开原生桌面端");
        await clickButton(kimiSubmit);
        await act(async () => { await flush(); });
        assert.deepEqual(invoked.find((c) => c.method === "locations.openDesktop")?.params, { harness: "kimi-app" });

        // 5. HarnessBaseDetail for Kimi (Kimi.app) vs pure-CLI Codex (/Volumes/Work)
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <HarnessBaseDetail
                harness={harnesses[3]}
                adapters={adapters}
                harnessCapabilities={harnessCapabilities}
                derivedChildren={[]}
                issues={[]}
                notice={null}
                busyKey={null}
                nativeAssets={null}
                nativeLoading={false}
                nativeBusy={false}
                isMobile={false}
                requestedSubTab={{ seq: 1, tab: "launch" }}
                onBack={() => {}}
                onApprove={() => {}}
                onSaved={async () => {}}
                onRequestRemove={() => {}}
                  onSyncNative={() => {}}
                onRefreshQuota={() => {}}
                onAccountsChanged={() => {}}
                onDirtyChange={() => {}}
                onSelectDerived={() => {}}
                onCreateDerived={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        assert.match(document.body.textContent, /直接唤起原生桌面端/);
        assert.match(document.body.textContent, /本机登录态/);
        assert.doesNotMatch(document.body.textContent, /账号池与额度/);
        assert.doesNotMatch(document.body.textContent, /纯 Shell 调试环境/);

        // Standalone Kimi CLI keeps identityLogin:true -> "账号池与额度" tab
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <HarnessBaseDetail
                harness={harnesses[2]}
                adapters={adapters}
                harnessCapabilities={harnessCapabilities}
                derivedChildren={[]}
                issues={[]}
                notice={null}
                busyKey={null}
                nativeAssets={null}
                nativeLoading={false}
                nativeBusy={false}
                isMobile={false}
                requestedSubTab={{ seq: 2, tab: "launch" }}
                onBack={() => {}}
                onApprove={() => {}}
                onSaved={async () => {}}
                onRequestRemove={() => {}}
                  onSyncNative={() => {}}
                onRefreshQuota={() => {}}
                onAccountsChanged={() => {}}
                onDirtyChange={() => {}}
                onSelectDerived={() => {}}
                onCreateDerived={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        assert.match(document.body.textContent, /账号池与额度/);

        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <HarnessBaseDetail
                harness={harnesses[1]}
                adapters={adapters}
                harnessCapabilities={harnessCapabilities}
                derivedChildren={[]}
                issues={[]}
                notice={null}
                busyKey={null}
                nativeAssets={null}
                nativeLoading={false}
                nativeBusy={false}
                isMobile={false}
                requestedSubTab={{ seq: 2, tab: "launch" }}
                onBack={() => {}}
                onApprove={() => {}}
                onSaved={async () => {}}
                onRequestRemove={() => {}}
                  onSyncNative={() => {}}
                onRefreshQuota={() => {}}
                onAccountsChanged={() => {}}
                onDirtyChange={() => {}}
                onSelectDerived={() => {}}
                onCreateDerived={() => {}}
                onLaunch={() => {}}
                onOpenDesktop={() => {}}
                onOpenShellDebug={() => {}}
              />
            </UiBridgeProvider>,
          );
        });
        assert.equal(
          document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "打开原生桌面端").length,
          0,
          "pure-CLI Codex detail must not render Open Desktop App button",
        );

        await act(async () => { root.unmount(); });
      });
    });

    it("guards loading pure-desktop dialog, mutexes submit vs shell debug, and lets terminal override after remembered desktop fallback", async () => {
      await withFakeDom(async ({ container, document }) => {
        let resolveCatalog!: (value: unknown) => void;
        let resolveShell!: (value: unknown) => void;
        const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
        let failExternalOnce = true;

        const kimiAppCap: AdapterCapabilitySummary = {
          identityLogin: false,
          openTui: false,
          tuiResume: false,
          openDesktop: true,
          openDesktopDirectory: false,
          modelOverride: false,
          supportedModelProtocols: [],
        };
        const codexDualCap: AdapterCapabilitySummary = {
          identityLogin: true,
          openTui: true,
          tuiResume: true,
          openDesktop: true,
          openDesktopDirectory: true,
          modelOverride: true,
          supportedModelProtocols: ["openai-responses"],
        };
        const harnesses: HarnessEntry[] = [
          {
            id: "kimi-app",
            name: "Kimi (Kimi.app)",
            targetId: "kimi-cli",
            entryPath: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
            resolvedEntry: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: kimiAppCap,
          },
          {
            id: "codex-dual",
            name: "Codex (ChatGPT.app)",
            targetId: "codex-cli",
            entryPath: "/Applications/ChatGPT.app/Contents/SharedSupport/CodexCLI.app/Contents/MacOS/codex",
            resolvedEntry: "/Applications/ChatGPT.app/Contents/SharedSupport/CodexCLI.app/Contents/MacOS/codex",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: codexDualCap,
          },
        ];
        const catalogPayload = {
          identities: [
            { ref: { harness: "kimi-app" }, id: "kimi-app", name: "Kimi (Kimi.app)", default: true, harnessId: "kimi-app", targetId: "kimi-cli", userTags: [], fromMarket: false, marketCategories: [], issues: [] },
            { ref: { harness: "codex-dual" }, id: "codex-dual", name: "Codex (ChatGPT.app)", default: true, harnessId: "codex-dual", targetId: "codex-cli", userTags: [], fromMarket: false, marketCategories: [], issues: [] },
            { ref: { identity: "codex-gw" }, id: "codex-gw", name: "Codex 网关", default: false, harnessId: "codex-dual", targetId: "codex-cli", gateway: "gw-1", userTags: [], fromMarket: false, marketCategories: [], issues: [] },
          ],
          issues: [],
          tools: [],
          gateways: [{ id: "gw-1", name: "OpenAI", protocol: "openai-responses", protocols: ["openai-responses"] }],
          adapterCapabilities: { "kimi-cli": { ...kimiAppCap, openTui: true }, "codex-cli": codexDualCap },
          harnessCapabilities: { "kimi-app": kimiAppCap, "codex-dual": codexDualCap },
        };

        let deferCatalog = true;
        let deferShell = false;
        const { bridge } = createMockBridge(async (method, params) => {
          calls.push({ method, params });
          if (method === "core.identities.catalog") {
            if (deferCatalog) return new Promise((resolve) => { resolveCatalog = resolve; });
            return catalogPayload;
          }
          if (method === "harnesses.list") return { harnesses, adapters: [], issues: [] };
          if (method === "locations.terminalApps") {
            return { apps: [{ id: "iterm2", name: "iTerm2", launchable: true }], defaultApp: "iterm2", embeddedSupported: true };
          }
          if (method === "locations.openTerminal") {
            if (deferShell) return new Promise((resolve) => { resolveShell = resolve; });
            return { opened: true };
          }
          if (method === "sessions.openTuiExternal") {
            if (failExternalOnce) {
              failExternalOnce = false;
              throw new Error("external failed");
            }
            return { opened: true, terminalApp: params?.terminalApp };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);

        // 1. Loading pure-desktop identity must NOT expose CWD or Shell Debug
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  identity={{ harness: "kimi-app" }}
                  defaultCwd="/work/repo"
                  open
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        assert.equal(document.body.findAll((el) => el.attributes.get("data-action") === "open-shell-debug").length, 0, "pure-desktop must not show Shell Debug while loading");
        assert.equal(document.body.findAll((el) => el.tagName === "INPUT" && (el.attributes.get("id") ?? "").endsWith("-cwd")).length, 0, "pure-desktop must not show CWD while loading");
        await act(async () => { resolveCatalog(catalogPayload); });
        assert.equal(document.body.findAll((el) => el.attributes.get("data-action") === "open-shell-debug").length, 0);

        // 2. Remembered desktop mode + gateway route -> auto fallback to CLI -> changing Select to iTerm2 works
        deferCatalog = false;
        recordRememberedLaunchMode({ identity: "codex-gw" }, "desktop");
        let closeCount = 0;
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  identity={{ identity: "codex-gw" }}
                  defaultCwd="/work/repo"
                  open={false}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  identity={{ identity: "codex-gw" }}
                  defaultCwd="/work/repo"
                  open
                  onClose={() => { closeCount += 1; }}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        const termBtn = document.body.findAll((el) => el.tagName === "BUTTON" && (el.attributes.get("id") ?? "").endsWith("-term"))[0];
        assert.ok(termBtn, "terminal select must render on gateway fallback");
        await clickButton(termBtn);
        const itermOpt = document.body.findAll((el) => el.attributes.get("role") === "option" && el.textContent.includes("iTerm2"))[0];
        assert.ok(itermOpt, "iTerm2 option must be selectable");
        await clickButton(itermOpt);
        assert.match(termBtn.textContent, /iTerm2/, "Select must retain iTerm2 instead of snapping back");

        const submitBtn = document.body.findAll((el) => el.attributes.get("data-action") === "quick-launch-submit")[0];
        assert.ok(submitBtn);
        // First submit fails -> remembered mode remains "desktop"
        await clickButton(submitBtn);
        assert.equal(readRememberedLaunchMode({ identity: "codex-gw" }), "desktop");
        assert.equal(calls.filter((c) => c.method === "sessions.openTuiExternal").at(-1)?.params?.terminalApp, "iterm2");
        // Second submit succeeds -> remembered mode updates to "cli"
        await clickButton(submitBtn);
        assert.equal(readRememberedLaunchMode({ identity: "codex-gw" }), "cli");
        assert.equal(closeCount, 1);

        // 3. Shell debug vs primary submit mutex
        deferShell = true;
        closeCount = 0;
        calls.length = 0;
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  identity={{ harness: "codex-dual" }}
                  defaultCwd="/work/repo"
                  open={false}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="identity"
                  identity={{ harness: "codex-dual" }}
                  defaultCwd="/work/repo"
                  open
                  onClose={() => { closeCount += 1; }}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        const shellBtn = document.body.findAll((el) => el.attributes.get("data-action") === "open-shell-debug")[0];
        const submitBtn2 = document.body.findAll((el) => el.attributes.get("data-action") === "quick-launch-submit")[0];
        assert.ok(shellBtn && submitBtn2);
        await clickButton(shellBtn);
        assert.equal(submitBtn2.attributes.has("disabled"), true, "submit button must disable while shell debug is busy");
        await clickButton(submitBtn2);
        assert.equal(calls.filter((c) => c.method === "sessions.openTui" || c.method === "sessions.openTuiExternal" || c.method === "locations.openDesktop").length, 0);
        await act(async () => { resolveShell({ opened: true }); });
        assert.equal(closeCount, 1);

        await act(async () => { root.unmount(); });
      });
    });

    it("blocks incompatible gateway save on pure-desktop harness and routes shell debug receipts to PaperToast", async () => {
      await withFakeDom(async ({ container, document }) => {
        const kimiAppCap: AdapterCapabilitySummary = {
          identityLogin: false,
          openTui: false,
          tuiResume: false,
          openDesktop: true,
          openDesktopDirectory: false,
          modelOverride: false,
          supportedModelProtocols: [],
        };
        const kimiCliCap: AdapterCapabilitySummary = {
          identityLogin: true,
          openTui: true,
          tuiResume: true,
          openDesktop: true,
          openDesktopDirectory: false,
          modelOverride: true,
          supportedModelProtocols: ["openai-chat"],
        };
        const harnesses: HarnessEntry[] = [
          {
            id: "kimi-cli",
            name: "Kimi CLI (Homebrew)",
            targetId: "kimi-cli",
            entryPath: "/opt/homebrew/bin/kimi",
            resolvedEntry: "/opt/homebrew/bin/kimi",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: kimiCliCap,
          },
          {
            id: "kimi-app",
            name: "Kimi (Kimi.app)",
            targetId: "kimi-cli",
            entryPath: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
            resolvedEntry: "/Applications/Kimi.app/Contents/Resources/kimi-daimon",
            available: true,
            granted: true,
            approvalState: "granted",
            usedBy: [],
            capabilities: kimiAppCap,
          },
        ];
        const gateways = [{ id: "gw-1", name: "Chat Gateway", protocol: "openai-chat" as const, protocols: ["openai-chat" as const] }];
        const harnessCapabilities = { "kimi-cli": kimiCliCap, "kimi-app": kimiAppCap };
        const kimiAdapter: HarnessAdapterSummary = {
          targetId: "kimi-cli",
          displayName: "Kimi",
          kind: "cli",
          capabilities: {
            detect: true,
            launch: true,
            resume: true,
            interrupt: true,
            history: true,
            mcp: true,
            skills: true,
            isolatedProfile: true,
            modelOverride: true,
            identityLogin: true,
            openTui: true,
            tuiResume: true,
            openDesktop: true,
            openDesktopDirectory: false,
            supportedModelProtocols: ["openai-chat"],
          },
        };
        const { bridge } = createMockBridge(async (method) => {
          if (method === "core.identities.deriveCatalog") {
            return {
              harnesses: harnesses.map((h) => ({ id: h.id, name: h.name, targetId: h.targetId })),
              gateways,
              accounts: [{ id: "acc-kimi", label: "Kimi Pro", harnessId: "kimi-cli" }],
              sources: [],
              adapterProtocols: { "kimi-cli": ["openai-chat"] },
              adapterCapabilities: { "kimi-cli": kimiCliCap },
              harnessCapabilities,
            };
          }
          if (method === "core.identities.catalog") {
            return {
              identities: [
                { ref: { harness: "kimi-cli" }, id: "kimi-cli", name: "Kimi CLI (Homebrew)", default: true, harnessId: "kimi-cli", targetId: "kimi-cli", userTags: [], fromMarket: false, marketCategories: [], issues: [] },
              ],
              issues: [],
              tools: [],
              gateways,
              adapterCapabilities: { "kimi-cli": kimiCliCap },
              harnessCapabilities,
            };
          }
          if (method === "harnesses.list") return { harnesses: [harnesses[0]], adapters: [kimiAdapter], issues: [] };
          if (method === "locations.openTerminal") return { opened: true };
          if (method === "harnessAccounts.list") return { accounts: [] };
          if (method === "quota.list") return { items: [] };
          if (method === "harnesses.nativeAssets") {
            return {
              id: "kimi-cli",
              targetId: "kimi-cli",
              shareNativeAssets: true,
              nativeExtensions: true,
              isolatedProfile: true,
              skills: [],
              mcps: [],
              plugins: [],
            };
          }
          return {};
        });

        const root = createRoot(container as unknown as Element);
        try {
          // 1. Existing broken draft (kimi-app + gateway) blocks save via PageSaveBar validationIssues (no blind disable)
          let latestDraft: IdentityDraft = { ...createDraftFromIdentity("kimi-app"), id: "bad-kimi", name: "Bad Kimi", supplyMode: "gateway", gateway: "gw-1" };
          let createSaveCount = 0;
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <IdentityDerivedDetail
                  creating
                  selected={null}
                  draft={latestDraft}
                  basicDirty
                  toolsPromptDirty={false}
                  draftChangeToken={1}
                  harnesses={harnesses}
                  adaptersByTarget={new Map([["kimi-cli", kimiAdapter]])}
                  harnessCapabilities={harnessCapabilities}
                  gateways={gateways}
                  gatewaysById={new Map(gateways.map((g) => [g.id, g]))}
                  accounts={[]}
                  accountsById={new Map()}
                  harnessQuotasById={new Map()}
                  allTags={[]}
                  tools={[]}
                  notice={null}
                  saving={false}
                  busyKey={null}
                  checkingAccountId={null}
                  isMobile={false}
                  onBack={() => {}}
                  onDraftChange={(updater) => { latestDraft = updater(latestDraft); }}
                  onCreateSave={() => { createSaveCount += 1; }}
                  onCancelCreate={() => {}}
                      onJumpBase={() => {}}
                  onRefreshAccountStatus={() => {}}
                  onReloadAccounts={() => {}}
                  onRefreshCatalog={() => {}}
                  onCopy={() => {}}
                  onRemove={() => {}}
                  onLaunch={() => {}}
                  onOpenDesktop={() => {}}
                  onOpenBrowser={() => {}}
                  onOpenShellDebug={() => {}}
                />
              </UiBridgeProvider>,
            );
          });
          const createBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建派生身份"))[0];
          assert.ok(createBtn);
          assert.equal(createBtn.attributes.has("disabled"), false, "incompatible gateway on Kimi.app must not blind-disable create/save");
          await clickButton(createBtn);
          assert.equal(createSaveCount, 0, "incompatible gateway on Kimi.app must block create/save via validationIssues");
          assert.match(document.body.textContent, /模型供给/, "blocking validation issue must surface named supply issue");

          // 1b. Switching parent harness from kimi-cli (with gateway) to kimi-app clears gateway and resets to native
          latestDraft = { ...createDraftFromIdentity("kimi-cli"), id: "switch-kimi", name: "Switch Kimi", supplyMode: "gateway", gateway: "gw-1" };
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <IdentityDerivedDetail
                  creating
                  selected={null}
                  draft={latestDraft}
                  basicDirty
                  toolsPromptDirty={false}
                  draftChangeToken={2}
                  harnesses={harnesses}
                  adaptersByTarget={new Map([["kimi-cli", kimiAdapter]])}
                  harnessCapabilities={harnessCapabilities}
                  gateways={gateways}
                  gatewaysById={new Map(gateways.map((g) => [g.id, g]))}
                  accounts={[]}
                  accountsById={new Map()}
                  harnessQuotasById={new Map()}
                  allTags={[]}
                  tools={[]}
                  notice={null}
                  saving={false}
                  busyKey={null}
                  checkingAccountId={null}
                  isMobile={false}
                  onBack={() => {}}
                  onDraftChange={(updater) => { latestDraft = updater(latestDraft); }}
                  onCreateSave={() => {}}
                  onCancelCreate={() => {}}
                      onJumpBase={() => {}}
                  onRefreshAccountStatus={() => {}}
                  onReloadAccounts={() => {}}
                  onRefreshCatalog={() => {}}
                  onCopy={() => {}}
                  onRemove={() => {}}
                  onLaunch={() => {}}
                  onOpenDesktop={() => {}}
                  onOpenBrowser={() => {}}
                  onOpenShellDebug={() => {}}
                />
              </UiBridgeProvider>,
            );
          });
          const harnessSelect = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Kimi CLI (Homebrew)"))[0];
          assert.ok(harnessSelect);
          await clickButton(harnessSelect);
          const kimiAppOpt = document.body.findAll((el) => el.attributes.get("role") === "option" && el.textContent.includes("Kimi (Kimi.app)"))[0];
          assert.ok(kimiAppOpt);
          await clickButton(kimiAppOpt);
          assert.equal(latestDraft.harness, "kimi-app");
          assert.equal(latestDraft.supplyMode, "native");
          assert.equal(latestDraft.gateway, "");

          // 2. QuickDeriveIdentityDialog disables gateway & account when Kimi (Kimi.app) is selected
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <QuickDeriveIdentityDialog open preferredHarnessId="kimi-app" onClose={() => {}} onCreated={() => {}} />
              </UiBridgeProvider>,
            );
          });
          const baseSelect = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Kimi CLI"))[0];
          if (baseSelect) {
            await clickButton(baseSelect);
            const appOpt = document.body.findAll((el) => el.attributes.get("role") === "option" && el.textContent.includes("Kimi (Kimi.app)"))[0];
            assert.ok(appOpt);
            await clickButton(appOpt);
          }
          const gwSeg = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("网关模型组"))[0];
          const accSeg = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("官方账号"))[0];
          assert.equal(gwSeg?.attributes.has("disabled"), true, "QuickDerive must disable gateway for Kimi.app");
          assert.equal(accSeg?.attributes.has("disabled"), true, "QuickDerive must disable account for Kimi.app");

          // 3. IdentityWorkbench Shell Debug receipt goes to PaperToast without inserting page Notice
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <IdentityWorkbench surface="standalone" initialRef={{ harness: "kimi-cli" }} />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
          });
          await act(async () => { await Promise.resolve(); await Promise.resolve(); });
          const launchTab = document.body.findAll((el) => el.attributes.get("role") === "tab" && el.textContent.includes("启动"))[0];
          assert.ok(launchTab);
          await clickButton(launchTab);
          const detailShellBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("纯 Shell 调试环境"))[0];
          assert.ok(detailShellBtn);
          await clickButton(detailShellBtn);
          await act(async () => { await Promise.resolve(); await Promise.resolve(); });
          const toastEl = document.body.findAll((el) => el.className.includes("sp-toast") && el.textContent.includes("已打开纯 Shell 调试环境"))[0];
          assert.ok(toastEl, "Shell debug receipt must render in PaperToast");
          assert.equal(
            document.body.findAll((el) => el.className.includes("sp-notice") && el.textContent.includes("已打开纯 Shell 调试环境")).length,
            0,
            "Shell debug receipt must NOT insert an inline page Notice",
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    });
});

describe("AccountAuthDialog multi-method selector, Toast errors & retry/switch flows (TODO #X)", () => {
  it("renders restrained PaperSegmented selector only for multi-method engines and hides it for single-method engines", async () => {
    await withFakeDom(async ({ document, container }) => {
      const startCalls: Array<Record<string, unknown> | undefined> = [];
      const { bridge } = createMockBridge(async (method, params) => {
        if (method === "harnessAccounts.create") {
          return {
            id: "acc-codex-1",
            targetId: "codex-cli",
            label: String(params?.label ?? "主力 Plus"),
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          };
        }
        if (method === "harnessAccounts.auth.start") {
          startCalls.push(params);
          if (params?.method === "device-code") {
            return {
              flowId: "flow-dc",
              kind: "device-code",
              userCode: "WXYZ-9876",
              verificationUri: "https://auth.openai.com/codex/device",
            } satisfies HarnessAuthStartResult;
          }
          return {
            flowId: "flow-br",
            kind: "browser",
            authUrl: "https://auth.openai.com/oauth/authorize?state=abc",
          } satisfies HarnessAuthStartResult;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        // 1. Single-method engine: zero segmented selector controls, no native <select>.
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog open targetId="cursor-cli" targetName="Cursor Agent CLI" onClose={() => {}} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        assert.equal(document.body.findAll((el) => el.classList.contains("sp-paper-segmented")).length, 0);
        assert.equal(document.body.findAll((el) => el.tagName === "SELECT").length, 0);

        // 2. Multi-method engine (Codex): shows Browser OAuth (Recommended) + Device Code, switches & submits chosen method.
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="codex-cli"
                  targetName="Codex"
                  authMethods={["browser", "device-code"]}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });

        assert.equal(document.body.findAll((el) => el.classList.contains("sp-paper-segmented")).length, 1);
        assert.equal(document.body.findAll((el) => el.tagName === "SELECT").length, 0);
        assert.match(document.body.textContent, /浏览器登录（推荐）/);
        assert.match(document.body.textContent, /设备码登录/);
        assert.doesNotMatch(document.body.textContent, /\bcodex-cli\b|\bdevice-code\b/);

        const deviceBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "device-code")[0];
        assert.ok(deviceBtn);
        await clickButton(deviceBtn);

        const input = document.body.findAll((el) => el.tagName === "INPUT")[0];
        assert.ok(input);
        const inputProps = getReactProps(input);
        const onChange = inputProps?.onChange as ((event: { target: { value: string } }) => void) | undefined;
        assert.ok(onChange);
        await act(async () => {
          onChange({ target: { value: "主力 Plus" } });
        });

        const form = document.body.findAll((el) => el.tagName === "FORM")[0];
        assert.ok(form);
        const formProps = getReactProps(form);
        const onSubmit = formProps?.onSubmit as ((event: { preventDefault: () => void }) => void) | undefined;
        assert.ok(onSubmit);
        await act(async () => {
          onSubmit({ preventDefault: () => {} });
          await Promise.resolve();
          await Promise.resolve();
        });

        assert.equal(startCalls.length, 1);
        assert.equal(startCalls[0]?.method, "device-code");
        assert.match(document.body.textContent, /WXYZ-9876/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("keeps multi-method re-login in ready state before starting and returns cleanly to selector on cancel", async () => {
    await withFakeDom(async ({ document, container }) => {
      const startCalls: Array<Record<string, unknown> | undefined> = [];
      let cancelCalls = 0;
      const { bridge, emit } = createMockBridge(async (method, params) => {
        if (method === "harnessAccounts.auth.start") {
          startCalls.push(params);
          if (params?.method === "device-code") {
            return {
              flowId: "flow-dc-2",
              kind: "device-code",
              userCode: "CODE-5555",
              verificationUri: "https://auth.openai.com/codex/device",
            } satisfies HarnessAuthStartResult;
          }
          return {
            flowId: "flow-br-2",
            kind: "browser",
            authUrl: "https://auth.openai.com/oauth/authorize?state=relogin",
          } satisfies HarnessAuthStartResult;
        }
        if (method === "harnessAccounts.auth.cancel") {
          cancelCalls += 1;
          emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
            action: "auth-changed",
            accountId: "acc-re-1",
            targetId: "codex-cli",
            state: "logged-out",
          });
          return { cancelled: true };
        }
        if (method === "harnessAccounts.auth.status") {
          return {
            accountId: "acc-re-1",
            targetId: "codex-cli",
            supported: true,
            state: "logged-out",
          } satisfies HarnessAccountAuthStatusResult;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="codex-cli"
                  targetName="Codex"
                  authMethods={["browser", "device-code"]}
                  account={{ id: "acc-re-1", label: "团队 Pro", lastAuthState: "logged-out" }}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await Promise.resolve(); });

        // Must NOT auto-launch browser on open when engine supports multiple auth methods.
        assert.equal(startCalls.length, 0);
        assert.match(document.body.textContent, /团队 Pro/);
        assert.match(document.body.textContent, /浏览器登录（推荐）/);

        const startBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("开始登录"))[0];
        assert.ok(startBtn);
        await clickButton(startBtn);
        assert.equal(startCalls.length, 1);
        assert.equal(startCalls[0]?.method, "browser");
        assert.match(document.body.textContent, /https:\/\/auth\.openai\.com\/oauth\/authorize\?state=relogin/);
        assert.equal(
          document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("切换方式")).length,
          0,
          "pending state must not duplicate cancel with a redundant Switch Method button",
        );

        // Cancel sign-in returns to ready state (NOT error screen) with gentle info toast and method selector intact.
        const cancelBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("取消登录"))[0];
        assert.ok(cancelBtn);
        await clickButton(cancelBtn);
        assert.equal(cancelCalls, 1);
        assert.doesNotMatch(document.body.textContent, /https:\/\/auth\.openai\.com\/oauth\/authorize/);
        assert.equal(
          document.body.findAll((el) => el.className.includes("sp-notice") && el.getAttribute("data-tone") === "error").length,
          0,
        );
        const infoToast = document.body.findAll((el) => el.className.includes("sp-toast") && el.getAttribute("data-tone") === "info")[0];
        assert.ok(infoToast);
        assert.match(infoToast.textContent, /已取消本次登录授权/);

        // Switch to device-code in ready state and start cleanly.
        const deviceBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "device-code")[0];
        assert.ok(deviceBtn);
        await clickButton(deviceBtn);
        const startBtn2 = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("开始登录"))[0];
        assert.ok(startBtn2);
        await clickButton(startBtn2);
        assert.equal(startCalls.length, 2);
        assert.equal(startCalls[1]?.method, "device-code");
        assert.match(document.body.textContent, /CODE-5555/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("preserves created account & selector on auth.start failure, shows clear Toast error without duplicate create", async () => {
    await withFakeDom(async ({ document, container }) => {
      let createCalls = 0;
      const startCalls: Array<Record<string, unknown> | undefined> = [];
      const { bridge } = createMockBridge(async (method, params) => {
        if (method === "harnessAccounts.create") {
          createCalls += 1;
          return {
            id: "acc-new-1",
            targetId: "codex-cli",
            label: String(params?.label ?? "新账号"),
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          };
        }
        if (method === "harnessAccounts.auth.start") {
          startCalls.push(params);
          if (startCalls.length === 1) {
            throw new VortexError("FAILED_PRECONDITION", "Isolated login requires a private profile.", {
              code: "ISOLATED_PROFILE_INVALID",
            });
          }
          return {
            flowId: "flow-retry-ok",
            kind: "device-code",
            userCode: "OKAY-1111",
            verificationUri: "https://auth.openai.com/codex/device",
          } satisfies HarnessAuthStartResult;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="codex-cli"
                  targetName="Codex"
                  authMethods={["browser", "device-code"]}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });

        const input = document.body.findAll((el) => el.tagName === "INPUT")[0];
        assert.ok(input);
        const onChange = getReactProps(input)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
        await act(async () => {
          onChange?.({ target: { value: "主力账号" } });
        });

        const form = document.body.findAll((el) => el.tagName === "FORM")[0];
        const onSubmit = getReactProps(form)?.onSubmit as ((event: { preventDefault: () => void }) => void) | undefined;
        await act(async () => {
          onSubmit?.({ preventDefault: () => {} });
          await Promise.resolve();
          await Promise.resolve();
        });

        assert.equal(createCalls, 1);
        assert.equal(startCalls.length, 1);
        assert.equal(startCalls[0]?.method, "browser");

        // Error goes to PaperToast with clear message (zero generic precondition copy, zero inline error screen).
        const toastEl = document.body.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-toast"))[0];
        assert.ok(toastEl);
        assert.match(toastEl.textContent, /无法启动隔离登录/);
        assert.doesNotMatch(toastEl.textContent, /缺少必要前置条件/);
        assert.equal(
          document.body.findAll((el) => el.className.includes("sp-notice") && el.getAttribute("data-tone") === "error").length,
          0,
        );

        // Account is remembered, selector remains available, switching to device-code and clicking Retry does NOT re-create.
        assert.match(document.body.textContent, /主力账号/);
        const deviceBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "device-code")[0];
        assert.ok(deviceBtn);
        await clickButton(deviceBtn);

        const retryBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("重试登录"))[0];
        assert.ok(retryBtn);
        await clickButton(retryBtn);

        assert.equal(createCalls, 1, "must NOT duplicate account creation on retry");
        assert.equal(startCalls.length, 2);
        assert.equal(startCalls[1]?.method, "device-code");
        assert.match(document.body.textContent, /OKAY-1111/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("silently cancels stale auth.start responses when dialog closes or user cancels while starting", async () => {
    await withFakeDom(async ({ document, container }) => {
      let resolveStart: ((value: HarnessAuthStartResult) => void) | null = null;
      let cancelCalls = 0;
      const { bridge } = createMockBridge(async (method) => {
        if (method === "harnessAccounts.auth.start") {
          return await new Promise<HarnessAuthStartResult>((resolve) => {
            resolveStart = resolve;
          });
        }
        if (method === "harnessAccounts.auth.cancel") {
          cancelCalls += 1;
          return { cancelled: true };
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="cursor-cli"
                  targetName="Cursor Agent CLI"
                  account={{ id: "acc-race-1", label: "竞态账号", lastAuthState: "logged-out" }}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await Promise.resolve(); });
        assert.ok(resolveStart, "auth.start must be in flight");

        const cancelBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "取消")[0];
        assert.ok(cancelBtn);
        await clickButton(cancelBtn);

        await act(async () => {
          resolveStart!({ flowId: "stale-flow", kind: "browser", authUrl: "https://stale.example/auth" });
          await Promise.resolve();
          await Promise.resolve();
        });

        assert.equal(cancelCalls, 1);
        assert.doesNotMatch(document.body.textContent, /https:\/\/stale\.example\/auth/);
        assert.match(document.body.textContent, /开始登录/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("preserves typed label, selected method, and restores focus on delayed harnessAccounts.create failure (B12/B13a)", async () => {
    await withFakeDom(async ({ document, container }) => {
      let rejectCreate: ((reason?: unknown) => void) | null = null;
      const { bridge } = createMockBridge(async (method) => {
        if (method === "harnessAccounts.create") {
          return await new Promise((_res, rej) => {
            rejectCreate = rej;
          });
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="codex-cli"
                  targetName="Codex"
                  authMethods={["browser", "device-code"]}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });

        const deviceBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "device-code")[0];
        assert.ok(deviceBtn);
        await clickButton(deviceBtn);

        const input = document.body.findAll((el) => el.tagName === "INPUT")[0];
        assert.ok(input);
        const onChange = getReactProps(input)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
        await act(async () => {
          onChange?.({ target: { value: "新工作号" } });
        });

        const form = document.body.findAll((el) => el.tagName === "FORM")[0];
        const onSubmit = getReactProps(form)?.onSubmit as ((event: { preventDefault: () => void }) => void) | undefined;
        await act(async () => {
          onSubmit?.({ preventDefault: () => {} });
          await Promise.resolve();
        });
        assert.ok(rejectCreate, "create must be pending in starting phase");

        await act(async () => {
          rejectCreate!(new VortexError("INVALID_ARGUMENT", "Invalid account label."));
          await Promise.resolve();
          await Promise.resolve();
        });

        const toastEl = document.body.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-toast"))[0];
        assert.ok(toastEl, "create failure must surface via PaperToast");
        assert.match(toastEl.textContent, /参数无效/);
        const currentInput = document.body.findAll((el) => el.tagName === "INPUT")[0];
        assert.ok(currentInput);
        assert.equal(getReactProps(currentInput)?.value, "新工作号");
        assert.equal(document.activeElement, currentInput, "focus must return to label input after remount (B13a)");
        const activeDeviceBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-value") === "device-code")[0];
        assert.equal(activeDeviceBtn?.getAttribute("aria-checked"), "true");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("isolates late create(A) responses from hijacking reopened dialog B (B1)", async () => {
    await withFakeDom(async ({ document, container }) => {
      let resolveCreateA: ((value: unknown) => void) | null = null;
      const startAccountIds: string[] = [];
      const { bridge } = createMockBridge(async (method, params) => {
        if (method === "harnessAccounts.create") {
          return await new Promise((resolve) => {
            resolveCreateA = resolve;
          });
        }
        if (method === "harnessAccounts.auth.start") {
          startAccountIds.push(String(params?.accountId ?? ""));
          return { flowId: "flow-b", kind: "browser", authUrl: "https://auth.example/b" } satisfies HarnessAuthStartResult;
        }
        if (method === "harnessAccounts.auth.status") {
          return { accountId: String(params?.accountId ?? ""), targetId: "codex-cli", supported: true, state: "logged-out" };
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      const renderDialog = (props: { open: boolean; account?: { id: string; label: string; lastAuthState: "logged-out" } | null }) => (
        <UiBridgeProvider bridge={bridge} scrollbars="native">
          <PaperToastProvider>
            <AccountAuthDialog
              open={props.open}
              targetId="codex-cli"
              targetName="Codex"
              authMethods={["browser", "device-code"]}
              account={props.account}
              onClose={() => {}}
            />
          </PaperToastProvider>
        </UiBridgeProvider>
      );

      try {
        await act(async () => { root.render(renderDialog({ open: true, account: null })); });
        const input = document.body.findAll((el) => el.tagName === "INPUT")[0];
        const onChange = getReactProps(input)?.onChange as ((event: { target: { value: string } }) => void) | undefined;
        await act(async () => { onChange?.({ target: { value: "账户A" } }); });
        const form = document.body.findAll((el) => el.tagName === "FORM")[0];
        const onSubmit = getReactProps(form)?.onSubmit as ((event: { preventDefault: () => void }) => void) | undefined;
        await act(async () => { onSubmit?.({ preventDefault: () => {} }); await Promise.resolve(); });
        assert.ok(resolveCreateA);

        // Cancel, close, and reopen dialog for existing account B before create(A) resolves.
        await act(async () => { root.render(renderDialog({ open: false, account: null })); });
        await act(async () => {
          root.render(renderDialog({ open: true, account: { id: "acc-B", label: "账户B", lastAuthState: "logged-out" } }));
          await Promise.resolve();
        });

        // Late create(A) resolves now -> must NOT overwrite account B in dialog.
        await act(async () => {
          resolveCreateA!({ id: "acc-A", targetId: "codex-cli", label: "账户A", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
          await Promise.resolve();
          await Promise.resolve();
        });

        assert.match(document.body.textContent, /账户B/);
        assert.doesNotMatch(document.body.textContent, /账户A/);
        const startBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("开始登录"))[0];
        assert.ok(startBtn);
        await clickButton(startBtn);
        assert.deepEqual(startAccountIds, ["acc-B"]);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("ignores external logged-in events in ready state, guards stale status reads, and preserves known state on failed re-login (B2/B3)", async () => {
    await withFakeDom(async ({ document, container }) => {
      let authenticatedCount = 0;
      let closedCount = 0;
      const { bridge, emit } = createMockBridge(async (method, params) => {
        if (method === "harnessAccounts.auth.start") {
          return { flowId: "flow-b2", kind: "browser", authUrl: "https://auth.example/b2" } satisfies HarnessAuthStartResult;
        }
        if (method === "harnessAccounts.auth.status") {
          return {
            accountId: String(params?.accountId ?? "acc-b2"),
            targetId: "codex-cli",
            supported: true,
            state: "logged-in",
            accountLabel: "stale@example.com",
          } satisfies HarnessAccountAuthStatusResult;
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="codex-cli"
                  targetName="Codex"
                  authMethods={["browser", "device-code"]}
                  account={{ id: "acc-b2", label: "已登主号", lastAuthState: "logged-in" }}
                  onClose={() => { closedCount += 1; }}
                  onAuthenticated={() => { authenticatedCount += 1; }}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await Promise.resolve(); });

        // B2: External logged-in event while in ready state must NOT close dialog or trigger onAuthenticated.
        await act(async () => {
          emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
            action: "auth-changed",
            accountId: "acc-b2",
            targetId: "codex-cli",
            state: "logged-in",
          });
          await Promise.resolve();
        });
        assert.equal(authenticatedCount, 0);
        assert.equal(closedCount, 0);

        // Start browser flow, then receive STATUS_READ_FAILED -> must keep Refresh Status and NOT close from stale cached logged-in (B3).
        const startBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("开始登录"))[0];
        await clickButton(startBtn);
        assert.match(document.body.textContent, /https:\/\/auth\.example\/b2/);

        await act(async () => {
          emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
            action: "auth-changed",
            accountId: "acc-b2",
            targetId: "codex-cli",
            state: "unknown",
            reason: "STATUS_READ_FAILED",
          });
          await Promise.resolve();
        });
        assert.equal(authenticatedCount, 0);
        assert.equal(closedCount, 0);
        assert.ok(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("刷新状态")).length > 0);

        // B3: LOGIN_EXPIRED during re-login of already logged-in account must preserve 已登录 badge instead of forcing 未登录.
        await act(async () => {
          emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {
            action: "auth-changed",
            accountId: "acc-b2",
            targetId: "codex-cli",
            state: "unknown",
            reason: "LOGIN_EXPIRED",
          });
          await Promise.resolve();
        });
        assert.match(document.body.textContent, /已登录/);
        assert.match(document.body.textContent, /重试登录/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("resumes existing pendingFlow with cancel entry and preserves flow if cancel RPC fails (B4 / UX P1-3)", async () => {
    await withFakeDom(async ({ document, container }) => {
      let cancelAttempt = 0;
      const { bridge } = createMockBridge(async (method) => {
        if (method === "harnessAccounts.auth.status") {
          return {
            accountId: "acc-pending-1",
            targetId: "codex-cli",
            supported: true,
            state: "logged-out",
            pendingFlow: {
              flowId: "existing-flow",
              kind: "browser",
              authUrl: "https://auth.openai.com/oauth/existing",
              startedAt: "2026-01-01T00:00:00Z",
            },
          };
        }
        if (method === "harnessAccounts.auth.cancel") {
          cancelAttempt += 1;
          if (cancelAttempt === 1) {
            throw new VortexError("UNAVAILABLE", "Daemon temporarily busy");
          }
          return { cancelled: true };
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <AccountAuthDialog
                  open
                  targetId="codex-cli"
                  targetName="Codex"
                  authMethods={["browser", "device-code"]}
                  account={{
                    id: "acc-pending-1",
                    label: "团队 Pro",
                    lastAuthState: "logged-out",
                    pendingFlow: {
                      flowId: "existing-flow",
                      state: "pending",
                      startedAt: "2026-01-01T00:00:00Z",
                    },
                  }}
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await Promise.resolve(); });

        // Immediately resumes pending state with auth URL and Cancel Sign-In button.
        assert.match(document.body.textContent, /登录中/);
        assert.match(document.body.textContent, /https:\/\/auth\.openai\.com\/oauth\/existing/);

        // 1st cancel fails -> must NOT claim cancelled or clear auth URL; surfaces error toast.
        const cancelBtn1 = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("取消登录"))[0];
        assert.ok(cancelBtn1);
        await clickButton(cancelBtn1);
        assert.match(document.body.textContent, /https:\/\/auth\.openai\.com\/oauth\/existing/);
        assert.doesNotMatch(document.body.textContent, /已取消本次登录授权/);
        assert.ok(document.body.findAll((el) => el.getAttribute("role") === "alert" && el.className.includes("sp-toast")).length > 0);

        // 2nd cancel succeeds -> returns cleanly to ready state with method selector.
        const cancelBtn2 = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("取消登录"))[0];
        assert.ok(cancelBtn2);
        await clickButton(cancelBtn2);
        assert.match(document.body.textContent, /已取消本次登录授权/);
        assert.match(document.body.textContent, /开始登录/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});

describe("HarnessAccountsPanel native slot interactions (TODO #AF)", () => {
  it("supports enable toggle, keyboard reorder, set-primary, and read-only check while never exposing remove/auth-start for the native slot", async () => {
    await withFakeDom(async ({ document, container }) => {
      const NATIVE_ID = "native-codex-cli";
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const makeAcc = (overrides: Record<string, unknown>) => ({
        id: "acc-managed",
        targetId: "codex-cli",
        label: "Managed",
        accountLabel: "managed@example.com",
        lastAuthState: "logged-in",
        rank: 1,
        enabled: true,
        usedBy: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        quota: {
          scope: "account",
          scopeId: "acc-managed",
          state: "ok",
          source: "adapter-query",
          checkedAt: new Date(Date.now() - 60_000).toISOString(),
          windows: [{ key: "5h", usedPercent: 20 }],
        },
        ...overrides,
      });
      const accounts = [
        makeAcc({ id: "acc-managed", label: "Managed", priority: 1, rank: 1 }),
        makeAcc({
          id: NATIVE_ID,
          isNative: true,
          label: "本机原生",
          accountLabel: undefined,
          priority: 2,
          rank: 2,
        }),
      ];

      const { bridge } = createMockBridge(async (method, params) => {
        const record = (params ?? {}) as Record<string, unknown>;
        calls.push({ method, params: record });
        if (method === "harnessAccounts.auth.status") {
          return {
            accountId: NATIVE_ID,
            targetId: "codex-cli",
            supported: true,
            state: "logged-in",
            accountLabel: "native@example.com",
          } satisfies HarnessAccountAuthStatusResult;
        }
        if (method === "harnessAccounts.update") return accounts[0] as never;
        if (method === "harnessAccounts.reorder") {
          return { accounts, pool: { targetId: "codex-cli", selectedAccountId: "acc-managed", fallbackUsed: false, exhausted: false, candidates: [] } };
        }
        if (method === "harnessAccounts.setPrimary") {
          return { accounts, pool: { targetId: "codex-cli", selectedAccountId: NATIVE_ID, fallbackUsed: false, exhausted: false, candidates: [] } };
        }
        return {};
      });

      let reloads = 0;
      let changed = 0;
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <HarnessAccountsPanel
                  harnessId="codex-main"
                  targetId="codex-cli"
                  targetName="Codex"
                  accounts={accounts as never}
                  loading={false}
                  onReload={async () => { reloads += 1; }}
                  onChanged={() => { changed += 1; }}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });

        assert.match(document.body.textContent, /本机原生/);
        assert.equal(document.body.textContent.includes(NATIVE_ID), false, "native raw ID must never appear in DOM text");
        const nativeRow = document.body.findAll(
          (el) => el.getAttribute("data-qmatrix-row-index") === "1" && (el.className ?? "").includes("sp-qmatrix-row"),
        )[0];
        assert.ok(nativeRow, "expected native row at index 1");
        assert.equal(nativeRow.textContent.includes(NATIVE_ID), false);

        const nativeRowButtons = nativeRow.findAll((el) => el.tagName === "BUTTON");
        assert.equal(nativeRowButtons.some((el) => (el.getAttribute("aria-label") ?? "").includes("更多操作")), false);
        const checkBtn = nativeRowButtons.find((el) => el.getAttribute("data-action") === "harness-account-check-status");
        assert.ok(checkBtn, "expected read-only native check-status button");

        // 1) Toggle enable switch on the native slot (only enabled is sent, never label).
        const switchInput = nativeRow.findAll((el) => el.tagName === "INPUT" && el.getAttribute("role") === "switch")[0];
        assert.ok(switchInput, "expected enabled switch for native slot");
        const onSwitch = getReactProps(switchInput)?.onChange as ((event: { target: { checked: boolean } }) => void) | undefined;
        assert.ok(onSwitch);
        await act(async () => {
          onSwitch({ target: { checked: false } });
          await Promise.resolve();
          await Promise.resolve();
        });
        const updateCall = calls.find((c) => c.method === "harnessAccounts.update");
        assert.ok(updateCall, "expected harnessAccounts.update call");
        assert.deepEqual(updateCall.params, { accountId: NATIVE_ID, enabled: false });
        assert.equal("label" in updateCall.params, false);

        // 2) Keyboard reorder via ArrowUp on the native drag handle -> native moves to #1.
        const dragHandle = nativeRow.findAll((el) => (el.className ?? "").includes("sp-qmatrix-drag-handle"))[0];
        assert.ok(dragHandle, "expected drag handle on native row");
        const onKeyDown = getReactProps(dragHandle)?.onKeyDown as ((event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void) | undefined;
        assert.ok(onKeyDown);
        await act(async () => {
          onKeyDown({ key: "ArrowUp", preventDefault() {}, stopPropagation() {} });
          await Promise.resolve();
          await Promise.resolve();
        });
        const reorderCall = calls.find((c) => c.method === "harnessAccounts.reorder");
        assert.ok(reorderCall, "expected harnessAccounts.reorder call");
        assert.deepEqual(reorderCall.params, { targetId: "codex-cli", accountIds: [NATIVE_ID, "acc-managed"] });

        // 3) Set primary on native row is available.
        const setPrimaryBtn = nativeRow.findAll((el) => el.getAttribute("data-action") === "quota-matrix-set-primary")[0];
        assert.ok(setPrimaryBtn, "expected set-primary action for native slot");
        await clickButton(setPrimaryBtn);
        assert.ok(calls.some((c) => c.method === "harnessAccounts.setPrimary" && c.params.accountId === NATIVE_ID));

        // 4) Read-only check-status calls auth.status with refresh; machine id goes over RPC only, never DOM text.
        await clickButton(checkBtn);
        const statusCall = calls.find((c) => c.method === "harnessAccounts.auth.status");
        assert.ok(statusCall);
        assert.deepEqual(statusCall.params, { accountId: NATIVE_ID, refresh: true, harnessId: "codex-main" });
        assert.equal(document.body.textContent.includes(NATIVE_ID), false);
        assert.ok(reloads >= 1);
        assert.ok(changed >= 1);

        // 5) Never invokes managed-only auth/logout/remove endpoints for the native slot.
        for (const forbidden of ["harnessAccounts.auth.start", "harnessAccounts.auth.logout", "harnessAccounts.remove"]) {
          assert.equal(calls.some((c) => c.method === forbidden), false, `${forbidden} must not be invoked`);
        }
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("Wave C1 R-1 & R-7: EmbeddedFeedbackOrb surfaces failure visibly and QuickLaunch validates CWD before copy/attach writes", async () => {
    await withFakeDom(async ({ document, container }) => {
      // 1) R-1 UI: EmbeddedFeedbackOrb in embedded surface shows visible role="alert" when capture fails
      document.documentElement.classList.add("is-embedded");
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const { bridge: baseBridge } = createMockBridge(async (method, params) => {
        calls.push({ method, params: params ?? {} });
        if (method === "core.identities.catalog") {
          return {
            harnesses: [
              { id: "codex-main", name: "Codex", targetId: "codex-cli", available: true, granted: true },
            ],
            adapters: [{ targetId: "codex-cli", displayName: "Codex", kind: "cli" }],
            identities: [
              {
                ref: { harness: "codex-main" },
                name: "Codex",
                default: true,
                harnessId: "codex-main",
                targetId: "codex-cli",
                tuiSupported: true,
              },
              {
                ref: { identity: "coder-1" },
                name: "Coder 1",
                default: false,
                harnessId: "codex-main",
                targetId: "codex-cli",
                tuiSupported: true,
              },
            ],
            issues: [],
          };
        }
        if (method === "locations.terminalApps") {
          return { embeddedSupported: true, apps: [] };
        }
        return {};
      });
      const bridge: UiBridge = {
        ...baseBridge,
        feedbackCaptureAndOpen: async () => {
          throw new Error("FORBIDDEN");
        },
      };
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <IdentityQuickLaunchDialog
                  mode="combination"
                  combinationId="combo-1"
                  combinationName="Dev Combo"
                  defaultCwd="relative/bad-dir"
                  open
                  onClose={() => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });

        // 1) U-1/#15: Embedded surfaces no longer mount floating .sp-feedback-orb (quick feedback lives on outer shell rail footer)
        const orbBtn = document.body.findAll((el) => el.getAttribute("data-action") === "feedback-orb-capture")[0];
        assert.equal(orbBtn, undefined, "embedded surface must not render floating feedback orb (U-1)");

        // 2) R-7: Submitting combination quick launch with invalid relative CWD blocks BEFORE any write or launch RPC
        const submitBtn = document.body.findAll((el) => el.getAttribute("data-action") === "quick-launch-submit")[0];
        assert.ok(submitBtn, "expected quick-launch-submit button");
        const countWrites = () =>
          calls.filter((c) =>
            c.method === "core.identities.copy" ||
            c.method === "core.identities.attachCombination" ||
            c.method === "sessions.workbenchOpen" ||
            c.method === "sessions.openTuiExternal",
          ).length;

        // Test strategy tabs (fork / attach / create) — invalid CWD must produce 0 write/launch calls
        for (const stratLabel of ["复制", "挂载", "新建"]) {
          const stratBtn = document.body.findAll(
            (el) => el.tagName === "BUTTON" && el.textContent.includes(stratLabel) && el.getAttribute("role") === "radio",
          )[0];
          if (stratBtn) {
            await clickButton(stratBtn);
            await act(async () => { await Promise.resolve(); });
          }
          await clickButton(submitBtn);
          await act(async () => { await Promise.resolve(); });
          assert.equal(countWrites(), 0, `invalid relative CWD under strategy ${stratLabel} must perform 0 writes/launches`);
        }
      } finally {
        document.documentElement.classList.remove("is-embedded");
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("pool.refresh returning unchanged checkedAt keeps cache notice without green check", async () => {
    await withFakeDom(async ({ document }) => {
      const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
      const container = document.createElement("div");
      document.body.appendChild(container);
      const staleIso = "2026-01-01T00:00:00.000Z";
      const futureIso = new Date(Date.now() + 90_000).toISOString();

      const makeAcc = (id: string, label: string, rank: number, priority: number) => ({
        id,
        targetId: "codex-cli",
        label,
        rank,
        priority,
        enabled: true,
        lastAuthState: "logged-in" as const,
        createdAt: staleIso,
        updatedAt: staleIso,
        usedBy: [],
        quota: {
          scope: "account" as const,
          scopeId: id,
          state: "ok" as const,
          source: "adapter-query" as const,
          checkedAt: staleIso,
          windows: [{ key: "5h", usedPercent: 20, resetsAt: futureIso }],
        },
      });

      const accounts = [
        makeAcc("acc-1", "Alpha", 1, 0),
        makeAcc("acc-2", "Beta", 2, 1),
        makeAcc("acc-3", "Gamma", 3, 2),
        makeAcc("acc-4", "Delta", 4, 3),
      ];

      const bridge: UiBridge = {
        invoke: async <T,>(method: string): Promise<T> => {
          if (method === "harnessAccounts.pool.refresh") {
            return {
              targetId: "codex-cli",
              results: [
                { accountId: "acc-1", snapshot: accounts[0]!.quota },
                { accountId: "acc-2", snapshot: accounts[1]!.quota },
                { accountId: "acc-3", snapshot: accounts[2]!.quota },
                { accountId: "acc-4", snapshot: null, error: "FAILED_PRECONDITION" },
              ],
              pool: {
                targetId: "codex-cli",
                selectedAccountId: "acc-1",
                fallbackUsed: false,
                exhausted: false,
                candidates: [],
              },
            } as T;
          }
          return {} as T;
        },
        onEvent: () => () => {},
        getPreferences: async () => ({} as UiPreferences),
        setPreferences: async () => ({} as UiPreferences),
        onPreferencesChange: () => () => {},
      };

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <HarnessAccountsPanel
                  harnessId="codex-main"
                  targetId="codex-cli"
                  targetName="Codex"
                  accounts={accounts}
                  loading={false}
                  onReload={async () => {}}
                />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
        });
        await act(async () => { await flush(); });

        const refreshAllBtn = document.body.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "quota-matrix-refresh-all",
        )[0];
        assert.ok(refreshAllBtn, "expected refresh-all button");

        await clickButton(refreshAllBtn);
        // Wait past MIN_REFRESH_SPIN_MS (650ms) so the button settles its post-refresh phase.
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 720));
        });

        const notices = document.body.findAll(
          (el) => el.getAttribute("data-tone") === "warn" && /保留/.test(el.textContent),
        );
        assert.ok(notices.length > 0, "expected retained-cache warn notice for unchanged pool.refresh snapshots");
        const noticeText = notices[0]!.textContent;
        assert.match(noticeText, /3 个保留缓存/);
        assert.match(noticeText, /1 个失败/);
        assert.doesNotMatch(noticeText, /已刷新|成功/);

        assert.notEqual(refreshAllBtn.getAttribute("data-refresh-phase"), "ok");
        assert.equal(refreshAllBtn.getAttribute("data-refresh-phase"), "unchanged");
        assert.ok(!refreshAllBtn.className.includes("is-ok"));
        assert.doesNotMatch(refreshAllBtn.textContent, /已刷新/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});
