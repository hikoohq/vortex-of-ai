import * as assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { describe, it } from "node:test";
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
      'export { SHELL_SLOTS } from "./types.ts";',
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

describe("Wave A sky-shell catalog, top chrome, and CSS craft gates", () => {
  it("enforces zero hardcoded hex, zero transition:all, zero raw z-index, and retired rail/footer classes across desktop/ui-src CSS", async () => {
    const cssDir = new URL("../desktop/ui-src/", import.meta.url);
    const entries = await readdir(cssDir);
    const cssFiles = entries.filter((name) => name.endsWith(".css"));
    assert.ok(cssFiles.length >= 3, "expected sky-shell CSS source files");
    assert.equal(cssFiles.includes("quick-feedback.css"), false);
    assert.equal(cssFiles.includes("quick-feedback-panel.css"), false);

    let stylesText = "";
    for (const file of cssFiles) {
      const raw = await readFile(new URL(file, cssDir), "utf8");
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, " ");
      if (file === "styles.css") stylesText = stripped;

      for (const decl of stripped.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:\s*([^;{}]*)/g)) {
        const prop = decl[1]!.toLowerCase();
        const val = decl[2]!.trim();
        assert.equal(
          /#[0-9a-f]{3,8}\b/i.test(val),
          false,
          `${file}: hardcoded hex in "${prop}: ${val}"`,
        );
        if (prop === "transition") {
          assert.equal(
            /(?:^|[\s,])all(?=[\s,)!]|$)/i.test(val),
            false,
            `${file}: transition: all in "${val}"`,
          );
        }
        if (prop === "z-index") {
          assert.match(
            val.replace(/\s*!\s*important\s*$/i, "").trim(),
            /^(?:var\(\s*--sp-z-[\w-]+\s*\)|auto|inherit|initial|unset|revert)$/i,
            `${file}: raw z-index "${val}"`,
          );
        }
      }
      assert.equal(/\.([\w-]+-save-?bar)(?![\w-])/.test(stripped), false, `${file}: private save-bar class`);
      assert.equal(stripped.includes(".capability-rail-footer"), false, `${file}: retired .capability-rail-footer`);
      assert.equal(stripped.includes(".sky-rail-feedback-btn"), false, `${file}: retired .sky-rail-feedback-btn`);
      assert.equal(stripped.includes(".hikoo-catalog-footer"), false, `${file}: retired .hikoo-catalog-footer`);
      assert.equal(stripped.includes(".hikoo-catalog-statusbar"), false, `${file}: retired .hikoo-catalog-statusbar`);
    }

    assert.match(stylesText, /\.hikoo-codex-grid\s*\{[^}]*repeat\(8,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(stylesText, /\.sky-bookmark-dot\s*\{/);
    assert.match(stylesText, /\.sky-utility-btn--overflowable\s*\{\s*display:\s*none\s*!important;/);
    assert.match(stylesText, /\.sky-utility-more-slot\s*\{\s*display:\s*inline-flex;/);
  });

  it("removes retired footer/quick-feedback chrome from desktop/ui/index.html and mounts narrow overflow slot", async () => {
    const html = await readFile(new URL("../desktop/ui/index.html", import.meta.url), "utf8");
    assert.equal(html.includes("catalog-statusbar"), false);
    assert.equal(html.includes("capability-rail-footer"), false);
    assert.equal(html.includes("quick-feedback"), false);
    assert.equal(html.includes('id="sky-utility-more-slot"'), true);
    assert.equal(html.includes("sky-utility-btn--overflowable"), true);

    const uiSrcFiles = await readdir(new URL("../desktop/ui-src/", import.meta.url));
    assert.equal(uiSrcFiles.includes("RailFeedbackButton.tsx"), false);
    assert.equal(uiSrcFiles.includes("QuickFeedbackPanel.tsx"), false);
    assert.equal(uiSrcFiles.includes("quick-feedback-main.tsx"), false);
  });

  it("renders all 16 catalog volumes with zero footer or statusbar chrome", async () => {
    const { CatalogView, SHELL_SLOTS } = await loadModule();
    assert.equal(SHELL_SLOTS.length, 16);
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
          assert.equal(cards.length, 16, "all 16 volumes should render on page 1");
          assert.equal(container.findAll((el) => el.tagName === "FOOTER").length, 0);
          assert.equal(container.findAll((el) => el.classList.contains("hikoo-catalog-footer")).length, 0);
          assert.equal(container.findAll((el) => el.classList.contains("sp-statusbar")).length, 0);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("keeps the Borderless button label constant across frame toggles and localizes all window chrome in English", async () => {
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

        Object.assign(document, {
          title: "",
          getElementById: (id: string) => document.body.findAll((el) => el.getAttribute("id") === id)[0] ?? null,
          querySelector: () => null,
          querySelectorAll: () => [],
        });

        function ChromeHarness({
          locale,
          windowFrame,
        }: {
          locale: "zh-CN" | "en";
          windowFrame: "book" | "borderless";
        }) {
          useSkyChrome({
            activePageId: "settings",
            activePageRef: { current: "settings" },
            tools: [],
            toolsRef: { current: [] },
            locale,
            resolvedTheme: "day",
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

          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "zh-CN", windowFrame: "borderless" }));
          });
          assert.equal(frameLabel.textContent, "无边框", "borderless label must never morph to 书阁");
          assert.equal(frameBtn.getAttribute("aria-pressed"), "true");

          i18n.set("en");
          await act(async () => {
            root.render(createElement(ChromeHarness, { locale: "en", windowFrame: "borderless" }));
          });
          assert.equal(frameLabel.textContent, "Borderless");
          assert.equal(frameBtn.getAttribute("aria-pressed"), "true");
          assert.doesNotMatch((document as unknown as { title: string }).title, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(appEl.textContent, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(pageEl.textContent, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(catalogBtn.textContent, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(railEl.getAttribute("aria-label") ?? "", /[\u4e00-\u9fff]/);
          assert.doesNotMatch(dockEl.getAttribute("aria-label") ?? "", /[\u4e00-\u9fff]/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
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

  it("syncs notification anchor before toggling overlay and falls back to DOM panel when overlay is unavailable", async () => {
    const bookShellSrc = await readFile(new URL("../desktop/ui-src/BookShellApp.tsx", import.meta.url), "utf8");
    assert.match(bookShellSrc, /shell\.overlay\.syncLayout[\s\S]*notificationAnchor[\s\S]*shell\.overlay\.setNotification/);
    assert.match(bookShellSrc, /notificationAvailable\?:\s*boolean/);
    assert.match(bookShellSrc, /useNativeNotification\s*=\s*nativeOverlaysAvailable\s*&&\s*notificationAvailable/);
  });
});
