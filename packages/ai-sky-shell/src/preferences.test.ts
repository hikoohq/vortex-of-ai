import * as assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type * as Electron from "electron";
import { DEFAULT_UI_PREFERENCES, forbidden, sanitizeUiPreferences, uiPreferencesEqual, unavailable, type ShellInvokeEnvelope, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { SKY_IPC } from "./channels.js";
import { resolveDesktopTarget, resolveDesktopUserDataDir } from "./desktop.js";
import { uiCoreMethod } from "./core-ui-method.js";
import { PreferencesStore, validateWorkspaceDirectoryPatch } from "./preferences.js";
import { launchSkyShell, resolveWindowBackgroundColor } from "./shell.js";

test("desktop preferences persist typed values and broadcast only changes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-preferences-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "ui-preferences.json");
  const store = new PreferencesStore({ filePath });
  const reload = () => new PreferencesStore({ filePath }).load();
  const initial = await store.load(), observations: UiPreferences[] = [];
  store.subscribe(prefs => observations.push(prefs));
  for (const [field, before, after] of [
    ["sound", false, true], ["startupLanding", "catalog", "written-chat"], ["windowFrame", "book", "borderless"], ["transcriptLayout", "bubble", "editorial"],
    ["confirmBeforeSave", false, true], ["feedbackOrb", true, false], ["aiContextBadgeIcon", "spark", "eye"], ["chatImageLimit", 10, 20],
    ["showEvalDistillActions", false, true], ["defaultTerminalApp", "cli-workbench", "ghostty"], ["quotaAutoRefresh", true, false],
  ] as const) {
    assert.equal(initial[field], before);
    const count = observations.length, patch = { [field]: after };
    assert.equal((await store.update(patch))[field], after);
    await store.update(patch);
    assert.deepEqual(observations.slice(count).map(prefs => prefs[field]), [after]);
    assert.equal((await reload())[field], after);
  }
  const count = observations.length;
  for (let i = 0; i < 2; i++) await store.applyExternal({ transcriptLayout: "bubble" });
  assert.deepEqual(observations.slice(count).map(prefs => prefs.transcriptLayout), ["bubble"]);
  assert.equal((await reload()).transcriptLayout, "editorial");
  assert.equal((await reload()).quotaAutoRefresh, false);
  assert.equal(DEFAULT_UI_PREFERENCES.quotaAutoRefresh, true);
  assert.equal(uiPreferencesEqual(initial, { ...initial, quotaAutoRefresh: false }), false);
  assert.equal(initial.feedbackOrbBottomRatio, undefined);
  await store.update({ feedbackOrbBottomRatio: 0.123456 });
  assert.equal((await reload()).feedbackOrbBottomRatio, 0.1235);
  assert.equal(sanitizeUiPreferences({ feedbackOrbBottomRatio: Infinity }, await reload()).feedbackOrbBottomRatio, 0.1235);
  for (const [input, expected] of [[-0.1, 0], [1.1, 1]]) assert.equal(sanitizeUiPreferences({ feedbackOrbBottomRatio: input }).feedbackOrbBottomRatio, expected);
  await writeFile(filePath, JSON.stringify({ sound: "true", windowFrame: "invalid", transcriptLayout: "invalid", confirmBeforeSave: "false", showEvalDistillActions: "true", quotaAutoRefresh: "false" }));
  const restored = await reload();
  assert.deepEqual([restored.sound, restored.confirmBeforeSave, restored.showEvalDistillActions], [false, false, false]);
  assert.equal(restored.quotaAutoRefresh, true);
  const invalid = await new PreferencesStore({ filePath, defaults: { sound: true, windowFrame: "borderless" } }).load();
  assert.deepEqual([invalid.sound, invalid.windowFrame, invalid.transcriptLayout], [true, "book", "bubble"]);
  await writeFile(filePath, JSON.stringify({ confirmBeforeSave: true }));
  assert.equal((await reload()).confirmBeforeSave, true);
  await writeFile(filePath, JSON.stringify({ lastPageId: "harness", defaultTerminalApp: "invalid" }));
  const migrated = await reload();
  assert.deepEqual([migrated.lastPageId, migrated.defaultTerminalApp, migrated.quotaAutoRefresh], ["plugin-hikoo-path-of-ai", "cli-workbench", true]);
  let remote = sanitizeUiPreferences({ theme: "night" }, DEFAULT_UI_PREFERENCES);
  const wtLog: Array<[string, boolean | undefined]> = [];
  const wt = new PreferencesStore({ writeThrough: async patch => (remote = sanitizeUiPreferences(patch, remote)) });
  await wt.load();
  wt.subscribe(({ theme, sound }) => wtLog.push([theme, sound]));
  assert.deepEqual([((await wt.update({ sound: true })).theme), wt.get().sound], ["night", true]);
  await wt.update({ sound: true });
  assert.deepEqual(wtLog, [["night", true]]);
});

test("only the main host can change the persisted external MCP preference", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-mcp-prefs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "ui-preferences.json");
  await writeFile(filePath, JSON.stringify({ locale: "en", theme: "night" }));
  const preferences = new PreferencesStore({ filePath });
  const protocol = { handle() {} };
  const session = { protocol };
  let nextId = 0;
  class Contents extends EventEmitter {
    readonly id = ++nextId;
    readonly mainFrame = { url: "" };
    readonly session = session;
    getURL() { return this.mainFrame.url; }
    isDestroyed() { return false; }
    setWindowOpenHandler() {}
    send() {}
  }
  class Window extends EventEmitter {
    readonly webContents = new Contents();
    isDestroyed() { return false; }
    async loadURL(url: string) { this.webContents.mainFrame.url = url; }
    close() { this.webContents.emit("destroyed"); this.emit("closed"); }
  }
  const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, patch: object) => Promise<ShellInvokeEnvelope<UiPreferences>>>();
  const electron = {
    app: { isReady: () => true, whenReady: async () => {}, getPath: () => dir, getVersion: () => "1.0.0" }, BrowserWindow: Window,
    protocol, session: { defaultSession: session }, nativeTheme: {}, dialog: {},
    ipcMain: { handle: handlers.set.bind(handlers) },
  } as unknown as typeof Electron;
  const options = { electron, userDataDir: dir, hikooHome: dir, preferences };
  const main = await launchSkyShell({ ...options, entry: { mode: "main", appId: "hikoo.test", title: "Host", entryUrl: "vortex://app/" } });
  t.after(main.close);
  const plugin = await launchSkyShell({ ...options, entry: {
    mode: "standalone", appId: "example.plugin", pluginId: "example.plugin", title: "Tool", entryUrl: "vortex://example.plugin/",
  } });
  t.after(plugin.close);
  const harness = await launchSkyShell({ ...options, entry: {
    mode: "standalone", builtinTarget: "harness", appId: "hikoo.test", title: "Harness", entryUrl: "vortex://app/",
  } });
  t.after(harness.close);
  const set = (window: Electron.BrowserWindow, patch: object) => {
    const sender = window.webContents;
    return handlers.get(SKY_IPC.PREFS_SET)!({ sender, senderFrame: sender.mainFrame } as Electron.IpcMainInvokeEvent, patch);
  };
  const changes: Array<boolean | undefined> = [];
  preferences.subscribe(prefs => changes.push(prefs.externalMcpEnabled));
  for (const { window } of [plugin, harness]) {
    const blocked = await set(window, { externalMcpEnabled: true, locale: "zh-CN" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, "FORBIDDEN");
  }
  assert.equal(preferences.get().locale, "en");
  assert.equal(preferences.get().externalMcpEnabled, false);
  for (const enabled of [true, false]) {
    const saved = await set(main.window, { externalMcpEnabled: enabled });
    assert.equal(saved.ok, true);
    assert.ok(saved.result);
    assert.equal(saved.result.externalMcpEnabled, enabled);
    assert.equal((await new PreferencesStore({ filePath }).load()).externalMcpEnabled, enabled);
  }
  assert.deepEqual(changes, [true, false]);
});

test("desktop locale defaults can change until the user saves a locale", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-language-preferences-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "ui-preferences.json");
  const store = new PreferencesStore({ filePath });
  assert.equal((await store.setDefaultLocale("en")).locale, "en");
  assert.equal(store.hasSavedFile, false);
  await store.update({ locale: "en" });
  assert.equal(store.hasSavedFile, true);
  assert.equal((await store.setDefaultLocale("zh-CN")).locale, "en");
  assert.equal((await new PreferencesStore({ filePath }).setDefaultLocale("zh-CN")).locale, "en");
});

test("identity UI dispatch distinguishes the Path proxy and an explicit core call", () => {
  const path = "hikoo.path-of-ai", hand = "hikoo.hand-of-ai";
  for (const method of ["identities.list", "identities.get", "identities.remove", "core.identities.list", "core.resources.list"])
    assert.equal(uiCoreMethod(method, path), undefined, method);
  assert.equal(uiCoreMethod("identities.catalog", path), "identities.catalog");
  assert.equal(uiCoreMethod("core.identities.get", path), "identities.get");
  assert.equal(uiCoreMethod("identities.get", hand), "identities.get");
  assert.equal(uiCoreMethod("identities.remove", hand), "identities.remove");
});

test("workspace directory writes reject invalid values and host snapshots clear the saved path", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "hikoo-directory-preferences-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oldDir = join(dir, "workspaces"), refusedDir = join(dir, "unapproved");
  let remote = sanitizeUiPreferences({ defaultWorkspacesDir: oldDir });
  const remoteWrite = t.mock.fn(async (patch: Partial<UiPreferences>) => {
    if (patch.defaultWorkspacesDir === refusedDir) throw forbidden("Host refused the setting.");
    remote = sanitizeUiPreferences(JSON.parse(JSON.stringify(patch)), remote);
    return remote;
  });
  const store = new PreferencesStore({
    defaults: { defaultWorkspacesDir: oldDir },
    validatePatch: patch => validateWorkspaceDirectoryPatch(patch, join(dir, ".hikoo")),
    writeThroughReturnsFullSnapshot: true,
    writeThrough: remoteWrite,
  });
  await assert.rejects(store.update({ defaultWorkspacesDir: "relative" }), {
    code: "INVALID_ARGUMENT", details: { code: "DEFAULT_WORKSPACES_DIR_INVALID", reason: "relative_path" },
  });
  assert.equal(remoteWrite.mock.callCount(), 0);
  await assert.rejects(store.update({ defaultWorkspacesDir: refusedDir }), { code: "FORBIDDEN" });
  assert.equal((await store.update({})).defaultWorkspacesDir, oldDir);
  assert.equal(remoteWrite.mock.callCount(), 1);
  assert.equal((await store.update({ defaultWorkspacesDir: "" })).defaultWorkspacesDir, undefined);
  await store.update({ defaultWorkspacesDir: oldDir });
  assert.equal((await store.applyExternal(DEFAULT_UI_PREFERENCES, { replace: true })).defaultWorkspacesDir, undefined);
});

test("a rejected offline directory save or reset rolls back to the confirmed host preferences", async () => {
  const confirmed = sanitizeUiPreferences({ defaultWorkspacesDir: "/approved", theme: "night" });
  for (const [draft, retry] of [["/new-workspaces", {}], ["", { sound: true }]] as const) {
    let calls = 0;
    const store = new PreferencesStore({
      writeThroughReturnsFullSnapshot: true,
      writeThrough: async () => {
        if (++calls === 1) throw unavailable("Host is offline.");
        throw forbidden("Host refused the setting.");
      },
    });
    await store.applyExternal(confirmed, { replace: true });
    const changes: UiPreferences[] = [];
    store.subscribe(prefs => changes.push(prefs));
    assert.equal((await store.update({ defaultWorkspacesDir: draft })).defaultWorkspacesDir, draft || undefined);
    await assert.rejects(store.update(retry), { code: "FORBIDDEN" });
    assert.deepEqual(store.get(), confirmed);
    assert.deepEqual(changes, [sanitizeUiPreferences({ defaultWorkspacesDir: draft }, confirmed), confirmed]);
    assert.deepEqual(await store.update({}), confirmed);
    assert.equal(calls, 2);
  }
});

test("external MCP disk confirmation notifies subscribers even when the draft already matches", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-mcp-confirm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "ui-preferences.json");
  const disk = new PreferencesStore({ filePath });
  for (const source of ["retry", "broadcast"]) {
    await disk.update({ externalMcpEnabled: false });
    let online = false;
    const writes = new EventEmitter();
    const store = new PreferencesStore({
      retryDelaysMs: [source === "retry" ? 15 : 60_000],
      async writeThrough(patch) {
        if (!online) throw unavailable("Host is offline.");
        const saved = await disk.update(patch);
        writes.emit("saved");
        return saved;
      },
    });
    const changes: Array<boolean | undefined> = [];
    store.subscribe(prefs => changes.push(prefs.externalMcpEnabled));
    assert.equal((await store.update({ externalMcpEnabled: true })).externalMcpEnabled, true);
    assert.equal((await disk.load()).externalMcpEnabled, false);
    await store.update({});
    assert.deepEqual(changes, [true]);
    online = true;
    if (source === "retry") {
      const deadline = new AbortController();
      try {
        await Promise.race([
          once(writes, "saved", { signal: deadline.signal }),
          delay(2_000, undefined, { signal: deadline.signal }).then(() => assert.fail("automatic retry never wrote preferences")),
        ]);
      } finally { deadline.abort(); }
    } else {
      const saved = await disk.update({ externalMcpEnabled: true });
      await store.applyExternal(saved, { saved: true });
    }
    await store.update({});
    assert.equal((await new PreferencesStore({ filePath }).load()).externalMcpEnabled, true);
    assert.deepEqual(changes, [true, true], source);
    await store.applyExternal(disk.get(), { saved: true });
    assert.deepEqual(changes, [true, true]);
  }
});

test("a write-through that does not answer applies locally, keeps windows opening and is resent", async t => {
  const activeWindow = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(activeWindow));
  let accept = false;
  const sent: unknown[] = [];
  const errors: unknown[] = [];
  const store = new PreferencesStore({
    writeTimeoutMs: 30, retryDelaysMs: [40], onWriteError: (error) => errors.push(error),
    writeThrough: (patch) => { sent.push(patch); return accept ? Promise.resolve(patch) : new Promise(() => {}); },
  });
  await store.load();
  const hung = store.update({ theme: "night" });
  assert.equal((await store.load()).theme, "day");
  assert.deepEqual([(await hung).theme, errors.length], ["night", 1]);
  assert.equal((await store.applyExternal({ theme: "day", sound: true })).theme, "night");
  accept = true;
  await delay(150);
  assert.deepEqual(sent.at(-1), { theme: "night" });
  assert.deepEqual([(await store.applyExternal({ theme: "day" })).theme, store.get().sound], ["day", true]);
  assert.deepEqual([resolveDesktopUserDataDir("/h"), resolveDesktopUserDataDir("/h", "desktop-apps/hikoo.hand-of-ai")],
    [join("/h", "desktop"), join("/h", "desktop-apps", "hikoo.hand-of-ai")]);
  for (const bad of ["../escape", "/abs"]) assert.throws(() => resolveDesktopUserDataDir("/h", bad));
  assert.deepEqual([resolveDesktopTarget(null), resolveDesktopTarget(null, "hikoo.hand-of-ai"), resolveDesktopTarget("harness", "hikoo.hand-of-ai")],
    ["app", "hikoo.hand-of-ai", "harness"]);
  assert.throws(() => resolveDesktopTarget("app", "hikoo.hand-of-ai"));
  const sys = sanitizeUiPreferences({ theme: "system" }, DEFAULT_UI_PREFERENCES);
  assert.deepEqual([resolveWindowBackgroundColor(sys, true, true), resolveWindowBackgroundColor(sys, true, false), resolveWindowBackgroundColor(sys, false, true)],
    ["#0f1739", "#f3ecdf", "#04050d"]);
});
