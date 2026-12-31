import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  DEFAULT_QUOTA_FORECAST_LOOKBACK,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  quotaScopeKey,
  type GatewayQuotaSnapshot,
  type HarnessAccountSummary,
  type QuotaChangedEvent,
  type QuotaForecastLookback,
  type QuotaForecastWindowPolicy,
  type QuotaListResult,
  type UiPreferences,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import {
  buildQuotaForecastItems,
  buildSubscriptionExpirySubjects,
  createQuotaOverlayTracker,
  mergeQuotaOverlayList,
  recordQuotaOverlay,
  selectUrgentSubscriptionSubjects,
  useQuotaLocalClock,
  useUiBridge,
  useUiEvent,
  type QuotaForecastItem,
  type QuotaOverlayTracker,
  type SubscriptionExpirySubject,
} from "@hikoo-core/ai-weaver-ui/react";
import type { ResourceItem } from "./types.js";

const GATEWAY_QUOTA_CHANGED_EVENT = "hikoo.gate-of-ai.quota.changed";

function isExplicitGatewayInvalidation(
  snapshot: GatewayQuotaSnapshot | UnifiedQuotaSnapshot | null | undefined,
): boolean {
  if (!snapshot) return false;
  const isGateway =
    ("scope" in snapshot && snapshot.scope === "gateway") ||
    ("gatewayId" in snapshot && typeof snapshot.gatewayId === "string");
  if (!isGateway) return false;
  return (
    snapshot.checkedAt === "" &&
    (snapshot.state === "unknown" || snapshot.state === "unsupported") &&
    snapshot.remaining === undefined &&
    snapshot.limit === undefined &&
    (!snapshot.windows || snapshot.windows.length === 0) &&
    snapshot.errorKind === undefined &&
    !snapshot.subscriptionExpiresAt &&
    !snapshot.subscriptionOverride
  );
}

function gatewayEventToUnified(
  gatewayId: string,
  snapshot: GatewayQuotaSnapshot | UnifiedQuotaSnapshot,
): UnifiedQuotaSnapshot {
  if ("scopeId" in snapshot && typeof snapshot.scopeId === "string" && snapshot.scopeId) {
    return { ...snapshot, scope: "gateway", scopeId: snapshot.scopeId };
  }
  const { gatewayId: _dropId, ...rest } = snapshot as GatewayQuotaSnapshot;
  return {
    ...rest,
    scope: "gateway",
    scopeId: gatewayId,
  };
}

function removeScopeFromMap(
  prev: Map<string, UnifiedQuotaSnapshot>,
  scope: string,
  scopeId: string,
  bucket?: string,
): Map<string, UnifiedQuotaSnapshot> {
  const b = bucket?.trim();
  const baseKey = `${scope}:${scopeId}`;
  const exactKey = b ? `${baseKey}:${b}` : baseKey;
  if (b) {
    if (!prev.has(exactKey)) return prev;
    const next = new Map(prev);
    next.delete(exactKey);
    return next;
  }
  let changed = false;
  for (const key of prev.keys()) {
    if (key === baseKey || key.startsWith(`${baseKey}:`)) {
      changed = true;
      break;
    }
  }
  if (!changed) return prev;
  const next = new Map(prev);
  for (const key of next.keys()) {
    if (key === baseKey || key.startsWith(`${baseKey}:`)) next.delete(key);
  }
  return next;
}

function pruneDeletedGatewaysFromTracker(
  tracker: QuotaOverlayTracker,
  confirmedGatewayIds: ReadonlySet<string>,
): void {
  for (const key of [...tracker.entries.keys()]) {
    if (!key.startsWith("gateway:")) continue;
    const rest = key.slice("gateway:".length);
    const id = rest.split(":", 1)[0] ?? "";
    if (!confirmedGatewayIds.has(id)) {
      tracker.entries.delete(key);
    }
  }
}

export interface UseShellQuotaForecastOptions {
  enabled: boolean;
  runtimeKey: string;
  resources: readonly ResourceItem[];
  /** Whether `resources` represents a loaded catalog snapshot (QF-B07 confirmed-deletion pruning). */
  resourcesLoaded?: boolean;
  preferences: UiPreferences;
}

export interface UseShellQuotaForecastResult {
  items: readonly QuotaForecastItem[];
  subscriptionSubjects: readonly SubscriptionExpirySubject[];
  urgentSubscriptionCount: number;
  lookback: QuotaForecastLookback;
  windowPolicy: QuotaForecastWindowPolicy;
  capsuleVisible: boolean;
  pinnedItemId?: string;
  disabledItemIds: readonly string[];
  refresh: () => void;
}

/**
 * Loads and subscribes to current-node quota snapshots (core + gateway) and accounts
 * for the desktop shell top-bar `QuotaForecastCapsule`, converging on shared `QuotaOverlayTracker`
 * for causal ordering and confirmed-catalog deletion cleanup.
 */
export function useShellQuotaForecast({
  enabled,
  runtimeKey,
  resources,
  resourcesLoaded = true,
  preferences,
}: UseShellQuotaForecastOptions): UseShellQuotaForecastResult {
  const bridge = useUiBridge();
  const [snapshotMap, setSnapshotMap] = useState<Map<string, UnifiedQuotaSnapshot>>(() => new Map());
  const [accounts, setAccounts] = useState<HarnessAccountSummary[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);

  const fetchSeqRef = useRef(0);
  const accountsFetchSeqRef = useRef(0);
  const accountsRefreshInFlightRef = useRef(false);
  const trackerRef = useRef<QuotaOverlayTracker>(createQuotaOverlayTracker());
  const accountsLoadedRef = useRef(accountsLoaded);
  accountsLoadedRef.current = accountsLoaded;
  const knownAccountIdsRef = useRef<Set<string>>(new Set());
  knownAccountIdsRef.current = new Set(accounts.map((a) => a.id));
  const probedUnknownAccountIdsRef = useRef<Set<string>>(new Set());

  const gateways = useMemo(
    () =>
      resources
        .filter((r) => r.kind === "gateway")
        .map((r) => ({ id: r.id, name: r.name, label: r.label, entryKind: r.entryKind })),
    [resources],
  );
  const confirmedGatewayIds = useMemo(() => new Set(gateways.map((g) => g.id)), [gateways]);
  const confirmedGatewayIdsRef = useRef(confirmedGatewayIds);
  confirmedGatewayIdsRef.current = confirmedGatewayIds;
  const resourcesLoadedRef = useRef(resourcesLoaded);
  resourcesLoadedRef.current = resourcesLoaded;

  const confirmedGatewayKey = useMemo(
    () => (resourcesLoaded ? [...confirmedGatewayIds].sort().join("\0") : "__unloaded__"),
    [resourcesLoaded, confirmedGatewayIds],
  );

  // QF-B07: When the authoritative resource catalog confirms a gateway was deleted or merged,
  // immediately prune stale cached snapshots & overlay entries (while preserving read-error empty
  // quota lists for gateways that still exist in the catalog).
  useEffect(() => {
    if (!resourcesLoaded) return;
    pruneDeletedGatewaysFromTracker(trackerRef.current, confirmedGatewayIds);
    setSnapshotMap((prev) => {
      let changed = false;
      for (const snap of prev.values()) {
        if (snap.scope === "gateway" && !confirmedGatewayIds.has(snap.scopeId)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Map<string, UnifiedQuotaSnapshot>();
      for (const [k, snap] of prev) {
        if (snap.scope === "gateway" && !confirmedGatewayIds.has(snap.scopeId)) continue;
        next.set(k, snap);
      }
      return next;
    });
  }, [resourcesLoaded, confirmedGatewayKey, confirmedGatewayIds]);

  const refreshAccounts = useCallback(() => {
    if (!bridge || !enabled || accountsRefreshInFlightRef.current) return;
    accountsRefreshInFlightRef.current = true;
    const reqSeq = ++accountsFetchSeqRef.current;
    const sinceSeq = trackerRef.current.seq;

    void bridge
      .invoke<{ accounts?: HarnessAccountSummary[] }>("harnessAccounts.list", {})
      .then((res) => {
        if (reqSeq !== accountsFetchSeqRef.current) return;
        const accList = Array.isArray(res?.accounts) ? res.accounts : null;
        if (accList === null) return;
        setAccounts(accList);
        setAccountsLoaded(true);
        const accSnaps = accList
          .map((acc) => acc?.quota)
          .filter((q): q is UnifiedQuotaSnapshot => Boolean(q && q.scope === "account" && q.scopeId));
        if (accSnaps.length === 0) return;
        const tracker = trackerRef.current;
        setSnapshotMap((prev) => {
          let next: Map<string, UnifiedQuotaSnapshot> | null = null;
          for (const snap of mergeQuotaOverlayList(accSnaps, tracker, sinceSeq, "account")) {
            const key = quotaScopeKey({
              scope: snap.scope,
              id: snap.scopeId,
              ...(snap.bucket ? { bucket: snap.bucket } : {}),
            });
            if (!prev.has(key)) {
              next ??= new Map(prev);
              next.set(key, snap);
            }
          }
          return next ?? prev;
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (reqSeq === accountsFetchSeqRef.current) {
          accountsRefreshInFlightRef.current = false;
        }
      });
  }, [bridge, enabled]);

  const fetchAll = useCallback(() => {
    if (!bridge || !enabled) return;
    const reqSeq = ++fetchSeqRef.current;
    const accReqSeq = ++accountsFetchSeqRef.current;
    accountsRefreshInFlightRef.current = false;
    probedUnknownAccountIdsRef.current.clear();
    const sinceSeq = trackerRef.current.seq;

    void Promise.allSettled([
      bridge.invoke<QuotaListResult>("quota.list", {}),
      bridge.invoke<QuotaListResult>("quota.list", { scope: "gateway" }),
      bridge.invoke<{ accounts?: HarnessAccountSummary[] }>("harnessAccounts.list", {}),
    ]).then(([coreRes, gwRes, accRes]) => {
      if (reqSeq !== fetchSeqRef.current) return;
      const tracker = trackerRef.current;

      const coreItems =
        coreRes.status === "fulfilled" && Array.isArray(coreRes.value?.items)
          ? coreRes.value.items
          : null;
      const gatewayItems =
        gwRes.status === "fulfilled" && Array.isArray(gwRes.value?.items)
          ? gwRes.value.items
          : null;
      const accList =
        accRes.status === "fulfilled" && Array.isArray(accRes.value?.accounts)
          ? accRes.value.accounts
          : null;

      if (accList !== null && accReqSeq === accountsFetchSeqRef.current) {
        setAccounts(accList);
        setAccountsLoaded(true);
      }
      if (coreItems !== null && accList !== null) {
        const fetchedIds = new Set(accList.map((a) => a.id));
        const hasMissingAccount = coreItems.some(
          (item) => item.scope === "account" && item.scopeId && !fetchedIds.has(item.scopeId),
        );
        if (hasMissingAccount) {
          for (const item of coreItems) {
            if (item.scope === "account" && item.scopeId && !fetchedIds.has(item.scopeId)) {
              probedUnknownAccountIdsRef.current.add(item.scopeId);
            }
          }
          refreshAccounts();
        }
      }

      if (coreItems !== null || gatewayItems !== null || accList !== null) {
        setSnapshotMap((prev) => {
          const next = new Map(prev);
          const catalogLoaded = resourcesLoadedRef.current;
          const validGateways = confirmedGatewayIdsRef.current;

          if (coreItems !== null) {
            for (const [k, v] of next) {
              if (v.scope === "harness" || v.scope === "account") next.delete(k);
            }
            const mergedHarness = mergeQuotaOverlayList(coreItems, tracker, sinceSeq, "harness");
            const mergedAccount = mergeQuotaOverlayList(coreItems, tracker, sinceSeq, "account");
            for (const snap of [...mergedHarness, ...mergedAccount]) {
              const key = quotaScopeKey({
                scope: snap.scope,
                id: snap.scopeId,
                ...(snap.bucket ? { bucket: snap.bucket } : {}),
              });
              next.set(key, snap);
            }
          }

          if (accList !== null) {
            const accSnaps = accList
              .map((acc) => acc?.quota)
              .filter((q): q is UnifiedQuotaSnapshot => Boolean(q && q.scope === "account" && q.scopeId));
            for (const snap of mergeQuotaOverlayList(accSnaps, tracker, sinceSeq, "account")) {
              const key = quotaScopeKey({
                scope: snap.scope,
                id: snap.scopeId,
                ...(snap.bucket ? { bucket: snap.bucket } : {}),
              });
              if (!next.has(key)) next.set(key, snap);
            }
          }

          if (gatewayItems !== null) {
            const explicitRemoved = new Set<string>();
            const validList: UnifiedQuotaSnapshot[] = [];
            for (const snap of gatewayItems) {
              if (!snap?.scopeId) continue;
              if (isExplicitGatewayInvalidation(snap)) {
                explicitRemoved.add(snap.scopeId);
                recordQuotaOverlay(tracker, "gateway", snap.scopeId, null, snap.bucket);
                continue;
              }
              validList.push(snap);
            }
            for (const id of explicitRemoved) {
              for (const k of [...next.keys()]) {
                if (k === `gateway:${id}` || k.startsWith(`gateway:${id}:`)) next.delete(k);
              }
            }
            // Note: An empty gateway quota list on transient error does NOT wipe confirmed gateways;
            // only explicit invalidations or confirmed catalog deletions remove them (QF-B07).
            for (const snap of mergeQuotaOverlayList(validList, tracker, sinceSeq, "gateway")) {
              if (catalogLoaded && !validGateways.has(snap.scopeId)) continue;
              const key = quotaScopeKey({
                scope: "gateway",
                id: snap.scopeId,
                ...(snap.bucket ? { bucket: snap.bucket } : {}),
              });
              next.set(key, snap);
            }
          }

          if (catalogLoaded) {
            for (const [k, snap] of [...next.entries()]) {
              if (snap.scope === "gateway" && !validGateways.has(snap.scopeId)) {
                next.delete(k);
              }
            }
          }

          return next;
        });
      }
    });
  }, [bridge, enabled]);

  const prevRuntimeKeyRef = useRef(runtimeKey);

  // Reset only when switching runtime nodes; fetch whenever enabled or runtime target changes.
  useEffect(() => {
    if (prevRuntimeKeyRef.current !== runtimeKey) {
      prevRuntimeKeyRef.current = runtimeKey;
      fetchSeqRef.current += 1;
      accountsFetchSeqRef.current += 1;
      setSnapshotMap(new Map());
      setAccounts([]);
      setAccountsLoaded(false);
      accountsRefreshInFlightRef.current = false;
      probedUnknownAccountIdsRef.current.clear();
      trackerRef.current = createQuotaOverlayTracker();
    }
    if (!enabled) return;
    fetchAll();
  }, [enabled, runtimeKey, fetchAll]);

  useUiEvent<Partial<QuotaChangedEvent>>(CORE_QUOTA_CHANGED_EVENT, (payload) => {
    if (!enabled || !payload?.scope || !payload.scopeId) return;
    const { scope, scopeId } = payload;
    const snap = payload.snapshot;
    const bucket = (payload.bucket ?? (snap && "bucket" in snap ? snap.bucket : undefined))?.trim();

    if (snap === null) {
      recordQuotaOverlay(trackerRef.current, scope, scopeId, null, bucket);
      setSnapshotMap((prev) => removeScopeFromMap(prev, scope, scopeId, bucket));
      return;
    }
    if (!snap) return;
    if (!recordQuotaOverlay(trackerRef.current, scope, scopeId, snap, bucket)) return;
    const key = quotaScopeKey({ scope, id: scopeId, ...(bucket ? { bucket } : {}) });
    setSnapshotMap((prev) => {
      const next = new Map(prev);
      next.set(key, snap);
      return next;
    });
    if (
      scope === "account" &&
      (!accountsLoadedRef.current || !knownAccountIdsRef.current.has(scopeId)) &&
      !probedUnknownAccountIdsRef.current.has(scopeId)
    ) {
      probedUnknownAccountIdsRef.current.add(scopeId);
      refreshAccounts();
    }
  });

  useUiEvent<{ gatewayId?: string; snapshot?: GatewayQuotaSnapshot | UnifiedQuotaSnapshot | null }>(
    GATEWAY_QUOTA_CHANGED_EVENT,
    (payload) => {
      if (!enabled || !payload?.gatewayId) return;
      const gwId = payload.gatewayId;
      const snap = payload.snapshot;

      if (snap === null || isExplicitGatewayInvalidation(snap)) {
        recordQuotaOverlay(trackerRef.current, "gateway", gwId, null);
        setSnapshotMap((prev) => removeScopeFromMap(prev, "gateway", gwId));
        return;
      }
      if (!snap) return;
      const unified = gatewayEventToUnified(gwId, snap);
      if (!recordQuotaOverlay(trackerRef.current, "gateway", gwId, unified, unified.bucket)) return;
      const key = quotaScopeKey({
        scope: "gateway",
        id: gwId,
        ...(unified.bucket ? { bucket: unified.bucket } : {}),
      });
      setSnapshotMap((prev) => {
        const next = new Map(prev);
        next.set(key, unified);
        return next;
      });
    },
  );

  useUiEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, () => {
    if (!enabled) return;
    fetchAll();
  });

  useUiEvent("throne.reconnected", () => {
    if (!enabled) return;
    fetchAll();
  });

  const nowMs = useQuotaLocalClock(enabled && snapshotMap.size > 0);
  const lookback: QuotaForecastLookback = preferences.quotaForecastLookback ?? DEFAULT_QUOTA_FORECAST_LOOKBACK;
  const windowPolicy: QuotaForecastWindowPolicy = preferences.quotaForecastWindowPolicy ?? "auto";
  const capsuleVisible = preferences.quotaForecastCapsuleVisible !== false;
  const pinnedItemId = preferences.quotaForecastPinnedItemId;
  const disabledItemIds = preferences.quotaForecastDisabledItemIds ?? [];

  const harnesses = useMemo(
    () =>
      resources
        .filter((r) => r.kind === "harness")
        .map((r) => ({
          id: r.id,
          targetId: r.targetId,
          label: r.label,
          name: r.name,
          ...(r.nativeExtensions !== undefined ? { nativeExtensions: r.nativeExtensions } : {}),
        })),
    [resources],
  );

  const items = useMemo(
    () =>
      buildQuotaForecastItems({
        snapshots: [...snapshotMap.values()],
        accounts,
        harnesses,
        ...(resourcesLoaded ? { gateways } : {}),
        lookback,
        windowPolicy,
        nowMs,
      }),
    [snapshotMap, accounts, harnesses, gateways, resourcesLoaded, lookback, windowPolicy, nowMs],
  );

  const subscriptionSubjects = useMemo(
    () =>
      buildSubscriptionExpirySubjects({
        snapshots: [...snapshotMap.values()],
        accounts,
        harnesses,
        ...(resourcesLoaded ? { gateways } : {}),
        accountsLoaded,
        harnessesLoaded: resourcesLoaded,
        nowMs,
      }),
    [snapshotMap, accounts, harnesses, gateways, resourcesLoaded, accountsLoaded, nowMs],
  );

  const urgentSubscriptionCount = useMemo(
    () => selectUrgentSubscriptionSubjects(subscriptionSubjects).length,
    [subscriptionSubjects],
  );

  return {
    items,
    subscriptionSubjects,
    urgentSubscriptionCount,
    lookback,
    windowPolicy,
    capsuleVisible,
    ...(pinnedItemId ? { pinnedItemId } : {}),
    disabledItemIds,
    refresh: fetchAll,
  };
}
