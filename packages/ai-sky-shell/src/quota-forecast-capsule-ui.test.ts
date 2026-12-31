import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  CORE_QUOTA_CHANGED_EVENT,
  DEFAULT_UI_PREFERENCES,
  QUOTA_FORECAST_LOOKBACKS,
  SHELL_RUNTIME_CHANGED_EVENT,
  UNOBSERVED_QUOTA_AT,
  type ShellViewsBridge,
  type UiBridge,
  type UiPreferences,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import {
  FakeElement,
  flushMicrotasks,
  getReactProps,
  withFakeDom,
} from "./test/feedback-ui-fixture.js";

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

interface LoadedShellModule {
  BookShellApp: ComponentType<{ views: ShellViewsBridge | null }>;
  SHELL_SLOTS: readonly { pageId: string }[];
  registerSkyI18n: () => void;
}

let loadedPromise: Promise<LoadedShellModule> | undefined;

function loadModule(): Promise<LoadedShellModule> {
  return (loadedPromise ??= (async () => {
    const {
      outputFiles: [bundle],
    } = await build({
      stdin: {
        contents: [
          'export { BookShellApp } from "./BookShellApp.tsx";',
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
          name: "sky-quota-capsule-test-imports",
          setup(builder) {
            builder.onResolve({ filter: /^@xterm\// }, () => ({ path: "xterm", namespace: "xterm-stub" }));
            builder.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/terminal$/ }, () => ({
              path: "weaver-terminal",
              namespace: "xterm-stub",
            }));
            builder.onLoad({ filter: /.*/, namespace: "xterm-stub" }, () => ({
              contents: [
                "export class Terminal {};",
                "export class FitAddon {};",
                "export class WebLinksAddon {};",
                "export const terminalPalette = () => ({});",
                "export const TERMINAL_DEFAULT_FONT_SIZE = 13;",
                "export const clampTerminalFontSize = (n) => n;",
                "export const TerminalPanel = () => null;",
              ].join("\n"),
              loader: "js",
            }));
            builder.onResolve({ filter: /^(?:react(?:-dom)?(?:\/|$)|@hikoo-core\/)/ }, ({ path }) => ({
              path: import.meta.resolve(path),
              external: true,
            }));
          },
        },
      ],
    });
    const url = "data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64");
    const mod = (await import(url)) as LoadedShellModule;
    mod.registerSkyI18n();
    return mod;
  })());
}

function installShellDom(document: any, slotPageIds: readonly string[]) {
  const origCreate = document.createElement.bind(document);
  const patchEl = (el: FakeElement) => {
    const anyEl = el as unknown as Record<string, unknown>;
    if (typeof anyEl.append !== "function") {
      anyEl.append = (...nodes: FakeElement[]) => {
        for (const n of nodes) el.appendChild(n);
      };
    }
    return el;
  };
  document.createElement = (tag: string) => patchEl(origCreate(tag));
  patchEl(document.documentElement);
  patchEl(document.body);

  const makeEl = (tag: string, id?: string, className?: string): FakeElement => {
    const el = document.createElement(tag);
    if (id) el.setAttribute("id", id);
    if (className) el.className = className;
    return el;
  };

  const workspace = makeEl("div", "workspace", "workspace");
  const utilityBar = makeEl("div", "sky-utility-bar", "sky-utility-bar");
  const quotaSlot = makeEl("span", "sky-quota-forecast-slot", "sky-quota-forecast-slot");
  const catalogReturn = makeEl("button", "catalog-return", "catalog-return");
  catalogReturn.setAttribute("hidden", "");
  utilityBar.appendChild(quotaSlot);
  utilityBar.appendChild(catalogReturn);

  const stage = makeEl("div", "sky-content-stage", "sky-content-stage");
  const workArea = makeEl("main", "work-area", "work-area");
  const catalogPanel = makeEl("section", "panel-catalog");
  catalogPanel.appendChild(makeEl("div", "catalog-content"));
  const capabilityPanels = makeEl("div", "capability-panels");
  workArea.appendChild(catalogPanel);
  workArea.appendChild(capabilityPanels);
  stage.appendChild(workArea);

  const capabilityRail = makeEl("nav", "capability-rail");
  const capabilityTabs = makeEl("div", "capability-tabs");
  const capabilityRailFooter = makeEl("div", "capability-rail-footer");
  capabilityRail.appendChild(capabilityTabs);
  capabilityRail.appendChild(capabilityRailFooter);

  workspace.appendChild(utilityBar);
  workspace.appendChild(stage);
  workspace.appendChild(capabilityRail);
  document.body.appendChild(workspace);

  for (const id of slotPageIds) {
    const btn = makeEl("button", `tab-${id}`);
    btn.setAttribute("data-page", id);
    btn.setAttribute("data-page-id", id);
    capabilityTabs.appendChild(btn);
    const panel = makeEl("section", `panel-${id}`, "capability-page");
    if (id === "settings") panel.appendChild(makeEl("div", "settings-content"));
    else if (id === "feedback") panel.appendChild(makeEl("div", "feedback-content"));
    else if (id === "evaluation") panel.appendChild(makeEl("div", "evaluation-coming-soon-content"));
    else {
      const host = makeEl("div", undefined, "book-embedded-page-body");
      host.setAttribute("data-embedded-host", id);
      panel.appendChild(host);
    }
    capabilityPanels.appendChild(panel);
  }

  const queryAll = (root: FakeElement, selector: string): FakeElement[] => {
    if (selector === ".work-area") return [workArea];
    const hostMatch = /^\[data-embedded-host="([^"]+)"\]$/.exec(selector);
    if (hostMatch) return root.findAll((el) => el.getAttribute("data-embedded-host") === hostMatch[1]);
    const staleMatch = /^\[data-embedded-stale="([^"]+)"\]$/.exec(selector);
    if (staleMatch) return root.findAll((el) => el.getAttribute("data-embedded-stale") === staleMatch[1]);
    if (selector.startsWith("#")) {
      const id = selector.slice(1).split(/\s+/)[0]!;
      return root.findAll((el) => el.getAttribute("id") === id);
    }
    return [];
  };

  Object.assign(document, {
    title: "",
    getElementById: (id: string) => document.body.findAll((el: FakeElement) => el.getAttribute("id") === id)[0] ?? null,
    querySelector: (selector: string) => queryAll(document.body, selector)[0] ?? null,
    querySelectorAll: (selector: string) => queryAll(document.body, selector),
  });

  return { utilityBar, quotaSlot, catalogReturn };
}

describe("ai-sky-shell top-bar QuotaForecastCapsule placement, responsive yield & preference sync", () => {
  it("places #sky-quota-forecast-slot leftmost followed by #sky-runtime-slot before #catalog-return and yields on narrow viewports", () => {
    const html = readFileSync(join(pkgRoot, "desktop", "ui", "index.html"), "utf8");
    const utilityIdx = html.indexOf('id="sky-utility-bar"');
    const quotaIdx = html.indexOf('id="sky-quota-forecast-slot"');
    const runtimeIdx = html.indexOf('id="sky-runtime-slot"');
    const catalogIdx = html.indexOf('id="catalog-return"');
    const quotaEndIdx = html.indexOf("</span>", quotaIdx);
    const runtimeTagIdx = html.lastIndexOf("<span", runtimeIdx);
    const runtimeEndIdx = html.indexOf("</span>", runtimeIdx);
    const catalogTagIdx = html.lastIndexOf("<button", catalogIdx);
    assert.ok(utilityIdx > 0 && quotaIdx > utilityIdx, "index.html must include #sky-quota-forecast-slot inside #sky-utility-bar");
    assert.ok(runtimeIdx > quotaIdx && runtimeTagIdx > quotaEndIdx, "#sky-runtime-slot must follow #sky-quota-forecast-slot");
    assert.ok(catalogIdx > runtimeIdx && runtimeEndIdx > runtimeIdx && catalogTagIdx > runtimeEndIdx, "#sky-runtime-slot must appear immediately before #catalog-return");
    const quotaTagIdx = html.lastIndexOf("<span", quotaIdx);
    const beforeQuota = html.slice(utilityIdx, quotaTagIdx);
    assert.doesNotMatch(beforeQuota, /<(?:button|div|a|span)\b/i, "no sibling control should precede #sky-quota-forecast-slot in #sky-utility-bar");
    const betweenQuotaAndRuntime = html.slice(quotaEndIdx + "</span>".length, runtimeTagIdx);
    assert.equal(betweenQuotaAndRuntime.trim(), "", "no sibling control should sit between quota slot and #sky-runtime-slot");
    const betweenRuntimeAndCatalog = html.slice(runtimeEndIdx + "</span>".length, catalogTagIdx);
    assert.equal(betweenRuntimeAndCatalog.trim(), "", "no sibling control should sit between #sky-runtime-slot and #catalog-return");

    const css = readFileSync(join(pkgRoot, "desktop", "ui-src", "styles.css"), "utf8");
    const baseSlotMatch = /\.sky-quota-forecast-slot\s*\{\s*display:\s*inline-flex;/s.exec(css);
    const media64Match = /@media\s*\(max-width:\s*64rem\)/s.exec(css);
    assert.ok(
      baseSlotMatch && media64Match && media64Match.index > baseSlotMatch.index,
      "base .sky-quota-forecast-slot rule must precede @media (max-width: 64rem) so narrow yield wins cascade",
    );
    const media64Block = /@media\s*\(max-width:\s*64rem\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    assert.match(
      media64Block,
      /\.sky-quota-forecast-slot\s*\{\s*display:\s*none;\s*\}/s,
      "capsule slot must yield cleanly at <=64rem",
    );
    assert.doesNotMatch(media64Block, /\.sky-runtime-slot\s*\{[^}]*display:\s*none/, "runtime slot stays anchored when quota slot yields at <=64rem");
    // UX-P3-1: English wide titles yield the capsule cleanly at <=72rem
    const media72Block = /@media\s*\(max-width:\s*72rem\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    assert.match(
      media72Block,
      /:root:lang\(en\)\s+\.sky-quota-forecast-slot\s*\{\s*display:\s*none;\s*\}/s,
      "EN capsule slot must yield cleanly at <=72rem to protect window titles",
    );
    assert.doesNotMatch(media72Block, /\.sky-runtime-slot\s*\{[^}]*display:\s*none/, "runtime slot stays anchored when EN quota slot yields at <=72rem");
    // BEAR-01: <=55rem must not duplicate .sky-quota-forecast-slot { display: none; }
    const media55Match = /@media\s*\(max-width:\s*55rem\)\s*\{([\s\S]*?)\n\}/.exec(css);
    assert.ok(media55Match, "styles.css must contain @media (max-width: 55rem)");
    assert.doesNotMatch(
      media55Match[1] ?? "",
      /\.sky-quota-forecast-slot\s*\{\s*display:\s*none;/,
      "BEAR-01: <=55rem must not duplicate .sky-quota-forecast-slot hide rule",
    );
    // BEAR-01 + UX-P3-1: :has(#btn-sky-quota-forecast) title width deduction must live in >=64.01rem (non-EN) & >=72.01rem (EN), NOT 55.01rem
    const media5501Match = /@media\s*\(min-width:\s*55\.01rem\)\s*\{([\s\S]*?)\n\}/.exec(css);
    assert.ok(media5501Match, "styles.css must contain @media (min-width: 55.01rem)");
    assert.doesNotMatch(
      media5501Match[1] ?? "",
      /:has\(#btn-sky-quota-forecast\)/,
      "BEAR-01: 55.01rem media block must not deduct title width while capsule is hidden at 881-1024px",
    );
    assert.match(
      css,
      /@media\s*\(min-width:\s*64\.01rem\)\s*\{[\s\S]*?:has\(#btn-sky-quota-forecast\)\s+\.sp-window-title/s,
      "BEAR-01: non-EN title width deduction must align with min-width: 64.01rem",
    );
    assert.match(
      css,
      /@media\s*\(min-width:\s*72\.01rem\)\s*\{[\s\S]*?:lang\(en\)[\s\S]*?:has\(#btn-sky-quota-forecast\)\s+\.sp-window-title/s,
      "UX-P3-1: EN title width deduction must align with min-width: 72.01rem",
    );
  });

  it("mounts #btn-sky-quota-forecast leftmost before #catalog-return, reacts to gateway quota events, and syncs UiPreferences", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const now = Date.now();
    const min = 60_000;
    const hour = 60 * min;

    const codexSnap: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-local",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(now).toISOString(),
      windows: [
        { key: "5h", windowMinutes: 300, usedPercent: 35, resetsAt: new Date(now + 3 * hour).toISOString() },
      ],
      sampleHistory: {
        "5h": {
          kind: "percent",
          points: [
            { t: now - 30 * min, v: 27.5 },
            { t: now, v: 35 },
          ],
        },
      },
    };

    const g = globalThis as Record<string, unknown>;
    const prevCss = g.CSS;
    const prevMutationObserver = g.MutationObserver;
    g.CSS = { escape: (s: string) => s, supports: () => false };
    g.MutationObserver = class FakeMutationObserver {
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    };
    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN" };
        const prefListeners = new Set<(p: UiPreferences) => void>();
        const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
        const patches: Partial<UiPreferences>[] = [];

        const emitEvent = (topic: string, payload: unknown) => {
          for (const fn of eventListeners.get(topic) ?? []) fn(payload);
        };

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            if (method === "shell.listTools") return [] as unknown as T;
            if (method === "throne.plugins.inventory") {
              return { officialKeyConfigured: true, platformTarget: "darwin-arm64", plugins: [], trustedPublishers: [] } as unknown as T;
            }
            if (method === "throne.call" && params?.method === "resources.list") {
              return {
                resources: [
                  { kind: "harness", id: "codex-local", targetId: "codex", label: "Codex" },
                  { kind: "gateway", id: "gw-opencode", name: "OpenCode Go (caelusecho)", entryKind: "provider" },
                ],
              } as unknown as T;
            }
            if (method === "quota.list") {
              if (params?.scope === "gateway") return { items: [] } as unknown as T;
              return { items: [codexSnap] } as unknown as T;
            }
            if (method === "harnessAccounts.list") return { accounts: [] } as unknown as T;
            return {} as T;
          },
          onEvent: (topic, listener) => {
            const set = eventListeners.get(topic) ?? new Set();
            set.add(listener);
            eventListeners.set(topic, set);
            return () => set.delete(listener);
          },
          getPreferences: async () => prefs,
          setPreferences: async (patch) => {
            patches.push(patch);
            prefs = { ...prefs, ...patch };
            if (patch.quotaForecastPinnedItemId === "") {
              const { quotaForecastPinnedItemId: _drop, ...rest } = prefs;
              prefs = rest;
            }
            for (const fn of prefListeners) fn(prefs);
            return prefs;
          },
          onPreferencesChange: (fn) => {
            prefListeners.add(fn);
            return () => prefListeners.delete(fn);
          },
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
            await flushMicrotasks();
            await flushMicrotasks();
          });

          const capsule = dom.quotaSlot.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast")[0];
          assert.ok(capsule, "#btn-sky-quota-forecast must mount inside #sky-quota-forecast-slot");
          assert.equal(dom.utilityBar.childNodes[0], dom.quotaSlot);
          assert.equal(dom.utilityBar.childNodes[1], dom.catalogReturn);
          assert.match(capsule.textContent, /Codex/);
          assert.match(capsule.textContent, /5H 65%/);
          assert.match(capsule.textContent, /4\.3H/);

          // Live hikoo.gate-of-ai.quota.changed event adds gateway route without polling
          await act(async () => {
            emitEvent("hikoo.gate-of-ai.quota.changed", {
              gatewayId: "gw-opencode",
              snapshot: {
                gatewayId: "gw-opencode",
                state: "ok",
                source: "adapter-query",
                checkedAt: new Date(now).toISOString(),
                windows: [{ key: "7d", windowMinutes: 10_080, usedPercent: 1 }],
                sampleHistory: {
                  "7d": {
                    kind: "percent",
                    points: [
                      { t: now - 30 * min, v: 0.85 },
                      { t: now, v: 1 },
                    ],
                  },
                },
              },
            });
            await flushMicrotasks();
          });

          // Click capsule -> open config popover, verify all 7 lookback buttons & gateway route listed
          await act(async () => {
            (getReactProps(capsule)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks();
          });

          const config = document.body.findAll((el: FakeElement) => el.hasAttribute("data-quota-forecast-config"))[0];
          assert.ok(config, "clicking capsule must open config popover");
          for (const lb of QUOTA_FORECAST_LOOKBACKS) {
            const btn = config.findAll((el: FakeElement) => el.getAttribute("data-lookback-option") === lb)[0];
            assert.ok(btn, `config popover must expose lookback ${lb}`);
          }
          assert.match(config.textContent, /OpenCode Go \(caelusecho\)/);

          // Click lookback "4h" -> updates UiPreferences immediately
          const btn4h = config.findAll((el: FakeElement) => el.getAttribute("data-lookback-option") === "4h")[0]!;
          await act(async () => {
            (getReactProps(btn4h)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks();
          });
          assert.equal(prefs.quotaForecastLookback, "4h");
          assert.equal(patches.some((p) => p.quotaForecastLookback === "4h"), true);

          // Toggle top-bar capsule visibility off via preferences -> capsule unmounts immediately
          await act(async () => {
            await bridge.setPreferences({ quotaForecastCapsuleVisible: false });
            await flushMicrotasks();
          });
          assert.equal(
            dom.quotaSlot.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast").length,
            0,
            "capsule must hide immediately when quotaForecastCapsuleVisible is false",
          );

          // Re-enable capsule, then verify live null clear removes codex snapshot cleanly
          await act(async () => {
            await bridge.setPreferences({ quotaForecastCapsuleVisible: true });
            await flushMicrotasks();
          });
          await act(async () => {
            emitEvent(CORE_QUOTA_CHANGED_EVENT, { scope: "harness", scopeId: "codex-local", snapshot: null });
            await flushMicrotasks();
          });
          const refreshedCapsule = dom.quotaSlot.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast")[0];
          assert.ok(refreshedCapsule);
          assert.match(refreshedCapsule.textContent, /OpenCode Go \(caelusecho\)/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      if (prevCss === undefined) delete g.CSS;
      else g.CSS = prevCss;
      if (prevMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = prevMutationObserver;
      i18n.set(prevLocale);
    }
  });

  it("QF-B09 + QF-B07: hides native embedded WebContentsView with static backdrop while capsule popover is open, restores on close, and prunes deleted gateways", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const now = Date.now();
    const min = 60_000;
    const hour = 60 * min;

    const gwSnap: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-opencode",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(now).toISOString(),
      windows: [{ key: "7d", windowMinutes: 10_080, usedPercent: 12, resetsAt: new Date(now + 6 * 24 * hour).toISOString() }],
      sampleHistory: {
        "7d": { kind: "percent", points: [{ t: now - 30 * min, v: 10 }, { t: now, v: 12 }] },
      },
    };
    const codexSnap: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-local",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(now).toISOString(),
      windows: [{ key: "5h", windowMinutes: 300, usedPercent: 35, resetsAt: new Date(now + 3 * hour).toISOString() }],
      sampleHistory: {
        "5h": { kind: "percent", points: [{ t: now - 30 * min, v: 25 }, { t: now, v: 35 }] },
      },
    };

    const g = globalThis as Record<string, unknown>;
    const prevCss = g.CSS;
    const prevMutationObserver = g.MutationObserver;
    g.CSS = { escape: (s: string) => s, supports: () => false };
    g.MutationObserver = class FakeMutationObserver {
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    };

    const viewOps: string[] = [];
    const views: ShellViewsBridge = {
      mount: async (opts) => { viewOps.push(`mount:${opts.id}`); return { id: opts.id, url: opts.url }; },
      show: async (id) => { viewOps.push(`show:${id}`); },
      hide: async (id) => { viewOps.push(`hide:${id}`); },
      setBounds: async () => undefined,
      capture: async (id) => {
        viewOps.push(`capture:${id}`);
        return { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 1000, height: 680 };
      },
      dispose: async (id) => { viewOps.push(`dispose:${id}`); },
    };

    let currentResources: Array<Record<string, unknown>> = [
      { kind: "harness", id: "codex-local", targetId: "codex", label: "Codex", nativeExtensions: true },
      { kind: "gateway", id: "gw-opencode", name: "OpenCode Go (caelusecho)", entryKind: "provider" },
    ];
    let gwListItems: UnifiedQuotaSnapshot[] = [gwSnap];
    let resourcesListCalls = 0;

    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", startupLanding: "last", lastPageId: "written-usage" };
        const prefListeners = new Set<(p: UiPreferences) => void>();
        const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
        const emitEvent = (topic: string, payload: unknown) => {
          for (const fn of eventListeners.get(topic) ?? []) fn(payload);
        };

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            if (method === "shell.listTools") {
              return [
                { id: "hikoo.as-ai-has-written", title: "Written", embeddedUrl: "http://127.0.0.1:4199/written/" },
              ] as unknown as T;
            }
            if (method === "throne.plugins.inventory") {
              return { officialKeyConfigured: true, platformTarget: "darwin-arm64", plugins: [], trustedPublishers: [] } as unknown as T;
            }
            if (method === "throne.call" && params?.method === "resources.list") {
              resourcesListCalls += 1;
              return { resources: currentResources } as unknown as T;
            }
            if (method === "quota.list") {
              if (params?.scope === "gateway") return { items: gwListItems } as unknown as T;
              return { items: [codexSnap] } as unknown as T;
            }
            if (method === "harnessAccounts.list") return { accounts: [] } as unknown as T;
            return {} as T;
          },
          onEvent: (topic, listener) => {
            const set = eventListeners.get(topic) ?? new Set();
            set.add(listener);
            eventListeners.set(topic, set);
            return () => set.delete(listener);
          },
          getPreferences: async () => prefs,
          setPreferences: async (patch) => {
            prefs = { ...prefs, ...patch };
            for (const fn of prefListeners) fn(prefs);
            return prefs;
          },
          onPreferencesChange: (fn) => {
            prefListeners.add(fn);
            return () => prefListeners.delete(fn);
          },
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
                  children: createElement(BookShellApp, { views }),
                }),
              }),
            );
            await flushMicrotasks();
            await flushMicrotasks();
            await flushMicrotasks();
          });

          // Embedded written-usage view should be mounted & shown before popover opens
          assert.ok(viewOps.some((op) => op.startsWith("show:")), `expected initial show op, got ${viewOps.join(", ")}`);
          const opsBeforeOpen = viewOps.length;

          const capsule = dom.quotaSlot.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast")[0]!;
          assert.ok(capsule);

          // Open config popover -> captures static backdrop into [data-embedded-host="written-usage"] and hides native view
          await act(async () => {
            (getReactProps(capsule)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks();
            await flushMicrotasks();
          });

          const opsOnOpen = viewOps.slice(opsBeforeOpen);
          assert.ok(opsOnOpen.some((op) => op.startsWith("capture:")), `QF-B09: expected views.capture on overlay open, got ${opsOnOpen.join(", ")}`);
          assert.ok(opsOnOpen.some((op) => op.startsWith("hide:")), `QF-B09: expected views.hide on overlay open, got ${opsOnOpen.join(", ")}`);
          assert.equal(opsOnOpen.some((op) => op.startsWith("show:")), false, "QF-B09: native view must stay hidden while overlay is open");
          const backdrop = document.body.findAll((el: FakeElement) => el.hasAttribute("data-quota-overlay-backdrop"))[0];
          assert.ok(backdrop, "QF-B09: static backdrop image must render inside embedded host while native view is hidden");
          assert.equal(backdrop.getAttribute("data-quota-overlay-backdrop"), "written-usage");

          // Verify QF-B07: gateway present before deletion
          const configOpen = document.body.findAll((el: FakeElement) => el.hasAttribute("data-quota-forecast-config"))[0]!;
          assert.match(configOpen.textContent, /OpenCode Go \(caelusecho\)/);

          // Close config popover -> restores native view & clears static backdrop
          const opsBeforeClose = viewOps.length;
          await act(async () => {
            (getReactProps(capsule)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks();
            await flushMicrotasks();
          });
          const opsOnClose = viewOps.slice(opsBeforeClose);
          assert.ok(opsOnClose.some((op) => op.startsWith("show:")), `QF-B09: expected views.show on overlay close, got ${opsOnClose.join(", ")}`);
          assert.equal(
            document.body.findAll((el: FakeElement) => el.hasAttribute("data-quota-overlay-backdrop")).length,
            0,
            "QF-B09: static backdrop must be removed once live view is restored",
          );

          // QF-B07: removing gateway from resources.list (triggered by opendata.changed even off-catalog)
          // prunes deleted gateway immediately without leaking raw ID
          currentResources = [
            { kind: "harness", id: "codex-local", targetId: "codex", label: "Codex", nativeExtensions: true },
          ];
          gwListItems = [];
          const callsBeforeDelete = resourcesListCalls;
          await act(async () => {
            emitEvent("opendata.changed", { kind: "gateway" });
            const deadline = Date.now() + 2000;
            while (resourcesListCalls <= callsBeforeDelete && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 30));
            }
            await flushMicrotasks();
            await flushMicrotasks();
          });
          assert.ok(resourcesListCalls > callsBeforeDelete, "QF-B07: opendata.changed(gateway) must refresh resources.list");

          await act(async () => {
            (getReactProps(capsule)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks();
          });
          const configAfterDelete = document.body.findAll((el: FakeElement) => el.hasAttribute("data-quota-forecast-config"))[0]!;
          assert.doesNotMatch(configAfterDelete.textContent, /gw-opencode/, "QF-B07: deleted gateway raw ID must never remain in top-bar capsule");
          assert.doesNotMatch(configAfterDelete.textContent, /OpenCode Go/, "QF-B07: deleted gateway must be pruned from top-bar capsule");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      if (prevCss === undefined) delete g.CSS;
      else g.CSS = prevCss;
      if (prevMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = prevMutationObserver;
      i18n.set(prevLocale);
    }
  });

  it("U2: cold-start topbar re-syncs accounts on unobserved account quota event and reflects urgent expiry without reload", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("en");
    const g = globalThis as Record<string, unknown>;
    const [prevCss, prevMO] = [g.CSS, g.MutationObserver];
    g.CSS = { escape: (s: string) => s, supports: () => false };
    g.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    const d = new Date(); d.setDate(d.getDate() + 1);
    const tomorrow = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        const listeners = new Map<string, Set<(p: unknown) => void>>();
        let accountList: Array<Record<string, unknown>> = [], accCalls = 0;
        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            if (method === "shell.listTools") return [] as unknown as T;
            if (method === "throne.plugins.inventory") return { officialKeyConfigured: true, platformTarget: "darwin-arm64", plugins: [], trustedPublishers: [] } as unknown as T;
            if (method === "throne.call" && params?.method === "resources.list") return { resources: [{ kind: "harness", id: "codex-cli", targetId: "codex-cli", label: "Codex" }] } as unknown as T;
            if (method === "quota.list") return { items: [] } as unknown as T;
            if (method === "harnessAccounts.list") { accCalls += 1; return { accounts: accountList } as unknown as T; }
            return {} as T;
          },
          onEvent: (t, fn) => { const s = listeners.get(t) ?? new Set(); s.add(fn); listeners.set(t, s); return () => s.delete(fn); },
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale: "en" }),
          setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, locale: "en", ...p }),
          onPreferencesChange: () => () => undefined,
        };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(createElement(UiBridgeProvider, { bridge, scrollbars: "native", children: createElement(PaperToastProvider, { children: createElement(BookShellApp, { views: null }) }) }));
            await flushMicrotasks(); await flushMicrotasks();
          });
          assert.equal(accCalls, 1);
          accountList = [{ id: "team", targetId: "codex-cli", label: "Team", enabled: true, lastAuthState: "logged-in" }];
          await act(async () => {
            for (const fn of listeners.get(CORE_QUOTA_CHANGED_EVENT) ?? []) fn({ scope: "account", scopeId: "team", snapshot: { scope: "account", scopeId: "team", state: "unknown", source: "adapter-query", checkedAt: UNOBSERVED_QUOTA_AT, subscriptionOverride: { date: tomorrow, renewalMode: "monthly" } } });
            await flushMicrotasks(); await flushMicrotasks(); await flushMicrotasks();
          });
          assert.equal(accCalls, 2);
          const alertBtn = dom.quotaSlot.findAll((el) => el.hasAttribute("data-subscription-expiry-alert"))[0];
          assert.ok(alertBtn);
          assert.match(alertBtn.textContent, /Due in 1d/);
        } finally { await act(async () => { root.unmount(); }); }
      });
    } finally {
      if (prevCss === undefined) delete g.CSS; else g.CSS = prevCss;
      if (prevMO === undefined) delete g.MutationObserver; else g.MutationObserver = prevMO;
      i18n.set(prevLocale);
    }
  });

  it("M-06: clears quota snapshots when switching to a runtime node with the same gateway ID and empty quota data", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const now = Date.now();
    const hour = 3_600_000;
    const g = globalThis as Record<string, unknown>;
    const [prevCss, prevMO] = [g.CSS, g.MutationObserver];
    g.CSS = { escape: (s: string) => s, supports: () => false };
    g.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    try {
      await withFakeDom(async ({ container, document }) => {
        const dom = installShellDom(document, SHELL_SLOTS.map((s) => s.pageId));
        const listeners = new Map<string, Set<(p: unknown) => void>>();
        let activeHostId = "local";
        const gwSnapA: UnifiedQuotaSnapshot = {
          scope: "gateway",
          scopeId: "gw-shared",
          state: "ok",
          source: "adapter-query",
          checkedAt: new Date(now).toISOString(),
          windows: [{ key: "5h", windowMinutes: 300, usedPercent: 40, resetsAt: new Date(now + 3 * hour).toISOString() }],
        };
        const bridge: UiBridge = {
          platform: "darwin",
          nodeId: "local",
          invoke: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
            if (method === "shell.listTools") return [] as unknown as T;
            if (method === "throne.plugins.inventory") return { officialKeyConfigured: true, platformTarget: "darwin-arm64", plugins: [], trustedPublishers: [] } as unknown as T;
            if (method === "throne.call" && params?.method === "resources.list") {
              return { resources: [{ kind: "gateway", id: "gw-shared", name: "Shared GW", entryKind: "provider" }] } as unknown as T;
            }
            if (method === "quota.list") {
              if (activeHostId === "local" && params?.scope === "gateway") return { items: [gwSnapA] } as unknown as T;
              return { items: [] } as unknown as T;
            }
            if (method === "harnessAccounts.list") return { accounts: [] } as unknown as T;
            return {} as T;
          },
          onEvent: (t, fn) => { const s = listeners.get(t) ?? new Set(); s.add(fn); listeners.set(t, s); return () => s.delete(fn); },
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale: "zh-CN" }),
          setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", ...p }),
          onPreferencesChange: () => () => undefined,
        };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(createElement(UiBridgeProvider, { bridge, scrollbars: "native", children: createElement(PaperToastProvider, { children: createElement(BookShellApp, { views: null }) }) }));
            await flushMicrotasks(); await flushMicrotasks();
          });
          const before = dom.quotaSlot.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast")[0];
          assert.ok(before, "Node A gateway quota capsule must render before switch");
          assert.match(before.textContent, /Shared GW/);

          activeHostId = "hk_host_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
          await act(async () => {
            for (const fn of listeners.get(SHELL_RUNTIME_CHANGED_EVENT) ?? []) {
              fn({
                activeTarget: { kind: "remote", hostId: activeHostId, hostAlias: "Node B", platform: "darwin", status: "connected" },
                capabilities: { container: "electron", runtimeLocation: "remote", nativeFileDialog: false, nativeDirectoryTarget: false, nativeWindowControls: false, nativePreviewView: false, powerSaveBlocker: false },
              });
            }
            await flushMicrotasks(); await flushMicrotasks();
          });
          assert.equal(
            dom.quotaSlot.findAll((el) => el.getAttribute("id") === "btn-sky-quota-forecast").length,
            0,
            "M-06: Node B with empty quota.list must not retain Node A's same-ID gateway quota",
          );
        } finally { await act(async () => { root.unmount(); }); }
      });
    } finally {
      if (prevCss === undefined) delete g.CSS; else g.CSS = prevCss;
      if (prevMO === undefined) delete g.MutationObserver; else g.MutationObserver = prevMO;
      i18n.set(prevLocale);
    }
  });
});
