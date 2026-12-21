import * as assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { NotificationCenterSnapshot } from "@hikoo-core/ai-law-contracts";
import { Notifications } from "../notifications.js";
import { setupSessions } from "./session-fixture.js";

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
