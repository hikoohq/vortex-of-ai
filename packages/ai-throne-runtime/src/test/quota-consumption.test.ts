import * as assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessQuotaUpdate, HarnessTurnEvent, QuotaGetResult, QuotaWindow, RuntimeTurnUsageRecord,
  UnifiedQuotaSnapshot, UnifiedUsageSummary } from "@hikoo-core/ai-law-contracts";
import { QuotaConsumptionStore } from "../quota-consumption-store.js";
import { setupSessions } from "./session-fixture.js";

const iso = (time: number) => new Date(time).toISOString();
const snapshot = (ts: number, windows: QuotaWindow[]): UnifiedQuotaSnapshot => ({
  scope: "account", scopeId: "pool", accountFingerprint: "a".repeat(16), source: "adapter-query",
  state: "ok", checkedAt: iso(ts), windows,
});
const turn = (ts: number, recordId: string, model: string, scope: Partial<RuntimeTurnUsageRecord> = {}): RuntimeTurnUsageRecord => ({
  id: recordId, recordId, startedAt: iso(ts - 1000), ts: iso(ts), accountId: "pool", targetId: "fixture",
  routeMode: "account", model, source: "fixture", inputTokens: 100, freshInputTokens: 100, outputTokens: 0, visibleOutputTokens: 0, ...scope,
});
async function privateRoot(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-quota-consumption-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("shared pools use equivalent cost by active entity and keep bucket-specific window deltas", async t => {
  const dir = await privateRoot(t), now = Date.now(), previous = now - 5000, middle = now - 3000;
  const seat = { workspaceId: "project", memberId: "lead", identityId: "primary" };
  const secretary = { secretaryId: "assistant", identityId: "secondary" };
  const turns = [
    turn(previous, "excluded-at-start", "gpt-5"),
    turn(middle, "seat-record", "gpt-5", seat),
    turn(now, "secretary-record", "claude-opus-4.6", secretary),
    turn(now + 1, "future", "gpt-5"),
    turn(middle, "other-record", "gpt-5", { accountId: "other" }),
  ];
  const pricingRules = async () => [{ id: "rule", model: "claude-opus-4.6",
    inputPerM: 3.75, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 }];
  const store = new QuotaConsumptionStore(dir, { turns: () => turns, pricingRules });
  const fiveHour = { key: "main", windowMinutes: 300, resetsAt: iso(now + 60_000), usedPercent: 10 };
  const sevenDay = { key: "opus-7d", bucket: "opus", resetsAt: iso(now + 90_000), usedPercent: 20 };
  const before = snapshot(previous, [fiveHour, sevenDay]);
  const after = snapshot(now, [{ ...fiveHour, usedPercent: 30 }, { ...sevenDay, usedPercent: 25 }]);
  await Promise.all([store.observeTransition(before, after), store.observeTransition(before, after)]);
  const [first, second] = await store.entries(new Date(now));
  assert.deepEqual([first.windowKind, first.attributionMode, first.deltaPercent], ["5h", "apportioned", 20]);
  assert.deepEqual(first.shares.map(row => [row.recordId, row.deltaPercent, row.weightRatio, row.weightBasis]), [
    ["seat-record", 5, 0.25, "cost"], ["secretary-record", 15, 0.75, "cost"],
  ]);
  assert.deepEqual([second.windowKind, second.attributionMode, second.shares[0]?.secretaryId, second.shares[0]?.deltaPercent],
    ["7d", "exact", "assistant", 5]);
  const path = join(dir, "quota-consumption.jsonl");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await appendFile(path, JSON.stringify({ ...first, id: "expired", ts: iso(now - 91 * 86_400_000) }) + "\n{");
  const reopened = new QuotaConsumptionStore(dir, { turns: () => [] });
  await reopened.recover();
  assert.deepEqual((await reopened.entries(new Date(now))).map(row => row.id), [first.id, second.id]);
  assert.equal((await readFile(path, "utf8")).trimEnd().split("\n").length, 2);
});

test("token weights cover missing prices and fresh quota cycles establish a new baseline", async t => {
  const dir = await privateRoot(t), now = Date.now(), window = { key: "5h", resetsAt: iso(now + 60_000), usedPercent: 5 };
  const before = snapshot(now - 5000, [window]);
  const next = snapshot(now, [{ ...window, usedPercent: 17 }]);
  let turns = [turn(now - 3000, "one", "gpt-5"), turn(now - 1000, "two", "unknown", { inputTokens: 300, freshInputTokens: 300 })];
  const store = new QuotaConsumptionStore(dir, { turns: () => turns });
  await store.observeTransition(before, { ...next, accountFingerprint: "b".repeat(16) });
  await store.observeTransition(before, { ...next, checkedAt: before.checkedAt });
  await store.observeTransition(before, { ...next, windows: [{ ...window, usedPercent: 4 }] });
  await store.observeTransition(snapshot(now - 5000, [{ ...window, resetsAt: iso(now) }]), next);
  await store.observeTransition(before, { ...next, windows: [{ ...window, usedPercent: 17, resetsAt: iso(now + 600_000) }] });
  assert.equal((await store.entries(new Date(now))).length, 0);
  await store.observeTransition(before, next);
  turns = [];
  await store.observeTransition(next, snapshot(now + 1000, [{ ...window, usedPercent: 20 }]));
  const [apportioned, unattributed] = await store.entries(new Date(now + 1000));
  assert.deepEqual(apportioned.shares.map(row => [row.deltaPercent, row.weightBasis]), [[3, "tokens"], [9, "tokens"]]);
  assert.deepEqual([unattributed.deltaPercent, unattributed.attributionMode, unattributed.shares], [3, "unattributed", []]);
});

test("quota refresh reports pool, identity and session consumption through the unified summary", async t => {
  const f = await setupSessions(t), now = Date.now();
  const ref = { scope: "harness", scopeId: "local" };
  let check = now - 4000, used = [8, 10, 11];
  f.adapter.capabilities.quotaMode = "offline";
  Object.assign(f.adapter, { readQuotaOffline: async () => ({
    checkedAt: iso(check), source: "adapter-query", state: "ok",
    windows: [
      { key: "7d-opus", bucket: "opus", label: "Opus 7d", resetsAt: iso(now + 60_000), usedPercent: used[2] },
      { key: "7d", resetsAt: iso(now + 60_000), usedPercent: used[1] },
      { key: "5h", resetsAt: iso(now + 60_000), usedPercent: used[0] },
    ],
  }) });
  await f.core("quota.refresh", ref);
  for (const [recordId, inputTokens] of [["record-a", 100], ["record-b", 300]] as const) {
    await f.resources.turnUsage.record({ attribution: {
      recordId, secretaryId: "helper", identityId: recordId, targetId: f.adapter.targetId,
      routeMode: "native", harnessId: "secondary-installation", quotaScope: { scope: "harness", id: "local" },
    }, model: "claude-opus-4-6", messageId: recordId, startedAtMs: now - 3000, endedAtMs: now - 2000,
    usage: { source: "fixture", inputTokens, outputTokens: 0 } });
  }
  used = [28, 13, 16];
  check = now;
  await f.core("quota.refresh", ref);
  const query = { secretaryId: "helper", groupBy: "identity" };
  const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", query);
  assert.deepEqual(summary.quotaConsumption?.windows, [
    { windowKey: "5h", windowKind: "5h", consumedPercent: 20, attributionMode: "apportioned" },
    { windowKey: "7d", windowKind: "7d", consumedPercent: 3, attributionMode: "apportioned" },
    { windowKey: "7d-opus", windowKind: "7d", windowLabel: "Opus 7d", consumedPercent: 5, attributionMode: "apportioned" },
  ]);
  assert.deepEqual(summary.rows.map(row => [row.identityId, row.quotaConsumption?.fiveHourPercent, row.quotaConsumption?.sevenDayPercent]),
    [["record-b", 15, 2.25], ["record-a", 5, 0.75]]);
  const current = await f.core<UnifiedUsageSummary>("usage.unified.summary", { ...query, recordId: "record-a" });
  assert.equal(current.quotaConsumption?.windows[0]?.consumedPercent, 5);
  assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "other" })).quotaConsumption, undefined);
});

for (const source of ["poll", "session quota before progress"] as const) test(`${source} reweights four points when a second turn reaches the ledger`, { timeout: 5000 }, async t => {
  const f = await setupSessions(t), now = Date.now(), quota = { scope: "harness", scopeId: "local" };
  t.mock.timers.enable({ apis: ["Date"], now });
  f.adapter.capabilities.quotaMode = "offline";
  let usedPercent = 10;
  const readQuotaOffline = async (): Promise<HarnessQuotaUpdate> => ({
    checkedAt: iso(Date.now()), source: "adapter-query", state: "ok",
    windows: [{ key: "5h", resetsAt: iso(now + 120_000), usedPercent }],
  });
  Object.assign(f.adapter, { readQuotaOffline });
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const finishing = new Promise<void>(resolve => { finish = resolve; });
  let reportQuota!: (quota: HarnessQuotaUpdate) => void;
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => {
    const session = await open(options);
    let emit: ((event: HarnessTurnEvent) => void) | undefined;
    return { ...session,
      onEvent(listener) { emit = listener; return session.onEvent(listener); },
      onQuota(listener) { reportQuota = listener; return () => {}; },
      async send(text, options) {
        if (source === "poll") emit?.({ type: "turn-started", messageId: options!.messageId! });
        began();
        await finishing;
        return { ...await session.send(text, options), turnUsage: { source: "fixture", inputTokens: 300, outputTokens: 0 } };
      },
    };
  };
  await f.confirm();
  const b = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root, secretaryId: "helper" });
  await f.core("quota.refresh", quota);
  t.mock.timers.tick(1000);
  await f.resources.turnUsage.record({
    attribution: { recordId: "first-record", secretaryId: "helper", harnessId: "local", routeMode: "native", targetId: f.adapter.targetId },
    startedAtMs: now + 10, endedAtMs: Date.now(), messageId: "first", model: "unknown",
    usage: { source: "fixture", inputTokens: 100, outputTokens: 0 },
  });
  const waiting = f.call("harness.send", { sessionId: b.id, messageId: "second", text: "second turn" });
  const usage = (recordId?: string) => f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "helper", recordId });
  try {
    await started;
    t.mock.timers.tick(1000);
    usedPercent = 14;
    if (source === "poll") await f.core("quota.refresh", quota);
    else {
      reportQuota({ ...await readQuotaOffline(), source: "harness-event" });
      const { snapshot } = await f.core<QuotaGetResult>("quota.get", quota);
      assert.equal(snapshot?.windows?.[0]?.usedPercent, 14);
    }
    assert.deepEqual((await usage("first-record")).quotaConsumption?.windows, [
      { windowKey: "5h", windowKind: "5h", consumedPercent: 4, attributionMode: "apportioned" },
    ]);
    t.mock.timers.tick(source === "poll" ? 61_000 : 1000);
    assert.equal((await usage()).quotaConsumption?.hasApportioned, true);
  } finally {
    finish();
    await waiting;
  }
  assert.equal((await usage("first-record")).quotaConsumption?.windows[0]?.consumedPercent, 1);
  assert.equal((await usage(b.recordId)).quotaConsumption?.windows[0]?.consumedPercent, 3);
  assert.equal((await usage()).quotaConsumption?.windows[0]?.consumedPercent, 4);
  const reopened = new QuotaConsumptionStore(f.privateRoot, { turns: () => [] });
  await reopened.recover();
  const persisted = await reopened.entries(new Date());
  assert.deepEqual(persisted.map(row => row.shares.map(share => share.deltaPercent)), [[1, 3]]);
});

test("unpriced tier weights, strict declared modelBuckets, and NaN resetsAt guard behave conservatively", async t => {
  const dir = await privateRoot(t), now = Date.now(), prev = now - 5000;
  // 1. Two-tier weights for unpriced family models (no fabricated USD); fallback to base weights when unknown present
  const w5 = { key: "5h", resetsAt: iso(now + 60_000), usedPercent: 10 };
  const store1 = new QuotaConsumptionStore(dir, {
    turns: () => [
      turn(now - 2000, "opus-t", "claude-opus-9-beta", { inputTokens: 100_000, freshInputTokens: 100_000, outputTokens: 0, visibleOutputTokens: 0 }),
      turn(now - 1000, "haiku-t", "claude-haiku-9-beta", { inputTokens: 100_000, freshInputTokens: 100_000, outputTokens: 0, visibleOutputTokens: 0 }),
    ],
  });
  await store1.observeTransition(snapshot(prev, [w5]), snapshot(now, [{ ...w5, usedPercent: 22 }]));
  const [tiered] = await store1.entries(new Date(now));
  assert.deepEqual(tiered.shares.map(s => [s.recordId, s.deltaPercent, s.weightBasis]), [
    ["opus-t", 10, "tokens"], ["haiku-t", 2, "tokens"],
  ]);

  // 2. Strict declared modelBuckets isolate gemini-argon from gemini and spark from codex
  const dir2 = await privateRoot(t);
  const bWin = [
    { key: "5h-argon", bucket: "gemini-argon", resetsAt: iso(now + 60_000), usedPercent: 10 },
    { key: "5h-gemini", bucket: "gemini", resetsAt: iso(now + 60_000), usedPercent: 10 },
  ];
  const store2 = new QuotaConsumptionStore(dir2, {
    turns: () => [
      turn(now - 2000, "argon-rec", "gemini-argon", { targetId: "antigravity-cli" }),
      turn(now - 1000, "carbon-rec", "gemini-4-carbon-high", { targetId: "antigravity-cli" }),
    ],
    modelBuckets: async (_t, model) => model.includes("argon") ? ["gemini-argon"] : ["gemini"],
  });
  await store2.observeTransition(snapshot(prev, bWin), snapshot(now, [
    { ...bWin[0]!, usedPercent: 20 }, { ...bWin[1]!, usedPercent: 30 },
  ]));
  const bucketRows = await store2.entries(new Date(now));
  assert.deepEqual(bucketRows.map(r => [r.bucket, r.attributionMode, r.shares.map(s => s.recordId)]), [
    ["gemini-argon", "exact", ["argon-rec"]],
    ["gemini", "exact", ["carbon-rec"]],
  ]);

  // 3. Missing/invalid resetsAt must never bypass the same-window guard via NaN comparisons
  const dir3 = await privateRoot(t);
  const store3 = new QuotaConsumptionStore(dir3, { turns: () => [turn(now - 1000, "nan-rec", "gpt-5")] });
  await store3.observeTransition(snapshot(prev, [{ key: "5h", usedPercent: 10 }]), snapshot(now, [{ key: "5h", resetsAt: iso(now + 60_000), usedPercent: 30 }]));
  await store3.observeTransition(snapshot(prev, [{ key: "5h", resetsAt: iso(now + 60_000), usedPercent: 10 }]), snapshot(now, [{ key: "5h", usedPercent: 30 }]));
  await store3.observeTransition(snapshot(prev, [{ key: "5h", usedPercent: 10 }]), snapshot(now, [{ key: "5h", usedPercent: 30 }]));
  assert.equal((await store3.entries(new Date(now))).length, 0);
});

test("reverse-order silent stop, >60s blocked disk write, fast normal turn, and onQuota close/clear-scope settle accurately", { timeout: 10_000 }, async t => {
  // 1. Silent dispatched turn (no turn-started!) stopped before delayed snapshot (checkedAt=2000) still attributes 50:1 via turnStartedAt
  {
    const f = await setupSessions(t), now = Date.now(), quota = { scope: "harness", scopeId: "local" };
    t.mock.timers.enable({ apis: ["Date"], now });
    f.adapter.capabilities.quotaMode = "offline";
    let usedPercent = 10, checkedAt = now;
    Object.assign(f.adapter, {
      readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({
        checkedAt: iso(checkedAt), source: "adapter-query", state: "ok",
        windows: [{ key: "5h", resetsAt: iso(now + 300_000), usedPercent }],
      }),
    });
    let dispatchedResolve!: () => void, rejectBig!: (e: Error) => void, emit: ((e: HarnessTurnEvent) => void) | undefined;
    const dispatched = new Promise<void>(r => { dispatchedResolve = r; });
    const open = f.adapter.openSession.bind(f.adapter);
    f.adapter.openSession = async options => {
      const session = await open(options);
      return {
        ...session, get nativeSessionId() { return null; },
        onEvent(listener) { emit = listener; return session.onEvent(listener); },
        send() {
          dispatchedResolve(); // Deliberately emits NO turn-started before stop.
          return new Promise((_r, rej) => { rejectBig = rej; });
        },
        async close() {
          emit?.({ type: "turn-failed", messageId: "heavy-stop", error: "Stopped", servedModel: "gemini-4-carbon-high",
            turnUsage: { source: "fixture", inputTokens: 1_000_000, outputTokens: 0 } });
          rejectBig(new Error("Stopped"));
          await session.close();
        },
      };
    };
    await f.confirm();
    const big = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root, secretaryId: "helper" });
    await f.core("quota.refresh", quota);
    t.mock.timers.tick(1000);
    const pendingBig = assert.rejects(f.call("harness.send", { sessionId: big.id, messageId: "heavy-stop", text: "heavy" }), /Stopped/);
    await dispatched;
    await f.resources.turnUsage.record({
      attribution: { recordId: "tiny-rev", secretaryId: "helper", harnessId: "local", routeMode: "native", targetId: f.adapter.targetId },
      startedAtMs: now + 1200, endedAtMs: now + 1500, messageId: "tiny-r", model: "gemini-4-carbon-high",
      usage: { source: "fixture", inputTokens: 20_000, outputTokens: 0 },
    });
    t.mock.timers.tick(1100); // t=2100: stop before delayed snapshot
    await f.call("harness.closeSession", { sessionId: big.id });
    await pendingBig;
    t.mock.timers.tick(100); // t=2200: delayed checkedAt=2000 arrives
    usedPercent = 61; checkedAt = now + 2000;
    await f.core("quota.refresh", quota);
    assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "helper", recordId: big.recordId })).quotaConsumption?.windows[0]?.consumedPercent, 50);
    assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "helper", recordId: "tiny-rev" })).quotaConsumption?.windows[0]?.consumedPercent, 1);
    t.mock.timers.reset();
  }

  // 2. Real blocked TurnUsageStore write >60s past terminal event stays protected by hasPendingWrites until persistence completes
  {
    const f = await setupSessions(t), now = Date.now(), quota = { scope: "harness", scopeId: "local" };
    t.mock.timers.enable({ apis: ["Date"], now });
    f.adapter.capabilities.quotaMode = "offline";
    let usedPercent = 10;
    Object.assign(f.adapter, {
      readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({
        checkedAt: iso(Date.now()), source: "adapter-query", state: "ok",
        windows: [{ key: "5h", resetsAt: iso(now + 300_000), usedPercent }],
      }),
    });
    let startedResolve!: () => void, rejectBig!: (e: Error) => void, emit: ((e: HarnessTurnEvent) => void) | undefined;
    const started = new Promise<void>(r => { startedResolve = r; });
    const open = f.adapter.openSession.bind(f.adapter);
    f.adapter.openSession = async options => {
      const session = await open(options);
      return {
        ...session,
        onEvent(listener) { emit = listener; return session.onEvent(listener); },
        send(_t, opts) {
          emit?.({ type: "turn-started", messageId: opts!.messageId! });
          startedResolve();
          return new Promise((_r, rej) => { rejectBig = rej; });
        },
      };
    };
    await f.confirm();
    const big = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root, secretaryId: "helper" });
    await f.core("quota.refresh", quota);
    t.mock.timers.tick(1000);
    const pendingBig = assert.rejects(f.call("harness.send", { sessionId: big.id, messageId: "disk-61s", text: "heavy" }), /Stopped/);
    await started;
    await f.resources.turnUsage.record({
      attribution: { recordId: "tiny-61s", secretaryId: "helper", harnessId: "local", routeMode: "native", targetId: f.adapter.targetId },
      startedAtMs: now + 1200, endedAtMs: now + 1500, messageId: "tiny-61", model: "gemini-4-carbon-high",
      usage: { source: "fixture", inputTokens: 20_000, outputTokens: 0 },
    });
    t.mock.timers.tick(1000); usedPercent = 61;
    await f.core("quota.refresh", quota);
    let releaseQueue!: () => void;
    const queue = (f.resources.turnUsage as unknown as { queue: { run<T>(fn: () => Promise<T>): Promise<T> } }).queue;
    const holdQueue = queue.run(() => new Promise<void>(r => { releaseQueue = r; }));
    t.mock.timers.tick(500);
    emit?.({ type: "turn-failed", messageId: "disk-61s", error: "Stopped", servedModel: "gemini-4-carbon-high",
      turnUsage: { source: "fixture", inputTokens: 1_000_000, outputTokens: 0 } });
    rejectBig(new Error("Stopped"));
    await new Promise(r => setImmediate(r));
    t.mock.timers.tick(61_000); // >60s past terminal endedAt; prunePending must keep entry while hasPendingWrites is true
    await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "helper" });
    releaseQueue(); await holdQueue; await pendingBig;
    assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "helper", recordId: big.recordId })).quotaConsumption?.windows[0]?.consumedPercent, 50);
    assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "helper", recordId: "tiny-61s" })).quotaConsumption?.windows[0]?.consumedPercent, 1);
    await f.call("harness.closeSession", { sessionId: big.id });
    t.mock.timers.reset();
  }

  // 3. Slow bindNative (+50ms) on first turn + invalid turn inside [from, to] never leaves awaitingUsage stuck
  {
    const f = await setupSessions(t), now = Date.now(), quota = { scope: "harness", scopeId: "local" };
    t.mock.timers.enable({ apis: ["Date"], now });
    f.adapter.capabilities.quotaMode = "offline";
    let usedPercent = 10, checkedAt = now + 1025, mode: "normal" | "invalid" = "normal";
    Object.assign(f.adapter, {
      readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({
        checkedAt: iso(checkedAt), source: "adapter-query", state: "ok",
        windows: [{ key: "5h", resetsAt: iso(now + 300_000), usedPercent }],
      }),
    });
    const origSave = f.records.save.bind(f.records);
    f.records.save = (...args) => new Promise<void>(r => setImmediate(r)).then(() => {
      if (args[0].nativeSessionId === "delayed-native-bind") t.mock.timers.tick(50);
      return origSave(...args);
    });
    const open = f.adapter.openSession.bind(f.adapter);
    f.adapter.openSession = async options => {
      const session = await open(options);
      return {
        ...session, get nativeSessionId() { return null; },
        async send(text, args) {
          const base = await session.send(text, args);
          return mode === "normal"
            ? { ...base, nativeSessionId: "delayed-native-bind", turnUsage: { source: "fixture", inputTokens: 100, outputTokens: 10 } }
            : { ...base, nativeSessionId: "delayed-native-bind", turnUsage: { source: "fixture", inputTokens: 20 } };
        },
      };
    };
    await f.confirm();
    const s = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root, secretaryId: "helper" });
    t.mock.timers.tick(1000); // t=1000: fast-first completes, bindNative ticks +50ms to t=1050
    await f.call("harness.send", { sessionId: s.id, messageId: "fast-first", text: "ok" });
    await f.core("quota.refresh", quota); // from = now+1025 (between record ts=1000 and post-bindNative t=1050)
    t.mock.timers.tick(150); // t=1200: invalid-turn inside [1025, 2000]
    mode = "invalid";
    await f.call("harness.send", { sessionId: s.id, messageId: "invalid-turn", text: "bad" });
    await f.resources.turnUsage.record({
      attribution: { recordId: "solo-after", secretaryId: "other-sec", harnessId: "local", routeMode: "native", targetId: f.adapter.targetId },
      startedAtMs: now + 1300, endedAtMs: now + 1500, messageId: "solo-m", model: "gemini-4-carbon-high",
      usage: { source: "fixture", inputTokens: 500, outputTokens: 0 },
    });
    t.mock.timers.tick(800); usedPercent = 22; checkedAt = now + 2000;
    await f.core("quota.refresh", quota);
    assert.deepEqual((await f.core<UnifiedUsageSummary>("usage.unified.summary", { secretaryId: "other-sec" })).quotaConsumption?.windows, [
      { windowKey: "5h", windowKind: "5h", consumedPercent: 12, attributionMode: "exact" },
    ]);
    await f.call("harness.closeSession", { sessionId: s.id });
    t.mock.timers.reset();
  }

  // 4. Final onQuota during normal close is accepted; clearSessionQuotaScope rejects stale in-flight onQuota
  {
    const f = await setupSessions(t), now = Date.now(), quota = { scope: "harness", scopeId: "local" };
    t.mock.timers.enable({ apis: ["Date"], now });
    f.adapter.capabilities.quotaMode = "offline";
    let reportQuota!: (u: HarnessQuotaUpdate) => void, fpEntered!: () => void, releaseFp!: () => void, blockFp = false;
    let waitFp = new Promise<void>(r => { fpEntered = r; });
    const fp = "a".repeat(16), qUpdate = (used: number): HarnessQuotaUpdate => ({
      checkedAt: iso(Date.now()), source: "harness-event", state: "ok", accountFingerprint: fp,
      windows: [{ key: "5h", resetsAt: iso(now + 120_000), usedPercent: used }],
    });
    Object.assign(f.adapter, {
      readQuotaOffline: async () => ({ ...qUpdate(10), source: "adapter-query" as const }),
      readAccountFingerprint: async () => {
        if (blockFp) { fpEntered(); await new Promise<void>(r => { releaseFp = r; }); }
        return fp;
      },
    });
    const open = f.adapter.openSession.bind(f.adapter);
    f.adapter.openSession = async options => {
      const session = await open(options);
      return {
        ...session,
        onQuota(listener) { reportQuota = listener; return () => {}; },
        async close() { reportQuota(qUpdate(25)); await session.close(); },
      };
    };
    await f.confirm();
    const s1 = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root, secretaryId: "helper" });
    await f.core("quota.refresh", quota);
    t.mock.timers.tick(1000);
    await f.resources.turnUsage.record({
      attribution: { recordId: s1.recordId, secretaryId: "helper", harnessId: "local", routeMode: "native", targetId: f.adapter.targetId },
      startedAtMs: now + 100, endedAtMs: now + 900, messageId: "close-q", model: "gemini-4-carbon-high",
      usage: { source: "fixture", inputTokens: 100, outputTokens: 0 },
    });
    blockFp = true;
    await f.call("harness.closeSession", { sessionId: s1.id });
    await waitFp; blockFp = false; releaseFp();
    await new Promise(r => setImmediate(r));
    assert.equal((await f.core<QuotaGetResult>("quota.get", quota)).snapshot?.windows?.[0]?.usedPercent, 25);

    waitFp = new Promise<void>(r => { fpEntered = r; });
    const s2 = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root, secretaryId: "helper" });
    t.mock.timers.tick(1000);
    blockFp = true; reportQuota(qUpdate(99));
    await waitFp; f.chase.clearSessionQuotaScope("harness", "local");
    blockFp = false; releaseFp();
    await new Promise(r => setImmediate(r));
    assert.equal((await f.core<QuotaGetResult>("quota.get", quota)).snapshot?.windows?.[0]?.usedPercent, 25);
    await f.call("harness.closeSession", { sessionId: s2.id });
    t.mock.timers.reset();
  }
});
