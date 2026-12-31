import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  type AdapterCapabilitySummary,
  type CoreIdentityItem,
  type CoreIdentityRef,
  type GatewayQuotaSnapshot,
  type HarnessAccountAuthStatusResult,
  type HarnessAccountPoolRefreshResult,
  type HarnessAccountsChangedEvent,
  type HarnessAccountsListResult,
  type HarnessAccountSummary,
  type HarnessNativeAssetsResult,
  type HarnessOpenDesktopResult,
  type QuotaChangedEvent,
  type QuotaGetResult,
  type QuotaListResult,
  type QuotaScopeKind,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../../i18n.js";
import { useUiBridge, useUiEvent } from "../bridge.js";
import { formatVortexError } from "../errors.js";
import { formatHarnessSavedNotice } from "../harness-detail.js";
import { formatAccountError, formatAccountStatusRefresh } from "../account-auth-dialog.js";
import { usePaperToast } from "../paper-toast.js";
import type {
  DiscoveredHarnessItem,
  HarnessAdapterSummary,
  HarnessEntry,
} from "../harness-manager.js";
import {
  classifyManualQuotaRefreshResult,
  createQuotaOverlayTracker,
  formatQuotaRefreshFallback,
  mergeQuotaOverlayList,
  recordQuotaOverlay,
  resolveFreshQuota,
  type QuotaRefreshResult,
} from "../quota-display.js";
import {
  isFreshValidQuotaSnapshot,
  isSnapshotAutoRefreshSkippable,
  resolveAutoRefreshResetsAt,
  resolveHarnessAutoRefreshTier,
  useAutoQuotaRefresh,
  type AutoQuotaRefreshTarget,
} from "../quota-components/index.js";
import {
  formatBatchQuotaRefreshNotice,
  formatPoolRefreshNotice,
  poolRefreshSummaryToButtonResult,
  summarizePoolRefreshResults,
  type PoolRefreshSummary,
} from "./account-pool-view.js";
import {
  buildDerivedIdentitySaveRequest,
  buildIdentityCreateDocument,
  createDraftFromIdentity,
  formatDesktopLaunchNotice,
  formatIdentityError,
  getIdentityParentHarnessId,
  identityRefKey,
  isIdentityBasicDirty,
  isIdentityEntranceDirty,
  isIdentityToolsPromptDirty,
  isIdentityUserTagsDirty,
  normalizeWorkbenchItem,
  readIdentityUserTags,
  reconcileIdentityDraftAfterCreate,
  resolveEffectiveHarnessCapabilities,
  seedHarnessEntryFromCatalog,
  shouldApplyIdentitySaveToDraft,
  type IdentityCatalogResponse,
  type IdentityDraft,
  type IdentityGatewaySummary,
  type IdentityNoticeMessage,
  type IdentityToolSummary,
  type IdentityWorkbenchItem,
} from "./model.js";

export type WorkbenchSelection =
  | { kind: "base"; harnessId: string }
  | { kind: "derived"; identityId: string }
  | { kind: "create-derived"; parentHarnessId?: string }
  | { kind: "scan-harness" }
  | { kind: "register-harness" }
  | null;

interface HarnessListResponse {
  harnesses: HarnessEntry[];
  adapters: HarnessAdapterSummary[];
  issues: Array<{ kind?: string; file: string; message: string }>;
}

interface HarnessPreviewResponse {
  digest: string;
  granted: boolean;
}

const GATEWAY_QUOTA_CHANGED_EVENT = "hikoo.gate-of-ai.quota.changed";

type GatewayQuotaEventSnapshot = Omit<GatewayQuotaSnapshot, "state"> & {
  state: UnifiedQuotaSnapshot["state"] | "rate_limited";
};

function normalizeGatewayQuotaEvent(raw: GatewayQuotaEventSnapshot | undefined | null): UnifiedQuotaSnapshot | null {
  if (!raw || !raw.gatewayId) return null;
  const isRateLimited = raw.state === "rate_limited" || raw.rateLimited === true;
  return {
    ...raw,
    scope: "gateway",
    scopeId: raw.gatewayId,
    state: raw.state === "rate_limited" ? "low" : raw.state,
    ...(isRateLimited ? { rateLimited: true } : {}),
  };
}

const RELEVANT_OPENDATA_KINDS = new Set([
  "identity",
  "harness",
  "skill",
  "mcp",
  "combination",
  "gateway",
  "user-tags",
  "supply-pools",
]);

const SELF_EVENT_TTL_MS = 1500;
const SELF_WATCH_ECHO_TTL_MS = 400;
const SELF_TAG_FILE_ECHO_TTL_MS = 500;

type OpenDataChangedPayload = {
  kind?: string;
  resourceKind?: string;
  id?: string;
};

function markSelfToken(map: Map<string, number[]>, key: string, ttlMs = SELF_EVENT_TTL_MS): void {
  const now = Date.now();
  const list = (map.get(key) ?? []).filter((exp) => exp > now);
  list.push(now + ttlMs);
  map.set(key, list);
}

function consumeSelfToken(map: Map<string, number[]>, key: string): boolean {
  const now = Date.now();
  const list = (map.get(key) ?? []).filter((exp) => exp > now);
  if (list.length === 0) {
    map.delete(key);
    return false;
  }
  list.shift();
  if (list.length === 0) map.delete(key);
  else map.set(key, list);
  return true;
}

export function selectBatchRefreshQuotaScopes(input: {
  gateways: readonly Pick<IdentityGatewaySummary, "id" | "entryKind">[];
  accounts: readonly Pick<HarnessAccountSummary, "id" | "targetId" | "enabled" | "isNative" | "lastAuthState" | "quota">[];
  harnesses: readonly Pick<HarnessEntry, "id" | "targetId" | "available" | "quota">[];
  gatewayQuotasById: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  harnessQuotasById: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  adaptersByTarget: ReadonlyMap<string, Parameters<typeof resolveHarnessAutoRefreshTier>[0]>;
  adapterCapabilities: Record<string, Parameters<typeof resolveHarnessAutoRefreshTier>[0]>;
  mode?: "manual" | "auto";
}): { gatewayIds: string[]; accountIds: string[]; harnessIds: string[] } {
  const isAuto = input.mode === "auto";
  const gatewayIds = input.gateways
    .filter(
      (gw) =>
        gw.entryKind !== "external" &&
        gw.entryKind !== "group" &&
        input.gatewayQuotasById.get(gw.id)?.state !== "unsupported",
    )
    .map((gw) => gw.id);
  const accountIds = input.accounts
    .filter(
      (acc) =>
        acc.enabled !== false &&
        (isAuto
          ? acc.lastAuthState !== "logged-out"
          : acc.isNative !== true || acc.lastAuthState !== "logged-out") &&
        acc.quota?.state !== "unsupported" &&
        resolveHarnessAutoRefreshTier(
          input.adaptersByTarget.get(acc.targetId) ?? input.adapterCapabilities[acc.targetId],
        ) !== null,
    )
    .map((acc) => acc.id);
  const harnessIds = input.harnesses
    .filter(
      (h) =>
        h.available &&
        (input.harnessQuotasById.get(h.id)?.state ?? h.quota?.state) !== "unsupported" &&
        resolveHarnessAutoRefreshTier(
          input.adaptersByTarget.get(h.targetId) ?? input.adapterCapabilities[h.targetId],
        ) !== null,
    )
    .map((h) => h.id);
  return { gatewayIds, accountIds, harnessIds };
}

export function runIdentityNavigationGuard(
  dirty: boolean,
  action: () => void,
  onRequireConfirm: (pending: () => void) => void,
): void {
  if (dirty) {
    onRequireConfirm(action);
    return;
  }
  action();
}

/**
 * Restores the active derived/create draft back to its persisted baseline once the user
 * explicitly confirms discarding unsaved edits (e.g. before opening Capability Matrix).
 */
export function resolveDraftAfterConfirmedDiscard(input: {
  selection: WorkbenchSelection;
  identities: readonly IdentityWorkbenchItem[];
  harnesses: readonly HarnessEntry[];
  currentDraft: IdentityDraft;
}): IdentityDraft {
  const { selection, identities, harnesses, currentDraft } = input;
  const fallbackHarness = harnesses[0]?.id ?? "";
  if (selection?.kind === "derived") {
    const saved = identities.find((item) => !item.default && item.ref.identity === selection.identityId);
    if (saved) return createDraftFromIdentity(fallbackHarness, saved);
  }
  if (selection?.kind === "create-derived") {
    const parent =
      selection.parentHarnessId && harnesses.some((h) => h.id === selection.parentHarnessId)
        ? selection.parentHarnessId
        : fallbackHarness;
    return createDraftFromIdentity(parent);
  }
  return currentDraft;
}

export function useIdentityWorkbenchController(options: {
  active?: boolean;
  initialRef?: CoreIdentityRef | null;
  refreshKey?: number;
  loadCatalog?: (opts?: { forceFresh?: boolean }) => Promise<IdentityCatalogResponse>;
  onCatalogLoaded?: (catalog: IdentityCatalogResponse) => void;
  onChanged?: (change?: { savedIdentity?: IdentityWorkbenchItem }) => void;
}) {
  const { active = true, initialRef, refreshKey = 0, loadCatalog, onCatalogLoaded, onChanged } = options;
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const loadCatalogRef = useRef(loadCatalog);
  loadCatalogRef.current = loadCatalog;
  const onCatalogLoadedRef = useRef(onCatalogLoaded);
  onCatalogLoadedRef.current = onCatalogLoaded;

  const [harnesses, setHarnesses] = useState<HarnessEntry[]>([]);
  const [adapters, setAdapters] = useState<HarnessAdapterSummary[]>([]);
  const [identities, setIdentities] = useState<IdentityWorkbenchItem[]>([]);
  const [tools, setTools] = useState<IdentityToolSummary[]>([]);
  const [toolingConfigAvailable, setToolingConfigAvailable] = useState(false);
  const [gateways, setGateways] = useState<IdentityGatewaySummary[]>([]);
  const [adapterCapabilities, setAdapterCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [harnessCapabilities, setHarnessCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [catalogIssues, setCatalogIssues] = useState<Array<{ kind?: string; file: string; message: string }>>([]);
  const [accounts, setAccounts] = useState<HarnessAccountSummary[]>([]);
  const [harnessQuotas, setHarnessQuotas] = useState<UnifiedQuotaSnapshot[]>([]);
  const [gatewayQuotas, setGatewayQuotas] = useState<UnifiedQuotaSnapshot[]>([]);
  const [refreshingAllQuotas, setRefreshingAllQuotas] = useState(false);

  const [discovered, setDiscovered] = useState<DiscoveredHarnessItem[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [nativeAssets, setNativeAssets] = useState<HarnessNativeAssetsResult | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeBusy, setNativeBusy] = useState(false);

  const [selection, setSelection] = useState<WorkbenchSelection>(() => {
    if (initialRef?.identity) return { kind: "derived", identityId: initialRef.identity };
    if (initialRef?.harness) return { kind: "base", harnessId: initialRef.harness };
    return null;
  });

  const [draft, setDraft] = useState<IdentityDraft>(() => createDraftFromIdentity(""));
  const [createDirty, setCreateDirty] = useState(false);
  const [createSeq, setCreateSeq] = useState(0);
  const [draftChangeToken, setDraftChangeToken] = useState(0);
  const [createHarnessLabelDraft, setCreateHarnessLabelDraft] = useState("");
  const [harnessPaneDirty, setHarnessPaneDirty] = useState(false);

  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [harnessesLoaded, setHarnessesLoaded] = useState(false);
  const [harnessesLoadError, setHarnessesLoadError] = useState<string | null>(null);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [accountsLoadError, setAccountsLoadError] = useState<string | null>(null);
  const [harnessQuotasLoaded, setHarnessQuotasLoaded] = useState(false);
  const [gatewayQuotasLoaded, setGatewayQuotasLoaded] = useState(false);
  const quotasLoaded = harnessQuotasLoaded && gatewayQuotasLoaded;
  const supplementLoading = !harnessesLoaded || !accountsLoaded || !quotasLoaded;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [checkingAccountId, setCheckingAccountId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  savingRef.current = saving;
  const createSeqRef = useRef(createSeq);
  createSeqRef.current = createSeq;
  const notice: IdentityNoticeMessage | null = null;
  const setNotice = useCallback(
    (next: IdentityNoticeMessage | null) => {
      if (!next) return;
      toast.push({ tone: next.tone, title: next.title, text: next.text });
    },
    [toast],
  );
  const [lastSync, setLastSync] = useState<Date | null>(null);

  const [copyTarget, setCopyTarget] = useState<IdentityWorkbenchItem | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<IdentityWorkbenchItem | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [confirmRemoveHarness, setConfirmRemoveHarness] = useState<HarnessEntry | null>(null);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);

  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const hasTriggeredLoadRef = useRef(false);
  const staleWhileHiddenRef = useRef(false);
  const loadSeqRef = useRef(0);
  const catalogSeqRef = useRef(0);
  const discoverSeqRef = useRef(0);
  const nativeSeqRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selfEventsRef = useRef<Map<string, number[]>>(new Map());
  const quotaOverlayRef = useRef(createQuotaOverlayTracker());
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const selectionVersionRef = useRef(0);
  const harnessesRef = useRef(harnesses);
  harnessesRef.current = harnesses;
  const identitiesRef = useRef(identities);
  identitiesRef.current = identities;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const selectedHarness = useMemo(
    () => (selection?.kind === "base" ? harnesses.find((h) => h.id === selection.harnessId) ?? null : null),
    [harnesses, selection],
  );

  const selectedIdentity = useMemo(
    () =>
      selection?.kind === "derived"
        ? identities.find((item) => !item.default && item.ref.identity === selection.identityId) ?? null
        : null,
    [identities, selection],
  );

  const creatingDerived = selection?.kind === "create-derived";
  const basicDirty = !creatingDerived && selectedIdentity ? isIdentityBasicDirty(draft, selectedIdentity) : false;
  const entranceDirty = !creatingDerived && selectedIdentity ? isIdentityEntranceDirty(draft, selectedIdentity) : false;
  const toolsPromptDirty = !creatingDerived && selectedIdentity ? isIdentityToolsPromptDirty(draft, selectedIdentity) : false;
  const userTagsDirty = !creatingDerived && selectedIdentity ? isIdentityUserTagsDirty(draft, selectedIdentity) : false;
  const anyDirty = creatingDerived
    ? createDirty
    : selection?.kind === "derived"
      ? basicDirty || toolsPromptDirty || userTagsDirty
      : harnessPaneDirty;

  const anyDirtyRef = useRef(anyDirty);
  anyDirtyRef.current = anyDirty;

  const adaptersByTarget = useMemo(() => {
    const map = new Map<string, HarnessAdapterSummary>();
    for (const adapter of adapters) map.set(adapter.targetId, adapter);
    return map;
  }, [adapters]);

  const accountsById = useMemo(() => {
    const map = new Map<string, HarnessAccountSummary>();
    for (const acc of accounts) map.set(acc.id, acc);
    return map;
  }, [accounts]);

  const gatewaysById = useMemo(() => {
    const map = new Map<string, IdentityGatewaySummary>();
    for (const gw of gateways) map.set(gw.id, gw);
    return map;
  }, [gateways]);

  const harnessQuotasById = useMemo(() => {
    const map = new Map<string, UnifiedQuotaSnapshot>();
    for (const q of harnessQuotas) {
      if (q.scope !== "harness") continue;
      const bucket = q.bucket?.trim();
      map.set(bucket ? `${q.scopeId}:${bucket}` : q.scopeId, q);
    }
    return map;
  }, [harnessQuotas]);

  const gatewayQuotasById = useMemo(() => {
    const map = new Map<string, UnifiedQuotaSnapshot>();
    for (const q of gatewayQuotas) {
      if (q.scope === "gateway") map.set(q.scopeId, q);
    }
    return map;
  }, [gatewayQuotas]);

  const allTags = useMemo(
    () => [...new Set(identities.flatMap((entry) => readIdentityUserTags(entry)))].sort(),
    [identities],
  );

  const loadAll = useCallback(async (opts?: { throwOnCatalogError?: boolean; awaitHarnesses?: boolean; reuseInFlightCatalog?: boolean }) => {
    if (!bridge) {
      if (opts?.throwOnCatalogError) {
        throw new Error(tr("shared.identity.toolDrawer.noBridge", "当前环境未连接后台服务，无法读取或保存工具配置。"));
      }
      return;
    }
    const seq = ++loadSeqRef.current;
    const catalogSeq = ++catalogSeqRef.current;
    const quotaSinceSeq = quotaOverlayRef.current.seq;
    setLoading(true);
    setHarnessesLoadError(null);
    setAccountsLoadError(null);

    let catalogIssuesInSeq: Array<{ kind?: string; file: string; message: string }> = [];
    let harnessIssuesInSeq: Array<{ kind?: string; file: string; message: string }> = [];
    let harnessSettledInSeq = false;

    const syncMergedIssues = () => {
      setCatalogIssues([...harnessIssuesInSeq, ...catalogIssuesInSeq]);
    };

    // Launch all 5 requests concurrently; Phase A (catalog) renders immediately while Phase B supplements independently.
    const catalogPromise = loadCatalogRef.current
      ? loadCatalogRef.current({ forceFresh: !opts?.reuseInFlightCatalog })
      : bridge.invoke<IdentityCatalogResponse>("core.identities.catalog", { includeDocument: true });
    const harnessPromise = bridge.invoke<HarnessListResponse>("harnesses.list", {});
    const accountsPromise = bridge.invoke<HarnessAccountsListResult>("harnessAccounts.list", {});
    const quotaPromise = bridge.invoke<QuotaListResult>("quota.list", { scope: "harness" });
    const gwQuotaPromise = bridge.invoke<QuotaListResult>("quota.list", { scope: "gateway" });

    const harnessTask = harnessPromise.then(
      (harnessVal) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        harnessSettledInSeq = true;
        const nextHarnesses = (harnessVal.harnesses ?? []).map((entry) => ({
          ...entry,
          quota: resolveFreshQuota(quotaOverlayRef.current, quotaSinceSeq, "harness", entry.id, entry.quota ?? null),
        }));
        const nextAdapters = harnessVal.adapters ?? [];
        harnessIssuesInSeq = [...(harnessVal.issues ?? [])];
        harnessesRef.current = nextHarnesses;
        setHarnesses(nextHarnesses);
        setAdapters(nextAdapters);
        setHarnessesLoadError(null);
        setHarnessesLoaded(true);
        syncMergedIssues();

        const currentSel = selectionRef.current;
        if (!currentSel) {
          if (nextHarnesses[0]) {
            setSelection({ kind: "base", harnessId: nextHarnesses[0].id });
          }
        } else if (currentSel.kind === "base" && !nextHarnesses.some((h) => h.id === currentSel.harnessId)) {
          setSelection(nextHarnesses[0] ? { kind: "base", harnessId: nextHarnesses[0].id } : null);
        } else if (currentSel.kind === "create-derived" && !anyDirtyRef.current && nextHarnesses[0]) {
          setDraft((prev) => (prev.harness ? prev : { ...prev, harness: nextHarnesses[0].id }));
        }
      },
      (reason) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        harnessSettledInSeq = true;
        setHarnessesLoadError(formatIdentityError(reason));
      },
    );

    const catalogTask = catalogPromise.then(
      (catalogVal) => {
        if (!mountedRef.current || seq !== loadSeqRef.current || catalogSeq !== catalogSeqRef.current) return;
        const prevIdentities = identitiesRef.current;
        const nextIdentities = (catalogVal.identities ?? []).map(normalizeWorkbenchItem);
        catalogIssuesInSeq = [...(catalogVal.issues ?? [])];
        identitiesRef.current = nextIdentities;
        setIdentities(nextIdentities);
        if (Array.isArray(catalogVal.tools)) setTools(catalogVal.tools);
        setToolingConfigAvailable(catalogVal.toolingConfigAvailable === true);
        if (Array.isArray(catalogVal.gateways)) setGateways(catalogVal.gateways);
        if (catalogVal.adapterCapabilities) setAdapterCapabilities(catalogVal.adapterCapabilities);
        setHarnessCapabilities(catalogVal.harnessCapabilities ?? {});
        onCatalogLoadedRef.current?.(catalogVal);

        let effectiveHarnesses = harnessesRef.current;
        if (
          !harnessSettledInSeq &&
          effectiveHarnesses.length === 0 &&
          Array.isArray(catalogVal.harnesses) &&
          catalogVal.harnesses.length > 0
        ) {
          effectiveHarnesses = catalogVal.harnesses.map((raw) =>
            seedHarnessEntryFromCatalog(raw, catalogVal.harnessCapabilities?.[raw.id]),
          );
          harnessesRef.current = effectiveHarnesses;
          setHarnesses(effectiveHarnesses);
        }

        syncMergedIssues();
        setLastSync(new Date());

        const currentSel = selectionRef.current;
        if (!currentSel) {
          if (effectiveHarnesses[0]) {
            setSelection({ kind: "base", harnessId: effectiveHarnesses[0].id });
          } else {
            const firstDerived = nextIdentities.find((item) => !item.default && item.ref.identity);
            if (firstDerived?.ref.identity) {
              setSelection({ kind: "derived", identityId: firstDerived.ref.identity });
              setDraft(createDraftFromIdentity("", firstDerived));
            }
          }
        } else if (currentSel.kind === "base" && harnessSettledInSeq && !effectiveHarnesses.some((h) => h.id === currentSel.harnessId)) {
          setSelection(effectiveHarnesses[0] ? { kind: "base", harnessId: effectiveHarnesses[0].id } : null);
        } else if (currentSel.kind === "derived") {
          const latest = nextIdentities.find((item) => !item.default && item.ref.identity === currentSel.identityId);
          if (latest) {
            const prevSelected = prevIdentities.find(
              (item) => !item.default && item.ref.identity === currentSel.identityId,
            );
            if (
              !prevSelected ||
              JSON.stringify(latest.document) !== JSON.stringify(prevSelected.document) ||
              JSON.stringify(readIdentityUserTags(latest)) !== JSON.stringify(readIdentityUserTags(prevSelected))
            ) {
              const fresh = createDraftFromIdentity(effectiveHarnesses[0]?.id ?? "", latest);
              setDraft((prev) => {
                const keepBasic = prevSelected ? isIdentityBasicDirty(prev, prevSelected) : false;
                const keepTools = prevSelected ? isIdentityToolsPromptDirty(prev, prevSelected) : false;
                const keepTags = prevSelected ? isIdentityUserTagsDirty(prev, prevSelected) : false;
                if (!keepBasic && !keepTools && !keepTags) return fresh;
                return {
                  ...fresh,
                  ...(keepBasic
                    ? {
                        name: prev.name,
                        avatar: prev.avatar,
                        harness: prev.harness,
                        model: prev.model,
                        reasoningEffort: prev.reasoningEffort,
                        contextWindowTokens: prev.contextWindowTokens,
                        supplyMode: prev.supplyMode,
                        accountPool: prev.accountPool,
                        accountId: prev.accountId,
                        gateway: prev.gateway,
                        ...(prev.supply ? { supply: prev.supply } : {}),
                      }
                    : {}),
                  ...(keepTools ? { tools: prev.tools, systemPrompt: prev.systemPrompt } : {}),
                  ...(keepTags ? { draftUserTags: prev.draftUserTags } : {}),
                };
              });
            }
          } else if (!anyDirtyRef.current) {
            setSelection(effectiveHarnesses[0] ? { kind: "base", harnessId: effectiveHarnesses[0].id } : null);
          }
        } else if (currentSel.kind === "create-derived" && !anyDirtyRef.current && effectiveHarnesses[0]) {
          setDraft((prev) => (prev.harness ? prev : { ...prev, harness: effectiveHarnesses[0].id }));
        }

        setLoading(false);
        setLoadedOnce(true);
      },
      (reason) => {
        if (!mountedRef.current || seq !== loadSeqRef.current || catalogSeq !== catalogSeqRef.current) return;
        setLoading(false);
        setLoadedOnce(true);
        if (opts?.throwOnCatalogError) {
          throw reason;
        }
        setNotice({ tone: "error", text: formatIdentityError(reason) });
      },
    );

    void accountsPromise.then(
      (accountsVal) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setAccounts(
          (accountsVal.accounts ?? []).map((acc) => ({
            ...acc,
            quota: resolveFreshQuota(quotaOverlayRef.current, quotaSinceSeq, "account", acc.id, acc.quota ?? null),
          })),
        );
        setAccountsLoadError(null);
        setAccountsLoaded(true);
      },
      (reason) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setAccountsLoadError(formatIdentityError(reason));
      },
    );

    void quotaPromise.then(
      (quotaVal) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setHarnessQuotas(
          mergeQuotaOverlayList(quotaVal.items ?? [], quotaOverlayRef.current, quotaSinceSeq, "harness"),
        );
        setHarnessQuotasLoaded(true);
      },
      () => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setHarnessQuotasLoaded(true);
      },
    );

    void gwQuotaPromise.then(
      (gwQuotaVal) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setGatewayQuotas(
          mergeQuotaOverlayList(gwQuotaVal?.items ?? [], quotaOverlayRef.current, quotaSinceSeq, "gateway"),
        );
        setGatewayQuotasLoaded(true);
      },
      () => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setGatewayQuotasLoaded(true);
      },
    );

    if (opts?.awaitHarnesses) {
      await Promise.all([catalogTask, harnessTask]);
    } else {
      await catalogTask;
    }
  }, [bridge, setNotice]);

  const loadNativeAssets = useCallback(
    async (harnessId: string | null) => {
      if (!bridge || !harnessId) {
        setNativeAssets(null);
        setNativeLoading(false);
        return;
      }
      const seq = ++nativeSeqRef.current;
      setNativeAssets((prev) => (prev?.id === harnessId ? prev : null));
      setNativeLoading(true);
      try {
        const res = await bridge.invoke<HarnessNativeAssetsResult>("harnesses.nativeAssets", { id: harnessId });
        if (seq !== nativeSeqRef.current) return;
        setNativeAssets(res ?? null);
      } catch {
        if (seq !== nativeSeqRef.current) return;
        setNativeAssets(null);
      } finally {
        if (seq === nativeSeqRef.current) setNativeLoading(false);
      }
    },
    [bridge],
  );

  const runDiscover = useCallback(async () => {
    if (!bridge) return;
    const seq = ++discoverSeqRef.current;
    setDiscovering(true);
    try {
      const res = await bridge.invoke<{
        adapters: HarnessAdapterSummary[];
        discovered: DiscoveredHarnessItem[];
      }>("harnesses.discover", {});
      if (seq !== discoverSeqRef.current) return;
      setDiscovered(res.discovered ?? []);
      if (res.adapters?.length) setAdapters(res.adapters);
    } catch (error) {
      if (seq !== discoverSeqRef.current) return;
      setNotice({ tone: "error", text: formatVortexError(error) });
    } finally {
      if (seq === discoverSeqRef.current) setDiscovering(false);
    }
  }, [bridge]);

  useEffect(() => {
    if (!active) return;
    if (!hasTriggeredLoadRef.current || staleWhileHiddenRef.current) {
      const isInitialMount = !hasTriggeredLoadRef.current && !staleWhileHiddenRef.current;
      hasTriggeredLoadRef.current = true;
      staleWhileHiddenRef.current = false;
      void loadAll({ reuseInFlightCatalog: isInitialMount });
    }
  }, [active, loadAll]);

  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey === lastRefreshKeyRef.current) return;
    lastRefreshKeyRef.current = refreshKey;
    if (!activeRef.current) {
      staleWhileHiddenRef.current = true;
      return;
    }
    void loadAll();
  }, [refreshKey, loadAll]);

  useEffect(() => {
    if (selection?.kind === "base") {
      void loadNativeAssets(selection.harnessId);
    } else {
      setNativeAssets(null);
      setNativeLoading(false);
    }
  }, [selection, loadNativeAssets]);

  useEffect(() => () => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (!activeRef.current) {
      staleWhileHiddenRef.current = true;
      return;
    }
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void loadAll();
    }, 100);
  }, [loadAll]);

  useUiEvent<OpenDataChangedPayload>("opendata.changed", (payload) => {
    const selfKey =
      payload?.kind === "identity" && payload.id
        ? `identity:${payload.id}`
        : payload?.kind === "user-tags"
          ? payload.resourceKind === "identity" && payload.id
            ? `user-tags:identity:${payload.id}`
            : !payload.resourceKind && !payload.id
              ? "user-tags:file"
              : ""
          : "";
    if (selfKey && consumeSelfToken(selfEventsRef.current, selfKey)) return;
    if (payload?.kind && !RELEVANT_OPENDATA_KINDS.has(payload.kind)) return;
    scheduleRefresh();
  });
  useUiEvent<HarnessAccountsChangedEvent>(HARNESS_ACCOUNTS_CHANGED_EVENT, scheduleRefresh);
  useUiEvent("throne.plugin.updated", scheduleRefresh);
  useUiEvent("throne.reconnected", scheduleRefresh);

  useUiEvent<{ gatewayId?: string; snapshot?: GatewayQuotaEventSnapshot }>(
    GATEWAY_QUOTA_CHANGED_EVENT,
    (payload) => {
      const normalized = normalizeGatewayQuotaEvent(payload?.snapshot);
      if (!normalized) return;
      recordQuotaOverlay(quotaOverlayRef.current, "gateway", normalized.scopeId, normalized);
      setGatewayQuotas((prev) =>
        prev.some((item) => item.scopeId === normalized.scopeId)
          ? prev.map((item) => (item.scopeId === normalized.scopeId ? normalized : item))
          : [...prev, normalized],
      );
    },
  );

  useUiEvent<QuotaChangedEvent>(CORE_QUOTA_CHANGED_EVENT, (event) => {
    if (!event || !event.scopeId) return;
    const nextQuota = event.snapshot ?? null;
    if (event.scope === "gateway") {
      recordQuotaOverlay(quotaOverlayRef.current, "gateway", event.scopeId, nextQuota);
      setGatewayQuotas((prev) => {
        if (!nextQuota) return prev.filter((item) => item.scopeId !== event.scopeId);
        return prev.some((item) => item.scopeId === event.scopeId)
          ? prev.map((item) => (item.scopeId === event.scopeId ? nextQuota : item))
          : [...prev, nextQuota];
      });
      return;
    }
    if (event.scope === "account") {
      recordQuotaOverlay(quotaOverlayRef.current, "account", event.scopeId, nextQuota);
      setAccounts((prev) =>
        prev.some((acc) => acc.id === event.scopeId)
          ? prev.map((acc) => (acc.id === event.scopeId ? { ...acc, quota: nextQuota } : acc))
          : prev,
      );
      return;
    }
    if (event.scope === "harness") {
      const evBucket = event.bucket?.trim() || nextQuota?.bucket?.trim() || undefined;
      recordQuotaOverlay(quotaOverlayRef.current, "harness", event.scopeId, nextQuota, evBucket);
      if (!evBucket) {
        setHarnesses((prev) =>
          prev.some((h) => h.id === event.scopeId)
            ? prev.map((h) => (h.id === event.scopeId ? { ...h, quota: nextQuota } : h))
            : prev,
        );
      }
      const sameSlot = (item: UnifiedQuotaSnapshot) =>
        item.scopeId === event.scopeId && (item.bucket?.trim() || undefined) === evBucket;
      setHarnessQuotas((prev) => {
        if (!nextQuota) return prev.filter((item) => !sameSlot(item));
        return prev.some(sameSlot)
          ? prev.map((item) => (sameSlot(item) ? nextQuota : item))
          : [...prev, nextQuota];
      });
    }
  });

  const guardNavigation = useCallback((action: () => void) => {
    runIdentityNavigationGuard(anyDirtyRef.current, action, (pending) => setPendingNav(() => pending));
  }, []);

  const confirmPendingNav = useCallback(() => {
    const fn = pendingNav;
    setPendingNav(null);
    const sel = selectionRef.current;
    if (sel?.kind === "derived" || sel?.kind === "create-derived") {
      const nextDraft = resolveDraftAfterConfirmedDiscard({
        selection: sel,
        identities: identitiesRef.current,
        harnesses: harnessesRef.current,
        currentDraft: draftRef.current,
      });
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      setDraftChangeToken((n) => n + 1);
      if (sel.kind === "create-derived") {
        createSeqRef.current += 1;
        setCreateSeq(createSeqRef.current);
      }
    } else if (sel?.kind === "register-harness") {
      setCreateHarnessLabelDraft("");
    }
    setCreateDirty(false);
    setHarnessPaneDirty(false);
    setNotice(null);
    fn?.();
  }, [pendingNav, setNotice]);

  const exitCreationMode = useCallback(() => {
    const sel = selectionRef.current;
    if (sel?.kind !== "register-harness" && sel?.kind !== "create-derived") return;
    selectionVersionRef.current += 1;
    setNotice(null);
    setCreateHarnessLabelDraft("");
    setHarnessPaneDirty(false);
    setCreateDirty(false);
    const fallback = harnessesRef.current[0];
    setSelection(fallback ? { kind: "base", harnessId: fallback.id } : null);
  }, [setNotice]);

  const selectBase = useCallback(
    (harnessId: string) => {
      if (selectionRef.current?.kind === "base" && selectionRef.current.harnessId === harnessId) return;
      guardNavigation(() => {
        selectionVersionRef.current += 1;
        setNotice(null);
        setHarnessPaneDirty(false);
        setCreateDirty(false);
        setSelection({ kind: "base", harnessId });
      });
    },
    [guardNavigation],
  );

  const selectDerived = useCallback(
    (identityId: string) => {
      if (selectionRef.current?.kind === "derived" && selectionRef.current.identityId === identityId) return;
      guardNavigation(() => {
        const target = identitiesRef.current.find((item) => !item.default && item.ref.identity === identityId);
        selectionVersionRef.current += 1;
        setNotice(null);
        setHarnessPaneDirty(false);
        setCreateDirty(false);
        setSelection({ kind: "derived", identityId });
        if (target) {
          setDraft(createDraftFromIdentity(harnessesRef.current[0]?.id ?? "", target));
          setDraftChangeToken((n) => n + 1);
        } else {
          // Bump loadSeq and fetch fresh catalog so stale in-flight loads cannot overwrite this focus target.
          void loadAll();
        }
      });
    },
    [guardNavigation],
  );

  const startCreateDerived = useCallback(
    (parentHarnessId?: string) => {
      guardNavigation(() => {
        const fallbackHarness =
          parentHarnessId && harnessesRef.current.some((h) => h.id === parentHarnessId)
            ? parentHarnessId
            : harnessesRef.current[0]?.id ?? "";
        selectionVersionRef.current += 1;
        createSeqRef.current += 1;
        setNotice(null);
        setHarnessPaneDirty(false);
        setCreateDirty(false);
        setDraft(createDraftFromIdentity(fallbackHarness));
        setCreateSeq(createSeqRef.current);
        setDraftChangeToken((n) => n + 1);
        setSelection({ kind: "create-derived", parentHarnessId: fallbackHarness || undefined });
      });
    },
    [guardNavigation],
  );

  const startScanHarness = useCallback(() => {
    if (selectionRef.current?.kind === "scan-harness") {
      void runDiscover();
      return;
    }
    guardNavigation(() => {
      selectionVersionRef.current += 1;
      setNotice(null);
      setHarnessPaneDirty(false);
      setCreateDirty(false);
      setSelection({ kind: "scan-harness" });
      void runDiscover();
    });
  }, [guardNavigation, runDiscover]);

  const startRegisterHarness = useCallback(() => {
    if (selectionRef.current?.kind === "register-harness") return;
    guardNavigation(() => {
      selectionVersionRef.current += 1;
      setNotice(null);
      setCreateHarnessLabelDraft("");
      setHarnessPaneDirty(false);
      setCreateDirty(false);
      setSelection({ kind: "register-harness" });
    });
  }, [guardNavigation]);

  const updateDraft = useCallback((updater: (prev: IdentityDraft) => IdentityDraft) => {
    setDraft(updater);
    if (selectionRef.current?.kind === "create-derived") setCreateDirty(true);
    setDraftChangeToken((n) => n + 1);
  }, []);

  const supportsContextWindowOverrideForHarness = useCallback(
    (harnessId: string): boolean | undefined => {
      if (!harnessId.trim()) return undefined;
      const matched = harnessesRef.current.find((h) => h.id === harnessId);
      if (!matched) return undefined;
      const cap = resolveEffectiveHarnessCapabilities({
        harnessId: matched.id,
        targetId: matched.targetId,
        harness: matched,
        harnessCapabilities,
        adapterCapabilities,
        adaptersByTarget,
      });
      return cap?.contextWindowOverride === true;
    },
    [adapterCapabilities, adaptersByTarget, harnessCapabilities],
  );

  const resetDerivedIdentity = useCallback(() => {
    const sel = selectionRef.current;
    if (sel?.kind !== "derived") return;
    const current = identitiesRef.current.find(
      (item) => !item.default && item.ref.identity === sel.identityId,
    );
    if (!current) return;
    setDraft(createDraftFromIdentity(harnessesRef.current[0]?.id ?? "", current));
    setDraftChangeToken((n) => n + 1);
    setNotice(null);
  }, []);

  const saveDerivedIdentity = useCallback(async (): Promise<IdentityWorkbenchItem | null> => {
    if (!bridge || !selectedIdentity || selectedIdentity.default || savingRef.current) return null;
    const identityId = selectedIdentity.ref.identity;
    if (!identityId) return null;
    const submittedIdentity = selectedIdentity;
    const submittedName = selectedIdentity.name || identityId;
    const submittedDraft = draftRef.current;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    try {
      const supportsContextWindowOverride = supportsContextWindowOverrideForHarness(submittedDraft.harness);
      const payload = buildDerivedIdentitySaveRequest(submittedDraft, submittedIdentity, {
        supportsContextWindowOverride,
      });
      const identityTokenKey = `identity:${identityId}`;
      const tagTokenKey = payload.userTags !== undefined ? `user-tags:identity:${identityId}` : "";
      markSelfToken(selfEventsRef.current, identityTokenKey);
      if (tagTokenKey) markSelfToken(selfEventsRef.current, tagTokenKey);
      const savedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.save", { ...payload });
      // Invalidate any slower pre-save catalog load without cancelling in-flight accounts/quota supplements,
      // and absorb fs.watch / user-tags.json poll echoes from this write.
      catalogSeqRef.current += 1;
      markSelfToken(selfEventsRef.current, identityTokenKey, SELF_WATCH_ECHO_TTL_MS);
      if (tagTokenKey) markSelfToken(selfEventsRef.current, "user-tags:file", SELF_TAG_FILE_ECHO_TTL_MS);
      const saved = normalizeWorkbenchItem(savedRaw);
      setIdentities((prev) =>
        prev.map((item) => (identityRefKey(item.ref) === identityRefKey(saved.ref) ? saved : item)),
      );
      const stillViewingSame =
        selectionRef.current?.kind === "derived" && selectionRef.current.identityId === identityId;
      setDraft((prev) =>
        shouldApplyIdentitySaveToDraft({
          currentSelection: selectionRef.current,
          currentDraft: prev,
          submittedIdentityId: identityId,
          submittedDraft,
        })
          ? createDraftFromIdentity(harnessesRef.current[0]?.id ?? "", saved)
          : prev,
      );
      if (stillViewingSame) {
        setDraftChangeToken((n) => n + 1);
        setNotice({ tone: "ok", text: tr("shared.identity.saved", "身份配置已保存。") });
      } else {
        setNotice({
          tone: "ok",
          text: tr("shared.identity.savedNamed", "身份「{name}」配置已保存。", {
            name: saved.name || submittedName,
          }),
        });
      }
      onChanged?.({ savedIdentity: saved });
      return stillViewingSame ? saved : null;
    } catch (error) {
      const stillViewingSame =
        selectionRef.current?.kind === "derived" && selectionRef.current.identityId === identityId;
      const errText = formatIdentityError(error);
      setNotice({
        tone: "error",
        text: stillViewingSame ? errText : `${submittedName}: ${errText}`,
      });
      return null;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [bridge, onChanged, selectedIdentity, setNotice, supportsContextWindowOverrideForHarness]);

  const createDerivedIdentity = useCallback(async () => {
    if (!bridge || savingRef.current) return;
    const submittedDraft = draftRef.current;
    const id = submittedDraft.id.trim();
    if (!id) return;
    const submittedCreateSeq = createSeqRef.current;
    const submittedSelVersion = selectionVersionRef.current;
    const isStillSameCreate = () =>
      selectionRef.current?.kind === "create-derived" &&
      createSeqRef.current === submittedCreateSeq &&
      selectionVersionRef.current === submittedSelVersion;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    try {
      const supportsContextWindowOverride = supportsContextWindowOverrideForHarness(submittedDraft.harness);
      const identityTokenKey = `identity:${id}`;
      const tagTokenKey = submittedDraft.draftUserTags.length > 0 ? `user-tags:identity:${id}` : "";
      markSelfToken(selfEventsRef.current, identityTokenKey);
      if (tagTokenKey) markSelfToken(selfEventsRef.current, tagTokenKey);
      const savedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.save", {
        id,
        document: buildIdentityCreateDocument(submittedDraft, { supportsContextWindowOverride }),
        create: true,
        ...(submittedDraft.draftUserTags.length > 0 ? { userTags: submittedDraft.draftUserTags } : {}),
      });
      markSelfToken(selfEventsRef.current, identityTokenKey, SELF_WATCH_ECHO_TTL_MS);
      if (tagTokenKey) markSelfToken(selfEventsRef.current, "user-tags:file", SELF_TAG_FILE_ECHO_TTL_MS);
      const saved = normalizeWorkbenchItem(savedRaw);
      setIdentities((prev) => {
        const key = identityRefKey(saved.ref);
        const next = prev.some((item) => identityRefKey(item.ref) === key)
          ? prev.map((item) => (identityRefKey(item.ref) === key ? saved : item))
          : [...prev, saved];
        identitiesRef.current = next;
        return next;
      });
      if (isStillSameCreate() && JSON.stringify(draftRef.current) === JSON.stringify(submittedDraft)) {
        setCreateDirty(false);
      }
      await loadAll();
      if (isStillSameCreate() && saved.ref.identity) {
        const latestSaved =
          identitiesRef.current.find((item) => !item.default && item.ref.identity === saved.ref.identity) ?? saved;
        const savedBaseDraft = createDraftFromIdentity(harnessesRef.current[0]?.id ?? "", latestSaved);
        selectionVersionRef.current += 1;
        setCreateDirty(false);
        setSelection({ kind: "derived", identityId: saved.ref.identity });
        setDraft((prev) => reconcileIdentityDraftAfterCreate(prev, submittedDraft, savedBaseDraft));
        setDraftChangeToken((n) => n + 1);
      }
      setNotice({
        tone: "ok",
        text: tr("shared.identity.created", "已创建派生身份「{name}」。", { name: saved.name }),
      });
      onChanged?.({ savedIdentity: saved });
    } catch (error) {
      setNotice({ tone: "error", text: formatIdentityError(error) });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [bridge, loadAll, onChanged, setNotice, supportsContextWindowOverrideForHarness]);

  const submitCopyIdentity = useCallback(
    async (newId: string, name: string) => {
      if (!bridge || !copyTarget || copyBusy) return;
      setCopyBusy(true);
      setCopyError(null);
      try {
        const trimmedName = name.trim();
        const copiedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
          ...copyTarget.ref,
          newId: newId.trim(),
          ...(trimmedName ? { name: trimmedName } : {}),
        });
        const copied = normalizeWorkbenchItem(copiedRaw);
        setCopyTarget(null);
        await loadAll();
        if (copied.ref.identity) {
          setSelection({ kind: "derived", identityId: copied.ref.identity });
          setDraft(createDraftFromIdentity(harnessesRef.current[0]?.id ?? "", copied));
          setDraftChangeToken((n) => n + 1);
        }
        setNotice({
          tone: "ok",
          text: tr("shared.identity.copied", "已复制身份「{name}」。", { name: copied.name }),
        });
        onChanged?.();
      } catch (error) {
        toast.push({ tone: "error", text: formatIdentityError(error) });
      } finally {
        setCopyBusy(false);
      }
    },
    [bridge, copyBusy, copyTarget, loadAll, onChanged, toast],
  );

  const submitRemoveIdentity = useCallback(
    async (removeBrowsers: boolean) => {
      if (!bridge || !removeTarget || removeBusy || !removeTarget.ref.identity) return;
      setRemoveBusy(true);
      setRemoveError(null);
      try {
        const parentId = getIdentityParentHarnessId(removeTarget);
        await bridge.invoke("identities.remove", {
          identity: removeTarget.ref.identity,
          removeBrowsers,
        });
        setRemoveTarget(null);
        await loadAll();
        if (parentId && harnessesRef.current.some((h) => h.id === parentId)) {
          setSelection({ kind: "base", harnessId: parentId });
        } else if (harnessesRef.current[0]) {
          setSelection({ kind: "base", harnessId: harnessesRef.current[0].id });
        } else {
          setSelection(null);
        }
        setNotice({ tone: "ok", text: tr("shared.identity.removed", "已删除派生身份。") });
        onChanged?.();
      } catch (error) {
        toast.push({ tone: "error", text: formatIdentityError(error) });
      } finally {
        setRemoveBusy(false);
      }
    },
    [bridge, loadAll, onChanged, removeBusy, removeTarget, toast],
  );

  const approveHarness = useCallback(
    async (entry: HarnessEntry): Promise<boolean> => {
      if (!bridge || busyKey) return false;
      setBusyKey(`approve:${entry.id}`);
      setNotice(null);
      try {
        let digest = entry.digest;
        if (!digest) {
          const preview = await bridge.invoke<HarnessPreviewResponse>("harness.preview", { harnessId: entry.id });
          digest = preview.digest;
        }
        const confirmed = await bridge.invoke<boolean>("harness.confirm", { harnessId: entry.id, digest });
        await loadAll({ awaitHarnesses: true });
        onChanged?.();
        setNotice({
          tone: "ok",
          title: tr("shared.harness.approvedTitle", "已信任 {name}", { name: entry.name }),
          text: tr("shared.harness.approvedText", "该本机 AI 引擎执行入口已就地信任生效，可直接用于会话与身份。"),
        });
        return Boolean(confirmed);
      } catch (error) {
        await loadAll();
        setNotice({ tone: "error", text: formatVortexError(error) });
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [bridge, busyKey, loadAll, onChanged],
  );

  const removeHarness = useCallback(
    async (entry: HarnessEntry) => {
      if (!bridge || busyKey) return;
      setBusyKey(`remove:${entry.id}`);
      setNotice(null);
      try {
        const res = await bridge.invoke<{ affectedIdentities?: Array<{ id: string; name: string }> }>(
          "harnesses.remove",
          { id: entry.id },
        );
        setConfirmRemoveHarness(null);
        await loadAll({ awaitHarnesses: true });
        onChanged?.();
        const affected = res.affectedIdentities?.length ?? 0;
        setNotice({
          tone: affected > 0 ? "warn" : "ok",
          text:
            affected > 0
              ? tr("shared.harness.removedAffected", "已移除 {name}；仍有 {count} 个派生身份引用了该基类。", {
                  name: entry.name,
                  count: affected,
                })
              : tr("shared.harness.removedOk", "已移除基类 Harness {name}。", { name: entry.name }),
        });
      } catch (error) {
        setNotice({ tone: "error", text: formatVortexError(error) });
      } finally {
        setBusyKey(null);
      }
    },
    [bridge, busyKey, loadAll, onChanged],
  );

  const onHarnessSaved = useCallback(
    async (entry: HarnessEntry, isEdit: boolean) => {
      setHarnessPaneDirty(false);
      await loadAll({ awaitHarnesses: true });
      setSelection({ kind: "base", harnessId: entry.id });
      void loadNativeAssets(entry.id);
      onChanged?.();
      setNotice({
        tone: "ok",
        text: formatHarnessSavedNotice(entry, isEdit),
      });
    },
    [loadAll, loadNativeAssets, onChanged],
  );

  const syncHarnessNativeAssets = useCallback(
    async (entry: HarnessEntry) => {
      if (!bridge || nativeBusy) return;
      setNativeBusy(true);
      try {
        const res = await bridge.invoke<HarnessNativeAssetsResult>("harnesses.syncNativeAssets", { id: entry.id });
        if (res) setNativeAssets(res);
        await loadAll();
        onChanged?.();
        setNotice({ tone: "ok", text: tr("shared.harness.nativeSynced", "已刷新同步原生 Skills 与 MCP。") });
      } catch (error) {
        setNotice({ tone: "error", text: formatVortexError(error) });
      } finally {
        setNativeBusy(false);
      }
    },
    [bridge, loadAll, nativeBusy, onChanged],
  );

  const applySilentQuotaSnapshot = useCallback(
    (scope: QuotaScopeKind, scopeId: string, snap: UnifiedQuotaSnapshot | null) => {
      if (!mountedRef.current || !snap) return;
      if (!recordQuotaOverlay(quotaOverlayRef.current, scope, scopeId, snap)) return;
      if (scope === "gateway") {
        setGatewayQuotas((prev) => {
          const cur = prev.find((item) => item.scopeId === scopeId);
          if (cur && cur.checkedAt === snap.checkedAt && cur.state === snap.state) return prev;
          return cur
            ? prev.map((item) => (item.scopeId === scopeId ? snap : item))
            : [...prev, snap];
        });
      } else if (scope === "account") {
        setAccounts((prev) => {
          const cur = prev.find((item) => item.id === scopeId);
          if (!cur || (cur.quota?.checkedAt === snap.checkedAt && cur.quota?.state === snap.state)) return prev;
          return prev.map((item) => (item.id === scopeId ? { ...item, quota: snap } : item));
        });
      } else {
        const snapBucket = snap.bucket?.trim() || undefined;
        if (!snapBucket) {
          setHarnesses((prev) => {
            const cur = prev.find((item) => item.id === scopeId);
            if (!cur || (cur.quota?.checkedAt === snap.checkedAt && cur.quota?.state === snap.state)) return prev;
            return prev.map((item) => (item.id === scopeId ? { ...item, quota: snap } : item));
          });
        }
        const sameSlot = (item: UnifiedQuotaSnapshot) =>
          item.scopeId === scopeId && (item.bucket?.trim() || undefined) === snapBucket;
        setHarnessQuotas((prev) => {
          const cur = prev.find(sameSlot);
          if (cur && cur.checkedAt === snap.checkedAt && cur.state === snap.state) return prev;
          return cur
            ? prev.map((item) => (sameSlot(item) ? snap : item))
            : [...prev, snap];
        });
      }
    },
    [],
  );

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge) return [];
    const list: AutoQuotaRefreshTarget[] = [];

    for (const acc of accounts) {
      if (acc.enabled === false || acc.lastAuthState === "logged-out") continue;
      if (isSnapshotAutoRefreshSkippable(acc.quota)) continue;
      const tier = resolveHarnessAutoRefreshTier(
        adaptersByTarget.get(acc.targetId) ?? adapterCapabilities[acc.targetId],
      );
      if (!tier) continue;
      list.push({
        key: `account:${acc.id}`,
        tier,
        checkedAt: acc.quota?.checkedAt ?? null,
        resetsAt: resolveAutoRefreshResetsAt(acc.quota),
        refresh: async () => {
          const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
            scope: "account",
            scopeId: acc.id,
            auto: true,
          });
          applySilentQuotaSnapshot("account", acc.id, res?.snapshot ?? null);
          return res?.snapshot?.checkedAt ?? null;
        },
      });
    }

    for (const h of harnesses) {
      if (!h.available) continue;
      const quota = harnessQuotasById.get(h.id) ?? h.quota ?? null;
      if (isSnapshotAutoRefreshSkippable(quota)) continue;
      const tier = resolveHarnessAutoRefreshTier(
        adaptersByTarget.get(h.targetId) ?? adapterCapabilities[h.targetId],
      );
      if (!tier) continue;
      list.push({
        key: `harness:${h.id}`,
        tier,
        checkedAt: quota?.checkedAt ?? null,
        resetsAt: resolveAutoRefreshResetsAt(quota),
        refresh: async () => {
          const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
            scope: "harness",
            scopeId: h.id,
            auto: true,
          });
          applySilentQuotaSnapshot("harness", h.id, res?.snapshot ?? null);
          return res?.snapshot?.checkedAt ?? null;
        },
      });
    }

    for (const gw of gateways) {
      if (gw.entryKind === "external" || gw.entryKind === "group") continue;
      const quota = gatewayQuotasById.get(gw.id) ?? null;
      if (isSnapshotAutoRefreshSkippable(quota)) continue;
      list.push({
        key: `gateway:${gw.id}`,
        tier: "online",
        checkedAt: quota?.checkedAt ?? null,
        resetsAt: resolveAutoRefreshResetsAt(quota),
        refresh: async () => {
          const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
            scope: "gateway",
            scopeId: gw.id,
            auto: true,
          });
          applySilentQuotaSnapshot("gateway", gw.id, res?.snapshot ?? null);
          return res?.snapshot?.checkedAt ?? null;
        },
      });
    }

    return list;
  }, [
    accounts,
    adapterCapabilities,
    adaptersByTarget,
    applySilentQuotaSnapshot,
    bridge,
    gatewayQuotasById,
    gateways,
    harnessQuotasById,
    harnesses,
  ]);

  const autoQuota = useAutoQuotaRefresh({
    active: active && harnessesLoaded && accountsLoaded && quotasLoaded,
    targets: autoQuotaTargets,
  });

  const refreshQuotaScope = useCallback(
    async (scope: QuotaScopeKind, scopeId: string): Promise<QuotaRefreshResult> => {
      if (!bridge || !scopeId) return "unchanged";
      const key = `quota:${scope}:${scopeId}`;
      const prevQuota =
        scope === "gateway"
          ? gatewayQuotasById.get(scopeId) ?? null
          : scope === "account"
            ? accounts.find((item) => item.id === scopeId)?.quota ?? null
            : harnessQuotasById.get(scopeId) ?? harnesses.find((item) => item.id === scopeId)?.quota ?? null;
      const prevCheckedAt = prevQuota?.checkedAt ?? null;
      const hadCachedSnapshot = Boolean(prevQuota);
      setBusyKey(key);
      try {
        const res = await bridge.invoke<QuotaGetResult>("quota.refresh", { scope, scopeId });
        const snap = res?.snapshot ?? null;
        if (snap && recordQuotaOverlay(quotaOverlayRef.current, scope, scopeId, snap)) {
          if (scope === "gateway") {
            setGatewayQuotas((prev) =>
              prev.some((item) => item.scopeId === scopeId)
                ? prev.map((item) => (item.scopeId === scopeId ? snap : item))
                : [...prev, snap],
            );
          } else if (scope === "account") {
            setAccounts((prev) => prev.map((item) => (item.id === scopeId ? { ...item, quota: snap } : item)));
          } else {
            const snapBucket = snap.bucket?.trim() || undefined;
            if (!snapBucket) {
              setHarnesses((prev) => prev.map((item) => (item.id === scopeId ? { ...item, quota: snap } : item)));
            }
            const sameSlot = (item: UnifiedQuotaSnapshot) =>
              item.scopeId === scopeId && (item.bucket?.trim() || undefined) === snapBucket;
            setHarnessQuotas((prev) =>
              prev.some(sameSlot)
                ? prev.map((item) => (sameSlot(item) ? snap : item))
                : [...prev, snap],
            );
          }
        }
        const outcome = classifyManualQuotaRefreshResult(snap, prevCheckedAt);
        if (outcome === "refreshed") {
          autoQuota.markRefreshed(`${scope}:${scopeId}`);
          return "refreshed";
        }
        setNotice(formatQuotaRefreshFallback(hadCachedSnapshot || Boolean(snap?.stale), "identity"));
        return outcome;
      } catch (error) {
        setNotice({ tone: "error", text: formatVortexError(error) });
        throw error;
      } finally {
        setBusyKey((cur) => (cur === key ? null : cur));
      }
    },
    [accounts, autoQuota, bridge, gatewayQuotasById, harnessQuotasById, harnesses, setNotice],
  );

  const batchRefreshScopes = useMemo(
    () =>
      selectBatchRefreshQuotaScopes({
        gateways,
        accounts,
        harnesses,
        gatewayQuotasById,
        harnessQuotasById,
        adaptersByTarget,
        adapterCapabilities,
        mode: "manual",
      }),
    [accounts, adapterCapabilities, adaptersByTarget, gatewayQuotasById, gateways, harnessQuotasById, harnesses],
  );
  const hasBatchRefreshTargets =
    batchRefreshScopes.gatewayIds.length > 0 ||
    batchRefreshScopes.accountIds.length > 0 ||
    batchRefreshScopes.harnessIds.length > 0;

  const refreshAllSupportedQuotas = useCallback(async (): Promise<QuotaRefreshResult> => {
    if (!bridge || refreshingAllQuotas) return "unchanged";
    setRefreshingAllQuotas(true);
    try {
      // Explicit user click; refreshes supported gateways & enabled managed/logged-in accounts & adapters immediately.
      const { gatewayIds, accountIds, harnessIds } = selectBatchRefreshQuotaScopes({
        gateways,
        accounts,
        harnesses,
        gatewayQuotasById,
        harnessQuotasById,
        adaptersByTarget,
        adapterCapabilities,
        mode: "manual",
      });
      const total = gatewayIds.length + accountIds.length + harnessIds.length;
      if (total === 0) return "unchanged";

      let succeeded = 0;
      let failed = 0;
      let empty = 0;
      let retainedCache = 0;

      const recordItemOutcome = (
        snap: UnifiedQuotaSnapshot | null,
        prevCheckedAt: string | null,
        hadPrior: boolean,
        refreshKey: string,
      ) => {
        const outcome = classifyManualQuotaRefreshResult(snap, prevCheckedAt);
        if (outcome === "refreshed") {
          succeeded += 1;
          autoQuota.markRefreshed(refreshKey);
        } else if (outcome === "error" || (snap?.errorKind && !snap.stale && !hadPrior)) {
          failed += 1;
        } else {
          empty += 1;
          if (hadPrior || snap?.stale === true) retainedCache += 1;
        }
      };

      const tasks: Promise<void>[] = [];
      for (const gatewayId of gatewayIds) {
        const prevQuota = gatewayQuotasById.get(gatewayId) ?? null;
        const prevCheckedAt = prevQuota?.checkedAt ?? null;
        const hadPrior = Boolean(prevQuota);
        tasks.push(
          bridge
            .invoke<QuotaGetResult>("quota.refresh", { scope: "gateway", scopeId: gatewayId })
            .then((res) => {
              const snap = res?.snapshot ?? null;
              if (snap && recordQuotaOverlay(quotaOverlayRef.current, "gateway", gatewayId, snap)) {
                setGatewayQuotas((prev) =>
                  prev.some((item) => item.scopeId === gatewayId)
                    ? prev.map((item) => (item.scopeId === gatewayId ? snap : item))
                    : [...prev, snap],
                );
              }
              recordItemOutcome(snap, prevCheckedAt, hadPrior, `gateway:${gatewayId}`);
            })
            .catch(() => {
              failed += 1;
            }),
        );
      }
      for (const accountId of accountIds) {
        const prevQuota = accounts.find((a) => a.id === accountId)?.quota ?? null;
        const prevCheckedAt = prevQuota?.checkedAt ?? null;
        const hadPrior = Boolean(prevQuota);
        tasks.push(
          bridge
            .invoke<QuotaGetResult>("quota.refresh", { scope: "account", scopeId: accountId })
            .then((res) => {
              const snap = res?.snapshot ?? null;
              if (snap && recordQuotaOverlay(quotaOverlayRef.current, "account", accountId, snap)) {
                setAccounts((prev) => prev.map((item) => (item.id === accountId ? { ...item, quota: snap } : item)));
              }
              recordItemOutcome(snap, prevCheckedAt, hadPrior, `account:${accountId}`);
            })
            .catch(() => {
              failed += 1;
            }),
        );
      }
      for (const harnessId of harnessIds) {
        const prevQuota = harnessQuotasById.get(harnessId) ?? harnesses.find((h) => h.id === harnessId)?.quota ?? null;
        const prevCheckedAt = prevQuota?.checkedAt ?? null;
        const hadPrior = Boolean(prevQuota);
        tasks.push(
          bridge
            .invoke<QuotaGetResult>("quota.refresh", { scope: "harness", scopeId: harnessId })
            .then((res) => {
              const snap = res?.snapshot ?? null;
              const snapBucket = snap?.bucket?.trim() || undefined;
              if (snap && recordQuotaOverlay(quotaOverlayRef.current, "harness", harnessId, snap, snapBucket)) {
                if (!snapBucket) {
                  setHarnesses((prev) => prev.map((item) => (item.id === harnessId ? { ...item, quota: snap } : item)));
                }
                const sameSlot = (item: UnifiedQuotaSnapshot) =>
                  item.scopeId === harnessId && (item.bucket?.trim() || undefined) === snapBucket;
                setHarnessQuotas((prev) =>
                  prev.some(sameSlot)
                    ? prev.map((item) => (sameSlot(item) ? snap : item))
                    : [...prev, snap],
                );
              }
              recordItemOutcome(snap, prevCheckedAt, hadPrior, `harness:${harnessId}`);
            })
            .catch(() => {
              failed += 1;
            }),
        );
      }
      await Promise.all(tasks);
      const summary: PoolRefreshSummary = { total, succeeded, failed, empty, retainedCache };
      setNotice(formatBatchQuotaRefreshNotice(summary, i18n.get()));
      return poolRefreshSummaryToButtonResult(summary);
    } finally {
      setRefreshingAllQuotas(false);
    }
  }, [accounts, adapterCapabilities, adaptersByTarget, autoQuota, bridge, gatewayQuotasById, gateways, harnessQuotasById, harnesses, refreshingAllQuotas, setNotice]);

  const refreshHarnessQuota = useCallback(
    (entry: HarnessEntry): Promise<QuotaRefreshResult> => refreshQuotaScope("harness", entry.id),
    [refreshQuotaScope],
  );

  const refreshAccountPool = useCallback(
    async (targetId: string): Promise<QuotaRefreshResult> => {
      if (!bridge || !targetId) return "unchanged";
      const prevCheckedById = new Map(accounts.map((acc) => [acc.id, acc.quota?.checkedAt ?? null]));
      const hadCachedAccountIds = new Set(accounts.filter((acc) => Boolean(acc.quota)).map((acc) => acc.id));
      const key = `quota:pool:${targetId}`;
      setBusyKey(key);
      try {
        const res = await bridge.invoke<HarnessAccountPoolRefreshResult>("harnessAccounts.pool.refresh", {
          targetId,
        });
        if (res && Array.isArray(res.results)) {
          const updatedMap = new Map<string, UnifiedQuotaSnapshot | null>();
          for (const item of res.results) {
            if (item.error || !item.snapshot) continue;
            if (recordQuotaOverlay(quotaOverlayRef.current, "account", item.accountId, item.snapshot)) {
              updatedMap.set(item.accountId, item.snapshot);
            }
            if (isFreshValidQuotaSnapshot(item.snapshot, prevCheckedById.get(item.accountId) ?? null)) {
              autoQuota.markRefreshed(`account:${item.accountId}`);
            }
          }
          if (updatedMap.size > 0) {
            setAccounts((prev) =>
              prev.map((acc) => (updatedMap.has(acc.id) ? { ...acc, quota: updatedMap.get(acc.id) ?? null } : acc)),
            );
          }
          await loadAll();
          const summary = summarizePoolRefreshResults(
            res.results,
            (accountId) => hadCachedAccountIds.has(accountId),
            prevCheckedById,
          );
          setNotice(formatPoolRefreshNotice(summary, i18n.get()));
          return poolRefreshSummaryToButtonResult(summary);
        }
        return "unchanged";
      } catch (error) {
        setNotice({ tone: "error", text: formatVortexError(error) });
        throw error;
      } finally {
        setBusyKey((cur) => (cur === key ? null : cur));
      }
    },
    [accounts, autoQuota, bridge, loadAll, setNotice],
  );

  const refreshAccountStatus = useCallback(
    async (accountId: string, harnessId?: string) => {
      if (!bridge || checkingAccountId) return null;
      setCheckingAccountId(accountId);
      try {
        const res = await bridge.invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", {
          accountId,
          refresh: true,
          ...(harnessId ? { harnessId } : {}),
        });
        await loadAll();
        const feedback = formatAccountStatusRefresh(res);
        setNotice({
          tone: res.state === "logged-in" ? "ok" : feedback.isError ? "warn" : "info",
          text: feedback.text,
        });
        return res;
      } catch (error) {
        setNotice({ tone: "error", text: formatAccountError(error) });
        return null;
      } finally {
        setCheckingAccountId(null);
      }
    },
    [bridge, checkingAccountId, loadAll],
  );

  const openDesktopForRef = useCallback(
    async (ref: CoreIdentityRef) => {
      if (!bridge || busyKey) return;
      setBusyKey("desktop");
      try {
        const res = await bridge.invoke<HarnessOpenDesktopResult>("locations.openDesktop", ref);
        if (res?.opened === false) {
          throw new Error(tr("shared.launch.errDesktopOpenFailed", "未能打开原生桌面端，请检查本机客户端是否可用。"));
        }
        const feedback = formatDesktopLaunchNotice(res ?? {});
        toast.push({ id: "idw-desktop-launch", tone: feedback.tone, text: feedback.text });
      } catch (error) {
        toast.push({ id: "idw-desktop-launch", tone: "error", text: formatIdentityError(error) });
      } finally {
        setBusyKey(null);
      }
    },
    [bridge, busyKey, toast],
  );

  const openBrowserForIdentity = useCallback(
    async (identityId: string) => {
      if (!bridge || busyKey) return;
      setBusyKey("browser");
      setNotice(null);
      try {
        const res = await bridge.invoke<{ isolated?: boolean; browser?: string }>("browsers.open", {
          identity: identityId,
        });
        setNotice({
          tone: res?.isolated ? "ok" : "warn",
          text: res?.isolated
            ? tr("shared.identity.browserOpened", "已打开该身份的独立隔离浏览器。")
            : tr("shared.identity.browserFallback", "未检测到支持隔离配置目录的浏览器，已回退系统默认浏览器。"),
        });
      } catch (error) {
        setNotice({ tone: "error", text: formatIdentityError(error) });
      } finally {
        setBusyKey(null);
      }
    },
    [bridge, busyKey],
  );

  const openShellDebugForRef = useCallback(
    async (ref: CoreIdentityRef) => {
      if (!bridge || busyKey) return;
      setBusyKey("shell-debug");
      try {
        const res = await bridge.invoke<{ mode?: string; terminalId?: string }>("locations.openTerminal", ref);
        if (res?.mode === "embedded") {
          void bridge
            .invoke("shell.focusTerminal", res.terminalId ? { terminalId: res.terminalId } : {})
            .catch(() => undefined);
        }
        toast.push({
          id: "idw-shell-debug",
          tone: "ok",
          text: tr("shared.identity.shellDebugOpened", "已打开纯 Shell 调试环境。"),
        });
      } catch (error) {
        toast.push({
          id: "idw-shell-debug",
          tone: "error",
          text: formatIdentityError(error),
        });
      } finally {
        setBusyKey(null);
      }
    },
    [bridge, busyKey, toast],
  );

  const counts = useMemo(() => {
    let derived = 0;
    let issues = 0;
    for (const item of identities) {
      if (!item.default) derived += 1;
      if (item.issues.length > 0) issues += 1;
    }
    return { bases: harnesses.length, derived, issues };
  }, [harnesses.length, identities]);

  return {
    harnesses,
    adapters,
    adaptersByTarget,
    adapterCapabilities,
    harnessCapabilities,
    identities,
    tools,
    toolingConfigAvailable,
    gateways,
    gatewaysById,
    catalogIssues,
    accounts,
    accountsById,
    harnessQuotasById,
    gatewayQuotasById,
    refreshingAllQuotas,
    allTags,
    counts,
    discovered,
    discovering,
    nativeAssets,
    nativeLoading,
    nativeBusy,
    selection,
    setSelection,
    selectedHarness,
    selectedIdentity,
    creatingDerived,
    createSeq,
    draft,
    basicDirty,
    entranceDirty,
    toolsPromptDirty,
    userTagsDirty,
    anyDirty,
    draftChangeToken,
    createHarnessLabelDraft,
    setCreateHarnessLabelDraft,
    setHarnessPaneDirty,
    loading,
    loadedOnce,
    harnessesLoaded,
    harnessesLoadError,
    accountsLoaded,
    accountsLoadError,
    quotasLoaded,
    supplementLoading,
    busyKey,
    checkingAccountId,
    saving,
    notice,
    setNotice,
    lastSync,
    copyTarget,
    setCopyTarget,
    copyBusy,
    copyError,
    setCopyError,
    removeTarget,
    setRemoveTarget,
    removeBusy,
    removeError,
    setRemoveError,
    confirmRemoveHarness,
    setConfirmRemoveHarness,
    pendingNav,
    setPendingNav,
    confirmPendingNav,
    exitCreationMode,
    guardNavigation,
    loadAll,
    runDiscover,
    selectBase,
    selectDerived,
    startCreateDerived,
    startScanHarness,
    startRegisterHarness,
    updateDraft,
    resetDerivedIdentity,
    saveDerivedIdentity,
    createDerivedIdentity,
    submitCopyIdentity,
    submitRemoveIdentity,
    approveHarness,
    removeHarness,
    onHarnessSaved,
    syncHarnessNativeAssets,
    refreshHarnessQuota,
    refreshQuotaScope,
    refreshAccountPool,
    refreshAllSupportedQuotas,
    hasBatchRefreshTargets,
    refreshAccountStatus,
    openDesktopForRef,
    openBrowserForIdentity,
    openShellDebugForRef,
  };
}

export type IdentityWorkbenchController = ReturnType<typeof useIdentityWorkbenchController>;
