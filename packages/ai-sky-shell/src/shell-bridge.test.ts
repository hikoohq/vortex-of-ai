import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import type * as Electron from "electron";
import type { PluginInventory } from "@hikoo-core/ai-throne-runtime";
import {
  CHANNEL_PROVIDER_CAPABILITY, FEEDBACK_PREFILL_EVENT, MARKET_PLUGIN_ID, VORTEX_BRIDGE_GLOBAL,
  type EmbeddedViewBounds, type FeedbackPrefillPayload, type FeedbackSubmitSuccess, type RpcCallContext,
  type ShellHostBridge,
} from "@hikoo-core/ai-law-contracts";
import { SKY_IPC } from "./channels.js";
import { launchSkyDesktop } from "./desktop.js";
import { FeedbackService } from "./feedback-service.js";
import { MACOS_PRIVACY_PANE_URLS, type MacosPermissionsOpenResult, type MacosPermissionsStatus } from "./macos-permissions.js";
import { pluginPage, type SkyThrone } from "./plugin-page.js";
import { PreferencesStore } from "./preferences.js";
import {
  FEEDBACK_HANDOFF_EVENT, QUICK_FEEDBACK_OPEN_EVENT, type QuickFeedbackHandoffEnvelope, type QuickFeedbackOverlaySession,
} from "./quick-feedback-contract.js";
import { launchSkyShell } from "./shell.js";

const entry = { mode: "main", appId: "hikoo.test", title: "Hikoo test", entryUrl: "vortex://app/" } as const;
const official = "hikoo.path-of-ai";
const community = "example.community";

function setEnv(t: TestContext, key: string, value?: string) {
  const before = process.env[key];
  const set = (next?: string) => { if (next === undefined) delete process.env[key]; else process.env[key] = next; };
  set(value);
  t.after(() => set(before));
}

async function fixture(t: TestContext, {
  withEvaluationOverlays = false, withQuickFeedback = false, failQuickFeedbackLoad = false,
} = {}) {
  const temp = await mkdtemp(join(tmpdir(), "hikoo-shell-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(join(root, "ui"));
  await writeFile(join(root, "ui", "index.html"), "");
  if (withEvaluationOverlays || withQuickFeedback) {
    await Promise.all([
      writeFile(join(root, "ui", "notification-center.html"), ""),
      writeFile(join(root, "ui", "terminal-drawer.html"), ""),
    ]);
  }
  if (withQuickFeedback) {
    await Promise.all(["quick-feedback.html", "quick-feedback.js", "quick-feedback.css"]
      .map(file => writeFile(join(root, "ui", file), "")));
  }
  const preload = await readFile(new URL("./preload.cjs", import.meta.url), "utf8");
  const protocol = { handle() {}, registerSchemesAsPrivileged() {} };
  const session = { protocol, on() {}, off() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  let nextId = 0;
  class Contents extends EventEmitter {
    readonly id = ++nextId;
    readonly mainFrame = { url: "" };
    readonly session = session;
    readonly sent: unknown[][] = [];
    readonly edits: string[] = [];
    async loadURL(url: string) {
      this.mainFrame.url = url;
      if (failQuickFeedbackLoad && url.endsWith("/quick-feedback.html")) throw new Error("Quick feedback failed to load");
    }
    getURL() { return this.mainFrame.url; }
    send(...args: unknown[]) { this.sent.push(args); }
    setWindowOpenHandler() {}
    copy() { this.edits.push("copy"); }
    paste() { this.edits.push("paste"); }
    focus() {}
    async capturePage() { return { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" }; }
    isDestroyed() { return false; }
    close() { this.emit("destroyed"); }
  }
  const createdViews: ContentsView[] = [];
  class ContentsView {
    readonly webContents = new Contents();
    bounds: EmbeddedViewBounds = { x: 0, y: 0, width: 0, height: 0 };
    visible = true;
    constructor(readonly options: Electron.WebContentsViewConstructorOptions) { createdViews.push(this); }
    setBackgroundColor() {}
    setBounds(bounds: EmbeddedViewBounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    setVisible(visible: boolean) { this.visible = visible; }
  }
  class Window extends EventEmitter {
    readonly webContents = new Contents();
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
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) { super(); }
    async loadURL(url: string) { await this.webContents.loadURL(url); }
    getContentBounds() { return { x: 0, y: 0, width: 1380, height: 880 }; }
    isDestroyed() { return false; }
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
    app, BrowserWindow: Window, WebContentsView: ContentsView, protocol, session: { defaultSession: session },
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
    shell: { async openExternal(url: string) { openedUrls.push(url); } },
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

test("official plugin navigation forwards valid fields and rejects invalid ones before dispatch", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const shell = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root });
  t.after(() => shell.close());
  const plugin = await f.mount(shell, official);
  const host = f.asWindow(shell.window);
  const pageId = "cli-workbench";
  const valid = { pageId, returnPageId: "written-chat", selectedHarnessId: "codex-cli", cwd: "/" + "a".repeat(1023) };
  assert.equal(await plugin.invoke("shell.navigate", valid), true);
  assert.deepEqual(host.webContents.sent.at(-1), [SKY_IPC.EVENT, "shell.navigate", valid]);
  for (const invalid of [
    { returnPageId: "harness" }, { returnPageId: "written-chat\n" }, { returnPageId: "a".repeat(129) },
    { selectedHarnessId: "invalid/id" }, { selectedHarnessId: "codex\n" }, { selectedHarnessId: "a".repeat(129) },
    { cwd: " " }, { cwd: 123 }, { cwd: valid.cwd + "a" }, { cwd: "/tmp/a\u2028b" }, { cwd: "/tmp/a\x00b" },
  ]) {
    await assert.rejects(plugin.invoke("shell.navigate", { pageId, ...invalid }), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(host.webContents.sent, [[SKY_IPC.EVENT, "shell.navigate", valid]]);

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

test("feedbackCaptureAndOpen captures without spawning any floating orb WebContentsView", async t => {
  const f = await fixture(t);
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const staticRootDir = join(f.root, "ui");
  const main = await launchSkyShell({ entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir });
  t.after(() => main.close());
  const mainWindow = f.asWindow(main.window);
  mainWindow.emit("ready-to-show");
  const host = f.bridge(mainWindow);

  // Floating orb overlay view and drag IPC must no longer exist.
  assert.equal(mainWindow.contentView.children.length, 0);
  assert.equal(Object.hasOwn(host, "feedbackOrbDrag"), false);
  assert.equal(typeof host.feedbackCaptureAndOpen, "function");
  assert.deepEqual(await host.invoke("shell.overlay.quickFeedbackState"), { available: false, open: false, session: null });

  // Track active bookmark via shell.setBookmarkPage and trigger 0-arg capture.
  assert.equal(await host.invoke("shell.setBookmarkPage", { pageId: "cli-workbench" }), true);
  assert.equal(await host.feedbackCaptureAndOpen!(), true);
  const navEvent = mainWindow.webContents.sent.find(([, topic]) => topic === "shell.navigate");
  const prefillEvent = mainWindow.webContents.sent.find(([, topic]) => topic === FEEDBACK_PREFILL_EVENT);
  assert.deepEqual(navEvent, [SKY_IPC.EVENT, "shell.navigate", { pageId: "feedback" }]);
  assert.ok(prefillEvent);
  const prefill = prefillEvent[2] as FeedbackPrefillPayload;
  assert.equal(prefill.originPageId, "cli-workbench");
  assert.equal(prefill.capture.originPageId, "cli-workbench");
  assert.ok(prefill.capture.shell?.dataUrl.startsWith("data:image/png;base64,"));

  // Explicit origin override also works and syncHostContext updates origin cleanly.
  mainWindow.webContents.sent.length = 0;
  assert.equal(await host.invoke("shell.syncHostContext", { activePageId: "written-chat", dialogOpen: false }), true);
  assert.equal(await host.feedbackCaptureAndOpen!("settings"), true);
  const overridePrefill = mainWindow.webContents.sent.find(([, topic]) => topic === FEEDBACK_PREFILL_EVENT)?.[2] as FeedbackPrefillPayload;
  assert.equal(overridePrefill?.originPageId, "settings");
});

test("quick feedback yields to the DOM fallback if any packaged asset is missing", async t => {
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  for (const file of ["quick-feedback.html", "quick-feedback.js", "quick-feedback.css"]) {
    await t.test(file, async t => {
      const f = await fixture(t, { withQuickFeedback: true });
      const staticRootDir = join(f.root, "ui");
      await rm(join(staticRootDir, file));
      const main = await launchSkyShell({ entry, electron: f.electron, userDataDir: f.root, staticRootDir });
      t.after(() => main.close());
      const host = f.bridge(f.asWindow(main.window));
      const state = await host.invoke<{ available: boolean; quickFeedbackAvailable: boolean }>("shell.overlay.state");
      assert.equal(state.available, true);
      assert.equal(state.quickFeedbackAvailable, false);
      const open = await host.invoke<{ quickFeedbackOpen: boolean }>("shell.overlay.setQuickFeedback", { open: true });
      assert.equal(open.quickFeedbackOpen, false);
      assert.equal(f.createdViews.some(view => view.webContents.getURL().endsWith("/quick-feedback.html")), false);
      assert.deepEqual(await host.invoke("shell.overlay.quickFeedbackState"), { available: false, open: false, session: null });
    });
  }
});

test("quick feedback captures the host and visible plugin before opening and restores the hidden view after recapture", async t => {
  const f = await fixture(t, { withQuickFeedback: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const main = await launchSkyShell({
    entry, electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
  });
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  const host = f.bridge(window);
  const embeddedBounds = { x: 30, y: 55, width: 500, height: 410 };
  await f.mount(main, official, embeddedBounds);
  await host.invoke("shell.overlay.setNotification", { open: true });
  const overlay = (name: string) => f.createdViews.find(view => view.webContents.getURL().endsWith(`/${name}.html`));
  let signalCaptureStarted!: () => void;
  let finishCapture!: () => void;
  const captureStarted = new Promise<void>(resolve => { signalCaptureStarted = resolve; });
  const finishFirst = new Promise<void>(resolve => { finishCapture = resolve; });
  t.after(finishCapture);
  const observations: Array<{ quick: boolean; notification: boolean }> = [];
  const captureImage = window.webContents.capturePage.bind(window.webContents);
  t.mock.method(window.webContents, "capturePage", async () => {
    observations.push({
      quick: overlay("quick-feedback")?.visible ?? false,
      notification: overlay("notification-center")?.visible ?? false,
    });
    if (observations.length === 1) {
      signalCaptureStarted();
      await finishFirst;
      return captureImage();
    }
    throw new Error("host capture failed");
  });

  const opening = host.invoke<{ quickFeedbackOpen: boolean }>("shell.overlay.setQuickFeedback", {
    toggle: true, originPageId: "written-chat",
  });
  await captureStarted;
  assert.equal(overlay("quick-feedback"), undefined);
  assert.equal(await host.invoke("shell.feedback.capture"), null);
  finishCapture();
  assert.equal((await opening).quickFeedbackOpen, true);
  const quickView = overlay("quick-feedback");
  assert.ok(quickView?.visible);
  const quick = f.bridge(quickView);
  const state = await quick.invoke<{ open: boolean; session: QuickFeedbackOverlaySession }>("shell.overlay.quickFeedbackState");
  assert.equal(state.open, true);
  assert.equal(state.session.seq, 1);
  assert.equal(state.session.originPageId, "written-chat");
  assert.equal(state.session.capture?.embedded?.viewId, official);
  assert.deepEqual(state.session.capture?.embedded?.bounds, embeddedBounds);
  assert.ok(quickView.webContents.sent.some(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT));
  assert.equal(window.webContents.sent.some(([, topic]) => topic === QUICK_FEEDBACK_OPEN_EVENT), false);

  const recapture = quick.invoke<FeedbackPrefillPayload>("shell.feedback.capture", { originPageId: "written-chat" });
  assert.equal(quickView.visible, false);
  assert.equal((await quick.invoke<{ open: boolean }>("shell.overlay.quickFeedbackState")).open, true);
  const snapshot = await recapture;
  assert.equal(snapshot.capture.degraded, true);
  assert.equal(snapshot.capture.shell, null);
  assert.equal(snapshot.capture.embedded?.viewId, official);
  assert.deepEqual(observations, [{ quick: false, notification: false }, { quick: false, notification: false }]);
  assert.equal(quickView.visible, true);
  assert.equal(window.webContents.sent.some(([, topic]) => topic === "shell.navigate"), false);
});

test("the host can recover the capture after a first load failure but not after a loaded quick feedback renderer exits", async t => {
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  for (const failQuickFeedbackLoad of [true, false]) {
    await t.test(failQuickFeedbackLoad ? "first load failure" : "loaded renderer exits", async t => {
      const f = await fixture(t, { withQuickFeedback: true, failQuickFeedbackLoad });
      const main = await launchSkyShell({
        entry, electron: f.electron, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
      });
      t.after(() => main.close());
      const window = f.asWindow(main.window);
      const host = f.bridge(window);
      const state = () => host.invoke<{ available: boolean; open: boolean; session: QuickFeedbackOverlaySession | null }>(
        "shell.overlay.quickFeedbackState",
      );
      await host.invoke("shell.overlay.setQuickFeedback", { open: true, originPageId: "settings" });
      if (!failQuickFeedbackLoad) {
        const before = await state();
        assert.equal(before.open, true);
        assert.ok(before.session?.capture?.shell);
        const quickView = f.createdViews.find(view => view.webContents.getURL().endsWith("/quick-feedback.html"));
        assert.ok(quickView?.visible);
        quickView.webContents.emit("render-process-gone");
      }
      const after = await state();
      assert.equal(after.available, false);
      assert.equal(after.open, false);
      if (failQuickFeedbackLoad) {
        assert.equal(after.session?.originPageId, "settings");
        assert.ok(after.session?.capture?.shell);
      } else {
        assert.equal(after.session, null);
      }
      const lastState = window.webContents.sent.filter(([, topic]) => topic === "shell.overlay.state").at(-1);
      assert.equal((lastState?.[2] as { quickFeedbackAvailable: boolean } | undefined)?.quickFeedbackAvailable, false);
    });
  }
});

test("quick feedback can read preferences, submit without diagnostics and control only its own height and close", async t => {
  const f = await fixture(t, { withQuickFeedback: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const core = t.mock.method(f.throne, "call", async () => ({ items: [] }));
  const receipt: FeedbackSubmitSuccess = {
    ok: true, id: "feedback-1", ticket_no: "FB-1", status: "open", attachments_count: 0,
    created_at: "2026-12-14T15:00:00.000Z",
  };
  const submit = t.mock.method(FeedbackService.prototype, "submitFeedback", async (_input: unknown) => receipt);
  const main = await launchSkyShell({
    entry, electron: f.electron, throne: f.throne, hikooHome: f.root,
    userDataDir: f.root, staticRootDir: join(f.root, "ui"),
  });
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  const host = f.bridge(window);
  await host.invoke("shell.overlay.setTerminal", { open: true });
  await host.invoke("shell.overlay.setNotification", { open: true });
  const terminal = f.createdViews.find(view => view.webContents.getURL().endsWith("/terminal-drawer.html"));
  const notification = f.createdViews.find(view => view.webContents.getURL().endsWith("/notification-center.html"));
  assert.ok(terminal?.visible && notification?.visible);
  const terminalBounds = terminal.bounds;
  const notificationBounds = notification.bounds;
  await host.invoke("shell.overlay.setQuickFeedback", { open: true, capture: false });
  const quickView = f.createdViews.find(view => view.webContents.getURL().endsWith("/quick-feedback.html"));
  assert.ok(quickView?.visible);
  const quick = f.bridge(quickView);
  assert.equal(host.homeDir, homedir());
  assert.equal(host.hikooHome, f.root);
  assert.equal(Object.hasOwn(quick, "homeDir"), false);
  assert.equal(Object.hasOwn(quick, "hikooHome"), false);

  for (const [method, params] of [
    ["throne.call", { pluginId: "vortex.core", method: "notifications.list", params: {} }],
    ["workspace.services.logs", { serviceId: "demo" }],
    ["notifications.list", {}],
    ["shell.navigate", { pageId: "settings" }],
    ["preview.capture", {}],
    ["shell.overlay.state", {}],
    ["shell.overlay.setNotification", { open: true }],
    ["shell.overlay.setTerminal", { open: false }],
    ["shell.overlay.dragTerminal", { action: "start", screenY: 0 }],
    ["shell.overlay.setQuickFeedback", { open: true }],
    ["shell.overlay.setQuickFeedback", { toggle: true }],
    ["shell.overlay.setQuickFeedback", { open: false, toggle: true }],
  ] as const) {
    await assert.rejects(quick.invoke(method, params), { code: "FORBIDDEN" }, method);
  }
  assert.equal(core.mock.callCount(), 0);
  assert.equal(window.webContents.sent.some(([, topic]) => topic === "shell.navigate"), false);
  assert.equal(quickView.visible, true);

  const prefs = await host.getPreferences();
  assert.deepEqual(await quick.getPreferences(), prefs);
  await assert.rejects(quick.setPreferences({ feedbackOrb: false }), { code: "FORBIDDEN" });
  await assert.rejects(quick.chooseDirectory(), { code: "FORBIDDEN" });
  await assert.rejects(quick.chooseDirectoryTarget!(), { code: "FORBIDDEN" });
  await assert.rejects(quick.chooseFile(), { code: "FORBIDDEN" });
  await assert.rejects(quick.capturePage!(), { code: "FORBIDDEN" });
  await assert.rejects(quick.views!.capture(official), { code: "FORBIDDEN" });
  await assert.rejects(quick.setViewKeepAlive!(true), { code: "FORBIDDEN" });
  assert.deepEqual(await host.getPreferences(), prefs);

  const input = { category: "bug", description: "设置保存后原页面没有返回确认状态", attachments: [], includeDiagnostics: true };
  assert.deepEqual(await quick.invoke("shell.feedback.submit", input), receipt);
  assert.deepEqual(submit.mock.calls[0]?.arguments[0], { ...input, includeDiagnostics: false });
  assert.deepEqual(await host.invoke("shell.feedback.submit", input), receipt);
  assert.deepEqual(submit.mock.calls[1]?.arguments[0], input);

  const quickBounds = quickView.bounds;
  assert.equal(await quick.invoke("shell.overlay.syncLayout", {
    quickFeedbackHeight: 278,
    quickFeedbackAnchor: { left: 700, top: 450, right: 750, bottom: 500 },
    stageBounds: { x: 100, y: 300, width: 600, height: 350 },
    notificationAnchor: { right: 300, bottom: 500 },
    terminalRatio: 0.6,
  }), true);
  assert.equal(quickView.bounds.height, 300);
  assert.equal(quickView.bounds.x, quickBounds.x);
  assert.deepEqual(terminal.bounds, terminalBounds);
  assert.equal((await quick.invoke<{ quickFeedbackOpen: boolean }>("shell.overlay.setQuickFeedback", { open: false })).quickFeedbackOpen, false);
  assert.equal(quickView.visible, false);
  await host.invoke("shell.overlay.setNotification", { open: true });
  assert.equal(notification.visible, true);
  assert.deepEqual(notification.bounds, notificationBounds);
});

test("quick feedback limits renderer permissions and exposes a one-shot draft handoff to the main host", async t => {
  const f = await fixture(t, { withQuickFeedback: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  setEnv(t, "HIKOO_FEEDBACK_ENDPOINT", "offline");
  const options = { electron: f.electron, throne: f.throne, userDataDir: f.root, staticRootDir: join(f.root, "ui") };
  const main = await launchSkyShell({ ...options, entry });
  t.after(() => main.close());
  const window = f.asWindow(main.window);
  const host = f.bridge(window);
  const plugin = await f.mount(main, official);
  const standalone = await launchSkyShell({ ...options, entry: { ...entry, mode: "standalone", pluginId: community } });
  t.after(() => standalone.close());
  const standaloneBridge = f.bridge(f.asWindow(standalone.window));
  await host.invoke("shell.overlay.setNotification", { open: true });
  const notificationView = f.createdViews.find(view => view.webContents.getURL().endsWith("/notification-center.html"));
  assert.ok(notificationView);
  const notification = f.bridge(notificationView);
  await host.invoke("shell.overlay.setQuickFeedback", { open: true, capture: false, originPageId: "settings" });
  const quickView = f.createdViews.find(view => view.webContents.getURL().endsWith("/quick-feedback.html"));
  assert.ok(quickView);
  const quick = f.bridge(quickView);

  const feedbackMethods = ["status", "submit", "capture", "expandToFull"];
  const hostOnlyMethods = ["diagnostics", "export", "revealExport", "pickImages", "captureAndOpen", "consumeHandoff"];
  for (const sender of [plugin, notification, standaloneBridge]) {
    for (const method of [...feedbackMethods, ...hostOnlyMethods]) {
      await assert.rejects(sender.invoke(`shell.feedback.${method}`), { code: "FORBIDDEN" });
    }
    await assert.rejects(sender.invoke("shell.overlay.quickFeedbackState"), { code: "FORBIDDEN" });
  }
  for (const method of hostOnlyMethods) {
    await assert.rejects(quick.invoke(`shell.feedback.${method}`), { code: "FORBIDDEN" });
  }
  assert.deepEqual(await quick.invoke("shell.feedback.status"), { configured: false, mode: "offline-only" });
  assert.equal((await quick.invoke<{ code: string }>("shell.feedback.submit")).code, "ENDPOINT_UNCONFIGURED");
  assert.deepEqual(await quick.invoke("shell.overlay.quickFeedbackState"), {
    available: true, open: true, session: { seq: 1, originPageId: "settings", capture: null },
  });
  await quick.openExternal("https://github.com/hikoohq/hikoo/issues/42");
  assert.deepEqual(f.openedUrls, ["https://github.com/hikoohq/hikoo/issues/42"]);

  const draft = {
    category: "ux", description: "表单卡住", originPageId: "settings", lastOriginPageId: "written-chat",
    attachments: [], publishPublicIssue: true, screenshotRemoved: true,
  };
  assert.equal(await quick.invoke("shell.feedback.expandToFull", { draft }), true);
  const events = window.webContents.sent.filter(([, topic]) => topic === "shell.navigate" || topic === FEEDBACK_HANDOFF_EVENT);
  assert.deepEqual(events, [
    [SKY_IPC.EVENT, "shell.navigate", { pageId: "feedback" }],
    [SKY_IPC.EVENT, FEEDBACK_HANDOFF_EVENT, { seq: 1, draft }],
  ]);
  assert.equal(quickView.visible, false);
  assert.deepEqual(await host.invoke("shell.overlay.quickFeedbackState"), { available: true, open: false, session: null });
  assert.equal(await host.invoke("shell.feedback.consumeHandoff", { seq: 2 }), null);
  assert.deepEqual(await host.invoke("shell.feedback.consumeHandoff", { seq: 1 }), { seq: 1, draft });
  assert.equal(await host.invoke("shell.feedback.consumeHandoff"), null);
  await host.invoke("shell.feedback.expandToFull", { draft });
  assert.deepEqual(await host.invoke<QuickFeedbackHandoffEnvelope>("shell.feedback.consumeHandoff"), { seq: 2, draft });
  assert.equal(await host.invoke("shell.feedback.consumeHandoff", { seq: 2 }), null);
});

test("quick feedback closes on navigation and disabling the rail and cannot open on the feedback page", async t => {
  const f = await fixture(t, { withQuickFeedback: true });
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", "1");
  const main = await launchSkyShell({
    entry, electron: f.electron, userDataDir: f.root, staticRootDir: join(f.root, "ui"),
  });
  t.after(() => main.close());
  const host = f.bridge(f.asWindow(main.window));
  const open = () => host.invoke<{ quickFeedbackOpen: boolean }>("shell.overlay.setQuickFeedback", { open: true, capture: false });
  const isOpen = async () => (await host.invoke<{ open: boolean }>("shell.overlay.quickFeedbackState")).open;
  assert.equal((await open()).quickFeedbackOpen, true);
  await host.invoke("shell.setBookmarkPage", { pageId: "settings" });
  assert.equal(await isOpen(), false);
  assert.equal((await open()).quickFeedbackOpen, true);
  await host.invoke("shell.navigate", { pageId: "feedback" });
  assert.equal(await isOpen(), false);
  await host.invoke("shell.setBookmarkPage", { pageId: "feedback" });
  assert.equal((await open()).quickFeedbackOpen, false);
  await host.invoke("shell.setBookmarkPage", { pageId: "catalog" });
  assert.equal((await open()).quickFeedbackOpen, true);
  await host.setPreferences({ feedbackOrb: false });
  assert.equal(await isOpen(), false);
  assert.equal((await open()).quickFeedbackOpen, false);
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
});
