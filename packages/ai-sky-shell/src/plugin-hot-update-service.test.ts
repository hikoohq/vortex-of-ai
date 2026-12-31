import * as assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT,
  hotUpdateManifestStatement, releaseStatement,
  type OfficialPluginHotUpdateEntry, type OfficialPluginHotUpdateManifest, type OfficialPluginWithdrawnEntry,
  type PluginHotUpdateBlockReason, type PluginHotUpdateState,
} from "@hikoo-core/ai-law-contracts";
import type { PluginHotUpdateDaemonState, PluginSwitchRequest } from "@hikoo-core/ai-throne-runtime";
import { PLUGIN_HOT_UPDATE_POLL_INTERVAL_MS, PluginHotUpdatePoller, PluginHotUpdateService } from "./plugin-hot-update-service.js";

const pluginId = "hikoo.service-test";
const instant = "2026-12-29T00:00:00.000Z";
const fixtureBytes = Buffer.from("artifact whose exact bytes are signed");
const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const previous = { version: "1.0.0", target: "any", sha256: "f".repeat(64) };
const identity = { pluginId, version: "2.0.0-rc.1", target: "any", sha256: digest(fixtureBytes) };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("blocked builds neither fetch the official plugin manifest nor apply updates", async t => {
  const { service, requests } = await fixture(t, undefined, true);
  assert.equal((await service.checkForUpdates()).status, "idle");
  await assert.rejects(service.requestApply(), { details: { code: "UNOFFICIAL_BUILD" } });
  assert.equal(requests.length, 0);
});

async function fixture(t: TestContext, revalidateTimeoutMs?: number, updatesBlocked = false) {
  const dir = await mkdtemp(join(tmpdir(), "plugin-update-service-"));
  const events = new EventEmitter();
  const keys = generateKeyPairSync("ed25519");
  const key = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const requests: IncomingMessage[] = [];
  const updates: PluginHotUpdateState[] = [];
  const uiActivity: PluginSwitchRequest[] = [];
  const dismissedReleases: typeof previous[] = [];
  let downloads = 0, stages = 0, commits = 0, discards = 0, rolledBack = 0;
  let revision = 1, recommend = true, allow = false;
  let withdrawals: OfficialPluginWithdrawnEntry[] = [];
  let slowArchive: ((res: ServerResponse) => void) | undefined;
  let onFresh: ((res: ServerResponse) => boolean) | undefined;
  let onAdmission: ((request: PluginSwitchRequest) => Promise<PluginHotUpdateBlockReason[]>) | undefined;
  let onCommit: (() => Promise<PluginHotUpdateBlockReason[]>) | undefined;
  let active: PluginHotUpdateDaemonState["plugins"][number]["active"] = previous;
  let staged: OfficialPluginHotUpdateEntry | undefined;
  let observing: PluginHotUpdateDaemonState["plugins"][number]["observing"];
  let expectedWithdrawal = identity.version;
  let rollbackMissed = false;
  let versions = [previous];
  const makeManifest = (): OfficialPluginHotUpdateManifest => {
    const manifest = { schemaVersion: 1 as const, channel: "stable" as const, revision, generatedAt: instant,
      repo: "hikoohq/market-of-ai" as const, entries: recommend ? [entry] : [], withdrawn: withdrawals };
    return { ...manifest, signature: sign(null, Buffer.from(hotUpdateManifestStatement(manifest).statement), keys.privateKey).toString("base64") };
  };
  const server = createServer((req, res) => {
    requests.push(req);
    if (req.url === "/archive") {
      downloads++;
      if (slowArchive) slowArchive(res);
      else res.end(fixtureBytes);
      return;
    }
    assert.equal(req.url, "/api/releases/plugins/hot-update?channel=stable");
    if (req.headers["cache-control"] === "no-cache" && onFresh?.(res)) return;
    const etag = '"' + revision + '"';
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) res.writeHead(304).end();
    else res.end(JSON.stringify(makeManifest()));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const entry: OfficialPluginHotUpdateEntry = { ...identity,
    signature: sign(null, Buffer.from(releaseStatement(identity)), keys.privateKey).toString("base64"),
    commitSha: "a".repeat(40), sizeBytes: fixtureBytes.length,
    downloadUrl: origin + "/archive", releaseTag: "plugin-hot-hikoo.service-test-v2.0.0-rc.1-aaaaaaaa", publishedAt: instant };
  const service = new PluginHotUpdateService({
    updatesBlocked,
    origin, releasePublicKeyPem: key, downloadsDir: dir, allowLoopbackHttp: true, revalidateTimeoutMs,
    checkShellUiIdle: () => ({ idle: allow, reasons: allow ? [] : ["dirty-view"] }),
    onChange: state => { updates.push(state); events.emit("change"); },
    throne: {
      async syncPluginHotUpdateManifest({ manifest }) {
        return { revision: manifest.revision, payloadSha256: hotUpdateManifestStatement(manifest).payloadSha256 };
      },
      async getPluginHotUpdateDaemonState() {
        return { platformTarget: "darwin-arm64", noAutoInstall: [], recentRollbacks: [], withdrawals,
          plugins: [{ pluginId, active, staged, observing, enabled: true, quarantinedReleases: [], dismissedReleases, versions }] };
      },
      async stagePluginHotUpdate({ entry: row, source }) {
        assert.equal(row.sha256, entry.sha256);
        assert.deepEqual(await readFile(source), fixtureBytes);
        stages++;
        staged = row;
        return row;
      },
      async discardStagedPluginHotUpdate({ version }) {
        discards++;
        if (staged?.version === version) staged = undefined;
        events.emit("change");
        return true;
      },
      async checkPluginSwitchAdmission(request) {
        const reasons = await onAdmission?.(request) ?? (request.uiIdle ? [] : ["dirty-view"]);
        return { idle: !reasons.length, reasons };
      },
      async updatePluginHotUpdateUiActivity(request) {
        uiActivity.push(request);
      },
      async commitPluginHotUpdate({ sha256 }) {
        assert.equal(sha256, staged?.sha256);
        const reasons = await onCommit?.() ?? [];
        if (reasons.length) return { applied: false, blockedReasons: reasons };
        commits++;
        active = staged;
        staged = undefined;
        if (active) observing = { candidate: active, deadlineMs: Date.now() + 30_000 };
        return { applied: true, blockedReasons: [], version: active?.version, observingDeadlineMs: observing?.deadlineMs };
      },
      async applyWithdrawnPluginRollback(request) {
        assert.equal(request.version, expectedWithdrawal);
        if (versions[0]?.version !== previous.version) {
          rollbackMissed = true;
          return { applied: false, blockedReasons: [] };
        }
        rolledBack++;
        active = previous;
        return { applied: true, blockedReasons: [], version: previous.version };
      },
    },
  });
  const waitFor = async (predicate: () => boolean) => {
    const signal = AbortSignal.timeout(5_000);
    while (!predicate()) await once(events, "change", { signal });
  };
  t.after(async () => {
    service.dispose();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rm(dir, { recursive: true, force: true });
  });
  return {
    service, requests, updates, uiActivity, waitFor, entry, dismissedReleases,
    stats: () => ({ downloads, stages, commits, discards, rolledBack }),
    rollbackMissed: () => rollbackMissed,
    allow: (value: boolean) => { allow = value; },
    slow: (handler: typeof slowArchive) => { slowArchive = handler; },
    fresh: (handler: typeof onFresh) => { onFresh = handler; },
    admission: (handler: typeof onAdmission) => { onAdmission = handler; },
    commit: (handler: typeof onCommit) => { onCommit = handler; },
    settle(failed?: boolean) {
      observing = undefined;
      service.handleDaemonEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, {
        pluginId, version: identity.version, failed,
      });
    },
    rolledBack() {
      observing = undefined;
      active = previous;
      service.handleDaemonEvent(THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT, {
        id: "rollback-fixture", pluginId, pluginTitle: pluginId, failedVersion: identity.version,
        rollbackVersion: previous.version, reason: "watchdog-exit", at: instant,
      });
    },
    withdraw(action: "stop-push" | "rollback" = "stop-push") {
      revision++;
      recommend = false;
      withdrawals = [{ pluginId, version: entry.version, target: entry.target, sha256: entry.sha256,
        action, rollbackToVersion: previous.version, reason: "Fixture only", withdrawnAt: instant }];
    },
    stopPushToOlder() {
      active = { ...identity, version: "2.0.0-rc.2" };
      revision++;
      withdrawals = [{ pluginId, version: active.version, action: "stop-push", reason: "Fixture only", withdrawnAt: instant }];
    },
    useNewest: () => { active = identity; },
    usePriorRc: () => { active = { ...previous, version: "2.0.0-rc.0" }; },
    withdrawPair(repair: boolean) {
      active = { ...identity, version: "2.0.0-rc.0" };
      expectedWithdrawal = active.version;
      versions = [{ ...previous, version: "1.1.0-rc.1" }];
      withdrawals = [...versions, active].map(({ version }) =>
        ({ pluginId, version, action: "rollback", reason: "Withdrawn", withdrawnAt: instant }));
      versions.push(previous); // Still listed, but no installable copy remains on disk.
      revision++;
      recommend = repair;
    },
    withdrawWhileStaged() {
      expectedWithdrawal = "2.0.0-rc.0";
      revision++;
      recommend = false;
      withdrawals = [{ pluginId, version: expectedWithdrawal, action: "rollback", rollbackToVersion: previous.version,
        reason: "Fixture withdrawal", withdrawnAt: instant },
      { pluginId, version: entry.version, action: "stop-push", reason: "Fixture withdrawal", withdrawnAt: instant }];
    },
  };
}

test("checks skip the exact release dismissed by rollback before downloading", async t => {
  const f = await fixture(t);
  f.dismissedReleases.push(identity);
  await f.service.checkForUpdates();
  await f.service.checkForUpdates();
  assert.deepEqual(f.service.getState().items, []);
  assert.equal(f.stats().downloads, 0);
  f.dismissedReleases[0] = { ...identity, version: "2.0.0-rc.0" };
  await f.service.checkForUpdates();
  await f.waitFor(() => f.stats().stages === 1);
});

test("a repair replaces an unfulfillable rollback even with a withdrawn local version", async t => {
  const f = await fixture(t);
  f.allow(true);
  f.withdrawPair(false);
  await f.service.checkForUpdates();
  await f.waitFor(f.rollbackMissed);
  f.withdrawPair(true);
  await f.service.checkForUpdates();
  assert.equal(f.service.getState().items[0]?.targetVersion, identity.version);
  await f.waitFor(() => f.stats().commits === 1);
});

test("304 is conditional and pre-commit no-cache invalidates a queued update after the user clicks", async t => {
  const f = await fixture(t);
  await f.service.checkForUpdates();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "ready");
  assert.equal(f.stats().stages, 1);
  await f.service.checkForUpdates();
  assert.equal(f.requests.at(-1)?.headers["if-none-match"], '"1"');
  assert.equal(f.stats().downloads, 1);
  assert.equal((await f.service.requestApply(pluginId)).items[0].phase, "queued-apply");
  f.withdraw();
  f.allow(true);
  await f.service.requestApply(pluginId);
  await f.waitFor(() => f.stats().discards > 0);
  assert.equal(f.requests.at(-1)?.headers["cache-control"], "no-cache");
  assert.equal(f.requests.at(-1)?.headers["if-none-match"], undefined);
  assert.equal(f.stats().commits, 0);
  assert.deepEqual(f.service.getState().items, []);
});

test("a new revision aborts an open archive stream while the background poll remains available", async t => {
  const f = await fixture(t);
  const stream = new EventEmitter();
  const started = once(stream, "started", { signal: AbortSignal.timeout(5_000) });
  const aborted = once(stream, "aborted", { signal: AbortSignal.timeout(5_000) });
  f.slow(res => {
    res.write(fixtureBytes.subarray(0, 3));
    stream.emit("started");
    res.once("close", () => stream.emit("aborted"));
  });
  const poller = new PluginHotUpdatePoller({ service: f.service });
  t.after(() => poller.dispose());
  assert.equal(await poller.pollOnce(), true);
  await started;
  assert.equal(f.service.getState().items[0]?.phase, "downloading");
  f.withdraw();
  assert.equal(await poller.pollOnce(), true);
  await aborted;
  assert.equal(f.service.getState().revision, 2);
  assert.equal(f.stats().stages, 0);
  assert.equal(f.stats().commits, 0);
  assert.deepEqual(f.service.getState().items, []);
});

test("a live freshness timeout fails closed and a draft opened during the next check still blocks commit", async t => {
  const f = await fixture(t, 60);
  await f.service.checkForUpdates();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "ready");
  f.allow(true);
  f.fresh(() => true);
  await f.service.requestApply();
  assert.equal(f.service.getState().errorCode, "PLUGIN_HOT_UPDATE_CHECK_FAILED");
  assert.equal(f.stats().commits, 0);
  f.fresh(() => { f.allow(false); return false; });
  await f.service.requestApply();
  assert.equal(f.service.getState().items[0]?.phase, "queued-apply");
  assert.equal(f.stats().commits, 0);
  f.fresh(undefined);
  f.allow(true);
  f.service.notifyShellActivityChanged();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "observing");
  assert.equal(f.stats().commits, 1);
});

test("an installed version missing from entries is still queued for signed withdrawal rollback", async t => {
  const f = await fixture(t);
  f.useNewest();
  f.withdraw("rollback");
  await f.service.checkForUpdates();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "queued-apply");
  assert.equal(f.stats().rolledBack, 0);
  f.allow(true);
  await f.service.requestApply();
  assert.equal(f.stats().rolledBack, 1);
  assert.equal(f.stats().downloads, 0);
});

test("the fresh revision discards a queued update and applies its active withdrawal in the same check", async t => {
  const f = await fixture(t);
  f.usePriorRc();
  await f.service.checkForUpdates();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "ready");
  assert.equal((await f.service.requestApply()).items[0]?.phase, "queued-apply");
  f.withdrawWhileStaged();
  f.allow(true);
  f.service.notifyShellActivityChanged();
  await f.waitFor(() => f.stats().rolledBack === 1 && f.stats().discards === 1 && f.updates.at(-1)?.items.length === 0);
  assert.deepEqual(f.stats(), { downloads: 1, stages: 1, commits: 0, discards: 1, rolledBack: 1 });
  assert.equal(f.updates.at(-1)?.revision, 2);
  assert.equal(f.requests.filter(req => req.url !== "/archive").length, 2);
});

test("a draft opened while local withdrawal admission is awaiting a reply keeps the rollback queued", async t => {
  const f = await fixture(t);
  const { promise: started, resolve: start } = deferred();
  const { promise: resume, resolve: finish } = deferred();
  f.useNewest();
  f.withdraw("rollback");
  f.allow(true);
  f.admission(async () => { start(); await resume; return []; });
  await f.service.checkForUpdates();
  await started;
  f.allow(false);
  finish();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "queued-apply");
  assert.deepEqual(f.service.getState().items[0]?.blockedReasons, ["dirty-view"]);
  assert.equal(f.stats().rolledBack, 0);
});

test("a draft opened during preparation is sent to the daemon before the switch reply", async t => {
  const f = await fixture(t);
  const { promise: started, resolve: start } = deferred();
  const { promise: resume, resolve: finish } = deferred();
  f.allow(true);
  f.commit(async () => {
    start();
    await resume;
    return f.uiActivity.length ? ["dirty-view"] : [];
  });
  await f.service.checkForUpdates();
  await started;
  f.allow(false);
  f.service.notifyShellActivityChanged();
  assert.deepEqual(f.uiActivity, [{ pluginId, uiIdle: false, uiBlockReasons: ["dirty-view"] }]);
  finish();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "ready");
  assert.equal(f.stats().commits, 0);
  assert.equal(f.service.getState().items[0]?.silentAutoApply, undefined);
});

for (const reason of ["in-flight-rpc", "gateway-busy"] as const) {
  test(`a cleared ${reason} blocker wakes the staged update without a focus event or network poll`, async t => {
    const f = await fixture(t);
    f.allow(true);
    let busy = true;
    f.admission(async () => busy ? [reason] : []);
    await f.service.checkForUpdates();
    await f.waitFor(() => f.service.getState().items[0]?.blockedReasons?.includes(reason) === true);
    assert.equal(f.requests.filter(req => req.url !== "/archive").length, 1);
    busy = false;
    await f.waitFor(() => f.service.getState().items[0]?.phase === "observing");
    assert.equal(f.stats().commits, 1);
    assert.equal(f.service.getState().items[0]?.silentAutoApply, undefined);
    const manifests = f.requests.filter(req => req.url !== "/archive");
    assert.equal(manifests.length, 2);
    assert.equal(manifests[1].headers["cache-control"], "no-cache");
  });
}

test("a silent commit reports success only after a healthy observation, and a rollback clears it", async t => {
  const f = await fixture(t);
  f.allow(true);
  await f.service.checkForUpdates();
  await f.waitFor(() => f.service.getState().items[0]?.phase === "observing");
  assert.equal(f.updates.find(state => state.items[0]?.phase === "applying")?.items[0].silentAutoApply, true);
  assert.equal(f.service.getState().items[0]?.silentAutoApply, true);
  await f.service.checkForUpdates();
  assert.equal(f.service.getState().items[0]?.silentAutoApply, true);
  assert.equal(f.service.getState().lastApplied, undefined);
  f.settle();
  assert.equal(f.service.getState().lastApplied?.version, identity.version);
  f.rolledBack();
  assert.equal(f.service.getState().lastApplied, undefined);
});

test("a watchdog failure before the commit reply never publishes a successful apply", async t => {
  const f = await fixture(t);
  f.allow(true);
  f.commit(async () => { f.rolledBack(); return []; });
  await f.service.checkForUpdates();
  await f.waitFor(() => f.stats().commits === 1 && f.updates.at(-1)?.items.length === 0);
  assert.equal(f.updates.some(state => state.lastApplied !== undefined), false);
});

test("a stop-push recommendation pointing at an older RC leaves the active newer RC alone", async t => {
  const f = await fixture(t);
  f.stopPushToOlder();
  f.allow(true);
  await f.service.checkForUpdates();
  await f.service.requestApply();
  assert.equal(f.service.getState().items.length, 0);
  assert.equal(f.stats().downloads, 0);
  assert.equal(f.stats().commits + f.stats().rolledBack, 0);
});

test("plugin poller checks after startup, uses a 20 minute cadence, wakes on resume/unlock, and debounces window focus", async () => {
  const powerMonitor = new EventEmitter();
  let clock = 0, checks = 0, intervalMs = 0, cleared = false;
  let firstCheck!: () => void;
  const state = { status: "idle", channel: "stable", revision: 0, items: [], recentRollbacks: [] } as const;
  const service = { async checkForUpdates() { checks++; return { ...state, items: [], recentRollbacks: [] }; } };
  const poller = new PluginHotUpdatePoller({ service, powerMonitor, clock: {
    now: () => clock,
    setTimeout: (callback, initialDelay) => {
      assert.equal(initialDelay, 0);
      firstCheck = callback;
      return {} as ReturnType<typeof setTimeout>;
    },
    setInterval: (_callback, interval) => { intervalMs = interval; return {} as ReturnType<typeof setInterval>; },
    clearInterval: () => { cleared = true; },
  } });
  poller.start();
  assert.equal(checks, 0);
  firstCheck();
  await Promise.resolve();
  assert.equal(intervalMs, PLUGIN_HOT_UPDATE_POLL_INTERVAL_MS);
  assert.equal(intervalMs, 20 * 60_000);
  powerMonitor.emit("resume");
  await Promise.resolve();
  powerMonitor.emit("unlock-screen");
  await Promise.resolve();
  poller.triggerFocus();
  await Promise.resolve();
  clock += 500;
  poller.triggerFocus();
  await Promise.resolve();
  assert.equal(checks, 4);
  clock += 15_000;
  poller.triggerFocus();
  await Promise.resolve();
  assert.equal(checks, 5);
  poller.dispose();
  powerMonitor.emit("resume");
  assert.equal(checks, 5);
  assert.equal(cleared, true);
});
