import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { failedPrecondition, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { ActionableErrorNotice } from "./actionable-error-notice.js";

describe("ActionableErrorNotice", () => {
  it("maps standard error codes to actionable recovery buttons and keeps redacted details collapsed by default", () => {
    const prev = i18n.get();
    i18n.set("zh-CN");
    try {
      const cases = [
        {
          error: failedPrecondition("Auth needed", { code: "LOGIN_REQUIRED" }),
          expectedLabel: "去登录",
          expectedCode: "LOGIN_REQUIRED",
        },
        {
          error: failedPrecondition("Missing api_key=sk-secret123456789", { code: "API_KEY_MISSING" }),
          expectedLabel: "去填密钥",
          expectedCode: "API_KEY_MISSING",
        },
        {
          error: failedPrecondition("Binary changed", { code: "HARNESS_UNAVAILABLE" }),
          expectedLabel: "去确认引擎",
          expectedCode: "HARNESS_UNAVAILABLE",
        },
        {
          error: invalidArgument("Bad folder at /Users/alice/.hikoo/ws", {
            code: "DEFAULT_WORKSPACES_DIR_INVALID",
            reason: "protected_path",
          }),
          expectedLabel: "换目录",
          expectedCode: "DEFAULT_WORKSPACES_DIR_INVALID",
        },
      ];

      for (const item of cases) {
        const html = renderToStaticMarkup(<ActionableErrorNotice error={item.error} onRetry={() => {}} />);
        assert.match(html, new RegExp(item.expectedLabel));
        assert.match(html, new RegExp(`data-error-recovery-action="${item.expectedCode}"`));
        assert.match(html, /查看技术详情/);
        assert.match(html, /data-open="false"/);
        // Must never leak raw secret or private user path into rendered HTML
        assert.doesNotMatch(html, /sk-secret123456789/);
        assert.doesNotMatch(html, /\/Users\/alice/);
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("prefers explicit primaryAction over built-in mapping", () => {
    const html = renderToStaticMarkup(
      <ActionableErrorNotice
        error={failedPrecondition("Auth needed", { code: "LOGIN_REQUIRED" })}
        primaryAction={{ label: "立即重新授权", onClick: () => {} }}
      />,
    );
    assert.match(html, /立即重新授权/);
    assert.doesNotMatch(html, /去登录/);
  });

  it("refreshes message and recovery action label when locale switches between zh-CN and en", () => {
    const prev = i18n.get();
    try {
      const err = failedPrecondition("Auth needed", { code: "LOGIN_REQUIRED" });
      i18n.set("zh-CN");
      const zhHtml = renderToStaticMarkup(<ActionableErrorNotice error={err} />);
      assert.match(zhHtml, /去登录/);

      i18n.set("en");
      const enHtml = renderToStaticMarkup(<ActionableErrorNotice error={err} />);
      assert.match(enHtml, /Sign in/);
      assert.doesNotMatch(enHtml, /去登录/);
    } finally {
      i18n.set(prev);
    }
  });
});
