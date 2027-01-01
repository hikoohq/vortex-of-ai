import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import type * as Electron from "electron";
import { RemoteThroneClient, type PluginInventory } from "@hikoo-core/ai-throne-runtime";
import { generateMobileSigningKey, mobileIdentityId, mobilePublicKey } from "@hikoo-core/ai-tide-core";
import {
  callerKey, CHANNEL_PROVIDER_CAPABILITY, DETAIL_CODES, FEEDBACK_PREFILL_EVENT, MARKET_PLUGIN_ID, SECRETARY_REPLY_COMPLETED_EVENT,
  SHELL_MOBILE_DETAIL_CHANGED_EVENT, SHELL_NODE_EVENT, SHELL_RUNTIME_CHANGED_EVENT,
  VORTEX_BRIDGE_GLOBAL, sanitizeUiPreferences, unavailable,
  type BoundHostProfile, type RuntimeTargetSnapshot, type ShellRuntimeState,
  type EmbeddedViewBounds, type FeedbackDiagnostics, type FeedbackExportResult, type FeedbackPrefillPayload,
  type FeedbackSubmitResult, type RpcCallContext, type RpcHandler,
  type ShellHostBridge,
} from "@hikoo-core/ai-law-contracts";
import { inspectWorkspacePath } from "@hikoo-core/ai-scroll-spec";
import { SKY_IPC } from "./channels.js";
import { launchSkyDesktop, VERSION_HANDOFF_FLAG } from "./desktop.js";
import { FeedbackService } from "./feedback-service.js";
import { MACOS_PRIVACY_PANE_URLS, type MacosPermissionsOpenResult, type MacosPermissionsStatus } from "./macos-permissions.js";
import type { ShellOverlayState } from "./overlay-views.js";
import { pluginPage, type SkyThrone } from "./plugin-page.js";
import { registerStaticProtocol } from "./protocol.js";
import { PreferencesStore } from "./preferences.js";
import { QUICK_FEEDBACK_OPEN_EVENT, type QuickFeedbackOverlayState } from "./quick-feedback-contract.js";
import { electronShellCapabilities, RuntimeSwitcher } from "./runtime-switcher.js";
import { canMainWindowReceiveEvent, launchSkyShell } from "./shell.js";

const entry = { mode: "main", appId: "hikoo.test", title: "Hikoo test", entryUrl: "vortex://app/" } as const;
const official = "hikoo.path-of-ai";
const community = "example.community";
const mobileDetailMethod = "shell.setMobileDetailState";
const mobileDetailEvent = SHELL_MOBILE_DETAIL_CHANGED_EVENT;

test("the main shell accepts quota changes only from the Gate plugin owner", () => {
  const topic = "hikoo.gate-of-ai.quota.changed";
  const gate = "hikoo.gate-of-ai";
  const owner = callerKey({ callerKind: "plugin", callerId: gate });
  assert.equal(canMainWindowReceiveEvent(topic, owner, false), true);
  assert.equal(canMainWindowReceiveEvent(topic, owner, true, gate), true);
  assert.equal(canMainWindowReceiveEvent(topic, owner, true), false);
  assert.equal(canMainWindowReceiveEvent(topic, owner, false, official), false);
  assert.equal(canMainWindowReceiveEvent(topic, undefined, false), false);
  assert.equal(canMainWindowReceiveEvent(topic, "host:host", false), false);
  assert.equal(canMainWindowReceiveEvent(topic, "plugin:example.community", false), false);
  assert.equal(canMainWindowReceiveEvent(topic, "plugin:hikoo.gate-of-ai-copy", false), false);
  assert.equal(canMainWindowReceiveEvent("hikoo.gate-of-ai.other.changed", owner, false), false);
});

test("forecast preferences persist under desktop and serialize consecutive patches", async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-forecast-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = join(root, "desktop", "ui-preferences.json");
  await mkdir(join(root, "desktop"));
  await writeFile(filePath, JSON.stringify({ locale: "en" }), { mode: 0o600 });
  const store = new PreferencesStore({ filePath });
  const changes: Array<string | undefined> = [];
  store.subscribe(prefs => changes.push(prefs.quotaForecastPinnedItemId));
  const first = store.update({ quotaForecastLookback: "4h", quotaForecastCapsuleVisible: false, quotaForecastPinnedItemId: "gate" });
  const second = store.update({ quotaForecastPinnedItemId: "", quotaForecastDisabledItemIds: ["gate"], quotaForecastWindowPolicy: "5h" });
  await Promise.all([first, second]);
  assert.deepEqual(changes, ["gate", undefined]);
  assert.equal((await lstat(filePath)).mode & 0o777, 0o600);
  const reopened = new PreferencesStore({ filePath });
  const prefs = await reopened.load();
  assert.deepEqual([
    prefs.locale, prefs.quotaForecastLookback, prefs.quotaForecastCapsuleVisible, prefs.quotaForecastPinnedItemId,
    prefs.quotaForecastDisabledItemIds, prefs.quotaForecastWindowPolicy,
  ], ["en", "4h", false, undefined, ["gate"], "5h"]);
});

function setEnv(t: TestContext, key: string, value?: string) {
  const before = process.env[key];
  const set = (next?: string) => { if (next === undefined) delete process.env[key]; else process.env[key] = next; };
  set(value);
  t.after(() => set(before));
}

async function fixture(t: TestContext, {
  withEvaluationOverlays = false,
  withQuickFeedbackOverlay = false,
  loadQuickFeedback,
}: { withEvaluationOverlays?: boolean; withQuickFeedbackOverlay?: boolean; loadQuickFeedback?: () => Promise<void> } = {}) {
  const temp = await mkdtemp(join(tmpdir(), "hikoo-shell-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(join(root, "ui"));
  await writeFile(join(root, "ui", "index.html"), "");
  const overlayFiles = [];
  if (withEvaluationOverlays || withQuickFeedbackOverlay) overlayFiles.push("notification-center.html", "terminal-drawer.html");
  if (withQuickFeedbackOverlay) overlayFiles.push("quick-feedback.html", "quick-feedback.js", "quick-feedback.css");
  await Promise.all(overlayFiles.map(file => writeFile(join(root, "ui", file), "")));
  const preload = await readFile(new URL("./preload.cjs", import.meta.url), "utf8");
  function createSession() {
    const handlers = new Map<string, (request: Request) => Promise<Response>>();
    const protocol = { handle: handlers.set.bind(handlers), registerSchemesAsPrivileged() {} };
    return { protocol, handlers, on() {}, off() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  }
  const session = createSession();
  const partitions = new Map<string, ReturnType<typeof createSession>>();
  function fromPartition(partition?: string) {
    if (!partition) return session;
    let next = partitions.get(partition);
    if (!next) partitions.set(partition, next = createSession());
    return next;
  }
  let nextId = 0;
  let focusedContentsId = 0;
  const allContents = new Map<number, Contents>();
  class Contents extends EventEmitter {
    readonly id = ++nextId;
    readonly mainFrame = { url: "" };
    readonly session: ReturnType<typeof createSession>;
    readonly sent: unknown[][] = [];
    readonly edits: string[] = [];
    captures = 0;
    constructor(partition?: string) {
      super();
      this.session = fromPartition(partition);
      allContents.set(this.id, this);
    }
    async loadURL(url: string) {
      if (loadQuickFeedback && url.endsWith("/quick-feedback.html")) await loadQuickFeedback();
      this.mainFrame.url = url;
    }
    getURL() { return this.mainFrame.url; }
    send(...args: unknown[]) { this.sent.push(args); }
    setWindowOpenHandler() {}
    copy() { this.edits.push("copy"); }
    paste() { this.edits.push("paste"); }
    focus() { focusedContentsId = this.id; }
    isFocused() { return focusedContentsId === this.id; }
    async capturePage() {
      this.captures++;
      return { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" };
    }
    isDestroyed() { return false; }
    close() {
      allContents.delete(this.id);
      this.emit("destroyed");
    }
  }
  const createdViews: ContentsView[] = [];
  class ContentsView {
    readonly webContents: Contents;
    bounds: EmbeddedViewBounds = { x: 0, y: 0, width: 0, height: 0 };
    visible = true;
    constructor(readonly options: Electron.WebContentsViewConstructorOptions) {
      this.webContents = new Contents(options.webPreferences?.partition);
      createdViews.push(this);
    }
    setBackgroundColor() {}
    setBounds(bounds: EmbeddedViewBounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    setVisible(visible: boolean) { this.visible = visible; }
  }
  class Window extends EventEmitter {
    readonly webContents: Contents;
    readonly contentView = {
      children: [] as ContentsView[],
      addChildView: (view: ContentsView) => {
        this.contentView.removeChildView(view);
        this.contentView.children.push(view);
      },
      removeChildView: (view: ContentsView) => {
        this.contentView.children = this.contentView.children.filter(child => child !== view);
      },
    };
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      super();
      this.webContents = new Contents(options.webPreferences?.partition);
    }
    async loadURL(url: string) { await this.webContents.loadURL(url); }
    getContentBounds() { return { x: 0, y: 0, width: 1380, height: 880 }; }
    isDestroyed() { return false; }
    isVisible() { return true; }
    isMinimized() { return false; }
    show() {}
    focus() {}
    close() { this.webContents.close(); this.emit("closed"); }
  }
  const ipcHandlers = new Map<string, (event: { sender: Contents; senderFrame: Contents["mainFrame"] }, ...args: unknown[]) => unknown>();
  const app = Object.assign(new EventEmitter(), {
    isReady: () => false, whenReady: async () => {}, requestSingleInstanceLock: () => true,
    getPath: () => root, getVersion: () => "0.0.0", setPath() {}, setDesktopName() {}, setAppUserModelId() {}, focus() {},
  });
  const accessibilityPrompts: boolean[] = [];
  const openedUrls: string[] = [];
  const popupMenus: Array<{ window: Window; items: Electron.MenuItemConstructorOptions[] }> = [];
  const copiedLinks: string[] = [];
  const electron = {
    app, BrowserWindow: Window, WebContentsView: ContentsView, protocol: session.protocol, session: { defaultSession: session, fromPartition },
    webContents: { fromId: (id: number) => allContents.get(id) },
    nativeImage: { createFromBuffer: () => ({ toBitmap: () => Buffer.alloc(0) }) },
    nativeTheme: {}, ipcMain: { handle: ipcHandlers.set.bind(ipcHandlers) },
    Menu: {
      buildFromTemplate: (items: Electron.MenuItemConstructorOptions[]) => ({
        popup: ({ window }: { window: Window }) => popupMenus.push({ window, items }),
      }),
    },
    clipboard: { writeText: (text: string) => copiedLinks.push(text) },
    systemPreferences: {
      isTrustedAccessibilityClient(prompt: boolean) { accessibilityPrompts.push(prompt); return true; },
    },
    dialog: {
      async showOpenDialog() { return { canceled: true, filePaths: [] }; },
      async showSaveDialog() { return { canceled: true }; },
    },
    shell: { async openExternal(url: string) { openedUrls.push(url); }, showItemInFolder() {} },
  } as unknown as typeof Electron;
  const overlayProviders = withEvaluationOverlays ? ["market", "evaluation"].map(name => ({
    id: `hikoo.${name}`, capabilities: [{ name }], privileges: [name],
  })) : [];
  const throne = {
    listPlugins: () => [{ id: official }, { id: community }, ...overlayProviders],
    getPluginManifest: (id: string) => ({ id, name: id, version: "1.0.0", ui: { entry: "ui/index.html" } }),
    getPluginBaseDir: () => root, call: async () => undefined,
  } as unknown as SkyThrone;
  function bridge(view: Window | ContentsView): ShellHostBridge {
    const sender = view.webContents;
    const globals: Record<string, ShellHostBridge> = {};
    runInNewContext(preload, {
      exports: {}, process: { argv: view.options.webPreferences?.additionalArguments ?? [], platform: process.platform },
      require: () => ({
        contextBridge: { exposeInMainWorld: (key: string, value: ShellHostBridge) => { globals[key] = value; } },
        ipcRenderer: { on() {}, invoke: async (channel: string, ...args: unknown[]) =>
          ipcHandlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args) },
      }),
    });
    return globals[VORTEX_BRIDGE_GLOBAL];
  }
  const asWindow = (window: Electron.BrowserWindow) => window as unknown as Window;
  async function mount(shell: { views: import("./views.js").EmbeddedViewManager; window: Electron.BrowserWindow }, pluginId: string, bounds?: EmbeddedViewBounds) {
    const page = await pluginPage(throne, pluginId);
    assert.ok(page);
    const { url } = await shell.views.mount({ id: pluginId, url: page.url, pluginId, bounds });
    const view = asWindow(shell.window).contentView.children.find(view => view.webContents.getURL() === url);
    assert.ok(view);
    return bridge(view);
  }
  return { root, electron, throne, bridge, asWindow, mount, accessibilityPrompts, openedUrls, popupMenus, copiedLinks, createdViews };
}

test("reloading the host document hides the previous bookmark without discarding it", async t => {
  const f = await fixture(t);
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const host = f.asWindow(shell.window);
  await f.mount(shell, official);
  const view = f.createdViews.at(-1)!;
  host.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  assert.equal(view.visible, true);
  host.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(view.visible, false);
  assert.ok(host.contentView.children.includes(view));
});

test("the main process forwards quick switch from other bookmarks and leaves focused Written input alone", async t => {
  const f = await fixture(t);
  const launch = (target: Parameters<typeof launchSkyShell>[0]["entry"]) =>
    launchSkyShell({ entry: target, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  const shell = await launch(entry);
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const emitted = () => window.webContents.sent.filter(([, topic]) => topic === "shell.navigate");
  const shortcut = { type: "keyDown", code: "Digit4", key: "4", meta: process.platform === "darwin",
    control: process.platform !== "darwin", alt: false, shift: false, isAutoRepeat: false, isComposing: false };
  const press = (contents: typeof window.webContents, patch: Partial<typeof shortcut> = {}) => {
    const preventDefault = t.mock.fn();
    contents.emit("before-input-event", { preventDefault }, { ...shortcut, ...patch });
    return preventDefault.mock.callCount();
  };

  assert.equal(press(window.webContents), 1);
  assert.deepEqual(emitted(), [[SKY_IPC.EVENT, "shell.navigate", { pageId: "written-chat", section: "chat", quickSwitchIndex: 4 }]]);

  await f.mount(shell, official);
  const pathContents = f.createdViews.at(-1)!.webContents;
  pathContents.focus();
  assert.equal(press(pathContents, { code: "Digit9", key: "9" }), 1);
  assert.equal(press(pathContents, { isAutoRepeat: true }), 1);
  const beforeComposition = emitted();
  assert.equal(press(pathContents, { isComposing: true }), 0);
  assert.deepEqual(emitted(), beforeComposition);
  for (const patch of [{ code: "Numpad4" }, { code: "Digit0" }, { alt: true }, { shift: true }, { meta: true, control: true }, { type: "keyUp" }]) {
    assert.equal(press(pathContents, patch), 0);
  }
  await host.invoke("shell.syncHostContext", { blockingModalOpen: true });
  assert.equal(press(pathContents), 0);
  await host.invoke("shell.syncHostContext", { blockingModalOpen: false });

  const payload = { pageId: "written-chat", section: "chat", quickSwitchIndex: 9 };
  assert.deepEqual(emitted().at(-1), [SKY_IPC.EVENT, "shell.navigate", payload]);
  await host.invoke("shell.setBookmarkPage", { pageId: payload.pageId });
  await host.invoke("shell.dispatchFocus", payload);
  const writtenId = "plugin-hikoo-as-ai-has-written", pluginId = "hikoo.as-ai-has-written";
  const written = await pluginPage(f.throne, pluginId);
  assert.ok(written);
  await shell.views.mount({ id: writtenId, pluginId, url: written.url });
  const writtenContents = f.createdViews.at(-1)!.webContents;
  writtenContents.focus();
  assert.equal(press(writtenContents), 0);
  assert.equal(emitted().length, 2);
  assert.deepEqual(writtenContents.sent.find(([, topic]) => topic === "shell.focus"), [SKY_IPC.EVENT, "shell.focus", payload]);

  for (const pageId of ["written-secretary", "written-groups", "written-templates", "written-usage", "written-historian"]) {
    await t.test(`quick switch from ${pageId} with the Written view focused`, async () => {
      await host.invoke("shell.setBookmarkPage", { pageId });
      const before = emitted().length;
      assert.equal(press(writtenContents), 1);
      assert.deepEqual(emitted().slice(before), [[SKY_IPC.EVENT, "shell.navigate", { ...payload, quickSwitchIndex: 4 }]]);
    });
  }

  const standalone = await launch({ ...entry, mode: "standalone", builtinTarget: "harness" });
  t.after(() => standalone.close());
  assert.equal(press(f.asWindow(standalone.window).webContents), 0);
});

test("the preferences IPC returns the validation code and reason as bridge data", async t => {
  const f = await fixture(t);
  const main = await launchSkyShell({ entry, electron: f.electron, throne: f.throne,
    userDataDir: f.root, hikooHome: join(f.root, ".hikoo"), staticRootDir: join(f.root, "ui") });
  t.after(() => main.close());
  const host = f.bridge(f.asWindow(main.window));
  const before = await host.getPreferences();
  const result = await host.setPreferencesEnvelope!({ defaultWorkspacesDir: "relative" });
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "INVALID_ARGUMENT");
  assert.equal(result.error?.details?.reason, "relative_path");
  assert.deepEqual(await host.getPreferences(), before);
  const saved = await host.setPreferencesEnvelope!({ defaultWorkspacesDir: join(f.root, "workspaces") });
  assert.equal(saved.result?.defaultWorkspacesDir, join(f.root, "workspaces"));
});

test("closing a destroyed standalone tool allows the first reopen", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const desktop = await launchSkyDesktop({ entry, home: join(f.root, "home"), electron: f.electron, throne: f.throne, argv: ["--background"] });
  assert.ok(desktop);
  const tool = await desktop.openTool(official), window = f.asWindow(tool.window);
  window.webContents.once("destroyed", () => {
    window.isDestroyed = () => true;
    Object.defineProperty(window, "webContents", { get() { throw new TypeError("Object has been destroyed"); } });
  });
  await tool.close();
  const reopened = await desktop.openTool(official);
  assert.notEqual(reopened.window, tool.window);
  await reopened.close();
});

test("registered standalone Path reads references without host navigation", async t => {
  const f = await fixture(t);
  f.throne.call = async (_, method) => method === "groups.list"
    ? { secretaries: [{ id: "sec", name: "Writer", identity: "neko" }] } : {};
  const shell = await launchSkyShell({ entry: { ...entry, mode: "standalone", pluginId: official },
    electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const bridge = f.bridge(f.asWindow(shell.window));
  assert.deepEqual(await bridge.invoke("shell.identityReferences", { identityId: "neko" }), {
    available: true, items: [{ kind: "secretary", targetId: "sec", name: "Writer", match: "primary" }],
  });
  await assert.rejects(bridge.invoke("shell.navigate", { pageId: "written-chat" }), { code: "FORBIDDEN" });
});

test("host quick switch consumes Option digits and respects live preferences and blocking input", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "ui-preferences.json"), JSON.stringify({ quickSwitchShortcut: "alt" }));
  const options = { electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") };
  const shell = await launchSkyShell({ ...options, entry });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  await f.mount(shell, official);
  const embedded = window.contentView.children.find(view => view.webContents.getURL().includes(official));
  assert.ok(embedded);
  const press = (contents: typeof window.webContents, patch: Partial<Electron.Input> = {}) => {
    const preventDefault = t.mock.fn();
    contents.emit("before-input-event", { preventDefault }, {
      type: "keyDown", key: "¡", code: "Digit1", alt: true, meta: false, control: false,
      shift: false, isAutoRepeat: false, isComposing: false, ...patch,
    });
    return preventDefault.mock.callCount();
  };
  const navigations = () => window.webContents.sent.filter(([, topic]) => topic === "shell.navigate");
  assert.equal(press(window.webContents), 1);
  assert.equal(press(embedded.webContents, { code: "Digit9" }), 1);
  assert.equal(press(embedded.webContents, { isAutoRepeat: true }), 1);
  assert.deepEqual(navigations(), [1, 9].map(quickSwitchIndex => [
    SKY_IPC.EVENT, "shell.navigate", { pageId: "written-chat", section: "chat", quickSwitchIndex },
  ]));
  for (const patch of [{ code: "Numpad1" }, { code: "Digit0" }, { shift: true }, { control: true },
    { meta: true }, { isComposing: true }, { type: "keyUp" }]) {
    assert.equal(press(embedded.webContents, patch), 0, JSON.stringify(patch));
  }
  await host.invoke("shell.syncHostContext", { blockingModalOpen: true });
  assert.equal(press(window.webContents), 0);
  await host.invoke("shell.syncHostContext", { blockingModalOpen: false });
  await host.setPreferences({ quickSwitchShortcut: "off" });
  assert.equal(press(embedded.webContents), 0);
  assert.equal(navigations().length, 2);

  await host.setPreferences({ quickSwitchShortcut: "alt" });
  const standalone = await launchSkyShell({ ...options, entry: { ...entry, mode: "standalone", pluginId: official } });
  t.after(() => standalone.close());
  assert.equal(press(f.asWindow(standalone.window).webContents), 0);
});

test("quickSwitchIndex travels through host navigation only as a chat digit", async t => {
  const f = await fixture(t);
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const target = { pageId: "written-chat", section: "chat", quickSwitchIndex: 1 };
  assert.equal(await host.invoke("shell.navigate", target), true);
  assert.deepEqual(window.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", target]);
  for (const quickSwitchIndex of [0, 10, 1.5, "1", null]) {
    await assert.rejects(host.invoke("shell.navigate", { ...target, quickSwitchIndex }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(host.invoke("shell.navigate", {
    pageId: "written-secretary", quickSwitchIndex: 1,
  }), { code: "INVALID_ARGUMENT" });
});

test("mobile detail state rejects callers outside an official embed in the main shell", async t => {
  const f = await fixture(t);
  const options = { electron: f.electron, throne: f.throne, userDataDir: f.root };
  const shell = await launchSkyShell({ ...options, entry });
  t.after(() => shell.close());
  const popOut = await launchSkyShell({
    ...options, entry: { ...entry, mode: "standalone", pluginId: official }, navigateHost: async () => {},
  });
  t.after(() => popOut.close());
  const mainWindow = f.asWindow(shell.window);
  const popOutWindow = f.asWindow(popOut.window);
  const host = f.bridge(mainWindow);
  assert.ok(host.views);
  const writtenId = "hikoo.as-ai-has-written";
  const written = await f.mount(shell, writtenId);
  const callers = {
    "embedded community plugin": await f.mount(shell, community),
    "official pop-out": f.bridge(popOutWindow),
    "official plugin embedded outside the main shell": await f.mount(popOut, writtenId),
    "main host": host,
  };
  const events = () => mainWindow.webContents.sent.filter(([, topic]) => topic === mobileDetailEvent);
  for (const [caller, bridge] of Object.entries(callers)) {
    await assert.rejects(bridge.invoke(mobileDetailMethod, { active: true }), { code: "FORBIDDEN" }, caller);
  }
  assert.deepEqual(events(), []);

  assert.deepEqual(await written.invoke(mobileDetailMethod, { active: true }), { active: true });
  for (const [caller, bridge] of Object.entries(callers)) {
    await assert.rejects(bridge.invoke(mobileDetailMethod, { active: false }), { code: "FORBIDDEN" }, caller);
  }
  assert.equal(popOutWindow.webContents.sent.some(([, topic]) => topic === mobileDetailEvent), false);
  await host.views.dispose(community);
  assert.deepEqual(events(), [[SKY_IPC.EVENT, mobileDetailEvent, { active: true }]]);
  await host.views.dispose(writtenId);
  assert.deepEqual(events(), [
    [SKY_IPC.EVENT, mobileDetailEvent, { active: true }],
    [SKY_IPC.EVENT, mobileDetailEvent, { active: false }],
  ]);
});

test("mobile detail state requires a boolean and resets synchronously when the bookmark changes", async t => {
  const f = await fixture(t);
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  assert.ok(host.views);
  const writtenId = "hikoo.as-ai-has-written";
  const written = await f.mount(shell, writtenId);
  await host.invoke("shell.setBookmarkPage", { pageId: "written-chat" });
  const start = window.webContents.sent.length;
  const events = () => window.webContents.sent.slice(start).filter(([, topic]) => topic === mobileDetailEvent);

  assert.deepEqual(await written.invoke(mobileDetailMethod, { active: true }), { active: true });
  for (const params of [{}, { active: "false" }, { active: 0 }, { active: null }]) {
    await assert.rejects(written.invoke(mobileDetailMethod, params), { code: "INVALID_ARGUMENT" });
  }
  await host.invoke("shell.setBookmarkPage", { pageId: "written-chat" });
  assert.deepEqual(events(), [[SKY_IPC.EVENT, mobileDetailEvent, { active: true }]]);

  const switched = host.invoke("shell.setBookmarkPage", { pageId: "settings" });
  const expected = [
    [SKY_IPC.EVENT, mobileDetailEvent, { active: true }],
    [SKY_IPC.EVENT, mobileDetailEvent, { active: false }],
  ];
  assert.deepEqual(events(), expected);
  assert.equal(await switched, true);
  await host.views.dispose(writtenId);
  assert.deepEqual(events(), expected);
});

test("a pending mobile detail request cannot restore detail after a bookmark switch", { timeout: 3_000 }, async t => {
  const f = await fixture(t);
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const writtenId = "hikoo.as-ai-has-written";
  const written = await f.mount(shell, writtenId);
  await host.invoke("shell.setBookmarkPage", { pageId: "written-chat" });
  let entered!: () => void, release!: () => void;
  const lookup = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const getManifest = f.throne.getPluginManifest;
  t.mock.method(f.throne, "getPluginManifest", async (id: string) => {
    entered();
    await resume;
    return getManifest(id);
  });
  shell.emitEvent("throne.plugin.updated", { pluginId: writtenId });
  const rejected = assert.rejects(written.invoke(mobileDetailMethod, { active: true }), { code: "FORBIDDEN" });
  try {
    await lookup;
    await host.invoke("shell.setBookmarkPage", { pageId: "settings" });
  } finally {
    release();
  }
  await rejected;
  const states = () => window.webContents.sent.filter(([, topic]) => topic === mobileDetailEvent).map(([, , state]) => state);
  assert.deepEqual(states(), [{ active: false }, { active: false }]);

  await host.invoke("shell.setBookmarkPage", { pageId: "written-chat" });
  assert.deepEqual(await Promise.all([
    written.invoke(mobileDetailMethod, { active: true }),
    written.invoke(mobileDetailMethod, { active: false }),
  ]), [{ active: true }, { active: false }]);
  assert.deepEqual(states().slice(2), [{ active: false }, { active: true }, { active: false }]);
});

test("hidden workbench can read focus and show a bounded notification that restores its secretary", async t => {
  const f = await fixture(t);
  const sent: NativeNotification[] = [];
  let supported = false, fail = false;
  class NativeNotification extends EventEmitter {
    closed = false;
    static isSupported() { return supported; }
    constructor(readonly options: Electron.NotificationConstructorOptions) {
      super();
      if (fail) throw Error("notification unavailable");
    }
    show() { sent.push(this); }
    close() { this.closed = true; this.emit("close"); }
  }
  Object.assign(f.electron, { Notification: NativeNotification });
  const options = { electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") };
  const shell = await launchSkyShell({ ...options, entry });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const writtenId = "hikoo.as-ai-has-written";
  const written = await f.mount(shell, writtenId);
  await host.invoke("shell.setBookmarkPage", { pageId: "written-chat" });
  let minimized = false, focused = true;
  const actions: string[] = [];
  Object.assign(window, {
    isFocused: () => focused, isMinimized: () => minimized,
    restore() { minimized = false; actions.push("restore"); },
    show() { actions.push("show"); },
    focus() { focused = true; actions.push("focus"); },
  });
  const focusState = () => written.invoke("shell.windowFocusState");
  assert.deepEqual(await focusState(), { focused: true, visible: true, viewVisible: true, activeBookmark: "written-chat" });
  shell.views.hide(writtenId);
  await host.invoke("shell.setBookmarkPage", { pageId: "settings" });
  assert.deepEqual(await focusState(), { focused: true, visible: true, viewVisible: false, activeBookmark: "settings" });
  minimized = true;
  focused = false;
  assert.deepEqual(await focusState(), { focused: false, visible: false, viewVisible: false, activeBookmark: "settings" });

  const navigate = { pageId: "written-chat", section: "chat", secretaryId: "sec-a" };
  const request = { title: "Secretary", body: "Reply complete", navigate };
  const notify = () => written.invoke("shell.nativeNotify", request);
  assert.deepEqual(await notify(), { shown: false });
  supported = true;
  fail = true;
  assert.deepEqual(await notify(), { shown: false });
  fail = false;
  for (const invalid of [{ title: "one\ntwo" }, { body: "x".repeat(121) }, { navigate: { ...navigate, pageId: "settings" } }]) {
    await assert.rejects(written.invoke("shell.nativeNotify", { ...request, ...invalid }), { code: "INVALID_ARGUMENT" });
  }
  const unrelated = await f.mount(shell, official);
  await assert.rejects(unrelated.invoke("shell.nativeNotify", request), { code: "FORBIDDEN" });
  for (const bridge of [host, unrelated]) {
    await assert.rejects(bridge.invoke("shell.secretaryNotifyReady", { ready: true }), { code: "FORBIDDEN" });
  }
  const standalone = await launchSkyShell({ ...options, entry: { ...entry, mode: "standalone", pluginId: writtenId } });
  t.after(() => standalone.close());
  await assert.rejects(f.bridge(f.asWindow(standalone.window)).invoke("shell.windowFocusState"), { code: "FORBIDDEN" });
  await assert.rejects(f.bridge(f.asWindow(standalone.window)).invoke("shell.secretaryNotifyReady", { ready: true }), { code: "FORBIDDEN" });
  assert.equal(sent.length, 0);
  assert.deepEqual(await notify(), { shown: true });
  assert.deepEqual(sent[0].options, { title: request.title, body: request.body, silent: true });
  sent[0].emit("click");
  assert.deepEqual(actions, ["restore", "show", "focus"]);
  assert.deepEqual(window.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", navigate]);

  for (let i = 0; i < 17; i++) assert.deepEqual(await notify(), { shown: true });
  assert.equal(sent[0].closed, false);
  assert.equal(sent[1].closed, true);
  sent[2].emit("failed", {}, "denied");
  sent[3].emit("close");
  await shell.close();
  assert.deepEqual(sent.slice(2).filter(notification => !notification.closed), sent.slice(2, 4));
});

test("secretary completion reaches the workbench or the cold shell once and only from its owner", async t => {
  const f = await fixture(t);
  const notifications: Electron.NotificationConstructorOptions[] = [];
  class NativeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(readonly options: Electron.NotificationConstructorOptions) { super(); }
    show() { notifications.push(this.options); }
    close() { this.emit("close"); }
  }
  Object.assign(f.electron, { Notification: NativeNotification });
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const pluginId = "hikoo.as-ai-has-written", id = "plugin-hikoo-as-ai-has-written";
  const topic = pluginId + ".secretary.replyCompleted";
  const owner = callerKey({ callerKind: "plugin", callerId: pluginId });
  const payload = { secretaryId: "sec-a", secretaryName: "Secretary", messageId: "reply-1", seq: 10, text: "## Ready\nDetails", autoPatrolRoutine: false };
  const cues = () => window.webContents.sent.filter(([, topic]) => topic === "shell.sound.cue");
  shell.emitEvent(topic, payload, "plugin:hikoo.other");
  shell.emitEvent(topic, { ...payload, autoPatrolRoutine: true }, owner);
  assert.deepEqual([notifications.length, cues().length], [0, 0]);
  assert.equal((await host.getPreferences()).sound, false);
  shell.emitEvent(topic, payload, owner);
  assert.deepEqual(notifications, [{ title: "Secretary", body: "Ready", silent: true }]);
  assert.deepEqual(cues(), [[SKY_IPC.EVENT, "shell.sound.cue", { cue: "chime" }]]);
  assert.equal(window.webContents.sent.some(([, event]) => event === topic), false);
  await host.setPreferences({ secretaryCompleteSound: false, secretaryCompleteNotification: false });
  shell.emitEvent(topic, { ...payload, messageId: "reply-2" }, owner);
  assert.deepEqual([notifications.length, cues().length], [1, 1]);

  await host.setPreferences({ secretaryCompleteSound: true, secretaryCompleteNotification: true });
  const page = await pluginPage(f.throne, pluginId);
  assert.ok(page);
  await shell.views.mount({ id, pluginId, url: page.url, visible: false });
  const workbench = window.contentView.children.find(view => view.webContents.getURL() === page.url);
  assert.ok(workbench);
  await f.bridge(workbench).invoke("shell.secretaryNotifyReady", { ready: true });
  const next = { ...payload, messageId: "reply-3" };
  shell.emitEvent(topic, next, owner);
  assert.deepEqual(workbench.webContents.sent.filter(([, event]) => event === topic), [[SKY_IPC.EVENT, topic, next]]);
  assert.deepEqual([notifications.length, cues().length], [1, 1]);
});

test("secretary notification readiness belongs to the current workbench document", async t => {
  const f = await fixture(t);
  const notifications: Electron.NotificationConstructorOptions[] = [];
  class NativeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(readonly options: Electron.NotificationConstructorOptions) { super(); }
    show() { notifications.push(this.options); }
    close() { this.emit("close"); }
  }
  Object.assign(f.electron, { Notification: NativeNotification });
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const host = f.asWindow(shell.window);
  const pluginId = "hikoo.as-ai-has-written";
  const page = await pluginPage(f.throne, pluginId);
  assert.ok(page);
  const workbench = await f.mount(shell, pluginId);
  const view = host.contentView.children.find(child => child.webContents.getURL() === page.url);
  assert.ok(view);
  const topic = pluginId + ".secretary.replyCompleted";
  const owner = callerKey({ callerKind: "plugin", callerId: pluginId });
  const payload = { secretaryId: "sec-a", secretaryName: "a" + "🐱".repeat(50), text: "```ts\nconst snake_case = true;\n```" };
  const emit = (messageId: string) => shell.emitEvent(topic, { ...payload, messageId }, owner);
  const deliveries = () => view.webContents.sent.filter(([, event]) => event === topic);
  const cues = () => host.webContents.sent.filter(([, event]) => event === "shell.sound.cue");

  emit("unready");
  assert.equal(deliveries().length, 0);
  assert.equal(cues().length, 1);
  assert.deepEqual(notifications, [{ title: "a" + "🐱".repeat(39) + "…", body: "const snake_case = true;", silent: true }]);
  await assert.rejects(workbench.invoke("shell.secretaryNotifyReady", { ready: "true" }), { code: "INVALID_ARGUMENT" });
  assert.equal(await workbench.invoke("shell.secretaryNotifyReady", { ready: true }), true);
  view.webContents.emit("did-start-navigation", {}, page.url, true, true);
  emit("ready");
  assert.deepEqual(deliveries(), [[SKY_IPC.EVENT, topic, { ...payload, messageId: "ready" }]]);
  assert.deepEqual([notifications.length, cues().length], [1, 1]);

  view.webContents.emit("did-start-navigation", {}, page.url, false, true);
  emit("reloading");
  assert.equal(deliveries().length, 1);
  assert.deepEqual([notifications.length, cues().length], [2, 2]);
  assert.equal(await workbench.invoke("shell.secretaryNotifyReady", { ready: true }), true);
  assert.equal(await workbench.invoke("shell.secretaryNotifyReady", { ready: false }), true);
  emit("unsubscribed");
  assert.equal(deliveries().length, 1);
  assert.deepEqual([notifications.length, cues().length], [3, 3]);
  assert.equal(await workbench.invoke("shell.secretaryNotifyReady", { ready: true }), true);
  shell.views.dispose(pluginId);
  emit("destroyed");
  assert.equal(deliveries().length, 1);
  assert.deepEqual([notifications.length, cues().length], [4, 4]);
});

test("tray-only secretary notification opens the chat and hands events during launch to the main shell", async t => {
  const f = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), "sb-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const beep = t.mock.fn();
  Object.assign(f.electron.shell, { beep });
  const notifications: NativeNotification[] = [];
  class NativeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(readonly options: Electron.NotificationConstructorOptions) { super(); }
    show() { notifications.push(this); }
    close() { this.emit("close"); }
  }
  Object.assign(f.electron, { Notification: NativeNotification });
  const listeners = new Set<Parameters<NonNullable<SkyThrone["onEvent"]>>[0]>();
  f.throne.onEvent = listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  f.throne.call = async (_id, method, input) => method === "secretary.delegate" && input.method === "preferences.update"
    ? input.params : undefined;
  let entered!: () => void, release!: () => void;
  const creating = new Promise<void>(resolve => { entered = resolve; });
  const launchGate = new Promise<void>(resolve => { release = resolve; });
  const launchShell = t.mock.fn(async (options: Parameters<typeof launchSkyShell>[0]) => {
    entered();
    await launchGate;
    return launchSkyShell(options);
  });
  const desktop = await launchSkyDesktop({
    entry, home, electron: f.electron, throne: f.throne,
    argv: ["Hikoo", "--background"], staticRootDir: join(f.root, "ui"), launchShell,
  });
  assert.ok(desktop);
  t.after(() => { release(); f.electron.app.emit("before-quit"); });
  const topic = "hikoo.as-ai-has-written.secretary.replyCompleted";
  const owner = callerKey({ callerKind: "plugin", callerId: "hikoo.as-ai-has-written" });
  const emit = (autoPatrolRoutine = false, secretaryId = "sec-a") => {
    for (const listener of listeners) listener(topic, {
      secretaryId, secretaryName: "Secretary", text: "Done", autoPatrolRoutine,
    }, owner);
  };
  emit(true);
  assert.equal(notifications.length, 0);
  emit();
  assert.equal(launchShell.mock.callCount(), 0);
  assert.deepEqual(notifications.map(({ options }) => options), [{ title: "Secretary", body: "Done", silent: false }]);
  notifications[0].emit("click");
  await creating;
  emit();
  assert.equal(notifications.length, 1);
  release();
  const main = await desktop.openMain();
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(launchShell.mock.callCount(), 1);
  assert.deepEqual(notifications.map(({ options }) => options.silent), [false, true]);
  const sent = (topic: string) => window.webContents.sent.filter(([, event]) => event === topic);
  assert.deepEqual(sent("shell.navigate"), [[SKY_IPC.EVENT, "shell.navigate", {
    pageId: "written-chat", section: "chat", secretaryId: "sec-a",
  }]]);
  assert.deepEqual(sent("shell.sound.cue"), [[SKY_IPC.EVENT, "shell.sound.cue", { cue: "chime" }]]);

  await f.bridge(window).setPreferences({ secretaryCompleteSound: false });
  await main.close();
  emit();
  assert.deepEqual(notifications.map(({ options }) => options.silent), [false, true, true]);
  assert.equal(launchShell.mock.callCount(), 1);
  assert.equal(beep.mock.callCount(), 0);

  for (const [mode, sound, expectedBeeps] of [["sound only", true, 1], ["sound and notifications off", false, 0]] as const) {
    await t.test(`${mode} after closing the main window`, async () => {
      const view = await desktop.openMain();
      await f.bridge(f.asWindow(view.window)).setPreferences({ secretaryCompleteSound: sound, secretaryCompleteNotification: false });
      await view.close();

      const launches = launchShell.mock.callCount();
      const beeps = beep.mock.callCount();
      emit(true);
      emit(false, "");
      assert.equal(beep.mock.callCount(), beeps);
      emit();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(beep.mock.callCount() - beeps, expectedBeeps);
      assert.equal(notifications.length, 3);
      assert.equal(launchShell.mock.callCount(), launches);
    });
  }
});

function boundNode(hex: string, hostAlias: string): BoundHostProfile {
  return { hostId: "hk_host_" + hex.repeat(32), hostAlias, hostSigningPublicKey: "public",
    deviceId: "hk_dev_" + "d".repeat(32), endpoints: { lan: [], privateNet: [] }, pairedAt: "2026-12-25T00:00:00.000Z" };
}

test("desktop scoped IPC isolates an offline target, cancels a deselected retry and filters node events", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const a = boundNode("a", "Node A");
  const c = boundNode("c", "Node C");
  await writeFile(join(f.root, "remote-nodes.json"), JSON.stringify([a, c]));
  const avatarsDir = join(f.root, "avatars");
  await mkdir(avatarsDir);
  await writeFile(join(avatarsDir, "same.png"), "local avatar");
  const localEvents = new EventEmitter();
  f.throne.onEvent = listener => {
    localEvents.on("event", listener);
    return () => { localEvents.off("event", listener); };
  };
  const calls: { node: string; id: string; method: string; version?: string }[] = [];
  f.throne.call = async (id, method, _params, context) => {
    calls.push({ node: "local", id, method, version: context?.expectedPluginVersion });
    return "local";
  };
  const remoteEvents = new EventEmitter();
  const remoteStates = new EventEmitter();
  let manifestAReads = 0;
  let versionA = "2.1.0";
  let statusA: RuntimeTargetSnapshot["status"] = "connected";
  let waitForManifest: (() => Promise<void>) | undefined;
  const makeRemote = (profile: BoundHostProfile, closed: () => void): RemoteThroneClient => ({
    profile,
    get target() {
      return { kind: "remote", hostId: profile.hostId, hostAlias: profile.hostAlias, platform: "darwin",
        status: profile.hostId === a.hostId ? statusA : "connected" } satisfies RuntimeTargetSnapshot;
    },
    listPlugins: f.throne.listPlugins,
    getPluginManifest: (id: string) => {
      if (profile.hostId === a.hostId) manifestAReads++;
      const manifest = { id, version: versionA, ui: { entry: "ui/index.html" } };
      return waitForManifest ? waitForManifest().then(() => manifest) : manifest;
    },
    getPluginBaseDir: f.throne.getPluginBaseDir,
    request: async () => ({}),
    call: async (id: string, method: string, _params: object, context: RpcCallContext) => {
      calls.push({ node: profile.hostId, id, method, version: context.expectedPluginVersion });
      return profile.hostId;
    },
    onEvent: (listener: Parameters<RemoteThroneClient["onEvent"]>[0]) => {
      remoteEvents.on("event", listener);
      return () => { remoteEvents.off("event", listener); };
    },
    onStateChanged: (listener: (target: RuntimeTargetSnapshot) => void) => {
      remoteStates.on(profile.hostId, listener);
      return () => { remoteStates.off(profile.hostId, listener); };
    },
    fetchAvatar: async () => ({ bytes: Buffer.from("remote avatar"), mimeType: "image/png" }),
    close: closed,
  } as unknown as RemoteThroneClient);
  let readyToCancel!: (signal: AbortSignal) => void;
  const waiting = new Promise<AbortSignal>(resolve => { readyToCancel = resolve; });
  let finishDial!: () => void;
  const delayed = new Promise<void>(resolve => { finishDial = resolve; });
  let countC = 0;
  let closedC = false;
  const remoteA = makeRemote(a, () => {});
  t.mock.method(RemoteThroneClient, "connect", async (profile: BoundHostProfile, opts: { signal: AbortSignal }) => {
    if (profile.hostId === a.hostId) return remoteA;
    if (++countC === 1) throw unavailable("Node C is offline.");
    readyToCancel(opts.signal);
    await delayed;
    return makeRemote(c, () => { closedC = true; });
  });
  const prefs = new PreferencesStore();
  const runtime = new RuntimeSwitcher({
    userDataDir: f.root, hikooHome: f.root, local: f.throne, localPreferences: prefs, powerSaveBlocker: false, beforeSwitch() {},
  });
  const main = await launchSkyShell({ entry, electron: f.electron, throne: runtime.throne, runtime, userDataDir: f.root,
    hikooHome: f.root, staticRootDir: join(f.root, "ui"), avatarsDir, desktopRoutesSecretaryReplies: true });
  t.after(async () => { finishDial(); await main.close(); runtime.dispose(); });
  const window = f.asWindow(main.window);
  const host = f.bridge(window);
  const plugin = await f.mount(main, official);
  const pluginContents = window.contentView.children.at(-1)!.webContents;
  const other = await f.mount(main, community);
  const communityContents = window.contentView.children.at(-1)!.webContents;
  const settled = new Promise<void>(resolve => {
    const off = runtime.throne.onEvent((topic, payload) => {
      if (topic !== SHELL_RUNTIME_CHANGED_EVENT) return;
      const statuses = (payload as ShellRuntimeState).selectedTargets.map(target => target.status);
      if (statuses.join() === "connected,connected,offline") { off(); resolve(); }
    });
  });
  const selecting = await host.invoke<ShellRuntimeState>("shell.runtime.setSelection", { nodeIds: ["local", a.hostId, c.hostId] });
  assert.deepEqual(selecting.selectedNodeIds, ["local", a.hostId, c.hostId]);
  await settled;
  assert.equal((await plugin.invoke<ShellRuntimeState>("shell.runtime.getState")).activeTarget.hostId, "local");
  assert.equal((await plugin.invoke<ShellRuntimeState>("shell.runtime.setViewMode", { multiViewMode: "overview" })).multiViewMode, "overview");
  assert.deepEqual((await plugin.invoke<ShellRuntimeState>("shell.runtime.switch", { target: "local", keepMultiSelection: true })).selectedNodeIds,
    ["local", a.hostId, c.hostId]);
  for (const method of ["shell.runtime.pair", "shell.runtime.remove", "shell.runtime.setSelection"]) {
    await assert.rejects(plugin.invoke(method), { code: "FORBIDDEN" });
  }
  await assert.rejects(other.invoke("shell.runtime.getState"), { code: "FORBIDDEN" });
  await assert.rejects(other.invoke("shell.node.invoke", { nodeId: a.hostId, method: "groups.send" }), { code: "FORBIDDEN" });
  const before = calls.length;
  await assert.rejects(plugin.invoke("shell.node.invoke", { nodeId: c.hostId, method: "groups.send", params: { workspaceId: "demo" } }),
    { code: "UNAVAILABLE" });
  assert.equal(calls.length, before);
  assert.equal(await plugin.invoke("shell.node.invoke", { nodeId: a.hostId, method: "groups.send", params: { workspaceId: "demo" } }), a.hostId);
  assert.equal(await plugin.invoke("shell.node.invoke", { nodeId: "local", method: "groups.send", params: { workspaceId: "demo" } }), "local");
  assert.equal(await plugin.invoke("shell.node.invoke", { nodeId: a.hostId, method: "quota.list" }), a.hostId);
  assert.deepEqual(calls.slice(before).map(call => [call.node, call.id, call.method, call.version]), [
    [a.hostId, official, "groups.send", "2.1.0"],
    ["local", official, "groups.send", "1.0.0"],
    [a.hostId, "vortex.core", "quota.list", "2.1.0"],
  ]);
  await assert.rejects(plugin.invoke("shell.node.invoke", { nodeId: a.hostId, method: "throne.call",
    params: { pluginId: "vortex.core", method: "remote.client.ensureKey" } }), { code: "FORBIDDEN" });

  const terminal = { terminalId: "same", attachId: "scoped" };
  localEvents.emit("event", "groups.changed", { shared: true });
  remoteEvents.emit("event", "groups.changed", { shared: true }, "plugin:" + official);
  remoteEvents.emit("event", "terminal.data", terminal, undefined, pluginContents.id);
  const scoped = (contents: typeof pluginContents) => contents.sent.filter(([, topic]) => topic === SHELL_NODE_EVENT);
  assert.deepEqual(scoped(window.webContents).map(([, , payload]) => payload), [
    { nodeId: "local", topic: "groups.changed", payload: { shared: true } },
  ]);
  assert.ok(window.webContents.sent.some(([, topic]) => topic === "groups.changed"));
  assert.deepEqual(scoped(pluginContents).map(([, , payload]) => payload), [
    { nodeId: "local", topic: "groups.changed", payload: { shared: true } },
    { nodeId: a.hostId, topic: "groups.changed", payload: { shared: true } },
    { nodeId: a.hostId, topic: "terminal.data", payload: terminal },
  ]);
  assert.deepEqual(scoped(communityContents), []);

  const requestAvatar = (id: string) => window.webContents.session.handlers.get("vortex")!(
    new Request("vortex://avatars/same.png?nodeId=" + id));
  assert.equal(await (await requestAvatar("local")).text(), "local avatar");
  assert.equal(await (await requestAvatar(a.hostId)).text(), "remote avatar");
  assert.equal((await requestAvatar(c.hostId)).status, 404);

  const invokeA = () => plugin.invoke("shell.node.invoke", { nodeId: a.hostId, method: "groups.send" });
  assert.equal(manifestAReads, 1, "RPCs on the same node and plugin share the manifest lookup");
  versionA = "2.2.0";
  localEvents.emit("event", "throne.registry.changed", {});
  assert.equal(await invokeA(), a.hostId);
  assert.equal(manifestAReads, 1, "local registry changes leave the remote cache valid");
  remoteEvents.emit("event", "throne.registry.changed", {});
  assert.deepEqual(await Promise.all([invokeA(), invokeA()]), [a.hostId, a.hostId]);
  assert.equal(manifestAReads, 2);
  assert.equal(calls.at(-1)?.version, "2.2.0");
  statusA = "offline";
  remoteStates.emit(a.hostId, remoteA.target);
  await assert.rejects(invokeA(), { code: "UNAVAILABLE" });
  statusA = "connected";
  remoteStates.emit(a.hostId, remoteA.target);
  await invokeA();
  assert.equal(manifestAReads, 3);
  remoteEvents.emit("event", "throne.reconnected", {});
  await invokeA();
  assert.equal(manifestAReads, 4);

  const callsBefore = calls.length;
  let lookupStarted!: () => void;
  let finishLookup!: () => void;
  const started = new Promise<void>(resolve => { lookupStarted = resolve; });
  const delayedLookup = new Promise<void>(resolve => { finishLookup = resolve; });
  waitForManifest = () => { lookupStarted(); return delayedLookup; };
  remoteEvents.emit("event", "throne.registry.changed", {});
  const obsolete = assert.rejects(invokeA(), { code: "UNAVAILABLE" });
  await started;
  remoteEvents.emit("event", "throne.registry.changed", {});
  waitForManifest = undefined;
  versionA = "2.3.0";
  finishLookup();
  await obsolete;
  assert.equal(calls.length, callsBefore, "an invalidated manifest cannot dispatch the write");
  await invokeA();
  assert.equal(calls.at(-1)?.version, "2.3.0");

  const retry = plugin.invoke<ShellRuntimeState>("shell.runtime.retry", { hostId: c.hostId });
  const signal = await waiting;
  await host.invoke("shell.runtime.setSelection", { nodeIds: ["local", a.hostId] });
  assert.equal(signal.aborted, true);
  finishDial();
  assert.deepEqual((await retry).selectedNodeIds, ["local", a.hostId]);
  assert.equal(closedC, true);
  assert.deepEqual(JSON.parse(await readFile(join(f.root, "remote-selection.json"), "utf8")), {
    selectedNodeIds: ["local", a.hostId], primaryNodeId: "local", multiViewMode: "overview",
  });

  const writtenId = "hikoo.as-ai-has-written";
  const owner = callerKey({ callerKind: "plugin", callerId: writtenId });
  const reply = { secretaryId: "sec-a", messageId: "reply-1", text: "Done" };
  const completions = (contents: typeof pluginContents) => contents.sent.filter(([, topic, payload]) =>
    topic === SECRETARY_REPLY_COMPLETED_EVENT ||
    (topic === SHELL_NODE_EVENT && (payload as { topic?: string }).topic === SECRETARY_REPLY_COMPLETED_EVENT));
  const mountWritten = async () => {
    const page = await pluginPage(runtime.throne, writtenId);
    assert.ok(page);
    const { url } = await main.views.mount({ id: writtenId, url: page.url, pluginId: writtenId });
    const view = window.contentView.children.find(view => view.webContents.getURL() === url);
    assert.ok(view);
    assert.equal(await f.bridge(view).invoke("shell.secretaryNotifyReady", { ready: true }), true);
    return view.webContents;
  };
  const localWritten = await mountWritten();
  localEvents.emit("event", SECRETARY_REPLY_COMPLETED_EVENT, reply, owner);
  remoteEvents.emit("event", SECRETARY_REPLY_COMPLETED_EVENT, reply, owner);
  assert.deepEqual(completions(localWritten), [], "the desktop owns local delivery and secondary nodes cannot broadcast their reply");

  main.views.dispose(writtenId);
  await host.invoke("shell.runtime.switch", { target: a.hostId, keepMultiSelection: true });
  assert.equal((await host.invoke<{ status: string }>("shell.update.status")).status, "unavailable");
  assert.equal(await host.invoke("shell.pluginHotUpdate.status"), null);
  assert.deepEqual(await host.invoke("shell.update.marketStatus"), { items: [] });
  await assert.rejects(host.invoke("shell.pluginHotUpdate.apply"), { code: "FORBIDDEN" });
  const remoteWritten = await mountWritten();
  remoteEvents.emit("event", SECRETARY_REPLY_COMPLETED_EVENT, reply, owner);
  assert.deepEqual(completions(remoteWritten), [[SKY_IPC.EVENT, SECRETARY_REPLY_COMPLETED_EVENT, reply]]);
});

test("desktop runtime windows use isolated state and reuse their target key in the Electron mock", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const shells: Awaited<ReturnType<typeof launchSkyShell>>[] = [];
  const desktop = await launchSkyDesktop({
    entry, electron: f.electron, throne: f.throne, home: join(f.root, "Open Data"), argv: ["--background"],
    staticRootDir: join(f.root, "ui"),
    launchShell: async opts => {
      const view = await launchSkyShell(opts);
      shells.push(view);
      return view;
    },
  });
  assert.ok(desktop);
  t.after(async () => {
    for (const view of new Set(shells)) await view.close();
    f.electron.app.emit("before-quit");
  });
  const main = await desktop.openMain();
  const host = f.bridge(f.asWindow(main.window));
  const plugin = await f.mount(main, official);
  const other = await f.mount(main, community);
  await assert.rejects(other.invoke("shell.runtime.openWindow", { target: "local" }), { code: "FORBIDDEN" });
  assert.deepEqual(await Promise.all([
    host.invoke("shell.runtime.openWindow", { target: "local" }),
    plugin.invoke("shell.runtime.openWindow", { target: "local" }),
  ]), [true, true]);
  assert.equal(shells.length, 2);
  const child = shells[1];
  const childWindow = f.asWindow(child.window);
  assert.match(childWindow.options.title!, /^Hikoo · /);
  assert.notEqual(childWindow.webContents.session, f.asWindow(main.window).webContents.session);
  assert.deepEqual((await f.bridge(childWindow).invoke<ShellRuntimeState>("shell.runtime.getState")).selectedNodeIds, ["local"]);
  await f.bridge(childWindow).invoke("shell.runtime.setViewMode", { multiViewMode: "overview" });
  assert.equal((await host.invoke<ShellRuntimeState>("shell.runtime.getState")).multiViewMode, "merged");
  await child.close();
  assert.equal(await host.invoke("shell.runtime.openWindow", { target: "local" }), true);
  assert.equal(shells.length, 3);
  await assert.rejects(host.invoke("shell.runtime.openWindow", { target: "unknown" }), { code: "NOT_FOUND" });
});

test("desktop routes each secretary completion to one window for its source node", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const localEvents = new EventEmitter(), remoteEvents = new EventEmitter();
  const subscribe = (events: EventEmitter): NonNullable<SkyThrone["onEvent"]> => listener => {
    events.on("event", listener);
    return () => { events.off("event", listener); };
  };
  const key = generateMobileSigningKey(), hostSigningPublicKey = mobilePublicKey(generateMobileSigningKey());
  const remote: BoundHostProfile = {
    hostId: mobileIdentityId("host", hostSigningPublicKey), hostAlias: "Remote", hostSigningPublicKey,
    deviceId: mobileIdentityId("dev", mobilePublicKey(key)), endpoints: { lan: [], privateNet: [] }, pairedAt: "2026-01-01T00:00:00.000Z",
  };
  f.throne.onEvent = subscribe(localEvents);
  const original = f.throne.call.bind(f.throne);
  f.throne.call = async (...args) => {
    if (args[1] === "remote.nodes.list") return { bindings: [remote], legacyImported: true };
    if (args[1] === "remote.client.ensureKey") return { key: key.export({ format: "der", type: "pkcs8" }).toString("base64") };
    return original(...args);
  };
  t.mock.method(RemoteThroneClient, "connect", async () => ({
    ...f.throne, profile: remote, target: { kind: "remote", hostId: remote.hostId, hostAlias: remote.hostAlias,
      platform: process.platform, status: "connected" } satisfies RuntimeTargetSnapshot,
    request: async () => ({}), onEvent: subscribe(remoteEvents), onStateChanged: () => () => {}, close() {},
  }));
  const shells: Awaited<ReturnType<typeof launchSkyShell>>[] = [];
  const desktop = await launchSkyDesktop({
    entry, electron: f.electron, throne: f.throne, home: join(f.root, "Open Data"), argv: ["--background"],
    staticRootDir: join(f.root, "ui"), launchShell: async opts => {
      const view = await launchSkyShell(opts);
      shells.push(view);
      return view;
    },
  });
  assert.ok(desktop);
  t.after(async () => {
    for (const view of shells) await view.close();
    f.electron.app.emit("before-quit");
  });
  const main = await desktop.openMain(), mainWindow = f.asWindow(main.window), host = f.bridge(mainWindow);
  await host.invoke("shell.runtime.openWindow", { target: "local" });
  await host.invoke("shell.runtime.openWindow", { target: remote.hostId });
  const [, localChild, remoteChild] = shells;
  const cues = (view: typeof main) => f.asWindow(view.window).webContents.sent.filter(([, topic]) => topic === "shell.sound.cue").length;
  const written = "hikoo.as-ai-has-written";
  const owner = callerKey({ callerKind: "plugin", callerId: written });
  const emit = async (events: EventEmitter, messageId: string) => {
    events.emit("event", SECRETARY_REPLY_COMPLETED_EVENT, { secretaryId: "sec", secretaryName: "Secretary", messageId, text: "Done" }, owner);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await emit(localEvents, "local-cold");
  assert.deepEqual(shells.map(cues), [1, 0, 0]);
  const page = await pluginPage(f.throne, written);
  assert.ok(page);
  await main.views.mount({ id: written, pluginId: written, url: page.url });
  const workbench = mainWindow.contentView.children.find(view => view.webContents.getURL() === page.url);
  assert.ok(workbench);
  await f.bridge(workbench).invoke("shell.secretaryNotifyReady", { ready: true });
  await emit(localEvents, "local-ready");
  assert.equal(workbench.webContents.sent.filter(([, topic]) => topic === SECRETARY_REPLY_COMPLETED_EVENT).length, 1);
  assert.deepEqual(shells.map(cues), [1, 0, 0]);
  await emit(remoteEvents, "other-node");
  assert.equal(cues(remoteChild), 1);
  await main.close();
  await emit(localEvents, "local-child");
  assert.equal(cues(localChild), 1);
});

test("native context menus use the selected view, live locale, editor flags and safe links", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const staticRootDir = join(f.root, "ui");
  await Promise.all([
    writeFile(join(staticRootDir, "notification-center.html"), ""),
    writeFile(join(staticRootDir, "terminal-drawer.html"), ""),
  ]);
  const preferences = new PreferencesStore({ defaults: { locale: "zh-CN" } });
  const main = await launchSkyShell({
    entry, electron: f.electron, throne: f.throne, userDataDir: f.root, hikooHome: f.root, staticRootDir, preferences,
  });
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  const host = f.bridge(window);
  await f.mount(main, community);
  const plugin = window.contentView.children.at(-1);
  await host.invoke("shell.overlay.setNotification", { open: true });
  const overlay = window.contentView.children.find(view => view.webContents.getURL().endsWith("/notification-center.html"));
  const previewUrl = "http://127.0.0.1:8080/";
  await host.invoke("preview.mount", { workspaceId: "fixture", url: previewUrl });
  const preview = window.contentView.children.find(view => view.webContents.getURL() === previewUrl);
  assert.ok(plugin && overlay && preview);

  const editFlags = { canUndo: true, canRedo: false, canCut: false, canCopy: true, canPaste: true, canSelectAll: true };
  const context = { isEditable: false, editFlags, selectionText: "", linkURL: "" };
  const invokeItem = (item: Electron.MenuItemConstructorOptions) => {
    const click = item.click as (() => void) | undefined;
    assert.ok(click);
    click();
  };
  window.webContents.emit("context-menu", {}, { ...context, isEditable: true });
  const editor = f.popupMenus.pop();
  assert.ok(editor);
  assert.equal(editor.window, window);
  assert.deepEqual(editor.items.map(({ label, enabled }) => [label, enabled]), [
    ["撤销", true], ["重做", false], ["剪切", false], ["复制", true], ["粘贴", true], ["全选", true],
  ]);
  invokeItem(editor.items.find(item => item.label === "粘贴")!);
  assert.deepEqual(window.webContents.edits, ["paste"]);

  await preferences.update({ locale: "en" });
  for (const { webContents } of [plugin, overlay, preview]) {
    webContents.emit("context-menu", {}, { ...context, selectionText: "Selection" });
    assert.equal(f.popupMenus.length, 1);
    const popup = f.popupMenus.pop()!;
    assert.equal(popup.window, window);
    assert.deepEqual(popup.items.map(item => item.label), ["Copy"]);
    invokeItem(popup.items[0]);
    assert.deepEqual(webContents.edits, ["copy"]);
  }
  assert.deepEqual(window.webContents.edits, ["paste"]);

  for (const linkURL of ["http://example.test", "https://example.test", "mailto:test@example.test"]) {
    preview.webContents.emit("context-menu", {}, { ...context, linkURL });
    const popup = f.popupMenus.pop()!;
    assert.deepEqual(popup.items.map(item => item.label), ["Copy Link"]);
    invokeItem(popup.items[0]);
    assert.equal(f.copiedLinks.at(-1), linkURL);
  }
  for (const linkURL of ["", "/relative", "file:///tmp/example", "javascript:void(0)", "data:text/plain,example"]) {
    preview.webContents.emit("context-menu", {}, { ...context, linkURL });
  }
  window.webContents.emit("context-menu", {}, {
    ...context, isEditable: true, editFlags: Object.fromEntries(Object.keys(editFlags).map(key => [key, false])),
  });
  window.webContents.emit("context-menu", { defaultPrevented: true }, { ...context, selectionText: "Custom" });
  assert.equal(f.popupMenus.length, 0);
});

test("desktop publishes the resolved Hikoo data root to the host and official plugins only", async t => {
  for (const custom of [false, true]) {
    await t.test(custom ? "custom HIKOO_HOME" : "default .hikoo", async t => {
      const f = await fixture(t);
      setEnv(t, process.platform === "win32" ? "USERPROFILE" : "HOME", f.root);
      setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
      setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
      const expected = join(f.root, custom ? "custom data" : ".hikoo");
      const alias = join(f.root, "data link");
      if (custom) {
        await mkdir(expected);
        await symlink(expected, alias, process.platform === "win32" ? "junction" : "dir");
      }
      setEnv(t, "HIKOO_HOME", custom ? alias : undefined);
      const desktop = await launchSkyDesktop({ entry, electron: f.electron, throne: f.throne, argv: ["--background"] });
      assert.ok(desktop);
      const shell = await desktop.openMain();
      t.after(() => shell.close());
      const host = f.bridge(f.asWindow(shell.window));
      assert.equal(host.homeDir, homedir());
      assert.equal(host.hikooHome, expected);
      assert.equal((await f.mount(shell, official)).hikooHome, expected);
      assert.equal(Object.hasOwn(await f.mount(shell, community), "hikooHome"), false);
      const standalone = await desktop.openTool(community);
      t.after(() => standalone.close());
      assert.equal(Object.hasOwn(f.bridge(f.asWindow(standalone.window)), "hikooHome"), false);
    });
  }
});

test("first-launch system locale and secretary feedback use the main desktop connection", async t => {
  for (const saved of [false, true]) {
    await t.test(saved ? "saved host locale" : "system locale on a fresh install", async t => {
      const f = await fixture(t);
      setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
      setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
      Object.assign(f.electron.app, { getPreferredSystemLanguages: () => ["ja-JP"], getLocale: () => "zh-CN" });
      f.throne.call = async () => ({ preferences: sanitizeUiPreferences({ locale: "zh-CN" }), hasSavedFile: saved });
      const handlers = new Map<string, RpcHandler>();
      f.throne.onRequest = (method, handler) => {
        handlers.set(method, handler);
        return () => { handlers.delete(method); };
      };
      const result: FeedbackSubmitResult = { ok: true, id: "fixture", ticket_no: "FB-fixture", status: "open",
        attachments_count: 0, created_at: new Date(0).toISOString() };
      const send = t.mock.fn(async (_params: Record<string, unknown>) => result);
      const desktop = await launchSkyDesktop({ entry, home: join(f.root, "home"), electron: f.electron, throne: f.throne, argv: ["Hikoo", "--background"],
        launchShell: async options => ({ ...await launchSkyShell(options), submitSecretaryFeedback: send }) });
      assert.ok(desktop);
      const submit = handlers.get("shell.feedback.submit")!;
      const params = { category: "ux", description: "Example feedback description" };
      await assert.rejects(async () => submit(params), { code: "UNAVAILABLE" });
      const main = await desktop.openMain();
      assert.equal(main.preferences.get().locale, saved ? "zh-CN" : "en");
      assert.deepEqual(await submit(params), result);
      assert.deepEqual(send.mock.calls[0].arguments, [params]);
      await main.close();
      await assert.rejects(async () => submit(params), { code: "UNAVAILABLE" });
      f.electron.app.emit("before-quit");
      assert.equal(handlers.has("shell.feedback.submit"), false);
    });
  }
});

test("file actions in Electron recheck the daemon's identity before invoking the operating system", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const handlers = new Map<string, RpcHandler>();
  f.throne.onRequest = (method, handler) => {
    handlers.set(method, handler);
    return () => { handlers.delete(method); };
  };
  let failure = "";
  const open = t.mock.fn(async (_path: string) => failure);
  const reveal = t.mock.fn((_path: string) => {});
  Object.assign(f.electron.shell, { openPath: open, showItemInFolder: reveal });
  const desktop = await launchSkyDesktop({ entry, home: join(f.root, "home"),
    electron: f.electron, throne: f.throne, argv: ["Hikoo", "--background"] });
  assert.ok(desktop);
  t.after(() => { f.electron.app.emit("before-quit"); });
  const invoke = (method: string, params: Record<string, unknown>) => handlers.get("shell." + method)!(params);
  const relativePath = "本地 # %.mp4";
  const path = join(f.root, relativePath);
  await writeFile(path, "fixture");
  const { dev, ino } = await lstat(path, { bigint: true });
  const local = { path, dev: String(dev), ino: String(ino) };
  const target = await inspectWorkspacePath(f.root, relativePath);
  const workspace = { ...local, root: f.root, relativePath, identity: target.identity };

  assert.deepEqual(await invoke("openLocalFile", local), { opened: true });
  assert.deepEqual(await invoke("openWorkspaceFile", workspace), { opened: true });
  assert.deepEqual(await invoke("revealLocalFile", local), { revealed: true });
  assert.deepEqual(open.mock.calls.map(call => call.arguments), [[path], [path]]);
  assert.deepEqual(reveal.mock.calls.map(call => call.arguments), [[path]]);
  failure = "system returned an error";
  await assert.rejects(async () => invoke("openLocalFile", local),
    { code: "NOT_SUPPORTED", details: { code: DETAIL_CODES.OPEN_PATH_UNAVAILABLE } });
  assert.deepEqual(await invoke("openLocalFile", { ...local, suppressOpen: true }), { opened: true });
  assert.deepEqual(await invoke("revealLocalFile", { ...local, suppressOpen: true }), { revealed: true });
  assert.equal(open.mock.callCount(), 3);
  assert.equal(reveal.mock.callCount(), 1);
  const choose = { ...local, chooseApp: true, suppressOpen: true };
  if (process.platform === "darwin") {
    assert.deepEqual(await invoke("openLocalFile", choose), { opened: false, canceled: true });
    let rewrite = false;
    t.mock.method(f.electron.dialog, "showOpenDialog", async () => {
      if (rewrite) await writeFile(path, "#!/bin/sh\n");
      return { canceled: false, filePaths: ["/Applications/Preview.app"] };
    });
    assert.deepEqual(await invoke("openLocalFile", choose), { opened: true });
    rewrite = true;
    await assert.rejects(async () => invoke("openWorkspaceFile", { ...workspace, ...choose }),
      { code: "FORBIDDEN", details: { code: DETAIL_CODES.UNSAFE_OPEN_BLOCKED } });
  } else await assert.rejects(async () => invoke("openLocalFile", choose), { code: "NOT_SUPPORTED" });
  await t.test("rejects executable content rewritten in place before desktop dispatch", async () => {
    const cases = [
      Buffer.from("#!/bin/sh\n"),
      Buffer.from("7f454c46020101000000000000000000", "hex"),
      Buffer.from("feedfacf000000000000000000000000", "hex"),
    ];
    const attempts = [];
    for (const content of cases) {
      await writeFile(path, content);
      const current = await lstat(path, { bigint: true });
      assert.deepEqual([current.dev, current.ino], [dev, ino]);
      attempts.push(...await Promise.allSettled([
        Promise.resolve().then(() => invoke("openLocalFile", local)),
        Promise.resolve().then(() => invoke("openWorkspaceFile", workspace)),
      ]));
    }
    assert.deepEqual(attempts.map(result => result.status === "rejected"
      ? [result.reason.code, result.reason.details?.code] : result.status),
    cases.flatMap(() => Array.from({ length: 2 }, () => ["FORBIDDEN", DETAIL_CODES.UNSAFE_OPEN_BLOCKED])));
    assert.equal(open.mock.callCount(), 3);
    await assert.rejects(async () => invoke("openLocalFile", { ...local, suppressOpen: true }),
      { code: "FORBIDDEN", details: { code: DETAIL_CODES.UNSAFE_OPEN_BLOCKED } });
  });
  await rename(path, path + ".prior");
  await writeFile(path, "replacement");
  await assert.rejects(async () => invoke("openLocalFile", local), { code: "FORBIDDEN" });
  await assert.rejects(async () => invoke("openWorkspaceFile", workspace), { code: "FAILED_PRECONDITION" });
  await unlink(path);
  await symlink(path + ".prior", path, "file");
  await assert.rejects(async () => invoke("revealLocalFile", { ...local, suppressOpen: true }), { code: "FORBIDDEN" });
  await assert.rejects(async () => invoke("openWorkspaceFile", workspace), { code: "FORBIDDEN" });
  assert.equal(open.mock.callCount(), 3);
  assert.equal(reveal.mock.callCount(), 1);
});

test("the static desktop protocol permits media from self, blob URLs and IPv4 loopback", async t => {
  const f = await fixture(t);
  let serve: ((request: Request) => Promise<Response>) | undefined;
  const protocol = { handle: (_scheme: string, handler: typeof serve) => { serve = handler; } };
  registerStaticProtocol(protocol as unknown as Electron.Protocol, { rootDir: join(f.root, "ui") });
  const response = await serve!(new Request("vortex://app/"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy") ?? "", /(?:^|; )media-src 'self' blob: http:\/\/127\.0\.0\.1:\*;/);
});

test("secretary openExternal only opens validated HTTP URLs in the background desktop", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const handlers = new Map<string, RpcHandler>();
  f.throne.onRequest = (method, handler) => {
    handlers.set(method, handler);
    return () => { handlers.delete(method); };
  };
  const desktop = await launchSkyDesktop({ entry, home: join(f.root, "home"),
    electron: f.electron, throne: f.throne, argv: ["Hikoo", "--background"] });
  assert.ok(desktop);
  t.after(() => { f.electron.app.emit("before-quit"); });
  const open = handlers.get("shell.openExternal");
  assert.ok(open);
  const rejected = [
    "file:///etc/passwd", "file://localhost/Applications/Calculator.app", "/Applications/Calculator.app", "./run.sh",
    "C:\\Windows\\System32\\calc.exe", "\\\\evil\\share\\a.exe", "javascript:alert(1)", "JAVASCRIPT:alert(1)",
    "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "blob:https://example.com/uuid", "about:blank",
    "mailto:a@b.com", "hikoo://market/install", "vortex://app/", "vscode://file/...", "x-apple.systempreferences:com.apple.preference.security",
    "smb://1.2.3.4/share", "ws://127.0.0.1:9222", "wss://example.test/", "ftp://example.test/", "example.test/path",
    "https://trusted.com@evil.com/login", "http://user:pass@example.com/", "https://@example.test/",
    "https://example.com/a b", "https://example.com/\nfoo", "", "http://", "https://example.test/" + "a".repeat(4096),
    null, 42,
  ];
  for (const params of [...rejected.map(url => ({ url })), {}, { url: "https://example.test/", extra: 1 }]) {
    await assert.rejects(async () => open(params), { code: "INVALID_ARGUMENT" }, JSON.stringify(params));
    assert.equal(f.openedUrls.length, 0);
  }
  for (const [raw, url] of [
    ["  HTTPS://Example.test:8443/docs?q=1#section  ", "https://example.test:8443/docs?q=1#section"],
    ["http://127.0.0.1:3000/path", "http://127.0.0.1:3000/path"],
  ]) {
    assert.deepEqual(await open({ url: raw }), { opened: true, url });
  }
  assert.deepEqual(f.openedUrls, ["https://example.test:8443/docs?q=1#section", "http://127.0.0.1:3000/path"]);
  f.electron.app.emit("before-quit");
  assert.equal(handlers.has("shell.openExternal"), false);
});

test("desktop yields its lock only to a verified higher version", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_PRIVATE_HOME", join(f.root, "private"));
  const phases: string[] = [];
  let done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  const lock = t.mock.fn((_data: Record<string, unknown>) => true);
  Object.assign(f.electron.app, {
    requestSingleInstanceLock: lock,
    releaseSingleInstanceLock: () => phases.push("released"),
    quit: () => { phases.push("quit"); f.electron.app.emit("before-quit"); done(); },
  });
  const handoff = t.mock.fn(async (_execPath: string, _args: string[]) => { phases.push("launched"); });
  await launchSkyDesktop({
    entry, home: join(f.root, "home"), electron: f.electron, throne: f.throne, appVersion: "0.1.3", argv: ["Hikoo", "--background"],
    handoffToNewerInstance: handoff, finishVersionHandoff: async () => { phases.push("drained"); },
  });
  assert.deepEqual(lock.mock.calls[0].arguments, [{ tool: null, background: true, appVersion: "0.1.3", execPath: process.execPath }]);
  const secondInstance = (appVersion: string, execPath: string) =>
    f.electron.app.emit("second-instance", {}, ["Hikoo", "--background"], f.root, { appVersion, execPath, background: true });
  secondInstance("0.1.3", process.execPath);
  secondInstance("0.1", process.execPath);
  secondInstance("0.1.4", "relative");
  assert.deepEqual(phases, []);
  secondInstance("0.1.4", process.execPath);
  await completed;
  assert.deepEqual(handoff.mock.calls[0].arguments, [await realpath(process.execPath), [VERSION_HANDOFF_FLAG]]);
  assert.deepEqual(phases, ["released", "launched", "drained", "quit"]);
});

test("standalone preferences follow a hot reload and stop at a different document", async t => {
  const f = await fixture(t);
  const shell = await launchSkyShell({ entry: { ...entry, mode: "standalone", pluginId: official },
    electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const view = f.asWindow(shell.window).webContents;
  const old = view.getURL(), manifest = await f.throne.getPluginManifest(official);
  f.throne.getPluginManifest = () => ({ ...manifest!, version: "2.0.0" });
  shell.emitEvent("throne.plugin.updated", { pluginId: official, hotUpdate: true });
  const next = await pluginPage(f.throne, official);
  assert.notEqual(view.getURL(), old);
  assert.equal(view.getURL(), next?.url);
  await shell.preferences.update({ quotaAutoRefresh: false });
  const received = () => view.sent.filter(([topic]) => topic === SKY_IPC.PREFS_CHANGED);
  assert.equal((received().at(-1)?.[1] as { quotaAutoRefresh?: boolean })?.quotaAutoRefresh, false);
  await view.loadURL(old);
  await shell.preferences.update({ quotaAutoRefresh: true });
  assert.equal(received().length, 1);
});

test("feedback orb preferences propagate immediately to mounted plugins", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const main = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  await f.mount(main, official);
  const view = window.contentView.children.at(-1)!;
  await f.bridge(window).setPreferences({ feedbackOrb: false });
  assert.ok(view.webContents.sent.some(([topic, prefs]) =>
    topic === SKY_IPC.PREFS_CHANGED && (prefs as { feedbackOrb?: boolean }).feedbackOrb === false));
});

test("official plugin navigation forwards valid fields and rejects invalid ones before dispatch", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const plugin = await f.mount(shell, official);
  const host = f.asWindow(shell.window);
  const pageId = "cli-workbench";
  const valid = { pageId, returnPageId: "written-chat", selectedHarnessId: "codex-cli", cwd: "/" + "a".repeat(1023) };
  const expectedNormalized = {
    pageId: "written-chat",
    section: "chat",
    tab: "cli-groups",
    returnPageId: "written-chat",
    selectedHarnessId: "codex-cli",
    cwd: valid.cwd,
  };
  assert.equal(await plugin.invoke("shell.navigate", valid), true);
  assert.deepEqual(host.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", expectedNormalized]);
  for (const invalid of [
    { returnPageId: "harness" }, { returnPageId: "written-chat\n" }, { returnPageId: "a".repeat(129) },
    { selectedHarnessId: "invalid/id" }, { selectedHarnessId: "codex\n" }, { selectedHarnessId: "a".repeat(129) },
    { cwd: " " }, { cwd: 123 }, { cwd: valid.cwd + "a" }, { cwd: "/tmp/a\u2028b" }, { cwd: "/tmp/a\x00b" },
  ]) {
    await assert.rejects(plugin.invoke("shell.navigate", { pageId, ...invalid }), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(host.webContents.sent, [[SKY_IPC.EVENT, "shell.navigate", expectedNormalized]]);
  assert.equal(await plugin.invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai", returnPageId: "cli-workbench" }), true);
  assert.deepEqual(host.webContents.sent.at(-1), [
    SKY_IPC.EVENT,
    "shell.navigate",
    { pageId: "plugin-hikoo-path-of-ai", returnPageId: "written-chat" },
  ]);

  const usageLink = { pageId: "written-usage", section: "usage", workspaceId: "ws-demo", action: "range:90d" };
  assert.equal(await plugin.invoke("shell.navigate", usageLink), true);
  assert.deepEqual(host.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", usageLink]);

  // Legacy Path-of-AI evaluation & publish routes must never land in Path of AI.
  assert.equal(
    await plugin.invoke("shell.navigate", {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "evaluate",
      action: "group",
      itemId: "ws-demo",
      returnPageId: "written-groups",
    }),
    true,
  );
  assert.deepEqual(host.webContents.sent.at(-1), [
    SKY_IPC.EVENT,
    "shell.navigate",
    {
      pageId: "evaluation",
      tab: "evaluate",
      action: "group",
      itemId: "ws-demo",
      returnPageId: "written-groups",
    },
  ]);

  assert.equal(
    await plugin.invoke("shell.navigate", {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "publish",
      action: "group_template",
      itemId: "tpl-demo",
      returnPageId: "written-templates",
    }),
    true,
  );
  assert.deepEqual(host.webContents.sent.at(-1), [
    SKY_IPC.EVENT,
    "shell.navigate",
    {
      pageId: "market",
      tab: "publish",
      action: "group_template",
      itemId: "tpl-demo",
      returnPageId: "written-templates",
    },
  ]);

  for (const route of [
    { pageId: "evaluation" },
    { pageId: "path-evaluation" },
    ...["evaluate", "evaluation", "scenarios"].map(tab => ({ pageId: "market", tab })),
  ]) {
    assert.equal(await plugin.invoke("shell.navigate", route), true);
    assert.deepEqual(host.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", { ...route, pageId: "evaluation" }]);
  }

  const install = { pageId: "market", tab: "market", intentId: "dl-1", returnPageId: "evaluation" };
  const hostBridge = f.bridge(host);
  for (const returnPageId of ["evaluation", "path-evaluation"]) {
    assert.equal(await hostBridge.invoke("shell.navigate", { ...install, returnPageId }), true);
    assert.deepEqual(host.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", install]);
  }

  assert.equal(await plugin.invoke("shell.navigate", { pageId: "settings", tab: "plugins", itemId: "hikoo.channel-fixture" }), true);
  assert.deepEqual(host.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", {
    pageId: "market", tab: "installed", itemId: "hikoo.channel-fixture",
  }]);

  // Normal Path-of-AI navigation (e.g. identities) stays on Path of AI.
  assert.equal(
    await plugin.invoke("shell.navigate", {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: "dragon-sol",
    }),
    true,
  );
  assert.deepEqual(host.webContents.sent.at(-1), [
    SKY_IPC.EVENT,
    "shell.navigate",
    {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: "dragon-sol",
    },
  ]);
});

test("market delegation binds one item type to a visible business bookmark or the built-in Harness host", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  t.mock.method(f.throne, "call", async (id: string, method: string, params: Record<string, unknown>, caller: RpcCallContext) => ({
    id, method, params, page: caller.marketCaller?.page,
  }));
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const host = f.bridge(f.asWindow(shell.window));
  const select = (pageId: string) => host.invoke("shell.setBookmarkPage", { pageId });
  const path = await f.mount(shell, official);
  const hand = await f.mount(shell, "hikoo.hand-of-ai");
  const written = await f.mount(shell, "hikoo.as-ai-has-written");

  await select("plugin-hikoo-hand-of-ai");
  const skills = { types: ["skill"] };
  assert.deepEqual(await hand.invoke("market.list", skills), { id: MARKET_PLUGIN_ID, method: "market.list", params: skills, page: "skill" });
  for (const params of [{}, { types: ["skill", "mcp"] }, { types: ["channel"] }]) {
    await assert.rejects(hand.invoke("market.list", params), { code: "FORBIDDEN" });
  }
  await select("written-secretary");
  const channel = { id: "channels/fixture" };
  assert.deepEqual(await written.invoke("market.preview", channel), { id: MARKET_PLUGIN_ID, method: "market.preview", params: channel, page: "channel" });
  await select("written-templates");
  await assert.rejects(written.invoke("market.preview", channel), { code: "FORBIDDEN" });

  await select("plugin-hikoo-path-of-ai");
  const adapter = { id: "harness-adapters/fixture" };
  const harness = { id: MARKET_PLUGIN_ID, method: "market.preview", params: adapter, page: "harness" };
  assert.deepEqual(await path.invoke("market.preview", adapter), harness);
  await assert.rejects(host.invoke("market.preview", adapter), { code: "FORBIDDEN" });
  shell.views.hide(official);
  await assert.rejects(path.invoke("market.preview", adapter), { code: "FORBIDDEN" });
  const harnessShell = await launchSkyShell({ entry: { ...entry, mode: "standalone", builtinTarget: "harness" },
    electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => harnessShell.close());
  const harnessHost = f.bridge(f.asWindow(harnessShell.window));
  assert.deepEqual(await harnessHost.invoke("market.preview", adapter), harness);
  assert.deepEqual(await harnessHost.invoke("throne.callCapability", { capability: "market", method: "market.preview", params: adapter }), harness);
  await assert.rejects(harnessHost.invoke("market.preview", channel), { code: "FORBIDDEN" });
});

test("adopted copies are delegated using the visible single-type bookmark", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  const call = t.mock.method(f.throne, "call", async (id: string, method: string, params: Record<string, unknown>, caller: RpcCallContext) => ({
    id, method, params: { ...params }, page: caller.marketCaller?.page,
  }));
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const host = f.bridge(f.asWindow(shell.window));
  const written = await f.mount(shell, "hikoo.as-ai-has-written");
  const gate = await f.mount(shell, "hikoo.gate-of-ai");
  const path = await f.mount(shell, official);
  const market = await f.mount(shell, MARKET_PLUGIN_ID);
  for (const [bridge, pageId, page] of [
    [written, "written-templates", "templates"], [written, "written-secretary", "secretary"],
    [gate, "plugin-hikoo-gate-of-ai", "gate"], [path, "plugin-hikoo-path-of-ai", "identity"],
  ] as const) {
    await host.invoke("shell.setBookmarkPage", { pageId });
    const params = { refresh: page === "templates" };
    assert.deepEqual(await bridge.invoke("market.adopted.list", params), {
      id: MARKET_PLUGIN_ID, method: "market.adopted.list", params, page,
    });
  }
  await assert.rejects(written.invoke("market.adopted.list", {}), { code: "FORBIDDEN" });
  shell.views.hide(official);
  await assert.rejects(path.invoke("market.adopted.list", {}), { code: "FORBIDDEN" });
  assert.equal(call.mock.callCount(), 4);
  const hand = await f.mount(shell, "hikoo.hand-of-ai");
  await host.invoke("shell.setBookmarkPage", { pageId: "plugin-hikoo-hand-of-ai" });
  for (const type of ["skill", "mcp"]) {
    assert.deepEqual(await hand.invoke("market.adopted.list", { type, refresh: true }), {
      id: MARKET_PLUGIN_ID, method: "market.adopted.list", params: { refresh: true }, page: type,
    });
  }
  await assert.rejects(hand.invoke("market.adopted.list", { type: "group_template" }), { code: "FORBIDDEN" });
  await host.invoke("shell.setBookmarkPage", { pageId: "market" });
  assert.deepEqual(await market.invoke("market.adopted.list"), {
    id: MARKET_PLUGIN_ID, method: "market.adopted.list", params: {}, page: undefined,
  });
});

test("a pending adopted read cannot move to a different market scope when the bookmark changes", { timeout: 3_000 }, async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const host = f.bridge(f.asWindow(shell.window));
  const written = await f.mount(shell, "hikoo.as-ai-has-written");
  let entered!: () => void, release!: () => void;
  const lookup = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const list = f.throne.listPlugins;
  t.mock.method(f.throne, "listPlugins", async () => {
    entered();
    await resume;
    return list();
  });
  const delegated = t.mock.method(f.throne, "call");
  await host.invoke("shell.setBookmarkPage", { pageId: "written-templates" });
  const rejected = assert.rejects(written.invoke("market.adopted.list", { refresh: true }), { code: "FORBIDDEN" });
  try {
    await lookup;
    await host.invoke("shell.setBookmarkPage", { pageId: "written-secretary" });
  } finally {
    release();
  }
  await rejected;
  assert.equal(delegated.mock.callCount(), 0);
});

test("both inventory routes use the in-memory locale before preferences have been saved", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true }), prefs = join(f.root, "ui-preferences.json");
  const preferences = new PreferencesStore({ filePath: prefs, defaults: { locale: "en" } });
  const inventory = t.mock.fn(async (_locale?: string): Promise<PluginInventory> => ({
    officialKeyConfigured: false, platformTarget: "any", plugins: [], trustedPublishers: [],
  }));
  f.throne.getPluginInventory = inventory;
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, preferences,
    userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const market = await f.mount(shell, MARKET_PLUGIN_ID);
  await assert.rejects(readFile(prefs), { code: "ENOENT" });
  await market.invoke("throne.plugins.inventory", { locale: "zh-CN" });
  const host = f.bridge(f.asWindow(shell.window));
  const written = await f.mount(shell, "hikoo.as-ai-has-written");
  await host.invoke("shell.setBookmarkPage", { pageId: "written-secretary" });
  await written.invoke("market.plugin.inventory", { expectedType: "channel", locale: "zh-CN" });
  assert.deepEqual(inventory.mock.calls.map(call => call.arguments), [["en"], ["en"]]);
});

test("Market cannot disable a tool with unsaved standalone edits until the draft is clean", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  let dirty = true;
  const setPluginEnabled = t.mock.fn(async () => true), closeTool = t.mock.fn(() => {});
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: Object.assign(f.throne, { setPluginEnabled }),
    userDataDir: f.root, staticRootDir: join(f.root, "ui"), closeTool,
    getExtraPluginUiActivity: id => dirty && id === official ? { idle: false, reasons: ["dirty-view"] } : { idle: true, reasons: [] } });
  t.after(() => shell.close());
  const market = await f.mount(shell, MARKET_PLUGIN_ID);
  const disable = () => market.invoke("throne.plugins.setEnabled", { id: official, enabled: false });
  await assert.rejects(disable(), { code: "FAILED_PRECONDITION", details: { pluginId: official, reason: "dirty-view" } });
  assert.deepEqual([setPluginEnabled.mock.callCount(), closeTool.mock.callCount()], [0, 0]);
  assert.ok(!f.asWindow(shell.window).webContents.sent.some(([, topic]) => topic === "shell.plugins.changed"));
  dirty = false;
  await disable();
  assert.deepEqual([setPluginEnabled.mock.callCount(), closeTool.mock.callCount()], [1, 1]);
});

test("the Market center manages plugins in its visible view and scoped uninstall validates inventory", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  const adapter = "vortex.adapter.fixture", channel = "community.fixture.channel";
  const inventory = { plugins: [
    { id: adapter, source: "installed", kind: "harness-adapter" },
    { id: channel, source: "installed", kind: "capability", capabilities: [CHANNEL_PROVIDER_CAPABILITY] },
  ] };
  const closed: string[] = [], opened: string[] = [], forgotten: string[] = [];
  const throne = Object.assign(f.throne, {
    getPluginInventory: async () => inventory,
    uninstallPlugin: async ({ id }: { id: string }) => ({ id, removed: true }),
    call: async (_id: string, method: string, params: Record<string, unknown>) => {
      if (method === "market.adopted.forgetPlugin") forgotten.push(String(params.pluginId));
    },
  }) as SkyThrone;
  const shell = await launchSkyShell({ entry, electron: f.electron, throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
    openTool: async id => { opened.push(id); }, closeTool: id => { closed.push(id); } });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const market = await f.mount(shell, MARKET_PLUGIN_ID);
  const written = await f.mount(shell, "hikoo.as-ai-has-written");

  assert.deepEqual(await market.invoke("throne.plugins.inventory"), inventory);
  assert.equal(await market.invoke("shell.openTool", { pluginId: official }), true);
  assert.deepEqual(opened, [official]);
  shell.views.hide(MARKET_PLUGIN_ID);
  await assert.rejects(market.invoke("throne.plugins.inventory"), { code: "FORBIDDEN" });
  await assert.rejects(market.invoke("shell.openTool", { pluginId: official }), { code: "FORBIDDEN" });
  await assert.rejects(written.invoke("throne.plugins.uninstall", { id: channel }), { code: "FORBIDDEN" });

  await host.invoke("shell.setBookmarkPage", { pageId: "written-secretary" });
  await assert.rejects(written.invoke("market.plugin.uninstall", { pluginId: adapter, expectedType: "channel" }), { code: "FORBIDDEN" });
  await assert.rejects(written.invoke("market.plugin.uninstall", { pluginId: adapter, expectedType: "harness_adapter" }), { code: "FORBIDDEN" });
  await f.mount(shell, channel);
  const channelView = window.contentView.children.find(view => new URL(view.webContents.getURL()).hostname === channel);
  assert.ok(channelView);
  assert.deepEqual(await written.invoke("market.plugin.uninstall", { pluginId: channel, expectedType: "channel" }), {
    id: channel, removed: true, dataPreserved: true,
  });
  assert.ok(!window.contentView.children.includes(channelView));
  assert.deepEqual(closed, [channel]);
  assert.deepEqual(forgotten, [channel]);
  assert.deepEqual(window.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.plugins.changed", { action: "uninstall", pluginId: channel }]);

  const harnessShell = await launchSkyShell({ entry: { ...entry, mode: "standalone", builtinTarget: "harness" },
    electron: f.electron, throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"), closeTool: id => { closed.push(id); },
    emitMainEvent: (topic, payload) => window.webContents.send(SKY_IPC.EVENT, topic, payload) });
  t.after(() => harnessShell.close());
  const harness = f.bridge(f.asWindow(harnessShell.window));
  assert.deepEqual(await harness.invoke("market.plugin.uninstall", { pluginId: adapter, expectedType: "harness_adapter" }), {
    id: adapter, removed: true, dataPreserved: true,
  });
  assert.deepEqual(closed, [channel, adapter]);
  assert.deepEqual(forgotten, [channel, adapter]);
  assert.deepEqual(window.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.plugins.changed", { action: "uninstall", pluginId: adapter }]);
});

test("business inventory projects one plugin type and rechecks the bookmark after reading", async t => {
  const f = await fixture(t);
  const base = { source: "installed", publisher: "official", enabled: true, signatureStatus: "verified", activeVersion: "1.2.3",
    activeTarget: "any", versions: [{ version: "1.2.3", target: "any", sha256: "a".repeat(64), compatible: true, active: true }] } as const;
  const channel = "community.fixture.channel", shipped = "hikoo.channel-shipped", adapter = "hikoo.channel-adapter";
  const capabilities = [CHANNEL_PROVIDER_CAPABILITY];
  const inventory: PluginInventory = {
    officialKeyConfigured: true, officialKeyFingerprint: "fixture-fingerprint", platformTarget: "any", trustedPublishers: [],
    plugins: [
      { ...base, versions: [...base.versions], id: channel, name: "Channel", kind: "capability", capabilities,
        state: "load-error", error: "Channel could not load", description: "Fixture channel" },
      { ...base, id: shipped, name: "Shipped channel", source: "available", enabled: false, state: "available", versions: [] },
      { ...base, versions: [...base.versions], id: adapter, name: "Adapter", kind: "harness-adapter", capabilities, state: "registered" },
      { ...base, versions: [...base.versions], id: "hikoo.channel-unrelated", name: "Other", capabilities: [], state: "registered" },
    ],
  };
  f.throne.getPluginInventory = async () => inventory;
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const host = f.bridge(f.asWindow(shell.window));
  const select = (pageId: string) => host.invoke("shell.setBookmarkPage", { pageId });
  const written = await f.mount(shell, "hikoo.as-ai-has-written");
  const path = await f.mount(shell, official);
  const list = (bridge: ShellHostBridge, expectedType: string) => bridge.invoke<{ plugins: Record<string, unknown>[] }>(
    "market.plugin.inventory", { expectedType });

  await select("written-secretary");
  const reply = await list(written, "channel");
  assert.deepEqual(Object.keys(reply), ["plugins"]);
  assert.deepEqual(reply.plugins.map(plugin => [plugin.id, plugin.source]), [[channel, "installed"], [shipped, "available"]]);
  assert.deepEqual(reply.plugins[0], { id: channel, name: "Channel", kind: "capability", description: "Fixture channel", capabilities,
    source: "installed", enabled: true, activeVersion: "1.2.3", installedVersions: [{ version: "1.2.3" }],
    signatureStatus: "verified", publisher: "official", loadError: "Channel could not load" });
  await assert.rejects(list(written, "unknown"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(list(written, "harness_adapter"), { code: "FORBIDDEN" });
  await assert.rejects(written.invoke("throne.plugins.inventory"), { code: "FORBIDDEN" });
  await assert.rejects(written.invoke("market.plugin.uninstall", { pluginId: shipped, expectedType: "channel" }), { code: "NOT_FOUND" });
  const calls: unknown[] = [];
  Object.assign(f.throne, {
    installBundledPlugin: async (params: unknown) => calls.push(params),
    setPluginEnabled: async (params: unknown) => calls.push(params),
  });
  const pending = { pluginId: shipped, expectedType: "channel" };
  await assert.rejects(written.invoke("market.plugin.setEnabled", { ...pending, enabled: true }), { code: "NOT_FOUND" });
  assert.deepEqual(await written.invoke("market.plugin.installBundled", { ...pending, allowRecoveryDowngrade: true }),
    { id: shipped, installed: true });

  await select("plugin-hikoo-path-of-ai");
  assert.deepEqual((await list(path, "harness_adapter")).plugins.map(plugin => plugin.id), [adapter]);
  shell.views.hide(official);
  await assert.rejects(list(path, "harness_adapter"), { code: "FORBIDDEN" });

  const harnessShell = await launchSkyShell({ entry: { ...entry, mode: "standalone", builtinTarget: "harness" },
    electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => harnessShell.close());
  const harness = f.bridge(f.asWindow(harnessShell.window));
  assert.deepEqual((await list(harness, "harness_adapter")).plugins.map(plugin => plugin.id), [adapter]);
  await assert.rejects(list(harness, "channel"), { code: "FORBIDDEN" });
  assert.deepEqual(await harness.invoke("market.plugin.setEnabled", { pluginId: adapter, expectedType: "harness_adapter", enabled: false }),
    { id: adapter, enabled: false });
  assert.deepEqual(calls, [{ id: shipped }, { id: adapter, enabled: false }]);

  await select("written-secretary");
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const reading = new Promise<void>(resolve => { release = resolve; });
  f.throne.getPluginInventory = async () => { entered(); await reading; return inventory; };
  const rejected = assert.rejects(list(written, "channel"), { code: "FORBIDDEN" });
  await started;
  await select("written-templates");
  release();
  await rejected;
});

test("a native community revocation uninstall closes the view, broadcasts the change and clears its market receipt", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  const id = "community.fixture.revoked", dialogs: string[] = [], actions: string[] = [];
  Object.assign(f.electron, { dialog: {
    showMessageBox: async (_window: Electron.BrowserWindow, opts: Electron.MessageBoxOptions) => {
      dialogs.push(opts.message);
      return { response: 1 };
    },
    showErrorBox: (_title: string, reason: string) => actions.push(reason),
  } });
  f.throne.uninstallPlugin = async ({ id }) => { actions.push(`uninstall ${id}`); return { id, removed: true }; };
  f.throne.call = async (plugin, method, params) => {
    if (plugin === MARKET_PLUGIN_ID && method === "market.adopted.forgetPlugin") actions.push(`forget ${params.pluginId}`);
  };
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
    closeTool: plugin => { actions.push(`close ${plugin}`); } });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  await f.mount(shell, id);
  const view = window.contentView.children.find(view => new URL(view.webContents.getURL()).hostname === id);
  assert.ok(view);

  shell.emitEvent("throne.community.revoked", { pluginId: id, reason: "Revoked" }, "plugin:throne");
  shell.emitEvent("throne.community.revoked", { pluginId: official, reason: "Revoked" });
  shell.emitEvent("throne.community.revoked", { pluginId: id, reason: "Revoked" });
  await new Promise(setImmediate);
  assert.deepEqual(dialogs, [id]);
  assert.deepEqual(actions, [`uninstall ${id}`, `close ${id}`, `forget ${id}`]);
  assert.ok(!window.contentView.children.includes(view));
  assert.deepEqual(window.webContents.sent.find(([, topic]) => topic === "shell.plugins.changed"),
    [SKY_IPC.EVENT, "shell.plugins.changed", { action: "uninstall", pluginId: id }]);
});

test("native identity removal routes via Path proxy and clears market receipts on direct core delegation", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  const calls: Array<{ plugin: string; method: string; params: Record<string, unknown> }> = [];
  f.throne.call = async (plugin, method, params) => {
    calls.push({ plugin, method, params });
    return { removed: true };
  };
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => shell.close());
  const path = await f.mount(shell, official);
  const gate = await f.mount(shell, "hikoo.gate-of-ai");

  await path.invoke("identities.remove", { identity: "dragon-sol", removeBrowsers: false });
  assert.deepEqual(calls.splice(0), [
    { plugin: official, method: "identities.remove", params: { identity: "dragon-sol", removeBrowsers: false } },
  ]);

  await gate.invoke("identities.remove", { identity: "dragon-astra", removeBrowsers: false });
  assert.deepEqual(calls.splice(0), [
    { plugin: "vortex.core", method: "identities.remove", params: { identity: "dragon-astra", removeBrowsers: false } },
    { plugin: MARKET_PLUGIN_ID, method: "market.adopted.forget", params: { type: "identity_template", localId: "dragon-astra" } },
  ]);
});

test("the default evaluation gate creates no drawer and keeps an open market publish drawer", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const shell = await launchSkyShell({
    entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
  });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const plugin = await f.mount(shell, official);
  const communityPlugin = await f.mount(shell, community);
  const host = f.bridge(window);

  const before = await plugin.invoke<{ marketPublishOpen: boolean }>("shell.overlay.setMarketPublish", { open: true });
  assert.equal(before.marketPublishOpen, true);
  const viewCount = f.createdViews.length;
  const closed = { available: false, open: false, request: null };
  assert.deepEqual(await host.invoke("shell.overlay.evaluationState"), closed);
  await assert.rejects(communityPlugin.invoke("shell.overlay.setEvaluation", { open: true }), { code: "FORBIDDEN" });
  assert.deepEqual(await plugin.invoke("shell.overlay.setEvaluation", { open: true, request: { itemId: "ws-demo" } }),
    { ...before, evaluationOpen: false });
  assert.equal((await host.invoke<{ open: boolean }>("shell.overlay.marketPublishState")).open, true);

  assert.equal(await plugin.invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai", tab: "evaluate" }), true);
  assert.deepEqual(window.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", { pageId: "evaluation", tab: "evaluate" }]);
  assert.deepEqual(await host.invoke("shell.overlay.evaluationState"), closed);
  assert.equal(f.createdViews.length, viewCount);
});

test("enabled evaluation restores the drawer for legacy Path of AI navigation", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const shell = await launchSkyShell({
    entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"), evaluationMode: "enabled",
  });
  t.after(() => shell.close());
  const window = f.asWindow(shell.window);
  const host = f.bridge(window);
  const plugin = await f.mount(shell, official);
  const viewCount = f.createdViews.length;

  assert.equal(await plugin.invoke("shell.navigate", {
    pageId: "plugin-hikoo-path-of-ai", tab: "evaluate", itemId: "ws-demo",
  }), true);
  const state = await host.invoke<{ available: boolean; open: boolean; request: { itemId: string } }>("shell.overlay.evaluationState");
  assert.equal(state.available, true);
  assert.equal(state.open, true);
  assert.equal(state.request.itemId, "ws-demo");
  assert.equal(f.createdViews.length, viewCount + 1);
  assert.equal(new URL(f.createdViews.at(-1)!.webContents.getURL()).hash, "#overlay=evaluation");
  assert.equal(window.webContents.sent.some(([, topic]) => topic === "shell.navigate"), false);
});

test("desktop pop-outs route through the main shell and preserve its drawer behavior", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const options = { entry, electron: f.electron, throne: f.throne, staticRootDir: join(f.root, "ui") };
  const desktop = await launchSkyDesktop({ ...options, home: f.root, argv: ["--background"], evaluationMode: "enabled" });
  assert.ok(desktop);
  const asBridge = (shell: Awaited<ReturnType<typeof launchSkyShell>>) => {
    t.after(() => shell.close());
    return f.bridge(f.asWindow(shell.window));
  };
  const main = await desktop.openMain();
  const host = asBridge(main), harness = asBridge(await desktop.openTool("harness"));
  const market = { pageId: "market", tab: "market" };
  const navigationEvents = () => f.asWindow(main.window).webContents.sent.filter(([, topic]) => topic === "shell.navigate");
  assert.equal(await harness.invoke("shell.navigate", market), true);
  assert.deepEqual(navigationEvents(), [[SKY_IPC.EVENT, "shell.navigate", market]]);
  assert.equal(await harness.invoke("shell.focusTerminal", { terminalId: "shell-1" }), true);
  const terminal = f.createdViews.find(view => view.webContents.getURL().endsWith("/terminal-drawer.html"));
  assert.ok(terminal?.webContents.sent.some(([, topic, payload]) =>
    topic === "shell.terminal.focus" && (payload as { terminalId?: string }).terminalId === "shell-1"));

  assert.ok(terminal);
  const releases: unknown[] = [];
  f.throne.call = async (_, method, input) => {
    if (method === "terminal.ack") releases.push(input);
    return undefined;
  };
  const navigate = () => terminal.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  navigate();
  assert.deepEqual(releases, []);
  await f.bridge(terminal).invoke("throne.call", { pluginId: "vortex.core", method: "terminal.attach", params: { terminalId: "shell-1" } });
  navigate();
  assert.deepEqual(releases, [{ terminalId: "shell-1", release: true }]);

  const path = asBridge(await desktop.openTool(official));
  const publish = { pageId: "market", tab: "publish" };
  assert.equal(await path.invoke("shell.navigate", publish), true);
  assert.equal((await host.invoke<{ open: boolean }>("shell.overlay.marketPublishState")).open, true);
  assert.equal(await path.invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai", tab: "evaluate", itemId: "ws-demo" }), true);
  const evaluation = await host.invoke<{ open: boolean; request: { itemId: string } }>("shell.overlay.evaluationState");
  assert.equal(evaluation.open, true);
  assert.equal(evaluation.request.itemId, "ws-demo");

  const unofficial = asBridge(await desktop.openTool(community));
  await assert.rejects(unofficial.invoke("shell.navigate", market), { code: "FORBIDDEN" });
  const standalone = asBridge(await launchSkyShell({
    ...options, entry: { ...entry, mode: "standalone", builtinTarget: "harness" }, userDataDir: f.root,
  }));
  await assert.rejects(standalone.invoke("shell.navigate", market), { code: "NOT_FOUND" });
  assert.deepEqual(navigationEvents(), [[SKY_IPC.EVENT, "shell.navigate", market]]);
});

test("macOS permissions IPC is restricted to the main Hikoo host", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const staticRootDir = join(f.root, "ui");
  await Promise.all([
    writeFile(join(staticRootDir, "notification-center.html"), ""),
    writeFile(join(staticRootDir, "terminal-drawer.html"), ""),
  ]);
  const options = { electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir };
  const main = await launchSkyShell({ ...options, entry });
  t.after(() => main.close());
  const mainWindow = f.asWindow(main.window);
  const host = f.bridge(mainWindow);
  const supported = process.platform === "darwin";
  const status = await host.invoke<MacosPermissionsStatus>("shell.macosPermissions.status", { prompt: false });
  assert.equal(status.platform, process.platform);
  assert.equal(status.supported, supported);
  assert.deepEqual(status.accessibility, { detectable: supported, granted: supported ? true : null });
  assert.deepEqual(await host.invoke<MacosPermissionsOpenResult>("shell.macosPermissions.open", { pane: "accessibility" }), {
    opened: supported, supported, pane: "accessibility",
  });
  await assert.rejects(host.invoke("shell.macosPermissions.unknown"), { code: "NOT_FOUND" });

  await host.invoke("shell.overlay.setNotification", { open: true });
  const notification = mainWindow.contentView.children.find(view =>
    view.webContents.getURL().endsWith("/notification-center.html"));
  assert.ok(notification);
  const overlay = f.bridge(notification);
  assert.equal((await overlay.invoke<{ notificationOpen: boolean }>("shell.overlay.state")).notificationOpen, true);

  const standalone = await launchSkyShell({ ...options, entry: { ...entry, mode: "standalone", pluginId: community } });
  t.after(() => standalone.close());
  const harness = await launchSkyShell({ ...options, entry: { ...entry, mode: "standalone", builtinTarget: "harness" } });
  t.after(() => harness.close());
  const restrictedCallers = {
    "embedded official plugin": await f.mount(main, official),
    "embedded community plugin": await f.mount(main, community),
    "standalone plugin": f.bridge(f.asWindow(standalone.window)),
    "standalone Harness": f.bridge(f.asWindow(harness.window)),
    "host overlay": overlay,
  };
  for (const [caller, bridge] of Object.entries(restrictedCallers)) {
    await assert.rejects(bridge.invoke("shell.macosPermissions.status", { prompt: true }), { code: "FORBIDDEN" }, caller);
    await assert.rejects(bridge.invoke("shell.macosPermissions.open", { pane: "accessibility" }), { code: "FORBIDDEN" }, caller);
    await assert.rejects(bridge.invoke("shell.macosPermissions.unknown"), { code: "FORBIDDEN" }, caller);
  }
  assert.deepEqual(f.accessibilityPrompts, supported ? [false] : []);
  assert.deepEqual(f.openedUrls, supported ? [MACOS_PRIVACY_PANE_URLS.accessibility] : []);
});

test("generic openExternal rejects the macOS privacy scheme and still opens HTTPS", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const main = await launchSkyShell({ entry, electron: f.electron, userDataDir: f.root });
  t.after(() => main.close());
  const host = f.bridge(f.asWindow(main.window));

  await assert.rejects(host.openExternal(MACOS_PRIVACY_PANE_URLS.accessibility), { code: "FORBIDDEN" });
  await host.openExternal("https://example.test/");
  assert.deepEqual(f.openedUrls, ["https://example.test/"]);
});

test("feedbackCaptureAndOpen keeps the full-page path when quick feedback assets are incomplete", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const staticRootDir = join(f.root, "ui");
  await writeFile(join(staticRootDir, "quick-feedback.html"), "");
  const main = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir });
  t.after(() => main.close());
  const mainWindow = f.asWindow(main.window);
  mainWindow.emit("ready-to-show");
  const host = f.bridge(mainWindow);

  // The legacy route does not create a native feedback view.
  assert.equal(mainWindow.contentView.children.length, 0);
  assert.equal(Object.hasOwn(host, "feedbackOrbDrag"), false);
  assert.equal(typeof host.feedbackCaptureAndOpen, "function");
  assert.deepEqual(await host.invoke("shell.overlay.quickFeedbackState"), { available: false, open: false, session: null });
  assert.equal((await host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true })).quickFeedbackOpen, false);

  // Track active bookmark via shell.setBookmarkPage and reject retired cli-workbench bookmark.
  await assert.rejects(host.invoke("shell.setBookmarkPage", { pageId: "cli-workbench" }), { code: "INVALID_ARGUMENT" });
  assert.equal(await host.invoke("shell.setBookmarkPage", { pageId: "written-chat" }), true);
  assert.equal(await host.feedbackCaptureAndOpen!(), true);
  const navEvent = mainWindow.webContents.sent.find(([, topic]) => topic === "shell.navigate");
  const prefillEvent = mainWindow.webContents.sent.find(([, topic]) => topic === FEEDBACK_PREFILL_EVENT);
  assert.deepEqual(navEvent, [SKY_IPC.EVENT, "shell.navigate", { pageId: "feedback" }]);
  assert.ok(prefillEvent);
  const prefill = prefillEvent[2] as FeedbackPrefillPayload;
  assert.equal(prefill.originPageId, "written-chat");
  assert.equal(prefill.capture.originPageId, "written-chat");
  assert.ok(prefill.capture.shell?.dataUrl.startsWith("data:image/png;base64,"));

  // Legacy cli-workbench origin override maps cleanly to written-chat.
  mainWindow.webContents.sent.length = 0;
  assert.equal(await host.feedbackCaptureAndOpen!("cli-workbench"), true);
  const legacyPrefill = mainWindow.webContents.sent.find(([, topic]) => topic === FEEDBACK_PREFILL_EVENT)?.[2] as FeedbackPrefillPayload;
  assert.equal(legacyPrefill?.originPageId, "written-chat");

  // Explicit origin override also works and syncHostContext updates origin cleanly.
  mainWindow.webContents.sent.length = 0;
  assert.equal(await host.invoke("shell.syncHostContext", { activePageId: "written-chat", dialogOpen: false }), true);
  assert.equal(await host.feedbackCaptureAndOpen!("settings"), true);
  const overridePrefill = mainWindow.webContents.sent.find(([, topic]) => topic === FEEDBACK_PREFILL_EVENT)?.[2] as FeedbackPrefillPayload;
  assert.equal(overridePrefill?.originPageId, "settings");
});

async function quickFeedbackFixture(t: TestContext, loadQuickFeedback?: () => Promise<void>) {
  const f = await fixture(t, { withQuickFeedbackOverlay: true, loadQuickFeedback });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const main = await launchSkyShell({
    entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
  });
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  const host = f.bridge(window);
  const popupView = () => {
    const view = f.createdViews.find(view => view.options.webPreferences?.partition === "persist:vortex-overlay-quick-feedback");
    assert.ok(view);
    return view;
  };
  return { ...f, main, window, host, popupView };
}

function holdCapture<Image>(t: TestContext, contents: { capturePage(): Promise<Image> }) {
  let signalStarted!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const capture = contents.capturePage.bind(contents);
  const mocked = t.mock.method(contents, "capturePage", async () => {
    signalStarted();
    await waiting;
    return capture();
  });
  t.after(finish);
  return { started, finish, mocked };
}

test("quick feedback overlaps the hidden view load with screenshot capture and encoding", async t => {
  const timeline: Record<string, number> = {};
  const f = await quickFeedbackFixture(t, async () => {
    timeline.loadStart = Date.now();
    await new Promise<void>(resolve => setTimeout(resolve, 100));
    timeline.loadEnd = Date.now();
  });
  f.window.emit("ready-to-show");
  await f.host.invoke("shell.syncHostContext", { activePageId: "catalog" });
  assert.equal(f.createdViews.length, 0);
  assert.equal(f.window.webContents.captures, 0);
  assert.deepEqual(timeline, {});

  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const capturePage = f.window.webContents.capturePage.bind(f.window.webContents);
  t.mock.method(f.window.webContents, "capturePage", async () => {
    timeline.captureStart = Date.now();
    await new Promise<void>(resolve => setTimeout(resolve, 160));
    timeline.captureEnd = Date.now();
    const image = await capturePage();
    return { ...image, toDataURL: () => {
      timeline.encoded = Date.now();
      return image.toDataURL();
    } };
  });
  const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true });
  for (const delta of [0, 100, 60, 100]) {
    t.mock.timers.tick(delta);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (f.window.contentView.children.some(view => view.visible)) timeline.visible ??= Date.now();
  }

  t.diagnostic(`quick feedback timeline (virtual ms): ${JSON.stringify(timeline)}`);
  assert.equal((await opening).quickFeedbackOpen, true);
  assert.deepEqual(timeline, { loadStart: 0, captureStart: 0, loadEnd: 100, captureEnd: 160, encoded: 160, visible: 160 });
});

test("quick feedback captures the current host and embedded plugin before opening in place", async t => {
  const f = await quickFeedbackFixture(t);
  const pageId = "plugin-hikoo-path-of-ai";
  await f.mount(f.main, official, { x: 20, y: 60, width: 800, height: 650 });
  await f.host.invoke("shell.setBookmarkPage", { pageId });
  const plugin = f.createdViews[0];
  const embeddedCapture = t.mock.method(plugin.webContents, "capturePage");
  const capture = holdCapture(t, f.window.webContents);
  const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true });
  await capture.started;
  assert.deepEqual(f.window.contentView.children, [plugin]);
  assert.equal(plugin.visible, true);
  capture.finish();

  assert.equal((await opening).quickFeedbackOpen, true);
  const popup = f.popupView();
  const { session } = await f.host.invoke<QuickFeedbackOverlayState>("shell.overlay.quickFeedbackState");
  assert.ok(session?.capture.shell);
  assert.equal(session.originPageId, pageId);
  assert.equal(session.capture.embedded?.viewId, official);
  assert.equal(embeddedCapture.mock.callCount(), 1);
  assert.equal(popup.visible, true);
  assert.deepEqual(popup.webContents.sent.find(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT),
    [SKY_IPC.EVENT, QUICK_FEEDBACK_OPEN_EVENT, session]);
  assert.equal(popup.options.webPreferences?.preload, f.window.options.webPreferences?.preload);
  assert.equal(popup.options.webPreferences?.sandbox, true);
  assert.equal(popup.options.webPreferences?.contextIsolation, true);
  assert.deepEqual(popup.options.webPreferences?.additionalArguments?.map(arg => arg.split("=")[0]), ["--hikoo-initial-prefs"]);

  await f.host.invoke("shell.overlay.setQuickFeedback", { toggle: true });
  await f.host.invoke("shell.overlay.setQuickFeedback", { open: true, capture: false });
  const skipped = await f.host.invoke<QuickFeedbackOverlayState>("shell.overlay.quickFeedbackState");
  assert.equal(skipped.session?.seq, session.seq + 1);
  assert.equal(skipped.session?.capture.degraded, true);
  assert.equal(skipped.session?.capture.shell, null);
  assert.equal(skipped.session?.capture.embedded, null);
  assert.equal(capture.mocked.mock.callCount(), 1);

  popup.webContents.emit("render-process-gone");
  const state = f.window.webContents.sent.filter(([, topic]) => topic === "shell.overlay.state").at(-1)?.[2] as ShellOverlayState;
  assert.equal(state.quickFeedbackAvailable, false);
  assert.equal(state.quickFeedbackOpen, false);
  assert.equal(f.window.webContents.sent.filter(([, topic]) => topic === "shell.navigate").length, 0);
  assert.equal(f.window.webContents.sent.some(([, topic]) => topic === FEEDBACK_PREFILL_EVENT), false);
});

test("quick feedback discards an in-flight open after host state changes", async t => {
  const cases: Array<[string, (host: ShellHostBridge) => Promise<unknown>]> = [
    ["close", host => host.invoke("shell.overlay.setQuickFeedback", { open: false })],
    ["bookmark", host => host.invoke("shell.setBookmarkPage", { pageId: "settings" })],
    ["active page", host => host.invoke("shell.syncHostContext", { activePageId: "settings" })],
    ["notification", host => host.invoke("shell.overlay.setNotification", { open: true })],
    ["blocking modal", async host => {
      await host.invoke("shell.syncHostContext", { blockingModalOpen: true });
      await host.invoke("shell.syncHostContext", { blockingModalOpen: false });
    }],
    ["preference", async host => {
      await host.setPreferences({ feedbackOrb: false });
      await host.setPreferences({ feedbackOrb: true });
    }],
  ];
  for (const [name, invalidate] of cases) {
    await t.test(name, async t => {
      const f = await quickFeedbackFixture(t);
      const capture = holdCapture(t, f.window.webContents);
      const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true });
      await capture.started;
      await invalidate(f.host);
      capture.finish();
      assert.equal((await opening).quickFeedbackOpen, false);
      assert.deepEqual(await f.host.invoke("shell.overlay.quickFeedbackState"), { available: true, open: false, session: null });
      assert.equal(f.window.webContents.sent.some(([, topic]) => topic === "shell.navigate"), false);
    });
  }
});

test("a prepared quick feedback view never flashes when its capture is invalidated", async t => {
  const cases: Array<[string, (host: ShellHostBridge) => Promise<unknown>]> = [
    ["close", host => host.invoke("shell.overlay.setQuickFeedback", { open: false })],
    ["feedback page", host => host.invoke("shell.syncHostContext", { activePageId: "feedback" })],
    ["blocking modal", async host => {
      await host.invoke("shell.syncHostContext", { blockingModalOpen: true });
      await host.invoke("shell.syncHostContext", { blockingModalOpen: false });
    }],
  ];
  for (const [name, invalidate] of cases) {
    await t.test(name, async t => {
      const f = await quickFeedbackFixture(t);
      const capture = holdCapture(t, f.window.webContents);
      const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true });
      await capture.started;
      const popup = f.popupView();
      const visibility = t.mock.method(popup, "setVisible");
      assert.equal(popup.visible, false);
      await invalidate(f.host);
      capture.finish();

      assert.equal((await opening).quickFeedbackOpen, false);
      assert.deepEqual(await f.host.invoke("shell.overlay.quickFeedbackState"), { available: true, open: false, session: null });
      assert.equal(f.window.contentView.children.includes(popup), false);
      assert.equal(visibility.mock.calls.some(({ arguments: [shown] }) => shown), false);
      assert.equal(popup.webContents.sent.some(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT), false);
    });
  }
});

test("closing the host window disposes a prepared view during capture", async t => {
  const f = await quickFeedbackFixture(t);
  const capture = holdCapture(t, f.window.webContents);
  const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true });
  await capture.started;
  const popup = f.popupView();
  const close = t.mock.method(popup.webContents, "close");
  assert.equal(popup.visible, false);
  await f.main.close();
  t.mock.method(f.window, "isDestroyed", () => true);
  capture.finish();

  assert.equal((await opening).quickFeedbackOpen, false);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(f.window.contentView.children.includes(popup), false);
  assert.equal(popup.webContents.sent.some(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT), false);
});

test("retrying an open reuses a pending load and publishes only the new feedback session", async t => {
  let finishLoad!: () => void;
  const f = await quickFeedbackFixture(t, () => new Promise<void>(resolve => { finishLoad = resolve; }));
  const first = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true, capture: false });
  await new Promise<void>(resolve => setImmediate(resolve));
  const popup = f.popupView();
  await f.host.invoke("shell.overlay.setQuickFeedback", { open: false });
  const second = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", {
    open: true, capture: false, originPageId: "settings",
  });
  finishLoad();

  assert.equal((await first).quickFeedbackOpen, false);
  assert.equal((await second).quickFeedbackOpen, true);
  assert.equal(f.createdViews.length, 1);
  const { session } = await f.host.invoke<QuickFeedbackOverlayState>("shell.overlay.quickFeedbackState");
  assert.ok(session);
  assert.equal(session.seq, 1);
  assert.equal(session.originPageId, "settings");
  assert.deepEqual(popup.webContents.sent.filter(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT),
    [[SKY_IPC.EVENT, QUICK_FEEDBACK_OPEN_EVENT, session]]);
});

test("quick feedback opens in place with a degraded capture at 800 ms", async t => {
  const f = await quickFeedbackFixture(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const capture = holdCapture(t, f.window.webContents);
  let returnedAt: number | undefined;
  const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true }).then(state => {
    returnedAt = Date.now();
    return state;
  });
  await capture.started;
  const popup = f.popupView();
  t.mock.timers.tick(799);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(returnedAt, undefined);
  assert.equal(popup.visible, false);

  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.diagnostic(`quick feedback timeout fallback visible at ${returnedAt} virtual ms`);
  assert.equal(returnedAt, 800);
  assert.equal((await opening).quickFeedbackOpen, true);
  assert.equal(popup.visible, true);
  const { session } = await f.host.invoke<QuickFeedbackOverlayState>("shell.overlay.quickFeedbackState");
  assert.ok(session);
  assert.equal(session.capture.degraded, true);
  assert.equal(session.capture.shell, null);
  assert.equal(session.capture.embedded, null);
  assert.equal(f.window.webContents.sent.some(([, topic]) => topic === "shell.navigate"), false);
  assert.deepEqual(popup.webContents.sent.find(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT),
    [SKY_IPC.EVENT, QUICK_FEEDBACK_OPEN_EVENT, session]);
});

test("the quick feedback open RPC reports unavailable if the view load fails", async t => {
  for (const order of ["while capturing", "after capturing"]) {
    await t.test(order, async t => {
      let failLoad!: () => void;
      const f = await quickFeedbackFixture(t, () => new Promise((_resolve, reject) => {
        failLoad = () => reject(new Error("quick feedback load failed"));
      }));
      const capture = holdCapture(t, f.window.webContents);
      const opening = f.host.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: true });
      await capture.started;
      const popup = f.popupView();
      const visibility = t.mock.method(popup, "setVisible");
      if (order === "after capturing") {
        capture.finish();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(await f.host.invoke("shell.overlay.quickFeedbackState"), { available: true, open: false, session: null });
      }
      failLoad();
      await new Promise<void>(resolve => setImmediate(resolve));
      capture.finish();

      const result = await opening;
      assert.equal(result.quickFeedbackAvailable, false);
      assert.equal(result.quickFeedbackOpen, false);
      assert.deepEqual(await f.host.invoke("shell.overlay.quickFeedbackState"), { available: false, open: false, session: null });
      assert.equal(f.window.contentView.children.includes(popup), false);
      assert.equal(visibility.mock.calls.some(({ arguments: [shown] }) => shown), false);
      assert.equal(popup.webContents.sent.some(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT), false);
    });
  }
});

test("the quick feedback bridge only allows feedback and its own close", async t => {
  const f = await quickFeedbackFixture(t);
  setEnv(t, "HIKOO_FEEDBACK_ENDPOINT", "unconfigured");
  const submitResult: FeedbackSubmitResult = {
    ok: true, id: "fixture", ticket_no: "FB-fixture", status: "open",
    attachments_count: 0, created_at: new Date(0).toISOString(),
  };
  const submit = t.mock.method(FeedbackService.prototype, "submitFeedback", async () => submitResult);
  await f.host.invoke("shell.overlay.setQuickFeedback", { open: true, capture: false });
  const popup = f.popupView();
  const bridge = f.bridge(popup);
  assert.equal((await bridge.invoke<ShellOverlayState>("shell.overlay.state")).quickFeedbackOpen, true);
  assert.equal((await bridge.invoke<QuickFeedbackOverlayState>("shell.overlay.quickFeedbackState")).open, true);
  assert.deepEqual(await bridge.getPreferences(), await f.host.getPreferences());
  await bridge.setViewKeepAlive?.(true, "feedback test", true, true);
  await bridge.openExternal("https://example.test/issue");
  assert.deepEqual(f.openedUrls, ["https://example.test/issue"]);
  assert.deepEqual(await bridge.invoke("shell.feedback.status"), { configured: false, mode: "offline-only" });
  const diagnostics = await bridge.invoke<FeedbackDiagnostics>("shell.feedback.diagnostics", { originPageId: "catalog" });
  assert.equal(diagnostics.origin_page_id, "catalog");
  const payload = {
    category: "ux", description: "Example popup feedback.", originPageId: "catalog",
    attachments: [], diagnostics, includeDiagnostics: true, publishPublicIssue: true,
  };
  assert.deepEqual(await bridge.invoke("shell.feedback.submit", payload), submitResult);
  assert.deepEqual(submit.mock.calls[0].arguments, [payload]);

  t.mock.method(f.electron.dialog, "showOpenDialog", async () => {
    assert.equal(popup.visible, true);
    return { canceled: true, filePaths: [] };
  });
  assert.deepEqual(await bridge.invoke("shell.feedback.pickImages"), { images: [], skipped: [] });
  const filePath = join(f.root, "feedback.zip");
  t.mock.method(f.electron.dialog, "showSaveDialog", async () => {
    assert.equal(popup.visible, true);
    return { canceled: false, filePath };
  });
  const exported = await bridge.invoke<FeedbackExportResult>("shell.feedback.export", payload);
  assert.deepEqual(exported, { canceled: false, filePath });
  const reveal = t.mock.method(f.electron.shell, "showItemInFolder");
  assert.equal(await bridge.invoke("shell.feedback.revealExport", { filePath }), true);
  assert.deepEqual(reveal.mock.calls[0].arguments, [filePath]);

  for (const method of ["throne.listPlugins", "market.plugin.inventory", "shell.openTool", "shell.feedback.captureAndOpen", "shell.overlay.setNotification"]) {
    await assert.rejects(bridge.invoke(method), { code: "FORBIDDEN" });
  }
  await assert.rejects(bridge.invoke("shell.overlay.setQuickFeedback", { open: true }), { code: "FORBIDDEN" });
  await assert.rejects(bridge.invoke("shell.overlay.setQuickFeedback", { open: false, toggle: true }), { code: "FORBIDDEN" });
  await assert.rejects(bridge.feedbackCaptureAndOpen!(), { code: "FORBIDDEN" });
  await assert.rejects(bridge.setPreferences({ feedbackOrb: false }), { code: "FORBIDDEN" });
  assert.equal((await bridge.invoke<ShellOverlayState>("shell.overlay.setQuickFeedback", { open: false })).quickFeedbackOpen, false);
  assert.equal(popup.visible, false);
});

test("feedback file actions follow the active runtime in both the host and quick feedback IPC", async t => {
  const f = await fixture(t, { withQuickFeedbackOverlay: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const runtime = new RuntimeSwitcher({ userDataDir: f.root, hikooHome: f.root, local: f.throne,
    localPreferences: new PreferencesStore(), powerSaveBlocker: false, beforeSwitch() {} });
  t.after(() => runtime.dispose());
  let remote = false;
  t.mock.getter(runtime, "capabilities", () => electronShellCapabilities(remote, false));
  const main = await launchSkyShell({ entry, electron: f.electron, throne: runtime.throne, runtime,
    userDataDir: f.root, staticRootDir: join(f.root, "ui") });
  t.after(() => main.close());
  const host = f.bridge(f.asWindow(main.window));
  await host.invoke("shell.overlay.setQuickFeedback", { open: true, capture: false });
  const popup = f.createdViews.find(view => view.options.webPreferences?.partition === "persist:vortex-overlay-quick-feedback");
  assert.ok(popup);
  const overlay = f.bridge(popup);
  const filePath = join(f.root, "Local feedback.zip");
  const payload = { category: "ux", description: "Feedback file gate fixture.", originPageId: "catalog",
    attachments: [], includeDiagnostics: false, publishPublicIssue: false };
  const pick = t.mock.method(f.electron.dialog, "showOpenDialog");
  const save = t.mock.method(f.electron.dialog, "showSaveDialog", async () => ({ canceled: false, filePath }));
  const reveal = t.mock.method(f.electron.shell, "showItemInFolder");
  assert.deepEqual(await host.invoke("shell.feedback.export", payload), { canceled: false, filePath });

  remote = true;
  for (const bridge of [host, overlay]) {
    await assert.rejects(bridge.invoke("shell.feedback.pickImages"), { code: "NOT_SUPPORTED" });
    await assert.rejects(bridge.invoke("shell.feedback.export", payload), { code: "NOT_SUPPORTED" });
    await assert.rejects(bridge.invoke("shell.feedback.revealExport", { filePath }), { code: "NOT_SUPPORTED" });
  }
  assert.deepEqual([pick.mock.callCount(), save.mock.callCount(), reveal.mock.callCount()], [0, 1, 0]);

  remote = false;
  assert.deepEqual(await overlay.invoke("shell.feedback.pickImages"), { images: [], skipped: [] });
  assert.deepEqual(await overlay.invoke("shell.feedback.export", payload), { canceled: false, filePath });
  assert.equal(await host.invoke("shell.feedback.revealExport", { filePath }), true);
  assert.deepEqual([pick.mock.callCount(), save.mock.callCount(), reveal.mock.callCount()], [1, 2, 1]);
});

test("quick feedback recapture hides the popup and restores it only for a live session", async t => {
  const f = await quickFeedbackFixture(t);
  await f.host.invoke("shell.overlay.setQuickFeedback", { open: true, capture: false });
  const popup = f.popupView();
  const bridge = f.bridge(popup);

  await t.test("restore after capture", async t => {
    const capture = holdCapture(t, f.window.webContents);
    const recapture = bridge.invoke<FeedbackPrefillPayload>("shell.feedback.capture");
    assert.equal(popup.visible, false);
    await capture.started;
    assert.equal(popup.visible, false);
    capture.finish();
    assert.ok((await recapture).capture.shell);
    assert.equal(popup.visible, true);
  });

  await t.test("discard after close during capture", async t => {
    const capture = holdCapture(t, f.window.webContents);
    const recapture = bridge.invoke("shell.feedback.capture");
    await capture.started;
    await f.host.invoke("shell.overlay.setQuickFeedback", { open: false });
    capture.finish();
    assert.equal(await recapture, null);
    assert.equal(popup.visible, false);
  });
  assert.equal(f.window.webContents.sent.some(([, topic]) => topic === "shell.navigate"), false);
});

test("only visible official embedded pages can open one host feedback prefill", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const main = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => main.close());
  const window = f.asWindow(main.window), host = f.bridge(window);
  const hostCapture = t.mock.method(window.webContents, "capturePage");
  const prefillEvents = () => window.webContents.sent.filter(([, topic]) => topic === FEEDBACK_PREFILL_EVENT);
  const feedbackNavigations = () => window.webContents.sent.filter(([, topic]) => topic === "shell.navigate");
  const bounds = { x: 50, y: 60, width: 900, height: 650 };

  const unofficial = await f.mount(main, community, bounds);
  await assert.rejects(unofficial.feedbackCaptureAndOpen!(), { code: "FORBIDDEN" });
  main.views.hide(community);

  const plugins = ["gate", "hand", "library"];
  for (const [index, name] of plugins.entries()) {
    const pluginId = `hikoo.${name}-of-ai`, pageId = `plugin-hikoo-${name}-of-ai`;
    const embedded = await f.mount(main, pluginId, bounds);
    const view = f.createdViews.at(-1)!;
    const capture = t.mock.method(view.webContents, "capturePage");
    main.views.hide(pluginId);
    await assert.rejects(embedded.feedbackCaptureAndOpen!("settings"), { code: "FORBIDDEN" });
    assert.equal(hostCapture.mock.callCount(), index);

    main.views.show(pluginId);
    main.views.setBounds(pluginId, { ...bounds, width: 0 });
    await assert.rejects(embedded.feedbackCaptureAndOpen!(), { code: "FORBIDDEN" });
    main.views.setBounds(pluginId, bounds);
    await host.invoke("shell.setBookmarkPage", { pageId });
    const sameClick = await Promise.all([embedded.feedbackCaptureAndOpen!("settings"), host.feedbackCaptureAndOpen!()]);
    assert.deepEqual(sameClick, [true, false]);
    assert.equal(hostCapture.mock.callCount(), index + 1);
    assert.equal(capture.mock.callCount(), 1);
    assert.equal(prefillEvents().length, index + 1);
    assert.equal(feedbackNavigations().length, index + 1);
    assert.deepEqual(feedbackNavigations().at(-1), [SKY_IPC.EVENT, "shell.navigate", { pageId: "feedback" }]);
    const prefill = prefillEvents().at(-1)?.[2] as FeedbackPrefillPayload;
    assert.equal(prefill.originPageId, pageId);
    assert.equal(prefill.capture.embedded?.viewId, pluginId);
    assert.equal(view.webContents.sent.some(([, topic]) => topic === FEEDBACK_PREFILL_EVENT), false);
    main.views.hide(pluginId);
  }

  const standalone = await launchSkyShell({ entry: { ...entry, mode: "standalone", pluginId: official },
    electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => standalone.close());
  await assert.rejects(f.bridge(f.asWindow(standalone.window)).feedbackCaptureAndOpen!(), { code: "FORBIDDEN" });
  assert.equal(prefillEvents().length, plugins.length);
});

test("preload caches latest shell.visibility event for late subscribers and mirrors spViewHidden dataset", async () => {
  const preload = await readFile(new URL("./preload.cjs", import.meta.url), "utf8");
  const ipcListeners = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  let exposed: ShellHostBridge | undefined;
  const dataset: Record<string, string> = {};
  const sandboxElectron = {
    contextBridge: {
      exposeInMainWorld(name: string, api: ShellHostBridge) {
        if (name === VORTEX_BRIDGE_GLOBAL) exposed = api;
      },
    },
    ipcRenderer: {
      on(channel: string, listener: (event: unknown, ...args: unknown[]) => void) {
        const list = ipcListeners.get(channel) ?? [];
        list.push(listener);
        ipcListeners.set(channel, list);
      },
      removeListener() {},
      invoke: async () => undefined,
    },
  };
  runInNewContext(preload, {
    exports: {},
    module: { exports: {} },
    require: (id: string) => {
      if (id === "electron") return sandboxElectron;
      throw new Error(`Unexpected require: ${id}`);
    },
    process: { argv: [], platform: "darwin" },
    document: { documentElement: { dataset } },
    queueMicrotask,
    console,
  });
  assert.ok(exposed, "expected preload to expose __vortexShell");

  // Main process emits hidden mount visibility BEFORE React mounts/subscribes.
  for (const listener of ipcListeners.get(SKY_IPC.EVENT) ?? []) {
    listener({}, "shell.visibility", { visible: false });
  }
  assert.equal(dataset.spViewHidden, "true", "mirrors hidden state synchronously to dataset");

  // Multiple late subscribers (UiBridgeProvider + useAutoQuotaRefresh) both receive latest visibility.
  const seenA: unknown[] = [];
  const seenB: unknown[] = [];
  const unsubA = exposed.onEvent("shell.visibility", (payload) => seenA.push(payload));
  const unsubB = exposed.onEvent("shell.visibility", (payload) => seenB.push(payload));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(seenA, [{ visible: false }]);
  assert.deepEqual(seenB, [{ visible: false }]);

  // Later show event updates dataset and delivers to live subscribers.
  for (const listener of ipcListeners.get(SKY_IPC.EVENT) ?? []) {
    listener({}, "shell.visibility", { visible: true });
  }
  assert.equal(dataset.spViewHidden, "false");
  assert.deepEqual(seenA, [{ visible: false }, { visible: true }]);
  assert.deepEqual(seenB, [{ visible: false }, { visible: true }]);
  unsubA();
  unsubB();

  for (const listener of ipcListeners.get(SKY_IPC.EVENT) ?? []) {
    listener({}, "shell.sound.cue", { cue: "chime", seq: 1 });
    listener({}, "shell.sound.cue", { cue: "chime", seq: 2 });
  }
  const cues: unknown[] = [];
  exposed.onEvent("shell.sound.cue", payload => cues.push(payload));
  await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
  assert.deepEqual(cues, [{ cue: "chime", seq: 2 }]);
  const lateCues: unknown[] = [];
  exposed.onEvent("shell.sound.cue", payload => lateCues.push(payload));
  await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
  assert.deepEqual(lateCues, []);
});

test("ordinary plugin RPCs skip listPlugins while market/evaluation routes resolve lazily at most once", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const writtenId = "hikoo.as-ai-has-written";
  const handId = "hikoo.hand-of-ai";
  const evalId = "hikoo.evaluation";
  let writtenVersion = "1.0.0";
  const openedTools: string[] = [];
  const delegatedCalls: Array<{ id: string; method: string; marketPage?: string }> = [];
  const preferences = new PreferencesStore({ defaults: { showCommunityExecutablePlugins: true } });

  Object.assign(f.electron, {
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
      showErrorBox: () => {},
    },
  });
  Object.assign(f.throne, {
    getPluginManifest: (id: string) => ({
      id,
      name: id,
      version: id === writtenId ? writtenVersion : "1.0.0",
      ui: { entry: "ui/index.html" },
    }),
    getPluginInventory: async () => ({
      officialKeyConfigured: true,
      officialKeyFingerprint: "fp",
      platformTarget: "any",
      trustedPublishers: [],
      plugins: [],
    }),
    call: async (id: string, method: string, _params: Record<string, unknown>, ctx: RpcCallContext) => {
      delegatedCalls.push({ id, method, marketPage: ctx.marketCaller?.page });
      return { ok: true, id, method };
    },
    reviewMarketPublisher: async () => ({
      token: "tok-1",
      pluginId: "community.demo.channel",
      version: "1.0.0",
      kind: "channel" as const,
      ownerGithub: "demo",
      ownerGithubId: "1",
      archiveSha256: "b".repeat(64),
      nextSpki: "c".repeat(64),
      egressHosts: [],
      build: {
        build_mode: "ci_rebuilt" as const,
        source_repo: "demo/channel",
        source_commit: "a".repeat(40),
        archive_sha256: "b".repeat(64),
      },
    }),
    confirmMarketPublisher: async (_token: string, confirmed: boolean) => ({ trusted: confirmed }),
  });
  const listPluginsSpy = t.mock.method(f.throne, "listPlugins");

  const shell = await launchSkyShell({
    entry,
    electron: f.electron,
    throne: f.throne,
    userDataDir: f.root,
    staticRootDir: join(f.root, "ui"),
    preferences,
    evaluationMode: "enabled",
    openTool: async id => { openedTools.push(id); },
  });
  t.after(() => shell.close());
  const host = f.bridge(f.asWindow(shell.window));
  const written = await f.mount(shell, writtenId);
  const path = await f.mount(shell, official);
  const hand = await f.mount(shell, handId);
  const market = await f.mount(shell, MARKET_PLUGIN_ID);
  const evalPlugin = await f.mount(shell, evalId);

  const countListPlugins = async <T>(fn: () => Promise<T>): Promise<{ result: T; listCalls: number }> => {
    const before = listPluginsSpy.mock.callCount();
    const result = await fn();
    return { result, listCalls: listPluginsSpy.mock.callCount() - before };
  };

  // 1. Ordinary plugin calls must invoke throne.listPlugins 0 times.
  assert.equal((await countListPlugins(() => written.invoke("groups.list"))).listCalls, 0);
  assert.equal((await countListPlugins(() => path.invoke("identities.list"))).listCalls, 0);
  assert.equal((await countListPlugins(() => path.invoke("shell.navigate", { pageId: "cli-workbench" }))).listCalls, 0);
  await host.invoke("shell.setBookmarkPage", { pageId: "written-secretary" });
  assert.equal((await countListPlugins(() => written.invoke("market.plugin.inventory", { expectedType: "channel" }))).listCalls, 0);
  assert.equal((await countListPlugins(() => path.invoke("shell.openTool", { pluginId: "harness" }))).listCalls, 0);
  assert.equal(openedTools.at(-1), "harness");

  // Non-market plugin or hidden market plugin fails fast with FORBIDDEN and 0 listPlugins calls.
  const beforeForbidden = listPluginsSpy.mock.callCount();
  await assert.rejects(written.invoke("throne.plugins.inventory"), { code: "FORBIDDEN" });
  shell.views.hide(MARKET_PLUGIN_ID);
  await assert.rejects(market.invoke("throne.plugins.inventory"), { code: "FORBIDDEN" });
  assert.equal(listPluginsSpy.mock.callCount() - beforeForbidden, 0);
  shell.views.show(MARKET_PLUGIN_ID);

  // 2. Market scoped delegation, market self-call pass-through, and dual-provider openTool each use <= 1 listPlugins call.
  await host.invoke("shell.setBookmarkPage", { pageId: "plugin-hikoo-hand-of-ai" });
  const scoped = await countListPlugins(() => hand.invoke("market.list", { types: ["skill"] }));
  assert.equal(scoped.listCalls, 1);
  assert.deepEqual(delegatedCalls.at(-1), { id: MARKET_PLUGIN_ID, method: "market.list", marketPage: "skill" });

  const selfCall = await countListPlugins(() => market.invoke("market.list", { types: ["skill"] }));
  assert.equal(selfCall.listCalls, 1);
  assert.deepEqual(delegatedCalls.at(-1), { id: MARKET_PLUGIN_ID, method: "market.list", marketPage: undefined });

  // Visible Market opening harness checks both evaluation (openHarness) and market management in one shared listPlugins call.
  const marketOpenHarness = await countListPlugins(() => market.invoke("shell.openTool", { pluginId: "harness" }));
  assert.equal(marketOpenHarness.result, true);
  assert.equal(marketOpenHarness.listCalls, 1);

  // Embedded evaluation plugin resolves evaluation provider once when visible and rejects when hidden with 0 calls.
  const evalOpenHarness = await countListPlugins(() => evalPlugin.invoke("shell.openTool", { pluginId: "harness" }));
  assert.equal(evalOpenHarness.result, true);
  assert.equal(evalOpenHarness.listCalls, 1);
  shell.views.hide(evalId);
  const beforeHiddenEval = listPluginsSpy.mock.callCount();
  await assert.rejects(evalPlugin.invoke("shell.openTool", { pluginId: "harness" }), { code: "FORBIDDEN" });
  assert.equal(listPluginsSpy.mock.callCount() - beforeHiddenEval, 0);

  // Evaluation drawer overlay short-circuits without listPlugins.
  await host.invoke("shell.overlay.setEvaluation", { open: true });
  const evalOverlayView = f.createdViews.find(view => new URL(view.webContents.getURL()).hash === "#overlay=evaluation");
  assert.ok(evalOverlayView);
  const evalOverlay = f.bridge(evalOverlayView);
  const drawerOpenHarness = await countListPlugins(() => evalOverlay.invoke("shell.openTool", { pluginId: "harness" }));
  assert.equal(drawerOpenHarness.result, true);
  assert.equal(drawerOpenHarness.listCalls, 0);

  // market.community.trust resolves market provider once and enforces visibility.
  await host.invoke("shell.setBookmarkPage", { pageId: "written-secretary" });
  const pin = { id: "channels/demo", version: "1.0.0", commit: "a".repeat(40) };
  const trust = await countListPlugins(() => written.invoke<{ trusted: boolean }>("market.community.trust", pin));
  assert.deepEqual(trust.result, { trusted: true });
  assert.equal(trust.listCalls, 1);
  shell.views.hide(writtenId);
  await assert.rejects(written.invoke("market.community.trust", pin), { code: "FORBIDDEN" });
  shell.views.show(writtenId);

  // 3. Stale mountKey preserves exact ordering: host-route FORBIDDEN runs before FAILED_PRECONDITION, both 0 listPlugins.
  writtenVersion = "2.0.0";
  shell.emitEvent("throne.plugin.updated", { pluginId: writtenId });
  const beforeStale = listPluginsSpy.mock.callCount();
  await assert.rejects(written.invoke("throne.plugins.inventory"), { code: "FORBIDDEN" });
  await assert.rejects(written.invoke("groups.list"), { code: "FAILED_PRECONDITION" });
  assert.equal(listPluginsSpy.mock.callCount() - beforeStale, 0);

  // 4. Unauthorized/hidden market.community.trust rejects FORBIDDEN even on malformed pin params (S-6).
  await assert.rejects(hand.invoke("market.community.trust", { bad: true }), { code: "FORBIDDEN" });
});

test("hot-updating a plugin while market provider lookup is in flight rejects the first call with FAILED_PRECONDITION and 0 delegations", async t => {
  const f = await fixture(t, { withEvaluationOverlays: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const handId = "hikoo.hand-of-ai";
  let handVersion = "1.0.0";
  const delegatedCalls: Array<{ id: string; method: string }> = [];
  const baseListPlugins = f.throne.listPlugins;
  const gate = { entered: () => {}, release: () => {} };
  let gateNextList = false;

  Object.assign(f.throne, {
    getPluginManifest: (id: string) => ({
      id,
      name: id,
      version: id === handId ? handVersion : "1.0.0",
      ui: { entry: "ui/index.html" },
    }),
    listPlugins: async () => {
      if (gateNextList) {
        gateNextList = false;
        gate.entered();
        await new Promise<void>(resolve => { gate.release = resolve; });
      }
      return baseListPlugins();
    },
    call: async (id: string, method: string) => {
      delegatedCalls.push({ id, method });
      return { ok: true };
    },
  });

  const shell = await launchSkyShell({
    entry,
    electron: f.electron,
    throne: f.throne,
    userDataDir: f.root,
    staticRootDir: join(f.root, "ui"),
  });
  t.after(() => shell.close());
  const host = f.bridge(f.asWindow(shell.window));
  const hand = await f.mount(shell, handId);
  await host.invoke("shell.setBookmarkPage", { pageId: "plugin-hikoo-hand-of-ai" });

  // Pause listPlugins during the first market.list call, hot-update Hand v1 -> v2, then resume.
  const entered = new Promise<void>(resolve => { gate.entered = resolve; });
  gateNextList = true;
  const firstCall = hand.invoke("market.list", { types: ["skill"] });
  await entered;
  handVersion = "2.0.0";
  shell.emitEvent("throne.plugin.updated", { pluginId: handId });
  gate.release();

  await assert.rejects(firstCall, { code: "FAILED_PRECONDITION" });
  assert.deepEqual(delegatedCalls, []);
});

test("shell registers workbench windows on terminal.list/terminal.open/locations.openTerminal and delivers terminal.state", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  Object.assign(f.throne, {
    call: async (_id: string, method: string) => {
      if (method === "terminal.list") return { sessions: [] };
      if (method === "terminal.open") return { session: { terminalId: "t-open", meta: { workbench: true } } };
      if (method === "locations.openTerminal") return { opened: true, mode: "embedded", terminalId: "t-loc" };
      return { ok: true };
    },
  });
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const hostWin = f.asWindow(shell.window);
  const host = f.bridge(hostWin);
  const writtenId = "hikoo.as-ai-has-written";
  const writtenView = await f.mount(shell, writtenId);
  const writtenFakeView = hostWin.contentView.children.at(-1);
  assert.ok(writtenFakeView);
  const pathView = await f.mount(shell, official);
  const pathFakeView = hostWin.contentView.children.at(-1);
  assert.ok(pathFakeView);

  // Register host via direct terminal.list(scope=workbench), written via terminal.open(surface=workbench),
  // and path via locations.openTerminal(surface=workbench).
  await host.invoke("terminal.list", { scope: "workbench" });
  await writtenView.invoke("terminal.open", { surface: "workbench", cwd: "/tmp" });
  await pathView.invoke("locations.openTerminal", { surface: "workbench", harness: "codex", cwd: "/tmp" });

  const statePayload = { terminalId: "t-open", activity: "awaiting-input", workbench: true };
  shell.emitEvent("terminal.state", statePayload);

  assert.ok(
    hostWin.webContents.sent.some(([ch, topic, p]) => ch === SKY_IPC.EVENT && topic === "terminal.state" && (p as { terminalId?: string })?.terminalId === "t-open"),
    "host mainWindow must receive workbench terminal.state after direct terminal.list(scope=workbench)",
  );
  assert.ok(
    writtenFakeView.webContents.sent.some(([ch, topic, p]) => ch === SKY_IPC.EVENT && topic === "terminal.state" && (p as { terminalId?: string })?.terminalId === "t-open"),
    "embedded workbench view must receive terminal.state after terminal.open(surface=workbench)",
  );
  assert.ok(
    pathFakeView.webContents.sent.some(([ch, topic, p]) => ch === SKY_IPC.EVENT && topic === "terminal.state" && (p as { terminalId?: string })?.terminalId === "t-open"),
    "embedded view must receive terminal.state after locations.openTerminal(surface=workbench)",
  );
});
