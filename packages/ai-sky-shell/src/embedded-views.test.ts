import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { ShellFocusPayload } from "@hikoo-core/ai-law-contracts";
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
