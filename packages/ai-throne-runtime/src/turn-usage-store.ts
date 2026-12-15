import { randomUUID } from "node:crypto";
import { appendFile, chmod, lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TurnUsageCapture } from "@hikoo-core/ai-chase-runtime";
import { USAGE_RETENTION_DAYS, type HarnessTurnUsage, type RuntimeTurnUsageRecord,
  type RuntimeUsageRange, type RuntimeUsageSummary, type RuntimeUsageTotals } from "@hikoo-core/ai-law-contracts";
import { configDigest } from "@hikoo-core/ai-scroll-spec";
import { SerialQueue } from "@hikoo-core/ai-tide-core";
import { enforceSubscription } from "./usage-merge.js";

const MAX_TURNS = 50_000;
const ranges = { today: 1, "7d": 7, "30d": 30, "90d": USAGE_RETENTION_DAYS } satisfies Record<RuntimeUsageRange, number>;
const iso = (time: number) => new Date(time).toISOString();
const localDate = (date: Date) => iso(date.getTime() - date.getTimezoneOffset() * 60_000).slice(0, 10);
function startOfDay(now: Date, daysAgo: number) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
}
const cutoff = (now: Date) => startOfDay(now, USAGE_RETENTION_DAYS - 1).toISOString();
const nonnegative = (amount?: number) => typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
const subscription = (record: Pick<RuntimeTurnUsageRecord, "routeMode" | "accountId">) =>
  record.routeMode === "account" || record.accountId !== undefined;

export function normalizeTurnUsage(usage: HarnessTurnUsage) {
  const rawIn = nonnegative(usage.inputTokens), rawOut = nonnegative(usage.outputTokens);
  const reasoningTokens = nonnegative(usage.reasoningOutputTokens);
  if (rawIn === undefined || (rawOut === undefined && reasoningTokens === undefined)) return;
  const cacheReadTokens = nonnegative(usage.cachedInputTokens), cacheWriteTokens = nonnegative(usage.cacheWriteInputTokens);
  const cache = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const outputTokens = Math.max(rawOut ?? 0, reasoningTokens ?? 0);
  const total = nonnegative(usage.totalTokens);
  const freshInput = total === undefined ? rawIn < cache : rawOut !== undefined &&
    Math.abs(rawIn + cache + outputTokens - total) < Math.abs(rawIn + outputTokens - total);
  const inputTokens = freshInput ? rawIn + cache : Math.max(rawIn, cache);
  const estimatedCostUsd = usage.estimatedCost?.currency === "USD" ? nonnegative(usage.estimatedCost.amount) : undefined;
  return {
    inputTokens, freshInputTokens: inputTokens - cache, outputTokens, visibleOutputTokens: outputTokens - (reasoningTokens ?? 0),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }), ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }), ...(estimatedCostUsd !== undefined && { estimatedCostUsd }),
  };
}

export function projectRuntimeUsage(record: RuntimeTurnUsageRecord, accounts: ReadonlyMap<string, string>) {
  const priced = enforceSubscription(record, accounts);
  return record.routeMode === "gateway" && !subscription(priced)
    ? { ...priced, estimatedCostUsd: null, priceSource: "unpriced" as const, unpricedRequests: 1 }
    : priced;
}

type RuntimeTurnUsageView = ReturnType<typeof projectRuntimeUsage>;

function totals(records: readonly RuntimeTurnUsageView[]): RuntimeUsageTotals {
  const sum: RuntimeUsageTotals = {
    requests: records.length, usageKnownRequests: records.length, unpricedRequests: 0,
    inputTokens: null, outputTokens: null, totalTokens: null, freshInputTokens: null, visibleOutputTokens: null,
    cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, estimatedCostUsd: null, cacheHitRate: null,
  };
  const fields = ["inputTokens", "outputTokens", "freshInputTokens", "visibleOutputTokens",
    "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "estimatedCostUsd"] as const;
  for (const record of records) {
    for (const key of fields) {
      const value = record[key];
      if (value != null) sum[key] = (sum[key] ?? 0) + value;
    }
    if (record.estimatedCostUsd == null && !subscription(record)) sum.unpricedRequests++;
  }
  if (sum.inputTokens !== null && sum.outputTokens !== null) sum.totalTokens = sum.inputTokens + sum.outputTokens;
  if (sum.inputTokens && sum.cacheReadTokens !== null) sum.cacheHitRate = sum.cacheReadTokens / sum.inputTokens;
  return sum;
}

export class TurnUsageStore {
  private readonly queue = new SerialQueue();
  private readonly file: string;
  private records = new Map<string, RuntimeTurnUsageRecord>();
  private needsRewrite = false;

  constructor(privateRoot: string) { this.file = join(privateRoot, "turn-usage.jsonl"); }

  recover() {
    return this.queue.run(async () => {
      const info = await lstat(this.file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!info) return;
      if (!info.isFile()) throw new Error("Turn usage must be a regular file.");
      await chmod(this.file, 0o600);
      const text = await readFile(this.file, "utf8");
      const lines = text.trimEnd().split("\n").filter(Boolean);
      let removedSubscriptionCost = false;
      const records = lines.flatMap(line => {
        try {
          const record: RuntimeTurnUsageRecord = JSON.parse(line);
          if (record && subscription(record) && record.estimatedCostUsd !== undefined) {
            delete record.estimatedCostUsd;
            removedSubscriptionCost = true;
          }
          return record?.id && Number.isFinite(Date.parse(record.ts)) &&
            nonnegative(record.inputTokens) !== undefined && nonnegative(record.outputTokens) !== undefined ? [record] : [];
        } catch { return []; }
      });
      const retained = this.retain(new Map(records.map(r => [r.id, r])).values());
      if (removedSubscriptionCost || retained.length !== lines.length || (text.length && !text.endsWith("\n"))) await this.rewrite(retained);
      else this.records = new Map(retained.map(r => [r.id, r]));
    });
  }

  record({ attribution, usage, startedAtMs, endedAtMs, nativeSessionId, nativeTurnId, messageId, replyId, model }: TurnUsageCapture) {
    const normalized = normalizeTurnUsage(usage);
    if (!normalized) return false;
    const { estimatedCostUsd, ...tokens } = normalized;
    const { recordId, targetId, routeMode, gatewayId, workspaceId, memberId, identityId, accountId, harnessId, workspacePath } = attribution;
    const legacyId = configDigest(replyId ? ["reply", targetId, recordId, replyId]
      : ["turn", targetId, nativeSessionId || recordId, nativeTurnId || messageId]);
    const record: RuntimeTurnUsageRecord = {
      recordId, targetId, routeMode, ...tokens,
      ...(routeMode === "native" && !subscription(attribution) && estimatedCostUsd !== undefined && { estimatedCostUsd }),
      ...(routeMode === "gateway" && gatewayId && { gatewayId }), ...(workspaceId && { workspaceId }),
      ...(memberId && { memberId }), ...(identityId && { identityId }), ...(accountId !== undefined && { accountId }), ...(harnessId && { harnessId }),
      ...(workspacePath && { workspacePath }), ...(nativeSessionId && { nativeSessionId }), ...(nativeTurnId && { nativeTurnId }),
      id: !replyId && accountId ? configDigest([legacyId, accountId, recordId]) : legacyId,
      startedAt: iso(startedAtMs), ts: iso(endedAtMs), messageId, model, source: usage.source,
      ...(usage.responseIds && { responseIds: usage.responseIds }),
    };
    return this.queue.run(async () => {
      const from = cutoff(new Date());
      if (this.records.has(record.id) || this.records.get(legacyId)?.recordId === recordId || record.ts < from) return false;
      const oldest = this.records.values().next().value;
      if (this.needsRewrite || this.records.size === MAX_TURNS || (oldest && oldest.ts < from)) {
        await this.rewrite(this.retain([...this.records.values(), record]));
        return this.records.has(record.id);
      }
      try { await appendFile(this.file, JSON.stringify(record) + "\n", { mode: 0o600 }); }
      catch (error) { this.needsRewrite = true; throw error; }
      this.records.set(record.id, record);
      return true;
    });
  }

  entries(now = new Date()): RuntimeTurnUsageRecord[] {
    const from = cutoff(now);
    return [...this.records.values()].filter(record => record.ts >= from);
  }

  summary(workspaceId: string | undefined, range: RuntimeUsageRange, includeGateway: boolean,
    accounts: ReadonlyMap<string, string>, now = new Date()): RuntimeUsageSummary {
    const from = startOfDay(now, ranges[range] - 1), start = from.toISOString();
    const end = startOfDay(now, -1).toISOString();
    const selected = this.entries(now).filter(record =>
      record.ts >= start && record.ts < end && (!workspaceId || record.workspaceId === workspaceId) &&
      (includeGateway || record.routeMode !== "gateway")).map(record => projectRuntimeUsage(record, accounts));
    const groups = new Map<string, RuntimeTurnUsageView[]>();
    let updatedAt: string | undefined;
    for (const record of selected) {
      const key = JSON.stringify([record.memberId, record.identityId]);
      const group = groups.get(key);
      if (group) group.push(record);
      else groups.set(key, [record]);
      if (!updatedAt || updatedAt < record.ts) updatedAt = record.ts;
    }
    return {
      fromDate: localDate(from), toDate: localDate(now), totals: totals(selected), updatedAt,
      rows: [...groups.values()].map(records => {
        const pricing = new Set(records.map(row => row.estimatedCostUsd != null ? "native" :
          subscription(row) ? "subscription" : "unpriced"));
        const priceSource = pricing.size === 1 ? pricing.values().next().value : "mixed";
        return {
          memberId: records[0].memberId, identityId: records[0].identityId, ...totals(records),
          source: records.every(r => r.routeMode === "gateway") ? "gateway" :
            records.some(r => r.routeMode === "gateway") ? "mixed" : "native",
          priceSource, ...(priceSource === "subscription" && { billing: "subscription" as const }),
        };
      }),
    };
  }

  dispose() {
    return this.queue.run(async () => {
      const retained = this.retain(this.records.values());
      if (retained.length !== this.records.size || this.needsRewrite) await this.rewrite(retained);
    });
  }

  private retain(records: Iterable<RuntimeTurnUsageRecord>) {
    const from = cutoff(new Date());
    return [...records].filter(record => record.ts >= from).sort((a, b) => a.ts.localeCompare(b.ts)).slice(-MAX_TURNS);
  }

  private async rewrite(records: RuntimeTurnUsageRecord[]) {
    const temp = join(dirname(this.file), `.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, records.map(record => JSON.stringify(record) + "\n").join(""), { mode: 0o600 });
      await rename(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    this.records = new Map(records.map(r => [r.id, r]));
    this.needsRewrite = false;
  }
}
