import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyQuotaConsumptionWindow, projectQuotaForBuckets, resolveHarnessAccountPool } from "../dist/index.js";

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
