import * as assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { DETAIL_CODES, XRAY_VERSION, type ProxyNode } from "@hikoo-core/ai-law-contracts";
import { readUserTagsFile, validateNetworkRoutingConfig } from "@hikoo-core/ai-scroll-spec";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { openProxyConnection, probeProxyEndpoint } from "@hikoo-core/ai-tide-core/net";
import { NetworkService } from "../network-service.js";
import { downloadHttps } from "../public-download.js";
import { hostCallTimeoutMs } from "../turn-rpc.js";
import { UserTagsService } from "../user-tags-service.js";
import { SecretVault } from "../vault.js";
import { extractXrayBinary, verifyXrayDigest } from "../xray-kernel.js";
import { XrayManager } from "../xray-manager.js";
import { setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

const uuid = "00000000-0000-4000-8000-000000000001";

test("W16-M26 both kernel download RPCs wait for a slow install beyond 120 seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const input = new PassThrough(), output = new PassThrough();
  const client = new JsonRpcPeer(new LineTransport({ input, output }));
  const server = new JsonRpcPeer(new LineTransport({ input: output, output: input }));
  t.after(() => { client.close(); server.close(); });
  const outer = "gateway.network.kernel.install", inner = "network.kernel.install";
  const params = { mode: "download" };
  server.onRequest(outer, () => server.call(inner, params, hostCallTimeoutMs(inner, params)));
  client.onRequest(inner, () => new Promise(resolve => setTimeout(() => resolve({ installed: true }), 150_000)));
  const result = client.call(outer, {}, hostCallTimeoutMs(outer, {}));
  t.mock.timers.tick(150_000);
  assert.deepEqual(await result, { installed: true });
  assert.equal(hostCallTimeoutMs(inner, { mode: "local" }), 120_000);
});

const password = "demo-pass-placeholder";
const realityKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function fixture(t: TestContext, idleMs = 500) {
  const root = await temporaryDirectory(t, "hikoo-xray-");
  const home = join(root, "home"), privateRoot = join(root, "private");
  await mkdir(privateRoot, { mode: 0o700 });
  const vault = await SecretVault.open(privateRoot);
  const network = new NetworkService(home, vault, new UserTagsService(home, () => true, () => {}), () => {},
    { privateRoot, idleMs, discoverXray: async () => [] });
  t.after(() => network.dispose());
  return { root, home, privateRoot, vault, network, methods: network.methods() };
}

function proxyConnect(endpoint: string) {
  return new Promise<import("node:net").Socket>((resolve, reject) => {
    const req = request(endpoint, { method: "CONNECT", path: "target.example.com:443", agent: false });
    req.once("connect", (res, socket) => {
      if (res.statusCode === 200) resolve(socket);
      else { socket.destroy(); reject(new Error("Proxy returned " + res.statusCode)); }
    });
    req.once("error", reject);
    req.end();
  });
}

test("preview/commit stores selected secrets in the Vault and missing encrypted routes fail closed", async t => {
  const { home, methods, vault } = await fixture(t);
  const raw = [
    "vless://" + uuid + "@proxy.example.com:443?security=reality&flow=xtls-rprx-vision&sni=example.com&pbk=" + realityKey,
    "[2001:db8::1]:1080:demo:" + password,
  ].join("\n");
  const preview = methods["network.nodes.importParse"]({ raw });
  assert.doesNotMatch(JSON.stringify(preview), new RegExp(uuid + "|" + password));
  const items = preview.nodes.map(({ candidateId, fourPart }) => ({ candidateId, ...(fourPart ? { protocol: "socks5" } : {}) }));
  await assert.rejects(methods["network.nodes.importCommit"]({ importToken: preview.importToken, items: [items[0], { candidateId: "not-selected" }] }),
    { code: "INVALID_ARGUMENT" });
  assert.equal(vault.proxyNodeSecret(items[0].candidateId), undefined);

  const { config, importedIds: [nodeId, standardId] } = await methods["network.nodes.importCommit"]({ importToken: preview.importToken, items });
  assert.equal(config.nodes[1].protocol, "socks5h");
  assert.deepEqual(vault.proxyNodeSecret(nodeId), { uuid });
  assert.deepEqual(vault.proxyNodeAuth(standardId), { username: "demo", password });
  assert.doesNotMatch(await readFile(join(home, "network-routing.json"), "utf8"), new RegExp(uuid + "|" + password));
  const invalidOption = { ...config.nodes[0].xray, network: "ws" };
  assert.throws(() => validateNetworkRoutingConfig({ ...config, nodes: [{ ...config.nodes[0], xray: invalidOption }] }), /REALITY/);
  assert.throws(() => validateNetworkRoutingConfig({ ...config, nodes: [{ ...config.nodes[0], xray: {} }] }), /public hosts/);
  assert.throws(() => validateNetworkRoutingConfig({ ...config, nodes: [{ ...config.nodes[0], uuid }] }), /secret|credentials/i);
  await assert.rejects(methods["network.nodes.importCommit"]({ importToken: preview.importToken, items }),
    { details: { code: DETAIL_CODES.PROXY_IMPORT_TOKEN_EXPIRED } });
  const missing = { code: "UNAVAILABLE", details: { code: DETAIL_CODES.PROXY_KERNEL_MISSING } };
  await assert.rejects(methods["network.nodes.test"]({ nodeId }), missing);
  await assert.rejects(methods["network.egress.endpoint"]({ nodeId }), missing);
  await methods["network.routing.save"]({ config: { ...config, defaultNodeId: nodeId } });
  const route = await methods["network.egress.endpoint"]({});
  await assert.rejects(proxyConnect(route.url), /returned 503/);
  assert.equal((await methods["network.kernel.status"]()).state, "missing");
});

test("startup removes stale Xray config and ordinary downloads reject corrupt routing", async t => {
  const { home, privateRoot, network } = await fixture(t);
  await network.config();
  const runtime = join(privateRoot, "xray-runtime");
  await mkdir(runtime, { mode: 0o700 });
  await writeFile(join(runtime, "config.json"), "stale fixture", { mode: 0o600 });
  await network.recover();
  await assert.rejects(stat(runtime), { code: "ENOENT" });
  await writeFile(join(home, "network-routing.json"), "{");
  await assert.rejects(downloadHttps("https://download.example.com/archive", 1000, network.downloadProxy), SyntaxError);
});

test("an unsuccessful routing publication rolls the staged Vault batch back", async t => {
  const { home, methods, vault } = await fixture(t);
  const original = join(home, "network-routing.json");
  const baseline = await methods["network.routing.get"]();
  const preview = methods["network.nodes.importParse"]({ raw: "198.51.100.10:1080:demo:" + password });
  const candidateId = preview.nodes[0].candidateId;
  await assert.rejects(vault.commitProxyNodeSecrets(new Map([[candidateId, { password }]]), async () => {
    assert.deepEqual(vault.proxyNodeSecret(candidateId), { password });
    throw new Error("Fixture publication failed");
  }), /publication failed/);
  assert.equal(vault.proxyNodeSecret(candidateId), undefined);
  assert.equal(JSON.parse(await readFile(original, "utf8")).nodes.length, baseline.nodes.length);
});

test("saving routing publishes a validated credential batch and keeps it out of the routing file", async t => {
  const { home, methods, privateRoot } = await fixture(t);
  const save = methods["network.routing.save"];
  const node = { id: "web", name: "Web", protocol: "http", host: "proxy.example.com", port: 8080 };
  const config = { specVersion: "1", defaultNodeId: "direct", rules: [], nodes: [node,
    { ...node, id: "encrypted", protocol: "vless", port: 443, xray: { security: "tls" } }, { ...node, id: "removed" }] };
  const auth = { username: "example Proxy", password };
  const saved = await save({ ...config, nodeAuth: { web: auth, encrypted: { uuid }, removed: auth },
    nodeUserTags: { web: [" local ", "local"], direct: ["built-in"] } });
  assert.deepEqual(saved.nodes.map(({ hasAuth }) => hasAuth), [true, true, true]);
  const routingFile = join(home, "network-routing.json"), baseline = await readFile(routingFile, "utf8");
  assert.doesNotMatch(baseline, new RegExp(["nodeAuth", "nodeUserTags", auth.username, password, uuid].join("|")));
  assert.deepEqual(saved.nodeUserTags, { web: ["local"], direct: ["built-in"] });
  const reveal = (nodeId: string) => methods["network.nodes.revealSecret"]({ nodeId });
  const { nodeUserTags: _tags, ...routing } = saved;
  const next = { ...routing, nodes: saved.nodes.slice(0, 2) };
  for (const nodeAuth of [{ web: null, encrypted: { password } }, { web: null, removed: null }]) {
    await assert.rejects(save({ config: next, nodeAuth }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(await readFile(routingFile, "utf8"), baseline);
  assert.deepEqual(await reveal("web"), { nodeId: "web", hasAuth: true, ...auth, uuid: null });

  await assert.rejects(save({ config: next, nodeAuth: { web: null }, nodeUserTags: { removed: ["missing"] } }), { code: "INVALID_ARGUMENT" });
  await writeFile(routingFile, JSON.stringify({ ...routing, nodeAuth: { web: auth }, nodeUserTags: { web: ["stale"] }, listenPort: 12345 }));
  const edited = await save({ config: next, nodeAuth: { web: null } });
  assert.deepEqual(edited.nodes.map(({ hasAuth }) => hasAuth), [false, true]);
  assert.deepEqual(await methods["network.routing.get"](), edited);
  assert.doesNotMatch(await readFile(routingFile, "utf8"), /nodeAuth|nodeUserTags|listenPort/);
  const vault = await SecretVault.open(privateRoot);
  assert.deepEqual((await readUserTagsFile(home)).items, { "proxy-node:web": ["local"], "proxy-node:direct": ["built-in"] });
  assert.deepEqual([vault.proxyNodeSecret("web"), vault.proxyNodeSecret("encrypted"), vault.proxyNodeSecret("removed")],
    [undefined, { uuid }, undefined]);
  assert.deepEqual(await methods["network.nodes.setAuth"]({ nodeId: "web", ...auth }), { nodeId: "web", hasAuth: true });
  assert.deepEqual(await methods["network.nodes.clearAuth"]({ nodeId: "web" }), { nodeId: "web", hasAuth: false });
});

test("Windows Xray uses the Job helper and releases a failed start before retrying", async t => {
  const root = await temporaryDirectory(t, "hikoo-xray-job-");
  const runtime = join(root, "runtime"), binary = join(root, "xray.exe"), helper = join(root, "hikoo-pty-helper.exe");
  await writeFile(helper, "fixture");
  setTestEnv(t, "HIKOO_WIN_JOB_HELPER", helper);
  const manager = new XrayManager(join(root, "home"), runtime, () => ({ password }), async () => undefined);
  t.after(() => manager.dispose());
  t.mock.method(manager["kernel"], "find", async () => ({ path: binary, version: XRAY_VERSION, source: "custom" as const }));
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const spawnFixture = childProcess.spawn;
  const spawn = t.mock.method(childProcess, "spawn", (_file: string, _args: string[], options: SpawnOptions) =>
    spawnFixture(process.execPath, ["-e", "process.exit(7)"], options));
  syncBuiltinESMExports();
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  const node: ProxyNode = { id: "fixture", name: "Fixture", protocol: "trojan", host: "proxy.example.com", port: 443 };
  const config = join(runtime, "node-fixture.json");
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(manager.acquireNode(node, "route:fixture"),
        { details: { code: DETAIL_CODES.PROXY_KERNEL_START_FAILED } });
      assert.deepEqual(spawn.mock.calls[attempt].arguments.slice(0, 2),
        [helper, ["--job", String(process.pid), "--", binary, "run", "-config", config]]);
      await assert.rejects(stat(config), { code: "ENOENT" });
    }
    assert.equal(spawn.mock.callCount(), 2);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test("one headless kernel tracks live routes and removes private config after idle", {
  skip: process.platform === "win32" && "The fixture uses a POSIX executable script.",
}, async t => {
  const { root, home, privateRoot, vault, methods } = await fixture(t);
  const binary = join(root, "xray");
  await writeFile(binary, "#!" + process.execPath + "\n" + [
    'if (process.argv[2] === "version") { console.log("Xray ' + XRAY_VERSION.slice(1) + '"); process.exit(0); }',
    'const doc = JSON.parse(require("node:fs").readFileSync(process.argv[4]));',
    'if (doc.outbounds[1].settings.servers[0].password === "invalid-fixture-password") process.exit(1);',
    'for (const inbound of doc.inbounds) require("node:net").createServer(socket => {',
    '  let step = 0; socket.on("data", data => {',
    '    if (step === 0) socket.write(Buffer.from([5, 2]));',
    '    if (step === 1) socket.write(Buffer.from([1, 0]));',
    '    if (step === 2) socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));',
    '    step++;',
    '  });',
    '}).listen(inbound.port, inbound.listen);',
  ].join("\n"), { mode: 0o700 });
  const installed = await methods["network.kernel.install"]({ mode: "local", binaryPath: binary });
  assert.equal(installed.source, "custom");
  assert.equal(installed.state, "stopped");
  const { importToken, nodes } = methods["network.nodes.importParse"]({ raw: "trojan://" + password + "@proxy.example.com:443" });
  const { config, importedIds: [nodeId] } = await methods["network.nodes.importCommit"]({ importToken, items: nodes });
  await methods["network.routing.save"]({ config: { ...config, defaultNodeId: nodeId }, nodeUserTags: { [nodeId]: ["before"] } });
  const { url } = await methods["network.egress.endpoint"]({});
  assert.equal((await methods["network.kernel.status"]()).pid, null);

  const tunnel = await proxyConnect(url);
  try {
    const state = await methods["network.kernel.status"]();
    assert.equal(state.state, "running");
    assert.deepEqual(state.activeNodeIds, [nodeId]);
    const runtimeFile = join(privateRoot, "xray-runtime", "node-" + nodeId + ".json");
    assert.equal((await stat(runtimeFile)).mode & 0o777, 0o600);
    const built = JSON.parse(await readFile(runtimeFile, "utf8"));
    assert.equal(built.inbounds[0].listen, "127.0.0.1");
    assert.equal(built.inbounds[0].settings.auth, "password");
    assert.equal(built.outbounds[1].settings.servers[0].password, password);
    assert.equal(built.routing.rules[0].outboundTag, "out-" + nodeId);
    await delay(600);
    assert.equal((await methods["network.kernel.status"]()).pid, state.pid);

    const routingFile = join(home, "network-routing.json"), original = await readFile(routingFile, "utf8");
    await assert.rejects(methods["network.routing.save"]({ config: { ...config, defaultNodeId: nodeId, harnessLockdown: true },
      nodeAuth: { [nodeId]: { password: "invalid-fixture-password" } }, nodeUserTags: { [nodeId]: ["failed"] } }),
    { details: { code: DETAIL_CODES.PROXY_KERNEL_START_FAILED } });
    assert.equal(await readFile(routingFile, "utf8"), original);
    assert.deepEqual(vault.proxyNodeSecret(nodeId), { password });
    assert.deepEqual((await readUserTagsFile(home)).items["proxy-node:" + nodeId], ["before"]);
    assert.deepEqual(JSON.parse(await readFile(runtimeFile, "utf8")), built);
    (await proxyConnect(url)).destroy();
  } finally { tunnel.destroy(); }

  for (let tries = 0; tries < 30 && (await methods["network.kernel.status"]()).state !== "stopped"; tries++) await delay(60);
  assert.equal((await methods["network.kernel.status"]()).pid, null);
  await assert.rejects(stat(join(privateRoot, "xray-runtime")), { code: "ENOENT" });
  assert.equal((await methods["network.egress.endpoint"]({})).url, url);
  assert.equal((await methods["network.kernel.uninstall"]()).state, "missing");
  await stat(binary);
});

test("concurrent Xray probes do not restart an active node or interrupt its traffic", {
  skip: process.platform === "win32", timeout: 12_000,
}, async t => {
  const root = await temporaryDirectory(t, "hikoo-node-probes-");
  const binary = join(root, "xray");
  await writeFile(binary, "#!" + process.execPath + "\n" + `
    if (process.argv[2] === "version") { console.log("Xray ${XRAY_VERSION.slice(1)}"); process.exit(0); }
    const config = JSON.parse(require("node:fs").readFileSync(process.argv[4]));
    for (const { listen, port } of config.inbounds) require("node:net").createServer(socket => {
      let step = 0;
      socket.on("data", data => {
        if (step++ === 0) socket.write(Buffer.from([5, 2]));
        else if (step === 2) socket.write(Buffer.from([1, 0]));
        else if (step === 3) socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        else if (data.toString().startsWith("HEAD ")) setTimeout(() => {
          socket.end("HTTP/1.1 204 No Content\\r\\nConnection: close\\r\\n\\r\\n");
        }, 150);
        else socket.write(process.pid + ":" + data);
      });
    }).listen(port, listen);
  `, { mode: 0o700 });
  const runtime = join(root, "runtime");
  const manager = new XrayManager(join(root, "home"), runtime, () => ({ password }), async () => undefined);
  t.after(() => manager.dispose());
  await manager.install({ mode: "local", binaryPath: binary });
  const node = (id: string): ProxyNode => ({ id, name: id, protocol: "trojan", host: "proxy.example.com", port: 443 });
  const target = new URL("http://test.example.com/");
  const active = await manager.acquireNode(node("active"), "route:active", true);
  const { pid } = await manager.status();
  assert.ok(pid);
  const same = await manager.acquireNode(node("active"), "probe:active");
  assert.deepEqual(same.proxy, active.proxy);
  await same.release();
  const { socket } = await openProxyConnection(target, active.proxy, 1_000);
  t.after(() => socket.destroy());
  const send = async (data: string) => {
    assert.equal(socket.destroyed, false);
    const reply = once(socket, "data");
    socket.write(data);
    return String((await reply)[0]);
  };
  assert.equal(await send("before"), pid + ":before");
  let probeStarted!: () => void;
  const firstProbe = new Promise<void>(resolve => { probeStarted = resolve; });
  const probes = ["probe-b", "probe-c", "probe-d"].map(async id => {
    const lease = await manager.acquireNode(node(id), "probe:" + id);
    probeStarted();
    try { return await probeProxyEndpoint(lease.proxy, { targetUrl: target.href, timeoutMs: 2_000 }); }
    finally { await lease.release(); }
  });
  const measuring = Promise.all(probes);
  await Promise.race([firstProbe, measuring]);
  assert.equal(await send("during"), pid + ":during");
  const results = await measuring;
  assert.deepEqual(results.map(result => result.ok), [true, true, true]);
  const after = await manager.status();
  assert.equal(after.pid, pid);
  assert.deepEqual(after.activeNodeIds, ["active"]);
  assert.deepEqual(await readdir(runtime), ["node-active.json"]);
  assert.equal(await send("after"), pid + ":after");
  socket.destroy();
  active.finish();
  await active.release();
  assert.deepEqual((await manager.status()).activeNodeIds, []);
  await assert.rejects(stat(runtime), { code: "ENOENT" });
});

test("testing every node does not hold up a new connection", {
  skip: process.platform === "win32" && "The fixture uses a POSIX executable script.", timeout: 20_000,
}, async t => {
  const { root, methods } = await fixture(t);
  const binary = join(root, "xray"), log = join(root, "starts.log");
  await writeFile(log, "");
  await writeFile(binary, "#!" + process.execPath + "\n" + `
    if (process.argv[2] === "version") { console.log("Xray ${XRAY_VERSION.slice(1)}"); process.exit(0); }
    const fs = require("node:fs"), { inbounds: [{ tag, listen, port }] } = JSON.parse(fs.readFileSync(process.argv[4]));
    fs.appendFileSync(${JSON.stringify(log)}, tag + "\\n");
    require("node:net").createServer(socket => socket.on("data", () => socket.end())).listen(port, listen);
  `, { mode: 0o700 });
  await methods["network.kernel.install"]({ mode: "local", binaryPath: binary });
  const probed = Array.from({ length: 8 }, (_, index) => "probe-" + index), ids = ["route", ...probed];
  await methods["network.routing.save"]({
    specVersion: "1", defaultNodeId: "direct", rules: [],
    nodes: ids.map(id => ({ id, name: id, protocol: "trojan", host: "proxy.example.com", port: 443, xray: { security: "tls" } })),
    nodeAuth: Object.fromEntries(ids.map(id => [id, { password }])),
  });
  const starts = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);
  const probes = Promise.all(probed.map(nodeId => methods["network.nodes.test"]({ nodeId })));
  while (!(await starts()).length) await delay(5);
  await methods["network.egress.endpoint"]({ nodeId: "route" });
  assert.ok((await starts()).indexOf("in-route") <= 2, "The connection waited for the queued tests.");
  assert.deepEqual((await probes).map(({ ok }) => ok), probed.map(() => false));
  assert.equal(new Set(await starts()).size, ids.length);
});

test("Xray rollback replaces a queued idle expiry for the restored route only", {
  skip: process.platform === "win32" && "The fixture uses a POSIX executable script.", timeout: 10_000,
}, async t => {
  const root = await temporaryDirectory(t, "hikoo-xray-rollback-"), binary = join(root, "xray");
  await writeFile(binary, "#!" + process.execPath + "\n" + `
    if (process.argv[2] === "version") { console.log("Xray ${XRAY_VERSION.slice(1)}"); process.exit(0); }
    const config = JSON.parse(require("node:fs").readFileSync(process.argv[4]));
    const { listen, port } = config.inbounds[0];
    require("node:net").createServer(socket => socket.end()).listen(port, listen);
  `, { mode: 0o700 });
  const runtime = join(root, "runtime"), idleMs = 60_000;
  const manager = new XrayManager(join(root, "home"), runtime, () => ({ password }), async () => undefined, idleMs);
  t.after(() => manager.dispose());
  const expire: Array<() => void> = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, wait?: number, ...args: unknown[]) => {
    const timer = schedule(callback, wait, ...args);
    if (wait === idleMs) expire.push(() => { clearTimeout(timer); callback(...args); });
    return timer;
  });
  await manager.install({ mode: "local", binaryPath: binary });
  const node: ProxyNode = { id: "route", name: "Route", protocol: "trojan", host: "proxy.example.com", port: 443 };
  const sibling: ProxyNode = { ...node, id: "sibling", name: "Sibling" };
  const route = await manager.acquireNode(node, "route:route", true);
  await manager.acquireNode(sibling, "endpoint:sibling");
  assert.equal(expire.length, 1);
  const config = join(runtime, "node-route.json"), original = await readFile(config, "utf8");
  const rejected = Error("Fixture routing publication failed");
  await assert.rejects(manager.syncConfig({
    specVersion: "1", defaultNodeId: node.id, rules: [], nodes: [{ ...node, port: 444 }, sibling],
  }, async () => {
    route.finish();
    assert.equal(expire.length, 2);
    // The disconnected route's timeout fires while the rollback still owns the queue.
    expire[1]();
    throw rejected;
  }), error => error === rejected);

  await manager.releaseHolder("probe:queue-barrier");
  assert.deepEqual((await manager.status()).activeNodeIds.sort(), ["route", "sibling"]);
  assert.equal(await readFile(config, "utf8"), original);
  assert.equal(expire.length, 3);
  expire[0]();
  await manager.releaseHolder("probe:queue-barrier");
  assert.deepEqual((await manager.status()).activeNodeIds, ["route"]);
  expire[2]();
  await manager.releaseHolder("probe:queue-barrier");
  assert.deepEqual((await manager.status()).activeNodeIds, []);
  await assert.rejects(stat(runtime), { code: "ENOENT" });
});

test("the installer checks the SHA256 and extracts only the specified root binary with valid CRC", () => {
  const name = Buffer.from("xray"), data = Buffer.from("fixture executable");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50); central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + name.length + data.length, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  const digest = createHash("sha256").update(zip).digest();
  verifyXrayDigest(digest, digest.toString("hex"));
  assert.throws(() => verifyXrayDigest(digest, "0".repeat(64)), { details: { code: DETAIL_CODES.PROXY_KERNEL_SHA256_MISMATCH } });
  assert.deepEqual(extractXrayBinary(zip, "xray"), data);
  assert.throws(() => extractXrayBinary(zip, "xray.exe"), /ZIP/);
  zip[local.length + name.length] ^= 1;
  assert.throws(() => extractXrayBinary(zip, "xray"), /ZIP/);
});
