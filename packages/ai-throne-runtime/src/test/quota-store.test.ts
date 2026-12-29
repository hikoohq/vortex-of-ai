import * as assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { CORE_QUOTA_CHANGED_EVENT, QUOTA_AUTO_REFRESH_OFFLINE_MS, QUOTA_BALANCE_SERIES_KEY, callerKey, computeQuotaLinearForecast,
  nativeHarnessAccountId, projectQuotaForBuckets,
  resolveHarnessAccountPool, type HarnessAccountPoolRefreshResult,
  type HarnessConfigureGatewayOptions, type HarnessConfigureGatewayResult, type HarnessQuotaUpdate, type HarnessReadQuotaOptions,
  type QuotaChangedEvent, type QuotaGetResult, type QuotaListResult } from "@hikoo-core/ai-law-contracts";
import { readSessionIndex, writeResource } from "@hikoo-core/ai-scroll-spec";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { adapterMethods } from "@hikoo-core/ai-tide-core/adapter";
import { ThroneClient } from "../client.js";
import { QuotaStore } from "../quota-store.js";
import { ThroneRuntime } from "../runtime.js";
import { accountProfilesPath, accountQuotaProfiles, cleanProfilesPath, memberAccountProfile } from "../session-helpers.js";
import { gatewayWizardTimeoutMs, QODER_WIZARD_CLIENT_TIMEOUT_MS, QODER_WIZARD_PROBE_TIMEOUT_MS } from "../turn-rpc.js";
import { sandbox, temporaryDirectory, writePluginFixture } from "./daemon-fixture.js";
import { bridgeAdapter, host, owner, setupSessions } from "./session-fixture.js";

test("forecast cache upgrades a v1 observation and returns only the point measured after rollover", async t => {
  const root = await temporaryDirectory(t, "hikoo-quota-forecast-");
  const cache = join(root, "home", "cache"), file = join(cache, "quota-snapshots.json");
  const start = Date.UTC(2026, 10, 1), minute = 60_000, hour = 60 * minute;
  const iso = (time: number) => new Date(time).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const original = {
    scope: "account", scopeId: "work", state: "ok", source: "adapter-query", checkedAt: iso(start),
    windows: [{ key: "5h", usedPercent: 92, resetsAt: iso(start + minute) }],
  } as const;
  await mkdir(cache, { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, items: [original] }));
  const store = new QuotaStore(join(root, "home"), join(root, "private"));
  await store.load();
  assert.deepEqual(store.get("account", "work")?.sampleHistory?.["5h"].points, [{ t: start, v: 92 }]);

  t.mock.timers.tick(minute);
  const rollover = store.record("account", "work", {
    source: "adapter-query", state: "ok", checkedAt: iso(Date.now()),
    windows: [{ key: "5h", usedPercent: 0, resetsAt: iso(Date.now() + 5 * hour) }],
  })!;
  const series = rollover.sampleHistory?.["5h"];
  assert.deepEqual(series?.points, [{ t: start + minute, v: 0 }]);
  const result = computeQuotaLinearForecast({ series, currentUsedPercent: 0, lookback: "1h", nowMs: Date.now() });
  assert.deepEqual([result.rateText, result.etaText], ["--", "--"]);

  await store.dispose();
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).items[0].sampleHistory, rollover.sampleHistory);
  const reopened = new QuotaStore(join(root, "home"), join(root, "private"));
  await reopened.load();
  assert.deepEqual(reopened.list().map(row => row.sampleHistory), [rollover.sampleHistory]);
  await reopened.invalidate("account", "work", undefined, { loggedOut: true });
  assert.equal(reopened.get("account", "work"), null);
  const loggedOut = new QuotaStore(join(root, "home"), join(root, "private"));
  await loggedOut.load();
  assert.deepEqual(loggedOut.list(), []);
});

test("quota responses distinguish missing measurements, an explicit zero burn, and exhaustion", async t => {
  const root = await temporaryDirectory(t, "hikoo-quota-values-");
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const store = new QuotaStore(join(root, "home"), join(root, "private"));
  const record = (id: string, usedPercent: number, checkedAt = Date.now()) => store.record("harness", id, {
    source: "harness-event", state: "ok", checkedAt: new Date(checkedAt).toISOString(), windows: [{ key: "5h", usedPercent }],
  });
  record("missing", 20, start - 26 * 60 * minute);
  record("single", 20);
  record("zero", 0);
  record("depleted", 99);
  t.mock.timers.tick(minute);
  record("zero", 0);
  record("depleted", 100);
  const rows = store.list().map(snapshot => {
    const series = snapshot.sampleHistory?.["5h"];
    const currentUsedPercent = snapshot.windows?.[0].usedPercent;
    const { rateText, etaText } = computeQuotaLinearForecast({ series, currentUsedPercent, lookback: "1h", nowMs: Date.now() });
    return [snapshot.scopeId, snapshot.state, currentUsedPercent, series?.points.map(point => point.v), rateText, etaText];
  });
  assert.deepEqual(rows, [
    ["missing", "ok", 20, undefined, "--", "--"],
    ["single", "ok", 20, [20], "--", "--"],
    ["zero", "ok", 0, [0, 0], "0%/H", "--"],
    ["depleted", "exhausted", 100, [99, 100], "60%/H", "0M"],
  ]);
  await store.dispose();
});

test("a standalone balance preserves its first observation on disk until the interval is measurable", async t => {
  const root = await temporaryDirectory(t, "hikoo-quota-balance-");
  const home = join(root, "home"), privateRoot = join(root, "private"), start = Date.UTC(2026, 10, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const read = (remaining: number) => ({ source: "adapter-query", state: "ok", checkedAt: new Date().toISOString(), remaining } as const);
  const store = new QuotaStore(home, privateRoot);
  assert.equal(store.record("account", "balance", read(60))?.sampleHistory, undefined);
  await store.dispose();
  const cache = JSON.parse(await readFile(join(home, "cache", "quota-snapshots.json"), "utf8"));
  assert.deepEqual(cache.items[0].sampleHistory[QUOTA_BALANCE_SERIES_KEY].points, [{ t: start, v: 60 }]);
  const reopened = new QuotaStore(home, privateRoot);
  await reopened.load();
  t.mock.timers.tick(60_000);
  const measured = reopened.record("account", "balance", read(50));
  assert.deepEqual(measured?.sampleHistory?.[QUOTA_BALANCE_SERIES_KEY].points, [{ t: start, v: 60 }, { t: Date.now(), v: 50 }]);
  await reopened.dispose();
});

test("same-name bucket forecasts preserve their measured clocks across reload and account switch", async t => {
  const root = await temporaryDirectory(t, "hikoo-quota-buckets-");
  const home = join(root, "home"), privateRoot = join(root, "private");
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const firstFingerprint = "a".repeat(16), nextFingerprint = "b".repeat(16);
  const base = { state: "ok", source: "adapter-query", accountFingerprint: firstFingerprint } as const;
  const gemini = { key: "5h", bucket: "gemini", usedPercent: 10 };
  const claude = { key: "5h", bucket: "3p", usedPercent: 40 };
  const store = new QuotaStore(home, privateRoot);
  store.record("account", "work", { ...base, checkedAt: new Date().toISOString(), windows: [gemini, claude] });
  t.mock.timers.tick(minute);
  store.record("account", "work", { ...base, checkedAt: new Date().toISOString(),
    updatedWindowBucket: "gemini", windows: [{ ...gemini, usedPercent: 20 }] });
  await store.dispose();

  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>();
  const reopened = new QuotaStore(home, privateRoot, emit);
  await reopened.load();
  t.mock.timers.tick(minute);
  const refreshed = reopened.record("account", "work", { ...base, checkedAt: new Date().toISOString(),
    updatedWindowBucket: "gemini", windows: [{ ...gemini, usedPercent: 25 }] })!;
  assert.deepEqual(refreshed.sampleHistory?.["3p:5h"].points, [{ t: start, v: 40 }]);
  assert.deepEqual(refreshed.sampleHistory?.["gemini:5h"].points, [
    { t: start, v: 10 }, { t: start + minute, v: 20 }, { t: start + 2 * minute, v: 25 },
  ]);
  assert.deepEqual(emit.mock.calls[0].arguments[0].snapshot?.sampleHistory, refreshed.sampleHistory);
  assert.deepEqual(Object.keys(projectQuotaForBuckets(refreshed, ["3p"]).sampleHistory ?? {}), ["3p:5h"]);

  let finish!: (value: HarnessQuotaUpdate) => void, startRead!: () => void;
  const waiting = new Promise<HarnessQuotaUpdate>(resolve => { finish = resolve; });
  const started = new Promise<void>(resolve => { startRead = resolve; });
  const pending = reopened.refresh("account", "work", async () => {
    startRead();
    return waiting;
  });
  await started;
  await reopened.setActiveFingerprint("account", "work", nextFingerprint);
  finish({ ...base, checkedAt: new Date().toISOString(), windows: [{ ...gemini, usedPercent: 99 }] });
  assert.deepEqual(await pending, { snapshot: null, observation: undefined });
  const changed = reopened.record("account", "work", { ...base, accountFingerprint: nextFingerprint,
    checkedAt: new Date().toISOString(), windows: [{ ...gemini, usedPercent: 0 }] })!;
  assert.deepEqual(Object.keys(changed.sampleHistory ?? {}), ["gemini:5h"]);
  assert.deepEqual(changed.sampleHistory?.["gemini:5h"].points, [{ t: Date.now(), v: 0 }]);
  await reopened.dispose();
});

test("quota updates checkedAt in memory and emits a heartbeat on the next newer observation", async t => {
  const { home, privateRoot } = await setupSessions(t), start = Date.UTC(2026, 0, 1);
  let now = start;
  const at = (ms: number) => new Date(ms).toISOString();
  const row = { source: "adapter-query", state: "ok", bucket: "claude", remaining: 65, checkedAt: at(start) } as const;
  const initial = new QuotaStore(home, privateRoot, undefined, () => now);
  initial.record("harness", "local", row);
  await initial.dispose();

  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>(), store = new QuotaStore(home, privateRoot, emit, () => now);
  await store.load();
  const file = join(home, "cache", "quota-snapshots.json");
  const persistedAt = async () => JSON.parse(await readFile(file, "utf8")).items[0].checkedAt;
  now += 59_999;
  const recent = { ...row, checkedAt: at(now) };
  store.record("harness", "local", recent);
  assert.equal(store.get("harness", "local", "claude")?.checkedAt, recent.checkedAt);
  await store.dispose();
  assert.equal(await persistedAt(), row.checkedAt);

  now += 1;
  store.record("harness", "local", row);
  store.record("harness", "local", recent);
  assert.equal(emit.mock.callCount(), 0);
  store.record("harness", "local", { ...row, checkedAt: at(now) });
  assert.equal(emit.mock.calls[0]?.arguments[0].snapshot!.checkedAt, at(now));
  await store.dispose();
  assert.equal(await persistedAt(), at(now));

  now += 1;
  store.record("harness", "local", { ...row, checkedAt: at(now), remaining: 55 });
  assert.deepEqual(emit.mock.calls.map(({ arguments: [event] }) => event.snapshot!.remaining), [65, 55]);
  await store.dispose();
});

test("partial quota reports preserve the baseline time for each retained window across reload", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.now();
  const at = (offset: number) => new Date(now + offset).toISOString();
  const main = { key: "5h", usedPercent: 10, resetsAt: at(60_000) };
  const spark = { key: "spark-5h", bucket: "spark", usedPercent: 20, resetsAt: at(60_000) };
  const row = { source: "adapter-query", state: "ok", accountFingerprint: "a".repeat(16) } as const;
  const store = new QuotaStore(home, privateRoot);
  store.record("account", "pool", { ...row, checkedAt: at(0), windows: [main, spark] });
  store.record("account", "pool", { ...row, checkedAt: at(1000), updatedWindowBucket: "spark", windows: [{ ...spark, usedPercent: 25 }] });
  await store.dispose();

  const transitions: Array<[string, string, string, number]> = [];
  const reopened = new QuotaStore(home, privateRoot, undefined, undefined, undefined, (prev, next) => {
    for (const before of prev.windows ?? []) {
      const after = next.windows?.find(window => window.key === before.key);
      if (after && after.usedPercent !== before.usedPercent)
        transitions.push([before.key, prev.checkedAt, next.checkedAt, after.usedPercent! - before.usedPercent!]);
    }
  });
  await reopened.load();
  reopened.record("account", "pool", { ...row, checkedAt: at(2000), updatedWindowBucket: null, windows: [{ ...main, usedPercent: 15 }] });
  reopened.record("account", "pool", { ...row, checkedAt: at(2000), windows: [main] });
  reopened.record("account", "pool", { ...row, checkedAt: at(3000), accountFingerprint: "b".repeat(16), windows: [spark] });
  assert.deepEqual(transitions, [["5h", at(0), at(2000), 5]]);
  await reopened.dispose();
});

test("legacy runtime-error reports preserve live sibling windows and their own cooldowns", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const at = (offset: number) => new Date(now + offset).toISOString();
  const store = new QuotaStore(home, privateRoot);
  const fingerprint = "a".repeat(16);
  const gemini = { key: "gemini-5h", bucket: "gemini", usedPercent: 30, resetsAt: at(60_000) };
  const thirdParty = { key: "3p-weekly", bucket: "3p", usedPercent: 10, resetsAt: at(120_000) };
  const first = { source: "adapter-query", state: "ok", checkedAt: at(0), accountFingerprint: fingerprint } as const;
  const affected = { ...thirdParty, usedPercent: 100, status: "exhausted" } as const;
  const report = { ...first, checkedAt: at(1), source: "runtime-error", state: "exhausted",
    message: "Third-party window exhausted", resetsAt: thirdParty.resetsAt, windows: [affected] } as const;
  store.record("harness", "local", { ...first, windows: [gemini, thirdParty] });
  const observed = store.record("harness", "local", { ...report, windows: [affected] })!;
  assert.deepEqual([observed.windows, observed.resetsAt, observed.message], [[gemini, affected], thirdParty.resetsAt, report.message]);
  assert.equal(projectQuotaForBuckets(observed, ["gemini"]).state, "ok");
  assert.equal(projectQuotaForBuckets(observed, ["3p"]).state, "exhausted");

  const exhaustedGemini = { ...gemini, usedPercent: 100, status: "exhausted" } as const;
  store.observe("harness", "local", { ...report, checkedAt: at(2), windows: [affected] });
  store.observe("harness", "local", { ...report, checkedAt: at(3), resetsAt: gemini.resetsAt, windows: [exhaustedGemini] });
  await store.refresh("harness", "local", async () => null);
  const both = store.get("harness", "local")!;
  assert.deepEqual(both.windows, [affected, exhaustedGemini]);
  assert.equal(projectQuotaForBuckets(both, ["3p"]).resetsAt, thirdParty.resetsAt);
  assert.equal(projectQuotaForBuckets(both, ["gemini"]).resetsAt, gemini.resetsAt);
  t.mock.timers.tick(60_001);
  const remainingCooldown = store.get("harness", "local")!;
  assert.equal(projectQuotaForBuckets(remainingCooldown, ["3p"]).state, "exhausted");
  assert.equal(projectQuotaForBuckets(remainingCooldown, ["gemini"]).state, "unknown");
  await store.dispose();
});

test("quota cache persists sanitized monotonic observations and projects expiry", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>(), store = new QuotaStore(home, privateRoot, emit);
  const at = (ms: number) => new Date(now + ms).toISOString(), file = join(home, "cache", "quota-snapshots.json");
  const row = { state: "low", source: "harness-event", checkedAt: at(0), message: "Paid credits in use acct@example.invalid", apiKey: "fixture-secret",
    windows: [
      { key: "5h", usedPercent: 100, resetsAt: at(60_000) },
      { key: "7d", bucket: "opus", usedPercent: 100, resetsAt: at(120_000) },
      { key: "30d", bucket: "sonnet", remaining: 9, limit: 10, resetsAt: at(180_000) },
      { key: "rpm", usedPercent: 25, resetsAt: at(60_000) },
      { key: "daily", usedPercent: 5, windowMinutes: 1440 },
    ] } satisfies HarnessQuotaUpdate & { apiKey: string };
  const accountFingerprint = "a".repeat(16);
  const first = store.record("account", "paid", { ...row, remaining: 7, unit: "credits", paidCreditsFallback: true, accountFingerprint,
    windows: [row.windows[0], { ...row.windows[1], usedPercent: 85 }] });
  store.record("account", "unlimited", { ...row, resetsAt: at(60_000) });
  store.record("account", "empty", { ...row, remaining: 0, unit: "credits", message: undefined });
  store.record("account", "limited", { ...row, source: "runtime-error", remaining: 7, unit: "credits",
    windows: [{ key: "5h", usedPercent: 100 }], message: "HTTP 429\nretry" });
  assert.deepEqual(store.record("account", "paid", { ...row, checkedAt: at(-1) }), first);
  await store.dispose();
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  const persisted = await readFile(file, "utf8");
  assert.doesNotMatch(persisted, /fixture-secret|acct@example.invalid|HTTP 429/);
  const reboot = new QuotaStore(home, privateRoot);
  await reboot.load();
  assert.equal(reboot.get("account", "paid", undefined, accountFingerprint)?.paidCreditsFallback, true);
  assert.equal(reboot.get("account", "paid", undefined, "b".repeat(16)), null);
  assert.deepEqual(emit.mock.calls.map(({ arguments: [{ snapshot }] }) => {
    const { message, ...persisted } = snapshot!;
    return persisted;
  }), reboot.list());
  const lookup = (id: string) => reboot.get("account", id), states = () => reboot.list().map(quota => quota.state);
  assert.deepEqual(states(), ["low", "low", "exhausted", "exhausted"]);
  assert.deepEqual([lookup("limited")?.resetsAt, lookup("limited")?.message], [at(120_000), undefined]);
  t.mock.timers.tick(60_000);
  const reset5h = { key: "5h", usedPercent: 0, resetElapsed: true };
  const reset7d = { key: "7d", bucket: "opus", usedPercent: 0, resetElapsed: true };
  assert.deepEqual(states(), ["low", "low", "exhausted", "exhausted"]);
  assert.deepEqual([lookup("unlimited")?.windows, lookup("unlimited")?.resetsAt, lookup("unlimited")?.message, lookup("paid")?.message],
    [[reset5h, row.windows[1], row.windows[2], row.windows[4]], at(120_000), undefined, undefined]);
  t.mock.timers.tick(60_000);
  assert.deepEqual(states(), ["ok", "ok", "exhausted", "ok"]);
  assert.deepEqual([lookup("limited")?.windows, lookup("limited")?.resetsAt, lookup("limited")?.message], [undefined, undefined, undefined]);
  assert.deepEqual([lookup("unlimited")?.windows, lookup("unlimited")?.resetsAt],
    [[reset5h, reset7d, row.windows[2], row.windows[4]], at(180_000)]);
  t.mock.timers.tick(2 * 24 * 60 * 60_000);
  assert.deepEqual([lookup("unlimited")?.windows, lookup("unlimited")?.resetsAt, lookup("unlimited")?.message],
    [[reset5h, reset7d, { key: "30d", bucket: "sonnet", remaining: 10, limit: 10, usedPercent: 0, resetElapsed: true }, row.windows[4]], undefined, undefined]);
  assert.equal(lookup("empty")?.state, "exhausted");
  const expiredReboot = new QuotaStore(home, privateRoot);
  await expiredReboot.load();
  assert.deepEqual(expiredReboot.list(), reboot.list());
  assert.equal(await readFile(file, "utf8"), persisted);
  await reboot.invalidate("account", "limited");
  assert.equal(lookup("limited"), null);
});

test("quota cache accepts bounded third-party windows and reloads only approved short labels", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const checkedAt = new Date().toISOString();
  const models = Array.from({ length: 32 }, (_, index) => `gpt-${index}`.padEnd(160, "x"));
  const thirdParty = { key: "3p-5h", bucket: "3p", label: "GPT 5h", models, usedPercent: 30 };
  const report = { source: "adapter-query", state: "ok", checkedAt, windows: [
    { key: "gemini-5h", bucket: "gemini", label: "Raw provider label", usedPercent: 15 }, thirdParty,
  ] } satisfies HarnessQuotaUpdate;
  const store = new QuotaStore(home, privateRoot);
  assert.equal(store.record("harness", "local", { ...report, windows: [{ ...thirdParty, group: "Third party" }] }), null);
  assert.equal(store.record("harness", "local", { ...report, windows: [{ ...thirdParty, models: [...models, "gpt-over-limit"] }] }), null);
  assert.deepEqual(store.record("harness", "local", report)?.windows, report.windows);
  await store.dispose();
  const reloaded = new QuotaStore(home, privateRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.get("harness", "local")?.windows?.map(window => [window.key, window.label]),
    [["gemini-5h", undefined], ["3p-5h", "GPT 5h"]]);
});

test("alternating Codex single-bucket observations keep the other account window until it expires", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const now = Date.UTC(2026, 11, 17);
  t.mock.timers.enable({ apis: ["Date"], now });
  const clock = (ms: number) => new Date(now + ms).toISOString();
  const row = { checkedAt: clock(0), source: "harness-event", state: "exhausted" } as const;
  const standard = { key: "5h", usedPercent: 15, resetsAt: clock(3_600_000) };
  const spark = { key: "spark-5h", bucket: "spark", status: "exhausted", usedPercent: 100, resetsAt: clock(7_200_000) } as const;
  const store = new QuotaStore(home, privateRoot);
  store.record("account", "primary", { ...row, windows: [standard, spark] });
  const picked = (buckets: string[]) => resolveHarnessAccountPool("codex", ["primary", "backup"].map((id, priority) =>
    ({ id, targetId: "codex", label: id, priority, createdAt: row.checkedAt, updatedAt: row.checkedAt, quota: store.get("account", id) })),
  Date.now(), buckets).selectedAccountId;
  for (const report of [
    { ...row, checkedAt: clock(10), updatedWindowBucket: "spark", windows: [spark] },
    { ...row, checkedAt: clock(20), updatedWindowBucket: null, state: "ok", windows: [standard] },
  ] satisfies HarnessQuotaUpdate[]) {
    store.observe("account", "primary", report);
    await Promise.resolve();
    assert.deepEqual(store.get("account", "primary")?.windows, [standard, spark]);
    assert.deepEqual([picked(["codex"]), picked(["spark"])], ["primary", "backup"]);
  }
  store.observe("account", "primary", { ...row, checkedAt: clock(30), updatedWindowBucket: "spark", windows: [spark] });
  store.observe("account", "primary", { ...row, checkedAt: clock(31), updatedWindowBucket: null, state: "ok", windows: [standard] });
  await store.dispose();
  const reloaded = new QuotaStore(home, privateRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.get("account", "primary")?.windows, [standard, spark]);
  t.mock.timers.tick(7_200_000);
  const refreshed = { ...standard, resetsAt: clock(10_800_000) };
  reloaded.record("account", "primary", { ...row, state: "ok", checkedAt: clock(7_200_000), updatedWindowBucket: null, windows: [refreshed] });
  assert.deepEqual(reloaded.get("account", "primary")?.windows, [refreshed]);
  await reloaded.dispose();
});

test("F-02 a Spark cooldown retains the cached balance and a newer shared report across reload", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const at = (offset: number) => new Date(now + offset).toISOString();
  const shared = { key: "5h", usedPercent: 100, resetsAt: at(180_000) };
  const spark = { key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt: at(120_000) } as const;
  const paidReport = { source: "adapter-query", state: "low", remaining: 15, unit: "credits",
    paidCreditsAvailable: true, paidCreditsFallback: true, windows: [shared] } satisfies Omit<HarnessQuotaUpdate, "checkedAt">;
  const store = new QuotaStore(home, privateRoot);
  const sample = { key: spark.key, bucket: spark.bucket, resetsAt: spark.resetsAt, usedPercent: 20 };
  store.record("account", "work", { ...paidReport, checkedAt: at(0), windows: [shared, sample] });
  await store.dispose();
  const transition = t.mock.fn();
  const cached = new QuotaStore(home, privateRoot, undefined, undefined, undefined, transition);
  await cached.load();

  const cooldown = { source: "runtime-error", state: "exhausted", remaining: 0, windows: [spark] } satisfies Omit<HarnessQuotaUpdate, "checkedAt">;
  const snapshot = cached.record("account", "work", { ...cooldown, checkedAt: at(1) })!;
  assert.deepEqual([snapshot.source, snapshot.state, snapshot.paidCreditsFallback, snapshot.runtimeErrorBuckets],
    ["adapter-query", "low", true, ["spark"]]);
  const standard = projectQuotaForBuckets(snapshot, ["codex"]);
  assert.deepEqual([standard.state, standard.paidCreditsFallback, standard.remaining], ["low", true, 15]);
  assert.equal(transition.mock.callCount(), 0);
  await cached.dispose();

  const active = new QuotaStore(home, privateRoot);
  await active.load();
  const reloaded = active.get("account", "work")!;
  assert.deepEqual([reloaded.source, reloaded.state, reloaded.paidCreditsFallback, reloaded.runtimeErrorBuckets],
    ["adapter-query", "low", true, ["spark"]]);
  const next = await active.refresh("account", "work", async () => {
    active.observe("account", "work", { ...cooldown, checkedAt: at(2) });
    return { ...paidReport, state: "exhausted", checkedAt: at(3), updatedWindowBucket: null,
      remaining: 0, paidCreditsAvailable: undefined, paidCreditsFallback: undefined };
  });
  assert.deepEqual([next.snapshot?.source, next.snapshot?.remaining, next.snapshot?.runtimeErrorBuckets],
    ["adapter-query", 0, ["spark"]]);

  const global = { source: "runtime-error", state: "exhausted", checkedAt: at(4), resetsAt: at(60_000) } as const;
  const globalObservation = active.record("account", "work", global);
  assert.deepEqual(active.record("account", "work", { ...cooldown, checkedAt: at(5) }), globalObservation);
  await active.dispose();

  const reopened = new QuotaStore(home, privateRoot);
  await reopened.load();
  assert.equal(projectQuotaForBuckets(reopened.get("account", "work")!, ["codex"]).source, "runtime-error");
  t.mock.timers.tick(60_000);
  const beforeReset = reopened.get("account", "work")!;
  assert.equal(projectQuotaForBuckets(beforeReset, ["spark"]).resetsAt, spark.resetsAt);
  assert.equal(projectQuotaForBuckets(beforeReset, ["codex"]).paidCreditsFallback, undefined);
  t.mock.timers.tick(60_000);
  const recovered = reopened.get("account", "work")!;
  assert.deepEqual([recovered.source, recovered.state, recovered.remaining, recovered.windows, recovered.runtimeErrorBuckets],
    ["adapter-query", "exhausted", 0, [shared], undefined]);
  await reopened.dispose();
});

for (const recoveredBucket of [false, true]) {
  test(`B01 full-account 429 survives ${recoveredBucket ? "a healthy Spark report" : "a new and extended Spark cooldown"}`, async t => {
    const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
    t.mock.timers.enable({ apis: ["Date"], now });
    const at = (ms: number) => new Date(now + ms).toISOString();
    const shared = { key: "5h", usedPercent: 25 };
    const spark = { key: "spark-5h", bucket: "spark", usedPercent: 20 };
    const baseline = { source: "adapter-query", state: "ok", checkedAt: at(0), windows: [shared, spark] } as const;
    const store = new QuotaStore(home, privateRoot);
    store.record("account", "work", { ...baseline, windows: [shared, spark] });
    const global = { source: "runtime-error", state: "exhausted", checkedAt: at(1), resetsAt: at(60_000) } as const;
    store.record("account", "work", global);
    const limit = (checkedAt: number, resetAt: number) => store.record("account", "work", {
      ...global, checkedAt: at(checkedAt), resetsAt: at(resetAt),
      windows: [{ ...spark, status: "exhausted", resetsAt: at(resetAt) }],
    });
    limit(2, 120_000);
    limit(3, 180_000);
    limit(4, 90_000);
    if (recoveredBucket) store.record("account", "work", {
      ...baseline, checkedAt: at(5), updatedWindowBucket: "spark", windows: [{ ...spark, usedPercent: 40 }],
    });
    assert.deepEqual([store.get("account", "work")?.source, store.get("account", "work")?.resetsAt],
      ["runtime-error", at(60_000)]);
    await store.dispose();

    const reloaded = new QuotaStore(home, privateRoot);
    await reloaded.load();
    assert.equal(reloaded.get("account", "work")?.resetsAt, at(60_000));
    t.mock.timers.tick(60_000);
    const quota = reloaded.get("account", "work")!;
    assert.equal(projectQuotaForBuckets(quota, ["codex"]).state, "ok");
    const projected = projectQuotaForBuckets(quota, ["spark"]);
    assert.deepEqual([projected.state, projected.resetsAt], recoveredBucket ? ["ok", undefined] : ["exhausted", at(180_000)]);
    t.mock.timers.tick(120_000);
    assert.equal(reloaded.get("account", "work")?.runtimeErrorBuckets, undefined);
    await reloaded.dispose();
  });
}

for (const authFirst of [false, true]) {
  test(`B02 account auth persists when ${authFirst ? "401 comes before Spark" : "Spark comes before 401"}`, async t => {
    const { home, privateRoot } = await setupSessions(t), now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const accountFingerprint = "a".repeat(16);
    const store = new QuotaStore(home, privateRoot);
    const health = { accountFingerprint, source: "adapter-query", state: "ok", remaining: 15,
      unit: "credits", windows: [{ key: "5h", usedPercent: 25 }] } satisfies Omit<HarnessQuotaUpdate, "checkedAt">;
    store.record("account", "work", { ...health, checkedAt: at(0) });
    const auth = { accountFingerprint, source: "adapter-query", state: "unknown", errorKind: "auth", message: "HTTP 401" } as const;
    const spark = { key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt: at(120_000) } as const;
    const limit = { accountFingerprint, source: "runtime-error", state: "exhausted", windows: [spark] } as const;
    await store.refresh("account", "work", async () => ({ ...(authFirst ? auth : limit), windows: authFirst ? undefined : [spark], checkedAt: at(1) }));
    store.observe("account", "work", { ...(authFirst ? limit : auth), windows: authFirst ? [spark] : undefined, checkedAt: at(2) });
    const current = (await store.refresh("account", "work", async () => null)).snapshot;
    assert.deepEqual([current?.source, current?.errorKind], ["adapter-query", "auth"]);
    await store.dispose();

    const reloaded = new QuotaStore(home, privateRoot);
    await reloaded.load();
    reloaded.record("account", "work", { ...health, checkedAt: at(3), updatedWindowBucket: "spark",
      windows: [{ key: spark.key, bucket: "spark", usedPercent: 15 }] });
    const quota = reloaded.get("account", "work");
    const row = { targetId: "codex", id: "work", label: "Work", createdAt: at(0), updatedAt: at(0), quota };
    for (const buckets of [undefined, ["codex"], ["spark"]])
      assert.equal(resolveHarnessAccountPool("codex", [row], now, buckets).candidates[0]?.reason, "auth");
    assert.equal(reloaded.record("account", "work", { ...health, checkedAt: at(4) })?.state, "ok");
    await reloaded.dispose();
  });
}

test("B03 a mixed account report derives the top-level state from shared subscription and balance", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.now();
  const at = (ms: number) => new Date(now + ms).toISOString();
  const shared = { key: "5h", usedPercent: 100, resetsAt: at(180_000) };
  const spark = { key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt: at(120_000) } as const;
  const paid = { source: "adapter-query", state: "exhausted", remaining: 15, unit: "credits",
    paidCreditsAvailable: true, windows: [shared, spark] } satisfies Omit<HarnessQuotaUpdate, "checkedAt">;
  const store = new QuotaStore(home, privateRoot);
  const first = store.record("account", "work", { ...paid, checkedAt: at(0) })!;
  assert.deepEqual([first.state, first.paidCreditsFallback], ["low", true]);
  assert.equal(projectQuotaForBuckets(first), first);
  assert.equal(projectQuotaForBuckets(first, ["spark"]).state, "exhausted");
  const limited = store.record("account", "work", {
    source: "runtime-error", state: "exhausted", checkedAt: at(1), windows: [spark],
  });
  assert.deepEqual([limited?.state, limited?.paidCreditsFallback], ["low", true]);
  const empty = store.record("account", "work", { ...paid, checkedAt: at(2), remaining: 0 });
  assert.deepEqual([empty?.state, empty?.paidCreditsFallback], ["exhausted", undefined]);
  await store.dispose();
});

test("BEAR-04 a bucket cooldown preserves the source of a measured sibling", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const at = (ms: number) => new Date(now + ms).toISOString();
  const measured = { key: "gemini-5h", bucket: "gemini", usedPercent: 20, resetsAt: at(120_000) };
  const store = new QuotaStore(home, privateRoot);
  store.record("account", "work", { source: "response-header", checkedAt: at(0), state: "ok", windows: [measured] });
  const quota = store.record("account", "work", { source: "runtime-error", checkedAt: at(1), state: "exhausted",
    windows: [{ key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt: at(60_000) }] })!;
  assert.equal(projectQuotaForBuckets(quota, ["gemini"]).source, "response-header");
  assert.equal(projectQuotaForBuckets(quota, ["spark"]).source, "runtime-error");
  t.mock.timers.tick(60_000);
  assert.equal(store.get("account", "work")?.source, "response-header");
  await store.dispose();
});

test("quota limits offline profiles and plugin events to their authorized scope", async t => {
  const { home, privateRoot, adapter: { targetId } } = await setupSessions(t), seen: string[] = [];
  const own = join(privateRoot, "harness-accounts", targetId, "work"), member = memberAccountProfile(privateRoot, targetId, "project", "lead", "work");
  await writeResource(home, "identity", "daily", { harness: "local", accountId: "work" });
  await Promise.all([own, member, join(accountProfilesPath(home), targetId, "daily")].map(dir => mkdir(dir, { recursive: true })));
  assert.deepEqual(await accountQuotaProfiles(privateRoot, { targetId, id: "work" }), [own, await realpath(member)]);
  const runtime = new ThroneRuntime({ rootDir: home, canObserveEvent: (_, id) => id === "hikoo.probe" });
  t.after(() => runtime.stopAll());
  for (const id of ["hikoo.probe", "example.probe"]) {
    runtime.registerModule({ manifest: { manifestVersion: 1, protocolMajor: 1, id, name: id, version: "1.0.0", kind: "capability" },
      activate: ({ host }) => ({ dispose: host.onEvent(CORE_QUOTA_CHANGED_EVENT, () => seen.push(id)) }) });
    await runtime.start(id);
  }
  runtime.emitEvent(CORE_QUOTA_CHANGED_EVENT);
  assert.deepEqual(seen, ["hikoo.probe"]);
});

test("runtime cooldown survives refresh failures and keeps the last periodic observation across restarts", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new QuotaStore(home, privateRoot);
  const accountFingerprint = "a".repeat(16);
  const read = (store: QuotaStore) => store.get("account", "work");
  const periodic = {
    source: "adapter-query", state: "ok", checkedAt: new Date(now).toISOString(),
    accountFingerprint, remaining: 25, windows: [
      { key: "5h", usedPercent: 45, resetsAt: new Date(now + 60_000).toISOString() },
      { key: "7d", usedPercent: 20, windowMinutes: 10080 },
    ],
  } satisfies HarnessQuotaUpdate;
  const success = store.record("account", "work", periodic);
  t.mock.timers.tick(1);
  store.observe("account", "work", {
    source: "runtime-error", state: "exhausted", checkedAt: new Date().toISOString(),
    accountFingerprint, remaining: 0, windows: [{ key: "rpm", usedPercent: 100 }],
  });
  const cooldown = (await store.refresh("account", "work", async () => null)).snapshot;
  assert.equal(cooldown?.source, "runtime-error");
  assert.equal(cooldown.state, "exhausted");

  t.mock.timers.tick(1);
  const failure = { state: "unknown", source: "adapter-query", checkedAt: new Date().toISOString(), accountFingerprint,
    errorKind: "transient" } satisfies HarnessQuotaUpdate;
  const afterFailure = (await store.refresh("account", "work", async () => failure)).snapshot;
  assert.deepEqual(afterFailure, cooldown);
  const pool = resolveHarnessAccountPool("codex", [{ id: "work", targetId: "codex", label: "Work",
    createdAt: periodic.checkedAt, updatedAt: periodic.checkedAt, quota: afterFailure }]);
  assert.equal(pool.candidates[0]?.tier, "cooldown");
  assert.equal(pool.selectedAccountId, null);
  await store.dispose();

  const file = join(home, "cache", "quota-snapshots.json"), cache = JSON.parse(await readFile(file, "utf8"));
  const scope = { scope: "account", scopeId: "work" } as const;
  await writeFile(file, JSON.stringify({ ...cache, items: [...cache.items,
    { ...scope, ...failure, errorKind: undefined },
    { ...scope, ...periodic, checkedAt: failure.checkedAt, stale: true },
  ] }));
  const reopened = new QuotaStore(home, privateRoot);
  await reopened.load();
  assert.deepEqual(read(reopened), cooldown);
  t.mock.timers.tick(119_999);
  const recovered = read(reopened);
  assert.deepEqual(recovered, read(store));
  assert.deepEqual(recovered, {
    ...success, windows: [{ key: "5h", usedPercent: 0, resetElapsed: true }, success?.windows?.[1]],
  });
  assert.equal(reopened.record("account", "work", { ...failure, checkedAt: new Date().toISOString() })?.errorKind, "transient");
  await reopened.invalidate("account", "work");
  assert.equal(read(reopened), null);
});

test("a first runtime limit clears on fresh quota, account change, logout or invalidation", async t => {
  const { home, privateRoot } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const store = new QuotaStore(home, privateRoot), first = "a".repeat(16), next = "b".repeat(16);
  const active = (fingerprint: string | null) => store.setActiveFingerprint("account", "work", fingerprint);
  const record = (update: Omit<HarnessQuotaUpdate, "checkedAt">) => {
    t.mock.timers.tick(1);
    return store.record("account", "work", { ...update, checkedAt: new Date().toISOString() });
  };
  const limit = { state: "exhausted", source: "runtime-error", accountFingerprint: first } as const;
  const read = () => store.get("account", "work");

  await active(first);
  const cooldown = record(limit);
  assert.equal(cooldown?.source, "runtime-error");
  assert.deepEqual(record({ ...limit, state: "unknown", source: "adapter-query", errorKind: "parse" }), cooldown);
  assert.equal(record({ state: "ok", source: "adapter-query", accountFingerprint: first, remaining: 20 })?.state, "ok");
  record(limit);
  await active(next);
  assert.equal(read(), null);
  assert.equal(record(limit), null);
  assert.equal(record({ ...limit, accountFingerprint: next })?.accountFingerprint, next);
  await active(null);
  assert.equal(read(), null);
  assert.equal(record({ ...limit, accountFingerprint: next }), null);

  await active(next);
  record({ ...limit, accountFingerprint: next });
  await store.invalidate("account", "work");
  assert.equal(read(), null);
});

test("short quota windows use their observation time when no reset is declared", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new QuotaStore(home, privateRoot);
  const short = { key: "burst", usedPercent: 100, windowMinutes: 15 };
  const cycle = { key: "5h", usedPercent: 20, windowMinutes: 300 };
  store.record("harness", "local", { source: "harness-event", state: "exhausted", checkedAt: new Date(now).toISOString(),
    windows: [short, cycle] });
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.deepEqual(store.get("harness", "local")?.windows, [short, cycle]);
  t.mock.timers.tick(1);
  assert.equal(store.get("harness", "local")?.state, "ok");
  assert.deepEqual(store.get("harness", "local")?.windows, [cycle]);
  t.mock.timers.tick(5 * 60 * 60_000);
  assert.deepEqual(store.get("harness", "local")?.windows, [cycle]);
  await store.dispose();
});

test("W0-B07 retained short windows expire at their original sample time across a partial refresh and reload", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
  const minute = 60_000, at = (minutes: number) => new Date(now + minutes * minute).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new QuotaStore(home, privateRoot);
  const short = { key: "burst", usedPercent: 100, windowMinutes: 15 };
  const periodic = { key: "5h", usedPercent: 20, windowMinutes: 300 };
  const spark = { key: "spark-5h", bucket: "spark", usedPercent: 35, windowMinutes: 300 };
  const report = { source: "adapter-query", state: "ok" } as const;
  const read = (store: QuotaStore) => store.get("account", "work");
  t.mock.timers.tick(10 * minute);
  const merged = await store.refresh("account", "work", async () => {
    store.observe("account", "work", { ...report, checkedAt: at(0), windows: [short, periodic] });
    return { ...report, checkedAt: at(10), updatedWindowBucket: "spark", windows: [spark] };
  });
  assert.equal(merged.snapshot?.checkedAt, at(10));
  assert.equal(merged.snapshot?.state, "exhausted");
  await store.dispose();
  const file = join(home, "cache", "quota-snapshots.json");
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(persisted.items[0].windows[0].observedAt, at(0));

  t.mock.timers.tick(5 * minute - 1);
  assert.equal(read(store)?.state, "exhausted");
  t.mock.timers.tick(1);
  const reopened = new QuotaStore(home, privateRoot);
  await reopened.load();
  for (const current of [store, reopened]) {
    assert.equal(read(current)?.state, "ok");
    assert.deepEqual(read(current)?.windows, [periodic, spark]);
  }

  // Older caches persisted the per-window sample time without an explicit reset time.
  delete persisted.items[0].windows[0].resetsAt;
  delete persisted.items[0].resetsAt;
  await writeFile(file, JSON.stringify(persisted));
  const legacy = new QuotaStore(home, privateRoot);
  await legacy.load();
  assert.deepEqual(read(legacy)?.windows, [periodic, spark]);
  const nextSpark = { ...spark, usedPercent: 40 };
  const next = await legacy.refresh("account", "work", async () =>
    ({ ...report, checkedAt: at(15), updatedWindowBucket: "spark", windows: [nextSpark] }));
  assert.equal(next.snapshot?.state, "ok");
  assert.deepEqual(next.snapshot?.windows, [periodic, nextSpark]);
  await legacy.dispose();
  const written = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(written.items[0].windows.map((window: { key: string }) => window.key), ["5h", "spark-5h"]);
});

test("subscription override survives reload and clears back to the unmodified quota", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" };
  const value = { date: "2027-01-31", renewalMode: "monthly" };
  const set = (input: typeof value | null) => f.core<QuotaGetResult>("quota.subscription.set", { ...ref, value: input });
  const fingerprint = t.mock.fn(async () => "a".repeat(16));
  const subscriptionExpiresAt = "2027-02-01T00:00:00.000Z", checkedAt = new Date().toISOString();
  Object.assign(f.adapter, { readAccountFingerprint: fingerprint, readQuotaOffline: async () => ({
    state: "ok", source: "adapter-query", accountFingerprint: "a".repeat(16), checkedAt, remaining: 5, subscriptionExpiresAt,
  }) });
  await set(value);
  await f.resources.recover();
  const [empty] = (await f.core<QuotaListResult>("quota.list", {})).items;
  assert.deepEqual((await f.core<QuotaGetResult>("quota.get", ref)).snapshot, empty);
  assert.deepEqual([empty.subscriptionOverride, Date.parse(empty.checkedAt), fingerprint.mock.callCount()], [value, 0, 0]);
  await f.confirm();
  const { snapshot } = await f.core<QuotaGetResult>("quota.refresh", ref);
  assert.deepEqual([snapshot?.subscriptionOverride, snapshot?.subscriptionExpiresAt], [value, subscriptionExpiresAt]);
  const events: QuotaChangedEvent[] = [];
  t.after(f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, e => events.push(e as QuotaChangedEvent)));
  const cleared = (await set(null)).snapshot;
  assert.deepEqual([cleared?.subscriptionOverride, cleared?.subscriptionExpiresAt, cleared?.checkedAt], [undefined, subscriptionExpiresAt, checkedAt]);
  assert.deepEqual(events.map(e => e.snapshot), [cleared, { ...cleared, scope: "account", scopeId: nativeHarnessAccountId(f.adapter.targetId) }]);
  await assert.rejects(set({ ...value, date: "2027-02-29" }), { code: "INVALID_ARGUMENT" });
});

test("only Gate can list the scoped gateway subscription overrides", async t => {
  const pluginId = "hikoo.fixture-gateway", { core, home } = await setupSessions(t, { pluginId });
  const scope = "gateway", scopeId = "provider", value = { date: "2027-01-31", renewalMode: "once" };
  await writeResource(home, scope, scopeId, { protocol: "openai-chat", upstreamUrl: "https://fixture.invalid/v1", authMode: "none" });
  await core("quota.subscription.set", { scope, scopeId, value });
  const list = "quota.subscription.list";
  await assert.rejects(core(list, { scope }, { callerKind: "ui", callerId: pluginId }), { code: "FORBIDDEN" });
  assert.deepEqual(await core(list, { scope }, { callerKind: "plugin", callerId: pluginId }), { items: [{ scope, scopeId, ...value }] });
});

test("automatic expiry alone never replaces a quota reading or survives loss of the claim", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" };
  const accountFingerprint = "a".repeat(16), checkedAt = new Date().toISOString(), subscriptionExpiresAt = "2027-02-01T00:00:00.000Z";
  let reading: HarnessQuotaUpdate | null = { accountFingerprint, checkedAt, state: "ok", remaining: 5, source: "adapter-query" };
  Object.assign(f.adapter, { readAccountFingerprint: async () => accountFingerprint, readQuotaOffline: async () => reading });
  await f.confirm();
  const refresh = () => f.core<QuotaGetResult>("quota.refresh", ref).then(result => result.snapshot);
  const original = await refresh();
  reading = { accountFingerprint, checkedAt: new Date(0).toISOString(), state: "unknown", source: "adapter-query", subscriptionExpiresAt };
  const current = await refresh();
  assert.deepEqual([current?.remaining, current?.checkedAt, current?.subscriptionExpiresAt], [5, checkedAt, subscriptionExpiresAt]);
  reading = null;
  assert.deepEqual(await refresh(), original);
});

test("cached automatic dates verify the current profile on list, get and manual clear", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" };
  const profile = join(cleanProfilesPath(f.home), f.adapter.targetId, "local");
  await mkdir(profile, { recursive: true });
  await writeResource(f.home, "harness", "local", { targetId: f.adapter.targetId, entryPath: f.entryPath, nativeExtensions: false });
  let accountFingerprint = "a".repeat(16);
  const subscriptionExpiresAt = "2027-02-01T00:00:00.000Z";
  Object.assign(f.adapter, { readAccountFingerprint: async () => accountFingerprint, readQuotaOffline: async () => ({
    accountFingerprint, state: "unknown", source: "adapter-query", checkedAt: new Date(0).toISOString(), subscriptionExpiresAt,
  }) });
  await f.confirm();
  const seed = async () => assert.equal((await f.core<QuotaGetResult>("quota.refresh", ref)).snapshot?.subscriptionExpiresAt, subscriptionExpiresAt);
  await seed();
  accountFingerprint = "b".repeat(16);
  assert.deepEqual(await f.core("quota.list", { scope: ref.scope }), { items: [] });
  await seed();
  await f.core("quota.subscription.set", { ...ref, value: { date: "2027-01-31", renewalMode: "once" } });
  accountFingerprint = "c".repeat(16);
  assert.deepEqual(await f.core("quota.subscription.set", { ...ref, value: null }), { snapshot: null });
  await seed();
  await rename(profile, profile + "-moved");
  assert.deepEqual(await f.core("quota.get", ref), { snapshot: null });
});

test("same-account claim loss on a cached read preserves the measured quota", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" };
  const accountFingerprint = "a".repeat(16), subscriptionExpiresAt = "2027-02-01T00:00:00.000Z", checkedAt = new Date().toISOString();
  let valid = true;
  Object.assign(f.adapter, {
    readAccountFingerprint: async (opts?: { expectedSubscriptionExpiresAt?: string }) =>
      !valid && opts?.expectedSubscriptionExpiresAt === subscriptionExpiresAt ? null : accountFingerprint,
    readQuotaOffline: async () => ({ state: "ok", source: "adapter-query", remaining: 5, checkedAt, accountFingerprint, subscriptionExpiresAt, planLabel: "Plus" }),
  });
  const { snapshot } = await f.core<QuotaGetResult>("quota.refresh", ref);
  assert.equal(snapshot?.subscriptionExpiresAt, subscriptionExpiresAt);
  valid = false;
  const { subscriptionExpiresAt: expiry, planLabel, ...reading } = snapshot!;
  assert.deepEqual(await f.core("quota.get", ref), { snapshot: reading });
});

test("account switch marks only manual invalidation events for the native mirror and its buckets", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" };
  const value = { date: "2027-01-31", renewalMode: "once" };
  let accountFingerprint = "a".repeat(16);
  const reading = { state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(), remaining: 5,
    accountFingerprint, planLabel: "Plus", subscriptionExpiresAt: "2027-02-01T00:00:00.000Z" } as const;
  Object.assign(f.adapter, { readAccountFingerprint: async () => accountFingerprint, readQuotaOffline: async () => reading });
  await f.confirm();
  await f.core("quota.refresh", ref);
  f.resources["quota"].record("harness", "local", { ...reading, bucket: "spark" });
  await f.core("quota.subscription.set", { ...ref, value });
  const events: QuotaChangedEvent[] = [];
  t.after(f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, e => events.push(e as QuotaChangedEvent)));
  accountFingerprint = "b".repeat(16);
  const manual = { state: "unknown", source: "adapter-query", checkedAt: new Date(0).toISOString(), subscriptionOverride: value };
  assert.deepEqual(await f.core("quota.get", ref), { snapshot: { ...ref, ...manual } });
  const mirror = { scope: "account", scopeId: nativeHarnessAccountId(f.adapter.targetId) };
  assert.deepEqual(events, [{}, { bucket: "spark" }].flatMap(bucket => [ref, mirror].map(subject => ({
    ...subject, ...bucket, snapshot: { ...subject, ...bucket, ...manual, observationInvalidated: true },
  }))));
});

test("quota RPC reads active native sessions and stays cold without a profile", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" } as const;
  const offline = t.mock.fn(async () => null);
  Object.assign(f.adapter, { readQuotaOffline: offline });
  await writeResource(f.home, "harness", "local", { targetId: f.adapter.targetId, entryPath: f.entryPath, nativeExtensions: false });
  assert.deepEqual(await f.core("quota.refresh", ref), { snapshot: null });
  assert.deepEqual([offline.mock.callCount(), f.adapter.opened.length], [0, 0]);
  await f.confirm();
  const { id } = await f.call<{ id: string }>("sessions.open", { harness: "local", cwd: f.workspace }, host);
  let manual: boolean | undefined;
  f.chase.getSession(id, callerKey(host))!.readQuota = async options => {
    manual = options?.manual;
    return { state: "exhausted", source: "harness-event",
      checkedAt: new Date().toISOString(), remaining: 20, resetsAt: new Date(0).toISOString(), message: "cooldown\nnext" };
  };
  const { snapshot } = await f.core<QuotaGetResult>("quota.refresh", ref);
  assert.equal(manual, true);
  assert.deepEqual([snapshot?.scope, snapshot?.scopeId, snapshot?.remaining, snapshot?.state, snapshot?.message, offline.mock.callCount()], ["harness", "local", 20, "ok", "cooldown next", 0]);
  assert.deepEqual(await f.core<QuotaListResult>("quota.list", { scope: "harness" }, owner), { items: [snapshot] });
  assert.deepEqual(await f.core("quota.get", ref), { snapshot });
  await assert.rejects(f.core("quota.refresh", ref, { callerKind: "plugin", callerId: "example.third-party" }), { code: "FORBIDDEN" });
});

test("manual quota probes a clean profile before the first session and verifies its fingerprint", async t => {
  const f = await setupSessions(t), { home, entryPath, adapter } = f;
  await writeResource(home, "harness", "local", { targetId: adapter.targetId, entryPath, nativeExtensions: false });
  await f.confirm();
  const configDir = join(home, "runtime", "clean-profiles", adapter.targetId, "local");
  const accountFingerprint = "a".repeat(16);
  let fingerprint: string | null = null;
  let loginDuringProbe = false;
  const read = t.mock.fn(async (_options: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
    if (loginDuringProbe) fingerprint = accountFingerprint;
    return { source: "adapter-query", state: "ok", remaining: 42, checkedAt: new Date().toISOString(), accountFingerprint };
  });
  Object.assign(adapter, { readQuotaOffline: read, readAccountFingerprint: async () => fingerprint });
  const refresh = (auto: boolean) => f.core<QuotaGetResult>("quota.refresh", { scope: "harness", scopeId: "local", auto });
  assert.deepEqual(await refresh(true), { snapshot: null });
  assert.equal(read.mock.callCount(), 0);
  await assert.rejects(lstat(configDir), { code: "ENOENT" });
  assert.deepEqual(await refresh(false), { snapshot: null });
  assert.equal(read.mock.callCount(), 1);
  const [options] = read.mock.calls[0].arguments;
  assert.deepEqual([options.entryPath, options.environment?.configDir, options.expectedFingerprint], [entryPath, configDir, undefined]);
  assert.equal((await lstat(configDir)).isDirectory(), true);
  loginDuringProbe = true;
  assert.equal((await refresh(false)).snapshot?.accountFingerprint, accountFingerprint);
  assert.equal(read.mock.callCount(), 2);
  assert.equal(adapter.opened.length, 0);
});

test("automatic quota refresh respects both TTLs and an exhausted window's reset", async t => {
  const { core, adapter } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  let values: Partial<HarnessQuotaUpdate> = { remaining: 75 };
  const read = t.mock.fn(async (_options: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => ({
    checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", ...values,
  }));
  Object.assign(adapter, { readQuotaOffline: read });
  const refresh = (auto = true) => core<QuotaGetResult>("quota.refresh", { scope: "harness", scopeId: "local", auto });
  for (const [mode, ttl] of [["offline", 60_000], ["manual-online", 5 * 60_000]] as const) {
    adapter.capabilities.quotaMode = mode;
    const initial = await refresh(false);
    const reads = read.mock.callCount();
    assert.equal(read.mock.calls[reads - 1].arguments[0].manual, true);
    t.mock.timers.tick(ttl - 1);
    assert.deepEqual(await refresh(), initial);
    assert.equal(read.mock.callCount(), reads);
    t.mock.timers.tick(1);
    assert.notEqual((await refresh(true)).snapshot?.checkedAt, initial.snapshot?.checkedAt);
    assert.equal(read.mock.calls[reads].arguments[0].manual, false);
  }
  for (const expiredQuota of ["window", "balance"]) {
    t.mock.timers.tick(1);
    const resetsAt = new Date(Date.now() + 30_000).toISOString();
    values = expiredQuota === "window" ? { windows: [{ key: "5h", usedPercent: 100, resetsAt }] } : { remaining: 0, resetsAt };
    assert.equal((await refresh(false)).snapshot?.state, "exhausted");
    values = { remaining: 60 };
    t.mock.timers.tick(29_999);
    assert.equal((await refresh()).snapshot?.state, "exhausted");
    t.mock.timers.tick(1);
    assert.equal((await refresh()).snapshot?.remaining, 60);
  }
});

test("automatic manual-online quota authorizes a probe without forcing it", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  f.adapter.capabilities.quotaMode = "manual-online";
  const read = t.mock.fn(async ({ manual, allowOnline, entryPath }: HarnessReadQuotaOptions) =>
    (manual || allowOnline) && entryPath === f.entryPath
      ? { checkedAt: new Date().toISOString(), state: "ok", source: "adapter-query", remaining: 42 } as const : null);
  Object.assign(f.adapter, { readQuotaOffline: read });
  const ref = { scope: "harness", scopeId: "local", auto: true };
  assert.equal((await f.core<QuotaGetResult>("quota.refresh", ref)).snapshot?.remaining, 42);
  assert.equal((await f.core<QuotaGetResult>("quota.refresh", ref)).snapshot?.remaining, 42);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(read.mock.calls[0].arguments[0].manual, false);
  assert.equal(read.mock.calls[0].arguments[0].allowOnline, true);
});

test("a fresh offline sample falls back online within 24 hours of subscription expiry", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  f.adapter.capabilities.quotaMode = "offline";
  const calls: boolean[] = [];
  Object.assign(f.adapter, { readQuotaOffline: async ({ allowOnline }: HarnessReadQuotaOptions) => {
    calls.push(!!allowOnline);
    return { checkedAt: new Date().toISOString(), state: "ok", source: "adapter-query", remaining: 75,
      subscriptionExpiresAt: new Date(now + 86_400_000 + QUOTA_AUTO_REFRESH_OFFLINE_MS).toISOString() };
  } });
  const refresh = () => f.core("quota.refresh", { scope: "harness", scopeId: "local", auto: true });
  for (let i = 0; i < 3; i++) {
    await refresh();
    t.mock.timers.tick(QUOTA_AUTO_REFRESH_OFFLINE_MS);
  }
  assert.deepEqual(calls, [false, false, true, false]);
});

test("automatic offline quota probes only at reset or age threshold when idle and outside cooldown", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const { adapter } = f;
  adapter.capabilities.quotaMode = "offline";
  const sample = (at: number, remaining: number): HarnessQuotaUpdate => ({
    checkedAt: new Date(at).toISOString(), state: "ok", source: "adapter-query", remaining,
  });
  let local = { ...sample(now, 75), windows: [{ key: "5h", usedPercent: 25, resetsAt: new Date(now + 120_000).toISOString() }] };
  let online: HarnessQuotaUpdate | null = null;
  const read = t.mock.fn(async ({ allowOnline, manual }: HarnessReadQuotaOptions) =>
    allowOnline ? online : manual ? sample(Date.now(), 65) : local);
  Object.assign(adapter, { readQuotaOffline: read });
  const ref = { scope: "harness", scopeId: "local" };
  const refresh = (auto = true) => f.core<QuotaGetResult>("quota.refresh", { ...ref, auto });
  const probes = () => read.mock.calls.filter(call => call.arguments[0].allowOnline === true).length;
  await refresh();
  assert.equal(probes(), 0, "fresh local sample wins on first pass");
  t.mock.timers.tick(119_999);
  await refresh();
  assert.equal(probes(), 0);
  t.mock.timers.tick(1);
  await refresh();
  assert.equal(probes(), 1, "a non-exhausted periodic window still needs a fresh sample after reset");
  await refresh(false);
  local = { ...local, ...sample(Date.now(), 65), windows: [] };
  // A local sample can cross a second reset before the online cooldown elapses.
  const checkedAt = Date.now();
  local.windows = [{ key: "5h", usedPercent: 50, resetsAt: new Date(checkedAt + 90_000).toISOString() }];
  t.mock.timers.tick(60_000);
  await refresh();
  t.mock.timers.tick(30_000);
  await refresh();
  assert.equal(probes(), 1, "the same scope cannot run two automatic online probes within five minutes");
  t.mock.timers.tick(210_000);
  online = sample(Date.now(), 52);
  assert.equal((await refresh()).snapshot?.remaining, 52);
  assert.equal(probes(), 2);

  const { id } = await f.call<{ id: string }>("sessions.open", { harness: "local", cwd: f.workspace }, host);
  const active = f.chase.getSession(id, callerKey(host))!;
  active.readQuota = async () => sample(Date.now() - 30 * 60_000, 52);
  t.mock.timers.tick(30 * 60_000);
  await refresh();
  assert.equal(probes(), 2, "a session already provides live quota");
  active.readQuota = undefined;
  let finish!: (result: Awaited<ReturnType<typeof active.send>>) => void, started!: () => void;
  const turn = new Promise<Awaited<ReturnType<typeof active.send>>>(resolve => { finish = resolve; });
  const sending = new Promise<void>(resolve => { started = resolve; });
  active.send = async () => { started(); return turn; };
  const pending = f.call("harness.send", { sessionId: id, text: "in flight" }, host);
  await sending;
  try {
    await refresh();
    assert.equal(probes(), 2, "a running turn prevents a new CLI probe");
  } finally {
    finish({ messageId: "fixture-turn", accepted: true, complete: true, nativeSessionId: active.nativeSessionId! });
    await pending;
  }
  await f.call("harness.closeSession", { sessionId: id }, host);
  online = sample(Date.now(), 43);
  assert.equal((await refresh()).snapshot?.remaining, 43);
  assert.equal(probes(), 3, "the idle scope is refreshed after its sample reaches 30 minutes");
});

test("B08 missing local logs do not back off offline quota through a reset or online cooldown", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const now = Date.UTC(2026, 0, 1), minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  f.adapter.capabilities.quotaMode = "offline";
  const online: number[] = [];
  Object.assign(f.adapter, { readQuotaOffline: async ({ manual, allowOnline }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate | null> => {
    assert.equal(manual, false);
    if (!allowOnline) return null;
    const elapsed = (Date.now() - now) / minute;
    online.push(elapsed);
    const reset = elapsed === 0 ? 17 : elapsed === 17 ? 19 : 60;
    return { state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(),
      windows: [{ key: "5h", usedPercent: 40, resetsAt: new Date(now + reset * minute).toISOString() }] };
  } });
  const ref = { scope: "harness", scopeId: "local", auto: true };
  for (let i = 0; i <= 22; i++) {
    await f.core("quota.refresh", ref);
    t.mock.timers.tick(minute);
  }
  t.diagnostic(`online probe minutes: ${online.join(", ")}`);
  assert.deepEqual(online, [0, 17, 22]);
});

test("B07 background quota shares a native target and account transitions clear all of its entrances", { timeout: 5000 }, async t => {
  const f = await setupSessions(t);
  const { core, adapter, home, privateRoot, resources, runtime } = f;
  await f.confirm();
  for (const id of ["other", "isolated"]) {
    const entryPath = join(f.root, id + "-cli");
    await writeFile(entryPath, "Fake adapter entry\n", { mode: 0o755 });
    await writeResource(home, "harness", id, { specVersion: "1", id, targetId: adapter.targetId, entryPath,
      nativeExtensions: id !== "isolated" });
    const { digest } = await core<{ digest: string }>("harness.preview", { harnessId: id });
    await core("harness.confirm", { harnessId: id, digest });
  }
  const profile = join(cleanProfilesPath(home), adapter.targetId, "isolated");
  await mkdir(profile, { recursive: true });
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  adapter.capabilities.quotaMode = "manual-online";
  let holdNative = false, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  t.signal.addEventListener("abort", release, { once: true });
  const read = t.mock.fn(async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
    const checkedAt = new Date().toISOString();
    if (holdNative && !environment) { entered(); await held; }
    return { state: "ok", source: "adapter-query", checkedAt, remaining: environment?.configDir === profile ? 81 : 63 };
  });
  Object.assign(adapter, { readQuotaOffline: read });
  const nativeId = nativeHarnessAccountId(adapter.targetId);
  const list = async () => (await core<QuotaListResult>("quota.list", {})).items.map(row => row.scopeId).sort();
  const events: QuotaChangedEvent[] = [];
  t.after(runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  await resources["pollQuota"]();
  const entries = read.mock.calls.map(call => basename(call.arguments[0].entryPath ?? ""));
  t.diagnostic(`first poll CLI entries: ${entries.sort().join(", ")}`);
  assert.deepEqual(entries, [basename(f.entryPath), "isolated-cli"].sort());
  assert.deepEqual(await list(), ["isolated", "local"]);

  // A previous version can have persisted a bucket on the secondary native entry.
  resources["quota"].record("harness", "other", { state: "ok", source: "adapter-query", remaining: 63,
    checkedAt: new Date().toISOString(), bucket: "sonnet" });
  const alias = { scope: "harness", scopeId: "other" };
  holdNative = true;
  const pending = core<QuotaGetResult>("quota.refresh", alias);
  await started;
  try {
    await core("harnessAccounts.update", { accountId: nativeId, enabled: false });
  } finally {
    holdNative = false;
    release();
  }
  assert.deepEqual(await pending, { snapshot: null });
  assert.ok(events.some(event => event.scopeId === alias.scopeId && event.bucket === "sonnet" && event.snapshot === null));
  assert.deepEqual(await list(), ["isolated"]);
  assert.deepEqual(await core("quota.get", alias), { snapshot: null });
  const reloaded = new QuotaStore(home, privateRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.list().map(row => row.scopeId), ["isolated"]);

  read.mock.resetCalls();
  t.mock.timers.tick(360_000);
  await resources["pollQuota"]();
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0].environment?.configDir), [profile]);
  await core("harnessAccounts.update", { accountId: nativeId, enabled: true });
  await resources["pollQuota"]();
  assert.deepEqual(await list(), ["isolated", "local"]);
  adapter.login = "logged-out";
  await core("harnessAccounts.auth.status", { accountId: nativeId, refresh: true });
  assert.deepEqual(await list(), ["isolated"]);
});

test("Codex startup reads a signed-in account's subscription before the first tick without going online", async t => {
  const { adapter, core, confirm, resources } = await setupSessions(t, undefined, undefined, "codex-cli");
  adapter.capabilities.quotaMode = "offline";
  await confirm();
  await core("harnessAccounts.create", { id: "team", targetId: adapter.targetId, label: "Team" });
  await core("harnessAccounts.auth.status", { accountId: "team", refresh: true });
  const subscriptionExpiresAt = "2027-02-01T00:00:00.000Z";
  const read = t.mock.fn(async ({ environment }: HarnessReadQuotaOptions) => environment?.configDir ? {
    checkedAt: new Date(0).toISOString(), state: "unknown", source: "adapter-query", subscriptionExpiresAt,
  } : null);
  Object.assign(adapter, { readQuotaOffline: read });
  await resources.startQuotaPolling();
  assert.equal((await core<QuotaGetResult>("quota.get", { scope: "account", scopeId: "team" })).snapshot?.subscriptionExpiresAt, subscriptionExpiresAt);
  assert.ok(read.mock.calls.every(call => !call.arguments[0].allowOnline));
});

test("background quota polling obeys the saved switch, deduplicates native reads, and caps contention and retry", { timeout: 5000 }, async t => {
  const gateway = "hikoo.fixture-gateway";
  const f = await setupSessions(t, { pluginId: gateway });
  const { home, privateRoot, core, adapter, resources, runtime } = f;
  const prefs = join(home, "desktop", "ui-preferences.json");
  await mkdir(join(home, "desktop"));
  await writeFile(prefs, JSON.stringify({ quotaAutoRefresh: false }));
  await resources.recover();
  await f.confirm();
  const managedIds = ["first", "second", "third", "failing", "disabled", "signed-out"];
  for (const id of managedIds) {
    await core("harnessAccounts.create", { id, targetId: adapter.targetId, label: id, enabled: id !== "disabled" });
    if (id !== "signed-out") await core("harnessAccounts.auth.status", { accountId: id, refresh: true });
  }
  const gatewayQuery = t.mock.fn(async (params: Record<string, unknown>) => {
    assert.deepEqual(params, { refresh: true, auto: true });
    return { snapshots: [] };
  });
  runtime.registerModule({ manifest: { id: gateway, name: gateway, version: "1.0.0", manifestVersion: 1, protocolMajor: 1, kind: "capability" },
    activate: () => ({ methods: { "gateways.quota.get": gatewayQuery } }) });
  await writeResource(home, "gateway", "provider", { protocol: "openai-chat", upstreamUrl: "https://fixture.invalid/v1", authMode: "none" });
  let tick: (() => void) | undefined, pollTimer: NodeJS.Timeout | undefined;
  const poll = () => tick?.();
  const set = globalThis.setInterval, clear = globalThis.clearInterval;
  t.mock.method(globalThis, "setInterval", (callback: () => void, delay: number) => {
    const timer = set(callback, delay);
    if (delay === QUOTA_AUTO_REFRESH_OFFLINE_MS) { tick = callback; pollTimer = timer; }
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer?: NodeJS.Timeout) => {
    if (timer && timer === pollTimer) { tick = undefined; pollTimer = undefined; }
    clear(timer);
  });
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  let release!: () => void, saturated!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const three = new Promise<void>(resolve => { saturated = resolve; });
  t.signal.addEventListener("abort", release, { once: true });
  const calls = new Map<string, number>();
  let concurrent = 0, peak = 0, fail = true;
  Object.assign(adapter, { readQuotaOffline: async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
    const label = environment?.configDir ? basename(environment.configDir) : "native";
    if (environment) assert.equal(environment.configDir, join(privateRoot, "harness-accounts", adapter.targetId, label));
    calls.set(label, (calls.get(label) ?? 0) + 1);
    peak = Math.max(peak, ++concurrent);
    if (concurrent === 3) saturated();
    await hold;
    concurrent--;
    return { source: "adapter-query", checkedAt: new Date().toISOString(), ...(label === "failing" && fail
      ? { state: "unknown", errorKind: "transient" } : { state: "ok", remaining: 42 }) };
  } });
  const events: QuotaChangedEvent[] = [];
  t.after(runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  await resources.startQuotaPolling();
  assert.equal(tick, undefined);
  assert.deepEqual(await core("quota.refresh", { scope: "harness", scopeId: "local", auto: true }), { snapshot: null });
  assert.equal(calls.size, 0);
  assert.equal(gatewayQuery.mock.callCount(), 0);
  resources.setQuotaAutoRefresh(true);
  assert.ok(typeof tick === "function");
  assert.equal(pollTimer?.hasRef(), false);
  const run = poll();
  try {
    await three;
    assert.equal(peak, 3);
    assert.equal(calls.size, 3);
    await poll();
    assert.equal(calls.size, 3, "a busy tick does not enqueue another pass");
    resources.setQuotaAutoRefresh(false);
  } finally { release(); }
  await run;
  assert.equal(calls.size, 3, "disabling polling cancels queued probes");
  assert.equal(events.length, 0, "disabled polling cannot publish delayed results");
  calls.clear();
  gatewayQuery.mock.resetCalls();
  resources.setQuotaAutoRefresh(true);
  await poll();
  assert.deepEqual([...calls.keys()].sort(), ["failing", "first", "native", "second", "third"]);
  assert.equal(calls.get("native"), 1);
  assert.equal(gatewayQuery.mock.callCount(), 1);
  assert.deepEqual(events.map(event => event.scopeId).sort(), ["first", "local", nativeHarnessAccountId(adapter.targetId), "second", "third"].sort());
  clock.tick(60_000);
  await poll();
  assert.equal(calls.get("failing"), 2);
  clock.tick(60_000);
  await poll();
  assert.equal(calls.get("failing"), 2);
  clock.tick(60_000);
  fail = false;
  await poll();
  assert.equal(calls.get("failing"), 3);
  assert.ok(events.some(event => event.scopeId === "failing" && event.snapshot?.remaining === 42));
  resources.setQuotaAutoRefresh(false);
  assert.equal(tick, undefined);
  resources.setQuotaAutoRefresh(true);
  assert.ok(tick);
  await resources.dispose();
  assert.equal(tick, undefined);
});

test("automatic quota backs off failures without replacing valid cache and manual success resets the backoff", async t => {
  const { core, adapter } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  let values: Partial<HarnessQuotaUpdate> = { remaining: 75 };
  let throws = false;
  const read = t.mock.fn(async (): Promise<HarnessQuotaUpdate> => {
    if (throws) throw new Error("Quota adapter unavailable");
    return { checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", ...values };
  });
  Object.assign(adapter, { readQuotaOffline: read });
  const refresh = (auto = true) => core<QuotaGetResult>("quota.refresh", { scope: "harness", scopeId: "local", ...(auto && { auto }) });
  const assertSkipped = async (cached: QuotaGetResult) => {
    const count = read.mock.callCount();
    assert.deepEqual(await refresh(), cached);
    assert.equal(read.mock.callCount(), count);
  };
  for (const [errorKind, base] of [["transient", 60_000], ["parse", 10 * 60_000]] as const) {
    values = { remaining: 75 };
    const cached = await refresh(false);
    t.mock.timers.tick(60_000);
    values = { state: "unknown", errorKind };
    const count = read.mock.callCount();
    assert.deepEqual(await refresh(), cached);
    t.mock.timers.tick(base - 1);
    await assertSkipped(cached);
    t.mock.timers.tick(1);
    assert.deepEqual(await refresh(), cached);
    assert.equal(read.mock.callCount(), count + 2);
    t.mock.timers.tick(2 * base - 1);
    await assertSkipped(cached);
    t.mock.timers.tick(1);
    assert.deepEqual(await refresh(), cached);
    assert.equal(read.mock.callCount(), count + 3);
  }

  values = { remaining: 75 };
  const cached = await refresh(false);
  t.mock.timers.tick(60_000);
  values = { source: "runtime-error", state: "exhausted", resetsAt: new Date(Date.now() + 180_000).toISOString() };
  assert.deepEqual(await refresh(), cached);
  t.mock.timers.tick(179_999);
  await assertSkipped(cached);
  t.mock.timers.tick(1);
  throws = true;
  const count = read.mock.callCount();
  assert.deepEqual(await refresh(), cached);
  assert.equal(read.mock.callCount(), count + 1);
  await assertSkipped(cached);
  throws = false;
  values = { remaining: 60 };
  assert.equal((await refresh(false)).snapshot?.remaining, 60);
  t.mock.timers.tick(60_000);
  values = { remaining: 55 };
  assert.equal((await refresh()).snapshot?.remaining, 55);
});

test("an automatic quota miss keeps the cached snapshot and lets manual refresh bypass backoff", async t => {
  const { core, adapter } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  let remaining = 75;
  const read = t.mock.fn(async ({ manual }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate | null> => {
    if (manual !== true) return null;
    return { checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", remaining };
  });
  Object.assign(adapter, { readQuotaOffline: read });
  const ref = { scope: "harness", scopeId: "local" };
  const refresh = (auto: boolean) => core<QuotaGetResult>("quota.refresh", { ...ref, auto });
  const cached = await refresh(false);
  assert.equal(cached.snapshot?.remaining, 75);

  t.mock.timers.tick(60_000);
  remaining = 60;
  assert.deepEqual(await refresh(true), cached);
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual(await core("quota.get", ref), cached);
  t.mock.timers.tick(59_999);
  assert.deepEqual(await refresh(true), cached);
  assert.equal(read.mock.callCount(), 2);

  assert.equal((await refresh(false)).snapshot?.remaining, 60);
  assert.deepEqual(read.mock.calls.map(({ arguments: [{ manual }] }) => manual), [true, false, true]);
});

test("manual callers share a retry after a failed automatic flight and an unchanged read keeps the backoff", { timeout: 5000 }, async t => {
  const { core, adapter } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const ref = { scope: "harness", scopeId: "local" };
  const refresh = (auto = false) => core<QuotaGetResult>("quota.refresh", { ...ref, ...(auto && { auto }) });
  const observation: HarnessQuotaUpdate = { checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", remaining: 75 };
  let reply = async (): Promise<HarnessQuotaUpdate> => observation;
  const read = t.mock.fn(() => reply());
  Object.assign(adapter, { readQuotaOffline: read });
  const cached = await refresh();

  let reading!: () => void, release!: () => void, bothJoining!: () => void;
  const readingAuto = new Promise<void>(resolve => { reading = resolve; });
  const holdAuto = new Promise<void>(resolve => { release = resolve; });
  const joined = new Promise<void>(resolve => { bothJoining = resolve; });
  t.signal.addEventListener("abort", release, { once: true });
  const storeRefresh = QuotaStore.prototype.refresh;
  let manualCalls = 0;
  t.mock.method(QuotaStore.prototype, "refresh", function (this: QuotaStore, ...args: Parameters<typeof storeRefresh>) {
    const result = storeRefresh.apply(this, args);
    if (!args[4] && ++manualCalls === 2) bothJoining();
    return result;
  });
  reply = async () => {
    reply = async () => observation;
    reading();
    await holdAuto;
    return { source: "adapter-query", state: "unknown", errorKind: "parse", checkedAt: new Date().toISOString() };
  };

  t.mock.timers.tick(60_000);
  const automatic = refresh(true);
  await readingAuto;
  const manual = Promise.all([refresh(), refresh()]);
  try {
    await joined;
    assert.equal(read.mock.callCount(), 2);
  } finally {
    release();
  }
  assert.deepEqual(await automatic, cached);
  assert.deepEqual(await manual, [cached, cached]);
  assert.equal(read.mock.callCount(), 3);
  assert.deepEqual(await core("quota.get", ref), cached);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await refresh(true), cached);
  assert.equal(read.mock.callCount(), 3);

  reply = async () => ({ ...observation, checkedAt: new Date().toISOString(), remaining: 60 });
  assert.equal((await refresh()).snapshot?.remaining, 60);
  t.mock.timers.tick(60_000);
  assert.equal((await refresh(true)).snapshot?.checkedAt, new Date().toISOString());
  assert.equal(read.mock.callCount(), 5);
});

test("W0-B05 a manual read that only updates metadata keeps the full automatic parse backoff", async t => {
  const { core, adapter } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const ref = { scope: "harness", scopeId: "local" };
  const refresh = (auto = false) => core<QuotaGetResult>("quota.refresh", { ...ref, auto });
  const report = { source: "adapter-query", state: "ok", checkedAt: new Date().toISOString(), remaining: 75 } as const;
  let manualReply: HarnessQuotaUpdate = report;
  const read = t.mock.fn(async ({ manual }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => manual
    ? manualReply : { source: "adapter-query", state: "unknown", errorKind: "parse", checkedAt: new Date().toISOString() });
  Object.assign(adapter, { readQuotaOffline: read });
  await refresh();
  t.mock.timers.tick(60_000);
  await refresh(true);
  manualReply = { ...report, planLabel: "Pro", source: "harness-event" };
  const manual = await refresh();
  assert.equal(manual.snapshot?.planLabel, "Pro");
  assert.equal(manual.snapshot?.checkedAt, report.checkedAt);
  t.mock.timers.tick(599_999);
  assert.deepEqual(await refresh(true), manual);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0].manual), [true, false, true]);
  t.mock.timers.tick(1);
  await refresh(true);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0].manual), [true, false, true, false]);
});

test("automatic quota skips ineligible accounts, permanent outcomes, and adapters without an offline read", async t => {
  const f = await setupSessions(t);
  let outcome: Partial<HarnessQuotaUpdate> = {};
  const read = t.mock.fn(async (): Promise<HarnessQuotaUpdate> => ({
    checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", ...outcome,
  }));
  const withQuota = Object.assign(f.adapter, { readQuotaOffline: read as typeof read | undefined });
  await f.confirm();
  for (const id of ["disabled", "logged-out"]) await f.core("harnessAccounts.create", { id, label: id, targetId: f.adapter.targetId });
  await f.core("harnessAccounts.auth.status", { accountId: "disabled", refresh: true });
  await f.core("harnessAccounts.update", { accountId: "disabled", enabled: false });
  const account = (scopeId: string) => f.core("quota.refresh", { scope: "account", scopeId, auto: true });
  for (const id of ["disabled", "logged-out", "missing"]) assert.deepEqual(await account(id), { snapshot: null });
  const ref = { scope: "harness", scopeId: "local" };
  const refresh = () => f.core<QuotaGetResult>("quota.refresh", { ...ref, auto: true });
  withQuota.readQuotaOffline = undefined;
  assert.deepEqual(await refresh(), { snapshot: null });
  assert.equal(read.mock.callCount(), 0);
  withQuota.readQuotaOffline = read;
  for (const terminal of [{ state: "unsupported" }, { state: "unknown", errorKind: "auth" },
    { state: "unsupported", errorKind: "retired" }] as const) {
    outcome = terminal;
    const result = await f.core<QuotaGetResult>("quota.refresh", ref);
    assert.equal(result.snapshot?.state, terminal.state);
    assert.equal(result.snapshot?.errorKind, "errorKind" in terminal ? terminal.errorKind : undefined);
    const count = read.mock.callCount();
    assert.deepEqual(await refresh(), result);
    assert.equal(read.mock.callCount(), count);
  }
});

test("automatic quota coalesces duplicate scopes and queues at most three reads while manual refresh bypasses the queue", { timeout: 5000 }, async t => {
  const f = await setupSessions(t), targetId = f.adapter.targetId;
  await f.confirm();
  await f.core("harnessAccounts.update", { accountId: nativeHarnessAccountId(targetId), enabled: false });
  const first = ["one", "two", "three"], ids = [...first, "manual", "queued"];
  for (const id of ids) {
    await f.core("harnessAccounts.create", { id, label: id, targetId });
    await f.core("harnessAccounts.auth.status", { accountId: id, refresh: true });
  }
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const reads: string[] = [];
  Object.assign(f.adapter, { readQuotaOffline: async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
    const accountId = basename(environment!.configDir!);
    reads.push(accountId);
    if (first.includes(accountId)) {
      if (reads.length === first.length) start();
      await hold;
    }
    return { checkedAt: new Date().toISOString(), state: "ok", source: "adapter-query", remaining: 70 };
  } });
  const refresh = (scopeId: string, auto = true) => f.core<QuotaGetResult>("quota.refresh", { scope: "account", scopeId, auto });
  const flights = first.map(id => refresh(id));
  try {
    await started;
    flights.push(refresh("manual"), refresh("queued"));
    assert.deepEqual(await refresh(first[0]), { snapshot: null });
    assert.equal((await refresh("manual", false)).snapshot?.remaining, 70);
    assert.deepEqual([...reads].sort(), [...first, "manual"].sort());
  } finally { release(); }
  assert.ok((await Promise.all(flights)).every(result => result.snapshot?.remaining === 70 || result.snapshot === null));
  assert.deepEqual([...reads].sort(), [...ids].sort());
  const pool = await f.core<HarnessAccountPoolRefreshResult>("harnessAccounts.pool.refresh", { targetId, auto: true });
  assert.deepEqual(pool.results.map(row => row.snapshot?.remaining), ids.map(() => 70));
  assert.deepEqual([...reads].sort(), [...ids].sort());
});

test("a native fingerprint change discards automatic quota backoff along with the old cache", async t => {
  const { adapter, core } = await setupSessions(t);
  let fingerprint = "a".repeat(16), failure = true;
  const read = t.mock.fn(async (): Promise<HarnessQuotaUpdate> => ({
    checkedAt: new Date().toISOString(), source: "adapter-query", accountFingerprint: fingerprint,
    ...(failure ? { state: "unknown", errorKind: "parse" } : { state: "ok", remaining: 45 }),
  }));
  const readFingerprint = t.mock.fn(async () => fingerprint);
  Object.assign(adapter, { readAccountFingerprint: readFingerprint, readQuotaOffline: read });
  const refresh = () => core<QuotaGetResult>("quota.refresh", { scope: "harness", scopeId: "local", auto: true });
  assert.deepEqual(await refresh(), { snapshot: null });
  readFingerprint.mock.resetCalls();
  fingerprint = "b".repeat(16);
  assert.deepEqual(await refresh(), { snapshot: null });
  assert.equal(readFingerprint.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(await core("quota.get", { scope: "harness", scopeId: "local" }), { snapshot: null });
  assert.equal(readFingerprint.mock.callCount(), 1);
  failure = false;
  assert.equal((await refresh()).snapshot?.accountFingerprint, fingerprint);
  assert.equal(read.mock.callCount(), 2);
});

test("automatic refresh skips fingerprint reads for fresh, unsupported, auth, retired and active cooldown observations", async t => {
  const { adapter, core } = await setupSessions(t);
  const fingerprint = "a".repeat(16);
  const readFingerprint = t.mock.fn(async () => fingerprint);
  let row: Partial<HarnessQuotaUpdate> = {};
  Object.assign(adapter, { readAccountFingerprint: readFingerprint, readQuotaOffline: async () => ({
    checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", remaining: 40, accountFingerprint: fingerprint, ...row,
  }) });
  t.mock.timers.enable({ apis: ["Date"] });
  const ref = { scope: "harness", scopeId: "local" };
  for (const report of [{}, { state: "unsupported" }, { state: "unknown", errorKind: "auth" },
    { state: "unknown", errorKind: "retired" }, { source: "runtime-error", state: "exhausted", remaining: 0 }] satisfies Partial<HarnessQuotaUpdate>[]) {
    row = report;
    const manual = await core<QuotaGetResult>("quota.refresh", ref);
    assert.ok(manual.snapshot);
    readFingerprint.mock.resetCalls();
    t.mock.timers.tick(report.state ? 60_000 : 30_000);
    const auto = await core<QuotaGetResult>("quota.refresh", { ...ref, auto: true });
    assert.equal(auto.snapshot?.checkedAt, manual.snapshot.checkedAt);
    assert.equal(readFingerprint.mock.callCount(), 0, report.state);
    t.mock.timers.tick(1);
  }
});

test("sixty-second quota use keeps an adapter worker alive until the full idle timeout", async t => {
  const root = await temporaryDirectory(t, "quota-idle-");
  const runtime = new ThroneRuntime({ rootDir: root });
  const dir = join(root, "adapter"), id = "vortex.quota-idle-fixture";
  const manifest = await writePluginFixture(dir, { id, kind: "harness-adapter" }, "() => ({})");
  await runtime.init();
  runtime.registerManifest(manifest, dir);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const reuse = async () => {
      const lease = await runtime.lease(id);
      lease.release();
    };
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await runtime["plugins"].get(id)?.lifecycle.run(async () => {});
    };
    await reuse();
    for (let poll = 0; poll < 2; poll++) {
      await tick(QUOTA_AUTO_REFRESH_OFFLINE_MS);
      assert.equal(runtime.getPluginStatus(id)?.state, "running");
      await reuse();
    }
    await tick(149_999);
    assert.equal(runtime.getPluginStatus(id)?.state, "running");
    await tick(1);
    assert.equal(runtime.getPluginStatus(id)?.state, "stopped");
  } finally {
    t.mock.timers.reset();
    await runtime.stopAll();
  }
});

test("native quota RPC discards stale events and active sessions after a fingerprint change", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" } as const;
  const first = "a".repeat(16), next = "b".repeat(16);
  let fingerprint = first;
  const listeners: Array<(row: HarnessQuotaUpdate) => void> = [];
  const update = (accountFingerprint: string, remaining: number): HarnessQuotaUpdate => ({
    accountFingerprint, remaining, source: "harness-event", state: "ok", checkedAt: new Date().toISOString(),
  });
  Object.assign(f.adapter, { readAccountFingerprint: async () => fingerprint });
  const remote = await bridgeAdapter(f, "vortex.adapter.fingerprint", [...adapterMethods, "adapter.auth.fingerprint"]);
  assert.equal(await remote.readAccountFingerprint?.(), first);
  const open = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: Parameters<typeof open>[0]) => {
    const session = await open(options), connected = fingerprint;
    session.onQuota = listener => { listeners.push(listener); return () => {}; };
    session.readQuota = async () => update(connected, connected === first ? 10 : 20);
    return session;
  });
  await f.confirm();
  const launch = () => f.call("sessions.open", { harness: "local", cwd: f.workspace }, host);
  const get = () => f.core<QuotaGetResult>("quota.get", ref).then(result => result.snapshot?.remaining);
  await launch();
  listeners[0](update(first, 10));
  assert.equal(await get(), 10);
  fingerprint = next;
  assert.deepEqual(await f.core("quota.list", { scope: "harness" }, owner), { items: [] });
  listeners[0](update(first, 99));
  assert.equal(await get(), undefined);
  assert.equal(await f.chase.readActiveSessionQuota("harness", "local", undefined, next), null);
  await launch();
  const refreshed = await f.core<QuotaGetResult>("quota.refresh", ref);
  assert.deepEqual([refreshed.snapshot?.accountFingerprint, refreshed.snapshot?.remaining], [next, 20]);
  listeners[0](update(first, 99));
  assert.equal(await get(), 20);
});

test("native quota RPC attributes runtime errors to the served family and restores the planned bucket", async t => {
  const f = await setupSessions(t), ref = { scope: "harness", scopeId: "local" } as const;
  Object.assign(f.adapter, { kind: "desktop" });
  f.adapter.capabilities.quotaBuckets = "model-family";
  const listeners: ((update: HarnessQuotaUpdate) => void)[] = [];
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => {
    const session = await open(options);
    session.onQuota = listener => { listeners.push(listener); return () => {}; };
    session.readQuota = async () => ({ state: "ok", source: "adapter-query",
      checkedAt: new Date().toISOString(), servedModel: options.model });
    return session;
  };
  await f.confirm();
  const opened = await f.call<{ id: string; recordId: string; quotaScope?: { scope: string; id: string; bucket: string } }>("sessions.openMember", {
    workspaceId: "project", memberId: "lead", extra: { model: "claude-opus-5-5-high" },
  });
  assert.deepEqual(opened.quotaScope, { scope: "harness", id: "local", bucket: "claude" });
  const record = (await readSessionIndex(f.workspace, "lead"))!.records[0];
  assert.equal((record["x-vortex"] as { quotaBucket?: string }).quotaBucket, "claude");
  listeners[0]({ source: "runtime-error", state: "exhausted", checkedAt: new Date().toISOString(),
    servedModel: "gemini-4-neon-xhigh" });
  assert.equal((await f.core<QuotaGetResult>("quota.get", { ...ref, bucket: "gemini" })).snapshot?.state, "exhausted");
  assert.equal((await f.core<QuotaGetResult>("quota.refresh", { ...ref, bucket: "claude" })).snapshot?.state, "ok");
  assert.equal((await f.core<QuotaGetResult>("quota.get", ref)).snapshot, null);
  await assert.rejects(f.core("quota.get", { ...ref, bucket: "invalid:bucket" }), { code: "INVALID_ARGUMENT" });
  await f.call("harness.closeSession", { sessionId: opened.id });
  const resumed = await f.call<typeof opened>("sessions.resume", {
    recordId: opened.recordId, workspaceId: "project", memberId: "lead",
  });
  assert.deepEqual(resumed.quotaScope, opened.quotaScope);
  delete f.adapter.capabilities.quotaBuckets;
  listeners[1]({ source: "runtime-error", state: "exhausted", checkedAt: new Date().toISOString(),
    bucket: "claude", servedModel: "claude-opus-5-5-high" });
  assert.equal((await f.core<QuotaGetResult>("quota.get", ref)).snapshot?.state, "exhausted");
  assert.equal((await f.core<QuotaGetResult>("quota.get", { ...ref, bucket: "claude" })).snapshot?.state, "ok");
});

test("quota buckets persist independently and harness invalidation drops a pending bucket refresh", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>();
  const store = new QuotaStore(home, privateRoot, emit);
  const row = { source: "harness-event", state: "ok", checkedAt: new Date().toISOString() } as const;
  store.record("harness", "local", row);
  store.record("harness", "local", { ...row, state: "exhausted", bucket: "gemini" });
  store.record("harness", "local", { ...row, bucket: "claude" });
  assert.deepEqual(emit.mock.calls.map(call => call.arguments[0].bucket), [undefined, "gemini", "claude"]);
  await store.dispose();
  const restored = new QuotaStore(home, privateRoot);
  await restored.load();
  assert.equal(restored.get("harness", "local")?.state, "ok");
  assert.equal(restored.get("harness", "local", "gemini")?.state, "exhausted");
  await restored.invalidate("harness", "local", "gemini");
  assert.equal(restored.get("harness", "local", "gemini"), null);
  assert.equal(restored.get("harness", "local", "claude")?.state, "ok");
  let reading!: () => void, finish!: (row: HarnessQuotaUpdate) => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const pending = new Promise<HarnessQuotaUpdate>(resolve => { finish = resolve; });
  const refresh = restored.refresh("harness", "local", () => { reading(); return pending; }, "claude");
  await started;
  await restored.invalidate("harness", "local");
  finish(row);
  assert.equal((await refresh).snapshot, null);
  const reopened = new QuotaStore(home, privateRoot);
  await reopened.load();
  assert.deepEqual(reopened.list(), []);
});

test("a manual refresh promotes a queued observation, bounds callers and drops writes after scope invalidation", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const store = new QuotaStore(home, privateRoot);
  const at = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset).toISOString();
  const update = (remaining: number, offset: number): HarnessQuotaUpdate =>
    ({ remaining, checkedAt: at(offset), state: "ok", source: "harness-event" });
  let finish!: (value: HarnessQuotaUpdate) => void, notifyStarted!: () => void;
  const pending = new Promise<HarnessQuotaUpdate>(resolve => { finish = resolve; });
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  const read = t.mock.fn(async () => { notifyStarted(); return pending; });
  store.observe("account", "work", update(10, 1));
  const flights = Array.from({ length: 16 }, () => store.refresh("account", "work", read));
  assert.throws(() => store.refresh("account", "work", read), { code: "BUSY" });
  await started;
  assert.equal(store.get("account", "work")?.remaining, 10);
  assert.equal(read.mock.callCount(), 1);
  await store.invalidate("account", "work");
  const replacement = await store.refresh("account", "work", async () => update(60, 2));
  finish(update(4, 3));
  assert.ok((await Promise.all(flights)).every(row => row.snapshot?.remaining === 60));
  assert.equal(replacement.snapshot?.remaining, 60);
  await store.dispose();
});

test("#170 a newer exhausted manual read wins over an earlier mid-flight observation", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>();
  const store = new QuotaStore(home, privateRoot, emit);
  const now = Date.now();
  const earlier = { source: "harness-event", checkedAt: new Date(now - 1).toISOString(), state: "ok", remaining: 40 } as const;
  const exhausted = { source: "adapter-query", checkedAt: new Date(now).toISOString(), state: "exhausted", remaining: 0 } as const;
  const result = await store.refresh("account", "work", async () => {
    store.observe("account", "work", earlier);
    return exhausted;
  });
  await store.dispose();
  assert.deepEqual(result.snapshot, { ...exhausted, scope: "account", scopeId: "work" });
  assert.deepEqual(result.observation, result.snapshot);
  assert.deepEqual(store.get("account", "work"), result.snapshot);
  assert.deepEqual(emit.mock.calls.map(({ arguments: [event] }) => event.snapshot!.checkedAt), [earlier.checkedAt, exhausted.checkedAt]);
  const reloaded = new QuotaStore(home, privateRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.get("account", "work"), result.snapshot);
});

test("#170 in-flight quota reads preserve newer observations and merge newer partial windows", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const now = Date.now(), at = (offset: number) => new Date(now + offset).toISOString();
  const row = { source: "adapter-query", state: "ok", accountFingerprint: "a".repeat(16) } as const;
  const main = { key: "5h", usedPercent: 15, resetsAt: at(60_000) };
  const spark = { key: "spark-5h", bucket: "spark", usedPercent: 100, resetsAt: at(120_000) };
  const store = new QuotaStore(home, privateRoot);
  await store.setActiveFingerprint("account", "work", row.accountFingerprint);
  store.record("account", "work", { ...row, checkedAt: at(0), windows: [main, { ...spark, usedPercent: 30 }] });
  const older = await store.refresh("account", "work", async () => {
    store.observe("account", "work", { ...row, checkedAt: at(2), updatedWindowBucket: "spark", windows: [spark] });
    return { ...row, checkedAt: at(1), updatedWindowBucket: "spark", windows: [{ ...spark, usedPercent: 45 }] };
  });
  assert.equal(older.observation?.checkedAt, at(2));
  assert.deepEqual(older.snapshot?.windows, [main, spark]);

  const refreshedMain = { ...main, usedPercent: 25 };
  const refreshedSpark = { ...spark, usedPercent: 50 };
  const newer = await store.refresh("account", "work", async () => {
    store.observe("account", "work", { ...row, checkedAt: at(3), updatedWindowBucket: null, windows: [refreshedMain] });
    return { ...row, checkedAt: at(4), updatedWindowBucket: "spark", windows: [refreshedSpark] };
  });
  await store.dispose();
  assert.equal(newer.snapshot?.checkedAt, at(4));
  assert.deepEqual(newer.snapshot?.windows, [refreshedMain, refreshedSpark]);
  assert.notEqual(newer.snapshot?.state, "exhausted");
  const reloaded = new QuotaStore(home, privateRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.get("account", "work"), JSON.parse(JSON.stringify(newer.snapshot)));
});

test("#170 a manual duplicate emits a fresh observation once inside the heartbeat interval", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const now = Date.now();
  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>();
  const store = new QuotaStore(home, privateRoot, emit);
  const cached = { source: "adapter-query", state: "ok", checkedAt: new Date(now - 1).toISOString(), remaining: 40 } as const;
  const observed = { ...cached, checkedAt: new Date(now).toISOString() };
  store.record("harness", "local", cached);
  store.record("harness", "local", observed);
  assert.equal(emit.mock.callCount(), 1);
  store.record("harness", "local", observed, { forceEmit: true });
  store.record("harness", "local", observed, { forceEmit: true });
  await store.dispose();
  assert.deepEqual(emit.mock.calls.map(({ arguments: [event] }) => event.snapshot!.checkedAt), [cached.checkedAt, observed.checkedAt]);
  const persisted = JSON.parse(await readFile(join(home, "cache", "quota-snapshots.json"), "utf8"));
  assert.equal(persisted.items[0].checkedAt, observed.checkedAt);
});

test("#170 manual waiters receive and emit the successful observation made during an automatic miss", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>();
  const store = new QuotaStore(home, privateRoot, emit);
  const now = Date.now();
  const cached = { source: "adapter-query", state: "ok", checkedAt: new Date(now - 1).toISOString(), remaining: 40 } as const;
  const observed = { ...cached, checkedAt: new Date(now).toISOString() };
  store.record("harness", "local", cached);
  let start!: () => void, finish!: (value: null) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<null>(resolve => { finish = resolve; });
  const automatic = store.refresh("harness", "local", () => { start(); return pending; }, undefined, true);
  await started;
  store.observe("harness", "local", observed);
  const retry = t.mock.fn(async () => null);
  const manual = store.refresh("harness", "local", retry);
  finish(null);
  const [autoResult, manualResult] = await Promise.all([automatic, manual]);
  await store.dispose();
  assert.equal(manualResult.snapshot?.checkedAt, observed.checkedAt);
  assert.deepEqual(manualResult, autoResult);
  assert.equal(manualResult.observation?.checkedAt, observed.checkedAt);
  assert.equal(retry.mock.callCount(), 0);
  assert.deepEqual(emit.mock.calls.map(({ arguments: [event] }) => event.snapshot!.checkedAt), [cached.checkedAt, observed.checkedAt]);
  const persisted = JSON.parse(await readFile(join(home, "cache", "quota-snapshots.json"), "utf8"));
  assert.equal(persisted.items[0].checkedAt, observed.checkedAt);
});

test("W0-B05 metadata-only observations during an automatic miss still allow one shared manual retry", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const store = new QuotaStore(home, privateRoot);
  const now = Date.now();
  const cached = { source: "adapter-query", state: "ok", checkedAt: new Date(now - 1).toISOString(), remaining: 75 } as const;
  const fresh = { ...cached, checkedAt: new Date(now).toISOString(), state: "exhausted", remaining: 0 } as const;
  for (const [scopeId, metadata] of [["plan", { planLabel: "Pro" }], ["source", { source: "harness-event" }]] as const) {
    store.record("account", scopeId, cached);
    const automatic = store.refresh("account", scopeId, async () => {
      store.observe("account", scopeId, { ...cached, ...metadata });
      return null;
    }, undefined, true);
    const retry = t.mock.fn(async () => fresh);
    const pending = [store.refresh("account", scopeId, retry), store.refresh("account", scopeId, retry)];
    const [autoResult, ...manuals] = await Promise.all([automatic, ...pending]);
    await store.dispose();
    assert.deepEqual(manuals.map(result => [result.snapshot?.state, result.snapshot?.remaining]), [["exhausted", 0], ["exhausted", 0]]);
    assert.equal(retry.mock.callCount(), 1);
    assert.equal(autoResult.observation, undefined);
    assert.deepEqual(autoResult.snapshot, { ...cached, ...metadata, scope: "account", scopeId });
  }
});

test("W0-B05 equal timestamps still update exhausted quota and merge partial windows", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const store = new QuotaStore(home, privateRoot);
  const report = { source: "adapter-query", state: "ok", checkedAt: new Date().toISOString() } as const;
  const main = { key: "5h", usedPercent: 25 }, spark = { key: "spark-5h", bucket: "spark", usedPercent: 60 };
  store.record("account", "work", { ...report, windows: [main, spark] });
  const exhausted = { ...spark, usedPercent: 100 };
  const result = await store.refresh("account", "work", async () =>
    ({ ...report, updatedWindowBucket: "spark", windows: [exhausted] }));
  await store.dispose();
  assert.equal(result.snapshot?.state, "exhausted");
  assert.deepEqual(result.snapshot?.windows, [main, exhausted]);
  assert.equal(result.observation, undefined);
});

test("W0-B06 empty and successful partial reads preserve a full-account cooldown until it expires", async t => {
  const { home, privateRoot } = await setupSessions(t), now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new QuotaStore(home, privateRoot);
  const at = (offset: number) => new Date(now + offset).toISOString();
  const row = { source: "adapter-query", state: "ok", accountFingerprint: "a".repeat(16) } as const;
  const main = { key: "5h", usedPercent: 25 }, spark = { key: "spark-5h", bucket: "spark", usedPercent: 35 };
  store.record("account", "work", { ...row, checkedAt: at(0), windows: [main, spark] });
  const empty = await store.refresh("account", "work", async () => {
    t.mock.timers.tick(60_000);
    store.observe("account", "work", { source: "runtime-error", state: "exhausted", accountFingerprint: row.accountFingerprint,
      checkedAt: at(60_000), resetsAt: at(30 * 60_000), remaining: 0 });
    t.mock.timers.tick(60_000);
    return { ...row, state: "unknown", checkedAt: at(120_000), updatedWindowBucket: "spark", windows: [] };
  });
  const measured = { ...spark, usedPercent: 45 };
  const successful = await store.refresh("account", "work", async () =>
    ({ ...row, checkedAt: at(120_000), updatedWindowBucket: "spark", windows: [measured] }));
  assert.deepEqual([empty.snapshot?.source, empty.snapshot?.state, empty.snapshot?.checkedAt], ["runtime-error", "exhausted", at(60_000)]);
  assert.equal(successful.snapshot?.state, "exhausted");
  t.mock.timers.tick(30 * 60_000 - 120_000 + 1);
  const recovered = store.get("account", "work");
  assert.equal(recovered?.state, "ok");
  assert.deepEqual(recovered?.windows, [main, measured]);
  await store.dispose();
});

test("#170 changing the account fingerprint invalidates an automatic read and its manual waiter", async t => {
  const { home, privateRoot } = await setupSessions(t);
  const store = new QuotaStore(home, privateRoot);
  const before = { source: "adapter-query", state: "ok", checkedAt: new Date().toISOString(), accountFingerprint: "a".repeat(16) } as const;
  await store.setActiveFingerprint("account", "work", before.accountFingerprint);
  store.record("account", "work", before);
  let start!: () => void, finish!: (value: HarnessQuotaUpdate) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<HarnessQuotaUpdate>(resolve => { finish = resolve; });
  const automatic = store.refresh("account", "work", () => { start(); return pending; }, undefined, true);
  await started;
  const retry = t.mock.fn(async () => null);
  const manual = store.refresh("account", "work", retry);
  const after = { ...before, accountFingerprint: "b".repeat(16) };
  await store.setActiveFingerprint("account", "work", after.accountFingerprint);
  store.record("account", "work", after);
  finish({ ...before, state: "exhausted", checkedAt: new Date(Date.now() + 1).toISOString() });
  assert.equal((await automatic).observation, undefined);
  assert.deepEqual(await manual, { snapshot: null });
  assert.equal(retry.mock.callCount(), 0);
  assert.equal(store.get("account", "work")?.accountFingerprint, after.accountFingerprint);
  await store.dispose();
});

test("manual refresh ignores legacy cooldowns from workers and persisted observations", async t => {
  const { home, privateRoot } = await setupSessions(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const file = join(home, "cache", "quota-snapshots.json");
  await mkdir(join(home, "cache"), { recursive: true });
  const legacy = { scope: "account", scopeId: "work", source: "adapter-query", state: "ok", remaining: 11,
    checkedAt: new Date().toISOString(), cooldownUntil: new Date(Date.now() + 600_000).toISOString() };
  await writeFile(file, JSON.stringify({ version: 1, items: [legacy] }));
  const store = new QuotaStore(home, privateRoot);
  await store.load();
  assert.equal(store.get("account", "work")?.remaining, 11);
  assert.equal(store.get("account", "work")?.cooldownUntil, undefined);
  const read = (remaining: number) => t.mock.fn(async (_current: () => boolean, generation: number) => ({
    ...legacy, source: "adapter-query" as const, state: "ok" as const, remaining, message: String(generation),
  }));
  assert.equal((await store.refresh("account", "work", read(42))).snapshot?.remaining, 42);
  assert.equal((await store.refresh("account", "work", read(64))).snapshot?.remaining, 64);
  await store.dispose();
  assert.equal(JSON.parse(await readFile(file, "utf8")).items[0].cooldownUntil, undefined);
  const reloaded = new QuotaStore(home, privateRoot);
  await reloaded.load();
  assert.equal(reloaded.get("account", "work")?.remaining, 64);
  await reloaded.invalidate("account", "work");
  const readAfterLogin = read(42);
  const afterLogin = await reloaded.refresh("account", "work", readAfterLogin);
  assert.equal(afterLogin.snapshot?.remaining, 42);
  assert.equal(readAfterLogin.mock.calls[0].arguments[1], 1);
  await reloaded.dispose();
});

test("gateway wizard accepts only privileged loopback calls and omits credential fields", async t => {
  const caller = { callerId: "hikoo.gate-of-ai", callerKind: "plugin" } as const;
  const f = await setupSessions(t, { pluginId: caller.callerId }, undefined, "qoder-cli");
  const apiKey = "sk-hikoo-g-" + "a".repeat(24) + "-" + "b".repeat(64);
  const probeToken = "hikoo-loopback-probe-" + "f".repeat(24);
  const wizard = t.mock.fn(async (options: HarnessConfigureGatewayOptions) => ({
    ok: true, saved: options.phase === "commit", stage: "destination",
    stages: [{ stage: "destination", status: "done", detail: [options.apiKey, options.probeToken].filter(Boolean).join(" ") }],
    apiKey: options.apiKey,
  } satisfies HarnessConfigureGatewayResult & { apiKey?: string }));
  Object.assign(f.adapter, { configureGateway: wizard });
  const input = { targetId: "qoder-cli", baseUrl: "http://127.0.0.1:18321/v1", modelId: "fixture", apiKey, probeToken, phase: "commit" };
  const run = (params: Record<string, unknown> = input) => f.core<HarnessConfigureGatewayResult>("harnesses.configureGateway", params, caller);
  await assert.rejects(f.core("harnesses.configureGateway", input, owner), { code: "FORBIDDEN" });
  for (const baseUrl of ["http://127.0.0.1.evil.invalid:18321/v1", "http://127.0.0.1:18321@other.invalid", "http://127.0.0.1:18321/v1?other=1"])
    await assert.rejects(run({ ...input, baseUrl }), { code: "INVALID_ARGUMENT" });
  for (const invalid of [{ phase: "probe" }, { phase: "probe", apiKey: undefined, probeToken: undefined }, { apiKey: undefined },
    { probeToken: undefined }, { phase: undefined }])
    await assert.rejects(run({ ...input, ...invalid }), { code: "INVALID_ARGUMENT" });
  assert.equal((await run()).errorCode, "DRIVER_UNAVAILABLE");
  await f.confirm();
  const result = await run();
  assert.equal(wizard.mock.calls[0].arguments[0].entryPath, f.entryPath);
  assert.equal(result.saved, true);
  assert.equal(result.stages[0].detail, "[REDACTED] [REDACTED]");
  assert.ok(!JSON.stringify(result).includes(apiKey));
  const probed = await run({ ...input, phase: "probe", apiKey: undefined });
  assert.equal(probed.saved, false);
  assert.equal(probed.stages[0].detail, "[REDACTED]");
  assert.ok(!JSON.stringify(probed).includes(probeToken));
});

test("Qoder wizard RPCs use bounded login timeouts across ThroneClient and worker calls without loosening other RPCs", async t => {
  assert.equal(gatewayWizardTimeoutMs("gateways.externalConfig.runWizard", { targetId: "qoder-cn-cli" }), QODER_WIZARD_CLIENT_TIMEOUT_MS);
  assert.equal(gatewayWizardTimeoutMs("gateways.externalConfig.runWizard", { targetId: "qoder-cli" }), QODER_WIZARD_CLIENT_TIMEOUT_MS);
  assert.equal(gatewayWizardTimeoutMs("gateways.externalConfig.runWizard", { targetId: "traework-desktop" }), undefined);
  assert.equal(gatewayWizardTimeoutMs("harnesses.configureGateway", { targetId: "qoder-cli", phase: "probe" }), QODER_WIZARD_PROBE_TIMEOUT_MS);
  assert.equal(gatewayWizardTimeoutMs("harnesses.configureGateway", { targetId: "qoder-cn-cli", phase: "commit" }), undefined);
  assert.equal(gatewayWizardTimeoutMs("harnesses.configureGateway", { targetId: "traework-cn-desktop", phase: "probe" }), undefined);

  const { home } = await sandbox(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const c2s = new PassThrough(), s2c = new PassThrough();
  const clientPeer = new JsonRpcPeer(new LineTransport({ input: s2c, output: c2s }));
  const serverPeer = new JsonRpcPeer(new LineTransport({ input: c2s, output: s2c }));
  const client = Reflect.construct(ThroneClient, [clientPeer, "shell", { home, autoSpawn: false }]) as ThroneClient;
  t.after(() => { client.close(); serverPeer.close(); });

  // Simulate Qoder login finishing at 150s (past the standard 120s RPC timeout) and returning a saved receipt.
  serverPeer.onRequest("plugins.call", ({ params }) => new Promise((resolve) => {
    const targetId = (params as Record<string, unknown> | undefined)?.targetId;
    if (targetId === "qoder-cn-cli") {
      setTimeout(() => resolve({ ok: true, saved: true, stage: "readback", stages: [{ stage: "login", status: "done" }] }), 150_000);
    }
  }));
  serverPeer.onRequest("host.callCapability", ({ params }) => new Promise((resolve) => {
    const targetId = (params as Record<string, unknown> | undefined)?.targetId;
    if (targetId === "qoder-cli") {
      setTimeout(() => resolve({ ok: true, saved: false, stage: "destination", stages: [{ stage: "login", status: "done" }] }), 150_000);
    }
  }));

  const qoderClientCall = client.call("hikoo.gate-of-ai", "gateways.externalConfig.runWizard", { targetId: "qoder-cn-cli" }) as Promise<HarnessConfigureGatewayResult>;
  const traeClientCall = client.call("hikoo.gate-of-ai", "gateways.externalConfig.runWizard", { targetId: "traework-desktop" });
  const qoderHangCall = client.call("hikoo.gate-of-ai", "gateways.externalConfig.runWizard", { targetId: "qoder-cli" });
  const workerProbeCall = clientPeer.call<HarnessConfigureGatewayResult>(
    "host.callCapability",
    { capability: "hikoo.core", method: "harnesses.configureGateway", params: { targetId: "qoder-cli", phase: "probe" } },
    gatewayWizardTimeoutMs("harnesses.configureGateway", { targetId: "qoder-cli", phase: "probe" }) ?? 120_000,
  );
  const workerHangCall = clientPeer.call<HarnessConfigureGatewayResult>(
    "host.callCapability",
    { capability: "hikoo.core", method: "harnesses.configureGateway", params: { targetId: "qoder-cn-cli", phase: "probe" } },
    gatewayWizardTimeoutMs("harnesses.configureGateway", { targetId: "qoder-cn-cli", phase: "probe" }) ?? 120_000,
  );
  const traeRejected = assert.rejects(traeClientCall, { code: "TIMEOUT" });
  const workerHangRejected = assert.rejects(workerHangCall, { code: "TIMEOUT" });
  const clientHangRejected = assert.rejects(qoderHangCall, { code: "TIMEOUT" });

  // Non-Qoder call still times out at 120s, while Qoder calls survive through 150s login completion.
  t.mock.timers.tick(120_000);
  await traeRejected;
  t.mock.timers.tick(30_000);
  const [clientResult, workerResult] = await Promise.all([qoderClientCall, workerProbeCall]);
  assert.equal(clientResult.ok, true);
  assert.equal(clientResult.saved, true);
  assert.equal(workerResult.ok, true);
  assert.equal(workerResult.stage, "destination");

  // Unanswered Qoder calls still fail at their bounded timeouts (720s worker, 780s client).
  t.mock.timers.tick(QODER_WIZARD_PROBE_TIMEOUT_MS - 150_000);
  await workerHangRejected;
  t.mock.timers.tick(QODER_WIZARD_CLIENT_TIMEOUT_MS - QODER_WIZARD_PROBE_TIMEOUT_MS);
  await clientHangRejected;
});

test("explicit manual quota refresh persists and emits advancing checkedAt within 60s even when values are unchanged", async t => {
  const { home, privateRoot } = await setupSessions(t), start = Date.UTC(2026, 0, 1);
  let now = start;
  const at = (ms: number) => new Date(ms).toISOString();
  const emit = t.mock.fn<(event: QuotaChangedEvent) => void>();
  const store = new QuotaStore(home, privateRoot, emit, () => now);
  const file = join(home, "cache", "quota-snapshots.json");
  const persistedAt = async () => JSON.parse(await readFile(file, "utf8")).items[0].checkedAt;

  // Initial observation at T0
  await store.refresh("harness", "local", async () => ({
    source: "adapter-query", state: "ok", remaining: 65, checkedAt: at(start),
  }), undefined, false);
  await store.dispose();
  assert.equal(emit.mock.callCount(), 1);
  assert.equal(await persistedAt(), at(start));

  // Passive auto refresh within 60s with same values still suppresses persist + emit
  now = start + 10_000;
  await store.refresh("harness", "local", async () => ({
    source: "adapter-query", state: "ok", remaining: 65, checkedAt: at(now),
  }), undefined, true);
  await store.dispose();
  assert.equal(emit.mock.callCount(), 1);
  assert.equal(await persistedAt(), at(start));

  // Explicit manual refresh within 60s with same values and newer checkedAt MUST persist + emit
  now = start + 15_000;
  const manualAt = at(now);
  await store.refresh("harness", "local", async () => ({
    source: "adapter-query", state: "ok", remaining: 65, checkedAt: manualAt,
  }), undefined, false);
  await store.dispose();
  assert.equal(emit.mock.callCount(), 2);
  assert.equal(emit.mock.calls[1]?.arguments[0].snapshot!.checkedAt, manualAt);
  assert.equal(await persistedAt(), manualAt);

  // Manual refresh failure (null) or unchanged checkedAt MUST NOT forge checkedAt or emit
  now = start + 20_000;
  const failed = await store.refresh("harness", "local", async () => null, undefined, false);
  assert.equal(failed.snapshot?.checkedAt, manualAt);
  const unchanged = await store.refresh("harness", "local", async () => ({
    source: "adapter-query", state: "ok", remaining: 65, checkedAt: manualAt,
  }), undefined, false);
  assert.equal(unchanged.snapshot?.checkedAt, manualAt);
  assert.equal(emit.mock.callCount(), 2);

  // Active-session observe() firing during an in-flight manual refresh within 60s with same payload STILL persists + emits
  now = start + 25_000;
  const sessionAt = at(now);
  const sessionUpdate = { source: "adapter-query" as const, state: "ok" as const, remaining: 65, checkedAt: sessionAt };
  await store.refresh("harness", "local", async () => {
    store.observe("harness", "local", sessionUpdate);
    return sessionUpdate;
  }, undefined, false);
  await store.dispose();
  assert.equal(emit.mock.callCount(), 3);
  assert.equal(emit.mock.calls[2]?.arguments[0].snapshot!.checkedAt, sessionAt);
  assert.equal(await persistedAt(), sessionAt);

  // Manual caller joining an in-flight automatic refresh that gets a newer checkedAt within 60s ALSO persists + emits
  now = start + 30_000;
  const joinedAt = at(now);
  let releaseAuto!: () => void;
  const holdAuto = new Promise<void>(resolve => { releaseAuto = resolve; });
  const autoFlight = store.refresh("harness", "local", async () => {
    await holdAuto;
    return { source: "adapter-query", state: "ok", remaining: 65, checkedAt: joinedAt };
  }, undefined, true);
  const manualWaiter = store.refresh("harness", "local", async () => ({
    source: "adapter-query", state: "ok", remaining: 65, checkedAt: joinedAt,
  }), undefined, false);
  releaseAuto();
  await Promise.all([autoFlight, manualWaiter]);
  await store.dispose();
  assert.equal(emit.mock.callCount(), 4);
  assert.equal(emit.mock.calls[3]?.arguments[0].snapshot!.checkedAt, joinedAt);
  assert.equal(await persistedAt(), joinedAt);

  // Stale fallback with old checkedAt preserves old checkedAt and never forges now
  now = start + 35_000;
  const staleRes = await store.refresh("harness", "local", async () => ({
    source: "adapter-query", state: "ok", remaining: 65, checkedAt: joinedAt, stale: true, errorKind: "transient",
  }), undefined, false);
  assert.equal(staleRes.snapshot?.checkedAt, joinedAt);
  assert.equal(staleRes.snapshot?.stale, true);
  assert.equal(staleRes.snapshot?.errorKind, "transient");
  await store.dispose();
});

test("W17-D2-04 only explicit recovery clears spend control across partial quota reports", async t => {
  const { home, privateRoot } = await setupSessions(t), store = new QuotaStore(home, privateRoot), now = Date.now();
  t.after(() => store.dispose());
  const row = { source: "adapter-query", state: "exhausted", paidCreditsAvailable: true, remaining: 10,
    windows: [{ key: "7d", usedPercent: 100, resetsAt: new Date(now + 600_000).toISOString() }] } as const;
  const report = (n: number, spendControlReached?: boolean) => store.record("account", "work", {
    ...row, windows: [...row.windows], checkedAt: new Date(now + n).toISOString(), updatedWindowBucket: null,
    ...(spendControlReached !== undefined && { spendControlReached }),
  })!;
  report(0, true);
  const partial = report(1), clear = report(2, false);
  assert.deepEqual([partial.state, partial.paidCreditsFallback, clear.state, clear.paidCreditsFallback],
    ["exhausted", undefined, "low", true]);
});
