import assert from "node:assert/strict";
import test from "node:test";
import {
  assessSupplyQuota, cacheTtlMs, effectiveThresholds, gatewayThresholdPolicy, normalizePoolThresholds, parseThresholdsInput,
  poolUnblockAt, quotaClassify, resolveSupplyPool, sourceUnblockAt,
} from "../dist/index.js";

const closed = normalizePoolThresholds();
// Explicit test configuration for the enabled soft and hard thresholds.
const enabled = { softThresholdPercent: 20, hardThresholdPercent: 5 };
const now = Date.parse("2026-12-30T00:00:00.000Z");
const reset = hour => new Date(now + hour * 3_600_000).toISOString();
const account = name => ({ id: `acct:${name}`, kind: "account", accountId: name, enabled: true });
const quota = (percent, extra = {}) => ({ scope: "account", scopeId: "second", checkedAt: reset(0), source: "adapter-query",
  state: "ok", windows: [{ key: "5h", usedPercent: 100 - percent, resetsAt: reset(1) }], ...extra });

test("empty threshold inputs disable both lines, with strict ordering and numeric bounds", () => {
  for (const raw of [undefined, null, "", 0, {}, { softThresholdPercent: "", hardThresholdPercent: null }, closed]) {
    assert.deepEqual(parseThresholdsInput(raw), closed);
    assert.equal(gatewayThresholdPolicy(parseThresholdsInput(raw), "enforced").enabled, false);
  }
  for (const [softThresholdPercent, hardThresholdPercent] of [[0, 1], [4, 5], [NaN, 1], [Infinity, 1],
    [100, -Infinity], [100, -1], [101, 0], [100, 101], ["5", 0], [false, 0], [" ", 1]]) {
    assert.throws(() => parseThresholdsInput({ softThresholdPercent, hardThresholdPercent }), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(parseThresholdsInput({ softThresholdPercent: 100 }), { softThresholdPercent: 100, hardThresholdPercent: 0 });
});

test("identity per-entry, identity defaults, entry defaults and pool defaults resolve in order", () => {
  const entry = { ...account("second"), thresholds: enabled };
  const pool = { strategy: "priority", softThresholdPercent: 60, hardThresholdPercent: 30 };
  assert.deepEqual(effectiveThresholds(account("second"), { strategy: "priority" }), closed);
  assert.deepEqual(effectiveThresholds(account("second"), pool), parseThresholdsInput(pool));
  assert.deepEqual(effectiveThresholds(entry, pool, { mode: "follow-base", thresholdsOverride: undefined }), enabled);
  assert.deepEqual(effectiveThresholds(entry, pool, { mode: "follow-base", thresholdsOverride: closed }), closed);
  assert.deepEqual(effectiveThresholds(entry, pool, { mode: "follow-base", thresholdsOverride: enabled,
    entryThresholdsOverride: { [entry.id]: closed } }), closed);
});

test("a hot account at 3% stays selected in both modes until real exhaustion when disabled", () => {
  for (const mode of ["enforced", "advisory"]) {
    const decide = (thresholds, percent, activeEntryId = "acct:second", primary = 3) => {
      const policy = gatewayThresholdPolicy(thresholds, mode);
      return resolveSupplyPool([primary, percent].map((value, index) => ({ entry: account(index === 0 ? "first" : "second"),
        policy, ...assessSupplyQuota(quota(value), policy, now) })), { strategy: "priority", mode, activeEntryId, isCacheHot: true });
    };
    for (const raw of [undefined, closed, { softThresholdPercent: "", hardThresholdPercent: "" }]) {
      const thresholds = parseThresholdsInput(raw);
      const result = decide(thresholds, 3);
      assert.equal(result.selectedEntry.id, "acct:second");
      assert.equal(result.poolBlocked, undefined);
      assert.equal(result.advisory, undefined);
      assert.equal(decide(thresholds, 3, "acct:second", 100).selectedEntry.id, "acct:second");
      assert.equal(decide(thresholds, 0).selectedEntry.id, "acct:first");
      assert.equal(decide(thresholds, 0, "acct:second", 0).poolBlocked.reason, "no_available_supply");
    }
    const atHard = decide(enabled, 3);
    if (mode === "enforced") assert.deepEqual(atHard.poolBlocked, { reason: "all_below_hard", unblockAt: reset(1) });
    else {
      assert.equal(atHard.selectedEntry.id, "acct:second");
      assert.equal(atHard.advisory.level, "hard");
      assert.equal(atHard.advisory.recommendedNextEntry.id, "acct:first");
    }
    assert.equal(decide({ ...enabled, hardThresholdPercent: 0 }, 3).selectedEntry.id, "acct:second");
  }
});

test("periodic windows use the limiting percentage and require all blocked windows to reset", () => {
  const windows = [
    { key: "rpm", usedPercent: 98, windowMinutes: 1, resetsAt: reset(6) },
    { key: "5h", usedPercent: 97, resetsAt: reset(2) },
    { key: "7d", usedPercent: 99, resetsAt: reset(4) },
  ];
  const snapshot = quota(3, { windows });
  const policy = gatewayThresholdPolicy(enabled, "enforced");
  assert.equal(assessSupplyQuota(snapshot, policy, now).band, "below-hard");
  assert.equal(sourceUnblockAt(snapshot, policy.hardThresholdPercent, now), reset(4));
  const indefinite = quota(0, { scope: "gateway", source: "runtime-error", state: "exhausted", windows: [] });
  assert.equal(sourceUnblockAt(indefinite, 0, now), undefined);
  assert.equal(sourceUnblockAt(quota(0, { windows: [...windows, { key: "30d", remaining: 0 }] }), 0, now), undefined);
  assert.equal(poolUnblockAt([reset(4), undefined, reset(3)]), reset(3));
});

test("paid fallbacks, API keys and unobserved sources have distinct threshold behavior", () => {
  const paid = quota(0, { state: "low", paidCreditsAvailable: true, remaining: 10 });
  const meterless = quota(0, { windows: [{ key: "rpm", usedPercent: 99, windowMinutes: 1 }] });
  assert.equal(quotaClassify(paid), "free-exhausted-paid-credits");
  assert.equal(quotaClassify(quota(3)), "periodic-window");
  assert.equal(quotaClassify(meterless), "unmetered-api-key");
  assert.equal(quotaClassify(null), "unknown-observation");
  assert.equal(assessSupplyQuota(paid, gatewayThresholdPolicy(closed, "enforced"), now).band, "above-soft");
  assert.equal(assessSupplyQuota(paid, gatewayThresholdPolicy(enabled, "enforced"), now).band, "below-hard");
  const advisory = gatewayThresholdPolicy(enabled, "advisory");
  assert.equal(assessSupplyQuota(paid, advisory, now).available, true);
  assert.equal(assessSupplyQuota(meterless, advisory, now).band, "above-soft");
  assert.equal(assessSupplyQuota(quota(80, { errorKind: "auth" }), advisory, now).available, false);
  for (const provider of ["openai", "codex-cli", "deepseek-v3", "opencode-go"]) assert.equal(cacheTtlMs(provider), 3_600_000);
  assert.equal(cacheTtlMs("anthropic", "1h"), 3_600_000);
  assert.equal(cacheTtlMs("anthropic"), 300_000);
  assert.equal(cacheTtlMs("gemini"), 300_000);
});

test("gateway exhaustion reasons take precedence over display bands on both sides of the threshold toggle", () => {
  const entry = { id: "gw:fixture:model", kind: "gateway", enabled: true, gatewayId: "fixture", lockedModelId: "model" };
  const gated = { entry, available: false, band: "below-hard", quotaClass: "periodic-window",
    unavailableReason: "all_below_hard", unblockAt: reset(1), snapshot: quota(3) };
  const decide = (assessment, thresholds, mode) => resolveSupplyPool([
    { ...assessment, policy: gatewayThresholdPolicy(thresholds, mode) },
  ], { strategy: "priority", mode, nowMs: now });
  const enforced = decide(gated, enabled, "enforced");
  assert.deepEqual(enforced.poolBlocked, { reason: "all_below_hard", unblockAt: reset(1) });
  assert.equal(enforced.candidates[0].snapshot, gated.snapshot);
  assert.equal(decide({ ...gated, unavailableReason: undefined, available: true }, enabled, "enforced").selectedEntry, entry);
  for (const mode of ["enforced", "advisory"]) {
    const disabled = decide(gated, closed, mode);
    assert.equal(disabled.selectedEntry, entry);
    assert.equal(disabled.candidates[0].band, "above-soft");
    assert.equal(disabled.candidates[0].unblockAt, undefined);
    assert.equal(disabled.advisory, undefined);
    assert.equal(decide({ ...gated, snapshot: quota(0) }, closed, mode).poolBlocked.reason, "no_available_supply");
    assert.equal(decide({ ...gated, unavailableReason: "new-fault" }, closed, mode).poolBlocked.reason, "no_available_supply");
  }
  assert.equal(decide({ ...gated, available: true, unavailableReason: undefined }, enabled, "advisory").advisory.level, "hard");
});

test("M08 a 100% threshold compares only measured periodic windows", () => {
  const unknown = quota(0, { state: "unknown", windows: [] });
  const apiKey = quota(0, { state: "ok", remaining: 21, windows: [] });
  for (const hardThresholdPercent of [100, 0]) {
    const policy = gatewayThresholdPolicy({ softThresholdPercent: 100, hardThresholdPercent }, "enforced");
    const candidates = [unknown, apiKey].map((snapshot, index) => ({
      entry: account(`candidate-${index}`), policy, ...assessSupplyQuota(snapshot, policy, now),
    }));
    assert.deepEqual(candidates.map(row => [row.quotaClass, row.available, row.band]), [
      ["unknown-observation", true, "above-soft"], ["unmetered-api-key", true, "above-soft"],
    ]);
    assert.equal(resolveSupplyPool(candidates, { strategy: "free-first", mode: "enforced", nowMs: now }).selectedEntry.id, "acct:candidate-1");
    assert.equal(assessSupplyQuota(quota(100), policy, now).band, hardThresholdPercent === 100 ? "below-hard" : "below-soft");
  }
});

test("M10 a contradictory unavailable band remains blocked and active bands retain their display value", () => {
  const mode = "advisory";
  const policy = gatewayThresholdPolicy(closed, mode);
  const entry = { id: "gw:fixture:model", kind: "gateway", enabled: true, gatewayId: "fixture", lockedModelId: "model" };
  const result = (band, available = true) => resolveSupplyPool([{ entry, policy, available, band, quotaClass: "periodic-window", snapshot: quota(3) }],
    { strategy: "priority", mode, nowMs: now });
  assert.equal(result("unavailable").poolBlocked?.reason, "no_available_supply");
  for (const band of ["below-soft", "below-hard"]) {
    const resolved = result(band);
    assert.equal(resolved.selectedEntry, entry);
    assert.equal(resolved.candidates[0].band, band);
    assert.equal(resolved.advisory, undefined);
    assert.equal(result(band, false).candidates[0].band, "above-soft");
  }
});
