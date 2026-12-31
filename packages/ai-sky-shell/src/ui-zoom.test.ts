import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BrowserWindow, WebContentsView } from "electron";
import {
  DEFAULT_UI_PREFERENCES,
  sanitizeUiPreferences,
  sanitizeUiZoom,
  stepUiZoom,
  uiPreferencesEqual,
  UI_ZOOM_LEVELS,
} from "@hikoo-core/ai-law-contracts";
import { computeNotificationBounds, computeTerminalDrawerBounds, ShellOverlayViewsController } from "./overlay-views.js";
import { PreferencesStore } from "./preferences.js";
import type { StaticProtocolRegistry } from "./protocol.js";
import { EmbeddedViewManager } from "./views.js";
import { installZoomApplicationMenu, scaleAnchorToDip, scaleBoundsToDip } from "./zoom.js";

test("uiZoom preference whitelists presets, falls back to 100% and steps within bounds", () => {
  assert.deepEqual([...UI_ZOOM_LEVELS], [0.85, 0.9, 1, 1.1, 1.25, 1.5]);
  assert.equal(DEFAULT_UI_PREFERENCES.uiZoom, 1);
  assert.equal(sanitizeUiPreferences(undefined).uiZoom, 1);
  assert.equal(sanitizeUiPreferences({}).uiZoom, 1);
  for (const level of UI_ZOOM_LEVELS) assert.equal(sanitizeUiPreferences({ uiZoom: level }).uiZoom, level);
  for (const invalid of [0, 0.5, 1.2, 2, NaN, Infinity, "1.25", null]) {
    assert.equal(sanitizeUiPreferences({ uiZoom: invalid }).uiZoom, 1);
    assert.equal(sanitizeUiZoom(invalid), 1);
    assert.equal(sanitizeUiZoom(invalid, 1.25), 1.25);
  }
  assert.equal(stepUiZoom(1, "in"), 1.1);
  assert.equal(stepUiZoom(1, "out"), 0.9);
  assert.equal(stepUiZoom(0.85, "out"), 0.85);
  assert.equal(stepUiZoom(1.5, "in"), 1.5);
  assert.equal(stepUiZoom(1.25, "reset"), 1);
  assert.equal(stepUiZoom("bad", "in"), 1.1);
  assert.equal(stepUiZoom("bad", "reset"), 1);
  assert.equal(uiPreferencesEqual(DEFAULT_UI_PREFERENCES, { ...DEFAULT_UI_PREFERENCES, uiZoom: 1.25 }), false);
  assert.equal(uiPreferencesEqual(DEFAULT_UI_PREFERENCES, { ...DEFAULT_UI_PREFERENCES, uiZoom: 1 }), true);
});

test("uiZoom persists across restarts and legacy or corrupt files fall back to 100%", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ui-zoom-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "ui-preferences.json");
  const store = new PreferencesStore({ filePath });
  await store.load();
  await store.update({ uiZoom: 1.25 });
  assert.equal((await new PreferencesStore({ filePath }).load()).uiZoom, 1.25);
  await writeFile(filePath, JSON.stringify({ theme: "night", density: "compact" }));
  assert.equal((await new PreferencesStore({ filePath }).load()).uiZoom, 1);
  await writeFile(filePath, JSON.stringify({ uiZoom: 9 }));
  assert.equal((await new PreferencesStore({ filePath }).load()).uiZoom, 1);
});

test("bounds and anchor convert from CSS pixels to DIP at the unified boundary", () => {
  const css = { x: 8, y: 16, width: 400, height: 300 };
  assert.deepEqual(scaleBoundsToDip(css, 1), css);
  assert.deepEqual(scaleBoundsToDip(css, 1.25), { x: 10, y: 20, width: 500, height: 375 });
  assert.deepEqual(scaleBoundsToDip(css, 0.85), { x: 7, y: 14, width: 340, height: 255 });
  assert.deepEqual(scaleBoundsToDip({ x: 20, y: 40, width: 200, height: 100 }, 0.85), { x: 17, y: 34, width: 170, height: 85 });
  assert.deepEqual(scaleBoundsToDip(css, 150), css, "invalid zoom falls back to 100%");
  assert.deepEqual(scaleAnchorToDip({ right: 40, bottom: 20 }, 1.25), { right: 50, bottom: 25 });
});

test("application menu replaces Electron default zoom roles with uiZoom steps", () => {
  let template: Electron.MenuItemConstructorOptions[] = [];
  const updates: unknown[] = [];
  const prefs = {
    get: () => ({ ...DEFAULT_UI_PREFERENCES, uiZoom: 1.25 }),
    update: async (patch: unknown) => { updates.push(patch); return { ...DEFAULT_UI_PREFERENCES, uiZoom: 1.25 }; },
  };
  const electronLike = {
    app: { name: "Hikoo" },
    Menu: {
      buildFromTemplate: (next: Electron.MenuItemConstructorOptions[]) => ({ template: next }),
      setApplicationMenu: (menu: { template: Electron.MenuItemConstructorOptions[] }) => { template = menu.template; },
    },
  } as unknown as typeof Electron;
  installZoomApplicationMenu(electronLike, prefs as never);
  const view = template.find(item => item.label === "View" || item.label === "视图");
  assert.ok(view && Array.isArray(view.submenu), "View menu must be explicit");
  const items = view.submenu as Electron.MenuItemConstructorOptions[];
  assert.deepEqual(items.filter(item => item.role && /zoom/i.test(item.role)), []);
  assert.ok(template.some(item => item.role === "fileMenu"), "fileMenu (Cmd+W / Ctrl+Q) must stay");
  assert.ok(template.some(item => item.role === "windowMenu"), "windowMenu must stay on every platform");
  const zoomItems = items.filter(item => typeof item.click === "function");
  assert.equal(zoomItems.length, 3);
  for (const item of zoomItems) {
    // Cocoa ignores registerAccelerator, so any chord here would steal Cmd+=/-/0 from .xterm.
    assert.equal(item.accelerator, undefined);
    assert.equal(item.registerAccelerator, undefined);
  }
  for (const item of zoomItems) (item.click as () => void)();
  assert.deepEqual(updates, [{ uiZoom: 1.5 }, { uiZoom: 1.1 }, { uiZoom: 1 }]);
});

function fakeHostWindow() {
  const children: unknown[] = [];
  const win = Object.assign(new EventEmitter(), {
    contentView: {
      children,
      addChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
        children.push(view);
      },
      removeChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
    webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, focus() {}, getZoomFactor: () => 1 }),
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
  });
  return win as unknown as BrowserWindow;
}

let nextWcId = 700;
function createFakeViewClass() {
  const created: FakeView[] = [];
  class FakeView {
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    visible = false;
    zoom = 1;
    url = "";
    webContents: EventEmitter & {
      id: number;
      isDestroyed: () => boolean;
      getURL: () => string;
      loadURL: (url: string) => Promise<void>;
      send: () => void;
      setBackgroundThrottling: () => void;
      focus: () => void;
      close: () => void;
      setWindowOpenHandler: () => void;
      setZoomFactor: (factor: number) => void;
      getZoomFactor: () => number;
    };
    constructor() {
      const view = this;
      const wc = Object.assign(new EventEmitter(), {
        id: ++nextWcId,
        session: { protocol: {} },
        isDestroyed: () => false,
        getURL: () => view.url,
        loadURL: async (url: string) => {
          view.url = url;
          wc.emit("did-finish-load");
        },
        send: () => {},
        setBackgroundThrottling: () => {},
        focus: () => {},
        close: () => {},
        setWindowOpenHandler: () => {},
        capturePage: async () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" }),
        setZoomFactor: (factor: number) => { view.zoom = factor; },
        getZoomFactor: () => view.zoom,
      });
      this.webContents = wc;
      created.push(this);
    }
    setBackgroundColor() {}
    setVisible(value: boolean) { this.visible = value; }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) { this.bounds = { ...bounds }; }
  }
  return { FakeView, created };
}

test("embedded views mount and re-bounds at the global zoom, including views created after a zoom change", async () => {
  const win = fakeHostWindow();
  const { FakeView, created } = createFakeViewClass();
  const factoryZooms: number[] = [];
  const manager = new EmbeddedViewManager({
    window: win,
    preloadPath: "",
    zoomFactor: 1.25,
    createView: (options) => {
      factoryZooms.push(options.zoomFactor);
      return new FakeView() as unknown as WebContentsView;
    },
  });

  const mounting = manager.mount({ id: "view-a", url: "https://example.test/a", bounds: { x: 80, y: 40, width: 800, height: 600 }, visible: true });
  await mounting;
  const first = created[0]!;
  assert.equal(first.zoom, 1.25);
  assert.deepEqual(first.bounds, { x: 100, y: 50, width: 1000, height: 750 });
  assert.deepEqual(manager.previewParentBounds(first.webContents.id), { x: 100, y: 50, width: 1000, height: 750 });

  manager.setBounds("view-a", { x: 64, y: 32, width: 640, height: 480 });
  assert.deepEqual(first.bounds, { x: 80, y: 40, width: 800, height: 600 });

  manager.setZoomFactor(1.5);
  assert.equal(first.zoom, 1.5);
  // Stale CSS bounds are rescaled by prev/next zoom so the DIP bounds stay put until the host re-reports.
  assert.deepEqual(first.bounds, { x: 80, y: 40, width: 800, height: 600 });
  assert.deepEqual(manager.previewParentBounds(first.webContents.id), { x: 80, y: 40, width: 800, height: 600 });
  assert.deepEqual(manager.getVisibleViewInfo(), { id: "view-a", bounds: { x: 80, y: 40, width: 800, height: 600 } });
  const captured = await manager.capture("view-a");
  assert.deepEqual([captured?.width, captured?.height], [800, 600]);

  await manager.mount({ id: "view-b", url: "https://example.test/b", bounds: { x: 10, y: 20, width: 200, height: 100 }, visible: false });
  assert.deepEqual(factoryZooms, [1.25, 1.5]);
  assert.equal(created[1]!.zoom, 1.5);
  assert.deepEqual(created[1]!.bounds, { x: 15, y: 30, width: 300, height: 150 });
  manager.disposeAll();
});

test("overlay drawer and notification bounds stay aligned after CSS → DIP conversion and zoom changes", async (t) => {
  const win = fakeHostWindow();
  const { FakeView } = createFakeViewClass();
  const views = new EmbeddedViewManager({ window: win, preloadPath: "", createView: () => new FakeView() as unknown as WebContentsView });
  let zoom = 1.25;
  const controller = new ShellOverlayViewsController({
    window: win,
    views,
    preloadPath: "",
    homeArguments: [],
    WebContentsView: FakeView as unknown as typeof WebContentsView,
    zoomFactor: () => zoom,
    preferences: { get: () => ({}) } as PreferencesStore,
    staticProtocol: {
      urlFor: (_scope: string, file: string) => `vortex://app/${file}`,
      useSession: () => {},
    } as unknown as StaticProtocolRegistry,
    bindOverlayView: () => {},
    onStateChange: () => {},
  });
  t.after(() => controller.dispose());

  // Before the host reports CSS stage bounds, the window-bounds fallback is already DIP (never scaled twice).
  zoom = 1.5;
  controller.setTerminal({ open: true });
  const fallbackView = win.contentView.children.at(-1) as unknown as InstanceType<typeof FakeView>;
  assert.deepEqual(fallbackView.bounds, computeTerminalDrawerBounds({ x: 0, y: 0, width: 1200, height: 800 }, 0.38));
  assert.equal(fallbackView.zoom, 1.5);
  controller.setTerminal({ open: false });
  zoom = 1.25;

  const stageCss = { x: 8, y: 24, width: 800, height: 600 };
  const stageDip = scaleBoundsToDip(stageCss, 1.25);
  controller.syncLayout({ stageBounds: stageCss, notificationAnchor: { right: 40, bottom: 20 } });
  controller.setTerminal({ open: true });
  const terminalView = win.contentView.children.at(-1) as unknown as InstanceType<typeof FakeView>;
  assert.equal(terminalView.webContents.isDestroyed(), false);
  assert.deepEqual(terminalView.bounds, computeTerminalDrawerBounds(stageDip, 0.38));

  zoom = 1.5;
  controller.applyZoom(1.5);
  assert.equal(terminalView.zoom, 1.5);
  // Before the host re-reports CSS geometry, stale CSS is rescaled by the zoom ratio so overlays never flash.
  const rescaledStageCss = { x: 7, y: 20, width: 667, height: 500 };
  assert.deepEqual(terminalView.bounds, computeTerminalDrawerBounds(scaleBoundsToDip(rescaledStageCss, 1.5), 0.38));
  // Once the host reports the reflowed CSS stage, bounds land on the same DIP result.
  controller.syncLayout({ stageBounds: rescaledStageCss, notificationAnchor: { right: 33, bottom: 17 } });
  assert.deepEqual(terminalView.bounds, computeTerminalDrawerBounds(scaleBoundsToDip(rescaledStageCss, 1.5), 0.38));

  const observer = controller.setNotification({ open: true });
  assert.equal(observer.notificationAvailable, true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const notificationView = win.contentView.children.at(-1) as unknown as InstanceType<typeof FakeView>;
  assert.equal(notificationView.visible, true);
  assert.equal(notificationView.zoom, 1.5);
  assert.deepEqual(
    notificationView.bounds,
    computeNotificationBounds({ width: 1200, height: 800 }, scaleBoundsToDip(rescaledStageCss, 1.5), scaleAnchorToDip({ right: 33, bottom: 17 }, 1.5)),
  );
});
