import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  isLockedSupplyModelId,
  isNativeHarnessAccountId,
  normalizeQuotaBuckets,
  projectQuotaForModel,
  type AdapterCapabilitySummary,
  type HarnessAccountSummary,
  type HarnessesListModelsResult,
  type HarnessSupplyPoolDocument,
  type IdentitySupplyConfig,
  type InlineToolGetInput,
  type QuotaScopeKind,
  type SupplyPoolCandidate,
  type SupplyPoolResolveResult,
  type SupplyPoolsGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { validateHikooIdInput } from "../../hikoo-id.js";
import { tr } from "../../i18n.js";
import { AccountAuthDialog, harnessAccountStateMeta } from "../account-auth-dialog.js";
import {
  formatHarnessAccountDisplayLabel,
  nativeHarnessAccountBadgeLabel,
  nativeHarnessAccountSlotLabel,
  nativeHarnessAccountSubtitle,
} from "../account-display.js";
import { ActionMenu, type ActionMenuItem } from "../action-menu.js";
import { AdvancedSection, type AdvancedSummaryItem } from "../advanced-section.js";
import { AiContextIndicator } from "../ai-context-indicator.js";
import { AvatarBadge } from "../avatar-badge.js";
import { useUiBridge, useUiEvent, useUiLocale } from "../bridge.js";
import {
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  PageSaveBar,
  usePageDraftState,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "../config-card.js";
import { Button, ConfirmDialog, Notice, StatusBadge } from "../controls.js";
import { formatVortexError } from "../errors.js";
import { MarketCategoryList, UserTagEditor } from "../dual-tag-fields.js";
import type { HarnessAdapterSummary, HarnessEntry } from "../harness-manager.js";
import { HelpTip } from "../help-tip.js";
import { Field, Select, focusFormField, type SelectOptionItem } from "../inputs.js";
import { usePaperToast } from "../paper-toast.js";
import { ResourceIdField } from "../resource-id-field.js";
import {
  ModelEffortCascader,
  cmodelTr,
  resolveDerivedInheritedBaseDefaults,
} from "../cascading-model-select.js";
import {
  ContextWindowOverrideField,
  useModelAndEffortData,
} from "../model-effort-fields.js";
import {
  buildGroupedGatewayOptions,
  clampReasoningEffort,
  intersectReasoningEfforts,
  isGatewayCompatibleWithProtocols,
  matchNormalizedModelKey,
  normalizeModelKey,
  resolveContextWindowFieldState,
  resolvePreferredGatewayDefaultModel,
} from "../model-effort-model.js";
import { DetailBar } from "../layout.js";
import { formatTargetDisplayLabel, resolveReadableName } from "../readable-label.js";
import { PaperSegmented, type PaperSegmentedOption } from "../sliding-indicator.js";
import { hasVisibleQuota } from "../quota-display.js";
import { QuotaInlineBadge, QuotaMetricGrid, hasRenderableQuotaMetrics } from "../quota-components/index.js";
import {
  accountQuotaToDisplaySnapshot,
  buildAccountPoolView,
  quotaToDisplaySnapshot,
  resolveDraftQuotaBucketsSync,
  resolveHarnessQuotaForIdentity,
  useAccountPoolExpiryClock,
} from "./account-pool-view.js";
import {
  supportsDesktopDirectory,
} from "../tui-support.js";
import {
  buildDerivedSupplyOptions,
  computeHarnessChangeDraft,
  resolveDerivedLaunchMeta,
  resolveDerivedSupplyDisabledReasons,
  resolveHarnessProbeStatus,
  type DerivedIdentitySubTab,
} from "./harness-probe-status.js";
import { IdentityCoreSpecsBar } from "./IdentityCoreSpecsBar.js";
import { IdentityMountedToolsList } from "./IdentityMountedToolsList.js";
import { IdentityReferencesSection } from "./IdentityReferencesSection.js";
import { IdentitySupplySection } from "./IdentitySupplySection.js";
import { IdentityToolConfigDrawer } from "./IdentityToolConfigDrawer.js";
import { isInvalidAvatarUri, SharedAvatarField } from "./IdentityWorkbenchDrawers.js";
import { IdentityToolPicker } from "./IdentityToolPicker.js";
import { replaceMountedToolVariant } from "./inline-tool-model.js";
import {
  describeSupplyEntry,
  enableSupplyEntryInDraft,
  extractUniqueLockedWhitelistModel,
  isNativeSupplyEntry,
  listGatewayLockableModels,
  resolveEffectiveIdentitySupplyEntries,
  resolveSelectedCandidateFromDecision,
  resolveUniqueLockedModel,
  withPendingGatewayWhitelistEntries,
} from "./supply-pool-model.js";
import {
  describeIdentityIssue,
  describeIdentityOverrides,
  evaluateIdentitySupplyDiagnostics,
  findCrossGatewayFillSuggestion,
  formatMarketSourceLabel,
  getIdentityLaunchRouteMode,
  getIdentitySupplyMode,
  identityIssueTone,
  identityRefKey,
  isIdentityEntranceDirty,
  isIdentityPendingSetup,
  isIdentityUserTagsDirty,
  readIdentityMarketCategories,
  resolveDerivedCoreSpecs,
  resolveDerivedModelEffortPair,
  resolveEffectiveHarnessCapabilities,
  resolveInheritedContextWindow,
  type CrossGatewayFillSuggestion,
  type IdentityDraft,
  type IdentityGatewaySummary,
  type IdentityLaunchRequest,
  type IdentityNoticeMessage,
  type IdentitySupplyMode,
  type IdentityToolSelection,
  type IdentityToolSummary,
  type IdentityWorkbenchItem,
  type OfficialAccountMode,
} from "./model.js";

export type DerivedSubTab = DerivedIdentitySubTab;

const MODEL_QUOTA_BUCKET_CACHE_MAX = 256;

interface ResolvedModelQuotaBuckets {
  buckets: readonly string[] | undefined;
  scopeBucket?: string;
}

interface ModelQuotaBucketCache {
  results: Map<string, ResolvedModelQuotaBuckets>;
  inFlight: Map<string, Promise<ResolvedModelQuotaBuckets | null>>;
}

const modelQuotaBucketCaches = new WeakMap<object, ModelQuotaBucketCache>();

function getModelQuotaBucketCache(owner: object): ModelQuotaBucketCache {
  let cache = modelQuotaBucketCaches.get(owner);
  if (!cache) {
    cache = { results: new Map(), inFlight: new Map() };
    modelQuotaBucketCaches.set(owner, cache);
  }
  return cache;
}

export interface IdentityDerivedDetailProps {
  creating: boolean;
  createSessionKey?: number;
  selected: IdentityWorkbenchItem | null;
  draft: IdentityDraft;
  existingIdentityIds?: ReadonlySet<string>;
  basicDirty: boolean;
  toolsPromptDirty: boolean;
  userTagsDirty?: boolean;
  draftChangeToken: number;
  saving: boolean;
  busyKey: string | null;
  checkingAccountId: string | null;
  notice?: IdentityNoticeMessage | null;
  harnesses: readonly HarnessEntry[];
  adaptersByTarget: ReadonlyMap<string, HarnessAdapterSummary>;
  adapterCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  harnessCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  tools: readonly IdentityToolSummary[];
  toolingConfigAvailable?: boolean;
  surface?: "embedded" | "standalone";
  active?: boolean;
  refreshKey?: number;
  gateways: readonly IdentityGatewaySummary[];
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  accounts: readonly HarnessAccountSummary[];
  accountsById: ReadonlyMap<string, HarnessAccountSummary>;
  harnessQuotasById: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  accountsLoaded?: boolean;
  accountsLoadError?: string | null;
  quotasLoaded?: boolean;
  harnessesLoaded?: boolean;
  allTags: readonly string[];
  isMobile: boolean;
  requestedSubTab?: { seq: number; tab: DerivedSubTab; identityId?: string } | null;
  renderIdentityActions?: (item: IdentityWorkbenchItem) => ReactNode;
  getIdentityMoreActions?: (item: IdentityWorkbenchItem) => readonly ActionMenuItem[];
  onOpenPublish?: (item: IdentityWorkbenchItem) => void;
  onBack: () => void;
  onCancelCreate: () => void;
  onDraftChange: (updater: (prev: IdentityDraft) => IdentityDraft) => void;
  onSaveAll?: () => Promise<IdentityWorkbenchItem | null>;
  onResetAll?: () => void;
  onCreateSave: () => void;
  onJumpBase: (harnessId: string, subTab?: "install" | "accounts") => void;
  onRefreshAccountStatus: (accountId: string, harnessId?: string) => void;
  onRefreshQuotaScope?: (scope: QuotaScopeKind, scopeId: string) => void | Promise<unknown>;
  onRefreshAccountPool?: (targetId: string) => void | Promise<unknown>;
  onOpenGateKeygen?: (gatewayId?: string) => void;
  onReloadAccounts: () => void;
  onRefreshCatalog: () => Promise<void> | void;
  onCopy: (savedIdentity?: IdentityWorkbenchItem) => void;
  onRemove: () => void;
  onLaunch: (request: IdentityLaunchRequest) => void;
  onOpenDesktop: () => void;
  onOpenBrowser: () => void;
  onOpenShellDebug: () => void;
}

export const IdentityDerivedDetail = memo(function IdentityDerivedDetail({
  creating,
  createSessionKey = 0,
  selected,
  draft,
  existingIdentityIds,
  basicDirty,
  toolsPromptDirty,
  userTagsDirty: userTagsDirtyProp,
  draftChangeToken,
  saving,
  busyKey,
  checkingAccountId,
  notice: _notice,
  harnesses,
  adaptersByTarget,
  adapterCapabilities,
  harnessCapabilities,
  tools,
  toolingConfigAvailable = false,
  surface = "embedded",
  active = true,
  refreshKey = 0,
  gateways,
  gatewaysById,
  accounts,
  accountsById,
  harnessQuotasById,
  gatewayQuotasById,
  accountsLoaded = true,
  accountsLoadError = null,
  quotasLoaded = true,
  harnessesLoaded = true,
  allTags,
  isMobile,
  requestedSubTab,
  renderIdentityActions,
  getIdentityMoreActions,
  onOpenPublish,
  onBack,
  onCancelCreate,
  onDraftChange,
  onSaveAll,
  onResetAll,
  onCreateSave,
  onJumpBase,
  onRefreshAccountStatus,
  onRefreshQuotaScope,
  onRefreshAccountPool,
  onOpenGateKeygen,
  onReloadAccounts,
  onRefreshCatalog,
  onCopy,
  onRemove,
  onLaunch,
  onOpenDesktop,
  onOpenBrowser,
  onOpenShellDebug,
}: IdentityDerivedDetailProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [subTab, setSubTab] = useState<DerivedSubTab>("basic");
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [gatewayFocusPulse, setGatewayFocusPulse] = useState(false);
  const [createSubmitted, setCreateSubmitted] = useState(false);
  const [configToolTarget, setConfigToolTarget] = useState<InlineToolGetInput | null>(null);
  const [confirmSaveBeforeCopy, setConfirmSaveBeforeCopy] = useState(false);
  const [baseSupplyPool, setBaseSupplyPool] = useState<HarnessSupplyPoolDocument | null>(null);
  const [supplyResolve, setSupplyResolve] = useState<SupplyPoolResolveResult | null>(null);
  const [supplyThresholdError, setSupplyThresholdError] = useState<string | null>(null);
  const [missingModelPick, setMissingModelPick] = useState("");
  const supplyLoadSeqRef = useRef(0);
  const supplyBoxRef = useRef<HTMLDivElement | null>(null);
  const lastRequestedSubTabSeqRef = useRef<number | null>(null);

  useEffect(() => {
    setCreateSubmitted(false);
    setConfigToolTarget(null);
    setConfirmSaveBeforeCopy(false);
    setSupplyThresholdError(null);
    setMissingModelPick("");
  }, [creating, createSessionKey, selected?.ref.identity]);

  useEffect(() => {
    if (!requestedSubTab || requestedSubTab.seq === lastRequestedSubTabSeqRef.current) return;
    if (requestedSubTab.identityId && requestedSubTab.identityId !== selected?.ref.identity) return;
    lastRequestedSubTabSeqRef.current = requestedSubTab.seq;
    setSubTab(requestedSubTab.tab);
  }, [requestedSubTab, selected?.ref.identity]);

  const matchedHarness = harnesses.find((h) => h.id === draft.harness);
  const matchedAdapter = matchedHarness ? adaptersByTarget.get(matchedHarness.targetId) : undefined;

  const loadSupplyPoolState = useCallback(async () => {
    if (!bridge || !matchedHarness?.targetId) {
      setBaseSupplyPool(null);
      setSupplyResolve(null);
      return;
    }
    const seq = ++supplyLoadSeqRef.current;
    try {
      const res = await bridge.invoke<SupplyPoolsGetResult>("supplyPools.get", {
        targetId: matchedHarness.targetId,
      });
      if (seq !== supplyLoadSeqRef.current) return;
      if (!res || !res.pool || !Array.isArray(res.pool.entries)) {
        setBaseSupplyPool(null);
        setSupplyResolve(null);
        return;
      }
      setBaseSupplyPool(res.pool);
    } catch {
      if (seq !== supplyLoadSeqRef.current) return;
      setBaseSupplyPool(null);
      setSupplyResolve(null);
      return;
    }
    if (!creating && selected?.ref.identity) {
      try {
        const resolved = await bridge.invoke<SupplyPoolResolveResult>("supplyPools.resolve", {
          ref: { identity: selected.ref.identity },
          callerScope: "human",
          advanceCursor: false,
        });
        if (seq !== supplyLoadSeqRef.current) return;
        setSupplyResolve(resolved && Array.isArray(resolved.candidates) ? resolved : null);
      } catch {
        if (seq !== supplyLoadSeqRef.current) return;
        setSupplyResolve(null);
      }
    } else {
      setSupplyResolve(null);
    }
  }, [bridge, creating, matchedHarness?.targetId, selected?.ref.identity]);

  useEffect(() => {
    void loadSupplyPoolState();
  }, [loadSupplyPoolState, accounts.length]);

  useUiEvent<{ kind?: string }>("opendata.changed", (payload) => {
    if (payload?.kind === "supply-pools" || payload?.kind === "gateway") {
      void loadSupplyPoolState();
    }
  });
  const effectiveCapability = useMemo(
    () =>
      resolveEffectiveHarnessCapabilities({
        harnessId: matchedHarness?.id ?? draft.harness,
        targetId: matchedHarness?.targetId ?? selected?.targetId,
        harness: matchedHarness,
        harnessCapabilities,
        adapterCapabilities,
        adaptersByTarget,
      }),
    [adapterCapabilities, adaptersByTarget, draft.harness, harnessCapabilities, matchedHarness, selected?.targetId],
  );
  const selectedGateway = draft.gateway.trim() ? gatewaysById.get(draft.gateway.trim()) : undefined;
  const poolNowMs = useAccountPoolExpiryClock(accounts);
  const probeAccountId = useMemo(() => {
    if (draft.supplyMode !== "account") return "";
    if (!draft.accountPool) return draft.accountId;
    if (!matchedHarness) return "";
    const unfilteredWinner = buildAccountPoolView(matchedHarness.targetId, accounts, poolNowMs).activeAccount?.id;
    if (unfilteredWinner) return unfilteredWinner;
    return (
      accounts.find(
        (acc) => acc.targetId === matchedHarness.targetId && acc.enabled !== false && acc.lastAuthState !== "logged-out",
      )?.id ?? ""
    );
  }, [accounts, draft.accountId, draft.accountPool, draft.supplyMode, matchedHarness, poolNowMs]);
  const modelEffort = useModelAndEffortData({
    supplyMode: draft.supplyMode,
    harnessId: draft.harness,
    accountId: probeAccountId,
    gateway: selectedGateway,
    capabilities: effectiveCapability,
  });
  const probeStatus = useMemo(
    () =>
      resolveHarnessProbeStatus({
        harness: harnessesLoaded ? matchedHarness : undefined,
        adapter: matchedAdapter,
        harnessId: matchedHarness?.id ?? draft.harness,
        targetId: matchedHarness?.targetId ?? selected?.targetId,
        effectiveCapabilities: effectiveCapability,
        harnessCapabilities,
        adapterCapabilities,
      }),
    [adapterCapabilities, draft.harness, effectiveCapability, harnessCapabilities, harnessesLoaded, matchedAdapter, matchedHarness, selected?.targetId],
  );
  const supportsAccounts = !probeStatus.probeFailed && Boolean(effectiveCapability?.identityLogin);
  const { supportsTui, supportsDesktop } = probeStatus;
  const supportsDesktopDir = supportsDesktopDirectory(effectiveCapability);
  const issues = selected?.issues ?? [];
  const pendingSetup = !creating && isIdentityPendingSetup(selected);
  const marketRec = !creating ? selected?.marketRecommendations : undefined;
  const recommendedHarnessEntry = useMemo(
    () => (marketRec?.harness ? harnesses.find((h) => h.targetId === marketRec.harness) : undefined),
    [harnesses, marketRec?.harness],
  );
  const recommendedGatewayEntry = useMemo(
    () => (marketRec?.gateway ? gatewaysById.get(marketRec.gateway) : undefined),
    [gatewaysById, marketRec?.gateway],
  );
  const needsCrossGatewayAssist = Boolean(
    !creating &&
      marketRec?.model?.trim() &&
      !recommendedGatewayEntry &&
      (pendingSetup || issues.some((issue) => issue.code === "GATEWAY_NOT_FOUND")),
  );
  const [probedHarnessModels, setProbedHarnessModels] = useState<
    Readonly<Record<string, HarnessesListModelsResult>>
  >({});
  const probedHarnessModelsRef = useRef(probedHarnessModels);
  probedHarnessModelsRef.current = probedHarnessModels;
  const harnessIdsToProbeKey = useMemo(() => {
    const ids = new Set<string>();
    if (needsCrossGatewayAssist) {
      for (const h of harnesses) {
        if (h.available !== true || h.granted === false) continue;
        const caps = resolveEffectiveHarnessCapabilities({
          harnessId: h.id,
          targetId: h.targetId,
          harness: h,
          harnessCapabilities,
          adapterCapabilities,
          adaptersByTarget,
        });
        if (caps?.modelOverride === false || !caps?.supportedModelProtocols?.length) continue;
        ids.add(h.id);
      }
    }
    if (draft.supplyMode === "gateway" && draft.harness.trim() && effectiveCapability?.modelOverride !== false) {
      ids.add(draft.harness.trim());
    }
    return [...ids].sort().join("\0");
  }, [
    adapterCapabilities,
    adaptersByTarget,
    draft.harness,
    draft.supplyMode,
    effectiveCapability?.modelOverride,
    harnessCapabilities,
    harnesses,
    needsCrossGatewayAssist,
  ]);

  useEffect(() => {
    if (!bridge || !harnessIdsToProbeKey) return;
    const missing = harnessIdsToProbeKey
      .split("\0")
      .filter((id) => id && !(id in probedHarnessModelsRef.current));
    if (missing.length === 0) return;
    let alive = true;
    void Promise.all(
      missing.map(async (harnessId) => {
        try {
          const res = await bridge.invoke<HarnessesListModelsResult>("harnesses.listModels", { harnessId });
          const normalized: HarnessesListModelsResult =
            res && Array.isArray(res.models) ? res : { models: [], degraded: true };
          return [harnessId, normalized] as const;
        } catch {
          return [harnessId, { models: [], degraded: true } as HarnessesListModelsResult] as const;
        }
      }),
    ).then((entries) => {
      if (!alive || entries.length === 0) return;
      setProbedHarnessModels((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [id, result] of entries) {
          if (!(id in next)) {
            next[id] = result;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => {
      alive = false;
    };
  }, [bridge, harnessIdsToProbeKey]);

  const discoveredModelsByHarness = useMemo(() => {
    const map = new Map<string, HarnessesListModelsResult>();
    for (const [id, result] of Object.entries(probedHarnessModels)) {
      map.set(id, result);
    }
    if (draft.harness.trim() && modelEffort.discovered) {
      map.set(draft.harness.trim(), modelEffort.discovered);
    }
    return map;
  }, [draft.harness, modelEffort.discovered, probedHarnessModels]);

  const crossGatewaySuggestion = useMemo<CrossGatewayFillSuggestion | null>(() => {
    if (!needsCrossGatewayAssist || !marketRec?.model?.trim()) return null;
    return findCrossGatewayFillSuggestion({
      recommendedModel: marketRec.model,
      recommendedHarness: marketRec.harness,
      recommendedEffort: marketRec.reasoningEffort,
      gateways,
      harnesses,
      adaptersByTarget,
      adapterCapabilities,
      harnessCapabilities,
      gatewayQuotasById,
      discoveredModelsByHarness,
    });
  }, [
    adapterCapabilities,
    adaptersByTarget,
    discoveredModelsByHarness,
    gatewayQuotasById,
    gateways,
    harnessCapabilities,
    harnesses,
    marketRec?.harness,
    marketRec?.model,
    marketRec?.reasoningEffort,
    needsCrossGatewayAssist,
  ]);
  const crossGatewayApplied = Boolean(
    crossGatewaySuggestion &&
      draft.supplyMode === "gateway" &&
      draft.gateway === crossGatewaySuggestion.gatewayId &&
      draft.harness === crossGatewaySuggestion.harnessId &&
      draft.model.trim() === crossGatewaySuggestion.model &&
      draft.reasoningEffort.trim() === (crossGatewaySuggestion.reasoningEffort ?? ""),
  );
  const applyCrossGatewaySuggestion = useCallback(
    (suggestion: CrossGatewayFillSuggestion) => {
      setSubTab("basic");
      onDraftChange((prev) => ({
        ...prev,
        harness: suggestion.harnessId,
        supplyMode: "gateway",
        gateway: suggestion.gatewayId,
        accountPool: false,
        accountId: "",
        model: suggestion.model,
        reasoningEffort: suggestion.reasoningEffort ?? "",
      }));
      const clampNotice =
        suggestion.effortClamped && suggestion.recommendedEffort && suggestion.reasoningEffort
          ? tr("shared.identity.crossGw.toastFilledClamped", "已将「{gateway} · {model}」填入草稿（思考档位由 {from} 就近对齐为 {to}），核对后请点击底部「保存」生效。", {
              gateway: suggestion.gatewayName,
              model: suggestion.model,
              from: suggestion.recommendedEffort,
              to: suggestion.reasoningEffort,
            })
          : tr("shared.identity.crossGw.toastFilled", "已将「{gateway} · {model}」填入草稿，核对后请点击底部「保存」生效。", {
              gateway: suggestion.gatewayName,
              model: suggestion.model,
            });
      toast.push({ tone: "info", text: clampNotice });
    },
    [onDraftChange, toast],
  );
  const diagnosticIssues = useMemo(
    () => issues.filter((issue) => issue.code !== "HARNESS_UNCONFIGURED"),
    [issues],
  );
  const hasErrorIssue = diagnosticIssues.some((issue) => issue.severity === "error");
  const savedMode = selected ? getIdentitySupplyMode(selected) : "native";
  // Launch/desktop gating: a fixed native-slot account runs on the local native directory, like the native route.
  const savedLaunchMode = selected ? getIdentityLaunchRouteMode(selected) : "native";
  const entranceDirty = !creating && selected ? isIdentityEntranceDirty(draft, selected) : false;
  const gatewayDefaultModel =
    draft.supplyMode === "gateway"
      ? resolvePreferredGatewayDefaultModel(selectedGateway, effectiveCapability?.supportedModelProtocols)
      : undefined;
  const { inheritedBaseModel, inheritedBaseEffort } = resolveDerivedInheritedBaseDefaults({
    supplyMode: draft.supplyMode,
    harnessDefaultModel: matchedHarness?.defaultModel,
    harnessDefaultEffort: matchedHarness?.defaultReasoningEffort,
  });
  const isLegacyExternalGateway =
    !draft.supply && draft.supplyMode === "gateway" && selectedGateway?.entryKind === "external";
  const missingLockedModelIssue = !draft.supply
    ? issues.find((issue) => issue.code === "GATEWAY_LOCKED_MODEL_REQUIRED")
    : undefined;
  const missingModelGatewayId =
    typeof missingLockedModelIssue?.details?.gatewayId === "string"
      ? missingLockedModelIssue.details.gatewayId
      : draft.gateway.trim();
  const missingModelGateway = missingModelGatewayId ? gatewaysById.get(missingModelGatewayId) : undefined;
  const missingGatewayModels = useMemo(
    () => listGatewayLockableModels(missingModelGateway),
    [missingModelGateway],
  );
  const useSupplyPoolUi = Boolean(
    matchedHarness &&
      baseSupplyPool &&
      !probeStatus.probeFailed &&
      !isLegacyExternalGateway &&
      !missingLockedModelIssue,
  );
  const effectiveSupplyConfig: IdentitySupplyConfig = useMemo(
    () => draft.supply ?? { mode: "follow-base" },
    [draft.supply],
  );
  const displayBaseSupplyPool = useMemo(
    () =>
      baseSupplyPool
        ? withPendingGatewayWhitelistEntries(baseSupplyPool, effectiveSupplyConfig, gatewaysById)
        : null,
    [baseSupplyPool, effectiveSupplyConfig, gatewaysById],
  );
  const lockedModelInfo = useMemo(
    () =>
      useSupplyPoolUi
        ? resolveUniqueLockedModel(displayBaseSupplyPool, effectiveSupplyConfig)
        : { lockedModelId: null, hasGatewayEntries: false, hasAccountEntries: false },
    [displayBaseSupplyPool, effectiveSupplyConfig, useSupplyPoolUi],
  );
  const supplyCandidatesById = useMemo<ReadonlyMap<string, SupplyPoolCandidate>>(
    () => new Map((supplyResolve?.candidates ?? []).map((candidate) => [candidate.entry.id, candidate])),
    [supplyResolve],
  );
  const resolvedSupplyCandidate = useMemo(
    () => (useSupplyPoolUi ? resolveSelectedCandidateFromDecision(supplyResolve) : null),
    [supplyResolve, useSupplyPoolUi],
  );
  const isLegacyDirectSupply = Boolean(
    !draft.supply &&
      (draft.supplyMode === "gateway" || (draft.supplyMode === "account" && Boolean(draft.accountId.trim()))),
  );
  const activeSupplyEntry = useMemo(() => {
    if (!useSupplyPoolUi || isLegacyDirectSupply || !matchedHarness) return null;
    return (
      resolvedSupplyCandidate?.entry ??
      (displayBaseSupplyPool
        ? resolveEffectiveIdentitySupplyEntries(displayBaseSupplyPool, effectiveSupplyConfig)[0]
        : undefined) ??
      null
    );
  }, [
    displayBaseSupplyPool,
    effectiveSupplyConfig,
    isLegacyDirectSupply,
    matchedHarness,
    resolvedSupplyCandidate,
    useSupplyPoolUi,
  ]);
  const effectiveSupplyMode: IdentitySupplyMode = activeSupplyEntry
    ? activeSupplyEntry.kind === "gateway"
      ? "gateway"
      : matchedHarness && !isNativeSupplyEntry(activeSupplyEntry, matchedHarness.targetId)
        ? "account"
        : "native"
    : draft.supplyMode;
  const activeLockedModelId =
    lockedModelInfo.lockedModelId ??
    (activeSupplyEntry?.kind === "gateway" ? activeSupplyEntry.lockedModelId : null) ??
    extractUniqueLockedWhitelistModel(effectiveSupplyConfig);

  const effectiveModel =
    activeLockedModelId ||
    draft.model.trim() ||
    gatewayDefaultModel ||
    inheritedBaseModel ||
    (draft.supplyMode !== "gateway" && modelEffort.candidates.length === 1
      ? modelEffort.candidates[0]?.id.trim()
      : undefined) ||
    undefined;
  const supportedEffortsFor = useCallback(
    (
      modelId?: string | null,
      harnessIdOverride?: string,
      engineEffortsOverride?: readonly string[],
    ): string[] | undefined => {
      const targetHarnessId = (harnessIdOverride ?? draft.harness).trim();
      const engineEfforts =
        harnessIdOverride !== undefined ? engineEffortsOverride : effectiveCapability?.reasoningEfforts;
      const trimmed = modelId?.trim() ?? "";
      const expected = normalizeModelKey(trimmed);

      let matchedCandidateEfforts: readonly string[] | undefined;
      if (trimmed && harnessIdOverride === undefined) {
        const exactCand = modelEffort.candidates.find((c) => c.id === trimmed);
        if (exactCand?.reasoningEfforts !== undefined) {
          matchedCandidateEfforts = exactCand.reasoningEfforts;
        } else if (expected) {
          const normCand = modelEffort.candidates.find(
            (c) => c.reasoningEfforts !== undefined && matchNormalizedModelKey(expected, c.id) > 0,
          );
          if (normCand?.reasoningEfforts !== undefined) matchedCandidateEfforts = normCand.reasoningEfforts;
        }
      }

      const discoveredSource =
        (targetHarnessId ? discoveredModelsByHarness.get(targetHarnessId) : undefined) ??
        (harnessIdOverride === undefined ? modelEffort.discovered : undefined);
      let discoveredModelEfforts: readonly string[] | undefined;
      let discoveredFallbackEfforts: readonly string[] | undefined;
      if (discoveredSource && !("degraded" in discoveredSource)) {
        discoveredFallbackEfforts = discoveredSource.reasoningEfforts;
        if (expected) {
          let bareMatch: { reasoningEfforts?: readonly string[] } | undefined;
          for (const m of discoveredSource.models) {
            const score = matchNormalizedModelKey(expected, m.id);
            if (score === 2) {
              discoveredModelEfforts = m.reasoningEfforts;
              bareMatch = undefined;
              break;
            }
            if (score === 1 && !bareMatch) bareMatch = m;
          }
          if (discoveredModelEfforts === undefined && bareMatch?.reasoningEfforts !== undefined) {
            discoveredModelEfforts = bareMatch.reasoningEfforts;
          }
        }
      }

      const modelLevelEfforts =
        matchedCandidateEfforts !== undefined
          ? matchedCandidateEfforts
          : discoveredModelEfforts !== undefined
            ? discoveredModelEfforts
            : discoveredFallbackEfforts;
      return intersectReasoningEfforts(modelLevelEfforts, engineEfforts);
    },
    [
      discoveredModelsByHarness,
      draft.harness,
      effectiveCapability?.reasoningEfforts,
      modelEffort.candidates,
      modelEffort.discovered,
    ],
  );

  const clampDraftEffortForModel = useCallback(
    (
      effortValue: string,
      modelId?: string | null,
      harnessIdOverride?: string,
      engineEffortsOverride?: readonly string[],
    ): string => {
      const trimmedEffort = effortValue.trim();
      if (!trimmedEffort) return "";
      const supported = supportedEffortsFor(modelId, harnessIdOverride, engineEffortsOverride);
      const clamped = clampReasoningEffort(trimmedEffort, supported);
      if (clamped.reason === "unsupported-empty") return "";
      if (clamped.clamped && clamped.value) return clamped.value;
      return effortValue;
    },
    [supportedEffortsFor],
  );

  const currentModelSupportedEfforts = useMemo(
    () => supportedEffortsFor(effectiveModel),
    [effectiveModel, supportedEffortsFor],
  );
  const recEffortClamp = useMemo(
    () =>
      marketRec?.reasoningEffort
        ? clampReasoningEffort(marketRec.reasoningEffort, currentModelSupportedEfforts)
        : null,
    [currentModelSupportedEfforts, marketRec?.reasoningEffort],
  );
  const effectiveTargetId = matchedHarness?.targetId ?? selected?.targetId;
  const savedHarness = useMemo(() => {
    if (!selected || creating) return undefined;
    const savedHarnessId =
      typeof selected.document.harness === "string" && selected.document.harness.trim()
        ? selected.document.harness.trim()
        : (selected.harnessId ?? "");
    return harnesses.find((h) => h.id === savedHarnessId);
  }, [creating, harnesses, selected]);
  const savedEffectiveModel = useMemo(() => {
    if (!selected || creating || savedMode === "gateway") return "";
    const docModel = typeof selected.document.model === "string" ? selected.document.model.trim() : "";
    return docModel || selected.model?.trim() || savedHarness?.defaultModel?.trim() || "";
  }, [creating, savedHarness?.defaultModel, savedMode, selected]);
  const savedTargetId = savedHarness?.targetId ?? selected?.targetId ?? "";
  const savedModelMatches = Boolean(
    !creating &&
      selected &&
      savedMode !== "gateway" &&
      effectiveTargetId &&
      savedTargetId === effectiveTargetId &&
      effectiveModel &&
      savedEffectiveModel.toLowerCase() === effectiveModel.trim().toLowerCase(),
  );
  const syncQuotaBuckets = useMemo(
    () =>
      resolveDraftQuotaBucketsSync({
        supplyMode: effectiveSupplyMode,
        targetId: effectiveTargetId,
        effectiveModel,
        discoveredModels: modelEffort.discovered?.models,
        savedMatch: savedModelMatches,
        savedQuotaBuckets: selected?.quotaBuckets,
      }),
    [
      effectiveModel,
      effectiveSupplyMode,
      effectiveTargetId,
      modelEffort.discovered?.models,
      savedModelMatches,
      selected?.quotaBuckets,
    ],
  );
  const bucketRpcKey =
    syncQuotaBuckets.needsRpc && effectiveTargetId && effectiveModel?.trim()
      ? `${effectiveTargetId}\0${effectiveModel.trim().toLowerCase()}`
      : "";
  const bucketCache = bucketRpcKey && bridge ? getModelQuotaBucketCache(bridge) : null;
  const hasCachedRpcBuckets = Boolean(bucketCache && bucketCache.results.has(bucketRpcKey));
  const cachedRpcBuckets = hasCachedRpcBuckets ? bucketCache!.results.get(bucketRpcKey) : undefined;
  const [rpcBucketState, setRpcBucketState] = useState<{
    key: string;
    resolved: ResolvedModelQuotaBuckets | undefined;
  }>({ key: "", resolved: undefined });
  const bucketRpcSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++bucketRpcSeqRef.current;
    const trimmedModel = effectiveModel?.trim() ?? "";
    if (!bucketRpcKey || !bridge || !effectiveTargetId || !trimmedModel) {
      setRpcBucketState((prev) =>
        prev.key === "" && prev.resolved === undefined ? prev : { key: "", resolved: undefined },
      );
      return;
    }
    const cache = getModelQuotaBucketCache(bridge);
    if (cache.results.has(bucketRpcKey)) {
      const hit = cache.results.get(bucketRpcKey);
      setRpcBucketState((prev) =>
        prev.key === bucketRpcKey && prev.resolved === hit ? prev : { key: bucketRpcKey, resolved: hit },
      );
      return;
    }
    let alive = true;
    let pending = cache.inFlight.get(bucketRpcKey);
    if (!pending) {
      pending = bridge
        .invoke<{ quotaBuckets?: readonly string[]; quotaScopeBucket?: string }>("harnesses.resolveModelQuotaBuckets", {
          targetId: effectiveTargetId,
          model: trimmedModel,
        })
        .then((res): ResolvedModelQuotaBuckets => ({
          buckets: normalizeQuotaBuckets(res?.quotaBuckets),
          scopeBucket: typeof res?.quotaScopeBucket === "string" && res.quotaScopeBucket.trim() ? res.quotaScopeBucket.trim() : undefined,
        }))
        .then((resolved) => {
          if (cache.results.size >= MODEL_QUOTA_BUCKET_CACHE_MAX) {
            const oldest = cache.results.keys().next().value;
            if (oldest !== undefined) cache.results.delete(oldest);
          }
          cache.results.set(bucketRpcKey, resolved);
          return resolved;
        })
        .catch(() => null)
        .finally(() => {
          if (cache.inFlight.get(bucketRpcKey) === pending) cache.inFlight.delete(bucketRpcKey);
        });
      cache.inFlight.set(bucketRpcKey, pending);
    }
    void pending.then((resolved) => {
      if (!alive || seq !== bucketRpcSeqRef.current) return;
      setRpcBucketState({ key: bucketRpcKey, resolved: resolved ?? undefined });
    });
    return () => {
      alive = false;
    };
  }, [bridge, bucketRpcKey, effectiveModel, effectiveTargetId]);

  const resolvedRpcBuckets = hasCachedRpcBuckets
    ? cachedRpcBuckets
    : rpcBucketState.key === bucketRpcKey
      ? rpcBucketState.resolved
      : undefined;
  const effectiveQuotaBuckets = syncQuotaBuckets.needsRpc
    ? resolvedRpcBuckets?.buckets
    : syncQuotaBuckets.buckets;
  const effectiveQuotaScopeBucket =
    effectiveSupplyMode === "gateway"
      ? undefined
      : (syncQuotaBuckets.needsRpc ? resolvedRpcBuckets?.scopeBucket : undefined) ??
        (savedModelMatches ? selected?.quotaScopeBucket : undefined);
  const accountPoolView = useMemo(
    () =>
      matchedHarness
        ? buildAccountPoolView(matchedHarness.targetId, accounts, poolNowMs, effectiveQuotaBuckets)
        : null,
    [accounts, effectiveQuotaBuckets, matchedHarness, poolNowMs],
  );
  const inheritedContext = useMemo(
    () =>
      resolveInheritedContextWindow({
        effectiveModel,
        supplyMode: draft.supplyMode,
        gateway: selectedGateway,
        supportedProtocols: effectiveCapability?.supportedModelProtocols,
        candidates: modelEffort.candidates,
        discovered: modelEffort.discovered,
      }),
    [
      draft.supplyMode,
      effectiveCapability?.supportedModelProtocols,
      effectiveModel,
      modelEffort.candidates,
      modelEffort.discovered,
      selectedGateway,
    ],
  );
  const contextWindowState = useMemo(
    () =>
      resolveContextWindowFieldState({
        value: draft.contextWindowTokens,
        capabilities: effectiveCapability,
        inheritedTokens: inheritedContext?.tokens,
      }),
    [draft.contextWindowTokens, effectiveCapability, inheritedContext?.tokens],
  );
  const [basicSubmitted, setBasicSubmitted] = useState(false);
  useEffect(() => {
    setBasicSubmitted(false);
  }, [creating, selected?.ref.identity]);

  const supplyDiag = useMemo(
    () =>
      useSupplyPoolUi || draft.supply
        ? null
        : draft.supplyMode === "account" && (!accountsLoaded || Boolean(accountsLoadError))
          ? null
          : evaluateIdentitySupplyDiagnostics(
              draft,
              harnesses,
              adaptersByTarget,
              gatewaysById,
              accountsById,
              accounts,
              harnessCapabilities,
            ),
    [accounts, accountsById, accountsLoadError, accountsLoaded, adaptersByTarget, draft, gatewaysById, harnessCapabilities, harnesses, useSupplyPoolUi],
  );

  const showSubmitErrors = creating ? createSubmitted : basicSubmitted;
  const requiresHarnessOnSave = creating || !pendingSetup || draft.supplyMode !== "native";
  const harnessFieldError =
    showSubmitErrors && requiresHarnessOnSave && !draft.harness.trim()
      ? tr("shared.launch.errPickBase", "请选择父级基类引擎。")
      : undefined;
  const accountFieldError =
    !useSupplyPoolUi && !draft.supply && showSubmitErrors && draft.supplyMode === "account" && !draft.accountPool && !draft.accountId.trim()
      ? tr("shared.qderive.errAccount", "请选择官方账号。")
      : undefined;
  const gatewayFieldError =
    !useSupplyPoolUi && !draft.supply && showSubmitErrors && draft.supplyMode === "gateway" && !draft.gateway.trim()
      ? tr("shared.qderive.errGateway", "请选择模型网关。")
      : undefined;

  const supplyBlocked = supplyDiag?.tone === "error" || Boolean(useSupplyPoolUi && supplyThresholdError);
  const canCreateClick = !avatarUploading && !saving;
  const validateBasicFields = (): boolean => {
    if (isInvalidAvatarUri(draft.avatar)) {
      toast.push({ tone: "error", text: tr("shared.identity.avatarInvalid", "头像地址格式无效。") });
      focusFormField(`${idPrefix}-avatar`);
      return false;
    }
    if (requiresHarnessOnSave && !draft.harness.trim()) {
      toast.push({ tone: "error", text: tr("shared.launch.errPickBase", "请选择父级基类引擎。") });
      focusFormField(`${idPrefix}-harness`);
      return false;
    }
    if (!useSupplyPoolUi && !draft.supply && draft.supplyMode === "account" && !draft.accountPool && !draft.accountId.trim()) {
      toast.push({ tone: "error", text: tr("shared.qderive.errAccount", "请选择官方账号。") });
      focusFormField(`${idPrefix}-account`);
      return false;
    }
    if (!useSupplyPoolUi && !draft.supply && draft.supplyMode === "gateway" && !draft.gateway.trim()) {
      toast.push({ tone: "error", text: tr("shared.qderive.errGateway", "请选择模型网关。") });
      focusFormField(`${idPrefix}-gateway`);
      return false;
    }
    if (useSupplyPoolUi && supplyThresholdError) {
      toast.push({ tone: "error", text: supplyThresholdError });
      return false;
    }
    if (supplyDiag?.tone === "error") {
      toast.push({
        tone: "error",
        text: supplyDiag.text || supplyDiag.title || tr("shared.identity.supplyBlocked", "当前供给配置不兼容，请调整后再保存。"),
      });
      return false;
    }
    if (contextWindowState.invalid) {
      toast.push({
        tone: "error",
        text: tr("shared.identity.contextWindowInvalid", "请输入 1,024 至 100,000,000（1K–100M）之间的整数 token 数（如 200000 或 1M），或留空继承默认。"),
      });
      focusFormField(`${idPrefix}-context-window`);
      return false;
    }
    return true;
  };
  const handleCreateSubmit = () => {
    if (!canCreateClick) return;
    setCreateSubmitted(true);
    const idCheck = validateHikooIdInput(draft.id, {
      required: true,
      existingIds: existingIdentityIds,
    });
    if (!idCheck.valid) {
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField(`${idPrefix}-id`);
      return;
    }
    if (!validateBasicFields()) return;
    onCreateSave();
  };
  const userTagsDirty =
    userTagsDirtyProp !== undefined
      ? userTagsDirtyProp
      : !creating && selected
        ? isIdentityUserTagsDirty(draft, selected)
        : false;
  const createDirty = Boolean(
    draft.id.trim() ||
    draft.name.trim() ||
    draft.systemPrompt.trim() ||
    draft.tools.length > 0 ||
    draft.draftUserTags.length > 0,
  );
  const pageDirty = basicDirty || toolsPromptDirty || userTagsDirty;
  const effectiveDirty = creating ? createDirty : pageDirty;
  const pageDraftState = usePageDraftState(draft, {
    entityKey: creating ? `create:${createSessionKey}` : (selected?.ref.identity ?? null),
    isEqual: () => !effectiveDirty,
  });

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (!creating && !pageDraftState.dirty) return [];
    const issues: PageSaveValidationIssue[] = [];
    const basicTabId = creating ? undefined : "basic";
    if (creating) {
      const idCheck = validateHikooIdInput(draft.id, {
        required: true,
        existingIds: existingIdentityIds,
      });
      if (!idCheck.valid) {
        issues.push({
          fieldId: `${idPrefix}-id`,
          label: tr("shared.identity.fieldId", "身份标识"),
          message: idCheck.message,
        });
      }
    }
    if (isInvalidAvatarUri(draft.avatar)) {
      issues.push({
        fieldId: `${idPrefix}-avatar`,
        label: tr("shared.identity.fieldAvatar", "头像"),
        message: tr("shared.identity.avatarInvalid", "头像地址格式无效。"),
        tabId: basicTabId,
      });
    }
    if (requiresHarnessOnSave && !draft.harness.trim()) {
      issues.push({
        fieldId: `${idPrefix}-harness`,
        label: tr("shared.identity.fieldParentBase", "父级基类引擎"),
        message: tr("shared.launch.errPickBase", "请选择父级基类引擎。"),
        tabId: basicTabId,
      });
    }
    if (!useSupplyPoolUi && !draft.supply && draft.supplyMode === "account" && !draft.accountPool && !draft.accountId.trim()) {
      issues.push({
        fieldId: `${idPrefix}-account`,
        label: tr("shared.identity.fieldAccount", "官方账号"),
        message: tr("shared.qderive.errAccount", "请选择官方账号。"),
        tabId: basicTabId,
      });
    }
    if (!useSupplyPoolUi && !draft.supply && draft.supplyMode === "gateway" && !draft.gateway.trim()) {
      issues.push({
        fieldId: `${idPrefix}-gateway`,
        label: tr("shared.identity.fieldGateway", "模型网关"),
        message: tr("shared.qderive.errGateway", "请选择模型网关。"),
        tabId: basicTabId,
      });
    }
    if (useSupplyPoolUi && supplyThresholdError) {
      issues.push({
        fieldId: `${idPrefix}-id-soft`,
        label: tr("shared.supplyPool.thresholdsTitle", "池默认软硬双阈值（%）"),
        message: supplyThresholdError,
        tabId: basicTabId,
      });
    } else if (supplyBlocked) {
      issues.push({
        fieldId:
          draft.supplyMode === "gateway"
            ? `${idPrefix}-gateway`
            : draft.supplyMode === "account"
              ? draft.accountPool
                ? `${idPrefix}-account-mode-pool`
                : `${idPrefix}-account`
              : `${idPrefix}-harness`,
        label: tr("shared.identity.fieldSupply", "模型供给"),
        message:
          supplyDiag?.text ||
          supplyDiag?.title ||
          tr("shared.identity.supplyBlocked", "当前供给配置不兼容，请调整后再保存。"),
        tabId: basicTabId,
      });
    }
    if (contextWindowState.invalid) {
      issues.push({
        fieldId: `${idPrefix}-context-window`,
        label: tr("shared.identity.fieldContextWindow", "上下文窗口"),
        message: tr("shared.identity.contextWindowInvalid", "请输入 1,024 至 100,000,000（1K–100M）之间的整数 token 数（如 200000 或 1M），或留空继承默认。"),
        tabId: basicTabId,
      });
    }
    return issues;
  }, [
    contextWindowState.invalid,
    creating,
    draft.accountId,
    draft.accountPool,
    draft.avatar,
    draft.gateway,
    draft.harness,
    draft.id,
    draft.supplyMode,
    existingIdentityIds,
    idPrefix,
    locale,
    pageDraftState.dirty,
    requiresHarnessOnSave,
    supplyBlocked,
    supplyDiag?.text,
    supplyDiag?.title,
    supplyThresholdError,
    useSupplyPoolUi,
  ]);
  const basicIssueCount = creating ? 0 : validationIssues.filter((issue) => issue.tabId === "basic").length;

  const handlePageSave = (): Promise<IdentityWorkbenchItem | null> | null => {
    if (avatarUploading || saving) return null;
    setBasicSubmitted(true);
    if (!validateBasicFields()) {
      setSubTab("basic");
      return null;
    }
    return onSaveAll?.() ?? null;
  };

  const handleConfirmSaveBeforeCopy = async () => {
    const pending = handlePageSave();
    if (!pending) {
      setConfirmSaveBeforeCopy(false);
      return;
    }
    const saved = await pending;
    setConfirmSaveBeforeCopy(false);
    if (saved) onCopy(saved);
  };

  const handlePageReset = () => {
    onResetAll?.();
  };

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    const out: PageSaveBarDirtySection[] = [];
    if (basicDirty) {
      out.push({
        id: "basic",
        label: tr("shared.identity.secBasicTitle", "身份与覆写配置"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (userTagsDirty) {
      out.push({
        id: "tags",
        label: tr("shared.identity.secTagsTitle", "我的标签"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (toolsPromptDirty) {
      out.push({
        id: "toolsPrompt",
        label: tr("shared.identity.tabToolsPrompt", "工具组合与提示词"),
        onJump: () => setSubTab("toolsPrompt"),
      });
    }
    return out;
  }, [basicDirty, toolsPromptDirty, userTagsDirty]);

  const overrides = useMemo(
    () => (selected && !creating ? describeIdentityOverrides(selected, accountsById, gatewaysById) : []),
    [accountsById, creating, gatewaysById, locale, selected],
  );
  const secondaryOverrides = useMemo(
    () => overrides.filter((chip) => chip.key === "tools" || chip.key === "prompt"),
    [overrides],
  );

  const targetAccounts = useMemo(
    () => (accountPoolView ? accountPoolView.orderedAccounts : matchedHarness ? accounts.filter((acc) => acc.targetId === matchedHarness.targetId) : []),
    [accountPoolView, accounts, matchedHarness],
  );
  const selectedAccount = !draft.accountPool && draft.accountId.trim() ? accountsById.get(draft.accountId.trim()) : undefined;
  const isAccountPoolMode = draft.supplyMode === "account" && draft.accountPool;
  const baseQuota = resolveHarnessQuotaForIdentity(
    harnessQuotasById,
    draft.harness,
    effectiveModel,
    matchedHarness?.quota ?? null,
    poolNowMs,
    effectiveQuotaScopeBucket,
  );
  const effectiveQuotaScope: { scope: QuotaScopeKind; id: string } | null =
    activeSupplyEntry && matchedHarness
      ? activeSupplyEntry.kind === "gateway"
        ? { scope: "gateway", id: activeSupplyEntry.gatewayId }
        : isNativeSupplyEntry(activeSupplyEntry, matchedHarness.targetId)
          ? draft.harness
            ? { scope: "harness", id: draft.harness }
            : null
          : { scope: "account", id: activeSupplyEntry.accountId }
      : useSupplyPoolUi && !isLegacyDirectSupply && effectiveSupplyConfig.mode === "locked-whitelist"
        ? null
        : draft.supplyMode === "gateway"
          ? draft.gateway.trim()
            ? { scope: "gateway", id: draft.gateway.trim() }
            : null
          : draft.supplyMode === "account"
            ? isAccountPoolMode
              ? accountPoolView?.activeAccount
                ? { scope: "account", id: accountPoolView.activeAccount.id }
                : null
              : draft.accountId.trim()
                ? { scope: "account", id: draft.accountId.trim() }
                : null
            : draft.harness
              ? { scope: "harness", id: draft.harness }
              : null;
  const activeQuotaAccount =
    effectiveQuotaScope?.scope === "account"
      ? (accountsById.get(effectiveQuotaScope.id) ?? (isAccountPoolMode ? accountPoolView?.activeAccount : selectedAccount))
      : undefined;
  const effectiveQuota: UnifiedQuotaSnapshot | null =
    effectiveQuotaScope?.scope === "gateway"
      ? (gatewayQuotasById?.get(effectiveQuotaScope.id) ?? null)
      : effectiveQuotaScope?.scope === "account"
        ? (activeQuotaAccount?.quota ?? null)
        : effectiveQuotaScope?.scope === "harness"
          ? baseQuota
          : null;
  const canQueryEffectiveQuota = Boolean(
    effectiveQuotaScope &&
      onRefreshQuotaScope &&
      effectiveQuota?.state !== "unsupported" &&
      (effectiveQuotaScope.scope === "gateway" || matchedAdapter?.supportsOfflineQuota === true),
  );

  const focusGatewaySelector = useCallback(() => {
    setSubTab("basic");
    if (draft.supplyMode !== "gateway") {
      onDraftChange((prev) => ({ ...prev, supplyMode: "gateway" }));
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      (document.documentElement.getAttribute("data-sp-reduced-motion") === "true" ||
        Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches));
    setGatewayFocusPulse(true);
    window.setTimeout(() => {
      supplyBoxRef.current?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
      const el = document.getElementById(`${idPrefix}-gateway`);
      if (el instanceof HTMLElement) el.focus();
    }, 60);
    window.setTimeout(() => setGatewayFocusPulse(false), 1400);
  }, [draft.supplyMode, idPrefix, onDraftChange]);

  const harnessOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    const opts = harnesses.map((h) => ({ value: h.id, label: h.name }));
    if (draft.harness && !opts.some((opt) => opt.value === draft.harness)) {
      opts.push({
        value: draft.harness,
        label: tr("shared.identity.missingHarnessOpt", "未登记引擎"),
      });
    }
    return opts;
  }, [draft.harness, harnesses, locale]);

  const accountOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    const opts = targetAccounts.map((acc) => {
      const stateMeta = harnessAccountStateMeta(acc.lastAuthState, Boolean(acc.pendingFlow));
      if (acc.isNative === true) {
        return {
          value: acc.id,
          label: `${formatHarnessAccountDisplayLabel(acc)} · ${nativeHarnessAccountSubtitle(acc)} · ${stateMeta.label}`,
        };
      }
      return {
        value: acc.id,
        label: `${acc.label} · ${acc.accountLabel || stateMeta.label}`,
      };
    });
    const currentId = draft.accountId.trim();
    if (currentId && !opts.some((o) => o.value === currentId)) {
      opts.push({
        value: currentId,
        label: accountsLoadError
          ? tr("shared.identity.accountsLoadFailedOpt", "账号加载失败（保留原绑定）")
          : !accountsLoaded
            ? tr("shared.identity.accountsLoadingOpt", "正在加载账号…")
            : isNativeHarnessAccountId(currentId)
              ? nativeHarnessAccountSlotLabel()
              : tr("shared.identity.missingAccountOpt", "已删除账号"),
      });
    }
    return opts;
  }, [accountsLoadError, accountsLoaded, draft.accountId, locale, targetAccounts]);

  const gatewayOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    const supported = effectiveCapability?.supportedModelProtocols;
    const compatible = supported
      ? gateways.filter((gw) => isGatewayCompatibleWithProtocols(gw, supported))
      : gateways;
    return buildGroupedGatewayOptions(compatible, {
      supportedProtocols: supported,
      currentGatewayId: draft.gateway,
    });
  }, [draft.gateway, effectiveCapability?.supportedModelProtocols, gateways, locale]);

  const accountModeOptions = useMemo<readonly PaperSegmentedOption<OfficialAccountMode>[]>(() => {
    void locale;
    return [
      { value: "pool", label: tr("shared.identity.accountModePool", "跟随引擎账号顺序池") },
      { value: "fixed", label: tr("shared.identity.accountModeFixed", "指定固定官方账号") },
    ];
  }, [locale]);

  const supportsGateway =
    !probeStatus.probeFailed &&
    (effectiveCapability?.supportedModelProtocols === undefined ||
      effectiveCapability.supportedModelProtocols.length > 0);
  const supplyDisabledReasons = useMemo(() => {
    void locale;
    return resolveDerivedSupplyDisabledReasons({
      harness: matchedHarness,
      probeStatus,
      supportsAccounts,
      supportsGateway,
    });
  }, [locale, matchedHarness, probeStatus, supportsAccounts, supportsGateway]);
  const supplyOptions = useMemo(() => {
    void locale;
    return buildDerivedSupplyOptions({
      matchedHarness,
      draftSupplyMode: draft.supplyMode,
      supportsAccounts,
      supportsGateway,
      reasons: supplyDisabledReasons,
    });
  }, [draft.supplyMode, locale, matchedHarness, supplyDisabledReasons, supportsAccounts, supportsGateway]);
  const accountDisabledReason = supplyDisabledReasons.accountDisabledReason;
  const gatewayDisabledReason = supplyDisabledReasons.gatewayDisabledReason;
  const supplyDisabledHelp = [
    matchedHarness && !supportsAccounts ? accountDisabledReason : undefined,
    matchedHarness && !supportsGateway ? gatewayDisabledReason : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const accountSharedHint = tr(
    "shared.identity.accountSharedHint",
    "官方账号归属父级引擎，同引擎下所有身份及本机入口共用。",
  );

  const allToolTags = useMemo(() => {
    const set = new Set<string>();
    for (const tool of tools) {
      for (const tag of tool.userTags ?? []) {
        const clean = tag.trim();
        if (clean) set.add(clean);
      }
    }
    return [...set].sort();
  }, [tools]);

  const toggleTool = useCallback(
    (kind: IdentityToolSelection["kind"], id: string) => {
      onDraftChange((prev) => {
        const exists = prev.tools.some((t) => t.kind === kind && t.id === id);
        return {
          ...prev,
          tools: exists ? prev.tools.filter((t) => !(t.kind === kind && t.id === id)) : [...prev.tools, { kind, id }],
        };
      });
    },
    [onDraftChange],
  );

  const handleClearAllTools = useCallback(() => {
    onDraftChange((prev) => (prev.tools.length === 0 ? prev : { ...prev, tools: [] }));
  }, [onDraftChange]);

  const handleReplaceToolVariant = useCallback(
    (index: number, nextId: string) => {
      onDraftChange((prev) => ({
        ...prev,
        tools: replaceMountedToolVariant(prev.tools, index, nextId),
      }));
    },
    [onDraftChange],
  );

  const handleHarnessChange = (nextHarnessId: string) => {
    const prevTargetId = matchedHarness?.targetId;
    const nextTargetId = harnesses.find((h) => h.id === nextHarnessId)?.targetId;
    onDraftChange((prev) => {
      const next = computeHarnessChangeDraft({
        prev,
        nextHarnessId,
        harnesses,
        accountsById,
        gatewaysById,
        harnessCapabilities,
        adapterCapabilities,
        adaptersByTarget,
        clampEffort: clampDraftEffortForModel,
      });
      if (prev.supply && prevTargetId && nextTargetId && prevTargetId !== nextTargetId) {
        return { ...next, supply: { mode: "follow-base" } };
      }
      return next;
    });
  };

  const displayName = creating
    ? draft.name.trim() || tr("shared.identity.newDerivedTitle", "新建派生身份")
    : resolveReadableName(selected?.name, tr("shared.identity.unnamed", "未命名身份"));
  const harnessTitle = matchedHarness
    ? matchedHarness.name
    : tr("shared.identity.pendingBase", "待选基类");
  const detailRouteSummary = activeSupplyEntry && matchedHarness
    ? activeSupplyEntry.kind === "gateway"
      ? gatewaysById.get(activeSupplyEntry.gatewayId)?.name?.trim() || tr("shared.identity.supplyGatewayShort", "网关")
      : !isNativeSupplyEntry(activeSupplyEntry, matchedHarness.targetId)
        ? describeSupplyEntry(activeSupplyEntry, { targetId: matchedHarness.targetId, accountsById, gatewaysById }).title
        : ""
    : draft.supplyMode === "gateway"
      ? selectedGateway?.name?.trim() || tr("shared.identity.supplyGatewayShort", "网关")
      : draft.supplyMode === "account"
        ? isAccountPoolMode
          ? tr("shared.identity.supplyAccountPoolShort", "官方账号池")
          : selectedAccount
            ? formatHarnessAccountDisplayLabel(selectedAccount)
            : draft.accountId.trim() && isNativeHarnessAccountId(draft.accountId.trim())
              ? nativeHarnessAccountSlotLabel()
              : tr("shared.identity.supplyAccountShort", "官方账号")
        : "";
  const detailModelSummary = activeLockedModelId || draft.model.trim() || inheritedBaseModel || "";
  const detailSubtitle = [harnessTitle, detailRouteSummary, detailModelSummary]
    .filter(Boolean)
    .join(" · ");
  const supplyProviderOverride = useMemo(() => {
    void locale;
    if (!activeSupplyEntry || !matchedHarness) return null;
    if (activeSupplyEntry.kind === "gateway") {
      const gwName = gatewaysById.get(activeSupplyEntry.gatewayId)?.name?.trim() || activeSupplyEntry.gatewayId;
      return {
        value: tr("shared.identity.specs.providerGateway", "网关 · {name}", { name: gwName }),
      };
    }
    if (activeSupplyEntry.kind === "account" && !isNativeSupplyEntry(activeSupplyEntry, matchedHarness.targetId)) {
      const meta = describeSupplyEntry(activeSupplyEntry, {
        targetId: matchedHarness.targetId,
        accountsById,
        gatewaysById,
      });
      return {
        value: tr("shared.identity.specs.providerAccount", "官方账号 · {name}", { name: meta.title }),
      };
    }
    return null;
  }, [
    accountsById,
    activeSupplyEntry,
    gatewaysById,
    locale,
    matchedHarness,
  ]);
  const coreSpecs = useMemo(() => {
    void locale;
    return resolveDerivedCoreSpecs({
      draft,
      engineName: matchedAdapter?.displayName ?? harnessTitle,
      gateway: selectedGateway,
      account: selectedAccount,
      poolActiveAccount: isAccountPoolMode ? accountPoolView?.activeAccount : null,
      poolExhausted: isAccountPoolMode
        ? accountPoolView?.statusKind === "exhausted" || accountPoolView?.statusKind === "rate-limited"
        : false,
      poolUnavailable: isAccountPoolMode
        ? accountPoolView?.statusKind === "auth-required" || accountPoolView?.statusKind === "all-disabled"
        : false,
      candidates: modelEffort.candidates,
      discovered: modelEffort.discovered,
      capabilities: effectiveCapability,
      harnessDefaultModel: inheritedBaseModel,
      harnessDefaultEffort: inheritedBaseEffort,
      supplyProviderOverride,
      lockedModelId: activeLockedModelId,
    });
  }, [
    accountPoolView,
    activeLockedModelId,
    draft,
    effectiveCapability,
    harnessTitle,
    isAccountPoolMode,
    locale,
    matchedAdapter?.displayName,
    modelEffort.candidates,
    modelEffort.discovered,
    selectedAccount,
    selectedGateway,
    supplyProviderOverride,
  ]);
  const projectedEffectiveQuota = useMemo(
    () => (effectiveQuota ? projectQuotaForModel(effectiveQuota, effectiveQuotaBuckets) : null),
    [effectiveQuota, effectiveQuotaBuckets],
  );
  const effectiveQuotaVisible = hasVisibleQuota(projectedEffectiveQuota, poolNowMs);
  const quotaOverviewNode = useMemo(() => {
    void locale;
    if (useSupplyPoolUi && resolvedSupplyCandidate && !isLegacyDirectSupply) {
      const liveSnap =
        resolvedSupplyCandidate.activeRoute?.snapshot ??
        resolvedSupplyCandidate.snapshot ??
        null;
      if (liveSnap && hasVisibleQuota(liveSnap, poolNowMs)) {
        return (
          <QuotaMetricGrid
            variant="overview"
            title={tr("shared.quota.slotTitle", "剩余额度")}
            snapshot={quotaToDisplaySnapshot(liveSnap, poolNowMs)}
            omitBucketPrefix
            showSourceBadge
            sourceKind={
              resolvedSupplyCandidate.entry.kind === "gateway"
                ? "gateway"
                : resolvedSupplyCandidate.isNative
                  ? "harness"
                  : "account"
            }
            canRefresh={false}
          />
        );
      }
    }
    if (isAccountPoolMode && matchedHarness) {
      if (!accountsLoaded) {
        return (
          <QuotaMetricGrid
            variant="overview"
            title={tr("shared.identity.accountPoolQuotaEmptyTitle", "账号顺序池额度")}
            snapshot={{
              state: "unknown",
              statusLabel: tr("shared.quota.loadingShort", "额度载入中…"),
              message: tr("shared.quota.loadingHint", "正在载入额度与账号信息…"),
            }}
            showSourceBadge
            sourceKind="pool"
            canRefresh={false}
            refreshing
            refreshDisabled
            onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
          />
        );
      }
      const poolActive = accountPoolView?.activeAccount ?? null;
      const poolRefreshing = busyKey === `quota:pool:${matchedHarness.targetId}`;
      const canRefreshPool = Boolean(onRefreshAccountPool && accountPoolView && accountPoolView.orderedAccounts.length > 0);
      if (poolActive) {
        const displaySnap = accountQuotaToDisplaySnapshot(
          poolActive,
          poolActive.poolTier,
          poolNowMs,
          effectiveQuotaBuckets,
        );
        const snapVisible = hasVisibleQuota(
          poolActive.quota ? projectQuotaForModel(poolActive.quota, effectiveQuotaBuckets) : null,
          poolNowMs,
        );
        return (
          <QuotaMetricGrid
            variant="overview"
            title={tr("shared.identity.accountPoolQuotaTitle", "顺序池当前 · #{rank} {name}", {
              rank: poolActive.rank || 1,
              name: formatHarnessAccountDisplayLabel(poolActive),
            })}
            snapshot={snapVisible ? displaySnap : null}
            fullSnapshot={poolActive.quota ? quotaToDisplaySnapshot(poolActive.quota, poolNowMs) : null}
            omitBucketPrefix
            unsupportedReason={snapVisible ? undefined : "not-queried"}
            showSourceBadge
            sourceKind="pool"
            canRefresh={canRefreshPool}
            refreshing={poolRefreshing}
            onRefresh={canRefreshPool ? () => onRefreshAccountPool!(matchedHarness.targetId) : undefined}
            onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
          />
        );
      }
      if (accountPoolView && accountPoolView.statusKind === "auth-required") {
        // Only managed candidates can be repaired from here; native slot auth errors are handled in the local CLI.
        const hasAuthError = accountPoolView.decision.candidates.some(
          (c) => c.enabled && c.reason === "auth" && accountsById.get(c.accountId)?.isNative !== true,
        );
        const hasNativeAuthError = accountPoolView.decision.candidates.some(
          (c) => c.enabled && c.reason === "auth" && accountsById.get(c.accountId)?.isNative === true,
        );
        return (
          <QuotaMetricGrid
            variant="overview"
            title={tr("shared.identity.accountPoolAuthRequiredTitle", "账号顺序池需先登录")}
            snapshot={{
              state: "unknown",
              ...(hasAuthError ? { errorKind: "auth" as const } : {}),
              statusLabel: tr("shared.identity.accountPoolUnavailableBadge", "顺序池暂无可用账号"),
              message: hasAuthError
                ? tr(
                    "shared.identity.accountPoolAuthRequiredHint",
                    "当前已启用的账号均未登录或凭据异常，请先前往基类「账号池与额度」完成登录。",
                  )
                : hasNativeAuthError
                  ? tr(
                      "shared.identity.accountPoolNativeAuthRequiredHint",
                      "本机原生登录态未登录或凭据异常，请直接在本机 CLI 中重新登录后刷新状态。",
                    )
                  : tr(
                      "shared.identity.accountPoolAuthRequiredHint",
                      "当前已启用的账号均未登录或凭据异常，请先前往基类「账号池与额度」完成登录。",
                    ),
            }}
            showSourceBadge
            sourceKind="pool"
            canRefresh={false}
            {...(hasAuthError ? { onRepairAuth: () => onJumpBase(matchedHarness.id, "accounts") } : {})}
            onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
          />
        );
      }
      if (accountPoolView && accountPoolView.statusKind === "all-disabled") {
        return (
          <QuotaMetricGrid
            variant="overview"
            title={tr("shared.identity.accountPoolQuotaEmptyTitle", "账号顺序池额度")}
            snapshot={{
              state: "unknown",
              statusLabel: tr("shared.quota.inline.poolNoneEnabled", "未启用成员"),
              message: tr(
                "shared.identity.accountPoolAllDisabledHint",
                "当前顺序池中所有账号均已停用，请启用至少一个账号以恢复调度。",
              ),
            }}
            showSourceBadge
            sourceKind="pool"
            canRefresh={false}
            onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
          />
        );
      }
      if (accountPoolView && (accountPoolView.statusKind === "rate-limited" || accountPoolView.statusKind === "exhausted")) {
        const isRateLimited = accountPoolView.statusKind === "rate-limited";
        const poolHint = isRateLimited
          ? tr(
              "shared.identity.accountPoolRateLimitedHint",
              "当前顺序池所有已启用账号均处于限流冷却中，冷却结束后将自动恢复调度。",
            )
          : tr(
              "shared.identity.accountPoolExhaustedHint",
              "当前顺序池所有已启用账号均已耗尽或冷却中，待相关窗口重置后将自动恢复调度。",
            );
        const primaryFallbackItem = accountPoolView.inlineItems.find(
          (item) => item.enabled && item.snapshot && hasRenderableQuotaMetrics(item.snapshot, poolNowMs),
        );
        const fallbackSnap = primaryFallbackItem?.snapshot ?? null;
        const hasWindowMetrics = Boolean(fallbackSnap?.windows?.length);
        const title = primaryFallbackItem
          ? isRateLimited
            ? tr("shared.identity.accountPoolRateLimitedItemTitle", "顺序池冷却中 · #{rank} {name}", {
                rank: primaryFallbackItem.rank || 1,
                name: primaryFallbackItem.label,
              })
            : tr("shared.identity.accountPoolExhaustedItemTitle", "顺序池已耗尽 · #{rank} {name}", {
                rank: primaryFallbackItem.rank || 1,
                name: primaryFallbackItem.label,
              })
          : tr("shared.identity.accountPoolQuotaEmptyTitle", "账号顺序池额度");
        const snapshot = fallbackSnap
          ? {
              ...fallbackSnap,
              state: (isRateLimited ? "rate_limited" : "exhausted") as "rate_limited" | "exhausted",
              ...(!hasWindowMetrics && accountPoolView.decision.earliestResetAt
                ? { resetsAt: accountPoolView.decision.earliestResetAt }
                : {}),
              message: poolHint,
            }
          : {
              state: (isRateLimited ? "rate_limited" : "exhausted") as "rate_limited" | "exhausted",
              resetsAt: accountPoolView.decision.earliestResetAt,
              message: poolHint,
            };
        return (
          <QuotaMetricGrid
            variant="overview"
            title={title}
            snapshot={snapshot}
            showSourceBadge
            sourceKind="pool"
            canRefresh={canRefreshPool}
            refreshing={poolRefreshing}
            onRefresh={canRefreshPool ? () => onRefreshAccountPool!(matchedHarness.targetId) : undefined}
            onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
          />
        );
      }
      return (
        <QuotaMetricGrid
          variant="overview"
          title={tr("shared.identity.accountPoolQuotaEmptyTitle", "账号顺序池额度")}
          snapshot={null}
          unsupportedReason="not-queried"
          showSourceBadge
          sourceKind="pool"
          canRefresh={false}
          onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
        />
      );
    }

    if (!effectiveQuotaScope || (!effectiveQuotaVisible && !canQueryEffectiveQuota)) return null;
    const scopePending =
      effectiveQuotaScope.scope === "account"
        ? !accountsLoaded
        : !quotasLoaded || (effectiveQuotaScope.scope === "harness" && !harnessesLoaded);
    if (scopePending && !effectiveQuotaVisible) {
      return (
        <QuotaMetricGrid
          variant="overview"
          title={tr("shared.quota.slotTitle", "剩余额度")}
          snapshot={{
            state: "unknown",
            statusLabel: tr("shared.quota.loadingShort", "额度载入中…"),
            message: tr("shared.quota.loadingHint", "正在载入额度与账号信息…"),
          }}
          showSourceBadge
          sourceKind={
            effectiveQuotaScope.scope === "account" && activeQuotaAccount?.isNative === true
              ? "harness"
              : effectiveQuotaScope.scope
          }
          canRefresh={Boolean(onRefreshQuotaScope && canQueryEffectiveQuota)}
          refreshing
          refreshDisabled
          refreshDisabledReason={tr("shared.quota.loadingHint", "正在载入额度与账号信息…")}
          onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
        />
      );
    }
    const refreshing = busyKey === `quota:${effectiveQuotaScope.scope}:${effectiveQuotaScope.id}`;
    const displaySnap =
      effectiveQuotaScope.scope === "account" && activeQuotaAccount
        ? accountQuotaToDisplaySnapshot(activeQuotaAccount, undefined, poolNowMs, effectiveQuotaBuckets)
        : quotaToDisplaySnapshot(effectiveQuota, poolNowMs, effectiveQuotaBuckets);
    const fullDisplaySnap =
      effectiveQuotaScope.scope === "account" && activeQuotaAccount
        ? activeQuotaAccount.quota
          ? quotaToDisplaySnapshot(activeQuotaAccount.quota, poolNowMs)
          : null
        : effectiveQuota
          ? quotaToDisplaySnapshot(effectiveQuota, poolNowMs)
          : null;
    return (
      <QuotaMetricGrid
        variant="overview"
        title={tr("shared.quota.slotTitle", "剩余额度")}
        snapshot={effectiveQuotaVisible ? displaySnap : null}
        fullSnapshot={fullDisplaySnap}
        omitBucketPrefix
        unsupportedReason={effectiveQuotaVisible ? undefined : "not-queried"}
        showSourceBadge
        sourceKind={
          effectiveQuotaScope.scope === "account" && activeQuotaAccount?.isNative === true
            ? "harness"
            : effectiveQuotaScope.scope
        }
        canRefresh={Boolean(onRefreshQuotaScope && canQueryEffectiveQuota)}
        refreshing={refreshing}
        onRefresh={
          onRefreshQuotaScope
            ? () => onRefreshQuotaScope(effectiveQuotaScope.scope, effectiveQuotaScope.id)
            : undefined
        }
        onSwitchGateway={gateways.length > 0 ? focusGatewaySelector : undefined}
      />
    );
  }, [
    accountPoolView,
    accountsLoaded,
    activeQuotaAccount,
    busyKey,
    canQueryEffectiveQuota,
    effectiveQuota,
    effectiveQuotaBuckets,
    effectiveQuotaScope,
    effectiveQuotaVisible,
    focusGatewaySelector,
    gateways.length,
    harnessesLoaded,
    isAccountPoolMode,
    locale,
    matchedHarness,
    onJumpBase,
    onRefreshAccountPool,
    onRefreshQuotaScope,
    poolNowMs,
    quotasLoaded,
    resolvedSupplyCandidate,
    selectedAccount,
    useSupplyPoolUi,
  ]);
  const identityId = selected?.ref.identity ?? draft.id;
  const effectiveSubTab: DerivedSubTab = subTab === "issues" && diagnosticIssues.length === 0 ? "basic" : subTab;
  const launchMeta = resolveDerivedLaunchMeta({
    effectiveTargetId,
    supportsTui,
    supportsDesktop,
    supportsDesktopDir,
    savedLaunchMode,
    probeFailed: probeStatus.probeFailed,
    entranceDirty,
  });
  const {
    desktopAllowedForRoute,
    directDesktopOnly,
    canLaunchAny,
    desktopBoundaryReason,
    launchBlockHint,
    launchDisabledTitle,
    entranceDirtyHint,
  } = launchMeta;

  const basicAdvSummary: AdvancedSummaryItem[] = [];
  if (draft.avatar.trim()) {
    basicAdvSummary.push({ key: "avatar", label: tr("shared.identity.advAvatar", "专属头像") });
  }
  if (draft.contextWindowTokens.trim()) {
    basicAdvSummary.push({
      key: "ctx",
      label: tr("shared.identity.advCtx", "窗口 {value}", { value: draft.contextWindowTokens.trim() }),
    });
  }
  if (draft.draftUserTags.length > 0) {
    basicAdvSummary.push({
      key: "tags",
      label: tr("shared.identity.advTags", "{count} 标签", { count: draft.draftUserTags.length }),
    });
  }
  const basicAdvHasError = validationIssues.some(
    (issue) =>
      issue.fieldId === `${idPrefix}-avatar` || issue.fieldId === `${idPrefix}-context-window`,
  );

  const createToolsSummary: AdvancedSummaryItem[] = [];
  if (draft.tools.length > 0) {
    createToolsSummary.push({
      key: "tools",
      label: tr("shared.identity.advToolsCount", "{count} 工具", { count: draft.tools.length }),
    });
  }
  if (draft.systemPrompt.trim()) {
    createToolsSummary.push({
      key: "prompt",
      label: tr("shared.identity.advPromptSet", "已设提示词"),
    });
  }

  const basicCard = (
    <ConfigSectionCard
      title={tr("shared.identity.secBasicTitle", "身份与覆写配置")}
      dirty={creating ? false : basicDirty || userTagsDirty}
    >
      <div className="sp-form">
        <div className="sp-form-row">
          <Field
            label={tr("shared.identity.fieldName", "显示名称")}
            htmlFor={`${idPrefix}-name`}
          >
            <input
              id={`${idPrefix}-name`}
              className="sp-input"
              value={draft.name}
              placeholder={tr("shared.identity.fieldNamePh", "例如 前端架构师")}
              onChange={(event) => onDraftChange((prev) => ({ ...prev, name: event.target.value }))}
            />
          </Field>
          <ResourceIdField
            id={`${idPrefix}-id`}
            label={tr("shared.identity.fieldId", "身份 ID")}
            value={draft.id}
            onChange={(nextId) => onDraftChange((prev) => ({ ...prev, id: nextId }))}
            sourceName={creating ? draft.name : undefined}
            fallbackPrefix="identity"
            existingIds={existingIdentityIds}
            required={creating}
            readOnly={!creating}
            showEmptyError={createSubmitted}
            resetKey={creating ? `create-${createSessionKey}` : `edit-${selected?.ref.identity ?? ""}`}
            reserveMessageSlot={creating ? 2 : false}
            placeholder="frontend-architect"
          />
        </div>

        <Field
          label={tr("shared.identity.fieldParentBase", "父级基类 Harness")}
          htmlFor={`${idPrefix}-harness`}
          messageId={`${idPrefix}-harness-msg`}
          reserveMessageSlot={1}
          error={harnessFieldError}
          required={requiresHarnessOnSave}
        >
          <div className="sp-idw-inline-row">
            <Select
              id={`${idPrefix}-harness`}
              ariaLabel={tr("shared.identity.fieldParentBase", "父级基类 Harness")}
              invalid={Boolean(harnessFieldError)}
              ariaDescribedBy={harnessFieldError ? `${idPrefix}-harness-msg` : undefined}
              placeholder={tr("shared.identity.selectHarnessPh", "请选择本机 AI 引擎…")}
              options={harnessOptions}
              value={draft.harness}
              onChange={handleHarnessChange}
            />
            {matchedHarness && (
              <Button size="small" variant="quiet" onClick={() => onJumpBase(matchedHarness.id, "install")}>
                {tr("shared.identity.viewBaseBtn", "查看基类")}
              </Button>
            )}
          </div>
          {marketRec?.harness && (
            <div className="sp-idw-rec-hint" data-rec-field="harness">
              <span className="sp-idw-rec-label">
                {tr("shared.identity.rec.harness", "模板推荐：{value}", {
                  value: recommendedHarnessEntry
                    ? recommendedHarnessEntry.name
                    : formatTargetDisplayLabel(marketRec.harness),
                })}
              </span>
              {recommendedHarnessEntry && draft.harness !== recommendedHarnessEntry.id && (
                <button
                  type="button"
                  className="sp-idw-rec-apply"
                  data-action="apply-rec-harness"
                  onClick={() => handleHarnessChange(recommendedHarnessEntry.id)}
                >
                  {tr("shared.identity.rec.applyHarness", "选用推荐引擎")}
                </button>
              )}
            </div>
          )}
        </Field>

        <div
          ref={supplyBoxRef}
          className={`sp-idw-supply-box${gatewayFocusPulse ? " is-focus-highlight" : ""}`}
        >
          {supplyDisabledReasons.probeFailureNotice && (
            <Notice
              tone="error"
              title={supplyDisabledReasons.probeFailureNotice.title}
              text={supplyDisabledReasons.probeFailureNotice.text}
              actions={
                matchedHarness ? (
                  <Button size="small" variant="quiet" onClick={() => onJumpBase(matchedHarness.id, "install")}>
                    {tr("shared.identity.gotoInstallTab", "检查路径")}
                  </Button>
                ) : undefined
              }
            />
          )}

          {isLegacyExternalGateway ? (
            <div className="sp-form" data-legacy-external-gateway={draft.gateway}>
              <div className="sp-spool-id-head">
                <StatusBadge tone="waiting">
                  {tr("shared.supplyPool.externalLegacyBadge", "外部直连网关（旧）")}
                </StatusBadge>
                <span className="sp-meta">{selectedGateway?.name || draft.gateway}</span>
              </div>
              <Notice
                tone="info"
                text={tr(
                  "shared.supplyPool.externalLegacyText",
                  "该身份当前使用外部直连网关，绕过本地代理且不纳入基类锁定供给池。可继续保留原直连，或前往「网关」迁为托管供应商网关。",
                )}
                actions={
                  <div className="sp-spool-head-actions">
                    {onOpenGateKeygen && (
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => onOpenGateKeygen(draft.gateway)}
                      >
                        {tr("shared.supplyPool.externalLegacyMigrateBtn", "前往网关迁为托管供应商 ↗")}
                      </Button>
                    )}
                    {baseSupplyPool && (
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() =>
                          onDraftChange((prev) => ({
                            ...prev,
                            supplyMode: "native",
                            gateway: "",
                            supply: { mode: "follow-base" },
                          }))
                        }
                      >
                        {tr("shared.supplyPool.externalLegacySwitchPoolBtn", "改用基类供给池")}
                      </Button>
                    )}
                  </div>
                }
              />
            </div>
          ) : missingLockedModelIssue ? (
            <div className="sp-form" data-missing-locked-model={missingModelGatewayId}>
              <Notice
                tone="warn"
                title={tr("shared.supplyPool.missingModelTitle", "旧网关身份需要补选锁定模型")}
                text={tr(
                  "shared.supplyPool.missingModelText",
                  "网关「{gateway}」包含多个模型，为防止盲猜模型计费已保留原绑定。请在下方补选 1 个具体模型并保存。",
                  { gateway: missingModelGateway?.name ?? missingModelGatewayId },
                )}
              />
              {(missingGatewayModels.length > 0 || missingModelGateway?.entryKind !== "group") && (
                <Field
                  label={tr("shared.supplyPool.pickLockedModel", "锁定单一模型")}
                  htmlFor={`${idPrefix}-missing-lock`}
                >
                  <div className="sp-idw-inline-row">
                    {missingGatewayModels.length > 0 ? (
                      <Select
                        id={`${idPrefix}-missing-lock`}
                        ariaLabel={tr("shared.supplyPool.pickLockedModel", "锁定单一模型")}
                        placeholder={tr("shared.supplyPool.pickLockedModelPh", "请选择要锁定的具体模型…")}
                        options={missingGatewayModels.map((m) => ({ value: m, label: m }))}
                        value={missingModelPick}
                        onChange={setMissingModelPick}
                      />
                    ) : (
                      <input
                        id={`${idPrefix}-missing-lock`}
                        className="sp-input sp-input--mono"
                        value={missingModelPick}
                        placeholder={tr("shared.supplyPool.lockedModelManualPh", "输入要锁定的具体模型 ID（禁止 *）")}
                        onChange={(event) => setMissingModelPick(event.target.value)}
                      />
                    )}
                    <Button
                      size="small"
                      variant="primary"
                      disabled={!isLockedSupplyModelId(missingModelPick.trim())}
                      data-action="apply-missing-locked-model"
                      onClick={() => {
                        const model = missingModelPick.trim();
                        if (!isLockedSupplyModelId(model) || !missingModelGatewayId) return;
                        onDraftChange((prev) => ({
                          ...prev,
                          gateway: "",
                          supplyMode: "native",
                          ...(prev.model.trim() === "*" ? { model: "" } : {}),
                          supply: {
                            mode: "locked-whitelist",
                            whitelist: [`gw:${missingModelGatewayId}:${model}`],
                          },
                        }));
                      }}
                    >
                      {tr("shared.supplyPool.missingModelApplyBtn", "锁定该模型")}
                    </Button>
                  </div>
                </Field>
              )}
            </div>
          ) : useSupplyPoolUi && matchedHarness && displayBaseSupplyPool ? (
            <IdentitySupplySection
              harness={matchedHarness}
              harnessQuota={baseQuota}
              capabilities={effectiveCapability}
              basePool={displayBaseSupplyPool}
              supply={effectiveSupplyConfig}
              accounts={accounts}
              accountsById={accountsById}
              gateways={gateways}
              gatewaysById={gatewaysById}
              gatewayQuotasById={gatewayQuotasById}
              candidatesById={supplyCandidatesById}
              saving={saving}
              onChangeSupply={(nextSupply) =>
                onDraftChange((prev) => ({
                  ...prev,
                  supply: nextSupply,
                  gateway: "",
                  accountId: "",
                  accountPool: false,
                  supplyMode: "native",
                }))
              }
              onEntryAddedFromIdentity={({ pool: nextPool, entryId }) => {
                setBaseSupplyPool(nextPool);
                onDraftChange((prev) => ({
                  ...prev,
                  supply: enableSupplyEntryInDraft(prev.supply ?? { mode: "follow-base" }, entryId),
                  gateway: "",
                  accountId: "",
                  accountPool: false,
                  supplyMode: "native",
                }));
              }}
              onRequestAddAccount={supportsAccounts ? () => setAddAccountOpen(true) : undefined}
              onJumpBase={() => onJumpBase(matchedHarness.id, "accounts")}
              onThresholdErrorChange={setSupplyThresholdError}
            />
          ) : (
          <>
          <Field
            label={tr("shared.identity.fieldSupply", "账号与模型供给方式")}
            htmlFor={`${idPrefix}-supply-native`}
            hint={supplyDisabledHelp || undefined}
          >
            <PaperSegmented<IdentitySupplyMode>
              idPrefix={`${idPrefix}-supply`}
              fullWidth
              overflow="wrap"
              ariaLabel={tr("shared.identity.fieldSupply", "账号与模型供给方式")}
              options={supplyOptions}
              value={draft.supplyMode}
              onChange={(nextMode) =>
                onDraftChange((prev) => ({
                  ...prev,
                  supplyMode: nextMode,
                  ...(nextMode === "account" && !prev.accountPool && !prev.accountId.trim()
                    ? { accountPool: true }
                    : {}),
                }))
              }
            />
          </Field>

          {draft.supplyMode === "account" && (
            <>
              <Field
                label={tr("shared.identity.accountModeLabel", "官方账号调度方式")}
                htmlFor={`${idPrefix}-account-mode-pool`}
                helpTip={
                  <HelpTip
                    fieldLabel={tr("shared.identity.accountModeLabel", "官方账号调度方式")}
                    content={tr(
                      "shared.tip.identity.accountPool",
                      "顺序池按优先级自动选取首个有免费额度的账号（活跃对话不中断）；官方账号归属父级引擎，同引擎下所有身份共用。",
                    )}
                  />
                }
              >
                <PaperSegmented<OfficialAccountMode>
                  idPrefix={`${idPrefix}-account-mode`}
                  size="small"
                  overflow="wrap"
                  ariaLabel={tr("shared.identity.accountModeLabel", "官方账号调度方式")}
                  options={accountModeOptions}
                  value={draft.accountPool ? "pool" : "fixed"}
                  onChange={(mode) =>
                    onDraftChange((prev) => ({
                      ...prev,
                      supplyMode: "account",
                      accountPool: mode === "pool",
                      ...(mode === "pool" ? { accountId: "" } : {}),
                      gateway: "",
                    }))
                  }
                />
              </Field>

              {draft.accountPool ? (
                <div className="sp-idw-pool-card" data-identity-account-pool="">
                  <div className="sp-idw-pool-card-top">
                    <div className="sp-idw-pool-card-info">
                      {!accountsLoaded ? (
                        <StatusBadge tone="info">
                          {tr("shared.identity.accountsLoading", "账号与额度加载中…")}
                        </StatusBadge>
                      ) : accountPoolView && accountPoolView.activeAccount ? (
                        <StatusBadge tone={accountPoolView.decision.fallbackUsed ? "waiting" : "ok"}>
                          {tr("shared.identity.accountPoolWinner", "当前池生效：#{rank} {name}", {
                            rank: accountPoolView.activeAccount.rank || 1,
                            name: formatHarnessAccountDisplayLabel(accountPoolView.activeAccount),
                          })}
                        </StatusBadge>
                      ) : accountPoolView && accountPoolView.statusKind === "exhausted" ? (
                        <StatusBadge tone="error">
                          {tr("shared.quota.inline.poolExhausted", "顺序池已耗尽")}
                        </StatusBadge>
                      ) : accountPoolView && accountPoolView.statusKind === "rate-limited" ? (
                        <StatusBadge tone="waiting">
                          {tr("shared.quota.state.rateLimited", "触发限流")}
                        </StatusBadge>
                      ) : accountPoolView && accountPoolView.statusKind === "auth-required" &&
                          accountPoolView.decision.candidates.some((c) => c.enabled && c.reason === "auth") ? (
                        <StatusBadge tone="error">
                          {tr("shared.quota.state.authError", "凭据异常")}
                        </StatusBadge>
                      ) : accountPoolView && accountPoolView.orderedAccounts.length > 0 ? (
                        <StatusBadge tone="waiting">
                          {accountPoolView.statusKind === "all-disabled"
                            ? tr("shared.quota.inline.poolNoneEnabled", "未启用成员")
                            : tr("shared.identity.accountPoolUnavailableBadge", "顺序池暂无可用账号")}
                        </StatusBadge>
                      ) : null}
                      {accountsLoaded && accountPoolView && (
                        <QuotaInlineBadge
                          mode="pool"
                          items={accountPoolView.inlineItems}
                          showSourceBadge
                          sourceKind="pool"
                          hoverSummaryTitle={
                            matchedHarness
                              ? `${matchedHarness.name} · ${tr("shared.quota.inline.poolTitle", "顺序池状态")}`
                              : undefined
                          }
                        />
                      )}
                    </div>
                    <div className="sp-idw-pool-card-actions">
                      {matchedHarness && onRefreshAccountPool && accountsLoaded && accountPoolView && accountPoolView.orderedAccounts.length > 0 && (
                        <Button
                          size="small"
                          busy={busyKey === `quota:pool:${matchedHarness.targetId}`}
                          disabled={Boolean(busyKey)}
                          onClick={() => void onRefreshAccountPool(matchedHarness.targetId)}
                        >
                          {tr("shared.identity.refreshPoolBtn", "刷新池额度")}
                        </Button>
                      )}
                      {matchedHarness && (
                        <Button size="small" variant="quiet" onClick={() => onJumpBase(matchedHarness.id, "accounts")}>
                          {tr("shared.identity.manageAccountsBtn", "管理账号池")}
                        </Button>
                      )}
                      <Button
                        size="small"
                        variant="primary"
                        disabled={!matchedHarness || !supportsAccounts}
                        title={accountDisabledReason}
                        onClick={() => setAddAccountOpen(true)}
                      >
                        {tr("shared.identity.addAccountBtn", "+ 新增账号")}
                      </Button>
                    </div>
                  </div>
                  {(accountDisabledReason || (accountPoolView?.decision.fallbackUsed && accountPoolView.activeAccount)) && (
                    <p className="sp-field-hint sp-idw-pool-card-desc">
                      {accountDisabledReason ??
                        tr(
                          "shared.identity.accountPoolPaidHint",
                          "免费订阅窗口均已满，当前正使用 #{rank} {name} 的付费积分兜底。",
                          {
                            rank: accountPoolView!.activeAccount!.rank || 1,
                            name: formatHarnessAccountDisplayLabel(accountPoolView!.activeAccount!),
                          },
                        )}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <Field
                    className="sp-idw-account-field"
                    label={tr("shared.identity.fieldAccount", "绑定官方账号")}
                    helpTip={
                      <HelpTip
                        fieldLabel={tr("shared.identity.fieldAccount", "绑定官方账号")}
                        content={accountSharedHint}
                      />
                    }
                    htmlFor={`${idPrefix}-account`}
                    messageId={`${idPrefix}-account-msg`}
                    reserveMessageSlot={2}
                    hint={accountDisabledReason}
                    error={accountFieldError}
                  >
                    <div className="sp-idw-inline-row">
                      <Select
                        id={`${idPrefix}-account`}
                        ariaLabel={tr("shared.identity.fieldAccount", "绑定官方账号")}
                        invalid={Boolean(accountFieldError)}
                        ariaDescribedBy={`${idPrefix}-account-msg`}
                        options={accountOptions}
                        value={draft.accountId}
                        placeholder={
                          accountsLoaded
                            ? tr("shared.identity.selectAccountPh", "选择一个已登录的官方账号…")
                            : tr("shared.identity.accountsLoadingOpt", "正在加载账号…")
                        }
                        disabled={!matchedHarness || !supportsAccounts || !accountsLoaded}
                        onChange={(accountId) =>
                          onDraftChange((prev) => ({
                            ...prev,
                            supplyMode: "account",
                            accountPool: false,
                            accountId,
                            gateway: "",
                          }))
                        }
                      />
                      <Button
                        size="small"
                        variant="primary"
                        disabled={!matchedHarness || !supportsAccounts}
                        title={accountDisabledReason}
                        onClick={() => setAddAccountOpen(true)}
                      >
                        {tr("shared.identity.addAccountBtn", "+ 新增账号")}
                      </Button>
                    </div>
                  </Field>
                  {accountsLoadError && (
                    <Notice
                      tone="warn"
                      title={tr("shared.identity.accountsLoadFailedTitle", "官方账号列表加载失败")}
                      text={accountsLoadError}
                      actions={
                        <Button
                          size="small"
                          data-action="retry-accounts-load"
                          onClick={onReloadAccounts}
                        >
                          {tr("shared.action.retry", "重试")}
                        </Button>
                      }
                    />
                  )}
                  {selectedAccount && (
                    <div className="sp-idw-account-card">
                      <div className="sp-idw-account-card-main">
                        {selectedAccount.isNative === true && (
                          <StatusBadge tone="info">{nativeHarnessAccountBadgeLabel()}</StatusBadge>
                        )}
                        {(() => {
                          const meta = harnessAccountStateMeta(
                            selectedAccount.lastAuthState,
                            Boolean(selectedAccount.pendingFlow),
                          );
                          return <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>;
                        })()}
                        <strong className="sp-idw-truncate">
                          {formatHarnessAccountDisplayLabel(selectedAccount)}
                        </strong>
                        {selectedAccount.isNative === true ? (
                          <span className="sp-meta sp-idw-truncate">
                            {nativeHarnessAccountSubtitle(selectedAccount)}
                          </span>
                        ) : (
                          selectedAccount.accountLabel && (
                            <span className="sp-mono sp-meta sp-idw-truncate">{selectedAccount.accountLabel}</span>
                          )
                        )}
                      </div>
                      <div className="sp-idw-account-card-actions">
                        <Button
                          size="small"
                          busy={checkingAccountId === selectedAccount.id}
                          onClick={() => onRefreshAccountStatus(selectedAccount.id, draft.harness)}
                        >
                          {tr("shared.identity.refreshAccountBtn", "刷新")}
                        </Button>
                        {matchedHarness && (
                          <Button size="small" variant="quiet" onClick={() => onJumpBase(matchedHarness.id, "accounts")}>
                            {tr("shared.identity.manageAccountsBtn", "管理账号池")}
                          </Button>
                        )}
                      </div>
                      {selectedAccount.isNative === true && (
                        <HelpTip
                          fieldLabel={nativeHarnessAccountBadgeLabel()}
                          content={tr(
                            "shared.tip.harnessAccounts.nativeReadonly",
                            "本机原生登录态由本机 CLI 管理，Hikoo 仅只读复用；如需变更请直接在本机 CLI 中操作。",
                          )}
                        />
                      )}
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {draft.supplyMode === "gateway" && (
            <Field
              label={tr("shared.identity.fieldGateway", "选择模型组")}
              htmlFor={`${idPrefix}-gateway`}
              messageId={`${idPrefix}-gateway-msg`}
              reserveMessageSlot={1}
              error={gatewayFieldError}
            >
              <Select
                id={`${idPrefix}-gateway`}
                ariaLabel={tr("shared.identity.fieldGateway", "选择模型组")}
                invalid={Boolean(gatewayFieldError)}
                ariaDescribedBy={gatewayFieldError ? `${idPrefix}-gateway-msg` : undefined}
                options={gatewayOptions}
                value={draft.gateway}
                placeholder={tr("shared.identity.selectGatewayPh", "选择一个网关模型组…")}
                onChange={(gateway) =>
                  onDraftChange((prev) => ({
                    ...prev,
                    supplyMode: "gateway",
                    gateway,
                    accountPool: false,
                    accountId: "",
                  }))
                }
              />
            </Field>
          )}

          {supplyDiag && <Notice tone={supplyDiag.tone} title={supplyDiag.title} text={supplyDiag.text} />}
          </>
          )}
          {(marketRec?.gateway || marketRec?.gatewayProtocol) && (
            <div className="sp-idw-rec-hint" data-rec-field="supply">
              <span className="sp-idw-rec-label">
                {tr("shared.identity.rec.supply", "模板推荐：{value}", {
                  value: [
                    recommendedGatewayEntry?.name ?? marketRec.gateway,
                    marketRec.gatewayProtocol,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                })}
              </span>
              {recommendedGatewayEntry && (draft.supplyMode !== "gateway" || draft.gateway !== recommendedGatewayEntry.id) && (
                <button
                  type="button"
                  className="sp-idw-rec-apply"
                  data-action="apply-rec-gateway"
                  onClick={() =>
                    onDraftChange((prev) => ({
                      ...prev,
                      supplyMode: "gateway",
                      gateway: recommendedGatewayEntry.id,
                      accountPool: false,
                      accountId: "",
                    }))
                  }
                >
                  {tr("shared.identity.rec.applyGateway", "选用推荐网关")}
                </button>
              )}
            </div>
          )}
        </div>

        {lockedModelInfo.lockedModelId ? (
          <Field label={tr("shared.identity.specs.model", "模型")}>
            <div
              className="sp-spool-locked-model-box"
              data-supply-locked-model={lockedModelInfo.lockedModelId}
            >
              <span>
                {tr("shared.supplyPool.modelLockedBanner", "已由生效网关条目锁定：{model}", {
                  model: lockedModelInfo.lockedModelId,
                })}
              </span>
              <StatusBadge tone="info" plain>
                {tr("shared.supplyPool.lockedTag", "锁模")}
              </StatusBadge>
            </div>
          </Field>
        ) : (
          <>
            {useSupplyPoolUi && lockedModelInfo.hasGatewayEntries && lockedModelInfo.hasAccountEntries && (
              <p className="sp-field-hint">
                {tr(
                  "shared.supplyPool.modelMixedHint",
                  "当前生效的网关条目各自锁定其指定模型；下方模型设置仅作用于原生与订阅账号条目。",
                )}
              </p>
            )}
            <ModelEffortCascader
              idPrefix={`${idPrefix}-derived-me`}
              modelValue={draft.model}
              onModelChange={(model) =>
                onDraftChange((prev) => {
                  const nextEffort = clampDraftEffortForModel(prev.reasoningEffort, model);
                  return nextEffort !== prev.reasoningEffort
                    ? { ...prev, model, reasoningEffort: nextEffort }
                    : { ...prev, model };
                })
              }
              modelPlaceholder={
                draft.supplyMode === "gateway"
                  ? gatewayDefaultModel
                    ? cmodelTr("shared.cmodel.inheritGatewayModel", "留空跟随网关默认（{value}）", {
                        value: gatewayDefaultModel,
                      })
                    : cmodelTr("shared.cmodel.inheritGatewayAuto", "留空跟随网关默认模型")
                  : inheritedBaseModel
                    ? cmodelTr("shared.cmodel.inheritBaseModel", "留空继承基类默认（{value}）", {
                        value: inheritedBaseModel,
                      })
                    : undefined
              }
              effortValue={draft.reasoningEffort}
              onEffortChange={(reasoningEffort) => onDraftChange((prev) => ({ ...prev, reasoningEffort }))}
              onPairChange={(model, reasoningEffort, meta) =>
                onDraftChange((prev) => ({
                  ...prev,
                  ...resolveDerivedModelEffortPair({
                    prevModel: prev.model,
                    prevEffort: prev.reasoningEffort,
                    nextModel: model,
                    nextEffort: reasoningEffort,
                    effortSource: meta?.effortSource,
                    supportedEfforts: supportedEffortsFor(model),
                    clampEffort: clampDraftEffortForModel,
                  }),
                }))
              }
              effortInheritLabel={
                inheritedBaseEffort
                  ? cmodelTr("shared.cmodel.inheritBaseEffort", "留空继承基类默认（{value}）", {
                      value: inheritedBaseEffort,
                    })
                  : undefined
              }
              grouping={modelEffort.grouping}
              candidates={modelEffort.candidates}
              discovered={modelEffort.discovered}
              capabilities={effectiveCapability}
              defaultModelHint={draft.supplyMode === "gateway" ? gatewayDefaultModel : inheritedBaseModel}
              effectiveModel={effectiveModel}
              loading={modelEffort.loading}
            />
          </>
        )}

        {(marketRec?.model || marketRec?.reasoningEffort) && (
          <div className="sp-idw-rec-group">
            {marketRec.model && (
              <div className="sp-idw-rec-hint" data-rec-field="model">
                <span className="sp-idw-rec-label">
                  {tr("shared.identity.rec.model", "模板推荐：{value}", { value: marketRec.model })}
                </span>
                {draft.model.trim() !== marketRec.model && (
                  <button
                    type="button"
                    className="sp-idw-rec-apply"
                    data-action="apply-rec-model"
                    onClick={() =>
                      onDraftChange((prev) => {
                        const targetModel = marketRec.model ?? "";
                        const nextEffort = clampDraftEffortForModel(prev.reasoningEffort, targetModel);
                        return nextEffort !== prev.reasoningEffort
                          ? { ...prev, model: targetModel, reasoningEffort: nextEffort }
                          : { ...prev, model: targetModel };
                      })
                    }
                  >
                    {tr("shared.identity.rec.applyValue", "一键填入")}
                  </button>
                )}
              </div>
            )}
            {marketRec.reasoningEffort && (
              <div className="sp-idw-rec-hint" data-rec-field="reasoningEffort">
                <span className="sp-idw-rec-label">
                  {tr("shared.identity.rec.effort", "模板推荐思考强度：{value}", { value: marketRec.reasoningEffort })}
                  {recEffortClamp?.clamped && recEffortClamp.value && (
                    <span className="sp-idw-rec-clamp-note" data-rec-effort-clamped="true">
                      {tr("shared.identity.rec.effortClampedNote", " · 由 {from} 就近对齐为 {to}", {
                        from: marketRec.reasoningEffort,
                        to: recEffortClamp.value,
                      })}
                    </span>
                  )}
                  {recEffortClamp?.reason === "unsupported-empty" && (
                    <span className="sp-idw-rec-clamp-note" data-rec-effort-unsupported="true">
                      {tr("shared.identity.rec.effortUnsupportedNote", " · 当前模型不支持思考档位")}
                    </span>
                  )}
                </span>
                {recEffortClamp?.value && draft.reasoningEffort.trim() !== recEffortClamp.value && (
                  <button
                    type="button"
                    className="sp-idw-rec-apply"
                    data-action="apply-rec-effort"
                    onClick={() =>
                      onDraftChange((prev) => ({ ...prev, reasoningEffort: recEffortClamp.value ?? "" }))
                    }
                  >
                    {recEffortClamp.clamped
                      ? tr("shared.identity.rec.applyClampedEffort", "对齐填入 {value}", { value: recEffortClamp.value })
                      : tr("shared.identity.rec.applyValue", "一键填入")}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <AdvancedSection
          title={tr("shared.identity.advTitle", "头像、上下文窗口与分类标签")}
          summaryItems={basicAdvSummary}
          dirty={userTagsDirty}
          hasError={basicAdvHasError}
        >
          <SharedAvatarField
            id={`${idPrefix}-avatar`}
            value={draft.avatar}
            displayName={draft.name.trim() || displayName}
            tone="seal"
            onChange={(avatar) => onDraftChange((prev) => ({ ...prev, avatar }))}
            onUploadingChange={setAvatarUploading}
          />

          <ContextWindowOverrideField
            id={`${idPrefix}-context-window`}
            value={draft.contextWindowTokens}
            onChange={(contextWindowTokens) => onDraftChange((prev) => ({ ...prev, contextWindowTokens }))}
            capabilities={effectiveCapability}
            supplyMode={draft.supplyMode}
            inheritedTokens={inheritedContext?.tokens}
            inheritedSource={inheritedContext?.source}
          />

          <UserTagEditor
            itemKey={creating || !selected ? "new-derived-identity" : identityRefKey(selected.ref)}
            userTags={draft.draftUserTags}
            suggestions={[...allTags]}
            onChange={(draftUserTags) => onDraftChange((prev) => ({ ...prev, draftUserTags }))}
          />

          {!creating && selected?.fromMarket && (
            <MarketCategoryList
              categories={readIdentityMarketCategories(selected)}
              sourceLabel={formatMarketSourceLabel(selected.marketProvenance)}
              version={selected.marketProvenance?.baseVersion}
              hideWhenEmpty
            />
          )}
        </AdvancedSection>
      </div>
    </ConfigSectionCard>
  );

  const toolsPromptBody = (
    <div className="sp-form">
      <IdentityToolPicker
        idPrefix={idPrefix}
        tools={tools}
        selectedTools={draft.tools}
        onToggleTool={toggleTool}
      />

      <IdentityMountedToolsList
        idPrefix={`${idPrefix}-mounted`}
        mountedTools={draft.tools}
        tools={tools}
        toolingConfigAvailable={toolingConfigAvailable}
        onConfigureTool={setConfigToolTarget}
        onRemoveTool={toggleTool}
        onClearAllTools={handleClearAllTools}
        onReplaceVariant={handleReplaceToolVariant}
      />

      <Field
        label={
          <>
            {tr("shared.identity.fieldPrompt", "系统提示词（可选）")}
            <AiContextIndicator />
          </>
        }
        htmlFor={`${idPrefix}-prompt`}
      >
        <textarea
          id={`${idPrefix}-prompt`}
          className="sp-textarea sp-idw-prompt-area"
          value={draft.systemPrompt}
          placeholder={tr("shared.identity.promptPh", "输入该身份的行为规范、角色边界或工作偏好…")}
          onChange={(event) => onDraftChange((prev) => ({ ...prev, systemPrompt: event.target.value }))}
        />
      </Field>
    </div>
  );

  const toolsPromptCard = (
    <ConfigSectionCard
      title={tr("shared.identity.secToolsTitle", "工具组合与系统提示词覆写")}
      count={draft.tools.length}
      dirty={creating ? false : toolsPromptDirty}
    >
      {toolsPromptBody}
    </ConfigSectionCard>
  );

  return (
    <div
      className="sp-harness-detail"
      data-identity-detail={creating ? "create-derived" : "derived"}
      data-identity-id={identityId || undefined}
    >
      <DetailBar
        leading={
          <AvatarBadge
            src={draft.avatar.trim() || undefined}
            name={draft.name.trim() || displayName}
            size="m"
            tone="seal"
            status={creating ? undefined : issues.length > 0 ? identityIssueTone(issues) : undefined}
          />
        }
        title={displayName}
        subtitle={detailSubtitle}
        onBack={isMobile ? onBack : undefined}
        actions={
          !creating && selected ? (
            <>
              <Button
                size="small"
                variant="primary"
                data-action="launch-derived-identity"
                disabled={entranceDirty || !canLaunchAny}
                title={launchDisabledTitle}
                onClick={() =>
                  onLaunch({
                    ref: { identity: identityId },
                    identityName: selected.name,
                    harnessId: draft.harness,
                  })
                }
              >
                {tr("shared.identity.launchBtn", "启动")}
              </Button>
              {renderIdentityActions?.(selected)}
              <ActionMenu
                ariaLabel={tr("shared.action.more", "更多操作")}
                items={[
                  {
                    id: "copy",
                    label: tr("shared.identity.copyBtn", "复制"),
                    onSelect: () => {
                      if (pageDraftState.dirty) {
                        setConfirmSaveBeforeCopy(true);
                        return;
                      }
                      onCopy();
                    },
                  },
                  ...(getIdentityMoreActions?.(selected) ?? []),
                  ...(!renderIdentityActions && !getIdentityMoreActions && onOpenPublish
                    ? [
                        {
                          id: "publish",
                          label: tr("shared.identity.publishBtn", "发布"),
                          onSelect: () => onOpenPublish(selected),
                        },
                      ]
                    : []),
                  {
                    id: "remove",
                    label: tr("shared.identity.deleteBtn", "删除"),
                    danger: true,
                    separatorBefore: true,
                    onSelect: onRemove,
                  },
                ]}
              />
            </>
          ) : undefined
        }
      />

      <div className="sp-harness-detail-body">
        {(pendingSetup || Boolean(crossGatewaySuggestion)) && (
          <Notice
            className="sp-idw-setup-banner"
            tone="info"
            title={
              crossGatewaySuggestion
                ? tr("shared.identity.crossGw.bannerTitle", "发现本机可用同模型跨网关路线")
                : tr("shared.identity.pendingSetupBannerTitle", "待配置本机 AI 引擎")
            }
            text={
              crossGatewaySuggestion
                ? [
                    marketRec?.gateway
                      ? tr(
                          "shared.identity.crossGw.bannerTextWithRec",
                          "本机未配置推荐网关「{recGateway}」，可改用可用网关「{gateway}」（{harness} · {model}）填入草稿，确认后保存即可，也可在下方改选任意平替。",
                          {
                            recGateway: marketRec.gateway,
                            gateway: crossGatewaySuggestion.gatewayName,
                            harness: crossGatewaySuggestion.harnessName,
                            model: crossGatewaySuggestion.model,
                          },
                        )
                      : tr(
                          "shared.identity.crossGw.bannerText",
                          "本机可用网关「{gateway}」（{harness} · {model}）支持同模型，可一键填入草稿保存，也可在下方改选任意平替。",
                          {
                            gateway: crossGatewaySuggestion.gatewayName,
                            harness: crossGatewaySuggestion.harnessName,
                            model: crossGatewaySuggestion.model,
                          },
                        ),
                    crossGatewaySuggestion.effortClamped &&
                    crossGatewaySuggestion.recommendedEffort &&
                    crossGatewaySuggestion.reasoningEffort
                      ? tr("shared.identity.crossGw.effortClampSuffix", "思考档位由 {from} 对齐为 {to}。", {
                          from: crossGatewaySuggestion.recommendedEffort,
                          to: crossGatewaySuggestion.reasoningEffort,
                        })
                      : crossGatewaySuggestion.effortUnsupported && crossGatewaySuggestion.recommendedEffort
                        ? tr(
                            "shared.identity.crossGw.effortUnsupportedSuffix",
                            "该模型不支持思考档位覆写（原推荐 {from}），将留空继承默认。",
                            { from: crossGatewaySuggestion.recommendedEffort },
                          )
                        : "",
                  ]
                    .filter(Boolean)
                    .join(" ")
                : tr(
                    "shared.identity.pendingSetupBannerText",
                    "该身份已从市场下载落盘，请选择本机 AI 引擎并保存后即可使用。",
                  )
            }
            actions={
              crossGatewaySuggestion ? (
                <div className="sp-idw-cross-gw-actions" data-cross-gateway-banner="">
                  <Button
                    size="small"
                    variant="primary"
                    data-action="banner-apply-cross-gateway"
                    disabled={crossGatewayApplied}
                    onClick={() => applyCrossGatewaySuggestion(crossGatewaySuggestion)}
                  >
                    {crossGatewayApplied
                      ? tr("shared.identity.crossGw.appliedDraft", "已填入草稿")
                      : tr("shared.identity.crossGw.applyBtn", "一键填入")}
                  </Button>
                  {pendingSetup && recommendedHarnessEntry && draft.harness !== recommendedHarnessEntry.id && (
                    <Button
                      size="small"
                      variant="default"
                      data-action="banner-apply-rec-harness"
                      onClick={() => {
                        setSubTab("basic");
                        handleHarnessChange(recommendedHarnessEntry.id);
                      }}
                    >
                      {tr("shared.identity.crossGw.applyRecHarness", "选用推荐引擎")}
                    </Button>
                  )}
                </div>
              ) : recommendedHarnessEntry && draft.harness !== recommendedHarnessEntry.id ? (
                <Button
                  size="small"
                  variant="primary"
                  data-action="banner-apply-rec-harness"
                  onClick={() => {
                    setSubTab("basic");
                    handleHarnessChange(recommendedHarnessEntry.id);
                  }}
                >
                  {tr("shared.identity.crossGw.applyRecHarness", "选用推荐引擎")}
                </Button>
              ) : undefined
            }
          />
        )}
        {!creating && selected && (
          <>
            <IdentityCoreSpecsBar
              specs={coreSpecs}
              parentBase={{
                label: harnessTitle,
                disabled: !matchedHarness,
                onJump: () => {
                  if (matchedHarness) onJumpBase(matchedHarness.id, "install");
                },
              }}
              secondaryOverrides={secondaryOverrides}
              quotaSlot={quotaOverviewNode}
            />
            <IdentityReferencesSection
              identityId={selected.ref.identity}
              surface={surface}
              active={active}
              refreshKey={refreshKey}
            />
          </>
        )}

        {creating ? (
          <>
            {basicCard}
            <AdvancedSection
              title={tr("shared.identity.createToolsAdvTitle", "初始工具与提示词（选填）")}
              summaryItems={createToolsSummary}
            >
              {toolsPromptBody}
            </AdvancedSection>
          </>
        ) : (
          selected && (
            <>
              <ConfigSubTabs<DerivedSubTab>
                idPrefix={`${idPrefix}-der-sub`}
                ariaLabel={tr("shared.identity.derivedSubtabsAria", "派生身份分区")}
                value={effectiveSubTab}
                onChange={setSubTab}
                items={[
                  {
                    id: "basic",
                    label: tr("shared.identity.tabBasicOverride", "基本与覆写"),
                    dirty: basicDirty || userTagsDirty,
                    ...(basicIssueCount > 0 ? { badge: basicIssueCount, badgeTone: "error" as const } : {}),
                  },
                  {
                    id: "toolsPrompt",
                    label: tr("shared.identity.tabToolsPrompt", "工具组合与提示词"),
                    dirty: toolsPromptDirty,
                    badge: draft.tools.length > 0 ? draft.tools.length : undefined,
                  },
                  { id: "launch", label: tr("shared.identity.tabLaunchBrowser", "启动与独立浏览器") },
                  {
                    id: "issues",
                    label: tr("shared.identity.tabIssues", "诊断"),
                    badge: diagnosticIssues.length > 0 ? diagnosticIssues.length : undefined,
                    badgeTone: hasErrorIssue ? "error" : "warn",
                    hidden: diagnosticIssues.length === 0,
                  },
                ]}
              />

              <ConfigSubTabPanel id="basic" activeValue={effectiveSubTab} idPrefix={`${idPrefix}-der-sub`}>
                {onOpenGateKeygen && Boolean(matchedAdapter?.capabilities?.externalKeyConfig) && (
                  <Notice
                    tone="info"
                    text={
                      matchedAdapter?.capabilities?.externalKeyConfig === "workbuddy-models-json" ||
                      matchedAdapter?.capabilities?.externalKeyConfig === "codebuddy-models-json"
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
                        onClick={() => onOpenGateKeygen(draft.gateway.trim() || undefined)}
                      >
                        {tr("shared.identity.openGateKeygenBtn", "配置网关 Key ↗")}
                      </Button>
                    }
                  />
                )}
                {basicCard}
              </ConfigSubTabPanel>

              <ConfigSubTabPanel id="toolsPrompt" activeValue={effectiveSubTab} idPrefix={`${idPrefix}-der-sub`}>
                {toolsPromptCard}
              </ConfigSubTabPanel>

              <ConfigSubTabPanel id="launch" activeValue={effectiveSubTab} idPrefix={`${idPrefix}-der-sub`}>
                <ConfigSectionCard
                  title={
                    <span className="sp-field-label-row">
                      <span>{tr("shared.identity.secLaunchTitle", "启动交互环境与独立浏览器")}</span>
                      <HelpTip
                        fieldLabel={tr("shared.identity.secLaunchTitle", "启动交互环境与独立浏览器")}
                        content={launchMeta.subtitle}
                      />
                    </span>
                  }
                >
                  <div className="sp-idw-launch-actions">
                    <Button
                      variant="primary"
                      data-action="launch-derived-cli"
                      disabled={entranceDirty || !canLaunchAny || (directDesktopOnly && Boolean(busyKey))}
                      busy={directDesktopOnly && busyKey === "desktop"}
                      title={launchDisabledTitle}
                      onClick={() => {
                        if (directDesktopOnly) {
                          onOpenDesktop();
                          return;
                        }
                        onLaunch({
                          ref: { identity: identityId },
                          identityName: selected.name,
                          harnessId: draft.harness,
                        });
                      }}
                    >
                      {launchMeta.primaryLabel}
                    </Button>
                    <Button
                      disabled={Boolean(busyKey)}
                      busy={busyKey === "browser"}
                      onClick={onOpenBrowser}
                    >
                      {tr("shared.identity.openIsolatedBrowser", "打开独立隔离浏览器")}
                    </Button>
                    {desktopAllowedForRoute && !directDesktopOnly && (
                      <Button
                        data-action="open-derived-desktop"
                        disabled={entranceDirty || Boolean(busyKey)}
                        busy={busyKey === "desktop"}
                        onClick={onOpenDesktop}
                      >
                        {tr("shared.identity.openDesktop", "打开原生桌面端")}
                      </Button>
                    )}
                    {supportsTui && (
                      <Button
                        variant="quiet"
                        disabled={entranceDirty || savedMode === "gateway" || Boolean(busyKey)}
                        busy={busyKey === "shell-debug"}
                        onClick={onOpenShellDebug}
                      >
                        {tr("shared.identity.openShellDebug", "纯 Shell 调试环境")}
                      </Button>
                    )}
                  </div>
                  {launchBlockHint && (
                    <Notice
                      tone={!supportsTui && supportsDesktop && savedLaunchMode !== "native" ? "warn" : "info"}
                      text={launchBlockHint}
                    />
                  )}
                  {supportsTui && desktopBoundaryReason && (
                    <p className="sp-field-hint sp-idw-launch-boundary">{desktopBoundaryReason}</p>
                  )}
                  {entranceDirty && (
                    <p className="sp-field-hint">{entranceDirtyHint}</p>
                  )}
                </ConfigSectionCard>
              </ConfigSubTabPanel>

              {diagnosticIssues.length > 0 && (
                <ConfigSubTabPanel id="issues" activeValue={effectiveSubTab} idPrefix={`${idPrefix}-der-sub`}>
                  <ConfigSectionCard
                    title={tr("shared.identity.tabIssues", "配置诊断")}
                    count={diagnosticIssues.length}
                    tone="danger"
                  >
                    <div className="sp-idw-issues-stack">
                      {diagnosticIssues.map((issue, idx) => {
                        const desc = describeIdentityIssue(issue);
                        return (
                          <Notice
                            key={`${issue.code}-${idx}`}
                            tone={issue.severity === "error" ? "error" : "warn"}
                            title={desc.title}
                            text={desc.text}
                          />
                        );
                      })}
                    </div>
                  </ConfigSectionCard>
                </ConfigSubTabPanel>
              )}
            </>
          )
        )}
      </div>

      {creating ? (
        <PageSaveBar
          mode="create"
          dirty={pageDraftState.dirty}
          saving={saving}
          canSave={!avatarUploading && !saving}
          validationIssues={validationIssues}
          changeToken={pageDraftState.changeToken}
          saveLabel={tr("shared.identity.createSubmit", "创建派生身份")}
          cancelLabel={tr("shared.feedback.cancel", "取消")}
          onCancel={onCancelCreate}
          onSave={handleCreateSubmit}
        />
      ) : (
        selected && (
          <PageSaveBar
            mode="edit"
            dirty={pageDraftState.dirty}
            saving={saving}
            canSave={!avatarUploading && !saving}
            dirtySections={dirtySections}
            validationIssues={validationIssues}
            onSwitchTab={(tabId) => setSubTab(tabId as DerivedSubTab)}
            changeToken={draftChangeToken ?? pageDraftState.changeToken}
            onSave={() => { void handlePageSave(); }}
            onReset={handlePageReset}
          />
        )
      )}

      {matchedHarness && (
        <AccountAuthDialog
          open={addAccountOpen}
          targetId={matchedHarness.targetId}
          targetName={matchedHarness.name}
          harnessId={matchedHarness.id}
          authMethods={effectiveCapability?.authMethods}
          initialEnabled={useSupplyPoolUi ? false : undefined}
          onClose={() => setAddAccountOpen(false)}
          onCreated={() => onReloadAccounts()}
          onAuthenticated={(authed) => {
            onReloadAccounts();
            if (useSupplyPoolUi) {
              const entryId = `acct:${authed.id}` as const;
              const accountName = authed.label || authed.accountLabel || authed.id;
              const applyDraft = () => {
                onDraftChange((prev) => ({
                  ...prev,
                  supply: enableSupplyEntryInDraft(prev.supply ?? { mode: "follow-base" }, entryId),
                  supplyMode: "native",
                  gateway: "",
                  accountId: "",
                  accountPool: false,
                }));
                toast.push({
                  tone: "ok",
                  text: tr(
                    "shared.supplyPool.entryAddedIdentity",
                    "已将「{name}」加入基类池（默认关）并在当前身份开启，请点击底部「保存」生效。",
                    { name: accountName },
                  ),
                });
              };
              if (bridge) {
                void bridge
                  .invoke<SupplyPoolsGetResult>("supplyPools.addEntryFromIdentity", {
                    targetId: matchedHarness.targetId,
                    entry: { kind: "account", accountId: authed.id },
                  })
                  .then((res) => {
                    if (res?.pool) setBaseSupplyPool(res.pool);
                    applyDraft();
                  })
                  .catch((error) => {
                    toast.push({ tone: "error", text: formatVortexError(error) });
                    void loadSupplyPoolState();
                  });
              } else {
                applyDraft();
                void loadSupplyPoolState();
              }
              return;
            }
            onDraftChange((prev) => ({
              ...prev,
              supplyMode: "account",
              ...(prev.accountPool ? { accountPool: true, accountId: "" } : { accountPool: false, accountId: authed.id }),
              gateway: "",
            }));
          }}
        />
      )}
      <IdentityToolConfigDrawer
        target={configToolTarget}
        surface={surface}
        tools={tools}
        allToolTags={allToolTags}
        onClose={() => setConfigToolTarget(null)}
        onRefreshCatalog={onRefreshCatalog}
      />
      <ConfirmDialog
        open={confirmSaveBeforeCopy}
        title={tr("shared.identity.copyUnsavedTitle", "先保存当前修改再复制？")}
        text={tr(
          "shared.identity.copyUnsavedText",
          "当前身份存在未保存的改动，复制会以已保存配置为准。是否先保存当前改动，再继续复制？",
        )}
        confirmLabel={tr("shared.identity.copyUnsavedConfirm", "保存后继续")}
        cancelLabel={tr("shared.feedback.cancel", "取消")}
        busy={saving}
        onCancel={() => {
          if (!saving) setConfirmSaveBeforeCopy(false);
        }}
        onConfirm={() => {
          void handleConfirmSaveBeforeCopy();
        }}
      />
    </div>
  );
});
