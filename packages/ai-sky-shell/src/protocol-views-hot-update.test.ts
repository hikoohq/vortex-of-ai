import * as assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { build } from "esbuild";
import type { BrowserWindow, Protocol, WebContentsView } from "electron";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { createEmbeddedViewsController } from "./embedded-views-controller.js";
import { registerStaticProtocol } from "./protocol.js";
import { EmbeddedViewManager, type EmbeddedPluginUiHealthEvent } from "./views.js";

interface HotUpdateHelpersModule {
  derivePluginHotUpdateChrome: (state: unknown) => { phase: string; count: number; summary: string } | null;
  formatHotUpdateBlockReasons: (reasons?: readonly string[]) => string;
  formatHotUpdateRollbackCopy: (notice: {
    id: string;
    pluginId: string;
    pluginTitle: string;
    failedVersion: string;
    rollbackVersion: string;
    reason: string;
    at: string;
  }) => string;
  pluginHotUpdateSignature: (items: ReadonlyArray<{ pluginId: string; targetVersion: string }>) => string;
  registerSkyI18n: () => void;
}

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");
let helpersPromise: Promise<HotUpdateHelpersModule> | undefined;

function loadHelpers(): Promise<HotUpdateHelpersModule> {
  return (helpersPromise ??= (async () => {
    const {
      outputFiles: [bundle],
    } = await build({
      stdin: {
        contents: [
          'export { derivePluginHotUpdateChrome, formatHotUpdateBlockReasons, formatHotUpdateRollbackCopy, pluginHotUpdateSignature } from "./update-ui-helpers.ts";',
          'export { registerSkyI18n } from "./i18n.ts";',
        ].join("\n"),
        resolveDir: uiSrcDir,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      write: false,
      plugins: [
        {
          name: "hot-update-helpers-external",
          setup(builder) {
            builder.onResolve({ filter: /^(?:react(?:-dom)?(?:\/|$)|@hikoo-core\/)/ }, ({ path }) => ({
              path: import.meta.resolve(path),
              external: true,
            }));
          },
        },
      ],
    });
    const mod = (await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"))) as HotUpdateHelpersModule;
    mod.registerSkyI18n();
    return mod;
  })());
}

describe("StaticProtocolRegistry hot-update remount, caching, and pruning", () => {
  it("refreshes active host root on mountVersion, returns no-cache + ETag/304, and prunes unused mountKeys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sky-proto-hot-"));
    try {
      const v1Dir = join(dir, "v1");
      const v2Dir = join(dir, "v2");
      await mkdir(v1Dir, { recursive: true });
      await mkdir(v2Dir, { recursive: true });
      await writeFile(join(v1Dir, "index.html"), "<html>v1</html>");
      await writeFile(join(v2Dir, "index.html"), "<html>v2</html>");
      await writeFile(join(v2Dir, "app.js"), "console.log('v2');");

      let handler: ((request: Request) => Promise<Response>) | undefined;
      const protocol = {
        handle(_scheme: string, fn: (request: Request) => Promise<Response>) {
          handler = fn;
        },
      } as unknown as Protocol;

      const registry = registerStaticProtocol(protocol, { scheme: "vortex" });
      registry.mountVersion("hikoo.gate-of-ai", "0.1.12+11111111", v1Dir);
      assert.ok(handler);

      const resV1 = await handler(new Request("vortex://hikoo.gate-of-ai/index.html"));
      assert.equal(resV1.status, 200);
      assert.equal(await resV1.text(), "<html>v1</html>");
      assert.equal(resV1.headers.get("cache-control"), "no-cache");
      assert.equal(resV1.headers.get("etag"), '"0.1.12+11111111"');

      const res304 = await handler(new Request("vortex://hikoo.gate-of-ai/index.html", {
        headers: { "if-none-match": '"0.1.12+11111111"' },
      }));
      assert.equal(res304.status, 304);

      registry.mountVersion("hikoo.gate-of-ai", "0.1.13+22222222", v2Dir);
      const resV2Unversioned = await handler(new Request("vortex://hikoo.gate-of-ai/index.html"));
      assert.equal(resV2Unversioned.status, 200);
      assert.equal(await resV2Unversioned.text(), "<html>v2</html>");
      assert.equal(resV2Unversioned.headers.get("etag"), '"0.1.13+22222222"');

      const resV1StillMounted = await handler(new Request("vortex://hikoo.gate-of-ai/0.1.12+11111111/index.html"));
      assert.equal(resV1StillMounted.status, 200);
      assert.equal(await resV1StillMounted.text(), "<html>v1</html>");

      const resV2Html = await handler(new Request("vortex://hikoo.gate-of-ai/0.1.13+22222222/index.html"));
      assert.equal(resV2Html.headers.get("cache-control"), "no-cache");
      assert.equal(resV2Html.headers.get("etag"), '"0.1.13+22222222"');

      const removed = registry.pruneVersions("hikoo.gate-of-ai", ["0.1.13+22222222"]);
      assert.equal(removed, 1);
      const resV1AfterPrune = await handler(new Request("vortex://hikoo.gate-of-ai/0.1.12+11111111/index.html"));
      assert.equal(resV1AfterPrune.status, 404);
      const resV2AfterPrune = await handler(new Request("vortex://hikoo.gate-of-ai/0.1.13+22222222/app.js"));
      assert.equal(resV2AfterPrune.status, 200);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("plugin hot-update UI helper derivations and bilingual copy", () => {
  it("prioritizes applying > queued-apply > ready and preserves prerelease SemVer tags in summaries", async () => {
    const mod = await loadHelpers();
    const base = {
      channel: "stable",
      status: "ready",
      revision: 3,
      items: [
        { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.1", target: "any", phase: "observing" },
      ],
      recentRollbacks: [],
    };
    assert.equal(mod.derivePluginHotUpdateChrome(base), null);

    const silentApplying = {
      ...base,
      items: [
        { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.2", target: "any", phase: "applying", silentAutoApply: true },
      ],
    };
    assert.equal(mod.derivePluginHotUpdateChrome(silentApplying), null);

    const readyState = {
      ...base,
      items: [
        ...base.items,
        { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.2", target: "any", phase: "ready" },
      ],
    };
    const readyChrome = mod.derivePluginHotUpdateChrome(readyState);
    assert.equal(readyChrome?.phase, "ready");
    assert.equal(readyChrome?.count, 1);
    assert.match(readyChrome?.summary ?? "", /v0\.1\.12-rc\.2/);

    const queuedState = {
      ...readyState,
      items: [
        ...readyState.items,
        { pluginId: "hikoo.as-ai-has-written", targetVersion: "0.1.12-beta.1", target: "any", phase: "queued-apply", blockedReasons: ["active-turn", "dirty-view"] },
      ],
    };
    assert.equal(mod.derivePluginHotUpdateChrome(queuedState)?.phase, "queued");

    const userApplying = {
      ...queuedState,
      items: [
        ...queuedState.items,
        { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.2", target: "any", phase: "applying", userRequestedApply: true },
      ],
    };
    assert.equal(mod.derivePluginHotUpdateChrome(userApplying)?.phase, "applying");
    assert.equal(
      mod.pluginHotUpdateSignature([
        { pluginId: "hikoo.hand-of-ai", targetVersion: "0.1.12-rc.1" },
        { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.2" },
      ]),
      "hikoo.gate-of-ai@0.1.12-rc.2,hikoo.hand-of-ai@0.1.12-rc.1",
    );
  });

  it("formats watchdog and withdrawn rollback notices and block reasons in zh-CN and en", async () => {
    const mod = await loadHelpers();
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhWatchdog = mod.formatHotUpdateRollbackCopy({
        id: "rb-1",
        pluginId: "hikoo.gate-of-ai",
        pluginTitle: "网关",
        failedVersion: "0.1.12-rc.2",
        rollbackVersion: "0.1.11",
        reason: "watchdog-exit",
        at: "2026-12-29T12:00:00.000Z",
      });
      assert.equal(zhWatchdog, "「网关」新版本启动自检未通过，已自动回退至上一稳定版本（v0.1.11），当前工作不受影响。");
      assert.match(mod.formatHotUpdateBlockReasons(["active-turn", "dirty-view"]), /有进行中的对话回合.*页面存在未保存草稿/);

      i18n.set("en");
      const enWatchdog = mod.formatHotUpdateRollbackCopy({
        id: "rb-1",
        pluginId: "hikoo.gate-of-ai",
        pluginTitle: "Gateway",
        failedVersion: "0.1.12-rc.2",
        rollbackVersion: "0.1.11",
        reason: "watchdog-exit",
        at: "2026-12-29T12:00:00.000Z",
      });
      assert.equal(
        enWatchdog,
        '"Gateway" failed its startup health check and was automatically rolled back to v0.1.11. Your current work is unaffected.',
      );
      assert.match(mod.formatHotUpdateBlockReasons(["gateway-busy"]), /active gateway request or lease/);
    } finally {
      i18n.set(prev);
    }
  });
});

describe("EmbeddedViewManager & EmbeddedViewsController hot-update lifecycle guards", () => {
  it("reports mounting/cancelled without false load-failed on active dispose, and reports real main-frame failure once", async () => {
    const healthEvents: EmbeddedPluginUiHealthEvent[] = [];
    const childViews: WebContentsView[] = [];
    const hostWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
      on: () => hostWindow,
      off: () => hostWindow,
      webContents: { isDestroyed: () => false, on: () => {}, off: () => {} },
      contentView: {
        get children() { return childViews; },
        addChildView(view: WebContentsView) { childViews.push(view); },
        removeChildView(view: WebContentsView) {
          const i = childViews.indexOf(view);
          if (i >= 0) childViews.splice(i, 1);
        },
      },
    } as unknown as BrowserWindow;

    let rejectPendingLoad!: (err: Error) => void;
    let mode: "abort" | "fail" = "abort";
    const manager = new EmbeddedViewManager({
      window: hostWindow,
      preloadPath: "/fake/preload.cjs",
      onPluginUiHealth: (event) => healthEvents.push(event),
      createView: () => {
        const wc = Object.assign(new EventEmitter(), {
          id: Math.floor(Math.random() * 10000),
          destroyed: false,
          isDestroyed() { return this.destroyed; },
          close() { this.destroyed = true; },
          setWindowOpenHandler: () => {},
          getURL: () => "",
          send: () => {},
          focus: () => {},
          loadURL: () => new Promise<void>((_res, rej) => {
            if (mode === "abort") rejectPendingLoad = rej;
            else rej(new Error("ERR_FAILED (-2)"));
          }),
        });
        return {
          webContents: wc,
          setBounds: () => {},
          setVisible: () => {},
          setBackgroundColor: () => {},
        } as unknown as WebContentsView;
      },
    });

    const mountAbort = manager.mount({
      id: "plugin-hikoo-gate-of-ai",
      url: "vortex://hikoo.gate-of-ai/0.1.12-rc.1+aaaa/index.html",
      pluginId: "hikoo.gate-of-ai",
    });
    await new Promise((r) => setTimeout(r, 10));
    manager.dispose("plugin-hikoo-gate-of-ai");
    rejectPendingLoad(Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 }));
    await assert.rejects(mountAbort);
    assert.deepEqual(healthEvents.map((e) => `${e.healthy}:${e.reason}`), ["true:mounting", "true:cancelled"]);

    healthEvents.length = 0;
    mode = "fail";
    await assert.rejects(manager.mount({
      id: "plugin-hikoo-gate-of-ai",
      url: "vortex://hikoo.gate-of-ai/0.1.12-rc.2+bbbb/index.html",
      pluginId: "hikoo.gate-of-ai",
    }));
    assert.deepEqual(healthEvents.map((e) => `${e.healthy}:${e.reason}`), ["true:mounting", "false:load-failed"]);
    manager.disposeAll();
  });

  it("suspends reloadStaleView show while shell overlay is open and clears hung state after rollback remount", async () => {
    const calls: string[] = [];
    let overlayOpen = true;
    const activePageRef = { current: "plugin-hikoo-gate-of-ai" };
    const pendingFocusRef = { current: null };
    const toolsV1 = [{ id: "hikoo.gate-of-ai", embeddedUrl: "vortex://hikoo.gate-of-ai/0.1.12-rc.2+bad/index.html" }];
    const toolsV2 = [{ id: "hikoo.gate-of-ai", embeddedUrl: "vortex://hikoo.gate-of-ai/0.1.12-rc.1+good/index.html" }];
    const controller = createEmbeddedViewsController({
      views: {
        mount: async ({ id }) => { calls.push(`mount:${id}`); return { id, url: "" }; },
        setBounds: async () => {},
        show: async (id) => { calls.push(`show:${id}`); },
        hide: async (id) => { calls.push(`hide:${id}`); },
        dispose: async (id) => { calls.push(`dispose:${id}`); },
        capture: async () => null,
      },
      bridge: null,
      activePageRef,
      pendingFocusRef,
      toolsRef: { current: toolsV2 },
      resolveSlot: (pageId) => ({ pageId, kind: "plugin" }),
      resolveTool: (tools) => tools[0],
      viewIdForPage: (pageId) => pageId,
      computeBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      canShowView: () => !overlayOpen,
      onStateChange: () => {},
      formatViewError: (k) => k,
    });

    // Mount initial view while overlay is closed, then mark it unresponsive (hung)
    overlayOpen = false;
    await controller.syncActive("plugin-hikoo-gate-of-ai", toolsV1);
    controller.handleViewStateEvent({ id: "plugin-hikoo-gate-of-ai", state: "unresponsive" });
    assert.equal(controller.getVisibleViewId(), null);

    // Open overlay, then trigger rollback reloadStaleView: must dispose & remount hidden (ZERO show while overlay open!)
    calls.length = 0;
    overlayOpen = true;
    await controller.reloadStaleView("plugin-hikoo-gate-of-ai", toolsV2);
    assert.deepEqual(calls, ["dispose:plugin-hikoo-gate-of-ai", "mount:plugin-hikoo-gate-of-ai"]);

    // Close overlay and restore active view: hung flag must be cleared so healthy rollback view shows cleanly
    overlayOpen = false;
    await controller.syncActive("plugin-hikoo-gate-of-ai", toolsV2);
    assert.equal(controller.getVisibleViewId(), "plugin-hikoo-gate-of-ai");
    assert.equal(calls.includes("show:plugin-hikoo-gate-of-ai"), true);
  });
});
