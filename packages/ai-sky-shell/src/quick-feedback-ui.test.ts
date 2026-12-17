import * as assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  FEEDBACK_CATEGORIES,
  type FeedbackEndpointStatus,
  type FeedbackPrefillPayload,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResult,
  type FeedbackSubmitSuccess,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import {
  QUICK_FEEDBACK_TOGGLE_COOLDOWN_MS,
  type QuickFeedbackHandoffDraft,
  type QuickFeedbackOverlaySession,
} from "./quick-feedback-contract.js";
import { getReactProps, loadFeedbackUi, withFakeDom, type FakeDom, type FakeElement } from "./test/feedback-ui-fixture.js";

interface PanelProps {
  mode: "overlay" | "fallback";
  visible: boolean;
  session: QuickFeedbackOverlaySession | null;
  onClose: () => void;
  onExpandToFull?: (draft: QuickFeedbackHandoffDraft) => void;
}

interface QuickFeedbackUiModule {
  QuickFeedbackPanel: ComponentType<PanelProps>;
  registerSkyI18n: () => void;
}

interface BookShellModule {
  BookShellApp: ComponentType<{ views: null }>;
  registerSkyI18n: () => void;
}

const pngUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGioAAAAASUVORK5CYII=";
const bmpUrl = "data:image/bmp;base64,Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABACAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAD//wA=";
const issueUrl = "https://github.com/hikoohq/hikoo/issues/42";
const privateReceipt: FeedbackSubmitSuccess = {
  ok: true, id: "private-feedback", ticket_no: "FB-20261214-AB42", status: "open",
  attachments_count: 1, created_at: "2026-12-14T15:00:00.000Z",
};
const receipt: FeedbackSubmitSuccess = {
  ...privateReceipt,
  publicIssueStatus: "created", publicIssueUrl: issueUrl, publicIssueNumber: 42,
};
const originPageId = "settings" as const;
const capture: FeedbackPrefillPayload = {
  originPageId,
  capture: {
    capturedAt: "2026-12-14T15:00:00.000Z", originPageId, viewport: { width: 1, height: 1 },
    shell: { dataUrl: bmpUrl, width: 1, height: 1 }, embedded: null, degraded: false,
  },
};
const session = { seq: 1, originPageId, capture: null };
const emptyCapture = { ...capture.capture, shell: null, degraded: true };
let loaded: Promise<QuickFeedbackUiModule> | undefined;
let loadedBookShell: Promise<BookShellModule> | undefined;

async function loadBookShell(): Promise<BookShellModule> {
  const { outputFiles: [bundle] } = await build({
    stdin: {
      contents: 'export { BookShellApp } from "./BookShellApp.tsx";\nexport * from "./i18n.ts";',
      resolveDir: fileURLToPath(new URL("../desktop/ui-src/", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    plugins: [{
      name: "book-shell-test-imports",
      setup(builder) {
        builder.onResolve({
          filter: /^(?:react(?:-dom)?(?:\/|$)|@hikoo-core\/(?:ai-law-contracts|ai-weaver-ui(?:\/react)?)$)/,
        }, ({ path }) => ({ path: import.meta.resolve(path), external: true }));
        // This fixture mounts the book chrome and feedback portal, with no terminal renderer.
        builder.onResolve({ filter: /^@xterm\// }, () => ({ path: "xterm", namespace: "test-stub" }));
        builder.onLoad({ filter: /^xterm$/, namespace: "test-stub" }, () => ({
          contents: "export class Terminal{}; export class FitAddon{}; export class WebLinksAddon{};",
        }));
      },
    }],
  });
  const module = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64")) as BookShellModule;
  module.registerSkyI18n();
  return module;
}

function makeBridge(options: {
  offline?: boolean;
  submit?: FeedbackSubmitResult | (() => FeedbackSubmitResult | Promise<FeedbackSubmitResult>);
} = {}) {
  const status: FeedbackEndpointStatus = options.offline
    ? { configured: false, mode: "offline-only" }
    : { configured: true, mode: "online" };
  const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const opened: string[] = [];
  const preferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN" };
  const bridge: UiBridge = {
    async invoke<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      requests.push({ method, params });
      switch (method) {
        case "shell.feedback.status": return status as T;
        case "shell.feedback.capture": return capture as T;
        case "shell.feedback.submit":
          return (typeof options.submit === "function" ? await options.submit() : options.submit ?? receipt) as T;
        case "shell.feedback.expandToFull": return true as T;
        default: throw new Error("Unexpected method " + method);
      }
    },
    onEvent: () => () => {},
    getPreferences: async () => preferences,
    setPreferences: async () => preferences,
    onPreferencesChange: () => () => {},
    openExternal: async url => { opened.push(url); },
  };
  return { bridge, requests, opened };
}

async function withPanel(bridge: UiBridge | null, run: (env: FakeDom & {
  render: (props?: Partial<PanelProps>) => Promise<void>;
}) => Promise<void>) {
  const { QuickFeedbackPanel } = await (loaded ??= loadFeedbackUi('export { QuickFeedbackPanel } from "./QuickFeedbackPanel.tsx";'));
  const locale = i18n.get();
  i18n.set("zh-CN");
  try {
    await withFakeDom(async env => {
      const root = createRoot(env.container as unknown as Element);
      const render = (props?: Partial<PanelProps>) => act(async () => {
        root.render(createElement(UiBridgeProvider, {
          bridge, scrollbars: "native",
          children: createElement(PaperToastProvider, null, createElement(QuickFeedbackPanel, {
            mode: "overlay", visible: true, session, onClose: () => {}, ...props,
          })),
        }));
      });
      try { await run({ ...env, render }); }
      finally { await act(async () => { root.unmount(); }); }
    });
  } finally {
    i18n.set(locale);
  }
}

function element(container: FakeElement, attr: string, value: string): FakeElement {
  const found = container.findAll(el => el.getAttribute(attr) === value)[0];
  assert.ok(found, "Expected [" + attr + '="' + value + '"]');
  return found;
}

function actOn(el: FakeElement, name: "onChange" | "onKeyDown" | "onClick", event?: object): Promise<void> {
  const handler = getReactProps(el)?.[name];
  assert.equal(typeof handler, "function");
  return act(async () => { (handler as (event?: object) => void)(event); });
}

function click(container: FakeElement, action: string): Promise<void> {
  const button = element(container, "data-action", "quick-feedback-" + action);
  assert.equal(button.disabled, false, `${action} must be enabled`);
  return actOn(button, "onClick");
}

function descriptionField(container: FakeElement): FakeElement {
  return element(container, "data-field", "quick-feedback-description");
}

function writeDescription(container: FakeElement, value: string): Promise<void> {
  return actOn(descriptionField(container), "onChange", { target: { value } });
}

function mockCanvas(document: FakeDom["document"]): string[] {
  const decodedSources: string[] = [];
  const create = document.createElement.bind(document);
  document.createElement = tag => {
    const node = create(tag);
    if (tag !== "canvas") return node;
    // Model a canvas with PNG encoding only so the real component exercises its image fallback.
    return Object.assign(node, {
      getContext: () => ({
        drawImage(image: { src?: string }) {
          if (image.src) decodedSources.push(image.src);
        },
      }),
      toDataURL: () => pngUrl,
    });
  };
  return decodedSources;
}

function installBookDom(document: FakeDom["document"]): void {
  const matches = (el: FakeElement, selector: string) =>
    selector.startsWith(".") ? el.classList.contains(selector.slice(1)) : el.getAttribute("id") === selector.slice(1) && selector.startsWith("#");
  const attachQueries = (el: FakeElement) => Object.assign(el, {
    children: el.childNodes,
    append: (...children: FakeElement[]) => { for (const child of children) el.appendChild(child); },
    remove: () => el.parentNode?.removeChild(el),
    getClientRects: () => [],
    querySelector: (selector: string) => el.findAll(child => matches(child, selector))[0] ?? null,
    querySelectorAll: (selector: string) => el.findAll(child => matches(child, selector)),
  });
  const create = document.createElement.bind(document);
  document.createElement = tag => attachQueries(create(tag));
  const body = attachQueries(document.body);
  Object.assign(document, {
    getElementById: (id: string) => body.querySelector("#" + id),
    querySelector: body.querySelector,
    querySelectorAll: body.querySelectorAll,
  });

  const workspace = document.createElement("div");
  workspace.setAttribute("id", "workspace");
  body.appendChild(workspace);
  const area = document.createElement("div");
  area.setAttribute("id", "work-area");
  area.className = "work-area";
  workspace.appendChild(area);
  for (const id of ["capability-tabs", "capability-panels", "capability-rail-footer", "feedback-content"]) {
    const node = document.createElement("div");
    node.setAttribute("id", id);
    area.appendChild(node);
  }
}

async function withBookShell(
  respond: (method: string, params?: Record<string, unknown>) => unknown,
  run: (env: {
    document: FakeDom["document"];
    requests: Array<{ method: string; params?: Record<string, unknown> }>;
    emit: (topic: string, payload: unknown) => Promise<void>;
  }) => Promise<void>,
) {
  const { BookShellApp } = await (loadedBookShell ??= loadBookShell());
  const locale = i18n.get();
  i18n.set("zh-CN");
  const previousCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
  const previousObserver = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { escape: (id: string) => id, supports: () => false },
  });
  Object.defineProperty(globalThis, "MutationObserver", {
    configurable: true,
    value: class {
      observe() {}
      disconnect() {}
    },
  });
  try {
    await withFakeDom(async ({ container, document }) => {
      installBookDom(document);
      mockCanvas(document);
      const listeners = new Map<string, Set<(payload: unknown) => void>>();
      const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const preferences = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN", startupLanding: "catalog" as const };
      const bridge: UiBridge = {
        async invoke<T>(method: string, params?: Record<string, unknown>) {
          requests.push({ method, params });
          return await respond(method, params) as T;
        },
        onEvent(topic, listener) {
          let subscribers = listeners.get(topic);
          if (!subscribers) listeners.set(topic, subscribers = new Set());
          subscribers.add(listener);
          return () => { subscribers.delete(listener); };
        },
        getPreferences: async () => preferences,
        setPreferences: async () => preferences,
        onPreferencesChange: () => () => {},
      };
      const emit = (topic: string, payload: unknown) => act(async () => {
        for (const listener of listeners.get(topic) ?? []) listener(payload);
      });
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(createElement(UiBridgeProvider, {
            bridge, scrollbars: "native",
            children: createElement(PaperToastProvider, null, createElement(BookShellApp, { views: null })),
          }));
        });
        await run({ document, requests, emit });
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    if (previousCss) Object.defineProperty(globalThis, "CSS", previousCss);
    else Reflect.deleteProperty(globalThis, "CSS");
    if (previousObserver) Object.defineProperty(globalThis, "MutationObserver", previousObserver);
    else Reflect.deleteProperty(globalThis, "MutationObserver");
    i18n.set(locale);
  }
}

const savedNativeSession: QuickFeedbackOverlaySession = {
  seq: 1,
  originPageId: "catalog",
  capture: { ...capture.capture, originPageId: "catalog" },
};

test("fallback reuses the native capture when the opening reply reports that the native layer is unavailable", async () => {
  await withBookShell(method => {
    if (method === "shell.overlay.state") return { available: true, quickFeedbackAvailable: true, quickFeedbackOpen: false };
    if (method === "shell.overlay.setQuickFeedback") return { quickFeedbackAvailable: false, quickFeedbackOpen: false };
    if (method === "shell.overlay.quickFeedbackState") return { available: false, open: false, session: savedNativeSession };
    return undefined;
  }, async ({ document, requests }) => {
    await actOn(element(document.body, "data-action", "rail-feedback-capture"), "onClick");
    const fallback = element(document.body, "data-mode", "fallback");
    assert.equal(fallback.findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    assert.ok(requests.some(call => call.method === "shell.overlay.quickFeedbackState"));
    assert.equal(requests.some(call => call.method === "shell.feedback.capture"), false);
  });
});

test("fallback reuses the native capture after the notification center closes during the open request", async () => {
  let finishOpen!: (result: object) => void;
  const opening = new Promise<object>(resolve => { finishOpen = resolve; });
  await withBookShell(method => {
    if (method === "shell.overlay.state") {
      return { available: true, quickFeedbackAvailable: true, quickFeedbackOpen: false, notificationOpen: true };
    }
    if (method === "shell.overlay.setQuickFeedback") return opening;
    if (method === "shell.overlay.quickFeedbackState") return { available: false, open: false, session: savedNativeSession };
    return undefined;
  }, async ({ document, requests, emit }) => {
    await actOn(element(document.body, "data-action", "rail-feedback-capture"), "onClick");
    assert.ok(requests.some(call => call.method === "shell.overlay.setQuickFeedback"));
    await emit("shell.overlay.state", { notificationOpen: false, quickFeedbackOpen: false, quickFeedbackAvailable: true });
    await emit("shell.overlay.state", { notificationOpen: false, quickFeedbackOpen: true, quickFeedbackAvailable: true });
    await act(async () => { finishOpen({ quickFeedbackAvailable: true, quickFeedbackOpen: true }); });
    await emit("shell.overlay.state", { notificationOpen: false, quickFeedbackOpen: false, quickFeedbackAvailable: false });
    assert.ok(requests.some(call => call.method === "shell.overlay.quickFeedbackState"),
      "A native failure after an intervening notification state update must still read the saved capture");
    const fallback = element(document.body, "data-mode", "fallback");
    assert.equal(fallback.findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    assert.equal(requests.some(call => call.method === "shell.feedback.capture"), false);
  });
});

test("a pending DOM capture cannot reopen after a page change even when the user returns to the starting page", async () => {
  let finishCapture!: (result: FeedbackPrefillPayload) => void;
  const pendingCapture = new Promise<FeedbackPrefillPayload>(resolve => { finishCapture = resolve; });
  await withBookShell(method => {
    if (method === "shell.overlay.state") return { available: false, quickFeedbackAvailable: false };
    if (method === "shell.feedback.capture") return pendingCapture;
    return undefined;
  }, async ({ document, requests, emit }) => {
    await emit("shell.navigate", { pageId: "settings" });
    await actOn(element(document.body, "data-action", "rail-feedback-capture"), "onClick");
    assert.deepEqual(requests.find(call => call.method === "shell.feedback.capture")?.params, { originPageId: "settings" });
    await emit("shell.navigate", { pageId: "cli-workbench" });
    await emit("shell.navigate", { pageId: "settings" });
    const pages = requests.filter(call => call.method === "shell.syncHostContext" && "activePageId" in (call.params ?? {}))
      .map(call => call.params?.activePageId);
    assert.ok(pages.includes("cli-workbench"));
    assert.equal(pages.at(-1), "settings");
    await act(async () => { finishCapture(capture); });
    assert.equal(document.body.findAll(el => el.getAttribute("data-mode") === "fallback").length, 0);
    assert.equal(element(document.body, "data-action", "rail-feedback-capture").getAttribute("aria-expanded"), "false");
  });
});

test("quick feedback validates the description and submits a BMP capture as a supported attachment with a private receipt", async () => {
  const { bridge, requests, opened } = makeBridge();
  await withPanel(bridge, async ({ container, document, render }) => {
    const drawn = mockCanvas(document);
    let closed = 0;
    await render({ session: { ...session, capture: capture.capture }, onClose: () => { closed++; } });
    const dialog = element(container, "role", "dialog");
    assert.ok(dialog.getAttribute("aria-labelledby"));
    const categories = dialog.findAll(el => el.getAttribute("role") === "radio");
    assert.deepEqual(categories.map(el => el.getAttribute("data-category")), FEEDBACK_CATEGORIES);
    assert.equal(element(dialog, "data-category", "bug").getAttribute("aria-checked"), "true");
    await actOn(element(dialog, "data-category", "performance"), "onClick");
    assert.equal(element(dialog, "data-category", "performance").getAttribute("aria-checked"), "true");
    const shot = element(dialog, "data-section", "quick-feedback-screenshot");
    assert.equal(shot.findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    assert.match(shot.textContent, /原图随私有工单上传.*如需打码/);
    assert.deepEqual(drawn, [bmpUrl]);
    const description = element(dialog, "data-field", "quick-feedback-description");
    const submitShortcut = async (modifier: "ctrlKey" | "metaKey") => {
      let prevented = false;
      await actOn(description, "onKeyDown", {
        key: "Enter", [modifier]: true, nativeEvent: { isComposing: false },
        preventDefault: () => { prevented = true; },
      });
      assert.equal(prevented, true);
    };
    const submissions = () => requests.filter(call => call.method === "shell.feedback.submit");
    await actOn(description, "onChange", { target: { value: "短".repeat(9) } });
    await submitShortcut("ctrlKey");
    assert.match(dialog.textContent, /至少填写 10 个字符/);
    assert.equal(submissions().length, 0);
    await actOn(description, "onChange", { target: { value: "🙂".repeat(4001) } });
    await click(dialog, "submit");
    assert.match(dialog.textContent, /不能超过 4000 个字符/);
    assert.equal(submissions().length, 0);

    const checked = element(dialog, "data-field", "quick-feedback-public-issue");
    assert.equal(checked.checked, true);
    await actOn(checked, "onChange", { target: { checked: false } });
    assert.equal(element(dialog, "data-field", "quick-feedback-public-issue").checked, false);
    await actOn(element(dialog, "data-field", "quick-feedback-public-issue"), "onChange", { target: { checked: true } });
    const text = "🙂".repeat(4000);
    const nativeLimit = description.getAttribute("maxlength") ?? description.getAttribute("maxLength");
    assert.ok(nativeLimit === null || Number(nativeLimit) >= text.length, "Native input must allow 4000 supplementary Unicode code points");
    await actOn(description, "onChange", { target: { value: " " + text + " " } });
    assert.equal(description.value, " " + text + " ");
    await submitShortcut("metaKey");
    assert.equal(submissions().length, 1);
    const request = submissions()[0].params as unknown as FeedbackSubmitRequest;
    assert.equal(request.category, "performance");
    assert.equal(request.description, text);
    assert.equal(request.originPageId, originPageId);
    assert.equal(request.includeDiagnostics, false);
    assert.equal(request.publishPublicIssue, true);
    assert.deepEqual(request.attachments, [{ name: "screenshot.png", mimeType: "image/png", dataUrl: pngUrl }]);
    assert.match(element(dialog, "data-state", "receipt").textContent, /FB-20261214-AB42/);
    await click(dialog, "open-issue");
    assert.deepEqual(opened, [issueUrl]);
    await click(dialog, "close-done");
    assert.equal(closed, 1);
    await click(dialog, "another");
    assert.equal(element(dialog, "data-field", "quick-feedback-description").value, "");
    assert.equal(element(dialog, "data-field", "quick-feedback-public-issue").checked, true);
  });
});

test("recapturing uses feedback.capture and removing the screenshot hands off a short draft without an attachment", async () => {
  const { bridge, requests } = makeBridge();
  await withPanel(bridge, async ({ container, document, render }) => {
    mockCanvas(document);
    await render();
    await click(container, "recapture");
    assert.deepEqual(requests.find(({ method }) => method === "shell.feedback.capture")?.params, { originPageId });
    assert.equal(container.findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    await click(container, "remove-shot");
    assert.equal(container.findAll(el => el.tagName === "IMG").length, 0);
    assert.match(container.textContent, /未附带截图/);
    await actOn(element(container, "data-category", "ux"), "onClick");
    await actOn(element(container, "data-field", "quick-feedback-description"), "onChange", { target: { value: "短草稿" } });
    await click(container, "expand");
    assert.deepEqual(requests.find(({ method }) => method === "shell.feedback.expandToFull")?.params, {
      draft: {
        category: "ux", originPageId, lastOriginPageId: originPageId, description: "短草稿",
        publishPublicIssue: true, attachments: [], screenshotRemoved: true,
      },
    });
    assert.equal(requests.some(({ method }) => method === "shell.feedback.submit"), false);
  });
});

test("offline feedback disables the public Issue option and forwards the draft to the full view in fallback mode", async () => {
  const { bridge, requests } = makeBridge({ offline: true });
  await withPanel(bridge, async ({ container, render }) => {
    const handoffs: QuickFeedbackHandoffDraft[] = [];
    await render({
      mode: "fallback",
      session: { ...session, capture: emptyCapture },
      onExpandToFull: draft => { handoffs.push(draft); },
    });
    const screenshots = element(container, "data-section", "quick-feedback-screenshot");
    const captureWarn = element(screenshots, "role", "status").textContent;
    assert.doesNotMatch(screenshots.textContent, /文字提交/, "offline screenshot copy must match the available actions");
    const checkbox = element(container, "data-field", "quick-feedback-public-issue");
    assert.equal(checkbox.disabled, true);
    assert.equal(checkbox.checked, false);
    assert.equal(container.findAll(el => el.getAttribute("data-action") === "quick-feedback-submit").length, 0);
    assert.match(container.textContent, /导出离线包/);
    await actOn(element(container, "data-field", "quick-feedback-description"), "onChange", {
      target: { value: "未连接时写下的反馈" },
    });
    await click(container, "expand-offline");
    assert.deepEqual(handoffs, [{
      category: "bug", originPageId, lastOriginPageId: originPageId, description: "未连接时写下的反馈",
      publishPublicIssue: false, attachments: [], screenshotRemoved: false, captureWarn,
    }]);
    assert.deepEqual(requests.map(call => call.method), ["shell.feedback.status"]);
  });
});

test("a private receipt remains visible when public sync fails or returns an unsafe link", async () => {
  for (const submit of [
    { ...privateReceipt, publicIssueStatus: "failed" },
    { ...receipt, publicIssueUrl: "https://github.com.example.test/hikoohq/hikoo/issues/42" },
  ] as const) {
    const { bridge, opened } = makeBridge({ submit });
    await withPanel(bridge, async ({ container, render }) => {
      await render();
      await actOn(element(container, "data-field", "quick-feedback-public-issue"), "onChange", { target: { checked: true } });
      await actOn(element(container, "data-field", "quick-feedback-description"), "onChange", {
        target: { value: "测试公开问题同步失败时私有工单仍有回执" },
      });
      await click(container, "submit");
      const receiptView = element(container, "data-state", "receipt");
      assert.match(receiptView.textContent, /FB-20261214-AB42/);
      assert.match(receiptView.textContent, /公开 Issue 暂时失败/);
      assert.equal(receiptView.findAll(el => el.getAttribute("data-action") === "quick-feedback-open-issue").length, 0);
      assert.deepEqual(opened, []);
    });
  }
});

test("an empty degraded capture on a new page cannot submit the previous page's screenshot", async () => {
  const { bridge, requests } = makeBridge();
  await withPanel(bridge, async ({ container, document, render }) => {
    mockCanvas(document);
    await render({ session: {
      seq: 1, originPageId: "written-chat", capture: { ...capture.capture, originPageId: "written-chat" },
    } });
    assert.equal(container.findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    await render({ session: { seq: 2, originPageId: "settings", capture: emptyCapture } });
    assert.equal(container.findAll(el => el.tagName === "IMG").length, 0);
    await writeDescription(container, "设置页发生问题，但没有采集到截图。");
    await click(container, "submit");
    const submitted = requests.find(({ method }) => method === "shell.feedback.submit")?.params;
    assert.equal(submitted?.originPageId, "settings");
    assert.deepEqual(submitted?.attachments, []);
  });
});

for (const action of ["submit", "expand"] as const) {
  for (const interruption of ["page change", "hide"] as const) {
    test(`${action} waiting on the old screenshot is canceled by ${interruption}`, async () => {
      const { bridge, requests } = makeBridge();
      await withPanel(bridge, async ({ container, document, render }) => {
        const drawn = mockCanvas(document);
        const pendingLoads: Array<() => void> = [];
        const imagePrototype = (globalThis as { Image?: { prototype: object } }).Image?.prototype;
        assert.ok(imagePrototype);
        const srcDescriptor = Object.getOwnPropertyDescriptor(imagePrototype, "src");
        const setSrc = srcDescriptor?.set;
        assert.ok(setSrc);
        Object.defineProperty(imagePrototype, "src", {
          ...srcDescriptor,
          set(value: string) { pendingLoads.push(() => { setSrc.call(this, value); }); },
        });
        const oldSession: QuickFeedbackOverlaySession = {
          seq: 1, originPageId: "written-chat", capture: { ...capture.capture, originPageId: "written-chat" },
        };
        await render({ session: oldSession });
        await writeDescription(container, "在聊天页写下的旧反馈仍在等待图片。");
        await click(container, action);
        const other = action === "submit" ? "expand" : "submit";
        assert.equal(element(container, "data-action", "quick-feedback-" + other).disabled, true);
        assert.equal(pendingLoads.length, 1);
        assert.deepEqual(drawn, []);

        if (interruption === "page change") {
          await render({ session: { seq: 2, originPageId: "settings", capture: capture.capture } });
          assert.equal(pendingLoads.length, 2);
          await act(async () => { pendingLoads[1]!(); });
        } else {
          await render({ visible: false, session: oldSession });
        }
        await act(async () => { pendingLoads[0]!(); });
        assert.equal(requests.some(({ method }) =>
          method === "shell.feedback.submit" || method === "shell.feedback.expandToFull"), false);
      });
    });
  }
}

test("retry after removing a screenshot and reopening on the same page keeps the request and idempotency key", async () => {
  let attempts = 0;
  const { bridge, requests } = makeBridge({ submit: () => ++attempts === 1
    ? { ok: false, code: "TIMEOUT", message: "提交超时", suggestOfflineExport: true }
    : privateReceipt });
  await withPanel(bridge, async ({ container, document, render }) => {
    const drawn = mockCanvas(document);
    const firstSession = { ...session, capture: capture.capture };
    await render({ session: firstSession });
    await writeDescription(container, "截图里有隐私，移除后只提交文字反馈。");
    await click(container, "remove-shot");
    await click(container, "submit");
    assert.equal(container.findAll(el => el.className.includes("sp-notice")).length, 0);
    assert.match(document.body.textContent, /提交超时/);
    assert.match(element(container, "data-action", "quick-feedback-submit").textContent, /重试/);
    await click(container, "close");
    await render({ visible: false, session: firstSession });
    await render({ session: { ...firstSession, seq: 2 } });
    assert.match(container.textContent, /未附带截图/);
    assert.equal(container.findAll(el => el.tagName === "IMG").length, 0);
    assert.deepEqual(drawn, [bmpUrl]);
    await click(container, "submit");

    const submissions = requests.filter(call => call.method === "shell.feedback.submit");
    assert.equal(submissions.length, 2);
    assert.equal(typeof submissions[0]?.params?.idempotencyKey, "string");
    assert.deepEqual(submissions[0]?.params?.attachments, []);
    assert.deepEqual(submissions[1]?.params, submissions[0]?.params);
  });
});

test("an acknowledged submission and the another-feedback action both preserve edits made while waiting", async () => {
  let acknowledge!: (result: FeedbackSubmitSuccess) => void;
  const pending = new Promise<FeedbackSubmitSuccess>(resolve => { acknowledge = resolve; });
  const { bridge, requests } = makeBridge({ submit: () => pending });
  await withPanel(bridge, async ({ container, document, render }) => {
    mockCanvas(document);
    await render({ session: { ...session, capture: capture.capture } });
    await writeDescription(container, "在途的反馈已经记录了设置页的异常。");
    await click(container, "submit");
    assert.equal(requests.filter(call => call.method === "shell.feedback.submit").length, 1);
    const newText = "等回执时又发现设置页还有一处问题。";
    await writeDescription(container, newText);
    await actOn(element(container, "data-category", "ux"), "onClick");
    await act(async () => { acknowledge(privateReceipt); });
    assert.match(container.textContent, /FB-20261214-AB42/);
    assert.equal(descriptionField(container).value, newText);
    await click(container, "another");
    assert.equal(descriptionField(container).value, newText);
    assert.equal(element(container, "data-category", "ux").getAttribute("aria-checked"), "true");
    assert.equal(container.findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    await click(container, "submit");
    const [first, second] = requests.filter(call => call.method === "shell.feedback.submit").map(call => call.params);
    assert.equal(second?.description, newText);
    assert.deepEqual(second?.attachments, first?.attachments);
    assert.notEqual(second?.idempotencyKey, first?.idempotencyKey);
  });
});

test("terminal and notification pushes after native fallback do not recapture or restore a removed screenshot", async () => {
  await withBookShell(method => {
    if (method === "shell.overlay.state") return { available: true, quickFeedbackAvailable: true, quickFeedbackOpen: false };
    if (method === "shell.overlay.setQuickFeedback") return { quickFeedbackAvailable: true, quickFeedbackOpen: true };
    if (method === "shell.overlay.quickFeedbackState") return { available: false, open: false, session: null };
    if (method === "shell.feedback.capture") return capture;
    return undefined;
  }, async ({ document, requests, emit }) => {
    await emit("shell.navigate", { pageId: "settings" });
    await actOn(element(document.body, "data-action", "rail-feedback-capture"), "onClick");
    const unavailable = { notificationOpen: false, quickFeedbackAvailable: false, quickFeedbackOpen: false };
    await emit("shell.overlay.state", unavailable);
    const fallback = () => element(document.body, "data-mode", "fallback");
    assert.equal(fallback().findAll(el => el.tagName === "IMG")[0]?.getAttribute("src"), pngUrl);
    await click(fallback(), "remove-shot");
    await emit("shell.overlay.state", { ...unavailable, terminalOpen: true });
    assert.equal(fallback().findAll(el => el.tagName === "IMG").length, 0);
    await emit("shell.overlay.state", { ...unavailable, notificationOpen: true });
    await emit("shell.overlay.state", unavailable);
    assert.equal(document.body.findAll(el => el.getAttribute("data-mode") === "fallback").length, 0);
    assert.equal(requests.filter(call => call.method === "shell.feedback.capture").length, 1);
    assert.equal(requests.filter(call => call.method === "shell.overlay.quickFeedbackState").length, 1);
  });
});

test("failed quick capture offers text, retry, and full-page expansion in the active language", async () => {
  const { bridge } = makeBridge();
  await withPanel(bridge, async ({ container, document, render }) => {
    Object.assign(document, { querySelectorAll: () => [] });
    await render({ session: { ...session, capture: emptyCapture } });
    const warn = () => element(container, "role", "status").textContent;
    assert.match(warn(), /未能自动截取当前页.*文字提交.*截取当前页.*展开完整页/);
    assert.doesNotMatch(warn(), /⌘V|Ctrl\+V|粘贴|添加本地图片/);
    await act(async () => { i18n.set("en"); });
    assert.match(warn(), /could not capture.*submit text-only.*capture page.*expand the full page/i);
    assert.doesNotMatch(warn(), /⌘V|Ctrl\+V|paste|add local images|[\u4e00-\u9fff]/i);
  });
});

test("expanding the DOM fallback transfers its draft and leaves a blank draft when opened again", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await withBookShell(method => {
    if (method === "shell.overlay.state") return { available: false, quickFeedbackAvailable: false };
    if (method === "shell.feedback.capture") return capture;
    if (method === "shell.feedback.status") return { configured: true, mode: "online" };
    return undefined;
  }, async ({ document, emit }) => {
    const toggle = () => actOn(element(document.body, "data-action", "rail-feedback-capture"), "onClick");
    await emit("shell.navigate", { pageId: "settings" });
    await toggle();
    const draft = "需转交到完整反馈页后再补充细节。";
    const fallback = () => element(document.body, "data-mode", "fallback");
    assert.equal(element(fallback(), "data-field", "quick-feedback-public-issue").checked, true);
    await writeDescription(fallback(), draft);
    await click(fallback(), "expand");
    assert.ok(document.body.findAll(el => el.tagName === "TEXTAREA").some(el => el.value === draft));
    const fullCheckboxes = document.body.findAll(
      el => el.tagName === "INPUT" && (el.getAttribute("type") === "checkbox" || el.type === "checkbox"),
    );
    assert.equal(fullCheckboxes[1]?.checked, true, "handed-off FeedbackView must keep public Issue checked in online mode");

    await emit("shell.navigate", { pageId: "settings" });
    now += QUICK_FEEDBACK_TOGGLE_COOLDOWN_MS + 1;
    await toggle();
    assert.equal(descriptionField(fallback()).value, "");
    assert.equal(element(fallback(), "data-field", "quick-feedback-public-issue").checked, true);
  });
});

test("without a bridge quick feedback disables online submission and public opt-in but can expand locally", async () => {
  await withPanel(null, async ({ container, render }) => {
    const handoffs: QuickFeedbackHandoffDraft[] = [];
    await render({ mode: "fallback", onExpandToFull: draft => { handoffs.push(draft); } });
    assert.match(container.textContent, /未连接 Hikoo 后台服务.*暂不可在线提交/);
    const submit = element(container, "data-action", "quick-feedback-submit");
    const publish = element(container, "data-field", "quick-feedback-public-issue");
    assert.equal(submit.disabled, true);
    assert.equal(publish.disabled, true);
    assert.equal(publish.checked, false);
    await writeDescription(container, "没有桌面桥接时也能展开本地草稿。");
    await click(container, "expand");
    assert.equal(handoffs[0]?.description, "没有桌面桥接时也能展开本地草稿。");
    assert.equal(handoffs[0]?.publishPublicIssue, false);
  });
});
