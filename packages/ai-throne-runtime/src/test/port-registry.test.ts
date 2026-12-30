import * as assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { DETAIL_CODES } from "@hikoo-core/ai-law-contracts";
import { canBindPort, isPortListening, PortRegistry } from "../port-registry.js";
import { temporaryDirectory } from "./daemon-fixture.js";

const ref = (workspaceId: string, serviceId = "web") => ({ workspaceId, serviceId });

test("port allocation is serialized across workspaces, reuses leases, and reports a full range", async t => {
  const dir = await temporaryDirectory(t, "ports-");
  const registry = new PortRegistry(dir, { canBind: async port => port !== 4099, isListening: async () => false });
  const range = { start: 4100, end: 4101 };
  const [a, b] = await Promise.all([
    registry.allocate({ ...ref("a"), preferred: 4099, urlTemplate: "https://localhost:{port}/app" }, range),
    registry.allocate({ ...ref("b"), preferred: 4100 }, range),
  ]);
  assert.deepEqual([a.lease.port, a.lease.url, a.fallbackFromPreferred], [4100, "https://localhost:4100/app", true]);
  assert.deepEqual([b.lease.port, b.fallbackFromPreferred], [4101, true]);
  const reused = await registry.allocate({ ...ref("a"), label: "Web" }, range);
  assert.deepEqual([reused.reused, reused.fallbackFromPreferred, reused.lease.port, reused.lease.label], [true, false, 4100, "Web"]);
  assert.equal(reused.lease.url, a.lease.url);
  assert.equal(reused.lease.allocatedAt, a.lease.allocatedAt);
  await assert.rejects(registry.allocate(ref("c"), range), {
    code: "CONFLICT", details: { code: DETAIL_CODES.PORT_RANGE_EXHAUSTED, workspaceId: "c", range },
  });
  const file = join(dir, "ports.json");
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 1);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  const reloaded = new PortRegistry(dir, { canBind: async () => true, isListening: async () => false });
  assert.deepEqual((await reloaded.list()).map(row => row.port), [4100, 4101]);
  const retry = await reloaded.allocate({ ...ref("a"), preferred: 4099 }, range);
  assert.deepEqual([retry.reused, retry.fallbackFromPreferred, retry.lease.port], [true, false, 4100]);
  assert.equal(retry.lease.allocatedAt, a.lease.allocatedAt);
  assert.equal(Object.hasOwn(retry.lease, "requestedPreferred"), false);
});

test("registration accepts an existing listener and suggests a bindable port for cross-workspace conflicts", async t => {
  const dir = await temporaryDirectory(t, "ports-"), listening = new Set([5200]);
  const ports = new PortRegistry(dir, {
    canBind: async port => port !== 5201, isListening: async port => listening.has(port), isAlive: pid => pid === 7,
  });
  const range = { start: 5200, end: 5202 };
  const input = { ...ref("a"), port: 5200, label: "Local web", pid: 7 };
  await assert.rejects(ports.register({ ...input, pid: 8 }), { code: "FAILED_PRECONDITION" });
  assert.equal((await ports.register(input, range)).listening, true);
  const repeat = await ports.register({ ...input, url: "https://localhost:5200/home" }, range);
  assert.equal(repeat.lease.url, "https://localhost:5200/home");
  await assert.rejects(ports.register({ ...ref("b"), port: 5200 }, range), {
    code: "CONFLICT", details: { code: DETAIL_CODES.PORT_CONFLICT, port: 5200,
      conflict: { ...ref("a"), kind: "external", label: "Local web" }, suggestedPort: 5202 },
  });
  await assert.rejects(ports.allocate({ ...ref("a"), preferred: 5202 }, range, "managed"), {
    code: "CONFLICT", details: { code: DETAIL_CODES.PORT_CONFLICT, port: 5200,
      conflict: { ...ref("a"), kind: "external", label: "Local web" }, suggestedPort: undefined },
  });
  assert.deepEqual(await ports.list(), [repeat.lease]);

  const managed = await ports.allocate({ ...ref("a", "api"), preferred: 5202 }, range, "managed");
  assert.equal(managed.lease.port, 5202);
  const protectedPort = (error: unknown) => {
    assert.equal((error as { code: string }).code, "FAILED_PRECONDITION");
    assert.equal((error as { details: { code: string } }).details.code, DETAIL_CODES.SERVICE_MANAGED_PORT);
    return true;
  };
  const managedRef = ref("a", "api");
  await assert.rejects(ports.allocate(managedRef, range), protectedPort);
  await assert.rejects(ports.register({ ...managedRef, port: 5202 }, range), protectedPort);
  await assert.rejects(ports.release(managedRef), protectedPort);
  assert.deepEqual((await ports.release({ workspaceId: "a", all: true })).released.map(lease => lease.port), [5200]);
  assert.ok(listening.has(5200));
  assert.deepEqual((await ports.list()).map(lease => lease.port), [5202]);
  assert.deepEqual((await ports.releaseManaged(managedRef)).map(lease => lease.port), [5202]);
});

test("port collection distinguishes reservations, live PIDs, and listeners lost since registration", async t => {
  const dir = await temporaryDirectory(t, "ports-");
  const listening = new Set([5401, 5403, 5404, 5406]), live = new Set([11, 12, 13, 14]);
  let now = Date.now();
  const options = { now: () => now, unboundGraceMs: 100,
    canBind: async () => true, isListening: async (port: number) => listening.has(port), isAlive: (pid: number) => live.has(pid) };
  const registry = new PortRegistry(dir, options);
  await registry.register({ ...ref("a", "pid"), port: 5400, pid: 11 });
  await registry.register({ ...ref("a", "listening"), port: 5401 });
  await registry.allocate({ ...ref("a", "waiting"), preferred: 5402 });
  await registry.allocate({ ...ref("a", "became-listening"), preferred: 5403 });
  for (const [serviceId, port, pid] of [["owned-live", 5404, 12], ["owned-unbound", 5405, 14], ["owned-dead", 5406, 13]] as const) {
    const key = ref("a", serviceId);
    await registry.allocate({ ...key, preferred: port }, undefined, "managed");
    await registry.bindManaged(key, pid, pid);
  }
  await registry.allocate({ ...ref("a", "owned-spawning"), preferred: 5407 }, undefined, "managed");
  assert.ok((await registry.list()).some(lease => lease.port === 5402), "unbound external reservations have a grace period");

  listening.delete(5401);
  listening.delete(5403);
  live.delete(11);
  live.delete(13);
  assert.deepEqual((await registry.list()).map(lease => lease.port), [5402, 5404, 5405, 5406, 5407]);
  now += 101;
  assert.deepEqual((await registry.list()).map(lease => lease.port), [5404, 5405, 5406, 5407]);
  // A fresh daemon keeps a recorded managed port only while its PID and listener remain live.
  const reloaded = new PortRegistry(dir, options);
  await reloaded.gc();
  assert.deepEqual((await reloaded.list()).map(lease => lease.port), [5404]);
  assert.deepEqual((await reloaded.release({ workspaceId: "a", all: true })).released, []);
});

test("a malformed registry is rebuilt atomically and isolates separate runtime directories", async t => {
  const dir = await temporaryDirectory(t, "ports-"), file = join(dir, "ports.json"), warnings: string[] = [];
  for (const contents of ["{", JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), leases: [{ port: 4000 }] })]) {
    await writeFile(file, contents);
    const registry = new PortRegistry(dir, { warn: warning => warnings.push(warning) });
    await registry.gc();
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).leases, []);
  }
  assert.equal(warnings.length, 2);
  const options = { canBind: async () => true, isListening: async () => false };
  await new PortRegistry(dir, options).allocate(ref("a"));
  assert.deepEqual(await new PortRegistry(join(dir, "other-home"), options).list(), []);
});

test("a live PID registered before IPv6 startup discovers and retains the listening host", async t => {
  const dir = await temporaryDirectory(t, "ports-");
  const registry = new PortRegistry(dir);
  const { lease: { port } } = await registry.allocate(ref("late"));
  await registry.register({ ...ref("late"), port, pid: process.pid });
  const server = createServer(socket => socket.end()).listen(port, "::1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const url = `http://[::1]:${port}`;
  assert.equal((await registry.list())[0].url, url);
  const reloaded = new PortRegistry(dir, { isListening: async () => assert.fail("already confirmed") });
  assert.equal((await reloaded.list())[0].url, url);
});

test("real loopback listeners prevent allocation on both address families", async t => {
  for (const host of ["127.0.0.1", "::1"]) {
    const server = createServer(socket => socket.end());
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
    } catch (error) {
      if (host === "::1" && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        t.diagnostic("IPv6 loopback is unavailable on this host.");
        continue;
      }
      throw error;
    }
    try {
      const { port } = server.address() as AddressInfo;
      assert.equal(await canBindPort(port), false);
      assert.equal(await isPortListening(port), true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test("a real TCP probe ends gracefully while a peer sends data without a socket error handler", { timeout: 5_000 }, async () => {
  let peer: Socket | undefined;
  let complete!: (result: { ended: boolean; hadError: boolean }) => void;
  const closed = new Promise<{ ended: boolean; hadError: boolean }>(resolve => { complete = resolve; });
  const server = createServer(socket => {
    peer = socket;
    let ended = false;
    socket.once("end", () => { ended = true; });
    socket.once("close", hadError => complete({ ended, hadError }));
    socket.resume();
    socket.end(Buffer.alloc(256 * 1024, 0x61));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    assert.equal(await isPortListening((server.address() as AddressInfo).port), true);
    assert.deepEqual(await closed, { ended: true, hadError: false });
  } finally {
    peer?.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
