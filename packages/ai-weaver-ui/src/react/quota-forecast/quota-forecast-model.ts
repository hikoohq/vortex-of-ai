import {
  classifyQuotaConsumptionWindow,
  computeQuotaLinearForecast,
  DEFAULT_QUOTA_FORECAST_LOOKBACK,
  isPeriodicQuotaWindow,
  nativeHarnessAccountTargetId,
  projectQuotaSnapshot,
  QUOTA_BALANCE_SERIES_KEY,
  quotaScopeKey,
  quotaWindowSeriesKey,
  type QuotaConsumptionWindowKind,
  type QuotaForecastLookback,
  type QuotaForecastWindowPolicy,
  type QuotaLinearForecastResult,
  type QuotaScopeKind,
  type QuotaWindow,
  type SubscriptionOverride,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { formatHarnessAccountDisplayLabel } from "../account-display.js";
import {
  formatCompactResetSlot,
  formatQuotaAmount,
  formatQuotaPercent,
  windowRemainingPercent,
  windowUsedPercent,
} from "../quota-display.js";
import {
  formatQuotaWindowLabel,
  shouldOmitQuotaBucketPrefix,
} from "../quota-window-labels.js";
import { formatTargetDisplayLabel } from "../readable-label.js";

export interface QuotaForecastAccountMeta {
  id: string;
  targetId?: string;
  label?: string;
  enabled?: boolean;
  isNative?: boolean;
  lastAuthState?: string;
}

export interface QuotaForecastHarnessMeta {
  id: string;
  targetId?: string;
  label?: string;
  name?: string;
  /** False for isolated harnesses that do not share the native CLI login (QF-B05). */
  nativeExtensions?: boolean;
}

export interface QuotaForecastGatewayMeta {
  id: string;
  name?: string;
  label?: string;
  entryKind?: string;
}

export type QuotaForecastTone = "ok" | "warn" | "error";

export interface QuotaForecastWindowRow {
  key: string;
  periodLabel: string;
  levelText: string;
  /** Remaining water level percent [0..100] when periodic, or null for pure balance snapshots. */
  levelPercent: number | null;
  windowKind?: QuotaConsumptionWindowKind;
  forecast: QuotaLinearForecastResult;
  resetText: string | null;
  resetsAt?: string;
  tone: QuotaForecastTone;
}

export interface QuotaForecastItem {
  /** Stable preference key for pinning and carousel exclusion (e.g. "harness:codex", "harness:antigravity:gemini", "account:acc-1", "gateway:gw-1"). */
  id: string;
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  /** Full friendly label for Usage board & hover cards (e.g. "Antigravity · Gemini", "Codex (Team Pro)"). */
  name: string;
  /** Compact label for the 220px top-bar capsule (e.g. "Gemini", "Codex", "OpenCode Go (caelusecho)"). */
  capsuleName: string;
  scopeLabel: string;
  planLabel?: string;
  subscriptionExpiresAt?: string;
  subscriptionOverride?: SubscriptionOverride;
  windows: readonly QuotaForecastWindowRow[];
  primaryWindow: QuotaForecastWindowRow;
  tone: QuotaForecastTone;
  checkedAt?: string;
}

export interface BuildQuotaForecastItemsInput {
  snapshots: readonly UnifiedQuotaSnapshot[];
  accounts?: readonly QuotaForecastAccountMeta[];
  harnesses?: readonly QuotaForecastHarnessMeta[];
  gateways?: readonly QuotaForecastGatewayMeta[];
  adapterNames?: Readonly<Record<string, string>>;
  lookback?: QuotaForecastLookback;
  windowPolicy?: QuotaForecastWindowPolicy;
  nowMs?: number;
}

const WINDOW_ORDER: readonly string[] = ["5h", "7d", "30d", "1d", "1m"];

function windowOrderRank(key: string, kind?: QuotaConsumptionWindowKind): number {
  if (kind === "5h") return 0;
  if (kind === "7d") return 1;
  const lower = key.toLowerCase();
  for (let i = 0; i < WINDOW_ORDER.length; i += 1) {
    if (lower === WINDOW_ORDER[i] || lower.endsWith(`-${WINDOW_ORDER[i]}`) || lower.endsWith(`_${WINDOW_ORDER[i]}`)) {
      return i;
    }
  }
  return WINDOW_ORDER.length;
}

function resolveEngineDisplayName(
  targetId: string | undefined,
  adapterNames?: Readonly<Record<string, string>>,
): string | undefined {
  const key = targetId?.trim();
  if (!key) return undefined;
  const label = formatTargetDisplayLabel(key, adapterNames?.[key]);
  return label || undefined;
}

/**
 * Resolves the authoritative primary native harness ID for each `targetId`,
 * matching runtime `primaryNativeHarness` (excludes `nativeExtensions === false`,
 * prefers `id === targetId`, then lexicographically smallest ID).
 */
function resolvePrimaryNativeHarnessIds(
  harnesses: readonly QuotaForecastHarnessMeta[],
): ReadonlyMap<string, string> {
  const primary = new Map<string, string>();
  for (const row of harnesses) {
    if (!row?.id || row.nativeExtensions === false) continue;
    const targetId = row.targetId?.trim();
    if (!targetId) continue;
    const prev = primary.get(targetId);
    if (row.id === targetId) {
      primary.set(targetId, row.id);
    } else if (prev !== targetId && (!prev || row.id < prev)) {
      primary.set(targetId, row.id);
    }
  }
  return primary;
}

function formatBucketDisplayName(bucket: string): string {
  const lower = bucket.trim().toLowerCase();
  if (lower === "gemini") return "Gemini";
  if (lower === "claude") return "Claude";
  if (lower === "3p") return tr("shared.quotaForecast.bucket3p", "第三方");
  if (lower === "gpt" || lower === "openai") return "GPT";
  if (lower === "deepseek") return "DeepSeek";
  return bucket.trim().charAt(0).toUpperCase() + bucket.trim().slice(1);
}

function resolveScopeLabel(scope: QuotaScopeKind): string {
  if (scope === "gateway") return tr("shared.quotaForecast.scopeGateway", "网关");
  if (scope === "account") return tr("shared.quotaForecast.scopeAccount", "账号");
  return tr("shared.quotaForecast.scopeHarness", "引擎");
}

function resolveWindowTone(
  levelPercent: number | null,
  forecast: QuotaLinearForecastResult,
  status?: QuotaWindow["status"],
): QuotaForecastTone {
  if (
    forecast.status === "exhausted" ||
    status === "exhausted" ||
    (levelPercent !== null && levelPercent <= 0) ||
    (forecast.etaMs !== null && forecast.etaMs < 60 * 60_000)
  ) {
    return "error";
  }
  if (
    status === "low" ||
    (levelPercent !== null && levelPercent <= 20) ||
    (forecast.etaMs !== null && forecast.etaMs < 4 * 60 * 60_000)
  ) {
    return "warn";
  }
  return "ok";
}

function dedupeSnapshots(snapshots: readonly UnifiedQuotaSnapshot[]): UnifiedQuotaSnapshot[] {
  const byKey = new Map<string, UnifiedQuotaSnapshot>();
  for (const snap of snapshots) {
    if (!snap || !snap.scope || !snap.scopeId) continue;
    const key = quotaScopeKey({
      scope: snap.scope,
      id: snap.scopeId,
      ...(snap.bucket ? { bucket: snap.bucket } : {}),
    });
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, snap);
      continue;
    }
    const prevMs = Date.parse(prev.checkedAt || "");
    const nextMs = Date.parse(snap.checkedAt || "");
    if (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs)) {
      byKey.set(key, snap);
    } else if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs) || nextMs === prevMs) {
      const nextHasSub = Boolean(snap.subscriptionOverride || snap.subscriptionExpiresAt);
      const prevHasSub = Boolean(prev.subscriptionOverride || prev.subscriptionExpiresAt);
      if ((snap.sampleHistory && !prev.sampleHistory) || (nextHasSub && !prevHasSub)) {
        byKey.set(key, snap);
      }
    }
  }
  return [...byKey.values()];
}

function formatGroupPrefix(prefix: string): string {
  return prefix
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1).toLowerCase()))
    .join(" ");
}

function normalizeForecastPeriodLabel(win: QuotaWindow, omitBucketPrefix: boolean): string {
  const base = formatQuotaWindowLabel(win, { omitBucketPrefix }).trim();
  // Normalize hyphen/underscore-delimited period keys like "claude-5h" or MiniMax "text-5h" / "text-7d":
  // - Single-bucket cards drop the redundant prefix ("claude-5h" -> "5H").
  // - Multi-group / shared cards preserve the group label while uppercasing the cycle ("text-5h" -> "Text 5H").
  const delimitedMatch = /^([a-z0-9]+(?:[-_][a-z0-9]+)*)[-_](\d+(?:\.\d+)?[hdwm])$/i.exec(base);
  if (delimitedMatch) {
    const duration = delimitedMatch[2]!.toUpperCase();
    return omitBucketPrefix ? duration : `${formatGroupPrefix(delimitedMatch[1]!)} ${duration}`;
  }
  return base.replace(/(^|\s)(\d+(?:\.\d+)?)([hdwm])$/i, (_, pre: string, n: string, u: string) => `${pre}${n}${u.toUpperCase()}`);
}

function buildWindowRow(
  win: QuotaWindow,
  snapshot: UnifiedQuotaSnapshot,
  lookback: QuotaForecastLookback,
  nowMs: number,
  omitBucketPrefix: boolean,
): QuotaForecastWindowRow | null {
  const usedPct = windowUsedPercent(win);
  const remPctObj = windowRemainingPercent(win);
  const levelPercent = remPctObj ? remPctObj.clamped : null;
  const hasBalance = typeof win.remaining === "number" && Number.isFinite(win.remaining);
  if (levelPercent === null && !hasBalance && win.status !== "exhausted") return null;

  const periodLabel = normalizeForecastPeriodLabel(win, omitBucketPrefix);
  const levelText =
    levelPercent !== null
      ? `${periodLabel} ${formatQuotaPercent(levelPercent)}%`
      : hasBalance
        ? `${periodLabel} ${formatQuotaAmount(win.remaining, win.limit, win.unit) ?? String(win.remaining)}`
        : `${periodLabel} 0%`;

  const exhausted =
    win.status === "exhausted" ||
    (usedPct !== null && usedPct >= 100) ||
    (hasBalance && (win.remaining as number) <= 0);

  const seriesKey = quotaWindowSeriesKey(win);
  const series = snapshot.sampleHistory?.[seriesKey] ?? (win.bucket ? snapshot.sampleHistory?.[win.key] : undefined);
  const forecast = computeQuotaLinearForecast({
    series,
    ...(usedPct !== null ? { currentUsedPercent: usedPct } : {}),
    ...(hasBalance ? { currentRemaining: win.remaining } : {}),
    exhausted,
    resetElapsed: win.resetElapsed === true,
    resetsAt: win.resetsAt,
    lookback,
    nowMs,
    ...(win.unit ? { unit: win.unit } : {}),
  });

  const resetText = formatCompactResetSlot(win.resetsAt, nowMs, levelPercent);
  const windowKind = classifyQuotaConsumptionWindow(win, snapshot.source);
  const tone = resolveWindowTone(levelPercent, forecast, win.status);

  return {
    key: win.key,
    periodLabel,
    levelText,
    levelPercent,
    ...(windowKind ? { windowKind } : {}),
    forecast,
    resetText,
    ...(win.resetsAt ? { resetsAt: win.resetsAt } : {}),
    tone,
  };
}

function buildBalanceRow(
  snapshot: UnifiedQuotaSnapshot,
  lookback: QuotaForecastLookback,
  nowMs: number,
): QuotaForecastWindowRow | null {
  if (typeof snapshot.remaining !== "number" || !Number.isFinite(snapshot.remaining)) return null;
  const hasLimit = typeof snapshot.limit === "number" && Number.isFinite(snapshot.limit) && snapshot.limit > 0;
  const usedPct = hasLimit
    ? Math.max(0, Math.min(100, ((snapshot.limit! - snapshot.remaining) / snapshot.limit!) * 100))
    : undefined;
  const levelPercent = hasLimit ? Math.max(0, Math.min(100, (snapshot.remaining / snapshot.limit!) * 100)) : null;
  const exhausted = snapshot.state === "exhausted" || snapshot.remaining <= 0;
  const series = snapshot.sampleHistory?.[QUOTA_BALANCE_SERIES_KEY];

  const forecast = computeQuotaLinearForecast({
    series,
    currentRemaining: snapshot.remaining,
    exhausted,
    resetsAt: snapshot.resetsAt,
    lookback,
    nowMs,
    ...(snapshot.unit ? { unit: snapshot.unit } : {}),
  });

  const amountText = formatQuotaAmount(snapshot.remaining, snapshot.limit, snapshot.unit) ?? String(snapshot.remaining);
  const periodLabel = tr("shared.quotaForecast.balanceLabel", "额度余额");
  const resetText = formatCompactResetSlot(snapshot.resetsAt, nowMs, levelPercent);
  const tone = resolveWindowTone(levelPercent, forecast, snapshot.state === "exhausted" ? "exhausted" : snapshot.state === "low" ? "low" : undefined);

  return {
    key: QUOTA_BALANCE_SERIES_KEY,
    periodLabel,
    levelText: amountText,
    levelPercent,
    forecast,
    resetText,
    ...(snapshot.resetsAt ? { resetsAt: snapshot.resetsAt } : {}),
    tone,
  };
}

export function selectPrimaryForecastWindow(
  windows: readonly QuotaForecastWindowRow[],
  policy: QuotaForecastWindowPolicy = "auto",
): QuotaForecastWindowRow {
  if (windows.length <= 1) return windows[0]!;
  if (policy === "5h" || policy === "7d") {
    const matched = windows.find((row) => row.windowKind === policy);
    if (matched) return matched;
  }

  // "auto": prioritize earliest concrete depletion ETA; fallback to lowest water level, then canonical period order.
  let best = windows[0]!;
  for (let i = 1; i < windows.length; i += 1) {
    const cand = windows[i]!;
    const bestEta = best.forecast.etaMs;
    const candEta = cand.forecast.etaMs;
    if (candEta !== null && bestEta === null) {
      best = cand;
      continue;
    }
    if (candEta === null && bestEta !== null) {
      continue;
    }
    if (candEta !== null && bestEta !== null && candEta !== bestEta) {
      if (candEta < bestEta) best = cand;
      continue;
    }
    const bestPct = best.levelPercent ?? Number.POSITIVE_INFINITY;
    const candPct = cand.levelPercent ?? Number.POSITIVE_INFINITY;
    if (candPct !== bestPct) {
      if (candPct < bestPct) best = cand;
      continue;
    }
    if (windowOrderRank(cand.key, cand.windowKind) < windowOrderRank(best.key, best.windowKind)) {
      best = cand;
    }
  }
  return best;
}

function worstTone(rows: readonly QuotaForecastWindowRow[]): QuotaForecastTone {
  if (rows.some((r) => r.tone === "error")) return "error";
  if (rows.some((r) => r.tone === "warn")) return "warn";
  return "ok";
}

function resolveBaseName(
  snapshot: UnifiedQuotaSnapshot,
  harnessesById: ReadonlyMap<string, QuotaForecastHarnessMeta>,
  accountsById: ReadonlyMap<string, QuotaForecastAccountMeta>,
  gatewaysById: ReadonlyMap<string, QuotaForecastGatewayMeta>,
  adapterNames?: Readonly<Record<string, string>>,
): { fullName: string; capsuleName: string } {
  if (snapshot.scope === "gateway") {
    const gw = gatewaysById.get(snapshot.scopeId);
    const label = gw?.name?.trim() || gw?.label?.trim() || snapshot.planLabel?.trim() || snapshot.scopeId;
    return { fullName: label, capsuleName: label };
  }
  if (snapshot.scope === "harness") {
    const harness = harnessesById.get(snapshot.scopeId);
    const explicit = harness?.label?.trim() || harness?.name?.trim();
    const engine = resolveEngineDisplayName(harness?.targetId ?? snapshot.scopeId, adapterNames);
    const label = explicit || engine || snapshot.scopeId;
    return { fullName: label, capsuleName: label };
  }
  const acc = accountsById.get(snapshot.scopeId);
  const engine = resolveEngineDisplayName(acc?.targetId, adapterNames);
  if (acc?.isNative === true) {
    const nativeSlot = formatHarnessAccountDisplayLabel({ ...acc, isNative: true });
    const fullName = engine ? `${engine} (${nativeSlot})` : nativeSlot;
    return { fullName, capsuleName: engine || nativeSlot };
  }
  const accLabel = acc ? formatHarnessAccountDisplayLabel({ ...acc, isNative: undefined }) : undefined;
  if (accLabel && engine) {
    const alreadyContainsEngine = accLabel.toLowerCase().includes(engine.toLowerCase());
    const fullName = alreadyContainsEngine ? accLabel : `${engine} (${accLabel})`;
    return { fullName, capsuleName: fullName };
  }
  const fallback = accLabel || engine || snapshot.scopeId;
  return { fullName: fallback, capsuleName: fallback };
}

/**
 * Aggregates harness, account, and gateway snapshots into clean monitored forecast items:
 * - Deduplicates confirmed `isNative === true` mirror accounts ONLY when a primary native
 *   harness (`nativeExtensions !== false`) snapshot for that `targetId` is visibly present;
 * - Filters out `group`, `external`, and catalog-deleted gateway entries;
 * - Splits multi-bucket snapshots (e.g. Antigravity `gemini` / `claude` / `3p`) into independent items;
 * - Computes strictly linear burn rate and compact uppercase ETA for every window.
 */
export function buildQuotaForecastItems(input: BuildQuotaForecastItemsInput): QuotaForecastItem[] {
  const {
    snapshots,
    accounts = [],
    harnesses = [],
    gateways,
    adapterNames,
    lookback = DEFAULT_QUOTA_FORECAST_LOOKBACK,
    windowPolicy = "auto",
    nowMs = Date.now(),
  } = input;

  const harnessesById = new Map<string, QuotaForecastHarnessMeta>();
  for (const h of harnesses) {
    if (h?.id) harnessesById.set(h.id, h);
  }
  const accountsById = new Map<string, QuotaForecastAccountMeta>();
  for (const a of accounts) {
    if (a?.id) accountsById.set(a.id, a);
  }
  const hasGatewayCatalog = gateways !== undefined;
  const gatewaysById = new Map<string, QuotaForecastGatewayMeta>();
  for (const g of gateways ?? []) {
    if (g?.id) gatewaysById.set(g.id, g);
  }

  const deduped = dedupeSnapshots(snapshots);
  const primaryNativeByTarget = resolvePrimaryNativeHarnessIds(harnesses);

  // Project each eligible snapshot ONCE so primary-harness detection and row construction share
  // identical projected windows without duplicate work (BEAR-02).
  const projectedList: Array<{ raw: UnifiedQuotaSnapshot; projected: UnifiedQuotaSnapshot; periodic: QuotaWindow[]; visible: boolean }> = [];
  const visiblePrimaryHarnessTargets = new Set<string>();

  for (const raw of deduped) {
    if (raw.state === "unsupported" || raw.errorKind === "auth" || raw.errorKind === "retired") continue;
    const projected = projectQuotaSnapshot(raw, nowMs);
    const periodic = (projected.windows ?? []).filter((w) =>
      isPeriodicQuotaWindow(w, projected.source, projected.runtimeErrorBuckets),
    );
    const hasPeriodicVisible = periodic.some(
      (w) =>
        windowRemainingPercent(w) !== null ||
        (typeof w.remaining === "number" && Number.isFinite(w.remaining)) ||
        w.status === "exhausted",
    );
    const visible =
      hasPeriodicVisible || (typeof projected.remaining === "number" && Number.isFinite(projected.remaining));
    projectedList.push({ raw, projected, periodic, visible });

    if (raw.scope === "harness" && visible) {
      const meta = harnessesById.get(raw.scopeId);
      if (meta?.nativeExtensions === false) continue;
      const targetId = meta?.targetId?.trim();
      if (targetId) {
        const expectedPrimary = primaryNativeByTarget.get(targetId);
        if (!expectedPrimary || expectedPrimary === raw.scopeId) {
          visiblePrimaryHarnessTargets.add(targetId);
        }
      } else if (harnesses.length === 0) {
        // Fallback when caller did not supply a harness catalog at all (standalone unit tests).
        visiblePrimaryHarnessTargets.add(raw.scopeId);
      }
    }
  }

  const items: QuotaForecastItem[] = [];

  for (const { raw, projected, periodic: periodicWindows, visible } of projectedList) {
    if (!visible) continue;

    if (raw.scope === "gateway") {
      const gw = gatewaysById.get(raw.scopeId);
      // QF-B07: When an authoritative gateway catalog is supplied, drop snapshots for deleted/merged gateways
      // instead of falling back to raw machine IDs.
      if (hasGatewayCatalog && !gw) continue;
      if (gw?.entryKind === "group" || gw?.entryKind === "external") continue;
    }

    if (raw.scope === "account") {
      const acc = accountsById.get(raw.scopeId);
      if (acc?.lastAuthState === "logged-out" || acc?.enabled === false) continue;
      // QF-B05: Deduplicate ONLY accounts explicitly marked `isNative === true` (never guess from legacy
      // `native-*` managed account IDs), and ONLY when that targetId has a visible primary native harness.
      if (acc?.isNative === true) {
        const targetId = acc.targetId?.trim() || nativeHarnessAccountTargetId(raw.scopeId);
        if (targetId && visiblePrimaryHarnessTargets.has(targetId)) continue;
      }
    }

    const { fullName, capsuleName } = resolveBaseName(
      projected,
      harnessesById,
      accountsById,
      gatewaysById,
      adapterNames,
    );
    const scopeLabel = resolveScopeLabel(projected.scope);

    if (periodicWindows.length > 0) {
      const bucketNames = new Set<string>();
      let allHaveBuckets = true;
      for (const w of periodicWindows) {
        const b = w.bucket?.trim();
        if (!b) {
          allHaveBuckets = false;
          break;
        }
        bucketNames.add(b);
      }

      if (allHaveBuckets && bucketNames.size >= 2) {
        for (const bucket of bucketNames) {
          const bucketWins = periodicWindows.filter((w) => w.bucket?.trim() === bucket);
          const rows = bucketWins
            .map((w) => buildWindowRow(w, projected, lookback, nowMs, true))
            .filter((r): r is QuotaForecastWindowRow => r !== null)
            .sort((a, b) => windowOrderRank(a.key, a.windowKind) - windowOrderRank(b.key, b.windowKind));
          if (rows.length === 0) continue;

          const bucketDisplay = formatBucketDisplayName(bucket);
          const primaryWindow = selectPrimaryForecastWindow(rows, windowPolicy);
          items.push({
            id: quotaScopeKey({ scope: projected.scope, id: projected.scopeId, bucket }),
            scope: projected.scope,
            scopeId: projected.scopeId,
            bucket,
            name: `${fullName} · ${bucketDisplay}`,
            capsuleName: bucketDisplay,
            scopeLabel,
            ...(projected.planLabel ? { planLabel: projected.planLabel } : {}),
            ...(projected.subscriptionExpiresAt ? { subscriptionExpiresAt: projected.subscriptionExpiresAt } : {}),
            ...(projected.subscriptionOverride ? { subscriptionOverride: projected.subscriptionOverride } : {}),
            windows: rows,
            primaryWindow,
            tone: worstTone(rows),
            ...(projected.checkedAt ? { checkedAt: projected.checkedAt } : {}),
          });
        }
        continue;
      }

      const omitBucketPrefix = shouldOmitQuotaBucketPrefix(periodicWindows);
      const rows = periodicWindows
        .map((w) => buildWindowRow(w, projected, lookback, nowMs, omitBucketPrefix))
        .filter((r): r is QuotaForecastWindowRow => r !== null)
        .sort((a, b) => windowOrderRank(a.key, a.windowKind) - windowOrderRank(b.key, b.windowKind));
      if (rows.length === 0) continue;

      const primaryWindow = selectPrimaryForecastWindow(rows, windowPolicy);
      const bucketSuffix = projected.bucket?.trim();
      const itemName = bucketSuffix ? `${fullName} · ${formatBucketDisplayName(bucketSuffix)}` : fullName;
      const itemCapsule = bucketSuffix ? formatBucketDisplayName(bucketSuffix) : capsuleName;
      items.push({
        id: quotaScopeKey({
          scope: projected.scope,
          id: projected.scopeId,
          ...(bucketSuffix ? { bucket: bucketSuffix } : {}),
        }),
        scope: projected.scope,
        scopeId: projected.scopeId,
        ...(bucketSuffix ? { bucket: bucketSuffix } : {}),
        name: itemName,
        capsuleName: itemCapsule,
        scopeLabel,
        ...(projected.planLabel ? { planLabel: projected.planLabel } : {}),
        ...(projected.subscriptionExpiresAt ? { subscriptionExpiresAt: projected.subscriptionExpiresAt } : {}),
        ...(projected.subscriptionOverride ? { subscriptionOverride: projected.subscriptionOverride } : {}),
        windows: rows,
        primaryWindow,
        tone: worstTone(rows),
        ...(projected.checkedAt ? { checkedAt: projected.checkedAt } : {}),
      });
      continue;
    }

    const balanceRow = buildBalanceRow(projected, lookback, nowMs);
    if (!balanceRow) continue;

    items.push({
      id: quotaScopeKey({
        scope: projected.scope,
        id: projected.scopeId,
        ...(projected.bucket ? { bucket: projected.bucket } : {}),
      }),
      scope: projected.scope,
      scopeId: projected.scopeId,
      ...(projected.bucket ? { bucket: projected.bucket } : {}),
      name: fullName,
      capsuleName,
      scopeLabel,
      ...(projected.planLabel ? { planLabel: projected.planLabel } : {}),
      ...(projected.subscriptionExpiresAt ? { subscriptionExpiresAt: projected.subscriptionExpiresAt } : {}),
      ...(projected.subscriptionOverride ? { subscriptionOverride: projected.subscriptionOverride } : {}),
      windows: [balanceRow],
      primaryWindow: balanceRow,
      tone: balanceRow.tone,
      ...(projected.checkedAt ? { checkedAt: projected.checkedAt } : {}),
    });
  }

  // Disambiguate capsuleName if two split-bucket items from different accounts share the same short bucket label.
  const capsuleCounts = new Map<string, number>();
  for (const item of items) {
    capsuleCounts.set(item.capsuleName, (capsuleCounts.get(item.capsuleName) ?? 0) + 1);
  }
  const disambiguated = items.map((item) =>
    (capsuleCounts.get(item.capsuleName) ?? 0) > 1 ? { ...item, capsuleName: item.name } : item,
  );

  // Deterministic order: harness -> account -> gateway, then alphabetical by display name.
  const scopeRank: Record<QuotaScopeKind, number> = { harness: 0, account: 1, gateway: 2 };
  return disambiguated.sort(
    (a, b) =>
      scopeRank[a.scope] - scopeRank[b.scope] ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}
