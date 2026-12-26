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

export interface ExternalMcpFocusRequest {
  seq: number;
  expandGuide?: boolean;
}

export interface ExternalMcpSettingsRowProps {
  active: boolean;
  focusRequest?: ExternalMcpFocusRequest | null;
}

type CopySlot = "desktop" | "cli" | "prompt";

function prefersReducedMotion(): boolean {
  if (
    typeof document !== "undefined" &&
    document.documentElement?.getAttribute("data-sp-reduced-motion") === "true"
  ) {
    return true;
  }
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function ExternalMcpSettingsRow({ active, focusRequest }: ExternalMcpSettingsRowProps) {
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
  const [guideOverride, setGuideOverride] = useState<boolean | null>(() =>
    focusRequest?.expandGuide ? true : null,
  );
  const [focused, setFocused] = useState(false);
  const [copiedSlot, setCopiedSlot] = useState<CopySlot | null>(null);

  const rowRef = useRef<HTMLDivElement | null>(null);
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
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFocusSeqRef = useRef(0);

  const diskEnabled = status ? status.enabled : null;
  const statusUnavailable = Boolean(loadError) || serviceDisconnected;
  const pendingSync = !toggling && !statusUnavailable && diskEnabled !== null && diskEnabled !== prefEnabled;
  const confirmedOff = !toggling && !statusUnavailable && diskEnabled === false && !prefEnabled;
  const isReady =
    !toggling &&
    !statusUnavailable &&
    !pendingSync &&
    Boolean(status?.enabled && status.writtenPluginReady && status.launcherReady);
  const confirmedOffRef = useRef(confirmedOff);
  confirmedOffRef.current = confirmedOff;
  const defaultGuideExpanded = status ? !isReady : !prefEnabled;
  const guideExpanded = guideOverride ?? defaultGuideExpanded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (focusTimerRef.current !== null) {
        clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!active || !focusRequest || focusRequest.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusRequest.seq;
    if (focusRequest.expandGuide !== false) {
      setGuideOverride(true);
    }
    setFocused(true);
    if (focusTimerRef.current !== null) clearTimeout(focusTimerRef.current);
    focusTimerRef.current = setTimeout(() => {
      focusTimerRef.current = null;
      if (mountedRef.current) setFocused(false);
    }, 2600);

    let cancelled = false;
    let initialScrolled = false;
    const scrollBehavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    const resolveScrollContainer = (): HTMLElement | null => {
      const row = rowRef.current;
      return row && typeof row.closest === "function"
        ? (row.closest(".paper-scroll-body") as HTMLElement | null)
        : null;
    };
    const scrollParent = resolveScrollContainer();

    const alignRow = (mode: "initial" | "settle") => {
      if (cancelled) return;
      const row = rowRef.current;
      if (!row) return;
      const container = scrollParent ?? resolveScrollContainer();
      const containerRect =
        container && typeof container.getBoundingClientRect === "function"
          ? container.getBoundingClientRect()
          : null;
      if (container && containerRect && containerRect.height <= 0) return;

      if (!initialScrolled) {
        initialScrolled = true;
        if (typeof row.scrollIntoView === "function") {
          row.scrollIntoView({
            block: "start",
            behavior: mode === "initial" ? scrollBehavior : "auto",
          });
        }
        if (mode === "initial" && scrollBehavior === "smooth") return;
      }

      if (
        container &&
        containerRect &&
        containerRect.height > 0 &&
        typeof row.getBoundingClientRect === "function"
      ) {
        const rowRect = row.getBoundingClientRect();
        if (rowRect.height > 0) {
          const delta = rowRect.top - containerRect.top - 12;
          if (Math.abs(delta) > 2) {
            container.scrollTop += delta;
          }
        }
      }
    };

    const stopOnUserScroll = () => {
      cancelled = true;
    };
    scrollParent?.addEventListener("wheel", stopOnUserScroll, { passive: true });
    scrollParent?.addEventListener("touchstart", stopOnUserScroll, { passive: true });
    scrollParent?.addEventListener("pointerdown", stopOnUserScroll, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => alignRow("settle"));
      if (scrollParent) observer.observe(scrollParent);
      if (rowRef.current?.parentElement) observer.observe(rowRef.current.parentElement);
    }

    alignRow("initial");
    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => alignRow("settle"))
        : 0;
    const timers = [80, 220, 450].map((ms) => setTimeout(() => alignRow("settle"), ms));
    const stopTimer = setTimeout(() => {
      cancelled = true;
      observer?.disconnect();
    }, 650);

    return () => {
      cancelled = true;
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      for (const timer of timers) clearTimeout(timer);
      clearTimeout(stopTimer);
      observer?.disconnect();
      scrollParent?.removeEventListener("wheel", stopOnUserScroll);
      scrollParent?.removeEventListener("touchstart", stopOnUserScroll);
      scrollParent?.removeEventListener("pointerdown", stopOnUserScroll);
    };
  }, [active, focusRequest]);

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
      if (nextEnabled) {
        setGuideOverride((prev) => prev ?? true);
      }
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
  const examplePrompt = tr(
    "sky.settings.extMcpPromptExample",
    "查看 Hikoo 中可用的身份和独立工作区，将当前任务派给指定身份执行。",
  );
  const showSnippets = Boolean(status) && (!confirmedOff || previewExpanded);

  return (
    <div
      ref={rowRef}
      className={`paper-settings-row sky-ext-mcp-row${focused ? " is-focused" : ""}`}
      data-setting-row="externalMcp"
      data-ext-mcp-focused={focused ? "true" : undefined}
    >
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
            "仅授权本机 Cursor / Windsurf / VS Code / Antigravity / Claude Desktop / Claude Code CLI 等外部 MCP 客户端向 Hikoo 独立工作区派发任务并在界面实时旁观，不读取外部客户端账号或密钥；关闭后立即拒绝外部调用。",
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

        <div
          className="sky-ext-mcp-guide"
          data-ext-mcp-guide=""
          data-open={guideExpanded ? "true" : "false"}
        >
          <button
            type="button"
            className="sky-ext-mcp-guide-toggle"
            data-action="external-mcp-toggle-guide"
            aria-expanded={guideExpanded}
            onClick={() => setGuideOverride(!guideExpanded)}
          >
            <span className="sky-ext-mcp-guide-toggle-main">
              <span className="sky-ext-mcp-guide-title">
                {tr("sky.settings.extMcpGuideTitle", "3 步接入与用法")}
              </span>
              {!guideExpanded && (
                <span className="sky-ext-mcp-guide-summary">
                  {tr("sky.settings.extMcpGuideReadyHint", "查看配置与示例话术")}
                </span>
              )}
            </span>
            <span className="sky-ext-mcp-guide-toggle-action">
              <span>
                {guideExpanded
                  ? tr("sky.settings.extMcpGuideCollapse", "收起")
                  : tr("sky.settings.extMcpGuideExpand", "展开")}
              </span>
              <span className="sky-ext-mcp-guide-chevron" aria-hidden="true">
                ▾
              </span>
            </span>
          </button>

          {guideExpanded && (
            <ol className="sky-ext-mcp-steps">
              <li className="sky-ext-mcp-step" data-ext-mcp-step="1">
                <span className={`sky-ext-mcp-step-num${isReady ? " is-done" : ""}`} aria-hidden="true">
                  {isReady ? "✓" : "1"}
                </span>
                <div className="sky-ext-mcp-step-body">
                  <div className="sky-ext-mcp-step-title">
                    {tr("sky.settings.extMcpStep1Title", "开启接入开关")}
                  </div>
                  <p className="sky-ext-mcp-step-text">
                    {statusUnavailable
                      ? tr(
                          "sky.settings.extMcpStep1Offline",
                          "待后台服务恢复连接后，开启上方开关并确认连接正常。",
                        )
                      : tr(
                          "sky.settings.extMcpStep1Desc",
                          "开启上方开关并确认徽章显示「已就绪」。",
                        )}
                  </p>
                </div>
              </li>

              <li className="sky-ext-mcp-step" data-ext-mcp-step="2">
                <span className="sky-ext-mcp-step-num" aria-hidden="true">
                  2
                </span>
                <div className="sky-ext-mcp-step-body">
                  <div className="sky-ext-mcp-step-title">
                    {tr("sky.settings.extMcpStep2Title", "配置外部 IDE / 客户端")}
                  </div>
                  <p className="sky-ext-mcp-step-text">
                    {tr(
                      "sky.settings.extMcpStep2Desc",
                      "将下方配置粘贴到外部工具的 MCP 配置中并重载 MCP。",
                    )}
                  </p>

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
                            {tr(
                              "sky.settings.extMcpDesktopLabel",
                              "通用 MCP JSON（Cursor / Windsurf / VS Code / Antigravity / Claude Desktop）",
                            )}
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
                        <p className="sky-ext-mcp-card-note">
                          {tr(
                            "sky.settings.extMcpDesktopLocation",
                            "常见位置：IDE 的 MCP 设置（如 mcp.json / mcp_config.json）或 claude_desktop_config.json。",
                          )}
                        </p>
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
                </div>
              </li>

              <li className="sky-ext-mcp-step" data-ext-mcp-step="3">
                <span className="sky-ext-mcp-step-num" aria-hidden="true">
                  3
                </span>
                <div className="sky-ext-mcp-step-body">
                  <div className="sky-ext-mcp-step-title">
                    {tr("sky.settings.extMcpStep3Title", "在外部工具中直接派活")}
                  </div>
                  <div className="sky-ext-mcp-card" data-ext-mcp-snippet="prompt">
                    <div className="sky-ext-mcp-card-head">
                      <span className="sky-ext-mcp-card-title">
                        {tr("sky.settings.extMcpPromptLabel", "示例话术（可直接试用）")}
                      </span>
                      <Button
                        size="small"
                        variant="default"
                        data-action="copy-external-mcp-prompt"
                        onClick={() => void handleCopy("prompt", examplePrompt)}
                      >
                        {copiedSlot === "prompt"
                          ? tr("sky.settings.extMcpCopied", "已复制")
                          : tr("sky.settings.extMcpCopyPrompt", "复制话术")}
                      </Button>
                    </div>
                    <p className="sky-ext-mcp-prompt sp-selectable">{examplePrompt}</p>
                  </div>
                  <p className="sky-ext-mcp-prereq">
                    {tr(
                      "sky.settings.extMcpPrereq",
                      "核心前提：仅支持派往「未绑定项目组的独立工作区」；派发后回到主工作台左侧「外部派发」即可实时旁观、回复提问、审批或叫停。",
                    )}
                  </p>
                </div>
              </li>
            </ol>
          )}
        </div>
      </fieldset>
    </div>
  );
}
