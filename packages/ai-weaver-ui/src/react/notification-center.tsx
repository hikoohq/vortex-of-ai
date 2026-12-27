import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  NOTIFICATIONS_CHANGED_EVENT,
  isNativeHarnessAccountId,
  type HarnessAccountSummary,
  type HarnessRecoveryAction,
  type NotificationAction,
  type NotificationCategory,
  type NotificationCenterItem,
  type NotificationCenterSnapshot,
  type ShellNavigatePayload,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { nativeHarnessAccountSlotLabel } from "./account-display.js";
import { useUiBridge, useUiEvent, useUiLocale } from "./bridge.js";
import { Button, EmptyState, StatusBadge } from "./controls.js";
import { dialogStack, ESCAPE_PRIORITY_POPOVER } from "./dialog-stack.js";
import { extractVortexErrorCode, formatVortexError } from "./errors.js";
import { usePaperToast } from "./paper-toast.js";
import {
  formatFreshnessAgo,
  formatQuotaAmount,
  formatQuotaPercent,
  formatQuotaReset,
  isSafeHttpsUrl,
  quotaScopeSourceBadge,
} from "./quota-display.js";
import { formatQuotaWindowLabel } from "./quota-window-labels.js";
import { PaperSegmented, type PaperSegmentedOption } from "./sliding-indicator.js";

export type NotificationFilterCategory = "all" | NotificationCategory;

/** Priority above `ESCAPE_PRIORITY_POPOVER` so 1st Escape cancels restart confirm before outer overlay closes. */
export const NOTIFICATION_CONFIRM_ESCAPE_PRIORITY = ESCAPE_PRIORITY_POPOVER + 1;

export function resolveNotificationConfirmAfterVisibility(
  confirmKey: string | null,
  visible: boolean,
): string | null {
  return visible ? confirmKey : null;
}

export function resolveNotificationEscapeAction(params: {
  confirmKey: string | null;
  busyKey: string | null;
}): "clear-confirm" | "absorb-busy" | "close-panel" {
  if (!params.confirmKey) return "close-panel";
  return params.busyKey ? "absorb-busy" : "clear-confirm";
}

const EMPTY_NOTIFICATION_SNAPSHOT: NotificationCenterSnapshot = Object.freeze({
  items: [],
  unreadCount: 0,
  restartTargets: [],
});

function normalizeSnapshot(raw: NotificationCenterSnapshot): NotificationCenterSnapshot {
  return {
    items: Array.isArray(raw.items) ? raw.items : [],
    unreadCount: typeof raw.unreadCount === "number" ? raw.unreadCount : 0,
    restartTargets: Array.isArray(raw.restartTargets) ? raw.restartTargets : [],
  };
}

function InlineConfirm({
  text,
  ariaLabel,
  busy,
  disabled,
  onConfirm,
  onCancel,
  stopPropagation,
}: {
  text: string;
  ariaLabel?: string;
  busy: boolean;
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  stopPropagation?: boolean;
}) {
  return (
    <div
      className="sp-nc-inline-confirm"
      role="alertdialog"
      aria-label={ariaLabel}
      onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
    >
      <p className="sp-nc-inline-confirm-text">{text}</p>
      <div className="sp-nc-inline-confirm-actions">
        <Button size="small" variant="primary" busy={busy} disabled={disabled} onClick={onConfirm}>
          {tr("shared.notifications.confirmRestartBtn", "确认重启")}
        </Button>
        <Button size="small" variant="quiet" disabled={disabled} onClick={onCancel}>
          {tr("shared.action.cancel", "取消")}
        </Button>
      </div>
    </div>
  );
}

export function formatNotificationBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  return count > 99 ? "99+" : String(Math.floor(count));
}

export function filterNotificationItems(
  items: readonly NotificationCenterItem[],
  category: NotificationFilterCategory,
): NotificationCenterItem[] {
  return items
    .filter((item) => !item.dismissed && (category === "all" || item.category === category))
    .sort((a, b) => {
      if (a.read !== b.read) return a.read ? 1 : -1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
}

export function resolveNotificationActionLabel(
  item: NotificationCenterItem,
  action: NotificationAction,
): string {
  if (action.kind === "recover-harness") {
    return action.action === "reopen-desktop"
      ? tr("shared.notifications.actionRestartNow", "立即重启")
      : tr("shared.notifications.actionReloadMcp", "刷新桥接");
  }
  if (action.kind === "navigate") {
    if (item.category === "quota") {
      return tr("shared.notifications.actionInspectQuota", "前往查看");
    }
    if (item.code === "APP_UPDATE_AVAILABLE" || item.code === "APP_UPDATE_REQUIRED") {
      return tr("shared.notifications.actionGoUpdate", "前往更新");
    }
    if (item.code === "PLUGIN_REVOKED" || item.code === "ADAPTER_LOAD_FAILED") {
      return tr("shared.notifications.actionOpenMarket", "前往插件与市场");
    }
    return action.label?.trim() || tr("shared.notifications.actionOpen", "前往查看");
  }
  if (action.kind === "open-external") {
    if (item.code === "APP_UPDATE_AVAILABLE" || item.code === "APP_UPDATE_REQUIRED") {
      return tr("shared.notifications.actionDownloadPage", "下载页 ↗");
    }
    return action.label?.trim() || tr("shared.notifications.actionOpenLink", "打开链接 ↗");
  }
  return tr("shared.notifications.actionOpen", "查看");
}

export type NotificationAccountRecord = Pick<HarnessAccountSummary, "id" | "isNative"> &
  Partial<Pick<HarnessAccountSummary, "label" | "accountLabel">>;

const RAW_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readableManagedAccountLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function resolveNotificationCopy(
  item: NotificationCenterItem,
  locale?: string,
  nowMs = Date.now(),
  accountsById?: ReadonlyMap<string, NotificationAccountRecord>,
): { title: string; body: string; badgeLabel: string } {
  if (item.category === "client-restart" && item.clientRestart) {
    const { displayName, targetId, currentVersion, targetVersion } = item.clientRestart;
    const name = displayName || targetId;
    const verDetail =
      currentVersion && targetVersion
        ? tr("shared.notifications.restartVersionRange", "（v{from} → v{to}）", {
            from: currentVersion,
            to: targetVersion,
          })
        : targetVersion
          ? tr("shared.notifications.restartVersionSingle", "（v{to}）", { to: targetVersion })
          : "";
    return {
      title: tr("shared.notifications.restartTitle", "检测到「{name}」适配插件已升级", { name }),
      body: tr(
        "shared.notifications.restartBody",
        "「{name}」桥接版本待对齐{versions}，是否重启该客户端以启用新版？重启前需您手动确认。",
        { name, versions: verDetail },
      ),
      badgeLabel: tr("shared.notifications.catRestart", "客户端重启"),
    };
  }

  if (item.category === "quota" && item.quota) {
    const q = item.quota;
    // With a loaded account record, trust `isNative === true` (legacy managed rows that reuse a native-* ID stay managed);
    // without a record (or before the list loads), fall back to the ID prefix so the raw native-* ID never leaks.
    const accountRecord = q.scope === "account" ? accountsById?.get(q.scopeId) : undefined;
    const isNativeAccount =
      q.scope === "account" && (accountRecord ? accountRecord.isNative === true : isNativeHarnessAccountId(q.scopeId));
    const rawName = q.displayName?.trim();
    const name = isNativeAccount
      ? rawName && !isNativeHarnessAccountId(rawName)
        ? rawName
        : nativeHarnessAccountSlotLabel()
      : q.scope === "account"
        ? readableManagedAccountLabel(rawName) ||
          readableManagedAccountLabel(accountRecord?.label) ||
          readableManagedAccountLabel(accountRecord?.accountLabel) ||
          tr("shared.notifications.managedAccountFallback", "托管账号")
        : rawName || q.scopeId;
    const scopeLabel = quotaScopeSourceBadge(q.scope).label;
    const rawWindowKey = q.windowKey?.trim() ?? "";
    const rawWindowLabel = q.windowLabel?.trim() ?? "";
    const isSyntheticBalance = rawWindowKey.toLowerCase() === "balance" && !rawWindowLabel;
    const windowTitle =
      !isSyntheticBalance && (rawWindowKey || rawWindowLabel)
        ? formatQuotaWindowLabel({
            key: rawWindowKey || rawWindowLabel,
            ...(rawWindowLabel ? { label: rawWindowLabel } : {}),
            ...(typeof q.windowMinutes === "number" ? { windowMinutes: q.windowMinutes } : {}),
          })
        : "";
    if (q.state === "reset") {
      return {
        title: tr("shared.notifications.quotaResetTitle", "{name} 额度已重置", { name }),
        body: windowTitle
          ? tr(
              "shared.notifications.quotaResetBody",
              "{scope}「{name}」{window} 额度窗口已恢复可用。",
              { scope: scopeLabel, name, window: ` ${windowTitle}` },
            )
          : tr(
              "shared.notifications.quotaResetBodyNoWindow",
              "{scope}「{name}」额度已恢复可用。",
              { scope: scopeLabel, name },
            ),
        badgeLabel: tr("shared.notifications.catQuota", "额度预警"),
      };
    }
    const parts: string[] = [];
    let metricText = "";
    if (typeof q.remainingPercent === "number" && Number.isFinite(q.remainingPercent)) {
      metricText = tr("shared.notifications.quotaRemainingPct", "{pct}%", {
        pct: formatQuotaPercent(q.remainingPercent),
      });
    } else {
      const amount = formatQuotaAmount(q.remaining, q.limit, q.unit);
      if (amount) {
        metricText = tr("shared.notifications.quotaRemainingAmt", "{amount}", { amount });
      }
    }
    const quotaSegment = [windowTitle, metricText].filter(Boolean).join(" ");
    if (quotaSegment) parts.push(quotaSegment);
    const resetText = formatQuotaReset(q.resetsAt, locale, nowMs, "reset");
    if (resetText) parts.push(resetText);
    const detail = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
    return {
      title:
        q.state === "exhausted"
          ? tr("shared.notifications.quotaExhaustedTitle", "{name} 额度已耗尽", { name })
          : tr("shared.notifications.quotaLowTitle", "{name} 额度偏低", { name }),
      body: tr("shared.notifications.quotaBody", "{scope}「{name}」{window}{detail}", {
        scope: scopeLabel,
        name,
        window: "",
        detail,
      }),
      badgeLabel: tr("shared.notifications.catQuota", "额度预警"),
    };
  }

  if (item.code === "APP_UPDATE_AVAILABLE") {
    const ver = item.fingerprint?.trim();
    return {
      title: ver
        ? tr("shared.notifications.appUpdateTitleVer", "发现 Hikoo 新版本 v{version}", { version: ver })
        : tr("shared.notifications.appUpdateTitle", "发现 Hikoo 新版本"),
      body: tr(
        "shared.notifications.appUpdateBody",
        "可前往「设置 → 系统与更新」下载安装包，经 SHA-256 校验后完成更新。",
      ),
      badgeLabel: tr("shared.notifications.catSystem", "系统"),
    };
  }

  if (item.code === "APP_UPDATE_REQUIRED") {
    const ver = item.fingerprint?.trim();
    return {
      title: ver
        ? tr("shared.notifications.appUpdateReqTitleVer", "Hikoo 需要升级至 v{version}", { version: ver })
        : tr("shared.notifications.appUpdateReqTitle", "Hikoo 需要升级客户端"),
      body: tr(
        "shared.notifications.appUpdateReqBody",
        "当前客户端低于最低兼容版本，请尽快前往设置完成升级。",
      ),
      badgeLabel: tr("shared.notifications.catSystem", "系统"),
    };
  }

  if (item.code === "MACOS_PERMISSION_DENIED") {
    return {
      title: tr("shared.notifications.permDeniedTitle", "缺少关键系统权限"),
      body: tr(
        "shared.notifications.permDeniedBody",
        "请在 macOS 系统设置中授予辅助功能 / 自动化权限后重试。",
      ),
      badgeLabel: tr("shared.notifications.catSystem", "系统"),
    };
  }

  if (item.code === "PLUGIN_REVOKED") {
    const subject = item.body?.trim();
    return {
      title: tr("shared.notifications.pluginRevokedTitle", "社区插件已被安全停用"),
      body: subject
        ? tr("shared.notifications.pluginRevokedBody", "社区插件「{id}」已被安全停用，请前往「插件与市场 → 已安装」核查。", {
            id: subject,
          })
        : tr("shared.notifications.pluginRevokedTitle", "社区插件已被安全停用"),
      badgeLabel: tr("shared.notifications.catSystem", "系统"),
    };
  }

  if (item.code === "ADAPTER_LOAD_FAILED") {
    const subject = item.body?.trim();
    return {
      title: tr("shared.notifications.adapterLoadFailedTitle", "适配器加载异常"),
      body: subject
        ? tr(
            "shared.notifications.adapterLoadFailedBody",
            "适配器「{id}」加载失败，请检查安装状态或前往「插件与市场 → 已安装」修复。",
            { id: subject },
          )
        : tr("shared.notifications.adapterLoadFailedTitle", "适配器加载异常"),
      badgeLabel: tr("shared.notifications.catSystem", "系统"),
    };
  }

  return {
    title: item.title,
    body: item.body,
    badgeLabel: tr("shared.notifications.catSystem", "系统"),
  };
}

export interface NotificationCenterPanelProps {
  /** Whether the panel is currently visible (refreshes on open). */
  visible?: boolean;
  onClose?: () => void;
  onNavigate?: (payload: ShellNavigatePayload) => void;
  onSnapshotChange?: (snapshot: NotificationCenterSnapshot) => void;
}

export function NotificationCenterPanel({
  visible = true,
  onClose,
  onNavigate,
  onSnapshotChange,
}: NotificationCenterPanelProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const [snapshot, setSnapshot] = useState<NotificationCenterSnapshot>(EMPTY_NOTIFICATION_SNAPSHOT);
  const [accountsById, setAccountsById] = useState<ReadonlyMap<string, NotificationAccountRecord>>(
    () => new Map(),
  );
  const [loading, setLoading] = useState(Boolean(bridge));
  const [loaded, setLoaded] = useState(!bridge);
  const [category, setCategory] = useState<NotificationFilterCategory>("all");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [quickRestartOpen, setQuickRestartOpen] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const busyKeyRef = useRef<string | null>(null);
  busyKeyRef.current = busyKey;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const setGlobalError = useCallback(
    (msg: string) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );
  const seqRef = useRef(0);
  const snapshotEpochRef = useRef(0);
  const eventEpochRef = useRef(0);
  const hasSnapshotRef = useRef(false);

  const applySnapshot = useCallback(
    (next: NotificationCenterSnapshot) => {
      hasSnapshotRef.current = true;
      setLoadError(null);
      setSnapshot(next);
      onSnapshotChange?.(next);
    },
    [onSnapshotChange],
  );

  const loadSnapshot = useCallback(async () => {
    if (!bridge) return;
    const seq = ++seqRef.current;
    const loadEpoch = ++snapshotEpochRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [res, accountsRes] = await Promise.allSettled([
        bridge.invoke<NotificationCenterSnapshot>("notifications.list", {}),
        bridge.invoke<{ accounts?: HarnessAccountSummary[] }>("harnessAccounts.list", {}),
      ]);
      if (seq !== seqRef.current) return;
      if (accountsRes.status === "fulfilled" && Array.isArray(accountsRes.value?.accounts)) {
        setAccountsById(
          new Map(
            accountsRes.value.accounts.map((acc) => [
              acc.id,
              {
                id: acc.id,
                isNative: acc.isNative,
                ...(acc.label ? { label: acc.label } : {}),
                ...(acc.accountLabel ? { accountLabel: acc.accountLabel } : {}),
              },
            ]),
          ),
        );
      }
      if (loadEpoch < eventEpochRef.current) {
        return;
      }
      if (res.status === "fulfilled" && res.value) {
        applySnapshot(normalizeSnapshot(res.value));
        setGlobalError("");
        return;
      }
      const err = res.status === "rejected" ? res.reason : null;
      const errCode = extractVortexErrorCode(err);
      if (errCode === "NOT_FOUND" || errCode === "NOT_SUPPORTED") {
        // Older daemon without notifications.list: treat quietly as empty.
        applySnapshot(EMPTY_NOTIFICATION_SNAPSHOT);
        return;
      }
      const msg = formatVortexError(err);
      if (hasSnapshotRef.current) {
        setGlobalError(msg);
      } else {
        setLoadError(msg);
      }
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
        setLoaded(true);
      }
    }
  }, [bridge, applySnapshot, setGlobalError]);

  useEffect(() => {
    if (visible) void loadSnapshot();
  }, [visible, loadSnapshot]);

  useUiEvent<NotificationCenterSnapshot>(NOTIFICATIONS_CHANGED_EVENT, (payload) => {
    if (!payload || !Array.isArray(payload.items)) return;
    eventEpochRef.current = ++snapshotEpochRef.current;
    setLoaded(true);
    setLoading(false);
    applySnapshot(normalizeSnapshot(payload));
  });

  useUiEvent("throne.reconnected", () => {
    if (visible) void loadSnapshot();
  });

  useUiEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, () => {
    if (visible) void loadSnapshot();
  });

  useEffect(() => {
    if (!visible) setConfirmKey((prev) => resolveNotificationConfirmAfterVisibility(prev, false));
  }, [visible]);

  // Register inline restart confirmation Escape cancellation ahead of outer overlay close
  // (`useOverlayFocusAndEscape` uses `ESCAPE_PRIORITY_POPOVER` in capture phase via `dialogStack`).
  useLayoutEffect(() => {
    if (!visible || !confirmKey) return;
    return dialogStack.registerEscapeInterceptor(
      () => panelRef.current,
      () => {
        if (resolveNotificationEscapeAction({ confirmKey, busyKey: busyKeyRef.current }) === "clear-confirm") {
          setConfirmKey(null);
        }
        return true;
      },
      NOTIFICATION_CONFIRM_ESCAPE_PRIORITY,
    );
  }, [visible, confirmKey]);

  // Standalone fallback Escape close when not wrapped by `useOverlayFocusAndEscape`.
  useLayoutEffect(() => {
    if (!visible || !onClose) return;
    return dialogStack.registerEscapeInterceptor(
      () => panelRef.current,
      () => {
        onCloseRef.current?.();
        return true;
      },
      ESCAPE_PRIORITY_POPOVER - 1,
    );
  }, [visible, Boolean(onClose)]);

  const activeItems = useMemo(
    () => snapshot.items.filter((item) => !item.dismissed),
    [snapshot.items],
  );
  const filteredItems = useMemo(
    () => filterNotificationItems(activeItems, category),
    [activeItems, category],
  );
  const counts = useMemo(() => {
    let restart = 0;
    let quota = 0;
    let system = 0;
    for (const item of activeItems) {
      if (item.category === "client-restart") restart += 1;
      else if (item.category === "quota") quota += 1;
      else system += 1;
    }
    return { all: activeItems.length, restart, quota, system };
  }, [activeItems]);

  const filterOptions = useMemo<readonly PaperSegmentedOption<NotificationFilterCategory>[]>(
    () => [
      { value: "all", label: tr("shared.notifications.filterAll", "全部"), count: counts.all },
      { value: "client-restart", label: tr("shared.notifications.filterRestart", "重启"), count: counts.restart },
      { value: "quota", label: tr("shared.notifications.filterQuota", "额度"), count: counts.quota },
      { value: "system", label: tr("shared.notifications.filterSystem", "系统"), count: counts.system },
    ],
    [locale, counts],
  );

  const handleMarkAllRead = async () => {
    if (!bridge || busyKey || snapshot.unreadCount <= 0) return;
    setBusyKey("mark-all");
    setGlobalError("");
    const mutEpoch = ++snapshotEpochRef.current;
    try {
      const res = await bridge.invoke<NotificationCenterSnapshot>("notifications.markRead", { all: true });
      if (res && Array.isArray(res.items) && mutEpoch >= eventEpochRef.current) {
        eventEpochRef.current = ++snapshotEpochRef.current;
        applySnapshot(normalizeSnapshot(res));
      }
    } catch (err) {
      setGlobalError(formatVortexError(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleMarkOneRead = async (id: string) => {
    if (!bridge) return;
    const mutEpoch = ++snapshotEpochRef.current;
    try {
      const res = await bridge.invoke<NotificationCenterSnapshot>("notifications.markRead", { ids: [id] });
      if (res && Array.isArray(res.items) && mutEpoch >= eventEpochRef.current) {
        eventEpochRef.current = ++snapshotEpochRef.current;
        applySnapshot(normalizeSnapshot(res));
      }
    } catch {
      // Non-blocking read receipt.
    }
  };

  const handleDismiss = async (id: string) => {
    if (!bridge || busyKey) return;
    setBusyKey(`dismiss:${id}`);
    setGlobalError("");
    const mutEpoch = ++snapshotEpochRef.current;
    try {
      const res = await bridge.invoke<NotificationCenterSnapshot>("notifications.dismiss", { id });
      if (res && Array.isArray(res.items) && mutEpoch >= eventEpochRef.current) {
        eventEpochRef.current = ++snapshotEpochRef.current;
        applySnapshot(normalizeSnapshot(res));
      }
    } catch (err) {
      setGlobalError(formatVortexError(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmRecover = async (
    key: string,
    targetId: string,
    action: HarnessRecoveryAction,
    displayName: string,
    harnessId?: string,
  ) => {
    if (!bridge || busyKey) return;
    setBusyKey(key);
    setGlobalError("");
    try {
      const res = await bridge.invoke<{ recovered?: boolean; reason?: string }>("hostMcp.reload", {
        targetId,
        ...(harnessId ? { harnessId } : {}),
        action,
        confirmed: true,
      });
      setConfirmKey(null);
      if (res?.recovered === false) {
        const rawReason = res.reason?.trim();
        toast.push({
          id: `nc-recover-${key}`,
          tone: "warn",
          text:
            rawReason === "busy"
              ? tr("shared.notifications.restartBusy", "同类型客户端正在重启中，请稍候完成后再试。")
              : rawReason ||
                tr("shared.notifications.restartPending", "已拉起「{name}」，正在等待桥接重新对齐…", {
                  name: displayName,
                }),
        });
      } else {
        toast.push({
          id: `nc-recover-${key}`,
          tone: "ok",
          text: tr("shared.notifications.restartDone", "已重启「{name}」并完成对齐。", {
            name: displayName,
          }),
        });
      }
      await loadSnapshot();
    } catch (err) {
      toast.push({ id: `nc-recover-${key}`, tone: "error", text: formatVortexError(err) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleNavigateAction = async (item: NotificationCenterItem, payload: ShellNavigatePayload) => {
    if (!item.read) void handleMarkOneRead(item.id);
    const resolvedPayload: ShellNavigatePayload =
      payload.pageId === "settings" &&
      payload.tab === "general" &&
      (item.code === "APP_UPDATE_AVAILABLE" ||
        item.code === "APP_UPDATE_REQUIRED" ||
        item.code === "MACOS_PERMISSION_DENIED")
        ? { ...payload, tab: "system" }
        : payload;
    if (onNavigate) {
      onNavigate(resolvedPayload);
    } else if (bridge) {
      await bridge.invoke("shell.navigate", resolvedPayload as Record<string, unknown>).catch((err) => {
        setGlobalError(formatVortexError(err));
      });
    }
    onClose?.();
  };

  const handleOpenExternalAction = (item: NotificationCenterItem, url: string) => {
    if (!isSafeHttpsUrl(url)) return;
    if (!item.read) void handleMarkOneRead(item.id);
    if (bridge?.openExternal) {
      void bridge.openExternal(url.trim()).catch((err) => setGlobalError(formatVortexError(err)));
    } else if (typeof window !== "undefined") {
      window.open(url.trim(), "_blank", "noopener,noreferrer");
    }
  };

  const nowMs = Date.now();

  return (
    <section
      ref={panelRef}
      className="sp-nc-root"
      role="dialog"
      aria-label={tr("shared.notifications.title", "消息中心")}
      data-notification-center=""
    >
      <header className="sp-nc-head">
        <div className="sp-nc-head-title">
          <h2 className="sp-nc-title">{tr("shared.notifications.title", "消息中心")}</h2>
          {snapshot.unreadCount > 0 && (
            <span className="sp-nc-unread-pill" aria-label={tr("shared.notifications.unreadAria", "{count} 条未读", { count: snapshot.unreadCount })}>
              {formatNotificationBadgeCount(snapshot.unreadCount)}
            </span>
          )}
        </div>
        <div className="sp-nc-head-actions">
          {snapshot.unreadCount > 0 && (
            <Button
              size="small"
              variant="quiet"
              disabled={Boolean(busyKey)}
              busy={busyKey === "mark-all"}
              onClick={() => void handleMarkAllRead()}
            >
              {tr("shared.notifications.markAllRead", "全部已读")}
            </Button>
          )}
          {onClose && (
            <button
              type="button"
              className="sp-nc-close-btn"
              aria-label={tr("shared.notifications.close", "关闭消息中心")}
              title={tr("shared.notifications.closeTitle", "关闭消息中心 (Esc)")}
              onClick={onClose}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
              </svg>
            </button>
          )}
        </div>
      </header>

      <div className="sp-nc-filter-wrap">
        <PaperSegmented
          size="small"
          fullWidth
          overflow="wrap"
          ariaLabel={tr("shared.notifications.filterAria", "按类别筛选消息")}
          options={filterOptions}
          value={category}
          onChange={setCategory}
        />
      </div>

      <div className="sp-nc-list" role="list">
        {((!loaded && Boolean(bridge)) || loading) && activeItems.length === 0 ? (
          <div className="sp-nc-empty">
            <EmptyState
              center
              loading
              loadingText={tr("shared.notifications.loading", "正在读取通知…")}
            />
          </div>
        ) : loadError && activeItems.length === 0 ? (
          <div className="sp-nc-empty">
            <EmptyState
              center
              title={tr("shared.notifications.loadFailedTitle", "读取消息失败")}
              text={loadError}
              actionLabel={tr("shared.error.action.retry", "重试")}
              onAction={() => void loadSnapshot()}
            />
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="sp-nc-empty">
            <EmptyState
              center
              title={tr("shared.notifications.emptyTitle", "暂无待处理消息")}
              text={
                category === "all"
                  ? tr("shared.notifications.emptyAllText", "客户端升级重启、模型额度预警与系统告警将统一汇集于此。")
                  : tr("shared.notifications.emptyFilteredText", "当前分类下暂无未处理提醒。")
              }
              actionLabel={category !== "all" ? tr("shared.notifications.showAll", "查看全部") : undefined}
              onAction={category !== "all" ? () => setCategory("all") : undefined}
            />
          </div>
        ) : (
          filteredItems.map((item) => {
            const copy = resolveNotificationCopy(item, locale, nowMs, accountsById);
            const itemKey = `item:${item.id}`;
            const timeLabel = formatFreshnessAgo(item.updatedAt, nowMs);
            const remainingPct =
              item.quota &&
              item.quota.state !== "reset" &&
              typeof item.quota.remainingPercent === "number" &&
              Number.isFinite(item.quota.remainingPercent)
                ? Math.max(0, Math.min(100, item.quota.remainingPercent))
                : null;
            const actions = item.actions ?? [];
            const confirmAction = actions.find(
              (act): act is Extract<NotificationAction, { kind: "recover-harness" }> =>
                act.kind === "recover-harness" && confirmKey === `${itemKey}:${act.targetId}:${act.action}`,
            );
            const primaryNavigateAction = !confirmAction && actions[0]?.kind === "navigate" ? actions[0] : undefined;
            const tone: "info" | "waiting" | "error" =
              item.severity === "error" ? "error" : item.severity === "warn" ? "waiting" : "info";

            return (
              <article
                key={item.id}
                role="listitem"
                tabIndex={primaryNavigateAction ? 0 : undefined}
                className={`sp-nc-card${item.read ? " is-read" : " is-unread"}${primaryNavigateAction ? " is-clickable" : ""}`}
                data-severity={item.severity}
                data-category={item.category}
                data-clickable={primaryNavigateAction ? "true" : undefined}
                title={
                  primaryNavigateAction
                    ? tr("shared.notifications.clickCardToOpen", "点击前往：{label}", {
                        label: resolveNotificationActionLabel(item, primaryNavigateAction),
                      })
                    : undefined
                }
                onClick={(event) => {
                  const target = event.target as { closest?: (selector: string) => unknown } | null;
                  if (target?.closest?.("button, a, input, select, textarea")) return;
                  if (typeof window !== "undefined" && window.getSelection?.()?.toString().trim()) return;
                  if (primaryNavigateAction) {
                    if (busyKey) return;
                    void handleNavigateAction(item, primaryNavigateAction.payload);
                    return;
                  }
                  if (!item.read) void handleMarkOneRead(item.id);
                }}
                onKeyDown={
                  primaryNavigateAction
                    ? (event) => {
                        if (
                          event.target !== event.currentTarget ||
                          event.defaultPrevented ||
                          event.nativeEvent?.isComposing
                        ) {
                          return;
                        }
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        if (busyKey) return;
                        void handleNavigateAction(item, primaryNavigateAction.payload);
                      }
                    : undefined
                }
              >
                <div className="sp-nc-card-top">
                  <div className="sp-nc-card-meta">
                    {!item.read && (
                      <span
                        className="sp-nc-unread-dot"
                        aria-label={tr("shared.notifications.unreadDot", "未读")}
                      />
                    )}
                    <StatusBadge tone={tone} plain>
                      {copy.badgeLabel}
                    </StatusBadge>
                    {timeLabel && <span className="sp-nc-time">{timeLabel}</span>}
                  </div>
                  <button
                    type="button"
                    className="sp-nc-dismiss-btn"
                    disabled={busyKey === `dismiss:${item.id}`}
                    aria-label={tr("shared.notifications.dismissAria", "忽略此消息")}
                    title={tr("shared.notifications.dismiss", "忽略")}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleDismiss(item.id);
                    }}
                  >
                    {tr("shared.notifications.dismiss", "忽略")}
                  </button>
                </div>

                <h3 className="sp-nc-card-title">{copy.title}</h3>
                <p className="sp-nc-card-body">{copy.body}</p>

                {remainingPct !== null && (
                  <div className="sp-nc-quota-bar" aria-hidden="true">
                    <span
                      className={`sp-nc-quota-fill is-${item.quota?.state === "exhausted" ? "error" : "warn"}`}
                      style={{ transform: `scaleX(${(remainingPct / 100).toFixed(4)})` }}
                    />
                  </div>
                )}

                {confirmAction ? (
                  <InlineConfirm
                    ariaLabel={tr("shared.notifications.confirmRestartAria", "确认重启客户端")}
                    text={tr(
                      "shared.notifications.confirmRestartText",
                      "将关闭并重新打开「{name}」以加载新版桥接，确认立即重启？",
                      { name: item.clientRestart?.displayName || confirmAction.targetId },
                    )}
                    busy={busyKey === itemKey}
                    disabled={Boolean(busyKey)}
                    stopPropagation
                    onConfirm={() =>
                      void handleConfirmRecover(
                        itemKey,
                        confirmAction.targetId,
                        confirmAction.action,
                        item.clientRestart?.displayName || confirmAction.targetId,
                      )
                    }
                    onCancel={() => setConfirmKey(null)}
                  />
                ) : (
                  actions.length > 0 && (
                    <div
                      className="sp-nc-card-actions"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {actions.map((act, idx) => {
                        if (act.kind === "recover-harness") {
                          const actionKey = `${itemKey}:${act.targetId}:${act.action}`;
                          return (
                            <Button
                              key={`${act.kind}:${act.targetId}:${idx}`}
                              size="small"
                              variant="primary"
                              disabled={Boolean(busyKey)}
                              onClick={() => setConfirmKey(actionKey)}
                            >
                              {resolveNotificationActionLabel(item, act)}
                            </Button>
                          );
                        }
                        if (act.kind === "navigate") {
                          return (
                            <Button
                              key={`${act.kind}:${idx}`}
                              size="small"
                              variant={idx === 0 ? "primary" : "default"}
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleNavigateAction(item, act.payload)}
                            >
                              {resolveNotificationActionLabel(item, act)}
                            </Button>
                          );
                        }
                        if (act.kind === "open-external" && isSafeHttpsUrl(act.url)) {
                          return (
                            <Button
                              key={`${act.kind}:${idx}`}
                              size="small"
                              variant="quiet"
                              disabled={Boolean(busyKey)}
                              onClick={() => handleOpenExternalAction(item, act.url)}
                            >
                              {resolveNotificationActionLabel(item, act)}
                            </Button>
                          );
                        }
                        return null;
                      })}
                    </div>
                  )
                )}
              </article>
            );
          })
        )}
      </div>

      {snapshot.restartTargets.length > 0 && (
        <footer className="sp-nc-quick-restart">
          <button
            type="button"
            className="sp-nc-quick-toggle"
            aria-expanded={quickRestartOpen}
            onClick={() =>
              setQuickRestartOpen((prev) => {
                if (prev) {
                  setConfirmKey((key) => (key?.startsWith("target:") ? null : key));
                }
                return !prev;
              })
            }
          >
            <span className="sp-nc-quick-label">
              {tr("shared.notifications.quickRestartTitle", "快速重启外部桌面端")}
              <span className="sp-nc-quick-count">{snapshot.restartTargets.length}</span>
            </span>
            <svg
              className={`sp-nc-chevron${quickRestartOpen ? " is-open" : ""}`}
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path d="m4.5 6.2 3.5 3.6 3.5-3.6" />
            </svg>
          </button>

          {quickRestartOpen && (
            <ul className="sp-nc-target-list">
              {snapshot.restartTargets.map((target) => {
                const key = `target:${target.harnessId}`;
                const confirming = confirmKey === key;
                return (
                  <li key={target.harnessId} className="sp-nc-target-row">
                    <div className="sp-nc-target-head">
                      <div className="sp-nc-target-info">
                        <strong className="sp-nc-target-name">{target.displayName}</strong>
                        {target.stale && (
                          <StatusBadge tone="waiting" plain>
                            {tr("shared.notifications.targetNeedsAlign", "待对齐")}
                          </StatusBadge>
                        )}
                      </div>
                      {!confirming && (
                        <Button
                          size="small"
                          variant={target.stale ? "primary" : "quiet"}
                          disabled={!target.available || Boolean(busyKey)}
                          onClick={() => setConfirmKey(key)}
                        >
                          {tr("shared.notifications.targetRestartBtn", "重启")}
                        </Button>
                      )}
                    </div>

                    {confirming && (
                      <InlineConfirm
                        text={tr("shared.notifications.confirmQuickRestart", "确认关闭并重新打开「{name}」？", {
                          name: target.displayName,
                        })}
                        busy={busyKey === key}
                        disabled={Boolean(busyKey)}
                        onConfirm={() =>
                          void handleConfirmRecover(
                            key,
                            target.targetId,
                            "reopen-desktop",
                            target.displayName,
                            target.harnessId,
                          )
                        }
                        onCancel={() => setConfirmKey(null)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </footer>
      )}
    </section>
  );
}
