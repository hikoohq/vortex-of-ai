import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  errorRef, MOBILE_DIRECT_PATH, REMOTE_ASSET_CHUNK_BYTES, supportsEmbeddedTerminal, type RemoteGatewayStatus,
  type TerminalAttachResult, type TerminalDataEvent,
} from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { decodeMobilePairingCode, generateMobileSigningKey } from "@hikoo-core/ai-tide-core";
import { PtyManager } from "../pty-manager.js";
import type { TerminalPeer } from "../pty-session.js";
import { RemoteAssetCache } from "../remote-asset-cache.js";
import { RemoteAssetStore } from "../remote-assets.js";
import { assertRemoteRuntimeAccess, RemoteNodeGateway, type RemoteNodeGatewayOptions } from "../remote-node-gateway.js";
import { RemoteThroneClient } from "../remote-throne-client.js";
import { TerminalService } from "../terminal-service.js";
import { temporaryDirectory, writePluginFixture } from "./daemon-fixture.js";

const secretDenied = { code: "FORBIDDEN", details: { code: "REMOTE_SECRET_REVEAL_DISABLED" } };
const pluginId = "hikoo.fixture";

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
  for (const method of ["remote.client.ensureKey", "remote.client.drainMutualNodes", "remote.pairing.prepareMutual", "remote.pairing.commitMutual"]) {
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
    requireCurrentTuiPermission: async () => assert.fail("Unexpected session permission check") },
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
