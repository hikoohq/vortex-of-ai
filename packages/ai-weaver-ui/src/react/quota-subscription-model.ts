import {
  nativeHarnessAccountTargetId,
  resolveSubscriptionExpiry,
  UNOBSERVED_QUOTA_AT,
  type QuotaMetadata,
  type QuotaScopeKind,
  type ShellFocusPayload,
  type SubscriptionExpiry,
  type SubscriptionOverride,
  type SubscriptionRenewalMode,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { formatHarnessAccountDisplayLabel } from "./account-display.js";
import { formatTargetDisplayLabel } from "./readable-label.js";

export type SubscriptionVisualTone = "normal" | "expiring" | "expired";

export interface SubscriptionSubjectAccountMeta {
  id: string;
  targetId?: string;
  label?: string;
  enabled?: boolean;
  isNative?: boolean;
  lastAuthState?: string;
}

export interface SubscriptionSubjectHarnessMeta {
  id: string;
  targetId?: string;
  label?: string;
  name?: string;
  nativeExtensions?: boolean;
}

export interface SubscriptionSubjectGatewayMeta {
  id: string;
  name?: string;
  label?: string;
  entryKind?: string;
}

export interface SubscriptionExpirySubject {
  /** Canonical unique key `${scope}:${scopeId}` (bucket-free, mirror-deduplicated). */
  id: string;
  scope: QuotaScopeKind;
  scopeId: string;
  name: string;
  scopeLabel: string;
  planLabel?: string;
  targetId?: string;
  /** Associated harness ID for direct account-pool navigation when scope === "account". */
  harnessId?: string;
  subscriptionExpiresAt?: string;
  subscriptionOverride?: SubscriptionOverride;
  expiry: SubscriptionExpiry;
}

export interface BuildSubscriptionExpirySubjectsInput {
  snapshots: readonly UnifiedQuotaSnapshot[];
  accounts?: readonly SubscriptionSubjectAccountMeta[];
  harnesses?: readonly SubscriptionSubjectHarnessMeta[];
  gateways?: readonly SubscriptionSubjectGatewayMeta[];
  adapterNames?: Readonly<Record<string, string>>;
  /** When true, drops account snapshots absent from `accounts` (deleted accounts). */
  accountsLoaded?: boolean;
  /** When true, drops harness snapshots absent from `harnesses` (deleted harnesses). */
  harnessesLoaded?: boolean;
  nowMs?: number;
}

/**
 * Returns true when `checkedAt` is the epoch-0 placeholder (`1970-01-01T00:00:00.000Z`)
 * emitted for subscription-only snapshots that have no real quota observation yet.
 */
export function isUnobservedQuotaTimestamp(checkedAt?: string | null): boolean {
  if (!checkedAt) return false;
  if (checkedAt === UNOBSERVED_QUOTA_AT) return true;
  const ts = Date.parse(checkedAt);
  return Number.isFinite(ts) && ts <= 0;
}

/**
 * Compares subscription metadata fields between two snapshots so equal-`checkedAt`
 * subscription updates and clears are never swallowed by timestamp deduplication.
 */
export function hasSubscriptionMetadataChanged(
  prev?: Pick<QuotaMetadata, "subscriptionExpiresAt" | "subscriptionOverride" | "planLabel"> | null,
  next?: Pick<QuotaMetadata, "subscriptionExpiresAt" | "subscriptionOverride" | "planLabel"> | null,
): boolean {
  if ((prev?.subscriptionExpiresAt ?? "") !== (next?.subscriptionExpiresAt ?? "")) return true;
  if ((prev?.planLabel ?? "") !== (next?.planLabel ?? "")) return true;
  const prevOv = prev?.subscriptionOverride;
  const nextOv = next?.subscriptionOverride;
  if (Boolean(prevOv) !== Boolean(nextOv)) return true;
  if (prevOv && nextOv) {
    return prevOv.date !== nextOv.date || prevOv.renewalMode !== nextOv.renewalMode;
  }
  return false;
}

export function isValidCalendarDateInput(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

export function formatSubscriptionShortDate(isoDate: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(isoDate) ? isoDate.slice(5) : isoDate;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Formats an automatic ISO expiry timestamp as local `YYYY-MM-DD HH:mm[:ss]`. */
export function formatSubscriptionExpiryLocalTime(
  expiresAt: string,
  options?: { seconds?: boolean },
): string {
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return expiresAt;
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const includeSeconds = options?.seconds ?? /\d{2}:\d{2}:\d{2}/.test(expiresAt);
  return includeSeconds ? `${day} ${time}:${pad(date.getSeconds())}` : `${day} ${time}`;
}

/** Precise local timestamp for automatic expiries; date-only (no fabricated time) for manual overrides. */
export function formatSubscriptionExpiryDateText(
  expiry: SubscriptionExpiry,
  options?: { seconds?: boolean },
): string {
  return expiry.source === "auto" && expiry.expiresAt
    ? formatSubscriptionExpiryLocalTime(expiry.expiresAt, options)
    : expiry.date;
}

function formatPreciseSubscriptionExpiryLabel(
  remainingMs: number,
  date: string,
  variant: "full" | "compact" | "capsule",
  showShortDate: boolean,
): string {
  const elapsed = Math.abs(remainingMs);
  const minutes = Math.floor(elapsed / MINUTE_MS);
  const hours = Math.floor(elapsed / HOUR_MS);
  const days = Math.floor(elapsed / DAY_MS);
  let core: string;
  if (elapsed < MINUTE_MS) {
    core = remainingMs <= 0
      ? tr("shared.quotaSub.expiredJustNow", "刚刚过期")
      : tr("shared.quotaSub.dueSoon", "即将到期");
  } else if (remainingMs <= 0) {
    if (days >= 1) {
      core = variant === "capsule"
        ? tr("shared.quotaSub.capsuleExpired", "已过期{days}天", { days, count: days })
        : variant === "compact"
          ? tr("shared.quotaSub.expiredCompact", "过期 {days} 天", { days, count: days })
          : tr("shared.quotaSub.expiredDays", "已过期 {days} 天", { days, count: days });
    } else if (hours >= 1) {
      core = variant === "capsule"
        ? tr("shared.quotaSub.capsuleExpiredHours", "已过期{hours}小时", { hours, count: hours })
        : variant === "compact"
          ? tr("shared.quotaSub.expiredHoursCompact", "过期 {hours} 小时", { hours, count: hours })
          : tr("shared.quotaSub.expiredHours", "已过期 {hours} 小时", { hours, count: hours });
    } else {
      core = variant === "capsule"
        ? tr("shared.quotaSub.capsuleExpiredMinutes", "已过期{minutes}分钟", { minutes, count: minutes })
        : variant === "compact"
          ? tr("shared.quotaSub.expiredMinutesCompact", "过期 {minutes} 分钟", { minutes, count: minutes })
          : tr("shared.quotaSub.expiredMinutes", "已过期 {minutes} 分钟", { minutes, count: minutes });
    }
  } else if (days >= 1) {
    core = variant === "capsule"
      ? tr("shared.quotaSub.capsuleSoon", "{days}天后到期", { days, count: days })
      : variant === "compact"
        ? tr("shared.quotaSub.daysLeftCompact", "剩 {days} 天", { days, count: days })
        : tr("shared.quotaSub.daysLeft", "剩余 {days} 天到期", { days, count: days });
  } else if (hours >= 1) {
    core = variant === "capsule"
      ? tr("shared.quotaSub.capsuleHoursSoon", "{hours}小时后到期", { hours, count: hours })
      : variant === "compact"
        ? tr("shared.quotaSub.hoursLeftCompact", "剩 {hours} 小时", { hours, count: hours })
        : tr("shared.quotaSub.hoursLeft", "剩余 {hours} 小时到期", { hours, count: hours });
  } else {
    core = variant === "capsule"
      ? tr("shared.quotaSub.capsuleMinutesSoon", "{minutes}分钟后到期", { minutes, count: minutes })
      : variant === "compact"
        ? tr("shared.quotaSub.minutesLeftCompact", "剩 {minutes} 分钟", { minutes, count: minutes })
        : tr("shared.quotaSub.minutesLeft", "剩余 {minutes} 分钟到期", { minutes, count: minutes });
  }
  return showShortDate && variant !== "capsule" && remainingMs > 0
    ? `${core} · ${formatSubscriptionShortDate(date)}`
    : core;
}

export function formatSubscriptionExpiryLabel(
  expiry: SubscriptionExpiry,
  options: { variant?: "full" | "compact" | "capsule"; showShortDate?: boolean } = {},
): string {
  const { variant = "full", showShortDate = false } = options;
  if (expiry.remainingMs !== undefined) {
    return formatPreciseSubscriptionExpiryLabel(expiry.remainingMs, expiry.date, variant, showShortDate);
  }
  let core: string;
  if (expiry.daysRemaining < 0) {
    const overdue = Math.abs(expiry.daysRemaining);
    core =
      variant === "capsule"
        ? tr("shared.quotaSub.capsuleExpired", "已过期{days}天", { days: overdue, count: overdue })
        : variant === "compact"
          ? tr("shared.quotaSub.expiredCompact", "过期 {days} 天", { days: overdue, count: overdue })
          : tr("shared.quotaSub.expiredDays", "已过期 {days} 天", { days: overdue, count: overdue });
  } else if (expiry.daysRemaining === 0) {
    core =
      variant === "capsule"
        ? tr("shared.quotaSub.capsuleToday", "今天到期")
        : tr("shared.quotaSub.today", "今天到期");
  } else {
    core =
      variant === "capsule"
        ? tr("shared.quotaSub.capsuleSoon", "{days}天后到期", { days: expiry.daysRemaining, count: expiry.daysRemaining })
        : variant === "compact"
          ? tr("shared.quotaSub.daysLeftCompact", "剩 {days} 天", { days: expiry.daysRemaining, count: expiry.daysRemaining })
          : tr("shared.quotaSub.daysLeft", "剩余 {days} 天到期", { days: expiry.daysRemaining, count: expiry.daysRemaining });
  }
  if (showShortDate && variant !== "capsule" && expiry.daysRemaining > 0) {
    return `${core} · ${formatSubscriptionShortDate(expiry.date)}`;
  }
  return core;
}

export function formatSubscriptionExpiryTooltip(expiry: SubscriptionExpiry): string {
  const source =
    expiry.source === "manual"
      ? tr("shared.quotaSub.sourceManual", "手动设置")
      : tr("shared.quotaSub.sourceAuto", "自动读取");
  if (expiry.source === "auto" && expiry.expiresAt) {
    return tr("shared.quotaSub.tooltipDetailPrecise", "到期时间：{date} · {source}", {
      date: formatSubscriptionExpiryLocalTime(expiry.expiresAt),
      source,
    });
  }
  return expiry.renewalMode === "monthly"
    ? tr("shared.quotaSub.tooltipDetailMonthly", "到期日：{date} · {source} · 按月续期", {
        date: expiry.date,
        source,
      })
    : tr("shared.quotaSub.tooltipDetail", "到期日：{date} · {source}", {
        date: expiry.date,
        source,
      });
}

export function resolveSubscriptionEditorDefaults(
  meta: Pick<QuotaMetadata, "subscriptionExpiresAt" | "subscriptionOverride"> | null | undefined,
  nowMs = Date.now(),
): {
  date: string;
  renewalMode: SubscriptionRenewalMode;
  hasManualOverride: boolean;
  autoDate: string | null;
  autoDateTime: string | null;
  resolvedDate: string | null;
} {
  const resolved = resolveSubscriptionExpiry(meta, nowMs);
  const autoOnly = meta?.subscriptionExpiresAt
    ? resolveSubscriptionExpiry({ subscriptionExpiresAt: meta.subscriptionExpiresAt }, nowMs)
    : null;
  const hasManualOverride = Boolean(
    meta?.subscriptionOverride && isValidCalendarDateInput(meta.subscriptionOverride.date),
  );
  return {
    date: hasManualOverride
      ? meta!.subscriptionOverride!.date
      : (resolved?.date ?? ""),
    renewalMode: hasManualOverride ? meta!.subscriptionOverride!.renewalMode : "once",
    hasManualOverride,
    autoDate: autoOnly?.date ?? null,
    autoDateTime: autoOnly?.expiresAt ? formatSubscriptionExpiryLocalTime(autoOnly.expiresAt) : null,
    resolvedDate: resolved?.date ?? null,
  };
}

function resolvePrimaryNativeHarnessIds(
  harnesses: readonly SubscriptionSubjectHarnessMeta[],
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

function resolveAnyHarnessIdByTarget(
  harnesses: readonly SubscriptionSubjectHarnessMeta[],
): ReadonlyMap<string, string> {
  const byTarget = new Map<string, string>();
  for (const row of harnesses) {
    const targetId = row?.targetId?.trim();
    if (!row?.id || !targetId) continue;
    const prev = byTarget.get(targetId);
    if (row.id === targetId) {
      byTarget.set(targetId, row.id);
    } else if (prev !== targetId && (!prev || row.id < prev)) {
      byTarget.set(targetId, row.id);
    }
  }
  return byTarget;
}

function resolveScopeLabel(scope: QuotaScopeKind): string {
  if (scope === "gateway") return tr("shared.quotaForecast.scopeGateway", "网关");
  if (scope === "account") return tr("shared.quotaForecast.scopeAccount", "账号");
  return tr("shared.quotaForecast.scopeHarness", "引擎");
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

function resolveSubjectDisplayName(
  scope: QuotaScopeKind,
  scopeId: string,
  planLabel: string | undefined,
  harnessesById: ReadonlyMap<string, SubscriptionSubjectHarnessMeta>,
  accountsById: ReadonlyMap<string, SubscriptionSubjectAccountMeta>,
  gatewaysById: ReadonlyMap<string, SubscriptionSubjectGatewayMeta>,
  adapterNames?: Readonly<Record<string, string>>,
): { name: string; targetId?: string } {
  if (scope === "gateway") {
    const gw = gatewaysById.get(scopeId);
    const label = gw?.name?.trim() || gw?.label?.trim() || planLabel?.trim() || scopeId;
    return { name: label };
  }
  if (scope === "harness") {
    const harness = harnessesById.get(scopeId);
    const explicit = harness?.label?.trim() || harness?.name?.trim();
    const engine = resolveEngineDisplayName(harness?.targetId ?? scopeId, adapterNames);
    return {
      name: explicit || engine || scopeId,
      ...(harness?.targetId ? { targetId: harness.targetId } : {}),
    };
  }
  const acc = accountsById.get(scopeId);
  const engine = resolveEngineDisplayName(acc?.targetId, adapterNames);
  if (acc?.isNative === true) {
    const nativeSlot = formatHarnessAccountDisplayLabel({ ...acc, isNative: true });
    return {
      name: engine ? `${engine} (${nativeSlot})` : nativeSlot,
      ...(acc.targetId ? { targetId: acc.targetId } : {}),
    };
  }
  const accLabel = acc ? formatHarnessAccountDisplayLabel({ ...acc, isNative: undefined }) : undefined;
  if (accLabel && engine) {
    const alreadyContainsEngine = accLabel.toLowerCase().includes(engine.toLowerCase());
    return {
      name: alreadyContainsEngine ? accLabel : `${engine} (${accLabel})`,
      ...(acc?.targetId ? { targetId: acc.targetId } : {}),
    };
  }
  return {
    name: accLabel || engine || scopeId,
    ...(acc?.targetId ? { targetId: acc.targetId } : {}),
  };
}

interface MergedSubjectRecord {
  scope: QuotaScopeKind;
  scopeId: string;
  checkedAtMs: number;
  planLabel?: string;
  subscriptionExpiresAt?: string;
  subscriptionOverride?: SubscriptionOverride;
}

function mergeSubscriptionRecord(
  prev: MergedSubjectRecord | undefined,
  scope: QuotaScopeKind,
  scopeId: string,
  snap: UnifiedQuotaSnapshot,
): MergedSubjectRecord {
  const nextMs = Date.parse(snap.checkedAt || "");
  const safeNextMs = Number.isFinite(nextMs) ? nextMs : -1;
  if (!prev) {
    return {
      scope,
      scopeId,
      checkedAtMs: safeNextMs,
      ...(snap.planLabel ? { planLabel: snap.planLabel } : {}),
      ...(snap.subscriptionExpiresAt ? { subscriptionExpiresAt: snap.subscriptionExpiresAt } : {}),
      ...(snap.subscriptionOverride ? { subscriptionOverride: snap.subscriptionOverride } : {}),
    };
  }
  const preferNext = safeNextMs > prev.checkedAtMs;
  const planLabel = preferNext
    ? (snap.planLabel ?? prev.planLabel)
    : (prev.planLabel ?? snap.planLabel);
  const subscriptionExpiresAt = preferNext
    ? (snap.subscriptionExpiresAt ?? prev.subscriptionExpiresAt)
    : (prev.subscriptionExpiresAt ?? snap.subscriptionExpiresAt);
  const subscriptionOverride = preferNext
    ? (snap.subscriptionOverride ?? prev.subscriptionOverride)
    : (prev.subscriptionOverride ?? snap.subscriptionOverride);
  return {
    scope,
    scopeId,
    checkedAtMs: Math.max(prev.checkedAtMs, safeNextMs),
    ...(planLabel ? { planLabel } : {}),
    ...(subscriptionExpiresAt ? { subscriptionExpiresAt } : {}),
    ...(subscriptionOverride ? { subscriptionOverride } : {}),
  };
}

/**
 * Builds deduplicated, active-only subscription expiry subjects across harnesses,
 * accounts, and gateways:
 * - Includes subjects with no quota metrics (`UNOBSERVED_QUOTA_AT` / `state: "unknown"`).
 * - Filters out disabled/logged-out accounts, group/external gateways, and deleted catalog entries.
 * - Collapses multi-bucket snapshots and `isNative` mirror accounts into a single subject.
 */
export function buildSubscriptionExpirySubjects(
  input: BuildSubscriptionExpirySubjectsInput,
): SubscriptionExpirySubject[] {
  const {
    snapshots,
    accounts = [],
    harnesses = [],
    gateways,
    adapterNames,
    accountsLoaded = false,
    harnessesLoaded = false,
    nowMs = Date.now(),
  } = input;

  const harnessesById = new Map<string, SubscriptionSubjectHarnessMeta>();
  for (const h of harnesses) {
    if (h?.id) harnessesById.set(h.id, h);
  }
  const accountsById = new Map<string, SubscriptionSubjectAccountMeta>();
  const nativeAccountByTarget = new Map<string, SubscriptionSubjectAccountMeta>();
  for (const a of accounts) {
    if (!a?.id) continue;
    accountsById.set(a.id, a);
    const nativeTargetId = a.isNative === true
      ? (a.targetId?.trim() || nativeHarnessAccountTargetId(a.id))
      : nativeHarnessAccountTargetId(a.id);
    if (nativeTargetId && !nativeAccountByTarget.has(nativeTargetId)) {
      nativeAccountByTarget.set(nativeTargetId, a);
    }
  }
  const hasGatewayCatalog = gateways !== undefined;
  const gatewaysById = new Map<string, SubscriptionSubjectGatewayMeta>();
  for (const g of gateways ?? []) {
    if (g?.id) gatewaysById.set(g.id, g);
  }

  const primaryNativeByTarget = resolvePrimaryNativeHarnessIds(harnesses);
  const anyHarnessByTarget = resolveAnyHarnessIdByTarget(harnesses);
  const harnessTargetsInSnapshots = new Set<string>();
  for (const snap of snapshots) {
    if (snap?.scope !== "harness" || !snap.scopeId) continue;
    if (harnessesLoaded && !harnessesById.has(snap.scopeId)) continue;
    const meta = harnessesById.get(snap.scopeId);
    if (meta?.nativeExtensions === false) continue;
    const tId = meta?.targetId?.trim() || (harnesses.length === 0 ? snap.scopeId : "");
    if (!tId) continue;
    const nativeAcc = nativeAccountByTarget.get(tId);
    if (nativeAcc && (nativeAcc.enabled === false || nativeAcc.lastAuthState === "logged-out")) continue;
    harnessTargetsInSnapshots.add(tId);
  }

  const merged = new Map<string, MergedSubjectRecord>();

  for (const snap of snapshots) {
    if (!snap || !snap.scope || !snap.scopeId) continue;
    if (!snap.subscriptionExpiresAt && !snap.subscriptionOverride) continue;

    let canonicalScope: QuotaScopeKind = snap.scope;
    let canonicalId = snap.scopeId;
    let effectiveSnap = snap;

    if (snap.scope === "gateway") {
      const gw = gatewaysById.get(snap.scopeId);
      if (hasGatewayCatalog && !gw) continue;
      if (gw?.entryKind === "external") continue;
      if (gw?.entryKind === "group") {
        // Deduplicate inherited representative-route expiry; retain only the group's own manual override.
        if (!snap.subscriptionOverride) continue;
        if (snap.subscriptionExpiresAt) {
          effectiveSnap = { ...snap, subscriptionExpiresAt: undefined };
        }
      }
    } else if (snap.scope === "harness") {
      if (harnessesLoaded && !harnessesById.has(snap.scopeId)) continue;
      const harness = harnessesById.get(snap.scopeId);
      if (harness?.nativeExtensions !== false) {
        const targetId = harness?.targetId?.trim() || (harnesses.length === 0 ? snap.scopeId : "");
        const nativeAcc = targetId ? nativeAccountByTarget.get(targetId) : undefined;
        if (nativeAcc && (nativeAcc.enabled === false || nativeAcc.lastAuthState === "logged-out")) continue;
      }
    } else if (snap.scope === "account") {
      const acc = accountsById.get(snap.scopeId);
      if (accountsLoaded && !acc) continue;
      if (acc?.enabled === false || acc?.lastAuthState === "logged-out") continue;
      const nativeTargetFromId = nativeHarnessAccountTargetId(snap.scopeId);
      if (acc?.isNative === true || (!acc && Boolean(nativeTargetFromId))) {
        const targetId = acc?.targetId?.trim() || nativeTargetFromId;
        const primaryHarnessId = targetId ? primaryNativeByTarget.get(targetId) : undefined;
        if (primaryHarnessId) {
          canonicalScope = "harness";
          canonicalId = primaryHarnessId;
        } else if (harnesses.length === 0 && targetId && harnessTargetsInSnapshots.has(targetId)) {
          canonicalScope = "harness";
          canonicalId = targetId;
        }
      }
    }

    const key = `${canonicalScope}:${canonicalId}`;
    merged.set(key, mergeSubscriptionRecord(merged.get(key), canonicalScope, canonicalId, effectiveSnap));
  }

  const out: SubscriptionExpirySubject[] = [];
  for (const [id, rec] of merged) {
    const expiry = resolveSubscriptionExpiry(rec, nowMs);
    if (!expiry) continue;
    const { name, targetId } = resolveSubjectDisplayName(
      rec.scope,
      rec.scopeId,
      rec.planLabel,
      harnessesById,
      accountsById,
      gatewaysById,
      adapterNames,
    );
    const linkedHarnessId =
      rec.scope === "account" && targetId
        ? (primaryNativeByTarget.get(targetId) ?? anyHarnessByTarget.get(targetId))
        : undefined;
    out.push({
      id,
      scope: rec.scope,
      scopeId: rec.scopeId,
      name,
      scopeLabel: resolveScopeLabel(rec.scope),
      ...(rec.planLabel ? { planLabel: rec.planLabel } : {}),
      ...(targetId ? { targetId } : {}),
      ...(linkedHarnessId ? { harnessId: linkedHarnessId } : {}),
      ...(rec.subscriptionExpiresAt ? { subscriptionExpiresAt: rec.subscriptionExpiresAt } : {}),
      ...(rec.subscriptionOverride ? { subscriptionOverride: rec.subscriptionOverride } : {}),
      expiry,
    });
  }

  const scopeRank: Record<QuotaScopeKind, number> = { harness: 0, account: 1, gateway: 2 };
  return out.sort(
    (a, b) =>
      scopeRank[a.scope] - scopeRank[b.scope] ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Selects active subjects whose subscription is expiring (<=3 days) or expired (<0 days),
 * sorted most urgent first (most overdue -> due today -> 1d -> 2d -> 3d).
 */
export function selectUrgentSubscriptionSubjects(
  subjects: readonly SubscriptionExpirySubject[],
): SubscriptionExpirySubject[] {
  const remainingMs = (expiry: SubscriptionExpiry) =>
    expiry.remainingMs ?? expiry.daysRemaining * DAY_MS;
  const statusRank = (expiry: SubscriptionExpiry) => (expiry.status === "expired" ? 0 : 1);
  return subjects
    .filter((s) => s.expiry.status === "expired" || s.expiry.status === "expiring")
    .sort(
      (a, b) =>
        statusRank(a.expiry) - statusRank(b.expiry) ||
        remainingMs(a.expiry) - remainingMs(b.expiry) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * Formats the compact top-bar urgent badge label without overflowing or colliding
 * with core capsule text.
 */
export function formatUrgentSubscriptionBadgeText(
  urgent: readonly SubscriptionExpirySubject[],
): string {
  const first = urgent[0];
  if (!first) return "";
  const head = formatSubscriptionExpiryLabel(first.expiry, { variant: "capsule" });
  return urgent.length > 1 ? `${head} +${urgent.length - 1}` : head;
}

/**
 * Builds the canonical `shell.navigate` target to locate a subscription subject
 * in its owning management screen (matching `notifications.ts` navigation targets).
 */
export function resolveSubscriptionNavigateTarget(
  subject: Pick<SubscriptionExpirySubject, "scope" | "scopeId" | "harnessId">,
): ShellFocusPayload {
  if (subject.scope === "gateway") {
    return {
      pageId: "plugin-hikoo-gate-of-ai",
      tab: "providers",
      itemId: subject.scopeId,
    };
  }
  if (subject.scope === "harness") {
    return {
      pageId: "plugin-hikoo-path-of-ai",
      itemId: subject.scopeId,
    };
  }
  if (subject.harnessId) {
    return {
      pageId: "plugin-hikoo-path-of-ai",
      itemId: subject.harnessId,
      tab: "accounts",
    };
  }
  return {
    pageId: "written-usage",
    section: "usage",
  };
}
