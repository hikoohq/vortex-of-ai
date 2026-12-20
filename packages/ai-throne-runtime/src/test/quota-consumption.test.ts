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
