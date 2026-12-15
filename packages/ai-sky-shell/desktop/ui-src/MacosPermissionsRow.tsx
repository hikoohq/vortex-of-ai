import { useCallback, useEffect, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  Notice,
  StatusBadge,
  formatVortexError,
  useUiBridge,
  useUiLocale,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  MacosPermissionPane,
  MacosPermissionsOpenResult,
  MacosPermissionsStatus,
} from "../../src/macos-permissions.js";

export const MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS = 300;

export interface MacosPermissionsRowProps {
  active: boolean;
}

export function MacosPermissionsRow({ active }: MacosPermissionsRowProps) {
  useUiLocale();
  const bridge = useUiBridge();

  const [status, setStatus] = useState<MacosPermissionsStatus | null>(null);
  const [initialPhase, setInitialPhase] = useState<"loading" | "ready" | "error">("loading");
  const [checkingMode, setCheckingMode] = useState<"recheck" | "prompt" | null>(null);
  const [openingPane, setOpeningPane] = useState<MacosPermissionPane | null>(null);
  const [statusError, setStatusError] = useState("");
  const [openError, setOpenError] = useState("");

  const mountedRef = useRef(true);
  const inFlightCountRef = useRef(0);
  const requestSeqRef = useRef(0);
  const statusRef = useRef<MacosPermissionsStatus | null>(null);
  statusRef.current = status;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshStatus = useCallback(
    async ({ prompt, silent }: { prompt: boolean; silent: boolean }) => {
      if (!bridge) return;
      if (silent && inFlightCountRef.current > 0) return;

      const seq = ++requestSeqRef.current;
      inFlightCountRef.current += 1;
      if (!silent) {
        setCheckingMode(prompt ? "prompt" : "recheck");
        setStatusError("");
      }

      try {
        const res = await bridge.invoke<MacosPermissionsStatus>("shell.macosPermissions.status", {
          prompt,
        });
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        if (!res || typeof res !== "object") {
          throw new Error("Invalid macOS permissions status response.");
        }
        setStatus(res);
        setInitialPhase("ready");
        setStatusError("");
        setOpenError("");
      } catch (err) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        if (statusRef.current === null) setInitialPhase("error");
        if (!silent || statusRef.current === null) {
          setStatusError(formatVortexError(err));
        }
      } finally {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
        if (mountedRef.current && seq === requestSeqRef.current && !silent) {
          setCheckingMode(null);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!bridge || !active) return;
    if (statusRef.current?.supported === false) return;
    void refreshStatus({ prompt: false, silent: true });
  }, [active, bridge, refreshStatus]);

  const supported = status?.supported === true;

  useEffect(() => {
    if (!bridge || !active || !supported || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handleFocus = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void refreshStatus({ prompt: false, silent: true });
      }, MACOS_PERMISSIONS_FOCUS_DEBOUNCE_MS);
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [active, bridge, supported, refreshStatus]);

  const handleOpenPane = useCallback(
    async (pane: MacosPermissionPane) => {
      if (!bridge || openingPane !== null) return;
      setOpeningPane(pane);
      setOpenError("");
      try {
        await bridge.invoke<MacosPermissionsOpenResult>("shell.macosPermissions.open", { pane });
      } catch (err) {
        if (mountedRef.current) setOpenError(formatVortexError(err));
      } finally {
        if (mountedRef.current) setOpeningPane(null);
      }
    },
    [bridge, openingPane],
  );

  if (!bridge) return null;
  if (status?.supported === false) return null;
  if (status === null && bridge.platform !== "darwin") return null;

  const initialChecking = status === null && initialPhase === "loading";
  const errorText = openError || statusError;
  const axDetectable = status?.accessibility.detectable === true;
  const axGranted = axDetectable ? status.accessibility.granted === true : false;
  const axNotGranted = axDetectable && status.accessibility.granted === false;

  const axBadge: { tone: StatusTone; label: string } = initialChecking
    ? { tone: "working", label: tr("sky.settings.macosPermChecking", "检测中…") }
    : axGranted
      ? { tone: "ok", label: tr("sky.settings.macosPermAxGranted", "已授权") }
      : axNotGranted
        ? { tone: "waiting", label: tr("sky.settings.macosPermAxNotGranted", "未授权") }
        : { tone: "idle", label: tr("sky.settings.macosPermAxUnavailable", "暂不可检测") };

  const axItemClass = axNotGranted
    ? "sky-perm-item is-attention"
    : axGranted
      ? "sky-perm-item is-granted"
      : "sky-perm-item";

  const actionsDisabled = initialChecking || checkingMode !== null;

  return (
    <div className="paper-settings-row" data-setting-row="macosPermissions">
      <h2>{tr("sky.settings.macosPermTitle", "macOS 桌面控制权限")}</h2>
      <fieldset>
        <p className="sky-perm-desc">
          {tr(
            "sky.settings.macosPermDesc",
            "用于驱动 Cursor、Windsurf、Kiro、Zed、WorkBuddy（含 AI 版）、TRAE（含国内版）共 8 款外部桌面应用适配器，以及全局指挥官桌面控制。授权后回到 Hikoo 自动刷新。",
          )}
        </p>

        <ul className="sky-perm-list" data-macos-permissions-list="">
          <li className={axItemClass} data-macos-permission="accessibility">
            <div className="sky-perm-head">
              <h3 className="sky-perm-title">
                {tr("sky.settings.macosPermAxTitle", "辅助功能（Accessibility）")}
              </h3>
              <span role="status" aria-live="polite">
                <StatusBadge className="sky-perm-badge" tone={axBadge.tone}>
                  {axBadge.label}
                </StatusBadge>
              </span>
            </div>
            <p className="sky-perm-item-desc">
              {tr(
                "sky.settings.macosPermAxDesc",
                "用于向外部桌面应用窗口发送控制指令与执行全局桌面操作。",
              )}
            </p>
            <div className="sky-perm-actions">
              <Button
                size="small"
                variant={axNotGranted ? "primary" : "default"}
                busy={openingPane === "accessibility"}
                disabled={initialChecking || openingPane !== null}
                data-action="open-macos-accessibility"
                onClick={() => void handleOpenPane("accessibility")}
              >
                {tr("sky.settings.macosPermAxOpen", "前往辅助功能设置")}
              </Button>
              {axNotGranted && (
                <Button
                  size="small"
                  variant="quiet"
                  busy={checkingMode === "prompt"}
                  disabled={actionsDisabled}
                  data-action="prompt-macos-accessibility"
                  onClick={() => void refreshStatus({ prompt: true, silent: false })}
                >
                  {tr("sky.settings.macosPermAxPrompt", "请求系统弹窗引导")}
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                busy={checkingMode === "recheck"}
                disabled={actionsDisabled}
                data-action="recheck-macos-permissions"
                onClick={() => void refreshStatus({ prompt: false, silent: false })}
              >
                {tr("sky.settings.macosPermRecheck", "重新检测")}
              </Button>
            </div>
          </li>

          <li className="sky-perm-item" data-macos-permission="automation">
            <div className="sky-perm-head">
              <h3 className="sky-perm-title">
                {tr("sky.settings.macosPermAutoTitle", "自动化（Automation）")}
              </h3>
              <StatusBadge className="sky-perm-badge" tone="info">
                {tr("sky.settings.macosPermAutoBadge", "按目标应用单独授权")}
              </StatusBadge>
            </div>
            <p className="sky-perm-item-desc">
              {tr(
                "sky.settings.macosPermAutoDesc",
                "macOS 不提供静态枚举已授权目标应用的系统接口，Hikoo 不会伪造「已授权」状态。首次操控目标桌面应用时系统会自动弹出授权提示，也可点击下方按钮前往系统设置核对 Hikoo 的勾选状态。",
              )}
            </p>
            <div className="sky-perm-actions">
              <Button
                size="small"
                variant="default"
                busy={openingPane === "automation"}
                disabled={initialChecking || openingPane !== null}
                data-action="open-macos-automation"
                onClick={() => void handleOpenPane("automation")}
              >
                {tr("sky.settings.macosPermAutoOpen", "前往自动化设置")}
              </Button>
            </div>
          </li>
        </ul>

        <p className="sky-perm-troubleshoot" data-macos-permissions-troubleshoot="">
          {tr(
            "sky.settings.macosPermTroubleshoot",
            "排障提示：重装或更新应用签名后若仍提示无权限，请先在系统设置中选中旧的 Hikoo 条目点击「−」移除，再重新勾选生效。",
          )}
        </p>

        {errorText && <Notice tone="error" text={errorText} />}
      </fieldset>
    </div>
  );
}
