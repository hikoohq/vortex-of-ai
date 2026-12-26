import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TerminalAttachResult, TerminalDataEvent, TerminalExitEvent, TerminalSessionInfo, TerminalStateEvent } from "@hikoo-core/ai-law-contracts";
import { PtyManager, resolveTerminalPtyHelper } from "../pty-manager.js";
import { PtySession } from "../pty-session.js";
import { TerminalService } from "../terminal-service.js";
import { sandbox, skipIfOuterSandboxBlocksPty, temporaryDirectory } from "./daemon-fixture.js";

const helper = fileURLToPath(new URL("../hikoo-pty-helper", import.meta.url));
const supported = process.platform === "darwin" || process.platform === "linux";

test("terminal PTY resolves the macOS bundled helper and retains legacy and Linux paths", async t => {
  const root = await temporaryDirectory(t, "Hikoo Terminal PTY ");
  const contents = join(root, "Hikoo.app", "Contents");
  const sibling = join(contents, "Resources", "app.asar", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "hikoo-pty-helper");
  const legacy = sibling.replace("app.asar", "app.asar.unpacked");
  const external = join(contents, "Helpers", "hikoo-pty-helper");
  await mkdir(dirname(legacy), { recursive: true });
  await writeFile(legacy, "legacy", { mode: 0o755 });
  assert.equal(resolveTerminalPtyHelper(sibling), legacy);
  await mkdir(dirname(external), { recursive: true });
  await writeFile(external, "external", { mode: 0o755 });
  assert.equal(resolveTerminalPtyHelper(sibling), external);
  assert.equal(resolveTerminalPtyHelper(legacy), external);
  const linux = join(root, "resources", "app.asar", "node_modules", "dist", "hikoo-pty-helper");
  assert.equal(resolveTerminalPtyHelper(linux), linux.replace("app.asar", "app.asar.unpacked"));
  assert.equal(resolveTerminalPtyHelper(), helper);
});

test("macOS PTY helper is universal and signed", { skip: process.platform !== "darwin" }, async () => {
  const run = promisify(execFile);
  const { stdout } = await run("xcrun", ["lipo", "-archs", helper]);
  const archs = stdout.trim().split(/\s+/);
  assert.ok(archs.includes("arm64") && archs.includes("x86_64"), `Unexpected architectures: ${stdout.trim()}`);
  await run("/usr/bin/codesign", ["--verify", "--strict", helper]);
});

async function until(check: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.ok(check(), "Timed out waiting for PTY output");
}

test("Windows PTY and embedded TUI fail before looking at the cwd, helper or launch plan", async t => {
  const path = await temporaryDirectory(t, "pty-"), missing = join(path, "missing");
  const manager = new PtyManager(missing, "win32");
  const error = { code: "NOT_SUPPORTED", details: { code: "TERMINAL_PLATFORM_UNSUPPORTED" } };
  assert.equal(manager.supported, false);
  assert.throws(() => new PtySession(missing, { cwd: missing }, () => {}, () => {}, undefined, "win32"), error);
  await assert.rejects(manager.open({ cwd: missing }), error);
  const methods = new TerminalService({
    pty: manager, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, { plan: async () => assert.fail("Windows must check PTY capabilities before planning"),
    requireCurrentTuiPermission: async () => assert.fail("Windows must check PTY capabilities before attaching") }, path,
  () => assert.fail("Windows must check PTY capabilities before resolving the adapter"), () => true).methods();
  const host = { callerKind: "host", callerId: "host" } as const;
  await assert.rejects(async () => methods["sessions.openTui"]({ surface: "workbench", harness: "fixture", cwd: missing }, host), error);
  for (const terminalApp of ["windows-terminal", "powershell"]) {
    await assert.rejects(async () => methods["sessions.openTuiExternal"]({ terminalApp, terminalId: "missing" }, host),
      { code: "NOT_FOUND", message: "Workbench terminal not found." });
  }
  assert.deepEqual(manager.list(), []);
});

test("PTY distinguishes missing directories from launcher failures", { skip: !supported }, async t => {
  const cwd = await temporaryDirectory(t, "pty-"), missing = join(cwd, "missing");
  const manager = new PtyManager(missing);
  await assert.rejects(manager.open({ cwd: missing }), {
    code: "FAILED_PRECONDITION", details: { code: "TERMINAL_CWD_NOT_FOUND" },
  });
  await assert.rejects(manager.open({ cwd }), {
    code: "UNAVAILABLE", details: { code: "TERMINAL_START_FAILED" },
  });
  assert.deepEqual(manager.list(), []);
});

test("PTY rejects an exec failure but accepts a command that starts and exits with 127", { skip: !supported }, async t => {
  if (skipIfOuterSandboxBlocksPty(t)) return;
  const cwd = await temporaryDirectory(t, "pty-"), manager = new PtyManager();
  t.after(() => manager.disposeAll());
  await assert.rejects(manager.open({ cwd, command: join(cwd, "missing-command") }), {
    code: "UNAVAILABLE", details: { code: "TERMINAL_START_FAILED" },
  });
  const exited = new Promise<TerminalExitEvent>(resolve => manager.onExit(resolve));
  const session = await manager.open({ cwd, command: process.execPath, args: ["-e", "process.exit(127)"] });
  const result = await exited;
  assert.equal(result.terminalId, session.terminalId);
  assert.equal(result.exitCode, 127);
});

test("PTY handles inline ownership and retains a byte-bounded UTF-8 replay after normal exit", { skip: !supported, timeout: 8000 }, async t => {
  if (skipIfOuterSandboxBlocksPty(t)) return;
  assert.equal((await stat(helper)).mode & 0o777, 0o755);
  const manager = new PtyManager(), chunks: TerminalDataEvent[] = [], exits: TerminalExitEvent[] = [];
  const caller = { callerKind: "ui", callerId: "hikoo.as-ai-has-written", windowKind: "embedded" } as const;
  const owner = "plugin:" + caller.callerId;
  const { "terminal.attach": attach, "terminal.ack": ack } = new TerminalService({
    pty: manager, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, { plan: async () => assert.fail("Unexpected session plan"),
    requireCurrentTuiPermission: async () => assert.fail("Unexpected session permission check") }, tmpdir(), () => assert.fail("Unexpected adapter lookup"), () => false).methods();
  t.after(() => manager.disposeAll());
  manager.onData(e => chunks.push(e));
  manager.onExit((e, callerId) => { assert.equal(callerId, owner); exits.push(e); });
  const session = await manager.open({ command: process.execPath, env: { PRIVATE_FIXTURE: "only-in-child" }, args: ["-e", [
    'process.stdin.setRawMode(true);',
    'process.stdout.write("pid=" + process.pid + "\\n");',
    'const sample=Buffer.from("\\x1b[38;2;12;34;56m中文\\x1b[0m");',
    'process.stdout.write(sample.subarray(0, 17));',
    'setTimeout(()=>process.stdout.write(sample.subarray(17)),35);',
    'process.stdin.on("data",data=>process.stdout.write("echo:"+data));',
    'process.on("SIGWINCH",()=>process.stdout.write("size:"+process.stdout.getWindowSize().join("x")));',
  ].join("\n")], kind: "tui", meta: { inline: true, workspaceId: "team", relayThreadId: "relay" } }, undefined, owner);
  const text = () => chunks.map(e => e.data).join("");
  const { terminalId } = session;
  await until(() => text().includes("\x1b[38;2;12;34;56m中文\x1b[0m"));
  const pid = Number(/pid=(\d+)/.exec(text())?.[1]);
  assert.ok(pid > 1);
  assert.ok(!JSON.stringify(session).includes("only-in-child"));
  await manager.write(terminalId, "R 32 9\n");
  await until(() => text().includes("echo:R 32 9"));
  manager.resize(terminalId, 126, 42);
  await until(() => text().includes("size:126x42"));
  assert.throws(() => ack({ release: true }, caller), { code: "INVALID_ARGUMENT" });
  assert.throws(() => attach({ terminalId }, { ...caller, callerId: "other" }), { code: "FORBIDDEN" });
  const { replay, seq, session: { cols, rows, meta } } = attach({ terminalId }, caller);
  assert.deepEqual({ replay, seq, cols, rows, inline: meta?.inline, relayThreadId: meta?.relayThreadId },
    { replay: text(), seq: chunks.at(-1)?.seq, cols: 126, rows: 42, inline: true, relayThreadId: "relay" });
  await Promise.all([manager.kill(terminalId), manager.kill(terminalId)]);
  assert.deepEqual(exits.map(exit => exit.terminalId), [terminalId]);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

  chunks.length = 0;
  const { terminalId: normal } = await manager.open({ command: process.execPath, args: ["-e",
    'process.stdout.write("start:" + "中".repeat(55_000) + ":尾");'] }, undefined, owner);
  await until(() => exits.length === 2);
  assert.equal(exits[1].exitCode, 0);
  const result = manager.attach(normal);
  assert.equal(result.session.status, "exited");
  assert.equal(text(), "start:" + "中".repeat(55_000) + ":尾");
  assert.ok(chunks.every(e => Buffer.byteLength(e.data) <= 16 * 1024));
  assert.equal(result.seq, chunks.length);
  const replaySize = Buffer.byteLength(result.replay);
  assert.ok(replaySize <= 128 * 1024 && replaySize >= 128 * 1024 - 3);
  assert.match(result.replay, /^中+:尾$/);
});

test("standalone daemon scopes terminal events and resyncs slow peers on ACK or exit", { skip: !supported, timeout: 8000 }, async t => {
  if (skipIfOuterSandboxBlocksPty(t)) return;
  const f = await sandbox(t), onOpened = t.mock.method(PtyManager.prototype, "onOpened");
  await f.start();
  const manager = onOpened.mock.calls[0].this as PtyManager;
  const main = await f.connect("shell"), standalone = await f.connect("shell", undefined, true);
  const [full, scoped] = [main, standalone].map(client => {
    const events: Array<{ topic: string; payload: unknown; view?: number }> = [];
    client.onEvent((topic, payload, _owner, view) => { if (topic.startsWith("terminal.")) events.push({ topic, payload, view }); });
    return events;
  });
  const records = <T extends { terminalId: string }>(events: typeof full, topic: string, terminalId: string) =>
    events.flatMap(e => e.topic === topic && (e.payload as T).terminalId === terminalId ? [{ ...e, payload: e.payload as T }] : []);
  for (const kind of ["auth", "tui"] as const) {
    const inline = kind === "tui";
    const { terminalId } = await manager.open({ kind, meta: inline ? { inline } : undefined, command: process.execPath,
      args: ["-e", 'process.stdin.once("data", () => { console.log("fixture-output"); process.stdin.pause(); });'] },
    undefined, inline ? "plugin:hikoo.as-ai-has-written" : undefined);
    const { attachId } = await main.call("vortex.core", "terminal.attach", { terminalId }) as TerminalAttachResult;
    await main.call("vortex.core", "terminal.write", { terminalId, attachId, data: "go\n" });
    await until(() => records(full, "terminal.exit", terminalId).length > 0);
    await standalone.request("daemon.status");
    const output = records<TerminalDataEvent>(full, "terminal.data", terminalId).map(e => e.payload);
    assert.match(output.map(event => event.data).join(""), /fixture-output/);
    assert.ok(output.every(event => event.attachId === attachId));
    assert.deepEqual(scoped, []);
  }

  const { terminalId } = await manager.open({ command: process.execPath, kind: "tui", meta: { workbench: true }, args: ["-e", `
    process.stdin.setRawMode(true);
    console.log("ready");
    process.stdin.on("data", data => {
      if (String(data) !== "p") process.stdout.write("F".repeat(320 * 1024));
      console.log("echo:" + data); if (String(data) === "q") process.exit(9);
    });
  `] });
  const context = (webContentsId: number, windowKind: "standalone" | "host" = "standalone") =>
    ({ callerKind: "host", callerId: "host", windowKind, webContentsId }) as const;
  const call = (view: number, method: string, params: Record<string, unknown> = { terminalId }) =>
    standalone.call("vortex.core", "terminal." + method, params, context(view));
  const attach = async (view: number) => await call(view, "attach") as TerminalAttachResult;
  const first = (await attach(1)).attachId, second = (await attach(2)).attachId;
  const list = async (view: number) => (await call(view, "list", { scope: "workbench" }) as { sessions: TerminalSessionInfo[] }).sessions;
  assert.ok(first && second && first !== second);
  t.after(manager.onData(event => {
    if (event.attachId === second) manager.ack(terminalId, Buffer.byteLength(event.data), second);
  }));
  const write = (data: string) => call(2, "write", { terminalId, attachId: second, data });
  const output = () => records<TerminalDataEvent>(scoped, "terminal.data", terminalId);
  const echoes = (value: string) => output()
    .filter(({ payload }) => payload.data.includes("echo:" + value)).map(({ view, payload }) => [view, payload.attachId]);
  await write("p");
  await until(() => echoes("p").length === 2);
  assert.deepEqual(echoes("p"), [[1, first], [2, second]]);
  assert.match(manager.attach(terminalId).replay, /ready[\s\S]+echo:p/);
  const release = (attachId: string) => ({ terminalId, attachId, release: true });
  await assert.rejects(main.call("vortex.core", "terminal.ack", release(first), context(1, "host")), { code: "FORBIDDEN" });
  await assert.rejects(call(1, "write", { terminalId, attachId: second, data: "x" }), { code: "FORBIDDEN" });
  const exits = () => records<TerminalExitEvent>(scoped, "terminal.exit", terminalId).map(e => e.payload);
  const packets = (attachId: string) => output().filter(row => row.payload.attachId === attachId).map(row => row.payload);
  let slow = first;
  for (const tail of ["t", "q"]) {
    await write(tail);
    await until(() => echoes(tail).length > 0);
    assert.deepEqual(echoes(tail), [[2, second]]);
    const received = packets(slow).filter(event => !event.resync);
    const slowBytes = received.reduce((n, { data }) => n + Buffer.byteLength(data), 0);
    assert.ok(slowBytes >= 256 * 1024 && slowBytes <= 272 * 1024);
    const hints = () => output().filter(({ payload }) => payload.attachId === slow && payload.resync);
    if (tail === "t") {
      assert.deepEqual(hints(), []);
      await call(1, "ack", { terminalId, attachId: slow, bytes: slowBytes });
    } else await until(() => exits().length > 0);
    const [{ view, payload: hint }] = hints();
    assert.deepEqual([hints().length, view, hint.data, hint.seq], [1, 1, "", packets(second).at(-1)!.seq]);
    assert.ok(hint.seq > received.at(-1)!.seq + 1);
    if (tail === "t") await call(1, "ack", release(slow));
    else assert.ok(scoped.findIndex(e => e.payload === hint) < scoped.findIndex(e => e.payload === exits()[0]));
    const replay = await attach(1);
    assert.deepEqual([replay.seq, replay.session.status], [hint.seq, tail === "t" ? "running" : "exited"]);
    assert.ok(replay.replay.includes("echo:" + tail));
    slow = replay.attachId!;
  }
  assert.ok(packets(second).every(({ resync, seq }, i, events) => !resync && (i === 0 || seq === events[i - 1].seq + 1)));
  assert.deepEqual([exits()[0].exitCode, exits()[0].workbench], [9, true]);
  assert.equal((await list(2))[0].status, "exited");
  await call(2, "kill");
  await until(() => exits().length === 2 && exits()[1].removed === true);
  assert.deepEqual(await list(1), []);
  assert.deepEqual(records(full, "terminal.data", terminalId), []);
  assert.deepEqual(new Set(scoped.map(event => event.topic)), new Set(["terminal.opened", "terminal.data", "terminal.exit", "terminal.state"]));
  for (const events of [full, scoped]) {
    const states = records<TerminalStateEvent>(events, "terminal.state", terminalId);
    assert.ok(states.every(({ payload }) => payload.workbench === true));
    assert.equal(states.at(-1)?.payload.activity, "exited");
  }
});

test("ordinary remote terminals stream independently, resync after ACK and detach on disconnect", { skip: !supported, timeout: 12_000 }, async t => {
  const root = await temporaryDirectory(t, "Open Data PTY ");
  const helper = join(root, "pipe-helper");
  await writeFile(helper, '#!/bin/sh\nshift 4\nexec "$@"\n', { mode: 0o700 });
  const pty = new PtyManager(helper);
  t.after(() => pty.disposeAll());
  const { "terminal.open": open, "terminal.attach": attach, "terminal.ack": ack, "terminal.write": write } = new TerminalService({
    pty, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, { plan: async () => assert.fail("Unexpected session plan"),
    requireCurrentTuiPermission: async () => assert.fail("Unexpected session permission check") },
  root, () => assert.fail("Unexpected adapter lookup"), () => true).methods();
  const local = { callerKind: "host", callerId: "host" } as const;
  const remote = { ...local, terminalPeer: { connectionId: "remote:ordinary", webContentsId: 7 } };
  const { session: { terminalId } } = await open({ cwd: root, command: process.execPath, args: ["-e", [
    'require("node:fs").createReadStream("", { fd: 3 }).once("end", () => process.exit(0)).resume();',
    'process.stdin.on("data", data => {',
    '  if (String(data) === "burst") process.stdout.write("F".repeat(320 * 1024));',
    '  process.stdout.write("echo:" + data);',
    '});',
    "process.stderr.end();",
  ].join("\n")] }, local);
  const localData: TerminalDataEvent[] = [], remoteData: TerminalDataEvent[] = [];
  t.after(pty.onData((event, _owner, peer) => {
    if (peer) remoteData.push(event);
    else {
      localData.push(event);
      ack({ terminalId, bytes: Buffer.byteLength(event.data) }, local);
    }
  }));
  assert.equal(attach({ terminalId }, local).attachId, undefined);
  const initial = attach({ terminalId }, remote);
  assert.ok(initial.attachId);
  const localText = () => localData.map(event => event.data).join("");
  const remoteText = () => remoteData.map(event => event.data).join("");
  await write({ terminalId, data: "hello", attachId: initial.attachId }, remote);
  await until(() => localText().includes("echo:hello"));
  assert.equal(remoteText(), "echo:hello", "the ordinary remote attachment must receive the child output");
  assert.ok(remoteData.every(event => event.attachId === initial.attachId));
  assert.ok(localData.every(event => event.attachId === undefined));
  // The ordinary dock acknowledges its attachment using only the terminal ID.
  ack({ terminalId, bytes: Buffer.byteLength(remoteText()) }, remote);
  remoteData.length = 0;

  await write({ terminalId, data: "burst", attachId: initial.attachId }, remote);
  await until(() => localText().includes("echo:burst"));
  const remoteBytes = Buffer.byteLength(remoteText());
  assert.ok(remoteBytes >= 256 * 1024 && remoteBytes <= 272 * 1024);
  assert.ok(!remoteText().includes("echo:burst"));
  const latest = localData.at(-1)!.seq;
  ack({ terminalId, attachId: initial.attachId, bytes: remoteBytes }, remote);
  assert.deepEqual(remoteData.filter(event => event.resync), [{ terminalId, attachId: initial.attachId, seq: latest, data: "", resync: true }]);
  ack({ terminalId, bytes: 1 }, remote);
  assert.equal(remoteData.filter(event => event.resync).length, 1);
  const fresh = attach({ terminalId }, remote);
  assert.equal(fresh.seq, latest);
  assert.match(fresh.replay, /echo:burst$/);
  assert.ok(fresh.attachId && fresh.attachId !== initial.attachId);
  assert.throws(() => ack({ terminalId, attachId: initial.attachId, release: true }, remote), { code: "FORBIDDEN" });
  await write({ terminalId, data: "again", attachId: fresh.attachId }, remote);
  await until(() => localText().includes("echo:again"));
  assert.equal(remoteData.at(-1)?.data, "echo:again");
  assert.equal(remoteData.at(-1)?.attachId, fresh.attachId);

  pty.detachPeer(remote.terminalPeer);
  assert.equal(pty.ownsAttachment(terminalId, fresh.attachId, remote.terminalPeer), false);
  assert.equal(pty.isAttached(terminalId), true);
  const outputCount = remoteData.length;
  await write({ terminalId, data: "local" }, local);
  await until(() => localText().includes("echo:local"));
  assert.equal(remoteData.length, outputCount);
});

test("workbench activity settles silently, clears stale prompts on input and stops at exit", { skip: !supported, timeout: 12_000 }, async t => {
  const pipeHelper = join(await temporaryDirectory(t, "pty-activity-"), "pipe-helper");
  await writeFile(pipeHelper, '#!/bin/sh\nshift 4\nexec "$@"\n', { mode: 0o700 });
  const manager = new PtyManager(pipeHelper), states: TerminalStateEvent[] = [];
  t.after(() => manager.disposeAll());
  t.after(manager.onState(event => states.push(event)));
  const { terminalId, activity } = await manager.open({ command: process.execPath, meta: { workbench: true }, args: ["-e", [
    'require("node:fs").createReadStream("", { fd: 3 }).on("end", () => process.exit(0)).resume();',
    "process.stderr.end();",
    'process.stdin.on("data", data => {',
    '  if (String(data) === "o") {',
    '    process.stdout.write("\\x1b]0;Confirm?");',
    '    setTimeout(() => process.stdout.write("\\x07"), 40);',
    '  }',
    '  if (String(data) === "p") process.stdout.write("\\x1b[32mProceed [y/n]\\x1b[0m");',
    "});",
  ].join("\n")] });
  assert.equal(activity, "starting");
  const state = () => manager.info(terminalId)?.activity;
  await until(() => state() === "idle");
  assert.deepEqual(states.map(event => event.activity), ["idle"]);

  await manager.write(terminalId, "o");
  await until(() => state() === "active");
  await until(() => state() === "idle");
  assert.deepEqual(states.map(event => event.activity), ["idle", "active", "idle"]);

  await manager.write(terminalId, "p");
  await until(() => state() === "awaiting-input");
  assert.ok(manager.info(terminalId)?.lastOutputAt);
  await manager.write(terminalId, "y");
  assert.equal(state(), "active");
  await until(() => state() === "idle");
  assert.equal(states.filter(event => event.activity === "awaiting-input").length, 1);

  await manager.write(terminalId, "p");
  await until(() => state() === "active");
  await manager.stop(terminalId);
  assert.equal(state(), "exited");
  const count = states.length;
  await delay(1_850);
  assert.equal(states.length, count);
  assert.match(manager.attach(terminalId).replay, /Proceed \[y\/n\]/);
  assert.equal(states.at(-1)?.activity, "exited");
});

test("the daemon forwards terminal state only to shell scopes that can see the terminal", async t => {
  const f = await sandbox(t), onState = t.mock.method(PtyManager.prototype, "onState");
  await f.start();
  const main = await f.connect("shell"), standalone = await f.connect("shell", undefined, true), control = await f.connect("control");
  const watched = [main, standalone, control].map(client => {
    const seen: string[] = [];
    client.onEvent((topic, payload) => { if (topic === "terminal.state") seen.push((payload as TerminalStateEvent).terminalId); });
    return seen;
  });
  const publish = onState.mock.calls[0].arguments[0];
  publish({ terminalId: "pty-workbench", activity: "idle", workbench: true });
  publish({ terminalId: "pty-legacy", activity: "idle" });
  await Promise.all([main, standalone, control].map(client => client.request("daemon.status")));
  assert.deepEqual(watched, [["pty-workbench", "pty-legacy"], ["pty-workbench"], []]);
});

test("control pipe EOF reaps the terminal child even when it ignores HUP and TERM", { skip: !supported, timeout: 8000 }, async t => {
  if (skipIfOuterSandboxBlocksPty(t)) return;
  const child = spawn(helper, ["80", "24", "3", "--", process.execPath, "-e",
    'process.on("SIGHUP",()=>{}); process.on("SIGTERM",()=>{}); process.stdout.write("pid="+process.pid+"\\n"); setInterval(()=>{},10_000);'],
    { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  const control = child.stdio[3] as Writable;
  t.after(async () => { control.end(); await closed; });
  let text = "";
  child.stdout!.on("data", chunk => { text += String(chunk); });
  child.stderr!.resume();
  const pidLine = /^pid=(\d+)\r?\n/m;
  await until(() => pidLine.test(text));
  const pid = Number(pidLine.exec(text)?.[1]);
  assert.ok(pid > 1);
  assert.equal(child.stdin!.writableEnded, false);
  control.end();
  assert.deepEqual(await closed, [null, "SIGKILL"]);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
