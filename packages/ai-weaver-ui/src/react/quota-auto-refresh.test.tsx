import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  QUOTA_AUTO_REFRESH_OFFLINE_MS,
  QUOTA_AUTO_REFRESH_ONLINE_MS,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider, useUiPreferences } from "./bridge.js";
import {
  createAutoQuotaScheduler,
  isFreshValidQuotaSnapshot,
  isSnapshotAutoRefreshSkippable,
  resolveAutoRefreshResetsAt,
  resolveHarnessAutoRefreshTier,
  type AutoQuotaRefreshTarget,
} from "./quota-components/auto-refresh-scheduler.js";
import {
  selectBatchRefreshQuotaScopes,
  useIdentityWorkbenchController,
} from "./identity-workbench/use-identity-workbench.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import { QuotaMetricGrid } from "./quota-components/QuotaMetricGrid.js";
import { PaperToastProvider } from "./paper-toast.js";
import {
  createQuotaOverlayTracker,
  MIN_REFRESH_SPIN_MS,
  QuotaRefreshButton,
  recordQuotaOverlay,
  REFRESH_FEEDBACK_HOLD_MS,
} from "./quota-display.js";
import { getUsagePerspectiveConfig } from "./usage/usage-options.js";
import { useAutoQuotaRefresh } from "./quota-components/use-auto-quota-refresh.js";
import { QuotaAutoRefreshSettingRow, StandaloneSettingsPanel } from "./standalone-settings.js";

interface ScheduledTimer {
  id: number;
  atMs: number;
  fn: () => void;
}

class FakeClock {
  nowMs: number;
  private nextId = 1;
  private timers = new Map<number, ScheduledTimer>();

  constructor(startMs = Date.parse("2026-12-16T00:00:00.000Z")) {
    this.nowMs = startMs;
  }

  now = (): number => this.nowMs;

  setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.timers.set(id, { id, atMs: this.nowMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimer = (handle: ReturnType<typeof setTimeout>): void => {
    this.timers.delete(handle as unknown as number);
  };

  get activeTimerCount(): number {
    return this.timers.size;
  }

  nextDueDelayMs(): number | null {
    let earliest = Infinity;
    for (const timer of this.timers.values()) {
      if (timer.atMs < earliest) earliest = timer.atMs;
    }
    return Number.isFinite(earliest) ? earliest - this.nowMs : null;
  }

  async advanceBy(ms: number): Promise<void> {
    const targetMs = this.nowMs + ms;
    while (true) {
      let next: ScheduledTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.atMs <= targetMs && (!next || timer.atMs < next.atMs || (timer.atMs === next.atMs && timer.id < next.id))) {
          next = timer;
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.nowMs = Math.max(this.nowMs, next.atMs);
      next.fn();
      await flushMicrotasks();
    }
    this.nowMs = targetMs;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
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
  checked = false;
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
  get type(): string { return this.attributes.get("type") ?? ""; }
  set type(val: string) { this.attributes.set("type", String(val ?? "")); }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === "disabled") this.disabled = true;
    if (name === "checked") this.checked = true;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "checked") this.checked = false;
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
  hidden = false;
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
  querySelectorAll(): FakeElement[] { return []; }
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
}

function reactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) ?? {} : {};
}

function toggleCheckbox(el: FakeElement, nextChecked: boolean): void {
  el.checked = nextChecked;
  const props = reactProps(el);
  if (typeof props.onChange === "function") {
    (props.onChange as (event: unknown) => void)({ target: el, currentTarget: el });
    return;
  }
  el.dispatchEvent({ type: "change", target: el });
}

async function withFakeDom(fn: (ctx: { doc: FakeDocument; container: FakeElement }) => Promise<void>): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Node: g.Node,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLButtonElement: g.HTMLButtonElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument();
  const win = {
    document: doc,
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
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  g.window = win;
  g.document = doc;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeInputElement;
  g.HTMLButtonElement = FakeButtonElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  try {
    await fn({ doc, container });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  }
}

describe("auto-refresh scheduler helpers", () => {
  it("resolves harness auto-refresh tier cleanly from adapter metadata", () => {
    assert.equal(resolveHarnessAutoRefreshTier(null), null);
    assert.equal(resolveHarnessAutoRefreshTier(undefined), null);
    assert.equal(resolveHarnessAutoRefreshTier({}), null);
    assert.equal(resolveHarnessAutoRefreshTier({ supportsOfflineQuota: false, quotaMode: "offline" }), null);
    assert.equal(resolveHarnessAutoRefreshTier({ supportsOfflineQuota: true, quotaMode: "offline" }), "offline");
    assert.equal(resolveHarnessAutoRefreshTier({ supportsOfflineQuota: true, quotaMode: "manual-online" }), "online");
    assert.equal(resolveHarnessAutoRefreshTier({ capabilities: { quotaMode: "manual-online" } }), "online");
    assert.equal(resolveHarnessAutoRefreshTier({ capabilities: { quotaMode: "offline" } }), "offline");
    assert.equal(resolveHarnessAutoRefreshTier({ supportsOfflineQuota: true }), "offline");
  });

  it("identifies skippable snapshots and earliest post-observation resetsAt", () => {
    assert.equal(isSnapshotAutoRefreshSkippable(null), false);
    assert.equal(isSnapshotAutoRefreshSkippable({ state: "ok" }), false);
    assert.equal(isSnapshotAutoRefreshSkippable({ state: "rate_limited" }), false);
    assert.equal(isSnapshotAutoRefreshSkippable({ state: "unsupported" }), true);
    assert.equal(isSnapshotAutoRefreshSkippable({ state: "error", errorKind: "auth" }), true);
    assert.equal(isSnapshotAutoRefreshSkippable({ state: "error", errorKind: "retired" }), true);

    assert.equal(
      resolveAutoRefreshResetsAt({
        state: "exhausted",
        checkedAt: "2026-12-16T00:00:00.000Z",
        resetsAt: "2026-12-16T00:02:00.000Z",
      }),
      "2026-12-16T00:02:00.000Z",
    );
    assert.equal(
      resolveAutoRefreshResetsAt({
        state: "rate_limited",
        checkedAt: "2026-12-16T00:00:00.000Z",
        resetsAt: "2026-12-16T00:01:30.000Z",
      }),
      "2026-12-16T00:01:30.000Z",
    );
    assert.equal(
      resolveAutoRefreshResetsAt({
        state: "exhausted",
        checkedAt: "2026-12-16T00:02:00.000Z",
        resetsAt: "2026-12-16T00:01:00.000Z",
      }),
      null,
    );
    assert.equal(
      resolveAutoRefreshResetsAt({
        state: "ok",
        source: "adapter-query",
        checkedAt: "2026-12-16T00:00:00.000Z",
        windows: [
          { key: "7d", usedPercent: 100, resetsAt: "2026-12-17T00:00:00.000Z" },
          { key: "5h", usedPercent: 100, resetsAt: "2026-12-16T01:00:00.000Z" },
        ],
      }),
      "2026-12-16T01:00:00.000Z",
    );
    assert.equal(
      resolveAutoRefreshResetsAt({
        state: "unsupported",
        checkedAt: "2026-12-16T00:00:00.000Z",
        resetsAt: "2026-12-16T00:05:00.000Z",
      }),
      null,
    );
  });

  it("validates fresh manual quota snapshots, enforces monotonic recordQuotaOverlay, and exposes global provider usage groupBy", () => {
    const t0 = "2026-12-16T00:00:00.000Z";
    const t1 = "2026-12-16T00:01:00.000Z";
    assert.equal(isFreshValidQuotaSnapshot(null, t0), false);
    assert.equal(isFreshValidQuotaSnapshot({ state: "ok", checkedAt: t0 }, t0), false, "same checkedAt fallback is not fresh");
    assert.equal(isFreshValidQuotaSnapshot({ state: "ok", checkedAt: t1, stale: true }, t0), false);
    assert.equal(isFreshValidQuotaSnapshot({ state: "unknown", checkedAt: t1, errorKind: "transient" }, t0), false);
    assert.equal(isFreshValidQuotaSnapshot({ state: "unsupported", checkedAt: t1 }, t0), false);
    assert.equal(isFreshValidQuotaSnapshot({ state: "ok", checkedAt: t1 }, t0), true);
    assert.equal(isFreshValidQuotaSnapshot({ state: "ok", checkedAt: t0 }, null), true);

    const tracker = createQuotaOverlayTracker();
    const newer = {
      scope: "account" as const,
      scopeId: "acc-1",
      state: "ok" as const,
      remaining: 90,
      source: "adapter-query" as const,
      checkedAt: t1,
    };
    const older = {
      scope: "account" as const,
      scopeId: "acc-1",
      state: "low" as const,
      remaining: 15,
      source: "adapter-query" as const,
      checkedAt: t0,
    };
    assert.equal(recordQuotaOverlay(tracker, "account", "acc-1", newer), true);
    assert.equal(recordQuotaOverlay(tracker, "account", "acc-1", older), false, "older response must not overwrite newer snapshot");
    assert.equal(tracker.entries.get("account:acc-1")?.snapshot?.remaining, 90);
    assert.equal(recordQuotaOverlay(tracker, "account", "acc-1", null), true, "explicit null clear still succeeds");
    assert.equal(tracker.entries.get("account:acc-1")?.snapshot, null);

    assert.equal(getUsagePerspectiveConfig("global").groupByOptions.includes("provider"), true);

    // M6/M9 + U-2: manual batch refresh includes enabled managed accounts even when cached lastAuthState is logged-out,
    // while keeping disabled & native logged-out accounts excluded; auto mode keeps strict logged-out filtering.
    const batchInputs = {
      gateways: [
        { id: "gw-ok", entryKind: "provider" as const },
        { id: "gw-ext", entryKind: "external" as const },
        { id: "gw-grp", entryKind: "group" as const },
      ],
      accounts: [
        { id: "acc-mode-only", targetId: "codex-cli", enabled: true, lastAuthState: "logged-in" as const },
        { id: "acc-cap-fallback", targetId: "gemini-cli", enabled: true, lastAuthState: "logged-in" as const },
        { id: "acc-disabled", targetId: "codex-cli", enabled: false, lastAuthState: "logged-in" as const },
        { id: "acc-managed-stale-logged-out", targetId: "codex-cli", enabled: true, lastAuthState: "logged-out" as const },
        { id: "acc-native-logged-out", targetId: "codex-cli", enabled: true, isNative: true as const, lastAuthState: "logged-out" as const },
      ],
      harnesses: [
        { id: "h-codex", targetId: "codex-cli", available: true },
        { id: "h-gemini", targetId: "gemini-cli", available: true },
        { id: "h-offline", targetId: "codex-cli", available: false },
      ],
      gatewayQuotasById: new Map(),
      harnessQuotasById: new Map(),
      adaptersByTarget: new Map([
        ["codex-cli", { capabilities: { quotaMode: "offline" as const } }],
      ]),
      adapterCapabilities: {
        "gemini-cli": { quotaMode: "manual-online" as const, supportsOfflineQuota: true },
      },
    };
    assert.deepEqual(selectBatchRefreshQuotaScopes({ ...batchInputs, mode: "manual" }), {
      gatewayIds: ["gw-ok"],
      accountIds: ["acc-mode-only", "acc-cap-fallback", "acc-managed-stale-logged-out"],
      harnessIds: ["h-codex", "h-gemini"],
    });
    assert.deepEqual(selectBatchRefreshQuotaScopes({ ...batchInputs, mode: "auto" }), {
      gatewayIds: ["gw-ok"],
      accountIds: ["acc-mode-only", "acc-cap-fallback"],
      harnessIds: ["h-codex", "h-gemini"],
    });
  });
});

describe("createAutoQuotaScheduler", () => {
  it("supports two-tier cadence, cache-instant fresh delay, and immediate async stale refresh", async () => {
    const clock = new FakeClock(Date.parse("2026-12-16T00:05:00.000Z"));
    const calls: Array<{ key: string; at: number }> = [];
    const scheduler = createAutoQuotaScheduler({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const freshOfflineCheckedAt = new Date(clock.nowMs - 10_000).toISOString();
    const freshOnlineCheckedAt = new Date(clock.nowMs - 60_000).toISOString();
    const targets: AutoQuotaRefreshTarget[] = [
      {
        key: "account:fresh-offline",
        tier: "offline",
        checkedAt: freshOfflineCheckedAt,
        refresh: async () => {
          calls.push({ key: "account:fresh-offline", at: clock.nowMs });
          return new Date(clock.nowMs).toISOString();
        },
      },
      {
        key: "gateway:fresh-online",
        tier: "online",
        checkedAt: freshOnlineCheckedAt,
        refresh: async () => {
          calls.push({ key: "gateway:fresh-online", at: clock.nowMs });
          return new Date(clock.nowMs).toISOString();
        },
      },
      {
        key: "account:uncached",
        tier: "offline",
        checkedAt: null,
        refresh: async () => {
          calls.push({ key: "account:uncached", at: clock.nowMs });
          return new Date(clock.nowMs).toISOString();
        },
      },
    ];

    scheduler.setTargets(targets);
    assert.equal(clock.activeTimerCount, 0, "inactive scheduler keeps zero timers");

    scheduler.setActive(true);
    assert.equal(calls.length, 0, "first paint does not refresh synchronously");
    assert.equal(clock.activeTimerCount, 1, "single timer scheduled");

    await clock.advanceBy(0);
    assert.deepEqual(calls.map((c) => c.key), ["account:uncached"]);
    assert.equal(clock.activeTimerCount, 1);
    assert.equal(clock.nextDueDelayMs(), QUOTA_AUTO_REFRESH_OFFLINE_MS - 10_000);

    await clock.advanceBy(QUOTA_AUTO_REFRESH_OFFLINE_MS - 10_000);
    assert.deepEqual(calls.map((c) => c.key), ["account:uncached", "account:fresh-offline"]);

    // Advance 10s more: account:uncached hits its 60s cadence; gateway:fresh-online still waits until 300s - 60s = 240s.
    await clock.advanceBy(10_000);
    assert.deepEqual(calls.map((c) => c.key), ["account:uncached", "account:fresh-offline", "account:uncached"]);

    // Advance 180s more (total 240s elapsed): gateway:fresh-online hits 5m cadence.
    await clock.advanceBy(QUOTA_AUTO_REFRESH_ONLINE_MS - 60_000 - 60_000);
    assert.ok(calls.some((c) => c.key === "gateway:fresh-online"), "online target refreshed on 5m tier");

    scheduler.dispose();
    assert.equal(clock.activeTimerCount, 0);
  });

  it("pauses with zero timers when inactive, refreshes stale targets immediately on return, and preserves fresh countdown", async () => {
    const clock = new FakeClock(Date.parse("2026-12-16T01:00:00.000Z"));
    const calls: string[] = [];
    const scheduler = createAutoQuotaScheduler({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setTargets([
      {
        key: "account:offline-1",
        tier: "offline",
        checkedAt: new Date(clock.nowMs).toISOString(),
        refresh: async () => {
          calls.push("offline-1");
          return new Date(clock.nowMs).toISOString();
        },
      },
      {
        key: "gateway:online-1",
        tier: "online",
        checkedAt: new Date(clock.nowMs).toISOString(),
        refresh: async () => {
          calls.push("online-1");
          return new Date(clock.nowMs).toISOString();
        },
      },
    ]);
    scheduler.setActive(true);
    assert.equal(clock.activeTimerCount, 1);

    // Go inactive (tab/window hidden)
    scheduler.setActive(false);
    assert.equal(clock.activeTimerCount, 0, "hidden state clears timer completely");

    // 90s pass in background: offline (60s) becomes stale; online (300s) still has 210s left
    await clock.advanceBy(90_000);
    assert.deepEqual(calls, [], "zero requests while inactive");

    // Return to foreground
    scheduler.setActive(true);
    await clock.advanceBy(0);
    assert.deepEqual(calls, ["offline-1"], "stale target catches up immediately on return");
    assert.equal(clock.activeTimerCount, 1);
    assert.equal(clock.nextDueDelayMs(), 60_000, "next due is offline-1 in 60s (online-1 still 210s away)");

    scheduler.dispose();
  });

  it("catches errors silently with exponential backoff and lets markRefreshed reset cadence and backoff", async () => {
    const clock = new FakeClock(Date.parse("2026-12-16T02:00:00.000Z"));
    let shouldFail = true;
    let calls = 0;
    const scheduler = createAutoQuotaScheduler({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      intervalsMs: { offline: 10_000 },
    });

    scheduler.setTargets([
      {
        key: "account:flaky",
        tier: "offline",
        checkedAt: null,
        refresh: async () => {
          calls += 1;
          if (shouldFail) throw new Error("network down");
          return new Date(clock.nowMs).toISOString();
        },
      },
    ]);
    scheduler.setActive(true);

    // First failure -> 60s backoff
    await clock.advanceBy(0);
    assert.equal(calls, 1);
    assert.equal(clock.nextDueDelayMs(), 60_000);

    // Second failure at +60s -> 120s backoff
    await clock.advanceBy(60_000);
    assert.equal(calls, 2);
    assert.equal(clock.nextDueDelayMs(), 120_000);

    // Manual refresh clears backoff & resets timer to normal 10s interval
    shouldFail = false;
    scheduler.markRefreshed("account:flaky");
    assert.equal(clock.nextDueDelayMs(), 10_000);

    await clock.advanceBy(10_000);
    assert.equal(calls, 3);
    assert.equal(clock.nextDueDelayMs(), 10_000);

    scheduler.dispose();
  });

  it("enforces maxConcurrency, single-flight dedupe, and wakes at resetsAt", async () => {
    const clock = new FakeClock(Date.parse("2026-12-16T03:00:00.000Z"));
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const scheduler = createAutoQuotaScheduler({
      maxConcurrency: 2,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const mkTarget = (key: string): AutoQuotaRefreshTarget => ({
      key,
      tier: "online",
      checkedAt: null,
      refresh: () =>
        new Promise<string>((resolve) => {
          started.push(key);
          resolvers.set(key, () => resolve(new Date(clock.nowMs).toISOString()));
        }),
    });

    scheduler.setTargets([
      mkTarget("k1"),
      mkTarget("k1"), // duplicate key must be deduped
      mkTarget("k2"),
      mkTarget("k3"),
      {
        key: "k-reset",
        tier: "online",
        checkedAt: new Date(clock.nowMs).toISOString(),
        resetsAt: new Date(clock.nowMs + 25_000).toISOString(),
        refresh: async () => {
          started.push("k-reset");
          return new Date(clock.nowMs).toISOString();
        },
      },
    ]);
    scheduler.setActive(true);

    await clock.advanceBy(0);
    assert.deepEqual(started, ["k1", "k2"]);
    assert.equal(clock.activeTimerCount, 0, "no timer while concurrency slots are full");

    resolvers.get("k1")!();
    await flushMicrotasks();
    await clock.advanceBy(0);
    assert.deepEqual(started, ["k1", "k2", "k3"]);

    resolvers.get("k2")!();
    resolvers.get("k3")!();
    await flushMicrotasks();
    assert.equal(clock.nextDueDelayMs(), 25_000, "schedules early wakeup at resetsAt");

    await clock.advanceBy(25_000);
    assert.deepEqual(started, ["k1", "k2", "k3", "k-reset"]);

    scheduler.dispose();
  });
});

describe("useAutoQuotaRefresh, preferencesReady, and QuotaAutoRefreshSettingRow", () => {
  it("gates polling on preferencesReady, dual visibility (document.hidden + shell.visibility), and quotaAutoRefresh toggle", async () => {
    await withFakeDom(async ({ doc, container }) => {
      const clock = new FakeClock(Date.parse("2026-12-16T04:00:00.000Z"));
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const origDateNow = Date.now;
      (globalThis as unknown as Record<string, unknown>).setTimeout = clock.setTimer;
      (globalThis as unknown as Record<string, unknown>).clearTimeout = clock.clearTimer;
      Date.now = clock.now;

      let resolvePrefs!: (prefs: UiPreferences) => void;
      const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
      const prefListeners = new Set<(prefs: UiPreferences) => void>();
      let currentPrefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, quotaAutoRefresh: true };

      const bridge: UiBridge = {
        nodeId: "local",
        platform: "darwin",
        invoke: async <T,>() => ({}) as T,
        onEvent(name, handler) {
          let set = eventListeners.get(name);
          if (!set) {
            set = new Set();
            eventListeners.set(name, set);
          }
          set.add(handler);
          return () => set?.delete(handler);
        },
        getPreferences: () => new Promise<UiPreferences>((resolve) => { resolvePrefs = resolve; }),
        setPreferences: async (patch) => {
          currentPrefs = { ...currentPrefs, ...patch };
          for (const cb of prefListeners) cb(currentPrefs);
          return currentPrefs;
        },
        onPreferencesChange(handler) {
          prefListeners.add(handler);
          return () => prefListeners.delete(handler);
        },
        openExternal: async () => undefined,
      };

      const refreshes: number[] = [];
      let latestReady = false;
      const targetCheckedAt = new Date(clock.nowMs - 120_000).toISOString();

      function Harness() {
        const { preferencesReady } = useUiPreferences();
        latestReady = preferencesReady;
        useAutoQuotaRefresh({
          active: true,
          targets: [
            {
              key: "account:a1",
              tier: "offline",
              checkedAt: targetCheckedAt,
              refresh: async () => {
                refreshes.push(clock.nowMs);
                return new Date(clock.nowMs).toISOString();
              },
            },
          ],
        });
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <Harness />
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });

        // While getPreferences() is still pending, preferencesReady is false -> zero requests / zero timers.
        assert.equal(latestReady, false);
        await clock.advanceBy(1_000);
        assert.equal(refreshes.length, 0);

        // Resolve preferences with quotaAutoRefresh: false -> still zero requests.
        currentPrefs = { ...DEFAULT_UI_PREFERENCES, quotaAutoRefresh: false };
        await act(async () => {
          resolvePrefs(currentPrefs);
          await flushMicrotasks();
        });
        assert.equal(latestReady, true);
        await clock.advanceBy(120_000);
        assert.equal(refreshes.length, 0, "disabled switch prevents any automatic refresh");

        // Enable switch -> stale target catches up immediately.
        await act(async () => {
          await bridge.setPreferences({ quotaAutoRefresh: true });
          await flushMicrotasks();
        });
        await clock.advanceBy(0);
        assert.equal(refreshes.length, 1);

        // Hide via document.hidden -> pauses completely.
        await act(async () => {
          doc.hidden = true;
          doc.dispatchEvent({ type: "visibilitychange" });
          await flushMicrotasks();
        });
        await clock.advanceBy(120_000);
        assert.equal(refreshes.length, 1, "document.hidden pauses polling");

        // Show via document.hidden = false -> stale target refreshes immediately.
        await act(async () => {
          doc.hidden = false;
          doc.dispatchEvent({ type: "visibilitychange" });
          await flushMicrotasks();
        });
        await clock.advanceBy(0);
        assert.equal(refreshes.length, 2);

        // Hide via Electron shell.visibility -> pauses completely.
        await act(async () => {
          for (const cb of eventListeners.get("shell.visibility") ?? []) cb({ visible: false });
          await flushMicrotasks();
        });
        await clock.advanceBy(120_000);
        assert.equal(refreshes.length, 2, "shell.visibility hidden pauses polling");

        // Restore via Electron shell.visibility -> stale target refreshes immediately.
        await act(async () => {
          for (const cb of eventListeners.get("shell.visibility") ?? []) cb({ visible: true });
          await flushMicrotasks();
        });
        await clock.advanceBy(0);
        assert.equal(refreshes.length, 3);
      } finally {
        await act(async () => { root.unmount(); });
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
        Date.now = origDateNow;
      }
    });
  });

  it("sets preferencesReady true immediately when bridge is absent and defaults quotaAutoRefresh to true", async () => {
    await withFakeDom(async ({ container }) => {
      let observedReady = false;
      let observedAuto: boolean | undefined;

      function Probe() {
        const { preferences, preferencesReady } = useUiPreferences();
        observedReady = preferencesReady;
        observedAuto = preferences.quotaAutoRefresh;
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={null} scrollbars="native">
              <Probe />
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });
        assert.equal(observedReady, true);
        assert.equal(observedAuto, true);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("recovers preferencesReady when getPreferences rejects and honors initial dataset.spViewHidden", async () => {
    await withFakeDom(async ({ doc, container }) => {
      const clock = new FakeClock(Date.parse("2026-12-16T05:00:00.000Z"));
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const origDateNow = Date.now;
      (globalThis as unknown as Record<string, unknown>).setTimeout = clock.setTimer;
      (globalThis as unknown as Record<string, unknown>).clearTimeout = clock.clearTimer;
      Date.now = clock.now;

      doc.documentElement.dataset.spViewHidden = "true";
      const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
      const bridge: UiBridge = {
        nodeId: "local",
        platform: "darwin",
        invoke: async <T,>() => ({}) as T,
        onEvent(name, handler) {
          let set = eventListeners.get(name);
          if (!set) {
            set = new Set();
            eventListeners.set(name, set);
          }
          set.add(handler);
          return () => set?.delete(handler);
        },
        getPreferences: async () => { throw new Error("bridge offline"); },
        setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
        onPreferencesChange: () => () => undefined,
        openExternal: async () => undefined,
      };

      let observedReady = false;
      let calls = 0;

      function Probe() {
        observedReady = useUiPreferences().preferencesReady;
        useAutoQuotaRefresh({
          active: true,
          targets: [
            {
              key: "harness:codex",
              tier: "offline",
              checkedAt: null,
              refresh: async () => {
                calls += 1;
                return new Date(clock.nowMs).toISOString();
              },
            },
          ],
        });
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <Probe />
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });
        assert.equal(observedReady, true, "preferencesReady flips true even if getPreferences rejects");
        await clock.advanceBy(120_000);
        assert.equal(calls, 0, "initial dataset.spViewHidden='true' prevents polling");

        await act(async () => {
          for (const cb of eventListeners.get("shell.visibility") ?? []) cb({ visible: true });
          await flushMicrotasks();
        });
        await clock.advanceBy(0);
        assert.equal(calls, 1, "shell.visibility visible=true resumes polling");
      } finally {
        await act(async () => { root.unmount(); });
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
        Date.now = origDateNow;
      }
    });
  });

  it("renders QuotaAutoRefreshSettingRow in zh-CN/en and persists toggles via bridge.setPreferences", async () => {
    const prevLocale = i18n.get();
    try {
      await withFakeDom(async ({ container }) => {
        let currentPrefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, quotaAutoRefresh: true };
        const patches: Partial<UiPreferences>[] = [];
        const prefListeners = new Set<(prefs: UiPreferences) => void>();
        const bridge: UiBridge = {
          nodeId: "local",
          platform: "darwin",
          invoke: async <T,>() => ({}) as T,
          onEvent: () => () => undefined,
          getPreferences: async () => currentPrefs,
          setPreferences: async (patch) => {
            patches.push(patch);
            currentPrefs = { ...currentPrefs, ...patch };
            for (const cb of prefListeners) cb(currentPrefs);
            return currentPrefs;
          },
          onPreferencesChange(handler) {
            prefListeners.add(handler);
            return () => prefListeners.delete(handler);
          },
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          i18n.set("zh-CN");
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <QuotaAutoRefreshSettingRow />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          const row = container.findAll((el) => el.getAttribute("data-setting-row") === "quotaAutoRefresh")[0];
          assert.ok(row, "expected quotaAutoRefresh setting row");
          assert.match(row.textContent, /自动刷新剩余额度/);
          const help = row.findAll((el) => el.getAttribute("aria-label") === "自动刷新剩余额度说明")[0];
          assert.ok(help, "expected the refresh timing help trigger");
          const input = row.findAll((el) => el.tagName === "INPUT")[0];
          assert.ok(input);
          assert.equal(input.checked, true);

          await act(async () => {
            toggleCheckbox(input, false);
            await flushMicrotasks();
          });
          assert.deepEqual(patches, [{ quotaAutoRefresh: false }]);
          assert.equal(input.checked, false);

          // English copy
          i18n.set("en");
          await act(async () => {
            await bridge.setPreferences({ locale: "en", quotaAutoRefresh: true });
            await flushMicrotasks();
          });
          assert.match(row.textContent, /auto-refresh remaining quota/i);
          assert.equal(help.getAttribute("aria-label"), "More info about Auto-Refresh Quota");
          assert.equal(input.checked, true);

          // StandaloneSettingsPanel includes row by default and omits when showQuotaAutoRefresh={false}
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <StandaloneSettingsPanel />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-setting-row") === "quotaAutoRefresh").length,
            1,
          );

          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <StandaloneSettingsPanel showQuotaAutoRefresh={false} />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-setting-row") === "quotaAutoRefresh").length,
            0,
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("unified manual quota refresh button and workbench/account-pool feedback", () => {
  it("QuotaRefreshButton only shows green check on fresh result and shows honest unchanged/error otherwise", async () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      await withFakeDom(async ({ container }) => {
        const clock = new FakeClock(Date.parse("2026-12-16T05:00:00.000Z"));
        const origSetTimeout = globalThis.setTimeout;
        const origClearTimeout = globalThis.clearTimeout;
        const origDateNow = Date.now;
        (globalThis as unknown as Record<string, unknown>).setTimeout = clock.setTimer;
        (globalThis as unknown as Record<string, unknown>).clearTimeout = clock.clearTimer;
        Date.now = clock.now;

        const root = createRoot(container as unknown as Element);
        try {
          const clickAndSettle = async (
            onRefresh: () => Promise<unknown>,
            currentCheckedAt?: string | null,
          ) => {
            await act(async () => {
              root.render(
                <QuotaRefreshButton
                  onRefresh={onRefresh}
                  currentCheckedAt={currentCheckedAt ?? null}
                />,
              );
              await flushMicrotasks();
            });
            const btn = container.findAll((el) => el.tagName === "BUTTON")[0]!;
            const props = reactProps(btn);
            await act(async () => {
              (props.onClick as (e: unknown) => void)({ stopPropagation() {} });
              await flushMicrotasks();
            });
            assert.equal(btn.getAttribute("data-refresh-phase"), "spinning");
            await act(async () => {
              await clock.advanceBy(MIN_REFRESH_SPIN_MS);
            });
            const settled = {
              phase: btn.getAttribute("data-refresh-phase"),
              className: btn.className,
              text: btn.textContent,
            };
            await act(async () => {
              await clock.advanceBy(REFRESH_FEEDBACK_HOLD_MS);
            });
            assert.equal(btn.getAttribute("data-refresh-phase"), "idle");
            return settled;
          };

          const t0 = "2026-12-16T04:00:00.000Z";
          const t1 = "2026-12-16T05:00:00.000Z";

          // 1. Explicit unchanged -> NOT green check ("ok")
          const unchanged = await clickAndSettle(async () => "unchanged");
          assert.equal(unchanged.phase, "unchanged");
          assert.match(unchanged.className, /\bis-unchanged\b/);
          assert.doesNotMatch(unchanged.className, /\bis-ok\b/);
          assert.equal(unchanged.text, "未更新");

          // 2. Raw snapshot with unchanged checkedAt -> unchanged (protects snapshot-returning callers)
          const staleSnap = await clickAndSettle(
            async () => ({ state: "ok", checkedAt: t0 }),
            t0,
          );
          assert.equal(staleSnap.phase, "unchanged");
          assert.equal(staleSnap.text, "未更新");

          // 3. Raw snapshot with advancing checkedAt -> green check ("ok")
          const freshSnap = await clickAndSettle(
            async () => ({ state: "ok", checkedAt: t1 }),
            t0,
          );
          assert.equal(freshSnap.phase, "ok");
          assert.match(freshSnap.className, /\bis-ok\b/);
          assert.equal(freshSnap.text, "已刷新");

          // 4. Explicit error and thrown rejection -> error phase
          const explicitErr = await clickAndSettle(async () => "error");
          assert.equal(explicitErr.phase, "error");
          assert.equal(explicitErr.text, "刷新失败");
          const thrownErr = await clickAndSettle(async () => { throw new Error("boom"); });
          assert.equal(thrownErr.phase, "error");
          assert.equal(thrownErr.text, "刷新失败");
        } finally {
          await act(async () => { root.unmount(); });
          (globalThis as unknown as Record<string, unknown>).setTimeout = origSetTimeout;
          (globalThis as unknown as Record<string, unknown>).clearTimeout = origClearTimeout;
          Date.now = origDateNow;
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("useIdentityWorkbenchController and HarnessAccountsPanel honestly detect unchanged cached snapshots across all refresh paths", async () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      await withFakeDom(async ({ doc, container }) => {
        const t0 = "2026-12-16T04:00:00.000Z";
        const t1 = "2026-12-16T05:00:00.000Z";
        const clock = new FakeClock(Date.parse(t1));
        const origSetTimeout = globalThis.setTimeout;
        const origClearTimeout = globalThis.clearTimeout;
        const origDateNow = Date.now;
        (globalThis as unknown as Record<string, unknown>).setTimeout = clock.setTimer;
        (globalThis as unknown as Record<string, unknown>).clearTimeout = clock.clearTimer;
        Date.now = clock.now;
        let returnFresh = false;
        const harnessQuota = () => ({
          scope: "harness" as const,
          scopeId: "codex-main",
          state: "ok" as const,
          source: "adapter-query" as const,
          checkedAt: returnFresh ? t1 : t0,
          windows: [{ key: "5h", usedPercent: 30 }],
        });
        const accountQuota = () => ({
          scope: "account" as const,
          scopeId: "acc-1",
          state: "ok" as const,
          source: "adapter-query" as const,
          checkedAt: returnFresh ? t1 : t0,
          windows: [{ key: "5h", usedPercent: 40 }],
        });

        const bridge: UiBridge = {
          nodeId: "local",
          platform: "darwin",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            if (method === "core.identities.catalog") {
              return {
                identities: [],
                harnesses: [{ id: "codex-main", name: "Codex", targetId: "codex-cli", available: true, granted: true }],
                tools: [],
                gateways: [],
                adapterCapabilities: { "codex-cli": { quotaMode: "offline", supportsOfflineQuota: true } },
                harnessCapabilities: {},
                issues: [],
              } as T;
            }
            if (method === "harnesses.list") {
              return {
                harnesses: [{
                  id: "codex-main",
                  name: "Codex",
                  targetId: "codex-cli",
                  entryPath: "/usr/local/bin/codex",
                  resolvedEntry: "/usr/local/bin/codex",
                  available: true,
                  granted: true,
                  usedBy: [],
                  quota: harnessQuota(),
                }],
                adapters: [{ targetId: "codex-cli", displayName: "Codex", supportsOfflineQuota: true, capabilities: { quotaMode: "offline" } }],
                issues: [],
              } as T;
            }
            if (method === "harnessAccounts.list") {
              return {
                accounts: [{
                  id: "acc-1",
                  targetId: "codex-cli",
                  label: "Work",
                  rank: 1,
                  enabled: true,
                  lastAuthState: "logged-in",
                  createdAt: t0,
                  updatedAt: t0,
                  usedBy: [],
                  quota: accountQuota(),
                }],
              } as T;
            }
            if (method === "quota.list") {
              return { items: params?.scope === "harness" ? [harnessQuota()] : [] } as T;
            }
            if (method === "quota.refresh") {
              return { snapshot: params?.scope === "account" ? accountQuota() : harnessQuota() } as T;
            }
            if (method === "harnessAccounts.pool.refresh") {
              return {
                targetId: "codex-cli",
                results: [{ accountId: "acc-1", snapshot: accountQuota() }],
                pool: { targetId: "codex-cli", selectedAccountId: "acc-1", fallbackUsed: false, candidates: [] },
              } as T;
            }
            return {} as T;
          },
          onEvent: () => () => {},
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, quotaAutoRefresh: false }),
          setPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, quotaAutoRefresh: false }),
          onPreferencesChange: () => () => {},
          openExternal: async () => undefined,
        };

        let controller!: ReturnType<typeof useIdentityWorkbenchController>;
        function Probe() {
          controller = useIdentityWorkbenchController({ active: true });
          return null;
        }

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <Probe />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks(12);
          });

          // 1. Unchanged cache returned -> single, batch, and pool ALL return "unchanged" and warn honestly
          returnFresh = false;
          let scopeRes: unknown;
          await act(async () => {
            scopeRes = await controller.refreshQuotaScope("harness", "codex-main");
            await flushMicrotasks();
          });
          assert.equal(scopeRes, "unchanged");
          assert.match(doc.body.textContent, /未取得最新额度，已保留上次缓存/);

          let allRes: unknown;
          await act(async () => {
            allRes = await controller.refreshAllSupportedQuotas();
            await flushMicrotasks();
          });
          assert.equal(allRes, "unchanged");
          assert.match(doc.body.textContent, /未取得最新额度，已保留 2 项上次缓存/);

          let poolRes: unknown;
          await act(async () => {
            poolRes = await controller.refreshAccountPool("codex-cli");
            await flushMicrotasks();
          });
          assert.equal(poolRes, "unchanged");
          assert.match(doc.body.textContent, /未取得最新额度，已保留 1 个账号的上次缓存/);

          // 2. Fresh advancing checkedAt -> all return "refreshed"
          returnFresh = true;
          await act(async () => {
            scopeRes = await controller.refreshQuotaScope("harness", "codex-main");
            await flushMicrotasks();
          });
          assert.equal(scopeRes, "refreshed");

          await act(async () => {
            poolRes = await controller.refreshAccountPool("codex-cli");
            await flushMicrotasks();
          });
          assert.equal(poolRes, "refreshed");
          assert.match(doc.body.textContent, /已刷新 1 个账号的实时额度/);

          // 3. HarnessAccountsPanel row & pool buttons settle to "unchanged" (not "ok") on unchanged cache
          returnFresh = false;
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <HarnessAccountsPanel
                    harnessId="codex-main"
                    targetId="codex-cli"
                    targetName="Codex"
                    accounts={[{
                      id: "acc-1",
                      targetId: "codex-cli",
                      label: "Work",
                      rank: 1,
                      enabled: true,
                      lastAuthState: "logged-in",
                      createdAt: t0,
                      updatedAt: t0,
                      usedBy: [],
                      quota: {
                        scope: "account",
                        scopeId: "acc-1",
                        state: "ok",
                        source: "adapter-query",
                        checkedAt: t0,
                        windows: [{ key: "5h", usedPercent: 40 }],
                      },
                    }]}
                    loading={false}
                    onReload={async () => undefined}
                  />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });

          const allBtn = container.findAll((el) => el.getAttribute("data-action") === "quota-matrix-refresh-all")[0]!;
          assert.ok(allBtn);
          await act(async () => {
            (reactProps(allBtn).onClick as (e: unknown) => void)({ stopPropagation() {} });
            await flushMicrotasks();
            await clock.advanceBy(MIN_REFRESH_SPIN_MS);
          });
          assert.equal(allBtn.getAttribute("data-refresh-phase"), "unchanged");
          assert.equal(allBtn.textContent, "未更新");
          assert.match(doc.body.textContent, /未取得最新额度，已保留 1 个账号的上次缓存/);
          await act(async () => {
            await clock.advanceBy(REFRESH_FEEDBACK_HOLD_MS);
          });

          const rowBtn = container.findAll((el) => el.getAttribute("data-action") === "quota-matrix-refresh-row")[0]!;
          assert.ok(rowBtn);
          await act(async () => {
            (reactProps(rowBtn).onClick as (e: unknown) => void)({ stopPropagation() {} });
            await flushMicrotasks();
            await clock.advanceBy(MIN_REFRESH_SPIN_MS);
          });
          assert.equal(rowBtn.getAttribute("data-refresh-phase"), "unchanged");
          await act(async () => {
            await clock.advanceBy(REFRESH_FEEDBACK_HOLD_MS);
          });

          // 4. Bare UUID never leaks into visible row/detail text while data-account-detail keeps acc.id
          assert.equal(container.textContent.includes("acc-1"), false, "row/detail text must not leak raw account id");
          assert.equal(
            container.findAll((el) => el.getAttribute("data-account-detail") === "acc-1").length,
            1,
            "data-account-detail attribute must still carry acc.id",
          );

          // 5. QuotaMetricGrid exposes second-precision <time dateTime title>, downgrades stale tone/bar, and hides freshness on auth error
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <QuotaMetricGrid
                  title="Codex"
                  snapshot={{
                    scope: "account",
                    scopeId: "acc-fresh",
                    state: "ok",
                    source: "adapter-query",
                    checkedAt: t1,
                    windows: [{ key: "5h", usedPercent: 28 }],
                  }}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          const freshTime = container.findAll((el) => el.tagName === "TIME" && el.className.includes("sp-qgrid-freshness"))[0];
          assert.ok(freshTime, "expected <time> element for freshness");
          assert.equal(freshTime.getAttribute("dateTime") ?? freshTime.getAttribute("datetime"), t1);
          assert.match(freshTime.getAttribute("title") ?? "", /上次更新：.*\d{2}:\d{2}:\d{2}/);

          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <QuotaMetricGrid
                  title="Stale Account"
                  snapshot={{
                    scope: "account",
                    scopeId: "acc-stale",
                    state: "ok",
                    stale: true,
                    errorKind: "transient",
                    source: "harness-event",
                    checkedAt: t0,
                    windows: [{ key: "5h", usedPercent: 74 }],
                  }}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          const staleSection = container.findAll((el) => el.className.includes("sp-qgrid"))[0];
          assert.ok(staleSection?.className.includes("is-warn"), "stale snapshot grid must use warn tone");
          assert.match(container.textContent, /上次缓存/);
          assert.doesNotMatch(container.textContent, /额度正常/);
          const staleTile = container.findAll((el) => el.getAttribute("data-quota-window") === "5h")[0];
          assert.ok(staleTile?.className.includes("is-warn"), "stale ok window bar must downgrade to warn");

          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <QuotaMetricGrid
                  title="Expired Token"
                  snapshot={{
                    scope: "account",
                    scopeId: "acc-auth",
                    state: "unknown",
                    errorKind: "auth",
                    source: "adapter-query",
                    checkedAt: t1,
                  }}
                />
              </UiBridgeProvider>,
            );
            await flushMicrotasks();
          });
          assert.equal(
            container.findAll((el) => el.className.includes("sp-qgrid-freshness")).length,
            0,
            "deterministic auth error must not show '刚刚更新' freshness chip",
          );
          assert.match(container.textContent, /凭据异常/);
        } finally {
          await act(async () => { root.unmount(); });
          (globalThis as unknown as Record<string, unknown>).setTimeout = origSetTimeout;
          (globalThis as unknown as Record<string, unknown>).clearTimeout = origClearTimeout;
          Date.now = origDateNow;
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
