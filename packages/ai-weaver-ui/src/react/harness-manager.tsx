import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  resolveSubscriptionExpiry,
  type AdapterCapabilitySummary,
  type HarnessCapabilities,
  type HarnessInstallGuide,
  type HarnessInstallation,
  type HarnessNativeAssetsResult,
  type HarnessNativeLinkView,
  type NativePluginAsset,
  type QuotaChangedEvent,
  type QuotaGetResult,
  type ShellBookmarkPageId,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { useUiBridge, useUiEvent, useUiLocale, useViewportTier } from "./bridge.js";
import { useCardDensity } from "./card-density.js";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  type NoticeTone,
} from "./controls.js";
import { formatVortexError } from "./errors.js";
import { FilterBar, type FilterField, type FilterSortOption } from "./filter-bar.js";
import { usePaperToast } from "./paper-toast.js";
import {
  HarnessCreatePane,
  HarnessDetailPane,
  HarnessScanPane,
  formatHarnessSavedNotice,
  formatHarnessUnavailableError,
  type HarnessDetailSubTab,
  type HarnessStatusMeta,
} from "./harness-detail.js";
import { HarnessCapabilityMatrix } from "./identity-workbench/HarnessCapabilityMatrix.js";
import { formatTargetDisplayLabel } from "./readable-label.js";
import { ListDetailLayout, type ListDetailMode } from "./layout.js";
import { PaperDraftCard } from "./paper-card.js";
import {
  classifyManualQuotaRefreshResult,
  createQuotaOverlayTracker,
  formatQuotaRefreshFallback,
  recordQuotaOverlay,
  resolveFreshQuota,
  type QuotaRefreshResult,
} from "./quota-display.js";
import {
  formatSubscriptionExpiryLabel,
  hasSubscriptionMetadataChanged,
} from "./quota-subscription-model.js";
import {
  isFreshValidQuotaSnapshot,
  isSnapshotAutoRefreshSkippable,
  resolveAutoRefreshResetsAt,
  resolveHarnessAutoRefreshTier,
  useAutoQuotaRefresh,
  type AutoQuotaRefreshTarget,
} from "./quota-components/index.js";
import { WorkbenchList, type WorkbenchCardProps } from "./workbench-list.js";
import { EMPTY_FILTER_STATE, type FilterState } from "./workbench-model.js";

export type HarnessApprovalState = "granted" | "pending" | "changed";

export interface HarnessAdapterSummary {
  targetId: string;
  displayName: string;
  kind?: string;
  capabilities?: HarnessCapabilities;
  installGuide?: HarnessInstallGuide;
  supportsUsage?: boolean;
  supportsOfflineQuota?: boolean;
}

export type { HarnessNativeAssetsResult, HarnessNativeLinkView, NativePluginAsset };

export type HarnessNativeSummary = NonNullable<HarnessNativeAssetsResult["nativeSummary"]>;

export interface HarnessEntry {
  id: string;
  name: string;
  label?: string;
  targetId: string;
  entryPath: string;
  available: boolean;
  granted: boolean;
  approvalState?: HarnessApprovalState;
  digest?: string;
  resolvedEntry: string;
  previousResolvedEntry?: string;
  previousTargetId?: string;
  error?: string;
  errorCode?: string;
  usedBy: Array<{ id: string; name: string }>;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  nativeExtensions?: boolean;
  shareNativeAssets?: boolean;
  isolatedProfile?: boolean;
  nativeSummary?: HarnessNativeSummary;
  userTags?: string[];
  quota?: UnifiedQuotaSnapshot | null;
  capabilities?: AdapterCapabilitySummary;
}

export interface DiscoveredHarnessItem extends HarnessInstallation {
  registeredId: string | null;
  resolvedEntry: string;
}

interface HarnessListResponse {
  harnesses: HarnessEntry[];
  adapters: HarnessAdapterSummary[];
  issues: Array<{ kind?: string; file: string; message: string }>;
}

interface HarnessPreviewResponse {
  digest: string;
  granted: boolean;
  approvalState?: HarnessApprovalState;
  key: string;
  target: { entryPath: string; resolvedEntry: string; targetId: string; provider: string };
}

export type { HarnessDetailSubTab };

export interface HarnessManagerFocusRequest {
  seq: number;
  harnessId?: string;
  subTab?: HarnessDetailSubTab;
  scan?: boolean;
  returnPageId?: ShellBookmarkPageId;
}

export interface HarnessManagerPanelProps {
  /** Whether the panel is currently visible; defers background reloads until shown. Defaults to true. */
  active?: boolean;
  /** Called after registering, editing, approving, or removing a Harness installation. */
  onChanged?: () => void;
  /** Optional programmatic focus target (e.g. jump straight to a Harness & its Accounts subtab). */
  focusRequest?: HarnessManagerFocusRequest | null;
  /** Optional host-side callback when returning to the originating draft after scan/trust approval. */
  onReturnDraft?: (targetPageId: ShellBookmarkPageId, selectedHarnessId?: string) => void;
  /** Optional callback to open the single-category harness adapter market (0/N-item persistent button). */
  onOpenMarket?: () => void;
  /** Re-read registered harnesses and available adapters after a market installation. */
  refreshKey?: number;
  className?: string;
}

type HarnessRightMode = "detail" | "scan" | "create";

function resolveStatusKey(entry: HarnessEntry): "unavailable" | HarnessApprovalState {
  if (!entry.available) return "unavailable";
  if (entry.approvalState) return entry.approvalState;
  return entry.granted ? "granted" : "pending";
}

function statusMeta(entry: HarnessEntry): HarnessStatusMeta {
  const key = resolveStatusKey(entry);
  if (key === "unavailable") return { key, tone: "error", label: tr("shared.harness.statusUnavailable", "不可用") };
  if (key === "granted") return { key, tone: "ok", label: tr("shared.harness.statusTrusted", "已信任") };
  if (key === "changed") return { key, tone: "waiting", label: tr("shared.harness.statusChanged", "有变化，需重新确认") };
  return { key, tone: "waiting", label: tr("shared.harness.statusPending", "待确认") };
}

const REFRESH_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M17.3 2.9v3.8h-3.8" />
  </svg>
);

const APPROVAL_RANK: Record<"unavailable" | HarnessApprovalState, number> = {
  changed: 0,
  pending: 1,
  unavailable: 2,
  granted: 3,
};

/**
 * Shared Harness management panel (Secretary-template inline white cards, in-place trust approval,
 * inline local discovery & registration). Mounts cleanly inside Harness bookmark, `--open harness`,
 * and standalone plugins' right-zone `Harness` tab.
 */
export function HarnessManagerPanel({ active = true, onChanged, focusRequest, onReturnDraft, onOpenMarket, refreshKey = 0, className = "" }: HarnessManagerPanelProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const locale = useUiLocale();
  const tier = useViewportTier();

  const [harnesses, setHarnesses] = useState<HarnessEntry[]>([]);
  const [adapters, setAdapters] = useState<HarnessAdapterSummary[]>([]);
  const [issues, setIssues] = useState<Array<{ file: string; message: string }>>([]);
  const [discovered, setDiscovered] = useState<DiscoveredHarnessItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nativeAssets, setNativeAssets] = useState<HarnessNativeAssetsResult | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeBusy, setNativeBusy] = useState(false);
  const notice: { tone: NoticeTone; title?: string; text: string } | null = null;
  const setNotice = useCallback(
    (next: { tone: NoticeTone; title?: string; text: string } | null) => {
      if (!next) return;
      toast.push({ tone: next.tone, title: next.title, text: next.text });
    },
    [toast],
  );

  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rightMode, setRightMode] = useState<HarnessRightMode>("detail");
  const [scanFocusTargetId, setScanFocusTargetId] = useState<string | null>(null);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [requestedSubTab, setRequestedSubTab] = useState<{ seq: number; tab: HarnessDetailSubTab } | null>(null);
  const subTabSeqRef = useRef(0);
  const lastFocusSeqRef = useRef<number | null>(null);
  const pendingFocusRef = useRef<{ harnessId?: string; subTab?: HarnessDetailSubTab } | null>(null);
  const [createLabelDraft, setCreateLabelDraft] = useState("");
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE, sort: "approval" }));
  const [confirmRemove, setConfirmRemove] = useState<HarnessEntry | null>(null);
  const [paneDirty, setPaneDirty] = useState(false);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);
  const [pendingReturnPageId, setPendingReturnPageId] = useState<ShellBookmarkPageId | null>(null);
  const pendingReturnPageRef = useRef<ShellBookmarkPageId | null>(null);
  pendingReturnPageRef.current = pendingReturnPageId;

  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(view);
  const loadSeqRef = useRef(0);
  const quotaOverlayRef = useRef(createQuotaOverlayTracker());
  const discoverSeqRef = useRef(0);
  const nativeSeqRef = useRef(0);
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
  const dirtyRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadList = useCallback(async () => {
    if (!bridge) return;
    const seq = ++loadSeqRef.current;
    const quotaSinceSeq = quotaOverlayRef.current.seq;
    setLoading(true);
    try {
      const res = await bridge.invoke<HarnessListResponse>("harnesses.list", {});
      if (seq !== loadSeqRef.current) return;
      const list = (res.harnesses ?? []).map((item) => ({
        ...item,
        quota: resolveFreshQuota(
          quotaOverlayRef.current,
          quotaSinceSeq,
          "harness",
          item.id,
          item.quota ?? null,
        ),
      }));
      setHarnesses(list);
      setAdapters(res.adapters ?? []);
      setIssues((res.issues ?? []).filter((item) => !item.kind || item.kind === "harness"));
      const pending = pendingFocusRef.current;
      if (pending) {
        pendingFocusRef.current = null;
        if (pending.harnessId && list.some((item) => item.id === pending.harnessId)) {
          setSelectedId(pending.harnessId);
          setRightMode("detail");
        } else {
          setSelectedId((prev) => (prev && list.some((item) => item.id === prev) ? prev : (list[0]?.id ?? null)));
        }
        if (pending.subTab) {
          setRequestedSubTab({ seq: ++subTabSeqRef.current, tab: pending.subTab });
        }
      } else {
        setSelectedId((prev) => (prev && list.some((item) => item.id === prev) ? prev : (list[0]?.id ?? null)));
      }
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      dirtyRef.current = true;
      setNotice({ tone: "error", text: formatVortexError(error) });
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setLoadedOnce(true);
      }
    }
  }, [bridge]);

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

  useEffect(() => {
    if (!active) return;
    if (!hasTriggeredLoadRef.current || dirtyRef.current) {
      hasTriggeredLoadRef.current = true;
      dirtyRef.current = false;
      void loadList();
    }
  }, [active, loadList]);

  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey === lastRefreshKeyRef.current) return;
    lastRefreshKeyRef.current = refreshKey;
    if (!activeRef.current) {
      dirtyRef.current = true;
      return;
    }
    dirtyRef.current = false;
    void loadList();
  }, [refreshKey, loadList]);

  useEffect(() => () => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const scheduleListRefresh = useCallback(() => {
    if (!activeRef.current) {
      dirtyRef.current = true;
      return;
    }
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      if (!activeRef.current) {
        dirtyRef.current = true;
        return;
      }
      dirtyRef.current = false;
      void loadList();
    }, 120);
  }, [loadList]);

  useUiEvent<{ kind?: string }>("opendata.changed", (payload) => {
    const kind = payload?.kind;
    if (kind && kind !== "harness" && kind !== "identity" && kind !== "skill" && kind !== "mcp") return;
    scheduleListRefresh();
  });
  useUiEvent("throne.plugin.updated", scheduleListRefresh);
  useUiEvent("throne.reconnected", scheduleListRefresh);
  useUiEvent<QuotaChangedEvent>(CORE_QUOTA_CHANGED_EVENT, (event) => {
    if (!event || event.scope !== "harness" || !event.scopeId) return;
    const nextQuota = event.snapshot ?? null;
    recordQuotaOverlay(quotaOverlayRef.current, "harness", event.scopeId, nextQuota);
    setHarnesses((prev) =>
      prev.some((item) => item.id === event.scopeId)
        ? prev.map((item) => (item.id === event.scopeId ? { ...item, quota: nextQuota } : item))
        : prev,
    );
  });

  const revealDetailPane = () => {
    if (tier === "mobile") setMobileView("detail");
    else if (mode === "list") setMode("split");
  };

  const guardNavigation = useCallback(
    (action: () => void) => {
      if (paneDirty) {
        setPendingNav(() => action);
        return;
      }
      action();
    },
    [paneDirty],
  );

  const applyFocusTarget = useCallback(
    (harnessId?: string, subTab?: HarnessDetailSubTab) => {
      if (harnessId) {
        if (harnesses.some((item) => item.id === harnessId)) {
          setSelectedId(harnessId);
          setRightMode("detail");
          if (tier === "mobile") setMobileView("detail");
          else if (mode === "list") setMode("split");
        } else {
          pendingFocusRef.current = { harnessId, subTab };
        }
      }
      if (subTab && !pendingFocusRef.current) {
        setRequestedSubTab({ seq: ++subTabSeqRef.current, tab: subTab });
      }
    },
    [harnesses, tier, mode],
  );

  const navigateToFocusTarget = useCallback(
    (harnessId?: string, subTab?: HarnessDetailSubTab) => {
      const switchingHarness = Boolean(
        harnessId && (rightMode !== "detail" || harnessId !== selectedId),
      );
      if (switchingHarness) {
        guardNavigation(() => applyFocusTarget(harnessId, subTab));
      } else {
        applyFocusTarget(harnessId, subTab);
      }
    },
    [applyFocusTarget, guardNavigation, rightMode, selectedId],
  );

  const returnToDraft = useCallback(
    (selectedHarnessId?: string) => {
      const target = pendingReturnPageRef.current;
      if (!target) return;
      pendingReturnPageRef.current = null;
      setPendingReturnPageId(null);
      if (onReturnDraft) {
        onReturnDraft(target, selectedHarnessId);
        return;
      }
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: target,
          ...(selectedHarnessId ? { action: "scan-complete", selectedHarnessId } : {}),
        })
        .catch(() => undefined);
    },
    [bridge, onReturnDraft],
  );

  const handleOpenScan = useCallback((focusTargetId?: string) => {
    setScanFocusTargetId(focusTargetId ?? null);
    if (rightMode === "scan") {
      if (tier === "mobile") setMobileView("detail");
      else if (mode === "list") setMode("split");
      void runDiscover();
      return;
    }
    guardNavigation(() => {
      setCreateLabelDraft("");
      setRightMode("scan");
      if (tier === "mobile") setMobileView("detail");
      else if (mode === "list") setMode("split");
      void runDiscover();
    });
  }, [guardNavigation, mode, rightMode, runDiscover, tier]);

  useEffect(() => {
    if (!focusRequest || focusRequest.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusRequest.seq;
    setMatrixOpen(false);
    if (focusRequest.scan) {
      setPendingReturnPageId(focusRequest.returnPageId ?? null);
      handleOpenScan();
      return;
    }
    if (focusRequest.returnPageId) {
      setPendingReturnPageId(focusRequest.returnPageId);
    }
    navigateToFocusTarget(focusRequest.harnessId, focusRequest.subTab);
  }, [focusRequest, handleOpenScan, navigateToFocusTarget]);

  useUiEvent<Record<string, unknown>>("shell.navigate", (payload) => {
    if (!payload || payload.pageId !== "harness") return;
    const itemId = typeof payload.itemId === "string" && payload.itemId.trim() ? payload.itemId.trim() : undefined;
    const tab = payload.tab === "accounts" ? "accounts" : payload.tab === "overview" ? "overview" : undefined;
    if (itemId || tab) navigateToFocusTarget(itemId, tab);
  });

  const handleOpenCreate = () => {
    if (rightMode === "create") {
      revealDetailPane();
      return;
    }
    guardNavigation(() => {
      setCreateLabelDraft("");
      setRightMode("create");
      revealDetailPane();
    });
  };

  const handleApprove = async (entry: HarnessEntry) => {
    if (!bridge || busyId) return;
    setBusyId(`approve:${entry.id}`);
    setNotice(null);
    try {
      let digest = entry.digest;
      if (!digest) {
        const preview = await bridge.invoke<HarnessPreviewResponse>("harness.preview", { harnessId: entry.id });
        digest = preview.digest;
      }
      const confirmed = await bridge.invoke<boolean>("harness.confirm", { harnessId: entry.id, digest });
      await loadList();
      onChanged?.();
      setNotice({
        tone: "ok",
        title: tr("shared.harness.approvedTitle", "已信任 {name}", { name: entry.name }),
        text: tr("shared.harness.approvedText", "该本机 AI 引擎执行入口已就地信任生效，可直接用于会话与身份。"),
      });
      if (confirmed && pendingReturnPageRef.current) {
        returnToDraft(entry.id);
      }
    } catch (error) {
      await loadList();
      setNotice({
        tone: "error",
        title: tr("shared.harness.approveFailedTitle", "信任 {name} 失败", { name: entry.name }),
        text: formatVortexError(error),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (entry: HarnessEntry) => {
    if (!bridge || busyId) return;
    setBusyId(`remove:${entry.id}`);
    setNotice(null);
    try {
      const res = await bridge.invoke<{ affectedIdentities?: Array<{ id: string; name: string }> }>(
        "harnesses.remove",
        { id: entry.id },
      );
      setConfirmRemove(null);
      await loadList();
      onChanged?.();
      const affected = res.affectedIdentities?.length ?? 0;
      setNotice({
        tone: affected > 0 ? "warn" : "ok",
        text: affected > 0
          ? tr("shared.harness.removedAffected", "已移除「{name}」（{count} 个自定义身份曾引用它，请改绑其他 Harness）。", { name: entry.name, count: affected })
          : tr("shared.harness.removedOk", "已移除 Harness「{name}」。", { name: entry.name }),
      });
    } catch (error) {
      setNotice({ tone: "error", text: formatVortexError(error) });
    } finally {
      setBusyId(null);
    }
  };

  const handleSaved = async (saved: HarnessEntry, isEdit: boolean) => {
    setPaneDirty(false);
    await loadList();
    setSelectedId(saved.id);
    setRightMode("detail");
    setCreateLabelDraft("");
    if (!isEdit) setJustCreatedId(saved.id);
    void loadNativeAssets(saved.id);
    onChanged?.();
    const trustedNow = saved.available && saved.granted;
    setNotice({
      tone: "ok",
      text: formatHarnessSavedNotice(saved, isEdit),
    });
    if (trustedNow && pendingReturnPageRef.current) {
      returnToDraft(saved.id);
    }
  };

  const filterFields = useMemo<FilterField[]>(() => {
    const statusCounts = new Map<string, number>();
    const adapterCounts = new Map<string, number>();
    for (const item of harnesses) {
      const key = resolveStatusKey(item);
      statusCounts.set(key, (statusCounts.get(key) ?? 0) + 1);
      adapterCounts.set(item.targetId, (adapterCounts.get(item.targetId) ?? 0) + 1);
    }
    const statusOptions = [
      { value: "granted", label: tr("shared.harness.statusTrusted", "已信任"), count: statusCounts.get("granted") ?? 0 },
      { value: "pending", label: tr("shared.harness.statusPending", "待确认"), count: statusCounts.get("pending") ?? 0 },
      { value: "changed", label: tr("shared.harness.statusChangedShort", "需重新确认"), count: statusCounts.get("changed") ?? 0 },
      { value: "unavailable", label: tr("shared.harness.statusUnavailable", "不可用"), count: statusCounts.get("unavailable") ?? 0 },
    ].filter((opt) => opt.count > 0);
    const adapterOptions = Array.from(adapterCounts.entries()).map(([targetId, count]) => ({
      value: targetId,
      label: adapters.find((a) => a.targetId === targetId)?.displayName ?? targetId,
      count,
    }));
    const fields: FilterField[] = [];
    if (statusOptions.length > 0) {
      fields.push({ id: "status", label: tr("shared.harness.filterTrust", "信任状态"), quick: true, options: statusOptions });
    }
    if (adapterOptions.length > 0) {
      fields.push({ id: "adapter", label: tr("shared.harness.filterAdapter", "引擎"), options: adapterOptions });
    }
    return fields;
  }, [harnesses, adapters, locale]);

  const sortOptions = useMemo<FilterSortOption[]>(
    () => [
      { value: "approval", label: tr("shared.harness.sortApproval", "待确认优先") },
      { value: "name", label: tr("shared.harness.sortName", "名称 A–Z") },
      { value: "usage", label: tr("shared.harness.sortUsage", "引用身份数") },
    ],
    [locale],
  );

  const visibleHarnesses = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const statuses = filter.values.status ?? [];
    const targetIds = filter.values.adapter ?? [];
    const list = harnesses.filter((item) => {
      if (statuses.length > 0 && !statuses.includes(resolveStatusKey(item))) return false;
      if (targetIds.length > 0 && !targetIds.includes(item.targetId)) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.targetId.toLowerCase().includes(q) ||
        item.entryPath.toLowerCase().includes(q)
      );
    });
    const sort = filter.sort ?? "approval";
    return [...list].sort((a, b) => {
      if (sort === "usage") return b.usedBy.length - a.usedBy.length || a.name.localeCompare(b.name);
      if (sort === "name") return a.name.localeCompare(b.name);
      return APPROVAL_RANK[resolveStatusKey(a)] - APPROVAL_RANK[resolveStatusKey(b)] || a.name.localeCompare(b.name);
    });
  }, [harnesses, filter]);

  const selected = useMemo(
    () => visibleHarnesses.find((item) => item.id === selectedId) ?? visibleHarnesses[0] ?? null,
    [visibleHarnesses, selectedId],
  );

  const selectedHarnessId = rightMode === "detail" ? (selected?.id ?? null) : null;
  useEffect(() => {
    if (!active) return;
    void loadNativeAssets(selectedHarnessId);
  }, [active, selectedHarnessId, loadNativeAssets]);

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge) return [];
    const list: AutoQuotaRefreshTarget[] = [];
    for (const h of harnesses) {
      if (!h.available || isSnapshotAutoRefreshSkippable(h.quota)) continue;
      const tier = resolveHarnessAutoRefreshTier(adapters.find((a) => a.targetId === h.targetId));
      if (!tier) continue;
      list.push({
        key: `harness:${h.id}`,
        tier,
        checkedAt: h.quota?.checkedAt ?? null,
        resetsAt: resolveAutoRefreshResetsAt(h.quota),
        refresh: async () => {
          const quotaSinceSeq = quotaOverlayRef.current.seq;
          const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
            scope: "harness",
            scopeId: h.id,
            auto: true,
          });
          if (!mountedRef.current || !res?.snapshot) return res?.snapshot?.checkedAt ?? null;
          const nextQuota = resolveFreshQuota(
            quotaOverlayRef.current,
            quotaSinceSeq,
            "harness",
            h.id,
            res.snapshot,
          );
          if (nextQuota && recordQuotaOverlay(quotaOverlayRef.current, "harness", h.id, nextQuota)) {
            setHarnesses((prev) => {
              const cur = prev.find((item) => item.id === h.id);
              if (
                !cur ||
                (cur.quota?.checkedAt === nextQuota.checkedAt &&
                  cur.quota?.state === nextQuota.state &&
                  !hasSubscriptionMetadataChanged(cur.quota, nextQuota))
              ) {
                return prev;
              }
              return prev.map((item) => (item.id === h.id ? { ...item, quota: nextQuota } : item));
            });
          }
          return nextQuota?.checkedAt ?? res.snapshot.checkedAt ?? null;
        },
      });
    }
    return list;
  }, [adapters, bridge, harnesses]);

  const autoQuota = useAutoQuotaRefresh({
    active,
    targets: autoQuotaTargets,
  });

  const handleRefreshNativeQuota = async (entry: HarnessEntry): Promise<QuotaRefreshResult> => {
    if (!bridge || busyId) return "unchanged";
    const prevCheckedAt = entry.quota?.checkedAt ?? null;
    setBusyId(`quota:${entry.id}`);
    const quotaSinceSeq = quotaOverlayRef.current.seq;
    try {
      const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
        scope: "harness",
        scopeId: entry.id,
      });
      const rawSnap = res?.snapshot ?? null;
      const nextQuota = rawSnap
        ? resolveFreshQuota(
            quotaOverlayRef.current,
            quotaSinceSeq,
            "harness",
            entry.id,
            rawSnap,
          )
        : null;
      if (nextQuota && recordQuotaOverlay(quotaOverlayRef.current, "harness", entry.id, nextQuota)) {
        setHarnesses((prev) =>
          prev.map((item) => (item.id === entry.id ? { ...item, quota: nextQuota } : item)),
        );
      }
      const outcome = classifyManualQuotaRefreshResult(rawSnap, prevCheckedAt);
      if (outcome === "refreshed") {
        autoQuota.markRefreshed(`harness:${entry.id}`);
        return "refreshed";
      }
      setNotice(formatQuotaRefreshFallback(Boolean(entry.quota) || Boolean(rawSnap?.stale), "harness"));
      return outcome;
    } catch (error) {
      setNotice({ tone: "error", text: formatVortexError(error) });
      return "error";
    } finally {
      setBusyId(null);
    }
  };

  const handleSyncNativeAssets = async (entry: HarnessEntry) => {
    if (!bridge || nativeBusy) return;
    setNativeBusy(true);
    setNotice(null);
    try {
      const res = await bridge.invoke<HarnessNativeAssetsResult>("harnesses.syncNativeAssets", { id: entry.id });
      if (res) setNativeAssets(res);
      await loadList();
      onChanged?.();
      const linkedSkills = res?.skills.filter((item) => item.linked).length ?? 0;
      const linkedMcps = res?.mcps.filter((item) => item.linked).length ?? 0;
      setNotice({
        tone: "ok",
        text: tr("shared.harness.syncDone", "已完成原生资产对账：软链 {skills} 个 Skill、映射 {mcps} 个 MCP、识别 {plugins} 个原生私有插件。", {
          skills: linkedSkills,
          mcps: linkedMcps,
          plugins: res?.plugins.length ?? 0,
        }),
      });
    } catch (error) {
      setNotice({ tone: "error", text: formatVortexError(error) });
    } finally {
      setNativeBusy(false);
    }
  };

  const openCard = (item: HarnessEntry) => {
    if (rightMode === "detail" && selected?.id === item.id) {
      revealDetailPane();
      return;
    }
    guardNavigation(() => {
      setSelectedId(item.id);
      setRightMode("detail");
      setCreateLabelDraft("");
      revealDetailPane();
    });
  };

  const toCard = (entry: HarnessEntry): WorkbenchCardProps => {
    const st = statusMeta(entry);
    const adapterName = formatTargetDisplayLabel(
      entry.targetId,
      adapters.find((a) => a.targetId === entry.targetId)?.displayName,
    );
    const linkedCount = entry.nativeSummary ? entry.nativeSummary.skills + entry.nativeSummary.mcps : 0;
    const subExpiry = resolveSubscriptionExpiry(entry.quota);
    return {
      leading: <AvatarBadge name={entry.name} size="s" tone={st.tone === "ok" ? "gold" : "seal"} />,
      title: entry.name,
      meta: `${adapterName} · ${tr("shared.harness.usedByCount", "{count} 个身份引用", { count: entry.usedBy.length })}`,
      status: { tone: st.tone, label: st.label },
      summary:
        entry.error || entry.errorCode
          ? formatHarnessUnavailableError(entry.error, entry.errorCode)
          : entry.entryPath,
      tags: [
        entry.usedBy.length ? tr("shared.harness.inUse", "已引用") : tr("shared.harness.unused", "未引用"),
        ...(subExpiry ? [formatSubscriptionExpiryLabel(subExpiry, { variant: "compact" })] : []),
        ...(entry.shareNativeAssets === false
          ? [tr("shared.harness.nativeSharingOff", "未共享原生资产")]
          : linkedCount > 0
            ? [tr("shared.harness.nativeLinkedCount", "原生共享 {count}", { count: linkedCount })]
            : []),
      ],
      metrics: [
        { label: tr("shared.harness.metricIdentities", "引用身份"), value: entry.usedBy.length },
        { label: tr("shared.harness.metricTrust", "状态"), value: st.label },
      ],
    };
  };

  const hasHarnesses = harnesses.length > 0;
  const actionButtons = (
    <>
      <Button
        size="small"
        variant="primary"
        data-action="harness-scan"
        disabled={Boolean(busyId)}
        onClick={() => handleOpenScan()}
      >
        {tr("shared.harness.scan", "扫描本机")}
      </Button>
      <Button size="small" data-action="harness-register" disabled={Boolean(busyId)} onClick={handleOpenCreate}>
        {tr("shared.harness.register", "手动登记")}
      </Button>
      {onOpenMarket && (
        <Button size="small" data-action="open-harness-market" disabled={Boolean(busyId)} onClick={onOpenMarket}>
          {tr("shared.market.installFromMarket", "从市场安装")}
        </Button>
      )}
      <Button
        size="small"
        variant="quiet"
        data-action="open-capability-matrix"
        disabled={Boolean(busyId)}
        onClick={() =>
          guardNavigation(() => {
            if (rightMode === "create") {
              setRightMode("detail");
              setCreateLabelDraft("");
            }
            setMatrixOpen(true);
          })
        }
      >
        {tr("shared.matrix.openBtn", "能力一览")}
      </Button>
      <Button
        size="small"
        variant="quiet"
        iconOnly
        aria-label={tr("shared.action.refresh", "刷新")}
        title={tr("shared.action.refresh", "刷新")}
        disabled={loading}
        onClick={() => void loadList()}
      >
        {REFRESH_ICON}
      </Button>
    </>
  );

  const selectedStatus = selected ? statusMeta(selected) : null;
  const initialLoading = Boolean(bridge) && (loading || !loadedOnce) && harnesses.length === 0;
  const detailSwapKey =
    rightMode === "scan"
      ? "harness:scan"
      : rightMode === "create"
        ? "harness:create"
        : `harness:${selected?.id ?? "empty"}`;

  return (
    <div className={`sp-harness-panel${className ? ` ${className}` : ""}`}>
      {pendingReturnPageId && (
        <div className="sp-harness-return-banner" role="status">
          <span className="sp-harness-return-text">
            {tr(
              "shared.harness.scanReturnBanner",
              "完成登记并信任后，会自动回到原来的草稿，并帮你选中这个工具。",
            )}
          </span>
          <Button size="small" variant="quiet" onClick={() => returnToDraft()}>
            {tr("shared.harness.scanReturnBackBtn", "暂不登记，返回原草稿")}
          </Button>
        </div>
      )}
      {matrixOpen ? (
        <HarnessCapabilityMatrix
          adapters={adapters}
          harnesses={harnesses}
          loading={loading}
          onClose={() => setMatrixOpen(false)}
          onSelectHarness={(id) => {
            setMatrixOpen(false);
            setSelectedId(id);
            setRightMode("detail");
            revealDetailPane();
          }}
          onScanHarness={(targetId) => {
            setMatrixOpen(false);
            handleOpenScan(targetId);
          }}
        />
      ) : (
        <ListDetailLayout
        listTitle={tr("shared.harness.listTitle", "已登记")}
        listCount={loadedOnce ? visibleHarnesses.length : undefined}
        listActions={actionButtons}
        persistKey="weaver.harness"
        detailSwapKey={detailSwapKey}
        detailLoading={initialLoading && rightMode === "detail" && !selected}
        detailLoadingLabel={tr("shared.harness.loadingDetail", "正在载入 AI 引擎详情…")}
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
        listToolbar={
          <>
            <FilterBar
              state={filter}
              onChange={setFilter}
              fields={filterFields}
              sorts={sortOptions}
              resultCount={visibleHarnesses.length}
              searchPlaceholder={tr("shared.harness.searchPlaceholder", "搜索名称或路径")}
              density={density}
              onDensityChange={setDensity}
            />
          </>
        }
        list={
          <WorkbenchList
            items={visibleHarnesses}
            getKey={(item) => item.id}
            card={toCard}
            selectedKey={rightMode === "detail" ? (selected?.id ?? null) : null}
            justCreatedKey={justCreatedId}
            onOpen={openCard}
            density={density}
            loading={initialLoading}
            loadingLabel={tr("shared.harness.loadingList", "正在载入本机 AI 引擎…")}
            ariaLabel={tr("shared.harness.listAria", "已登记 AI 引擎列表")}
            draft={
              rightMode === "create" ? (
                <PaperDraftCard
                  leading={<AvatarBadge name={createLabelDraft.trim() || "H"} size="s" tone="gold" />}
                  title={createLabelDraft.trim() || tr("shared.harness.draftTitle", "新 AI 引擎安装")}
                  meta={tr("shared.harness.draftMeta", "草稿 · 请在右侧完成登记")}
                  onClick={() => revealDetailPane()}
                />
              ) : undefined
            }
            empty={
              <EmptyState
                center
                title={
                  harnesses.length
                    ? tr("shared.harness.emptyFilteredTitle", "没有匹配的 AI 引擎")
                    : tr("shared.harness.emptyTitle", "尚未登记 AI 引擎")
                }
                text={
                  harnesses.length
                    ? tr("shared.harness.emptyFilteredText", "可调整筛选条件或清空搜索词。")
                    : tr("shared.harness.emptyText", "扫描本机已安装的 CLI / 桌面端 AI 工具，或手动指定可执行入口。")
                }
                actions={
                  !harnesses.length ? (
                    <>
                      {tier === "mobile" && (
                        <Button size="small" variant="primary" onClick={() => handleOpenScan()}>
                          {tr("shared.harness.scanLocal", "扫描本机安装")}
                        </Button>
                      )}
                      {onOpenMarket && (
                        <Button size="small" data-action="open-harness-market" onClick={onOpenMarket}>
                          {tr("shared.market.installFromMarket", "从市场安装")}
                        </Button>
                      )}
                    </>
                  ) : undefined
                }
              />
            }
          />
        }
        detail={
          rightMode === "scan" ? (
            <HarnessScanPane
              harnesses={harnesses}
              adapters={adapters}
              discovered={discovered}
              discovering={discovering}
              focusTargetId={scanFocusTargetId}
              isMobile={tier === "mobile"}
              onClose={() => {
                setScanFocusTargetId(null);
                setRightMode("detail");
                if (tier === "mobile") setMobileView("list");
              }}
              onRescan={runDiscover}
              onSaved={handleSaved}
            />
          ) : rightMode === "create" ? (
            <HarnessCreatePane
              adapters={adapters}
              discovered={discovered}
              existingIds={harnesses.map((h) => h.id)}
              isMobile={tier === "mobile"}
              labelDraft={createLabelDraft}
              onLabelDraftChange={setCreateLabelDraft}
              onDirtyChange={setPaneDirty}
              onCancel={() =>
                guardNavigation(() => {
                  setRightMode("detail");
                  setCreateLabelDraft("");
                  if (tier === "mobile") setMobileView("list");
                })
              }
              onSaved={handleSaved}
            />
          ) : (
            <HarnessDetailPane
              active={active}
              hasHarnesses={hasHarnesses}
              selected={selected}
              selectedStatus={selectedStatus}
              adapters={adapters}
              issues={issues}
              notice={notice}
              busyId={busyId}
              nativeAssets={nativeAssets && selected && nativeAssets.id === selected.id ? nativeAssets : null}
              nativeLoading={nativeLoading}
              nativeBusy={nativeBusy}
              isMobile={tier === "mobile"}
              actionButtons={null}
              requestedSubTab={requestedSubTab}
              onBack={() => setMobileView("list")}
              onApprove={(entry) => void handleApprove(entry)}
              onSaved={handleSaved}
              onDirtyChange={setPaneDirty}
              onRequestRemove={setConfirmRemove}
              onSyncNative={(entry) => void handleSyncNativeAssets(entry)}
              onRefreshQuota={(entry) => handleRefreshNativeQuota(entry)}
              onRescan={() => {
                void loadList();
                void runDiscover();
              }}
              rescanning={discovering}
              onAccountsChanged={onChanged}
            />
          )
        }
      />
      )}

      <ConfirmDialog
        open={Boolean(pendingNav)}
        danger
        title={tr("shared.harness.discardTitle", "放弃未保存的修改？")}
        text={tr(
          "shared.harness.discardText",
          "当前表单仍有未保存的修改，切换后这些改动将会丢失。",
        )}
        confirmLabel={tr("shared.harness.discardConfirm", "放弃修改")}
        onConfirm={() => {
          const run = pendingNav;
          setPendingNav(null);
          if (rightMode === "create") setCreateLabelDraft("");
          setPaneDirty(false);
          run?.();
        }}
        onCancel={() => setPendingNav(null)}
      />

      <ConfirmDialog
        open={Boolean(confirmRemove)}
        danger
        title={tr("shared.harness.confirmRemoveTitle", "确认移除 AI 引擎「{name}」？", { name: confirmRemove?.name ?? "" })}
        text={
          confirmRemove?.usedBy.length
            ? tr(
                "shared.harness.confirmRemoveUsed",
                "移除后，它的信任记录会一起清除；有 {count} 个自定义身份（{names}）在用它，需要到「身份」里改用别的工具。",
                {
                  count: confirmRemove.usedBy.length,
                  names: confirmRemove.usedBy.map((u) => u.name).join("、"),
                },
              )
            : tr(
                "shared.harness.confirmRemoveUnused",
                "移除后会清除这个 AI 工具的登记、信任记录，以及 Hikoo 建立的只读关联和 MCP 映射；已安装的程序和原文件夹都不会动。",
              )
        }
        confirmLabel={tr("shared.harness.confirmRemoveBtn", "确认移除")}
        busy={Boolean(confirmRemove && busyId === `remove:${confirmRemove.id}`)}
        onConfirm={() => {
          if (confirmRemove) void handleRemove(confirmRemove);
        }}
        onCancel={() => setConfirmRemove(null)}
      />
    </div>
  );
}
