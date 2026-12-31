import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeQuotaLinearForecast, DEFAULT_QUOTA_FORECAST_LOOKBACK, formatQuotaForecastDuration, formatQuotaLinearBurnRate,
  projectQuotaForBuckets, quotaWindowSeriesKey, QUOTA_BALANCE_SERIES_KEY, QUOTA_FORECAST_LOOKBACK_MS, QUOTA_FORECAST_LOOKBACKS,
  QUOTA_SAMPLE_BUCKET_MS, QUOTA_SAMPLE_MAX_POINTS, QUOTA_SAMPLE_RETENTION_MS, recordQuotaSnapshotSamples,
  resolveSubscriptionExpiry, sanitizeQuotaSampleHistory, sanitizeUiPreferences, uiPreferencesEqual,
} from "../dist/index.js";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const now = Date.UTC(2026, 10, 1);
const iso = time => new Date(time).toISOString();
const snapshot = (t, windows, values = {}) => ({
  scope: "harness", scopeId: "local", state: "ok", source: "harness-event", checkedAt: iso(t), windows, ...values,
});
const periodic = (usedPercent, values = {}) => ({ key: "5h", usedPercent, ...values });
const points = (values, kind = "percent") => ({ kind, points: values.map(([t, v]) => ({ t, v })) });
const forecast = (series, values = {}) => computeQuotaLinearForecast({ series, lookback: "1h", nowMs: now, ...values });

test("manual subscription overrides count local calendar dates and distinguish today from yesterday", () => {
  const at = new Date(2026, 2, 7, 23, 55).getTime();
  const localDate = offset => {
    const date = new Date(2026, 2, 7 + offset);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const expiry = offset => resolveSubscriptionExpiry({ subscriptionOverride: { date: localDate(offset), renewalMode: "once" } }, at);
  assert.deepEqual([4, 3, 0, -1].map(n => [expiry(n).daysRemaining, expiry(n).status]),
    [[4, "normal"], [3, "expiring"], [0, "expiring"], [-1, "expired"]]);
  assert.equal(resolveSubscriptionExpiry({ subscriptionExpiresAt: "2026-02-30T00:00:00Z" }, at), null);
});

test("automatic subscription timestamps expire at the exact instant without midnight jumps", () => {
  const expiresAt = "2026-12-28T07:40:47.000Z";
  const expiresMs = Date.parse(expiresAt);
  const at = ms => resolveSubscriptionExpiry({ subscriptionExpiresAt: expiresAt }, ms);
  // 32.8h after expiry (Beijing 12-30 00:26:57): overdue 1 day, not 2.
  const overdueAt = Date.parse("2026-12-30T00:26:57+08:00");
  const overdue = at(overdueAt);
  assert.equal(overdue.status, "expired");
  assert.equal(overdue.daysRemaining, -1);
  assert.equal(overdue.remainingMs, expiresMs - overdueAt);
  assert.equal(overdue.expiresAt, expiresAt);
  // Still before the exact cutoff on expiry day (Beijing 10:00, 5h40m47s left): expiring, not expired.
  const before = at(Date.parse("2026-12-28T10:00:00+08:00"));
  assert.equal(before.status, "expiring");
  assert.equal(before.remainingMs, expiresMs - Date.parse("2026-12-28T10:00:00+08:00"));
  // Just expired under 24h (Beijing 19:00): expired without a whole day elapsed.
  const justExpired = at(Date.parse("2026-12-28T19:00:00+08:00"));
  assert.equal(justExpired.status, "expired");
  assert.equal(justExpired.daysRemaining, 0);
  // Status boundaries: >3d normal, <=3d expiring, <=0 expired.
  assert.equal(at(expiresMs - 3 * 86_400_000 - 1).status, "normal");
  assert.equal(at(expiresMs - 3 * 86_400_000).status, "expiring");
  assert.equal(at(expiresMs).status, "expired");
  // Manual date-only override keeps calendar semantics and does not inherit the precise timestamp.
  const manual = resolveSubscriptionExpiry({
    subscriptionExpiresAt: expiresAt,
    subscriptionOverride: { date: "2026-12-28", renewalMode: "once" },
  }, overdueAt);
  assert.equal(manual.source, "manual");
  assert.equal(manual.remainingMs, undefined);
  assert.equal(manual.expiresAt, undefined);
});

test("monthly subscription expiry keeps its original anchor through February", () => {
  const due = (year, month, day) => resolveSubscriptionExpiry({
    subscriptionExpiresAt: "2020-01-01T00:00:00Z", subscriptionOverride: { date: "2024-01-31", renewalMode: "monthly" },
  }, new Date(year, month - 1, day).getTime()).date;
  assert.deepEqual([due(2024, 2, 29), due(2025, 2, 1), due(2025, 3, 1)], ["2024-02-29", "2025-02-28", "2025-03-31"]);
});

test("linear forecast uses only the measured endpoints in each of the seven lookbacks", () => {
  const series = points([
    [now - 25 * hour, 0],
    ...[...QUOTA_FORECAST_LOOKBACKS].reverse().map(option => {
      const span = QUOTA_FORECAST_LOOKBACK_MS[option];
      return [now - span, 60 - span / hour];
    }),
    [now - minute, 99],
    [now, 60],
    [now + minute, 98],
  ]);
  for (const lookback of QUOTA_FORECAST_LOOKBACKS) {
    const calculated = forecast(series, { lookback, currentUsedPercent: 60 });
    assert.equal(calculated.ratePerHour, 1, lookback);
    assert.equal(calculated.etaMs, 40 * hour, lookback);
    assert.equal(calculated.spanMs, QUOTA_FORECAST_LOOKBACK_MS[lookback], lookback);
  }
  const balance = forecast({ ...points([[now - hour, 60], [now - minute, 10], [now, 50]], "balance"), unit: "usd" });
  assert.equal(balance.rateText, "$10/H");
  assert.equal(balance.etaText, "5H");
});

test("forecasts distinguish absent measurements, zero burn, depletion, and elapsed cycles", () => {
  for (const series of [undefined, points([]), points([[now, 20]]), points([[now - 59_000, 10], [now, 20]])]) {
    const result = forecast(series);
    assert.deepEqual([result.status, result.rateText, result.etaText], ["insufficient-samples", "--", "--"]);
  }
  const zero = forecast(points([[now - minute, 0], [now, 0]]), { currentUsedPercent: 0 });
  assert.deepEqual([zero.status, zero.rateText, zero.etaText], ["zero-burn", "0%/H", "--"]);
  const exhausted = forecast(points([[now - minute, 99], [now, 100]]));
  assert.deepEqual([exhausted.status, exhausted.rateText, exhausted.etaText], ["exhausted", "60%/H", "0M"]);
  assert.equal(forecast(undefined, { currentRemaining: 0 }).etaText, "0M");
  assert.equal(forecast(undefined, { exhausted: true }).etaText, "0M");
  assert.equal(forecast(undefined, { exhausted: true, resetElapsed: true }).etaText, "--");
  assert.equal(forecast({ ...points([[now - minute, 99], [now, 100]]), resetsAt: iso(now) }).status, "reset-elapsed");
});

test("durations remain concrete past reset and round across unit boundaries", () => {
  const resetsAt = iso(now + hour);
  const series = { ...points([[now - hour, 98.5], [now, 98.5 + 1 / 225]]), resetsAt };
  assert.equal(forecast(series).etaText, "14D");
  assert.equal(forecast({ ...points([[now - hour, 0], [now, 0.001]]), resetsAt }).etaText, ">99D");
  for (const [ms, text] of [
    [undefined, "--"], [null, "--"], [NaN, "--"], [-1, "--"], [0, "0M"], [1, "1M"], [45 * minute, "45M"],
    [59.5 * minute, "1H"], [4.2 * hour, "4.2H"], [9.99 * hour, "10H"], [18 * hour, "18H"], [23.6 * hour, "1D"],
    [2.3 * day, "2.3D"], [9.99 * day, "10D"], [99 * day, "99D"], [99 * day + 1, ">99D"],
  ]) assert.equal(formatQuotaForecastDuration(ms), text);
  assert.equal(formatQuotaLinearBurnRate(0.45, "percent"), "0.45%/H");
  assert.equal(formatQuotaLinearBurnRate(0, "balance", "cny"), "¥0/H");
});

test("a linear forecast uses the same measured endpoint for rate and ETA", () => {
  const resetsAt = iso(now + minute);
  const series = { ...points([[now - 2 * minute, 10], [now - minute, 20]]), resetsAt };
  const result = forecast(series, { currentUsedPercent: 90, resetsAt });
  assert.deepEqual([result.rateText, result.etaText], ["600%/H", "8M"]);
  assert.ok(result.etaMs > minute);
  const changed = forecast(series, { currentUsedPercent: 0, resetsAt: iso(now + 5 * hour) });
  assert.deepEqual([changed.rateText, changed.etaText, changed.sampleCount], ["--", "--", 0]);
});

test("observations start fresh when a cycle advances, elapses, drops, or is topped up", () => {
  const start = now - 2 * minute;
  const end = now - minute;
  const nearReset = iso(now + hour);
  for (const [before, after] of [
    [periodic(30, { resetsAt: nearReset }), periodic(35, { resetsAt: iso(now + hour + 5 * minute + 1) })],
    [periodic(30, { resetsAt: iso(end) }), periodic(35)],
    [periodic(30), periodic(28.9)],
    [periodic(0.5), periodic(0)],
  ]) {
    const first = recordQuotaSnapshotSamples(undefined, snapshot(start, [before]), now);
    const next = recordQuotaSnapshotSamples(first, snapshot(end, [after]), now);
    assert.deepEqual(next["5h"].points, [{ t: end, v: after.usedPercent }]);
    assert.equal(forecast(next["5h"]).etaText, "--");
  }
  const first = recordQuotaSnapshotSamples(undefined, snapshot(start, [periodic(30, { resetsAt: nearReset })]), now);
  const during = recordQuotaSnapshotSamples(first, snapshot(end, [
    periodic(29, { resetsAt: iso(now + hour + 5 * minute) }),
  ]), now);
  assert.equal(during["5h"].points.length, 2);
  assert.equal(forecast(during["5h"]).status, "zero-burn");

  const balance = recordQuotaSnapshotSamples(undefined, snapshot(start, [], { remaining: 20, unit: "usd" }), now);
  const toppedUp = recordQuotaSnapshotSamples(balance, snapshot(end, [], { remaining: 30, unit: "usd" }), now);
  assert.deepEqual(toppedUp[QUOTA_BALANCE_SERIES_KEY].points, [{ t: end, v: 30 }]);
});

test("sampling uses measured window times, ignores invalid reports and filters projected buckets", () => {
  const start = now - minute;
  const gemini = periodic(10, { bucket: "gemini" });
  const other = periodic(40, { bucket: "3p" });
  const initial = recordQuotaSnapshotSamples(undefined, snapshot(start, [gemini, other]), now);
  const update = snapshot(now, [{ ...gemini, usedPercent: 20 }, other]);
  const sampleHistory = recordQuotaSnapshotSamples(initial, update, now, win => win === other ? start : update.checkedAt);
  assert.equal(quotaWindowSeriesKey({ key: "5h", bucket: " gemini " }), "gemini:5h");
  assert.deepEqual(sampleHistory["gemini:5h"].points, [{ t: start, v: 10 }, { t: now, v: 20 }]);
  assert.deepEqual(sampleHistory["3p:5h"].points, [{ t: start, v: 40 }]);
  const projected = projectQuotaForBuckets({ ...update, sampleHistory }, ["gemini"]);
  assert.deepEqual(projected.sampleHistory, { "gemini:5h": sampleHistory["gemini:5h"] });
  const legacy = projectQuotaForBuckets({ ...update, sampleHistory: { "5h": initial["gemini:5h"] } }, ["gemini"]);
  assert.deepEqual(legacy.sampleHistory, { "5h": initial["gemini:5h"] });
  assert.equal(projectQuotaForBuckets({ ...update, windows: [gemini], sampleHistory }, ["gemini"]).sampleHistory["3p:5h"], undefined);

  for (const values of [{ errorKind: "transient" }, { stale: true }, { state: "unknown" }, { state: "unsupported" },
    { source: "runtime-error", state: "exhausted" }]) {
    assert.deepEqual(recordQuotaSnapshotSamples(initial, snapshot(now, [gemini], values), now), initial);
  }
  const valid = recordQuotaSnapshotSamples(undefined, snapshot(now, [
    { key: "rpm", windowMinutes: 1, usedPercent: 30 }, { key: "7d", remaining: 50, limit: 200 },
  ]), now);
  assert.deepEqual(Object.keys(valid), ["7d"]);
  assert.deepEqual(valid["7d"].points, [{ t: now, v: 75 }]);
});

test("legacy balance and counter percentages cannot yield an absolute forecast", () => {
  const legacy = points([[now - 2 * minute, 10], [now - minute, 20]]);
  const history = { [QUOTA_BALANCE_SERIES_KEY]: legacy, "5h": legacy };
  assert.deepEqual(sanitizeQuotaSampleHistory(history, now), { "5h": legacy });
  const resumed = recordQuotaSnapshotSamples(history, snapshot(now, [], { remaining: 80, limit: 200, unit: "usd" }), now);
  assert.deepEqual(resumed[QUOTA_BALANCE_SERIES_KEY], { ...points([[now, 80]], "balance"), unit: "usd" });

  const counter = forecast(points([[now - minute, 10], [now, 10]]), {
    currentRemaining: 8999, currentUsedPercent: 10, unit: "requests",
  });
  assert.deepEqual([counter.kind, counter.rateText, counter.etaText], ["balance", "--", "--"]);
});

test("retention preserves distinct observations and only replaces repeated timestamps", () => {
  assert.equal(QUOTA_SAMPLE_BUCKET_MS, 60_000);
  assert.equal(QUOTA_SAMPLE_MAX_POINTS, 4096);
  const start = now - 4 * minute;
  let history;
  for (const [time, value] of [[0, 0], [10_000, 1], [29_999, 2], [30_000, 3], [29_000, 80], [30_000, 4], [60_000, 5]]) {
    history = recordQuotaSnapshotSamples(history, snapshot(start + time, [periodic(value)]), now);
  }
  assert.deepEqual(history["5h"].points, [
    { t: start, v: 0 }, { t: start + 10_000, v: 1 }, { t: start + 29_999, v: 2 },
    { t: start + 30_000, v: 4 }, { t: start + minute, v: 5 },
  ]);

  for (const interval of [minute, 5 * minute]) {
    let regular;
    for (let t = now - QUOTA_SAMPLE_RETENTION_MS; t <= now; t += interval) {
      regular = recordQuotaSnapshotSamples(regular, snapshot(t, [periodic(0)]), now);
    }
    assert.equal(regular["5h"].points.length, QUOTA_SAMPLE_RETENTION_MS / interval + 1);
    assert.equal(regular["5h"].points[0].t, now - QUOTA_SAMPLE_RETENTION_MS);
  }
  let frequent;
  for (let t = now - QUOTA_SAMPLE_RETENTION_MS; t <= now; t += 30_000) {
    frequent = recordQuotaSnapshotSamples(frequent, snapshot(t, [periodic(0)]), now);
  }
  assert.equal(frequent["5h"].points.length, 3001);
  assert.equal(frequent["5h"].points[0].t, now - QUOTA_SAMPLE_RETENTION_MS);

  const restored = sanitizeQuotaSampleHistory({
    "5h": { kind: "percent", unit: "invalid", resetsAt: "invalid", points: [
      { t: now, v: 20 }, { t: now - minute, v: 10 }, { t: now, v: 21 }, { t: now, v: Infinity },
      { t: now - QUOTA_SAMPLE_RETENTION_MS - 1, v: 5 },
    ] },
    "7d": { kind: "percent", points: [{ t: now - QUOTA_SAMPLE_RETENTION_MS - 1, v: 5 }] },
  }, now);
  assert.deepEqual(restored, { "5h": points([[now - minute, 10], [now, 21]]) });
  const past = { "5h": points([[start, 10]]) };
  assert.equal(recordQuotaSnapshotSamples(past, snapshot(start, []), now + QUOTA_SAMPLE_RETENTION_MS), undefined);
});

test("30m forecast preserves the observed point exactly at the start of its lookback", () => {
  const start = now - 30 * minute;
  let history;
  for (const [offset, usedPercent] of [[-5000, 5], [0, 10], [10_000, 15], [minute, 20]]) {
    history = recordQuotaSnapshotSamples(history, snapshot(start + offset, [{ key: "7d", usedPercent }]), now);
  }
  const result = forecast(history["7d"], { lookback: "30m" });
  assert.deepEqual([result.rateText, result.etaText, result.sampleCount, result.spanMs], ["600%/H", "8M", 3, minute]);
});

for (const interval of [30_000, 15_000]) {
  test(`24h forecast preserves both endpoints of ${interval / 1000}s observations`, () => {
    const start = now - day;
    let history;
    for (let t = start; t <= now; t += interval) {
      const usedPercent = t === start ? 0 : t === now ? 30 : 20;
      history = recordQuotaSnapshotSamples(history, snapshot(t, [{ key: "7d", usedPercent }]), now);
    }
    const series = history["7d"];
    const result = forecast(series, { lookback: "24h" });
    assert.deepEqual([result.rateText, result.etaText, result.spanMs], ["1.3%/H", "2.3D", day]);
    if (interval === 30_000) {
      assert.equal(series.points.length, 2881);
    } else {
      assert.ok(series.points.length <= 4096);
      const recent = series.points.slice(-1024);
      assert.equal(recent[0].t, now - 1023 * interval);
      assert.ok(recent.every((point, index) => point.t === recent[0].t + index * interval));
    }
    assert.deepEqual([series.points[0], series.points.at(-1)], [{ t: start, v: 0 }, { t: now, v: 30 }]);
  });
}

test("forecast preferences preserve explicit false and support clearing a pinned item over JSON", () => {
  const defaults = sanitizeUiPreferences(undefined);
  assert.deepEqual([
    defaults.quotaForecastLookback, defaults.quotaForecastCapsuleVisible, defaults.quotaForecastWindowPolicy,
    defaults.quotaForecastPinnedItemId, defaults.quotaForecastDisabledItemIds,
  ], [DEFAULT_QUOTA_FORECAST_LOOKBACK, true, "auto", undefined, []]);
  const saved = sanitizeUiPreferences({
    quotaForecastLookback: "24h", quotaForecastCapsuleVisible: false, quotaForecastWindowPolicy: "7d",
    quotaForecastPinnedItemId: " item ", quotaForecastDisabledItemIds: [" a ", "", true, "a", "b", "c\n", "d".repeat(201)],
  });
  assert.deepEqual([
    saved.quotaForecastLookback, saved.quotaForecastCapsuleVisible, saved.quotaForecastWindowPolicy,
    saved.quotaForecastPinnedItemId, saved.quotaForecastDisabledItemIds,
  ], ["24h", false, "7d", "item", ["a", "b"]]);
  assert(uiPreferencesEqual(saved, sanitizeUiPreferences({ quotaForecastDisabledItemIds: ["a", "b"], quotaForecastLookback: "5h" }, saved)));
  for (const patch of [
    { quotaForecastLookback: "12h" }, { quotaForecastCapsuleVisible: true }, { quotaForecastWindowPolicy: "auto" },
    { quotaForecastPinnedItemId: "a" }, { quotaForecastDisabledItemIds: ["b", "a"] },
  ]) assert(!uiPreferencesEqual(saved, sanitizeUiPreferences(patch, saved)));
  for (const value of [undefined, null, "", " "]) {
    const cleared = sanitizeUiPreferences({ quotaForecastPinnedItemId: value }, saved);
    assert.equal(cleared.quotaForecastPinnedItemId, undefined);
    assert(!uiPreferencesEqual(saved, cleared));
  }
  const ids = Array.from({ length: 201 }, (_, index) => String(index));
  assert.deepEqual(sanitizeUiPreferences({ quotaForecastDisabledItemIds: ids }).quotaForecastDisabledItemIds, ids.slice(0, 200));
});
