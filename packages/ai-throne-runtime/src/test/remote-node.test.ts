import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  errorRef, MOBILE_DIRECT_PATH, REMOTE_ASSET_CHUNK_BYTES, supportsEmbeddedTerminal, type RemoteGatewayStatus,
  type TerminalAttachResult, type TerminalDataEvent,
} from "@hikoo-core/ai-law-contracts";
import { writeResource, writeSessionIndex } from "@hikoo-core/ai-scroll-spec";
import { decodeMobilePairingCode, generateMobileSigningKey, mobileIdentityId, mobilePublicKey } from "@hikoo-core/ai-tide-core";
import { PtyManager } from "../pty-manager.js";
import type { TerminalPeer } from "../pty-session.js";
import { RemoteAssetCache } from "../remote-asset-cache.js";
import { RemoteAssetStore } from "../remote-assets.js";
import { assertRemoteRuntimeAccess, RemoteNodeGateway, type RemoteNodeGatewayOptions } from "../remote-node-gateway.js";
import { RemoteThroneClient } from "../remote-throne-client.js";
import { RemoteMemberHost } from "../remote-member-host.js";
import { RemoteNodePool } from "../remote-node-pool.js";
import { TerminalService } from "../terminal-service.js";
import { temporaryDirectory, writePluginFixture } from "./daemon-fixture.js";

const secretDenied = { code: "FORBIDDEN", details: { code: "REMOTE_SECRET_REVEAL_DISABLED" } };
const pluginId = "hikoo.fixture";
const workerId = "hk_host_" + "b".repeat(32);
const hubDevice = "hk_dev_" + "a".repeat(32);
const workerCaps = { os: process.platform, arch: process.arch, osRelease: "", platformTag: process.platform,
  toolTags: [], identities: [], harnesses: [] };
const workerContext = () => ({ workspaceId: "group", workspaceName: "Remote group", leaseId: randomUUID(), rules: "Team rules", repos: [],
  member: { id: "qa", name: "QA", role: "QA", identity: "worker-qa" } });

test("the node pool rejects its own pairing code before creating a client", async t => {
  const privateRoot = await temporaryDirectory(t, "Self pairing pool ");
  const hpub = mobilePublicKey(generateMobileSigningKey()), hid = mobileIdentityId("host", hpub);
  const code = "HIKOO1-" + Buffer.from(JSON.stringify({
    v: 1, hid, hpub, alias: "Local", pid: randomBytes(16).toString("hex"), tok: randomBytes(32).toString("base64url"),
    exp: Date.now() + 60_000, lan: [], vpn: [],
  })).toString("base64url");
  const options = { privateRoot, localHostId: async () => hid, local: async () => workerCaps, changed: t.mock.fn(), event() {},
    hostMcp: async () => ({}), warn() {} };
  const pool = await RemoteNodePool.open(options);
  t.after(() => pool.close());
  const pair = t.mock.method(RemoteThroneClient, "pair", async () => { throw Error("Unexpected pairing dial"); });
  await assert.rejects(pool.pair({ code }), { code: "INVALID_ARGUMENT", details: { code: "REMOTE_MUTUAL_SELF_PAIR" } });
  assert.equal(pair.mock.callCount(), 0);
  assert.equal(options.changed.mock.callCount(), 0);
  assert.deepEqual(await pool.list({ includeBindings: true }), { local: workerCaps, nodes: [], bindings: [], legacyImported: false });
  await assert.rejects(lstat(join(privateRoot, "remote-client-key.json")), { code: "ENOENT" });
  await assert.rejects(lstat(join(privateRoot, "remote-nodes.json")), { code: "ENOENT" });
});

test("the pool can list bindings without loading local capabilities", async t => {
  const privateRoot = await temporaryDirectory(t, "Bindings only pool ");
  const local = t.mock.fn(async () => workerCaps);
  const options = { privateRoot, localHostId: async () => workerId, local, changed() {}, event() {}, hostMcp: async () => ({}), warn() {} };
  const pool = await RemoteNodePool.open(options);
  t.after(() => pool.close());
  assert.deepEqual(await pool.list({ bindingsOnly: true }), { bindings: [], legacyImported: false });
  assert.equal(local.mock.callCount(), 0);
  assert.deepEqual(await pool.list({ includeBindings: true }), { local: workerCaps, nodes: [], bindings: [], legacyImported: false });
  assert.equal(local.mock.callCount(), 1);
});

test("remote pool writes are guarded as local node-pool operations", () => {
  for (const method of ["remote.nodes.upsert", "remote.nodes.importLegacy"]) {
    assert.throws(() => assertRemoteRuntimeAccess(true, method, {}), { code: "FORBIDDEN", message: /local node pool/i });
    assert.throws(() => assertRemoteRuntimeAccess(true, "throne.callCapability", {
      method: "secretary.delegate", params: { target: "core", method },
    }), { code: "FORBIDDEN", message: /local node pool/i });
  }
});

test("reconnect drains pending cleanup before a restored workspace can prepare while capabilities are delayed", async t => {
  const root = await realpath(await temporaryDirectory(t, "Pending remote cleanup "));
  const home = join(root, "Worker"), privateRoot = join(root, "Hub");
  await Promise.all([mkdir(home), mkdir(privateRoot)]);
  const worker = new RemoteMemberHost({ home, call: async () => [], reverse: async () => { throw Error("Unexpected reverse call"); },
    event() {}, revokeWorkspaceKeys: async () => {} });
  const context = workerContext();
  const seat = join(home, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), context.workspaceId, "seats", "qa");
  await worker.invoke(hubDevice, "remote.workspace.prepareContext", context);
  const pool = await RemoteNodePool.open({ privateRoot, localHostId: async () => "hk_host_" + "a".repeat(32), local: async () => workerCaps, changed() {}, event() {},
    hostMcp: async () => ({}), warn: (message, error) => assert.fail(message + " " + String(error)) });
  t.after(() => { pool.close(); worker.close(); });
  assert.deepEqual(await pool.cleanup({ hostId: workerId, workspaceId: context.workspaceId }), { pending: true });
  let releaseCapabilities!: (value: typeof workerCaps) => void;
  const capabilitiesGate = new Promise<typeof workerCaps>(resolve => { releaseCapabilities = resolve; });
  const requests: string[] = [];
  const client = { target: { status: "connected" }, close() {},
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push(method);
      if (method === "remote.node.capabilities") return capabilitiesGate;
      return worker.invoke(hubDevice, method, params);
    },
  } as unknown as RemoteThroneClient;
  pool["clients"].set(workerId, client);
  const updating = pool["update"](workerId, client);
  await assert.rejects(pool.request(workerId, "remote.member.call", {
    workspaceId: context.workspaceId, memberId: "qa", method: "harness.listSessions", params: {},
  }), { code: "NOT_FOUND" });
  await pool.request(workerId, "remote.workspace.prepareContext", { ...context, leaseId: randomUUID() });
  await writeFile(join(seat, "restored.txt"), "The new dispatch is active.");
  releaseCapabilities(workerCaps);
  await updating;
  assert.deepEqual(requests, ["remote.node.capabilities", "remote.workspace.cleanup", "remote.member.call", "remote.workspace.prepareContext"]);
  assert.equal(await readFile(join(seat, "restored.txt"), "utf8"), "The new dispatch is active.");
});

test("the Worker merges its own identity prompt and returns only the portable session lineage", async t => {
  const home = await realpath(await temporaryDirectory(t, "Worker identity "));
  const context = workerContext();
  await writeResource(home, "identity", "worker-qa", { name: "Worker QA", harness: "test-cli", systemPrompt: "Worker identity instructions." });
  const seat = join(home, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), context.workspaceId, "seats", "qa");
  let prompt: unknown;
  const worker = new RemoteMemberHost({ home, call: async (_plugin, method, params) => {
    if (method !== "sessions.openMember") return [];
    prompt = (params.extra as { systemPrompt?: string })?.systemPrompt;
    await writeSessionIndex(seat, "qa", { specVersion: "1", current: "second", records: [{ id: "second", identity: "worker-qa",
      harnessId: "test-cli", targetId: "test-cli", harnessDir: home, nativeSessionId: "new-native", createdAt: new Date().toISOString(),
      "x-vortex": { predecessorRecordId: "first", extra: { systemPrompt: prompt } } }] });
    return { id: "s", recordId: "second" };
  }, reverse: async () => { throw Error("Unexpected reverse call"); }, event() {}, revokeWorkspaceKeys: async () => {} });
  t.after(() => worker.close());
  await worker.invoke(hubDevice, "remote.workspace.prepareContext", context);
  const result = await worker.invoke(hubDevice, "remote.member.call", { workspaceId: "group", memberId: "qa",
    method: "sessions.openMember", params: { extra: { systemPrompt: "Team instructions." } } });
  assert.equal(prompt, "Worker identity instructions.\n\nTeam instructions.");
  assert.doesNotMatch(JSON.stringify(result), /instructions/);
  const { records } = result as { records: { records: Record<string, unknown>[] } };
  assert.deepEqual(records.records[0]["x-vortex"], { predecessorRecordId: "first" });
});

async function fixture(t: TestContext) {
  const root = await temporaryDirectory(t, "remote-node-");
  const home = join(root, "Open Data", "Hikoo Home");
  const privateRoot = join(root, "Application Support", "Hikoo");
  const UI = join(home, "public", "app");
  const plugin = join(home, "plugins", pluginId);
  const publicPlugin = join(plugin, "ui");
  const index = Buffer.from("<html><body>Remote shell</body></html>");
  const payload = randomBytes(3 * REMOTE_ASSET_CHUNK_BYTES);
  await mkdir(UI, { recursive: true });
  await mkdir(publicPlugin, { recursive: true });
  await mkdir(privateRoot, { recursive: true });
  await writeFile(join(UI, "index.html"), index);
  await writeFile(join(UI, "app.js"), payload);
  await writeFile(join(publicPlugin, "index.html"), index);
  const assets = new RemoteAssetStore({
    app: { baseDir: UI, entry: "index.html", version: "1" },
    plugin: () => ({ baseDir: plugin, entry: "ui/index.html", version: "1" }),
    avatarsDir: join(home, "avatars"),
  });
  const key = generateMobileSigningKey();
  const clientKey = generateMobileSigningKey();
  const open = (invoke: RemoteNodeGatewayOptions["invoke"] = async () => null, detachPeer?: RemoteNodeGatewayOptions["detachPeer"]) =>
    RemoteNodeGateway.open({ privateRoot, hikooHome: home, assets, signingKey: async () => key,
      clientSigningKey: async () => clientKey, invoke, detachPeer });
  return { root, home, privateRoot, UI, plugin, assets, open, index, payload };
}

test("remote private settings prefer the migrated file and keep the paired device", async t => {
  const f = await fixture(t);
  const legacy = { config: { enabled: false, hostAlias: "Previous node", listenHost: "127.0.0.1", privateNet: [] },
    devices: [{ deviceId: "hk_dev_" + "b".repeat(32), deviceName: "Previous client",
      deviceSigningPublicKey: "X".repeat(43), pairedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() }],
    push: {} };
  const legacyPath = join(f.privateRoot, "mobile-gateway.json");
  await writeFile(legacyPath, JSON.stringify(legacy), { mode: 0o600 });
  const gateway = await f.open();
  t.after(() => gateway.stop());
  assert.equal((await gateway.configGet()).allowSecretReveal, false);
  assert.deepEqual(gateway.listDevices(), legacy.devices);
  const target = join(f.privateRoot, "remote-gateway.json");
  assert.equal(JSON.parse(await readFile(target, "utf8")).config.allowSecretReveal, false);
  if (process.platform !== "win32") assert.equal((await lstat(target)).mode & 0o777, 0o600);
  await gateway.configUpdate({ hostAlias: "Current node", allowSecretReveal: true });
  const next = await f.open();
  t.after(() => next.stop());
  assert.equal((await next.configGet()).hostAlias, "Current node");
  assert.equal((await next.configGet()).allowSecretReveal, true);
  assert.deepEqual(JSON.parse(await readFile(legacyPath, "utf8")), legacy);
});

test("remote policy covers delegated plaintext reads and protects the node controls", () => {
  for (const method of ["secrets.readOwn", "mcp.secrets.read", "ui.mcp.secrets.read", "gateway.network.nodes.revealSecret",
    "gateway.readAuthorized", "harness.secret.reveal"]) {
    assert.throws(() => assertRemoteRuntimeAccess(false, "throne.call", { method }), secretDenied);
    assert.throws(() => assertRemoteRuntimeAccess(false, "throne.callCapability", { method }), secretDenied);
    assert.throws(() => assertRemoteRuntimeAccess(false, "throne.call", {
      method: "secretary.delegate", params: { method },
    }), secretDenied);
    assert.doesNotThrow(() => assertRemoteRuntimeAccess(true, "throne.call", { method }));
  }
  for (const patch of [{ allowSecretReveal: true }, { enabled: false }]) {
    assert.throws(() => assertRemoteRuntimeAccess(true, "remote.config.update", patch), { code: "FORBIDDEN" });
    assert.throws(() => assertRemoteRuntimeAccess(false, "throne.call", {
      method: "remote.config.update", params: patch,
    }), { code: "FORBIDDEN" });
  }
  assert.throws(() => assertRemoteRuntimeAccess(true, "preferences.update", { externalMcpEnabled: true }), { code: "FORBIDDEN" });
  assert.doesNotThrow(() => assertRemoteRuntimeAccess(false, "throne.call", { method: "mcp.secrets.status" }));
  for (const method of ["remote.client.ensureKey", "remote.client.drainMutualNodes", "remote.pairing.prepareMutual", "remote.pairing.commitMutual",
    "remote.nodes.upsert"]) {
    assert.throws(() => assertRemoteRuntimeAccess(true, method, {}), { code: "FORBIDDEN" });
    assert.throws(() => assertRemoteRuntimeAccess(true, "throne.callCapability", {
      method: "secretary.delegate", params: { target: "core", method },
    }), { code: "FORBIDDEN" });
  }
  assert.throws(() => assertRemoteRuntimeAccess(true, "throne.call", {
    method: "remote.pairing.create", params: { allowMutual: true },
  }), { code: "FORBIDDEN" });
});

test("an ordinary pairing has no mutual eligibility on its encrypted pair channel", { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const gateway = await f.open();
  t.after(() => gateway.stop());
  const port = process.env.HIKOO_TEST_GATEWAY_PORT;
  const status = await gateway.configUpdate({ enabled: true, listenHost: "127.0.0.1", ...(port && { port: Number(port) }) });
  await gateway.configUpdate({ privateNet: ["ws://127.0.0.1:" + status.port + MOBILE_DIRECT_PATH] });
  const { code } = await gateway.createPairing();
  assert.equal(Object.hasOwn(decodeMobilePairingCode(code) as object, "mutual"), false);
  const client = await RemoteThroneClient.pair(code, {
    identity: generateMobileSigningKey(), cacheRoot: join(f.root, "Remote Asset Cache"),
  });
  t.after(() => client.close());
  await assert.rejects(client.request("remote.pairing.mutualExchange"), error => {
    const denied = error as { code: "FORBIDDEN"; details: { code: string } };
    assert.equal(denied.code, "FORBIDDEN");
    assert.equal(denied.details.code, "REMOTE_MUTUAL_NOT_OFFERED");
    assert.equal(errorRef(denied), "MB-1110");
    return true;
  });
  assert.equal(client.target.status, "connected");
  assert.equal(gateway.listDevices().length, 1);
});

test("a borrowed run delays the 60s link upgrade until finish", async t => {
  const f = await fixture(t);
  const gateway = await f.open(async method => method);
  t.after(() => gateway.stop());
  const port = Number(process.env.HIKOO_TEST_GATEWAY_PORT);
  const listener = await gateway.configUpdate({ enabled: true, listenHost: "127.0.0.1", ...(port && { port }) });
  await gateway.configUpdate({ privateNet: [`ws://127.0.0.1:${listener.port}${MOBILE_DIRECT_PATH}`] });
  const client = await RemoteThroneClient.pair((await gateway.createPairing()).code, { identity: generateMobileSigningKey(), cacheRoot: f.root });
  t.after(() => client.close());
  const runId = randomUUID();
  const upgrade = t.mock.fn(async () => {});
  client["openLink"] = upgrade;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  client["scheduleUpgrade"]();
  await client.request("remote.env.prepare", { runId });
  t.mock.timers.tick(60_000);
  assert.equal(upgrade.mock.callCount(), 0);
  assert.equal(await client.request("remote.env.artifact", { runId }), "remote.env.artifact");
  await client.request("remote.env.finish", { runId });
  t.mock.timers.tick(60_000);
  assert.equal(upgrade.mock.callCount(), 1);
});

test("remote gateway retries a pending reverse MCP response after reconnect without invoking the tool twice", async t => {
  const f = await fixture(t);
  const gateway = await f.open(async method => method);
  t.after(() => gateway.stop());
  const port = process.env.HIKOO_TEST_GATEWAY_PORT;
  const listener = await gateway.configUpdate({ enabled: true, listenHost: "127.0.0.1", ...(port && { port: Number(port) }) });
  await gateway.configUpdate({ privateNet: [`ws://127.0.0.1:${listener.port}${MOBILE_DIRECT_PATH}`] });
  const { code } = await gateway.createPairing();
  let began!: () => void, complete!: () => void;
  const invoked = new Promise<void>(resolve => { began = resolve; });
  const pending = new Promise<void>(resolve => { complete = resolve; });
  let calls = 0;
  const client = await RemoteThroneClient.pair(code, {
    identity: generateMobileSigningKey(), cacheRoot: f.root,
    async onHostMcp(input) { calls++; began(); await pending; return input; },
  });
  t.after(() => client.close());
  const call = gateway.callPeer(client.profile.deviceId, "remote.hostMcp.invoke", { probe: "reverse" });
  await invoked;
  assert.equal(await client.request("remote.node.test"), "remote.node.test");
  const disconnected = new Promise<void>(resolve => client.onStateChanged(state => { if (state.status === "offline") resolve(); }));
  await gateway.configUpdate({ enabled: false });
  await disconnected;
  complete();
  await gateway.configUpdate({ enabled: true });
  await client.retry();
  assert.deepEqual(await call, { probe: "reverse" });
  assert.equal(calls, 1);
});

test("real asset roots with spaces reject traversal and external symlinks", async t => {
  const f = await fixture(t);
  const outside = join(f.home, "public", "outside.txt");
  await writeFile(outside, "outside");
  await symlink(outside, join(f.UI, "escape.txt"), "file");
  const manifest = await f.assets.manifest({ scope: "app" });
  assert.equal(manifest.files.some(file => file.path === "escape.txt"), false);
  for (const path of ["../outside.txt", "escape.txt"]) {
    await assert.rejects(f.assets.readChunk({ scope: "app", path, offset: 0 }), { code: "FORBIDDEN" });
  }
  const chunk = await f.assets.readChunk({ scope: "app", path: "app.js", mountKey: manifest.mountKey, offset: 0 });
  assert.equal(chunk.byteLength, REMOTE_ASSET_CHUNK_BYTES);
  assert.deepEqual(Buffer.from(chunk.dataB64, "base64"), f.payload.subarray(0, REMOTE_ASSET_CHUNK_BYTES));
});

test("remote asset cache verifies gzip and never publishes corrupted bytes", async t => {
  const f = await fixture(t);
  const manifest = await f.assets.manifest({ scope: "plugin", pluginId });
  const corrupt = join(f.root, "Corrupted Cache");
  const rejected = new RemoteAssetCache(corrupt, async request => {
    const reply = await f.assets.readChunk({ ...request, acceptEncoding: "identity" });
    const bytes = Buffer.from(reply.dataB64, "base64");
    bytes[0] ^= 1;
    return { ...reply, dataB64: bytes.toString("base64") };
  });
  await assert.rejects(rejected.plugin(pluginId, "ui", manifest), /SHA-256/);
  assert.deepEqual(await readdir(join(corrupt, "plugins", pluginId)), []);
  const cache = new RemoteAssetCache(join(f.root, "Verified Cache"), async request => {
    const reply = await f.assets.readChunk(request);
    assert.equal(reply.encoding, "gzip");
    return reply;
  });
  const dir = await cache.plugin(pluginId, "ui", manifest);
  assert.equal(await readFile(join(dir, ".complete"), "utf8"), manifest.mountKey);
  assert.deepEqual(await readFile(join(dir, "ui", "index.html")), f.index);
});

test("remote E2EE channel serves concurrent RPCs, enforces BUSY and revokes the bound device", { timeout: 25_000 }, async t => {
  const f = await fixture(t);
  const manifest = await writePluginFixture(f.plugin, { id: pluginId, ui: { entry: "ui/index.html", modes: ["embedded"] } }, "() => ({})");
  await writeFile(join(f.plugin, "ui", "payload.bin"), f.payload);
  const { mountKey, entryPath } = await f.assets.manifest({ scope: "plugin", pluginId });
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const gateway = await f.open(async (method, params) => {
    if (method === "test.slow") await slow;
    if (method === "test.document") return "X".repeat(2 * 1024 * 1024);
    if (method === "throne.pluginManifest") return { manifest, ui: { mountKey, entryPath } };
    return params;
  });
  t.after(() => gateway.stop());
  const port = process.env.HIKOO_TEST_GATEWAY_PORT;
  const listener = await gateway.configUpdate({ enabled: true, listenHost: "127.0.0.1", ...(port && { port: Number(port) }) });
  assert.ok(listener.port);
  const status = await gateway.configUpdate({ privateNet: [`ws://127.0.0.1:${listener.port}/hikoo/v1`] });
  const remoteOptions = { identity: generateMobileSigningKey(), cacheRoot: join(f.root, "Remote Asset Cache") };
  const { code } = await gateway.createPairing();
  const client = await RemoteThroneClient.pair(code, remoteOptions);
  t.after(() => client.close());
  assert.equal(client.target.hikooHome, f.home);
  assert.equal(client.target.hostId, status.hostId);
  await assert.rejects(client.call(pluginId, "secrets.readOwn", {}), secretDenied);
  await gateway.configUpdate({ allowSecretReveal: true });
  assert.equal(await client.call(pluginId, "secrets.readOwn", {}).then(result =>
    (result as { method?: string }).method), "secrets.readOwn");
  for (const patch of [{ allowSecretReveal: true }, { enabled: false }]) {
    await assert.rejects(client.request("remote.config.update", patch), { code: "FORBIDDEN" });
  }
  const reads = [0, 1, 2].map(i => client.request<{ dataB64: string }>("remote.assets.readChunk", {
    scope: "app", path: "app.js", offset: i * REMOTE_ASSET_CHUNK_BYTES,
  }));
  const calls = Array.from({ length: 34 }, (_, i) => client.request("test.echo", { i }));
  const [chunks, rows, document] = await Promise.all([
    Promise.all(reads), Promise.all(calls), client.request<string>("test.document"),
  ]);
  assert.deepEqual(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.dataB64, "base64"))), f.payload);
  assert.deepEqual(rows, Array.from({ length: 34 }, (_, i) => ({ i })));
  assert.equal(document.length, 2 * 1024 * 1024);
  assert.equal(client.target.status, "connected");

  const read = f.assets.readChunk.bind(f.assets);
  const corrupt = t.mock.method(f.assets, "readChunk", async (request: Parameters<typeof read>[0]) => {
    const chunk = await read(request);
    if (request.scope !== "plugin" || request.path !== "payload.bin" || request.offset !== 0) return chunk;
    const bytes = Buffer.from(chunk.dataB64, "base64");
    bytes[0] ^= 1;
    return { ...chunk, dataB64: bytes.toString("base64") };
  });
  await assert.rejects(client.getPluginDescriptor(pluginId), /SHA-256/);
  assert.deepEqual(await readdir(join(remoteOptions.cacheRoot, status.hostId, "plugins", pluginId)), []);
  corrupt.mock.restore();
  const descriptor = await client.getPluginDescriptor(pluginId);
  assert.ok(descriptor);
  assert.deepEqual(await readFile(join(descriptor.baseDir, "ui", "payload.bin")), f.payload);
  assert.equal(await readFile(join(descriptor.baseDir, ".complete"), "utf8"), mountKey);

  const pending = Promise.all(Array.from({ length: 64 }, (_, i) => client.request("test.slow", { i })));
  await assert.rejects(client.request("test.echo"), { code: "BUSY" });
  release();
  assert.equal((await pending).length, 64);
  assert.deepEqual(await client.request("test.echo", { afterBusy: true }), { afterBusy: true });

  const revoked = new EventTarget();
  const off = client.onStateChanged(snapshot => {
    if (snapshot.status === "revoked") revoked.dispatchEvent(new Event("revoked"));
  });
  t.after(off);
  const closed = once(revoked, "revoked", { signal: AbortSignal.timeout(2_000) });
  const start = performance.now();
  const profile = client.profile;
  assert.equal(await gateway.revokeDevice({ deviceId: profile.deviceId }), true);
  await closed;
  t.diagnostic(`Revocation propagated in ${Math.ceil(performance.now() - start)} ms`);
  assert.equal(client.target.errorCode, "MOBILE_DEVICE_REVOKED");
  await assert.rejects(RemoteThroneClient.connect(profile, remoteOptions), {
    code: "FORBIDDEN", details: { code: "MOBILE_DEVICE_REVOKED" },
  });
});

test("remote terminal output stays with its attachment and detaches on disconnect", {
  skip: !supportsEmbeddedTerminal(process.platform), timeout: 25_000,
}, async t => {
  const f = await fixture(t);
  const helper = join(f.root, "pipe-helper");
  await writeFile(helper, '#!/bin/sh\nshift 4\nexec "$@"\n', { mode: 0o700 });
  const pty = new PtyManager(helper);
  t.after(() => pty.disposeAll());
  const events = new EventTarget();
  const { "terminal.attach": attachTerminal } = new TerminalService({
    pty, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, { plan: async () => assert.fail("Unexpected session plan"),
    touchStandaloneRecord: async () => assert.fail(), requireCurrentTuiPermission: async () => assert.fail("Unexpected session permission check") },
  f.privateRoot, () => assert.fail("Unexpected adapter lookup"), () => true).methods();
  let attachedPeer: TerminalPeer | undefined;
  const gateway = await f.open(async (method, params, connectionId) => {
    assert.equal(method, "test.terminal.attach");
    const { terminalId } = params;
    assert.ok(typeof terminalId === "string");
    attachedPeer = { connectionId, webContentsId: 7 };
    return attachTerminal({ terminalId }, { callerKind: "host", callerId: "host", terminalPeer: attachedPeer });
  }, peer => {
    pty.detachPeer(peer);
    events.dispatchEvent(new Event("detached"));
  });
  t.after(() => gateway.stop());
  t.after(pty.onData((event, owner, peer) => gateway.observe("terminal.data", event, owner, peer)));

  const port = process.env.HIKOO_TEST_GATEWAY_PORT;
  const listener = await gateway.configUpdate({ enabled: true, listenHost: "127.0.0.1", ...(port && { port: Number(port) }) });
  await gateway.configUpdate({ privateNet: [`ws://127.0.0.1:${listener.port}${MOBILE_DIRECT_PATH}`] });
  const pair = async (name: string) => {
    const { code } = await gateway.createPairing();
    const client = await RemoteThroneClient.pair(code, { identity: generateMobileSigningKey(), cacheRoot: join(f.root, name) });
    t.after(() => client.close());
    return client;
  };
  const attached = await pair("attached"), observer = await pair("observer");
  const { terminalId } = await pty.open({ cwd: f.home, meta: { workbench: true }, command: process.execPath,
    args: ["-e", [
      'require("node:fs").createReadStream("", { fd: 3 }).once("end", () => process.exit(0)).resume();',
      'process.stdin.once("data", () => process.stdout.write("scoped-output"));',
      "process.stderr.end();",
    ].join("\n")] });
  const output: { event: TerminalDataEvent; view?: number }[] = [], unexpected: unknown[] = [];
  t.after(attached.onEvent((topic, payload, _owner, view) => {
    if (topic !== "terminal.data") return;
    output.push({ event: payload as TerminalDataEvent, view });
    if (output.map(({ event }) => event.data).join("") === "scoped-output") events.dispatchEvent(new Event("output"));
  }));
  t.after(observer.onEvent((topic, payload) => { if (topic === "terminal.data") unexpected.push(payload); }));
  const attachment = await attached.request<TerminalAttachResult>("test.terminal.attach", { terminalId });
  assert.ok(attachment.attachId);
  const received = once(events, "output", { signal: AbortSignal.timeout(8_000) });
  await Promise.all([pty.write(terminalId, "emit\n"), received]);
  await observer.request("remote.session.info");
  assert.deepEqual(unexpected, []);
  assert.ok(output.every(({ event, view }) => event.terminalId === terminalId && event.attachId === attachment.attachId && view === 7));

  assert.ok(attachedPeer);
  assert.equal(pty.ownsAttachment(terminalId, attachment.attachId, attachedPeer), true);
  const replacement = await attached.request<TerminalAttachResult>("test.terminal.attach", { terminalId });
  assert.ok(replacement.attachId && replacement.attachId !== attachment.attachId);
  assert.equal(pty.ownsAttachment(terminalId, attachment.attachId, attachedPeer), false,
    "reattaching the same remote view must retire its old attachment");
  const detached = once(events, "detached", { signal: AbortSignal.timeout(2_000) });
  attached.close();
  await detached;
  assert.equal(pty.ownsAttachment(terminalId, replacement.attachId, attachedPeer), false);
  await observer.request("remote.session.info");
});

test("headless CLI controls a real daemon on an isolated Hikoo home", { timeout: 45_000 }, async t => {
  const f = await fixture(t);
  const run = promisify(execFile);
  const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
  const runCli = (args: string[], input?: Record<string, unknown>) => run(process.execPath,
    [entry, "--hikoo-home", f.home, ...args], {
    env: { ...process.env, HIKOO_PRIVATE_HOME: f.privateRoot, HIKOO_SHELL_UI_DIR: f.UI },
    timeout: 12_000,
  });
  const cli = (...args: string[]) => runCli(args);
  await assert.rejects(cli("remote", "status"), /DAEMON_STOPPED/);
  const port = process.env.HIKOO_TEST_GATEWAY_PORT;
  let client: RemoteThroneClient | undefined;
  try {
    const enabled = await cli("remote", "enable", "--alias", "Headless node", "--listen", "127.0.0.1",
      ...(port ? ["--port", port] : []));
    const listener = JSON.parse(enabled.stdout) as RemoteGatewayStatus;
    assert.equal(listener.enabled, true);
    assert.ok(listener.port);
    await cli("remote", "enable", "--private-url", `ws://127.0.0.1:${listener.port}/hikoo/v1`);
    const { stdout: status } = await cli("remote", "status");
    assert.equal((JSON.parse(status) as RemoteGatewayStatus).hostAlias, "Headless node");
    const pair = await cli("remote", "pair", "--qr");
    assert.match(pair.stderr, /[█▀▄]/);
    const { code } = JSON.parse(pair.stdout) as { code: string };
    assert.match(code, /^HIKOO1-/);
    client = await RemoteThroneClient.pair(code, { identity: generateMobileSigningKey(), cacheRoot: join(f.root, "cache") });
    assert.equal((await client.request<{ activeSessions: number }>("activity.status")).activeSessions, 0);
    const mcpId = "remote-test-tools", key = "TOKEN", value = "synthetic-fixture-secret";
    const address = { mcpId, key };
    await writeResource(f.home, "mcp", mcpId, { specVersion: "1", transport: "stdio", command: process.execPath,
      args: [], env: { [key]: { $secret: `mcp/${mcpId}/${key}` } } });
    await client.call("vortex.core", "mcp.secrets.set", { ...address, value });
    await assert.rejects(client.call("vortex.core", "mcp.secrets.read", address), secretDenied);
    await cli("remote", "enable", "--allow-secret-reveal", "true");
    assert.deepEqual(await client.call("vortex.core", "mcp.secrets.read", address), { ...address, value });
    const list = JSON.parse((await cli("remote", "devices")).stdout) as { deviceId: string; activeTier?: string }[];
    assert.deepEqual(list.map(row => [row.deviceId, row.activeTier]), [[client.profile.deviceId, "private"]]);
    assert.equal(JSON.parse((await cli("remote", "revoke", client.profile.deviceId)).stdout), true);
    assert.deepEqual(JSON.parse((await cli("remote", "devices")).stdout), []);
    assert.equal(JSON.parse((await cli("remote", "pair-cancel")).stdout), true);
    const disabled = await cli("remote", "disable");
    assert.equal((JSON.parse(disabled.stdout) as RemoteGatewayStatus).enabled, false);
  } finally {
    client?.close();
    await cli("quit");
  }
});
