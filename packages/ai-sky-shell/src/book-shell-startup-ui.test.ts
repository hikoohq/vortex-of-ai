import * as assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  type ShellViewsBridge,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import {
  FakeElement,
  flushMicrotasks,
  withFakeDom,
} from "./test/feedback-ui-fixture.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface LoadedBookShellModule {
  BookShellApp: ComponentType<{ views: ShellViewsBridge | null }>;
  CatalogView: ComponentType<{
    active: boolean;
    tools: readonly unknown[];
    toolsLoaded?: boolean;
    resources: readonly unknown[];
    resourcesLoaded?: boolean;
    refreshKey?: number;
    hubError: string;
    onRefresh: () => void;
    onGotoPage: (pageId: string) => void;
    onOpenMarketInstalled: () => void;
    onOpenSettingsHarness: () => void;
    onOpenTool: (targetId: string) => void;
  }>;
  MCP_PREVIEW_CONCURRENCY: number;
  invokeSharedHarnessesList: (bridge: UiBridge) => Promise<{ harnesses?: unknown[]; adapters?: unknown[] }>;
  invalidateSharedHarnessesList: (bridge: UiBridge | null | undefined) => void;
  mapWithConcurrencySettled: <T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
    shouldContinue?: () => boolean,
  ) => Promise<Array<PromiseSettledResult<R>>>;
  SHELL_SLOTS: readonly { pageId: string }[];
  registerSkyI18n: () => void;
}

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

let loadedPromise: Promise<LoadedBookShellModule> | undefined;

function loadModule(): Promise<LoadedBookShellModule> {
  return (loadedPromise ??= (async () => {
    const {
      outputFiles: [bundle],
    } = await build({
      stdin: {
        contents: [
          'export { BookShellApp } from "./BookShellApp.tsx";',
          'export { CatalogView } from "./CatalogView.tsx";',
          'export { MCP_PREVIEW_CONCURRENCY, invokeSharedHarnessesList, invalidateSharedHarnessesList, mapWithConcurrencySettled } from "./book-shell-perf.ts";',
          'export { SHELL_SLOTS } from "./types.ts";',
          'export * from "./i18n.ts";',
        ].join("\n"),
        resolveDir: uiSrcDir,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      jsx: "automatic",
      write: false,
      plugins: [
        {
          name: "book-shell-test-imports",
          setup(builder) {
            builder.onResolve({ filter: /^@xterm\// }, () => ({ path: "xterm", namespace: "xterm-stub" }));
            builder.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/terminal$/ }, () => ({
              path: join(pkgRoot, "..", "ai-weaver-ui", "dist", "terminal", "index.js"),
            }));
            builder.onResolve({ filter: /^(?:react(?:-dom)?(?:\/|$)|@hikoo-core\/)/ }, ({ path }) => ({
              path: import.meta.resolve(path),
              external: true,
            }));
            builder.onLoad({ filter: /.*/, namespace: "xterm-stub" }, () => ({
              contents: "export class Terminal{}; export class FitAddon{}; export class WebLinksAddon{};",
              loader: "js",
            }));
          },
        },
      ],
    });
    const url = "data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64");
    const mod = (await import(url)) as LoadedBookShellModule;
    mod.registerSkyI18n();
    return mod;
  })());
}

function installBookShellDom(
  document: FakeElement["ownerDocument"],
  slotPageIds: readonly string[],
): {
  tabsByPage: Map<string, FakeElement>;
  panelsByPage: Map<string, FakeElement>;
  clickCatalogReturn: () => void;
  cleanup: () => void;
} {
  assert.ok(document);
  const g = globalThis as Record<string, unknown>;
  const prevCss = g.CSS;
  const prevMutationObserver = g.MutationObserver;
  g.CSS = { escape: (val: string) => val, supports: () => false };
  g.MutationObserver = class FakeMutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };

  const makeEl = (tag: string, id?: string, className?: string): FakeElement => {
    const el = document.createElement(tag);
    if (id) el.setAttribute("id", id);
    if (className) el.className = className;
    return el;
  };

  const workspace = makeEl("div", "workspace");
  const workArea = makeEl("div", "work-area", "work-area");
  const capabilityRail = makeEl("nav", "capability-rail");
  const capabilityTabs = makeEl("div", "capability-tabs");
  const capabilityRailFooter = makeEl("div", "capability-rail-footer");
  const capabilityPanels = makeEl("div", "capability-panels");
  const catalogReturn = makeEl("button", "catalog-return");
  const catalogReturnListeners: Array<() => void> = [];
  catalogReturn.addEventListener = ((type: string, fn: () => void) => {
    if (type === "click") catalogReturnListeners.push(fn);
  }) as typeof catalogReturn.addEventListener;
  catalogReturn.removeEventListener = ((type: string, fn: () => void) => {
    if (type !== "click") return;
    const idx = catalogReturnListeners.indexOf(fn);
    if (idx >= 0) catalogReturnListeners.splice(idx, 1);
  }) as typeof catalogReturn.removeEventListener;
  const catalogPanel = makeEl("section", "panel-catalog");
  const catalogContent = makeEl("div", "catalog-content");
  catalogPanel.appendChild(catalogContent);
  workArea.appendChild(catalogPanel);
  workArea.appendChild(capabilityPanels);
  capabilityRail.appendChild(capabilityTabs);
  capabilityRail.appendChild(capabilityRailFooter);
  workspace.appendChild(workArea);
  workspace.appendChild(capabilityRail);
  workspace.appendChild(catalogReturn);
  document.body.appendChild(workspace);

  const tabsByPage = new Map<string, FakeElement>();
  const panelsByPage = new Map<string, FakeElement>();
  const embeddedHosts = new Map<string, FakeElement>();
  const embeddedStaleSlots = new Map<string, FakeElement>();

  const populateNavSlots = () => {
    for (const id of slotPageIds) {
      if (!tabsByPage.has(id)) {
        const btn = makeEl("button", `tab-${id}`);
        btn.setAttribute("data-page", id);
        btn.setAttribute("data-page-id", id);
        btn.dataset.page = id;
        btn.dataset.pageId = id;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-controls", `panel-${id}`);
        btn.setAttribute("aria-selected", "false");
        capabilityTabs.appendChild(btn);
        tabsByPage.set(id, btn);
      }
      if (!panelsByPage.has(id)) {
        const panel = makeEl("section", `panel-${id}`, "capability-page");
        if (id === "cli-workbench") {
          panel.appendChild(makeEl("div", "cli-workbench-content"));
        } else if (id === "evaluation") {
          panel.appendChild(makeEl("div", "evaluation-coming-soon-content"));
        } else if (id === "feedback") {
          panel.appendChild(makeEl("div", "feedback-content"));
        } else if (id === "settings") {
          panel.appendChild(makeEl("div", "settings-content"));
        } else {
          const stale = makeEl("div", undefined, "hikoo-embed-stale-slot");
          stale.setAttribute("data-embedded-stale", id);
          const host = makeEl("div", undefined, "book-embedded-page-body");
          host.setAttribute("data-embedded-host", id);
          panel.appendChild(stale);
          panel.appendChild(host);
          embeddedStaleSlots.set(id, stale);
          embeddedHosts.set(id, host);
        }
        capabilityPanels.appendChild(panel);
        panelsByPage.set(id, panel);
      }
    }
  };

  Object.defineProperty(capabilityTabs, "innerHTML", {
    get: () => "",
    set: () => {
      populateNavSlots();
    },
    configurable: true,
  });
  Object.defineProperty(capabilityPanels, "innerHTML", {
    get: () => "",
    set: () => {
      populateNavSlots();
    },
    configurable: true,
  });

  const patchElementHelpers = (el: FakeElement) => {
    const anyEl = el as unknown as Record<string, unknown>;
    if (typeof anyEl.append !== "function") {
      anyEl.append = (...nodes: FakeElement[]) => {
        for (const n of nodes) el.appendChild(n);
      };
    }
    if (typeof anyEl.remove !== "function") {
      anyEl.remove = () => {
        if (el.parentNode) el.parentNode.removeChild(el);
      };
    }
  };

  const origCreate = document.createElement.bind(document);
  document.createElement = ((tag: string) => {
    const el = origCreate(tag);
    patchElementHelpers(el);
    return el;
  }) as typeof document.createElement;
  patchElementHelpers(document.documentElement);
  patchElementHelpers(document.body);
  for (const el of document.body.findAll(() => true)) patchElementHelpers(el);

  const querySelectorAllImpl = (root: FakeElement, selector: string): FakeElement[] => {
    const hostMatch = selector.match(/^\[data-embedded-host="([^"]+)"\]$/);
    if (hostMatch) {
      const hit = embeddedHosts.get(hostMatch[1]!);
      return hit ? [hit] : [];
    }
    const staleMatch = selector.match(/^\[data-embedded-stale="([^"]+)"\]$/);
    if (staleMatch) {
      const hit = embeddedStaleSlots.get(staleMatch[1]!);
      return hit ? [hit] : [];
    }
    if (selector === ".work-area") return [workArea];
    if (selector === ".sky-bookmark-dot") {
      return root.findAll((el) => el.classList.contains("sky-bookmark-dot"));
    }
    if (selector === ".page-turn-stage") {
      return root.findAll((el) => el.classList.contains("page-turn-stage"));
    }
    if (selector === '[aria-selected="true"]') {
      return root.findAll((el) => el.getAttribute("aria-selected") === "true");
    }
    if (selector.startsWith("#")) {
      const id = selector.slice(1).split(/\s+/)[0]!;
      return root.findAll((el) => el.getAttribute("id") === id);
    }
    return [];
  };

  const patchQuery = (el: FakeElement) => {
    el.querySelectorAll = (selector: string) => querySelectorAllImpl(el, selector);
    el.querySelector = (selector: string) => querySelectorAllImpl(el, selector)[0] ?? null;
  };
  patchQuery(workspace);
  patchQuery(workArea);
  patchQuery(capabilityTabs);
  populateNavSlots();
  for (const btn of tabsByPage.values()) {
    patchElementHelpers(btn);
    patchQuery(btn);
  }

  Object.assign(document, {
    title: "",
    getElementById: (id: string) => document.body.findAll((el) => el.getAttribute("id") === id)[0] ?? null,
    querySelectorAll: (selector: string) => querySelectorAllImpl(document.body, selector),
    querySelector: (selector: string) => querySelectorAllImpl(document.body, selector)[0] ?? null,
  });

  return {
    tabsByPage,
    panelsByPage,
    clickCatalogReturn: () => {
      for (const fn of [...catalogReturnListeners]) fn();
    },
    cleanup: () => {
      if (prevCss === undefined) delete g.CSS;
      else g.CSS = prevCss;
      if (prevMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = prevMutationObserver;
    },
  };
}

function makeViewsBridge() {
  const mounted: Array<{ id: string; url: string }> = [];
  const shown: string[] = [];
  const hidden: string[] = [];
  const bridge: ShellViewsBridge = {
    async mount(options) {
      mounted.push({ id: options.id, url: options.url });
      return { id: options.id, url: options.url };
    },
    async setBounds() {},
    async show(id) {
      shown.push(id);
    },
    async hide(id) {
      hidden.push(id);
    },
    async dispose() {},
    async capture() {
      return null;
    },
  };
  return { bridge, mounted, shown, hidden };
}

describe("Wave 0 Item 1: BookShellApp startup decoupling, CatalogView hibernation, shared harnesses.list & bounded mcp.preview", () => {
  it("coalesces concurrent harnesses.list calls per bridge, clears on settle, and invalidates immediately on change", async () => {
    const { invokeSharedHarnessesList, invalidateSharedHarnessesList } = await loadModule();
    let calls = 0;
    const d1 = createDeferred<{ harnesses: unknown[] }>();
    const d2 = createDeferred<{ harnesses: unknown[] }>();
    const bridge: UiBridge = {
      platform: "darwin",
      invoke: async <T,>(method: string) => {
        if (method === "harnesses.list") {
          calls += 1;
          return (calls === 1 ? d1.promise : d2.promise) as Promise<T>;
        }
        return {} as T;
      },
      onEvent: () => () => undefined,
      getPreferences: async () => DEFAULT_UI_PREFERENCES,
      setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
      onPreferencesChange: () => () => undefined,
      chooseDirectory: async () => null,
      chooseFile: async () => null,
      openExternal: async () => undefined,
    };

    // Concurrent calls share 1 in-flight request (2 -> 1).
    const pA = invokeSharedHarnessesList(bridge);
    const pB = invokeSharedHarnessesList(bridge);
    assert.equal(calls, 1);
    assert.equal(pA, pB);

    // Invalidating while R1 is still in flight forces a fresh R2 call.
    invalidateSharedHarnessesList(bridge);
    const pC = invokeSharedHarnessesList(bridge);
    assert.equal(calls, 2);
    assert.notEqual(pC, pA);

    d1.resolve({ harnesses: [{ id: "stale" }] });
    d2.resolve({ harnesses: [{ id: "fresh" }] });
    assert.deepEqual(await pA, { harnesses: [{ id: "stale" }] });
    assert.deepEqual(await pC, { harnesses: [{ id: "fresh" }] });
  });

  it("caps mcp.preview concurrency at 4 across 20 bindings and aborts superseded runs", async () => {
    const { MCP_PREVIEW_CONCURRENCY, mapWithConcurrencySettled } = await loadModule();
    assert.equal(MCP_PREVIEW_CONCURRENCY, 4);

    let inFlight = 0;
    let peakInFlight = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const results = await mapWithConcurrencySettled(items, MCP_PREVIEW_CONCURRENCY, async (idx) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      return idx * 2;
    });

    assert.equal(peakInFlight, 4, "peak concurrency must be capped at 4 (20 -> <=4)");
    assert.equal(results.length, 20);
    assert.equal(results[19]?.status, "fulfilled");

    // Superseded check stops claiming remaining items.
    let active = true;
    let started = 0;
    await mapWithConcurrencySettled(
      items,
      MCP_PREVIEW_CONCURRENCY,
      async () => {
        started += 1;
        active = false;
        await flushMicrotasks(2);
        return true;
      },
      () => active,
    );
    assert.ok(started <= MCP_PREVIEW_CONCURRENCY, `superseded run should not launch remaining items (started=${started})`);
  });

  it("does not invoke harnesses.list when CatalogView is inactive (active=false)", async () => {
    const { CatalogView } = await loadModule();
    let harnessesCalls = 0;
    const bridge: UiBridge = {
      platform: "darwin",
      invoke: async <T,>(method: string) => {
        if (method === "harnesses.list") {
          harnessesCalls += 1;
          return { harnesses: [], adapters: [] } as T;
        }
        return {} as T;
      },
      onEvent: () => () => undefined,
      getPreferences: async () => DEFAULT_UI_PREFERENCES,
      setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
      onPreferencesChange: () => () => undefined,
      chooseDirectory: async () => null,
      chooseFile: async () => null,
      openExternal: async () => undefined,
    };

    await withFakeDom(async ({ container }) => {
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: createElement(PaperToastProvider, {
                children: createElement(CatalogView, {
                  active: false,
                  tools: [],
                  toolsLoaded: true,
                  resources: [],
                  resourcesLoaded: true,
                  hubError: "",
                  onRefresh: () => {},
                  onGotoPage: () => {},
                  onOpenMarketInstalled: () => {},
                  onOpenSettingsHarness: () => {},
                  onOpenTool: () => {},
                }),
              }),
            }),
          );
          await flushMicrotasks();
        });
        assert.equal(harnessesCalls, 0, "inactive CatalogView must emit 0 harnesses.list calls");

        await act(async () => {
          root.render(
            createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: createElement(PaperToastProvider, {
                children: createElement(CatalogView, {
                  active: true,
                  tools: [],
                  toolsLoaded: true,
                  resources: [],
                  resourcesLoaded: true,
                  hubError: "",
                  onRefresh: () => {},
                  onGotoPage: () => {},
                  onOpenMarketInstalled: () => {},
                  onOpenSettingsHarness: () => {},
                  onOpenTool: () => {},
                }),
              }),
            }),
          );
          await flushMicrotasks();
        });
        assert.equal(harnessesCalls, 1, "activating CatalogView triggers exactly 1 harnesses.list call");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("resolves startup landing immediately on listTools+getPreferences without waiting for slow resources.list or plugin inventory, and emits 0 CatalogView harnesses.list on non-catalog landing", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installBookShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        const views = makeViewsBridge();
        const toolsDeferred = createDeferred<unknown[]>();
        const prefsDeferred = createDeferred<UiPreferences>();
        const resourcesDeferred = createDeferred<{ resources: unknown[] }>();
        const inventoryDeferred = createDeferred<{ plugins: unknown[] }>();
        let harnessesCalls = 0;
        const invokedMethods: string[] = [];

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            invokedMethods.push(method);
            if (method === "shell.listTools") return toolsDeferred.promise as Promise<T>;
            if (method === "throne.plugins.inventory") return inventoryDeferred.promise as Promise<T>;
            if (method === "harnesses.list") {
              harnessesCalls += 1;
              return { harnesses: [], adapters: [] } as T;
            }
            if (method === "throne.call") {
              const inner = (params as { method?: string } | undefined)?.method;
              if (inner === "resources.list") return resourcesDeferred.promise as Promise<T>;
              if (inner === "terminal.list") return { sessions: [] } as T;
            }
            if (method === "notifications.list") return { unreadCount: 0, items: [] } as T;
            if (method === "shell.overlay.state") return { available: false } as T;
            return {} as T;
          },
          onEvent: () => () => undefined,
          getPreferences: () => prefsDeferred.promise,
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(BookShellApp, { views: views.bridge }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          // All 4 startup requests must be launched concurrently right away.
          assert.ok(invokedMethods.includes("shell.listTools"));
          assert.ok(invokedMethods.includes("throne.plugins.inventory"));
          assert.ok(invokedMethods.includes("throne.call"));

          // Settle ONLY tools + prefs (landing = written-chat); leave resources.list & inventory pending!
          await act(async () => {
            toolsDeferred.resolve([
              {
                id: "hikoo.as-ai-has-written",
                title: "聊天",
                embeddedUrl: "http://127.0.0.1:4100/chat",
                modes: ["embedded", "standalone"],
              },
            ]);
            prefsDeferred.resolve({
              ...DEFAULT_UI_PREFERENCES,
              startupLanding: "last",
              lastPageId: "written-chat",
            });
            await flushMicrotasks(12);
          });

          assert.ok(
            views.mounted.some((m) => m.url.startsWith("http://127.0.0.1:4100/chat")) && views.shown.length > 0,
            "target bookmark view must mount immediately without waiting for slow resources.list or inventory",
          );
          assert.equal(harnessesCalls, 0, "non-catalog landing must emit 0 CatalogView harnesses.list calls");

          // Late-arriving resources and inventory settle independently without breaking page or calling CatalogView harnesses.list.
          await act(async () => {
            resourcesDeferred.resolve({ resources: [] });
            inventoryDeferred.resolve({ plugins: [] });
            await flushMicrotasks(10);
          });
          assert.equal(harnessesCalls, 0, "late resources/inventory must still emit 0 CatalogView harnesses.list while off catalog");
        } finally {
          await act(async () => {
            root.unmount();
          });
          dom.cleanup();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("preserves user pre-emptive navigation when user navigates before startup landing resolves", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installBookShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        const views = makeViewsBridge();
        const toolsDeferred = createDeferred<unknown[]>();
        const prefsDeferred = createDeferred<UiPreferences>();
        const listeners = new Map<string, Set<(payload: unknown) => void>>();
        const savedPrefs: Array<Partial<UiPreferences>> = [];

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "shell.listTools") return toolsDeferred.promise as Promise<T>;
            if (method === "throne.plugins.inventory") return { plugins: [] } as T;
            if (method === "throne.call") {
              const inner = (params as { method?: string } | undefined)?.method;
              if (inner === "resources.list") return { resources: [] } as T;
              if (inner === "terminal.list") return { sessions: [] } as T;
            }
            if (method === "notifications.list") return { unreadCount: 0, items: [] } as T;
            if (method === "shell.overlay.state") return { available: false } as T;
            return {} as T;
          },
          onEvent: (topic, handler) => {
            const set = listeners.get(topic) ?? new Set();
            set.add(handler);
            listeners.set(topic, set);
            return () => set.delete(handler);
          },
          getPreferences: () => prefsDeferred.promise,
          setPreferences: async (patch) => {
            savedPrefs.push(patch);
            return { ...DEFAULT_UI_PREFERENCES, ...patch };
          },
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(BookShellApp, { views: views.bridge }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          // User proactively navigates to settings BEFORE tools+prefs resolve.
          await act(async () => {
            for (const fn of listeners.get("shell.navigate") ?? []) fn({ pageId: "settings" });
            await flushMicrotasks(8);
          });

          // Now tools+prefs resolve pointing to written-chat.
          await act(async () => {
            toolsDeferred.resolve([
              {
                id: "hikoo.as-ai-has-written",
                title: "聊天",
                embeddedUrl: "http://127.0.0.1:4100/chat",
                modes: ["embedded"],
              },
            ]);
            prefsDeferred.resolve({
              ...DEFAULT_UI_PREFERENCES,
              startupLanding: "last",
              lastPageId: "written-chat",
            });
            await flushMicrotasks(12);
          });

          assert.equal(views.mounted.length, 0, "late startup landing must NOT pull user away from settings to written-chat");
          assert.equal(views.shown.length, 0, "late startup landing must NOT show written-chat over settings");
          assert.equal(
            dom.tabsByPage.get("settings")?.getAttribute("aria-selected"),
            "true",
            "settings must remain the selected active page",
          );
          assert.ok(
            savedPrefs.some((p) => p.lastPageId === "settings"),
            "pre-emptive navigation should persist settings as lastPageId",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
          dom.cleanup();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("shares in-flight harnesses.list between CatalogView & blocking dots, skips refreshKey bump on unchanged resources, caps mcp.preview at 4, and invalidates immediately on harnesses.changed", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installBookShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        const listeners = new Map<string, Set<(payload: unknown) => void>>();
        const emit = (topic: string, payload?: unknown) => {
          for (const fn of listeners.get(topic) ?? []) fn(payload);
        };

        // 20 MCP bindings + 1 identity bound to harness h-1.
        const mcpResources = Array.from({ length: 20 }, (_, i) => ({
          kind: "mcp",
          id: `mcp-${i}`,
          name: `MCP ${i}`,
          config: { type: "stdio", command: "node", args: [`server-${i}.js`] },
        }));
        const stableResources = [
          { kind: "harness", id: "h-1", name: "Claude", targetId: "claude-code-cli" },
          ...mcpResources,
          {
            kind: "identity",
            id: "id-1",
            name: "Dev",
            harness: "h-1",
            tools: mcpResources.map((m) => ({ kind: "mcp", id: m.id })),
          },
        ];

        let harnessesCalls = 0;
        let resourcesCalls = 0;
        let harnessesGranted = true;
        let activeHarnessesDeferred: Deferred<{ harnesses: unknown[]; adapters: unknown[] }> | null = null;
        let previewInFlight = 0;
        let peakPreviewInFlight = 0;
        let previewCompleted = 0;
        let resourcesShouldFail = false;

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "shell.listTools") {
              return [
                {
                  id: "hikoo.path-of-ai",
                  pluginId: "hikoo.path-of-ai",
                  name: "Path of AI",
                  version: "0.1.5",
                  modes: ["embedded"],
                  embeddedUrl: "vortex://hikoo.path-of-ai/0.1.5/index.html#embedded",
                },
              ] as T;
            }
            if (method === "throne.plugins.inventory") return { plugins: [] } as T;
            if (method === "harnessAccounts.list") return { accounts: [] } as T;
            if (method === "harnesses.list") {
              harnessesCalls += 1;
              if (activeHarnessesDeferred) {
                const pending = activeHarnessesDeferred;
                activeHarnessesDeferred = null;
                return pending.promise as Promise<T>;
              }
              return {
                harnesses: [{
                  id: "h-1",
                  name: "Claude",
                  targetId: "claude-code-cli",
                  entryPath: "/usr/local/bin/claude",
                  resolvedEntry: "/usr/local/bin/claude",
                  available: true,
                  granted: harnessesGranted,
                }],
                adapters: [],
              } as T;
            }
            if (method === "throne.call") {
              const p = params as { method?: string; params?: { mcpId?: string } } | undefined;
              if (p?.method === "resources.list") {
                resourcesCalls += 1;
                if (resourcesShouldFail) throw new Error("catalog backend down");
                return { resources: stableResources } as T;
              }
              if (p?.method === "mcp.preview") {
                previewInFlight += 1;
                peakPreviewInFlight = Math.max(peakPreviewInFlight, previewInFlight);
                await new Promise((r) => setTimeout(r, 1));
                previewInFlight -= 1;
                previewCompleted += 1;
                return { granted: p.params?.mcpId !== "mcp-19" } as T;
              }
              if (p?.method === "terminal.list") return { sessions: [] } as T;
            }
            if (method === "notifications.list") return { unreadCount: 0, items: [] } as T;
            if (method === "shell.overlay.state") return { available: false } as T;
            return {} as T;
          },
          onEvent: (topic, handler) => {
            const set = listeners.get(topic) ?? new Set();
            set.add(handler);
            listeners.set(topic, set);
            return () => set.delete(handler);
          },
          getPreferences: async () => ({
            ...DEFAULT_UI_PREFERENCES,
            startupLanding: "catalog",
            windowFrame: "borderless",
          }),
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(BookShellApp, { views: null }),
                }),
              }),
            );
            await flushMicrotasks(12);
          });
          await act(async () => {
            for (let i = 0; i < 50 && previewCompleted < 20; i += 1) {
              await new Promise((r) => setTimeout(r, 10));
            }
            await flushMicrotasks(12);
          });

          // Peak mcp.preview concurrency across 20 bindings must be capped at <= 4.
          assert.equal(previewCompleted, 20);
          assert.ok(peakPreviewInFlight > 0 && peakPreviewInFlight <= 4, `mcp.preview peak concurrency must be <=4, got ${peakPreviewInFlight}`);
          const settingsTab = dom.tabsByPage.get("settings");
          const pathTab = dom.tabsByPage.get("plugin-hikoo-path-of-ai");
          assert.ok(settingsTab?.querySelector(".sky-bookmark-dot"), "mcp-19 granted=false must surface settings blocking dot");
          assert.equal(pathTab?.querySelector(".sky-bookmark-dot"), null, "path blocking dot must start absent when harness is granted");

          // Unchanged resources.list on opendata.changed must NOT bump refreshKey or trigger extra harnesses.list.
          const harnessesBeforeNoop = harnessesCalls;
          await act(async () => {
            emit("opendata.changed", { kind: "identity" });
            await new Promise((r) => setTimeout(r, 520));
          });
          assert.equal(harnessesCalls, harnessesBeforeNoop, "unchanged resources.list must trigger 0 extra harnesses.list calls");

          // harnesses.changed while a stale harnesses.list is in flight must immediately invalidate and re-fetch fresh status.
          const staleInFlight = createDeferred<{ harnesses: unknown[]; adapters: unknown[] }>();
          activeHarnessesDeferred = staleInFlight;
          await act(async () => {
            emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {});
            await flushMicrotasks(4);
          });
          const callsAfterFirst = harnessesCalls;
          harnessesGranted = false;
          await act(async () => {
            emit("harnesses.changed", {});
            await new Promise((r) => setTimeout(r, 80));
            await flushMicrotasks(8);
          });
          assert.equal(harnessesCalls, callsAfterFirst + 1, "harnesses.changed must immediately issue a fresh harnesses.list instead of reusing stale in-flight request");
          assert.ok(pathTab?.querySelector(".sky-bookmark-dot"), "fresh harnesses.list granted=false must raise path blocking dot");
          // Resolving the stale first call late must NOT clear the fresh blocking dot.
          await act(async () => {
            staleInFlight.resolve({
              harnesses: [{
                id: "h-1",
                name: "Claude",
                targetId: "claude-code-cli",
                entryPath: "/usr/local/bin/claude",
                resolvedEntry: "/usr/local/bin/claude",
                available: true,
                granted: true,
              }],
              adapters: [],
            });
            await flushMicrotasks(8);
          });
          assert.ok(pathTab?.querySelector(".sky-bookmark-dot"), "stale harnesses.list resolution must not clobber fresh path blocking dot");
          assert.ok(settingsTab?.querySelector(".sky-bookmark-dot"), "stale harnesses.list resolution must not clobber fresh settings blocking dot");

          // BULL/B-12: overlapping syncBlockingDots rounds on the same shell instance must share the 4-slot cap.
          peakPreviewInFlight = 0;
          await act(async () => {
            emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {});
            emit("harnesses.changed", {});
            emit(HARNESS_ACCOUNTS_CHANGED_EVENT, {});
            await new Promise((r) => setTimeout(r, 120));
            await flushMicrotasks(12);
          });
          assert.ok(
            peakPreviewInFlight > 0 && peakPreviewInFlight <= 4,
            `overlapping refresh rounds must still cap mcp.preview peak concurrency at <=4, got ${peakPreviewInFlight}`,
          );

          // Failure on resources refresh marks dirty flag; returning to catalog flushes dirty flag and refetches.
          resourcesShouldFail = true;
          await act(async () => {
            emit("opendata.changed", { kind: "identity" });
            await new Promise((r) => setTimeout(r, 520));
          });

          const resBeforeReturn = resourcesCalls;
          resourcesShouldFail = false;
          await act(async () => {
            emit("shell.navigate", { pageId: "settings" });
            await flushMicrotasks(8);
          });
          await act(async () => {
            dom.clickCatalogReturn();
            await flushMicrotasks(12);
          });
          assert.ok(resourcesCalls > resBeforeReturn, "returning to catalog after failed resources.list must flush dirty flag and refetch");
        } finally {
          await act(async () => {
            root.unmount();
          });
          dom.cleanup();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
