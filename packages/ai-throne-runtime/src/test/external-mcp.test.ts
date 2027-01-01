import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildExternalMcpSnippets, type ExternalMcpStatusResult } from "@hikoo-core/ai-law-contracts";
import { ThroneClient } from "../client.js";
import { canCallCore } from "../core-policy.js";
import { startThroneDaemon } from "../daemon.js";
import { externalMcpLauncherPath, refreshExternalMcpLauncher } from "../external-mcp-launcher.js";
import { hostCallTimeoutMs } from "../turn-rpc.js";
import { packRelease, sandbox, setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

test("the POSIX launcher keeps paths and arguments intact with a minimal PATH", { skip: process.platform === "win32" }, async t => {
  const root = await temporaryDirectory(t, "mcp-launcher-");
  const home = join(root, "Hikoo's App & Data"), privateHome = join(root, "Hikoo's Private");
  const socketTempDir = join(root, "Hikoo Socket's Temp");
  const execPath = join(root, "Hikoo's Runtime"), entryPath = join(root, "Unpacked App & Entry.mjs");
  await symlink(process.execPath, execPath, "file");
  await writeFile(entryPath, `process.stdout.write(JSON.stringify({
    home: process.env.HIKOO_HOME, privateHome: process.env.HIKOO_PRIVATE_HOME,
    temp: process.env.TMPDIR, runAsNode: process.env.ELECTRON_RUN_AS_NODE, args: process.argv.slice(2)
  }));`);
  const options = { execPath, entryPath, privateHome, socketTempDir };
  await Promise.all([refreshExternalMcpLauncher(home, options), refreshExternalMcpLauncher(home, options)]);
  const launcher = externalMcpLauncherPath(home);
  assert.equal((await stat(dirname(launcher))).mode & 0o777, 0o700);
  const original = await stat(launcher);
  assert.equal(original.mode & 0o777, 0o755);
  await refreshExternalMcpLauncher(home, options);
  assert.equal((await stat(launcher)).ino, original.ino);
  await chmod(launcher, 0o644);
  await refreshExternalMcpLauncher(home, options);
  assert.equal((await stat(launcher)).mode & 0o777, 0o755);
  assert.deepEqual(await readdir(dirname(launcher)), ["hikoo-external-mcp"]);
  const args = ["two words", "literal $HOME & '"];
  const { stdout } = await promisify(execFile)(launcher, args, { env: { PATH: "" } });
  assert.deepEqual(JSON.parse(stdout), { home, privateHome, temp: socketTempDir, runAsNode: "1", args });
  const { claudeDesktopJson, claudeCodeCommand } = buildExternalMcpSnippets(launcher);
  assert.deepEqual(JSON.parse(claudeDesktopJson), { mcpServers: { hikoo: { command: launcher } } });
  assert.equal(claudeCodeCommand, "claude mcp add --transport stdio --scope user hikoo -- '" + launcher.replace(/'/g, "'\\''") + "'");
  const bound = buildExternalMcpSnippets(launcher, { secretaryId: "project-secretary", serverName: "hikoo-project" });
  const secretaryArgs = ["--secretary", "project-secretary"];
  assert.deepEqual(JSON.parse(bound.claudeDesktopJson), {
    mcpServers: { "hikoo-project": { command: launcher, args: secretaryArgs } },
  });
  assert.equal(bound.claudeCodeCommand, claudeCodeCommand.replace("user hikoo ", "user hikoo-project ") + " --secretary project-secretary");
  assert.equal(bound.codexToml, `[mcp_servers.hikoo-project]\ncommand = ${JSON.stringify(launcher)}\nargs = ${JSON.stringify(secretaryArgs)}`);
});

test("the Windows launcher escapes percent expansion and emits client snippets", async t => {
  const root = await temporaryDirectory(t, "mcp-cmd-");
  const home = join(root, "Hikoo %USERPROFILE% & Data");
  const privateHome = String.raw`C:\Hikoo %TEMP% ! Private`;
  const execPath = String.raw`C:\Program Files\Hikoo %VERSION%\Hikoo.exe`;
  const entryPath = join(root, "Unpacked %APP% Entry.mjs");
  await writeFile(entryPath, "");
  await refreshExternalMcpLauncher(home, { platform: "win32", execPath, entryPath, privateHome });
  const script = await readFile(externalMcpLauncherPath(home, "win32"), "utf8");
  assert.deepEqual(script.split("\r\n"), [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    'set "ELECTRON_RUN_AS_NODE=1"',
    'set "HIKOO_HOME=' + home.replace("%USERPROFILE%", "%%USERPROFILE%%") + '"',
    'set "HIKOO_PRIVATE_HOME=' + privateHome.replace("%TEMP%", "%%TEMP%%") + '"',
    '"' + execPath.replace("%VERSION%", "%%VERSION%%") + '" "' + entryPath.replace("%APP%", "%%APP%%") + '" %*',
    "",
  ]);
  const launcher = String.raw`C:\Hikoo App Data\bin\hikoo-external-mcp.cmd`;
  const snippets = buildExternalMcpSnippets(launcher, { platform: "win32" });
  assert.deepEqual(JSON.parse(snippets.claudeDesktopJson), {
    mcpServers: { hikoo: { command: "cmd.exe", args: ["/c", launcher] } },
  });
  assert.equal(snippets.claudeCodeCommand, 'claude mcp add --transport stdio --scope user hikoo -- cmd /c "' + launcher + '"');
  const bound = buildExternalMcpSnippets(launcher, { platform: "win32", secretaryId: "project-secretary" });
  const args = ["/c", launcher, "--secretary", "project-secretary"];
  assert.deepEqual(JSON.parse(bound.claudeDesktopJson), { mcpServers: { hikoo: { command: "cmd.exe", args } } });
  assert.equal(bound.claudeCodeCommand, snippets.claudeCodeCommand + " --secretary project-secretary");
  assert.equal(bound.codexToml, `[mcp_servers.hikoo]\ncommand = "cmd.exe"\nargs = ${JSON.stringify(args)}`);
});

test("the external MCP call timeout covers the longest tool wait", () => {
  assert.equal(hostCallTimeoutMs("externalMcp.call", { tool: "wait_inbox" }), 330_000);
  assert.equal(hostCallTimeoutMs("externalMcp.cancel", {}), 120_000);
});

test("a real CLI socket closed during cold activation is never handed to the plugin", { timeout: 30_000 }, async t => {
  const f = await sandbox(t);
  const plugin = "hikoo.as-ai-has-written", observer = "hikoo.mcp-fixture-observer";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const officialKey = publicKey.export({ type: "spki", format: "pem" }).toString();
  const gate = join(f.root, "activation-open");
  await writeFile(gate, "");
  const release = await packRelease(f.root, plugin, "1.0.0", privateKey, "groups", `async ({ host }) => {
    const { existsSync, watch } = await import("node:fs");
    const gate = ${JSON.stringify(gate)};
    if (!existsSync(gate)) await new Promise(resolve => {
      const watcher = watch(${JSON.stringify(f.root)}, () => {
        if (existsSync(gate)) { watcher.close(); resolve(); }
      });
      host.emitEvent(${JSON.stringify(plugin + ".activationEntered")});
    });
    const delivered = [];
    return { methods: {
      "externalMcp.call": ({ requestId }) => {
        delivered.push(requestId);
        return requestId;
      },
      "fixture.delivered": () => delivered,
    } };
  }`, ["groups"]);
  const witness = await packRelease(f.root, observer, "1.0.0", privateKey, undefined, `({ host }) => {
    const off = host.onEvent("throne.cli.disconnected", event => host.emitEvent(${JSON.stringify(observer + ".closed")}, event));
    return { methods: { probe: () => true }, dispose: off };
  }`);
  const options = { officialKey };
  await (await f.start(options)).ready;
  const installer = await f.connect("shell");
  await installer.installPlugin(release);
  await installer.installPlugin(witness);
  installer.close();
  const cold = await f.start(options);
  await cold.ready;
  await rm(gate);
  const shell = await f.connect("shell");
  assert.equal(await shell.call(observer, "probe", {}), true);
  assert.equal((await shell.listPlugins()).find(status => status.id === plugin)?.state, "registered");
  const events = new EventEmitter();
  shell.onEvent((topic, payload) => events.emit(topic, payload));
  const signal = AbortSignal.timeout(10_000);
  const entered = once(events, plugin + ".activationEntered", { signal });
  const lost = await f.connect("cli", "cli/activation-lost");
  const failed = assert.rejects(lost.call(plugin, "externalMcp.call", { requestId: "disconnected" }), /closed/i);
  await entered;
  const observed = once(events, observer + ".closed", { signal });
  const live = await f.connect("cli", "cli/activation-live");
  const forwarded = live.call(plugin, "externalMcp.call", { requestId: "live" });
  try {
    lost.close();
    await failed;
    assert.equal((await observed)[0].callerId, "cli/activation-lost");
  } finally { await writeFile(gate, ""); }
  assert.equal(await forwarded, "live");
  assert.deepEqual(await shell.call(plugin, "fixture.delivered", {}), ["live"]);

  const { hikoo } = JSON.parse(buildExternalMcpSnippets(externalMcpLauncherPath(f.home)).claudeDesktopJson).mcpServers;
  const mcp = new Client({ name: "cold-fixture", version: "1.0.0" });
  t.after(() => mcp.close());
  await mcp.connect(new StdioClientTransport(hikoo), { timeout: 5_000 });
  await assert.rejects(mcp.listTools({}, { timeout: 5_000 }), error => {
    assert.match(String(error), /工作台未就绪/);
    assert.deepEqual((error as { data?: unknown }).data, { vortexCode: "NOT_SUPPORTED", code: "NOT_SUPPORTED" });
    return true;
  });
});

test("bundled stdio survives daemon restarts, forwards cancellation and releases CLI socket waits", { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "mcp-"));
  const home = join(root, "Hikoo Home");
  setTestEnv(t, "HIKOO_PRIVATE_HOME", join(root, "Hikoo Private"));
  const launcher = externalMcpLauncherPath(home);
  const mcp = new Client({ name: "wave-0-test", version: "1.0.0" });
  let daemon: Awaited<ReturnType<typeof startThroneDaemon>>;
  let shell: ThroneClient | undefined;
  let cli: ThroneClient | undefined;
  t.after(async () => {
    await mcp.close();
    cli?.close();
    shell?.close();
    await daemon?.stop();
    await rm(root, { recursive: true, force: true });
  });

  await refreshExternalMcpLauncher(home);
  const connectStdio = async (path: string, secretaryId?: string) => {
    const { hikoo } = JSON.parse(buildExternalMcpSnippets(path, { secretaryId }).claudeDesktopJson).mcpServers;
    const transport = new StdioClientTransport({ ...hikoo, env: process.platform === "win32" ? undefined : { PATH: "" } });
    await mcp.connect(transport, { timeout: 5_000 });
    return transport;
  };
  await connectStdio(launcher);
  assert.equal(mcp.getServerVersion()?.name, "hikoo-external-mcp");
  assert.match(mcp.getInstructions() ?? "", /--secretary <id>[\s\S]+read_inbox[\s\S]+wait_inbox[\s\S]+reply_to_chief/);
  await assert.rejects(mcp.listTools({}, { timeout: 5_000 }), /后台服务未运行/);
  for (const args of [["--secretary"], ["--secretary=../bad"]]) {
    await assert.rejects(promisify(execFile)(launcher, args), { stderr: /--secretary/ });
  }
  await rm(launcher);

  const plugin = "hikoo.as-ai-has-written";
  const disconnectTopic = "throne.cli.disconnected";
  const eventTopic = plugin + ".mcpFixture";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const officialKey = publicKey.export({ type: "spki", format: "pem" }).toString();
  const release = await packRelease(root, plugin, "1.0.0", privateKey, "groups", `async ({ host }) => {
    const { forbidden, notFound, notSupported, unavailable } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-law-contracts"))});
    const waiters = new Map();
    let listing;
    const reply = value => ({content: [{type: "text", text: JSON.stringify(value)}]});
    const report = (stage, payload) => host.emitEvent(${JSON.stringify(eventTopic)}, { stage, payload });
    host.onEvent(${JSON.stringify(disconnectTopic)}, event => {
      for (const pending of waiters.values()) {
        if (pending.connectionId === event.connectionId) pending.finish();
      }
      report("disconnected", event);
    });
    return { methods: {
      "externalMcp.connect": (binding) => report("connected", binding),
      "externalMcp.tools": (binding) => {
        listing = binding;
        return { tools: [{name: "probe", inputSchema: {type: "object"}}] };
      },
      "externalMcp.call": ({tool, arguments: args, requestId, secretaryId, clientInfo}, caller) => {
        if (tool === "pending") throw forbidden("请先确认外部秘书。", {code: "EXTERNAL_SECRETARY_PENDING_CONFIRM"});
        if (tool === "missing-thread") throw notFound("接力线程不存在。");
        if (tool === "unsupported-operation") throw notSupported("当前身份不支持此操作。");
        if (tool === "unavailable-workspace") throw unavailable("工作区暂时不可用。");
        if (tool !== "wait") return reply({ args, caller, requestId, secretaryId, clientInfo });
        return new Promise(resolve => {
          waiters.set(requestId, {connectionId: caller.connectionId, finish() {
            waiters.delete(requestId);
            resolve(reply({cancelled: true}));
          }});
          report("waiting", {requestId, connectionId: caller.connectionId, callerId: caller.callerId});
        });
      },
      "externalMcp.cancel": ({requestId}, caller) => {
        const pending = waiters.get(requestId);
        if (pending && pending.connectionId === caller.connectionId) {
          pending.finish();
          report("cancelled", {requestId, connectionId: caller.connectionId, callerId: caller.callerId});
        }
      },
      "fixture.active": () => [...waiters.keys()],
      "fixture.listing": () => listing,
      "fixture.status": () => host.callCapability("hikoo.core", "externalMcp.status", {}),
    } };
  }`, ["groups"]);
  const start = async () => {
    daemon = await startThroneDaemon({ home, officialKey });
    assert.ok(daemon);
    await daemon.ready;
    shell = await ThroneClient.connect({ home, role: "shell", autoSpawn: false });
    return shell;
  };
  const host = await start();
  assert.ok((await stat(launcher)).isFile(), "daemon startup creates the launcher");
  const status = () => host.call("vortex.core", "externalMcp.status", {}) as Promise<ExternalMcpStatusResult>;
  const statusLauncher = externalMcpLauncherPath(await realpath(home));
  assert.deepEqual(await status(), {
    daemonReady: true, writtenPluginReady: false, launcherReady: true, launcherPath: statusLauncher, platform: process.platform,
  });
  await rm(launcher);
  await mkdir(launcher);
  assert.equal((await status()).launcherReady, false);
  assert.deepEqual(await readdir(dirname(launcher)), [process.platform === "win32" ? "hikoo-external-mcp.cmd" : "hikoo-external-mcp"]);
  await rm(launcher, { recursive: true });
  assert.equal((await status()).launcherReady, true);
  await assert.rejects(host.call("vortex.core", "secretary.delegate",
    { target: "core", method: "externalMcp.status" }), { code: "FORBIDDEN" });
  await assert.rejects(mcp.listTools({}, { timeout: 5_000 }), /工作台未就绪/);
  await host.installPlugin(release);
  await mcp.close();
  const handshake = new EventEmitter();
  host.onEvent((topic, payload) => {
    if (topic === eventTopic && (payload as { stage: string }).stage === "connected") handshake.emit("connected", payload);
  });
  const connected = once(handshake, "connected", { signal: AbortSignal.timeout(5_000) });
  const secretaryId = "project-secretary", clientInfo = { name: "wave-0-test", version: "1.0.0" };
  const transport = await connectStdio(statusLauncher, secretaryId);
  assert.deepEqual(await connected, [{ stage: "connected", payload: { secretaryId, clientInfo } }]);
  assert.equal((await mcp.listTools()).tools[0].inputSchema.type, "object");
  assert.deepEqual(await host.call(plugin, "fixture.listing", {}), { secretaryId, clientInfo });
  assert.equal((await status()).writtenPluginReady, true);
  assert.deepEqual(await host.call(plugin, "fixture.status", {}), await status());
  const ui = { callerId: plugin, callerKind: "ui", windowKind: "embedded" } as const;
  const authority = { isOfficial: () => true, hasPrivilege: (_id: string, privilege: string) => privilege === "groups" };
  assert.equal(canCallCore("externalMcp.status", ui, authority), true);
  await assert.rejects(mcp.callTool({ name: "pending" }), error => {
    assert.match(String(error), /请先确认外部秘书/);
    assert.deepEqual((error as { data?: unknown }).data, { vortexCode: "FORBIDDEN", code: "EXTERNAL_SECRETARY_PENDING_CONFIRM" });
    return true;
  });
  for (const [name, code, message] of [
    ["missing-thread", "NOT_FOUND", "接力线程不存在。"],
    ["unsupported-operation", "NOT_SUPPORTED", "当前身份不支持此操作。"],
    ["unavailable-workspace", "UNAVAILABLE", "工作区暂时不可用。"],
  ]) {
    await assert.rejects(mcp.callTool({ name }), error => {
      assert.ok(error instanceof Error && error.message.endsWith(message), String(error));
      assert.deepEqual((error as { data?: unknown }).data, { vortexCode: code, code });
      return true;
    });
  }

  host.close();
  await daemon?.stop();
  await assert.rejects(mcp.listTools({}, { timeout: 5_000 }), /后台服务未运行/);
  const observer = await start();
  assert.equal((await mcp.listTools({}, { timeout: 5_000 })).tools[0].name, "probe");
  const events = new EventEmitter();
  const broadcast: unknown[] = [];
  observer.onEvent((topic, event) => {
    if (topic === disconnectTopic) broadcast.push(event);
    if (topic === eventTopic) {
      const { stage, payload } = event as { stage: string; payload: unknown };
      events.emit(stage, payload);
    }
  });
  cli = await ThroneClient.connect({ home, role: "cli", clientId: "cli/external-mcp", autoSpawn: false });
  await assert.rejects(cli.call("vortex.core", "externalMcp.status", {}), { code: "FORBIDDEN" });
  const probe = await mcp.callTool({ name: "probe", arguments: { text: "空格 & 'args'" } });
  assert.ok(Array.isArray(probe.content) && probe.content[0]?.type === "text");
  const { args, caller, requestId, secretaryId: boundId, clientInfo: boundClient } = JSON.parse(probe.content[0].text);
  assert.deepEqual(args, { text: "空格 & 'args'" });
  assert.equal(boundId, secretaryId);
  assert.deepEqual(boundClient, clientInfo);
  assert.equal(caller.callerId, "cli/external-mcp");
  assert.equal(caller.callerKind, "cli");
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  const other = await cli.call(plugin, "externalMcp.call", { tool: "probe" }) as typeof probe;
  assert.ok(Array.isArray(other.content) && other.content[0]?.type === "text");
  assert.notEqual(JSON.parse(other.content[0].text).caller.connectionId, caller.connectionId);

  const cancel = new AbortController();
  const waiting = once(events, "waiting", { signal: AbortSignal.timeout(5_000) });
  const cancelled = assert.rejects(mcp.callTool({ name: "wait" }, undefined, { signal: cancel.signal }), /fixture cancelled this request/);
  const [first] = await waiting;
  assert.equal(first.connectionId, caller.connectionId);
  const completed = once(events, "cancelled", { signal: AbortSignal.timeout(5_000) });
  cancel.abort(new Error("fixture cancelled this request"));
  await cancelled;
  assert.deepEqual((await completed)[0], first);
  assert.deepEqual(await observer.call(plugin, "fixture.active", {}), []);

  const waitingAgain = once(events, "waiting", { signal: AbortSignal.timeout(5_000) });
  const interrupted = assert.rejects(mcp.callTool({ name: "wait" }), /closed/i);
  const [second] = await waitingAgain;
  assert.equal(second.connectionId, caller.connectionId);
  assert.notEqual(second.requestId, first.requestId);
  const disconnected = once(events, "disconnected", { signal: AbortSignal.timeout(5_000) });
  if (process.platform === "win32") await transport.close();
  else {
    assert.ok(transport.pid);
    process.kill(transport.pid, "SIGKILL");
  }
  await interrupted;
  assert.deepEqual((await disconnected)[0], { callerId: caller.callerId, connectionId: caller.connectionId });
  assert.deepEqual(await observer.call(plugin, "fixture.active", {}), []);
  assert.deepEqual(broadcast, []);
});
