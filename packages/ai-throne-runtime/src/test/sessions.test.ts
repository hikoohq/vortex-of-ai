import * as assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { busy, callerKey, validateAdapterInfo, type AdapterCapabilitySummary, type HarnessArchiveSessionOptions, type HarnessLocationOptions, type HarnessSessionStatus, type HarnessTuiPrepareOptions, type HarnessTurnEvent, type HarnessTurnResult, type RpcCallContext, type SessionsHistoryResult, type SessionsListRecordsResult } from "@hikoo-core/ai-law-contracts";
import { createWorkspace, harnessPath, putSkill, readGroup, readResource, readSessionIndex, readWorkspaceFile, workspacePaths, worktreePath, writeGroup, writeResource, writeSessionIndex, writeWorkspaceFile, type Mcp } from "@hikoo-core/ai-scroll-spec";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { adapterMethods } from "@hikoo-core/ai-tide-core/adapter";
import { remoteAdapter } from "../adapter-client.js";
import { ThroneClient } from "../client.js";
import { SessionRecords } from "../session-records.js";
import { prepareTuiLaunch } from "../tui-launch.js";
import { hostCallTimeoutMs, isTurnRpc } from "../turn-rpc.js";
import { sandbox } from "./daemon-fixture.js";
import { archive, bridgeAdapter, host, owner, setupSessions, written } from "./session-fixture.js";

const outsider: RpcCallContext = { callerKind: "plugin", callerId: "unrelated.plugin" };
const locator = { workspaceId: "project", memberId: "lead" };
const denied = { code: "FORBIDDEN" }, failed = { code: "FAILED_PRECONDITION" };
test("identity derivation catalog returns the adapter capability summary", async (t) => {
  const f = await setupSessions(t);
  const flags = { modelOverride: false, dispatchOnly: true, reasoningEfforts: ["high"] };
  Object.assign(f.adapter.capabilities, flags);
  const { adapterCapabilities } = await f.core<{ adapterCapabilities: Record<string, AdapterCapabilitySummary> }>(
    "identities.deriveCatalog", {},
  );
  const { modelOverride, dispatchOnly, reasoningEfforts } = adapterCapabilities[f.adapter.targetId];
  assert.deepEqual({ modelOverride, dispatchOnly, reasoningEfforts }, flags);
});

test("adapter model discovery is advertised explicitly with validated optional capabilities", async (t) => {
  const f = await setupSessions(t);
  const options = { entryPath: f.entryPath };
  const legacy = await bridgeAdapter(f, "example.legacy-adapter");
  assert.equal(legacy.listModels, undefined);
  assert.equal(legacy.capabilities.dispatchOnly, undefined);
  for (const invalid of [{ dispatchOnly: "true" }, { reasoningEfforts: ["  "] }, { reasoningEfforts: "high" }]) {
    assert.throws(() => validateAdapterInfo({ ...legacy, capabilities: { ...legacy.capabilities, ...invalid } }), { code: "INVALID_ARGUMENT" });
  }
  const result = { models: [{ id: "test-model" }], source: "protocol" as const };
  Object.assign(f.adapter, { listModels: async () => result });
  const unadvertised = await bridgeAdapter(f, "example.unadvertised-adapter");
  assert.equal(unadvertised.listModels, undefined);
  const advertised = await bridgeAdapter(f, "example.model-adapter", [...adapterMethods, "adapter.models.list"]);
  assert.ok(advertised.listModels);
  assert.deepEqual(await advertised.listModels(options), result);
});

test("model discovery is opt-in, uses the confirmed Harness and quietly degrades", async (t) => {
  const f = await setupSessions(t);
  const params = { harnessId: "local" };
  const degraded = { models: [], degraded: true };
  assert.deepEqual(await f.core("harnesses.listModels", params), degraded);
  assert.deepEqual(await f.core("harnesses.listModels", params, outsider).catch(error => error.code), "FORBIDDEN");
  const response = { models: [{ id: "fixture-model", reasoningEfforts: ["high"], contextWindowTokens: 128_000 }], source: "protocol" as const };
  const listModels = t.mock.fn(async () => response);
  Object.assign(f.adapter.capabilities, { modelOverride: true, dispatchOnly: true, reasoningEfforts: ["high"] });
  Object.assign(f.adapter, { listModels });
  assert.deepEqual(await f.core("harnesses.listModels", params), degraded);
  assert.equal(listModels.mock.callCount(), 0);
  await f.confirm();
  assert.deepEqual(await f.core("harnesses.listModels", params), response);
  for (const windowKind of ["embedded", "standalone"] as const) {
    const ui = { ...written, callerKind: "ui", windowKind } as const;
    assert.deepEqual(await f.core("harnesses.listModels", params, ui), response);
    await assert.rejects(f.core("harnesses.listModels", params, { ...ui, callerId: owner.callerId }), denied);
  }
  assert.deepEqual(await f.core("harnesses.listModels", { ...params, accountId: "missing" }), degraded);
  assert.equal(listModels.mock.callCount(), 3);
  Object.assign(f.adapter, { listModels: async () => { throw Error("Offline"); } });
  assert.deepEqual(await f.core("harnesses.listModels", params), degraded);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let markEntered!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  Object.assign(f.adapter, { listModels: () => {
    markEntered();
    return new Promise(() => {});
  } });
  const timeout = f.core("harnesses.listModels", params);
  await entered;
  t.mock.timers.tick(60_000);
  assert.deepEqual(await timeout, degraded);
});

test("session context respects adapter capabilities, overrides, gateway models and TUI planning", async t => {
  const { home, workspace, adapter, resources, call, confirm } = await setupSessions(t);
  Object.assign(adapter.capabilities, { contextWindowOverride: true, supportedModelProtocols: ["openai-chat"], openTui: true });
  const models = [
    { id: "default", requestModel: "default-model", contextLength: 128_000, maxOutputTokens: 8_192 },
    { id: "chosen", requestModel: "request-model", contextLength: 200_000, maxOutputTokens: 16_384 },
  ];
  await writeResource(home, "gateway", "external", { entryKind: "external", protocol: "openai-chat",
    endpoint: "https://fixture.invalid/v1", defaultModel: "default", models });
  await writeResource(home, "identity", "configured", { harness: "local", gateway: "external", contextWindowTokens: 256_000 });
  await writeResource(home, "identity", "inherited", { harness: "local", gateway: "external", model: "chosen" });
  await confirm();

  for (const [identity, selected, value, supported, model, expected] of [
    ["configured", "chosen", 1_000_000, true, "request-model", 1_000_000],
    ["configured", undefined, undefined, true, "default-model", 256_000],
    ["inherited", undefined, undefined, true, "request-model", 200_000],
    ["configured", "chosen", 1_000_000, false, "request-model", 200_000],
  ] as const) {
    adapter.capabilities.contextWindowOverride = supported;
    const opened = await call<{ id: string; status: HarnessSessionStatus }>("sessions.open", {
      identity, cwd: workspace, extra: { model: selected, contextWindowTokens: value },
    });
    assert.deepEqual(opened.status.metrics, { contextWindowTokens: expected });
    const options = adapter.opened.at(-1)!;
    assert.equal(options.model, model);
    assert.deepEqual(options.modelEndpoint?.models, models);
    assert.equal(options.contextWindowTokens, supported ? expected : undefined);
    assert.equal((await call<HarnessSessionStatus>("harness.status", { sessionId: opened.id })).metrics?.contextWindowTokens, expected);
    await call("harness.closeSession", { sessionId: opened.id });
  }
  for (const invalid of [0, 1.5, "200000", Number.MAX_SAFE_INTEGER + 1, null]) {
    await assert.rejects(call("sessions.open", { identity: "configured", cwd: workspace, extra: { contextWindowTokens: invalid } }),
      { code: "INVALID_ARGUMENT" });
  }
  assert.equal((await readResource(home, "identity", "configured")).document.contextWindowTokens, 256_000);

  adapter.capabilities.contextWindowOverride = true;
  const prepare = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => ({ args: [], env: {}, mode: "resume" as const }));
  adapter.prepareTuiLaunch = prepare;
  const plan = await resources.plan({ identity: "inherited", cwd: workspace }, owner, "open");
  const tui = await prepareTuiLaunch(plan, adapter);
  try { assert.equal(prepare.mock.calls[0].arguments[0].options.contextWindowTokens, 200_000); }
  finally { await tui.cleanup(); }
});

test("session and TUI launch use harness defaults on native routes and the selected gateway on gateway routes", async t => {
  const { home, workspace, adapter, resources, call, confirm } = await setupSessions(t);
  Object.assign(adapter.capabilities, { supportedModelProtocols: ["openai-chat"], reasoningEfforts: ["low", "high"], openTui: true });
  await writeResource(home, "gateway", "external", { entryKind: "external", protocol: "openai-chat",
    endpoint: "https://fixture.invalid/v1", defaultModel: "gateway-model" });
  await writeResource(home, "identity", "daily", { harness: "local" });
  await writeResource(home, "identity", "routed", { harness: "local", gateway: "external", model: "" });
  await confirm();
  const open = async (ref: Record<string, unknown>, extra = {}) => {
    const { id } = await call<{ id: string }>("sessions.open", { ...ref, cwd: workspace, extra });
    const options = adapter.opened.at(-1)!;
    await call("harness.closeSession", { sessionId: id });
    return options;
  };
  const implicit = await open({ harness: "local" });
  for (const field of ["model", "reasoningEffort"]) assert.equal(Object.hasOwn(implicit, field), false);

  await writeResource(home, "harness", "local", { defaultModel: "native-model", defaultReasoningEffort: "high" });
  for (const [ref, extra, model, effort] of [
    [{ harness: "local" }, {}, "native-model", "high"],
    [{ identity: "daily" }, {}, "native-model", "high"],
    [{ identity: "daily" }, { model: "override-model", reasoningEffort: "low" }, "override-model", "low"],
    [{ identity: "routed" }, {}, "gateway-model", undefined],
    [{ identity: "routed" }, { reasoningEffort: "low" }, "gateway-model", "low"],
    [{ identity: "routed" }, { reasoningEffort: "unsupported" }, "gateway-model", undefined],
  ] as const) {
    const options = await open(ref, extra);
    assert.deepEqual([options.model, options.reasoningEffort], [model, effort]);
  }
  const prepare = t.mock.fn(async (_input: HarnessTuiPrepareOptions) => ({ args: [], env: {}, mode: "resume" as const }));
  adapter.prepareTuiLaunch = prepare;
  for (const [identity, model, effort] of [["daily", "native-model", "high"], ["routed", "gateway-model", undefined]] as const) {
    const plan = await resources.plan({ identity, cwd: workspace }, owner, "open");
    const tui = await prepareTuiLaunch(plan, adapter);
    try {
      const { options } = prepare.mock.calls.at(-1)!.arguments[0];
      assert.deepEqual([options.model, options.reasoningEffort], [model, effort]);
    } finally { await tui.cleanup(); }
  }
});

test("core archives only an owned, closed record using its original Harness profile", async (t) => {
  const f = await setupSessions(t);
  await f.confirm();
  const open = (parameters = {}) => f.call<Opened>("sessions.open", { harness: "local", cwd: f.workspace, ...parameters });
  const { id, recordId, nativeSessionId } = await open();
  const archiveRecord = (caller = owner) => f.core("sessions.archive", { recordId }, caller);
  assert.deepEqual(await archiveRecord(), { archived: false, unsupported: true });
  const invoked = t.mock.fn(async (_options: HarnessArchiveSessionOptions) => ({ archived: true }));
  Object.assign(f.adapter.capabilities, { archiveSession: true });
  Object.assign(f.adapter, { archiveSession: invoked });
  for (const caller of [outsider, archive, { ...owner, callerKind: "member" }] as RpcCallContext[])
    await assert.rejects(archiveRecord(caller), denied);
  await assert.rejects(archiveRecord(written), { code: "NOT_FOUND" });
  await assert.rejects(archiveRecord(), { code: "BUSY" });
  assert.equal(invoked.mock.callCount(), 0);

  await f.call("harness.closeSession", { sessionId: id });
  assert.deepEqual(await archiveRecord(), { archived: true });
  const actual = invoked.mock.calls[0].arguments[0];
  assert.deepEqual(actual, { entryPath: f.entryPath, cwd: f.workspace,
    environment: { configDir: f.adapter.nativeDir }, nativeSessionId });
  const native = await open({ nativeSessionId: "external-thread" });
  await f.call("harness.closeSession", { sessionId: native.id });
  assert.deepEqual(await f.core("sessions.archive", { recordId: native.recordId }, owner), { archived: false });
  const file = join(f.privateRoot, "session-records.json");
  const records = JSON.parse(await readFile(file, "utf8"));
  for (const record of records) delete record["x-vortex"].attachedNative;
  await writeFile(file, JSON.stringify(records));
  assert.deepEqual(await archiveRecord(), { archived: false });
  await assert.rejects(f.call("sessions.resume", { recordId }, outsider), { code: "NOT_FOUND" });
  const resumed = await f.call<Opened>("sessions.resume", { recordId });
  await f.call("harness.closeSession", { sessionId: resumed.id });
  assert.deepEqual(await archiveRecord(), { archived: false });
  assert.equal(invoked.mock.callCount(), 1);
});

test("secretary rotation uses the turn deadline shared by slash handoff and seeded sessions", () => {
  assert.equal(isTurnRpc("secretary.session.rotate", { secretaryId: "assistant" }), true);
  assert.equal(isTurnRpc("secretary.chat.send", { text: "/handoff next" }), true);
  assert.equal(isTurnRpc("sessions.open", { handoff: { prompt: "handoff" } }), true);
  assert.equal(isTurnRpc("sessions.open", { harness: "local" }), false);
  assert.equal(isTurnRpc("secretary.session.reset", { secretaryId: "assistant" }), false);
});

test("the remote member envelope uses the deadline of its inner operation and parameters", () => {
  for (const [method, params, timeout] of [
    ["harness.send", { messageId: "long-turn" }, 0], ["harness.command", {}, 0],
    ["sessions.openMember", {}, 240_000], ["sessions.openMember", { handoff: {} }, 0],
    ["sessions.history", {}, 120_000],
  ] as const) {
    assert.equal(hostCallTimeoutMs("remote.member.call", { method, params }), timeout, method);
  }
});

test("session opens use 240 seconds through worker, plugin, capability, and direct calls", async t => {
  const methods = ["sessions.open", "sessions.openMember", "sessions.resume", "members.start", "members.restart", "relay.start", "secretary.session.start"];
  for (const method of methods) assert.equal(hostCallTimeoutMs(method, {}), 240_000, method);
  assert.equal(hostCallTimeoutMs("sessions.openMember", { handoff: {} }), 0);
  assert.equal(hostCallTimeoutMs("sessions.listRecords", {}), 120_000);

  const peer = new JsonRpcPeer(new LineTransport({ input: new PassThrough(), output: new PassThrough() }));
  const rpc = t.mock.method(peer, "call", async () => ({}));
  const client = Reflect.construct(ThroneClient, [peer, "shell", { autoSpawn: false }]) as ThroneClient;
  t.after(() => client.close());
  await client.call("hikoo.as-ai-has-written", "members.start", {});
  await client.callCapability("hikoo.core", "sessions.openMember", {});
  await client.request("sessions.resume");
  await client.request("sessions.resume", {}, 300);
  await client.call("hikoo.as-ai-has-written", "members.list", {});
  assert.deepEqual(rpc.mock.calls.map(call => [call.arguments[0], call.arguments[2]]), [
    ["plugins.call", 240_000], ["capabilities.call", 240_000], ["sessions.resume", 240_000],
    ["sessions.resume", 300], ["plugins.call", 120_000],
  ]);
});

test("only ask_user host MCP calls wait without an RPC deadline", () => {
  assert.equal(isTurnRpc("hostMcp.call", { name: "hikoo-relay", tool: "ask_user" }), true);
  assert.equal(isTurnRpc("hostMcp.call", { name: "hikoo-secretary", tool: "ask_user" }), true);
  assert.equal(isTurnRpc("hostMcp.call", { name: "hikoo-secretary", tool: "list_groups" }), false);
  assert.equal(isTurnRpc("hostMcp.tools", { tool: "ask_user" }), false);
});

test("worktree creation gets the extended deadline through direct, plugin, and capability calls", async t => {
  const peer = new JsonRpcPeer(new LineTransport({ input: new PassThrough(), output: new PassThrough() }));
  const rpc = t.mock.method(peer, "call", async () => ({}));
  const client = Reflect.construct(ThroneClient, [peer, "shell", { autoSpawn: false }]) as ThroneClient;
  t.after(() => client.close());
  const mcp = { tool: "manage_worktree", arguments: { action: "create" } };
  for (const [method, params] of [["worktrees.create", {}], ["hostMcp.call", mcp]] as const) {
    assert.equal(hostCallTimeoutMs(method, params), 660_000);
    await client.request(method, params);
    await client.call("hikoo.as-ai-has-written", method, params);
    await client.callCapability("hikoo.core", method, params);
  }
  assert.deepEqual(rpc.mock.calls.map(call => [call.arguments[0], call.arguments[2]]), [
    ["worktrees.create", 660_000], ["plugins.call", 660_000], ["capabilities.call", 660_000],
    ["hostMcp.call", 660_000], ["plugins.call", 660_000], ["capabilities.call", 660_000],
  ]);
  for (const params of [{ ...mcp, arguments: { action: "remove" } }, { tool: mcp.tool }, { tool: "another_tool", arguments: mcp.arguments }]) {
    assert.equal(hostCallTimeoutMs("hostMcp.call", params), 120_000);
  }
});

const memberToolCalls = [
  ...["start_member", "restart_member", "add_member", "configure_member", "fallback_member"]
    .map(tool => [{ name: "hikoo-group-chat", tool, arguments: { memberId: "worker" } }, 240_000] as const),
  ...Object.entries({ start: 240_000, restart: 240_000, stop: 120_000 })
    .map(([action, timeout]) => [{ name: "hikoo-secretary", tool: "manage_group_member", arguments: { action } }, timeout] as const),
];

test("host MCP member tools get the session open timeout in the worker", () => {
  for (const [params, timeout] of memberToolCalls) {
    assert.equal(hostCallTimeoutMs("hostMcp.call", params), timeout, JSON.stringify(params));
  }
  assert.equal(hostCallTimeoutMs("hostMcp.call", { tool: "manage_group_member" }), 120_000);
  assert.equal(hostCallTimeoutMs("hostMcp.call", { tool: "list_groups" }), 120_000);
  assert.equal(hostCallTimeoutMs("hostMcp.call", { tool: "ask_user" }), 0);
});

test("ThroneClient forwards host MCP member tool deadlines with the delegation envelope", async t => {
  const peer = new JsonRpcPeer(new LineTransport({ input: new PassThrough(), output: new PassThrough() }));
  const rpc = t.mock.method(peer, "call", async () => ({}));
  const client = Reflect.construct(ThroneClient, [peer, "shell", { autoSpawn: false }]) as ThroneClient;
  t.after(() => client.close());
  const pluginId = "hikoo.as-ai-has-written";
  const calls = [...memberToolCalls,
    [{ name: "hikoo-secretary", tool: "list_groups", arguments: {} }, 120_000] as const,
    [{ name: "hikoo-secretary", tool: "ask_user", arguments: { question: "Continue?" } }, 0] as const,
  ];
  for (const [params, timeout] of calls) {
    await client.call(pluginId, "hostMcp.call", params);
    assert.deepEqual(rpc.mock.calls.at(-1)?.arguments, ["plugins.call", { id: pluginId, method: "hostMcp.call", params, window: undefined }, timeout]);
    await client.request("hostMcp.call", params);
    assert.deepEqual(rpc.mock.calls.at(-1)?.arguments, ["hostMcp.call", params, timeout]);
  }
});

test("the remote adapter forwards archiving only when its capability and method are advertised", async (t) => {
  const f = await setupSessions(t), id = "vortex.adapter.archive-fixture", method = "adapter.session.archive";
  Object.assign(f.adapter.capabilities, { archiveSession: true });
  const undeclared = await bridgeAdapter(f, "vortex.adapter.archive-legacy");
  assert.equal(undeclared.archiveSession, undefined);
  assert.equal(undeclared.capabilities.archiveSession, undefined);
  const call = t.mock.fn(async (_options: Record<string, unknown>) => ({ archived: true }));
  f.runtime.registerModule({
    manifest: { id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "harness-adapter",
      capabilities: [{ name: "harness.adapter", version: 1, methods: [method] }] },
    activate: () => ({ methods: { [method]: call } }) });
  const options = { entryPath: f.entryPath, nativeSessionId: "fixture", environment: { configDir: f.privateRoot } };
  const adapter = await remoteAdapter(f.runtime, id, { ...undeclared, capabilities: { ...undeclared.capabilities, archiveSession: true } });
  assert.equal(adapter.capabilities.archiveSession, true);
  assert.deepEqual(await adapter.archiveSession?.(options), { archived: true });
  assert.deepEqual(call.mock.calls[0].arguments[0], options);
});

test("built-in MCP metadata comes from the official groups catalog and excludes tool internals", async (t) => {
  const f = await setupSessions(t), method = "hostMcp.builtin.list", catalogMethod = "hostMcp.catalog";
  assert.deepEqual(await f.core(method, {}, written), { items: [] });
  const register = (id: string, toolName: string) => f.runtime.registerModule({
    manifest: { id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.2.3", kind: "capability",
      capabilities: [{ name: "groups", version: 1, methods: [catalogMethod] }] },
    activate: () => ({ methods: { [catalogMethod]: () => ({
      providerPluginId: id, providerVersion: "1.2.3", channels: {
        "hikoo-group-chat": { fingerprint: "fixture", count: 0, tools: [] },
        "hikoo-subagent": { fingerprint: "legacy", count: 0, tools: [] },
        "hikoo-secretary": { fingerprint: "fixture", count: 2, tools: [
          { name: toolName, description: "Read previous messages.", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
          { name: "change", description: "Edit preferences.", annotations: { readOnlyHint: false } },
        ] },
      },
    }) } }),
  });
  register("unrelated.groups", "spoofed");
  assert.deepEqual(await f.core(method, {}, written), { items: [] });
  register(owner.callerId, "read");
  assert.deepEqual(await f.core(method, {}, written), { items: [{
    name: "hikoo-group-chat", scope: "member", providerPluginId: owner.callerId, providerVersion: "1.2.3", tools: [],
  }, {
    name: "hikoo-secretary", scope: "secretary", providerPluginId: owner.callerId, providerVersion: "1.2.3",
    tools: [{ name: "read", description: "Read previous messages.", readOnly: true },
      { name: "change", description: "Edit preferences.", readOnly: false }],
  }] });
  await assert.rejects(f.core(method, {}, outsider), denied);
  await assert.rejects(f.core(method, {}, { ...written, callerKind: "ui" }), denied);
});

interface Opened { id: string; recordId: string; nativeSessionId: string | null; warnings: { code: string }[] }
async function openMember(t: TestContext, caller = owner) {
  const f = await setupSessions(t);
  await f.confirm();
  return { ...f, opened: await f.call<Opened>("sessions.openMember", locator, caller) };
}

test("member session errors distinguish identity setup from missing tools at each scope", async t => {
  const f = await setupSessions(t);
  const group = (await readGroup(f.workspace))!;
  const member = { ...group.members[0], harness: undefined, identity: "daily" };
  await writeResource(f.home, "identity", "daily", { name: "Daily" });
  await writeGroup(f.workspace, { ...group, members: [member] });
  await assert.rejects(f.call("sessions.openMember", locator), {
    ...failed, message: "Resolve identity issues before continuing.",
    details: { issues: [{ code: "HARNESS_UNCONFIGURED", severity: "error", details: {} }] },
  });

  await writeResource(f.home, "identity", "daily", { harness: "local" });
  for (const [scope, tool, message] of [
    ["member-tools", { kind: "mcp", id: "missing-role" }, "成员岗位工具中的MCP 工具「missing-role」不存在或已卸载，请在该成员岗位设置中移除或重新选择"],
    ["group-tools", { kind: "skill", id: "missing-shared" }, "项目组共享工具中的技能「missing-shared」不存在或已卸载，请在项目组设置中移除或重新选择"],
    ["extra-tools", { kind: "combination", id: "missing-extra" }, "会话附加工具中的工具组合「missing-extra」不存在或已卸载，请在本次会话的工具选项中移除或重新选择"],
  ] as const) {
    await writeGroup(f.workspace, { ...group, sharedTools: scope === "group-tools" ? [tool] : [],
      members: [{ ...member, tools: scope === "member-tools" ? [tool] : [] }] });
    const extra = scope === "extra-tools" ? { tools: [tool] } : undefined;
    await assert.rejects(f.call("sessions.openMember", { ...locator, extra }), {
      ...failed, message: `${message}。`, details: { userFacing: true, scope, issues: [{
        code: "TOOL_NOT_FOUND", severity: "error", message, details: { ...tool, source: `${tool.kind}:${tool.id}`, scope },
      }] },
    });
  }
});

test("member tools reject conflicts and unsupported MCP, and preserve skipped skills on open and resume", async (t) => {
  const f = await setupSessions(t, undefined, ["Kimi.app", "Contents/Resources/resources/daimon-bundle/bin/kimi-daimon"]);
  const open = (caller = owner) => f.call<Opened>("sessions.openMember", locator, caller);
  for (const [caller, error] of [[outsider, denied], [owner, failed]] as const) await assert.rejects(open(caller), error);
  const notes = { kind: "mcp", id: "notes" } as const;
  for (const id of ["notes", "other"]) await writeResource(f.home, "mcp", id, {
    targetId: notes.id, command: process.execPath, args: [id],
  });
  await writeResource(f.home, "identity", "daily", { harness: "local", tools: [notes] });
  const skill = (id: string) => putSkill(f.home, id, { files: { "SKILL.md": `---\nname: ${id}\ndescription: Fixture\n---\n` } }, {});
  const [alpha, zeta] = await Promise.all([skill("alpha"), skill("zeta")]);
  const group = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...group, sharedTools: [{ kind: "skill", id: zeta.id }, notes],
    members: [{ ...group.members[0], harness: undefined, identity: "daily",
      tools: [{ kind: "skill", id: alpha.id }, { kind: "mcp", id: "other" }] }],
  });
  const message = "成员岗位或项目组工具「mcp:notes」存在重复挂载冲突，请检查成员岗位与项目组工具设置";
  await assert.rejects(open(), { ...failed, message: `${message}。`, details: { userFacing: true, scope: "member-tools",
    issues: [{ code: "TOOL_CONFLICT", severity: "error", message,
      details: { target: "mcp:notes", sources: ["mcp:notes", "mcp:other"], scope: "member-tools" } }] } });
  await writeResource(f.home, "mcp", "other", { args: ["notes"] });
  f.adapter.capabilities.mcp = false;
  await assert.rejects(open(), { code: "NOT_SUPPORTED", details: { code: "ADAPTER_MCP_UNSUPPORTED", targetId: f.adapter.targetId, tools: ["notes"] } });
  f.adapter.capabilities.mcp = true;
  await assert.rejects(lstat(harnessPath(f.workspace, "lead", f.adapter.targetId)), { code: "ENOENT" });
  await f.confirm();
  assert.deepEqual([f.adapter.probes, f.adapter.locations], [0, 0]);
  await assert.rejects(open(), failed);
  const params = { harnessId: "local", mcpId: notes.id };
  await f.core("mcp.confirm", { ...params, ...await f.core<{ digest: string }>("mcp.preview", params) });
  f.adapter.capabilities.skills = false;
  const { id, recordId, warnings } = await open();
  assert.deepEqual([warnings.some(({ code }) => code === "ADAPTER_SKILLS_UNSUPPORTED"), f.adapter.opened.at(-1)?.skills], [true, []]);
  const index = (await readSessionIndex(f.workspace, "lead"))!, record = index.records[0];
  const mcp = await readResource(f.home, "mcp", notes.id) as Mcp;
  const expected = [mcp, alpha, zeta].map(({ kind, targetId, digest }) => ({ kind, targetId, digest }));
  const { resolvedTools, ...legacy } = record["x-vortex"] as Record<string, unknown>;
  assert.deepEqual(resolvedTools, expected);
  await f.call("harness.closeSession", { sessionId: id });
  record["x-vortex"] = { ...legacy, extension: "retained" };
  await writeSessionIndex(f.workspace, "lead", index);
  await f.call("sessions.resume", { ...locator, recordId });
  assert.deepEqual((await readSessionIndex(f.workspace, "lead"))!.records[0]["x-vortex"],
    { ...legacy, extension: "retained", resolvedTools: expected });
  const direct = await f.chase.openSession(f.adapter.targetId, { entryPath: f.entryPath, cwd: f.workspace, action: "new",
    skills: [{ name: alpha.targetId, dirPath: alpha.root }] });
  assert.equal(f.adapter.opened.at(-1)?.skills, undefined);
  await f.chase.closeSession(direct.id);
});

test("Harness probe and approval enforce caller and executable requirements", async (t) => {
  const f = await setupSessions(t, undefined, ["Fixture.app", "Contents/Resources/codex"]), params = { entryPath: f.entryPath, targetId: f.adapter.targetId };
  assert.deepEqual(await f.call("harness.probe", params), await f.call("harness.probe", params, host));
  for (const caller of [outsider, { ...owner, callerKind: "member" }, { ...owner, callerKind: "ui" }] as const)
    await assert.rejects(f.call("harness.probe", params, caller), denied);
  const harnessId = "local", emptyBundle = join(f.root, "Empty.app"), nonExecutable = join(f.root, "non-executable");
  await Promise.all([mkdir(emptyBundle), writeFile(nonExecutable, "", { mode: 0o644 })]);
  for (const entryPath of process.platform === "win32" ? [emptyBundle] : [emptyBundle, nonExecutable]) {
    await writeResource(f.home, "harness", harnessId, { entryPath });
    await assert.rejects(f.core("harness.preview", { harnessId }),
      { code: "FAILED_PRECONDITION", details: { code: "ENTRY_NOT_EXECUTABLE", harnessId, entryPath } });
    const { harnesses: [listed] } = await f.core<{ harnesses: { available: boolean; errorCode?: string }[] }>("harnesses.list", {});
    assert.deepEqual([listed.available, listed.errorCode], [false, "ENTRY_NOT_EXECUTABLE"]);
  }
});

test("shared history guards callers and preserves paging when the CLI moves", async (t) => {
  const f = await openMember(t), { id, recordId, nativeSessionId } = f.opened, moved = f.entryPath + ".moved";
  const native = { targetId: f.adapter.targetId, nativeSessionId }, largeField = "长".repeat(10_000);
  const history = (p: Record<string, unknown> = { recordId }) => f.call<SessionsHistoryResult>("sessions.history", p, archive);
  await assert.rejects(f.call("sessions.history", locator, { ...archive, callerKind: "member" }), denied);
  for (const options of [{}, { preferOffline: true }]) await assert.rejects(f.call("sessions.history", { ...native, ...options }, outsider), denied);
  await assert.rejects(history({ ...native, nativeSessionId: "../private" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("harness.history", { sessionId: id }, archive), { code: "NOT_FOUND" });
  await assert.rejects(f.call("harness.unimplemented", {}, archive), { code: "NOT_SUPPORTED" });
  f.adapter.historyRows = [
    { id: "tool", role: "assistant", parts: [{ type: "tool", name: "fixture", input: largeField, output: largeField }] },
    { id: "long", role: "assistant", parts: [{ type: "text", text: "长".repeat(800_000) }] },
  ];
  const live = await history(), older = { recordId, beforeId: live.oldestId, limit: 1 };
  const previous = await history(older), part = previous.messages[0].parts[0];
  assert.deepEqual([live.source, live.nodeId, live.oldestId, live.truncated, previous.oldestId, previous.truncated],
    ["live", "local", "long", true, "tool", false]);
  assert.ok(live.messages[0].parts.some((p) => p.type === "notice"));
  assert.ok(Buffer.byteLength(JSON.stringify(live)) <= 2 * 1024 * 1024);
  assert.ok(part.type === "tool" && [part.input, part.output].every(field => field && Buffer.byteLength(field) <= 16 * 1024));
  const offline = { ...older, preferOffline: true };
  assert.deepEqual(await history(offline), { ...previous, source: "offline" });
  await rename(f.entryPath, moved);
  assert.deepEqual(await history(offline), previous);
  await f.call("harness.closeSession", { sessionId: id });
  await assert.rejects(history(offline), { details: { code: "LOCATION_REMOVED" } });
  await rename(moved, f.entryPath);
  const probes = f.adapter.probes;
  assert.deepEqual([await history(older), f.adapter.probes], [{ ...previous, source: "offline" }, probes]);
});

test("history triples select the member index and preserve ownership", async (t) => {
  const f = await openMember(t, host), { recordId } = f.opened, other = f.adapter.nativeDir;
  const index = (await readSessionIndex(f.workspace, locator.memberId))!;
  await createWorkspace(f.home, { id: "another", name: "Another", rootPath: other, repos: [] });
  await writeSessionIndex(other, locator.memberId, { ...index, records: [recordId, "foreign-only"].map(id => ({ ...index.records[0], id, nativeSessionId: "other-session" })) });
  f.adapter.historyRows = [{ id: "local-history", role: "user", parts: [{ type: "text", text: "Project history" }] }];
  assert.deepEqual((await f.call<SessionsHistoryResult>("sessions.history", { ...locator, recordId }, archive)).messages, f.adapter.historyRows);
  await assert.rejects(f.call("sessions.history", { ...locator, recordId: "foreign-only" }, archive), { code: "NOT_FOUND", details: { code: "RECORD_NOT_FOUND" } });
  for (const caller of [owner, outsider]) await assert.rejects(f.call("sessions.history", { ...locator, recordId }, caller), denied);
});

test("history locators cannot cross callers or take an offline member read outside its workspace", async t => {
  const f = await openMember(t), { id, recordId, nativeSessionId } = f.opened;
  await f.call("harness.closeSession", { sessionId: id });
  const native = { targetId: f.adapter.targetId, nativeSessionId, harnessId: "local", cwd: f.workspace };
  const reads = t.mock.method(f.adapter, "readHistory");
  assert.equal((await f.call<SessionsHistoryResult>("sessions.history", native, archive)).source, "offline");
  await assert.rejects(f.call("sessions.history", native, outsider), denied);
  await assert.rejects(f.call("sessions.history", { ...locator, recordId, cwd: f.root }, archive), { code: "INVALID_ARGUMENT" });
  const index = (await readSessionIndex(f.workspace, locator.memberId))!, [record] = index.records;
  assert.equal((record["x-vortex"] as { cwd: string }).cwd, ".");
  assert.equal((await f.call<SessionsListRecordsResult>("sessions.listRecords", {}, archive)).items
    .find(item => item.recordId === recordId)?.cwd, f.workspace);
  record["x-vortex"] = { ...record["x-vortex"] as object, cwd: f.root };
  await writeSessionIndex(f.workspace, locator.memberId, index);
  await assert.rejects(f.call("sessions.history", native, archive),
    { code: "INVALID_ARGUMENT", message: "Member cwd must stay inside its workspace." });
  assert.equal(reads.mock.callCount(), 1);
});

test("standalone session predecessors accept only valid IDs from trusted callers and survive resume", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const open = (params = {}, caller = written) =>
    f.call<Opened>("sessions.open", { harness: "local", cwd: f.workspace, ...params }, caller);
  const previous = await open();
  for (const params of [{ predecessorRecordId: previous.recordId }, { handoff: { previousRecordId: previous.recordId, prompt: "Continue" } }]) {
    await assert.rejects(open(params, outsider), denied);
  }
  const invalid = { code: "INVALID_ARGUMENT" };
  for (const value of [null, "", "   ", " old", "old ", "x".repeat(257), "old\nnew"]) {
    await assert.rejects(open({ predecessorRecordId: value }), invalid);
    await assert.rejects(open({ handoff: { previousRecordId: value, prompt: "Continue" } }), invalid);
  }
  await assert.rejects(open({ predecessorRecordId: "other", handoff: { previousRecordId: previous.recordId, prompt: "Continue" } }), invalid);
  await assert.rejects(open({ nativeSessionId: "external", predecessorRecordId: previous.recordId }), invalid);
  await assert.rejects(open({ nativeSessionId: "external", handoff: { previousRecordId: previous.recordId, prompt: "Continue" } }), invalid);
  const replacement = await open({ handoff: { previousRecordId: previous.recordId, prompt: "Continue" } });
  const standalone = await open({}, host);
  await f.call("harness.closeSession", { sessionId: replacement.id }, written);
  await f.call("sessions.resume", { recordId: replacement.recordId }, written);
  const file = join(f.privateRoot, "session-records.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.find((row: { id: string }) => row.id === replacement.recordId)["x-vortex"].predecessorRecordId, previous.recordId);
  const { items } = await f.call<SessionsListRecordsResult>("sessions.listRecords", {}, archive);
  assert.equal(items.find(row => row.recordId === replacement.recordId)?.predecessorRecordId, previous.recordId);
  assert.partialDeepStrictEqual(items.find(row => row.recordId === replacement.recordId), { ownerHandoffRequired: true });
  for (const recordId of [previous.recordId, standalone.recordId]) {
    const row = items.find(item => item.recordId === recordId);
    assert.ok(row && !Object.hasOwn(row, "predecessorRecordId"));
  }
});

test("session records retain a predecessor when an independent record reuses its native session", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const open = (params: Record<string, unknown>) =>
    f.call<Opened>("sessions.open", { harness: "local", cwd: f.workspace, ...params }, written);
  const predecessor = await open({ nativeSessionId: "shared-thread" });
  await f.call("harness.closeSession", { sessionId: predecessor.id }, written);
  t.mock.timers.tick(1);
  const rotated = await open({ predecessorRecordId: predecessor.recordId });
  t.mock.timers.tick(1);
  const independent = await open({ nativeSessionId: "shared-thread" });
  const native = { targetId: f.adapter.targetId, cwd: f.workspace };
  f.adapter.nativeRows = [
    { ...native, nativeSessionId: "shared-thread", title: "Native title" },
    { ...native, nativeSessionId: "discovered-thread" },
    { ...native, nativeSessionId: "discovered-thread" },
  ];
  for (const includeNative of [false, true]) {
    const { items } = await f.call<SessionsListRecordsResult>("sessions.listRecords", { includeNative }, archive);
    assert.deepEqual(items.filter(row => row.recordId).map(row => [row.recordId, row.predecessorRecordId]), [
      [independent.recordId, undefined], [rotated.recordId, predecessor.recordId], [predecessor.recordId, undefined],
    ]);
    assert.deepEqual(items.filter(row => row.sourceKind === "native").map(row => row.nativeSessionId),
      includeNative ? ["discovered-thread"] : []);
    if (includeNative) assert.equal(items.find(row => row.recordId === independent.recordId)?.title, "Native title");
  }
});

test("member session predecessors persist on rotation and resuming an older generation preserves index order", async t => {
  const f = await openMember(t);
  const first = f.opened;
  const second = await f.call<Opened>("sessions.openMember", { ...locator, predecessorRecordId: first.recordId });
  await assert.rejects(f.call("sessions.openMember", {
    ...locator, predecessorRecordId: first.recordId, handoff: { previousRecordId: second.recordId, prompt: "Continue" },
  }), { code: "INVALID_ARGUMENT" });
  const third = await f.call<Opened>("sessions.openMember", {
    ...locator, predecessorRecordId: second.recordId, handoff: { previousRecordId: second.recordId, prompt: "Continue" },
  });
  await f.call("harness.closeSession", { sessionId: first.id });
  await f.call("sessions.resume", { ...locator, recordId: first.recordId });
  const index = (await readSessionIndex(f.workspace, locator.memberId))!;
  assert.equal(index.current, first.recordId);
  assert.deepEqual(index.records.map(row => [row.id, (row["x-vortex"] as { predecessorRecordId?: string }).predecessorRecordId]),
    [[first.recordId, undefined], [second.recordId, first.recordId], [third.recordId, second.recordId]]);
  const { items } = await f.call<SessionsListRecordsResult>("sessions.listRecords", { workspaceId: locator.workspaceId }, archive);
  const edges = new Map(items.map(row => [row.recordId, row.predecessorRecordId]));
  assert.deepEqual([edges.get(first.recordId), edges.get(second.recordId), edges.get(third.recordId)],
    [undefined, first.recordId, second.recordId]);
});

async function openSeededMemberHandoff(t: TestContext) {
  const f = await setupSessions(t);
  // Exercise the real member planner with a desktop fixture, independent of the CLI launcher.
  Object.assign(f.adapter, { kind: "desktop" });
  await f.confirm();
  const previous = await f.call<Opened>("sessions.openMember", locator);
  const next = await f.call<Opened>("sessions.openMember", {
    ...locator, handoff: { previousRecordId: previous.recordId, prompt: "Continue" },
  });
  const index = () => readSessionIndex(f.workspace, locator.memberId);
  return { f, previous, next, index };
}

test("closing a cancelled seeded member handoff restores the previous current record and keeps history", async t => {
  const { f, previous, next: abandoned, index } = await openSeededMemberHandoff(t);
  assert.equal((await index())?.current, abandoned.recordId);
  const close = (params: Record<string, unknown>, caller = owner) => f.call("harness.closeSession", { sessionId: abandoned.id, ...params }, caller);
  const invalid = { code: "INVALID_ARGUMENT" };
  await assert.rejects(close({ rollbackHandoff: "true" }), invalid);
  await assert.rejects(close({ rollbackHandoff: true, memberId: "lead" }), invalid);
  await assert.rejects(close({ rollbackHandoff: true }, outsider), { code: "NOT_FOUND" });
  assert.equal((await index())?.current, abandoned.recordId);

  const lateSession = f.chase.requireSession(abandoned.id, callerKey(owner)), stop = lateSession.close.bind(lateSession);
  t.mock.method(lateSession, "close", async () => {
    await stop();
    assert.equal((await index())?.current, abandoned.recordId);
  });
  await close({ rollbackHandoff: true });
  const restored = (await index())!;
  assert.equal(restored.current, previous.recordId);
  assert.deepEqual(restored.records.map(row => row.id), [previous.recordId, abandoned.recordId]);
  assert.deepEqual(await f.resources.activeInWorkspace({ workspaceId: locator.workspaceId }, owner),
    [{ memberId: locator.memberId, recordId: previous.recordId, cwd: f.workspace }]);
});

test("closing a seeded member handoff after its first send keeps the new current record", async t => {
  const { f, previous, next, index } = await openSeededMemberHandoff(t);
  const turn = await f.call<HarnessTurnResult>("harness.send", { sessionId: next.id, text: "Start the task" });
  assert.equal(turn.accepted, true);
  await f.call("harness.closeSession", { sessionId: next.id, rollbackHandoff: true });
  const saved = (await index())!;
  assert.equal(saved.current, next.recordId);
  assert.deepEqual(saved.records.map(row => row.id), [previous.recordId, next.recordId]);
});

test("the owner can roll back a disconnected seeded member handoff once", async t => {
  const { f, previous, next, index } = await openSeededMemberHandoff(t);
  await f.chase.requireSession(next.id, callerKey(owner)).close();
  const missing = { code: "NOT_FOUND" };
  await assert.rejects(f.call("harness.status", { sessionId: next.id }), missing);
  const rollback = (caller = owner) =>
    f.call("harness.closeSession", { sessionId: next.id, rollbackHandoff: true }, caller);
  await assert.rejects(rollback(outsider), missing);
  await assert.rejects(f.call("harness.closeSession", { sessionId: next.id }), missing);
  await assert.rejects(f.call("harness.closeSession", { sessionId: next.id, rollbackHandoff: false }), missing);
  assert.equal((await index())?.current, next.recordId);

  await rollback();
  const restored = (await index())!;
  assert.equal(restored.current, previous.recordId);
  assert.deepEqual(restored.records.map(row => row.id), [previous.recordId, next.recordId]);
  assert.ok(f.chase.getSession(previous.id, callerKey(owner)));
  await assert.rejects(rollback(), missing);
});

test("a served member handoff keeps its current record after disconnect and late cancellation", async t => {
  const { f, previous, next, index } = await openSeededMemberHandoff(t);
  const turn = await f.call<HarnessTurnResult>("harness.send", { sessionId: next.id, text: "Start the task" });
  assert.equal(turn.accepted, true);
  await f.chase.requireSession(next.id, callerKey(owner)).close();

  await assert.rejects(f.call("harness.closeSession", { sessionId: next.id, rollbackHandoff: true }), { code: "NOT_FOUND" });
  const saved = (await index())!;
  assert.equal(saved.current, next.recordId);
  assert.deepEqual(saved.records.map(row => row.id), [previous.recordId, next.recordId]);
});

test("legacy member predecessors use creation order within a seat and skip an inferred cycle", async t => {
  const f = await setupSessions(t);
  const record = (id: string, day: number, predecessorRecordId?: string) => ({
    id, harness: "local", harnessId: "local", targetId: f.adapter.targetId, harnessDir: f.adapter.nativeDir,
    nativeSessionId: id, createdAt: `2026-01-0${day}T00:00:00Z`,
    "x-vortex": { predecessorRecordId },
  });
  const records = [
    record("last", 3), record("tied-first", 2), record("tied-second", 2), record("first", 1),
    record("explicit", 4, "forward"), record("forward", 5),
  ];
  await writeSessionIndex(f.workspace, locator.memberId, { specVersion: "1", current: "last", records });
  await writeSessionIndex(f.workspace, "other-seat", { specVersion: "1", current: "other", records: [record("other", 2, "other")] });
  const otherWorkspace = join(f.root, "other-workspace");
  await mkdir(otherWorkspace);
  await createWorkspace(f.home, { id: "other-project", name: "Other", rootPath: otherWorkspace, repos: [] });
  await writeSessionIndex(otherWorkspace, locator.memberId,
    { specVersion: "1", current: "other-project-first", records: [record("other-project-first", 3)] });
  const writer = new SessionRecords(f.home, f.privateRoot);
  await writer.save(records[1], host, f.workspace, { root: f.workspace, memberId: locator.memberId });
  const reopened = (await readSessionIndex(f.workspace, locator.memberId))!;
  assert.equal(reopened.current, "tied-first");
  assert.deepEqual(reopened.records.map(row => row.id), records.map(row => row.id));
  const { items } = await f.call<SessionsListRecordsResult>("sessions.listRecords", {}, archive);
  const byId = new Map(items.map(row => [row.recordId, row]));
  assert.deepEqual(byId.get("tied-first")?.predecessorRecordId, "first");
  assert.deepEqual(byId.get("tied-second")?.predecessorRecordId, "tied-first");
  assert.deepEqual(byId.get("last")?.predecessorRecordId, "tied-second");
  assert.deepEqual(byId.get("explicit")?.predecessorRecordId, "forward");
  for (const id of ["first", "forward", "other", "other-project-first"]) {
    const row = byId.get(id);
    assert.ok(row && !Object.hasOwn(row, "predecessorRecordId"));
  }
  const reread = (await readSessionIndex(f.workspace, locator.memberId))!;
  assert.ok(!Object.hasOwn(reread.records[0]["x-vortex"] as object, "predecessorRecordId"));
});

test("native session discovery preserves the engine target and cause code in its warning", async t => {
  const f = await setupSessions(t), id = "missing-adapter", targetId = "unavailable-cli";
  await writeResource(f.home, "harness", id, { id, targetId, entryPath: f.entryPath });
  const { items, warnings } = await f.call<SessionsListRecordsResult>("sessions.listRecords", { includeNative: true, targetId }, archive);
  assert.deepEqual(items, []);
  assert.deepEqual(warnings, [{ code: "NATIVE_SESSIONS_LIST_FAILED", targetId, causeCode: "NOT_FOUND",
    message: `Could not list native sessions for ${targetId}.` }]);
});

test("workspace discovery preserves registered records and keeps active members visible after a root move", async (t) => {
  const f = await openMember(t), { opened } = f;
  const index = (await readSessionIndex(f.workspace, "lead"))!, [record] = index.records;
  const registered = Array.from({ length: 51 }, (_, i) =>
    ({ ...record, id: "record-" + i, nativeSessionId: "native-" + i }));
  await writeSessionIndex(f.workspace, "lead", { ...index, records: [record, ...registered] });
  await writeFile(join(workspacePaths(f.workspace).sessions, "worker (copy).json"), "{}");
  await writeResource(f.home, "harness", "broken", { specVersion: "1", id: "broken", targetId: "unavailable-cli", entryPath: f.entryPath });
  const outside = { targetId: f.adapter.targetId, nativeSessionId: "outside", cwd: f.root }, updatedAt = "2099-01-01T00:00:00Z";
  f.adapter.nativeRows = [outside, { ...outside, nativeSessionId: record.nativeSessionId,
    cwd: join(f.workspace, "repo"), title: "Native title", updatedAt }];
  const { items, warnings } = await f.call<SessionsListRecordsResult>("sessions.listRecords",
    { workspaceId: locator.workspaceId, includeNative: true, limit: 1 }, archive);
  const { recordId, memberId, title, updatedAt: time } = items[0];
  assert.deepEqual([recordId, memberId, title, time, items.length, warnings[0]?.targetId],
    [opened.recordId, "lead", "Native title", updatedAt, registered.length + 1, "unavailable-cli"]);
  assert.deepEqual((await f.call<SessionsListRecordsResult>("sessions.listRecords", {}, outsider)).items, []);
  await rename(f.workspace, join(f.root, "moved-workspace"));
  assert.deepEqual(await f.resources.activeInWorkspace({ workspaceId: locator.workspaceId }, owner),
    [{ memberId: locator.memberId, recordId: opened.recordId, cwd: f.workspace }]);
});

test("batch session lookup validates the caller and the entire request before looking up workspaces", async t => {
  const f = await setupSessions(t);
  const active = (params: Record<string, unknown>, caller = owner) => f.resources.activeInWorkspaces(params, caller);
  for (const caller of [{ ...host, callerId: "" }, { ...owner, callerKind: "ui" }, { ...owner, callerKind: "member" }] as const) {
    await assert.rejects(active({ workspaceIds: [] }, caller), denied);
  }
  const invalid = { code: "INVALID_ARGUMENT" };
  for (const params of [
    {}, { workspaceIds: "project" }, { workspaceIds: null }, { workspaceIds: new Array(1) },
    { workspaceIds: Array(501).fill("project") }, { workspaceIds: ["project", 1] },
    { workspaceIds: ["project", "../other"] }, { workspaceIds: ["project", "constructor", "con"] },
    { workspaceIds: [], includePending: "true" }, { workspaceIds: [], includePending: null },
    { workspaceIds: [], workspaceId: "project" },
  ]) await assert.rejects(active(params), invalid);
  assert.deepEqual(await active({ workspaceIds: [] }, host), { workspaces: {} });
  assert.deepEqual(await active({ workspaceIds: Array(500).fill("project"), includePending: false }), { workspaces: { project: [] } });
});

test("batch session lookup avoids empty disk reads and partitions seats without rescanning them per workspace", async t => {
  const f = await setupSessions(t);
  const workspaceIds = ["project", "north", "east", "west"];
  const roots = [f.workspace, ...workspaceIds.slice(1).map(id => join(f.root, id))];
  for (const [index, rootPath] of roots.entries()) {
    if (index === 0) continue;
    await mkdir(rootPath);
    await createWorkspace(f.home, { id: workspaceIds[index], name: workspaceIds[index], rootPath, repos: [] });
  }

  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const registrationPaths = workspaceIds.map(id => join(f.home, "workspaces", id + ".json"));
  const registrations = t.mock.method(fs, "lstat"), canonical = t.mock.method(fs, "realpath"), stats = t.mock.method(fs, "stat");
  const reads = () => [
    registrations.mock.calls.filter(call => registrationPaths.includes(String(call.arguments[0]))).length,
    canonical.mock.calls.filter(call => roots.includes(String(call.arguments[0]))).length,
    stats.mock.calls.filter(call => roots.includes(String(call.arguments[0]))).length,
  ];
  const active = f.resources["sessions"]["active"];
  const batch = () => f.resources.activeInWorkspaces({ workspaceIds }, owner);
  const singles = async () => Object.fromEntries(await Promise.all(workspaceIds.map(async workspaceId =>
    [workspaceId, await f.resources.activeInWorkspace({ workspaceId }, owner)] as const)));
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await batch()).workspaces, Object.fromEntries(workspaceIds.map(id => [id, []])));
    const emptyReads = reads();
    let workspaceChecks = 0;
    for (let i = 0; i < 8; i++) {
      const index = i % 2;
      active.set("seat-" + i, {
        get workspaceId() { workspaceChecks++; return workspaceIds[index]; },
        memberId: "lead", cwd: roots[index], release: async () => {},
      });
    }
    const expected = await singles(), singleChecks = workspaceChecks;
    const before = reads();
    workspaceChecks = 0;
    assert.deepEqual((await batch()).workspaces, expected);
    const scopedReads = reads().map((count, index) => count - before[index]);
    t.diagnostic(`empty registration/realpath/stat calls: ${emptyReads.join("/")}; scoped calls: ${scopedReads.join("/")}`);
    t.diagnostic(`workspace comparisons for four workspaces and eight seats: ${singleChecks} per-workspace, ${workspaceChecks} batch`);
    assert.deepEqual(emptyReads, [0, 0, 0]);
    assert.deepEqual(scopedReads, [2, 2, 2]);
    assert.deepEqual([singleChecks, workspaceChecks], [32, 8]);

    const seat = active.get("seat-0")!;
    active.delete("seat-0");
    active.set("cwd-only", { workspaceId: workspaceIds[0], cwd: roots[0], release: async () => {} });
    active.set("seat-0", seat);
    const mixed = (await batch()).workspaces;
    assert.deepEqual(mixed, await singles());
    assert.deepEqual(mixed.project.slice(-2).map(row => row.recordId), ["cwd-only", "seat-0"]);
  } finally {
    for (const spy of [registrations, canonical, stats]) spy.mock.restore();
    syncBuiltinESMExports();
    active.clear();
  }
});

test("batch session lookup preserves cwd and member ownership across aliases and broken registrations", async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter, { kind: "desktop" });
  await f.confirm();
  const member = await f.call<Opened>("sessions.openMember", locator);
  const nested = join(f.workspace, "nested"), sibling = join(f.root, "workspace-other");
  await Promise.all([mkdir(nested), mkdir(sibling)]);
  const alias = join(f.root, "workspace-alias"), linkedOutside = join(f.workspace, "outside");
  await Promise.all([symlink(f.workspace, alias), symlink(sibling, linkedOutside)]);
  await Promise.all([
    writeResource(f.home, "workspace", "alias", { name: "Alias", rootPath: alias }),
    writeResource(f.home, "workspace", "other", { name: "Other", rootPath: sibling }),
    writeResource(f.home, "workspace", "file-root", { name: "File root", rootPath: f.entryPath }),
    writeFile(join(f.home, "workspaces", "broken.json"), "{"),
  ]);
  const inside = await f.call<Opened>("sessions.open", { harness: "local", cwd: join(alias, "nested") });
  const outside = await f.call<Opened>("sessions.open", { harness: "local", cwd: linkedOutside });
  const memberRow = { memberId: locator.memberId, recordId: member.recordId, cwd: f.workspace };
  const insideRow = { recordId: inside.recordId, cwd: nested };
  const outsideRow = { recordId: outside.recordId, cwd: sibling };
  const params = { workspaceIds: ["project", "alias", "other", "broken", "missing", "file-root", "constructor", "project"] };

  assert.deepEqual(await f.resources.activeInWorkspaces(params, owner), { workspaces: {
    project: [memberRow, insideRow], alias: [insideRow], other: [outsideRow],
    broken: [], missing: [], "file-root": [], constructor: [],
  } });
  for (const [workspaceId, expected] of [["project", [memberRow, insideRow]], ["alias", [insideRow]], ["other", [outsideRow]]] as const) {
    assert.deepEqual(await f.resources.activeInWorkspace({ workspaceId }, owner), expected);
  }
  await assert.rejects(f.resources.activeInWorkspace({ workspaceId: "missing" }, owner), { code: "NOT_FOUND" });

  await rename(f.workspace, join(f.root, "moved-workspace"));
  assert.deepEqual(await f.resources.activeInWorkspaces({ workspaceIds: ["project", "alias", "other"] }, owner), {
    workspaces: { project: [], alias: [], other: [outsideRow] },
  });
  assert.deepEqual(await f.resources.activeInWorkspace({ workspaceId: "project" }, owner), [memberRow, insideRow]);
});

test("parallel member cold starts release the artifact lock during login and protect pending workspaces", async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter, { kind: "desktop" });
  const group = (await readGroup(f.workspace))!;
  const helper = { ...group.members[0], id: "helper", name: "Helper" };
  await writeGroup(f.workspace, { ...group, members: [...group.members, helper] });
  await f.confirm();

  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const login = f.adapter.loginStatus.bind(f.adapter);
  t.mock.method(f.adapter, "loginStatus", async (options: Parameters<typeof login>[0]) => {
    entered();
    await waiting;
    return login(options);
  }, { times: 1 });

  const { workspaceId } = locator;
  const active = (includePending = false) => f.resources.activeInWorkspace({ workspaceId, includePending }, owner);
  const first = f.call<Opened>("sessions.openMember", locator);
  let second: Opened;
  try {
    await Promise.race([started, first.then(() => assert.fail("Expected a pending login"))]);
    second = await f.call<Opened>("sessions.openMember", { workspaceId, memberId: helper.id });
    const activeRow = { memberId: helper.id, recordId: second.recordId, cwd: f.workspace };
    assert.deepEqual(await active(), [activeRow]);
    const rows = await active(true);
    assert.deepEqual(rows, [{ memberId: locator.memberId, recordId: rows[0].recordId, cwd: f.workspace }, activeRow]);
    assert.deepEqual(await f.resources.activeInWorkspaces({ workspaceIds: [workspaceId], includePending: true }, owner),
      { workspaces: { [workspaceId]: rows } });
    await assert.rejects(lstat(join(workspacePaths(f.workspace).hikoo, ".workspace-artifacts.lock")), { code: "ENOENT" });
  } finally {
    finish();
    await first;
  }
  const opened = await first;
  assert.deepEqual((await active()).map(row => row.recordId), [opened.recordId, second.recordId]);
  for (const { id } of [opened, second]) await f.call("harness.closeSession", { sessionId: id });
  assert.deepEqual(await active(true), []);
});

test("a failed member login clears its pending record and permits another cold start", async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter, { kind: "desktop" });
  await f.confirm();
  const visible = () => f.resources.activeInWorkspace({ workspaceId: locator.workspaceId, includePending: true }, owner);
  const login = t.mock.method(f.adapter, "loginStatus", async () => {
    assert.deepEqual((await visible()).map(row => row.memberId), [locator.memberId]);
    throw new Error("fixture login unavailable");
  }, { times: 1 });
  await assert.rejects(f.call("sessions.openMember", locator), /fixture login unavailable/);
  assert.equal(login.mock.callCount(), 1);
  assert.deepEqual(await visible(), []);
  const opened = await f.call<Opened>("sessions.openMember", locator);
  assert.deepEqual(await visible(), [{ memberId: locator.memberId, recordId: opened.recordId, cwd: f.workspace }]);
  await f.call("harness.closeSession", { sessionId: opened.id });
});

test("batch session lookup includes a waiting handoff only when requested", async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter, { kind: "desktop" });
  await f.confirm();
  const previous = await f.call<Opened>("sessions.openMember", locator);
  const openSession = f.adapter.openSession.bind(f.adapter);
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(f.adapter, "openSession", async (options: Parameters<typeof openSession>[0]) => {
    entered();
    await waiting;
    return openSession(options);
  });
  const opening = f.call<Opened>("sessions.openMember", {
    ...locator, handoff: { previousRecordId: previous.recordId, prompt: "Continue" },
  });
  const workspaceIds = [locator.workspaceId];
  const row = { memberId: locator.memberId, cwd: f.workspace };
  const previousRow = { ...row, recordId: previous.recordId };
  let pendingRecordId: string;
  try {
    await Promise.race([started, opening.then(() => assert.fail("Expected the handoff to wait for its adapter"))]);
    for (const includePending of [undefined, false]) {
      assert.deepEqual(await f.resources.activeInWorkspaces({ workspaceIds, includePending }, owner), {
        workspaces: { project: [previousRow] },
      });
    }
    const { workspaces } = await f.resources.activeInWorkspaces({ workspaceIds, includePending: true }, owner);
    assert.equal(workspaces.project.length, 2);
    pendingRecordId = workspaces.project[1].recordId;
    assert.notEqual(previous.recordId, pendingRecordId);
    assert.deepEqual(workspaces.project, [previousRow, { ...row, recordId: pendingRecordId }]);
  } finally {
    finish();
    await opening;
  }
  const opened = await opening;
  assert.equal(opened.recordId, pendingRecordId);
  assert.deepEqual(await f.resources.activeInWorkspaces({ workspaceIds }, owner), {
    workspaces: { project: [previousRow, { ...row, recordId: opened.recordId }] },
  });
  await f.call("harness.closeSession", { sessionId: opened.id });
  assert.deepEqual(await f.resources.activeInWorkspaces({ workspaceIds, includePending: true }, owner), {
    workspaces: { project: [previousRow] },
  });
});

test("the daemon can replace per-workspace session RPCs with one batch capability call", async t => {
  const f = await sandbox(t);
  const workspaceIds = ["first", "second", "third"];
  for (const workspaceId of workspaceIds) {
    const rootPath = join(f.root, workspaceId);
    await mkdir(rootPath);
    await createWorkspace(f.home, { id: workspaceId, name: workspaceId, rootPath, repos: [] });
  }
  await f.start();
  const client = await f.connect("control");
  const calls = t.mock.method(client, "callCapability");
  const singles = await Promise.all(workspaceIds.map(async workspaceId => [workspaceId,
    await client.callCapability("harness.runtime", "sessions.activeInWorkspace", { workspaceId })] as const));
  t.diagnostic(`single-workspace RPCs for ${workspaceIds.length} registered workspaces: ${calls.mock.callCount()}`);
  const before = calls.mock.callCount();
  assert.equal(before, workspaceIds.length);
  const batch = await client.callCapability("harness.runtime", "sessions.activeInWorkspaces", { workspaceIds });
  t.diagnostic(`batch workspace RPCs: ${calls.mock.callCount() - before}`);
  assert.equal(calls.mock.callCount() - before, 1);
  assert.deepEqual(batch, { workspaces: Object.fromEntries(singles) });
  const cli = await f.connect("cli");
  await assert.rejects(cli.callCapability("harness.runtime", "sessions.activeInWorkspaces", { workspaceIds }), denied);
});

test("adapter RPC binds a native ID silently and forwards history cursors and send attachments", async (t) => {
  const f = await setupSessions(t), id = "example.history-adapter";
  f.adapter.capabilities.interrupt = false;
  f.adapter.historyRows = ["a", "b"].map((id) => ({ id, role: "user", parts: [{ type: "text", text: id }] }));
  const open = f.adapter.openSession.bind(f.adapter);
  let announce!: () => void;
  f.adapter.openSession = async (options) => ({
    ...await open(options), nativeSessionId: null,
    onNativeSession(fn) { announce = () => fn("native"); return () => {}; },
    send: async (_text, o) => ({ messageId: o?.messageId ?? "fixture", nativeSessionId: "native", accepted: true,
      complete: true, text: JSON.stringify(o?.attachments) }),
  });
  const bridged = await bridgeAdapter(f, id);
  f.chase.registerAdapter(bridged, { replace: true });
  await assert.rejects(f.runtime.call(id, "adapter.recover", {}, { callerKind: "cli", callerId: "vortex.chase" }), denied);
  const events: HarnessTurnEvent[] = [], bound: string[] = [];
  const session = await f.chase.openSession(bridged.targetId, { entryPath: f.entryPath, cwd: f.root, action: "new" }, {
    bindNative: async (nativeId) => { bound.push(nativeId); },
  });
  assert.deepEqual([session.interrupt, bridged.recover], [undefined, undefined]);
  await assert.rejects(f.call("harness.interrupt", { sessionId: session.id }, host), { code: "NOT_SUPPORTED" });
  t.after(f.chase.onSessionEvent((_session, event) => events.push(event)));
  announce();
  await Promise.resolve();
  assert.deepEqual({ bound, events }, { bound: ["native"], events: [] });
  const latest = await session.history!({ limit: 1 }), cursor = { limit: 1, beforeId: latest.oldestId };
  const previous = await session.history!(cursor);
  assert.deepEqual([latest.oldestId, previous.oldestId], ["b", "a"]);
  assert.deepEqual(await bridged.readHistory!({ ...cursor, entryPath: f.entryPath, nativeSessionId: "native" }), previous);
  const send = (attachments?: unknown) => f.call<HarnessTurnResult>("harness.send", { sessionId: session.id, text: "fixture", attachments }, host);
  const attachments = [{ path: f.entryPath, mimeType: "image/png" }];
  assert.deepEqual([(await send()).text, (await send(attachments)).text], [undefined, JSON.stringify(attachments)]);
  await assert.rejects(send([{ ...attachments[0], path: "relative.png" }]), { code: "INVALID_ARGUMENT" });
});

test("Chase rejects a busy send without broadcasting another turn", async (t) => {
  const f = await setupSessions(t), events: HarnessTurnEvent[] = [];
  const session = await f.chase.openSession(f.adapter.targetId, { entryPath: f.entryPath, cwd: f.root, action: "new" });
  t.after(f.chase.onSessionEvent((_id, event) => events.push(event)));
  let finish!: (result: HarnessTurnResult) => void;
  session.send = () => new Promise((resolve) => { finish = resolve; });
  const active = f.chase.send(session.id, "first", { messageId: "first" });
  await assert.rejects(f.chase.send(session.id, "second", { messageId: "second" }), { code: "CONFLICT" });
  const result = { messageId: "first", nativeSessionId: session.nativeSessionId!, accepted: true, complete: true };
  finish(result);
  await active;
  session.send = async () => { throw busy("Still busy"); };
  await assert.rejects(f.chase.send(session.id, "third"), { code: "BUSY" });
  assert.deepEqual(events, [{ type: "turn-started", messageId: "first" }, { type: "turn-completed", result }]);
});

test("Chase reserves the requested native ID and reports file size only to the live owner", async (t) => {
  const f = await setupSessions(t, undefined, ["Codex.app", "Contents/Resources/codex"]);
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter), status = async () => ({ state: "idle" as const, nativeSessionId: null });
  f.adapter.openSession = async (options) => ({ ...await open(options), nativeSessionId: null, status });
  const launch = { harness: "local", cwd: f.root };
  assert.equal((await f.call<Opened>("sessions.open", launch)).nativeSessionId, null);
  f.adapter.openSession = open;
  const attach = { ...launch, nativeSessionId: "existing" };
  const results = await Promise.allSettled([1, 2].map(() => f.call<Opened>("sessions.open", attach)));
  const attached = results.find(result => result.status === "fulfilled")?.value;
  assert.deepEqual([attached?.nativeSessionId, results.find(result => result.status === "rejected")?.reason.code], ["existing", "BUSY"]);
  const session = { sessionId: attached!.id }, foreign = { ...owner, callerKind: "host" } as const;
  const size = (params = session, caller = owner) => f.call("harness.sessionFileSize", params, caller);
  await assert.rejects(f.call("harness.status", session, foreign), { code: "NOT_FOUND" });
  assert.equal(await size(), null);
  f.chase.getSession(session.sessionId, callerKey(owner))!.fileSize = async () => 42;
  assert.deepEqual([await size(), await size(session, foreign), await size({ sessionId: "missing" })], [42, null, null]);
  await assert.rejects(f.call("sessions.open", attach), { code: "BUSY" });
  await f.call("harness.closeSession", session);
  assert.equal(await size(), null);
  await assert.rejects(f.call("sessions.open", attach, outsider), denied);
});

test("tool-free sessions require the adapter to guarantee an empty tool surface", async (t) => {
  const f = await setupSessions(t);
  await f.confirm();
  f.adapter.capabilities.toolFreeSessions = false;
  await assert.rejects(f.call("sessions.open", { harness: "local", cwd: f.root, omitTools: true }), {
    code: "NOT_SUPPORTED", details: { code: "ADAPTER_TOOL_FREE_UNSUPPORTED", targetId: f.adapter.targetId },
  });
});

test("member launch scopes extra dirs and MCP keys to the workspace and member", async (t) => {
  const f = await setupSessions(t, undefined, ["ChatGPT.app", "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"]);
  f.adapter.capabilities.mcp = false;
  await f.confirm();
  const external = join(f.root, "external"), cwd = join(f.workspace, "src");
  const [own, sibling] = ["lead", "other"].map(id => worktreePath(f.workspace, id, "repo"));
  for (const dir of [external, own, sibling, cwd]) await mkdir(dir, { recursive: true });
  for (const dir of [own, sibling]) await writeFile(join(dir, ".git"), "gitdir: fixture\n");
  const group = (await readGroup(f.workspace))!, workspace = (await readWorkspaceFile(f.workspace))!;
  await writeGroup(f.workspace, { ...group, members: [{ ...group.members[0], cwd: "src" }] });
  await writeWorkspaceFile(f.workspace, { ...workspace, repos: [{ id: "external", path: external }, { id: "other", path: sibling }] });
  const name = "hikoo-group-chat", params = { ...locator, hostMcp: [{ name }] };
  const opened = await f.call<Opened>("sessions.openMember", params);
  const allowed = await Promise.all([external, own, workspacePaths(f.workspace).docs].map((path) => realpath(path)));
  assert.deepEqual(new Set(f.adapter.opened.at(-1)?.extraDirs), new Set(allowed));
  const keyFile = join(f.privateRoot, "members", opened.recordId + ".key");
  const { token } = JSON.parse(await readFile(keyFile, "utf8"));
  const request = { id: owner.callerId, method: "hostMcp.tools", params: { name } };
  const authorize = (key: string | undefined, override = request, recordId = opened.recordId) =>
    f.keys.authorize(recordId, key, "plugins.call", override);
  assert.deepEqual([(await lstat(keyFile)).mode & 0o777, (await authorize(token)).member?.memberId], [0o600, "lead"]);
  for (const patch of [{ id: outsider.callerId }, { method: "groups.list" }, { params: { name: "hikoo-secretary" } }])
    await assert.rejects(authorize(token, { ...request, ...patch }), denied);
  await f.call("harness.closeSession", { sessionId: opened.id });
  await assert.rejects(authorize(token), denied);
  await assert.rejects(lstat(keyFile), { code: "ENOENT" });
  const resume = { ...locator, recordId: opened.recordId };
  assert.equal((await f.call<Opened>("sessions.resume", resume)).nativeSessionId, opened.nativeSessionId);
  await assert.rejects(authorize(token), denied);
  const current = JSON.parse(await readFile(keyFile, "utf8")).token;
  await writeGroup(f.workspace, { ...group, leadMemberId: "next", members: [{ id: "next", name: "Next", harness: "local", role: "Lead" }] });
  await assert.rejects(authorize(current), denied);
  await assert.rejects(lstat(keyFile), { code: "ENOENT" });
  const hostMcp = { name: "hikoo-secretary" };
  const session = await f.call<Opened>("sessions.open", { harness: "local", cwd: f.root, hostMcp: [hostMcp] });
  assert.equal((await authorize(undefined, { ...request, params: hostMcp }, session.recordId)).member?.scope, "secretary");
  for (const other of [name, "hikoo-subagent"])
    await assert.rejects(authorize(undefined, { ...request, params: { name: other } }, session.recordId), denied);
});

test("relay MCP is scoped to official relay sessions on open and resume", async (t) => {
  const f = await setupSessions(t);
  await f.confirm();
  const name = "hikoo-relay", hostMcp = [{ name }];
  const launch = { harness: "local", cwd: f.root };
  const relay = { ...launch, relayThreadId: "thread" };
  const invalid = { code: "INVALID_ARGUMENT" };
  await assert.rejects(f.call("sessions.open", { ...launch, hostMcp }), invalid);
  await assert.rejects(f.call("sessions.open", { ...relay, hostMcp: [{ name: "hikoo-secretary" }] }), invalid);
  await assert.rejects(f.call("sessions.openMember", { ...locator, hostMcp }), invalid);
  await assert.rejects(f.call("sessions.open", { ...relay, hostMcp }, outsider), denied);

  const opened = await f.call<Opened>("sessions.open", { ...relay, hostMcp });
  const mounted = () => f.adapter.opened.at(-1)?.mcpServers?.find(server => server.name === name);
  const keyFile = join(f.privateRoot, "members", opened.recordId + ".key");
  const token = async () => JSON.parse(await readFile(keyFile, "utf8")).token as string;
  const authorize = (key: string, channel = name) => f.keys.authorize(opened.recordId, key, "plugins.call",
    { id: owner.callerId, method: "hostMcp.tools", params: { name: channel } });
  const firstKey = await token();
  assert.ok(mounted());
  assert.equal((await authorize(firstKey)).member?.scope, "relay");
  for (const channel of ["hikoo-group-chat", "hikoo-secretary"])
    await assert.rejects(authorize(firstKey, channel), denied);
  await f.call("harness.closeSession", { sessionId: opened.id });
  await assert.rejects(authorize(firstKey), denied);

  const resume = { recordId: opened.recordId };
  const resumed = await f.call<Opened>("sessions.resume", resume);
  assert.equal(resumed.nativeSessionId, opened.nativeSessionId);
  assert.ok(mounted());
  assert.equal((await authorize(await token())).member?.scope, "relay");
  await f.call("harness.closeSession", { sessionId: resumed.id });

  const file = join(f.privateRoot, "session-records.json");
  const records = JSON.parse(await readFile(file, "utf8"));
  const saved = records[0]["x-vortex"];
  for (const patch of [{ relayThreadId: undefined }, { hostMcp: "hikoo-secretary" }, { omitTools: true }, { assessmentWorkspace: true }]) {
    records[0]["x-vortex"] = { ...saved, ...patch };
    await writeFile(file, JSON.stringify(records));
    await assert.rejects(f.call("sessions.resume", resume), invalid);
  }

  records[0]["x-vortex"] = { ...saved, hostMcp: undefined };
  await writeFile(file, JSON.stringify(records));
  const legacy = await f.call<Opened>("sessions.resume", resume);
  assert.equal(legacy.nativeSessionId, opened.nativeSessionId);
  assert.equal(mounted(), undefined);
});

test("new subagent MCP declarations are rejected and old records resume without them", async (t) => {
  const f = await setupSessions(t);
  await f.confirm();
  const launch = { harness: "local", cwd: f.root };
  await assert.rejects(f.call("sessions.open", { ...launch, hostMcp: [{ name: "hikoo-subagent" }] }), { code: "INVALID_ARGUMENT" });
  const opened = await f.call<Opened>("sessions.open", launch);
  await f.call("harness.closeSession", { sessionId: opened.id });
  const file = join(f.privateRoot, "session-records.json");
  const records = JSON.parse(await readFile(file, "utf8"));
  records[0]["x-vortex"].hostMcp = "hikoo-subagent";
  await writeFile(file, JSON.stringify(records));
  const resumed = await f.call<Opened>("sessions.resume", { recordId: opened.recordId });
  assert.equal(resumed.nativeSessionId, opened.nativeSessionId);
  assert.equal((f.adapter.opened.at(-1)?.mcpServers ?? []).some(s => s.name === "hikoo-subagent"), false);
});

test("seeded sessions start with handoff metrics and can reset them", async (t) => {
  const f = await setupSessions(t);
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter), initial = { contextUsedTokens: 8_000, contextPercent: 80 };
  let emit!: (event: HarnessTurnEvent) => void;
  f.adapter.openSession = async (options) => {
    const session = await open(options);
    return { ...session, send: async (text) => ({ ...await session.send(text), metrics: initial }),
      onEvent(listener) { emit = listener; return session.onEvent(listener); } };
  };
  const { id: sessionId } = await f.call<Opened>("sessions.open", { harness: "local", cwd: f.root, handoff: { prompt: "seed" } });
  const status = () => f.chase.status(sessionId, callerKey(owner));
  assert.deepEqual((await status()).metrics, initial);
  const compacted = { contextPercent: 12 };
  emit({ type: "metrics", metrics: compacted, resetContext: true });
  assert.deepEqual((await status()).metrics, compacted);
});

test("material release rejects another caller category and preserves user data outside runs", async (t) => {
  const f = await setupSessions(t);
  const { materialsId } = await f.core<{ materialsId: string }>("materials.prepare", { selections: [] });
  const release = (caller = host) => f.core("materials.release", { materialsId }, caller);
  await assert.rejects(release({ ...host, callerKind: "plugin" }), denied);
  const runs = join(f.home, "runs"), saved = join(f.home, "saved-runs"), draft = join(runs, "draft.md");
  const userDir = join(f.root, "outside", materialsId), userFile = join(userDir, "data");
  await mkdir(userDir, { recursive: true });
  for (const [file, value] of [[draft, "keep draft"], [userFile, "keep outside data"]]) await writeFile(file, value);
  await rename(runs, saved);
  await symlink(join(userDir, ".."), runs);
  await f.resources.recover();
  await assert.rejects(release(), { code: "FAILED_PRECONDITION" });
  assert.equal(await readFile(userFile, "utf8"), "keep outside data");
  await rm(runs);
  await rename(saved, runs);
  await release();
  assert.equal(await readFile(draft, "utf8"), "keep draft");
});

test("bridged async-reply forwards through harness.session.event, updates metrics, and leaves turn state untouched", async (t) => {
  const f = await setupSessions(t), id = "example.async-reply-adapter";
  const open = f.adapter.openSession.bind(f.adapter);
  let emitAdapterEvent!: (event: HarnessTurnEvent) => void;
  f.adapter.openSession = async (options) => {
    const base = await open(options);
    const listeners = new Set<(event: HarnessTurnEvent) => void>();
    emitAdapterEvent = (event) => { for (const fn of [...listeners]) fn(event); };
    return {
      ...base,
      onEvent(fn) {
        listeners.add(fn);
        const off = base.onEvent(fn);
        return () => { listeners.delete(fn); off(); };
      },
    };
  };
  const bridged = await bridgeAdapter(f, id);
  f.chase.registerAdapter(bridged, { replace: true });
  await f.call("harness.listAdapters", {});
  const received: Array<{ sessionId?: string; event?: HarnessTurnEvent; ownerCallerId?: string }> = [];
  t.after(f.runtime.onEvent("harness.session.event", (payload) => {
    received.push(payload as { sessionId?: string; event?: HarnessTurnEvent; ownerCallerId?: string });
  }));
  const session = await f.chase.openSession(bridged.targetId, { entryPath: f.entryPath, cwd: f.root, action: "new" }, {
    forCallerId: callerKey(owner),
  });
  const asyncEvent: HarnessTurnEvent = {
    type: "async-reply",
    replyId: "ag-async:conv-1:128",
    text: "Background job finished cleanly.",
    servedModel: "gemini-3",
    metrics: { model: "gemini-3", contextUsedTokens: 1200, contextWindowTokens: 1_000_000, contextPercent: 0 },
  };
  emitAdapterEvent(asyncEvent);
  assert.deepEqual(received, [{ sessionId: session.id, event: asyncEvent, ownerCallerId: callerKey(owner) }]);
  const status = await f.chase.status(session.id, callerKey(owner));
  assert.equal(status.state, "idle");
  assert.equal(status.metrics?.contextUsedTokens, 1200);
  const reply = await f.call<HarnessTurnResult>("harness.send", { sessionId: session.id, text: "next turn", messageId: "m1" }, owner);
  assert.equal(reply.accepted, true);
  assert.equal(reply.complete, true);
  assert.deepEqual(
    received.map((entry) => entry.event?.type),
    ["async-reply", "turn-started", "turn-completed"],
  );
});
test("sessions and locations accept an executable CLI with a slow version probe and reject an unrecognized version", async t => {
  const { adapter, call, confirm, core, workspace } = await setupSessions(t);
  await confirm();
  const probe = adapter.probe.bind(adapter);
  let reason = "VERSION_PROBE_TIMEOUT";
  adapter.probe = async entryPath => ({ ...await probe(entryPath), available: false, version: null, reason });
  const input = { harness: "local", cwd: workspace };
  const { id } = await call<{ id: string }>("sessions.open", input);
  assert.ok(id);
  const recover = t.mock.fn(async (options: import("@hikoo-core/ai-law-contracts").HarnessRecoverOptions) =>
    ({ action: options.action, recovered: true }));
  Object.assign(adapter, { recover, capabilities: { ...adapter.capabilities, recoveryActions: ["reload-mcp"] } });
  const location = { harness: input.harness, action: "reload-mcp" };
  assert.deepEqual(await core("locations.recover", location), { action: "reload-mcp", recovered: true });
  assert.equal(recover.mock.calls[0].arguments[0].installation.available, true);
  assert.equal(recover.mock.calls[0].arguments[0].installation.version, null);
  reason = "VERSION_NOT_RECOGNIZED";
  await assert.rejects(call("sessions.open", input), { code: "FAILED_PRECONDITION", message: reason });
  await assert.rejects(core("locations.recover", location), { code: "FAILED_PRECONDITION" });
  assert.equal(adapter.opened.length, 1);
});

test("offline gateway history uses only this member's keyed or legacy profile", async t => {
  const f = await setupSessions(t, undefined, undefined, "codex-cli");
  await f.confirm();
  const { adapter, call, workspace } = f;
  t.mock.method(adapter, "resolveLocation", async ({ harnessDir, isolatedConfig }: HarnessLocationOptions) =>
    ({ nativeDir: adapter.nativeDir, environment: { configDir: isolatedConfig ? harnessDir! : adapter.nativeDir } }));
  const { id, recordId } = await call<Opened>("sessions.openMember", locator, host);
  await call("harness.closeSession", { sessionId: id }, host);
  const index = (await readSessionIndex(workspace, locator.memberId))!, record = index.records[0];
  record["x-vortex"] = { ...record["x-vortex"], route: { mode: "gateway", gatewayId: "proxy" } };
  t.mock.method(adapter, "readHistory", async ({ environment }: Parameters<typeof adapter.readHistory>[0]) => ({
    messages: [JSON.parse(await readFile(join(environment!.configDir!, "message.json"), "utf8"))], truncated: false,
  }));
  const read = async (dir: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "message.json"), JSON.stringify({ id: "first", role: "user", parts: [{ type: "text", text: dir }] }));
    record.harnessDir = dir;
    await writeSessionIndex(workspace, locator.memberId, index);
    return call<SessionsHistoryResult>("sessions.history", { ...locator, recordId }, archive);
  };
  const gateway = join(harnessPath(workspace, locator.memberId, adapter.targetId), "gateway");
  for (const dir of [join(gateway, "0123456789abcdefabcd"), gateway]) {
    const { source, messages } = await read(dir);
    assert.deepEqual([source, messages[0].parts], ["offline", [{ type: "text", text: dir }]]);
  }
  await assert.rejects(read(join(harnessPath(workspace, "peer", adapter.targetId), "gateway")), { details: { code: "LOCATION_REMOVED" } });
});

test("native offline history and archive honor the original isolated profile after a settings change", async t => {
  const f = await setupSessions(t, undefined, undefined, "codex-cli");
  await f.confirm();
  const { adapter, call, core, workspace } = f;
  t.mock.method(adapter, "resolveLocation", async ({ harnessDir, isolatedConfig }: HarnessLocationOptions) =>
    ({ nativeDir: adapter.nativeDir, environment: { configDir: isolatedConfig ? harnessDir! : adapter.nativeDir } }));
  const history = t.mock.method(adapter, "readHistory");
  const archiveSession = t.mock.fn(async (_input: HarnessArchiveSessionOptions) => ({ archived: true }));
  Object.assign(adapter.capabilities, { archiveSession: true });
  Object.assign(adapter, { archiveSession });
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  const member = await call<Opened>("sessions.openMember", locator, host);
  const direct = await call<Opened>("sessions.open", { harness: "local", cwd: workspace }, host);
  for (const { id } of [member, direct]) await call("harness.closeSession", { sessionId: id }, host);
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: true });
  const target = { ...locator, recordId: member.recordId }, expected = harnessPath(workspace, locator.memberId, adapter.targetId);
  const read = async (params: Record<string, unknown>) => {
    await call("sessions.history", params, archive);
    return history.mock.calls.at(-1)!.arguments[0].environment?.configDir;
  };
  assert.equal(await read(target), expected);
  await core("sessions.archive", target);
  assert.equal(archiveSession.mock.calls[0].arguments[0].environment?.configDir, expected);
  const file = join(f.privateRoot, "session-records.json"), records = JSON.parse(await readFile(file, "utf8"));
  delete records[0]["x-vortex"].isolatedNative;
  await writeFile(file, JSON.stringify(records));
  assert.equal(await read({ recordId: direct.recordId }), join(f.home, "runtime", "clean-profiles", adapter.targetId, "local"));
  const index = (await readSessionIndex(workspace, locator.memberId))!;
  delete (index.records[0]["x-vortex"] as Record<string, unknown>).isolatedNative;
  await writeSessionIndex(workspace, locator.memberId, index);
  assert.equal(await read(target), adapter.nativeDir);
});

test("CLI pane worktree RPC leaves time for the inner checkout and rollback", async t => {
  const peer = new JsonRpcPeer(new LineTransport({ input: new PassThrough(), output: new PassThrough() }));
  const rpc = t.mock.method(peer, "call", async () => ({}));
  const client = Reflect.construct(ThroneClient, [peer, "shell", { autoSpawn: false }]) as ThroneClient;
  t.after(() => client.close());
  for (const method of ["cliGroups.createPaneWorktree", "cliGroups.list"]) await client.call("hikoo.as-ai-has-written", method, {});
  assert.deepEqual(rpc.mock.calls.map(c => c.arguments[2]), [720_000, 120_000]);
  assert.ok(720_000 > hostCallTimeoutMs("worktrees.create", {}));
});
