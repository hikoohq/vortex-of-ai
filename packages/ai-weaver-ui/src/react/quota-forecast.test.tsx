import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_UI_PREFERENCES,
  QUOTA_BALANCE_SERIES_KEY,
  QUOTA_FORECAST_LOOKBACKS,
  quotaWindowSeriesKey,
  UNOBSERVED_QUOTA_AT,
  type QuotaForecastLookback,
  type UiPreferences,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { i18n, QUOTA_FORECAST_MESSAGES } from "../index.js";
import {
  createQuotaOverlayTracker,
  formatFreshnessAgo,
  mergeQuotaOverlayList,
  recordQuotaOverlay,
} from "./quota-display.js";
import {
  buildSubscriptionExpirySubjects,
  formatUrgentSubscriptionBadgeText,
  hasSubscriptionMetadataChanged,
  isUnobservedQuotaTimestamp,
  resolveSubscriptionEditorDefaults,
  resolveSubscriptionNavigateTarget,
  selectUrgentSubscriptionSubjects,
} from "./quota-subscription-model.js";
import {
  buildQuotaForecastItems,
  QuotaBurnForecastBoard,
  QuotaForecastCapsule,
  selectPrimaryForecastWindow,
} from "./quota-forecast/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, "..", "..");

const FORBIDDEN_COPY_RE = /可撑到重置|safe\s+until\s+reset|剩|(?<![a-z])left(?![a-z])|remaining/i;
const NOW = Date.parse("2026-12-27T10:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeLinearSnapshot(): UnifiedQuotaSnapshot {
  // 5h window: 30m ago used 30%, 45m ago used 25% (spike 95% in middle to prove strict linear 2-point slope!),
  // 2h ago used 10%, now used 40% (60% water level).
  // - 30m lookback: 30% -> 40% over 0.5h = 20%/H -> 60 / 20 = 3H
  // - 1h lookback:  25% -> 40% over 0.75h = 20%/H -> 3H
  // - 2h lookback:  10% -> 40% over 2h = 15%/H -> 60 / 15 = 4H
  // 7d window: slow burn 1% -> 2% over 2h = 0.5%/H -> 98 / 0.5 = 196H = 8.2D (FAR later than 5h/7d reset -> MUST render "8.2D", NEVER "可撑到重置"!)
  return {
    scope: "harness",
    scopeId: "codex-native",
    state: "ok",
    source: "adapter-query",
    checkedAt: new Date(NOW).toISOString(),
    windows: [
      {
        key: "5h",
        label: "5h",
        windowMinutes: 300,
        usedPercent: 40,
        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
      },
      {
        key: "7d",
        label: "7d",
        windowMinutes: 10_080,
        usedPercent: 2,
        resetsAt: new Date(NOW + 5 * 24 * HOUR).toISOString(),
      },
    ],
    sampleHistory: {
      "5h": {
        kind: "percent",
        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
        points: [
          { t: NOW - 2 * HOUR, v: 10 },
          { t: NOW - 45 * MIN, v: 25 },
          { t: NOW - 30 * MIN, v: 30 },
          // Deliberate mid-window spike — pure linear slope must ignore intermediate noise completely.
          { t: NOW - 15 * MIN, v: 95 },
          { t: NOW, v: 40 },
        ],
      },
      "7d": {
        kind: "percent",
        resetsAt: new Date(NOW + 5 * 24 * HOUR).toISOString(),
        points: [
          { t: NOW - 2 * HOUR, v: 1 },
          { t: NOW, v: 2 },
        ],
      },
    },
  };
}

describe("quota-forecast model, components, redlines, and CSS contract", () => {
  it("deduplicates isNative mirror accounts, filters group/external gateways, and splits multi-bucket snapshots", () => {
    const codexHarness = makeLinearSnapshot();
    const nativeMirrorAccount: UnifiedQuotaSnapshot = {
      ...codexHarness,
      scope: "account",
      scopeId: "native-codex",
    };
    const secondaryAccount: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-team-pro",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(NOW).toISOString(),
      windows: [{ key: "5h", windowMinutes: 300, usedPercent: 10 }],
    };
    const antigravityMultiBucket: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "antigravity-native",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(NOW).toISOString(),
      windows: [
        {
          key: "5h",
          label: "Gemini 5H",
          bucket: "gemini",
          windowMinutes: 300,
          usedPercent: 7,
          resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
        },
        {
          key: "7d",
          label: "Gemini 7D",
          bucket: "gemini",
          windowMinutes: 10_080,
          usedPercent: 35,
          resetsAt: new Date(NOW + 4 * 24 * HOUR).toISOString(),
        },
        {
          key: "5h",
          label: "3P 5H",
          bucket: "3p",
          windowMinutes: 300,
          usedPercent: 20,
          resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
        },
      ],
      sampleHistory: {
        [quotaWindowSeriesKey({ key: "5h", bucket: "gemini" })]: {
          kind: "percent",
          points: [
            { t: NOW - HOUR, v: 4 },
            { t: NOW, v: 7 },
          ],
        },
        [quotaWindowSeriesKey({ key: "5h", bucket: "3p" })]: {
          kind: "percent",
          points: [
            { t: NOW - HOUR, v: 10 },
            { t: NOW, v: 20 },
          ],
        },
      },
    };
    const gwProvider: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-opencode-caelus",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(NOW).toISOString(),
      windows: [
        {
          key: "7d",
          windowMinutes: 10_080,
          usedPercent: 1,
          resetsAt: new Date(NOW + 6 * 24 * HOUR).toISOString(),
        },
      ],
      sampleHistory: {
        "7d": {
          kind: "percent",
          points: [
            { t: NOW - HOUR, v: 0.7 },
            { t: NOW, v: 1 },
          ],
        },
      },
    };
    const gwGroup: UnifiedQuotaSnapshot = {
      ...gwProvider,
      scopeId: "gw-model-group",
    };
    const gwExternal: UnifiedQuotaSnapshot = {
      ...gwProvider,
      scopeId: "gw-external-shell",
    };

    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      const items = buildQuotaForecastItems({
        snapshots: [
          codexHarness,
          nativeMirrorAccount,
          secondaryAccount,
          antigravityMultiBucket,
          gwProvider,
          gwGroup,
          gwExternal,
        ],
        accounts: [
          { id: "native-codex", targetId: "codex", label: "本机 Codex", isNative: true, enabled: true, lastAuthState: "logged-in" },
          { id: "acc-team-pro", targetId: "codex", label: "Team Pro", enabled: true, lastAuthState: "logged-in" },
        ],
        harnesses: [
          { id: "codex-native", targetId: "codex", label: "Codex" },
          { id: "antigravity-native", targetId: "antigravity", label: "Antigravity" },
        ],
        gateways: [
          { id: "gw-opencode-caelus", name: "OpenCode Go (caelusecho)", entryKind: "provider" },
          { id: "gw-model-group", name: "聚合分组", entryKind: "group" },
          { id: "gw-external-shell", name: "外部网关", entryKind: "external" },
        ],
        lookback: "1h",
        windowPolicy: "auto",
        nowMs: NOW,
      });

      const ids = items.map((item) => item.id);
      assert.equal(ids.includes("account:native-codex"), false, "native mirror account must be deduplicated when harness exists");
      assert.equal(ids.includes("gateway:gw-model-group"), false, "group gateway must be filtered out");
      assert.equal(ids.includes("gateway:gw-external-shell"), false, "external gateway must be filtered out");
      assert.equal(ids.includes("harness:codex-native"), true);
      assert.equal(ids.includes("account:acc-team-pro"), true);
      assert.equal(ids.includes("harness:antigravity-native:gemini"), true, "Antigravity gemini bucket split");
      assert.equal(ids.includes("harness:antigravity-native:3p"), true, "Antigravity 3p bucket split");
      assert.equal(ids.includes("gateway:gw-opencode-caelus"), true);

      const gemini = items.find((item) => item.id === "harness:antigravity-native:gemini")!;
      assert.equal(gemini.capsuleName, "Gemini");
      assert.equal(gemini.name, "Antigravity · Gemini");
      assert.equal(gemini.primaryWindow.levelText, "5H 93%");
      // 3%/H burn on 93% -> 31H = 1.3D (NEVER "可撑到重置"!)
      assert.equal(gemini.primaryWindow.forecast.etaText, "1.3D");

      // Same raw key "5h" on 3p bucket must use distinct composite key "3p:5h" (10%/H -> 8H, NOT gemini's 3%/H)
      const thirdParty = items.find((item) => item.id === "harness:antigravity-native:3p")!;
      assert.equal(thirdParty.primaryWindow.levelText, "5H 80%");
      assert.equal(thirdParty.primaryWindow.forecast.etaText, "8H");

      // Account-only native fallback (no primary harness snapshot for targetId) MUST keep the native account visible!
      const fallbackItems = buildQuotaForecastItems({
        snapshots: [nativeMirrorAccount],
        accounts: [{ id: "native-codex", targetId: "codex", label: "本机 Codex", isNative: true, enabled: true, lastAuthState: "logged-in" }],
        lookback: "1h",
        nowMs: NOW,
      });
      assert.equal(fallbackItems.length, 1);
      assert.equal(fallbackItems[0]?.id, "account:native-codex");

      const opencode = items.find((item) => item.id === "gateway:gw-opencode-caelus")!;
      assert.equal(opencode.name, "OpenCode Go (caelusecho)");
      assert.equal(opencode.primaryWindow.levelText, "7D 99%");
      // 0.3%/H burn on 99% -> 330H = 13.75D -> "14D" (far beyond 6d reset -> NEVER "可撑到重置"!)
      assert.equal(opencode.primaryWindow.forecast.etaText, "14D");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("recalculates strictly linearly across all 7 lookbacks and honors auto / 5h / 7d window policies", () => {
    const snap = makeLinearSnapshot();

    const byLookback: Record<QuotaForecastLookback, string> = {} as Record<QuotaForecastLookback, string>;
    for (const lb of QUOTA_FORECAST_LOOKBACKS) {
      const [item] = buildQuotaForecastItems({
        snapshots: [snap],
        harnesses: [{ id: "codex-native", targetId: "codex", label: "Codex" }],
        lookback: lb,
        windowPolicy: "auto",
        nowMs: NOW,
      });
      assert.ok(item, `item expected for lookback ${lb}`);
      byLookback[lb] = item.primaryWindow.forecast.etaText;
    }

    assert.equal(byLookback["30m"], "3H");
    assert.equal(byLookback["1h"], "3H");
    assert.equal(byLookback["2h"], "4H");
    assert.equal(byLookback["24h"], "4H");

    // Policy "7d" must explicitly pick 7D window (8.2D even though resets in 5D!)
    const [policy7d] = buildQuotaForecastItems({
      snapshots: [snap],
      harnesses: [{ id: "codex-native", targetId: "codex", label: "Codex" }],
      lookback: "2h",
      windowPolicy: "7d",
      nowMs: NOW,
    });
    assert.equal(policy7d.primaryWindow.key, "7d");
    assert.equal(policy7d.primaryWindow.levelText, "7D 98%");
    assert.equal(policy7d.primaryWindow.forecast.etaText, "8.2D");

    // Verify selectPrimaryForecastWindow fallback when all ETAs are "--" picks lowest water level
    const chosen = selectPrimaryForecastWindow([
      {
        key: "5h",
        periodLabel: "5H",
        levelText: "5H 80%",
        levelPercent: 80,
        windowKind: "5h",
        forecast: { status: "insufficient-samples", kind: "percent", ratePerHour: null, etaMs: null, etaText: "--", rateText: "--", sampleCount: 1, spanMs: 0 },
        resetText: null,
        tone: "ok",
      },
      {
        key: "7d",
        periodLabel: "7D",
        levelText: "7D 25%",
        levelPercent: 25,
        windowKind: "7d",
        forecast: { status: "zero-burn", kind: "percent", ratePerHour: 0, etaMs: null, etaText: "--", rateText: "0%/H", sampleCount: 2, spanMs: HOUR },
        resetText: null,
        tone: "ok",
      },
    ], "auto");
    assert.equal(chosen.key, "7d");
  });

  it("handles Counterexamples A & B cleanly and strictly refuses legacy OLS snapshot.burnRate fallback", () => {
    const legacyNoHistory: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "legacy-cli",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(NOW).toISOString(),
      windows: [{ key: "5h", windowMinutes: 300, usedPercent: 20 }],
      // Legacy OLS burnRate MUST be ignored completely by the linear forecast pipeline!
      burnRate: { windowKey: "5h", percentPerHour: 50, projectedExhaustedAt: new Date(NOW + HOUR).toISOString(), confidence: "high" },
    };
    const explicitZeroBurn: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-idle",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(NOW).toISOString(),
      windows: [{ key: "5h", windowMinutes: 300, usedPercent: 0 }],
      sampleHistory: {
        "5h": {
          kind: "percent",
          points: [
            { t: NOW - 20 * MIN, v: 0 },
            { t: NOW, v: 0 },
          ],
        },
      },
    };
    const explicitExhausted: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-empty",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(NOW).toISOString(),
      remaining: 0,
      unit: "usd",
      sampleHistory: {
        [QUOTA_BALANCE_SERIES_KEY]: {
          kind: "balance",
          unit: "usd",
          points: [
            { t: NOW - 30 * MIN, v: 2 },
            { t: NOW, v: 0 },
          ],
        },
      },
    };

    const items = buildQuotaForecastItems({
      snapshots: [legacyNoHistory, explicitZeroBurn, explicitExhausted],
      lookback: "1h",
      nowMs: NOW,
    });

    const missing = items.find((i) => i.id === "harness:legacy-cli")!;
    assert.equal(missing.primaryWindow.forecast.rateText, "--");
    assert.equal(missing.primaryWindow.forecast.etaText, "--");

    const zero = items.find((i) => i.id === "account:acc-idle")!;
    assert.equal(zero.primaryWindow.levelText, "5H 100%");
    assert.equal(zero.primaryWindow.forecast.rateText, "0%/H");
    assert.equal(zero.primaryWindow.forecast.etaText, "--");

    const exhausted = items.find((i) => i.id === "gateway:gw-empty")!;
    assert.equal(exhausted.primaryWindow.forecast.etaText, "0M");
    assert.equal(exhausted.primaryWindow.tone, "error");
  });

  it("enforces zero forbidden copy (可撑到重置 / 剩 / left / remaining) across zh-CN & en bundles and rendered UI", () => {
    for (const [key, bundle] of Object.entries(QUOTA_FORECAST_MESSAGES)) {
      for (const [lang, raw] of Object.entries(bundle)) {
        const values = typeof raw === "string" ? [raw] : Object.values(raw).filter((v): v is string => typeof v === "string");
        for (const text of values) {
          assert.doesNotMatch(
            text,
            FORBIDDEN_COPY_RE,
            `Forbidden copy found in QUOTA_FORECAST_MESSAGES[${key}][${lang}]: "${text}"`,
          );
        }
      }
    }

    const snap = makeLinearSnapshot();
    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        const items = buildQuotaForecastItems({
          snapshots: [snap],
          harnesses: [{ id: "codex-native", targetId: "codex", label: "Codex" }],
          lookback: "2h",
          windowPolicy: "auto",
          nowMs: NOW,
        });

        const noopUpdate = (_patch: Partial<UiPreferences>) => undefined;
        const capsuleHtml = renderToStaticMarkup(
          createElement(QuotaForecastCapsule, {
            items,
            lookback: "2h",
            windowPolicy: "auto",
            capsuleVisible: true,
            onUpdatePreferences: noopUpdate,
          }),
        );
        const boardHtml = renderToStaticMarkup(
          createElement(QuotaBurnForecastBoard, {
            items,
            lookback: "2h",
            capsuleVisible: true,
            onUpdatePreferences: noopUpdate,
          }),
        );

        assert.ok(capsuleHtml.includes("btn-sky-quota-forecast"));
        assert.ok(capsuleHtml.includes("5H 60%"));
        assert.ok(capsuleHtml.includes("4H"));
        assert.ok(boardHtml.includes("7D 98%"));
        assert.ok(boardHtml.includes("8.2D"));
        for (const lb of QUOTA_FORECAST_LOOKBACKS) {
          assert.ok(boardHtml.includes(`data-lookback-option="${lb}"`), `board missing lookback ${lb}`);
        }

        // Strip HTML tags & attribute names/values? Check full visible text AND aria-labels!
        const strippedCapsule = capsuleHtml.replace(/<[^>]+>/g, " ");
        const strippedBoard = boardHtml.replace(/<[^>]+>/g, " ");
        assert.doesNotMatch(strippedCapsule, FORBIDDEN_COPY_RE, `capsule visible text violated redline in ${locale}`);
        assert.doesNotMatch(strippedBoard, FORBIDDEN_COPY_RE, `board visible text violated redline in ${locale}`);

        for (const html of [capsuleHtml, boardHtml]) {
          for (const match of html.matchAll(/(?:aria-label|title)="([^"]*)"/g)) {
            assert.doesNotMatch(
              match[1] ?? "",
              FORBIDDEN_COPY_RE,
              `accessible attribute violated redline in ${locale}: ${match[0]}`,
            );
          }
        }
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("enforces strict 220px fixed-width zero-jitter CSS contract with 0 hardcoded hex and 0 transition:all", () => {
    const css = readFileSync(join(pkgRoot, "styles", "quota-forecast.css"), "utf8");
    assert.match(css, /\.sp-qf-capsule\s*\{[^}]*width:\s*220px;/s, "capsule must enforce width: 220px");
    assert.match(css, /\.sp-qf-capsule\s*\{[^}]*min-width:\s*220px;/s, "capsule must enforce min-width: 220px");
    assert.match(css, /\.sp-qf-capsule\s*\{[^}]*max-width:\s*220px;/s, "capsule must enforce max-width: 220px");
    assert.match(css, /\.sp-qf-capsule\s*\{[^}]*flex:\s*0\s+0\s+220px;/s, "capsule must enforce flex: 0 0 220px");
    assert.match(css, /font-variant-numeric:\s*tabular-nums;/, "must enforce tabular-nums");
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "quota-forecast.css must contain 0 hardcoded hex colors");
    assert.doesNotMatch(css, /transition\s*:\s*all\b/i, "quota-forecast.css must contain 0 transition: all");

    // Sanity check default preferences stay compatible
    assert.equal(DEFAULT_UI_PREFERENCES.quotaForecastLookback, "1h");
    assert.equal(DEFAULT_UI_PREFERENCES.quotaForecastCapsuleVisible, true);
  });

  it("supports hover pause + full multi-period hover card and click config popover interactions with zero forbidden copy", async () => {
    class SimpleNode {
      nodeType: number;
      nodeName: string;
      ownerDocument: SimpleDoc | null;
      parentNode: SimpleNode | null = null;
      childNodes: SimpleNode[] = [];
      private _text = "";
      constructor(t: number, n: string, d: SimpleDoc | null, text = "") {
        this.nodeType = t;
        this.nodeName = n;
        this.ownerDocument = d;
        this._text = text;
      }
      get firstChild(): SimpleNode | null { return this.childNodes[0] ?? null; }
      get lastChild(): SimpleNode | null { return this.childNodes.at(-1) ?? null; }
      get nextSibling(): SimpleNode | null {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
      }
      get nodeValue(): string { return this._text; }
      set nodeValue(v: string) { this._text = String(v ?? ""); }
      get textContent(): string {
        return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(v ?? ""); return; }
        this.childNodes = v ? [new SimpleNode(3, "#text", this.ownerDocument, String(v))] : [];
        if (this.childNodes[0]) this.childNodes[0].parentNode = this;
      }
      appendChild(c: SimpleNode): SimpleNode {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      }
      insertBefore(c: SimpleNode, ref: SimpleNode | null): SimpleNode {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx < 0) this.childNodes.push(c);
        else this.childNodes.splice(idx, 0, c);
        return c;
      }
      removeChild(c: SimpleNode): SimpleNode {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) this.childNodes.splice(i, 1);
        c.parentNode = null;
        return c;
      }
      contains(other: SimpleNode | null): boolean {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      }
    }
    class SimpleEl extends SimpleNode {
      tagName: string;
      attributes = new Map<string, string>();
      listeners = new Map<string, Set<(e: unknown) => void>>();
      style: Record<string, string> = {};
      dataset: Record<string, string> = {};
      checked = false;
      constructor(tag: string, doc: SimpleDoc) { super(1, tag.toUpperCase(), doc); this.tagName = tag.toUpperCase(); }
      get className(): string { return this.attributes.get("class") ?? ""; }
      set className(v: string) { this.attributes.set("class", v); }
      get id(): string { return this.attributes.get("id") ?? ""; }
      set id(v: string) { this.attributes.set("id", v); }
      setAttribute(k: string, v: string): void { this.attributes.set(k, String(v)); }
      removeAttribute(k: string): void { this.attributes.delete(k); }
      getAttribute(k: string): string | null { return this.attributes.get(k) ?? null; }
      hasAttribute(k: string): boolean { return this.attributes.has(k); }
      focus(): void {}
      get clientWidth(): number { return 1280; }
      get clientHeight(): number { return 800; }
      closest(): SimpleEl | null { return null; }
      querySelectorAll(): SimpleEl[] { return []; }
      querySelector(): SimpleEl | null { return null; }
      getBoundingClientRect() { return { left: 700, top: 12, right: 920, bottom: 40, width: 220, height: 28 }; }
      addEventListener(t: string, fn: (e: unknown) => void): void {
        const s = this.listeners.get(t) ?? new Set();
        s.add(fn);
        this.listeners.set(t, s);
      }
      removeEventListener(t: string, fn: (e: unknown) => void): void { this.listeners.get(t)?.delete(fn); }
      dispatchEvent(ev: Record<string, unknown>): boolean {
        const type = String(ev.type ?? "");
        const payload = { bubbles: true, cancelable: true, defaultPrevented: false, preventDefault() {}, stopPropagation() {}, ...ev, target: ev.target ?? this, currentTarget: this };
        for (const fn of this.listeners.get(type) ?? []) fn(payload);
        if (payload.bubbles && this.parentNode instanceof SimpleEl) this.parentNode.dispatchEvent(payload);
        return !payload.defaultPrevented;
      }
      findAll(pred: (el: SimpleEl) => boolean, out: SimpleEl[] = []): SimpleEl[] {
        if (pred(this)) out.push(this);
        for (const c of this.childNodes) if (c instanceof SimpleEl) c.findAll(pred, out);
        return out;
      }
    }
    class SimpleDoc extends SimpleNode {
      documentElement: SimpleEl;
      body: SimpleEl;
      activeElement: SimpleEl | null = null;
      defaultView: unknown = null;
      constructor() {
        super(9, "#document", null);
        this.documentElement = new SimpleEl("html", this);
        this.body = new SimpleEl("body", this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(tag: string) { return new SimpleEl(tag, this); }
      createElementNS(_ns: string, tag: string) { return new SimpleEl(tag, this); }
      createTextNode(text: string) { return new SimpleNode(3, "#text", this, text); }
      createComment(text: string) { return new SimpleNode(8, "#comment", this, text); }
      addEventListener() {}
      removeEventListener() {}
      querySelectorAll() { return []; }
    }

    const doc = new SimpleDoc();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    class SimpleIFrame extends SimpleEl {}
    const win = {
      document: doc,
      innerWidth: 1280,
      innerHeight: 800,
      HTMLIFrameElement: SimpleIFrame,
      getComputedStyle: () => ({ overflowX: "visible", overflowY: "visible" }),
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    doc.defaultView = win;

    const prevGlobals = {
      document: globalThis.document,
      window: globalThis.window,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
      Node: globalThis.Node,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      document: doc,
      window: win,
      Element: SimpleEl,
      HTMLElement: SimpleEl,
      HTMLIFrameElement: SimpleIFrame,
      Node: SimpleNode,
      IS_REACT_ACT_ENVIRONMENT: true,
    });

    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const items = buildQuotaForecastItems({
      snapshots: [
        makeLinearSnapshot(),
        {
          scope: "gateway",
          scopeId: "gw-caelus",
          state: "ok",
          source: "adapter-query",
          checkedAt: new Date(NOW).toISOString(),
          windows: [{ key: "7d", windowMinutes: 10_080, usedPercent: 1, resetsAt: new Date(NOW + 6 * 24 * HOUR).toISOString() }],
          sampleHistory: {
            "7d": { kind: "percent", points: [{ t: NOW - HOUR, v: 0.7 }, { t: NOW, v: 1 }] },
          },
        },
      ],
      harnesses: [{ id: "codex-native", targetId: "codex", label: "Codex" }],
      gateways: [{ id: "gw-caelus", name: "OpenCode Go (caelusecho)", entryKind: "provider" }],
      lookback: "2h",
      windowPolicy: "auto",
      nowMs: NOW,
    });

    const patches: Partial<UiPreferences>[] = [];
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          createElement(QuotaForecastCapsule, {
            items,
            lookback: "2h",
            windowPolicy: "auto",
            capsuleVisible: true,
            onUpdatePreferences: (patch) => { patches.push(patch); },
          }),
        );
      });

      const btn = doc.body.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast")[0]!;
      assert.ok(btn);

      // Hover pauses carousel & opens hover card with all items and multi-period breakdown
      await act(async () => {
        btn.dispatchEvent({ type: "pointerover", pointerType: "mouse" });
        await new Promise((r) => setTimeout(r, 120));
      });
      assert.equal(btn.getAttribute("data-paused"), "true");
      const hoverCard = doc.body.findAll((el) => el.hasAttribute("data-quota-forecast-hover"))[0];
      assert.ok(hoverCard, "hovering capsule must open Portal hover card");
      assert.match(hoverCard.textContent, /Codex/);
      assert.match(hoverCard.textContent, /OpenCode Go \(caelusecho\)/);
      assert.match(hoverCard.textContent, /8\.2D/);
      assert.match(hoverCard.textContent, /14D/);
      assert.doesNotMatch(hoverCard.textContent, FORBIDDEN_COPY_RE, "hover card must contain 0 forbidden words");

      // Click opens config popover and closes hover card
      await act(async () => {
        btn.dispatchEvent({ type: "click" });
      });
      assert.equal(doc.body.findAll((el) => el.hasAttribute("data-quota-forecast-hover")).length, 0);
      const config = doc.body.findAll((el) => el.hasAttribute("data-quota-forecast-config"))[0];
      assert.ok(config, "clicking capsule must open config popover");
      assert.doesNotMatch(config.textContent, FORBIDDEN_COPY_RE, "config popover must contain 0 forbidden words");

      // Pinning an item emits quotaForecastPinnedItemId; auto-rotate clears it with ""
      const pinBtn = config.findAll((el) => el.getAttribute("data-action") === "qf-pin-item")[0]!;
      await act(async () => { pinBtn.dispatchEvent({ type: "click" }); });
      assert.equal(patches.at(-1)?.quotaForecastPinnedItemId, items[0]!.id);

      const autoBtn = config.findAll((el) => el.getAttribute("data-action") === "qf-auto-rotate")[0]!;
      await act(async () => { autoBtn.dispatchEvent({ type: "click" }); });
      assert.equal(patches.at(-1)?.quotaForecastPinnedItemId, "");

      // Policy button emits quotaForecastWindowPolicy
      const policy5h = config.findAll((el) => el.getAttribute("data-policy-option") === "5h")[0]!;
      await act(async () => { policy5h.dispatchEvent({ type: "click" }); });
      assert.equal(patches.at(-1)?.quotaForecastWindowPolicy, "5h");
    } finally {
      await act(async () => { root.unmount(); });
      i18n.set(prevLocale);
      Object.assign(globalThis, prevGlobals);
    }
  });

  it("QF-B05/B07/B08 + BEAR-02/03 + UX-P2-1/2: handles isolated harnesses, authoritative gateways, MiniMax period labels, target formatting, and UI states", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");

      // QF-B05: isolated harness (nativeExtensions: false) must NOT deduplicate isNative account;
      // legacy "native-*" managed account (isNative: false) must NOT be deduplicated even when primary native harness exists.
      const itemsB05 = buildQuotaForecastItems({
        snapshots: [
          {
            scope: "harness",
            scopeId: "codex-isolated",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [{ key: "5h", windowMinutes: 300, usedPercent: 10 }],
          },
          {
            scope: "account",
            scopeId: "acc-codex-native",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [{ key: "5h", windowMinutes: 300, usedPercent: 25 }],
          },
          {
            scope: "harness",
            scopeId: "claude-main",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [{ key: "5h", windowMinutes: 300, usedPercent: 30 }],
          },
          {
            scope: "account",
            scopeId: "native-claude-legacy",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [{ key: "5h", windowMinutes: 300, usedPercent: 40 }],
          },
          {
            scope: "account",
            scopeId: "acc-claude-native-mirror",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [{ key: "5h", windowMinutes: 300, usedPercent: 30 }],
          },
        ],
        harnesses: [
          { id: "codex-isolated", targetId: "codex-cli", nativeExtensions: false },
          { id: "claude-main", targetId: "claude-desktop", nativeExtensions: true },
        ],
        accounts: [
          { id: "acc-codex-native", targetId: "codex-cli", label: "Codex 本机", isNative: true },
          { id: "native-claude-legacy", targetId: "claude-desktop", label: "历史托管 Claude", isNative: false },
          { id: "acc-claude-native-mirror", targetId: "claude-desktop", label: "Claude 本机镜像", isNative: true },
        ],
        lookback: "1h",
        windowPolicy: "auto",
        nowMs: NOW,
      });
      const idsB05 = itemsB05.map((x) => x.id);
      assert.equal(idsB05.includes("harness:codex-isolated"), true);
      assert.equal(idsB05.includes("account:acc-codex-native"), true, "isolated harness must not swallow isNative account");
      assert.equal(idsB05.includes("harness:claude-main"), true);
      assert.equal(idsB05.includes("account:native-claude-legacy"), true, "legacy native-* managed account must never be deduplicated");
      assert.equal(idsB05.includes("account:acc-claude-native-mirror"), false, "primary native harness must deduplicate true isNative mirror");
      // BEAR-02: formatTargetDisplayLabel maps -cli / -desktop cleanly without leaking raw suffix
      assert.equal(itemsB05.find((x) => x.id === "harness:codex-isolated")?.name, "Codex");
      assert.equal(itemsB05.find((x) => x.id === "harness:claude-main")?.name, "Claude Desktop");

      // QF-B07: when authoritative gateways catalog is supplied, deleted gateway snapshot is dropped (never leaks raw ID)
      const itemsB07 = buildQuotaForecastItems({
        snapshots: [
          {
            scope: "gateway",
            scopeId: "gw-deleted-ghost",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [{ key: "5h", windowMinutes: 300, usedPercent: 50 }],
          },
          {
            scope: "gateway",
            scopeId: "gw-live",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            windows: [
              { key: "text-5h", windowMinutes: 300, usedPercent: 12 },
              { key: "text-7d", windowMinutes: 10_080, usedPercent: 4 },
            ],
          },
        ],
        gateways: [{ id: "gw-live", name: "MiniMax", entryKind: "provider" }],
        lookback: "1h",
        windowPolicy: "auto",
        nowMs: NOW,
      });
      assert.deepEqual(itemsB07.map((x) => x.id), ["gateway:gw-live"]);
      // QF-B08: MiniMax text-5h / text-7d uppercases cleanly without losing group prefix
      assert.deepEqual(
        itemsB07[0]!.windows.map((w) => w.periodLabel),
        ["Text 5H", "Text 7D"],
      );

      // BEAR-03 + UX-P2-1: Usage board hides per-card pin buttons when capsuleVisible=false and renders explicit state badge
      const hiddenBoardHtml = renderToStaticMarkup(
        createElement(QuotaBurnForecastBoard, {
          items: itemsB07,
          lookback: "1h",
          capsuleVisible: false,
          onUpdatePreferences: () => undefined,
        }),
      );
      assert.doesNotMatch(hiddenBoardHtml, /data-action="qf-board-pin"/, "per-card pin buttons must hide when capsule is hidden");
      assert.match(hiddenBoardHtml, /已隐藏/);
      assert.match(hiddenBoardHtml, /aria-checked="false"/);

      const shownBoardHtml = renderToStaticMarkup(
        createElement(QuotaBurnForecastBoard, {
          items: itemsB07,
          lookback: "1h",
          capsuleVisible: true,
          onUpdatePreferences: () => undefined,
        }),
      );
      assert.match(shownBoardHtml, /data-action="qf-board-pin"/);
      assert.match(shownBoardHtml, /已显示/);
      assert.match(shownBoardHtml, /aria-checked="true"/);

      // UX-P2-2: Check message strings for pinned resume & zero-rotating items in both locales
      assert.match(String(QUOTA_FORECAST_MESSAGES["shared.quotaForecast.pinnedResumeRotation"]?.["zh-CN"] ?? ""), /已钉住/);
      assert.match(String(QUOTA_FORECAST_MESSAGES["shared.quotaForecast.noRotatingItems"]?.["zh-CN"] ?? ""), /无轮播项/);
      assert.match(String(QUOTA_FORECAST_MESSAGES["shared.quotaForecast.pinnedResumeRotation"]?.en ?? ""), /Pinned/);
      assert.match(String(QUOTA_FORECAST_MESSAGES["shared.quotaForecast.noRotatingItems"]?.en ?? ""), /No rotating/);

      // Rework 02a: hover card supports taller viewport, scrollable list, scroll hint (0 forbidden copy, 0 hex, 0 transition:all)
      const scrollHintMsg = QUOTA_FORECAST_MESSAGES["shared.quotaForecast.hoverScrollHint"];
      assert.ok(scrollHintMsg, "hoverScrollHint message must exist");
      assert.doesNotMatch(String(scrollHintMsg["zh-CN"] ?? ""), FORBIDDEN_COPY_RE);
      assert.doesNotMatch(String(scrollHintMsg.en ?? ""), FORBIDDEN_COPY_RE);
      const qfCss = readFileSync(join(pkgRoot, "styles", "quota-forecast.css"), "utf8");
      assert.match(qfCss, /\.sp-qf-hover-card\s*\{[^}]*max-height:\s*min\(640px,\s*calc\(100dvh - 68px\)\)[^}]*overflow:\s*hidden;/s);
      assert.match(qfCss, /\.sp-qf-hover-list\s*\{[^}]*overflow-y:\s*auto;/s);
      assert.match(qfCss, /\.sp-qf-hover-scroll-hint\s*\{/);
      assert.doesNotMatch(qfCss, /#[0-9a-fA-F]{3,8}\b/, "0 hardcoded hex colors in quota-forecast.css");
      assert.doesNotMatch(qfCss, /transition\s*:\s*all\b/i, "0 transition:all in quota-forecast.css");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("derives active subscription expiry subjects, deduplicates mirrors/buckets, preserves unobserved dates, and honors token-only CSS", () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      const subjects = buildSubscriptionExpirySubjects({
        snapshots: [
          // Unobserved subscription-only gateway (expired 1 day ago)
          {
            scope: "gateway",
            scopeId: "gw-manual",
            state: "unknown",
            source: "adapter-query",
            checkedAt: UNOBSERVED_QUOTA_AT,
            subscriptionOverride: { date: "2026-12-26", renewalMode: "once" },
          },
          // Multi-bucket harness (expiring in 2 days) — must collapse to 1 subject
          {
            scope: "harness",
            scopeId: "ag-native",
            bucket: "gemini",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionExpiresAt: "2026-12-29T12:00:00.000Z",
          },
          {
            scope: "harness",
            scopeId: "ag-native",
            bucket: "3p",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionExpiresAt: "2026-12-29T12:00:00.000Z",
          },
          // Native mirror account + primary harness (expiring today) — must collapse to 1 subject
          {
            scope: "harness",
            scopeId: "codex",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionExpiresAt: "2026-12-27T12:00:00.000Z",
          },
          {
            scope: "account",
            scopeId: "native-codex",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionExpiresAt: "2026-12-27T12:00:00.000Z",
          },
          // Disabled account, logged-out account, deleted gateway & group gateway — must be filtered
          {
            scope: "account",
            scopeId: "acc-disabled",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionOverride: { date: "2026-12-27", renewalMode: "once" },
          },
          {
            scope: "account",
            scopeId: "acc-logged-out",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionOverride: { date: "2026-12-27", renewalMode: "once" },
          },
          {
            scope: "gateway",
            scopeId: "gw-deleted",
            state: "unknown",
            source: "adapter-query",
            checkedAt: UNOBSERVED_QUOTA_AT,
            subscriptionOverride: { date: "2026-12-27", renewalMode: "once" },
          },
          // Active normal account (>3 days) — tracked, not urgent
          {
            scope: "account",
            scopeId: "acc-pro",
            state: "ok",
            source: "adapter-query",
            checkedAt: new Date(NOW).toISOString(),
            subscriptionOverride: { date: "2027-01-10", renewalMode: "monthly" },
          },
        ],
        harnesses: [
          { id: "ag-native", targetId: "antigravity", label: "Antigravity" },
          { id: "codex", targetId: "codex", label: "Codex" },
        ],
        accounts: [
          { id: "native-codex", targetId: "codex", isNative: true, enabled: true, lastAuthState: "logged-in" },
          { id: "acc-disabled", targetId: "codex", enabled: false, lastAuthState: "logged-in" },
          { id: "acc-logged-out", targetId: "codex", enabled: true, lastAuthState: "logged-out" },
          { id: "acc-pro", targetId: "codex", label: "Pro", enabled: true, lastAuthState: "logged-in" },
        ],
        gateways: [{ id: "gw-manual", name: "Manual GW", entryKind: "provider" }],
        accountsLoaded: true,
        harnessesLoaded: true,
        nowMs: NOW,
      });

      assert.deepEqual(subjects.map((s) => s.id), ["harness:ag-native", "harness:codex", "account:acc-pro", "gateway:gw-manual"]);
      const urgent = selectUrgentSubscriptionSubjects(subjects);
      assert.deepEqual(urgent.map((s) => s.id), ["gateway:gw-manual", "harness:codex", "harness:ag-native"]);
      assert.equal(formatUrgentSubscriptionBadgeText(urgent), "已过期1天 +2");
      assert.equal(isUnobservedQuotaTimestamp(UNOBSERVED_QUOTA_AT), true);
      assert.equal(formatFreshnessAgo(UNOBSERVED_QUOTA_AT, NOW), null);
      assert.equal(
        hasSubscriptionMetadataChanged(
          { subscriptionOverride: { date: "2026-12-28", renewalMode: "once" } },
          { subscriptionOverride: { date: "2026-12-28", renewalMode: "monthly" } },
        ),
        true,
      );
      const editorDefaults = resolveSubscriptionEditorDefaults(
        {
          subscriptionExpiresAt: "2026-12-30T12:00:00.000Z",
          subscriptionOverride: { date: "2026-01-31", renewalMode: "monthly" },
        },
        NOW,
      );
      assert.equal(editorDefaults.date, "2026-01-31");
      assert.equal(editorDefaults.autoDate, "2026-12-30");
      assert.equal(editorDefaults.resolvedDate, "2026-12-31");
      assert.deepEqual(resolveSubscriptionNavigateTarget(subjects.find((s) => s.id === "account:acc-pro")!), {
        pageId: "plugin-hikoo-path-of-ai",
        itemId: "codex",
        tab: "accounts",
      });
      assert.deepEqual(resolveSubscriptionNavigateTarget(subjects.find((s) => s.id === "gateway:gw-manual")!), {
        pageId: "plugin-hikoo-gate-of-ai",
        tab: "providers",
        itemId: "gw-manual",
      });

      const subCss = readFileSync(join(pkgRoot, "styles", "quota-subscription.css"), "utf8");
      assert.doesNotMatch(subCss, /#[0-9a-fA-F]{3,8}\b/, "0 hardcoded hex colors in quota-subscription.css");
      assert.doesNotMatch(subCss, /transition\s*:\s*all\b/i, "0 transition:all in quota-subscription.css");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("handles M2 invalidated manual placeholder, M3 disabled native mirror & unloaded dedup, and M4 group own override", () => {
    const tracker = createQuotaOverlayTracker();
    const override = { date: "2027-01-15", renewalMode: "monthly" as const };
    const snapA: UnifiedQuotaSnapshot = {
      scope: "account", scopeId: "acc-1", state: "ok", source: "adapter-query", checkedAt: "2026-12-27T12:00:00.000Z",
      remaining: 5, planLabel: "Plus", subscriptionExpiresAt: "2026-12-29T00:00:00.000Z", subscriptionOverride: override, accountFingerprint: "fp-a",
    };
    assert.equal(recordQuotaOverlay(tracker, "account", "acc-1", snapA), true);
    assert.equal(recordQuotaOverlay(tracker, "account", "acc-1", { ...snapA, checkedAt: "2026-12-27T11:00:00.000Z" }), false);
    const sinceBeforeInv = tracker.seq;
    const inv = { scope: "account", scopeId: "acc-1", state: "unknown", source: "adapter-query", checkedAt: UNOBSERVED_QUOTA_AT, subscriptionOverride: override, observationInvalidated: true } as UnifiedQuotaSnapshot;
    assert.equal(recordQuotaOverlay(tracker, "account", "acc-1", inv), true);
    const [afterStale] = mergeQuotaOverlayList([snapA], tracker, sinceBeforeInv, "account");
    assert.equal(afterStale?.remaining, undefined);
    assert.equal(afterStale?.planLabel, undefined);
    assert.equal(afterStale?.subscriptionExpiresAt, undefined);
    assert.deepEqual(afterStale?.subscriptionOverride, override);
    const [afterClean] = mergeQuotaOverlayList([{ scope: "account", scopeId: "acc-1", state: "unknown", source: "adapter-query", checkedAt: UNOBSERVED_QUOTA_AT, subscriptionOverride: override }], tracker, tracker.seq, "account");
    assert.equal(afterClean?.remaining, undefined);
    assert.deepEqual(afterClean?.subscriptionOverride, override);

    const nowIso = new Date(NOW).toISOString();
    const m3 = buildSubscriptionExpirySubjects({
      snapshots: [
        { scope: "harness", scopeId: "codex-cli", state: "ok", source: "adapter-query", checkedAt: nowIso, subscriptionExpiresAt: "2026-12-28T00:00:00.000Z" },
        { scope: "account", scopeId: "native-codex-cli", state: "ok", source: "adapter-query", checkedAt: nowIso, subscriptionExpiresAt: "2026-12-28T00:00:00.000Z" },
        { scope: "harness", scopeId: "codex-iso", state: "ok", source: "adapter-query", checkedAt: nowIso, subscriptionOverride: { date: "2026-12-28", renewalMode: "once" } },
      ],
      harnesses: [{ id: "codex-cli", targetId: "codex-cli", label: "Codex", nativeExtensions: true }, { id: "codex-iso", targetId: "codex-cli", label: "Codex Iso", nativeExtensions: false }],
      accounts: [{ id: "native-codex-cli", targetId: "codex-cli", isNative: true, enabled: false, lastAuthState: "logged-in" }],
      accountsLoaded: true, harnessesLoaded: true, nowMs: NOW,
    });
    assert.deepEqual(m3.map((s) => s.id), ["harness:codex-iso"]);
    const unloaded = buildSubscriptionExpirySubjects({
      snapshots: [
        { scope: "harness", scopeId: "codex-cli", state: "ok", source: "adapter-query", checkedAt: nowIso, subscriptionExpiresAt: "2026-12-28T00:00:00.000Z" },
        { scope: "account", scopeId: "native-codex-cli", state: "ok", source: "adapter-query", checkedAt: nowIso, subscriptionExpiresAt: "2026-12-28T00:00:00.000Z" },
      ],
      harnesses: [{ id: "codex-cli", targetId: "codex-cli", label: "Codex", nativeExtensions: true }],
      accounts: [], accountsLoaded: false, harnessesLoaded: true, nowMs: NOW,
    });
    assert.deepEqual(unloaded.map((s) => s.id), ["harness:codex-cli"]);

    const m4 = buildSubscriptionExpirySubjects({
      snapshots: [
        { scope: "gateway", scopeId: "grp-own", state: "unknown", source: "adapter-query", checkedAt: UNOBSERVED_QUOTA_AT, subscriptionExpiresAt: "2026-12-29T00:00:00.000Z", subscriptionOverride: { date: "2026-12-28", renewalMode: "once" } },
        { scope: "gateway", scopeId: "grp-inherited", state: "ok", source: "adapter-query", checkedAt: nowIso, subscriptionExpiresAt: "2026-12-29T00:00:00.000Z" },
      ],
      gateways: [{ id: "grp-own", name: "Own Group", entryKind: "group" }, { id: "grp-inherited", name: "Inherited Group", entryKind: "group" }],
      nowMs: NOW,
    });
    assert.deepEqual(m4.map((s) => s.id), ["gateway:grp-own"]);
    assert.equal(m4[0]?.subscriptionExpiresAt, undefined);
    assert.equal(m4[0]?.expiry.date, "2026-12-28");
  });
});
