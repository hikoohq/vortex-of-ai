import { isLocalUsageFree, type GatewayUsageFeed, type RuntimeTurnUsageRecord, type UnifiedUsageLedgerEntry, type UnifiedUsageLedgerQuery,
  type UnifiedUsageLedgerResult, type UnifiedUsageNativeMeta, type UnifiedUsageQuery, type UnifiedUsageSummary } from "@hikoo-core/ai-law-contracts";
import { isProviderGateway, type Resource } from "@hikoo-core/ai-scroll-spec";
import { hikooIdSchema, parseWithSchema, z } from "@hikoo-core/ai-tide-core";
import type { PluginLease } from "./session-helpers.js";
import { quotaUsage, type QuotaConsumptionStore } from "./quota-consumption-store.js";
import { enforceSubscription, mergeUsageSources, priceLocalUsage, usageAccountBindings, type RecordedUsageBilling } from "./usage-merge.js";
import { NativeUsageScanner, type NativeUsageReader } from "./usage-native-scanner.js";
import { dateKey, inWindow, ledgerBucket, localBucket, UsageAggregate, usageSeries, usageWindows, validDate } from "./usage-stats.js";
import { matchesLedger, matchesUsage, publicUsageEntry, safeUsageText, unattributed, usageFacets, usageHeatmap, usageLabels, usageRow } from "./usage-view.js";

const text = z.string().max(160).optional();
const date = z.string().refine(validDate, "Expected a calendar date in YYYY-MM-DD format.").optional();
const queryInput = z.strictObject({
  workspaceId: text, workspacePath: z.string().max(1024).optional(), memberId: text, identityId: text, accountId: text,
  secretaryId: z.union([hikooIdSchema, z.literal(unattributed)]).optional(), recordId: z.string().min(1).max(256).optional(),
  targetId: text, model: text, gatewayId: text, groupId: text, externalKeyId: text,
  range: z.enum(["today", "24h", "7d", "30d", "90d", "custom"]).optional(), fromDate: date, toDate: date,
  source: z.enum(["all", "gateway", "account-pool", "native"]).optional(),
  groupBy: z.enum(["workspace", "member", "secretary", "identity", "account", "target", "model", "source", "provider", "group", "external-key", "date", "detail"]).optional(),
});
const ledgerInput = queryInput.extend({
  date, status: z.union([z.enum(["all", "success", "ok", "error", "429", "5xx", "timeout", "network", "other"]), z.int().min(100).max(599)]).optional(),
  failoverOnly: z.boolean().optional(), preset: z.enum(["top-tokens", "slow-ttft", "errors-failover"]).optional(),
  sortBy: z.enum(["ts", "totalTokens", "estimatedCostUsd", "ttftMs", "durationMs", "tps"]).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(), limit: z.int().min(1).max(500).optional(),
});
const refreshInput = z.strictObject({});
const GATEWAY_PLUGIN = "hikoo.gate-of-ai";
const GATEWAY_TIMEOUT_MS = 2450;

async function readGateway(leasePlugin: (id: string) => Promise<PluginLease>): Promise<GatewayUsageFeed | undefined> {
  let lease: PluginLease | undefined;
  let expired = false;
  const release = () => { lease?.release(); lease = undefined; };
  const call = async () => {
    try {
      lease = await leasePlugin(GATEWAY_PLUGIN);
      if (expired) return;
      const feed = await lease.call<GatewayUsageFeed>("gateway.usage.feed", {}, { callerKind: "plugin", callerId: "vortex.core" });
      if (Array.isArray(feed?.buckets) && Array.isArray(feed.recentLedger)) return feed;
    } catch { /* An unavailable gateway does not prevent local usage queries. */ }
    finally { release(); }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => { expired = true; release(); resolve(undefined); }, GATEWAY_TIMEOUT_MS);
  });
  return Promise.race([call(), timeout]).finally(() => clearTimeout(timer));
}

/** Lets the service answer other requests between the steps of a query, which can cover more than 100,000 records. */
const pause = () => new Promise<void>(resolve => setImmediate(resolve));

interface UsageServices {
  native?: NativeUsageReader;
  runtime(now: Date): RuntimeTurnUsageRecord[];
  rememberGatewayBilling?(evidence: ReadonlyMap<string, RecordedUsageBilling>): Promise<void>;
  quotaConsumption?: Pick<QuotaConsumptionStore, "entries">;
  resources(): Promise<Resource[]>;
  accounts(): Promise<ReadonlyMap<string, string>>;
  leasePlugin?(id: string): Promise<PluginLease>;
}

export class UnifiedUsageService {
  private readonly scanner: NativeUsageScanner;
  private gatewayPending?: Promise<GatewayUsageFeed | undefined>;
  private gatewayBilling = new Map<string, RecordedUsageBilling>();

  constructor(privateRoot: string, private readonly services: UsageServices) {
    this.scanner = new NativeUsageScanner(privateRoot, services.native);
  }

  private gateway() {
    const lease = this.services.leasePlugin;
    return lease ? this.gatewayPending ??= readGateway(lease).finally(() => { this.gatewayPending = undefined; }) : undefined;
  }

  async customModelPrices() {
    return (await this.gateway())?.customRules;
  }

  private async data(now: Date, query: UnifiedUsageQuery) {
    const [native, feed, resources, accounts] = await Promise.all([
      this.scanner.read(), this.gateway(), this.services.resources(), this.services.accounts(),
    ]);
    const identities = usageAccountBindings(resources);
    const labels = await usageLabels(resources, accounts, feed);
    // Resolve registered workspace paths before comparing records from different sources.
    const runtime = this.services.runtime(now).map(row => {
      const { workspaceId } = labels.scope({ ...row, source: "native" });
      return { ...row, workspaceId };
    });
    const offline = native.entries.map(labels.scope);
    const gateways = new Map(resources.flatMap(row => row.kind === "gateway" ? [[row.id, row] as const] : []));
    const gatewayFree = (row: Pick<UnifiedUsageLedgerEntry, "gatewayId" | "model" | "upstreamModel">) => {
      const gateway = row.gatewayId === undefined ? undefined : gateways.get(row.gatewayId);
      return gateway && isProviderGateway(gateway) && isLocalUsageFree(gateway, row.upstreamModel ?? row.model);
    };
    await pause();
    const attribution = { secretaryId: query.secretaryId, recordId: query.recordId };
    const { local: merged, gateway, gatewayBilling, ledgerWindowStart, dedupedNativeCount } = mergeUsageSources(
      runtime, offline, feed, identities, native.recordDirs, this.gatewayBilling, row => matchesUsage(row, attribution), gatewayFree,
    );
    this.gatewayBilling = gatewayBilling;
    if (feed && gatewayBilling.size) await this.services.rememberGatewayBilling?.(gatewayBilling)
      .catch(() => console.warn("[throne:usage] Failed to save gateway billing evidence."));
    await pause();
    const local = merged.map(row => {
      const isLocalFree = row.localFree ?? gatewayFree(row) ?? false;
      return priceLocalUsage(row, feed?.customRules, isLocalFree);
    });
    const nativeMeta = { ...native.meta, ledgerWindowStart, dedupedNativeCount,
      notices: native.meta.notices?.flatMap(value => safeUsageText(value, 1024) ?? []),
    };
    const buckets = [
      ...local.map(row => labels.scope(localBucket(row))),
      ...(feed?.buckets ?? []).map(row => labels.scope(enforceSubscription(row, identities))),
    ];
    await pause();
    return { local, gateway, nativeMeta, feed, buckets, labels };
  }

  async summary(raw: Record<string, unknown>, now = new Date()): Promise<UnifiedUsageSummary> {
    const query: UnifiedUsageQuery = parseWithSchema(queryInput, raw, "usage.unified.summary");
    const { range, current, previous } = usageWindows(query, now);
    const { groupBy = "workspace", source = "all", gatewayId } = query;
    const [{ buckets, feed, labels, nativeMeta, local }, observations] = await Promise.all([
      this.data(now, query), this.services.quotaConsumption?.entries(now) ?? [],
    ]);
    const quota = quotaUsage(observations, current, query, groupBy, labels);
    const currentBuckets = buckets.filter(bucket => inWindow(bucket.date, bucket.hour, current));
    const selected = currentBuckets.filter(bucket => matchesUsage(bucket, query));
    const totals = new UsageAggregate(), previousTotals = new UsageAggregate();
    const rowGroups = new Map<string, { row: ReturnType<typeof usageRow>; aggregate: UsageAggregate }>();
    for (const bucket of selected) {
      totals.add(bucket);
      const row = usageRow(bucket, groupBy, labels.gatewayName);
      const group = rowGroups.get(row.key) ?? { row, aggregate: new UsageAggregate() };
      group.aggregate.add(bucket);
      rowGroups.set(row.key, group);
    }
    for (const bucket of buckets) if (inWindow(bucket.date, bucket.hour, previous) && matchesUsage(bucket, query)) previousTotals.add(bucket);
    const rows = [...rowGroups.values()].map(({ row, aggregate }) => ({ ...row, ...aggregate.totals(),
      source: aggregate.source ?? "native", priceSource: aggregate.priceSource ?? "unpriced", billing: aggregate.billing ?? undefined,
      ...(quota.rows.has(row.key) && { quotaConsumption: quota.rows.get(row.key) }),
    })).sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0) || a.key.localeCompare(b.key));
    await pause();
    const updatedAt = [feed?.updatedAt, local.at(-1)?.ts, nativeMeta.scannedAt, observations.at(-1)?.ts]
      .filter(value => value !== undefined).sort().at(-1);
    return {
      range, groupBy, source, gatewayId, fromDate: current.fromDate, toDate: current.toDate, updatedAt, gatewayAvailable: feed !== undefined,
      totals: totals.totals(), previousTotals: previousTotals.totals(), rows, series: usageSeries(selected, current, now),
      heatmap: usageHeatmap(selected, current, query, feed), facets: usageFacets(currentBuckets.filter(bucket => source === "all" || bucket.source === source), labels.gatewayName),
      nativeMeta, hasLegacyBuckets: selected.some(bucket => bucket.hour === undefined),
      ...(quota.summary && { quotaConsumption: quota.summary }),
    };
  }

  async ledger(raw: Record<string, unknown>, now = new Date()): Promise<UnifiedUsageLedgerResult> {
    const query: UnifiedUsageLedgerQuery = parseWithSchema(ledgerInput, raw, "usage.unified.ledger");
    const { current } = usageWindows(query, now);
    const { local, gateway, labels, feed } = await this.data(now, query);
    const entries = [...local, ...gateway].map(labels.scope).filter(row => {
      const time = new Date(row.ts);
      return time.getTime() >= current.start && time.getTime() < current.end &&
        (!query.date || query.date === dateKey(time)) && matchesLedger(row, query);
    });
    const sortBy = query.sortBy ?? (query.preset === "slow-ttft" ? "ttftMs" : query.preset === "top-tokens" ? "totalTokens" : "ts");
    const direction = query.sortDir === "asc" ? 1 : -1;
    const newest = (a: UnifiedUsageLedgerEntry, b: UnifiedUsageLedgerEntry) => b.ts.localeCompare(a.ts) || a.id.localeCompare(b.id);
    entries.sort((a, b) => {
      const left = a[sortBy], right = b[sortBy];
      if (left == null || right == null) return left == null && right == null ? newest(a, b) : left == null ? 1 : -1;
      const order = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
      return order * direction || newest(a, b);
    });
    const locals = new Map(local.map(row => [row.id, row]));
    const buckets = entries.map(row => ledgerBucket(row, locals.get(row.id)));
    return {
      totalMatched: entries.length, entries: entries.slice(0, query.limit ?? 100).map(publicUsageEntry),
      series: usageSeries(buckets, current, now), gatewayAvailable: feed !== undefined,
    };
  }

  async refresh(raw: Record<string, unknown>): Promise<UnifiedUsageNativeMeta> {
    parseWithSchema(refreshInput, raw, "usage.unified.refresh");
    const { meta } = await this.scanner.refresh();
    return { ...meta, notices: meta.notices?.flatMap(value => safeUsageText(value, 1024) ?? []) };
  }
}
