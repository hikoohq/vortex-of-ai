import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { copyTextToClipboard } from "../markdown.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button, Notice } from "./controls.js";
import {
  extractVortexErrorCode,
  formatVortexError,
  formatVortexErrorDetail,
  type VortexErrorOverrides,
} from "./errors.js";
import { AnimatedCollapse } from "./motion-primitives.js";
import { usePaperToast } from "./paper-toast.js";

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

interface RecoverySpec {
  readonly labelKey: string;
  readonly defaultLabel: string;
  readonly nav: Readonly<Record<string, unknown>>;
  readonly allowPickDir?: boolean;
}

const LOGIN_SPEC: RecoverySpec = {
  labelKey: "shared.error.action.login",
  defaultLabel: "去登录",
  nav: { pageId: "plugin-hikoo-path-of-ai" },
};
const HARNESS_SPEC: RecoverySpec = {
  labelKey: "shared.error.action.confirmHarness",
  defaultLabel: "去确认引擎",
  nav: { pageId: "plugin-hikoo-path-of-ai", action: "scan" },
};
const SECRET_SPEC: RecoverySpec = {
  labelKey: "shared.error.action.fillSecret",
  defaultLabel: "去填密钥",
  nav: { pageId: "settings", tab: "credentials" },
};
const DIR_GENERAL_SPEC: RecoverySpec = {
  labelKey: "shared.error.action.pickDirectory",
  defaultLabel: "换目录",
  nav: { pageId: "settings", tab: "general" },
  allowPickDir: true,
};
const DIR_WORKSPACE_SPEC: RecoverySpec = {
  labelKey: "shared.error.action.pickDirectory",
  defaultLabel: "换目录",
  nav: { pageId: "plugin-hikoo-library-of-ai" },
  allowPickDir: true,
};
const MARKET_SPEC: RecoverySpec = {
  labelKey: "shared.error.action.openMarket",
  defaultLabel: "前往插件与市场",
  nav: { pageId: "market", tab: "installed" },
};

const ERROR_RECOVERY_MAP: Readonly<Record<string, RecoverySpec>> = {
  LOGIN_REQUIRED: LOGIN_SPEC,
  LOGIN_FAILED: LOGIN_SPEC,
  ACCOUNT_POOL_EXHAUSTED: LOGIN_SPEC,
  HARNESS_UNCONFIRMED: HARNESS_SPEC,
  HARNESS_UNAVAILABLE: HARNESS_SPEC,
  HARNESS_UNCONFIGURED: HARNESS_SPEC,
  HARNESS_PATH_MISMATCH: HARNESS_SPEC,
  API_KEY_MISSING: SECRET_SPEC,
  SECRET_REQUIRED: SECRET_SPEC,
  GATEWAY_KEY_MISSING: SECRET_SPEC,
  GATEWAY_KEY_DESTINATION_CHANGED: SECRET_SPEC,
  GATEWAY_AUTH_FAILED: SECRET_SPEC,
  DEFAULT_WORKSPACES_DIR_INVALID: DIR_GENERAL_SPEC,
  LOCATION_REMOVED: DIR_WORKSPACE_SPEC,
  WORKSPACE_NOT_FOUND: DIR_WORKSPACE_SPEC,
  TERMINAL_CWD_NOT_FOUND: DIR_WORKSPACE_SPEC,
  PLUGIN_PUBLISHER_UNTRUSTED: MARKET_SPEC,
  PLUGIN_DIGEST_MISMATCH: MARKET_SPEC,
  PLUGIN_SIGNATURE_INVALID: MARKET_SPEC,
};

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
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const detailId = useId();
  const [detailOpen, setDetailOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const message = useMemo(() => formatVortexError(error, overrides), [error, overrides, locale]);
  const detail = useMemo(() => formatVortexErrorDetail(error), [error]);
  const code = useMemo(() => extractVortexErrorCode(error), [error]);

  const resolvedAction = useMemo<ErrorRecoveryAction | null>(() => {
    if (primaryAction) return primaryAction;
    const spec = code && Object.hasOwn(ERROR_RECOVERY_MAP, code) ? ERROR_RECOVERY_MAP[code] : undefined;
    if (!spec) return null;
    if (spec.allowPickDir && onPickDirectory) {
      return {
        label: tr(spec.labelKey, spec.defaultLabel),
        variant: "primary",
        onClick: onPickDirectory,
      };
    }
    return {
      label: tr(spec.labelKey, spec.defaultLabel),
      variant: "primary",
      onClick: () => {
        if (!bridge) {
          toast.push({
            tone: "error",
            text: tr("shared.error.action.navUnavailable", "当前窗口暂不支持自动跳转，请手动前往对应设置处理。"),
          });
          return;
        }
        void bridge.invoke("shell.navigate", { ...spec.nav }).catch((err) => {
          toast.push({ tone: "error", text: formatVortexError(err) });
        });
      },
    };
  }, [primaryAction, code, onPickDirectory, bridge, toast, locale]);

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
