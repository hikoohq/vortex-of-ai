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
  useQuotaLocalClock,
  useUiBridge,
  useUiEvent,
  type QuotaForecastItem,
} from "@hikoo-core/ai-weaver-ui/react";
import type { ResourceItem } from "./types.js";

const GATEWAY_QUOTA_CHANGED_EVENT = "hikoo.gate-of-ai.quota.changed";

function isExplicitGatewayInvalidation(
  snapshot: GatewayQuotaSnapshot | UnifiedQuotaSnapshot | null | undefined,
): boolean {
  if (!snapshot) return false;
  return (
    snapshot.checkedAt === "" &&
    (snapshot.state === "unknown" || snapshot.state === "unsupported") &&
    snapshot.remaining === undefined &&
    snapshot.limit === undefined &&
    (!snapshot.windows || snapshot.windows.length === 0) &&
    snapshot.errorKind === undefined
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

export interface UseShellQuotaForecastOptions {
  enabled: boolean;
  runtimeKey: string;
  resources: readonly ResourceItem[];
  preferences: UiPreferences;
  locale: string;
}

export interface UseShellQuotaForecastResult {
  items: readonly QuotaForecastItem[];
  lookback: QuotaForecastLookback;
  windowPolicy: QuotaForecastWindowPolicy;
  capsuleVisible: boolean;
  pinnedItemId?: string;
  disabledItemIds: readonly string[];
  refresh: () => void;
}

/**
 * Loads and subscribes to current-node quota snapshots (core + gateway) and accounts
 * for the desktop shell top-bar `QuotaForecastCapsule`, with sequence & event guards.
 */
export function useShellQuotaForecast({
  enabled,
  runtimeKey,
  resources,
  preferences,
  locale,
}: UseShellQuotaForecastOptions): UseShellQuotaForecastResult {
  const bridge = useUiBridge();
  const [snapshotMap, setSnapshotMap] = useState<Map<string, UnifiedQuotaSnapshot>>(() => new Map());
  const [accounts, setAccounts] = useState<HarnessAccountSummary[]>([]);

  const fetchSeqRef = useRef(0);
  const eventClockRef = useRef(0);
  const scopeEventSeqRef = useRef<Map<string, number>>(new Map());

  const protectedSince = useCallback((sinceSeq: number) => {
    const out = new Set<string>();
    for (const [key, seq] of scopeEventSeqRef.current) {
      if (seq > sinceSeq) out.add(key);
    }
    return out;
  }, []);

  const fetchAll = useCallback(() => {
    if (!bridge || !enabled) return;
    const reqSeq = ++fetchSeqRef.current;
    const reqEventSeq = eventClockRef.current;

    const isProtected = (
      protectedKeys: ReadonlySet<string>,
      scope: string,
      scopeId: string,
      bucket?: string,
    ) =>
      protectedKeys.has(`${scope}:${scopeId}`) ||
      Boolean(bucket?.trim() && protectedKeys.has(`${scope}:${scopeId}:${bucket.trim()}`));

    void Promise.allSettled([
      bridge.invoke<QuotaListResult>("quota.list", {}),
      bridge.invoke<QuotaListResult>("quota.list", { scope: "gateway" }),
      bridge.invoke<{ accounts?: HarnessAccountSummary[] }>("harnessAccounts.list", {}),
    ]).then(([coreRes, gwRes, accRes]) => {
      if (reqSeq !== fetchSeqRef.current) return;
      const protectedKeys = protectedSince(reqEventSeq);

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

      if (accList !== null) {
        setAccounts(accList);
      }

      if (coreItems !== null || gatewayItems !== null || accList !== null) {
        setSnapshotMap((prev) => {
          const next = new Map(prev);
          if (coreItems !== null) {
            for (const [k, v] of next) {
              if ((v.scope === "harness" || v.scope === "account") && !isProtected(protectedKeys, v.scope, v.scopeId, v.bucket)) {
                next.delete(k);
              }
            }
            for (const snap of coreItems) {
              if (!snap?.scope || !snap.scopeId) continue;
              if (isProtected(protectedKeys, snap.scope, snap.scopeId, snap.bucket)) continue;
              const key = quotaScopeKey({
                scope: snap.scope,
                id: snap.scopeId,
                ...(snap.bucket ? { bucket: snap.bucket } : {}),
              });
              next.set(key, snap);
            }
          }
          if (accList !== null) {
            for (const acc of accList) {
              if (!acc?.id || !acc.quota || acc.lastAuthState === "logged-out" || acc.enabled === false) continue;
              if (isProtected(protectedKeys, "account", acc.id, acc.quota.bucket)) continue;
              const key = quotaScopeKey({
                scope: "account",
                id: acc.id,
                ...(acc.quota.bucket ? { bucket: acc.quota.bucket } : {}),
              });
              if (!next.has(key)) next.set(key, acc.quota);
            }
          }
          if (gatewayItems !== null) {
            for (const snap of gatewayItems) {
              if (!snap?.scopeId) continue;
              if (isProtected(protectedKeys, "gateway", snap.scopeId, snap.bucket)) continue;
              if (isExplicitGatewayInvalidation(snap)) {
                for (const k of [...next.keys()]) {
                  if (k === `gateway:${snap.scopeId}` || k.startsWith(`gateway:${snap.scopeId}:`)) {
                    next.delete(k);
                  }
                }
                continue;
              }
              const key = quotaScopeKey({
                scope: "gateway",
                id: snap.scopeId,
                ...(snap.bucket ? { bucket: snap.bucket } : {}),
              });
              next.set(key, snap);
            }
          }
          return next;
        });
      }
    });
  }, [bridge, enabled, protectedSince]);

  const prevRuntimeKeyRef = useRef(runtimeKey);

  // Reset only when switching runtime nodes; fetch whenever enabled or runtime target changes.
  useEffect(() => {
    if (prevRuntimeKeyRef.current !== runtimeKey) {
      prevRuntimeKeyRef.current = runtimeKey;
      setSnapshotMap(new Map());
      setAccounts([]);
      scopeEventSeqRef.current.clear();
    }
    if (!enabled) return;
    fetchAll();
  }, [enabled, runtimeKey, fetchAll]);

  useUiEvent<Partial<QuotaChangedEvent>>(CORE_QUOTA_CHANGED_EVENT, (payload) => {
    if (!enabled || !payload?.scope || !payload.scopeId) return;
    const { scope, scopeId } = payload;
    const snap = payload.snapshot;
    const bucket = (payload.bucket ?? (snap && "bucket" in snap ? snap.bucket : undefined))?.trim();
    const evSeq = ++eventClockRef.current;
    scopeEventSeqRef.current.set(bucket ? `${scope}:${scopeId}:${bucket}` : `${scope}:${scopeId}`, evSeq);

    if (snap === null) {
      setSnapshotMap((prev) => removeScopeFromMap(prev, scope, scopeId, bucket));
      return;
    }
    if (!snap) return;
    const key = quotaScopeKey({ scope, id: scopeId, ...(bucket ? { bucket } : {}) });
    setSnapshotMap((prev) => {
      const next = new Map(prev);
      next.set(key, snap);
      return next;
    });
  });

  useUiEvent<{ gatewayId?: string; snapshot?: GatewayQuotaSnapshot | UnifiedQuotaSnapshot | null }>(
    GATEWAY_QUOTA_CHANGED_EVENT,
    (payload) => {
      if (!enabled || !payload?.gatewayId) return;
      const gwId = payload.gatewayId;
      const snap = payload.snapshot;
      scopeEventSeqRef.current.set(`gateway:${gwId}`, ++eventClockRef.current);

      if (snap === null || isExplicitGatewayInvalidation(snap)) {
        setSnapshotMap((prev) => removeScopeFromMap(prev, "gateway", gwId));
        return;
      }
      if (!snap) return;
      const unified = gatewayEventToUnified(gwId, snap);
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
        .map((r) => ({ id: r.id, targetId: r.targetId, label: r.label, name: r.name })),
    [resources],
  );

  const gateways = useMemo(
    () =>
      resources
        .filter((r) => r.kind === "gateway")
        .map((r) => ({ id: r.id, name: r.name, label: r.label, entryKind: r.entryKind })),
    [resources],
  );

  const items = useMemo(
    () =>
      buildQuotaForecastItems({
        snapshots: [...snapshotMap.values()],
        accounts,
        harnesses,
        gateways,
        lookback,
        windowPolicy,
        nowMs,
        locale,
      }),
    [snapshotMap, accounts, harnesses, gateways, lookback, windowPolicy, nowMs, locale],
  );

  return {
    items,
    lookback,
    windowPolicy,
    capsuleVisible,
    ...(pinnedItemId ? { pinnedItemId } : {}),
    disabledItemIds,
    refresh: fetchAll,
  };
}
