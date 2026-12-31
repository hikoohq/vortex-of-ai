import { execFile } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { EventEmitter } from "node:events";
import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  errorRef, HOST_PREFERENCES_CHANGED_EVENT, MOBILE_DEVICE_REVOKED_CLOSE, REMOTE_MUTUAL_PAIRED_EVENT, REMOTE_NODES_CHANGED_EVENT,
  resolveNodeColorSlot, SHELL_NODE_EVENT, SHELL_RUNTIME_CHANGED_EVENT,
  type BoundHostProfile, type MutualPairingAccept, type MutualPairingOffer, type PairedRemoteNodeSnapshot,
  type RemoteDeviceStatus, type RemoteGatewayStatus, type RemotePairingResult, type RuntimeTargetSnapshot, type ShellRuntimeState, type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { RemoteThroneClient, servicePaths, startThroneDaemon, ThroneClient } from "@hikoo-core/ai-throne-runtime";
import { generateMobileSigningKey, MobileWebSocket, mobileIdentityId, mobilePublicKey } from "@hikoo-core/ai-tide-core";
import { PreferencesStore, validateWorkspaceDirectoryPatch } from "./preferences.js";
import type { SkyThrone } from "./plugin-page.js";
import { RuntimeSwitcher } from "./runtime-switcher.js";

test("a pairing response arriving after returning to local cannot replace the active runtime", async t => {
  const root = await mkdtemp(join(tmpdir(), "runtime-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = {
    listPlugins: () => [],
    listCapabilities: () => [],
    getPluginManifest: () => undefined,
    getPluginBaseDir: () => undefined,
    call: async () => "local",
    callCapability: async () => "local",
  };
  const prefs = new PreferencesStore({ defaults: { locale: "en" } });
  let changes = 0;
  const runtime = new RuntimeSwitcher({
    userDataDir: root, hikooHome: join(root, "Hikoo Home"), local, localPreferences: prefs, powerSaveBlocker: true,
    beforeSwitch: () => { changes++; },
  });
  t.after(() => runtime.dispose());
  let unblock!: () => void;
  let started!: () => void;
  const probeStarted = new Promise<void>(resolve => { started = resolve; });
  const delayed = new Promise<void>(resolve => { unblock = resolve; });
  let closed = false;
  t.mock.method(RemoteThroneClient, "pair", async () => {
    started();
    await delayed;
    return { close: () => { closed = true; } };
  });
  const pairing = runtime.invoke("shell.runtime.pair", { code: "delayed" });
  const rejected = assert.rejects(pairing, { code: "UNAVAILABLE" });
  await probeStarted;
  const state = await runtime.invoke("shell.runtime.switch", { target: "local" });
  unblock();
  await rejected;
  assert.equal(state.activeTarget.kind, "local");
  assert.equal(state.capabilities.nativeFileDialog, true);
  assert.equal(runtime.preferences.get().locale, "en");
  assert.equal(await runtime.throne.call("vortex.core", "test", {}, { callerKind: "host", callerId: "host" }), "local");
  assert.equal(changes, 0);
  assert.equal(closed, true);
  await assert.rejects(lstat(join(root, "remote-nodes.json")), { code: "ENOENT" });
});

function waitForRuntimeState(runtime: RuntimeSwitcher, predicate: (state: ShellRuntimeState) => boolean) {
  return new Promise<ShellRuntimeState>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("Timed out waiting for runtime state."));
    }, 10_000);
    const inspect = (state: ShellRuntimeState) => {
      if (!predicate(state)) return;
      clearTimeout(timer);
      off();
      resolve(state);
    };
    const off = runtime.throne.onEvent((topic, payload) => {
      if (topic === SHELL_RUNTIME_CHANGED_EVENT) inspect(payload as ShellRuntimeState);
    });
    void runtime.invoke("shell.runtime.getState", {}).then(inspect, (error: unknown) => {
      clearTimeout(timer);
      off();
      reject(error);
    });
  });
}

test("an authoritative same-device re-pair reconnects a selected revoked node and keeps the healthy connection", async t => {
  const root = await mkdtemp(join(tmpdir(), "Runtime re-pair "));
  const key = generateMobileSigningKey();
  const deviceId = mobileIdentityId("dev", mobilePublicKey(key));
  const pairedAt = "2026-01-01T00:00:00.000Z";
  const profiles = ["Revoked", "Healthy"].map(hostAlias => {
    const hostSigningPublicKey = mobilePublicKey(generateMobileSigningKey());
    return { hostId: mobileIdentityId("host", hostSigningPublicKey), hostSigningPublicKey, hostAlias, deviceId, pairedAt,
      endpoints: { lan: [], privateNet: [] } };
  });
  const [revoked, healthy] = profiles;
  let bindings = profiles;
  const events = new EventEmitter();
  const local: SkyThrone = {
    listPlugins: () => [], listCapabilities: () => [], getPluginManifest: () => undefined, getPluginBaseDir: () => undefined,
    call: async (_plugin, method) => {
      if (method === "remote.nodes.list") return { bindings, legacyImported: true };
      if (method === "remote.client.ensureKey") return { key: key.export({ format: "der", type: "pkcs8" }).toString("base64") };
    },
    callCapability: async () => undefined,
    onEvent(listener) { events.on("event", listener); return () => { events.off("event", listener); }; },
  };
  const attempts: Array<{ hostId: string; revoke(): void; close: ReturnType<typeof t.mock.fn> }> = [];
  t.mock.method(RemoteThroneClient, "connect", async (profile: BoundHostProfile) => {
    const state = new EventEmitter();
    let target: RuntimeTargetSnapshot = {
      kind: "remote", hostId: profile.hostId, hostAlias: profile.hostAlias, platform: process.platform, status: "connected",
    };
    const close = t.mock.fn();
    attempts.push({ hostId: profile.hostId, close, revoke() {
      target = { ...target, status: "revoked", errorCode: "MOBILE_DEVICE_REVOKED" };
      state.emit("change", target);
    } });
    return { ...local, profile, get target() { return target; }, close, request: async () => ({}),
      onStateChanged(listener: (next: RuntimeTargetSnapshot) => void) { state.on("change", listener); return () => {}; } };
  });
  const runtime = new RuntimeSwitcher({ userDataDir: root, hikooHome: root, local, localPreferences: new PreferencesStore(),
    powerSaveBlocker: false, beforeSwitch() {} });
  t.after(async () => { runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  const nodeIds = ["local", revoked.hostId, healthy.hostId];
  await runtime.invoke("shell.runtime.setSelection", { nodeIds });
  await waitForRuntimeState(runtime, state => state.selectedTargets.every(target => target.status === "connected"));
  const oldRevoked = attempts.find(attempt => attempt.hostId === revoked.hostId)!;
  const oldHealthy = attempts.find(attempt => attempt.hostId === healthy.hostId)!;
  oldRevoked.revoke();
  const newPairedAt = "2026-01-02T00:00:00.000Z";
  bindings = bindings.map(node => ({ ...node, pairedAt: newPairedAt }));
  const mirrored = waitForRuntimeState(runtime, state => state.boundNodes.every(node => node.pairedAt === newPairedAt));
  events.emit("event", REMOTE_NODES_CHANGED_EVENT, { hostId: revoked.hostId });
  await mirrored;
  await delay(0);
  const state = await runtime.invoke("shell.runtime.getState", {});
  assert.deepEqual(state.selectedNodeIds, nodeIds);
  assert.deepEqual(state.selectedTargets.map(target => target.status), ["connected", "connected", "connected"]);
  assert.equal(oldRevoked.close.mock.callCount(), 1);
  assert.equal(oldHealthy.close.mock.callCount(), 0);
  assert.equal(attempts.filter(attempt => attempt.hostId === revoked.hostId).length, 2);
  assert.equal(attempts.filter(attempt => attempt.hostId === healthy.hostId).length, 1);
});

test("binding events coalesce queued reads and retain a mutual claim during a read", async t => {
  const root = await mkdtemp(join(tmpdir(), "Binding event burst "));
  const events = new EventEmitter();
  const requests: Record<string, unknown>[] = [];
  const claim = t.mock.fn();
  let readStarted!: () => void, finishRead!: () => void;
  const started = new Promise<void>(resolve => { readStarted = resolve; });
  const release = new Promise<void>(resolve => { finishRead = resolve; });
  let bindings: BoundHostProfile[] = [];
  let blockNext = false;
  const local: SkyThrone = {
    listPlugins: () => [], listCapabilities: () => [], getPluginManifest: () => undefined, getPluginBaseDir: () => undefined,
    call: async (_plugin, method, params) => {
      if (method === "remote.client.drainMutualNodes") { claim(); return []; }
      if (method !== "remote.nodes.list") return;
      requests.push(params);
      const response = { bindings, legacyImported: true };
      if (blockNext) {
        blockNext = false;
        readStarted();
        await release;
      }
      return response;
    },
    callCapability: async () => undefined,
    onEvent(listener) { events.on("event", listener); return () => { events.off("event", listener); }; },
  };
  const runtime = new RuntimeSwitcher({ userDataDir: root, hikooHome: root, local, localPreferences: new PreferencesStore(),
    powerSaveBlocker: false, beforeSwitch() {} });
  t.after(async () => { finishRead(); runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await runtime.ready();
  requests.length = 0;
  claim.mock.resetCalls();
  blockNext = true;
  for (let event = 0; event < 5; event++) events.emit("event", REMOTE_NODES_CHANGED_EVENT, {});
  await started;
  const hostSigningPublicKey = mobilePublicKey(generateMobileSigningKey());
  const hostId = mobileIdentityId("host", hostSigningPublicKey);
  bindings = [{ hostId, hostSigningPublicKey, hostAlias: "Worker", deviceId: "hk_dev_" + "a".repeat(32),
    endpoints: { lan: [], privateNet: [] }, pairedAt: "2026-01-01T00:00:00.000Z" }];
  const mirrored = waitForRuntimeState(runtime, state => state.boundNodes.some(node => node.hostId === hostId));
  events.emit("event", REMOTE_MUTUAL_PAIRED_EVENT, {});
  for (let event = 0; event < 5; event++) events.emit("event", REMOTE_NODES_CHANGED_EVENT, {});
  finishRead();
  await mirrored;
  await runtime.invoke("shell.runtime.setSelection", { nodeIds: ["local"] });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests, [{ bindingsOnly: true }, { bindingsOnly: true }]);
  assert.equal(claim.mock.callCount(), 1);
});

async function daemonNodes(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "mutual-nodes-"));
  const root = await realpath(temp);
  const privateHome = process.env.HIKOO_PRIVATE_HOME;
  process.env.HIKOO_PRIVATE_HOME = join(root, "Application Support", "Hikoo Private");
  const daemons: NonNullable<Awaited<ReturnType<typeof startThroneDaemon>>>[] = [];
  const clients: ThroneClient[] = [];
  const runtimes: RuntimeSwitcher[] = [];
  t.after(async () => {
    for (const runtime of runtimes) runtime.dispose();
    for (const client of clients) client.close();
    await Promise.all(daemons.map(daemon => daemon.stop()));
    if (privateHome === undefined) delete process.env.HIKOO_PRIVATE_HOME;
    else process.env.HIKOO_PRIVATE_HOME = privateHome;
    await rm(root, { recursive: true, force: true });
  });

  async function launch(name: string) {
    const home = join(root, "Open Data", "Hikoo " + name);
    await mkdir(join(home, "Desktop Data"), { recursive: true });
    const alias = join(temp, "Node " + name + " Link");
    await symlink(home, alias, process.platform === "win32" ? "junction" : "dir");
    const daemon = await startThroneDaemon({ home: alias });
    assert.ok(daemon);
    daemons.push(daemon);
    const client = await ThroneClient.connect({ home: alias, role: "shell", autoSpawn: false });
    clients.push(client);
    const call = <T>(method: string, params: Record<string, unknown> = {}) =>
      client.call("vortex.core", method, params) as Promise<T>;
    const enable = async (port?: string) => {
      const status = await call<RemoteGatewayStatus>("remote.config.update",
        { enabled: true, hostAlias: "Node " + name, listenHost: "127.0.0.1", ...(port && { port: Number(port) }) });
      assert.ok(status.port);
      return call<RemoteGatewayStatus>("remote.config.update",
        { privateNet: ["ws://127.0.0.1:" + status.port + "/hikoo/v1"] });
    };
    const userDataDir = join(alias, "Desktop Data");
    const startRuntime = (localPreferences = new PreferencesStore()) => {
      const runtime = new RuntimeSwitcher({ userDataDir, hikooHome: home, local: client,
        localPreferences, powerSaveBlocker: false, beforeSwitch() {} });
      runtimes.push(runtime);
      return runtime;
    };
    return { alias, home, userDataDir, call, enable, startRuntime };
  }
  return launch;
}

function waitForPreferences(runtime: RuntimeSwitcher, predicate: (prefs: UiPreferences) => boolean) {
  const current = runtime.preferences.get();
  if (predicate(current)) return Promise.resolve(current);
  return new Promise<UiPreferences>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("Timed out waiting for runtime preferences."));
    }, 5_000);
    const off = runtime.onPreferences(prefs => {
      if (!predicate(prefs)) return;
      clearTimeout(timer);
      off();
      resolve(prefs);
    });
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function mockPreferenceRuntime(t: TestContext, localPreferences: PreferencesStore,
  request: (connection: number, method: string, params: Partial<UiPreferences>) => Promise<Partial<UiPreferences>>) {
  const root = await mkdtemp(join(tmpdir(), "runtime preferences "));
  const key = generateMobileSigningKey();
  const encoded = key.export({ format: "der", type: "pkcs8" }).toString("base64");
  const hostSigningPublicKey = mobilePublicKey(generateMobileSigningKey());
  const hostId = mobileIdentityId("host", hostSigningPublicKey);
  const binding: BoundHostProfile = {
    hostId, hostSigningPublicKey, hostAlias: "B", deviceId: mobileIdentityId("dev", mobilePublicKey(key)),
    pairedAt: "2026-01-01T00:00:00.000Z", endpoints: { lan: [], privateNet: [] },
  };
  const local: SkyThrone = {
    listPlugins: () => [], listCapabilities: () => [], getPluginManifest: () => undefined, getPluginBaseDir: () => undefined,
    call: async (_plugin, method) => {
      if (method === "remote.nodes.list") return { bindings: [binding], legacyImported: true };
      if (method === "remote.client.ensureKey") return { key: encoded };
    },
    callCapability: async () => undefined,
  };
  const links: Array<{ emit(prefs: Partial<UiPreferences>): void; setStatus(status: RuntimeTargetSnapshot["status"]): void }> = [];
  t.mock.method(RemoteThroneClient, "connect", async (profile: BoundHostProfile) => {
    const events = new EventEmitter();
    const connection = links.length;
    let target: RuntimeTargetSnapshot = { kind: "remote", hostId, hostAlias: "B", platform: "linux", status: "connected" };
    links.push({
      emit: prefs => { events.emit("event", HOST_PREFERENCES_CHANGED_EVENT, prefs); },
      setStatus: status => { target = { ...target, status }; events.emit("state", target); },
    });
    return {
      ...local, profile, get target() { return target; }, close() {},
      request: (method: string, params: Partial<UiPreferences> = {}) => request(connection, method, params),
      onEvent(listener: (...args: unknown[]) => void) { events.on("event", listener); return () => { events.off("event", listener); }; },
      onStateChanged(listener: (next: RuntimeTargetSnapshot) => void) { events.on("state", listener); return () => {}; },
    };
  });
  const runtime = new RuntimeSwitcher({ userDataDir: root, hikooHome: root, local, localPreferences,
    powerSaveBlocker: true, beforeSwitch() {} });
  t.after(async () => { runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await runtime.invoke("shell.runtime.switch", { target: hostId });
  await waitForRuntimeState(runtime, state => state.activeTarget.status === "connected");
  return { runtime, links, hostId };
}

test("client writes stay independent of ordered host writes and late preference snapshots", { timeout: 8_000 }, async t => {
  const localStarted = deferred<void>();
  const finishLocal = deferred<void>();
  const local = new PreferencesStore({
    defaults: { locale: "en", theme: "night", defaultWorkspacesDir: "/local workspaces" },
    writeThrough: async patch => {
      if (patch.locale === "zh-CN") {
        localStarted.resolve();
        await finishLocal.promise;
      }
      return patch;
    },
  });
  const refresh = deferred<Partial<UiPreferences>>();
  const firstSent = deferred<void>(), secondSent = deferred<void>();
  const firstReply = deferred<Partial<UiPreferences>>(), secondReply = deferred<Partial<UiPreferences>>();
  const writes: Partial<UiPreferences>[] = [];
  let reads = 0;
  const { runtime, links } = await mockPreferenceRuntime(t, local, async (_connection, method, params) => {
    if (method === "preferences.get") {
      return reads++ === 0 ? { chatImageLimit: 12, theme: "day", locale: "zh-CN" } : refresh.promise;
    }
    writes.push(params);
    if (params.chatImageLimit === 16) {
      firstSent.resolve();
      return firstReply.promise;
    }
    secondSent.resolve();
    return secondReply.promise;
  });
  const prefs = await waitForPreferences(runtime, next => next.chatImageLimit === 12);
  assert.equal(prefs.theme, "night");
  assert.equal(prefs.locale, "en");
  assert.equal(Object.hasOwn(prefs, "defaultWorkspacesDir"), false);
  const notes: UiPreferences[] = [];
  runtime.onPreferences(next => notes.push(next));
  const [link] = links;
  link.emit({ theme: "day", locale: "zh-CN" });
  await delay(0);
  assert.deepEqual(notes, []);
  assert.equal(runtime.preferences.get().chatImageLimit, 12);

  link.setStatus("connected");
  const first = runtime.preferences.update({ locale: "zh-CN", chatImageLimit: 16 });
  await localStarted.promise;
  const second = runtime.preferences.update({ chatImageLimit: 18 });
  await delay(0);
  assert.deepEqual(writes, []);
  finishLocal.resolve();
  await firstSent.promise;
  const client = await runtime.preferences.update({ lastPageId: "hikoo.written-chat" });
  assert.equal(client.lastPageId, "hikoo.written-chat");
  assert.deepEqual(writes, [{ chatImageLimit: 16 }]);
  link.emit({ chatImageLimit: 19, theme: "day" });
  refresh.resolve({ chatImageLimit: 11 });
  firstReply.resolve({ chatImageLimit: 16 });
  assert.equal((await first).chatImageLimit, 19);
  await secondSent.promise;
  assert.deepEqual(writes, [{ chatImageLimit: 16 }, { chatImageLimit: 18 }]);
  secondReply.resolve({ chatImageLimit: 18 });
  assert.equal((await second).chatImageLimit, 18);
  assert.equal(local.get().chatImageLimit, 10);
  assert.equal(local.get().lastPageId, "hikoo.written-chat");
});

test("a local preference write completed after switching returns the remote host fields", { timeout: 8_000 }, async t => {
  const localStarted = deferred<void>();
  const finishLocal = deferred<void>();
  const local = new PreferencesStore({
    defaults: { chatImageLimit: 8, defaultWorkspacesDir: "/A/Local Workspaces" },
    writeThrough: async patch => {
      localStarted.resolve();
      await finishLocal.promise;
      return patch;
    },
  });
  const remoteHost = { chatImageLimit: 16, defaultWorkspacesDir: "/B/Team Workspaces" };
  const remoteWrites: Partial<UiPreferences>[] = [];
  const { runtime, hostId } = await mockPreferenceRuntime(t, local, async (_connection, method, params) => {
    if (method === "preferences.get") return remoteHost;
    remoteWrites.push(params);
    return {};
  });
  await runtime.invoke("shell.runtime.switch", { target: "local" });

  const pending = runtime.preferences.update({ chatImageLimit: 7, theme: "night" });
  try {
    await localStarted.promise;
    await runtime.invoke("shell.runtime.switch", { target: hostId });
    await waitForPreferences(runtime, prefs => prefs.defaultWorkspacesDir === remoteHost.defaultWorkspacesDir);
  } finally {
    finishLocal.resolve();
  }

  const result = await pending;
  assert.deepEqual({
    chatImageLimit: result.chatImageLimit, defaultWorkspacesDir: result.defaultWorkspacesDir,
  }, remoteHost);
  assert.equal(result.theme, "night");
  assert.equal(local.get().chatImageLimit, 7);
  assert.equal(local.get().defaultWorkspacesDir, "/A/Local Workspaces");
  assert.deepEqual(remoteWrites, []);
});

test("switching away cancels queued host writes and discards responses from the replaced slot", { timeout: 8_000 }, async t => {
  const sent = deferred<void>();
  const reply = deferred<Partial<UiPreferences>>();
  const writes: Partial<UiPreferences>[] = [];
  const local = new PreferencesStore({ defaults: { chatImageLimit: 7, locale: "en" } });
  const { runtime, links, hostId } = await mockPreferenceRuntime(t, local, async (connection, method, params) => {
    if (method === "preferences.get") return { chatImageLimit: connection === 0 ? 14 : 18 };
    writes.push(params);
    if (connection !== 0) return { chatImageLimit: 18, ...params };
    sent.resolve();
    return reply.promise;
  });
  const linuxPath = "/home/ubuntu/Team Workspaces";
  const pending = assert.rejects(runtime.preferences.update({ defaultWorkspacesDir: linuxPath }), { code: "UNAVAILABLE" });
  await sent.promise;
  const queued = assert.rejects(runtime.preferences.update({ chatImageLimit: 13 }), { code: "UNAVAILABLE" });
  await runtime.invoke("shell.runtime.switch", { target: "local" });
  await runtime.invoke("shell.runtime.switch", { target: hostId });
  await waitForPreferences(runtime, prefs => prefs.chatImageLimit === 18);
  const seen: UiPreferences[] = [];
  runtime.onPreferences(prefs => seen.push(prefs));
  links[0].emit({ chatImageLimit: 13 });
  reply.resolve({ chatImageLimit: 13, defaultWorkspacesDir: linuxPath });
  await Promise.all([pending, queued]);
  assert.deepEqual(seen, []);
  assert.deepEqual(writes, [{ defaultWorkspacesDir: linuxPath }]);

  links[1].setStatus("offline");
  await assert.rejects(runtime.preferences.update({ chatImageLimit: 16, locale: "zh-CN" }), { code: "UNAVAILABLE" });
  assert.equal(local.get().locale, "zh-CN");
  assert.equal(runtime.preferences.get().chatImageLimit, 18);
  assert.equal(writes.length, 1);
  links[1].setStatus("connected");
  const windowsPath = "D:\\Team Workspaces";
  const updated = await runtime.preferences.update({ defaultWorkspacesDir: windowsPath });
  assert.equal(updated.defaultWorkspacesDir, windowsPath);
  assert.deepEqual(writes[1], { defaultWorkspacesDir: windowsPath });
  assert.equal(local.get().defaultWorkspacesDir, undefined);
});

test("two daemons keep desktop client preferences on A from the main and pinned B windows", { timeout: 25_000 }, async t => {
  const launch = await daemonNodes(t);
  const a = await launch("A");
  const b = await launch("B");
  const fileA = join(a.alias, "desktop", "ui-preferences.json");
  const fileB = join(b.alias, "desktop", "ui-preferences.json");
  const aDirectory = join(a.home, "..", "Local Workspaces");
  const aLink = join(a.alias, "..", "Local Workspaces Link");
  const bDirectory = join(a.home, "Mounted Volume", "Team Workspaces");
  const bLink = join(b.alias, "..", "Team Workspaces Link");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await Promise.all([aDirectory, bDirectory, join(fileA, ".."), join(fileB, "..")]
    .map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([symlink(aDirectory, aLink, linkType), symlink(bDirectory, bLink, linkType)]);
  await Promise.all([
    writeFile(fileA, JSON.stringify({ theme: "night", locale: "en", chatImageLimit: 8,
      preventSleepWhileRunning: true, defaultWorkspacesDir: aLink })),
    writeFile(fileB, JSON.stringify({ theme: "day", locale: "zh-CN", chatImageLimit: 16 })),
  ]);

  const status = await b.enable(process.env.HIKOO_TEST_MUTUAL_B_PORT);
  const code = await b.call<RemotePairingResult>("remote.pairing.create");
  const localPreferences = new PreferencesStore({
    filePath: fileA, validatePatch: patch => validateWorkspaceDirectoryPatch(patch, a.home),
    writeThroughReturnsFullSnapshot: true,
    writeThrough: patch => a.call("secretary.delegate", { target: "host", method: "preferences.update", params: patch }),
  });
  const requests: Record<string, unknown>[] = [];
  const request = RemoteThroneClient.prototype.request;
  t.mock.method(RemoteThroneClient.prototype, "request", function (this: RemoteThroneClient, method: string,
    params?: Record<string, unknown>, timeout?: number) {
    if (method === "preferences.update") requests.push(params ?? {});
    return request.call(this, method, params, timeout);
  });

  const main = a.startRuntime(localPreferences);
  assert.equal((await main.invoke("shell.runtime.pair", { code: code.code })).activeTarget.hostId, status.hostId);
  const child = main.forWindow(status.hostId, () => {});
  t.after(() => child.dispose());
  const windows = [main, child];
  await Promise.all(windows.map(async runtime => {
    await runtime.ready();
    await runtime.preferences.load();
    const prefs = await waitForPreferences(runtime, next => next.chatImageLimit === 16);
    assert.equal(prefs.theme, "night");
    assert.equal(prefs.locale, "en");
    assert.equal(prefs.preventSleepWhileRunning, true);
    assert.equal(Object.hasOwn(prefs, "defaultWorkspacesDir"), false);
  }));

  const changes = windows.map(runtime => {
    const seen: UiPreferences[] = [];
    runtime.onPreferences(prefs => seen.push(prefs));
    return seen;
  });
  const rawPreferenceEvents: unknown[] = [];
  for (const runtime of windows) {
    runtime.throne.onEvent((topic, payload) => {
      if (topic === HOST_PREFERENCES_CHANGED_EVENT ||
          (topic === SHELL_NODE_EVENT && (payload as { topic?: string }).topic === HOST_PREFERENCES_CHANGED_EVENT))
        rawPreferenceEvents.push(payload);
    });
  }
  const untouchedB = await readFile(fileB);
  await main.preferences.update({ theme: "system", lastPageId: "hikoo.written-chat" });
  const clientPatch = { sendShortcut: "mod-enter" as const, secretaryCompleteNotification: false, futureCompactPanel: true,
    uiZoom: 1.25, unofficialBuildReminder: false };
  await child.preferences.update(clientPatch);
  assert.deepEqual(requests, []);
  assert.deepEqual(await readFile(fileB), untouchedB);
  const persistedA = await new PreferencesStore({ filePath: fileA }).load();
  for (const runtime of windows) {
    const prefs = runtime.preferences.get();
    assert.equal(prefs.theme, "system");
    assert.equal(prefs.lastPageId, "hikoo.written-chat");
    assert.equal(prefs.sendShortcut, "mod-enter");
    assert.equal(prefs.uiZoom, 1.25);
    assert.equal(prefs.unofficialBuildReminder, false);
    assert.equal(prefs.secretaryCompleteNotification, false);
    assert.equal(Reflect.get(prefs, "futureCompactPanel"), true);
  }
  assert.equal(persistedA.theme, "system");
  assert.equal(persistedA.sendShortcut, "mod-enter");
  assert.equal(persistedA.uiZoom, 1.25);
  assert.equal(persistedA.unofficialBuildReminder, false);
  assert.equal(persistedA.defaultWorkspacesDir, aLink);
  assert.equal(Reflect.get(persistedA, "futureCompactPanel"), true);
  for (const seen of changes) {
    assert.equal(seen.length, 2);
    seen.length = 0;
  }

  const delivered = windows.map(runtime => new Promise<void>(resolve => {
    const off = runtime.remote!.onEvent(topic => {
      if (topic !== HOST_PREFERENCES_CHANGED_EVENT) return;
      off();
      resolve();
    });
  }));
  await b.call("secretary.delegate", { target: "host", method: "preferences.update",
    params: { theme: "night", locale: "zh-Hans", preventSleepWhileRunning: false, futureCompactPanel: false } });
  await Promise.all(delivered);
  assert.deepEqual(changes, [[], []]);
  assert.deepEqual(rawPreferenceEvents, []);
  assert.equal(localPreferences.get().locale, "en");
  assert.equal(localPreferences.get().preventSleepWhileRunning, true);
  assert.equal(Reflect.get(main.preferences.get(), "futureCompactPanel"), true);

  const unchangedA = await readFile(fileA);
  await assert.rejects(validateWorkspaceDirectoryPatch({ defaultWorkspacesDir: bLink }, a.home),
    { details: { code: "DEFAULT_WORKSPACES_DIR_INVALID", reason: "protected_path" } });
  const patch = { defaultWorkspacesDir: bLink, chatImageLimit: 17, showCommunityExecutablePlugins: true, marketInstallPing: false };
  await main.preferences.update(patch);
  const savedB = await new PreferencesStore({ filePath: fileB }).load();
  const canonicalB = await realpath(bDirectory);
  assert.equal(savedB.defaultWorkspacesDir, canonicalB);
  assert.equal(savedB.chatImageLimit, 17);
  assert.equal(savedB.showCommunityExecutablePlugins, true);
  assert.equal(savedB.marketInstallPing, false);
  assert.equal((await waitForPreferences(child, prefs => prefs.chatImageLimit === 17)).defaultWorkspacesDir, canonicalB);
  assert.deepEqual(await readFile(fileA), unchangedA);

  await assert.rejects(child.preferences.update({ externalMcpEnabled: true }), { code: "FORBIDDEN" });
  assert.equal((await new PreferencesStore({ filePath: fileB }).load()).externalMcpEnabled, false);
  assert.deepEqual(await readFile(fileA), unchangedA);
  const reset = await child.preferences.update({ locale: "zh-CN", defaultWorkspacesDir: undefined });
  assert.equal(reset.locale, "zh-CN");
  assert.equal(Object.hasOwn(reset, "defaultWorkspacesDir"), false);
  assert.deepEqual(requests, [patch, { externalMcpEnabled: true }, { defaultWorkspacesDir: "" }]);
  assert.equal(Object.hasOwn(await waitForPreferences(main, prefs => prefs.defaultWorkspacesDir === undefined), "defaultWorkspacesDir"), false);
  const resetB = await new PreferencesStore({ filePath: fileB }).load();
  assert.equal(Object.hasOwn(resetB, "defaultWorkspacesDir"), false);
  assert.equal(resetB.locale, "zh-Hans");
  await main.invoke("shell.runtime.switch", { target: "local" });
  assert.equal(main.preferences.get().defaultWorkspacesDir, aLink);
  assert.equal(main.preferences.get().chatImageLimit, 8);
  assert.equal(child.preferences.get().chatImageLimit, 17);
});

test("real daemons enforce B opt-in before consuming the code and isolate 4403 in a mutual pairing", { timeout: 35_000 }, async t => {
  const launch = await daemonNodes(t);
  const receivedCloseCodes: number[] = [];
  const onClose = MobileWebSocket.prototype.onClose;
  t.mock.method(MobileWebSocket.prototype, "onClose", function (this: MobileWebSocket, listener: (code: number) => void) {
    return onClose.call(this, code => {
      receivedCloseCodes.push(code);
      listener(code);
    });
  });
  const a = await launch("A");
  const b = await launch("B");
  const statusA = await a.enable(process.env.HIKOO_TEST_MUTUAL_A_PORT);
  const codeA = await a.call<RemotePairingResult>("remote.pairing.create", { allowMutual: true });
  const legacy = generateMobileSigningKey();
  const encoded = legacy.export({ type: "pkcs8", format: "der" }).toString("base64");
  await writeFile(join(b.userDataDir, "remote-client-key.json"), JSON.stringify({ key: encoded }), { mode: 0o600 });
  const runtimeB = b.startRuntime();
  await assert.rejects(runtimeB.invoke("shell.runtime.pair", { code: codeA.code, mutual: true }), {
    code: "FAILED_PRECONDITION", details: { code: "MOBILE_GATEWAY_DISABLED" },
  });
  assert.equal((await b.call<RemoteGatewayStatus>("remote.config.get")).enabled, false);
  assert.deepEqual(await a.call("remote.devices.list"), []);
  await assert.rejects(lstat(join(b.userDataDir, "remote-nodes.json")), { code: "ENOENT" });

  const statusB = await b.enable(process.env.HIKOO_TEST_MUTUAL_B_PORT);
  const codeB = await b.call<RemotePairingResult>("remote.pairing.create", { allowMutual: true });
  await assert.rejects(runtimeB.invoke("shell.runtime.pair", { code: codeB.code, mutual: true }), error => {
    assert.equal((error as { code: string }).code, "INVALID_ARGUMENT");
    assert.equal(errorRef(error as { code: string; details: { code: string } }), "MB-1120");
    return true;
  });
  const paired = await runtimeB.invoke("shell.runtime.pair", { code: codeA.code, mutual: true });
  assert.deepEqual(paired.mutualResult, { requested: true, completed: true });
  assert.equal(paired.activeTarget.hostId, statusA.hostId);
  assert.deepEqual((await b.call<{ bindings: BoundHostProfile[] }>("remote.nodes.list", { includeBindings: true }))
    .bindings.map(node => node.hostId), [statusA.hostId]);
  assert.equal(paired.boundNodes[0].deviceId, mobileIdentityId("dev", mobilePublicKey(legacy)));
  assert.equal((await a.call<RemoteDeviceStatus[]>("remote.devices.list"))[0].deviceId, paired.boundNodes[0].deviceId);
  assert.equal((await b.call<{ key: string }>("remote.client.ensureKey")).key, encoded);
  const pathsA = await servicePaths(a.alias);
  const pathsB = await servicePaths(b.alias);
  const inbox = JSON.parse(await readFile(join(pathsA.privateRoot, "remote-gateway.json"), "utf8")).mutualNodes;
  assert.equal(inbox.length, 1);
  const originalPairedAt = "2025-01-02T00:00:00.000Z";
  const old: BoundHostProfile = { ...inbox[0].profile, hostAlias: "Previous B", pairedAt: originalPairedAt,
    endpoints: { lan: [], privateNet: [] } };
  const cPub = mobilePublicKey(generateMobileSigningKey());
  const offline: BoundHostProfile = { ...old, hostId: mobileIdentityId("host", cPub), hostAlias: "Offline C",
    hostSigningPublicKey: cPub };
  await writeFile(join(a.userDataDir, "remote-nodes.json"), JSON.stringify([old, offline]), { mode: 0o600 });
  const runtimeA = a.startRuntime();
  const drained = await waitForRuntimeState(runtimeA, state => state.boundNodes.some(node => node.hostAlias === "Node B"));
  assert.equal(drained.boundNodes.length, 2);
  assert.equal(drained.boundNodes[0].pairedAt, originalPairedAt);
  assert.deepEqual(drained.boundNodes[0].endpoints, statusB.endpoints);
  await runtimeA.invoke("shell.runtime.setSelection", { nodeIds: ["local", statusB.hostId, offline.hostId], multiViewMode: "overview" });
  await waitForRuntimeState(runtimeA, state => state.selectedTargets.map(node => node.status).join() === "connected,connected,offline");
  const host = { callerId: "host", callerKind: "host", windowKind: "host", webContentsId: 1 } as const;
  await assert.rejects(runtimeA.callNode(offline.hostId, "remote.config.update", { hostAlias: "Unexpected write" }, host), { code: "UNAVAILABLE" });
  assert.equal((await a.call<RemoteGatewayStatus>("remote.config.get")).hostAlias, "Node A");
  assert.equal((await b.call<RemoteGatewayStatus>("remote.config.get")).hostAlias, "Node B");
  assert.equal((await b.call<RemoteDeviceStatus[]>("remote.devices.list"))[0].deviceId, drained.boundNodes[0].deviceId);

  const revoked = waitForRuntimeState(runtimeB, state => state.activeTarget.status === "revoked");
  assert.equal(await a.call("remote.devices.revoke", { deviceId: paired.boundNodes[0].deviceId }), true);
  assert.equal((await revoked).activeTarget.errorCode, "MOBILE_DEVICE_REVOKED");
  assert.ok(receivedCloseCodes.includes(MOBILE_DEVICE_REVOKED_CLOSE));
  const result = await runtimeA.callNode(statusB.hostId, "remote.config.get", {}, host) as RemoteGatewayStatus;
  assert.equal(result.hostId, statusB.hostId);
  assert.equal((await runtimeA.invoke("shell.runtime.getState", {})).selectedTargets[1].status, "connected");
  assert.equal((await b.call<RemoteDeviceStatus[]>("remote.devices.list")).length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(pathsA.privateRoot, "remote-gateway.json"), "utf8")).mutualNodes, []);

  for (const path of [
    ...[a, b].flatMap(node => ["remote-client-key.json", "remote-nodes.json", "remote-selection.json"].map(name => join(node.userDataDir, name))),
    ...[pathsA, pathsB].flatMap(node => ["remote-gateway.json", "vault.json", "vault.key"].map(name => join(node.privateRoot, name))),
  ]) {
    const stat = await lstat(path);
    assert.equal(stat.isFile(), true);
    if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600, path);
  }
});

test("CLI mutual pairing before the first desktop launch preserves both registered device identities", { timeout: 35_000 }, async t => {
  const launch = await daemonNodes(t);
  const a = await launch("A");
  const b = await launch("B");
  const c = await launch("C");
  await a.enable(process.env.HIKOO_TEST_MUTUAL_A_PORT);
  const statusB = await b.enable(process.env.HIKOO_TEST_MUTUAL_B_PORT);
  const statusC = await c.enable(process.env.HIKOO_TEST_LEGACY_NODE_PORT);

  const legacy = generateMobileSigningKey();
  const legacyDeviceId = mobileIdentityId("dev", mobilePublicKey(legacy));
  const legacyKeyFile = join(a.userDataDir, "remote-client-key.json");
  const legacyKeyContents = JSON.stringify({ key: legacy.export({ type: "pkcs8", format: "der" }).toString("base64") });
  const codeC = await c.call<RemotePairingResult>("remote.pairing.create");
  const oldClient = await RemoteThroneClient.pair(codeC.code, { identity: legacy, cacheRoot: a.userDataDir });
  const oldBinding = oldClient.profile;
  oldClient.close();
  assert.equal((await c.call<RemoteDeviceStatus[]>("remote.devices.list"))[0].deviceId, legacyDeviceId);
  await writeFile(legacyKeyFile, legacyKeyContents, { mode: 0o600 });
  await writeFile(join(a.userDataDir, "remote-nodes.json"), JSON.stringify([oldBinding]), { mode: 0o600 });

  const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@hikoo-core/ai-throne-runtime")));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "--hikoo-home", a.alias, "remote", "pair", "--mutual"]);
  const codeA = JSON.parse(stdout) as RemotePairingResult;
  const runtimeB = b.startRuntime();
  const result = await runtimeB.invoke("shell.runtime.pair", { code: codeA.code, mutual: true });
  assert.deepEqual(result.mutualResult, { requested: true, completed: true });
  const newDeviceId = (await b.call<RemoteDeviceStatus[]>("remote.devices.list"))[0].deviceId;
  assert.notEqual(newDeviceId, legacyDeviceId);
  const vaultDeviceId = async () => {
    const { key } = await a.call<{ key: string }>("remote.client.ensureKey");
    const identity = createPrivateKey({ key: Buffer.from(key, "base64"), type: "pkcs8", format: "der" });
    return mobileIdentityId("dev", mobilePublicKey(identity));
  };
  assert.equal(await vaultDeviceId(), newDeviceId);

  const runtimeA = a.startRuntime();
  const seeded = await waitForRuntimeState(runtimeA, state => state.boundNodes.length === 2);
  assert.equal(seeded.boundNodes.find(node => node.hostId === statusB.hostId)?.deviceId, newDeviceId);
  assert.equal(await vaultDeviceId(), newDeviceId, "desktop import must preserve the identity registered during mutual pairing");
  assert.ok((await readFile(legacyKeyFile, "utf8")) === legacyKeyContents, "legacy desktop identity must remain available");
  if (process.platform !== "win32") assert.equal((await lstat(legacyKeyFile)).mode & 0o777, 0o600);

  await runtimeA.invoke("shell.runtime.setSelection", { nodeIds: ["local", statusB.hostId, statusC.hostId] });
  await waitForRuntimeState(runtimeA, state => state.selectedTargets.map(node => node.status).join() === "connected,connected,connected");
  const host = { callerId: "host", callerKind: "host", windowKind: "host", webContentsId: 1 } as const;
  for (const { hostId } of [statusB, statusC]) {
    const reply = await runtimeA.callNode(hostId, "remote.config.get", {}, host) as RemoteGatewayStatus;
    assert.equal(reply.hostId, hostId);
  }
});

test("the headless daemon adopts a reciprocal binding before the initiator commits or any desktop claims it", { timeout: 35_000 }, async t => {
  const launch = await daemonNodes(t);
  const a = await launch("A"), b = await launch("B");
  const statusA = await a.enable(process.env.HIKOO_TEST_MUTUAL_A_PORT);
  const statusB = await b.enable(process.env.HIKOO_TEST_MUTUAL_B_PORT);
  const { code } = await a.call<RemotePairingResult>("remote.pairing.create", { allowMutual: true });
  const { key } = await b.call<{ key: string }>("remote.client.ensureKey");
  const identity = createPrivateKey({ key: Buffer.from(key, "base64"), format: "der", type: "pkcs8" });
  const paired = await RemoteThroneClient.pair(code, { identity, cacheRoot: b.userDataDir });
  t.after(() => paired.close());
  const offer = await b.call<MutualPairingOffer>("remote.pairing.prepareMutual", {
    peerHostId: statusA.hostId, peerDeviceId: paired.profile.deviceId,
  });
  const accept = await paired.request<MutualPairingAccept>("remote.pairing.mutualExchange", { ...offer });

  const readPool = () => a.call<{ nodes: PairedRemoteNodeSnapshot[]; bindings: BoundHostProfile[] }>(
    "remote.nodes.list", { includeBindings: true });
  const { bindings } = await readPool();
  assert.deepEqual(bindings.map(node => [node.hostId, node.deviceId]), [[statusB.hostId, accept.deviceId]]);
  assert.deepEqual(await b.call("remote.devices.list"), []);
  const firstProbe = AbortSignal.timeout(10_000);
  for (;;) {
    const [node] = (await readPool()).nodes;
    if (node.connectionStatus !== "probing") {
      assert.equal(node.connectionStatus, "offline");
      break;
    }
    await delay(25, undefined, { signal: firstProbe });
  }

  assert.equal(await b.call("remote.pairing.commitMutual", { nonce: offer.nonce, accept }), true);
  const afterCommit = AbortSignal.timeout(10_000);
  for (;;) {
    const [node] = (await readPool()).nodes;
    if (node.connectionStatus === "connected") break;
    await delay(25, undefined, { signal: afterCommit });
  }
  const pathsA = await servicePaths(a.alias);
  const inbox = JSON.parse(await readFile(join(pathsA.privateRoot, "remote-gateway.json"), "utf8")).mutualNodes;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].profile.hostId, statusB.hostId);
  await assert.rejects(lstat(join(a.userDataDir, "remote-nodes.json")), { code: "ENOENT" });

  assert.deepEqual(await a.call("remote.nodes.remove", { hostId: statusB.hostId }), { removed: true });
  const desktop = a.startRuntime();
  assert.deepEqual((await desktop.invoke("shell.runtime.getState", {})).boundNodes, []);
  assert.deepEqual(JSON.parse(await readFile(join(pathsA.privateRoot, "remote-gateway.json"), "utf8")).mutualNodes, []);
});

test("a closed desktop discards a stale binding deleted from the daemon before restart", { timeout: 35_000 }, async t => {
  const launch = await daemonNodes(t);
  const a = await launch("A"), b = await launch("B");
  const statusB = await b.enable(process.env.HIKOO_TEST_MUTUAL_B_PORT);
  const file = join(a.userDataDir, "remote-nodes.json");
  const { code } = await b.call<RemotePairingResult>("remote.pairing.create");
  await a.call("remote.nodes.pair", { code });
  const { bindings } = await a.call<{ bindings: BoundHostProfile[] }>("remote.nodes.list", { includeBindings: true });
  assert.deepEqual(bindings.map(node => node.hostId), [statusB.hostId]);
  await writeFile(file, JSON.stringify(bindings), { mode: 0o600 });
  const runtime = a.startRuntime();
  assert.equal((await runtime.invoke("shell.runtime.getState", {})).boundNodes[0].hostId, statusB.hostId);
  await runtime.invoke("shell.runtime.switch", { target: statusB.hostId });
  runtime.dispose();

  assert.deepEqual(await a.call("remote.nodes.remove", { hostId: statusB.hostId }), { removed: true });
  assert.deepEqual(await a.call("remote.nodes.upsert", { binding: bindings[0], updateOnly: true }), { saved: false });
  assert.equal(JSON.parse(await readFile(file, "utf8"))[0].hostId, statusB.hostId);
  const restarted = a.startRuntime();
  const state = await restarted.invoke("shell.runtime.getState", {});
  assert.deepEqual(state.boundNodes, []);
  assert.deepEqual(state.selectedNodeIds, ["local"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), []);
  assert.deepEqual((await a.call<{ bindings: BoundHostProfile[] }>("remote.nodes.list", { includeBindings: true })).bindings, []);

  const next = await b.call<RemotePairingResult>("remote.pairing.create");
  const mirrored = waitForRuntimeState(restarted, state => state.boundNodes.some(node => node.hostId === statusB.hostId));
  void mirrored.catch(() => {});
  await a.call("remote.nodes.pair", { code: next.code });
  await mirrored;
  assert.equal(JSON.parse(await readFile(file, "utf8"))[0].hostId, statusB.hostId);
  assert.deepEqual((await restarted.invoke("shell.runtime.remove", { hostId: statusB.hostId })).boundNodes, []);
  assert.deepEqual((await a.call<{ bindings: BoundHostProfile[] }>("remote.nodes.list", { includeBindings: true })).bindings, []);
});

test("node colors use paired time and host ID ties, with a fixed local slot", () => {
  const nodes: BoundHostProfile[] = ["c", "b", "a", "d", "e", "f"].map((hostId, index) => ({
    hostId, hostAlias: hostId, hostSigningPublicKey: "", deviceId: "", endpoints: { lan: [], privateNet: [] },
    pairedAt: index < 3 ? "2026-01-01T00:00:00.000Z" : "2026-12-25T00:00:00.000Z",
  }));
  assert.equal(resolveNodeColorSlot("local", nodes), 0);
  assert.deepEqual(["a", "b", "c", "d", "e", "f"].map(id => resolveNodeColorSlot(id, nodes)), [1, 2, 3, 4, 5, 1]);
  assert.equal(resolveNodeColorSlot("c", [...nodes].reverse()), 3);
  assert.ok(resolveNodeColorSlot("unknown") >= 1 && resolveNodeColorSlot("unknown") <= 5);
});
