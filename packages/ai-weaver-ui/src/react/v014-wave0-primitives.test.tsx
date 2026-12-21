import * as assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_UI_PREFERENCES,
  DETAIL_CODES,
  failedPrecondition,
  invalidArgument,
  type HarnessAccountSummary,
  type UiBridge,
  type UnifiedUsageLedgerResult,
  type UnifiedUsageRow,
  type UnifiedUsageSummary,
  type UnifiedUsageTotals,
} from "@hikoo-core/ai-law-contracts";
import { DEFAULT_MESSAGES, i18n, type LocalizedMessageValue } from "../i18n.js";
import { formatAccountStatusRefresh } from "./account-auth-dialog.js";
import { UiBridgeProvider } from "./bridge.js";
import { CASCADING_MODEL_MESSAGES } from "./cascading-model-messages.js";
import { TokenListInput } from "./dual-tag-fields.js";
import { formatVortexError } from "./errors.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import {
  HarnessDetailPane,
  isAbsoluteHarnessEntryPath,
  validateHarnessEntryPathInput,
} from "./harness-detail.js";
import { HarnessManagerPanel, type HarnessEntry } from "./harness-manager.js";
import { buildAccountPoolView } from "./identity-workbench/account-pool-view.js";
import { IdentityTreeSidebar } from "./identity-workbench/IdentityTreeSidebar.js";
import { isInvalidAvatarUri } from "./identity-workbench/IdentityWorkbenchDrawers.js";
import {
  PageSaveBar,
  computeSaveBarFocusOverlap,
  deepEqualSlice,
  ensureFocusedControlAboveSaveBar,
  reconcilePageDraftCommit,
  reconcilePageDraftSync,
  usePageDraftState,
} from "./page-save-bar.js";
import { PaperSelect } from "./paper-select.js";
import { PaperToastProvider } from "./paper-toast.js";
import { QuotaInlineBadge } from "./quota-components/QuotaInlineBadge.js";
import { SurfaceScopeProvider } from "./surface-scope.js";
import { UsageDashboard } from "./usage/UsageDashboard.js";
import { UsageFilterBar } from "./usage/UsageFilterBar.js";
import { UsageKpiGrid } from "./usage/UsageKpiGrid.js";
import { EMPTY_FILTER_STATE } from "./workbench-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(here));
const repoRoot = dirname(dirname(pkgRoot));

// Lightweight fake DOM for interactive React mount tests (zero external deps, zero esbuild).
class MiniNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: MiniDocument | null;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  private _text = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }
  get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): MiniNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null;
  }
  get nodeValue(): string { return this._text; }
  set nodeValue(val: string) { this._text = String(val ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8
      ? this._text
      : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(val ?? ""); return; }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new MiniNode(3, "#text", this.ownerDocument, String(val)));
  }
  contains(target: MiniNode | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (i < 0) this.childNodes.push(child);
    else this.childNodes.splice(i, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  value = "";
  type = "";
  name = "";
  tabIndex = 0;
  listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  style: Record<string, unknown> = {
    setProperty() {},
    removeProperty() {},
    getPropertyValue() { return ""; },
  };

  constructor(tagName: string, ownerDocument: MiniDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }
  get className(): string { return this.attributes.get("class") ?? ""; }
  set className(val: string) { this.attributes.set("class", val); }
  get id(): string { return this.attributes.get("id") ?? ""; }
  set id(val: string) { this.attributes.set("id", val); }
  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument?.documentElement || cur === this.ownerDocument?.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement);
  }
  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === "disabled") this.disabled = true;
    if (name === "checked") this.checked = true;
    if (name === "value") this.value = String(val);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = String(val);
    }
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "checked") this.checked = false;
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  getBoundingClientRect() {
    return { top: 20, left: 20, bottom: 52, right: 220, width: 200, height: 32, x: 20, y: 20 };
  }
  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (selector.split(",").some((part) => cur!.matchesSelector(part.trim()))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  matchesSelector(part: string): boolean {
    if (!part) return false;
    if (part.startsWith(".")) return (this.className || "").split(/\s+/).includes(part.slice(1));
    if (part.startsWith("[") && part.endsWith("]")) {
      const inner = part.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq < 0) return this.hasAttribute(inner);
      const k = inner.slice(0, eq);
      const v = inner.slice(eq + 1).replace(/^["']|["']$/g, "");
      return this.getAttribute(k) === v;
    }
    return this.tagName === part.toUpperCase();
  }
  addEventListener(type: string, listener: (...args: unknown[]) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (...args: unknown[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      if (node instanceof MiniElement) {
        if (predicate(node)) out.push(node);
      }
      for (const c of node.childNodes) visit(c);
    };
    visit(this);
    return out;
  }
  querySelectorAll(selector: string): MiniElement[] {
    return this.findAll((el) => selector.split(",").some((p) => el.matchesSelector(p.trim())));
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MiniDocument {
  nodeType = 9;
  defaultView: Record<string, unknown> | null = null;
  documentElement: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag: string): MiniElement { return new MiniElement(tag, this); }
  createElementNS(ns: string, tag: string): MiniElement { return new MiniElement(tag, this, ns); }
  createTextNode(text: string): MiniNode { return new MiniNode(3, "#text", this, text); }
  createComment(text: string): MiniNode { return new MiniNode(8, "#comment", this, text); }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchDocumentEvent(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
  getElementById(id: string): MiniElement | null {
    return this.body.findAll((el) => el.id === id)[0] ?? null;
  }
  querySelectorAll(selector: string): MiniElement[] { return this.body.querySelectorAll(selector); }
  querySelector(selector: string): MiniElement | null { return this.body.querySelector(selector); }
}

function getReactProps(el: MiniElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? (el as unknown as Record<string, Record<string, unknown>>)[key] : undefined;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function withMiniDom<T>(
  run: (env: { document: MiniDocument; container: MiniElement; window: Record<string, unknown> }) => Promise<T>,
): Promise<T> {
  const doc = new MiniDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const win: Record<string, unknown> = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: class HTMLIFrameElement {},
    ShadowRoot: class ShadowRoot {},
    addEventListener(type: string, fn: (e: unknown) => void) {
      let s = winListeners.get(type);
      if (!s) { s = new Set(); winListeners.set(type, s); }
      s.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ overflowY: "visible", overflow: "visible" }),
  };
  doc.defaultView = win;

  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "ShadowRoot",
    "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, { present: boolean; value: unknown }>();
  for (const k of keys) saved.set(k, { present: k in g, value: g[k] });
  g.window = win;
  g.document = doc;
  g.Node = MiniNode;
  g.Element = MiniElement;
  g.HTMLElement = MiniElement;
  g.ShadowRoot = win.ShadowRoot;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;
  g.getComputedStyle = win.getComputedStyle;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    return await run({ document: doc, container, window: win });
  } finally {
    for (const [k, rec] of saved) {
      if (rec.present) g[k] = rec.value;
      else delete g[k];
    }
  }
}

function makeTestBridge(locale: "zh-CN" | "en" = "zh-CN"): UiBridge {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: async () => ({}) as never,
    onEvent: () => () => {},
    getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale }),
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, locale, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules" || ent.name === "dist" || ent.name === "test") continue;
      out.push(...walkSourceFiles(full));
    } else if (
      (ent.name.endsWith(".ts") || ent.name.endsWith(".tsx")) &&
      !ent.name.endsWith(".test.ts") &&
      !ent.name.endsWith(".test.tsx")
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("Wave 0 ai-weaver-ui systemic base fixes", () => {
  it("#64/#67: reconcilePageDraftSync + reconcilePageDraftCommit absorb normalized ~/ paths, preserve concurrent edits, and prune resolved conflicts", async () => {
    const base = { name: "Alpha", desc: "Old desc", entryPath: "~/bin/codex" };
    const draft = { name: "Alpha Local", desc: "Old desc", entryPath: "~/bin/codex" };
    const remoteNonConflict = { name: "Alpha", desc: "Updated remotely", entryPath: "~/bin/codex" };

    const merged = reconcilePageDraftSync({
      draft,
      baseline: base,
      nextServer: remoteNonConflict,
      entityChanged: false,
    });
    assert.deepEqual(merged.draft, { name: "Alpha Local", desc: "Updated remotely", entryPath: "~/bin/codex" });
    assert.equal(merged.dirty, true);
    assert.equal(merged.conflictedKeys, undefined);

    const remoteConflict = { name: "Alpha Remote", desc: "Updated remotely", entryPath: "~/bin/codex" };
    const conflicted = reconcilePageDraftSync({
      draft,
      baseline: base,
      nextServer: remoteConflict,
      entityChanged: false,
    });
    assert.deepEqual(conflicted.draft, { name: "Alpha Local", desc: "Updated remotely", entryPath: "~/bin/codex" });
    assert.deepEqual(conflicted.conflictedKeys, ["name"]);

    // #67: saving `~/bin/codex` when server returns normalized `/Users/me/bin/codex` clears dirty state cleanly
    const committedClean = reconcilePageDraftCommit(
      {
        entityKey: "h-1",
        baseline: { name: "Alpha", entryPath: "/old/codex" },
        draft: { name: "Alpha", entryPath: "~/bin/codex" },
        changeToken: 1,
        conflictedKeys: ["entryPath"],
      },
      { name: "Alpha", entryPath: "/Users/me/bin/codex" },
      "h-1",
      { name: "Alpha", entryPath: "~/bin/codex" },
    );
    assert.equal(deepEqualSlice(committedClean.draft, committedClean.baseline), true);
    assert.deepEqual(committedClean.draft, { name: "Alpha", entryPath: "/Users/me/bin/codex" });
    assert.deepEqual(committedClean.conflictedKeys, []);

    // While preserving a field modified by the user while the save request was in flight
    const committedInFlightEdit = reconcilePageDraftCommit(
      {
        entityKey: "h-1",
        baseline: { name: "Alpha", entryPath: "/old/codex" },
        draft: { name: "Alpha Edited Mid-Save", entryPath: "~/bin/codex" },
        changeToken: 2,
      },
      { name: "Alpha", entryPath: "/Users/me/bin/codex" },
      "h-1",
      { name: "Alpha", entryPath: "~/bin/codex" },
    );
    assert.equal(deepEqualSlice(committedInFlightEdit.draft, committedInFlightEdit.baseline), false);
    assert.deepEqual(committedInFlightEdit.draft, {
      name: "Alpha Edited Mid-Save",
      entryPath: "/Users/me/bin/codex",
    });

    // Real hook + PageSaveBar DOM test: conflictedKeys renders remote-overwrite notice, disarms confirm, and prunes on resolve
    const prevLocale = i18n.get();
    try {
      await withMiniDom(async ({ container }) => {
        let stateApi!: ReturnType<typeof usePageDraftState<{ name: string; desc: string }>>;
        let pushServer!: (next: { name: string; desc: string }) => void;

        function Harness() {
          const [server, setServer] = useState({ name: "Alpha", desc: "Init" });
          pushServer = setServer;
          const pageDraft = usePageDraftState(server, { entityKey: "item-1" });
          stateApi = pageDraft;
          return (
            <UiBridgeProvider bridge={makeTestBridge()} scrollbars="native">
              <SurfaceScopeProvider active={true}>
                <PageSaveBar
                  dirty={pageDraft.dirty}
                  conflictedKeys={pageDraft.conflictedKeys}
                  changeToken={pageDraft.changeToken}
                  confirmBeforeSave={true}
                  onSave={() => {}}
                />
              </SurfaceScopeProvider>
            </UiBridgeProvider>
          );
        }

        i18n.set("zh-CN");
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(createElement(Harness));
            await flushMicrotasks();
          });

          // Make local edit on `name`, then simulate remote conflicting update on `name`
          await act(async () => { stateApi.patchDraft({ name: "Local" }); });
          await act(async () => { pushServer({ name: "Remote", desc: "Init" }); });
          assert.deepEqual(stateApi.conflictedKeys, ["name"]);
          assert.match(container.textContent, /保存将覆盖远端/);

          // Arm two-click save confirmation
          const barEl = container.findAll((el) => el.getAttribute("data-page-save-bar") === "true")[0];
          const saveBtn = container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "page-save")[0];
          assert.ok(barEl && saveBtn);
          await act(async () => { (getReactProps(saveBtn)?.onClick as () => void)(); });
          assert.equal(barEl.getAttribute("data-armed"), "save");

          // Adding a new conflict on another field disarms two-click confirmation
          await act(async () => { pushServer({ name: "Remote", desc: "Remote Desc" }); });
          // Editing `name` back to match remote prunes the conflict key AND disarms confirmation
          await act(async () => { stateApi.patchDraft({ name: "Remote" }); });
          assert.deepEqual(stateApi.conflictedKeys, []);
          assert.equal(barEl.getAttribute("data-armed"), "none");
          assert.doesNotMatch(container.textContent, /保存将覆盖远端/);

          // Verify English conflict notice as well
          await act(async () => {
            i18n.set("en");
            stateApi.patchDraft({ name: "Local EN" });
          });
          await act(async () => { pushServer({ name: "Remote EN", desc: "Init" }); });
          assert.match(container.textContent, /saving will overwrite the remote changes/i);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("U-2: HarnessAccountsPanel enables single-row and pool refresh for managed logged-out accounts while blocking native logged-out/disabled", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    i18n.set("zh-CN");

    const accounts: HarnessAccountSummary[] = [
      {
        id: "acc-managed-stale",
        targetId: "codex-cli",
        label: "Managed Codex",
        isNative: false,
        enabled: true,
        order: 0,
        lastAuthState: "logged-out",
        usedBy: [],
      } as unknown as HarnessAccountSummary,
      {
        id: "acc-native-out",
        targetId: "codex-cli",
        label: "Native Codex",
        isNative: true,
        enabled: true,
        order: 1,
        lastAuthState: "logged-out",
        usedBy: [],
      } as unknown as HarnessAccountSummary,
      {
        id: "acc-disabled",
        targetId: "codex-cli",
        label: "Disabled Codex",
        isNative: false,
        enabled: false,
        order: 2,
        lastAuthState: "logged-in",
        usedBy: [],
      } as unknown as HarnessAccountSummary,
    ];

    const html = renderToStaticMarkup(
      <UiBridgeProvider bridge={makeTestBridge()} scrollbars="native">
        <PaperToastProvider>
          <HarnessAccountsPanel
            harnessId="h-codex"
            targetId="codex-cli"
            targetName="Codex"
            accounts={accounts}
            loading={false}
            onReload={async () => {}}
          />
        </PaperToastProvider>
      </UiBridgeProvider>,
    );
    // Pool refresh-all button must be enabled because acc-managed-stale is eligible
    assert.match(html, /data-action="quota-matrix-refresh-all"/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*data-action="quota-matrix-refresh-all"/);
    // Managed logged-out row exposes an enabled refresh button (native logged-out & disabled rows do not)
    const enabledRefreshButtons = html.match(/<button(?![^>]*disabled="")[^>]*data-action="quota-matrix-refresh-row"/g) ?? [];
    assert.equal(enabledRefreshButtons.length, 1, "exactly 1 enabled row refresh button for managed stale logged-out account");
  });

  it("#67: HarnessDetailPane switches cleanly from selected -> null -> selected without React hook-order errors", async () => {
    const sampleHarness: HarnessEntry = {
      id: "h-codex",
      targetId: "codex-cli",
      name: "Codex",
      label: "Codex",
      entryPath: "/usr/local/bin/codex",
      resolvedEntry: "/usr/local/bin/codex",
      available: true,
      granted: true,
      approvalState: "granted",
      source: "scan",
      usedBy: [],
      args: [],
      tags: [],
      env: {},
    } as unknown as HarnessEntry;

    await withMiniDom(async ({ container }) => {
      const root = createRoot(container as unknown as Element);
      const renderPane = (selected: HarnessEntry | null) => (
        <UiBridgeProvider bridge={makeTestBridge()} scrollbars="native">
          <PaperToastProvider>
            <SurfaceScopeProvider active={true}>
              <HarnessDetailPane
                active={true}
                selected={selected}
                selectedStatus={selected ? { key: "granted", tone: "ok", label: "已信任" } : null}
                adapters={[]}
                issues={[]}
                notice={null}
                busyId={null}
                nativeAssets={null}
                nativeLoading={false}
                nativeBusy={false}
                isMobile={false}
                actionButtons={null}
                onBack={() => {}}
                onApprove={() => {}}
                onSaved={async () => {}}
                onRequestRemove={() => {}}
                onSyncNative={() => {}}
              />
            </SurfaceScopeProvider>
          </PaperToastProvider>
        </UiBridgeProvider>
      );
      try {
        await act(async () => { root.render(renderPane(sampleHarness)); await flushMicrotasks(); });
        await act(async () => { root.render(renderPane(null)); await flushMicrotasks(); });
        await act(async () => { root.render(renderPane(sampleHarness)); await flushMicrotasks(); });
        assert.ok(container.textContent.includes("Codex"));
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("#58: computeSaveBarFocusOverlap and ensureFocusedControlAboveSaveBar scroll container cleanly", () => {
    const activeRect = { top: 730, bottom: 780, left: 40, right: 440, width: 400, height: 50 };
    const barRect = { top: 740, bottom: 796, left: 0, right: 800, width: 800, height: 56 };
    assert.equal(computeSaveBarFocusOverlap(activeRect, barRect, 16), 56);
    assert.equal(
      computeSaveBarFocusOverlap({ top: 650, bottom: 700, left: 40, right: 440, width: 400, height: 50 }, barRect, 16),
      0,
    );

    const g = globalThis as Record<string, unknown>;
    const hadDoc = "document" in g;
    const prevDoc = g.document;
    let scrolledBy = 0;
    const container = {
      scrollHeight: 1200,
      clientHeight: 600,
      scrollTop: 100,
      parentElement: null,
      scrollBy(opts: { top: number }) {
        scrolledBy += opts.top;
        this.scrollTop += opts.top;
      },
    };
    const activeEl = {
      tagName: "INPUT",
      parentElement: container,
      getBoundingClientRect: () => ({ top: 530, bottom: 580, left: 40, right: 440, width: 400, height: 50 }),
    };
    const barEl = {
      contains: () => false,
      getBoundingClientRect: () => ({ top: 540, bottom: 600, left: 0, right: 800, width: 800, height: 60 }),
    };
    g.document = { activeElement: activeEl };
    try {
      const delta = ensureFocusedControlAboveSaveBar(
        barEl as unknown as HTMLElement,
        activeEl as unknown as Element,
        16,
      );
      assert.equal(delta, 56);
      assert.equal(scrolledBy, 56);
    } finally {
      if (hadDoc) g.document = prevDoc;
      else delete g.document;
    }
  });

  it("#53/#72/#82: PageSaveBar pairs each validation issue with locale-aware parentheses and separator", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    const issues = [
      { fieldId: "f-name", label: "Name", message: "Required" },
      { fieldId: "f-lead", label: "Lead", message: "Missing identity" },
    ];

    i18n.set("zh-CN");
    const zhHtml = renderToStaticMarkup(
      createElement(PageSaveBar, {
        mode: "create",
        dirty: true,
        validationIssues: issues,
        onSave: () => {},
      }),
    );
    assert.match(zhHtml, /还需完善：Name（Required）；Lead（Missing identity）/);

    i18n.set("en");
    const enHtml = renderToStaticMarkup(
      createElement(PageSaveBar, {
        mode: "create",
        dirty: true,
        validationIssues: issues,
        onSave: () => {},
      }),
    );
    assert.match(enHtml, /Please complete: Name \(Required\); Lead \(Missing identity\)/);
    assert.doesNotMatch(enHtml, /[（），；]/);
  });

  it("#40/#66: PaperSelect expanded empty state renders localized empty text and zero selectable options", async () => {
    const prev = i18n.get();
    try {
      await withMiniDom(async ({ document, container }) => {
        const root = createRoot(container as unknown as Element);
        try {
          i18n.set("zh-CN");
          await act(async () => {
            root.render(
              createElement(PaperSelect, {
                label: "父级引擎",
                values: [],
                onChange: () => {},
                placeholder: "请选择父级引擎",
                options: [],
              }),
            );
            await flushMicrotasks();
          });
          const trigger = container.findAll((el) => el.tagName === "BUTTON")[0];
          assert.ok(trigger);
          await act(async () => { (getReactProps(trigger)?.onClick as () => void)(); await flushMicrotasks(); });
          const emptyNode = document.body.findAll((el) => el.className.includes("paper-select-empty"))[0];
          assert.ok(emptyNode, "expected expanded empty-state node in popover");
          assert.equal(emptyNode.textContent, "暂无可选项");
          assert.equal(document.body.findAll((el) => el.getAttribute("role") === "option").length, 0);

          await act(async () => {
            i18n.set("en");
            root.render(
              createElement(PaperSelect, {
                label: "Parent engine",
                values: [],
                onChange: () => {},
                placeholder: "Select parent engine",
                options: [],
              }),
            );
            await flushMicrotasks();
          });
          const enEmptyNode = document.body.findAll((el) => el.className.includes("paper-select-empty"))[0];
          assert.equal(enEmptyNode?.textContent, "No options available");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prev);
    }
  });

  it("#44: TokenListInput commits on real container blur (including Tab two-hop via Add button) and Cmd/Ctrl+S before PageSaveBar", async () => {
    await withMiniDom(async ({ document, container }) => {
      let saveTriggered = 0;
      let latestTags: string[] = [];

      function Wrapper() {
        const [tags, setTags] = useState<string[]>([]);
        latestTags = tags;
        return (
          <UiBridgeProvider bridge={makeTestBridge()} scrollbars="native">
            <PaperToastProvider>
              <SurfaceScopeProvider active={true}>
                <div>
                  <TokenListInput values={tags} onChange={setTags} ariaLabel="标签" />
                  <button id="outside-btn" type="button">Outside</button>
                  <PageSaveBar
                    dirty={true}
                    onSave={() => { saveTriggered += 1; }}
                  />
                </div>
              </SurfaceScopeProvider>
            </PaperToastProvider>
          </UiBridgeProvider>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => { root.render(createElement(Wrapper)); await flushMicrotasks(); });

        const tokenRoot = container.findAll((el) => el.className.includes("sp-token-input"))[0];
        const input = tokenRoot.findAll((el) => el.tagName === "INPUT")[0];
        const addBtn = tokenRoot.findAll((el) => el.tagName === "BUTTON")[0];
        const outsideBtn = document.getElementById("outside-btn")!;
        assert.ok(tokenRoot && input && addBtn && outsideBtn);

        // Type "alpha", Tab to internal Add button -> must NOT commit yet
        await act(async () => {
          (getReactProps(input)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "alpha" } });
        });
        await act(async () => {
          (getReactProps(tokenRoot)?.onBlur as (e: { relatedTarget: unknown }) => void)({ relatedTarget: addBtn });
        });
        assert.deepEqual(latestTags, [], "moving focus into internal Add button must not prematurely commit");

        // Tab second hop from Add button to outside -> container onBlur commits "alpha"
        await act(async () => {
          (getReactProps(tokenRoot)?.onBlur as (e: { relatedTarget: unknown }) => void)({ relatedTarget: outsideBtn });
        });
        assert.deepEqual(latestTags, ["alpha"], "Tab two-hop out of TokenListInput commits draft");

        // Type "beta" and press Cmd+S inside input -> commits "beta" and prevents PageSaveBar stale save
        await act(async () => {
          (getReactProps(input)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "beta" } });
        });
        let prevented = false;
        let stopped = false;
        const keyEvent = {
          key: "s",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: false,
          keyCode: 83,
          target: input,
          get defaultPrevented() { return prevented; },
          preventDefault() { prevented = true; },
          stopPropagation() { stopped = true; },
          nativeEvent: { isComposing: false, stopImmediatePropagation() {} },
        };
        await act(async () => {
          (getReactProps(input)?.onKeyDown as (e: unknown) => void)(keyEvent);
          document.dispatchDocumentEvent("keydown", keyEvent);
        });
        assert.equal(prevented, true, "Cmd+S with non-empty tag draft must call preventDefault");
        assert.equal(stopped, true, "Cmd+S with non-empty tag draft must call stopPropagation");
        assert.deepEqual(latestTags, ["alpha", "beta"], "Cmd+S must commit pending tag draft");
        assert.equal(saveTriggered, 0, "PageSaveBar must not save stale values on prevented Cmd+S");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("#19: mixed [auth-error, exhausted] pool reports auth-required consistently in pool view and QuotaInlineBadge; pure exhausted stays exhausted", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    i18n.set("zh-CN");
    const authAccount = {
      id: "acc-auth",
      targetId: "codex-cli",
      label: "Work Account",
      isNative: false,
      enabled: true,
      order: 0,
      lastAuthState: "logged-out",
      usedBy: [],
      quota: {
        scope: "account",
        scopeId: "acc-auth",
        targetId: "codex-cli",
        state: "unknown",
        source: "online-probe",
        checkedAt: new Date().toISOString(),
        errorKind: "auth",
        message: "Token expired",
        windows: [],
      },
    } as unknown as HarnessAccountSummary;
    const exhaustedAccount = {
      id: "acc-exhausted",
      targetId: "codex-cli",
      label: "Backup Account",
      isNative: false,
      enabled: true,
      order: 1,
      lastAuthState: "logged-in",
      usedBy: [],
      quota: {
        scope: "account",
        scopeId: "acc-exhausted",
        targetId: "codex-cli",
        state: "exhausted",
        source: "online-probe",
        checkedAt: new Date().toISOString(),
        windows: [],
      },
    } as unknown as HarnessAccountSummary;

    const mixedPool = buildAccountPoolView("codex-cli", [authAccount, exhaustedAccount]);
    assert.equal(mixedPool.statusKind, "auth-required", "mixed auth + exhausted pool must not be classified as exhausted");
    const mixedBadgeHtml = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "pool",
        items: mixedPool.inlineItems,
        showSourceBadge: true,
        sourceKind: "pool",
      }),
    );
    assert.doesNotMatch(mixedBadgeHtml, /顺序池已耗尽|暂无可用成员/);
    assert.match(mixedBadgeHtml, /凭据异常/);

    const pureExhaustedPool = buildAccountPoolView("codex-cli", [exhaustedAccount]);
    assert.equal(pureExhaustedPool.statusKind, "exhausted");
    const pureBadgeHtml = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "pool",
        items: pureExhaustedPool.inlineItems,
        showSourceBadge: true,
        sourceKind: "pool",
      }),
    );
    assert.match(pureBadgeHtml, /顺序池已耗尽/);
  });

  it("#18: UsageKpiGrid hides $0.00 monthly projection when there is zero usage", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    i18n.set("zh-CN");
    const zeroTotals: UnifiedUsageTotals = {
      requests: 0,
      usageKnownRequests: 0,
      usageUnknownRequests: 0,
      inputTokens: 0,
      freshInputTokens: 0,
      outputTokens: 0,
      visibleOutputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      unpricedRequests: 0,
      cacheHitRate: null,
      errors: 0,
      failoverSaves: 0,
      cacheSavedUsd: null,
      reasoningRatio: null,
      ttftP50Ms: null,
      ttftP95Ms: null,
      durationP50Ms: null,
      durationP95Ms: null,
      avgTps: null,
      medianTps: null,
      errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 },
    };
    const html = renderToStaticMarkup(
      createElement(UsageKpiGrid, {
        perspective: "gateway",
        totals: zeroTotals,
        rows: [] as UnifiedUsageRow[],
        gatewayAvailable: true,
        budgetStatus: {
          config: { specVersion: "1", monthlyUsd: 50 },
          todayUsd: 0,
          todayTokens: 0,
          monthUsd: 0,
          monthTokens: 0,
          dailyBurnUsd: 0,
          dailyBurnTokens: 0,
          projectedMonthUsd: 0,
          projectedMonthTokens: 0,
          dailyUsdRatio: null,
          monthlyUsdRatio: 0,
          dailyTokensRatio: null,
          monthlyTokensRatio: null,
          alertLevel: "none",
        },
      }),
    );
    assert.match(html, /暂无可预测用量/);
    assert.doesNotMatch(html, /预计月度 \$0\.00/);
  });

  it("#22/#61/#75: UsageFilterBar shows real secretary facets & Group/Workspace labels; inverted custom dates disable Refresh and hide table/drawer", async () => {
    const prev = i18n.get();
    try {
      i18n.set("en");
      const barHtml = renderToStaticMarkup(
        createElement(UsageFilterBar, {
          perspective: "global",
          facets: {
            workspaces: [{ workspaceId: "ws-1", workspaceName: "Demo" }],
            secretaries: [{ secretaryId: "sec-1", secretaryName: "Chief Neko" }],
            members: [],
            identities: [],
            accounts: [],
            targets: [],
            models: [],
            gateways: [],
            externalKeys: [],
          },
          values: {
            workspace: "",
            secretary: "",
            member: "",
            identity: "",
            account: "",
            target: "",
            model: "",
          },
          onChange: () => {},
          onClearAll: () => {},
          chips: [],
        }),
      );
      assert.match(barHtml, /All groups &amp; workspaces/);
      assert.match(barHtml, /All secretaries/);

      await withMiniDom(async ({ container }) => {
        let fetchCalls = 0;
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={makeTestBridge("en")} scrollbars="native">
                <UsageDashboard
                  perspective="global"
                  initialRange="custom"
                  dataSource={{
                    fetchSummary: async () => {
                      fetchCalls += 1;
                      return {
                        source: "unified",
                        fromDate: "2026-06-01",
                        toDate: "2026-06-02",
                        gatewayAvailable: true,
                        groupBy: "workspace",
                        totals: {
                          requests: 2, usageKnownRequests: 2, usageUnknownRequests: 0,
                          inputTokens: 100, freshInputTokens: 100, outputTokens: 50, visibleOutputTokens: 50,
                          reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150,
                          estimatedCostUsd: 0.01, unpricedRequests: 0, cacheHitRate: null, errors: 0,
                          failoverSaves: 0, cacheSavedUsd: null, reasoningRatio: null,
                          ttftP50Ms: null, ttftP95Ms: null, durationP50Ms: null, durationP95Ms: null,
                          avgTps: null, medianTps: null,
                          errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 },
                        },
                        rows: [],
                        facets: { workspaces: [], secretaries: [], members: [], identities: [], accounts: [], targets: [], models: [], gateways: [], externalKeys: [] },
                        daily: [],
                      } as unknown as UnifiedUsageSummary;
                    },
                    fetchLedger: async () =>
                      ({ totalMatched: 0, entries: [], series: [], gatewayAvailable: true }) as unknown as UnifiedUsageLedgerResult,
                  }}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks(6);
          });

          const dateInputs = container.findAll(
            (el) => el.tagName === "INPUT" && (el.type === "date" || el.getAttribute("type") === "date"),
          );
          assert.equal(dateInputs.length, 2, "expected start and end date inputs in custom range");
          const callsBeforeInvert = fetchCalls;
          await act(async () => {
            (getReactProps(dateInputs[0]!)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "2026-06-15" } });
            (getReactProps(dateInputs[1]!)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "2026-06-01" } });
            await flushMicrotasks(6);
          });
          assert.equal(fetchCalls, callsBeforeInvert, "inverted custom date range must not fire summary queries");
          assert.match(container.textContent, /start date must be on or before end date/i);
          const refreshBtn = container.findAll(
            (el) => el.tagName === "BUTTON" && /Refresh/i.test(el.textContent),
          )[0];
          assert.ok(refreshBtn, "expected Refresh button");
          assert.equal(refreshBtn.disabled, true, "Refresh button must be disabled for inverted custom dates");
          assert.equal(container.findAll((el) => el.tagName === "TABLE").length, 0, "breakdown table must not render on invalid date range");
          assert.equal(container.findAll((el) => el.getAttribute("role") === "dialog").length, 0, "ledger drawer must stay closed");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prev);
    }
  });

  it("#67/#76: validates absolute harness entry paths and exports isInvalidAvatarUri", () => {
    assert.equal(isAbsoluteHarnessEntryPath("/usr/local/bin/codex"), true);
    assert.equal(isAbsoluteHarnessEntryPath("~/bin/codex"), true);
    assert.equal(isAbsoluteHarnessEntryPath("bin/codex"), false);
    assert.equal(isAbsoluteHarnessEntryPath("./codex"), false);
    assert.ok(validateHarnessEntryPathInput("codex"));
    assert.equal(validateHarnessEntryPathInput("/usr/local/bin/codex"), undefined);

    assert.equal(isInvalidAvatarUri(""), false);
    assert.equal(isInvalidAvatarUri("https://example.com/a.png"), false);
    assert.equal(isInvalidAvatarUri("HTTPS://example.com/a.png"), false);
    assert.equal(isInvalidAvatarUri("avatar://cat.png"), false);
    assert.equal(isInvalidAvatarUri("http://example.com/a.png"), true);
    assert.equal(isInvalidAvatarUri("javascript:alert(1)"), true);
    assert.equal(isInvalidAvatarUri("https://user:pass@example.com/a.png"), true);
    assert.equal(isInvalidAvatarUri("vortex://avatars/cat.png"), true);
  });

  it("#80/#66: IdentityTreeSidebar deduplicates Scan in both split & single-column empty states and follows real batch-refresh eligibility", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    i18n.set("en");

    const baseProps = {
      harnesses: [],
      identities: [],
      accountsById: new Map(),
      gatewaysById: new Map(),
      allTags: [],
      selection: null,
      loading: false,
      loadedOnce: true,
      filter: EMPTY_FILTER_STATE,
      onFilterChange: () => {},
      onSelectBase: () => {},
      onSelectDerived: () => {},
      onCreateDerived: () => {},
      onScanHarness: () => {},
      onRegisterHarness: () => {},
      onOpenMarket: () => {},
      onOpenMatrix: () => {},
      onRefresh: () => {},
      onRefreshAllQuotas: () => {},
      onQuickLaunch: () => {},
    };

    // Split mode empty state: detail pane owns Scan/Register/Market; sidebar toolbar hides all 3
    const splitHtml = renderToStaticMarkup(
      createElement(IdentityTreeSidebar, { ...baseProps, hasEmptyDetailActions: true, canRefreshAllQuotas: false }),
    );
    assert.match(splitHtml, /data-action="new-derived-identity"[^>]*disabled/);
    assert.match(splitHtml, /<button[^>]*disabled=""[^>]*data-action="refresh-all-quotas"/);
    assert.doesNotMatch(splitHtml, /data-action="scan-harness"/);
    assert.doesNotMatch(splitHtml, /data-action="open-identity-market"/);

    // Single-column / narrow empty state: empty state renders primary Scan CTA; toolbar does NOT duplicate Scan
    const narrowHtml = renderToStaticMarkup(
      createElement(IdentityTreeSidebar, { ...baseProps, hasEmptyDetailActions: false, canRefreshAllQuotas: false }),
    );
    assert.doesNotMatch(narrowHtml, /data-action="scan-harness"/, "single-column toolbar must not duplicate Scan button");
    assert.match(narrowHtml, /Scan local engines/i, "single-column empty state provides primary Scan CTA");

    // 0 engines + configured gateway => refresh-all-quotas stays enabled via real batch-refresh eligibility
    const gatewayOnlyHtml = renderToStaticMarkup(
      createElement(IdentityTreeSidebar, {
        ...baseProps,
        hasEmptyDetailActions: true,
        gatewaysById: new Map([["gw-1", { id: "gw-1", name: "OpenRouter", entryKind: "provider" } as never]]),
        canRefreshAllQuotas: true,
      }),
    );
    assert.doesNotMatch(gatewayOnlyHtml, /<button[^>]*disabled=""[^>]*data-action="refresh-all-quotas"/);
  });

  it("#80 (docs/004re P1): HarnessManager 0-engine fallback page keeps a single Scan/Register CTA and removes 'Select a card on the left'", async () => {
    const prev = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        await withMiniDom(async ({ container }) => {
          const bridge: UiBridge = {
            ...makeTestBridge(locale),
            invoke: async <T,>(channel: string) => {
              if (channel === "harnesses.list") return { harnesses: [], adapters: [], issues: [] } as T;
              return {} as T;
            },
          };
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                <UiBridgeProvider bridge={bridge} scrollbars="native">
                  <PaperToastProvider>
                    <SurfaceScopeProvider active={true}>
                      <HarnessManagerPanel active={true} />
                    </SurfaceScopeProvider>
                  </PaperToastProvider>
                </UiBridgeProvider>,
              );
              await flushMicrotasks(8);
            });

            const buttons = container.findAll((el) => el.tagName === "BUTTON");
            const scanBtns = buttons.filter((el) => /扫描|Scan/i.test(el.textContent));
            const registerBtns = buttons.filter((el) => /手动登记|Register/i.test(el.textContent));
            assert.equal(scanBtns.length, 1, `[${locale}] 0-engine HarnessManager must have exactly 1 Scan button`);
            assert.equal(registerBtns.length, 1, `[${locale}] 0-engine HarnessManager must have exactly 1 Register button`);

            const emptyDetail = container.findAll((el) => el.className.includes("sp-harness-empty-detail"))[0];
            assert.ok(emptyDetail, `[${locale}] expected right-pane empty detail`);
            assert.equal(
              emptyDetail.findAll((el) => el.tagName === "BUTTON").length,
              0,
              `[${locale}] right-pane empty detail must not duplicate toolbar Scan/Register buttons`,
            );
            assert.doesNotMatch(
              emptyDetail.textContent,
              /Select a card on the left|点击左侧卡片/i,
              `[${locale}] 0-engine empty detail must not instruct user to select a card on the left`,
            );
            if (locale === "zh-CN") {
              assert.match(emptyDetail.textContent, /点击左上角「扫描本机」/);
            } else {
              assert.match(emptyDetail.textContent, /Use Scan in the top-left toolbar/i);
              assert.doesNotMatch(emptyDetail.textContent, /[\u4e00-\u9fff]/);
            }
          } finally {
            await act(async () => { root.unmount(); });
          }
        });
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("#27/#31/#49/#51/#65/#67/#70/#76/#77/#81: formatVortexError translates all detail codes, strict conflicts, and caller fieldLabels", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    const cases: Array<[string, Record<string, unknown>, RegExp, RegExp]> = [
      [DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, { reason: "parent_not_writable" }, /无写入权限/, /not writable/i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "invalid_url" }, /https:\/\//, /https:\/\//i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "credentials" }, /凭据/, /credentials/i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "query_or_fragment" }, /查询参数/, /query parameters/i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "private_host" }, /本机|内网/, /localhost|private/i],
      [DETAIL_CODES.HARNESS_ENTRY_RELATIVE, {}, /绝对路径/, /absolute path/i],
      [DETAIL_CODES.HARNESS_ENTRY_NOT_FOUND, {}, /未找到该路径对应的引擎程序/, /No AI engine executable was found/i],
      [DETAIL_CODES.SKILL_MISSING_ENTRYPOINT, {}, /SKILL\.md/, /SKILL\.md/],
      [DETAIL_CODES.EXPORT_DEST_EXISTS, { conflicts: ["a.txt", "b.txt"] }, /a\.txt、b\.txt/, /a\.txt, b\.txt/],
      [DETAIL_CODES.MCP_COMMAND_NOT_FOUND, { command: "uvx" }, /uvx/, /uvx/],
      [DETAIL_CODES.MCP_PREVIEW_INVALID_COMMAND, {}, /启动命令/, /MCP command/i],
      [DETAIL_CODES.PUBLISHER_RESERVED_PREFIX, {}, /hikoo\.\*/, /hikoo\.\*/],
      [DETAIL_CODES.PUBLISHER_INVALID_PEM, {}, /BEGIN PUBLIC KEY/, /BEGIN PUBLIC KEY/],
      [DETAIL_CODES.INVALID_AVATAR_URI, {}, /头像地址格式无效/, /Invalid avatar URI/i],
      [
        DETAIL_CODES.INVALID_PROXY_ROUTE_PATTERN,
        { pattern: "bad.host/path", ruleName: "OpenAI" },
        /OpenAI.*bad\.host\/path/,
        /OpenAI.*bad\.host\/path/,
      ],
    ];
    for (const [code, extra, zhRe, enRe] of cases) {
      i18n.set("zh-CN");
      assert.match(formatVortexError(invalidArgument("raw", { code, ...extra })), zhRe, `zh failed for ${code}`);
      i18n.set("en");
      assert.match(formatVortexError(invalidArgument("raw", { code, ...extra })), enRe, `en failed for ${code}`);
    }

    // Strict contract: non-contract alias `entries` must not be read by EXPORT_DEST_EXISTS
    i18n.set("en");
    const aliasOnly = formatVortexError(
      invalidArgument("raw", { code: DETAIL_CODES.EXPORT_DEST_EXISTS, entries: ["ignored.txt"] }),
    );
    assert.doesNotMatch(aliasOnly, /ignored\.txt/);

    // Caller-supplied fieldLabels map downstream field paths without hardcoding them in errors.ts
    i18n.set("zh-CN");
    const issueErr = invalidArgument("Invalid", {
      issues: [{ path: ["progress", "title"], message: "must be a single line of at most 160 characters" }],
    });
    assert.match(formatVortexError(issueErr), /progress\.title: 单行内容不能超过 160 个字符/);
    assert.match(
      formatVortexError(issueErr, undefined, { fieldLabels: { "progress.title": "进展主题" } }),
      /进展主题: 单行内容不能超过 160 个字符/,
    );

    const mcpNotFound = formatVortexError(failedPrecondition("not found", { code: DETAIL_CODES.MCP_COMMAND_NOT_FOUND }));
    assert.match(mcpNotFound, /HN-1127/);
  });

  it("#17/#53/#72/#79: real fs static i18n guard catches missing tr() keys, Han in EN, and legacy brand terms", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    const legacyTerms = /(?:万径通|AI之手|友AI之馆|命途|AI的回响|忆庭|Path of AI|Library of AI|Gate of AI|Hand of AI|Echoes of AI)/;
    const hanRe = /[\u4e00-\u9fff]/;

    const toText = (val: LocalizedMessageValue | undefined): string =>
      typeof val === "string" ? val : JSON.stringify(val ?? "");

    for (const [bundleName, bundle] of [
      ["DEFAULT_MESSAGES", DEFAULT_MESSAGES],
      ["CASCADING_MODEL_MESSAGES", CASCADING_MODEL_MESSAGES],
    ] as const) {
      for (const [key, entry] of Object.entries(bundle)) {
        const zhVal = toText(entry["zh-CN"]);
        const enVal = toText(entry.en);
        assert.doesNotMatch(zhVal, legacyTerms, `${bundleName}[${key}]["zh-CN"] must not contain legacy names`);
        assert.doesNotMatch(enVal, legacyTerms, `${bundleName}[${key}]["en"] must not contain legacy names`);
        assert.doesNotMatch(enVal, hanRe, `${bundleName}[${key}]["en"] must not contain Chinese characters`);
      }
    }

    // fs scan: every literal tr("shared.*") call across ai-weaver-ui/src must exist in DEFAULT_MESSAGES
    const missingKeys: string[] = [];
    for (const file of walkSourceFiles(join(pkgRoot, "src"))) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(/\btr\(\s*["'](shared\.[A-Za-z0-9_.-]+)["']/g)) {
        const key = match[1]!;
        if (!Object.hasOwn(DEFAULT_MESSAGES, key)) {
          missingKeys.push(`${file.slice(pkgRoot.length + 1)} -> ${key}`);
        }
      }
    }
    assert.deepEqual(missingKeys, [], `Unregistered tr() keys found in ai-weaver-ui: ${missingKeys.join(", ")}`);

    // Verify EN rendering of all 4 account-auth refresh fallback reasons has zero Chinese characters
    i18n.set("en");
    for (const sample of [
      { state: "unknown" as const, supported: true, reason: "HARNESS_UNAVAILABLE", targetId: "codex-cli" },
      { state: "unsupported" as const, supported: false, reason: "IDENTITY_LOGIN_UNSUPPORTED", targetId: "codex-cli" },
      { state: "unknown" as const, supported: true, reason: "HARNESS_UNCONFIRMED", targetId: "codex-cli" },
      { state: "unknown" as const, supported: true, targetId: "codex-cli" },
    ]) {
      const formatted = formatAccountStatusRefresh(sample);
      assert.doesNotMatch(formatted.text, hanRe, `EN formatAccountStatusRefresh leaked Chinese: ${formatted.text}`);
    }

    // Legacy brand scan on errors.ts, historian.ts, and host-text.ts
    for (const relPath of [
      join(pkgRoot, "src", "react", "errors.ts"),
      join(repoRoot, "packages", "ai-tide-core", "src", "historian.ts"),
      join(repoRoot, "packages", "ai-throne-runtime", "src", "host-text.ts"),
    ]) {
      const stripped = readFileSync(relPath, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      assert.doesNotMatch(stripped, legacyTerms, `${relPath} must not contain legacy brand names`);
    }

    // #57 form.css direct child selector guard
    const formCss = readFileSync(join(pkgRoot, "styles", "form.css"), "utf8");
    assert.match(formCss, /\.sp-field\.is-required\s*>\s*\.sp-field-label::after/);
    assert.doesNotMatch(formCss, /\.sp-field\.is-required\s+\.sp-field-label::after/);
  });
});
