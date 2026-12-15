import * as assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { act, createElement, Fragment, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n, type MessageBundle } from "@hikoo-core/ai-weaver-ui";
import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import { flushMicrotasks, getReactProps, loadFeedbackUi, withFakeDom } from "./test/feedback-ui-fixture.js";

interface LoadedRailFeedbackModule {
  RailFeedbackButton: ComponentType<{
    visible: boolean;
    open?: boolean;
    capturing?: boolean;
    onCapture: () => void;
  }>;
  QuickFeedbackSettingRow: ComponentType<Record<string, never>>;
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

const uiDir = new URL("../desktop/ui/", import.meta.url);
const uiSrcDir = new URL("../desktop/ui-src/", import.meta.url);

let loadedPromise: Promise<LoadedRailFeedbackModule> | undefined;

function loadModule(): Promise<LoadedRailFeedbackModule> {
  return loadedPromise ??= loadFeedbackUi(
    'export { RailFeedbackButton } from "./RailFeedbackButton.tsx";\n' +
    'export { QuickFeedbackSettingRow } from "./SettingsView.tsx";',
  );
}

function makeBridge(initial: Partial<UiPreferences> = {}) {
  let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, ...initial };
  const patches: Array<Partial<UiPreferences>> = [];
  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      patches.push(patch);
      prefs = { ...prefs, ...patch };
      return prefs;
    },
    onPreferencesChange: () => () => {},
  };
  return { bridge, patches };
}

describe("Quick feedback rail button and settings", () => {
  it("renders a labelled dialog trigger, reflects expansion, and disables while capturing", async () => {
    const { RailFeedbackButton } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const root = createRoot(container as unknown as Element);
        let clicks = 0;
        try {
          await act(async () => {
            root.render(createElement(RailFeedbackButton, { visible: true, onCapture: () => { clicks += 1; } }));
            await flushMicrotasks();
          });
          const btn = container.findAll((el) => el.getAttribute("id") === "btn-rail-feedback-capture")[0];
          assert.ok(btn, "expected #btn-rail-feedback-capture when visible");
          assert.equal(btn.disabled, false);
          assert.equal(btn.textContent, "提反馈");
          assert.equal(btn.getAttribute("data-action"), "rail-feedback-capture");
          assert.equal(btn.getAttribute("aria-haspopup"), "dialog");
          assert.equal(btn.getAttribute("aria-expanded"), "false");
          assert.equal(btn.getAttribute("data-open"), "false");
          assert.equal(btn.getAttribute("aria-label"), "打开快速反馈浮窗");
          assert.match(btn.getAttribute("title") ?? "", /遇到问题、卡顿或好点子/);

          const onClick = getReactProps(btn)?.onClick as (() => void) | undefined;
          assert.ok(onClick);
          await act(async () => { onClick(); });
          assert.equal(clicks, 1);

          await act(async () => {
            root.render(createElement(RailFeedbackButton, { visible: true, open: true, onCapture: () => { clicks += 1; } }));
          });
          assert.equal(btn.getAttribute("aria-expanded"), "true");
          assert.equal(btn.getAttribute("data-open"), "true");
          assert.equal(btn.getAttribute("aria-label"), "收起快速反馈浮窗");

          await act(async () => {
            root.render(createElement(RailFeedbackButton, { visible: true, capturing: true, onCapture: () => { clicks += 1; } }));
            await flushMicrotasks();
          });
          const busyBtn = container.findAll((el) => el.getAttribute("id") === "btn-rail-feedback-capture")[0];
          assert.equal(busyBtn?.disabled, true);
          assert.equal(busyBtn?.getAttribute("aria-busy"), "true");
          assert.equal(busyBtn?.getAttribute("aria-label"), "正在截取当前页面…");

          await act(async () => {
            root.render(createElement(RailFeedbackButton, { visible: false, onCapture: () => {} }));
            await flushMicrotasks();
          });
          assert.equal(container.findAll((el) => el.getAttribute("id") === "btn-rail-feedback-capture").length, 0);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("toggles preferences.feedbackOrb in Settings and uses honest zh-CN/en copy with zero floating-orb or drag wording", async () => {
    const { RailFeedbackButton, QuickFeedbackSettingRow, SKY_MESSAGES } = await loadModule();
    for (const key of [
      "sky.chrome.quickFeedbackLabel",
      "sky.chrome.quickFeedbackTitle",
      "sky.chrome.quickFeedbackAria",
      "sky.chrome.quickFeedbackCloseAria",
      "sky.chrome.quickFeedbackCapturing",
      "sky.settings.feedbackOrbHeading",
      "sky.settings.feedbackOrbOnTitle",
      "sky.settings.feedbackOrbOnDesc",
      "sky.settings.feedbackOrbOffTitle",
      "sky.settings.feedbackOrbOffDesc",
      "sky.feedback.shotsEmpty",
    ]) {
      const entry = SKY_MESSAGES[key];
      assert.ok(entry && typeof entry["zh-CN"] === "string" && entry["zh-CN"].trim(), `missing zh-CN for ${key}`);
      assert.ok(entry && typeof entry.en === "string" && entry.en.trim(), `missing en for ${key}`);
      assert.doesNotMatch(entry["zh-CN"], /悬浮球|拖拽/, `${key} zh-CN must not reference floating orb or dragging`);
      assert.doesNotMatch(entry.en, /floating orb|drag/i, `${key} en must not reference floating orb or dragging`);
    }

    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        await withFakeDom(async ({ container }) => {
          const { bridge, patches } = makeBridge({ locale, feedbackOrb: true });
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                createElement(UiBridgeProvider, {
                  bridge,
                  scrollbars: "native",
                  children: createElement(
                    Fragment, null,
                    createElement(QuickFeedbackSettingRow, {}),
                    createElement(RailFeedbackButton, { visible: true, onCapture: () => {} }),
                  ),
                }),
              );
              await flushMicrotasks();
            });
            const text = container.textContent;
            const label = container.findAll(el => el.getAttribute("data-action") === "rail-feedback-capture")[0];
            assert.equal(label?.textContent, locale === "zh-CN" ? "提反馈" : "Feedback");
            if (locale === "zh-CN") {
              assert.match(text, /右下角快速反馈入口/);
              assert.doesNotMatch(text, /悬浮球|拖拽/);
            } else {
              assert.match(text, /Bottom-Right Quick Feedback Entry/);
              assert.doesNotMatch(text, /floating orb|drag/i);
              assert.doesNotMatch(text, /[\u4e00-\u9fff]/);
            }
            const radios = container.findAll((el) => el.tagName === "INPUT" && (el.getAttribute("type") === "radio" || el.type === "radio"));
            assert.equal(radios.length, 2);
            const offRadio = radios.find((r) => (r.getAttribute("value") ?? r.value) === "off");
            assert.ok(offRadio);
            const onChange = getReactProps(offRadio)?.onChange as (() => void) | undefined;
            assert.ok(onChange);
            await act(async () => {
              onChange();
              await flushMicrotasks();
            });
            assert.deepEqual(patches, [{ feedbackOrb: false }]);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("keeps the feedback footer under the tabs inside the rail", async () => {
    const html = await readFile(new URL("index.html", uiDir), "utf8");
    const rail = html.match(/<nav\b[^>]*\bid=["']capability-rail["'][^>]*>([\s\S]*?)<\/nav>/i)?.[1];
    assert.ok(rail);
    const tabs = rail.search(/\bid=["']capability-tabs["']/);
    const footer = rail.search(/\bid=["']capability-rail-footer["']/);
    assert.ok(tabs >= 0 && footer > tabs);
  });

  it("keeps the retired feedback orb entries out of the shell", () => {
    for (const path of [
      "../src/feedback-orb.ts",
      "../desktop/ui/feedback-orb.html",
      "../desktop/ui-src/feedback-orb.ts",
      "../desktop/ui-src/feedback-orb.css",
    ]) {
      assert.equal(existsSync(new URL(path, import.meta.url)), false, path);
    }
  });

  it("uses token colors and disables feedback motion for either reduced-motion preference", async () => {
    for (const [file, target] of [
      ["feedback.css", ".sky-rail-feedback-btn"],
      ["quick-feedback.css", ".sky-qf-overlay-surface"],
      ["quick-feedback-panel.css", ".sky-qf-cat-pill"],
    ] as const) {
      const css = (await readFile(new URL(file, uiSrcDir), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
      const rules = /([^{}]+)\{([^{}]*)\}/g;
      const disablesMotion = (rule: string) => /\b(?:animation|transition)\s*:\s*none\b/i.test(rule);
      for (const [, , declarations] of css.matchAll(rules)) {
        assert.doesNotMatch(declarations, /#[0-9a-f]{3,8}\b/i, file);
        assert.doesNotMatch(declarations, /\btransition\s*:[^;]*\ball\b/i, file);
      }
      const mediaRules = [...css.matchAll(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/gi)]
        .map(([, rules]) => rules).join("\n");
      assert.ok([...mediaRules.matchAll(rules)].some(([, selector, body]) =>
        selector.includes(target) && disablesMotion(body)), file + " respects the system preference");
      assert.ok([...css.matchAll(rules)].some(([, selector, body]) => disablesMotion(body) &&
        selector.split(",").some(part => part.includes(target) && /\[data-sp-reduced-motion=["']true["']\]/.test(part))),
      file + " respects the app preference");
    }
  });
});
