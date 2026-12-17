import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
import type { QuickFeedbackHandoffEnvelope } from "./quick-feedback-contract.js";
import { flushMicrotasks, getReactProps, loadFeedbackUi, withFakeDom, type FakeDom, type FakeElement } from "./test/feedback-ui-fixture.js";

interface FeedbackViewTestProps {
  active: boolean;
  lastOriginPageId: FeedbackDiagnostics["origin_page_id"];
  draftRef: { current: unknown };
  prefill: { seq: number; payload: FeedbackPrefillPayload } | null;
  handoff?: QuickFeedbackHandoffEnvelope | null;
  onConsumeHandoff?: (seq: number) => void;
  onConsumePrefill: (seq: number) => void;
  onRecapturePreviousPage: () => Promise<void>;
  onReturnPreviousPage: () => void;
}

interface LoadedFeedbackViewModule {
  FeedbackView: ComponentType<FeedbackViewTestProps>;
  SKY_MESSAGES: MessageBundle;
  registerSkyI18n: () => void;
}

let loadedPromise: Promise<LoadedFeedbackViewModule> | undefined;

function loadModule(): Promise<LoadedFeedbackViewModule> {
  return loadedPromise ??= loadFeedbackUi('export { FeedbackView } from "./FeedbackView.tsx";');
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
  it("renders honest bilingual privacy notice and opt-in copy with zero Chinese leakage in English", async () => {
    const { FeedbackView, SKY_MESSAGES } = await loadModule();
    for (const key of [
      "sky.feedback.cardShotsSub",
      "sky.feedback.cardPrivacyTitle",
      "sky.feedback.cardPrivacySub",
      "sky.feedback.privacyNotice",
      "sky.feedback.publicIssueToggle",
      "sky.feedback.publicIssueHint",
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
    const pubHint = SKY_MESSAGES["sky.feedback.publicIssueHint"];
    assert.ok(pubHint && typeof pubHint.en === "string" && typeof pubHint["zh-CN"] === "string");
    assert.match(pubHint.en, /sanitized shell event summary.*plugin inventory/i);
    assert.match(pubHint["zh-CN"], /脱敏外壳事件摘要.*插件清单/);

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

  it("stacks the full feedback page actions in a narrow feedback container", async () => {
    const css = (await readFile(new URL("../desktop/ui-src/feedback.css", import.meta.url), "utf8"))
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const narrow = css.match(/@container\s+hikoo-fb\s*\(\s*max-width\s*:\s*480px\s*\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1];
    assert.ok(narrow);
    assert.match(narrow, /\.hikoo-fb-footer-actions[^{]*\{[^}]*\bwidth\s*:\s*100%/);
  });

  it("consumes handoff once, merges an existing draft, and deduplicates screenshots with a visible limit notice", async () => {
    const { FeedbackView } = await loadModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container, document }) => {
        const { bridge, submittedPayloads } = makeFeedbackBridge({});
        const oldShots = ["old1.png", "old2.png", "old3.png"].map((name) => ({
          ...pngAttachment(name), id: name, width: 1, height: 1, byteSize: pixel.length,
        }));
        const newShots = ["quick1.png", "quick2.png"].map(pngAttachment);
        const oldDescription = "完整反馈页有还没提交的记录。";
        const newDescription = "快速浮窗记录了设置页打开时的卡顿。";
        const captureWarn = "原截图采集失败";
        const draftRef = { current: {
          category: "bug", originPageId: "written-chat", description: oldDescription,
          attachments: oldShots, includeDiagnostics: false, captureWarn,
        } };
        const handoff: QuickFeedbackHandoffEnvelope = {
          seq: 7,
          draft: {
            category: "performance", originPageId: "settings", lastOriginPageId: "settings",
            description: newDescription, publishPublicIssue: true,
            attachments: [newShots[0], newShots[0], pngAttachment("old2.png"), newShots[1]],
            screenshotRemoved: false,
          },
        };
        const expectedDescription = newDescription + "\n\n---\n" + oldDescription;
        const expectedImages = [...newShots, ...oldShots.slice(0, 2)].map(shot => shot.dataUrl);
        const consumed: number[] = [];
        const root = createRoot(container as unknown as Element);
        const render = (next?: QuickFeedbackHandoffEnvelope) => act(async () => {
          root.render(createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: createElement(PaperToastProvider, {
              children: createElement(FeedbackView, {
                active: true, lastOriginPageId: "settings", draftRef, prefill: null, handoff: next,
                onConsumePrefill: () => {}, onConsumeHandoff: seq => consumed.push(seq),
                onRecapturePreviousPage: async () => {}, onReturnPreviousPage: () => {},
              }),
            }),
          }));
        });
        try {
          await render();
          assert.match(container.textContent, /原截图采集失败/);
          await render(handoff);
          assert.doesNotMatch(container.textContent, /原截图采集失败/);
          assert.equal(findTextarea(container).value, expectedDescription);
          assert.equal(findPublicCheckbox(container).checked, true);
          assert.ok(document.body.findAll(el => el.getAttribute("role") === "status" && el.getAttribute("data-tone") === "info")
            .some(el => /已保留原有草稿并合并浮窗内容/.test(el.textContent)));
          const imageUrls = container.findAll(el => el.tagName === "IMG" && el.classList.contains("hikoo-fb-shot-thumb"))
            .map(el => el.getAttribute("src"));
          assert.deepEqual(imageUrls, expectedImages);
          assert.ok(
            document.body.findAll(el => el.getAttribute("role") === "status" && el.getAttribute("data-tone") === "warn")
              .some(el => /最多只能附带 4 张截图/.test(el.textContent)),
            "expected screenshot limit warning via toast",
          );
          assert.equal(container.findAll(el => el.classList.contains("hikoo-fb-inline-notice")).length, 0);

          await render({ ...handoff, draft: { ...handoff.draft, description: "重复投递不应覆盖正文" } });
          assert.deepEqual(consumed, [7]);
          assert.equal(findTextarea(container).value, expectedDescription);
          await render({
            seq: 8,
            draft: { ...handoff.draft, description: " ", attachments: [], screenshotRemoved: true, captureWarn },
          });
          assert.deepEqual(consumed, [7, 8]);
          assert.equal(findTextarea(container).value, expectedDescription);
          assert.doesNotMatch(container.textContent, /原截图采集失败/);

          const submit = findButtonByText(container, /提交反馈/);
          assert.ok(submit);
          await act(async () => { (getReactProps(submit)?.onClick as () => void)(); });
          assert.equal(submittedPayloads.length, 1);
          const [submitted] = submittedPayloads;
          assert.equal(submitted.description, expectedDescription);
          assert.equal(submitted.category, "performance");
          assert.equal(submitted.originPageId, "settings");
          assert.equal(submitted.publishPublicIssue, true);
          assert.deepEqual(submitted.attachments.map(shot => shot.dataUrl), expectedImages);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("submits a handoff before image decoding and keeps the next handoff intact through the old receipt and decode", async () => {
    let acknowledge!: (result: FeedbackSubmitResult) => void;
    const submitResponse = new Promise<FeedbackSubmitResult>(resolve => { acknowledge = resolve; });
    const { bridge, submittedPayloads, exportedPayloads } = makeFeedbackBridge({ submitResponse });
    const shotA = pngAttachment("first.png");
    const shotB = pngAttachment("second.png");
    const handoffA: QuickFeedbackHandoffEnvelope = {
      seq: 1,
      draft: {
        category: "bug", originPageId: "written-chat", lastOriginPageId: "written-chat",
        description: "聊天页提交后没有更新消息列表。", publishPublicIssue: false,
        attachments: [shotA], screenshotRemoved: false,
      },
    };
    const handoffB: QuickFeedbackHandoffEnvelope = {
      seq: 2,
      draft: {
        ...handoffA.draft, category: "ux", originPageId: "settings", lastOriginPageId: "settings",
        description: "设置页面里的按钮位置很难发现。", attachments: [shotB],
      },
    };

    await withFeedbackView(bridge, async ({ container, render }) => {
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
      const thumbnails = () => container.findAll(el => el.classList.contains("hikoo-fb-shot-thumb"))
        .map(el => el.getAttribute("src"));

      await render({ handoff: handoffA });
      assert.equal(pendingLoads.length, 1);
      await clickFeedbackButton(container, /^提交反馈$/);
      assert.deepEqual(submittedPayloads.map(({ attachments }) => attachments), [[shotA]]);

      await render({ handoff: handoffB });
      assert.equal(pendingLoads.length, 2);
      assert.equal(findTextarea(container).value, handoffB.draft.description);
      await act(async () => {
        acknowledge({
          ok: true, id: "first", ticket_no: "FB-TEST-A", status: "received",
          attachments_count: 1, created_at: "2026-12-14T12:00:00Z",
        });
      });
      assert.match(container.textContent, /FB-TEST-A/);
      assert.equal(findTextarea(container).value, handoffB.draft.description);
      assert.deepEqual(thumbnails(), [shotB.dataUrl]);

      await clickFeedbackButton(container, /^导出本地反馈包/);
      assert.deepEqual(exportedPayloads.map(({ attachments }) => attachments), [[shotB]]);
      await act(async () => { pendingLoads[0]!(); });
      assert.deepEqual(thumbnails(), [shotB.dataUrl]);
      assert.doesNotMatch(container.textContent, /1×1/);
      await act(async () => { pendingLoads[1]!(); });
      assert.match(container.textContent, /1×1/);
      assert.equal(findTextarea(container).value, handoffB.draft.description);

      await clickFeedbackButton(container, /^提交反馈$/);
      const [first, second] = submittedPayloads;
      assert.equal(second.description, handoffB.draft.description);
      assert.deepEqual(second.attachments, [shotB]);
      assert.ok(second.idempotencyKey && second.idempotencyKey !== first.idempotencyKey);
      assert.equal(second.idempotencyKey, exportedPayloads[0].idempotencyKey);
    });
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
      assert.match(emptyShots.textContent, /重新截取上一页.*添加本地图片/);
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
      await render({ handoff: { seq: 1, draft: {
        category: "bug", originPageId: "settings", lastOriginPageId: "settings",
        description: "截图只抓到了设置页面的一部分。", publishPublicIssue: false,
        attachments: [pngAttachment("partial.png")], screenshotRemoved: false,
        captureWarn: partialWarning,
      } } });
      const warnings = () => container.findAll(el =>
        el.getAttribute("role") === "status" && el.getAttribute("data-tone") === "warn",
      ).map(el => el.textContent).join("\n");
      assert.match(warnings(), /截图已降级保留/);
      await clickFeedbackButton(container, /^移除$/);
      assert.match(container.textContent, /尚未附带截图/);
      assert.doesNotMatch(warnings(), /截图已降级保留|已自动保留其余已捕获画面/);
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
});
