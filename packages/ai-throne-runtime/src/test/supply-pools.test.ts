import * as assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  assessSupplyQuota, isVortexError, nativeHarnessAccountId, unavailable, type GatewayEvaluatePoolEntriesInput, type GatewayIssueEndpointInput,
  type GatewayUpdateLeasePolicyInput, type HarnessSendOptions, type HarnessSessionOptions, type SupplyActiveBinding, type SupplyPoolResolveResult,
  type SupplyPoolsGetResult, type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { readGroup, readResource, readSessionIndex, supplyEntryFromSession, validateGateway, writeGroup, writeResource,
  type SessionRecord } from "@hikoo-core/ai-scroll-spec";
import { validateIssuedGatewayEndpoint } from "../session-helpers.js";
import { host, owner, setupSessions } from "./session-fixture.js";

const pluginId = "hikoo.gate-of-ai";
const zero = { softThresholdPercent: 0, hardThresholdPercent: 0 };
// Explicit test configuration for the enabled soft and hard thresholds.
const enabled = { softThresholdPercent: 20, hardThresholdPercent: 5 };
const member = { workspaceId: "project", memberId: "lead" };
const gw = (gatewayId: string, lockedModelId = "model-a") => ({ kind: "gateway", gatewayId, lockedModelId,
  id: `gw:${gatewayId}:${lockedModelId}`, enabled: true });

type Opened = { id: string; recordId: string; nativeSessionId: string; activeBinding: SupplyActiveBinding };

async function setupPool(t: TestContext) {
  const f = await setupSessions(t, { pluginId });
  // Reuse real files and workspace layout with a desktop adapter boundary to avoid nested Seatbelt.
  Object.assign(f.adapter, { kind: "desktop" });
  f.adapter.capabilities.supportedModelProtocols = ["openai-responses"];
  const issues: GatewayIssueEndpointInput[] = [], updates: GatewayUpdateLeasePolicyInput["updates"] = [];
  const percentages = new Map<string, number>();
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const snapshot = (gatewayId: string): UnifiedQuotaSnapshot => ({
    scope: "gateway", scopeId: gatewayId, state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(),
    windows: [{ key: "5h", resetsAt, usedPercent: 100 - (percentages.get(gatewayId) ?? 3) }],
  });
  f.runtime.registerModule({ manifest: { id: pluginId, name: "Supply gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: {
      "gateways.evaluatePoolEntries": raw => {
        const { entries, nowMs } = raw as unknown as GatewayEvaluatePoolEntriesInput;
        return { entries: entries.map(({ entryId, gatewayId, policy }) => {
          assert.ok(policy && "mode" in policy);
          const observed = snapshot(gatewayId);
          return { entryId, ...assessSupplyQuota(observed, policy, nowMs!), hasAlternativeInGroup: false,
            activeRoute: { providerId: "openai", providerName: gatewayId, snapshot: observed } };
        }) };
      },
      "gateway.issueEndpoint": raw => {
        const request = raw as unknown as GatewayIssueEndpointInput;
        issues.push(request);
        return { leaseId: `lease-${issues.length}`, endpoint: { protocol: request.protocol, apiKey: "fixture-key",
          baseUrl: `http://127.0.0.1:17632/g/${request.gatewayId}/v1`, defaultModelId: request.lockedModelId,
          models: [{ id: request.lockedModelId, contextLength: 128_000 }, { id: "model-b" }] } };
      },
      "gateway.updateLeasePolicy": raw => {
        const received = (raw as unknown as GatewayUpdateLeasePolicyInput).updates;
        updates.push(...received);
        return { updated: received.map(({ leaseId }) => leaseId), ignored: [] };
      },
      "gateway.revokeEndpoint": () => true,
    } }) });
  const provider = async (id: string, models = ["model-a"]) => writeResource(f.home, "gateway", id, {
    protocol: "openai-responses", upstreamUrl: "https://fixture.invalid/v1", authMode: "none", models: models.map(id => ({ id })),
  });
  const { targetId } = f.adapter;
  const nativeId = nativeHarnessAccountId(targetId);
  const native = { id: `acct:${nativeId}`, kind: "account", accountId: nativeId, enabled: false };
  const poolPath = join(f.home, "supply-pools", `${targetId}.json`);
  const cursorPath = join(f.privateRoot, "harness-accounts", "pool-runtime.json");
  const save = (entries: unknown[], policy?: unknown) => f.core<SupplyPoolsGetResult>("supplyPools.save", { targetId, entries, policy });
  const resolve = (scope: "member" | "human", extra = {}, caller = scope === "member" ? owner : host) =>
    f.core<SupplyPoolResolveResult>("supplyPools.resolve", { ref: { harness: "local" }, callerScope: scope, ...extra }, caller);
  const open = (extra = {}) => f.call<Opened>("sessions.open", { harness: "local", cwd: f.workspace, ...extra });
  const send = (id: string, text = "next message") => f.call("harness.send", { sessionId: id, text });
  const close = (id: string) => f.call("harness.closeSession", { sessionId: id });
  await f.confirm();
  return { ...f, targetId, native, provider, save, resolve, open, send, close, percentages, resetsAt, issues, updates, poolPath, cursorPath };
}

test("Core RPC leaves 3% usable with blank defaults, honors opt-in and refreshes live leases back to disabled", async t => {
  const f = await setupPool(t);
  await Promise.all([f.provider("first"), f.provider("second")]);
  const entries = [gw("first"), gw("second"), f.native];
  const disabledPolicy = { enabled: false, mode: "enforced", ...zero };
  assert.deepEqual((await f.core<SupplyPoolsGetResult>("supplyPools.get", { targetId: f.targetId })).pool.policy, { strategy: "priority", ...zero });
  await assert.rejects(stat(f.poolPath), { code: "ENOENT" });
  for (const policy of [undefined, { strategy: "priority", ...zero }, { softThresholdPercent: "", hardThresholdPercent: null }]) {
    assert.deepEqual((await f.save(entries, policy)).pool.policy, { strategy: "priority", ...zero });
    for (const scope of ["member", "human"] as const) {
      const result = await f.resolve(scope, { activeBinding: { entryId: gw("second").id, lastTurnAtMs: Date.now() }, advanceCursor: false });
      assert.equal(result.selectedEntry?.id, gw("second").id);
      assert.equal(result.advisory, undefined);
      assert.equal(result.poolBlocked, undefined);
    }
  }
  await assert.rejects(f.resolve("member", {}, { callerId: "untrusted", callerKind: "plugin" }), { code: "FORBIDDEN" });
  await assert.rejects(f.resolve("member", {}, host), { code: "FORBIDDEN" });
  const opened = await f.call<Opened>("sessions.openMember", { ...member, pinnedSupplyId: gw("second").id });
  const direct = await f.open({ pinnedSupplyId: gw("second").id });
  assert.deepEqual(f.issues[0].thresholdPolicy, disabledPolicy);
  assert.equal(f.issues[1].thresholdPolicy?.mode, "advisory");
  await f.send(opened.id);
  const saved = (await readSessionIndex(f.workspace, "lead"))!.records[0]["x-vortex"]!;
  assert.equal(saved.boundSupplyEntry, gw("second").id);
  assert.ok(saved.lastTurnAtMs);
  await f.save(entries, { strategy: "priority", ...enabled });
  assert.equal(f.updates.length, 2);
  const blocked = await f.resolve("member");
  assert.deepEqual(blocked.poolBlocked, { reason: "all_below_hard", unblockAt: f.resetsAt });
  assert.equal((await f.resolve("human")).advisory?.level, "hard");
  await assert.rejects(f.send(opened.id), error => {
    assert.ok(isVortexError(error));
    assert.equal(error.details?.code, "SUPPLY_POOL_BLOCKED");
    assert.deepEqual(error.details?.poolBlocked, blocked.poolBlocked);
    return true;
  });
  await f.send(direct.id);
  assert.equal(f.issues.length, 2);
  await f.save(entries, { strategy: "priority", softThresholdPercent: "", hardThresholdPercent: "" });
  assert.deepEqual(f.updates.slice(-2).map(update => update.thresholdPolicy), [disabledPolicy, { ...disabledPolicy, mode: "advisory" }]);
  assert.equal((await f.resolve("human")).advisory, undefined);
  await f.send(opened.id);
  assert.equal(f.issues.length, 2);
  f.percentages.set("first", 100);
  assert.equal((await f.resolve("member", { activeBinding: opened.activeBinding })).selectedEntry?.id, gw("second").id);
  f.percentages.set("second", 0);
  await f.send(opened.id);
  assert.equal(f.issues.at(-1)?.gatewayId, "first");
  assert.equal(f.issues.at(-1)?.thresholdPolicy?.enabled, false);
  await f.close(opened.id);
  await f.close(direct.id);
  const disk = JSON.parse(await readFile(f.poolPath, "utf8"));
  assert.deepEqual(disk.policy, { strategy: "priority", ...zero });
  assert.ok(!JSON.stringify(disk).includes("fixture-key"));
  await assert.rejects(stat(f.cursorPath), { code: "ENOENT" });
});

test("read-time migration retains old native and single-model gateway bindings after a managed account is promoted", async t => {
  const f = await setupPool(t);
  await f.provider("single");
  await f.provider("multi", ["model-a", "model-b"]);
  await writeResource(f.home, "gateway", "external", { entryKind: "external", protocol: "openai-responses", endpoint: "https://fixture.invalid/v1" });
  await writeResource(f.home, "identity", "native-old", { harness: "local", name: "Old native" });
  for (const gateway of ["single", "multi", "external"]) await writeResource(f.home, "identity", gateway, { harness: "local", name: gateway, gateway });
  await f.core("harnessAccounts.create", { id: "managed", targetId: f.targetId, label: "Managed" });
  const account = { id: "acct:managed", kind: "account", accountId: "managed", enabled: true };
  await f.save([account, { ...f.native, enabled: true }]);
  const ref = (identity: string) => ({ ref: { identity } });
  assert.equal((await f.resolve("human", ref("native-old"))).selectedEntry?.id, f.native.id);
  assert.equal((await f.resolve("human", ref("single"))).selectedEntry?.id, gw("single").id);
  assert.equal((await readResource(f.home, "identity", "single")).document.supply, undefined);
  await assert.rejects(f.resolve("human", ref("multi")), { details: { code: "GATEWAY_LOCKED_MODEL_REQUIRED", gatewayId: "multi" } });
  const directory = await f.core<SupplyPoolsGetResult>("supplyPools.get", { targetId: f.targetId });
  assert.deepEqual(directory.diagnostics, [{ identityId: "multi", gatewayId: "multi", code: "GATEWAY_LOCKED_MODEL_REQUIRED" }]);
  assert.ok(directory.pool.entries.some(entry => entry.id === gw("single").id && entry.enabled === false));
  assert.ok(directory.pool.entries.every(entry => entry.kind !== "gateway" || entry.gatewayId !== "external"));
  await assert.rejects(f.save([gw("external"), f.native]),
    { details: { code: "GATEWAY_NOT_MANAGED", entryId: gw("external").id, targetId: f.targetId } });
  const nativeOpen = await f.call<Opened>("sessions.open", { identity: "native-old", cwd: f.workspace });
  assert.equal(nativeOpen.activeBinding.entryId, f.native.id);
  const gatewayOpen = await f.call<Opened>("sessions.open", { identity: "single", cwd: f.workspace });
  assert.equal(gatewayOpen.activeBinding.entryId, gw("single").id);
  assert.equal(f.adapter.opened.at(-1)?.model, "model-a");
  assert.deepEqual(f.adapter.opened.at(-1)?.modelEndpoint?.models, [{ id: "model-a", contextLength: 128_000 }]);
  assert.equal(f.issues.at(-1)?.sessionAffinityKey, gatewayOpen.recordId);
  await f.close(gatewayOpen.id);
  const resumed = await f.call<Opened>("sessions.resume", { recordId: gatewayOpen.recordId });
  assert.equal(resumed.nativeSessionId, gatewayOpen.nativeSessionId);
  assert.equal(f.issues.at(-1)?.sessionAffinityKey, gatewayOpen.recordId);
  const old = (await readResource(f.home, "identity", "single")).document;
  await f.core("identities.save", { id: "single", expectedDocument: old, document: { ...old, name: "Edited" } });
  const saved = (await readResource(f.home, "identity", "single")).document;
  assert.equal(saved.gateway, undefined);
  assert.deepEqual(saved.supply, { mode: "locked-whitelist", whitelist: [gw("single").id] });
  assert.ok(JSON.parse(await readFile(f.poolPath, "utf8")).entries.some((entry: { id: string; enabled: boolean }) =>
    entry.id === gw("single").id && entry.enabled === false));
  await f.close(resumed.id);
  await f.close(nativeOpen.id);
});

test("second document conflict restores the prior pool and an idempotent retry commits a disabled entry once", async t => {
  const f = await setupPool(t);
  await f.provider("new-source");
  await writeResource(f.home, "identity", "owned", { harness: "local", name: "Owned" });
  const before = (await readResource(f.home, "identity", "owned")).document;
  const entry = gw("new-source");
  const add = (expectedDocument: Record<string, unknown>) => f.core("supplyPools.addEntryFromIdentity", { identityId: "owned", entry, expectedDocument });
  await assert.rejects(add({ ...before, name: "stale" }), { code: "CONFLICT", details: { code: "MERGE_STATE_CHANGED" } });
  await assert.rejects(stat(f.poolPath), { code: "ENOENT" });
  assert.deepEqual((await readResource(f.home, "identity", "owned")).document, before);
  await f.save([f.native]);
  const base = await readFile(f.poolPath, "utf8");
  await assert.rejects(add({ ...before, name: "stale" }), { code: "CONFLICT" });
  assert.equal(await readFile(f.poolPath, "utf8"), base);
  await add(before);
  await add((await readResource(f.home, "identity", "owned")).document);
  const disk = JSON.parse(await readFile(f.poolPath, "utf8"));
  assert.equal(disk.entries.filter((row: { id: string }) => row.id === entry.id).length, 1);
  assert.equal(disk.entries.find((row: { id: string }) => row.id === entry.id).enabled, false);
  assert.ok((await f.resolve("human", { ref: { identity: "owned" } })).candidates.some(candidate => candidate.entry.id === entry.id));
  assert.equal((await f.resolve("human", { ref: { identity: "owned" }, pinnedSupplyId: entry.id })).selectedEntry?.id, entry.id);
  await f.core("supplyPools.resetIdentityOverrides", { identityId: "owned" });
  assert.deepEqual((await readResource(f.home, "identity", "owned")).document.supply, { mode: "follow-base" });
});

test("Core rejects invalid threshold writes and normalizes a hand-edited stored pool on its next read", async t => {
  const f = await setupPool(t);
  await f.save([f.native]);
  f.resources.enableCatalogWatch();
  const read = () => f.core<SupplyPoolsGetResult>("supplyPools.get", { targetId: f.targetId });
  const { pool } = await read();
  for (const [softThresholdPercent, hardThresholdPercent] of [[4, 5], [0, 1], [NaN, 0], [Infinity, 0],
    [-1, 0], [101, 0], [100, -1], ["4", 0]]) {
    await assert.rejects(f.save([f.native], { softThresholdPercent, hardThresholdPercent }), { code: "INVALID_ARGUMENT" });
  }
  await writeFile(f.poolPath, JSON.stringify({ ...pool, policy: { strategy: "priority", softThresholdPercent: 31, hardThresholdPercent: 8 } }));
  assert.equal((await read()).pool.policy.hardThresholdPercent, 8);
  await writeFile(f.poolPath, JSON.stringify({ ...pool, policy: { strategy: "priority", softThresholdPercent: null } }));
  assert.deepEqual((await read()).pool.policy, { strategy: "priority", ...zero });
});

test("member Responses hard line starts a fresh chain with full history while an advisory rebind rolls back on launch failure", async t => {
  const f = await setupPool(t);
  await Promise.all([f.provider("first"), f.provider("second")]);
  await f.save([gw("first"), gw("second"), f.native], { strategy: "priority", ...enabled });
  f.percentages.set("first", 100);
  f.percentages.set("second", 100);
  const initial = await f.call<Opened>("sessions.openMember", member);
  const advisory = await f.open();
  await f.send(initial.id, "start the Responses chain");
  const messages = Array.from({ length: 115 }, (_, index) => ({ id: `turn-${index}`, role: "user" as const,
    parts: [{ type: "text" as const, text: `history message ${index}: ${"x".repeat(100)}` }] }));
  f.adapter.historyRows = messages;
  let sent = "", failNext = true;
  const open = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    if (failNext && options.modelEndpoint?.baseUrl.includes("/second/")) throw unavailable("fixture launch rejected");
    const session = await open(options), send = session.send.bind(session);
    session.send = (text: string, options?: HarnessSendOptions) => { sent = text; return send(text, options); };
    return session;
  });
  f.percentages.set("first", 3);
  await f.call("sessions.rebindSupply", { sessionId: advisory.id, pinnedSupplyId: gw("second").id });
  await assert.rejects(f.send(advisory.id), { code: "UNAVAILABLE" });
  assert.equal((await f.call<{ activeBinding: SupplyActiveBinding }>("harness.status", { sessionId: advisory.id })).activeBinding.entryId, gw("first").id);
  assert.equal((await f.records.find(advisory.recordId, owner))["x-vortex"]?.pendingPinnedSupplyId, gw("second").id);
  assert.equal((await f.records.find(advisory.recordId, owner))["x-vortex"]?.lastTurnAtMs, undefined);
  failNext = false;
  await f.send(initial.id, "continue here");
  assert.equal(f.adapter.opened.at(-1)?.nativeSessionId, undefined);
  assert.equal(f.adapter.opened.at(-1)?.action, "new");
  assert.match(sent, /完整对话[\s\S]*history message 0:[\s\S]*history message 114:[\s\S]*continue here/);
  const index = (await readSessionIndex(f.workspace, "lead"))!;
  assert.notEqual(index.current, initial.recordId);
  const next = index.records.find(row => row.id === index.current)!;
  assert.equal(next["x-vortex"]?.boundSupplyEntry, gw("second").id);
  assert.equal(next["x-vortex"]?.bindingEpoch, 1);
  assert.equal(f.issues.at(-1)?.sessionAffinityKey, next.id);
  await f.send(advisory.id);
  const changed = await f.call<{ activeBinding: SupplyActiveBinding }>("harness.status", { sessionId: advisory.id });
  assert.equal(changed.activeBinding.entryId, gw("second").id);
  assert.equal((await f.records.find(changed.activeBinding.sessionRecordId!, owner))["x-vortex"]?.pendingPinnedSupplyId, undefined);
  await f.close(initial.id);
  await f.close(advisory.id);
});

test("concurrent round-robin opens serialize the cursor and previews never advance it", async t => {
  const f = await setupPool(t);
  await Promise.all([f.provider("first"), f.provider("second")]);
  await f.save([gw("first"), gw("second"), f.native], { strategy: "session-round-robin" });
  let enter!: () => void, release!: () => void;
  const opening = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const adapterOpen = f.adapter.openSession.bind(f.adapter);
  let opens = 0;
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    if (++opens === 1) { enter(); await hold; throw unavailable("fixture first launch rejected"); }
    return adapterOpen(options);
  });
  const first = assert.rejects(f.open(), { code: "UNAVAILABLE" });
  await opening;
  const second = f.open();
  try {
    assert.equal((await f.resolve("human")).selectedEntry?.id, gw("first").id);
    assert.equal(opens, 1);
    await assert.rejects(stat(f.cursorPath), { code: "ENOENT" });
  } finally { release(); }
  await first;
  const registered = await second;
  assert.equal(registered.activeBinding.entryId, gw("first").id);
  const third = await f.open();
  assert.equal(third.activeBinding.entryId, gw("second").id);
  assert.deepEqual(JSON.parse(await readFile(f.cursorPath, "utf8")), { rrCursors: { [f.targetId]: 2 } });
  await f.close(registered.id);
  await f.close(third.id);
});

test("a seeded member turn sees its durable binding while the prior record remains current until acceptance", async t => {
  const f = await setupPool(t);
  await f.provider("handoff");
  await f.save([gw("handoff"), f.native]);
  const previous = await f.call<Opened>("sessions.openMember", member);
  await f.close(previous.id);
  const adapterOpen = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    const session = await adapterOpen(options), send = session.send.bind(session);
    session.send = async (text, options) => {
      const index = (await readSessionIndex(f.workspace, "lead"))!;
      assert.equal(index.current, previous.recordId);
      const staged = index.records.find(record => record.id === f.issues.at(-1)!.sessionAffinityKey)!;
      assert.equal(staged["x-vortex"]?.boundSupplyEntry, gw("handoff").id);
      assert.equal(staged["x-vortex"]?.lastTurnAtMs, undefined);
      return send(text, options);
    };
    return session;
  });
  const next = await f.call<Opened>("sessions.openMember", { ...member, handoff: { previousRecordId: previous.recordId, prompt: "Continue the work." } });
  const index = (await readSessionIndex(f.workspace, "lead"))!;
  assert.equal(index.current, next.recordId);
  assert.ok(index.records.at(-1)?.["x-vortex"]?.lastTurnAtMs);
  await f.close(next.id);
});

test("single-model endpoint validation never expands a group and old session routes have deterministic supply IDs", () => {
  const routes = [{ gatewayId: "provider" }];
  const group = validateGateway("group", { specVersion: "1", entryKind: "group", virtualModels: [{ id: "model-a", routes }, { id: "model-b", routes }] });
  const endpoint = { protocol: "openai-responses", baseUrl: "http://127.0.0.1:17632/g/group/v1", apiKey: "fixture-key",
    defaultModelId: "model-a", models: [{ id: "model-a", contextLength: 8000 }] };
  assert.deepEqual(validateIssuedGatewayEndpoint(group, endpoint, "openai-responses", "model-a").models, endpoint.models);
  assert.throws(() => validateIssuedGatewayEndpoint(group, { ...endpoint, defaultModelId: "model-b" }, "openai-responses", "model-a"),
    { details: { code: "GATEWAY_ENDPOINT_INVALID", gatewayId: "group", lockedModelId: "model-a" } });
  for (const [route, other, expected] of [
    [{ mode: "native" }, {}, "acct:native-fake-cli"], [{ mode: "account", accountId: "paid" }, {}, "acct:paid"],
    [{ mode: "account-pool" }, { resolvedAccountId: "fallback" }, "acct:fallback"],
    [{ mode: "gateway", gatewayId: "provider" }, { effectiveModel: "model-a" }, "gw:provider:model-a"],
    [{ mode: "gateway", gatewayId: "provider" }, {}, undefined],
  ] as const) {
    const record: SessionRecord = { id: "record", targetId: "fake-cli", harnessId: "local", harnessDir: "/fixture", nativeSessionId: "native",
      createdAt: "2026-12-30T12:00:00.000Z", "x-vortex": { route, ...other } };
    assert.equal(supplyEntryFromSession(record), expected);
  }
});
