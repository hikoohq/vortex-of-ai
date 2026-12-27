import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_UI_PREFERENCES, type UiBridge } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";

interface LoadedSkyFallbackModule {
  EmbeddedPlaceholder: ComponentType<Record<string, unknown>>;
  CatalogView: ComponentType<Record<string, unknown>>;
  slotForPageId: (pageId: string) => Record<string, unknown> | undefined;
  hasPluginIssue: (item: Record<string, unknown>) => boolean;
  resolveMarketTargetForPlugin: (
    pluginId: string | undefined,
    inventory: Record<string, unknown> | null | undefined,
  ) => { tab: "market" | "installed"; itemId?: string };
  resolveMarketRecoveryPlan: (marketPlugin?: Record<string, unknown>) => {
    kind: "rollback" | "bundled-downgrade" | "bundled";
    currentVersion?: string;
    targetVersion?: string;
    target?: string;
  };
  buildMarketRecoveryRpc: (plan: Record<string, unknown>) => {
    method: string;
    params: Record<string, unknown>;
  };
  registerSkyI18n: () => void;
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

let loadedPromise: Promise<LoadedSkyFallbackModule> | undefined;

function loadSkyFallbackModule(): Promise<LoadedSkyFallbackModule> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    const tmpFile = join(here, `.tmp-sky-fallback-${process.pid}-${randomUUID()}.mjs`);
    try {
      await build({
        stdin: {
          contents: [
            'export { EmbeddedPlaceholder } from "./skyChrome.tsx";',
            'export { CatalogView } from "./CatalogView.tsx";',
            'export { slotForPageId, hasPluginIssue, resolveMarketTargetForPlugin, resolveMarketRecoveryPlan, buildMarketRecoveryRpc } from "./types.ts";',
            'export { registerSkyI18n } from "./i18n.ts";',
          ].join("\n"),
          resolveDir: uiSrcDir,
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        platform: "node",
        target: "es2022",
        jsx: "automatic",
        packages: "external",
        outfile: tmpFile,
      });
      const mod = (await import(pathToFileURL(tmpFile).href)) as LoadedSkyFallbackModule;
      mod.registerSkyI18n();
      return mod;
    } finally {
      await rm(tmpFile, { force: true });
    }
  })();
  return loadedPromise;
}

const stubBridge: UiBridge = {
  platform: "darwin",
  nodeId: "local",
  invoke: async <T,>() => ({}) as T,
  onEvent: () => () => {},
  getPreferences: async () => DEFAULT_UI_PREFERENCES,
  setPreferences: async () => DEFAULT_UI_PREFERENCES,
  onPreferencesChange: () => () => {},
};

describe("Market recovery fallback and Catalog error badge migration", () => {
  it("renders bundled market recovery CTA on market slot and Plugins & Market link on other uninstalled slots", async () => {
    const { EmbeddedPlaceholder, slotForPageId } = await loadSkyFallbackModule();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const marketSlot = slotForPageId("market")!;
      const gateSlot = slotForPageId("plugin-hikoo-gate-of-ai")!;
      const marketMissingHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: marketSlot,
            installed: false,
            hasViews: true,
            onOpenTool: () => {},
            onOpenPlugins: () => {},
            onRecoverMarket: () => {},
            onRetry: () => {},
          }),
        }),
      );
      assert.match(marketMissingHtml, /恢复随壳内置市场/);
      assert.doesNotMatch(marketMissingHtml, /插件管理/);

      const marketErrorHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: marketSlot,
            installed: true,
            hasViews: true,
            loadError: "crashed",
            onOpenTool: () => {},
            onOpenPlugins: () => {},
            onRecoverMarket: () => {},
            onRetry: () => {},
          }),
        }),
      );
      assert.match(marketErrorHtml, /恢复随壳内置市场/);
      assert.match(marketErrorHtml, /重新载入/);

      const gateMissingHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: gateSlot,
            installed: false,
            hasViews: true,
            onOpenTool: () => {},
            onOpenPlugins: () => {},
          }),
        }),
      );
      assert.match(gateMissingHtml, /前往插件与市场安装/);
      assert.doesNotMatch(gateMissingHtml, /插件管理/);

      i18n.set("en");
      const enMarketMissingHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: marketSlot,
            installed: false,
            hasViews: true,
            onOpenTool: () => {},
            onOpenPlugins: () => {},
            onRecoverMarket: () => {},
          }),
        }),
      );
      assert.match(enMarketMissingHtml, /Restore bundled market/);
      assert.doesNotMatch(enMarketMissingHtml, /[\u4e00-\u9fff]/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("moves plugin error badge from settings card to market card in CatalogView", async () => {
    const { CatalogView } = await loadSkyFallbackModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      const html = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(CatalogView, {
            tools: [],
            resources: [],
            hubError: "",
            pluginErrorCount: 2,
            onRefresh: () => {},
            onGotoPage: () => {},
            onOpenMarketInstalled: () => {},
            onOpenSettingsHarness: () => {},
            onOpenTool: () => {},
          }),
        }),
      );
      const cards = html.split('role="listitem"');
      const marketCard = cards.find((chunk) => chunk.includes(">插件与市场<"));
      const settingsCard = cards.find((chunk) => chunk.includes(">设置<"));
      assert.ok(marketCard && marketCard.includes("hikoo-codex-badge"), "market card should carry plugin error badge");
      assert.ok(settingsCard && !settingsCard.includes("hikoo-codex-badge"), "settings card must not carry plugin error badge");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders skeletons instead of uninstalled empty states while catalog tools are still loading (W10/W11)", async () => {
    const { EmbeddedPlaceholder, CatalogView, slotForPageId } = await loadSkyFallbackModule();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const gateSlot = slotForPageId("plugin-hikoo-gate-of-ai")!;
      const embedLoadingHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: gateSlot,
            installed: false,
            hasViews: false,
            catalogLoading: true,
            onOpenTool: () => {},
            onOpenPlugins: () => {},
          }),
        }),
      );
      assert.match(embedLoadingHtml, /sp-skeleton-line/);
      assert.match(embedLoadingHtml, /aria-busy="true"/);
      assert.doesNotMatch(embedLoadingHtml, /尚未安装/);
      assert.doesNotMatch(embedLoadingHtml, /需要在 Hikoo 桌面壳内运行/);

      const catalogLoadingHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(CatalogView, {
            tools: [],
            toolsLoaded: false,
            resources: [],
            hubError: "",
            onRefresh: () => {},
            onGotoPage: () => {},
            onOpenMarketInstalled: () => {},
            onOpenSettingsHarness: () => {},
            onOpenTool: () => {},
          }),
        }),
      );
      assert.match(catalogLoadingHtml, /正在盘点书阁…/);
      assert.match(catalogLoadingHtml, /hikoo-codex-card--skeleton/);
      assert.doesNotMatch(catalogLoadingHtml, /未安装/);
      assert.doesNotMatch(catalogLoadingHtml, /已就绪 0/);

      i18n.set("en");
      const catalogLoadingEn = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(CatalogView, {
            tools: [],
            toolsLoaded: false,
            resources: [],
            hubError: "",
            onRefresh: () => {},
            onGotoPage: () => {},
            onOpenMarketInstalled: () => {},
            onOpenSettingsHarness: () => {},
            onOpenTool: () => {},
          }),
        }),
      );
      assert.match(catalogLoadingEn, /Loading catalog…/);
      assert.doesNotMatch(catalogLoadingEn, /Not installed/);
      assert.doesNotMatch(catalogLoadingEn, /[\u4e00-\u9fff]/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("handles uninstalled bundled plugins (M01) and versioned market recovery plans (M04)", async () => {
    const {
      EmbeddedPlaceholder,
      slotForPageId,
      hasPluginIssue,
      resolveMarketTargetForPlugin,
      resolveMarketRecoveryPlan,
      buildMarketRecoveryRpc,
    } = await loadSkyFallbackModule();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const inv = {
        plugins: [
          { id: "hikoo.gate-of-ai", source: "available", state: "available", enabled: false, signatureStatus: "bundled", versions: [] },
          { id: "hikoo.hand-of-ai", source: "installed", state: "disabled", enabled: false, signatureStatus: "verified", versions: [] },
        ],
      };
      assert.equal(hasPluginIssue(inv.plugins[0]), false);
      assert.deepEqual(resolveMarketTargetForPlugin("hikoo.gate-of-ai", inv), { tab: "market", itemId: "hikoo.gate-of-ai" });
      assert.deepEqual(resolveMarketTargetForPlugin("hikoo.hand-of-ai", inv), { tab: "installed", itemId: "hikoo.hand-of-ai" });

      const gateSlot = slotForPageId("plugin-hikoo-gate-of-ai")!;
      const gateAvailHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: gateSlot,
            installed: false,
            hasViews: true,
            availableBundled: true,
            onOpenTool: () => {},
            onOpenPlugins: () => {},
            onInstallBundled: () => {},
          }),
        }),
      );
      assert.match(gateAvailHtml, /data-action="install-bundled-slot"/);
      assert.match(gateAvailHtml, /一键安装随壳内置/);
      assert.match(gateAvailHtml, /前往插件与市场安装/);

      const rollbackPlan = resolveMarketRecoveryPlan({
        id: "hikoo.market",
        activeVersion: "0.2.0",
        marketRecovery: { kind: "rollback", version: "0.1.9", target: "any" },
      });
      assert.equal(rollbackPlan.kind, "rollback");
      assert.deepEqual(buildMarketRecoveryRpc(rollbackPlan), {
        method: "throne.plugins.rollback",
        params: { id: "hikoo.market", version: "0.1.9", target: "any" },
      });

      const bundledPlan = resolveMarketRecoveryPlan({
        id: "hikoo.market",
        activeVersion: "0.2.0",
        marketRecovery: { kind: "bundled", version: "0.1.8", target: "any" },
      });
      assert.equal(bundledPlan.kind, "bundled-downgrade");
      assert.deepEqual(buildMarketRecoveryRpc(bundledPlan), {
        method: "throne.plugins.installBundled",
        params: { id: "hikoo.market", allowRecoveryDowngrade: true },
      });
      assert.equal(resolveMarketRecoveryPlan(undefined).kind, "bundled");

      const marketSlot = slotForPageId("market")!;
      const marketRollbackHtml = renderToStaticMarkup(
        createElement(UiBridgeProvider, {
          bridge: stubBridge,
          scrollbars: "native",
          children: createElement(EmbeddedPlaceholder, {
            slot: marketSlot,
            installed: false,
            hasViews: true,
            marketPlugin: {
              id: "hikoo.market",
              activeVersion: "0.2.0",
              marketRecovery: { kind: "rollback", version: "0.1.9", target: "any" },
            },
            onOpenTool: () => {},
            onOpenPlugins: () => {},
            onRecoverMarket: () => {},
          }),
        }),
      );
      assert.match(marketRollbackHtml, /v0\.2\.0/);
      assert.match(marketRollbackHtml, /v0\.1\.9/);
      assert.match(marketRollbackHtml, /回滚至已验证版本 v0\.1\.9/);
    } finally {
      i18n.set(prevLocale);
    }
  });
});
