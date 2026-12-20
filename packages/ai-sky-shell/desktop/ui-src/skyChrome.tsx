import { useEffect, type CSSProperties } from "react";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import { theme, tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  EmptyState,
  formatNotificationBadgeCount,
  formatVortexError,
  Notice,
  useSaveBarBottomLift,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { TerminalDockSummary } from "./TerminalDock.js";
import {
  fullPageTitle,
  isSlotInstalled,
  slotDescription,
  slotForPageId,
  slotTitle,
  toolForSlot,
  type ShellBookmarkSlot,
  type ToolEntry,
} from "./types.js";

const SKELETON_LINES = ["title", "", "mid", "", "short"];

export function useSkyChrome({
  activePageId,
  activePageRef,
  tools,
  toolsRef,
  locale,
  resolvedTheme,
  windowFrame,
  windowFrameRef,
  bridge,
  setPreferences,
  terminalSummary,
  notificationSummary,
  serviceOffline = false,
  onToggleNotifications,
  onToggleTerminal,
  onError,
}: {
  activePageId: string;
  activePageRef: { current: string };
  tools: readonly ToolEntry[];
  toolsRef: { current: readonly ToolEntry[] };
  locale: string;
  resolvedTheme: "day" | "night";
  windowFrame: "book" | "borderless";
  windowFrameRef: { current: "book" | "borderless" };
  bridge: UiBridge | null;
  setPreferences: (patch: Partial<UiPreferences>) => Promise<UiPreferences>;
  terminalSummary?: TerminalDockSummary;
  notificationSummary?: { open: boolean; unreadCount: number };
  /** True while the shell has lost its connection to the background service and is retrying. */
  serviceOffline?: boolean;
  onToggleNotifications?: () => void;
  onToggleTerminal?: () => void;
  onError: (message: string) => void;
}): void {
  useEffect(() => {
    const isNight = resolvedTheme === "night";
    const isBorderless = windowFrame === "borderless";
    const appEl = document.getElementById("window-app-label");
    const pageEl = document.getElementById("window-page-label");
    const catalogBtn = document.getElementById("catalog-return");
    const railEl = document.getElementById("capability-rail");
    const termDockEl = document.getElementById("terminal-dock-root");
    const popoutBtn = document.getElementById("btn-popout-tool");
    const popoutLabel = document.getElementById("popout-tool-label");
    const notifBtn = document.getElementById("btn-sky-notifications");
    const notifLabel = document.getElementById("sky-notifications-label");
    const notifBadge = document.getElementById("sky-notifications-badge");
    const termBtn = document.getElementById("btn-sky-terminal");
    const termLabel = document.getElementById("sky-terminal-label");
    const termBadge = document.getElementById("sky-terminal-badge");
    const frameBtn = document.getElementById("btn-frame-toggle");
    const frameLabel = document.getElementById("sky-frame-label");
    const frameUse = document.querySelector("#sky-frame-icon use");
    const themeBtn = document.getElementById("btn-sky-theme");
    const themeLabel = document.getElementById("sky-theme-label");
    const themeUse = document.querySelector("#sky-theme-icon use");

    document.title = tr("sky.chrome.documentTitle", "如AI所书 · As AI Has Written");
    if (appEl) appEl.textContent = tr("sky.chrome.appLabel", "HIKOO · 如AI所书");
    if (railEl) railEl.setAttribute("aria-label", tr("sky.chrome.railAria", "书签目录"));
    if (termDockEl) termDockEl.setAttribute("aria-label", tr("sky.chrome.terminalDockAria", "内嵌终端面板"));
    if (pageEl) {
      pageEl.textContent = serviceOffline
        ? `${fullPageTitle(activePageId)} · ${tr("sky.chrome.serviceReconnecting", "正在重新连接后台服务…")}`
        : fullPageTitle(activePageId);
      pageEl.classList.toggle("is-service-offline", serviceOffline);
    }
    if (catalogBtn) {
      catalogBtn.textContent = tr("sky.chrome.returnCatalog", "回到目录");
      catalogBtn.hidden = activePageId === "catalog";
    }
    const slot = slotForPageId(activePageId);
    const activeTool = slot ? toolForSlot(tools, slot) : undefined;
    const canStandalone = Boolean(
      slot?.canStandalone &&
        slot.standaloneTarget &&
        isSlotInstalled(slot, tools) &&
        (!activeTool?.modes || activeTool.modes.includes("standalone")),
    );
    if (popoutBtn) {
      popoutBtn.hidden = !canStandalone;
      popoutBtn.title = tr("sky.chrome.popoutTitle", "在独立窗口中打开当前工具");
    }
    if (popoutLabel) popoutLabel.textContent = tr("sky.chrome.popoutLabel", "独立窗口");
    if (notifLabel) notifLabel.textContent = tr("sky.chrome.notificationsLabel", "消息");
    if (notifBtn) {
      const open = Boolean(notificationSummary?.open);
      const unread = notificationSummary?.unreadCount ?? 0;
      notifBtn.setAttribute("aria-expanded", String(open));
      notifBtn.setAttribute("aria-pressed", String(open));
      notifBtn.setAttribute(
        "aria-label",
        unread > 0
          ? tr("sky.chrome.notificationsUnreadAria", "消息中心（{count} 条未读）", { count: unread })
          : open
            ? tr("sky.chrome.notificationsHideAria", "收起消息中心")
            : tr("sky.chrome.notificationsOpenAria", "打开消息中心"),
      );
      notifBtn.title = open
        ? tr("sky.chrome.notificationsHideTitle", "收起消息中心")
        : tr("sky.chrome.notificationsOpenTitle", "打开消息中心（客户端重启 / 额度预警 / 系统提醒）");
    }
    if (notifBadge) {
      const badgeText = formatNotificationBadgeCount(notificationSummary?.unreadCount ?? 0);
      notifBadge.hidden = !badgeText;
      notifBadge.textContent = badgeText;
    }
    if (termLabel) termLabel.textContent = tr("sky.chrome.terminalLabel", "终端");
    if (termBtn) {
      const open = Boolean(terminalSummary?.open);
      const externalOnly = bridge?.platform === "win32";
      termBtn.setAttribute("aria-pressed", String(open));
      termBtn.setAttribute(
        "aria-label",
        externalOnly
          ? open
            ? tr("sky.chrome.terminalExternalHideAria", "收起外部终端面板")
            : tr("sky.chrome.terminalExternalOpenAria", "展开外部终端面板")
          : open
            ? tr("sky.chrome.terminalHideAria", "收起内嵌终端面板")
            : tr("sky.chrome.terminalOpenAria", "展开内嵌终端面板"),
      );
      termBtn.title = externalOnly
        ? open
          ? tr("sky.chrome.terminalExternalHideTitle", "收起外部终端面板 (Ctrl+`)")
          : tr("sky.chrome.terminalExternalOpenTitle", "展开外部终端面板 (Ctrl+`)")
        : open
          ? tr("sky.chrome.terminalHideTitle", "收起内嵌终端 (Ctrl+` / ⌘J)")
          : tr("sky.chrome.terminalOpenTitle", "展开内嵌终端 (Ctrl+` / ⌘J)");
    }
    if (termBadge) {
      const count = terminalSummary?.runningCount ?? 0;
      const tuiCount = terminalSummary?.tuiCount ?? 0;
      termBadge.hidden = count <= 0;
      termBadge.textContent = String(count);
      termBadge.classList.toggle("is-tui", tuiCount > 0);
    }
    if (frameLabel) frameLabel.textContent = tr("sky.chrome.frameBorderless", "无边框");
    frameUse?.setAttribute("href", "#i-frame-borderless");
    if (frameBtn) {
      frameBtn.setAttribute("aria-pressed", String(isBorderless));
      frameBtn.setAttribute(
        "aria-label",
        isBorderless
          ? tr("sky.chrome.frameBookAria", "切换回经典书阁边框模式")
          : tr("sky.chrome.frameBorderlessAria", "切换为简洁无边框高屏效模式"),
      );
      frameBtn.title = isBorderless
        ? tr("sky.chrome.frameBookTitle", "切回经典书阁边框（可在「设置 → 外观与手感」随时调整）")
        : tr("sky.chrome.frameBorderlessTitle", "切换简洁无边框（高屏效），释放外框留白（可在设置随时切回）");
    }
    if (themeLabel) themeLabel.textContent = isNight ? tr("sky.chrome.themeDay", "日间") : tr("sky.chrome.themeNight", "夜间");
    themeUse?.setAttribute("href", `#i-${isNight ? "sun" : "moon"}`);
    if (themeBtn) {
      const themeTip = isNight
        ? tr("sky.chrome.themeDayTitle", "切换日间羊皮纸主题")
        : tr("sky.chrome.themeNightTitle", "切换夜间靛墨主题");
      themeBtn.title = themeTip;
      themeBtn.setAttribute("aria-label", themeTip);
    }
  }, [activePageId, tools, locale, resolvedTheme, windowFrame, terminalSummary, notificationSummary, serviceOffline]);

  useEffect(() => {
    const popoutBtn = document.getElementById("btn-popout-tool");
    const notifBtn = document.getElementById("btn-sky-notifications");
    const termBtn = document.getElementById("btn-sky-terminal");
    const frameBtn = document.getElementById("btn-frame-toggle");
    const themeBtn = document.getElementById("btn-sky-theme");
    const onPopout = () => {
      const slot = slotForPageId(activePageRef.current);
      if (slot?.canStandalone && slot.standaloneTarget && isSlotInstalled(slot, toolsRef.current) && bridge) {
        void bridge.invoke("shell.openTool", { pluginId: slot.standaloneTarget }).catch((error) => {
          onError(formatVortexError(error));
        });
      }
    };
    const onNotificationsToggle = () => {
      onToggleNotifications?.();
    };
    const onTerminalToggle = () => {
      onToggleTerminal?.();
    };
    const onFrameToggle = () => {
      const next = windowFrameRef.current === "borderless" ? "book" : "borderless";
      void setPreferences({ windowFrame: next });
    };
    const onThemeToggle = () => {
      const next = theme.mode() === "night" ? "day" : "night";
      void setPreferences({ theme: next });
    };
    popoutBtn?.addEventListener("click", onPopout);
    notifBtn?.addEventListener("click", onNotificationsToggle);
    termBtn?.addEventListener("click", onTerminalToggle);
    frameBtn?.addEventListener("click", onFrameToggle);
    themeBtn?.addEventListener("click", onThemeToggle);
    return () => {
      popoutBtn?.removeEventListener("click", onPopout);
      notifBtn?.removeEventListener("click", onNotificationsToggle);
      termBtn?.removeEventListener("click", onTerminalToggle);
      frameBtn?.removeEventListener("click", onFrameToggle);
      themeBtn?.removeEventListener("click", onThemeToggle);
    };
  }, [bridge, setPreferences, toolsRef, activePageRef, windowFrameRef, onToggleNotifications, onToggleTerminal, onError]);
}

export function FloatingFeedbackOrb({
  visible,
  capturing = false,
  onCapture,
}: {
  visible: boolean;
  capturing?: boolean;
  onCapture: () => void;
}) {
  useUiLocale();
  const saveBarLift = useSaveBarBottomLift(16, 12);
  if (!visible) return null;

  const label = tr("sky.chrome.quickFeedbackLabel", "提反馈");
  const title = capturing
    ? tr("sky.chrome.quickFeedbackCapturing", "正在截取当前页面…")
    : tr("sky.chrome.quickFeedbackTitle", "遇到问题、卡顿或好点子？点击一键截屏提反馈");
  const orbStyle = saveBarLift > 0
    ? ({ "--sp-feedback-orb-lift": `${saveBarLift}px` } as CSSProperties)
    : undefined;

  return (
    <button
      id="btn-sky-feedback-orb"
      type="button"
      className="sky-feedback-orb"
      style={orbStyle}
      data-action="feedback-orb-capture"
      data-save-bar-lift={saveBarLift > 0 ? String(saveBarLift) : undefined}
      title={title}
      aria-label={title}
      aria-busy={capturing || undefined}
      disabled={capturing}
      onClick={onCapture}
    >
      <svg
        className="sky-feedback-orb-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M5 17.5 4.2 20.5l3.4-1.2H17a2.5 2.5 0 0 0 2.5-2.5V7A2.5 2.5 0 0 0 17 4.5H7A2.5 2.5 0 0 0 4.5 7v8c0 .95.2 1.8.5 2.5Z" />
        <path d="M9 10.2h6" />
        <path d="M9 13.8h3.8" />
      </svg>
      <span className="sky-feedback-orb-label">{label}</span>
    </button>
  );
}

export function EmbeddedPlaceholder({
  slot,
  installed,
  hasViews,
  catalogLoading = false,
  loadError,
  onOpenTool,
  onOpenPlugins,
  onRecoverMarket,
  recoveringMarket = false,
  onRetry,
}: {
  slot: ShellBookmarkSlot;
  installed: boolean;
  hasViews: boolean;
  catalogLoading?: boolean;
  loadError?: string;
  onOpenTool: (targetId: string) => void;
  onOpenPlugins: () => void;
  onRecoverMarket?: () => void;
  recoveringMarket?: boolean;
  onRetry?: () => void;
}) {
  useUiLocale();
  const title = slotTitle(slot);
  const desc = slotDescription(slot);
  const isMarketSlot = slot.pageId === "market";

  return (
    <div className="hikoo-embed-placeholder">
      <div className="hikoo-embed-placeholder-inner">
        {catalogLoading ? (
          <div
            className="sp-skeleton"
            role="status"
            aria-busy="true"
            aria-label={tr("sky.chrome.loadingPage", "正在载入书页…")}
            data-loading="true"
          >
            {SKELETON_LINES.map((kind, idx) => (
              <span key={idx} className={`sp-skeleton-line${kind ? ` is-${kind}` : ""}`} />
            ))}
          </div>
        ) : !installed ? (
          isMarketSlot ? (
            <EmptyState
              center
              title={tr("sky.chrome.marketUnavailableTitle", "「插件与市场」中心暂不可用")}
              text={tr("sky.chrome.marketRecoverDesc", "核心市场插件未加载或安装异常，可直接恢复随壳内置版本后重试。")}
              actions={
                <>
                  {onRecoverMarket && (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="recover-bundled-market"
                      busy={recoveringMarket}
                      onClick={onRecoverMarket}
                    >
                      {tr("sky.chrome.restoreBundledMarket", "恢复随壳内置市场")}
                    </Button>
                  )}
                  {onRetry && (
                    <Button size="small" disabled={recoveringMarket} onClick={onRetry}>
                      {tr("sky.chrome.reload", "重新载入")}
                    </Button>
                  )}
                </>
              }
            />
          ) : (
            <EmptyState
              center
              title={tr("sky.chrome.notInstalledTitle", "尚未安装「{title}」", { title })}
              text={desc}
              actions={
                <Button size="small" variant="primary" onClick={onOpenPlugins}>
                  {tr("sky.chrome.installInPlugins", "前往插件与市场安装")}
                </Button>
              }
            />
          )
        ) : !hasViews ? (
          <EmptyState
            center
            title={title}
            text={tr("sky.chrome.desktopOnly", "嵌入视图需要在 Hikoo 桌面壳内运行。")}
          />
        ) : loadError ? (
          <Notice
            tone="error"
            title={tr("sky.chrome.loadFailed", "无法加载插件页面")}
            text={loadError}
            actions={
              <>
                {onRetry && (
                  <Button size="small" variant="primary" disabled={recoveringMarket} onClick={onRetry}>
                    {tr("sky.chrome.reload", "重新载入")}
                  </Button>
                )}
                {isMarketSlot && onRecoverMarket && (
                  <Button
                    size="small"
                    data-action="recover-bundled-market"
                    busy={recoveringMarket}
                    onClick={onRecoverMarket}
                  >
                    {tr("sky.chrome.restoreBundledMarket", "恢复随壳内置市场")}
                  </Button>
                )}
                {slot.canStandalone && slot.standaloneTarget && (
                  <Button size="small" onClick={() => onOpenTool(slot.standaloneTarget!)}>
                    {tr("sky.chrome.tryStandalone", "尝试独立窗口打开")}
                  </Button>
                )}
              </>
            }
          />
        ) : (
          <div
            className="sp-skeleton"
            role="status"
            aria-label={tr("sky.chrome.loadingPage", "正在载入书页…")}
          >
            {SKELETON_LINES.map((kind, idx) => (
              <span key={idx} className={`sp-skeleton-line${kind ? ` is-${kind}` : ""}`} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
