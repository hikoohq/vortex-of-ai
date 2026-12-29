import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  type HarnessAccountAuthStatusResult,
  type HarnessAccountPoolRefreshResult,
  type HarnessAccountRecord,
  type HarnessAccountsOrderResult,
  type HarnessAccountSummary,
  type HarnessAuthFlowKind,
  type QuotaGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import {
  AccountAuthDialog,
  formatAccountError,
  formatAccountStatusRefresh,
  harnessAccountStateMeta,
} from "./account-auth-dialog.js";
import {
  formatHarnessAccountDisplayLabel,
  nativeHarnessAccountBadgeLabel,
  nativeHarnessAccountSubtitle,
} from "./account-display.js";
import { ActionMenu } from "./action-menu.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { ConfigSectionCard } from "./config-card.js";
import { HelpTip } from "./help-tip.js";
import { Button, ConfirmDialog, EmptyState, type NoticeTone, type StatusTone } from "./controls.js";
import { usePaperToast } from "./paper-toast.js";
import {
  accountQuotaToDisplaySnapshot,
  buildAccountPoolView,
  formatPoolRefreshNotice,
  poolRefreshSummaryToButtonResult,
  summarizePoolRefreshResults,
  useAccountPoolExpiryClock,
  type PoolRefreshSummary,
} from "./identity-workbench/account-pool-view.js";
import {
  isFreshValidQuotaSnapshot,
  isSnapshotAutoRefreshSkippable,
  QuotaMetricGrid,
  QuotaPoolMatrix,
  resolveAutoRefreshResetsAt,
  SubscriptionExpiryControl,
  useAutoQuotaRefresh,
  type AutoQuotaRefreshTarget,
  type QuotaAutoRefreshTier,
  type QuotaPoolMatrixRow,
} from "./quota-components/index.js";
import { hasSubscriptionMetadataChanged } from "./quota-subscription-model.js";
import {
  classifyManualQuotaRefreshResult,
  formatQuotaRefreshFallback,
  middleTruncateText,
  type QuotaRefreshResult,
} from "./quota-display.js";

type AccountPanelNotice =
  | { tone: NoticeTone; kind: "checkedAll"; count: number }
  | { tone: NoticeTone; kind: "checkedOne"; text: string }
  | { tone: NoticeTone; kind: "reordered" }
  | { tone: NoticeTone; kind: "browserOpened"; label: string; isolated: boolean }
  | { tone: NoticeTone; kind: "poolRefreshed"; summary: PoolRefreshSummary }
  | {
      tone: NoticeTone;
      kind: "renamed" | "loggedOut" | "removed" | "authSuccess" | "setPrimary" | "toggledOn" | "toggledOff";
      label: string;
    }
  | { tone: "error"; kind: "error"; error: unknown };

function renderAccountPanelNotice(notice: AccountPanelNotice, locale: string): string {
  switch (notice.kind) {
    case "checkedAll":
      return tr("shared.harnessAccounts.checkedAllOk", "已刷新 {count} 个账号的实时登录态。", {
        count: notice.count,
      });
    case "checkedOne":
      return notice.text;
    case "reordered":
      return tr("shared.harnessAccounts.reorderedOk", "已更新账号顺序池优先级。");
    case "browserOpened":
      return notice.isolated
        ? tr("shared.harnessAccounts.browserOpened", "已打开账号「{label}」的专属浏览器。", { label: notice.label })
        : tr(
            "shared.harnessAccounts.browserFallback",
            "未检测到支持隔离配置目录的浏览器，已回退系统默认浏览器。",
          );
    case "poolRefreshed":
      return formatPoolRefreshNotice(notice.summary, locale).text;
    case "setPrimary":
      return tr("shared.harnessAccounts.setPrimaryOk", "已将「{label}」设为 #1 优先账号并启用。", {
        label: notice.label,
      });
    case "toggledOn":
      return tr("shared.harnessAccounts.toggledOnOk", "已启用账号「{label}」参与顺序池调度。", {
        label: notice.label,
      });
    case "toggledOff":
      return tr("shared.harnessAccounts.toggledOffOk", "已停用账号「{label}」（不参与顺序池调度）。", {
        label: notice.label,
      });
    case "renamed":
      return tr("shared.harnessAccounts.renamedOk", "已将账号备注更新为「{label}」。", { label: notice.label });
    case "loggedOut":
      return tr("shared.harnessAccounts.loggedOutOk", "已退出账号「{label}」的登录态。", { label: notice.label });
    case "removed":
      return tr("shared.harnessAccounts.removedOk", "已删除官方账号「{label}」。", { label: notice.label });
    case "authSuccess":
      return tr("shared.harnessAccounts.authSuccess", "账号「{label}」已完成登录。", { label: notice.label });
    case "error":
      return formatAccountError(notice.error);
  }
}

/**
 * Returns an existing managed unlogged empty account that should be completed
 * before creating yet another empty unlogged slot.
 */
export function findReusableUnloggedAccount(
  accounts: readonly HarnessAccountSummary[],
): HarnessAccountSummary | null {
  return (
    accounts.find(
      (acc) =>
        acc.isNative !== true &&
        acc.enabled !== false &&
        acc.usedBy.length === 0 &&
        acc.lastAuthState !== "logged-in" &&
        !acc.accountLabel?.trim() &&
        !acc.pendingFlow,
    ) ?? null
  );
}

export interface HarnessAccountsPanelProps {
  harnessId: string;
  targetId: string;
  targetName: string;
  /** Ordered selectable managed login methods for this engine; omit for single-method engines. */
  authMethods?: readonly HarnessAuthFlowKind[];
  accounts: readonly HarnessAccountSummary[];
  loading: boolean;
  /** Whether the panel is currently visible (defaults to true). */
  active?: boolean;
  /** Tier for standalone automatic quota refresh; omit/null when parent manages auto refresh. */
  quotaTier?: QuotaAutoRefreshTier | null;
  onReload: () => Promise<void>;
  onQuotaUpdated?: (accountId: string, snapshot: UnifiedQuotaSnapshot | null) => void;
  onChanged?: () => void;
}

function formatCheckedTime(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export function HarnessAccountsPanel({
  harnessId,
  targetId,
  targetName,
  authMethods,
  accounts,
  loading,
  active = true,
  quotaTier = null,
  onReload,
  onQuotaUpdated,
  onChanged,
}: HarnessAccountsPanelProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const mountedRef = useRef(true);
  const onQuotaUpdatedRef = useRef(onQuotaUpdated);
  onQuotaUpdatedRef.current = onQuotaUpdated;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const toast = usePaperToast();

  const setNotice = (next: AccountPanelNotice | null) => {
    if (!next) return;
    toast.push({ tone: next.tone, text: renderAccountPanelNotice(next, locale) });
  };
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const refreshFeedbackSeqRef = useRef(0);
  const [refreshFeedbackById, setRefreshFeedbackById] = useState<
    Record<string, { seq: number; result: QuotaRefreshResult }>
  >({});
  const recordRefreshFeedback = (accountId: string, result: QuotaRefreshResult) => {
    const seq = ++refreshFeedbackSeqRef.current;
    setRefreshFeedbackById((prev) => ({ ...prev, [accountId]: { seq, result } }));
  };
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [userToggledExpand, setUserToggledExpand] = useState(false);
  const [authDialog, setAuthDialog] = useState<{
    open: boolean;
    account: HarnessAccountSummary | null;
  }>({ open: false, account: null });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmLogout, setConfirmLogout] = useState<HarnessAccountSummary | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<HarnessAccountSummary | null>(null);

  const poolNowMs = useAccountPoolExpiryClock(accounts);
  const poolView = useMemo(
    () => buildAccountPoolView(targetId, accounts, poolNowMs),
    [accounts, poolNowMs, targetId],
  );
  const orderedAccounts = poolView.orderedAccounts;
  const decision = poolView.decision;
  const accountsById = useMemo(() => {
    const map = new Map<string, HarnessAccountSummary>();
    for (const acc of orderedAccounts) map.set(acc.id, acc);
    return map;
  }, [orderedAccounts]);

  const defaultExpandedId = decision.selectedAccountId ?? orderedAccounts[0]?.id ?? null;

  const isRowExpanded = (rowId: string): boolean => {
    if (Object.prototype.hasOwnProperty.call(expandedIds, rowId)) {
      return Boolean(expandedIds[rowId]);
    }
    return !userToggledExpand && rowId === defaultExpandedId;
  };

  const toggleExpandRow = (rowId: string) => {
    setUserToggledExpand(true);
    setExpandedIds((prev) => ({
      ...prev,
      [rowId]: !isRowExpanded(rowId),
    }));
  };

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge || !quotaTier) return [];
    const list: AutoQuotaRefreshTarget[] = [];
    for (const acc of orderedAccounts) {
      if (acc.enabled === false || acc.lastAuthState === "logged-out") continue;
      if (isSnapshotAutoRefreshSkippable(acc.quota)) continue;
      list.push({
        key: `account:${acc.id}`,
        tier: quotaTier,
        checkedAt: acc.quota?.checkedAt ?? null,
        resetsAt: resolveAutoRefreshResetsAt(acc.quota),
        refresh: async () => {
          const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
            scope: "account",
            scopeId: acc.id,
            auto: true,
          });
          const snap = res?.snapshot ?? null;
          if (
            mountedRef.current &&
            snap &&
            (snap.checkedAt !== acc.quota?.checkedAt ||
              snap.state !== acc.quota?.state ||
              hasSubscriptionMetadataChanged(acc.quota, snap))
          ) {
            onQuotaUpdatedRef.current?.(acc.id, snap);
          }
          return snap?.checkedAt ?? null;
        },
      });
    }
    return list;
  }, [bridge, orderedAccounts, quotaTier]);

  const autoQuota = useAutoQuotaRefresh({
    active: active && Boolean(quotaTier),
    targets: autoQuotaTargets,
  });

  const handleRefreshAccountQuota = async (accountId: string): Promise<QuotaRefreshResult> => {
    if (!bridge || busyKey) return "unchanged";
    const prevAccount = accountsById.get(accountId);
    const prevQuota = prevAccount?.quota ?? null;
    const prevCheckedAt = prevQuota?.checkedAt ?? null;
    setBusyKey(`quota:${accountId}`);
    setNotice(null);
    try {
      const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
        scope: "account",
        scopeId: accountId,
      });
      const snap = res?.snapshot ?? null;
      if (snap) {
        onQuotaUpdated?.(accountId, snap);
      }
      if (prevAccount && prevAccount.lastAuthState !== "logged-in" && snap && !snap.errorKind) {
        await onReload();
      }
      const outcome = classifyManualQuotaRefreshResult(snap, prevCheckedAt);
      recordRefreshFeedback(accountId, outcome);
      if (outcome === "refreshed") {
        autoQuota.markRefreshed(`account:${accountId}`);
        return "refreshed";
      }
      setNotice({
        kind: "checkedOne",
        ...formatQuotaRefreshFallback(Boolean(prevQuota) || Boolean(snap?.stale), "harnessAccounts"),
      });
      return outcome;
    } catch (error) {
      recordRefreshFeedback(accountId, "error");
      setNotice({ tone: "error", kind: "error", error });
      throw error;
    } finally {
      setBusyKey(null);
    }
  };

  const handleRefreshAllQuotas = async (): Promise<QuotaRefreshResult> => {
    if (!bridge || busyKey || orderedAccounts.length === 0) return "unchanged";
    const prevCheckedById = new Map(orderedAccounts.map((acc) => [acc.id, acc.quota?.checkedAt ?? null]));
    setBusyKey("quota:all");
    setNotice(null);
    try {
      const hadCachedAccountIds = new Set(orderedAccounts.filter((acc) => Boolean(acc.quota)).map((acc) => acc.id));
      const res = await bridge.invoke<HarnessAccountPoolRefreshResult>("harnessAccounts.pool.refresh", {
        targetId,
      });
      const results = Array.isArray(res?.results) ? res.results : [];
      for (const item of results) {
        if (!item.error && item.snapshot) {
          onQuotaUpdated?.(item.accountId, item.snapshot);
          if (isFreshValidQuotaSnapshot(item.snapshot, prevCheckedById.get(item.accountId) ?? null)) {
            autoQuota.markRefreshed(`account:${item.accountId}`);
          }
        }
      }
      await onReload();
      const summary = summarizePoolRefreshResults(
        results,
        (accountId) => hadCachedAccountIds.has(accountId),
        prevCheckedById,
      );
      const formatted = formatPoolRefreshNotice(summary, locale);
      setNotice({ tone: formatted.tone, kind: "poolRefreshed", summary });
      return poolRefreshSummaryToButtonResult(summary);
    } catch (error) {
      setNotice({ tone: "error", kind: "error", error });
      throw error;
    } finally {
      setBusyKey(null);
    }
  };

  const handleReorderRows = async (accountIds: string[]) => {
    if (!bridge || busyKey || accountIds.length < 2) return;
    setBusyKey("pool:reorder");
    setNotice(null);
    try {
      await bridge.invoke<HarnessAccountsOrderResult>("harnessAccounts.reorder", {
        targetId,
        accountIds,
      });
      await onReload();
      onChanged?.();
      setNotice({ tone: "ok", kind: "reordered" });
    } catch (error) {
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetPrimary = async (accountId: string) => {
    const acc = accountsById.get(accountId);
    if (!bridge || busyKey || !acc) return;
    setBusyKey(`primary:${accountId}`);
    setNotice(null);
    try {
      await bridge.invoke<HarnessAccountsOrderResult>("harnessAccounts.setPrimary", {
        accountId,
      });
      await onReload();
      onChanged?.();
      setNotice({ tone: "ok", kind: "setPrimary", label: formatHarnessAccountDisplayLabel(acc) });
    } catch (error) {
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleEnabled = async (accountId: string, enabled: boolean) => {
    const acc = accountsById.get(accountId);
    if (!bridge || busyKey || !acc) return;
    setBusyKey(`toggle:${accountId}`);
    setNotice(null);
    try {
      await bridge.invoke<HarnessAccountRecord>("harnessAccounts.update", {
        accountId,
        enabled,
      });
      await onReload();
      onChanged?.();
      setNotice({
        tone: "ok",
        kind: enabled ? "toggledOn" : "toggledOff",
        label: formatHarnessAccountDisplayLabel(acc),
      });
    } catch (error) {
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCheckAll = async () => {
    if (!bridge || busyKey || orderedAccounts.length === 0) return;
    setBusyKey("check:all");
    setNotice(null);
    try {
      for (const acc of orderedAccounts) {
        await bridge.invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", {
          accountId: acc.id,
          refresh: true,
          harnessId,
        });
      }
      await onReload();
      setNotice({ tone: "ok", kind: "checkedAll", count: orderedAccounts.length });
    } catch (error) {
      await onReload();
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCheckOne = async (acc: HarnessAccountSummary) => {
    if (!bridge || busyKey) return;
    setBusyKey(`check:${acc.id}`);
    setNotice(null);
    try {
      const res = await bridge.invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", {
        accountId: acc.id,
        refresh: true,
        harnessId,
      });
      await onReload();
      const feedback = formatAccountStatusRefresh(res, formatHarnessAccountDisplayLabel(acc));
      setNotice({
        tone: res.state === "logged-in" ? "ok" : feedback.isError ? "warn" : "info",
        kind: "checkedOne",
        text: feedback.text,
      });
    } catch (error) {
      await onReload();
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenBrowser = async (acc: HarnessAccountSummary) => {
    if (!bridge || busyKey || acc.isNative === true) return;
    setBusyKey(`browser:${acc.id}`);
    setNotice(null);
    try {
      const res = await bridge.invoke<{ isolated?: boolean }>("browsers.open", { accountId: acc.id });
      setNotice({
        tone: res?.isolated === false ? "warn" : "ok",
        kind: "browserOpened",
        label: formatHarnessAccountDisplayLabel(acc),
        isolated: res?.isolated !== false,
      });
    } catch (error) {
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleRenameSubmit = async (event: FormEvent<HTMLFormElement>, acc: HarnessAccountSummary) => {
    event.preventDefault();
    const trimmed = renameDraft.trim();
    if (!bridge || busyKey || !trimmed) return;
    if (trimmed === acc.label) {
      setEditingId(null);
      return;
    }
    setBusyKey(`rename:${acc.id}`);
    setNotice(null);
    try {
      await bridge.invoke<HarnessAccountRecord>("harnessAccounts.update", {
        accountId: acc.id,
        label: trimmed,
      });
      setEditingId(null);
      await onReload();
      onChanged?.();
      setNotice({ tone: "ok", kind: "renamed", label: trimmed });
    } catch (error) {
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleLogoutConfirmed = async (acc: HarnessAccountSummary) => {
    if (!bridge || busyKey) return;
    setBusyKey(`logout:${acc.id}`);
    setNotice(null);
    try {
      await bridge.invoke("harnessAccounts.auth.logout", {
        accountId: acc.id,
        harnessId,
      });
      setConfirmLogout(null);
      await onReload();
      onChanged?.();
      setNotice({ tone: "ok", kind: "loggedOut", label: acc.label });
    } catch (error) {
      setConfirmLogout(null);
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteConfirmed = async (acc: HarnessAccountSummary) => {
    if (!bridge || busyKey) return;
    setBusyKey(`delete:${acc.id}`);
    setNotice(null);
    try {
      await bridge.invoke("harnessAccounts.remove", { accountId: acc.id });
      setConfirmDelete(null);
      await onReload();
      onChanged?.();
      setNotice({ tone: "ok", kind: "removed", label: acc.label });
    } catch (error) {
      setConfirmDelete(null);
      await onReload();
      setNotice({ tone: "error", kind: "error", error });
    } finally {
      setBusyKey(null);
    }
  };

  const poolNotice = useMemo(() => {
    void locale;
    if (orderedAccounts.length === 0) return null;
    if (poolView.statusKind === "all-disabled") {
      return {
        tone: "warn" as NoticeTone,
        text: tr(
          "shared.harnessAccounts.poolNoneEnabledText",
          "所有官方账号均已停用，跟随顺序池的身份将无法自动调度。",
        ),
      };
    }
    if (poolView.statusKind === "auth-required") {
      return {
        tone: "warn" as NoticeTone,
        title: tr("shared.harnessAccounts.poolAuthRequiredTitle", "账号顺序池需先登录"),
        text: tr(
          "shared.harnessAccounts.poolAuthRequiredText",
          "所有已启用账号均未登录或凭据异常，请先完成登录后再参与顺序池调度。",
        ),
      };
    }
    if (poolView.statusKind === "rate-limited") {
      return {
        tone: "warn" as NoticeTone,
        title: tr("shared.harnessAccounts.poolRateLimitedTitle", "账号顺序池处于限流冷却"),
        text: tr(
          "shared.harnessAccounts.poolRateLimitedText",
          "所有已启用账号均处于上游限流冷却中，冷却结束后将自动恢复调度。",
        ),
        ...(decision.earliestResetAt ? { earliestResetAt: decision.earliestResetAt } : {}),
      };
    }
    if (poolView.statusKind === "exhausted") {
      return {
        tone: "error" as NoticeTone,
        title: tr("shared.harnessAccounts.poolExhaustedTitle", "账号顺序池已全部耗尽"),
        text: tr(
          "shared.harnessAccounts.poolExhaustedText",
          "所有已启用账号均已耗尽或处于限流冷却，新会话与下一轮将暂不可用。",
        ),
        ...(decision.earliestResetAt ? { earliestResetAt: decision.earliestResetAt } : {}),
      };
    }
    if (decision.fallbackUsed) {
      return {
        tone: "warn" as NoticeTone,
        title: tr("shared.harnessAccounts.poolPaidTitle", "当前使用付费积分兜底"),
        text: tr(
          "shared.harnessAccounts.poolPaidText",
          "免费订阅窗口已全满，正临时使用付费积分账号；任意免费窗口重置后将自动优先切回。",
        ),
      };
    }
    return null;
  }, [decision.earliestResetAt, decision.fallbackUsed, locale, orderedAccounts.length, poolView.statusKind]);

  const matrixRows = useMemo<QuotaPoolMatrixRow[]>(() => {
    void locale;
    const displayLabelCounts = new Map<string, number>();
    for (const acc of orderedAccounts) {
      if (acc.isNative === true) continue;
      const key = formatHarnessAccountDisplayLabel(acc);
      displayLabelCounts.set(key, (displayLabelCounts.get(key) ?? 0) + 1);
    }
    return orderedAccounts.map((acc, idx) => {
      const isPending = Boolean(acc.pendingFlow);
      const authMeta = harnessAccountStateMeta(acc.lastAuthState, isPending);
      const isActive = decision.selectedAccountId === acc.id;
      const isNative = acc.isNative === true;
      const snapshot = accountQuotaToDisplaySnapshot(acc, acc.poolTier, poolNowMs);
      const displayTitle = formatHarnessAccountDisplayLabel(acc);
      const hasDuplicateTitle = !isNative && (displayLabelCounts.get(displayTitle) ?? 0) > 1;
      const badges: Array<{ label: string; tone?: StatusTone }> = [
        { label: authMeta.label, tone: authMeta.tone },
      ];
      if (acc.usedBy.length > 0) {
        badges.push({
          label: tr("shared.harnessAccounts.usedByLabel", "引用身份（{count}）", {
            count: acc.usedBy.length,
          }),
          tone: "idle",
        });
      }
      const rowSubtitle = isNative
        ? middleTruncateText(nativeHarnessAccountSubtitle(acc), 38)
        : acc.accountLabel
          ? middleTruncateText(acc.accountLabel, 38)
          : hasDuplicateTitle
            ? `#${acc.rank || idx + 1}`
            : undefined;
      return {
        id: acc.id,
        rank: acc.rank || idx + 1,
        title: displayTitle,
        ...(isNative
          ? {
              leadingBadge: { label: nativeHarnessAccountBadgeLabel(), tone: "info" as StatusTone },
              subtitle: rowSubtitle,
            }
          : rowSubtitle
            ? { subtitle: rowSubtitle }
            : {}),
        badges,
        enabled: acc.enabled !== false,
        isPrimary: idx === 0,
        isActive,
        activeReason: isActive
          ? decision.fallbackUsed
            ? tr("shared.harnessAccounts.activePaidBadge", "当前·付费兜底")
            : tr("shared.harnessAccounts.activeFreeBadge", "当前生效")
          : undefined,
        snapshot,
        subscriptionSlot: (
          <SubscriptionExpiryControl
            scope="account"
            scopeId={acc.id}
            subjectName={displayTitle}
            subscriptionExpiresAt={acc.quota?.subscriptionExpiresAt}
            subscriptionOverride={acc.quota?.subscriptionOverride}
            nowMs={poolNowMs}
            variant="compact"
            showShortDate={false}
            onSaved={(nextSnap) => onQuotaUpdatedRef.current?.(acc.id, nextSnap)}
          />
        ),
        canRefresh: acc.enabled !== false && (!isNative || acc.lastAuthState !== "logged-out"),
        refreshing: busyKey === `quota:${acc.id}`,
        refreshFeedback: refreshFeedbackById[acc.id] ?? null,
        expanded: isRowExpanded(acc.id),
      };
    });
  }, [busyKey, decision.fallbackUsed, decision.selectedAccountId, expandedIds, locale, orderedAccounts, poolNowMs, refreshFeedbackById, userToggledExpand]);

  const activeBusyRowId = (() => {
    if (!busyKey) return null;
    const idx = busyKey.indexOf(":");
    if (idx < 0) return null;
    const prefix = busyKey.slice(0, idx);
    const id = busyKey.slice(idx + 1);
    if (id === "all" || id === "reorder") return null;
    return ["quota", "primary", "toggle", "check", "browser", "rename", "logout", "delete"].includes(prefix) ? id : null;
  })();

  const listSep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";

  const handleOpenAddAccount = () => {
    if (loading || authDialog.open) return;
    const reusable = findReusableUnloggedAccount(orderedAccounts);
    if (reusable) {
      toast.push({
        id: "harness-accounts-reuse-empty",
        tone: "info",
        text: tr(
          "shared.harnessAccounts.reuseUnloggedEmpty",
          "已有未登录空账号「{label}」，已为你直接打开登录窗口（避免重复创建空账号）。",
          { label: formatHarnessAccountDisplayLabel(reusable) },
        ),
      });
      setAuthDialog({ open: true, account: reusable });
      return;
    }
    setAuthDialog({ open: true, account: null });
  };

  return (
    <div className="sp-ha-panel">
      <ConfigSectionCard
        title={
          <span className="sp-field-label-row">
            <span>{tr("shared.harnessAccounts.cardTitle", "官方账号池")}</span>
            <HelpTip
              fieldLabel={tr("shared.harnessAccounts.cardTitle", "官方账号池")}
              content={tr(
                "shared.tip.harnessAccounts.pool",
                "按 #1 → #2 → #3 顺序优先选取有免费订阅额度的启用账号，免费窗口全满时再降级付费积分。",
              )}
            />
          </span>
        }
        count={orderedAccounts.length}
        actions={
          <div className="sp-ha-head-actions">
            <Button
              size="small"
              busy={busyKey === "check:all"}
              disabled={Boolean(busyKey) || orderedAccounts.length === 0}
              onClick={() => void handleCheckAll()}
            >
              {tr("shared.harnessAccounts.checkAll", "检查状态")}
            </Button>
            <Button
              size="small"
              variant="primary"
              data-action="harness-account-add"
              disabled={loading || Boolean(busyKey)}
              onClick={handleOpenAddAccount}
            >
              {tr("shared.harnessAccounts.add", "+ 新增账号")}
            </Button>
          </div>
        }
      >
        <QuotaPoolMatrix
          kind="accounts"
          title=""
          strategyLabel={tr("shared.harnessAccounts.poolStrategy", "顺序池 · 优先免费窗口")}
          poolNotice={poolNotice}
          rows={matrixRows}
          loading={loading}
          emptyState={
            <EmptyState
              center
              title={tr("shared.harnessAccounts.emptyTitle", "尚未托管官方账号")}
              text={tr(
                "shared.harnessAccounts.emptyText",
                "新增一个独立托管的官方账号，登录后即可在多个身份中直接复用，互不抢占登录态。",
              )}
              actions={
                <Button
                  size="small"
                  variant="primary"
                  data-action="harness-account-add"
                  disabled={loading || Boolean(busyKey)}
                  onClick={handleOpenAddAccount}
                >
                  {tr("shared.harnessAccounts.add", "+ 新增账号")}
                </Button>
              }
            />
          }
          refreshingAll={busyKey === "quota:all"}
          canRefreshAll={orderedAccounts.some(
            (acc) => acc.enabled !== false && (acc.isNative !== true || acc.lastAuthState !== "logged-out"),
          )}
          onRefreshAll={handleRefreshAllQuotas}
          onRefreshRow={handleRefreshAccountQuota}
          onReorderRows={handleReorderRows}
          onSetPrimary={handleSetPrimary}
          onToggleEnabled={handleToggleEnabled}
          onSelectRow={toggleExpandRow}
          onToggleExpandRow={toggleExpandRow}
          busyRowId={activeBusyRowId}
          mutating={busyKey === "pool:reorder" || busyKey === "check:all" || busyKey === "quota:all"}
          renderRowEditor={(row) => {
            if (editingId !== row.id) return null;
            const acc = accountsById.get(row.id);
            if (!acc) return null;
            return (
              <form className="sp-ha-rename-form" onSubmit={(e) => void handleRenameSubmit(e, acc)}>
                <input
                  className="sp-input sp-ha-rename-input"
                  maxLength={80}
                  value={renameDraft}
                  autoFocus
                  onChange={(e) => setRenameDraft(e.target.value)}
                />
                <Button
                  size="small"
                  variant="primary"
                  type="submit"
                  busy={busyKey === `rename:${acc.id}`}
                  disabled={!renameDraft.trim()}
                >
                  {tr("shared.action.save", "保存")}
                </Button>
                <Button size="small" onClick={() => setEditingId(null)}>
                  {tr("shared.action.cancel", "取消")}
                </Button>
              </form>
            );
          }}
          renderRowActions={(row) => {
            const acc = accountsById.get(row.id);
            if (!acc) return null;
            if (acc.isNative === true) {
              return (
                <Button
                  size="small"
                  variant="quiet"
                  data-action="harness-account-check-status"
                  title={tr("shared.harnessAccounts.nativeCheckOnly", "仅只读检查本机原生登录状态")}
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleCheckOne(acc)}
                >
                  {tr("shared.harnessAccounts.checkOne", "检查状态")}
                </Button>
              );
            }
            const inUse = acc.usedBy.length > 0;
            const usedNames = acc.usedBy.map((u) => u.identityName || u.identityId).join(listSep);
            return (
              <>
                {acc.lastAuthState !== "logged-in" && (
                  <Button
                    size="small"
                    variant="primary"
                    data-action="harness-account-sign-in"
                    disabled={Boolean(busyKey)}
                    onClick={() => setAuthDialog({ open: true, account: acc })}
                  >
                    {tr("shared.harnessAccounts.signIn", "登录")}
                  </Button>
                )}
                <Button
                  size="small"
                  variant="quiet"
                  data-action="harness-account-open-browser"
                  busy={busyKey === `browser:${acc.id}`}
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleOpenBrowser(acc)}
                >
                  {tr("shared.harnessAccounts.openBrowser", "打开浏览器")}
                </Button>
                <ActionMenu
                  ariaLabel={tr("shared.action.more", "更多操作")}
                  disabled={Boolean(busyKey)}
                  items={[
                    {
                      id: "auth",
                      label:
                        acc.lastAuthState === "logged-in"
                          ? tr("shared.harnessAccounts.reSignIn", "重新登录")
                          : tr("shared.harnessAccounts.signIn", "登录"),
                      onSelect: () => setAuthDialog({ open: true, account: acc }),
                    },
                    {
                      id: "check",
                      label: tr("shared.harnessAccounts.checkOne", "检查状态"),
                      onSelect: () => void handleCheckOne(acc),
                    },
                    {
                      id: "rename",
                      label: tr("shared.harnessAccounts.rename", "改名"),
                      onSelect: () => {
                        setEditingId(acc.id);
                        setRenameDraft(acc.label);
                      },
                    },
                    {
                      id: "logout",
                      label: tr("shared.harnessAccounts.signOut", "退出登录"),
                      disabled: acc.lastAuthState === "logged-out",
                      onSelect: () => setConfirmLogout(acc),
                    },
                    {
                      id: "delete",
                      label: inUse
                        ? `${tr("shared.harnessAccounts.delete", "删除")} (${acc.usedBy.length})`
                        : tr("shared.harnessAccounts.delete", "删除"),
                      danger: true,
                      separatorBefore: true,
                      disabled: inUse,
                      description: inUse
                        ? tr("shared.harnessAccounts.inUseTitle", "请先解绑引用此账号的身份：{names}", {
                            names: usedNames,
                          })
                        : undefined,
                      onSelect: () => setConfirmDelete(acc),
                    },
                  ]}
                />
              </>
            );
          }}
          renderRowFooter={(row) => {
            if (!row.expanded) return null;
            const acc = accountsById.get(row.id);
            if (!acc) return null;
            const inUse = acc.usedBy.length > 0;
            const usedNames = acc.usedBy.map((u) => u.identityName || u.identityId).join(listSep);
            const isNative = acc.isNative === true;
            const checkedText = formatCheckedTime(acc.lastCheckedAt, locale);
            const displaySnapshot = accountQuotaToDisplaySnapshot(acc, acc.poolTier, poolNowMs);
            return (
              <div className="sp-ha-row-detail" data-account-detail={acc.id}>
                <QuotaMetricGrid
                  variant="compact"
                  title={formatHarnessAccountDisplayLabel(acc)}
                  subtitle={
                    [
                      isNative
                        ? nativeHarnessAccountSubtitle(acc)
                        : acc.accountLabel
                          ? middleTruncateText(acc.accountLabel, 42)
                          : null,
                      checkedText
                        ? tr("shared.harnessAccounts.lastChecked", "上次检测：{time}", { time: checkedText })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || undefined
                  }
                  snapshot={displaySnapshot}
                  subscriptionTarget={{
                    scope: "account",
                    scopeId: acc.id,
                    subjectName: formatHarnessAccountDisplayLabel(acc),
                    onSaved: (nextSnap) => onQuotaUpdated?.(acc.id, nextSnap),
                  }}
                  showSourceBadge
                  sourceKind={isNative ? "harness" : "account"}
                  unsupportedReason={isNative && acc.lastAuthState === "logged-out" ? "not-queried" : undefined}
                  canRefresh={acc.enabled !== false && (!isNative || acc.lastAuthState !== "logged-out")}
                  refreshing={busyKey === `quota:${acc.id}`}
                  refreshFeedback={refreshFeedbackById[acc.id] ?? null}
                  onRefresh={() => handleRefreshAccountQuota(acc.id)}
                  {...(isNative ? {} : { onRepairAuth: () => setAuthDialog({ open: true, account: acc }) })}
                />
                <div className="sp-ha-usage">
                  {inUse ? (
                    <>
                      <span className="sp-ha-usage-label">
                        {tr("shared.harnessAccounts.usedByLabel", "引用身份（{count}）", {
                          count: acc.usedBy.length,
                        })}
                      </span>
                      <div className="sp-ha-ref-pills">
                        {acc.usedBy.map((ref) => (
                          <span key={ref.identityId} className="sp-ha-ref-pill">
                            <span>{ref.identityName}</span>
                            <span className="sp-mono sp-ha-ref-id">{ref.identityId}</span>
                          </span>
                        ))}
                      </div>
                      <p className="sp-meta sp-ha-inuse-note">
                        {isNative
                          ? tr(
                              "shared.harnessAccounts.nativeInUseNote",
                              "被 {count} 个身份引用（{names}）；本机原生登录态为内置只读槽位，删除或退出请在对应本机 CLI 中操作。",
                              { count: acc.usedBy.length, names: usedNames },
                            )
                          : tr(
                              "shared.harnessAccounts.inUseGuard",
                              "已被 {count} 个身份引用（{names}），请先在「身份」解绑后再删除。",
                              { count: acc.usedBy.length, names: usedNames },
                            )}
                      </p>
                    </>
                  ) : (
                    <span className="sp-meta">
                      {isNative
                        ? tr(
                            "shared.harnessAccounts.nativeReadonlyNote",
                            "内置只读槽位：本机原生登录态由本机 CLI 直接管理，Hikoo 仅只读复用，不会删除、改名或退出该登录态；如需变更请直接在本机 CLI 中操作。",
                          )
                        : tr("shared.harnessAccounts.unusedHint", "尚未被自定义身份引用")}
                    </span>
                  )}
                </div>
              </div>
            );
          }}
        />
      </ConfigSectionCard>

      <AccountAuthDialog
        open={authDialog.open}
        targetId={targetId}
        targetName={targetName}
        harnessId={harnessId}
        authMethods={authMethods}
        account={authDialog.account}
        onClose={() => setAuthDialog({ open: false, account: null })}
        onCreated={() => {
          void onReload();
          onChanged?.();
        }}
        onAuthenticated={(authed) => {
          void onReload();
          onChanged?.();
          setNotice({ tone: "ok", kind: "authSuccess", label: authed.label });
        }}
      />

      <ConfirmDialog
        open={Boolean(confirmLogout)}
        danger
        title={tr("shared.harnessAccounts.confirmLogoutTitle", "确认退出账号「{label}」？", {
          label: confirmLogout?.label ?? "",
        })}
        text={
          confirmLogout?.usedBy.length
            ? tr(
                "shared.harnessAccounts.confirmLogoutUsed",
                "退出后将清除该账号的本机登录态；以下 {count} 个身份正在引用此账号：{names}。它们下次启动或重启会话前需重新登录。",
                {
                  count: confirmLogout.usedBy.length,
                  names: confirmLogout.usedBy
                    .map((u) => u.identityName || u.identityId)
                    .join(listSep),
                },
              )
            : tr(
                "shared.harnessAccounts.confirmLogoutUnused",
                "退出后将清除该账号的本机登录态（账号备注保留，可随时重新登录；本机原生 CLI 登录不受影响）。",
              )
        }
        confirmLabel={tr("shared.harnessAccounts.confirmLogoutBtn", "确认退出")}
        busy={Boolean(confirmLogout && busyKey === `logout:${confirmLogout.id}`)}
        onConfirm={() => {
          if (confirmLogout) void handleLogoutConfirmed(confirmLogout);
        }}
        onCancel={() => setConfirmLogout(null)}
      />

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        danger
        title={tr("shared.harnessAccounts.confirmDeleteTitle", "确认删除账号「{label}」？", {
          label: confirmDelete?.label ?? "",
        })}
        text={
          tr(
            "shared.harnessAccounts.confirmDeleteText",
            "删除后将永久移除该托管账号及其本机隔离凭据目录（本机原生 CLI 登录不受影响）。",
          )
        }
        confirmLabel={tr("shared.harnessAccounts.confirmDeleteBtn", "确认删除")}
        busy={Boolean(confirmDelete && busyKey === `delete:${confirmDelete.id}`)}
        onConfirm={() => {
          if (confirmDelete) void handleDeleteConfirmed(confirmDelete);
        }}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}
