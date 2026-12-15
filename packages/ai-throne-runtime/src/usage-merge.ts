import { createHash } from "node:crypto";
import type { GatewayUsageFeed, HarnessUsageRecord, RuntimeTurnUsageRecord, UnifiedUsageLedgerEntry } from "@hikoo-core/ai-law-contracts";
import type { Resource } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin } from "@hikoo-core/ai-tide-core";

export interface LocalUsageEntry extends UnifiedUsageLedgerEntry {
  targetId: string;
  nativeSessionId?: string;
  responseId?: string;
  nativeRecordId?: string;
  filePath?: string;
  sourceKind?: HarnessUsageRecord["sourceKind"];
  gatewayRouted?: boolean;
  hasCacheRead?: true;
  hasCacheWrite?: true;
}

const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;

export function offlineUsageEntry(targetId: string, row: HarnessUsageRecord, filePath: string): LocalUsageEntry | undefined {
  if (!text(row.id) || !text(row.ts) || !Number.isFinite(Date.parse(row.ts))) return;
  const cacheReadTokens = amount(row.cacheReadTokens), cacheWriteTokens = amount(row.cacheWriteTokens);
  const cache = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const input = amount(row.inputTokens), reasoningTokens = amount(row.reasoningTokens) ?? 0;
  const freshInputTokens = amount(row.freshInputTokens) ?? (input === undefined ? undefined : Math.max(0, input - cache));
  const output = amount(row.outputTokens);
  const visibleOutputTokens = output === undefined ? amount(row.visibleOutputTokens) ?? (row.reasoningTokens === undefined ? undefined : 0)
    : Math.max(0, output - reasoningTokens);
  if (freshInputTokens === undefined || visibleOutputTokens === undefined) return;
  const subscribed = row.sourceKind === "account-pool" || row.accountId !== undefined;
  const gatewayRouted = typeof row.gatewayRouted === "boolean" ? row.gatewayRouted : undefined;
  return {
    id: createHash("sha256").update(JSON.stringify([targetId, row.id])).digest("hex"),
    ts: new Date(row.ts).toISOString(), targetId, nativeOrigin: "offline", nativeRecordId: row.id, filePath, sourceKind: row.sourceKind,
    nativeSessionId: text(row.nativeSessionId) ?? text(row.executionId), responseId: text(row.responseId), gatewayRouted,
    identityId: text(row.identityId), accountId: text(row.accountId), memberId: text(row.memberId), workspaceId: text(row.workspaceId),
    workspacePath: text(row.workspacePath), model: text(row.model) ?? "(unknown)", upstreamModel: text(row.upstreamModel), error: false,
    source: subscribed ? "account-pool" : gatewayRouted ? "gateway" : "native",
    priceSource: subscribed ? "subscription" : "unpriced", billing: subscribed ? "subscription" : undefined,
    estimatedCostUsd: null, unpricedRequests: subscribed ? 0 : 1,
    freshInputTokens, visibleOutputTokens, reasoningTokens, cacheReadTokens: cacheReadTokens ?? 0,
    cacheWriteTokens: cacheWriteTokens ?? 0, totalTokens: freshInputTokens + cache + visibleOutputTokens + reasoningTokens,
    ...(cacheReadTokens !== undefined && { hasCacheRead: true }), ...(cacheWriteTokens !== undefined && { hasCacheWrite: true }),
  };
}

export function usageAccountBindings(resources: readonly Resource[]): ReadonlyMap<string, string> {
  return new Map(resources.flatMap(row => row.kind === "identity" && row.accountId ? [[row.id, row.accountId]] : []));
}

type SubscriptionPricing = {
  accountId?: string; billing: "subscription"; estimatedCostUsd: null; priceSource: "subscription"; unpricedRequests: 0;
};
export function enforceSubscription<T extends {
  accountId?: string; identityId?: string; routeMode?: RuntimeTurnUsageRecord["routeMode"];
  billing?: "api" | "subscription"; estimatedCostUsd?: number | null;
  priceSource?: UnifiedUsageLedgerEntry["priceSource"]; unpricedRequests?: number;
}>(row: T, accounts: ReadonlyMap<string, string>): T | (Omit<T, keyof SubscriptionPricing> & SubscriptionPricing) {
  // A Feed row with recorded API billing keeps its price after the identity is rebound.
  if (row.billing === "api") return row;
  const accountId = row.accountId ?? (row.identityId ? accounts.get(row.identityId) : undefined);
  if (accountId === undefined && row.billing !== "subscription" && row.routeMode !== "account") return row;
  return { ...row, accountId, billing: "subscription", estimatedCostUsd: null, priceSource: "subscription", unpricedRequests: 0 };
}

function runtimeEntry(turn: RuntimeTurnUsageRecord): LocalUsageEntry {
  const cost = turn.routeMode === "native" ? turn.estimatedCostUsd : undefined;
  return {
    id: turn.id, ts: turn.ts, targetId: turn.targetId, model: turn.model, nativeOrigin: "runtime",
    gatewayId: turn.gatewayId, workspaceId: turn.workspaceId, workspacePath: turn.workspacePath,
    memberId: turn.memberId, identityId: turn.identityId, accountId: turn.accountId,
    source: turn.routeMode === "account" ? "account-pool" : turn.routeMode,
    billing: turn.routeMode === "account" ? "subscription" : undefined,
    priceSource: cost === undefined ? "unpriced" : "native",
    estimatedCostUsd: cost ?? null, unpricedRequests: cost === undefined ? 1 : 0,
    error: false, totalTokens: turn.inputTokens + turn.outputTokens, freshInputTokens: turn.freshInputTokens,
    cacheReadTokens: turn.cacheReadTokens ?? 0, cacheWriteTokens: turn.cacheWriteTokens ?? 0,
    reasoningTokens: turn.reasoningTokens ?? 0, visibleOutputTokens: turn.visibleOutputTokens,
    ...(turn.cacheReadTokens !== undefined && { hasCacheRead: true }), ...(turn.cacheWriteTokens !== undefined && { hasCacheWrite: true }),
  };
}

export const inputTokens = (row: UnifiedUsageLedgerEntry) => row.freshInputTokens + row.cacheReadTokens + row.cacheWriteTokens;
export const outputTokens = (row: UnifiedUsageLedgerEntry) => row.visibleOutputTokens + row.reasoningTokens;
const ordered = (a: UnifiedUsageLedgerEntry, b: UnifiedUsageLedgerEntry) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id);
const modelKey = (model: string) => model.trim().toLowerCase().replace(/^[^/]+\//, "");
const models = (row: Pick<UnifiedUsageLedgerEntry, "model" | "upstreamModel">) =>
  [row.model, row.upstreamModel ?? ""].map(modelKey).filter(model => model && model !== "(unknown)");
const closeModels = (a: Parameters<typeof models>[0], b: Parameters<typeof models>[0]) => {
  const left = models(a), right = models(b);
  return !left.length || !right.length || left.some(model => right.includes(model));
};
function pathsOverlap(a: string, b: string) {
  const path = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");
  const left = path(a), right = path(b);
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}
type Scope = Pick<UnifiedUsageLedgerEntry, "targetId" | "accountId" | "identityId" | "workspaceId" | "workspacePath" | "memberId">;
function scopesMatch(a: Scope, b: Scope) {
  const keys = ["targetId", "accountId", "identityId", "workspaceId", "memberId"] as const;
  return keys.every(key => !a[key] || !b[key] || a[key] === b[key]) &&
    (Boolean(a.workspaceId && b.workspaceId) || !a.workspacePath || !b.workspacePath || pathsOverlap(a.workspacePath, b.workspacePath));
}
function sharedSeat(a: Scope, b: Scope) {
  return Boolean(a.memberId && a.workspaceId && a.memberId === b.memberId && a.workspaceId === b.workspaceId ||
    a.workspacePath && b.workspacePath && pathsOverlap(a.workspacePath, b.workspacePath));
}
const nativeKey = (row: { targetId: string }, id: string) => JSON.stringify([row.targetId, id]);
const seatKey = (row: Scope) => JSON.stringify([row.targetId, row.memberId, row.memberId ? row.workspaceId : undefined]);
function index<T>(rows: Map<string, T[]>, key: string, row: T) {
  const list = rows.get(key);
  if (list) list.push(row);
  else rows.set(key, [row]);
}

export type RecordedUsageBilling = Pick<UnifiedUsageLedgerEntry, "billing" | "accountId">;

export function mergeUsageSources(
  runtime: readonly RuntimeTurnUsageRecord[], offline: readonly LocalUsageEntry[], feed: GatewayUsageFeed | undefined,
  accounts: ReadonlyMap<string, string>, recordDirs: ReadonlyMap<string, string> | undefined,
  previousGatewayBilling: ReadonlyMap<string, RecordedUsageBilling>,
) {
  const turns = runtime.map(turn => ({ turn, entry: runtimeEntry(turn), directory: recordDirs?.get(turn.recordId), matchedFile: undefined as string | undefined,
    from: Date.parse(turn.startedAt) - 5_000, to: Date.parse(turn.ts) + 15_000 }));
  const gatewayBilling = new Map<string, RecordedUsageBilling>();
  const byResponse = new Map<string, typeof turns>(), bySession = new Map<string, typeof turns>(), bySeat = new Map<string, typeof turns>();
  for (const item of turns) {
    const { turn, entry } = item;
    const recorded = previousGatewayBilling.get(turn.id);
    if (recorded) gatewayBilling.set(turn.id, recorded);
    for (const id of turn.responseIds ?? []) index(byResponse, nativeKey(turn, id), item);
    if (turn.nativeSessionId) index(bySession, nativeKey(turn, turn.nativeSessionId), item);
    index(bySeat, seatKey(entry), item);
  }
  let dedupedNativeCount = 0;
  const remaining = offline.filter(row => {
    const compatible = (item: typeof turns[number]) => {
      if (!scopesMatch(row, item.entry)) return false;
      if (row.filePath && (item.directory ? !isPathWithin(item.directory, row.filePath) : item.matchedFile && item.matchedFile !== row.filePath)) return false;
      return row.source === item.entry.source || row.source === "native" && row.sourceKind === undefined && row.gatewayRouted === undefined;
    };
    const time = Date.parse(row.ts);
    const inTurn = (item: typeof turns[number]) => time >= item.from && time <= item.to && compatible(item);
    const exact = [row.responseId, row.nativeRecordId].flatMap(id => id ? byResponse.get(nativeKey(row, id)) ?? [] : []).find(compatible);
    const timed = row.nativeSessionId ? bySession.get(nativeKey(row, row.nativeSessionId))?.find(inTurn)
      : bySeat.get(seatKey(row))?.find(item => inTurn(item) && sharedSeat(row, item.entry) && closeModels(row, item.entry));
    const matched = exact ?? timed;
    if (!matched) return true;
    matched.matchedFile ??= row.filePath;
    const { entry } = matched;
    entry.workspaceId ??= row.workspaceId;
    entry.memberId ??= row.memberId;
    entry.identityId ??= row.identityId;
    entry.accountId ??= row.accountId;
    if (row.billing === "subscription") entry.billing = "subscription";
    dedupedNativeCount++;
    return false;
  });
  const gateway = [...(feed?.recentLedger ?? [])].sort(ordered);
  const ledgerWindowStart = gateway[0]?.ts;
  const candidates = new Map<string, typeof gateway>();
  const matchKey = (kind: string, value: string, row: UnifiedUsageLedgerEntry) => JSON.stringify([kind, value, outputTokens(row)]);
  for (const entry of gateway) {
    if (entry.error && entry.totalTokens === 0) continue;
    if (entry.targetId) index(candidates, matchKey("target", entry.targetId, entry), entry);
    for (const model of new Set(models(entry))) index(candidates, matchKey("model", model, entry), entry);
  }
  const claimed = new Set<string>();
  const findGateway = (row: LocalUsageEntry, from: number, to: number, explicit: boolean) => {
    const expected = inputTokens(row);
    const entries = [...new Set([...(candidates.get(matchKey("target", row.targetId, row)) ?? []),
      ...models(row).flatMap(model => candidates.get(matchKey("model", model, row)) ?? [])])];
    const match = entries.filter(entry => {
      const time = Date.parse(entry.ts);
      return time >= from && time <= to && !claimed.has(entry.id) && scopesMatch(row, entry) && closeModels(row, entry) &&
        (explicit || entry.externalKeyId || row.nativeOrigin === "offline" && row.gatewayRouted === undefined) &&
        (!row.gatewayId || row.gatewayId === entry.gatewayId || row.gatewayId === entry.groupId) &&
        Math.abs(expected - inputTokens(entry)) <= Math.max(10, expected * 0.01);
    }).sort((a, b) => Math.abs(Date.parse(a.ts) - Date.parse(row.ts)) - Math.abs(Date.parse(b.ts) - Date.parse(row.ts)) || ordered(a, b))[0];
    if (match) claimed.add(match.id);
    return match;
  };
  // The recent ledger already accounts for its share of each bucket. Only the residual can cover older local turns.
  type BucketCapacity = { bucket: GatewayUsageFeed["buckets"][number]; requests: number; input: number; output: number };
  const gatewayBuckets = new Map<string, BucketCapacity[]>();
  for (const bucket of feed?.buckets ?? []) {
    index(gatewayBuckets, bucket.date, { bucket, requests: bucket.requests, input: bucket.inputTokens, output: bucket.outputTokens });
  }
  const bucketCandidates = (row: UnifiedUsageLedgerEntry) => {
    const stamp = new Date(row.ts);
    const date = new Date(stamp.getTime() - stamp.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    return (gatewayBuckets.get(date) ?? []).filter(({ bucket }) => (bucket.hour === undefined || bucket.hour === stamp.getHours()) &&
      (!row.gatewayId || row.gatewayId === bucket.gatewayId || row.gatewayId === bucket.groupId) &&
      scopesMatch(row, bucket) && closeModels(row, bucket));
  };
  const spend = (capacity: BucketCapacity, row: UnifiedUsageLedgerEntry) => {
    capacity.requests--;
    capacity.input -= inputTokens(row);
    capacity.output -= outputTokens(row);
  };
  for (const row of gateway) {
    const matches = bucketCandidates(row).filter(({ bucket }) => bucket.gatewayId === row.gatewayId && bucket.groupId === row.groupId &&
      bucket.model === row.model && bucket.upstreamModel === row.upstreamModel && bucket.billing === row.billing &&
      bucket.targetId === row.targetId && bucket.workspaceId === row.workspaceId && bucket.workspacePath === row.workspacePath &&
      bucket.memberId === row.memberId && bucket.identityId === row.identityId && bucket.externalKeyId === row.externalKeyId);
    const exact = matches.find(({ bucket }) => bucket.hour !== undefined) ?? matches[0];
    if (exact) spend(exact, row);
  }
  const covered = (row: LocalUsageEntry) => {
    if (Date.parse(row.ts) < (feed?.earliestGatewayBucketMs ?? -Infinity)) return false;
    const keys = models(row);
    const capacity = bucketCandidates(row).find(item => item.requests > 0 && item.input >= inputTokens(row) && item.output >= outputTokens(row) &&
      models(item.bucket).some(model => keys.includes(model)));
    if (!capacity) return false;
    spend(capacity, row);
    return true;
  };
  const retained = [...turns.map(item => item.entry), ...remaining].sort(ordered).filter(row => {
    if (!feed || row.source === "account-pool") return true;
    const explicit = row.source === "gateway";
    const time = Date.parse(row.ts);
    const from = time - 120_000;
    const to = time + (row.nativeOrigin === "runtime" ? 15_000 : 120_000);
    const match = findGateway(row, from, to, explicit);
    if (match && explicit && row.nativeOrigin === "runtime" && (match.billing || match.accountId)) {
      // Keep the matched request's billing evidence for fallback while this turn is retained.
      gatewayBilling.set(row.id, { billing: match.billing, accountId: match.accountId });
    }
    const duplicate = Boolean(match) || explicit && covered(row);
    if (duplicate && row.nativeOrigin === "offline") dedupedNativeCount++;
    return !duplicate;
  });
  const local = retained.map(row => {
    const recorded = row.nativeOrigin === "runtime" ? gatewayBilling.get(row.id) : undefined;
    const priced = enforceSubscription(recorded ? { ...row, billing: recorded.billing ?? row.billing,
      accountId: recorded.accountId ?? row.accountId } : row, accounts);
    return priced.billing === "subscription" && row.source === "native" ? { ...priced, source: "account-pool" as const } : priced;
  });
  return { local, gateway: gateway.map(row => enforceSubscription(row, accounts)), gatewayBilling, ledgerWindowStart, dedupedNativeCount };
}
