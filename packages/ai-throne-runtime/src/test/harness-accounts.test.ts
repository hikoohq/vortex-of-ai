import * as assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { promises as fs } from "node:fs";
import { lstat, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  CORE_QUOTA_CHANGED_EVENT, HARNESS_ACCOUNTS_CHANGED_EVENT, NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL,
  callerKey, isVortexError, nativeHarnessAccountId, unavailable,
  type HarnessAccountAuthStatusResult, type HarnessAccountRecord, type HarnessAccountsChangedEvent, type HarnessAccountsListResult,
  type HarnessAccountPoolDecision, type HarnessAccountPoolRefreshResult, type HarnessAccountsOrderResult, type HarnessTurnEvent,
  type AdapterCapabilitySummary, type HarnessAuthEvent, type HarnessAuthStartOptions, type HarnessAuthStartResult,
  type HarnessListModelsOptions, type HarnessLoginShareOptions, type HarnessLoginStatus, type HarnessOpenDesktopOptions,
  type HarnessQuotaUpdate, type HarnessReadQuotaOptions,
  type HarnessRecoverOptions, type HarnessSession, type HarnessSessionOptions, type HarnessTurnResult, type IdentitiesListResult,
  type NotificationCenterSnapshot, type QuotaChangedEvent, type QuotaGetResult, type QuotaListResult,
} from "@hikoo-core/ai-law-contracts";
import { harnessPath, putSkill, readGroup, readSessionIndex, removeResource, writeGroup, writeResource } from "@hikoo-core/ai-scroll-spec";
import { packRelease, sandbox, setTestEnv } from "./daemon-fixture.js";
import { PtyManager } from "../pty-manager.js";
import { QuotaStore } from "../quota-store.js";
import { accountProfilesPath, accountQuotaProfiles, cleanProfilesPath, memberAccountProfile, poolAccountProfile } from "../session-helpers.js";
import { host, owner, setupSessions } from "./session-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";

const method = (suffix: string) => "harnessAccounts." + suffix;
const accountId = "work";
const account = { accountId };
const document = { specVersion: "1", harness: "local", accountId };
const poolDocument = { specVersion: "1", harness: "local", accountPool: true };
const poolMember = { workspaceId: "project", memberId: "lead" };
type OpenedPoolSession = { id: string; recordId: string; nativeSessionId: string | null };

test("terminal re-login survives background refresh and requires a new OpenCode login", async t => {
  const f = await setupSessions(t, undefined, undefined, "opencode-cli");
  await f.confirm();
  let exit!: (event: { exitCode: number; signal?: number }) => void;
  t.mock.method(PtyManager.prototype, "open", async (_: unknown, done: typeof exit) => {
    exit = done;
    return { terminalId: "login" };
  });
  const kill = t.mock.method(PtyManager.prototype, "kill", async () => {});
  let status: HarnessLoginStatus = { state: "logged-in", accountFingerprint: "a".repeat(16) };
  Object.assign(f.adapter, { authStart: async () => ({ kind: "terminal", flowId: "login" }), loginStatus: async () => status });
  await f.core(method("create"), { id: accountId, targetId: f.adapter.targetId, label: "Work" });
  const refresh = () => f.core<HarnessAccountAuthStatusResult>(method("auth.status"), { ...account, refresh: true });
  await refresh();
  const start = () => f.core(method("auth.start"), account);
  const finish = () => new Promise<HarnessAccountsChangedEvent>(resolve => {
    const off = f.runtime.onEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event => { off(); resolve(event as HarnessAccountsChangedEvent); });
    exit({ exitCode: 0 });
  });
  await start();
  assert.equal((await refresh()).pendingFlow?.flowId, "login");
  assert.equal(kill.mock.callCount(), 0);
  assert.equal((await finish()).reason, "LOGIN_FAILED");
  status = { state: "logged-in" };
  await start();
  status = { state: "logged-in", accountFingerprint: "b".repeat(16) };
  assert.equal((await finish()).reason, "STATUS_READ_FAILED");
  status = { state: "unknown" };
  await start();
  assert.equal((await refresh()).state, "logged-in");
  status = { state: "logged-in", accountFingerprint: "b".repeat(16) };
  const event = await finish();
  assert.equal(event.state, "logged-in");
  assert.equal(event.reason, undefined);
  assert.equal((await f.core<HarnessAccountAuthStatusResult>(method("auth.status"), account)).accountFingerprint, status.accountFingerprint);
});

async function setupPool(t: TestContext, member = false) {
  const f = await setupSessions(t);
  await f.confirm();
  await f.core(method("update"), { accountId: nativeHarnessAccountId(f.adapter.targetId), enabled: false });
  await writeResource(f.home, "identity", "pool", poolDocument);
  if (member) {
    Object.assign(f.adapter, { kind: "desktop" });
    const group = (await readGroup(f.workspace))!;
    await writeGroup(f.workspace, { ...group, members: [{ ...group.members[0], harness: undefined, identity: "pool" }] });
  }
  for (const id of ["first", "next"]) {
    await f.core(method("create"), { id, targetId: f.adapter.targetId, label: id });
    await f.core(method("auth.status"), { accountId: id, refresh: true });
  }
  const open = () => member ? f.call<OpenedPoolSession>("sessions.openMember", poolMember)
    : f.call<OpenedPoolSession>("sessions.open", { identity: "pool", cwd: f.workspace });
  return { ...f, open };
}

function capturePoolTurns(t: TestContext, adapter: FakeAdapter) {
  const sent: Array<{ configDir?: string; text: string }> = [];
  const open = adapter.openSession.bind(adapter);
  t.mock.method(adapter, "openSession", async (options: HarnessSessionOptions) => {
    const session = await open(options);
    const send = session.send.bind(session);
    session.history = undefined; // Use the recorded session's on-disk history location.
    session.send = (text, optionsForSend) => {
      sent.push({ configDir: options.environment?.configDir, text });
      return send(text, optionsForSend);
    };
    return session;
  });
  return sent;
}

test("workbench migration resumes its original pool account after a priority change or fails closed", async t => {
  const f = await setupPool(t), planner = f.resources["sessions"];
  Object.assign(f.adapter.capabilities, { openTui: true, tuiResume: true });
  const live = await planner.plan({ identity: "pool", cwd: f.workspace }, host, "workbenchOpen");
  await live.bindNative!("original-thread");
  await f.core(method("setPrimary"), { accountId: "next" });
  const resume = () => planner.plan({ recordId: live.recordId }, host, "workbenchResume", live.release);
  f.adapter.login = "unknown";
  const move = await resume();
  assert.deepEqual([move.recordId, move.options.action, move.options.nativeSessionId, move.options.environment?.configDir],
    [live.recordId, "resume", "original-thread", live.options.environment?.configDir]);
  await move.release!();
  f.adapter.login = "logged-out";
  await assert.rejects(resume(), { code: "FAILED_PRECONDITION" });
  f.adapter.login = "logged-in";
  await f.core(method("update"), { accountId: "first", enabled: false });
  await assert.rejects(resume(), { code: "FAILED_PRECONDITION" });
  assert.equal(planner["active"].get(live.recordId!)?.release, live.release);
  await live.release!();
});

test("a native login recovers the pool after stale logout without automatic probes", async t => {
  const f = await setupSessions(t, undefined, undefined, "codex-cli");
  const targetId = f.adapter.targetId, accountId = nativeHarnessAccountId(targetId);
  await f.confirm();
  await writeResource(f.home, "identity", "pool", poolDocument);
  const status = (refresh = false) => f.core<HarnessAccountAuthStatusResult>(method("auth.status"), { accountId, refresh });
  const logout = async () => { f.adapter.login = "logged-out"; await status(true); f.adapter.login = "logged-in"; };
  const plan = (identity: boolean) => f.resources.plan({ cwd: f.workspace, ...(identity ? { identity: "pool" } : { harness: "local" }) }, host, "open");
  await logout();
  const checks = f.adapter.loginChecks.length;
  await f.core(method("pool.refresh"), { targetId, auto: true });
  assert.equal(f.adapter.loginChecks.length, checks);
  f.adapter.login = "logged-out";
  await assert.rejects(plan(true), error => isVortexError(error) && error.code === "FAILED_PRECONDITION" &&
    error.details?.code === "ACCOUNT_POOL_EXHAUSTED");
  f.adapter.login = "logged-in";
  await (await plan(true)).release!();
  assert.equal((await status()).state, "logged-in");
  await logout();
  await (await plan(false)).release!();
  assert.equal((await status()).state, "logged-in");
  await logout();
  await f.core(method("pool.refresh"), { targetId, auto: false });
  assert.equal((await status()).state, "logged-in");
});

test("fixed and pooled sessions use the native Codex login without changing its credentials", async t => {
  const f = await setupSessions(t, undefined, undefined, "codex-cli");
  const { root: fakeUserHome, home, privateRoot, adapter, workspace, core, call } = f;
  setTestEnv(t, "HOME", fakeUserHome);
  assert.equal(home, join(fakeUserHome, ".hikoo"));
  const { targetId } = adapter, nativeId = nativeHarnessAccountId(targetId), nativeAccount = { accountId: nativeId };
  const nativeDir = join(fakeUserHome, ".codex");
  const authFile = join(nativeDir, "auth.json");
  const managedDir = join(fakeUserHome, ".hikoo-private", "harness-accounts", targetId, "work");
  const nativeFingerprint = "a".repeat(16), managedFingerprint = "b".repeat(16);
  const credentials = (fingerprint: string) => JSON.stringify({ tokens: { account_id: fingerprint, access_token: "fixture" } }) + "\n";
  await writeFile(authFile, credentials(nativeFingerprint));
  await utimes(authFile, 1_700_000_000, 1_700_000_000);
  const original = { bytes: await readFile(authFile), mtimeMs: (await lstat(authFile)).mtimeMs };
  const fingerprint = async (dir = nativeDir) =>
    (JSON.parse(await readFile(join(dir, "auth.json"), "utf8")) as { tokens: { account_id: string } }).tokens.account_id;
  const login = t.mock.method(adapter, "loginStatus", async ({ environment }: Parameters<typeof adapter.loginStatus>[0]) =>
    ({ state: "logged-in" as const, accountFingerprint: await fingerprint(environment.configDir) }));
  const readAccountFingerprint = t.mock.fn(({ environment }: { environment?: { configDir?: string } } = {}) => fingerprint(environment?.configDir));
  const authStart = t.mock.fn(async () => { throw new Error("Native login must not start"); });
  const authLogout = t.mock.fn(async () => ({ loggedOut: true }));
  const listModels = t.mock.fn(async ({ environment }: HarnessListModelsOptions) =>
    ({ models: [{ id: await fingerprint(environment?.configDir) }], source: "static" as const }));
  const openDesktop = t.mock.fn(async (_options: HarnessOpenDesktopOptions) => ({ opened: true }));
  let managedFull = false;
  const reset = new Date(Date.now() + 60_000).toISOString();
  const offline = t.mock.fn(async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
    const accountFingerprint = await fingerprint(environment?.configDir);
    const native = accountFingerprint === nativeFingerprint;
    return { source: "adapter-query", state: native ? "low" : managedFull ? "exhausted" : "ok",
      checkedAt: new Date().toISOString(), accountFingerprint,
      windows: [{ key: "5h", usedPercent: native || managedFull ? 100 : 20, resetsAt: reset }],
      ...(native && { paidCreditsFallback: true, remaining: 10 }) };
  });
  Object.assign(adapter.capabilities, { openDesktop: true });
  Object.assign(adapter, { authStart, authLogout, readAccountFingerprint, listModels, openDesktop, readQuotaOffline: offline });
  await f.confirm();
  await core(method("create"), { id: accountId, targetId, label: "Work" });
  await writeFile(join(managedDir, "auth.json"), credentials(managedFingerprint));
  const refresh = (scopeId: string) => core<QuotaGetResult>("quota.refresh", { scope: "account", scopeId });
  assert.equal((await refresh(nativeId)).snapshot?.accountFingerprint, nativeFingerprint);
  assert.equal(offline.mock.calls[0].arguments[0].environment, undefined);
  assert.equal((await refresh(accountId)).snapshot?.accountFingerprint, managedFingerprint);
  assert.equal(offline.mock.calls[1].arguments[0].entryPath, f.entryPath);
  assert.equal(offline.mock.calls[1].arguments[0].environment?.configDir, managedDir);
  const cachedStatus = await core<HarnessAccountAuthStatusResult>(method("auth.status"), account);
  assert.equal(cachedStatus.state, "logged-in");
  const refreshPool = (auto: boolean) => core<HarnessAccountPoolRefreshResult>(method("pool.refresh"), { targetId, auto });
  const managedReads = () => offline.mock.calls.filter(({ arguments: [options] }) => options.environment?.configDir === managedDir);
  const automatic = await refreshPool(true);
  assert.equal(automatic.results.find(row => row.accountId === accountId)?.snapshot?.accountFingerprint, managedFingerprint);
  assert.equal(managedReads().length, 1);
  const manual = await refreshPool(false);
  assert.equal(manual.results.find(row => row.accountId === accountId)?.snapshot?.accountFingerprint, managedFingerprint);
  assert.equal(managedReads().length, 2);
  assert.equal(managedReads()[1].arguments[0].entryPath, f.entryPath);
  const status = (accountId: string) => core<HarnessAccountAuthStatusResult>(method("auth.status"), { accountId, harnessId: "local", refresh: true });
  assert.equal((await status(nativeId)).accountFingerprint, nativeFingerprint);
  assert.equal(login.mock.calls[0].arguments[0].environment.configDir, nativeDir);
  assert.equal((await status(accountId)).accountFingerprint, managedFingerprint);

  await core("identities.save", { id: "fixed", document: { ...document, ...nativeAccount }, create: true });
  await core("identities.derive", { id: "derived", name: "Derived", source: { kind: "harness", harnessId: "local" },
    route: { mode: "account", ...nativeAccount } });
  const catalog = await core<{ accounts: Array<{ id: string; isNative?: true }> }>("identities.deriveCatalog", {});
  assert.equal(catalog.accounts.find(row => row.id === nativeId)?.isNative, true);
  assert.deepEqual(await core("harnesses.listModels", { harnessId: "local", ...nativeAccount }),
    { source: "static", models: [{ id: nativeFingerprint }] });
  assert.deepEqual(await core("locations.openDesktop", { identity: "derived", cwd: workspace }), { opened: true, directoryApplied: true });
  assert.equal(openDesktop.mock.calls[0].arguments[0].environment, undefined);

  await writeResource(home, "identity", "legacy", { specVersion: "1", harness: "local" });
  const open = (identity: string) => call<OpenedPoolSession>("sessions.open", { identity, cwd: workspace }, host);
  const close = (sessionId: string) => call("harness.closeSession", { sessionId }, host);
  const readHistory = t.mock.method(adapter, "readHistory");
  for (const [identity, route] of [["legacy", { mode: "native" }], ["fixed", { mode: "account", ...nativeAccount }]] as const) {
    const session = await open(identity);
    assert.equal(adapter.opened.at(-1)?.environment?.configDir, nativeDir);
    const record = await f.records.findByNative(targetId, session.nativeSessionId!);
    assert.deepEqual((record?.["x-vortex"] as { route: unknown }).route, route);
    await close(session.id);
    await call("sessions.history", { recordId: session.recordId }, host);
    assert.equal(readHistory.mock.calls.at(-1)?.arguments[0].environment?.configDir, nativeDir);
  }
  const plan = await f.resources.plan({ identity: "fixed", cwd: workspace }, host, "open");
  assert.equal(plan.workbenchMeta?.supplySummary, "native");
  await plan.release?.();

  await refresh(accountId);
  await writeResource(home, "identity", "pool", poolDocument);
  const sent = capturePoolTurns(t, adapter);
  adapter.historyRows = [{ id: "previous", role: "user", parts: [{ type: "text", text: "Continue from this turn" }] }];
  readHistory.mock.resetCalls();
  const pool = await open("pool");
  assert.equal(adapter.opened.at(-1)?.environment?.configDir, managedDir);
  const send = (text: string) => call("harness.send", { sessionId: pool.id, text }, host);
  await send("Free window");
  managedFull = true;
  await refresh(accountId);
  await send("Use native credits");
  assert.equal(sent.at(-1)?.configDir, nativeDir);
  assert.match(sent.at(-1)!.text, /Continue from this turn[\s\S]*Use native credits/);
  assert.equal(f.chase.sessionQuotaScope(pool.id)?.scopeId, "local");
  managedFull = false;
  await refresh(accountId);
  await send("Back to free window");
  assert.equal(sent.at(-1)?.configDir, managedDir);
  assert.match(sent.at(-1)!.text, /Continue from this turn[\s\S]*Back to free window/);
  assert.deepEqual(readHistory.mock.calls.map(row => row.arguments[0].environment?.configDir), [managedDir, nativeDir]);
  assert.ok(readAccountFingerprint.mock.calls.some(row => row.arguments[0] === undefined));
  await close(pool.id);

  for (const suffix of ["remove", "auth.logout", "auth.start"] as const)
    await assert.rejects(core(method(suffix), nativeAccount), { code: "NOT_SUPPORTED" });
  await assert.rejects(core(method("update"), { ...nativeAccount, label: "Rename" }), { code: "NOT_SUPPORTED" });
  await assert.rejects(core(method("create"), { targetId, id: nativeId, label: "Reserved" }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await core(method("auth.cancel"), nativeAccount), { cancelled: false });
  assert.deepEqual([authLogout.mock.callCount(), authStart.mock.callCount()], [0, 0]);
  await assert.rejects(lstat(join(privateRoot, "harness-accounts", targetId, nativeId)), { code: "ENOENT" });
  assert.deepEqual({ bytes: await readFile(authFile), mtimeMs: (await lstat(authFile)).mtimeMs }, original);
});

test("first manual quota refresh restores a missing profile and clears stale logged-out state", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  await f.core(method("create"), { id: accountId, targetId: f.adapter.targetId, label: "Work" });
  const configDir = join(f.privateRoot, "harness-accounts", f.adapter.targetId, accountId);
  await rm(configDir, { recursive: true });
  const ref = { scope: "account", scopeId: accountId };
  const accountFingerprint = "a".repeat(16);
  let fingerprint: string | null = null;
  const read = t.mock.fn(async (_options: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
    fingerprint = accountFingerprint;
    return { source: "adapter-query", state: "ok", remaining: 42, checkedAt: new Date().toISOString(), accountFingerprint };
  });
  Object.assign(f.adapter, { readQuotaOffline: read, readAccountFingerprint: async () => fingerprint });
  const refresh = (auto: boolean) => f.core<QuotaGetResult>("quota.refresh", { ...ref, auto });
  const status = () => f.core<HarnessAccountAuthStatusResult>(method("auth.status"), account);
  assert.equal((await status()).state, "logged-out");
  assert.deepEqual(await refresh(true), { snapshot: null });
  assert.equal(read.mock.callCount(), 0);
  await assert.rejects(lstat(configDir), { code: "ENOENT" });
  const { snapshot } = await refresh(false);
  assert.deepEqual([snapshot?.remaining, snapshot?.accountFingerprint], [42, accountFingerprint]);
  assert.equal((await status()).state, "logged-in");
  assert.deepEqual(await f.core("quota.get", ref), { snapshot });
  const { entryPath, environment, expectedFingerprint } = read.mock.calls[0].arguments[0];
  assert.deepEqual([entryPath, environment?.configDir, expectedFingerprint], [f.entryPath, configDir, undefined]);
  assert.equal((await lstat(configDir)).isDirectory(), true);
  assert.equal(f.adapter.opened.length, 0);
});

test("native member pools share login and continue history in the existing member directory", async t => {
  const f = await setupPool(t, true);
  const nativeId = nativeHarnessAccountId(f.adapter.targetId);
  await f.core(method("setPrimary"), { accountId: nativeId });
  const shareLogin = t.mock.fn(async (_options: HarnessLoginShareOptions) => {});
  Object.assign(f.adapter, { shareLogin });
  const sent = capturePoolTurns(t, f.adapter);
  f.adapter.historyRows = [{ id: "previous", role: "user", parts: [{ type: "text", text: "Member continuation" }] }];
  const readHistory = t.mock.method(f.adapter, "readHistory");
  const session = await f.open();
  const memberDir = harnessPath(f.workspace, "lead", f.adapter.targetId);
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, memberDir);
  assert.deepEqual(shareLogin.mock.calls.map(({ arguments: [options] }) =>
    [options.nativeDir, options.harnessDir, options.identityProfileDir]), [[f.adapter.nativeDir, memberDir, undefined]]);
  await f.core(method("setPrimary"), { accountId: "first" });
  await f.call("harness.send", { sessionId: session.id, text: "Managed follow-up" });
  assert.match(sent.at(-1)!.text, /Member continuation[\s\S]*Managed follow-up/);
  assert.equal(readHistory.mock.calls[0].arguments[0].environment?.configDir, memberDir);
  await f.core(method("setPrimary"), { accountId: nativeId });
  await f.call("harness.send", { sessionId: session.id, text: "Native follow-up" });
  assert.equal(sent.at(-1)?.configDir, memberDir);
  assert.match(sent.at(-1)!.text, /Member continuation[\s\S]*Native follow-up/);
});

test("native quota shares one observation, emits both scopes and alerts once per change", async t => {
  const f = await setupSessions(t);
  const nativeId = nativeHarnessAccountId(f.adapter.targetId);
  const canonical = { scope: "harness", scopeId: "local" }, native = { scope: "account", scopeId: nativeId };
  await f.confirm();
  const reset = new Date(Date.now() + 60_000).toISOString();
  const observation = (usedPercent: number): HarnessQuotaUpdate => ({
    state: usedPercent === 100 ? "exhausted" : "ok", source: "adapter-query", checkedAt: new Date().toISOString(),
    windows: [{ key: "5h", usedPercent, resetsAt: reset }],
  });
  const offline = t.mock.fn(async () => observation(100));
  Object.assign(f.adapter, { readQuotaOffline: offline });
  const events: QuotaChangedEvent[] = [];
  t.after(f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  const refresh = (ref: typeof native, auto?: boolean) => f.core<QuotaGetResult>("quota.refresh", { ...ref, auto });
  const get = (ref: typeof native) => f.core<QuotaGetResult>("quota.get", ref);
  const notices = async () => (await f.core<NotificationCenterSnapshot>("notifications.list", {})).items
    .flatMap(item => item.quota ? [[item.quota.scope, item.quota.scopeId, item.quota.state]] : []);

  await Promise.all([refresh(canonical, true), refresh(native, true)]);
  assert.equal(offline.mock.callCount(), 1);
  const exhausted = (await get(canonical)).snapshot;
  assert.equal(exhausted?.state, "exhausted");
  assert.deepEqual((await get(native)).snapshot, { ...exhausted, ...native });
  assert.deepEqual(events, [
    { ...canonical, snapshot: exhausted },
    { ...native, snapshot: { ...exhausted, ...native } },
  ]);
  assert.deepEqual(await notices(), [["harness", "local", "exhausted"]]);
  await f.core(method("update"), { accountId: nativeId, enabled: false });
  assert.deepEqual(events.splice(2), [{ ...canonical, snapshot: null }, { ...native, snapshot: null }]);
  assert.deepEqual(await refresh(native, true), { snapshot: null });
  assert.equal(offline.mock.callCount(), 1);
  await f.core(method("update"), { accountId: nativeId, enabled: true });

  await writeResource(f.home, "identity", "fixed", { ...document, accountId: nativeId });
  const session = await f.call<OpenedPoolSession>("sessions.open", { identity: "fixed", cwd: f.workspace }, host);
  f.chase.getSession(session.id, callerKey(host))!.readQuota = async () => observation(20);
  const recovered = (await refresh(native)).snapshot;
  assert.equal(recovered?.state, "ok");
  assert.equal(offline.mock.callCount(), 1);
  assert.deepEqual((await get(canonical)).snapshot, { ...recovered, ...canonical });
  assert.deepEqual(await f.core<QuotaListResult>("quota.list", {}), { items: [{ ...recovered, ...canonical }] });
  assert.deepEqual(events.slice(2), [
    { ...canonical, snapshot: { ...recovered, ...canonical } },
    { ...native, snapshot: recovered },
  ]);
  assert.deepEqual(await notices(), [["harness", "local", "reset"]]);
  await f.call("harness.closeSession", { sessionId: session.id }, host);
  f.adapter.login = "logged-out";
  await f.core(method("auth.status"), { accountId: nativeId, refresh: true });
  assert.deepEqual(await refresh(native, true), { snapshot: null });
  assert.deepEqual(await get(canonical), { snapshot: null });
  assert.equal(offline.mock.callCount(), 1);
  await assert.rejects(f.call("sessions.open", { identity: "fixed", cwd: f.workspace }, host),
    { code: "FAILED_PRECONDITION", details: { code: "LOGIN_REQUIRED" } });
});

test("isolated Harness and native fallback refresh independently and clear both caches on a mode change", async t => {
  const f = await setupSessions(t);
  const { targetId } = f.adapter, nativeId = nativeHarnessAccountId(targetId);
  f.resources.enableCatalogWatch();
  await f.confirm();
  const setMode = (nativeExtensions: boolean) => f.core("harnesses.setNativeOptions", { id: "local", nativeExtensions });
  await setMode(false);
  const { id } = await f.call<OpenedPoolSession>("sessions.open", { harness: "local", cwd: f.workspace }, host);
  assert.deepEqual(f.chase.sessionQuotaScope(id), { scope: "harness", scopeId: "local" });
  await f.call("harness.closeSession", { sessionId: id }, host);
  const isolatedDir = join(cleanProfilesPath(f.home), targetId, "local");
  const offline = t.mock.fn(async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> =>
    ({ state: "ok", remaining: environment?.configDir === isolatedDir ? 66 : 42,
      source: "adapter-query", checkedAt: new Date().toISOString() }));
  Object.assign(f.adapter, { readQuotaOffline: offline });
  const harness = { scope: "harness", scopeId: "local" }, native = { scope: "account", scopeId: nativeId };
  const events: QuotaChangedEvent[] = [];
  t.after(f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  const refreshBoth = () => Promise.all([harness, native].map(ref => f.core("quota.refresh", { ...ref, auto: true })));
  const remaining = async (ref: typeof native) => (await f.core<QuotaGetResult>("quota.get", ref)).snapshot?.remaining;
  await refreshBoth();
  assert.deepEqual([await remaining(harness), await remaining(native)], [66, 42]);
  const nativeRead = offline.mock.calls.find(({ arguments: [options] }) => !options.environment);
  assert.equal(nativeRead?.arguments[0].entryPath, f.entryPath);
  assert.deepEqual(events.map(row => row.scope).sort(), ["account", "harness"]);
  await setMode(false);
  await refreshBoth();
  assert.equal(offline.mock.callCount(), 2);

  await setMode(true);
  assert.equal(await remaining(native), undefined);
  assert.deepEqual(await f.core<QuotaListResult>("quota.list", {}), { items: [] });
  events.length = 0;
  await refreshBoth();
  assert.deepEqual([await remaining(harness), await remaining(native)], [42, 42]);
  assert.equal(offline.mock.callCount(), 3);
  assert.deepEqual(events.map(row => [row.scope, row.scopeId]), [["harness", "local"], ["account", nativeId]]);
  assert.deepEqual((await f.core<QuotaListResult>("quota.list", {})).items.map(row => row.scope), ["harness"]);
  await setMode(false);
  assert.deepEqual([await remaining(harness), await remaining(native)], [undefined, undefined]);
});

test("an old derived identity reports native quota even when its Harness isolates config", { timeout: 5000 }, async t => {
  const f = await setupSessions(t);
  const { targetId } = f.adapter, native = { scope: "account", scopeId: nativeHarnessAccountId(targetId) };
  await f.confirm();
  await f.core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  await writeResource(f.home, "identity", "legacy", { harness: "local" });
  await f.core(method("create"), { id: accountId, targetId, label: "Work" });
  await f.core(method("auth.status"), { ...account, refresh: true });
  const open = f.adapter.openSession.bind(f.adapter);
  let pushQuota!: (update: HarnessQuotaUpdate) => void;
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    const session = await open(options);
    session.onQuota = listener => { pushQuota = listener; return () => {}; };
    return session;
  });
  const session = await f.call<OpenedPoolSession>("sessions.open", { identity: "legacy", cwd: f.workspace }, host);
  assert.equal(f.adapter.opened.at(-1)?.environment?.configDir, f.adapter.nativeDir);
  assert.deepEqual(f.chase.sessionQuotaScope(session.id), native);
  const resolvePool = () => f.core<HarnessAccountPoolDecision>(method("pool.resolve"), { targetId });
  assert.equal((await resolvePool()).selectedAccountId, native.scopeId);
  const observed = new Promise<void>(resolve => {
    t.after(f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, () => resolve()));
  });
  pushQuota({ state: "exhausted", source: "harness-event", remaining: 0, checkedAt: new Date().toISOString() });
  await observed;
  assert.equal((await resolvePool()).selectedAccountId, accountId);
  assert.equal((await f.core<QuotaGetResult>("quota.get", native)).snapshot?.state, "exhausted");
  assert.deepEqual(await f.core("quota.get", { scope: "harness", scopeId: "local" }), { snapshot: null });
});

test("legacy native-prefixed accounts retain managed login, history and quota through a name collision", async t => {
  const f = await setupSessions(t, undefined, undefined, "codex-cli");
  const { home, privateRoot, adapter, core, workspace } = f;
  const { targetId } = adapter, collision = { accountId: nativeHarnessAccountId(targetId) };
  const registryDir = join(privateRoot, "harness-accounts");
  const managedDir = join(registryDir, targetId, collision.accountId);
  await mkdir(managedDir, { recursive: true });
  const registry = join(registryDir, "registry.json"), now = new Date().toISOString();
  const records = [[collision.accountId, "Old Codex"], ["native-backup", "Backup"]].map(([id, label]) =>
    ({ id, label, targetId, createdAt: now, updatedAt: now }));
  await writeFile(registry, JSON.stringify(records));
  const list = async () => (await core<HarnessAccountsListResult>(method("list"), { targetId })).accounts
    .map(({ id, label, isNative }) => [id, label, isNative]);
  assert.deepEqual(await list(), records.map(({ id, label }) => [id, label, undefined]));
  await core(method("update"), { ...collision, enabled: true, label: "Managed Codex" });
  const saved = JSON.parse(await readFile(registry, "utf8")) as HarnessAccountRecord[];
  assert.deepEqual(saved.map(({ id, label }) => [id, label]), [[collision.accountId, "Managed Codex"], ["native-backup", "Backup"]]);
  await assert.rejects(core(method("create"), { id: "native-new", targetId, label: "Reserved" }), { code: "INVALID_ARGUMENT" });

  const authStart = t.mock.fn(async (_options: HarnessAuthStartOptions) => ({ flowId: "old-login", kind: "browser" as const }));
  const authLogout = t.mock.fn(async ({ environment }: { environment: { configDir?: string } }) => {
    assert.equal(environment.configDir, managedDir);
    return { loggedOut: true };
  });
  const offline = async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => ({
    state: "ok", remaining: environment?.configDir === managedDir ? 81 : 42,
    source: "adapter-query", checkedAt: new Date().toISOString(),
  });
  Object.assign(adapter, { authStart, authLogout, readQuotaOffline: offline });
  await f.confirm();
  await core(method("auth.start"), collision);
  assert.equal(authStart.mock.calls[0].arguments[0].environment.configDir, managedDir);
  assert.deepEqual(await core(method("auth.cancel"), collision), { cancelled: true });
  await writeResource(home, "identity", "fixed", { ...document, ...collision });
  await assert.rejects(core("locations.openDesktop", { identity: "fixed", cwd: workspace }),
    { code: "FAILED_PRECONDITION", details: { code: "IDENTITY_DESKTOP_UNSUPPORTED" } });
  const open = () => f.call<OpenedPoolSession>("sessions.open", { identity: "fixed", cwd: workspace }, host);
  adapter.login = "logged-out";
  await assert.rejects(open(), { code: "FAILED_PRECONDITION", details: { code: "LOGIN_REQUIRED", loginMode: "account", ...collision } });
  adapter.login = "logged-in";
  const session = await open();
  assert.equal(adapter.opened.at(-1)?.environment?.configDir, managedDir);
  const managedQuota = { scope: "account", scopeId: collision.accountId };
  assert.deepEqual(f.chase.sessionQuotaScope(session.id), managedQuota);
  await f.call("harness.closeSession", { sessionId: session.id }, host);
  const readHistory = t.mock.method(adapter, "readHistory");
  const history = () => f.call("sessions.history", { recordId: session.recordId }, host);
  await history();
  assert.equal(readHistory.mock.calls.at(-1)?.arguments[0].environment?.configDir, managedDir);

  const events: QuotaChangedEvent[] = [];
  t.after(f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  await core("quota.refresh", { scope: "harness", scopeId: "local" });
  assert.deepEqual(events.map(row => row.scope), ["harness"]);
  assert.equal((await core<QuotaGetResult>("quota.refresh", managedQuota)).snapshot?.remaining, 81);
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  assert.equal((await core<QuotaGetResult>("quota.get", managedQuota)).snapshot?.remaining, 81);
  await writeResource(home, "identity", "legacy", { harness: "local" });
  const legacy = await f.resources.plan({ identity: "legacy", cwd: workspace }, host, "open");
  assert.deepEqual(legacy.quotaScope, { scope: "harness", scopeId: "local" });
  await legacy.release?.();

  assert.deepEqual(await core(method("auth.logout"), collision), { loggedOut: true });
  await removeResource(home, "identity", "fixed");
  await core(method("remove"), collision);
  assert.equal(authLogout.mock.callCount(), 2);
  await assert.rejects(lstat(managedDir), { code: "ENOENT" });
  assert.deepEqual(await list(), [["native-backup", "Backup", undefined], [collision.accountId, NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL, true]]);
  assert.deepEqual(await core("quota.get", managedQuota), { snapshot: null });
  await history();
  assert.equal(readHistory.mock.calls.at(-1)?.arguments[0].environment?.configDir, join(accountProfilesPath(home), targetId, "fixed"));
});

test("native slots start first, preserve legacy priorities and persist only the edited target", async t => {
  const { home, privateRoot, adapter, chase, core, runtime, entryPath } = await setupSessions(t);
  const { targetId } = adapter;
  const nativeId = nativeHarnessAccountId(targetId);
  const registry = join(privateRoot, "harness-accounts", "registry.json");
  const otherTarget = "other-cli";
  chase.adapters.register(new FakeAdapter(adapter.nativeDir, otherTarget));
  await writeResource(home, "harness", "other", { id: "other", targetId: otherTarget, entryPath });
  const list = () => core<HarnessAccountsListResult>(method("list"), { targetId });
  assert.deepEqual((await list()).accounts.map(({ id, label, rank, isNative }) => [id, label, rank, isNative]),
    [[nativeId, NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL, 1, true]]);
  await assert.rejects(lstat(registry), { code: "ENOENT" });
  await core(method("create"), { id: "first", targetId, label: "First" });
  await core(method("create"), { id: "second", targetId, label: "Second" });
  assert.deepEqual((await list()).accounts.map(({ id, rank }) => [id, rank]), [[nativeId, 1], ["first", 2], ["second", 3]]);
  const persisted = JSON.parse(await readFile(registry, "utf8")) as HarnessAccountRecord[];
  assert.ok(persisted.every(row => row.targetId === targetId));
  await writeFile(registry, JSON.stringify(persisted.map(row => row.isNative ? { ...row, label: "Old label" } : row)));
  assert.deepEqual((await list()).accounts.slice(0, 1).map(row => [row.label, row.isNative]), [[NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL, true]]);
  const legacy = persisted.filter(row => !row.isNative).map(({ priority, enabled, ...row }) => row);
  await writeFile(registry, JSON.stringify(legacy));
  assert.deepEqual((await list()).accounts.map(({ id, rank, enabled }) => [id, rank, enabled]),
    [["first", 1, true], ["second", 2, true], [nativeId, 3, true]]);
  await assert.rejects(core(method("update"), { accountId: "second" }), { code: "INVALID_ARGUMENT" });
  await core(method("update"), { accountId: nativeId, enabled: false });
  const reorder = (accountIds: string[]) => core<HarnessAccountsOrderResult>(method("reorder"), { targetId, accountIds });
  for (const ids of [["first"], ["first", "first", nativeId], ["first", "foreign", nativeId]])
    await assert.rejects(reorder(ids), { code: "INVALID_ARGUMENT" });
  assert.equal((await list()).accounts[0].id, "first");
  const events: HarnessAccountsChangedEvent[] = [];
  t.after(runtime.onEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event => events.push(event as HarnessAccountsChangedEvent)));
  assert.deepEqual((await reorder(["second", "first", nativeId])).accounts.map(({ id, enabled }) => [id, enabled]),
    [["second", true], ["first", true], [nativeId, false]]);
  const result = await core<HarnessAccountsOrderResult>(method("setPrimary"), { accountId: nativeId });
  assert.deepEqual(result.accounts.map(({ id, rank, enabled }) => [id, rank, enabled]),
    [[nativeId, 1, true], ["second", 2, true], ["first", 3, true]]);
  assert.equal(JSON.parse(await readFile(registry, "utf8"))[0].enabled, true);
  assert.deepEqual((await reorder(["second", "first", nativeId])).accounts.map(({ id, rank }) => [id, rank]),
    [["second", 1], ["first", 2], [nativeId, 3]]);
  assert.deepEqual(events.map(({ action }) => action), ["reordered", "reordered", "reordered"]);
  await core(method("remove"), { accountId: "first" });
  await core(method("remove"), { accountId: "second" });
  await removeResource(home, "harness", "local");
  assert.deepEqual(await list(), { accounts: [] });
  const longTarget = "x".repeat(64);
  chase.adapters.register(new FakeAdapter(adapter.nativeDir, longTarget));
  await writeResource(home, "harness", "long", { id: "long", targetId: longTarget, entryPath });
  await core(method("create"), { id: "long-managed", targetId: longTarget, label: "Long target" });
  assert.deepEqual((await core<HarnessAccountsListResult>(method("list"), { targetId: longTarget })).accounts.map(row => row.id),
    ["long-managed"]);
});

test("pool refresh bounds concurrency and preserves results when a slot fails", async t => {
  const { adapter, core, confirm, privateRoot } = await setupSessions(t);
  const { targetId } = adapter;
  await confirm();
  const ids = ["one", "two", "three", "four", "disabled", "signed-out"];
  for (const id of ids) {
    await core(method("create"), { id, targetId, label: id, enabled: id !== "disabled" });
    if (id !== "signed-out") await core(method("auth.status"), { accountId: id, refresh: true });
  }
  const registry = join(privateRoot, "harness-accounts", "registry.json");
  let active = 0, peak = 0;
  Object.assign(adapter, { readQuotaOffline: async () => {
    peak = Math.max(peak, ++active);
    await delay(15);
    active--;
    return { state: "ok", source: "adapter-query", checkedAt: new Date().toISOString() };
  } });
  // A broken private profile fails before the adapter can read that slot.
  const broken = join(privateRoot, "harness-accounts", targetId, "four");
  await rm(broken, { recursive: true });
  await writeFile(broken, "fixture");
  const result = await core<HarnessAccountPoolRefreshResult>(method("pool.refresh"), { targetId });
  assert.equal(peak, 3);
  const nativeId = nativeHarnessAccountId(targetId);
  assert.deepEqual(result.results.map(row => [row.accountId, row.snapshot?.state, row.error]),
    [[nativeId, "ok", undefined], ["one", "ok", undefined], ["two", "ok", undefined], ["three", "ok", undefined],
      ["four", undefined, "FAILED_PRECONDITION"], ["signed-out", "ok", undefined]]);
  assert.equal(result.pool.selectedAccountId, nativeId);
  assert.ok(JSON.parse(await readFile(registry, "utf8")).some((row: { id: string }) => row.id === "four"));
});

test("account management requires host or an official account privilege", async t => {
  const { root, start, connect } = await sandbox(t);
  const official = generateKeyPairSync("ed25519"), third = generateKeyPairSync("ed25519");
  const pem = (key: typeof official.publicKey) => key.export({ type: "spki", format: "pem" }).toString();
  await start({ officialKey: pem(official.publicKey) });
  const client = await connect("control"), missing = { code: "NOT_FOUND", details: { code: "ACCOUNT_NOT_FOUND", accountId } };
  await assert.rejects(client.callCapability("hikoo.core", method("auth.status"), account), missing);
  await client.trustPublisher({ id: "example.accounts", publicKey: pem(third.publicKey) });
  const activate = 'ctx => ({ methods: { check: ({ suffix, params }) => ctx.host.callCapability("hikoo.core", "harnessAccounts." + suffix, params) } })';
  for (const [id, signer, privileges, list, auth] of [
    ["hikoo.test-identities", official, ["identity-auth"], true, true],
    ["hikoo.test-harness", official, ["harness"], true, true],
    ["hikoo.test-tools", official, undefined, true, false],
    ["example.accounts", third, ["identity-auth"], false, false],
  ] as const) {
    await client.installPlugin(await packRelease(root, id, "1.0.0", signer.privateKey, "account-probe", activate, privileges));
    const read = client.call(id, "check", { suffix: "list", params: {} });
    if (list) assert.deepEqual(await read, { accounts: [] });
    else await assert.rejects(read, { code: "FORBIDDEN" });
    await assert.rejects(client.call(id, "check", { suffix: "auth.status", params: account }), auth ? missing : { code: "FORBIDDEN" });
  }
});

test("account CRUD and login lifecycle keep the ledger, profile and auth events consistent", async t => {
  const { home, privateRoot, adapter, core, confirm, runtime } = await setupSessions(t);
  const root = join(privateRoot, "harness-accounts"), dir = join(root, adapter.targetId, accountId);
  const input = { id: accountId, targetId: adapter.targetId, label: "Work" };
  await core(method("create"), input);
  await assert.rejects(core(method("create"), input), { code: "ALREADY_EXISTS" });
  await assert.rejects(core(method("update"), { ...account, label: "x".repeat(81) }), { code: "INVALID_ARGUMENT" });
  await core(method("update"), { ...account, label: "Office" });
  const managed = async () => (await core<HarnessAccountsListResult>(method("list"), {})).accounts.filter(row => !row.isNative);
  assert.deepEqual((await managed()).map(row => [row.id, row.label, row.quota]),
    [[accountId, "Office", null]]);
  const status = (refresh = false) => core<HarnessAccountAuthStatusResult>(method("auth.status"), refresh ? { ...account, refresh } : account);
  assert.equal((await status()).state, "logged-out");
  assert.deepEqual([adapter.probes, adapter.loginChecks.length], [0, 0]);
  assert.equal((await lstat(join(root, "registry.json"))).mode & 0o777, 0o600);
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  await confirm();
  assert.equal((await status(true)).state, "logged-in");
  assert.equal((await status()).state, "logged-in");
  assert.equal(adapter.loginChecks.length, 1);
  await writeResource(home, "identity", "daily", { ...document, name: "Daily" });
  const usedBy = [{ identityId: "daily", identityName: "Daily", harnessId: "local" }];
  assert.deepEqual((await managed())[0].usedBy, usedBy);
  await assert.rejects(core(method("remove"), account), {
    code: "FAILED_PRECONDITION", details: { code: "ACCOUNT_IN_USE", accountId, usedBy },
  });
  await writeResource(home, "identity", "daily", { ...document, accountId: undefined });
  assert.deepEqual(await core(method("remove"), account), { removed: true });
  await assert.rejects(lstat(dir), { code: "ENOENT" });
  assert.deepEqual(await managed(), []);

  const events: HarnessAccountsChangedEvent[] = [];
  t.after(runtime.onEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event => events.push(event as HarnessAccountsChangedEvent)));
  let listener: ((event: HarnessAuthEvent) => void) | undefined;
  let complete = true;
  let result: HarnessLoginStatus = { state: "logged-in", accountLabel: "Fixture user" };
  const login = t.mock.fn(async () => result);
  Object.assign(adapter, {
    loginStatus: login,
    onAuthEvent: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; },
    authStart: async () => {
      if (complete) listener?.({ flowId: "early", state: "completed" });
      return { flowId: "early", kind: "browser", userCode: "fixture-code", authUrl: "https://example.test/authorize" };
    },
    authLogout: async () => ({ loggedOut: true }),
  });
  await core(method("create"), input);
  await rm(dir, { recursive: true });
  await core(method("auth.start"), account);
  assert.ok((await lstat(dir)).isDirectory());
  assert.deepEqual(await core(method("auth.cancel"), account), { cancelled: false });
  assert.equal((await status()).accountLabel, "Fixture user");
  assert.equal(login.mock.callCount(), 1);
  assert.deepEqual(await core(method("auth.logout"), account), { loggedOut: true });
  const latest = await status();
  assert.deepEqual([latest.state, latest.accountLabel, latest.pendingFlow], ["logged-out", undefined, undefined]);
  complete = false;
  await core(method("auth.start"), account);
  const flow = (await status()).pendingFlow!;
  assert.deepEqual((await managed())[0].pendingFlow, { flowId: flow.flowId, state: "pending", startedAt: flow.startedAt });
  assert.deepEqual([flow.userCode, flow.authUrl, flow.expiresInSec], ["fixture-code", "https://example.test/authorize", 1800]);
  await core(method("auth.cancel"), account);
  events.length = 0;
  login.mock.resetCalls();
  result = { state: "logged-in", accountLabel: "First label" };
  await status(true);
  await status(true);
  result = { state: "logged-in", accountLabel: "Current label" };
  await status(true);
  result = { state: "unknown" };
  assert.equal((await status(true)).accountLabel, "Current label");
  await removeResource(home, "harness", "local");
  assert.equal((await status(true)).reason, "HARNESS_UNAVAILABLE");
  await rm(dir, { recursive: true });
  assert.equal((await status(true)).state, "logged-out");
  const cached = await status();
  assert.deepEqual([cached.state, cached.accountLabel, login.mock.callCount()], ["logged-out", undefined, 4]);
  assert.deepEqual(events.filter(event => event.action === "auth-changed").map(event => event.state), ["logged-in", "logged-in", "unknown", "logged-out"]);
});

test("CA-05 a delayed managed quota read cannot keep logout waiting or restore its old observation", async t => {
  const f = await setupSessions(t);
  const { core, adapter, home, privateRoot, runtime } = f;
  const ref = { scope: "account", scopeId: accountId };
  const profile = join(privateRoot, "harness-accounts", adapter.targetId, accountId);
  const file = join(home, "cache", "quota-snapshots.json");
  let entered!: () => void, finish!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  let slow = false;
  Object.assign(adapter, {
    authLogout: async () => { adapter.login = "logged-out"; return { loggedOut: true }; },
    readQuotaOffline: async ({ environment }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate> => {
      assert.equal(environment?.configDir, profile);
      const sample = { checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", remaining: 61 } as const;
      if (slow) { entered(); await held; }
      return sample;
    },
  });
  await f.confirm();
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  await core(method("auth.status"), { ...account, refresh: true });
  const refresh = () => core<QuotaGetResult>("quota.refresh", ref);
  const events: QuotaChangedEvent[] = [];
  t.after(runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  assert.equal((await refresh()).snapshot?.remaining, 61);
  slow = true;
  const pending = refresh();
  await reading;
  const logout = core(method("auth.logout"), account);
  const timeout = new AbortController();
  try {
    assert.deepEqual(await Promise.race([
      logout,
      delay(1000, "logout waited for the quota probe", { signal: timeout.signal }),
    ]), { loggedOut: true });
    assert.deepEqual(events.at(-1), { ...ref, snapshot: null });
    assert.deepEqual((await core<QuotaListResult>("quota.list", {})).items, []);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).items, []);
  } finally {
    timeout.abort();
    finish();
    await logout;
    await pending;
  }
  assert.deepEqual(await pending, { snapshot: null });
  assert.deepEqual(await core("quota.get", ref), { snapshot: null });
  assert.deepEqual(await refresh(), { snapshot: null }, "cached logs do not prove that a logged-out profile has logged in");
  assert.equal(events.length, 2);
});

test("CA-05 account status, re-login, fingerprint changes and removal clear disk and publish a null snapshot", async t => {
  const f = await setupSessions(t);
  const { core, adapter, home, runtime } = f;
  await f.confirm();
  const ref = { scope: "account", scopeId: accountId };
  const native = { scope: "account", scopeId: nativeHarnessAccountId(adapter.targetId) };
  let fingerprint: string | null | undefined;
  let login: HarnessLoginStatus = { state: "logged-in", accountLabel: "First" };
  let listener: ((event: HarnessAuthEvent) => void) | undefined;
  const quota = async (): Promise<HarnessQuotaUpdate> => ({
    checkedAt: new Date().toISOString(), source: "adapter-query", state: "ok", remaining: 42,
    ...(fingerprint && { accountFingerprint: fingerprint }),
  });
  Object.assign(adapter, {
    authStart: async () => ({ flowId: "replace-login", kind: "browser" }),
    onAuthEvent: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; },
    authLogout: async () => ({ loggedOut: true }),
    loginStatus: async () => login,
    readQuotaOffline: quota,
  });
  const events: QuotaChangedEvent[] = [];
  t.after(runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const status = (accountId: string) => core(method("auth.status"), { accountId, refresh: true });
  const refresh = async (target = ref) => assert.equal((await core<QuotaGetResult>("quota.refresh", target)).snapshot?.remaining, 42);
  const assertCleared = async (target = ref) => {
    assert.ok(events.some(event => event.scope === target.scope && event.scopeId === target.scopeId && event.snapshot === null));
    assert.deepEqual(await core("quota.get", target), { snapshot: null });
    assert.deepEqual(await core("quota.list", {}), { items: [] });
    assert.deepEqual(JSON.parse(await readFile(join(home, "cache", "quota-snapshots.json"), "utf8")).items, []);
    events.length = 0;
  };
  await status(accountId);
  await refresh();
  login = { ...login, accountLabel: "Second" };
  await status(accountId);
  await assertCleared();

  await refresh();
  await core(method("auth.start"), account);
  listener!({ flowId: "replace-login", state: "completed" });
  assert.deepEqual(await core(method("auth.cancel"), account), { cancelled: false });
  await assertCleared();

  fingerprint = "a".repeat(16);
  Object.assign(adapter, { readAccountFingerprint: async () => fingerprint });
  await refresh();
  fingerprint = null;
  assert.deepEqual(await core("quota.get", ref), { snapshot: null });
  await assertCleared();

  fingerprint = "b".repeat(16);
  await refresh();
  await core(method("remove"), account);
  await assertCleared();

  await refresh(native);
  login = { state: "logged-out" };
  await status(native.scopeId);
  assert.ok(events.some(event => event.scope === "harness" && event.scopeId === "local" && event.snapshot === null));
  await assertCleared(native);
});

test("B04 switching accounts rejects unbound quota history at or before the persisted watermark", async t => {
  const f = await setupSessions(t);
  const { core, adapter, home, privateRoot, runtime } = f;
  await f.confirm();
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const ref = { scope: "account", scopeId: accountId } as const;
  const profile = join(privateRoot, "harness-accounts", adapter.targetId, accountId);
  const project = join(profile, "projects", "work");
  const transcript = join(project, "721e5a95-f66c-45c8-ba5c-33ca6b0f53bc.jsonl");
  const sample = { source: "harness-event", state: "ok", checkedAt: new Date(now - 300_000).toISOString(), remaining: 71 } as const;
  const line = JSON.stringify(sample) + "\n";
  let accountLabel = "First";
  adapter.capabilities.quotaMode = "offline";
  const read = t.mock.fn(async ({ environment, allowOnline }: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate | null> => {
    assert.equal(environment?.configDir, profile);
    return allowOnline ? null : JSON.parse(await readFile(transcript, "utf8"));
  });
  Object.assign(adapter, { readQuotaOffline: read, loginStatus: async () => ({ state: "logged-in", accountLabel }) });
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  await mkdir(project, { recursive: true });
  await writeFile(transcript, line);
  const status = () => core(method("auth.status"), { ...account, refresh: true });
  const refresh = () => core<QuotaGetResult>("quota.refresh", { ...ref, auto: true });
  const events: QuotaChangedEvent[] = [];
  t.after(runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, event => events.push(event as QuotaChangedEvent)));
  await status();
  assert.equal((await refresh()).snapshot?.remaining, 71);
  accountLabel = "Second";
  await status();
  assert.deepEqual(await core("quota.get", ref), { snapshot: null });
  const replay = await refresh();
  t.diagnostic(`remaining on initial read → clear → reread: ${events.map(event => event.snapshot?.remaining ?? "null").join(" → ")}`);
  assert.deepEqual(replay, { snapshot: null });
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0].allowOnline), [false, false, true]);
  assert.deepEqual(events.map(event => event.snapshot?.remaining ?? null), [71, null]);
  assert.equal(await readFile(transcript, "utf8"), line);

  const reloaded = new QuotaStore(home, privateRoot);
  t.after(() => reloaded.dispose());
  await reloaded.load();
  const { scope, scopeId } = ref;
  assert.equal(reloaded.get(scope, scopeId), null);
  assert.equal(reloaded.record(scope, scopeId, sample), null);
  assert.equal(reloaded.record(scope, scopeId, { ...sample, bucket: "sonnet", checkedAt: new Date(now).toISOString() }), null);
  assert.equal(reloaded.record(scope, scopeId, { ...sample, checkedAt: new Date(now + 1).toISOString(), remaining: 63 })?.remaining, 63);
});

test("B05 a failed quota cache rename is retried by the next login status check", async t => {
  const f = await setupSessions(t);
  const { core, adapter, home, privateRoot } = f;
  await f.confirm();
  const ref = { scope: "account", scopeId: accountId } as const;
  const file = join(home, "cache", "quota-snapshots.json");
  let accountLabel = "First";
  Object.assign(adapter, {
    loginStatus: async () => ({ state: "logged-in", accountLabel }),
    readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({
      state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(), remaining: 71,
    }),
  });
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const status = () => core<HarnessAccountAuthStatusResult>(method("auth.status"), { ...account, refresh: true });
  await status();
  assert.equal((await core<QuotaGetResult>("quota.refresh", ref)).snapshot?.remaining, 71);
  await f.resources["quota"].dispose();
  const disk = async () => JSON.parse(await readFile(file, "utf8")).items;
  assert.equal((await disk())[0].remaining, 71);
  const rename = fs.rename;
  let failures = 0;
  const injected = t.mock.method(fs, "rename", async (source: Parameters<typeof rename>[0], target: Parameters<typeof rename>[1]) => {
    if (target === file && failures === 0) {
      failures++;
      throw Object.assign(new Error("quota cache rename: injected EIO"), { code: "EIO" });
    }
    return rename(source, target);
  });
  syncBuiltinESMExports();
  try {
    accountLabel = "Second";
    await assert.rejects(status(), /injected EIO/);
    assert.equal(failures, 1);
    assert.deepEqual(await core("quota.get", ref), { snapshot: null });
    assert.equal((await disk())[0].remaining, 71);
    assert.equal((await status()).accountLabel, "Second");
    const items = await disk();
    const reloaded = new QuotaStore(home, privateRoot);
    await reloaded.load();
    const snapshot = reloaded.get(ref.scope, ref.scopeId);
    t.diagnostic(`first rename: EIO; retry disk entries: ${items.length}; reloaded remaining: ${snapshot?.remaining ?? "null"}`);
    assert.deepEqual(items, []);
    assert.equal(snapshot, null);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
});

test("B-3 learning the first native account label preserves verified quota", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const ref = { scope: "account", scopeId: nativeHarnessAccountId(f.adapter.targetId) } as const;
  const accountFingerprint = "a".repeat(16);
  Object.assign(f.adapter, {
    readAccountFingerprint: async () => accountFingerprint,
    loginStatus: async () => ({ state: "logged-in", accountLabel: "First", accountFingerprint }),
    readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({ state: "ok", source: "adapter-query",
      checkedAt: new Date().toISOString(), remaining: 71, accountFingerprint }),
  });
  const seeded = await f.core<QuotaGetResult>("quota.refresh", ref);
  assert.equal(seeded.snapshot?.remaining, 71);
  const status = await f.core<HarnessAccountAuthStatusResult>(method("auth.status"), { accountId: ref.scopeId, refresh: true });
  assert.equal(status.accountLabel, "First");
  assert.deepEqual(await f.core("quota.get", ref), seeded);
});

test("managed login exposes declared methods, selects the first by default and preserves legacy adapters", async t => {
  const { adapter, core, confirm } = await setupSessions(t);
  const authMethods = ["browser", "device-code"] as const;
  adapter.capabilities.authMethods = authMethods;
  const dispatched: Array<Pick<HarnessAuthStartOptions, "method" | "preferDeviceCode">> = [];
  Object.assign(adapter, {
    authStart: async ({ method, preferDeviceCode }: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> => {
      dispatched.push({ method, preferDeviceCode });
      return { flowId: "fixture", kind: method ?? "browser" };
    },
  });
  await confirm();
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const capabilities = async () => (await core<{ harnesses: { capabilities?: AdapterCapabilitySummary }[] }>("harnesses.list", {}))
    .harnesses[0].capabilities;
  assert.deepEqual((await capabilities())?.authMethods, authMethods);

  const start = (params: Record<string, unknown> = {}) => core<HarnessAuthStartResult>(method("auth.start"), { ...account, ...params });
  const cancel = () => core(method("auth.cancel"), account);
  await assert.rejects(start({ method: "invalid" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(start({ method: "terminal" }), { code: "INVALID_ARGUMENT" });
  assert.equal(dispatched.length, 0);
  assert.equal((await start()).kind, "browser");
  await cancel();
  assert.equal((await start({ method: "device-code" })).kind, "device-code");
  await cancel();

  delete adapter.capabilities.authMethods;
  assert.equal((await capabilities())?.authMethods, undefined);
  assert.equal((await start()).kind, "browser");
  await cancel();
  assert.deepEqual(dispatched, [
    { method: "browser", preferDeviceCode: false },
    { method: "device-code", preferDeviceCode: true },
    { method: undefined, preferDeviceCode: true },
  ]);
});

test("completion with an unreadable login status reports uncertainty and retains the cached account", async t => {
  const { adapter, confirm, core, runtime } = await setupSessions(t);
  let listener: ((event: HarnessAuthEvent) => void) | undefined;
  let unreadable = false;
  Object.assign(adapter, {
    onAuthEvent: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; },
    authStart: async () => ({ flowId: "fixture", kind: "browser" }),
    loginStatus: async () => {
      if (unreadable) throw unavailable("Fixture status is unreadable.");
      return { state: "logged-in", accountLabel: "Previous user" };
    },
  });
  await confirm();
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const status = () => core<HarnessAccountAuthStatusResult>(method("auth.status"), account);
  await core(method("auth.status"), { ...account, refresh: true });
  const previous = await status();
  assert.equal(previous.state, "logged-in");
  const events: HarnessAccountsChangedEvent[] = [];
  t.after(runtime.onEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event => events.push(event as HarnessAccountsChangedEvent)));

  const { flowId } = await core<HarnessAuthStartResult>(method("auth.start"), account);
  unreadable = true;
  listener?.({ flowId, state: "completed" });
  assert.deepEqual(await core(method("auth.cancel"), account), { cancelled: false });
  assert.deepEqual(events, [{ accountId, targetId: adapter.targetId, action: "auth-changed", state: "unknown", reason: "STATUS_READ_FAILED" }]);
  assert.deepEqual(await status(), previous);
});

test("a manual refresh retires a pending flow after confirming login", async t => {
  const { adapter, confirm, core, runtime } = await setupSessions(t);
  const started = t.mock.fn(async (_options: HarnessAuthStartOptions) => ({ flowId: "fixture", kind: "browser" }));
  const cancelled = t.mock.fn(async (_options: { flowId: string }) => ({ cancelled: true }));
  Object.assign(adapter, { authStart: started, authCancel: cancelled });
  await confirm();
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const start = () => core<HarnessAuthStartResult>(method("auth.start"), account);
  const refresh = () => core<HarnessAccountAuthStatusResult>(method("auth.status"), { ...account, refresh: true });
  const events: HarnessAccountsChangedEvent[] = [];
  t.after(runtime.onEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event => events.push(event as HarnessAccountsChangedEvent)));

  const { flowId } = await start();
  const { browserLauncherPath } = started.mock.calls[0].arguments[0];
  if (browserLauncherPath) assert.ok((await lstat(browserLauncherPath)).isFile());
  adapter.login = "logged-out";
  assert.equal((await refresh()).pendingFlow?.flowId, flowId);
  assert.equal(cancelled.mock.callCount(), 0);
  events.length = 0;

  adapter.login = "logged-in";
  const state = await refresh();
  assert.deepEqual([state.state, state.pendingFlow], ["logged-in", undefined]);
  assert.deepEqual(cancelled.mock.calls.map(call => call.arguments), [[{ flowId }]]);
  assert.deepEqual(events, [{ accountId, targetId: adapter.targetId, action: "auth-changed", state: "logged-in" }]);
  if (browserLauncherPath) await assert.rejects(lstat(browserLauncherPath), { code: "ENOENT" });
  await start();
});

test("managed login respects an installation that disables identity login", async t => {
  const { adapter, confirm, core } = await setupSessions(t);
  await confirm();
  const probe = adapter.probe.bind(adapter);
  t.mock.method(adapter, "probe", async (entryPath: string) => ({ ...await probe(entryPath), capabilities: { identityLogin: false } }));
  const authStart = t.mock.fn(async () => ({ flowId: "fixture", kind: "browser" }));
  Object.assign(adapter, { authStart });
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });

  await assert.rejects(core(method("auth.start"), account), { code: "NOT_SUPPORTED", details: { code: "IDENTITY_LOGIN_UNSUPPORTED" } });
  assert.equal(authStart.mock.callCount(), 0);
  const status = await core<HarnessAccountAuthStatusResult>(method("auth.status"), { ...account, refresh: true });
  assert.deepEqual([status.state, status.supported, status.reason], ["unsupported", false, "IDENTITY_LOGIN_UNSUPPORTED"]);
});

test("account sessions serialize launches, reject a previous route, and keep offline history", async t => {
  const { home, workspace, privateRoot, adapter, core, call, confirm, vault } = await setupSessions(t);
  Object.assign(adapter, { kind: "desktop" });
  const group = (await readGroup(workspace))!, member = { workspaceId: "project", memberId: "lead" };
  const create = (id: string) => core(method("create"), { id, targetId: adapter.targetId, label: id });
  await writeResource(home, "identity", "daily", document);
  await writeGroup(workspace, { ...group, members: [{ ...group.members[0], harness: undefined, identity: "daily" }] });
  const issues = () => core<IdentitiesListResult>("identities.list", {}).then(result =>
    result.identities.find(identity => identity.id === "daily")!.issues.map(issue => issue.code));
  assert.deepEqual(await issues(), ["ACCOUNT_NOT_FOUND"]);
  await create(accountId);
  assert.deepEqual(await issues(), []);
  await confirm();
  adapter.login = "logged-out";
  await assert.rejects(call("sessions.openMember", member), { code: "FAILED_PRECONDITION",
    details: { code: "LOGIN_REQUIRED", accountId, loginMode: "account" } });
  adapter.login = "logged-in";
  const open = adapter.openSession.bind(adapter);
  let running = 0, peak = 0;
  t.mock.method(adapter, "openSession", async (options: HarnessSessionOptions) => {
    peak = Math.max(peak, ++running);
    try { await delay(20); return await open(options); }
    finally { running--; }
  });
  const [saved, standalone] = await Promise.all([
    call<{ id: string; recordId: string }>("sessions.openMember", member),
    call<{ id: string }>("sessions.open", { identity: "daily", cwd: workspace }),
  ]);
  assert.equal(peak, 1);
  for (const session of [saved, standalone]) await call("harness.closeSession", { sessionId: session.id });
  await create("next");
  await writeResource(home, "identity", "daily", { ...document, accountId: "next" });
  await assert.rejects(call("sessions.resume", { ...member, recordId: saved.recordId }), { code: "FAILED_PRECONDITION", details: {
    code: "SESSION_ROUTE_CHANGED", previousRoute: { mode: "account", accountId }, currentRoute: { mode: "account", accountId: "next" },
  } });
  await core(method("remove"), account);
  const read = t.mock.method(adapter, "readHistory");
  await call("sessions.history", { recordId: saved.recordId });
  assert.equal(read.mock.calls[0].arguments[0].environment?.configDir,
    join(privateRoot, "account-profiles", adapter.targetId, "members", "project", "lead", accountId));
  for (const caller of [owner, { callerKind: "member" as const, callerId: "lead" }])
    await assert.rejects(core(method("auth.status"), account, caller), { code: "FORBIDDEN" });
  for (const scope of ["identity", "gateway", "host"] as const) {
    await vault.oauthSet(scope, "daily", scope + "-fixture");
    const key = "oauth/" + scope + "/daily";
    for (const [action, params] of [
      ["readOwn", { key }], ["status", { keys: [key] }], ["set", { key, value: "overwrite" }], ["delete", { key }],
    ] as const) await assert.rejects(core("secrets." + action, params, owner), { code: "FORBIDDEN" });
    assert.equal(vault.oauthRead(scope, "daily"), scope + "-fixture");
  }
});

test("pool members switch at the next turn, preserve the live session on failure and resume by account", async t => {
  const { home, workspace, privateRoot, adapter, core, call, confirm, chase, runtime } = await setupSessions(t);
  let switchedRecord: string | undefined;
  t.after(runtime.onEvent("harness.session.event", payload => {
    const { event, recordId } = payload as { event: HarnessTurnEvent; recordId?: string };
    if (event.type === "notice" && event.code === "ACCOUNT_POOL_SWITCHED") switchedRecord = recordId;
  }));
  // Exercise the session service through the desktop fixture, independent of macOS CLI sandbox setup.
  Object.assign(adapter, { kind: "desktop" });
  const { targetId } = adapter, member = { workspaceId: "project", memberId: "lead" };
  await confirm();
  await core(method("update"), { accountId: nativeHarnessAccountId(targetId), enabled: false });
  for (const id of ["first", "next"]) {
    await core(method("create"), { id, targetId, label: id });
    await core(method("auth.status"), { accountId: id, refresh: true });
  }
  const { id: identity } = await core<{ id: string }>("identities.derive", {
    id: "pool", name: "Pool", source: { kind: "harness", harnessId: "local" }, route: { mode: "account-pool" },
  });
  const group = (await readGroup(workspace))!;
  await writeGroup(workspace, { ...group, members: [{ ...group.members[0], harness: undefined, identity }] });
  const profile = (id: string) => memberAccountProfile(privateRoot, targetId, "project", "lead", id);
  const location = adapter.resolveLocation.bind(adapter);
  t.mock.method(adapter, "resolveLocation", async (options: Parameters<typeof location>[0]) => {
    const resolved = await location(options);
    return options.harnessDir && options.identityProfileDir ? { ...resolved,
      environment: { configDir: options.harnessDir, accountDir: options.identityProfileDir },
    } : resolved;
  });
  adapter.historyRows = [
    { id: "hidden", role: "system", parts: [{ type: "text", text: "private system instructions" }] },
    { id: "previous", role: "user", parts: [{ type: "text", text: "check the previous result\napi_key=fixture-secret\n" +
      'tool --token "fixture token value" --api-key fixture-key-value --password fixture-password --secret fixture-cli-secret ' +
      '--authorization "Bearer fixture-authorization"\nAWS_SECRET_ACCESS_KEY=fixture-aws-value' }] },
  ];
  const readHistory = adapter.readHistory.bind(adapter);
  const read = t.mock.method(adapter, "readHistory", async (options: Parameters<typeof readHistory>[0]) =>
    options.environment?.configDir === profile("next") &&
      options.environment.accountDir === join(privateRoot, "harness-accounts", targetId, "next")
      ? readHistory(options) : { messages: [], truncated: false });
  const sensitiveText = /fixture-secret|fixture token value|fixture-key-value|fixture-password|fixture-cli-secret|fixture-authorization|fixture-aws-value|private system instructions/;
  let signalStarted!: () => void, releaseFirst!: () => void, failNext = false;
  let retryableError = false, interruptions = 0;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const hold = new Promise<void>(resolve => { releaseFirst = resolve; });
  const sent: Array<[string | undefined, string]> = [], closed: Array<string | undefined> = [];
  const events: HarnessTurnEvent[] = [];
  t.after(chase.onSessionEvent((_id, event) => events.push(event)));
  const open = adapter.openSession.bind(adapter);
  t.mock.method(adapter, "openSession", async (options: HarnessSessionOptions) => {
    const configDir = options.environment?.configDir;
    if (failNext && configDir === profile("next")) throw unavailable("fixture account launch failed");
    const session = await open(options), send = session.send.bind(session), close = session.close.bind(session);
    const status = session.status.bind(session);
    session.status = async () => retryableError && configDir === profile("first") ? { ...await status(), state: "error" } : status();
    session.interrupt = async () => { interruptions++; };
    session.send = async (text, sendOptions) => {
      sent.push([configDir, text]);
      if (text === "first turn") { signalStarted(); await hold; }
      return send(text, sendOptions);
    };
    session.close = async () => { closed.push(configDir); await close(); };
    return session;
  });
  type Open = { id: string; recordId: string; nativeSessionId: string };
  const initial = await call<Open>("sessions.openMember", member);
  const send = (text: string) => call("harness.send", { sessionId: initial.id, text });
  const first = send("first turn");
  await started;
  try {
    await core(method("setPrimary"), { accountId: "next" });
    assert.equal(closed.length, 0);
    await call("harness.interrupt", { sessionId: initial.id });
    assert.equal(interruptions, 1);
  } finally { releaseFirst(); }
  await first;

  failNext = true;
  await assert.rejects(send("failed switch"), { code: "UNAVAILABLE" });
  assert.equal(chase.getSession(initial.id, callerKey(owner))?.nativeSessionId, initial.nativeSessionId);
  assert.equal(closed.length, 0);
  failNext = false;
  retryableError = true;
  const skill = await putSkill(home, "updated-pool-tool", { files: { "SKILL.md": "# Updated pool tool" } }, {});
  const refreshedGroup = (await readGroup(workspace))!;
  await writeGroup(workspace, { ...refreshedGroup, sharedTools: [{ kind: "skill", id: skill.id }] });
  await send("next turn");
  assert.deepEqual(closed, [profile("first")]);
  assert.deepEqual(adapter.opened.at(-1)?.skills?.map(value => value.name), [skill.id]);
  assert.equal(sent.at(-1)?.[0], profile("next"));
  assert.match(sent.at(-1)![1], /check the previous result[\s\S]*next turn/);
  assert.doesNotMatch(sent.at(-1)![1], sensitiveText);
  assert.equal(events.filter(e => e.type === "notice" && e.code === "ACCOUNT_POOL_SWITCHED").length, 1);
  assert.ok(events.every(e => e.type !== "session-closed"));
  assert.equal((await call<Array<{ id: string }>>("harness.listSessions", {}))[0].id, initial.id);
  const index = (await readSessionIndex(workspace, "lead"))!;
  const successor = index.records.find(record => record.id === index.current)!;
  assert.equal(switchedRecord, successor.id);
  assert.deepEqual((({ route, resolvedAccountId, predecessorRecordId }) => ({ route, resolvedAccountId, predecessorRecordId }))(
    successor["x-vortex"] as Record<string, unknown>), {
    route: { mode: "account-pool" }, resolvedAccountId: "next", predecessorRecordId: initial.recordId,
  });

  await call("harness.closeSession", { sessionId: initial.id });
  const resume = () => call<Open>("sessions.resume", { ...member, recordId: successor.id });
  const same = await resume();
  assert.equal(same.nativeSessionId, successor.nativeSessionId);
  await call("harness.closeSession", { sessionId: same.id });
  await core(method("setPrimary"), { accountId: "first" });
  const switched = await resume();
  assert.notEqual(switched.recordId, successor.id);
  assert.equal(adapter.opened.at(-1)?.action, "new");
  await call("harness.send", { sessionId: switched.id, text: "resumed turn" });
  assert.match(sent.at(-1)![1], /check the previous result[\s\S]*resumed turn/);
  assert.doesNotMatch(sent.at(-1)![1], sensitiveText);
  assert.equal(sent.at(-1)?.[0], profile("first"));
  assert.equal(read.mock.callCount(), 1);
  await call("harness.closeSession", { sessionId: switched.id });
  await rm(join(privateRoot, "harness-accounts", targetId, "next"), { recursive: true });
  const withoutHistory = await resume();
  await call("harness.send", { sessionId: withoutHistory.id, text: "resume without old profile" });
  assert.equal(sent.at(-1)?.[1], "resume without old profile");
  assert.equal(read.mock.callCount(), 1);
});

test("pool replacement stops before history or dispatch if the engine or member assignment changes", async t => {
  const f = await setupPool(t, true);
  const original = await f.open();
  const session = f.chase.requireSession(original.id, callerKey(owner));
  const history = t.mock.fn(async () => ({ messages: [], truncated: false }));
  const send = t.mock.fn(session.send.bind(session));
  session.history = history;
  session.send = send;
  const other = new FakeAdapter(f.adapter.nativeDir, "other-fixture-cli");
  f.chase.registerAdapter(other);
  await writeResource(f.home, "harness", "other", { specVersion: "1", id: "other", targetId: other.targetId, entryPath: f.entryPath });
  await f.core(method("setPrimary"), { accountId: "next" });
  const dispatch = () => f.call("harness.send", { sessionId: original.id, text: "fixture request" });
  await writeResource(f.home, "identity", "pool", { ...poolDocument, harness: "other" });
  await assert.rejects(dispatch(), { code: "FAILED_PRECONDITION", details: { code: "LOCATION_REMOVED" } });
  assert.equal(other.opened.length, 0);

  await writeResource(f.home, "identity", "pool", poolDocument);
  const group = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...group, leadMemberId: "other", members: [{ ...group.members[0], id: "other" }] });
  await assert.rejects(dispatch(), { code: "NOT_FOUND", details: { code: "MEMBER_NOT_FOUND", memberId: "lead" } });
  assert.equal(history.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(f.adapter.opened.length, 1);
  assert.equal(f.chase.getSession(original.id, callerKey(owner)), session);
});

test("a disabled pool blocks messages and native commands before adapter dispatch", async t => {
  const f = await setupPool(t);
  f.adapter.capabilities.nativeCommands = [{ name: "review", dispatch: "rpc" }];
  const original = await f.open();
  const session = f.chase.requireSession(original.id, callerKey(owner));
  const send = t.mock.fn(session.send.bind(session));
  session.send = send;
  const command = t.mock.fn(async () => send("native review"));
  session.invokeCommand = command;
  for (const id of ["first", "next"]) await f.core(method("update"), { accountId: id, enabled: false });
  await assert.rejects(f.call("harness.send", { sessionId: original.id, text: "fixture" }), error =>
    isVortexError(error) && error.code === "FAILED_PRECONDITION" && error.details?.code === "ACCOUNT_POOL_EXHAUSTED");
  await assert.rejects(f.call("harness.command", { sessionId: original.id, name: "review" }), { code: "FAILED_PRECONDITION" });
  assert.equal(send.mock.callCount(), 0);
  assert.equal(command.mock.callCount(), 0);
});

test("same-slot reauthentication replaces the connection and only the new fingerprint supplies quota", async t => {
  const f = await setupPool(t);
  const a = "a".repeat(16), b = "b".repeat(16), spare = "c".repeat(16);
  let firstFingerprint: string | null = a;
  const fingerprintAt = (configDir?: string) => basename(configDir ?? "") === "first" ? firstFingerprint : spare;
  Object.assign(f.adapter, { readAccountFingerprint: async ({ environment }: { environment?: { configDir?: string } } = {}) =>
    fingerprintAt(environment?.configDir) });
  t.mock.method(f.adapter, "loginStatus", async ({ environment }: Parameters<typeof f.adapter.loginStatus>[0]) => {
    const accountFingerprint = fingerprintAt(environment.configDir);
    return accountFingerprint ? { state: "logged-in", accountFingerprint } as const : { state: "logged-out" } as const;
  });
  const listeners: Array<(update: HarnessQuotaUpdate) => void> = [];
  const open = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    const session = await open(options);
    session.onQuota = listener => { listeners.push(listener); return () => {}; };
    return session;
  });
  const original = await f.open();
  const send = () => f.call("harness.send", { sessionId: original.id, text: "fixture" });
  const quotaRef = { scope: "account", scopeId: "first" };
  const quota = (accountFingerprint: string, remaining: number): HarnessQuotaUpdate =>
    ({ accountFingerprint, remaining, source: "harness-event", state: "ok", checkedAt: new Date().toISOString() });
  const read = async () => (await f.core<QuotaGetResult>("quota.get", quotaRef)).snapshot?.remaining;
  await send();
  listeners[0](quota(a, 4));
  assert.equal(await read(), 4);
  firstFingerprint = b;
  await f.core(method("auth.status"), { accountId: "first", refresh: true });
  assert.equal(f.chase.sessionQuotaScope(original.id), undefined);
  await send();
  assert.equal(f.adapter.opened.length, 2);
  assert.deepEqual(f.chase.sessionQuotaScope(original.id), { ...quotaRef, accountFingerprint: b });
  listeners[1](quota(b, 7));
  listeners[0](quota(a, 92));
  listeners[1](quota(a, 95));
  assert.equal(await read(), 7);
  await send();
  assert.equal(f.adapter.opened.length, 2);
  firstFingerprint = null;
  await send();
  assert.equal(f.chase.sessionQuotaScope(original.id)?.scopeId, "next");
  assert.equal((await f.core<HarnessAccountAuthStatusResult>(method("auth.status"), { accountId: "first" })).state, "logged-out");
});

test("interrupt cancels a pending pool switch and a lazy successor can still bind on retry", { timeout: 5000 }, async t => {
  const f = await setupPool(t, true);
  let started!: () => void, continueOpen!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { continueOpen = resolve; });
  t.after(() => continueOpen());
  const open = f.adapter.openSession.bind(f.adapter), dispatched: string[] = [];
  const claimSession = f.vault.claimSession.bind(f.vault);
  t.mock.method(f.vault, "claimSession", async (key: string, caller: string) => {
    if (f.adapter.opened.length === 2) { started(); await hold; }
    return claimSession(key, caller);
  });
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions): Promise<HarnessSession> => {
    const session = await open(options);
    let native = f.adapter.opened.length === 2 ? session.nativeSessionId : options.nativeSessionId ?? null;
    return { ...session,
      get nativeSessionId() { return native; },
      status: async () => ({ state: "idle" as const, nativeSessionId: native }),
      send: async (text, sendOptions) => {
        dispatched.push(text);
        const result = await session.send(text, sendOptions);
        native = result.nativeSessionId;
        return result;
      },
    };
  });
  const first = await f.open();
  const old = f.chase.getSession(first.id, callerKey(owner));
  assert.equal(first.nativeSessionId, null);
  await f.core(method("setPrimary"), { accountId: "next" });
  const send = (text: string) => f.call<HarnessTurnResult>("harness.send", { sessionId: first.id, text });
  const cancelled = send("cancel before dispatch");
  await pending;
  try { await f.call("harness.interrupt", { sessionId: first.id }); }
  finally { continueOpen(); }
  assert.equal((await cancelled).accepted, false);
  assert.equal(f.chase.getSession(first.id, callerKey(owner)), old);
  assert.deepEqual(dispatched, []);
  assert.equal(await readSessionIndex(f.workspace, "lead"), undefined);
  const sent = await send("first delivered turn");
  assert.equal(sent.accepted, true);
  assert.deepEqual(dispatched, ["first delivered turn"]);
  const index = (await readSessionIndex(f.workspace, "lead"))!;
  const saved = index.records.find(record => record.id === index.current)!;
  assert.equal(saved.nativeSessionId, sent.nativeSessionId);
  assert.notEqual(saved.id, first.recordId);
  await assert.rejects(f.records.save({ ...saved, id: "competing-record" }, owner, f.workspace, {
    root: f.workspace, memberId: "lead", previousRecordId: first.recordId,
  }), { code: "CONFLICT" });
  await f.call("harness.closeSession", { sessionId: first.id });
  const resumed = await f.call<OpenedPoolSession>("sessions.resume", { ...poolMember, recordId: saved.id });
  assert.equal(resumed.nativeSessionId, sent.nativeSessionId);
});

test("standalone sessions and location recovery select the same pool account using the inherited model", async t => {
  const { home, entryPath, adapter, core, call, confirm, open } = await setupPool(t);
  const model = "gemini-4-neon", targetId = adapter.targetId;
  await writeResource(home, "harness", "local", { id: "local", targetId, entryPath, defaultModel: model });
  await confirm();
  const checkedAt = new Date().toISOString();
  const resetAt = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const reports = {
    first: { state: "exhausted", source: "adapter-query", checkedAt, windows: [
      { key: "gemini-5h", bucket: "gemini", usedPercent: 15, resetsAt: resetAt(1) },
      { key: "3p-5h", bucket: "3p", usedPercent: 100, resetsAt: resetAt(2) },
    ] },
    next: { state: "ok", source: "adapter-query", checkedAt, windows: [
      { key: "gemini-5h", bucket: "gemini", usedPercent: 50, resetsAt: resetAt(3) },
      { key: "3p-5h", bucket: "3p", usedPercent: 60, resetsAt: resetAt(4) },
    ] },
  } satisfies Record<string, HarnessQuotaUpdate>;
  const recover = t.mock.fn(async ({ action }: HarnessRecoverOptions) => ({ action, recovered: true }));
  Object.assign(adapter.capabilities, { recoveryActions: ["reload-mcp"] });
  Object.assign(adapter, { recover, resolveModelQuotaBuckets: (value: string) => value === model ? ["gemini"] : undefined,
    readQuotaOffline: async ({ environment }: { environment?: { configDir?: string } }) =>
      basename(environment?.configDir ?? "") === "first" ? reports.first : reports.next });
  for (const id of ["first", "next"]) await core("quota.refresh", { scope: "account", scopeId: id });
  const session = await open();
  await call("harness.closeSession", { sessionId: session.id });
  await core("locations.recover", { identity: "pool", action: "reload-mcp" }, owner);
  assert.equal(basename(adapter.opened.at(-1)?.environment?.configDir ?? ""), "first");
  assert.equal(basename(recover.mock.calls[0].arguments[0].environment?.configDir ?? ""), "first");
  assert.equal(adapter.loginChecks.at(-1)?.model, model);
});

test("F-02 Spark throttles only Spark while account-wide throttling and empty credits block paid selection", { timeout: 10_000 }, async t => {
  const f = await setupPool(t), { targetId } = f.adapter;
  const codex = "gpt-5.4", spark = "gpt-5.3-codex-spark";
  Object.assign(f.adapter, { kind: "desktop", resolveModelQuotaBuckets: (model: string) =>
    model === spark ? ["spark"] : model === codex ? ["codex"] : undefined });
  await f.core(method("update"), { accountId: "next", enabled: false });
  const open = f.adapter.openSession.bind(f.adapter);
  let pushQuota!: (update: HarnessQuotaUpdate) => void;
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => {
    const session = await open(options);
    session.onQuota = listener => { pushQuota = listener; return () => {}; };
    return session;
  });
  await f.open();

  const now = Date.now(), at = (offset: number) => new Date(now + offset).toISOString();
  const observe = (report: HarnessQuotaUpdate) => new Promise<void>(resolve => {
    const off = f.runtime.onEvent(CORE_QUOTA_CHANGED_EVENT, payload => {
      const event = payload as QuotaChangedEvent;
      if (event.scope === "account" && event.scopeId === "first" && event.snapshot?.checkedAt === report.checkedAt) {
        off();
        resolve();
      }
    });
    t.after(off);
    pushQuota(report);
  });
  const resolvePool = (model?: string) =>
    f.core<HarnessAccountPoolDecision>(method("pool.resolve"), { targetId, ...(model && { model }) });
  const candidate = (decision: HarnessAccountPoolDecision) => decision.candidates.find(row => row.accountId === "first")!;
  const shared = { key: "5h", usedPercent: 100, resetsAt: at(60_000) };
  const sparkLimit = { key: "spark-5h", bucket: "spark", status: "exhausted", resetsAt: at(120_000) } as const;
  const paid = { source: "harness-event", state: "low", remaining: 15, unit: "credits",
    paidCreditsAvailable: true, paidCreditsFallback: true, windows: [shared] } satisfies Omit<HarnessQuotaUpdate, "checkedAt">;
  await observe({ ...paid, checkedAt: at(0) });
  const sparkError = { source: "runtime-error", state: "exhausted", remaining: 0, windows: [sparkLimit] } satisfies Omit<HarnessQuotaUpdate, "checkedAt">;
  await observe({ ...sparkError, checkedAt: at(1) });

  const ordinary = await Promise.all([resolvePool(codex), resolvePool()]);
  assert.deepEqual(ordinary.map(decision => [decision.selectedAccountId, candidate(decision).tier, decision.fallbackUsed]),
    [["first", "paid-credits", true], ["first", "paid-credits", true]]);
  const { snapshot } = await f.core<QuotaGetResult>("quota.get", { scope: "account", scopeId: "first" });
  assert.deepEqual([snapshot?.source, snapshot?.state, snapshot?.paidCreditsFallback, snapshot?.remaining],
    ["harness-event", "low", true, 15]);
  const blocked = await resolvePool(spark);
  assert.deepEqual([blocked.exhausted, candidate(blocked).tier, blocked.earliestResetAt], [true, "cooldown", sparkLimit.resetsAt]);

  await observe({ source: "runtime-error", state: "exhausted", checkedAt: at(2), resetsAt: at(30_000), message: "HTTP 429" });
  for (const model of [codex, spark, undefined]) {
    const decision = await resolvePool(model);
    assert.deepEqual([decision.exhausted, decision.fallbackUsed, candidate(decision).tier, decision.earliestResetAt],
      [true, false, "cooldown", at(30_000)]);
  }
  await assert.rejects(f.open(), { code: "FAILED_PRECONDITION", details: {
    code: "ACCOUNT_POOL_EXHAUSTED", targetId, earliestResetAt: at(30_000), candidates: (await resolvePool()).candidates,
  } });

  await observe({ ...paid, checkedAt: at(3), state: "exhausted", remaining: 0, paidCreditsAvailable: undefined,
    paidCreditsFallback: undefined, windows: [shared, sparkLimit] });
  for (const model of [codex, spark, undefined]) {
    const decision = await resolvePool(model);
    assert.deepEqual([decision.exhausted, decision.fallbackUsed, candidate(decision).tier], [true, false, "exhausted"]);
  }
});

test("standalone pool skips accounts found logged out and reports their next eligible reset", async t => {
  const { home, privateRoot, workspace, adapter, core, call, confirm } = await setupSessions(t);
  const { targetId } = adapter;
  await confirm();
  await writeResource(home, "identity", "pool", { specVersion: "1", harness: "local", accountPool: true });
  for (const id of ["first", "next"]) {
    await core(method("create"), { id, targetId, label: id });
    await core(method("auth.status"), { accountId: id, refresh: true });
  }
  t.mock.method(adapter, "loginStatus", async ({ environment }: Parameters<typeof adapter.loginStatus>[0]) =>
    ({ state: environment.configDir === adapter.nativeDir || basename(environment.configDir ?? "") === "first"
      ? "logged-out" : "logged-in" } as const));
  const open = () => call<{ id: string }>("sessions.open", { identity: "pool", cwd: workspace }, host);
  const session = await open();
  const profile = poolAccountProfile(home, targetId, "pool", "next");
  assert.ok((await lstat(profile)).isDirectory());
  assert.ok((await accountQuotaProfiles(privateRoot, { targetId, id: "next" }, home)).includes(profile));
  for (const accountId of [nativeHarnessAccountId(targetId), "first"])
    assert.equal((await core<HarnessAccountAuthStatusResult>(method("auth.status"), { accountId })).state, "logged-out");
  await call("harness.closeSession", { sessionId: session.id }, host);
  const resetsAt = new Date(Date.now() + 60_000).toISOString();
  Object.assign(adapter, { readQuotaOffline: async () => ({ state: "exhausted", source: "adapter-query", checkedAt: new Date().toISOString(),
    windows: [{ key: "5h", usedPercent: 100, resetsAt }] }) });
  await core("quota.refresh", { scope: "account", scopeId: "next" });
  const decision = await core<HarnessAccountPoolDecision>(method("pool.resolve"), { targetId });
  assert.equal(decision.earliestResetAt, resetsAt);
  await assert.rejects(open(), { code: "FAILED_PRECONDITION", details: {
    code: "ACCOUNT_POOL_EXHAUSTED", targetId, earliestResetAt: resetsAt, candidates: decision.candidates,
  } });
});

test("fixed-account 2-level profiles are scanned only for identities bound to that account", async t => {
  const { home, privateRoot, workspace, adapter, core, call, confirm } = await setupSessions(t);
  const { targetId } = adapter;
  await confirm();
  for (const id of ["work", "other"]) {
    await core(method("create"), { id, targetId, label: id });
    await core(method("auth.status"), { accountId: id, refresh: true });
  }
  // Fixed-account identities without a project member: CLI workbench / plain chats write 2-level profiles.
  await writeResource(home, "identity", "fixed-work", { specVersion: "1", harness: "local", accountId: "work" });
  await writeResource(home, "identity", "fixed-other", { specVersion: "1", harness: "local", accountId: "other" });
  for (const identity of ["fixed-work", "fixed-other"]) {
    const opened = await call<{ id: string }>("sessions.open", { identity, cwd: workspace }, host);
    await call("harness.closeSession", { sessionId: opened.id }, host);
  }
  const fixedDir = join(accountProfilesPath(home), targetId, "fixed-work");
  const otherDir = join(accountProfilesPath(home), targetId, "fixed-other");
  assert.ok((await lstat(fixedDir)).isDirectory(), "2-level fixed profile must exist");

  // Direct helper: the bound identity's 2-level profile is returned; unbound ones are never swept.
  assert.ok((await accountQuotaProfiles(privateRoot, { targetId, id: "work" }, home, ["fixed-work"])).includes(fixedDir));
  const unbound = await accountQuotaProfiles(privateRoot, { targetId, id: "work" }, home, []);
  assert.equal(unbound.includes(fixedDir), false);
  assert.equal(unbound.includes(otherDir), false);

  // quota.refresh reads the 2-level fixed profile for `work` and never the one belonging to `other`.
  const seen: Array<string[] | undefined> = [];
  Object.assign(adapter, { readQuotaOffline: async ({ extraDirs }: { extraDirs?: string[] }) => {
    seen.push(extraDirs);
    return { state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(), remaining: 42 };
  } });
  const refreshed = await core<QuotaGetResult>("quota.refresh", { scope: "account", scopeId: "work" });
  assert.equal(refreshed.snapshot?.remaining, 42);
  assert.ok(seen.at(-1)?.includes(fixedDir), "bound fixed identity 2-level profile must be scanned");
  assert.equal(seen.at(-1)?.includes(otherDir), false, "other account's 2-level profile must not be swept");
});

test("W10-35 refresh leaves a browser re-login pending until the fingerprint changes", async t => {
  const { adapter, confirm, core } = await setupSessions(t);
  let accountFingerprint = "a".repeat(16);
  const cancelled = t.mock.fn(async () => ({ cancelled: true }));
  Object.assign(adapter, { authStart: async () => ({ flowId: "again", kind: "browser" }), authCancel: cancelled,
    loginStatus: async () => ({ state: "logged-in", accountFingerprint }) });
  await confirm();
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const status = (refresh: boolean) => core<HarnessAccountAuthStatusResult>(method("auth.status"), { ...account, refresh });
  await status(true);
  await core(method("auth.start"), account);
  assert.equal((await status(true)).pendingFlow?.flowId, "again");
  assert.equal(cancelled.mock.callCount(), 0);
  assert.equal((await status(false)).state, "logged-in");
  accountFingerprint = "b".repeat(16);
  assert.equal((await status(true)).pendingFlow, undefined);
});

test("W10-35 the first fingerprint seen during browser re-login does not confirm a switch", async t => {
  const { adapter, confirm, core } = await setupSessions(t);
  let accountFingerprint: string | undefined;
  const cancelled = t.mock.fn(async () => ({ cancelled: true }));
  Object.assign(adapter, { authStart: async () => ({ flowId: "again", kind: "browser" }), authCancel: cancelled,
    loginStatus: async () => ({ state: "logged-in", accountFingerprint }) });
  await confirm();
  await core(method("create"), { id: accountId, targetId: adapter.targetId, label: "Work" });
  const refresh = () => core<HarnessAccountAuthStatusResult>(method("auth.status"), { ...account, refresh: true });
  assert.equal((await refresh()).state, "logged-in");
  await core(method("auth.start"), account);
  accountFingerprint = "a".repeat(16);
  assert.equal((await refresh()).pendingFlow?.flowId, "again");
  assert.equal(cancelled.mock.callCount(), 0);
});
