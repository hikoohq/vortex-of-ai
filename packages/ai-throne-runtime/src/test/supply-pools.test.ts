import * as assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  assessSupplyQuota, isVortexError, nativeHarnessAccountId, unavailable, type GatewayEvaluatePoolEntriesInput, type GatewayIssueEndpointInput,
  type GatewayUpdateLeasePolicyInput, type HarnessAccountsListResult, type HarnessHistoryResult, type HarnessQuotaUpdate,
  type HarnessSendOptions, type HarnessSessionOptions, type QuotaGetResult, type SupplyActiveBinding, type SupplyPoolResolveResult,
  type SupplyPoolsGetResult, type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { configDigest, readGroup, readResource, readSessionIndex, supplyEntryFromSession, validateGateway, writeGroup, writeResource,
  type SessionRecord } from "@hikoo-core/ai-scroll-spec";
import { validateIssuedGatewayEndpoint } from "../session-helpers.js";
import { reserveGatewayProfile } from "@hikoo-core/ai-tide-core/adapter";
import { CatalogCache } from "../catalog-cache.js";
import { SessionRecords } from "../session-records.js";
import { host, owner, setupSessions } from "./session-fixture.js";

const pluginId = "hikoo.gate-of-ai";
const zero = { softThresholdPercent: 0, hardThresholdPercent: 0 };
// Explicit test configuration for the enabled soft and hard thresholds.
const enabled = { softThresholdPercent: 20, hardThresholdPercent: 5 };
const member = { workspaceId: "project", memberId: "lead" };
const gw = (gatewayId: string, lockedModelId = "model-a") => ({ kind: "gateway", gatewayId, lockedModelId,
  id: `gw:${gatewayId}:${lockedModelId}`, enabled: true });

type Opened = { id: string; recordId: string; nativeSessionId: string; activeBinding: SupplyActiveBinding };

async function setupPool(t: TestContext, { evaluate = true, target }: { evaluate?: boolean; target?: string } = {}) {
  const f = await setupSessions(t, { pluginId }, undefined, target);
  // Reuse real files and workspace layout with a desktop adapter boundary to avoid nested Seatbelt.
  Object.assign(f.adapter, { kind: "desktop" });
  f.adapter.capabilities.supportedModelProtocols = ["openai-responses"];
  const issues: GatewayIssueEndpointInput[] = [], updates: GatewayUpdateLeasePolicyInput["updates"] = [];
  const percentages = new Map<string, number>();
  const observations = new Map<string, UnifiedQuotaSnapshot>();
  const activeProviders = new Map<string, string>();
  const evaluations: GatewayEvaluatePoolEntriesInput[] = [];
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const snapshot = (gatewayId: string): UnifiedQuotaSnapshot => observations.get(gatewayId) ?? ({
    scope: "gateway", scopeId: gatewayId, state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(),
    windows: [{ key: "5h", resetsAt, usedPercent: 100 - (percentages.get(gatewayId) ?? 3) }],
  });
  f.runtime.registerModule({ manifest: { id: pluginId, name: "Supply gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: {
      ...(evaluate && { "gateways.evaluatePoolEntries": (raw: Record<string, unknown>) => {
        const { entries, nowMs } = raw as unknown as GatewayEvaluatePoolEntriesInput;
        evaluations.push({ entries, nowMs });
        return { entries: entries.map(({ entryId, gatewayId, policy }) => {
          assert.ok(policy && "mode" in policy);
          const observed = snapshot(gatewayId);
          return { entryId, ...assessSupplyQuota(observed, policy, nowMs!), hasAlternativeInGroup: false,
            activeRoute: { providerId: activeProviders.get(gatewayId) ?? "openai", providerName: gatewayId, snapshot: observed } };
        }) };
      } }),
      "gateway.issueEndpoint": raw => {
        const request = raw as unknown as GatewayIssueEndpointInput;
        issues.push(request);
        return { leaseId: `lease-${issues.length}`, endpoint: { protocol: request.protocol, apiKey: "fixture-key",
          baseUrl: `http://127.0.0.1:17632/g/${request.gatewayId}/v1`,
          ...(request.lockedModelId && { defaultModelId: request.lockedModelId,
            models: [{ id: request.lockedModelId, contextLength: 128_000 }, { id: "model-b" }] }) } };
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
  return { ...f, targetId, native, provider, save, resolve, open, send, close, percentages, observations, activeProviders,
    evaluations, resetsAt, issues, updates, poolPath, cursorPath };
}

const managedEntry = (accountId: string) => ({ kind: "account", accountId, id: `acct:${accountId}`, enabled: true });

test("an Amp record without a first turn resumes only for its owner and binds on send", async t => {
  const f = await setupPool(t, { target: "amp-cli" });
  await f.save([{ ...f.native, enabled: true }]);
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => ({ ...await open(options), nativeSessionId: null,
    status: async () => ({ state: "idle", nativeSessionId: null }) });
  const first = await f.open(), recordId = first.recordId;
  await f.close(first.id);
  assert.equal((await f.records.find(recordId, owner)).nativeSessionId, "");
  await assert.rejects(f.call("sessions.resume", { recordId }, { ...owner, callerId: "other.plugin" }), { code: "NOT_FOUND" });
  const resumed = await f.call<Opened>("sessions.resume", { recordId });
  assert.deepEqual([resumed.recordId, f.adapter.opened.at(-1)?.action], [recordId, "new"]);
  await f.send(resumed.id);
  assert.ok((await f.records.find(recordId, owner)).nativeSessionId);
  await f.close(resumed.id);
});

test("a new subscription for a derived identity stays out of the unsaved base pool selection", async t => {
  const f = await setupPool(t), entry = managedEntry("private"), base = { specVersion: "1", harness: "local" };
  await f.core("harnessAccounts.update", { accountId: f.native.accountId, enabled: false });
  await writeResource(f.home, "identity", "owner", { ...base, supply: { mode: "follow-base" } });
  await f.core("harnessAccounts.create", { id: entry.accountId, targetId: f.targetId, label: "Private", enabled: false });
  await f.core("harnessAccounts.auth.status", { accountId: entry.accountId, refresh: true });
  await f.core("supplyPools.addEntryFromIdentity", { targetId: f.targetId, entry });
  for (const ref of [{ harness: "local" }, { identity: "owner" }])
    assert.equal((await f.resolve("human", { ref })).selectedEntry, undefined);
  await f.core("identities.save", { id: "owner", document: { ...base, supply: { mode: "follow-base", overrides: { [entry.id]: "on" } } } });
  assert.equal((await f.call<Opened>("sessions.open", { identity: "owner", cwd: f.workspace })).activeBinding.entryId, entry.id);
});

test("deleting a forced-off account no longer prevents a rename", async t => {
  const f = await setupPool(t), entry = managedEntry("retired");
  await f.core("harnessAccounts.create", { id: entry.accountId, targetId: f.targetId, label: "Retired" });
  const supply = { mode: "follow-base", overrides: { [entry.id]: "off", [f.native.id]: "on" },
    orderOverride: [entry.id, f.native.id], entryThresholdsOverride: { [entry.id]: enabled } };
  const document = { specVersion: "1", harness: "local", supply };
  await f.core("identities.save", { id: "owner", create: true, document });
  await f.core("harnessAccounts.remove", { accountId: entry.accountId });
  await f.core("identities.save", { id: "owner", document: { ...document, name: "Renamed" } });
  const saved = (await readResource(f.home, "identity", "owner")).document;
  assert.equal(saved.name, "Renamed");
  assert.deepEqual(saved.supply, { mode: "follow-base", overrides: { [f.native.id]: "on" }, orderOverride: [f.native.id] });
  await assert.rejects(f.core("identities.save", { id: "owner", document: { ...document,
    supply: { mode: "follow-base", overrides: { [entry.id]: "on" } } } }), { code: "INVALID_ARGUMENT" });
});

test("locking one model repairs a legacy multi-model gateway without a base entry", async t => {
  const f = await setupPool(t);
  await f.provider("multi", ["model-a", "model-b"]);
  await writeResource(f.home, "identity", "old", { harness: "local", gateway: "multi" });
  const save = (model: string) => f.core("identities.save", { id: "old", document: { specVersion: "1", harness: "local",
    supply: { mode: "locked-whitelist", whitelist: [gw("multi", model).id] } } });
  await assert.rejects(save("wrong"), { code: "FAILED_PRECONDITION",
    details: { code: "GATEWAY_LOCKED_MODEL_REQUIRED", entryId: "gw:multi:wrong", targetId: f.targetId } });
  await save("model-b");
  const entry = gw("multi", "model-b");
  assert.equal((await f.resolve("human", { ref: { identity: "old" } })).selectedEntry?.id, entry.id);
  assert.deepEqual(JSON.parse(await readFile(f.poolPath, "utf8")).entries.at(-1), { ...entry, enabled: false });

  const account = managedEntry("private"), locked = gw("multi", "model-a");
  await writeResource(f.home, "identity", "mixed", { harness: "local", gateway: "multi" });
  await f.core("harnessAccounts.create", { id: account.accountId, targetId: f.targetId, label: "Private", enabled: false });
  await f.core("supplyPools.addEntryFromIdentity", { targetId: f.targetId, entry: account });
  const supply = { mode: "locked-whitelist", whitelist: [locked.id, account.id] };
  await f.core("identities.save", { id: "mixed", document: { specVersion: "1", harness: "local", supply } });
  assert.deepEqual((await readResource(f.home, "identity", "mixed")).document.supply, supply);
  assert.deepEqual(JSON.parse(await readFile(f.poolPath, "utf8")).entries.at(-1), { ...locked, enabled: false });
});

test("M01 pure supply save materializes a legacy gateway absent from the base pool", async t => {
  const f = await setupPool(t);
  for (const keepGateway of [false, true]) {
    const gateway = keepGateway ? "kept-gateway" : "cleared-gateway";
    await f.provider(gateway);
    await writeResource(f.home, "identity", gateway, { harness: "local", gateway });
    await f.save([f.native]);
    const old = (await readResource(f.home, "identity", gateway)).document;
    const entry = gw(gateway);
    const supply = { mode: "locked-whitelist", whitelist: [entry.id] };
    await f.core("identities.save", { id: gateway, expectedDocument: old, document: { specVersion: "1", harness: "local", supply,
      ...(keepGateway && { gateway }) } });
    const decision = await f.resolve("human", { ref: { identity: gateway } });
    assert.equal(decision.selectedEntry?.id, entry.id);
    const pool = JSON.parse(await readFile(f.poolPath, "utf8"));
    assert.deepEqual(pool.entries.at(-1), { ...entry, enabled: false });
    assert.equal((await readResource(f.home, "identity", gateway)).document.gateway, undefined);
  }
});

test("M01 pure supply second-write conflict restores the on-disk pool", async t => {
  const f = await setupPool(t);
  await f.provider("old-gateway");
  await writeResource(f.home, "identity", "legacy", { harness: "local", gateway: "old-gateway" });
  await f.save([f.native]);
  const old = (await readResource(f.home, "identity", "legacy")).document;
  const base = await readFile(f.poolPath, "utf8");
  const concurrent = { ...old, name: "Edit after staging the pool" };
  const invalidate = CatalogCache.prototype.invalidate;
  let edited = false;
  t.mock.method(CatalogCache.prototype, "invalidate", function (this: CatalogCache, kind?: string, targetId?: string) {
    invalidate.call(this, kind, targetId);
    if (kind === "supply-pools" && targetId === f.targetId && !edited) {
      edited = true;
      writeFileSync(join(f.home, "identities", "legacy.json"), JSON.stringify(concurrent));
    }
  });
  await assert.rejects(f.core("identities.save", { id: "legacy", expectedDocument: old, document: { specVersion: "1", harness: "local",
    supply: { mode: "locked-whitelist", whitelist: [gw("old-gateway").id] } } }), { code: "CONFLICT" });
  assert.equal(edited, true);
  assert.equal(await readFile(f.poolPath, "utf8"), base);
  assert.deepEqual((await readResource(f.home, "identity", "legacy")).document, concurrent);
});

test("M02 a real turn 429 preserves the quota deadline and the same session recovers after it", async t => {
  const f = await setupPool(t);
  await f.provider("only");
  await f.save([gw("only"), f.native]);
  f.percentages.set("only", 98);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const checkedAt = new Date(now).toISOString(), resetsAt = new Date(now + 10_000).toISOString();
  const open = f.adapter.openSession.bind(f.adapter);
  let sends = 0;
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    const session = await open(options);
    const send = session.send.bind(session);
    session.send = async (text, options) => {
      if (++sends === 1) {
        f.observations.set("only", { scope: "gateway", scopeId: "only", state: "exhausted", source: "runtime-error", checkedAt, resetsAt });
        throw unavailable("HTTP 429", { status: 429 });
      }
      return send(text, options);
    };
    return session;
  });
  const session = await f.open();
  await assert.rejects(f.send(session.id), /HTTP 429/);
  await assert.rejects(f.send(session.id), error => {
    assert.ok(isVortexError(error));
    assert.deepEqual(error.details?.poolBlocked, { reason: "no_available_supply", unblockAt: resetsAt });
    return true;
  });
  assert.equal(sends, 1);
  now += 10_001;
  await f.send(session.id);
  assert.equal(sends, 2);
  assert.equal(f.issues.length, 1);
  assert.ok((await f.records.find(session.recordId, owner))["x-vortex"]?.lastTurnAtMs);
  await f.close(session.id);
});

test("Spark exhaustion does not block an unspecified model with shared Codex quota", async t => {
  const f = await setupPool(t), account = managedEntry("codex");
  await f.core("harnessAccounts.create", { id: account.accountId, targetId: f.targetId, label: "Codex" });
  let usedPercent = 20;
  Object.assign(f.adapter, { resolveModelQuotaBuckets: () => ["spark"],
    readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({ state: "exhausted", source: "adapter-query",
      checkedAt: new Date().toISOString(), windows: [{ key: "5h", usedPercent }, { key: "5h", bucket: "spark", usedPercent: 100 }] }) });
  const refresh = () => f.core("quota.refresh", { scope: "account", scopeId: account.accountId });
  await refresh();
  await f.save([account, f.native]);
  assert.equal((await f.resolve("human")).selectedEntry?.id, account.id);
  await writeResource(f.home, "identity", "spark", { harness: "local", model: "gpt-5.3-codex-spark", supply: { mode: "follow-base" } });
  assert.ok((await f.resolve("human", { ref: { identity: "spark" } })).poolBlocked);
  usedPercent = 100;
  await refresh();
  assert.ok((await f.resolve("human")).poolBlocked);
});

test("M03 persisted mixed account windows unblock at the last enforced deadline", async t => {
  const f = await setupPool(t);
  const entry = managedEntry("mixed-windows");
  await f.core("harnessAccounts.create", { id: entry.accountId, targetId: f.targetId, label: "Mixed windows" });
  const now = Date.now(), first = new Date(now + 3_600_000).toISOString(), last = new Date(now + 4 * 3_600_000).toISOString();
  Object.assign(f.adapter, { readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({ state: "exhausted",
    source: "adapter-query", checkedAt: new Date(now).toISOString(), windows: [
      { key: "5h", usedPercent: 100, resetsAt: first }, { key: "7d", usedPercent: 97, resetsAt: last },
    ] }) });
  const quota = await f.core<QuotaGetResult>("quota.refresh", { scope: "account", scopeId: entry.accountId });
  assert.equal(quota.snapshot?.windows?.length, 2);
  await f.save([entry, f.native], { strategy: "priority", ...enabled });
  assert.deepEqual((await f.resolve("member")).poolBlocked, { reason: "no_available_supply", unblockAt: last });
  assert.deepEqual((await f.resolve("human")).poolBlocked, { reason: "no_available_supply", unblockAt: first });
  await f.save([entry, f.native], { strategy: "priority", ...enabled, hardThresholdPercent: 0 });
  assert.deepEqual((await f.resolve("member")).poolBlocked, { reason: "no_available_supply", unblockAt: first });
  await f.save([entry, f.native], { strategy: "priority", ...zero });
  assert.deepEqual((await f.resolve("member")).poolBlocked, { reason: "no_available_supply", unblockAt: first });
});

test("M04 Harness opens and resumes managed history through its on-disk profile", async t => {
  const f = await setupPool(t);
  const account = managedEntry("managed-history");
  const profile = join(f.home, "runtime", "account-profiles", f.targetId, "local", account.accountId);
  await f.core("harnessAccounts.create", { id: account.accountId, targetId: f.targetId, label: "History" });
  assert.equal((await f.core<{ state: string }>("harnessAccounts.auth.status", { accountId: account.accountId, refresh: true })).state, "logged-in");
  await f.provider("successor");
  await f.save([account, gw("successor"), f.native]);
  const location = f.adapter.resolveLocation.bind(f.adapter);
  t.mock.method(f.adapter, "resolveLocation", async (options: Parameters<typeof location>[0]) => {
    const resolved = await location(options);
    return options.harnessDir ? { ...resolved, environment: { configDir: options.harnessDir } } : resolved;
  });
  const message = { id: "managed-first", role: "user" as const, parts: [{ type: "text" as const, text: "remember the managed history" }] };
  t.mock.method(f.adapter, "readHistory", async ({ environment }: Parameters<typeof f.adapter.readHistory>[0]): Promise<HarnessHistoryResult> => ({
    messages: [JSON.parse(await readFile(join(environment!.configDir!, "history.json"), "utf8"))], truncated: false,
  }));
  const session = await f.open();
  assert.equal((await f.records.find(session.recordId, owner)).harnessDir, profile);
  await writeFile(join(profile, "history.json"), JSON.stringify(message));
  await f.close(session.id);
  const offline = await f.call<HarnessHistoryResult>("sessions.history", { recordId: session.recordId });
  assert.deepEqual(offline.messages, [message]);
  let sent = "";
  const open = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    const next = await open(options);
    const send = next.send.bind(next);
    next.send = (text, options) => { sent = text; return send(text, options); };
    return next;
  });
  const next = await f.call<Opened>("sessions.resume", { recordId: session.recordId, pinnedSupplyId: gw("successor").id });
  assert.notEqual(next.recordId, session.recordId);
  await f.send(next.id, "continue");
  assert.match(sent, /remember the managed history[\s\S]*continue/);
  await f.close(next.id);
});

test("M05 a same-ID legacy managed login cannot hide native or open its desktop app", async t => {
  const f = await setupPool(t);
  const registry = join(f.privateRoot, "harness-accounts", "registry.json");
  const managedDir = join(f.privateRoot, "harness-accounts", f.targetId, f.native.accountId);
  await mkdir(managedDir, { recursive: true });
  const time = new Date().toISOString();
  await writeFile(registry, JSON.stringify([{ id: f.native.accountId, targetId: f.targetId, label: "Legacy managed login",
    createdAt: time, updatedAt: time, lastAuthState: "logged-out" }]));
  await f.save([{ ...f.native, enabled: true }]);
  await writeResource(f.home, "identity", "native-identity", { harness: "local" });
  await writeResource(f.home, "identity", "managed-identity", { harness: "local", accountId: f.native.accountId });
  const native = await f.call<Opened>("sessions.open", { identity: "native-identity", cwd: f.workspace });
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, f.adapter.nativeDir);
  assert.equal(JSON.parse(await readFile(registry, "utf8"))[0].lastAuthState, "logged-out");
  await f.close(native.id);
  await f.core("harnessAccounts.auth.status", { accountId: f.native.accountId, refresh: true });
  const managed = await f.call<Opened>("sessions.open", { identity: "managed-identity", cwd: f.workspace }, host);
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, managedDir);
  const openDesktop = t.mock.fn(async () => ({ opened: true }));
  Object.assign(f.adapter.capabilities, { openDesktop: true });
  Object.assign(f.adapter, { openDesktop });
  for (const sessionId of [undefined, managed.id]) {
    await assert.rejects(f.core("locations.openDesktop", { identity: "managed-identity", cwd: f.workspace, ...(sessionId && { sessionId }) }),
      { code: "FAILED_PRECONDITION", details: { code: "IDENTITY_DESKTOP_UNSUPPORTED" } });
  }
  assert.equal(openDesktop.mock.callCount(), 0);
  await f.call("harness.closeSession", { sessionId: managed.id }, host);
});

test("removing a disabled managed account leaves the saved base pool editable", async t => {
  const f = await setupPool(t), account = managedEntry("retired");
  await f.core("harnessAccounts.create", { id: account.accountId, targetId: f.targetId, label: "Retired" });
  await f.save([{ ...account, enabled: false }, f.native]);
  await f.core("harnessAccounts.remove", { accountId: account.accountId });
  const saved = JSON.parse(await readFile(f.poolPath, "utf8"));
  assert.deepEqual(saved.entries, [f.native]);
  await writeFile(f.poolPath, JSON.stringify({ ...saved, entries: [...saved.entries, account] }));
  const { pool } = await f.core<SupplyPoolsGetResult>("supplyPools.get", { targetId: f.targetId });
  assert.deepEqual(pool.entries, [f.native]);
  await f.save(pool.entries.map(row => ({ ...row, enabled: true })));
  assert.deepEqual(JSON.parse(await readFile(f.poolPath, "utf8")).entries.map((r: { id: string }) => r.id), [f.native.id]);
  await assert.rejects(f.save([managedEntry("unknown")]),
    { details: { code: "ACCOUNT_NOT_FOUND", entryId: "acct:unknown", targetId: f.targetId } });
});

test("a new base session uses the previewed primary account before the pool is saved", async t => {
  const f = await setupPool(t), entry = managedEntry("preferred");
  await f.core("harnessAccounts.create", { id: entry.accountId, targetId: f.targetId, label: "Preferred" });
  await f.core("harnessAccounts.auth.status", { accountId: entry.accountId, refresh: true });
  await f.core("harnessAccounts.setPrimary", { accountId: entry.accountId });
  assert.equal((await f.resolve("human")).selectedEntry?.id, entry.id);
  const opened = await f.open();
  assert.equal((await f.records.find(opened.recordId, owner))["x-vortex"]?.resolvedAccountId, entry.accountId);
  await f.close(opened.id);
  await assert.rejects(stat(f.poolPath), { code: "ENOENT" });
});

test("M06 migrated whitelist and force-on bindings protect a managed account from deletion", async t => {
  const f = await setupPool(t);
  const account = managedEntry("protected-account");
  await f.core("harnessAccounts.create", { id: account.accountId, targetId: f.targetId, label: "Protected" });
  await f.save([account, f.native]);
  await writeResource(f.home, "identity", "protected", { harness: "local", accountId: account.accountId });
  const usedBy = async () => (await f.core<HarnessAccountsListResult>("harnessAccounts.list", { targetId: f.targetId })).accounts
    .find(row => row.id === account.accountId)!.usedBy;
  const before = await usedBy();
  assert.equal(before.length, 1);
  const remove = () => f.core("harnessAccounts.remove", { accountId: account.accountId });
  const rejectsRemoval = () => assert.rejects(remove(), { details: { code: "ACCOUNT_IN_USE", accountId: account.accountId, usedBy: before } });
  await rejectsRemoval();
  for (const supply of [{ mode: "locked-whitelist", whitelist: [account.id] }, { mode: "follow-base", overrides: { [account.id]: "on" } }]) {
    await f.core("identities.save", { id: "protected", document: { specVersion: "1", harness: "local", supply } });
    assert.equal((await readResource(f.home, "identity", "protected")).document.accountId, undefined);
    assert.deepEqual(await usedBy(), before);
    await rejectsRemoval();
  }
});

test("M07 automatic allocation retries a native logout and probes a recovered native login", async t => {
  const f = await setupPool(t);
  await f.provider("fallback");
  await f.save([{ ...f.native, enabled: true }, gw("fallback")]);
  f.adapter.login = "logged-out";
  const fallback = await f.open();
  assert.equal(fallback.activeBinding.entryId, gw("fallback").id);
  await f.close(fallback.id);
  const status = () => f.core<{ state: string }>("harnessAccounts.auth.status", { accountId: f.native.accountId });
  assert.equal((await status()).state, "logged-out");
  await assert.rejects(f.open({ pinnedSupplyId: f.native.id }), { code: "FAILED_PRECONDITION" });
  assert.equal(f.issues.length, 1);
  f.adapter.login = "logged-in";
  const restored = await f.open();
  assert.equal(restored.activeBinding.entryId, f.native.id);
  assert.equal((await status()).state, "logged-in");
  await f.close(restored.id);
});

test("M09 S03 a derived pool identity uses supply without a persisted pool", async t => {
  const f = await setupPool(t);
  await writeResource(f.home, "identity", "legacy-pool", { harness: "local", accountPool: true });
  await f.core("identities.derive", { source: { kind: "identity", identityId: "legacy-pool" }, id: "derived", name: "Derived" });
  const doc = (await readResource(f.home, "identity", "derived")).document;
  assert.deepEqual(doc.supply, { mode: "follow-base" });
  assert.equal(doc.accountPool, undefined);
  await assert.rejects(stat(f.poolPath), { code: "ENOENT" });
  const session = await f.call<Opened>("sessions.open", { identity: "derived", cwd: f.workspace });
  assert.equal(session.activeBinding.entryId, f.native.id);
  await f.close(session.id);
  await f.core("identities.save", { id: "derived", document: { ...doc, accountPool: true } });
  const saved = (await readResource(f.home, "identity", "derived")).document;
  assert.deepEqual(saved.supply, doc.supply);
  assert.equal(saved.accountPool, undefined);
});

test("M09 S03 new-engine gateway planning rejects lack of evaluation and ambiguous legacy models", async t => {
  const f = await setupPool(t, { evaluate: false });
  await Promise.all([f.provider("single"), f.provider("none", []), f.provider("multiple", ["model-a", "model-b"])]);
  for (const id of ["single", "none", "multiple"]) await writeResource(f.home, "identity", id, { harness: "local", gateway: id });
  await assert.rejects(f.call("sessions.open", { identity: "single", cwd: f.workspace, pinnedSupplyId: gw("single").id }),
    { details: { code: "GATEWAY_PROVIDER_UNAVAILABLE" } });
  await f.save([gw("single"), f.native]);
  const open = (identity: string) => f.call("sessions.open", { identity, cwd: f.workspace });
  for (const id of ["none", "multiple"]) {
    await assert.rejects(open(id), { details: { code: "GATEWAY_LOCKED_MODEL_REQUIRED", gatewayId: id } });
  }
  await assert.rejects(open("single"), /evaluat/i);
  assert.equal(f.issues.length, 0);
});

for (const [name, target] of [["MiniMax", "minimax-code-cli"], ["Kimi", "kimi-cli"]])
test(`${name} gateway handoff isolates the successor and resumes its original profile`, async t => {
  const f = await setupPool(t, { target });
  await f.provider("gateway");
  await f.save([gw("gateway"), f.native]);
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => {
    const dir = options.environment!.configDir!, release = await reserveGatewayProfile(dir);
    const session = await open(options);
    await writeFile(join(dir, "config"), session.nativeSessionId!);
    return { ...session, close: async () => { await session.close(); await unlink(join(dir, "config")); release(); } };
  };
  const first = await f.open();
  const next = await f.open({ handoff: { previousRecordId: first.recordId, prompt: "Continue" } });
  const dir = (await f.records.find(next.recordId, owner)).harnessDir;
  const saved = (await f.records.find(next.recordId, owner))["x-vortex"];
  assert.deepEqual([saved?.recordProfile, saved?.supplyProfile], [true, undefined]);
  assert.notEqual(dir, (await f.records.find(first.recordId, owner)).harnessDir);
  await f.close(first.id);
  assert.equal(await readFile(join(dir, "config"), "utf8"), next.nativeSessionId);
  await assert.rejects(reserveGatewayProfile(dir), { details: { code: "GATEWAY_PROFILE_IN_USE" } });
  await f.close(next.id);
  const resumed = await f.call<Opened>("sessions.resume", { recordId: next.recordId });
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, dir);
  await f.close(resumed.id);
});

test("gateway records with legacy supply keys or no key resume in place", async t => {
  const f = await setupPool(t), entry = gw("gateway");
  await f.provider("gateway");
  await f.save([entry, f.native]);
  await writeResource(f.home, "identity", "old", { harness: "local", supply: { mode: "follow-base" } });
  const session = await f.call<Opened>("sessions.open", { identity: "old", cwd: f.workspace });
  await f.close(session.id);
  const record = await f.records.find(session.recordId, owner);
  delete record["x-vortex"]!.recordProfile;
  for (const key of [configDigest(entry.id).slice(0, 20), ""]) {
    record["x-vortex"]!.supplyProfile = key ? true : undefined;
    record.harnessDir = join(f.home, "runtime", "gateway-profiles", f.targetId, "old", key);
    await mkdir(record.harnessDir, { recursive: true });
    await f.records.save(record, owner, f.workspace);
    const resumed = await f.call<Opened>("sessions.resume", { recordId: record.id });
    assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, record.harnessDir);
    await f.close(resumed.id);
  }
});

test("a locked gateway attaches a native thread in its legacy supply directory and resumes there", async t => {
  const f = await setupPool(t), entry = gw("gateway");
  await f.provider("gateway");
  await f.save([entry, f.native]);
  await writeResource(f.home, "identity", "locked", { harness: "local", supply: { mode: "locked-whitelist", whitelist: [entry.id] } });
  const dir = join(f.home, "runtime", "gateway-profiles", f.targetId, "locked", configDigest(entry.id).slice(0, 20));
  await mkdir(dir, { recursive: true });
  const attached = await f.call<Opened>("sessions.open", { identity: "locked", cwd: f.workspace, nativeSessionId: "old-thread" });
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, dir);
  await f.close(attached.id);
  const resumed = await f.call<Opened>("sessions.resume", { recordId: attached.recordId });
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, dir);
  await f.close(resumed.id);
});

test("a genuine legacy fixed gateway still issues the original endpoint shape", async t => {
  const f = await setupPool(t, { evaluate: false });
  await f.provider("legacy", []);
  await writeResource(f.home, "identity", "legacy", { harness: "local", gateway: "legacy" });
  const session = await f.call<Opened>("sessions.open", { identity: "legacy", cwd: f.workspace });
  assert.equal(session.activeBinding, undefined);
  assert.equal(f.issues.length, 1);
  assert.equal(Object.hasOwn(f.issues[0], "lockedModelId"), false);
  assert.equal(f.evaluations.length, 0);
  await f.close(session.id);
});

test("S01 a slow cold round-robin launch leaves a hot turn and a pinned launch unblocked", async t => {
  const f = await setupPool(t);
  await Promise.all([f.provider("first"), f.provider("second")]);
  await f.save([gw("second"), gw("first"), f.native]);
  const hot = await f.open();
  await f.send(hot.id);
  assert.equal((await f.records.find(hot.recordId, owner))["x-vortex"]?.pinnedSupplyId, undefined);
  await f.save([gw("first"), gw("second"), f.native], { strategy: "session-round-robin" });
  let enter!: () => void, release!: () => void;
  const opening = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const open = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    if (options.modelEndpoint?.baseUrl.includes("/first/")) { enter(); await hold; }
    return open(options);
  });
  const cold = f.open();
  await opening;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const hotAndPinned = Promise.all([f.send(hot.id), f.open({ pinnedSupplyId: gw("second").id })]);
  try {
    const [, pinned] = await Promise.race([hotAndPinned, new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("Hot or pinned work waited for cold startup")), 2_000);
    })]);
    assert.equal(pinned.activeBinding.entryId, gw("second").id);
    await assert.rejects(stat(f.cursorPath), { code: "ENOENT" });
  } finally { clearTimeout(watchdog); release(); }
  await cold;
  assert.deepEqual(JSON.parse(await readFile(f.cursorPath, "utf8")), { rrCursors: { [f.targetId]: 1 } });
});

test("S02 a provider's completed turn writes activity once and performs no completion evaluation", async t => {
  const f = await setupPool(t);
  await f.provider("provider");
  await f.save([gw("provider"), f.native]);
  const opened = await f.open();
  const before = f.evaluations.length;
  const patch = t.mock.method(SessionRecords.prototype, "patchSupply");
  await f.send(opened.id);
  assert.equal(f.evaluations.length - before, 1, "the single evaluation is before dispatch");
  assert.equal(patch.mock.callCount(), 1);
  assert.equal(opened.activeBinding.activeProviderId, "openai");
  assert.ok((await f.records.find(opened.recordId, owner))["x-vortex"]?.lastTurnAtMs);
  await f.close(opened.id);
});

test("S02 a group refreshes and saves the observed provider with the same activity write", async t => {
  const f = await setupPool(t);
  await Promise.all([f.provider("first"), f.provider("second")]);
  const routes = ["first", "second"].map(gatewayId => ({ gatewayId, modelId: "model-a" }));
  await writeResource(f.home, "gateway", "group", { entryKind: "group", virtualModels: [{ id: "model-a", routes }] });
  await f.save([gw("group"), f.native]);
  f.activeProviders.set("group", "first");
  const opened = await f.open();
  const send = f.chase.getSession(opened.id, "plugin:example.groups")!;
  const original = send.send.bind(send);
  t.mock.method(send, "send", (...args: Parameters<typeof original>) => {
    f.activeProviders.set("group", "second");
    return original(...args);
  });
  const before = f.evaluations.length;
  const patch = t.mock.method(SessionRecords.prototype, "patchSupply");
  await f.send(opened.id);
  assert.equal(f.evaluations.length - before, 2);
  assert.equal(patch.mock.callCount(), 1);
  const activity = (await f.records.find(opened.recordId, owner))["x-vortex"];
  assert.equal(activity?.activeProviderId, "second");
  assert.ok(activity?.lastTurnAtMs);
  await f.close(opened.id);
});

test("S02 accepted handoff persists stage and binding, with activity folded into the binding write", async t => {
  const f = await setupPool(t);
  await f.provider("provider");
  await f.save([gw("provider"), f.native]);
  const previous = await f.call<Opened>("sessions.openMember", member);
  await f.close(previous.id);
  const save = t.mock.method(SessionRecords.prototype, "save");
  const patch = t.mock.method(SessionRecords.prototype, "patchSupply");
  const session = await f.call<Opened>("sessions.openMember", { ...member, handoff: { previousRecordId: previous.recordId, prompt: "Continue" } });
  assert.equal(save.mock.callCount(), 2);
  assert.equal(patch.mock.callCount(), 0);
  const index = (await readSessionIndex(f.workspace, "lead"))!;
  assert.equal(index.current, session.recordId);
  assert.ok(index.records.find(row => row.id === session.recordId)?.["x-vortex"]?.lastTurnAtMs);
  await f.close(session.id);
});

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
    { code: "INVALID_ARGUMENT", details: { entryId: gw("external").id, targetId: f.targetId } });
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

test("adding a draft source writes only that disabled entry and leaves the identity editable", async t => {
  const f = await setupPool(t), entry = gw("chosen");
  await f.provider("chosen");
  await f.provider("legacy");
  await writeResource(f.home, "identity", "old", { harness: "local", gateway: "legacy" });
  await writeResource(f.home, "identity", "edited", { harness: "local", supply: { mode: "follow-base" } });
  const expectedDocument = (await readResource(f.home, "identity", "edited")).document;
  await f.save([f.native]);
  await assert.rejects(f.core("supplyPools.addEntryFromIdentity", { identityId: "edited", targetId: f.targetId, entry }), { code: "INVALID_ARGUMENT" });
  const result = await f.core<SupplyPoolsGetResult>("supplyPools.addEntryFromIdentity", { targetId: f.targetId, entry });
  assert.ok(result.pool.entries.some(row => row.id === entry.id));
  assert.deepEqual(JSON.parse(await readFile(f.poolPath, "utf8")).entries, [f.native, { ...entry, enabled: false }]);
  const supply = { mode: "follow-base", overrides: { [f.native.id]: "off", [entry.id]: "on" } };
  await f.core("identities.save", { id: "edited", expectedDocument, document: { ...expectedDocument, supply } });
  assert.deepEqual((await readResource(f.home, "identity", "edited")).document.supply, supply);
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
