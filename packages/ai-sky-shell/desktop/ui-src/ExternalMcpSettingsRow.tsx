import { useCallback, useEffect, useRef, useState } from "react";
import type { ExternalMcpStatusResult } from "@hikoo-core/ai-law-contracts";
import { copyTextToClipboard, tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  Notice,
  StatusBadge,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { coreCall } from "./types.js";

export interface ExternalMcpSettingsRowProps {
  active: boolean;
}

type CopySlot = "desktop" | "cli";

export function ExternalMcpSettingsRow({ active }: ExternalMcpSettingsRowProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();

  const savedEnabled = preferences.externalMcpEnabled === true;
  const [optimisticEnabled, setOptimisticEnabled] = useState(savedEnabled);
  const [toggling, setToggling] = useState(false);
  const [status, setStatus] = useState<ExternalMcpStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [copiedSlot, setCopiedSlot] = useState<CopySlot | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const togglingRef = useRef(false);
  const statusRef = useRef<ExternalMcpStatusResult | null>(null);
  statusRef.current = status;
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!togglingRef.current) {
      setOptimisticEnabled(savedEnabled);
    }
  }, [savedEnabled]);

  const refreshStatus = useCallback(
    async ({ silent }: { silent: boolean }) => {
      if (!bridge) return;
      const seq = ++requestSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await coreCall<ExternalMcpStatusResult>(bridge, "externalMcp.status", {});
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        if (!res || typeof res !== "object") {
          throw new Error("Invalid external MCP status response.");
        }
        setStatus(res);
        setLoadError("");
      } catch (err) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        setLoadError(formatVortexError(err));
      } finally {
        if (mountedRef.current && seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!bridge || !active || togglingRef.current) return;
    void refreshStatus({ silent: statusRef.current !== null });
  }, [active, bridge, savedEnabled, refreshStatus]);

  useUiEvent("plugins.changed", () => {
    if (!active || !bridge) return;
    void refreshStatus({ silent: true });
  });

  useUiEvent("throne.reconnected", () => {
    if (!active || !bridge) return;
    void refreshStatus({ silent: true });
  });

  const handleToggle = useCallback(
    async (nextEnabled: boolean) => {
      if (togglingRef.current) return;
      const previous = optimisticEnabled;
      togglingRef.current = true;
      setToggling(true);
      setOptimisticEnabled(nextEnabled);
      try {
        const committed = await setPreferences({ externalMcpEnabled: nextEnabled });
        if (!mountedRef.current) return;
        setOptimisticEnabled(committed.externalMcpEnabled === true);
        await refreshStatus({ silent: true });
      } catch (err) {
        if (!mountedRef.current) return;
        setOptimisticEnabled(previous);
        toast.push({ tone: "error", text: formatVortexError(err) });
      } finally {
        togglingRef.current = false;
        if (mountedRef.current) setToggling(false);
      }
    },
    [optimisticEnabled, refreshStatus, setPreferences, toast],
  );

  const handleCopy = useCallback(
    async (slot: CopySlot, text: string) => {
      if (!text) return;
      const ok = await copyTextToClipboard(text);
      if (!mountedRef.current) return;
      if (!ok) {
        toast.push({
          tone: "error",
          text: tr("sky.settings.extMcpCopyFailed", "无法写入剪贴板，请手动选中上方配置复制。"),
        });
        return;
      }
      setCopiedSlot(slot);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedSlot(null);
      }, 2000);
      toast.push({
        tone: "ok",
        text:
          slot === "desktop"
            ? tr("sky.settings.extMcpCopiedDesktop", "已复制 Claude Desktop 配置片段。")
            : tr("sky.settings.extMcpCopiedCli", "已复制 Claude Code CLI 接入命令。"),
      });
    },
    [toast],
  );

  const badge: { tone: StatusTone; label: string } = !optimisticEnabled
    ? { tone: "idle", label: tr("sky.settings.extMcpBadgeOff", "未开启") }
    : loading && !status
      ? { tone: "working", label: tr("sky.settings.extMcpBadgeChecking", "检测中…") }
      : loadError || (status && !status.daemonReady)
        ? { tone: "error", label: tr("sky.settings.extMcpBadgeOffline", "后台服务未就绪") }
        : !status
          ? { tone: "working", label: tr("sky.settings.extMcpBadgeChecking", "检测中…") }
          : !status.writtenPluginReady
            ? { tone: "waiting", label: tr("sky.settings.extMcpBadgeWrittenOff", "待启用「如AI所书」") }
            : !status.launcherReady
              ? { tone: "waiting", label: tr("sky.settings.extMcpBadgeLauncherWarn", "启动器待修复") }
              : { tone: "ok", label: tr("sky.settings.extMcpBadgeReady", "已就绪") };

  const desktopJson = status?.claudeDesktopJson ?? "";
  const cliCommand = status?.claudeCodeCommand ?? "";

  return (
    <div className="paper-settings-row" data-setting-row="externalMcp">
      <h2>{tr("sky.settings.extMcpTitle", "外部客户端接入（MCP）")}</h2>
      <fieldset>
        <div className="sky-ext-mcp-toggle-row">
          <label className="sky-ext-mcp-toggle">
            <input
              type="checkbox"
              data-action="external-mcp-toggle"
              checked={optimisticEnabled}
              disabled={toggling}
              onChange={(event) => void handleToggle(event.target.checked)}
            />
            <span>
              <strong>
                {tr("sky.settings.extMcpToggleLabel", "允许本机外部 MCP 客户端调用 Hikoo 身份执行任务")}
              </strong>
            </span>
          </label>
          <StatusBadge tone={badge.tone} className="sky-ext-mcp-badge">
            {badge.label}
          </StatusBadge>
        </div>

        <p className="sky-ext-mcp-desc">
          {tr(
            "sky.settings.extMcpDesc",
            "仅授权本机 Claude Desktop / Claude Code CLI 等外部 MCP 客户端向 Hikoo 独立工作区派发任务并在界面实时旁观，不读取外部客户端账号或密钥；关闭后立即拒绝外部调用。",
          )}
        </p>

        {loadError && (
          <Notice
            tone="error"
            text={tr("sky.settings.extMcpLoadError", "无法读取外部 MCP 接入状态：{reason}", {
              reason: loadError,
            })}
            actions={
              <Button
                size="small"
                variant="default"
                data-action="external-mcp-retry"
                disabled={loading}
                onClick={() => void refreshStatus({ silent: false })}
              >
                {tr("sky.settings.extMcpRetry", "重试")}
              </Button>
            }
          />
        )}

        {optimisticEnabled && !loadError && status && !status.writtenPluginReady && (
          <Notice
            tone="warn"
            text={tr(
              "sky.settings.extMcpWrittenHint",
              "「如AI所书」工作台当前未运行，请打开主界面或检查插件状态后外部客户端即可正常连接。",
            )}
          />
        )}

        {optimisticEnabled && !loadError && status && status.writtenPluginReady && !status.launcherReady && (
          <Notice
            tone="warn"
            text={tr(
              "sky.settings.extMcpLauncherHint",
              "本机 MCP 启动脚本未能写入用户目录，请检查目录写权限后点击刷新重试。",
            )}
            actions={
              <Button
                size="small"
                variant="default"
                data-action="external-mcp-refresh"
                disabled={loading}
                onClick={() => void refreshStatus({ silent: false })}
              >
                {tr("sky.settings.extMcpRefresh", "刷新状态")}
              </Button>
            }
          />
        )}

        {status && (
          <div className="sky-ext-mcp-snippets">
            <div className="sky-ext-mcp-card" data-ext-mcp-snippet="desktop">
              <div className="sky-ext-mcp-card-head">
                <span className="sky-ext-mcp-card-title">
                  {tr("sky.settings.extMcpDesktopLabel", "Claude Desktop（JSON 配置）")}
                </span>
                <Button
                  size="small"
                  variant="default"
                  data-action="copy-external-mcp-desktop"
                  disabled={!desktopJson}
                  onClick={() => void handleCopy("desktop", desktopJson)}
                >
                  {copiedSlot === "desktop"
                    ? tr("sky.settings.extMcpCopied", "已复制")
                    : tr("sky.settings.extMcpCopyJson", "复制 JSON")}
                </Button>
              </div>
              <pre className="sky-ext-mcp-code sp-selectable">
                <code>{desktopJson}</code>
              </pre>
            </div>

            <div className="sky-ext-mcp-card" data-ext-mcp-snippet="cli">
              <div className="sky-ext-mcp-card-head">
                <span className="sky-ext-mcp-card-title">
                  {tr("sky.settings.extMcpCliLabel", "Claude Code CLI（命令行）")}
                </span>
                <Button
                  size="small"
                  variant="default"
                  data-action="copy-external-mcp-cli"
                  disabled={!cliCommand}
                  onClick={() => void handleCopy("cli", cliCommand)}
                >
                  {copiedSlot === "cli"
                    ? tr("sky.settings.extMcpCopied", "已复制")
                    : tr("sky.settings.extMcpCopyCmd", "复制命令")}
                </Button>
              </div>
              <pre className="sky-ext-mcp-code is-command sp-selectable">
                <code>{cliCommand}</code>
              </pre>
            </div>
          </div>
        )}
      </fieldset>
    </div>
  );
}
