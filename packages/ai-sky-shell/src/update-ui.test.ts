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
  type ShellViewsBridge,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import { FakeElement, flushMicrotasks, withFakeDom } from "./test/feedback-ui-fixture.js";

interface LoadedUpdateUiModule {
  BookShellApp: ComponentType<{ views: ShellViewsBridge | null }>;
  SHELL_SLOTS: readonly { pageId: string }[];
  formatUpdateFailureReason: (kind: "download" | "install", rawMessage?: string) => string;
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
          'export { SHELL_SLOTS } from "./types.ts";',
          'export { formatUpdateFailureReason, parseReleaseNotesBlocks } from "./update-ui-helpers.ts";',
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
  const reactPropsKey = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
  const props = reactPropsKey
    ? (el as unknown as Record<string, { onClick?: (ev?: unknown) => void }>)[reactPropsKey]
    : undefined;
  assert.ok(props?.onClick, `Expected React onClick handler on ${el.tagName} (${el.className})`);
  props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el });
}

function installShellDomWithUpdateControls(
  document: FakeElement["ownerDocument"],
  slotPageIds: readonly string[],
) {
  assert.ok(document);
  const g = globalThis as Record<string, unknown>;
  const prevCss = g.CSS;
  const prevMutationObserver = g.MutationObserver;
  const storage = new Map<string, string>();
  const win = g.window as Record<string, unknown>;
  const prevLocalStorage = win.localStorage;
  win.localStorage = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
  };
  g.CSS = { escape: (val: string) => val, supports: () => false };
  g.MutationObserver = class FakeMutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };

  const listenersByEl = new WeakMap<FakeElement, Map<string, Array<() => void>>>();
  const patchEl = (el: FakeElement) => {
    const anyEl = el as unknown as Record<string, unknown>;
    if (typeof anyEl.append !== "function") {
      anyEl.append = (...nodes: FakeElement[]) => { for (const n of nodes) el.appendChild(n); };
    }
    if (typeof anyEl.remove !== "function") {
      anyEl.remove = () => { if (el.parentNode) el.parentNode.removeChild(el); };
    }
    el.addEventListener = ((type: string, fn: () => void) => {
      let map = listenersByEl.get(el);
      if (!map) { map = new Map(); listenersByEl.set(el, map); }
      const list = map.get(type) ?? [];
      list.push(fn);
      map.set(type, list);
    }) as typeof el.addEventListener;
    el.removeEventListener = ((type: string, fn: () => void) => {
      const list = listenersByEl.get(el)?.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }) as typeof el.removeEventListener;
  };
  const triggerDomClick = (el: FakeElement) => {
    const list = [...(listenersByEl.get(el)?.get("click") ?? [])];
    for (const fn of list) fn();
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
      g.MutationObserver = prevMutationObserver;
      win.localStorage = prevLocalStorage;
    },
  };
}

describe("Sky Shell global update capsule and version-remembered banner", () => {
  it("flows through available -> dismiss/re-appear -> download % -> verified restart -> error (0 toast + scroll to appUpdates) -> required, in zh-CN and en", async () => {
    const { BookShellApp, SHELL_SLOTS, formatUpdateFailureReason, parseReleaseNotesBlocks } = await loadModule();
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
        const dom = installShellDomWithUpdateControls(
          document,
          SHELL_SLOTS.map((s) => s.pageId),
        );
        try {
          const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
          const invoked: Array<{ method: string; params: unknown }> = [];
          let rejectNextDownloadWith: Error | null = null;
          const prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", startupLanding: "catalog" };
          const makeUpdatePayload = (patch: Record<string, unknown>) => ({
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
          });
          let initialUpdateStatus: Record<string, unknown> = makeUpdatePayload({});

          const bridge: UiBridge = {
            platform: "darwin",
            invoke: async <T,>(method: string, params?: unknown) => {
              invoked.push({ method, params });
              if (method === "shell.update.status") return initialUpdateStatus as T;
              if (method === "shell.listTools") return [] as T;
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
              if (method === "shell.update.download") {
                if (rejectNextDownloadWith) {
                  const err = rejectNextDownloadWith;
                  rejectNextDownloadWith = null;
                  throw err;
                }
                return undefined as T;
              }
              if (method === "shell.update.installAndRestart") return { started: true, mode: "auto-install", path: "/tmp/Hikoo.dmg" } as T;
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
            openExternal: async () => undefined,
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
                    children: createElement(BookShellApp, { views: null }),
                  }),
                }),
              );
              await flushMicrotasks();
              await flushMicrotasks();
            });

            // 0. Idle: no capsule, no banner
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, true);
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);

            // 1. Optional update-available shows topbar capsule + dismissible top banner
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
            const banner1 = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(banner1, "update-available must render top workspace banner");
            assert.equal(banner1.classList.contains("is-available"), true);
            assert.doesNotMatch(banner1.textContent, /SHA-256/, "normal banner must avoid SHA-256 engineering jargon");
            const dismissBtn = banner1.findAll((el) => el.getAttribute("data-action") === "dismiss-update-banner")[0];
            assert.ok(dismissBtn, "optional update banner must offer Later dismiss button");

            // 2. Clicking Later dismisses banner for v0.1.7, remembers version, keeps topbar capsule
            await act(async () => {
              clickReactElement(dismissBtn);
              await flushMicrotasks();
            });
            assert.equal(dom.storage.get("hikoo.sky.dismissedUpdateBannerVersion"), "0.1.7");
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);

            // Same version re-polled stays dismissed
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
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 0);

            // Higher version v0.1.8 re-opens the banner automatically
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
            assert.equal(dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner")).length, 1);
            assert.equal(dom.updateLabelFull.textContent, "发现新版本 v0.1.8 · 立即更新");

            // 3. Clicking topbar capsule directly calls shell.update.download
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });
            assert.equal(invoked.some((c) => c.method === "shell.update.download"), true);

            // 4. Downloading progress updates capsule in-place to "下载中 64%" and disables click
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
            assert.equal(dom.updatePill.disabled, true);
            assert.equal(dom.updateLabelFull.textContent, "下载中 64%");

            // Periodic "checking" event must not flicker active update UI away
            await act(async () => {
              emit("shell.update.changed", { status: "checking" });
              await flushMicrotasks();
            });
            assert.equal((dom.updatePill as unknown as { hidden: boolean }).hidden, false);

            // 5. Verified state switches capsule to "重启更新" and click invokes shell.update.installAndRestart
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
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });
            assert.equal(invoked.some((c) => c.method === "shell.update.installAndRestart"), true);

            // 6. Error state via real rejected download call: zero blocking toast, sanitized reason in banner, clicking pill scrolls to appUpdates & shows red error notice + formatted notes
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
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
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
            const errBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(errBanner && errBanner.classList.contains("is-error"));
            assert.match(errBanner.textContent, /校验未通过/);
            assert.doesNotMatch(errBanner.textContent, /ece7934d|73cf1b23|expected|got/);

            let appUpdatesScrollCalls = 0;
            const origScrollIntoView = FakeElement.prototype.scrollIntoView;
            FakeElement.prototype.scrollIntoView = function (this: FakeElement) {
              if (this.getAttribute("data-setting-row") === "appUpdates") {
                appUpdatesScrollCalls += 1;
              }
            };
            try {
              await act(async () => {
                dom.triggerDomClick(dom.updatePill);
                await flushMicrotasks(12);
              });
            } finally {
              FakeElement.prototype.scrollIntoView = origScrollIntoView;
            }
            const settingsTabBtn = document.body.findAll((el) => el.getAttribute("id") === "tab-settings")[0];
            assert.equal(settingsTabBtn?.getAttribute("aria-selected"), "true");
            assert.ok(appUpdatesScrollCalls >= 1, "clicking error capsule must scroll appUpdates row into view");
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
            dom.storage.set("hikoo.sky.dismissedUpdateBannerVersion", "0.1.8");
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
            await act(async () => { root.unmount(); });
          }
        } finally {
          dom.cleanup();
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#168 banner state machine: HTTP 503 status='error' mid-download still syncs download progress, transitions to verified '重启更新', resets optimistic downloading to retryable '立即更新' when idle, and handles cold-start error states cleanly", async () => {
    const { BookShellApp, SHELL_SLOTS } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const dom = installShellDomWithUpdateControls(
          document,
          SHELL_SLOTS.map((s) => s.pageId),
        );
        try {
          const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
          const invoked: Array<{ method: string; params: unknown }> = [];
          const prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", startupLanding: "catalog" };
          const makeUpdatePayload = (patch: Record<string, unknown>) => ({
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
          });
          let initialUpdateStatus: Record<string, unknown> = makeUpdatePayload({});
          let nextDownloadResponse: Record<string, unknown> | undefined;
          let nextDownloadPromise: Promise<unknown> | undefined;

          const bridge: UiBridge = {
            platform: "darwin",
            invoke: async <T,>(method: string, params?: unknown) => {
              invoked.push({ method, params });
              if (method === "shell.update.status") return initialUpdateStatus as T;
              if (method === "shell.listTools") return [] as T;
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
              if (method === "shell.update.download") {
                if (nextDownloadPromise) {
                  const p = nextDownloadPromise;
                  nextDownloadPromise = undefined;
                  return p as Promise<T>;
                }
                const res = nextDownloadResponse;
                nextDownloadResponse = undefined;
                return res as T;
              }
              if (method === "shell.update.installAndRestart") {
                return { started: true, mode: "auto-install", path: "/tmp/Hikoo.dmg" } as T;
              }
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
            openExternal: async () => undefined,
          };

          const emit = (topic: string, payload: unknown) => {
            if (topic === "shell.update.changed" && payload && typeof payload === "object") {
              const normalized = makeUpdatePayload(payload as Record<string, unknown>);
              initialUpdateStatus = normalized;
              for (const cb of [...(eventHandlers.get(topic) ?? [])]) cb(normalized);
              return;
            }
            for (const cb of [...(eventHandlers.get(topic) ?? [])]) cb(payload);
          };

          // Sub-scenario A: cold start reading status="error" with same-version latest or no latest shows 0 noise
          initialUpdateStatus = makeUpdatePayload({
            status: "error",
            latest: { version: "0.1.6", sha256: "a".repeat(64) },
            error: "HTTP 503",
          });
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                createElement(UiBridgeProvider, {
                  bridge,
                  scrollbars: "native",
                  children: createElement(PaperToastProvider, {
                    children: createElement(BookShellApp, { views: null }),
                  }),
                }),
              );
              await flushMicrotasks();
              await flushMicrotasks();
            });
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

            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });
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
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks(4);
            });
            assert.equal(dom.updatePill.getAttribute("data-update-phase"), "available");
            assert.equal(dom.updatePill.disabled, false);
            assert.equal(dom.updateLabelFull.textContent, "发现新版本 v0.1.9 · 立即更新");
            const retryBanner = dom.updateBannerSlot.findAll((el) => el.classList.contains("sky-update-banner"))[0];
            assert.ok(retryBanner);
            assert.equal(retryBanner.findAll((el) => el.getAttribute("data-action") === "update-download-now").length, 1);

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
            await act(async () => {
              dom.triggerDomClick(dom.updatePill);
              await flushMicrotasks();
            });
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
          } finally {
            await act(async () => { root.unmount(); });
          }
        } finally {
          dom.cleanup();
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
  });
});
