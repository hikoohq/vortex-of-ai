import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyQuotaConsumptionWindow, projectQuotaForBuckets, projectQuotaForModel, projectQuotaSnapshot, resolveHarnessAccountPool,
} from "../dist/index.js";

test("W8-01 a gateway hard limit has no implicit reset, unlike a local runtime cooldown", () => {
  const now = Date.UTC(2026, 0, 1);
  const hard = { scope: "gateway", scopeId: "budget", state: "exhausted", source: "runtime-error", checkedAt: new Date(now).toISOString() };
  const later = now + 121_000;
  for (const scope of ["account", "harness"]) assert.equal(projectQuotaSnapshot({ ...hard, scope }, later).state, "ok");
  assert.equal(projectQuotaSnapshot({ ...hard, resetsAt: new Date(now + 5_000).toISOString() }, later).state, "ok");
  assert.equal(projectQuotaSnapshot(hard, now).resetsAt, undefined);
  assert.equal(projectQuotaSnapshot(hard, later).state, "exhausted");
  const rpm = { key: "rpm", remaining: 49, resetsAt: new Date(now + 1_000).toISOString() };
  const projected = projectQuotaSnapshot({ ...hard, remaining: 12, windows: [rpm] }, later);
  assert.equal(projected.state, "exhausted");
  assert.equal(projected.resetsAt, undefined);
});

test("consumption identifies the two periodic spans and excludes minute limits and cooldowns", () => {
  for (const [window, kind] of [
    [{ key: "primary", windowMinutes: 300 }, "5h"],
    [{ key: "claude-five_hour" }, "5h"],
    [{ key: "300m" }, "5h"],
    [{ key: "seven_day_opus" }, "7d"],
    [{ key: "secondary", label: "Gemini Argon 7d" }, "7d"],
    [{ key: "10080m" }, "7d"],
    [{ key: "long", windowMinutes: 10_080 }, "7d"],
    [{ key: "weekly" }, "7d"],
    [{ key: "pool-tpm", windowMinutes: 300 }, undefined],
    [{ key: "daily", windowMinutes: 1_440 }, undefined],
    [{ key: "rpm", label: "5h" }, undefined],
  ]) assert.equal(classifyQuotaConsumptionWindow(window), kind);
  assert.equal(classifyQuotaConsumptionWindow({ key: "5h" }, "runtime-error"), undefined);
});

test("each model keeps shared windows and its own resets and account availability", () => {
  const checkedAt = "2026-12-16T00:00:00.000Z";
  const shared = { key: "5h", usedPercent: 35, resetsAt: "2026-12-16T03:00:00.000Z" };
  const gemini = { key: "gemini-weekly", bucket: "gemini", usedPercent: 15, resetsAt: "2026-12-20T08:00:00.000Z" };
  const claude = { key: "3p-weekly", bucket: "3p", usedPercent: 100, resetsAt: "2026-12-22T17:00:00.000Z" };
  const quota = { scope: "account", scopeId: "primary", source: "adapter-query", checkedAt,
    state: "exhausted", resetsAt: claude.resetsAt, windows: [shared, gemini, claude] };
  const geminiQuota = projectQuotaForBuckets(quota, ["gemini"]);
  assert.deepEqual([geminiQuota.state, geminiQuota.resetsAt, geminiQuota.windows], ["ok", shared.resetsAt, [shared, gemini]]);
  const claudeQuota = projectQuotaForBuckets(quota, ["3p"]);
  assert.deepEqual([claudeQuota.state, claudeQuota.resetsAt, claudeQuota.windows], ["exhausted", claude.resetsAt, [shared, claude]]);
  assert.equal(projectQuotaForBuckets(quota), quota);

  const account = { id: "primary", targetId: "antigravity-cli", label: "Primary", createdAt: checkedAt, updatedAt: checkedAt, quota };
  const backup = { ...account, id: "backup", quota: { ...quota, scopeId: "backup", state: "ok", windows: [shared, gemini, { ...claude, usedPercent: 25 }] } };
  const now = Date.parse(checkedAt);
  assert.equal(resolveHarnessAccountPool(account.targetId, [account, backup], now, ["gemini"]).selectedAccountId, "primary");
  assert.equal(resolveHarnessAccountPool(account.targetId, [account, backup], now, ["3p"]).selectedAccountId, "backup");
});

test("filtering out the full Spark window clears its reset and paid-credit status", () => {
  const spark = { key: "spark-5h", bucket: "spark", usedPercent: 100, resetsAt: "2026-12-16T05:00:00.000Z" };
  const shared = { key: "rpm", windowMinutes: 1, usedPercent: 20 };
  const quota = { scope: "account", scopeId: "primary", source: "adapter-query", checkedAt: "2026-12-16T00:00:00.000Z",
    state: "low", resetsAt: spark.resetsAt, windows: [shared, spark], paidCreditsFallback: true,
    message: "订阅窗口已满，当前消耗付费积分", burnRate: { windowKey: spark.key, percentPerHour: 20, confidence: "high" } };
  const result = projectQuotaForBuckets(quota, ["codex"]);
  assert.deepEqual([result.state, result.windows, result.resetsAt, result.paidCreditsFallback, result.message, result.burnRate],
    ["ok", [shared], undefined, undefined, undefined, undefined]);
  assert.equal(projectQuotaForBuckets(quota, ["spark"]), quota);
});

test("runtime exhaustion blocks only the affected bucket, with or without other cached windows", () => {
  const checkedAt = "2026-12-16T00:00:00.000Z", now = Date.parse(checkedAt);
  const badReset = "2026-12-23T00:00:00.000Z", otherReset = "2026-12-17T00:00:00.000Z";
  const targetId = "antigravity-cli";
  const account = { id: "primary", targetId, label: "Primary", createdAt: checkedAt, updatedAt: checkedAt };
  for (const [affected, other] of [["3p", "gemini"], ["gemini", "3p"]]) {
    const exhausted = { key: affected + "-weekly", bucket: affected, status: "exhausted", usedPercent: 100, resetsAt: badReset };
    const quota = { scope: "harness", scopeId: "primary", bucket: affected, source: "runtime-error", state: "exhausted", checkedAt,
      windows: [exhausted], remaining: 0, resetsAt: badReset, message: affected + " exhausted", rateLimited: true,
      burnRate: { windowKey: exhausted.key, percentPerHour: 20, confidence: "high" }, paidCreditsFallback: true };
    const empty = projectQuotaForBuckets(quota, [other]);
    assert.equal(empty.state, "unknown");
    for (const key of ["bucket", "windows", "remaining", "resetsAt", "message", "rateLimited", "burnRate", "paidCreditsFallback"])
      assert.equal(empty[key], undefined, key);
    assert.equal(resolveHarnessAccountPool(targetId, [{ ...account, quota }], now, [other]).selectedAccountId, account.id);
    assert.equal(resolveHarnessAccountPool(targetId, [{ ...account, quota }], now, [affected]).exhausted, true);
    for (const [usedPercent, state] of [[10, "ok"], [85, "low"]]) {
      const healthy = { key: other + "-weekly", bucket: other, usedPercent, resetsAt: otherReset };
      const mixed = { ...quota, windows: [exhausted, healthy] };
      const filtered = projectQuotaForBuckets(mixed, [other]);
      assert.deepEqual([filtered.state, filtered.windows, filtered.resetsAt, filtered.message, filtered.rateLimited],
        [state, [healthy], otherReset, undefined, undefined]);
      assert.equal(resolveHarnessAccountPool(targetId, [{ ...account, quota: mixed }], now, [other]).selectedAccountId, account.id);
    }
    assert.equal(projectQuotaForBuckets({ ...quota, source: "adapter-query", state: "low", remaining: 5, limit: 100 }, [other]).state, "low");
    assert.equal(projectQuotaForBuckets({ ...quota, errorKind: "auth" }, [other]).state, "exhausted");
  }
});

test("only the retained provider statuses determine model quota and paid fallback", () => {
  const checkedAt = "2026-12-16T00:00:00.000Z";
  const quota = { scope: "account", scopeId: "primary", source: "adapter-query", checkedAt,
    state: "exhausted", remaining: 12, unit: "credits", paidCreditsAvailable: true, windows: [
      { key: "5h", usedPercent: 15, resetsAt: "2026-12-16T03:00:00.000Z" },
      { key: "spark-5h", bucket: "spark", status: "exhausted", usedPercent: 42, resetsAt: "2026-12-16T05:00:00.000Z" },
      { key: "opus-7d", bucket: "opus", status: "low", usedPercent: 30, resetsAt: "2026-12-22T05:00:00.000Z" },
    ] };
  const spark = projectQuotaForBuckets(quota, ["spark"]);
  assert.deepEqual([spark.state, spark.paidCreditsFallback, spark.resetsAt], ["exhausted", undefined, quota.windows[1].resetsAt]);
  assert.equal(projectQuotaForBuckets(quota, ["opus"]).state, "low");
  assert.equal(projectQuotaForBuckets(quota, ["codex"]).state, "ok");
});

test("F-02 a scoped runtime limit preserves shared paid fallback and projects both resets", () => {
  const checkedAt = "2026-12-16T00:00:00.000Z";
  const shared = { key: "5h", usedPercent: 100, resetsAt: "2026-12-16T01:00:00.000Z" };
  const spark = { key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt: "2026-12-16T02:00:00.000Z" };
  const balanceBreakdown = [{ label: "Paid credits", amount: 15, unit: "credits" }];
  const quota = { scope: "account", scopeId: "primary", checkedAt, source: "adapter-query", state: "low",
    resetsAt: shared.resetsAt, windows: [shared, spark], runtimeErrorBuckets: ["spark"],
    remaining: 15, limit: 20, unit: "credits", paidCreditsAvailable: true, paidCreditsFallback: true, balanceBreakdown };

  assert.equal(projectQuotaForBuckets(quota), quota);
  const standard = projectQuotaForBuckets(quota, ["codex"]);
  assert.deepEqual(projectQuotaForModel(quota, ["codex"]), standard);
  assert.deepEqual(projectQuotaForModel(quota), standard);
  assert.deepEqual([standard.source, standard.state, standard.paidCreditsFallback, standard.remaining, standard.limit, standard.unit, standard.balanceBreakdown],
    ["adapter-query", "low", true, 15, 20, "credits", balanceBreakdown]);
  assert.deepEqual([standard.windows, standard.resetsAt, standard.runtimeErrorBuckets, standard.rateLimited, standard.message],
    [[shared], shared.resetsAt, undefined, undefined, undefined]);
  const blocked = projectQuotaForModel(quota, ["spark"]);
  assert.deepEqual([blocked.source, blocked.state, blocked.resetsAt, blocked.paidCreditsFallback],
    ["runtime-error", "exhausted", spark.resetsAt, undefined]);

  const sharedElapsed = projectQuotaSnapshot(quota, Date.parse(shared.resetsAt));
  const resetWindow = { key: "5h", usedPercent: 0, resetElapsed: true };
  assert.deepEqual(sharedElapsed.windows, [resetWindow, spark]);
  assert.equal(projectQuotaForBuckets(sharedElapsed, ["codex"]).state, "ok");
  assert.equal(projectQuotaForBuckets(sharedElapsed, ["spark"]).state, "exhausted");

  const recovered = projectQuotaSnapshot(quota, Date.parse(spark.resetsAt));
  assert.deepEqual([recovered.state, recovered.remaining, recovered.runtimeErrorBuckets, recovered.windows],
    ["ok", 15, undefined, [resetWindow]]);
  assert.equal(projectQuotaSnapshot(recovered, Date.parse(spark.resetsAt)), recovered);
});

test("F-02 an undeclared model uses shared windows for ordinary observations as well", () => {
  const shared = { key: "5h", usedPercent: 20 };
  const dedicated = { key: "spark-5h", bucket: "spark", status: "exhausted" };
  const quota = { scope: "account", scopeId: "primary", source: "harness-event", checkedAt: "2026-12-16T00:00:00.000Z",
    state: "exhausted", windows: [shared, dedicated] };
  const projected = projectQuotaForModel(quota);
  assert.deepEqual([projected.state, projected.windows], ["ok", [shared]]);
  assert.equal(projectQuotaForModel(quota, ["spark"]), quota);
  assert.equal(projectQuotaForBuckets(quota), quota);
});

test("F-02 an undeclared model preserves the aggregate limits of a bucket-only account", () => {
  const checkedAt = "2026-12-16T00:00:00.000Z", resetsAt = "2026-12-16T02:00:00.000Z";
  const quota = { scope: "account", scopeId: "agy-1", source: "adapter-query", checkedAt, resetsAt, state: "exhausted",
    windows: [
      { key: "gemini-5h", bucket: "gemini", usedPercent: 18, resetsAt: "2026-12-16T04:00:00.000Z" },
      { key: "3p-5h", bucket: "3p", usedPercent: 100, resetsAt },
    ] };
  const account = { id: quota.scopeId, targetId: "antigravity-cli", label: "AGY #1", createdAt: checkedAt, updatedAt: checkedAt, quota };
  const pool = resolveHarnessAccountPool(account.targetId, [account], Date.parse(checkedAt));
  assert.deepEqual([pool.selectedAccountId, pool.candidates[0].tier, pool.earliestResetAt], [null, "exhausted", resetsAt]);
  for (const buckets of [undefined, null, []]) assert.equal(projectQuotaForModel(quota, buckets), quota);
  assert.equal(projectQuotaForModel(quota, ["gemini"]).state, "ok");

  for (const [balance, state] of [
    [{ remaining: 0 }, "exhausted"],
    [{ remaining: 15 }, "ok"],
    [{ paidCreditsAvailable: true }, "unknown"],
  ]) {
    const projected = projectQuotaForModel({ ...quota, ...balance });
    assert.deepEqual([projected.state, projected.windows, projected.remaining, projected.paidCreditsAvailable],
      [state, undefined, balance.remaining, balance.paidCreditsAvailable]);
  }
});

test("BEAR-04 a legacy paid flag does not change an exhausted shared quota into a current paid fallback", () => {
  const checkedAt = "2026-12-16T00:00:00.000Z", resetsAt = "2026-12-16T01:00:00.000Z";
  const shared = { key: "5h", usedPercent: 100, resetsAt };
  const spark = { key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt };
  const quota = { scope: "account", scopeId: "primary", checkedAt, source: "adapter-query", state: "exhausted",
    remaining: 15, paidCreditsFallback: true, runtimeErrorBuckets: ["spark"], windows: [shared, spark] };
  const projected = projectQuotaForModel(quota);
  assert.deepEqual([projected.source, projected.state, projected.paidCreditsFallback], ["adapter-query", "exhausted", undefined]);
  const supported = projectQuotaForModel({ ...quota, paidCreditsAvailable: true });
  assert.deepEqual([supported.state, supported.paidCreditsFallback], ["low", true]);
});
