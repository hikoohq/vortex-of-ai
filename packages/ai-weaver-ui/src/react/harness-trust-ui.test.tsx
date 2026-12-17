import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, useState, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_UI_PREFERENCES, type UiBridge, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { formatVortexError } from "./errors.js";
import { PaperToastProvider } from "./paper-toast.js";
import {
  HarnessCreatePane,
  HarnessDetailPane,
  HarnessScanPane,
  HarnessTrustPathSummary,
  formatHarnessAdapterDisplay,
  formatHarnessSavedNotice,
  pickDiscoveredEntryPath,
} from "./harness-detail.js";
import {
  HarnessManagerPanel,
  type DiscoveredHarnessItem,
  type HarnessAdapterSummary,
  type HarnessEntry,
} from "./harness-manager.js";
import { HarnessBaseDetail } from "./identity-workbench/HarnessBaseDetail.js";
import { IdentityWorkbench } from "./identity-workbench/IdentityWorkbench.js";

const DEFAULT_PREFS: UiPreferences = {
  ...DEFAULT_UI_PREFERENCES,
  locale: "zh-CN",
  theme: "day",
  density: "compact",
  sound: false,
};

class MiniNode {
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  constructor(
    public nodeType: number,
    public nodeName: string,
    public ownerDocument: MiniDocument | null,
    private _text = "",
  ) {}
  get firstChild() { return this.childNodes[0] ?? null; }
  get nodeValue() { return this._text; }
  set nodeValue(v: string) { this._text = String(v ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(v ?? ""); return; }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new MiniNode(3, "#text", this.ownerDocument, String(v)));
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, before: MiniNode | null): T {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty: (k: string, v: string) => { this.style[k] = v; },
    removeProperty: (k: string) => { delete this.style[k]; },
  };
  value = "";
  checked = false;
  disabled = false;
  dataset: Record<string, string> = {};

  constructor(tag: string, doc: MiniDocument, public namespaceURI = "http://www.w3.org/1999/xhtml") {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  get id() { return this.attributes.get("id") ?? ""; }
  set id(v: string) { this.attributes.set("id", v); }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val));
    if (name === "value") this.value = String(val);
    if (name === "disabled") this.disabled = true;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  addEventListener() {}
  removeEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { top: 0, left: 0, bottom: 32, right: 240, width: 240, height: 32 }; }
  focus() {}
  contains(node: MiniNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  findAll(pred: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (n: MiniNode) => {
      if (n instanceof MiniElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  body: MiniElement;
  defaultView: Record<string, unknown> | null = null;
  constructor() {
    super(9, "#document", null);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) { return new MiniElement(tag, this); }
  createElementNS(ns: string, tag: string) { return new MiniElement(tag, this, ns); }
  createTextNode(text: string) { return new MiniNode(3, "#text", this, String(text)); }
  createComment(text: string) { return new MiniNode(8, "#comment", this, String(text)); }
  addEventListener() {}
  removeEventListener() {}
}

function reactProps(el: MiniElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function withFakeDom<T>(fn: (env: { document: MiniDocument; container: MiniElement }) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

  class MiniIFrame extends MiniElement {}
  const document = new MiniDocument();
  const raf = (cb: () => void) => { cb(); return 1; };
  const caf = () => {};
  const fakeWindow = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrame,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  document.defaultView = fakeWindow;
  Object.assign(g, {
    window: fakeWindow,
    document,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrame,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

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

function createMockBridge(handler: (method: string, params?: Record<string, unknown>) => Promise<unknown>) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      return (await handler(method, params)) as T;
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_PREFS,
    setPreferences: async () => DEFAULT_PREFS,
    onPreferencesChange: () => () => {},
  };
  return { bridge, calls };
}

const noop = () => {};
const noopAsync = async () => {};
const ADAPTERS: HarnessAdapterSummary[] = [
  { targetId: "codex-cli", displayName: "Codex", kind: "cli" },
  { targetId: "claude-code-cli", displayName: "Claude Code", kind: "cli" },
];

function makeHarness(overrides: Partial<HarnessEntry> = {}): HarnessEntry {
  return {
    id: "codex-local",
    name: "Codex",
    label: "Codex",
    targetId: "codex-cli",
    entryPath: "/opt/homebrew/bin/codex",
    resolvedEntry: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
    available: true,
    granted: false,
    approvalState: "changed",
    usedBy: [],
    ...overrides,
  };
}

function baseDetailProps(harness: HarnessEntry): ComponentProps<typeof HarnessBaseDetail> {
  return {
    harness, adapters: ADAPTERS, derivedChildren: [], issues: [], notice: null, busyKey: null,
    nativeAssets: null, nativeLoading: false, nativeBusy: false, isMobile: false,
    onBack: noop, onApprove: noop, onSaved: noopAsync, onRequestRemove: noop,
    onSyncNative: noop, onRefreshQuota: noop,
    onAccountsChanged: noop, onDirtyChange: noop, onSelectDerived: noop,
    onCreateDerived: noop, onLaunch: noop, onOpenDesktop: noop, onOpenShellDebug: noop,
  };
}

function detailPaneProps(selected: HarnessEntry): ComponentProps<typeof HarnessDetailPane> {
  const key = selected.approvalState ?? (selected.granted ? "granted" : "pending");
  return {
    selected, selectedStatus: { key, tone: key === "granted" ? "ok" : "waiting", label: key },
    adapters: ADAPTERS, issues: [], notice: null, busyId: null, nativeAssets: null,
    nativeLoading: false, nativeBusy: false, isMobile: false, actionButtons: null,
    onBack: noop, onApprove: noop, onSaved: noopAsync, onRequestRemove: noop,
    onSyncNative: noop,
  };
}

describe("harness trust UI contracts and anti-tamper UX", () => {
  it("formats HARNESS_PATH_MISMATCH preserving trailing spaces and keeps honest trust copy", () => {
    const prev = i18n.get();
    try {
      const err = {
        code: "FAILED_PRECONDITION",
        details: {
          code: "HARNESS_PATH_MISMATCH",
          expectedResolvedEntry: "/opt/homebrew/bin/codex ",
          actualResolvedEntry: "/tmp/evil.sh",
        },
      };
      i18n.set("zh-CN");
      const zhMsg = formatVortexError(err);
      assert.ok(zhMsg.includes("/tmp/evil.sh") && zhMsg.includes("（/opt/homebrew/bin/codex ）"));
      assert.ok(zhMsg.includes("重新扫描"));
      assert.ok(!tr("shared.harness.trustedText", "").includes("加密"));
      assert.ok(formatHarnessSavedNotice(makeHarness({ granted: false }), true).includes("尚未信任"));
      assert.ok(formatHarnessSavedNotice(makeHarness({ granted: true }), true).includes("信任生效"));

      i18n.set("en");
      const enMsg = formatVortexError(err);
      assert.ok(enMsg.includes("/tmp/evil.sh") && enMsg.includes("(/opt/homebrew/bin/codex )"));
      assert.ok(enMsg.includes("Rescan"));
      assert.ok(!tr("shared.harness.trustedText", "").includes("encrypted"));
      assert.ok(!tr("shared.harness.lockedTrustDesc", "").includes("Hashes"));
    } finally {
      i18n.set(prev);
    }
  });

  it("renders honest previous vs current path comparison for changed and pending harnesses", () => {
    const changed = makeHarness({
      approvalState: "changed",
      previousResolvedEntry: "/Applications/ChatGPT.app/Contents/Resources/codex",
      previousTargetId: "claude-code-cli",
      resolvedEntry: "/custom/untrusted/codex",
    });
    const changedHtml = renderToStaticMarkup(<HarnessTrustPathSummary entry={changed} state="changed" adapters={ADAPTERS} />);
    assert.ok(changedHtml.includes('data-trust-paths="changed"'));
    assert.ok(changedHtml.includes("/Applications/ChatGPT.app/Contents/Resources/codex"));
    assert.ok(changedHtml.includes("/custom/untrusted/codex"));
    assert.ok(changedHtml.includes("Claude Code (claude-code-cli) → Codex (codex-cli)"));

    const noPrevHtml = renderToStaticMarkup(<HarnessTrustPathSummary entry={makeHarness({ approvalState: "changed" })} state="changed" adapters={ADAPTERS} />);
    assert.ok(!noPrevHtml.includes('data-trust-path="previous"') && noPrevHtml.includes('data-trust-path="current"'));

    const pendingHtml = renderToStaticMarkup(<HarnessTrustPathSummary entry={makeHarness({ approvalState: "pending" })} state="pending" adapters={ADAPTERS} />);
    assert.ok(pendingHtml.includes('data-trust-paths="pending"') && pendingHtml.includes(makeHarness().resolvedEntry));
  });

  it("prevents silent trust on label-only edits (including trailing-space paths) across both edit panes and always confirms create", async () => {
    await withFakeDom(async ({ document, container }) => {
      const targetHarness = makeHarness({
        approvalState: "changed",
        granted: false,
        entryPath: "/opt/homebrew/bin/codex ",
        previousResolvedEntry: "/old/codex",
        resolvedEntry: "/suspect/codex",
      });
      const { bridge, calls } = createMockBridge(async (method, params) => {
        if (method === "harnesses.save") return { ...targetHarness, granted: params?.confirm === true };
        return {};
      });

      const root = createRoot(container as unknown as Element);
      for (const renderView of [
        () => <HarnessBaseDetail {...baseDetailProps(targetHarness)} />,
        () => <HarnessDetailPane {...detailPaneProps(targetHarness)} />,
      ]) {
        calls.length = 0;
        await act(async () => {
          root.render(<UiBridgeProvider bridge={bridge} scrollbars="native">{renderView()}</UiBridgeProvider>);
          await Promise.resolve();
        });
        assert.ok(document.body.textContent.includes("/old/codex"));
        assert.ok(document.body.textContent.includes("/suspect/codex"));

        const inputs = document.body.findAll((el) => el.tagName === "INPUT");
        const labelInput = inputs.find((el) => el.id.endsWith("-label"))!;
        const entryInput = inputs.find((el) => el.id.endsWith("-entry"))!;
        const form = document.body.findAll((el) => el.tagName === "FORM")[0]!;

        // 1) Label-only edit keeps confirm:false and exact entryPath (no trailing-space mutation).
        await act(async () => {
          (reactProps(labelInput)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Renamed" } });
        });
        assert.ok(document.body.findAll((el) => el.getAttribute("data-action") === "page-save")[0]?.textContent.includes("保存修改"));
        await act(async () => {
          (reactProps(form)?.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: noop });
          await Promise.resolve();
        });
        const renameCall = calls.find((c) => c.method === "harnesses.save");
        assert.equal(renameCall?.params?.confirm, false);
        assert.equal(renameCall?.params?.entryPath, "/opt/homebrew/bin/codex ");

        // 2) Path change switches button to "保存并信任" and sends confirm:true.
        calls.length = 0;
        await act(async () => {
          (reactProps(entryInput)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "/usr/local/bin/codex" } });
        });
        assert.ok(document.body.findAll((el) => el.getAttribute("data-action") === "page-save")[0]?.textContent.includes("保存并信任"));
        await act(async () => {
          (reactProps(form)?.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: noop });
          await Promise.resolve();
        });
        const pathCall = calls.find((c) => c.method === "harnesses.save");
        assert.equal(pathCall?.params?.confirm, true);
        assert.equal(pathCall?.params?.entryPath, "/usr/local/bin/codex");
      }

      // HarnessCreatePane always passes confirm:true.
      calls.length = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <HarnessCreatePane adapters={ADAPTERS} isMobile={false} labelDraft="My Codex" onLabelDraftChange={noop} onCancel={noop} onSaved={noopAsync} />
          </UiBridgeProvider>,
        );
        await Promise.resolve();
      });
      const createEntry = document.body.findAll((el) => el.tagName === "INPUT").find((el) => el.id.endsWith("-entry"))!;
      const createForm = document.body.findAll((el) => el.tagName === "FORM")[0]!;
      await act(async () => {
        (reactProps(createEntry)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "/usr/local/bin/codex" } });
      });
      await act(async () => {
        (reactProps(createForm)?.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: noop });
        await Promise.resolve();
      });
      const createCall = calls.find((c) => c.method === "harnesses.save");
      assert.equal(createCall?.params?.create, true);
      assert.equal(createCall?.params?.confirm, true);

      await act(async () => { root.unmount(); });
    });
  });

  it("HarnessScanPane approves existing pending .app by id without duplicating, avoids green unloaded badge, and surfaces path mismatch", async () => {
    await withFakeDom(async ({ document, container }) => {
      const pendingApp = makeHarness({
        id: "codex-app",
        label: "Codex Desktop CLI",
        approvalState: "pending",
        granted: false,
        entryPath: "/Applications/Codex.app",
        resolvedEntry: "/Applications/Codex.app/Contents/MacOS/codex",
        shareNativeAssets: false,
        nativeExtensions: false,
      });
      const discovered: DiscoveredHarnessItem[] = [
        {
          targetId: "codex-cli",
          displayName: "Codex (CLI)",
          kind: "cli",
          entryPath: "/Applications/Codex.app/Contents/MacOS/codex",
          resolvedEntry: "/Applications/Codex.app/Contents/MacOS/codex",
          version: "1.0.0",
          available: true,
          registeredId: null,
        },
        {
          targetId: "claude-code-cli",
          displayName: "Claude Code (CLI)",
          kind: "cli",
          entryPath: "/usr/local/bin/claude",
          resolvedEntry: "/usr/local/lib/claude/2.1.335/claude",
          version: "2.1.335",
          available: true,
          registeredId: null,
        },
        {
          targetId: "codex-cli",
          displayName: "Unloaded Codex",
          kind: "cli",
          entryPath: "/opt/unloaded/codex",
          resolvedEntry: "/opt/unloaded/codex",
          version: "1.0.0",
          available: true,
          registeredId: "not-yet-loaded",
        },
      ];
      let failClaude = false;
      const { bridge, calls } = createMockBridge(async (method, params) => {
        if (method === "harnesses.save") {
          if (failClaude && params?.targetId === "claude-code-cli") {
            const err = new Error("mismatch") as Error & { code: string; details: Record<string, unknown> };
            err.code = "FAILED_PRECONDITION";
            err.details = {
              code: "HARNESS_PATH_MISMATCH",
              expectedResolvedEntry: "/usr/local/lib/claude/2.1.335/claude",
              actualResolvedEntry: "/tmp/hijacked",
            };
            throw err;
          }
          return makeHarness({ id: String(params?.id ?? "new"), available: true, granted: true, approvalState: "granted" });
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <HarnessScanPane harnesses={[pendingApp]} adapters={ADAPTERS} discovered={discovered} discovering={false} isMobile={false} onClose={noop} onRescan={noopAsync} onSaved={noopAsync} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
        await Promise.resolve();
      });

      // Neither pending nor unloaded registeredId may show green ok badge.
      const statuses = document.body.findAll((el) => el.className.includes("sp-status"));
      assert.equal(statuses.some((el) => el.getAttribute("data-tone") === "ok"), false);
      assert.equal(statuses.some((el) => el.getAttribute("data-tone") === "waiting" && el.textContent.includes("待确认")), true);

      // Approving existing .app pending entry must pass its id, create:false, original entryPath, and preserved native flags.
      const trustBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("一键信任"))[0]!;
      await act(async () => {
        (reactProps(trustBtn)?.onClick as () => void)();
        await Promise.resolve();
      });
      const existingSave = calls.find((c) => c.method === "harnesses.save");
      assert.deepEqual(existingSave?.params, {
        id: "codex-app",
        targetId: "codex-cli",
        entryPath: "/Applications/Codex.app",
        label: "Codex Desktop CLI",
        create: false,
        confirm: true,
        expectedResolvedEntry: "/Applications/Codex.app/Contents/MacOS/codex",
        shareNativeAssets: false,
        nativeExtensions: false,
      });

      // Unregistered mismatch surfaces both paths cleanly.
      calls.length = 0;
      failClaude = true;
      const enableBtn = document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("一键启用"))[0]!;
      await act(async () => {
        (reactProps(enableBtn)?.onClick as () => void)();
        await Promise.resolve();
      });
      const claudeSave = calls.find((c) => c.method === "harnesses.save");
      assert.equal(claudeSave?.params?.confirm, true);
      assert.equal(claudeSave?.params?.expectedResolvedEntry, "/usr/local/lib/claude/2.1.335/claude");
      assert.ok(document.body.textContent.includes("/tmp/hijacked"));

      await act(async () => { root.unmount(); });
    });
  });

  it("returns immediately to originating draft after 1-step scan+trust in HarnessManagerPanel and IdentityWorkbench", async () => {
    await withFakeDom(async ({ document, container }) => {
      const discovered: DiscoveredHarnessItem[] = [{
        targetId: "codex-cli", displayName: "Codex (CLI)", kind: "cli",
        entryPath: "/opt/homebrew/bin/codex", resolvedEntry: "/opt/homebrew/bin/codex",
        version: "1.0.0", available: true, registeredId: null,
      }];
      const savedEntry = makeHarness({ id: "codex-cli", available: true, granted: true, approvalState: "granted", resolvedEntry: "/opt/homebrew/bin/codex" });
      const returnedCalls: Array<{ pageId: string; harnessId?: string }> = [];
      const { bridge, calls } = createMockBridge(async (method) => {
        if (method === "harnesses.list") return { harnesses: [], adapters: ADAPTERS, issues: [] };
        if (method === "harnesses.discover") return { adapters: ADAPTERS, discovered };
        if (method === "harnesses.save") return savedEntry;
        if (method === "core.identities.catalog") return { identities: [], harnesses: [], adapters: ADAPTERS, tools: [], gateways: [], issues: [] };
        if (method === "harnessAccounts.list") return { accounts: [] };
        if (method === "quota.list") return { items: [] };
        return {};
      });

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <HarnessManagerPanel active focusRequest={{ seq: 1, scan: true, returnPageId: "written-secretary" }} onReturnDraft={(pageId, harnessId) => returnedCalls.push({ pageId, harnessId })} />
          </UiBridgeProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        (reactProps(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("一键启用"))[0]!)?.onClick as () => void)();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(returnedCalls, [{ pageId: "written-secretary", harnessId: "codex-cli" }]);

      calls.length = 0;
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <IdentityWorkbench surface="embedded" active focusRequest={{ seq: 2, scan: true, returnPageId: "written-templates" }} />
          </UiBridgeProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        (reactProps(document.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("一键启用"))[0]!)?.onClick as () => void)();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(calls.find((c) => c.method === "shell.navigate")?.params, {
        pageId: "written-templates",
        action: "scan-complete",
        selectedHarnessId: "codex-cli",
      });

      await act(async () => { root.unmount(); });
    });
  });

  it("locks adapter field read-only in edit panes and removes adapter-edit copy in ZH/EN", async () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(tr("shared.harness.cardTargetSub", "").includes("适配器"), false);
      assert.equal(formatHarnessAdapterDisplay("codex-cli", ADAPTERS[0]), "Codex (codex-cli)");
      assert.equal(formatHarnessAdapterDisplay("missing-cli"), "missing-cli（未装适配器）");

      i18n.set("en");
      assert.equal(tr("shared.harness.cardTargetSub", "").toLowerCase().includes("adapter"), false);
      assert.equal(formatHarnessAdapterDisplay("codex-cli", ADAPTERS[0]), "Codex (codex-cli)");
      assert.equal(formatHarnessAdapterDisplay("missing-cli"), "missing-cli (adapter missing)");
    } finally {
      i18n.set(prev);
    }

    await withFakeDom(async ({ document, container }) => {
      const targetHarness = makeHarness({ granted: true, approvalState: "granted" });
      const { bridge, calls } = createMockBridge(async (method, params) => {
        if (method === "harnesses.save") return { ...targetHarness, label: String(params?.label ?? targetHarness.label) };
        if (method === "harnessAccounts.list") return { accounts: [] };
        return {};
      });
      const root = createRoot(container as unknown as Element);
      try {
        for (const renderView of [
          () => <HarnessBaseDetail {...baseDetailProps(targetHarness)} />,
          () => <HarnessDetailPane {...detailPaneProps(targetHarness)} />,
        ]) {
          calls.length = 0;
          await act(async () => {
            root.render(<UiBridgeProvider bridge={bridge} scrollbars="native">{renderView()}</UiBridgeProvider>);
            await Promise.resolve();
          });
          const readonlyAdapter = document.body.findAll((el) => el.getAttribute("data-readonly-adapter") === "codex-cli");
          assert.equal(readonlyAdapter.length, 1);
          assert.equal(readonlyAdapter[0].textContent, "Codex");
          assert.equal(readonlyAdapter[0].getAttribute("title"), "Codex (codex-cli)");
          assert.equal(readonlyAdapter[0].getAttribute("aria-readonly"), "true");
          assert.ok(document.body.textContent.includes("如需更换引擎请新建基类"));
          // No editable select trigger or text input for -target in edit mode.
          assert.equal(
            document.body.findAll((el) => el.id.endsWith("-target") && (el.tagName === "BUTTON" || el.tagName === "INPUT")).length,
            0,
          );

          // Saving a label change still sends harness.targetId for backend compatibility.
          const labelInput = document.body.findAll((el) => el.tagName === "INPUT" && el.id.endsWith("-label"))[0]!;
          const form = document.body.findAll((el) => el.tagName === "FORM")[0]!;
          await act(async () => {
            (reactProps(labelInput)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Codex Primary" } });
          });
          await act(async () => {
            (reactProps(form)?.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: noop });
            await Promise.resolve();
          });
          const saveCall = calls.find((c) => c.method === "harnesses.save");
          assert.equal(saveCall?.params?.targetId, "codex-cli");
          assert.equal(saveCall?.params?.confirm, false);
        }
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("auto-syncs displayName and discovered entryPath when switching adapter in HarnessCreatePane without clobbering manual edits", async () => {
    const extendedAdapters: HarnessAdapterSummary[] = [
      { targetId: "codex-cli", displayName: "Codex", kind: "cli" },
      { targetId: "claude-code-cli", displayName: "Claude Code", kind: "cli" },
      { targetId: "cursor-desktop", displayName: "Cursor", kind: "desktop" },
    ];
    const discovered: DiscoveredHarnessItem[] = [
      {
        targetId: "codex-cli",
        displayName: "Codex",
        kind: "cli",
        entryPath: "/opt/homebrew/bin/codex",
        resolvedEntry: "/opt/homebrew/bin/codex",
        version: "1.0.0",
        available: true,
        registeredId: null,
      },
      {
        targetId: "claude-code-cli",
        displayName: "Claude Code",
        kind: "cli",
        entryPath: "/Users/demo/.local/share/claude-code/2.1.0/claude",
        resolvedEntry: "/Users/demo/.local/share/claude-code/2.1.0/claude",
        version: "2.1.0",
        available: true,
        registeredId: null,
      },
      {
        targetId: "claude-code-cli",
        displayName: "Claude Code",
        kind: "cli",
        entryPath: "/usr/local/bin/claude",
        resolvedEntry: "/usr/local/bin/claude",
        version: "2.1.0",
        available: true,
        registeredId: null,
      },
    ];
    assert.equal(pickDiscoveredEntryPath(discovered, "claude-code-cli"), "/usr/local/bin/claude");
    assert.equal(pickDiscoveredEntryPath(discovered, "cursor-desktop"), "");

    await withFakeDom(async ({ document, container }) => {
      const { bridge } = createMockBridge(async (method) => {
        if (method === "harnesses.discover") return { adapters: extendedAdapters, discovered };
        return {};
      });

      function Wrapper() {
        const [labelDraft, setLabelDraft] = useState("");
        return (
          <HarnessCreatePane
            adapters={extendedAdapters}
            isMobile={false}
            labelDraft={labelDraft}
            onLabelDraftChange={setLabelDraft}
            onCancel={noop}
            onSaved={noopAsync}
          />
        );
      }

      const selectAdapter = async (displayLabel: string) => {
        const trigger = document.body.findAll((el) => el.className.includes("paper-select-trigger"))[0]!;
        await act(async () => {
          (reactProps(trigger)?.onClick as () => void)();
          await Promise.resolve();
        });
        const option = document.body.findAll(
          (el) => el.getAttribute("role") === "option" && el.textContent.includes(displayLabel),
        )[0]!;
        assert.ok(option, `option ${displayLabel} should render`);
        await act(async () => {
          (reactProps(option)?.onClick as () => void)();
          await Promise.resolve();
        });
      };

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <Wrapper />
            </UiBridgeProvider>,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        const getLabelInput = () => document.body.findAll((el) => el.tagName === "INPUT" && el.id.endsWith("-label"))[0]!;
        const getEntryInput = () => document.body.findAll((el) => el.tagName === "INPUT" && el.id.endsWith("-entry"))[0]!;

        // Initial adapter auto-fills displayName and discovered path.
        assert.equal(getLabelInput().value, "Codex");
        assert.equal(getEntryInput().value, "/opt/homebrew/bin/codex");

        // Switch to Claude Code -> updates both auto-filled label and discovered path (preferring non-versioned path).
        await selectAdapter("Claude Code");
        assert.equal(getLabelInput().value, "Claude Code");
        assert.equal(getEntryInput().value, "/usr/local/bin/claude");

        // Switch to uninstalled Cursor desktop -> updates label, clears auto-filled path, updates placeholder.
        await selectAdapter("Cursor");
        assert.equal(getLabelInput().value, "Cursor");
        assert.equal(getEntryInput().value, "");
        assert.equal(getEntryInput().getAttribute("placeholder"), "/Applications/Antigravity.app");

        // Manual edits to label & entryPath are preserved across adapter switches.
        await act(async () => {
          (reactProps(getLabelInput())?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "My Custom Engine" } });
          (reactProps(getEntryInput())?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "/custom/bin/tool" } });
        });
        await selectAdapter("Codex");
        assert.equal(getLabelInput().value, "My Custom Engine");
        assert.equal(getEntryInput().value, "/custom/bin/tool");

        // Clearing fields and switching adapter resumes smart auto-fill.
        await act(async () => {
          (reactProps(getLabelInput())?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "" } });
          (reactProps(getEntryInput())?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "" } });
        });
        await selectAdapter("Claude Code");
        assert.equal(getLabelInput().value, "Claude Code");
        assert.equal(getEntryInput().value, "/usr/local/bin/claude");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("B05: HarnessBaseDetail ignores stale nativeAssets from harness A when editing harness B", async () => {
    await withFakeDom(async ({ container, document }) => {
      const harnessB = makeHarness({
        id: "harness-b",
        name: "Harness B",
        label: "Harness B",
        granted: true,
        approvalState: "granted",
        shareNativeAssets: false,
        nativeExtensions: false,
      });
      const staleAssetsA = {
        id: "harness-a",
        targetId: "codex-cli",
        supported: true,
        isolatedProfile: true,
        shareNativeAssets: true,
        nativeExtensions: true,
        skills: [],
        mcps: [],
        plugins: [],
        warnings: [],
      };
      const savedPayloads: Array<Record<string, unknown>> = [];
      const { bridge } = createMockBridge(async (method, params) => {
        if (method === "harnesses.save") {
          savedPayloads.push(params ?? {});
          return { ...harnessB, label: String(params?.label ?? harnessB.label), name: String(params?.label ?? harnessB.name) };
        }
        if (method === "harnessAccounts.list") return { accounts: [] };
        return {};
      });
      let dirtyFlag = false;
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <HarnessBaseDetail
                {...baseDetailProps(harnessB)}
                nativeAssets={staleAssetsA}
                onDirtyChange={(d) => { dirtyFlag = d; }}
              />
            </UiBridgeProvider>,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        assert.equal(dirtyFlag, false, "stale nativeAssets from harness A must not mark harness B dirty");

        // Edit only label on harness B and save via bottom PageSaveBar (2-click confirm default)
        const labelInput = document.body.findAll(
          (el) => el.tagName === "INPUT" && (el as unknown as { value?: string }).value === "Harness B",
        )[0];
        assert.ok(labelInput, "label input should render");
        await act(async () => {
          (reactProps(labelInput)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Harness B Renamed" } });
        });
        assert.equal(dirtyFlag, true);

        const saveBtn = document.body.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        assert.ok(saveBtn, "PageSaveBar save button should render");
        await act(async () => {
          (reactProps(saveBtn)?.onClick as () => void)();
        });
        await act(async () => {
          (reactProps(saveBtn)?.onClick as () => void)();
          await Promise.resolve();
          await Promise.resolve();
        });

        assert.equal(savedPayloads.length, 1);
        assert.equal(savedPayloads[0]?.id, "harness-b");
        assert.equal(savedPayloads[0]?.label, "Harness B Renamed");
        assert.equal("shareNativeAssets" in (savedPayloads[0] ?? {}), false, "untouched native options must not be overwritten by stale A assets");
        assert.equal("nativeExtensions" in (savedPayloads[0] ?? {}), false);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});
