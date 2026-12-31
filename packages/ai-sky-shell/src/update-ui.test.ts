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
  HOST_MCP_STALE_EVENT,
  type HostMcpStaleStatus,
  type ShellViewsBridge,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import { FakeElement, flushMicrotasks, getReactProps, withFakeDom } from "./test/feedback-ui-fixture.js";

interface LoadedUpdateUiModule {
  BookShellApp: ComponentType<{ views: ShellViewsBridge | null }>;
  SettingsView: ComponentType<{
    active?: boolean;
    activeTab: string;
    onTabChange: (tab: string) => void;
    pathInstalled: boolean;
    onOpenPath: () => void;
  }>;
  SHELL_SLOTS: readonly { pageId: string }[];
  formatUpdateFailureReason: (kind: "check" | "download" | "install", rawMessage?: string) => string;
  formatHotUpdateFailureCopy: (errorCode?: string) => string;
  formatUnofficialBuildWarning: () => string;
  isUnofficialBuildTrust: (trust: unknown) => boolean;
  normalizeBuildTrust: (raw: unknown) => { reason: string; repositoryUrl: string; releasesUrl: string } | null;
  parseReleaseNotesBlocks: (notesMd: string) => Array<{ kind: string; text?: string; items?: string[] }>;
  registerSkyI18n: () => void;
}

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const uiSrcDir = join(pkgRoot, "desktop", "ui-src");
let loadedPromise: Promise<LoadedUpdateUiModule> | undefined;

function loadModule(): Promise<LoadedUpdateUiModule> {
  return (loadedPromise ??= (async () => {
    const {
      outputFiles: [bundle],
    } = await build({
      stdin: {
        contents: [
          'export { BookShellApp } from "./BookShellApp.tsx";',
          'export { SettingsView } from "./SettingsView.tsx";',
          'export { SHELL_SLOTS } from "./types.ts";',
          'export { formatHotUpdateFailureCopy, formatUnofficialBuildWarning, formatUpdateFailureReason, isUnofficialBuildTrust, normalizeBuildTrust, parseReleaseNotesBlocks } from "./update-ui-helpers.ts";',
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
          name: "update-ui-test-imports",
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
    const mod = (await import(url)) as LoadedUpdateUiModule;
    mod.registerSkyI18n();
    return mod;
  })());
}

function clickReactElement(el: FakeElement): void {
  const onClick = getReactProps(el)?.onClick as ((ev?: unknown) => void) | undefined;
  assert.ok(onClick, `Expected React onClick handler on ${el.tagName} (${el.className})`);
  onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el });
}

function installShellDomWithUpdateControls(
  document: FakeElement["ownerDocument"],
  slotPageIds: readonly string[],
) {
  assert.ok(document);
  const g = globalThis as Record<string, unknown>;
  const prevCss = g.CSS;
  const storage = new Map<string, string>();
  const win = g.window as Record<string, unknown>;
  const prevLocalStorage = win.localStorage;
  win.localStorage = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
  };
  g.CSS = { escape: (val: string) => val, supports: () => false };

  const patchEl = (el: FakeElement) => {
    const anyEl = el as unknown as Record<string, unknown>;
    if (typeof anyEl.append !== "function") {
      anyEl.append = (...nodes: FakeElement[]) => { for (const n of nodes) el.appendChild(n); };
    }
  };
  const triggerDomClick = (el: FakeElement) => {
    el.dispatchEvent({ type: "click" });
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
  const catalogReturn = makeEl("button", "catalog-return", "catalog-return");
  const updatePill = makeEl("button", "btn-sky-update", "sky-update-pill");
  updatePill.setAttribute("hidden", "");
  (updatePill as unknown as { hidden: boolean }).hidden = true;
  const updatePillDot = makeEl("span", undefined, "sky-update-pill-dot");
  const updateLabelFull = makeEl("span", "sky-update-label-full", "sky-update-pill-label-full");
  const updateLabelShort = makeEl("span", "sky-update-label-short", "sky-update-pill-label-short");
  updatePill.appendChild(updatePillDot);
  updatePill.appendChild(updateLabelFull);
  updatePill.appendChild(updateLabelShort);
  utilityBar.appendChild(catalogReturn);
  utilityBar.appendChild(updatePill);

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
    updatePill,
    updateLabelFull,
    updateLabelShort,
    updateBannerSlot,
    storage,
    triggerDomClick,
    cleanup: () => {
      g.CSS = prevCss;
      win.localStorage = prevLocalStorage;
    },
  };
}

function makeUpdatePayload(patch: Record<string, unknown> = {}) {
  return {
    currentVersion: "0.1.6",
    appCode: "desktop-main",
    channel: "stable",
    os: "macos",
    arch: "arm64",
    origin: "https://hikoo.ai",
    downloadPageUrl: "https://hikoo.ai/download?channel=stable",
    status: "idle",
    downloadState: "idle",
    downloadedBytes: 0,
    totalBytes: 0,
    installState: "idle",
    ...patch,
  };
}

async function clickUpdateCenterAction(
  document: NonNullable<FakeElement["ownerDocument"]>,
  dom: { updatePill: FakeElement; triggerDomClick(el: FakeElement): void },
  action: string,
  closeAfter = true,
): Promise<void> {
  let panel = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
  if (!panel) {
    await act(async () => {
      dom.triggerDomClick(dom.updatePill);
      await flushMicrotasks();
    });
    panel = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
  }
  assert.ok(panel, `expected Update Center popover for action ${action}`);
  const btn = panel.findAll((el) => el.getAttribute("data-action") === action)[0];
  assert.ok(btn, `expected Update Center button [data-action="${action}"]`);
  await act(async () => {
    clickReactElement(btn);
    await flushMicrotasks();
  });
  if (closeAfter) {
    const closeBtn = document.body.findAll((el) => el.getAttribute("data-action") === "update-center-close")[0];
    if (closeBtn) {
      await act(async () => {
        clickReactElement(closeBtn);
        await flushMicrotasks();
      });
    }
  }
}

async function mountUpdateShell(
  document: FakeElement["ownerDocument"],
  container: FakeElement,
  mod: LoadedUpdateUiModule,
  options?: {
    initialUpdateStatus?: Record<string, unknown>;
    initialHostMcpItems?: HostMcpStaleStatus[];
    initialPreferences?: Partial<UiPreferences>;
    onCheck?: () => Promise<unknown> | unknown;
    onDownload?: () => Promise<unknown> | unknown;
    onMarketUpdateAll?: () => Promise<unknown> | unknown;
    onHostMcpReload?: (params: unknown) => Promise<unknown> | unknown;
    tools?: Array<Record<string, unknown>>;
    views?: unknown;
  },
) {
  const dom = installShellDomWithUpdateControls(
    document,
    mod.SHELL_SLOTS.map((s) => s.pageId),
  );
  const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  const invoked: Array<{ method: string; params: unknown }> = [];
  const openedExternalUrls: string[] = [];
  const prefs: UiPreferences = {
    ...DEFAULT_UI_PREFERENCES,
    locale: "zh-CN",
    startupLanding: "catalog",
    ...options?.initialPreferences,
  };
  let initialUpdateStatus: Record<string, unknown> = options?.initialUpdateStatus ?? makeUpdatePayload();
  let hostMcpItems: HostMcpStaleStatus[] = options?.initialHostMcpItems ?? [];

  const bridge: UiBridge = {
    platform: "darwin",
    invoke: async <T,>(method: string, params?: unknown) => {
      invoked.push({ method, params });
      if (method === "shell.update.status") return initialUpdateStatus as T;
      if (method === "shell.listTools") return (options?.tools ?? []) as T;
      if (method === "throne.plugins.inventory") return { plugins: [] } as T;
      if (method === "harnesses.list") return { harnesses: [], adapters: [] } as T;
      if (method === "gateways.list") return { gateways: [] } as T;
      if (method === "throne.call") {
        const inner = (params as { method?: string } | undefined)?.method;
        if (inner === "resources.list") return { resources: [] } as T;
        if (inner === "terminal.list") return { sessions: [] } as T;
        if (inner === "harnesses.list") return { harnesses: [], adapters: [] } as T;
        if (inner === "gateways.list") return { gateways: [] } as T;
      }
      if (method === "shell.overlay.state") {
        return { notificationOpen: false, notificationAvailable: false, terminalOpen: false, quickFeedbackOpen: false, quickFeedbackAvailable: false } as T;
      }
      if (method === "notifications.list") return { unreadCount: 0, items: [] } as T;
      if (method === "notifications.unreadCount") return { unreadCount: 0 } as T;
      if (method === "shell.macosPermissions.status") {
        return { supported: false, accessibility: { detectable: false, trusted: false }, automation: { detectable: false } } as T;
      }
      if (method === "shell.autostart.get") return { supported: false, enabled: false } as T;
      if (method === "shell.autostart.backgroundServices.list") return { supported: false, items: [] } as T;
      if (method === "shell.backgroundServices.list") return { supported: false, services: [] } as T;
      if (method === "shell.update.check") return (await options?.onCheck?.()) as T;
      if (method === "shell.update.download") return (await options?.onDownload?.()) as T;
      if (method === "shell.update.marketUpdateAll") return (await options?.onMarketUpdateAll?.()) as T;
      if (method === "shell.update.installAndRestart") return { started: true, mode: "auto-install", path: "/tmp/Hikoo.dmg" } as T;
      if (method === "hostMcp.status") return { items: hostMcpItems } as T;
      if (method === "hostMcp.reload") return (await options?.onHostMcpReload?.(params)) as T;
      return {} as T;
    },
    onEvent: (topic, cb) => {
      let set = eventHandlers.get(topic);
      if (!set) { set = new Set(); eventHandlers.set(topic, set); }
      set.add(cb);
      return () => { set?.delete(cb); };
    },
    getPreferences: async () => prefs,
    setPreferences: async () => prefs,
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async (url: string) => {
      openedExternalUrls.push(url);
    },
  };

  const emit = (topic: string, payload: unknown) => {
    if (topic === "shell.update.changed" && payload && typeof payload === "object") {
      const raw = payload as Record<string, unknown>;
      const normalized = makeUpdatePayload({
        ...raw,
        ...(raw.latest && typeof raw.latest === "object"
          ? { latest: { sha256: "a".repeat(64), ...(raw.latest as Record<string, unknown>) } }
          : {}),
      });
      initialUpdateStatus = normalized;
      for (const cb of [...(eventHandlers.get(topic) ?? [])]) cb(normalized);
      return;
    }
    if (topic === HOST_MCP_STALE_EVENT && payload && typeof payload === "object") {
      const items = (payload as { items?: HostMcpStaleStatus[] }).items;
      if (Array.isArray(items)) hostMcpItems = items;
    }
    for (const cb of [...(eventHandlers.get(topic) ?? [])]) cb(payload);
  };

  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, {
          bridge,
          scrollbars: "native",
          children: createElement(PaperToastProvider, {
            children: createElement(mod.BookShellApp, { views: (options?.views ?? null) as never }),
          }),
        }),
      );
      await flushMicrotasks();
      await flushMicrotasks();
    });
  } catch (err) {
    dom.cleanup();
    throw err;
  }

  return {
    dom,
    invoked,
    openedExternalUrls,
    emit,
    unmount: async () => {
      try {
        await act(async () => { root.unmount(); });
      } finally {
        dom.cleanup();
      }
    },
  };
}

describe("Sky Shell global update capsule and version-remembered banner", () => {
  it("flows through available -> dismiss/re-appear -> download % -> verified restart -> error (0 toast + scroll to appUpdates) -> required, in zh-CN and en", async () => {
    const mod = await loadModule();
    const { formatUpdateFailureReason, parseReleaseNotesBlocks } = mod;
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      // Unit assertions for error sanitization and markdown release-notes formatting
      const rawHashError =
        "Downloaded installer failed SHA-256 verification (expected ece7934d8458…, got 73cf1b23b3fe…).";
      const zhReason = formatUpdateFailureReason("download", rawHashError);
      assert.match(zhReason, /校验未通过/);
      assert.doesNotMatch(zhReason, /ece7934d|73cf1b23|expected|got|SHA-256/i);
      i18n.set("en");
      const enReason = formatUpdateFailureReason("download", rawHashError);
      assert.match(enReason, /verification failed/i);
      assert.doesNotMatch(enReason, /ece7934d|73cf1b23|expected|got|[\u4e00-\u9fff]/i);
      i18n.set("zh-CN");

      assert.deepEqual(parseReleaseNotesBlocks("## Hikoo v0.1.6\n- **Active** polling\n- Clean UI"), [
        { kind: "heading", text: "Hikoo v0.1.6" },
        { kind: "list", items: ["Active polling", "Clean UI"] },
      ]);

      await withFakeDom(async ({ document, container }) => {
        let rejectNextDownloadWith: Error | null = null;
        const { dom, invoked, emit, unmount } = await mountUpdateShell(document, container, mod, {
          onDownload: () => {
            if (rejectNextDownloadWith) {
              const err = rejectNextDownloadWith;
              rejectNextDownloadWith = null;
              throw err;
            }
            return undefined;
          },
        });
        try {

            // 0. Idle: no capsule, no banner
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);

            // 1. Optional update-available shows topbar capsule only (zero top workspace banner)
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                latest: { version: "0.1.7" },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "available");
            assert.equal(dom.updateLabelFull.textContent, "发现新版本 v0.1.7 · 立即更新");
            assert.equal(dom.updateLabelShort.textContent, "更新 v0.1.7");
            assert.equal(
              dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length,
              0,
              "optional update-available must not render top workspace banner",
            );

            // 2. Higher optional version v0.1.8 updates topbar capsule while still keeping top workspace clean
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                latest: { version: "0.1.8" },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
            assert.equal(dom.updateLabelFull.textContent, "发现新版本 v0.1.8 · 立即更新");

            // 3. Clicking topbar capsule opens the split-column Update Center popover (does not auto-trigger download);
            // clicking the desktop primary CTA inside column 1 invokes shell.update.download
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });
            assert.equal(invoked.some((c) => c.method === "shell.update.download"), false, "opening Update Center must not auto-start download");
            const ucPanel1 = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
            assert.ok(ucPanel1, "expected [data-update-center] popover after clicking #btn-sky-update");
            const ucDownloadBtn = ucPanel1.findAll((el) => el.getAttribute("data-action") === "update-download-now")[0];
            assert.ok(ucDownloadBtn, "expected desktop download CTA inside Update Center");
            await act(async () => {
              clickReactElement(ucDownloadBtn);
              await flushMicrotasks();
            });
            assert.equal(invoked.some((c) => c.method === "shell.update.download"), true);

            // 4. Downloading progress updates capsule in-place to "下载中 64%"; capsule stays clickable to inspect Update Center while download CTA inside popover is disabled
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                latest: { version: "0.1.8" },
                downloadState: "downloading",
                downloadedBytes: 640,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "downloading");
            assert.equal(dom.updatePill.disabled, false);
            assert.equal(dom.updateLabelFull.textContent, "下载中 64%");
            const ucPanelDownloading = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
            assert.ok(ucPanelDownloading);
            const ucDownloadingBtn = ucPanelDownloading.findAll((el) => el.getAttribute("data-action") === "update-download-now")[0];
            assert.ok(ucDownloadingBtn && ucDownloadingBtn.disabled === true, "download button inside Update Center must be disabled while downloading");

            // Periodic "checking" event must not flicker active update UI away
            await act(async () => {
              emit("shell.update.changed", { status: "checking" });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);

            // 5. Verified state switches capsule to "重启更新" and clicking the Update Center CTA invokes shell.update.installAndRestart
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                latest: { version: "0.1.8" },
                downloadState: "verified",
                downloadedBytes: 1000,
                totalBytes: 1000,
                installState: "idle",
                canAutoInstall: true,
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "ready");
            assert.equal(dom.updatePill.disabled, false);
            assert.equal(dom.updateLabelFull.textContent, "重启更新");
            const ucPanelReady = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
            assert.ok(ucPanelReady);
            const ucRestartBtn = ucPanelReady.findAll((el) => el.getAttribute("data-action") === "update-install-restart")[0];
            assert.ok(ucRestartBtn, "expected restart CTA inside Update Center");
            await act(async () => {
              clickReactElement(ucRestartBtn);
              await flushMicrotasks();
            });
            assert.equal(invoked.some((c) => c.method === "shell.update.installAndRestart"), true);

            // Close Update Center before error scenario
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });

            // 6. Error state via real rejected download call: zero blocking toast, zero top banner for optional update, sanitized reason in Update Center column 1 + formatted notes & retry CTA, plus Settings jump
            rejectNextDownloadWith = new Error(rawHashError);
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                currentVersion: "0.1.6",
                channel: "stable",
                os: "macos",
                arch: "arm64",
                latest: {
                  version: "0.1.8",
                  sha256: "a".repeat(64),
                  notesMd: "## Hikoo v0.1.8\n- Active polling\n- Clean error state",
                },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            await clickUpdateCenterAction(document, dom, "update-download-now");
            await act(async () => {
              await flushMicrotasks(8);
            });
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                currentVersion: "0.1.6",
                channel: "stable",
                os: "macos",
                arch: "arm64",
                latest: {
                  version: "0.1.8",
                  sha256: "a".repeat(64),
                  notesMd: "## Hikoo v0.1.8\n- Active polling\n- Clean error state",
                },
                downloadState: "error",
                downloadedBytes: 0,
                totalBytes: 1000,
                downloadError: rawHashError,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(document.body.findAll((el) => el.classList.contains("sp-toast")).length, 0, "update errors must not pop blocking toasts");
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "error");
            assert.equal(dom.updateLabelFull.textContent, "更新失败 · 查看详情");
            assert.equal(dom.updateLabelShort.textContent, "更新失败");
            assert.equal(
              dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length,
              0,
              "non-required download error must not render top workspace banner",
            );

            // Clicking error capsule opens Update Center column 1 with sanitized red error notice, formatted notes & retry CTA
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks(6);
            });
            const ucErrPanel = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
            assert.ok(ucErrPanel, "clicking error capsule must open Update Center");
            assert.match(ucErrPanel.textContent, /更新至 v0\.1\.8 失败.*校验未通过/);
            assert.doesNotMatch(ucErrPanel.textContent, /ece7934d|73cf1b23|expected|got/);
            assert.ok(
              ucErrPanel.findAll((el) => el.getAttribute("data-action") === "update-retry-download").length >= 1,
              "Update Center error card must provide retry download button",
            );
            const ucNotesBox = ucErrPanel.findAll((el) => el.classList.contains("sky-update-notes"))[0];
            assert.ok(ucNotesBox, "expected formatted release notes box in Update Center");
            assert.equal(ucNotesBox.findAll((el) => el.tagName === "LI").length, 2);
            assert.doesNotMatch(ucNotesBox.textContent, /##\s|-\s/);

            // Clicking "前往设置详情" inside Update Center still navigates to Settings -> appUpdates and scrolls into view
            let appUpdatesScrollCalls = 0;
            const origScrollIntoView = FakeElement.prototype.scrollIntoView;
            FakeElement.prototype.scrollIntoView = function (this: FakeElement) {
              if (this.getAttribute("data-setting-row") === "appUpdates") {
                appUpdatesScrollCalls += 1;
              }
            };
            try {
              const openSettingsBtn = ucErrPanel.findAll((el) => el.getAttribute("data-action") === "update-open-settings")[0];
              assert.ok(openSettingsBtn);
              await act(async () => {
                clickReactElement(openSettingsBtn);
                await flushMicrotasks(12);
              });
            } finally {
              FakeElement.prototype.scrollIntoView = origScrollIntoView;
            }
            const settingsTabBtn = document.body.findAll((el) => el.getAttribute("id") === "tab-settings")[0];
            assert.equal(settingsTabBtn?.getAttribute("aria-selected"), "true");
            assert.ok(appUpdatesScrollCalls >= 1, "navigating from Update Center to Settings must scroll appUpdates row into view");
            const appUpdatesRow = document.body.findAll((el) => el.getAttribute("data-setting-row") === "appUpdates")[0];
            assert.ok(appUpdatesRow, "expected appUpdates row in Settings -> System & Updates");
            assert.match(appUpdatesRow.textContent, /更新至 v0\.1\.8 失败.*校验未通过/);
            assert.doesNotMatch(appUpdatesRow.textContent, /发现新版本 v0\.1\.8/);
            assert.doesNotMatch(appUpdatesRow.textContent, /ece7934d|73cf1b23|expected|got/);
            assert.ok(
              appUpdatesRow.findAll((el) => el.getAttribute("data-action") === "update-retry-download").length >= 1,
              "error card must provide retry download button",
            );
            const notesBox = appUpdatesRow.findAll((el) => el.classList.contains("sky-update-notes"))[0];
            assert.ok(notesBox, "expected formatted release notes box");
            assert.equal(notesBox.findAll((el) => el.tagName === "LI").length, 2);
            assert.doesNotMatch(notesBox.textContent, /##\s|-\s/);

            // 7. update-required is non-dismissible with alert role AND distinct required pill wording
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-required",
                currentVersion: "0.1.6",
                channel: "stable",
                os: "macos",
                arch: "arm64",
                latest: { version: "0.1.8", sha256: "a".repeat(64) },
                minSupportedVersion: "0.1.8",
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "required");
            assert.equal(dom.updateLabelFull.textContent, "强制更新 v0.1.8 · 立即更新");
            assert.equal(dom.updateLabelShort.textContent, "强制更新 v0.1.8");
            const reqBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(reqBanner);
            assert.equal(reqBanner.classList.contains("is-required"), true);
            assert.equal(reqBanner.getAttribute("role"), "alert");
            assert.equal(reqBanner.findAll((el) => el.getAttribute("data-action") === "dismiss-update-banner").length, 0);

            // 8. English locale has distinct required pill wording and zero CJK leaks in capsule or banner
            await act(async () => {
              i18n.set("en");
              await flushMicrotasks();
            });
            assert.equal(dom.updateLabelFull.textContent, "Required v0.1.8 · Update");
            assert.equal(dom.updateLabelShort.textContent, "Required v0.1.8");
            assert.doesNotMatch(dom.updateLabelFull.textContent, /[\u4e00-\u9fff]/);
            assert.doesNotMatch(dom.updateLabelShort.textContent, /[\u4e00-\u9fff]/);
            const enBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(enBanner);
            assert.doesNotMatch(enBanner.textContent, /[\u4e00-\u9fff]/);

            // 9. up-to-date clears capsule and banner
            await act(async () => {
              emit("shell.update.changed", { status: "up-to-date", downloadState: "idle", downloadedBytes: 0, totalBytes: 0, installState: "idle" });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
        } finally {
          await unmount();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#168 banner state machine: HTTP 503 status='error' mid-download still syncs download progress, transitions to verified '重启更新', resets optimistic downloading to retryable '立即更新' when idle, clears stale banner on channel switch, and isolates same-version SHA-swap rejections", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        let nextDownloadResponse: Record<string, unknown> | undefined;
        let nextDownloadPromise: Promise<unknown> | undefined;
        // Sub-scenario A: cold start reading status="error" with same-version latest or no latest shows 0 noise
        const { dom, invoked, emit, unmount } = await mountUpdateShell(document, container, mod, {
          initialUpdateStatus: makeUpdatePayload({
            status: "error",
            latest: { version: "0.1.6", sha256: "a".repeat(64) },
            error: "HTTP 503",
          }),
          onDownload: () => {
            if (nextDownloadPromise) {
              const p = nextDownloadPromise;
              nextDownloadPromise = undefined;
              return p;
            }
            const res = nextDownloadResponse;
            nextDownloadResponse = undefined;
            return res;
          },
        });
        try {
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);

            // Sub-scenario B: active download interrupted by background HTTP 503 still advances progress -> verified "重启更新"
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-required",
                latest: { version: "0.1.8", sha256: "a".repeat(64) },
                minSupportedVersion: "0.1.8",
                downloadState: "downloading",
                downloadedBytes: 500,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "downloading");
            assert.equal(dom.updateLabelFull.textContent, "下载中 50%");

            // Background poll gets HTTP 503 (status="error") while same-version download progresses to 80%
            await act(async () => {
              emit("shell.update.changed", {
                status: "error",
                error: "Release service returned HTTP 503.",
                latest: { version: "0.1.8", sha256: "a".repeat(64) },
                minSupportedVersion: "0.1.8",
                downloadState: "downloading",
                downloadedBytes: 800,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "downloading");
            assert.equal(dom.updateLabelFull.textContent, "下载中 80%");

            // Same-version download finishes and verifies while status is still "error"
            await act(async () => {
              emit("shell.update.changed", {
                status: "error",
                error: "Release service returned HTTP 503.",
                latest: { version: "0.1.8", sha256: "a".repeat(64) },
                minSupportedVersion: "0.1.8",
                downloadState: "verified",
                downloadedBytes: 1000,
                totalBytes: 1000,
                installState: "idle",
                canAutoInstall: true,
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "ready");
            assert.equal(dom.updatePill.disabled, false);
            assert.equal(dom.updateLabelFull.textContent, "重启更新");
            const readyBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(readyBanner);
            assert.equal(readyBanner.classList.contains("is-required"), true, "must preserve update-required severity");
            assert.equal(readyBanner.classList.contains("is-ready"), true);
            assert.equal(readyBanner.getAttribute("role"), "alert");
            assert.equal(readyBanner.findAll((el) => el.getAttribute("data-action") === "update-install-restart").length, 1);

            await clickUpdateCenterAction(document, dom, "update-install-restart");
            assert.equal(invoked.some((c) => c.method === "shell.update.installAndRestart"), true);

            // Sub-scenario C: optimistic "downloading" resets to retryable "立即更新" if status="error" with downloadState="idle"
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                latest: { version: "0.1.9", sha256: "b".repeat(64) },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            nextDownloadResponse = makeUpdatePayload({
              status: "error",
              error: "Release service returned HTTP 503.",
              latest: { version: "0.1.9", sha256: "b".repeat(64) },
              downloadState: "idle",
              downloadedBytes: 0,
              totalBytes: 1000,
              installState: "idle",
            });
            await clickUpdateCenterAction(document, dom, "update-download-now");
            await act(async () => {
              await flushMicrotasks(4);
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "available");
            assert.equal(dom.updatePill.disabled, false);
            assert.equal(dom.updateLabelFull.textContent, "发现新版本 v0.1.9 · 立即更新");
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });
            const retryUc = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
            assert.ok(retryUc);
            const retryUcBtn = retryUc.findAll((el) => el.getAttribute("data-action") === "update-download-now")[0];
            assert.ok(retryUcBtn && retryUcBtn.disabled === false);
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });

            // Sub-scenario D: downloadError during status="error" transitions banner & capsule to error state
            await act(async () => {
              emit("shell.update.changed", {
                status: "error",
                error: "Release service returned HTTP 503.",
                latest: { version: "0.1.9", sha256: "b".repeat(64) },
                downloadState: "error",
                downloadError: "HTTP 502 bad gateway",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "error");
            assert.equal(dom.updateLabelFull.textContent, "更新失败 · 查看详情");

            // Sub-scenario E: status="error" with latest=undefined (e.g. channel switched then check failed) clears stale banner
            await act(async () => {
              emit("shell.update.changed", {
                status: "error",
                error: "Release service returned HTTP 503.",
                latest: undefined,
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 0,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);

            // Sub-scenario F: cold-start status="error" with higher latest + minSupportedVersion derives update-required & syncs verified state
            await act(async () => {
              emit("shell.update.changed", {
                status: "error",
                error: "Release service returned HTTP 503.",
                currentVersion: "0.1.6",
                latest: { version: "0.2.0", sha256: "c".repeat(64) },
                minSupportedVersion: "0.1.7",
                downloadState: "verified",
                downloadedBytes: 2048,
                totalBytes: 2048,
                installState: "idle",
                canAutoInstall: true,
              });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "ready");
            const coldBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(coldBanner);
            assert.equal(coldBanner.classList.contains("is-required"), true);
            assert.equal(coldBanner.classList.contains("is-ready"), true);
            assert.equal(coldBanner.getAttribute("role"), "alert");

            // Sub-scenario G: aborted download rejection from an older version must not poison newly discovered version into error
            let rejectStaleDownload!: (err: Error) => void;
            nextDownloadPromise = new Promise((_resolve, reject) => {
              rejectStaleDownload = reject;
            });
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                currentVersion: "0.1.6",
                latest: { version: "0.2.0", sha256: "c".repeat(64) },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 1000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            await clickUpdateCenterAction(document, dom, "update-download-now");
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "downloading");
            // Newer release v0.2.1 arrives while v0.2.0 download is aborted
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                currentVersion: "0.1.6",
                latest: { version: "0.2.1", sha256: "d".repeat(64) },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 2000,
                installState: "idle",
              });
              rejectStaleDownload(new Error("更新版本或渠道已变更，旧安装包下载已中止。"));
              await flushMicrotasks(4);
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "available");
            assert.equal(dom.updateLabelFull.textContent, "发现新版本 v0.2.1 · 立即更新");

            // Sub-scenario H (W0-B03): switching channel emits checking without latest -> immediately clears stale channel banner/capsule
            await act(async () => {
              emit("shell.update.changed", {
                status: "checking",
                channel: "beta",
                currentVersion: "0.1.6",
                latest: undefined,
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 0,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);

            // Sub-scenario I (W0-B04): same-version SHA swap while replacement download is active must not be overwritten by aborted A rejection
            let rejectOldSha!: (err: Error) => void;
            let resolveNewSha!: (val: unknown) => void;
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                channel: "beta",
                currentVersion: "0.1.6",
                latest: { version: "0.2.1", sha256: "d".repeat(64) },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 2000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            nextDownloadPromise = new Promise((_resolve, reject) => { rejectOldSha = reject; });
            await clickUpdateCenterAction(document, dom, "update-download-now");
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "downloading");

            // Same version v0.2.1 with new SHA arrives -> start new download reaching 100% -> old A rejects
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                channel: "beta",
                currentVersion: "0.1.6",
                latest: { version: "0.2.1", sha256: "e".repeat(64) },
                downloadState: "idle",
                downloadedBytes: 0,
                totalBytes: 2000,
                installState: "idle",
              });
              await flushMicrotasks();
            });
            nextDownloadPromise = new Promise((resolve) => { resolveNewSha = resolve; });
            await clickUpdateCenterAction(document, dom, "update-download-now");
            await act(async () => {
              emit("shell.update.changed", {
                status: "update-available",
                channel: "beta",
                currentVersion: "0.1.6",
                latest: { version: "0.2.1", sha256: "e".repeat(64) },
                downloadState: "downloading",
                downloadedBytes: 2000,
                totalBytes: 2000,
                installState: "idle",
              });
              rejectOldSha(new Error("更新版本或渠道已变更，旧安装包下载已中止。"));
              await flushMicrotasks(4);
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "downloading");
            assert.equal(dom.updateLabelFull.textContent, "下载中 100%");

            await act(async () => {
              resolveNewSha(makeUpdatePayload({
                status: "update-available",
                channel: "beta",
                currentVersion: "0.1.6",
                latest: { version: "0.2.1", sha256: "e".repeat(64) },
                downloadState: "verified",
                downloadedBytes: 2000,
                totalBytes: 2000,
                installState: "idle",
                canAutoInstall: true,
              }));
              await flushMicrotasks(4);
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "ready");
            assert.equal(dom.updateLabelFull.textContent, "重启更新");
        } finally {
          await unmount();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("keeps update capsule and banner CSS free of hardcoded hex, transition: all, and non-compositor infinite keyframes", async () => {
    const css = await readFile(join(uiSrcDir, "styles.css"), "utf8");
    const updateBlocks = [...css.matchAll(/(?:\.sky-update-(?:pill|banner)[^{]*)\{[^}]*\}/g)].map((m) => m[0]);
    assert.ok(updateBlocks.length >= 6, "expected .sky-update-pill and .sky-update-banner CSS rules");
    for (const block of updateBlocks) {
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, `hardcoded hex in update CSS: ${block}`);
      assert.equal(/transition\s*:\s*all\b/i.test(block), false, `transition: all in update CSS: ${block}`);
    }
    const keyframe = /@keyframes\s+sky-update-dot-pulse\s*\{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? "";
    assert.ok(keyframe, "expected @keyframes sky-update-dot-pulse");
    const props = [...keyframe.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
    assert.ok(props.length > 0);
    for (const prop of props) {
      assert.ok(["opacity", "transform"].includes(prop), `infinite animation property must be compositor-only, got ${prop}`);
    }
    assert.match(css, /\.sky-update-pill\.is-market-subtle\s*>\s*\.sky-update-pill-dot\s*\{[^}]*animation:\s*none/, "Tier 3 market subtle pill must disable pulse animation");
    const ucBlocks = [...css.matchAll(/(?:\.sky-uc-[^{]*)\{[^}]*\}/g)].map((m) => m[0]);
    assert.ok(ucBlocks.length >= 6, "expected .sky-uc-* Update Center CSS rules");
    for (const block of ucBlocks) {
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, `hardcoded hex in Update Center CSS: ${block}`);
      assert.equal(/transition\s*:\s*all\b/i.test(block), false, `transition: all in Update Center CSS: ${block}`);
    }
  });

  it("unified Update Center: enforces 3-tier pill hierarchy, zero banner on Tier 3 market updates, and excludes modified items from batch update", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const mountedUrls: string[] = [];
        const { dom, invoked, emit, unmount } = await mountUpdateShell(document, container, mod, {
          tools: [
            {
              id: "hikoo.market",
              name: "Market",
              version: "0.1.15",
              title: "插件与市场",
              embeddedUrl: "vortex://hikoo.market/0.1.15+aaaa/index.html",
              modes: ["embedded"],
              capabilities: ["market"],
            },
          ],
          views: {
            mount: async ({ id, url }: { id: string; url: string }) => {
              mountedUrls.push(url);
              return { id, url };
            },
            setBounds: async () => {},
            show: async () => {},
            hide: async () => {},
            dispose: async () => {},
            capture: async () => null,
          },
        });
        try {
          // Tier 3: only Market extensions have updates -> subtle count pill, zero banner
          await act(async () => {
            emit("shell.update.marketChanged", {
              items: [
                {
                  type: "skill",
                  localId: "my-skill",
                  marketId: "skills/my-skill",
                  name: "SQL 助手",
                  currentVersion: "1.0.0",
                  targetVersion: "1.1.0",
                  targetCommit: "a".repeat(40),
                  modified: false,
                  batchEligible: true,
                },
                {
                  type: "group_template",
                  localId: "custom-team",
                  marketId: "group-templates/custom-team",
                  name: "自改研发组",
                  currentVersion: "1.0.0",
                  targetVersion: "1.2.0",
                  targetCommit: "b".repeat(40),
                  modified: true,
                  batchEligible: false,
                  requiresManualReason: "modified",
                },
              ],
            });
            await flushMicrotasks();
          });
          assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);
          assert.equal(dom.updatePill.getAttribute("data-update-tier"), "subtle");
          assert.equal(dom.updatePill.classList.contains("is-market-subtle"), true);
          assert.equal(dom.updateLabelFull.textContent, "更新 · 2");
          assert.equal(dom.updateLabelShort.textContent, "更新 2");
          assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0, "Tier 3 market updates must not render top banner");

          // Silent auto-applying official plugin must NOT override Tier 3 subtle pill
          await act(async () => {
            emit("shell.pluginHotUpdate.changed", {
              channel: "stable",
              status: "applying",
              revision: 2,
              items: [
                { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.1", target: "any", phase: "applying", silentAutoApply: true },
              ],
              recentRollbacks: [],
            });
            await flushMicrotasks();
          });
          assert.equal(dom.updatePill.getAttribute("data-update-tier"), "subtle");

          // Busy Tier 2 official hot-update preempts Tier 3 subtle pill -> Tier 1 Desktop preempts Tier 2
          await act(async () => {
            emit("shell.pluginHotUpdate.changed", {
              channel: "stable",
              status: "ready",
              revision: 3,
              items: [
                { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12-rc.2", target: "any", phase: "ready", blockedReasons: ["dirty-view"] },
              ],
              recentRollbacks: [],
            });
            await flushMicrotasks();
          });
          assert.equal(dom.updatePill.getAttribute("data-update-tier"), "medium");
          assert.equal(dom.updatePill.getAttribute("data-update-kind"), "plugin-hot-update");

          await act(async () => {
            emit("shell.update.changed", {
              status: "update-available",
              latest: { version: "0.2.0", sha256: "a".repeat(64) },
              downloadState: "idle",
              downloadedBytes: 0,
              totalBytes: 1000,
              installState: "idle",
            });
            await flushMicrotasks();
          });
          assert.equal(dom.updatePill.getAttribute("data-update-tier"), "strong");
          assert.equal(dom.updatePill.getAttribute("data-update-kind"), "desktop");

          // Clear Desktop & Hot-Update -> returns cleanly to Tier 3 subtle pill
          await act(async () => {
            emit("shell.update.changed", { status: "up-to-date", latest: undefined });
            emit("shell.pluginHotUpdate.changed", { channel: "stable", status: "idle", revision: 3, items: [], recentRollbacks: [] });
            await flushMicrotasks();
          });
          assert.equal(dom.updatePill.getAttribute("data-update-tier"), "subtle");

          // Open Update Center popover: verify both columns, modified badge, and safe batch count = 1
          await act(async () => {
            dom.triggerDomClick(dom.updatePill);
            await flushMicrotasks();
          });
          const panel = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
          assert.ok(panel, "expected Update Center popover");
          assert.equal(panel.findAll((el) => el.getAttribute("data-update-center-section") === "core").length, 1);
          assert.equal(panel.findAll((el) => el.getAttribute("data-update-center-section") === "market").length, 1);
          assert.equal(panel.findAll((el) => el.getAttribute("data-badge") === "modified-locally").length, 1);
          const batchBtn = panel.findAll((el) => el.getAttribute("data-action") === "update-center-market-batch")[0];
          assert.ok(batchBtn);
          assert.match(batchBtn.textContent, /一键更新 \(1\)/);

          // Clicking unified Check for Updates button invokes shell.update.check
          const checkAllBtn = panel.findAll((el) => el.getAttribute("data-action") === "update-center-check")[0];
          assert.ok(checkAllBtn);
          await act(async () => {
            clickReactElement(checkAllBtn);
            await flushMicrotasks();
          });
          assert.equal(invoked.some((c) => c.method === "shell.update.check"), true);

          // English locale check for Tier 3 pill + modified badge
          await act(async () => {
            i18n.set("en");
            await flushMicrotasks();
          });
          assert.equal(dom.updateLabelFull.textContent, "Updates · 2");
          assert.equal(dom.updateLabelShort.textContent, "2 upd");
          assert.doesNotMatch(dom.updateLabelFull.textContent, /[\u4e00-\u9fff]/);
          assert.match(panel.textContent, /Modified locally/);

          // Clicking Review in Market closes Update Center and navigates to installed tab with exact adopted key
          const reviewBtn = panel.findAll((el) => el.getAttribute("data-action") === "update-center-market-review")[0];
          assert.ok(reviewBtn, "expected Review in Market CTA for modified item");
          await act(async () => {
            clickReactElement(reviewBtn);
            await flushMicrotasks(6);
          });
          assert.equal(document.body.findAll((el) => el.getAttribute("data-update-center") === "true").length, 0);
          const marketUrl = mountedUrls.find((u) => u.includes("vortex://hikoo.market/"));
          assert.ok(marketUrl, "expected Market embedded view mount");
          assert.match(marketUrl, /tab=installed/);
          assert.match(marketUrl, /itemId=adopted%3Agroup_template%2Fcustom-team/);
        } finally {
          await unmount();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("W4-15: guides Linux tar.gz users to original-channel upgrade in pill, banner, and SettingsView without triggering mismatched .deb download", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const manualPayload = makeUpdatePayload({
          os: "linux",
          arch: "x64",
          status: "update-available",
          currentVersion: "0.1.11",
          installFormat: "tar.gz",
          availableFormat: "deb",
          manualChannelUpgradeOnly: true,
          downloadPageUrl: "https://hikoo.ai/download?channel=stable",
          latest: {
            version: "0.1.12",
            downloadUrl: "",
            githubReleaseUrl: "https://github.com/hikoo/releases/tag/v0.1.12",
            sha256: "",
            notesMd: "## Highlights\n- Linux channel safeguard",
          },
        });

        const { dom, invoked, openedExternalUrls, emit, unmount } = await mountUpdateShell(document, container, mod, {
          initialUpdateStatus: manualPayload,
        });
        try {
          await act(async () => {
            emit("shell.update.changed", manualPayload);
            await flushMicrotasks(4);
          });

          // 1) Topbar capsule displays upgrade-guide label and opens Settings instead of invoking shell.update.download
          assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);
          assert.equal(dom.updatePill.getAttribute("data-update-phase"), "available");
          assert.match(dom.updateLabelFull.textContent, /查看升级指引/);

          await act(async () => {
            dom.triggerDomClick(dom.updatePill);
            await flushMicrotasks(4);
          });
          assert.equal(
            invoked.some((c) => c.method === "shell.update.download"),
            false,
            "clicking pill in manualChannelUpgradeOnly mode must never trigger shell.update.download",
          );

          // 2) Optional manual-channel update renders zero top banner; Update Center renders tar.gz install.sh guidance, hides update-download-now, and opens release URL
          assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
          const ucManual = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0];
          assert.ok(ucManual, "expected Update Center popover");
          assert.match(ucManual.textContent, /tar\.gz/);
          assert.match(ucManual.textContent, /install\.sh/);
          assert.equal(
            ucManual.findAll((el) => el.getAttribute("data-action") === "update-download-now").length,
            0,
            "Update Center must not show direct download button for mismatched format",
          );
          const openDownloadBtn = ucManual.findAll((el) => el.getAttribute("data-action") === "update-open-download-page")[0];
          assert.ok(openDownloadBtn, "Update Center should render open-download-page primary CTA");
          await act(async () => {
            clickReactElement(openDownloadBtn);
            await flushMicrotasks();
          });
          assert.deepEqual(openedExternalUrls, ["https://github.com/hikoo/releases/tag/v0.1.12"]);

          // 3) English locale verification for manual-channel capsule + banner
          await act(async () => {
            i18n.set("en");
            emit("shell.update.changed", {
              ...manualPayload,
              status: "update-required",
              minSupportedVersion: "0.1.12",
            });
            await flushMicrotasks(4);
          });
          assert.equal(dom.updatePill.getAttribute("data-update-phase"), "required");
          assert.match(dom.updateLabelFull.textContent, /Upgrade Guide/);
          const reqBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
          assert.ok(reqBanner);
          assert.match(reqBanner.textContent, /original install channel/i);
        } finally {
          await unmount();
        }
      });

      // 4) SettingsView System tab: hides direct download button and mismatched .deb SHA-256, shows tar.gz install.sh guide + CTA
      i18n.set("zh-CN");
      await withFakeDom(async ({ container }) => {
        const openedUrls: string[] = [];
        const invoked: string[] = [];
        const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
        const emitSettingsEvent = (topic: string, payload: unknown) => {
          for (const cb of [...(eventHandlers.get(topic) ?? [])]) cb(payload);
        };
        const updateStatus: Record<string, unknown> = makeUpdatePayload({
          os: "linux",
          arch: "x64",
          status: "update-available",
          currentVersion: "0.1.11",
          installFormat: "tar.gz",
          availableFormat: "deb",
          manualChannelUpgradeOnly: true,
          downloadPageUrl: "https://hikoo.ai/download?channel=stable",
          latest: {
            version: "0.1.12",
            downloadUrl: "",
            githubReleaseUrl: "https://github.com/hikoo/releases/tag/v0.1.12",
            sha256: "",
            notesMd: "- Fix Linux tar.gz upgrade flow",
          },
        });
        const prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN" };
        const bridge: UiBridge = {
          platform: "linux",
          invoke: async <T,>(method: string) => {
            invoked.push(method);
            if (method === "shell.update.status") return updateStatus as T;
            if (method === "shell.autostart.get") return { supported: true, enabled: false } as T;
            if (method === "shell.backgroundServices.list") return { supported: false, services: [] } as T;
            if (method === "shell.macosPermissions.status") {
              return { supported: false, accessibility: { detectable: false, trusted: false }, automation: { detectable: false } } as T;
            }
            return {} as T;
          },
          onEvent: (topic, cb) => {
            let set = eventHandlers.get(topic);
            if (!set) {
              set = new Set();
              eventHandlers.set(topic, set);
            }
            set.add(cb);
            return () => {
              set?.delete(cb);
            };
          },
          getPreferences: async () => prefs,
          setPreferences: async () => prefs,
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async (url: string) => {
            openedUrls.push(url);
          },
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(mod.SettingsView, {
                    active: true,
                    activeTab: "system",
                    onTabChange: () => {},
                    pathInstalled: true,
                    onOpenPath: () => {},
                  }),
                }),
              }),
            );
            await flushMicrotasks(12);
          });

          const appUpdatesRow = container.findAll((el) => el.getAttribute("data-setting-row") === "appUpdates")[0];
          assert.ok(appUpdatesRow, "expected appUpdates row");
          assert.match(appUpdatesRow.textContent, /tar\.gz/);
          assert.match(appUpdatesRow.textContent, /install\.sh/);
          assert.doesNotMatch(appUpdatesRow.textContent, /下载并校验安装包/);
          assert.equal(
            appUpdatesRow.findAll((el) => el.className.includes("sky-update-meta")).length,
            0,
            "must not display mismatched .deb SHA-256 metadata in manualChannelUpgradeOnly mode",
          );
          const upgradeBtn = appUpdatesRow.findAll((el) => el.getAttribute("data-action") === "update-open-download-page")[0];
          assert.ok(upgradeBtn, "expected primary open-download-page upgrade button");
          assert.match(upgradeBtn.textContent, /前往下载页升级/);

          await act(async () => {
            clickReactElement(upgradeBtn);
            await flushMicrotasks();
          });
          assert.deepEqual(openedUrls, ["https://github.com/hikoo/releases/tag/v0.1.12"]);
          assert.equal(invoked.includes("shell.update.download"), false);

          // Control case: matched tar.gz artifact arrives via live event -> shows download CTA and SHA-256
          await act(async () => {
            emitSettingsEvent(
              "shell.update.changed",
              makeUpdatePayload({
                os: "linux",
                arch: "x64",
                status: "update-available",
                currentVersion: "0.1.11",
                installFormat: "tar.gz",
                availableFormat: "tar.gz",
                manualChannelUpgradeOnly: false,
                latest: {
                  version: "0.1.12",
                  downloadUrl: "https://github.com/hikoo/releases/download/v0.1.12/Hikoo_0.1.12_amd64-installer.tar.gz",
                  sha256: "e".repeat(64),
                  fileSize: 80 * 1024 * 1024,
                  format: "tar.gz",
                },
              }),
            );
            await flushMicrotasks(8);
          });
          const refreshedRow = container.findAll((el) => el.getAttribute("data-setting-row") === "appUpdates")[0]!;
          assert.match(refreshedRow.textContent, /下载并校验安装包/);
          assert.equal(refreshedRow.findAll((el) => el.className.includes("sky-update-meta")).length, 1);

          // BULL-09: verified Linux tar.gz (canAutoInstall: false) shows archive + install.sh handoff copy instead of auto-restart
          await act(async () => {
            emitSettingsEvent(
              "shell.update.changed",
              makeUpdatePayload({
                os: "linux",
                arch: "x64",
                status: "update-available",
                currentVersion: "0.1.11",
                installFormat: "tar.gz",
                manualChannelUpgradeOnly: false,
                downloadState: "verified",
                downloadedBytes: 80 * 1024 * 1024,
                totalBytes: 80 * 1024 * 1024,
                downloadedPath: "/tmp/Hikoo-0.1.12-linux-x64-installer.tar.gz",
                canAutoInstall: false,
                latest: {
                  version: "0.1.12",
                  downloadUrl: "https://github.com/hikoo/releases/download/v0.1.12/Hikoo_0.1.12_amd64-installer.tar.gz",
                  sha256: "e".repeat(64),
                  fileSize: 80 * 1024 * 1024,
                },
              }),
            );
            await flushMicrotasks(8);
          });
          const verifiedRow = container.findAll((el) => el.getAttribute("data-setting-row") === "appUpdates")[0]!;
          assert.match(verifiedRow.textContent, /打开压缩包并退出/);
          assert.match(verifiedRow.textContent, /install\.sh/);
          assert.doesNotMatch(verifiedRow.textContent, /一键安装并重启/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // 5) BULL-09 in BookShellApp topbar capsule & banner: verified Linux tar.gz (canAutoInstall: false) must NOT promise "重启更新"
      await withFakeDom(async ({ document, container }) => {
        const verifiedTarGz = makeUpdatePayload({
          os: "linux",
          arch: "x64",
          status: "update-available",
          currentVersion: "0.1.11",
          installFormat: "tar.gz",
          manualChannelUpgradeOnly: false,
          downloadState: "verified",
          downloadedBytes: 2048,
          totalBytes: 2048,
          canAutoInstall: false,
          latest: {
            version: "0.1.12",
            downloadUrl: "https://github.com/hikoo/releases/download/v0.1.12/Hikoo_0.1.12_amd64-installer.tar.gz",
            sha256: "e".repeat(64),
          },
        });
        const { dom, emit, unmount } = await mountUpdateShell(document, container, mod, {
          initialUpdateStatus: verifiedTarGz,
        });
        try {
          await act(async () => {
            i18n.set("zh-CN");
            emit("shell.update.changed", verifiedTarGz);
            await flushMicrotasks(4);
          });
          assert.equal(dom.updatePill.getAttribute("data-update-phase"), "ready");
          assert.match(dom.updateLabelFull.textContent, /打开更新包.*install\.sh/);
          assert.doesNotMatch(dom.updateLabelFull.textContent, /重启更新/);
          assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
          await act(async () => {
            dom.triggerDomClick(dom.updatePill);
            await flushMicrotasks(4);
          });
          const ucZh = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0]!;
          assert.match(ucZh.textContent, /打开压缩包并退出/);
          assert.match(ucZh.textContent, /install\.sh/);
          assert.doesNotMatch(ucZh.textContent, /重启更新/);

          // Verify English locale too
          await act(async () => {
            i18n.set("en");
            emit("shell.update.changed", verifiedTarGz);
            await flushMicrotasks(4);
          });
          assert.match(dom.updateLabelFull.textContent, /Open Archive.*install\.sh/);
          assert.doesNotMatch(dom.updateLabelFull.textContent, /Restart to Update/);
          assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
          const ucEn = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0]!;
          assert.match(ucEn.textContent, /Open Archive & Quit/);
          assert.match(ucEn.textContent, /install\.sh/);
        } finally {
          await unmount();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("F-05: shows bilingual check failure reason and retry CTA in Update Center instead of 'up to date', then recovers on retry", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      assert.match(mod.formatUpdateFailureReason("check", "Release service returned HTTP 503."), /HTTP 503/);
      assert.match(mod.formatUpdateFailureReason("check", "fetch failed: ECONNREFUSED"), /网络/);
      assert.match(mod.formatUpdateFailureReason("check", "HTTPS proxy connection failed"), /网络/);
      assert.match(mod.formatUpdateFailureReason("check", "Release metadata is missing"), /发布信息/);

      await withFakeDom(async ({ document, container }) => {
        let nextCheckResponse: Record<string, unknown> = makeUpdatePayload({
          status: "up-to-date",
          latest: { version: "0.1.6", sha256: "a".repeat(64) },
        });
        const { dom, invoked, emit, unmount } = await mountUpdateShell(document, container, mod, {
          initialUpdateStatus: makeUpdatePayload({
            status: "error",
            latest: undefined,
            error: "Release service returned HTTP 503.",
          }),
          onCheck: () => nextCheckResponse,
          onMarketUpdateAll: () => Promise.reject(new Error("market batch failed")),
        });
        try {
          // Expose Tier-3 market pill so user opens Update Center while desktop check failed
          await act(async () => {
            emit("shell.update.marketChanged", {
              items: [{ localId: "s1", marketId: "skills/s1", type: "skill", name: "S1", currentVersion: "1.0.0", targetVersion: "1.1.0", targetCommit: "a".repeat(40), modified: false, batchEligible: true }],
            });
            await flushMicrotasks();
          });
          await act(async () => {
            dom.triggerDomClick(dom.updatePill);
            await flushMicrotasks();
          });
          const panel = document.body.findAll((el) => el.getAttribute("data-update-center") === "true")[0]!;
          const deskErrZh = panel.findAll((el) => el.getAttribute("data-update-center-desktop") === "error")[0];
          assert.ok(deskErrZh, "F-05: Update Center desktop block must render error state instead of up-to-date");
          assert.match(deskErrZh.textContent, /HTTP 503/);
          assert.doesNotMatch(deskErrZh.textContent, /已是最新/);

          // Bilingual en check
          await act(async () => {
            i18n.set("en");
            await flushMicrotasks();
          });
          const deskErrEn = panel.findAll((el) => el.getAttribute("data-update-center-desktop") === "error")[0]!;
          assert.match(deskErrEn.textContent, /HTTP 503/);
          assert.match(deskErrEn.textContent, /Retry Check/);
          assert.doesNotMatch(deskErrEn.textContent, /up to date/i);
          assert.doesNotMatch(deskErrEn.textContent, /[\u4e00-\u9fff]/);

          // Clicking retry invokes shell.update.check and recovers cleanly to up-to-date
          const retryBtn = deskErrEn.findAll((el) => el.getAttribute("data-action") === "update-center-retry-check")[0]!;
          await act(async () => {
            clickReactElement(retryBtn);
            await flushMicrotasks(4);
          });
          assert.equal(invoked.some((c) => c.method === "shell.update.check"), true);
          assert.equal(panel.findAll((el) => el.getAttribute("data-update-center-desktop") === "up-to-date").length, 1);

          // Market batch failure must not pollute desktopCheckError into desktop error card
          const batchBtn = panel.findAll((el) => el.getAttribute("data-action") === "update-center-market-batch")[0]!;
          await act(async () => {
            clickReactElement(batchBtn);
            await flushMicrotasks(4);
          });
          assert.equal(panel.findAll((el) => el.getAttribute("data-update-center-desktop") === "up-to-date").length, 1);
          assert.equal(panel.findAll((el) => el.getAttribute("data-update-center-desktop") === "error").length, 0);
        } finally {
          await unmount();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("unofficial build trust helpers and hot-update signature errors", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        mod.formatUnofficialBuildWarning(),
        "你当前的版本不是官方版本，无法自动更新。请确认你的来源是否保障，避免出现配置信息被窃取的情况。",
      );
      assert.match(mod.formatHotUpdateFailureCopy("PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID"), /清单签名校验未通过.*非网络问题/);
      assert.match(mod.formatHotUpdateFailureCopy("PLUGIN_SIGNATURE_INVALID"), /安装包签名校验未通过.*非网络问题/);
      assert.match(mod.formatHotUpdateFailureCopy("UNOFFICIAL_BUILD"), /非官方构建/);
      assert.match(mod.formatHotUpdateFailureCopy("NETWORK_ERROR"), /网络连接或代理/);
      const trust = mod.normalizeBuildTrust({ reason: "ephemeral-key" });
      assert.deepEqual(trust, {
        reason: "ephemeral-key",
        repositoryUrl: "https://github.com/hikoohq/hikoo",
        releasesUrl: "https://github.com/hikoohq/hikoo/releases",
      });
      assert.equal(mod.isUnofficialBuildTrust(trust), true);
      assert.equal(mod.isUnofficialBuildTrust(mod.normalizeBuildTrust({ reason: "official" })), false);
      assert.equal(mod.normalizeBuildTrust({ reason: "unknown" }), null);

      i18n.set("en");
      assert.doesNotMatch(mod.formatUnofficialBuildWarning(), /[\u4e00-\u9fff]/);
      assert.match(mod.formatHotUpdateFailureCopy("PLUGIN_SIGNATURE_INVALID"), /signature verification failed/i);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("banner cleanup + Update Center Host MCP: hides ready/queued banners, keeps rollback banner, aligns running host MCP with 0-stale silence, and respects summary priority including unofficialBuild fallback", async () => {
    const mod = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const step = (fn: () => void, ticks = 4) => act(async () => { fn(); await flushMicrotasks(ticks); });
    try {
      await withFakeDom(async ({ document, container }) => {
        const reloadCalls: Array<Record<string, unknown>> = [];
        const { dom, emit, unmount } = await mountUpdateShell(document, container, mod, {
          initialHostMcpItems: [{ targetId: "antigravity", displayName: "Antigravity Desktop", stale: false }],
          onHostMcpReload: (params) => {
            reloadCalls.push((params ?? {}) as Record<string, unknown>);
            return { recovered: false, action: (params as { action?: string })?.action ?? "reload-mcp", suggestedAction: "reopen-desktop" };
          },
        });
        const findHostSections = () => document.body.findAll((el) => el.getAttribute("data-update-center-section") === "host-mcp");
        const findBanners = () => dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"));
        try {
          // Boundary 1: 0 stale host items -> hidden capsule, 0 Host MCP section; ready/queued hot-updates render 0 top banners; rollback keeps top banner
          assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
          await step(() => emit("shell.pluginHotUpdate.changed", {
            channel: "stable", status: "ready", revision: 1, recentRollbacks: [],
            items: [
              { pluginId: "hikoo.gate-of-ai", targetVersion: "0.1.12", target: "any", phase: "ready" },
              { pluginId: "hikoo.as-ai-has-written", targetVersion: "0.1.12", target: "any", phase: "queued-apply", blockedReasons: ["active-turn"] },
            ],
          }));
          assert.equal(findBanners().length, 0);
          await step(() => dom.triggerDomClick(dom.updatePill));
          assert.equal(findHostSections().length, 0);

          await step(() => emit("shell.pluginHotUpdate.changed", {
            channel: "stable", status: "idle", revision: 2, items: [],
            recentRollbacks: [{ id: "rb-clean-1", pluginId: "hikoo.gate-of-ai", pluginTitle: "网关", failedVersion: "0.1.12", rollbackVersion: "0.1.11", reason: "watchdog-exit", at: "2026-12-31T00:00:00.000Z" }],
          }));
          assert.equal(dom.updateBannerSlot.findAll((el) => el.getAttribute("data-hot-update-banner") === "rollback").length, 1);

          await step(() => {
            emit("shell.pluginHotUpdate.changed", { channel: "stable", status: "idle", revision: 3, items: [], recentRollbacks: [] });
            dom.triggerDomClick(dom.updatePill);
          });
          assert.equal(findBanners().length, 0);

          // Positive case: running stale host MCP lights gentle capsule, renders Update Center section, reloads & gates reopen behind ConfirmDialog, then auto-clears
          await step(() => emit(HOST_MCP_STALE_EVENT, {
            items: [{ targetId: "antigravity", displayName: "Antigravity Desktop", stale: true, reason: "BRIDGE_VERSION_MISMATCH", adapterVersion: "0.1.12", suggestedAction: "reopen-desktop" }],
          }));
          assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);
          assert.equal(dom.updatePill.getAttribute("data-update-kind"), "host-mcp-subtle");
          assert.equal(dom.updatePill.getAttribute("data-update-tier"), "subtle");
          assert.equal(dom.updateLabelFull.textContent, "宿主 MCP 待刷新");
          assert.equal(findBanners().length, 0);

          await step(() => dom.triggerDomClick(dom.updatePill));
          const hostSection = findHostSections()[0];
          assert.ok(hostSection && /Antigravity Desktop/.test(hostSection.textContent));
          const hostBtns = hostSection.findAll((el) => el.tagName === "BUTTON");
          const reloadBtn = hostBtns.find((b) => b.textContent.includes("刷新宿主 MCP"))!;
          const reopenBtn = hostBtns.find((b) => b.textContent.includes("重启宿主以刷新"))!;
          await step(() => clickReactElement(reloadBtn));
          assert.deepEqual(reloadCalls.at(-1), { targetId: "antigravity", action: "reload-mcp" });

          // Reopen confirm: opening dialog and cancelling must both produce 0 reload calls; confirm passes confirmed: true
          const callsBeforeReopen = reloadCalls.length;
          await step(() => clickReactElement(reopenBtn));
          assert.equal(reloadCalls.length, callsBeforeReopen);
          const cancelBtn = document.body.findAll((el) => el.getAttribute("role") === "alertdialog")[0]!
            .findAll((el) => el.tagName === "BUTTON").find((b) => b.textContent.includes("取消"))!;
          await step(() => clickReactElement(cancelBtn));
          assert.equal(reloadCalls.length, callsBeforeReopen);

          await step(() => clickReactElement(reopenBtn));
          const confirmBtn = document.body.findAll((el) => el.getAttribute("role") === "alertdialog")[0]!
            .findAll((el) => el.tagName === "BUTTON").find((b) => b.textContent.includes("确认重启宿主"))!;
          await step(() => clickReactElement(confirmBtn));
          assert.deepEqual(reloadCalls.at(-1), { targetId: "antigravity", action: "reopen-desktop", confirmed: true });

          // Boundary 2a: market update preempts topbar pill while Host MCP stays actionable in Update Center; clearing market shows EN pill; alignment auto-clears both
          await step(() => emit("shell.update.marketChanged", {
            items: [{ localId: "s1", marketId: "skills/s1", type: "skill", name: "S1", currentVersion: "1.0.0", targetVersion: "1.1.0", targetCommit: "a".repeat(40), modified: false, batchEligible: true }],
          }));
          assert.equal(dom.updatePill.getAttribute("data-update-kind"), "market-subtle");
          assert.equal(findHostSections().length, 1);

          await step(() => { emit("shell.update.marketChanged", { items: [] }); i18n.set("en"); });
          assert.equal(dom.updatePill.getAttribute("data-update-kind"), "host-mcp-subtle");
          assert.equal(dom.updateLabelFull.textContent, "Host MCP Refresh");
          assert.doesNotMatch(dom.updateLabelFull.textContent, /[\u4e00-\u9fff]/);

          await step(() => emit(HOST_MCP_STALE_EVENT, { items: [{ targetId: "antigravity", stale: false }] }));
          assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
          assert.equal(findHostSections().length, 0);
        } finally {
          await unmount();
        }
      });

      // Boundary 2b: unofficialBuild with reminder off & 0 market updates still falls back to host-mcp-subtle
      await withFakeDom(async ({ document, container }) => {
        const { dom, unmount } = await mountUpdateShell(document, container, mod, {
          initialPreferences: { unofficialBuildReminder: false },
          initialUpdateStatus: makeUpdatePayload({ status: "unavailable", buildTrust: { reason: "ephemeral-key" } }),
          initialHostMcpItems: [{ targetId: "antigravity", stale: true, reason: "TOOLS_STALE" }],
        });
        try {
          assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);
          assert.equal(dom.updatePill.getAttribute("data-update-kind"), "host-mcp-subtle");
        } finally {
          await unmount();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
