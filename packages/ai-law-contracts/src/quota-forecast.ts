import {
  QUOTA_BALANCE_SERIES_KEY, isPeriodicQuotaWindow, quotaWindowSeriesKey,
  type QuotaUnit, type QuotaWindow, type UnifiedQuotaSnapshot,
} from "./quota.js";

export { QUOTA_BALANCE_SERIES_KEY, quotaWindowSeriesKey } from "./quota.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const QUOTA_FORECAST_LOOKBACKS = ["30m", "1h", "2h", "4h", "6h", "12h", "24h"] as const;
export type QuotaForecastLookback = (typeof QUOTA_FORECAST_LOOKBACKS)[number];
export const DEFAULT_QUOTA_FORECAST_LOOKBACK: QuotaForecastLookback = "1h";
export const QUOTA_FORECAST_LOOKBACK_MS: Readonly<Record<QuotaForecastLookback, number>> = Object.freeze({
  "30m": 30 * MINUTE_MS, "1h": HOUR_MS, "2h": 2 * HOUR_MS, "4h": 4 * HOUR_MS,
  "6h": 6 * HOUR_MS, "12h": 12 * HOUR_MS, "24h": DAY_MS,
});

export const QUOTA_FORECAST_WINDOW_POLICIES = ["auto", "5h", "7d"] as const;
export type QuotaForecastWindowPolicy = (typeof QUOTA_FORECAST_WINDOW_POLICIES)[number];

export const QUOTA_SAMPLE_RETENTION_MS = 25 * HOUR_MS;
export const QUOTA_SAMPLE_BUCKET_MS = MINUTE_MS;
export const QUOTA_SAMPLE_MAX_POINTS = 4096;
export const MIN_QUOTA_FORECAST_SPAN_MS = MINUTE_MS;
export const QUOTA_RESET_DRIFT_TOLERANCE_MS = 5 * MINUTE_MS;
export const QUOTA_RESET_DROP_TOLERANCE_PCT = 1;
const QUOTA_SAMPLE_RAW_TAIL_POINTS = 1024;

export interface QuotaSamplePoint {
  /** Observation timestamp in epoch milliseconds. */
  t: number;
  /** Used percentage or absolute balance, according to the series kind. */
  v: number;
}

export interface QuotaSampleSeries {
  kind: "percent" | "balance";
  unit?: QuotaUnit;
  resetsAt?: string;
  points: QuotaSamplePoint[];
}

/** Window series are keyed by quotaWindowSeriesKey. A standalone balance uses QUOTA_BALANCE_SERIES_KEY. */
export type QuotaSampleHistory = Record<string, QuotaSampleSeries>;

export type QuotaLinearForecastStatus = "ok" | "exhausted" | "zero-burn" | "insufficient-samples" | "reset-elapsed";

export interface QuotaLinearForecastResult {
  status: QuotaLinearForecastStatus;
  kind: QuotaSampleSeries["kind"];
  unit?: QuotaUnit;
  ratePerHour: number | null;
  etaMs: number | null;
  etaText: string;
  rateText: string;
  sampleCount: number;
  spanMs: number;
}

export function isQuotaForecastLookback(value: unknown): value is QuotaForecastLookback {
  return QUOTA_FORECAST_LOOKBACKS.some(lookback => lookback === value);
}

export function isQuotaForecastWindowPolicy(value: unknown): value is QuotaForecastWindowPolicy {
  return QUOTA_FORECAST_WINDOW_POLICIES.some(policy => policy === value);
}

const quotaUnits = new Set<unknown>(["usd", "cny", "credits", "requests", "tokens", "percent"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isQuotaCountUnit(unit?: QuotaUnit): boolean {
  return unit === "requests" || unit === "tokens";
}

function isSampleValue(value: unknown, kind: QuotaSampleSeries["kind"]): value is number {
  return isAmount(value) && (kind === "balance" || value <= 100);
}

function resetTime(resetsAt?: string): number {
  return resetsAt === undefined ? NaN : Date.parse(resetsAt);
}

export function hasQuotaResetCycleChanged(previousReset?: string, observedReset?: string): boolean {
  return Math.abs(resetTime(observedReset) - resetTime(previousReset)) > QUOTA_RESET_DRIFT_TOLERANCE_MS;
}

function bucketEndpoints(points: QuotaSamplePoint[], bucketMs: number): QuotaSamplePoint[] {
  const endpoints: QuotaSamplePoint[] = [];
  let first = 0;
  while (first < points.length) {
    const bucket = Math.floor(points[first].t / bucketMs);
    let next = first + 1;
    while (next < points.length && Math.floor(points[next].t / bucketMs) === bucket) next++;
    endpoints.push(points[first]);
    if (next - first > 1) endpoints.push(points[next - 1]);
    first = next;
  }
  return endpoints;
}

function compactPoints(points: QuotaSamplePoint[], cutoff: number): QuotaSamplePoint[] {
  let start = 0;
  while (start < points.length && points[start].t < cutoff) start++;
  const retained = start === 0 ? points : points.slice(start);
  if (retained.length <= QUOTA_SAMPLE_MAX_POINTS) return retained;

  let bucketMs = QUOTA_SAMPLE_BUCKET_MS;
  const tailStart = retained.length - QUOTA_SAMPLE_RAW_TAIL_POINTS;
  const compacted = bucketEndpoints(retained.slice(0, tailStart), bucketMs).concat(retained.slice(tailStart));
  if (compacted.length <= QUOTA_SAMPLE_MAX_POINTS) return compacted;

  let endpoints = bucketEndpoints(retained, bucketMs);
  while (endpoints.length > QUOTA_SAMPLE_MAX_POINTS) {
    bucketMs *= 2;
    endpoints = bucketEndpoints(retained, bucketMs);
  }
  return endpoints;
}

export function sanitizeQuotaSampleHistory(raw: unknown, nowMs = Date.now()): QuotaSampleHistory | undefined {
  if (!isRecord(raw)) return;
  const cutoff = nowMs - QUOTA_SAMPLE_RETENTION_MS;
  const history = new Map<string, QuotaSampleSeries>();
  for (const [key, series] of Object.entries(raw)) {
    if (!key.trim() || !isRecord(series)) continue;
    const { kind, unit, resetsAt, points } = series;
    if ((kind !== "percent" && kind !== "balance") || !Array.isArray(points)) continue;
    // Legacy percentage points lack the cap needed to recover observed balances.
    if (key === QUOTA_BALANCE_SERIES_KEY && kind === "percent") continue;
    const byTime = new Map<number, QuotaSamplePoint>();
    for (const point of points) {
      if (isRecord(point) && isAmount(point.t) && point.t >= cutoff && isSampleValue(point.v, kind)) {
        byTime.set(point.t, { t: point.t, v: point.v });
      }
    }
    const clean = compactPoints([...byTime.values()].sort((a, b) => a.t - b.t), cutoff);
    if (clean.length) history.set(key, {
      kind, points: clean,
      ...(quotaUnits.has(unit) && { unit: unit as QuotaUnit }),
      ...(typeof resetsAt === "string" && Number.isFinite(resetTime(resetsAt)) && { resetsAt }),
    });
  }
  if (history.size) return Object.fromEntries(history);
}

function toUsedPercent({ usedPercent, remaining, limit }: Pick<QuotaWindow, "usedPercent" | "remaining" | "limit">): number | undefined {
  if (isSampleValue(usedPercent, "percent")) return usedPercent;
  if (isAmount(remaining) && isAmount(limit) && limit > 0) {
    return Math.max(0, Math.min(100, 100 * ((limit - remaining) / limit)));
  }
}

function appendSample(
  previous: QuotaSampleSeries | undefined,
  point: QuotaSamplePoint,
  kind: QuotaSampleSeries["kind"],
  unit?: QuotaUnit,
  resetsAt?: string,
): QuotaSampleSeries {
  const last = previous?.points.at(-1);
  if (previous && last && (point.t < last.t ||
    (point.t === last.t && point.v === last.v && kind === previous.kind &&
      (unit === undefined || unit === previous.unit) && (resetsAt === undefined || resetsAt === previous.resetsAt)))) return previous;

  const priorReset = resetTime(previous?.resetsAt);
  const reset = !last || kind !== previous?.kind || (unit !== undefined && previous.unit !== undefined && unit !== previous.unit) ||
    point.t >= priorReset || hasQuotaResetCycleChanged(previous?.resetsAt, resetsAt) ||
    (kind === "percent"
      ? point.v < last.v - QUOTA_RESET_DROP_TOLERANCE_PCT || (last.v > 0 && point.v === 0)
      : point.v > last.v + 1e-6);
  const points = reset ? [] : previous!.points.slice();
  if (points.length && point.t === last?.t) {
    points[points.length - 1] = point;
  } else {
    points.push(point);
  }
  const seriesReset = resetsAt ?? (reset ? undefined : previous?.resetsAt);
  const seriesUnit = unit ?? (reset ? undefined : previous?.unit);
  return { kind, points, ...(seriesReset && { resetsAt: seriesReset }), ...(seriesUnit && { unit: seriesUnit }) };
}

export function recordQuotaSnapshotSamples(
  previous: QuotaSampleHistory | undefined,
  snapshot: UnifiedQuotaSnapshot,
  nowMs = Date.now(),
  resolveWindowObservedAt?: (win: QuotaWindow) => string | number | undefined,
): QuotaSampleHistory | undefined {
  const history = new Map(Object.entries(previous ?? {}));
  const cutoff = nowMs - QUOTA_SAMPLE_RETENTION_MS;
  const record = (key: string, value: number, observedAt: string | number, kind: QuotaSampleSeries["kind"],
    unit?: QuotaUnit, resetsAt?: string) => {
    const t = typeof observedAt === "string" ? Date.parse(observedAt) : observedAt;
    if (!isAmount(t) || t < cutoff) return;
    history.set(key, appendSample(history.get(key), { t, v: value }, kind, unit,
      Number.isFinite(resetTime(resetsAt)) ? resetsAt : undefined));
  };
  if (!snapshot.errorKind && !snapshot.stale && snapshot.state !== "unknown" &&
      snapshot.state !== "unsupported" && snapshot.source !== "runtime-error") {
    const windows = snapshot.windows?.filter(win => isPeriodicQuotaWindow(win, snapshot.source, snapshot.runtimeErrorBuckets)) ?? [];
    for (const win of windows) {
      if (win.resetElapsed) continue;
      const remaining = isAmount(win.remaining) ? win.remaining : undefined;
      const used = remaining !== undefined && isQuotaCountUnit(win.unit) ? undefined : toUsedPercent(win);
      const value = used ?? remaining;
      if (value === undefined) continue;
      const kind = used === undefined ? "balance" : "percent";
      record(quotaWindowSeriesKey(win), value, resolveWindowObservedAt?.(win) ?? snapshot.checkedAt,
        kind, kind === "balance" ? win.unit : "percent", win.resetsAt);
    }
    if (!windows.length && !snapshot.runtimeErrorBuckets?.length && isAmount(snapshot.remaining)) {
      record(QUOTA_BALANCE_SERIES_KEY, snapshot.remaining, snapshot.checkedAt, "balance", snapshot.unit, snapshot.resetsAt);
    }
  }
  for (const [key, series] of history) {
    const points = compactPoints(series.points, cutoff);
    if (!points.length) history.delete(key);
    else if (points !== series.points) history.set(key, { ...series, points });
  }
  if (history.size) return Object.fromEntries(history);
}

export function computeQuotaLinearForecast({
  series, currentUsedPercent, currentRemaining, exhausted, resetElapsed, resetsAt, lookback, nowMs,
  unit = series?.unit,
}: {
  series?: QuotaSampleSeries;
  currentUsedPercent?: number;
  currentRemaining?: number;
  exhausted?: boolean;
  resetElapsed?: boolean;
  resetsAt?: string;
  lookback: QuotaForecastLookback;
  nowMs: number;
  unit?: QuotaUnit;
}): QuotaLinearForecastResult {
  const hasCount = isAmount(currentRemaining) && isQuotaCountUnit(unit);
  // Older counter histories retained rounded percentages and cannot supply exact counts.
  if (hasCount && series?.kind === "percent") series = undefined;
  const kind = series?.kind ?? (hasCount || (currentUsedPercent === undefined && currentRemaining !== undefined) ? "balance" : "percent");
  let first: QuotaSamplePoint | undefined;
  let last: QuotaSamplePoint | undefined;
  let sampleCount = 0;
  let spanMs = 0;
  const result = (status: QuotaLinearForecastStatus, ratePerHour: number | null, etaMs: number | null): QuotaLinearForecastResult => ({
    status, kind, ...(unit && { unit }), ratePerHour, etaMs, sampleCount, spanMs,
    etaText: formatQuotaForecastDuration(etaMs), rateText: formatQuotaLinearBurnRate(ratePerHour, kind, unit),
  });
  if (resetElapsed || resetTime(resetsAt) <= nowMs || resetTime(series?.resetsAt) <= nowMs) {
    return result("reset-elapsed", null, null);
  }
  if (hasQuotaResetCycleChanged(series?.resetsAt, resetsAt)) return result("insufficient-samples", null, null);

  const cutoff = nowMs - QUOTA_FORECAST_LOOKBACK_MS[lookback];
  for (const point of series?.points ?? []) {
    if (!(point.t >= cutoff && point.t <= nowMs) || !isSampleValue(point.v, kind)) continue;
    sampleCount++;
    if (!first || point.t < first.t) first = point;
    if (!last || point.t > last.t) last = point;
  }
  const measuredDepleted = last !== undefined && (kind === "percent" ? last.v >= 100 : last.v <= 0);
  const depleted = exhausted || (currentUsedPercent !== undefined && currentUsedPercent >= 100) ||
    (currentRemaining !== undefined && currentRemaining <= 0) || measuredDepleted;
  spanMs = first && last ? last.t - first.t : 0;
  if (!first || !last || spanMs < MIN_QUOTA_FORECAST_SPAN_MS) {
    return depleted ? result("exhausted", null, 0) : result("insufficient-samples", null, null);
  }
  const consumed = kind === "percent" ? last.v - first.v : first.v - last.v;
  const ratePerHour = consumed * (HOUR_MS / spanMs);
  if (depleted) return result("exhausted", measuredDepleted && consumed > 0 ? ratePerHour : null, 0);
  if (consumed <= 0) return result("zero-burn", 0, null);
  const remaining = kind === "percent" ? 100 - last.v : last.v;
  return result("ok", ratePerHour, remaining / consumed * spanMs);
}

export function formatQuotaForecastDuration(etaMs: number | null | undefined): string {
  if (etaMs == null || Number.isNaN(etaMs) || etaMs < 0) return "--";
  if (etaMs === 0) return "0M";
  if (etaMs > 99 * DAY_MS) return ">99D";
  if (etaMs < HOUR_MS) {
    const minutes = Math.max(1, Math.round(etaMs / MINUTE_MS));
    return minutes === 60 ? "1H" : `${minutes}M`;
  }
  if (etaMs < DAY_MS) {
    const hours = etaMs / HOUR_MS;
    const rounded = hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours);
    return rounded === 24 ? "1D" : `${rounded}H`;
  }
  const days = etaMs / DAY_MS;
  return `${days < 10 ? Math.round(days * 10) / 10 : Math.round(days)}D`;
}

export function formatQuotaLinearBurnRate(
  ratePerHour: number | null | undefined, kind: QuotaSampleSeries["kind"], unit?: QuotaUnit,
): string {
  if (!isAmount(ratePerHour)) return "--";
  const rate = ratePerHour >= 100 ? Math.round(ratePerHour) : ratePerHour >= 1 ? Number(ratePerHour.toFixed(1)) :
    Number(ratePerHour.toPrecision(2));
  if (kind === "percent") return `${rate}%/H`;
  const prefix = unit === "usd" ? "$" : unit === "cny" ? "¥" : "";
  return `${prefix}${rate}/H`;
}
