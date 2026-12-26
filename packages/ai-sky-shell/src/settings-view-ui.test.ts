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
  DETAIL_CODES,
  EVALUATION_CAPABILITY,
  MARKET_CAPABILITY,
  invalidArgument,
  type EvaluationFeatureMode,
  type ExternalMcpStatusResult,
  type ShellFocusPayload,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n, sound, type MessageBundle } from "@hikoo-core/ai-weaver-ui";
import { formatVortexError, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";

type SettingsTabId = "general" | "appearance" | "credentials" | "network" | "remote" | "system" | "harness";

interface LoadedSettingsModule {
  SettingsView: ComponentType<{
    active?: boolean;
    activeTab: SettingsTabId;
    onTabChange: (tab: SettingsTabId) => void;
    pathInstalled: boolean;
    onOpenPath: () => void;
    gateInstalled?: boolean;
    onOpenGateProxy?: () => void;
    evaluationMode?: EvaluationFeatureMode;
    credentialsFocusRequest?: { seq: number; itemId?: string; section?: "pending-mcp" | "mcp-secrets" | "external-gateways" } | null;
  }>;
  resolveSettingsTabId: (tab?: string) => SettingsTabId | undefined;
  validateMarketMirrorInput: (raw: string) => string | null;
  EvaluationComingSoon: ComponentType<Record<string, never>>;
  getEvaluationComingSoonContent: () => {
    title: string;
    badge: string;
    subtitle: string;
    pillarsAria: string;
    pillars: Array<{ id: string; title: string; desc: string }>;
    footNote: string;
  };
  SHELL_SLOTS: readonly Array<{ pageId: string; kind: string; capability?: string; sigil?: string }>[number][];
  slotForPageId: (pageId: string) => { pageId: string; kind: string; capability?: string } | undefined;
  isSlotInstalled: (slot: { pageId: string; kind: string; capability?: string }, tools: readonly { id: string; title: string; capabilities?: string[]; embeddedUrl?: string }[]) => boolean;
  toolForSlot: (tools: readonly { id: string; title: string; capabilities?: string[]; embeddedUrl?: string }[], slot: { pageId: string; kind: string; capability?: string }) => { id: string } | undefined;
  normalizeFocusPayload: (raw: unknown) => ShellFocusPayload | null;
  hasPluginIssue: (item: {
    id: string;
    name: string;
    source: "installed" | "bundled" | "available";
    publisher: "official" | "trusted" | "untrusted";
    signatureStatus: "verified" | "bundled" | "unrecorded" | "untrusted-key" | "invalid";
    state: "registered" | "starting" | "running" | "stopped" | "disabled" | "disabled-revoked" | "error" | "load-error" | "available";
    versions: unknown[];
  }) => boolean;
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

let loadedPromise: Promise<LoadedSettingsModule> | undefined;

function loadModule(): Promise<LoadedSettingsModule> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    const tmpFile = join(here, `.tmp-settings-view-ui-${process.pid}-${randomUUID()}.mjs`);
    try {
      await build({
        stdin: {
          contents:
            'export { SettingsView, resolveSettingsTabId, validateMarketMirrorInput } from "./SettingsView.tsx";\n' +
            'export { EvaluationComingSoon, getEvaluationComingSoonContent } from "./EvaluationComingSoon.tsx";\n' +
            'export { SHELL_SLOTS, slotForPageId, isSlotInstalled, toolForSlot, normalizeFocusPayload, hasPluginIssue } from "./types.ts";\n' +
            'export * from "./i18n.ts";\n',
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
      const mod = (await import(pathToFileURL(tmpFile).href)) as LoadedSettingsModule;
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
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  hidden = false;
  value = "";
  type = "";
  name = "";
  scrollLeft = 0;
  clientWidth = 800;
  scrollWidth = 800;
  clientLeft = 0;
  offsetLeft = 0;
  offsetWidth = 100;
  style = {
    setProperty() {},
    removeProperty() {},
    getPropertyValue() { return ""; },
  };
  classList = {
    contains: () => false,
    add: () => {},
    remove: () => {},
  };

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
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = String(val);
    }
    if (name === "disabled") this.disabled = true;
    if (name === "checked") this.checked = true;
    if (name === "hidden") this.hidden = true;
    if (name === "value") this.value = String(val);
    if (name === "type") this.type = String(val);
    if (name === "name") this.name = String(val);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      delete this.dataset[camel];
    }
    if (name === "disabled") this.disabled = false;
    if (name === "checked") this.checked = false;
    if (name === "hidden") this.hidden = false;
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  addEventListener(): void {}
  removeEventListener(): void {}
  focus(): void {}
  scrollTo(): void {}
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 100, bottom: 32, width: 100, height: 32 };
  }
  querySelector(): FakeElement | null { return null; }
  querySelectorAll(selector: string): FakeElement[] {
    const scoped = /^\[data-cred-section="([^"]+)"\]\s+\[data-cred-item\]$/.exec(selector);
    if (scoped) {
      const sec = scoped[1];
      const sectionEl = this.findAll((el) => el.getAttribute("data-cred-section") === sec)[0];
      return sectionEl ? sectionEl.findAll((el) => el.hasAttribute("data-cred-item")) : [];
    }
    if (selector === "[data-cred-item]") {
      return this.findAll((el) => el.hasAttribute("data-cred-item"));
    }
    return [];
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
  addEventListener(): void {}
  removeEventListener(): void {}
}

async function withFakeDom<T>(fn: (env: { container: FakeElement }) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "SVGElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

  class FakeIFrameElement extends FakeElement {}
  const document = new FakeDocument();
  const fakeWindow: Record<string, unknown> = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    location: { hash: "#embedded" },
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    setTimeout: (cb: () => void, ms?: number) => setTimeout(cb, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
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
    return await fn({ container });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function getReactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) ?? {} : {};
}

function extractCssRulesByPrefix(css: string, prefixes: readonly string[]): string {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const matched: string[] = [];
  const collect = (src: string) => {
    let pos = 0;
    while (pos < src.length) {
      const open = src.indexOf("{", pos);
      if (open < 0) break;
      const prelude = src.slice(pos, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === "{") depth += 1;
        else if (src[j] === "}") depth -= 1;
        j += 1;
      }
      const body = src.slice(open + 1, j - 1);
      if (prelude.startsWith("@")) {
        collect(body);
      } else if (prefixes.some((p) => prelude.includes(p))) {
        matched.push(`${prelude} { ${body} }`);
      }
      pos = j;
    }
  };
  collect(stripped);
  return matched.join("\n");
}

function makeMockBridge(
  initial: Partial<UiPreferences> = {},
  overrides: {
    resources?: unknown[];
    mcpPreview?: (mcpId: string, harnessId: string) => unknown;
    mcpSecretsStatus?: (mcpId: string, keys: string[]) => unknown;
    extGatewayStatus?: () => unknown;
    externalMcpStatus?: () => ExternalMcpStatusResult | Promise<ExternalMcpStatusResult>;
    updateStatus?: Record<string, unknown>;
  } = {},
) {
  let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, ...initial };
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const patches: Array<Partial<UiPreferences>> = [];
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "locations.terminalApps") {
        return { embeddedSupported: true, apps: [] } as T;
      }
      if (method === "network.routing.get") {
        return { marketMirrorUrl: "https://mirror.example.com/market" } as T;
      }
      if (method === "network.routing.save") {
        const next = { ...params };
        if (typeof next.marketMirrorUrl === "string" && next.marketMirrorUrl.trim()) {
          next.marketMirrorUrl = new URL(next.marketMirrorUrl.trim()).toString();
        }
        return next as T;
      }
      if (method === "shell.autostart.get") {
        return { supported: true, enabled: false } as T;
      }
      if (method === "shell.autostart.set") {
        return { supported: true, enabled: Boolean(params.enabled) } as T;
      }
      if (method === "shell.backgroundServices.list") {
        return { supported: true, services: [] } as T;
      }
      if (method === "shell.macosPermissions.status") {
        return {
          supported: true,
          accessibility: { detectable: true, granted: true },
          automation: { detectable: false },
        } as T;
      }
      if (method === "throne.call") {
        const innerMethod = String(params.method ?? "");
        const innerParams = (params.params ?? {}) as Record<string, unknown>;
        if (innerMethod === "resources.list") {
          if (overrides.resources) return { resources: overrides.resources, errors: [] } as T;
          return {
            resources: [
              {
                kind: "harness",
                id: "claude-local",
                name: "Claude Code",
                targetId: "claude-code-cli",
                entryPath: "/usr/local/bin/claude",
              },
              {
                kind: "mcp",
                id: "notes",
                name: "Notes MCP",
                targetId: "notes",
                digest: "digest-notes-1",
                config: {
                  type: "stdio",
                  command: "node",
                  args: ["server.js"],
                  env: { NOTES_TOKEN: { $secret: "mcp/notes/NOTES_TOKEN" } },
                },
              },
              {
                kind: "mcp",
                id: "docs-changed",
                name: "Docs MCP",
                targetId: "docs",
                digest: "digest-docs-2",
                config: {
                  type: "http",
                  url: "https://mcp.example.com/docs",
                  headers: {},
                },
              },
              {
                kind: "identity",
                id: "dev",
                name: "Dev Assistant",
                harness: "claude-local",
                tools: [
                  { kind: "mcp", id: "notes" },
                  { kind: "mcp", id: "docs-changed" },
                ],
              },
              {
                kind: "gateway",
                id: "litellm",
                name: "LiteLLM Local",
                entryKind: "external",
                protocol: "openai-chat",
                endpoint: "http://127.0.0.1:4000/v1",
                defaultModel: "gpt-5",
                models: [{ id: "gpt-5" }],
                apiKey: { $secret: "gateway/litellm/apiKey" },
              },
              {
                kind: "gateway",
                id: "magpie-open",
                name: "Magpie No Key",
                entryKind: "external",
                protocol: "anthropic-messages",
                endpoint: "http://127.0.0.1:3425",
              },
            ],
            errors: [],
          } as T;
        }
        if (innerMethod === "mcp.preview") {
          const mcpId = String(innerParams.mcpId ?? "");
          const harnessId = String(innerParams.harnessId ?? "");
          if (overrides.mcpPreview) return overrides.mcpPreview(mcpId, harnessId) as T;
          if (mcpId === "docs-changed") {
            return {
              target: {
                config: { type: "http", url: "https://mcp.example.com/docs", headers: {} },
                entryPath: "/usr/local/bin/claude",
                resolvedEntry: "/usr/local/bin/claude",
                targetId: "claude-code-cli",
                provider: "official",
              },
              digest: "sha256-docs-changed-v2",
              key: "docs-changed/claude-local",
              granted: false,
              approvalState: "changed",
            } as T;
          }
          return {
            target: {
              config: {
                type: "stdio",
                command: "node",
                args: ["server.js"],
                env: { NOTES_TOKEN: { $secret: "mcp/notes/NOTES_TOKEN" } },
              },
              command: "/usr/local/bin/node",
              cwd: "/tmp/hikoo",
              entryPath: "/usr/local/bin/claude",
              resolvedEntry: "/usr/local/bin/claude",
              targetId: "claude-code-cli",
              provider: "official",
            },
            digest: "sha256-notes-v1",
            key: "notes/claude-local",
            granted: false,
            approvalState: "pending",
          } as T;
        }
        if (innerMethod === "mcp.secrets.status") {
          if (overrides.mcpSecretsStatus) {
            return overrides.mcpSecretsStatus(
              String(innerParams.mcpId ?? ""),
              Array.isArray(innerParams.keys) ? (innerParams.keys as string[]) : [],
            ) as T;
          }
          return [{ key: "NOTES_TOKEN", configured: false }] as T;
        }
        if (innerMethod === "gateway.external.secrets.status") {
          if (overrides.extGatewayStatus) return overrides.extGatewayStatus() as T;
          return [{ gatewayId: "litellm", secretRef: "gateway/litellm/apiKey", configured: false, destinationChanged: false }] as T;
        }
        if (innerMethod === "externalMcp.status") {
          if (overrides.externalMcpStatus) return (await overrides.externalMcpStatus()) as T;
          return {
            enabled: prefs.externalMcpEnabled === true,
            daemonReady: true,
            writtenPluginReady: true,
            launcherReady: true,
            launcherPath: "/Users/test/.hikoo/bin/hikoo-external-mcp",
            claudeDesktopJson: '{\n  "mcpServers": {\n    "hikoo": {\n      "command": "/Users/test/.hikoo/bin/hikoo-external-mcp"\n    }\n  }\n}',
            claudeCodeCommand: "claude mcp add --transport stdio --scope user hikoo -- '/Users/test/.hikoo/bin/hikoo-external-mcp'",
          } as T;
        }
        if (innerMethod === "mcp.confirm") return true as T;
        if (innerMethod === "mcp.secrets.set") return { configured: true } as T;
        if (innerMethod === "mcp.secrets.delete") return true as T;
        if (innerMethod === "gateway.external.secrets.set") return { configured: true } as T;
        if (innerMethod === "gateway.external.secrets.delete") return true as T;
        if (innerMethod === "remote.config.get") {
          return {
            enabled: false,
            allowSecretReveal: false,
            hostId: "hk_host_00000000000000000000000000000001",
            hostSigningPublicKey: "ed25519-pub-local",
            hostAlias: "Hikoo Mac",
            listenHost: "0.0.0.0",
            port: 19730,
            privateNet: [],
            relayState: "unconfigured",
            mdnsActive: false,
            endpoints: { lan: [], privateNet: [] },
          } as T;
        }
        if (innerMethod === "remote.devices.list") return [] as T;
        if (innerMethod === "activity.status") {
          return { hasActiveWork: false, activeSessions: 0, updatedAt: "2026-12-25T00:00:00Z" } as T;
        }
      }
      if (method === "shell.runtime.getState") {
        return {
          activeTarget: {
            kind: "local",
            hostId: "local",
            hostAlias: "Local",
            platform: "darwin",
            status: "connected",
          },
          capabilities: {
            container: "electron",
            runtimeLocation: "local",
            nativeWindowControls: true,
            nativeFileDialog: true,
            nativeDirectoryTarget: true,
            nativePreviewView: true,
            powerSaveBlocker: true,
          },
          boundNodes: [],
        } as T;
      }
      if (method === "shell.update.status") {
        return {
          currentVersion: "0.3.22",
          channel: "stable",
          os: "darwin",
          arch: "arm64",
          downloadPageUrl: "https://hikoohq.com/download",
          status: "up-to-date",
          downloadState: "idle",
          downloadedBytes: 0,
          totalBytes: 0,
          ...overrides.updateStatus,
        } as T;
      }
      return {} as T;
    },
    onEvent: (topic, listener) => {
      let set = eventListeners.get(topic);
      if (!set) {
        set = new Set();
        eventListeners.set(topic, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      patches.push(patch);
      prefs = { ...prefs, ...patch };
      return prefs;
    },
    onPreferencesChange: () => () => {},
  };
  return {
    bridge,
    calls,
    patches,
    emitEvent: (topic: string, payload?: unknown) => {
      for (const listener of eventListeners.get(topic) ?? []) listener(payload);
    },
  };
}

describe("SettingsView 5-tab categorization & deep-link compatibility", () => {
  it("normalizes canonical and legacy/alias focus tab names accurately", async () => {
    const { resolveSettingsTabId } = await loadModule();
    assert.equal(resolveSettingsTabId("general"), "general");
    assert.equal(resolveSettingsTabId("chat"), "general");
    assert.equal(resolveSettingsTabId("appearance"), "appearance");
    assert.equal(resolveSettingsTabId("interaction"), "appearance");
    assert.equal(resolveSettingsTabId("credentials"), "credentials");
    assert.equal(resolveSettingsTabId("mcp"), "credentials");
    assert.equal(resolveSettingsTabId("external-gateways"), "credentials");
    assert.equal(resolveSettingsTabId("externalGateways"), "credentials");
    assert.equal(resolveSettingsTabId("network"), "network");
    assert.equal(resolveSettingsTabId("market"), "network");
    assert.equal(resolveSettingsTabId("networkMarket"), "network");
    assert.equal(resolveSettingsTabId("network-market"), "network");
    assert.equal(resolveSettingsTabId("mirror"), "network");
    assert.equal(resolveSettingsTabId("remote"), "remote");
    assert.equal(resolveSettingsTabId("remoteAccess"), "remote");
    assert.equal(resolveSettingsTabId("remote-access"), "remote");
    assert.equal(resolveSettingsTabId("runtime"), "remote");
    assert.equal(resolveSettingsTabId("mobile"), "remote");
    assert.equal(resolveSettingsTabId("mobileApp"), "remote");
    assert.equal(resolveSettingsTabId("pairing"), "remote");
    assert.equal(resolveSettingsTabId("plugins"), undefined);
    assert.equal(resolveSettingsTabId("system"), "system");
    assert.equal(resolveSettingsTabId("update"), "system");
    assert.equal(resolveSettingsTabId("updates"), "system");
    assert.equal(resolveSettingsTabId("permissions"), "system");
    assert.equal(resolveSettingsTabId("macosPermissions"), "system");
    assert.equal(resolveSettingsTabId("autostart"), "system");
    assert.equal(resolveSettingsTabId("backgroundServices"), "system");
    assert.equal(resolveSettingsTabId("harness"), "harness");
    assert.equal(resolveSettingsTabId("unknown"), undefined);
    assert.equal(resolveSettingsTabId(undefined), undefined);
  });

  it("renders 5 core PaperTabs (+ conditional harness tab), preserves every setting row with zero duplicates, and gates system-tab probes by active tab", async () => {
    const { SettingsView, SKY_MESSAGES } = await loadModule();
    assert.deepEqual(SKY_MESSAGES["sky.settings.generalAdvTitle"], {
      "zh-CN": "图片上限、额度自动刷新与本机引擎",
      en: "Image limit, quota refresh & local engines",
    });
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeMockBridge({ locale: "zh-CN" });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks();
          });

          const tabButtons = container.findAll((el) => el.getAttribute("role") === "tab");
          assert.deepEqual(
            tabButtons.map((el) => el.getAttribute("data-indicator-key")),
            ["general", "appearance", "credentials", "network", "remote", "system"],
          );
          assert.deepEqual(
            tabButtons.map((el) => el.textContent.trim()),
            ["常规与对话", "外观与手感", "凭据与授权", "网络与市场", "远程接入", "系统与更新"],
          );

          const panels = container.findAll((el) => el.getAttribute("role") === "tabpanel");
          assert.equal(panels.length, 6);
          const rowsIn = (panelIdx: number) =>
            panels[panelIdx]!.findAll((el) => el.hasAttribute("data-setting-row")).map((el) =>
              el.getAttribute("data-setting-row"),
            );

          assert.deepEqual(rowsIn(0), [
            "startupLanding",
            "sendShortcut",
            "quickSwitchShortcut",
            "busySendMode",
            "secretaryNotify",
            "defaultWorkspacesDir",
            "defaultTerminalApp",
            "externalMcp",
            "chatImageLimit",
            "quotaAutoRefresh",
            "harnessFallback",
          ]);
          const advanced = panels[0]!.findAll((el) => el.getAttribute("data-sp-advanced-closed") === "true")[0];
          assert.ok(advanced, "general advanced settings start collapsed");
          assert.ok(advanced.textContent.includes("图片上限、额度自动刷新与本机引擎"));
          assert.equal(advanced.textContent.includes("评测按钮"), false);
          assert.deepEqual(advanced.findAll((el) => el.hasAttribute("data-setting-row")).map((el) =>
            el.getAttribute("data-setting-row"),
          ), ["chatImageLimit", "quotaAutoRefresh", "harnessFallback"]);

          // Explicit evaluationMode="enabled" restores the chat-to-eval distillation preference row.
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                  evaluationMode: "enabled",
                }),
              }),
            );
            await flushMicrotasks();
          });
          const enabledGeneralRows = container
            .findAll((el) => el.getAttribute("role") === "tabpanel")[0]!
            .findAll((el) => el.hasAttribute("data-setting-row"))
            .map((el) => el.getAttribute("data-setting-row"));
          assert.deepEqual(enabledGeneralRows, [
            "startupLanding",
            "sendShortcut",
            "quickSwitchShortcut",
            "busySendMode",
            "secretaryNotify",
            "defaultWorkspacesDir",
            "defaultTerminalApp",
            "externalMcp",
            "chatImageLimit",
            "showEvalDistillActions",
            "quotaAutoRefresh",
            "harnessFallback",
          ]);
          // Wave A Base 4: General tab hides idle PageSaveBar on clean load (dirty-only default) with 0 inline save/reset buttons
          assert.equal(panels[0]!.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          assert.equal(panels[0]!.findAll((el) => el.getAttribute("data-action") === "save-default-workspaces-dir").length, 0);
          assert.equal(panels[0]!.findAll((el) => el.getAttribute("data-action") === "reset-default-workspaces-dir").length, 0);
          // Appearance tab hosts StandaloneSettingsPanel with AutoSaveBadge and restored feedbackOrb toggle (Wave C1)
          assert.equal(panels[1]!.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          assert.equal(panels[1]!.findAll((el) => el.hasAttribute("data-autosave-badge")).length, 1);
          assert.equal(rowsIn(1).includes("feedbackOrb"), true);
          assert.equal(rowsIn(1).includes("quotaAutoRefresh"), false);
          assert.equal(rowsIn(1).includes("defaultWorkspacesDir"), false);
          assert.equal(rowsIn(1).includes("defaultTerminalApp"), false);
          assert.deepEqual(rowsIn(2), ["pendingMcp", "mcpSecrets", "externalGatewayKeys"]);
          assert.deepEqual(rowsIn(3), ["marketCommunity", "networkProxy", "marketMirror"]);
          assert.equal(panels[3]!.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          assert.deepEqual(rowsIn(4), [
            "remoteGateway",
            "remotePairing",
            "remoteEndpoints",
            "remoteDevices",
            "remoteBoundNodes",
            "remotePreventSleep",
          ]);
          assert.equal(panels[4]!.findAll((el) => el.hasAttribute("data-autosave-badge")).length, 1);
          assert.deepEqual(rowsIn(5), [
            "macosPermissions",
            "autostart",
            "backgroundServices",
            "appUpdates",
          ]);
          assert.equal(panels[5]!.findAll((el) => el.hasAttribute("data-autosave-badge")).length, 1);

          // While on "general", credentials, remote, & system-tab active-gated probes must not run yet.
          assert.equal(calls.some((c) => c.method === "throne.call" && c.params.method === "resources.list"), false);
          assert.equal(calls.some((c) => c.method === "throne.call" && c.params.method === "remote.config.get"), false);
          assert.equal(calls.some((c) => c.method === "throne.call" && c.params.method === "remote.devices.list"), false);
          assert.equal(calls.some((c) => c.method === "shell.backgroundServices.list"), false);
          assert.equal(calls.some((c) => c.method === "shell.macosPermissions.status"), false);

          // Switching to "remote" triggers remote gateway config & devices probes.
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "remote",
                  onTabChange: () => {},
                  pathInstalled: false,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks();
          });
          assert.equal(calls.some((c) => c.method === "throne.call" && c.params.method === "remote.config.get"), true);
          assert.equal(calls.some((c) => c.method === "throne.call" && c.params.method === "remote.devices.list"), true);

          // Switching to "system" triggers macOS permissions & background services refresh.
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "system",
                  onTabChange: () => {},
                  pathInstalled: false,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks();
          });

          assert.equal(calls.some((c) => c.method === "shell.backgroundServices.list"), true);
          assert.equal(calls.some((c) => c.method === "shell.macosPermissions.status"), true);
          // Conditional 6th harness fallback tab appears when Path of AI is not installed.
          const tabsWithHarness = container.findAll((el) => el.getAttribute("role") === "tab");
          assert.deepEqual(
            tabsWithHarness.map((el) => el.getAttribute("data-indicator-key")),
            ["general", "appearance", "credentials", "network", "remote", "system", "harness"],
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders credentials tab with pending/changed MCPs, MCP secrets, and external gateway keys", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeMockBridge({ locale: "zh-CN" });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "credentials",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(12);
          });

          const throneMethods = calls.filter((c) => c.method === "throne.call").map((c) => c.params.method);
          assert.equal(throneMethods.includes("resources.list"), true);
          assert.equal(throneMethods.includes("mcp.preview"), true);
          assert.equal(throneMethods.includes("mcp.secrets.status"), true);
          assert.equal(throneMethods.includes("gateway.external.secrets.status"), true);

          const pendingItems = container.findAll((el) => el.hasAttribute("data-mcp-binding"));
          assert.deepEqual(
            pendingItems.map((el) => el.getAttribute("data-mcp-binding")),
            ["docs-changed/claude-local", "notes/claude-local"],
          );
          assert.equal(container.textContent.includes("摘要已变更 · 需重新确认"), true);
          assert.equal(container.textContent.includes("待首次确认"), true);
          assert.equal(container.textContent.includes("NOTES_TOKEN"), true);
          assert.equal(container.textContent.includes("LiteLLM Local"), true);
          assert.equal(container.textContent.includes("Magpie No Key"), true);
          assert.equal(container.textContent.includes("无需密钥"), true);

          // D1-5: Confirm button for notes (missing NOTES_TOKEN) is disabled while docs-changed (no missing secrets) is enabled.
          const confirmBtns = container.findAll((el) => el.getAttribute("data-action") === "confirm-mcp");
          const notesConfirm = confirmBtns.find((el) => el.getAttribute("data-mcp-id") === "notes");
          const docsConfirm = confirmBtns.find((el) => el.getAttribute("data-mcp-id") === "docs-changed");
          assert.equal(notesConfirm?.disabled, true, "missing required MCP secret must disable confirm");
          assert.equal(docsConfirm?.disabled, false, "MCP with no missing secrets remains confirmable");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("enforces D1-1/D1-2/D1-5/D1-8/D1-14 credentials safety and deep-link invariants", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      let secretConfigured = false;
      await withFakeDom(async ({ container }) => {
        const { bridge, calls, emitEvent } = makeMockBridge(
          { locale: "zh-CN" },
          {
            resources: [
              {
                kind: "harness",
                id: "claude-local",
                name: "Claude Code",
                targetId: "claude-code-cli",
                entryPath: "/usr/local/bin/claude",
              },
              {
                // Deliberately shares ID "shared-id" with external gateway below (D1-14)
                // and has stale catalog URL A while mcp.preview returns live URL B (D1-2).
                kind: "mcp",
                id: "shared-id",
                name: "Shared MCP",
                config: {
                  type: "http",
                  url: "https://a.invalid/mcp",
                  headers: { "X-Api-Key": { $secret: "mcp/shared-id/X-Api-Key" } },
                },
              },
              {
                kind: "identity",
                id: "dev",
                name: "Dev",
                harness: "claude-local",
                tools: [{ kind: "mcp", id: "shared-id" }],
              },
              {
                kind: "gateway",
                id: "shared-id",
                name: "Shared External Gateway",
                entryKind: "external",
                protocol: "openai-responses",
                endpoint: "http://127.0.0.1:4555/v1",
                apiKey: { $secret: "gateway/shared-id/apiKey" },
              },
            ],
            mcpPreview: () => ({
              target: {
                config: {
                  type: "http",
                  url: "https://b.invalid/mcp",
                  headers: { "X-Api-Key": { $secret: "mcp/shared-id/X-Api-Key" } },
                },
                entryPath: "/usr/local/bin/claude",
                resolvedEntry: "/usr/local/bin/claude",
                targetId: "claude-code-cli",
                provider: "official",
              },
              digest: "sha256-preview-b",
              key: "shared-id/claude-local",
              granted: false,
              approvalState: "pending",
            }),
            mcpSecretsStatus: () => [{ key: "X-Api-Key", configured: secretConfigured }],
            extGatewayStatus: () => [
              {
                gatewayId: "shared-id",
                secretRef: "gateway/shared-id/apiKey",
                configured: false,
                destinationChanged: true,
              },
            ],
          },
        );

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "credentials",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                  credentialsFocusRequest: { seq: 1, itemId: "shared-id", section: "external-gateways" },
                }),
              }),
            );
            await flushMicrotasks(15);
          });

          // D1-2: Pending card displays preview URL B (never stale catalog URL A).
          const pendingSec = container.findAll((el) => el.getAttribute("data-cred-section") === "pending-mcp")[0];
          assert.ok(pendingSec);
          assert.equal(pendingSec.textContent.includes("https://b.invalid/mcp"), true);
          assert.equal(pendingSec.textContent.includes("https://a.invalid/mcp"), false);

          // D1-1: External gateway section shows destinationChanged badge & notice.
          const extSec = container.findAll((el) => el.getAttribute("data-cred-section") === "external-gateways")[0];
          assert.ok(extSec);
          assert.equal(extSec.textContent.includes("目的地已变更"), true);
          assert.equal(extSec.textContent.includes("旧密钥已停用"), true);

          // D1-14: Scoped deep-link highlights external gateway (not same-ID MCP) & opens editor once;
          // opendata.changed refresh preserves typed draft without resetting.
          const extCard = extSec.findAll((el) => el.getAttribute("data-external-gateway") === "shared-id")[0];
          const pendingCard = pendingSec.findAll((el) => el.getAttribute("data-mcp-binding") === "shared-id/claude-local")[0];
          assert.equal(extCard?.className.includes("is-focused"), true);
          assert.equal(pendingCard?.className.includes("is-focused"), false);
          const extInput = extCard?.findAll((el) => el.tagName === "INPUT")[0];
          assert.ok(extInput, "deep-link should open external gateway key editor");
          await act(async () => {
            const onChange = getReactProps(extInput).onChange as ((e: { target: { value: string } }) => void) | undefined;
            onChange?.({ target: { value: "sk-live-draft" } });
          });
          await act(async () => {
            emitEvent("opendata.changed", {});
            await flushMicrotasks(15);
          });
          const extInputAfterRefresh = extCard?.findAll((el) => el.tagName === "INPUT")[0];
          assert.equal(extInputAfterRefresh?.value, "sk-live-draft", "opendata.changed must preserve in-progress draft");

          // D1-5 + D1-8: Typing draft A into pending MCP enables confirm; then saving secret B externally
          // hides & prunes draft A so clicking confirm submits digest B with NO values override.
          const pendingConfirmBefore = pendingCard?.findAll((el) => el.getAttribute("data-action") === "confirm-mcp")[0];
          assert.equal(pendingConfirmBefore?.disabled, true);
          const pendingInput = pendingCard?.findAll((el) => el.tagName === "INPUT")[0];
          assert.ok(pendingInput);
          await act(async () => {
            const onChange = getReactProps(pendingInput).onChange as ((e: { target: { value: string } }) => void) | undefined;
            onChange?.({ target: { value: "draft-A-must-not-overwrite" } });
          });
          const pendingConfirmWithDraft = pendingCard?.findAll((el) => el.getAttribute("data-action") === "confirm-mcp")[0];
          assert.equal(pendingConfirmWithDraft?.disabled, false);

          // Now simulate secret becoming configured as B in Vault + refresh
          secretConfigured = true;
          await act(async () => {
            emitEvent("opendata.changed", {});
            await flushMicrotasks(15);
          });
          assert.equal(pendingCard?.findAll((el) => el.tagName === "INPUT").length, 0);
          const pendingConfirmReady = pendingCard?.findAll((el) => el.getAttribute("data-action") === "confirm-mcp")[0];
          assert.equal(pendingConfirmReady?.disabled, false);
          await act(async () => {
            const onClick = getReactProps(pendingConfirmReady!).onClick as (() => void) | undefined;
            onClick?.();
            await flushMicrotasks(12);
          });

          const confirmCall = calls.find(
            (c) => c.method === "throne.call" && c.params.method === "mcp.confirm",
          );
          assert.ok(confirmCall, "expected mcp.confirm call");
          const confirmParams = confirmCall.params.params as Record<string, unknown>;
          assert.equal(confirmParams.digest, "sha256-preview-b");
          assert.equal("values" in confirmParams, false, "hidden draft A must not be sent after secret B is configured");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("has complete zh-CN/en i18n coverage with zero Chinese leaks in English mode and clean token-only CSS", async () => {
    const { SettingsView, SKY_MESSAGES } = await loadModule();
    const sources = await Promise.all([
      readFile(join(uiSrcDir, "SettingsView.tsx"), "utf8"),
      readFile(join(uiSrcDir, "MacosPermissionsRow.tsx"), "utf8"),
      readFile(join(uiSrcDir, "BookShellApp.tsx"), "utf8"),
      readFile(join(uiSrcDir, "CredentialsSettingsTab.tsx"), "utf8"),
      readFile(join(uiSrcDir, "PendingMcpSection.tsx"), "utf8"),
      readFile(join(uiSrcDir, "McpSecretsSection.tsx"), "utf8"),
      readFile(join(uiSrcDir, "ExternalGatewayKeysSection.tsx"), "utf8"),
      readFile(join(uiSrcDir, "RemoteSettingsTab.tsx"), "utf8"),
      readFile(join(uiSrcDir, "RuntimeSwitcherControl.tsx"), "utf8"),
    ]);
    for (const src of sources) {
      for (const match of src.matchAll(/tr\(\s*"((?:sky\.settings|sky\.update|sky\.runtime|sky\.chrome)\.[^"]+)"/g)) {
        const key = match[1]!;
        const entry = SKY_MESSAGES[key];
        assert.ok(entry && typeof entry["zh-CN"] === "string" && entry["zh-CN"].trim(), `missing zh-CN for ${key}`);
        const validEn =
          typeof entry?.en === "string"
            ? entry.en.trim().length > 0
            : Boolean(entry?.en && typeof entry.en === "object" && entry.en.one?.trim() && entry.en.other?.trim());
        assert.ok(validEn, `missing en for ${key}`);
      }
    }

    const prevLocale = i18n.get();
    i18n.set("en");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeMockBridge({ locale: "en" });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "credentials",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(12);
          });

          const tabLabels = container
            .findAll((el) => el.getAttribute("role") === "tab")
            .map((el) => el.textContent.trim());
          assert.deepEqual(tabLabels, [
            "General & Chat",
            "Appearance & Feel",
            "Credentials & Approvals",
            "Network & Market",
            "Remote Access",
            "System & Updates",
          ]);
          // Strip the intentional "简体中文" self-named language option before asserting zero CJK leak in English mode.
          const enTextWithoutSelfNamedLocale = container.textContent
            .replace(/简体中文/g, "")
            .replace(/以中文显示主窗口与工具界面。/g, "");
          assert.doesNotMatch(
            enTextWithoutSelfNamedLocale,
            /[\u4e00-\u9fff]/,
            `Unexpected CJK character leaked in English settings UI: ${enTextWithoutSelfNamedLocale.match(/[\u4e00-\u9fff].{0,24}/)?.[0]}`,
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }

    // D1-15: Verify settings & credentials CSS rules by selector parsing (not comment-anchor slicing):
    // moving comments or appending unrelated CSS never breaks tests, while injecting hex/transition:all
    // inside target selectors fails deterministically.
    const stylesCss = await readFile(join(uiSrcDir, "styles.css"), "utf8");
    const targetCss = extractCssRulesByPrefix(stylesCss, [
      ".sky-cred-",
      ".paper-settings-action",
      ".sky-update-",
      ".sky-runtime-",
      ".sky-mobile-",
    ]);
    assert.ok(targetCss.includes(".sky-cred-card"), "expected .sky-cred-* rules");
    assert.ok(targetCss.includes(".sky-runtime-pill"), "expected .sky-runtime-* rules");
    assert.ok(targetCss.includes(".sky-mobile-root"), "expected .sky-mobile-* rules");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(targetCss), false, "Settings/Credentials CSS must contain zero hardcoded hex");

    // V18-42 / F-03: .sky-bookmark-count must reference defined --sp-action / --sp-action-ink (not undefined --sp-primary) with >=4.5:1 day/night contrast.
    const bookmarkCountCss = extractCssRulesByPrefix(stylesCss, [".sky-bookmark-count"]);
    assert.match(bookmarkCountCss, /background\s*:\s*var\(--sp-action\)/);
    assert.match(bookmarkCountCss, /color\s*:\s*var\(--sp-action-ink\)/);
    assert.doesNotMatch(bookmarkCountCss, /var\(--sp-primary\)/, "must not reference undefined --sp-primary");
    assert.doesNotMatch(bookmarkCountCss, /#[0-9a-fA-F]{3,8}\b/, ".sky-bookmark-count must not hardcode hex");
    const themeCss = await readFile(join(uiSrcDir, "../../../ai-weaver-ui/styles/theme.css"), "utf8");
    const parseHex = (hex: string): [number, number, number] => [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
    const relLum = ([r, g, b]: [number, number, number]) => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const contrast = (c1: [number, number, number], c2: [number, number, number]) => {
      const [l1, l2] = [relLum(c1), relLum(c2)].sort((a, b) => b - a);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    const bgMatches = [...themeCss.matchAll(/--sp-action:\s*([^;]+);/g)];
    const inkMatches = [...themeCss.matchAll(/--sp-action-ink:\s*(#[0-9a-fA-F]{6})\b/g)];
    assert.ok(bgMatches.length >= 2 && inkMatches.length >= 2, "expected day and night --sp-action and --sp-action-ink tokens");
    for (let idx = 0; idx < 2; idx += 1) {
      const hexStops = [...bgMatches[idx]![1]!.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => parseHex(m[0]));
      assert.ok(hexStops.length >= 1, `theme[${idx}] --sp-action must declare at least one hex color stop`);
      const avg: [number, number, number] = [
        Math.round(hexStops.reduce((sum, c) => sum + c[0], 0) / hexStops.length),
        Math.round(hexStops.reduce((sum, c) => sum + c[1], 0) / hexStops.length),
        Math.round(hexStops.reduce((sum, c) => sum + c[2], 0) / hexStops.length),
      ];
      const ink = parseHex(inkMatches[idx]![1]!);
      assert.ok(contrast(avg, ink) >= 4.5, `theme[${idx}] --sp-action vs --sp-action-ink must meet AA 4.5:1`);
    }
    assert.equal(/transition\s*:\s*all\b/i.test(targetCss), false, "Settings/Credentials CSS must contain zero transition: all");
    const withUnrelatedTail = `${stylesCss}\n.unrelated-tail-demo { color: #ff00aa; }`;
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(extractCssRulesByPrefix(withUnrelatedTail, [".sky-cred-"])), false);
    const withInjectedCredHex = `${stylesCss}\n.sky-cred-injected { color: #ff00aa; }`;
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(extractCssRulesByPrefix(withInjectedCredHex, [".sky-cred-"])), true);

    const evalCsCss = extractCssRulesByPrefix(stylesCss, [".hikoo-evaluation-cs-"]);
    assert.ok(evalCsCss.includes(".hikoo-evaluation-cs-wrap"), "expected .hikoo-evaluation-cs-wrap container rule");
    assert.equal(stylesCss.includes(".hikoo-evaluation-cs-sheet"), false, "retired private .hikoo-evaluation-cs-sheet must be moved to ComingSoonSurface");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(evalCsCss), false, "EvaluationComingSoon CSS must contain zero hardcoded hex");
    assert.equal(/transition\s*:\s*all\b/i.test(evalCsCss), false, "EvaluationComingSoon CSS must contain zero transition: all");
    assert.equal(stylesCss.includes(".hikoo-plugin-tabs-bar-slot"), false, "retired dual-tab CSS must be removed");
    assert.equal(stylesCss.includes(".hikoo-plugin-hub-tabs"), false, "retired dual-tab CSS must be removed");
  });

  it("splits market and evaluation slots, keeps coming-soon zero-mount/zero-RPC, and renders bilingual EvaluationComingSoon", async () => {
    const {
      EvaluationComingSoon,
      getEvaluationComingSoonContent,
      SHELL_SLOTS,
      slotForPageId,
      isSlotInstalled,
      toolForSlot,
      normalizeFocusPayload,
      SKY_MESSAGES,
    } = await loadModule();

    // 15 bookmark slots (cli-workbench converged into written-chat) with written-templates right under identities and deferred historian/evaluation slots grouped right before feedback/settings.
    assert.equal(SHELL_SLOTS.length, 15);
    assert.equal(SHELL_SLOTS.some((s) => s.pageId === "cli-workbench"), false);
    const pathIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "plugin-hikoo-path-of-ai");
    const templatesIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "written-templates");
    const gateIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "plugin-hikoo-gate-of-ai");
    const handIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "plugin-hikoo-hand-of-ai");
    const marketIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "market");
    const usageIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "written-usage");
    const historianIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "written-historian");
    const evalIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "evaluation");
    const feedbackIdx = SHELL_SLOTS.findIndex((s) => s.pageId === "feedback");
    assert.equal(templatesIdx, pathIdx + 1);
    assert.equal(gateIdx, templatesIdx + 1);
    assert.equal(handIdx, gateIdx + 1);
    assert.equal(marketIdx, handIdx + 1);
    assert.equal(usageIdx, marketIdx + 1);
    assert.equal(historianIdx, usageIdx + 1);
    assert.equal(evalIdx, historianIdx + 1);
    assert.equal(feedbackIdx, evalIdx + 1);

    const marketSlot = slotForPageId("market")!;
    const evalSlot = slotForPageId("evaluation")!;
    assert.equal(marketSlot.kind, "plugin");
    assert.equal(marketSlot.capability, MARKET_CAPABILITY);
    assert.equal(evalSlot.kind, "builtin-evaluation-coming-soon");
    assert.equal(evalSlot.capability, EVALUATION_CAPABILITY);

    // Even when hikoo.evaluation is installed, toolForSlot returns undefined for the builtin coming-soon slot
    // while isSlotInstalled reports true so the catalog opens it directly without a "not installed" error.
    const installedTools = [
      { id: "hikoo.market", title: "Market", capabilities: [MARKET_CAPABILITY], embeddedUrl: "vortex://market/" },
      { id: "hikoo.evaluation", title: "Evaluation", capabilities: [EVALUATION_CAPABILITY], embeddedUrl: "vortex://evaluation/" },
    ];
    assert.equal(toolForSlot(installedTools, marketSlot)?.id, "hikoo.market");
    assert.equal(toolForSlot(installedTools, evalSlot), undefined);
    assert.equal(isSlotInstalled(evalSlot, []), true);
    assert.equal(isSlotInstalled(evalSlot, installedTools), true);

    // Focus normalization keeps evaluation independent and migrates legacy market/path evaluation tabs.
    assert.deepEqual(normalizeFocusPayload({ pageId: "evaluation" }), { pageId: "evaluation" });
    assert.deepEqual(normalizeFocusPayload({ pageId: "evaluation", returnPageId: "evaluation" }), {
      pageId: "evaluation",
      returnPageId: "evaluation",
    });
    assert.deepEqual(normalizeFocusPayload({ pageId: "market", tab: "evaluate" }), {
      pageId: "evaluation",
      tab: "evaluate",
    });
    assert.deepEqual(normalizeFocusPayload({ pageId: "market", tab: "publish" }), {
      pageId: "market",
      tab: "publish",
    });
    assert.deepEqual(normalizeFocusPayload({ pageId: "settings", tab: "plugins", itemId: "hikoo.channel-telegram" }), {
      pageId: "market",
      tab: "installed",
      itemId: "hikoo.channel-telegram",
    });
    assert.deepEqual(normalizeFocusPayload({ pageId: "cli-workbench", itemId: "term-1", cwd: "/tmp/proj" }), {
      pageId: "written-chat",
      section: "chat",
      tab: "cli-groups",
      itemId: "term-1",
      cwd: "/tmp/proj",
    });
    assert.deepEqual(normalizeFocusPayload({ pageId: "plugin-hikoo-path-of-ai", returnPageId: "cli-workbench" }), {
      pageId: "plugin-hikoo-path-of-ai",
      returnPageId: "written-chat",
    });
    // UX-CMD-DIGIT: quickSwitchIndex accepts integers 1..9 and drops out-of-range/non-integer values.
    assert.deepEqual(normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 1 }), {
      pageId: "written-chat",
      section: "chat",
      quickSwitchIndex: 1,
    });
    assert.deepEqual(normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 9 }), {
      pageId: "written-chat",
      section: "chat",
      quickSwitchIndex: 9,
    });
    for (const bad of [0, 10, -1, 1.5, Number.NaN, "2"]) {
      assert.deepEqual(normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: bad }), {
        pageId: "written-chat",
        section: "chat",
      });
    }

    // Market slot i18n is unified as "Plugins & Market" and retired dual-tab keys are removed.
    assert.equal("sky.slot.market.tab.market" in SKY_MESSAGES, false);
    assert.equal("sky.slot.market.tab.evaluation" in SKY_MESSAGES, false);
    assert.equal("sky.slot.market.tabsAria" in SKY_MESSAGES, false);
    assert.equal("sky.settings.tabPlugins" in SKY_MESSAGES, false);
    assert.equal(SKY_MESSAGES["sky.slot.market.title"]?.["zh-CN"], "插件与市场");
    assert.equal(SKY_MESSAGES["sky.slot.market.title"]?.en, "Plugins & Market");
    assert.equal(SKY_MESSAGES["sky.slot.market.rail"]?.["zh-CN"], "插件与市场");
    assert.equal(SKY_MESSAGES["sky.slot.market.rail"]?.en, "Market");
    assert.equal(SKY_MESSAGES["sky.slot.evaluation.title"]?.["zh-CN"], "评测");
    assert.equal(SKY_MESSAGES["sky.slot.evaluation.title"]?.en, "Evaluation");

    // EvaluationComingSoon renders bilingual content with zero RPCs.
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zh = getEvaluationComingSoonContent();
      assert.equal(zh.title, "评测");
      assert.match(zh.badge, /即将上线/);
      assert.equal(zh.pillars.length, 3);
      assert.match(zh.footNote, /~\/\.hikoo\/evaluation\//);

      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeMockBridge({ locale: "zh-CN" });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(EvaluationComingSoon, {}),
              }),
            );
            await flushMicrotasks();
          });
          assert.ok(container.textContent.includes(zh.badge));
          assert.ok(container.textContent.includes("~/.hikoo/evaluation/"));
          assert.equal(
            calls.filter((c) => c.method.startsWith("evaluation.") || c.method === "throne.call").length,
            0,
            "EvaluationComingSoon must perform zero evaluation/throne RPCs",
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      i18n.set("en");
      const en = getEvaluationComingSoonContent();
      assert.equal(en.title, "Evaluation");
      assert.equal(en.badge, "Coming Soon");
      assert.equal(en.pillars.length, 3);
      assert.match(en.footNote, /~\/\.hikoo\/evaluation\//);
      assert.doesNotMatch(
        [en.title, en.badge, en.subtitle, en.pillarsAria, en.footNote, ...en.pillars.flatMap((p) => [p.title, p.desc])].join(" "),
        /[\u4e00-\u9fff]/,
        "English EvaluationComingSoon copy must contain zero CJK characters",
      );
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("uses plain bilingual names for catalog & rail slots while preserving As AI Has Written and plugin brand labels", async () => {
    const { SHELL_SLOTS, SKY_MESSAGES } = await loadModule();
    const expected: Record<string, { zh: string; enRail: string; enTitle: string }> = {
      "written-chat": { zh: "如AI所书", enRail: "Chat", enTitle: "As AI Has Written" },
      "plugin-hikoo-library-of-ai": { zh: "工作区", enRail: "Workspaces", enTitle: "Workspaces" },
      "plugin-hikoo-echoes-of-ai": { zh: "历史会话", enRail: "History", enTitle: "History" },
      "written-historian": { zh: "知识库", enRail: "Knowledge", enTitle: "Knowledge" },
      "plugin-hikoo-gate-of-ai": { zh: "网关", enRail: "Gateway", enTitle: "Gateway" },
      "plugin-hikoo-path-of-ai": { zh: "身份", enRail: "Identities", enTitle: "Identities" },
      "plugin-hikoo-hand-of-ai": { zh: "工具", enRail: "Tools", enTitle: "Tools" },
    };
    for (const [pageId, names] of Object.entries(expected)) {
      assert.equal(SKY_MESSAGES[`sky.slot.${pageId}.rail`]?.["zh-CN"], names.zh);
      assert.equal(SKY_MESSAGES[`sky.slot.${pageId}.title`]?.["zh-CN"], names.zh);
      assert.equal(SKY_MESSAGES[`sky.slot.${pageId}.rail`]?.en, names.enRail);
      assert.equal(SKY_MESSAGES[`sky.slot.${pageId}.title`]?.en, names.enTitle);
      assert.ok(String(SKY_MESSAGES[`sky.slot.${pageId}.full`]?.["zh-CN"] ?? "").startsWith(names.zh));
      assert.ok(String(SKY_MESSAGES[`sky.slot.${pageId}.full`]?.en ?? "").startsWith(names.enTitle));
    }

    // Knowledge slot sigil & subtitle use unified plain naming without legacy terms (#17).
    assert.equal(SHELL_SLOTS.find((s) => s.pageId === "written-historian")?.sigil, "知");
    assert.equal(SKY_MESSAGES["sky.slot.written-historian.sub"]?.["zh-CN"], "知识沉淀与经验提炼");
  });

  it("flags disabled-revoked plugins as issues while keeping manual disabled clean", async () => {
    const { hasPluginIssue } = await loadModule();
    assert.equal(
      hasPluginIssue({
        id: "thirdparty.revoked",
        name: "Revoked",
        source: "installed",
        publisher: "trusted",
        signatureStatus: "verified",
        state: "disabled-revoked",
        versions: [],
      }),
      true,
    );
    assert.equal(
      hasPluginIssue({
        id: "thirdparty.disabled",
        name: "Manual disabled",
        source: "installed",
        publisher: "trusted",
        signatureStatus: "verified",
        state: "disabled",
        versions: [],
      }),
      false,
    );
  });

  it("mounts QuotaAutoRefreshSettingRow in General tab without duplicating it in Appearance tab", async () => {
    const { SettingsView } = await loadModule();
    await withFakeDom(async ({ container }) => {
      const { bridge, patches } = makeMockBridge({ locale: "zh-CN" });
      const root = createRoot(container as unknown as Element);
      const renderTab = async (activeTab: SettingsTabId) => {
        await act(async () => {
          root.render(
            createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: createElement(SettingsView, {
                active: true,
                activeTab,
                onTabChange: () => {},
                pathInstalled: true,
                onOpenPath: () => {},
              }),
            }),
          );
          await flushMicrotasks();
        });
      };

      try {
        await renderTab("general");
        const panels = container.findAll((el) => el.getAttribute("role") === "tabpanel");
        const generalRows = panels[0]!.findAll((el) => el.getAttribute("data-setting-row") === "quotaAutoRefresh");
        assert.equal(generalRows.length, 1, "General tab should render one quotaAutoRefresh row");
        assert.match(generalRows[0]!.textContent, /自动刷新剩余额度/);
        const checkbox = generalRows[0]!.findAll((el) => el.tagName === "INPUT" && el.type === "checkbox")[0];
        assert.ok(checkbox, "expected quotaAutoRefresh checkbox");
        assert.equal(checkbox.checked, true, "enabled by default");

        await act(async () => {
          checkbox.checked = false;
          const onChange = getReactProps(checkbox).onChange as ((ev: unknown) => void) | undefined;
          assert.equal(typeof onChange, "function");
          onChange!({ target: checkbox, currentTarget: checkbox });
          await flushMicrotasks();
        });
        assert.deepEqual(patches, [{ quotaAutoRefresh: false }]);

        await renderTab("appearance");
        const appearancePanel = container.findAll((el) => el.getAttribute("role") === "tabpanel")[1]!;
        const appearanceRows = appearancePanel.findAll((el) => el.getAttribute("data-setting-row") === "quotaAutoRefresh");
        assert.equal(appearanceRows.length, 0, "Appearance tab must not duplicate quotaAutoRefresh row");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("renders update downloading button with inline busy spinner and visible progress without inline tabular-nums style", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeMockBridge(
          { locale: "zh-CN" },
          {
            updateStatus: {
              status: "update-available",
              downloadState: "downloading",
              downloadedBytes: 5 * 1024 * 1024,
              totalBytes: 20 * 1024 * 1024,
              latest: {
                version: "0.1.3",
                sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
                fileSize: 20 * 1024 * 1024,
              },
            },
          },
        );
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "system",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(12);
          });

          const appUpdatesRow = container.findAll((el) => el.getAttribute("data-setting-row") === "appUpdates")[0];
          assert.ok(appUpdatesRow, "expected appUpdates setting row");
          const toolbars = appUpdatesRow.findAll((el) => el.className.includes("sky-update-toolbar"));
          assert.ok(toolbars.length >= 2, "expected download sky-update-toolbar");
          const downloadBtn = toolbars[1]!.findAll((el) => el.tagName === "BUTTON")[0];
          assert.ok(downloadBtn, "expected update download button");
          assert.equal(downloadBtn.getAttribute("aria-busy"), "true", "downloading button reuses shared inline busy spinner");
          assert.equal(downloadBtn.findAll((el) => el.className.includes("sp-button-spinner")).length, 1);
          assert.equal(downloadBtn.disabled, true, "downloading button must stay disabled");
          assert.match(downloadBtn.textContent, /正在下载并校验…\s*5\.0\s*MB\s*\/\s*20\.0\s*MB/);
          assert.equal(getReactProps(downloadBtn).style, undefined, "tabular-nums is inherited from .sp-button");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("rejects HTTP/query/fragment mirror URLs locally, lights network tab error dot, and reconciles normalized trailing slash on save", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeMockBridge({ locale: "zh-CN", confirmBeforeSave: false });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "network",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });

          const networkPanel = container.findAll((el) => el.getAttribute("role") === "tabpanel")[3]!;
          const networkTab = container.findAll((el) => el.getAttribute("role") === "tab")[3]!;
          const hasTabErrorDot = () => networkTab.findAll((el) => el.getAttribute("data-tab-error") === "true").length > 0;
          assert.equal(networkPanel.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length, 0);
          assert.equal(hasTabErrorDot(), false);

          const input = networkPanel.findAll((el) => el.getAttribute("id") === "sky-setting-market-mirror")[0];
          assert.ok(input, "expected market mirror input");
          const setInput = async (val: string) => {
            await act(async () => {
              input.value = val;
              const onChange = getReactProps(input).onChange as (ev: unknown) => void;
              onChange({ target: input, currentTarget: input });
              await flushMicrotasks();
            });
          };

          // Reject HTTP and query/fragment locally with zero network.routing.save calls
          for (const bad of ["http://insecure.example.com", "https://example.com/path?lang=zh", "https://example.com/#top"]) {
            await setInput(bad);
            assert.equal(hasTabErrorDot(), true, `tab dot should light for ${bad}`);
            const saveBar = networkPanel.findAll((el) => el.getAttribute("data-page-save-bar") === "true")[0];
            assert.ok(saveBar, `save bar should surface for ${bad}`);
            assert.match(saveBar.textContent, /还需完善.*市场镜像源/);
            const saveBtn = saveBar.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
            assert.ok(saveBtn && !saveBtn.disabled);
            await act(async () => {
              (getReactProps(saveBtn).onClick as () => void)();
              await flushMicrotasks();
            });
          }
          assert.equal(calls.some((c) => c.method === "network.routing.save"), false);

          // Valid HTTPS without trailing slash saves, reconciles normalized "https://example.com/", clears error dot and hides PageSaveBar
          await setInput("https://example.com");
          assert.equal(hasTabErrorDot(), false);
          const validBar = networkPanel.findAll((el) => el.getAttribute("data-page-save-bar") === "true")[0];
          assert.ok(validBar);
          const validSaveBtn = validBar.findAll((el) => el.getAttribute("data-action") === "page-save")[0]!;
          await act(async () => {
            (getReactProps(validSaveBtn).onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(calls.some((c) => c.method === "network.routing.save"), true);
          assert.equal(input.value, "https://example.com/");
          assert.equal(
            networkPanel.findAll((el) => el.getAttribute("data-page-save-bar") === "true").length,
            0,
            "normalized server echo must clear dirty state and hide PageSaveBar",
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("Wave C1: wires busySendMode preference, network->gate proxy jump, and one-click update installAndRestart", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, calls, patches } = makeMockBridge(
          { locale: "zh-CN" },
          {
            updateStatus: {
              currentVersion: "0.1.3",
              status: "update-available",
              canAutoInstall: true,
              latest: {
                version: "0.1.4",
                publishedAt: "2026-12-20T00:00:00Z",
                mandatory: false,
                notes: "Wave C1",
                downloadUrl: "https://example.com/hikoo-0.1.4.dmg",
                sha256: "deadbeef",
                fileName: "hikoo-0.1.4.dmg",
              },
              downloadState: "verified",
              downloadedPath: "/tmp/hikoo-0.1.4.dmg",
              installState: "idle",
            },
          },
        );
        let gateProxyClicks = 0;
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                  onOpenGateProxy: () => { gateProxyClicks += 1; },
                }),
              }),
            );
            await flushMicrotasks(8);
          });

          // 1. busySendMode setting patches preferences
          const busyRow = container.findAll((el) => el.getAttribute("data-setting-row") === "busySendMode")[0];
          assert.ok(busyRow, "expected busySendMode row in General tab");
          const interruptRadio = busyRow.findAll(
            (el) => el.tagName === "INPUT" && (el.value === "interrupt" || el.getAttribute("value") === "interrupt"),
          )[0];
          assert.ok(interruptRadio, "expected interrupt radio in busySendMode");
          await act(async () => {
            (getReactProps(interruptRadio).onChange as () => void)();
            await flushMicrotasks();
          });
          assert.equal(patches.some((p) => p.busySendMode === "interrupt"), true);

          // 2. Network tab exposes Gate proxy jump button
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "network",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                  onOpenGateProxy: () => { gateProxyClicks += 1; },
                }),
              }),
            );
            await flushMicrotasks(8);
          });
          const proxyBtn = container.findAll((el) => el.getAttribute("data-action") === "open-gate-proxy")[0];
          assert.ok(proxyBtn, "expected open-gate-proxy jump button in Network tab");
          await act(async () => {
            (getReactProps(proxyBtn).onClick as () => void)();
          });
          assert.equal(gateProxyClicks, 1);

          // 3. System tab exposes one-click installAndRestart button when downloadState === "ready" & canAutoInstall === true
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "system",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                  onOpenGateProxy: () => { gateProxyClicks += 1; },
                }),
              }),
            );
            await flushMicrotasks(12);
          });
          const installBtn = container.findAll((el) => el.getAttribute("data-action") === "update-install-restart")[0];
          assert.ok(installBtn, "expected one-click installAndRestart button");
          await act(async () => {
            (getReactProps(installBtn).onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(calls.some((c) => c.method === "shell.update.installAndRestart"), true);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // R-16: fallback handoff when canAutoInstall=false, plus re-verify failure hides stale installError & guides re-download
      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeMockBridge(
          { locale: "zh-CN" },
          {
            updateStatus: {
              currentVersion: "0.1.3",
              status: "update-available",
              canAutoInstall: false,
              latest: {
                version: "0.1.4",
                publishedAt: "2026-12-20T00:00:00Z",
                mandatory: false,
                notes: "Wave C1",
                downloadUrl: "https://example.com/hikoo-0.1.4.dmg",
                sha256: "deadbeef",
                fileName: "hikoo-0.1.4.dmg",
              },
              downloadState: "verified",
              downloadedPath: "/tmp/hikoo-0.1.4.dmg",
              installState: "idle",
            },
          },
        );
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "system",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(12);
          });
          const handoffBtn = container.findAll((el) => el.getAttribute("data-action") === "update-install-restart")[0];
          const manualOpenBtn = container.findAll((el) => el.getAttribute("data-action") === "update-open-installer")[0];
          assert.ok(handoffBtn && handoffBtn.textContent.includes("打开安装包并退出"));
          assert.ok(manualOpenBtn && manualOpenBtn.textContent.includes("仅打开安装包"));
          await act(async () => {
            (getReactProps(handoffBtn).onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(calls.some((c) => c.method === "shell.update.installAndRestart"), true);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      await withFakeDom(async ({ container }) => {
        const { bridge } = makeMockBridge(
          { locale: "zh-CN" },
          {
            updateStatus: {
              currentVersion: "0.1.3",
              status: "update-available",
              canAutoInstall: true,
              latest: {
                version: "0.1.4",
                publishedAt: "2026-12-20T00:00:00Z",
                mandatory: false,
                notes: "Wave C1",
                downloadUrl: "https://example.com/hikoo-0.1.4.dmg",
                sha256: "deadbeef",
                fileName: "hikoo-0.1.4.dmg",
              },
              downloadState: "error",
              downloadedPath: undefined,
              downloadError: "更新安装包校验失败，请重新下载。",
              installState: "error",
              installError: "更新安装包校验失败，请重新下载。",
            },
          },
        );
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "system",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(12);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "update-install-restart").length,
            0,
            "re-verification failure must not render retry-install button",
          );
          assert.ok(
            !container.textContent.includes("改点「打开安装包」"),
            "re-verification failure must not suggest opening a cleared installer",
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#31/#13/#17: validateMarketMirrorInput checks https/credentials/query; backend MARKET_MIRROR_URL_INVALID formats private_host; SKY_MESSAGES clean", async () => {
    const { validateMarketMirrorInput, SKY_MESSAGES } = await loadModule();
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(validateMarketMirrorInput(""), null);
      assert.equal(validateMarketMirrorInput("https://mirror.example.com/market"), null);
      assert.match(validateMarketMirrorInput("https://user:pass@mirror.example.com") ?? "", /凭据/);
      assert.match(validateMarketMirrorInput("http://mirror.example.com") ?? "", /https:\/\//);
      assert.match(validateMarketMirrorInput("not-a-url") ?? "", /https:\/\//);
      assert.match(validateMarketMirrorInput("https://mirror.example.com/market?token=1") ?? "", /查询参数/);
      // Private/loopback host classification lives exclusively on the backend (single source of truth)
      assert.equal(validateMarketMirrorInput("https://localhost/market"), null);
      assert.match(
        formatVortexError(
          invalidArgument("raw", { code: DETAIL_CODES.MARKET_MIRROR_URL_INVALID, reason: "private_host" }),
        ),
        /本机|内网/,
      );

      // #13 EN rail label for Market
      assert.equal(SKY_MESSAGES["sky.slot.market.rail"]?.en, "Market");

      // #17 static guard across SKY_MESSAGES
      const legacyTerms = /(?:万径通|AI之手|友AI之馆|命途|AI的回响|忆庭|Path of AI|Library of AI|Gate of AI|Hand of AI|Echoes of AI)/;
      const hanRe = /[\u4e00-\u9fff]/;
      for (const [key, entry] of Object.entries(SKY_MESSAGES)) {
        const zhVal = typeof entry["zh-CN"] === "string" ? entry["zh-CN"] : JSON.stringify(entry["zh-CN"]);
        const enVal = typeof entry.en === "string" ? entry.en : JSON.stringify(entry.en);
        assert.doesNotMatch(zhVal, legacyTerms, `SKY_MESSAGES[${key}]["zh-CN"] must not contain legacy names`);
        assert.doesNotMatch(enVal, legacyTerms, `SKY_MESSAGES[${key}]["en"] must not contain legacy names`);
        assert.doesNotMatch(enVal, hanRe, `SKY_MESSAGES[${key}]["en"] must not contain Chinese characters`);
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("#28/#62: rapid chatImageLimit clicks accumulate AND reverting while an earlier write is in flight queues a follow-up write", async () => {
    const { SettingsView } = await loadModule();
    const prev = i18n.get();
    const openImageLimitSettings = async (container: FakeElement) => {
      const section = container.findAll((el) => el.getAttribute("data-sp-advanced-closed") === "true" &&
        el.findAll((row) => row.getAttribute("data-setting-row") === "chatImageLimit").length > 0,
      )[0];
      const trigger = section?.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-expanded") === "false")[0];
      assert.ok(trigger, "expected the collapsed image limit settings");
      const onClick = getReactProps(trigger).onClick;
      assert.equal(typeof onClick, "function");
      await act(async () => { (onClick as () => void)(); });
      assert.equal(trigger.getAttribute("aria-expanded"), "true");
    };
    try {
      i18n.set("zh-CN");
      await withFakeDom(async ({ container }) => {
        const persistedLimits: number[] = [];
        const { bridge } = makeMockBridge({ locale: "zh-CN", chatImageLimit: 10 });
        bridge.setPreferences = async (patch: Partial<UiPreferences>) => {
          if (typeof patch.chatImageLimit === "number") persistedLimits.push(patch.chatImageLimit);
          return { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", ...patch };
        };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });
          await openImageLimitSettings(container);
          const incBtn = container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "增加单条图片上限")[0];
          assert.ok(incBtn, "expected increment stepper button");
          const clickInc = () => {
            const k = Object.keys(incBtn).find((key) => key.startsWith("__reactProps$"));
            const onClick = k ? ((incBtn as unknown as Record<string, { onClick?: () => void }>)[k]?.onClick) : undefined;
            onClick?.();
          };
          await act(async () => {
            clickInc();
            clickInc();
            clickInc();
            clickInc();
            clickInc();
          });
          const readNumInput = () => {
            const numInput = container.findAll((el) => el.tagName === "INPUT" && el.className.includes("sky-limit-input"))[0];
            const numReactProps = numInput
              ? ((numInput as unknown as Record<string, { value?: string }>)[
                  Object.keys(numInput).find((key) => key.startsWith("__reactProps$")) ?? ""
                ])
              : undefined;
            return numInput?.value || numReactProps?.value;
          };
          assert.equal(readNumInput(), "15", "5 rapid clicks from 10 must reach 15 without dropping steps");
          await act(async () => {
            await new Promise<void>((r) => setTimeout(r, 160));
          });
          assert.equal(persistedLimits.at(-1), 15, "debounced persistence writes final accumulated value 15");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // Delayed-response revert regression: start at 10 -> click preset 4 (slow in-flight) -> revert to 10 before 4 resolves ->
      // resolving 4 must trigger serialized follow-up write of 10 and keep UI at 10.
      await withFakeDom(async ({ container }) => {
        const writes: number[] = [];
        const resolvers: Array<() => void> = [];
        let prefState: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", chatImageLimit: 10 };
        const prefListeners = new Set<(next: UiPreferences) => void>();
        const { bridge } = makeMockBridge({ locale: "zh-CN", chatImageLimit: 10 });
        bridge.getPreferences = async () => prefState;
        bridge.onPreferencesChange = (cb) => {
          prefListeners.add(cb);
          return () => { prefListeners.delete(cb); };
        };
        bridge.setPreferences = (patch: Partial<UiPreferences>) =>
          new Promise<UiPreferences>((resolve) => {
            const nextVal = patch.chatImageLimit;
            if (typeof nextVal === "number") writes.push(nextVal);
            resolvers.push(() => {
              prefState = { ...prefState, ...patch };
              for (const cb of prefListeners) cb(prefState);
              resolve(prefState);
            });
          });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });

          await openImageLimitSettings(container);
          const findPreset = (text: string) =>
            container.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === text)[0];
          const clickBtn = (btn: FakeElement | undefined) => {
            assert.ok(btn, "expected preset button");
            const k = Object.keys(btn).find((key) => key.startsWith("__reactProps$"));
            ((btn as unknown as Record<string, { onClick?: () => void }>)[k!]?.onClick)?.();
          };

          // Click preset 4 -> starts in-flight write 4
          await act(async () => { clickBtn(findPreset("4 张")); await flushMicrotasks(4); });
          assert.deepEqual(writes, [4]);

          // Before 4 resolves, revert back to preset 10 -> must queue follow-up instead of dropping
          await act(async () => { clickBtn(findPreset("10 张（默认）")); await flushMicrotasks(4); });
          assert.deepEqual(writes, [4], "must serialize rather than fire concurrent write while 4 is in flight");

          // Resolve 4 -> .finally() must automatically dispatch follow-up write 10
          await act(async () => { resolvers.shift()?.(); await flushMicrotasks(8); });
          assert.deepEqual(writes, [4, 10], "reverting while 4 is in flight must write 10 once 4 settles");

          // Resolve 10 -> final UI & store both hold 10
          await act(async () => { resolvers.shift()?.(); await flushMicrotasks(8); });
          const numInput = container.findAll((el) => el.tagName === "INPUT" && el.className.includes("sky-limit-input"))[0];
          const val =
            numInput?.value ||
            ((numInput as unknown as Record<string, { value?: string }>)[
              Object.keys(numInput ?? {}).find((key) => key.startsWith("__reactProps$")) ?? ""
            ]?.value);
          assert.equal(val, "10");
          assert.equal(prefState.chatImageLimit, 10);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prev);
    }
  });
});

describe("SettingsView external MCP access card", () => {
  it("normalizes externalMcp / external-mcp tab aliases to general", async () => {
    const { resolveSettingsTabId } = await loadModule();
    assert.equal(resolveSettingsTabId("externalMcp"), "general");
    assert.equal(resolveSettingsTabId("external-mcp"), "general");
  });

  it("renders collapsed dimmed OFF preview with hint, skips background polls while OFF, persists toggle, and reacts to real production lifecycle events", async () => {
    const { SettingsView } = await loadModule();
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      let statusFetchCount = 0;
      let currentStatus: ExternalMcpStatusResult = {
        enabled: false,
        daemonReady: true,
        writtenPluginReady: false,
        launcherReady: true,
        launcherPath: "/Users/test/My Hikoo/bin/hikoo-external-mcp",
        claudeDesktopJson: '{\n  "mcpServers": {\n    "hikoo": {\n      "command": "/Users/test/My Hikoo/bin/hikoo-external-mcp"\n    }\n  }\n}',
        claudeCodeCommand: "claude mcp add --transport stdio --scope user hikoo -- '/Users/test/My Hikoo/bin/hikoo-external-mcp'",
      };
      await withFakeDom(async ({ container }) => {
        const { bridge, patches, emitEvent } = makeMockBridge(
          { locale: "zh-CN", externalMcpEnabled: false },
          {
            externalMcpStatus: () => {
              statusFetchCount += 1;
              return { ...currentStatus };
            },
          },
        );
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });

          const row = container.findAll((el) => el.getAttribute("data-setting-row") === "externalMcp")[0];
          assert.ok(row, "expected externalMcp setting row in General tab");
          const toggle = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle")[0];
          assert.ok(toggle, "expected external-mcp-toggle checkbox");
          assert.equal(toggle.checked, false, "must default to off");
          assert.match(row.textContent, /未开启/);
          assert.match(row.textContent, /开启上方开关后配置生效/);
          // B4/UX-07: snippets are collapsed by default in OFF state and expand dimmed on preview click.
          assert.equal(row.findAll((el) => el.getAttribute("data-ext-mcp-snippet") === "desktop").length, 0);
          const previewBtn = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle-preview")[0];
          assert.ok(previewBtn, "expected preview toggle button in OFF state");
          await act(async () => {
            (getReactProps(previewBtn).onClick as (() => void) | undefined)?.();
            await flushMicrotasks(4);
          });
          assert.match(row.textContent, /Claude Desktop/);
          assert.match(row.textContent, /Claude Code CLI/);
          assert.match(row.textContent, /My Hikoo\/bin\/hikoo-external-mcp/);
          assert.equal(
            row.findAll((el) => el.className.includes("sky-ext-mcp-snippets") && el.className.includes("is-dimmed")).length,
            1,
            "OFF preview snippets must be visually dimmed",
          );

          // B4: confirmed OFF state must skip background plugin/registry status polls.
          const countAfterOffLoad = statusFetchCount;
          await act(async () => {
            emitEvent("shell.plugins.changed", {});
            emitEvent("throne.registry.changed", {});
            emitEvent("throne.plugin.updated", {});
            await flushMicrotasks(6);
          });
          assert.equal(statusFetchCount, countAfterOffLoad, "confirmed OFF state must not poll disk on plugin events");

          // Toggle ON while writtenPluginReady is still false -> waiting badge, snippets shown un-dimmed.
          currentStatus = { ...currentStatus, enabled: true, writtenPluginReady: false };
          const onToggle = getReactProps(toggle).onChange as ((ev: { target: { checked: boolean } }) => void) | undefined;
          assert.equal(typeof onToggle, "function");
          await act(async () => {
            onToggle?.({ target: { checked: true } });
            await flushMicrotasks(8);
          });
          assert.deepEqual(patches.at(-1), { externalMcpEnabled: true });
          assert.match(row.textContent, /待启用「如AI所书」/);
          assert.equal(row.findAll((el) => el.className.includes("is-dimmed")).length, 0);

          // M07: real production topics drive readiness updates; fake plugins.changed is ignored.
          currentStatus = { ...currentStatus, writtenPluginReady: true, launcherReady: true };
          const countBeforeFake = statusFetchCount;
          await act(async () => {
            emitEvent("plugins.changed", {});
            await flushMicrotasks(6);
          });
          assert.equal(statusFetchCount, countBeforeFake, "non-production plugins.changed must not drive status");
          await act(async () => {
            emitEvent("shell.plugins.changed", {});
            await flushMicrotasks(8);
          });
          assert.match(row.textContent, /已就绪/);

          // M07: throne.registry.changed & throne.plugin.updated also refresh readiness.
          currentStatus = { ...currentStatus, writtenPluginReady: false };
          await act(async () => {
            emitEvent("throne.registry.changed", {});
            await flushMicrotasks(8);
          });
          assert.match(row.textContent, /待启用「如AI所书」/);
          currentStatus = { ...currentStatus, writtenPluginReady: true };
          await act(async () => {
            emitEvent("throne.plugin.updated", {});
            await flushMicrotasks(8);
          });
          assert.match(row.textContent, /已就绪/);

          // M07: throne.disconnected immediately drops Ready badge to Service Unavailable.
          await act(async () => {
            emitEvent("throne.disconnected", {});
            await flushMicrotasks(6);
          });
          assert.doesNotMatch(row.textContent, /已就绪/);
          assert.match(row.textContent, /后台服务未就绪/);

          // Launcher failure after reconnect shows repair hint and refresh recovers.
          currentStatus = { ...currentStatus, launcherReady: false };
          await act(async () => {
            emitEvent("throne.reconnected", {});
            await flushMicrotasks(8);
          });
          assert.match(row.textContent, /启动器待修复/);
          const refreshBtn = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-refresh")[0];
          assert.ok(refreshBtn, "expected launcher refresh button");
          currentStatus = { ...currentStatus, launcherReady: true };
          await act(async () => {
            (getReactProps(refreshBtn).onClick as (() => void) | undefined)?.();
            await flushMicrotasks(8);
          });
          assert.match(row.textContent, /已就绪/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prev);
    }
  });

  it("M01: calibrates against persisted disk state on write-through timeout/offline and auto-reconciles on late retry commit", async () => {
    const { SettingsView } = await loadModule();
    const { PreferencesStore } = await import("./preferences.js");
    const { unavailable } = await import("@hikoo-core/ai-law-contracts");
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      let diskEnabled = true;
      let allowWriteThrough = false;
      let daemonOnline = true;

      const store = new PreferencesStore({
        defaults: { locale: "zh-CN", externalMcpEnabled: true },
        retryDelaysMs: [25],
        writeThroughReturnsFullSnapshot: true,
        writeThrough: async (patch) => {
          if (!allowWriteThrough) throw unavailable("Host preferences temporarily offline.");
          if (typeof patch.externalMcpEnabled === "boolean") diskEnabled = patch.externalMcpEnabled;
          return { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", externalMcpEnabled: diskEnabled };
        },
      });
      await store.load();

      await withFakeDom(async ({ container }) => {
        const { bridge, emitEvent } = makeMockBridge(
          { locale: "zh-CN", externalMcpEnabled: true },
          {
            externalMcpStatus: () => {
              if (!daemonOnline) throw unavailable("daemon offline");
              return {
                enabled: diskEnabled,
                daemonReady: true,
                writtenPluginReady: true,
                launcherReady: true,
                launcherPath: "/Users/test/.hikoo/bin/hikoo-external-mcp",
                claudeDesktopJson: '{"mcpServers":{"hikoo":{"command":"/Users/test/.hikoo/bin/hikoo-external-mcp"}}}',
                claudeCodeCommand: "claude mcp add --transport stdio --scope user hikoo -- '/Users/test/.hikoo/bin/hikoo-external-mcp'",
              };
            },
          },
        );
        bridge.getPreferences = () => store.load();
        bridge.setPreferences = (patch) => store.update(patch);
        bridge.onPreferencesChange = (listener) => store.subscribe(listener);

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });

          const row = container.findAll((el) => el.getAttribute("data-setting-row") === "externalMcp")[0];
          assert.ok(row);
          const toggle = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle")[0];
          assert.ok(toggle);
          assert.equal(toggle.checked, true);
          assert.match(row.textContent, /已就绪/);

          // 1) Write-through hits UNAVAILABLE while daemon still reports diskEnabled=true:
          // UI must NOT falsely show "未开启" or uncheck; must show pending sync warning.
          await act(async () => {
            (getReactProps(toggle).onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
              target: { checked: false },
            });
            await flushMicrotasks(8);
          });
          assert.equal(toggle.checked, true, "checkbox must stay calibrated to persisted diskEnabled=true while pending");
          assert.match(row.textContent, /待同步（当前仍开启）/);
          assert.doesNotMatch(row.textContent, /未开启/);

          // 2) Daemon goes offline too -> UI must show Service Unavailable (unconfirmed), never Off.
          daemonOnline = false;
          await act(async () => {
            emitEvent("throne.disconnected", {});
            await flushMicrotasks(6);
          });
          assert.match(row.textContent, /后台服务未就绪/);
          assert.doesNotMatch(row.textContent, /未开启/);

          // 3) Host recovers & background retry commits diskEnabled=false -> UI auto-updates to confirmed Off without extra click.
          daemonOnline = true;
          allowWriteThrough = true;
          await act(async () => {
            emitEvent("throne.reconnected", {});
            await new Promise((r) => setTimeout(r, 80));
            await flushMicrotasks(10);
          });
          assert.equal(diskEnabled, false);
          assert.equal(toggle.checked, false, "checkbox must auto-calibrate to false once retry commits");
          assert.match(row.textContent, /未开启/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prev);
    }
  });

  it("handles toggle write rejection rollback, out-of-order status responses, clipboard copy without success toast & copy failure, en locale, and CSS rules", async () => {
    const { SettingsView } = await loadModule();
    const prev = i18n.get();
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      i18n.set("en");
      const copied: string[] = [];
      let clipboardShouldFail = false;
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value: {
          clipboard: {
            writeText: async (text: string) => {
              if (clipboardShouldFail) throw new Error("clipboard denied");
              copied.push(text);
            },
          },
        },
      });

      const resolvers: Array<(value: ExternalMcpStatusResult) => void> = [];
      let shouldRejectToggle = true;
      await withFakeDom(async ({ container }) => {
        const { bridge, emitEvent } = makeMockBridge(
          { locale: "en", externalMcpEnabled: false },
          {
            externalMcpStatus: () =>
              new Promise<ExternalMcpStatusResult>((resolve) => {
                resolvers.push(resolve);
              }),
          },
        );
        const origSetPrefs = bridge.setPreferences.bind(bridge);
        bridge.setPreferences = async (patch) => {
          if (shouldRejectToggle) throw invalidArgument("forbidden test");
          return origSetPrefs(patch);
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(6);
          });

          // Trigger a second status request via real production topic while first is still pending; resolve #2 before #1.
          await act(async () => {
            emitEvent("shell.plugins.changed", {});
            await flushMicrotasks(4);
          });
          assert.equal(resolvers.length, 2, "expected two in-flight status requests");

          const freshStatus: ExternalMcpStatusResult = {
            enabled: false,
            daemonReady: true,
            writtenPluginReady: true,
            launcherReady: true,
            launcherPath: "/fresh/hikoo-external-mcp",
            claudeDesktopJson: '{"mcpServers":{"hikoo":{"command":"/fresh/hikoo-external-mcp"}}}',
            claudeCodeCommand: "claude mcp add --transport stdio --scope user hikoo -- '/fresh/hikoo-external-mcp'",
          };
          const staleStatus: ExternalMcpStatusResult = {
            enabled: false,
            daemonReady: true,
            writtenPluginReady: true,
            launcherReady: true,
            launcherPath: "/stale/hikoo-external-mcp",
            claudeDesktopJson: '{"mcpServers":{"hikoo":{"command":"/stale/hikoo-external-mcp"}}}',
            claudeCodeCommand: "claude mcp add --transport stdio --scope user hikoo -- '/stale/hikoo-external-mcp'",
          };
          await act(async () => {
            resolvers[1]!(freshStatus);
            await flushMicrotasks(6);
            resolvers[0]!(staleStatus);
            await flushMicrotasks(6);
          });

          const row = container.findAll((el) => el.getAttribute("data-setting-row") === "externalMcp")[0];
          assert.ok(row);
          assert.match(row.textContent, /External Clients \(MCP\)/);
          assert.match(row.textContent, /Turn on the switch above for this config to take effect/);
          assert.doesNotMatch(row.textContent, /[\u4e00-\u9fff]/, "English locale must not leak Chinese characters");

          // Expand OFF preview to verify fresher status won over late stale response.
          const previewBtn = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle-preview")[0];
          assert.ok(previewBtn);
          await act(async () => {
            (getReactProps(previewBtn).onClick as (() => void) | undefined)?.();
            await flushMicrotasks(4);
          });
          assert.match(row.textContent, /\/fresh\/hikoo-external-mcp/, "newer status must win over late stale response");
          assert.doesNotMatch(row.textContent, /\/stale\/hikoo-external-mcp/);

          // Negative case: toggle persistence failure rolls checkbox back to false.
          const toggle = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle")[0];
          assert.ok(toggle);
          await act(async () => {
            (getReactProps(toggle).onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
              target: { checked: true },
            });
            await flushMicrotasks(8);
          });
          assert.equal(toggle.checked, false, "failed setPreferences must roll checkbox back");
          shouldRejectToggle = false;

          // Copy Desktop JSON & CLI command succeed with inline button feedback (no redundant success toast, UX-08).
          const copyDesktopBtn = row.findAll((el) => el.getAttribute("data-action") === "copy-external-mcp-desktop")[0];
          const copyCliBtn = row.findAll((el) => el.getAttribute("data-action") === "copy-external-mcp-cli")[0];
          assert.ok(copyDesktopBtn && copyCliBtn);
          await act(async () => {
            (getReactProps(copyDesktopBtn).onClick as (() => void) | undefined)?.();
            await flushMicrotasks(6);
          });
          assert.equal(copied.at(-1), freshStatus.claudeDesktopJson);
          assert.equal(copyDesktopBtn.textContent.trim(), "Copied");
          assert.equal(
            container.findAll((el) => el.className.includes("paper-toast")).length,
            0,
            "copy success must use inline button state without spawning an overlapping success toast",
          );

          await act(async () => {
            (getReactProps(copyCliBtn).onClick as (() => void) | undefined)?.();
            await flushMicrotasks(6);
          });
          assert.equal(copied.at(-1), freshStatus.claudeCodeCommand);
          assert.equal(copyCliBtn.textContent.trim(), "Copied");

          // Negative case: clipboard rejection does not falsely mark button as Copied.
          clipboardShouldFail = true;
          await act(async () => {
            (getReactProps(copyDesktopBtn).onClick as (() => void) | undefined)?.();
            await flushMicrotasks(6);
          });
          assert.equal(copyDesktopBtn.textContent.trim(), "Copy JSON");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // B6 + UX-02: extract all .sky-ext-mcp-* CSS rules (including @media blocks) instead of magic byte slicing.
      const css = await readFile(join(uiSrcDir, "styles.css"), "utf8");
      const extMcpRules = extractCssRulesByPrefix(css, [".sky-ext-mcp-"]);
      assert.ok(extMcpRules.length > 0, "expected .sky-ext-mcp-* CSS rules");
      assert.doesNotMatch(extMcpRules, /#[0-9a-fA-F]{3,8}\b/, "external MCP CSS must not hardcode hex colors");
      assert.doesNotMatch(extMcpRules, /transition\s*:\s*all\b/i, "external MCP CSS must not use transition: all");
      assert.match(extMcpRules, /\.sky-ext-mcp-code\s*\{[^}]*white-space:\s*pre-wrap/, "JSON & CLI code blocks must wrap cleanly");
      assert.match(extMcpRules, /\.sky-ext-mcp-code\s*\{[^}]*overflow-wrap:\s*anywhere/, "JSON & CLI code blocks must avoid horizontal clipping");
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else delete (globalThis as Record<string, unknown>).navigator;
      i18n.set(prev);
    }
  });

  it("Items 2 & 7: SettingsView renders platform-specific quickSwitchShortcut (with macOS Control hint) + 4 default-on secretaryNotify toggles + chime preview, and normalizeFocusPayload validates quickSwitchIndex", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      // normalizeFocusPayload validates quickSwitchIndex 1..9 exclusively on written-chat.
      assert.equal(mod.normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 1 })?.quickSwitchIndex, 1);
      assert.equal(mod.normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 9 })?.quickSwitchIndex, 9);
      assert.equal(mod.normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 0 })?.quickSwitchIndex, undefined);
      assert.equal(mod.normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 10 })?.quickSwitchIndex, undefined);
      assert.equal(mod.normalizeFocusPayload({ pageId: "written-chat", section: "chat", quickSwitchIndex: 1.5 })?.quickSwitchIndex, undefined);
      assert.equal(mod.normalizeFocusPayload({ pageId: "market", quickSwitchIndex: 2 })?.quickSwitchIndex, undefined);

      // 1. macOS bridge with legacy prefs missing all 5 new fields -> defaults active, 4 radios + 4 checked toggles.
      const macPrefs: UiPreferences = {
        ...DEFAULT_UI_PREFERENCES,
        quickSwitchShortcut: undefined,
        secretaryCompleteSound: undefined,
        secretaryCompleteNotification: undefined,
        secretaryNotifyOnlyWhenUnfocused: undefined,
        secretaryNotifySkipAutoPatrol: undefined,
      };
      const patches: Array<Partial<UiPreferences>> = [];
      const macListeners = new Set<(prefs: UiPreferences) => void>();
      const macBridge: UiBridge = {
        platform: "darwin",
        invoke: async <T,>() => ({} as T),
        onEvent: () => () => {},
        onPreferencesChange: (listener) => {
          macListeners.add(listener);
          return () => { macListeners.delete(listener); };
        },
        getPreferences: async () => ({ ...macPrefs }),
        setPreferences: async (patch) => {
          patches.push(patch);
          Object.assign(macPrefs, patch);
          for (const listener of macListeners) listener({ ...macPrefs });
          return { ...macPrefs };
        },
      };

      const previewCalls: string[] = [];
      const origPreview = sound.preview;
      sound.preview = (cue) => { previewCalls.push(cue); };

      try {
        await withFakeDom(async ({ container }) => {
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                createElement(UiBridgeProvider, {
                  bridge: macBridge,
                  scrollbars: "native",
                  children: createElement(mod.SettingsView, {
                    active: true,
                    activeTab: "general",
                    onTabChange: () => {},
                    pathInstalled: true,
                    onOpenPath: () => {},
                  }),
                }),
              );
              await flushMicrotasks(8);
            });

            const quickRow = container.findAll((el) => el.getAttribute("data-setting-row") === "quickSwitchShortcut")[0]!;
            assert.ok(quickRow);
            const macRadios = quickRow.findAll((el) => el.tagName === "INPUT");
            assert.deepEqual(
              macRadios.map((el) => el.value || el.getAttribute("value")),
              ["default", "alt", "ctrl", "off"],
            );
            assert.equal(macRadios[0]!.checked, true);
            assert.equal(quickRow.findAll((el) => el.getAttribute("data-quick-switch-ctrl-hint") === "true").length, 0);

            // Selecting ctrl on macOS persists "ctrl" and shows the Mission Control hint.
            await act(async () => {
              (getReactProps(macRadios[2]!).onChange as (() => void) | undefined)?.();
              await flushMicrotasks(8);
            });
            assert.equal(macPrefs.quickSwitchShortcut, "ctrl");
            const hint = quickRow.findAll((el) => el.getAttribute("data-quick-switch-ctrl-hint") === "true")[0];
            assert.ok(hint, "macOS ctrl option must render the Mission Control shortcut hint");
            assert.match(hint.textContent, /控制\+数字切换桌面空间/);

            // Selecting off hides the hint again.
            await act(async () => {
              (getReactProps(macRadios[3]!).onChange as (() => void) | undefined)?.();
              await flushMicrotasks(8);
            });
            assert.equal(macPrefs.quickSwitchShortcut, "off");
            assert.equal(quickRow.findAll((el) => el.getAttribute("data-quick-switch-ctrl-hint") === "true").length, 0);

            // Secretary notify group: all 4 checkboxes default checked even when legacy prefs omitted them.
            const notifyRow = container.findAll((el) => el.getAttribute("data-setting-row") === "secretaryNotify")[0]!;
            assert.ok(notifyRow);
            const toggles = notifyRow.findAll((el) => el.tagName === "INPUT" && el.hasAttribute("data-setting-toggle"));
            assert.deepEqual(
              toggles.map((el) => [el.getAttribute("data-setting-toggle"), el.checked]),
              [
                ["secretaryCompleteSound", true],
                ["secretaryCompleteNotification", true],
                ["secretaryNotifyOnlyWhenUnfocused", true],
                ["secretaryNotifySkipAutoPatrol", true],
              ],
            );

            // Clicking preview plays "chime" without toggling the checkbox, and shows bordered button + playing state (CR-18).
            const previewBtn = notifyRow.findAll((el) => el.getAttribute("data-action") === "preview-secretary-chime")[0]!;
            assert.ok(previewBtn);
            assert.ok(
              (previewBtn.getAttribute("class") ?? "").split(/\s+/).includes("sky-notify-preview-btn"),
              "preview button must carry explicit bordered button styling",
            );
            assert.equal(previewBtn.getAttribute("data-previewing"), "false");
            await act(async () => {
              (getReactProps(previewBtn).onClick as (() => void) | undefined)?.();
              await flushMicrotasks(4);
            });
            assert.deepEqual(previewCalls, ["chime"]);
            assert.equal(previewBtn.getAttribute("data-previewing"), "true");
            assert.equal(toggles[0]!.checked, true);

            // Unchecking sound & skip-patrol updates preferences cleanly.
            await act(async () => {
              (getReactProps(toggles[0]!).onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
                target: { checked: false },
              });
              (getReactProps(toggles[3]!).onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
                target: { checked: false },
              });
              await flushMicrotasks(8);
            });
            assert.equal(macPrefs.secretaryCompleteSound, false);
            assert.equal(macPrefs.secretaryNotifySkipAutoPatrol, false);
            assert.equal(toggles[1]!.checked, true);
            assert.equal(toggles[2]!.checked, true);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });

        // 2. Windows bridge: renders 3 radios (no separate ctrl option) and normalizes saved "ctrl" to "default".
        const winPrefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, quickSwitchShortcut: "ctrl" };
        const winBridge: UiBridge = {
          platform: "win32",
          invoke: async <T,>() => ({} as T),
          onEvent: () => () => {},
          onPreferencesChange: () => () => {},
          getPreferences: async () => ({ ...winPrefs }),
          setPreferences: async (patch) => Object.assign(winPrefs, patch),
        };
        await withFakeDom(async ({ container }) => {
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                createElement(UiBridgeProvider, {
                  bridge: winBridge,
                  scrollbars: "native",
                  children: createElement(mod.SettingsView, {
                    active: true,
                    activeTab: "general",
                    onTabChange: () => {},
                    pathInstalled: true,
                    onOpenPath: () => {},
                  }),
                }),
              );
              await flushMicrotasks(8);
            });
            const quickRow = container.findAll((el) => el.getAttribute("data-setting-row") === "quickSwitchShortcut")[0]!;
            const winRadios = quickRow.findAll((el) => el.tagName === "INPUT");
            assert.deepEqual(
              winRadios.map((el) => el.value || el.getAttribute("value")),
              ["default", "alt", "off"],
            );
            assert.equal(winRadios[0]!.checked, true, "Windows must normalize legacy 'ctrl' preference to 'default' (Ctrl + 1~9)");
            assert.equal(quickRow.findAll((el) => el.getAttribute("data-quick-switch-ctrl-hint") === "true").length, 0);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });
      } finally {
        sound.preview = origPreview;
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("BULL-02 & BULL-08: cancels pending/queued chatImageLimit write on cross-node switch while preserving same-node flush, and keeps macOS shortcuts when connected to Linux host", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const openImageLimitSection = async (container: FakeElement) => {
      const section = container.findAll(
        (el) =>
          el.getAttribute("data-sp-advanced-closed") === "true" &&
          el.findAll((row) => row.getAttribute("data-setting-row") === "chatImageLimit").length > 0,
      )[0];
      const trigger = section?.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-expanded") === "false")[0];
      if (trigger) {
        await act(async () => {
          (getReactProps(trigger).onClick as () => void)();
          await flushMicrotasks(4);
        });
      }
    };
    try {
      // Scenario A: 120ms debounce pending on remote B -> switch to local + unmount must send 0 writes to local
      await withFakeDom(async ({ container }) => {
        const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
        let activeNode = "node-b";
        const writes: Array<{ node: string; patch: Partial<UiPreferences> }> = [];
        const bPrefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, chatImageLimit: 16 };
        const bridge: UiBridge = {
          platform: "darwin",
          nodeId: "node-b",
          invoke: async <T,>() => ({} as T),
          onEvent: (topic, fn) => {
            let set = eventListeners.get(topic);
            if (!set) { set = new Set(); eventListeners.set(topic, set); }
            set.add(fn);
            return () => set!.delete(fn);
          },
          onPreferencesChange: () => () => {},
          getPreferences: async () => ({ ...bPrefs }),
          setPreferences: async (patch) => {
            writes.push({ node: activeNode, patch: { ...patch } });
            return { ...bPrefs, ...patch };
          },
        };
        const emit = (topic: string, payload: unknown) => {
          for (const fn of eventListeners.get(topic) ?? []) fn(payload);
        };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(mod.SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });

          // Emit remote Linux target identity -> BULL-08: Mac operator must STILL see Command/Control macOS shortcut radios
          await act(async () => {
            emit("shell.runtime.changed", {
              activeTarget: { kind: "remote", hostId: "node-b", hostAlias: "Linux B", platform: "linux", status: "connected" },
            });
            await flushMicrotasks(4);
          });
          const quickRow = container.findAll((el) => el.getAttribute("data-setting-row") === "quickSwitchShortcut")[0]!;
          const macRadios = quickRow.findAll((el) => el.tagName === "INPUT");
          assert.deepEqual(
            macRadios.map((el) => el.value || el.getAttribute("value")),
            ["default", "alt", "ctrl", "off"],
            "BULL-08: macOS operator connected to Linux host must retain macOS quick-switch options",
          );
          assert.match(quickRow.textContent, /Command/);

          await openImageLimitSection(container);
          const imgRow = container.findAll((el) => el.getAttribute("data-setting-row") === "chatImageLimit")[0]!;
          const stepper = imgRow.findAll((el) => el.className.includes("sky-limit-stepper"))[0]!;
          const plusBtn = stepper.findAll((el) => el.tagName === "BUTTON")[1]!;

          // Click "+" (arms 120ms debounce for 17) then immediately switch node to local and unmount SettingsView
          await act(async () => {
            (getReactProps(plusBtn).onClick as () => void)();
            await flushMicrotasks(2);
          });
          activeNode = "local";
          await act(async () => {
            emit("shell.runtime.changed", {
              activeTarget: { kind: "local", hostId: "local", hostAlias: "Local Mac", platform: "darwin", status: "connected" },
            });
            root.unmount();
            await flushMicrotasks(8);
          });
          assert.deepEqual(writes, [], "BULL-02: switching node during 120ms debounce must write 0 times to local");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // Scenario B: in-flight write + queued step -> switch node + unmount -> finally() must NOT restart drainLimit onto local
      await withFakeDom(async ({ container }) => {
        const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
        let activeNode = "node-b";
        const writes: Array<{ node: string; patch: Partial<UiPreferences> }> = [];
        let resolveFirst!: (val: UiPreferences) => void;
        const bPrefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, chatImageLimit: 16 };
        const bridge: UiBridge = {
          platform: "darwin",
          nodeId: "node-b",
          invoke: async <T,>() => ({} as T),
          onEvent: (topic, fn) => {
            let set = eventListeners.get(topic);
            if (!set) { set = new Set(); eventListeners.set(topic, set); }
            set.add(fn);
            return () => set!.delete(fn);
          },
          onPreferencesChange: () => () => {},
          getPreferences: async () => ({ ...bPrefs }),
          setPreferences: async (patch) => {
            writes.push({ node: activeNode, patch: { ...patch } });
            if (writes.length === 1) {
              return await new Promise<UiPreferences>((resolve) => { resolveFirst = resolve; });
            }
            return { ...bPrefs, ...patch };
          },
        };
        const emit = (topic: string, payload: unknown) => {
          for (const fn of eventListeners.get(topic) ?? []) fn(payload);
        };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(mod.SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });
          await openImageLimitSection(container);
          const imgRow = container.findAll((el) => el.getAttribute("data-setting-row") === "chatImageLimit")[0]!;
          const numInput = imgRow.findAll((el) => el.tagName === "INPUT")[0]!;
          const stepper = imgRow.findAll((el) => el.className.includes("sky-limit-stepper"))[0]!;
          const plusBtn = stepper.findAll((el) => el.tagName === "BUTTON")[1]!;

          // Direct commit starts an in-flight write (17) immediately on node-b
          await act(async () => {
            numInput.value = "17";
            (getReactProps(numInput).onChange as (ev: unknown) => void)({ target: numInput, currentTarget: numInput });
            (getReactProps(numInput).onBlur as () => void)();
            await flushMicrotasks(4);
          });
          assert.equal(writes.length, 1);
          assert.deepEqual(writes[0], { node: "node-b", patch: { chatImageLimit: 17 } });

          // Queue another step (+ -> 18) while 17 is still in-flight, then switch to local & unmount
          await act(async () => {
            (getReactProps(plusBtn).onClick as () => void)();
            await flushMicrotasks(2);
          });
          activeNode = "local";
          await act(async () => {
            emit("shell.runtime.changed", {
              activeTarget: { kind: "local", hostId: "local", hostAlias: "Local Mac", platform: "darwin", status: "connected" },
            });
            root.unmount();
            await flushMicrotasks(4);
          });
          await act(async () => {
            resolveFirst({ ...bPrefs, chatImageLimit: 17 });
            await flushMicrotasks(8);
          });
          assert.equal(writes.length, 1, "BULL-02: in-flight finally() must NOT drain queued 18 onto local after unmount");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // Scenario C: same-node unmount still flushes pending 120ms debounce to the SAME node B
      await withFakeDom(async ({ container }) => {
        const writes: Array<Partial<UiPreferences>> = [];
        const bPrefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, chatImageLimit: 16 };
        const bridge: UiBridge = {
          platform: "darwin",
          nodeId: "node-b",
          invoke: async <T,>() => ({} as T),
          onEvent: () => () => {},
          onPreferencesChange: () => () => {},
          getPreferences: async () => ({ ...bPrefs }),
          setPreferences: async (patch) => {
            writes.push({ ...patch });
            return { ...bPrefs, ...patch };
          },
        };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(mod.SettingsView, {
                  active: true,
                  activeTab: "general",
                  onTabChange: () => {},
                  pathInstalled: true,
                  onOpenPath: () => {},
                }),
              }),
            );
            await flushMicrotasks(8);
          });
          await openImageLimitSection(container);
          const imgRow = container.findAll((el) => el.getAttribute("data-setting-row") === "chatImageLimit")[0]!;
          const stepper = imgRow.findAll((el) => el.className.includes("sky-limit-stepper"))[0]!;
          const plusBtn = stepper.findAll((el) => el.tagName === "BUTTON")[1]!;
          await act(async () => {
            (getReactProps(plusBtn).onClick as () => void)();
            await flushMicrotasks(2);
          });
          await act(async () => {
            root.unmount();
            await flushMicrotasks(8);
          });
          assert.deepEqual(writes, [{ chatImageLimit: 17 }], "Same-node unmount must preserve pending flush");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
