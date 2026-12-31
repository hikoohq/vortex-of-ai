import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { releaseStatement, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR } from "../../packages/ai-law-contracts/dist/plugin.js";
import { verifyReleaseDir } from "./publish-release.mjs";
import { APPS } from "./release-catalog.mjs";
import { packPluginPayload, stapleWithRetry } from "./sign-and-pack-release.mjs";

const assembler = fileURLToPath(new URL("./assemble-release.mjs", import.meta.url));
const signer = fileURLToPath(new URL("./sign-and-pack-release.mjs", import.meta.url));
const skyRequire = createRequire(new URL("../../packages/ai-sky-shell/package.json", import.meta.url));
const { create, extract, list } = createRequire(new URL("../../packages/ai-tide-core/package.json", import.meta.url))("tar");
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function makePlugin(root, pluginId, { adapter = false, harness = false } = {}) {
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules"));
  await symlink(dirname(skyRequire.resolve("esbuild/package.json")), join(root, "node_modules", "esbuild"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: pluginId, version: "1.2.3", type: "module" }));
  await writeFile(join(root, "plugin.json"), JSON.stringify({
    id: pluginId, name: pluginId, version: "1.2.3", manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR, kind: adapter ? "harness-adapter" : "composite",
    ...(harness ? { privileges: ["harness"] } : {}),
  }));
  await writeFile(join(root, "src", "index.ts"), "export const fixture = 1;\n");
  return root;
}

test("unsigned stage signs each plugin and injects the same verified bytes into six application layouts", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "Hikoo release workspace ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, "unsigned");
  const runnerTemp = join(root, "sign runner temp");
  const shipped = join(root, "release");
  const market = join(root, "workspace", "market-of-ai", "plugins", "harness-adapters");
  await mkdir(runnerTemp);
  await mkdir(join(market, "fixture-shared-core"), { recursive: true });
  await writeFile(join(market, "fixture-shared-core", "package.json"), "{}");
  const adapter = "vortex.adapter.release-fixture";
  const dirs = [await makePlugin(join(market, "fixture-adapter"), adapter, { adapter: true })];
  for (const name of ["wechat", "lark", "dingtalk", "discord", "line", "slack", "telegram", "wecom", "whatsapp"]) {
    dirs.push(await makePlugin(join(root, name), "hikoo.channel-" + name));
  }
  for (const app of APPS.filter(app => app.pluginId)) {
    const dir = await makePlugin(join(root, app.appCode), app.pluginId, { harness: ["sub-gateway", "sub-session"].includes(app.appCode) });
    const manifest = await readJson(join(dir, "plugin.json"));
    // The release packer includes standalones' real UI entry files in the plugin archive.
    await mkdir(join(dir, "ui"));
    for (const file of ["index.html", "styles.css", "app.js"]) await writeFile(join(dir, "ui", file), "fixture");
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ ...manifest, ui: { modes: ["standalone"] } }));
    dirs.push(dir);
  }

  const preload = join(root, "native-build-boundaries.mjs");
  await writeFile(preload, String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const { execFileSync, spawnSync } = childProcess;
const { writeFile } = fs;
fs.writeFile = (path, ...args) => {
  assert.notEqual(path, join(process.env.RUNNER_TEMP, "release-key.pem"), "signer must not write a release key file");
  return writeFile(path, ...args);
};
childProcess.execFileSync = (command, args, options) => {
  if (args.includes("pack:desktop")) {
    const option = name => args[args.indexOf(name) + 1];
    assert.ok(args.includes("--unsigned"));
    assert.ok(!args.includes("--key") && !args.includes("--bundled"));
    const name = option("--name");
    const desktop = join(option("--out"), name + "-linux-x64");
    mkdirSync(join(desktop, "resources", "app.asar.unpacked"), { recursive: true });
    writeFileSync(join(desktop, name), "fixture executable\n", { mode: 0o755 });
    writeFileSync(join(desktop, "resources", "app.asar"), "original ASAR\n");
    writeFileSync(join(desktop, "resources", "app.asar.unpacked", "daemon-entry.mjs"), "original daemon bytes\n");
    return desktop + "\n";
  }
  if (args.at(-1) === "build") {
    appendFileSync(process.env.FIXTURE_BUILDS, basename(options.cwd) + "\n");
    return "";
  }
  return execFileSync(command, args, options);
};
childProcess.spawnSync = (command, args, options) => {
  if (command === "dpkg-deb") {
    const root = args.at(-2);
    // Only the native dpkg tool is substituted. The actual Node installer builds this directory.
    assert.ok(existsSync(join(root, "DEBIAN", "control")));
    assert.equal(existsSync(join(process.env.RUNNER_TEMP, "release-key.pem")), process.env.FIXTURE_PRESET_RELEASE_KEY === "1");
    assert.equal(process.env.HIKOO_RELEASE_PRIVATE_KEY_PEM, undefined);
    for (const name of ["MACOS_CERTIFICATE_P12", "HIKOO_RELEASE_APP_PRIVATE_KEY"]) {
      assert.ok(!Object.hasOwn(options.env, name), command + " must not receive " + name);
    }
    writeFileSync(args.at(-1), readFileSync(join(root, "DEBIAN", "control")));
    return { status: 0 };
  }
  if (args?.[0] === "dpkg-deb" && ["which", "where"].includes(command)) return { status: 0 };
  return spawnSync(command, args, options);
};
syncBuiltinESMExports();
`);
  const fakePnpm = join(root, "fixture pnpm.cjs");
  await writeFile(fakePnpm, "");
  const builds = join(root, "builds.txt");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(HIKOO_RELEASE_|HIKOO_WIN_SIGN_COMMAND|WIN_CSC_|MACOS_|APPLE_)/.test(name)));
  Object.assign(env, { npm_execpath: fakePnpm, RUNNER_TEMP: runnerTemp, FIXTURE_BUILDS: builds, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href });
  const assemble = args => spawnSync(process.execPath, [assembler, "--stage-unsigned", "--apps", "all",
    "--platform", "linux", "--arch", "x64", "--out", stage, "--workspace", join(root, "workspace"),
    ...dirs.flatMap(dir => ["--plugin", dir]), ...args], { env, encoding: "utf8" });

  const rejectsKey = assemble(["--key", join(root, "fixture private.pem")]);
  assert.equal(rejectsKey.status, 1, rejectsKey.stderr);
  assert.match(rejectsKey.stderr, /without signing keys/);
  const built = assemble([]);
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  assert.equal((await readFile(builds, "utf8")).split(/\r?\n/)[0], "fixture-shared-core");
  const unsigned = await readJson(join(stage, "unsigned-stage.json"));
  assert.deepEqual(unsigned.apps[0].pluginIds.filter(id => id.startsWith("hikoo.channel-")).sort(),
    ["hikoo.channel-lark", "hikoo.channel-wechat"]);
  for (const { archive } of unsigned.plugins) assert.deepEqual(await readdir(dirname(join(stage, archive))), [basename(archive)]);

  const transfer = join(root, "unsigned-stage.tar");
  await create({ cwd: stage, file: transfer, portable: true }, ["unsigned-stage.json", "plugins", "desktop"]);
  const downloaded = join(runnerTemp, "downloaded stage");
  await mkdir(downloaded);
  await extract({ cwd: downloaded, file: transfer, strict: true });

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const publicFile = join(root, "fixture public.pem");
  const wrongFile = join(root, "wrong public.pem");
  await writeFile(publicFile, pem);
  await writeFile(wrongFile, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const signEnv = { ...env, HIKOO_RELEASE_PRIVATE_KEY_PEM: privatePem,
    MACOS_CERTIFICATE_P12: "fixture", HIKOO_RELEASE_APP_PRIVATE_KEY: "fixture" };
  const keyPath = join(runnerTemp, "release-key.pem");
  const sign = (out, credentials, ...args) => spawnSync(process.execPath, [signer, "--stage", downloaded, "--out", out, ...args],
    { env: credentials, encoding: "utf8" });

  const wrong = sign(shipped, signEnv, "--pub", wrongFile);
  assert.equal(wrong.status, 1, wrong.stderr);
  assert.match(wrong.stderr, /matching Ed25519 keypair/);
  await assert.rejects(stat(shipped), { code: "ENOENT" });
  await assert.rejects(stat(keyPath), { code: "ENOENT" });

  const signed = sign(shipped, signEnv, "--pub", publicFile);
  assert.ifError(signed.error);
  assert.equal(signed.status, 0, signed.stderr);
  await assert.rejects(stat(keyPath), { code: "ENOENT" });
  const sharedSignature = new Map();
  for (const app of APPS) {
    const release = join(shipped, app.appCode);
    await verifyReleaseDir(release, { requireChecksums: true });
    const manifest = await readJson(join(release, "release-manifest.json"));
    const installer = manifest.desktop.artifacts.find(artifact => artifact.format === "tar.gz");
    assert.ok(installer && !installer.signed && !installer.notarized);
    const extracted = await mkdtemp(join(root, "installer "));
    await extract({ cwd: extracted, file: join(release, installer.path), strict: true });
    const resources = join(extracted, "app", "resources");
    assert.deepEqual(await readFile(join(resources, "official-key.pem")), Buffer.from(pem));
    assert.equal(await readFile(join(resources, "app.asar"), "utf8"), "original ASAR\n");
    assert.equal(await readFile(join(resources, "app.asar.unpacked", "daemon-entry.mjs"), "utf8"), "original daemon bytes\n");
    const bundled = join(resources, "bundled-plugins");
    if (!app.pluginId) for (const { archive, pluginId } of unsigned.plugins) {
      if (unsigned.apps[0].pluginIds.includes(pluginId)) continue;
      await assert.rejects(stat(join(bundled, basename(archive))), { code: "ENOENT" });
      for (const suffix of ["", ".signature.json", ".sha256"]) await stat(join(release, archive + suffix));
    }
    assert.deepEqual((await readJson(join(bundled, "manifest.json"))).releases,
      manifest.plugins.map(({ archive }) => basename(archive)).sort());
    for (const plugin of manifest.plugins) {
      const archive = await readFile(join(bundled, basename(plugin.archive)));
      const signature = await readFile(join(bundled, basename(plugin.signaturePath)));
      const signed = JSON.parse(signature);
      assert.equal(signed.sha256, digest(archive));
      assert.ok(verify(null, Buffer.from(releaseStatement(signed)), publicKey, Buffer.from(signed.signature, "base64")));
      assert.deepEqual(signature, await readFile(join(release, plugin.signaturePath)));
      if (sharedSignature.has(plugin.pluginId)) assert.deepEqual(signature, sharedSignature.get(plugin.pluginId));
      sharedSignature.set(plugin.pluginId, signature);
    }
    assert.deepEqual(manifest.plugins.map(({ pluginId }) => pluginId), unsigned.apps.find(item => item.appCode === app.appCode).pluginIds);
    t.diagnostic(app.appCode + ": Ed25519 verified, publication checksums verified, ASAR bytes unchanged");
  }

  const ephemeralOut = join(root, "ephemeral");
  const ephemeral = sign(ephemeralOut, env, "--ephemeral-key");
  assert.equal(ephemeral.status, 0, ephemeral.stderr);
  await verifyReleaseDir(join(ephemeralOut, "desktop-main"), { requireChecksums: true });
  const main = join(ephemeralOut, "desktop-main");
  const installer = (await readJson(join(main, "release-manifest.json"))).desktop.artifacts.find(a => a.format === "tar.gz");
  const extracted = await mkdtemp(join(root, "ephemeral-app-"));
  await extract({ cwd: extracted, file: join(main, installer.path), strict: true });
  const resources = join(extracted, "app", "resources");
  assert.equal((await readJson(join(resources, "release-key.json"))).releaseKeyMode, "ephemeral");
  const [archive] = (await readJson(join(resources, "bundled-plugins", "manifest.json"))).releases;
  const release = await readJson(join(resources, "bundled-plugins", archive + ".signature.json"));
  assert.ok(verify(null, Buffer.from(releaseStatement(release)), await readFile(join(resources, "official-key.pem")),
    Buffer.from(release.signature, "base64")));
  await assert.rejects(stat(keyPath), { code: "ENOENT" });

  const presetOut = join(root, "preset");
  await writeFile(keyPath, privatePem, { flag: "wx", mode: 0o600 });
  const preset = sign(presetOut, { ...env, FIXTURE_PRESET_RELEASE_KEY: "1" }, "--pub", publicFile);
  assert.equal(preset.status, 0, preset.stderr);
  await verifyReleaseDir(join(presetOut, "desktop-main"), { requireChecksums: true });
  assert.ok((await readFile(keyPath, "utf8")) === privatePem, "the caller's preset release key stays intact");
});

test("stapler retries a generic Error 65 on the same artifact", async () => {
  const artifact = join("unsigned", "Test App.app");
  const calls = [], waits = [];
  await stapleWithRetry(artifact, {
    async run(command, args) {
      calls.push([command, ...args]);
      if (calls.length === 1) throw Object.assign(
        new Error(`Command failed: ${command} ${args.join(" ")}\nThe staple and validate action failed! Error 65.`), { code: 65 });
    },
    sleep: ms => waits.push(ms),
  });
  assert.deepEqual(calls, Array(2).fill(["xcrun", "stapler", "staple", artifact]));
  assert.deepEqual(waits, [4_000]);
});

test("stapler propagates the fifth failure without another delay", async () => {
  const waits = [];
  let calls = 0, last;
  await assert.rejects(stapleWithRetry("Test.dmg", {
    async run() { calls++; last = Object.assign(new Error("Error 65"), { code: 65 }); throw last; },
    sleep: ms => waits.push(ms),
  }), error => error === last);
  assert.equal(calls, 5);
  assert.deepEqual(waits, [4_000, 8_000, 16_000, 32_000]);
});

test("stapler fails immediately for non-65 and explicit local failures", async t => {
  for (const error of [{ code: 66 }, { code: 65, stderr: "Permission denied" }]) {
    const run = t.mock.fn(async () => { throw error; });
    await assert.rejects(stapleWithRetry("Test.dmg", { run, sleep: assert.fail }), caught => caught === error);
    assert.equal(run.mock.callCount(), 1);
  }
});

test("native plugin payload is deterministically repacked as USTAR with executable mode preserved", async t => {
  const root = await mkdtemp(join(tmpdir(), "Hikoo USTAR "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = join(root, "payload"), dist = join(payload, "dist");
  await mkdir(dist, { recursive: true });
  const helper = join(dist, "hikoo-ax-helper");
  await writeFile(helper, "helper bytes", { mode: 0o755 });
  await writeFile(join(payload, "plugin.json"), "{}");
  const out = join(root, "one.tar.gz"), repeat = join(root, "two.tar.gz");
  await packPluginPayload(payload, out);
  await packPluginPayload(payload, repeat);
  const bytes = await readFile(out);
  assert.deepEqual(bytes, await readFile(repeat));
  assert.equal(gunzipSync(bytes).subarray(257, 263).toString(), "ustar\0");
  const entries = [];
  await list({ file: out, onReadEntry: entry => entries.push({ path: entry.path, type: entry.type, mode: entry.mode }) });
  assert.deepEqual(entries.map(entry => entry.type), ["Directory", "File", "File"]);
  if (process.platform !== "win32") {
    assert.equal(entries.find(entry => entry.path === "dist/hikoo-ax-helper").mode, 0o755);
  }
});
