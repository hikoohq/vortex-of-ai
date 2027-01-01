import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n, type MessageBundle } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import {
  flushMicrotasks,
  loadFeedbackUi,
  withFakeDom,
} from "./test/feedback-ui-fixture.js";

interface LoadedChromeModule {
  CatalogView: ComponentType<{
    active: boolean;
    tools: readonly unknown[];
    toolsLoaded?: boolean;
    resources: readonly unknown[];
    resourcesLoaded?: boolean;
    hubError: string;
    cliRunningCount?: number;
    onRefresh: () => void;
    onGotoPage: (pageId: string) => void;
    onOpenMarketInstalled: () => void;
    onOpenSettingsHarness: () => void;
    onOpenTool: (targetId: string) => void;
  }>;
  EvaluationComingSoon: ComponentType;
  getEvaluationComingSoonContent: () => { title: string; badge: string; subtitle: string };
  useSkyChrome: (opts: Record<string, unknown>) => void;
  SHELL_SLOTS: readonly { pageId: string }[];
  summarizeWorkbenchCliSessions: (
    sessions: readonly { status: string; activity?: string; exitCode?: number | null; signal?: string | null }[],
  ) => { runningCount: number; awaitingCount: number; errorExitedCount: number; attentionCount: number };
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

let loadedPromise: Promise<LoadedChromeModule> | undefined;

function loadModule(): Promise<LoadedChromeModule> {
  return (loadedPromise ??= loadFeedbackUi(
    [
      'export { CatalogView } from "./CatalogView.tsx";',
      'export { EvaluationComingSoon, getEvaluationComingSoonContent } from "./EvaluationComingSoon.tsx";',
      'export { useSkyChrome } from "./skyChrome.tsx";',
      'export { SHELL_SLOTS, summarizeWorkbenchCliSessions } from "./types.ts";',
    ].join("\n"),
  ));
}

function makeSimpleBridge(locale: UiPreferences["locale"] = "zh-CN"): UiBridge {
  let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale };
  return {
    platform: "darwin",
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      prefs = { ...prefs, ...patch };
      return prefs;
    },
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async () => undefined,
  };
}

describe("Wave A sky-shell catalog and top chrome behavior", () => {
  it("renders all 15 catalog volumes with zero footer or statusbar chrome and routes CLI running badge to written-chat", async () => {
    const { CatalogView, SHELL_SLOTS } = await loadModule();
    assert.equal(SHELL_SLOTS.length, 15);
    assert.equal(SHELL_SLOTS.some((s) => s.pageId === "cli-workbench"), false);
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge: makeSimpleBridge("zh-CN"),
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(CatalogView, {
                    active: true,
                    tools: [],
                    toolsLoaded: true,
                    resources: [],
                    resourcesLoaded: true,
                    hubError: "",
                    cliRunningCount: 3,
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

          const cards = container.findAll((el) => el.classList.contains("hikoo-codex-card"));
          assert.equal(cards.length, 15, "all 15 volumes should render on page 1");
          assert.equal(container.findAll((el) => el.tagName === "FOOTER").length, 0);
          assert.equal(container.findAll((el) => el.classList.contains("sp-statusbar")).length, 0);
          const badges = container.findAll((el) => el.classList.contains("hikoo-codex-badge"));
          assert.equal(badges.length, 1);
          assert.equal(badges[0]?.textContent, "3");
          assert.match(badges[0]?.getAttribute("aria-label") ?? "", /3 个 CLI 窗格运行中/);
          // Issue #11: Coming-soon slots excluded from ready denominator and labeled explicitly
          const soonBadges = container.findAll((el) => el.classList.contains("hikoo-codex-coming-soon-badge"));
          assert.equal(soonBadges.length, 2, "expected 2 coming-soon badges (evaluation + echoes-insight)");
          const showcaseDesc = container.findAll((el) => el.classList.contains("hikoo-catalog-showcase-desc"))[0];
          assert.ok(showcaseDesc, "expected showcase description");
          assert.match(showcaseDesc.textContent, /已就绪\s+\d+\s*\/\s*13.*另有 2 卷即将上线/);

          // R-18: EN catalog SVG emblems must never leak Chinese sigils (量/知/馈)
          i18n.set("en");
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge: makeSimpleBridge("en"),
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
          const svgTexts = container
            .findAll((el) => el.tagName === "TEXT" || el.tagName === "text")
            .map((el) => el.textContent);
          assert.ok(svgTexts.length > 0, "expected SVG emblem sigils");
          for (const txt of svgTexts) {
            assert.doesNotMatch(txt, /[\u4e00-\u9fff]/, `EN catalog SVG sigil leaked Chinese: ${txt}`);
          }
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#134: updates Borderless toggle label, active class, and aria-pressed across frame toggles and localizes all window chrome in English", async () => {
    const { useSkyChrome } = await loadModule();
    const prevLocale = i18n.get();
    try {
      await withFakeDom(async ({ document, container }) => {
        const makeEl = (tag: string, id: string) => {
          const el = document.createElement(tag);
          el.setAttribute("id", id);
          document.body.appendChild(el);
          return el;
        };
        const appEl = makeEl("span", "window-app-label");
        const pageEl = makeEl("span", "window-page-label");
        const catalogBtn = makeEl("button", "catalog-return");
        const railEl = makeEl("nav", "capability-rail");
        const dockEl = makeEl("div", "terminal-dock-root");
        const frameBtn = makeEl("button", "btn-frame-toggle");
        const frameLabel = makeEl("span", "sky-frame-label");
        const themeBtn = makeEl("button", "btn-sky-theme");

        Object.assign(document, {
          title: "",
          getElementById: (id: string) => document.body.findAll((el) => el.getAttribute("id") === id)[0] ?? null,
          querySelector: () => null,
          querySelectorAll: () => [],
        });

        function ChromeHarness({
          locale,
          windowFrame,
          appVersion,
        }: {
          locale: "zh-CN" | "en";
          windowFrame: "book" | "borderless";
          appVersion?: string;
        }) {
          useSkyChrome({
            activePageId: "settings",
            activePageRef: { current: "settings" },
            tools: [],
            toolsRef: { current: [] },
            locale,
            appVersion,
            resolvedTheme: "night",
            windowFrame,
            windowFrameRef: { current: windowFrame },
            bridge: null,
            setPreferences: async () => DEFAULT_UI_PREFERENCES,
            onError: () => {},
          });
          return null;
        }

        const root = createRoot(container as unknown as Element);
        try {
          i18n.set("zh-CN");
          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "zh-CN", windowFrame: "book" }));
          });
          assert.equal(frameLabel.textContent, "无边框");
          assert.equal(frameBtn.getAttribute("aria-pressed"), "false");
          assert.equal(frameBtn.classList.contains("is-active"), false);
          assert.equal(appEl.textContent, "HIKOO · 如AI所书");
          assert.equal((document as unknown as { title: string }).title, "如AI所书 · As AI Has Written");

          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "zh-CN", windowFrame: "borderless", appVersion: "0.1.12" }));
          });
          assert.equal(frameLabel.textContent, "无边框 · 已开");
          assert.equal(frameBtn.getAttribute("aria-pressed"), "true");
          assert.equal(frameBtn.classList.contains("is-active"), true);
          assert.equal(appEl.textContent, "HIKOO v0.1.12 · 如AI所书");
          assert.equal((document as unknown as { title: string }).title, "Hikoo v0.1.12 · 如AI所书");

          // Leading "v" does not duplicate to "vv", and invalid/missing values fall back cleanly.
          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "zh-CN", windowFrame: "borderless", appVersion: "v0.1.12" }));
          });
          assert.equal(appEl.textContent, "HIKOO v0.1.12 · 如AI所书");
          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "zh-CN", windowFrame: "borderless", appVersion: "undefined" }));
          });
          assert.equal(appEl.textContent, "HIKOO · 如AI所书");
          assert.equal((document as unknown as { title: string }).title, "如AI所书 · As AI Has Written");

          i18n.set("en");
          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "en", windowFrame: "book", appVersion: "0.1.12" }));
          });
          assert.equal(frameLabel.textContent, "Borderless");
          assert.equal(frameBtn.getAttribute("aria-pressed"), "false");
          assert.equal(appEl.textContent, "HIKOO v0.1.12 · AS AI HAS WRITTEN");
          assert.equal((document as unknown as { title: string }).title, "Hikoo v0.1.12 · As AI Has Written");

          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "en", windowFrame: "borderless" }));
          });
          assert.equal(frameLabel.textContent, "Borderless · On");
          assert.equal(frameBtn.getAttribute("aria-pressed"), "true");
          assert.equal(frameBtn.classList.contains("is-active"), true);
          assert.equal(appEl.textContent, "HIKOO · AS AI HAS WRITTEN");
          assert.equal((document as unknown as { title: string }).title, "As AI Has Written · Hikoo");
          assert.doesNotMatch((document as unknown as { title: string }).title, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(appEl.textContent, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(pageEl.textContent, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(catalogBtn.textContent, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(railEl.getAttribute("aria-label") ?? "", /[\u4e00-\u9fff]/);
          assert.doesNotMatch(dockEl.getAttribute("aria-label") ?? "", /[\u4e00-\u9fff]/);
          assert.match(themeBtn.getAttribute("aria-label") ?? "", /Switch to day parchment theme/i);
          assert.doesNotMatch(themeBtn.getAttribute("aria-label") ?? "", /[\u4e00-\u9fff]/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      const stylesPath = resolve(dirname(fileURLToPath(import.meta.url)), "../desktop/ui-src/styles.css");
      const css = readFileSync(stylesPath, "utf8");
      assert.match(
        css,
        /@media\s*\(min-width:\s*55\.01rem\)\s*and\s*\(max-width:\s*64rem\)\s*\{[\s\S]*?\.sky-utility-btn\s*>\s*span:not\(\.sky-utility-btn-badge\)\s*\{\s*display:\s*none;\s*\}[\s\S]*?:is\(:lang\(en\),\s*\*\)\s+\.workspace:has\(#btn-sky-update:not\(\[hidden\]\)\):has\(#catalog-return:not\(\[hidden\]\)\)\s+\.sp-window-title/s,
        "U1: 881-1024px transition must collapse utility button labels and override EN specificity so #window-app-label + version stay visible",
      );
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders EvaluationComingSoon via shared ComingSoonSurface with pure zh-CN and pure en badges", async () => {
    const { EvaluationComingSoon, getEvaluationComingSoonContent } = await loadModule();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(getEvaluationComingSoonContent().badge, "即将上线");
      assert.doesNotMatch(getEvaluationComingSoonContent().badge, /[A-Za-z]/);

      i18n.set("en");
      assert.equal(getEvaluationComingSoonContent().badge, "Coming Soon");
      assert.doesNotMatch(getEvaluationComingSoonContent().badge, /[\u4e00-\u9fff]/);

      await withFakeDom(async ({ container }) => {
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(createElement(EvaluationComingSoon));
          });
          const wrap = container.findAll((el) => el.getAttribute("data-page") === "evaluation")[0];
          assert.ok(wrap);
          assert.equal(wrap.getAttribute("data-evaluation-mode"), "coming-soon");
          assert.equal(container.findAll((el) => el.classList.contains("sp-coming-soon-stage")).length, 1);
          assert.doesNotMatch(container.textContent, /[\u4e00-\u9fff]/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("B13+H4: summarizes running, awaiting-input, and non-zero/signaled exited workbench CLI sessions", async () => {
    const { summarizeWorkbenchCliSessions } = await loadModule();
    // Pure idle running pane -> running=1, attention=0
    assert.deepEqual(
      summarizeWorkbenchCliSessions([{ status: "running", activity: "idle" }]),
      { runningCount: 1, awaitingCount: 0, errorExitedCount: 0, attentionCount: 0 },
    );
    // Sole pane abnormal exit (exitCode != 0 or signal) -> running=0, errorExited=1, attention=1
    assert.deepEqual(
      summarizeWorkbenchCliSessions([{ status: "exited", exitCode: 1, signal: null }]),
      { runningCount: 0, awaitingCount: 0, errorExitedCount: 1, attentionCount: 1 },
    );
    assert.deepEqual(
      summarizeWorkbenchCliSessions([{ status: "exited", exitCode: null, signal: "SIGTERM" }]),
      { runningCount: 0, awaitingCount: 0, errorExitedCount: 1, attentionCount: 1 },
    );
    // Normal exit (exitCode 0) -> attention=0; mixed running + awaiting + error -> all counted accurately
    assert.deepEqual(
      summarizeWorkbenchCliSessions([
        { status: "exited", exitCode: 0, signal: null },
        { status: "running", activity: "active" },
        { status: "running", activity: "awaiting-input" },
        { status: "exited", exitCode: 2, signal: null },
      ]),
      { runningCount: 2, awaitingCount: 1, errorExitedCount: 1, attentionCount: 2 },
    );
  });
});
