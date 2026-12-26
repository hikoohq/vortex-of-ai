import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import {
  AccountQuotaSlot,
  CompactQuotaStrip,
  buildQuotaTooltipWindows,
  formatBurnRateHint,
  formatCompactResetSlot,
  formatCurrencyAmountIntl,
  formatQuotaMessage,
  formatQuotaTooltipWindowsText,
  groupQuotaWindows,
  hasVisibleQuota,
  isSafeHttpsUrl,
  middleTruncateText,
  nextQuotaExpiryMs,
  projectQuotaForDisplay,
  selectCompactQuotaRows,
  summarizeQuotaSnapshot,
  windowRemainingPercent,
  type QuotaSnapshotDisplay,
} from "./quota-display.js";
import { shouldOmitQuotaBucketPrefix, stripQuotaWindowBucketPrefix } from "./quota-window-labels.js";

const T0 = Date.parse("2026-12-04T10:00:00.000Z");
const T1 = Date.parse("2026-12-04T12:00:00.000Z");
const T2 = Date.parse("2026-12-04T18:00:00.000Z");

function makeSnapshot(patch: Partial<UnifiedQuotaSnapshot>): UnifiedQuotaSnapshot {
  return {
    scope: "harness",
    scopeId: "codex-local",
    state: "ok",
    source: "adapter-query",
    checkedAt: new Date(T0).toISOString(),
    ...patch,
  };
}

describe("#1 quota-display projection & upstream 429 message preservation", () => {
  it("preserves paid-credits low across partial window expiry and clears stale message when all full windows expire", () => {
    const paid = makeSnapshot({
      state: "low",
      remaining: 53262,
      unit: "credits",
      message: "订阅窗口已满，当前消耗付费积分",
      resetsAt: new Date(T1).toISOString(),
      windows: [
        { key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "7d", usedPercent: 100, resetsAt: new Date(T2).toISOString() },
      ],
    });

    // After 5h expires, periodic 5h is preserved as reset/full while 7d is still 100% -> must remain low with message intact.
    const partial = projectQuotaForDisplay(paid, T1 + 1000)!;
    assert.equal(partial.state, "low");
    assert.equal(partial.windows?.length, 2);
    assert.deepEqual(partial.windows?.[0], { key: "5h", usedPercent: 0, resetElapsed: true });
    assert.equal(partial.windows?.[1].key, "7d");
    assert.equal(partial.windows?.[1].usedPercent, 100);
    assert.equal(partial.resetsAt, new Date(T2).toISOString());
    assert.equal(partial.message, "订阅窗口已满，当前消耗付费积分");

    // After 7d also expires -> recovers to ok, drops stale full-window message, and keeps both periodic windows reset/full.
    const recovered = projectQuotaForDisplay(paid, T2 + 1000)!;
    assert.equal(recovered.state, "ok");
    assert.deepEqual(recovered.windows, [
      { key: "5h", usedPercent: 0, resetElapsed: true },
      { key: "7d", usedPercent: 0, resetElapsed: true },
    ]);
    assert.equal(recovered.resetsAt, undefined);
    assert.equal(recovered.message, undefined);
    // Projection must be idempotent once periodic windows have reset.
    assert.deepEqual(projectQuotaForDisplay(recovered, T2 + 60_000), recovered);
  });

  it("preserves expired periodic subscription windows as reset/full while dropping expired transient rate-limit windows", () => {
    const mixed = makeSnapshot({
      state: "exhausted",
      resetsAt: new Date(T1).toISOString(),
      windows: [
        { key: "5h", windowMinutes: 300, usedPercent: 100, remaining: 0, limit: 100, unit: "requests", resetsAt: new Date(T1).toISOString() },
        { key: "7d", windowMinutes: 10080, usedPercent: 35, resetsAt: new Date(T2).toISOString() },
        { key: "30d", usedPercent: 90, remaining: 10, resetsAt: new Date(T1).toISOString() },
        { key: "rpm", unit: "requests", remaining: 0, limit: 60, usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "tpm", unit: "tokens", remaining: 0, limit: 10_000, usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "burst", windowMinutes: 15, usedPercent: 100, resetsAt: new Date(T1).toISOString() },
      ],
    });
    const projected = projectQuotaForDisplay(mixed, T1 + 1000)!;
    assert.equal(projected.state, "ok");
    assert.equal(projected.resetsAt, new Date(T2).toISOString());
    assert.deepEqual(projected.windows, [
      { key: "5h", windowMinutes: 300, usedPercent: 0, remaining: 100, limit: 100, unit: "requests", resetElapsed: true },
      { key: "7d", windowMinutes: 10080, usedPercent: 35, resetsAt: new Date(T2).toISOString() },
      { key: "30d", usedPercent: 0, resetElapsed: true },
    ]);
    const grouped = groupQuotaWindows(projected.windows);
    const fiveH = grouped.find((row) => row.key === "5h")!;
    assert.equal(fiveH.remainingPct, 100);
    assert.equal(fiveH.resetElapsed, true);
    assert.equal(grouped.find((row) => row.key === "7d")?.resetElapsed, undefined);
    // Idempotent on re-projection
    assert.deepEqual(projectQuotaForDisplay(projected, T1 + 5000), projected);
  });

  it("preserves unlimited-credits low structurally without Chinese message matching and localizes paid fallback", () => {
    const unlimited = makeSnapshot({
      state: "low",
      message: "Paid credits active",
      resetsAt: new Date(T1).toISOString(),
      windows: [
        { key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "7d", usedPercent: 100, resetsAt: new Date(T2).toISOString() },
      ],
    });
    const partial = projectQuotaForDisplay(unlimited, T1 + 1000)!;
    assert.deepEqual([partial.state, partial.message], ["low", "Paid credits active"]);
    const recovered = projectQuotaForDisplay(unlimited, T2 + 1000)!;
    assert.deepEqual([recovered.state, recovered.message], ["ok", undefined]);
    const prev = i18n.get();
    try {
      i18n.set("en");
      assert.equal(formatQuotaMessage(makeSnapshot({ state: "low", message: "订阅窗口已满，当前消耗付费积分" })), "Subscription window full — using paid credits");
    } finally {
      i18n.set(prev);
    }
  });

  it("does NOT bypass exhaustion for zero-balance credits or runtime-error snapshots", () => {
    const zeroBalance = makeSnapshot({
      state: "low",
      remaining: 0,
      unit: "credits",
      message: "订阅窗口已满，当前消耗付费积分",
      resetsAt: new Date(T1).toISOString(),
      windows: [
        { key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "7d", usedPercent: 100, resetsAt: new Date(T2).toISOString() },
      ],
    });
    assert.equal(projectQuotaForDisplay(zeroBalance, T1 + 1000)?.state, "exhausted");

    const runtimeErr = makeSnapshot({
      state: "low",
      source: "runtime-error",
      remaining: 500,
      unit: "credits",
      resetsAt: new Date(T1).toISOString(),
      windows: [
        { key: "5h", usedPercent: 100, resetsAt: new Date(T1).toISOString() },
        { key: "7d", usedPercent: 100, resetsAt: new Date(T2).toISOString() },
      ],
    });
    assert.equal(projectQuotaForDisplay(runtimeErr, T1 + 1000)?.state, "exhausted");
  });

  it("applies default 120s TTL recovery to runtime-error without resetsAt and preserves specific upstream 429 reasons", () => {
    const noReset429 = makeSnapshot({
      source: "runtime-error",
      state: "exhausted",
      message: "OpenCode Go usage limit reached (monthly, resets in 5d 17h)",
    });

    // Within 120s TTL -> stays exhausted and preserves upstream summary verbatim.
    const active = projectQuotaForDisplay(noReset429, T0 + 60_000)!;
    assert.equal(active.state, "exhausted");
    assert.equal(
      formatQuotaMessage(active),
      "OpenCode Go usage limit reached (monthly, resets in 5d 17h)",
    );
    assert.match(
      summarizeQuotaSnapshot(noReset429, "zh-CN", T0 + 60_000).tooltip,
      /OpenCode Go usage limit reached/,
    );

    // Past 120s TTL -> recovers to ok and drops error message.
    const expired = projectQuotaForDisplay(noReset429, T0 + 120_000)!;
    assert.equal(expired.state, "ok");
    assert.equal(expired.message, undefined);
    assert.equal(nextQuotaExpiryMs(active, T0 + 60_000), T0 + 120_000);
    assert.equal(nextQuotaExpiryMs(expired, T0 + 120_000), null);
    assert.equal(nextQuotaExpiryMs(makeSnapshot({ resetsAt: new Date(T0 + 7 * 86_400_000).toISOString() }), T0), null);

    // Generic bare rate-limit strings still localize cleanly.
    assert.equal(
      formatQuotaMessage(makeSnapshot({ source: "runtime-error", state: "exhausted", message: "HTTP 429" })),
      "触发限流（HTTP 429）",
    );
    assert.equal(
      formatQuotaMessage(makeSnapshot({ source: "runtime-error", state: "exhausted", message: "Claude Code 触发限流（429）" })),
      "Claude Code 触发限流（429）",
    );
  });

  it("formats #B2 explicit quota labels across exhausted, paid-credits fallback, low window, and low balance (ZH & EN)", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        summarizeQuotaSnapshot(
          makeSnapshot({ state: "exhausted", windows: [{ key: "5h", usedPercent: 100 }] }),
          "zh-CN",
          T0,
        ).label,
        "已耗尽 · 5h 已用 100%",
      );
      assert.equal(
        summarizeQuotaSnapshot(makeSnapshot({ state: "exhausted" }), "zh-CN", T0).label,
        "已耗尽",
      );
      const paidSummary = summarizeQuotaSnapshot(
        makeSnapshot({
          state: "low",
          remaining: 250,
          unit: "credits",
          message: "订阅窗口已满，当前消耗付费积分",
          windows: [{ key: "5h", usedPercent: 100 }],
        }),
        "zh-CN",
        T0,
      );
      assert.equal(paidSummary.paidFallback, true);
      assert.equal(paidSummary.label, "5h 已用 100%（使用付费积分）");
      assert.equal(
        summarizeQuotaSnapshot(
          makeSnapshot({ state: "low", windows: [{ key: "5h", usedPercent: 85 }] }),
          "zh-CN",
          T0,
        ).label,
        "5h 已用 85%",
      );
      assert.equal(
        summarizeQuotaSnapshot(
          makeSnapshot({ state: "low", remaining: 1.2, unit: "usd" }),
          "zh-CN",
          T0,
        ).label,
        "余额偏低 $1.2",
      );

      i18n.set("en");
      assert.equal(
        summarizeQuotaSnapshot(
          makeSnapshot({ state: "exhausted", windows: [{ key: "5h", usedPercent: 100 }] }),
          "en",
          T0,
        ).label,
        "Exhausted · 5h 100% used",
      );
      assert.equal(
        summarizeQuotaSnapshot(
          makeSnapshot({
            state: "low",
            remaining: 250,
            unit: "credits",
            windows: [{ key: "5h", usedPercent: 100 }],
          }),
          "en",
          T0,
        ).label,
        "5h 100% used (paid credits)",
      );
      assert.equal(
        summarizeQuotaSnapshot(
          makeSnapshot({ state: "low", windows: [{ key: "5h", usedPercent: 85 }] }),
          "en",
          T0,
        ).label,
        "5h 85% used",
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("supports 0.3.12 remaining %, clamped outliers, 52px ResetSlot, grouped <=2-row folding, burn-rate, and https consoleUrl guard", () => {
    // Remaining % clamping for extreme values (142% / -3%)
    const over = windowRemainingPercent({ key: "5h", remaining: 142, limit: 100 });
    assert.deepEqual(over, { clamped: 100, raw: 142, outOfRange: true });
    const under = windowRemainingPercent({ key: "5h", usedPercent: 103 });
    assert.deepEqual(under, { clamped: 0, raw: -3, outOfRange: true });

    // Compact 52px ResetSlot auto-blanks when 100% remaining or expired
    assert.equal(formatCompactResetSlot(new Date(T0 + 2 * 3_600_000 + 15 * 60_000).toISOString(), T0, 62), "2h15m");
    assert.equal(formatCompactResetSlot(new Date(T0 + 76 * 3_600_000).toISOString(), T0, 40), "3d04h");
    assert.equal(formatCompactResetSlot(new Date(T0 + 30 * 60_000).toISOString(), T0, 100), null);
    assert.equal(formatCompactResetSlot(new Date(T0 - 1000).toISOString(), T0, 50), null);

    // Grouped multi-window folding & <=2 non-jumping compact row selection (e.g. Gemini + 3P 5-bucket layout)
    const grouped = groupQuotaWindows(
      [
        { key: "gemini-weekly", label: "Gemini 周", group: "gemini", usedPercent: 40, resetsAt: new Date(T2).toISOString() },
        { key: "gemini-5h", label: "Gemini 5h", group: "gemini", poolId: "gem-5h", usedPercent: 25, models: ["gemini-pro", "gemini-flash"], resetsAt: new Date(T1).toISOString() },
        { key: "gemini-5h-alt", label: "Gemini Flash 5h", group: "gemini", poolId: "gem-5h", usedPercent: 25, models: ["gemini-lite"], resetsAt: new Date(T1).toISOString() },
        { key: "3p-5h", label: "3P 5h", group: "3p", usedPercent: 84, resetsAt: new Date(T1).toISOString() },
        { key: "3p-weekly", label: "3P 周", group: "3p", usedPercent: 60, resetsAt: new Date(T2).toISOString() },
      ],
      true,
    );
    assert.equal(grouped.length, 4);
    const gem5h = grouped.find((g) => g.key === "gemini-5h")!;
    assert.equal(gem5h.memberCount, 3);
    assert.deepEqual(gem5h.sharedModels, ["gemini-pro", "gemini-flash", "gemini-lite"]);
    assert.equal(gem5h.remainingPct, 75);
    assert.equal(gem5h.tone, "ok");

    const compact = selectCompactQuotaRows(grouped, 2);
    assert.equal(compact.visible.length, 2);
    assert.equal(compact.hiddenCount, 2);
    assert.deepEqual(compact.visible.map((r) => r.group), ["gemini", "3p"]);
    assert.equal(compact.visible[1].tone, "warn"); // 16% remaining <= 20%

    // Strict https-only consoleUrl guard
    assert.equal(isSafeHttpsUrl("https://cloud.siliconflow.cn/account"), true);
    assert.equal(isSafeHttpsUrl("http://insecure.example.com"), false);
    assert.equal(isSafeHttpsUrl("javascript:alert(1)"), false);
    assert.equal(isSafeHttpsUrl("data:text/html,hi"), false);
    assert.equal(isSafeHttpsUrl("https://user:pass@example.com/install"), false);

    // Visibility for dual-channel error / stale snapshots
    const retiredSnap: QuotaSnapshotDisplay = {
      ...makeSnapshot({ state: "unknown" }),
      errorKind: "retired",
      consoleUrl: "https://cloud.siliconflow.cn/",
    };
    assert.equal(hasVisibleQuota(retiredSnap, T0), true);

    // Burn-rate hint & Intl currency formatting & middle truncation
    const burnText = formatBurnRateHint(
      { percentPerHour: 24, projectedExhaustedAt: new Date(T0 + 40 * 60_000).toISOString(), confidence: "high" },
      T0,
    );
    assert.ok(burnText && burnText.includes("40m"));
    assert.match(formatCurrencyAmountIntl(12345678.9, "usd", "en-US"), /12,345,678\.90/);
    const email = "bartholomew.fitzgerald@northwind-industries-holdings.example.com";
    const truncated = middleTruncateText(email, 38);
    assert.equal(truncated.length, 38);
    assert.ok(truncated.includes("…") && truncated.endsWith("example.com"));

    // BULL-P1-5: non-periodic short window without resetsAt expires via checkedAt + windowMinutes; periodic without resetsAt stays
    const shortNoReset = makeSnapshot({
      state: "exhausted",
      checkedAt: new Date(T0).toISOString(),
      windows: [
        { key: "burst-15m", windowMinutes: 15, usedPercent: 100 },
        { key: "5h", windowMinutes: 300, usedPercent: 35 },
      ],
    });
    const afterOneHour = projectQuotaForDisplay(shortNoReset, T0 + 3_600_000)!;
    assert.equal(afterOneHour.state, "ok");
    assert.deepEqual(afterOneHour.windows, [{ key: "5h", windowMinutes: 300, usedPercent: 35 }]);
  });

  it("omits redundant bucket prefixes only for single-bucket identity projections and keeps full prefixes for multi-bucket views and full-bucket tooltips", () => {
    const H = 3_600_000;
    const D = 24 * H;
    const fullWindows = [
      { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 18, resetsAt: new Date(T0 + 4 * H).toISOString() },
      { key: "gemini-weekly", label: "Gemini 7d", bucket: "gemini", usedPercent: 30, resetsAt: new Date(T0 + 6 * D).toISOString() },
      { key: "gemini-argon-wtu-weekly", label: "Gemini Argon 7d", bucket: "gemini-argon", usedPercent: 40, resetsAt: new Date(T0 + 5 * D).toISOString() },
      { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 100, resetsAt: new Date(T0 + 2 * H).toISOString() },
      { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 88, resetsAt: new Date(T0 + 4 * D).toISOString() },
    ];

    // 1. Generic single-bucket rule: all visible windows share one declared bucket
    assert.equal(shouldOmitQuotaBucketPrefix(fullWindows, ["gemini"]), true);
    assert.equal(shouldOmitQuotaBucketPrefix(fullWindows, ["3p"]), true);
    assert.equal(shouldOmitQuotaBucketPrefix(fullWindows, ["gemini-argon"]), true);
    // Multi-bucket / engine-level / unknown-model fallback keep prefixes
    assert.equal(shouldOmitQuotaBucketPrefix(fullWindows), false);
    assert.equal(shouldOmitQuotaBucketPrefix(fullWindows, ["gemini", "3p"]), false);
    // Shared windows (no bucket) coexisting with a dedicated sub-bucket keep prefixes (Claude Code 5h/7d + Opus 7d)
    const sharedPlusDedicated = [
      { key: "5h", label: "5h" },
      { key: "7d", label: "7d" },
      { key: "7d-opus", label: "Opus 7d", bucket: "opus" },
    ];
    assert.equal(shouldOmitQuotaBucketPrefix(sharedPlusDedicated, ["opus"]), false);
    assert.equal(shouldOmitQuotaBucketPrefix(sharedPlusDedicated), false);
    assert.equal(shouldOmitQuotaBucketPrefix([]), false);

    assert.equal(stripQuotaWindowBucketPrefix("Gemini 5h"), "5h");
    assert.equal(stripQuotaWindowBucketPrefix("Claude 7d"), "7d");
    assert.equal(stripQuotaWindowBucketPrefix("Gemini Argon 7d"), "7d");
    assert.equal(stripQuotaWindowBucketPrefix("第三方 5h"), "5h");
    assert.equal(stripQuotaWindowBucketPrefix("5h"), "5h");

    // 2. groupQuotaWindows: single-bucket projection renders bare 5h/7d, multi-bucket keeps full prefixes
    const single = groupQuotaWindows(fullWindows.filter((w) => w.bucket === "gemini"), false, { omitBucketPrefix: true });
    assert.deepEqual(single.map((row) => row.label), ["5h", "7d"]);
    assert.deepEqual(single.map((row) => row.fullLabel), ["Gemini 5h", "Gemini 7d"]);
    const multi = groupQuotaWindows(fullWindows);
    assert.deepEqual(multi.map((row) => row.label), [
      "Gemini 5h", "Claude 5h", "Gemini 7d", "Gemini Argon 7d", "Claude 7d",
    ]);

    // 3. Full-bucket hover tooltip expands untrimmed snapshot: full prefixes, active windows pinned first, independent resets
    const projected = { ...makeSnapshot({ state: "exhausted", windows: fullWindows.filter((w) => w.bucket === "3p") }) };
    const fullSnap = makeSnapshot({ state: "exhausted", windows: fullWindows });
    const tip = buildQuotaTooltipWindows(projected, fullSnap, T0);
    assert.equal(tip.expanded, true);
    assert.equal(tip.rows.length, 5);
    assert.deepEqual(tip.rows.slice(0, 2).map((row) => row.key), ["3p-5h", "3p-weekly"]);
    assert.deepEqual(tip.rows.map((row) => row.active), [true, true, false, false, false]);
    assert.deepEqual(tip.rows.map((row) => row.label), [
      "Claude 5h", "Claude 7d", "Gemini 5h", "Gemini 7d", "Gemini Argon 7d",
    ]);
    const text = formatQuotaTooltipWindowsText(tip.rows, T0);
    assert.match(text, /^Claude 5h 0% 2h00m \(当前消耗\) · Claude 7d 12% 4d00h \(当前消耗\)/);
    assert.match(text, /Gemini 5h 82% 4h00m/);
    assert.match(text, /Gemini Argon 7d 60% 5d00h/);
    // Distinct per-window reset countdowns preserved
    assert.equal(tip.rows.find((row) => row.key === "gemini-5h")?.resetCompact, "4h00m");
    assert.equal(tip.rows.find((row) => row.key === "gemini-argon-wtu-weekly")?.resetCompact, "5d00h");

    // 4. Without extra full-snapshot windows the tooltip stays on the projected windows only
    const notExpanded = buildQuotaTooltipWindows(projected, projected, T0);
    assert.equal(notExpanded.expanded, false);
    assert.deepEqual(notExpanded.rows.map((row) => row.key), ["3p-5h", "3p-weekly"]);
    assert.deepEqual(notExpanded.rows.map((row) => row.active), [false, false]);
  });

  it("exposes group route count message on CompactQuotaStrip hover title within 2-row cap and renders message alongside windows in AccountQuotaSlot", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const now = Date.now();
      const groupMsg = "1/2 条路线额度正常（1 条已耗尽）";
      const multiRouteGroup: QuotaSnapshotDisplay = {
        scope: "gateway",
        scopeId: "group-0yfo",
        state: "ok",
        source: "adapter-query",
        checkedAt: new Date(now - 10_000).toISOString(),
        message: groupMsg,
        windows: [
          { key: "5h", label: "5h", usedPercent: 20, resetsAt: new Date(now + 2 * 3_600_000).toISOString() },
          { key: "7d", label: "7d", usedPercent: 35, resetsAt: new Date(now + 4 * 86_400_000).toISOString() },
          { key: "30d", label: "30d", usedPercent: 50, resetsAt: new Date(now + 20 * 86_400_000).toISOString() },
        ],
      };

      const stripHtml = renderToStaticMarkup(createElement(CompactQuotaStrip, { quota: multiRouteGroup }));
      assert.equal((stripHtml.match(/class="sp-qstrip-row\b/g) ?? []).length, 2, "must preserve 2-row height cap");
      assert.match(stripHtml, /\+1 窗/);
      assert.match(stripHtml, new RegExp(`class="sp-qstrip"[^>]*title="${groupMsg}"`));
      assert.match(stripHtml, new RegExp(`class="sp-qstrip-label"[^>]*title="5h · ${groupMsg}"`));
      assert.match(stripHtml, new RegExp(`class="sp-qstrip-val sp-mono"[^>]*title="5h · ${groupMsg}"`));

      // Anti-case: snapshot without message omits root title and keeps bare window tooltip
      const noMsgStrip = renderToStaticMarkup(
        createElement(CompactQuotaStrip, { quota: { ...multiRouteGroup, message: undefined } }),
      );
      assert.doesNotMatch(noMsgStrip, /class="sp-qstrip"[^>]*title=/);
      assert.match(noMsgStrip, /class="sp-qstrip-label"[^>]*title="5h"/);

      // AccountQuotaSlot renders all 3 windows plus the route count paragraph
      const slotHtml = renderToStaticMarkup(createElement(AccountQuotaSlot, { quota: multiRouteGroup }));
      assert.equal((slotHtml.match(/class="sp-ha-quota-row\b/g) ?? []).length, 3);
      assert.match(slotHtml, new RegExp(`<p class="sp-ha-quota-msg">${groupMsg}</p>`));
    } finally {
      i18n.set(prev);
    }
  });
});
