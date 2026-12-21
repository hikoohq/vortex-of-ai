import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, WebContentsView } from "electron";
import { DEFAULT_MESSAGES } from "@hikoo-core/ai-weaver-ui";
import { ShellOverlayViewsController } from "./overlay-views.js";
import type { PreferencesStore } from "./preferences.js";
import type { StaticProtocolRegistry } from "./protocol.js";
import { EmbeddedViewManager } from "./views.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);

describe("Wave 0 ai-sky-shell static guardrails & notification focus restoration", () => {
  it("U-1/#15/#34/#17: verifies rail feedback slot, flex catalog-return, clean titles, and zero orb remnants", () => {
    const indexHtml = readFileSync(join(pkgRoot, "desktop", "ui", "index.html"), "utf8");
    const harnessHtml = readFileSync(join(pkgRoot, "desktop", "ui", "harness.html"), "utf8");
    const stylesCss = readFileSync(join(pkgRoot, "desktop", "ui-src", "styles.css"), "utf8");
    const feedbackCss = readFileSync(join(pkgRoot, "desktop", "ui-src", "feedback.css"), "utf8");
    const skyChromeTsx = readFileSync(join(pkgRoot, "desktop", "ui-src", "skyChrome.tsx"), "utf8");
    const bookShellTsx = readFileSync(join(pkgRoot, "desktop", "ui-src", "BookShellApp.tsx"), "utf8");
    const notifOverlayTsx = readFileSync(join(pkgRoot, "desktop", "ui-src", "notification-center-main.tsx"), "utf8");
    const railFeedbackTsx = readFileSync(join(pkgRoot, "desktop", "ui-src", "RailFeedbackButton.tsx"), "utf8");
    const weaverShellCss = readFileSync(join(dirname(pkgRoot), "ai-weaver-ui", "styles", "shell.css"), "utf8");

    // U-1 / #15 + UX P1-1: single Feedback rail entry (hide #tab-feedback when pinned footer enabled, keep footer mounted with aria-current)
    assert.doesNotMatch(skyChromeTsx, /FloatingFeedbackOrb|sky-feedback-orb/);
    assert.doesNotMatch(feedbackCss, /\.sky-feedback-orb/);
    assert.match(indexHtml, /id="capability-rail"[\s\S]*id="capability-rail-footer"/);
    assert.match(feedbackCss, /\.capability-rail-footer/);
    assert.match(feedbackCss, /\.sky-rail-feedback-btn\.is-active/);
    assert.match(bookShellTsx, /feedbackTab\.hidden\s*=\s*preferences\.feedbackOrb\s*!==\s*false/);
    assert.match(bookShellTsx, /active=\{activePageId\s*===\s*"feedback"\}/);
    assert.match(railFeedbackTsx, /tr\("sky\.slot\.feedback\.rail"/);
    assert.match(railFeedbackTsx, /aria-current=\{active\s*\?\s*"page"\s*:\s*undefined\}/);
    assert.match(weaverShellCss, /\.capability-tabs button\[hidden\]\s*\{\s*display:\s*none;/);
    assert.match(weaverShellCss, /\.capability-rail:has\(\.capability-rail-footer:not\(:empty\)\)\s*\.capability-tabs button/);

    // #26: both main shell and standalone notification overlay reuse shared useOverlayFocusAndEscape
    assert.match(bookShellTsx, /useOverlayFocusAndEscape\(/);
    assert.match(notifOverlayTsx, /useOverlayFocusAndEscape\(/);

    // #34: #catalog-return is inside #sky-utility-bar and styles.css has no hardcoded right offsets for .catalog-return
    assert.match(indexHtml, /id="sky-utility-bar"[^>]*>\s*<button[^>]*id="catalog-return"/);
    assert.match(stylesCss, /\.sky-utility-bar\s*>\s*\.catalog-return/);
    const stylesNoComments = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(stylesNoComments, /\.catalog-return[^{]*\{[^}]*right:\s*calc\(/);

    // #13/#16 + UX P1-2: catalog frame head flex layout + Coming Soon badge fits cleanly inside narrow cards
    assert.match(stylesCss, /\.hikoo-codex-frame-head[\s\S]*min-width:\s*0/);
    assert.match(stylesCss, /\.hikoo-codex-coming-soon-badge[\s\S]*max-width:\s*100%/);
    assert.match(stylesCss, /\.hikoo-codex-coming-soon-badge[\s\S]*box-sizing:\s*border-box/);
    assert.match(stylesCss, /-webkit-line-clamp:\s*2/);

    // #17/#79: fs static scan of ALL ui-src files for unregistered tr() keys and legacy brand names, plus HTML <title>
    const uiSrcRoot = join(pkgRoot, "desktop", "ui-src");
    const skyI18nSrc = readFileSync(join(uiSrcRoot, "i18n.ts"), "utf8");
    const skyKeys = new Set<string>();
    for (const m of skyI18nSrc.matchAll(/["'](sky\.[A-Za-z0-9_.-]+)["']\s*:\s*\{/g)) skyKeys.add(m[1]!);
    const legacyTerms = /(?:万径通|AI之手|友AI之馆|命途|AI的回响|忆庭|Path of AI|Library of AI|Gate of AI|Hand of AI|Echoes of AI)/;
    const missingKeys: string[] = [];
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walk(full));
        else if ((ent.name.endsWith(".ts") || ent.name.endsWith(".tsx")) && !ent.name.endsWith(".test.ts")) out.push(full);
      }
      return out;
    };
    for (const file of walk(uiSrcRoot)) {
      const txt = readFileSync(file, "utf8");
      for (const m of txt.matchAll(/\btr\(\s*["']((?:sky|shared)\.[A-Za-z0-9_.-]+)["']/g)) {
        const key = m[1]!;
        if (!skyKeys.has(key) && !Object.hasOwn(DEFAULT_MESSAGES, key)) {
          missingKeys.push(`${file.slice(uiSrcRoot.length + 1)} -> ${key}`);
        }
      }
      const stripped = txt.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      assert.doesNotMatch(stripped, legacyTerms, `${file} must not contain legacy brand names`);
    }
    assert.deepEqual(missingKeys, [], `Unregistered tr() keys in ai-sky-shell: ${missingKeys.join(", ")}`);

    for (const ent of readdirSync(join(pkgRoot, "desktop", "ui"))) {
      if (!ent.endsWith(".html")) continue;
      const html = readFileSync(join(pkgRoot, "desktop", "ui", ent), "utf8");
      const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "";
      assert.doesNotMatch(title, legacyTerms, `${ent} <title> must not contain legacy names`);
    }
    assert.doesNotMatch(harnessHtml, /<title>Harness · AI 工具<\/title>/);
    assert.match(harnessHtml, /<title>本机 AI 引擎 · Hikoo<\/title>/);

    // Constitution sanity on modified CSS: zero transition: all (after stripping comments)
    const feedbackNoComments = feedbackCss.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(stylesNoComments, /transition:\s*all\b/i);
    assert.doesNotMatch(feedbackNoComments, /transition:\s*all\b/i);
  });

  it("#26: ShellOverlayViewsController restores host focus when notification center closes explicitly", async () => {
    let hostFocusCalls = 0;
    const children: unknown[] = [];
    const winEmitter = new EventEmitter();
    const wcEmitter = new EventEmitter();
    const win = Object.assign(winEmitter, {
      contentView: {
        children,
        addChildView(view: unknown) {
          const idx = children.indexOf(view);
          if (idx >= 0) children.splice(idx, 1);
          children.push(view);
        },
        removeChildView(view: unknown) {
          const idx = children.indexOf(view);
          if (idx >= 0) children.splice(idx, 1);
        },
      },
      webContents: Object.assign(wcEmitter, {
        isDestroyed: () => false,
        focus: () => {
          hostFocusCalls += 1;
        },
      }),
      isDestroyed: () => false,
      isFocused: () => true,
      getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    }) as unknown as BrowserWindow;

    let nextId = 500;
    class FakeView {
      webContents = Object.assign(new EventEmitter(), {
        id: ++nextId,
        destroyed: false,
        url: "",
        session: { protocol: {} },
        isDestroyed: () => this.webContents.destroyed,
        getURL: () => this.webContents.url,
        loadURL: async (url: string) => {
          this.webContents.url = url;
        },
        send: () => {},
        setBackgroundThrottling: () => {},
        focus: () => {},
        close: () => {
          this.webContents.destroyed = true;
        },
        setWindowOpenHandler: () => {},
      });
      setBackgroundColor() {}
      setVisible() {}
      setBounds() {}
    }

    const views = new EmbeddedViewManager({
      window: win,
      preloadPath: "",
      createView: () => new FakeView() as unknown as WebContentsView,
    });
    const controller = new ShellOverlayViewsController({
      window: win,
      views,
      preferences: { get: () => ({}) } as PreferencesStore,
      staticProtocol: {
        urlFor: (_scope: string, file: string) => `hikoo-ui://sky/${file}`,
        useSession: () => {},
      } as unknown as StaticProtocolRegistry,
      preloadPath: "",
      homeArguments: [],
      WebContentsView: FakeView as unknown as typeof WebContentsView,
      bindOverlayView: () => {},
      onStateChange: () => {},
    });

    try {
      controller.setNotification({ open: true });
      await Promise.resolve();
      const before = hostFocusCalls;
      controller.setNotification({ open: false });
      assert.equal(hostFocusCalls, before + 1, "explicit close (e.g. Escape) must return focus to host window");
    } finally {
      controller.dispose();
    }
  });
});
