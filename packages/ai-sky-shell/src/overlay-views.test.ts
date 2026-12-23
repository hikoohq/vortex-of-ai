import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type { BrowserWindow, WebContentsView } from "electron";
import {
  BELL_TOGGLE_DEBOUNCE_MS,
  clampTerminalRatio,
  computeEvaluationDrawerBounds,
  computeNotificationBounds,
  computeQuickFeedbackBounds,
  computeTerminalDrawerBounds,
  ShellOverlayViewsController,
  type ShellOverlayState,
} from "./overlay-views.js";
import type { PreferencesStore } from "./preferences.js";
import type { StaticProtocolRegistry } from "./protocol.js";
import { QUICK_FEEDBACK_OPEN_EVENT, type QuickFeedbackOverlaySession } from "./quick-feedback-contract.js";
import { EmbeddedViewManager } from "./views.js";

function createFakeHostWindow() {
  const children: unknown[] = [];
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  const contentView = {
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
  };
  const win = Object.assign(winEmitter, {
    contentView,
    webContents: Object.assign(wcEmitter, { isDestroyed: () => false, focus: () => {} }),
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
  });
  return { win: win as unknown as BrowserWindow, children };
}

let nextWcId = 100;
function createFakeViewClass(load?: (url: string) => Promise<void>) {
  const created: FakeView[] = [];
  class FakeView {
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    visible = true;
    webContents: EventEmitter & {
      id: number;
      destroyed: boolean;
      throttled: boolean | null;
      focused: number;
      url: string;
      session: { protocol: Record<string, never> };
      isDestroyed: () => boolean;
      getURL: () => string;
      loadURL: (url: string) => Promise<void>;
      send: (channel: string, ...args: unknown[]) => void;
      setBackgroundThrottling: (val: boolean) => void;
      focus: () => void;
      close: () => void;
      setWindowOpenHandler: (fn: unknown) => void;
    };

    constructor() {
      const em = new EventEmitter();
      const wc = Object.assign(em, {
        id: ++nextWcId,
        destroyed: false,
        throttled: null as boolean | null,
        focused: 0,
        url: "",
        session: { protocol: {} },
        isDestroyed: () => wc.destroyed,
        getURL: () => wc.url,
        loadURL: async (url: string) => {
          if (load) await load(url);
          wc.url = url;
          wc.emit("did-finish-load");
        },
        send: () => {},
        setBackgroundThrottling: (val: boolean) => {
          wc.throttled = val;
        },
        focus: () => {
          wc.focused += 1;
        },
        close: () => {
          wc.destroyed = true;
        },
        setWindowOpenHandler: () => {},
      });
      this.webContents = wc;
      created.push(this);
    }

    setBackgroundColor() {}
    setVisible(v: boolean) {
      this.visible = v;
    }
    setBounds(b: { x: number; y: number; width: number; height: number }) {
      this.bounds = b;
    }
  }
  return { FakeView: FakeView as unknown as typeof WebContentsView, created };
}

test("EmbeddedViewManager maintains terminal-drawer < notification-center z-order", () => {
  const { win, children } = createFakeHostWindow();
  const { FakeView } = createFakeViewClass();
  const manager = new EmbeddedViewManager({
    window: win,
    preloadPath: "/tmp/preload.cjs",
    createView: () => new FakeView(),
  });
  const term = new FakeView();
  const notif = new FakeView();
  // Register intentionally out of order.
  manager.setOverlayView("notification-center", notif);
  manager.setOverlayView("terminal-drawer", term);
  assert.deepEqual(children, [term, notif]);
  // Adding another non-overlay child and calling ensureOverlayOnTop restores order.
  const embedded = new FakeView();
  win.contentView.addChildView(embedded);
  manager.ensureOverlayOnTop();
  assert.deepEqual(children, [embedded, term, notif]);
  manager.setOverlayView("terminal-drawer", null);
  win.contentView.removeChildView(term);
  manager.ensureOverlayOnTop();
  assert.deepEqual(children, [embedded, notif]);
});

test("quick feedback is topmost and notification-center degrades on load/renderer failure", async t => {
  assert.equal(BELL_TOGGLE_DEBOUNCE_MS, 320);
  const { win, children } = createFakeHostWindow();
  const { FakeView } = createFakeViewClass();
  const manager = new EmbeddedViewManager({ window: win, preloadPath: "", createView: () => new FakeView() });
  const notification = new FakeView();
  const quickFeedback = new FakeView();
  const market = new FakeView();
  const evaluation = new FakeView();
  const terminal = new FakeView();
  const embedded = new FakeView();
  manager.setOverlayView("evaluation-drawer", evaluation);
  manager.setOverlayView("quick-feedback", quickFeedback);
  manager.setOverlayView("terminal-drawer", terminal);
  manager.setOverlayView("notification-center", notification);
  manager.setOverlayView("market-publish-drawer", market);
  win.contentView.addChildView(embedded);
  manager.ensureOverlayOnTop();
  assert.deepEqual(children, [embedded, terminal, evaluation, market, notification, quickFeedback]);
  manager.disposeAll();

  for (const failure of ["load", "renderer"] as const) {
    await t.test(failure, async t => {
      const host = createFakeHostWindow();
      const { FakeView: ViewCls, created } = createFakeViewClass(
        failure === "load" ? async () => { throw new Error("notification load failed"); } : undefined,
      );
      const views = new EmbeddedViewManager({ window: host.win, preloadPath: "", createView: () => new ViewCls() });
      const states: ShellOverlayState[] = [];
      const controller = new ShellOverlayViewsController({
        window: host.win,
        views,
        preloadPath: "",
        homeArguments: [],
        WebContentsView: ViewCls,
        preferences: { get: () => ({}) } as PreferencesStore,
        staticProtocol: {
          urlFor: (_scope: string, file: string) => `vortex://app/${file}`,
          useSession: () => {},
        } as unknown as StaticProtocolRegistry,
        bindOverlayView: () => {},
        onStateChange: state => states.push(state),
      });
      t.after(() => controller.dispose());
      assert.equal(controller.getState().notificationAvailable, true);
      controller.setNotification({ open: true });
      await new Promise<void>(resolve => setImmediate(resolve));
      if (failure === "renderer") created[0].webContents.emit("render-process-gone");
      assert.equal(controller.getState().notificationAvailable, false);
      assert.equal(controller.getState().notificationOpen, false);
      assert.equal(states.at(-1)?.notificationAvailable, false);
      assert.equal(controller.setNotification({ open: true }).notificationOpen, false);
    });
  }
});

const feedbackSession: QuickFeedbackOverlaySession = {
  seq: 1,
  originPageId: "catalog",
  capture: {
    capturedAt: "2026-12-22T12:00:00.000Z", originPageId: "catalog", viewport: { width: 1200, height: 800 },
    degraded: true, shell: null, embedded: null,
  },
};

function quickFeedbackFixture(t: TestContext, load?: (url: string) => Promise<void>) {
  const { win, children } = createFakeHostWindow();
  const { FakeView, created } = createFakeViewClass(load);
  const views = new EmbeddedViewManager({ window: win, preloadPath: "", createView: () => new FakeView() });
  const states: ShellOverlayState[] = [];
  const controller = new ShellOverlayViewsController({
    window: win,
    views,
    preloadPath: "",
    homeArguments: [],
    hasQuickFeedbackOverlay: true,
    WebContentsView: FakeView,
    preferences: { get: () => ({}) } as PreferencesStore,
    staticProtocol: {
      urlFor: (_scope: string, file: string) => `vortex://app/${file}`,
      useSession: () => {},
    } as unknown as StaticProtocolRegistry,
    bindOverlayView: () => {},
    onStateChange: state => states.push(state),
  });
  t.after(() => controller.dispose());
  return { win, children, created, states, controller };
}

test("quick feedback preparation loads a reusable hidden view without opening a session", async t => {
  const load = t.mock.fn(async (_url: string) => {});
  const { win, children, created, states, controller } = quickFeedbackFixture(t, load);
  const hostFocus = t.mock.method(win.webContents, "focus");
  controller.setModalSuspended(true);
  controller.prepareQuickFeedback();
  assert.equal(created.length, 0);

  controller.setModalSuspended(false);
  controller.prepareQuickFeedback();
  const [popup] = created;
  assert.ok(popup);
  const sent = t.mock.method(popup.webContents, "send");
  controller.prepareQuickFeedback();
  await controller.waitForQuickFeedbackLoad();
  assert.equal(load.mock.callCount(), 1);
  assert.deepEqual(children, []);
  assert.equal(popup.visible, false);
  assert.equal(popup.webContents.focused, 0);
  assert.equal(hostFocus.mock.callCount(), 0);
  assert.deepEqual(states, []);
  assert.deepEqual(controller.getQuickFeedbackState(), { available: true, open: false, session: null });
  assert.equal(sent.mock.calls.some(({ arguments: args }) => args[1] === QUICK_FEEDBACK_OPEN_EVENT), false);

  controller.setQuickFeedback({ open: true, session: feedbackSession });
  assert.deepEqual(children, [popup]);
  assert.equal(popup.visible, true);
  assert.equal(popup.webContents.focused, 1);
  assert.equal(load.mock.callCount(), 1);
});

test("quick feedback uses stage bounds and retains its view across hiding, suspension and notification changes", async t => {
  const { win, children, created, controller } = quickFeedbackFixture(t);
  const hostFocus = t.mock.method(win.webContents, "focus");
  controller.setNotification({ open: true });
  controller.setQuickFeedback({ open: true, session: feedbackSession });
  const [notification, popup] = created;
  const sent = t.mock.method(popup.webContents, "send");
  assert.equal(controller.getState().notificationOpen, false);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(popup.visible, true);
  assert.equal(notification.visible, false);
  assert.deepEqual(popup.bounds, { x: 0, y: 0, width: 1200, height: 800 });
  assert.equal(children.at(-1), popup);

  const stage = { x: 0.5, y: 40.7, width: 519.6, height: 379.4 };
  controller.syncLayout({ stageBounds: stage });
  assert.deepEqual(popup.bounds, computeQuickFeedbackBounds(stage));
  assert.deepEqual(popup.bounds, { x: 1, y: 41, width: 520, height: 379 });

  const previousFocus = popup.webContents.focused;
  controller.setQuickFeedbackTemporarilyHidden(true);
  assert.equal(popup.visible, false);
  assert.equal(popup.webContents.throttled, true);
  assert.equal(controller.getQuickFeedbackState().open, true);
  controller.setModalSuspended(true);
  assert.equal(controller.getQuickFeedbackState().open, false);
  assert.equal(controller.getQuickFeedbackState().session, feedbackSession);
  controller.setModalSuspended(false);
  assert.equal(popup.visible, false);
  controller.setQuickFeedbackTemporarilyHidden(false);
  assert.equal(popup.visible, true);
  assert.equal(popup.webContents.throttled, false);
  assert.equal(popup.webContents.focused, previousFocus + 1);

  controller.setNotification({ open: true });
  assert.equal(notification.visible, true);
  assert.equal(popup.visible, false);
  assert.equal(controller.getQuickFeedbackState().session, null);
  const second = { ...feedbackSession, seq: 2 };
  controller.setQuickFeedback({ open: true, session: second });
  assert.equal(popup.visible, true);
  assert.equal(notification.visible, false);
  assert.deepEqual(created, [notification, popup]);
  const sessionEvents = sent.mock.calls.filter(({ arguments: args }) => args[1] === QUICK_FEEDBACK_OPEN_EVENT);
  assert.deepEqual(sessionEvents.map(({ arguments: args }) => args[2]), [feedbackSession, second]);

  const priorHostFocus = hostFocus.mock.callCount();
  controller.setModalSuspended(true);
  assert.equal(popup.visible, false);
  controller.setModalSuspended(false);
  assert.equal(popup.visible, true);
  controller.setQuickFeedback({ open: false });
  assert.equal(popup.visible, false);
  assert.equal(popup.webContents.destroyed, false);
  assert.equal(hostFocus.mock.callCount(), priorHostFocus + 1);
});

test("quick feedback removes its view and broadcasts unavailable on renderer or load failure", async t => {
  for (const failure of ["load", "renderer"] as const) {
    await t.test(failure, async t => {
      const { children, created, states, controller } = quickFeedbackFixture(t, failure === "load"
        ? async () => { throw new Error("quick feedback load failed"); }
        : undefined);
      assert.equal(controller.isQuickFeedbackAvailable(), true);
      controller.setQuickFeedback({ open: true, session: feedbackSession });
      await new Promise<void>(resolve => setImmediate(resolve));
      if (failure === "renderer") created[0].webContents.emit("render-process-gone");
      assert.deepEqual(controller.getQuickFeedbackState(), { available: false, open: false, session: null });
      assert.equal(states.at(-1)?.quickFeedbackAvailable, false);
      assert.equal(states.at(-1)?.quickFeedbackOpen, false);
      assert.equal(created[0].webContents.destroyed, true);
      assert.deepEqual(children, []);
      assert.equal(controller.setQuickFeedback({ open: true, session: feedbackSession }).quickFeedbackOpen, false);
    });
  }
});

test("overlay bounds helpers clamp terminal height and keep notification popover inside narrow windows", () => {
  assert.equal(clampTerminalRatio(Number.NaN), 0.38);
  assert.equal(clampTerminalRatio(0.05), 0.2);
  assert.equal(clampTerminalRatio(0.95), 0.68);

  const stage = { x: 10, y: 48, width: 1180, height: 740 };
  const term = computeTerminalDrawerBounds(stage, 0.2);
  assert.equal(term.x, 10);
  assert.equal(term.width, 1180);
  assert.equal(term.height, 180); // respects MIN_TERMINAL_HEIGHT_PX
  assert.equal(term.y, 48 + 740 - 180);

  const narrow = computeNotificationBounds({ width: 520, height: 420 }, { x: 0, y: 40, width: 520, height: 380 }, {
    right: 500,
    bottom: 36,
  });
  assert.ok(narrow.x >= 4 && narrow.x + narrow.width <= 516);
  assert.ok(narrow.y >= 4 && narrow.y + narrow.height <= 416);
});

test("ShellOverlayViewsController debounces bell toggle after blur and clamps terminal drag", async () => {
  const { win } = createFakeHostWindow();
  const { FakeView, created } = createFakeViewClass();
  const views = new EmbeddedViewManager({
    window: win,
    preloadPath: "/tmp/preload.cjs",
    createView: () => new FakeView(),
  });
  let clock = 1000;
  const states: ShellOverlayState[] = [];
  const controller = new ShellOverlayViewsController({
    window: win,
    views,
    preferences: { get: () => ({ locale: "zh-CN", theme: "day" }) } as unknown as PreferencesStore,
    staticProtocol: {
      urlFor: (_scope: string, file: string) => `hikoo-ui://sky/${file}`,
      useSession: () => {},
    } as unknown as StaticProtocolRegistry,
    preloadPath: "/tmp/preload.cjs",
    homeArguments: ["--home=/tmp"],
    WebContentsView: FakeView,
    bindOverlayView: () => {},
    onStateChange: (s) => states.push(s),
    now: () => clock,
  });

  controller.syncLayout({ stageBounds: { x: 0, y: 40, width: 1200, height: 760 } });
  controller.setNotification({ open: true });
  assert.equal(controller.getState().notificationOpen, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].visible, false);
  await Promise.resolve();
  assert.equal(created[0].visible, true);
  assert.equal(created[0].webContents.throttled, false);

  // Blur closes notification and starts 200ms debounce window.
  created[0].webContents.emit("blur");
  assert.equal(controller.getState().notificationOpen, false);
  assert.equal(created[0].visible, false);
  assert.equal(created[0].webContents.throttled, true);

  // Immediate bell click within debounce window must NOT reopen.
  clock += BELL_TOGGLE_DEBOUNCE_MS - 50;
  controller.setNotification({ toggle: true });
  assert.equal(controller.getState().notificationOpen, false);

  // After debounce clears, bell click reopens cleanly.
  clock += BELL_TOGGLE_DEBOUNCE_MS + 10;
  controller.setNotification({ toggle: true });
  assert.equal(controller.getState().notificationOpen, true);

  // Terminal drawer drag up increases height and clamps to MAX_TERMINAL_RATIO.
  controller.setTerminal({ open: true });
  const started = controller.dragTerminal({ action: "start", screenY: 500 });
  const dragged = controller.dragTerminal({ action: "move", screenY: 100 });
  assert.ok(dragged.height > started.height);
  assert.equal(dragged.ratio, 0.68);
  controller.dragTerminal({ action: "end", screenY: 100 });
  // Modal suspension hides open overlays and restores terminal drawer on resume.
  controller.setModalSuspended(true);
  assert.equal(controller.getState().terminalOpen, false);
  assert.equal(controller.setTerminal({ open: true }).terminalOpen, false);
  controller.setModalSuspended(false);
  assert.equal(controller.getState().terminalOpen, true);
  assert.ok(states.length >= 4);

  controller.dispose();
  assert.equal(controller.getState().notificationOpen, false);
  assert.equal(controller.getState().terminalOpen, false);
});

test("ShellOverlayViewsController opens, suspends/restores, and closes evaluation-drawer over stage bounds", async () => {
  const { win, children } = createFakeHostWindow();
  const { FakeView, created } = createFakeViewClass();
  const views = new EmbeddedViewManager({
    window: win,
    preloadPath: "/tmp/preload.cjs",
    createView: () => new FakeView(),
  });
  const boundLayers: string[] = [];
  const controller = new ShellOverlayViewsController({
    window: win,
    views,
    preferences: { get: () => ({ locale: "zh-CN", theme: "day" }) } as unknown as PreferencesStore,
    staticProtocol: {
      urlFor: (_scope: string, file: string) => `hikoo-ui://sky/${file}`,
      useSession: () => {},
    } as unknown as StaticProtocolRegistry,
    preloadPath: "/tmp/preload.cjs",
    homeArguments: ["--home=/tmp"],
    WebContentsView: FakeView,
    resolveEvaluationDocument: async () => ({
      url: new URL("hikoo-ui://plugin-hikoo-market/index.html#overlay=evaluation"),
      meta: { version: "0.3.35", mountKey: "k1" },
    }),
    bindOverlayView: (_view, _url, layer) => boundLayers.push(layer),
    onStateChange: () => {},
  });

  const stage = { x: 12, y: 44, width: 1120, height: 720 };
  assert.deepEqual(computeEvaluationDrawerBounds(stage), stage);
  controller.syncLayout({ stageBounds: stage });

  const opened = await controller.setEvaluation({
    open: true,
    request: { action: "secretary", itemId: "chief-secretary", originBookmark: "written-secretary" },
  });
  assert.equal(opened.evaluationOpen, true);
  assert.deepEqual(boundLayers, ["evaluation-drawer"]);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].bounds, stage);
  assert.equal(controller.getEvaluationState().open, true);
  assert.equal(controller.getEvaluationState().request?.itemId, "chief-secretary");

  await Promise.resolve();
  assert.equal(created[0].visible, true);

  // Opening notification center stays above evaluation-drawer in z-order.
  controller.setNotification({ open: true });
  await Promise.resolve();
  assert.ok(children.indexOf(created[1]) > children.indexOf(created[0]));

  // Modal suspension temporarily hides evaluation-drawer and restores it when resumed.
  controller.setModalSuspended(true);
  assert.equal(controller.getState().evaluationOpen, false);
  assert.equal(created[0].visible, false);
  controller.setModalSuspended(false);
  await Promise.resolve();
  assert.equal(controller.getState().evaluationOpen, true);

  // Closing hides it cleanly.
  const closed = await controller.setEvaluation({ open: false });
  assert.equal(closed.evaluationOpen, false);
  assert.equal(created[0].visible, false);

  controller.disposeLayer("evaluation-drawer");
  assert.equal(created[0].webContents.destroyed, true);
  controller.dispose();
});

test("ShellOverlayViewsController opens market-publish-drawer when available and reports false when market plugin is absent", async () => {
  const { win } = createFakeHostWindow();
  const { FakeView, created } = createFakeViewClass();
  const views = new EmbeddedViewManager({
    window: win,
    preloadPath: "/tmp/preload.cjs",
    createView: () => new FakeView(),
  });
  let marketInstalled = false;
  const boundLayers: string[] = [];
  const controller = new ShellOverlayViewsController({
    window: win,
    views,
    preferences: { get: () => ({ locale: "zh-CN", theme: "day" }) } as unknown as PreferencesStore,
    staticProtocol: {
      urlFor: (_scope: string, file: string) => `hikoo-ui://sky/${file}`,
      useSession: () => {},
    } as unknown as StaticProtocolRegistry,
    preloadPath: "/tmp/preload.cjs",
    homeArguments: ["--home=/tmp"],
    WebContentsView: FakeView,
    resolveMarketPublishDocument: async () =>
      marketInstalled
        ? {
            url: new URL("hikoo-ui://plugin-hikoo-market/index.html#overlay=publish"),
            meta: { version: "0.1.3", mountKey: "m1" },
          }
        : undefined,
    bindOverlayView: (_view, _url, layer) => boundLayers.push(layer),
    onStateChange: () => {},
  });

  const stage = { x: 12, y: 44, width: 1120, height: 720 };
  controller.syncLayout({ stageBounds: stage });

  // When hikoo.market is absent, setMarketPublish cleanly returns marketPublishOpen=false so caller falls back offline.
  const absent = await controller.setMarketPublish({
    open: true,
    request: { action: "identity", itemId: "neko-architect", originBookmark: "plugin-hikoo-path-of-ai" },
  });
  assert.equal(absent.marketPublishOpen, false);
  assert.equal(created.length, 0);

  // When hikoo.market is installed, opens publish drawer over stage bounds.
  marketInstalled = true;
  const opened = await controller.setMarketPublish({
    open: true,
    request: { action: "identity", itemId: "neko-architect", originBookmark: "plugin-hikoo-path-of-ai" },
  });
  assert.equal(opened.marketPublishOpen, true);
  assert.deepEqual(boundLayers, ["market-publish-drawer"]);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].bounds, stage);
  assert.equal(controller.getMarketPublishState().open, true);
  assert.equal(controller.getMarketPublishState().request?.itemId, "neko-architect");

  await Promise.resolve();
  assert.equal(created[0].visible, true);

  const closed = await controller.setMarketPublish({ open: false });
  assert.equal(closed.marketPublishOpen, false);
  assert.equal(created[0].visible, false);

  controller.disposeLayer("market-publish-drawer");
  assert.equal(created[0].webContents.destroyed, true);
  controller.dispose();
});

test("ShellOverlayViewsController queues evaluation/publish open requested while a modal is closing and separates popover from blocking modal", async () => {
  const { win } = createFakeHostWindow();
  const { FakeView, created } = createFakeViewClass();
  const views = new EmbeddedViewManager({
    window: win,
    preloadPath: "/tmp/preload.cjs",
    createView: () => new FakeView(),
  });
  await views.mount({
    id: "plugin-hikoo-as-ai-has-written",
    url: "vortex://hikoo.as-ai-has-written/0.4.38/index.html",
    pluginId: "hikoo.as-ai-has-written",
    bounds: { x: 0, y: 0, width: 1000, height: 700 },
    visible: true,
  });
  const embeddedWcId = created[0].webContents.id;

  // Non-blocking popover (ActionMenu): hides preview (modalOpen=true) but does NOT count as blocking modal.
  views.setKeepAliveForWebContents(embeddedWcId, false, undefined, true, false);
  assert.equal(views.isActiveViewModalOpen(), true);
  assert.equal(views.isActiveViewBlockingModalOpen(), false);
  assert.equal(views.previewParentBounds(embeddedWcId), undefined);

  // Blocking modal (LightDialog): sets both modalOpen and blockingModalOpen.
  views.setKeepAliveForWebContents(embeddedWcId, true, "modal", true, true);
  assert.equal(views.isActiveViewModalOpen(), true);
  assert.equal(views.isActiveViewBlockingModalOpen(), true);

  const controller = new ShellOverlayViewsController({
    window: win,
    views,
    preferences: { get: () => ({ locale: "zh-CN", theme: "day" }) } as unknown as PreferencesStore,
    staticProtocol: {
      urlFor: (_scope: string, file: string) => `hikoo-ui://sky/${file}`,
      useSession: () => {},
    } as unknown as StaticProtocolRegistry,
    preloadPath: "/tmp/preload.cjs",
    homeArguments: ["--home=/tmp"],
    WebContentsView: FakeView,
    resolveEvaluationDocument: async () => ({
      url: new URL("vortex://hikoo.evaluation/0.1.3/index.html#overlay=evaluation"),
      meta: { id: "hikoo.evaluation", version: "0.1.3", mountKey: "e1" },
    }),
    bindOverlayView: () => {},
    onStateChange: () => {},
  });

  controller.syncLayout({ stageBounds: { x: 0, y: 40, width: 1000, height: 660 } });
  controller.setModalSuspended(true);
  const queued = await controller.setEvaluation({
    open: true,
    request: { action: "group", itemId: "market-m1", originBookmark: "written-groups" },
  });
  assert.equal(queued.evaluationOpen, false);
  assert.equal(controller.getEvaluationState().request?.itemId, "market-m1");

  // Once the closing dialog finishes unmounting, the queued evaluation drawer opens automatically.
  controller.setModalSuspended(false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(controller.getState().evaluationOpen, true);
  assert.equal(controller.getEvaluationState().request?.itemId, "market-m1");

  controller.dispose();
  views.disposeAll();
});
