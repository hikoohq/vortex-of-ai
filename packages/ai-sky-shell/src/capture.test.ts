import * as assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserWindow, NativeImage, WebContentsView } from "electron";
import { capturePageWithTimeout, createCaptureGate } from "./capture-image.js";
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
  ] as const) {
    assert.equal(terminalEventAudience(topic, legacy, true), "ignore");
    assert.equal(terminalEventAudience(topic, legacy, false), "main");
    assert.equal(terminalEventAudience(topic, workbench, true), expected);
  }
});
