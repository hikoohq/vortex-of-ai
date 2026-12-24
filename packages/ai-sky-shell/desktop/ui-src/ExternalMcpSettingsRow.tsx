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

  const prefEnabled = preferences.externalMcpEnabled === true;
  const [optimisticEnabled, setOptimisticEnabled] = useState(prefEnabled);
  const [toggling, setToggling] = useState(false);
  const [status, setStatus] = useState<ExternalMcpStatusResult | null>(null);
  const [loadError, setLoadError] = useState("");
  const [serviceDisconnected, setServiceDisconnected] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [copiedSlot, setCopiedSlot] = useState<CopySlot | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const togglingRef = useRef(false);
  const statusRef = useRef<ExternalMcpStatusResult | null>(null);
  statusRef.current = status;
  const loadErrorRef = useRef(loadError);
  loadErrorRef.current = loadError;
  const serviceDisconnectedRef = useRef(serviceDisconnected);
  serviceDisconnectedRef.current = serviceDisconnected;
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const diskEnabled = status ? status.enabled : null;
  const statusUnavailable = Boolean(loadError) || serviceDisconnected;
  const pendingSync = !toggling && !statusUnavailable && diskEnabled !== null && diskEnabled !== prefEnabled;
  const confirmedOff = !toggling && !statusUnavailable && diskEnabled === false && !prefEnabled;
  const confirmedOffRef = useRef(confirmedOff);
  confirmedOffRef.current = confirmedOff;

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
      setOptimisticEnabled(prefEnabled);
    }
  }, [prefEnabled]);

  const refreshStatus = useCallback(async () => {
    if (!bridge) return;
    const seq = ++requestSeqRef.current;
    try {
      const res = await coreCall<ExternalMcpStatusResult>(bridge, "externalMcp.status", {});
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      if (!res || typeof res !== "object") {
        throw new Error("Invalid external MCP status response.");
      }
      setStatus(res);
      setLoadError("");
      setServiceDisconnected(false);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setLoadError(formatVortexError(err));
    }
  }, [bridge]);

  // Initial load & preference changes: skip redundant disk polls only when already confirmed OFF.
  useEffect(() => {
    if (!bridge || !active || togglingRef.current) return;
    const cur = statusRef.current;
    if (!prefEnabled && cur && cur.enabled === false && !loadErrorRef.current && !serviceDisconnectedRef.current) {
      return;
    }
    void refreshStatus();
  }, [active, bridge, prefEnabled, refreshStatus]);

  // Listen directly to preference broadcasts so late write-through / background retry commits
  // reconcile persisted disk status automatically without requiring another click (M01).
  useEffect(() => {
    if (!bridge || !active) return;
    return bridge.onPreferencesChange((nextPrefs) => {
      if (togglingRef.current) return;
      const nextEnabled = nextPrefs.externalMcpEnabled === true;
      const cur = statusRef.current;
      if (
        nextEnabled ||
        !cur ||
        cur.enabled !== nextEnabled ||
        loadErrorRef.current !== "" ||
        serviceDisconnectedRef.current
      ) {
        void refreshStatus();
      }
    });
  }, [active, bridge, refreshStatus]);

  const handlePluginOrRegistryChange = useCallback(() => {
    if (!active || !bridge || confirmedOffRef.current) return;
    void refreshStatus();
  }, [active, bridge, refreshStatus]);

  // Production plugin & registry lifecycle topics (M07).
  useUiEvent("shell.plugins.changed", handlePluginOrRegistryChange);
  useUiEvent("throne.registry.changed", handlePluginOrRegistryChange);
  useUiEvent("throne.plugin.updated", handlePluginOrRegistryChange);

  useUiEvent("throne.disconnected", () => {
    if (!mountedRef.current) return;
    setServiceDisconnected(true);
  });

  useUiEvent("throne.reconnected", () => {
    if (!mountedRef.current) return;
    setServiceDisconnected(false);
    if (!active || !bridge) return;
    void refreshStatus();
  });

  const handleToggle = useCallback(
    async (nextEnabled: boolean) => {
      if (togglingRef.current) return;
      const previous = diskEnabled ?? prefEnabled;
      togglingRef.current = true;
      setToggling(true);
      setOptimisticEnabled(nextEnabled);
      try {
        await setPreferences({ externalMcpEnabled: nextEnabled });
        if (!mountedRef.current) return;
        await refreshStatus();
      } catch (err) {
        if (!mountedRef.current) return;
        setOptimisticEnabled(previous);
        toast.push({ tone: "error", text: formatVortexError(err) });
      } finally {
        togglingRef.current = false;
        if (mountedRef.current) setToggling(false);
      }
    },
    [diskEnabled, prefEnabled, refreshStatus, setPreferences, toast],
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
    },
    [toast],
  );

  // Calibrate displayed switch & badge strictly against persisted disk state (M01 + M07 + B4).
  const checked = toggling ? optimisticEnabled : (diskEnabled ?? prefEnabled);

  const badge: { tone: StatusTone; label: string } = statusUnavailable
    ? { tone: "error", label: tr("sky.settings.extMcpBadgeOffline", "后台服务未就绪") }
    : pendingSync
      ? {
          tone: "waiting",
          label: diskEnabled
            ? tr("sky.settings.extMcpBadgePendingOff", "待同步（当前仍开启）")
            : tr("sky.settings.extMcpBadgePendingOn", "待同步（当前未开启）"),
        }
      : !status || toggling
        ? { tone: "working", label: tr("sky.settings.extMcpBadgeChecking", "检测中…") }
        : !status.enabled
          ? { tone: "idle", label: tr("sky.settings.extMcpBadgeOff", "未开启") }
          : !status.writtenPluginReady
            ? { tone: "waiting", label: tr("sky.settings.extMcpBadgeWrittenOff", "待启用「如AI所书」") }
            : !status.launcherReady
              ? { tone: "waiting", label: tr("sky.settings.extMcpBadgeLauncherWarn", "启动器待修复") }
              : { tone: "ok", label: tr("sky.settings.extMcpBadgeReady", "已就绪") };

  const desktopJson = status?.claudeDesktopJson ?? "";
  const cliCommand = status?.claudeCodeCommand ?? "";
  const showSnippets = Boolean(status) && (!confirmedOff || previewExpanded);

  return (
    <div className="paper-settings-row" data-setting-row="externalMcp">
      <h2>{tr("sky.settings.extMcpTitle", "外部客户端接入（MCP）")}</h2>
      <fieldset>
        <div className="sky-ext-mcp-toggle-row">
          <label className="sky-ext-mcp-toggle">
            <input
              type="checkbox"
              data-action="external-mcp-toggle"
              checked={checked}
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

        {statusUnavailable && (
          <Notice
            tone="error"
            text={
              loadError
                ? tr("sky.settings.extMcpLoadError", "无法读取外部 MCP 落盘状态，当前开关尚未确认：{reason}", {
                    reason: loadError,
                  })
                : tr(
                    "sky.settings.extMcpDisconnectedHint",
                    "后台服务连接已断开，当前无法确认外部 MCP 开关状态；恢复连接后将自动重新检测。",
                  )
            }
            actions={
              <Button
                size="small"
                variant="default"
                data-action="external-mcp-retry"
                disabled={toggling}
                onClick={() => void refreshStatus()}
              >
                {tr("sky.settings.extMcpRetry", "重试")}
              </Button>
            }
          />
        )}

        {pendingSync && (
          <Notice
            tone="warn"
            text={
              diskEnabled
                ? tr(
                    "sky.settings.extMcpPendingOffHint",
                    "关闭请求尚未写入磁盘，后台正在自动重试；落盘完成前外部客户端仍可调用。",
                  )
                : tr(
                    "sky.settings.extMcpPendingOnHint",
                    "开启请求尚未写入磁盘，后台正在自动重试；落盘完成前外部客户端无法连接。",
                  )
            }
            actions={
              <Button
                size="small"
                variant="default"
                data-action="external-mcp-refresh"
                disabled={toggling}
                onClick={() => void refreshStatus()}
              >
                {tr("sky.settings.extMcpRefresh", "刷新状态")}
              </Button>
            }
          />
        )}

        {!statusUnavailable && !pendingSync && status?.enabled && !status.writtenPluginReady && (
          <Notice
            tone="warn"
            text={tr(
              "sky.settings.extMcpWrittenHint",
              "「如AI所书」工作台当前未运行，请打开主界面或检查插件状态后外部客户端即可正常连接。",
            )}
          />
        )}

        {!statusUnavailable && !pendingSync && status?.enabled && status.writtenPluginReady && !status.launcherReady && (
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
                disabled={toggling}
                onClick={() => void refreshStatus()}
              >
                {tr("sky.settings.extMcpRefresh", "刷新状态")}
              </Button>
            }
          />
        )}

        {status && confirmedOff && (
          <div className="sky-ext-mcp-off-bar">
            <span className="sky-ext-mcp-off-hint">
              {tr("sky.settings.extMcpOffHint", "开启上方开关后配置生效")}
            </span>
            <Button
              size="small"
              variant="default"
              data-action="external-mcp-toggle-preview"
              aria-expanded={previewExpanded}
              onClick={() => setPreviewExpanded((prev) => !prev)}
            >
              {previewExpanded
                ? tr("sky.settings.extMcpHideSnippets", "收起接入配置")
                : tr("sky.settings.extMcpPreviewSnippets", "预览接入配置")}
            </Button>
          </div>
        )}

        {showSnippets && (
          <div className={`sky-ext-mcp-snippets${confirmedOff ? " is-dimmed" : ""}`}>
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
