import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_UI_PREFERENCES,
  type HarnessAccountSummary,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import {
  FakeElement,
  getReactProps as reactProps,
  withFakeDom as withSharedFakeDom,
  type FakeDocument,
} from "@hikoo-core/ai-weaver-ui/testing/dom";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import { PaperToastProvider } from "./paper-toast.js";

const MENU_TRIGGER = 'data-action-menu-trigger="true"';
const BROWSER_ITEM = "browser";

function makeManaged(overrides: Partial<HarnessAccountSummary> = {}): HarnessAccountSummary {
  return {
    id: "acc-1",
    targetId: "codex-cli",
    label: "主力 Plus",
    lastAuthState: "logged-in",
    rank: 1,
    enabled: true,
    usedBy: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeNative(): HarnessAccountSummary {
  return makeManaged({ id: "native-codex-cli", isNative: true, label: "本机原生", accountLabel: undefined, rank: 2 });
}

function withLocale<T>(locale: string, fn: () => T): T {
  const prev = i18n.get();
  i18n.set(locale);
  try { return fn(); } finally { i18n.set(prev); }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const PREFS: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", theme: "day", density: "compact", sound: false };

function withFakeDom<T>(fn: (env: { document: FakeDocument; container: FakeElement }) => Promise<T>): Promise<T> {
  return withSharedFakeDom(async ({ document, window, container }) => {
    const raf = (cb: (time: number) => void) => { cb(Date.now()); return 1 as unknown as ReturnType<typeof setTimeout>; };
    window.requestAnimationFrame = raf;
    window.cancelAnimationFrame = () => {};
    (globalThis as Record<string, unknown>).requestAnimationFrame = raf;
    (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};
    return await fn({ document: document as FakeDocument, container: container as FakeElement });
  });
}

function makeBridge(invoke: (method: string, params?: Record<string, unknown>) => Promise<unknown>, calls: Array<[string, Record<string, unknown> | undefined]>, prefs: UiPreferences = PREFS): UiBridge {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push([method, params]);
      return (await invoke(method, params)) as T;
    },
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async () => prefs,
    onPreferencesChange: () => () => {},
  };
}

function menuTriggers(document: FakeDocument): FakeElement[] {
  return document.body.findAll((el) => el.getAttribute("data-action-menu-trigger") === "true");
}

function browserItems(document: FakeDocument): FakeElement[] {
  return document.body.findAll((el) => el.getAttribute("data-action-menu-item") === BROWSER_ITEM);
}

function click(element: FakeElement): void {
  (reactProps(element)?.onClick as (e: unknown) => void)({});
}

describe("HarnessAccountsPanel open dedicated browser for managed accounts", () => {
  it("keeps the browser action inside the managed row menu and never renders it for native-only rows", () => {
    for (const [locale, label] of [["zh-CN", "打开浏览器"], ["en", "Open Browser"]] as const) {
      const managedHtml = withLocale(locale, () =>
        renderToStaticMarkup(
          <HarnessAccountsPanel harnessId="codex-main" targetId="codex-cli" targetName="Codex"
            accounts={[makeManaged()]} loading={false} onReload={async () => undefined} />,
        ));
      assert.ok(managedHtml.includes(MENU_TRIGGER), `expected a row action menu in ${locale} markup`);
      assert.doesNotMatch(managedHtml, /harness-account-open-browser/, "browser action must not sit inline in the crowded action cell");

      const nativeHtml = withLocale(locale, () =>
        renderToStaticMarkup(
          <HarnessAccountsPanel harnessId="codex-main" targetId="codex-cli" targetName="Codex"
            accounts={[makeNative()]} loading={false} onReload={async () => undefined} />,
        ));
      assert.ok(!nativeHtml.includes(MENU_TRIGGER), `native-only ${locale} markup should not expose the managed action menu`);
      assert.ok(!nativeHtml.includes(label), `native-only ${locale} markup should not show ${label}`);
    }
  });

  it("invokes browsers.open({ accountId }) from the menu, guards re-entry, and reports isolated/fallback/error feedback", async () => {
    await withFakeDom(async ({ document, container }) => {
      let release!: (value: unknown) => void;
      let mode: "pending" | "fallback" | "error" = "pending";
      const calls: Array<[string, Record<string, unknown> | undefined]> = [];
      const bridge = makeBridge(async (method) => {
        assert.equal(method, "browsers.open");
        if (mode === "pending") {
          const result = await new Promise((resolve) => { release = resolve; });
          return result;
        }
        if (mode === "fallback") return { isolated: false, warnings: [{ code: "BROWSER_NOT_ISOLATED" }] };
        throw { code: "NOT_FOUND", message: "Harness account not found.", details: { code: "ACCOUNT_NOT_FOUND", accountId: "acc-1" } };
      }, calls);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <PaperToastProvider>
              <HarnessAccountsPanel harnessId="codex-main" targetId="codex-cli" targetName="Codex"
                accounts={[makeManaged(), makeNative()]} loading={false} onReload={async () => undefined} />
            </PaperToastProvider>
          </UiBridgeProvider>,
        );
        await flushMicrotasks();
      });
      assert.equal(menuTriggers(document).length, 1, "only the managed account exposes the row action menu");

      const openBrowserItem = async () => {
        await act(async () => { click(menuTriggers(document)[0]!); await flushMicrotasks(); });
        const item = browserItems(document)[0];
        assert.ok(item, "browser menu item should be rendered");
        assert.match(item.textContent ?? "", /打开浏览器/);
        return item;
      };

      const firstItem = await openBrowserItem();
      // Re-entrant click while the first request is in flight is ignored.
      await act(async () => { click(firstItem); });
      await act(async () => { click(menuTriggers(document)[0]!); await flushMicrotasks(); });
      assert.deepEqual(calls.map(([m, p]) => [m, p]), [["browsers.open", { accountId: "acc-1" }]]);
      await act(async () => { release({ isolated: true, warnings: [] }); await flushMicrotasks(); });
      assert.match(document.body.textContent ?? "", /已打开账号「主力 Plus」的专属浏览器/);

      mode = "fallback";
      const fallbackItem = await openBrowserItem();
      await act(async () => { click(fallbackItem); await flushMicrotasks(); });
      assert.match(document.body.textContent ?? "", /未检测到支持隔离配置目录的浏览器，已回退系统默认浏览器/);

      mode = "error";
      const errorItem = await openBrowserItem();
      await act(async () => { click(errorItem); await flushMicrotasks(); });
      assert.match(document.body.textContent ?? "", /该官方账号已失效或已被删除，请刷新账号列表后重试/);
      assert.doesNotMatch(document.body.textContent ?? "", /身份没能保存/);
      assert.equal(calls.length, 3);
      await act(async () => { root.unmount(); });
    });
  });

  it("labels the browser menu item in English", async () => {
    const previous = i18n.get();
    i18n.set("en");
    try {
      await withFakeDom(async ({ document, container }) => {
        const calls: Array<[string, Record<string, unknown> | undefined]> = [];
        const bridge = makeBridge(async () => ({ isolated: true, warnings: [] }), calls, { ...PREFS, locale: "en" });
        const root = createRoot(container as unknown as Element);
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <PaperToastProvider>
                <HarnessAccountsPanel harnessId="codex-main" targetId="codex-cli" targetName="Codex"
                  accounts={[makeManaged({ label: "Main Plus" })]} loading={false} onReload={async () => undefined} />
              </PaperToastProvider>
            </UiBridgeProvider>,
          );
          await flushMicrotasks();
        });
        await act(async () => { click(menuTriggers(document)[0]!); await flushMicrotasks(); });
        const item = browserItems(document)[0]!;
        assert.match(item.textContent ?? "", /Open Browser/);
        await act(async () => { click(item); await flushMicrotasks(); });
        assert.match(document.body.textContent ?? "", /Opened the dedicated browser for “Main Plus”/);
        assert.deepEqual(calls.map(([m, p]) => [m, p]), [["browsers.open", { accountId: "acc-1" }]]);
        await act(async () => { root.unmount(); });
      });
    } finally {
      i18n.set(previous);
    }
  });
});
