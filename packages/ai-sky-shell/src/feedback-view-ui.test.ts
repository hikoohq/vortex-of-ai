import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  type FeedbackDiagnostics,
  type FeedbackEndpointStatus,
  type FeedbackPrefillPayload,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResult,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n, type MessageBundle } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import { flushMicrotasks, getReactProps, loadFeedbackUi, withFakeDom, type FakeDom, type FakeElement } from "./test/feedback-ui-fixture.js";

interface FeedbackViewTestProps {
  active: boolean;
  lastOriginPageId: FeedbackDiagnostics["origin_page_id"];
  draftRef: { current: unknown };
  prefill: { seq: number; payload: FeedbackPrefillPayload; mode?: "append" | "cross-page" } | null;
  onConsumePrefill: (seq: number) => void;
  onRecapturePreviousPage: () => Promise<void>;
  onReturnPreviousPage: () => void;
}

interface LoadedFeedbackViewModule {
  FeedbackView: ComponentType<FeedbackViewTestProps>;
  countFeedbackCodepoints: (value: string) => number;
  deduplicateAttachmentName: (name: string, existingNames: ReadonlySet<string>) => string;
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

let loadedPromise: Promise<LoadedFeedbackViewModule> | undefined;

function loadModule(): Promise<LoadedFeedbackViewModule> {
  return loadedPromise ??= loadFeedbackUi(
    'export { FeedbackView, countFeedbackCodepoints, deduplicateAttachmentName } from "./FeedbackView.tsx";',
  );
}

const sampleDiag: FeedbackDiagnostics = {
  app: { name: "Hikoo", version: "1.0.0" },
  environment: {
    os: "macos",
    os_version: "24.0.0",
    arch: "arm64",
    electron_version: "45.5.0",
    node_version: "24.1.0",
    locale: "zh-CN",
    theme: "day",
    window_frame: "book",
  },
  origin_page_id: "written-chat",
  plugins: [],
  collected_at: "2026-12-14T12:00:00.000Z",
};

function makeFeedbackBridge(options: {
  locale?: UiPreferences["locale"];
  status?: FeedbackEndpointStatus;
  submitResponse?: FeedbackSubmitResult | Promise<FeedbackSubmitResult>;
}) {
  const prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: options.locale ?? "zh-CN" };
  const submittedPayloads: FeedbackSubmitRequest[] = [];
  const exportedPayloads: FeedbackSubmitRequest[] = [];
  const openedUrls: string[] = [];
  const status: FeedbackEndpointStatus = options.status ?? {
    configured: true,
    mode: "online",
    displayOrigin: "https://hikoohq.com",
  };
  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(channel: string, payload?: unknown) => {
      if (channel === "shell.feedback.status") return status as T;
      if (channel === "shell.feedback.diagnostics") {
        const origin = (payload as { originPageId?: FeedbackDiagnostics["origin_page_id"] })?.originPageId ?? "written-chat";
        return { ...sampleDiag, origin_page_id: origin } as T;
      }
      if (channel === "shell.feedback.submit") {
        submittedPayloads.push(payload as FeedbackSubmitRequest);
        return (
          await options.submitResponse ?? {
            ok: true,
            id: "fb-id-1",
            ticket_no: "FB-20261214-AABBCC",
            status: "received",
            attachments_count: 0,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "skipped",
          }
        ) as T;
      }
      if (channel === "shell.feedback.export") {
        exportedPayloads.push(payload as FeedbackSubmitRequest);
        return { canceled: false, filePath: "/exports/feedback.zip" } as T;
      }
      return {} as T;
    },
    openExternal: async (target: string) => {
      openedUrls.push(target);
    },
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async () => prefs,
    onPreferencesChange: () => () => {},
  };
  return { bridge, submittedPayloads, exportedPayloads, openedUrls };
}

function findPublicCheckbox(container: FakeElement): FakeElement {
  const checkboxes = container.findAll(
    (el) => el.tagName === "INPUT" && (el.getAttribute("type") === "checkbox" || el.type === "checkbox"),
  );
  // First checkbox is includeDiagnostics, second is publishPublicIssue.
  assert.ok(checkboxes.length >= 2, `expected at least 2 checkboxes, found ${checkboxes.length}`);
  return checkboxes[1]!;
}

function findTextarea(container: FakeElement): FakeElement {
  const el = container.findAll((node) => node.tagName === "TEXTAREA")[0];
  assert.ok(el, "expected feedback description textarea");
  return el;
}

function findButtonByText(container: FakeElement, pattern: RegExp): FakeElement | undefined {
  return container.findAll((el) => el.tagName === "BUTTON" && pattern.test(el.textContent))[0];
}

async function clickFeedbackButton(container: FakeElement, label: RegExp): Promise<void> {
  const button = findButtonByText(container, label);
  assert.ok(button && !button.disabled, `expected enabled feedback button matching ${label}`);
  await act(async () => { (getReactProps(button)?.onClick as () => void)(); });
}

async function withFeedbackView(
  bridge: UiBridge,
  run: (env: FakeDom & {
    render: (props?: Partial<FeedbackViewTestProps>) => Promise<void>;
  }) => Promise<void>,
  initialDraft: unknown = null,
): Promise<void> {
  const { FeedbackView } = await loadModule();
  const originalLocale = i18n.get();
  i18n.set("zh-CN");
  try {
    await withFakeDom(async env => {
      const root = createRoot(env.container as unknown as Element);
      const draftRef = { current: initialDraft };
      const render = (props?: Partial<FeedbackViewTestProps>) => act(async () => {
        root.render(createElement(UiBridgeProvider, {
          bridge, scrollbars: "native",
          children: createElement(PaperToastProvider, {
            children: createElement(FeedbackView, {
              active: true, lastOriginPageId: "settings", draftRef, prefill: null,
              onConsumePrefill: () => {}, onRecapturePreviousPage: async () => {}, onReturnPreviousPage: () => {},
              ...props,
            }),
          }),
        }));
      });
      try { await run({ ...env, render }); }
      finally { await act(async () => { root.unmount(); }); }
    });
  } finally {
    i18n.set(originalLocale);
  }
}

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGioAAAAASUVORK5CYII=", "base64");

function pngAttachment(name: string) {
  return {
    name,
    mimeType: "image/png" as const,
    dataUrl: "data:image/png;base64," + Buffer.concat([pixel, Buffer.from(name)]).toString("base64"),
  };
}

describe("FeedbackView dual-track privacy notice, public Issue opt-in, and receipt UI", () => {
  it("renders bilingual privacy notice and updates the public scope when diagnostics are toggled", async () => {
    const { FeedbackView, SKY_MESSAGES } = await loadModule();
    for (const key of [
      "sky.feedback.cardShotsSub",
      "sky.feedback.cardPrivacyTitle",
      "sky.feedback.cardPrivacySub",
      "sky.feedback.privacyNotice",
      "sky.feedback.publicIssueToggle",
      "sky.feedback.publicIssueOfflineHint",
      "sky.feedback.openPublicIssueNumBtn",
      "sky.feedback.openPublicIssueBtn",
      "sky.feedback.publicIssueCreatedNote",
      "sky.feedback.publicIssueFailedNote",
      "sky.feedback.publicIssueSkippedNote",
    ]) {
      const entry = SKY_MESSAGES[key];
      assert.ok(entry && typeof entry["zh-CN"] === "string" && entry["zh-CN"].trim(), `missing zh-CN for ${key}`);
      assert.ok(entry && typeof entry.en === "string" && entry.en.trim(), `missing en for ${key}`);
      assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key} English copy must not contain Chinese characters`);
    }
    const shotsSub = SKY_MESSAGES["sky.feedback.cardShotsSub"];
    assert.ok(shotsSub && typeof shotsSub.en === "string" && typeof shotsSub["zh-CN"] === "string");
    assert.doesNotMatch(shotsSub.en, /unredacted originals never leave/i);
    assert.match(shotsSub.en, /private backend.*never in public Issues/i);
    assert.match(shotsSub["zh-CN"], /官方私有后台.*不会进入公开 Issue/);
    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        await withFakeDom(async ({ container }) => {
          const { bridge } = makeFeedbackBridge({ locale });
          const draftRef: { current: unknown } = { current: null };
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                createElement(UiBridgeProvider, {
                  bridge,
                  scrollbars: "native",
                  children: createElement(PaperToastProvider, {
                    children: createElement(FeedbackView, {
                      active: true,
                      lastOriginPageId: "written-chat",
                      draftRef,
                      prefill: null,
                      onConsumePrefill: () => {},
                      onRecapturePreviousPage: async () => {},
                      onReturnPreviousPage: () => {},
                    }),
                  }),
                }),
              );
              await flushMicrotasks();
            });
            const text = container.textContent;
            const checkbox = findPublicCheckbox(container);
            assert.equal(checkbox.checked, true, "public Issue opt-in must default to checked");
            assert.equal(checkbox.disabled, false, "checkbox should be enabled in online mode");
            if (locale === "zh-CN") {
              assert.match(text, /隐私与公开追踪/);
              assert.match(text, /敏感诊断、联系方式与截图仅保留在官方后台用于排查，绝不对外公开/);
              assert.match(text, /hikoohq\/hikoo/);
            } else {
              assert.match(text, /Privacy & Public Tracking/);
              assert.match(text, /kept privately on our official backend/i);
              assert.match(text, /hikoohq\/hikoo/);
              assert.doesNotMatch(text, /[\u4e00-\u9fff]/, "English FeedbackView must have zero Chinese leakage");
            }

            const publicScope = () => {
              const hint = container.findAll((el) => el.classList.contains("hikoo-fb-public-hint"))[0];
              assert.ok(hint, "expected the public Issue scope");
              return hint.textContent;
            };
            const shellEvents = locale === "zh-CN" ? /外壳事件摘要/ : /shell event summary/i;
            const pluginInventory = locale === "zh-CN" ? /插件清单/ : /plugin inventory/i;
            assert.match(publicScope(), shellEvents);
            assert.match(publicScope(), pluginInventory);

            const diagnosticsToggle = container.findAll((el) => el.classList.contains("hikoo-fb-diag-toggle"))[0]
              ?.findAll((el) => el.tagName === "INPUT")[0];
            assert.ok(diagnosticsToggle);
            const toggleDiagnostics = getReactProps(diagnosticsToggle)?.onChange as ((event: { target: { checked: boolean } }) => void) | undefined;
            assert.ok(toggleDiagnostics);
            await act(async () => { toggleDiagnostics({ target: { checked: false } }); });
            assert.doesNotMatch(publicScope(), shellEvents);
            assert.match(publicScope(), pluginInventory);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("submits publishPublicIssue=true when checked, opens safe GitHub Issue link via bridge.openExternal, and resets opt-in", async () => {
    const { FeedbackView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const issueUrl = "https://github.com/hikoohq/hikoo/issues/42";
        const { bridge, submittedPayloads, openedUrls } = makeFeedbackBridge({
          locale: "zh-CN",
          submitResponse: {
            ok: true,
            id: "fb-1",
            ticket_no: "FB-20261214-8F3A2C",
            status: "received",
            attachments_count: 1,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "created",
            publicIssueUrl: issueUrl,
            publicIssueNumber: 42,
          },
        });
        const draftRef: { current: unknown } = { current: null };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(FeedbackView, {
                    active: true,
                    lastOriginPageId: "written-chat",
                    draftRef,
                    prefill: null,
                    onConsumePrefill: () => {},
                    onRecapturePreviousPage: async () => {},
                    onReturnPreviousPage: () => {},
                  }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          const textarea = findTextarea(container);
          const onTextChange = getReactProps(textarea)?.onChange as ((e: { target: { value: string } }) => void) | undefined;
          assert.ok(onTextChange);
          await act(async () => {
            onTextChange({ target: { value: "点击切换主题后列表高度偶尔闪烁，复现稳定。" } });
            await flushMicrotasks();
          });

          const publicCheckbox = findPublicCheckbox(container);
          const onToggle = getReactProps(publicCheckbox)?.onChange as ((e: { target: { checked: boolean } }) => void) | undefined;
          assert.ok(onToggle);
          await act(async () => {
            onToggle({ target: { checked: true } });
            await flushMicrotasks();
          });
          assert.equal(findPublicCheckbox(container).checked, true);

          const submitBtn = findButtonByText(container, /提交反馈/);
          assert.ok(submitBtn, "expected submit button");
          const onSubmit = getReactProps(submitBtn)?.onClick as (() => void) | undefined;
          assert.ok(onSubmit);
          await act(async () => {
            onSubmit();
            await flushMicrotasks();
          });

          assert.equal(submittedPayloads.length, 1);
          assert.equal(submittedPayloads[0]?.publishPublicIssue, true);
          assert.equal(findPublicCheckbox(container).checked, true, "checkbox must reset to true after submit");
          assert.match(container.textContent, /FB-20261214-8F3A2C/);
          assert.match(container.textContent, /hikoohq\/hikoo#42/);

          // Must use bridge.openExternal button, never a raw <a target="_blank">.
          assert.equal(
            container.findAll((el) => el.tagName === "A" && el.getAttribute("target") === "_blank").length,
            0,
          );
          const openBtn = findButtonByText(container, /查看公开 Issue #42 ↗/);
          assert.ok(openBtn, "expected clickable public Issue button");
          const onOpen = getReactProps(openBtn)?.onClick as (() => void) | undefined;
          assert.ok(onOpen);
          await act(async () => {
            onOpen();
            await flushMicrotasks();
          });
          assert.deepEqual(openedUrls, [issueUrl]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("derives the public Issue owner/repo badge from the validated publicIssueUrl rather than hardcoding repo", async () => {
    const { FeedbackView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const customUrl = "https://github.com/custom-org/custom-repo/issues/77";
        const { bridge, openedUrls } = makeFeedbackBridge({
          locale: "zh-CN",
          submitResponse: {
            ok: true,
            id: "fb-custom-repo",
            ticket_no: "FB-20261214-CUST77",
            status: "received",
            attachments_count: 0,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "created",
            publicIssueUrl: customUrl,
            publicIssueNumber: 77,
          },
        });
        const draftRef: { current: unknown } = { current: null };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(FeedbackView, {
                    active: true,
                    lastOriginPageId: "written-chat",
                    draftRef,
                    prefill: null,
                    onConsumePrefill: () => {},
                    onRecapturePreviousPage: async () => {},
                    onReturnPreviousPage: () => {},
                  }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          const onTextChange = getReactProps(findTextarea(container))?.onChange as (e: { target: { value: string } }) => void;
          const onToggle = getReactProps(findPublicCheckbox(container))?.onChange as (e: { target: { checked: boolean } }) => void;
          await act(async () => {
            onTextChange({ target: { value: "测试自定义公开 Issue 仓库徽章从 URL 派生展示。" } });
            onToggle({ target: { checked: true } });
            await flushMicrotasks();
          });
          const submitBtn = findButtonByText(container, /提交反馈/);
          assert.ok(submitBtn);
          await act(async () => {
            (getReactProps(submitBtn)?.onClick as () => void)();
            await flushMicrotasks();
          });

          assert.match(container.textContent, /custom-org\/custom-repo#77/);
          assert.doesNotMatch(container.textContent, /hikoohq\/hikoo#77/);
          const openBtn = findButtonByText(container, /查看公开 Issue #77 ↗/);
          assert.ok(openBtn);
          await act(async () => {
            (getReactProps(openBtn)?.onClick as () => void)();
            await flushMicrotasks();
          });
          assert.deepEqual(openedUrls, [customUrl]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("shows honest degradation notices for failed/skipped public Issue sync and blocks non-GitHub URLs", async () => {
    const { FeedbackView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      const cases: Array<{
        name: string;
        response: FeedbackSubmitResult;
        expectedPattern: RegExp;
      }> = [
        {
          name: "failed public issue sync",
          response: {
            ok: true,
            id: "fb-fail",
            ticket_no: "FB-20261214-FAIL01",
            status: "received",
            attachments_count: 0,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "failed",
          },
          expectedPattern: /内部工单已保存；同步至 hikoohq\/hikoo 公开 Issue 暂时失败/,
        },
        {
          name: "skipped public issue sync",
          response: {
            ok: true,
            id: "fb-skip",
            ticket_no: "FB-20261214-SKIP01",
            status: "received",
            attachments_count: 0,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "skipped",
          },
          expectedPattern: /内部工单已保存；当前服务端未启用公开 Issue 同步/,
        },
        {
          name: "malicious publicIssueUrl blocked by UI whitelist",
          response: {
            ok: true,
            id: "fb-evil",
            ticket_no: "FB-20261214-EVIL01",
            status: "received",
            attachments_count: 0,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "created",
            publicIssueUrl: "https://github.com.evil.example/hikoohq/hikoo/issues/99",
            publicIssueNumber: 99,
          },
          expectedPattern: /内部工单已保存；同步至 hikoohq\/hikoo 公开 Issue 暂时失败/,
        },
      ];

      for (const tc of cases) {
        await withFakeDom(async ({ container }) => {
          const { bridge, openedUrls } = makeFeedbackBridge({ locale: "zh-CN", submitResponse: tc.response });
          const draftRef: { current: unknown } = { current: null };
          const root = createRoot(container as unknown as Element);
          try {
            await act(async () => {
              root.render(
                createElement(UiBridgeProvider, {
                  bridge,
                  scrollbars: "native",
                  children: createElement(PaperToastProvider, {
                    children: createElement(FeedbackView, {
                      active: true,
                      lastOriginPageId: "written-chat",
                      draftRef,
                      prefill: null,
                      onConsumePrefill: () => {},
                      onRecapturePreviousPage: async () => {},
                      onReturnPreviousPage: () => {},
                    }),
                  }),
                }),
              );
              await flushMicrotasks();
            });

            const onTextChange = getReactProps(findTextarea(container))?.onChange as (e: { target: { value: string } }) => void;
            const onToggle = getReactProps(findPublicCheckbox(container))?.onChange as (e: { target: { checked: boolean } }) => void;
            await act(async () => {
              onTextChange({ target: { value: "测试双轨反馈降级路径与外链安全白名单校验。" } });
              onToggle({ target: { checked: true } });
              await flushMicrotasks();
            });

            const submitBtn = findButtonByText(container, /提交反馈/);
            assert.ok(submitBtn);
            await act(async () => {
              (getReactProps(submitBtn)?.onClick as () => void)();
              await flushMicrotasks();
            });

            assert.match(container.textContent, tc.expectedPattern, `failed case: ${tc.name}`);
            assert.equal(findButtonByText(container, /查看公开 Issue/), undefined, `must not render unsafe button in case: ${tc.name}`);
            assert.deepEqual(openedUrls, []);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("submits publishPublicIssue=false when unchecked and omits degraded warnings", async () => {
    const { FeedbackView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, submittedPayloads } = makeFeedbackBridge({
          locale: "zh-CN",
          submitResponse: {
            ok: true,
            id: "fb-private",
            ticket_no: "FB-20261214-PRIV01",
            status: "received",
            attachments_count: 0,
            created_at: "2026-12-14T12:00:00Z",
            publicIssueStatus: "skipped",
          },
        });
        const draftRef: { current: unknown } = { current: null };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(FeedbackView, {
                    active: true,
                    lastOriginPageId: "written-chat",
                    draftRef,
                    prefill: null,
                    onConsumePrefill: () => {},
                    onRecapturePreviousPage: async () => {},
                    onReturnPreviousPage: () => {},
                  }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          const onTextChange = getReactProps(findTextarea(container))?.onChange as (e: { target: { value: string } }) => void;
          const onToggle = getReactProps(findPublicCheckbox(container))?.onChange as (e: { target: { checked: boolean } }) => void;
          assert.equal(findPublicCheckbox(container).checked, true);
          await act(async () => {
            onTextChange({ target: { value: "取消勾选公开 Issue 同步，仅提交内部私有反馈单。" } });
            onToggle({ target: { checked: false } });
            await flushMicrotasks();
          });
          const submitBtn = findButtonByText(container, /提交反馈/);
          assert.ok(submitBtn);
          await act(async () => {
            (getReactProps(submitBtn)?.onClick as () => void)();
            await flushMicrotasks();
          });

          assert.equal(submittedPayloads.length, 1);
          assert.equal(submittedPayloads[0]?.publishPublicIssue, false);
          assert.match(container.textContent, /FB-20261214-PRIV01/);
          assert.doesNotMatch(container.textContent, /公开 Issue 暂时失败|未启用公开 Issue 同步/);
          assert.equal(findButtonByText(container, /查看公开 Issue/), undefined);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("disables the public Issue checkbox in offline mode", async () => {
    const { FeedbackView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeFeedbackBridge({
          locale: "zh-CN",
          status: { configured: false, mode: "offline-only" },
        });
        const draftRef: { current: unknown } = { current: null };
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(FeedbackView, {
                    active: true,
                    lastOriginPageId: "written-chat",
                    draftRef,
                    prefill: null,
                    onConsumePrefill: () => {},
                    onRecapturePreviousPage: async () => {},
                    onReturnPreviousPage: () => {},
                  }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          const checkbox = findPublicCheckbox(container);
          assert.equal(checkbox.disabled, true, "checkbox must be disabled in offline mode");
          assert.equal(checkbox.checked, false);
          assert.match(container.textContent, /仅在在线提交模式下可同步公开 Issue/);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  for (const [label, redacted, expected, excluded] of [
    ["an original screenshot", false, /未打码原图.*外部分享前请确认不含敏感信息/, /已打码截图/],
    ["a redacted screenshot", true, /已打码截图/, /未打码原图|外部分享前/],
    ["no screenshot", null, /包含 feedback\.json.*保存路径/, /截图|原图/],
  ] as const) {
    it(`describes what the exported ZIP contains with ${label}`, async () => {
      const { bridge, exportedPayloads } = makeFeedbackBridge({});
      const input = pngAttachment("feedback.png");
      const attachments = redacted === null ? [] : [
        { ...input, id: "test-shot", width: 1, height: 1, byteSize: pixel.length, redacted },
      ];
      await withFeedbackView(bridge, async ({ container, render }) => {
        await render();
        await clickFeedbackButton(container, /^导出本地反馈包/);
        assert.deepEqual(exportedPayloads.map(payload => payload.attachments), [redacted === null ? [] : [input]]);
        const exportedNotice = container.findAll(el => el.classList.contains("hikoo-fb-notice-line"))
          .find(el => el.textContent.includes("/exports/feedback.zip"));
        assert.ok(exportedNotice, "expected the download success notice");
        assert.match(exportedNotice.textContent, expected);
        assert.doesNotMatch(exportedNotice.textContent, excluded);
      }, { description: "希望用本地反馈包保存这段反馈。", includeDiagnostics: false, attachments });
    });
  }

  it("reports a zero-image capture failure in the current language with actions available on the full page", async () => {
    const { bridge } = makeFeedbackBridge({});
    await withFeedbackView(bridge, async ({ container, document, render }) => {
      Object.assign(document, { querySelectorAll: () => [] });
      await render({ prefill: { seq: 1, payload: {
        originPageId: "settings",
        capture: {
          capturedAt: "2026-12-14T12:00:00Z", originPageId: "settings", viewport: { width: 1, height: 1 },
          shell: null, embedded: null, degraded: true,
        },
      } } });
      const emptyShots = container.findAll(el => el.classList.contains("hikoo-fb-shots-empty"))[0];
      assert.ok(emptyShots);
      assert.match(emptyShots.textContent, /截取上一页.*添加本地图片/);
      assert.doesNotMatch(emptyShots.textContent, /右下角/);
      assert.match(container.textContent, /自动截图未捕获到画面.*自动截图超时/);
      assert.doesNotMatch(container.textContent, /截图已降级保留/);
      await act(async () => { i18n.set("en"); });
      assert.match(container.textContent, /Automatic screenshot unavailable.*Automatic capture timed out/i);
      assert.doesNotMatch(container.textContent, /Screenshot captured with fallback|自动截图未捕获到画面|自动截图超时/i);
    });
  });

  it("keeps the degraded-capture notice consistent after the last partial screenshot is removed", async () => {
    const { bridge } = makeFeedbackBridge({});
    const { SKY_MESSAGES } = await loadModule();
    const partialWarning = SKY_MESSAGES["sky.feedback.captureDegradedPartial"]["zh-CN"];
    assert.ok(typeof partialWarning === "string");
    await withFeedbackView(bridge, async ({ container, render }) => {
      await render();
      const warnings = () => container.findAll(el =>
        el.getAttribute("role") === "status" && el.getAttribute("data-tone") === "warn",
      ).map(el => el.textContent).join("\n");
      assert.match(warnings(), /截图已降级保留/);
      await clickFeedbackButton(container, /^移除$/);
      assert.match(container.textContent, /尚未附带截图/);
      assert.doesNotMatch(warnings(), /截图已降级保留|已自动保留其余已捕获画面/);
    }, {
      category: "bug", originPageId: "settings",
      description: "截图只抓到了设置页面的一部分。", includeDiagnostics: false,
      attachments: [{ ...pngAttachment("partial.png"), id: "partial", width: 1, height: 1, byteSize: pixel.length }],
      captureWarn: partialWarning,
    });
  });

  it("resets the public GitHub Issue checkbox to checked when clicking new-feedback reset", async () => {
    const { bridge } = makeFeedbackBridge({
      locale: "zh-CN",
      submitResponse: {
        ok: true,
        id: "fb-reset",
        ticket_no: "FB-20261217-RESET1",
        status: "received",
        attachments_count: 0,
        created_at: "2026-12-17T03:00:00Z",
      },
    });
    await withFeedbackView(bridge, async ({ container, render }) => {
      await render();
      const textarea = findTextarea(container);
      const onTextChange = getReactProps(textarea)?.onChange as (e: { target: { value: string } }) => void;
      const publicCheckbox = findPublicCheckbox(container);
      assert.equal(publicCheckbox.checked, true, "public Issue opt-in defaults to checked");

      // Uncheck before submitting, submit, then click "继续提交新反馈" reset button.
      const onToggle = getReactProps(publicCheckbox)?.onChange as (e: { target: { checked: boolean } }) => void;
      await act(async () => {
        onTextChange({ target: { value: "提交一次后再点击重置表单按钮，验证公开 Issue 勾选状态。" } });
        onToggle({ target: { checked: false } });
        await flushMicrotasks();
      });
      assert.equal(findPublicCheckbox(container).checked, false);

      await clickFeedbackButton(container, /^提交反馈$/);
      assert.equal(findPublicCheckbox(container).checked, true, "post-submit reset restores checked=true");

      // Uncheck again while receipt is visible, then click "继续提交新反馈" (handleResetForm).
      const toggleAgain = getReactProps(findPublicCheckbox(container))?.onChange as (e: { target: { checked: boolean } }) => void;
      await act(async () => {
        toggleAgain({ target: { checked: false } });
        await flushMicrotasks();
      });
      assert.equal(findPublicCheckbox(container).checked, false);

      await clickFeedbackButton(container, /^继续提交新反馈$/);
      assert.equal(
        findPublicCheckbox(container).checked,
        true,
        "handleResetForm must reset publishPublicIssue to true",
      );
    });
  });

  it("#38/#39/#45: validates codepoint counting, filename deduplication, no UTF-16 maxLength, and dirty cross-page prefill choice", async () => {
    const { countFeedbackCodepoints, deduplicateAttachmentName } = await loadModule();
    assert.equal(countFeedbackCodepoints("😀😀😀"), 3, "surrogate pairs count as 1 codepoint each");
    assert.equal(deduplicateAttachmentName("screenshot.webp", new Set(["screenshot.webp"])), "screenshot-2.webp");
    assert.equal(
      deduplicateAttachmentName("screenshot.webp", new Set(["screenshot.webp", "screenshot-2.webp"])),
      "screenshot-3.webp",
    );

    const { bridge } = makeFeedbackBridge({ locale: "zh-CN" });
    await withFeedbackView(bridge, async ({ container, render }) => {
      await render();
      const textarea = findTextarea(container);
      assert.equal(textarea.getAttribute("maxLength"), null, "#45: description textarea must not impose UTF-16 maxLength");
      assert.equal(textarea.getAttribute("maxlength"), null);
      const contactInput = container.findAll(
        (el) =>
          el.tagName === "INPUT" &&
          (el.getAttribute("type") === "text" || (el as unknown as { type?: string }).type === "text"),
      )[0];
      assert.ok(contactInput);
      assert.equal(contactInput.getAttribute("maxLength"), null, "#45: contact input must not impose UTF-16 maxLength");

      // #45: 129 emoji codepoints show live error and preserve full input
      const onContactChange = getReactProps(contactInput)?.onChange as (e: { target: { value: string } }) => void;
      await act(async () => {
        onContactChange({ target: { value: "😀".repeat(129) } });
        await flushMicrotasks();
      });
      assert.match(container.textContent, /129 \/ 128/);

      // #39: cross-page prefill when draft is dirty shows start-new / merge / ignore choice instead of overwriting
      await render({
        prefill: {
          seq: 9,
          mode: "cross-page",
          payload: {
            originPageId: "market",
            capture: {
              capturedAt: "2026-12-21T00:00:00Z",
              originPageId: "market",
              viewport: { width: 1, height: 1 },
              shell: null,
              embedded: null,
              degraded: false,
            },
          },
        },
      });
      assert.match(container.textContent, /当前有未提交的反馈草稿/);
      assert.ok(container.findAll((el) => el.getAttribute("data-action") === "feedback-prefill-start-new")[0]);
      assert.ok(container.findAll((el) => el.getAttribute("data-action") === "feedback-prefill-merge")[0]);
      assert.ok(container.findAll((el) => el.getAttribute("data-action") === "feedback-prefill-ignore")[0]);

      // Ignoring preserves original draft text
      await clickFeedbackButton(container, /^忽略本次截图$/);
      assert.equal(findTextarea(container).value, "已有未提交草稿内容超过十个字");
      assert.doesNotMatch(container.textContent, /当前有未提交的反馈草稿/);
    }, {
      description: "已有未提交草稿内容超过十个字",
      originPageId: "settings",
      includeDiagnostics: false,
    });
  });

  it("#38/#39: real screenshot merge updates unredacted notice & idempotency key, guards 4-shot limit, and drops stale async captures across draft epochs", async () => {
    const g = globalThis as Record<string, unknown>;
    const hadImage = "Image" in g;
    const prevImage = g.Image;
    const pendingImages = new Map<string, Array<() => void>>();

    class MockImage {
      naturalWidth = 10;
      naturalHeight = 10;
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) {
        const waiters = pendingImages.get(url);
        if (waiters) {
          waiters.push(() => this.onload?.());
          return;
        }
        queueMicrotask(() => this.onload?.());
      }
    }

    const patchCanvas = (doc: FakeDom["document"]) => {
      const origCreate = doc.createElement.bind(doc);
      doc.createElement = ((tag: string) => {
        if (tag.toLowerCase() === "canvas") {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage() {}, fillRect() {} }),
            toDataURL: () => `data:image/png;base64,${pixel.toString("base64")}`,
          } as unknown as FakeElement;
        }
        return origCreate(tag);
      }) as typeof doc.createElement;
    };

    const makeCapture = (originPageId: FeedbackDiagnostics["origin_page_id"], marker: string) => ({
      capturedAt: "2026-12-21T01:00:00Z",
      originPageId,
      viewport: { width: 10, height: 10 },
      shell: { dataUrl: `data:image/png;base64,${marker}`, width: 10, height: 10 },
      embedded: null,
      degraded: false,
    });

    const installMockImage = () => {
      g.Image = MockImage;
    };

    try {
      // 1) Merge real unredacted screenshot onto an existing redacted draft + in-flight submit protection
      let resolveSubmit!: (val: FeedbackSubmitResult) => void;
      const submitDeferred = new Promise<FeedbackSubmitResult>((r) => { resolveSubmit = r; });
      const { bridge, submittedPayloads } = makeFeedbackBridge({
        locale: "zh-CN",
        submitResponse: submitDeferred,
      });

      await withFeedbackView(bridge, async ({ container, document, render }) => {
        installMockImage();
        patchCanvas(document);
        await render();

        // Start a submit before merging so draftVersionRef captures pre-merge version
        await clickFeedbackButton(container, /^提交反馈$/);
        assert.equal(submittedPayloads.length, 1);
        const keyBeforeMerge = submittedPayloads[0]!.idempotencyKey;

        // Cross-page capture arrives while submit is in flight
        await render({
          prefill: {
            seq: 21,
            mode: "cross-page",
            payload: { originPageId: "market", capture: makeCapture("market", "MERGE_SHOT") },
          },
        });
        await act(async () => { await flushMicrotasks(8); });

        await clickFeedbackButton(container, /^合并并追加截图$/);
        await act(async () => { await flushMicrotasks(6); });

        // Must have 2 shots (original redacted + new unredacted) and show unredacted append warning
        const cards = container.findAll((el) => el.className.includes("hikoo-fb-shot-card"));
        assert.equal(cards.length, 2, "merge must append new screenshot after existing redacted screenshot");
        assert.match(cards[0]!.textContent, /已打码/);
        assert.doesNotMatch(cards[1]!.textContent, /已打码/);
        assert.match(container.textContent, /新追加的截图尚未打码/);

        // Resolving the earlier in-flight submit must NOT wipe the merged screenshot (draftVersion advanced)
        await act(async () => {
          resolveSubmit({
            ok: true,
            id: "fb-merge-1",
            ticket_no: "FB-MERGE-001",
            status: "received",
            attachments_count: 1,
            created_at: "2026-12-21T01:00:00Z",
          });
          await flushMicrotasks(8);
        });
        assert.equal(
          container.findAll((el) => el.className.includes("hikoo-fb-shot-card")).length,
          2,
          "earlier submit receipt must not clear screenshot merged after submit started",
        );

        // Next submit must use a fresh idempotencyKey
        await clickFeedbackButton(container, /^提交反馈$/);
        assert.equal(submittedPayloads.length, 2);
        assert.notEqual(submittedPayloads[1]!.idempotencyKey, keyBeforeMerge, "merge must advance idempotency key");
      }, {
        description: "已有已打码截图和描述内容的草稿",
        originPageId: "settings",
        includeDiagnostics: false,
        attachments: [
          { ...pngAttachment("redacted-1.png"), id: "r1", width: 10, height: 10, byteSize: pixel.length, redacted: true },
        ],
      });

      // 2) Full 4-shot guard: merge button is disabled instead of silently dropping the 5th capture
      const { bridge: fullBridge } = makeFeedbackBridge({ locale: "zh-CN" });
      await withFeedbackView(fullBridge, async ({ container, document, render }) => {
        installMockImage();
        patchCanvas(document);
        await render();
        await render({
          prefill: {
            seq: 31,
            mode: "cross-page",
            payload: { originPageId: "market", capture: makeCapture("market", "FIFTH_SHOT") },
          },
        });
        await act(async () => { await flushMicrotasks(8); });
        const mergeBtn = container.findAll((el) => el.getAttribute("data-action") === "feedback-prefill-merge")[0];
        assert.ok(mergeBtn);
        assert.equal(mergeBtn.disabled, true, "merge button must be disabled when draft already has 4 screenshots");
        assert.match(container.textContent, /当前有未提交的反馈草稿/);
      }, {
        description: "四张截图已满的未提交反馈草稿",
        originPageId: "settings",
        includeDiagnostics: false,
        attachments: [1, 2, 3, 4].map((n) => ({
          ...pngAttachment(`shot-${n}.png`),
          id: `s-${n}`,
          width: 10,
          height: 10,
          byteSize: pixel.length,
        })),
      });

      // 3) Out-of-order async capture across draft epochs: slow Page A capture must not contaminate fresh Page B draft
      const { bridge: epochBridge } = makeFeedbackBridge({ locale: "zh-CN" });
      const slowUrl = "data:image/png;base64,SLOW_PAGE_A";
      const slowWaiters: Array<() => void> = [];
      pendingImages.set(slowUrl, slowWaiters);
      await withFeedbackView(epochBridge, async ({ container, document, render }) => {
        installMockImage();
        patchCanvas(document);
        await render({
          prefill: {
            seq: 41,
            mode: "cross-page",
            payload: { originPageId: "settings", capture: makeCapture("settings", "SLOW_PAGE_A") },
          },
        });
        await act(async () => { await flushMicrotasks(4); });
        assert.equal(slowWaiters.length, 1, "expected slow Page A image load pending");

        // Start a fresh capture from Page B while Page A decode is still pending
        await render({
          prefill: {
            seq: 42,
            mode: "cross-page",
            payload: { originPageId: "market", capture: makeCapture("market", "FAST_PAGE_B") },
          },
        });
        await act(async () => { await flushMicrotasks(8); });
        assert.equal(container.findAll((el) => el.className.includes("hikoo-fb-shot-card")).length, 1);

        // Now resolve the late Page A capture -> draftEpochRef must discard it
        await act(async () => {
          for (const wake of slowWaiters) wake();
          await flushMicrotasks(8);
        });
        assert.equal(
          container.findAll((el) => el.className.includes("hikoo-fb-shot-card")).length,
          1,
          "late async capture from prior draft epoch must never contaminate the new draft",
        );
      });
    } finally {
      pendingImages.clear();
      if (hadImage) g.Image = prevImage;
      else delete g.Image;
    }
  });

  it("C2: ignores auto-retained contact in dirty draft check, resets publishPublicIssue on start-new, and dismisses shot toast on clear", async () => {
    const { bridge } = makeFeedbackBridge({ locale: "zh-CN" });
    await withFeedbackView(bridge, async ({ container, render }) => {
      await render();
      const contactInput = container.findAll(
        (el) => el.tagName === "INPUT" && (el.getAttribute("type") === "text" || el.type === "text"),
      )[0]!;
      await act(async () => {
        (getReactProps(findTextarea(container))?.onChange as (e: { target: { value: string } }) => void)({
          target: { value: "这是一条包含联系方式的正式反馈描述内容。" },
        });
        (getReactProps(contactInput)?.onChange as (e: { target: { value: string } }) => void)({
          target: { value: "dev@example.com" },
        });
        await flushMicrotasks();
      });
      await clickFeedbackButton(container, /^提交反馈$/);
      await act(async () => { await flushMicrotasks(); });

      // Leave and re-enter Feedback (clears submittedSuccessRef), then leave again with only remembered contact.
      await render({ active: false });
      await render({ active: true });
      await render({ active: false });

      // Cross-page quick feedback with only auto-retained contact must NOT trigger dirty-draft warning.
      await render({
        active: true,
        prefill: {
          seq: 51,
          mode: "cross-page",
          payload: {
            originPageId: "market",
            capture: {
              capturedAt: "2026-12-22T00:00:00Z",
              originPageId: "market",
              viewport: { width: 1, height: 1 },
              shell: null,
              embedded: null,
              degraded: false,
            },
          },
        },
      });
      await act(async () => { await flushMicrotasks(); });
      assert.doesNotMatch(container.textContent, /当前有未提交的反馈草稿/);

      // Editing contact to a new unsaved value + unchecking public Issue + triggering start-new must guard and reset public Issue.
      await act(async () => {
        (getReactProps(contactInput)?.onChange as (e: { target: { value: string } }) => void)({
          target: { value: "changed@example.com" },
        });
        (getReactProps(findPublicCheckbox(container))?.onChange as (e: { target: { checked: boolean } }) => void)({
          target: { checked: false },
        });
        await flushMicrotasks();
      });
      assert.equal(findPublicCheckbox(container).checked, false);

      await render({
        active: true,
        prefill: {
          seq: 52,
          mode: "cross-page",
          payload: {
            originPageId: "settings",
            capture: {
              capturedAt: "2026-12-22T00:01:00Z",
              originPageId: "settings",
              viewport: { width: 1, height: 1 },
              shell: null,
              embedded: null,
              degraded: false,
            },
          },
        },
      });
      await act(async () => { await flushMicrotasks(); });
      assert.match(container.textContent, /当前有未提交的反馈草稿/);
      await clickFeedbackButton(container, /^另起新反馈$/);
      await act(async () => { await flushMicrotasks(); });
      assert.equal(findPublicCheckbox(container).checked, true, "start-new must reset publishPublicIssue to true");
    });

    // setShotNotice("") must dismiss an active shot-notice toast when submitting or resetting.
    const { bridge: toastBridge } = makeFeedbackBridge({ locale: "zh-CN" });
    const origInvoke = toastBridge.invoke;
    toastBridge.invoke = async <T,>(channel: string, payload?: Record<string, unknown>) => {
      if (channel === "shell.feedback.pickImages") {
        return { images: [], skipped: ["oversized.png 超过 5 MB 上限"] } as T;
      }
      return origInvoke<T>(channel, payload);
    };
    await withFeedbackView(toastBridge, async ({ container, document, render }) => {
      await render();
      await clickFeedbackButton(container, /添加本地图片/);
      await act(async () => { await flushMicrotasks(); });
      assert.match(document.body.textContent, /oversized\.png 超过 5 MB 上限/, "expected shot-notice toast");

      // Submit valid feedback -> calls setShotNotice("") -> must dismiss feedback-shot-notice toast
      await act(async () => {
        (getReactProps(findTextarea(container))?.onChange as (e: { target: { value: string } }) => void)({
          target: { value: "提交成功后应自动关闭之前的截图告警提示。" },
        });
        await flushMicrotasks();
      });
      await clickFeedbackButton(container, /^提交反馈$/);
      await act(async () => {
        await flushMicrotasks();
        await new Promise((r) => setTimeout(r, 180));
        await flushMicrotasks();
      });
      assert.doesNotMatch(
        document.body.textContent,
        /oversized\.png 超过 5 MB 上限/,
        "setShotNotice('') must dismiss the active feedback-shot-notice toast",
      );
    });
  });
});
