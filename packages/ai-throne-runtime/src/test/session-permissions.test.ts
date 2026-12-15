import * as assert from "node:assert/strict";
import { test } from "node:test";
import { validateAdapterInfo, type HarnessTuiPrepareOptions } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { prepareTuiLaunch } from "../tui-launch.js";
import { FakeAdapter } from "./fake-adapter.js";
import { bridgeAdapter, setupSessions } from "./session-fixture.js";

test("adapter permission capabilities accept a distinct subset of explicit modes", async t => {
  const fixture = await setupSessions(t), adapter = await bridgeAdapter(fixture, "example.permission-adapter");
  const info = (permissionModes: unknown) => ({ ...adapter, capabilities: { ...adapter.capabilities, permissionModes } });
  assert.deepEqual(validateAdapterInfo(info(["read-only", "edits"])).capabilities.permissionModes, ["read-only", "edits"]);
  for (const invalid of ["edits", [], ["inherit"], ["edits", "edits"], ["unknown"], [null]]) {
    assert.throws(() => validateAdapterInfo(info(invalid)), { code: "INVALID_ARGUMENT" });
  }
});

test("session RPCs resolve local permissions at open and resume and strip them from restricted sessions", async t => {
  const pathCaller = { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["evaluation"] as const } as const;
  const f = await setupSessions(t, { pluginId: pathCaller.callerId });
  Object.assign(f.adapter.capabilities, { assessmentWorkspace: true });
  await f.confirm();
  await writeResource(f.home, "identity", "reviewer", { harness: "local", permissionMode: "full-access" });
  const input = { identity: "reviewer", cwd: f.root };
  const options = () => f.adapter.opened.at(-1)!;
  const close = ({ id }: { id: string }) => f.call("harness.closeSession", { sessionId: id }, pathCaller);
  await assert.rejects(f.call("sessions.open", { ...input, extra: { permissionMode: "full-access" } }, pathCaller),
    { code: "INVALID_ARGUMENT" });
  const opened = await f.call<{ id: string; recordId: string }>("sessions.open", input, pathCaller);
  assert.equal(options().permissionMode, "full-access");
  await close(opened);
  await writeResource(f.home, "identity", "reviewer", { permissionMode: "read-only" });
  await close(await f.call("sessions.resume", { recordId: opened.recordId }, pathCaller));
  assert.deepEqual([options().action, options().permissionMode], ["resume", "read-only"]);
  await writeResource(f.home, "identity", "reviewer", { permissionMode: "full-access" });
  for (const flag of ["omitTools", "assessmentWorkspace"] as const) {
    const restricted = await f.call<{ id: string; recordId: string }>("sessions.open", { ...input, [flag]: true }, pathCaller);
    assert.deepEqual([options()[flag], Object.hasOwn(options(), "permissionMode")], [true, false]);
    await close(restricted);
    await close(await f.call("sessions.resume", { recordId: restricted.recordId }, pathCaller));
    assert.deepEqual([options()[flag], Object.hasOwn(options(), "permissionMode")], [true, false]);
  }
});

test("TUI plans carry the identity's permission through new and resumed CLI invocations", async t => {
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
