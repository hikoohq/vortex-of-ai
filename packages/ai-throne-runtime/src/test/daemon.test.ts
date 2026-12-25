import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { HarnessAdapterSummary } from "@hikoo-core/ai-chase-runtime";
import { MARKET_CATALOG_REFRESHED_EVENT, MARKET_PLUGIN_ID, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, QUOTA_AUTO_REFRESH_OFFLINE_MS, WORKSPACE_SERVICES_CHANGED_EVENT,
  type HarnessMcpServer, type HarnessSubscriptionProfile, type NotificationCenterSnapshot, type OfficialPrivilege,
  type PluginManifest, type PluginModule, type RpcWindowKind, type WorkspaceServicesChangedEvent, type WorkspaceServicesRpc } from "@hikoo-core/ai-law-contracts";
import { createWorkspace, removeResource, writeResource, type Catalog } from "@hikoo-core/ai-scroll-spec";
import { isProcessAlive, JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { DEFAULT_CONNECT_TIMEOUT_MS, protocolMajor, takeDaemonLock, ThroneClient, waitForDaemonLockRelease } from "../client.js";
import { assertCorePolicy } from "../core-policy.js";
import { attachDaemonShutdown, resolveDaemonVersion, startThroneDaemon } from "../daemon.js";
import { servicePaths } from "../local-security.js";
import { checkMcp } from "../mcp-check.js";
import { ThroneRuntime } from "../runtime.js";
import { bundledFakeAdapter, packRelease, sandbox, setTestEnv, temporaryDirectory, writePluginFixture } from "./daemon-fixture.js";
import { registerMember } from "./session-fixture.js";

type Fixture = {
  id: string; capability: string; method: string; activate: string;
  kind?: "harness-adapter"; activation?: "eager"; ui?: boolean; privileges?: OfficialPrivilege[];
};

test("daemon applies persisted quota polling preference and live preference updates", async t => {
  const f = await sandbox(t);
  const desktop = join(f.home, "desktop");
  await mkdir(desktop, { recursive: true });
  await writeFile(join(desktop, "ui-preferences.json"), JSON.stringify({ quotaAutoRefresh: false }));
  const timers = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  const quotaTimers = () => timers.mock.calls.filter(({ arguments: [, period] }) => period === QUOTA_AUTO_REFRESH_OFFLINE_MS);
  const daemon = await f.start();
  await daemon.ready;
  assert.equal(quotaTimers().length, 0);
  const shell = await f.connect("shell");
  const enable = (quotaAutoRefresh: boolean) => shell.call("vortex.core", "secretary.delegate", {
    target: "host", method: "preferences.update", params: { quotaAutoRefresh },
  });
  await enable(true);
  await enable(true);
  assert.equal(quotaTimers().length, 1);
  const timer = quotaTimers()[0].result;
  assert.equal(timer?.hasRef(), false);
  await enable(false);
  assert.ok(cleared.mock.calls.some(({ arguments: [value] }) => value === timer));
  await enable(true);
  assert.equal(quotaTimers().length, 2);
  const restarted = quotaTimers()[1].result;
  await daemon.stop();
  assert.ok(cleared.mock.calls.some(({ arguments: [value] }) => value === restarted));
});

test("scoped Host MCP uses its injected endpoint and key without daemon discovery", { timeout: 20_000 }, async t => {
  const f = await sandbox(t), workspace = join(f.root, "workspace"), captured = join(f.root, "session-mcp.json");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const groupPluginId = "hikoo.fixture-groups";
  const release = await packRelease(f.root, groupPluginId, "1.0.0", privateKey, "groups",
    '() => ({ methods: { "hostMcp.tools": () => ({ tools: [{ name: "fixture", inputSchema: { type: "object" } }] }) } })', ["groups"]);
  const adapter = await bundledFakeAdapter(f.root, [
    'const { writeFile } = await import("node:fs/promises");',
    'adapter.kind = "desktop";',
    'const openSession = adapter.openSession.bind(adapter);',
    'adapter.openSession = async options => {',
    '  await writeFile(' + JSON.stringify(captured) + ', JSON.stringify(options.mcpServers));',
    '  return openSession(options);',
    '};',
  ].join("\n"));
  await mkdir(workspace);
  await registerMember(f.home, workspace, "fake-cli", process.execPath);
  const daemon = await f.start({ officialKey: publicKey.export({ type: "spki", format: "pem" }).toString(), adapterPackages: [adapter] });
  await daemon.ready;
  const control = await f.connect("control");
  await control.installPlugin(release);
  const harness = { harnessId: "local" };
  const { digest } = await control.call("vortex.core", "harness.preview", harness) as { digest: string };
  await control.call("vortex.core", "harness.confirm", { ...harness, digest });
  const paths = await servicePaths(f.home);

  await t.test("auth identifies a protocol mismatch separately from invalid credentials", async () => {
    const socket = createConnection(paths.endpoint);
    await once(socket, "connect");
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket }));
    try {
      await assert.rejects(peer.call("auth", { protocol: protocolMajor + 1, role: "cli" }), {
        code: "FAILED_PRECONDITION", details: { code: "PROTOCOL_INCOMPATIBLE" },
      });
    } finally { socket.destroy(); }
  });

  await t.test("privileged roles still require the daemon token", async () => {
    const socket = createConnection(paths.endpoint);
    await once(socket, "connect");
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket }));
    try {
      for (const role of ["control", "cli", "shell"]) {
        for (const token of [undefined, "wrong-token"]) {
          await assert.rejects(peer.call("auth", { protocol: protocolMajor, role, clientId: "cli/fixture", token }), { code: "FORBIDDEN" });
        }
      }
    } finally { socket.destroy(); }
  });

  for (const name of ["hikoo-secretary", "hikoo-group-chat"] as const) {
    await t.test(name, async sub => {
      const hostMcp = [{ name }];
      const request = name === "hikoo-group-chat"
        ? ["sessions.openMember", { workspaceId: "project", memberId: "lead", hostMcp }] as const
        : ["sessions.open", { harness: "local", cwd: workspace, hostMcp }] as const;
      const { id } = await control.call("vortex.chase", request[0], request[1]) as { id: string };
      sub.after(async () => { await control.call("vortex.chase", "harness.closeSession", { sessionId: id }); });
      const servers = JSON.parse(await readFile(captured, "utf8")) as HarnessMcpServer[];
      const server = servers.find(item => item.name === name);
      assert.ok(server?.transport === "stdio");
      const { HIKOO_DAEMON_ENDPOINT: endpoint, HIKOO_MEMBER_KEY_FILE: key } = server.env ?? {};
      assert.ok(endpoint === paths.endpoint && typeof key === "string");
      setTestEnv(sub, "HIKOO_DAEMON_ENDPOINT", "");
      setTestEnv(sub, "HIKOO_MEMBER_KEY_FILE", key);
      await assert.rejects(f.connect("member"), { code: "FORBIDDEN", message: "A daemon endpoint is required." });
      process.env.HIKOO_DAEMON_ENDPOINT = endpoint;
      const moved = paths.discovery + ".held";
      await rename(paths.discovery, moved);
      try {
        const report = await checkMcp(server, []);
        assert.equal(report.status, "ok");
        assert.deepEqual(report.tools.map(tool => tool.name), ["fixture"]);
        const member = await f.connect("member");
        await assert.rejects(member.call(groupPluginId, "groups.list", {}), { code: "FORBIDDEN" });
      } finally { await rename(moved, paths.discovery); }
    });
  }
});

async function installFixtures(home: string, fixtures: Fixture[]) {
  const registry: Record<string, unknown> = {};
  for (const { id, capability, method, activate, kind = "capability", activation, ui, privileges } of fixtures) {
    const version = "1.0.0", target = "any";
    const directory = join(home, "plugins", id, version, target);
    await writePluginFixture(directory, {
      id, version, kind, activation, privileges, capabilities: [{ name: capability, version: 1, methods: [method] }],
      ...(ui ? { ui: { entry: "ui/index.html" } } : {}),
    }, activate);
    registry[id] = { activeVersion: version, activeTarget: target, versions: [{ version, target, sha256: "0".repeat(64) }] };
  }
  await writeFile(join(home, "registry.json"), JSON.stringify(registry));
}

test("an identity market uninstall keeps its scope and can remove an identity as the Market plugin", async t => {
  const f = await sandbox(t), path = "hikoo.path-of-ai";
  await installFixtures(f.home, [
    { id: path, capability: "harness", method: "noop", ui: true, activate: "() => ({ methods: { noop() {} } })" },
    { id: MARKET_PLUGIN_ID, capability: "market", privileges: ["market"], ui: true, method: "market.uninstall", activate: `ctx => ({ methods: {
      "market.uninstall": async ({ localId }, caller) => ({ scope: caller?.marketCaller?.page,
        result: await ctx.host.callCapability("hikoo.core", "identities.remove", { identity: localId }) }),
    } })` },
  ]);
  await writeResource(f.home, "harness", "local", { id: "local", targetId: "fixture", entryPath: process.execPath });
  await writeResource(f.home, "identity", "fixture", { harness: "local" });
  await f.start();
  const shell = await f.connect("shell");
  const scope = { callerKind: "ui", callerId: path, windowKind: "embedded", expectedPluginVersion: "1.0.0" } as const;
  const uninstall = (page: "identity" | "channel") => shell.call(MARKET_PLUGIN_ID, "market.uninstall",
    { localId: "fixture", type: "identity_template" }, { ...scope, marketCaller: { page, document: "fixture" } });
  await assert.rejects(uninstall("channel"), { code: "FORBIDDEN" });
  await assert.rejects(shell.call("vortex.core", "identities.remove", { identity: "fixture" }, {
    ...scope, callerId: MARKET_PLUGIN_ID,
  }), { code: "FORBIDDEN" });
  assert.deepEqual(await uninstall("identity"), { scope: "identity", result: { removed: true } });
});

test("failed adapter notices focus the adapter in the installed market", async t => {
  const f = await sandbox(t), id = "vortex.adapter.broken-fixture", dir = join(f.root, "broken");
  await mkdir(dir);
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, kind: "harness-adapter" }));
  await (await f.start({ adapterPackages: [dir] })).ready;
  const control = await f.connect("control");
  const snapshot = await control.call("vortex.core", "notifications.list", {}) as NotificationCenterSnapshot;
  const item = snapshot.items.find(item => item.code === "ADAPTER_LOAD_FAILED");
  assert.ok(item);
  const action = item.actions?.find(action => action.kind === "navigate");
  assert.deepEqual(action?.payload, { pageId: "market", tab: "installed", itemId: id });
});

test("workspace service RPC and change events reach the host and both official lanes", { timeout: 15_000 }, async t => {
  const f = await sandbox(t), workspaceId = "project", rootPath = join(f.root, "ws");
  const groups = "hikoo.as-ai-has-written", library = "hikoo.library-of-ai", community = "example.groups";
  const callers: [string, OfficialPrivilege[]][] = [[groups, ["groups"]], [library, ["harness"]], [community, ["groups", "harness"]]];
  const topic = WORKSPACE_SERVICES_CHANGED_EVENT;
  await mkdir(rootPath);
  await createWorkspace(f.home, { id: workspaceId, name: "Project", rootPath, repos: [] });
  await installFixtures(f.home, callers.map(([id, privileges]) => ({
    id, privileges, capability: "fixture.workspace-services", method: "core", ui: true,
    activate: `({ host }) => {
      const seen = [];
      host.onEvent(${JSON.stringify(topic)}, event => seen.push(event));
      return { methods: { core: p => p.method === "seen" ? seen : host.callCapability("hikoo.core", p.method, p.params) } };
    }`,
  })));
  const daemon = await f.start();
  await daemon.ready;
  const control = await f.connect("control"), shell = await f.connect("shell"), standalone = await f.connect("shell", undefined, true);
  const cli = await f.connect("cli");
  const core = (method: keyof WorkspaceServicesRpc, params: Record<string, unknown> = {}) => control.callCapability("hikoo.core", method, params);
  const backend = (id: string, method: string, params: Record<string, unknown> = {}) => control.call(id, "core", { method, params });
  const ui = (id: string, method: string, params: Record<string, unknown> = {}, windowKind: RpcWindowKind = "embedded") =>
    (windowKind === "standalone" ? standalone : shell).call("vortex.core", method, params,
      { callerId: id, callerKind: "ui", expectedPluginVersion: "1.0.0", windowKind });
  const allowed = ["workspace.services.list", "workspace.services.save", "workspace.services.start", "workspace.services.stop",
    "workspace.services.restart", "workspace.services.logs", "workspace.ports.list", "workspace.ports.allocate",
    "workspace.ports.register", "workspace.ports.release"] as const satisfies readonly (keyof WorkspaceServicesRpc)[];
  for (const method of allowed) {
    const invalid = { unexpected: true };
    await assert.rejects(core(method, invalid), { code: "INVALID_ARGUMENT" });
    await assert.rejects(backend(groups, method, invalid), { code: "INVALID_ARGUMENT" });
    await assert.rejects(backend(library, method, invalid), { code: "INVALID_ARGUMENT" });
    await assert.rejects(ui(groups, method, invalid, "embedded"), { code: "INVALID_ARGUMENT" });
    await assert.rejects(ui(library, method, invalid, "standalone"), { code: "INVALID_ARGUMENT" });
    await assert.rejects(ui(community, method, invalid), { code: "FORBIDDEN" });
    await assert.rejects(backend(community, method, invalid), { code: "FORBIDDEN" });
    await assert.rejects(cli.call("vortex.core", method, invalid), { code: "FORBIDDEN" });
  }

  const connections = [control, shell, standalone, cli], observed = connections.map(() => [] as unknown[]);
  for (const [index, connection] of connections.entries()) {
    connection.onEvent((name, payload, owner) => {
      if (name === topic) observed[index].push({ payload, owner });
    });
  }
  const openData: Array<{ kind: string; id?: string }> = [];
  shell.onEvent((name, payload) => {
    if (name === "opendata.changed") openData.push(payload as { kind: string; id?: string });
  });
  const input = { workspaceId, serviceId: "web" };
  const command = [process.execPath, "-e",
    'require("node:net").createServer(socket => socket.end()).listen(Number(process.env.PORT), "127.0.0.1")'];
  await backend(groups, "workspace.services.save", { workspaceId, services: [{ id: "web", name: "Web", command }] });
  const changed = { workspaceId, reason: "config-saved" } satisfies WorkspaceServicesChangedEvent;
  await Promise.all(connections.map(connection => connection.request("daemon.status")));
  assert.deepEqual(await backend(groups, "seen"), [changed]);
  assert.deepEqual(await backend(library, "seen"), [changed]);
  assert.deepEqual(await backend(community, "seen"), []);
  assert.deepEqual(observed, [[{ payload: changed, owner: undefined }], [{ payload: changed, owner: undefined }],
    [{ payload: changed, owner: undefined }], []]);
  assert.ok(openData.some(payload => payload.kind === "workspace" && payload.id === workspaceId));

  const started = await ui(library, "workspace.services.start", input, "standalone") as WorkspaceServicesRpc["workspace.services.start"]["result"];
  assert.equal(started.service.status, "ready");
  const list = await core("workspace.ports.list") as WorkspaceServicesRpc["workspace.ports.list"]["result"];
  assert.deepEqual(list.leases.map(({ workspaceName, serviceId, kind }) => [workspaceName, serviceId, kind]), [["Project", "web", "managed"]]);
  await assert.rejects(backend(groups, "workspace.ports.release", input), {
    code: "FAILED_PRECONDITION", details: { code: "SERVICE_MANAGED_PORT", ...input, port: started.lease.port },
  });
  await daemon.stop();
  assert.equal(isProcessAlive(started.lease.pid!), false);
  assert.deepEqual(JSON.parse(await readFile(join(f.home, "runtime", "ports.json"), "utf8")).leases, []);
});

test("a retiring daemon preserves the replacement socket, credentials and lock", {
  skip: process.platform === "win32", timeout: 8_000,
}, async t => {
  const f = await sandbox(t), paths = await servicePaths(f.home);
  const files = [paths.discovery, paths.hostToken, paths.lock];
  const readArtifacts = () => Promise.all(files.map(file => readFile(file, "utf8")));
  const old = await f.start({ version: "1.0.0" });
  const oldSocket = await lstat(paths.endpoint, { bigint: true });
  const [oldDiscovery, oldHost] = await readArtifacts();
  await rm(paths.lock);

  const replacement = await startThroneDaemon({ home: f.home, version: "1.0.1" });
  assert.ok(replacement);
  try {
    const socket = await lstat(paths.endpoint, { bigint: true });
    const artifacts = await readArtifacts();
    assert.notDeepEqual([socket.dev, socket.ino], [oldSocket.dev, oldSocket.ino]);
    assert.equal(socket.mode & 0o777n, 0o600n);
    assert.notEqual(JSON.parse(artifacts[0]).token, JSON.parse(oldDiscovery).token);
    assert.notEqual(JSON.parse(artifacts[1]).token, JSON.parse(oldHost).token);

    await old.stop();
    const currentSocket = await lstat(paths.endpoint, { bigint: true });
    assert.deepEqual([currentSocket.dev, currentSocket.ino], [socket.dev, socket.ino]);
    assert.deepEqual(await readArtifacts(), artifacts);
    for (const role of ["control", "cli"] as const) {
      const client = await ThroneClient.connect({ home: f.home, role, existingOnly: true });
      try {
        assert.equal((await client.request<{ version: string }>("daemon.status")).version, "1.0.1");
      } finally {
        client.close();
      }
    }

    await replacement.stop();
    for (const file of [paths.endpoint, ...files])
      await assert.rejects(lstat(file), { code: "ENOENT" });
  } finally {
    await replacement.stop();
  }
});

test("daemon locking recovers a stale lock and yields exactly one live owner", async (t) => {
  const f = await sandbox(t), paths = await servicePaths(f.home);
  await mkdir(paths.runtime, { recursive: true });
  await writeFile(paths.lock, JSON.stringify({ pid: 99999999, token: "dead-lock", startedAt: Date.now() }));
  const locks = await Promise.all(Array.from({ length: 3 }, () => takeDaemonLock(paths)));
  const owners = locks.filter(lock => lock != null);
  for (const lock of owners) t.after(() => lock.close());
  assert.equal(owners.length, 1);
  const current = JSON.parse(await readFile(paths.lock, "utf8"));
  assert.equal(current.pid, process.pid);
  assert.notEqual(current.token, "dead-lock");
});

test("a stale empty lock cannot authorize removal of a replacement lock", async t => {
  const f = await sandbox(t), paths = await servicePaths(f.home);
  const pending = join(paths.runtime, "pending.lock");
  const old = new Date(Date.now() - 20_000);
  await writeFile(paths.lock, "");
  await utimes(paths.lock, old, old);
  await writeFile(pending, "");
  const replacement = await lstat(pending, { bigint: true });

  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const read = fs.readFile;
  let replaced = false;
  const spy = t.mock.method(fs, "readFile", async (...args: Parameters<typeof read>) => {
    const contents = await read(...args);
    if (!replaced && args[0] === paths.lock) {
      await rename(pending, paths.lock);
      replaced = true;
    }
    return contents;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await takeDaemonLock(paths), undefined);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  const current = await lstat(paths.lock, { bigint: true });
  assert.deepEqual([current.dev, current.ino], [replacement.dev, replacement.ino]);
  assert.equal(await readFile(paths.lock, "utf8"), "");
});

test("a daemon lock contender takes over when a live writer releases its lock during backoff", async t => {
  const f = await sandbox(t), paths = await servicePaths(f.home);
  const first = await takeDaemonLock(paths);
  assert.ok(first);
  t.after(() => first.close());
  const before = JSON.parse(await readFile(paths.lock, "utf8"));
  const release = delay(300).then(() => first.close());
  const contenders = await Promise.all([takeDaemonLock(paths), takeDaemonLock(paths)]);
  await release;
  const owners = contenders.filter(owner => owner !== undefined);
  for (const owner of owners) t.after(() => owner.close());
  assert.equal(owners.length, 1);
  const after = JSON.parse(await readFile(paths.lock, "utf8"));
  assert.equal(after.pid, process.pid);
  assert.notEqual(after.token, before.token);
});

test("a delayed lock writer abandons startup after another daemon takes ownership", {
  skip: process.platform === "win32", timeout: 8_000,
}, async t => {
  const f = await sandbox(t), paths = await servicePaths(f.home);
  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const open = fs.open;
  let markCreated!: () => void, resume!: () => void;
  const created = new Promise<void>(resolve => { markCreated = resolve; });
  const resumeWriting = new Promise<void>(resolve => { resume = resolve; });
  let paused = false;
  const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (!paused && args[0] === paths.lock) {
      paused = true;
      markCreated();
      await resumeWriting;
    }
    return file;
  });
  syncBuiltinESMExports();
  const delayed = startThroneDaemon({ home: f.home, version: "1.0.0" });
  try {
    await Promise.race([created, delayed]);
    const stale = new Date(Date.now() - 20_000);
    await utimes(paths.lock, stale, stale);
    await f.start({ version: "1.0.1" });
    const files = [paths.discovery, paths.hostToken, paths.lock];
    const published = await Promise.all(files.map(file => readFile(file, "utf8")));
    const socket = await lstat(paths.endpoint, { bigint: true });

    resume();
    assert.equal(await delayed, undefined);

    const current = await lstat(paths.endpoint, { bigint: true });
    assert.deepEqual([current.dev, current.ino], [socket.dev, socket.ino]);
    assert.deepEqual(await Promise.all(files.map(file => readFile(file, "utf8"))), published);
    const control = await f.connect("control");
    assert.equal((await control.request<{ version: string }>("daemon.status")).version, "1.0.1");
  } finally {
    resume();
    spy.mock.restore();
    syncBuiltinESMExports();
    await delayed.then(daemon => daemon?.stop(), () => {});
  }
});

test("a disconnected shell does not reconnect to deliver shutdown to the replacement daemon", {
  skip: process.platform === "win32", timeout: 8_000,
}, async t => {
  const f = await sandbox(t), paths = await servicePaths(f.home);
  const old = await f.start({ version: "1.0.0" });
  const shell = await f.connect("shell");
  await rm(paths.lock);
  const replacement = await startThroneDaemon({ home: f.home, version: "1.0.1" });
  assert.ok(replacement);
  try {
    const shutdown = new Promise<unknown>((resolve, reject) => {
      const off = shell.onEvent(topic => {
        if (topic !== "throne.disconnected") return;
        off();
        shell.request("daemon.shutdown", {}, 1_000, { reconnect: false }).then(resolve, reject);
      });
    });
    await Promise.all([
      assert.rejects(shutdown, { code: "UNAVAILABLE", message: "Connection closed." }),
      old.stop(),
    ]);
    shell.close();
    const control = await f.connect("control");
    assert.equal((await control.request<{ version: string }>("daemon.status")).version, "1.0.1");
  } finally {
    await replacement.stop();
  }
});

async function startRuntimePlugin(runtime: ThroneRuntime, id: string, activate: PluginModule["activate"],
  capabilities?: PluginManifest["capabilities"]) {
  runtime.registerModule({
    manifest: { id, name: id, version: "1.0.0", kind: "capability", capabilities,
      manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR },
    activate,
  });
  await runtime.start(id);
}

test("stopAll starts every plugin's disposal before waiting for it", { timeout: 3_000 }, async t => {
  const runtime = new ThroneRuntime({ rootDir: await temporaryDirectory(t, "vc-stop-") });
  const ids = ["fixture.first", "fixture.second", "fixture.third"];
  let release!: () => void, disposing = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  for (const id of ids) await startRuntimePlugin(runtime, id, () => ({
    async dispose() {
      if (++disposing === ids.length) release();
      await barrier;
    },
  }));
  await runtime.stopAll();
  for (const id of ids) assert.equal(runtime.getPluginStatus(id)?.state, "stopped");
});

test("a disposing plugin cannot reactivate a stopped provider during stopAll", { timeout: 3_000 }, async t => {
  const runtime = new ThroneRuntime({ rootDir: await temporaryDirectory(t, "vc-stop-") });
  const provider = "fixture.provider", consumer = "fixture.consumer", capability = "fixture.stop-provider";
  const activate = t.mock.fn(() => ({ methods: { probe: () => true } }));
  const stopped = new Promise<void>(resolve => {
    runtime.onEvent("throne.plugin.stopped", payload => {
      if ((payload as { pluginId: string }).pluginId === provider) resolve();
    });
  });
  let call: Promise<unknown> | undefined;
  await startRuntimePlugin(runtime, provider, activate, [{ name: capability, version: 1, methods: ["probe"] }]);
  await startRuntimePlugin(runtime, consumer, ({ host }) => ({
    async dispose() {
      await stopped;
      call = host.callCapability(capability, "probe", {});
      await call.catch(() => undefined);
    },
  }));

  await runtime.stopAll();
  assert.ok(call);
  await assert.rejects(call, { code: "UNAVAILABLE", message: "Runtime is stopping." });
  assert.equal(activate.mock.callCount(), 1);
  for (const id of [provider, consumer]) assert.equal(runtime.getPluginStatus(id)?.state, "stopped");
  assert.equal((await runtime.start(provider)).state, "running");
});

test("stopAll bounds plugin disposal and logs failures", { timeout: 3_000 }, async t => {
  const hung = "fixture.hung", failing = "fixture.failing", warning = t.mock.fn();
  const runtime = new ThroneRuntime({
    rootDir: await temporaryDirectory(t, "vc-stop-"), stopTimeoutMs: 40,
    loggerFactory: id => ({ debug() {}, info() {}, error() {}, warn: (message, meta) => warning(id, message, meta) }),
  });
  let rejectDisposal!: (error: Error) => void;
  const disposing = new Promise<void>((_, reject) => { rejectDisposal = reject; });
  const failure = Error("early disposal failure");
  await startRuntimePlugin(runtime, hung, () => ({ dispose: () => disposing }));
  await startRuntimePlugin(runtime, failing, () => ({ async dispose() { throw failure; } }));
  const keepAlive = setTimeout(() => {}, 1_000); // The plugin timer is unref'ed.
  try { await runtime.stopAll(); } finally { clearTimeout(keepAlive); }
  for (const id of [hung, failing]) assert.equal(runtime.getPluginStatus(id)?.state, "stopped");
  assert.equal(warning.mock.callCount(), 2);
  assert.ok(warning.mock.calls.some(({ arguments: [id, , meta] }) => id === failing && meta?.error === failure));
  rejectDisposal(Error("late disposal failure"));
  await new Promise<void>(resolve => setImmediate(resolve));
});

test("stop and unregister await disposal past the stopAll timeout", { timeout: 3_000 }, async t => {
  const runtime = new ThroneRuntime({ rootDir: await temporaryDirectory(t, "vc-stop-"), stopTimeoutMs: 5 });
  for (const operation of ["stop", "unregister"] as const) {
    const id = "fixture." + operation, failure = Error("slow disposal failure");
    await startRuntimePlugin(runtime, id, () => ({ async dispose() { await delay(30); throw failure; } }));
    await assert.rejects(runtime[operation](id), error => error === failure);
  }
  assert.equal((await runtime.start("fixture.stop")).state, "running");
});

test("signals and RPC shutdown share a watchdog", async t => {
  for (const signal of [true, false]) await t.test(signal ? "SIGINT" : "RPC", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const signals = new EventEmitter(), exit = t.mock.fn(), warn = t.mock.fn();
    const stop = t.mock.fn(() => new Promise<void>(() => {}));
    const shutdown = attachDaemonShutdown({ stop }, {
      signals, timeoutMs: 20, exit, logger: { warn, error: assert.fail },
    });
    if (signal) signals.emit("SIGINT");
    else shutdown.onStopping();
    assert.equal(stop.mock.callCount(), signal ? 1 : 0);
    t.mock.timers.tick(10);
    shutdown.onStopping();
    assert.equal(exit.mock.callCount(), 0);
    t.mock.timers.tick(10);
    assert.deepEqual(exit.mock.calls.map(call => call.arguments), [[0]]);
    shutdown.finish();
    assert.equal(exit.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 1);
  });
});

test("the watchdog exits successfully even when shutdown has no other active handles", { timeout: 5_000 }, async t => {
  const daemonUrl = new URL("../daemon.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { attachDaemonShutdown } from ${JSON.stringify(daemonUrl)};
    const closed = new Promise(() => {});
    const shutdown = attachDaemonShutdown({ stop: () => closed }, { timeoutMs: 25 });
    shutdown.onStopping();
    await closed;
  `], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("daemon entry cleans up its socket and lock before exiting on SIGTERM", {
  skip: process.platform === "win32", timeout: 10_000,
}, async t => {
  const { home } = await sandbox(t), paths = await servicePaths(home);
  const entry = fileURLToPath(new URL("../daemon-entry.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry, "--hikoo-home", home], {
    stdio: "ignore", env: { ...process.env, HIKOO_HOME: home }, signal: t.signal, killSignal: "SIGKILL",
  });
  const exited = once(child, "exit");
  try {
    const client = await ThroneClient.connect({ home, role: "control", autoSpawn: false, waitForService: true, connectTimeoutMs: 5_000 });
    try { assert.equal((await client.request<{ pid: number }>("daemon.status")).pid, child.pid); }
    finally { client.close(); }
    assert.ok(child.kill("SIGTERM"));
    assert.deepEqual(await exited, [0, null]);
    for (const path of [paths.endpoint, paths.discovery, paths.hostToken, paths.lock]) {
      await assert.rejects(lstat(path), { code: "ENOENT" });
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});

test("daemon entry listens while the macOS login PATH probe is pending and reuses its result", {
  skip: process.platform !== "darwin", timeout: 12_000,
}, async t => {
  const { home, root } = await sandbox(t);
  const entry = fileURLToPath(new URL("../daemon-entry.mjs", import.meta.url));
  const preload = join(root, "login-shell.cjs"), bin = join(root, "Login Tools");
  await writeFile(preload, `
const childProcess = require("node:child_process");
const { strictEqual } = require("node:assert");
const execFile = childProcess.execFile;
let attempts = 0;
childProcess.execFile = (file, args, options, callback) => {
  if (args?.[0] !== "-ilc" || !args[1]?.includes("__HIKOO_LOGIN_PATH__")) {
    return execFile(file, args, options, callback);
  }
  strictEqual(options.timeout, 8_000);
  strictEqual(++attempts, 1);
  process.once("message", () => {
    const bin = ${JSON.stringify(bin)};
    callback(null, "__HIKOO_LOGIN_PATH__" + bin + "__HIKOO_LOGIN_PATH__", "");
    const check = setInterval(() => {
      if (!process.env.PATH.split(":").includes(bin)) return;
      clearInterval(check);
      process.send("login-path-merged");
    }, 10);
  });
  process.send("login-probe-started");
  return {};
};
require("node:module").syncBuiltinESMExports();
`);
  const child = spawn(process.execPath, ["--require", preload, entry, "--hikoo-home", home], {
    stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, SHELL: "/bin/zsh", HIKOO_HOME: home },
  });
  const exited = once(child, "exit");
  const nextMessage = () => Promise.race([
    once(child, "message", { signal: t.signal }).then(([message]) => message),
    exited.then(([code, signal]) => ({ code, signal })),
  ]);
  try {
    assert.equal(await nextMessage(), "login-probe-started");
    const client = await ThroneClient.connect({ home, role: "control", autoSpawn: false, waitForService: true, connectTimeoutMs: 5_000 });
    try {
      assert.equal((await client.request<{ pid: number }>("daemon.status")).pid, child.pid);
      const discovery = client.call("vortex.core", "harnesses.discover", { force: false });
      const merged = nextMessage();
      child.send("finish-login-probe");
      const [message] = await Promise.all([merged, discovery]);
      assert.equal(message, "login-path-merged");
    } finally { client.close(); }
    assert.ok(child.kill("SIGTERM"));
    assert.deepEqual(await exited, [0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});

test("the daemon lock wait detects release, exit, replacement and timeout", async t => {
  const f = await sandbox(t), { lock } = await servicePaths(f.home);
  const wait = (options?: { expectedPid?: number; expectedToken?: string }) =>
    waitForDaemonLockRelease(lock, { timeoutMs: 50, pollMs: 5, ...options });
  assert.equal(await wait(), true);

  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  await writeFile(lock, JSON.stringify({ pid: child.pid, token: "previous" }));
  assert.equal(await wait(), true);
  await writeFile(lock, JSON.stringify({ pid: process.pid, token: "current" }));
  assert.equal(await wait({ expectedToken: "previous", expectedPid: process.pid }), true);
  assert.equal(await wait({ expectedPid: child.pid }), true);
  assert.equal(await wait({ expectedToken: "current", expectedPid: process.pid }), false);
  assert.equal(await wait({ expectedToken: "", expectedPid: -1 }), false);
  await writeFile(lock, JSON.stringify({ pid: 0, token: "current" }));
  assert.equal(await wait({ expectedToken: "current", expectedPid: 0 }), false);
  await writeFile(lock, JSON.stringify({ pid: process.pid, token: "" }));
  assert.equal(await wait({ expectedToken: "current", expectedPid: process.pid }), false);

  const [released] = await Promise.all([
    waitForDaemonLockRelease(lock, { timeoutMs: 1_000, pollMs: 5 }),
    delay(25).then(() => rm(lock)),
  ]);
  assert.equal(released, true);
});

test("waiting for a managed daemon never creates the daemon lock", async t => {
  const { home } = await sandbox(t), { lock } = await servicePaths(home);
  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const open = fs.open;
  let created = false;
  const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (args[0] === lock) created = true;
    return file;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ThroneClient.connect({
      home, role: "shell", autoSpawn: false, waitForService: true, connectTimeoutMs: 150,
    }), { code: "UNAVAILABLE", details: { code: "DAEMON_START_FAILED", stage: "wait", sysCode: "ENOENT" } });
    assert.equal(created, false);
    await assert.rejects(lstat(lock), { code: "ENOENT" });
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("daemon auto-start distinguishes early exit from a readiness timeout", async t => {
  assert.equal(DEFAULT_CONNECT_TIMEOUT_MS, 40_000);
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const spawn = childProcess.spawn;
  for (const { name, program, staleDiscovery, connectTimeoutMs, details } of [
    {
      name: "reports a child exit on a fresh home", program: "process.exit(1)", connectTimeoutMs: 800,
      details: { stage: "exit", exitCode: 1, sysCode: "ENOENT" },
    },
    {
      name: "reports a child exit with stale discovery", program: "process.exit(1)", connectTimeoutMs: 800,
      staleDiscovery: true, details: { stage: "exit", exitCode: 1 },
    },
    {
      name: "times out while the child remains alive", program: "setInterval(() => {}, 1000)", connectTimeoutMs: 200,
      details: { stage: "wait", sysCode: "ENOENT" },
    },
  ]) {
    await t.test(name, { timeout: 2_000 }, async t => {
      const { home } = await sandbox(t);
      if (staleDiscovery) await writeFile((await servicePaths(home)).discovery, "{", { mode: 0o600 });
      let child: ReturnType<typeof spawn> | undefined;
      const spy = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
        child = spawn(args[0], ["-e", program], args[2]);
        return child;
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(ThroneClient.connect({ home, role: "shell", autoSpawn: true, connectTimeoutMs }), {
          code: "UNAVAILABLE", details: { code: "DAEMON_START_FAILED", ...details },
        });
      } finally {
        spy.mock.restore();
        syncBuiltinESMExports();
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
          child.ref();
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
      }
    });
  }
});

test("contending clients preserve a live startup lock and wait for its daemon", async t => {
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const expectedVersion = "0.1.0";
  for (const [name, version] of [
    ["connects to the compatible daemon once it listens", expectedVersion],
    ["preserves the error from a listening older daemon", "0.1.0-beta.1"],
  ]) {
    await t.test(name, { timeout: 4_000 }, async t => {
      const { home } = await sandbox(t), paths = await servicePaths(home);
      const oldLock = JSON.stringify({ pid: process.pid, token: "contender", startedAt: Date.now() - 20_000 });
      const child = new childProcess.ChildProcess();
      const yielded = once(child, "exit");
      const spy = t.mock.method(childProcess, "spawn", () => {
        writeFileSync(paths.lock, oldLock, { flag: "wx", mode: 0o600 });
        setImmediate(() => {
          child.emit("spawn");
          child.emit("exit", 0, null);
        });
        return child;
      });
      syncBuiltinESMExports();
      const options = { home, role: "cli", expectedVersion } as const;
      const connecting = ThroneClient.connect({ ...options, autoSpawn: true, connectTimeoutMs: 2_000 });
      void connecting.catch(() => {});
      try {
        await yielded;
        await assert.rejects(ThroneClient.connect({ ...options, autoSpawn: false, connectTimeoutMs: 150 }), {
          code: "UNAVAILABLE", details: { code: "DAEMON_START_FAILED", stage: "wait", sysCode: "ENOENT" },
        });
        assert.equal(await readFile(paths.lock, "utf8"), oldLock);

        const service = createServer(socket => {
          const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket }));
          peer.onRequest("auth", () => ({}));
          peer.onRequest("daemon.status", () => ({ version }));
        });
        await writeFile(paths.discovery, JSON.stringify({
          protocol: protocolMajor, version, endpoint: paths.endpoint, token: "ab".repeat(32),
        }), { mode: 0o600 });
        await once(service.listen(paths.endpoint), "listening");
        t.after(() => new Promise<void>(resolve => service.close(() => resolve())));
        if (version === expectedVersion) {
          const client = await connecting;
          assert.deepEqual(await client.request("daemon.status"), { version });
        } else {
          await assert.rejects(connecting, { code: "FAILED_PRECONDITION", details: { code: "PROTOCOL_INCOMPATIBLE" } });
        }
        assert.equal(await readFile(paths.lock, "utf8"), oldLock);
      } finally {
        spy.mock.restore();
        syncBuiltinESMExports();
        await connecting.then(client => client.close(), () => {});
      }
    });
  }
});

test("daemon discovery preserves a listening service with an incompatible or corrupt record", async (t) => {
  const root = await temporaryDirectory(t, "vc-"), home = join(root, "h");
  setTestEnv(t, "HIKOO_PRIVATE_HOME", join(root, "p"));
  const { discovery, endpoint } = await servicePaths(home);
  const service = createServer(socket => socket.end());
  await once(service.listen(endpoint), "listening");
  t.after(() => new Promise<void>(resolve => service.close(() => resolve())));
  for (const [contents, code, message] of [
    [JSON.stringify({ protocol: protocolMajor + 1 }), "PROTOCOL_INCOMPATIBLE", /一键重启后台服务并重试.*退出 Hikoo 与后台服务/],
    ['{"token":"fixture-private-token",', "DAEMON_DISCOVERY_INVALID", /本地运行文件已损坏/],
    ["null", "DAEMON_DISCOVERY_INVALID", /本地运行文件已损坏/],
  ] as const) {
    await writeFile(discovery, contents, { mode: 0o600 });
    await assert.rejects(ThroneClient.connect({ home, role: "shell", autoSpawn: true }), {
      code: "FAILED_PRECONDITION", details: { code }, message,
    });
    assert.equal(await readFile(discovery, "utf8"), contents);
  }
});

test("daemon reads the packaged desktop version before a stale environment version", async t => {
  const root = await temporaryDirectory(t, "daemon-version-");
  const desktop = join(root, "app.asar", "desktop"), manifest = join(desktop, "package.json");
  const runtime = ["node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "daemon-entry.js"];
  const env = { HIKOO_APP_VERSION: "0.1.2" };
  await mkdir(desktop, { recursive: true });
  await writeFile(manifest, JSON.stringify({ version: " 0.1.1 " }));
  for (const archive of ["app.asar", "app.asar.unpacked"]) {
    const entry = pathToFileURL(join(root, archive, ...runtime));
    assert.equal(await resolveDaemonVersion(entry, env), "0.1.1");
  }

  await writeFile(manifest, JSON.stringify({ version: "invalid" }));
  assert.equal(await resolveDaemonVersion(pathToFileURL(join(root, "app.asar.unpacked", ...runtime)), env), undefined);
});

test("daemon uses environment version for dev and missing packages, and honors explicit undefined", async t => {
  const f = await sandbox(t);
  setTestEnv(t, "HIKOO_APP_VERSION", " 0.1.2 ");
  const desktop = join(f.root, "desktop");
  await mkdir(desktop);
  await writeFile(join(desktop, "package.json"), JSON.stringify({ version: "0.1.1" }));
  const devEntry = pathToFileURL(join(f.root, "checkout", "packages", "ai-throne-runtime", "dist", "daemon-entry.js"));
  const runtime = ["node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "daemon-entry.js"];
  const deployedEntry = pathToFileURL(join(f.root, ...runtime));
  const missingPackage = pathToFileURL(join(f.root, "app.asar.unpacked", ...runtime));
  assert.equal(await resolveDaemonVersion(devEntry), "0.1.2");
  assert.equal(await resolveDaemonVersion(deployedEntry), "0.1.1");
  assert.equal(await resolveDaemonVersion(missingPackage), "0.1.2");
  assert.equal(await resolveDaemonVersion(devEntry, { HIKOO_APP_VERSION: "invalid" }), undefined);

  const { discovery } = await servicePaths(f.home);
  const discoveryVersion = async () => JSON.parse(await readFile(discovery, "utf8")).version;
  await f.start();
  assert.equal(await discoveryVersion(), "0.1.2");
  await f.start({ version: undefined });
  assert.equal(await discoveryVersion(), undefined);
});

test("desktop rejects an older or unversioned daemon and preserves a newer daemon", async t => {
  const f = await sandbox(t);
  setTestEnv(t, "HIKOO_APP_VERSION", "");
  const paths = await servicePaths(f.home);
  const options = { home: f.home, role: "shell", expectedVersion: "0.1.0", autoSpawn: false } as const;
  for (const [version, code] of [
    [undefined, "PROTOCOL_INCOMPATIBLE"],
    ["0.1.0-beta.1", "PROTOCOL_INCOMPATIBLE"],
    ["0.2.0", "DAEMON_VERSION_NEWER"],
  ] as const) {
    await f.start({ version, adapterPackages: [] });
    const discovery = await readFile(paths.discovery, "utf8");
    const lock = await readFile(paths.lock, "utf8");
    assert.equal(JSON.parse(discovery).version, version);
    const details = code === "DAEMON_VERSION_NEWER" ? { code, daemonVersion: version, expectedVersion: "0.1.0" } : { code };
    await assert.rejects(ThroneClient.connect(options), { details });
    await assert.rejects(ThroneClient.connect({ ...options, existingOnly: true }), { details });
    assert.equal(await readFile(paths.discovery, "utf8"), discovery);
    assert.equal(await readFile(paths.lock, "utf8"), lock);
    const cli = await f.connect("cli");
    try {
      const status = await cli.request<{ version?: string }>("daemon.status");
      assert.equal(status.version, version);
    } finally { cli.close(); }
  }
  // A newer major protocol still needs to report the version direction.
  const newer = JSON.parse(await readFile(paths.discovery, "utf8"));
  await writeFile(paths.discovery, JSON.stringify({ ...newer, protocol: protocolMajor + 1 }));
  await assert.rejects(ThroneClient.connect(options), {
    details: { code: "DAEMON_VERSION_NEWER", daemonVersion: "0.2.0", expectedVersion: "0.1.0" },
  });
  await f.start({ version: options.expectedVersion, adapterPackages: [] });
  const current = await ThroneClient.connect({ ...options, existingOnly: true });
  try {
    assert.equal((await current.request<{ version: string }>("daemon.status")).version, "0.1.0");
  } finally { current.close(); }
});

test("an existing daemon with a different private directory reports HOST_TOKEN_MISSING", async t => {
  const f = await sandbox(t);
  const paths = await servicePaths(f.home);
  await f.start({ version: "0.1.0", adapterPackages: [] });
  const lock = await readFile(paths.lock, "utf8");
  const otherPrivateHome = join(await realpath(f.root), "different private home");
  setTestEnv(t, "HIKOO_PRIVATE_HOME", otherPrivateHome);
  const options = { home: f.home, role: "shell", expectedVersion: "0.1.0" } as const;
  const missingToken = {
    code: "FAILED_PRECONDITION", details: { code: "HOST_TOKEN_MISSING", privateRoot: join(otherPrivateHome, paths.tag) },
    message: /HIKOO_PRIVATE_HOME.*XDG_STATE_HOME/,
  };
  await assert.rejects(ThroneClient.connect({ ...options, existingOnly: true }), missingToken);
  assert.equal(existsSync(otherPrivateHome), false);
  await assert.rejects(ThroneClient.connect(options), missingToken);
  assert.equal(await readFile(paths.lock, "utf8"), lock);
  assert.ok(await readFile(paths.hostToken, "utf8"));
});

test("an existing-only recheck leaves an absent home and a stopped daemon's lock untouched", async t => {
  const f = await sandbox(t);
  const options = { home: f.home, role: "shell", expectedVersion: "0.1.0", existingOnly: true } as const;
  await assert.rejects(ThroneClient.connect(options), { details: { code: "DAEMON_STOPPED" } });
  assert.equal(existsSync(f.home), false);
  const paths = await servicePaths(f.home);
  const discovery = JSON.stringify({ protocol: protocolMajor, version: "0.1.0-beta.1" });
  const lock = JSON.stringify({ pid: 99999999, token: "old-lock", startedAt: 1 });
  await writeFile(paths.discovery, discovery);
  await writeFile(paths.lock, lock);
  await assert.rejects(ThroneClient.connect(options), { details: { code: "DAEMON_STOPPED" } });
  assert.equal(await readFile(paths.discovery, "utf8"), discovery);
  assert.equal(await readFile(paths.lock, "utf8"), lock);
});

test("daemon auto-start replaces stale discovery records", async (t) => {
  const root = await temporaryDirectory(t, "vc-");
  setTestEnv(t, "HIKOO_PRIVATE_HOME", join(root, "p"));
  setTestEnv(t, "HIKOO_ADAPTER_PACKAGES", "");
  setTestEnv(t, "HIKOO_APP_VERSION", "0.1.0");
  for (const name of ["old", "bad", "missing-host-token"]) {
    const home = join(root, name);
    const { discovery, lock, endpoint } = await servicePaths(home);
    const contents = name === "bad" ? "{" : JSON.stringify({
      protocol: name === "old" ? protocolMajor - 1 : protocolMajor,
      version: "0.1.0", token: "aa".repeat(32), endpoint,
    });
    await writeFile(discovery, contents, { mode: 0o600 });
    const client = await ThroneClient.connect({ home, role: "control", autoSpawn: true });
    try {
      const status = await client.request<{ protocol: number; version: string }>("daemon.status");
      assert.equal(status.protocol, protocolMajor);
      assert.equal(status.version, "0.1.0");
    } finally {
      try {
        await client.request("daemon.shutdown");
        const deadline = Date.now() + 3_000;
        while (existsSync(lock) && Date.now() < deadline) await delay(20);
        assert.equal(existsSync(lock), false, "the auto-started daemon released its lock");
      } finally {
        client.close();
      }
    }
  }
});

test("catalog CRUD invalidates the core cache and reaches both shells and a plugin worker", { timeout: 8_000 }, async (t) => {
  let pending: string | undefined;
  t.after(() => { if (pending) t.diagnostic(`Catalog CRUD last stage: ${pending}`); });
  const f = await sandbox(t), observer = "hikoo.catalog-observer", id = "a2-catalog";
  await installFixtures(f.home, [{ id: observer, capability: "fixture.catalog", method: "read", activate: `ctx => {
    let event, ready;
    ctx.host.onEvent("opendata.changed", payload => {
      if (payload.id !== ${JSON.stringify(id)}) return;
      event = payload;
      ready?.();
    });
    return { methods: { read: async ({ kind }) => {
      if (kind) {
        while (event?.kind !== kind) await new Promise(resolve => { ready = resolve; });
        event = ready = undefined;
      }
      return ctx.host.callCapability("hikoo.core", "resources.list", {});
    } } };
  }` }]);
  await f.start();
  const control = await f.connect("control"), shell = await f.connect("shell"), secondShell = await f.connect("shell");
  const read = (kind?: string) => control.call(observer, "read", { kind }) as Promise<Catalog>;
  assert.deepEqual((await read()).resources, []);
  const changed = (connection: typeof shell, kind: string) => new Promise<void>(resolve => {
    const off = connection.onEvent((topic, payload, owner) => {
      const item = payload as { kind?: string; id?: string } | undefined;
      if (topic !== "opendata.changed" || owner !== undefined || item?.kind !== kind || item.id !== id) return;
      off();
      resolve();
    });
  });
  for (const [kind, data] of [
    ["workspace", { name: "Workspace", rootPath: f.root }],
    ["identity", { name: "Identity", harness: "local" }],
    ["harness", { id, targetId: "fake-cli", entryPath: process.execPath }],
    ["combination", { name: "Combination", items: [] }],
  ] as const) {
    for (const expected of ["created", "updated", undefined]) {
      const seen = [changed(shell, kind), changed(secondShell, kind)];
      if (expected) await writeResource(f.home, kind, id, { ...data, description: expected });
      else assert.equal(await removeResource(f.home, kind, id), true);
      pending = `${kind}/${expected ?? "removed"}: shell notifications`;
      await Promise.all(seen);
      pending = `${kind}/${expected ?? "removed"}: worker read`;
      const { resources } = await read(kind);
      pending = undefined;
      assert.deepEqual(resources.filter(resource => resource.id === id).map(resource => [resource.kind, resource.description]),
        expected ? [[kind, expected]] : []);
    }
  }
});

test("only the official Market can broadcast the catalog refresh without an owner", async t => {
  const f = await sandbox(t);
  const activate = 'ctx => ({ methods: { announce: ({ tip }) => ctx.host.emitEvent(' +
    JSON.stringify(MARKET_CATALOG_REFRESHED_EVENT) + ', { tip }) } })';
  await installFixtures(f.home, [
    { id: MARKET_PLUGIN_ID, capability: "market", privileges: ["market"], method: "announce", activate },
    { id: "market.catalog", capability: "fixture.market", method: "announce", activate },
  ]);
  await f.start();
  const control = await f.connect("control"), shell = await f.connect("shell");
  const events = [control, shell].map(client => {
    const received: unknown[] = [];
    client.onEvent((topic, payload, owner) => {
      if (topic === MARKET_CATALOG_REFRESHED_EVENT) received.push({ payload, owner });
    });
    return received;
  });
  await control.call("market.catalog", "announce", { tip: "reserved-topic" });
  await control.call(MARKET_PLUGIN_ID, "announce", { tip: "accepted-tip" });
  await Promise.all([control.request("daemon.status"), shell.request("daemon.status")]);
  for (const received of events) assert.deepEqual(received, [{ payload: { tip: "accepted-tip" }, owner: undefined }]);
});

test("secretary reply text reaches only the main shell from the authorized Writing plugin", { timeout: 10_000 }, async t => {
  const f = await sandbox(t);
  const topic = "hikoo.as-ai-has-written.secretary.replyCompleted";
  const written = "hikoo.as-ai-has-written", lookalike = written + ".secretary", observer = "hikoo.fixture-observer";
  const announce = 'ctx => ({ methods: { announce: text => ctx.host.emitEvent(' + JSON.stringify(topic) + ', text) } })';
  await installFixtures(f.home, [
    { id: written, capability: "groups", privileges: ["groups"], method: "announce", activate: announce },
    { id: lookalike, capability: "fixture.sender", method: "announce", activate: announce },
    { id: observer, capability: "fixture.observer", method: "seen", activate: [
      'ctx => { const events = [];',
      'ctx.host.onEvent(' + JSON.stringify(topic) + ', payload => events.push(payload));',
      'return { methods: { seen: () => events } }; }',
    ].join("\n") },
  ]);
  await f.start();
  const control = await f.connect("control"), shell = await f.connect("shell");
  const standalone = await f.connect("shell", undefined, true);
  const observe = (client: ThroneClient) => {
    const received: unknown[] = [];
    client.onEvent((event, payload, owner) => { if (event === topic) received.push({ payload, owner }); });
    return received;
  };
  const mainEvents = observe(shell), standaloneEvents = observe(standalone), controlEvents = observe(control);
  assert.deepEqual(await control.call(observer, "seen", {}), []);
  const payload = { secretaryId: "test", text: "Synthetic reply" };
  await control.call(lookalike, "announce", { ...payload, text: "Wrong sender" });
  await control.call(written, "announce", payload);
  await Promise.all([shell.request("daemon.status"), standalone.request("daemon.status")]);
  assert.deepEqual({
    main: mainEvents, standalone: standaloneEvents, control: controlEvents, worker: await control.call(observer, "seen", {}),
  }, {
    main: [{ payload, owner: "plugin:" + written }], standalone: [], control: [], worker: [],
  });
});

function officialEvent(client: ThroneClient, event: string) {
  return new Promise<boolean>(resolve => {
    const off = client.onEvent((topic, _payload, owner) => {
      if (topic !== event || owner !== undefined) return;
      off();
      resolve(client.isClosed);
    });
  });
}

test("closing a disconnected shell aborts its service wait", { timeout: 3_000 }, async t => {
  const f = await sandbox(t), daemon = await f.start(), shell = await f.connect("shell");
  await Promise.all([officialEvent(shell, "throne.disconnected"), daemon.stop()]);
  const rejected = assert.rejects(shell.request("daemon.status"), { code: "UNAVAILABLE", message: "Client closed." });
  shell.close();
  await rejected;
});

test("daemon replacement preserves reconnect scope and standalone shells survive official restarts", { timeout: 12_000 }, async (t) => {
  const f = await sandbox(t), groups = "hikoo.test-groups";
  await installFixtures(f.home, [
    { id: groups, capability: "groups", privileges: ["groups"], method: "triggerRestart",
      activate: 'ctx => ({ methods: { triggerRestart: () => ctx.host.callCapability("hikoo.core", "app.restart", {}) } })' },
    { id: "daemon", capability: "spoof", method: "emit",
      activate: 'ctx => ({ methods: { emit: ({ topic }) => { ctx.host.emitEvent(topic, {}); return { ok: true }; } } })' },
  ]);
  await f.start();
  const cli = await f.connect("cli", "agent-alpha");
  const control = await f.connect("control");
  const { materialsId } = await cli.call("vortex.core", "materials.prepare", { selections: [] }) as { materialsId: string };
  await assert.rejects(cli.request("daemon.shutdown"), { code: "FORBIDDEN" });
  await assert.rejects(cli.callCapability("hikoo.core", "app.restart", {}), { code: "FORBIDDEN" });
  await assert.rejects(control.callCapability("hikoo.core", "app.restart", {}), { code: "NOT_SUPPORTED" });
  const shell = await f.connect("shell");
  const reconnected = new Promise<unknown>(resolve =>
    shell.onEvent((topic, payload) => { if (topic === "throne.reconnected") resolve(payload); }));
  cli.close();
  const daemon = await f.start({}, 20);
  assert.deepEqual(await reconnected, {});
  assert.equal((await shell.request<{ pid: number }>("daemon.status")).pid, process.pid);
  const resumed = await f.connect("cli", "agent-alpha");
  const listed = await resumed.call("vortex.core", "materials.list", {}) as { materials: { materialsId: string }[] };
  assert.deepEqual(listed.materials.map(item => item.materialsId), [materialsId]);
  await resumed.call("vortex.core", "materials.release", { materialsId });

  const standalone = await f.connect("shell", undefined, true);
  let appQuits = 0;
  standalone.onEvent((topic, _payload, owner) => {
    if (topic === "daemon.quitting" && owner === undefined && standalone.isClosed) appQuits++;
  });
  const spoofedQuit = new Promise<string | undefined>(resolve =>
    standalone.onEvent((topic, _payload, owner) => { if (topic === "daemon.quitting") resolve(owner); }));
  await control.call("daemon", "emit", { topic: "daemon.quitting" });
  assert.equal(await spoofedQuit, "plugin:daemon");
  assert.equal(standalone.isClosed, false);
  assert.equal((await standalone.request<{ pid: number }>("daemon.status")).pid, process.pid);
  const restartingQuit = officialEvent(standalone, "daemon.quitting");
  const mainQuit = officialEvent(shell, "daemon.quitting");
  const rejoined = officialEvent(standalone, "throne.reconnected");
  shell.onEvent((topic, _payload, owner) => {
    if (topic === "daemon.restarting" && owner === undefined) void shell.request("daemon.shutdown").catch(() => {});
  });
  assert.deepEqual(await control.call(groups, "triggerRestart", {}), { restarting: true });
  await daemon.closed;
  assert.deepEqual(await Promise.all([restartingQuit, mainQuit]), [false, true]);
  assert.equal(appQuits, 0);
  const replacement = await f.start({}, 20);
  assert.equal(await rejoined, false);
  assert.equal((await standalone.request<{ pid: number }>("daemon.status")).pid, process.pid);

  const replacementControl = await f.connect("control");
  await replacementControl.call("daemon", "emit", { topic: "daemon.restarting" });
  const finalQuit = officialEvent(standalone, "daemon.quitting");
  await replacementControl.request("daemon.shutdown");
  assert.equal(await finalQuit, true);
  assert.equal(appQuits, 1);
  await assert.rejects(standalone.request("daemon.status"), { code: "UNAVAILABLE" });
  await replacement.closed;
});

test("app.restart broadcasts only with a main shell, and an unused grace expires", { timeout: 5_000 }, async t => {
  const f = await sandbox(t), onStopping = t.mock.fn();
  const daemon = await f.start({ onStopping });
  const control = await f.connect("control");
  const standalone = await ThroneClient.connect({ home: f.home, role: "shell", standalone: true, restartGraceMs: 60 });
  t.after(() => standalone.close());
  const restartEvents: string[] = [];
  standalone.onEvent((topic, _payload, owner) => {
    if (topic === "daemon.restarting" && owner === undefined) restartEvents.push(topic);
  });
  await assert.rejects(control.call("vortex.core", "app.restart", {}), { code: "NOT_SUPPORTED" });
  await control.request("daemon.status");
  assert.deepEqual(restartEvents, []);

  await f.connect("shell");
  const restarting = officialEvent(standalone, "daemon.restarting");
  await control.call("vortex.core", "app.restart", {});
  assert.equal(await restarting, false);
  await delay(90);
  const quit = officialEvent(standalone, "daemon.quitting");
  await control.request("daemon.shutdown");
  assert.equal(await quit, true);
  await daemon.closed;
  await daemon.stop();
  assert.equal(onStopping.mock.callCount(), 1);
});

test("standalone quits after failed restart and leaves daemon startup to the main shell", { timeout: 5_000 }, async t => {
  const f = await sandbox(t), daemon = await f.start(), grace = 500;
  await f.connect("shell");
  const control = await f.connect("control");
  const standalone = await ThroneClient.connect({
    home: f.home, role: "shell", standalone: true, autoSpawn: true, restartGraceMs: grace,
  });
  const quitStates: boolean[] = [];
  standalone.onEvent((topic, _payload, owner) => {
    if (topic === "daemon.quitting" && owner === undefined) quitStates.push(standalone.isClosed);
  });
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const spawn = childProcess.spawn;
  let daemonStarts = 0;
  const spy = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    const argv = args[1];
    if (Array.isArray(argv) && argv[0]?.endsWith("daemon-entry.mjs")) {
      daemonStarts++;
      throw new Error("Unexpected standalone daemon startup.");
    }
    return spawn(...args);
  });
  syncBuiltinESMExports();
  try {
    const restarting = officialEvent(standalone, "daemon.restarting");
    await control.call("vortex.core", "app.restart", {});
    assert.equal(await restarting, false);
    const quitting = officialEvent(standalone, "daemon.quitting");
    await control.request("daemon.shutdown");
    assert.equal(await quitting, false);
    await daemon.closed;
    await delay(grace);
    assert.equal(daemonStarts, 0);
    assert.deepEqual(quitStates, [false, true]);
    assert.equal(standalone.isClosed, true);
    await assert.rejects(standalone.request("daemon.status"), { code: "UNAVAILABLE", message: "Client closed." });
  } finally {
    standalone.close();
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("eager workers wait for adapters and native paths stay in their own adapter worker", async (t) => {
  const f = await sandbox(t), dataDir = join(f.root, "antigravity");
  setTestEnv(t, "ANTIGRAVITY_APP_DATA_DIR", dataDir);
  await installFixtures(f.home, [
    { id: "vortex.adapter.antigravity", capability: "harness.adapter", method: "adapter.info", kind: "harness-adapter",
      activate: `() => ({ methods: { async "adapter.info"() {
        if (process.env.ANTIGRAVITY_APP_DATA_DIR !== ${JSON.stringify(dataDir)}) throw Error("Missing adapter data directory");
        await new Promise(resolve => setTimeout(resolve, 100));
        return { targetId: "fake-eager", displayName: "Fake", kind: "cli",
          cliVersionRange: ">=0.1.0", loginSharing: "relogin", capabilities: { resume: false } };
      } } })` },
    { id: "hikoo.test-eager", capability: "eager.probe", method: "seen", activation: "eager",
      activate: `async ctx => {
        if (process.env.ANTIGRAVITY_APP_DATA_DIR) throw Error("Unexpected data directory");
        const adapters = await ctx.host.callCapability("harness.runtime", "harness.listAdapters", {});
        return { methods: { seen: () => adapters } };
      }` },
  ]);
  const pkg = join(f.root, "bundled"), targetId = "fake-bundled";
  const profile: HarnessSubscriptionProfile = {
    issuer: "https://issuer.example", baseUrl: "https://api.example/v1", protocols: ["openai-responses"],
    scopes: ["fixture.read"], requiredScopes: ["fixture.read"], dynamicClientId: "fixture",
    clientName: "Fixture", supportsQuota: false,
  };
  await writePluginFixture(pkg, { id: "vortex.adapter.fixture", name: "Bundled fixture", kind: "harness-adapter" }, `() => ({ methods: { "adapter.info": () => ({
    targetId: ${JSON.stringify(targetId)}, displayName: "Bundled fixture", kind: "cli",
    cliVersionRange: "1.x", loginSharing: "relogin", capabilities: { subscriptionOAuth: true },
    subscriptionProfile: ${JSON.stringify(profile)},
  }) } })`);
  await f.start({ adapterPackages: [pkg] });
  const adapters = await (await f.connect("control")).call("hikoo.test-eager", "seen", {}) as HarnessAdapterSummary[];
  assert.deepEqual(adapters.map(adapter => adapter.targetId).sort(), [targetId, "fake-eager"]);
  const bundled = adapters.find(adapter => adapter.targetId === targetId);
  assert.equal(bundled?.capabilities.subscriptionOAuth, true);
  assert.deepEqual(bundled?.subscriptionProfile, profile);
});

test("core manages Harness registrations and in-place MCP credentials within their caller scopes", async (t) => {
  const f = await sandbox(t), tooling = "hikoo.hand-of-ai", archive = "hikoo.echoes-of-ai", pathPlugin = "hikoo.path-of-ai";
  const marketPlugin = "hikoo.market";
  const library = "hikoo.library-of-ai", thirdPartyWorkspaces = "example.workspaces";
  const thirdParty = "example.tooling", groups = "hikoo.test-groups", thirdPartyGroups = "example.groups";
  const installation = { targetId: "fake-wave", displayName: "Fake Harness", kind: "cli", entryPath: process.execPath,
    version: "1.0.0", available: true };
  const fixtures: [string, string, OfficialPrivilege[]][] = [
    [tooling, "tooling", ["tooling", "harness"]], [archive, "sessions.archive", ["harness", "sessions-archive"]],
    [groups, "groups", ["groups", "avatar"]], [library, "workspaces", ["harness"]],
    [thirdParty, "tooling", ["tooling", "harness"]], [thirdPartyGroups, "groups", ["groups", "avatar"]],
    [thirdPartyWorkspaces, "workspaces", ["harness", "avatar"]], [pathPlugin, "identities", ["identity-auth", "harness"]],
    [marketPlugin, "market", ["market", "harness"]],
    ["vortex.test.evaluation", "evaluation", ["evaluation", "harness"]],
  ];
  const evalPlugin = "vortex.test.evaluation";
  await installFixtures(f.home, [
    ...fixtures.map(([id, capability, privileges]) => ({
      id, capability, privileges, ui: true, method: "core",
      activate: 'ctx => { const ev = []; ctx.host.onEvent("platform.account.changed", () => ev.push("auth")); return { methods: { core: p => p.method === "seen" ? ev : ctx.host.callCapability("hikoo.core", p.method, p.params) } }; }',
    })),
    { id: "vortex.adapter.wave", capability: "harness.adapter", method: "adapter.info", kind: "harness-adapter",
      activate: `() => ({ methods: { "adapter.info": () => ({ ...${JSON.stringify(installation)}, cliVersionRange: "1.x", loginSharing: "relogin", capabilities: { detect: true } }), "adapter.discover": () => [${JSON.stringify(installation)}] } })` },
  ]);
  await f.start({ openMarketBrowser: async () => {} });
  const control = await f.connect("control"), shell = await f.connect("shell");
  const core = (method: string, params = {}) => control.call("vortex.core", method, params);
  const backend = (id: string, method: string, params = {}) => control.call(id, "core", { method, params });
  const ui = (callerId: string, method: string, params = {}, windowKind: RpcWindowKind = "standalone") =>
    shell.call("vortex.core", method, params, { callerId, callerKind: "ui", expectedPluginVersion: "1.0.0", windowKind });
  assert.deepEqual(await backend(groups, "identities.list"), { identities: [], issues: [] });
  await assert.rejects(backend(thirdParty, "identities.list"), { code: "FORBIDDEN" });
  await assert.rejects(ui(groups, "identities.list"), { code: "FORBIDDEN" });
  assert.deepEqual((await ui(pathPlugin, "identities.catalog", {}, "embedded") as { identities: unknown[] }).identities, []);
  await assert.rejects(ui(thirdParty, "identities.catalog"), { code: "FORBIDDEN" });
  await assert.rejects(ui(thirdPartyWorkspaces, "identities.copy", { harness: "local", newId: "copy" }), { code: "FORBIDDEN" });
  await assert.rejects(ui(groups, "identities.catalog", {}, "embedded"), { code: "FORBIDDEN" });
  await assert.rejects(backend(groups, "identities.catalog"), { code: "FORBIDDEN" });
  for (const method of ["locations.openTerminal", "locations.openDesktop", "browsers.open"]) {
    await assert.rejects(ui(pathPlugin, method, { identity: 42 }, "embedded"), { code: "INVALID_ARGUMENT" });
    await assert.rejects(ui(library, method, { identity: 42 }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(ui(groups, method, { identity: 42 }, "embedded"), { code: "FORBIDDEN" });
  }
  const worktreeLocation = { identity: "daily", workspaceId: "p", worktree: { memberId: "m", repoId: "r" } };
  await assert.rejects(ui(pathPlugin, "locations.openTerminal", worktreeLocation, "embedded"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(shell.call("vortex.core", "terminal.list", {}, { callerId: "host", callerKind: "host", windowKind: "standalone" }), { code: "FORBIDDEN" });
  const avatar = "avatars.import", png = Buffer.from("89504e470d0a1a0a", "hex");
  const image = { dataBase64: png.toString("base64"), mimeType: "image/png" };
  const imported = await core(avatar, image) as { uri: string; bytes: number; mimeType: string };
  assert.match(imported.uri, /^avatar:\/\/[0-9a-f]{16}\.png$/);
  assert.deepEqual([imported.bytes, imported.mimeType], [png.length, "image/png"]);
  assert.deepEqual(await readFile(join(f.home, "avatars", imported.uri.slice("avatar://".length))), png);
  const filePath = join(f.root, "portrait.png");
  await writeFile(filePath, png);
  assert.deepEqual(await ui(groups, avatar, { filePath }), imported);
  assert.deepEqual(await backend(groups, avatar, image), imported);
  for (const invoke of [ui, backend])
    for (const id of [tooling, thirdPartyGroups])
      await assert.rejects(invoke(id, avatar, image), { code: "FORBIDDEN" });
  const cli = await f.connect("cli"), sock: Record<string, string[]> = { control: [], shell: [], cli: [] };
  await assert.rejects(cli.call("vortex.core", avatar, image), { code: "FORBIDDEN" });
  for (const [k, c] of [["control", control], ["shell", shell], ["cli", cli]] as const) c.onEvent((t, _p, o) => { if (t === "platform.account.changed") sock[k].push(String(o)); });
  await assert.rejects(backend(pathPlugin, "platform.account.status"), { code: "FORBIDDEN" });
  assert.equal((await backend(marketPlugin, "platform.account.status") as { state: string }).state, "logged-out");
  assert.equal((await backend(evalPlugin, "platform.account.status") as { state: string }).state, "logged-out");
  // S2: listPlugins exposes daemon-verified privileges (forged community privileges are stripped).
  const listed = await control.listPlugins();
  assert.deepEqual(listed.find(p => p.id === marketPlugin)?.privileges, ["market", "harness"]);
  assert.deepEqual(listed.find(p => p.id === evalPlugin)?.privileges, ["evaluation", "harness"]);
  assert.deepEqual(listed.find(p => p.id === thirdPartyGroups)?.privileges, []);
  // S1: privileged capability routing rejects forged community providers and resolves official ones.
  await assert.rejects(control.callCapability("groups", "core", { method: "seen" }, thirdPartyGroups), { code: "FORBIDDEN" });
  assert.deepEqual(await control.callCapability("groups", "core", { method: "seen" }), []);
  await core("platform.account.start"); await core("platform.account.cancel");
  await Promise.all([shell.request("daemon.status"), cli.call("vortex.core", "resources.list", {})]);
  const allowedAuthOwners = new Set(["plugin:" + marketPlugin, "plugin:" + evalPlugin]);
  assert.deepEqual([sock.control.length >= 4 && sock.control.every(o => allowedAuthOwners.has(o)), sock.shell.length >= 4 && sock.shell.every(o => allowedAuthOwners.has(o)), sock.cli,
    ((await backend(marketPlugin, "seen")) as string[]).length >= 2, ((await backend(evalPlugin, "seen")) as string[]).length >= 2, await backend(pathPlugin, "seen"), await backend(tooling, "seen"), await backend(thirdParty, "seen")], [true, true, [], true, true, [], [], []]);
  for (const invalid of [{ ...image, mimeType: "image/jpeg" }, { ...image, filePath }, { filePath: f.root },
    { ...image, dataBase64: Buffer.alloc(512 * 1024 + 1).toString("base64") }])
    await assert.rejects(core(avatar, invalid), { code: "INVALID_ARGUMENT" });

  const harnessId = "local", identity = { id: "daily", name: "Daily" };
  const registration = { id: harnessId, targetId: installation.targetId, entryPath: installation.entryPath, create: true };
  await core("harnesses.save", registration);
  await writeResource(f.home, "identity", identity.id, { specVersion: "1", name: identity.name, harness: harnessId });
  const damaged = { id: "damaged", name: "Damaged" }, identityRefs = new Set([identity, damaged]);
  await writeFile(join(f.home, "identities", damaged.id + ".json"), JSON.stringify({ specVersion: "1", ...damaged, harness: harnessId, tags: [1] }));
  const { harnesses: [pending], adapters } = await backend(tooling, "harnesses.list") as {
    harnesses: { approvalState: string; digest: string; usedBy: typeof identity[] }[]; adapters: HarnessAdapterSummary[];
  };
  assert.deepEqual([pending.approvalState, new Set(pending.usedBy), adapters[0].targetId], ["pending", identityRefs, installation.targetId]);
  const discovered = await ui(library, "harnesses.discover", { targetId: installation.targetId }) as { discovered: { registeredId: string }[] };
  assert.equal(discovered.discovered[0].registeredId, harnessId);
  const approval = { harnessId, digest: pending.digest };
  await assert.rejects(backend(tooling, "harness.confirm", approval), { code: "FORBIDDEN" });
  await assert.rejects(backend(tooling, "harnesses.save", { ...registration, confirm: true }), { code: "FORBIDDEN" });
  for (const invoke of [ui, backend])
    for (const id of [thirdParty, groups, thirdPartyWorkspaces])
      await assert.rejects(invoke(id, "harnesses.list"), { code: "FORBIDDEN" });
  assert.equal(await ui(pathPlugin, "harness.confirm", approval, "embedded"), true);
  assert.equal((await ui(pathPlugin, "harness.preview", { harnessId }, "embedded") as { approvalState: string }).approvalState, "granted");
  await ui(library, "harnesses.nativeAssets", { id: harnessId }, "embedded");
  assert.equal((await ui(archive, "harness.preview", { harnessId }) as { approvalState: string }).approvalState, "granted");
  const updated = join(f.root, "updated-entry");
  await writeFile(updated, "", { mode: 0o755 });
  assert.equal((await backend(tooling, "harnesses.save", { ...registration, entryPath: updated, create: false }) as {
    approvalState: string;
  }).approvalState, "changed");
  await assert.rejects(control.call("vortex.chase", "sessions.open", { harness: harnessId, cwd: f.root }), {
    code: "FAILED_PRECONDITION", details: { harnessId },
  });
  await assert.rejects(core("harness.confirm", approval), { code: "FAILED_PRECONDITION" });
  const saved = await ui(pathPlugin, "harnesses.save", {
    ...registration, entryPath: updated, confirm: true, create: false,
  }, "embedded") as { granted: boolean };
  assert.equal(saved.granted, true);
  const { affectedIdentities, ...removed } = await backend(tooling, "harnesses.remove", { id: harnessId }) as
    { removed: boolean; id: string; affectedIdentities: typeof identity[] };
  assert.deepEqual([removed, new Set(affectedIdentities)], [{ removed: true, id: harnessId }, identityRefs]);
  assert.equal((await core("harnesses.save", registration) as { approvalState: string }).approvalState, "pending");

  const mcpId = "local-tools", key = "TOKEN", path = `mcp/${mcpId}/${key}`;
  const server = `if (!process.env.TOKEN) process.exit(1);
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const q = JSON.parse(line);
      if (q.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: q.id,
        result: { protocolVersion: q.params.protocolVersion, capabilities: {}, serverInfo: { name: "local", version: "1" } } }));
    });`;
  await writeResource(f.home, "mcp", mcpId, { specVersion: "1", transport: "stdio", command: process.execPath,
    args: ["-e", server], env: { [key]: { $secret: path }, LITERAL: "ready" } });
  const address = { mcpId, key }, value = "isolated-fixture-secret";
  const manage = (method: string, params = {}) => backend(tooling, method, params);
  await assert.rejects(manage("mcp.secrets.read", address), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(await manage("mcp.secrets.set", { ...address, value }), { ...address, configured: true });
  assert.deepEqual(await core("mcp.secrets.read", address), { ...address, value });
  assert.deepEqual(await manage("mcp.secrets.status", { mcpId }), [{ key, configured: true }]);
  assert.deepEqual(await manage("secrets.status", { keys: [path] }), [{ key: path, configured: true }]);
  await assert.rejects(ui(tooling, "mcp.secrets.read", address), { code: "FORBIDDEN" });
  for (const method of ["mcp.secrets.status", "mcp.secrets.set", "mcp.secrets.read", "mcp.secrets.delete",
    "mcp.confirm", "mcp.check", "secrets.status"])
    await assert.rejects(backend(thirdParty, method, { ...address, value, keys: [path], harnessId }), { code: "FORBIDDEN" });
  await assert.rejects(manage("mcp.secrets.set", { mcpId, key: "LITERAL", value }), { code: "INVALID_ARGUMENT" });
  const target = { mcpId, harnessId };
  const { digest } = await manage("mcp.preview", target) as { digest: string };
  assert.equal(await manage("mcp.confirm", { ...target, digest }), true);
  assert.equal((await manage("mcp.check", target) as { status: string }).status, "ok");
  const { privateRoot } = await servicePaths(f.home);
  assert.ok(!(await readFile(join(privateRoot, "vault.json"), "utf8")).includes(value));

  await writeResource(f.home, "mcp", mcpId, { env: {} });
  await assert.rejects(manage("mcp.secrets.read", address), { code: "INVALID_ARGUMENT" });
  assert.equal(await manage("mcp.secrets.delete", address), true);
  assert.deepEqual(await manage("mcp.secrets.status", { mcpId, keys: [key] }), [{ key, configured: false }]);
});

test("the host and authorized Written callers can derive identities and read the derivation catalog", { timeout: 8_000 }, async t => {
  const f = await sandbox(t), written = "hikoo.as-ai-has-written", community = "example.groups";
  const identityAuth = "hikoo.path-of-ai", harness = "hikoo.library-of-ai";
  const callers: [string, OfficialPrivilege[]][] = [
    [written, ["groups"]], [identityAuth, ["identity-auth"]], [harness, ["harness"]],
    [community, ["groups", "identity-auth", "harness"]],
  ];
  await installFixtures(f.home, callers.map(([id, privileges]) => ({
    id, capability: "test.identity-policy", privileges, ui: true, method: "core",
    activate: 'ctx => ({ methods: { core: p => ctx.host.callCapability("hikoo.core", p.method, p.params) } })',
  })));
  await writeResource(f.home, "harness", "local", { id: "local", targetId: "fixture", entryPath: process.execPath });
  await writeResource(f.home, "identity", "source", { harness: "local", systemPrompt: "Private prompt", "x-hikoo-market": true });
  await f.start();
  const shell = await f.connect("shell"), control = await f.connect("control");
  const ui = (method: string, params = {}, callerId = written) =>
    shell.call("vortex.core", method, params, { callerId, callerKind: "ui", expectedPluginVersion: "1.0.0", windowKind: "embedded" });
  const backend = (id: string, method: string, params = {}) => control.call(id, "core", { method, params });
  const input = { source: { kind: "identity", identityId: "source" }, id: "derived", name: "New identity" };
  const writtenMethods = [
    ["identities.derive", { ...input, id: "from-plugin" }], ["identities.deriveCatalog", {}],
    ["harnesses.list", {}], ["harnesses.listModels", { harnessId: "local" }],
  ] as const;
  for (const [method, params] of writtenMethods) {
    assert.throws(() => assertCorePolicy(method, { callerKind: "plugin", callerId: written }, {
      isOfficial: () => true, hasPrivilege: () => false,
    }), { code: "FORBIDDEN" });
    await assert.rejects(backend(community, method, params), { code: "FORBIDDEN" });
    await backend(written, method, params);
  }
  await assert.rejects(backend(written, "identities.save"), { code: "FORBIDDEN" });
  for (const [method, params] of writtenMethods.slice(0, 2)) {
    for (const id of [identityAuth, harness]) await assert.rejects(backend(id, method, params), { code: "FORBIDDEN" });
    for (const id of [identityAuth, harness, community]) await assert.rejects(ui(method, params, id), { code: "FORBIDDEN" });
  }
  for (const id of [identityAuth, harness]) {
    assert.ok((await backend(id, "identities.catalog") as { identities: unknown[] }).identities.length);
  }
  const hostIdentity = await control.call("vortex.core", "identities.derive", { ...input, id: "from-host" }) as { id: string };
  assert.equal(hostIdentity.id, "from-host");
  const hostCatalog = await control.call("vortex.core", "identities.deriveCatalog", {}) as { sources: { id: string }[] };
  assert.ok(hostCatalog.sources.some(source => source.id === hostIdentity.id));
  const changed: unknown[] = [];
  shell.onEvent((topic, payload) => {
    if (topic === "opendata.changed" && (payload as { id?: string })?.id === input.id) changed.push(payload);
  });
  await assert.rejects(ui("identities.derive", { ...input, document: {} }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(ui("identities.save", {}), { code: "FORBIDDEN" });
  const identities = await ui("identities.catalog", {}) as { identities: { id: string }[] };
  assert.ok(identities.identities.some(identity => identity.id === "source"));
  await assert.rejects(ui("identities.catalog", {}, community), { code: "FORBIDDEN" });
  assert.deepEqual(await ui("locations.openTerminal", { cwd: f.root, validateOnly: true }), { cwd: await realpath(f.root) });
  await assert.rejects(ui("locations.openTerminal", { cwd: f.root }), { code: "FORBIDDEN" });
  const derived = await ui("identities.derive", input) as { id: string; name: string; ref: unknown };
  assert.deepEqual([derived.id, derived.name, derived.ref], ["derived", "New identity", { identity: "derived" }]);
  await assert.rejects(ui("identities.derive", { ...input, name: "Overwrite" }), {
    code: "ALREADY_EXISTS", details: { code: "ID_EXISTS" },
  });
  const catalog = await ui("identities.deriveCatalog");
  assert.doesNotMatch(JSON.stringify([derived, catalog]), /Private prompt|systemPrompt|document|entryPath|x-hikoo-market/);
  assert.equal(changed.length, 1);
  const file = JSON.parse(await readFile(join(f.home, "identities", "derived.json"), "utf8"));
  assert.deepEqual([file.name, file.systemPrompt, file["x-hikoo-market"]], ["New identity", "Private prompt", undefined]);
});
