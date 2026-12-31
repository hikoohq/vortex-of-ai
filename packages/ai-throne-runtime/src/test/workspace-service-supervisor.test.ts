import * as assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DETAIL_CODES, isVortexError, type WorkspaceServiceSpec, type WorkspaceServicesChangedEvent } from "@hikoo-core/ai-law-contracts";
import { createWorkspace, readWorkspaceFile, removeResource, writeWorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { isProcessAlive, runProcess, spawnOwned, stopOwned } from "@hikoo-core/ai-tide-core";
import { isPortListening, PortRegistry } from "../port-registry.js";
import { WorkspaceServiceSupervisor } from "../workspace-service-supervisor.js";
import { setTestEnv } from "./daemon-fixture.js";

const workspaceId = "project", serviceId = "web";
const workspace = { workspaceId }, service = { workspaceId, serviceId };

async function fixture(t: TestContext, healthTimeoutMs?: number, slowStartMs?: number) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "services-")));
  const home = join(dir, "home"), root = join(dir, "workspace"), runtime = join(home, "runtime");
  const events: WorkspaceServicesChangedEvent[] = [], changed: Array<{ kind: string; id: string }> = [];
  const supervisor = new WorkspaceServiceSupervisor(home, runtime, {
    healthTimeoutMs, slowStartMs, emit: event => events.push(event), openDataChanged: event => changed.push(event),
  });
  t.after(async () => {
    try { await supervisor.dispose(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: "Project", rootPath: root, repos: [] });
  return { dir, home, root, runtime, supervisor, events, changed, rpc: supervisor.methods() };
}

async function localPort() {
  const listener = createServer();
  await once(listener.listen(0, "127.0.0.1"), "listening");
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return port;
}

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = performance.now() + 4_000;
  let value = await read();
  while (!matches(value) && performance.now() < deadline) {
    await delay(25);
    value = await read();
  }
  assert.ok(matches(value), "Expected state was not reached: " + JSON.stringify(value));
  return value;
}

function nodeService(script: string, spec: Partial<WorkspaceServiceSpec> = {}): WorkspaceServiceSpec {
  return { id: serviceId, name: "Web", command: [process.execPath, "-e", script], ...spec };
}

test("IPv6-only services stay alive through slow start and become ready with the localhost host header", { timeout: 8_000 }, async t => {
  const { root, rpc } = await fixture(t, 3_000, 80);
  const port = await localPort();
  const script = `
    const { existsSync } = require("node:fs");
    require("node:http").createServer((req, res) => {
      if (req.url === "/app") return res.end("reachable");
      const ready = req.url === "/health" && req.headers.host === "localhost:" + process.env.PORT && existsSync("ready");
      res.writeHead(ready ? 204 : 503).end();
    }).listen(Number(process.env.PORT), "::1");
  `;
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService(script, {
    healthPath: "/health", port: { preferred: port },
  })] });
  const initial = await rpc["workspace.services.start"]({ ...service, waitReadyMs: 10 });
  assert.equal(initial.service.status, "starting");
  const read = async () => (await rpc["workspace.services.list"](workspace)).services[0];
  const slow = await eventually(read, snapshot => "slowStart" in snapshot && snapshot.slowStart === true);
  assert.equal(slow.status, "starting");
  assert.equal(slow.pid, initial.lease.pid);
  assert.equal(isProcessAlive(slow.pid!), true);
  await writeFile(join(root, "ready"), "");
  const ready = await eventually(read, snapshot => snapshot.status === "ready");
  assert.equal(ready.pid, slow.pid);
  assert.equal("slowStart" in ready, false);
  assert.equal(ready.url, `http://[::1]:${port}`);
  assert.equal((await rpc["workspace.ports.list"](workspace)).leases[0]?.url, ready.url);
  assert.equal(await (await fetch(ready.url + "/app")).text(), "reachable");
  const logs = await rpc["workspace.services.logs"](service);
  assert.equal(logs.lines.filter(line => /starting slowly/.test(line.text)).length, 1);
});

test("TCP readiness publishes the IPv6 listener and preserves an explicit URL template", { timeout: 8_000 }, async t => {
  const { rpc } = await fixture(t);
  const port = await localPort();
  const script = `require("node:http").createServer((req, res) => res.end("ready")).listen(Number(process.env.PORT), "::1");`;
  for (const template of [undefined, "http://localhost:{port}/custom"]) {
    const spec = nodeService(script, { port: { preferred: port }, urlTemplate: template });
    await rpc["workspace.services.save"]({ ...workspace, services: [spec] });
    const started = await rpc["workspace.services.start"](service);
    const expected = template?.replace("{port}", String(port)) ?? `http://[::1]:${port}`;
    assert.equal(started.service.status, "ready");
    assert.equal(started.service.url, expected);
    assert.equal(started.lease.url, expected);
    if (!template) assert.equal(await (await fetch(started.lease.url)).text(), "ready");
    await rpc["workspace.services.stop"](service);
  }
});

test("external IPv6 registration uses the listening address and keeps explicit URLs", async t => {
  const { rpc } = await fixture(t);
  const listener = createServer(socket => socket.end());
  await once(listener.listen(0, "::1"), "listening");
  t.after(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const { port } = listener.address() as AddressInfo;
  const register = (url?: string) => rpc["workspace.ports.register"]({ ...service, port, protocol: "tcp", url });
  const initial = await register();
  assert.equal(initial.listening, true);
  assert.equal(initial.lease.url, `tcp://[::1]:${port}`);
  const explicit = `tcp://localhost:${port}`;
  assert.equal((await register(explicit)).lease.url, explicit);
  assert.equal((await register()).lease.url, explicit);
});

test("a slow service can be stopped while start is waiting and then retried with its configured hard deadline", { timeout: 8_000 }, async t => {
  const { rpc } = await fixture(t, 5_000, 75);
  const spec = nodeService("setInterval(() => {}, 1000)", { healthTimeoutMs: 1_200, port: { preferred: await localPort() } });
  await rpc["workspace.services.save"]({ ...workspace, services: [spec] });
  const opening = rpc["workspace.services.start"](service);
  void opening.catch(() => {});
  const read = async () => (await rpc["workspace.services.list"](workspace)).services[0];
  const slow = await eventually(read, snapshot => "slowStart" in snapshot && snapshot.slowStart === true);
  const stopped = await rpc["workspace.services.stop"](service);
  assert.equal(stopped.service?.status, "stopped");
  await assert.rejects(opening, { code: "FAILED_PRECONDITION" });
  assert.equal(isProcessAlive(slow.pid!), false);
  await assert.rejects(rpc["workspace.services.start"]({ ...service, waitReadyMs: 2_000 }), /health check timed out/);
  assert.equal((await read()).status, "error");
  assert.deepEqual((await rpc["workspace.ports.list"]({})).leases, []);
});

test("start is idempotent and a caller timeout leaves HTTP readiness running in the background", { timeout: 10_000 }, async t => {
  const { root, rpc, events } = await fixture(t);
  const port = await localPort(), cwd = join(root, "app");
  await mkdir(cwd);
  setTestEnv(t, "HIKOO_MEMBER_KEY_FILE", "unused-test-key");
  setTestEnv(t, "HIKOO_DAEMON_TOKEN", "unused-test-token");
  setTestEnv(t, "HIKOO_HOST_MCP_NAME", "unused-test-host");
  const script = String.raw`
    const { existsSync } = require("node:fs");
    const { createServer } = require("node:http");
    const env = process.env;
    console.log(JSON.stringify({ cwd: process.cwd(), owner: env.HIKOO_WORKSPACE_ID,
      service: env.HIKOO_SERVICE_ID, mode: env.APP_MODE, port: env.APP_PORT, token: env.HIKOO_DAEMON_TOKEN,
      keyFile: env.HIKOO_MEMBER_KEY_FILE, hostMcp: env.HIKOO_HOST_MCP_NAME }));
    console.error("server diagnostic");
    createServer((req, res) => {
      res.writeHead(req.url === "/health" && existsSync("ready") ? 302 : 503, { Location: "/unavailable" });
      res.end();
    }).listen(Number(env.APP_PORT), "127.0.0.1");
  `;
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService(script, {
    cwd: "app", env: { APP_PORT: "80", APP_MODE: "dev" }, port: { preferred: port, envVar: "APP_PORT" }, healthPath: "/health",
  })] });
  assert.deepEqual(await rpc["workspace.services.logs"](service), { ...service, lines: [], truncated: false, totalLines: 0 });
  const [first, second] = await Promise.all([
    rpc["workspace.services.start"]({ ...service, waitReadyMs: 10 }),
    rpc["workspace.services.start"]({ ...service, waitReadyMs: 0 }),
  ]);
  assert.equal(first.service.status, "starting");
  assert.equal(first.lease.port, port);
  assert.equal(first.lease.pid, second.lease.pid);
  if (process.platform !== "win32") assert.equal(first.lease.pgid, first.lease.pid);
  await eventually(() => isPortListening(port), Boolean);
  assert.equal((await rpc["workspace.services.list"](workspace)).services[0].status, "starting");
  const logs = await eventually(() => rpc["workspace.services.logs"](service), result => result.lines.some(line => line.stream === "stderr"));
  assert.deepEqual(JSON.parse(logs.lines.find(line => line.stream === "stdout")!.text),
    { cwd, owner: workspaceId, service: serviceId, mode: "dev", port: String(port) });
  assert.ok(logs.lines.some(line => line.text === "server diagnostic"));
  await writeFile(join(cwd, "ready"), "");
  await eventually(() => rpc["workspace.services.list"](workspace), result => result.services[0].status === "ready");
  assert.deepEqual(events.filter(event => event.reason !== "config-saved"), [
    { ...service, reason: "service-state" }, { ...service, reason: "service-state" },
  ]);
  const stopped = await rpc["workspace.services.stop"](service);
  assert.deepEqual([stopped.service?.status, stopped.stoppedServiceIds, stopped.releasedPorts], ["stopped", [serviceId], [port]]);
  assert.equal(isProcessAlive(first.lease.pid!), false);
  assert.deepEqual((await rpc["workspace.services.stop"](service)).releasedPorts, []);
  assert.ok((await rpc["workspace.services.logs"](service)).lines.some(line => line.text === "server diagnostic"));
});

test("config saves serialize, keep extensions, and stop a managed service before removing its declaration", { timeout: 10_000 }, async t => {
  const { root, rpc, changed } = await fixture(t);
  const port = await localPort();
  const script = 'require("node:net").createServer(s => s.end()).listen(Number(process.env.PORT), "127.0.0.1")';
  const declared = nodeService(script, { port: { preferred: port, protocol: "tcp", "x-engine": "net" }, "x-resource": true });
  const before = (await readWorkspaceFile(root))!;
  await writeWorkspaceFile(root, { ...before, "x-workspace": { enabled: true }, services: [declared],
    portRange: { start: port, end: port, "x-pool": "owned" } });
  const start = await rpc["workspace.services.start"](service);
  const updated = nodeService(script, { name: "Changed", port: { preferred: port, protocol: "tcp" } });
  await Promise.all([
    rpc["workspace.services.save"]({ ...workspace, services: [updated] }),
    rpc["workspace.services.save"]({ ...workspace, portRange: { start: port, end: port } }),
  ]);
  const file = (await readWorkspaceFile(root))!;
  assert.deepEqual(file["x-workspace"], { enabled: true });
  assert.deepEqual(file.portRange, { start: port, end: port, "x-pool": "owned" });
  assert.deepEqual(file.services, [{ ...updated, port: { ...updated.port, "x-engine": "net" }, "x-resource": true }]);
  const restarted = await rpc["workspace.services.restart"](service);
  assert.equal(restarted.service.spec.name, "Changed");
  assert.equal(restarted.service.status, "ready");
  assert.notEqual(restarted.lease.pid, start.lease.pid);
  assert.equal(isProcessAlive(start.lease.pid!), false);
  const removed = await rpc["workspace.services.save"]({ ...workspace, services: [], portRange: null });
  assert.deepEqual(removed.stoppedServiceIds, [serviceId]);
  assert.deepEqual(removed.services, []);
  assert.equal(isProcessAlive(restarted.lease.pid!), false);
  assert.deepEqual((await rpc["workspace.ports.list"]({})).leases, []);
  assert.equal((await readWorkspaceFile(root))?.portRange, undefined);
  assert.deepEqual(changed, Array.from({ length: 3 }, () => ({ kind: "workspace", id: workspaceId })));
});

test("spawn failure, early exit and health timeout release managed reservations with structured errors", { timeout: 8_000 }, async t => {
  const { root, dir, rpc } = await fixture(t, 800);
  const port = await localPort();
  const outside = join(dir, "outside");
  await mkdir(outside);
  await symlink(outside, join(root, "outside"), "junction");
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService("0", { cwd: "outside", port: { preferred: port } })] });
  await assert.rejects(rpc["workspace.services.start"](service), { code: "FORBIDDEN" });
  for (const [spec, lastError, exitCode, signal] of [
    [nodeService("0", { command: [join(root, "absent-command")] }), /absent-command/],
    [nodeService("process.exit(7)"), /code 7/, 7, null],
    [nodeService("setInterval(() => {}, 1000)"), /health check timed out/],
  ] as const) {
    await rpc["workspace.services.save"]({ ...workspace, services: [{ ...spec, port: { preferred: port } }] });
    await assert.rejects(rpc["workspace.services.start"](service), error => {
      assert.ok(isVortexError(error));
      assert.equal(error.code, "FAILED_PRECONDITION");
      assert.equal(error.details?.code, DETAIL_CODES.SERVICE_START_FAILED);
      assert.deepEqual([error.details?.workspaceId, error.details?.serviceId], [workspaceId, serviceId]);
      assert.deepEqual([error.details?.exitCode, error.details?.signal], [exitCode, signal]);
      assert.match(String(error.details?.lastError), lastError);
      return true;
    });
    assert.deepEqual((await rpc["workspace.ports.list"]({})).leases, []);
  }
  assert.equal((await rpc["workspace.services.list"](workspace)).services[0].status, "error");
  assert.ok((await rpc["workspace.services.logs"](service)).totalLines > 0);
  await rpc["workspace.services.stop"](workspace);
  const [cleared] = (await rpc["workspace.services.list"](workspace)).services;
  assert.equal(cleared.status, "stopped");
  assert.equal(cleared.lastError, undefined);
  assert.deepEqual((await rpc["workspace.services.logs"](service)).lines, []);
});

test("reusing a workspace ID at a different root isolates old snapshots and logs and reaps the owned process", { timeout: 10_000 }, async t => {
  const { dir, home, root, rpc } = await fixture(t);
  const port = await localPort();
  const spec = nodeService(`
    console.log(process.env.SERVICE_OUTPUT);
    require("node:net").createServer(socket => socket.end()).listen(Number(process.env.PORT), "127.0.0.1");
  `, { env: { SERVICE_OUTPUT: "old root" }, port: { preferred: port, protocol: "tcp" } });
  await rpc["workspace.services.save"]({ ...workspace, services: [spec] });
  const original = await rpc["workspace.services.start"](service);
  await eventually(() => rpc["workspace.services.logs"](service), result => result.lines.some(line => line.text === "old root"));

  // Rewriting the manifest must not rotate the identity of its containing workspace.
  await writeWorkspaceFile(root, { ...(await readWorkspaceFile(root))!, name: "Renamed" });
  assert.equal((await rpc["workspace.services.list"](workspace)).services[0].pid, original.lease.pid);

  const nextRoot = join(dir, "replacement-root");
  await removeResource(home, "workspace", workspaceId);
  await mkdir(nextRoot);
  await createWorkspace(home, { id: workspaceId, name: "Replacement", rootPath: nextRoot, repos: [] });
  const nextSpec = { ...spec, env: { SERVICE_OUTPUT: "new root" } };
  await writeWorkspaceFile(nextRoot, { ...(await readWorkspaceFile(nextRoot))!, services: [nextSpec] });
  assert.deepEqual((await rpc["workspace.services.list"](workspace)).services, [{ spec: nextSpec, status: "stopped" }]);
  assert.deepEqual((await rpc["workspace.services.logs"](service)).lines, []);

  const replacement = await rpc["workspace.services.start"](service);
  assert.equal(replacement.service.status, "ready");
  assert.equal(isProcessAlive(original.lease.pid!), false);
  assert.notEqual(replacement.lease.pid, original.lease.pid);
  const { lines } = await eventually(() => rpc["workspace.services.logs"](service), result => result.lines.some(line => line.text === "new root"));
  assert.equal(lines.some(line => line.text === "old root"), false);
});

test("start rechecks registration and declaration after reserving the port", { timeout: 8_000 }, async t => {
  for (const remove of ["registration", "declaration"] as const) {
    await t.test(remove, async sub => {
      const { home, root, rpc } = await fixture(sub);
      const port = await localPort();
      const spec = nodeService('require("node:fs").writeFileSync("spawned", "yes")', { port: { preferred: port } });
      await rpc["workspace.services.save"]({ ...workspace, services: [spec] });
      const allocate = PortRegistry.prototype.allocate;
      sub.mock.method(PortRegistry.prototype, "allocate", async function (this: PortRegistry, ...args: Parameters<PortRegistry["allocate"]>) {
        const allocated = await allocate.apply(this, args);
        if (remove === "registration") await removeResource(home, "workspace", workspaceId);
        else await writeWorkspaceFile(root, { ...(await readWorkspaceFile(root))!, services: [] });
        return allocated;
      });
      const details = remove === "registration" ? { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId }
        : { code: DETAIL_CODES.SERVICE_NOT_FOUND, ...service };
      await assert.rejects(rpc["workspace.services.start"]({ ...service, waitReadyMs: 0 }), { code: "NOT_FOUND", details });
      assert.deepEqual((await rpc["workspace.ports.list"]({})).leases, []);
      await assert.rejects(readFile(join(root, "spawned")), { code: "ENOENT" });
    });
  }
});

test("a recovered live managed lease blocks start, stop, and restart without disturbing its listener", { timeout: 8_000 }, async t => {
  const { runtime, rpc, supervisor } = await fixture(t);
  const registry = new PortRegistry(runtime);
  const { lease } = await registry.allocate({ ...service, preferred: await localPort(), protocol: "tcp" }, undefined, "managed");
  const server = createServer(socket => socket.end());
  await once(server.listen(lease.port, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await registry.bindManaged(service, process.pid);
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService("process.exit(9)")] });
  await supervisor.recover();

  const existing = await rpc["workspace.ports.list"](workspace);
  assert.deepEqual(existing.leases.map(({ port, pid, kind }) => [port, pid, kind]), [[lease.port, process.pid, "managed"]]);
  const error = { code: "FAILED_PRECONDITION", details: { code: DETAIL_CODES.SERVICE_MANAGED_PORT, ...service, port: lease.port } };
  for (const method of ["workspace.services.start", "workspace.services.restart", "workspace.services.stop"] as const)
    await assert.rejects(rpc[method](service), error);
  assert.deepEqual(await rpc["workspace.ports.list"](workspace), existing);
  assert.equal(await isPortListening(lease.port), true);
});

test("recovery reaps a real orphan on its persisted port while preserving an external process", { timeout: 12_000 }, async t => {
  const { home, root, runtime, rpc } = await fixture(t);
  let now = Date.now();
  const ports = new PortRegistry(runtime, { now: () => now });
  const port = await localPort();
  const script = 'require("node:http").createServer((_req, res) => res.end("fixture")).listen(+process.env.PORT, "127.0.0.1")';
  await ports.allocate({ ...service, preferred: port }, undefined, "managed");
  const startedAt = Date.now();
  const child = await spawnOwned(process.execPath, ["-e", script], { cwd: root, stdio: "ignore",
    env: { ...process.env, PORT: String(port) } });
  t.after(() => stopOwned(child).then(() => {}));
  now = Date.now();
  await ports.bindManaged(service, child.pid!, process.platform === "win32" ? undefined : child.pid);
  await eventually(() => isPortListening(port), Boolean);
  const externalPort = await localPort();
  await ports.register({ workspaceId, serviceId: "external", port: externalPort, pid: process.pid });
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService(script, { port: { preferred: port } })] });

  const ps = process.platform === "win32" ? undefined : await runProcess("/bin/ps", ["-p", String(child.pid), "-o", "pid="]);
  const managedProcessStartedAt = ps && ps.code !== 0 ? async (pid: number) => pid === child.pid ? startedAt : undefined : undefined;
  if (managedProcessStartedAt) t.diagnostic("OS process metadata is unavailable. Injected the real child's observed creation time.");
  const options = { managedProcessStartedAt };
  const fresh = new WorkspaceServiceSupervisor(home, runtime, options);
  try {
    await fresh.recover();
    assert.equal(isProcessAlive(child.pid!), false);
    assert.equal(await isPortListening(port), false);
    assert.deepEqual((await fresh.listPorts()).map(({ serviceId, pid }) => [serviceId, pid]), [["external", process.pid]]);
    const replacement = await fresh.methods()["workspace.services.start"](service);
    assert.equal(replacement.lease.port, port);
    assert.equal(await (await fetch(replacement.lease.url)).text(), "fixture");
  } finally { await fresh.dispose(); }
});

test("a service exit releases its port and preserves bounded stdout, stderr, and trailing log lines", { timeout: 8_000 }, async t => {
  const { root, rpc } = await fixture(t);
  const port = await localPort();
  const script = String.raw`
    const { createServer } = require("node:net");
    const { existsSync } = require("node:fs");
    const server = createServer(socket => socket.end());
    server.listen(Number(process.env.PORT), "127.0.0.1", () => {
      process.stdout.write(Array.from({ length: 318 }, (_, i) => "out-" + i).join("\n") + "\n");
      process.stdout.write("x".repeat(2400) + "\r\n");
      process.stderr.write("stderr without newline");
    });
    const poll = setInterval(() => {
      if (existsSync("exit-now")) { clearInterval(poll); server.close(); }
    }, 20);
  `;
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService(script, { port: { preferred: port, protocol: "tcp" } })] });
  const run = await rpc["workspace.services.start"](service);
  assert.equal(run.service.status, "ready");
  await eventually(() => rpc["workspace.services.logs"]({ ...service, tailLines: 300 }),
    result => result.lines.some(line => line.text === "x".repeat(2048)));
  await writeFile(join(root, "exit-now"), "");
  const exited = await eventually(() => rpc["workspace.services.list"](workspace), result => result.services[0].status === "exited");
  assert.deepEqual([exited.services[0].exitCode, exited.services[0].signal, exited.ports], [0, null, []]);
  const logs = await rpc["workspace.services.logs"]({ ...service, tailLines: 300 });
  assert.equal(logs.lines.length, 300);
  assert.equal(logs.truncated, true);
  assert.ok(logs.lines.every((line, index) => line.seq === logs.totalLines - 299 + index && Number.isFinite(Date.parse(line.ts))));
  assert.ok(logs.lines.some(line => line.stream === "stderr" && line.text === "stderr without newline"));
  assert.ok(logs.lines.some(line => line.stream === "stdout" && line.text === "x".repeat(2048)));
});

test("workspace stop after unregister reaps its owned group and leaves an external listener alive", { timeout: 12_000 }, async t => {
  const { root, home, rpc } = await fixture(t);
  const port = await localPort();
  const script = String.raw`
    const { createServer } = require("node:net");
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => writeFileSync("received-term", "SIGTERM"));
    createServer(socket => socket.end()).listen(Number(process.env.PORT), "127.0.0.1");
  `;
  const external = await spawnOwned(process.execPath, ["-e", `const server = require("node:net").createServer(s => s.end());
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));`], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => { await stopOwned(external); });
  const [chunk] = await once(external.stdout!, "data");
  const externalPort = Number(String(chunk).trim());
  await rpc["workspace.services.save"]({ ...workspace, services: [nodeService(script, { port: { preferred: port } })] });
  const run = await rpc["workspace.services.start"](service);
  const externalRef = { ...workspace, serviceId: "external" };
  assert.equal((await rpc["workspace.ports.register"]({ ...externalRef, port: externalPort, pid: external.pid })).listening, true);
  await removeResource(home, "workspace", workspaceId);
  await assert.rejects(rpc["workspace.services.list"](workspace), {
    code: "NOT_FOUND", details: { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId },
  });
  const stop = rpc["workspace.services.stop"]({ ...workspace, releaseAllPorts: true });
  if (process.platform !== "win32") {
    await eventually(() => readFile(join(root, "received-term"), "utf8").catch(() => ""), value => value === "SIGTERM");
    assert.equal(isProcessAlive(run.lease.pid!), true, "SIGTERM precedes forced termination");
  }
  const stopped = await stop;
  assert.deepEqual(stopped.stoppedServiceIds, [serviceId]);
  assert.deepEqual(stopped.releasedPorts, [port, externalPort]);
  assert.equal(isProcessAlive(run.lease.pid!), false);
  assert.equal(await isPortListening(externalPort), true);
  assert.equal(isProcessAlive(external.pid!), true);
  assert.deepEqual((await rpc["workspace.ports.release"]({ ...workspace, all: true })).released, []);
});

test("dispose reaps independently spawned descendants and drops only its managed leases", { timeout: 10_000 }, async t => {
  const { root, runtime, rpc, supervisor } = await fixture(t);
  const port = await localPort();
  const worker = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => { fs.writeFileSync("descendant-terminated", "yes"); process.exit(0); });
    require("node:net").createServer(s => s.end()).listen(Number(process.env.PORT), "127.0.0.1");
  `;
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(worker)}]);
    writeFileSync("descendant-pid", String(descendant.pid));
    process.on("SIGTERM", () => {});
    descendant.on("exit", () => process.exit(0));
  `;
  const spec = nodeService(script, { port: { preferred: port, protocol: "tcp" } });
  await rpc["workspace.services.save"]({ ...workspace, services: [spec] });
  const run = await rpc["workspace.services.start"](service);
  const pid = Number(await readFile(join(root, "descendant-pid"), "utf8"));
  await rpc["workspace.ports.allocate"]({ ...workspace, serviceId: "external", pid: process.pid });
  await supervisor.dispose();
  assert.equal(isProcessAlive(run.lease.pid!), false);
  assert.equal(isProcessAlive(pid), false);
  if (process.platform !== "win32") assert.equal(await readFile(join(root, "descendant-terminated"), "utf8"), "yes");
  const data = JSON.parse(await readFile(join(runtime, "ports.json"), "utf8"));
  assert.deepEqual(data.leases.map((lease: { serviceId: string }) => lease.serviceId), ["external"]);
  await assert.rejects(rpc["workspace.services.start"](service), { code: "UNAVAILABLE" });
});

test("W17-D4-02 changed launch settings require restarting the current process", async t => {
  const { rpc } = await fixture(t);
  const script = 'require("node:net").createServer(s => s.end()).listen(Number(process.env.PORT), "127.0.0.1")';
  const spec = nodeService(script, { port: { preferred: await localPort(), protocol: "tcp" } });
  const save = async (row: WorkspaceServiceSpec) => (await rpc["workspace.services.save"]({ ...workspace, services: [row] })).services[0];
  await save(spec);
  const { lease } = await rpc["workspace.services.start"](service);
  const changed = { ...spec, command: [process.execPath, "-e", script, "revised"] };
  const saved = await save(changed), listed = (await rpc["workspace.services.list"](workspace)).services[0];
  for (const row of [saved, listed, (await rpc["workspace.services.start"](service)).service])
    assert.deepEqual([row.pid, row.status, row.spec.command, row.restartRequired], [lease.pid, "ready", changed.command, true]);
  assert.equal((await save({ ...spec, name: "Renamed", autoStart: true })).restartRequired, undefined);
  await save(changed);
  const { service: restarted } = await rpc["workspace.services.restart"](service);
  assert.notEqual(restarted.pid, lease.pid);
  assert.equal(restarted.restartRequired, undefined);
});
