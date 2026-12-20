import { randomUUID } from "node:crypto";
import { appendFile, chmod, lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyQuotaConsumptionWindow, normalizeModelFamilyBucket, QUOTA_AUTO_REFRESH_OFFLINE_MS, USAGE_RETENTION_DAYS,
  type CustomModelPriceRule, type QuotaConsumptionAttributionMode,
  type QuotaConsumptionWindowSummary, type QuotaWindow, type RowQuotaConsumptionSummary, type RuntimeTurnUsageRecord,
  type UnifiedQuotaSnapshot, type UnifiedUsageGroupBy, type UnifiedUsageQuery } from "@hikoo-core/ai-law-contracts";
import { configDigest } from "@hikoo-core/ai-scroll-spec";
import { SerialQueue, z } from "@hikoo-core/ai-tide-core";
import { priceUsageTokens } from "./usage-merge.js";
import { dateKey, type UsageWindow } from "./usage-stats.js";
import { matchesUsage, safeUsageText, usageRow, type usageLabels } from "./usage-view.js";

const MAX_RECORDS = 50_000;
const MAX_RESET_DRIFT_MS = 5 * 60_000;
const RETENTION_MS = USAGE_RETENTION_DAYS * 24 * 60 * 60_000;
const modeSchema = z.enum(["exact", "apportioned", "unattributed"]);
const windowKindSchema = z.enum(["5h", "7d"]);
const percent = z.number().min(0).max(100);
const text = z.string().optional();
const stamp = z.iso.datetime({ offset: true });
const shareSchema = z.object({
  workspaceId: text, workspacePath: text, memberId: text, secretaryId: text, identityId: text,
  accountId: text, targetId: text, recordId: text, model: text, gatewayId: text,
  source: z.enum(["gateway", "account-pool", "native"]).optional(),
  deltaPercent: percent, weightRatio: z.number().min(0).max(1), weightBasis: z.enum(["cost", "tokens", "direct"]),
});
const recordSchema = z.object({
  id: z.string(), ts: stamp, fromTs: stamp, scope: z.enum(["account", "harness"]), scopeId: z.string(),
  bucket: text, accountFingerprint: text, windowKey: z.string(), windowKind: windowKindSchema,
  windowLabel: text, resetsAt: stamp.optional(), deltaPercent: percent, prevUsedPercent: percent, nextUsedPercent: percent,
  attributionMode: modeSchema, shares: z.array(shareSchema),
});
type StoredConsumption = z.infer<typeof recordSchema>;
type Share = StoredConsumption["shares"][number];
type ShareDimensions = Omit<Share, "deltaPercent" | "weightRatio" | "weightBasis">;
type Observation = Omit<StoredConsumption, "attributionMode" | "shares">;
type Pool = Pick<Observation, "scope" | "scopeId">;
interface ActiveQuotaTurn {
  recordId?: string;
  messageId: string;
  startedAt: number;
  endedAt?: number;
  awaitingUsage?: boolean;
}
interface PendingConsumption {
  observation: Observation;
  scopeBucket?: string;
  sourceRecordId?: string;
  from: number;
  to: number;
  expiresAt: number;
  turnsInFlight: readonly ActiveQuotaTurn[];
  lateTurns: Set<string>;
}

interface ConsumptionServices {
  turns(now: Date): RuntimeTurnUsageRecord[] | Promise<RuntimeTurnUsageRecord[]>;
  activeTurns?(pool: Pool): readonly ActiveQuotaTurn[];
  pricingRules?(): Promise<readonly CustomModelPriceRule[] | undefined>;
  modelBuckets?(targetId: string, model: string): Promise<readonly string[] | undefined>;
}

function usedPercent(window: QuotaWindow) {
  const { usedPercent, remaining, limit } = window;
  if (usedPercent !== undefined) return usedPercent;
  if (remaining !== undefined && limit !== undefined && limit > 0) return Math.max(0, (1 - remaining / limit) * 100);
}

const windowId = (window: QuotaWindow) => JSON.stringify([window.key, window.bucket]);
function observedDeltas(prev: UnifiedQuotaSnapshot, next: UnifiedQuotaSnapshot): Observation[] {
  const { scope, scopeId, accountFingerprint, checkedAt: ts } = next;
  const fromTs = prev.checkedAt;
  if (scope === "gateway" || scope !== prev.scope || scopeId !== prev.scopeId || prev.bucket !== next.bucket ||
      accountFingerprint !== prev.accountFingerprint || !(Date.parse(ts) > Date.parse(fromTs))) return [];
  const prior = new Map(prev.windows?.map(window => [windowId(window), window]));
  return (next.windows ?? []).flatMap(window => {
    const before = prior.get(windowId(window)), windowKind = classifyQuotaConsumptionWindow(window, next.source);
    if (!before || !windowKind || classifyQuotaConsumptionWindow(before, prev.source) !== windowKind) return [];
    const prevReset = Date.parse(before.resetsAt ?? ""), nextReset = Date.parse(window.resetsAt ?? "");
    if (prevReset <= Date.parse(ts) || Math.abs(nextReset - prevReset) > MAX_RESET_DRIFT_MS) return [];
    const prevUsedPercent = usedPercent(before), nextUsedPercent = usedPercent(window);
    if (prevUsedPercent === undefined || nextUsedPercent === undefined || nextUsedPercent <= prevUsedPercent) return [];
    const bucket = window.bucket ?? next.bucket;
    return [{
      id: configDigest([scope, scopeId, next.bucket, accountFingerprint, windowId(window), ts, fromTs]),
      ts, fromTs, scope, scopeId, bucket, accountFingerprint, windowKey: window.key, windowKind,
      windowLabel: safeUsageText(window.label), resetsAt: window.resetsAt,
      deltaPercent: nextUsedPercent - prevUsedPercent, prevUsedPercent, nextUsedPercent,
    }];
  });
}

function inPool(turn: RuntimeTurnUsageRecord, { scope, scopeId }: Pool) {
  if (turn.quotaScope) return turn.quotaScope.scope === scope && turn.quotaScope.id === scopeId;
  return scope === "account" ? turn.accountId === scopeId
    : turn.routeMode === "native" && turn.accountId === undefined && (turn.harnessId ?? turn.targetId) === scopeId;
}

const entityKey = ({ workspaceId, memberId, secretaryId, recordId }: RuntimeTurnUsageRecord) =>
  workspaceId && memberId ? JSON.stringify([workspaceId, memberId]) : JSON.stringify([secretaryId, recordId]);
const isTrackedTurn = (turn: RuntimeTurnUsageRecord, active: ActiveQuotaTurn) =>
  turn.messageId === active.messageId && (active.recordId === undefined || turn.recordId === active.recordId);

async function attribute(
  observation: Observation, turns: readonly RuntimeTurnUsageRecord[],
  pricingRules: () => Promise<readonly CustomModelPriceRule[] | undefined>,
  unsettled: boolean,
): Promise<StoredConsumption> {
  const { deltaPercent, scope, scopeId } = observation;
  if (!turns.length) return { ...observation, attributionMode: "unattributed", shares: [] };

  const groups = new Map<string, { dimensions: ShareDimensions; turns: RuntimeTurnUsageRecord[] }>();
  for (const turn of turns) {
    const { workspaceId, workspacePath, memberId, secretaryId, identityId, targetId, recordId, model, gatewayId } = turn;
    const accountId = turn.accountId ?? (scope === "account" ? scopeId : undefined);
    const source = accountId || turn.routeMode === "account" ? "account-pool" : turn.routeMode;
    const dimensions: ShareDimensions = {
      workspaceId, workspacePath, memberId, secretaryId, identityId, accountId, targetId, recordId, model, gatewayId, source,
    };
    const key = JSON.stringify(dimensions);
    const group = groups.get(key) ?? { dimensions, turns: [] };
    group.turns.push(turn);
    groups.set(key, group);
  }
  if (groups.size === 1) {
    const [{ dimensions }] = [...groups.values()];
    return { ...observation, attributionMode: unsettled ? "apportioned" : "exact",
      shares: [{ ...dimensions, deltaPercent, weightRatio: 1, weightBasis: "direct" }] };
  }

  const rules = await pricingRules();
  const weighted = [...groups.values()].map(({ dimensions, turns }) => {
    let cost = 0, tokens = 0, priced = true;
    for (const turn of turns) {
      const nativeCost = dimensions.source === "native" ? turn.estimatedCostUsd : undefined;
      const { estimatedCostUsd } = priceUsageTokens({ ...turn, nativeCost }, rules);
      priced &&= estimatedCostUsd !== null;
      cost += estimatedCostUsd ?? 0;
      tokens += turn.inputTokens + turn.outputTokens;
    }
    return { dimensions, cost, tokens, priced };
  });
  const totalCost = weighted.reduce((sum, row) => sum + row.cost, 0);
  const useCost = totalCost > 0 && weighted.every(row => row.priced);
  const total = useCost ? totalCost : weighted.reduce((sum, row) => sum + row.tokens, 0);
  const exact = !unsettled && new Set(turns.map(entityKey)).size === 1;
  if (total === 0) {
    if (!exact) return { ...observation, attributionMode: "unattributed", shares: [] };
    const dimensions = { ...weighted[0]!.dimensions };
    for (const key of Object.keys(dimensions) as Array<keyof ShareDimensions>) {
      if (weighted.some(row => row.dimensions[key] !== dimensions[key])) delete dimensions[key];
    }
    return { ...observation, attributionMode: "exact", shares: [{ ...dimensions, deltaPercent, weightRatio: 1, weightBasis: "direct" }] };
  }
  return {
    ...observation, attributionMode: exact ? "exact" : "apportioned",
    shares: weighted.flatMap(({ dimensions, cost, tokens }) => {
      const weightRatio = (useCost ? cost : tokens) / total;
      return weightRatio > 0 ? [{ ...dimensions, deltaPercent: deltaPercent * weightRatio,
        weightRatio, weightBasis: useCost ? "cost" : "tokens" }] : [];
    }),
  };
}

export class QuotaConsumptionStore {
  private readonly queue = new SerialQueue();
  private readonly file: string;
  private records = new Map<string, StoredConsumption>();
  private readonly pending = new Map<string, PendingConsumption>();
  private diskCount = 0;
  private oldestAt = Infinity;
  private needsRewrite = false;

  constructor(private readonly privateRoot: string, private readonly services: ConsumptionServices) {
    this.file = join(privateRoot, "quota-consumption.jsonl");
  }

  recover() {
    return this.queue.run(async () => {
      const info = await lstat(this.file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!info) return;
      if (!info.isFile()) throw new Error("Quota consumption must be a regular file.");
      await chmod(this.file, 0o600);
      const body = await readFile(this.file, "utf8");
      const lines = body.trimEnd().split("\n").filter(Boolean);
      const records = lines.flatMap(line => {
        try {
          const parsed = recordSchema.safeParse(JSON.parse(line));
          return parsed.success ? [parsed.data] : [];
        } catch { return []; }
      });
      this.replace(this.retain(new Map(records.map(row => [row.id, row])).values()));
      this.diskCount = lines.length;
      if (this.records.size !== lines.length || body.length && !body.endsWith("\n")) await this.rewrite();
    });
  }

  observeTransition(prev: UnifiedQuotaSnapshot, next: UnifiedQuotaSnapshot, sourceRecordId?: string) {
    const observations = observedDeltas(prev, next);
    if (!observations.length) return Promise.resolve();
    const now = new Date(), from = Date.parse(prev.checkedAt), to = Date.parse(next.checkedAt);
    const active = this.services.activeTurns?.(observations[0]!) ?? [];
    const turnsInFlight = active.filter(turn => turn.startedAt <= to &&
      (turn.endedAt === undefined || turn.endedAt > to || turn.awaitingUsage));
    return this.queue.run(async () => {
      this.prunePending(now.getTime());
      if (to < now.getTime() - RETENTION_MS) return;
      const pending: PendingConsumption[] = [];
      for (const observation of observations) {
        if (this.records.has(observation.id) || this.pending.has(observation.id)) continue;
        const entry = { observation, scopeBucket: next.bucket, sourceRecordId, from, to, turnsInFlight,
          expiresAt: now.getTime() + QUOTA_AUTO_REFRESH_OFFLINE_MS, lateTurns: new Set<string>() };
        this.pending.set(observation.id, entry);
        pending.push(entry);
      }
      await this.settle(pending, now);
    });
  }

  turnRecorded(turn: RuntimeTurnUsageRecord) {
    return this.queue.run(async () => {
      const now = new Date(), started = Date.parse(turn.startedAt), ended = Date.parse(turn.ts);
      const affected = [...this.pending.values()].filter(entry => inPool(turn, entry.observation) &&
        started <= entry.to && ended > entry.from);
      for (const entry of affected) if (ended > entry.to) entry.lateTurns.add(turn.id);
      await this.settle(affected, now);
      this.prunePending(now.getTime());
    });
  }

  private prunePending(now: number) {
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt > now || this.services.activeTurns?.(entry.observation).some(turn =>
        turn.endedAt === undefined && (turn.startedAt <= entry.to ||
          entry.sourceRecordId !== undefined && turn.recordId === entry.sourceRecordId))) continue;
      this.pending.delete(id);
    }
  }

  private async settle(pending: readonly PendingConsumption[], now: Date) {
    if (!pending.length) {
      if (this.needsRewrite) await this.rewrite();
      return;
    }
    const turns = await this.services.turns(now);
    let rules: ReturnType<NonNullable<ConsumptionServices["pricingRules"]>> | undefined;
    const pricingRules = () => rules ??= this.services.pricingRules?.() ?? Promise.resolve(undefined);
    const settled = await Promise.all(pending.map(async ({ observation, scopeBucket, sourceRecordId, from, to, turnsInFlight, lateTurns }) => {
      const relevant = turns.filter(turn => {
        if (!inPool(turn, observation)) return false;
        const ended = Date.parse(turn.ts);
        return ended > from && (ended <= to || lateTurns.has(turn.id) || Date.parse(turn.startedAt) <= to &&
          (sourceRecordId === turn.recordId || turnsInFlight.some(active => isTrackedTurn(turn, active))));
      });
      const modelBuckets = new Set([observation.bucket, scopeBucket].filter(value => value !== undefined));
      const matching = modelBuckets.size ? (await Promise.all(relevant.map(async turn => {
        const model = turn.model.toLowerCase();
        const declared = await this.services.modelBuckets?.(turn.targetId, model);
        const keys = new Set([...model.split(/[^a-z0-9]+/), normalizeModelFamilyBucket(model), ...(declared ?? [])]);
        if (model === "(unknown)") keys.add(turn.quotaScope?.bucket);
        return [...modelBuckets].every(key => keys.has(key)) ? turn : undefined;
      }))).filter(turn => turn !== undefined) : relevant;
      // The pool can contain work whose usage has not arrived by the sampling time.
      const unsettled = turnsInFlight.some(active => !relevant.some(turn => isTrackedTurn(turn, active))) ||
        sourceRecordId !== undefined && !relevant.some(turn => turn.recordId === sourceRecordId && Date.parse(turn.ts) >= to);
      return attribute(observation, matching, pricingRules, unsettled);
    }));
    const changed = settled.filter(row => JSON.stringify(row) !== JSON.stringify(this.records.get(row.id)));
    for (const row of changed) {
      this.records.set(row.id, row);
      this.oldestAt = Math.min(this.oldestAt, Date.parse(row.ts));
    }
    if (this.records.size > MAX_RECORDS || this.oldestAt < now.getTime() - RETENTION_MS || this.diskCount + changed.length > MAX_RECORDS) {
      this.replace(this.retain(this.records.values(), now));
      return this.rewrite();
    }
    if (this.needsRewrite) return this.rewrite();
    if (!changed.length) return;
    try {
      await appendFile(this.file, changed.map(row => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
      this.diskCount += changed.length;
    } catch (error) { this.needsRewrite = true; throw error; }
  }

  entries(now: Date): Promise<StoredConsumption[]> {
    return this.queue.run(async () => {
      this.prunePending(now.getTime());
      return this.retain(this.records.values(), now);
    });
  }

  dispose() {
    return this.queue.run(async () => {
      this.pending.clear();
      const retained = this.retain(this.records.values());
      if (retained.length !== this.records.size || this.needsRewrite) {
        this.replace(retained);
        await this.rewrite();
      }
    });
  }

  private retain(records: Iterable<StoredConsumption>, now = new Date()) {
    const cutoff = now.getTime() - RETENTION_MS;
    return [...records].filter(row => Date.parse(row.ts) >= cutoff)
      .sort((a, b) => a.ts.localeCompare(b.ts)).slice(-MAX_RECORDS);
  }

  private replace(records: StoredConsumption[]) {
    this.records = new Map(records.map(row => [row.id, row]));
    this.oldestAt = records.length ? Date.parse(records[0]!.ts) : Infinity;
  }

  private async rewrite() {
    const temp = join(this.privateRoot, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, [...this.records.values()].map(row => JSON.stringify(row) + "\n").join(""), { flag: "wx", mode: 0o600 });
      await rename(temp, this.file);
      this.diskCount = this.records.size;
      this.needsRewrite = false;
    } catch (error) {
      this.needsRewrite = true;
      throw error;
    } finally { await rm(temp, { force: true }); }
  }
}

function mergeMode(a: QuotaConsumptionAttributionMode, b: QuotaConsumptionAttributionMode): QuotaConsumptionAttributionMode {
  if (a === "apportioned" || b === "apportioned") return "apportioned";
  return a === "unattributed" || b === "unattributed" ? "unattributed" : "exact";
}

export function quotaUsage(
  records: readonly StoredConsumption[], window: UsageWindow, query: UnifiedUsageQuery, groupBy: UnifiedUsageGroupBy,
  labels: Awaited<ReturnType<typeof usageLabels>>,
) {
  const windows = new Map<string, QuotaConsumptionWindowSummary>();
  const rows = new Map<string, RowQuotaConsumptionSummary>();
  for (const record of records) {
    const { scope, scopeId, bucket, windowKey, windowKind, windowLabel, attributionMode } = record;
    const time = Date.parse(record.ts);
    if (time < window.start || time >= window.end) continue;
    const dimensions = record.shares.length ? record.shares : [{
      accountId: scope === "account" ? scopeId : undefined, deltaPercent: record.deltaPercent,
      source: scope === "account" ? "account-pool" as const : "native" as const,
    }];
    let consumedPercent = 0;
    for (const share of dimensions) {
      const row = labels.scope({ model: "", ...share, source: share.source ?? "native", date: dateKey(new Date(time)) });
      if (!matchesUsage(row, query)) continue;
      consumedPercent += share.deltaPercent;
      if (bucket !== undefined || windowKey !== windowKind) continue;
      const { key } = usageRow(row, groupBy, labels.gatewayName);
      const total = rows.get(key) ?? { attributionMode };
      const field = windowKind === "5h" ? "fiveHourPercent" : "sevenDayPercent";
      total[field] = (total[field] ?? 0) + share.deltaPercent;
      total.attributionMode = mergeMode(total.attributionMode, attributionMode);
      rows.set(key, total);
    }
    if (consumedPercent === 0) continue;

    const key = JSON.stringify([windowKind, windowKey]);
    const total = windows.get(key) ?? { windowKind, windowKey, consumedPercent: 0, attributionMode,
      ...(windowLabel && { windowLabel }) };
    if (windowLabel) total.windowLabel ??= windowLabel;
    total.consumedPercent += consumedPercent;
    total.attributionMode = mergeMode(total.attributionMode, attributionMode);
    windows.set(key, total);
  }
  const ordered = [...windows.values()].sort((a, b) => a.windowKind.localeCompare(b.windowKind) ||
    Number(a.windowKey !== a.windowKind) - Number(b.windowKey !== b.windowKind) || a.windowKey.localeCompare(b.windowKey));
  return {
    rows,
    summary: ordered.length ? { windows: ordered, hasApportioned: ordered.some(row => row.attributionMode === "apportioned") } : undefined,
  };
}
