import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  DirectoryPickerField,
  HarnessInstallGuideCard,
  Notice,
  Select,
  StatusBadge,
  formatTargetDisplayLabel,
  formatVortexError,
  readRememberedLaunchCwd,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiLocale,
  useUiPreferences,
  type DiscoveredHarnessItem,
  type HarnessAdapterSummary,
  type HarnessEntry,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  buildOnboardingScenarioNavigation,
  mergeOnboardingCandidates,
  pickFeaturedInstallGuideAdapters,
  resolveOnboardingSelectedHarnessId,
  trustSelectedHarnesses,
  type OnboardingCandidateItem,
  type OnboardingScenarioId,
  type OnboardingScenarioTarget,
  type OnboardingStepId,
  type OnboardingTrustBatchResult,
} from "../../src/onboarding-model.js";

export interface CatalogOnboardingWizardProps {
  open: boolean;
  dialogRef?: RefObject<HTMLElement | null>;
  initialStep: OnboardingStepId;
  harnesses: readonly HarnessEntry[];
  adapters: readonly HarnessAdapterSummary[];
  gatewayCount?: number;
  autoOpenSuppressed?: boolean;
  installedAdapterCount: number;
  installedPageIds: ReadonlySet<string>;
  onDismiss: () => void;
  onSetSuppressAutoOpen?: (suppress: boolean) => void;
  onCompleteAndNavigate: (target: OnboardingScenarioTarget) => void;
  onHarnessesChanged: () => void;
  onOpenPathManager: () => void;
  onOpenPlugins: () => void;
  onOpenGate: () => void;
}

const CHECK_ICON = (
  <svg className="hikoo-onboard-check-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.5 8.2 6.6 11.2 12.5 4.8" />
  </svg>
);

const STEP_CODE_ICON = (
  <svg className="hikoo-onboard-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="8 9 5 12 8 15" />
    <polyline points="16 9 19 12 16 15" />
    <line x1="13.5" y1="7.5" x2="10.5" y2="16.5" />
  </svg>
);

const STEP_TEAM_ICON = (
  <svg className="hikoo-onboard-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="9" cy="9" r="3" />
    <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
    <circle cx="16.5" cy="10" r="2.5" />
    <path d="M15.5 15.2a4.5 4.5 0 0 1 5 3.8" />
  </svg>
);

const STEP_SECRETARY_ICON = (
  <svg className="hikoo-onboard-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.2 3.2c-.5.4-1.3.04-1.3-.6V16H7.5A2.5 2.5 0 0 1 5 13.5z" />
    <line x1="9" y1="8.8" x2="15" y2="8.8" />
    <line x1="9" y1="12" x2="13" y2="12" />
  </svg>
);

function candidateStatusLabel(status: OnboardingCandidateItem["status"]): {
  tone: "ok" | "waiting" | "info";
  label: string;
} {
  if (status === "trusted") {
    return { tone: "ok", label: tr("sky.onboarding.statusTrusted", "已信任") };
  }
  if (status === "changed") {
    return { tone: "waiting", label: tr("sky.onboarding.statusChanged", "程序变了，需重新确认") };
  }
  if (status === "pending") {
    return { tone: "waiting", label: tr("sky.onboarding.statusPending", "待确认") };
  }
  return { tone: "info", label: tr("sky.onboarding.statusUnregistered", "新发现") };
}

function candidateSelectionToken(item: Pick<OnboardingCandidateItem, "key" | "expectedResolvedEntry">): string {
  return `${item.key}::${item.expectedResolvedEntry}`;
}

export function CatalogOnboardingWizard({
  open,
  dialogRef,
  initialStep,
  harnesses,
  adapters,
  gatewayCount = 0,
  autoOpenSuppressed = false,
  installedAdapterCount,
  installedPageIds,
  onDismiss,
  onSetSuppressAutoOpen,
  onCompleteAndNavigate,
  onHarnessesChanged,
  onOpenPathManager,
  onOpenPlugins,
  onOpenGate,
}: CatalogOnboardingWizardProps) {
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const locale = useUiLocale();
  const { preferences, setPreferences } = useUiPreferences();
  const toast = usePaperToast();
  const headingId = useId();
  const isZhActive = !(preferences.locale || locale).toLowerCase().startsWith("en");

  const [step, setStep] = useState<OnboardingStepId>(initialStep);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredHarnessItem[]>([]);
  const [discoveredAdapters, setDiscoveredAdapters] = useState<HarnessAdapterSummary[]>([]);
  const [hasScanned, setHasScanned] = useState(false);
  const [checkedKeys, setCheckedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [trusting, setTrusting] = useState(false);
  const [batchResult, setBatchResult] = useState<OnboardingTrustBatchResult | null>(null);
  const [userSelectedHarnessId, setUserSelectedHarnessId] = useState<string | null>(null);
  const [recommendedHarnessId, setRecommendedHarnessId] = useState<string | null>(null);
  const [recommendedHarnessLabel, setRecommendedHarnessLabel] = useState<string | null>(null);
  const [codeCwd, setCodeCwd] = useState<string>(() => readRememberedLaunchCwd(null));
  const [featuredGuideId, setFeaturedGuideId] = useState<string | null>(null);

  const discoverSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

  const mergedAdapters = useMemo(
    () => (discoveredAdapters.length > 0 ? discoveredAdapters : adapters),
    [adapters, discoveredAdapters],
  );

  const candidates = useMemo(
    () => mergeOnboardingCandidates(harnesses, discovered),
    [harnesses, discovered],
  );

  const trustedHarnesses = useMemo(
    () => harnesses.filter((item) => item.available && item.granted),
    [harnesses],
  );

  const effectiveSelectedHarnessId = useMemo(
    () => resolveOnboardingSelectedHarnessId(harnesses, userSelectedHarnessId, recommendedHarnessId),
    [harnesses, userSelectedHarnessId, recommendedHarnessId],
  );

  const featuredGuides = useMemo(
    () => pickFeaturedInstallGuideAdapters(mergedAdapters, 4),
    [mergedAdapters],
  );

  const activeFeaturedAdapter = useMemo(() => {
    if (featuredGuides.featured.length === 0) return null;
    return (
      featuredGuides.featured.find((item) => item.targetId === featuredGuideId) ??
      featuredGuides.featured[0]
    );
  }, [featuredGuides.featured, featuredGuideId]);

  const runDiscover = useCallback(async () => {
    if (!bridge) return;
    const seq = ++discoverSeqRef.current;
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const res = await bridge.invoke<{
        adapters?: HarnessAdapterSummary[];
        discovered?: DiscoveredHarnessItem[];
      }>("harnesses.discover", {});
      if (seq !== discoverSeqRef.current) return;
      setDiscovered(res?.discovered ?? []);
      if (res?.adapters?.length) setDiscoveredAdapters(res.adapters);
      setHasScanned(true);
    } catch (error) {
      if (seq !== discoverSeqRef.current) return;
      const msg = tr("sky.onboarding.discoverError", "扫描本机工具失败：{error}", {
        error: formatVortexError(error),
      });
      setDiscoverError(msg);
      toast.push({ id: "sky-onboarding-discover-error", tone: "error", text: msg });
      setHasScanned(true);
    } finally {
      if (seq === discoverSeqRef.current) setDiscovering(false);
    }
  }, [bridge, toast]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setStep(initialStep);
      setBatchResult(null);
      setCheckedKeys(new Set());
      setUserSelectedHarnessId(null);
      setRecommendedHarnessId(null);
      setRecommendedHarnessLabel(null);
      setHasScanned(false);
    } else if (!open && wasOpenRef.current) {
      setHasScanned(false);
    }
    wasOpenRef.current = open;
  }, [open, initialStep]);

  useEffect(() => {
    if (open && step === 1 && !hasScanned && !discovering) {
      void runDiscover();
    }
  }, [open, step, hasScanned, discovering, runDiscover]);

  useEffect(() => {
    setCheckedKeys((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<string>();
      for (const item of candidates) {
        if (!item.needsTrustAction) continue;
        const token = candidateSelectionToken(item);
        if (prev.has(token)) next.add(token);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [candidates]);

  const toggleCandidate = (item: OnboardingCandidateItem) => {
    const token = candidateSelectionToken(item);
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(token)) next.delete(token);
      else next.add(token);
      return next;
    });
  };

  const actionableCandidates = useMemo(
    () => candidates.filter((item) => item.needsTrustAction),
    [candidates],
  );

  const actionableSelected = useMemo(
    () =>
      actionableCandidates.filter((item) => checkedKeys.has(candidateSelectionToken(item))),
    [actionableCandidates, checkedKeys],
  );

  const pendingActionableCount = actionableCandidates.length;
  const allActionableSelected =
    pendingActionableCount > 0 && actionableSelected.length === pendingActionableCount;

  const handleToggleSelectAll = () => {
    if (trusting || pendingActionableCount === 0) return;
    setCheckedKeys(
      allActionableSelected
        ? new Set()
        : new Set(actionableCandidates.map((item) => candidateSelectionToken(item))),
    );
  };

  const handleTrustSelected = async () => {
    if (!bridge || trusting || actionableSelected.length === 0) return;
    setTrusting(true);
    setBatchResult(null);
    try {
      const result = await trustSelectedHarnesses(bridge, actionableSelected);
      setBatchResult(result);
      if (result.recommendedHarnessId) {
        setRecommendedHarnessId(result.recommendedHarnessId);
        const matched = result.outcomes.find(
          (o) =>
            (o.status === "trusted" || o.status === "already-trusted") &&
            o.harnessId === result.recommendedHarnessId,
        );
        setRecommendedHarnessLabel(matched?.displayName ?? null);
      }
      const mismatchedTokens = new Set<string>();
      if (result.mismatchCount > 0) {
        const selectedByKey = new Map(actionableSelected.map((item) => [item.key, item]));
        for (const outcome of result.outcomes) {
          if (outcome.status !== "path-mismatch") continue;
          const item = selectedByKey.get(outcome.key);
          if (!item) continue;
          const token = candidateSelectionToken(item);
          mismatchedTokens.add(token);
        }
        if (mismatchedTokens.size > 0) {
          setCheckedKeys((prev) => {
            const next = new Set(prev);
            for (const token of mismatchedTokens) next.delete(token);
            return next;
          });
        }
      }
      onHarnessesChanged();

      const totalReady = result.succeededCount + result.skippedTrustedCount;
      if (result.mismatchCount === 0 && result.failedCount === 0 && totalReady > 0) {
        toast.push({
          id: "sky-onboarding-trust-ok",
          tone: "ok",
          text: tr("sky.onboarding.trustOk", "已连上 {count} 个 AI 工具，挑一件事开始吧。", {
            count: totalReady,
          }),
        });
        setStep(2);
      } else if (result.mismatchCount === 0) {
        void runDiscover();
      }
    } finally {
      setTrusting(false);
    }
  };

  const handleScenarioClick = (scenario: OnboardingScenarioId) => {
    const target = buildOnboardingScenarioNavigation({
      scenario,
      selectedHarnessId: effectiveSelectedHarnessId,
      cwd: scenario === "write-code" ? codeCwd : undefined,
      installedPageIds,
    });
    onCompleteAndNavigate(target);
  };

  if (!open) return null;

  const isRemote = capabilities.runtimeLocation === "remote";
  const isMac = bridge?.platform === "darwin" && !isRemote;
  const marketInstalled = installedPageIds.has("market");
  const pathInstalled = installedPageIds.has("plugin-hikoo-path-of-ai");
  const gateInstalled = installedPageIds.has("plugin-hikoo-gate-of-ai");
  const writtenChatInstalled = installedPageIds.has("written-chat");
  const writtenTemplatesInstalled = installedPageIds.has("written-templates");
  const writtenSecretaryInstalled = installedPageIds.has("written-secretary");
  const adapterDisplayCount = Math.max(installedAdapterCount, mergedAdapters.length);
  const mismatchOutcomes = (batchResult?.outcomes ?? []).filter(
    (item): item is Extract<OnboardingTrustBatchResult["outcomes"][number], { status: "path-mismatch" }> =>
      item.status === "path-mismatch",
  );
  const failedOutcomes = (batchResult?.outcomes ?? []).filter(
    (item): item is Extract<OnboardingTrustBatchResult["outcomes"][number], { status: "failed" }> =>
      item.status === "failed",
  );
  const hasAnyTrusted = trustedHarnesses.length > 0 || (batchResult?.trustedHarnessIds.length ?? 0) > 0;
  const hasAnySetup = hasAnyTrusted || gatewayCount > 0;
  const canShowSuppressOption = !hasAnySetup && Boolean(onSetSuppressAutoOpen);
  const adapterNameByTarget = new Map(mergedAdapters.map((a) => [a.targetId, a.displayName]));
  const engineOptions = trustedHarnesses.map((entry) => {
    const label = entry.label?.trim() || entry.name || formatTargetDisplayLabel(entry.targetId, adapterNameByTarget.get(entry.targetId));
    const adapterLabel = formatTargetDisplayLabel(entry.targetId, adapterNameByTarget.get(entry.targetId));
    return {
      value: entry.id,
      label,
      ...(adapterLabel && adapterLabel.toLowerCase() !== label.toLowerCase() ? { description: adapterLabel } : {}),
    };
  });

  return (
    <section
      ref={dialogRef}
      tabIndex={-1}
      className="hikoo-onboard hikoo-onboard--modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-onboarding-wizard=""
      data-onboarding-step={String(step)}
    >
      <header className="hikoo-onboard-head">
        <div className="hikoo-onboard-topbar">
          <div
            className="hikoo-onboard-locale-bar"
            role="group"
            aria-label="Language / 语言"
            data-onboarding-locale-switcher=""
          >
            <button
              type="button"
              className={`hikoo-onboard-locale-btn${isZhActive ? " is-active" : ""}`}
              aria-pressed={isZhActive}
              data-locale-choice="zh-CN"
              onClick={() => void setPreferences({ locale: "zh-CN" })}
            >
              简体中文
            </button>
            <button
              type="button"
              className={`hikoo-onboard-locale-btn${!isZhActive ? " is-active" : ""}`}
              aria-pressed={!isZhActive}
              data-locale-choice="en"
              onClick={() => void setPreferences({ locale: "en" })}
            >
              English
            </button>
          </div>

          <div className="hikoo-onboard-head-actions">
            <Button
              size="small"
              variant="quiet"
              data-action="onboarding-dismiss"
              onClick={onDismiss}
            >
              {hasAnySetup || autoOpenSuppressed
                ? tr("sky.onboarding.collapse", "收起")
                : tr("sky.onboarding.skip", "稍后再说")}
            </Button>
          </div>
        </div>

        <div className="hikoo-onboard-head-main">
          <div className="hikoo-onboard-title-row">
            <h2 className="hikoo-onboard-title" id={headingId}>
              {tr("sky.catalog.guideTitle", "新手指引")}
            </h2>
            <span className="hikoo-onboard-meta">
              {tr("sky.catalog.guideMeta", "已连上 {trusted} 个 AI 工具 · 能识别 {adapters} 种", {
                trusted: Math.max(trustedHarnesses.length, batchResult?.trustedHarnessIds.length ?? 0),
                adapters: adapterDisplayCount,
              })}
            </span>
          </div>
          <nav className="hikoo-onboard-steps" aria-label={tr("sky.catalog.guideTitle", "新手指引")}>
            <button
              type="button"
              className={`hikoo-onboard-step-pill${step === 1 ? " is-active" : ""}${hasAnyTrusted ? " is-done" : ""}`}
              aria-current={step === 1 ? "step" : undefined}
              onClick={() => setStep(1)}
            >
              <span className="hikoo-onboard-step-num">01</span>
              <span>{tr("sky.onboarding.step1Label", "连上你的 AI 工具")}</span>
            </button>
            <span className="hikoo-onboard-step-sep" aria-hidden="true">→</span>
            <button
              type="button"
              className={`hikoo-onboard-step-pill${step === 2 ? " is-active" : ""}`}
              aria-current={step === 2 ? "step" : undefined}
              onClick={() => setStep(2)}
            >
              <span className="hikoo-onboard-step-num">02</span>
              <span>{tr("sky.onboarding.step2Label", "挑一件事开始")}</span>
            </button>
          </nav>
        </div>
      </header>

      <div className="hikoo-onboard-scroll">
      {step === 1 ? (
        <div className="hikoo-onboard-body" data-onboarding-pane="step1">
          <div className="hikoo-onboard-pane-head">
            <div>
              <h3 className="hikoo-onboard-pane-title">
                {isRemote
                  ? tr("sky.onboarding.step1TitleRemote", "连上当前运行环境已装的 AI 工具")
                  : tr("sky.onboarding.step1Title", "连上你电脑里已装的 AI 工具")}
              </h3>
              {candidates.length > 0 && (
                <p className="hikoo-onboard-pane-desc">
                  {tr(
                    "sky.onboarding.step1Desc",
                    "勾选要用的工具，点「信任并启用」。信任就是允许 Hikoo 启动这个程序，请确认下面的程序位置是你自己装的那个。工具里已登录的账号会直接沿用，不用另填 API Key。",
                  )}
                </p>
              )}
            </div>
            {candidates.length > 0 && (
              <div className="hikoo-onboard-pane-tools">
                <Button size="small" busy={discovering} onClick={() => void runDiscover()}>
                  {tr("sky.onboarding.rescan", "重新扫描")}
                </Button>
                <Button size="small" variant="quiet" onClick={onOpenPathManager}>
                  {pathInstalled
                    ? tr("sky.onboarding.openPath", "在「身份」里管理")
                    : tr("sky.onboarding.openEngineSettings", "在设置里管理")}
                </Button>
              </div>
            )}
          </div>

          {discoverError && candidates.length === 0 && <Notice tone="error" text={discoverError} />}

          {mismatchOutcomes.length > 0 && (
            <div className="hikoo-onboard-feedback" role="alert" data-onboarding-mismatch="">
              <Notice
                tone="error"
                title={tr("sky.onboarding.pathMismatchTitle", "程序位置对不上，这次没有信任")}
                text={mismatchOutcomes
                  .map((item) =>
                    tr(
                      "sky.onboarding.pathMismatchDetail",
                      "「{name}」实际要启动的程序（{actual}）和列表里显示的（{expected}）不一致。为了安全，这次没有信任它。请点「重新扫描」后再试。",
                      {
                        name: item.displayName,
                        actual: item.actualResolvedEntry || "—",
                        expected: item.expectedResolvedEntry,
                      },
                    ),
                  )
                  .join(" ")}
              />
            </div>
          )}

          {failedOutcomes.length > 0 && (
            <div className="hikoo-onboard-feedback" role="alert">
              <Notice
                tone="warn"
                title={
                  (batchResult?.succeededCount ?? 0) + (batchResult?.skippedTrustedCount ?? 0) > 0
                    ? tr(
                        "sky.onboarding.trustPartial",
                        "已启用 {ok} 个，另有 {failed} 个未能完成，请查看下方原因或重试。",
                        {
                          ok:
                            (batchResult?.succeededCount ?? 0) +
                            (batchResult?.skippedTrustedCount ?? 0),
                          failed: failedOutcomes.length + mismatchOutcomes.length,
                        },
                      )
                    : undefined
                }
                text={failedOutcomes.map((item) => `${item.displayName}: ${item.error}`).join(" · ")}
              />
            </div>
          )}

          {discovering && candidates.length === 0 ? (
            <div className="hikoo-onboard-loading" role="status">
              <span className="hikoo-onboard-loading-dot" aria-hidden="true" />
              <span>{tr("sky.onboarding.scanning", "正在扫描本机已安装的 AI 工具…")}</span>
            </div>
          ) : candidates.length > 0 ? (
            <>
              {pendingActionableCount > 0 && (
                <div className="hikoo-onboard-selection-bar" data-onboarding-selection-bar="">
                  <span className="hikoo-onboard-selection-summary" data-onboarding-selection-summary="">
                    {tr("sky.onboarding.selectedSummary", "已选 {selected} / {total}", {
                      selected: actionableSelected.length,
                      total: pendingActionableCount,
                    })}
                  </span>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={trusting}
                    data-action="onboarding-toggle-select-all"
                    onClick={handleToggleSelectAll}
                  >
                    {allActionableSelected
                      ? tr("sky.onboarding.deselectAll", "取消全选")
                      : tr("sky.onboarding.selectAll", "全选")}
                  </Button>
                </div>
              )}
              <ul className="hikoo-onboard-list" data-onboarding-candidates="">
                {candidates.map((item) => {
                  const statusMeta = candidateStatusLabel(item.status);
                  const checked =
                    !item.needsTrustAction || checkedKeys.has(candidateSelectionToken(item));
                  return (
                    <li
                      key={item.key}
                      className={`hikoo-onboard-item${checked ? " is-checked" : ""}${!item.needsTrustAction ? " is-trusted" : ""}`}
                      data-candidate-status={item.status}
                    >
                      <label className="hikoo-onboard-item-row">
                        <input
                          type="checkbox"
                          className="sr-only"
                          checked={checked}
                          disabled={!item.needsTrustAction || trusting}
                          onChange={() => toggleCandidate(item)}
                        />
                        <span
                          className={`hikoo-onboard-check${checked ? " is-checked" : ""}${!item.needsTrustAction ? " is-locked" : ""}`}
                          aria-hidden="true"
                        >
                          {checked && CHECK_ICON}
                        </span>
                        <span className="hikoo-onboard-item-main">
                          <span className="hikoo-onboard-item-head">
                            <strong className="hikoo-onboard-item-name" title={item.targetId}>
                              {item.displayName}
                            </strong>
                            {item.kind && (
                              <span className="hikoo-onboard-tag">
                                {item.kind === "desktop"
                                  ? tr("sky.onboarding.kindDesktop", "桌面端")
                                  : tr("sky.onboarding.kindCli", "命令行")}
                              </span>
                            )}
                            {item.version && <span className="hikoo-onboard-version">{item.version}</span>}
                            <StatusBadge tone={statusMeta.tone} plain={item.status === "trusted"}>
                              {statusMeta.label}
                            </StatusBadge>
                          </span>
                          {item.status === "changed" &&
                            item.previousTargetId &&
                            item.previousTargetId !== item.targetId && (
                              <span className="hikoo-onboard-path-row">
                                <span className="hikoo-onboard-path-label">
                                  {tr("sky.onboarding.adapterChangedLabel", "适配器变更")}
                                </span>
                                <span
                                  className="hikoo-onboard-path hikoo-onboard-path--changed"
                                  title={`${item.previousTargetId} → ${item.targetId}`}
                                >
                                  {`${formatTargetDisplayLabel(
                                    item.previousTargetId,
                                    adapterNameByTarget.get(item.previousTargetId),
                                  )} → ${formatTargetDisplayLabel(
                                    item.targetId,
                                    adapterNameByTarget.get(item.targetId) ?? item.displayName,
                                  )}`}
                                </span>
                              </span>
                            )}
                          {item.status === "changed" && item.previousResolvedEntry && (
                            <span className="hikoo-onboard-path-row">
                              <span className="hikoo-onboard-path-label">
                                {tr("sky.onboarding.previousPathLabel", "上次信任位置")}
                              </span>
                              <code
                                className="hikoo-onboard-path hikoo-onboard-path--prev"
                                title={item.previousResolvedEntry}
                                data-candidate-previous-path=""
                              >
                                {item.previousResolvedEntry}
                              </code>
                            </span>
                          )}
                          <span className="hikoo-onboard-path-row">
                            <span className="hikoo-onboard-path-label">
                              {item.status === "changed" && item.previousResolvedEntry
                                ? tr("sky.onboarding.currentPathLabel", "当前程序位置")
                                : tr("sky.onboarding.pathLabel", "程序位置")}
                            </span>
                            <code
                              className={`hikoo-onboard-path${item.status === "changed" && item.previousResolvedEntry ? " hikoo-onboard-path--changed" : ""}`}
                              title={item.expectedResolvedEntry}
                              data-candidate-path=""
                            >
                              {item.expectedResolvedEntry}
                            </code>
                          </span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : adapterDisplayCount === 0 ? (
            <div className="hikoo-onboard-empty-grid" data-onboarding-empty="">
              <div className="hikoo-onboard-empty-box">
                <h4>{tr("sky.onboarding.noAdaptersTitle", "还没有可用的「适配器」插件")}</h4>
                <p>
                  {isRemote || !marketInstalled
                    ? tr(
                        "sky.onboarding.noAdaptersDescRemote",
                        "当前运行环境尚未安装或启用 AI 工具适配器插件，请先在运行环境本机安装并启用适配器后再回来扫描。",
                      )
                    : tr(
                        "sky.onboarding.noAdaptersDesc",
                        "Hikoo 靠「适配器」插件认出你电脑上的 AI 工具（每种工具对应一个）。请到「插件与市场 → 已安装」安装或启用适配器，再回来扫描。",
                      )}
                </p>
                {marketInstalled ? (
                  <div className="hikoo-onboard-empty-actions">
                    <Button size="small" variant="primary" onClick={() => onOpenPlugins()}>
                      {tr("sky.onboarding.openPlugins", "前往插件与市场")}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="hikoo-onboard-empty-wrap" data-onboarding-empty="">
              <div className="hikoo-onboard-empty-lead">
                <strong>
                  {isRemote
                    ? tr("sky.onboarding.emptyTitleRemote", "还没在当前运行环境找到 AI 工具")
                    : tr("sky.onboarding.emptyTitle", "还没在你电脑上找到 AI 工具")}
                </strong>
                <span>
                  {isRemote
                    ? tr("sky.onboarding.emptyDescRemote", "Hikoo 通过运行环境里安装的 AI 工具完成任务，请先在运行环境安装并登录一个工具：")
                    : tr("sky.onboarding.emptyDesc", "Hikoo 本身不带 AI 模型，干活靠你电脑上装的 AI 工具。先装一个吧：")}
                </span>
              </div>

              <div className="hikoo-onboard-empty-grid">
                <div className="hikoo-onboard-empty-box">
                  <div className="hikoo-onboard-empty-box-head">
                    <h4>{tr("sky.onboarding.emptyOptionA", "装一个 AI 编程工具")}</h4>
                    <p>{tr("sky.onboarding.emptyOptionADesc", "按下面的步骤装好并登录，再点「重新扫描」。")}</p>
                  </div>

                  {featuredGuides.featured.length > 0 && activeFeaturedAdapter?.installGuide ? (
                    <>
                      <div className="hikoo-onboard-guide-tabs" role="tablist" aria-label={tr("sky.onboarding.emptyOptionA", "装一个 AI 编程工具")}>
                        {featuredGuides.featured.map((adapter) => {
                          const active = adapter.targetId === activeFeaturedAdapter.targetId;
                          return (
                            <button
                              key={adapter.targetId}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={`hikoo-onboard-guide-tab${active ? " is-active" : ""}`}
                              onClick={() => setFeaturedGuideId(adapter.targetId)}
                            >
                              {adapter.displayName}
                            </button>
                          );
                        })}
                      </div>

                      <HarnessInstallGuideCard
                        adapterName={activeFeaturedAdapter.displayName}
                        targetId={activeFeaturedAdapter.targetId}
                        kind={activeFeaturedAdapter.kind}
                        guide={activeFeaturedAdapter.installGuide}
                        compact
                        onRescan={() => void runDiscover()}
                        rescanning={discovering}
                      />

                      {featuredGuides.hasMore && (
                        <button
                          type="button"
                          className="hikoo-onboard-link"
                          onClick={onOpenPathManager}
                        >
                          {tr("sky.onboarding.emptyMoreAdapters", "查看全部 {total} 种支持的工具（在「身份」里）→", {
                            total: featuredGuides.totalWithGuide,
                          })}
                        </button>
                      )}
                    </>
                  ) : (
                    <div className="hikoo-onboard-empty-actions">
                      <Button size="small" variant="primary" onClick={onOpenPathManager}>
                        {tr("sky.onboarding.openPath", "在「身份」里管理")}
                      </Button>
                    </div>
                  )}
                </div>

                <div className="hikoo-onboard-empty-box hikoo-onboard-empty-box--gate">
                  <div className="hikoo-onboard-empty-box-head">
                    <h4>{tr("sky.onboarding.emptyOptionB", "没有工具账号，只有 API Key？")}</h4>
                    <p>
                      {tr(
                        "sky.onboarding.emptyOptionBDesc",
                        "先装好上面任意一个工具，再到「网关」填入 Key，Claude Code、Codex 等工具就能改用你的 Key，不必登录官方账号。注意：只填 Key、不装工具还用不了。",
                      )}
                    </p>
                  </div>
                  <div className="hikoo-onboard-empty-actions">
                    <Button
                      size="small"
                      data-action="onboarding-open-gate"
                      onClick={() => (gateInstalled ? onOpenGate() : onOpenPlugins())}
                    >
                      {gateInstalled
                        ? tr("sky.onboarding.openGate", "前往网关 →")
                        : tr("sky.onboarding.installGate", "安装网关插件")}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {isMac && (
            <div className="hikoo-onboard-mac" data-onboarding-mac-hint="">
              <span className="hikoo-onboard-mac-text">
                {tr(
                  "sky.onboarding.macHintText",
                  "macOS 提示：起步用不到系统权限。只有要让 Hikoo 操作桌面版 AI 工具，或使用全局快捷键时，才需要到「系统设置 → 隐私与安全性 → 辅助功能 / 自动化」里勾选 Hikoo。",
                )}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div className="hikoo-onboard-body" data-onboarding-pane="step2">
          <div className="hikoo-onboard-pane-head">
            <div>
              <h3 className="hikoo-onboard-pane-title">
                {tr("sky.onboarding.step2Title", "你想先做哪件事？")}
              </h3>
              <p className="hikoo-onboard-pane-desc">
                {tr("sky.onboarding.step2Desc", "点任一张卡片直接开始，会用上你连上的 AI 工具。")}
              </p>
            </div>

            <div className="hikoo-onboard-engine-bar">
              {engineOptions.length > 1 ? (
                <div className="hikoo-onboard-engine-select">
                  <span className="hikoo-onboard-engine-label">
                    {tr("sky.onboarding.enginePickerLabel", "使用的 AI 工具")}
                  </span>
                  <Select
                    size="small"
                    ariaLabel={tr("sky.onboarding.enginePickerLabel", "使用的 AI 工具")}
                    value={effectiveSelectedHarnessId ?? ""}
                    onChange={(val) => setUserSelectedHarnessId(val || null)}
                    options={engineOptions}
                  />
                </div>
              ) : engineOptions.length === 1 ? (
                <StatusBadge tone="ok" plain>
                  {`${tr("sky.onboarding.enginePickerLabel", "使用的 AI 工具")} · ${engineOptions[0].label}`}
                </StatusBadge>
              ) : effectiveSelectedHarnessId ? (
                <StatusBadge tone="ok" plain>
                  {`${tr("sky.onboarding.enginePickerLabel", "使用的 AI 工具")} · ${recommendedHarnessLabel ?? effectiveSelectedHarnessId}`}
                </StatusBadge>
              ) : (
                <span className="hikoo-onboard-inline-hint">
                  {tr("sky.onboarding.engineNoneHint", "还没连上 AI 工具：可以先看看模板，之后再回第 1 步连接。")}
                </span>
              )}
            </div>
          </div>

          <div className="hikoo-onboard-cards" data-onboarding-scenarios="">
            <article className="hikoo-onboard-card hikoo-onboard-card--featured" data-scenario="write-code">
              <div className="hikoo-onboard-card-top">
                <span className="hikoo-onboard-card-emblem">{STEP_CODE_ICON}</span>
                <span className="hikoo-onboard-card-badge">
                  {tr("sky.onboarding.cardCodeBadge", "最快上手")}
                </span>
              </div>
              <h4 className="hikoo-onboard-card-title">
                {tr("sky.onboarding.cardCodeTitle", "让 AI 帮你写代码")}
              </h4>
              <p className="hikoo-onboard-card-desc">
                {tr("sky.onboarding.cardCodeDesc", "选一个项目文件夹，在主工作台「CLI 组」里让 AI 改代码、跑测试。")}
              </p>
              <div className="hikoo-onboard-card-cwd">
                <span className="hikoo-onboard-card-cwd-label">
                  {tr("sky.onboarding.cardCodeCwdLabel", "项目文件夹（可选）")}
                </span>
                <DirectoryPickerField
                  value={codeCwd}
                  onChange={setCodeCwd}
                  title={tr("shared.launch.pickCwdTitle", "选择启动目录")}
                  placeholder={tr("sky.onboarding.cardCodeCwdPlaceholder", "选择文件夹（可留空）")}
                  chooseLabel={tr("shared.action.browse", "浏览…")}
                />
              </div>
              {!writtenChatInstalled && (
                <p className="hikoo-onboard-card-note">
                  {tr("sky.onboarding.writtenMissingNote", "这需要「如AI所书」插件（聊天、秘书、团队和 CLI 组都在里面），点下方按钮去安装。")}
                </p>
              )}
              <div className="hikoo-onboard-card-foot">
                <Button
                  size="small"
                  variant={writtenChatInstalled ? "primary" : "default"}
                  data-action="scenario-write-code"
                  onClick={() => handleScenarioClick("write-code")}
                >
                  {writtenChatInstalled
                    ? tr("sky.onboarding.cardCodeAction", "打开 CLI 组 →")
                    : tr("sky.onboarding.installWrittenAction", "先安装「如AI所书」→")}
                </Button>
              </div>
            </article>

            <article className="hikoo-onboard-card" data-scenario="browse-templates">
              <div className="hikoo-onboard-card-top">
                <span className="hikoo-onboard-card-emblem">{STEP_TEAM_ICON}</span>
                <span className="hikoo-onboard-card-badge">
                  {tr("sky.onboarding.cardTeamBadge", "多 AI 协作")}
                </span>
              </div>
              <h4 className="hikoo-onboard-card-title">
                {tr("sky.onboarding.cardTeamTitle", "让几个 AI 分工合作")}
              </h4>
              <p className="hikoo-onboard-card-desc">
                {tr("sky.onboarding.cardTeamDesc", "从现成的团队模板开始（谁写代码、谁审查都已分好工，也有官方模板），成员可以换成你自己的 AI 工具。")}
              </p>
              {!writtenTemplatesInstalled && (
                <p className="hikoo-onboard-card-note">
                  {tr("sky.onboarding.writtenMissingNote", "这需要「如AI所书」插件（聊天、秘书和团队都在里面），点下方按钮去安装。")}
                </p>
              )}
              <div className="hikoo-onboard-card-foot">
                <Button
                  size="small"
                  variant={writtenTemplatesInstalled ? "primary" : "default"}
                  data-action="scenario-browse-templates"
                  onClick={() => handleScenarioClick("browse-templates")}
                >
                  {writtenTemplatesInstalled
                    ? tr("sky.onboarding.cardTeamAction", "看看团队模板 →")
                    : tr("sky.onboarding.installWrittenAction", "先安装「如AI所书」→")}
                </Button>
              </div>
            </article>

            <article className="hikoo-onboard-card" data-scenario="new-secretary">
              <div className="hikoo-onboard-card-top">
                <span className="hikoo-onboard-card-emblem">{STEP_SECRETARY_ICON}</span>
                <span className="hikoo-onboard-card-badge">
                  {tr("sky.onboarding.cardSecretaryBadge", "长期记忆")}
                </span>
              </div>
              <h4 className="hikoo-onboard-card-title">
                {tr("sky.onboarding.cardSecretaryTitle", "配一个随时能聊的私人秘书")}
              </h4>
              <p className="hikoo-onboard-card-desc">
                {tr("sky.onboarding.cardSecretaryDesc", "用你连上的 AI 工具，起个名字就能聊；它能记住你的偏好，之后还能接到手机聊天软件上。")}
              </p>
              {!writtenSecretaryInstalled && (
                <p className="hikoo-onboard-card-note">
                  {tr("sky.onboarding.writtenMissingNote", "这需要「如AI所书」插件（聊天、秘书和团队都在里面），点下方按钮去安装。")}
                </p>
              )}
              <div className="hikoo-onboard-card-foot">
                <Button
                  size="small"
                  variant={writtenSecretaryInstalled ? "primary" : "default"}
                  data-action="scenario-new-secretary"
                  onClick={() => handleScenarioClick("new-secretary")}
                >
                  {writtenSecretaryInstalled
                    ? tr("sky.onboarding.cardSecretaryAction", "新建个人秘书 →")
                    : tr("sky.onboarding.installWrittenAction", "先安装「如AI所书」→")}
                </Button>
              </div>
            </article>
          </div>

        </div>
      )}
      </div>

      <footer className="hikoo-onboard-foot" data-onboarding-footer="">
        {canShowSuppressOption && (
          <label
            className="hikoo-onboard-suppress-check"
            title={tr(
              "sky.onboarding.suppressAutoOpenTitle",
              "下次启动不再自动弹出，仍可随时点击「新手指引」重新打开",
            )}
          >
            <input
              type="checkbox"
              data-action="onboarding-suppress-auto-open"
              checked={Boolean(autoOpenSuppressed)}
              onChange={(event) => onSetSuppressAutoOpen?.(event.target.checked)}
            />
            <span>{tr("sky.onboarding.suppressAutoOpenCheck", "以后不再自动弹出")}</span>
          </label>
        )}
        {step === 1 ? (
          candidates.length > 0 ? (
            <div className="hikoo-onboard-actions">
              {pendingActionableCount > 0 ? (
                <>
                  <Button
                    size="small"
                    variant="primary"
                    busy={trusting}
                    disabled={actionableSelected.length === 0}
                    data-action="onboarding-trust-selected"
                    onClick={() => void handleTrustSelected()}
                  >
                    {trusting
                      ? tr("sky.onboarding.trusting", "正在确认…")
                      : actionableSelected.length > 0
                        ? tr("sky.onboarding.trustSelected", "信任并启用所选（{count}）", {
                            count: actionableSelected.length,
                          })
                        : tr("sky.onboarding.trustSelectPrompt", "请先勾选要启用的工具")}
                  </Button>
                  {hasAnyTrusted ? (
                    <Button size="small" onClick={() => setStep(2)}>
                      {tr("sky.onboarding.continueStep2", "下一步：挑一件事开始 →")}
                    </Button>
                  ) : actionableSelected.length === 0 ? (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={trusting}
                      data-action="onboarding-skip-step2"
                      onClick={() => setStep(2)}
                    >
                      {tr("sky.onboarding.skipToStep2", "先跳过，看看能做什么 →")}
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button size="small" variant="primary" data-action="onboarding-next-step2" onClick={() => setStep(2)}>
                  {tr("sky.onboarding.continueStep2", "下一步：挑一件事开始 →")}
                </Button>
              )}
            </div>
          ) : (
            <div className="hikoo-onboard-actions">
              <Button size="small" variant="quiet" onClick={() => setStep(2)}>
                {tr("sky.onboarding.skipToStep2", "先跳过，看看能做什么 →")}
              </Button>
            </div>
          )
        ) : (
          <div className="hikoo-onboard-step2-foot">
            <button type="button" className="hikoo-onboard-link" onClick={() => setStep(1)}>
              {tr("sky.onboarding.backStep1", "← 回第 1 步连接 AI 工具")}
            </button>
          </div>
        )}
      </footer>
    </section>
  );
}
