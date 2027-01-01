import { strict as assert } from "node:assert";
import { lstat, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { callerKey, DETAIL_CODES, nativeHarnessAccountId, supportsEmbeddedTerminal } from "@hikoo-core/ai-law-contracts";
import type {
  HarnessAdapter, HarnessSessionOptions, HarnessTuiConnection, HarnessTuiPrepareOptions, OpenTuiResult,
  PluginManifest, TerminalOpenOptions,
} from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { adapterMethods } from "@hikoo-core/ai-tide-core/adapter";
import { remoteAdapter } from "../adapter-client.js";
import { PtyManager } from "../pty-manager.js";
import { poolAccountProfile } from "../session-helpers.js";
import { prepareTuiLaunch } from "../tui-launch.js";
import { temporaryDirectory } from "./daemon-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";
import { bridgeAdapter, owner, setupSessions } from "./session-fixture.js";

const tuiMethods = ["adapter.tui.prepare", "adapter.tui.cleanup"] as const;
const basicLaunch = { args: [], env: {}, mode: "resume" as const };
const basicOptions = { entryPath: process.execPath, cwd: process.cwd(), action: "new" as const };

function tuiAdapter(prepare: NonNullable<HarnessAdapter["prepareTuiLaunch"]>) {
  const adapter = new FakeAdapter(process.cwd());
  Object.assign(adapter.capabilities, { openTui: true, tuiResume: false });
  adapter.prepareTuiLaunch = prepare;
  return adapter;
}

test("the host rejects malformed launch results and releases adapter resources before the plan", async () => {
  const badOutputs: object[] = [{ command: join(process.execPath, "different") }, { cwd: join(process.cwd(), "different") },
    { mode: "attach" }, { mode: "unknown" }, { nativeSessionId: "-flag" }, { args: ["valid", null] },
    { env: { CREDENTIAL: true } }, { env: new Map() }];
  for (const output of badOutputs) {
    const released: string[] = [];
    const adapter = tuiAdapter(async () => ({ ...basicLaunch, ...output, cleanup: async () => { released.push("adapter"); } }));
    await assert.rejects(prepareTuiLaunch({ targetId: adapter.targetId, options: basicOptions,
      release: async () => { released.push("plan"); } }, adapter), { code: "INVALID_ARGUMENT" });
    assert.deepEqual(released, ["adapter", "plan"]);
  }
});

test("the host rejects invalid IDs, unresolved secrets and unsafe temporary roots before RPC", async t => {
  const cwd = await realpath(await temporaryDirectory(t, "tui-sandbox-")), alias = join(cwd, "alias");
  await symlink(cwd, alias);
  const prepare = t.mock.fn(async () => basicLaunch), adapter = tuiAdapter(prepare);
  const release = t.mock.fn(async () => {});
  const launch = (overrides: Partial<HarnessSessionOptions>) => prepareTuiLaunch({
    targetId: adapter.targetId, options: { ...basicOptions, ...overrides }, release,
  }, adapter);
  await assert.rejects(launch({ nativeSessionId: "-flag" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(launch({ action: "resume", nativeSessionId: "recorded" }),
    { code: "NOT_SUPPORTED", details: { code: "TUI_RESUME_UNSUPPORTED", targetId: adapter.targetId } });
  await assert.rejects(launch({ mcpServers: [{ name: "private", transport: "http", url: "https://example.invalid",
    headers: { Authorization: { $secretRef: "fixture", issuerPluginId: "fixture" } } }] }), { code: "FAILED_PRECONDITION" });
  const invalidEnvironments: Record<string, string>[] = [{ HIKOO_SANDBOX_TMP_ROOT: cwd },
    { HIKOO_SANDBOX_TMP_ROOT: alias, TMPDIR: cwd }, { HIKOO_SANDBOX_TMP_ROOT: cwd, TMPDIR: join(cwd, "missing") }];
  for (const env of invalidEnvironments) {
    await assert.rejects(launch({ environment: { env } }), { code: "FAILED_PRECONDITION" });
  }
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 3 + invalidEnvironments.length);
});

test("the host owns the sandbox wrapper and shares only sanitized environment and validated metadata", async t => {
  const cwd = await realpath(await temporaryDirectory(t, "tui-host-wrapper-")), tmpAlias = join(cwd, "tmp-alias");
  await symlink(cwd, tmpAlias);
  const wrapper = join(cwd, "sandbox-wrapper");
  const proxy = "http://127.0.0.1:12345", bypass = "127.0.0.1,localhost,::1";
  const hostProxy = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: bypass,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: bypass };
  const env = { HIKOO_SANDBOX_EXEC: wrapper, HIKOO_SANDBOX_WRITE_BOUNDARY: "1", HIKOO_SANDBOX_TMP_ROOT: cwd,
    TMPDIR: tmpAlias, ...hostProxy };
  const prepare = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => ({
    ...basicLaunch, args: ["--interactive"], env: { HIKOO_SANDBOX_EXEC: "spoofed-wrapper", TMPDIR: "adapter-temp", TMP: "adapter-tmp",
      NODE_USE_ENV_PROXY: "0", HTTP_PROXY: "external", no_proxy: "*", ADAPTER_SETTING: "preserved" },
    command: basicOptions.entryPath, cwd,
  }));
  const adapter = tuiAdapter(prepare);
  const launch = await prepareTuiLaunch({ targetId: adapter.targetId,
    options: { ...basicOptions, cwd, environment: { env } } }, adapter);
  const input = prepare.mock.calls[0].arguments[0];
  assert.equal(input.outerWriteBoundary, true);
  assert.equal(input.sandboxTempRoot, cwd);
  assert.deepEqual(input.options.environment?.env, { TMPDIR: tmpAlias, ...hostProxy });
  assert.equal(launch.launch.command, wrapper);
  assert.deepEqual(launch.launch.args, [basicOptions.entryPath, "--interactive"]);
  assert.deepEqual(launch.launch.env, { TMPDIR: tmpAlias, TMP: tmpAlias, TEMP: tmpAlias, ...hostProxy, ADAPTER_SETTING: "preserved" });
  await launch.cleanup();
});

test("the host fills TMPDIR and keeps cleanup idempotent even if the adapter cleanup fails", async t => {
  const root = await temporaryDirectory(t, "tui-tmpdir-"), tempDir = join(root, "created");
  const failure = new Error("cleanup failed"), release = t.mock.fn(async () => {});
  const cleanup = t.mock.fn(async () => { throw failure; });
  const adapter = tuiAdapter(async () => ({ ...basicLaunch, cleanup }));
  const options = { ...basicOptions, environment: { tempDir, env: { http_proxy: "http://127.0.0.1:12345" } } };
  const prepared = await prepareTuiLaunch({ targetId: adapter.targetId, options, release }, adapter);
  assert.equal(prepared.launch.env?.TMPDIR, tempDir);
  assert.equal(prepared.launch.env?.http_proxy, options.environment.env.http_proxy);
  assert.ok((await lstat(tempDir)).isDirectory());
  await Promise.all([assert.rejects(prepared.cleanup(), failure), assert.rejects(prepared.cleanup(), failure)]);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal(release.mock.callCount(), 1);
  const prepareError = new Error("prepare failed");
  adapter.prepareTuiLaunch = async () => { throw prepareError; };
  await assert.rejects(prepareTuiLaunch({ targetId: adapter.targetId, options, release }, adapter), prepareError);
  assert.equal(release.mock.callCount(), 2);
});

test("remote adapters omit interactive capabilities unless both methods are declared by a trusted provider", async t => {
  const { adapter, runtime } = await setupSessions(t);
  Object.assign(adapter.capabilities, { openTui: true, tuiResume: true });
  const manifest = (id: string, methods: readonly string[]): PluginManifest => ({
    id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "harness-adapter",
    capabilities: [{ name: "harness.adapter", version: 1, methods: [...methods] }],
  });
  const id = "vortex.adapter.tui-fixture";
  for (const candidate of [undefined, manifest(id, [tuiMethods[0]]), manifest(id, [tuiMethods[1]]),
    manifest("community.tui-fixture", tuiMethods), manifest("example.tui-fixture", tuiMethods)]) {
    const remote = await remoteAdapter(runtime, candidate?.id ?? id, adapter, candidate);
    assert.equal(remote.capabilities.openTui, undefined);
    assert.equal(remote.capabilities.tuiResume, undefined);
    assert.equal(remote.prepareTuiLaunch, undefined);
  }
});

test("remote TUI prep releases stateless leases and retains stateful ones through cleanup or exit", async t => {
  const f = await setupSessions(t), id = "vortex.adapter.tui-fixture";
  const cleaned = t.mock.fn(async () => {}), failure = new Error("prepare failed");
  Object.assign(f.adapter.capabilities, { openTui: true, tuiResume: true });
  f.adapter.prepareTuiLaunch = async ({ options }) => {
    if (options.nativeSessionId === "fail") throw failure;
    return { ...basicLaunch, ...(options.nativeSessionId && { cleanup: cleaned }) };
  };
  const remote = await bridgeAdapter(f, id, [...adapterMethods, ...tuiMethods]);
  const lease = f.runtime.lease.bind(f.runtime), released = t.mock.fn();
  t.mock.method(f.runtime, "lease", async (provider: string, version?: string) => {
    const active = await lease(provider, version);
    return { ...active, release: () => { released(); active.release(); } };
  });
  const prepare = (nativeSessionId?: string) => remote.prepareTuiLaunch!({ options: { ...basicOptions, nativeSessionId } });
  assert.deepEqual(await prepare(), basicLaunch);
  assert.equal(released.mock.callCount(), 1);
  await assert.rejects(prepare("fail"), failure);
  assert.equal(released.mock.callCount(), 2);

  const retained = await prepare("retained");
  assert.equal(released.mock.callCount(), 2);
  await Promise.all([retained.cleanup!(), retained.cleanup!()]);
  assert.equal(cleaned.mock.callCount(), 1);
  assert.equal(released.mock.callCount(), 3);
  const exited = await prepare("will-exit");
  await f.runtime.stop(id);
  assert.equal(released.mock.callCount(), 4);
  await exited.cleanup!();
  assert.equal(cleaned.mock.callCount(), 2);
  assert.equal(released.mock.callCount(), 4);
});

test("live TUI attachment preserves session restrictions without disclosing the child environment", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  Object.assign(f.adapter.capabilities, { tuiResume: false });
  const connection: HarnessTuiConnection = { mode: "attach", url: "http://127.0.0.1:12345", env: { CONNECTION_KEY: "fixture-private" } };
  const openSession = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => ({
    ...await openSession(options), tuiConnection: () => connection,
  }));
  const openPty = t.mock.method(PtyManager.prototype, "open", async (options: TerminalOpenOptions) => ({
    terminalId: "fixture-pty", kind: "tui" as const, title: "Fixture", cwd: options.cwd!, command: options.command,
    cols: 80, rows: 24, status: "running" as const, createdAt: new Date().toISOString(), meta: options.meta,
  }));
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (input: HarnessTuiPrepareOptions) =>
    ({ ...basicLaunch, env: input.connection!.env, mode: "attach" as const }));
  const assessed = await f.chase.openSession(f.adapter.targetId, {
    ...basicOptions, entryPath: f.entryPath, cwd: f.root, assessmentWorkspace: true,
  }, { forCallerId: callerKey(owner) });
  await assert.rejects(f.core("sessions.openTui", { sessionId: assessed.id }, owner), { code: "NOT_SUPPORTED" });
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(openPty.mock.callCount(), 0);
  await f.chase.closeSession(assessed.id, callerKey(owner));

  const active = await f.call<{ id: string; nativeSessionId: string }>("sessions.open",
    { harness: "local", cwd: f.root, omitTools: true });
  const target = { sessionId: active.id };
  assert.deepEqual(await f.core("sessions.canAttachTui", target, owner), { attachable: true });
  assert.equal(await f.chase.tuiConnection(active.id), null);
  const result = await f.core<OpenTuiResult>("sessions.openTui", target, owner);
  const input = prepare.mock.calls[0].arguments[0], env = openPty.mock.calls[0].arguments[0]?.env;
  assert.deepEqual(input.connection, connection);
  assert.equal(input.options.omitTools, true);
  assert.equal(env?.CONNECTION_KEY, connection.env.CONNECTION_KEY);
  assert.equal(env?.HTTP_PROXY, input.options.environment?.env?.HTTP_PROXY);
  assert.deepEqual([result.mode, result.nativeSessionId], ["attach", active.nativeSessionId]);
  assert.ok(!JSON.stringify(result).includes(connection.env.CONNECTION_KEY));
});

test("workbench checks the requested directory before examining CLI login",
  { skip: !supportsEmbeddedTerminal(process.platform) }, async t => {
    const f = await setupSessions(t, undefined, undefined, "fixture-cli");
    await f.confirm();
    f.adapter.login = "logged-out";
    const login = t.mock.method(f.adapter, "loginStatus");
    const open = (cwd: string) => f.core("sessions.openTui", { surface: "workbench", harness: "local", cwd });
    await assert.rejects(open(join(f.root, "missing")), {
      code: "FAILED_PRECONDITION", details: { code: DETAIL_CODES.LOCATION_REMOVED },
    });
    assert.equal(login.mock.callCount(), 0);
    await assert.rejects(open(f.root), { code: "FAILED_PRECONDITION", details: { code: DETAIL_CODES.LOGIN_REQUIRED } });
    assert.equal(login.mock.callCount(), 1);
  });

test("TUI uses the new account profile and records a successor when the pool winner changes",
  { skip: !supportsEmbeddedTerminal(process.platform) }, async t => {
    const f = await setupSessions(t, undefined, undefined, "fixture-cli");
    const { targetId } = f.adapter;
    await f.confirm();
    await writeResource(f.home, "identity", "pool", { specVersion: "1", harness: "local", accountPool: true });
    for (const id of ["first", "next"]) {
      await f.core("harnessAccounts.create", { id, targetId, label: id });
      await f.core("harnessAccounts.auth.status", { accountId: id, refresh: true });
    }
    const original = await f.call<{ id: string; recordId: string }>("sessions.open", { identity: "pool", cwd: f.root });
    await f.call("harness.closeSession", { sessionId: original.id });
    await f.core("harnessAccounts.setPrimary", { accountId: "next" });
    const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) =>
      ({ ...basicLaunch, nativeSessionId: "replacement-thread" }));
    t.mock.method(PtyManager.prototype, "open", async (options: TerminalOpenOptions) => ({
      terminalId: "fixture-pool-pty", kind: "tui" as const, title: "Fixture", cwd: options.cwd!, command: options.command,
      cols: 80, rows: 24, status: "running" as const, createdAt: new Date().toISOString(), meta: options.meta,
    }));
    const opened = await f.core<OpenTuiResult>("sessions.openTui", { recordId: original.recordId }, owner);
    const { options } = prepare.mock.calls[0].arguments[0];
    assert.equal(options.action, "new");
    assert.equal(options.nativeSessionId, undefined);
    assert.equal(options.environment?.configDir, join(f.privateRoot, "harness-accounts", targetId, "next"));
    const record = await f.records.find(opened.session.meta!.recordId!, owner);
    const metadata = record["x-vortex"] as Record<string, unknown>;
    assert.equal(record.harnessDir, poolAccountProfile(f.home, targetId, "pool", "next"));
    assert.equal(metadata.resolvedAccountId, "next");
    assert.equal(metadata.predecessorRecordId, original.recordId);
  });

test("failed Amp secretary registration discards the unbound record without a supply pool", async t => {
  const f = await setupSessions(t, undefined, undefined, "amp-cli");
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => ({ ...await open(options), nativeSessionId: null,
    status: async () => ({ state: "idle", nativeSessionId: null }),
    onEvent(fn) { fn({ type: "session-closed" }); return () => {}; } });
  await assert.rejects(f.call("sessions.open", { harness: "local", cwd: f.workspace, secretaryId: "writer" }), /Cannot register this session/);
  assert.equal((await f.records.listExternal()).length, 0);
});

for (const exit of ["kill", "natural", "unidentified", "blank"]) test("Amp first TUI turn on the original record: " + exit,
  { skip: !supportsEmbeddedTerminal(process.platform) }, async t => {
    const f = await setupSessions(t, undefined, undefined, "amp-cli");
    await f.confirm();
    const accountId = nativeHarnessAccountId(f.adapter.targetId);
    if (exit !== "natural") await f.core("supplyPools.save", { targetId: f.adapter.targetId,
      entries: [{ kind: "account", id: "acct:" + accountId, accountId, enabled: true }] });
    const open = f.adapter.openSession.bind(f.adapter);
    f.adapter.openSession = async options => options.nativeSessionId ? open(options) : ({ ...await open(options), nativeSessionId: null,
      status: async () => ({ state: "idle", nativeSessionId: null }) });
    const { id, recordId } = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.workspace,
      secretaryId: "writer", hostMcp: [{ name: "hikoo-secretary" }] });
    await f.call("harness.closeSession", { sessionId: id });
    const terminalId = "short-amp", thread = exit === "unidentified" || exit === "blank" ? undefined : "T-first";
    const probe = t.mock.fn(async () => exit === "blank" ? "T-other" : thread);
    f.adapter.prepareTuiLaunch = async input => ({ ...basicLaunch,
      ...(input.discoverNativeSession && { discoverNativeSession: probe }) });
    const exited = new Promise<TerminalOpenOptions["meta"]>(resolve =>
      f.runtime.onEvent("terminal.tui.exited", event => resolve((event as TerminalOpenOptions).meta)));
    let finish!: () => void;
    t.mock.method(PtyManager.prototype, "open", async (options: TerminalOpenOptions, onExit: Parameters<PtyManager["open"]>[1]) => {
      finish = () => onExit!({ terminalId, exitCode: 0, signal: null, exitedAt: new Date().toISOString() });
      if (exit === "blank") finish();
      return { terminalId, meta: options.meta, status: "running" };
    });
    t.mock.method(PtyManager.prototype, "kill", async () => finish());
    t.mock.method(PtyManager.prototype, "write", async () => {});
    if (exit === "unidentified") t.mock.timers.enable({ apis: ["setTimeout"] });
    await f.core("sessions.openTui", { recordId, secretaryId: "writer" }, owner);
    if (exit === "unidentified") {
      t.mock.timers.tick(300);
      assert.equal(probe.mock.callCount(), 0);
    }
    if (exit !== "blank") {
      for (const data of ["hello", "\r"]) await f.core("terminal.write", { terminalId, data });
      if (exit !== "kill") finish();
    }
    if (exit === "kill") {
      const { meta } = await f.core<{ meta?: TerminalOpenOptions["meta"] }>("terminal.kill", { terminalId }, owner);
      assert.deepEqual([meta?.recordId, meta?.nativeSessionId], [recordId, thread]);
    }
    const meta = await exited;
    assert.deepEqual([meta?.recordId, meta?.nativeSessionId], [recordId, thread]);
    assert.equal((await f.records.find(recordId, owner)).nativeSessionId, thread ?? "");
    assert.equal(probe.mock.callCount(), exit === "blank" ? 0 : 1);
    if (thread) {
      const resumed = await f.call<{ id: string }>("sessions.resume", { recordId });
      assert.equal(f.adapter.opened.at(-1)?.nativeSessionId, thread);
      await f.call("harness.closeSession", { sessionId: resumed.id });
    }
  });

for (const thread of ["thread-b", undefined]) test("pinned TUI successor on immediate exit " + (thread ? "binds history" : "rolls back"),
  { skip: !supportsEmbeddedTerminal(process.platform) }, async t => {
    const f = await setupSessions(t, undefined, undefined, "fixture-cli"), targetId = f.adapter.targetId;
    await f.confirm();
    const entries = ["first", "next"].map(accountId => ({ kind: "account", id: "acct:" + accountId, accountId, enabled: true }));
    for (const { accountId } of entries) {
      await f.core("harnessAccounts.create", { id: accountId, targetId, label: accountId });
      await f.core("harnessAccounts.auth.status", { accountId, refresh: true });
    }
    await f.core("supplyPools.save", { targetId, entries });
    const first = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.workspace,
      pinnedSupplyId: entries[0].id, extra: { systemPrompt: "Identity" } });
    await f.call("sessions.rebindSupply", { sessionId: first.id, pinnedSupplyId: entries[1].id });
    await f.call("harness.closeSession", { sessionId: first.id });
    f.adapter.historyRows = [{ id: "old", role: "user", parts: [{ type: "text", text: "旧".repeat(4000) + "recent" }] }];
    const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (input: HarnessTuiPrepareOptions) => ({
      ...basicLaunch, ...(input.discoverNativeSession && { discoverNativeSession: async () => thread }),
    }));
    let exit!: () => void;
    t.mock.method(PtyManager.prototype, "open", async (options: TerminalOpenOptions, onExit: Parameters<PtyManager["open"]>[1]) => {
      const terminalId = "short-tui";
      exit = () => onExit!({ terminalId, exitCode: 0, signal: null, exitedAt: new Date().toISOString() });
      return { terminalId, meta: options.meta, status: "running" };
    });
    t.mock.method(PtyManager.prototype, "kill", async () => exit());
    const { session } = await f.core<OpenTuiResult>("sessions.openTui", { recordId: first.recordId }, owner);
    const result = await f.core<{ meta?: TerminalOpenOptions["meta"] }>("terminal.kill", { terminalId: session.terminalId }, owner);
    const recordId = session.meta!.recordId!;
    assert.notEqual(recordId, first.recordId);
    if (thread) {
      const prompt = prepare.mock.calls[0].arguments[0].options.systemPrompt!;
      assert.match(prompt, /^Identity[\s\S]*历史参考资料[\s\S]*recent/);
      assert.ok(Buffer.byteLength(prompt.slice("Identity".length)) <= 8192);
      assert.deepEqual([result.meta?.recordId, (await f.records.find(recordId, owner)).nativeSessionId], [recordId, thread]);
    } else {
      await assert.rejects(f.records.find(recordId, owner), { code: "NOT_FOUND" });
      assert.equal((await f.records.find(first.recordId, owner))["x-vortex"]?.pendingPinnedSupplyId, entries[1].id);
    }
  });

test("live TUI plan retains the endpoint-specific launcher across the Chase plugin", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  const plan = f.resources.plan.bind(f.resources), scoped = join(f.root, "scoped");
  const tuiLauncher = t.mock.fn(async (_endpoint: string) => scoped);
  t.mock.method(f.resources, "plan", async (...args: Parameters<typeof plan>) => ({ ...await plan(...args), tuiLauncher }));
  const { id } = await f.call<{ id: string }>("sessions.open", { harness: "local", cwd: f.root });
  const live = f.chase.tuiPlan(id, callerKey(owner))!;
  const connection = { mode: "attach" as const, url: "http://127.0.0.1:12345", env: {} };
  f.adapter.prepareTuiLaunch = async () => ({ ...basicLaunch, mode: "attach" });
  const attached = await prepareTuiLaunch(live, f.adapter, connection);
  assert.equal(attached.launch.command, scoped);
  assert.deepEqual(tuiLauncher.mock.calls.map(c => c.arguments[0]), [connection.url]);
  const ordinary = await prepareTuiLaunch({ ...live, tuiLauncher: undefined }, f.adapter, connection);
  assert.equal(ordinary.launch.command, live.options.environment?.env?.HIKOO_SANDBOX_EXEC ?? f.entryPath);
});
