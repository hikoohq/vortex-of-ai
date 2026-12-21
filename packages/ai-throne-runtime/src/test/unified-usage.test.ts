import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { GatewayUsageFeed, GatewayUsageFeedBucket, HarnessReadUsageExtraDir, HarnessUsageReadResult, UnifiedUsageLedgerResult,
  UnifiedUsageNativeMeta, UnifiedUsageSummary } from "@hikoo-core/ai-law-contracts";
import { harnessPath, writeResource } from "@hikoo-core/ai-scroll-spec";
import { collectExtraUsageTargets, scanLocalUsage, usageId, usageJsonLines } from "@hikoo-core/ai-tide-core/adapter";
import { NativeUsageScanner } from "../usage-native-scanner.js";
import { dateKey } from "../usage-stats.js";
import { host, owner, setupSessions } from "./session-fixture.js";

test("Chase derives extra usage roots and ignores caller paths and symlink escapes", async t => {
  const f = await setupSessions(t), target = f.adapter.targetId;
  const pool = join(f.privateRoot, "harness-accounts", target, "acct");
  const identity = join(f.home, "runtime", "account-profiles", target, "alice");
  const memberAccount = join(f.privateRoot, "account-profiles", target, "members", "project", "lead", "acct");
  const clean = join(f.home, "runtime", "clean-profiles", target, "local");
  const member = harnessPath(f.workspace, "lead", target);
  const gateway = join(member, "gateway");
  await Promise.all([pool, identity, memberAccount, clean, gateway].map(dir => mkdir(dir, { recursive: true })));
  await writeResource(f.home, "identity", "alice", { specVersion: "1", id: "alice", name: "Alice", harness: "local", accountId: "acct" });
  await symlink(f.root, join(pool, "..", "escape"), "dir");
  let seen: HarnessReadUsageExtraDir[] | undefined;
  f.adapter.readUsage = async options => {
    seen = options?.extraDirs;
    return { targetId: target, presentFiles: [], scannedFiles: [] };
  };
  const request = { targetId: target, extraDirs: [{ dir: f.root, sourceKind: "account-pool" }] };
  await f.call("harness.readUsage", request, host);
  assert.deepEqual(seen, [
    { dir: pool, sourceKind: "account-pool", accountId: "acct" },
    { dir: identity, sourceKind: "account-pool", identityId: "alice", accountId: "acct" },
    { dir: memberAccount, sourceKind: "account-pool", workspaceId: "project", memberId: "lead", accountId: "acct" },
    { dir: clean, sourceKind: "clean-profile" },
    { dir: member, sourceKind: "member-harness", workspaceId: "project", memberId: "lead" },
    { dir: gateway, sourceKind: "member-harness", workspaceId: "project", memberId: "lead" },
  ]);
  await f.call("harness.readUsage", request, owner);
  assert.equal(seen, undefined);
});

test("core usage merges while online and preserves scoped gateway, account and local usage after removal", async t => {
  const pluginId = "hikoo.gate-of-ai", f = await setupSessions(t, { pluginId });
  const target = f.adapter.targetId, now = new Date(Date.now() - 60_000), ts = now.toISOString();
  const member = harnessPath(f.workspace, "lead", target), gateway = join(member, "gateway");
  const account = join(f.privateRoot, "account-profiles", target, "members", "project", "lead", "acct");
  const native = join(member, "native");
  const sample = async (dir: string, nativeSessionId: string, inputTokens: number, outputTokens: number) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "usage.jsonl"), JSON.stringify({ ts, nativeSessionId, inputTokens, outputTokens }) + "\n");
  };
  await sample(gateway, "session", 10, 2);
  await sample(account, "session", 7, 1);
  await sample(native, "another", 3, 2);
  f.adapter.readUsage = async (options = {}) => {
    const targets = await collectExtraUsageTargets(f.root, options.extraDirs, async (root, extra) =>
      extra ? [join(root, "usage.jsonl"), ...(root === member ? [join(native, "usage.jsonl"), join(gateway, "usage.jsonl")] : [])] : []);
    return scanLocalUsage(target, targets, options, async function* (file, _path, size, item) {
      for await (const input of usageJsonLines(file, size)) {
        const row = input as { ts: string; nativeSessionId: string; inputTokens: number; outputTokens: number };
        yield { ...row, id: usageId(item.root, row.nativeSessionId)!, model: "fixture" };
      }
    });
  };
  const capture = { startedAtMs: now.getTime() - 2000, endedAtMs: now.getTime(), nativeSessionId: "session", nativeTurnId: "turn",
    messageId: "message", model: "fixture", usage: { source: "fixture", inputTokens: 10, outputTokens: 2 },
    attribution: { targetId: target, routeMode: "gateway" as const, gatewayId: "upstream", recordId: "turn-record", workspaceId: "project", memberId: "lead" },
  };
  await f.resources.turnUsage.record(capture);
  const bucket: GatewayUsageFeedBucket = { date: dateKey(now), hour: now.getHours(), source: "gateway", gatewayId: "upstream", model: "fixture",
    targetId: target, workspaceId: "project", memberId: "lead", billing: "api", priceSource: "default", estimatedCostUsd: 0.02,
    cacheSavedUsd: null, unpricedRequests: 0, requests: 1, errors: 0, failoverSaves: 0, usageKnownRequests: 1, usageUnknownRequests: 0,
    inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, tpsCount: 0, tpsSum: 0 };
  const feed: GatewayUsageFeed = { buckets: [bucket], dayHours: {}, gatewayNames: { upstream: "Upstream" }, recentLedger: [{
    id: "gateway-entry", ts, source: "gateway", gatewayId: bucket.gatewayId, model: bucket.model, targetId: target,
    workspaceId: "project", memberId: "lead", billing: "api", estimatedCostUsd: 0.02, error: false,
    freshInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, visibleOutputTokens: 2, reasoningTokens: 0, totalTokens: 12,
  }] };
  f.runtime.registerModule({ manifest: { manifestVersion: 1, protocolMajor: 1, id: pluginId, name: "Gateway fixture", version: "1.0.0", kind: "capability" },
    activate: () => ({ methods: { "gateway.usage.feed": (_, caller) => {
      assert.equal(caller?.callerId, "vortex.core");
      return feed;
    } } }),
  });
  const query = { workspaceId: "project", groupBy: "source" };
  const online = await f.core<UnifiedUsageSummary>("usage.unified.summary", query, owner);
  assert.deepEqual([online.gatewayAvailable, online.totals.totalTokens, online.totals.estimatedCostUsd], [true, 25, 0.02]);
  assert.equal(online.nativeMeta?.filesScanned, 3);
  const cached = await f.core<UnifiedUsageNativeMeta>("usage.unified.refresh", {});
  assert.deepEqual([cached.cacheHit, cached.filesScanned], [true, 0]);
  assert.equal(JSON.parse(await readFile(join(f.privateRoot, "usage-native-cache", `${target}.json`), "utf8")).specVersion, "4");
  await f.runtime.unregister(pluginId);
  const offline = await f.core<UnifiedUsageSummary>("usage.unified.summary", query, { ...owner, callerKind: "ui" });
  assert.deepEqual([offline.gatewayAvailable, offline.totals.totalTokens, offline.totals.estimatedCostUsd], [false, 25, null]);
  assert.deepEqual(offline.rows.map(row => [row.source, row.totalTokens]), [["gateway", 12], ["account-pool", 8], ["native", 5]]);
  const accountLedger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { workspaceId: "project", accountId: "acct", limit: 1 });
  assert.equal(accountLedger.totalMatched, 1);
  const [row] = accountLedger.entries;
  assert.deepEqual([row.source, row.billing, row.accountId, row.estimatedCostUsd, row.priceSource, row.unpricedRequests],
    ["account-pool", "subscription", "acct", null, "unpriced", 1]);
  assert.equal("nativeSessionId" in row, false);
  await assert.rejects(f.core("usage.unified.ledger", { limit: 501 }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.core("usage.unified.summary", {}, { callerKind: "plugin", callerId: "unsigned" }), { code: "FORBIDDEN" });
});

test("native usage migrates legacy data as a complete set and rewrites only the changed shard", async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-usage-shards-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, "usage-native-cache.json"), dir = join(root, "usage-native-cache");
  const file = (targetId: string, name: string) => ({ targetId, path: join(root, name),
    size: 1, mtimeMs: 1, records: [{ id: name, ts: new Date().toISOString(), inputTokens: 1, outputTokens: 1 }] });
  const first = file("primary", "first"), second = file("../outside", "second");
  const oldText = JSON.stringify({ specVersion: "4", parsedFiles: [first, second] }, null, 2);
  await mkdir(dir);
  await writeFile(join(dir, "primary.json"), "{");
  await writeFile(legacy, oldText);

  const result = (targetId: string, scanned: typeof first): HarnessUsageReadResult =>
    ({ targetId, presentFiles: [scanned.path], scannedFiles: [scanned] });
  const invalidRecord = { ...second.records[0], invalid: 1n };
  let update: HarnessUsageReadResult | undefined =
    result(second.targetId, { ...second, size: 2, records: [invalidRecord] });
  const reader = { targets: async () => update ? [update.targetId] : [], read: async () => update };
  assert.equal((await new NativeUsageScanner(root, reader).refresh()).meta.cacheHit, false);
  assert.equal(await readFile(legacy, "utf8"), oldText);
  assert.equal(await readFile(join(dir, "primary.json"), "utf8"), "{");

  update = undefined;
  const scanner = new NativeUsageScanner(root, reader);
  const migrated = await scanner.refresh();
  assert.equal(migrated.meta.cacheHit, true);
  assert.deepEqual(migrated.results.map(({ targetId }) => targetId), [first.targetId, second.targetId]);
  await assert.rejects(readFile(legacy), { code: "ENOENT" });
  const hashed = (await readdir(dir)).find(name => /^_h_[0-9a-f]{24}\.json$/.test(name));
  assert.ok(hashed);
  const primaryShard = join(dir, "primary.json"), otherShard = join(dir, hashed);
  assert.equal(await readFile(otherShard, "utf8"),
    JSON.stringify({ specVersion: "4", targetId: second.targetId, parsedFiles: [second] }) + "\n");
  await utimes(otherShard, 1, 1);
  const priorMtime = (await stat(otherShard)).mtimeMs;

  update = result(first.targetId, { ...first, size: 2 });
  assert.equal((await scanner.refresh()).meta.cacheHit, false);
  assert.equal(JSON.parse(await readFile(primaryShard, "utf8")).parsedFiles[0].size, 2);
  assert.equal((await stat(otherShard)).mtimeMs, priorMtime);
  await writeFile(otherShard, "{");
  const reopened = await new NativeUsageScanner(root).refresh();
  assert.deepEqual(reopened.results.map(({ targetId }) => targetId), [first.targetId]);
});

test("native usage keeps the published shard when removing the legacy cache fails", async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-usage-unlink-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, "usage-native-cache.json"), targetId = "primary";
  const file = { targetId, path: join(root, "history.jsonl"), size: 1, mtimeMs: 1, records: [] };
  await writeFile(legacy, JSON.stringify({ specVersion: "4", parsedFiles: [file] }));
  let obstructed = false;
  const scanner = new NativeUsageScanner(root, {
    async targets() {
      if (!obstructed) {
        await rename(legacy, join(root, "original.json"));
        await mkdir(legacy);
        obstructed = true;
      }
      return [];
    },
    async read() { return undefined; },
  });
  const migrated = await scanner.refresh();
  assert.deepEqual(migrated.results[0]?.scannedFiles, [file]);
  assert.ok((await stat(legacy)).isDirectory());
  const shard = join(root, "usage-native-cache", "primary.json");
  await utimes(shard, 1, 1);
  const publishedMtime = (await stat(shard)).mtimeMs;

  assert.equal((await scanner.refresh()).meta.cacheHit, true);
  assert.equal((await stat(shard)).mtimeMs, publishedMtime);
});

test("unattributed drilldown matches unknown workspace and seat without matching path-only locations", async t => {
  const f = await setupSessions(t), now = Date.now();
  const record = (recordId: string, scope: { workspaceId?: string; workspacePath?: string; memberId?: string }) =>
    f.resources.turnUsage.record({ attribution: { recordId, targetId: f.adapter.targetId, routeMode: "native", ...scope },
      model: "fixture", messageId: recordId, startedAtMs: now, endedAtMs: now,
      usage: { source: "fixture", inputTokens: 4, outputTokens: 2 } });
  await record("unattributed", {});
  await record("path-only", { workspacePath: join(f.root, "unregistered") });
  await record("scoped", { workspaceId: "project", memberId: "lead" });
  const value = "__unattributed__", summary = await f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "workspace" });
  assert.equal(summary.rows.find(row => row.key === value)?.totalTokens, 6);
  const query = { memberId: value, identityId: value, accountId: value, externalKeyId: value };
  for (const key of ["workspaceId", "workspacePath"]) {
    const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { ...query, [key]: value });
    assert.deepEqual(ledger.entries.map(row => [row.workspaceId, row.workspacePath, row.totalTokens]), [[undefined, undefined, 6]]);
  }
});

test("usage groups by secretary and filters unattributed turns", async t => {
  const pluginId = "hikoo.gate-of-ai", f = await setupSessions(t, { pluginId }), now = new Date();
  const bucket: GatewayUsageFeedBucket = { date: dateKey(now), hour: now.getHours(), source: "gateway", gatewayId: "upstream", model: "fixture",
    secretaryId: "helper", secretaryName: " 计划秘书 ", priceSource: "unpriced", estimatedCostUsd: null,
    cacheSavedUsd: null, unpricedRequests: 1, requests: 1, errors: 0, failoverSaves: 0, usageKnownRequests: 1, usageUnknownRequests: 0,
    inputTokens: 6, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, tpsCount: 0, tpsSum: 0 };
  const feed: GatewayUsageFeed = { buckets: [bucket, { ...bucket, secretaryName: " ", inputTokens: 1, outputTokens: 1 },
    { ...bucket, secretaryId: "organizer", secretaryName: "协调秘书" }], dayHours: {}, gatewayNames: {}, recentLedger: [] };
  f.runtime.registerModule({ manifest: { id: pluginId, name: "Gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: { "gateway.usage.feed": () => feed } }) });
  await f.resources.turnUsage.record({ attribution: { recordId: "third", targetId: f.adapter.targetId, routeMode: "native" },
    model: "fixture", messageId: "third", startedAtMs: now.getTime(), endedAtMs: now.getTime(),
    usage: { source: "fixture", inputTokens: 4, outputTokens: 2 } });
  const summary = (secretaryId?: string) => f.core<UnifiedUsageSummary>("usage.unified.summary", { groupBy: "secretary", secretaryId });
  const report = await summary();
  assert.deepEqual(report.rows.map(row => [row.key, row.label, row.totalTokens]), [
    ["helper", "计划秘书", 10], ["organizer", "协调秘书", 8], ["__unattributed__", "未归因", 6],
  ]);
  assert.deepEqual(report.facets?.secretaries, [
    { secretaryId: "helper", secretaryName: "计划秘书" }, { secretaryId: "organizer", secretaryName: "协调秘书" },
  ]);
  assert.deepEqual((await summary("__unattributed__")).rows.map(row => row.key), ["__unattributed__"]);
  const { entries } = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { secretaryId: "__unattributed__" });
  assert.deepEqual(entries.map(row => row.recordId), ["third"]);
});

test("local subscription estimates use online overrides and offline references including cache savings", async t => {
  const pluginId = "hikoo.gate-of-ai", f = await setupSessions(t, { pluginId }), now = Date.now();
  const feed: GatewayUsageFeed = { buckets: [], recentLedger: [], dayHours: {}, gatewayNames: {},
    customRules: [{ id: "override", model: "GPT-5", inputPerM: 2, outputPerM: 4, cacheReadPerM: 0.5, cacheWritePerM: 2 }] };
  f.runtime.registerModule({ manifest: { id: pluginId, name: "Gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: { "gateway.usage.feed": () => feed } }) });
  await f.resources.turnUsage.record({
    attribution: { recordId: "secretary-record", secretaryId: "helper", accountId: "acct", routeMode: "account", targetId: f.adapter.targetId },
    model: "gpt-5", messageId: "turn", startedAtMs: now - 1000, endedAtMs: now,
    usage: { source: "fixture", inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 500_000 },
  });
  const query = { secretaryId: "helper", groupBy: "identity" };
  const verify = async (available: boolean, cost: number, saved: number) => {
    const report = await f.core<UnifiedUsageSummary>("usage.unified.summary", query);
    assert.deepEqual([report.gatewayAvailable, report.totals.estimatedCostUsd, report.totals.cacheSavedUsd], [available, cost, saved]);
    assert.deepEqual(report.rows.map(row => [row.billing, row.priceSource]), [["subscription", available ? "custom" : "default"]]);
    const { entries } = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { secretaryId: "helper", recordId: "secretary-record" });
    assert.deepEqual(entries.map(row => [row.estimatedCostUsd, row.cacheSavedUsd, row.billing]), [[cost, saved, "subscription"]]);
  };
  await verify(true, 1.65, 0.75);
  await f.runtime.unregister(pluginId);
  await verify(false, 1.6875, 0.5625);
});
