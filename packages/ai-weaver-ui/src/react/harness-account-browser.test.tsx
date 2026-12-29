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

const OPEN_BROWSER_ACTION = "harness-account-open-browser";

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

function makeBridge(invoke: (method: string, params?: Record<string, unknown>) => Promise<unknown>, calls: Array<[string, Record<string, unknown> | undefined]>): UiBridge {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push([method, params]);
      return (await invoke(method, params)) as T;
    },
    onEvent: () => () => {},
    getPreferences: async () => PREFS,
    setPreferences: async () => PREFS,
    onPreferencesChange: () => () => {},
  };
}

describe("HarnessAccountsPanel open dedicated browser for managed accounts", () => {
  it("renders the open-browser action for managed accounts only in both locales", () => {
    for (const [locale, label] of [["zh-CN", "打开浏览器"], ["en", "Open Browser"]] as const) {
      const managedHtml = withLocale(locale, () =>
        renderToStaticMarkup(
          <HarnessAccountsPanel harnessId="codex-main" targetId="codex-cli" targetName="Codex"
            accounts={[makeManaged()]} loading={false} onReload={async () => undefined} />,
        ));
      assert.match(managedHtml, new RegExp(`data-action="${OPEN_BROWSER_ACTION}"`));
      assert.ok(managedHtml.includes(label), `expected ${label} in ${locale} markup`);

      const nativeHtml = withLocale(locale, () =>
        renderToStaticMarkup(
          <HarnessAccountsPanel harnessId="codex-main" targetId="codex-cli" targetName="Codex"
            accounts={[makeNative()]} loading={false} onReload={async () => undefined} />,
        ));
      assert.doesNotMatch(nativeHtml, new RegExp(OPEN_BROWSER_ACTION));
    }
  });

  it("invokes browsers.open({ accountId }), guards re-entry, and reports isolated/fallback/error feedback", async () => {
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
        throw { code: "NOT_FOUND", message: "Harness account not found." };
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
      const buttons = document.body.findAll((el) => el.getAttribute("data-action") === OPEN_BROWSER_ACTION);
      assert.equal(buttons.length, 1, "only the managed account exposes the open-browser action");
      const button = buttons[0]!;

      // Re-entrant click while the first request is in flight is ignored.
      await act(async () => { (reactProps(button)?.onClick as (e: unknown) => void)({}); });
      await act(async () => { (reactProps(button)?.onClick as (e: unknown) => void)({}); });
      assert.deepEqual(calls.map(([m, p]) => [m, p]), [["browsers.open", { accountId: "acc-1" }]]);
      await act(async () => { release({ isolated: true, warnings: [] }); await flushMicrotasks(); });
      assert.match(document.body.textContent ?? "", /已打开账号「主力 Plus」的专属浏览器/);

      mode = "fallback";
      const fallbackButton = document.body.findAll((el) => el.getAttribute("data-action") === OPEN_BROWSER_ACTION)[0]!;
      await act(async () => { (reactProps(fallbackButton)?.onClick as (e: unknown) => void)({}); await flushMicrotasks(); });
      assert.match(document.body.textContent ?? "", /未检测到支持隔离配置目录的浏览器，已回退系统默认浏览器/);

      mode = "error";
      const errorButton = document.body.findAll((el) => el.getAttribute("data-action") === OPEN_BROWSER_ACTION)[0]!;
      await act(async () => { (reactProps(errorButton)?.onClick as (e: unknown) => void)({}); await flushMicrotasks(); });
      assert.match(document.body.textContent ?? "", /未找到对应记录/);
      assert.equal(calls.length, 3);
      await act(async () => { root.unmount(); });
    });
  });
});
