import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  type ExternalMcpStatusResult,
  type ShellViewsBridge,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import { FakeElement, flushMicrotasks, withFakeDom } from "./test/feedback-ui-fixture.js";

type SettingsTabId = "general" | "appearance" | "credentials" | "network" | "system" | "harness";

interface LoadedGuideModule {
  BookShellApp: ComponentType<{ views: ShellViewsBridge | null }>;
  SettingsView: ComponentType<{
    active?: boolean;
    activeTab: SettingsTabId;
    onTabChange: (tab: SettingsTabId) => void;
    pathInstalled: boolean;
    onOpenPath: () => void;
    externalMcpFocusRequest?: { seq: number; expandGuide?: boolean } | null;
  }>;
  isExternalMcpFocusTab: (tab?: string) => boolean;
  resolveSettingsTabId: (tab?: string) => SettingsTabId | undefined;
  SHELL_SLOTS: readonly { pageId: string }[];
  registerSkyI18n: () => void;
}

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");
let loadedPromise: Promise<LoadedGuideModule> | undefined;

function loadModule(): Promise<LoadedGuideModule> {
  return (loadedPromise ??= (async () => {
    const {
      outputFiles: [bundle],
    } = await build({
      stdin: {
        contents: [
          'export { BookShellApp } from "./BookShellApp.tsx";',
          'export { SettingsView, isExternalMcpFocusTab, resolveSettingsTabId } from "./SettingsView.tsx";',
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
          name: "external-mcp-guide-test-imports",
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
    const mod = (await import(url)) as LoadedGuideModule;
    mod.registerSkyI18n();
    return mod;
  })());
}

function getReactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? (((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) ?? {}) : {};
}

function clickReactElement(el: FakeElement): void {
  const onClick = getReactProps(el).onClick as ((ev?: unknown) => void) | undefined;
  assert.ok(onClick, `Expected React onClick handler on ${el.tagName} (${el.className})`);
  onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el });
}

function installMinimalShellDom(
  document: FakeElement["ownerDocument"],
  slotPageIds: readonly string[],
) {
  assert.ok(document);
  const g = globalThis as Record<string, unknown>;
  const prevCss = g.CSS;
  const prevMutationObserver = g.MutationObserver;
  const win = g.window as Record<string, unknown>;
  const prevLocalStorage = win.localStorage;
  const storage = new Map<string, string>();
  win.localStorage = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
  };
  g.CSS = { escape: (val: string) => val, supports: () => false };
  g.MutationObserver = class FakeMutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };

  const patchEl = (el: FakeElement) => {
    const anyEl = el as unknown as Record<string, unknown>;
    if (typeof anyEl.append !== "function") {
      anyEl.append = (...nodes: FakeElement[]) => { for (const n of nodes) el.appendChild(n); };
    }
    if (typeof anyEl.remove !== "function") {
      anyEl.remove = () => { if (el.parentNode) el.parentNode.removeChild(el); };
    }
  };
  const origCreate = document.createElement.bind(document);
  document.createElement = ((tag: string) => {
    const el = origCreate(tag);
    patchEl(el);
    return el;
  }) as typeof document.createElement;
  patchEl(document.documentElement);
  patchEl(document.body);

  const makeEl = (tag: string, id?: string, className?: string): FakeElement => {
    const el = document.createElement(tag);
    if (id) el.setAttribute("id", id);
    if (className) el.className = className;
    return el;
  };

  const workspace = makeEl("div", "workspace");
  const utilityBar = makeEl("div", "sky-utility-bar", "sky-utility-bar");
  const stage = makeEl("div", "sky-content-stage", "sky-content-stage");
  const updateBannerSlot = makeEl("div", "sky-update-banner-slot", "sky-update-banner-slot");
  const workArea = makeEl("main", "work-area", "work-area");
  const catalogPanel = makeEl("section", "panel-catalog");
  catalogPanel.appendChild(makeEl("div", "catalog-content"));
  const capabilityPanels = makeEl("div", "capability-panels");
  workArea.appendChild(catalogPanel);
  workArea.appendChild(capabilityPanels);
  stage.appendChild(updateBannerSlot);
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

  const populateNavSlots = () => {
    for (const id of slotPageIds) {
      if (!capabilityTabs.findAll((el) => el.getAttribute("id") === `tab-${id}`).length) {
        const btn = makeEl("button", `tab-${id}`);
        btn.setAttribute("data-page", id);
        btn.setAttribute("data-page-id", id);
        btn.dataset.page = id;
        btn.dataset.pageId = id;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-controls", `panel-${id}`);
        btn.setAttribute("aria-selected", "false");
        capabilityTabs.appendChild(btn);
      }
      if (!capabilityPanels.findAll((el) => el.getAttribute("id") === `panel-${id}`).length) {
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
    }
  };
  Object.defineProperty(capabilityTabs, "innerHTML", { get: () => "", set: () => populateNavSlots(), configurable: true });
  Object.defineProperty(capabilityPanels, "innerHTML", { get: () => "", set: () => populateNavSlots(), configurable: true });

  const querySelectorAllImpl = (root: FakeElement, selector: string): FakeElement[] => {
    const hostMatch = /^\[data-embedded-host="([^"]+)"\]$/.exec(selector);
    if (hostMatch) return root.findAll((el) => el.getAttribute("data-embedded-host") === hostMatch[1]);
    if (selector === ".work-area") return [workArea];
    if (selector === ".sky-bookmark-dot") return root.findAll((el) => el.classList.contains("sky-bookmark-dot"));
    if (selector === ".page-turn-stage") return root.findAll((el) => el.classList.contains("page-turn-stage"));
    if (selector === '[aria-selected="true"]') return root.findAll((el) => el.getAttribute("aria-selected") === "true");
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
  for (const btn of capabilityTabs.findAll(() => true)) patchQuery(btn);

  Object.assign(document, {
    title: "",
    getElementById: (id: string) => document.body.findAll((el) => el.getAttribute("id") === id)[0] ?? null,
    querySelector: (selector: string) => querySelectorAllImpl(document.body, selector)[0] ?? null,
    querySelectorAll: (selector: string) => querySelectorAllImpl(document.body, selector),
  });

  return {
    cleanup: () => {
      g.CSS = prevCss;
      g.MutationObserver = prevMutationObserver;
      win.localStorage = prevLocalStorage;
    },
  };
}

function makeMockStatus(enabled: boolean): ExternalMcpStatusResult {
  return {
    enabled,
    daemonReady: true,
    writtenPluginReady: true,
    launcherReady: true,
    launcherPath: "/Users/test/.hikoo/bin/hikoo-external-mcp",
    claudeDesktopJson:
      '{\n  "mcpServers": {\n    "hikoo": {\n      "command": "/Users/test/.hikoo/bin/hikoo-external-mcp"\n    }\n  }\n}',
    claudeCodeCommand:
      "claude mcp add --transport stdio --scope user hikoo -- '/Users/test/.hikoo/bin/hikoo-external-mcp'",
  };
}

describe("Wave 0 External MCP in-app setup guide & precision navigation", () => {
  it("recognizes externalMcp / external-mcp focus tabs cleanly", async () => {
    const { isExternalMcpFocusTab, resolveSettingsTabId } = await loadModule();
    assert.equal(isExternalMcpFocusTab("externalMcp"), true);
    assert.equal(isExternalMcpFocusTab("external-mcp"), true);
    assert.equal(isExternalMcpFocusTab(" externalMcp "), true);
    assert.equal(isExternalMcpFocusTab("general"), false);
    assert.equal(isExternalMcpFocusTab(undefined), false);
    assert.equal(resolveSettingsTabId("externalMcp"), "general");
    assert.equal(resolveSettingsTabId("external-mcp"), "general");
  });

  it("navigates via shell.navigate(settings, externalMcp/external-mcp) to General tab, scrolls externalMcp row into view, highlights it, and force-expands the 3-step guide even when already ready", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const dom = installMinimalShellDom(
          document,
          mod.SHELL_SLOTS.map((s) => s.pageId),
        );
        const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
        const prefs: UiPreferences = {
          ...DEFAULT_UI_PREFERENCES,
          locale: "zh-CN",
          startupLanding: "catalog",
          windowFrame: "borderless",
          externalMcpEnabled: true,
        };
        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "shell.listTools") return [] as T;
            if (method === "throne.plugins.inventory") return { plugins: [] } as T;
            if (method === "locations.terminalApps") return { embeddedSupported: true, apps: [] } as T;
            if (method === "shell.overlay.state") {
              return {
                available: false,
                notificationOpen: false,
                notificationAvailable: false,
                terminalOpen: false,
                quickFeedbackOpen: false,
                quickFeedbackAvailable: false,
              } as T;
            }
            if (method === "notifications.list") return { unreadCount: 0, items: [] } as T;
            if (method === "shell.update.status") return { status: "up-to-date", currentVersion: "0.1.10" } as T;
            if (method === "throne.call") {
              const inner = (params as { method?: string } | undefined)?.method;
              if (inner === "resources.list") return { resources: [] } as T;
              if (inner === "terminal.list") return { sessions: [] } as T;
              if (inner === "externalMcp.status") return makeMockStatus(true) as T;
            }
            return {} as T;
          },
          onEvent: (topic, cb) => {
            let set = eventHandlers.get(topic);
            if (!set) { set = new Set(); eventHandlers.set(topic, set); }
            set.add(cb);
            return () => { set?.delete(cb); };
          },
          getPreferences: async () => prefs,
          setPreferences: async (patch) => Object.assign(prefs, patch),
          onPreferencesChange: () => () => undefined,
        };
        const emit = (topic: string, payload: unknown) => {
          for (const cb of [...(eventHandlers.get(topic) ?? [])]) cb(payload);
        };

        const scrollCalls: Array<{ block?: string; behavior?: string }> = [];
        const origScrollIntoView = FakeElement.prototype.scrollIntoView;
        FakeElement.prototype.scrollIntoView = function (arg?: unknown) {
          if (this.getAttribute("data-setting-row") === "externalMcp") {
            scrollCalls.push((arg as { block?: string; behavior?: string }) ?? {});
          }
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(mod.BookShellApp, { views: null }),
                }),
              }),
            );
            await flushMicrotasks(10);
          });

          // First navigate to Settings -> Appearance so General tab is inactive and guide starts collapsed once enabled+ready.
          await act(async () => {
            emit("shell.navigate", { pageId: "settings", tab: "appearance" });
            await flushMicrotasks(10);
          });
          const settingsRoot = document.body.findAll((el) => el.getAttribute("id") === "settings-content")[0];
          assert.ok(settingsRoot);
          const appearanceTabBtn = settingsRoot.findAll((el) => el.getAttribute("data-indicator-key") === "appearance")[0];
          assert.equal(appearanceTabBtn?.getAttribute("aria-selected"), "true");
          assert.equal(scrollCalls.length, 0, "unrelated settings tab must not scroll externalMcp row");

          // Navigate via shell.navigate { pageId: "settings", tab: "externalMcp" }:
          // switches to General, scrolls externalMcp row smoothly, sets focused state, and force-expands the 3-step guide.
          await act(async () => {
            emit("shell.navigate", { pageId: "settings", tab: "externalMcp" });
            await flushMicrotasks(10);
          });
          const generalTabBtn = settingsRoot.findAll((el) => el.getAttribute("data-indicator-key") === "general")[0];
          assert.equal(generalTabBtn?.getAttribute("aria-selected"), "true", "externalMcp must switch to General tab");

          const extRow = settingsRoot.findAll((el) => el.getAttribute("data-setting-row") === "externalMcp")[0];
          assert.ok(extRow, "expected externalMcp row");
          assert.ok(scrollCalls.length >= 1, "externalMcp row must scrollIntoView on guided navigate");
          assert.equal(scrollCalls[0]?.block, "start");
          assert.equal(scrollCalls[0]?.behavior, "smooth");
          assert.equal(extRow.getAttribute("data-ext-mcp-focused"), "true");
          assert.ok(extRow.className.includes("is-focused"));

          const guideBox = extRow.findAll((el) => el.hasAttribute("data-ext-mcp-guide"))[0];
          assert.equal(guideBox?.getAttribute("data-open"), "true", "guided navigation must force-expand 3-step guide");

          // Manually collapse the guide, then navigate again with alias "external-mcp" under reduced motion -> re-expands & uses auto scroll.
          const guideToggle = extRow.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle-guide")[0];
          assert.ok(guideToggle);
          await act(async () => {
            clickReactElement(guideToggle);
            await flushMicrotasks(4);
          });
          assert.equal(guideBox?.getAttribute("data-open"), "false");

          document.documentElement.setAttribute("data-sp-reduced-motion", "true");
          const prevScrollCount = scrollCalls.length;
          await act(async () => {
            emit("shell.navigate", { pageId: "settings", tab: "external-mcp" });
            await flushMicrotasks(10);
          });
          assert.equal(guideBox?.getAttribute("data-open"), "true", "external-mcp alias must force-expand collapsed guide");
          assert.ok(scrollCalls.length > prevScrollCount, "repeat navigation must re-trigger scrollIntoView");
          assert.equal(scrollCalls.at(-1)?.behavior, "auto", "reduced motion must use auto scroll behavior");
        } finally {
          FakeElement.prototype.scrollIntoView = origScrollIntoView;
          await act(async () => { root.unmount(); });
          dom.cleanup();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders compact collapsible 3-step guide in zh-CN & en with IDE JSON title, location hint, CLI card, copyable prompt, prerequisite, and ready-default collapse", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      const copied: string[] = [];
      let clipboardFail = false;
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value: {
          clipboard: {
            writeText: async (text: string) => {
              if (clipboardFail) throw new Error("denied");
              copied.push(text);
            },
          },
        },
      });

      const runLocaleCase = async (locale: "zh-CN" | "en", initialEnabled: boolean) => {
        i18n.set(locale);
        let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale, externalMcpEnabled: initialEnabled };
        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "locations.terminalApps") return { embeddedSupported: true, apps: [] } as T;
            if (method === "throne.call" && (params as { method?: string } | undefined)?.method === "externalMcp.status") {
              return makeMockStatus(prefs.externalMcpEnabled === true) as T;
            }
            return {} as T;
          },
          onEvent: () => () => undefined,
          getPreferences: async () => prefs,
          setPreferences: async (patch) => {
            prefs = { ...prefs, ...patch };
            return prefs;
          },
          onPreferencesChange: () => () => undefined,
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
                    children: createElement(SettingsView, {
                      active: true,
                      activeTab: "general",
                      onTabChange: () => {},
                      pathInstalled: true,
                      onOpenPath: () => {},
                    }),
                  }),
                }),
              );
              await flushMicrotasks(10);
            });

            const row = container.findAll((el) => el.getAttribute("data-setting-row") === "externalMcp")[0];
            assert.ok(row);
            const guide = row.findAll((el) => el.hasAttribute("data-ext-mcp-guide"))[0];
            assert.ok(guide);
            const guideToggle = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle-guide")[0];
            assert.ok(guideToggle);

            if (initialEnabled) {
              // Enabled + ready without guided focus defaults collapsed to keep Settings compact.
              assert.equal(guide.getAttribute("data-open"), "false");
              assert.equal(row.findAll((el) => el.hasAttribute("data-ext-mcp-step")).length, 0);
              // Expand manually to verify 3 steps + live snippets.
              await act(async () => {
                clickReactElement(guideToggle);
                await flushMicrotasks(6);
              });
              assert.equal(guide.getAttribute("data-open"), "true");
            } else {
              // OFF state defaults expanded so user sees all 3 steps immediately.
              assert.equal(guide.getAttribute("data-open"), "true");
              // Expand OFF preview inside Step 2 to inspect upgraded JSON & CLI cards.
              const previewBtn = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle-preview")[0];
              assert.ok(previewBtn);
              await act(async () => {
                clickReactElement(previewBtn);
                await flushMicrotasks(6);
              });
            }

            const steps = row.findAll((el) => el.hasAttribute("data-ext-mcp-step"));
            assert.deepEqual(
              steps.map((el) => el.getAttribute("data-ext-mcp-step")),
              ["1", "2", "3"],
            );

            if (locale === "zh-CN") {
              assert.match(row.textContent, /3 步接入与用法/);
              assert.match(row.textContent, /通用 MCP JSON（Cursor \/ Windsurf \/ VS Code \/ Antigravity \/ Claude Desktop）/);
              assert.match(row.textContent, /mcp\.json/);
              assert.match(row.textContent, /claude_desktop_config\.json/);
              assert.match(row.textContent, /Claude Code CLI（命令行）/);
              assert.match(row.textContent, /未绑定项目组的独立工作区/);
              assert.match(row.textContent, /外部派发/);
            } else {
              assert.match(row.textContent, /3-Step Setup & Usage/);
              assert.match(row.textContent, /Universal MCP JSON \(Cursor \/ Windsurf \/ VS Code \/ Antigravity \/ Claude Desktop\)/);
              assert.match(row.textContent, /mcp\.json/);
              assert.match(row.textContent, /claude_desktop_config\.json/);
              assert.match(row.textContent, /Claude Code CLI \(Command\)/);
              assert.match(row.textContent, /standalone workspaces/i);
              assert.match(row.textContent, /External Dispatch/);
              assert.doesNotMatch(row.textContent, /[\u4e00-\u9fff]/, "English guide must not leak Chinese characters");
            }

            // Copy example prompt succeeds with inline feedback and fails safely on clipboard rejection.
            const copyPromptBtn = row.findAll((el) => el.getAttribute("data-action") === "copy-external-mcp-prompt")[0];
            assert.ok(copyPromptBtn, "expected copy-external-mcp-prompt button");
            clipboardFail = false;
            await act(async () => {
              clickReactElement(copyPromptBtn);
              await flushMicrotasks(6);
            });
            assert.equal(
              copied.at(-1),
              locale === "zh-CN"
                ? "查看 Hikoo 中可用的身份和独立工作区，将当前任务派给指定身份执行。"
                : "List available Hikoo identities and standalone workspaces, then dispatch this task to the chosen identity.",
            );
            assert.equal(copyPromptBtn.textContent.trim(), locale === "zh-CN" ? "已复制" : "Copied");

            clipboardFail = true;
            const copyDesktopBtn = row.findAll((el) => el.getAttribute("data-action") === "copy-external-mcp-desktop")[0];
            assert.ok(copyDesktopBtn);
            await act(async () => {
              clickReactElement(copyDesktopBtn);
              await flushMicrotasks(6);
            });
            assert.equal(copyDesktopBtn.textContent.trim(), locale === "zh-CN" ? "复制 JSON" : "Copy JSON");
            clipboardFail = false;

            // Turning ON from OFF keeps the 3-step guide expanded rather than collapsing mid-setup.
            if (!initialEnabled) {
              const toggle = row.findAll((el) => el.getAttribute("data-action") === "external-mcp-toggle")[0];
              assert.ok(toggle);
              await act(async () => {
                (getReactProps(toggle).onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
                  target: { checked: true },
                });
                await flushMicrotasks(10);
              });
              assert.equal(guide.getAttribute("data-open"), "true", "enabling switch mid-setup must keep guide open");
              assert.ok(
                steps[0]!.findAll((el) => el.className.includes("sky-ext-mcp-step-num") && el.className.includes("is-done")).length === 1,
                "Step 1 pill should mark done once ready",
              );
            }

            // Manual collapse works cleanly.
            await act(async () => {
              clickReactElement(guideToggle);
              await flushMicrotasks(4);
            });
            assert.equal(guide.getAttribute("data-open"), "false");
          } finally {
            await act(async () => { root.unmount(); });
          }
        });
      };

      await runLocaleCase("zh-CN", false);
      await runLocaleCase("zh-CN", true);
      await runLocaleCase("en", false);
      await runLocaleCase("en", true);

      // CSS token & motion guards for all .sky-ext-mcp-* rules.
      const css = await readFile(join(uiSrcDir, "styles.css"), "utf8");
      const extSectionStart = css.indexOf("/* External MCP client access card");
      const extSectionEnd = css.indexOf("/* Background LaunchAgents management");
      assert.ok(extSectionStart >= 0 && extSectionEnd > extSectionStart);
      const extCss = css.slice(extSectionStart, extSectionEnd);
      assert.doesNotMatch(extCss, /#[0-9a-fA-F]{3,8}\b/, "no hardcoded hex colors");
      assert.doesNotMatch(extCss, /transition\s*:\s*all\b/i, "no transition: all");
      assert.match(extCss, /scroll-margin-top:/);
      assert.match(extCss, /@media \(prefers-reduced-motion: reduce\)/);
      assert.match(extCss, /:root\[data-sp-reduced-motion="true"\]/);
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else delete (globalThis as Record<string, unknown>).navigator;
      i18n.set(prevLocale);
    }
  });

  it("D1d regression: defers scroll while container height is 0, reconciles drifted top offset back to 12px after layout settles, and cancels on user wheel", async () => {
    const { SettingsView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", externalMcpEnabled: false };
        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "locations.terminalApps") return { embeddedSupported: true, apps: [] } as T;
            if (method === "throne.call" && (params as { method?: string } | undefined)?.method === "externalMcp.status") {
              return makeMockStatus(false) as T;
            }
            return {} as T;
          },
          onEvent: () => () => undefined,
          getPreferences: async () => prefs,
          setPreferences: async (patch) => Object.assign(prefs, patch),
          onPreferencesChange: () => () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(SettingsView, {
                    active: true,
                    activeTab: "general",
                    onTabChange: () => {},
                    pathInstalled: true,
                    onOpenPath: () => {},
                    externalMcpFocusRequest: null,
                  }),
                }),
              }),
            );
            await flushMicrotasks(10);
          });

          const scrollBody = container.findAll((el) => el.className.includes("paper-scroll-body"))[0]!;
          const extRow = container.findAll((el) => el.getAttribute("data-setting-row") === "externalMcp")[0]!;
          assert.ok(scrollBody && extRow, "expected scroll container and externalMcp row");

          const listeners = new Map<string, Set<() => void>>();
          scrollBody.addEventListener = ((type: string, fn: () => void) => {
            let set = listeners.get(type);
            if (!set) { set = new Set(); listeners.set(type, set); }
            set.add(fn);
          }) as typeof scrollBody.addEventListener;
          scrollBody.removeEventListener = ((type: string, fn: () => void) => {
            listeners.get(type)?.delete(fn);
          }) as typeof scrollBody.removeEventListener;

          // Simulate D1d: container starts unmeasured (height=0) on cross-page first frame,
          // and initial scrollIntoView overshoots/drifts so row top is -78px (heading & toggle clipped above viewport).
          let containerHeight = 0;
          let rowOffsetTop = 682;
          let scrollIntoViewCalls = 0;
          (scrollBody as unknown as { scrollTop: number }).scrollTop = 760;
          scrollBody.getBoundingClientRect = () => ({
            x: 0, y: 40, left: 0, top: 40, right: 900, bottom: 40 + containerHeight, width: 900, height: containerHeight, toJSON() {},
          });
          (extRow as unknown as { closest: (sel: string) => FakeElement | null }).closest = (sel: string) =>
            sel === ".paper-scroll-body" ? scrollBody : null;
          extRow.getBoundingClientRect = () => {
            const top = 40 + rowOffsetTop - (scrollBody as unknown as { scrollTop: number }).scrollTop;
            return { x: 0, y: top, left: 0, top, right: 860, bottom: top + 340, width: 860, height: 340, toJSON() {} };
          };
          extRow.scrollIntoView = () => {
            scrollIntoViewCalls += 1;
            // Simulate drifted smooth scroll that leaves heading 78px above viewport top.
            (scrollBody as unknown as { scrollTop: number }).scrollTop = rowOffsetTop + 78;
          };

          // 1) Fire guided focus while container height === 0 -> must NOT scroll prematurely.
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(SettingsView, {
                    active: true,
                    activeTab: "general",
                    onTabChange: () => {},
                    pathInstalled: true,
                    onOpenPath: () => {},
                    externalMcpFocusRequest: { seq: 1, expandGuide: true },
                  }),
                }),
              }),
            );
            await flushMicrotasks(6);
          });
          assert.equal(scrollIntoViewCalls, 0, "must skip scroll while scroll container height is 0");

          // 2) Container finishes layout (height=600) -> settle correction runs scrollIntoView and reconciles exact 12px gap.
          containerHeight = 600;
          await act(async () => {
            await new Promise((r) => setTimeout(r, 260));
            await flushMicrotasks(6);
          });
          assert.equal(scrollIntoViewCalls, 1, "must invoke scrollIntoView once container layout is ready");
          const gapAfterSettle =
            extRow.getBoundingClientRect().top - scrollBody.getBoundingClientRect().top;
          assert.equal(
            gapAfterSettle,
            12,
            `expected heading top aligned to 12px below scroll viewport, got ${gapAfterSettle}px`,
          );

          // 3) User wheel interaction immediately cancels remaining settle corrections without fighting user scroll.
          rowOffsetTop = 740;
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(SettingsView, {
                    active: true,
                    activeTab: "general",
                    onTabChange: () => {},
                    pathInstalled: true,
                    onOpenPath: () => {},
                    externalMcpFocusRequest: { seq: 2, expandGuide: true },
                  }),
                }),
              }),
            );
            await flushMicrotasks(4);
          });
          await act(async () => {
            (scrollBody as unknown as { scrollTop: number }).scrollTop = 120;
            for (const fn of [...(listeners.get("wheel") ?? [])]) fn();
            await new Promise((r) => setTimeout(r, 260));
            await flushMicrotasks(4);
          });
          assert.equal(
            (scrollBody as unknown as { scrollTop: number }).scrollTop,
            120,
            "user wheel must cancel follow-up scroll corrections immediately",
          );
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
