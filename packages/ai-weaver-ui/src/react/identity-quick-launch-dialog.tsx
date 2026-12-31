import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  supportsEmbeddedTerminal,
  supportsOsWorkspaceWriteBoundary,
  type AdapterCapabilitySummary,
  type CoreIdentityItem,
  type CoreIdentityRef,
  type DefaultTerminalApp,
  type ExternalOpenTuiResult,
  type HarnessAccountsListResult,
  type HarnessAccountSummary,
  type HarnessOpenDesktopResult,
  type HarnessSupplyPoolDocument,
  type OpenTuiResult,
  type SupplyPoolResolveResult,
  type SupplyPoolsGetResult,
  type TerminalAppsResult,
} from "@hikoo-core/ai-law-contracts";
import { slugifyHikooId, validateHikooIdInput } from "../hikoo-id.js";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { useUiBridge, useUiLocale, useUiPreferences } from "./bridge.js";
import { Button, Notice, StatusBadge } from "./controls.js";
import { extractVortexErrorCode } from "./errors.js";
import type { HarnessAdapterSummary, HarnessEntry } from "./harness-manager.js";
import { DirectoryPickerField, Field, Select, focusFormField, type SelectOptionItem } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { ResourceIdField } from "./resource-id-field.js";
import { PaperSegmented, type PaperSegmentedOption } from "./sliding-indicator.js";
import { LightDialog } from "./surfaces.js";
import { desktopRouteBoundaryHint } from "./tui-support.js";
import {
  extractLoginRequiredTarget,
  isValidAbsoluteCwdFormat,
  resolveLoginNavItemId,
  type CliLoginRedirectTarget,
} from "../terminal/cli-workbench-model.js";
import {
  buildCliTerminalSelectOptions,
  dispatchShellDebugLaunch,
  isTerminalCwdError,
  mergeCommittedCombinationIdentity,
  preflightLaunchCwd,
  readLastLaunchIdentityKey,
  readRecentLaunchedIdentities,
  readRememberedLaunchCwd,
  readRememberedLaunchMode,
  readRememberedLaunchModeByKey,
  recordRecentLaunchedIdentity,
  recordRememberedLaunchMode,
  resolveQuickLaunchBlockNotice,
  resolveQuickLaunchPrimaryModeHint,
  resolveQuickLaunchTargetContext,
  type RecentLaunchedIdentity,
} from "./quick-launch-flow.js";

export {
  readRecentLaunchedIdentities,
  readRememberedLaunchCwd,
  readRememberedLaunchMode,
  recordRecentLaunchedIdentity,
  recordRememberedLaunchMode,
  type RecentLaunchedIdentity,
};
import {
  buildQuickLaunchRequest,
  evaluateQuickLaunchState,
  formatIdentityError,
  getIdentityParentHarnessId,
  identityRefKey,
  normalizeWorkbenchItem,
  partitionIdentitiesForCombination,
  prioritizePreferredIdentities,
  resolveEffectiveHarnessCapabilities,
  resolveHandoffResumeIds,
  suggestForkedIdentityId,
  type IdentityCatalogResponse,
  type IdentityGatewaySummary,
  type IdentityWorkbenchItem,
  type QuickLaunchPrimaryMode,
  type QuickLaunchTarget,
} from "./identity-workbench/model.js";
import {
  describeSupplyEntry,
  formatCompactSupplyQuotaLabel,
  formatResolvedBindingSourceLabel,
  resolveEffectiveIdentitySupplyEntries,
  resolveSelectedCandidateFromDecision,
  resolveSupplyEntryQuotaSnapshot,
} from "./identity-workbench/supply-pool-model.js";

export type IdentityQuickLaunchMode = "identity" | "combination" | "workspace" | "handoff";

export interface IdentityQuickLaunchResult {
  mode: "embedded" | "external" | "desktop";
  terminalId?: string;
  terminalApp?: string;
  identityRef: CoreIdentityRef;
  identityName?: string;
  cwd?: string;
  recordId?: string | null;
  nativeSessionId?: string | null;
  pinnedSupplyId?: string;
  directoryApplied?: boolean;
  workspaceIsolation?: boolean;
}

export interface IdentityQuickLaunchDialogProps {
  mode: IdentityQuickLaunchMode;
  identity?: CoreIdentityRef | null;
  combinationId?: string;
  combinationName?: string;
  workspaceId?: string;
  workspaceName?: string;
  preferredIdentityRefs?: readonly CoreIdentityRef[];
  /** Optional targetId hint (e.g. when resuming a record directly from Echoes) to validate TUI support (#8). */
  targetId?: string;
  recordId?: string;
  nativeSessionId?: string | null;
  defaultCwd?: string;
  defaultWorkspaceIsolation?: boolean;
  open: boolean;
  onClose: () => void;
  onExited?: () => void;
  onLaunched?: (result: IdentityQuickLaunchResult) => void;
  onOpenLogin?: (target: CliLoginRedirectTarget) => void;
}

type ComboStrategy = "mounted" | "fork" | "attach" | "create";

const CLI_MODE_ICON = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="3" width="12" height="10" rx="2" />
    <path d="M5 6.5 7 8 5 9.5M8.5 9.5h2.5" />
  </svg>
);

const DESKTOP_MODE_ICON = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="2.75" width="12" height="8.5" rx="1.75" />
    <path d="M5.5 13.5h5M8 11.25v2.25" />
  </svg>
);

export function IdentityQuickLaunchDialog({
  mode,
  identity,
  combinationId,
  combinationName,
  workspaceId,
  workspaceName,
  preferredIdentityRefs,
  targetId,
  recordId,
  nativeSessionId,
  defaultCwd,
  defaultWorkspaceIsolation = false,
  open,
  onClose,
  onExited,
  onLaunched,
  onOpenLogin,
}: IdentityQuickLaunchDialogProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences } = useUiPreferences();
  const idPrefix = useId();

  const preferredTerminal: DefaultTerminalApp = preferences.defaultTerminalApp ?? "cli-workbench";

  const [identities, setIdentities] = useState<IdentityWorkbenchItem[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessEntry[]>([]);
  const [gateways, setGateways] = useState<IdentityGatewaySummary[]>([]);
  const [adapters, setAdapters] = useState<HarnessAdapterSummary[]>([]);
  const [adapterCapabilities, setAdapterCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [harnessCapabilities, setHarnessCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [supplyPool, setSupplyPool] = useState<HarnessSupplyPoolDocument | null>(null);
  const [supplyResolve, setSupplyResolve] = useState<SupplyPoolResolveResult | null>(null);
  const [supplyAccounts, setSupplyAccounts] = useState<HarnessAccountSummary[]>([]);
  const [pinnedSupplyId, setPinnedSupplyId] = useState("");
  const [showOtherSupplies, setShowOtherSupplies] = useState(false);
  const supplyLoadSeqRef = useRef(0);
  const [terminalApps, setTerminalApps] = useState<TerminalAppsResult["apps"]>([]);
  const [defaultExternalAppId, setDefaultExternalAppId] = useState<TerminalAppsResult["defaultApp"]>(null);
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() =>
    supportsEmbeddedTerminal(bridge?.platform),
  );
  const osWriteBoundarySupported = supportsOsWorkspaceWriteBoundary(bridge?.platform);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cwdError, setCwdError] = useState<string | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [shellBusy, setShellBusy] = useState(false);
  const [comboSubmitted, setComboSubmitted] = useState(false);
  const [loginRedirect, setLoginRedirect] = useState<CliLoginRedirectTarget | null>(null);

  const [selectedRefKey, setSelectedRefKey] = useState("");
  const [cwd, setCwd] = useState("");
  const [workspaceIsolation, setWorkspaceIsolation] = useState(Boolean(defaultWorkspaceIsolation));
  const [selectedPrimaryMode, setSelectedPrimaryMode] = useState<QuickLaunchPrimaryMode>("cli");
  const [cliTerminalApp, setCliTerminalApp] = useState<DefaultTerminalApp>(preferredTerminal);

  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const userEditedCwdRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastSyncedModeKeyRef = useRef("");

  const handleCwdChange = useCallback((next: string) => {
    userEditedCwdRef.current = true;
    cwdRef.current = next;
    setCwd(next);
    setCwdError(null);
    setActionError(null);
  }, []);

  // Combination mode state (zero temporary override: mounted / fork / attach / create).
  const [comboStrategy, setComboStrategy] = useState<ComboStrategy>("mounted");
  const [forkSourceKey, setForkSourceKey] = useState("");
  const [attachTargetId, setAttachTargetId] = useState("");
  const [createBaseHarnessId, setCreateBaseHarnessId] = useState("");
  const [newIdentityId, setNewIdentityId] = useState("");
  const [newIdentityName, setNewIdentityName] = useState("");

  const loadSeqRef = useRef(0);

  const existingIdentityIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of identities) {
      if (!item.default && item.ref.identity) set.add(item.ref.identity);
    }
    return set;
  }, [identities]);

  const { mounted: mountedComboIdentities, others: otherComboIdentities } = useMemo(
    () =>
      mode === "combination" && combinationId
        ? partitionIdentitiesForCombination(identities, combinationId)
        : { mounted: [], others: identities },
    [combinationId, identities, mode],
  );

  const attachableDerived = useMemo(
    () => otherComboIdentities.filter((item) => !item.default && Boolean(item.ref.identity)),
    [otherComboIdentities],
  );

  const preferredIdentityRefsRef = useRef(preferredIdentityRefs);
  preferredIdentityRefsRef.current = preferredIdentityRefs;

  const { ordered: orderedIdentities, preferredKeys } = useMemo(
    () => prioritizePreferredIdentities(identities, preferredIdentityRefs),
    [identities, preferredIdentityRefs],
  );

  const identityByKey = useMemo(() => {
    const map = new Map<string, IdentityWorkbenchItem>();
    for (const item of identities) map.set(identityRefKey(item.ref), item);
    return map;
  }, [identities]);

  const [comboIdEdited, setComboIdEdited] = useState(false);
  const comboIdEditedRef = useRef(false);
  comboIdEditedRef.current = comboIdEdited;

  const syncSuggestedForkFields = useCallback(
    (sourceKey: string, allItems: readonly IdentityWorkbenchItem[], forceId = false) => {
      const src = allItems.find((item) => identityRefKey(item.ref) === sourceKey);
      const idSet = new Set(allItems.filter((i) => !i.default && i.ref.identity).map((i) => i.ref.identity!));
      const srcSlug = src?.ref.identity ?? src?.ref.harness ?? "identity";
      const suffix = combinationId || "combo";
      if (forceId || !comboIdEditedRef.current) {
        setNewIdentityId(suggestForkedIdentityId(srcSlug, suffix, idSet));
      }
      const comboLabel = combinationName || combinationId || tr("shared.identity.toolKindCombo", "组合");
      setNewIdentityName(src ? `${src.name} · ${comboLabel}` : comboLabel);
    },
    [combinationId, combinationName],
  );

  const syncSuggestedForkFieldsRef = useRef(syncSuggestedForkFields);
  syncSuggestedForkFieldsRef.current = syncSuggestedForkFields;
  const identityPropRef = useRef(identity);
  identityPropRef.current = identity;
  const defaultCwdPropRef = useRef(defaultCwd);
  defaultCwdPropRef.current = defaultCwd;
  const defaultWorkspaceIsolationPropRef = useRef(defaultWorkspaceIsolation);
  defaultWorkspaceIsolationPropRef.current = defaultWorkspaceIsolation;
  const preferredTerminalRef = useRef(preferredTerminal);
  preferredTerminalRef.current = preferredTerminal;
  const combinationIdRef = useRef(combinationId);
  combinationIdRef.current = combinationId;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    if (!open || !bridge) {
      wasOpenRef.current = false;
      loadSeqRef.current += 1;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    userEditedCwdRef.current = false;
    lastSyncedModeKeyRef.current = "";
    setComboIdEdited(false);
    comboIdEditedRef.current = false;

    const seq = ++loadSeqRef.current;
    const initIdentity = identityPropRef.current;
    const initDefaultCwd = defaultCwdPropRef.current?.trim() || "";
    const initMode = modeRef.current;
    const initComboId = combinationIdRef.current;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setCwdError(null);
    setLoginRedirect(null);
    setComboSubmitted(false);
    setPinnedSupplyId("");
    setShowOtherSupplies(false);
    setSupplyPool(null);
    setSupplyResolve(null);
    setWorkspaceIsolation(Boolean(defaultWorkspaceIsolationPropRef.current));
    setCliTerminalApp(preferredTerminalRef.current);
    setSelectedPrimaryMode(readRememberedLaunchMode(initIdentity) ?? "cli");

    const initialCwd = initDefaultCwd || readRememberedLaunchCwd(initIdentity);
    cwdRef.current = initialCwd;
    setCwd(initialCwd);

    void Promise.allSettled([
      bridge.invoke<IdentityCatalogResponse>("core.identities.catalog", { includeDocument: true }),
      bridge.invoke<{ harnesses: HarnessEntry[]; adapters?: HarnessAdapterSummary[] }>("harnesses.list", {}),
      bridge.invoke<TerminalAppsResult>("locations.terminalApps", {}),
    ])
      .then(([catRes, harRes, appsRes]) => {
        if (seq !== loadSeqRef.current) return;
        const nextIdentities =
          catRes.status === "fulfilled" ? (catRes.value.identities ?? []).map(normalizeWorkbenchItem) : [];
        const nextGateways = catRes.status === "fulfilled" ? (catRes.value.gateways ?? []) : [];
        const nextHarnesses = harRes.status === "fulfilled" ? (harRes.value.harnesses ?? []) : [];
        const nextAdapters = harRes.status === "fulfilled" ? (harRes.value.adapters ?? []) : [];
        const nextApps = appsRes.status === "fulfilled" ? (appsRes.value.apps ?? []) : [];
        const nextDefaultExternal = appsRes.status === "fulfilled" ? (appsRes.value.defaultApp ?? null) : null;
        const nextEmbeddedSupported =
          appsRes.status === "fulfilled" && typeof appsRes.value.embeddedSupported === "boolean"
            ? appsRes.value.embeddedSupported
            : supportsEmbeddedTerminal(bridge?.platform);
        const nextAdapterCaps: Record<string, AdapterCapabilitySummary> =
          catRes.status === "fulfilled" && catRes.value.adapterCapabilities ? catRes.value.adapterCapabilities : {};
        const nextHarnessCaps: Record<string, AdapterCapabilitySummary> =
          catRes.status === "fulfilled" && catRes.value.harnessCapabilities ? catRes.value.harnessCapabilities : {};

        setIdentities(nextIdentities);
        setGateways(nextGateways);
        setHarnesses(nextHarnesses);
        setAdapters(nextAdapters);
        setAdapterCapabilities(nextAdapterCaps);
        setHarnessCapabilities(nextHarnessCaps);
        setTerminalApps(nextApps);
        setDefaultExternalAppId(nextDefaultExternal);
        setEmbeddedSupported(nextEmbeddedSupported);

        if (catRes.status === "rejected") {
          setLoadError(formatIdentityError(catRes.reason));
          return;
        }

        if (initMode === "combination" && initComboId) {
          const { mounted, others } = partitionIdentitiesForCombination(nextIdentities, initComboId);
          const firstSource = others[0] ?? mounted[0];
          const firstSourceKey = firstSource ? identityRefKey(firstSource.ref) : "";
          setForkSourceKey(firstSourceKey);
          const firstDerived = others.find((item) => !item.default && item.ref.identity);
          setAttachTargetId(firstDerived?.ref.identity ?? "");
          setCreateBaseHarnessId(nextHarnesses[0]?.id ?? "");

          if (mounted.length > 0) {
            setComboStrategy("mounted");
            setSelectedRefKey(identityRefKey(mounted[0].ref));
          } else if (firstSource) {
            setComboStrategy("fork");
            syncSuggestedForkFieldsRef.current(firstSourceKey, nextIdentities);
          } else {
            setComboStrategy("create");
            syncSuggestedForkFieldsRef.current(nextHarnesses[0]?.id ?? "base", nextIdentities);
          }
        } else {
          if (initIdentity) {
            const lockedKey = identityRefKey(initIdentity);
            setSelectedRefKey(lockedKey);
            if (!userEditedCwdRef.current && !defaultCwdPropRef.current?.trim()) {
              const remembered = readRememberedLaunchCwd(initIdentity);
              if (remembered) {
                cwdRef.current = remembered;
                setCwd(remembered);
              }
            }
          } else {
            const { ordered, preferredKeys: prefKeys } = prioritizePreferredIdentities(
              nextIdentities,
              preferredIdentityRefsRef.current,
            );
            const lastKey = readLastLaunchIdentityKey();
            const fallback =
              ordered.find((item) => prefKeys.has(identityRefKey(item.ref))) ??
              ordered.find((item) => identityRefKey(item.ref) === lastKey) ??
              ordered.find((item) => !item.default) ??
              ordered[0];
            if (fallback) {
              const key = identityRefKey(fallback.ref);
              setSelectedRefKey(key);
              if (!userEditedCwdRef.current && !defaultCwdPropRef.current?.trim()) {
                const remembered = readRememberedLaunchCwd(fallback.ref);
                if (remembered) {
                  cwdRef.current = remembered;
                  setCwd(remembered);
                }
              }
            }
          }
        }
      })
      .finally(() => {
        if (seq === loadSeqRef.current) setLoading(false);
      });
  }, [bridge, open]);

  useEffect(() => {
    if (!open || userEditedCwdRef.current) return;
    const trimmed = defaultCwd?.trim() ?? "";
    if (trimmed && trimmed !== cwdRef.current) {
      cwdRef.current = trimmed;
      setCwd(trimmed);
    }
  }, [open, defaultCwd]);

  const allIdentityOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    const associatedLabel = tr("shared.launch.associatedTag", "工作区关联");
    const baseTag = tr("shared.identity.baseTag", "基类");
    const harnessNameById = new Map(harnesses.map((h) => [h.id, h.name]));
    return orderedIdentities.map((item) => {
      const key = identityRefKey(item.ref);
      const baseLabel = item.default ? `${item.name} · ${baseTag}` : item.name;
      const parentName = !item.default && item.harnessId ? harnessNameById.get(item.harnessId) : undefined;
      return {
        value: key,
        label: preferredKeys.has(key) ? `${baseLabel} · ${associatedLabel}` : baseLabel,
        ...(parentName && parentName !== item.name ? { description: parentName } : {}),
      };
    });
  }, [harnesses, locale, orderedIdentities, preferredKeys]);

  const mountedComboOptions = useMemo<SelectOptionItem[]>(
    () =>
      mountedComboIdentities.map((item) => ({
        value: identityRefKey(item.ref),
        label: item.name,
      })),
    [mountedComboIdentities],
  );

  const attachableDerivedOptions = useMemo<SelectOptionItem[]>(
    () =>
      attachableDerived.map((item) => ({
        value: item.ref.identity ?? item.id,
        label: item.name,
      })),
    [attachableDerived],
  );

  const baseHarnessOptions = useMemo<SelectOptionItem[]>(
    () => harnesses.map((h) => ({ value: h.id, label: h.name })),
    [harnesses],
  );

  const comboStrategyOptions = useMemo<readonly PaperSegmentedOption<ComboStrategy>[]>(() => {
    void locale;
    return [
      {
        value: "mounted",
        label: tr("shared.launch.comboTabMounted", "已挂载 ({count})", { count: mountedComboIdentities.length }),
        disabled: mountedComboIdentities.length === 0,
      },
      {
        value: "fork",
        label: tr("shared.launch.comboTabFork", "复制新身份"),
        disabled: identities.length === 0,
      },
      {
        value: "attach",
        label: tr("shared.launch.comboTabAttach", "加入已有"),
        disabled: attachableDerived.length === 0,
      },
      {
        value: "create",
        label: tr("shared.launch.comboTabCreate", "从基类新建"),
        disabled: harnesses.length === 0,
      },
    ];
  }, [attachableDerived.length, harnesses.length, identities.length, locale, mountedComboIdentities.length]);

  const lockedIdentityItem = identity ? identityByKey.get(identityRefKey(identity)) : undefined;
  const trimmedRecordId = recordId?.trim() || "";
  const trimmedNativeSessionId = nativeSessionId?.trim() || "";
  const isRecordResume = mode === "handoff" && Boolean(trimmedRecordId);
  const isHandoffResume = mode === "handoff" && Boolean(trimmedRecordId || trimmedNativeSessionId);
  const activeIdentityItem =
    mode === "combination"
      ? comboStrategy === "mounted"
        ? identityByKey.get(selectedRefKey)
        : undefined
      : lockedIdentityItem ?? identityByKey.get(selectedRefKey);

  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessEntry>();
    for (const h of harnesses) map.set(h.id, h);
    return map;
  }, [harnesses]);

  const adaptersByTarget = useMemo(() => {
    const map = new Map<string, HarnessAdapterSummary>();
    for (const adapter of adapters) map.set(adapter.targetId, adapter);
    return map;
  }, [adapters]);

  const harnessTargetById = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of harnesses) map.set(h.id, h.targetId);
    return map;
  }, [harnesses]);

  const { effectiveHarnessId, activeTargetRefKey, effectiveTargetId, effectiveRouteMode } = useMemo(
    () =>
      resolveQuickLaunchTargetContext({
        mode,
        comboStrategy,
        isRecordResume,
        identity,
        targetId,
        selectedRefKey,
        forkSourceKey,
        attachTargetId,
        createBaseHarnessId,
        lockedIdentityItem,
        activeIdentityItem,
        attachableDerived,
        identityByKey,
        harnessTargetById,
      }),
    [
      activeIdentityItem,
      attachTargetId,
      attachableDerived,
      comboStrategy,
      createBaseHarnessId,
      forkSourceKey,
      harnessTargetById,
      identity,
      identityByKey,
      isRecordResume,
      lockedIdentityItem,
      mode,
      selectedRefKey,
      targetId,
    ],
  );

  useEffect(() => {
    if (!open || loading || !activeTargetRefKey) return;
    if (activeTargetRefKey === lastSyncedModeKeyRef.current) return;
    lastSyncedModeKeyRef.current = activeTargetRefKey;
    setSelectedPrimaryMode(readRememberedLaunchModeByKey(activeTargetRefKey) ?? "cli");
  }, [activeTargetRefKey, loading, open]);

  const effectiveHarness = effectiveHarnessId ? harnessById.get(effectiveHarnessId) : undefined;
  const effectiveCapabilities = useMemo(
    () =>
      resolveEffectiveHarnessCapabilities({
        harnessId: effectiveHarnessId,
        targetId: effectiveTargetId,
        harness: effectiveHarness,
        harnessCapabilities,
        adapterCapabilities,
        adaptersByTarget,
      }),
    [
      adapterCapabilities,
      adaptersByTarget,
      effectiveHarness,
      effectiveHarnessId,
      effectiveTargetId,
      harnessCapabilities,
    ],
  );
  const launchableExternalIds = useMemo(
    () => terminalApps.filter((app) => app.launchable).map((app) => app.id),
    [terminalApps],
  );
  const hasLaunchableExternal = launchableExternalIds.length > 0;
  const preferredExternalApp = useMemo(
    () =>
      terminalApps.find((app) => app.launchable && app.id === defaultExternalAppId) ??
      terminalApps.find((app) => app.launchable) ??
      null,
    [defaultExternalAppId, terminalApps],
  );

  const requestedTarget: QuickLaunchTarget =
    selectedPrimaryMode === "desktop" ? "native-desktop" : cliTerminalApp;

  const launchState = useMemo(
    () =>
      evaluateQuickLaunchState({
        hasTarget: !loading && Boolean(effectiveHarnessId || effectiveTargetId),
        capabilities: effectiveCapabilities,
        routeMode: effectiveRouteMode,
        isHandoffResume,
        isRecordResume,
        isCombination: mode === "combination",
        preferredTerminal: cliTerminalApp,
        selectedTarget: requestedTarget,
        embeddedTerminalSupported: embeddedSupported,
        hasLaunchableExternalTerminal: loading ? true : hasLaunchableExternal,
        availableExternalTerminalIds: loading ? undefined : launchableExternalIds,
      }),
    [
      cliTerminalApp,
      effectiveCapabilities,
      effectiveHarnessId,
      effectiveRouteMode,
      effectiveTargetId,
      embeddedSupported,
      hasLaunchableExternal,
      isHandoffResume,
      isRecordResume,
      launchableExternalIds,
      loading,
      mode,
      requestedTarget,
    ],
  );

  const resolvedExternalApp = useMemo(() => {
    const target = launchState.resolvedTarget;
    if (target && target !== "auto" && target !== "cli-workbench" && target !== "native-desktop") {
      const explicit = terminalApps.find((app) => app.launchable && app.id === target);
      if (explicit) return explicit;
    }
    return preferredExternalApp;
  }, [launchState.resolvedTarget, preferredExternalApp, terminalApps]);

  const effectiveLaunchTarget: QuickLaunchTarget =
    launchState.resolvedTarget ?? (launchState.canDesktop ? "native-desktop" : cliTerminalApp);

  const effectiveCliTerminal: DefaultTerminalApp =
    launchState.resolvedTarget && launchState.resolvedTarget !== "native-desktop"
      ? launchState.resolvedTarget
      : cliTerminalApp;

  const primaryModeOptions = useMemo<readonly PaperSegmentedOption<QuickLaunchPrimaryMode>[]>(() => {
    void locale;
    return [
      {
        value: "cli",
        label: tr("shared.launch.modeCli", "CLI 终端"),
        icon: CLI_MODE_ICON,
      },
      {
        value: "desktop",
        label: tr("shared.launch.modeDesktop", "原生桌面端"),
        icon: DESKTOP_MODE_ICON,
        disabled: !launchState.desktopSelectable,
        title: launchState.desktopDisabledReason
          ? desktopRouteBoundaryHint(launchState.desktopDisabledReason)
          : undefined,
      },
    ];
  }, [launchState.desktopDisabledReason, launchState.desktopSelectable, locale]);

  const primaryModeHint = useMemo(() => {
    void locale;
    return resolveQuickLaunchPrimaryModeHint(launchState);
  }, [launchState, locale]);

  const cliTerminalOptions = useMemo(() => {
    void locale;
    return buildCliTerminalSelectOptions({
      canTui: launchState.canTui,
      embeddedSupported,
      hasLaunchableExternal,
      terminalApps,
      effectiveCliTerminal,
    });
  }, [effectiveCliTerminal, embeddedSupported, hasLaunchableExternal, launchState.canTui, locale, terminalApps]);

  const blockNotice = useMemo(() => {
    void locale;
    return resolveQuickLaunchBlockNotice(launchState.blockReason);
  }, [launchState.blockReason, locale]);

  const showCliTerminalPicker =
    launchState.canLaunch && !launchState.effectiveIsDesktop && cliTerminalOptions.length > 1;

  const cliTerminalHint = useMemo(() => {
    void locale;
    if (!embeddedSupported) {
      return tr(
        "shared.launch.externalTerminalOverrideHint",
        "当前环境内置终端不可用，将使用外部终端启动；此处切换仅对本次启动生效。",
      );
    }
    return tr("shared.launch.terminalOverrideHint", "默认沿用全局设置，此处切换仅对本次启动生效。");
  }, [embeddedSupported, locale]);

  const supplyPreviewRef = useMemo<CoreIdentityRef | null>(() => {
    if (isRecordResume) return null;
    if (identity) return identity;
    if (activeIdentityItem?.ref) return activeIdentityItem.ref;
    if (effectiveHarnessId) return { harness: effectiveHarnessId };
    return null;
  }, [activeIdentityItem?.ref, effectiveHarnessId, identity, isRecordResume]);

  const supplyPreviewRefKey = supplyPreviewRef ? identityRefKey(supplyPreviewRef) : "";

  useEffect(() => {
    setPinnedSupplyId("");
    setShowOtherSupplies(false);
    if (!open || loading || !bridge || isRecordResume || launchState.effectiveIsDesktop || !effectiveTargetId || !supplyPreviewRef) {
      setSupplyPool(null);
      setSupplyResolve(null);
      setSupplyAccounts([]);
      return;
    }
    const seq = ++supplyLoadSeqRef.current;
    void Promise.allSettled([
      bridge.invoke<SupplyPoolsGetResult>("supplyPools.get", { targetId: effectiveTargetId }),
      bridge.invoke<SupplyPoolResolveResult>("supplyPools.resolve", {
        ref: supplyPreviewRef,
        callerScope: "human",
        advanceCursor: false,
      }),
      bridge.invoke<HarnessAccountsListResult>("harnessAccounts.list", { targetId: effectiveTargetId }),
    ]).then(([poolRes, resolveRes, accRes]) => {
      if (seq !== supplyLoadSeqRef.current) return;
      if (poolRes.status === "fulfilled" && poolRes.value?.pool && Array.isArray(poolRes.value.pool.entries)) {
        setSupplyPool(poolRes.value.pool);
      } else {
        setSupplyPool(null);
      }
      if (resolveRes.status === "fulfilled" && resolveRes.value && Array.isArray(resolveRes.value.candidates)) {
        setSupplyResolve(resolveRes.value);
      } else {
        setSupplyResolve(null);
      }
      if (accRes.status === "fulfilled" && Array.isArray(accRes.value?.accounts)) {
        setSupplyAccounts(accRes.value.accounts);
      } else {
        setSupplyAccounts([]);
      }
    });
  }, [bridge, effectiveTargetId, isRecordResume, launchState.effectiveIsDesktop, loading, open, supplyPreviewRefKey]);

  const supplyAccountsById = useMemo(
    () => new Map(supplyAccounts.map((acc) => [acc.id, acc])),
    [supplyAccounts],
  );
  const supplyGatewaysById = useMemo(
    () => new Map(gateways.map((gw) => [gw.id, gw])),
    [gateways],
  );

  const { supplySelectOptions, otherCompatibleSupplyCount } = useMemo(() => {
    void locale;
    if (!supplyPool || !effectiveTargetId) {
      return { supplySelectOptions: [] as SelectOptionItem[], otherCompatibleSupplyCount: 0 };
    }
    const ctx = {
      targetId: effectiveTargetId,
      accountsById: supplyAccountsById,
      gatewaysById: supplyGatewaysById,
    };
    const candById = new Map((supplyResolve?.candidates ?? []).map((c) => [c.entry.id, c]));
    const selectedCand = resolveSelectedCandidateFromDecision(supplyResolve);
    const effectiveEntries =
      supplyResolve && supplyResolve.candidates.length > 0
        ? supplyResolve.candidates.map((c) => c.entry)
        : resolveEffectiveIdentitySupplyEntries(supplyPool, activeIdentityItem?.supply);
    const effectiveIds = new Set(effectiveEntries.map((entry) => entry.id));

    const formatEntryOption = (
      entry: HarnessSupplyPoolDocument["entries"][number],
      group: string,
      isOther: boolean,
    ): SelectOptionItem => {
      const meta = describeSupplyEntry(entry, ctx);
      const cand = candById.get(entry.id) ?? null;
      const snap = resolveSupplyEntryQuotaSnapshot(entry, {
        ...ctx,
        harnessQuota: effectiveHarness?.quota ?? null,
        candidate: cand,
      });
      const quotaText = formatCompactSupplyQuotaLabel(snap, locale);
      const displayTitle = isOther
        ? `${meta.title} (${tr("shared.supplyPool.quickLaunchTempShort", "临时")})`
        : meta.title;
      const labelParts = [displayTitle];
      if (quotaText) labelParts.push(quotaText);
      const descParts: string[] = [];
      if (cand?.activeRoute?.providerName?.trim()) descParts.push(cand.activeRoute.providerName.trim());
      if (cand && !cand.available) descParts.push(tr("shared.supplyPool.unavailableTag", "当前不可用"));
      if (isOther) descParts.push(tr("shared.supplyPool.quickLaunchTempTag", "仅本次临时使用"));
      return {
        value: entry.id,
        label: labelParts.join(" · "),
        ...(descParts.length > 0 ? { description: descParts.join(" · ") } : {}),
        group,
      };
    };

    let autoLabel: string;
    if (selectedCand) {
      const predictedName =
        formatResolvedBindingSourceLabel(selectedCand, ctx) ??
        describeSupplyEntry(selectedCand.entry, ctx).title;
      const snap = resolveSupplyEntryQuotaSnapshot(selectedCand.entry, {
        ...ctx,
        harnessQuota: effectiveHarness?.quota ?? null,
        candidate: selectedCand,
      });
      const quotaText = formatCompactSupplyQuotaLabel(snap, locale);
      const fullPredicted = quotaText ? `${predictedName} · ${quotaText}` : predictedName;
      autoLabel = tr("shared.supplyPool.quickLaunchAuto", "自动（当前预计：{label}）", {
        label: fullPredicted,
      });
    } else if (supplyResolve?.poolBlocked) {
      autoLabel = tr("shared.supplyPool.quickLaunchAutoBlocked", "自动（当前暂无可用源）");
    } else {
      autoLabel = tr("shared.supplyPool.quickLaunchAutoEmpty", "自动（按供给池调度）");
    }

    const opts: SelectOptionItem[] = [{ value: "", label: autoLabel }];
    const effectiveGroupLabel = tr("shared.supplyPool.quickLaunchGroupEffective", "当前身份有效供给源");
    for (const entry of effectiveEntries) {
      opts.push(formatEntryOption(entry, effectiveGroupLabel, false));
    }

    const otherEntries = supplyPool.entries.filter((entry) => !effectiveIds.has(entry.id));
    if (otherEntries.length > 0 && (showOtherSupplies || otherEntries.some((entry) => entry.id === pinnedSupplyId))) {
      const otherGroupLabel = tr(
        "shared.supplyPool.quickLaunchGroupOther",
        "同引擎其他供给源（仅本次临时使用）",
      );
      for (const entry of otherEntries) {
        opts.push(formatEntryOption(entry, otherGroupLabel, true));
      }
    }

    return {
      supplySelectOptions: opts,
      otherCompatibleSupplyCount: otherEntries.length,
    };
  }, [
    activeIdentityItem?.supply,
    effectiveHarness?.quota,
    effectiveTargetId,
    locale,
    pinnedSupplyId,
    showOtherSupplies,
    supplyAccountsById,
    supplyGatewaysById,
    supplyPool,
    supplyResolve,
  ]);

  const showSupplyPicker =
    !isRecordResume &&
    launchState.canLaunch &&
    !launchState.effectiveIsDesktop &&
    Boolean(supplyPool && supplyPool.entries.length > 0 && supplySelectOptions.length > 0);

  const launchResolvedIdentity = async (
    targetRef: CoreIdentityRef,
    targetName: string,
    targetHarnessId: string | undefined,
    targetAvatar: string | undefined,
    useRecordId?: string,
    useNativeSessionId?: string,
  ) => {
    if (!bridge || !launchState.resolvedTarget) return;
    const trimmedCwd = launchState.showCwdField ? cwd.trim() : "";
    if (!useRecordId && launchState.showCwdField && launchState.requiresCwd && !trimmedCwd) {
      throw new Error(tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"));
    }
    if (!useRecordId && launchState.showCwdField && trimmedCwd && !isValidAbsoluteCwdFormat(trimmedCwd)) {
      throw new Error(
        tr("shared.cli.invalidCwdFormat", "工作目录无效：请输入已存在的绝对路径（例如 /Users/you/project）后再启动。"),
      );
    }
    const key = identityRefKey(targetRef);
    const applyWorkspaceIsolation = !useRecordId && !launchState.effectiveIsDesktop && workspaceIsolation;
    const activePinnedSupplyId =
      !useRecordId && !launchState.effectiveIsDesktop && pinnedSupplyId.trim()
        ? pinnedSupplyId.trim()
        : undefined;
    const request = buildQuickLaunchRequest({
      terminalApp: launchState.resolvedTarget,
      targetRef,
      cwd: trimmedCwd,
      recordId: useRecordId,
      nativeSessionId: useNativeSessionId,
      pinnedSupplyId: activePinnedSupplyId,
      supportsDesktopDirectory: launchState.desktopDirectorySupported,
      workspaceIsolation: applyWorkspaceIsolation,
    });

    if (request.method === "locations.openDesktop") {
      const desktopRes = await bridge.invoke<HarnessOpenDesktopResult>(request.method, request.params);
      if (desktopRes?.opened === false) {
        throw new Error(tr("shared.launch.errDesktopOpenFailed", "未能打开原生桌面端，请检查本机客户端是否可用。"));
      }
      if (!useRecordId) {
        recordRememberedLaunchMode(key, "desktop");
        recordRecentLaunchedIdentity({
          key,
          ref: targetRef,
          name: targetName,
          harnessId: targetHarnessId,
          avatar: targetAvatar,
          cwd: desktopRes?.directoryApplied === false ? "" : (request.params.cwd ?? ""),
        });
      }
      onLaunched?.({
        mode: "desktop",
        identityRef: targetRef,
        identityName: targetName,
        ...(request.params.cwd ? { cwd: request.params.cwd } : {}),
        ...(desktopRes?.directoryApplied !== undefined ? { directoryApplied: desktopRes.directoryApplied } : {}),
      });
      onClose();
      return;
    }

    if (request.method === "sessions.openTui") {
      const res = await bridge.invoke<OpenTuiResult>(request.method, request.params);
      const resolvedRef: CoreIdentityRef = res?.session?.meta?.identityId
        ? { identity: res.session.meta.identityId }
        : res?.session?.meta?.harnessId
          ? { harness: res.session.meta.harnessId }
          : targetRef;
      const resolvedName = res?.session?.meta?.identityName ?? targetName;
      if (!useRecordId) {
        recordRememberedLaunchMode(key, "cli");
        recordRecentLaunchedIdentity({
          key,
          ref: targetRef,
          name: targetName,
          harnessId: targetHarnessId,
          avatar: targetAvatar,
          cwd: res?.session?.cwd ?? trimmedCwd,
        });
      }
      onLaunched?.({
        mode: "embedded",
        terminalId: res?.session?.terminalId,
        terminalApp: "cli-workbench",
        identityRef: resolvedRef,
        identityName: resolvedName,
        cwd: res?.session?.cwd ?? trimmedCwd,
        recordId: res?.session?.meta?.recordId ?? useRecordId ?? null,
        nativeSessionId: res?.nativeSessionId ?? useNativeSessionId ?? null,
        ...(activePinnedSupplyId ? { pinnedSupplyId: activePinnedSupplyId } : {}),
        ...(applyWorkspaceIsolation ? { workspaceIsolation: true } : {}),
      });
      onClose();
      return;
    }

    const extRes = await bridge.invoke<ExternalOpenTuiResult>(request.method, request.params);
    if (!useRecordId) {
      recordRememberedLaunchMode(key, "cli");
      recordRecentLaunchedIdentity({
        key,
        ref: targetRef,
        name: targetName,
        harnessId: targetHarnessId,
        avatar: targetAvatar,
        cwd: trimmedCwd,
      });
    }
    onLaunched?.({
      mode: "external",
      terminalApp: extRes?.terminalApp ?? launchState.resolvedTarget,
      identityRef: targetRef,
      identityName: targetName,
      cwd: trimmedCwd,
      recordId: extRes?.recordId ?? useRecordId ?? null,
      nativeSessionId: extRes?.nativeSessionId ?? useNativeSessionId ?? null,
      ...(activePinnedSupplyId ? { pinnedSupplyId: activePinnedSupplyId } : {}),
      ...(applyWorkspaceIsolation ? { workspaceIsolation: true } : {}),
    });
    onClose();
  };

  const handleSubmitLaunch = async () => {
    if (!bridge || loading || submitBusy || shellBusy || !launchState.canLaunch) return;
    setActionError(null);
    setCwdError(null);
    if (mode === "combination" && combinationId && (comboStrategy === "fork" || comboStrategy === "create")) {
      setComboSubmitted(true);
      const idCheck = validateHikooIdInput(newIdentityId, {
        required: true,
        existingIds: existingIdentityIds,
      });
      if (!idCheck.valid) {
        setActionError(idCheck.message);
        focusFormField(comboStrategy === "fork" ? `${idPrefix}-fork-id` : `${idPrefix}-create-id`);
        return;
      }
    }
    setSubmitBusy(true);
    setLoginRedirect(null);
    let attemptedLoginTarget: CliLoginRedirectTarget | null = null;
    try {
      // Pre-validate CWD syntax and directory existence BEFORE any write RPC (copy / attachCombination)
      // so combination fork/create flows never leave orphan derived identities behind.
      if (!isRecordResume && launchState.showCwdField) {
        const shouldCheckExistence = mode === "combination" && comboStrategy !== "mounted";
        const preflight = await preflightLaunchCwd({
          invoke: (method, params) => bridge.invoke(method, params),
          cwd,
          required: launchState.requiresCwd,
          checkExists: shouldCheckExistence,
          showCwdField: launchState.showCwdField,
        });
        if (!preflight.ok) {
          setCwdError(preflight.error);
          setActionError(preflight.error);
          focusFormField(`${idPrefix}-cwd`);
          return;
        }
      }

      if (mode === "combination" && combinationId) {
        const commitAndSwitchToMounted = (committedItem: IdentityWorkbenchItem) => {
          const merged = mergeCommittedCombinationIdentity({
            identities,
            committedItem,
            combinationId,
          });
          setIdentities(merged.identities);
          setComboStrategy(merged.nextStrategy);
          setSelectedRefKey(merged.nextSelectedRefKey);
        };
        if (comboStrategy === "mounted") {
          const picked = identityByKey.get(selectedRefKey);
          if (!picked) throw new Error(tr("shared.launch.errPickIdentity", "请选择一个身份。"));
          const pickedHarnessId = getIdentityParentHarnessId(picked);
          attemptedLoginTarget = { harnessId: pickedHarnessId, identityId: picked.ref.identity };
          await launchResolvedIdentity(picked.ref, picked.name, pickedHarnessId, picked.avatar);
          return;
        }
        if (comboStrategy === "fork") {
          const source = identityByKey.get(forkSourceKey);
          if (!source) throw new Error(tr("shared.launch.errPickSource", "请选择要复制的源身份。"));
          const trimmedNewId = newIdentityId.trim();
          if (!trimmedNewId) throw new Error(tr("shared.launch.errNeedNewId", "请填写新身份 ID。"));
          const copiedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
            ...source.ref,
            newId: trimmedNewId,
            ...(newIdentityName.trim() ? { name: newIdentityName.trim() } : {}),
            combinationId,
          });
          const copied = normalizeWorkbenchItem(copiedRaw);
          commitAndSwitchToMounted(copied);
          const copiedHarnessId = getIdentityParentHarnessId(copied);
          attemptedLoginTarget = { harnessId: copiedHarnessId, identityId: copied.ref.identity };
          await launchResolvedIdentity(copied.ref, copied.name, copiedHarnessId, copied.avatar);
          return;
        }
        if (comboStrategy === "attach") {
          const target = identities.find((item) => !item.default && item.ref.identity === attachTargetId);
          if (!target || !target.ref.identity) {
            throw new Error(tr("shared.launch.errPickIdentity", "请选择一个已有派生身份。"));
          }
          const savedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.attachCombination", {
            identity: target.ref.identity,
            combinationId,
          });
          const saved = normalizeWorkbenchItem(savedRaw);
          commitAndSwitchToMounted(saved);
          const savedHarnessId = getIdentityParentHarnessId(saved);
          attemptedLoginTarget = { harnessId: savedHarnessId, identityId: saved.ref.identity };
          await launchResolvedIdentity(saved.ref, saved.name, savedHarnessId, saved.avatar);
          return;
        }
        const trimmedNewId = newIdentityId.trim();
        if (!createBaseHarnessId) throw new Error(tr("shared.launch.errPickBase", "请选择父级基类 Harness。"));
        if (!trimmedNewId) throw new Error(tr("shared.launch.errNeedNewId", "请填写新身份 ID。"));
        const createdRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
          harness: createBaseHarnessId,
          newId: trimmedNewId,
          ...(newIdentityName.trim() ? { name: newIdentityName.trim() } : {}),
          combinationId,
        });
        const created = normalizeWorkbenchItem(createdRaw);
        commitAndSwitchToMounted(created);
        const createdHarnessId = getIdentityParentHarnessId(created) ?? createBaseHarnessId;
        attemptedLoginTarget = { harnessId: createdHarnessId, identityId: created.ref.identity };
        await launchResolvedIdentity(created.ref, created.name, createdHarnessId, created.avatar);
        return;
      }

      if (isRecordResume) {
        const fallbackRef: CoreIdentityRef = identity ?? activeIdentityItem?.ref ?? { harness: "" };
        const resumeHarnessId = activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : fallbackRef.harness;
        attemptedLoginTarget = { harnessId: resumeHarnessId, identityId: fallbackRef.identity };
        await launchResolvedIdentity(
          fallbackRef,
          activeIdentityItem?.name ?? "",
          resumeHarnessId,
          activeIdentityItem?.avatar,
          trimmedRecordId,
        );
        return;
      }

      const targetRef = identity ?? activeIdentityItem?.ref;
      if (!targetRef) throw new Error(tr("shared.launch.errPickIdentity", "请选择一个身份。"));
      const targetName = activeIdentityItem?.name ?? (targetRef.identity ?? targetRef.harness ?? "");
      const targetHarnessId = activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : targetRef.harness;
      attemptedLoginTarget = { harnessId: targetHarnessId, identityId: targetRef.identity };
      const resumeIds = resolveHandoffResumeIds({
        mode,
        lockedIdentity: identity,
        targetRef,
        recordId,
        nativeSessionId,
      });
      await launchResolvedIdentity(
        targetRef,
        targetName,
        targetHarnessId,
        activeIdentityItem?.avatar,
        resumeIds.recordId,
        resumeIds.nativeSessionId,
      );
    } catch (error) {
      if (extractVortexErrorCode(error) === "TERMINAL_PLATFORM_UNSUPPORTED") {
        setEmbeddedSupported(false);
      }
      const targetRef = identity ?? activeIdentityItem?.ref;
      const loginTarget = extractLoginRequiredTarget(
        error,
        attemptedLoginTarget ?? {
          harnessId: activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : targetRef?.harness,
          identityId: targetRef?.identity,
        },
      );
      setLoginRedirect(loginTarget);
      const formatted = formatIdentityError(error);
      if (isTerminalCwdError(error)) {
        setCwdError(formatted);
        focusFormField(`${idPrefix}-cwd`);
      }
      setActionError(formatted);
    } finally {
      setSubmitBusy(false);
    }
  };

  const handleOpenShellDebug = async () => {
    if (!bridge || loading || shellBusy || submitBusy || !canOpenShellDebug) return;
    const targetRef = identity ?? activeIdentityItem?.ref;
    if (!targetRef) return;
    setActionError(null);
    setCwdError(null);
    const trimmedCwd = cwd.trim();
    if (trimmedCwd && !isValidAbsoluteCwdFormat(trimmedCwd)) {
      const msg = tr(
        "shared.cli.invalidCwdFormat",
        "工作目录无效：请输入合法的绝对路径（例如 /Users/you/project）后再启动。",
      );
      setCwdError(msg);
      setActionError(msg);
      focusFormField(`${idPrefix}-cwd`);
      return;
    }
    setShellBusy(true);
    try {
      const result = await dispatchShellDebugLaunch({
        invoke: (method, params) => bridge.invoke(method, params),
        targetRef,
        cwd: trimmedCwd || undefined,
        terminalApp: effectiveCliTerminal,
        embeddedSupported,
      });
      if (result.opened === false) return;
      onClose();
      if (result.targetKind === "workbench") {
        void bridge
          .invoke("shell.navigate", {
            pageId: "written-chat",
            tab: "cli-groups",
            ...(result.terminalId ? { itemId: result.terminalId } : {}),
            ...(result.cwd ? { cwd: result.cwd } : {}),
          })
          .catch(() => undefined);
        onLaunched?.({
          mode: "embedded",
          terminalId: result.terminalId,
          terminalApp: "cli-workbench",
          identityRef: targetRef,
          identityName: activeIdentityItem?.name,
          ...(result.cwd ? { cwd: result.cwd } : {}),
        });
      } else if (result.mode === "embedded") {
        void bridge
          .invoke("shell.focusTerminal", result.terminalId ? { terminalId: result.terminalId } : {})
          .catch(() => undefined);
      } else {
        toast.push({
          id: "iql-shell-opened",
          tone: "ok",
          text: tr("shared.launch.shellDebugExternalOpened", "已在外部终端打开纯 Shell 调试环境。"),
        });
      }
    } catch (error) {
      if (extractVortexErrorCode(error) === "TERMINAL_PLATFORM_UNSUPPORTED") {
        setEmbeddedSupported(false);
      }
      const formatted = formatIdentityError(error);
      if (isTerminalCwdError(error)) {
        setCwdError(formatted);
        focusFormField(`${idPrefix}-cwd`);
      }
      setActionError(formatted);
    } finally {
      setShellBusy(false);
    }
  };

  const canSubmit = useMemo(() => {
    if (loading || submitBusy || shellBusy || Boolean(loadError) || !launchState.canLaunch) return false;
    if (isRecordResume) return true;
    if (mode === "combination") {
      if (!combinationId) return false;
      if (comboStrategy === "mounted") return Boolean(selectedRefKey);
      if (comboStrategy === "fork") return Boolean(forkSourceKey);
      if (comboStrategy === "attach") return Boolean(attachTargetId);
      return Boolean(createBaseHarnessId);
    }
    return Boolean(identity || selectedRefKey);
  }, [
    attachTargetId,
    combinationId,
    comboStrategy,
    createBaseHarnessId,
    forkSourceKey,
    identity,
    isRecordResume,
    launchState.canLaunch,
    loadError,
    loading,
    mode,
    selectedRefKey,
    shellBusy,
    submitBusy,
  ]);

  const dialogTitle =
    mode === "combination"
      ? tr("shared.launch.titleCombo", "用组合「{name}」启动身份", { name: combinationName || combinationId || "" })
      : mode === "workspace"
        ? tr("shared.launch.titleWorkspace", "在工作区启动身份")
        : mode === "handoff"
          ? tr("shared.launch.titleHandoff", "续接会话")
          : tr("shared.launch.titleIdentity", "启动身份");

  const primaryLabel =
    mode === "combination"
      ? comboStrategy === "fork"
        ? tr("shared.launch.ctaForkLaunch", "复制出新身份并启动")
        : comboStrategy === "attach"
          ? tr("shared.launch.ctaAttachLaunch", "保存并启动")
          : comboStrategy === "create"
            ? tr("shared.launch.ctaCreateLaunch", "新建身份并启动")
            : launchState.effectiveIsDesktop
              ? tr("shared.launch.ctaLaunchDesktop", "打开原生桌面端")
              : tr("shared.launch.ctaLaunch", "立即启动")
      : launchState.effectiveIsDesktop
        ? tr("shared.launch.ctaLaunchDesktop", "打开原生桌面端")
        : tr("shared.launch.ctaLaunch", "立即启动");

  const canOpenShellDebug =
    !loading &&
    !loadError &&
    mode !== "combination" &&
    !isRecordResume &&
    Boolean(identity || activeIdentityItem) &&
    effectiveRouteMode !== "gateway" &&
    launchState.canTui;

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      onExited={onExited}
      size="md"
      className="sp-iql-dialog"
      busy={submitBusy || shellBusy}
      eyebrow={
        mode === "combination"
          ? tr("shared.launch.eyebrowCombo", "工具组合快捷启动 · 零临时覆盖")
          : tr("shared.launch.eyebrow", "统一身份启动")
      }
      title={dialogTitle}
      footer={
        <div className="sp-iql-footer">
          <div className="sp-iql-footer-start">
            {canOpenShellDebug && (
              <Button
                size="small"
                variant="quiet"
                busy={shellBusy}
                disabled={submitBusy}
                data-action="open-shell-debug"
                onClick={() => void handleOpenShellDebug()}
              >
                {embeddedSupported
                  ? tr("shared.launch.shellDebugSecondary", "纯 Shell 调试环境")
                  : tr("shared.launch.shellDebugExternal", "在外部终端打开 Shell")}
              </Button>
            )}
          </div>
          <div className="sp-iql-footer-end">
            <Button size="small" disabled={submitBusy || shellBusy} onClick={onClose}>
              {tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              busy={submitBusy}
              disabled={!canSubmit}
              title={blockNotice?.text}
              data-action="quick-launch-submit"
              onClick={() => void handleSubmitLaunch()}
            >
              {primaryLabel}
            </Button>
          </div>
        </div>
      }
    >
      <div
        className="sp-iql-body"
        data-quick-launch-mode={mode}
        data-launch-primary-mode={launchState.primaryMode ?? "none"}
        data-launch-target={effectiveLaunchTarget}
      >
        {loadError && <Notice tone="error" text={loadError} />}
        {blockNotice && <Notice tone={blockNotice.tone} text={blockNotice.text} />}
        {!embeddedSupported && !loading && !hasLaunchableExternal && !blockNotice && (
          <Notice
            tone="warn"
            text={tr(
              "shared.launch.windowsNoTerminalBlock",
              "当前系统环境无法启用内置终端，且未检测到可用的外部终端（Windows Terminal 或 PowerShell）。请先安装 Windows Terminal 后重试。",
            )}
          />
        )}
        {!embeddedSupported && launchState.canTui && !launchState.effectiveIsDesktop && !blockNotice && (
          <Notice
            tone="info"
            text={
              resolvedExternalApp
                ? tr(
                    "shared.launch.windowsExternalNotice",
                    "当前系统环境无法启用内置终端，将通过外部终端（{app}）启动此身份。",
                    { app: resolvedExternalApp.name },
                  )
                : tr(
                    "shared.launch.windowsExternalNoticeGeneric",
                    "当前系统环境无法启用内置终端，将通过外部终端（Windows Terminal / PowerShell）启动此身份。",
                  )
            }
          />
        )}
        {!launchState.showPrimaryModeSwitch && launchState.showCombinationDesktopWarning && (
          <Notice
            tone="warn"
            text={
              launchState.canTui
                ? tr(
                    "shared.launch.desktopComboBoundary",
                    "原生桌面端无法在启动时动态挂载工具组合的 Skills / MCP；点击启动仅唤起外部程序（如需携带组合工具运行，请改选 CLI 终端启动）。",
                  )
                : tr(
                    "shared.launch.desktopComboBoundaryPureDesktop",
                    "原生桌面端无法在启动时动态挂载工具组合的 Skills / MCP；点击启动仅唤起外部程序（如需携带组合工具运行，请改选支持 CLI 的身份或基类引擎）。",
                  )
            }
          />
        )}
        {!launchState.showPrimaryModeSwitch && launchState.showDesktopNoDirNotice && (
          <Notice
            tone="info"
            text={tr(
              "shared.launch.desktopNoDirNotice",
              "该桌面端不支持直接按目录打开，将直接唤起程序主窗口（无需填写工作目录）。",
            )}
          />
        )}

        {mode === "combination" && (
          <div className="sp-iql-section">
            <Notice
              tone="info"
              text={tr(
                "shared.launch.comboPolicyNote",
                "所有会话均基于真实持久的身份启动，绝不产生临时覆盖。可直接使用已挂载此组合的身份，或一步从已有身份复制出新身份再启动。",
              )}
            />

            <PaperSegmented<ComboStrategy>
              idPrefix={`${idPrefix}-combo-mode`}
              fullWidth
              ariaLabel={tr("shared.launch.comboStrategyAria", "选择使用此组合的方式")}
              options={comboStrategyOptions}
              value={comboStrategy}
              onChange={(next) => {
                setComboStrategy(next);
                setComboSubmitted(false);
                if (next === "fork" && forkSourceKey && !newIdentityId.trim()) {
                  syncSuggestedForkFields(forkSourceKey, identities);
                }
                if (next === "create" && !newIdentityId.trim()) {
                  syncSuggestedForkFields(createBaseHarnessId || "base", identities);
                }
              }}
            />

            {comboStrategy === "mounted" && (
              <div className="sp-iql-mounted-list" data-combo-mounted-list="">
                {mountedComboIdentities.map((item) => {
                  const key = identityRefKey(item.ref);
                  const active = selectedRefKey === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`sp-iql-identity-option${active ? " is-selected" : ""}`}
                      aria-pressed={active}
                      onClick={() => setSelectedRefKey(key)}
                    >
                      <AvatarBadge src={item.avatar || undefined} name={item.name} size="s" tone="seal" />
                      <span className="sp-iql-option-copy">
                        <strong className="sp-idw-truncate" title={item.name}>{item.name}</strong>
                        <span className="sp-mono sp-meta sp-idw-truncate">
                          {item.ref.identity} · {item.harnessId ?? ""}
                        </span>
                      </span>
                      <StatusBadge tone="ok">{tr("shared.launch.mountedBadge", "已挂载")}</StatusBadge>
                    </button>
                  );
                })}
              </div>
            )}

            {comboStrategy === "fork" && (
              <div className="sp-form" data-combo-fork-panel="">
                <Field label={tr("shared.launch.forkSource", "基于哪个身份复制")} htmlFor={`${idPrefix}-fork-src`} required>
                  <Select
                    id={`${idPrefix}-fork-src`}
                    ariaLabel={tr("shared.launch.forkSource", "基于哪个身份复制")}
                    options={allIdentityOptions}
                    value={forkSourceKey}
                    onChange={(nextKey) => {
                      setForkSourceKey(nextKey);
                      syncSuggestedForkFields(nextKey, identities);
                    }}
                  />
                </Field>
                <div className="sp-form-row">
                  <Field
                    label={tr("shared.launch.newName", "新身份名称")}
                    htmlFor={`${idPrefix}-fork-name`}
                  >
                    <input
                      id={`${idPrefix}-fork-name`}
                      className="sp-input"
                      value={newIdentityName}
                      onChange={(event) => setNewIdentityName(event.target.value)}
                    />
                  </Field>
                  <ResourceIdField
                    id={`${idPrefix}-fork-id`}
                    label={tr("shared.launch.newId", "新身份 ID")}
                    value={newIdentityId}
                    onChange={setNewIdentityId}
                    existingIds={existingIdentityIds}
                    required
                    showEmptyError={comboSubmitted}
                    manual={comboIdEdited}
                    onManualChange={setComboIdEdited}
                  />
                </div>
              </div>
            )}

            {comboStrategy === "attach" && (
              <div className="sp-form" data-combo-attach-panel="">
                <Field
                  label={tr("shared.launch.attachTarget", "将此组合写入以下已有身份")}
                  htmlFor={`${idPrefix}-attach-id`}
                  required
                  hint={tr("shared.launch.attachHint", "保存后会把该组合持久追加到所选身份的工具列表中。")}
                >
                  <Select
                    id={`${idPrefix}-attach-id`}
                    ariaLabel={tr("shared.launch.attachTarget", "将此组合写入以下已有身份")}
                    options={attachableDerivedOptions}
                    value={attachTargetId}
                    onChange={setAttachTargetId}
                  />
                </Field>
              </div>
            )}

            {comboStrategy === "create" && (
              <div className="sp-form" data-combo-create-panel="">
                <Field label={tr("shared.identity.fieldParentBase", "父级基类 Harness")} htmlFor={`${idPrefix}-create-base`} required>
                  <Select
                    id={`${idPrefix}-create-base`}
                    ariaLabel={tr("shared.identity.fieldParentBase", "父级基类 Harness")}
                    options={baseHarnessOptions}
                    value={createBaseHarnessId}
                    onChange={(nextId) => {
                      setCreateBaseHarnessId(nextId);
                      syncSuggestedForkFields(nextId, identities);
                    }}
                  />
                </Field>
                <div className="sp-form-row">
                  <Field
                    label={tr("shared.launch.newName", "新身份名称")}
                    htmlFor={`${idPrefix}-create-name`}
                  >
                    <input
                      id={`${idPrefix}-create-name`}
                      className="sp-input"
                      value={newIdentityName}
                      onChange={(event) => {
                        const nextName = event.target.value;
                        setNewIdentityName(nextName);
                        if (!comboIdEditedRef.current) {
                          setNewIdentityId(
                            nextName.trim()
                              ? slugifyHikooId(nextName, {
                                  fallbackPrefix: createBaseHarnessId || "identity",
                                  existingIds: existingIdentityIds,
                                })
                              : "",
                          );
                        }
                      }}
                    />
                  </Field>
                  <ResourceIdField
                    id={`${idPrefix}-create-id`}
                    label={tr("shared.launch.newId", "新身份 ID")}
                    value={newIdentityId}
                    onChange={setNewIdentityId}
                    existingIds={existingIdentityIds}
                    required
                    showEmptyError={comboSubmitted}
                    manual={comboIdEdited}
                    onManualChange={setComboIdEdited}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {mode !== "combination" && (
          <div className="sp-form">
            {isRecordResume ? (
              <div className="sp-iql-locked-card" data-resume-record-card="">
                <div className="sp-iql-option-copy">
                  <strong className="sp-idw-truncate">
                    {tr("shared.launch.resumeRecordTitle", "沿原记录（原身份/原目录）续接")}
                  </strong>
                  <span
                    className="sp-mono sp-meta sp-idw-truncate"
                    title={defaultCwd ? `${defaultCwd} · ${trimmedRecordId}` : trimmedRecordId}
                  >
                    {defaultCwd ? `${defaultCwd} · ${trimmedRecordId}` : trimmedRecordId}
                  </span>
                </div>
                <StatusBadge tone="idle">{tr("shared.launch.resumeRecordBadge", "原记录")}</StatusBadge>
              </div>
            ) : identity && lockedIdentityItem ? (
              <div className="sp-iql-locked-card">
                <AvatarBadge
                  src={lockedIdentityItem.avatar || undefined}
                  name={lockedIdentityItem.name}
                  size="m"
                  tone={lockedIdentityItem.default ? "gold" : "seal"}
                />
                <div className="sp-iql-option-copy">
                  <strong className="sp-idw-truncate" title={lockedIdentityItem.name}>
                    {lockedIdentityItem.name}
                  </strong>
                  <span className="sp-meta sp-idw-truncate">
                    {lockedIdentityItem.default
                      ? tr("shared.identity.baseTag", "基类")
                      : harnesses.find((h) => h.id === lockedIdentityItem.harnessId)?.name ??
                        tr("shared.identity.derivedTag", "自定义身份")}
                  </span>
                </div>
                {workspaceName && <StatusBadge tone="idle">{workspaceName}</StatusBadge>}
              </div>
            ) : !loading && allIdentityOptions.length === 0 ? (
              <Notice
                tone="info"
                title={tr("shared.launch.noIdentitiesTitle", "尚未登记本机 AI 引擎")}
                text={tr(
                  "shared.launch.noIdentitiesText",
                  "当前没有可启动的 AI 引擎或身份，请先前往「身份」扫描或登记本机 AI 工具。",
                )}
                actions={
                  bridge ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="iql-goto-identities"
                      onClick={() => {
                        void bridge
                          .invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai" })
                          .then(() => onClose())
                          .catch(() => {
                            toast.push({
                              id: "iql-goto-identities-standalone",
                              tone: "info",
                              text: tr(
                                "shared.launch.gotoIdentitiesStandaloneHint",
                                "请在 Hikoo 主应用的「身份」页扫描或登记本机 AI 工具后再启动。",
                              ),
                            });
                          });
                      }}
                    >
                      {tr("shared.launch.gotoIdentities", "前往「身份」扫描 ↗")}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Field
                label={tr("shared.launch.pickIdentity", "选择启动身份")}
                htmlFor={`${idPrefix}-pick-id`}
                required
                hint={
                  preferredKeys.size > 0
                    ? tr("shared.launch.associatedPriorityHint", "已将当前工作区关联的 {count} 个身份置顶并优先预选。", {
                        count: preferredKeys.size,
                      })
                    : undefined
                }
              >
                <Select
                  id={`${idPrefix}-pick-id`}
                  ariaLabel={tr("shared.launch.pickIdentity", "选择启动身份")}
                  options={allIdentityOptions}
                  value={selectedRefKey}
                  placeholder={tr("shared.launch.pickIdentityPh", "选择一个基类引擎或派生身份…")}
                  onChange={(nextKey) => {
                    setSelectedRefKey(nextKey);
                    const picked = identityByKey.get(nextKey);
                    if (launchState.showCwdField && picked && !userEditedCwdRef.current && !defaultCwdPropRef.current?.trim()) {
                      const remembered = readRememberedLaunchCwd(picked.ref);
                      if (remembered) {
                        cwdRef.current = remembered;
                        setCwd(remembered);
                      }
                    }
                  }}
                />
              </Field>
            )}
          </div>
        )}

        {launchState.showPrimaryModeSwitch && (
          <div className="sp-iql-mode-group" data-launch-primary-mode-switch="">
            <Field
              label={tr("shared.launch.fieldLaunchMode", "启动方式")}
              htmlFor={`${idPrefix}-launch-mode-cli`}
            >
              <PaperSegmented<QuickLaunchPrimaryMode>
                idPrefix={`${idPrefix}-launch-mode`}
                fullWidth
                overflow="wrap"
                ariaLabel={tr("shared.launch.fieldLaunchMode", "启动方式")}
                options={primaryModeOptions}
                value={launchState.primaryMode ?? "cli"}
                onChange={(next) => setSelectedPrimaryMode(next)}
              />
            </Field>
            <div
              className={`sp-iql-hint-slot${primaryModeHint.tone === "warn" ? " is-warn" : ""}`}
              data-launch-hint-tone={primaryModeHint.tone}
              role={primaryModeHint.tone === "warn" ? "status" : undefined}
            >
              {primaryModeHint.text}
            </div>
          </div>
        )}

        {loginRedirect && (
          <Notice
            tone="warn"
            text={tr("shared.identity.err.loginRequired", "请先完成该账号的登录授权后再启动。")}
            actions={
              <Button
                size="small"
                variant="primary"
                data-action="iql-goto-login"
                onClick={() => {
                  const target = loginRedirect;
                  if (onOpenLogin) {
                    onOpenLogin(target);
                    setLoginRedirect(null);
                    onClose();
                    return;
                  }
                  if (bridge) {
                    const navItemId = resolveLoginNavItemId(target);
                    void bridge
                      .invoke("shell.navigate", {
                        pageId: "plugin-hikoo-path-of-ai",
                        ...(navItemId ? { itemId: navItemId } : {}),
                        action: "login",
                      })
                      .then(() => {
                        setLoginRedirect(null);
                        onClose();
                      })
                      .catch(() => {
                        toast.push({
                          id: "iql-goto-login-standalone",
                          tone: "info",
                          text: tr(
                            "shared.cli.gotoLoginStandaloneHint",
                            "当前独立窗口无法自动跳转，请在 Hikoo 主应用的「身份 → 账号池」完成登录后再重试。",
                          ),
                        });
                      });
                    return;
                  }
                  toast.push({
                    id: "iql-goto-login-standalone",
                    tone: "info",
                    text: tr(
                      "shared.cli.gotoLoginStandaloneHint",
                      "当前独立窗口无法自动跳转，请在 Hikoo 主应用的「身份 → 账号池」完成登录后再重试。",
                    ),
                  });
                }}
              >
                {tr("shared.cli.gotoLoginBtn", "去登录")}
              </Button>
            }
          />
        )}

        {(launchState.showCwdField || showCliTerminalPicker || showSupplyPicker) && (
          <div className="sp-form sp-iql-env-fields">
            {showSupplyPicker && (
              <div data-iql-supply-picker="">
                <Field
                  label={tr("shared.supplyPool.quickLaunchField", "接入方 / 供给源")}
                  htmlFor={`${idPrefix}-supply-pick`}
                  hint={tr(
                    "shared.supplyPool.quickLaunchHint",
                    "仅对本次启动生效，不修改基类或身份永久配置；CLI 运行中途不会自动换源。",
                  )}
                >
                  <Select
                    id={`${idPrefix}-supply-pick`}
                    ariaLabel={tr("shared.supplyPool.quickLaunchField", "接入方 / 供给源")}
                    options={supplySelectOptions}
                    value={pinnedSupplyId}
                    disabled={submitBusy || shellBusy}
                    onChange={setPinnedSupplyId}
                  />
                  {otherCompatibleSupplyCount > 0 && (
                    <button
                      type="button"
                      className="sp-iql-supply-extra-toggle"
                      data-action="iql-toggle-other-supplies"
                      onClick={() => setShowOtherSupplies((prev) => !prev)}
                    >
                      {showOtherSupplies
                        ? tr("shared.supplyPool.quickLaunchHideOthers", "收起其他兼容源")
                        : tr("shared.supplyPool.quickLaunchShowOthers", "展开同引擎其他兼容源（{count}）", {
                            count: otherCompatibleSupplyCount,
                          })}
                    </button>
                  )}
                </Field>
              </div>
            )}
            {launchState.showCwdField && (
              <Field
                label={tr("shared.launch.fieldCwd", "工作目录")}
                htmlFor={`${idPrefix}-cwd`}
                required={launchState.requiresCwd}
                error={cwdError ?? undefined}
                hint={
                  launchState.effectiveIsDesktop
                    ? tr(
                        "shared.launch.cwdDesktopOptionalHint",
                        "选填；填写后将带该目录唤起原生桌面端，留空则直接打开主窗口。",
                      )
                    : workspaceId
                      ? tr("shared.launch.cwdWorkspaceHint", "已绑定当前工作区目录。")
                      : tr("shared.launch.cwdRememberHint", "必填，将自动记住此身份上次使用的目录。")
                }
              >
                <DirectoryPickerField
                  id={`${idPrefix}-cwd`}
                  value={cwd}
                  invalid={Boolean(cwdError)}
                  onChange={handleCwdChange}
                  title={tr("shared.launch.pickCwdTitle", "选择启动目录")}
                  placeholder={tr("shared.launch.cwdPlaceholder", "请选择或输入工作目录（例如 /Users/you/project）")}
                  chooseLabel={tr("shared.action.browse", "浏览…")}
                />
              </Field>
            )}

            {!isRecordResume && launchState.showCwdField && !launchState.effectiveIsDesktop && (
              <label className="sp-check" data-iql-workspace-isolation="">
                <input
                  type="checkbox"
                  checked={workspaceIsolation}
                  disabled={submitBusy || shellBusy}
                  onChange={(e) => setWorkspaceIsolation(e.target.checked)}
                />
                <span>
                  {osWriteBoundarySupported
                    ? tr("shared.launch.workspaceIsolationLabel", "套用工作区隔离")
                    : tr("shared.launch.workspaceIsolationLabelWin", "套用工作区代理与隔离临时环境")}
                </span>
                <small>
                  {osWriteBoundarySupported
                    ? tr(
                        "shared.launch.workspaceIsolationHint",
                        "默认不套外层沙箱；勾选后若目录属于已登记工作区则套用其策略，否则仅限当前目录。",
                      )
                    : tr(
                        "shared.launch.workspaceIsolationHintWin",
                        "Windows 暂不支持系统级目录写锁定，文件范围由 AI 引擎自身规则约束；勾选后会配置本机代理与独立临时目录（不阻止程序绕过代理直接联网），并在支持时自动清理残留子进程。",
                      )}
                </small>
              </label>
            )}

            {showCliTerminalPicker && (
              <Field
                label={tr("shared.launch.fieldTerminalApp", "终端应用")}
                htmlFor={`${idPrefix}-term`}
                hint={cliTerminalHint}
              >
                <Select
                  id={`${idPrefix}-term`}
                  ariaLabel={tr("shared.launch.fieldTerminalApp", "终端应用")}
                  options={cliTerminalOptions}
                  value={effectiveCliTerminal}
                  onChange={(val) => {
                    setSelectedPrimaryMode("cli");
                    setCliTerminalApp(val as DefaultTerminalApp);
                  }}
                />
              </Field>
            )}
          </div>
        )}

        {actionError && !loginRedirect && (
          <div data-iql-action-error="true">
            <Notice tone="error" text={actionError} />
          </div>
        )}
      </div>
    </LightDialog>
  );
}
