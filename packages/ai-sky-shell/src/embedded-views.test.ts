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

test("captureForTurn captures only the leaving page (native or embedded), caches it for backward turns, and invalidates on theme/size/dpr changes", async () => {
  const activePageRef = { current: "catalog" };
  const pendingFocusRef = { current: null as ShellFocusPayload | null };
  const ctx = { theme: "day", windowFrame: "book", locale: "zh-CN", dpr: 2 };
  const capturedViews: string[] = [];
  const capturedNativeRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  let nativeShot: { dataUrl: string; width: number; height: number; bounds?: { x: number; y: number; width: number; height: number } } | null =
    { dataUrl: "data:image/png;base64,CAT", width: 800, height: 600, bounds: { x: 10, y: 20, width: 800, height: 600 } };
  let viewShot: { dataUrl: string; width: number; height: number } | null =
    { dataUrl: "data:image/png;base64,LIB", width: 800, height: 600 };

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
        return viewShot;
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
        return nativeShot;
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

  // 1. Forward from native "catalog" -> embedded "library": captures ONLY leaving "catalog" via capturePage.
  const first = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(first.cancelAnimation, undefined);
  assert.equal(first.images.catalog?.dataUrl, "data:image/png;base64,CAT");
  assert.equal(first.images.library, undefined);
  assert.deepEqual(capturedNativeRects, [{ x: 11, y: 21, width: 799, height: 599 }]);
  assert.deepEqual(capturedViews, []);

  // Settle on embedded "library"
  controller.setPageTurnInFlight(false);
  activePageRef.current = "library";
  await controller.syncActive("library", tools);

  // 2. Backward from embedded "library" -> native "catalog": captures leaving "library" via views.capture,
  //    and reuses cached "catalog" bitmap WITHOUT calling capturePage again!
  const back = await controller.captureForTurn({ ids: ["library", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.equal(back.cancelAnimation, undefined);
  assert.equal(back.images.library?.dataUrl, "data:image/png;base64,LIB");
  assert.equal(back.images.catalog?.dataUrl, "data:image/png;base64,CAT");
  assert.deepEqual(capturedViews, ["library"]);
  assert.equal(capturedNativeRects.length, 1);

  // 3. Forward from native "catalog" -> embedded "library" reuses cached "library" snapshot underneath!
  controller.setPageTurnInFlight(false);
  activePageRef.current = "catalog";
  await controller.syncActive("catalog", tools);
  const forwardAgain = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(forwardAgain.images.library?.dataUrl, "data:image/png;base64,LIB");
  assert.equal(forwardAgain.images.catalog?.dataUrl, "data:image/png;base64,CAT");

  // 4. Theme change invalidates cache automatically.
  ctx.theme = "night";
  const afterTheme = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(afterTheme.images.library, undefined);
  assert.equal(afterTheme.images.catalog?.dataUrl, "data:image/png;base64,CAT");

  // 5. Capture failure degrades cleanly to cancelAnimation: true.
  nativeShot = null;
  const failed = await controller.captureForTurn({ ids: ["catalog", "library"], targetId: "library", forward: true }, rect);
  assert.equal(failed.cancelAnimation, true);
  assert.equal(failed.images.catalog, undefined);
});

test("embedded views controller enforces snapshot LRU byte budget and evicts oldest bitmaps", async () => {
  const shots: Record<string, string> = {
    catalog: "data:image/bmp;base64," + "A".repeat(40),
    settings: "data:image/bmp;base64," + "B".repeat(40),
    about: "data:image/bmp;base64," + "C".repeat(40),
  };
  let active = "catalog";
  const rect = { x: 0, y: 0, width: 800, height: 600 };
  const controller = createEmbeddedViewsController({
    views: null,
    bridge: {
      invoke: async <T,>() => undefined as T,
      onEvent: () => () => undefined,
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      setPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
      onPreferencesChange: () => () => undefined,
      capturePage: async () => ({ dataUrl: shots[active]!, width: 800, height: 600, bounds: rect }),
    },
    activePageRef: { current: "catalog" },
    pendingFocusRef: { current: null },
    resolveSlot: (id) => ({ pageId: id, kind: "native" }),
    resolveTool: () => undefined,
    viewIdForPage: (id) => id,
    computeBounds: () => rect,
    getSnapshotContext: () => ({ theme: "day", windowFrame: "book", locale: "zh-CN", dpr: 2 }),
    getViewportSize: () => ({ width: 1200, height: 800 }),
    // Budget fits at most 2 entries (each ~62 chars), forcing LRU eviction on the 3rd page.
    maxSnapshotCacheBytes: 140,
    onStateChange: () => undefined,
    formatViewError: (k) => k,
  });

  // Leave catalog -> cached (62 bytes)
  active = "catalog";
  await controller.captureForTurn({ ids: ["catalog", "settings"], targetId: "settings", forward: true }, rect);
  // Leave settings -> cached (124 bytes <= 140)
  active = "settings";
  await controller.captureForTurn({ ids: ["settings", "about"], targetId: "about", forward: true }, rect);
  // Leave about -> adding 62 bytes exceeds 140, evicting oldest ("catalog")
  active = "about";
  const backToCatalog = await controller.captureForTurn({ ids: ["about", "catalog"], targetId: "catalog", forward: false }, rect);
  // Target "catalog" was still present before storing "about"
  assert.equal(backToCatalog.images.catalog?.dataUrl, shots.catalog);
  // After storing "about", "settings" (oldest after catalog hit bumped catalog) should be evicted!
  active = "catalog";
  const toSettings = await controller.captureForTurn({ ids: ["catalog", "settings"], targetId: "settings", forward: false }, rect);
  assert.equal(toSettings.images.settings, undefined);
});

test("embedded views controller discards stale in-flight capture after invalidation or theme switch (B13)", async () => {
  const rect = { x: 0, y: 0, width: 800, height: 600 };
  let theme: "day" | "night" = "day";
  let resolveSlowDayCapture!: (val: { dataUrl: string; width: number; height: number; bounds: typeof rect }) => void;
  let captureCount = 0;

  const controller = createEmbeddedViewsController({
    views: null,
    bridge: {
      invoke: async <T,>() => undefined as T,
      onEvent: () => () => undefined,
      getPreferences: async () => ({ locale: "zh-CN", theme, density: "compact", motion: "system" }),
      setPreferences: async () => ({ locale: "zh-CN", theme, density: "compact", motion: "system" }),
      onPreferencesChange: () => () => undefined,
      capturePage: async () => {
        captureCount += 1;
        if (captureCount === 1) {
          return new Promise((resolve) => {
            resolveSlowDayCapture = resolve;
          });
        }
        return { dataUrl: `data:image/bmp;base64,NIGHT_${captureCount}`, width: 800, height: 600, bounds: rect };
      },
    },
    activePageRef: { current: "catalog" },
    pendingFocusRef: { current: null },
    resolveSlot: (id) => ({ pageId: id, kind: "native" }),
    resolveTool: () => undefined,
    viewIdForPage: (id) => id,
    computeBounds: () => rect,
    getSnapshotContext: () => ({ theme, windowFrame: "book", locale: "zh-CN", dpr: 2 }),
    getViewportSize: () => ({ width: 1200, height: 800 }),
    onStateChange: () => undefined,
    formatViewError: (k) => k,
  });

  // 1. Start day capture A -> B (in flight)
  const slowDayPromise = controller.captureForTurn({ ids: ["catalog", "settings"], targetId: "settings", forward: true }, rect);
  // 2. Switch to night theme and invalidate before day capture resolves
  theme = "night";
  controller.invalidateSnapshots();
  // 3. Complete night capture A -> C cleanly
  const nightTurn = await controller.captureForTurn({ ids: ["catalog", "about"], targetId: "about", forward: true }, rect);
  assert.equal(nightTurn.images.catalog?.dataUrl, "data:image/bmp;base64,NIGHT_2");
  // 4. Late day capture finally resolves — must be discarded and NOT overwrite night cache!
  resolveSlowDayCapture({ dataUrl: "data:image/bmp;base64,STALE_DAY_1", width: 800, height: 600, bounds: rect });
  const staleRes = await slowDayPromise;
  assert.equal(staleRes.cancelAnimation, true);
  // 5. Turning back C -> A must hit NIGHT_2, never STALE_DAY_1
  const backToA = await controller.captureForTurn({ ids: ["about", "catalog"], targetId: "catalog", forward: false }, rect);
  assert.equal(backToA.images.catalog?.dataUrl, "data:image/bmp;base64,NIGHT_2");
});
