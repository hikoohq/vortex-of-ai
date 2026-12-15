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

interface LoadedPluginsView {
  PluginsView: ComponentType<Record<string, unknown>>;
  registerSkyI18n: () => void;
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");

let loadedPromise: Promise<LoadedPluginsView> | undefined;

function loadPluginsView(): Promise<LoadedPluginsView> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    const tmpFile = join(here, `.tmp-plugins-view-${process.pid}-${randomUUID()}.mjs`);
    try {
      await build({
        stdin: {
          contents: 'export { PluginsView } from "./PluginsView.tsx";\nexport { registerSkyI18n } from "./i18n.ts";\n',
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
      const mod = (await import(pathToFileURL(tmpFile).href)) as LoadedPluginsView;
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

function renderWithPlugin(
  PluginsView: ComponentType<Record<string, unknown>>,
  plugin: Record<string, unknown>,
  withBridge = true,
): string {
  const view = createElement(PluginsView, {
    inventory: {
      officialKeyConfigured: true,
      platformTarget: "darwin-arm64",
      plugins: [plugin],
      trustedPublishers: [],
    },
    inventoryError: "",
    hubError: "",
    onRefresh: () => {},
    onOpenInstall: () => {},
    onOpenTrust: () => {},
    notice: null,
    onNotice: () => {},
  });
  return renderToStaticMarkup(
    withBridge
      ? createElement(UiBridgeProvider, { bridge: stubBridge, scrollbars: "native", children: view })
      : view,
  );
}

describe("PluginsView detail standalone action & Hikoo card back", () => {
  it("shows 独立窗口 in DetailBar for enabled standalone plugins, hides it when disabled or non-standalone, and omits card back actions", async () => {
    const { PluginsView } = await loadPluginsView();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      const enabledHtml = renderWithPlugin(PluginsView, {
        id: "hikoo.echoes-of-ai",
        name: "AI的回响",
        kind: "ui",
        source: "installed",
        publisher: "official",
        enabled: true,
        activeVersion: "1.0.0",
        signatureStatus: "verified",
        state: "running",
        versions: [],
      });
      assert.match(enabledHtml, /独立窗口/);
      assert.match(enabledHtml, /paper-card-brand-mark">Hikoo<\/span>/);
      assert.doesNotMatch(enabledHtml, /paper-card-actions|paper-card-return|paper-card-confirm/);

      const disabledHtml = renderWithPlugin(PluginsView, {
        id: "hikoo.echoes-of-ai",
        name: "AI的回响",
        kind: "ui",
        source: "installed",
        publisher: "official",
        enabled: false,
        activeVersion: "1.0.0",
        signatureStatus: "verified",
        state: "disabled",
        versions: [],
      });
      assert.doesNotMatch(disabledHtml, /独立窗口/);

      const noBridgeHtml = renderWithPlugin(
        PluginsView,
        {
          id: "hikoo.echoes-of-ai",
          name: "AI的回响",
          kind: "ui",
          source: "installed",
          publisher: "official",
          enabled: true,
          activeVersion: "1.0.0",
          signatureStatus: "verified",
          state: "running",
          versions: [],
        },
        false,
      );
      assert.doesNotMatch(noBridgeHtml, /独立窗口/);

      const nonStandaloneHtml = renderWithPlugin(PluginsView, {
        id: "vortex.core",
        name: "Vortex Core",
        kind: "capability",
        source: "bundled",
        publisher: "official",
        enabled: true,
        activeVersion: "1.0.0",
        signatureStatus: "bundled",
        state: "running",
        versions: [],
      });
      assert.doesNotMatch(nonStandaloneHtml, /独立窗口/);
    } finally {
      i18n.set(prevLocale);
    }
  });
});
