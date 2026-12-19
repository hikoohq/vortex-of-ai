import * as assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  HARNESS_ACCOUNTS_CHANGED_EVENT, callerKey, isVortexError, unavailable, type HarnessAccountAuthStatusResult, type HarnessAccountsChangedEvent, type HarnessAccountsListResult,
  type HarnessAccountPoolDecision, type HarnessAccountPoolRefreshResult, type HarnessAccountsOrderResult, type HarnessTurnEvent,
  type AdapterCapabilitySummary, type HarnessAuthEvent, type HarnessAuthStartOptions, type HarnessAuthStartResult,
  type HarnessLoginStatus, type HarnessQuotaUpdate, type HarnessRecoverOptions, type HarnessSession, type HarnessSessionOptions,
  type HarnessTurnResult, type IdentitiesListResult, type QuotaGetResult,
} from "@hikoo-core/ai-law-contracts";
import { putSkill, readGroup, readSessionIndex, removeResource, writeGroup, writeResource } from "@hikoo-core/ai-scroll-spec";
import { packRelease, sandbox } from "./daemon-fixture.js";
import { accountProfilesPath, accountQuotaProfiles, memberAccountProfile, poolAccountProfile } from "../session-helpers.js";
import { host, owner, setupSessions } from "./session-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";

const method = (suffix: string) => "harnessAccounts." + suffix;
const accountId = "work";
const account = { accountId };
const document = { specVersion: "1", harness: "local", accountId };
const poolDocument = { specVersion: "1", harness: "local", accountPool: true };
const poolMember = { workspaceId: "project", memberId: "lead" };
type OpenedPoolSession = { id: string; recordId: string; nativeSessionId: string | null };

async function setupPool(t: TestContext, member = false) {
  const f = await setupSessions(t);
  await f.confirm();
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

test("account pool normalizes legacy ranks and atomically reorders an enabled primary", async t => {
  const { privateRoot, adapter, core, runtime } = await setupSessions(t);
  const { targetId } = adapter;
  const registry = join(privateRoot, "harness-accounts", "registry.json");
  await core(method("create"), { id: "first", targetId, label: "First" });
  await core(method("create"), { id: "second", targetId, label: "Second" });
  const legacy = JSON.parse(await readFile(registry, "utf8")).map(({ priority, enabled, ...row }: Record<string, unknown>) => row);
  await writeFile(registry, JSON.stringify(legacy));
  const list = () => core<HarnessAccountsListResult>(method("list"), { targetId });
  assert.deepEqual((await list()).accounts.map(({ id, rank, enabled }) => [id, rank, enabled]),
    [["first", 1, true], ["second", 2, true]]);
  await assert.rejects(core(method("update"), { accountId: "second" }), { code: "INVALID_ARGUMENT" });
  await core(method("update"), { accountId: "second", enabled: false });
  const reorder = (accountIds: string[]) => core<HarnessAccountsOrderResult>(method("reorder"), { targetId, accountIds });
  for (const ids of [["first"], ["first", "first"], ["first", "foreign"]])
    await assert.rejects(reorder(ids), { code: "INVALID_ARGUMENT" });
  assert.equal((await list()).accounts[0].id, "first");
  const events: HarnessAccountsChangedEvent[] = [];
  t.after(runtime.onEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event => events.push(event as HarnessAccountsChangedEvent)));
  assert.deepEqual((await reorder(["second", "first"])).accounts.map(({ id, enabled }) => [id, enabled]),
    [["second", false], ["first", true]]);
  const result = await core<HarnessAccountsOrderResult>(method("setPrimary"), { accountId: "second" });
  assert.deepEqual(result.accounts.map(({ id, rank, enabled }) => [id, rank, enabled]),
    [["second", 1, true], ["first", 2, true]]);
  assert.equal(JSON.parse(await readFile(registry, "utf8"))[0].enabled, true);
  assert.deepEqual(events.map(({ action }) => action), ["reordered", "reordered"]);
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
  assert.deepEqual(result.results.map(row => [row.accountId, row.snapshot?.state, row.error]),
    [["one", "ok", undefined], ["two", "ok", undefined], ["three", "ok", undefined], ["four", undefined, "FAILED_PRECONDITION"]]);
  assert.equal(result.pool.selectedAccountId, "one");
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
  assert.deepEqual((await core<HarnessAccountsListResult>(method("list"), {})).accounts.map(row => [row.id, row.label, row.quota]),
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
  assert.deepEqual((await core<HarnessAccountsListResult>(method("list"), {})).accounts[0].usedBy, usedBy);
  await assert.rejects(core(method("remove"), account), {
    code: "FAILED_PRECONDITION", details: { code: "ACCOUNT_IN_USE", accountId, usedBy },
  });
  await writeResource(home, "identity", "daily", { ...document, accountId: undefined });
  assert.deepEqual(await core(method("remove"), account), { removed: true });
  await assert.rejects(lstat(dir), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await readFile(join(root, "registry.json"), "utf8")), []);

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
  const { accounts } = await core<HarnessAccountsListResult>(method("list"), {});
  assert.deepEqual(accounts[0].pendingFlow, { flowId: flow.flowId, state: "pending", startedAt: flow.startedAt });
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
  const { home, workspace, privateRoot, adapter, core, call, confirm, chase } = await setupSessions(t);
  // Exercise the session service through the desktop fixture, independent of macOS CLI sandbox setup.
  Object.assign(adapter, { kind: "desktop" });
  const { targetId } = adapter, member = { workspaceId: "project", memberId: "lead" };
  await confirm();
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
    ({ state: basename(environment.configDir ?? "") === "first" ? "logged-out" : "logged-in" } as const));
  const open = () => call<{ id: string }>("sessions.open", { identity: "pool", cwd: workspace }, host);
  const session = await open();
  const profile = poolAccountProfile(home, targetId, "pool", "next");
  assert.ok((await lstat(profile)).isDirectory());
  assert.ok((await accountQuotaProfiles(privateRoot, targetId, "next", home)).includes(profile));
  assert.equal((await core<HarnessAccountAuthStatusResult>(method("auth.status"), { accountId: "first" })).state, "logged-out");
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
  assert.ok((await accountQuotaProfiles(privateRoot, targetId, "work", home, ["fixed-work"])).includes(fixedDir));
  const unbound = await accountQuotaProfiles(privateRoot, targetId, "work", home, []);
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
