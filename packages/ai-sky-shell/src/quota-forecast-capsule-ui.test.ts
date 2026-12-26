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
    if (typeof anyEl.dataset !== "object") anyEl.dataset = {};
    if (typeof anyEl.focus !== "function") anyEl.focus = () => undefined;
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
    if (typeof anyEl.getBoundingClientRect !== "function") {
      anyEl.getBoundingClientRect = () => ({
        left: 700,
        top: 12,
        right: 920,
        bottom: 40,
        width: 220,
        height: 28,
      });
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
  const runtimeSlot = makeEl("span", "sky-runtime-slot", "sky-runtime-slot");
  const catalogReturn = makeEl("button", "catalog-return", "catalog-return");
  catalogReturn.setAttribute("hidden", "");
  utilityBar.appendChild(quotaSlot);
  utilityBar.appendChild(runtimeSlot);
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

  return { utilityBar, quotaSlot, runtimeSlot };
}

describe("ai-sky-shell top-bar QuotaForecastCapsule placement, responsive yield & preference sync", () => {
  it("places #sky-quota-forecast-slot immediately before #sky-runtime-slot in index.html and yields on narrow viewports", () => {
    const html = readFileSync(join(pkgRoot, "desktop", "ui", "index.html"), "utf8");
    const quotaIdx = html.indexOf('id="sky-quota-forecast-slot"');
    const runtimeIdx = html.indexOf('id="sky-runtime-slot"');
    assert.ok(quotaIdx > 0, "index.html must include #sky-quota-forecast-slot");
    assert.ok(runtimeIdx > quotaIdx, "#sky-quota-forecast-slot must appear immediately before #sky-runtime-slot");
    const between = html.slice(quotaIdx, runtimeIdx);
    assert.doesNotMatch(between, /<(?:button|div|a)\b/i, "no sibling control should sit between quota slot and runtime slot");

    const css = readFileSync(join(pkgRoot, "desktop", "ui-src", "styles.css"), "utf8");
    const baseSlotIdx = css.indexOf(".sky-quota-forecast-slot {\n  display: inline-flex;");
    const media64Idx = css.indexOf("@media (max-width: 64rem)");
    assert.ok(baseSlotIdx > 0 && media64Idx > baseSlotIdx, "base .sky-quota-forecast-slot rule must precede @media (max-width: 64rem) so narrow yield wins cascade");
    assert.match(css, /\.sky-quota-forecast-slot\s*\{/, "styles.css must style .sky-quota-forecast-slot");
    assert.match(
      css,
      /@media\s*\(max-width:\s*64rem\)\s*\{[^}]*\.sky-quota-forecast-slot\s*\{\s*display:\s*none;\s*\}/s,
      "capsule slot must yield cleanly at <=64rem",
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*55rem\)\s*\{[^}]*\.sky-quota-forecast-slot\s*\{\s*display:\s*none;\s*\}/s,
      "capsule slot must yield cleanly at <=55rem",
    );
    assert.match(
      css,
      /:has\(#btn-sky-quota-forecast\)\s+\.sp-window-title/,
      "window title must reserve width for #btn-sky-quota-forecast to avoid collisions",
    );
  });

  it("mounts #btn-sky-quota-forecast beside #sky-runtime-slot, reacts to gateway quota events, and syncs UiPreferences", async () => {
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
            if (method === "shell.runtime.getState") {
              return {
                activeTarget: { kind: "local", hostId: "local", hostAlias: "本机", platform: "darwin", status: "connected" },
                capabilities: { container: "electron", runtimeLocation: "local", nativeFileDialog: true, nativeDirectoryTarget: true, nativeWindowControls: true, nativePreviewView: true, powerSaveBlocker: true },
                boundNodes: [],
                selectedNodeIds: ["local"],
                selectedTargets: [{ kind: "local", hostId: "local", hostAlias: "本机", platform: "darwin", status: "connected" }],
                multiViewMode: "merged",
              } as unknown as T;
            }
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
          assert.equal(dom.utilityBar.childNodes[1], dom.runtimeSlot);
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
});
