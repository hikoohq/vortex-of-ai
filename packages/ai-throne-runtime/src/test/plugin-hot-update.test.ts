import * as assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { create } from "tar";
import {
  MARKET_PLUGIN_ID, THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT,
  canonicalHotUpdateJson, releaseStatement, type OfficialPluginHotUpdateEntry, type OfficialPluginHotUpdateManifest,
  type OfficialPluginWithdrawnEntry, type PluginManifest, type PluginHotUpdateRollbackNotice,
} from "@hikoo-core/ai-law-contracts";
import type { ThroneClient } from "../client.js";
import { resolvePluginUiFiles } from "@hikoo-core/ai-tide-core";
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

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

async function setupInstaller(t: TestContext, options: ConstructorParameters<typeof PluginInstaller>[8] = {},
  prepare?: ConstructorParameters<typeof PluginInstaller>[3]) {
  const root = await mkdtemp(join(tmpdir(), "hot-update-"));
  const home = join(root, "home"), privateRoot = join(root, "private");
  const keys = newKeys();
  const runtime = new ThroneRuntime({ rootDir: home });
  const installer = new PluginInstaller(runtime, privateRoot, keys.officialKey, prepare,
    undefined, undefined, undefined, undefined, { allowLoopbackHttp: true, ...options });
  const close = async () => { installer.disposeHotUpdates(); await runtime.stopAll(); };
  t.after(async () => {
    try { await close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  await installer.load();
  return {
    root, home, privateRoot, ...keys, runtime, installer, close,
    install: (release: Awaited<ReturnType<typeof pack>>) => installer.install(release.source, release.signature),
    async stage(revision: number, release: Awaited<ReturnType<typeof pack>>) {
      await installer.syncPluginHotUpdateManifest("stable", manifest(keys.privateKey, revision, [release.entry]));
      return installer.stagePluginHotUpdate(release.entry, release.source);
    },
    commit: (release: Awaited<ReturnType<typeof pack>>) => installer.commitPluginHotUpdate({ ...release.signature, uiIdle: true }),
  };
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

test("ordinary plugin inventory and rollback exclude candidate-only releases until activation", async t => {
  const f = await setup(t);
  const id = "hikoo.inventory-history";
  const history = await pack(f.root, f.privateKey, id, "1.0.0");
  const current = await pack(f.root, f.privateKey, id, "2.0.0-rc.2");
  const candidate = await pack(f.root, f.privateKey, id, "2.0.0-rc.1");
  const first = await pack(f.root, f.privateKey, "hikoo.inventory-fresh", "2.0.0-rc.1");
  await f.client.installPlugin(history);
  await f.client.installPlugin(current);
  await sync(f.client, manifest(f.privateKey, 1, [first.entry, candidate.entry], [{
    pluginId: id, version: current.entry.version, action: "rollback", rollbackToVersion: candidate.entry.version,
    reason: "Fixture withdrawal", withdrawnAt: instant,
  }]));
  await f.client.stagePluginHotUpdate(candidate);
  await f.client.stagePluginHotUpdate(first);
  assert.equal((await f.client.listPlugins()).find(row => row.id === id)?.version, current.entry.version);
  assert.equal((await f.client.listPlugins()).some(row => row.id === first.entry.pluginId), false);
  const inventory = await f.client.getPluginInventory();
  assert.equal(inventory.plugins.some(row => row.id === first.entry.pluginId), false);
  assert.deepEqual(inventory.plugins.find(row => row.id === id)?.versions.map(row => row.version),
    [current.entry.version, history.entry.version]);
  await assert.rejects(f.client.rollbackPlugin({ id, version: candidate.entry.version, target: "any" }), { code: "NOT_FOUND" });
  assert.equal(await f.client.call(id, "marker", {}), current.entry.version);
  assert.deepEqual(await f.client.applyWithdrawnPluginRollback({ pluginId: id, version: current.entry.version, uiIdle: true }),
    { applied: true, blockedReasons: [], version: candidate.entry.version });
  assert.equal((await f.client.getPluginInventory()).plugins.find(row => row.id === id)?.activeVersion, candidate.entry.version);
  const dirty = { id, version: history.entry.version, target: "any", uiIdle: false, uiBlockReasons: ["dirty-view" as const] };
  await assert.rejects(f.client.rollbackPlugin(dirty), { code: "BUSY", details: { blockedReasons: ["dirty-view"] } });
  assert.equal(await f.client.call(id, "marker", {}), candidate.entry.version);
  const updated = waitEvent(f.client, "throne.plugin.updated");
  assert.equal((await f.client.rollbackPlugin({ id, version: history.entry.version, target: "any" })).version, history.entry.version);
  const state = await f.client.getPluginHotUpdateDaemonState();
  assert.equal(state.plugins.find(plugin => plugin.pluginId === id)?.dismissedReleases?.[0].sha256, candidate.entry.sha256);
  assert.deepEqual(await updated, { pluginId: id, version: history.entry.version, rolledBack: true });
});

test("control UI activity invalidates both kinds of in-progress switch even if the draft clears before publication",
  { timeout: 15_000 }, async t => {
    const f = await setup(t);
    const id = "hikoo.preparing";
    const gate = join(f.root, "gate"), started = join(f.root, "started");
    const release = (version: string) => pack(f.root, f.privateKey, id, version, { fields: { privileges: ["identity-auth"] },
      activate: `async () => {
        const fs = await import("node:fs/promises");
        if (await fs.stat(${JSON.stringify(gate)}).then(() => true, () => false)) {
          await fs.writeFile(${JSON.stringify(started)}, ${JSON.stringify(version)});
          for (let i = 0; i < 200 && await fs.stat(${JSON.stringify(gate)}).then(() => true, () => false); i++)
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        return { methods: { marker: () => ${JSON.stringify(version)} } };
      }`,
    });
    const old = await release("1.0.0");
    const next = await release("2.0.0-rc.1");
    await f.client.installPlugin(old);
    await sync(f.client, manifest(f.privateKey, 1, [next.entry]));
    await f.client.stagePluginHotUpdate(next);
    const invalidate = async (version: string, apply: () => Promise<unknown>) => {
      await rm(started, { force: true });
      await writeFile(gate, "");
      const pending = apply();
      try {
        for (let i = 0; i < 150 && (await readFile(started, "utf8").catch(() => "")) !== version; i++) await delay(10);
        assert.equal(await readFile(started, "utf8"), version);
        assert.deepEqual(await f.client.checkPluginSwitchAdmission({ pluginId: id, uiIdle: true }),
          { idle: false, reasons: ["switching"] });
        await f.client.updatePluginHotUpdateUiActivity({ pluginId: id, uiIdle: false, uiBlockReasons: ["modal-open"] });
        await f.client.updatePluginHotUpdateUiActivity({ pluginId: id, uiIdle: true });
      } finally {
        await rm(gate, { force: true });
      }
      assert.deepEqual(await pending, { applied: false, blockedReasons: ["modal-open"] });
    };
    await invalidate(next.entry.version, () => commit(f.client, next.entry));
    assert.equal(await f.client.call(id, "marker", {}), old.entry.version);
    assert.deepEqual((await f.client.getPluginHotUpdateDaemonState()).plugins.find(row => row.pluginId === id)?.quarantinedReleases, []);
    const updated = waitEvent(f.client, "throne.plugin.updated");
    assert.equal((await commit(f.client, next.entry)).applied, true);
    assert.deepEqual(await updated, { pluginId: id, version: next.entry.version, hotUpdate: true });

    await sync(f.client, manifest(f.privateKey, 2, [], [{
      pluginId: id, version: next.entry.version, action: "rollback", rollbackToVersion: old.entry.version,
      reason: "Fixture withdrawal", withdrawnAt: instant,
    }]));
    const apply = () => f.client.applyWithdrawnPluginRollback({ pluginId: id, version: next.entry.version, uiIdle: true });
    await invalidate(old.entry.version, apply);
    assert.equal(await f.client.call(id, "marker", {}), next.entry.version);
    assert.deepEqual((await f.client.getPluginHotUpdateDaemonState()).plugins.find(row => row.pluginId === id)?.quarantinedReleases, []);
    const rolledBack = waitEvent(f.client, "throne.plugin.updated");
    assert.deepEqual(await apply(), { applied: true, blockedReasons: [], version: old.entry.version });
    assert.deepEqual(await rolledBack, { pluginId: id, version: old.entry.version, rolledBack: true });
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
  assert.equal(await f.client.reportPluginUiHealth({
    pluginId: id, mountKey: prior.mountKey, healthy: true, state: "mounting", viewId: "stale",
  }), false);
  for (const state of ["mounting", "cancelled"] as const) {
    assert.equal(await f.client.reportPluginUiHealth({
      pluginId: id, mountKey: current.mountKey, healthy: true, state, viewId: "lifecycle-fixture",
    }), true);
  }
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

test("a failed handshake quarantines one digest, and a clean restart resumes observation on the new worker", async t => {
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
  await delay(35);
  f.client.close();
  const afterRestart = await f.start();
  assert.equal(await afterRestart.call(id, "marker", {}), newest.entry.version);
  const resumed = (await afterRestart.getPluginHotUpdateDaemonState()).plugins.find(row => row.pluginId === id);
  assert.equal(resumed?.observing?.candidate.version, newest.entry.version);
  assert.ok(resumed?.observing && resumed.observing.deadlineMs > Date.now());
  const registry = JSON.parse(await readFile(join(f.home, "registry.json"), "utf8"));
  assert.ok(resumed.observing.deadlineMs - registry[id].observing.startedAtMs < 30_000);
  assert.equal(registry[id].observing.cleanShutdownRemainingMs, undefined);
  assert.ok(!resumed.quarantinedReleases.some(row => row.sha256 === newest.entry.sha256));
  const resumedFailure = waitEvent(afterRestart, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT);
  assert.equal(await afterRestart.call(id, "crash", {}), true);
  assert.equal((await resumedFailure as PluginHotUpdateRollbackNotice).reason, "watchdog-exit");
  assert.equal(await afterRestart.call(id, "marker", {}), "1.0.0");
});

test("restart recovery quarantines an unclean observation or an unreadable candidate after a clean stop",
  { timeout: 12_000 }, async t => {
    for (const clean of [false, true]) await t.test(clean ? "corrupted manifest after a clean stop" : "no clean shutdown marker", async t => {
      const f = await setupInstaller(t);
      const id = "hikoo.restart-recovery";
      const old = await pack(f.root, f.privateKey, id, "1.0.0");
      const next = await pack(f.root, f.privateKey, id, "3.0.0-rc.1");
      await f.install(old);
      await f.stage(1, next);
      assert.equal((await f.commit(next)).applied, true);
      const finalize = clean ? f.installer.prepareHotUpdateShutdown() : undefined;
      await f.close();
      await finalize?.(true);
      const registry = JSON.parse(await readFile(join(f.home, "registry.json"), "utf8"));
      if (clean) {
        assert.ok(registry[id].observing.cleanShutdownRemainingMs > 0);
        await writeFile(join(f.home, "plugins", id, next.entry.version, "any", "plugin.json"), "{}");
      } else {
        assert.equal(registry[id].observing.cleanShutdownRemainingMs, undefined);
      }
      const runtime = new ThroneRuntime({ rootDir: f.home });
      const installer = new PluginInstaller(runtime, f.privateRoot, f.officialKey);
      t.after(() => runtime.stopAll());
      await installer.load();
      assert.equal(await runtime.call(id, "marker"), "1.0.0");
      const state = await installer.getPluginHotUpdateDaemonState();
      assert.equal(state.recentRollbacks[0].reason, "watchdog-restart-recovery");
      assert.ok(state.plugins.find(row => row.pluginId === id)?.quarantinedReleases.some(row => row.sha256 === next.entry.sha256));
      assert.equal(state.plugins.find(row => row.pluginId === id)?.observing, undefined);
    });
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

test("watchdog settlement waits for pending mounts, rolls back a missing completion, and promotes headless releases",
  { timeout: 12_000 }, async t => {
    for (const outcome of ["loaded", "failed", "timeout", "no-ui"] as const) await t.test(outcome, async t => {
      const f = await setupInstaller(t, { observationMs: 180, uiMountTimeoutMs: 650 });
      const id = "hikoo.watchdog-views";
      const old = await pack(f.root, f.privateKey, id, "1.0.0");
      const next = await pack(f.root, f.privateKey, id, "2.0.0-rc.1", { fields: outcome === "no-ui" ? { ui: undefined } : {} });
      await f.install(old);
      await f.stage(1, next);
      const cleared = new Promise(resolve => f.runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, resolve));
      const rollback = new Promise<PluginHotUpdateRollbackNotice>(resolve =>
        f.runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT, row => resolve(row as PluginHotUpdateRollbackNotice)));
      const state = async () => (await f.installer.getPluginHotUpdateDaemonState()).plugins.find(row => row.pluginId === id)!;
      const result = await f.commit(next);
      assert.equal(result.applied, true);
      if (outcome === "no-ui") {
        assert.deepEqual(await cleared, { pluginId: id, version: next.entry.version });
        assert.equal((await state()).observing, undefined);
        assert.equal((await state()).active?.version, next.entry.version);
        return;
      }
      const files = await resolvePluginUiFiles(f.runtime.getPluginBaseDir(id)!, "ui/index.html",
        next.entry.version, next.entry.sha256);
      assert.ok(files);
      const report = (state: "mounting" | "loaded" | "failed" | "cancelled", viewId: string) =>
        f.installer.reportPluginUiHealth({ pluginId: id, mountKey: files.mountKey, state, viewId, healthy: state !== "failed" });
      assert.equal(await report("mounting", "view-1"), true);
      if (outcome === "loaded") assert.equal(await report("mounting", "view-2"), true);
      await delay(Math.max(0, result.observingDeadlineMs! - Date.now()) + 25);
      assert.ok((await state()).observing);
      assert.equal(await report("mounting", "registered-too-late"), false);
      if (outcome === "loaded") {
        assert.equal(await report("loaded", "view-1"), true);
        assert.ok((await state()).observing);
        assert.equal(await report("cancelled", "view-2"), true);
        assert.deepEqual(await cleared, { pluginId: id, version: next.entry.version });
        assert.equal((await state()).active?.version, next.entry.version);
      } else {
        if (outcome === "failed") assert.equal(await report("failed", "view-1"), true);
        assert.equal((await rollback).reason, "watchdog-ui-unhealthy");
        assert.equal((await state()).active?.version, old.entry.version);
        assert.ok((await state()).quarantinedReleases.some(row => row.sha256 === next.entry.sha256));
      }
      assert.equal((await state()).observing, undefined);
    });
  });

test("a withdrawal accepted during watchdog recovery prevents the previous release from being republished",
  { timeout: 10_000 }, async t => {
    const id = "hikoo.watchdog-fence";
    const { promise: preparing, resolve: start } = deferred();
    const { promise: prepared, resolve: resume } = deferred();
    let recovering = false;
    const f = await setupInstaller(t, {}, async candidate => {
      if (recovering && candidate.version === "1.0.0-rc.1") { start(); await prepared; }
      return () => {};
    });
    t.after(() => resume());
    const old = await pack(f.root, f.privateKey, id, "1.0.0-rc.1");
    const next = await pack(f.root, f.privateKey, id, "2.0.0-rc.1");
    await f.install(old);
    await f.stage(1, next);
    assert.equal((await f.commit(next)).applied, true);
    const updated: unknown[] = [];
    f.runtime.onEvent("throne.plugin.updated", row => updated.push(row));
    recovering = true;
    const files = await resolvePluginUiFiles(f.runtime.getPluginBaseDir(id)!, "ui/index.html",
      next.entry.version, next.entry.sha256);
    assert.ok(files);
    const failure = f.installer.reportPluginUiHealth({ pluginId: id, mountKey: files.mountKey, healthy: false });
    try {
      await preparing;
      await f.installer.syncPluginHotUpdateManifest("stable", manifest(f.privateKey, 2, [], [{
        pluginId: id, version: old.entry.version, action: "rollback", reason: "Fixture withdrawal", withdrawnAt: instant,
      }]));
      assert.equal(f.runtime.getPluginManifest(id)?.version, next.entry.version);
    } finally {
      resume();
    }
    assert.equal(await failure, true);
    assert.deepEqual(updated, []);
    assert.equal(f.runtime.getPluginStatus(id), undefined);
    const state = await f.installer.getPluginHotUpdateDaemonState();
    const plugin = state.plugins.find(row => row.pluginId === id);
    assert.equal(plugin?.active, undefined);
    assert.equal(plugin?.observing, undefined);
    assert.ok(plugin?.quarantinedReleases.some(row => row.sha256 === next.entry.sha256));
    assert.deepEqual(state.recentRollbacks, []);
  });

test("two withdrawn RCs still roll back to the last stable release", async t => {
  const f = await setupInstaller(t, { observationMs: 60 }), pluginId = "hikoo.multi-rc";
  await f.install(await pack(f.root, f.privateKey, pluginId, "1.0.0"));
  const withdrawn: OfficialPluginWithdrawnEntry[] = [];
  for (const n of [1, 2]) {
    const version = "2.0.0-rc." + n, rc = await pack(f.root, f.privateKey, pluginId, version);
    await f.stage(n, rc);
    const done = new Promise(resolve => f.runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, resolve));
    assert.equal((await f.commit(rc)).applied, true);
    await done;
    withdrawn.push({ pluginId, version, action: "rollback", reason: "Withdrawn", withdrawnAt: instant });
  }
  await f.installer.syncPluginHotUpdateManifest("stable", manifest(f.privateKey, 3, [], withdrawn));
  const result = await f.installer.applyWithdrawnPluginRollback({ pluginId, version: withdrawn[1].version, uiIdle: true });
  assert.equal(result.version, "1.0.0");
  assert.equal(await f.runtime.call(pluginId, "marker"), "1.0.0");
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

const gatewayId = "hikoo.gate-of-ai";

function packGateway(root: string, privateKey: KeyObject, version: string, fail = false) {
  return pack(root, privateKey, gatewayId, version, { activate: `async () => {
    const fs = await import("node:fs/promises");
    const http = await import("node:http");
    const config = ${JSON.stringify(join(root, "gateway-port"))};
    const configured = await fs.readFile(config, "utf8").then(Number, () => 0);
    let inFlight = 0, activeLeases = 0, arriveAfterSample = false, heldResponse;
    const server = http.createServer((req, res) => {
      if (req.url !== "/hold") return res.end(${JSON.stringify(version)});
      inFlight++;
      heldResponse = res;
      res.once("close", () => { inFlight--; heldResponse = undefined; });
      res.write("pending");
    });
    const bind = port => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    let portFallback = false;
    try { await bind(configured); } catch { portFallback = true; await bind(0); }
    const actualPort = server.address().port, configuredPort = configured || actualPort;
    if (!configured) await fs.writeFile(config, String(configuredPort));
    ${fail ? "throw Error('fixture activation failure while holding the port');" : ""}
    return { methods: {
      "gateway.status": async () => {
        const snapshot = { running: server.listening, actualPort, configuredPort, portFallback, inFlight, activeLeases };
        if (arriveAfterSample) {
          arriveAfterSample = false;
          await fetch("http://127.0.0.1:" + actualPort + "/hold");
        }
        return snapshot;
      },
      "fixture.run": counters => { ({ inFlight, activeLeases } = counters); return true; },
      "fixture.arriveAfterSample": () => { arriveAfterSample = true; return true; },
      "fixture.releaseRequest": () => { heldResponse?.end(); return Boolean(heldResponse); },
      "fixture.releasePort": close,
      "fixture.crash": () => { setTimeout(() => process.exit(7), 15); return true; },
    }, dispose: close };
  }` });
}

test("gateway switches on the same TCP port and restores its previous listener on handshake failure", async t => {
  let activity: import("@hikoo-core/ai-law-contracts").PluginHotUpdateBlockReason[] = [];
  const { root, privateKey, runtime, installer } = await setupInstaller(t, { observationMs: 180, checkActivity: () => activity });
  const id = gatewayId;
  const writeGateway = (version: string, fail?: boolean) => packGateway(root, privateKey, version, fail);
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
  await runtime.call(id, "fixture.arriveAfterSample");
  assert.deepEqual((await apply(updated)).blockedReasons, ["gateway-busy"]);
  assert.equal(await get(), "1.0.0");
  assert.equal(await runtime.call(id, "fixture.releaseRequest"), true);
  for (let i = 0; i < 50 && (await runtime.call<{ inFlight: number }>(id, "gateway.status")).inFlight; i++) await delay(10);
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

  const unhealthy = await writeGateway("3.0.0-rc.2");
  await stage(3, unhealthy);
  assert.equal((await apply(unhealthy)).applied, true);
  const files = await resolvePluginUiFiles(runtime.getPluginBaseDir(id)!, "ui/index.html", unhealthy.entry.version, unhealthy.entry.sha256);
  assert.ok(files);
  const rollback = new Promise(resolve => runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT, resolve));
  await runtime.call(id, "fixture.arriveAfterSample");
  assert.equal(await installer.reportPluginUiHealth({ pluginId: id, mountKey: files.mountKey, healthy: false }), true);
  assert.equal(await get(), unhealthy.entry.version);
  assert.equal(await runtime.call(id, "fixture.releaseRequest"), true);
  assert.equal((await rollback as PluginHotUpdateRollbackNotice).rollbackVersion, updated.entry.version);
  assert.equal(await get(), updated.entry.version);
});

test("an already occupied gateway port allows a working fallback through upgrade and restore", async t => {
  const blocker = createServer();
  await once(blocker.listen(0, "127.0.0.1"), "listening");
  t.after(() => { blocker.close(); });
  const f = await setupInstaller(t);
  const config = (blocker.address() as { port: number }).port;
  await writeFile(join(f.root, "gateway-port"), String(config));
  const gateway = (version: string, fail = false) => packGateway(f.root, f.privateKey, version, fail);
  await f.install(await gateway("1.0.0"));
  const status = () => f.runtime.call<{ actualPort: number; portFallback: boolean }>(gatewayId, "gateway.status");
  assert.equal((await status()).portFallback, true);
  const bad = await gateway("2.0.0-rc.1", true), next = await gateway("2.0.0-rc.2");
  await f.stage(1, bad);
  await assert.rejects(f.commit(bad), detail("PLUGIN_HOT_UPDATE_QUARANTINED"));
  assert.equal(await (await fetch("http://127.0.0.1:" + (await status()).actualPort)).text(), "1.0.0");
  await f.stage(2, next);
  assert.equal((await f.commit(next)).applied, true);
  assert.equal(await (await fetch("http://127.0.0.1:" + (await status()).actualPort)).text(), next.entry.version);
});

test("a gateway listening on a fallback port fails both handshake restoration and watchdog recovery",
  { timeout: 12_000 }, async t => {
    const blocker = createServer(socket => socket.end());
    const releasePort = () => new Promise<void>(resolve => blocker.close(() => resolve()));
    t.after(releasePort);
    let port: number;
    const occupy = async () => { await once(blocker.listen(port, "127.0.0.1"), "listening"); };
    const f = await setupInstaller(t, {}, async (candidate, instance) => {
      if (candidate.version === "2.0.0-rc.1") {
        await instance.methods!["fixture.releasePort"]({}, { callerKind: "host", callerId: "host" });
        await occupy();
        throw new Error("Candidate preparation failed");
      }
      return () => {};
    });
    const old = await packGateway(f.root, f.privateKey, "1.0.0");
    const bad = await packGateway(f.root, f.privateKey, "2.0.0-rc.1");
    const next = await packGateway(f.root, f.privateKey, "2.0.0-rc.2");
    await f.install(old);
    const status = () => f.runtime.call<{ running: boolean; actualPort: number; portFallback: boolean }>(gatewayId, "gateway.status");
    port = (await status()).actualPort;
    await f.stage(1, bad);
    await assert.rejects(f.commit(bad), detail("PLUGIN_HOT_UPDATE_GATEWAY_PORT_NOT_RETAINED"));
    assert.equal(f.runtime.getPluginStatus(gatewayId)?.state, "error");
    assert.equal(f.runtime.getPluginManifest(gatewayId)?.version, old.entry.version);
    await releasePort();
    assert.equal((await status()).actualPort, port);
    assert.equal((await status()).portFallback, false);

    await f.stage(2, next);
    assert.equal((await f.commit(next)).applied, true);
    const cleared = new Promise(resolve => f.runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, resolve));
    await f.runtime.call(gatewayId, "fixture.releasePort");
    await occupy();
    assert.equal(await f.runtime.call(gatewayId, "fixture.crash"), true);
    assert.deepEqual(await cleared, { pluginId: gatewayId, version: next.entry.version, failed: true });
    assert.equal(f.runtime.getPluginStatus(gatewayId), undefined);
    const state = await f.installer.getPluginHotUpdateDaemonState();
    assert.deepEqual(state.recentRollbacks, []);
    assert.equal(state.plugins.find(row => row.pluginId === gatewayId)?.active, undefined);
    assert.ok(state.plugins.find(row => row.pluginId === gatewayId)?.quarantinedReleases.some(row => row.sha256 === next.entry.sha256));
    assert.match(f.installer.loadErrors.get(gatewayId) ?? "", /configured port/);
  });

test("the official market stops its stateful worker before starting a replacement and restores it on failure",
  { timeout: 12_000 }, async t => {
    const f = await setupInstaller(t, { observationMs: 60 });
    const lock = join(f.root, "market-writer"), events = join(f.root, "market-events");
    const release = (version: string, fail = false) => pack(f.root, f.privateKey, MARKET_PLUGIN_ID, version, {
      fields: { privileges: ["market"], capabilities: [{ name: "market", version: 1 }] },
      activate: `async () => {
        const fs = await import("node:fs/promises");
        const lock = ${JSON.stringify(lock)}, events = ${JSON.stringify(events)}, version = ${JSON.stringify(version)};
        const writer = await fs.open(lock, "wx");
        const dispose = async () => {
          await fs.appendFile(events, "stop " + version + "\\n");
          await writer.close();
          await fs.unlink(lock);
        };
        await fs.appendFile(events, "start " + version + "\\n");
        if (${fail}) { await dispose(); throw Error("Market handshake failed"); }
        return { methods: { marker: () => version }, dispose };
      }`,
    });
    const old = await release("1.0.0");
    const next = await release("2.0.0-rc.1");
    const bad = await release("2.0.0-rc.2", true);
    await f.install(old);
    await f.stage(1, next);
    const promoted = new Promise(resolve => f.runtime.onEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, resolve));
    assert.equal((await f.commit(next)).applied, true);
    await promoted;
    await f.stage(2, bad);
    await assert.rejects(f.commit(bad), detail("PLUGIN_HOT_UPDATE_QUARANTINED"));
    assert.equal(await f.runtime.call(MARKET_PLUGIN_ID, "marker"), next.entry.version);
    assert.deepEqual((await readFile(events, "utf8")).trim().split("\n"), [
      "start 1.0.0", "stop 1.0.0", "start 2.0.0-rc.1", "stop 2.0.0-rc.1",
      "start 2.0.0-rc.2", "stop 2.0.0-rc.2", "start 2.0.0-rc.1",
    ]);
  });
