import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  classifyQuotaState,
  primaryQuotaWindowKey,
  projectQuotaSnapshot,
  type QuotaScopeKind,
  type QuotaUnit,
  type QuotaWindow,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button, StatusBadge } from "./controls.js";
import {
  isFreshValidQuotaSnapshot,
  type AutoRefreshSnapshotLike,
} from "./quota-components/auto-refresh-scheduler.js";
import {
  formatQuotaWindowLabel,
  stripQuotaWindowBucketPrefix,
} from "./quota-window-labels.js";

const PAID_FULL_WINDOW_MESSAGE = "订阅窗口已满，当前消耗付费积分";
const MAX_EXPIRY_TIMER_MS = 24 * 60 * 60 * 1000;
const LOCAL_RESET_TICK_MS = 30_000;
export const MIN_REFRESH_SPIN_MS = 650;
export const REFRESH_FEEDBACK_HOLD_MS = 1000;
const BARE_ADAPTER_RATE_LIMIT_RE =
  /^([A-Za-z0-9._-]+(?:\s+[A-Za-z0-9._-]+)*)\s*触发限流(?:[（(](?:HTTP\s*)?429[）)])?$/i;
const BARE_GENERIC_RATE_LIMIT_RE =
  /^(?:触发限流(?:[（(](?:HTTP\s*)?429[）)])?|(?:HTTP\s*)?429|rate[\s_-]?limit(?:ed| exceeded)?|too many requests)$/i;

export type QuotaErrorKindDisplay = NonNullable<UnifiedQuotaSnapshot["errorKind"]>;
export type QuotaBurnRateDisplay = NonNullable<UnifiedQuotaSnapshot["burnRate"]>;
export type QuotaBalanceBreakdownItem = NonNullable<UnifiedQuotaSnapshot["balanceBreakdown"]>[number];
export type QuotaWindowDisplay = QuotaWindow;
export type QuotaSnapshotDisplay = UnifiedQuotaSnapshot;

export interface GroupedQuotaWindow {
  id: string;
  key: string;
  label: string;
  /** Canonical label with the full bucket prefix, used by hover tooltips and titles. */
  fullLabel: string;
  group?: string;
  bucket?: string;
  remainingPct: number | null;
  rawRemainingPct: number | null;
  outOfRange: boolean;
  usedPercent: number | null;
  remaining?: number;
  limit?: number;
  unit?: QuotaUnit;
  resetsAt?: string;
  resetElapsed?: boolean;
  tone: "ok" | "warn" | "error";
  sharedModels: string[];
  memberCount: number;
}

export interface QuotaOverlayEntry {
  seq: number;
  snapshot: UnifiedQuotaSnapshot | null;
  accountFingerprint?: string;
}

export interface QuotaOverlayTracker {
  seq: number;
  entries: Map<string, QuotaOverlayEntry>;
}

export function createQuotaOverlayTracker(): QuotaOverlayTracker {
  return { seq: 0, entries: new Map() };
}

function quotaOverlayKey(scope: QuotaScopeKind, scopeId: string, bucket?: string): string {
  const b = bucket?.trim();
  return b ? `${scope}:${scopeId}:${b}` : `${scope}:${scopeId}`;
}

function normalizedFingerprint(snapshot: UnifiedQuotaSnapshot | null | undefined): string | undefined {
  const fp = snapshot?.accountFingerprint?.trim();
  return fp ? fp : undefined;
}

function hasMismatchedFingerprint(
  overlay: Pick<QuotaOverlayEntry, "snapshot" | "accountFingerprint">,
  listSnapshot: UnifiedQuotaSnapshot | null | undefined,
): boolean {
  const overlayFp = overlay.accountFingerprint ?? normalizedFingerprint(overlay.snapshot);
  const listFp = normalizedFingerprint(listSnapshot);
  return Boolean(overlayFp && listFp && overlayFp !== listFp);
}

export function isObservationInvalidatedSnapshot(
  snapshot: UnifiedQuotaSnapshot | null | undefined,
): boolean {
  return Boolean(
    snapshot &&
      (snapshot as UnifiedQuotaSnapshot & { observationInvalidated?: boolean })
        .observationInvalidated === true,
  );
}

function isOverlayFresher(
  overlay: Pick<QuotaOverlayEntry, "snapshot" | "accountFingerprint">,
  listSnapshot: UnifiedQuotaSnapshot | null | undefined,
): boolean {
  if (overlay.snapshot === null || !listSnapshot) return true;
  if (isObservationInvalidatedSnapshot(overlay.snapshot)) return true;
  if (hasMismatchedFingerprint(overlay, listSnapshot)) return false;
  const overlayMs = Date.parse(overlay.snapshot.checkedAt);
  const listMs = Date.parse(listSnapshot.checkedAt);
  if (Number.isNaN(overlayMs) || Number.isNaN(listMs)) return true;
  return overlayMs >= listMs;
}

export function recordQuotaOverlay(
  tracker: QuotaOverlayTracker,
  scope: QuotaScopeKind,
  scopeId: string,
  snapshot: UnifiedQuotaSnapshot | null,
  bucket?: string,
): boolean {
  const key = quotaOverlayKey(scope, scopeId, bucket ?? snapshot?.bucket);
  const existing = tracker.entries.get(key);
  if (
    snapshot !== null &&
    !isObservationInvalidatedSnapshot(snapshot) &&
    existing?.snapshot &&
    !hasMismatchedFingerprint(existing, snapshot)
  ) {
    const existingMs = Date.parse(existing.snapshot.checkedAt);
    const nextMs = Date.parse(snapshot.checkedAt);
    if (!Number.isNaN(existingMs) && !Number.isNaN(nextMs) && nextMs < existingMs) {
      return false;
    }
  }
  const accountFingerprint = normalizedFingerprint(snapshot);
  tracker.entries.set(key, {
    seq: ++tracker.seq,
    snapshot,
    ...(accountFingerprint ? { accountFingerprint } : {}),
  });
  return true;
}

export function resolveFreshQuota(
  tracker: QuotaOverlayTracker,
  sinceSeq: number,
  scope: QuotaScopeKind,
  scopeId: string,
  listSnapshot: UnifiedQuotaSnapshot | null | undefined,
  bucket?: string,
): UnifiedQuotaSnapshot | null {
  const key = quotaOverlayKey(scope, scopeId, bucket ?? listSnapshot?.bucket);
  const entry = tracker.entries.get(key);
  if (!entry) return listSnapshot ?? null;
  if (entry.snapshot && listSnapshot && hasMismatchedFingerprint(entry, listSnapshot)) {
    if (entry.seq <= sinceSeq) {
      tracker.entries.delete(key);
      return listSnapshot;
    }
    return entry.snapshot;
  }
  if (entry.seq > sinceSeq) {
    return isOverlayFresher(entry, listSnapshot) ? entry.snapshot : (listSnapshot ?? null);
  }
  if (entry.snapshot && listSnapshot) {
    const overlayMs = Date.parse(entry.snapshot.checkedAt);
    const listMs = Date.parse(listSnapshot.checkedAt);
    if (!Number.isNaN(overlayMs) && !Number.isNaN(listMs) && overlayMs > listMs) {
      return entry.snapshot;
    }
  }
  return listSnapshot ?? null;
}

export function mergeQuotaOverlayList(
  items: readonly UnifiedQuotaSnapshot[],
  tracker: QuotaOverlayTracker,
  sinceSeq: number,
  scope: QuotaScopeKind,
): UnifiedQuotaSnapshot[] {
  const out: UnifiedQuotaSnapshot[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.scope !== scope) continue;
    const itemKey = item.bucket?.trim() ? `${item.scopeId}:${item.bucket.trim()}` : item.scopeId;
    seen.add(itemKey);
    const merged = resolveFreshQuota(tracker, sinceSeq, scope, item.scopeId, item, item.bucket);
    if (merged) out.push(merged);
  }
  const prefix = `${scope}:`;
  for (const [key, entry] of tracker.entries) {
    if (!key.startsWith(prefix) || entry.seq <= sinceSeq || !entry.snapshot) continue;
    const suffix = key.slice(prefix.length);
    if (!seen.has(suffix)) out.push(entry.snapshot);
  }
  return out;
}

/**
 * Pure display-layer projection delegating to the canonical `projectQuotaSnapshot`
 * from `@hikoo-core/ai-law-contracts` (preserves expired periodic windows as reset/full,
 * scopes multi-group state to `group === "text"` when present, clears stale `paidCreditsFallback`
 * & expired `rateLimited` flags, and expires runtime-error 429 cooldowns).
 */
export function projectQuotaForDisplay(
  quota?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): UnifiedQuotaSnapshot | null {
  if (!quota || quota.state === "unsupported") return quota ?? null;
  return projectQuotaSnapshot(quota, nowMs);
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function formatQuotaPercent(pct: number): string {
  const clamped = clampPct(pct);
  if (clamped >= 100) return "100";
  if (clamped <= 0) return "0";
  const rounded1 = Math.round(clamped * 10) / 10;
  const safe =
    (clamped < 100 && rounded1 >= 100) || (clamped < 80 && rounded1 >= 80)
      ? Math.floor(clamped * 10) / 10
      : rounded1;
  return Number.isInteger(safe) ? String(safe) : safe.toFixed(1);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value) >= 100 || Number.isInteger(value)) return String(Math.round(value));
  return Number(value.toFixed(2)).toString();
}

export function windowUsedPercent(win: QuotaWindow): number | null {
  if (typeof win.remaining === "number" && Number.isFinite(win.remaining) && typeof win.limit === "number" && Number.isFinite(win.limit) && win.limit > 0) {
    return clampPct(((win.limit - win.remaining) / win.limit) * 100);
  }
  if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
    return clampPct(win.usedPercent);
  }
  return null;
}

function windowTone(win: QuotaWindow): "ok" | "warn" | "error" {
  const state = classifyQuotaState({ windows: [win] });
  if (state === "exhausted") return "error";
  if (state === "low") return "warn";
  return "ok";
}

export function formatQuotaMessage(quota: UnifiedQuotaSnapshot): string | null {
  const raw = quota.message?.trim();
  if (!raw) return null;
  if (raw === PAID_FULL_WINDOW_MESSAGE) {
    return tr("shared.quota.paidCreditsFallback", PAID_FULL_WINDOW_MESSAGE);
  }
  if (quota.source === "runtime-error") {
    const adapterMatch = raw.match(BARE_ADAPTER_RATE_LIMIT_RE);
    if (adapterMatch) {
      return tr("shared.quota.rateLimitedBy", "{name} 触发限流（429）", { name: adapterMatch[1] });
    }
    if (BARE_GENERIC_RATE_LIMIT_RE.test(raw)) {
      return tr("shared.quota.rateLimited", "触发限流（HTTP 429）");
    }
  }
  return raw;
}

export function formatQuotaAmount(remaining?: number, limit?: number, unit?: QuotaUnit): string | null {
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;
  const remText = formatNumber(remaining);
  const limText = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? formatNumber(limit) : null;
  if (unit === "usd") return limText ? `$${remText} / $${limText}` : `$${remText}`;
  if (unit === "cny") return limText ? `¥${remText} / ¥${limText}` : `¥${remText}`;
  if (unit === "credits") {
    return limText
      ? tr("shared.quota.unit.creditsOf", "{rem} / {lim} 积分", { rem: remText, lim: limText })
      : tr("shared.quota.unit.credits", "{val} 积分", { val: remText });
  }
  if (unit === "requests") {
    return limText
      ? tr("shared.quota.unit.requestsOf", "{rem} / {lim} 次", { rem: remText, lim: limText })
      : tr("shared.quota.unit.requests", "{val} 次", { val: remText });
  }
  if (unit === "tokens") {
    return limText
      ? `${remText} / ${limText} tokens`
      : `${remText} tokens`;
  }
  if (unit === "percent") return `${remText}%`;
  return limText ? `${remText} / ${limText}` : remText;
}

export function formatQuotaReset(
  resetsAt?: string,
  locale?: string,
  nowMs = Date.now(),
  kind: "reset" | "retry" = "reset",
): string | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt);
  if (Number.isNaN(ms) || ms <= nowMs) return null;
  const diffMins = Math.max(1, Math.ceil((ms - nowMs) / 60_000));
  if (diffMins < 60) {
    return kind === "retry"
      ? tr("shared.quota.retryMin", "{min} 分钟后可重试", { min: diffMins })
      : tr("shared.quota.resetMin", "{min} 分钟后重置", { min: diffMins });
  }
  if (diffMins < 24 * 60) {
    const h = Math.floor(diffMins / 60);
    const m = diffMins % 60;
    if (kind === "retry") {
      return m === 0
        ? tr("shared.quota.retryHour", "{h} 小时后可重试", { h })
        : tr("shared.quota.retryHourMin", "{h} 小时 {m} 分后可重试", { h, m });
    }
    return m === 0
      ? tr("shared.quota.resetHour", "{h} 小时后重置", { h })
      : tr("shared.quota.resetHourMin", "{h} 小时 {m} 分后重置", { h, m });
  }
  let formatted: string;
  try {
    formatted = new Intl.DateTimeFormat(locale || "zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    formatted = new Date(ms).toLocaleString();
  }
  return kind === "retry"
    ? tr("shared.quota.retryAt", "可重试：{time}", { time: formatted })
    : tr("shared.quota.resetAt", "重置：{time}", { time: formatted });
}

export function isSafeHttpsUrl(raw?: string | null): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/**
 * Honest copy for a quota refresh that did not yield a fresh snapshot:
 * only claim the previous cache was kept when the caller actually has one.
 */
export function formatQuotaRefreshFallback(
  hasCachedSnapshot: boolean,
  scope: "harnessAccounts" | "harness" | "identity",
): { tone: "warn"; text: string } {
  const fallbackKey =
    scope === "harnessAccounts"
      ? "shared.harnessAccounts.quotaRefreshFallback"
      : scope === "harness"
        ? "shared.harness.quotaRefreshFallback"
        : "shared.identity.quotaRefreshFallback";
  const noCacheKey =
    scope === "harnessAccounts"
      ? "shared.harnessAccounts.quotaRefreshNoCache"
      : scope === "harness"
        ? "shared.harness.quotaRefreshNoCache"
        : "shared.identity.quotaRefreshNoCache";
  return {
    tone: "warn",
    text: hasCachedSnapshot
      ? tr(fallbackKey, "未取得最新额度，已保留上次缓存。")
      : tr(noCacheKey, "暂未获取到额度记录，请发起一次对话或稍后再试。"),
  };
}

export function middleTruncateText(value: string, maxLen = 38): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLen || maxLen < 7) return trimmed;
  const head = Math.ceil((maxLen - 1) * 0.56);
  const tail = maxLen - 1 - head;
  return `${trimmed.slice(0, head)}…${trimmed.slice(trimmed.length - tail)}`;
}

export function windowRemainingPercent(
  win: QuotaWindowDisplay,
): { clamped: number; raw: number; outOfRange: boolean } | null {
  let raw: number | null = null;
  if (
    typeof win.remaining === "number" &&
    Number.isFinite(win.remaining) &&
    typeof win.limit === "number" &&
    Number.isFinite(win.limit) &&
    win.limit > 0
  ) {
    raw = (win.remaining / win.limit) * 100;
  } else if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
    raw = 100 - win.usedPercent;
  }
  if (raw === null || !Number.isFinite(raw)) return null;
  const clamped = clampPct(raw);
  return { clamped, raw, outOfRange: raw < 0 || raw > 100 };
}

export function formatCompactResetSlot(
  resetsAt?: string,
  nowMs = Date.now(),
  remainingPct?: number | null,
): string | null {
  if (!resetsAt) return null;
  // Auto-hide placeholder countdown when window is 100% full (unused).
  if (typeof remainingPct === "number" && Number.isFinite(remainingPct) && remainingPct >= 100) {
    return null;
  }
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec < 60) return tr("shared.quota.resetSoonShort", "即将");
  const totalMin = Math.ceil(diffSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return `${totalHours}h${String(remMin).padStart(2, "0")}m`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return `${days}d${String(remHours).padStart(2, "0")}h`;
}

export function formatExactTimestamp(checkedAt?: string, locale?: string): string | null {
  if (!checkedAt) return null;
  const ts = Date.parse(checkedAt);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  try {
    return new Intl.DateTimeFormat(locale || "zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

export function formatFreshnessAgo(checkedAt?: string, nowMs = Date.now()): string | null {
  if (!checkedAt) return null;
  const ts = Date.parse(checkedAt);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const diffMs = Math.max(0, nowMs - ts);
  if (diffMs < 60_000) return tr("shared.quota.freshJustNow", "刚刚更新");
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return tr("shared.quota.freshMin", "{min} 分钟前更新", { min: mins });
  const hours = Math.floor(mins / 60);
  return tr("shared.quota.freshHour", "{h} 小时前更新", { h: hours });
}

export function formatBurnRateHint(
  burnRate?: QuotaBurnRateDisplay | null,
  nowMs = Date.now(),
): string | null {
  if (!burnRate || (burnRate.confidence !== "medium" && burnRate.confidence !== "high")) return null;
  if (!burnRate.projectedExhaustedAt) return null;
  const eta = formatCompactResetSlot(burnRate.projectedExhaustedAt, nowMs, 50);
  if (!eta) return null;
  return tr("shared.quota.burnRateHint", "按近期速率预计 {eta} 后触顶（参考）", { eta });
}

export function formatCurrencyAmountIntl(
  amount: number,
  unit?: QuotaUnit,
  locale?: string,
): string {
  if (!Number.isFinite(amount)) return "0";
  const resolvedLocale = locale || "zh-CN";
  if (unit === "usd" || unit === "cny") {
    const abs = Math.abs(amount);
    const maxDigits = abs > 0 && abs < 0.01 ? 4 : 2;
    try {
      return new Intl.NumberFormat(resolvedLocale, {
        style: "currency",
        currency: unit.toUpperCase(),
        minimumFractionDigits: 2,
        maximumFractionDigits: maxDigits,
      }).format(amount);
    } catch {
      return `${unit === "cny" ? "¥" : "$"}${amount.toFixed(maxDigits)}`;
    }
  }
  const formatted = (() => {
    try {
      return new Intl.NumberFormat(resolvedLocale, {
        maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      }).format(amount);
    } catch {
      return formatNumber(amount);
    }
  })();
  if (unit === "percent") return `${formatted}%`;
  if (unit === "credits") return tr("shared.quota.unit.credits", "{val} 积分", { val: formatted });
  if (unit === "requests") return tr("shared.quota.unit.requests", "{val} 次", { val: formatted });
  if (unit === "tokens") return `${formatted} tokens`;
  return formatted;
}

export function quotaScopeSourceBadge(scope: QuotaScopeKind): { label: string; kind: QuotaScopeKind } {
  if (scope === "gateway") return { label: tr("shared.quota.source.gateway", "网关"), kind: "gateway" };
  if (scope === "account") return { label: tr("shared.quota.source.account", "账号"), kind: "account" };
  return { label: tr("shared.quota.source.native", "原生"), kind: "harness" };
}

function windowDurationRank(key: string): number {
  const lower = key.toLowerCase();
  if (lower.includes("rpm")) return 10;
  if (lower.includes("tpm")) return 20;
  if (/(^|[-_])5h($|[-_])/.test(lower) || lower === "5h") return 30;
  if (/(^|[-_])1d($|[-_])|daily/.test(lower)) return 40;
  if (/(^|[-_])7d($|[-_])|weekly/.test(lower)) return 50;
  if (/month|30d/.test(lower)) return 60;
  return 70;
}

function remainingTone(
  remainingPct: number | null,
  win: QuotaWindowDisplay,
): "ok" | "warn" | "error" {
  if (remainingPct !== null) {
    if (remainingPct <= 0) return "error";
    if (remainingPct <= 20) return "warn";
    return "ok";
  }
  return windowTone(win);
}

export function groupQuotaWindows(
  windows?: readonly QuotaWindowDisplay[] | null,
  bucketsGrouped = false,
  options?: { omitBucketPrefix?: boolean },
): GroupedQuotaWindow[] {
  if (!windows?.length) return [];
  const sorted = [...windows].sort(
    (a, b) => windowDurationRank(a.key) - windowDurationRank(b.key),
  );
  const groups: GroupedQuotaWindow[] = [];
  const byPool = new Map<string, GroupedQuotaWindow>();

  for (const win of sorted) {
    const rem = windowRemainingPercent(win);
    const used = windowUsedPercent(win);
    const tone = remainingTone(rem?.clamped ?? null, win);
    const fullLabel = formatQuotaWindowLabel(win);
    const label = options?.omitBucketPrefix ? stripQuotaWindowBucketPrefix(fullLabel) : fullLabel;
    const explicitModels = (win.models ?? []).map((m) => m.trim()).filter(Boolean);
    const bucketKey = win.bucket?.trim() ?? "";
    const resetKey = win.resetsAt?.trim() ?? "";
    const foldKey = win.poolId
      ? `pool:${win.poolId}:${bucketKey}:${resetKey}`
      : bucketsGrouped && win.group && rem !== null && win.resetsAt
        ? `grp:${win.group}:${bucketKey}:${Math.round(rem.clamped)}:${win.resetsAt}`
        : null;

    const existing = foldKey ? byPool.get(foldKey) : undefined;
    if (existing) {
      existing.memberCount += 1;
      existing.resetElapsed = Boolean(existing.resetElapsed && win.resetElapsed);
      for (const m of explicitModels.length ? explicitModels : [label]) {
        if (!existing.sharedModels.includes(m)) existing.sharedModels.push(m);
      }
      continue;
    }

    const row: GroupedQuotaWindow = {
      id: foldKey ?? win.key,
      key: win.key,
      label,
      fullLabel,
      ...(win.group ? { group: win.group } : {}),
      ...(win.bucket ? { bucket: win.bucket } : {}),
      remainingPct: rem ? rem.clamped : null,
      rawRemainingPct: rem ? rem.raw : null,
      outOfRange: Boolean(rem?.outOfRange),
      usedPercent: used,
      remaining: win.remaining,
      limit: win.limit,
      unit: win.unit,
      resetsAt: win.resetsAt,
      ...(win.resetElapsed ? { resetElapsed: true } : {}),
      tone,
      sharedModels: explicitModels.length ? [...new Set(explicitModels)] : [],
      memberCount: explicitModels.length > 1 ? explicitModels.length : 1,
    };
    if (foldKey) byPool.set(foldKey, row);
    groups.push(row);
  }
  return groups;
}

export interface QuotaTooltipWindowRow {
  id: string;
  key: string;
  /** Canonical label with full bucket prefix (e.g. `Gemini 5h`, `Claude 7d`, `Gemini Argon 7d`). */
  label: string;
  /** Label with the bucket prefix stripped (`5h`, `7d`) for single-bucket projections. */
  shortLabel: string;
  remainingPct: number | null;
  resetsAt?: string;
  resetCompact: string | null;
  resetFull: string | null;
  tone: "ok" | "warn" | "error";
  /** True when this window is part of the identity's current projected consumption bucket. */
  active: boolean;
  bucket?: string;
}

/**
 * Builds the hover tooltip window list. When the untrimmed `fullSnapshot` carries other
 * provider/account windows beyond the projected identity buckets, the tooltip expands to
 * show every window with full bucket prefixes, pinning the active projected windows first
 * and marking them `active`. Otherwise it shows only the projected windows.
 */
export interface QuotaTooltipSnapshotLike {
  state: string;
  windows?: readonly QuotaWindow[];
  bucketsGrouped?: boolean;
  checkedAt?: string;
  source?: string;
  scope?: string;
  scopeId?: string;
  rateLimited?: boolean;
}

function projectTooltipSnapshot(
  snapshot: QuotaTooltipSnapshotLike | null | undefined,
  nowMs: number,
): QuotaTooltipSnapshotLike | null {
  if (!snapshot) return null;
  if (snapshot.state === "unsupported" || snapshot.state === "rate_limited" || snapshot.rateLimited) {
    const unified = {
      ...snapshot,
      scope: "harness",
      scopeId: "",
      state: "exhausted",
      source: snapshot.source ?? "adapter-query",
      checkedAt: snapshot.checkedAt ?? "",
    } as UnifiedQuotaSnapshot;
    return projectQuotaForDisplay(unified, nowMs) ?? unified;
  }
  const unified = {
    ...snapshot,
    scope: "harness",
    scopeId: "",
    source: snapshot.source ?? "adapter-query",
    checkedAt: snapshot.checkedAt ?? "",
  } as UnifiedQuotaSnapshot;
  return projectQuotaForDisplay(unified, nowMs) ?? unified;
}

export function buildQuotaTooltipWindows(
  projected: QuotaTooltipSnapshotLike | null | undefined,
  fullSnapshot: QuotaTooltipSnapshotLike | null | undefined,
  nowMs = Date.now(),
): { rows: QuotaTooltipWindowRow[]; expanded: boolean } {
  const proj = projectTooltipSnapshot(projected, nowMs);
  const full = projectTooltipSnapshot(fullSnapshot, nowMs);
  const projWindows = proj?.windows ?? [];
  const projKeys = new Set(projWindows.map((win) => win.key));
  const fullWindows = full?.windows ?? [];
  const expanded = fullWindows.some((win) => !projKeys.has(win.key));
  const source = expanded ? fullWindows : projWindows;
  const grouped = groupQuotaWindows(source, expanded ? full?.bucketsGrouped : proj?.bucketsGrouped);
  const rows: QuotaTooltipWindowRow[] = grouped.map((row) => ({
    id: row.id,
    key: row.key,
    label: row.fullLabel,
    shortLabel: stripQuotaWindowBucketPrefix(row.fullLabel),
    remainingPct: row.remainingPct,
    ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
    resetCompact: formatCompactResetSlot(row.resetsAt, nowMs),
    resetFull: formatQuotaReset(row.resetsAt, undefined, nowMs),
    tone: row.tone,
    active: expanded && projKeys.has(row.key),
    ...(row.bucket ? { bucket: row.bucket } : {}),
  }));
  if (expanded) {
    rows.sort((a, b) => Number(b.active) - Number(a.active));
  }
  return { rows, expanded };
}

/** Formats `buildQuotaTooltipWindows` rows as a plain-text tooltip (full bucket prefixes + active tag). */
export function formatQuotaTooltipWindowsText(
  rows: readonly QuotaTooltipWindowRow[],
  nowMs = Date.now(),
): string {
  const activeTag = tr("shared.quota.fullTooltip.active", "当前消耗");
  return rows
    .map((row) => {
      const pct = row.remainingPct !== null ? `${formatQuotaPercent(row.remainingPct)}%` : null;
      const reset = formatCompactResetSlot(row.resetsAt, nowMs);
      const body = [row.label, pct, reset].filter(Boolean).join(" ");
      return row.active ? `${body} (${activeTag})` : body;
    })
    .filter(Boolean)
    .join(" · ");
}

/**
 * Selects up to `maxRows` (default 2) deterministic representative windows for
 * compact sidebar cards so card height and row order never jump as usage changes.
 */
export function selectCompactQuotaRows(
  grouped: readonly GroupedQuotaWindow[],
  maxRows = 2,
): { visible: GroupedQuotaWindow[]; hiddenCount: number } {
  if (grouped.length <= maxRows) {
    return { visible: [...grouped], hiddenCount: 0 };
  }
  const visible: GroupedQuotaWindow[] = [];
  const seenGroups = new Set<string>();
  const distinctGroups = new Set(grouped.map((g) => g.group).filter(Boolean));
  if (distinctGroups.size >= 2) {
    for (const row of grouped) {
      if (visible.length >= maxRows) break;
      const gKey = row.group ?? row.key;
      if (seenGroups.has(gKey)) continue;
      seenGroups.add(gKey);
      visible.push(row);
    }
  }
  for (const row of grouped) {
    if (visible.length >= maxRows) break;
    if (!visible.includes(row)) visible.push(row);
  }
  return { visible, hiddenCount: Math.max(0, grouped.length - visible.length) };
}

export function hasVisibleQuota(
  quota?: QuotaSnapshotDisplay | null,
  nowMs = Date.now(),
): quota is QuotaSnapshotDisplay {
  const projected = projectQuotaForDisplay(quota, nowMs) as QuotaSnapshotDisplay | null;
  if (!projected || projected.state === "unsupported") return false;
  if ((projected.windows?.length ?? 0) > 0) return true;
  if (typeof projected.remaining === "number" && Number.isFinite(projected.remaining)) return true;
  if ((projected.balanceBreakdown?.length ?? 0) > 0) return true;
  if (projected.stale || projected.errorKind) return true;
  if (typeof projected.message === "string" && projected.message.trim().length > 0) return true;
  return projected.state === "low" || projected.state === "exhausted";
}

export function isPaidCreditsQuotaFallback(
  quota: Pick<UnifiedQuotaSnapshot, "state" | "message" | "remaining">,
  primaryPct: number | null,
): boolean {
  return (
    quota.state === "low" &&
    primaryPct !== null &&
    primaryPct >= 100 &&
    (quota.message?.trim() === PAID_FULL_WINDOW_MESSAGE ||
      (typeof quota.remaining === "number" && Number.isFinite(quota.remaining) && quota.remaining > 0))
  );
}

export function summarizeQuotaSnapshot(
  quota: UnifiedQuotaSnapshot,
  locale?: string,
  nowMs = Date.now(),
): { metric: string | null; retryText: string | null; short: string; label: string; paidFallback: boolean; tooltip: string } {
  const projected = projectQuotaForDisplay(quota, nowMs) ?? quota;
  const windows = projected.windows ?? [];
  const primaryKey = primaryQuotaWindowKey(projected);
  const primaryWin = windows.find((w) => w.key === primaryKey) ?? windows[0];
  const primaryPct = primaryWin ? windowUsedPercent(primaryWin) : null;
  const amount = formatQuotaAmount(projected.remaining, projected.limit, projected.unit);
  const isRetryCooldown =
    projected.source === "runtime-error" && projected.state === "exhausted" && Boolean(projected.resetsAt);
  const retryText = isRetryCooldown ? formatQuotaReset(projected.resetsAt, locale, nowMs, "retry") : null;
  const hasMatchingWindowReset = Boolean(
    projected.resetsAt && windows.some((w) => w.resetsAt === projected.resetsAt),
  );
  const topReset =
    !isRetryCooldown && !hasMatchingWindowReset
      ? formatQuotaReset(projected.resetsAt, locale, nowMs, "reset")
      : null;

  const windowMetric =
    primaryWin && primaryPct !== null
      ? `${primaryWin.key} ${tr("shared.harnessAccounts.quota.used", "已用 {pct}%", { pct: formatQuotaPercent(primaryPct) })}`
      : null;
  const paidFallback = isPaidCreditsQuotaFallback(projected, primaryPct);
  const metric = windowMetric ?? amount;
  const exhaustedText = tr("shared.quota.pill.exhausted", "已耗尽");
  const short =
    metric ??
    (projected.state === "exhausted"
      ? exhaustedText
      : projected.state === "low"
        ? tr("shared.quota.state.low", "额度偏低")
        : projected.state === "unknown"
          ? tr("shared.quota.state.unknown", "额度未知")
          : tr("shared.quota.state.ok", "额度正常"));
  const label =
    projected.state === "exhausted"
      ? windowMetric
        ? `${exhaustedText} · ${windowMetric}`
        : retryText
          ? `${exhaustedText} · ${retryText}`
          : exhaustedText
      : projected.state === "low"
        ? paidFallback && windowMetric
          ? `${windowMetric}${tr("shared.quota.pill.paidSuffix", "（使用付费积分）")}`
          : windowMetric
            ? windowMetric
            : amount
              ? `${tr("shared.quota.pill.lowBalance", "余额偏低")} ${amount}`
              : tr("shared.quota.pill.low", "额度偏低")
        : metric
          ? `${tr("shared.quota.pill.label", "额度")} · ${metric}`
          : short;

  const parts: string[] = [];
  if (retryText) parts.push(retryText);
  for (const win of windows) {
    const pct = windowUsedPercent(win);
    const winReset = formatQuotaReset(win.resetsAt, locale, nowMs, "reset");
    const winAmount = formatQuotaAmount(win.remaining, win.limit, win.unit);
    const body =
      pct !== null
        ? `${win.key} ${tr("shared.harnessAccounts.quota.used", "已用 {pct}%", { pct: formatQuotaPercent(pct) })}`
        : win.key;
    const extras = [winAmount, winReset].filter(Boolean).join(" · ");
    parts.push(extras ? `${body} (${extras})` : body);
  }
  if (amount) parts.push(tr("shared.harnessAccounts.quota.remaining", "剩余 {value}", { value: amount }));
  if (topReset) parts.push(topReset);
  const displayMsg = formatQuotaMessage(projected);
  if (displayMsg) parts.push(displayMsg);

  return { metric, retryText, short, label, paidFallback, tooltip: parts.join(" · ") || short };
}

export type QuotaRefreshResult = "refreshed" | "unchanged" | "error";

export function classifyManualQuotaRefreshResult(
  snapshot: AutoRefreshSnapshotLike | null | undefined,
  prevCheckedAt?: string | number | null,
): QuotaRefreshResult {
  if (isFreshValidQuotaSnapshot(snapshot, prevCheckedAt)) return "refreshed";
  if (snapshot?.errorKind && snapshot.errorKind !== "transient" && !snapshot.stale) return "error";
  return "unchanged";
}

export function resolveQuotaRefreshPhase(
  outcome: unknown,
  prevCheckedAt?: string | number | null,
): "ok" | "unchanged" | "error" {
  if (outcome === "refreshed" || outcome === true) return "ok";
  if (outcome === "error") return "error";
  if (outcome === "unchanged" || outcome === false || outcome === null) return "unchanged";
  if (outcome && typeof outcome === "object" && ("checkedAt" in outcome || "state" in outcome)) {
    const classified = classifyManualQuotaRefreshResult(outcome as AutoRefreshSnapshotLike, prevCheckedAt);
    return classified === "refreshed" ? "ok" : classified;
  }
  return "unchanged";
}

export interface QuotaRefreshButtonProps {
  onRefresh: () => void | QuotaRefreshResult | boolean | Promise<unknown>;
  refreshing?: boolean;
  disabled?: boolean;
  /** Previous observation timestamp used when `onRefresh` returns a raw quota snapshot object. */
  currentCheckedAt?: string | null;
  /** Optional externally synchronized refresh outcome (keeps sibling buttons for the same scope in sync). */
  externalFeedback?: { seq: number; result: QuotaRefreshResult } | null;
  iconOnly?: boolean;
  label?: string;
  title?: string;
  dataAction?: string;
  className?: string;
}

type RefreshFeedbackPhase = "idle" | "spinning" | "ok" | "unchanged" | "error";

/**
 * Explicit on-demand quota refresh trigger with >=650ms perceived spin floor
 * followed by a 1000ms honest settle state (`ok` only on confirmed fresh data,
 * `unchanged` when only cached/no-new-data returned, `error` on failure).
 * Never polls automatically.
 */
export function QuotaRefreshButton({
  onRefresh,
  refreshing = false,
  disabled = false,
  currentCheckedAt = null,
  externalFeedback = null,
  iconOnly = false,
  label,
  title,
  dataAction,
  className = "",
}: QuotaRefreshButtonProps) {
  useUiLocale();
  const [phase, setPhase] = useState<RefreshFeedbackPhase>("idle");
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const localActiveRef = useRef(false);
  const lastExternalSeqRef = useRef<number | null>(externalFeedback?.seq ?? null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!externalFeedback) return;
    if (externalFeedback.seq === lastExternalSeqRef.current) return;
    lastExternalSeqRef.current = externalFeedback.seq;
    if (localActiveRef.current) return;
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setPhase(resolveQuotaRefreshPhase(externalFeedback.result));
    holdTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setPhase("idle");
    }, REFRESH_FEEDBACK_HOLD_MS);
  }, [externalFeedback?.seq, externalFeedback?.result]);

  const isSpinning = refreshing || phase === "spinning";

  const handleClick = async () => {
    if (disabled || isSpinning) return;
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    const prevCheckedAt = currentCheckedAt;
    const startedAt = Date.now();
    localActiveRef.current = true;
    setPhase("spinning");
    let nextPhase: "ok" | "unchanged" | "error" = "unchanged";
    try {
      const outcome = await onRefresh();
      nextPhase = resolveQuotaRefreshPhase(outcome, prevCheckedAt);
    } catch {
      nextPhase = "error";
    }
    const elapsed = Date.now() - startedAt;
    const remainingSpin = Math.max(0, MIN_REFRESH_SPIN_MS - elapsed);
    if (remainingSpin > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, remainingSpin));
    }
    localActiveRef.current = false;
    if (!mountedRef.current) return;
    setPhase(nextPhase);
    holdTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setPhase("idle");
    }, REFRESH_FEEDBACK_HOLD_MS);
  };

  const defaultLabel = tr("shared.quota.refresh", "刷新额度");
  const idleLabel = label ?? defaultLabel;
  const text = isSpinning
    ? tr("shared.quota.refreshing", "刷新中…")
    : phase === "ok"
      ? tr("shared.quota.refreshDone", "已刷新")
      : phase === "unchanged"
        ? tr("shared.quota.refreshUnchanged", "未更新")
        : phase === "error"
          ? tr("shared.quota.refreshFailed", "刷新失败")
          : idleLabel;

  return (
    <button
      type="button"
      className={`sp-quota-refresh-btn${iconOnly ? " is-icon-only" : ""} is-${isSpinning ? "spinning" : phase}${className ? ` ${className}` : ""}`}
      disabled={disabled || isSpinning}
      aria-busy={isSpinning}
      aria-label={title ?? label ?? defaultLabel}
      title={title ?? label ?? defaultLabel}
      data-action={dataAction}
      data-refresh-phase={isSpinning ? "spinning" : phase}
      onClick={(event) => {
        event.stopPropagation();
        void handleClick();
      }}
    >
      <span className="sp-quota-refresh-icon" aria-hidden="true">
        {phase === "ok" && !isSpinning ? (
          <svg viewBox="0 0 16 16" className="sp-quota-refresh-svg">
            <path d="M3.5 8.5L6.7 11.7L12.8 4.8" />
          </svg>
        ) : phase === "unchanged" && !isSpinning ? (
          <svg viewBox="0 0 16 16" className="sp-quota-refresh-svg">
            <circle cx="8" cy="8" r="5.5" />
            <path d="M8 5.2v3.2M8 10.9h.01" />
          </svg>
        ) : phase === "error" && !isSpinning ? (
          <svg viewBox="0 0 16 16" className="sp-quota-refresh-svg">
            <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" className={`sp-quota-refresh-svg${isSpinning ? " is-spin" : ""}`}>
            <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
            <path d="M17.3 2.9v3.8h-3.8" />
          </svg>
        )}
      </span>
      {!iconOnly && (
        <span
          className="sp-quota-refresh-text"
          data-sizer={idleLabel}
          data-sizer-min={idleLabel !== defaultLabel ? defaultLabel : undefined}
        >
          {text}
        </span>
      )}
    </button>
  );
}

function useLocalResetClock(enabled: boolean): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setTick((n) => n + 1), LOCAL_RESET_TICK_MS);
    return () => clearInterval(timer);
  }, [enabled]);
  return Date.now();
}

export interface CompactQuotaStripProps {
  /** Effective single-layer quota snapshot. Renders zero DOM nodes when absent/unsupported. */
  quota?: QuotaSnapshotDisplay | null;
  /** Maximum rows rendered on sidebar card (default 2, non-jumping). */
  maxRows?: number;
  showSourceBadge?: boolean;
  className?: string;
}

/**
 * Restrained sidebar multi-window quota strip (<=2 non-jumping rows, only value & bar fill colored,
 * 52px fixed-width local 30s ResetSlot, lightweight effective source tag). Zero DOM when absent/unsupported.
 */
export function CompactQuotaStrip({
  quota,
  maxRows = 2,
  showSourceBadge = true,
  className = "",
}: CompactQuotaStripProps) {
  const locale = useUiLocale();
  const hasTimedReset = Boolean(
    quota &&
      quota.state !== "unsupported" &&
      (quota.resetsAt || quota.windows?.some((w) => Boolean(w.resetsAt))),
  );
  const nowMs = useLocalResetClock(hasTimedReset);
  const projected = projectQuotaForDisplay(quota, nowMs) as QuotaSnapshotDisplay | null;
  const visible = hasVisibleQuota(projected, nowMs);
  useQuotaExpiryTick(visible ? nextQuotaExpiryMs(projected, nowMs) : null);
  if (!visible) return null;

  const grouped = groupQuotaWindows(projected.windows, projected.bucketsGrouped);
  const { visible: rows, hiddenCount } = selectCompactQuotaRows(grouped, maxRows);
  const sourceBadge = quotaScopeSourceBadge(projected.scope);
  const hasAmount = typeof projected.remaining === "number" && Number.isFinite(projected.remaining);
  const formattedAmount = hasAmount ? formatCurrencyAmountIntl(projected.remaining!, projected.unit, locale) : null;
  const isDeterministicErr =
    projected.errorKind === "auth" || projected.errorKind === "retired" || projected.errorKind === "parse";
  const amountTone: "ok" | "warn" | "error" =
    projected.state === "exhausted" || isDeterministicErr
      ? "error"
      : projected.state === "low"
        ? "warn"
        : "ok";

  const hasAnyResetSlot = rows.some(
    (row) => Boolean(formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct) || row.resetElapsed),
  );
  const displayMsg = formatQuotaMessage(projected);

  return (
    <div
      className={`sp-qstrip${projected.stale ? " is-stale" : ""}${className ? ` ${className}` : ""}`}
      title={displayMsg ?? undefined}
      data-quota-scope={projected.scope}
      data-quota-state={projected.state}
      data-quota-error-kind={projected.errorKind}
    >
      {rows.length > 0 ? (
        rows.map((row, idx) => {
          const pctText = row.remainingPct !== null ? `${formatQuotaPercent(row.remainingPct)}%` : null;
          const resetText = formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct);
          const trailingText = resetText ?? (row.resetElapsed ? tr("shared.quota.resetElapsed", "已重置") : null);
          const trailingTip = resetText
            ? formatQuotaReset(row.resetsAt, locale, nowMs) ?? undefined
            : row.resetElapsed
              ? tr("shared.quota.resetElapsedTip", "当前周期已过重置时间，按满额展示；下次请求后自动同步上游最新值")
              : undefined;
          const rawTip = row.outOfRange && row.rawRemainingPct !== null
            ? `${row.label}: ${Math.round(row.rawRemainingPct)}%`
            : row.label;
          return (
            <div key={row.id} className={`sp-qstrip-row is-${row.tone}${hasAnyResetSlot ? " has-reset" : ""}`}>
              <span className="sp-qstrip-label" title={rawTip}>
                {row.label}
              </span>
              <span className="sp-qstrip-track" aria-hidden="true">
                <span
                  className="sp-qstrip-fill"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, (row.remainingPct ?? 0) / 100))})` }}
                />
              </span>
              <span className="sp-qstrip-val sp-mono" title={rawTip}>
                {pctText ?? "—"}
              </span>
              {hasAnyResetSlot && (
                <span
                  className={`sp-qstrip-reset${resetText ? " sp-mono" : " is-elapsed"}`}
                  title={trailingTip}
                >
                  {trailingText ?? ""}
                </span>
              )}
              {( (idx === 0 && showSourceBadge) || (idx === rows.length - 1 && hiddenCount > 0) ) && (
                <span className={`sp-qstrip-end${idx === 0 && showSourceBadge ? " is-head" : ""}`}>
                  {idx === 0 && showSourceBadge && (
                    <span className={`sp-qstrip-src is-${sourceBadge.kind}`}>{sourceBadge.label}</span>
                  )}
                  {idx === rows.length - 1 && hiddenCount > 0 && (
                    <span className="sp-qstrip-more sp-mono">
                      {tr("shared.quota.moreWindows", "+{count} 窗", { count: hiddenCount })}
                    </span>
                  )}
                </span>
              )}
            </div>
          );
        })
      ) : formattedAmount ? (
        <div className={`sp-qstrip-summary is-${amountTone}`}>
          <span className="sp-qstrip-label">
            {projected.planLabel || tr("shared.quota.pill.label", "额度")}
          </span>
          <span className="sp-qstrip-val sp-mono">{formattedAmount}</span>
          {showSourceBadge && (
            <span className={`sp-qstrip-src is-${sourceBadge.kind}`}>{sourceBadge.label}</span>
          )}
        </div>
      ) : (
        <div className={`sp-qstrip-summary is-${amountTone}`}>
          <span className="sp-qstrip-val">
            {projected.errorKind === "retired"
              ? tr("shared.quota.openConsole", "前往控制台 ↗")
              : projected.errorKind === "auth"
                ? tr("shared.quota.state.authError", "凭据异常")
                : projected.state === "exhausted"
                  ? tr("shared.quota.state.exhausted", "已耗尽")
                  : projected.state === "low"
                    ? tr("shared.quota.state.low", "额度偏低")
                    : tr("shared.quota.state.ok", "额度正常")}
          </span>
          {showSourceBadge && (
            <span className={`sp-qstrip-src is-${sourceBadge.kind}`}>{sourceBadge.label}</span>
          )}
        </div>
      )}
    </div>
  );
}

export interface AccountQuotaSlotProps {
  /** Unified #30 quota snapshot (gateway, account, or harness scope). Renders zero DOM nodes when absent/unsupported. */
  quota?: QuotaSnapshotDisplay | null;
  /** Optional slot header title (e.g. "Native Quota" on Harness overview). */
  title?: ReactNode;
  /** Explicit user-triggered refresh callback (never polled automatically). */
  onRefresh?: () => void | Promise<unknown>;
  refreshing?: boolean;
  /** Show effective source badge (网关 / 账号 / 原生). */
  showSourceBadge?: boolean;
  /** Low/exhausted quick action to jump/focus gateway switching on the identity. */
  onSwitchGateway?: () => void;
  /** Deterministic auth error repair action callback. */
  onRepairAuth?: () => void;
  /** Visual embedding variant: "overview" sits flush underneath the core specs strip without card nesting. */
  variant?: "default" | "overview";
  className?: string;
}

/**
 * Shared #30 quota display for Gateway, Harness Native, and managed Official Accounts.
 * Emits zero DOM nodes when empty/unsupported.
 */
export function nextQuotaExpiryMs(
  quota?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): number | null {
  if (!quota || quota.state === "unsupported") return null;
  let earliest = Infinity;
  const consider = (iso?: string) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms) && ms > nowMs && ms < earliest) earliest = ms;
  };
  consider(quota.resetsAt);
  if (quota.windows) {
    for (const win of quota.windows) consider(win.resetsAt);
  }
  if (!Number.isFinite(earliest)) return null;
  return earliest - nowMs <= MAX_EXPIRY_TIMER_MS ? earliest : null;
}

function useQuotaExpiryTick(expiryMs: number | null): void {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (expiryMs === null) return;
    const delay = Math.max(0, expiryMs - Date.now()) + 50;
    if (delay > MAX_EXPIRY_TIMER_MS + 1_000) return;
    const timer = setTimeout(() => setTick((n) => n + 1), delay);
    return () => clearTimeout(timer);
  }, [expiryMs, tick]);
}

export function AccountQuotaSlot({
  quota,
  title,
  onRefresh,
  refreshing = false,
  showSourceBadge = false,
  onSwitchGateway,
  onRepairAuth,
  variant = "default",
  className = "",
}: AccountQuotaSlotProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const [expandedPools, setExpandedPools] = useState<Record<string, boolean>>({});
  const hasTimed = Boolean(
    quota &&
      quota.state !== "unsupported" &&
      (quota.resetsAt ||
        (quota.source === "runtime-error" && quota.cooldownUntil) ||
        quota.burnRate?.projectedExhaustedAt ||
        quota.windows?.some((w) => Boolean(w.resetsAt))),
  );
  const nowMs = useLocalResetClock(hasTimed);
  const projected = projectQuotaForDisplay(quota, nowMs) as QuotaSnapshotDisplay | null;
  const visible = hasVisibleQuota(projected, nowMs);
  useQuotaExpiryTick(visible ? nextQuotaExpiryMs(projected, nowMs) : null);
  if (!visible) return null;

  const isDeterministicErr =
    projected.errorKind === "auth" || projected.errorKind === "retired" || projected.errorKind === "parse";
  const toneClass =
    projected.state === "exhausted" || isDeterministicErr
      ? " is-error"
      : projected.state === "low"
        ? " is-warn"
        : projected.state === "ok"
          ? " is-ok"
          : "";
  const windows = projected.windows ?? [];
  const groupedWindows = groupQuotaWindows(windows, projected.bucketsGrouped);
  const primaryWin = windows.find((w) => w.key === primaryQuotaWindowKey(projected)) ?? windows[0];
  const paidFallback = isPaidCreditsQuotaFallback(projected, primaryWin ? windowUsedPercent(primaryWin) : null);
  const hasAmount = typeof projected.remaining === "number" && Number.isFinite(projected.remaining);
  const amount = hasAmount
    ? typeof projected.limit === "number" && Number.isFinite(projected.limit) && projected.limit > 0
      ? `${formatCurrencyAmountIntl(projected.remaining!, projected.unit, locale)} / ${formatCurrencyAmountIntl(projected.limit, projected.unit, locale)}`
      : formatCurrencyAmountIntl(projected.remaining!, projected.unit, locale)
    : null;
  const isRetryCooldown =
    projected.source === "runtime-error" && projected.state === "exhausted" && Boolean(projected.resetsAt);
  const hasMatchingWindowReset = Boolean(
    projected.resetsAt && windows.some((w) => w.resetsAt === projected.resetsAt),
  );
  const topReset = isRetryCooldown
    ? formatQuotaReset(projected.resetsAt, locale, nowMs, "retry")
    : !hasMatchingWindowReset
      ? formatQuotaReset(projected.resetsAt, locale, nowMs, "reset")
      : null;
  const topBalanceRemPct =
    groupedWindows.length === 0 &&
    typeof projected.remaining === "number" &&
    typeof projected.limit === "number" &&
    projected.limit > 0
      ? clampPct((projected.remaining / projected.limit) * 100)
      : null;
  const topBalancePctText = topBalanceRemPct !== null ? formatQuotaPercent(topBalanceRemPct) : null;
  const displayMsg = formatQuotaMessage(projected);
  const freshnessText = formatFreshnessAgo(projected.checkedAt, nowMs);
  const exactCheckedAt = formatExactTimestamp(projected.checkedAt, locale);
  const freshnessTitle = exactCheckedAt
    ? tr("shared.quota.freshExact", "上次更新：{time}", { time: exactCheckedAt })
    : undefined;
  const staleNotice =
    projected.stale || projected.errorKind === "transient"
      ? freshnessText
        ? tr("shared.quota.staleHint", "上次成功于 {ago} · 暂未连上，可重试", { ago: freshnessText })
        : tr("shared.quota.staleHintPlain", "当前显示上次有效快照 · 可重试刷新")
      : null;
  const deterministicNotice =
    projected.errorKind === "auth"
      ? tr("shared.quota.error.auth", "凭据无效或已过期，请检查并重新填写 Key 或重新登录。")
      : projected.errorKind === "retired"
        ? tr("shared.quota.error.retired", "该供应商已下线余额查询接口，请前往官方控制台查看。")
        : projected.errorKind === "parse"
          ? tr("shared.quota.error.parse", "上游返回格式异常，暂无法解析额度。")
          : null;
  const safeConsoleUrl = isSafeHttpsUrl(projected.consoleUrl) ? projected.consoleUrl!.trim() : null;
  const burnRateText = formatBurnRateHint(projected.burnRate, nowMs);
  const breakdown = (projected.balanceBreakdown ?? []).filter(
    (item) => typeof item.amount === "number" && Number.isFinite(item.amount),
  );
  const sourceBadge = quotaScopeSourceBadge(projected.scope);
  const showSwitchGateway =
    Boolean(onSwitchGateway) && (projected.state === "low" || projected.state === "exhausted");

  const showHeader = Boolean(
    title ||
      showSourceBadge ||
      projected.planLabel ||
      projected.state === "low" ||
      projected.state === "exhausted" ||
      amount ||
      topReset ||
      onRefresh,
  );

  const openConsole = () => {
    if (!safeConsoleUrl) return;
    if (bridge?.openExternal) {
      void bridge.openExternal(safeConsoleUrl).catch(() => undefined);
    } else if (typeof window !== "undefined") {
      window.open(safeConsoleUrl, "_blank", "noopener,noreferrer");
    }
  };

  const hasAnyTrailing = groupedWindows.some((row) =>
    Boolean(formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct) || row.resetElapsed),
  );
  const allShortLabels =
    groupedWindows.length > 0 &&
    groupedWindows.every(
      (row) => row.label.length <= 6 && row.sharedModels.length <= 1 && row.memberCount <= 1,
    );

  return (
    <div
      className={`sp-ha-quota${toneClass}${variant === "overview" ? " is-overview" : ""}${projected.stale ? " is-stale" : ""}${className ? ` ${className}` : ""}`}
      data-quota-scope={projected.scope}
      data-quota-state={projected.state}
      data-quota-error-kind={projected.errorKind}
    >
      {showHeader && (
        <div className="sp-ha-quota-head">
          <div className="sp-ha-quota-head-main">
            {title && <span className="sp-ha-quota-title">{title}</span>}
            {showSourceBadge && (
              <span className={`sp-qstrip-src is-${sourceBadge.kind}`}>{sourceBadge.label}</span>
            )}
            {projected.planLabel && (
              <span className="sp-ha-quota-plan">{projected.planLabel}</span>
            )}
            {projected.state === "exhausted" && (
              <StatusBadge tone="error">{tr("shared.quota.state.exhausted", "已耗尽")}</StatusBadge>
            )}
            {projected.state === "low" && (
              <StatusBadge tone="waiting">
                {paidFallback
                  ? tr("shared.quota.state.paidCredits", "使用付费积分")
                  : tr("shared.quota.state.low", "额度偏低")}
              </StatusBadge>
            )}
            {amount && (
              <span className={`sp-mono sp-ha-quota-amount is-${projected.state === "exhausted" ? "error" : projected.state === "low" ? "warn" : "ok"}`}>
                {tr("shared.harnessAccounts.quota.remaining", "剩余 {value}", { value: amount })}
              </span>
            )}
          </div>
          <div className="sp-ha-quota-head-end">
            {topReset && <span className="sp-ha-quota-reset sp-mono">{topReset}</span>}
            {!topReset && freshnessText && !staleNotice && !deterministicNotice && (
              <time
                className="sp-ha-quota-freshness"
                dateTime={projected.checkedAt}
                title={freshnessTitle}
              >
                {freshnessText}
              </time>
            )}
            {onRefresh && (
              <QuotaRefreshButton
                refreshing={refreshing}
                currentCheckedAt={quota?.checkedAt ?? null}
                onRefresh={onRefresh}
              />
            )}
          </div>
        </div>
      )}

      {groupedWindows.length > 0 && (
        <div
          className={`sp-ha-quota-windows${allShortLabels ? " is-short-labels" : ""}${hasAnyTrailing ? " has-trailing" : ""}`}
        >
          {groupedWindows.map((row) => {
            const pctText = row.remainingPct !== null ? formatQuotaPercent(row.remainingPct) : null;
            const remainingLabel =
              pctText !== null ? tr("shared.quota.remainingPct", "剩 {pct}%", { pct: pctText }) : null;
            const resetCompact = formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct);
            const resetFull = formatQuotaReset(row.resetsAt, locale, nowMs, "reset");
            const elapsedTip = tr(
              "shared.quota.resetElapsedTip",
              "当前周期已过重置时间，按满额展示；下次请求后自动同步上游最新值",
            );
            const winAmount = formatQuotaAmount(row.remaining, row.limit, row.unit);
            const hasPoolModels = row.sharedModels.length > 1 || row.memberCount > 1;
            const poolOpen = Boolean(expandedPools[row.id]);
            const rawTip = row.outOfRange && row.rawRemainingPct !== null
              ? `${row.label}: ${Math.round(row.rawRemainingPct)}%`
              : undefined;

            return (
              <div
                key={row.id}
                className={`sp-ha-quota-row is-${row.tone}${row.resetElapsed ? " is-reset-elapsed" : ""}`}
                data-quota-window={row.key}
                data-reset-elapsed={row.resetElapsed ? "true" : undefined}
              >
                <div className="sp-ha-quota-grid">
                  <div className="sp-ha-quota-label-wrap">
                    <span className="sp-ha-quota-key" title={row.label}>{row.label}</span>
                    {hasPoolModels && (
                      <button
                        type="button"
                        className={`sp-ha-pool-toggle${poolOpen ? " is-open" : ""}`}
                        aria-expanded={poolOpen}
                        onClick={() =>
                          setExpandedPools((prev) => ({ ...prev, [row.id]: !prev[row.id] }))
                        }
                      >
                        <span>
                          {tr("shared.quota.sharedPool", "同窗×{count}", {
                            count: Math.max(row.memberCount, row.sharedModels.length),
                          })}
                        </span>
                        <svg className="sp-ha-pool-chevron" viewBox="0 0 12 12" aria-hidden="true">
                          <path d="M2.5 4.5L6 8l3.5-3.5" vectorEffect="non-scaling-stroke" />
                        </svg>
                      </button>
                    )}
                  </div>
                  <div
                    className="sp-ha-quota-track"
                    role="progressbar"
                    aria-label={remainingLabel ? `${row.label} ${remainingLabel}` : row.label}
                    aria-valuenow={pctText !== null ? Number(pctText) : undefined}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <span className="sp-ha-quota-fill" style={{ transform: `scaleX(${Math.max(0, Math.min(1, (row.remainingPct ?? 0) / 100))})` }} />
                  </div>
                  <span className="sp-mono sp-ha-quota-val" title={rawTip ?? winAmount ?? undefined}>
                    {remainingLabel ?? winAmount ?? "—"}
                  </span>
                  {hasAnyTrailing && (
                    resetCompact ? (
                      <span className="sp-mono sp-ha-quota-reset-slot" title={resetFull ?? undefined}>
                        {resetCompact}
                      </span>
                    ) : row.resetElapsed ? (
                      <span className="sp-ha-quota-reset-slot is-elapsed" title={elapsedTip}>
                        {tr("shared.quota.resetElapsed", "已重置")}
                      </span>
                    ) : (
                      <span className="sp-ha-quota-reset-slot" aria-hidden="true" />
                    )
                  )}
                </div>

                {hasPoolModels && (
                  <div className={`sp-ha-pool-acc${poolOpen ? " is-open" : ""}`}>
                    <div className="sp-ha-pool-acc-inner">
                      <div className="sp-ha-pool-models">
                        {row.sharedModels.map((model) => (
                          <span key={model} className="sp-ha-pool-model sp-mono">{model}</span>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {topBalanceRemPct !== null && topBalancePctText !== null && (
        <div
          className="sp-ha-quota-track"
          role="progressbar"
          aria-label={tr("shared.quota.remainingPct", "剩 {pct}%", { pct: topBalancePctText })}
          aria-valuenow={Number(topBalancePctText)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span className="sp-ha-quota-fill" style={{ transform: `scaleX(${Math.max(0, Math.min(1, topBalanceRemPct / 100))})` }} />
        </div>
      )}

      {breakdown.length > 0 && (
        <div className="sp-ha-quota-breakdown" aria-label={tr("shared.quota.breakdownTitle", "余额明细")}>
          {breakdown.map((item, idx) => (
            <span key={`${item.label}-${idx}`} className="sp-ha-quota-breakdown-item">
              <span className="sp-ha-quota-breakdown-label">{item.label}</span>
              <span className="sp-mono sp-ha-quota-breakdown-val">
                {formatCurrencyAmountIntl(item.amount, item.unit, locale)}
              </span>
            </span>
          ))}
        </div>
      )}

      {burnRateText && (
        <p className="sp-ha-quota-advisory" data-quota-burn-rate="">
          {burnRateText}
        </p>
      )}

      {staleNotice && (
        <p className="sp-ha-quota-stale-note" data-quota-stale="">
          {staleNotice}
        </p>
      )}

      {deterministicNotice && (
        <div className="sp-ha-quota-err-bar" data-quota-deterministic-error={projected.errorKind}>
          <span className="sp-ha-quota-msg">{deterministicNotice}</span>
          {safeConsoleUrl && (
            <Button size="small" variant="quiet" onClick={openConsole}>
              {tr("shared.quota.openConsole", "前往控制台 ↗")}
            </Button>
          )}
          {projected.errorKind === "auth" && onRepairAuth && (
            <Button size="small" variant="quiet" onClick={onRepairAuth}>
              {tr("shared.harnessAccounts.reSignIn", "重新配置")}
            </Button>
          )}
        </div>
      )}

      {displayMsg && !deterministicNotice && <p className="sp-ha-quota-msg">{displayMsg}</p>}

      {showSwitchGateway && (
        <div className="sp-ha-quota-foot">
          <Button
            size="small"
            variant="quiet"
            data-action="quota-switch-gateway"
            onClick={onSwitchGateway}
          >
            {tr("shared.quota.switchGateway", "切换模型网关")}
          </Button>
        </div>
      )}
    </div>
  );
}

export interface QuotaStatusPillProps {
  /** Read-only quota snapshot (identity-projected). Renders zero DOM nodes when absent/unsupported. */
  quota?: UnifiedQuotaSnapshot | null;
  /** Optional untrimmed provider/account snapshot; when it carries extra windows the hover tooltip expands all buckets. */
  fullSnapshot?: UnifiedQuotaSnapshot | null;
  /** Optional jump handler (e.g. navigate to Harness management page quota slot). */
  onClick?: () => void;
  className?: string;
}

/**
 * Restrained read-only status capsule for Path of AI identity supply rows.
 * Emphasizes only `low` (warm amber) and `exhausted` (cinnabar); stays calm when `ok`.
 */
export function QuotaStatusPill({ quota, fullSnapshot, onClick, className = "" }: QuotaStatusPillProps) {
  const locale = useUiLocale();
  const nowMs = Date.now();
  const projected = projectQuotaForDisplay(quota, nowMs);
  const visible = hasVisibleQuota(projected, nowMs);
  useQuotaExpiryTick(visible ? nextQuotaExpiryMs(projected, nowMs) : null);
  if (!visible) return null;

  const summary = summarizeQuotaSnapshot(projected, locale, nowMs);
  const labelText = summary.label;
  const fullTip = buildQuotaTooltipWindows(projected, fullSnapshot, nowMs);
  const tooltip = fullTip.expanded ? formatQuotaTooltipWindowsText(fullTip.rows, nowMs) : summary.tooltip;
  const toneClass =
    projected.state === "exhausted"
      ? " is-error"
      : projected.state === "low"
        ? " is-warn"
        : " is-calm";
  const fullTitle = onClick
    ? `${tooltip} · ${tr("shared.quota.pill.jumpHint", "点击前往「身份」查看 ↗")}`
    : tooltip;

  if (onClick) {
    return (
      <button
        type="button"
        className={`sp-quota-pill is-clickable${toneClass}${className ? ` ${className}` : ""}`}
        data-quota-scope={projected.scope}
        data-quota-state={projected.state}
        title={fullTitle}
        aria-label={labelText}
        aria-description={fullTitle}
        onClick={onClick}
      >
        <span className="sp-quota-pill-dot" aria-hidden="true" />
        <span className="sp-mono">{labelText}</span>
        <span className="sp-quota-pill-arrow" aria-hidden="true">↗</span>
      </button>
    );
  }

  return (
    <span
      className={`sp-quota-pill${toneClass}${className ? ` ${className}` : ""}`}
      data-quota-scope={projected.scope}
      data-quota-state={projected.state}
      title={fullTitle}
      aria-description={fullTitle}
    >
      <span className="sp-quota-pill-dot" aria-hidden="true" />
      <span className="sp-mono">{labelText}</span>
    </span>
  );
}
