import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fromJsonRpcError, timeoutError, VortexError, type HarnessMessagePart, type HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import {
  DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS,
  AcpReplayCollector, AcpStdioSession, AcpTurnStream, acpSessionPermissions, buildAcpMcpServers, classifyAcpError, extractServedModel,
  findAcpModelOptionValue, isConfiguredAcpMcpPermission, listAcpNativeSessions, mergeNativeSessionLists,
  connectAcpStdio, openAcpSession, readAcpCommands, readAcpHistory, withAcpColdStartRetry,
} from "./acp.js";
import { cachedFileSize, checkNativeSessionId, linkLoginFile } from "./adapter.js";
import { JsonRpcPeer } from "./json-rpc.js";
import { buildSessionMetrics, computeTokensPerSec, extractAcpPromptUsage, extractAcpUsageUpdate, mergeSessionMetrics, resolveModelContextWindow } from "./metrics.js";
import { walkFiles } from "./storage.js";
import { LineTransport } from "./transport.js";
import { agent, fakeAgent, temporary } from "./test/acp-fixture.js";

const chunk = (role: string, text: string) => ({ sessionUpdate: role + "_chunk", content: { type: "text", text } });
const textOf = (part: HarnessMessagePart) => part.type === "text" ? part.text : undefined;

test("ACP launches through the workspace wrapper and removes internal sandbox variables", { skip: process.platform === "win32" }, async t => {
  const f = await fakeAgent(t);
  const wrapper = join(f.cwd, "workspace wrapper"), marker = join(f.cwd, "wrapped");
  await writeFile(wrapper, `#!/bin/sh
[ -z "$HIKOO_SANDBOX_EXEC" ] && [ -z "$HIKOO_SANDBOX_TMP_ROOT" ] || exit 8
printf 'used' > "$HIKOO_TEST_MARKER"
exec "$@"
`, { mode: 0o700 });
  const plan = f.plan("history");
  const connection = await connectAcpStdio({ ...plan, env: { ...plan.env,
    HIKOO_SANDBOX_EXEC: wrapper, HIKOO_SANDBOX_TMP_ROOT: f.cwd, HIKOO_TEST_MARKER: marker,
  } }, agent);
  try { assert.equal(await readFile(marker, "utf8"), "used"); }
  finally { await connection.stop(); }
});

test("ACP uses a separate budget for new, resume fallback, and both history load calls", async t => {
  const f = await fakeAgent(t), call = t.mock.method(JsonRpcPeer.prototype, "call");
  const fresh = await openAcpSession(await f.connect("history"), { ...agent, cwd: f.cwd });
  await fresh.close();
  const resumed = await openAcpSession(await f.connect("resume-fallback"), { ...f.resume, sessionOpenTimeoutMs: 71_000 });
  await resumed.close();
  await readAcpHistory(f.plan("moved-history", join(f.cwd, "missing-workspace")), {
    ...agent, entryPath: process.execPath, nativeSessionId: "native", timeoutMs: 2_000, sessionOpenTimeoutMs: 68_000,
  });
  const durations = call.mock.calls.flatMap(({ arguments: [method, , timeout] }) =>
    /^(initialize|session\/(?:new|load|resume))$/.test(method) ? [[method, timeout]] : []);
  assert.deepEqual(durations, [
    ["initialize", 5_000], ["session/new", DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS],
    ["initialize", 5_000], ["session/load", 71_000], ["session/resume", 71_000],
    ["initialize", 2_000], ["session/load", 68_000], ["session/load", 68_000],
  ]);
  assert.equal(DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS, 60_000);
});

test("ACP initializes within its own deadline and does not retry an initialization timeout", async t => {
  const f = await fakeAgent(t), cleanup = t.mock.fn(async () => {});
  const attempt = t.mock.fn(() => connectAcpStdio(f.plan("initialize-timeout"), { ...agent, timeoutMs: 120, onStop: cleanup }));
  await assert.rejects(withAcpColdStartRetry(attempt, { backoffMs: 1 }), {
    code: "TIMEOUT",
    details: { code: "ACP_INITIALIZE_TIMEOUT", phase: "initialize", method: "initialize", timeoutMs: 120 },
  });
  assert.equal(attempt.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 1);
});

test("ACP retries once after the timed-out child and its mounted resources have been cleaned up", async t => {
  const f = await fakeAgent(t), mount = join(f.cwd, "mounted-skill");
  await writeFile(mount, "fixture");
  const cleanup = t.mock.fn(() => rm(mount));
  let firstError: unknown;
  const attempt = t.mock.fn(async (number: number) => {
    if (number === 2) {
      assert.equal(cleanup.mock.callCount(), 1);
      await assert.rejects(lstat(mount), { code: "ENOENT" });
      const pid = Number(await readFile(join(f.cwd, "agent.pid"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    const connection = await f.connect(number === 1 ? "new-timeout" : "history", undefined, {
      diagnostics: [[/waiting for fixture MCP/, "MCP startup"]],
      ...(number === 1 && { onStop: cleanup }),
    });
    // The first attempt must time out. Allow the retry time to start a fresh process on Windows.
    return openAcpSession(connection, { ...agent, cwd: f.cwd, sessionOpenTimeoutMs: number === 1 ? 120 : 5_000,
      mcpServers: [{ type: "http", name: "fixture", url: "http://localhost", headers: [{ name: "authorization", value: "private-fixture" }] }],
    }).catch(error => { firstError = error; throw error; });
  });
  const session = await withAcpColdStartRetry(attempt, { backoffMs: 1 });
  assert.deepEqual(attempt.mock.calls.map(call => call.arguments[0]), [1, 2]);
  assert.equal(session.nativeSessionId, "native");
  assert.ok(firstError instanceof VortexError);
  assert.equal(firstError.code, "TIMEOUT");
  assert.deepEqual(firstError.details, { code: "ACP_SESSION_OPEN_TIMEOUT", phase: "session-open", method: "session/new",
    timeoutMs: 120, mcpServers: ["fixture"], retryable: true, diagnostic: "MockACP ACP diagnostic: MCP startup." });
  assert.doesNotMatch(firstError.message, /SIGTERM|private-fixture/);
  await session.close();
});

for (const method of ["session/update", "session/request_permission"] as const) {
  test(`ACP skips retry after ${method} arrives before a session/new timeout`, async t => {
    const onNew = t.mock.fn((_attempt: number) => {});
    const stopAndConfirmCleanup = t.mock.fn(async () => true);
    const opening = withAcpColdStartRetry(async attempt => {
      const input = new PassThrough(), output = new PassThrough();
      const peer = new JsonRpcPeer(new LineTransport({ input, output }));
      const agentPeer = new JsonRpcPeer(new LineTransport({ input: output, output: input }));
      const stop = async () => { peer.close(); agentPeer.close(); };
      t.after(stop);
      agentPeer.onRequest("session/new", () => {
        onNew(attempt);
        if (attempt === 2) return { sessionId: "duplicate" };
        if (method === "session/update") {
          agentPeer.notify(method, { sessionId: "native", update: chunk("agent", "Session started") });
        } else {
          void agentPeer.call(method, { session: { sessionId: "native" }, options: [] }).catch(() => undefined);
        }
        return new Promise(() => {});
      });
      return openAcpSession({
        peer, steering: false, closeSession: false, agentCapabilities: {}, failureContext: () => undefined,
        stop, stopAndConfirmCleanup: async () => { await stop(); return stopAndConfirmCleanup(); },
      }, { ...agent, cwd: process.cwd(), sessionOpenTimeoutMs: 60 });
    }, { backoffMs: 1 });
    await assert.rejects(opening, {
      code: "TIMEOUT",
      message: /Automatic retry was skipped to avoid creating a duplicate session/,
      details: { code: "ACP_SESSION_OPEN_TIMEOUT", phase: "session-open", method: "session/new",
        timeoutMs: 60, mcpServers: [], sessionObserved: true, retryable: false },
    });
    assert.deepEqual(onNew.mock.calls.map(call => call.arguments[0]), [1]);
    assert.equal(stopAndConfirmCleanup.mock.callCount(), 1);
  });
}

test("ACP retry requires cleanup confirmation and stops on resume, abort, or a second failure", async t => {
  const f = await fakeAgent(t);
  const resume = t.mock.fn(async () =>
    openAcpSession(await f.connect("resume-timeout"), { ...f.resume, sessionOpenTimeoutMs: 60 }));
  await assert.rejects(withAcpColdStartRetry(resume), {
    code: "TIMEOUT",
    details: { code: "ACP_SESSION_OPEN_TIMEOUT", phase: "session-open", method: "session/resume",
      timeoutMs: 60, mcpServers: [], retryable: false },
  });
  assert.equal(resume.mock.callCount(), 1);

  const failedCleanup = t.mock.fn(async () => {
    const connection = await f.connect("new-timeout", undefined, { onStop: async () => { throw new Error("cleanup failed"); } });
    return openAcpSession(connection, { ...agent, cwd: f.cwd, sessionOpenTimeoutMs: 60 });
  });
  await assert.rejects(withAcpColdStartRetry(failedCleanup), (error: VortexError) => error.details?.retryable === false);
  assert.equal(failedCleanup.mock.callCount(), 1);

  const timeout = timeoutError("Timed out", { code: "ACP_SESSION_OPEN_TIMEOUT", method: "session/new", retryable: true });
  const attempt = t.mock.fn(async () => { throw timeout; });
  await assert.rejects(withAcpColdStartRetry(attempt, { resume: true, backoffMs: 1 }), timeout);
  assert.equal(attempt.mock.callCount(), 1);
  attempt.mock.resetCalls();
  await assert.rejects(withAcpColdStartRetry(attempt, { backoffMs: 1 }), timeout);
  assert.equal(attempt.mock.callCount(), 2);

  const controller = new AbortController();
  const aborting = t.mock.fn(async () => {
    queueMicrotask(() => controller.abort());
    throw timeout;
  });
  await assert.rejects(withAcpColdStartRetry(aborting, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(aborting.mock.callCount(), 1);
});

test("ACP exposes commands sent before session/new returns and replaces them with an empty update", async t => {
  const { cwd, connect } = await fakeAgent(t);
  const session = await openAcpSession(await connect("commands"), { ...agent, cwd });
  const events: HarnessTurnEvent[] = [];
  t.after(session.onEvent(event => events.push(event)));
  assert.deepEqual((await session.status()).availableCommands, [
    { name: "compact", description: "Reduce context", argHint: "[focus]", dispatch: "prompt" },
  ]);
  await session.send("/compact");
  assert.deepEqual(events.find(event => event.type === "commands"), { type: "commands", commands: [] });
  assert.deepEqual((await session.status()).availableCommands, []);
});

test("ACP commands preserve the first valid name, source and a safe single line of metadata", () => {
  assert.equal(readAcpCommands({}), undefined);
  assert.deepEqual(readAcpCommands([
    null, ...["/", "//help", " help", "too long", "ab/xy", "a\u0085b", "x".repeat(129)].map(name => ({ name })),
    { name: "/Review:foo_bar-v2.1", source: "builtin", _meta: { source: "skill" },
      description: "  First\r\nline\u0000here\u2028too  ", input: { hint: "[base]\t[head]" }, argHint: "fallback" },
    { name: "review:FOO_BAR-v2.1", description: "duplicate" },
    { name: "format", source: "unknown", _meta: { source: "workspace" }, input: { hint: " " }, argHint: "fallback" },
    { name: "inspect", _meta: { source: "skill" } },
    { name: "diff", source: "user" }, { name: "summarize", source: "command" },
    { name: "help", source: "unknown", description: " \n ", argHint: 3 },
  ]), [
    { name: "Review:foo_bar-v2.1", description: "First line here too", argHint: "[base] [head]", source: "builtin", dispatch: "prompt" },
    { name: "format", argHint: "fallback", source: "project", dispatch: "prompt" },
    { name: "inspect", source: "skill", dispatch: "prompt" },
    { name: "diff", source: "project", dispatch: "prompt" },
    { name: "summarize", source: "project", dispatch: "prompt" },
    { name: "help", dispatch: "prompt" },
  ]);
});

test("ACP command limits retain the first 256 valid entries in wire order", () => {
  const batch = Array.from({ length: 300 }, (_, index) => ({ name: `cmd-${index}` }));
  const first = { ...batch[0], description: "x".repeat(241), argHint: "y".repeat(121) };
  const commands = readAcpCommands([null, first, ...batch])!;
  assert.deepEqual(commands.map(command => command.name), batch.slice(0, 256).map(command => command.name));
  assert.equal(commands[0].description, "x".repeat(240));
  assert.equal(commands[0].argHint, "y".repeat(120));
});

test("merged native archives prefer the current duplicate and apply one global limit", () => {
  const row = (nativeSessionId: string, updatedAt: string) => ({ nativeSessionId, updatedAt, targetId: "example" });
  const current = [row("same", "2026-12-01"), row("new", "2026-12-02")];
  const previous = [row("old", "2026-12-03"), row("same", "2026-12-04")];
  const expected = [previous[0], current[1], current[0]];
  for (const limit of [undefined, 2]) assert.deepEqual(mergeNativeSessionLists([current, previous], limit), expected.slice(0, limit));
});

test("AcpTurnStream merges text, reasoning, and tool updates", () => {
  const events: HarnessTurnEvent[] = [], stream = new AcpTurnStream("m1", (event) => events.push(event));
  stream.update(chunk("agent_thought", "think "));
  stream.update({ sessionUpdate: "tool_call", toolCallId: "t1", name: "read_file", status: "in_progress", rawInput: { path: "a.ts" } });
  stream.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "ok" });
  stream.update(chunk("agent_message", "done"));
  assert.deepEqual([stream.text.join(""), stream.reasoning.join("")], ["done", "think "]);
  assert.deepEqual(events.map(({ type }) => type), ["reasoning-delta", "tool-update", "tool-update", "text-delta"]);
  assert.deepEqual(stream.toAssistantParts().map(({ type }) => type), ["reasoning", "tool", "text"]);
});

function promptSession(t: TestContext, promptIdleTimeoutMs?: number, steering = false) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const input = new PassThrough(), output = new PassThrough();
  const peer = new JsonRpcPeer(new LineTransport({ input, output }));
  const remote = new JsonRpcPeer(new LineTransport({ input: output, output: input }));
  let finish!: () => void;
  remote.onRequest("session/prompt", () => new Promise(resolve => { finish = () => resolve({ stopReason: "end_turn" }); }));
  const cancel = t.mock.fn();
  remote.onNotification("session/cancel", cancel);
  const session = new AcpStdioSession({ ...agent, nativeSessionId: "fixture", blockingToolWarnDelayMs: 20, promptIdleTimeoutMs,
    connection: { peer, agentCapabilities: {}, steering, closeSession: false, failureContext: () => undefined,
      stop: async () => peer.close() } });
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  t.after(async () => { finish?.(); await session.close(); remote.close(); });
  const update = (toolCallId: string, fields: Record<string, unknown>, sessionUpdate = "tool_call") =>
    remote.notify("session/update", { sessionId: session.nativeSessionId, update: { sessionUpdate, toolCallId, ...fields } });
  return { session, peer, remote, events, cancel, update, finish: () => finish(), notices: () => events.filter(event => event.type === "notice") };
}

test("ACP warns once per blocking tool and leaves the prompt running", async t => {
  const f = promptSession(t);
  const turn = f.session.send("wait", { messageId: "watch-turn" });
  f.update("schedule", { status: "pending", rawInput: { IsDaemon: false }, _meta: { toolName: "schedule" } });
  f.update("question", { name: "ask_question", status: "in_progress" });
  f.update("camel", { title: "AskUserQuestion", status: "pending" });
  t.mock.timers.tick(19);
  assert.deepEqual(f.notices(), []);
  t.mock.timers.tick(1);
  for (const id of ["schedule", "question", "camel"]) f.update(id, { status: "in_progress" }, "tool_call_update");
  t.mock.timers.tick(20);
  const notices = f.notices();
  assert.deepEqual(notices.map(event => [event.messageId, event.level]), Array(3).fill(["watch-turn", "warn"]));
  assert.match(notices[0].text, /schedule.*schedule_task/);
  assert.match(notices[1].text, /ask_question.*ask_user/);
  assert.match(notices[2].text, /AskUserQuestion.*ask_user/);
  assert.equal(f.cancel.mock.callCount(), 0);
  f.finish();
  assert.equal((await turn).complete, true);
});

test("ACP excludes daemon schedules and other tools and clears terminal tool updates", async t => {
  const f = promptSession(t);
  const turn = f.session.send("wait");
  f.update("daemon", { name: "schedule", status: "pending", rawInput: { IsDaemon: true } });
  f.update("late-daemon", { name: "engine/schedule", status: "pending" });
  for (const name of ["run_command", "invoke_subagent", "mcp__hikoo-secretary__ask_user", "mcp__third_party__schedule"]) {
    f.update(name, { name, status: "in_progress" });
  }
  f.update("done", { name: "CronCreate", status: "pending" });
  f.update("failed", { name: "ScheduleWakeup", status: "pending" });
  t.mock.timers.tick(10);
  f.update("late-daemon", { rawInput: '{"isDaemon":true}' }, "tool_call_update");
  f.update("late-daemon", { status: "in_progress" }, "tool_call_update");
  f.update("done", { status: "completed" }, "tool_call_update");
  f.update("failed", { status: "failed" }, "tool_call_update");
  t.mock.timers.tick(30);
  assert.deepEqual(f.notices(), []);
  assert.equal(f.cancel.mock.callCount(), 0);
  f.finish();
  await turn;
});

test("ACP clears watchdog timers when the turn ends or the peer closes", async t => {
  const f = promptSession(t);
  const turn = f.session.send("finish");
  f.update("reuse", { name: "schedule", status: "in_progress" });
  f.finish();
  await turn;
  t.mock.timers.tick(20);
  const disconnected = f.session.send("disconnect");
  f.update("reuse", { name: "schedule", status: "in_progress" });
  f.peer.close();
  t.mock.timers.tick(20);
  await assert.rejects(disconnected, { code: "UNAVAILABLE" });
  assert.deepEqual(f.notices(), []);
});

test("ACP prompt stays connected beyond 15 minutes with session updates and permission requests", async t => {
  const f = promptSession(t);
  const sessionId = f.session.nativeSessionId;
  const pending = f.session.send("keep working");
  t.mock.timers.tick(600_000);
  f.remote.notify("session/update", { sessionId, update: chunk("agent_message", "still ") });
  t.mock.timers.tick(600_000);
  f.remote.notify("session/update", { sessionId, update: chunk("agent_thought", "checking") });

  t.mock.timers.tick(600_000);
  await f.remote.call("session/request_permission", { sessionId, options: [{ kind: "reject_once", optionId: "deny" }] });
  t.mock.timers.tick(600_000);
  f.remote.notify("session/update", { sessionId, update: chunk("agent_message", "working") });
  f.finish();
  const result = await pending;
  assert.equal(result.complete, true);
  assert.equal(result.text, "still working");
  assert.equal(f.peer.isClosed, false);
});

test("ACP disposes the prompt observer and ignores late activity from a previous turn", async t => {
  const f = promptSession(t, 20), dispose = t.mock.fn();
  let lateTouch!: () => void;
  const first = f.session.send("first", { watchPromptActivity(touch) { lateTouch = touch; return dispose; } });
  f.finish();
  await first;
  assert.equal(dispose.mock.callCount(), 1);
  const second = f.session.send("second");
  t.mock.timers.tick(15);
  lateTouch();
  t.mock.timers.tick(5);
  f.finish();
  await assert.rejects(second, { code: "TIMEOUT" });
});

test("ACP prompt times out and disconnects after sustained silence in its own session", async t => {
  const f = promptSession(t, 20);
  const failed = assert.rejects(f.session.send("silent"), {
    code: "TIMEOUT", details: { method: "session/prompt" }, message: /without session activity/,
  });
  t.mock.timers.tick(19);
  assert.equal(f.peer.isClosed, false);
  f.remote.notify("session/update", { sessionId: "other", update: chunk("agent_message", "unrelated") });
  t.mock.timers.tick(1);
  await failed;
  assert.equal(f.peer.isClosed, true);
  assert.deepEqual(f.events.map(event => event.type), ["turn-started", "turn-failed", "session-closed"]);
});

test("ACP prompt times out despite empty updates and unusable permission options", async t => {
  const f = promptSession(t, 20);
  const failed = assert.rejects(f.session.send("silent"), { code: "TIMEOUT" });
  const sessionId = f.session.nativeSessionId;
  for (const update of [null, {}, { sessionUpdate: " " }]) {
    t.mock.timers.tick(5);
    f.remote.notify("session/update", { sessionId, update });
  }
  for (const params of [
    { sessionId },
    { sessionId, options: [{ kind: "allow_once", optionId: " " }, { kind: "unknown", optionId: "id" }] },
    { options: [{ kind: "allow_once", optionId: "yes" }] },
  ]) assert.deepEqual(await f.remote.call("session/request_permission", params), { outcome: { outcome: "cancelled" } });
  assert.equal(f.peer.isClosed, false);
  t.mock.timers.tick(5);
  await failed;
  assert.equal(f.peer.isClosed, true);
});

test("AcpReplayCollector joins chunks and preserves Trae and Qwen message boundaries", () => {
  const user = (text: string) => chunk("user_message", text);
  const assistant = (text: string) => chunk("agent_message", text);
  const trae = (messageId: string, text: string) => ({ ...user(text), messageId });
  const qwen = (id: string, segmentId: string, text: string) => ({
    ...user(text), _meta: { qwenTranscript: { sourceRecordIds: [id], segmentId } },
  });
  for (const [updates, expected, roles] of [
    [[user("Q1"), assistant("A"), assistant("1"), user("Q2"), chunk("agent_thought", "plan"), assistant("A2")],
      ["Q1", "A1", "Q2", "A2"], ["user", "assistant", "user", "assistant"]],
    [[trae("m1", "FIRST"), assistant("ACK1"), trae("m2", "RETRY"), trae("m3", "LAST"), assistant("ACK2")],
      ["FIRST", "ACK1", "RETRY", "LAST", "ACK2"], ["user", "assistant", "user", "user", "assistant"]],
    [[qwen("u1", "u1:0", "Q1"), assistant("A1"), qwen("u2", "u2:0", "Q2_A"), qwen("u2", "u2:1", "_B"),
      qwen("u3", "u3:0", "Q3"), assistant("A3")], ["Q1", "A1", "Q2_A_B", "Q3", "A3"], ["user", "assistant", "user", "user", "assistant"]],
  ] as const) {
    const collector = new AcpReplayCollector();
    for (const update of updates) collector.update(update);
    assert.deepEqual(collector.finish().map(({ id, role, parts }) => [id, role, parts.flatMap(part => textOf(part) ?? []), parts.length]),
      expected.map((text, i) => ["acp-" + i, roles[i], [text], roles.length === 4 && i === 3 ? 2 : 1]));
  }
});

test("ACP model options match tuple, qualified, and bare names", () => {
  const tuple = JSON.stringify(["dashscope", "qwen3-coder-plus"]);
  const bare = "doubao-seed-1.6", qualified = "tencent/glm-5.0";
  const config = [{ id: "model", options: [tuple, bare, qualified].map(value => ({ value })) }];
  for (const [target, expected] of [
    [{ provider: "dashscope", model: "qwen3-coder-plus" }, tuple], [{ provider: "tencent", model: "glm-5.0" }, qualified],
    [{ model: "glm-5.0" }, qualified], [{ model: bare }, bare],
  ] as const) assert.equal(findAcpModelOptionValue(config, target), expected);
});

test("ACP served models and auth errors normalize provider forms without exposing credentials", () => {
  const model = "qa-vendor/hikoo-test-model";
  for (const value of [model, model + "(openai)", "$runtime|anthropic|" + model + "(anthropic)"]) assert.equal(extractServedModel(value), model);
  assert.equal(extractServedModel('["dashscope","qwen3-coder-plus"]'), "qwen3-coder-plus");
  const wireError = (data: Record<string, unknown>) => fromJsonRpcError({ code: -32603, message: "Internal error", data });
  for (const [error, usingGateway] of [
    [new VortexError("INTERNAL", "HTTP 401: invalid_api_key"), true],
    [new VortexError("INTERNAL", "authentication_error: invalid x-api-key"), false],
    [wireError({ details: "HTTP 401 Unauthorized: invalid_api_key sk-fixture" }), true],
    [wireError({ message: "status 401", additional_details: "invalid_api_key" }), false],
  ] as const) {
    const classified = classifyAcpError(error, { label: agent.label, usingGateway });
    assert.ok(classified instanceof VortexError);
    assert.deepEqual([classified.code, classified.details?.code],
      ["FAILED_PRECONDITION", usingGateway ? "GATEWAY_AUTH_FAILED" : "LOGIN_REQUIRED"]);
    assert.doesNotMatch(classified.message, /sk-fixture/);
  }
});

test("ACP stdio MCP respects tool cwd, isolates credentials, and gates SSE", async (t) => {
  const cwd = await temporary(t), toolDir = join(cwd, "tool");
  await mkdir(toolDir);
  const args = ["-e", "console.log(JSON.stringify({ cwd: process.cwd(), own: process.env.TOOL_KEY, leaked: process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || null }))"];
  const sse = { name: "events", transport: "sse" as const, url: "http://127.0.0.1:9999/sse" };
  const configs = [toolDir, undefined].map((dir, i) => ({
    name: "tool-" + i, transport: "stdio" as const, command: process.execPath, args, cwd: dir, env: { TOOL_KEY: "tool-" + i },
  }));
  const options = { ...agent, cwd, agentCapabilities: { mcpCapabilities: { http: true, sse: true } } };
  const [first, second, events, ...rest] = await buildAcpMcpServers([...configs, sse], options);
  assert.deepEqual(rest, []);
  for (const [i, server] of [first, second].entries()) {
    assert.ok("command" in server);
    const env = { OPENAI_API_KEY: "parent", ANTHROPIC_API_KEY: "sibling", ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
    const result = JSON.parse(execFileSync(server.command, server.args, { cwd, env, encoding: "utf8" }));
    assert.deepEqual({ ...result, cwd: await realpath(result.cwd) }, { cwd: await realpath(configs[i].cwd ?? cwd), own: "tool-" + i, leaked: null });
  }
  assert.deepEqual(events, { type: "sse", name: sse.name, url: sse.url, headers: [] });
  await assert.rejects(buildAcpMcpServers([sse], { ...options, agentCapabilities: { mcpCapabilities: { http: true, sse: false } } }), { code: "NOT_SUPPORTED" });
});

test("ACP sessions pass prompt, extra dirs, model and one-time permissions; auth failure closes", async (t) => {
  const { cwd, connect } = await fakeAgent(t), extraDirs = [join(cwd, "extra")];
  for (const [policy, optionId] of [[undefined, "reject_once"], ["allow-once", "allow_once"]] as const) {
    const conn = await connect("permissions");
    const session = await openAcpSession(conn, { ...agent, cwd, extraDirs, systemPrompt: "identity", model: { model: "model-b" }, permissionPolicy: policy });
    const turn = await session.send("hi"), { opened, decisions } = JSON.parse(turn.text ?? "");
    assert.deepEqual([turn.complete, turn.servedModel], [true, "vendor/model-b"]);
    assert.deepEqual([opened.systemPrompt, opened.additionalDirectories], [{ mode: "append", content: [{ type: "text", text: "identity" }] }, extraDirs]);
    assert.deepEqual(decisions, [{ outcome: { outcome: "selected", optionId } }, { outcome: { outcome: "cancelled" } }]);
    await session.close();
    assert.ok(conn.peer.isClosed);
  }
  const auth = await connect("auth");
  assert.deepEqual(auth.authMethods, [{ id: "login", name: "Sign in" }]);
  await assert.rejects(openAcpSession(auth, { ...agent, cwd }), { code: "FAILED_PRECONDITION", details: { code: "LOGIN_REQUIRED" } });
  assert.ok(auth.peer.isClosed);
});

test("ACP uses the append extension or prefixes system instructions once for a new session", async t => {
  const { cwd, connect, resume } = await fakeAgent(t);
  for (const { scenario, options, systemPrompt, first, antigravityAppend } of [
    { scenario: "prompt-append", options: agent, systemPrompt: "  identity  ", first: "first", antigravityAppend: true },
    { scenario: "prompt-append", options: resume, systemPrompt: "  identity  ", first: "first", antigravityAppend: true },
    { scenario: "prompt-fallback", options: agent, systemPrompt: "  identity  ", first: "[System Instructions]\nidentity\n\nfirst" },
    { scenario: "prompt-fallback", options: resume, systemPrompt: "  identity  ", first: "first" },
    { scenario: "prompt-fallback", options: agent, systemPrompt: "  ", first: "first" },
  ]) {
    const session = await openAcpSession(await connect(scenario), { ...options, cwd, systemPrompt });
    try {
      await assert.rejects(session.send(" "), { code: "INVALID_ARGUMENT" });
      const firstReply = JSON.parse((await session.send("first")).text!);
      const secondReply = JSON.parse((await session.send("second")).text!);
      assert.equal(firstReply.opened?.systemPrompt, undefined);
      assert.deepEqual(firstReply.opened?._meta, antigravityAppend
        ? { antigravity: { systemPrompt: { append: "identity" } } } : undefined);
      assert.deepEqual([firstReply.sent, secondReply.sent], [first, "second"]);
    } finally {
      await session.close();
    }
  }
});

test("ACP retries fallback instructions only after a first prompt rejected before output", async t => {
  const { cwd, connect } = await fakeAgent(t);
  for (const [scenario, expectedRetry] of [
    ["prompt-rejected", "[System Instructions]\nidentity\n\nretry"],
    ["prompt-error-after-output", "retry"],
  ]) {
    await t.test(scenario, async () => {
      const session = await openAcpSession(await connect(scenario), { ...agent, cwd, systemPrompt: "identity" });
      try {
        await assert.rejects(session.send("first"), { code: "INVALID_ARGUMENT" });
        const retry = await session.send("retry");
        assert.equal(retry.complete, true);
        assert.equal(JSON.parse(retry.text!).sent, expectedRetry);
        assert.equal(JSON.parse((await session.send("next")).text!).sent, "next");
      } finally {
        await session.close();
      }
    });
  }
});

test("ACP protects pending instructions before sending published or explicitly marked slash commands", async t => {
  const { cwd, connect } = await fakeAgent(t);
  const connection = await connect("prompt-commands");
  const session = await openAcpSession(connection, { ...agent, cwd, systemPrompt: "identity" });
  const rpc = t.mock.method(connection.peer, "call");
  const events: HarnessTurnEvent[] = [];
  t.after(session.onEvent(event => events.push(event)));

  const refused = { code: "FAILED_PRECONDITION", details: { deliveryUncertain: false } };
  await assert.rejects(session.send(" /CoMpAcT [focus] "), refused);
  await assert.rejects(session.send("/brief [focus]", { nativeCommand: true }), refused);
  assert.equal(rpc.mock.calls.some(call => call.arguments[0] === "session/prompt"), false);
  assert.equal((await session.status()).state, "idle");
  assert.deepEqual((await session.history()).messages, []);
  assert.deepEqual(events, []);

  const ordinary = await session.send("Apply the instructions");
  assert.equal(JSON.parse(ordinary.text!).sent, "[System Instructions]\nidentity\n\nApply the instructions");
  const command = await session.send("/compact [focus]");
  assert.equal(command.complete, true);
  assert.equal(JSON.parse(command.text!).sent, "/compact [focus]");
  const marked = await session.send("/brief [focus]", { nativeCommand: true });
  assert.equal(marked.complete, true);
  assert.equal(JSON.parse(marked.text!).sent, "/brief [focus]");
});

test("ACP keeps ordinary slash-shaped input and existing command-ready paths", async t => {
  const { cwd, connect, resume } = await fakeAgent(t);
  for (const { scenario, options, systemPrompt, nativeCommand, input, expected } of [
    { scenario: "prompt-commands", options: agent, systemPrompt: "identity", nativeCommand: true, input: "/compact/file",
      expected: "[System Instructions]\nidentity\n\n/compact/file" },
    { scenario: "prompt-commands", options: agent, systemPrompt: "identity", input: "/compact-other",
      expected: "[System Instructions]\nidentity\n\n/compact-other" },
    { scenario: "prompt-append-commands", options: agent, systemPrompt: "identity", input: "/compact", expected: "/compact" },
    { scenario: "prompt-commands", options: resume, systemPrompt: "identity", input: "/compact", expected: "/compact" },
    { scenario: "prompt-commands", options: agent, systemPrompt: undefined, input: "/compact", expected: "/compact" },
  ]) {
    const session = await openAcpSession(await connect(scenario), { ...options, cwd, systemPrompt });
    try {
      assert.ok((await session.status()).availableCommands?.some(command => command.name === "compact"));
      assert.equal(JSON.parse((await session.send(input, { nativeCommand })).text!).sent, expected);
    } finally {
      await session.close();
    }
  }
});

test("ACP live, offline and resumed history reuse cursors; deleted cwd still lists sessions", async (t) => {
  const fixture = await fakeAgent(t), cwd = join(fixture.cwd, "workspace");
  await mkdir(cwd);
  const session = await openAcpSession(await fixture.connect("history", cwd), { ...agent, cwd });
  assert.equal(await session.fileSize(), 0);
  for (const prompt of ["Q1", "Q2"]) await session.send(prompt);
  assert.equal(await session.fileSize(), Buffer.byteLength("Q1A1Q2A2"));
  const live = await session.history({ limit: 2 }), page = { limit: 2, beforeId: live.oldestId };
  assert.ok(live.messages.length === 2 && page.beforeId);
  const check = ({ messages }: Awaited<ReturnType<typeof session.history>>) =>
    assert.deepEqual(messages.map(({ role, parts }) => [role, textOf(parts[0])]), [["user", "Q1"], ["assistant", "A1"]]);
  check(await session.history(page));
  const pending = session.send("wait");
  await session.interrupt();
  assert.equal((await pending).complete, false);
  await session.close();
  await rm(cwd, { recursive: true });
  const plan = fixture.plan("history", cwd), options = { ...agent, cwd, entryPath: process.execPath, nativeSessionId: "native" };
  check(await readAcpHistory(plan, { ...options, ...page }));
  assert.deepEqual((await listAcpNativeSessions(plan, options)).map(({ nativeSessionId }) => nativeSessionId), ["s-1", "s-2", "s-3"]);
  await mkdir(cwd);
  const resumed = await openAcpSession(await fixture.connect("history", cwd), { ...fixture.resume, cwd });
  check(await resumed.history(page));
});

test("ACP counts replay and new UTF-8 transcript payload even with an external history reader", async t => {
  const { connect, resume } = await fakeAgent(t);
  const conn = await connect("history");
  const readHistory = t.mock.fn(async () => ({ messages: [], truncated: false }));
  const session = await openAcpSession(conn, { ...resume, readHistory });
  let bytes = Buffer.byteLength("Q1A1Q2A2");
  assert.equal(await session.fileSize(), bytes);
  for (const text of ["你好", "🔎"]) {
    const turn = await session.send(` ${text} `);
    bytes += Buffer.byteLength(text + turn.text);
    assert.equal(await session.fileSize(), bytes);
  }
  assert.equal(readHistory.mock.callCount(), 0);
  assert.deepEqual(await session.history(), { messages: [], truncated: false });
  conn.peer.close();
  assert.equal(await session.fileSize(), null);
});

test("ACP releases replay messages while keeping their byte count for external history", () => {
  const script = `
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { AcpStdioSession } from ${JSON.stringify(new URL("./acp.js", import.meta.url).href)};
const bytes = 1024 * 1024;
const external = { messages: [], truncated: false };
function makeSession(readHistory) {
  const message = { id: "replay", role: "assistant", parts: [{ type: "text", text: "r".repeat(bytes) }] };
  const peer = { isClosed: false, onNotification() {}, onRequest() {}, onClose() {} };
  const session = new AcpStdioSession({
    label: "Fixture", targetId: "fixture", nativeSessionId: "thread", connection: { peer },
    initialTranscript: [message], readHistory,
  });
  return { session, replay: new WeakRef(message) };
}
const delegated = makeSession(async () => external);
const local = makeSession();
await setImmediate();
global.gc();
assert.equal(delegated.replay.deref(), undefined);
assert.equal(await delegated.session.fileSize(), bytes);
assert.deepEqual(await delegated.session.history(), external);
assert.equal((await local.session.history()).messages[0], local.replay.deref());
`;
  execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], { timeout: 5_000 });
});

test("ACP with a file locator reports disk bytes and returns null for a missing or closed file", async t => {
  const { connect, resume, cwd } = await fakeAgent(t);
  const file = join(cwd, "native.jsonl");
  const session = await openAcpSession(await connect("history"), {
    ...resume,
    locateFile: async id => id === "native" ? file : null,
  });
  await session.send("测试");
  assert.equal(await session.fileSize(), null);
  await writeFile(file, "磁盘记录");
  assert.equal(await session.fileSize(), Buffer.byteLength("磁盘记录"));
  await rm(file);
  assert.equal(await session.fileSize(), null);
  await writeFile(file, "仍在磁盘");
  const closing = session.close();
  assert.equal(await session.fileSize(), null);
  await closing;
});

test("ACP does not report bytes when closed or disconnected during file location", async t => {
  const { connect, resume, cwd } = await fakeAgent(t);
  const file = join(cwd, "native.jsonl");
  await writeFile(file, "persisted");
  for (const action of ["close", "disconnect"]) {
    const conn = await connect("history");
    let markLocating!: () => void, finishLocation!: (path: string) => void;
    const locating = new Promise<void>(resolve => { markLocating = resolve; });
    const location = new Promise<string>(resolve => { finishLocation = resolve; });
    const session = await openAcpSession(conn, {
      ...resume, locateFile: () => { markLocating(); return location; },
    });
    const reading = session.fileSize();
    await locating;
    if (action === "close") await session.close();
    else conn.peer.close();
    finishLocation(file);
    assert.equal(await reading, null);
  }
});

test("ACP attributes permission requests to configured MCP names and titles", () => {
  const name = "mcp__hikoo-group-chat__read", configured = new Set(["hikoo-group-chat"]);
  const toolCalls = [{ name }, { title: name }, { _meta: { toolName: name } }, { _meta: { "codebuddy.ai/toolName": name } }];
  for (const toolCall of toolCalls) assert.ok(isConfiguredAcpMcpPermission({ toolCall }, configured));
  assert.ok(isConfiguredAcpMcpPermission({ toolCall: { toolCallId: "c1" } }, configured, name));
  for (const input of ["mcp__other__read", "shell"]) assert.equal(isConfiguredAcpMcpPermission({ toolCall: { name: input } }, configured), false);

  const approveMcp = (params: Record<string, unknown>) => isConfiguredAcpMcpPermission(params, configured);
  const ro = acpSessionPermissions({ permissionMode: "read-only" }, approveMcp);
  assert.equal(ro.permissionPolicy, "reject");
  assert.equal(ro.approvePermissionOnce?.({ toolCall: { name } }), true);
  assert.equal(ro.approvePermissionOnce?.({ toolCall: { name: "shell", kind: "execute" } }), false);
  const edits = acpSessionPermissions({ permissionMode: "edits" }, approveMcp);
  assert.equal(edits.approvePermissionOnce?.({ toolCall: { kind: "edit" } }), true);
  assert.equal(edits.approvePermissionOnce?.({ toolCall: { kind: "execute" } }), false);
  assert.equal(edits.approvePermissionOnce?.({ toolCall: { name } }), true);
  assert.equal(acpSessionPermissions({ permissionMode: "full-access" }, approveMcp).permissionPolicy, "allow-once");
});

test("ACP syncs both resume mode protocols and closes on rejected, stale or missing modes", async (t) => {
  const { connect, resume } = await fakeAgent(t);
  for (const [scenario, mode, expected] of [
    ["config", "plan", { method: "session/set_config_option", params: { sessionId: "native", configId: "approval_profile", value: "plan" } }],
    ["modes", "yolo", { method: "session/set_mode", params: { sessionId: "native", modeId: "yolo" } }],
    ["config-error", "plan", /mode rejected/], ["config-stale", "plan", /did not apply/],
    ["modes-error", "yolo", /mode rejected/], ["modes-stale", "yolo", /did not apply/], ["config", "nonexistent-mode", /does not advertise/],
  ] as const) {
    const conn = await connect(scenario);
    const opening = openAcpSession(conn, { ...resume, mode });
    if (expected instanceof RegExp) await assert.rejects(opening, expected);
    else {
      const session = await opening;
      assert.deepEqual(JSON.parse((await session.send("hi")).text ?? ""), [expected]);
      await session.close();
    }
    assert.ok(conn.peer.isClosed);
  }
});

test("ACP rejects a required mode when a new session advertises no modes", async t => {
  const { connect, cwd } = await fakeAgent(t);
  const conn = await connect("no-mode");
  await assert.rejects(openAcpSession(conn, { ...agent, cwd, mode: "plan", requireMode: true }),
    { code: "FAILED_PRECONDITION", message: /does not advertise/ });
  assert.ok(conn.peer.isClosed);
});

test("filesystem helpers respect symlinks and re-locate a removed session file", async (t) => {
  const dir = await temporary(t), [a, b, owned, link, broken] = ["a", "b", "owned", "link", "broken"].map(name => join(dir, name));
  const replace = (source: string, target: string) => linkLoginFile(source, target, { replaceSymlink: true });
  for (const path of [a, b, owned]) await writeFile(path, path);
  await symlink(join(dir, "missing"), broken);
  for (const [source, target] of [[a, link], [b, link], [a, broken]]) {
    await replace(source, target);
    assert.equal(await readlink(target), await realpath(source));
  }
  await replace(b, owned);
  assert.deepEqual([await readFile(link, "utf8"), await readFile(owned, "utf8"), (await lstat(owned)).isSymbolicLink()], [b, owned, false]);
  const locate = t.mock.fn(async () => a), size = cachedFileSize(locate), bytes = Buffer.byteLength(a);
  locate.mock.mockImplementationOnce(async () => owned, 1);
  assert.deepEqual([await size(), await size(), locate.mock.callCount()], [bytes, bytes, 1]);
  await rm(a);
  assert.deepEqual([await size(), locate.mock.callCount(), await cachedFileSize(async () => link)()], [Buffer.byteLength(owned), 2, null]);
});

test("native session IDs reject directory aliases", () => {
  for (const value of [".", ".."]) assert.throws(() => checkNativeSessionId(value), { code: "INVALID_ARGUMENT" });
  assert.equal(checkNativeSessionId("session.v1"), "session.v1");
});

test("walkFiles does not traverse symlinked roots or subdirectories", async t => {
  const dir = await temporary(t), root = join(dir, "root"), outside = join(dir, "outside");
  await Promise.all([mkdir(root), mkdir(outside)]);
  const realFile = join(root, "actual.jsonl"), alias = join(dir, "alias");
  await Promise.all([
    writeFile(realFile, "{}"), writeFile(join(outside, "other.jsonl"), "{}"),
    symlink(outside, join(root, "linked"), "junction"), symlink(root, alias, "junction"),
  ]);
  assert.deepEqual(await walkFiles(root, ".jsonl"), [realFile]);
  assert.deepEqual(await walkFiles(alias, ".jsonl"), []);
});

test("session metrics resolve windows, enforce accounting rules, and extract ACP usage", () => {
  for (const [m, w] of [
    ["anthropic/claude-sonnet-4-6", 200_000], ["claude-opus-4-6[1m]", 1_000_000], ["gemini-2.5-pro", 1_000_000],
    ["gpt-5.2-codex", 272_000], ["gpt-5", 400_000], ["deepseek-r1", 128_000], ["kimi-k2.5", 256_000],
    ["qwen3-coder-plus", 256_000], ["glm-4.7", 200_000], ["unknown-vendor/x", undefined],
  ] as const) assert.equal(resolveModelContextWindow(m), w);
  assert.deepEqual([computeTokensPerSec(99, 1000), computeTokensPerSec(150, 199), computeTokensPerSec(150, 500)], [undefined, undefined, 300]);
  const sep = buildSessionMetrics({ model: "claude-sonnet-4-6", inputTokens: 20_000, cacheReadTokens: 80_000, cacheWriteTokens: 10_000, outputTokens: 200, reasoningTokens: 100, reasoningAccounting: "separate", durationMs: 2500, speedBasis: "turn" });
  assert.deepEqual([sep?.contextUsedTokens, sep?.contextWindowTokens, sep?.contextPercent, sep?.tokensPerSec, sep?.speedBasis], [110_000, 200_000, 55, 120, "turn"]);
  const inc = buildSessionMetrics({ model: "gpt-5.2-codex", inputTokens: 100_000, cacheReadTokens: 60_000, cacheAccounting: "inclusive", contextWindowTokens: 300_000, outputTokens: 240, reasoningTokens: 100, durationMs: 1000, speedBasis: "stream" });
  assert.deepEqual([inc?.contextUsedTokens, inc?.contextWindowTokens, inc?.contextPercent, inc?.tokensPerSec], [100_000, 300_000, 33, 240]);
  const unk = buildSessionMetrics({ model: "custom/x", inputTokens: 5000, outputTokens: 200, durationMs: 1000, failedOrInterrupted: true });
  assert.deepEqual([unk?.contextUsedTokens, unk?.contextWindowTokens, unk?.contextPercent, unk?.tokensPerSec], [5000, undefined, undefined, undefined]);
  const merged = mergeSessionMetrics(buildSessionMetrics({ model: "claude-sonnet-4-6", contextUsedTokens: 100_000, contextWindowTokens: 1_000_000, outputTokens: 240, durationMs: 1000 }), buildSessionMetrics({ model: "claude-sonnet-4-6", contextUsedTokens: 180_000 }), "static");
  assert.deepEqual([merged?.tokensPerSec, merged?.contextWindowTokens, merged?.contextPercent], [240, 1_000_000, 18]);
  const shrunk = mergeSessionMetrics(merged, buildSessionMetrics({ model: "claude-sonnet-4-6", contextUsedTokens: 180_000, contextWindowTokens: 200_000 }), "native");
  assert.deepEqual([shrunk?.contextWindowTokens, shrunk?.contextPercent], [200_000, 90]);
  const switched = mergeSessionMetrics(merged, { model: "gpt-5" });
  assert.deepEqual([switched?.tokensPerSec, switched?.contextUsedTokens, switched?.contextWindowTokens, switched?.contextPercent], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([extractAcpUsageUpdate({ sessionUpdate: "usage_update", used: 1200, size: 200_000 }), extractAcpUsageUpdate({ sessionUpdate: "other", used: 1 })], [{ contextUsedTokens: 1200, contextWindowTokens: 200_000 }, undefined]);
  const [pSep, pInc, pAmb] = [{ inputTokens: 200, outputTokens: 150, thoughtTokens: 50, cachedReadTokens: 800, totalTokens: 1200 }, { inputTokens: 1000, outputTokens: 200, thoughtTokens: 150, cachedReadTokens: 800, totalTokens: 1200 }, { inputTokens: 4000, outputTokens: 200, thoughtTokens: 100, cachedReadTokens: 100, totalTokens: 4300 }].map((usage) => extractAcpPromptUsage({ usage }));
  assert.deepEqual([pSep?.reasoningAccounting, pSep?.cacheAccounting, pInc?.reasoningAccounting, pInc?.cacheAccounting, pAmb?.reasoningAccounting, pAmb?.cacheAccounting], ["separate", undefined, "included", "inclusive", "separate", "inclusive"]);
});

function localAcp(t: TestContext) {
  const input = new PassThrough(), output = new PassThrough();
  const peer = new JsonRpcPeer(new LineTransport({ input, output }));
  const remote = new JsonRpcPeer(new LineTransport({ input: output, output: input }));
  t.after(() => { peer.close(); remote.close(); });
  const connection = { peer, agentCapabilities: {}, steering: false, closeSession: false,
    failureContext: () => undefined, stop: async () => peer.close() };
  return { connection, remote };
}

test("W5-31 ACP verifies advertised models on open and resume and tolerates missing options or echo", async t => {
  for (const scenario of ["missing", "stale", "legacy", "no-echo", "matched", "optional"]) {
    await t.test(scenario, async t => {
      const { connection, remote } = localAcp(t);
      const options = [{ value: "auto" }, { options: [{ value: "vendor/selected-high" }] }];
      const model = (currentValue: string) => [{ id: "model", currentValue, options }];
      const resume = scenario === "stale";
      remote.onRequest(resume ? "session/resume" : "session/new", () => ({
        sessionId: "native", configOptions: scenario === "legacy" ? [] : model("auto"),
      }));
      const applied: unknown[] = [];
      remote.onRequest("session/set_config_option", ({ value }) => {
        applied.push(value);
        return scenario === "no-echo" ? {} : { configOptions: model(resume ? "auto" : String(value)) };
      });
      const prompt = t.mock.fn(() => ({ stopReason: "end_turn" }));
      remote.onRequest("session/prompt", prompt);
      const config = { ...agent, cwd: process.cwd(), resume, nativeSessionId: resume ? "native" : undefined,
        model: { model: ["missing", "optional"].includes(scenario) ? "absent" : "selected-high" },
        requireAdvertisedModel: scenario !== "optional" };
      const opening = openAcpSession(connection, config);
      if (scenario === "missing" || resume) {
        await assert.rejects(opening, { code: "FAILED_PRECONDITION", message: /refresh.*model/i });
        assert.ok(connection.peer.isClosed);
        assert.equal(prompt.mock.callCount(), 0);
      } else {
        const session = await opening;
        assert.equal((await session.send("ok")).complete, true);
        await session.close();
      }
      assert.deepEqual(applied, ["stale", "matched", "no-echo"].includes(scenario) ? ["vendor/selected-high"] : []);
    });
  }
});

for (const stopReason of ["max_tokens", "max_turn_requests"]) {
  test("W5-35 ACP keeps partial history and usage and fails once on " + stopReason, async t => {
    const { connection, remote } = localAcp(t);
    const session = new AcpStdioSession({ ...agent, nativeSessionId: "fixture", connection,
      configOptions: [{ id: "model", currentValue: "selected" }] });
    const events: HarnessTurnEvent[] = [];
    session.onEvent(event => events.push(event));
    const cases = [
      { usage: { inputTokens: 20, outputTokens: 10, thoughtTokens: 3, cachedReadTokens: 5, cachedWriteTokens: 2, totalTokens: 40 },
        expected: [27, 13, 40, 5, 2, 3] },
      { usage: { inputTokens: 20, outputTokens: 10, thoughtTokens: 3, cachedReadTokens: 5, totalTokens: 30 },
        expected: [20, 10, 30, 5, undefined, 3] },
      { usage: { total_tokens: 12 }, expected: [undefined, undefined, 12, undefined, undefined, undefined] },
      { usage: { used: 91, size: 100 } }, {}, { contextOnly: true },
    ];
    let reason = stopReason, usage: unknown, contextOnly = false;
    remote.onRequest("session/prompt", async () => {
      await Promise.resolve();
      if (contextOnly) remote.notify("session/update", { sessionId: "fixture", update: { sessionUpdate: "usage_update", used: 91, size: 100 } });
      remote.notify("session/update", { sessionId: "fixture", update: chunk("agent_message", "partial") });
      return { stopReason: reason, usage };
    });
    for (const row of cases) {
      events.length = 0;
      usage = row.usage;
      contextOnly = row.contextOnly === true;
      const result = await session.send("next");
      assert.deepEqual([result.accepted, result.complete, result.text, result.servedModel], [true, false, "partial", "selected"]);
      assert.equal("stopReason" in result && result.stopReason, stopReason);
      assert.match(result.error!, new RegExp(stopReason));
      assert.match(result.error!, /incomplete/i);
      const terminal = events.filter(e => e.type === "turn-failed" || e.type === "turn-completed");
      assert.equal(terminal.length, 1);
      const event = terminal[0];
      assert.ok(event.type === "turn-failed" && "stopReason" in event && event.stopReason === stopReason);
      assert.deepEqual(event.turnUsage, result.turnUsage);
      const u = result.turnUsage;
      assert.deepEqual(u && [u.inputTokens, u.outputTokens, u.totalTokens, u.cachedInputTokens, u.cacheWriteInputTokens,
        u.reasoningOutputTokens], row.expected);
      assert.equal((await session.status()).metrics?.tokensPerSec, undefined);
      if (contextOnly) assert.ok(events.some(e => e.type === "metrics" && e.metrics.contextUsedTokens === 91));
      assert.equal(textOf((await session.history()).messages.at(-1)!.parts[0]), "partial");
    }
    assert.equal((await session.status()).metrics?.contextUsedTokens, 91);
    for (reason of ["end_turn", "refusal", "cancelled", "unknown"]) {
      const result = await session.send("again");
      assert.equal(result.complete, ["end_turn", "refusal"].includes(reason));
      assert.equal("stopReason" in result, false);
    }
    await session.close();
  });
}

test("W5-31 checks already received model updates before the first prompt only", async t => {
  for (const scenario of ["stale", "only-auto", "during-open", "only-current", "matched", "other-session", "legacy", "after-first"]) {
    await t.test(scenario, async t => {
      const { connection, remote } = localAcp(t);
      const choices = [{ value: "auto" }, { value: "vendor/selected" }];
      const notify = () => remote.notify("session/update", {
        sessionId: scenario === "other-session" ? "other" : "native",
        update: { sessionUpdate: "config_option_update", configOptions: [{
          id: "model",
          currentValue: scenario === "only-auto" ? undefined : scenario === "matched" ? "vendor/selected" : "auto",
          options: scenario === "only-current" ? [] : scenario === "only-auto" ? choices.slice(0, 1) : choices,
        }] },
      });
      remote.onRequest("session/new", () => ({
        sessionId: "native", configOptions: scenario === "only-auto" ? [] : [{ id: "model", currentValue: "auto", options: choices }],
      }));
      remote.onRequest("session/set_config_option", () => {
        if (scenario === "during-open") notify();
        return {};
      });
      const prompt = t.mock.fn(() => ({ stopReason: "end_turn" }));
      remote.onRequest("session/prompt", prompt);
      const session = await openAcpSession(connection, { ...agent, cwd: process.cwd(),
        model: { model: "selected" }, requireAdvertisedModel: scenario !== "legacy" });
      if (scenario === "after-first") await session.send("first");
      if (scenario !== "during-open") notify();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (["stale", "only-auto", "during-open", "only-current"].includes(scenario)) {
        await assert.rejects(session.send("blocked"), { code: "FAILED_PRECONDITION", message: /refresh.*model/i });
        assert.equal(prompt.mock.callCount(), 0);
        assert.ok(connection.peer.isClosed);
      } else {
        assert.equal((await session.send("ok")).complete, true);
        await session.close();
      }
    });
  }
});

test("ACP retains the current provider for ambiguous bare model names", () => {
  const currentValue = "same(anthropic)", options = ["same(openai)", currentValue].map(value => ({ value, name: "same" }));
  assert.equal(findAcpModelOptionValue([{ id: "model", currentValue, options }], { model: "same" }), currentValue);
});

test("ACP records only confirmed steering once per message in live history and bytes", async t => {
  const f = promptSession(t, undefined, true);
  let outcome = "injected";
  f.remote.onRequest("_session/steering", () => ({ outcome }));
  const turn = f.session.send("Q");
  for (let i = 0; i < 2; i++) assert.ok((await f.session.steer(" 追加 ", { messageId: "one" })).accepted);
  outcome = "promptRequired";
  assert.equal((await f.session.steer("late", { messageId: "two" })).accepted, false);
  const { messages } = await f.session.history(), bytes = await f.session.fileSize();
  f.finish();
  await turn;
  assert.deepEqual(messages.map(m => [m.role, textOf(m.parts[0])]), [["user", "Q"], ["user", "追加"]]);
  assert.equal(bytes, Buffer.byteLength("Q追加"));
});

for (const text of ["分片", ""]) test("ACP prompt failure retains only received output: " + (text || "empty"), async t => {
  const f = promptSession(t);
  f.remote.onRequest("session/prompt", async ({ sessionId }) => {
    await Promise.resolve(); // Let send() register the active turn before the in-memory peer replies.
    if (text) f.remote.notify("session/update", { sessionId, update: chunk("agent_message", text) });
    throw new Error("prompt interrupted");
  });
  await assert.rejects(f.session.send("Q"));
  assert.deepEqual(f.events.map(e => e.type), ["turn-started", ...(text ? ["text-delta"] : []), "turn-failed"]);
  const { messages } = await f.session.history();
  assert.deepEqual(messages.map(m => m.role), text ? ["user", "assistant"] : ["user"]);
  if (text) {
    assert.deepEqual(messages[1].parts.map(part => part.type), ["text", "notice"]);
    assert.equal(textOf(messages[1].parts[0]), text);
  }
  assert.equal(await f.session.fileSize(), Buffer.byteLength("Q" + text));
});
