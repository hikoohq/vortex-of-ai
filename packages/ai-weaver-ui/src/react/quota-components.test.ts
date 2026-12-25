import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HarnessAccountSummary, UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import {
  accountQuotaToDisplaySnapshot,
  buildAccountPoolView,
  earliestAccountPoolExpiryMs,
  formatBatchQuotaRefreshNotice,
  formatPoolRefreshNotice,
  poolRefreshSummaryToButtonResult,
  quotaToDisplaySnapshot,
  resolveDraftQuotaBucketsSync,
  resolveHarnessQuotaForIdentity,
  summarizePoolRefreshResults,
} from "./identity-workbench/account-pool-view.js";
import {
  buildIdentityCreateDocument,
  buildIdentityFullDocument,
  createDraftFromIdentity,
  describeIdentityOverrides,
  isIdentityBasicDirty,
  isIdentityEntranceDirty,
  normalizeWorkbenchItem,
  resolveDerivedCoreSpecs,
} from "./identity-workbench/model.js";
import { IdentityTreeSidebar } from "./identity-workbench/IdentityTreeSidebar.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import {
  classifyManualQuotaRefreshResult,
  createQuotaOverlayTracker,
  formatQuotaRefreshFallback,
  groupQuotaWindows,
  mergeQuotaOverlayList,
  projectQuotaForDisplay,
  recordQuotaOverlay,
  resolveFreshQuota,
  resolveQuotaRefreshPhase,
} from "./quota-display.js";
import {
  formatQuotaDisplayStateLabel,
  formatUnsupportedReasonCopy,
  hasRenderableQuotaMetrics,
  projectDisplayQuota,
  QuotaInlineBadge,
  QuotaMetricGrid,
  QuotaPoolMatrix,
  resolveQuotaStatusTone,
  resolveQuotaVisualTone,
  summarizeDisplayQuota,
  type QuotaDisplaySnapshot,
  type QuotaInlinePoolItem,
  type QuotaPoolMatrixRow,
  type QuotaUnsupportedReason,
} from "./quota-components/index.js";

const T0 = Date.parse("2026-12-14T10:00:00.000Z");
const T1 = Date.parse("2026-12-14T12:00:00.000Z");
const T2 = Date.parse("2026-12-14T18:00:00.000Z");

describe("quota-components projection, tones, and i18n", () => {
  it("isolates rate_limited (amber/warn) from hard exhausted (cinnabar/error) and recovers after cooldown", () => {
    const rl: QuotaDisplaySnapshot = {
      scope: "gateway",
      scopeId: "gw-1",
      state: "rate_limited",
      source: "runtime-error",
      checkedAt: new Date(T0).toISOString(),
      resetsAt: new Date(T0 + 90_000).toISOString(),
      message: "Upstream HTTP 429",
    };

    const active = projectDisplayQuota(rl, T0 + 30_000)!;
    assert.equal(active.state, "rate_limited");
    assert.equal(resolveQuotaVisualTone(active.state), "warn");
    assert.equal(resolveQuotaStatusTone(active.state), "waiting");
    assert.equal(resolveQuotaVisualTone("exhausted"), "error");
    assert.equal(resolveQuotaStatusTone("exhausted"), "error");

    const recovered = projectDisplayQuota(rl, T0 + 120_000)!;
    assert.equal(recovered.state, "ok");
  });

  it("tracks paidCreditsFallback while periodic windows are full and clears it after window reset", () => {
    const paid: QuotaDisplaySnapshot = {
      scope: "account",
      scopeId: "acc-1",
      state: "low",
      source: "adapter-query",
      checkedAt: new Date(T0).toISOString(),
      remaining: 4200,
      unit: "credits",
      paidCreditsFallback: true,
      windows: [
        { key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "7d", usedPercent: 100, resetsAt: new Date(T2).toISOString() },
      ],
    };

    const stillFull = projectDisplayQuota(paid, T0 + 60_000)!;
    assert.equal(stillFull.state, "low");
    assert.equal(stillFull.paidCreditsFallback, true);
    assert.equal(
      resolveQuotaVisualTone(stillFull.state, { paidCreditsFallback: stillFull.paidCreditsFallback }),
      "warn",
    );

    const reset = projectDisplayQuota(paid, T2 + 60_000)!;
    assert.equal(reset.state, "ok");
    assert.equal(reset.paidCreditsFallback, undefined);
  });

  it("provides honest localized copy for all 9 QuotaUnsupportedReason values in zh-CN and en", () => {
    const reasons: QuotaUnsupportedReason[] = [
      "not-queried",
      "rate-limit-headers",
      "manual-only",
      "retired",
      "runtime-only",
      "external-readonly",
      "unsaved-draft",
      "unsupported-engine",
      "unsupported",
    ];
    const prev = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"]) {
        i18n.set(locale);
        for (const reason of reasons) {
          const copy = formatUnsupportedReasonCopy(reason);
          assert.ok(copy.badge.length > 0, `${locale}:${reason} badge`);
          assert.ok(copy.title.length > 0, `${locale}:${reason} title`);
          assert.ok(copy.guidance.length > 0, `${locale}:${reason} guidance`);
        }
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("summarizes windows, balances, statusLabel overrides, and honors hasRenderableQuotaMetrics", () => {
    const withWindows: QuotaDisplaySnapshot = {
      state: "ok",
      checkedAt: new Date(T0).toISOString(),
      windows: [
        { key: "5h", label: "5h", usedPercent: 28, resetsAt: new Date(T1).toISOString() },
        { key: "7d", label: "7d", usedPercent: 12, resetsAt: new Date(T2).toISOString() },
      ],
    };
    const sum = summarizeDisplayQuota(withWindows, "zh-CN", T0);
    assert.match(sum.text, /5h 72%/);
    assert.match(sum.text, /7d 88%/);
    assert.equal(sum.tone, "ok");
    assert.equal(hasRenderableQuotaMetrics(withWindows, T0), true);

    const unsupported: QuotaDisplaySnapshot = {
      state: "unsupported",
      unsupportedReason: "manual-only",
    };
    assert.equal(hasRenderableQuotaMetrics(unsupported, T0), false);

    const overridden: QuotaDisplaySnapshot = {
      state: "unknown",
      statusLabel: "冷却中 30s",
    };
    assert.equal(formatQuotaDisplayStateLabel(overridden), "冷却中 30s");
    assert.equal(summarizeDisplayQuota(overridden, "zh-CN", T0).text, "冷却中 30s");
  });
});

describe("quota-components SSR render & styling invariants", () => {
  it("renders QuotaInlineBadge in single, pool dot-matrix, and hideWhenEmpty modes", () => {
    const hidden = renderToStaticMarkup(
      createElement(QuotaInlineBadge, { snapshot: null, hideWhenEmpty: true }),
    );
    assert.equal(hidden, "");

    const single = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "single",
        showSourceBadge: true,
        sourceKind: "gateway",
        snapshot: {
          state: "rate_limited",
          checkedAt: new Date(T0).toISOString(),
          resetsAt: new Date(Date.now() + 180_000).toISOString(),
        },
      }),
    );
    assert.match(single, /sp-qbadge--single/);
    assert.match(single, /is-warn/);
    assert.match(single, /is-rate-limited/);

    const items: QuotaInlinePoolItem[] = [
      { id: "a1", rank: 1, label: "Primary", enabled: true, active: false, state: "exhausted" },
      { id: "a2", rank: 2, label: "Backup", enabled: true, active: true, state: "ok", summaryText: "5h 82%" },
      { id: "a3", rank: 3, label: "Paused", enabled: false, state: "unknown" },
    ];
    const pool = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "pool",
        items,
        showSourceBadge: true,
        sourceKind: "pool",
      }),
    );
    assert.match(pool, /sp-qbadge--pool/);
    assert.match(pool, /data-active="true"/);
    assert.match(pool, /data-enabled="false"/);
    assert.match(pool, /#2 · 5h 82%/);
  });

  it("renders QuotaMetricGrid with tiles, honest empty card, and rejects unsafe consoleUrl", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        title: "本机原装额度",
        snapshot: { state: "unsupported", unsupportedReason: "unsupported-engine" },
        consoleUrl: "javascript:alert(1)",
        showHonestEmpty: true,
      }),
    );
    assert.match(emptyHtml, /data-quota-honest-empty="unsupported-engine"/);
    assert.doesNotMatch(emptyHtml, /前往控制台/);

    const hiddenHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        snapshot: null,
        showHonestEmpty: false,
      }),
    );
    assert.equal(hiddenHtml, "");

    const metricsHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        title: "Codex",
        consoleUrl: "https://platform.openai.com/usage",
        showSourceBadge: true,
        sourceKind: "account",
        snapshot: {
          state: "low",
          paidCreditsFallback: true,
          remaining: 1500,
          unit: "credits",
          checkedAt: new Date(T0).toISOString(),
          windows: [
            { key: "5h", label: "5h", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
            { key: "7d", label: "7d", usedPercent: 40, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
          ],
        },
      }),
    );
    assert.match(metricsHtml, /sp-qgrid-tiles/);
    assert.match(metricsHtml, /data-quota-paid-fallback="true"/);
    assert.match(metricsHtml, /前往控制台/);
  });

  it("renders QuotaPoolMatrix with custom slots, poolNotice, and drag handle gated on onReorderRows", () => {
    const rows: QuotaPoolMatrixRow[] = [
      {
        id: "r1",
        rank: 1,
        title: "Primary Route",
        subtitle: "api.example.com",
        enabled: true,
        isPrimary: true,
        isActive: true,
        snapshot: {
          state: "ok",
          remaining: 24.5,
          unit: "usd",
          checkedAt: new Date(T0).toISOString(),
        },
      },
      {
        id: "r2",
        rank: 2,
        title: "Fallback Route",
        enabled: false,
        statusOverride: { tone: "waiting", label: "503 冷却中" },
      },
    ];

    const html = renderToStaticMarkup(
      createElement(QuotaPoolMatrix, {
        kind: "routes",
        strategyLabel: "按序降级",
        rows,
        poolNotice: {
          tone: "warn",
          title: "所有路线已耗尽",
          text: "等待最早窗口重置",
          earliestResetAt: new Date(Date.now() + 1_800_000).toISOString(),
        },
        onReorderRows: () => undefined,
        onToggleEnabled: () => undefined,
        onSetPrimary: () => undefined,
        onRefreshAll: () => undefined,
        onRefreshRow: () => undefined,
        onToggleExpandRow: () => undefined,
        renderRowEditor: (row) => createElement("div", { "data-test-editor": row.id }, "editor"),
        renderRowFooter: (row) => createElement("div", { "data-test-footer": row.id }, "footer"),
      }),
    );
    assert.match(html, /sp-qmatrix-drag-handle/);
    assert.match(html, /data-test-editor="r1"/);
    assert.match(html, /data-test-footer="r1"/);
    assert.match(html, /503 冷却中/);
    assert.match(html, /sp-qmatrix-notice-reset/);
  });

  it("enforces ui-polish-kit CSS invariants: 0 hardcoded hex colors, 0 transition:all, UX-2 touch targets, and J17 dead CSS cleanup", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const qCss = readFileSync(resolve(here, "../../styles/quota-components.css"), "utf8");
    const haCss = readFileSync(resolve(here, "../../styles/harness-accounts.css"), "utf8");
    for (const [name, css] of [
      ["quota-components.css", qCss],
      ["harness-accounts.css", haCss],
    ] as const) {
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${name} must have 0 hardcoded hex colors`);
      assert.equal(/transition\s*:\s*all\b/i.test(css), false, `${name} must have 0 transition:all`);
    }
    // UX-2: coarse pointer & narrow screens use >=40px targets and 8px gaps
    assert.match(qCss, /@media \(pointer: coarse\), \(max-width: 640px\)/);
    assert.match(qCss, /min-width:\s*40px/);
    assert.match(qCss, /min-height:\s*40px/);
    assert.match(qCss, /gap:\s*8px/);
    // J17: removed legacy unreferenced .sp-ha-card* rules
    assert.equal(/\.sp-ha-card\b/.test(haCss), false, "legacy .sp-ha-card dead rules should be removed");
  });
});

describe("Stage 1B account sequential pool workbench model & panel integration", () => {
  const makeAccount = (patch: Partial<HarnessAccountSummary> & { id: string; label: string }): HarnessAccountSummary => ({
    targetId: "codex-cli",
    rank: 1,
    enabled: true,
    lastAuthState: "logged-in",
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    usedBy: [],
    ...patch,
  });

  it("prefers free subscription window over paid credits fallback in buildAccountPoolView and maps cooldown to rate_limited", () => {
    const accounts: HarnessAccountSummary[] = [
      makeAccount({
        id: "acc-1",
        label: "Primary Paid",
        priority: 0,
        rank: 1,
        quota: {
          scope: "account",
          scopeId: "acc-1",
          state: "low",
          source: "adapter-query",
          checkedAt: new Date(T0).toISOString(),
          remaining: 8000,
          unit: "credits",
          paidCreditsFallback: true,
          windows: [{ key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() }],
        },
      }),
      makeAccount({
        id: "acc-2",
        label: "Backup Free",
        priority: 1,
        rank: 2,
        quota: {
          scope: "account",
          scopeId: "acc-2",
          state: "ok",
          source: "adapter-query",
          checkedAt: new Date(T0).toISOString(),
          windows: [{ key: "5h", usedPercent: 25, resetsAt: new Date(T1).toISOString() }],
        },
      }),
      makeAccount({
        id: "acc-3",
        label: "Cooldown Acc",
        priority: 2,
        rank: 3,
        quota: {
          scope: "account",
          scopeId: "acc-3",
          state: "exhausted",
          source: "runtime-error",
          checkedAt: new Date(T0).toISOString(),
          resetsAt: new Date(T0 + 60_000).toISOString(),
        },
      }),
    ];

    const view = buildAccountPoolView("codex-cli", accounts, T0 + 10_000);
    assert.equal(view.decision.selectedAccountId, "acc-2");
    assert.equal(view.decision.fallbackUsed, false);
    assert.equal(view.activeAccount?.id, "acc-2");
    assert.equal(view.inlineItems[0]?.paidCreditsFallback, true);
    assert.equal(view.inlineItems[1]?.active, true);
    assert.equal(view.inlineItems[2]?.state, "rate_limited");
  });

  it("tracks accountPool supply mode cleanly across draft, dirty checks, serialization, overrides, and core specs", () => {
    const item = normalizeWorkbenchItem({
      ref: { identity: "coder-pool" },
      id: "coder-pool",
      default: false,
      name: "顺序池编程猫",
      harnessId: "codex-main",
      targetId: "codex-cli",
      accountPool: true,
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: {
        specVersion: "1",
        harness: "codex-main",
        name: "顺序池编程猫",
        accountPool: true,
      },
    });

    const draft = createDraftFromIdentity("codex-main", item);
    assert.equal(draft.supplyMode, "account");
    assert.equal(draft.accountPool, true);
    assert.equal(draft.accountId, "");
    assert.equal(isIdentityBasicDirty(draft, item), false);
    assert.equal(isIdentityEntranceDirty(draft, item), false);

    // Switching from pool to fixed account marks both basic & entrance dirty
    const fixedDraft = { ...draft, accountPool: false, accountId: "acc-2" };
    assert.equal(isIdentityBasicDirty(fixedDraft, item), true);
    assert.equal(isIdentityEntranceDirty(fixedDraft, item), true);

    const fixedDoc = buildIdentityFullDocument(fixedDraft, item);
    assert.equal(fixedDoc.accountPool, undefined);
    assert.equal(fixedDoc.accountId, "acc-2");

    const poolDoc = buildIdentityCreateDocument(draft);
    assert.equal(poolDoc.accountPool, true);
    assert.equal(poolDoc.accountId, undefined);

    const overrides = describeIdentityOverrides(item, new Map(), new Map());
    assert.ok(overrides.some((chip) => chip.key === "supply" && /顺序池/.test(chip.label)));

    const activeAcc = makeAccount({ id: "acc-2", label: "Backup Free", rank: 2 });
    const specs = resolveDerivedCoreSpecs({
      draft,
      engineName: "Codex",
      poolActiveAccount: activeAcc,
      candidates: [],
    });
    assert.match(specs[0]!.value, /#2 Backup Free/);
  });

  it("renders HarnessAccountsPanel with QuotaPoolMatrix, pool exhausted notice, and expanded QuotaMetricGrid", () => {
    const exhaustedAcc = makeAccount({
      id: "acc-ex",
      label: "Exhausted Main",
      rank: 1,
      quota: {
        scope: "account",
        scopeId: "acc-ex",
        state: "exhausted",
        source: "adapter-query",
        checkedAt: new Date(T0).toISOString(),
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        windows: [{ key: "5h", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }],
      },
    });
    const html = renderToStaticMarkup(
      createElement(HarnessAccountsPanel, {
        harnessId: "codex-main",
        targetId: "codex-cli",
        targetName: "Codex",
        accounts: [exhaustedAcc],
        loading: false,
        onReload: async () => undefined,
      }),
    );
    assert.match(html, /sp-qmatrix--accounts/);
    assert.match(html, /账号顺序池已全部耗尽/);
    assert.match(html, /sp-qgrid--compact/);
  });

  it("X1: renders non-clickable QuotaInlineBadge with tabIndex=0 by default for keyboard focus-visible and omits it when focusable=false inside buttons", () => {
    const focusableHtml = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "single",
        snapshot: {
          state: "ok",
          checkedAt: new Date(T0).toISOString(),
          windows: [{ key: "5h", usedPercent: 20, resetsAt: new Date(T1).toISOString() }],
        },
      }),
    );
    assert.match(focusableHtml, /<span[^>]*tabindex="0"/i);

    const nonFocusableHtml = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "single",
        focusable: false,
        snapshot: {
          state: "ok",
          checkedAt: new Date(T0).toISOString(),
          windows: [{ key: "5h", usedPercent: 20, resetsAt: new Date(T1).toISOString() }],
        },
      }),
    );
    assert.doesNotMatch(nonFocusableHtml, /tabindex=/i);

    // IdentityTreeSidebar nests badges inside <button> and must pass focusable={false}
    const sidebarHtml = renderToStaticMarkup(
      createElement(IdentityTreeSidebar, {
        harnesses: [
          {
            id: "codex-main",
            name: "Codex",
            targetId: "codex-cli",
            entryPath: "/usr/local/bin/codex",
            resolvedEntry: "/usr/local/bin/codex",
            available: true,
            granted: true,
            usedBy: [],
            quota: {
              scope: "harness",
              scopeId: "codex-main",
              state: "ok",
              source: "adapter-query",
              checkedAt: new Date(T0).toISOString(),
              windows: [{ key: "5h", usedPercent: 30 }],
            },
          },
        ],
        identities: [],
        accounts: [makeAccount({ id: "acc-1", label: "Work", rank: 1 })],
        accountsById: new Map([["acc-1", makeAccount({ id: "acc-1", label: "Work", rank: 1 })]]),
        gatewaysById: new Map(),
        allTags: [],
        selection: null,
        loading: false,
        filter: { query: "", values: {} },
        onFilterChange: () => {},
        onSelectBase: () => {},
        onSelectDerived: () => {},
        onCreateDerived: () => {},
        onScanHarness: () => {},
        onRegisterHarness: () => {},
        onRefresh: () => {},
        onQuickLaunch: () => {},
      }),
    );
    assert.match(sidebarHtml, /sp-idw-quota-badge/);
    assert.doesNotMatch(sidebarHtml, /sp-qbadge[^>]*tabindex="0"/i);
  });

  it("X2: projectQuotaForDisplay and projectDisplayQuota scope multi-group expiry state to group=text while keeping all windows visible", () => {
    const minimaxSnapshot: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-minimax",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(T0).toISOString(),
      resetsAt: new Date(T0 + 60_000).toISOString(),
      windows: [
        {
          key: "text-5h",
          label: "Text 5h",
          group: "text",
          usedPercent: 100,
          resetsAt: new Date(T0 + 60_000).toISOString(),
        },
        {
          key: "video-7d",
          label: "Video 7d",
          group: "video",
          usedPercent: 100,
          resetsAt: new Date(T2).toISOString(),
        },
      ],
    };

    const projected = projectQuotaForDisplay(minimaxSnapshot, T0 + 61_000)!;
    assert.equal(projected.state, "ok");
    assert.equal(projected.windows?.length, 2, "must retain video-7d tile alongside recovered text-5h");
    assert.equal(projected.windows?.[0]?.usedPercent, 0);
    assert.equal(projected.windows?.[1]?.key, "video-7d");
    assert.equal(projected.windows?.[1]?.usedPercent, 100);

    const displayProjected = projectDisplayQuota(minimaxSnapshot, T0 + 61_000)!;
    assert.equal(displayProjected.state, "ok");
    assert.equal(displayProjected.windows?.length, 2);
  });

  it("B05: QuotaOverlayTracker rejects stale cross-fingerprint overlays on account and harness slots while keeping same-fingerprint recency and null clears", () => {
    const tracker = createQuotaOverlayTracker();
    const fpA = "aaaaaaaaaaaaaaaa";
    const fpB = "bbbbbbbbbbbbbbbb";

    // Record newer-timestamp exhausted overlay for Account A BEFORE list reload starts
    const snapA: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-1",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(T0 - 10_000).toISOString(),
      accountFingerprint: fpA,
      windows: [{ key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() }],
    };
    recordQuotaOverlay(tracker, "account", "acc-1", snapA);
    const sinceSeq = tracker.seq;

    // List reload returns Account B (slightly older timestamp, different fingerprint) -> B must win
    const snapB: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-1",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(T0 - 20_000).toISOString(),
      accountFingerprint: fpB,
      windows: [{ key: "5h", usedPercent: 38, resetsAt: new Date(T1).toISOString() }],
    };
    const resolvedAccount = resolveFreshQuota(tracker, sinceSeq, "account", "acc-1", snapB);
    assert.equal(resolvedAccount?.accountFingerprint, fpB);
    assert.equal(resolvedAccount?.state, "ok");

    // Same-fingerprint newer overlay still beats older list
    const snapBNewer: UnifiedQuotaSnapshot = {
      ...snapB,
      checkedAt: new Date(T0 - 5_000).toISOString(),
      windows: [{ key: "5h", usedPercent: 52, resetsAt: new Date(T1).toISOString() }],
    };
    recordQuotaOverlay(tracker, "account", "acc-1", snapBNewer);
    const sameFpSinceSeq = tracker.seq;
    const sameFpResolved = resolveFreshQuota(tracker, sameFpSinceSeq, "account", "acc-1", snapB);
    assert.equal(sameFpResolved?.windows?.[0]?.usedPercent, 52);

    // Null overlay after load start clears previous snapshot
    const clearSinceSeq = tracker.seq;
    recordQuotaOverlay(tracker, "account", "acc-1", null);
    assert.equal(resolveFreshQuota(tracker, clearSinceSeq, "account", "acc-1", snapBNewer), null);

    // Harness scope via mergeQuotaOverlayList follows the exact same fingerprint isolation
    const harnessA: UnifiedQuotaSnapshot = {
      ...snapA,
      scope: "harness",
      scopeId: "codex-main",
    };
    const harnessB: UnifiedQuotaSnapshot = {
      ...snapB,
      scope: "harness",
      scopeId: "codex-main",
    };
    recordQuotaOverlay(tracker, "harness", "codex-main", harnessA);
    const harnessSinceSeq = tracker.seq;
    const mergedHarness = mergeQuotaOverlayList([harnessB], tracker, harnessSinceSeq, "harness");
    assert.equal(mergedHarness.length, 1);
    assert.equal(mergedHarness[0]?.accountFingerprint, fpB);
    assert.equal(mergedHarness[0]?.state, "ok");
  });

  it("B11: flips winner back to #1 and clears paidCreditsFallback at 5h window expiry even while 7d remains low", () => {
    const accounts: HarnessAccountSummary[] = [
      makeAccount({
        id: "acc-1",
        label: "Primary",
        priority: 0,
        rank: 1,
        poolTier: "paid-credits",
        quota: {
          scope: "account",
          scopeId: "acc-1",
          state: "low",
          source: "adapter-query",
          checkedAt: new Date(T0).toISOString(),
          remaining: 5000,
          unit: "credits",
          paidCreditsFallback: true,
          windows: [
            { key: "5h", usedPercent: 100, resetsAt: new Date(T0 + 60_000).toISOString() },
            { key: "7d", usedPercent: 85, resetsAt: new Date(T2).toISOString() },
          ],
        },
      }),
      makeAccount({
        id: "acc-2",
        label: "Backup Free",
        priority: 1,
        rank: 2,
        quota: {
          scope: "account",
          scopeId: "acc-2",
          state: "ok",
          source: "adapter-query",
          checkedAt: new Date(T0).toISOString(),
          windows: [{ key: "5h", usedPercent: 20, resetsAt: new Date(T1).toISOString() }],
        },
      }),
    ];

    assert.equal(earliestAccountPoolExpiryMs(accounts, T0), T0 + 60_000);

    const beforeExpiry = buildAccountPoolView("codex-cli", accounts, T0 + 30_000);
    assert.equal(beforeExpiry.decision.selectedAccountId, "acc-2");
    assert.equal(beforeExpiry.inlineItems[0]?.paidCreditsFallback, true);

    // At T0 + 61s without any external event, #1 5h resets -> winner flips back to #1 & paidCreditsFallback clears
    const afterExpiry = buildAccountPoolView("codex-cli", accounts, T0 + 61_000);
    assert.equal(afterExpiry.decision.selectedAccountId, "acc-1");
    assert.equal(afterExpiry.orderedAccounts[0]?.poolTier, "free-window");
    assert.equal(afterExpiry.inlineItems[0]?.paidCreditsFallback, false);
    assert.equal(afterExpiry.inlineItems[0]?.snapshot?.paidCreditsFallback, undefined);
    assert.equal(afterExpiry.inlineItems[0]?.snapshot?.windows?.[0]?.usedPercent, 0);
    assert.equal(afterExpiry.inlineItems[0]?.snapshot?.state, "low", "7d at 85% stays low without paidCreditsFallback");

    // projectDisplayQuota also clears paidCreditsFallback when 5h resets while 7d stays 85% low
    const projected = projectDisplayQuota(accounts[0]!.quota!, T0 + 61_000)!;
    assert.equal(projected.state, "low");
    assert.equal(projected.paidCreditsFallback, undefined);
  });

  it("B12 & B13: all-logged-out pool never shows #1 active or wait-for-reset, and earliestResetAt uses accurate window-reset copy", () => {
    const loggedOutAcc = makeAccount({
      id: "acc-out",
      label: "Signed Out Main",
      rank: 1,
      enabled: true,
      lastAuthState: "logged-out",
      quota: null,
    });
    const view = buildAccountPoolView("codex-cli", [loggedOutAcc], T0);
    assert.equal(view.decision.selectedAccountId, null);
    assert.equal(view.statusKind, "auth-required");

    const badgeHtml = renderToStaticMarkup(
      createElement(QuotaInlineBadge, {
        mode: "pool",
        items: view.inlineItems,
        showSourceBadge: true,
        sourceKind: "pool",
      }),
    );
    assert.doesNotMatch(badgeHtml, /#1 生效/);
    assert.match(badgeHtml, /暂无可用成员/);

    const panelHtml = renderToStaticMarkup(
      createElement(HarnessAccountsPanel, {
        harnessId: "codex-main",
        targetId: "codex-cli",
        targetName: "Codex",
        accounts: [loggedOutAcc],
        loading: false,
        onReload: async () => undefined,
      }),
    );
    assert.match(panelHtml, /账号顺序池需先登录/);
    assert.doesNotMatch(panelHtml, /账号顺序池已全部耗尽/);

    // B13: dual full windows (5h +60s & 7d +320s) show "最早窗口重置：" / "Earliest window reset:"
    const prevLocale = i18n.get();
    try {
      const dualFullRows: QuotaPoolMatrixRow[] = [
        { id: "a1", rank: 1, title: "Main", enabled: true, isPrimary: true, snapshot: { state: "exhausted" } },
      ];
      const resetIso = new Date(Date.now() + 60_000).toISOString();
      i18n.set("zh-CN");
      const zhHtml = renderToStaticMarkup(
        createElement(QuotaPoolMatrix, {
          rows: dualFullRows,
          poolNotice: { tone: "error", text: "已耗尽", earliestResetAt: resetIso },
        }),
      );
      assert.match(zhHtml, /最早窗口重置：/);
      assert.doesNotMatch(zhHtml, /最早恢复：/);

      i18n.set("en");
      const enHtml = renderToStaticMarkup(
        createElement(QuotaPoolMatrix, {
          rows: dualFullRows,
          poolNotice: { tone: "error", text: "Exhausted", earliestResetAt: resetIso },
        }),
      );
      assert.match(enHtml, /Earliest window reset:/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("B14 & B15: summarizes partial pool refresh failures honestly and preserves rate_limited distinct from hard exhausted", () => {
    const prevLocale = i18n.get();
    try {
      const okSnap: UnifiedQuotaSnapshot = {
        scope: "account",
        scopeId: "acc-1",
        state: "ok",
        source: "adapter-query",
        checkedAt: new Date(T0).toISOString(),
      };
      const summary = summarizePoolRefreshResults([
        { accountId: "acc-1", snapshot: okSnap },
        { accountId: "acc-2", snapshot: okSnap },
        { accountId: "acc-3", snapshot: okSnap },
        { accountId: "acc-4", snapshot: null, error: "FAILED_PRECONDITION" },
      ]);
      assert.deepEqual(summary, { total: 4, succeeded: 3, failed: 1, empty: 0 });

      i18n.set("zh-CN");
      const zhNotice = formatPoolRefreshNotice(summary, "zh-CN");
      assert.equal(zhNotice.tone, "warn");
      assert.match(zhNotice.text, /3 个成功/);
      assert.match(zhNotice.text, /1 个失败/);

      i18n.set("en");
      const enNotice = formatPoolRefreshNotice(summary, "en");
      assert.equal(enNotice.tone, "warn");
      assert.match(enNotice.text, /3 succeeded/);
      assert.match(enNotice.text, /1 failed/);
    } finally {
      i18n.set(prevLocale);
    }

    // B15: Gateway rateLimited metadata & account cooldown map to rate_limited (amber) vs hard exhausted (error)
    const gwRateLimited: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-1",
      state: "low",
      rateLimited: true,
      remaining: 18,
      unit: "usd",
      source: "runtime-error",
      checkedAt: new Date(T0).toISOString(),
      resetsAt: new Date(T0 + 90_000).toISOString(),
    };
    const rlDisplay = quotaToDisplaySnapshot(gwRateLimited, T0 + 10_000)!;
    assert.equal(rlDisplay.state, "rate_limited");
    assert.equal(resolveQuotaVisualTone(rlDisplay.state), "warn");

    const rlRecovered = quotaToDisplaySnapshot(gwRateLimited, T0 + 100_000)!;
    assert.equal(rlRecovered.state, "ok");

    const cooldownAccount = makeAccount({
      id: "acc-cool",
      label: "Rate Limited Account",
      poolTier: "cooldown",
      quota: {
        scope: "account",
        scopeId: "acc-cool",
        state: "exhausted",
        source: "runtime-error",
        checkedAt: new Date(T0).toISOString(),
        resetsAt: new Date(T0 + 60_000).toISOString(),
      },
    });
    const accRl = accountQuotaToDisplaySnapshot(cooldownAccount, undefined, T0 + 10_000)!;
    assert.equal(accRl.state, "rate_limited");
    assert.equal(resolveQuotaVisualTone(accRl.state), "warn");
  });

  it("TODO #C: projects Antigravity multi-bucket pools, preserves independent per-window resetsAt, guards unfiltered poolTier, and renders IdentityTreeSidebar per-bucket", () => {
    const H = 3_600_000;
    const D = 24 * H;
    // Every bucket window has a strictly distinct resetsAt
    const rGem5h = new Date(T0 + 4 * H + 30 * 60_000).toISOString();
    const rGem7d = new Date(T0 + 6 * D + 2 * H).toISOString();
    const rArgon7d = new Date(T0 + 5 * D + 18 * H).toISOString();
    const r3p5h = new Date(T0 + 2 * H + 15 * 60_000).toISOString();
    const r3p7d = new Date(T0 + 4 * D + 10 * H).toISOString();

    const r2Gem5h = new Date(T0 + 1 * H + 10 * 60_000).toISOString();
    const r2Gem7d = new Date(T0 + 2 * D + 12 * H).toISOString();
    const r2Argon7d = new Date(T0 + 3 * D + 6 * H).toISOString();
    const r23p5h = new Date(T0 + 3 * H + 40 * 60_000).toISOString();
    const r23p7d = new Date(T0 + 6 * D + 5 * H).toISOString();

    const agyAcc1 = makeAccount({
      id: "agy-1",
      targetId: "antigravity-cli",
      label: "AGY #1",
      priority: 0,
      rank: 1,
      poolTier: "exhausted",
      quota: {
        scope: "account",
        scopeId: "agy-1",
        state: "exhausted",
        source: "adapter-query",
        checkedAt: new Date(T0).toISOString(),
        resetsAt: r3p5h,
        windows: [
          { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 18, resetsAt: rGem5h },
          { key: "gemini-weekly", label: "Gemini 7d", bucket: "gemini", usedPercent: 30, resetsAt: rGem7d },
          { key: "gemini-argon-wtu-weekly", label: "Gemini Argon 7d", bucket: "gemini-argon", usedPercent: 40, resetsAt: rArgon7d },
          { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 100, resetsAt: r3p5h },
          { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 88, resetsAt: r3p7d },
        ],
      },
    });
    const agyAcc2 = makeAccount({
      id: "agy-2",
      targetId: "antigravity-cli",
      label: "AGY #2",
      priority: 1,
      rank: 2,
      poolTier: "exhausted",
      quota: {
        scope: "account",
        scopeId: "agy-2",
        state: "exhausted",
        source: "adapter-query",
        checkedAt: new Date(T0).toISOString(),
        resetsAt: r2Gem5h,
        windows: [
          { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 100, resetsAt: r2Gem5h },
          { key: "gemini-weekly", label: "Gemini 7d", bucket: "gemini", usedPercent: 95, resetsAt: r2Gem7d },
          { key: "gemini-argon-wtu-weekly", label: "Gemini Argon 7d", bucket: "gemini-argon", usedPercent: 20, resetsAt: r2Argon7d },
          { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 25, resetsAt: r23p5h },
          { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 15, resetsAt: r23p7d },
        ],
      },
    });

    // 1. Engine-level (no buckets) keeps all 5 windows with distinct resetsAt
    const fullPool = buildAccountPoolView("antigravity-cli", [agyAcc1, agyAcc2], T0);
    assert.equal(fullPool.inlineItems[0]?.snapshot?.windows?.length, 5);

    // 2. Claude derived pool switches to AGY #2, shows ONLY Claude 5h/7d with Claude's own resetsAt
    const claudePool = buildAccountPoolView("antigravity-cli", [agyAcc1, agyAcc2], T0, ["3p"]);
    assert.equal(claudePool.activeAccount?.id, "agy-2");
    assert.deepEqual(
      claudePool.inlineItems[1]?.snapshot?.windows?.map((w) => [w.key, w.resetsAt]),
      [["3p-5h", r23p5h], ["3p-weekly", r23p7d]],
    );
    assert.equal(claudePool.inlineItems[0]?.state, "exhausted");
    assert.equal(claudePool.inlineItems[0]?.snapshot?.resetsAt, r3p5h);
    assert.notEqual(claudePool.inlineItems[0]?.snapshot?.resetsAt, rGem5h);

    // 3. Gemini derived pool stays on AGY #1, shows ONLY Gemini 5h/7d with Gemini's own resetsAt
    const geminiPool = buildAccountPoolView("antigravity-cli", [agyAcc1, agyAcc2], T0, ["gemini"]);
    assert.equal(geminiPool.activeAccount?.id, "agy-1");
    assert.deepEqual(
      geminiPool.inlineItems[0]?.snapshot?.windows?.map((w) => [w.key, w.resetsAt]),
      [["gemini-5h", rGem5h], ["gemini-weekly", rGem7d]],
    );
    assert.equal(geminiPool.inlineItems[0]?.state, "ok");
    assert.notEqual(geminiPool.inlineItems[0]?.snapshot?.resetsAt, r3p5h);

    // 4. Argon derived pool stays on AGY #1, shows ONLY Gemini Argon 7d with Argon's own resetsAt
    const argonPool = buildAccountPoolView("antigravity-cli", [agyAcc1, agyAcc2], T0, ["gemini-argon"]);
    assert.equal(argonPool.activeAccount?.id, "agy-1");
    assert.deepEqual(
      argonPool.inlineItems[0]?.snapshot?.windows?.map((w) => [w.key, w.resetsAt]),
      [["gemini-argon-wtu-weekly", rArgon7d]],
    );

    // 5. Fixed account with unfiltered poolTier="paid-credits"/"exhausted" must NOT poison Gemini bucket
    const fixedPaidAcc = { ...agyAcc1, poolTier: "paid-credits" as const };
    const fixedGeminiSnap = accountQuotaToDisplaySnapshot(fixedPaidAcc, undefined, T0, ["gemini"])!;
    assert.equal(fixedGeminiSnap.state, "ok");
    assert.equal(fixedGeminiSnap.paidCreditsFallback, undefined);
    assert.deepEqual(fixedGeminiSnap.windows?.map((w) => w.key), ["gemini-5h", "gemini-weekly"]);

    // 6. groupQuotaWindows never folds across different bucket or different resetsAt
    const groupedNoFold = groupQuotaWindows([
      { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", poolId: "shared-id", group: "text", usedPercent: 20, resetsAt: rGem5h },
      { key: "3p-5h", label: "Claude 5h", bucket: "3p", poolId: "shared-id", group: "text", usedPercent: 20, resetsAt: rGem5h },
      { key: "gemini-5h-b", label: "Gemini 5h B", bucket: "gemini", poolId: "shared-id", group: "text", usedPercent: 20, resetsAt: r3p5h },
    ], true);
    assert.equal(groupedNoFold.length, 3);

    // 7. summarizeDisplayQuota never borrows snapshot.resetsAt OR second window resetsAt when first lacks resetsAt (P1-6)
    const noBorrow = summarizeDisplayQuota({
      state: "ok",
      checkedAt: new Date(T0).toISOString(),
      resetsAt: r3p5h,
      windows: [{ key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 20 }],
    }, "zh-CN", T0);
    assert.equal(noBorrow.resetCompact, null);

    const noBorrowSecond = summarizeDisplayQuota({
      state: "exhausted",
      checkedAt: new Date(T0).toISOString(),
      resetsAt: new Date(T0 + 45 * 60_000).toISOString(),
      windows: [
        { key: "spark-5h", label: "Spark 5h", bucket: "spark", usedPercent: 100 },
        { key: "7d", label: "7d", usedPercent: undefined, resetsAt: new Date(T0 + 6 * H).toISOString() },
      ],
    }, "zh-CN", T0);
    assert.equal(noBorrowSecond.text, "Spark 5h 0%");
    assert.equal(noBorrowSecond.resetCompact, null);

    // 7b. summarizeDisplayQuota surfaces contract-aligned low (<=20% remaining) / exhausted bottleneck window & its independent resetsAt
    const opusSum = summarizeDisplayQuota({
      state: "low",
      checkedAt: new Date(T0).toISOString(),
      windows: [
        { key: "5h", label: "5h", usedPercent: 22, resetsAt: new Date(T0 + 3 * H + 5 * 60_000).toISOString() },
        { key: "7d", label: "7d", usedPercent: 28, resetsAt: new Date(T0 + 5 * D + 4 * H).toISOString() },
        { key: "7d-opus", label: "Opus 7d", bucket: "opus", usedPercent: 82, resetsAt: new Date(T0 + 2 * D + 7 * H).toISOString() },
      ],
    }, "zh-CN", T0);
    assert.match(opusSum.text, /^Opus 7d 18% · 5h 78%/);
    assert.equal(opusSum.resetCompact, "2d07h");

    const sparkSum = summarizeDisplayQuota({
      state: "exhausted",
      checkedAt: new Date(T0).toISOString(),
      windows: [
        { key: "5h", label: "5h", usedPercent: 14, resetsAt: new Date(T0 + 4 * H + 12 * 60_000).toISOString() },
        { key: "spark-5h", label: "Spark 5h", bucket: "spark", usedPercent: 100, resetsAt: new Date(T0 + 1 * H + 25 * 60_000).toISOString() },
        { key: "7d", label: "7d", usedPercent: 19, resetsAt: new Date(T0 + 6 * D + 9 * H).toISOString() },
        { key: "spark-7d", label: "Spark 7d", bucket: "spark", usedPercent: 86, resetsAt: new Date(T0 + 3 * D + 14 * H).toISOString() },
      ],
    }, "zh-CN", T0);
    assert.match(sparkSum.text, /^Spark 5h 0% · 5h 86%/);
    assert.equal(sparkSum.resetCompact, "1h25m");

    // 7c. P1-9: resolveHarnessQuotaForIdentity & mergeQuotaOverlayList isolate Desktop 429 family buckets
    const overlay = createQuotaOverlayTracker();
    const deskBase: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "agy-desk",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(T0).toISOString(),
      windows: [{ key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 10, resetsAt: rGem5h }],
    };
    const deskClaude429: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "agy-desk",
      bucket: "claude",
      state: "exhausted",
      source: "runtime-error",
      rateLimited: true,
      checkedAt: new Date(T0 + 1000).toISOString(),
      resetsAt: new Date(T0 + 30 * 60_000).toISOString(),
    };
    recordQuotaOverlay(overlay, "harness", "agy-desk", deskBase);
    recordQuotaOverlay(overlay, "harness", "agy-desk", deskClaude429, "claude");
    const mergedHarnessList = mergeQuotaOverlayList([deskBase], overlay, 0, "harness");
    assert.equal(mergedHarnessList.length, 2);
    const deskMap = new Map<string, UnifiedQuotaSnapshot>();
    for (const q of mergedHarnessList) {
      deskMap.set(q.bucket ? `${q.scopeId}:${q.bucket}` : q.scopeId, q);
    }
    assert.equal(resolveHarnessQuotaForIdentity(deskMap, "agy-desk", "claude-sonnet-4-6", null, T0)?.bucket, "claude");
    assert.equal(resolveHarnessQuotaForIdentity(deskMap, "agy-desk", "gemini-4-neon", null, T0)?.state, "ok");
    assert.equal(resolveHarnessQuotaForIdentity(deskMap, "agy-desk", "gemini-4-neon", deskClaude429, T0)?.bucket, undefined);

    // 8. QuotaMetricGrid shows per-window distinct resetsAt and suppresses competing header topReset
    const nowIso = new Date().toISOString();
    const f1 = new Date(Date.now() + 2 * H + 15 * 60_000).toISOString();
    const f2 = new Date(Date.now() + 4 * D + 10 * H).toISOString();
    const gridHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        title: "剩余额度",
        snapshot: {
          state: "ok",
          checkedAt: nowIso,
          resetsAt: new Date(Date.now() + 45 * 60_000).toISOString(),
          windows: [
            { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 25, resetsAt: f1 },
            { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 15, resetsAt: f2 },
          ],
        },
      }),
    );
    assert.match(gridHtml, /Claude 5h/);
    assert.match(gridHtml, /Claude 7d/);
    assert.doesNotMatch(gridHtml, /sp-qgrid-meta-chip/, "header must not display competing top-level resetsAt when windows have own resetsAt");

    // 8b. Single-bucket identity projection omits redundant bucket prefix; full snapshot expands tooltip title with active tags
    const bucketGridSnapshot = {
      state: "ok" as const,
      checkedAt: nowIso,
      windows: [
        { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 25, resetsAt: f1 },
        { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 15, resetsAt: f2 },
      ],
    };
    const singleGridHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, { title: "剩余额度", snapshot: bucketGridSnapshot, omitBucketPrefix: true }),
    );
    assert.match(singleGridHtml, /title="Claude 5h">5h</);
    assert.match(singleGridHtml, /title="Claude 7d">7d</);
    assert.doesNotMatch(singleGridHtml, />Claude 5h</);
    const fullGridHtml = renderToStaticMarkup(
      createElement(QuotaMetricGrid, {
        title: "剩余额度",
        snapshot: bucketGridSnapshot,
        fullSnapshot: {
          state: "ok",
          checkedAt: nowIso,
          windows: [
            { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 18, resetsAt: f1 },
            { key: "gemini-argon-wtu-weekly", label: "Gemini Argon 7d", bucket: "gemini-argon", usedPercent: 40, resetsAt: f2 },
            { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 25, resetsAt: f1 },
            { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 15, resetsAt: f2 },
          ],
        },
        omitBucketPrefix: true,
      }),
    );
    assert.match(fullGridHtml, /Claude 5h 75% [^"]*\(当前消耗\)/);
    assert.match(fullGridHtml, /Gemini Argon 7d 60%/);
    assert.doesNotMatch(fullGridHtml, /title="Claude 5h">5h</);

    // 9. resolveDraftQuotaBucketsSync priority order: gateway -> catalog -> saved -> rpc
    assert.deepEqual(
      resolveDraftQuotaBucketsSync({ supplyMode: "gateway", targetId: "antigravity-cli", effectiveModel: "claude-sonnet-4-6" }),
      { buckets: undefined, needsRpc: false },
    );
    assert.deepEqual(
      resolveDraftQuotaBucketsSync({
        supplyMode: "account",
        targetId: "antigravity-cli",
        effectiveModel: "claude-sonnet-4-6",
        discoveredModels: [{ id: "claude-sonnet-4-6", quotaBuckets: ["3p"] }],
        savedMatch: true,
        savedQuotaBuckets: ["gemini"],
      }),
      { buckets: ["3p"], needsRpc: false },
    );
    assert.deepEqual(
      resolveDraftQuotaBucketsSync({
        supplyMode: "account",
        targetId: "antigravity-cli",
        effectiveModel: "gemini-4-argon",
        discoveredModels: [],
        savedMatch: true,
        savedQuotaBuckets: ["gemini-argon"],
      }),
      { buckets: ["gemini-argon"], needsRpc: false },
    );
    assert.deepEqual(
      resolveDraftQuotaBucketsSync({
        supplyMode: "account",
        targetId: "antigravity-cli",
        effectiveModel: "custom-lab-x1",
        discoveredModels: [{ id: "gemini-4-neon", quotaBuckets: ["gemini"] }],
        savedMatch: false,
      }),
      { buckets: undefined, needsRpc: true },
    );

    // 10. IdentityTreeSidebar renders distinct bucket-scoped pool summaries per derived identity
    const nowAcc1 = {
      ...agyAcc1,
      quota: {
        ...agyAcc1.quota!,
        checkedAt: nowIso,
        resetsAt: f1,
        windows: agyAcc1.quota!.windows!.map((w, i) => ({
          ...w,
          resetsAt: new Date(Date.now() + (i + 2) * H).toISOString(),
        })),
      },
    };
    const nowAcc2 = {
      ...agyAcc2,
      quota: {
        ...agyAcc2.quota!,
        checkedAt: nowIso,
        resetsAt: f2,
        windows: agyAcc2.quota!.windows!.map((w, i) => ({
          ...w,
          resetsAt: new Date(Date.now() + (i + 7) * H).toISOString(),
        })),
      },
    };
    const sidebarHtml = renderToStaticMarkup(
      createElement(IdentityTreeSidebar, {
        harnesses: [
          {
            id: "agy-main",
            name: "Antigravity CLI",
            targetId: "antigravity-cli",
            entryPath: "/usr/local/bin/agy",
            resolvedEntry: "/usr/local/bin/agy",
            available: true,
            granted: true,
            usedBy: [],
          },
        ],
        identities: [
          normalizeWorkbenchItem({
            ref: { identity: "agy-claude" },
            id: "agy-claude",
            default: false,
            name: "Claude 身份",
            harnessId: "agy-main",
            targetId: "antigravity-cli",
            accountPool: true,
            model: "claude-sonnet-4-6",
            quotaBuckets: ["3p"],
            userTags: [],
            fromMarket: false,
            marketCategories: [],
            issues: [],
            document: { specVersion: "1", harness: "agy-main", accountPool: true, model: "claude-sonnet-4-6" },
          }),
          normalizeWorkbenchItem({
            ref: { identity: "agy-gemini" },
            id: "agy-gemini",
            default: false,
            name: "Gemini 身份",
            harnessId: "agy-main",
            targetId: "antigravity-cli",
            accountPool: true,
            model: "gemini-4-neon",
            quotaBuckets: ["gemini"],
            userTags: [],
            fromMarket: false,
            marketCategories: [],
            issues: [],
            document: { specVersion: "1", harness: "agy-main", accountPool: true, model: "gemini-4-neon" },
          }),
          normalizeWorkbenchItem({
            ref: { identity: "agy-argon" },
            id: "agy-argon",
            default: false,
            name: "Argon 身份",
            harnessId: "agy-main",
            targetId: "antigravity-cli",
            accountPool: true,
            model: "gemini-4-argon",
            quotaBuckets: ["gemini-argon"],
            userTags: [],
            fromMarket: false,
            marketCategories: [],
            issues: [],
            document: { specVersion: "1", harness: "agy-main", accountPool: true, model: "gemini-4-argon" },
          }),
        ],
        accounts: [nowAcc1, nowAcc2],
        accountsById: new Map([[nowAcc1.id, nowAcc1], [nowAcc2.id, nowAcc2]]),
        gatewaysById: new Map(),
        allTags: [],
        selection: null,
        loading: false,
        filter: { query: "", values: {} },
        onFilterChange: () => {},
        onSelectBase: () => {},
        onSelectDerived: () => {},
        onCreateDerived: () => {},
        onScanHarness: () => {},
        onRegisterHarness: () => {},
        onRefresh: () => {},
        onQuickLaunch: () => {},
      }),
    );
    // Single-bucket derived identities omit redundant bucket prefixes (5h/7d only)
    assert.match(sidebarHtml, /#2 · 5h 75% · 7d 85%/);
    assert.doesNotMatch(sidebarHtml, /Claude 5h|Claude 7d|Gemini 5h|Gemini 7d|Gemini Argon 7d/);
    assert.match(sidebarHtml, /#1 · 5h 82% · 7d 70%/);
    assert.match(sidebarHtml, /#1 · 7d 60%/);
  });

  it("AE: quota refresh fallback only mentions the retained cache when one exists, in zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      for (const [scope, fallbackZh, noCacheZh, fallbackEn, noCacheEn] of [
        ["harnessAccounts", /已保留上次缓存/, /暂未获取到额度记录/, /last cached data/, /No quota data available yet/],
        ["harness", /已保留上次缓存/, /暂未获取到额度记录/, /last cached data/, /No quota data available yet/],
        ["identity", /已保留上次缓存/, /暂未获取到额度记录/, /last cached data/, /No quota data available yet/],
      ] as const) {
        i18n.set("zh-CN");
        const cached = formatQuotaRefreshFallback(true, scope);
        assert.equal(cached.tone, "warn");
        assert.match(cached.text, fallbackZh);
        assert.doesNotMatch(cached.text, /暂未获取到额度记录/);
        const uncached = formatQuotaRefreshFallback(false, scope);
        assert.equal(uncached.tone, "warn");
        assert.match(uncached.text, noCacheZh);
        assert.doesNotMatch(uncached.text, /已保留上次缓存/);

        i18n.set("en");
        assert.match(formatQuotaRefreshFallback(true, scope).text, fallbackEn);
        assert.match(formatQuotaRefreshFallback(false, scope).text, noCacheEn);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("AE: pool refresh notice distinguishes accounts with no cache from accounts that kept last cache", () => {
    const prevLocale = i18n.get();
    try {
      const noCacheSummary = summarizePoolRefreshResults(
        [{ accountId: "fresh", snapshot: null }, { accountId: "fresh-2", snapshot: null }],
        (accountId) => accountId === "cached",
      );
      assert.equal(noCacheSummary.retainedCache, 0);
      i18n.set("zh-CN");
      assert.match(formatPoolRefreshNotice(noCacheSummary, "zh-CN").text, /暂未获取到额度记录/);
      assert.doesNotMatch(formatPoolRefreshNotice(noCacheSummary, "zh-CN").text, /已保留/);
      i18n.set("en");
      assert.match(formatPoolRefreshNotice(noCacheSummary, "en").text, /No quota data available yet/);

      const cachedSummary = summarizePoolRefreshResults(
        [{ accountId: "cached", snapshot: null }],
        () => true,
      );
      assert.equal(cachedSummary.retainedCache, 1);
      i18n.set("zh-CN");
      assert.match(formatPoolRefreshNotice(cachedSummary, "zh-CN").text, /已保留 1 个账号的上次缓存/);
      i18n.set("en");
      assert.match(formatPoolRefreshNotice(cachedSummary, "en").text, /kept the last cached data for 1 accounts/);

      const mixed = summarizePoolRefreshResults(
        [{ accountId: "cached", snapshot: null }, { accountId: "fresh", snapshot: null }],
        (accountId) => accountId === "cached",
      );
      i18n.set("zh-CN");
      const mixedZh = formatPoolRefreshNotice(mixed, "zh-CN").text;
      assert.match(mixedZh, /已保留上次缓存/);
      assert.match(mixedZh, /暂未获取到额度记录/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("unifies manual refresh freshness across summarizePoolRefreshResults, classifyManualQuotaRefreshResult, resolveQuotaRefreshPhase, and batch notices", () => {
    const prevLocale = i18n.get();
    try {
      const t0 = new Date(T0).toISOString();
      const t1 = new Date(T1).toISOString();
      const oldSnap: UnifiedQuotaSnapshot = {
        scope: "account",
        scopeId: "acc-1",
        state: "ok",
        source: "adapter-query",
        checkedAt: t0,
      };
      const freshSnap: UnifiedQuotaSnapshot = { ...oldSnap, scopeId: "acc-2", checkedAt: t1 };
      const staleSnap: UnifiedQuotaSnapshot = { ...oldSnap, scopeId: "acc-3", stale: true, errorKind: "transient" };
      const authErrSnap: UnifiedQuotaSnapshot = {
        scope: "account",
        scopeId: "acc-4",
        state: "unknown",
        source: "adapter-query",
        checkedAt: t1,
        errorKind: "auth",
      };

      // Unchanged checkedAt cached snapshot must NOT be counted as succeeded
      const prevChecked = new Map<string, string | null>([
        ["acc-1", t0],
        ["acc-2", t0],
        ["acc-3", t0],
        ["acc-4", null],
      ]);
      const unchangedSummary = summarizePoolRefreshResults(
        [{ accountId: "acc-1", snapshot: oldSnap }],
        (id) => id === "acc-1",
        prevChecked,
      );
      assert.deepEqual(unchangedSummary, { total: 1, succeeded: 0, failed: 0, empty: 1, retainedCache: 1 });
      assert.equal(poolRefreshSummaryToButtonResult(unchangedSummary), "unchanged");
      i18n.set("zh-CN");
      assert.equal(formatPoolRefreshNotice(unchangedSummary, "zh-CN").tone, "warn");
      assert.match(formatPoolRefreshNotice(unchangedSummary, "zh-CN").text, /未取得最新额度，已保留 1 个账号的上次缓存/);

      // Stale fallback and deterministic auth error classified accurately alongside fresh result
      const mixedPool = summarizePoolRefreshResults(
        [
          { accountId: "acc-1", snapshot: oldSnap },
          { accountId: "acc-2", snapshot: freshSnap },
          { accountId: "acc-3", snapshot: staleSnap },
          { accountId: "acc-4", snapshot: authErrSnap },
        ],
        (id) => id !== "acc-4",
        prevChecked,
      );
      assert.deepEqual(mixedPool, { total: 4, succeeded: 1, failed: 1, empty: 2, retainedCache: 2 });
      // Partial refresh (any failed/retained/empty) must NOT light up green "refreshed"
      assert.equal(poolRefreshSummaryToButtonResult(mixedPool), "unchanged");
      assert.equal(
        poolRefreshSummaryToButtonResult({ total: 4, succeeded: 3, failed: 0, empty: 1, retainedCache: 1 }),
        "unchanged",
      );
      assert.equal(
        poolRefreshSummaryToButtonResult({ total: 2, succeeded: 2, failed: 0, empty: 0, retainedCache: 0 }),
        "refreshed",
      );

      // All-failed summary returns error button state
      const allFailed = summarizePoolRefreshResults(
        [{ accountId: "acc-4", snapshot: authErrSnap }],
        () => false,
        prevChecked,
      );
      assert.deepEqual(allFailed, { total: 1, succeeded: 0, failed: 1, empty: 0, retainedCache: 0 });
      assert.equal(poolRefreshSummaryToButtonResult(allFailed), "error");

      // Single-item classification & button phase resolution
      assert.equal(classifyManualQuotaRefreshResult(oldSnap, t0), "unchanged");
      assert.equal(classifyManualQuotaRefreshResult(staleSnap, t0), "unchanged");
      assert.equal(classifyManualQuotaRefreshResult(authErrSnap, null), "error");
      assert.equal(classifyManualQuotaRefreshResult(freshSnap, t0), "refreshed");

      assert.equal(resolveQuotaRefreshPhase("refreshed"), "ok");
      assert.equal(resolveQuotaRefreshPhase("unchanged"), "unchanged");
      assert.equal(resolveQuotaRefreshPhase("error"), "error");
      assert.equal(resolveQuotaRefreshPhase(undefined), "unchanged");
      assert.equal(resolveQuotaRefreshPhase(null), "unchanged");
      assert.equal(resolveQuotaRefreshPhase(oldSnap, t0), "unchanged");
      assert.equal(resolveQuotaRefreshPhase(freshSnap, t0), "ok");
      assert.equal(resolveQuotaRefreshPhase(authErrSnap, null), "error");

      // Batch notices in zh-CN and en
      i18n.set("zh-CN");
      assert.equal(formatBatchQuotaRefreshNotice({ total: 2, succeeded: 0, failed: 0, empty: 2, retainedCache: 2 }, "zh-CN").tone, "warn");
      assert.match(formatBatchQuotaRefreshNotice({ total: 2, succeeded: 0, failed: 0, empty: 2, retainedCache: 2 }, "zh-CN").text, /已保留 2 项上次缓存/);
      assert.equal(formatBatchQuotaRefreshNotice({ total: 2, succeeded: 2, failed: 0, empty: 0, retainedCache: 0 }, "zh-CN").tone, "ok");
      i18n.set("en");
      assert.match(formatBatchQuotaRefreshNotice({ total: 2, succeeded: 0, failed: 0, empty: 2, retainedCache: 2 }, "en").text, /kept the last cached data for 2 items/);
      assert.match(formatBatchQuotaRefreshNotice({ total: 2, succeeded: 1, failed: 1, empty: 0, retainedCache: 0 }, "en").text, /1 updated, 1 failed/);

      // Stale / transient fallback snapshots downgrade visual tone & status label to honest warn/cached (never green OK)
      i18n.set("zh-CN");
      assert.equal(resolveQuotaVisualTone("ok", { stale: true, errorKind: "transient" }), "warn");
      assert.equal(resolveQuotaStatusTone("ok", { stale: true }), "waiting");
      assert.equal(formatQuotaDisplayStateLabel({ state: "ok", stale: true, errorKind: "transient" }), "上次缓存");
      assert.equal(formatQuotaDisplayStateLabel({ state: "exhausted", stale: true }), "已耗尽");
      assert.equal(formatQuotaDisplayStateLabel({ state: "unknown", errorKind: "auth" }), "凭据异常");
      const staleSummary = summarizeDisplayQuota(
        {
          scope: "account",
          scopeId: "acc-stale",
          state: "ok",
          stale: true,
          errorKind: "transient",
          source: "harness-event",
          checkedAt: t0,
          windows: [{ key: "5h", usedPercent: 74 }],
        },
        "zh-CN",
        T1,
      );
      assert.equal(staleSummary.tone, "warn");
      assert.equal(staleSummary.text, "5h 26%");

      i18n.set("en");
      assert.equal(formatQuotaDisplayStateLabel({ state: "ok", stale: true, errorKind: "transient" }), "Cached");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("B03: accountQuotaToDisplaySnapshot projects shared baseline for unbucketed models when Spark bucket is hard-exhausted", () => {
    const sharedReset = new Date(T0 + 600_000).toISOString();
    const sparkReset = new Date(T0 + 120_000).toISOString();
    const mixedCodexAccount = makeAccount({
      id: "codex-mixed",
      targetId: "codex-cli",
      label: "Codex Mixed",
      poolTier: "paid-credits",
      quota: {
        scope: "account",
        scopeId: "codex-mixed",
        state: "exhausted",
        source: "adapter-query",
        checkedAt: new Date(T0).toISOString(),
        resetsAt: sharedReset,
        remaining: 15,
        unit: "usd",
        paidCreditsAvailable: true,
        runtimeErrorBuckets: ["spark"],
        windows: [
          { key: "5h", label: "5h", usedPercent: 100, resetsAt: sharedReset },
          { key: "spark-5h", label: "Spark 5h", bucket: "spark", usedPercent: 100, status: "exhausted", resetsAt: sparkReset },
        ],
      },
    });

    // Unbucketed model (e.g. gpt-5.4) must project shared baseline (low + paidCreditsFallback), NOT Spark exhausted
    const unbucketed = accountQuotaToDisplaySnapshot(mixedCodexAccount, "paid-credits", T0 + 10_000, undefined)!;
    assert.equal(unbucketed.state, "low");
    assert.equal(unbucketed.paidCreditsFallback, true);
    assert.equal(unbucketed.fullSnapshot?.windows?.length, 2, "fullSnapshot keeps all windows for tooltip");

    // Explicit non-spark bucket aligns with shared baseline
    const codexBucket = accountQuotaToDisplaySnapshot(mixedCodexAccount, "paid-credits", T0 + 10_000, ["codex"])!;
    assert.equal(codexBucket.state, "low");
    assert.equal(codexBucket.paidCreditsFallback, true);

    // Explicit spark bucket remains rate_limited with no paidCreditsFallback
    const sparkBucket = accountQuotaToDisplaySnapshot(mixedCodexAccount, "cooldown", T0 + 10_000, ["spark"])!;
    assert.equal(sparkBucket.state, "rate_limited");
    assert.equal(sparkBucket.paidCreditsFallback, undefined);
  });
});
