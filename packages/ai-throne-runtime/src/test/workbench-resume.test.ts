import { strict as assert } from "node:assert";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessTuiPrepareOptions, OpenTuiResult, SessionsHistoryResult, SessionsListRecordsResult } from "@hikoo-core/ai-law-contracts";
import { configDigest, putSkill, readGroup, readSessionIndex, relayThreadPaths, writeGroup, writeResource, writeSessionIndex } from "@hikoo-core/ai-scroll-spec";
import { PtyManager } from "../pty-manager.js";
import { SessionPlanner } from "../sessions.js";
import { prepareTuiLaunch } from "../tui-launch.js";
import { skipIfOuterSandboxBlocksPty } from "./daemon-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";
import { archive as echoes, library, owner, setupSessions, written } from "./session-fixture.js";

test("native session candidates expose only shortlisted local metadata to Written", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const { targetId } = f.adapter, input = { harnessId: "local" };
  await f.vault.claimSession(configDigest([targetId, "private"]), "plugin:" + owner.callerId);
  f.adapter.nativeRows = [
    { targetId, nativeSessionId: "private", title: "Private title" },
    { targetId, nativeSessionId: "available", title: "Older", updatedAt: "2026-01-01T00:00:00Z", cwd: f.root },
    { targetId, nativeSessionId: "available", title: "Latest", updatedAt: "2026-01-02T00:00:00Z", cwd: f.root },
  ];
  await assert.rejects(f.call("sessions.nativeCandidates", input, owner), { code: "FORBIDDEN" });
  await assert.rejects(f.call("sessions.nativeCandidates", { ...input, cwd: f.root }, written), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await f.call("sessions.nativeCandidates", input, written), {
    items: [{ targetId, nativeSessionId: "available", title: "Latest", updatedAt: "2026-01-02T00:00:00Z" }],
  });
  await assert.rejects(f.call("sessions.listRecords", { includeNative: true }, written), { code: "FORBIDDEN" });
});

test("an unsupported TUI target releases the session plan", async t => {
  const release = t.mock.fn(async () => {});
  const adapter = new FakeAdapter(process.cwd());
  Object.assign(adapter.capabilities, { openTui: false });
  await assert.rejects(prepareTuiLaunch({ targetId: adapter.targetId, release,
    options: { cwd: process.cwd(), entryPath: process.execPath, action: "new" },
  }, adapter), { code: "NOT_SUPPORTED" });
  assert.equal(release.mock.callCount(), 1);
});

test("workbench continuation uses the interactive resume capability for native IDs and records", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  const prepared = new Error("Reached interactive adapter");
  const prepare = f.adapter.prepareTuiLaunch = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => { throw prepared; });
  const launch = (source: Record<string, unknown>) => f.core("sessions.openTui", { ...source, surface: "workbench" }, library);
  const source = { harness: "local", cwd: f.root };
  const native = { ...source, nativeSessionId: "unregistered" };
  const unsupported = { code: "NOT_SUPPORTED", details: { code: "TUI_RESUME_UNSUPPORTED", targetId: f.adapter.targetId } };
  Object.assign(f.adapter.capabilities, { tuiResume: false });
  await assert.rejects(launch(native), unsupported);
  await f.confirm();
  const { id, recordId, nativeSessionId } =
    await f.call<{ id: string; recordId: string; nativeSessionId: string }>("sessions.open", source);
  await f.call("harness.closeSession", { sessionId: id });
  await assert.rejects(launch({ recordId }), unsupported);
  assert.equal(prepare.mock.callCount(), 0);

  Object.assign(f.adapter.capabilities, { tuiResume: true, resume: false });
  await assert.rejects(f.call("sessions.resume", { recordId }), { code: "NOT_SUPPORTED" });
  await assert.rejects(launch(native), prepared);
  await assert.rejects(launch({ recordId }), prepared);
  assert.deepEqual(prepare.mock.calls.map(({ arguments: [input] }) => input.options.nativeSessionId),
    [native.nativeSessionId, nativeSessionId]);
});

test("workspace history discovers and resumes records on their original identity and directory", async t => {
  if (skipIfOuterSandboxBlocksPty(t)) return;
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  const plans = t.mock.method(SessionPlanner.prototype, "plan");
  await writeFile(f.entryPath, '#!/bin/sh\nexit 0\n');
  await f.confirm();
  const [saved, transient] = await Promise.all(["saved", "transient"].map(id => putSkill(f.home, id,
    { files: { "SKILL.md": "# " + id } }, {})));
  const tools = (id: string) => [{ kind: "skill", id }];
  await writeResource(f.home, "identity", "reviewer", { harness: "local", name: "Reviewer", model: "saved-model",
    systemPrompt: "saved-prompt", tools: tools(saved.id) });
  const extra = { model: "old-model", systemPrompt: "old-prompt", tools: tools(transient.id) };
  const cwd = join(f.workspace, "checkout");
  await mkdir(cwd);
  const group = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...group, members: [{ ...group.members[0], harness: undefined, identity: "reviewer", cwd: "checkout" }] });
  const locate = { workspaceId: "project", memberId: "lead" };
  const launch = (source: Record<string, unknown>, caller = library) =>
    f.core<OpenTuiResult>("sessions.openTui", { ...source, surface: "workbench" }, caller);
  const resume = (recordId: string, caller = library) => launch({ recordId }, caller);
  const kill = ({ session }: OpenTuiResult) => f.core("terminal.kill", { terminalId: session.terminalId }, library);
  const mismatch = (recordId: string) => ({ code: "CONFLICT", details: { code: "SESSION_RECORD_CONFLICT", recordId } });
  let externalRecordId = "";
  for (const member of [false, true]) {
    const { id, recordId, nativeSessionId } = await f.call<{ id: string; recordId: string; nativeSessionId: string }>(
      member ? "sessions.openMember" : "sessions.open",
      member ? { ...locate, extra, hostMcp: [{ name: "hikoo-group-chat" }] }
        : { identity: "reviewer", cwd, extra: { ...extra, title: "Handoff" }, relayThreadId: "handoff", omitTools: true });
    await f.call("harness.closeSession", { sessionId: id });
    if (!member) externalRecordId = recordId;
    else {
      const reopened = await f.call<{ id: string }>("sessions.resume", { ...locate, recordId });
      const options = f.adapter.opened.at(-1)!;
      assert.deepEqual([options.model, options.systemPrompt, options.skills?.map(skill => skill.name), options.mcpServers?.map(server => server.name)],
        ["old-model", "old-prompt", ["saved", "transient"], ["hikoo-group-chat"]]);
      await f.call("harness.closeSession", { sessionId: reopened.id });
    }
    await assert.rejects(resume(recordId, { ...library, callerId: "example.community" }), { code: "FORBIDDEN" });
    await assert.rejects(f.resources.plan({ recordId }, { callerKind: "plugin", callerId: "vortex.core" }, "resume"), { code: "NOT_FOUND" });
    await assert.rejects(f.core("sessions.openTui", { recordId }, library), { code: "FORBIDDEN" });
    const opened = await resume(recordId), { session, nativeSessionId: resumed } = opened;
    const { options } = (await plans.mock.calls.at(-1)!.result)!;
    assert.deepEqual([options.model, options.systemPrompt, options.skills?.map(skill => skill.name), options.mcpServers],
      ["saved-model", "saved-prompt", ["saved"], []]);
    assert.deepEqual([session.cwd, session.meta?.identityId, session.meta?.recordId, resumed], [cwd, "reviewer", recordId, nativeSessionId]);
    assert.equal(f.vault.sessionOwner(configDigest([f.adapter.targetId, nativeSessionId])), "plugin:" + owner.callerId);
    await kill(opened);
    const byNative = { identity: "reviewer", nativeSessionId, cwd };
    for (const conflicting of [{ harness: "local", nativeSessionId, cwd }, { ...byNative, cwd: f.root }]) await assert.rejects(launch(conflicting), mismatch(recordId));
    const consistent = await launch(byNative);
    assert.equal(consistent.session.meta?.recordId, recordId);
    await kill(consistent);
  }
  const index = (await readSessionIndex(f.workspace, locate.memberId))!;
  const archive = { ...library, callerKind: "plugin" as const }, { workspaceId, memberId } = locate, { targetId } = f.adapter;
  const outside = await f.call<{ recordId: string }>("sessions.open", { harness: "local", cwd: f.root });
  const alias = join(f.workspace, "outside"); await symlink(f.root, alias);
  f.adapter.nativeRows = [{ targetId, nativeSessionId: "native", cwd }, { targetId, nativeSessionId: "escaped", cwd: alias }];
  const list = { workspaceId, includeNative: true }, { items } = await f.call<SessionsListRecordsResult>("sessions.listRecords", list, archive);
  const refs = items.map(({ sourceKind, recordId, memberId, relayThreadId, summary }) => [sourceKind, recordId, memberId, relayThreadId, summary]).sort();
  assert.deepEqual(refs, [["native", undefined, undefined, undefined, undefined], ["relay", externalRecordId, undefined, "handoff", "Handoff"],
    ["workspace", index.current, memberId, undefined, undefined]]);
  assert.ok(items.every(row => row.cwd === cwd && row.nativeSessionId &&
    (row.sourceKind === "native" ? row.identityRef?.harness === "local" : row.identityRef?.identity === "reviewer")));
  const archived = (await f.call<SessionsListRecordsResult>("sessions.listRecords", {}, echoes)).items.find(row => row.recordId === externalRecordId);
  assert.deepEqual([archived?.sourceKind, archived?.relayThreadId], ["relay", "handoff"]);
  await assert.rejects(f.call("sessions.listRecords", { includeNative: true }, archive), { code: "FORBIDDEN" });
  await assert.rejects(f.call("sessions.listRecords", list, owner), { code: "FORBIDDEN" });
  const read = (p: Record<string, unknown>) => f.call<SessionsHistoryResult>("sessions.history", { workspaceId, ...p }, archive);
  for (const ref of [{ memberId, recordId: index.current }, { recordId: externalRecordId }, { targetId, nativeSessionId: "native" }])
    assert.ok(Array.isArray((await read(ref)).messages));
  for (const foreign of [{ recordId: outside.recordId }, { targetId, nativeSessionId: "escaped" }]) await assert.rejects(read(foreign), { code: "NOT_FOUND" });
  await assert.rejects(resume("unknown-record"), { code: "NOT_FOUND" });
  const relay = relayThreadPaths(f.workspace, "handoff");
  await mkdir(relay.dir, { recursive: true });
  await writeFile(relay.meta, JSON.stringify({ id: "handoff", workspaceId }));
  await writeFile(relay.subagents, JSON.stringify({ items: [{ recordId: externalRecordId, cleanupStatus: "cleaned" }, { recordId: outside.recordId }] }));
  await rm(cwd, { recursive: true });
  const { items: retained } = await f.call<SessionsListRecordsResult>("sessions.listRecords", list, archive);
  const relayRow = retained.find(row => row.recordId === externalRecordId);
  assert.deepEqual([relayRow?.sourceKind, relayRow?.cwd], ["relay", cwd]);
  const offline = t.mock.method(f.adapter, "readHistory");
  await read({ recordId: externalRecordId });
  assert.equal(Object.hasOwn(offline.mock.calls[0].arguments[0], "cwd"), false);
  await assert.rejects(read({ recordId: outside.recordId }), { code: "NOT_FOUND" });
  await assert.rejects(resume(externalRecordId), { code: "FAILED_PRECONDITION", details: { code: "LOCATION_REMOVED" } });
  const native = { harness: "local", cwd: f.root, nativeSessionId: "unregistered-history" };
  await f.vault.claimSession(configDigest([targetId, "missing-origin"]), "plugin:vortex.core");
  await assert.rejects(launch({ ...native, nativeSessionId: "missing-origin" }),
    { code: "FAILED_PRECONDITION", details: { code: "SESSION_RECORD_MISSING", nativeSessionId: "missing-origin" } });
  const unregistered = await launch(native);
  assert.equal(unregistered.nativeSessionId, native.nativeSessionId);
  await kill(unregistered);
  await writeSessionIndex(f.workspace, "lead", { ...index, records: [...index.records, { ...index.records[0], id: externalRecordId }] });
  await assert.rejects(resume(externalRecordId), mismatch(externalRecordId));
});

test("W18-D1-07 a member workbench exit identifies the resumed record", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  const { id, recordId } = await f.call<{ id: string; recordId: string }>("sessions.openMember", { workspaceId: "project", memberId: "lead" });
  await f.call("harness.closeSession", { sessionId: id });
  const terminalId = "member-resume", changes: unknown[] = [];
  t.after(f.runtime.onEvent("opendata.changed", payload => { changes.push(payload); }));
  const open = t.mock.method(PtyManager.prototype, "open", async () => ({ terminalId }));
  await f.core("sessions.openTui", { surface: "workbench", recordId }, library);
  open.mock.calls[0].arguments[1]!({ terminalId, exitCode: 0, signal: null, exitedAt: new Date().toISOString() });
  await f.core("terminal.kill", { terminalId }, library);
  assert.deepEqual(changes, [{ kind: "session", recordId }]);
});

test("W17-D1-07 a completed workbench resume advances the archived standalone record", async t => {
  const f = await setupSessions(t, undefined, undefined, "fixture-cli");
  await f.confirm();
  const { id, recordId } = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root });
  await f.call("harness.closeSession", { sessionId: id });
  const terminalId = "workbench", changes: unknown[] = [];
  t.after(f.runtime.onEvent("opendata.changed", payload => { changes.push(payload); }));
  const open = t.mock.method(PtyManager.prototype, "open", async () => ({ terminalId }));
  await f.core("sessions.openTui", { surface: "workbench", recordId }, library);
  const exitedAt = new Date().toISOString();
  open.mock.calls[0].arguments[1]!({ terminalId, exitCode: 0, signal: null, exitedAt });
  await f.core("terminal.kill", { terminalId }, library);
  const { items } = await f.call<SessionsListRecordsResult>("sessions.listRecords", {}, echoes);
  const updated = items.find(item => item.recordId === recordId)?.updatedAt;
  assert.ok(updated && updated >= exitedAt);
  assert.deepEqual(changes, [{ kind: "session" }]);
});
