import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { validateAdapterInfo, type ExecutionPermissionMode, type HarnessSessionOptions, type HarnessTuiPrepareOptions } from "@hikoo-core/ai-law-contracts";
import { probeWorkspaceSeatbelt, readGroup, writeGroup, writeResource } from "@hikoo-core/ai-scroll-spec";
import { PtyManager } from "../pty-manager.js";
import { TerminalService } from "../terminal-service.js";
import { prepareTuiLaunch } from "../tui-launch.js";
import { FakeAdapter } from "./fake-adapter.js";
import { archive, bridgeAdapter, library, owner, setupSessions, written } from "./session-fixture.js";

type Opened = { id: string; recordId: string };
const execute = promisify(execFile);
const seatbelt = await probeWorkspaceSeatbelt();

test("adapter permission capabilities accept a distinct subset of explicit modes", async t => {
  const fixture = await setupSessions(t), adapter = await bridgeAdapter(fixture, "example.permission-adapter");
  const info = (permissionModes: unknown) => ({ ...adapter, capabilities: { ...adapter.capabilities, permissionModes } });
  assert.deepEqual(validateAdapterInfo(info(["read-only", "edits"])).capabilities.permissionModes, ["read-only", "edits"]);
  for (const invalid of ["edits", [], ["inherit"], ["edits", "edits"], ["unknown"], [null]]) {
    assert.throws(() => validateAdapterInfo(info(invalid)), { code: "INVALID_ARGUMENT" });
  }
});

test("only privileged callers can set external permissions, with persistence, clearing and restricted sessions", async t => {
  const f = await setupSessions(t, { pluginId: written.callerId });
  Object.assign(f.adapter.capabilities, { assessmentWorkspace: true });
  await f.confirm();
  await writeResource(f.home, "identity", "reviewer", { harness: "local", permissionMode: "full-access" });
  const input = { identity: "reviewer", cwd: f.root };
  const options = () => f.adapter.opened.at(-1)!;
  const open = (p: Record<string, unknown>) => f.call<Opened>("sessions.open", { ...input, ...p }, written);
  const resume = (recordId: string, permissionMode?: ExecutionPermissionMode) => f.call<Opened>("sessions.resume", { recordId, permissionMode }, written);
  const close = ({ id }: Opened) => f.call("harness.closeSession", { sessionId: id }, written);
  await assert.rejects(f.call("sessions.open", { ...input, permissionMode: "full-access" }, archive), { code: "FORBIDDEN" });
  await assert.rejects(f.call("sessions.resume", { recordId: "unknown", permissionMode: "inherit" }, archive), { code: "FORBIDDEN" });
  await assert.rejects(open({ extra: { permissionMode: "full-access" } }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(open({ permissionMode: "unknown" }), { code: "INVALID_ARGUMENT" });
  await close(await open({}));
  assert.ok(!Object.hasOwn(options(), "permissionMode"));
  const opened = await open({ permissionMode: "read-only" });
  assert.equal(options().permissionMode, "read-only");
  await close(opened);
  for (const [override, expected] of [[undefined, "read-only"], ["edits", "edits"], [undefined, "edits"],
    ["inherit", undefined], [undefined, undefined]] as const) {
    await close(await resume(opened.recordId, override));
    assert.deepEqual([options().action, options().permissionMode], ["resume", expected]);
  }
  for (const flag of ["omitTools", "assessmentWorkspace"] as const) {
    const restricted = await open({ [flag]: true, permissionMode: "full-access" });
    assert.deepEqual([options()[flag], Object.hasOwn(options(), "permissionMode")], [true, false]);
    await close(restricted);
    await close(await resume(restricted.recordId, "full-access"));
    assert.deepEqual([options()[flag], Object.hasOwn(options(), "permissionMode")], [true, false]);
  }
  const relay = await open({ relayThreadId: "handoff" });
  await close(relay);
  await close(await resume(relay.recordId));
  assert.ok(!Object.hasOwn(options(), "permissionMode"));
});

test("relay sessions forward execution permissions across open, resume and TUI takeover", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  const baseOpen = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => ({
    ...await baseOpen(options),
    tuiConnection: () => ({ mode: "attach" as const, url: "https://example.invalid/session", env: {} }),
  }));
  const prepared = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw prepared; });

  const launch = { harness: "local", cwd: f.root, relayThreadId: "thread-1", hostMcp: [{ name: "hikoo-relay" }] };
  const options = () => f.adapter.opened.at(-1)!;
  const close = ({ id }: Opened) => f.call("harness.closeSession", { sessionId: id }, owner);

  // Unprivileged callers remain forbidden from overriding relay permissions.
  await assert.rejects(f.call("sessions.open", { ...launch, permissionMode: "full-access" }, archive), { code: "FORBIDDEN" });

  // Open without permissionMode omits it and stays omitted on resume.
  const legacy = await f.call<Opened>("sessions.open", launch, owner);
  assert.equal(Object.hasOwn(options(), "permissionMode"), false);
  await close(legacy);
  const legacyResumed = await f.call<Opened>("sessions.resume", { recordId: legacy.recordId }, owner);
  assert.equal(Object.hasOwn(options(), "permissionMode"), false);
  await close(legacyResumed);

  // Open with explicit permissionMode forwards it and persists across resume, with override & inherit clearing.
  const opened = await f.call<Opened>("sessions.open", { ...launch, permissionMode: "full-access" }, owner);
  assert.equal(options().permissionMode, "full-access");
  const tuiTarget = { workspaceId: "project", relayThreadId: "thread-1", recordId: opened.recordId };

  // Live TUI attach accepts matching permissionMode and rejects mismatched permissionMode.
  await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, sessionId: opened.id, permissionMode: "full-access" }, owner), prepared);
  assert.equal(prepare.mock.calls.at(-1)?.arguments[0].options.permissionMode, "full-access");
  await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, sessionId: opened.id, permissionMode: "read-only" }, owner),
    { code: "FAILED_PRECONDITION" });
  await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, sessionId: opened.id, permissionMode: "inherit" }, owner),
    { code: "FAILED_PRECONDITION" });
  await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, sessionId: opened.id, permissionMode: "full-access" }, archive),
    { code: "FORBIDDEN" });
  // Non-secretary, non-relay TUI override remains rejected.
  await assert.rejects(f.core("sessions.openTui", { workspaceId: "project", memberId: "lead", recordId: opened.recordId, permissionMode: "full-access" }, owner),
    { code: "INVALID_ARGUMENT" });
  await close(opened);

  // Resume preserves saved permissionMode, overrides when provided, and clears on inherit.
  for (const [override, expected] of [[undefined, "full-access"], ["read-only", "read-only"], [undefined, "read-only"],
    ["inherit", undefined], [undefined, undefined]] as const) {
    const resumed = await f.call<Opened>("sessions.resume", { recordId: opened.recordId, ...(override && { permissionMode: override }) }, owner);
    assert.deepEqual([options().action, options().permissionMode], ["resume", expected]);
    if (override === "inherit") {
      // Live TUI attach aligns inherit with undefined planned mode.
      await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, sessionId: resumed.id, permissionMode: "inherit" }, owner), prepared);
      assert.equal(Object.hasOwn(prepare.mock.calls.at(-1)!.arguments[0].options, "permissionMode"), false);
      await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, sessionId: resumed.id, permissionMode: "full-access" }, owner),
        { code: "FAILED_PRECONDITION" });
    }
    await close(resumed);
  }

  // Resume TUI (non-live) passes explicit permissionMode through to prepareTuiLaunch.
  await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, permissionMode: "edits" }, owner), prepared);
  assert.equal(prepare.mock.calls.at(-1)?.arguments[0].options.permissionMode, "edits");
  await assert.rejects(f.core("sessions.openTui", { ...tuiTarget, permissionMode: "inherit" }, owner), prepared);
  assert.equal(Object.hasOwn(prepare.mock.calls.at(-1)!.arguments[0].options, "permissionMode"), false);

  // Workbench launch still omits permissionMode even for a relay record with saved permissionMode.
  await assert.rejects(f.core("sessions.openTui", { recordId: opened.recordId, surface: "workbench" }, library), prepared);
  assert.equal(Object.hasOwn(prepare.mock.calls.at(-1)!.arguments[0].options, "permissionMode"), false);
});

test("inline relay TUI passes sandbox overrides to the real resume planner", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  const os = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  const home = t.mock.method(os, "homedir", () => f.root);
  syncBuiltinESMExports();
  t.after(() => { home.mock.restore(); syncBuiltinESMExports(); });
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  await f.confirm();
  const none = { scope: "none" }, workspace = { scope: "workspace", workspaceId: "project" };
  const opened = await f.call<Opened>("sessions.open", { harness: "local", cwd: f.workspace, relayThreadId: "relay", sandbox: none }, owner);
  await f.call("harness.closeSession", { sessionId: opened.id }, owner);

  const target = { workspaceId: "project", relayThreadId: "relay", recordId: opened.recordId };
  const prepared = new Error("Reached interactive adapter");
  f.adapter.prepareTuiLaunch = async () => { throw prepared; };
  const pty = new PtyManager();
  Object.defineProperty(pty, "supported", { value: true });
  const planner = {
    plan: (params: Record<string, unknown>, caller: typeof owner, mode: string) => {
      assert.ok(mode === "resume" || mode === "open" || mode === "openMember");
      return f.resources.plan(params, caller, mode);
    },
    async touchStandaloneRecord() { return assert.fail(); },
    async requireCurrentTuiPermission() { assert.fail("This test resumes a closed session"); },
  };
  const plan = t.mock.method(planner, "plan");
  const launch = new TerminalService({ pty, chase: f.chase, shellOnline: () => true, publish() {} },
    planner, f.privateRoot, () => f.adapter, () => false).methods()["sessions.openTui"];
  for (const sandbox of [workspace, none, undefined]) {
    await assert.rejects(async () => launch({ ...target, ...(sandbox && { sandbox }) }, owner), prepared);
    const [params, , mode] = plan.mock.calls.at(-1)!.arguments;
    assert.equal(mode, "resume");
    assert.equal(params.recordId, opened.recordId);
    assert.equal(Object.hasOwn(params, "sandbox"), sandbox !== undefined);
    assert.deepEqual(params.sandbox, sandbox);
  }
  const invalid = { code: "INVALID_ARGUMENT", details: { code: "INVALID_SESSION_SANDBOX" } };
  await assert.rejects(async () => launch({ ...target, sandbox: { scope: "unexpected" } }, owner), invalid);
  await assert.rejects(async () => launch({ ...target, sandbox: none }, archive), { code: "FORBIDDEN" });
  for (const recordId of [opened.recordId, undefined]) {
    await assert.rejects(async () => launch({ workspaceId: "project", memberId: "lead", recordId, sandbox: none }, owner), invalid);
  }
});

test("seat sessions use their own mode on resume and fall back to the original binding only while unconfigured", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  await f.confirm();
  await writeResource(f.home, "identity", "reviewer", { harness: "local" });
  await writeResource(f.home, "identity", "origin", { harness: "local", permissionMode: "edits" });
  const group = (await readGroup(f.workspace))!;
  const member = { ...group.members[0]!, harness: undefined, identity: "reviewer", fallbackOrigin: { identity: "origin" } };
  const save = (permissionMode?: ExecutionPermissionMode) => writeGroup(f.workspace, { ...group, members: [{ ...member, permissionMode }] });
  const location = { workspaceId: "project", memberId: "lead" };
  const options = () => f.adapter.opened.at(-1)!;
  const close = ({ id }: Opened) => f.call("harness.closeSession", { sessionId: id });
  await save();
  const first = await f.call<Opened>("sessions.openMember", location);
  assert.equal(options().permissionMode, "edits");
  await close(first);
  await writeResource(f.home, "identity", "reviewer", { permissionMode: "full-access" });
  for (const [seat, expected] of [[undefined, "full-access"], ["read-only", "read-only"], ["inherit", undefined]] as const) {
    await save(seat);
    const resumed = await f.call<Opened>("sessions.resume", { ...location, recordId: first.recordId });
    assert.deepEqual([options().action, options().permissionMode], ["resume", expected]);
    if (process.platform === "darwin" && !seatbelt.nested) {
      const launcher = options().environment?.env?.HIKOO_SANDBOX_EXEC;
      assert.ok(launcher);
      const probe = `const assert = require('node:assert/strict');
        const write = () => require('node:fs').writeFileSync(process.argv[1], 'fixture');
        if (process.argv[2] === 'read-only') assert.throws(write, { code: 'EPERM' });
        else write();`;
      await execute(launcher, [process.execPath, "-e", probe, join(f.workspace, "permission-check"), expected ?? "default"], { timeout: 5_000 });
    }
    await close(resumed);
  }
  await save("read-only");
  const prepared = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw prepared; });
  await assert.rejects(f.core("sessions.openTui", { ...location, recordId: first.recordId }, owner), prepared);
  assert.equal(prepare.mock.calls[0]?.arguments[0].options.permissionMode, "read-only");
});

test("inline secretary TUI keeps its permission while workbench launches omit it", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  await writeResource(f.home, "identity", "reviewer", { harness: "local", permissionMode: "full-access" });
  const target = { identity: "reviewer", cwd: f.root };
  const secretary = await f.call<Opened>("sessions.open", { ...target, permissionMode: "edits" });
  await f.call("harness.closeSession", { sessionId: secretary.id });

  const prepared = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw prepared; });
  for (const [input, caller, mode] of [
    [{ recordId: secretary.recordId }, owner, "edits"],
    [{ ...target, surface: "workbench" }, library, undefined],
    [{ recordId: secretary.recordId, surface: "workbench" }, library, undefined],
  ] as const) {
    await assert.rejects(f.core("sessions.openTui", input, caller), prepared);
    const { options } = prepare.mock.calls.at(-1)!.arguments[0];
    assert.equal(options.permissionMode, mode);
    assert.equal(Object.hasOwn(options, "permissionMode"), mode !== undefined);
  }
});

test("workbench isolation is opt-in and restoring a group record inherits the seat's current read-only mode", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  await f.confirm();
  const location = { workspaceId: "project", memberId: "lead" };
  const group = (await readGroup(f.workspace))!;
  const original = await f.call<Opened>("sessions.openMember", location);
  await f.call("harness.closeSession", { sessionId: original.id });
  await writeGroup(f.workspace, { ...group, members: group.members.map(member => ({ ...member, permissionMode: "read-only" })) });

  const prepared = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw prepared; });
  const open = (p: Record<string, unknown>) => f.core("sessions.openTui", { ...p, surface: "workbench" }, library);
  const target = { harness: "local", cwd: f.root };
  await assert.rejects(open(target), prepared);
  assert.equal(prepare.mock.calls.at(-1)!.arguments[0].outerWriteBoundary, false);
  await assert.rejects(open({ ...target, workspaceIsolation: true }), prepared);
  const optedIn = prepare.mock.calls.at(-1)!.arguments[0];
  assert.equal(optedIn.options.permissionMode, undefined);
  if (process.platform === "darwin") assert.equal(optedIn.outerWriteBoundary, !seatbelt.nested);
  await assert.rejects(open({ recordId: original.recordId, workspaceIsolation: false }), prepared);
  const restored = prepare.mock.calls.at(-1)!.arguments[0];
  assert.equal(restored.options.permissionMode, "read-only");
  if (process.platform === "darwin") assert.equal(restored.outerWriteBoundary, !seatbelt.nested);
});

test("secretary TUI rejects a stale live plan and preserves the read-only permission after resume", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => ({
    ...await open(options),
    tuiConnection: () => ({ mode: "attach" as const, url: "https://example.invalid/session", env: {} }),
  }));
  const prepared = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw prepared; });
  const original = await f.call<Opened>("sessions.open", { harness: "local", cwd: f.root, permissionMode: "full-access" }, written);
  const secretary = { recordId: original.recordId, secretaryId: "secretary" };
  const attach = (sessionId: string, permissionMode: string) => f.core("sessions.openTui", { ...secretary, sessionId, permissionMode }, written);
  await assert.rejects(attach(original.id, "full-access"), prepared);
  assert.equal(prepare.mock.calls[0]?.arguments[0].options.permissionMode, "full-access");
  await assert.rejects(attach(original.id, "read-only"),
    { code: "FAILED_PRECONDITION" });
  assert.equal(prepare.mock.callCount(), 1);
  await f.call("harness.closeSession", { sessionId: original.id }, written);
  const resumed = await f.call<Opened>("sessions.resume", { recordId: original.recordId, permissionMode: "read-only" }, written);
  await assert.rejects(attach(resumed.id, "read-only"), prepared);
  assert.equal(prepare.mock.calls[1]?.arguments[0].options.permissionMode, "read-only");
});

test("reducing an active seat to read-only rejects stale TUI attachment and resumes with read-only access", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  const probe = f.adapter.probe.bind(f.adapter);
  t.mock.method(f.adapter, "probe", async (entry: string) => ({ ...await probe(entry), kind: "desktop" as const }));
  const launch = f.adapter.openSession.bind(f.adapter);
  t.mock.method(f.adapter, "openSession", async (options: HarnessSessionOptions) => ({
    ...await launch(options),
    tuiConnection: () => ({ mode: "attach" as const, url: "https://example.invalid/session", env: {} }),
  }));
  const reachedAdapter = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw reachedAdapter; });
  await f.confirm();
  await writeResource(f.home, "identity", "old", { harness: "local", permissionMode: "full-access" });
  const group = (await readGroup(f.workspace))!, member = group.members[0]!;
  const location = { workspaceId: "project", memberId: member.id };
  const save = (permissionMode: ExecutionPermissionMode, fallback = false) => writeGroup(f.workspace, { ...group, members: [{
    ...member, permissionMode, ...(fallback && { harness: undefined, identity: "old", fallbackOrigin: { harness: "local" } }),
  }] });
  const close = (id: string) => f.call("harness.closeSession", { sessionId: id });
  await save("full-access");
  const original = await f.call<Opened>("sessions.openMember", location);
  assert.equal(f.adapter.opened.at(-1)?.permissionMode, "full-access");
  await save("read-only");
  await assert.rejects(f.core("sessions.openTui", { ...location, sessionId: original.id, recordId: original.recordId }, owner),
    { code: "FAILED_PRECONDITION" });
  assert.equal(prepare.mock.callCount(), 0);
  await close(original.id);
  const resumed = await f.call<Opened>("sessions.resume", { ...location, recordId: original.recordId });
  assert.equal(f.adapter.opened.at(-1)?.permissionMode, "read-only");
  await assert.rejects(f.core("sessions.openTui", { ...location, sessionId: resumed.id, recordId: resumed.recordId }, owner), reachedAdapter);
  assert.equal(prepare.mock.calls[0]?.arguments[0].options.permissionMode, "read-only");
  await close(resumed.id);

  for (const fallback of [false, true, false]) {
    await save("inherit", fallback);
    const started = await f.call<Opened>("sessions.openMember", location);
    assert.ok(!Object.hasOwn(f.adapter.opened.at(-1)!, "permissionMode"));
    await close(started.id);
  }
});

test("only declared adapter capabilities can suppress a requested execution permission", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  const reachedAdapter = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw reachedAdapter; });
  const options = { harness: "local", cwd: f.root, permissionMode: "read-only" };
  for (const [modes, expected] of [[["full-access"], undefined], [["read-only"], "read-only"], [undefined, "read-only"]] as const) {
    f.adapter.capabilities.permissionModes = modes;
    const opened = await f.call<Opened>("sessions.open", options);
    assert.equal(f.adapter.opened.at(-1)?.permissionMode, expected);
    await f.call("harness.closeSession", { sessionId: opened.id });
    await assert.rejects(f.core("sessions.openTui", { recordId: opened.recordId }, owner), reachedAdapter);
    assert.equal(prepare.mock.calls.at(-1)?.arguments[0].options.permissionMode, expected);
  }
});

test("TUI launch carries execution permission through new and resumed CLI invocations", async t => {
  const cwd = process.cwd(), adapter = new FakeAdapter(cwd);
  Object.assign(adapter.capabilities, { openTui: true, tuiResume: true });
  const prepare = adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) =>
    ({ args: [], env: {}, mode: "resume" as const }));
  const base = { entryPath: process.execPath, action: "new", cwd, permissionMode: "read-only" } as const;
  await assert.rejects(prepareTuiLaunch({ targetId: adapter.targetId, options: { ...base, assessmentWorkspace: true } }, adapter),
    { code: "NOT_SUPPORTED" });
  assert.equal(prepare.mock.callCount(), 0);
  for (const options of [base, { ...base, action: "resume", nativeSessionId: "native" } as const, { ...base, omitTools: true }]) {
    await (await prepareTuiLaunch({ targetId: adapter.targetId, options }, adapter)).cleanup();
    const sent = prepare.mock.calls.at(-1)!.arguments[0];
    assert.equal(sent.options.action, options.action);
    assert.equal(sent.outerWriteBoundary, false);
    if ("omitTools" in options) assert.ok(!Object.hasOwn(sent.options, "permissionMode"));
    else assert.equal(sent.options.permissionMode, "read-only");
  }
});
