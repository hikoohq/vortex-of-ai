import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  normalizeQuotaBuckets,
  type AdapterCapabilitySummary,
  type HarnessAccountSummary,
  type HarnessSupplyPoolDocument,
  type SupplyPoolResolveResult,
  type SupplyPoolsGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { AvatarBadge } from "../avatar-badge.js";
import { buildOriginFilterField } from "../asset-origin.js";
import { useUiBridge, useUiEvent, useUiLocale } from "../bridge.js";
import { formatTargetDisplayLabel } from "../readable-label.js";
import { Button, EmptyState, StatusBadge } from "../controls.js";
import { FilterBar, type FilterField } from "../filter-bar.js";
import type { HarnessAdapterSummary, HarnessEntry } from "../harness-manager.js";
import { QuotaRefreshButton } from "../quota-display.js";
import { QuotaInlineBadge, SubscriptionExpiryBadge } from "../quota-components/index.js";
import type { FilterState } from "../workbench-model.js";
import {
  buildAccountPoolView,
  quotaToDisplaySnapshot,
  resolveHarnessQuotaForIdentity,
  useAccountPoolExpiryClock,
} from "./account-pool-view.js";
import { IdentityTreeRow, type IdentityTreeRowProps } from "./IdentityTreeRow.js";
import {
  describeSupplyEntry,
  extractUniqueLockedWhitelistModel,
  formatResolvedBindingSourceLabel,
  resolveEffectiveIdentitySupplyEntries,
  resolveSelectedCandidateFromDecision,
  resolveSupplyEntryQuotaSnapshot,
  resolveUniqueLockedModel,
} from "./supply-pool-model.js";
import {
  buildIdentityInheritanceTree,
  getIdentitySupplyMode,
  readIdentityAccountId,
  readIdentityAccountPool,
  resolveEffectiveHarnessCapabilities,
  type EffectiveHarnessCapabilities,
  type IdentityGatewaySummary,
  type IdentityLaunchRequest,
  type IdentityWorkbenchItem,
} from "./model.js";
import type { WorkbenchSelection } from "./use-identity-workbench.js";

function harnessTone(
  entry: HarnessEntry,
  harnessesLoaded = true,
  harnessesLoadError: string | null = null,
): { tone: "ok" | "waiting" | "error"; label: string } {
  if (!harnessesLoaded) {
    return harnessesLoadError
      ? { tone: "error", label: tr("shared.harness.statusVerifyFailed", "核验失败") }
      : { tone: "waiting", label: tr("shared.harness.statusVerifying", "核验中…") };
  }
  if (!entry.available) {
    return { tone: "error", label: tr("shared.harness.statusUnavailable", "不可用") };
  }
  const state = entry.approvalState ?? (entry.granted ? "granted" : "pending");
  if (state === "granted") {
    return { tone: "ok", label: tr("shared.harness.statusTrusted", "已信任") };
  }
  if (state === "changed") {
    return { tone: "waiting", label: tr("shared.harness.statusChanged", "有变化，需重新确认") };
  }
  return { tone: "waiting", label: tr("shared.harness.statusPending", "待确认") };
}

export interface IdentityTreeSidebarProps {
  harnesses: readonly HarnessEntry[];
  identities: readonly IdentityWorkbenchItem[];
  accounts?: readonly HarnessAccountSummary[];
  accountsById: ReadonlyMap<string, HarnessAccountSummary>;
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  adaptersByTarget?: ReadonlyMap<string, Pick<HarnessAdapterSummary, "capabilities" | "displayName">>;
  adapterCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  harnessCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  harnessQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  refreshingAllQuotas?: boolean;
  /** Whether any real batch-refreshable quota scopes exist (accounts, harnesses, or gateways). */
  canRefreshAllQuotas?: boolean;
  /** False while async `harnessAccounts.list` is still in flight on initial load. */
  accountsLoaded?: boolean;
  /** False while async `quota.list` is still in flight on initial load. */
  quotasLoaded?: boolean;
  /** False while async `harnesses.list` is still in flight on initial load. */
  harnessesLoaded?: boolean;
  harnessesLoadError?: string | null;
  allTags: readonly string[];
  selection: WorkbenchSelection;
  focusSeq?: number;
  blockedQuickLaunchId?: string | null;
  loading: boolean;
  /** False until the first catalog load settles; gates initial empty states. Defaults to true for standalone callers. */
  loadedOnce?: boolean;
  /** True when the adjacent detail pane already renders the primary empty-state CTAs (prevents duplicate buttons). */
  hasEmptyDetailActions?: boolean;
  filter: FilterState;
  onFilterChange: (next: FilterState) => void;
  onSelectBase: (harnessId: string) => void;
  onSelectDerived: (identityId: string) => void;
  onCreateDerived: (parentHarnessId?: string) => void;
  onScanHarness: () => void;
  onRegisterHarness: () => void;
  onOpenMatrix?: () => void;
  onOpenMarket?: () => void;
  onRefresh: () => void;
  onRefreshAllQuotas?: () => void | Promise<unknown>;
  onQuickLaunch: (request: IdentityLaunchRequest) => void;
}

export const IdentityTreeSidebar = memo(function IdentityTreeSidebar({
  harnesses,
  identities,
  accounts,
  accountsById,
  gatewaysById,
  adaptersByTarget,
  adapterCapabilities,
  harnessCapabilities,
  harnessQuotasById,
  gatewayQuotasById,
  refreshingAllQuotas = false,
  canRefreshAllQuotas,
  accountsLoaded = true,
  quotasLoaded = true,
  harnessesLoaded = true,
  harnessesLoadError = null,
  allTags,
  selection,
  focusSeq,
  blockedQuickLaunchId,
  loading,
  loadedOnce = true,
  hasEmptyDetailActions = false,
  filter,
  onFilterChange,
  onSelectBase,
  onSelectDerived,
  onCreateDerived,
  onScanHarness,
  onRegisterHarness,
  onOpenMatrix,
  onOpenMarket,
  onRefresh,
  onRefreshAllQuotas,
  onQuickLaunch,
}: IdentityTreeSidebarProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [supplyPoolsByTarget, setSupplyPoolsByTarget] = useState<ReadonlyMap<string, HarnessSupplyPoolDocument>>(
    () => new Map(),
  );
  const [supplyResolvesById, setSupplyResolvesById] = useState<ReadonlyMap<string, SupplyPoolResolveResult>>(
    () => new Map(),
  );
  const [supplyRefreshTick, setSupplyRefreshTick] = useState(0);
  const treeScrollRef = useRef<HTMLDivElement | null>(null);

  const derivedItems = useMemo(() => identities.filter((item) => !item.default), [identities]);

  useUiEvent<{ kind?: string }>("opendata.changed", (payload) => {
    if (payload?.kind === "supply-pools" || payload?.kind === "identity" || payload?.kind === "gateway") {
      setSupplyRefreshTick((n) => n + 1);
    }
  });

  const targetIdsKey = useMemo(
    () => [...new Set(harnesses.map((h) => h.targetId).filter(Boolean))].sort().join("\0"),
    [harnesses],
  );
  const supplyIdentityKeys = useMemo(() => {
    const targetIds = new Set(supplyPoolsByTarget.keys());
    return derivedItems
      .filter((item) => {
        const id = item.ref.identity;
        if (!id) return false;
        if (item.supply) return true;
        const parentHarnessId =
          typeof item.document.harness === "string" && item.document.harness.trim()
            ? item.document.harness.trim()
            : (item.harnessId ?? "");
        const targetId =
          harnesses.find((h) => h.id === parentHarnessId)?.targetId ?? item.targetId ?? "";
        return Boolean(targetId && targetIds.has(targetId));
      })
      .map((item) => `${item.ref.identity}:${JSON.stringify(item.supply ?? null)}`)
      .sort()
      .join("\0");
  }, [derivedItems, harnesses, supplyPoolsByTarget]);

  useEffect(() => {
    if (!bridge || !targetIdsKey) {
      setSupplyPoolsByTarget((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    let alive = true;
    const targets = targetIdsKey.split("\0").filter(Boolean);
    void Promise.all(
      targets.map(async (targetId) => {
        try {
          const res = await bridge.invoke<SupplyPoolsGetResult>("supplyPools.get", { targetId });
          if (res?.pool && Array.isArray(res.pool.entries)) {
            return [targetId, res.pool] as const;
          }
        } catch {
          // Ignore unavailable supply pools.
        }
        return null;
      }),
    ).then((rows) => {
      if (!alive) return;
      const next = new Map<string, HarnessSupplyPoolDocument>();
      for (const row of rows) {
        if (row) next.set(row[0], row[1]);
      }
      setSupplyPoolsByTarget((prev) => {
        if (prev.size === 0 && next.size === 0) return prev;
        return next;
      });
    });
    return () => {
      alive = false;
    };
  }, [bridge, supplyRefreshTick, targetIdsKey]);

  useEffect(() => {
    if (!bridge || !supplyIdentityKeys) {
      setSupplyResolvesById((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    let alive = true;
    const targetIds = new Set(supplyPoolsByTarget.keys());
    const ids = derivedItems
      .filter((item) => {
        const id = item.ref.identity;
        if (!id) return false;
        if (item.supply) return true;
        const parentHarnessId =
          typeof item.document.harness === "string" && item.document.harness.trim()
            ? item.document.harness.trim()
            : (item.harnessId ?? "");
        const targetId =
          harnesses.find((h) => h.id === parentHarnessId)?.targetId ?? item.targetId ?? "";
        return Boolean(targetId && targetIds.has(targetId));
      })
      .map((item) => item.ref.identity!);
    void Promise.all(
      ids.map(async (identityId) => {
        try {
          const res = await bridge.invoke<SupplyPoolResolveResult>("supplyPools.resolve", {
            ref: { identity: identityId },
            callerScope: "human",
            advanceCursor: false,
          });
          if (res && Array.isArray(res.candidates)) {
            return [identityId, res] as const;
          }
        } catch {
          // Ignore unavailable resolve previews.
        }
        return null;
      }),
    ).then((rows) => {
      if (!alive) return;
      const next = new Map<string, SupplyPoolResolveResult>();
      for (const row of rows) {
        if (row) next.set(row[0], row[1]);
      }
      setSupplyResolvesById((prev) => {
        if (prev.size === 0 && next.size === 0) return prev;
        return next;
      });
    });
    return () => {
      alive = false;
    };
  }, [bridge, derivedItems, supplyIdentityKeys, supplyRefreshTick]);
  const allAccounts = useMemo(
    () => (accounts ? accounts : [...accountsById.values()]),
    [accounts, accountsById],
  );
  const poolNowMs = useAccountPoolExpiryClock(allAccounts);
  const poolViewByTarget = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildAccountPoolView>>();
    const seenTargets = new Set<string>();
    for (const acc of allAccounts) {
      if (acc.targetId && !seenTargets.has(acc.targetId)) {
        seenTargets.add(acc.targetId);
        map.set(acc.targetId, buildAccountPoolView(acc.targetId, allAccounts, poolNowMs));
      }
    }
    return map;
  }, [allAccounts, poolNowMs]);
  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessEntry>();
    for (const h of harnesses) map.set(h.id, h);
    return map;
  }, [harnesses]);
  const poolViewByTargetAndBuckets = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildAccountPoolView>>();
    for (const item of derivedItems) {
      const supplyMode = getIdentitySupplyMode(item);
      if (supplyMode !== "account" || !readIdentityAccountPool(item.document, item.accountPool)) continue;
      const buckets = normalizeQuotaBuckets(item.quotaBuckets);
      if (!buckets?.length) continue;
      const parentHarnessId =
        typeof item.document.harness === "string" && item.document.harness.trim()
          ? item.document.harness.trim()
          : (item.harnessId ?? "");
      const targetId = harnessById.get(parentHarnessId)?.targetId ?? item.targetId ?? "";
      if (!targetId) continue;
      const cacheKey = `${targetId}|${buckets.join(",")}`;
      if (!map.has(cacheKey)) {
        map.set(cacheKey, buildAccountPoolView(targetId, allAccounts, poolNowMs, buckets));
      }
    }
    return map;
  }, [allAccounts, derivedItems, harnessById, poolNowMs]);

  const capabilitiesByHarness = useMemo(() => {
    const map = new Map<string, EffectiveHarnessCapabilities | undefined>();
    for (const harness of harnesses) {
      map.set(
        harness.id,
        resolveEffectiveHarnessCapabilities({
          harnessId: harness.id,
          targetId: harness.targetId,
          harness,
          harnessCapabilities,
          adapterCapabilities,
          adaptersByTarget,
        }),
      );
    }
    return map;
  }, [adapterCapabilities, adaptersByTarget, harnessCapabilities, harnesses]);

  const resolvedSupplyByIdentityId = useMemo(() => {
    void locale;
    const map = new Map<string, NonNullable<IdentityTreeRowProps["resolvedSupply"]>>();
    for (const item of derivedItems) {
      const id = item.ref.identity;
      if (!id) continue;
      const parentHarnessId =
        typeof item.document.harness === "string" && item.document.harness.trim()
          ? item.document.harness.trim()
          : (item.harnessId ?? "");
      const harness = harnessById.get(parentHarnessId) ?? null;
      const targetId = harness?.targetId ?? item.targetId ?? "";
      if (!targetId) continue;
      const basePool = supplyPoolsByTarget.get(targetId);
      const isLegacyDirect = Boolean(!item.supply && (item.gateway || item.accountId || item.accountPool));
      if (!item.supply && (!basePool || isLegacyDirect)) continue;

      const resolved = supplyResolvesById.get(id);
      const selectedCand = resolveSelectedCandidateFromDecision(resolved);
      const entry =
        selectedCand?.entry ??
        (basePool ? resolveEffectiveIdentitySupplyEntries(basePool, item.supply)[0] : undefined);
      if (!entry) continue;

      const sourceLabel =
        formatResolvedBindingSourceLabel(selectedCand, { targetId, accountsById, gatewaysById }) ??
        describeSupplyEntry(entry, { targetId, accountsById, gatewaysById }).title;
      const harnessQuota = harness ? (harnessQuotasById?.get(harness.id) ?? harness.quota ?? null) : null;
      const snapshot = resolveSupplyEntryQuotaSnapshot(entry, {
        targetId,
        accountsById,
        harnessQuota,
        gatewayQuotasById,
        candidate: selectedCand,
        nowMs: poolNowMs,
      });
      const sourceKind: "harness" | "account" | "gateway" | "pool" =
        entry.kind === "gateway"
          ? "gateway"
          : selectedCand?.isNative || entry.id === `acct:native-${targetId}`
            ? "harness"
            : "account";
      const lockedModelId =
        (basePool ? resolveUniqueLockedModel(basePool, item.supply).lockedModelId : null) ??
        (entry.kind === "gateway" ? entry.lockedModelId : null) ??
        extractUniqueLockedWhitelistModel(item.supply);
      map.set(id, {
        sourceLabel,
        sourceKind,
        snapshot,
        fullSnapshot: snapshot?.fullSnapshot ?? null,
        lockedModelId,
      });
    }
    return map;
  }, [
    accountsById,
    derivedItems,
    gatewayQuotasById,
    gatewaysById,
    harnessById,
    harnessQuotasById,
    locale,
    poolNowMs,
    supplyPoolsByTarget,
    supplyResolvesById,
  ]);

  // One effective layer per identity: gateway, official account (fixed or pool) or the engine itself, never a fallback.
  const resolveRowSupply = (
    item: IdentityWorkbenchItem,
    harness: HarnessEntry | null,
  ): Pick<IdentityTreeRowProps, "account" | "gateway" | "pool" | "quota" | "resolvedSupply"> => {
    const id = item.ref.identity;
    if (id) {
      const resolvedSupply = resolvedSupplyByIdentityId.get(id);
      if (resolvedSupply) {
        let gwId =
          (typeof item.document.gateway === "string" ? item.document.gateway : item.gateway) ?? "";
        let accId = readIdentityAccountId(item.document) || item.accountId || "";
        const singleWl =
          item.supply?.mode === "locked-whitelist" && item.supply.whitelist?.length === 1
            ? item.supply.whitelist[0]
            : undefined;
        if (!gwId && singleWl?.startsWith("gw:")) {
          const rest = singleWl.slice(3);
          const sep = rest.indexOf(":");
          gwId = sep >= 0 ? rest.slice(0, sep) : rest;
        }
        if (!accId && singleWl?.startsWith("acct:")) {
          accId = singleWl.slice(5);
        }
        return {
          resolvedSupply,
          gateway: gwId ? gatewaysById.get(gwId) : undefined,
          account: accId ? accountsById.get(accId) : undefined,
        };
      }
    }
    const mode = getIdentitySupplyMode(item);
    if (mode === "gateway") {
      let gatewayId = (typeof item.document.gateway === "string" ? item.document.gateway : item.gateway) ?? "";
      if (!gatewayId && item.supply?.mode === "locked-whitelist") {
        const firstGw = item.supply.whitelist?.find((entryId) => entryId.startsWith("gw:"));
        if (firstGw) {
          const rest = firstGw.slice(3);
          const sep = rest.indexOf(":");
          gatewayId = sep >= 0 ? rest.slice(0, sep) : rest;
        }
      }
      const quotaId = gatewayId.trim();
      return {
        gateway: gatewaysById.get(gatewayId),
        quota: quotaId ? (gatewayQuotasById?.get(quotaId) ?? null) : null,
      };
    }
    if (mode === "account") {
      if (!readIdentityAccountPool(item.document, item.accountPool)) {
        return { account: accountsById.get(readIdentityAccountId(item.document) || item.accountId || "") };
      }
      const targetId = harness?.targetId ?? item.targetId ?? "";
      if (!targetId) return {};
      const buckets = normalizeQuotaBuckets(item.quotaBuckets);
      if (!buckets?.length) return { pool: poolViewByTarget.get(targetId) };
      return {
        pool:
          poolViewByTargetAndBuckets.get(`${targetId}|${buckets.join(",")}`) ??
          buildAccountPoolView(targetId, allAccounts, poolNowMs, buckets),
      };
    }
    const model =
      (typeof item.model === "string" && item.model.trim()) ||
      (typeof item.document.model === "string" && item.document.model.trim()) ||
      harness?.defaultModel ||
      undefined;
    return {
      quota: resolveHarnessQuotaForIdentity(
        harnessQuotasById,
        harness?.id ?? item.harnessId,
        model,
        harness?.quota ?? null,
        poolNowMs,
        item.quotaScopeBucket,
      ),
    };
  };

  const resolveEffectiveSupplyMode = useMemo(() => {
    return (item: IdentityWorkbenchItem) => {
      const id = item.ref.identity;
      const resolved = id ? resolvedSupplyByIdentityId.get(id) : undefined;
      if (resolved) {
        if (resolved.sourceKind === "gateway") return "gateway" as const;
        if (resolved.sourceKind === "account" || resolved.sourceKind === "pool") return "account" as const;
        return "native" as const;
      }
      return getIdentitySupplyMode(item);
    };
  }, [resolvedSupplyByIdentityId]);

  const filterFields = useMemo<FilterField[]>(() => {
    void locale;
    let nativeCount = harnesses.length;
    let accountCount = 0;
    let gatewayCount = 0;
    let localOriginCount = 0;
    let marketOriginCount = 0;
    let issueCount = harnesses.filter((h) => !h.available || !h.granted || h.approvalState === "changed").length;
    for (const item of derivedItems) {
      const mode = resolveEffectiveSupplyMode(item);
      if (mode === "account") accountCount += 1;
      else if (mode === "gateway") gatewayCount += 1;
      else nativeCount += 1;
      if (item.fromMarket) marketOriginCount += 1;
      else localOriginCount += 1;
      if (item.issues.length > 0) issueCount += 1;
    }
    const fields: FilterField[] = [
      {
        id: "supply",
        label: tr("shared.identity.filterSupply", "模型来源"),
        quick: true,
        options: [
          { value: "native", label: tr("shared.identity.supplyNativeShort", "原生"), count: nativeCount },
          { value: "account", label: tr("shared.identity.supplyAccountShort", "账号"), count: accountCount },
          { value: "gateway", label: tr("shared.identity.supplyGatewayShort", "网关"), count: gatewayCount },
        ],
      },
    ];
    const originField = buildOriginFilterField(localOriginCount, marketOriginCount);
    if (originField) fields.push(originField);
    if (issueCount > 0) {
      fields.push({
        id: "health",
        label: tr("shared.identity.filterHealth", "状态"),
        quick: true,
        options: [{ value: "issues", label: tr("shared.identity.filterHasIssues", "需处理"), count: issueCount }],
      });
    }
    if (allTags.length > 0) {
      fields.push({
        id: "tags",
        label: tr("shared.identity.filterTags", "我的标签"),
        options: allTags.map((tag) => ({ value: tag, label: tag })),
      });
    }
    return fields;
  }, [allTags, derivedItems, harnesses, locale, resolveEffectiveSupplyMode]);

  const treeGroups = useMemo(
    () =>
      buildIdentityInheritanceTree(
        harnesses,
        identities,
        {
          query: filter.query,
          supply: filter.values.supply,
          origin: filter.values.origin,
          tags: filter.values.tags,
          onlyIssues: Boolean(filter.values.health?.includes("issues")),
        },
        resolveEffectiveSupplyMode,
      ),
    [filter.query, filter.values.health, filter.values.origin, filter.values.supply, filter.values.tags, harnesses, identities, resolveEffectiveSupplyMode],
  );

  const toggleGroup = (harnessId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(harnessId)) next.delete(harnessId);
      else next.add(harnessId);
      return next;
    });
  };

  const totalMatches = useMemo(
    () => treeGroups.reduce((acc, g) => acc + (g.harness ? 1 : 0) + g.children.length, 0),
    [treeGroups],
  );

  // Auto-expand collapsed parent harness group when a derived child is selected (including cross-page focus jumps).
  useEffect(() => {
    if (selection?.kind !== "derived") return;
    const owner = treeGroups.find((g) => g.children.some((c) => (c.ref.identity ?? c.id) === selection.identityId));
    if (!owner) return;
    setCollapsedIds((prev) => {
      if (!prev.has(owner.harnessId)) return prev;
      const next = new Set(prev);
      next.delete(owner.harnessId);
      return next;
    });
  }, [selection, treeGroups, focusSeq]);

  // Ensure focused/selected identity or harness node is scrolled into view in the tree sidebar.
  useEffect(() => {
    if (!selection || (selection.kind !== "derived" && selection.kind !== "base")) return;
    const container = treeScrollRef.current;
    if (!container) return;
    const nodeAttr = selection.kind === "derived" ? `identity:${selection.identityId}` : `harness:${selection.harnessId}`;
    const nodes = container.querySelectorAll<HTMLElement>("[data-tree-node]");
    for (const node of nodes) {
      if (node.getAttribute("data-tree-node") === nodeAttr) {
        if (typeof node.scrollIntoView === "function") {
          node.scrollIntoView({ block: "nearest", behavior: "auto" });
        }
        break;
      }
    }
  }, [selection, focusSeq, treeGroups, collapsedIds]);

  const isEmptyCatalog = loadedOnce && !loading && harnesses.length === 0 && derivedItems.length === 0;
  const suppressDuplicateEmptyToolbar = isEmptyCatalog && hasEmptyDetailActions;
  const supplementPending = !accountsLoaded || !quotasLoaded || !harnessesLoaded;
  const hasAnyRefreshableTargets =
    canRefreshAllQuotas ?? (harnesses.length > 0 || derivedItems.length > 0 || gatewaysById.size > 0);
  const quotaRefreshDisabled = supplementPending || !hasAnyRefreshableTargets;

  return (
    <div className="sp-idw-sidebar" data-identity-tree-sidebar="">
      <div className="sp-idw-toolbar">
        <div className="sp-idw-toolbar-actions">
          <Button
            size="small"
            variant={harnesses.length > 0 ? "primary" : "default"}
            disabled={harnesses.length === 0}
            title={
              harnesses.length === 0
                ? tr("shared.identity.deriveNeedsHarness", "请先扫描或登记至少一个本机 AI 引擎")
                : undefined
            }
            data-action="new-derived-identity"
            onClick={() =>
              onCreateDerived(selection?.kind === "base" ? selection.harnessId : harnesses[0]?.id)
            }
          >
            {tr("shared.identity.newDerivedBtn", "+ 派生身份")}
          </Button>
          {!isEmptyCatalog && (
            <Button size="small" data-action="scan-harness" onClick={onScanHarness}>
              {tr("shared.identity.scanBtn", "扫描引擎")}
            </Button>
          )}
          {!suppressDuplicateEmptyToolbar && (
            <Button size="small" variant="quiet" data-action="register-harness" onClick={onRegisterHarness}>
              {tr("shared.identity.registerBtn", "登记")}
            </Button>
          )}
          {onOpenMarket && !suppressDuplicateEmptyToolbar && (
            <Button size="small" data-action="open-identity-market" onClick={onOpenMarket}>
              {tr("shared.market.installFromMarket", "从市场安装")}
            </Button>
          )}
          {onOpenMatrix && (
            <Button size="small" variant="quiet" data-action="open-capability-matrix" onClick={onOpenMatrix}>
              {tr("shared.matrix.openBtn", "能力一览")}
            </Button>
          )}
        </div>
        <div className="sp-idw-toolbar-end">
          {onRefreshAllQuotas && (
            <QuotaRefreshButton
              refreshing={refreshingAllQuotas}
              disabled={quotaRefreshDisabled}
              label={tr("shared.quota.refreshAll", "刷新全部额度")}
              title={
                supplementPending
                  ? tr("shared.quota.loadingHint", "正在载入额度与账号信息…")
                  : quotaRefreshDisabled
                    ? tr(
                        "shared.quota.refreshAllDisabledHint",
                        "暂无可刷新的账号或网关额度",
                      )
                    : tr(
                        "shared.quota.refreshAllHint",
                        "按需向支持查询的服务拉取当前账号与网关的剩余额度（不刷新左侧引擎列表）",
                      )
              }
              dataAction="refresh-all-quotas"
              onRefresh={onRefreshAllQuotas}
            />
          )}
          <Button
            size="small"
            variant="quiet"
            iconOnly
            className="sp-idw-toolbar-refresh"
            busy={loading}
            aria-label={tr("shared.identity.refresh", "刷新身份与引擎")}
            title={tr("shared.identity.refresh", "刷新身份与引擎")}
            onClick={onRefresh}
          >
            <svg className="sp-idw-ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
              <path d="M17.3 2.9v3.8h-3.8" />
            </svg>
          </Button>
        </div>
      </div>

      <div className="sp-idw-filter">
        <FilterBar
          fields={filterFields}
          state={filter}
          onChange={onFilterChange}
          searchPlaceholder={tr("shared.identity.treeSearchPlaceholder", "搜索基类引擎、派生身份、模型或标签…")}
          resultCount={totalMatches}
        />
      </div>

      <div ref={treeScrollRef} className="sp-idw-tree-scroll" role="tree" aria-label={tr("shared.identity.treeAria", "身份继承树")}>
        {(loading || !loadedOnce) && harnesses.length === 0 && derivedItems.length === 0 ? (
          <div
            className="sp-idw-tree-skeleton"
            role="status"
            aria-busy="true"
            aria-label={tr("shared.identity.loading", "正在载入身份与引擎…")}
            data-loading="true"
          >
            {Array.from({ length: 4 }, (_, idx) => (
              <div key={idx} className="sp-idw-tree-skeleton-item" aria-hidden="true">
                <span className="sp-skeleton-line is-title" />
                <span className="sp-skeleton-line is-mid" />
              </div>
            ))}
          </div>
        ) : harnesses.length === 0 && derivedItems.length === 0 ? (
          <div className="sp-idw-tree-empty">
            <EmptyState
              center
              title={tr("shared.identity.emptyTitle", "尚未登记本机 AI 引擎")}
              text={
                hasEmptyDetailActions
                  ? tr(
                      "shared.identity.emptySidebarGuide",
                      "点击右侧「扫描本机引擎」开始配置，或使用手动登记接入已有工具。",
                    )
                  : tr("shared.identity.emptyText", "扫描本机已安装的 AI 工具，即可直接使用或派生专属身份。")
              }
              actions={
                hasEmptyDetailActions ? undefined : (
                  <Button size="small" variant="primary" onClick={onScanHarness}>
                    {tr("shared.identity.scanNow", "扫描本机引擎")}
                  </Button>
                )
              }
            />
          </div>
        ) : treeGroups.length === 0 ? (
          <div className="sp-idw-tree-empty">
            <EmptyState
              center
              title={tr("shared.card.empty", "没有符合条件的条目")}
              text={tr("shared.identity.emptyFilterText", "试试清空关键词或筛选条件。")}
            />
          </div>
        ) : (
          <div className="sp-idw-tree-list">
            {treeGroups.map((group) => {
              const isCollapsed = collapsedIds.has(group.harnessId) && !filter.query.trim();
              const isBaseSelected = selection?.kind === "base" && selection.harnessId === group.harnessId;
              const status = group.harness
                ? harnessTone(group.harness, harnessesLoaded, harnessesLoadError)
                : null;
              return (
                <div
                  key={group.harnessId}
                  className={`sp-idw-tree-group${group.isOrphan ? " is-orphan" : ""}${group.isPendingSetup ? " is-pending-setup" : ""}`}
                  data-harness-group={group.harnessId}
                >
                  {group.harness ? (
                    <div
                      className={`sp-idw-base-row${isBaseSelected ? " is-selected" : ""}`}
                      role="treeitem"
                      aria-expanded={!isCollapsed}
                      aria-selected={isBaseSelected}
                      data-tree-node={`harness:${group.harness.id}`}
                    >
                      <button
                        type="button"
                        className="sp-idw-caret-btn"
                        aria-label={
                          isCollapsed
                            ? tr("shared.identity.expandGroup", "展开派生身份")
                            : tr("shared.identity.collapseGroup", "收起派生身份")
                        }
                        onClick={() => toggleGroup(group.harnessId)}
                      >
                        <svg
                          className={`sp-idw-caret${isCollapsed ? " is-collapsed" : ""}`}
                          viewBox="0 0 16 16"
                          aria-hidden="true"
                        >
                          <path d="M4.5 6.25L8 9.75l3.5-3.5" />
                        </svg>
                      </button>

                      <button
                        type="button"
                        className="sp-idw-base-select"
                        onClick={() => onSelectBase(group.harness!.id)}
                      >
                        <AvatarBadge
                          name={group.harness.name}
                          size="s"
                          tone={status?.tone === "ok" ? "gold" : "ink"}
                          status={status?.tone}
                        />
                        <span className="sp-idw-node-copy">
                          <span className="sp-idw-node-title-row">
                            <span className="sp-idw-node-title" title={group.harness.name}>
                              {group.harness.name}
                            </span>
                            <span className="sp-idw-base-tag">{tr("shared.identity.baseTag", "基类")}</span>
                          </span>
                          <span className="sp-idw-node-meta" title={group.harness.targetId}>
                            {(() => {
                              const adapterLabel = formatTargetDisplayLabel(
                                group.harness!.targetId,
                                adaptersByTarget?.get(group.harness!.targetId)?.displayName,
                              );
                              if (!adapterLabel || adapterLabel.toLowerCase() === group.harness!.name.trim().toLowerCase()) {
                                return null;
                              }
                              return (
                                <span className="sp-idw-truncate" title={`${adapterLabel} (${group.harness!.targetId})`}>
                                  {adapterLabel}
                                </span>
                              );
                            })()}
                            {status && (
                              <span className={`sp-idw-status-text is-${status.tone}`} title={status.label}>
                                {status.label}
                              </span>
                            )}
                            <span className="sp-idw-count-num">
                              {tr("shared.identity.derivedCount", "{count} 个派生", {
                                count: group.children.length,
                              })}
                            </span>
                          </span>
                          {(() => {
                            const targetPool = poolViewByTarget.get(group.harness!.targetId);
                            const baseQuota = harnessQuotasById?.get(group.harness!.id) ?? group.harness!.quota ?? null;
                            const subBadge =
                              baseQuota?.subscriptionExpiresAt || baseQuota?.subscriptionOverride ? (
                                <SubscriptionExpiryBadge
                                  subscriptionExpiresAt={baseQuota.subscriptionExpiresAt}
                                  subscriptionOverride={baseQuota.subscriptionOverride}
                                  nowMs={poolNowMs}
                                  variant="compact"
                                />
                              ) : null;
                            if (targetPool && targetPool.inlineItems.length > 0) {
                              return (
                                <>
                                  <QuotaInlineBadge
                                    mode="pool"
                                    items={targetPool.inlineItems}
                                    showSourceBadge
                                    sourceKind="pool"
                                    focusable={false}
                                    hoverSummaryTitle={`${group.harness!.name} · ${tr("shared.quota.inline.poolTitle", "顺序池状态")}`}
                                    className="sp-idw-quota-badge"
                                  />
                                  {subBadge}
                                </>
                              );
                            }
                            return (
                              <>
                                <QuotaInlineBadge
                                  mode="single"
                                  snapshot={quotaToDisplaySnapshot(baseQuota, poolNowMs)}
                                  showSourceBadge
                                  sourceKind="harness"
                                  hideWhenEmpty
                                  focusable={false}
                                  hoverSummaryTitle={group.harness!.name}
                                  className="sp-idw-quota-badge"
                                />
                                {subBadge}
                              </>
                            );
                          })()}
                        </span>
                      </button>

                      <div className="sp-idw-row-end">
                        <button
                          type="button"
                          className="sp-idw-mini-btn"
                          title={tr("shared.identity.deriveFromBase", "从此基类新建派生身份")}
                          aria-label={tr("shared.identity.deriveFromBaseAria", "从 {name} 新建派生身份", {
                            name: group.harness.name,
                          })}
                          onClick={(event) => {
                            event.stopPropagation();
                            onCreateDerived(group.harness!.id);
                          }}
                        >
                          <svg className="sp-idw-ico" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M8 3.2v9.6M3.2 8h9.6" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  ) : group.isPendingSetup ? (
                    <div className="sp-idw-pending-head">
                      <button
                        type="button"
                        className="sp-idw-pending-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() => toggleGroup(group.harnessId)}
                      >
                        <svg
                          className={`sp-idw-caret${isCollapsed ? " is-collapsed" : ""}`}
                          viewBox="0 0 16 16"
                          aria-hidden="true"
                        >
                          <path d="M4.5 6.25L8 9.75l3.5-3.5" />
                        </svg>
                        <StatusBadge tone="waiting">
                          {tr("shared.identity.pendingSetupGroupTitle", "待配置")}
                        </StatusBadge>
                      </button>
                      <span className="sp-idw-count-num">{group.children.length}</span>
                    </div>
                  ) : (
                    <div className="sp-idw-orphan-head">
                      <StatusBadge tone="error">
                        {tr("shared.identity.orphanBaseTitle", "基类缺失（待修复）")}
                      </StatusBadge>
                      <span className="sp-idw-count-num">{group.children.length}</span>
                    </div>
                  )}

                  {!isCollapsed && (
                    <div className="sp-idw-children" role="group">
                      {group.children.length === 0 ? (
                        group.harness && (
                          <div className="sp-idw-empty-child">
                            <span className="sp-idw-empty-child-text">
                              {tr("shared.identity.noDerivedYet", "暂无派生身份")}
                            </span>
                            <button
                              type="button"
                              className="sp-idw-inline-link"
                              onClick={() => onCreateDerived(group.harness!.id)}
                            >
                              {tr("shared.identity.createDerivedInline", "+ 派生")}
                            </button>
                          </div>
                        )
                      ) : (
                        group.children.map((item) => {
                          const id = item.ref.identity ?? item.id;
                          return (
                            <IdentityTreeRow
                              key={id}
                              item={item}
                              harness={group.harness}
                              capabilities={group.harness ? capabilitiesByHarness.get(group.harness.id) : undefined}
                              {...resolveRowSupply(item, group.harness)}
                              accountsLoaded={accountsLoaded}
                              nowMs={poolNowMs}
                              selected={selection?.kind === "derived" && selection.identityId === id}
                              launchBlocked={blockedQuickLaunchId === id}
                              onSelect={onSelectDerived}
                              onQuickLaunch={onQuickLaunch}
                            />
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
