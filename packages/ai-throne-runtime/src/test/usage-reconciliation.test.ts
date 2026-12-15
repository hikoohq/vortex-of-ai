import * as assert from "node:assert/strict";
import { appendFile, mkdir, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GatewayUsageFeed, GatewayUsageFeedBucket, HarnessUsageReadResult, RuntimeTurnUsageRecord, RuntimeUsageSummary,
  SessionUsageAttribution, UnifiedUsageLedgerResult, UnifiedUsageNativeMeta, UnifiedUsageSummary } from "@hikoo-core/ai-law-contracts";
import { readCatalog, writeResource } from "@hikoo-core/ai-scroll-spec";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageId, usageJsonLines, usageObject, usageText } from "@hikoo-core/ai-tide-core/adapter";
import { UnifiedUsageService } from "../unified-usage.js";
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
  const pricing = { billing, accountId, priceSource: billing === "subscription" ? "subscription" : "default",
    estimatedCostUsd: billing === "subscription" ? null : cost, unpricedRequests: 0 } as const;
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
      ["one", 11, null, "subscription", 0], ...(newTokens ? [["two", newTokens, null, "subscription", 0]] : []),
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
      [available, 11, null, 0]);
    assert.deepEqual(summary.rows.map(row => [row.source, row.priceSource, row.accountId]), [["gateway", "subscription", "one"]]);
    const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", {});
    assert.deepEqual(ledger.entries.map(row => [row.totalTokens, row.billing, row.estimatedCostUsd, row.accountId]), [[11, "subscription", null, "one"]]);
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
    await verify(false, billing, null, subscribed ? "subscription" : "unpriced", subscribed ? 0 : 1, subscribed ? "two" : undefined);
    if (subscribed) {
      await saveIdentity(f, { gateway: gatewayId });
      await verify(false, billing, null, "subscription", 0);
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
  await recordTurn(f, ts, 10, { recordId: "legacy-native", routeMode: "native", identityId }, { cost: 1.5 });
  const file = join(f.privateRoot, "turn-usage.jsonl"), persisted = await readFile(file);
  const query = { groupBy: "source" };
  assert.equal((await f.core<RuntimeUsageSummary>("usage.runtime.summary", {})).totals.estimatedCostUsd, 1.5);
  await saveIdentity(f, { accountId: "two" });
  await f.resources.turnUsage.recover();
  const legacy = await f.core<RuntimeUsageSummary>("usage.runtime.summary", {});
  const unified = await f.core<UnifiedUsageSummary>("usage.unified.summary", query);
  assert.deepEqual([legacy.totals.totalTokens, legacy.totals.estimatedCostUsd, legacy.totals.unpricedRequests], [11, null, 0]);
  assert.deepEqual(legacy.rows.map(row => [row.billing, row.priceSource]), [["subscription", "subscription"]]);
  assert.deepEqual([unified.totals.totalTokens, unified.totals.estimatedCostUsd, unified.totals.unpricedRequests], [11, null, 0]);
  const entries = await f.core<Array<Omit<RuntimeTurnUsageRecord, "estimatedCostUsd"> & { estimatedCostUsd: number | null; billing: string;
    unpricedRequests: number; priceSource: string }>>("usage.runtime.entries", {});
  assert.deepEqual(entries.map(row => [row.billing, row.accountId, row.estimatedCostUsd, row.priceSource, row.unpricedRequests]),
    [["subscription", "two", null, "subscription", 0]]);
  assert.deepEqual(await readFile(file), persisted);
});
