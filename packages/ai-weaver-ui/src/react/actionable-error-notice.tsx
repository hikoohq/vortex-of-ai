import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { copyTextToClipboard } from "../markdown.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button, Notice } from "./controls.js";
import {
  formatVortexError,
  formatVortexErrorDetail,
  type VortexErrorLike,
  type VortexErrorOverrides,
} from "./errors.js";
import { AnimatedCollapse } from "./motion-primitives.js";

export interface ErrorRecoveryAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: "primary" | "default" | "quiet";
}

export interface ActionableErrorNoticeProps {
  error: unknown;
  title?: ReactNode;
  /** 业务显式传入的修复动作（优先级高于默认错误码映射） */
  primaryAction?: ErrorRecoveryAction;
  onRetry?: () => void;
  /** 触发自动错误码动作（如去登录 / 去填密钥 / 去确认引擎 / 换目录）时的可选自定义拦截 */
  onPickDirectory?: () => void;
  overrides?: VortexErrorOverrides;
  quiet?: boolean;
  className?: string;
}

const LOGIN_CODES = new Set([
  "LOGIN_REQUIRED",
  "LOGIN_FAILED",
  "ACCOUNT_POOL_EXHAUSTED",
]);

const HARNESS_CODES = new Set([
  "HARNESS_UNCONFIRMED",
  "HARNESS_UNAVAILABLE",
  "HARNESS_UNCONFIGURED",
  "HARNESS_PATH_MISMATCH",
]);

const SECRET_CODES = new Set([
  "API_KEY_MISSING",
  "SECRET_REQUIRED",
  "GATEWAY_KEY_MISSING",
  "GATEWAY_KEY_DESTINATION_CHANGED",
  "GATEWAY_AUTH_FAILED",
]);

const DIRECTORY_CODES = new Set([
  "DEFAULT_WORKSPACES_DIR_INVALID",
  "LOCATION_REMOVED",
  "WORKSPACE_NOT_FOUND",
  "TERMINAL_CWD_NOT_FOUND",
]);

const PLUGIN_TRUST_CODES = new Set([
  "PLUGIN_PUBLISHER_UNTRUSTED",
  "PLUGIN_DIGEST_MISMATCH",
  "PLUGIN_SIGNATURE_INVALID",
]);

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const err = error as VortexErrorLike & { cause?: unknown };
  if (typeof err.details?.code === "string" && err.details.code) return err.details.code;
  if (err.cause && typeof err.cause === "object") {
    const cause = err.cause as VortexErrorLike;
    if (typeof cause.details?.code === "string" && cause.details.code) return cause.details.code;
    if (typeof cause.code === "string" && cause.code) return cause.code;
  }
  return typeof err.code === "string" && err.code ? err.code : undefined;
}

export function ActionableErrorNotice({
  error,
  title,
  primaryAction,
  onRetry,
  onPickDirectory,
  overrides,
  quiet = false,
  className = "",
}: ActionableErrorNoticeProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const detailId = useId();
  const [detailOpen, setDetailOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const message = useMemo(() => formatVortexError(error, overrides), [error, overrides]);
  const detail = useMemo(() => formatVortexErrorDetail(error), [error]);
  const code = useMemo(() => extractErrorCode(error), [error]);

  const navigate = (payload: Record<string, unknown>) => {
    void bridge?.invoke("shell.navigate", payload).catch(() => undefined);
  };

  const resolvedAction = useMemo<ErrorRecoveryAction | null>(() => {
    if (primaryAction) return primaryAction;
    if (!code) return null;
    if (LOGIN_CODES.has(code)) {
      return {
        label: tr("shared.error.action.login", "去登录"),
        variant: "primary",
        onClick: () => navigate({ pageId: "plugin-hikoo-path-of-ai" }),
      };
    }
    if (HARNESS_CODES.has(code)) {
      return {
        label: tr("shared.error.action.confirmHarness", "去确认引擎"),
        variant: "primary",
        onClick: () => navigate({ pageId: "plugin-hikoo-path-of-ai", action: "scan" }),
      };
    }
    if (SECRET_CODES.has(code)) {
      return {
        label: tr("shared.error.action.fillSecret", "去填密钥"),
        variant: "primary",
        onClick: () => navigate({ pageId: "settings", tab: "credentials" }),
      };
    }
    if (DIRECTORY_CODES.has(code)) {
      return {
        label: tr("shared.error.action.pickDirectory", "换目录"),
        variant: "primary",
        onClick: () => {
          if (onPickDirectory) {
            onPickDirectory();
            return;
          }
          if (code === "DEFAULT_WORKSPACES_DIR_INVALID") {
            navigate({ pageId: "settings", tab: "general" });
          } else {
            navigate({ pageId: "plugin-hikoo-library-of-ai" });
          }
        },
      };
    }
    if (PLUGIN_TRUST_CODES.has(code)) {
      return {
        label: tr("shared.error.action.openMarket", "前往插件与市场"),
        variant: "primary",
        onClick: () => navigate({ pageId: "market", tab: "installed" }),
      };
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryAction, code, onPickDirectory, bridge]);

  const handleCopyDetail = () => {
    if (!detail) return;
    void copyTextToClipboard(detail).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    });
  };

  const hasActions = Boolean(resolvedAction || onRetry);

  return (
    <Notice
      tone="error"
      title={title}
      text={message}
      quiet={quiet}
      className={`sp-actionable-error${className ? ` ${className}` : ""}`}
      actions={
        hasActions ? (
          <>
            {resolvedAction && (
              <Button
                size="small"
                variant={resolvedAction.variant ?? "primary"}
                data-error-recovery-action={code ?? "custom"}
                onClick={resolvedAction.onClick}
              >
                {resolvedAction.label}
              </Button>
            )}
            {onRetry && (
              <Button
                size="small"
                variant={resolvedAction ? "default" : "primary"}
                data-action="error-retry"
                onClick={onRetry}
              >
                {tr("shared.error.action.retry", "重试")}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {detail && (
        <div className="sp-error-detail" data-open={detailOpen ? "true" : "false"}>
          <button
            type="button"
            className="sp-error-detail-toggle"
            aria-expanded={detailOpen}
            aria-controls={detailId}
            data-action="toggle-error-detail"
            onClick={() => setDetailOpen((prev) => !prev)}
          >
            <svg
              className="sp-fold-chevron"
              data-open={detailOpen ? "true" : "false"}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 3.5 10.5 8 6 12.5" />
            </svg>
            <span>{tr("shared.error.detailsToggle", "查看技术详情")}</span>
          </button>
          <AnimatedCollapse open={detailOpen} unmountOnExit>
            <div id={detailId} className="sp-error-detail-panel">
              <code className="sp-error-detail-code">{detail}</code>
              <Button
                size="small"
                variant="quiet"
                data-action="copy-error-detail"
                onClick={handleCopyDetail}
              >
                {copied
                  ? tr("shared.error.detailsCopied", "已复制")
                  : tr("shared.error.detailsCopy", "复制")}
              </Button>
            </div>
          </AnimatedCollapse>
        </div>
      )}
    </Notice>
  );
}
