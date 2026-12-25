import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { ShellFocusPayload, UiBridge } from "@hikoo-core/ai-law-contracts";
import { createEmbeddedViewsController, type EmbeddedViewsStatePatch } from "./embedded-views-controller.js";

function fixture(pageId = "A") {
  const activePageRef = { current: pageId }, shown: string[] = [], state: EmbeddedViewsStatePatch = {};
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const tools = [pageId, "B"].map(id => ({ id, embeddedUrl: `https://example.test/${id}` }));
  const urls = new Map<string, string>(), finish = new Map<string, (error?: Error) => void>();
  const noop = async () => {};
  const controller = createEmbeddedViewsController({
    views: { mount: ({ id, url }) => new Promise((resolve, reject) => {
      urls.set(id, url); finish.set(id, error => error ? reject(error) : resolve({ id, url }));
    }), show: async id => { shown.push(id); }, hide: noop, dispose: noop, setBounds: noop, capture: async () => null },
    bridge: null, activePageRef, pendingFocusRef, resolveSlot: pageId => ({ pageId, kind: "plugin" }),
    resolveTool: (entries, id) => entries.find(entry => entry.id === id), viewIdForPage: id => id, computeBounds: () => null,
    onStateChange: patch => Object.assign(state, patch), formatViewError: kind => kind,
  });
  const go = (id: string) => { activePageRef.current = id; return controller.syncActive(id, tools); };
  return { controller, go, urls, state, shown, pendingFocusRef, complete: (id: string, error?: Error) => finish.get(id)!(error), tools };
}
test("a late A cannot show over B or a built-in page", async () => {
  for (const target of ["B", "settings"]) {
    const f = fixture(), a = f.go("A"), b = f.go(target);
    if (target === "B") f.complete("B");
    await b; f.complete("A"); await a;
    assert.deepEqual([f.shown, f.controller.getVisibleViewId()], target === "B" ? [["B"], "B"] : [[], null]);
  }
});
test("rapid return and page turns show only the settled target", async () => {
  const f = fixture(), a = f.go("A"), b = f.go("B"), again = f.go("A");
  f.complete("A"); await Promise.all([a, again]); f.complete("B"); await b;
  assert.deepEqual([...new Set(f.shown)], ["A"]);
  const g = fixture(), pending = g.go("A"); g.controller.setPageTurnInFlight(true);
  await g.go("B"); g.complete("A"); await pending; assert.deepEqual(g.shown, []);
  g.controller.setPageTurnInFlight(false); const settled = g.go("B"); g.complete("B"); await settled;
  assert.deepEqual(g.shown, ["B"]);
});

test("the installed market keeps the latest focus until the returning view finishes showing", async () => {
  const activePageRef = { current: "market" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const tools = [{ id: "hikoo.market", embeddedUrl: "https://example.test/market" }];
  const received: unknown[] = [];
  let showEntered!: () => void, finishShow!: () => void;
  const waitingToShow = new Promise<void>(resolve => { showEntered = resolve; });
  const showFinished = new Promise<void>(resolve => { finishShow = resolve; });
  let returning = false;
  const noop = async () => {};
  const controller = createEmbeddedViewsController({
    views: { mount: async ({ id, url }) => ({ id, url }), show: async () => {
      if (returning) { showEntered(); await showFinished; }
    }, hide: noop, dispose: noop, setBounds: noop, capture: async () => null },
    bridge: { invoke: async (method: string, payload: unknown) => {
      if (method === "shell.dispatchFocus") received.push([controller.getVisibleViewId(), payload]);
    } } as UiBridge,
    activePageRef, pendingFocusRef, resolveSlot: pageId => ({ pageId, kind: "plugin" }),
    resolveTool: () => tools[0], viewIdForPage: id => id, computeBounds: () => null,
    onStateChange: () => {}, formatViewError: kind => kind,
  });
  await controller.syncActive("market", tools);
  controller.setPageTurnInFlight(true);
  await controller.hideAll();
  const focus = { pageId: "market", tab: "installed", itemId: "hikoo.channel-telegram" } as const;
  assert.equal(await controller.dispatchFocusForPage("market", focus), false);
  assert.equal(pendingFocusRef.current, focus);

  returning = true;
  controller.setPageTurnInFlight(false);
  const returned = controller.syncActive("market", tools);
  await waitingToShow;
  const latest = { ...focus, itemId: "hikoo.channel-discord" };
  assert.equal(await controller.dispatchFocusForPage("market", latest), false);
  assert.deepEqual(received, []);
  finishShow();
  await returned;
  assert.deepEqual(received, [["market", { ...latest, targetViewId: "market" }]]);
  assert.equal(pendingFocusRef.current, null);
});

test("failed mounts can retry and reclaimed pages restore their hash without an error", async () => {
  const f = fixture(), a = f.go("A"); f.complete("A", new Error("load failed")); await a;
  assert.deepEqual([f.state.embedErrors, f.controller.getMountedViewIds()], [{ A: "load failed" }, []]);
  const retry = f.controller.retryView("A", f.tools); await new Promise(setImmediate); f.complete("A"); await retry;
  await f.go("settings"); f.controller.handleViewStateEvent({ id: "A", state: "reclaimed", hash: "#tab=history" });
  assert.deepEqual([f.state.embedErrors, f.state.loadedViewIds, f.controller.getMountedViewIds()], [{}, {}, []]);
  const back = f.go("A"); assert.match(f.urls.get("A")!, /#tab=history$/); f.complete("A"); await back;
  assert.equal(f.controller.getVisibleViewId(), "A");
});

test("a seat resume reaches the cold document once and reclaimed views preserve only location", async () => {
  const pageId = "written-chat", f = fixture(pageId), seat = { section: "chat", workspaceId: "team", tab: "resume-seat", itemId: "lead", intentId: "saved-record",
    intentVersion: "1", intentCommit: "commit" } as const;
  f.pendingFocusRef.current = { pageId, ...seat };
  const cold = f.go(pageId), hash = new URL(f.urls.get(pageId)!).hash;
  assert.deepEqual(Object.fromEntries(new URLSearchParams(hash.slice("#embedded?".length))), seat);
  f.complete(pageId); await cold;
  assert.equal(f.pendingFocusRef.current, null);
  f.controller.handleViewStateEvent({ id: pageId, state: "reclaimed", hash });
  const back = f.go(pageId);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(new URL(f.urls.get(pageId)!).hash.slice("#embedded?".length))),
    { section: "chat", workspaceId: "team", memberId: "lead" });
  f.complete(pageId); await back;
});

test("cold focus carries the recommended Harness and reclaimed views discard one-time onboarding focus", async () => {
  const pageId = "written-templates";
  const location = { section: "templates", tab: "market" } as const;
  const paramsAt = (url: string) =>
    Object.fromEntries(new URLSearchParams(new URL(url).hash.slice("#embedded?".length)));

  for (const action of ["write-code", "browse-templates", "new-secretary", "scan", "scan-complete"]) {
    const f = fixture(pageId);
    const focus = { ...location, action, selectedHarnessId: "codex" };
    f.pendingFocusRef.current = { pageId, ...focus };
    const cold = f.go(pageId), url = f.urls.get(pageId)!;
    assert.deepEqual(paramsAt(url), focus);
    f.complete(pageId);
    await cold;

    await f.go("settings");
    f.controller.handleViewStateEvent({ id: pageId, state: "reclaimed", hash: new URL(url).hash });
    const restored = f.go(pageId);
    const expected = action === "scan" || action === "scan-complete" ? focus : location;
    assert.deepEqual(paramsAt(f.urls.get(pageId)!), expected);
    f.complete(pageId);
    await restored;
  }
});

test("the built-in evaluation bookmark never mounts or reloads its installed plugin", async () => {
  const activePageRef = { current: "market" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const tools = [
    { id: "hikoo.market", embeddedUrl: "https://example.test/market" },
    { id: "hikoo.evaluation", embeddedUrl: "https://example.test/evaluation" },
  ];
  const mounted: string[] = [], hidden: string[] = [], resolved: string[] = [];
  const controller = createEmbeddedViewsController({
    views: {
      mount: async ({ id, url }) => {
        mounted.push(id);
        return { id, url };
      },
      show: async () => {},
      hide: async id => { hidden.push(id); },
      dispose: async () => {},
      setBounds: async () => {},
      capture: async () => null,
    },
    bridge: null,
    activePageRef,
    pendingFocusRef,
    resolveSlot: pageId => ({ pageId, kind: pageId === "evaluation" ? "builtin-evaluation-coming-soon" : "plugin" }),
    resolveTool: (entries, pageId) => {
      resolved.push(pageId);
      return entries.find(entry => entry.id === `hikoo.${pageId}`);
    },
    viewIdForPage: pageId => pageId,
    computeBounds: () => null,
    onStateChange: () => {},
    formatViewError: kind => kind,
  });

  await controller.syncActive("market", tools);
  assert.equal(controller.getVisibleViewId(), "market");

  activePageRef.current = "evaluation";
  pendingFocusRef.current = { pageId: "evaluation" };
  await controller.syncActive("evaluation", tools);
  await controller.reloadStaleView("evaluation", tools);
  assert.deepEqual(resolved, ["market"]);
  assert.deepEqual(mounted, ["market"]);
  assert.deepEqual(hidden, ["market"]);
  assert.equal(controller.getVisibleViewId(), null);
  assert.equal(pendingFocusRef.current, null);
});

test("captureForTurn skips live capture, cancels on cache miss, reuses cached snapshots, and invalidates on theme/size/dpr/manual invalidation", async () => {
  const activePageRef = { current: "catalog" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const ctx = { theme: "day", windowFrame: "book", locale: "zh-CN", dpr: 2 };
  const capturedViews: string[] = [];
  const capturedNativeRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  const catFace = { dataUrl: "data:image/png;base64,CAT", width: 800, height: 600, offsetX: 0, offsetY: 0 };
  const libFace = { dataUrl: "data:image/png;base64,LIB", width: 800, height: 600, offsetX: 0, offsetY: 0 };
  const settingsFace = { dataUrl: "data:image/png;base64,SET", width: 800, height: 600, offsetX: 0, offsetY: 0 };

  const tools = [{ id: "hikoo.library", embeddedUrl: "https://example.test/library" }];
  const controller = createEmbeddedViewsController({
    views: {
      mount: async ({ id, url }) => ({ id, url }),
      show: async () => {},
      hide: async () => {},
      dispose: async () => {},
      setBounds: async () => {},
      capture: async (id) => {
        capturedViews.push(id);
        return { dataUrl: "data:image/png;base64,UNEXPECTED_VIEW", width: 800, height: 600 };
      },
    },
    bridge: {
      invoke: async <T,>() => undefined as T,
      onEvent: () => () => {},
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      setPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      onPreferencesChange: () => () => {},
      capturePage: async (rect) => {
        if (rect) capturedNativeRects.push(rect);
        return { dataUrl: "data:image/png;base64,UNEXPECTED_NATIVE", width: 800, height: 600 };
      },
    },
    activePageRef,
    pendingFocusRef,
    resolveSlot: (pageId) =>
      pageId === "library"
        ? { pageId, kind: "plugin" }
        : { pageId, kind: "builtin" },
    resolveTool: (entries, pageId) => entries.find((entry) => entry.id === `hikoo.${pageId}`),
    viewIdForPage: (pageId) => pageId,
    computeBounds: () => ({ x: 10, y: 20, width: 800, height: 600 }),
    getSnapshotContext: () => ({ ...ctx }),
    getViewportSize: () => ({ width: 1200, height: 800 }),
    onStateChange: () => {},
    formatViewError: (kind) => kind,
  });

  const rect = { x: 10.2, y: 20.4, width: 800.4, height: 600.4 };

  // 1. Cold cache: never invokes live capture (neither capturePage nor views.capture); returns cancelAnimation: true.
  const coldNative = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.deepEqual(coldNative, { images: {}, cancelAnimation: true });
  controller.setPageTurnInFlight(false);
  activePageRef.current = "library";
  await controller.syncActive("library", tools);
  const coldEmbedded = await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.deepEqual(coldEmbedded, { images: {}, cancelAnimation: true });

  // 2. Pre-populated cache on a fresh controller is preserved across the initial snapshotContextKey initialization.
  const freshController = createEmbeddedViewsController({
    views: null,
    bridge: null,
    activePageRef: { current: "catalog" },
    pendingFocusRef: { current: null },
    resolveSlot: (pageId) => (pageId === "library" ? { pageId, kind: "plugin" } : { pageId, kind: "builtin" }),
    resolveTool: () => undefined,
    viewIdForPage: (pageId) => pageId,
    computeBounds: () => rect,
    getSnapshotContext: () => ({ ...ctx }),
    onStateChange: () => {},
    formatViewError: (kind) => kind,
  });
  freshController.rememberSnapshot("catalog", catFace);
  const initialHit = await freshController.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(initialHit.cancelAnimation, undefined);
  assert.equal(initialHit.images.catalog?.dataUrl, catFace.dataUrl);
  assert.equal(initialHit.images.library, undefined);

  // 3. Cached leaving + target snapshots follow forward-embedded / backward-all rules.
  controller.rememberSnapshot("catalog", catFace);
  controller.rememberSnapshot("library", libFace);
  controller.rememberSnapshot("settings", settingsFace);

  const forwardEmbedded = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(forwardEmbedded.cancelAnimation, undefined);
  assert.equal(forwardEmbedded.images.catalog?.dataUrl, catFace.dataUrl);
  assert.equal(forwardEmbedded.images.library?.dataUrl, libFace.dataUrl);

  const forwardBuiltin = await controller.captureForTurn({ ids: ["catalog", "settings"], targetId: "settings", forward: true }, rect);
  assert.equal(forwardBuiltin.cancelAnimation, undefined);
  assert.equal(forwardBuiltin.images.catalog?.dataUrl, catFace.dataUrl);
  assert.equal(forwardBuiltin.images.settings, undefined);

  const backwardBuiltin = await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.equal(backwardBuiltin.cancelAnimation, undefined);
  assert.equal(backwardBuiltin.images.library?.dataUrl, libFace.dataUrl);
  assert.equal(backwardBuiltin.images.catalog?.dataUrl, catFace.dataUrl);

  // 4. Theme, viewport rect size, and DPR changes invalidate cached snapshots immediately.
  ctx.theme = "night";
  assert.deepEqual(
    await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect),
    { images: {}, cancelAnimation: true },
  );

  controller.rememberSnapshot("catalog", catFace);
  const resized = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, { ...rect, width: 920 });
  assert.deepEqual(resized, { images: {}, cancelAnimation: true });

  controller.rememberSnapshot("catalog", catFace);
  ctx.dpr = 1;
  const dprChanged = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, { ...rect, width: 920 });
  assert.deepEqual(dprChanged, { images: {}, cancelAnimation: true });

  // 5. Targeted and global invalidateSnapshots() drop matching cache entries immediately.
  controller.rememberSnapshot("catalog", catFace);
  controller.rememberSnapshot("library", libFace);
  controller.invalidateSnapshots("catalog");
  assert.deepEqual(
    await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, { ...rect, width: 920 }),
    { images: {}, cancelAnimation: true },
  );
  const libStillCached = await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, { ...rect, width: 920 });
  assert.equal(libStillCached.cancelAnimation, undefined);
  assert.equal(libStillCached.images.library?.dataUrl, libFace.dataUrl);
  assert.equal(libStillCached.images.catalog, undefined);

  controller.invalidateSnapshots();
  assert.deepEqual(
    await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, { ...rect, width: 920 }),
    { images: {}, cancelAnimation: true },
  );

  // Zero live captures ever executed on any page turn.
  assert.deepEqual(capturedViews, []);
  assert.deepEqual(capturedNativeRects, []);
});

test("embedded views controller enforces snapshot LRU byte budget and 6-entry cap without live capture", async () => {
  const face = (tag: string, len = 40) => ({
    dataUrl: "data:image/bmp;base64," + tag.repeat(len),
    width: 800,
    height: 600,
    offsetX: 0,
    offsetY: 0,
  });
  const rect = { x: 0, y: 0, width: 800, height: 600 };
  let capturePageCalls = 0;
  const makeController = (maxSnapshotCacheBytes?: number) => createEmbeddedViewsController({
    views: null,
    bridge: {
      invoke: async <T,>() => undefined as T,
      onEvent: () => () => undefined,
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      setPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      onPreferencesChange: () => () => undefined,
      capturePage: async () => {
        capturePageCalls += 1;
        return { dataUrl: "data:image/bmp;base64,UNEXPECTED", width: 800, height: 600, bounds: rect };
      },
    },
    activePageRef: { current: "catalog" },
    pendingFocusRef: { current: null },
    resolveSlot: (id) => ({ pageId: id, kind: "native" }),
    resolveTool: () => undefined,
    viewIdForPage: (id) => id,
    computeBounds: () => rect,
    getSnapshotContext: () => ({ theme: "day", windowFrame: "book", locale: "zh-CN", dpr: 2 }),
    getViewportSize: () => ({ width: 1200, height: 800 }),
    ...(maxSnapshotCacheBytes !== undefined && { maxSnapshotCacheBytes }),
    onStateChange: () => undefined,
    formatViewError: (k) => k,
  });

  // 1. Byte budget (140 bytes fits 2 entries of ~62 bytes): hitting "catalog" refreshes LRU so "settings" is evicted by "about".
  const budgeted = makeController(140);
  const cat = face("A"), set = face("B"), abt = face("C");
  budgeted.rememberSnapshot("catalog", cat);
  budgeted.rememberSnapshot("settings", set);
  const hitCatalog = await budgeted.captureForTurn({ ids: ["catalog", "settings"], targetId: "settings", forward: true }, rect);
  assert.equal(hitCatalog.images.catalog?.dataUrl, cat.dataUrl);
  budgeted.rememberSnapshot("about", abt);
  const fromSettings = await budgeted.captureForTurn({ ids: ["settings", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.deepEqual(fromSettings, { images: {}, cancelAnimation: true });
  const fromAbout = await budgeted.captureForTurn({ ids: ["about", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.equal(fromAbout.images.about?.dataUrl, abt.dataUrl);
  assert.equal(fromAbout.images.catalog?.dataUrl, cat.dataUrl);

  // 2. Entry count cap (6 entries): adding a 7th page evicts the oldest entry.
  const capped = makeController();
  for (let i = 1; i <= 7; i += 1) {
    capped.rememberSnapshot(`page-${i}`, face(String(i), 8));
  }
  assert.deepEqual(
    await capped.captureForTurn({ ids: ["page-1", "page-2"], targetId: "page-2", forward: true }, rect),
    { images: {}, cancelAnimation: true },
  );
  const page2Hit = await capped.captureForTurn({ ids: ["page-2", "page-7"], targetId: "page-7", forward: false }, rect);
  assert.equal(page2Hit.cancelAnimation, undefined);
  assert.equal(page2Hit.images["page-2"]?.dataUrl, face("2", 8).dataUrl);
  assert.equal(page2Hit.images["page-7"]?.dataUrl, face("7", 8).dataUrl);
  assert.equal(capturePageCalls, 0);
});

test("reclaiming or forgetting a view invalidates only its cached snapshots without triggering capture", async () => {
  const rect = { x: 0, y: 0, width: 800, height: 600 };
  let viewCaptureCalls = 0;
  let pageCaptureCalls = 0;
  const tools = [{ id: "hikoo.library", embeddedUrl: "https://example.test/library" }];
  const activePageRef = { current: "library" };
  const controller = createEmbeddedViewsController({
    views: {
      mount: async ({ id, url }) => ({ id, url }),
      show: async () => {},
      hide: async () => {},
      dispose: async () => {},
      setBounds: async () => {},
      capture: async () => {
        viewCaptureCalls += 1;
        return null;
      },
    },
    bridge: {
      invoke: async <T,>() => undefined as T,
      onEvent: () => () => undefined,
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      setPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      onPreferencesChange: () => () => undefined,
      capturePage: async () => {
        pageCaptureCalls += 1;
        return null;
      },
    },
    activePageRef,
    pendingFocusRef: { current: null },
    resolveSlot: (id) => ({ pageId: id, kind: id === "library" ? "plugin" : "builtin" }),
    resolveTool: (entries, id) => entries.find((entry) => entry.id === `hikoo.${id}`),
    viewIdForPage: (id) => id,
    computeBounds: () => rect,
    getSnapshotContext: () => ({ theme: "day", windowFrame: "book", locale: "zh-CN", dpr: 2 }),
    onStateChange: () => undefined,
    formatViewError: (k) => k,
  });

  await controller.syncActive("library", tools);
  controller.rememberSnapshot("library", { dataUrl: "data:image/png;base64,LIB", width: 800, height: 600, offsetX: 0, offsetY: 0 });
  controller.rememberSnapshot("catalog", { dataUrl: "data:image/png;base64,CAT", width: 800, height: 600, offsetX: 0, offsetY: 0 });
  const beforeReclaim = await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.equal(beforeReclaim.images.library?.dataUrl, "data:image/png;base64,LIB");
  assert.equal(beforeReclaim.images.catalog?.dataUrl, "data:image/png;base64,CAT");

  controller.handleViewStateEvent({ id: "library", state: "reclaimed", hash: "#tab=all" });
  assert.deepEqual(
    await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, rect),
    { images: {}, cancelAnimation: true },
  );
  const catalogStillCached = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(catalogStillCached.images.catalog?.dataUrl, "data:image/png;base64,CAT");
  assert.equal(catalogStillCached.images.library, undefined);
  assert.equal(viewCaptureCalls, 0);
  assert.equal(pageCaptureCalls, 0);
});

test("switching bookmarks skips redundant views.hide for already hidden views while still disposing stale hidden views", async () => {
  const activePageRef = { current: "A" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const tools = ["A", "B", "C", "D"].map((id) => ({ id, embeddedUrl: `https://example.test/${id}` }));
  const hidden: string[] = [];
  const disposed: string[] = [];
  const controller = createEmbeddedViewsController({
    views: {
      mount: async ({ id, url }) => ({ id, url }),
      show: async () => {},
      hide: async (id) => { hidden.push(id); },
      dispose: async (id) => { disposed.push(id); },
      setBounds: async () => {},
      capture: async () => null,
    },
    bridge: null,
    activePageRef,
    pendingFocusRef,
    resolveSlot: (pageId) => ({ pageId, kind: "plugin" }),
    resolveTool: (entries, id) => entries.find((entry) => entry.id === id),
    viewIdForPage: (id) => id,
    computeBounds: () => null,
    onStateChange: () => {},
    formatViewError: (kind) => kind,
  });
  const go = (id: string, list = tools) => {
    activePageRef.current = id;
    return controller.syncActive(id, list);
  };

  // Mount A, B, C, D and settle on A (so B/C/D are mounted & hidden, only A is visible).
  await go("B");
  await go("C");
  await go("D");
  await go("A");
  assert.deepEqual(controller.getMountedViewIds().sort(), ["A", "B", "C", "D"]);
  assert.equal(controller.getVisibleViewId(), "A");

  // Switch A -> B: must call views.hide ONLY once for A (skipping C/D and double-hide of A).
  hidden.length = 0;
  await go("B");
  assert.deepEqual(hidden, ["A"]);
  assert.equal(controller.getVisibleViewId(), "B");

  // hideAll hides only the currently visible view B; a repeat hideAll issues 0 hide IPC calls.
  hidden.length = 0;
  await controller.hideAll();
  assert.deepEqual(hidden, ["B"]);
  hidden.length = 0;
  await controller.hideAll();
  assert.deepEqual(hidden, []);

  // A hidden view marked stale (e.g. visible -> stale -> hidden by unresponsive) must still dispose on next switch.
  await go("A");
  const updatedTools = tools.map((t) => (t.id === "A" ? { ...t, embeddedUrl: "https://example.test/A?v=2" } : t));
  await controller.pruneStale(updatedTools);
  hidden.length = 0;
  disposed.length = 0;
  controller.handleViewStateEvent({ id: "A", state: "unresponsive" });
  assert.deepEqual(hidden, ["A"]);
  assert.equal(controller.getVisibleViewId(), null);
  await go("B", updatedTools);
  assert.deepEqual(disposed, ["A"]);
  assert.ok(!controller.getMountedViewIds().includes("A"));
});

test("hideView still hides a view whose views.show is in-flight and retries after a failed hide IPC", async () => {
  const activePageRef = { current: "A" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const tools = ["A", "B"].map((id) => ({ id, embeddedUrl: `https://example.test/${id}` }));
  const hidden: string[] = [];
  let showAEntered!: () => void;
  let resolveShowA!: () => void;
  const showAWaiting = new Promise<void>((resolve) => { showAEntered = resolve; });
  const showAGate = new Promise<void>((resolve) => { resolveShowA = resolve; });
  let failNextHideA = false;
  const controller = createEmbeddedViewsController({
    views: {
      mount: async ({ id, url }) => ({ id, url }),
      show: async (id) => {
        if (id === "A") {
          showAEntered();
          await showAGate;
        }
      },
      hide: async (id) => {
        hidden.push(id);
        if (id === "A" && failNextHideA) {
          failNextHideA = false;
          throw new Error("transient hide failure");
        }
      },
      dispose: async () => {},
      setBounds: async () => {},
      capture: async () => null,
    },
    bridge: null,
    activePageRef,
    pendingFocusRef,
    resolveSlot: (pageId) => ({ pageId, kind: "plugin" }),
    resolveTool: (entries, id) => entries.find((entry) => entry.id === id),
    viewIdForPage: (id) => id,
    computeBounds: () => null,
    onStateChange: () => {},
    formatViewError: (kind) => kind,
  });

  // Start showing A, pause mid-show, then switch rapidly to B: A must be hidden.
  const pendingA = controller.syncActive("A", tools);
  await showAWaiting;
  activePageRef.current = "B";
  await controller.syncActive("B", tools);
  assert.deepEqual(hidden, ["A"]);
  resolveShowA();
  await pendingA;
  assert.deepEqual(hidden, ["A"]);
  assert.equal(controller.getVisibleViewId(), "B");

  // If views.hide fails while the view remains mounted, shownViews restores it so the next hideAll retries.
  const f = createEmbeddedViewsController({
    views: {
      mount: async ({ id, url }) => ({ id, url }),
      show: async () => {},
      hide: async (id) => {
        hidden.push(id);
        if (id === "A" && failNextHideA) {
          failNextHideA = false;
          throw new Error("hide ipc failed");
        }
      },
      dispose: async () => {},
      setBounds: async () => {},
      capture: async () => null,
    },
    bridge: null,
    activePageRef: { current: "A" },
    pendingFocusRef: { current: null },
    resolveSlot: (pageId) => ({ pageId, kind: "plugin" }),
    resolveTool: (entries, id) => entries.find((entry) => entry.id === id),
    viewIdForPage: (id) => id,
    computeBounds: () => null,
    onStateChange: () => {},
    formatViewError: (kind) => kind,
  });
  await f.syncActive("A", tools);
  hidden.length = 0;
  failNextHideA = true;
  await f.hideAll();
  assert.deepEqual(hidden, ["A"]);
  await f.hideAll();
  assert.deepEqual(hidden, ["A", "A"]);
  await f.hideAll();
  assert.deepEqual(hidden, ["A", "A"]);
});

test("notification navigation delivers written-chat focus across cold start, in-flight switch, and shared written-groups view", async () => {
  const MAIN_VIEW = "plugin-hikoo-as-ai-has-written";
  const activePageRef = { current: "market" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const tools = [
    { id: "hikoo.market", embeddedUrl: "https://example.test/market" },
    { id: "hikoo.as-ai-has-written", embeddedUrl: "https://example.test/written" },
  ];
  const mountedUrls = new Map<string, string>();
  const finishMount = new Map<string, () => void>();
  const dispatched: Array<{ visibleView: string | null; payload: unknown }> = [];
  const noop = async () => {};

  const controller = createEmbeddedViewsController({
    views: {
      mount: ({ id, url }) => new Promise((resolve) => {
        mountedUrls.set(id, url);
        finishMount.set(id, () => resolve({ id, url }));
      }),
      show: noop,
      hide: noop,
      dispose: noop,
      setBounds: noop,
      capture: async () => null,
    },
    bridge: {
      invoke: async (method: string, payload: unknown) => {
        if (method === "shell.dispatchFocus") {
          dispatched.push({ visibleView: controller.getVisibleViewId(), payload });
        }
      },
    } as UiBridge,
    activePageRef,
    pendingFocusRef,
    resolveSlot: (pageId) => {
      if (pageId === "written-chat") return { pageId, kind: "main-section", section: "chat" };
      if (pageId === "written-groups") return { pageId, kind: "main-section", section: "groups" };
      return { pageId, kind: "plugin" };
    },
    resolveTool: (entries, pageId) =>
      pageId.startsWith("written-")
        ? entries.find((entry) => entry.id === "hikoo.as-ai-has-written")
        : entries.find((entry) => entry.id === `hikoo.${pageId}`),
    viewIdForPage: (pageId) => (pageId.startsWith("written-") ? MAIN_VIEW : pageId),
    computeBounds: () => null,
    onStateChange: () => {},
    formatViewError: (kind) => kind,
  });

  // 1) Start on non-written tab ("market").
  const mountMarket = controller.syncActive("market", tools);
  finishMount.get("market")!();
  await mountMarket;
  assert.equal(controller.getVisibleViewId(), "market");

  // 2) Cold start written-chat from a group-idle notification; while mount is in-flight,
  //    a newer secretary notification arrives -> must not dispatch early, and delivers the latest secretaryId once visible.
  const firstFocus: ShellFocusPayload = { pageId: "written-chat", section: "chat", workspaceId: "ws-idle-1" };
  pendingFocusRef.current = firstFocus;
  activePageRef.current = "written-chat";
  const coldSync = controller.syncActive("written-chat", tools);
  await new Promise(setImmediate);
  const initialHash = new URL(mountedUrls.get(MAIN_VIEW)!).hash;
  assert.deepEqual(
    Object.fromEntries(new URLSearchParams(initialHash.slice("#embedded?".length))),
    { section: "chat", workspaceId: "ws-idle-1" },
  );
  assert.deepEqual(dispatched, []);

  const newerFocus: ShellFocusPayload = { pageId: "written-chat", section: "chat", secretaryId: "sec-alert-2" };
  assert.equal(await controller.dispatchFocusForPage("written-chat", newerFocus), false);
  assert.equal(pendingFocusRef.current, newerFocus);

  finishMount.get(MAIN_VIEW)!();
  await coldSync;
  assert.equal(controller.getVisibleViewId(), MAIN_VIEW);
  assert.equal(pendingFocusRef.current, null);
  assert.deepEqual(dispatched, [{
    visibleView: MAIN_VIEW,
    payload: { ...newerFocus, targetViewId: MAIN_VIEW },
  }]);

  // 3) Already mounted on shared written-groups view -> switch to written-chat via notification during page turn.
  activePageRef.current = "written-groups";
  await controller.syncActive("written-groups", tools);
  dispatched.length = 0;

  const groupNav: ShellFocusPayload = { pageId: "written-chat", section: "chat", workspaceId: "ws-alert-3" };
  controller.setPageTurnInFlight(true);
  await controller.hideAll();
  assert.equal(await controller.dispatchFocusForPage("written-chat", groupNav), false);
  assert.equal(pendingFocusRef.current, groupNav);

  controller.setPageTurnInFlight(false);
  activePageRef.current = "written-chat";
  await controller.syncActive("written-chat", tools);
  assert.equal(pendingFocusRef.current, null);
  assert.deepEqual(dispatched, [{
    visibleView: MAIN_VIEW,
    payload: { ...groupNav, targetViewId: MAIN_VIEW },
  }]);
});
