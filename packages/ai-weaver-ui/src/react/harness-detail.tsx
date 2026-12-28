import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  type HarnessAccountsChangedEvent,
  type HarnessAccountsListResult,
  type HarnessAccountSummary,
  type QuotaChangedEvent,
} from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "../avatar.js";
import { validateHikooIdInput } from "../hikoo-id.js";
import { formatTargetDisplayLabel } from "./readable-label.js";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { AdvancedSection, type AdvancedSummaryItem } from "./advanced-section.js";
import { formatHikooHomeDisplay, useUiBridge, useUiEvent, useUiLocale } from "./bridge.js";
import {
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  PageSaveBar,
  usePageDraftState,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "./config-card.js";
import { Button, EmptyState, Notice, StatusBadge, type NoticeTone, type StatusTone } from "./controls.js";
import { UserTagEditor } from "./dual-tag-fields.js";
import { formatVortexError } from "./errors.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import {
  HarnessInstallGuideCard,
  HarnessUninstalledGuideList,
  selectUninstalledGuideAdapters,
} from "./harness-install-guide.js";
import { HelpTip } from "./help-tip.js";
import { Field, Select, focusFormField, type SelectOptionItem } from "./inputs.js";
import { DetailBar, PropList } from "./layout.js";
import { usePaperToast } from "./paper-toast.js";
import { ResourceIdField } from "./resource-id-field.js";
import {
  AccountQuotaSlot,
  createQuotaOverlayTracker,
  recordQuotaOverlay,
  resolveFreshQuota,
} from "./quota-display.js";
import { resolveHarnessAutoRefreshTier, SubscriptionExpiryControl } from "./quota-components/index.js";
import type {
  DiscoveredHarnessItem,
  HarnessAdapterSummary,
  HarnessApprovalState,
  HarnessEntry,
  HarnessNativeAssetsResult,
} from "./harness-manager.js";

export type HarnessDetailSubTab = "overview" | "accounts";

export interface HarnessStatusMeta {
  key: "unavailable" | HarnessApprovalState;
  tone: StatusTone;
  label: string;
}

export interface HarnessDetailPaneProps {
  active?: boolean;
  /** Whether at least one local AI engine is registered in the list pane (defaults to true). */
  hasHarnesses?: boolean;
  selected: HarnessEntry | null;
  selectedStatus: HarnessStatusMeta | null;
  adapters: readonly HarnessAdapterSummary[];
  issues: ReadonlyArray<{ file: string; message: string }>;
  notice: { tone: NoticeTone; title?: string; text: string } | null;
  busyId: string | null;
  nativeAssets: HarnessNativeAssetsResult | null;
  nativeLoading: boolean;
  nativeBusy: boolean;
  isMobile: boolean;
  actionButtons: ReactNode;
  requestedSubTab?: { seq: number; tab: HarnessDetailSubTab } | null;
  onBack: () => void;
  onApprove: (entry: HarnessEntry) => void;
  onSaved: (entry: HarnessEntry, isEdit: boolean) => Promise<void>;
  onRequestRemove: (entry: HarnessEntry) => void;
  onSyncNative: (entry: HarnessEntry) => void;
  onRefreshQuota?: (entry: HarnessEntry) => void | Promise<unknown>;
  onRescan?: () => void;
  rescanning?: boolean;
  onAccountsChanged?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

/** Validates that a manually entered harness executable path is absolute (POSIX, ~/..., Windows drive, or UNC). */
export function isAbsoluteHarnessEntryPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith("/")) return true;
  if (/^~[\\/]/.test(trimmed)) return true;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\]/.test(trimmed)) return true;
  return false;
}

export function validateHarnessEntryPathInput(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return tr("shared.harness.errEntryRequired", "请填写可执行入口路径。");
  }
  if (!isAbsoluteHarnessEntryPath(trimmed)) {
    return tr(
      "shared.harness.errEntryRelative",
      "入口路径必须为绝对路径（如 /usr/local/bin/codex、~/bin/codex 或 C:\\...），不能填写相对路径。",
    );
  }
  return undefined;
}

export function resolveHarnessEntryHint(
  adapter?: Pick<HarnessAdapterSummary, "kind">,
): { hint: string; placeholder: string } {
  if (adapter?.kind === "desktop") {
    return {
      hint: tr(
        "shared.harness.fieldEntryPathHintDesktop",
        "桌面端引擎须填写应用程序绝对路径（如 macOS /Applications/xxx.app 或应用可执行主程序），不支持普通目录或非可执行文件。",
      ),
      placeholder: "/Applications/Antigravity.app",
    };
  }
  if (adapter?.kind === "cli") {
    return {
      hint: tr(
        "shared.harness.fieldEntryPathHintCli",
        "CLI 引擎须填写可执行二进制文件绝对路径（如 /usr/local/bin/codex；部分桌面配套引擎如 Kimi 也支持其 macOS .app 包），不支持普通目录或无执行权限文件。",
      ),
      placeholder: "/usr/local/bin/codex",
    };
  }
  return {
    hint: tr(
      "shared.harness.fieldEntryPathHint",
      "须为绝对路径（CLI 可执行文件或受支持的 macOS .app 包），不支持普通目录或无执行权限文件。",
    ),
    placeholder: "/usr/local/bin/codex",
  };
}

export function formatHarnessUnavailableError(rawError?: string, errorCode?: string): string {
  const fallback = rawError?.trim() || tr("shared.harness.unavailableText", "请检查入口路径是否存在且可执行。");
  if (errorCode) {
    return formatVortexError({ details: { code: errorCode }, message: fallback });
  }
  if (rawError?.includes("ENTRY_NOT_EXECUTABLE")) {
    return formatVortexError({ details: { code: "ENTRY_NOT_EXECUTABLE" }, message: rawError });
  }
  return fallback;
}

export function formatHarnessSavedNotice(
  entry: Pick<HarnessEntry, "name" | "available" | "granted">,
  isEdit: boolean,
): string {
  const trustedNow = entry.available && entry.granted;
  return isEdit
    ? trustedNow
      ? tr("shared.harness.savedEditTrusted", "已保存「{name}」并信任生效，可直接启动。", { name: entry.name })
      : tr("shared.harness.savedEdit", "已更新「{name}」；当前尚未信任，请在详情页核对。", { name: entry.name })
    : trustedNow
      ? tr("shared.harness.savedCreateTrusted", "已登记「{name}」并信任生效，可直接启动。", { name: entry.name })
      : tr("shared.harness.savedCreate", "已登记「{name}」；当前尚未信任生效，请在详情页核对。", { name: entry.name });
}

export function HarnessTrustPathSummary({
  entry,
  state,
  adapters,
}: {
  entry: Pick<HarnessEntry, "resolvedEntry" | "targetId" | "previousResolvedEntry" | "previousTargetId">;
  state: "changed" | "pending";
  adapters?: readonly HarnessAdapterSummary[];
}) {
  useUiLocale();
  const prevTargetId = state === "changed" ? entry.previousTargetId?.trim() : undefined;
  const prevPath = state === "changed" ? entry.previousResolvedEntry?.trim() : undefined;
  const adapterChanged = Boolean(prevTargetId && prevTargetId !== entry.targetId);
  const formatTarget = (id: string) => {
    const name = adapters?.find((adapter) => adapter.targetId === id)?.displayName;
    return name && name !== id ? `${name} (${id})` : id;
  };
  return (
    <dl className="sp-harness-trust-paths" data-trust-paths={state}>
      {adapterChanged && prevTargetId && (
        <div className="sp-harness-trust-path-row">
          <dt className="sp-harness-trust-path-label">
            {tr("shared.harness.fieldAdapterChanged", "适配器变更")}
          </dt>
          <dd className="sp-harness-trust-path-val">
            <span className="sp-harness-trust-path sp-harness-trust-path--changed">
              {`${formatTarget(prevTargetId)} → ${formatTarget(entry.targetId)}`}
            </span>
          </dd>
        </div>
      )}
      {prevPath && (
        <div className="sp-harness-trust-path-row">
          <dt className="sp-harness-trust-path-label">
            {tr("shared.harness.fieldPreviousPath", "上次信任路径")}
          </dt>
          <dd className="sp-harness-trust-path-val">
            <code className="sp-harness-trust-path sp-harness-trust-path--prev" data-trust-path="previous">
              {prevPath}
            </code>
          </dd>
        </div>
      )}
      <div className="sp-harness-trust-path-row">
        <dt className="sp-harness-trust-path-label">
          {tr("shared.harness.fieldCurrentPath", "当前解析路径")}
        </dt>
        <dd className="sp-harness-trust-path-val">
          <code className="sp-harness-trust-path" data-trust-path="current">
            {entry.resolvedEntry}
          </code>
        </dd>
      </div>
    </dl>
  );
}

export function formatHarnessAdapterDisplay(
  targetId: string,
  adapter?: Pick<HarnessAdapterSummary, "displayName">,
): string {
  if (adapter?.displayName) return `${adapter.displayName} (${targetId})`;
  return `${targetId}${tr("shared.harness.fieldAdapterMissing", "（未装适配器）")}`;
}

export function pickDiscoveredEntryPath(
  discovered: readonly DiscoveredHarnessItem[],
  targetId: string,
): string {
  if (!targetId.trim()) return "";
  const matches = discovered.filter(
    (item) => item.targetId === targetId && item.available && Boolean(item.entryPath?.trim()),
  );
  if (matches.length === 0) return "";
  const preferred = matches.find((item) => !isVersionedHarnessPath(item.entryPath)) ?? matches[0];
  return preferred.entryPath.trim();
}

export function HarnessReadonlyAdapterField({
  targetId,
  adapter,
  id,
}: {
  targetId: string;
  adapter?: Pick<HarnessAdapterSummary, "displayName">;
  id?: string;
}) {
  useUiLocale();
  const displayLabel = adapter?.displayName?.trim() || formatTargetDisplayLabel(targetId);
  const fullText = formatHarnessAdapterDisplay(targetId, adapter);
  return (
    <Field
      label={tr("shared.harness.fieldAdapter", "适配引擎")}
      hint={tr("shared.harness.fieldAdapterReadonlyHint", "如需更换引擎请新建基类")}
    >
      <div
        id={id}
        className="sp-harness-adapter-readonly"
        data-readonly-adapter={targetId}
        aria-readonly="true"
        title={fullText}
      >
        <svg className="sp-harness-adapter-lock" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" />
          <path d="M5.5 7.25V5a2.5 2.5 0 0 1 5 0v2.25" />
        </svg>
        <span className="sp-harness-adapter-text">{displayLabel}</span>
      </div>
    </Field>
  );
}

export function HarnessDetailPane({
  active = true,
  hasHarnesses = true,
  selected,
  selectedStatus,
  adapters,
  issues,
  notice: _notice,
  busyId,
  nativeAssets,
  nativeLoading,
  nativeBusy,
  isMobile,
  actionButtons,
  requestedSubTab,
  onBack,
  onApprove,
  onSaved,
  onRequestRemove,
  onSyncNative,
  onRefreshQuota,
  onRescan,
  rescanning = false,
  onAccountsChanged,
  onDirtyChange,
}: HarnessDetailPaneProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const matchedNativeAssets =
    selected && nativeAssets && nativeAssets.id === selected.id ? nativeAssets : null;
  const savedShareEnabled = matchedNativeAssets ? matchedNativeAssets.shareNativeAssets : (selected?.shareNativeAssets !== false);
  const savedNativeExtEnabled = matchedNativeAssets ? matchedNativeAssets.nativeExtensions : (selected?.nativeExtensions !== false);
  const supportsIsolation = matchedNativeAssets ? matchedNativeAssets.isolatedProfile : (selected?.isolatedProfile !== false);
  const savedUserTags = useMemo(() => selected?.userTags ?? [], [selected?.userTags]);

  const serverDraft = useMemo(
    () => ({
      label: selected?.label ?? "",
      entryPath: selected?.entryPath ?? "",
      shareNativeAssets: savedShareEnabled,
      nativeExtensions: savedNativeExtEnabled,
      userTags: savedUserTags,
    }),
    [selected?.label, selected?.entryPath, savedShareEnabled, savedNativeExtEnabled, savedUserTags],
  );
  const pageDraft = usePageDraftState(serverDraft, { entityKey: selected?.id ?? null });
  const {
    label: formLabel,
    entryPath: formEntryPath,
    shareNativeAssets: formShareNativeAssets,
    nativeExtensions: formNativeExtensions,
    userTags: formUserTags,
  } = pageDraft.draft;
  const [saving, setSaving] = useState(false);
  const [subTab, setSubTab] = useState<HarnessDetailSubTab>("overview");
  const [accounts, setAccounts] = useState<HarnessAccountSummary[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const accountsSeqRef = useRef(0);
  const quotaOverlayRef = useRef(createQuotaOverlayTracker());
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const selectedAdapter = selected ? adapters.find((a) => a.targetId === selected.targetId) : undefined;
  const supportsAccounts = Boolean(selectedAdapter?.capabilities?.identityLogin);
  const selectedTargetId = selected?.targetId ?? null;

  const loadAccounts = useCallback(async () => {
    if (!bridge || !selectedTargetId || !supportsAccounts) {
      setAccounts([]);
      setAccountsLoading(false);
      return;
    }
    const seq = ++accountsSeqRef.current;
    const quotaSinceSeq = quotaOverlayRef.current.seq;
    setAccountsLoading(true);
    try {
      // Strictly reads cached account registry + identity references (P-1a: 0 CLI spawns).
      const res = await bridge.invoke<HarnessAccountsListResult>("harnessAccounts.list", {
        targetId: selectedTargetId,
      });
      if (seq !== accountsSeqRef.current) return;
      setAccounts(
        (res?.accounts ?? []).map((acc) => ({
          ...acc,
          quota: resolveFreshQuota(quotaOverlayRef.current, quotaSinceSeq, "account", acc.id, acc.quota ?? null),
        })),
      );
    } catch {
      if (seq !== accountsSeqRef.current) return;
      setAccounts([]);
    } finally {
      if (seq === accountsSeqRef.current) setAccountsLoading(false);
    }
  }, [bridge, selectedTargetId, supportsAccounts]);

  useEffect(() => {
    setAccounts([]);
    void loadAccounts();
  }, [loadAccounts]);

  useUiEvent<HarnessAccountsChangedEvent>(HARNESS_ACCOUNTS_CHANGED_EVENT, (event) => {
    if (!supportsAccounts || !selectedTargetId) return;
    if (event?.targetId && event.targetId !== selectedTargetId) return;
    void loadAccounts();
  });

  useUiEvent<{ kind?: string }>("opendata.changed", (payload) => {
    if (!supportsAccounts || !selectedTargetId) return;
    if (payload?.kind && payload.kind !== "identity") return;
    void loadAccounts();
  });

  useUiEvent("throne.reconnected", () => {
    if (!supportsAccounts || !selectedTargetId) return;
    void loadAccounts();
  });

  useUiEvent<QuotaChangedEvent>(CORE_QUOTA_CHANGED_EVENT, (event) => {
    if (!supportsAccounts || !event || event.scope !== "account" || !event.scopeId) return;
    const nextQuota = event.snapshot ?? null;
    recordQuotaOverlay(quotaOverlayRef.current, "account", event.scopeId, nextQuota);
    setAccounts((prev) =>
      prev.some((acc) => acc.id === event.scopeId)
        ? prev.map((acc) => (acc.id === event.scopeId ? { ...acc, quota: nextQuota } : acc))
        : prev,
    );
  });

  useEffect(() => {
    if (!requestedSubTab) return;
    setSubTab(requestedSubTab.tab === "accounts" && supportsAccounts ? "accounts" : "overview");
  }, [requestedSubTab?.seq, requestedSubTab?.tab, supportsAccounts]);

  useEffect(() => {
    if (!supportsAccounts && subTab !== "overview") {
      setSubTab("overview");
    }
  }, [supportsAccounts, subTab]);

  const entryPathChanged = Boolean(selected && formEntryPath !== selected.entryPath);
  const targetDirty = Boolean(
    selected &&
      (entryPathChanged ||
        formLabel.trim() !== (selected.label ?? "").trim()),
  );
  const tagsDirty = Boolean(
    selected && JSON.stringify(formUserTags) !== JSON.stringify(savedUserTags),
  );
  const nativeDirty = Boolean(
    selected &&
      (formShareNativeAssets !== savedShareEnabled ||
        (supportsIsolation && formNativeExtensions !== savedNativeExtEnabled)),
  );
  const isDirty = targetDirty || tagsDirty || nativeDirty;

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => () => {
    onDirtyChangeRef.current?.(false);
  }, []);

  if (!selected || !selectedStatus) {
    return (
      <div className="sp-harness-detail">
        <div className="sp-harness-empty-detail">
          <EmptyState
            center
            title={
              hasHarnesses
                ? tr("shared.harness.emptyDetailTitle", "选择或登记一个本机 AI 引擎")
                : tr("shared.harness.emptyDetailNoHarnessesTitle", "先扫描或登记本机 AI 引擎")
            }
            text={
              hasHarnesses
                ? tr(
                    "shared.harness.emptyDetailText",
                    "点击左侧卡片查看详情与信任状态，或扫描本机已安装的 AI 工具。",
                  )
                : tr(
                    "shared.harness.emptyDetailNoHarnessesText",
                    "点击左上角「扫描本机」自动发现已安装的 AI 工具，或点「手动登记」指定可执行入口。",
                  )
            }
            actions={hasHarnesses ? actionButtons : null}
          />
        </div>
      </div>
    );
  }

  const adapterName = selectedAdapter?.displayName ?? selected.targetId;
  const effectiveSubTab: HarnessDetailSubTab = supportsAccounts ? subTab : "overview";
  const shareEnabled = formShareNativeAssets;
  const nativeExtEnabled = formNativeExtensions;
  const nativeCount = matchedNativeAssets
    ? matchedNativeAssets.skills.length + matchedNativeAssets.mcps.length + matchedNativeAssets.plugins.length
    : (selected.nativeSummary
        ? selected.nativeSummary.skills + selected.nativeSummary.mcps + selected.nativeSummary.plugins
        : 0);

  const handleReset = () => {
    pageDraft.reset();
  };

  const handlePickExecutable = async () => {
    if (!bridge?.chooseFile) return;
    const files = await bridge.chooseFile({
      title: tr("shared.harness.pickExecutableTitle", "选择本机 AI 引擎执行入口"),
      multiSelect: false,
    });
    if (files?.[0]) pageDraft.patchDraft({ entryPath: files[0] });
  };

  const handleSaveEdit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!bridge || saving || !isDirty || !formEntryPath.trim() || !selected.targetId.trim() || Boolean(busyId)) return;
    const submittedDraft = pageDraft.draft;
    setSaving(true);
    try {
      const saved = await bridge.invoke<HarnessEntry>("harnesses.save", {
        id: selected.id,
        targetId: selected.targetId,
        entryPath: entryPathChanged ? formEntryPath.trim() : selected.entryPath,
        label: formLabel.trim(),
        create: false,
        confirm: entryPathChanged,
        ...(nativeDirty
          ? {
              shareNativeAssets: shareEnabled,
              nativeExtensions: supportsIsolation ? nativeExtEnabled : true,
            }
          : {}),
        ...(tagsDirty ? { userTags: formUserTags } : {}),
      });
      pageDraft.commit(
        {
          label: saved.label ?? "",
          entryPath: saved.entryPath,
          shareNativeAssets: saved.shareNativeAssets !== false,
          nativeExtensions: saved.nativeExtensions !== false,
          userTags: saved.userTags ?? formUserTags,
        },
        selected.id,
        submittedDraft,
      );
      await onSaved(saved, true);
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setSaving(false);
    }
  };

  const editValidationIssues: PageSaveValidationIssue[] = [];
  if (isDirty) {
    const entryError = validateHarnessEntryPathInput(formEntryPath);
    if (entryError) {
      editValidationIssues.push({
        fieldId: `${idPrefix}-entry`,
        label: tr("shared.harness.fieldEntryPath", "可执行入口路径"),
        message: entryError,
        tabId: "overview",
      });
    }
  }

  const dirtySections: PageSaveBarDirtySection[] = [];
  if (targetDirty || tagsDirty) {
    dirtySections.push({
      id: "target",
      label: tr("shared.harness.cardTargetTitle", "执行目标与配置"),
      onJump: () => setSubTab("overview"),
    });
  }
  if (nativeDirty) {
    dirtySections.push({
      id: "native",
      label: tr("shared.harness.cardNativeTitle", "原生能力与只读共享"),
      onJump: () => setSubTab("overview"),
    });
  }

  return (
    <div className="sp-harness-detail">
      <DetailBar
        leading={
          <AvatarBadge
            name={selected.name}
            size="s"
            tone={selectedStatus.tone === "ok" ? "gold" : "seal"}
          />
        }
        title={selected.name}
        subtitle={adapterName !== selected.name ? `${adapterName} · ${selectedStatus.label}` : selectedStatus.label}
        onBack={isMobile ? onBack : undefined}
        actions={
          <>
            {selected.available && selectedStatus.key !== "granted" && (
              <Button
                size="small"
                variant="primary"
                busy={busyId === `approve:${selected.id}`}
                disabled={Boolean(busyId) || saving}
                onClick={() => onApprove(selected)}
              >
                {selectedStatus.key === "changed"
                  ? tr("shared.harness.reapprove", "重新确认信任")
                  : tr("shared.harness.approve", "确认信任")}
              </Button>
            )}
            <Button
              size="small"
              variant="danger"
              disabled={Boolean(busyId) || saving}
              onClick={() => onRequestRemove(selected)}
            >
              {tr("shared.action.remove", "移除")}
            </Button>
          </>
        }
      />

      <div className="sp-harness-detail-body">
        {issues.length > 0 && (
          <Notice
            tone="warn"
            title={tr("shared.harness.issuesTitle", "部分 Harness 声明文件异常")}
            text={issues.map((item) => `${item.file}: ${item.message}`).join("；")}
          />
        )}
        {!selected.available ? (
          <>
            <Notice
              tone="error"
              title={tr("shared.harness.unavailableTitle", "执行入口不可用")}
              text={formatHarnessUnavailableError(selected.error, selected.errorCode)}
            />
            {selectedAdapter?.installGuide && (
              <HarnessInstallGuideCard
                adapterName={adapterName}
                targetId={selected.targetId}
                kind={selectedAdapter.kind}
                guide={selectedAdapter.installGuide}
                compact
                onRescan={onRescan}
                rescanning={rescanning}
              />
            )}
          </>
        ) : selectedStatus.key === "changed" ? (
          <Notice
            tone="warn"
            title={tr("shared.harness.changedTitle", "程序有变化，需要重新确认信任")}
            text={tr(
              "shared.harness.changedText",
              "这个工具的程序位置或适配器和上次信任时不一样了。请核对下面的实际位置，确认无误后重新信任。",
            )}
            actions={
              <Button
                size="small"
                variant="primary"
                busy={busyId === `approve:${selected.id}`}
                onClick={() => onApprove(selected)}
              >
                {tr("shared.harness.verifyReapprove", "核对并重新信任")}
              </Button>
            }
          >
            <HarnessTrustPathSummary entry={selected} state="changed" adapters={adapters} />
          </Notice>
        ) : selectedStatus.key === "pending" ? (
          <Notice
            tone="info"
            title={tr("shared.harness.pendingTitle", "还没有确认信任")}
            text={tr(
              "shared.harness.pendingText",
              "第一次使用前，请核对下面的程序位置，确认是你自己装的那个，再点「确认信任」。",
            )}
            actions={
              <Button
                size="small"
                variant="primary"
                busy={busyId === `approve:${selected.id}`}
                onClick={() => onApprove(selected)}
              >
                {tr("shared.harness.approveNow", "确认信任")}
              </Button>
            }
          >
            <HarnessTrustPathSummary entry={selected} state="pending" adapters={adapters} />
          </Notice>
        ) : null}

        {supportsAccounts && (
          <ConfigSubTabs<HarnessDetailSubTab>
            idPrefix={`${idPrefix}-sub`}
            ariaLabel={tr("shared.harness.subtabsAria", "Harness 详情分区")}
            value={effectiveSubTab}
            onChange={setSubTab}
            items={[
              {
                id: "overview",
                label: tr("shared.harness.tabOverview", "配置与原生能力"),
                dirty: isDirty,
              },
              {
                id: "accounts",
                label: tr("shared.harness.tabAccounts", "官方账号"),
                badge: accounts.length,
              },
            ]}
          />
        )}

        <ConfigSubTabPanel id="overview" activeValue={effectiveSubTab} idPrefix={`${idPrefix}-sub`}>
        <form onSubmit={(event) => void handleSaveEdit(event)}>
          <ConfigSectionCard
            title={tr("shared.harness.cardTargetTitle", "执行目标与配置")}
            dirty={targetDirty || tagsDirty}
          >
            <AccountQuotaSlot
              className="sp-harness-native-quota"
              quota={selected.quota}
              title={tr("shared.quota.nativeTitle", "本机原装额度")}
              refreshing={busyId === `quota:${selected.id}`}
              onRefresh={onRefreshQuota ? () => onRefreshQuota(selected) : undefined}
            />
            <div className="sp-sub-exp-strip" data-harness-subscription-strip={selected.id}>
              <span className="sp-sub-exp-strip-label">
                {tr("shared.quotaSub.sectionTitle", "订阅到期")}
              </span>
              <SubscriptionExpiryControl
                scope="harness"
                scopeId={selected.id}
                subjectName={selected.name}
                subscriptionExpiresAt={selected.quota?.subscriptionExpiresAt}
                subscriptionOverride={selected.quota?.subscriptionOverride}
                variant="compact"
                showShortDate
              />
            </div>
            <div className="sp-form">
              {(() => {
                const entryMeta = resolveHarnessEntryHint(selectedAdapter);
                const entryError = formEntryPath.trim() && !isAbsoluteHarnessEntryPath(formEntryPath)
                  ? validateHarnessEntryPathInput(formEntryPath)
                  : undefined;
                return (
                  <Field
                    label={tr("shared.harness.fieldEntryPath", "可执行入口路径")}
                    helpTip={
                      entryMeta.hint ? (
                        <HelpTip
                          fieldLabel={tr("shared.harness.fieldEntryPath", "可执行入口路径")}
                          content={entryMeta.hint}
                        />
                      ) : undefined
                    }
                    htmlFor={`${idPrefix}-entry`}
                    required
                    error={entryError}
                  >
                    <div className="sp-harness-file-row">
                      <input
                        id={`${idPrefix}-entry`}
                        className="sp-input sp-input--mono"
                        value={formEntryPath}
                        placeholder={entryMeta.placeholder}
                        required
                        aria-invalid={entryError ? true : undefined}
                        onChange={(event) => pageDraft.patchDraft({ entryPath: event.target.value })}
                      />
                      {bridge?.chooseFile && (
                        <Button size="small" onClick={() => void handlePickExecutable()}>
                          {tr("shared.action.browse", "浏览…")}
                        </Button>
                      )}
                    </div>
                  </Field>
                );
              })()}
              {(() => {
                const advSummary: AdvancedSummaryItem[] = [];
                if (formLabel.trim()) {
                  advSummary.push({ key: "label", label: tr("shared.harness.advCustomLabel", "自定义名称") });
                }
                if (formUserTags.length > 0) {
                  advSummary.push({
                    key: "tags",
                    label: tr("shared.identity.advTags", "{count} 标签", { count: formUserTags.length }),
                  });
                }
                return (
                  <AdvancedSection
                    title={tr("shared.harness.advInstallTitle", "显示名称覆写、程序指纹与标签")}
                    summaryItems={advSummary}
                    dirty={tagsDirty}
                  >
                    <div className="sp-form-row">
                      <HarnessReadonlyAdapterField
                        id={`${idPrefix}-target`}
                        targetId={selected.targetId}
                        adapter={selectedAdapter}
                      />
                      <Field label={tr("shared.harness.fieldLabel", "显示名称（可选）")} htmlFor={`${idPrefix}-label`}>
                        <input
                          id={`${idPrefix}-label`}
                          className="sp-input"
                          value={formLabel}
                          placeholder={tr("shared.harness.fieldLabelPlaceholder", "例如 Codex 本机")}
                          onChange={(event) => pageDraft.patchDraft({ label: event.target.value })}
                        />
                      </Field>
                    </div>
                    <PropList
                      items={[
                        {
                          label: tr("shared.harness.filterTrust", "信任状态"),
                          value: <StatusBadge tone={selectedStatus.tone}>{selectedStatus.label}</StatusBadge>,
                        },
                        selectedStatus.key === "changed" && selected.previousTargetId && selected.previousTargetId !== selected.targetId
                          ? { label: tr("shared.harness.fieldPreviousAdapter", "上次适配引擎"), value: formatTargetDisplayLabel(selected.previousTargetId) }
                          : null,
                        selectedStatus.key === "changed" && selected.previousResolvedEntry
                          ? { label: tr("shared.harness.fieldPreviousPath", "上次信任路径"), value: selected.previousResolvedEntry, mono: true }
                          : null,
                        { label: tr("shared.harness.fieldResolvedPath", "解析真实路径"), value: selected.resolvedEntry, mono: true },
                        selected.digest
                          ? { label: tr("shared.harness.fieldDigest", "目标摘要"), value: `${selected.digest.slice(0, 16)}…`, mono: true }
                          : null,
                      ]}
                    />
                    <UserTagEditor
                      itemKey={`harness-detail:${selected.id}`}
                      userTags={formUserTags}
                      onChange={(userTags) => pageDraft.patchDraft({ userTags })}
                    />
                  </AdvancedSection>
                );
              })()}
            </div>
          </ConfigSectionCard>
        </form>

        <ConfigSectionCard
          title={tr("shared.harness.cardNativeTitle", "原生能力与只读共享")}
          count={nativeCount}
          dirty={nativeDirty}
          actions={
            <Button
              size="small"
              busy={nativeBusy}
              disabled={Boolean(busyId) || nativeLoading || matchedNativeAssets?.supported === false}
              onClick={() => onSyncNative(selected)}
            >
              {tr("shared.harness.resync", "刷新同步")}
            </Button>
          }
        >
          <div className="sp-harness-native-box">
            <div className="sp-harness-toggle-list">
              <div className="sp-harness-toggle-row">
                <div className="sp-harness-toggle-copy">
                  <div className="sp-field-label-row">
                    <label htmlFor={`${idPrefix}-share-native`}>
                      <strong>{tr("shared.harness.shareToggleTitle", "共享原生 Skills 与 MCP 到 Hikoo（跨引擎可用）")}</strong>
                    </label>
                    <HelpTip
                      fieldLabel={tr("shared.harness.shareToggleTitle", "共享原生 Skills 与 MCP 到 Hikoo（跨引擎可用）")}
                      content={tr(
                        "shared.tip.harness.nativeShare",
                        "只读软链本机已有 Skills 与 MCP 供多工具共用（索引位于 {hikooHome}），绝不改动原工具文件，随时可关闭。",
                        { hikooHome: formatHikooHomeDisplay(bridge?.hikooHome, bridge?.homeDir) },
                      )}
                    />
                  </div>
                </div>
                <label className="sp-harness-switch" htmlFor={`${idPrefix}-share-native`}>
                  <input
                    id={`${idPrefix}-share-native`}
                    type="checkbox"
                    role="switch"
                    checked={shareEnabled}
                    disabled={saving || nativeBusy || Boolean(busyId)}
                    onChange={(event) => pageDraft.patchDraft({ shareNativeAssets: event.target.checked })}
                  />
                  <span className="sp-harness-switch-track" aria-hidden="true" />
                </label>
              </div>

              <div className={`sp-harness-toggle-row${!supportsIsolation ? " is-disabled" : ""}`}>
                <div className="sp-harness-toggle-copy">
                  <div className="sp-field-label-row">
                    <label htmlFor={`${idPrefix}-native-ext`}>
                      <strong>{tr("shared.harness.extToggleTitle", "本机原生引擎直通原生插件与配置")}</strong>
                    </label>
                    <HelpTip
                      fieldLabel={tr("shared.harness.extToggleTitle", "本机原生引擎直通原生插件与配置")}
                      content={
                        supportsIsolation
                          ? tr(
                              "shared.harness.extToggleDesc",
                              "开启时「本机原生引擎（默认）」与项目组默认席位直接加载该引擎原生扩展；关闭则切隔离纯净模式（仅共享登录凭证）。",
                            )
                          : tr(
                              "shared.harness.extToggleNoIso",
                              "该桌面端引擎由宿主应用统一承载原生插件，暂不支持单会话隔离；仍可随时开关上方的 Skills / MCP 跨引擎软链。",
                            )
                      }
                    />
                  </div>
                </div>
                <label className="sp-harness-switch" htmlFor={`${idPrefix}-native-ext`}>
                  <input
                    id={`${idPrefix}-native-ext`}
                    type="checkbox"
                    role="switch"
                    checked={supportsIsolation ? nativeExtEnabled : true}
                    disabled={saving || nativeBusy || Boolean(busyId) || !supportsIsolation}
                    onChange={(event) => pageDraft.patchDraft({ nativeExtensions: event.target.checked })}
                  />
                  <span className="sp-harness-switch-track" aria-hidden="true" />
                </label>
              </div>
            </div>

            {matchedNativeAssets?.warnings && matchedNativeAssets.warnings.length > 0 && (
              <Notice
                tone="warn"
                title={tr("shared.harness.nativeWarningsTitle", "部分原生配置已安全跳过")}
                text={matchedNativeAssets.warnings.join("；")}
              />
            )}

            {nativeLoading && !matchedNativeAssets ? (
              <p className="sp-meta">{tr("shared.harness.nativeScanning", "正在扫描本机原生插件、Skills 与 MCP…")}</p>
            ) : matchedNativeAssets?.supported === false ? (
              <p className="sp-meta">
                {tr("shared.harness.nativeUnsupported", "当前适配器版本暂未声明原生资产扫描能力，请更新至最新官方适配器。")}
              </p>
            ) : matchedNativeAssets ? (
              <AdvancedSection
                title={tr("shared.harness.nativeAssetsAdvTitle", "已扫描原生资产清单")}
                emptySummary={tr("shared.harness.nativeAssetsEmpty", "暂无资产")}
                summaryItems={[
                  ...(matchedNativeAssets.skills.length > 0
                    ? [{ key: "skills", label: `Skills ${matchedNativeAssets.skills.length}` }]
                    : []),
                  ...(matchedNativeAssets.mcps.length > 0
                    ? [{ key: "mcps", label: `MCP ${matchedNativeAssets.mcps.length}` }]
                    : []),
                  ...(matchedNativeAssets.plugins.length > 0
                    ? [{ key: "plugins", label: tr("shared.harness.advPlugins", "插件 {count}", { count: matchedNativeAssets.plugins.length }) }]
                    : []),
                ]}
              >
              <div className="sp-harness-native-groups">
                <div className="sp-harness-native-group">
                  <div className="sp-harness-native-group-head">
                    <strong>{tr("shared.harness.skillsGroup", "标准 Skills（零复制软链 · 跨引擎可用）")}</strong>
                    <span className="sp-harness-badge">{matchedNativeAssets.skills.length}</span>
                  </div>
                  {matchedNativeAssets.skills.length === 0 ? (
                    <p className="sp-meta">{tr("shared.harness.skillsEmpty", "未在该引擎目录发现标准 Skill（含 SKILL.md）。")}</p>
                  ) : (
                    <ul className="sp-harness-asset-list">
                      {matchedNativeAssets.skills.map((skill) => (
                        <li key={skill.id} className="sp-harness-asset-row">
                          <div className="sp-harness-asset-main">
                            <div className="sp-harness-asset-title">
                              <strong>{skill.name}</strong>
                              {skill.origin === "plugin" && (
                                <span className="sp-harness-badge">{tr("shared.harness.fromPlugin", "来自原生插件")}</span>
                              )}
                              <StatusBadge tone={skill.linked ? "ok" : "idle"} plain={!skill.linked}>
                                {skill.linked
                                  ? tr("shared.harness.symlinked", "已软链")
                                  : shareEnabled
                                    ? tr("shared.harness.notLinked", "未关联")
                                    : tr("shared.harness.notShared", "未开启共享")}
                              </StatusBadge>
                            </div>
                            <span className="sp-mono sp-harness-path">{skill.sourcePath}</span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="sp-harness-native-group">
                  <div className="sp-harness-native-group-head">
                    <strong>{tr("shared.harness.mcpsGroup", "标准 MCP（受管映射 · 凭据入 Vault）")}</strong>
                    <span className="sp-harness-badge">{matchedNativeAssets.mcps.length}</span>
                  </div>
                  {matchedNativeAssets.mcps.length === 0 ? (
                    <p className="sp-meta">{tr("shared.harness.mcpsEmpty", "未在该引擎配置发现可共享的标准 MCP（已自动过滤 hikoo-*）。")}</p>
                  ) : (
                    <ul className="sp-harness-asset-list">
                      {matchedNativeAssets.mcps.map((mcp) => (
                        <li key={mcp.id} className="sp-harness-asset-row">
                          <div className="sp-harness-asset-main">
                            <div className="sp-harness-asset-title">
                              <strong>{mcp.name}</strong>
                              <StatusBadge tone={mcp.linked ? "ok" : "idle"} plain={!mcp.linked}>
                                {mcp.linked
                                  ? tr("shared.harness.mapped", "已映射")
                                  : shareEnabled
                                    ? tr("shared.harness.notLinked", "未关联")
                                    : tr("shared.harness.notShared", "未开启共享")}
                              </StatusBadge>
                            </div>
                            <span className="sp-mono sp-harness-path">{mcp.sourcePath}</span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="sp-harness-native-group">
                  <div className="sp-harness-native-group-head">
                    <strong>{tr("shared.harness.pluginsGroup", "原生私有插件与扩展")}</strong>
                    <span className="sp-harness-badge">{matchedNativeAssets.plugins.length}</span>
                  </div>
                  {matchedNativeAssets.plugins.length === 0 ? (
                    <p className="sp-meta">{tr("shared.harness.pluginsEmpty", "未检测到该引擎的原生私有插件或扩展。")}</p>
                  ) : (
                    <ul className="sp-harness-asset-list">
                      {matchedNativeAssets.plugins.map((plugin) => (
                        <li key={`${plugin.name}:${plugin.sourcePath}`} className="sp-harness-asset-row">
                          <div className="sp-harness-asset-main">
                            <div className="sp-harness-asset-title">
                              <strong>{plugin.name}</strong>
                              <StatusBadge tone={nativeExtEnabled || !supportsIsolation ? "working" : "idle"} plain>
                                {tr("shared.harness.nativeOnly", "仅本引擎可用")}
                              </StatusBadge>
                            </div>
                            {plugin.sourcePath && <span className="sp-mono sp-harness-path">{plugin.sourcePath}</span>}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
              </AdvancedSection>
            ) : null}
          </div>
        </ConfigSectionCard>

        <ConfigSectionCard
          title={tr("shared.harness.cardUsageTitle", "引用此 Harness 的身份")}
          count={selected.usedBy.length}
        >
          {selected.usedBy.length > 0 ? (
            <ul className="sp-harness-usage-list">
              {selected.usedBy.map((item) => (
                <li key={item.id}>
                  <strong title={item.id}>{item.name}</strong>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sp-meta">
              {tr(
                "shared.harness.usageEmpty",
                "当前尚无自定义身份引用该 AI 引擎（可直接使用其本机原生引擎；如需独立账号、模型网关或工具组合，可在「身份」新建自定义身份）。",
              )}
            </p>
          )}
        </ConfigSectionCard>
        </ConfigSubTabPanel>

        {supportsAccounts && (
          <ConfigSubTabPanel id="accounts" activeValue={effectiveSubTab} idPrefix={`${idPrefix}-sub`}>
            <HarnessAccountsPanel
              active={active && effectiveSubTab === "accounts"}
              harnessId={selected.id}
              targetId={selected.targetId}
              targetName={adapterName}
              authMethods={selected.capabilities?.authMethods ?? selectedAdapter?.capabilities?.authMethods}
              accounts={accounts}
              loading={accountsLoading}
              quotaTier={resolveHarnessAutoRefreshTier(selectedAdapter)}
              onReload={loadAccounts}
              onQuotaUpdated={(accountId, snapshot) => {
                recordQuotaOverlay(quotaOverlayRef.current, "account", accountId, snapshot);
                setAccounts((prev) =>
                  prev.map((acc) => (acc.id === accountId ? { ...acc, quota: snapshot } : acc)),
                );
              }}
              onChanged={onAccountsChanged}
            />
          </ConfigSubTabPanel>
        )}
      </div>
      <PageSaveBar
        mode="edit"
        dirty={isDirty}
        saving={saving}
        canSave={!busyId}
        conflictedKeys={pageDraft.conflictedKeys}
        dirtySections={dirtySections}
        validationIssues={editValidationIssues}
        onSwitchTab={(tabId) => setSubTab(tabId as HarnessDetailSubTab)}
        saveLabel={
          entryPathChanged
            ? tr("shared.harness.saveAndTrust", "保存并信任")
            : tr("shared.harness.saveChanges", "保存修改")
        }
        changeToken={pageDraft.changeToken}
        onSave={() => void handleSaveEdit()}
        onReset={handleReset}
      />
    </div>
  );
}

export interface HarnessCreatePaneProps {
  adapters: readonly HarnessAdapterSummary[];
  discovered?: readonly DiscoveredHarnessItem[];
  existingIds?: readonly string[] | ReadonlySet<string>;
  isMobile: boolean;
  labelDraft: string;
  onLabelDraftChange: (label: string) => void;
  onCancel: () => void;
  onSaved: (entry: HarnessEntry, isEdit: boolean) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

export function HarnessCreatePane({
  adapters,
  discovered,
  existingIds,
  isMobile,
  labelDraft,
  onLabelDraftChange,
  onCancel,
  onSaved,
  onDirtyChange,
}: HarnessCreatePaneProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [formTargetId, setFormTargetId] = useState(adapters[0]?.targetId ?? "");
  const [formId, setFormId] = useState("");
  const [formEntryPath, setFormEntryPath] = useState("");
  const [localDiscovered, setLocalDiscovered] = useState<DiscoveredHarnessItem[]>([]);
  const [shareNativeAssets, setShareNativeAssets] = useState(true);
  const [nativeExtensions, setNativeExtensions] = useState(true);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [userEdited, setUserEdited] = useState(false);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onLabelDraftChangeRef = useRef(onLabelDraftChange);
  onLabelDraftChangeRef.current = onLabelDraftChange;
  const labelDraftRef = useRef(labelDraft);
  labelDraftRef.current = labelDraft;
  const entryPathRef = useRef(formEntryPath);
  entryPathRef.current = formEntryPath;
  const targetIdRef = useRef(formTargetId);
  targetIdRef.current = formTargetId;
  const autoLabelRef = useRef<string | null>(null);
  const autoEntryPathRef = useRef<string | null>(null);
  const entryPathTouchedRef = useRef(false);
  const initialLabelSyncedRef = useRef(false);

  const effectiveDiscovered = discovered && discovered.length > 0 ? discovered : localDiscovered;
  const effectiveDiscoveredRef = useRef(effectiveDiscovered);
  effectiveDiscoveredRef.current = effectiveDiscovered;

  useEffect(() => {
    if (!formTargetId && adapters[0]?.targetId) {
      setFormTargetId(adapters[0].targetId);
    }
  }, [formTargetId, adapters]);

  // Initial adapter sync: auto-fill empty display name for the initial selected adapter.
  useEffect(() => {
    if (initialLabelSyncedRef.current || !formTargetId) return;
    const initialAdapter = adapters.find((adapter) => adapter.targetId === formTargetId);
    if (!initialAdapter) return;
    initialLabelSyncedRef.current = true;
    if (labelDraftRef.current.trim() === "") {
      autoLabelRef.current = initialAdapter.displayName || null;
      if (initialAdapter.displayName) {
        onLabelDraftChangeRef.current(initialAdapter.displayName);
      }
    }
  }, [adapters, formTargetId]);

  // Reuse parent discovery when available; otherwise run a lightweight one-shot discover on mount.
  const hasParentDiscovered = Boolean(discovered && discovered.length > 0);
  useEffect(() => {
    if (hasParentDiscovered || !bridge) return;
    let cancelled = false;
    void bridge
      .invoke<{ adapters?: HarnessAdapterSummary[]; discovered?: DiscoveredHarnessItem[] }>("harnesses.discover", {})
      .then((res) => {
        if (cancelled) return;
        const items = Array.isArray(res?.discovered) ? res.discovered : [];
        if (items.length > 0) setLocalDiscovered(items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge, hasParentDiscovered]);

  // Populate discovered executable path when discovery arrives and the user has not manually typed one.
  useEffect(() => {
    if (effectiveDiscovered.length === 0 || !formTargetId || entryPathTouchedRef.current) return;
    const curPath = entryPathRef.current;
    const canAutoFill =
      curPath.trim() === "" || (autoEntryPathRef.current !== null && curPath === autoEntryPathRef.current);
    if (!canAutoFill) return;
    const nextPath = pickDiscoveredEntryPath(effectiveDiscovered, formTargetId);
    if (!nextPath && curPath.trim() === "") return;
    autoEntryPathRef.current = nextPath || null;
    if (nextPath !== curPath) {
      entryPathRef.current = nextPath;
      setFormEntryPath(nextPath);
    }
  }, [effectiveDiscovered, formTargetId]);

  const handleTargetChange = useCallback(
    (nextTargetId: string) => {
      if (nextTargetId !== targetIdRef.current) setUserEdited(true);
      targetIdRef.current = nextTargetId;
      setFormTargetId(nextTargetId);

      const nextAdapter = adapters.find((adapter) => adapter.targetId === nextTargetId) ?? null;
      if (nextAdapter) {
        const nextAutoLabel = nextAdapter.displayName;
        const curLabel = labelDraftRef.current;
        if (curLabel.trim() === "" || (autoLabelRef.current !== null && curLabel === autoLabelRef.current)) {
          autoLabelRef.current = nextAutoLabel || null;
          if (curLabel !== nextAutoLabel) {
            labelDraftRef.current = nextAutoLabel;
            onLabelDraftChangeRef.current(nextAutoLabel);
          }
        }
      }

      const curPath = entryPathRef.current;
      if (curPath.trim() === "" || (autoEntryPathRef.current !== null && curPath === autoEntryPathRef.current)) {
        const nextAutoPath = pickDiscoveredEntryPath(effectiveDiscoveredRef.current, nextTargetId);
        autoEntryPathRef.current = nextAutoPath || null;
        entryPathTouchedRef.current = false;
        entryPathRef.current = nextAutoPath;
        setFormEntryPath(nextAutoPath);
      }
    },
    [adapters],
  );

  const adapterOptions = useMemo<SelectOptionItem[]>(
    () => adapters.map((adapter) => ({ value: adapter.targetId, label: adapter.displayName, description: adapter.targetId })),
    [adapters],
  );
  const selectedAdapter = adapters.find((adapter) => adapter.targetId === formTargetId) ?? null;
  const supportsIsolation = selectedAdapter?.capabilities?.isolatedProfile !== false;
  const hasManualLabel = Boolean(labelDraft.trim() && labelDraft !== autoLabelRef.current);
  const hasManualEntry = Boolean(formEntryPath.trim() && formEntryPath !== autoEntryPathRef.current);
  const isDirty = Boolean(
    hasManualLabel ||
      hasManualEntry ||
      (userEdited && (formId.trim() || labelDraft.trim() || formEntryPath.trim())),
  );

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => () => {
    onDirtyChangeRef.current?.(false);
  }, []);

  const handlePickExecutable = async () => {
    if (!bridge?.chooseFile) return;
    const files = await bridge.chooseFile({
      title: tr("shared.harness.pickExecutableTitle", "选择本机 AI 引擎执行入口"),
      multiSelect: false,
    });
    if (files?.[0]) {
      setUserEdited(true);
      entryPathTouchedRef.current = true;
      autoEntryPathRef.current = null;
      entryPathRef.current = files[0];
      setFormEntryPath(files[0]);
    }
  };

  const createValidationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    const issues: PageSaveValidationIssue[] = [];
    const targetCheck = validateHikooIdInput(formTargetId, { required: true });
    if (!targetCheck.valid) {
      issues.push({
        fieldId: `${idPrefix}-target`,
        label: tr("shared.harness.fieldAdapter", "适配引擎"),
        message: targetCheck.message,
      });
    }
    const idCheck = validateHikooIdInput(formId, { required: false, existingIds });
    if (!idCheck.valid) {
      issues.push({
        fieldId: `${idPrefix}-id`,
        label: tr("shared.harness.fieldIdShort", "登记 ID"),
        message: idCheck.message,
      });
    }
    const entryError = validateHarnessEntryPathInput(formEntryPath);
    if (entryError) {
      issues.push({
        fieldId: `${idPrefix}-entry`,
        label: tr("shared.harness.fieldEntryPath", "可执行入口路径"),
        message: entryError,
      });
    }
    return issues;
  }, [existingIds, formEntryPath, formId, formTargetId, idPrefix]);

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!bridge || saving) return;
    setSubmitted(true);
    const targetCheck = validateHikooIdInput(formTargetId, { required: true });
    if (!targetCheck.valid) {
      toast.push({ tone: "error", text: targetCheck.message });
      focusFormField(`${idPrefix}-target`);
      return;
    }
    const idCheck = validateHikooIdInput(formId, { required: false, existingIds });
    if (!idCheck.valid) {
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField(`${idPrefix}-id`);
      return;
    }
    const entryError = validateHarnessEntryPathInput(formEntryPath);
    if (entryError) {
      toast.push({ tone: "error", text: entryError });
      focusFormField(`${idPrefix}-entry`);
      return;
    }
    setSaving(true);
    try {
      const trimmedId = formId.trim();
      const saved = await bridge.invoke<HarnessEntry>("harnesses.save", {
        ...(trimmedId ? { id: trimmedId } : {}),
        targetId: formTargetId.trim(),
        entryPath: formEntryPath.trim(),
        label: labelDraft.trim(),
        create: true,
        confirm: true,
        shareNativeAssets,
        nativeExtensions: supportsIsolation ? nativeExtensions : true,
      });
      await onSaved(saved, false);
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="sp-harness-detail">
      <DetailBar
        leading={<AvatarBadge name={labelDraft.trim() || "H"} size="s" tone="gold" />}
        title={tr("shared.harness.createTitle", "手动登记 AI 引擎")}
        onBack={isMobile ? onCancel : undefined}
        actions={
          <Button size="small" disabled={saving} onClick={onCancel}>
            {tr("shared.action.cancel", "取消")}
          </Button>
        }
      />

      <div className="sp-harness-detail-body">
        <form onSubmit={(event) => void handleSubmit(event)}>
          <ConfigSectionCard
            title={tr("shared.harness.cardTargetTitle", "执行目标与配置")}
            dirty={isDirty}
          >
            <div className="sp-form">
              {adapterOptions.length > 0 ? (
                <Field
                  label={tr("shared.harness.fieldAdapter", "适配引擎")}
                  htmlFor={`${idPrefix}-target`}
                  required
                >
                  <Select
                    id={`${idPrefix}-target`}
                    ariaLabel={tr("shared.harness.fieldAdapter", "适配引擎")}
                    options={adapterOptions}
                    value={formTargetId}
                    onChange={handleTargetChange}
                  />
                </Field>
              ) : (
                <ResourceIdField
                  id={`${idPrefix}-target`}
                  label={tr("shared.harness.fieldAdapter", "适配引擎")}
                  value={formTargetId}
                  onChange={handleTargetChange}
                  required
                  disabled={saving}
                  showEmptyError={submitted}
                  placeholder="codex-cli"
                />
              )}
              <Field label={tr("shared.harness.fieldLabel", "显示名称（可选）")} htmlFor={`${idPrefix}-label`}>
                <input
                  id={`${idPrefix}-label`}
                  className="sp-input"
                  value={labelDraft}
                  placeholder={tr("shared.harness.fieldLabelPlaceholder", "例如 Codex 本机")}
                  onChange={(event) => {
                    const next = event.target.value;
                    setUserEdited(true);
                    autoLabelRef.current = null;
                    labelDraftRef.current = next;
                    onLabelDraftChange(next);
                  }}
                />
              </Field>
              {(() => {
                const entryMeta = resolveHarnessEntryHint(adapters.find((a) => a.targetId === formTargetId));
                const entryError =
                  formEntryPath.trim()
                    ? !isAbsoluteHarnessEntryPath(formEntryPath)
                      ? validateHarnessEntryPathInput(formEntryPath)
                      : undefined
                    : submitted
                      ? validateHarnessEntryPathInput(formEntryPath)
                      : undefined;
                return (
                  <Field
                    label={tr("shared.harness.fieldEntryPath", "可执行入口路径")}
                    helpTip={
                      entryMeta.hint ? (
                        <HelpTip
                          fieldLabel={tr("shared.harness.fieldEntryPath", "可执行入口路径")}
                          content={entryMeta.hint}
                        />
                      ) : undefined
                    }
                    htmlFor={`${idPrefix}-entry`}
                    required
                    error={entryError}
                  >
                    <div className="sp-harness-file-row">
                      <input
                        id={`${idPrefix}-entry`}
                        className="sp-input sp-input--mono"
                        value={formEntryPath}
                        required
                        aria-invalid={entryError ? true : undefined}
                        placeholder={entryMeta.placeholder}
                        onChange={(event) => {
                          const next = event.target.value;
                          setUserEdited(true);
                          entryPathTouchedRef.current = true;
                          autoEntryPathRef.current = null;
                          entryPathRef.current = next;
                          setFormEntryPath(next);
                        }}
                      />
                      {bridge?.chooseFile && (
                        <Button size="small" onClick={() => void handlePickExecutable()}>
                          {tr("shared.action.browse", "浏览…")}
                        </Button>
                      )}
                    </div>
                  </Field>
                );
              })()}
              <AdvancedSection
                title={tr("shared.harness.createAdvTitle", "登记 ID 与默认原生关联选项")}
                hasError={submitted && createValidationIssues.some((i) => i.fieldId === `${idPrefix}-id`)}
                summaryItems={[
                  ...(formId.trim() ? [{ key: "id", label: tr("shared.harness.advCustomId", "自定义 ID") }] : []),
                  ...(!shareNativeAssets ? [{ key: "noShare", label: tr("shared.harness.advNoShare", "不共享资产") }] : []),
                  ...(supportsIsolation && !nativeExtensions
                    ? [{ key: "noExt", label: tr("shared.harness.advPureIso", "纯净隔离") }]
                    : []),
                ]}
              >
                <ResourceIdField
                  id={`${idPrefix}-id`}
                  label={tr("shared.harness.fieldIdOpt", "登记 ID（可选，留空自动生成）")}
                  value={formId}
                  onChange={setFormId}
                  sourceName={labelDraft}
                  fallbackPrefix="harness"
                  existingIds={existingIds}
                  required={false}
                  disabled={saving}
                  placeholder="codex-local"
                />
                <div className="sp-harness-native-opts">
                  <div className="sp-harness-check-row">
                    <input
                      id={`${idPrefix}-create-share`}
                      type="checkbox"
                      checked={shareNativeAssets}
                      disabled={saving}
                      onChange={(event) => setShareNativeAssets(event.target.checked)}
                    />
                    <div className="sp-field-label-row">
                      <label htmlFor={`${idPrefix}-create-share`}>
                        <strong>{tr("shared.harness.shareToggleTitle", "共享原生 Skills 与 MCP 到 Hikoo（跨引擎可用）")}</strong>
                      </label>
                      <HelpTip
                        fieldLabel={tr("shared.harness.shareToggleTitle", "共享原生 Skills 与 MCP 到 Hikoo（跨引擎可用）")}
                        content={tr(
                          "shared.tip.harness.nativeShare",
                          "只读软链本机已有 Skills 与 MCP 供多工具共用（索引位于 {hikooHome}），绝不改动原工具文件，随时可关闭。",
                          { hikooHome: formatHikooHomeDisplay(bridge?.hikooHome, bridge?.homeDir) },
                        )}
                      />
                    </div>
                  </div>
                  <div className={`sp-harness-check-row${!supportsIsolation ? " is-disabled" : ""}`}>
                    <input
                      id={`${idPrefix}-create-ext`}
                      type="checkbox"
                      checked={supportsIsolation ? nativeExtensions : true}
                      disabled={saving || !supportsIsolation}
                      onChange={(event) => setNativeExtensions(event.target.checked)}
                    />
                    <div className="sp-field-label-row">
                      <label htmlFor={`${idPrefix}-create-ext`}>
                        <strong>{tr("shared.harness.extToggleTitle", "本机原生引擎直通原生插件与配置")}</strong>
                      </label>
                      <HelpTip
                        fieldLabel={tr("shared.harness.extToggleTitle", "本机原生引擎直通原生插件与配置")}
                        content={
                          supportsIsolation
                            ? tr("shared.harness.extToggleDesc", "")
                            : tr("shared.harness.extToggleNoIso", "")
                        }
                      />
                    </div>
                  </div>
                </div>
              </AdvancedSection>
            </div>
          </ConfigSectionCard>
        </form>
      </div>
      <PageSaveBar
        mode="create"
        dirty={isDirty}
        saving={saving}
        validationIssues={createValidationIssues}
        onValidationBlocked={() => setSubmitted(true)}
        saveLabel={tr("shared.harness.submitRegister", "登记并信任")}
        cancelLabel={tr("shared.action.cancel", "取消")}
        onCancel={onCancel}
        onSave={() => void handleSubmit()}
      />
    </div>
  );
}

export interface HarnessScanPaneProps {
  harnesses: readonly HarnessEntry[];
  adapters: readonly HarnessAdapterSummary[];
  discovered: readonly DiscoveredHarnessItem[];
  discovering: boolean;
  focusTargetId?: string | null;
  isMobile: boolean;
  onClose: () => void;
  onRescan: () => Promise<void>;
  onSaved: (entry: HarnessEntry, isEdit: boolean) => Promise<void>;
}

const VERSIONED_HARNESS_PATH = /(?:\/|\\)claude-code(?:\/|\\)\d+\.\d+/i;

export function isVersionedHarnessPath(entryPath: string): boolean {
  return VERSIONED_HARNESS_PATH.test(entryPath);
}

export function groupDiscoveredHarnesses(
  discovered: readonly DiscoveredHarnessItem[],
  registeredByKey: ReadonlyMap<string, string>,
): Array<{ targetId: string; primary: DiscoveredHarnessItem; extras: DiscoveredHarnessItem[] }> {
  const byTarget = new Map<string, DiscoveredHarnessItem[]>();
  for (const item of discovered) {
    const list = byTarget.get(item.targetId) ?? [];
    list.push(item);
    byTarget.set(item.targetId, list);
  }
  const rank = (item: DiscoveredHarnessItem) => {
    const reg = registeredByKey.get(`${item.targetId}\0${item.resolvedEntry}`) ?? item.registeredId;
    if (reg) return 3;
    if (item.available && !isVersionedHarnessPath(item.entryPath)) return 2;
    if (item.available) return 1;
    return 0;
  };
  return [...byTarget.entries()].map(([targetId, items]) => {
    const ordered = [...items].sort((a, b) => rank(b) - rank(a));
    return { targetId, primary: ordered[0], extras: ordered.slice(1) };
  });
}

export function HarnessScanPane({
  harnesses,
  adapters,
  discovered,
  discovering,
  focusTargetId,
  isMobile,
  onClose,
  onRescan,
  onSaved,
}: HarnessScanPaneProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [shareNativeAssets, setShareNativeAssets] = useState(true);
  const [nativeExtensions, setNativeExtensions] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedTargets, setExpandedTargets] = useState<ReadonlySet<string>>(() => new Set());
  const setNotice = (next: { tone: NoticeTone; text: string } | null) => {
    if (next) toast.push({ tone: next.tone, text: next.text });
  };

  const registeredByKey = useMemo(
    () => new Map(harnesses.map((entry) => [`${entry.targetId}\0${entry.resolvedEntry}`, entry.id])),
    [harnesses],
  );
  const harnessById = useMemo(
    () => new Map(harnesses.map((entry) => [entry.id, entry])),
    [harnesses],
  );
  const groupedDiscovered = useMemo(
    () => groupDiscoveredHarnesses(discovered, registeredByKey),
    [discovered, registeredByKey],
  );
  const registeredTargetIds = useMemo(
    () => new Set(harnesses.map((entry) => entry.targetId)),
    [harnesses],
  );
  const discoveredTargetIds = useMemo(
    () => new Set(discovered.filter((item) => item.available).map((item) => item.targetId)),
    [discovered],
  );
  const uninstalledGuides = useMemo(
    () => selectUninstalledGuideAdapters(adapters, registeredTargetIds, discoveredTargetIds),
    [adapters, registeredTargetIds, discoveredTargetIds],
  );

  const handleRegisterDiscovered = async (
    item: DiscoveredHarnessItem,
    registeredEntry?: HarnessEntry,
  ) => {
    if (!bridge || busyKey) return;
    const key = `reg:${item.targetId}:${item.entryPath}`;
    setBusyKey(key);
    setNotice(null);
    try {
      const adapterInfo = adapters.find((adapter) => adapter.targetId === item.targetId);
      const supportsIsolation = adapterInfo?.capabilities?.isolatedProfile !== false;
      const expectedResolvedEntry = item.resolvedEntry?.trim() ? item.resolvedEntry : undefined;
      const saved = await bridge.invoke<HarnessEntry>(
        "harnesses.save",
        registeredEntry
          ? {
              id: registeredEntry.id,
              targetId: registeredEntry.targetId,
              entryPath: registeredEntry.entryPath,
              ...(registeredEntry.label !== undefined ? { label: registeredEntry.label } : {}),
              create: false,
              confirm: true,
              ...(expectedResolvedEntry ? { expectedResolvedEntry } : {}),
              shareNativeAssets: registeredEntry.shareNativeAssets !== false,
              nativeExtensions: registeredEntry.nativeExtensions !== false,
            }
          : {
              targetId: item.targetId,
              entryPath: item.entryPath,
              label: stripHarnessDisplaySuffix(item.displayName),
              create: true,
              confirm: true,
              ...(expectedResolvedEntry ? { expectedResolvedEntry } : {}),
              shareNativeAssets,
              nativeExtensions: supportsIsolation ? nativeExtensions : true,
            },
      );
      await onSaved(saved, Boolean(registeredEntry));
    } catch (error) {
      setNotice({ tone: "error", text: formatVortexError(error) });
    } finally {
      setBusyKey(null);
    }
  };

  const renderDiscoverRow = (item: DiscoveredHarnessItem, isExtra = false) => {
    const key = `reg:${item.targetId}:${item.entryPath}`;
    const registeredId =
      registeredByKey.get(`${item.targetId}\0${item.resolvedEntry}`) ?? item.registeredId;
    const registeredEntry = registeredId ? harnessById.get(registeredId) : undefined;
    const registeredState = registeredEntry
      ? !registeredEntry.available
        ? "unavailable"
        : (registeredEntry.approvalState ?? (registeredEntry.granted ? "granted" : "pending"))
      : registeredId
        ? "unloaded"
        : null;
    const versioned = isVersionedHarnessPath(item.entryPath);
    const cleanName = stripHarnessDisplaySuffix(item.displayName);
    const itemDisplayName = item.version ? `${cleanName} ${item.version}` : cleanName;
    const regAria = tr("shared.harness.registerOneClickAria", "一键登记并信任 {name}", {
      name: itemDisplayName,
    });
    const trustAria = tr("shared.harness.trustOneClickAria", "一键信任 {name}", {
      name: itemDisplayName,
    });
    return (
      <div className={`sp-harness-discover-row${isExtra ? " sp-harness-discover-row--extra" : ""}`} key={key}>
        <div className="sp-harness-discover-main">
          <div className="sp-harness-discover-head">
            <strong title={item.targetId}>{cleanName}</strong>
            {item.version && <span className="sp-meta">{item.version}</span>}
          </div>
          <span className="sp-mono sp-harness-path">{item.entryPath}</span>
          {versioned && (
            <span className="sp-meta sp-harness-version-warn">
              {tr("shared.harness.versionedPathWarn", "路径含版本号，应用自动升级后如失效请重新扫描")}
            </span>
          )}
          {!item.available && item.reason && <span className="sp-field-error">{item.reason}</span>}
        </div>
        <div className="sp-harness-discover-end">
          {registeredState === "granted" && registeredId ? (
            <StatusBadge tone="ok">
              {tr("shared.harness.registeredBadge", "已登记 ({id})", { id: registeredId })}
            </StatusBadge>
          ) : registeredState === "unloaded" && registeredId ? (
            <StatusBadge tone="waiting">
              {tr("shared.harness.registeredPendingRefresh", "已登记 · 请刷新 ({id})", { id: registeredId })}
            </StatusBadge>
          ) : (registeredState === "pending" || registeredState === "changed") && registeredEntry ? (
            <>
              <StatusBadge tone="waiting">
                {registeredState === "changed"
                  ? tr("shared.harness.statusChangedShort", "需重新确认")
                  : tr("shared.harness.statusPending", "待确认")}
              </StatusBadge>
              <Button
                size="small"
                variant="primary"
                aria-label={trustAria}
                busy={busyKey === key}
                disabled={Boolean(busyKey) || !item.available}
                onClick={() => void handleRegisterDiscovered(item, registeredEntry)}
              >
                {registeredState === "changed"
                  ? tr("shared.harness.retrustOneClick", "核对并信任")
                  : tr("shared.harness.trustOneClick", "一键信任")}
              </Button>
            </>
          ) : registeredState === "unavailable" ? (
            <StatusBadge tone="error">
              {tr("shared.harness.statusUnavailable", "不可用")}
            </StatusBadge>
          ) : (
            <Button
              size="small"
              variant="primary"
              aria-label={regAria}
              busy={busyKey === key}
              disabled={Boolean(busyKey) || !item.available}
              onClick={() => void handleRegisterDiscovered(item)}
            >
              {tr("shared.harness.registerOneClick", "一键启用")}
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="sp-harness-detail">
      <DetailBar
        leading={<AvatarBadge name="S" size="s" tone="ink" />}
        title={tr("shared.harness.scanTitle", "扫描本机 AI 引擎安装")}
        onBack={isMobile ? onClose : undefined}
        actions={
          <>
            <Button size="small" busy={discovering} disabled={Boolean(busyKey)} onClick={() => void onRescan()}>
              {tr("shared.harness.rescan", "重新扫描")}
            </Button>
            <Button size="small" disabled={Boolean(busyKey)} onClick={onClose}>
              {tr("shared.action.close", "关闭")}
            </Button>
          </>
        }
      />

      <div className="sp-harness-detail-body">
        <AdvancedSection
          title={tr("shared.harness.scanDefaultsTitle", "登记默认原生关联选项")}
          summaryItems={[
            ...(!shareNativeAssets ? [{ key: "noShare", label: tr("shared.harness.advNoShare", "不共享资产") }] : []),
            ...(!nativeExtensions ? [{ key: "noExt", label: tr("shared.harness.advPureIso", "纯净隔离") }] : []),
          ]}
        >
          <div className="sp-harness-native-opts">
            <div className="sp-harness-check-row">
              <input
                id="sp-scan-share-native"
                type="checkbox"
                checked={shareNativeAssets}
                disabled={Boolean(busyKey)}
                onChange={(event) => setShareNativeAssets(event.target.checked)}
              />
              <div className="sp-field-label-row">
                <label htmlFor="sp-scan-share-native">
                  <strong>{tr("shared.harness.shareToggleTitle", "共享原生 Skills 与 MCP 到 Hikoo（跨引擎可用）")}</strong>
                </label>
                <HelpTip
                  fieldLabel={tr("shared.harness.shareToggleTitle", "共享原生 Skills 与 MCP 到 Hikoo（跨引擎可用）")}
                  content={tr(
                    "shared.tip.harness.nativeShare",
                    "只读软链本机已有 Skills 与 MCP 供多工具共用（索引位于 {hikooHome}），绝不改动原工具文件，随时可关闭。",
                    { hikooHome: formatHikooHomeDisplay(bridge?.hikooHome, bridge?.homeDir) },
                  )}
                />
              </div>
            </div>
            <div className="sp-harness-check-row">
              <input
                id="sp-scan-native-ext"
                type="checkbox"
                checked={nativeExtensions}
                disabled={Boolean(busyKey)}
                onChange={(event) => setNativeExtensions(event.target.checked)}
              />
              <div className="sp-field-label-row">
                <label htmlFor="sp-scan-native-ext">
                  <strong>{tr("shared.harness.extToggleTitle", "本机原生引擎直通原生插件与配置")}</strong>
                </label>
                <HelpTip
                  fieldLabel={tr("shared.harness.extToggleTitle", "本机原生引擎直通原生插件与配置")}
                  content={tr("shared.harness.extToggleDesc", "")}
                />
              </div>
            </div>
          </div>
        </AdvancedSection>

        <ConfigSectionCard
          title={tr("shared.harness.discoveredTitle", "已发现的本机安装")}
          count={groupedDiscovered.length}
        >
          {groupedDiscovered.length === 0 ? (
            <p className="sp-meta">
              {discovering
                ? tr("shared.harness.scanningText", "正在扫描本机已安装的 CLI 与桌面端 AI 引擎…")
                : tr("shared.harness.discoveredEmpty", "暂未自动发现本机安装；若位于自定义路径，请点击上方「手动登记」。")}
            </p>
          ) : (
            <div className="sp-harness-discover-list">
              {groupedDiscovered.map(({ targetId, primary, extras }) => {
                const expanded = expandedTargets.has(targetId);
                return (
                  <div className="sp-harness-discover-group" key={targetId}>
                    {renderDiscoverRow(primary)}
                    {extras.length > 0 && (
                      <div className="sp-harness-discover-fold">
                        <button
                          type="button"
                          className="sp-harness-fold-toggle"
                          aria-expanded={expanded}
                          onClick={() =>
                            setExpandedTargets((prev) => {
                              const next = new Set(prev);
                              if (next.has(targetId)) next.delete(targetId);
                              else next.add(targetId);
                              return next;
                            })
                          }
                        >
                          {expanded
                            ? tr("shared.harness.hideExtras", "收起其余 {count} 个旧版本 / 备用入口", { count: extras.length })
                            : tr("shared.harness.showExtras", "展开其余 {count} 个旧版本 / 备用入口", { count: extras.length })}
                        </button>
                        {expanded && (
                          <div className="sp-harness-discover-extras">
                            {extras.map((extra) => renderDiscoverRow(extra, true))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </ConfigSectionCard>

        {uninstalledGuides.length > 0 && (
          <ConfigSectionCard
            title={tr("shared.installGuide.sectionTitle", "还没装的工具 · 安装方法")}
            count={uninstalledGuides.length}
          >
            <HarnessUninstalledGuideList
              items={uninstalledGuides}
              focusTargetId={focusTargetId}
              discovering={discovering}
              onRescan={() => void onRescan()}
            />
          </ConfigSectionCard>
        )}
      </div>
    </div>
  );
}
