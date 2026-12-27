import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { HOST_MCP_STALE_EVENT, type HarnessInstallation, type HarnessQuotaUpdate, type HarnessRecoverOptions, type HarnessTargetKind,
  type HostMcpStaleStatus, type HostMcpSyncResult, type NotificationCenterSnapshot, type QuotaGetResult, type QuotaWindow,
  type UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { invalidateHarnessCapabilities } from "../harness-capabilities.js";
import { Notifications } from "../notifications.js";
import { FakeAdapter } from "./fake-adapter.js";
import { owner, setupSessions } from "./session-fixture.js";

test("managed account quota notifications use the account label and open the installed harness accounts tab", async t => {
  const { adapter, confirm, core } = await setupSessions(t);
  await confirm();
  const id = "95d7a866-6d9f-4bbd-8cc8-018778de0001";
  await core("harnessAccounts.create", { id, label: "Work account", targetId: adapter.targetId });
  Object.assign(adapter, { readQuotaOffline: async (): Promise<HarnessQuotaUpdate> => ({
    state: "exhausted", source: "adapter-query", checkedAt: new Date().toISOString(),
    windows: [{ key: "5h", usedPercent: 100 }],
  }) });

  const updates = t.mock.method(Notifications.prototype, "quota");
  const { snapshot } = await core<QuotaGetResult>("quota.refresh", { scope: "account", scopeId: id });
  assert.equal(snapshot?.state, "exhausted");
  for (const { result } of updates.mock.calls) await result;

  const list = await core<NotificationCenterSnapshot>("notifications.list", {});
  const alert = list.items.find(item => item.quota?.scopeId === id);
  assert.equal(alert?.quota?.displayName, "Work account");
  assert.deepEqual(alert?.actions?.[0], { kind: "navigate", label: "View quota", payload: {
    pageId: "plugin-hikoo-path-of-ai", tab: "accounts", itemId: "local",
  } });
});

test("restored account quota notices keep saved read state and fall back to the account id without a harness", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "notification-state.json");
  const alert = { scope: "account", scopeId: "work", source: "adapter-query", state: "low",
    checkedAt: "2026-12-07T00:00:00Z", windows: [{ key: "5h", usedPercent: 90 }] } satisfies UnifiedQuotaSnapshot;
  const before = new Notifications(file, async () => [], () => {});
  await before.quota(alert);
  await before.methods()["notifications.markRead"]({ all: true });

  const restored = new Notifications(file, async () => [], () => {}, async () => ({ displayName: "Legacy account" }));
  await restored.load();
  await restored.restoreQuota([alert]);
  const [item] = (await restored.methods()["notifications.list"]()).items;
  assert.equal(item.read, true);
  assert.equal(item.quota?.displayName, "Legacy account");
  assert.deepEqual(item.actions?.[0], { kind: "navigate", label: "View quota", payload: {
    pageId: "plugin-hikoo-path-of-ai", tab: "accounts", itemId: "work",
  } });
});

test("account quota recovery follows the alert even when its metadata lookup is still pending", { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  t.after(resume);
  const metadata = { displayName: "Work account", harnessId: "local" };
  const resolveAccount = t.mock.fn(async () => metadata);
  resolveAccount.mock.mockImplementationOnce(async () => {
    enter();
    await waiting;
    return metadata;
  });
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {}, resolveAccount);
  const snapshot = { scope: "account", scopeId: "work", source: "adapter-query", state: "low",
    checkedAt: "2026-12-07T00:00:00Z", windows: [{ key: "5h", usedPercent: 90 }] } satisfies UnifiedQuotaSnapshot;
  const alert = store.restoreQuota([snapshot]);
  await entered;
  const recovered = store.quota({ ...snapshot, state: "ok", checkedAt: "2026-12-07T00:05:00Z", windows: [{ key: "5h", usedPercent: 0 }] });
  assert.equal(resolveAccount.mock.callCount(), 1);
  resume();
  await Promise.all([alert, recovered]);
  const list = await store.methods()["notifications.list"]();
  assert.deepEqual(list.items.map(item => [item.quota?.state, item.quota?.displayName]), [["reset", "Work account"]]);
});

test("only registered desktop engines appear in the quick restart list", async t => {
  const { adapter, confirm, core } = await setupSessions(t);
  Object.assign(adapter.capabilities, { openDesktop: true, recoveryActions: ["reopen-desktop"] });
  Object.assign(adapter, { recover: async () => ({ action: "reopen-desktop", recovered: true }) });
  await confirm();
  const targets = async () => (await core<NotificationCenterSnapshot>("notifications.list", {})).restartTargets;
  assert.deepEqual(await targets(), []);
  Object.assign(adapter, { kind: "desktop" });
  assert.deepEqual((await targets()).map(target => target.targetId), [adapter.targetId]);
});

async function setupDesktopRestart(t: TestContext, kind: HarnessTargetKind, installation: Partial<HarnessInstallation> = {}) {
  const fixture = await setupSessions(t, undefined, undefined, kind === "cli" ? "codex-cli" : undefined);
  const { root, home, adapter, confirm, core } = fixture;
  const bundle = join(root, "Applications", kind === "cli" ? "ChatGPT.app" : "Antigravity.app");
  const executable = kind === "cli" ? join(bundle, "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex")
    : join(bundle, "Contents", "Resources", "bin", "language_server");
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "Fixture executable\n", { mode: 0o755 });
  const entryPath = kind === "cli" ? executable : bundle;
  await writeResource(home, "harness", "local", { entryPath });
  const recover = t.mock.fn(async ({ action }: HarnessRecoverOptions) => ({ recovered: true, action }));
  Object.assign(adapter, { kind, recover });
  Object.assign(adapter.capabilities, { openDesktop: true, recoveryActions: ["reopen-desktop", "reload-mcp"] });
  const probe = adapter.probe.bind(adapter);
  t.mock.method(adapter, "probe", async (entry: string) => ({ ...await probe(entry), ...installation }));
  await confirm();
  const list = () => core<NotificationCenterSnapshot>("notifications.list", {});
  const reload = (action: "reload-mcp" | "reopen-desktop") => core("hostMcp.reload",
    { targetId: adapter.targetId, harnessId: "local", action, confirmed: true });
  return { ...fixture, entryPath, list, reload, recover };
}

test("the Codex CLI bundled in ChatGPT can reload MCP without appearing as a desktop restart target", async t => {
  const { list, reload, recover, entryPath } = await setupDesktopRestart(t, "cli", { capabilities: { openDesktop: true } });
  assert.deepEqual((await list()).restartTargets, []);
  assert.deepEqual(await reload("reload-mcp"), { recovered: true, action: "reload-mcp" });
  assert.equal(recover.mock.calls[0].arguments[0].installation.entryPath, entryPath);
  await assert.rejects(reload("reopen-desktop"), { code: "NOT_SUPPORTED" });
  assert.equal(recover.mock.callCount(), 1);
});

test("desktop restart requires the selected installation to be desktop, available and reopenable", async t => {
  for (const [name, installation] of [
    ["CLI installation under a desktop adapter", { kind: "cli" }],
    ["desktop installation without desktop capability", { capabilities: { openDesktop: false } }],
    ["unavailable desktop installation", { available: false }],
  ] as const) {
    await t.test(name, async t => {
      const { list, reload, recover } = await setupDesktopRestart(t, "desktop", installation);
      assert.deepEqual((await list()).restartTargets, []);
      await assert.rejects(reload("reopen-desktop"), { code: "NOT_SUPPORTED" });
      assert.equal(recover.mock.callCount(), 0);
    });
  }
  await t.test("available desktop bundle", async t => {
    const { list, reload, recover, entryPath } = await setupDesktopRestart(t, "desktop");
    assert.deepEqual((await list()).restartTargets.map(({ harnessId }) => harnessId), ["local"]);
    assert.deepEqual(await reload("reopen-desktop"), { recovered: true, action: "reopen-desktop" });
    assert.equal(recover.mock.calls[0].arguments[0].installation.entryPath, entryPath);
  });
});

test("desktop restart rechecks the installation before dispatch and allows retry", { timeout: 5_000 }, async t => {
  const { adapter, list, reload, recover } = await setupDesktopRestart(t, "desktop");
  assert.equal((await list()).restartTargets.length, 1);
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const probe = adapter.probe.bind(adapter);
  const recheck = t.mock.method(adapter, "probe", async (entry: string) => {
    enter();
    await waiting;
    return { ...await probe(entry), kind: "cli" };
  });
  const rejected = assert.rejects(reload("reopen-desktop"), { code: "NOT_SUPPORTED" });
  await entered;
  resume();
  await rejected;
  assert.equal(recover.mock.callCount(), 0);

  recheck.mock.restore();
  assert.deepEqual(await reload("reopen-desktop"), { recovered: true, action: "reopen-desktop" });
  assert.equal(recover.mock.callCount(), 1);
});

function pauseDesktopProbe(t: TestContext, adapter: FakeAdapter) {
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const probe = adapter.probe.bind(adapter);
  t.mock.method(adapter, "probe", async (entry: string) => {
    enter();
    await waiting;
    return probe(entry);
  });
  return { entered, resume };
}

test("desktop restart rejects a registration rebound to another target while selecting the installation", { timeout: 5_000 }, async t => {
  const { adapter, chase, core, entryPath, recover, reload, root } = await setupDesktopRestart(t, "desktop");
  const other = new FakeAdapter(adapter.nativeDir, "alternate-desktop");
  const recoverOther = t.mock.fn(async ({ action }: HarnessRecoverOptions) => ({ recovered: true, action }));
  Object.assign(other.capabilities, adapter.capabilities);
  Object.assign(other, { kind: "desktop", recover: recoverOther });
  chase.adapters.register(other);
  const otherEntry = join(root, "alternate-desktop");
  await writeFile(otherEntry, "Fixture executable\n", { mode: 0o755 });

  invalidateHarnessCapabilities(adapter, entryPath);
  const { entered, resume } = pauseDesktopProbe(t, adapter);
  const pending = reload("reopen-desktop");
  try {
    await Promise.race([entered, pending]);
    const saved = await core<{ targetId: string; granted: boolean }>("harnesses.save", {
      id: "local", targetId: other.targetId, entryPath: otherEntry, confirm: true,
    });
    assert.deepEqual([saved.targetId, saved.granted], [other.targetId, true]);
  } finally { resume(); }
  await assert.rejects(pending, { code: "FAILED_PRECONDITION", message: "The registered Harness changed. Select the desktop app again." });
  assert.deepEqual([recover.mock.callCount(), recoverOther.mock.callCount()], [0, 0]);

  assert.deepEqual(await core("hostMcp.reload", { targetId: other.targetId, harnessId: "local", action: "reopen-desktop", confirmed: true }),
    { recovered: true, action: "reopen-desktop" });
  assert.deepEqual([recover.mock.callCount(), recoverOther.mock.callCount()], [0, 1]);
  assert.equal(recoverOther.mock.calls[0].arguments[0].installation.entryPath, otherEntry);
});

test("desktop restart rejects a replaced adapter before dispatch and retries with the current instance", { timeout: 5_000 }, async t => {
  const { adapter, chase, list, recover, reload } = await setupDesktopRestart(t, "desktop");
  assert.equal((await list()).restartTargets.length, 1);
  const replacement = new FakeAdapter(adapter.nativeDir, adapter.targetId);
  const recoverReplacement = t.mock.fn(async ({ action }: HarnessRecoverOptions) => ({ recovered: true, action }));
  Object.assign(replacement.capabilities, adapter.capabilities);
  Object.assign(replacement, { kind: "desktop", recover: recoverReplacement });

  const { entered, resume } = pauseDesktopProbe(t, adapter);
  const pending = reload("reopen-desktop");
  try {
    await Promise.race([entered, pending]);
    chase.adapters.register(replacement, { replace: true });
  } finally { resume(); }
  await assert.rejects(pending, { code: "FAILED_PRECONDITION", message: "The desktop adapter changed. Select the desktop app again." });
  assert.deepEqual([recover.mock.callCount(), recoverReplacement.mock.callCount()], [0, 0]);

  assert.deepEqual(await reload("reopen-desktop"), { recovered: true, action: "reopen-desktop" });
  assert.deepEqual([recover.mock.callCount(), recoverReplacement.mock.callCount()], [0, 1]);
});

test("Host MCP offers client restart cards only for eligible desktop installations", async t => {
  for (const [name, kind, installation, expected] of [
    ["ChatGPT CLI", "cli", { capabilities: { openDesktop: true } }, false],
    ["desktop without installation capability", "desktop", { capabilities: { openDesktop: false } }, false],
    ["available desktop bundle", "desktop", {}, true],
  ] as const) {
    await t.test(name, async t => {
      const { adapter, runtime, resources, hostMcp, list } = await setupDesktopRestart(t, kind, installation);
      const catalogMethod = "hostMcp.catalog", id = owner.callerId;
      runtime.registerModule({
        manifest: { id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "capability",
          capabilities: [{ name: "groups", version: 1, methods: [catalogMethod] }] },
        activate: () => ({ methods: { [catalogMethod]: () => ({ providerPluginId: id, providerVersion: "1.0.0", channels: {} }) } }),
      });
      const stale = { targetId: adapter.targetId, stale: true, adapterVersion: "2.0.0", suggestedAction: "reopen-desktop",
        reason: "BRIDGE_VERSION_MISMATCH" } as const;
      const syncHostMcp = t.mock.fn(async (): Promise<HostMcpSyncResult> => ({ ...stale, updatedChannels: [], hostReloadRequired: true }));
      Object.assign(adapter, { syncHostMcp });
      const snapshots: Array<Promise<void>> = [];
      const off = runtime.onEvent(HOST_MCP_STALE_EVENT, raw => {
        snapshots.push(resources.notifications.hostMcp((raw as { items: HostMcpStaleStatus[] }).items));
      });
      t.after(off);

      await hostMcp.refresh();
      await Promise.all(snapshots);
      assert.equal(syncHostMcp.mock.callCount(), 1);
      assert.deepEqual(hostMcp.status().items.map(({ stale, suggestedAction, reason }) => [stale, suggestedAction, reason]),
        [[true, expected ? "reopen-desktop" : undefined, expected ? "BRIDGE_VERSION_MISMATCH" : undefined]]);
      assert.deepEqual((await list()).items.map(item => item.clientRestart?.targetId), expected ? [adapter.targetId] : []);

      // An adapter status alone cannot enable a client restart notification.
      await resources.notifications.hostMcp([stale]);
      assert.deepEqual((await list()).items.map(item => item.clientRestart?.targetId), expected ? [adapter.targetId] : []);
    });
  }
});

test("Host MCP recovery clears the card when an earlier update is still checking installations", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const counts: number[] = [];
  let first = true;
  const store = new Notifications(join(dir, "notification-state.json"), async () => {
    if (first) {
      first = false;
      enter();
      await waiting;
    }
    return [{ targetId: "desktop", harnessId: "local", displayName: "Desktop", available: true }];
  }, snapshot => counts.push(snapshot.unreadCount));
  const stale = { targetId: "desktop", stale: true, suggestedAction: "reopen-desktop" } as const;
  const pending = store.hostMcp([stale]);
  await entered;
  const recovered = store.hostMcp([{ ...stale, stale: false }]);
  resume();
  await Promise.all([pending, recovered]);
  assert.deepEqual(counts, [1, 0]);
  assert.deepEqual((await store.methods()["notifications.list"]()).items, []);
});

test("notification suppression survives a restart and a new version is unread", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "notification-state.json");
  const create = () => new Notifications(file, async () => [], () => {});
  const initial = create().methods();
  const update = { dedupKey: "system:APP_UPDATE_AVAILABLE:hikoo", category: "system",
    severity: "info", title: "Update available", body: "A new version is available", fingerprint: "v1" };
  const { item } = await initial["notifications.upsert"](update);
  await initial["notifications.dismiss"]({ id: item.id });
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  const restored = create();
  await restored.load();
  const rpc = restored.methods();
  assert.equal((await rpc["notifications.upsert"](update)).item.dismissed, true);
  await rpc["notifications.upsert"]({ ...update, fingerprint: "v2" });
  assert.equal((await rpc["notifications.list"]()).unreadCount, 1);
  await assert.rejects(rpc["notifications.upsert"]({ ...update,
    actions: [{ kind: "recover-harness", label: "Restart" }] }));
});

test("only a real recovery replaces a quota warning with one reset notice", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const list = store.methods()["notifications.list"];
  const snapshot = { scope: "gateway", scopeId: "go", source: "adapter-query",
    checkedAt: "2026-12-07T00:00:00Z", state: "low", windows: [{ key: "5h", usedPercent: 90 }] } as const;
  await store.quota({ ...snapshot, windows: [...snapshot.windows] });
  await store.quota({ ...snapshot, state: "ok", stale: true, windows: [{ key: "5h", usedPercent: 0 }] });
  assert.deepEqual((await list()).items.map(row => row.quota?.state), ["low"]);
  const recovered = { ...snapshot, checkedAt: "2026-12-07T05:00:00Z", state: "ok" as const, windows: [{ key: "5h", usedPercent: 0 }] };
  await store.quota(recovered);
  await store.quota(recovered);
  assert.deepEqual((await list()).items.map(row => row.quota?.state), ["reset"]);
});

test("quota alerts and recovery expose the provider window label", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const list = store.methods()["notifications.list"];
  const snapshot = { scope: "gateway", scopeId: "go", source: "response-header", checkedAt: "2026-12-07T00:00:00Z" } as const;
  const window = { key: "5h", label: "Claude 5h", windowMinutes: 300 };

  for (const [state, usedPercent] of [["low", 90], ["exhausted", 100]] as const) {
    await t.test(state, async () => {
      await store.quota({ ...snapshot, state, windows: [{ ...window, usedPercent }] });
      assert.partialDeepStrictEqual((await list()).items, [{ body: "Check quota status.",
        quota: { state, windowKey: "5h", windowLabel: "Claude 5h", windowMinutes: 300, remainingPercent: 100 - usedPercent } }]);
    });
  }

  await t.test("reset", async () => {
    await store.quota({ ...snapshot, state: "ok", windows: [{ ...window, label: "Claude 5H", usedPercent: 0 }] });
    assert.partialDeepStrictEqual((await list()).items, [{ quota: { state: "reset", windowKey: "5h", windowLabel: "Claude 5H", windowMinutes: 300 } }]);
  });

  await t.test("reset after a window disappears", async () => {
    const another = { ...snapshot, scopeId: "other" };
    await store.quota({ ...another, state: "low", windows: [{ ...window, usedPercent: 90 }] });
    await store.quota({ ...another, state: "ok", windows: [] });
    const item = (await list()).items.find(row => row.quota?.scopeId === another.scopeId);
    assert.partialDeepStrictEqual(item, { quota: { state: "reset", windowKey: "5h", windowLabel: "Claude 5h", windowMinutes: 300 } });
  });
});

test("W8-05 a video bucket does not raise a gateway alert when text windows are available", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const list = store.methods()["notifications.list"];
  const video = { key: "video-7d", group: "video", usedPercent: 100 } as const;
  const snapshot = { scope: "gateway", scopeId: "mm", state: "low", source: "adapter-query", checkedAt: new Date().toISOString() } as const;
  await store.quota({ ...snapshot, windows: [{ key: "text-5h", group: "text", usedPercent: 90 }, video] });
  await store.quota({ ...snapshot, scopeId: "media", state: "exhausted", windows: [video] });
  assert.deepEqual((await list()).items.map(row => [row.quota?.scopeId, row.quota?.windowKey, row.severity]).sort(),
    [["media", "video-7d", "error"], ["mm", "text-5h", "warn"]]);
});

test("quota notifications prefer window ratios and preserve absolute balances", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const scenarios: { window: QuotaWindow; percent?: number }[] = [
    { window: { key: "7d", remaining: 5, limit: 100 }, percent: 5 },
    { window: { key: "primary", remaining: 5, limit: 100, usedPercent: 90, unit: "requests" }, percent: 5 },
    { window: { key: "usd", remaining: 0.9, limit: 10, unit: "usd" } },
    { window: { key: "cny", remaining: 0.9, limit: 10, unit: "cny" } },
    { window: { key: "credits", remaining: 120, limit: 1000, unit: "credits" } },
    { window: { key: "fallback", remaining: 2, limit: 0, usedPercent: 85 }, percent: 15 },
    { window: { key: "absolute", status: "low", remaining: 12, unit: "requests" } },
    { window: { key: "zero", remaining: 0, limit: 100, usedPercent: 95 }, percent: 0 },
    { window: { key: "unreported", status: "low" } },
  ];
  await store.quota({ scope: "gateway", scopeId: "go", state: "low", source: "response-header",
    checkedAt: "2026-12-07T00:00:00Z", windows: scenarios.map(({ window }) => window) });
  const { items } = await store.methods()["notifications.list"]();

  for (const { window, percent } of scenarios) await t.test(window.key, () => {
    const quota = items.find(item => item.quota?.windowKey === window.key)?.quota;
    assert.ok(quota);
    assert.equal(quota.remainingPercent, percent);
    assert.equal(Object.hasOwn(quota, "remainingPercent"), percent !== undefined);
    assert.deepEqual([quota.remaining, quota.limit, quota.unit], [window.remaining, window.limit, window.unit]);
  });
});

test("shared and model family quota recovery touch only their own notifications", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const row = { scope: "harness", scopeId: "local", source: "runtime-error",
    checkedAt: "2026-12-07T00:00:00Z", state: "exhausted" } as const;
  await store.quota(row);
  for (const bucket of ["claude", "gemini"]) await store.quota({ ...row, bucket });
  const list = store.methods()["notifications.list"];
  const shared = (await list()).items.find(item => item.quota && !item.quota.bucket);
  assert.ok(shared?.quota);
  assert.equal(Object.hasOwn(shared.quota, "displayName"), false);
  await store.quota({ ...row, state: "ok" });
  await store.quota({ ...row, bucket: "gemini", state: "ok" });
  const { items } = await list();
  assert.deepEqual(items.map(item => [item.quota?.bucket, item.quota?.state, item.quota?.displayName]).sort(),
    [[undefined, "reset", undefined], ["claude", "exhausted", "local · Claude"], ["gemini", "reset", "local · Gemini"]]);
});

test("expired windows reset once and rounded times preserve dismissal across a restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const create = () => new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const store = create();
  const clock = { now: Date.parse("2026-12-07T00:00:00Z") };
  t.mock.method(Date, "now", () => clock.now);
  const alert = { scope: "gateway", scopeId: "go", source: "response-header", state: "low", remaining: 5, limit: 100,
    checkedAt: new Date(clock.now).toISOString(), windows: [
      { key: "5h", usedPercent: 90, resetsAt: "2026-12-07T05:00:00.000Z" }, { key: "rpm", usedPercent: 10 },
    ] } as const;
  await store.quota({ ...alert, windows: [...alert.windows] });
  const initial = await store.methods()["notifications.list"]();
  assert.deepEqual(initial.items.map(item => item.quota?.windowKey).sort(), ["5h", "balance"]);
  await store.methods()["notifications.dismiss"]({ id: initial.items.find(item => item.quota?.windowKey === "5h")!.id });

  const restored = create();
  await restored.load();
  await restored.restoreQuota([{ ...alert, windows: [{ ...alert.windows[0], resetsAt: "2026-12-07T05:00:00.333Z" }, alert.windows[1]] }]);
  const list = restored.methods()["notifications.list"];
  assert.deepEqual((await list()).items.map(item => item.quota?.windowKey), ["balance"]);
  clock.now = Date.parse("2026-12-07T05:00:01Z");
  const recovered = { ...alert, state: "ok" as const, remaining: 100, windows: [], checkedAt: new Date(clock.now).toISOString() };
  await restored.quota(recovered);
  await restored.quota(recovered);
  assert.deepEqual((await list()).items.map(item => [item.quota?.windowKey, item.quota?.state]).sort(), [["5h", "reset"], ["balance", "reset"]]);
});

test("overall exhaustion prevents recovery from otherwise healthy windows", async t => {
  const dir = await mkdtemp(join(tmpdir(), "notifications-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Notifications(join(dir, "notification-state.json"), async () => [], () => {});
  const snapshot = { scope: "gateway", scopeId: "go", checkedAt: "2026-12-07T00:00:00Z" } as const;
  await store.quota({ ...snapshot, source: "response-header", state: "low", windows: [{ key: "5h", usedPercent: 90 }] });
  await store.quota({ ...snapshot, source: "runtime-error", state: "exhausted", windows: [{ key: "5h", usedPercent: 10 }] });
  const { items } = await store.methods()["notifications.list"]();
  assert.deepEqual(items.map(item => [item.quota?.windowKey, item.quota?.state]).sort(), [["5h", "low"], ["balance", "exhausted"]]);
});
