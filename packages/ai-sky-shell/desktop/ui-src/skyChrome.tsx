import { useEffect, useState } from "react";
import { supportsEmbeddedTerminal, type UiBridge, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { theme, tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  EmptyState,
  formatNotificationBadgeCount,
  formatVortexError,
  Notice,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { TerminalDockSummary } from "./TerminalDock.js";
import {
  fullPageTitle,
  isSlotInstalled,
  resolveMarketRecoveryPlan,
  slotDescription,
  slotForPageId,
  slotTitle,
  toolForSlot,
  type MarketRecoveryPlan,
  type PluginInventoryItem,
  type ShellBookmarkSlot,
  type ToolEntry,
} from "./types.js";

const SKELETON_LINES = ["title", "", "mid", "", "short"];

export type SkyUpdateChromeSummary =
  | {
      kind?: "desktop";
      status: "update-available" | "update-required";
      version: string;
      downloadState: "idle" | "downloading" | "verified" | "error";
      downloadedBytes: number;
      totalBytes: number;
      installState: "idle" | "installing" | "error";
      canAutoInstall?: boolean;
      installFormat?: string;
      manualChannelUpgradeOnly?: boolean;
    }
  | {
      kind: "plugin-hot-update";
      phase: "ready" | "queued" | "applying" | "rollback";
      count: number;
      summary: string;
    }
  | {
      kind: "market-subtle";
      count: number;
    }
  | {
      kind: "host-mcp-subtle";
      count: number;
    }
  | {
      kind: "unofficial-build";
      marketCount: number;
    };

export function computeUpdateDownloadPercent(downloadedBytes: number, totalBytes: number): number | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  if (!Number.isFinite(downloadedBytes) || downloadedBytes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)));
}

export function formatAppVersionTag(version?: string | null): string {
  if (typeof version !== "string") return "";
  const cleaned = version.trim().replace(/^v+/i, "").trim();
  if (!cleaned || /^(?:undefined|null)$/i.test(cleaned)) return "";
  return `v${cleaned}`;
}

export function useSkyChrome({
  activePageId,
  activePageRef,
  tools,
  toolsRef,
  locale,
  appVersion,
  resolvedTheme,
  windowFrame,
  windowFrameRef,
  bridge,
  setPreferences,
  terminalSummary,
  notificationSummary,
  updateSummary = null,
  updateCenterOpen = false,
  serviceOffline = false,
  nativeWindowControls = true,
  onToggleNotifications,
  onToggleTerminal,
  onUpdateAction,
  onError,
}: {
  activePageId: string;
  activePageRef: { current: string };
  tools: readonly ToolEntry[];
  toolsRef: { current: readonly ToolEntry[] };
  locale: string;
  appVersion?: string;
  resolvedTheme: "day" | "night";
  windowFrame: "book" | "borderless";
  windowFrameRef: { current: "book" | "borderless" };
  bridge: UiBridge | null;
  setPreferences: (patch: Partial<UiPreferences>) => Promise<UiPreferences>;
  terminalSummary?: TerminalDockSummary;
  notificationSummary?: { open: boolean; unreadCount: number };
  updateSummary?: SkyUpdateChromeSummary | null;
  updateCenterOpen?: boolean;
  /** True while the shell has lost its connection to the background service and is retrying. */
  serviceOffline?: boolean;
  nativeWindowControls?: boolean;
  onToggleNotifications?: () => void;
  onToggleTerminal?: () => void;
  onUpdateAction?: () => void;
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
    const updateBtn = document.getElementById("btn-sky-update") as HTMLButtonElement | null;
    const updateLabelFull = document.getElementById("sky-update-label-full");
    const updateLabelShort = document.getElementById("sky-update-label-short");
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

    const versionTag = formatAppVersionTag(appVersion);
    document.title = versionTag
      ? tr("sky.chrome.documentTitleWithVersion", "Hikoo {version} · 如AI所书", { version: versionTag })
      : tr("sky.chrome.documentTitle", "如AI所书 · As AI Has Written");
    if (appEl) {
      appEl.textContent = versionTag
        ? tr("sky.chrome.appLabelWithVersion", "HIKOO {version} · 如AI所书", { version: versionTag })
        : tr("sky.chrome.appLabel", "HIKOO · 如AI所书");
    }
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
      nativeWindowControls &&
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
    if (updateBtn) {
      if (!updateSummary || !nativeWindowControls) {
        updateBtn.hidden = true;
        updateBtn.setAttribute("hidden", "");
        updateBtn.disabled = false;
        updateBtn.removeAttribute("disabled");
        updateBtn.removeAttribute("data-update-phase");
        updateBtn.removeAttribute("data-update-kind");
        updateBtn.removeAttribute("data-update-tier");
        updateBtn.setAttribute("aria-expanded", "false");
        updateBtn.setAttribute("aria-busy", "false");
        updateBtn.classList.remove(
          "is-available",
          "is-required",
          "is-downloading",
          "is-ready",
          "is-installing",
          "is-error",
          "is-hot-update",
          "is-market-subtle",
          "is-host-mcp-subtle",
          "is-unofficial",
        );
      } else if (updateSummary.kind === "unofficial-build") {
        const count = Math.max(0, updateSummary.marketCount);
        const fullText = count > 0
          ? tr("sky.update.pillUnofficialWithMarket", "非官方版本 · {count} 项扩展更新", { count })
          : tr("sky.update.pillUnofficial", "非官方版本 · 安全提示");
        const shortText = count > 0
          ? tr("sky.update.pillUnofficialWithMarketShort", "非官方 · {count}", { count })
          : tr("sky.update.pillUnofficialShort", "非官方版");
        const titleText = count > 0
          ? tr(
              "sky.update.pillUnofficialWithMarketTitle",
              "当前为非官方构建，另有 {count} 项市场已装扩展可更新；点击打开更新中心",
              { count },
            )
          : tr(
              "sky.update.pillUnofficialTitle",
              "当前为非官方构建，无法自动更新；点击打开更新中心查看安全警示与官方仓库",
            );
        updateBtn.hidden = false;
        updateBtn.removeAttribute("hidden");
        updateBtn.disabled = false;
        updateBtn.removeAttribute("disabled");
        updateBtn.setAttribute("data-update-kind", "unofficial-build");
        updateBtn.setAttribute("data-update-tier", "medium");
        updateBtn.setAttribute("data-update-phase", "unofficial");
        updateBtn.setAttribute("aria-haspopup", "dialog");
        updateBtn.setAttribute("aria-expanded", String(updateCenterOpen));
        updateBtn.setAttribute("aria-busy", "false");
        updateBtn.setAttribute("aria-label", fullText);
        updateBtn.title = titleText;
        updateBtn.classList.toggle("is-available", false);
        updateBtn.classList.toggle("is-required", false);
        updateBtn.classList.toggle("is-downloading", false);
        updateBtn.classList.toggle("is-ready", false);
        updateBtn.classList.toggle("is-installing", false);
        updateBtn.classList.toggle("is-error", false);
        updateBtn.classList.toggle("is-hot-update", false);
        updateBtn.classList.toggle("is-market-subtle", false);
        updateBtn.classList.toggle("is-host-mcp-subtle", false);
        updateBtn.classList.toggle("is-unofficial", true);
        if (updateLabelFull) updateLabelFull.textContent = fullText;
        if (updateLabelShort) updateLabelShort.textContent = shortText;
      } else if (updateSummary.kind === "host-mcp-subtle") {
        const count = Math.max(1, updateSummary.count);
        const fullText = count > 1
          ? tr("sky.updateCenter.pillHostMcpMulti", "宿主 MCP 待刷新 · {count}", { count })
          : tr("sky.updateCenter.pillHostMcpSingle", "宿主 MCP 待刷新");
        const shortText = count > 1
          ? tr("sky.updateCenter.pillHostMcpMultiShort", "MCP · {count}", { count })
          : tr("sky.updateCenter.pillHostMcpSingleShort", "宿主 MCP");
        const titleText = count > 1
          ? tr(
              "sky.updateCenter.pillHostMcpTitleMulti",
              "有 {count} 个运行中的桌面宿主 MCP 需要刷新对齐，点击打开更新中心",
              { count },
            )
          : tr(
              "sky.updateCenter.pillHostMcpTitleSingle",
              "运行中的桌面宿主 MCP 需要刷新对齐，点击打开更新中心",
            );
        updateBtn.hidden = false;
        updateBtn.removeAttribute("hidden");
        updateBtn.disabled = false;
        updateBtn.removeAttribute("disabled");
        updateBtn.setAttribute("data-update-kind", "host-mcp-subtle");
        updateBtn.setAttribute("data-update-tier", "subtle");
        updateBtn.setAttribute("data-update-phase", "host-mcp");
        updateBtn.setAttribute("aria-haspopup", "dialog");
        updateBtn.setAttribute("aria-expanded", String(updateCenterOpen));
        updateBtn.setAttribute("aria-busy", "false");
        updateBtn.setAttribute("aria-label", fullText);
        updateBtn.title = titleText;
        updateBtn.classList.toggle("is-available", false);
        updateBtn.classList.toggle("is-required", false);
        updateBtn.classList.toggle("is-downloading", false);
        updateBtn.classList.toggle("is-ready", false);
        updateBtn.classList.toggle("is-installing", false);
        updateBtn.classList.toggle("is-error", false);
        updateBtn.classList.toggle("is-hot-update", false);
        updateBtn.classList.toggle("is-market-subtle", false);
        updateBtn.classList.toggle("is-host-mcp-subtle", true);
        updateBtn.classList.toggle("is-unofficial", false);
        if (updateLabelFull) updateLabelFull.textContent = fullText;
        if (updateLabelShort) updateLabelShort.textContent = shortText;
      } else if (updateSummary.kind === "market-subtle") {
        const count = Math.max(1, updateSummary.count);
        const fullText = tr("sky.updateCenter.pillMarketSubtle", "更新 · {count}", { count });
        const shortText = tr("sky.updateCenter.pillMarketSubtleShort", "更新 {count}", { count });
        const titleText = tr(
          "sky.updateCenter.pillMarketSubtleTitle",
          "有 {count} 项市场已装扩展可更新，点击打开更新中心",
          { count },
        );
        updateBtn.hidden = false;
        updateBtn.removeAttribute("hidden");
        updateBtn.disabled = false;
        updateBtn.removeAttribute("disabled");
        updateBtn.setAttribute("data-update-kind", "market-subtle");
        updateBtn.setAttribute("data-update-tier", "subtle");
        updateBtn.setAttribute("data-update-phase", "market");
        updateBtn.setAttribute("aria-haspopup", "dialog");
        updateBtn.setAttribute("aria-expanded", String(updateCenterOpen));
        updateBtn.setAttribute("aria-busy", "false");
        updateBtn.setAttribute("aria-label", fullText);
        updateBtn.title = titleText;
        updateBtn.classList.toggle("is-available", false);
        updateBtn.classList.toggle("is-required", false);
        updateBtn.classList.toggle("is-downloading", false);
        updateBtn.classList.toggle("is-ready", false);
        updateBtn.classList.toggle("is-installing", false);
        updateBtn.classList.toggle("is-error", false);
        updateBtn.classList.toggle("is-hot-update", false);
        updateBtn.classList.toggle("is-market-subtle", true);
        updateBtn.classList.toggle("is-host-mcp-subtle", false);
        updateBtn.classList.toggle("is-unofficial", false);
        if (updateLabelFull) updateLabelFull.textContent = fullText;
        if (updateLabelShort) updateLabelShort.textContent = shortText;
      } else if (updateSummary.kind === "plugin-hot-update") {
        let phase: "ready" | "downloading" | "installing" | "available";
        let fullText: string;
        let shortText: string;
        let titleText: string;
        if (updateSummary.phase === "rollback") {
          phase = "available";
          fullText = tr("sky.updateCenter.pillRollback", "插件已自动回退 · 查看");
          shortText = tr("sky.updateCenter.pillRollbackShort", "已回退");
          titleText = tr("sky.updateCenter.pillRollbackTitle", "官方插件热更新触发自动回退，点击打开更新中心查看详情");
        } else if (updateSummary.phase === "applying") {
          phase = "installing";
          fullText = tr("sky.hotUpdate.pillApplying", "正在应用插件热更新…");
          shortText = tr("sky.hotUpdate.pillApplyingShort", "应用中…");
          titleText = fullText;
        } else if (updateSummary.phase === "queued") {
          phase = "downloading";
          fullText = tr("sky.hotUpdate.pillQueued", "热更新已排队 · 空闲后生效");
          shortText = tr("sky.hotUpdate.pillQueuedShort", "等待生效");
          titleText = tr(
            "sky.hotUpdate.pillQueuedTitle",
            "已准备应用插件热更新，待当前回合结束或保存草稿后自动生效（点击查看详情）",
          );
        } else {
          phase = "ready";
          fullText = updateSummary.count > 1
            ? tr("sky.hotUpdate.pillReadyCount", "{count} 项插件热更新就绪 · 点击应用", { count: updateSummary.count })
            : tr("sky.hotUpdate.pillReady", "有插件热更新就绪 · 点击应用");
          shortText = tr("sky.hotUpdate.pillReadyShort", "应用热更新");
          titleText = tr(
            "sky.hotUpdate.pillReadyTitle",
            "官方插件热更新已校验就绪（{summary}），点击应用，无需重启应用",
            { summary: updateSummary.summary },
          );
        }
        const busy = updateSummary.phase === "applying";
        updateBtn.hidden = false;
        updateBtn.removeAttribute("hidden");
        updateBtn.disabled = false;
        updateBtn.removeAttribute("disabled");
        updateBtn.setAttribute("data-update-kind", "plugin-hot-update");
        updateBtn.setAttribute("data-update-tier", "medium");
        updateBtn.setAttribute("data-update-phase", phase);
        updateBtn.setAttribute("aria-haspopup", "dialog");
        updateBtn.setAttribute("aria-expanded", String(updateCenterOpen));
        updateBtn.setAttribute("aria-busy", String(busy));
        updateBtn.setAttribute("aria-label", fullText);
        updateBtn.title = titleText;
        updateBtn.classList.toggle("is-available", phase === "available");
        updateBtn.classList.toggle("is-required", false);
        updateBtn.classList.toggle("is-downloading", phase === "downloading");
        updateBtn.classList.toggle("is-ready", phase === "ready");
        updateBtn.classList.toggle("is-installing", phase === "installing");
        updateBtn.classList.toggle("is-error", false);
        updateBtn.classList.toggle("is-hot-update", true);
        updateBtn.classList.toggle("is-market-subtle", false);
        updateBtn.classList.toggle("is-host-mcp-subtle", false);
        updateBtn.classList.toggle("is-unofficial", false);
        if (updateLabelFull) updateLabelFull.textContent = fullText;
        if (updateLabelShort) updateLabelShort.textContent = shortText;
      } else {
        updateBtn.setAttribute("data-update-kind", "desktop");
        updateBtn.setAttribute("data-update-tier", "strong");
        const ver = updateSummary.version.replace(/^v/i, "");
        const isRequired = updateSummary.status === "update-required";
        const isManualChannel = Boolean(updateSummary.manualChannelUpgradeOnly);
        const isError = updateSummary.downloadState === "error" || updateSummary.installState === "error";
        const isInstalling = updateSummary.installState === "installing";
        const isReady = !isError && !isInstalling && updateSummary.downloadState === "verified";
        const isDownloading = !isError && !isInstalling && updateSummary.downloadState === "downloading";
        const pct = computeUpdateDownloadPercent(updateSummary.downloadedBytes, updateSummary.totalBytes);

        let phase: "available" | "required" | "downloading" | "ready" | "installing" | "error";
        let fullText: string;
        let shortText: string;
        let titleText: string;

        if (isManualChannel) {
          phase = isRequired ? "required" : "available";
          fullText = isRequired
            ? tr("sky.update.pillManualChannelRequired", "强制更新 v{version} · 查看升级指引", { version: ver })
            : tr("sky.update.pillManualChannel", "发现新版本 v{version} · 查看升级指引", { version: ver });
          shortText = isRequired
            ? tr("sky.update.pillRequiredShort", "强制更新 v{version}", { version: ver })
            : tr("sky.update.pillAvailableShort", "更新 v{version}", { version: ver });
          titleText = tr("sky.update.pillManualChannelTitle", "点击前往「设置 → 系统与更新」查看原渠道升级指引（v{version}）", {
            version: ver,
          });
        } else if (isError) {
          phase = "error";
          fullText = tr("sky.update.pillError", "更新失败 · 查看详情");
          shortText = tr("sky.update.pillErrorShort", "更新失败");
          titleText = tr("sky.update.pillErrorTitle", "更新失败，点击前往「设置 → 系统与更新」查看详情并重试");
        } else if (isInstalling) {
          phase = "installing";
          fullText = updateSummary.canAutoInstall
            ? tr("sky.update.pillInstalling", "正在安装…")
            : tr("sky.update.pillOpening", "正在打开…");
          shortText = fullText;
          titleText = fullText;
        } else if (isReady) {
          phase = "ready";
          if (updateSummary.canAutoInstall) {
            fullText = tr("sky.update.pillRestart", "重启更新");
            shortText = tr("sky.update.pillRestartShort", "重启更新");
            titleText = tr("sky.update.pillRestartTitle", "Hikoo v{version} 已校验完成，点击立即重启更新", { version: ver });
          } else if (updateSummary.installFormat === "tar.gz") {
            fullText = tr("sky.update.pillOpenArchive", "打开更新包 · 运行 install.sh");
            shortText = tr("sky.update.pillOpenInstallerShort", "打开安装包");
            titleText = tr(
              "sky.update.pillOpenArchiveTitle",
              "Hikoo v{version} 更新包已校验完成，点击打开压缩包并退出，请解压后运行 install.sh 原地升级",
              { version: ver },
            );
          } else {
            fullText = tr("sky.update.pillOpenInstaller", "打开安装包");
            shortText = tr("sky.update.pillOpenInstallerShort", "打开安装包");
            titleText = tr(
              "sky.update.pillOpenInstallerTitle",
              "Hikoo v{version} 已校验完成，点击打开安装包并退出完成升级",
              { version: ver },
            );
          }
        } else if (isDownloading) {
          phase = "downloading";
          fullText = pct !== null
            ? tr("sky.update.pillDownloadingPct", "下载中 {percent}%", { percent: pct })
            : tr("sky.update.pillDownloading", "下载中…");
          shortText = pct !== null
            ? tr("sky.update.pillDownloadingPctShort", "下载中 {percent}%", { percent: pct })
            : tr("sky.update.pillDownloading", "下载中…");
          titleText = tr("sky.update.pillDownloadingTitle", "正在后台下载并校验 Hikoo v{version}，完成后可一键重启更新", { version: ver });
        } else {
          phase = isRequired ? "required" : "available";
          fullText = isRequired
            ? tr("sky.update.pillRequired", "强制更新 v{version} · 立即更新", { version: ver })
            : tr("sky.update.pillAvailable", "发现新版本 v{version} · 立即更新", { version: ver });
          shortText = isRequired
            ? tr("sky.update.pillRequiredShort", "强制更新 v{version}", { version: ver })
            : tr("sky.update.pillAvailableShort", "更新 v{version}", { version: ver });
          titleText = isRequired
            ? tr("sky.update.pillRequiredTitle", "当前版本低于最低兼容要求，点击立即更新至 Hikoo v{version}", { version: ver })
            : tr("sky.update.pillAvailableTitle", "点击立即下载并校验 Hikoo v{version}", { version: ver });
        }

        const busy = !isManualChannel && (isDownloading || isInstalling);
        updateBtn.hidden = false;
        updateBtn.removeAttribute("hidden");
        updateBtn.disabled = false;
        updateBtn.removeAttribute("disabled");
        updateBtn.setAttribute("data-update-phase", phase);
        updateBtn.setAttribute("aria-haspopup", "dialog");
        updateBtn.setAttribute("aria-expanded", String(updateCenterOpen));
        updateBtn.setAttribute("aria-busy", String(busy));
        updateBtn.setAttribute("aria-label", fullText);
        updateBtn.title = titleText;
        updateBtn.classList.toggle("is-available", phase === "available");
        updateBtn.classList.toggle("is-required", phase === "required");
        updateBtn.classList.toggle("is-downloading", phase === "downloading");
        updateBtn.classList.toggle("is-ready", phase === "ready");
        updateBtn.classList.toggle("is-installing", phase === "installing");
        updateBtn.classList.toggle("is-error", phase === "error");
        updateBtn.classList.toggle("is-hot-update", false);
        updateBtn.classList.toggle("is-market-subtle", false);
        updateBtn.classList.toggle("is-host-mcp-subtle", false);
        updateBtn.classList.toggle("is-unofficial", false);
        if (updateLabelFull) updateLabelFull.textContent = fullText;
        if (updateLabelShort) updateLabelShort.textContent = shortText;
      }
    }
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
      const externalOnly =
        terminalSummary?.embeddedSupported === false ||
        (terminalSummary?.embeddedSupported === undefined && !supportsEmbeddedTerminal(bridge?.platform));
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
    if (frameLabel) {
      frameLabel.textContent = isBorderless
        ? tr("sky.chrome.frameBorderlessOn", "无边框 · 已开")
        : tr("sky.chrome.frameBorderless", "无边框");
    }
    frameUse?.setAttribute("href", "#i-frame-borderless");
    if (frameBtn) {
      frameBtn.setAttribute("aria-pressed", String(isBorderless));
      frameBtn.classList.toggle("is-active", isBorderless);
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
  }, [activePageId, tools, locale, appVersion, resolvedTheme, windowFrame, terminalSummary, notificationSummary, updateSummary, updateCenterOpen, serviceOffline, nativeWindowControls]);

  useEffect(() => {
    const popoutBtn = document.getElementById("btn-popout-tool");
    const updateBtn = document.getElementById("btn-sky-update");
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
    const onUpdateClick = () => {
      onUpdateAction?.();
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
    updateBtn?.addEventListener("click", onUpdateClick);
    notifBtn?.addEventListener("click", onNotificationsToggle);
    termBtn?.addEventListener("click", onTerminalToggle);
    frameBtn?.addEventListener("click", onFrameToggle);
    themeBtn?.addEventListener("click", onThemeToggle);
    return () => {
      popoutBtn?.removeEventListener("click", onPopout);
      updateBtn?.removeEventListener("click", onUpdateClick);
      notifBtn?.removeEventListener("click", onNotificationsToggle);
      termBtn?.removeEventListener("click", onTerminalToggle);
      frameBtn?.removeEventListener("click", onFrameToggle);
      themeBtn?.removeEventListener("click", onThemeToggle);
    };
  }, [bridge, setPreferences, toolsRef, activePageRef, windowFrameRef, onToggleNotifications, onToggleTerminal, onUpdateAction, onError]);
}

export function EmbeddedPlaceholder({
  slot,
  installed,
  hasViews,
  catalogLoading = false,
  loadError,
  marketPlugin,
  availableBundled = false,
  onOpenTool,
  onOpenPlugins,
  onInstallBundled,
  installingBundled = false,
  onRecoverMarket,
  recoveringMarket = false,
  onRetry,
}: {
  slot: ShellBookmarkSlot;
  installed: boolean;
  hasViews: boolean;
  catalogLoading?: boolean;
  loadError?: string;
  marketPlugin?: PluginInventoryItem;
  availableBundled?: boolean;
  onOpenTool: (targetId: string) => void;
  onOpenPlugins: () => void;
  onInstallBundled?: () => void;
  installingBundled?: boolean;
  onRecoverMarket?: (plan: MarketRecoveryPlan) => void;
  recoveringMarket?: boolean;
  onRetry?: () => void;
}) {
  useUiLocale();
  const [confirmingRecovery, setConfirmingRecovery] = useState(false);
  const title = slotTitle(slot);
  const desc = slotDescription(slot);
  const isMarketSlot = slot.pageId === "market";
  const recoveryPlan = isMarketSlot ? resolveMarketRecoveryPlan(marketPlugin) : null;

  useEffect(() => {
    setConfirmingRecovery(false);
  }, [slot.pageId, recoveryPlan?.kind, recoveryPlan?.targetVersion, installed, loadError]);

  const recoveryVersionMeta =
    recoveryPlan?.currentVersion && recoveryPlan?.targetVersion
      ? tr("sky.chrome.marketRecoverVersionMeta", "当前版本：v{current} → 恢复目标：v{target}", {
          current: recoveryPlan.currentVersion,
          target: recoveryPlan.targetVersion,
        })
      : null;

  const recoveryTriggerLabel =
    recoveryPlan?.kind === "rollback" && recoveryPlan.targetVersion
      ? tr("sky.chrome.marketRollbackBtn", "回滚至已验证版本 v{version}", { version: recoveryPlan.targetVersion })
      : recoveryPlan?.kind === "bundled-downgrade" && recoveryPlan.targetVersion
        ? tr("sky.chrome.marketRestoreBundledVersionBtn", "恢复随壳内置市场 (v{version})", { version: recoveryPlan.targetVersion })
        : tr("sky.chrome.restoreBundledMarket", "恢复随壳内置市场");

  const recoveryConfirmText =
    recoveryPlan?.currentVersion && recoveryPlan?.targetVersion
      ? recoveryPlan.kind === "rollback"
        ? tr(
            "sky.chrome.marketRollbackConfirmDesc",
            "确认将「插件与市场」从 v{current} 回滚至已验证历史版本 v{target}？确认后将切换版本并重新载入。",
            { current: recoveryPlan.currentVersion, target: recoveryPlan.targetVersion },
          )
        : tr(
            "sky.chrome.marketBundledDowngradeConfirmDesc",
            "当前无可用历史版本。确认将「插件与市场」从 v{current} 恢复为随壳内置官方版本 v{target}？",
            { current: recoveryPlan.currentVersion, target: recoveryPlan.targetVersion },
          )
      : "";

  const handleRecoveryClick = () => {
    if (!onRecoverMarket || !recoveryPlan || recoveringMarket) return;
    if (recoveryPlan.kind !== "bundled") {
      setConfirmingRecovery(true);
      return;
    }
    onRecoverMarket(recoveryPlan);
  };

  const renderRecoveryConfirmBox = () => {
    if (!confirmingRecovery || !recoveryPlan || recoveryPlan.kind === "bundled" || !onRecoverMarket) return null;
    return (
      <div className="sky-market-recovery-confirm" role="alert">
        <p className="sky-market-recovery-confirm-text">{recoveryConfirmText}</p>
        <div className="sky-market-recovery-confirm-actions">
          <Button
            size="small"
            variant="primary"
            data-action="confirm-recover-market"
            busy={recoveringMarket}
            disabled={recoveringMarket}
            onClick={() => onRecoverMarket(recoveryPlan)}
          >
            {recoveryPlan.kind === "rollback"
              ? tr("sky.chrome.confirmRollbackMarket", "确认回滚")
              : tr("sky.chrome.confirmRestoreMarket", "确认恢复")}
          </Button>
          <Button
            size="small"
            variant="quiet"
            data-action="cancel-recover-market"
            disabled={recoveringMarket}
            onClick={() => setConfirmingRecovery(false)}
          >
            {tr("sky.chrome.cancelRecovery", "取消")}
          </Button>
        </div>
      </div>
    );
  };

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
            <>
              <EmptyState
                center
                title={tr("sky.chrome.marketUnavailableTitle", "「插件与市场」中心暂不可用")}
                text={
                  recoveryVersionMeta
                    ? `${tr("sky.chrome.marketRecoverDesc", "核心市场插件未加载或安装异常，可直接恢复随壳内置版本后重试。")} ${recoveryVersionMeta}`
                    : tr("sky.chrome.marketRecoverDesc", "核心市场插件未加载或安装异常，可直接恢复随壳内置版本后重试。")
                }
                actions={
                  <>
                    {onRecoverMarket && !confirmingRecovery && (
                      <Button
                        size="small"
                        variant="primary"
                        data-action="recover-bundled-market"
                        busy={recoveringMarket}
                        onClick={handleRecoveryClick}
                      >
                        {recoveryTriggerLabel}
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
              {renderRecoveryConfirmBox()}
            </>
          ) : (
            <EmptyState
              center
              title={tr("sky.chrome.notInstalledTitle", "尚未安装「{title}」", { title })}
              text={desc}
              actions={
                <>
                  {availableBundled && onInstallBundled && (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="install-bundled-slot"
                      busy={installingBundled}
                      disabled={installingBundled}
                      onClick={onInstallBundled}
                    >
                      {tr("sky.chrome.installBundledPlugin", "一键安装随壳内置")}
                    </Button>
                  )}
                  <Button
                    size="small"
                    variant={availableBundled && onInstallBundled ? "quiet" : "primary"}
                    disabled={installingBundled}
                    onClick={onOpenPlugins}
                  >
                    {tr("sky.chrome.installInPlugins", "前往插件与市场安装")}
                  </Button>
                </>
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
          <>
            <Notice
              tone="error"
              title={tr("sky.chrome.loadFailed", "无法加载插件页面")}
              text={recoveryVersionMeta ? `${loadError} · ${recoveryVersionMeta}` : loadError}
              actions={
                <>
                  {onRetry && (
                    <Button size="small" variant="primary" disabled={recoveringMarket} onClick={onRetry}>
                      {tr("sky.chrome.reload", "重新载入")}
                    </Button>
                  )}
                  {isMarketSlot && onRecoverMarket && !confirmingRecovery && (
                    <Button
                      size="small"
                      data-action="recover-bundled-market"
                      busy={recoveringMarket}
                      onClick={handleRecoveryClick}
                    >
                      {recoveryTriggerLabel}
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
            {renderRecoveryConfirmBox()}
          </>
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
