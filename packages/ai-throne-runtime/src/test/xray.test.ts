import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { DETAIL_CODES, XRAY_VERSION } from "@hikoo-core/ai-law-contracts";
import { validateNetworkRoutingConfig } from "@hikoo-core/ai-scroll-spec";
import { NetworkService } from "../network-service.js";
import { downloadHttps } from "../public-download.js";
import { SecretVault } from "../vault.js";
import { extractXrayBinary, verifyXrayDigest } from "../xray-kernel.js";
import { temporaryDirectory } from "./daemon-fixture.js";

const uuid = "00000000-0000-4000-8000-000000000001";
const password = "demo-pass-placeholder";
const realityKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function fixture(t: TestContext, idleMs = 500) {
  const root = await temporaryDirectory(t, "hikoo-xray-");
  const home = join(root, "home"), privateRoot = join(root, "private");
  await mkdir(privateRoot, { mode: 0o700 });
  const vault = await SecretVault.open(privateRoot);
  const network = new NetworkService(home, vault, () => {}, { privateRoot, idleMs, discoverXray: async () => [] });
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
  assert.equal(config.nodes[1].protocol, "socks5");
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

test("one headless kernel tracks live routes and removes private config after idle", {
  skip: process.platform === "win32" && "The fixture uses a POSIX executable script.",
}, async t => {
  const { root, privateRoot, methods } = await fixture(t);
  const binary = join(root, "xray");
  await writeFile(binary, "#!" + process.execPath + "\n" + [
    'if (process.argv[2] === "version") { console.log("Xray ' + XRAY_VERSION.slice(1) + '"); process.exit(0); }',
    'const doc = JSON.parse(require("node:fs").readFileSync(process.argv[4]));',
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
  await methods["network.routing.save"]({ config: { ...config, defaultNodeId: nodeId } });
  const { url } = await methods["network.egress.endpoint"]({});
  assert.equal((await methods["network.kernel.status"]()).pid, null);

  const tunnel = await proxyConnect(url);
  try {
    const state = await methods["network.kernel.status"]();
    assert.equal(state.state, "running");
    assert.deepEqual(state.activeNodeIds, [nodeId]);
    const runtimeFile = join(privateRoot, "xray-runtime", "config.json");
    assert.equal((await stat(runtimeFile)).mode & 0o777, 0o600);
    const built = JSON.parse(await readFile(runtimeFile, "utf8"));
    assert.equal(built.inbounds[0].listen, "127.0.0.1");
    assert.equal(built.inbounds[0].settings.auth, "password");
    assert.equal(built.outbounds[1].settings.servers[0].password, password);
    assert.equal(built.routing.rules[0].outboundTag, "out-" + nodeId);
    await delay(600);
    assert.equal((await methods["network.kernel.status"]()).pid, state.pid);
  } finally { tunnel.destroy(); }

  for (let tries = 0; tries < 30 && (await methods["network.kernel.status"]()).state !== "stopped"; tries++) await delay(60);
  assert.equal((await methods["network.kernel.status"]()).pid, null);
  await assert.rejects(stat(join(privateRoot, "xray-runtime")), { code: "ENOENT" });
  assert.equal((await methods["network.egress.endpoint"]({})).url, url);
  assert.equal((await methods["network.kernel.uninstall"]()).state, "missing");
  await stat(binary);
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
