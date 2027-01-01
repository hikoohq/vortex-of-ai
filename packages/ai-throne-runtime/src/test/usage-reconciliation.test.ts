import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { nativeHarnessAccountId, type GatewayUsageFeed, type GatewayUsageFeedBucket, type HarnessUsageReadResult,
  type RuntimeTurnUsageRecord, type RuntimeUsageSummary, type SessionUsageAttribution, type UnifiedUsageLedgerResult,
  type UnifiedUsageNativeMeta, type UnifiedUsageSummary } from "@hikoo-core/ai-law-contracts";
import { harnessPath, readCatalog, writeResource } from "@hikoo-core/ai-scroll-spec";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageId, usageJsonLines, usageObject, usageText } from "@hikoo-core/ai-tide-core/adapter";
import { UnifiedUsageService } from "../unified-usage.js";
import { TurnUsageStore } from "../turn-usage-store.js";
import { dateKey } from "../usage-stats.js";
import { host, setupSessions } from "./session-fixture.js";

const gateway = "hikoo.gate-of-ai";
const identityId = "alice", gatewayId = "upstream", model = "test";
type Fixture = Awaited<ReturnType<typeof setupSessions>>;

async function codex(t: TestContext) {
  const f = await setupSessions(t, { pluginId: gateway }, undefined, "codex-cli");
  f.adapter.readUsage = async (options = {}) => {
    const files = await collectExtraUsageTargets(f.root, options.extraDirs, root => walkFiles(join(root, "sessions"), ".jsonl"));
    return scanLocalUsage(f.adapter.targetId, files, options, async function* (file, _, size, target) {
      let nativeSessionId: string | undefined, position = 0;
      for await (const row of usageJsonLines(file, size)) {
        position++;
        const payload = usageObject(row.payload);
        if (row.type === "session_meta") nativeSessionId = usageText(payload?.id);
        if (payload?.type !== "token_count" || !nativeSessionId) continue;
        const tokens = usageObject(usageObject(payload.info)?.last_token_usage);
        yield { id: usageId(target.root, nativeSessionId, String(position))!, nativeSessionId, ts: String(row.timestamp),
          model: usageText(payload.model), inputTokens: Number(tokens?.input_tokens), outputTokens: Number(tokens?.output_tokens) };
      }
    });
  };
  return f;
}

function codexLog(sessionId: string, ts: Date, input: number) {
  return [
    { type: "session_meta", payload: { id: sessionId } },
    { timestamp: ts.toISOString(), payload: { type: "token_count", model, info: { last_token_usage: { input_tokens: input, output_tokens: 1 } } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
}

async function writeLog(profile: string, sessionId: string, timestamp: Date, input: number) {
  const file = join(profile, "sessions", "rollout-fixture.jsonl");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, codexLog(sessionId, timestamp, input));
  return file;
}

function saveIdentity(f: Fixture, binding: { accountId?: string; gateway?: string } = {}) {
  return writeResource(f.home, "identity", identityId, { specVersion: "1", id: identityId, name: "Alice", harness: "local", ...binding }, { replace: true });
}

function recordTurn(f: Fixture, started: Date, input: number, attribution: Omit<SessionUsageAttribution, "targetId">,
  options: { nativeSessionId?: string; model?: string; cost?: number } = {}) {
  return f.resources.turnUsage.record({ attribution: { ...attribution, targetId: f.adapter.targetId },
    startedAtMs: started.getTime() - 1000, endedAtMs: started.getTime(), nativeSessionId: options.nativeSessionId,
    messageId: attribution.recordId, model: options.model ?? model, usage: { source: "fixture", inputTokens: input, outputTokens: 1,
      ...(options.cost !== undefined && { estimatedCost: { amount: options.cost, currency: "USD", source: "fixture", responseIds: [] } }) } });
}

function saveAccountSession(f: Fixture, profile: string, ts: Date, nativeSessionId: string) {
  return f.records.save({ id: "history-one", identity: identityId, harnessId: "local", targetId: f.adapter.targetId, harnessDir: profile,
    nativeSessionId, createdAt: new Date(ts.getTime() - 1000).toISOString(), "x-vortex": { route: { mode: "account", accountId: "one" } } }, host, f.root);
}

function publishFeed(f: Fixture, ts: Date, options: { billing?: "api" | "subscription"; cost?: number; accountId?: string } = {}) {
  const { billing = "api", cost = 1.5, accountId } = options;
  const pricing = { billing, accountId, priceSource: "default", estimatedCostUsd: cost, unpricedRequests: 0 } as const;
  const bucket: GatewayUsageFeedBucket = { date: dateKey(ts), hour: ts.getHours(), source: "gateway", gatewayId, model, identityId,
    targetId: f.adapter.targetId, ...pricing, cacheSavedUsd: null,
    requests: 1, errors: 0, failoverSaves: 0, usageKnownRequests: 1, usageUnknownRequests: 0, inputTokens: 10, outputTokens: 1,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, tpsCount: 0, tpsSum: 0 };
  const feed: GatewayUsageFeed = { buckets: [bucket], dayHours: {}, gatewayNames: {}, recentLedger: [{ id: "proxy-request", ts: ts.toISOString(),
    source: "gateway", gatewayId, model, identityId, targetId: f.adapter.targetId, ...pricing,
    error: false, freshInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, visibleOutputTokens: 1,
    reasoningTokens: 0, totalTokens: 11 }] };
  f.runtime.registerModule({ manifest: { manifestVersion: 1, protocolMajor: 1, id: gateway, name: "Gateway fixture", version: "1.0.0", kind: "capability" },
    activate: () => ({ methods: { "gateway.usage.feed": () => feed } }),
  });
  return feed;
}

test("U03 only reconciles the Codex log in the runtime session's profile", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000), nativeId = "same-session";
  const account = join(f.privateRoot, "harness-accounts", f.adapter.targetId, "one");
  const clean = join(f.home, "runtime", "clean-profiles", f.adapter.targetId, "local");
  await Promise.all([writeLog(account, nativeId, ts, 10), writeLog(clean, nativeId, ts, 70)]);
  await saveAccountSession(f, account, ts, nativeId);
  await recordTurn(f, ts, 10, { recordId: "history-one", routeMode: "account", accountId: "one", identityId }, { nativeSessionId: nativeId });
  const verify = async () => {
    const report = await f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "source" });
    assert.equal(report.totals.totalTokens, 82);
    assert.equal(report.nativeMeta?.dedupedNativeCount, 1);
    const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { source: "native" });
    assert.deepEqual(ledger.entries.map(row => [row.totalTokens, row.accountId, row.identityId]), [[71, undefined, undefined]]);
  };
  await verify();
  await unlink(join(f.privateRoot, "session-records.json"));
  await verify();
});

test("U04 preserves saved account ownership across a hot cache, cold scan, rewrite and append", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000), nativeId = "history-session";
  await saveIdentity(f, { accountId: "one" });
  const profile = join(f.home, "runtime", "account-profiles", f.adapter.targetId, identityId);
  const file = await writeLog(profile, nativeId, ts, 10);
  await saveAccountSession(f, profile, ts, nativeId);
  await recordTurn(f, ts, 10, { recordId: "history-one", routeMode: "account", accountId: "one", identityId }, { nativeSessionId: nativeId });
  const query = { groupBy: "account", source: "account-pool" };
  const verify = (report: UnifiedUsageSummary, newTokens = 0) => {
    assert.equal(report.totals.totalTokens, 11 + newTokens);
    assert.equal(report.nativeMeta?.dedupedNativeCount, 1);
    assert.deepEqual(report.rows.map(row => [row.accountId, row.totalTokens, row.estimatedCostUsd, row.priceSource, row.unpricedRequests]), [
      ["one", 11, null, "unpriced", 1], ...(newTokens ? [["two", newTokens, null, "unpriced", 1]] : []),
    ]);
  };
  verify(await f.core<UnifiedUsageSummary>("usage.unified.summary", query));
  await saveIdentity(f, { accountId: "two" });
  const warm = await f.core<UnifiedUsageNativeMeta>("usage.unified.refresh", {});
  assert.equal(warm.filesScanned, 0);
  verify(await f.core<UnifiedUsageSummary>("usage.unified.summary", query));
  const [scan] = await f.call<HarnessUsageReadResult[]>("harness.readUsage", { targetId: f.adapter.targetId }, host);
  assert.equal(scan.scannedFiles[0].records[0].accountId, "one");

  await rm(join(f.privateRoot, "usage-native-cache"), { recursive: true });
  const reopened = new UnifiedUsageService(f.privateRoot, { native: f.nativeUsage, runtime: now => f.resources.turnUsage.entries(now),
    resources: async () => (await readCatalog(f.home, ["workspace", "identity"])).resources, accounts: async () => new Map() });
  const cold = await reopened.summary(query);
  assert.equal(cold.nativeMeta?.filesScanned, 1);
  verify(cold);
  await writeFile(file, await readFile(file));
  const changed = new Date(Date.now() + 2000);
  await utimes(file, changed, changed);
  assert.equal((await reopened.refresh({})).filesScanned, 1);
  verify(await reopened.summary(query));
  await appendFile(file, codexLog("new-session", new Date(), 6));
  assert.equal((await reopened.refresh({})).filesScanned, 1);
  verify(await reopened.summary(query), 7);
});

test("U05 preserves unmatched models and spends only the residual of a gateway bucket", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60 * 60_000);
  const scope = { routeMode: "gateway" as const, gatewayId, identityId };
  await recordTurn(f, ts, 10, { ...scope, recordId: "metered" });
  await recordTurn(f, ts, 500, { ...scope, recordId: "local-only" }, { model: "other" });
  const feed = publishFeed(f, ts);
  const online = await f.core<UnifiedUsageSummary>("usage.unified.summary", {});
  assert.equal(online.totals.totalTokens, 512);
  const other = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { model: "other" });
  assert.deepEqual(other.entries.map(row => row.totalTokens), [501]);
  await f.runtime.unregister(gateway);
  assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", {})).totals.totalTokens, 512);

  const restored = publishFeed(f, ts);
  restored.buckets.push({ ...feed.buckets[0], model: "unrelated-model", inputTokens: 500, requests: 2 });
  const latest = await f.core<UnifiedUsageSummary>("usage.unified.summary", { model: "other" });
  assert.equal(latest.totals.totalTokens, 501);
  await recordTurn(f, ts, 10, { ...scope, recordId: "second-test" });
  assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", { model })).totals.totalTokens, 22);
});

test("U06 reconciles a historical gateway subscription once and keeps its recorded account after rebinding", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000);
  await saveIdentity(f, { gateway: gatewayId });
  await recordTurn(f, ts, 10, { recordId: "metered", routeMode: "gateway", gatewayId, identityId, accountId: "one" });
  publishFeed(f, ts, { billing: "subscription", accountId: "one" });
  const verify = async (available: boolean) => {
    const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "account" });
    assert.deepEqual([summary.gatewayAvailable, summary.totals.totalTokens, summary.totals.estimatedCostUsd, summary.totals.unpricedRequests],
      [available, 11, available ? 1.5 : null, available ? 0 : 1]);
    assert.deepEqual(summary.rows.map(row => [row.source, row.priceSource, row.accountId]), [["gateway", available ? "default" : "unpriced", "one"]]);
    const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", {});
    assert.deepEqual(ledger.entries.map(row => [row.totalTokens, row.billing, row.estimatedCostUsd, row.accountId]),
      [[11, "subscription", available ? 1.5 : null, "one"]]);
  };
  await verify(true);
  await saveIdentity(f, { accountId: "two" });
  await verify(true);
  await f.runtime.unregister(gateway);
  await verify(false);
});

for (const billing of ["subscription", "api"] as const) {
  test(`M6/M8 preserve gateway ${billing} billing across rebinding and never fall back to adapter USD`, async t => {
    const f = await codex(t), ts = new Date(Date.now() - 60_000);
    const subscribed = billing === "subscription";
    await saveIdentity(f, { gateway: gatewayId });
    await recordTurn(f, ts, 10, { recordId: "metered", routeMode: "gateway", gatewayId, identityId }, { cost: 0.4 });

    const verify = async (available: boolean, recorded: typeof billing | undefined,
      cost: number | null, priceSource: string, unpriced: number, accountId?: string) => {
      const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "source" });
      assert.deepEqual([summary.gatewayAvailable, summary.totals.requests, summary.totals.totalTokens,
        summary.totals.estimatedCostUsd, summary.totals.unpricedRequests], [available, 1, 11, cost, unpriced]);
      assert.deepEqual(summary.rows.map(row => [row.source, row.priceSource]), [["gateway", priceSource]]);
      const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", {});
      assert.equal(ledger.gatewayAvailable, available);
      assert.deepEqual(ledger.entries.map(row => [row.totalTokens, row.billing, row.estimatedCostUsd, row.priceSource, row.unpricedRequests, row.accountId]),
        [[11, recorded, cost, priceSource, unpriced, accountId]]);
    };

    await verify(false, undefined, null, "unpriced", 1);
    const { buckets: [bucket] } = publishFeed(f, ts, { billing, cost: 1.25 });
    await verify(true, billing, bucket.estimatedCostUsd, bucket.priceSource, 0);
    await saveIdentity(f, { accountId: "two" });
    await verify(true, billing, bucket.estimatedCostUsd, bucket.priceSource, 0, subscribed ? "two" : undefined);
    await f.runtime.unregister(gateway);
    await verify(false, billing, null, "unpriced", 1, subscribed ? "two" : undefined);
    if (subscribed) {
      await saveIdentity(f, { gateway: gatewayId });
      await verify(false, billing, null, "unpriced", 1);
    }
  });
}

test("M6 projects saved gateway estimates as unpriced and preserves measured native USD", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000);
  await recordTurn(f, ts, 10, { recordId: "gateway-turn", routeMode: "gateway", gatewayId }, { cost: 0.4 });
  await recordTurn(f, ts, 10, { recordId: "native-turn", routeMode: "native" }, { cost: 0.75 });
  const file = join(f.privateRoot, "turn-usage.jsonl");
  const recent = f.resources.turnUsage.entries().find(row => row.routeMode === "gateway")!;
  assert.equal(recent.estimatedCostUsd, undefined);
  await appendFile(file, JSON.stringify({ ...recent, id: "old-gateway-turn", estimatedCostUsd: 0.4 }) + "\n");
  const persisted = await readFile(file);
  await f.resources.turnUsage.recover();

  const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "source" });
  assert.deepEqual(summary.rows.map(row => [row.source, row.totalTokens, row.estimatedCostUsd, row.priceSource]),
    [["gateway", 22, null, "unpriced"], ["native", 11, 0.75, "native"]]);
  const legacy = await f.core<RuntimeUsageSummary>("usage.runtime.summary", { includeGateway: true });
  assert.deepEqual([legacy.totals.totalTokens, legacy.totals.estimatedCostUsd, legacy.totals.unpricedRequests], [33, 0.75, 2]);
  const entries = await f.core<Array<RuntimeTurnUsageRecord>>("usage.runtime.entries", {});
  assert.deepEqual(entries.filter(row => row.routeMode === "gateway").map(row => row.estimatedCostUsd), [null, null]);
  assert.deepEqual(await readFile(file), persisted);
});

test("gateway usage scans only a single level of record keys and counts each log once", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000);
  const base = join(f.home, "runtime", "gateway-profiles", f.adapter.targetId, identityId);
  for (const key of ["1234567890abcdefabcd", "tmp"])
    await writeLog(join(base, key), key, ts, 10);
  const [scan] = await f.call<HarnessUsageReadResult[]>("harness.readUsage", {}, host);
  assert.deepEqual(scan.scannedFiles.flatMap(file => file.records).map(row => [row.identityId, row.gatewayRouted]), [[identityId, true]]);
});

test("U08 scans a standalone gateway identity profile without session or runtime records", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000);
  await writeLog(join(f.home, "runtime", "gateway-profiles", f.adapter.targetId, identityId), "identity-session", ts, 10);
  const [scan] = await f.call<HarnessUsageReadResult[]>("harness.readUsage", {}, host);
  assert.deepEqual(scan.scannedFiles.flatMap(file => file.records).map(row => [row.sourceKind, row.identityId, row.gatewayRouted]),
    [["clean-profile", identityId, true]]);
  const verify = async (available: boolean) => {
    const report = await f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "source" });
    assert.equal(report.gatewayAvailable, available);
    assert.deepEqual(report.rows.map(row => [row.source, row.totalTokens]), [["gateway", 11]]);
    const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", {});
    assert.deepEqual(ledger.entries.map(row => [row.identityId, row.nativeOrigin]), [[identityId, available ? undefined : "offline"]]);
  };
  await verify(false);
  publishFeed(f, ts);
  await verify(true);
  await f.runtime.unregister(gateway);
  await verify(false);
});

test("U12 legacy usage RPCs project subscription pricing without rewriting historical turn data", async t => {
  const f = await codex(t), ts = new Date(Date.now() - 60_000);
  await saveIdentity(f);
  await recordTurn(f, ts, 12, { recordId: "legacy-native", routeMode: "native", identityId }, { model: "gpt-5-mini", cost: 1.5 });
  const file = join(f.privateRoot, "turn-usage.jsonl"), persisted = await readFile(file);
  const query = { groupBy: "source" };
  assert.equal((await f.core<RuntimeUsageSummary>("usage.runtime.summary", {})).totals.estimatedCostUsd, 1.5);
  await saveIdentity(f, { accountId: "two" });
  await f.resources.turnUsage.recover();
  const legacy = await f.core<RuntimeUsageSummary>("usage.runtime.summary", {});
  const unified = await f.core<UnifiedUsageSummary>("usage.unified.summary", query);
  assert.deepEqual([legacy.totals.totalTokens, legacy.totals.estimatedCostUsd, legacy.totals.unpricedRequests], [13, 0.000005, 0]);
  assert.deepEqual(legacy.rows.map(row => [row.billing, row.priceSource]), [["subscription", "default"]]);
  assert.deepEqual([unified.totals.totalTokens, unified.totals.estimatedCostUsd, unified.totals.unpricedRequests], [13, 0.000005, 0]);
  const entries = await f.core<Array<Omit<RuntimeTurnUsageRecord, "estimatedCostUsd"> & { estimatedCostUsd: number | null; billing: string;
    unpricedRequests: number; priceSource: string }>>("usage.runtime.entries", {});
  assert.deepEqual(entries.map(row => [row.billing, row.accountId, row.estimatedCostUsd, row.priceSource, row.unpricedRequests]),
    [["subscription", "two", 0.000005, "default", 0]]);
  assert.deepEqual(await readFile(file), persisted);
});

test("legacy gateway traffic remains visible by known runtime session while tagged traffic reconciles once", async t => {
  const f = await codex(t), time = new Date(Date.now() - 60_000);
  const recordId = "secretary-record", secretaryId = "helper", query = { recordId, secretaryId };
  await recordTurn(f, time, 10, { recordId, secretaryId, identityId, gatewayId, routeMode: "gateway" });
  const feed = publishFeed(f, time);
  const summary = (filters: Record<string, unknown>) => f.core<UnifiedUsageSummary>("usage.unified.summary", filters);
  assert.equal((await summary({})).totals.requests, 1);
  assert.deepEqual([(await summary(query)).totals.requests, (await summary(query)).totals.estimatedCostUsd], [1, null]);
  for (const row of [...feed.buckets, ...feed.recentLedger]) Object.assign(row, query);
  assert.deepEqual([(await summary(query)).totals.requests, (await summary(query)).totals.estimatedCostUsd], [1, 1.5]);
});

test("offline secretary usage requires a native session match, allowing second precision", async t => {
  const f = await codex(t), base = Math.floor((Date.now() - 60_000) / 1000) * 1000;
  const targetId = f.adapter.targetId, profile = join(f.root, "profile");
  await mkdir(profile);
  const row = { id: "r1", harnessId: "local", targetId, harnessDir: profile, nativeSessionId: "s1",
    createdAt: new Date(base + 450).toISOString(), "x-vortex": { secretaryId: "helper", route: { mode: "native" } } };
  await f.records.save(row, host, f.root);
  const lines = ["s1", undefined, "ambiguous"].map((nativeSessionId, i) =>
    JSON.stringify({ id: String(i), nativeSessionId, ts: new Date(base).toISOString(), input: 10, output: 1 }));
  await writeFile(join(profile, "usage.jsonl"), lines.join("\n"));
  for (const id of ["r2", "r3"]) await f.records.save({ ...row, id, nativeSessionId: "ambiguous",
    createdAt: new Date(base - 1000).toISOString() }, host, f.root);
  installJsonlUsageReader(f, profile, ".jsonl");
  for (const query of [{ secretaryId: "helper" }, { recordId: row.id }])
    assert.equal((await f.core<UnifiedUsageSummary>("usage.unified.summary", query)).totals.totalTokens, 11);
});

test("only the first offline Grok turn can inherit the matched session creation time", async t => {
  const f = await setupSessions(t, { pluginId: gateway }, undefined, "grok-cli");
  const targetId = f.adapter.targetId, nativeSessionId = "s1", path = join(f.root, "usage.json");
  const ts = (ms: number) => new Date(ms).toISOString();
  await f.records.save({ id: "grok-session", harnessId: "local", targetId, harnessDir: f.root,
    nativeSessionId, createdAt: ts(0) }, host, f.root);
  const records = [200, 900].map(ms => ({ id: String(ms), ts: ts(ms), nativeSessionId, granularity: "turn" as const }));
  const [result] = await f.records.enrichUsage([{ targetId, presentFiles: [path], scannedFiles: [{ path, size: 0, mtimeMs: 0, records }] }]);
  assert.deepEqual(result.scannedFiles[0].records.map(row => row.startedAt), [ts(0), undefined]);
});

test("offline Grok turn claims its whole gateway window including cached and reasoning tokens", async t => {
  const f = await setupSessions(t, { pluginId: gateway }, undefined, "grok-cli");
  const now = Date.now() - 60_000, targetId = f.adapter.targetId, recordId = "grok-session";
  const profile = join(f.root, "grok"), path = join(profile, "usage.json"), ts = (ms: number) => new Date(now + ms).toISOString();
  await mkdir(profile);
  await writeFile(path, "{}");
  await f.records.save({ id: recordId, harnessId: "local", targetId, harnessDir: profile, nativeSessionId: "s1",
    createdAt: ts(0), "x-vortex": { route: { mode: "gateway", gatewayId } } }, host, f.root);
  f.adapter.readUsage = async () => ({ targetId, presentFiles: [path], scannedFiles: [{ path, size: 2, mtimeMs: now,
    records: [{ id: "turn-1", nativeSessionId: "s1", ts: ts(900), granularity: "turn", inputTokens: 20,
      cacheReadTokens: 6, cacheWriteTokens: 2, outputTokens: 8, reasoningTokens: 2 }] }] });
  const feed = publishFeed(f, new Date(now)), [entry] = feed.recentLedger, [bucket] = feed.buckets;
  const requests = (times: number[]) => {
    feed.recentLedger = times.map(n => ({ ...entry, recordId, id: String(n), ts: ts(n), freshInputTokens: 6,
      cacheReadTokens: 3, cacheWriteTokens: 1, visibleOutputTokens: 3, reasoningTokens: 1, totalTokens: 14 }));
    feed.buckets = times.map(() => ({ ...bucket, recordId, cacheReadTokens: 3, cacheWriteTokens: 1, outputTokens: 4, reasoningTokens: 1 }));
  };
  const totals = async () => (await f.core<UnifiedUsageSummary>("usage.unified.summary", {})).totals;
  requests([100, 1100]);
  assert.equal((await totals()).totalTokens, 56);
  requests([100, 300, 600]);
  assert.equal((await totals()).totalTokens, 70);
  requests([100, 600]);
  const report = await totals();
  assert.deepEqual([report.requests, report.totalTokens, report.estimatedCostUsd], [2, 28, 3]);
  assert.equal((await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", {})).entries.length, 2);
});

test("two gateway requests cover one turn and nearby incomplete evidence stays with its own turn", async t => {
  const f = await codex(t), now = Date.now() - 60_000;
  const attribution = { recordId: "secretary-record", secretaryId: "helper", targetId: f.adapter.targetId, identityId, gatewayId, routeMode: "gateway" as const };
  const record = (start: number, messageId: string, responseIds?: string[]) => f.resources.turnUsage.record({
    attribution, startedAtMs: start, endedAtMs: start + 800, messageId, model: "gpt-5",
    usage: { source: "fixture", inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 500_000, responseIds },
  });
  const feed = publishFeed(f, new Date(now));
  const [example] = feed.recentLedger;
  const request = (id: string, timestamp: number) => ({
    ...example, id, ts: new Date(timestamp).toISOString(), model: "gpt-5", secretaryId: attribution.secretaryId, recordId: attribution.recordId,
    freshInputTokens: 250_000, cacheReadTokens: 250_000, visibleOutputTokens: 50_000, totalTokens: 550_000,
    estimatedCostUsd: 0.84375,
  });
  const setRequests = (...requests: GatewayUsageFeed["recentLedger"]) => {
    feed.recentLedger = requests;
    feed.buckets = requests.map(row => ({ ...feed.buckets[0], date: dateKey(new Date(row.ts)), hour: new Date(row.ts).getHours(),
      model: row.model, secretaryId: row.secretaryId, recordId: row.recordId, inputTokens: 500_000, outputTokens: 50_000,
      cacheReadTokens: 250_000, estimatedCostUsd: row.estimatedCostUsd }));
  };
  const first = [request("first-1", now + 200), request("first-2", now + 500)];
  const second = [request("second-1", now + 1010), request("second-2", now + 1500)];
  await record(now, "first");
  setRequests(...first);
  for (const query of [{}, { secretaryId: "helper" }, { recordId: attribution.recordId }]) {
    const { totals } = await f.core<UnifiedUsageSummary>("usage.unified.summary", query);
    assert.deepEqual([totals.totalTokens, totals.estimatedCostUsd], [1_100_000, 1.6875]);
  }
  setRequests(...first, { ...request("external", now + 350), secretaryId: undefined, recordId: undefined, externalKeyId: "external" });
  const all = await f.core<UnifiedUsageSummary>("usage.unified.summary", {});
  assert.equal(all.totals.totalTokens, 1_650_000);
  await record(now + 1000, "second", second.map(row => row.id));
  const ledger = () => f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { recordId: attribution.recordId });
  setRequests(...first, second[0]);
  assert.deepEqual((await ledger()).entries.filter(row => row.nativeOrigin === "runtime").map(row => row.totalTokens), [1_100_000]);
  setRequests(...first, ...second, request("other", now + 1600));
  const { entries } = await ledger();
  assert.equal(entries.length, 5);
  assert.ok(entries.every(row => row.nativeOrigin === undefined));

  setRequests(first[0], second[0]);
  assert.deepEqual((await ledger()).entries.filter(row => row.nativeOrigin === "runtime").map(row => row.totalTokens), [1_100_000, 1_100_000]);
});

test("gateway reconciliation claims only the requests that cover a turn with an auxiliary request in the same window", async t => {
  const f = await codex(t), now = Date.now() - 60_000;
  const attribution = { recordId: "gateway-record", targetId: f.adapter.targetId, identityId, gatewayId, routeMode: "gateway" as const };
  const record = (messageId: string, duration: number, inputTokens = 23_000, outputTokens = 294) => f.resources.turnUsage.record({
    attribution, startedAtMs: now, endedAtMs: now + duration, messageId, model,
    usage: { source: "fixture", inputTokens, outputTokens },
  });
  const feed = publishFeed(f, new Date(now));
  const [example] = feed.recentLedger, [bucket] = feed.buckets;
  const request = (id: string, offset: number, input: number, output: number) => ({
    ...example, id, recordId: attribution.recordId, ts: new Date(now + offset).toISOString(),
    freshInputTokens: input, visibleOutputTokens: output, totalTokens: input + output,
  });
  const setRequests = (...requests: GatewayUsageFeed["recentLedger"]) => {
    feed.recentLedger = requests;
    feed.buckets = requests.map(row => ({ ...bucket, date: dateKey(new Date(row.ts)), hour: new Date(row.ts).getHours(),
      recordId: row.recordId, inputTokens: row.freshInputTokens, outputTokens: row.visibleOutputTokens }));
  };
  const check = async (gatewayIds: string[], remainingTurns: number[], tokens: number) => {
    const query = { recordId: attribution.recordId, range: "7d" };
    const { entries } = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", query);
    assert.deepEqual(entries.filter(row => row.nativeOrigin === undefined).map(row => row.id).sort(), gatewayIds);
    assert.deepEqual(entries.filter(row => row.nativeOrigin === "runtime").map(row => row.totalTokens), remainingTurns);
    const { totals } = await f.core<UnifiedUsageSummary>("usage.unified.summary", query);
    assert.deepEqual([totals.requests, totals.totalTokens], [gatewayIds.length + remainingTurns.length, tokens]);
  };

  const auxiliary = request("auxiliary", 200, 500, 17);
  setRequests(auxiliary, request("main", 400, 23_000, 294));
  await record("first", 800);
  await check(["auxiliary", "main"], [], 23_811);
  await record("second", 900);
  await check(["auxiliary", "main"], [23_294], 47_105);

  setRequests(request("main-1", 100, 11_000, 104), auxiliary, request("main-2", 400, 12_000, 190));
  await record("auxiliary-turn", 1000, 500, 17);
  await check(["auxiliary", "main-1", "main-2"], [23_294], 47_105);
});

test("gateway billing survives a cold offline read, including evidence from a single attributed bucket", async t => {
  const f = await codex(t), time = new Date(Date.now() - 60_000);
  const scope = { identityId, gatewayId, routeMode: "gateway" as const };
  const tagged = { recordId: "subscription-record", secretaryId: "helper" };
  await recordTurn(f, time, 10, { ...scope, ...tagged });
  await recordTurn(f, time, 100, { ...scope, recordId: "unknown-record", secretaryId: "helper" }, { model: "other" });
  const feed = publishFeed(f, time, { billing: "subscription" });
  feed.recentLedger = [];
  Object.assign(feed.buckets[0], tagged);
  const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", { ...tagged, groupBy: "source" });
  assert.deepEqual([summary.totals.totalTokens, summary.rows[0]?.billing], [11, "subscription"]);
  await f.runtime.unregister(gateway);
  await saveIdentity(f, { accountId: "rebinding" });
  const store = new TurnUsageStore(f.privateRoot);
  await store.recover();
  const offline = new UnifiedUsageService(f.privateRoot, { runtime: now => store.entries(now), accounts: async () => new Map(),
    resources: async () => (await readCatalog(f.home, ["identity"])).resources });
  const { entries } = await offline.ledger({ secretaryId: "helper" });
  assert.deepEqual(entries.map(entry => [entry.recordId, entry.billing]).sort(), [
    ["subscription-record", "subscription"], ["unknown-record", undefined],
  ]);
  assert.equal((await offline.summary({ recordId: "unknown-record", groupBy: "source" })).rows[0]?.billing, undefined);
  assert.equal((await offline.summary({ secretaryId: "helper", groupBy: "source" })).rows[0]?.billing, undefined);
});

for (const mode of ["cold-all", "cold-partial", "legacy", "restored"] as const) {
  test(`W2-23 ${mode} reconciles a whole turn across midnight and provider buckets`, async t => {
    const f = await codex(t);
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const ts = midnight.getTime();
    const recordId = "cross-midnight", groupId = "pool";
    const feed = publishFeed(f, midnight);
    const template = feed.recentLedger[0]!;
    const baseBucket = feed.buckets[0]!;
    const request = (id: string, offset: number, gatewayId: string, input: number, output: number, cost: number) => ({
      ...template, id, ts: new Date(ts + offset).toISOString(), gatewayId, groupId, recordId, model: "gpt-5",
      freshInputTokens: input, visibleOutputTokens: output, totalTokens: input + output, estimatedCostUsd: cost,
    });
    const requests = [request("before-a", -1100, "primary", 250_000, 20_000, 0.5125),
      request("before-b", -300, "primary", 150_000, 10_000, 0.2875),
      request("after", 200, "secondary", 600_000, 70_000, 1.45)];
    const buckets = requests.map(row => ({ ...baseBucket, date: dateKey(new Date(row.ts)), hour: new Date(row.ts).getHours(),
      gatewayId: row.gatewayId, groupId, recordId, model: row.model,
      inputTokens: row.freshInputTokens, outputTokens: row.visibleOutputTokens, estimatedCostUsd: row.estimatedCostUsd }));
    feed.buckets = buckets;
    await f.resources.turnUsage.record({
      attribution: { recordId, gatewayId: groupId, targetId: f.adapter.targetId, routeMode: "gateway", identityId },
      startedAtMs: ts - 2000, endedAtMs: ts + 800, messageId: "whole-turn", model: "gpt-5",
      usage: { source: "fixture", inputTokens: 1_000_000, outputTokens: 100_000, responseIds: requests.map(row => row.id) },
    });
    const query = { recordId, range: "7d" };
    const check = ({ totals }: UnifiedUsageSummary, stage: string) => {
      const actual = [totals.requests, totals.totalTokens, totals.estimatedCostUsd];
      t.diagnostic(`${stage} requests/tokens/USD ${JSON.stringify(actual)}`);
      assert.deepEqual(actual, [3, 1_100_000, 2.25]);
    };
    if (mode === "legacy") {
      const store = f.resources.turnUsage;
      await store.rememberGatewayBilling(new Map([[store.entries()[0]!.id, { billing: "api" }]]));
    }
    if (mode === "restored") {
      feed.recentLedger = requests.map(({ billing: _billing, ...row }) => row);
      feed.buckets = buckets.map(({ billing: _billing, ...row }) => row);
      check(await f.core<UnifiedUsageSummary>("usage.unified.summary", query), "before eviction");
    }
    const surviving = mode === "cold-partial" ? requests.slice(-1) : [];
    feed.recentLedger = [...surviving, ...Array.from({ length: 3000 - surviving.length }, (_, index) => ({
      ...request(`new-${index}`, 1000 + index, "secondary", 200, 20, 0.00045), recordId: "unrelated",
    }))];
    if (mode !== "restored") {
      check(await f.core<UnifiedUsageSummary>("usage.unified.summary", query), "after eviction");
      return;
    }
    const store = new TurnUsageStore(f.privateRoot);
    await store.recover();
    assert.deepEqual(store.entries()[0]?.gatewayBilling?.requests?.map(row => row.id), requests.map(row => row.id));
    const restored = new UnifiedUsageService(f.privateRoot, { runtime: now => store.entries(now), accounts: async () => new Map(),
      resources: async () => [], leasePlugin: async () => ({ version: "1.0.0", release() {}, onExit: () => () => {},
        call: async <T>() => feed as T }) });
    check(await restored.summary(query), "after eviction and reload");
    feed.recentLedger = [];
    feed.buckets = buckets.slice(0, 1);
    assert.deepEqual((await restored.ledger(query)).entries.map(entry => entry.totalTokens), [1_100_000]);
    feed.buckets = [];
    const afterReset = (await restored.summary(query)).totals;
    assert.deepEqual([afterReset.requests, afterReset.totalTokens, afterReset.estimatedCostUsd], [1, 1_100_000, 2.25]);
  });
}

for (const scenario of [
  { name: "B1 partial eviction with Codex response IDs", partial: true, crossHour: false, nativeIds: true },
  { name: "B1 partial eviction with Gate UUIDs", partial: true, crossHour: false, nativeIds: false },
  { name: "B2 evicted requests on both sides of an hour", partial: false, crossHour: true, nativeIds: true },
  { name: "B2 same-hour control", partial: false, crossHour: false, nativeIds: true },
]) {
  test("W2-23 " + scenario.name, async t => {
    const f = await codex(t), hour = new Date();
    hour.setDate(hour.getDate() - 1);
    hour.setHours(11, 0, 0, 0);
    const ts = hour.getTime(), recordId = "shared-codex-record", gatewayModel = "gpt-5";
    const feed = publishFeed(f, hour);
    const ledgerTemplate = feed.recentLedger[0]!, bucketTemplate = feed.buckets[0]!;
    const offsets = [scenario.crossHour ? -500 : 0, 1000, scenario.partial ? 5000 : 25_000];
    const requests = ([[100, 20, 0.000325], [200, 30, 0.00055], [400, 40, 0.0009]] as const)
      .map(([input, output, cost], index) => ({
        ...ledgerTemplate, id: randomUUID(), ts: new Date(ts + offsets[index]!).toISOString(), recordId, model: gatewayModel,
        freshInputTokens: input, visibleOutputTokens: output, totalTokens: input + output, estimatedCostUsd: cost,
      }));
    const groups = scenario.crossHour ? [requests.slice(0, 1), requests.slice(1)] : [requests];
    feed.buckets = groups.map(rows => {
      const time = new Date(rows[0]!.ts);
      return {
        ...bucketTemplate, date: dateKey(time), hour: time.getHours(), recordId, model: gatewayModel,
        requests: rows.length, usageKnownRequests: rows.length,
        inputTokens: rows.reduce((sum, row) => sum + row.freshInputTokens, 0),
        outputTokens: rows.reduce((sum, row) => sum + row.visibleOutputTokens, 0),
        estimatedCostUsd: rows.reduce((sum, row) => sum + row.estimatedCostUsd, 0),
      };
    });
    const surviving = scenario.partial ? requests.slice(1) : [];
    feed.recentLedger = [...surviving, ...Array.from({ length: 3000 - surviving.length }, (_, index) => ({
      ...requests[2]!, id: "unrelated-" + index, ts: new Date(ts + 60_000 + index).toISOString(), recordId: "unrelated",
    }))];
    const attribution = { recordId, gatewayId, targetId: f.adapter.targetId, routeMode: "gateway" as const, identityId };
    const ids = (indices: number[]) => indices.map(index => scenario.nativeIds ? "resp_codex_" + index : requests[index]!.id);
    for (const [messageId, start, end, input, output, indices] of [
      ["turn-a", ts - (scenario.crossHour ? 1000 : 0), ts + 2000, 300, 50, [0, 1]],
      ["turn-b", ts + offsets[2]! - 500, ts + offsets[2]! + 500, 400, 40, [2]],
    ] as const) {
      await f.resources.turnUsage.record({
        attribution, nativeSessionId: "shared-codex-session", startedAtMs: start, endedAtMs: end, messageId, model: gatewayModel,
        usage: { source: "fixture", inputTokens: input, outputTokens: output, responseIds: ids([...indices]) },
      });
    }
    const totals = async () => {
      const { totals } = await f.core<UnifiedUsageSummary>("usage.unified.summary", { recordId, range: "7d" });
      return [totals.requests, totals.totalTokens, Number(totals.estimatedCostUsd?.toFixed(9))];
    };
    const actual = [await totals(), await totals()];
    t.diagnostic("first and repeated requests/tokens/USD " + JSON.stringify(actual));
    assert.deepEqual(actual, [[3, 790, 0.001775], [3, 790, 0.001775]]);
  });
}

test("W2-23 B6 subtracts a live legacy API row from an explicitly API bucket", async t => {
  const f = await codex(t), time = new Date();
  time.setHours(10, 30, 0, 0);
  time.setDate(time.getDate() - 1);
  const recordId = "legacy-api", feed = publishFeed(f, time);
  await recordTurn(f, time, 10, { identityId, gatewayId, recordId, routeMode: "gateway" });
  feed.buckets = [{ ...feed.buckets[0]!, recordId, billing: "api" }];
  feed.recentLedger = [{ ...feed.recentLedger[0]!, recordId, billing: undefined,
    ts: new Date(time.getTime() + 30_000).toISOString() }];
  const { totals } = await f.core<UnifiedUsageSummary>("usage.unified.summary", { recordId, range: "7d" });
  const actual = [totals.requests, totals.totalTokens];
  t.diagnostic("independent local and live API requests/tokens " + JSON.stringify(actual));
  assert.deepEqual(actual, [2, 22]);
});

for (const mixed of [false, true]) {
  test("W2-24 B3 preserves recorded paid pricing after a gateway becomes Ollama" + (mixed ? " with mixed evidence" : ""), async t => {
    const f = await codex(t), time = new Date(Date.now() - 60_000);
    const recordId = "historically-paid", gatewayModel = "qwen3";
    const ollama = { specVersion: "1", adapter: "ollama", protocol: "openai-chat", authMode: "none", upstreamUrl: "http://127.0.0.1:11434/v1" };
    await writeResource(f.home, "gateway", gatewayId, { ...ollama, adapter: undefined, upstreamUrl: "https://example.test/v1" });
    await f.resources.turnUsage.record({
      attribution: { recordId, gatewayId, targetId: f.adapter.targetId, routeMode: "gateway", identityId },
      startedAtMs: time.getTime() - 1000, endedAtMs: time.getTime(), messageId: "paid-turn", model: gatewayModel,
      usage: { source: "fixture", inputTokens: 1_000_000, outputTokens: 0 },
    });
    const feed = publishFeed(f, time);
    const ledgerTemplate = feed.recentLedger[0]!, bucketTemplate = feed.buckets[0]!;
    const pricing = mixed ? [
      { priceSource: "ollama-free", input: 500_000, cost: 0 },
      { priceSource: "default", input: 500_000, cost: 0.6 },
    ] as const : [{ priceSource: "default", input: 1_000_000, cost: 1.2 }] as const;
    feed.recentLedger = pricing.map(({ priceSource, input, cost }, index) => ({ ...ledgerTemplate, id: "paid-" + index,
      recordId, model: gatewayModel, priceSource, freshInputTokens: input, visibleOutputTokens: 0, totalTokens: input, estimatedCostUsd: cost }));
    feed.buckets = pricing.map(({ priceSource, input, cost }) => ({ ...bucketTemplate, recordId, model: gatewayModel,
      priceSource, inputTokens: input, outputTokens: 0, estimatedCostUsd: cost }));

    await writeResource(f.home, "gateway", gatewayId, ollama, { replace: true });
    const amounts = (entries: UnifiedUsageLedgerResult["entries"]) =>
      entries.map(row => [row.priceSource, row.estimatedCostUsd]).sort();
    const first = amounts((await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { recordId })).entries);
    const store = new TurnUsageStore(f.privateRoot);
    await store.recover();
    const offline = new UnifiedUsageService(f.privateRoot, { runtime: now => store.entries(now), accounts: async () => new Map(),
      resources: async () => (await readCatalog(f.home, ["gateway"])).resources });
    const restored = amounts((await offline.ledger({ recordId })).entries);
    const localFree = store.entries()[0]?.gatewayBilling?.localFree;
    t.diagnostic("first Feed, restored local and persisted localFree " + JSON.stringify({ first, restored, localFree }));
    assert.deepEqual(first, mixed ? [["default", 0.6], ["ollama-free", 0]] : [["default", 1.2]]);
    assert.deepEqual(restored, [["default", 1.2]]);
    assert.equal(localFree, false);
  });
}

test("W2-24 a matched free turn stays free after the gateway disappears and the store reloads", async t => {
  const f = await codex(t), time = new Date(Date.now() - 60_000);
  const recordId = "local-ollama", paidRecordId = "paid-then-local", upstreamModel = "qwen3";
  await recordTurn(f, time, 10, { identityId, gatewayId, recordId, routeMode: "gateway" }, { model: upstreamModel });
  await recordTurn(f, time, 10, { identityId, gatewayId: "later-local", recordId: paidRecordId, routeMode: "gateway" }, { model: upstreamModel });
  const ollama = { specVersion: "1", adapter: "ollama", protocol: "openai-chat", authMode: "none", upstreamUrl: "http://127.0.0.1:11434/v1" };
  await writeResource(f.home, "gateway", "later-local", { ...ollama, adapter: undefined, upstreamUrl: "https://example.test/v1" });
  const feed = publishFeed(f, time, { cost: 0 });
  const free = { recordId, model: upstreamModel, priceSource: "ollama-free" as const };
  const paid = { recordId: paidRecordId, gatewayId: "later-local", model: upstreamModel, priceSource: "default" as const, estimatedCostUsd: 0.000018 };
  feed.buckets = [{ ...feed.buckets[0]!, ...free }, { ...feed.buckets[0]!, ...paid }];
  feed.recentLedger = [{ ...feed.recentLedger[0]!, ...free }, { ...feed.recentLedger[0]!, ...paid, id: "paid-request" }];
  const result = (row: UnifiedUsageLedgerResult["entries"][number] | undefined) => [row?.priceSource, row?.estimatedCostUsd, row?.unpricedRequests];
  const online = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { recordId });
  assert.deepEqual(result(online.entries[0]), ["ollama-free", 0, 0]);
  await writeResource(f.home, "gateway", "later-local", ollama, { replace: true });
  const store = new TurnUsageStore(f.privateRoot);
  await store.recover();
  const offline = new UnifiedUsageService(f.privateRoot, { runtime: now => store.entries(now), accounts: async () => new Map(),
    resources: async () => (await readCatalog(f.home, ["gateway"])).resources });
  const rows = (await offline.ledger({})).entries;
  const actual = [result(rows.find(row => row.recordId === recordId)), result(rows.find(row => row.recordId === paidRecordId))];
  t.diagnostic(`offline after reload ${JSON.stringify(actual)}`);
  assert.deepEqual(actual, [["ollama-free", 0, 0], ["default", 0.000018, 0]]);
});

function installJsonlUsageReader(f: Fixture, nativeRoot: string, ext: ".json" | ".jsonl", subDir?: string) {
  const targetId = f.adapter.targetId;
  f.adapter.readUsage = async (options = {}) => {
    const targets = await collectExtraUsageTargets(nativeRoot, options.extraDirs, root => walkFiles(subDir ? join(root, subDir) : root, ext));
    return scanLocalUsage(targetId, targets, options, async function* (file, filePath, size, target) {
      for await (const raw of usageJsonLines(file, size)) {
        const r = raw as { id?: string; ts: string; nativeSessionId?: string; responseId?: string; model?: string;
          input: number; output: number; cacheWrite?: number; workspaceId?: string; memberId?: string };
        yield {
          id: usageId(target.root, r.nativeSessionId ?? filePath, r.id ?? r.responseId ?? r.ts)!,
          ...(r.nativeSessionId && { nativeSessionId: r.nativeSessionId }),
          ...(r.responseId && { responseId: r.responseId }),
          ...(r.workspaceId && { workspaceId: r.workspaceId }),
          ...(r.memberId && { memberId: r.memberId }),
          ...(r.cacheWrite !== undefined && { cacheWriteTokens: r.cacheWrite }),
          ts: r.ts, model: r.model ?? "claude-sonnet-4-6", inputTokens: r.input, outputTokens: r.output,
        };
      }
    });
  };
}

test("Pass-1 exact dedup isolates relative step-N, supports multi-file/shared-dir/native-slot, and preserves disjoint rows", async t => {
  // 1. Multi-file exact dedup (OpenCode/Claude) + Claude unkeyed 5+1 + keyed r1 10+2 in both scan orders
  for (const order of ["unkeyed-first", "keyed-first"] as const) {
    const f = await setupSessions(t, { pluginId: gateway }, undefined, "claude-code-cli");
    const nativeRoot = join(f.root, "native"), now = Date.now() - 30_000, ts = new Date(now).toISOString();
    const mainFile = join(nativeRoot, "projects", "ws", "main.jsonl");
    const subFile = join(nativeRoot, "projects", "ws", "main", "subagents", "agent.jsonl");
    await mkdir(dirname(subFile), { recursive: true });
    const rows = [
      { id: "u1", nativeSessionId: "c-sess", input: 5, output: 1 },
      { id: "k1", nativeSessionId: "c-sess", responseId: "r1", input: 10, output: 2 },
    ];
    if (order === "keyed-first") rows.reverse();
    await writeFile(mainFile, rows.map(r => JSON.stringify({ ...r, ts })).join("\n") + "\n");
    await writeFile(subFile, JSON.stringify({ id: "k2", ts, nativeSessionId: "c-sess", responseId: "r2", input: 8, output: 2 }) + "\n");
    installJsonlUsageReader(f, nativeRoot, ".jsonl");
    await f.resources.turnUsage.record({
      attribution: { recordId: `rec-${order}`, targetId: f.adapter.targetId, routeMode: "native", workspaceId: "project", memberId: "lead" },
      startedAtMs: now - 500, endedAtMs: now, nativeSessionId: "c-sess", messageId: "m1", model: "claude-sonnet-4-6",
      usage: { source: "fixture", inputTokens: 18, outputTokens: 4, responseIds: ["r1", "r2"] },
    });
    const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", {});
    assert.equal(summary.nativeMeta?.dedupedNativeCount, 2, order);
    assert.equal(summary.totals.totalTokens, 28, order);
  }

  // 2. Relative step-N isolation (subagent diff session, missing parent nativeSessionId, session-less bySeat guard) + explicit disjoint responseId
  {
    const f = await setupSessions(t, { pluginId: gateway }, undefined, "antigravity-cli");
    const nativeRoot = join(f.root, "native"), now = Date.now() - 30_000, ts = new Date(now).toISOString();
    const parentFile = join(nativeRoot, "brain", "parent", "t.jsonl");
    const subFile = join(nativeRoot, "brain", "sub", "t.jsonl");
    const orphanFile = join(nativeRoot, "brain", "orphan", "t.jsonl");
    await mkdir(dirname(parentFile), { recursive: true });
    await mkdir(dirname(subFile), { recursive: true });
    await mkdir(dirname(orphanFile), { recursive: true });
    await writeFile(parentFile, [
      { id: "p1", ts, nativeSessionId: "parent", responseId: "step-1", model: "gemini-4-carbon-high", input: 10, output: 2 },
      { id: "p8", ts: new Date(now + 2_000).toISOString(), nativeSessionId: "parent", responseId: "step-8", model: "gemini-4-carbon-high", input: 30, output: 5 },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    await writeFile(subFile, JSON.stringify({ id: "s1", ts, nativeSessionId: "sub", responseId: "step-1", model: "gemini-4-carbon-high", input: 200, output: 10 }) + "\n");
    await writeFile(orphanFile, JSON.stringify({ id: "o1", ts, responseId: "step-1", model: "gemini-4-carbon-high", workspaceId: "project", memberId: "lead", input: 5, output: 1 }) + "\n");
    installJsonlUsageReader(f, nativeRoot, ".jsonl", "brain");
    await f.resources.turnUsage.record({
      attribution: { recordId: "parent-rec", targetId: f.adapter.targetId, routeMode: "native", workspaceId: "project", memberId: "lead" },
      startedAtMs: now - 500, endedAtMs: now, nativeSessionId: "parent", messageId: "m-p", model: "gemini-4-carbon-high",
      usage: { source: "fixture", inputTokens: 10, outputTokens: 2, responseIds: ["step-1"] },
    });
    const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", {});
    assert.equal(summary.nativeMeta?.dedupedNativeCount, 1);
    assert.equal(summary.totals.totalTokens, 12 + 35 + 210 + 6);
  }

  // 3. Workspace member using local native account slot (account & account-pool resolvedAccountId) deduplicates cleanly
  for (const mode of ["account", "account-pool"] as const) {
    const f = await codex(t);
    const targetId = f.adapter.targetId, nativeAccount = nativeHarnessAccountId(targetId);
    const memberDir = harnessPath(f.workspace, "lead", targetId);
    await mkdir(memberDir, { recursive: true });
    const now = Date.now() - 30_000;
    const file = join(f.root, "sessions", "rollout-slot.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, [
      { type: "session_meta", payload: { id: "slot-sess" } },
      { timestamp: new Date(now).toISOString(), payload: { type: "token_count", model, info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } } } },
      { timestamp: new Date(now + 40_000).toISOString(), payload: { type: "token_count", model, info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    const routeMeta = mode === "account"
      ? { route: { mode: "account", accountId: nativeAccount } }
      : { route: { mode: "account-pool", targetId }, resolvedAccountId: nativeAccount };
    await f.records.save(
      { id: "slot-rec", harness: "local", harnessId: "local", targetId, harnessDir: memberDir,
        nativeSessionId: "slot-sess", createdAt: new Date(now - 5000).toISOString(), "x-vortex": routeMeta },
      host, f.workspace, { root: f.workspace, memberId: "lead" },
    );
    await f.resources.turnUsage.record({
      attribution: { recordId: "slot-rec", targetId, routeMode: "account", accountId: nativeAccount, workspaceId: "project", memberId: "lead" },
      startedAtMs: now - 500, endedAtMs: now, nativeSessionId: "slot-sess", messageId: "m-slot", model,
      usage: { source: "fixture", inputTokens: 10, outputTokens: 2 },
    });
    const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", { workspaceId: "project", memberId: "lead", accountId: nativeAccount });
    assert.equal(summary.nativeMeta?.dedupedNativeCount, 1, mode);
    assert.equal(summary.totals.totalTokens, 22, mode);
  }
});

test("Pass-2 timed dedup is order-independent, blocks grace-zone orphans/slack black holes, and supports mixed keyed+anon turns", async t => {
  type CodexCase = {
    name: string;
    offline: Array<{ offsetMs: number; inTok: number; outTok: number }>;
    runtime: Array<{ offsetMs: number; inTok: number; outTok: number; responseIds?: string[] }>;
    expectedDeduped: number;
    expectedTotal: number;
  };
  const cases: CodexCase[] = [
    { name: "1-token drift", offline: [{ offsetMs: 0, inTok: 1001, outTok: 200 }], runtime: [{ offsetMs: 0, inTok: 1000, outTok: 200 }], expectedDeduped: 1, expectedTotal: 1200 },
    { name: "two turns forward", offline: [{ offsetMs: 2_000, inTok: 100, outTok: 20 }, { offsetMs: 3_000, inTok: 200, outTok: 40 }],
      runtime: [{ offsetMs: 0, inTok: 100, outTok: 20 }, { offsetMs: 1_000, inTok: 200, outTok: 40 }], expectedDeduped: 2, expectedTotal: 360 },
    { name: "two turns reversed", offline: [{ offsetMs: 3_000, inTok: 200, outTok: 40 }, { offsetMs: 2_000, inTok: 100, outTok: 20 }],
      runtime: [{ offsetMs: 0, inTok: 100, outTok: 20 }, { offsetMs: 1_000, inTok: 200, outTok: 40 }], expectedDeduped: 2, expectedTotal: 360 },
    { name: "prior t-3s crash preserved", offline: [{ offsetMs: -3_000, inTok: 5, outTok: 1 }, { offsetMs: 0, inTok: 10, outTok: 2 }],
      runtime: [{ offsetMs: 0, inTok: 10, outTok: 2 }], expectedDeduped: 1, expectedTotal: 18 },
    { name: "missing token_count preserves t+3s orphan", offline: [{ offsetMs: 3_000, inTok: 5, outTok: 1 }],
      runtime: [{ offsetMs: 0, inTok: 10, outTok: 2 }], expectedDeduped: 0, expectedTotal: 18 },
    { name: "1000+199 does not swallow 3x(9+0)", offline: [
      { offsetMs: 0, inTok: 1000, outTok: 199 }, { offsetMs: 1_000, inTok: 9, outTok: 0 },
      { offsetMs: 2_000, inTok: 9, outTok: 0 }, { offsetMs: 3_000, inTok: 9, outTok: 0 },
    ], runtime: [{ offsetMs: 0, inTok: 1000, outTok: 200 }], expectedDeduped: 1, expectedTotal: 1227 },
    { name: "adjacent unkeyed crash preserved", offline: [{ offsetMs: 0, inTok: 10, outTok: 2 }, { offsetMs: 3_000, inTok: 19, outTok: 2 }],
      runtime: [{ offsetMs: 0, inTok: 10, outTok: 2 }], expectedDeduped: 1, expectedTotal: 33 },
  ];
  for (const c of cases) {
    const f = await codex(t), now = Date.now() - 30_000;
    const file = join(f.root, "sessions", "rollout-case.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, [
      { type: "session_meta", payload: { id: "case-sess" } },
      ...c.offline.map(o => ({ timestamp: new Date(now + o.offsetMs).toISOString(),
        payload: { type: "token_count", model, info: { last_token_usage: { input_tokens: o.inTok, output_tokens: o.outTok } } } })),
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    for (let i = 0; i < c.runtime.length; i++) {
      const rt = c.runtime[i]!;
      await f.resources.turnUsage.record({
        attribution: { recordId: "case-rec", targetId: f.adapter.targetId, routeMode: "native" },
        startedAtMs: now + rt.offsetMs - 400, endedAtMs: now + rt.offsetMs, nativeSessionId: "case-sess", messageId: `m-${i}`, model,
        usage: { source: "fixture", inputTokens: rt.inTok, outputTokens: rt.outTok, ...(rt.responseIds && { responseIds: rt.responseIds }) },
      });
    }
    const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", {});
    assert.equal(summary.nativeMeta?.dedupedNativeCount, c.expectedDeduped, c.name);
    assert.equal(summary.totals.totalTokens, c.expectedTotal, c.name);
  }

  // Mixed keyed + anonymous step in one turn (15+3 with r1=10+2 and anon 5+1 -> both deduped = 18)
  {
    const f = await setupSessions(t, { pluginId: gateway }, undefined, "claude-code-cli");
    const nativeRoot = join(f.root, "native"), now = Date.now() - 30_000, ts = new Date(now).toISOString();
    const mainFile = join(nativeRoot, "projects", "ws", "mixed.jsonl");
    await mkdir(dirname(mainFile), { recursive: true });
    await writeFile(mainFile, [
      { id: "k1", ts, nativeSessionId: "mix-sess", responseId: "r1", input: 10, output: 2 },
      { id: "a1", ts, nativeSessionId: "mix-sess", input: 5, output: 1 },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    installJsonlUsageReader(f, nativeRoot, ".jsonl");
    await f.resources.turnUsage.record({
      attribution: { recordId: "mix-rec", targetId: f.adapter.targetId, routeMode: "native", workspaceId: "project", memberId: "lead" },
      startedAtMs: now - 500, endedAtMs: now, nativeSessionId: "mix-sess", messageId: "m-mix", model: "claude-sonnet-4-6",
      usage: { source: "fixture", inputTokens: 15, outputTokens: 3, responseIds: ["r1"] },
    });
    const summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", {});
    assert.equal(summary.nativeMeta?.dedupedNativeCount, 2);
    assert.equal(summary.totals.totalTokens, 18);
  }
});
