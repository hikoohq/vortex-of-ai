import { invalidArgument, USAGE_RETENTION_DAYS, type GatewayUsageFeedBucket, type UnifiedUsageEntrySource,
  type UnifiedUsageErrorBreakdown, type UnifiedUsageLedgerEntry, type UnifiedUsagePriceSource, type UnifiedUsageQuery,
  type UnifiedUsageRow, type UnifiedUsageRowSource, type UnifiedUsageSeriesPoint, type UnifiedUsageTotals } from "@hikoo-core/ai-law-contracts";
import { inputTokens, outputTokens, type LocalUsageEntry } from "./usage-merge.js";

export type UsageBucket = Omit<GatewayUsageFeedBucket, "source" | "gatewayId"> & {
  source: UnifiedUsageEntrySource;
  gatewayId?: string;
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const two = (n: number) => String(n).padStart(2, "0");
export const dateKey = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
export const shiftDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const start = (date: string) => new Date(date + "T00:00:00");
export const validDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && dateKey(start(date)) === date;
const hourStart = (date: string, hour?: number) => hour === undefined ? start(date).getTime() : new Date(`${date}T${two(hour)}:00:00`).getTime();

export interface UsageWindow { start: number; end: number; fromDate: string; toDate: string; hourly: boolean }
const windowOf = (start: number, end: number, hourly: boolean): UsageWindow =>
  ({ start, end, fromDate: dateKey(new Date(start)), toDate: dateKey(new Date(end - 1)), hourly });
export function usageWindows(query: UnifiedUsageQuery, now: Date) {
  const range = query.range ?? "7d";
  if (range === "24h") {
    const end = new Date(now).setMinutes(0, 0, 0) + HOUR;
    return { range, current: windowOf(end - DAY, end, true), previous: windowOf(end - 2 * DAY, end - DAY, true) };
  }
  let from: Date, end: Date, days: number;
  if (range === "custom") {
    const { fromDate, toDate } = query;
    if (!fromDate || !toDate || !validDate(fromDate) || !validDate(toDate) || fromDate > toDate) {
      throw invalidArgument("Choose a valid start and end date.");
    }
    from = start(fromDate);
    end = shiftDays(start(toDate), 1);
    days = (Date.parse(toDate) - Date.parse(fromDate)) / DAY + 1;
  } else {
    days = range === "today" ? 1 : range === "7d" ? 7 : range === "30d" ? 30 : USAGE_RETENTION_DAYS;
    from = shiftDays(now, 1 - days);
    end = shiftDays(now, 1);
  }
  return { range, current: windowOf(from.getTime(), end.getTime(), range === "today"),
    previous: windowOf(shiftDays(from, -days).getTime(), from.getTime(), range === "today") };
}

export const inWindow = (date: string, hour: number | undefined, window: UsageWindow) => {
  if (date < window.fromDate || date > window.toDate) return false;
  const time = hourStart(date, hour);
  return time >= window.start && time < window.end;
};

export function localBucket(row: LocalUsageEntry): UsageBucket {
  const date = new Date(row.ts);
  return {
    date: dateKey(date), hour: date.getHours(), source: row.source, gatewayId: row.gatewayId, groupId: row.groupId,
    targetId: row.targetId, workspaceId: row.workspaceId, workspacePath: row.workspacePath, memberId: row.memberId,
    secretaryId: row.secretaryId, secretaryName: row.secretaryName, recordId: row.recordId,
    identityId: row.identityId, accountId: row.accountId, model: row.model, upstreamModel: row.upstreamModel,
    billing: row.billing, priceSource: row.priceSource ?? "unpriced", estimatedCostUsd: row.estimatedCostUsd, cacheSavedUsd: row.cacheSavedUsd ?? null,
    unpricedRequests: row.unpricedRequests ?? 0, requests: 1, errors: 0, failoverSaves: 0, usageKnownRequests: 1,
    usageUnknownRequests: 0, inputTokens: inputTokens(row), outputTokens: outputTokens(row),
    cacheReadTokens: row.cacheReadTokens, cacheWriteTokens: row.cacheWriteTokens, reasoningTokens: row.reasoningTokens,
    hasCacheRead: row.hasCacheRead, hasCacheWrite: row.hasCacheWrite, tpsCount: 0, tpsSum: 0,
  };
}

const countKeys = ["requests", "errors", "failoverSaves", "usageKnownRequests", "usageUnknownRequests", "unpricedRequests",
  "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "tpsCount", "tpsSum"] as const;
const histogramKeys = ["ttftHist", "durHist", "tpsHist"] as const;
type Histogram = NonNullable<UsageBucket[typeof histogramKeys[number]]>;
const zeroErrors = (): UnifiedUsageErrorBreakdown => ({ rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 });
function percentile(histogram: Histogram | undefined, ratio: number): number | null {
  const bins = Object.values(histogram ?? {});
  let rank = Math.ceil(bins.reduce((sum, [count]) => sum + count, 0) * ratio);
  for (const [count, sum] of bins) {
    rank -= count;
    if (rank <= 0) return sum / count;
  }
  return null;
}

export class UsageAggregate {
  private readonly counts = Object.fromEntries(countKeys.map(key => [key, 0])) as Record<typeof countKeys[number], number>;
  private readonly errorBreakdown = zeroErrors();
  private readonly histograms: Partial<Record<typeof histogramKeys[number], Histogram>> = {};
  private costMicros: number | null = null;
  private savedMicros: number | null = null;
  private hasCacheRead = false;
  private hasCacheWrite = false;
  source?: UnifiedUsageRowSource;
  priceSource?: UnifiedUsagePriceSource;
  billing?: UnifiedUsageRow["billing"] | null;

  add(bucket: UsageBucket) {
    for (const key of countKeys) this.counts[key] += bucket[key];
    this.source = !this.source || this.source === bucket.source ? bucket.source : "mixed";
    const billing = bucket.billing ?? null;
    this.billing = this.billing === undefined || this.billing === billing ? billing
      : this.billing === null || billing === null ? null : "mixed";
    if (bucket.usageKnownRequests || bucket.priceSource === "subscription") {
      this.priceSource = !this.priceSource || this.priceSource === bucket.priceSource ? bucket.priceSource : "mixed";
    }
    if (bucket.estimatedCostUsd !== null) this.costMicros = (this.costMicros ?? 0) + Math.round(bucket.estimatedCostUsd * 1e6);
    if (bucket.cacheSavedUsd !== null) this.savedMicros = (this.savedMicros ?? 0) + Math.round(bucket.cacheSavedUsd * 1e6);
    this.hasCacheRead ||= Boolean(bucket.hasCacheRead) || bucket.cacheReadTokens > 0;
    this.hasCacheWrite ||= Boolean(bucket.hasCacheWrite) || bucket.cacheWriteTokens > 0;
    for (const key of Object.keys(this.errorBreakdown) as Array<keyof UnifiedUsageErrorBreakdown>) {
      this.errorBreakdown[key] += bucket.errorBreakdown?.[key] ?? 0;
    }
    for (const key of histogramKeys) {
      const histogram = bucket[key];
      if (!histogram) continue;
      const merged = this.histograms[key] ??= {};
      for (const [bin, [count, sum]] of Object.entries(histogram)) {
        const slot = merged[Number(bin)] ??= [0, 0];
        slot[0] += count;
        slot[1] += sum;
      }
    }
  }

  totals(): UnifiedUsageTotals {
    const { requests, errors, failoverSaves, usageKnownRequests, usageUnknownRequests, unpricedRequests, inputTokens,
      outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, tpsCount, tpsSum } = this.counts;
    return {
      requests, errors, failoverSaves, usageKnownRequests, usageUnknownRequests, unpricedRequests,
      inputTokens: usageKnownRequests ? inputTokens : null, outputTokens: usageKnownRequests ? outputTokens : null,
      freshInputTokens: usageKnownRequests ? Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens) : null,
      visibleOutputTokens: usageKnownRequests ? outputTokens - reasoningTokens : null,
      cacheReadTokens: this.hasCacheRead ? cacheReadTokens : null, cacheWriteTokens: this.hasCacheWrite ? cacheWriteTokens : null,
      reasoningTokens: usageKnownRequests ? reasoningTokens : null, totalTokens: usageKnownRequests ? inputTokens + outputTokens : null,
      estimatedCostUsd: this.costMicros === null ? null : this.costMicros / 1e6,
      cacheSavedUsd: this.savedMicros === null ? null : this.savedMicros / 1e6,
      cacheHitRate: inputTokens ? cacheReadTokens / inputTokens : null, reasoningRatio: outputTokens ? reasoningTokens / outputTokens : null,
      ttftP50Ms: percentile(this.histograms.ttftHist, 0.5), ttftP95Ms: percentile(this.histograms.ttftHist, 0.95),
      durationP50Ms: percentile(this.histograms.durHist, 0.5), durationP95Ms: percentile(this.histograms.durHist, 0.95),
      avgTps: tpsCount ? tpsSum / tpsCount : null, medianTps: percentile(this.histograms.tpsHist, 0.5), errorBreakdown: this.errorBreakdown,
    };
  }
}

export function usageSeries(buckets: readonly UsageBucket[], window: UsageWindow, now: Date): UnifiedUsageSeriesPoint[] {
  const series = new Map<string, UsageAggregate>();
  const keyOf = (date: string, hour?: number) => hour === undefined ? date : `${date}T${two(hour)}:00`;
  const from = Math.max(window.start, shiftDays(now, 1 - USAGE_RETENTION_DAYS).getTime());
  const end = Math.min(window.end, shiftDays(now, 1).getTime());
  for (let time = from; time < end;) {
    const date = new Date(time);
    series.set(keyOf(dateKey(date), window.hourly ? date.getHours() : undefined), new UsageAggregate());
    time = window.hourly ? time + HOUR : shiftDays(date, 1).getTime();
  }
  for (const bucket of buckets) {
    if (window.hourly && bucket.hour === undefined) continue;
    const key = keyOf(bucket.date, window.hourly ? bucket.hour : undefined);
    const acc = series.get(key) ?? new UsageAggregate();
    acc.add(bucket);
    series.set(key, acc);
  }
  return [...series].sort(([a], [b]) => a.localeCompare(b)).map(([key, aggregate]) => {
    const { freshInputTokens, cacheReadTokens, cacheWriteTokens, visibleOutputTokens, reasoningTokens, totalTokens,
      estimatedCostUsd, cacheHitRate, requests, errors, ttftP50Ms, avgTps } = aggregate.totals();
    return { key, label: key.includes("T") ? key.slice(11) : key.slice(5), freshInputTokens: freshInputTokens ?? 0,
      cacheReadTokens: cacheReadTokens ?? 0, cacheWriteTokens: cacheWriteTokens ?? 0, visibleOutputTokens: visibleOutputTokens ?? 0,
      reasoningTokens: reasoningTokens ?? 0, totalTokens: totalTokens ?? 0, estimatedCostUsd, cacheHitRate, requests, errors, ttftP50Ms, avgTps };
  });
}

const errorField = { "429": "rateLimit", "5xx": "server", timeout: "timeout", network: "network", other: "other" } as const;
const sample = (value?: number): Histogram | undefined => value === undefined ? undefined :
  { [Math.min(23, Math.floor(Math.log2(1 + value)))]: [1, value] };
export function ledgerBucket(row: UnifiedUsageLedgerEntry, local?: LocalUsageEntry): UsageBucket {
  if (local) return localBucket(local);
  const date = new Date(row.ts), known = !row.error || row.totalTokens > 0;
  return {
    ...row, date: dateKey(date), hour: date.getHours(), priceSource: row.priceSource ?? "unpriced",
    cacheSavedUsd: row.cacheSavedUsd ?? null, unpricedRequests: row.unpricedRequests ?? Number(known && row.estimatedCostUsd === null),
    requests: 1, errors: Number(row.error), failoverSaves: Number(Boolean(row.failoverSaved)),
    usageKnownRequests: Number(known), usageUnknownRequests: Number(!known), inputTokens: inputTokens(row), outputTokens: outputTokens(row),
    errorBreakdown: row.error ? { [errorField[row.errorKind ?? "other"]]: 1 } : undefined,
    ttftHist: sample(row.ttftMs), durHist: sample(row.durationMs), tpsHist: sample(row.tps), tpsCount: Number(row.tps !== undefined), tpsSum: row.tps ?? 0,
  };
}
