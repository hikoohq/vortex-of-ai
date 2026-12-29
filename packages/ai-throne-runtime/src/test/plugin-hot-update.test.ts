import * as assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { create } from "tar";
import {
  THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT,
  canonicalHotUpdateJson, releaseStatement, type OfficialPluginHotUpdateEntry, type OfficialPluginHotUpdateManifest,
  type OfficialPluginWithdrawnEntry, type PluginManifest, type PluginHotUpdateRollbackNotice,
} from "@hikoo-core/ai-law-contracts";
import type { ThroneClient } from "../client.js";
import { PluginInstaller } from "../installer.js";
import { platformTarget } from "../installer-verify.js";
import { servicePaths } from "../local-security.js";
import { ThroneRuntime } from "../runtime.js";
import { sandbox, temporaryDirectory, writePluginFixture } from "./daemon-fixture.js";

const instant = "2026-12-29T00:00:00.000Z";
const digest = (body: Buffer | string) => createHash("sha256").update(body).digest("hex");
const newKeys = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { officialKey: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
};

function manifest(key: KeyObject, revision: number, entries: OfficialPluginHotUpdateEntry[] = [],
  withdrawn: OfficialPluginWithdrawnEntry[] = [], channel: "stable" | "beta" = "stable"): OfficialPluginHotUpdateManifest {
  const payload = { schemaVersion: 1 as const, channel, revision, generatedAt: instant,
    repo: "hikoohq/market-of-ai" as const, entries, withdrawn };
  const statement = ["hikoo-plugin-hot-update-manifest-v1", channel, revision, digest(canonicalHotUpdateJson(payload)), ""].join("\n");
  return { ...payload, signature: sign(null, Buffer.from(statement), key).toString("base64") };
}

async function pack(root: string, key: KeyObject, pluginId: string, version: string, options: {
  target?: string; native?: boolean; fields?: Partial<PluginManifest>; activate?: string; marker?: string;
} = {}) {
  const dir = await mkdtemp(join(root, "release-"));
  const marker = options.marker ?? version;
  await writePluginFixture(dir, { id: pluginId, version, ui: { entry: "ui/index.html" }, ...options.fields },
    options.activate ?? '() => ({ methods: { marker: () => ' + JSON.stringify(marker) +
      ', crash: () => { setTimeout(() => process.exit(7), 15); return true; } } })');
  await mkdir(join(dir, "ui"));
  await writeFile(join(dir, "ui", "index.html"), '<link rel="stylesheet" href="./style.css"><main data-version="' +
    marker + '"></main><script src="./app.js"></script>');
  await writeFile(join(dir, "ui", "app.js"), "document.title = " + JSON.stringify(marker));
  await writeFile(join(dir, "ui", "style.css"), "main { color: blue }");
  const contents = ["plugin.json", "index.mjs", "ui"];
  if (options.native) {
    await mkdir(join(dir, "dist"));
    await writeFile(join(dir, "dist", "hikoo-ax-helper"), "native fixture", { mode: 0o755 });
    contents.push("dist");
  }
  const source = dir + ".tar.gz";
  await create({ cwd: dir, file: source, gzip: true }, contents);
  const bytes = await readFile(source);
  const identity = { pluginId, version, target: options.target ?? "any", sha256: digest(bytes) };
  const signature = { ...identity, signature: sign(null, Buffer.from(releaseStatement(identity)), key).toString("base64") };
  await writeFile(source + ".signature.json", JSON.stringify(signature));
  const entry: OfficialPluginHotUpdateEntry = {
    ...signature, commitSha: "a".repeat(40), sizeBytes: bytes.length,
    downloadUrl: "http://127.0.0.1:1234/archive.tar.gz",
    releaseTag: "plugin-hot-" + pluginId + "-v" + version + "-aaaaaaaa", publishedAt: instant,
  };
  return { source, signature, entry };
}

async function setup(t: TestContext, version = "1.5.0", thinShellPort?: number) {
  const dirs = await sandbox(t);
  const keys = newKeys();
  const start = async (base = version) => {
    await (await dirs.start({ officialKey: keys.officialKey, version: base, allowLoopbackPluginHotUpdate: true, thinShellPort })).ready;
    return dirs.connect("control");
  };
  const client = await start();
  return { ...dirs, ...keys, start, client };
}

const detail = (code: string) => (error: unknown) => (error as { details?: { code?: string } })?.details?.code === code;
const sync = (client: ThroneClient, value: OfficialPluginHotUpdateManifest) =>
  client.syncPluginHotUpdateManifest({ channel: value.channel, manifest: value });
const commit = (client: ThroneClient, entry: OfficialPluginHotUpdateEntry, uiIdle = true) =>
  client.commitPluginHotUpdate({ pluginId: entry.pluginId, version: entry.version, target: entry.target, sha256: entry.sha256, uiIdle });

function waitEvent(client: ThroneClient, topic: string) {
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error("Missing daemon event " + topic)); }, 5_000);
    const off = client.onEvent((event, raw) => {
      if (event !== topic) return;
      clearTimeout(timer);
      off();
      resolve(raw);
    });
  });
}

test("signed manifest replay, equivocation and rollback withdrawals persist across daemon restarts", async t => {
  const f = await setup(t);
  const id = "hikoo.replay";
  const release = await pack(f.root, f.privateKey, id, "2.0.0-rc.1");
  const withdrawal: OfficialPluginWithdrawnEntry = { pluginId: id, version: "2.0.0-rc.1", sha256: release.entry.sha256,
    action: "rollback", rollbackToVersion: "1.0.0", reason: "Fixture withdrawal", withdrawnAt: instant };
  const valid = manifest(f.privateKey, 5, [release.entry], [withdrawal]);
  await assert.rejects(sync(f.client, { ...valid, generatedAt: "2026-12-30T00:00:00Z" }),
    detail("PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID"));
  for (const pluginId of ["vortex.core", "vortex.chase"])
    await assert.rejects(sync(f.client, manifest(f.privateKey, 5, [{ ...release.entry, pluginId }])),
      detail("PLUGIN_HOT_UPDATE_MANIFEST_INVALID"));
  const accepted = await sync(f.client, valid);
  assert.deepEqual(await sync(f.client, valid), accepted);
  await assert.rejects(sync(f.client, manifest(f.privateKey, 4)), detail("PLUGIN_HOT_UPDATE_MANIFEST_REPLAY"));
  await assert.rejects(sync(f.client, manifest(f.privateKey, 5)), detail("PLUGIN_HOT_UPDATE_MANIFEST_REPLAY"));
  await sync(f.client, manifest(f.privateKey, 1, [], [], "beta"));
  await sync(f.client, manifest(f.privateKey, 6));
  f.client.close();
  const client = await f.start();
  await assert.rejects(sync(client, valid), detail("PLUGIN_HOT_UPDATE_MANIFEST_REPLAY"));
  assert.deepEqual((await client.getPluginHotUpdateDaemonState()).withdrawals, [withdrawal]);
  const { privateRoot } = await servicePaths(f.home);
  const saved = JSON.parse(await readFile(join(privateRoot, "plugin-hot-update-state.json"), "utf8"));
  assert.equal(saved.stable.revision, 6);
  assert.equal(saved.beta.revision, 1);
});

test("hot staging rejects formal versions, invalid signatures, wrong protocol and missing native helpers", async t => {
  const f = await setup(t);
  const id = "vortex.native-fixture";
  const old = await pack(f.root, f.privateKey, id, "1.0.0", { target: platformTarget, native: true });
  const next = await pack(f.root, f.privateKey, id, "2.0.0-rc.1", { target: platformTarget });
  await f.client.installPlugin(old);
  const registry = await readFile(join(f.home, "registry.json"), "utf8");
  const bad = { ...next.entry, signature: sign(null, Buffer.from("different statement"), f.privateKey).toString("base64") };
  await sync(f.client, manifest(f.privateKey, 1, [bad]));
  await assert.rejects(f.client.stagePluginHotUpdate({ entry: bad, source: next.source }), detail("PLUGIN_SIGNATURE_INVALID"));
  const formal = await pack(f.root, f.privateKey, id, "2.0.0", { target: platformTarget });
  await assert.rejects(sync(f.client, manifest(f.privateKey, 2, [formal.entry])), detail("PLUGIN_HOT_UPDATE_MANIFEST_INVALID"));
  await assert.rejects(f.client.stagePluginHotUpdate(formal), { code: "INVALID_ARGUMENT" });
  const wrongProtocol = await pack(f.root, f.privateKey, id, "2.0.0-rc.2",
    { target: platformTarget, fields: { protocolMajor: 2 as PluginManifest["protocolMajor"] } });
  await sync(f.client, manifest(f.privateKey, 2, [wrongProtocol.entry]));
  await assert.rejects(f.client.stagePluginHotUpdate(wrongProtocol), { code: "INVALID_ARGUMENT" });
  await sync(f.client, manifest(f.privateKey, 3, [next.entry]));
  await assert.rejects(f.client.stagePluginHotUpdate({ entry: next.entry, source: next.source }), detail("PLUGIN_HOT_UPDATE_NATIVE_HELPER"));
  assert.equal(await readFile(join(f.home, "registry.json"), "utf8"), registry);
  assert.equal(await f.client.call(id, "marker", {}), "1.0.0");
  const unrequested = await pack(f.root, f.privateKey, "hikoo.channel-telegram", "1.1.0-rc.1");
  await sync(f.client, manifest(f.privateKey, 4, [unrequested.entry]));
  await assert.rejects(f.client.stagePluginHotUpdate(unrequested), detail("PLUGIN_HOT_UPDATE_PLAN_STALE"));
});

test("withdrawal without an entry rolls back through admission and stops a previously staged release", async t => {
  const f = await setup(t);
  const id = "hikoo.withdrawal";
  const old = await pack(f.root, f.privateKey, id, "1.0.0");
  const installed = await pack(f.root, f.privateKey, id, "1.4.0-rc.1");
  const next = await pack(f.root, f.privateKey, id, "2.0.0-rc.1");
  await f.client.installPlugin(old);
  await f.client.installPlugin(installed);
  await sync(f.client, manifest(f.privateKey, 1, [next.entry]));
  await f.client.stagePluginHotUpdate(next);
  assert.equal((await commit(f.client, next.entry, false)).blockedReasons[0], "dirty-view");
  assert.equal(await f.client.call(id, "marker", {}), "1.4.0-rc.1");
  const withdrawal: OfficialPluginWithdrawnEntry = { pluginId: id, version: installed.entry.version,
    action: "rollback", rollbackToVersion: old.entry.version, reason: "Fixture withdrawal", withdrawnAt: instant };
  await sync(f.client, manifest(f.privateKey, 2, [], [withdrawal]));
  await assert.rejects(commit(f.client, next.entry), detail("PLUGIN_HOT_UPDATE_PLAN_STALE"));
  const apply = (uiIdle: boolean) => f.client.applyWithdrawnPluginRollback({
    pluginId: id, version: installed.entry.version, uiIdle, uiBlockReasons: uiIdle ? [] : ["dirty-view"],
  });
  assert.deepEqual(await apply(false), { applied: false, blockedReasons: ["dirty-view"] });
  assert.equal(await f.client.call(id, "marker", {}), "1.4.0-rc.1");
  const event = waitEvent(f.client, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT);
  assert.deepEqual(await apply(true), { applied: true, blockedReasons: [], version: "1.0.0" });
  assert.equal((await event as PluginHotUpdateRollbackNotice).reason, "withdrawn-rollback");
  const info = (await f.client.getPluginHotUpdateDaemonState()).plugins.find(row => row.pluginId === id);
  assert.equal(info?.active?.version, "1.0.0");
  assert.equal(info?.staged, undefined);
  assert.equal(info?.quarantinedReleases[0].sha256, installed.entry.sha256);
  await assert.rejects(stat(join(f.home, "plugins", id, "2.0.0-rc.1", "any")), { code: "ENOENT" });
});

function rawGet(origin: string, path: string, token: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    request(origin + "/", { path, headers: { "X-Hikoo-Thin-Shell-Token": token } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
}

test("thin shell refreshes active HTML, JS and CSS, then follows an exact mount watchdog rollback", async t => {
  const f = await setup(t, "1.5.0", 0);
  const id = "hikoo.thin-fixture";
  const old = await pack(f.root, f.privateKey, id, "1.0.0");
  const next = await pack(f.root, f.privateKey, id, "2.0.0-rc.1");
  await f.client.installPlugin(old);
  const info = await f.client.getThinShellInfo();
  assert.equal(info.enabled, true);
  assert.match(info.origin!, /^http:\/\/127\.0\.0\.1:\d+$/);
  const { origin, token } = info as { origin: string; token: string };
  const headers = { "X-Hikoo-Thin-Shell-Token": token };
  const catalog = origin + "/thin-shell/plugins";
  assert.equal((await fetch(catalog)).status, 401);
  assert.equal((await fetch(catalog, { headers: { "X-Hikoo-Thin-Shell-Token": "0".repeat(64) } })).status, 403);
  assert.equal((await fetch(origin + "/plugins.install", { headers })).status, 404);
  assert.equal((await fetch(catalog, { method: "POST", headers })).status, 405);
  const listing = async () => (await (await fetch(catalog, { headers })).json() as
    Array<{ id: string; entryPath: string; version: string; mountKey: string }>).find(row => row.id === id)!;
  const prior = await listing();
  const entry = origin + prior.entryPath;
  const page = await fetch(entry + "?token=" + token);
  assert.equal(page.headers.get("cache-control"), "no-cache, must-revalidate");
  assert.equal(page.headers.get("etag"), '"' + prior.version + "+" + prior.mountKey + '"');
  assert.equal(page.headers.get("x-hikoo-plugin-version"), "1.0.0");
  assert.match(page.headers.get("content-security-policy")!, /script-src 'self'/);
  assert.match(await page.text(), /data-version="1.0.0"/);
  const cookie = page.headers.get("set-cookie")!.split(";")[0];
  const js = new URL("./app.js", entry), css = new URL("./style.css", entry);
  assert.match(await (await fetch(js, { headers: { cookie } })).text(), /1\.0\.0/);
  assert.match(await (await fetch(css, { headers: { cookie } })).text(), /color: blue/);
  assert.equal(await rawGet(origin, "/thin-shell/plugins/" + id + "/ui/%2e%2e/plugin.json", token), 403);
  const oldRoot = join(f.home, "plugins", id, "1.0.0", "any");
  await symlink("../plugin.json", join(oldRoot, "ui", "linked.json"));
  assert.equal((await fetch(new URL("linked.json", entry), { headers })).status, 403);
  assert.equal((await fetch(entry, { headers: { ...headers, "If-None-Match": page.headers.get("etag")! } })).status, 304);

  await sync(f.client, manifest(f.privateKey, 1, [next.entry]));
  await f.client.stagePluginHotUpdate(next);
  assert.equal((await commit(f.client, next.entry)).applied, true);
  const current = await listing();
  assert.notEqual(current.mountKey, prior.mountKey);
  assert.equal(current.entryPath, prior.entryPath);
  assert.equal((await fetch(entry, { headers })).headers.get("x-hikoo-plugin-version"), "2.0.0-rc.1");
  assert.match(await (await fetch(js, { headers: { cookie } })).text(), /2\.0\.0/);
  assert.equal(await f.client.reportPluginUiHealth({ pluginId: id, mountKey: prior.mountKey, healthy: false }), false);
  assert.equal((await stat(oldRoot)).isDirectory(), true);
  assert.equal(await f.client.reportPluginUiHealth({
    pluginId: id, mountKey: current.mountKey, healthy: false, reason: "load-failed",
  }), true);
  assert.equal((await listing()).version, "1.0.0");
  assert.match(await (await fetch(js, { headers: { cookie } })).text(), /1\.0\.0/);

  const repaired = await pack(f.root, f.privateKey, id, "2.0.0-rc.1", { marker: "2.0.0-repaired" });
  await sync(f.client, manifest(f.privateKey, 2, [repaired.entry]));
  await f.client.stagePluginHotUpdate(repaired);
  assert.equal((await commit(f.client, repaired.entry)).applied, true);
  const repair = await listing();
  assert.notEqual(repair.mountKey, current.mountKey);
  const staleEtag = '"' + current.version + "+" + current.mountKey + '"';
  const repairedAsset = await fetch(js, { headers: { cookie, "If-None-Match": staleEtag } });
  assert.equal(repairedAsset.status, 200);
  assert.match(await repairedAsset.text(), /2\.0\.0-repaired/);
  assert.equal(await f.client.reportPluginUiHealth({ pluginId: id, mountKey: current.mountKey, healthy: false }), false);
  assert.equal((await listing()).mountKey, repair.mountKey);
});

test("a failed handshake quarantines one digest, then worker exit and restart recover the previous release", async t => {
  const f = await setup(t);
  const id = "hikoo.watchdog";
  const old = await pack(f.root, f.privateKey, id, "1.0.0");
  const bad = await pack(f.root, f.privateKey, id, "2.0.0-rc.1", { activate: "() => { throw Error('activation failed'); }" });
  const fixed = await pack(f.root, f.privateKey, id, "2.0.0-rc.1", { marker: "different digest" });
  await f.client.installPlugin(old);
  await sync(f.client, manifest(f.privateKey, 1, [bad.entry]));
  await f.client.stagePluginHotUpdate(bad);
  await assert.rejects(commit(f.client, bad.entry), detail("PLUGIN_HOT_UPDATE_QUARANTINED"));
  await assert.rejects(f.client.stagePluginHotUpdate(bad), detail("PLUGIN_HOT_UPDATE_QUARANTINED"));
  const failed = await f.client.getPluginHotUpdateDaemonState();
  assert.equal(failed.recentRollbacks.length, 0);
  assert.equal(failed.plugins.find(row => row.pluginId === id)?.active?.version, "1.0.0");

  await sync(f.client, manifest(f.privateKey, 2, [fixed.entry]));
  await f.client.stagePluginHotUpdate(fixed);
  assert.equal((await commit(f.client, fixed.entry)).applied, true);
  const event = waitEvent(f.client, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT);
  assert.equal(await f.client.call(id, "crash", {}), true);
  assert.equal((await event as PluginHotUpdateRollbackNotice).reason, "watchdog-exit");
  assert.equal(await f.client.call(id, "marker", {}), "1.0.0");

  const newest = await pack(f.root, f.privateKey, id, "3.0.0-rc.1");
  await sync(f.client, manifest(f.privateKey, 3, [newest.entry]));
  await f.client.stagePluginHotUpdate(newest);
  assert.equal((await commit(f.client, newest.entry)).applied, true);
  f.client.close();
  const afterRestart = await f.start();
  assert.equal(await afterRestart.call(id, "marker", {}), "1.0.0");
  assert.equal((await afterRestart.getPluginHotUpdateDaemonState()).recentRollbacks[0].reason, "watchdog-restart-recovery");
});

test("a higher revision during candidate preparation fences registry publication and releases admission", { timeout: 10_000 }, async t => {
  const root = await temporaryDirectory(t, "hot-fence-");
  const { privateKey, officialKey } = newKeys();
  const id = "hikoo.commit-fence", home = join(root, "home");
  const runtime = new ThroneRuntime({ rootDir: home });
  let prepareStarted!: () => void;
  const preparing = new Promise<void>(resolve => { prepareStarted = resolve; });
  let resume!: () => void;
  const prepared = new Promise<void>(resolve => { resume = resolve; });
  const installer = new PluginInstaller(runtime, join(root, "private"), officialKey, async candidate => {
    if (candidate.version === "2.0.0-rc.1") { prepareStarted(); await prepared; }
    return () => {};
  }, undefined, undefined, undefined, undefined, { allowLoopbackHttp: true });
  t.after(async () => { resume(); installer.disposeHotUpdates(); await runtime.stopAll(); });
  await installer.load();
  const old = await pack(root, privateKey, id, "1.0.0");
  const candidate = await pack(root, privateKey, id, "2.0.0-rc.1");
  await installer.install(old.source, old.signature);
  await installer.syncPluginHotUpdateManifest("stable", manifest(privateKey, 1, [candidate.entry]));
  await installer.stagePluginHotUpdate(candidate.entry, candidate.source);
  const staging = assert.rejects(installer.commitPluginHotUpdate({ ...candidate.signature, uiIdle: true }),
    detail("PLUGIN_HOT_UPDATE_PLAN_STALE"));
  try {
    await preparing;
    assert.deepEqual(await installer.checkPluginSwitchAdmission({ pluginId: id, uiIdle: true }), { idle: false, reasons: ["switching"] });
    await assert.rejects(runtime.call(id, "marker"), { code: "UNAVAILABLE" });
    const signal = new AbortController();
    try {
      await Promise.race([
        installer.syncPluginHotUpdateManifest("stable", manifest(privateKey, 2)),
        delay(1_000, undefined, { signal: signal.signal }).then(() => { assert.fail("Manifest sync waited on preparation"); }),
      ]);
    } finally {
      signal.abort();
    }
  } finally {
    resume();
  }
  await staging;
  assert.equal(await runtime.call(id, "marker"), "1.0.0");
  const row = (await installer.getPluginHotUpdateDaemonState()).plugins.find(plugin => plugin.pluginId === id)!;
  assert.equal(row.active?.version, "1.0.0");
  assert.deepEqual(row.quarantinedReleases, []);
  for (let i = 0; i < 50 && await stat(join(home, "plugins", id, "2.0.0-rc.1", "any")).catch(() => undefined); i++) await delay(10);
  await assert.rejects(stat(join(home, "plugins", id, "2.0.0-rc.1", "any")), { code: "ENOENT" });
});

test("a promoted RC survives older bundled preinstall and the same-line formal bundle takes precedence", async t => {
  const root = await temporaryDirectory(t, "hot-cold-");
  const home = join(root, "home"), privateRoot = join(root, "private");
  const baseline = join(root, "baseline"), formal = join(root, "formal");
  await Promise.all([mkdir(baseline), mkdir(formal)]);
  const { privateKey, officialKey } = newKeys();
  const id = "hikoo.hot-cold";
  await pack(baseline, privateKey, id, "0.1.11");
  await pack(formal, privateKey, id, "0.1.12");
  const rc = await pack(root, privateKey, id, "0.1.12-rc.1");
  const open = async () => {
    const runtime = new ThroneRuntime({ rootDir: home });
    const installer = new PluginInstaller(runtime, privateRoot, officialKey, undefined, undefined, undefined, undefined,
      undefined, { allowLoopbackHttp: true, observationMs: 60 });
    const close = async () => { installer.disposeHotUpdates(); await runtime.stopAll(); };
    t.after(close);
    await installer.load();
    return { runtime, installer, close };
  };
  let active = await open();
  await active.installer.syncPluginHotUpdateManifest("stable", manifest(privateKey, 1, [rc.entry]));
  await active.installer.stagePluginHotUpdate(rc.entry, rc.source);
  const observed = new Promise(resolve => active.runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, resolve));
  const result = await active.installer.commitPluginHotUpdate({ ...rc.signature, uiIdle: true });
  assert.equal(result.applied, true);
  assert.deepEqual(await observed, { pluginId: id, version: "0.1.12-rc.1" });
  const sidecar = join(home, "plugins", id, "0.1.12-rc.1", "any", ".hikoo-release.json");
  assert.deepEqual(JSON.parse(await readFile(sidecar, "utf8")), rc.signature);
  await active.close();

  active = await open();
  assert.deepEqual(await active.installer.preinstall(baseline), []);
  assert.ok((await active.installer.getPluginHotUpdateDaemonState()).plugins
    .find(row => row.pluginId === id)?.versions.some(row => row.version === "0.1.11"));
  assert.equal(await active.runtime.call(id, "marker"), "0.1.12-rc.1");
  await active.installer.syncPluginHotUpdateManifest("stable", manifest(privateKey, 2));
  assert.equal(await active.runtime.call(id, "marker"), "0.1.12-rc.1");
  assert.deepEqual(await active.installer.preinstall(formal), [id]);
  assert.equal(await active.runtime.call(id, "marker"), "0.1.12");
});

test("gateway switches on the same TCP port and restores its previous listener on handshake failure", async t => {
  const root = await temporaryDirectory(t, "hot-gateway-");
  const { privateKey, officialKey } = newKeys();
  const id = "hikoo.gate-of-ai", config = join(root, "gateway-port");
  const runtime = new ThroneRuntime({ rootDir: join(root, "home") });
  let activity: import("@hikoo-core/ai-law-contracts").PluginHotUpdateBlockReason[] = [];
  const installer = new PluginInstaller(runtime, join(root, "private"), officialKey, undefined, undefined, undefined,
    undefined, undefined, { allowLoopbackHttp: true, observationMs: 50, checkActivity: () => activity });
  t.after(async () => { installer.disposeHotUpdates(); await runtime.stopAll(); });
  await installer.load();
  const writeGateway = (version: string, fail?: boolean) => pack(root, privateKey, id, version, { activate:
    "async () => { " +
    "const fs = await import('node:fs/promises'); const http = await import('node:http'); " +
    "const configured = await fs.readFile(" + JSON.stringify(config) + ", 'utf8').then(Number, () => 0); " +
    "const server = http.createServer((req, res) => res.end(" + JSON.stringify(version) + ")); " +
    "const bind = port => new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); }); " +
    "let portFallback = false; try { await bind(configured); } catch (error) { portFallback = true; await bind(0); } " +
    "const actualPort = server.address().port; const configuredPort = configured || actualPort; " +
    "if (!configured) await fs.writeFile(" + JSON.stringify(config) + ", String(configuredPort)); " +
    (fail ? "throw Error('fixture activation failure while holding the port'); " : "") +
    "let inFlight = 0, activeLeases = 0; " +
    "return { methods: { 'gateway.status': () => ({ running:true, actualPort, configuredPort, portFallback, inFlight, activeLeases }), " +
    "'fixture.run': counters => { ({inFlight,activeLeases} = counters); return true; } }, " +
    "dispose: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) }; }",
  });
  const old = await writeGateway("1.0.0");
  const updated = await writeGateway("2.0.0-rc.1");
  const failed = await writeGateway("3.0.0-rc.1", true);
  await installer.install(old.source, old.signature);
  const status = () => runtime.call<{ actualPort: number; configuredPort: number; portFallback: boolean }>(id, "gateway.status");
  const port = (await status()).actualPort;
  const get = async () => (await fetch("http://127.0.0.1:" + port)).text();
  assert.equal(await get(), "1.0.0");
  const stage = async (revision: number, release: typeof old) => {
    await installer.syncPluginHotUpdateManifest("stable", manifest(privateKey, revision, [release.entry]));
    await installer.stagePluginHotUpdate(release.entry, release.source);
  };
  const apply = (release: typeof old) => installer.commitPluginHotUpdate({ ...release.signature, uiIdle: true });
  await stage(1, updated);
  for (const reason of ["active-turn", "opening-session", "active-session", "active-terminal"] as const) {
    activity = [reason];
    assert.deepEqual((await apply(updated)).blockedReasons, [reason]);
    assert.equal(await get(), "1.0.0");
  }
  activity = [];
  const lease = await runtime.lease(id);
  try { assert.deepEqual((await apply(updated)).blockedReasons, ["in-flight-rpc"]); }
  finally { lease.release(); }
  for (const counters of [{ inFlight: 1, activeLeases: 0 }, { inFlight: 0, activeLeases: 1 }]) {
    await runtime.call(id, "fixture.run", counters);
    assert.deepEqual((await apply(updated)).blockedReasons, ["gateway-busy"]);
    assert.equal(await get(), "1.0.0");
  }
  await runtime.call(id, "fixture.run", { inFlight: 0, activeLeases: 0 });
  const promoted = new Promise(resolve => runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, resolve));
  assert.equal((await apply(updated)).applied, true);
  assert.equal(await get(), "2.0.0-rc.1");
  assert.deepEqual(await status(), { running: true, actualPort: port, configuredPort: port, portFallback: false,
    inFlight: 0, activeLeases: 0 });
  await promoted;

  await stage(2, failed);
  await assert.rejects(apply(failed), detail("PLUGIN_HOT_UPDATE_QUARANTINED"));
  assert.equal(await get(), "2.0.0-rc.1");
  assert.equal((await status()).configuredPort, port);
  assert.equal((await status()).portFallback, false);
});
