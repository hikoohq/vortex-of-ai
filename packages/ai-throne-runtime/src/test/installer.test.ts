import * as assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import { create, Header } from "tar";
import { CHANNEL_PROVIDER_CAPABILITY, MARKET_PLUGIN_ID, releaseStatement } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { ThroneClient, type ClientRole } from "../client.js";
import { PluginInstaller, type InstalledRelease, type PluginInventory, type ReleaseSignature } from "../installer.js";
import { platformTarget } from "../installer-verify.js";
import { servicePaths } from "../local-security.js";
import { ThroneRuntime } from "../runtime.js";
import { bundledFakeAdapter, packRelease, sandbox, setTestEnv, writePluginFixture } from "./daemon-fixture.js";
import { registerMember } from "./session-fixture.js";

const publicPem = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();

async function setup(t: TestContext, bundle = false) {
  const f = await sandbox(t), official = generateKeyPairSync("ed25519");
  const officialKey = publicPem(official.publicKey);
  const adapterPackages = bundle ? [await bundledFakeAdapter(f.root)] : [];
  let client: ThroneClient | undefined;
  return { ...f, official, officialKey, async restart(role: ClientRole = "control", key = officialKey) {
    client?.close();
    await (await f.start({ officialKey: key, adapterPackages })).ready;
    return client = await f.connect(role);
  } };
}

test("daemon renewal qualifies only the active adapter with an official release signature", async t => {
  const f = await sandbox(t), official = generateKeyPairSync("ed25519"), officialKey = publicPem(official.publicKey);
  const signed = "vortex.adapter.signed-fixture", unsigned = "vortex.adapter.local-fixture";
  const target = (provider: string) => provider === signed ? "signed-cli" : "local-cli";
  const activate = (provider: string) => `() => ({ methods: { "adapter.info": () => ({ targetId: ${JSON.stringify(target(provider))},
    displayName: "Fixture", kind: "cli", cliVersionRange: "1.x", loginSharing: "relogin", capabilities: { detect: true } }) } })`;
  const dir = join(f.root, "unsigned"), entry = join(f.root, "entry"), next = join(f.root, "next");
  await writePluginFixture(dir, { id: unsigned, kind: "harness-adapter" }, activate(unsigned));
  for (const path of [entry, next]) await writeFile(path, "fixture\n", { mode: 0o755 });
  const options = { officialKey, adapterPackages: [dir] };
  await (await f.start(options)).ready;
  let control = await f.connect("control");
  await control.installPlugin(await packRelease(f.root, signed, "1.0.0", official.privateKey,
    "harness.adapter", activate(signed), undefined, "harness-adapter"));
  const verify = t.mock.method(PluginInstaller.prototype, "isVerifiedOfficialAdapter");
  const core = (method: string, params: Record<string, unknown>) => control.call("vortex.core", method, params);
  for (const [provider, valid] of [[signed, true], [unsigned, false]] as const) {
    const id = target(provider);
    const saved = await core("harnesses.save", { id, entryPath: entry, targetId: id, confirm: true }) as { granted: boolean };
    assert.equal(saved.granted, true);
    await writeResource(f.home, "harness", id, { entryPath: next });
    const preview = await core("harness.preview", { harnessId: id }) as { approvalState: string };
    // Even a verified adapter cannot auto-renew an executable under the temporary root.
    assert.equal(preview.approvalState, "changed");
    const checked = verify.mock.calls.filter(call => call.arguments[0] === provider).at(-1);
    assert.deepEqual([checked?.arguments[0], await checked?.result], [provider, valid]);
  }

  control.close();
  const registryFile = join(f.home, "registry.json");
  const registry = JSON.parse(await readFile(registryFile, "utf8"));
  registry[signed].versions[0].sha256 = "0".repeat(64);
  await writeFile(registryFile, JSON.stringify(registry));
  await (await f.start(options)).ready;
  control = await f.connect("control");
  const preview = await core("harness.preview", { harnessId: target(signed) }) as { approvalState: string };
  assert.equal(preview.approvalState, "changed");
  const checked = verify.mock.calls.filter(call => call.arguments[0] === signed).at(-1);
  assert.deepEqual([checked?.arguments[0], await checked?.result], [signed, false]);
});

test("preflights signed local and HTTPS releases offline and rechecks the archive on install", async (t) => {
  const fixture = await setup(t), shell = await fixture.restart("shell");
  const release = await packRelease(fixture.root, "hikoo.a3-probe", "1.0.0", fixture.official.privateKey);
  const source = "https://example.invalid/release.tar.gz";
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Preflight downloaded an archive"));
  type Report = Awaited<ReturnType<ThroneClient["verifyPluginRelease"]>>;
  const verify = async (options: Partial<Parameters<ThroneClient["verifyPluginRelease"]>[0]>, expected: Partial<Report>) => {
    const report = await shell.verifyPluginRelease({ source, ...options });
    for (const key of Object.keys(expected) as Array<keyof Report>) assert.deepEqual(report[key], expected[key], key);
    return report;
  };
  await verify({ source: ` ${release.source} ` }, { ok: true, signatureSource: "sibling", digestStatus: "matched",
    signaturePath: release.signaturePath, signature: release.signature, trustStatus: "official" });
  await verify({ signaturePath: release.signaturePath }, { ok: true, signatureSource: "file", digestStatus: "pending-download" });
  await verify({ signature: JSON.stringify(release.signature) }, { ok: true, signatureSource: "inline", digestStatus: "pending-download" });
  await verify({ signature: { ...release.signature, signature: "invalid-signature" } }, { ok: false, signatureValid: false });
  for (const invalid of ["http://example.invalid/release.tar.gz", "https://user:pass@example.invalid/release.tar.gz"])
    await verify({ source: invalid, signature: release.signature }, { ok: false, sourceKind: "invalid", digestStatus: "unreadable" });
  const oversized = join(fixture.root, "large.signature.json");
  await writeFile(oversized, Buffer.alloc(64 * 1024 + 1));
  for (const signaturePath of ["relative.signature.json", fixture.root, oversized]) {
    const denied = await verify({ signaturePath }, { ok: false, digestStatus: "skipped" });
    assert.ok(denied.signatureError);
  }
  assert.equal(fetch.mock.callCount(), 0);
  await appendFile(release.source, "changed archive");
  const changed = await verify({ source: release.source }, { ok: false, digestStatus: "mismatch" });
  assert.notEqual(changed.actualSha256, release.signature.sha256);
  await assert.rejects(shell.installPlugin(release), { code: "FORBIDDEN", message: /digest mismatch/i });
  await rm(release.signaturePath);
  await verify({ source: release.source }, { signatureMissing: true, digestStatus: "skipped" });
  assert.deepEqual((await shell.getPluginInventory()).plugins, []);

  const control = await fixture.connect("control"), invalidArchive = join(fixture.root, "invalid.tar.gz");
  const entry = new Header({ path: "../escape.txt", type: "File", size: 0, mode: 0o600 });
  entry.encode();
  const archive = gzipSync(Buffer.concat([entry.block!, Buffer.alloc(1024)]));
  const statement = { pluginId: "hikoo.test-invalid-archive", version: "1.0.0", target: "any",
    sha256: createHash("sha256").update(archive).digest("hex") };
  const signature = sign(null, Buffer.from(JSON.stringify(statement)), fixture.official.privateKey).toString("base64");
  await writeFile(invalidArchive, archive);
  await assert.rejects(control.installPlugin({ source: invalidArchive, signature: { ...statement, signature } }),
    { code: "INVALID_ARGUMENT", message: "Unsupported plugin archive entry." });
  assert.deepEqual((await control.getPluginInventory()).plugins, []);
});

async function setupArchiveValidation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "hikoo-archive-"));
  const runtime = new ThroneRuntime({ rootDir: join(root, "home") });
  const official = generateKeyPairSync("ed25519");
  const installer = new PluginInstaller(runtime, join(root, "private"), publicPem(official.publicKey));
  t.after(async () => {
    try { await runtime.stopAll(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await mkdir(runtime.layout.pluginsDir, { recursive: true });
  const id = "hikoo.test-archive-validation", version = "1.0.0";
  const release = await packRelease(root, id, version, official.privateKey, CHANNEL_PROVIDER_CAPABILITY);
  async function signPayload(source: string) {
    const sha256 = createHash("sha256").update(await readFile(source)).digest("hex");
    return (await signArchive(source, { ...release.signature, sha256 }, official.privateKey)).signature;
  }
  return { root, runtime, installer, id, version, release, signPayload };
}

async function assertNoArchiveStages({ pluginsDir, rootDir }: ThroneRuntime["layout"]) {
  for (const dir of [pluginsDir, rootDir]) {
    const names = await readdir(dir);
    assert.deepEqual(names.filter(name => name.startsWith(".stage-") || name.startsWith(".market-preview-")), [], dir);
  }
}

test("installs a large signed archive with multiple files", async t => {
  const { root, runtime, installer, id, version, signPayload } = await setupArchiveValidation(t);
  const payload = join(root, id + "-" + version);
  await mkdir(join(payload, "assets", "nested"), { recursive: true });
  const data = Buffer.alloc(8 * 1024 * 1024, 0x61);
  const files = ["assets/alpha.bin", "assets/nested/beta.bin"];
  for (const file of files) await writeFile(join(payload, file), data);
  const archive = join(root, "large.tar.gz");
  await create({ cwd: payload, file: archive, gzip: true }, ["plugin.json", "index.mjs", "assets"]);
  const signature = await signPayload(archive);
  assert.equal((await installer.install(archive, signature))?.version, version);
  const installed = runtime.getPluginBaseDir(id);
  assert.ok(installed);
  for (const file of files) assert.ok((await readFile(join(installed, file))).equals(data), file);
  await assertNoArchiveStages(runtime.layout);
});

test("rejects unsafe or damaged signed archives and removes staging directories", async t => {
  const { root, runtime, installer, id, release, signPayload } = await setupArchiveValidation(t);
  const gzip = await readFile(release.source);
  const tar = gunzipSync(gzip), end = Buffer.alloc(1024);
  assert.ok(tar.subarray(-end.length).equals(end));
  const entries = tar.subarray(0, -end.length);
  const entry = (fields: { path: string; type: "File" | "SymbolicLink" | "Link"; size: number; linkpath?: string }) => {
    const header = new Header({ mode: 0o600, ...fields });
    header.encode();
    return header.block!;
  };
  const withEntry = (header: Uint8Array) => gzipSync(Buffer.concat([entries, header, end]));
  const badChecksum = Buffer.from(gzip);
  badChecksum[badChecksum.length - 8] ^= 1;

  async function rejectsArchive(source: string, expected: RegExp) {
    const signature = await signPayload(source);
    const preview = await installer.verifyMarket(source, signature, "channel");
    assert.equal(preview.digestStatus, "matched");
    assert.equal(preview.signatureValid, true);
    assert.equal(preview.ok, false);
    assert.match(preview.reasons.join("\n"), expected);
    await assertNoArchiveStages(runtime.layout);
    await assert.rejects(installer.install(source, signature), expected);
    await assertNoArchiveStages(runtime.layout);
    assert.equal(runtime.getPluginManifest(id), undefined);
  }

  const unsupported = /Unsupported plugin archive entry/;
  const cases = [
    { name: "symbolic link", data: withEntry(entry({ path: "symbolic", type: "SymbolicLink", size: 0, linkpath: "index.mjs" })), expected: unsupported },
    { name: "hard link", data: withEntry(entry({ path: "hard", type: "Link", size: 0, linkpath: "index.mjs" })), expected: unsupported },
    { name: "parent path", data: withEntry(entry({ path: "../escape.txt", type: "File", size: 0 })), expected: unsupported },
    { name: "bad gzip checksum", data: badChecksum, expected: /incorrect data check/i },
    {
      name: "truncated tar entry",
      data: gzipSync(Buffer.concat([entries, entry({ path: "truncated.bin", type: "File", size: 1024 }), Buffer.alloc(16, 1)])),
      expected: /truncat|unexpected end|unexpected EOF/i,
    },
  ];
  for (const { name, data, expected } of cases) {
    await t.test(name, async () => {
      const source = join(root, name + ".tar.gz");
      await writeFile(source, data);
      await rejectsArchive(source, expected);
    });
  }
  await t.test("expanded size exceeds 256 MiB after the tar end marker", { timeout: 30_000 }, async () => {
    const source = join(root, "oversized.tar.gz");
    const block = Buffer.alloc(1024 * 1024);
    async function* withPadding() {
      yield tar;
      for (let remaining = 256 * 1024 * 1024 + 1 - tar.length; remaining > 0; remaining -= block.length) {
        yield block.subarray(0, Math.min(remaining, block.length));
      }
    }
    await pipeline(Readable.from(withPadding()), createGzip(), createWriteStream(source));
    await rejectsArchive(source, /Plugin release exceeds size limit/);
  });
});

async function assertManagementDenied(t: TestContext, { home, root, connect }: Awaited<ReturnType<typeof sandbox>>, control: ThroneClient) {
  const workspace = join(root, "workspace"), harness = { harnessId: "local" };
  await mkdir(workspace);
  await registerMember(home, workspace, "fake-cli", process.execPath);
  const { digest } = await control.call("vortex.core", "harness.preview", harness) as { digest: string };
  await control.call("vortex.core", "harness.confirm", { ...harness, digest });
  const { id, recordId } = await control.call("vortex.chase", "sessions.openMember", {
    workspaceId: "project", memberId: "lead", hostMcp: [{ name: "hikoo-group-chat" }],
  }) as { id: string; recordId: string };
  const paths = await servicePaths(home);
  setTestEnv(t, "HIKOO_DAEMON_ENDPOINT", paths.endpoint);
  setTestEnv(t, "HIKOO_MEMBER_KEY_FILE", join(paths.privateRoot, "members", recordId + ".key"));
  const params = { ...harness, digest, mcpId: "demo", key: "TOKEN", value: "fixture", keys: ["mcp/demo/TOKEN"] };
  for (const role of ["cli", "member"] as const) {
    const client = await connect(role);
    for (const method of ["inventory", "verify", "install", "rollback", "trust", "untrust"])
      await assert.rejects(client.request("plugins." + method), { code: "FORBIDDEN" });
    for (const method of ["mcp.secrets.status", "mcp.secrets.set", "mcp.secrets.read", "mcp.secrets.delete",
      "mcp.confirm", "mcp.check", "secrets.status", "harnesses.list", "harness.confirm"])
      await assert.rejects(client.call("vortex.core", method, params), { code: "FORBIDDEN" });
    client.close();
  }
  await control.call("vortex.chase", "harness.closeSession", { sessionId: id });
}

test("inventories installed and bundled releases, preserves files on untrust, and recovers a cold-start load error", async (t) => {
  const fixture = await setup(t, true);
  let control = await fixture.restart();
  const id = "hikoo.a3-groups";
  const first = await packRelease(fixture.root, id, "1.9.0", fixture.official.privateKey, "groups", undefined, ["groups"]);
  const upgrade = await packRelease(fixture.root, id, "1.10.0", fixture.official.privateKey, "groups", undefined, ["groups"]);
  await control.installPlugin(first);
  assert.equal((await control.verifyPluginRelease(upgrade)).action, "upgrade");
  await control.installPlugin(upgrade);
  assert.equal((await control.verifyPluginRelease(upgrade)).action, "reinstall");
  const { action, ok: canDowngrade } = await control.verifyPluginRelease(first);
  assert.deepEqual({ action, canDowngrade }, { action: "downgrade-blocked", canDowngrade: false });
  async function select(version: string) {
    await control.rollbackPlugin({ id, version, target: "any" });
    assert.equal(await control.call(id, "probe", {}), version);
  }
  for (const version of ["1.9.0", "1.10.0"]) await select(version);
  await assertManagementDenied(t, fixture, control);

  const third = generateKeyPairSync("ed25519"), thirdId = "example.a3-probe";
  const thirdRelease = await packRelease(fixture.root, thirdId, "1.0.0", third.privateKey);
  const { ok, trustStatus } = await control.verifyPluginRelease(thirdRelease);
  assert.deepEqual({ ok, trustStatus }, { ok: false, trustStatus: "untrusted" });
  await assert.rejects(control.installPlugin(thirdRelease), { code: "FORBIDDEN" });
  const publicKey = third.publicKey.export({ type: "spki", format: "pem" }).toString(),
    publicKeyPath = join(fixture.root, "publisher.pem");
  await writeFile(publicKeyPath, publicKey);
  assert.equal(await control.trustPublisher({ id: thirdId, publicKeyPath: ` ${publicKeyPath} ` }), true);
  assert.equal(await control.trustPublisher({ id: thirdId, publicKey }), true);
  assert.equal((await control.verifyPluginRelease(thirdRelease)).ok, true);
  await control.installPlugin(thirdRelease);

  const inventory = await control.getPluginInventory();
  const fingerprint = (key: KeyObject) =>
    createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
  assert.equal(inventory.officialKeyConfigured, true);
  assert.partialDeepStrictEqual(inventory, { officialKeyTrusted: false });
  assert.equal(inventory.officialKeyFingerprint, fingerprint(fixture.official.publicKey));
  assert.equal(inventory.platformTarget, `${process.platform}-${process.arch}`);
  assert.deepEqual(inventory.trustedPublishers, [{ pluginId: thirdId, fingerprint: fingerprint(third.publicKey) }]);
  assert.deepEqual(inventory.plugins.map(({ id, source, publisher, signatureStatus }) => [id, source, publisher, signatureStatus]), [
    [thirdId, "installed", "trusted", "verified"],
    [id, "installed", "official", "verified"],
    ["vortex.a3-test-adapter", "bundled", "official", "bundled"],
  ]);
  const official = inventory.plugins.find((plugin) => plugin.id === id);
  assert.deepEqual(official?.versions.map(({ version, compatible, active }) => [version, compatible, active]), [
    ["1.10.0", true, true], ["1.9.0", true, false],
  ]);
  await assert.rejects(control.trustPublisher({ id, publicKey: fixture.officialKey }), { code: "FORBIDDEN" });
  await assert.rejects(control.untrustPublisher({ id }), { code: "FORBIDDEN" });
  assert.equal(await control.untrustPublisher({ id: thirdId }), true);
  assert.equal(await control.untrustPublisher({ id: thirdId }), false);
  await assert.rejects(control.installPlugin(thirdRelease), { code: "FORBIDDEN" });
  assert.equal(await control.call(thirdId, "probe", {}), "1.0.0");
  assert.equal((await control.getPluginInventory()).plugins.find((p) => p.id === thirdId)?.signatureStatus, "untrusted-key");
  const [activeDir, thirdDir] = await Promise.all([id, thirdId].map(id => control.getPluginBaseDir(id)));
  assert.ok(activeDir && thirdDir);
  const thirdMetadata = join(thirdDir, ".hikoo-release.json");
  await writeFile(thirdMetadata, JSON.stringify({ ...thirdRelease.signature, sha256: first.signature.sha256 }));
  assert.equal((await control.getPluginInventory()).plugins.find((p) => p.id === thirdId)?.signatureStatus, "invalid");
  await rm(thirdMetadata);
  await rm(join(activeDir, "index.mjs"));
  control = await fixture.restart();
  const items = (await control.getPluginInventory()).plugins;
  const broken = items.find((p) => p.id === id);
  assert.deepEqual([broken?.state, broken?.activeVersion], ["load-error", "1.10.0"]);
  assert.ok(broken?.error);
  assert.equal(items.find((p) => p.id === thirdId)?.signatureStatus, "unrecorded");
  assert.equal((await control.getPluginInventory()).trustedPublishers.length, 0);
  await select("1.9.0");
  const recovered = (await control.getPluginInventory()).plugins.find((p) => p.id === id);
  assert.deepEqual([recovered?.state, recovered?.activeVersion], ["running", "1.9.0"]);
  await control.installPlugin(upgrade);
  assert.equal(await control.call(id, "probe", {}), "1.10.0");
});

test("install and bundled upgrades keep a rollback release and retry occupied directories", async t => {
  const f = await setup(t), id = "hikoo.test-plugin-gc";
  let control = await f.restart();
  const release = (version: string, directory = f.root) => packRelease(directory, id, version, f.official.privateKey);
  const pluginDir = join(await realpath(f.home), "plugins", id), registry = join(f.home, "registry.json");
  const entries = () => readFile(registry, "utf8").then(data => JSON.parse(data) as Record<string, {
    activeVersion: string; activeTarget: string; versions: InstalledRelease[];
  }>);
  const first = await control.installPlugin(await release("1.0.0"));
  await control.installPlugin(await release("1.9.0"));

  // A pre-existing release for another target can share a version directory.
  const otherTarget = { ...first, version: "1.10.0", target: "foreign-arch" };
  const state = await entries();
  state[id].versions.push(otherTarget);
  const foreign = join(pluginDir, otherTarget.version, otherTarget.target);
  await mkdir(foreign, { recursive: true });
  await writeFile(registry, JSON.stringify(state));
  control = await f.restart();

  const older = join(pluginDir, "1.0.0", "any");
  const prototype = PluginInstaller.prototype as unknown as { removeReleaseDir(dir: string): Promise<void> };
  const remove = prototype.removeReleaseDir;
  let occupied = true;
  t.mock.method(prototype, "removeReleaseDir", async function (this: PluginInstaller, dir: string) {
    if (occupied && (dir === older || dir === foreign))
      throw Object.assign(new Error("in use"), { code: dir === older ? "EBUSY" : "EPERM" });
    await remove.call(this, dir);
  });
  await control.installPlugin(await release("1.10.0"));
  assert.equal(await control.call(id, "probe", {}), "1.10.0");
  const retained = (await entries())[id].versions;
  assert.ok(retained.some(row => row.version === "1.0.0" && row.target === "any"));
  assert.ok(retained.some(row => row.version === otherTarget.version && row.target === otherTarget.target));
  assert.ok((await lstat(older)).isDirectory() && (await lstat(foreign)).isDirectory());

  occupied = false;
  await control.rollbackPlugin({ id, version: "1.9.0", target: "any" });
  assert.equal(await control.call(id, "probe", {}), "1.9.0");
  await control.setPluginEnabled({ id, enabled: false });
  await control.setPluginEnabled({ id, enabled: true });
  assert.deepEqual((await entries())[id].versions, retained);
  await control.rollbackPlugin({ id, version: "1.10.0", target: "any" });
  assert.equal(await control.call(id, "probe", {}), "1.10.0");

  const bundle = join(f.root, "new-bundle");
  await mkdir(bundle);
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  await release("1.11.0", bundle);
  await control.request("plugins.preinstallBundled", { dir: bundle });
  const { activeVersion, activeTarget, versions } = (await entries())[id];
  assert.deepEqual([activeVersion, activeTarget], ["1.11.0", "any"]);
  assert.deepEqual(versions.map(row => [row.version, row.target]), [["1.10.0", "any"], ["1.11.0", "any"]]);
  const inventory = (await control.getPluginInventory()).plugins.find(plugin => plugin.id === id);
  assert.deepEqual(inventory?.versions.map(row => [row.version, row.active]), [["1.11.0", true], ["1.10.0", false]]);
  for (const dir of [join(pluginDir, "1.0.0"), join(pluginDir, "1.9.0"), foreign])
    await assert.rejects(lstat(dir), { code: "ENOENT" });
  assert.ok((await lstat(join(pluginDir, "1.10.0", "any"))).isDirectory());
  assert.equal(await control.call(id, "probe", {}), "1.11.0");
});

type ReleaseRegistry = Record<string, { versions: InstalledRelease[] }>;

async function setupGc(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "hikoo-gc-")), id = "hikoo.test-upgrade";
  const runtime = new ThroneRuntime({ rootDir: join(root, "home") });
  t.after(async () => {
    try { await runtime.stopAll(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await runtime.init();
  const official = generateKeyPairSync("ed25519");
  const installer = new PluginInstaller(runtime, join(root, "private"), official.publicKey.export({ format: "pem", type: "spki" }).toString());
  const pack = (version: string) => packRelease(root, id, version, official.privateKey);
  const directory = (version: string) => join(runtime.layout.pluginsDir, id, version, "any");
  return {
    id, runtime, installer, pack, directory,
    async install(version: string) {
      const { source, signature } = await pack(version);
      return installer.install(source, signature);
    },
    async whenDrained(version: string) {
      while (runtime.isReleaseInUse(directory(version))) await delay(10, undefined, { signal: t.signal });
    },
    async versions() {
      const data = JSON.parse(await readFile(join(runtime.layout.rootDir, "registry.json"), "utf8")) as ReleaseRegistry;
      return new Set(data[id].versions.map(row => row.version));
    },
  };
}

test("upgrade keeps the directory of a leased release until it drains", { timeout: 10_000 }, async t => {
  const f = await setupGc(t);
  await f.install("1.0.0");
  const lease = await f.runtime.lease(f.id, "1.0.0");
  try {
    await f.install("2.0.0");
    await f.install("3.0.0");
    assert.equal(await lease.call("probe", {}, { callerId: "host", callerKind: "host" }), "1.0.0");
    assert.ok((await lstat(f.directory("1.0.0"))).isDirectory());
    assert.deepEqual(await f.versions(), new Set(["1.0.0", "2.0.0", "3.0.0"]));
  } finally {
    lease.release();
  }
  await Promise.all([f.whenDrained("1.0.0"), f.whenDrained("2.0.0")]);
  await f.install("4.0.0");
  await assert.rejects(lstat(f.directory("1.0.0")), { code: "ENOENT" });
  assert.deepEqual(await f.versions(), new Set(["3.0.0", "4.0.0"]));
});

test("a pruning registry write failure preserves activation and converges on same-version install", { timeout: 10_000 }, async t => {
  const f = await setupGc(t), old = "1.0.0";
  await f.install(old);
  await f.install("2.0.0");
  await f.whenDrained(old);
  const { source, signature } = await f.pack("3.0.0");
  const writer = f.installer as unknown as { writeRegistry(value: ReleaseRegistry): Promise<void> };
  const write = writer.writeRegistry.bind(writer);
  let failPrune = true;
  t.mock.method(writer, "writeRegistry", async (value: ReleaseRegistry) => {
    if (failPrune && !value[f.id].versions.some(row => row.version === old)) {
      failPrune = false;
      throw Object.assign(new Error("fixture registry write failed"), { code: "EIO" });
    }
    await write(value);
  });
  assert.equal((await f.installer.install(source, signature))?.version, "3.0.0");
  assert.equal(failPrune, false);
  assert.equal(await f.runtime.call(f.id, "probe", {}), "3.0.0");
  assert.ok((await f.versions()).has(old));
  await assert.rejects(lstat(f.directory(old)), { code: "ENOENT" });

  await f.installer.install(source, signature);
  assert.deepEqual(await f.versions(), new Set(["2.0.0", "3.0.0"]));
});

test("installing an intermediate version after rollback keeps the last lower release", { timeout: 10_000 }, async t => {
  const f = await setupGc(t);
  await f.install("2.0.0");
  await f.install("3.0.0");
  await f.installer.rollback(f.id, "2.0.0", "any");
  await f.whenDrained("3.0.0");
  await f.install("2.1.0");
  assert.deepEqual(await f.versions(), new Set(["2.0.0", "2.1.0"]));
  assert.ok((await lstat(f.directory("2.0.0"))).isDirectory());
  await assert.rejects(lstat(f.directory("3.0.0")), { code: "ENOENT" });
});

test("W6-08 market calls use the verified caller manifest after re-enable and upgrade", async t => {
  const f = await setup(t), bundle = join(f.root, "bundled-plugins"), id = "hikoo.as-ai-has-written";
  await mkdir(bundle);
  const caller = `ctx => ({ methods: { probe: () => ctx.host.callCapability("market", "market.list", {},
    { pluginId: "${MARKET_PLUGIN_ID}" }) } })`;
  await packRelease(bundle, id, "1.0.0", f.official.privateKey, "groups", caller, ["groups", "avatar"]);
  await packRelease(bundle, MARKET_PLUGIN_ID, "1.0.0", f.official.privateKey, "market",
    '() => ({ methods: { "market.list": (_p, c) => ({ caller: c.callerId, privileges: c.callerPrivileges ?? [] }) } })', ["market"]);
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  const control = await f.restart();
  const probe = () => control.call(id, "probe", {});
  const initial = { caller: id, privileges: ["groups", "avatar"] };
  assert.deepEqual(await probe(), initial);
  await control.setPluginEnabled({ id, enabled: false });
  await assert.rejects(probe(), { code: "NOT_FOUND" });
  await control.setPluginEnabled({ id, enabled: true });
  assert.deepEqual(await probe(), initial);
  await control.installPlugin(await packRelease(f.root, id, "1.1.0", f.official.privateKey, "groups", caller, ["groups"]));
  assert.deepEqual(await probe(), { caller: id, privileges: ["groups"] });
});

test("cold startup verifies bundles and respects disable and uninstall across restarts", async t => {
  const f = await setup(t), bundle = join(f.root, "bundled-plugins"), id = "hikoo.test-bundled";
  await mkdir(bundle);
  const release = await packRelease(bundle, id, "1.0.0", f.official.privateKey);
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  let control = await f.restart();
  const row = async () => (await control.getPluginInventory()).plugins.find(plugin => plugin.id === id);
  assert.equal(await control.call(id, "probe", {}), "1.0.0");
  await control.setPluginEnabled({ id, enabled: false });
  control = await f.restart();
  assert.equal((await row())?.state, "disabled");
  await assert.rejects(control.call(id, "probe", {}), { code: "NOT_FOUND" });
  await control.setPluginEnabled({ id, enabled: true });
  assert.equal(await control.call(id, "probe", {}), "1.0.0");
  await assert.rejects(control.uninstallPlugin({ id: "vortex.core" }), { code: "FORBIDDEN" });
  await control.uninstallPlugin({ id });
  control = await f.restart();
  assert.equal((await control.listPlugins()).some(plugin => plugin.id === id), false);
  await assert.rejects(control.call(id, "probe", {}), { code: "NOT_FOUND" });
  const available = await row();
  assert.deepEqual([available?.source, available?.state, available?.enabled], ["available", "available", false]);
  await control.installPlugin(release);
  assert.equal(await control.call(id, "probe", {}), "1.0.0");
  assert.deepEqual(JSON.parse(await readFile(join(f.home, "bundled-dismissed.json"), "utf8")), []);
});

test("W4-13 a rolled-back bundled release stays dismissed across enable and restart", async t => {
  const f = await setup(t), bundle = join(f.root, "bundled-plugins"), id = "hikoo.test-bundled-rollback";
  await mkdir(bundle);
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  await packRelease(bundle, id, "1.0.0", f.official.privateKey);
  let control = await f.restart();
  assert.equal(await control.call(id, "probe", {}), "1.0.0");

  const declined = await packRelease(bundle, id, "1.1.0", f.official.privateKey);
  control = await f.restart();
  assert.equal(await control.call(id, "probe", {}), "1.1.0");
  await control.rollbackPlugin({ id, version: "1.0.0", target: "any" });
  assert.deepEqual(await control.request("plugins.preinstallBundled", { dir: bundle }), { installed: [] });
  assert.equal(await control.call(id, "probe", {}), "1.0.0");
  await control.setPluginEnabled({ id, enabled: false });
  await control.setPluginEnabled({ id, enabled: true });
  control = await f.restart();
  assert.equal(await control.call(id, "probe", {}), "1.0.0");

  await control.installPlugin(declined);
  assert.equal(await control.call(id, "probe", {}), "1.1.0");
  const registry = JSON.parse(await readFile(join(f.home, "registry.json"), "utf8"));
  assert.equal(registry[id].dismissedReleases, undefined);

  await control.rollbackPlugin({ id, version: "1.0.0", target: "any" });
  const repaired = await packRelease(bundle, id, "1.1.0", f.official.privateKey, undefined,
    `() => ({ methods: { probe: () => "1.1.0 repaired" } })`);
  assert.notEqual(repaired.signature.sha256, declined.signature.sha256);
  control = await f.restart();
  assert.equal(await control.call(id, "probe", {}), "1.1.0 repaired");

  await control.rollbackPlugin({ id, version: "1.0.0", target: "any" });
  await packRelease(bundle, id, "1.2.0", f.official.privateKey);
  control = await f.restart();
  assert.equal(await control.call(id, "probe", {}), "1.2.0");
});

test("bundled channels use the shipped manifest and only fall back to the newest version when absent", async t => {
  const f = await setup(t), bundle = join(f.root, "bundled-plugins"), id = "hikoo.channel-discord";
  const manifest = join(bundle, "manifest.json");
  await packRelease(bundle, id, "1.0.0", f.official.privateKey);
  const shipped = await packRelease(bundle, id, "1.9.0", f.official.privateKey);
  await packRelease(bundle, id, "1.10.0", f.official.privateKey);
  await writeFile(manifest, JSON.stringify({ specVersion: "1", releases: [basename(shipped.source)] }));
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  let control = await f.restart();
  const version = async () => (await control.getPluginInventory()).plugins.find(p => p.id === id)?.activeVersion;
  assert.equal(await version(), "1.9.0");
  await control.installBundledPlugin({ id });
  assert.equal(await control.call(id, "probe", {}), "1.9.0");

  await control.uninstallPlugin({ id });
  await rm(manifest);
  assert.equal(await version(), "1.10.0");
  await writeFile(manifest, "{");
  const log = t.mock.method(console, "error");
  control = await f.restart();
  assert.equal(await version(), undefined);
  assert.ok(log.mock.calls.some(call => String(call.arguments[0]).includes("manifest.json")));
});

test("shipped channel plugins show inventory metadata and only install on request", async t => {
  const f = await setup(t), bundle = join(f.root, "bundled-plugins"), id = "hikoo.channel-discord";
  await mkdir(bundle);
  await packRelease(bundle, id, "1.0.0", f.official.privateKey);
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  let control = await f.restart();
  const row = async () => (await control.getPluginInventory()).plugins.find(plugin => plugin.id === id);
  const available = await row();
  assert.deepEqual([available?.source, available?.state, available?.name], ["available", "available", "Discord 渠道"]);
  assert.ok(available?.description && [...available.description].length <= 15);
  await assert.rejects(control.call(id, "probe", {}), { code: "NOT_FOUND" });
  await control.installBundledPlugin({ id });
  assert.equal(await control.call(id, "probe", {}), "1.0.0");
  assert.equal((await row())?.source, "installed");
  await assert.rejects(control.installBundledPlugin({ id }), { code: "NOT_FOUND" });
  await rm(join(bundle, `${id}-1.0.0.tar.gz`));
  await packRelease(bundle, id, "1.1.0", f.official.privateKey);
  control = await f.restart();
  assert.equal(await control.call(id, "probe", {}), "1.1.0");
  await control.uninstallPlugin({ id });
  assert.deepEqual([(await row())?.source, (await row())?.activeVersion], ["available", "1.1.0"]);
  await control.installBundledPlugin({ id });
  assert.equal(await control.call(id, "probe", {}), "1.1.0");
});

test("OPS-01 localizes all nine bundled channels through daemon inventory", async t => {
  const f = await setup(t), bundle = join(f.root, "bundled-plugins");
  const channels = {
    dingtalk: "DingTalk Channel", discord: "Discord Channel", lark: "Lark Channel", line: "LINE Channel",
    slack: "Slack Channel", telegram: "Telegram Channel", wechat: "WeChat Channel", wecom: "WeCom Channel",
    whatsapp: "WhatsApp Channel (Unofficial)",
  };
  const id = "hikoo.channel-whatsapp";
  await Promise.all(Object.keys(channels).map(channel => packRelease(bundle, `hikoo.channel-${channel}`, "1.0.0", f.official.privateKey)));
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
  const control = await f.restart();
  const prefs = join(f.home, "desktop", "ui-preferences.json");
  await assert.rejects(lstat(prefs), { code: "ENOENT" });
  const english = () => control.request<PluginInventory>("plugins.inventory", { locale: "en" });
  const whatsapp = (inventory: PluginInventory) => inventory.plugins.find(row => row.id === id)!;
  const labels = (item: PluginInventory["plugins"][number]) => [item.name, item.description, item.publisher, item.signatureStatus];
  const available = await english();
  for (const [channel, name] of Object.entries(channels)) {
    const row = available.plugins.find(plugin => plugin.id === `hikoo.channel-${channel}`)!;
    const preinstalled = channel === "wechat" || channel === "lark";
    assert.deepEqual([row.name, row.source, row.publisher, row.signatureStatus],
      [name, preinstalled ? "installed" : "available", "official", preinstalled ? "verified" : "bundled"]);
    assert.match(row.description!, /^[\x20-\x7e]+$/);
  }
  assert.deepEqual(labels(whatsapp(available)), [channels.whatsapp, "Unofficial WhatsApp Web messaging", "official", "bundled"]);
  await mkdir(join(f.home, "desktop"), { recursive: true });
  await writeFile(prefs, JSON.stringify({ locale: "en" }));
  assert.deepEqual(labels(whatsapp(await control.getPluginInventory())), labels(whatsapp(available)));
  await control.installBundledPlugin({ id });
  const installed = whatsapp(await english());
  assert.equal(installed.source, "installed");
  assert.deepEqual(labels(installed), [channels.whatsapp, "Unofficial WhatsApp Web messaging", "official", "verified"]);
  assert.deepEqual(labels(whatsapp(await control.request<PluginInventory>("plugins.inventory", { locale: "zh-CN" }))),
    ["WhatsApp 渠道（非官方）", "非官方网页版消息", "official", "verified"]);
});

const rekeyProbe = (value: string) => `async () => {
  const nonce = (await import("node:crypto")).randomUUID();
  return { methods: { probe: () => ${JSON.stringify(value)}, nonce: () => nonce } };
}`;

async function signArchive(source: string, previous: ReleaseSignature, key: KeyObject, target = previous.target) {
  const next = { ...previous, target };
  const signature = { ...next, signature: sign(null, Buffer.from(releaseStatement(next)), key).toString("base64") };
  await writeFile(source + ".signature.json", JSON.stringify(signature));
  return { source, signature };
}

async function setupRekey(t: TestContext, id = "hikoo.test-rekey") {
  const root = await mkdtemp(join(tmpdir(), "hikoo-rekey-"));
  const home = join(root, "home"), bundle = join(root, "bundle"), privateRoot = join(root, "private");
  const oldKey = generateKeyPairSync("ed25519"), newKey = generateKeyPairSync("ed25519");
  function open(key: KeyObject) {
    const runtime = new ThroneRuntime({ rootDir: home });
    return { runtime, installer: new PluginInstaller(runtime, privateRoot, publicPem(key)) };
  }
  let active = open(oldKey.publicKey);
  t.after(async () => {
    try { await active.runtime.stopAll(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await mkdir(bundle);

  const directory = ({ version, target }: InstalledRelease) => join(home, "plugins", id, version, target);
  const metadata = (release: InstalledRelease) => join(directory(release), ".hikoo-release.json");
  return {
    ...active, id, home, bundle, oldKey, newKey, directory, metadata,
    registry: () => readFile(join(home, "registry.json"), "utf8"),
    packOld: (version = "1.0.0") => packRelease(root, id, version, oldKey.privateKey, undefined, rekeyProbe("old")),
    packNew: (version = "1.0.0", key = newKey.privateKey) => packRelease(bundle, id, version, key, undefined, rekeyProbe("new")),
    async resign(previous: { source: string; signature: ReleaseSignature }) {
      const source = join(bundle, basename(previous.source));
      await copyFile(previous.source, source);
      return signArchive(source, previous.signature, newKey.privateKey);
    },
    async rotate() {
      await active.runtime.stopAll();
      active = open(newKey.publicKey);
      await active.installer.load();
      return active;
    },
  };
}

test("reimport repairs a broken same-version release and restores the directory on activation failure", async t => {
  const f = await setupRekey(t), release = await f.packOld();
  const install = () => f.installer.install(release.source, release.signature);
  await install();
  const dir = f.directory(release.signature);
  await rm(join(dir, "index.mjs"));
  const replace = t.mock.method(f.runtime, "replace", async () => { throw new Error("candidate failed"); }, { times: 1 });
  await assert.rejects(install(), /candidate failed/);
  assert.equal(f.runtime.getPluginBaseDir(f.id), dir);
  await assert.rejects(lstat(join(dir, "index.mjs")), { code: "ENOENT" });
  replace.mock.restore();
  await f.runtime.unregister(f.id);
  await f.installer.load();
  assert.equal((await f.installer.inventory()).plugins[0].state, "load-error");
  await install();
  assert.equal(await f.runtime.call(f.id, "probe"), "old");
  assert.equal((await f.installer.inventory()).plugins[0].state, "running");
});

async function setupMissingPage(t: TestContext) {
  const { root, runtime, installer, id, version, signPayload } = await setupArchiveValidation(t);
  const dir = join(root, id + "-" + version), entry = "ui/index.html", archive = join(root, "page.tar.gz");
  await writePluginFixture(dir, { id, version, kind: "composite", ui: { entry } }, rekeyProbe("ok"));
  await mkdir(join(dir, "ui"));
  await writeFile(join(dir, entry), "page");
  await create({ cwd: dir, file: archive, gzip: true }, ["plugin.json", "index.mjs", "ui"]);
  const signature = await signPayload(archive);
  await installer.install(archive, signature);
  const page = join(runtime.getPluginBaseDir(id)!, entry);
  await rm(page);
  return { runtime, installer, id, archive, signature, page };
}

test("cold load keeps the backend callable when a composite plugin's UI entry is missing", async t => {
  const { runtime, installer, id } = await setupMissingPage(t);
  await runtime.unregister(id);
  await installer.load();
  assert.equal(await runtime.call(id, "probe"), "ok");
});

test("reimport restores a missing UI entry even when the backend module is intact", async t => {
  const { installer, archive, signature, page } = await setupMissingPage(t);
  await installer.install(archive, signature);
  assert.equal(await readFile(page, "utf8"), "page");
});

test("offline verification and install direct a trusted external adapter to the market", async t => {
  const f = await setupRekey(t, "example.adapter");
  await f.installer.trust(f.id, publicPem(f.oldKey.publicKey));
  const release = await packRelease(f.bundle, f.id, "1.0.0", f.oldKey.privateKey, "harness.adapter", undefined, undefined, "harness-adapter");
  const report = await f.installer.verify(release);
  assert.deepEqual([report.ok, report.requiresMarket, report.digestStatus], [false, true, "matched"]);
  assert.ok(report.reason && report.reasons.includes(report.reason));
  await assert.rejects(f.installer.install(release.source, release.signature, true),
    { code: "FORBIDDEN", details: { requiresMarket: true } });
});

test("the Market center stays enabled and can recover from its signed bundle", async t => {
  const f = await setupRekey(t, MARKET_PLUGIN_ID);
  const bundled = await packRelease(f.bundle, f.id, "1.0.0", f.oldKey.privateKey);
  await f.installer.preinstall(f.bundle);
  await assert.rejects(f.installer.setEnabled(f.id, false), { code: "FORBIDDEN", message: /核心组件/ });
  await assert.rejects(f.installer.uninstall(f.id), { code: "FORBIDDEN", message: /核心组件/ });
  assert.equal(await f.runtime.call(f.id, "probe"), "1.0.0");

  await f.runtime.unregister(f.id);
  await rm(join(f.directory(bundled.signature), "plugin.json"));
  await f.installer.installBundled(f.id);
  assert.equal(await f.runtime.call(f.id, "probe"), "1.0.0");
  const update = await f.packOld("1.1.0");
  await f.installer.install(update.source, update.signature);
  assert.equal(await f.runtime.call(f.id, "probe"), "old");
  const recovery = async () => (await f.installer.inventory()).plugins[0].marketRecovery;
  assert.deepEqual(await recovery(), { kind: "rollback", version: "1.0.0", target: "any" });
  await assert.rejects(f.installer.installBundled(f.id, true), { details: { code: "PLUGIN_DOWNGRADE_BLOCKED" } });
  await f.installer.rollback(f.id, "1.0.0", "any");
  assert.equal(await f.runtime.call(f.id, "probe"), "1.0.0");
  await f.installer.install(update.source, update.signature);
  await f.runtime.stopAll(); // Drain the retired version before damaging its recorded signature.
  await rm(f.metadata(bundled.signature));
  assert.deepEqual(await recovery(), { kind: "bundled", version: "1.0.0", target: "any" });
  await assert.rejects(f.installer.installBundled(f.id), { details: { code: "PLUGIN_DOWNGRADE_BLOCKED" } });
  await f.installer.installBundled(f.id, true);
  assert.equal(await f.runtime.call(f.id, "probe"), "1.0.0");
});

test("a generic community uninstall stops detached release sessions and preserves channel data", async t => {
  const f = await setupRekey(t, "community.fixture.channel");
  const release = (await f.packOld()).signature;
  const directory = f.directory(release);
  await mkdir(directory, { recursive: true });
  const data = join(f.home, "channel-fixture.json");
  await writeFile(data, "preserved");
  await writeFile(join(f.home, "registry.json"), JSON.stringify({ [f.id]: {
    enabled: false, activeVersion: release.version, activeTarget: release.target, versions: [release],
  } }));
  await f.installer.load();
  const session = new AbortController();
  t.mock.method(f.runtime, "disableCommunityReleases", async (id: string, paths: Set<string>) => {
    if (id === f.id && paths.has(directory)) session.abort();
  });

  assert.deepEqual(await f.installer.uninstall(f.id), { id: f.id, removed: true });
  assert.ok(session.signal.aborted);
  await assert.rejects(lstat(directory), { code: "ENOENT" });
  assert.equal(await readFile(data, "utf8"), "preserved");
  assert.ok(!(await f.installer.inventory()).plugins.some(plugin => plugin.id === f.id));
  await assert.rejects(f.installer.uninstall(f.id), { code: "NOT_FOUND" });
});

test("bundled rekey refreshes only metadata for an unchanged archive", async t => {
  for (const enabled of [true, false]) await t.test(enabled ? "running" : "disabled", async t => {
    const f = await setupRekey(t);
    const older = await f.packOld("0.8.0"), history = await f.packOld("0.9.0"), old = await f.packOld();
    await f.installer.install(older.source, older.signature);
    const retained = await f.runtime.lease(f.id);
    try {
      await f.installer.install(history.source, history.signature);
      await f.installer.install(old.source, old.signature);
    } finally { retained.release(); }
    if (!enabled) await f.installer.setEnabled(f.id, false);
    const { installer, runtime } = await f.rotate();
    assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, "invalid");
    const next = await f.resign(old);
    assert.equal(next.signature.sha256, old.signature.sha256);
    const registry = await f.registry();
    const writer = installer as unknown as { writeRegistry(value: ReleaseRegistry): Promise<void> };
    const writes = t.mock.method(writer, "writeRegistry");
    const lease = enabled ? await runtime.lease(f.id) : undefined;
    try {
      const nonce = enabled ? await runtime.call(f.id, "nonce") : undefined;
      assert.deepEqual(await installer.preinstall(f.bundle), [f.id]);
      const row = (await installer.inventory()).plugins[0];
      assert.equal(row.signatureStatus, "verified");
      assert.equal(row.activeSha256, old.signature.sha256);
      assert.equal(row.enabled, enabled);
      assert.equal(row.state, enabled ? "running" : "disabled");
      assert.ok(row.versions.some(version => version.version === "0.9.0" && version.sha256 === history.signature.sha256));
      assert.ok(row.versions.some(version => version.version === "0.8.0" && version.sha256 === older.signature.sha256));
      assert.ok((await lstat(f.directory(older.signature))).isDirectory());
      assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), next.signature);
      assert.equal(await f.registry(), registry);
      assert.equal(writes.mock.callCount(), 0);
      if (lease) {
        assert.equal(await lease.call("nonce", {}, { callerId: "host", callerKind: "host" }), nonce);
        assert.equal(await runtime.call(f.id, "nonce"), nonce);
      } else await assert.rejects(runtime.call(f.id, "probe"), { code: "NOT_FOUND" });
      assert.deepEqual(await installer.preinstall(f.bundle), []);
    } finally { lease?.release(); }
  });
});

test("bundled rekey replaces a changed archive through running and cold daemon entry points", async t => {
  for (const enabled of [true, false]) await t.test(enabled ? "running RPC" : "disabled cold startup", async t => {
    const f = await setup(t), id = "hikoo.test-rekey", bundle = join(f.root, "bundle");
    const nextKey = generateKeyPairSync("ed25519");
    const nextPem = publicPem(nextKey.publicKey);
    await mkdir(bundle);
    const history = await packRelease(f.root, id, "0.9.0", f.official.privateKey);
    const old = await packRelease(f.root, id, "1.0.0", f.official.privateKey, undefined, rekeyProbe("old"));
    const next = await packRelease(bundle, id, "1.0.0", nextKey.privateKey, undefined, rekeyProbe("new"));
    assert.notEqual(next.signature.sha256, old.signature.sha256);
    let control = await f.restart();
    await control.installPlugin(history);
    await control.installPlugin(old);
    if (!enabled) await control.setPluginEnabled({ id, enabled: false });
    control = await f.restart("control", nextPem);
    const item = async () => (await control.getPluginInventory()).plugins.find(row => row.id === id);
    assert.equal((await item())?.signatureStatus, "invalid");
    if (enabled) {
      assert.equal(await control.call(id, "probe", {}), "old");
      assert.deepEqual(await control.request("plugins.preinstallBundled", { dir: bundle }), { installed: [id] });
    } else {
      setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", bundle);
      control = await f.restart("control", nextPem);
    }
    const row = await item();
    assert.equal(row?.signatureStatus, "verified");
    assert.equal(row?.enabled, enabled);
    const registry = JSON.parse(await readFile(join(f.home, "registry.json"), "utf8")) as ReleaseRegistry;
    assert.deepEqual(registry[id].versions.map(({ version, target, sha256 }) => [version, target, sha256]), [
      ["0.9.0", "any", history.signature.sha256], ["1.0.0", "any", next.signature.sha256],
    ]);
    const metadata = join(f.home, "plugins", id, "1.0.0", "any", ".hikoo-release.json");
    assert.deepEqual(JSON.parse(await readFile(metadata, "utf8")), next.signature);
    if (enabled) assert.equal(await control.call(id, "probe", {}), "new");
    else {
      assert.equal(row?.state, "disabled");
      await assert.rejects(control.call(id, "probe", {}), { code: "NOT_FOUND" });
    }
  });
});

test("bundled rekey rolls back publication and registry failures before commit", async t => {
  for (const failure of ["publication", "idle publication", "registry"] as const) await t.test(failure, async t => {
    const f = await setupRekey(t), old = await f.packOld(), next = await f.packNew();
    await f.installer.install(old.source, old.signature);
    const { installer, runtime } = await f.rotate();
    const running = failure !== "idle publication";
    if (running) assert.equal(await runtime.call(f.id, "probe"), "old");
    const metadata = f.metadata(old.signature), registry = await f.registry();
    const before = await readFile(metadata, "utf8");
    const injected = Object.assign(new Error(`fixture ${failure} failed`), { code: "EIO" });
    const install = () => installer.install(next.source, next.signature, false, true);
    if (failure !== "registry") {
      const dest = f.directory(old.signature), originalRename = fs.rename;
      let failed = false;
      const renamed = t.mock.method(fs, "rename", async (...[source, target]: Parameters<typeof fs.rename>) => {
        if (source === dest) await assert.rejects(runtime.call(f.id, "probe"), { code: "NOT_FOUND" });
        if (target === dest && !failed) {
          failed = true;
          throw injected;
        }
        await originalRename(source, target);
      });
      syncBuiltinESMExports();
      try { await assert.rejects(install(), injected); }
      finally { renamed.mock.restore(); syncBuiltinESMExports(); }
    } else {
      const writer = installer as unknown as { writeRegistry(value: ReleaseRegistry): Promise<void> };
      const writes = t.mock.method(writer, "writeRegistry", async () => { throw injected; });
      try { await assert.rejects(install(), injected); } finally { writes.mock.restore(); }
    }
    assert.equal(await f.registry(), registry);
    assert.equal(await readFile(metadata, "utf8"), before);
    assert.equal(runtime.getPluginStatus(f.id)?.state, running ? "running" : "registered");
    assert.equal(await runtime.call(f.id, "probe"), "old");
    assert.deepEqual(await installer.preinstall(f.bundle), [f.id]);
    assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, "verified");
    assert.equal(await runtime.call(f.id, "probe"), "new");
  });

  await t.test("keeps the old directory backup if restoring it fails", async t => {
    const f = await setupRekey(t), old = await f.packOld(), next = await f.packNew();
    await f.installer.install(old.source, old.signature);
    const { installer } = await f.rotate();
    const dest = f.directory(old.signature), registry = await f.registry(), originalRename = fs.rename;
    const publishError = Object.assign(new Error("fixture publication failed"), { code: "EIO" });
    let backup: string | undefined;
    const renamed = t.mock.method(fs, "rename", async (...[source, target]: Parameters<typeof fs.rename>) => {
      if (source === dest) backup = String(target);
      if (target === dest) {
        if (source === backup) throw Object.assign(new Error("fixture restore failed"), { code: "EIO" });
        throw publishError;
      }
      await originalRename(source, target);
    });
    syncBuiltinESMExports();
    try { await assert.rejects(installer.install(next.source, next.signature, false, true), publishError); }
    finally { renamed.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(backup);
    assert.deepEqual(JSON.parse(await readFile(join(backup, ".hikoo-release.json"), "utf8")), old.signature);
    assert.equal(await f.registry(), registry);
  });

  await t.test("failure after commit keeps disk and registry on the new archive", async t => {
    const f = await setupRekey(t), old = await f.packOld(), next = await f.packNew();
    await f.installer.install(old.source, old.signature);
    const { installer, runtime } = await f.rotate();
    const injected = new Error("fixture registration failed");
    const register = t.mock.method(runtime, "registerManifest", () => { throw injected; });
    try { await assert.rejects(installer.install(next.source, next.signature, false, true), injected); }
    finally { register.mock.restore(); }
    const registry = JSON.parse(await f.registry()) as ReleaseRegistry;
    assert.equal(registry[f.id].versions[0]?.sha256, next.signature.sha256);
    assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), next.signature);
    const { runtime: restarted } = await f.rotate();
    assert.equal(await restarted.call(f.id, "probe"), "new");
  });
});

test("bundled rekey repairs missing or invalid metadata and rebuilds a partial directory", async t => {
  for (const damage of ["missing metadata", "invalid metadata", "missing module"] as const) await t.test(damage, async t => {
    const f = await setupRekey(t), old = await f.packOld();
    await f.installer.install(old.source, old.signature);
    const metadata = f.metadata(old.signature);
    if (damage === "missing metadata") await rm(metadata);
    if (damage === "invalid metadata") await writeFile(metadata, "{");
    if (damage === "missing module") await rm(join(f.directory(old.signature), "index.mjs"));
    const { installer, runtime } = await f.rotate();
    assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, damage === "missing metadata" ? "unrecorded" : "invalid");
    const sameArchive = damage === "missing module";
    const next = sameArchive ? await f.resign(old) : await f.packNew();
    assert.deepEqual(await installer.preinstall(f.bundle), [f.id]);
    const row = (await installer.inventory()).plugins[0];
    assert.equal(row.signatureStatus, "verified");
    assert.equal(row.error, undefined);
    assert.deepEqual(JSON.parse(await readFile(metadata, "utf8")), next.signature);
    assert.equal(await runtime.call(f.id, "probe"), sameArchive ? "old" : "new");
  });
});

test("bundled rekey preserves an already verified release and manual install still conflicts", async t => {
  const f = await setupRekey(t), old = await f.packOld(), next = await f.packNew("1.0.0", f.oldKey.privateKey);
  await f.installer.install(old.source, old.signature);
  assert.equal((await f.installer.inventory()).plugins[0]?.signatureStatus, "verified");
  const registry = await f.registry(), metadata = f.metadata(old.signature);
  const nonce = await f.runtime.call(f.id, "nonce");
  assert.deepEqual(await f.installer.preinstall(f.bundle), []);
  await assert.rejects(f.installer.install(next.source, next.signature), { code: "CONFLICT" });
  assert.equal(await f.registry(), registry);
  assert.deepEqual(JSON.parse(await readFile(metadata, "utf8")), old.signature);
  assert.equal(await f.runtime.call(f.id, "nonce"), nonce);
  assert.equal(await f.runtime.call(f.id, "probe"), "old");
});

test("bundled rekey leaves invalid metadata and archive conflicts unchanged on manual install", async t => {
  const f = await setupRekey(t), old = await f.packOld();
  await f.installer.install(old.source, old.signature);
  const { installer, runtime } = await f.rotate();
  const next = await f.packNew();
  const registry = await f.registry();
  await assert.rejects(installer.install(next.source, next.signature), { code: "CONFLICT" });
  const same = await f.resign(old);
  assert.equal((await installer.install(same.source, same.signature))?.sha256, old.signature.sha256);
  assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, "invalid");
  assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), old.signature);
  assert.equal(await f.registry(), registry);
  assert.equal(await runtime.call(f.id, "probe"), "old");
});

test("bundled rekey never refreshes a third-party release", async t => {
  const f = await setupRekey(t, "example.test-rekey"), old = await f.packOld(), next = await f.packNew();
  await f.installer.trust(f.id, publicPem(f.oldKey.publicKey));
  await f.installer.install(old.source, old.signature);
  const { installer, runtime } = await f.rotate();
  await installer.untrust(f.id);
  await installer.trust(f.id, publicPem(f.newKey.publicKey));
  assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, "invalid");
  const registry = await f.registry();
  assert.equal(await installer.install(next.source, next.signature, false, true), undefined);
  assert.deepEqual(await installer.preinstall(f.bundle), []);
  assert.equal(await f.registry(), registry);
  assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), old.signature);
  assert.equal(await runtime.call(f.id, "probe"), "old");
});

test("bundled rekey honors dismissal with and without an installed release", async t => {
  for (const installed of [true, false]) await t.test(installed ? "installed" : "uninstalled", async t => {
    const f = await setupRekey(t), old = await f.packOld();
    await f.installer.install(old.source, old.signature);
    if (installed) await writeFile(join(f.home, "bundled-dismissed.json"), JSON.stringify([f.id]));
    else await f.installer.uninstall(f.id);
    const { installer } = await f.rotate();
    const registry = await f.registry();
    assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, installed ? "invalid" : undefined);
    const next = await f.packNew();
    assert.deepEqual(await installer.preinstall(f.bundle), []);
    assert.equal(await f.registry(), registry);
    if (installed) assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), old.signature);
    else {
      assert.deepEqual((await installer.inventory()).plugins, [{
        id: f.id, name: f.id, activeVersion: next.signature.version, activeTarget: next.signature.target, source: "available",
        state: "available", enabled: false, versions: [], publisher: "official", signatureStatus: "bundled",
      }]);
      await assert.rejects(lstat(f.directory(next.signature)), { code: "ENOENT" });
      assert.equal((await installer.installBundled(f.id))?.version, next.signature.version);
    }
  });
});

test("bundled rekey leaves an older installed version untouched", async t => {
  const f = await setupRekey(t), old = await f.packOld(), active = await f.packOld("1.1.0");
  await f.installer.install(old.source, old.signature);
  await f.installer.install(active.source, active.signature);
  const { installer } = await f.rotate();
  const registry = await f.registry();
  const next = await f.packNew();
  assert.deepEqual(await installer.preinstall(f.bundle), []);
  await assert.rejects(installer.install(next.source, next.signature), {
    code: "FAILED_PRECONDITION", details: { code: "PLUGIN_DOWNGRADE_BLOCKED" },
  });
  assert.equal((await installer.inventory()).plugins[0]?.activeVersion, "1.1.0");
  assert.equal(await f.registry(), registry);
  assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), old.signature);
  assert.deepEqual(JSON.parse(await readFile(f.metadata(active.signature), "utf8")), active.signature);
});

test("bundled rekey requires the exact active target", async t => {
  const f = await setupRekey(t), old = await f.packOld();
  await f.installer.install(old.source, old.signature);
  const active = await signArchive(old.source, old.signature, f.oldKey.privateKey, platformTarget);
  const retained = await f.runtime.lease(f.id);
  try {
    await f.installer.install(active.source, active.signature);
  } finally { retained.release(); }
  const { installer } = await f.rotate();
  const initial = (await installer.inventory()).plugins[0];
  assert.equal(initial?.signatureStatus, "invalid");
  assert.deepEqual(initial?.versions.map(v => [v.version, v.target, v.active]), [
    ["1.0.0", "any", false],
    ["1.0.0", platformTarget, true],
  ]);
  const registry = await f.registry();
  await f.resign(old);
  assert.deepEqual(await installer.preinstall(f.bundle), []);
  assert.equal((await installer.inventory()).plugins[0]?.activeTarget, platformTarget);
  assert.equal(await f.registry(), registry);
  assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), old.signature);
  assert.deepEqual(JSON.parse(await readFile(f.metadata(active.signature), "utf8")), active.signature);
});

test("bundled rekey verifies the current signature and archive digest before mutating the release", async t => {
  const f = await setupRekey(t), old = await f.packOld();
  await f.installer.install(old.source, old.signature);
  const { installer, runtime } = await f.rotate();
  const registry = await f.registry(), nonce = await runtime.call(f.id, "nonce");
  const wrongKey = await f.packNew("1.0.0", f.oldKey.privateKey);
  await assert.rejects(installer.install(wrongKey.source, wrongKey.signature, false, true), {
    code: "FORBIDDEN", details: { code: "PLUGIN_SIGNATURE_INVALID" },
  });
  const next = await f.resign(old);
  await appendFile(next.source, "changed archive");
  await assert.rejects(installer.install(next.source, next.signature, false, true), {
    code: "FORBIDDEN", details: { code: "PLUGIN_DIGEST_MISMATCH" },
  });
  assert.equal((await installer.inventory()).plugins[0]?.signatureStatus, "invalid");
  assert.deepEqual(JSON.parse(await readFile(f.metadata(old.signature), "utf8")), old.signature);
  assert.equal(await f.registry(), registry);
  assert.equal(await runtime.call(f.id, "nonce"), nonce);
  assert.equal(await runtime.call(f.id, "probe"), "old");
});
