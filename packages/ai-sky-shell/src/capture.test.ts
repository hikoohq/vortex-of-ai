import * as assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserWindow, NativeImage, WebContentsView } from "electron";
import { capturePageWithTimeout, createCaptureEncoder, createCaptureGate } from "./capture-image.js";
import { PreviewViewManager } from "./preview-view-manager.js";
import { terminalEventAudience } from "./terminal-events.js";
import { EmbeddedViewManager, type EmbeddedViewEvent } from "./views.js";

const img = { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" } as unknown as NativeImage;
const win = { on() {}, off() {}, isDestroyed: () => false, isFocused: () => true, webContents: { on() {}, off() {}, isDestroyed: () => false }, contentView: { addChildView() {}, removeChildView() {} } } as unknown as BrowserWindow;
function fakeView(load: () => Promise<void>, id = 1, url = "https://example.com/") {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  let closed = false;
  const view = { setBackgroundColor() {}, setBounds() {}, setVisible() {}, webContents: { id, on: (event: string, fn: (...args: unknown[]) => void) => handlers.set(event, fn), once() {}, setWindowOpenHandler() {}, isDestroyed: () => closed, getURL: () => url, loadURL: load, send() {}, close: () => { closed = true; }, capturePage: () => new Promise<NativeImage>(() => {}) } } as unknown as WebContentsView;
  return { view, emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args), closed: () => closed };
}

test("the capture gate bounds hung captures, runs one per page at a time and cools down after a timeout", async t => {
  const activeWindow = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(activeWindow));
  const timeouts: number[] = [];
  const gate = createCaptureGate({ timeoutMs: 20, cooldownMs: 60, onTimeout: (ms) => timeouts.push(ms) });
  assert.equal(await gate(async () => img), img);
  assert.equal(await gate(() => { throw new Error("sync"); }), null);
  let settle!: (image: NativeImage) => void;
  const hung = gate(() => new Promise<NativeImage>((resolve) => { settle = resolve; }), 1);
  assert.deepEqual([await gate(async () => img, 1), await gate(async () => img, 2)], [null, img]);
  assert.deepEqual([await hung, timeouts], [null, [20]]);
  settle(img);
  await delay(5);
  assert.equal(await gate(async () => img), null);
  await delay(70);
  assert.equal(await gate(async () => img), img);
  assert.equal(await capturePageWithTimeout(() => new Promise<NativeImage>(() => {}), 10), null);
});

test("embedded views fail slow loads with a timeout and report renderer hangs and crashes", async t => {
  const activeWindow = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(activeWindow));
  const events: Array<[string, EmbeddedViewEvent]> = [];
  const slow = fakeView(() => new Promise(() => {})), live = fakeView(async () => {}, 2);
  const views = [slow.view, live.view];
  const mgr = new EmbeddedViewManager({ window: win, preloadPath: "/p", createView: () => views.shift()!,
    mountTimeoutMs: 20, captureTimeoutMs: 20, onViewEvent: (id, event) => { events.push([id, event]); } });
  await assert.rejects(mgr.mount({ id: "slow", url: "https://example.com/" }), /超时/);
  assert.equal(slow.closed(), true);
  await mgr.mount({ id: "v1", url: "https://example.com/", bounds: { x: 0, y: 0, width: 100, height: 100 }, visible: true });
  assert.equal(await mgr.capture("v1"), null);
  live.emit("unresponsive");
  live.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  live.emit("responsive");
  assert.deepEqual(events, [["v1", { state: "unresponsive" }], ["v1", { state: "gone", reason: "crashed", exitCode: 1 }]]);
  assert.equal(live.closed(), true);
  mgr.disposeAll();
});

test("Written receives Gate quota changes only from Gate", async t => {
  const view = fakeView(async () => {}).view;
  const send = t.mock.method(view.webContents, "send");
  const manager = new EmbeddedViewManager({ window: win, preloadPath: "/p", createView: () => view });
  t.after(() => manager.disposeAll());
  await manager.mount({ id: "chat", pluginId: "hikoo.as-ai-has-written", url: view.webContents.getURL() });
  const topic = "hikoo.gate-of-ai.quota.changed";
  manager.broadcastEvent(topic, { gatewayId: "wrong" }, "plugin:example.community");
  manager.broadcastEvent(topic, { gatewayId: "team" }, "plugin:hikoo.gate-of-ai");
  assert.deepEqual(send.mock.calls.map(call => call.arguments.slice(1)), [[topic, { gatewayId: "team" }]]);
});

test("hidden views retain legacy and dirty pages until the reclaim timer has an eligible candidate", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const timer = t.mock.method(globalThis, "setInterval"), clear = t.mock.method(globalThis, "clearInterval");
  const url = "https://example.com/#tab=history", entries = Array.from({ length: 4 }, (_, i) => fakeView(async () => {}, i + 1, url));
  const events: EmbeddedViewEvent[] = []; let now = 0, next = 0;
  const mgr = new EmbeddedViewManager({ window: win, preloadPath: "/p", createView: () => entries[next++].view,
    now: () => now, onViewEvent: (_id, event) => events.push(event) });
  const mount = (id: string) => { now++; return mgr.mount({ id, url, visible: false, bounds: { x: 0, y: 0, width: 100, height: 100 } }); };
  await mount("legacy"); await mount("draft"); mgr.setKeepAliveForWebContents(2, true, "dirty", true);
  mgr.show("draft"); assert.equal(mgr.isActiveViewModalOpen(), true); mgr.hide("draft"); assert.equal(timer.mock.callCount(), 0);
  await mount("recent"); await mount("latest"); assert.equal(timer.mock.callCount(), 0);
  now = 400_000; mgr.setKeepAliveForWebContents(2, false); t.mock.timers.tick(60_000);
  assert.deepEqual([entries[1].closed(), timer.mock.callCount()], [false, 1]);
  now += 300_000; t.mock.timers.tick(60_000);
  assert.deepEqual([entries[0].closed(), entries[1].closed(), clear.mock.callCount(), events],
    [false, true, 1, [{ state: "reclaimed", idleMs: 300_000, hash: "#tab=history" }]]);
  mgr.disposeAll();
});

test("embedded views throttle only after load and respect visibility changes during mount", async t => {
  for (const scenario of ["hidden", "hide while mounting", "show while mounting"] as const) await t.test(scenario, async () => {
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const loading = new Promise<void>(resolve => { finish = resolve; });
    const throttles: boolean[] = [], visibility: unknown[] = [];
    const { view } = fakeView(() => { start(); return loading; });
    Object.assign(view.webContents, {
      setBackgroundThrottling: (enabled: boolean) => throttles.push(enabled),
      send: (_channel: string, topic: string, payload: unknown) => { if (topic === "shell.visibility") visibility.push(payload); },
    });
    const mgr = new EmbeddedViewManager({ window: win, preloadPath: "/p", createView: () => view });
    const mounted = mgr.mount({ id: "view", url: "https://example.com/", visible: scenario === "hide while mounting" });
    try {
      await started;
      if (scenario === "hide while mounting") mgr.hide("view");
      if (scenario === "show while mounting") mgr.show("view");
      assert.deepEqual(throttles.filter(Boolean), []);
      if (scenario === "hidden") assert.deepEqual(throttles, []);
      finish();
      await mounted;
      if (scenario === "show while mounting") {
        assert.deepEqual(throttles, [false]);
        assert.deepEqual(visibility, [{ visible: true }]);
      } else {
        assert.deepEqual(throttles, [true]);
        assert.deepEqual(visibility, [{ visible: false }]);
        mgr.show("view");
        assert.deepEqual(throttles, [true, false]);
      }
    } finally {
      finish();
      await mounted;
      mgr.disposeAll();
    }
  });
});

test("preview uses renderer zoom and parent bounds, hides behind overlays and rejects a stale workspace", async t => {
  const { view, closed } = fakeView(async () => {});
  Object.assign(view.webContents, { session: { on() {}, off() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
    navigationHistory: { clear() {} } });
  const visible = t.mock.method(view, "setVisible"), bounds = t.mock.method(view, "setBounds");
  let modal = false;
  const parent = { x: 80, y: 40, width: 160, height: 100 };
  const create = t.mock.fn(() => view);
  const manager = new PreviewViewManager({ create, mount() {}, unmount() {}, changed() {}, async openExternal() {}, isCurrent: () => true,
    surface: () => modal ? undefined : { parent, window: { x: 0, y: 0, width: 220, height: 150 }, zoom: 1.25 } });
  const owner = { webContentsId: 1, documentId: "fixture" };
  const call = (method: string, params: Record<string, unknown>) => manager.invoke(owner, "preview." + method, params);
  const { previewId } = await call("mount", { workspaceId: "first", url: "http://localhost:8080" }) as { previewId: string };
  await call("setBounds", { previewId, bounds: { x: 16, y: 8, width: 200, height: 80 } });
  await call("show", { previewId });
  assert.deepEqual(bounds.mock.calls.at(-1)?.arguments, [{ x: 100, y: 50, width: 120, height: 90 }]);
  modal = true;
  manager.refresh();
  assert.deepEqual(visible.mock.calls.at(-1)?.arguments, [false]);
  await assert.rejects(call("capture", { previewId }), { code: "FAILED_PRECONDITION" });
  await assert.rejects(call("navigate", { previewId, url: "file:///fixture" }), { code: "INVALID_ARGUMENT" });
  const next = await call("mount", { workspaceId: "second", url: "https://example.test" }) as { previewId: string };
  assert.equal(create.mock.callCount(), 1);
  await assert.rejects(call("show", { previewId }), { code: "FORBIDDEN" });
  await call("dispose", { previewId: next.previewId });
  assert.equal(closed(), true);
});

test("standalone shell accepts only workbench lifecycle and peer-routed terminal output", () => {
  for (const [topic, legacy, workbench, expected] of [
    ["terminal.opened", { session: { kind: "auth" } }, { session: { meta: { workbench: true } } }, "workbench"],
    ["terminal.data", { data: "group output" }, { data: "shared output", attachId: "peer" }, "peer"],
    ["terminal.exit", { terminalId: "inline" }, { terminalId: "shared", workbench: true }, "workbench"],
    ["terminal.state", { terminalId: "inline", activity: "active" }, { terminalId: "shared", activity: "awaiting-input", workbench: true }, "workbench"],
  ] as const) {
    assert.equal(terminalEventAudience(topic, legacy, true), "ignore");
    assert.equal(terminalEventAudience(topic, legacy, false), "main");
    assert.equal(terminalEventAudience(topic, workbench, true), expected);
  }
});

test("createCaptureEncoder downscales HiDPI/oversized captures to 1x DIP <= 1600px, prefers JPEG(82), and falls back to toDataURL", () => {
  const encode = createCaptureEncoder();

  // 1. Retina 2x capture (2880x1800 bitmap -> getSize() returns 1440x900 DIP <= 1600): resizes to 1x 1440x900 (NOT 720x450) and encodes JPEG(82).
  const resizeCalls1: Array<{ width?: number; height?: number; quality?: string }> = [];
  const jpegQualities1: number[] = [];
  const retinaBytes = Buffer.from("jpeg-retina");
  const retinaImg = {
    getScaleFactors: () => [2],
    getSize: () => ({ width: 1440, height: 900 }),
    resize: (opts: { width?: number; height?: number; quality?: string }) => {
      resizeCalls1.push(opts);
      return {
        toJPEG: (q: number) => {
          jpegQualities1.push(q);
          return retinaBytes;
        },
        toDataURL: () => {
          throw new Error("should not fall back to toDataURL when toJPEG succeeds");
        },
      };
    },
    toJPEG: () => {
      throw new Error("should resize before toJPEG on Retina 2x");
    },
    toDataURL: () => "data:image/png;base64,unused",
  } as unknown as NativeImage;
  assert.equal(encode(retinaImg), "data:image/jpeg;base64," + retinaBytes.toString("base64"));
  assert.deepEqual(resizeCalls1, [{ width: 1440, height: 900, quality: "good" }]);
  assert.deepEqual(jpegQualities1, [82]);

  // 2. Oversized Retina 2x capture (4000x2400 bitmap -> getSize() returns 2000x1200 DIP > 1600): caps longest edge to 1600 -> 1600x960.
  const resizeCalls2: Array<{ width?: number; height?: number; quality?: string }> = [];
  const wideBytes = Buffer.from("jpeg-wide");
  const wideImg = {
    getScaleFactors: () => [2],
    getSize: () => ({ width: 2000, height: 1200 }),
    resize: (opts: { width?: number; height?: number; quality?: string }) => {
      resizeCalls2.push(opts);
      return { toJPEG: () => wideBytes, toDataURL: () => "data:image/png;base64,unused" };
    },
    toJPEG: () => Buffer.from("unresized"),
    toDataURL: () => "data:image/png;base64,unused",
  } as unknown as NativeImage;
  assert.equal(encode(wideImg), "data:image/jpeg;base64," + wideBytes.toString("base64"));
  assert.deepEqual(resizeCalls2, [{ width: 1600, height: 960, quality: "good" }]);

  // 3. 1x capture already within 1600px: skips resize and encodes directly with toJPEG(82).
  let resizedSmall = false;
  const smallBytes = Buffer.from("jpeg-small");
  const smallImg = {
    getScaleFactors: () => [1],
    getSize: () => ({ width: 1140, height: 760 }),
    resize: () => {
      resizedSmall = true;
      return smallImg;
    },
    toJPEG: (q: number) => {
      assert.equal(q, 82);
      return smallBytes;
    },
    toDataURL: () => "data:image/png;base64,unused",
  } as unknown as NativeImage;
  assert.equal(encode(smallImg), "data:image/jpeg;base64," + smallBytes.toString("base64"));
  assert.equal(resizedSmall, false);

  // 4. 1x oversized capture (2560x1440): caps longest edge to 1600 -> 1600x900.
  const resizeCalls4: Array<{ width?: number; height?: number; quality?: string }> = [];
  const big1xImg = {
    getScaleFactors: () => [1],
    getSize: () => ({ width: 2560, height: 1440 }),
    resize: (opts: { width?: number; height?: number; quality?: string }) => {
      resizeCalls4.push(opts);
      return { toJPEG: () => wideBytes, toDataURL: () => "data:image/png;base64,unused" };
    },
    toJPEG: () => Buffer.from("unresized"),
    toDataURL: () => "data:image/png;base64,unused",
  } as unknown as NativeImage;
  assert.equal(encode(big1xImg), "data:image/jpeg;base64," + wideBytes.toString("base64"));
  assert.deepEqual(resizeCalls4, [{ width: 1600, height: 900, quality: "good" }]);

  // 5. 2x-only NativeImage where exact-DIP resize is a no-op (empty toJPEG) nudges by 1px to materialize 1x JPEG.
  const resizeCalls5: Array<{ width?: number; height?: number; quality?: string }> = [];
  const nudgedBytes = Buffer.from("jpeg-nudged");
  const noop2xImg = {
    getScaleFactors: () => [2],
    getSize: () => ({ width: 1440, height: 900 }),
    resize: (opts: { width?: number; height?: number; quality?: string }) => {
      resizeCalls5.push(opts);
      return {
        toJPEG: () => (opts.width === 1440 && opts.height === 900 ? Buffer.alloc(0) : nudgedBytes),
        toDataURL: () => "data:image/png;base64,unused",
      };
    },
    toJPEG: () => Buffer.alloc(0),
    toDataURL: () => "data:image/png;base64,unused",
  } as unknown as NativeImage;
  assert.equal(encode(noop2xImg), "data:image/jpeg;base64," + nudgedBytes.toString("base64"));
  assert.deepEqual(resizeCalls5, [
    { width: 1440, height: 900, quality: "good" },
    { width: 1439, height: 899, quality: "good" },
  ]);

  // 6. Lightweight mock without toJPEG/resize/getSize falls back seamlessly to toDataURL().
  assert.equal(encode(img), "data:image/png;base64,AA==");
});
