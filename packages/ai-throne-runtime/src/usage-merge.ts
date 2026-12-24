import { createHash } from "node:crypto";
import { computeEquivalentApiCost, isNativeHarnessAccountId, resolveEffectiveModelPrice, resolveReferenceModelPrice,
  type CustomModelPriceRule, type GatewayUsageFeed, type HarnessUsageRecord, type RuntimeTurnUsageRecord,
  type UnifiedUsageLedgerEntry } from "@hikoo-core/ai-law-contracts";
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
    priceSource: "unpriced", billing: subscribed ? "subscription" : undefined,
    estimatedCostUsd: null, unpricedRequests: 1,
    freshInputTokens, visibleOutputTokens, reasoningTokens, cacheReadTokens: cacheReadTokens ?? 0,
    cacheWriteTokens: cacheWriteTokens ?? 0, totalTokens: freshInputTokens + cache + visibleOutputTokens + reasoningTokens,
    ...(cacheReadTokens !== undefined && { hasCacheRead: true }), ...(cacheWriteTokens !== undefined && { hasCacheWrite: true }),
  };
}

export function usageAccountBindings(resources: readonly Resource[]): ReadonlyMap<string, string> {
  return new Map(resources.flatMap(row => row.kind === "identity" && row.accountId ? [[row.id, row.accountId]] : []));
}

export function enforceSubscription<T extends {
  accountId?: string; identityId?: string; routeMode?: RuntimeTurnUsageRecord["routeMode"];
  billing?: "api" | "subscription"; source?: string;
}>(row: T, accounts: ReadonlyMap<string, string>): T | (Omit<T, "accountId" | "billing"> & { accountId?: string; billing: "subscription" }) {
  // A Feed row with recorded API billing keeps its price after the identity is rebound.
  if (row.billing === "api") return row;
  const mayInferAccount = row.billing === "subscription" || (row.routeMode ?? row.source) !== "gateway";
  const accountId = row.accountId ?? (mayInferAccount && row.identityId ? accounts.get(row.identityId) : undefined);
  if (accountId === undefined && row.billing !== "subscription" && row.routeMode !== "account") return row;
  return { ...row, accountId, billing: "subscription" };
}

function runtimeEntry(turn: RuntimeTurnUsageRecord): LocalUsageEntry {
  const cost = turn.routeMode === "native" ? amount(turn.estimatedCostUsd) : undefined;
  return {
    id: turn.id, ts: turn.ts, targetId: turn.targetId, model: turn.model, nativeOrigin: "runtime",
    gatewayId: turn.gatewayId, workspaceId: turn.workspaceId, workspacePath: turn.workspacePath,
    memberId: turn.memberId, secretaryId: turn.secretaryId, recordId: turn.recordId,
    identityId: turn.identityId, accountId: turn.accountId,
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

export function priceUsageTokens(
  tokens: Parameters<typeof computeEquivalentApiCost>[0] & {
    model: string; upstreamModel?: string; gatewayId?: string; nativeCost?: number; isLocalFree?: boolean;
  }, rules?: readonly CustomModelPriceRule[],
) {
  const nativeCost = amount(tokens.nativeCost);
  const { price, priceSource } = resolveEffectiveModelPrice({ ...tokens, hasNativeCost: nativeCost !== undefined }, rules);
  if (price) return { ...computeEquivalentApiCost(tokens, price), priceSource, unpricedRequests: 0 };
  const reference = priceSource === "native" ? resolveReferenceModelPrice(tokens.model, tokens.upstreamModel) : undefined;
  return {
    estimatedCostUsd: priceSource === "native" ? nativeCost ?? null : null, priceSource,
    cacheSavedUsd: reference ? computeEquivalentApiCost(tokens, reference).cacheSavedUsd : null,
    unpricedRequests: Number(priceSource === "unpriced"),
  };
}

export function priceLocalUsage(row: LocalUsageEntry, rules?: readonly CustomModelPriceRule[], isLocalFree?: boolean) {
  const nativeCost = row.billing !== "subscription" && row.priceSource === "native" ? row.estimatedCostUsd ?? undefined : undefined;
  return { ...row, ...priceUsageTokens({ ...row, inputTokens: inputTokens(row), outputTokens: outputTokens(row),
    nativeCost, isLocalFree, hasCacheRead: row.hasCacheRead === true }, rules) };
}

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
type Scope = Pick<UnifiedUsageLedgerEntry, "targetId" | "accountId" | "identityId" | "workspaceId" | "workspacePath" | "memberId"
  | "secretaryId" | "recordId">;
function scopesMatch(a: Scope, b: Scope) {
  const keys = ["targetId", "accountId", "identityId", "workspaceId", "memberId", "secretaryId", "recordId"] as const;
  return keys.every(key => !a[key] || !b[key] || a[key] === b[key]) &&
    (Boolean(a.workspaceId && b.workspaceId) || !a.workspacePath || !b.workspacePath || pathsOverlap(a.workspacePath, b.workspacePath));
}
function sharedSeat(a: Scope, b: Scope) {
  return Boolean(a.memberId && a.workspaceId && a.memberId === b.memberId && a.workspaceId === b.workspaceId ||
    a.workspacePath && b.workspacePath && pathsOverlap(a.workspacePath, b.workspacePath));
}
const nativeKey = (row: { targetId: string }, id: string) => JSON.stringify([row.targetId, id]);
const seatKey = (row: Scope) => JSON.stringify([row.targetId, row.memberId, row.memberId ? row.workspaceId : undefined]);
const isSessionRelativeResponseId = (id: string) => /^(?:step-\d+|\d+)$/i.test(id);
function index<T>(rows: Map<string, T[]>, key: string, row: T) {
  const list = rows.get(key);
  if (list) list.push(row);
  else rows.set(key, [row]);
}

export type RecordedUsageBilling = Pick<UnifiedUsageLedgerEntry, "billing" | "accountId">;
export type StoredTurnUsage = RuntimeTurnUsageRecord & { gatewayBilling?: RecordedUsageBilling };

function sameGatewayAttribution(a: Scope, b: Scope) {
  return a.workspaceId === b.workspaceId && a.memberId === b.memberId && a.identityId === b.identityId &&
    a.secretaryId === b.secretaryId && a.recordId === b.recordId;
}

export function mergeUsageSources(
  runtime: readonly StoredTurnUsage[], offline: readonly LocalUsageEntry[], feed: GatewayUsageFeed | undefined,
  accounts: ReadonlyMap<string, string>, recordDirs: ReadonlyMap<string, string> | undefined,
  previousGatewayBilling: ReadonlyMap<string, RecordedUsageBilling>,
  hasQueriedAttribution: (row: GatewayUsageFeed["buckets"][number] | UnifiedUsageLedgerEntry) => boolean,
) {
  const turns = runtime.map(turn => {
    const entry = runtimeEntry(turn);
    const totalInput = inputTokens(entry), totalOutput = outputTokens(entry);
    const startedMs = Date.parse(turn.startedAt), endedMs = Date.parse(turn.ts);
    return {
      turn, entry, directory: recordDirs?.get(turn.recordId),
      matchedTimedFile: undefined as string | undefined,
      claimedResponses: new Set<string>(),
      totalInput, totalOutput, matchedInput: 0, matchedOutput: 0,
      inSlack: Math.max(2, Math.round(totalInput * 0.01)),
      outSlack: Math.max(2, Math.round(totalOutput * 0.01)),
      timedMatched: false, startedMs, endedMs, from: startedMs - 5_000, to: endedMs + 15_000,
    };
  });
  const runtimeTurns = new Map(turns.map(({ turn }) => [turn.id, turn]));
  const gatewayBilling = new Map<string, RecordedUsageBilling>();
  const byResponse = new Map<string, typeof turns>(), bySession = new Map<string, typeof turns>(), bySeat = new Map<string, typeof turns>();
  for (const item of turns) {
    const { turn, entry } = item;
    const recorded = previousGatewayBilling.get(turn.id) ?? turn.gatewayBilling;
    if (recorded) gatewayBilling.set(turn.id, recorded);
    for (const id of turn.responseIds ?? []) index(byResponse, nativeKey(turn, id), item);
    if (turn.nativeSessionId) index(bySession, nativeKey(turn, turn.nativeSessionId), item);
    index(bySeat, seatKey(entry), item);
  }
  const usesDefaultNativeRoot = (item: typeof turns[number]) =>
    item.entry.source === "native" ||
    (item.entry.source === "account-pool" && Boolean(item.entry.accountId && isNativeHarnessAccountId(item.entry.accountId)));
  const inRecordedDir = (item: typeof turns[number], row: LocalUsageEntry) =>
    !row.filePath || !item.directory || isPathWithin(item.directory, row.filePath) ||
    (usesDefaultNativeRoot(item) && Boolean(item.turn.workspaceId) && row.sourceKind === undefined && row.gatewayRouted !== true) ||
    (item.entry.source === "account-pool" && Boolean(item.entry.accountId) && row.sourceKind === "account-pool" && row.accountId === item.entry.accountId);
  const compatible = (item: typeof turns[number], row: LocalUsageEntry) =>
    !(row.nativeSessionId && item.turn.nativeSessionId && row.nativeSessionId !== item.turn.nativeSessionId) &&
    scopesMatch(row, item.entry) && inRecordedDir(item, row) &&
    (row.source === item.entry.source ||
      (row.source === "native" && row.sourceKind === undefined && row.gatewayRouted === undefined) ||
      (usesDefaultNativeRoot(item) && row.source === "native" && row.sourceKind === undefined && row.gatewayRouted !== true));
  const applyOffline = (item: typeof turns[number], row: LocalUsageEntry) => {
    const { entry } = item;
    entry.workspaceId ??= row.workspaceId; entry.memberId ??= row.memberId;
    entry.identityId ??= row.identityId; entry.accountId ??= row.accountId;
    if (row.billing === "subscription") entry.billing = "subscription";
    item.matchedInput += inputTokens(row);
    item.matchedOutput += outputTokens(row);
    dedupedNativeCount++;
  };

  let dedupedNativeCount = 0;
  const claimedOffline = new Set<number>();
  // Pass 1: exact responseId / nativeRecordId reconciliation across all offline rows first.
  for (let i = 0; i < offline.length; i++) {
    const row = offline[i]!;
    for (const id of [row.responseId, row.nativeRecordId]) {
      if (!id) continue;
      const relative = isSessionRelativeResponseId(id);
      const found = byResponse.get(nativeKey(row, id))?.find(item =>
        !item.claimedResponses.has(id) &&
        (!relative || (Boolean(row.nativeSessionId) && row.nativeSessionId === item.turn.nativeSessionId)) &&
        compatible(item, row));
      if (!found) continue;
      claimedOffline.add(i);
      found.claimedResponses.add(id);
      applyOffline(found, row);
      break;
    }
  }
  // Pass 2: order-independent timed [-5s, +15s] dedup prioritizing residual fit with cumulative slack and grace-zone orphan guard.
  const canAddRow = (item: typeof turns[number], rowIn: number, rowOut: number) => {
    if (rowIn === 0 && rowOut === 0) return !item.timedMatched && item.totalInput === 0 && item.totalOutput === 0;
    if (item.matchedInput >= item.totalInput && item.matchedOutput >= item.totalOutput) return false;
    const advances = (item.matchedInput < item.totalInput && rowIn > 0) || (item.matchedOutput < item.totalOutput && rowOut > 0);
    return advances && item.matchedInput + rowIn <= item.totalInput + item.inSlack &&
      item.matchedOutput + rowOut <= item.totalOutput + item.outSlack;
  };
  const timedEligible = (item: typeof turns[number], row: LocalUsageEntry, time: number) =>
    time >= item.from && time <= item.to &&
    !(row.responseId && item.turn.responseIds?.length) &&
    !(row.responseId && isSessionRelativeResponseId(row.responseId) && (!row.nativeSessionId || row.nativeSessionId !== item.turn.nativeSessionId)) &&
    !(!item.directory && row.filePath && item.matchedTimedFile && item.matchedTimedFile !== row.filePath) &&
    compatible(item, row);
  type TimedEdge = { idx: number; item: typeof turns[number]; row: LocalUsageEntry; time: number; dist: number; rowIn: number; rowOut: number };
  const edges: TimedEdge[] = [];
  for (let i = 0; i < offline.length; i++) {
    if (claimedOffline.has(i)) continue;
    const row = offline[i]!, time = Date.parse(row.ts), rowIn = inputTokens(row), rowOut = outputTokens(row);
    const pool = row.nativeSessionId ? bySession.get(nativeKey(row, row.nativeSessionId))
      : bySeat.get(seatKey(row))?.filter(item => sharedSeat(row, item.entry) && closeModels(row, item.entry));
    for (const item of pool ?? []) {
      if (!timedEligible(item, row, time) || !canAddRow(item, rowIn, rowOut)) continue;
      const dist = time < item.startedMs ? item.startedMs - time : time > item.endedMs ? time - item.endedMs : 0;
      edges.push({ idx: i, item, row, time, dist, rowIn, rowOut });
    }
  }
  const claimTimed = (e: TimedEdge) => {
    claimedOffline.add(e.idx);
    e.item.timedMatched = true;
    if (!e.item.directory && e.row.filePath) e.item.matchedTimedFile ??= e.row.filePath;
    applyOffline(e.item, e.row);
  };
  const residualScore = (e: TimedEdge) => {
    const needIn = Math.max(0, e.item.totalInput - e.item.matchedInput);
    const needOut = Math.max(0, e.item.totalOutput - e.item.matchedOutput);
    const errIn = Math.abs(e.rowIn - needIn), errOut = Math.abs(e.rowOut - needOut);
    return { approxWhole: errIn <= e.item.inSlack && errOut <= e.item.outSlack, err: errIn + errOut, needIn, needOut };
  };
  // Step 2a: whole-turn residual matches first (order-independent across scan permutations).
  const wholeEdges = edges.filter(e => residualScore(e).approxWhole).sort((a, b) =>
    residualScore(a).err - residualScore(b).err || a.dist - b.dist || a.time - b.time || a.row.id.localeCompare(b.row.id));
  for (const e of wholeEdges) {
    if (claimedOffline.has(e.idx) || !timedEligible(e.item, e.row, e.time) || !canAddRow(e.item, e.rowIn, e.rowOut)) continue;
    if (residualScore(e).approxWhole) claimTimed(e);
  }
  // Step 2b: multi-step residual fragments, rejecting grace-zone orphans whose candidate pool cannot cover the remaining turn.
  const partialEdges = edges.filter(e => !claimedOffline.has(e.idx)).sort((a, b) =>
    residualScore(a).err - residualScore(b).err || a.dist - b.dist || a.time - b.time || a.row.id.localeCompare(b.row.id));
  for (const e of partialEdges) {
    if (claimedOffline.has(e.idx) || !timedEligible(e.item, e.row, e.time) || !canAddRow(e.item, e.rowIn, e.rowOut)) continue;
    const { approxWhole, needIn, needOut } = residualScore(e);
    if (!approxWhole && e.dist > 0) {
      let poolIn = 0, poolOut = 0;
      for (const other of edges) {
        if (other.item !== e.item || claimedOffline.has(other.idx)) continue;
        if (!e.item.directory && e.row.filePath && other.row.filePath && other.row.filePath !== e.row.filePath) continue;
        if (timedEligible(e.item, other.row, other.time)) { poolIn += other.rowIn; poolOut += other.rowOut; }
      }
      if (poolIn + e.item.inSlack < needIn || poolOut + e.item.outSlack < needOut) continue;
    }
    claimTimed(e);
  }
  const remaining = offline.filter((_, i) => !claimedOffline.has(i));
  const gateway = [...(feed?.recentLedger ?? [])].sort(ordered);
  const ledgerWindowStart = gateway[0]?.ts;
  const firstGatewayTime = Date.parse(ledgerWindowStart ?? "");
  const candidates = new Map<string, Array<{ entry: UnifiedUsageLedgerEntry; time: number }>>();
  for (const entry of gateway) {
    if (entry.error && entry.totalTokens === 0) continue;
    const candidate = { entry, time: Date.parse(entry.ts) };
    if (entry.targetId) index(candidates, "target:" + entry.targetId, candidate);
    for (const model of new Set(models(entry))) index(candidates, "model:" + model, candidate);
  }
  const claimed = new Set<string>();
  const findGateway = (row: LocalUsageEntry, turn: RuntimeTurnUsageRecord | undefined) => {
    const time = Date.parse(row.ts);
    const from = turn ? Date.parse(turn.startedAt) : time - 120_000;
    const to = turn ? time : time + 120_000;
    if (to + (turn?.responseIds?.length ? 15_000 : 0) < firstGatewayTime) return;
    const ids = new Set(turn?.responseIds ?? (row.responseId ? [row.responseId] : []));
    // Most requests of the same target or model are far away in time, so drop those before the detailed checks.
    const nearby = (key: string) => (candidates.get(key) ?? []).filter(({ time }) => time >= from - 5000 && time <= to + 15_000);
    const related = [...new Set([...nearby("target:" + row.targetId), ...models(row).flatMap(model => nearby("model:" + model))])]
      .filter(({ entry, time }) => !claimed.has(entry.id) && scopesMatch(row, entry) && closeModels(row, entry) &&
        (row.source === "gateway" || entry.externalKeyId || row.nativeOrigin === "offline" && row.gatewayRouted === undefined) &&
        (!row.gatewayId || row.gatewayId === entry.gatewayId || row.gatewayId === entry.groupId) &&
        (time >= from && time <= to || ids.has(entry.id) && time >= from - 5000 && time <= to + 15_000));
    if (!related.length) return;
    const identified = related.filter(({ entry }) => ids.has(entry.id)).map(({ entry }) => entry);
    const expectedInput = inputTokens(row), expectedOutput = outputTokens(row);
    const wholeTurn = (entries: UnifiedUsageLedgerEntry[]) =>
      entries.reduce((sum, entry) => sum + inputTokens(entry), 0) === expectedInput &&
      entries.reduce((sum, entry) => sum + outputTokens(entry), 0) === expectedOutput;
    if (identified.length) return wholeTurn(identified) ? identified : [];

    const closestRequest = (entries: UnifiedUsageLedgerEntry[]) => entries.filter(entry => outputTokens(entry) === expectedOutput &&
      Math.abs(expectedInput - inputTokens(entry)) <= Math.max(10, expectedInput * 0.01))
      .sort((a, b) => Math.abs(Date.parse(a.ts) - time) - Math.abs(Date.parse(b.ts) - time) || ordered(a, b))[0];
    const entries = related.map(({ entry }) => entry);
    if (turn) {
      const keys = models(row);
      const tagged = entries.filter(entry => entry.recordId === turn.recordId);
      const scoped = tagged.length ? tagged : entries.filter(entry => entry.recordId === undefined &&
        sameGatewayAttribution({ ...row, recordId: undefined }, entry) &&
        (row.memberId && row.workspaceId || row.secretaryId || row.identityId || sharedSeat(row, entry)));
      const first = scoped[0];
      if (first && (tagged.length > 0 || scoped.length > 1)) {
        if (!scoped.every(entry => sameGatewayAttribution(first, entry) &&
          (scoped.length === 1 || models(entry).some(model => keys.includes(model))))) return [];
        if (wholeTurn(scoped)) return scoped;
        if (row.source !== "gateway") return [];
        const single = closestRequest(scoped);
        if (single) return [single];
        if (scoped.length > 2 && scoped.length <= 12) {
          for (let mask = 1; mask < (1 << scoped.length); mask++) {
            const subset = scoped.filter((_, index) => (mask & (1 << index)) !== 0);
            if (wholeTurn(subset)) return subset;
          }
        }
        return [];
      }
      if (related.length > 1) return [];
    }
    const match = closestRequest(entries);
    return match ? [match] : [];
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
      bucket.memberId === row.memberId && bucket.identityId === row.identityId && bucket.externalKeyId === row.externalKeyId &&
      bucket.secretaryId === row.secretaryId && bucket.recordId === row.recordId && bucket.accountId === row.accountId);
    const exact = matches.find(({ bucket }) => bucket.hour !== undefined) ?? matches[0];
    if (exact) spend(exact, row);
  }
  const covered = (row: LocalUsageEntry) => {
    if (Date.parse(row.ts) < (feed?.earliestGatewayBucketMs ?? -Infinity)) return;
    const keys = models(row);
    const capacities = bucketCandidates(row).filter(item => hasQueriedAttribution(item.bucket) &&
      item.requests > 0 && item.input >= inputTokens(row) && item.output >= outputTokens(row) &&
      models(item.bucket).some(model => keys.includes(model)));
    const [capacity] = capacities;
    if (!capacity) return;
    spend(capacity, row);
    return { billingEvidence: capacities.length === 1 ? capacity.bucket : undefined };
  };
  const retained = [...turns.map(item => item.entry), ...remaining].sort(ordered).filter(row => {
    if (!feed || row.source === "account-pool") return true;
    const explicit = row.source === "gateway";
    const turn = runtimeTurns.get(row.id);
    const matches = findGateway(row, turn);
    for (const match of matches ?? []) claimed.add(match.id);
    const capacity = matches === undefined && explicit ? covered(row) : undefined;
    const evidence = matches?.length ? matches[0] : capacity?.billingEvidence;
    if (turn && explicit && (evidence?.billing || evidence?.accountId) &&
        (!matches || matches.every(match => match.billing === evidence.billing && match.accountId === evidence.accountId))) {
      gatewayBilling.set(row.id, { billing: evidence.billing, accountId: evidence.accountId });
    }
    // Legacy gateway entries can cover a turn globally while lacking the IDs needed for a scoped query.
    const duplicate = (matches?.length && matches.every(hasQueriedAttribution)) || capacity;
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
