import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  type AdapterCapabilitySummary,
  type HarnessAccountsChangedEvent,
  type HarnessAccountsListResult,
  type HarnessAccountSummary,
  type HarnessNativeAssetsResult,
  type QuotaChangedEvent,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { formatTargetDisplayLabel } from "../readable-label.js";
import { tr } from "../../i18n.js";
import { ActionMenu } from "../action-menu.js";
import { AdvancedSection, type AdvancedSummaryItem } from "../advanced-section.js";
import { AccountAuthDialog, resolveAccountEngineName } from "../account-auth-dialog.js";
import { AvatarBadge } from "../avatar-badge.js";
import { formatHikooHomeDisplay, useUiBridge, useUiEvent, useUiLocale } from "../bridge.js";
import {
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  PageSaveBar,
  usePageDraftState,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "../config-card.js";
import { Button, Notice, StatusBadge } from "../controls.js";
import { UserTagEditor } from "../dual-tag-fields.js";
import { formatVortexError } from "../errors.js";
import { HarnessAccountsPanel } from "../harness-accounts-panel.js";
import {
  HarnessReadonlyAdapterField,
  HarnessTrustPathSummary,
  formatHarnessUnavailableError,
  isAbsoluteHarnessEntryPath,
  resolveHarnessEntryHint,
  validateHarnessEntryPathInput,
} from "../harness-detail.js";
import { HarnessInstallGuideCard } from "../harness-install-guide.js";
import type { HarnessAdapterSummary, HarnessEntry } from "../harness-manager.js";
import { HelpTip } from "../help-tip.js";
import { Field } from "../inputs.js";
import { DetailBar, PropList } from "../layout.js";
import { usePaperToast } from "../paper-toast.js";
import { ModelEffortCascader, cmodelTr } from "../cascading-model-select.js";
import { useModelAndEffortData } from "../model-effort-fields.js";
import {
  createQuotaOverlayTracker,
  hasVisibleQuota,
  recordQuotaOverlay,
  resolveFreshQuota,
} from "../quota-display.js";
import { QuotaMetricGrid, SubscriptionExpiryControl } from "../quota-components/index.js";
import {
  supportsDesktopDirectory,
  unifiedLaunchUnsupportedHint,
} from "../tui-support.js";
import {
  resolveBaseLaunchCopy,
  resolveBaseStatus,
  resolveDesktopLoginCardMeta,
  resolveHarnessProbeStatus,
} from "./harness-probe-status.js";
import { IdentityCoreSpecsBar } from "./IdentityCoreSpecsBar.js";
import { IdentityReferencesSection } from "./IdentityReferencesSection.js";
import { HarnessSupplyPoolPanel } from "./HarnessSupplyPoolPanel.js";
import { quotaToDisplaySnapshot } from "./account-pool-view.js";
import {
  matchHarnessNativeAssets,
  resolveBaseCoreSpecs,
  resolveEffectiveHarnessCapabilities,
  type IdentityGatewaySummary,
  type IdentityLaunchRequest,
  type IdentityNoticeMessage,
  type IdentityWorkbenchItem,
} from "./model.js";

export type BaseHarnessSubTab = "install" | "accounts" | "native" | "launch";

export interface HarnessBaseDetailProps {
  harness: HarnessEntry;
  /** Live quota snapshot merged from `quota.list` / `quota.changed`; falls back to `harness.quota`. */
  harnessQuota?: UnifiedQuotaSnapshot | null;
  quotasLoaded?: boolean;
  harnessesLoaded?: boolean;
  harnessesLoadError?: string | null;
  adapters: readonly HarnessAdapterSummary[];
  harnessCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  gateways?: readonly IdentityGatewaySummary[];
  gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  derivedChildren: readonly IdentityWorkbenchItem[];
  issues: ReadonlyArray<{ kind?: string; file: string; message: string }>;
  notice: IdentityNoticeMessage | null;
  busyKey: string | null;
  nativeAssets: HarnessNativeAssetsResult | null;
  nativeLoading: boolean;
  nativeBusy: boolean;
  surface?: "embedded" | "standalone";
  active?: boolean;
  refreshKey?: number;
  isMobile: boolean;
  requestedSubTab?: { seq: number; tab: BaseHarnessSubTab } | null;
  onBack: () => void;
  onApprove: (entry: HarnessEntry) => void;
  onSaved: (entry: HarnessEntry, isEdit: boolean) => Promise<void>;
  onRequestRemove: (entry: HarnessEntry) => void;
  onSyncNative: (entry: HarnessEntry) => void;
  onRefreshQuota: (entry: HarnessEntry) => void | Promise<unknown>;
  onRetryHarnesses?: () => void;
  onRescan?: () => void;
  rescanning?: boolean;
  onOpenGateKeygen?: (gatewayId?: string) => void;
  onAccountsChanged: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSelectDerived: (identityId: string) => void;
  onCreateDerived: (parentHarnessId: string) => void;
  onLaunch: (request: IdentityLaunchRequest) => void;
  onOpenDesktop: () => void;
  onOpenShellDebug: () => void;
}

export { resolveDesktopLoginCardMeta };

export function HarnessBaseDetail({
  harness,
  harnessQuota,
  quotasLoaded = true,
  harnessesLoaded = true,
  harnessesLoadError = null,
  adapters,
  harnessCapabilities,
  gateways = [],
  gatewayQuotasById,
  derivedChildren,
  issues,
  notice: _notice,
  busyKey,
  nativeAssets,
  nativeLoading,
  nativeBusy,
  surface = "embedded",
  active = true,
  refreshKey = 0,
  isMobile,
  requestedSubTab,
  onBack,
  onApprove,
  onSaved,
  onRequestRemove,
  onSyncNative,
  onRefreshQuota,
  onRetryHarnesses,
  onRescan,
  rescanning = false,
  onOpenGateKeygen,
  onAccountsChanged,
  onDirtyChange,
  onSelectDerived,
  onCreateDerived,
  onLaunch,
  onOpenDesktop,
  onOpenShellDebug,
}: HarnessBaseDetailProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();

  const [subTab, setSubTab] = useState<BaseHarnessSubTab>("install");
  const matchedNativeAssets = matchHarnessNativeAssets(nativeAssets, harness.id);
  const savedShareEnabled = matchedNativeAssets ? matchedNativeAssets.shareNativeAssets : harness.shareNativeAssets !== false;
  const savedNativeExtEnabled = matchedNativeAssets ? matchedNativeAssets.nativeExtensions : harness.nativeExtensions !== false;
  const supportsIsolation = matchedNativeAssets ? matchedNativeAssets.isolatedProfile : harness.isolatedProfile !== false;
  const savedUserTags = useMemo(() => harness.userTags ?? [], [harness.userTags]);

  const serverDraft = useMemo(
    () => ({
      label: harness.label ?? "",
      entryPath: harness.entryPath,
      defaultModel: harness.defaultModel ?? "",
      defaultEffort: harness.defaultReasoningEffort ?? "",
      shareNativeAssets: savedShareEnabled,
      nativeExtensions: savedNativeExtEnabled,
      userTags: savedUserTags,
    }),
    [
      harness.label,
      harness.entryPath,
      harness.defaultModel,
      harness.defaultReasoningEffort,
      savedShareEnabled,
      savedNativeExtEnabled,
      savedUserTags,
    ],
  );
  const pageDraft = usePageDraftState(serverDraft, { entityKey: harness.id });
  const {
    label: formLabel,
    entryPath: formEntryPath,
    defaultModel: formDefaultModel,
    defaultEffort: formDefaultEffort,
    shareNativeAssets: formShareNativeAssets,
    nativeExtensions: formNativeExtensions,
    userTags: formUserTags,
  } = pageDraft.draft;
  const [saving, setSaving] = useState(false);

  const [accounts, setAccounts] = useState<HarnessAccountSummary[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const accountsSeqRef = useRef(0);
  const quotaOverlayRef = useRef(createQuotaOverlayTracker());
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const adaptersByTarget = useMemo(() => {
    const map = new Map<string, HarnessAdapterSummary>();
    for (const item of adapters) map.set(item.targetId, item);
    return map;
  }, [adapters]);

  const adapter = adaptersByTarget.get(harness.targetId);
  const effectiveCapabilities = useMemo(
    () =>
      resolveEffectiveHarnessCapabilities({
        harnessId: harness.id,
        targetId: harness.targetId,
        harness,
        harnessCapabilities,
        adaptersByTarget,
      }),
    [adaptersByTarget, harness, harnessCapabilities],
  );
  const adapterName = resolveAccountEngineName(harness.targetId, adapter?.displayName);
  const harnessUnverified = !harnessesLoaded;
  const probeStatus = resolveHarnessProbeStatus({
    harness: harnessUnverified ? undefined : harness,
    adapter,
    harnessId: harness.id,
    targetId: harness.targetId,
    effectiveCapabilities,
    harnessCapabilities,
  });
  const supportsAccounts = !probeStatus.probeFailed && Boolean(effectiveCapabilities?.identityLogin);
  const supportsSupplyGateway =
    !probeStatus.probeFailed &&
    effectiveCapabilities?.modelOverride !== false &&
    (effectiveCapabilities?.supportedModelProtocols?.length ?? 0) > 0;
  const { supportsTui, supportsDesktop, isDesktopEngine } = probeStatus;
  const supportsDesktopDir = supportsDesktopDirectory(effectiveCapabilities);
  const status = harnessUnverified
    ? {
        key: "unverified" as const,
        tone: (harnessesLoadError ? "error" : "waiting") as "error" | "waiting",
        label: harnessesLoadError
          ? tr("shared.harness.statusVerifyFailed", "核验失败")
          : tr("shared.harness.statusVerifying", "核验中…"),
      }
    : resolveBaseStatus(harness);
  const desktopLoginMeta = resolveDesktopLoginCardMeta(harness);
  const resolvedQuota = harnessQuota !== undefined ? harnessQuota : (harness.quota ?? null);
  const hasNativeQuota = hasVisibleQuota(resolvedQuota);
  const showNativeQuotaCard = hasNativeQuota || adapter?.supportsOfflineQuota === true;
  const externalKeyConfig = effectiveCapabilities?.externalKeyConfig;
  const isAutoModelsJsonKeygen =
    externalKeyConfig === "workbuddy-models-json" || externalKeyConfig === "codebuddy-models-json";
  const modelEffort = useModelAndEffortData({
    supplyMode: "native",
    harnessId: !harnessUnverified && harness.available && status.key === "granted" ? harness.id : undefined,
    capabilities: effectiveCapabilities,
  });
  const coreSpecs = useMemo(() => {
    void locale;
    return resolveBaseCoreSpecs({
      engineName: adapterName,
      candidates: modelEffort.candidates,
      discovered: modelEffort.discovered,
      capabilities: effectiveCapabilities,
      defaultModel: harness.defaultModel,
      defaultReasoningEffort: harness.defaultReasoningEffort,
    });
  }, [
    adapterName,
    effectiveCapabilities,
    harness.defaultModel,
    harness.defaultReasoningEffort,
    locale,
    modelEffort.candidates,
    modelEffort.discovered,
  ]);
  const nativeQuotaRefreshing =
    busyKey === `quota:harness:${harness.id}` || busyKey === `quota:${harness.id}`;
  const nativeQuotaNode = useMemo(() => {
    void locale;
    const rawQuota: UnifiedQuotaSnapshot | null =
      harnessQuota !== undefined ? harnessQuota : (harness.quota ?? null);
    if (!showNativeQuotaCard) {
      return (
        <div className="sp-sub-exp-strip" data-harness-subscription-strip={harness.id}>
          <span className="sp-sub-exp-strip-label">
            {tr("shared.quotaSub.sectionTitle", "订阅到期")}
          </span>
          <SubscriptionExpiryControl
            scope="harness"
            scopeId={harness.id}
            subjectName={harness.name}
            subscriptionExpiresAt={rawQuota?.subscriptionExpiresAt}
            subscriptionOverride={rawQuota?.subscriptionOverride}
            variant="compact"
            showShortDate
          />
        </div>
      );
    }
    const quotaPending = (!quotasLoaded || !harnessesLoaded) && !hasNativeQuota;
    return (
      <QuotaMetricGrid
        variant="overview"
        title={tr("shared.quota.slotTitle", "剩余额度")}
        snapshot={
          hasNativeQuota
            ? quotaToDisplaySnapshot(rawQuota)
            : quotaPending
              ? {
                  state: "unknown",
                  statusLabel: tr("shared.quota.loadingShort", "额度载入中…"),
                  message: tr("shared.quota.loadingHint", "正在载入额度与账号信息…"),
                  ...(rawQuota?.subscriptionExpiresAt
                    ? { subscriptionExpiresAt: rawQuota.subscriptionExpiresAt }
                    : {}),
                  ...(rawQuota?.subscriptionOverride
                    ? { subscriptionOverride: rawQuota.subscriptionOverride }
                    : {}),
                }
              : rawQuota
                ? quotaToDisplaySnapshot(rawQuota)
                : null
        }
        subscriptionTarget={{
          scope: "harness",
          scopeId: harness.id,
          subjectName: harness.name,
        }}
        unsupportedReason={hasNativeQuota || quotaPending ? undefined : "not-queried"}
        showSourceBadge
        sourceKind="harness"
        refreshing={nativeQuotaRefreshing || quotaPending}
        refreshDisabled={quotaPending}
        refreshDisabledReason={quotaPending ? tr("shared.quota.loadingHint", "正在载入额度与账号信息…") : undefined}
        onRefresh={() => onRefreshQuota(harness)}
      />
    );
  }, [harness, harnessQuota, harnessesLoaded, hasNativeQuota, locale, nativeQuotaRefreshing, onRefreshQuota, quotasLoaded, showNativeQuotaCard]);

  const loadAccounts = useCallback(async () => {
    if (!bridge || !supportsAccounts) {
      setAccounts([]);
      setAccountsLoading(false);
      return;
    }
    const seq = ++accountsSeqRef.current;
    const quotaSinceSeq = quotaOverlayRef.current.seq;
    setAccountsLoading(true);
    try {
      const res = await bridge.invoke<HarnessAccountsListResult>("harnessAccounts.list", {
        targetId: harness.targetId,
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
  }, [bridge, harness.targetId, supportsAccounts]);

  useEffect(() => {
    setAccounts([]);
    void loadAccounts();
  }, [loadAccounts]);

  useUiEvent<HarnessAccountsChangedEvent>(HARNESS_ACCOUNTS_CHANGED_EVENT, (ev) => {
    if (!supportsAccounts) return;
    if (ev?.targetId && ev.targetId !== harness.targetId) return;
    void loadAccounts();
  });
  useUiEvent<QuotaChangedEvent>(CORE_QUOTA_CHANGED_EVENT, (ev) => {
    if (!supportsAccounts || !ev || ev.scope !== "account" || !ev.scopeId) return;
    const snap = ev.snapshot ?? null;
    recordQuotaOverlay(quotaOverlayRef.current, "account", ev.scopeId, snap);
    setAccounts((prev) =>
      prev.some((acc) => acc.id === ev.scopeId)
        ? prev.map((acc) => (acc.id === ev.scopeId ? { ...acc, quota: snap } : acc))
        : prev,
    );
  });

  useEffect(() => {
    if (!requestedSubTab) return;
    setSubTab(requestedSubTab.tab);
  }, [requestedSubTab?.seq, requestedSubTab?.tab]);

  const entryPathChanged = formEntryPath !== harness.entryPath;
  const installDirty =
    entryPathChanged ||
    formLabel.trim() !== (harness.label ?? "").trim() ||
    formDefaultModel.trim() !== (harness.defaultModel ?? "").trim() ||
    formDefaultEffort.trim() !== (harness.defaultReasoningEffort ?? "").trim();
  const tagsDirty = JSON.stringify(formUserTags) !== JSON.stringify(savedUserTags);
  const nativeDirty =
    formShareNativeAssets !== savedShareEnabled ||
    (supportsIsolation && formNativeExtensions !== savedNativeExtEnabled);
  const isDirty = installDirty || tagsDirty || nativeDirty;

  useEffect(() => {
    onDirtyChangeRef.current(isDirty);
  }, [isDirty]);

  useEffect(() => () => {
    onDirtyChangeRef.current(false);
  }, []);

  const shareEnabled = formShareNativeAssets;
  const nativeExtEnabled = formNativeExtensions;
  const nativeCount = matchedNativeAssets
    ? matchedNativeAssets.skills.length + matchedNativeAssets.mcps.length + matchedNativeAssets.plugins.length
    : harness.nativeSummary
      ? harness.nativeSummary.skills + harness.nativeSummary.mcps + harness.nativeSummary.plugins
      : 0;

  const entryMeta = resolveHarnessEntryHint(adapter);
  const harnessIssues = issues.filter((item) => !item.kind || item.kind === "harness");

  const handlePickExecutable = async () => {
    if (!bridge?.chooseFile) return;
    const files = await bridge.chooseFile({
      title: tr("shared.harness.pickExecutableTitle", "选择 Harness 执行入口"),
      multiSelect: false,
    });
    if (files?.[0]) pageDraft.patchDraft({ entryPath: files[0] });
  };

  const handleSaveEdit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!bridge || saving || !isDirty || !formEntryPath.trim() || !harness.targetId.trim() || Boolean(busyKey)) return;
    const submittedDraft = pageDraft.draft;
    setSaving(true);
    try {
      const saved = await bridge.invoke<HarnessEntry>("harnesses.save", {
        id: harness.id,
        targetId: harness.targetId,
        entryPath: entryPathChanged ? formEntryPath.trim() : harness.entryPath,
        label: formLabel.trim(),
        defaultModel: formDefaultModel.trim(),
        defaultReasoningEffort: formDefaultEffort.trim(),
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
          defaultModel: saved.defaultModel ?? "",
          defaultEffort: saved.defaultReasoningEffort ?? "",
          shareNativeAssets: saved.shareNativeAssets !== false,
          nativeExtensions: saved.nativeExtensions !== false,
          userTags: saved.userTags ?? formUserTags,
        },
        harness.id,
        submittedDraft,
      );
      await onSaved(saved, true);
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setSaving(false);
    }
  };

  const editValidationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (!isDirty) return [];
    const issues: PageSaveValidationIssue[] = [];
    const entryError = validateHarnessEntryPathInput(formEntryPath);
    if (entryError) {
      issues.push({
        fieldId: `${idPrefix}-entry`,
        label: tr("shared.harness.fieldEntryPath", "可执行入口路径"),
        message: entryError,
        tabId: "install",
      });
    }
    return issues;
  }, [formEntryPath, idPrefix, isDirty]);

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    const out: PageSaveBarDirtySection[] = [];
    if (installDirty || tagsDirty) {
      out.push({
        id: "install",
        label: tr("shared.identity.baseTabInstall", "安装与信任"),
        onJump: () => setSubTab("install"),
      });
    }
    if (nativeDirty) {
      out.push({
        id: "native",
        label: tr("shared.identity.baseTabNative", "原生扩展与资产共享"),
        onJump: () => setSubTab("native"),
      });
    }
    return out;
  }, [installDirty, nativeDirty, tagsDirty]);

  const canLaunchAny = !probeStatus.probeFailed && (supportsTui || supportsDesktop);
  const directDesktopOnly = !supportsTui && supportsDesktop && !supportsDesktopDir;
  const launchUnsupportedHint = canLaunchAny || probeStatus.probeFailed ? undefined : unifiedLaunchUnsupportedHint();
  const baseLaunchCopy = resolveBaseLaunchCopy({
    supportsTui,
    supportsDesktop,
    supportsDesktopDir,
    probeFailed: probeStatus.probeFailed,
  });
  const baseLaunchDisabled = harnessUnverified || !harness.available || status.key !== "granted" || !canLaunchAny;
  const baseLaunchTitle = harnessUnverified
    ? harnessesLoadError
      ? tr("shared.harness.launchVerifyFailed", "引擎信任状态核验失败，请重试后再启动。")
      : tr("shared.harness.launchVerifying", "正在核验引擎可用性与信任状态，请稍候。")
    : !harness.available || status.key !== "granted"
      ? tr("shared.identity.launchNeedTrust", "请先在「安装与信任」确认信任并确保执行入口可用后再启动。")
      : launchUnsupportedHint;

  return (
    <div className="sp-harness-detail" data-identity-detail="base" data-harness-id={harness.id}>
      <DetailBar
        leading={
          <AvatarBadge
            name={harness.name}
            size="m"
            tone={status.tone === "ok" ? "gold" : "seal"}
            status={status.tone}
          />
        }
        title={harness.name}
        subtitle={
          adapterName !== harness.name
            ? `${tr("shared.identity.baseSubtitlePrefix", "基类引擎")} · ${adapterName}`
            : `${tr("shared.identity.baseSubtitlePrefix", "基类引擎")} · ${status.label}`
        }
        onBack={isMobile ? onBack : undefined}
        actions={
          <>
            <Button
              size="small"
              variant="primary"
              data-action="launch-base-identity"
              disabled={baseLaunchDisabled}
              title={baseLaunchTitle}
              onClick={() =>
                onLaunch({
                  ref: { harness: harness.id },
                  identityName: harness.name,
                  harnessId: harness.id,
                })
              }
            >
              {tr("shared.identity.launchBtn", "启动")}
            </Button>
            <Button
              size="small"
              data-action="derive-from-base-detail"
              onClick={() => onCreateDerived(harness.id)}
            >
              {tr("shared.identity.deriveBtn", "+ 派生身份")}
            </Button>
            {!harnessUnverified && harness.available && status.key !== "granted" && (
              <Button
                size="small"
                variant="primary"
                busy={busyKey === `approve:${harness.id}`}
                disabled={Boolean(busyKey) || saving}
                onClick={() => onApprove(harness)}
              >
                {status.key === "changed"
                  ? tr("shared.harness.reapprove", "重新确认信任")
                  : tr("shared.harness.approve", "确认信任")}
              </Button>
            )}
            <ActionMenu
              ariaLabel={tr("shared.action.more", "更多操作")}
              disabled={Boolean(busyKey) || saving}
              items={[
                {
                  id: "remove",
                  label: tr("shared.action.remove", "移除"),
                  danger: true,
                  disabled: Boolean(busyKey) || saving,
                  onSelect: () => onRequestRemove(harness),
                },
              ]}
            />
          </>
        }
      />

      <div className="sp-harness-detail-body">
        <IdentityCoreSpecsBar specs={coreSpecs} quotaSlot={nativeQuotaNode} />
        <IdentityReferencesSection
          harnessId={harness.id}
          surface={surface}
          active={active}
          refreshKey={refreshKey}
        />

        {harnessIssues.length > 0 && (
          <Notice
            tone="warn"
            title={tr("shared.harness.issuesTitle", "部分 Harness 声明文件异常")}
            text={harnessIssues.map((item) => `${item.file}: ${item.message}`).join("；")}
          />
        )}

        {harnessUnverified ? (
          harnessesLoadError ? (
            <Notice
              tone="error"
              title={tr("shared.harness.verifyFailedTitle", "引擎状态核验失败")}
              text={harnessesLoadError}
              actions={
                onRetryHarnesses ? (
                  <Button
                    size="small"
                    variant="primary"
                    data-action="retry-harnesses-verify"
                    onClick={onRetryHarnesses}
                  >
                    {tr("shared.action.retry", "重试")}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Notice
              tone="info"
              title={tr("shared.harness.verifyingTitle", "正在核验引擎可用性与信任状态")}
              text={tr("shared.harness.verifyingText", "正在检查本机程序路径与信任记录，核验完成前暂不可启动。")}
            />
          )
        ) : !harness.available ? (
          <>
            <Notice
              tone="error"
              title={tr("shared.harness.unavailableTitle", "执行入口不可用")}
              text={formatHarnessUnavailableError(harness.error, harness.errorCode)}
            />
            {adapter?.installGuide && (
              <HarnessInstallGuideCard
                adapterName={adapterName}
                targetId={harness.targetId}
                kind={adapter.kind}
                guide={adapter.installGuide}
                compact
                onRescan={onRescan}
                rescanning={rescanning}
              />
            )}
          </>
        ) : status.key === "changed" ? (
          <Notice
            tone="warn"
            title={tr("shared.harness.changedTitle", "程序有变化，需要重新确认信任")}
            text={tr("shared.harness.changedText", "这个工具的程序位置或适配器和上次信任时不一样了。请核对下面的实际位置，确认无误后重新信任。")}
            actions={
              <Button
                size="small"
                variant="primary"
                busy={busyKey === `approve:${harness.id}`}
                onClick={() => onApprove(harness)}
              >
                {tr("shared.harness.verifyReapprove", "核对并重新信任")}
              </Button>
            }
          >
            <HarnessTrustPathSummary entry={harness} state="changed" adapters={adapters} />
          </Notice>
        ) : status.key === "pending" ? (
          <Notice
            tone="info"
            title={tr("shared.harness.pendingTitle", "还没有确认信任")}
            text={tr("shared.harness.pendingText", "第一次使用前，请核对下面的程序位置，确认是你自己装的那个，再点「确认信任」。")}
            actions={
              <Button
                size="small"
                variant="primary"
                busy={busyKey === `approve:${harness.id}`}
                onClick={() => onApprove(harness)}
              >
                {tr("shared.harness.approveNow", "确认信任")}
              </Button>
            }
          >
            <HarnessTrustPathSummary entry={harness} state="pending" adapters={adapters} />
          </Notice>
        ) : null}
        {(adapter?.capabilities?.releaseTier === "launcher-only" ||
          (adapter?.capabilities?.dispatchOnly && adapter?.capabilities?.releaseTier !== "beta")) && (
          <Notice
            tone="info"
            quiet
            title={tr("shared.matrix.desktopLaunchNoticeTitle", "当前定级：桌面启动自用")}
            text={
              adapter.capabilities.externalKeyConfig === "workbuddy-models-json"
                ? tr(
                    "shared.matrix.desktopLaunchNoticeWorkbuddy",
                    "该桌面端暂不支持稳定群聊全托管，建议用于启动自用；可在「网关」导出 Key 区域一键写入本地 models.json 接入模型组。",
                  )
                : tr(
                    "shared.matrix.desktopLaunchNoticeGeneric",
                    "该桌面端暂不支持稳定群聊全托管，当前仅用于本地启动自用。",
                  )
            }
          />
        )}
        {adapter?.capabilities?.releaseTier === "beta" && (
          <Notice
            tone="info"
            quiet
            title={
              adapter.capabilities.dispatchOnly
                ? tr("shared.matrix.desktopBetaNoticeTitle", "当前定级：桌面端公测 Beta")
                : tr("shared.matrix.betaNoticeTitle", "当前定级：公测 Beta（需厂商账号登录）")
            }
            text={
              adapter.capabilities.dispatchOnly
                ? (adapter.capabilities.supportedModelProtocols?.length ?? 0) > 0
                  ? tr(
                      "shared.matrix.desktopBetaHybridText",
                      "支持 macOS 无障碍派发与内置无头 CLI 直连网关，并可一键写入本地 models.json；原生桌面对话需先完成官方登录。",
                    )
                  : tr(
                      "shared.matrix.desktopBetaDispatchText",
                      "支持独立数据目录隔离、原生 Skill 挂载与 macOS 无障碍派发；请授予辅助功能权限并先在桌面端完成官方登录。",
                    )
                : tr(
                    "shared.matrix.betaNoticeText",
                    "该引擎依赖厂商官方账号登录态完成对话；已完成隔离协议探测，建议先完成本机官方登录后再投入团队协作。",
                  )
            }
          />
        )}

        <ConfigSubTabs<BaseHarnessSubTab>
          idPrefix={`${idPrefix}-base-sub`}
          ariaLabel={tr("shared.identity.baseSubtabsAria", "基类引擎分区")}
          value={subTab}
          onChange={setSubTab}
          items={[
            { id: "install", label: tr("shared.identity.baseTabInstall", "安装与信任"), dirty: installDirty || tagsDirty },
            {
              id: "accounts",
              label:
                isDesktopEngine && !supportsAccounts
                  ? tr("shared.identity.baseTabDesktopLogin", "本机登录态")
                  : tr("shared.identity.baseTabAccounts", "账号池与额度"),
              badge: supportsAccounts ? accounts.length : undefined,
            },
            {
              id: "native",
              label: tr("shared.identity.baseTabNative", "原生扩展与资产共享"),
              dirty: nativeDirty,
              badge: nativeCount > 0 ? nativeCount : undefined,
            },
            { id: "launch", label: tr("shared.identity.baseTabLaunch", "启动项") },
          ]}
        />

        <ConfigSubTabPanel id="install" activeValue={subTab} idPrefix={`${idPrefix}-base-sub`}>
          <form onSubmit={(event) => void handleSaveEdit(event)}>
            <ConfigSectionCard
              title={tr("shared.harness.cardTargetTitle", "执行目标与配置")}
              dirty={installDirty || tagsDirty}
            >
              <div className="sp-form">
                {(() => {
                  const entryError =
                    formEntryPath.trim() && !isAbsoluteHarnessEntryPath(formEntryPath)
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
                <ModelEffortCascader
                  idPrefix={`${idPrefix}-base-defaults`}
                  modelLabel={
                    modelEffort.candidates.some((c) => (c.reasoningEfforts?.length ?? 0) > 0) ||
                    (effectiveCapabilities?.reasoningEfforts?.length ?? 0) > 0
                      ? cmodelTr("shared.cmodel.baseDefaultModelEffortLabel", "基类默认模型与思考强度（可选）")
                      : cmodelTr("shared.cmodel.baseDefaultModelLabel", "基类默认模型（可选）")
                  }
                  effortLabel={cmodelTr("shared.cmodel.baseDefaultEffortLabel", "基类默认思考程度（可选）")}
                  modelValue={formDefaultModel}
                  onModelChange={(nextModel) => pageDraft.patchDraft({ defaultModel: nextModel })}
                  modelPlaceholder={cmodelTr("shared.cmodel.baseNativeDefault", "留空跟随引擎原生默认")}
                  effortValue={formDefaultEffort}
                  onEffortChange={(nextEffort) => pageDraft.patchDraft({ defaultEffort: nextEffort })}
                  onPairChange={(nextModel, nextEffort) => {
                    pageDraft.patchDraft({ defaultModel: nextModel, defaultEffort: nextEffort });
                  }}
                  effortInheritLabel={cmodelTr("shared.cmodel.baseNativeDefault", "留空跟随引擎原生默认")}
                  grouping={modelEffort.grouping}
                  candidates={modelEffort.candidates}
                  discovered={modelEffort.discovered}
                  capabilities={effectiveCapabilities}
                  loading={modelEffort.loading}
                  disabled={saving}
                />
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
                          targetId={harness.targetId}
                          adapter={adapter}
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
                            value: <StatusBadge tone={status.tone}>{status.label}</StatusBadge>,
                          },
                          status.key === "changed" && harness.previousTargetId && harness.previousTargetId !== harness.targetId
                            ? {
                                label: tr("shared.harness.fieldPreviousAdapter", "上次适配引擎"),
                                value: formatTargetDisplayLabel(harness.previousTargetId),
                              }
                            : null,
                          status.key === "changed" && harness.previousResolvedEntry
                            ? {
                                label: tr("shared.harness.fieldPreviousPath", "上次信任路径"),
                                value: harness.previousResolvedEntry,
                                mono: true,
                              }
                            : null,
                          {
                            label: tr("shared.harness.fieldResolvedPath", "解析真实路径"),
                            value: harness.resolvedEntry,
                            mono: true,
                          },
                          harness.digest
                            ? {
                                label: tr("shared.harness.fieldDigest", "目标摘要"),
                                value: `${harness.digest.slice(0, 16)}…`,
                                mono: true,
                              }
                            : null,
                        ]}
                      />
                      <UserTagEditor
                        itemKey={`harness:${harness.id}`}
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
            title={tr("shared.identity.derivedListTitle", "从此基类派生的身份")}
            count={derivedChildren.length}
            actions={
              <Button size="small" onClick={() => onCreateDerived(harness.id)}>
                {tr("shared.identity.newDerivedBtn", "+ 派生身份")}
              </Button>
            }
          >
            {derivedChildren.length > 0 ? (
              <ul className="sp-harness-usage-list">
                {derivedChildren.map((child) => {
                  const id = child.ref.identity ?? child.id;
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        className="sp-idw-usage-jump"
                        title={id}
                        onClick={() => onSelectDerived(id)}
                      >
                        <AvatarBadge src={child.avatar || undefined} name={child.name} size="xs" tone="seal" />
                        <span className="sp-idw-truncate" title={child.name}>
                          <strong>{child.name}</strong>
                        </span>
                        {child.model && (
                          <span className="sp-meta sp-idw-truncate" title={child.model}>{child.model}</span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="sp-meta">
                {tr(
                  "shared.identity.derivedListEmpty",
                  "尚未从此基类派生自定义身份。可直接启动原生基类，或点击右上角「+ 派生身份」覆写独立账号、模型网关或工具组合。",
                )}
              </p>
            )}
          </ConfigSectionCard>
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="accounts" activeValue={subTab} idPrefix={`${idPrefix}-base-sub`}>
          {!probeStatus.probeFailed && (supportsAccounts || supportsSupplyGateway) && (
            <HarnessSupplyPoolPanel
              harness={harness}
              harnessQuota={resolvedQuota}
              capabilities={effectiveCapabilities}
              accounts={accounts}
              gateways={gateways}
              gatewayQuotasById={gatewayQuotasById}
              onSelectDerived={onSelectDerived}
              onRequestAddAccount={supportsAccounts ? () => setAddAccountOpen(true) : undefined}
              onChanged={() => {
                void loadAccounts();
                onAccountsChanged();
              }}
            />
          )}
          {supportsAccounts ? (
            <>
              {onOpenGateKeygen && Boolean(externalKeyConfig) && (
                <Notice
                  tone="info"
                  text={
                    isAutoModelsJsonKeygen
                      ? tr(
                          "shared.identity.openGateKeygenHint",
                          "该引擎支持在网关中导出 Key 并写入本地 models.json，随后执行 15s 连通验证。",
                        )
                      : tr(
                          "shared.identity.openGateKeygenManualHint",
                          "该引擎当前需在登录厂商账号后于应用内手动配置网关导出 Key 与网关地址。",
                        )
                  }
                  actions={
                    <Button
                      size="small"
                      variant="quiet"
                      data-action="open-gate-keygen"
                      onClick={() => onOpenGateKeygen()}
                    >
                      {tr("shared.identity.openGateKeygenBtn", "配置网关 Key ↗")}
                    </Button>
                  }
                />
              )}
              <HarnessAccountsPanel
                harnessId={harness.id}
                targetId={harness.targetId}
                targetName={adapterName}
                authMethods={effectiveCapabilities?.authMethods}
                accounts={accounts}
                loading={accountsLoading}
                onReload={loadAccounts}
                onQuotaUpdated={(accountId, snapshot) => {
                  recordQuotaOverlay(quotaOverlayRef.current, "account", accountId, snapshot);
                  setAccounts((prev) =>
                    prev.map((acc) => (acc.id === accountId ? { ...acc, quota: snapshot } : acc)),
                  );
                }}
                onChanged={onAccountsChanged}
              />
            </>
          ) : probeStatus.probeFailed && !isDesktopEngine ? (
            <Notice
              tone="error"
              title={tr("shared.identity.cliProbeFailedTitle", "CLI 探针校验未通过")}
              text={probeStatus.failureText ?? formatHarnessUnavailableError(harness.error, harness.errorCode)}
              actions={
                <Button size="small" variant="primary" onClick={() => setSubTab("install")}>
                  {tr("shared.identity.gotoInstallTab", "检查路径")}
                </Button>
              }
            />
          ) : isDesktopEngine ? (
            <div data-desktop-login-card={harness.targetId}>
              <ConfigSectionCard
                title={tr("shared.identity.desktopLoginTitle", "本机桌面端登录态")}
                badge={<StatusBadge tone={desktopLoginMeta.tone}>{desktopLoginMeta.label}</StatusBadge>}
                actions={
                  harness.available && status.key === "granted" && supportsDesktop ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="desktop-login-open"
                      disabled={Boolean(busyKey)}
                      onClick={onOpenDesktop}
                    >
                      {tr("shared.identity.desktopOpenAppBtn", "打开 {name} ↗", { name: adapterName })}
                    </Button>
                  ) : harness.available && (status.key === "pending" || status.key === "changed") ? (
                    <Button
                      size="small"
                      variant="primary"
                      busy={busyKey === `approve:${harness.id}`}
                      onClick={() => onApprove(harness)}
                    >
                      {status.key === "changed"
                        ? tr("shared.harness.verifyReapprove", "核对并重新信任")
                        : tr("shared.harness.approveNow", "确认信任")}
                    </Button>
                  ) : !harness.available && onRescan ? (
                    <Button size="small" variant="primary" busy={rescanning} onClick={onRescan}>
                      {tr("shared.harness.rescan", "重新扫描")}
                    </Button>
                  ) : undefined
                }
              >
                <div className="sp-idw-desktop-login-body">
                  <PropList
                    items={[
                      {
                        label: tr("shared.harness.filterTrust", "信任状态"),
                        value: <StatusBadge tone={status.tone}>{status.label}</StatusBadge>,
                      },
                      {
                        label: tr("shared.identity.desktopFieldHosting", "登录托管方式"),
                        value: tr("shared.identity.desktopHostingValue", "本机单实例客户端直管官方登录"),
                      },
                      {
                        label: tr("shared.identity.desktopFieldEntry", "应用入口路径"),
                        value: harness.resolvedEntry || harness.entryPath,
                        mono: true,
                      },
                    ]}
                  />

                  <p className="sp-meta sp-idw-desktop-login-tip">
                    {!harness.available
                      ? tr(
                          "shared.identity.desktopLoginMissingTip",
                          "请先安装 {name} 桌面客户端并点击「重新扫描」，或在「安装与信任」中手动指定客户端路径。",
                          { name: adapterName },
                        )
                      : status.key === "granted"
                        ? tr(
                            "shared.identity.desktopLoginReadyTip",
                            "如需登录或切换官方账号，请直接打开 {name} 客户端操作；Hikoo 会自动沿用本机最新登录态。",
                            { name: adapterName },
                          )
                        : tr(
                            "shared.identity.desktopLoginTrustTip",
                            "请先确认信任，之后就能一键打开 {name} 客户端，并在 Hikoo 里安全使用。",
                            { name: adapterName },
                          )}
                  </p>

                  {onOpenGateKeygen && Boolean(externalKeyConfig) && (
                    <div
                      className={`sp-idw-desktop-keygen-box${isAutoModelsJsonKeygen ? " is-featured" : ""}`}
                      data-desktop-keygen-mode={externalKeyConfig}
                    >
                      <div className="sp-idw-desktop-keygen-copy">
                        <strong className="sp-idw-desktop-keygen-title">
                          {isAutoModelsJsonKeygen
                            ? tr("shared.identity.desktopKeygenWorkbuddyTitle", "网关导出 Key · 一键写入 models.json")
                            : tr("shared.identity.desktopKeygenManualTitle", "模型网关接入引导")}
                        </strong>
                        <p className="sp-meta sp-idw-desktop-keygen-desc">
                          {isAutoModelsJsonKeygen
                            ? tr(
                                "shared.identity.openGateKeygenHint",
                                "该引擎支持在网关中导出 Key 并写入本地 models.json，随后执行 15s 连通验证。",
                              )
                            : tr(
                                "shared.identity.openGateKeygenManualHint",
                                "该引擎当前需在登录厂商账号后于应用内手动配置网关导出 Key 与网关地址。",
                              )}
                        </p>
                      </div>
                      <Button
                        size="small"
                        variant={isAutoModelsJsonKeygen ? "primary" : "quiet"}
                        data-action="open-gate-keygen"
                        onClick={() => onOpenGateKeygen()}
                      >
                        {tr("shared.identity.openGateKeygenBtn", "配置网关 Key ↗")}
                      </Button>
                    </div>
                  )}
                </div>
              </ConfigSectionCard>
            </div>
          ) : (
            <div data-apikey-engine-card={harness.targetId}>
              <ConfigSectionCard
                title={tr("shared.identity.apiKeyEngineTitle", "API Key 与模型网关模式")}
                badge={
                  <StatusBadge tone="ok" plain>
                    {tr("shared.identity.apiKeyEngineBadge", "API Key / 网关驱动")}
                  </StatusBadge>
                }
                actions={
                  <Button size="small" variant="primary" onClick={() => onCreateDerived(harness.id)}>
                    {tr("shared.identity.apiKeyCreateDerivedBtn", "+ 派生身份绑定网关")}
                  </Button>
                }
              >
                <div className="sp-idw-desktop-login-body">
                  <Notice
                    tone="info"
                    quiet
                    text={tr(
                      "shared.identity.apiKeyEngineHint",
                      "可直接使用本机环境变量或配置文件中的 API Key，也可在派生身份中绑定模型网关，实现多模型路由与额度统计。",
                    )}
                  />
                  {onOpenGateKeygen && Boolean(externalKeyConfig) && (
                    <div className="sp-idw-desktop-keygen-box">
                      <div className="sp-idw-desktop-keygen-copy">
                        <strong className="sp-idw-desktop-keygen-title">
                          {tr("shared.identity.desktopKeygenManualTitle", "模型网关接入引导")}
                        </strong>
                        <p className="sp-meta sp-idw-desktop-keygen-desc">
                          {isAutoModelsJsonKeygen
                            ? tr(
                                "shared.identity.openGateKeygenHint",
                                "该引擎支持在网关中导出 Key 并写入本地 models.json，随后执行 15s 连通验证。",
                              )
                            : tr(
                                "shared.identity.openGateKeygenManualHint",
                                "该引擎当前需在登录厂商账号后于应用内手动配置网关导出 Key 与网关地址。",
                              )}
                        </p>
                      </div>
                      <Button
                        size="small"
                        variant="quiet"
                        data-action="open-gate-keygen"
                        onClick={() => onOpenGateKeygen()}
                      >
                        {tr("shared.identity.openGateKeygenBtn", "配置网关 Key ↗")}
                      </Button>
                    </div>
                  )}
                </div>
              </ConfigSectionCard>
            </div>
          )}
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="native" activeValue={subTab} idPrefix={`${idPrefix}-base-sub`}>
          <ConfigSectionCard
            title={tr("shared.harness.cardNativeTitle", "原生能力与只读共享")}
            count={nativeCount}
            dirty={nativeDirty}
            actions={
              <Button
                size="small"
                busy={nativeBusy}
                disabled={Boolean(busyKey) || nativeLoading || matchedNativeAssets?.supported === false}
                onClick={() => onSyncNative(harness)}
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
                      disabled={saving || nativeBusy || Boolean(busyKey)}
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
                                "开启时基类默认身份直接加载该引擎原生扩展；关闭则切隔离纯净模式（仅共享登录凭证）。",
                              )
                            : tr(
                                "shared.harness.extToggleNoIso",
                                "该桌面端引擎暂不支持单会话隔离；仍可开关上方的 Skills / MCP 跨引擎软链。",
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
                      disabled={saving || nativeBusy || Boolean(busyKey) || !supportsIsolation}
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
                  {tr("shared.harness.nativeUnsupported", "当前适配器版本暂未声明原生资产扫描能力。")}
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
                      <p className="sp-meta">{tr("shared.harness.skillsEmpty", "未在该引擎目录发现标准 Skill。")}</p>
                    ) : (
                      <ul className="sp-harness-asset-list">
                        {matchedNativeAssets.skills.map((skill) => (
                          <li key={skill.id} className="sp-harness-asset-row">
                            <div className="sp-harness-asset-main">
                              <div className="sp-harness-asset-title">
                                <strong>{skill.name}</strong>
                                <StatusBadge tone={skill.linked ? "ok" : "idle"} plain={!skill.linked}>
                                  {skill.linked
                                    ? tr("shared.harness.symlinked", "已软链")
                                    : tr("shared.harness.notLinked", "未关联")}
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
                      <p className="sp-meta">{tr("shared.harness.mcpsEmpty", "未发现可共享的标准 MCP。")}</p>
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
                                    : tr("shared.harness.notLinked", "未关联")}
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
                      <p className="sp-meta">{tr("shared.harness.pluginsEmpty", "未检测到原生私有插件。")}</p>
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
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="launch" activeValue={subTab} idPrefix={`${idPrefix}-base-sub`}>
          <ConfigSectionCard
            title={
              <span className="sp-field-label-row">
                <span>{tr("shared.identity.baseLaunchTitle", "启动基类原生身份")}</span>
                <HelpTip
                  fieldLabel={tr("shared.identity.baseLaunchTitle", "启动基类原生身份")}
                  content={baseLaunchCopy.subtitle}
                />
              </span>
            }
          >
            <div className="sp-idw-launch-actions">
              <Button
                variant="primary"
                data-action="launch-base-cli"
                disabled={baseLaunchDisabled || (directDesktopOnly && Boolean(busyKey))}
                busy={directDesktopOnly && busyKey === "desktop"}
                title={baseLaunchTitle}
                onClick={() => {
                  if (directDesktopOnly) {
                    onOpenDesktop();
                    return;
                  }
                  onLaunch({
                    ref: { harness: harness.id },
                    identityName: harness.name,
                    harnessId: harness.id,
                  });
                }}
              >
                {baseLaunchCopy.primaryLabel}
              </Button>
              {supportsDesktop && !directDesktopOnly && (
                <Button
                  disabled={!harness.available || status.key !== "granted" || Boolean(busyKey)}
                  busy={busyKey === "desktop"}
                  onClick={onOpenDesktop}
                >
                  {tr("shared.identity.openDesktop", "打开原生桌面端")}
                </Button>
              )}
              {supportsTui && (
                <Button
                  variant="quiet"
                  disabled={!harness.available || status.key !== "granted" || Boolean(busyKey)}
                  busy={busyKey === "shell-debug"}
                  onClick={onOpenShellDebug}
                >
                  {tr("shared.identity.openShellDebug", "纯 Shell 调试环境")}
                </Button>
              )}
            </div>
            {!canLaunchAny && launchUnsupportedHint && (
              <Notice tone="info" text={launchUnsupportedHint} />
            )}
            {(!harness.available || status.key !== "granted") && (
              <p className="sp-field-hint">
                {tr("shared.identity.launchNeedTrust", "请先在「安装与信任」确认信任并确保执行入口可用后再启动。")}
              </p>
            )}
          </ConfigSectionCard>
        </ConfigSubTabPanel>
      </div>
      <PageSaveBar
        mode="edit"
        dirty={isDirty}
        saving={saving}
        canSave={Boolean(formEntryPath.trim() && isAbsoluteHarnessEntryPath(formEntryPath) && harness.targetId.trim() && !busyKey)}
        conflictedKeys={pageDraft.conflictedKeys}
        dirtySections={dirtySections}
        validationIssues={editValidationIssues}
        onSwitchTab={(tabId) => setSubTab(tabId as BaseHarnessSubTab)}
        saveLabel={
          entryPathChanged
            ? tr("shared.harness.saveAndTrust", "保存并信任")
            : tr("shared.harness.saveChanges", "保存修改")
        }
        changeToken={pageDraft.changeToken}
        onSave={() => void handleSaveEdit()}
        onReset={pageDraft.reset}
      />
      {supportsAccounts && (
        <AccountAuthDialog
          open={addAccountOpen}
          targetId={harness.targetId}
          targetName={adapterName}
          harnessId={harness.id}
          authMethods={effectiveCapabilities?.authMethods}
          onClose={() => setAddAccountOpen(false)}
          onCreated={() => {
            void loadAccounts();
            onAccountsChanged();
          }}
          onAuthenticated={() => {
            void loadAccounts();
            onAccountsChanged();
          }}
        />
      )}
    </div>
  );
}
