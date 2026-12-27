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
  granularity?: "turn";
  startedAt?: string;
  hasCacheRead?: true;
  hasCacheWrite?: true;
  localFree?: boolean;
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
    recordId: text(row.recordId), secretaryId: text(row.secretaryId), gatewayId: text(row.gatewayId),
    granularity: row.granularity, startedAt: row.startedAt,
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

type RecordedRequest = Pick<UnifiedUsageLedgerEntry, "id" | "ts" | "gatewayId" | "groupId" | "model" | "upstreamModel" | "secretaryId" | "recordId"> & {
  inputTokens: number;
  outputTokens: number;
};
export type RecordedUsageBilling = Pick<UnifiedUsageLedgerEntry, "billing" | "accountId"> & {
  localFree?: boolean;
  requests?: RecordedRequest[];
};
export type StoredTurnUsage = RuntimeTurnUsageRecord & { gatewayBilling?: RecordedUsageBilling };
type GatewayBucket = GatewayUsageFeed["buckets"][number];
type GatewayRoute = Pick<UnifiedUsageLedgerEntry, "gatewayId" | "groupId" | "model" | "upstreamModel">;
type GatewayEvidence = Pick<UnifiedUsageLedgerEntry, "billing" | "accountId" | "priceSource">;
type Capacity = { requests: number; input: number; output: number };
type BucketCapacity = Capacity & { bucket: GatewayBucket; start: number; end: number };

function recordedRequest(row: UnifiedUsageLedgerEntry): RecordedRequest {
  const { id, ts, gatewayId, groupId, model, upstreamModel, secretaryId, recordId } = row;
  return { id, ts, gatewayId, groupId, model, upstreamModel, secretaryId, recordId, inputTokens: inputTokens(row), outputTokens: outputTokens(row) };
}

function matchesRoute(row: GatewayRoute, candidate: GatewayRoute) {
  return (!row.groupId || row.groupId === candidate.groupId) &&
    (!row.gatewayId || row.gatewayId === candidate.gatewayId || row.gatewayId === candidate.groupId);
}

function sameRoute(row: GatewayRoute, candidate: GatewayRoute) {
  return row.gatewayId === candidate.gatewayId && row.groupId === candidate.groupId &&
    row.model === candidate.model && row.upstreamModel === candidate.upstreamModel;
}

function localDate(time: Date) {
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function bucketKey(date: string, hour: number | undefined, row: GatewayBucket | UnifiedUsageLedgerEntry) {
  const { gatewayId, groupId, model, upstreamModel, billing, targetId, workspaceId, workspacePath, memberId,
    identityId, externalKeyId, secretaryId, recordId, accountId } = row;
  return JSON.stringify([date, hour, gatewayId, groupId, model, upstreamModel, billing ?? "api", targetId, workspaceId, workspacePath,
    memberId, identityId, externalKeyId, secretaryId, recordId, accountId]);
}

function fits(capacity: Capacity, input: number, output: number) {
  return capacity.requests > 0 && capacity.input >= input && capacity.output >= output;
}

function spend(capacity: Capacity, input: number, output: number) {
  capacity.requests--;
  capacity.input -= input;
  capacity.output -= output;
}

function buildGatewayBuckets(buckets: readonly GatewayBucket[], ledger: readonly UnifiedUsageLedgerEntry[]) {
  const byKey = new Map<string, BucketCapacity[]>(), byDate = new Map<string, BucketCapacity[]>();
  for (const bucket of buckets) {
    const { date, hour, requests, inputTokens: input, outputTokens: output, priceSource } = bucket;
    const key = bucketKey(date, hour, bucket);
    const existing = byKey.get(key)?.find(item => item.bucket.priceSource === priceSource);
    if (existing) {
      existing.requests += requests;
      existing.input += input;
      existing.output += output;
      continue;
    }
    const time = new Date(date + "T00:00:00");
    const start = hour === undefined ? time.getTime() : time.setHours(hour);
    const end = hour === undefined ? time.setDate(time.getDate() + 1) : time.setHours(hour + 1);
    const capacity = { bucket, start, end, requests, input, output };
    index(byKey, key, capacity);
    index(byDate, date, capacity);
  }
  // Subtract the ledger's share before applying any historical turn coverage.
  for (const row of ledger) {
    const time = new Date(row.ts);
    if (!Number.isFinite(time.getTime())) continue;
    const date = localDate(time), input = inputTokens(row), output = outputTokens(row);
    const eligible = [time.getHours(), undefined].flatMap(hour => byKey.get(bucketKey(date, hour, row)) ?? [])
      .filter(item => fits(item, input, output));
    const capacity = eligible.find(item => item.bucket.priceSource === row.priceSource) ??
      eligible.find(item => row.priceSource === undefined || item.bucket.priceSource === undefined);
    if (capacity) spend(capacity, input, output);
  }
  return byDate;
}

function sameGatewayAttribution(a: Scope, b: Scope) {
  return a.workspaceId === b.workspaceId && a.memberId === b.memberId && a.identityId === b.identityId &&
    a.secretaryId === b.secretaryId && a.recordId === b.recordId;
}

export function mergeUsageSources(
  runtime: readonly StoredTurnUsage[], offline: readonly LocalUsageEntry[], feed: GatewayUsageFeed | undefined,
  accounts: ReadonlyMap<string, string>, recordDirs: ReadonlyMap<string, string> | undefined,
  previousGatewayBilling: ReadonlyMap<string, RecordedUsageBilling>,
  hasQueriedAttribution: (row: GatewayUsageFeed["buckets"][number] | UnifiedUsageLedgerEntry) => boolean,
  gatewayFree: ReadonlyMap<string, boolean>,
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
    entry.recordId ??= row.recordId; entry.secretaryId ??= row.secretaryId; entry.gatewayId ??= row.gatewayId;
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
  const gatewayById = new Map(gateway.map(entry => [entry.id, entry]));
  const gatewayByRecord = new Map<string, UnifiedUsageLedgerEntry[]>();
  const candidates = new Map<string, Array<{ entry: UnifiedUsageLedgerEntry; time: number }>>();
  for (const entry of gateway) {
    if (entry.error && entry.totalTokens === 0) continue;
    const candidate = { entry, time: Date.parse(entry.ts) };
    if (entry.targetId) index(candidates, "target:" + entry.targetId, candidate);
    for (const model of new Set(models(entry))) index(candidates, "model:" + model, candidate);
    if (entry.recordId) index(gatewayByRecord, entry.recordId, entry);
  }
  const claimed = new Set<string>();
  const findGateway = (row: LocalUsageEntry, turn: RuntimeTurnUsageRecord | undefined) => {
    const time = Date.parse(row.ts);
    const offlineTurn = row.granularity === "turn";
    const from = turn ? Date.parse(turn.startedAt) : offlineTurn ? Date.parse(row.startedAt ?? "") : time - 120_000;
    const to = turn || offlineTurn ? time : time + 120_000;
    if (offlineTurn && (!(from < to) || row.source !== "gateway" || !row.gatewayId)) return;
    if (to + (turn?.responseIds?.length ? 15_000 : 0) < firstGatewayTime) return;
    const ids = new Set(turn?.responseIds ?? (row.responseId ? [row.responseId] : []));
    // Most requests of the same target or model are far away in time, so drop those before the detailed checks.
    const nearby = (key: string) => (candidates.get(key) ?? []).filter(({ time }) => time >= from - 5000 && time <= to + 15_000);
    const related = [...new Set([...nearby("target:" + row.targetId), ...models(row).flatMap(model => nearby("model:" + model))])]
      .filter(({ entry, time }) => !claimed.has(entry.id) && scopesMatch(row, entry) && closeModels(row, entry) &&
        (row.source === "gateway" || entry.externalKeyId || row.nativeOrigin === "offline" && row.gatewayRouted === undefined) &&
        matchesRoute(row, entry) &&
        (time >= from && time <= to || ids.has(entry.id) && time >= from - 5000 && time <= to + 15_000));
    if (!related.length) return;
    const identified = related.filter(({ entry }) => ids.has(entry.id)).map(({ entry }) => entry);
    const expectedInput = inputTokens(row), expectedOutput = outputTokens(row);
    const wholeTurn = (entries: UnifiedUsageLedgerEntry[]) =>
      entries.reduce((sum, entry) => sum + inputTokens(entry), 0) === expectedInput &&
      entries.reduce((sum, entry) => sum + outputTokens(entry), 0) === expectedOutput;
    if (offlineTurn) {
      const requests = related.filter(({ entry, time }) => time > from && time <= to && !entry.externalKeyId &&
        entry.targetId === row.targetId && (row.recordId && entry.recordId === row.recordId ||
          row.secretaryId && entry.secretaryId === row.secretaryId || sharedSeat(row, entry))).map(({ entry }) => entry);
      return requests.length && wholeTurn(requests) ? requests : [];
    }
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
  const gatewayBuckets = buildGatewayBuckets(feed?.buckets ?? [], gateway);
  const localRows = [...turns.map(item => item.entry), ...remaining].sort(ordered);
  for (const row of remaining) {
    const recorded = previousGatewayBilling.get(row.id);
    if (recorded) gatewayBilling.set(row.id, recorded);
  }
  const remember = (row: LocalUsageEntry, evidence: GatewayEvidence[], matches?: UnifiedUsageLedgerEntry[]) => {
    const first = evidence[0];
    if (row.source !== "gateway" || !first) return;
    const previous = gatewayBilling.get(row.id);
    const uniformBilling = evidence.every(item => item.billing === first.billing && item.accountId === first.accountId);
    const billing = previous?.billing ?? (uniformBilling ? first.billing : undefined);
    const accountId = previous?.accountId ?? (uniformBilling ? first.accountId : undefined);
    const known = evidence.filter(item => item.priceSource !== undefined);
    const localFree = known.length ? known.every(item => item.priceSource === "ollama-free")
      : previous?.localFree ?? (row.gatewayId === undefined ? undefined : gatewayFree.get(row.gatewayId));
    const requests = previous?.requests ?? matches?.map(recordedRequest);
    if (requests?.length || localFree !== undefined || billing || accountId) gatewayBilling.set(row.id, { billing, accountId, localFree, requests });
  };

  const verifyRecorded = (row: LocalUsageEntry, requests: readonly RecordedRequest[]) => {
    const pending = new Map<BucketCapacity, Capacity>();
    const matched = new Set<string>();
    const evidence: GatewayEvidence[] = [];
    for (const request of requests) {
      const live = gatewayById.get(request.id);
      if (live) {
        if (claimed.has(live.id) || matched.has(live.id) || !hasQueriedAttribution(live) ||
          live.ts !== request.ts || inputTokens(live) !== request.inputTokens || outputTokens(live) !== request.outputTokens ||
          !sameRoute(request, live) || !scopesMatch(request, live) || !scopesMatch(row, live)) return;
        matched.add(live.id);
        evidence.push(live);
        continue;
      }
      const time = new Date(request.ts);
      if (!Number.isFinite(time.getTime())) return;
      const capacities = (gatewayBuckets.get(localDate(time)) ?? []).filter(item => {
        const { bucket } = item;
        return (bucket.hour === undefined || bucket.hour === time.getHours()) && sameRoute(request, bucket) &&
          scopesMatch(request, bucket) && scopesMatch(row, bucket) && hasQueriedAttribution(bucket) &&
          fits(pending.get(item) ?? item, request.inputTokens, request.outputTokens);
      });
      const capacity = capacities.find(item => item.bucket.hour !== undefined) ?? capacities[0];
      if (!capacity) return;
      const used = pending.get(capacity) ?? { requests: capacity.requests, input: capacity.input, output: capacity.output };
      spend(used, request.inputTokens, request.outputTokens);
      pending.set(capacity, used);
      evidence.push(capacity.bucket);
    }
    for (const [capacity, remaining] of pending) Object.assign(capacity, remaining);
    for (const id of matched) claimed.add(id);
    return evidence;
  };

  const coverEvicted = (row: LocalUsageEntry, turn: RuntimeTurnUsageRecord | undefined) => {
    const ended = Date.parse(row.ts), start = turn ? Date.parse(turn.startedAt) : ended - 120_000;
    const from = turn ? start - 5_000 : start, to = ended + (turn ? 15_000 : 120_000);
    if (from > firstGatewayTime || to < (feed?.earliestGatewayBucketMs ?? -Infinity)) return;
    const nearby = (entry: UnifiedUsageLedgerEntry) => {
      const time = Date.parse(entry.ts);
      return !claimed.has(entry.id) && (!entry.error || entry.totalTokens > 0) && time >= from && time <= to &&
        matchesRoute(row, entry) && scopesMatch(row, entry) && closeModels(row, entry);
    };
    const ids = new Set(turn?.responseIds ?? (row.responseId ? [row.responseId] : []));
    const identified = [...ids].flatMap(id => gatewayById.get(id) ?? []).filter(nearby);
    // Only a matching response ID can attribute a request in the grace window.
    const live = identified.length || !row.recordId || start >= firstGatewayTime ? identified
      : (gatewayByRecord.get(row.recordId) ?? []).filter(entry => {
        const time = Date.parse(entry.ts);
        return time >= start && time <= ended && nearby(entry);
      });
    let input = inputTokens(row), output = outputTokens(row);
    for (const entry of live) {
      if (!hasQueriedAttribution(entry)) return;
      input -= inputTokens(entry);
      output -= outputTokens(entry);
    }
    if (input < 0 || output < 0) return;
    const earliestDay = localDate(new Date(from)), latestDay = localDate(new Date(to));
    const keys = models(row);
    const modelMatches = (bucket: GatewayBucket) => models(bucket).some(model => keys.includes(model));
    const sameRecord = (bucket: GatewayBucket) => Boolean(row.recordId && row.recordId === bucket.recordId);
    const specificity = (bucket: GatewayBucket) => sameRecord(bucket) ? 2 : sharedSeat(row, bucket) ? 1 : 0;
    const distance = (capacity: BucketCapacity) => Math.max(capacity.start - ended, ended - capacity.end, 0);
    const overlapsTurn = (capacity: BucketCapacity) => capacity.start <= ended && capacity.end > start;
    const capacities: BucketCapacity[] = [];
    for (const [date, items] of gatewayBuckets) {
      if (date < earliestDay || date > latestDay) continue;
      for (const item of items) {
        const { bucket } = item;
        if (item.requests > 0 && item.start <= to && item.end > from && matchesRoute(row, bucket) &&
          scopesMatch(row, bucket) && hasQueriedAttribution(bucket) && (modelMatches(bucket) || sameRecord(bucket))) capacities.push(item);
      }
    }
    if (!live.length && !capacities.length ||
      capacities.reduce((sum, item) => sum + item.input, 0) < input || capacities.reduce((sum, item) => sum + item.output, 0) < output) return;
    // Recorded requests use their own timestamps in verifyRecorded. Cold turns span hourly buckets in time order.
    capacities.sort((a, b) => Number(modelMatches(b.bucket)) - Number(modelMatches(a.bucket)) ||
      specificity(b.bucket) - specificity(a.bucket) || (turn
        ? Number(overlapsTurn(b)) - Number(overlapsTurn(a)) ||
          Number(a.bucket.hour === undefined) - Number(b.bucket.hour === undefined) || a.start - b.start
        : distance(a) - distance(b)));
    const evidence: GatewayEvidence[] = [...live];
    for (const item of capacities) {
      if (input === 0 && output === 0 && evidence.length) break;
      const useInput = Math.min(input, item.input), useOutput = Math.min(output, item.output);
      if (!useInput && !useOutput && (input || output)) continue;
      spend(item, useInput, useOutput);
      input -= useInput;
      output -= useOutput;
      evidence.push(item.bucket);
    }
    for (const entry of live) claimed.add(entry.id);
    return evidence;
  };

  const duplicates = new Set<string>();
  if (feed) {
    for (const row of localRows) {
      const recorded = gatewayBilling.get(row.id);
      if (row.source === "account-pool" || !recorded?.requests?.length) continue;
      const evidence = verifyRecorded(row, recorded.requests);
      if (!evidence) continue;
      remember(row, evidence);
      duplicates.add(row.id);
    }
    for (const row of localRows) {
      if (row.source === "account-pool" || gatewayBilling.get(row.id)?.requests?.length) continue;
      const turn = runtimeTurns.get(row.id);
      const matches = findGateway(row, turn);
      if (matches?.length) {
        remember(row, matches, matches);
        // Legacy ledger rows can represent the turn globally and lack the IDs needed for a scoped query.
        if (!matches.every(hasQueriedAttribution)) continue;
        for (const entry of matches) claimed.add(entry.id);
      } else {
        if (row.granularity === "turn") continue;
        const evidence = row.source === "gateway" ? coverEvicted(row, turn) : undefined;
        if (!evidence) continue;
        remember(row, evidence);
      }
      duplicates.add(row.id);
    }
  }
  const retained = localRows.filter(row => {
    if (!duplicates.has(row.id)) return true;
    if (row.nativeOrigin === "offline") dedupedNativeCount++;
    return false;
  });
  const local = retained.map(row => {
    const recorded = gatewayBilling.get(row.id);
    const priced = enforceSubscription(recorded ? { ...row, billing: recorded.billing ?? row.billing,
      accountId: recorded.accountId ?? row.accountId, localFree: recorded.localFree } : row, accounts);
    return priced.billing === "subscription" && row.source === "native" ? { ...priced, source: "account-pool" as const } : priced;
  });
  return { local, gateway: gateway.map(row => enforceSubscription(row, accounts)), gatewayBilling, ledgerWindowStart, dedupedNativeCount };
}
