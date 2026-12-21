import { randomUUID } from "node:crypto";
import { appendFile, chmod, lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TurnUsageCapture } from "@hikoo-core/ai-chase-runtime";
import { USAGE_RETENTION_DAYS, type HarnessTurnUsage, type RuntimeTurnUsageRecord,
  type RuntimeUsageRange, type RuntimeUsageSummary, type RuntimeUsageTotals } from "@hikoo-core/ai-law-contracts";
import { configDigest } from "@hikoo-core/ai-scroll-spec";
import { SerialQueue } from "@hikoo-core/ai-tide-core";
import { enforceSubscription, priceUsageTokens, type RecordedUsageBilling, type StoredTurnUsage } from "./usage-merge.js";

const MAX_TURNS = 50_000;
const ranges = { today: 1, "7d": 7, "30d": 30, "90d": USAGE_RETENTION_DAYS } satisfies Record<RuntimeUsageRange, number>;
const iso = (time: number) => new Date(time).toISOString();
const localDate = (date: Date) => iso(date.getTime() - date.getTimezoneOffset() * 60_000).slice(0, 10);
function startOfDay(now: Date, daysAgo: number) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
}
const cutoff = (now: Date) => startOfDay(now, USAGE_RETENTION_DAYS - 1).toISOString();
const nonnegative = (amount?: number) => typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
const subscription = (record: Pick<RuntimeTurnUsageRecord, "routeMode" | "accountId"> & RecordedUsageBilling) =>
  record.routeMode === "account" || record.accountId !== undefined || record.billing === "subscription";

export function normalizeTurnUsage(usage: HarnessTurnUsage) {
  const rawIn = nonnegative(usage.inputTokens), rawOut = nonnegative(usage.outputTokens);
  const reasoningTokens = nonnegative(usage.reasoningOutputTokens);
  if (rawIn === undefined || (rawOut === undefined && reasoningTokens === undefined)) return;
  const cacheReadTokens = nonnegative(usage.cachedInputTokens), cacheWriteTokens = nonnegative(usage.cacheWriteInputTokens);
  const cache = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const baseOut = Math.max(rawOut ?? 0, reasoningTokens ?? 0);
  const total = nonnegative(usage.totalTokens);
  const explicitFreshInput = usage.source.startsWith("opencode_");
  const freshCandidates: readonly boolean[] = explicitFreshInput || rawIn < cache ? [true] : [false, true];
  const separateCandidates: readonly boolean[] = rawOut !== undefined && (reasoningTokens ?? 0) > 0 ? [false, true] : [false];
  let freshInput = freshCandidates[0]!;
  let separateReasoning = false;
  if (total !== undefined && rawOut !== undefined) {
    let bestErr = Infinity;
    for (const f of freshCandidates) {
      const candIn = f ? rawIn + cache : Math.max(rawIn, cache);
      for (const s of separateCandidates) {
        const candOut = s ? rawOut + reasoningTokens! : baseOut;
        const err = Math.abs(candIn + candOut - total);
        if (err < bestErr) {
          bestErr = err;
          freshInput = f;
          separateReasoning = s;
        }
      }
    }
  }
  const inputTokens = freshInput ? rawIn + cache : Math.max(rawIn, cache);
  const outputTokens = separateReasoning ? rawOut! + reasoningTokens! : baseOut;
  const visibleOutputTokens = separateReasoning ? rawOut! : outputTokens - (reasoningTokens ?? 0);
  const estimatedCostUsd = usage.estimatedCost?.currency === "USD" ? nonnegative(usage.estimatedCost.amount) : undefined;
  return {
    inputTokens, freshInputTokens: inputTokens - cache, outputTokens, visibleOutputTokens,
    ...(cacheReadTokens !== undefined && { cacheReadTokens }), ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }), ...(estimatedCostUsd !== undefined && { estimatedCostUsd }),
  };
}

export function projectRuntimeUsage({ gatewayBilling, ...record }: StoredTurnUsage, accounts: ReadonlyMap<string, string>) {
  const row = enforceSubscription({ ...record, billing: gatewayBilling?.billing, accountId: gatewayBilling?.accountId ?? record.accountId }, accounts);
  const subscribed = subscription(row);
  if (record.routeMode === "gateway" && !subscribed) {
    return { ...row, estimatedCostUsd: null, priceSource: "unpriced" as const, unpricedRequests: 1 };
  }
  return { ...row, ...priceUsageTokens({ ...row, nativeCost: subscribed ? undefined : row.estimatedCostUsd }) };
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
    sum.unpricedRequests += record.unpricedRequests;
  }
  if (sum.inputTokens !== null && sum.outputTokens !== null) sum.totalTokens = sum.inputTokens + sum.outputTokens;
  if (sum.inputTokens && sum.cacheReadTokens !== null) sum.cacheHitRate = sum.cacheReadTokens / sum.inputTokens;
  return sum;
}

export class TurnUsageStore {
  private readonly queue = new SerialQueue();
  private readonly file: string;
  private records = new Map<string, StoredTurnUsage>();
  private needsRewrite = false;
  private pendingWrites = 0;

  get hasPendingWrites() { return this.pendingWrites > 0; }

  constructor(
    privateRoot: string,
    private readonly onRecorded?: (row: RuntimeTurnUsageRecord) => void,
    private readonly onSettled?: (capture: TurnUsageCapture, recorded: boolean) => void,
  ) {
    this.file = join(privateRoot, "turn-usage.jsonl");
  }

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
      const records = lines.flatMap(line => {
        try {
          const record: StoredTurnUsage = JSON.parse(line);
          return record?.id && Number.isFinite(Date.parse(record.ts)) &&
            nonnegative(record.inputTokens) !== undefined && nonnegative(record.outputTokens) !== undefined ? [record] : [];
        } catch { return []; }
      });
      const retained = this.retain(new Map(records.map(r => [r.id, r])).values());
      if (retained.length !== lines.length || (text.length && !text.endsWith("\n"))) await this.rewrite(retained);
      else this.records = new Map(retained.map(r => [r.id, r]));
    });
  }

  record(capture: TurnUsageCapture) {
    const { attribution, usage, startedAtMs, endedAtMs, nativeSessionId, nativeTurnId, messageId, replyId, model } = capture;
    const normalized = normalizeTurnUsage(usage);
    if (!normalized) {
      this.onSettled?.(capture, false);
      return false;
    }
    const { estimatedCostUsd, ...tokens } = normalized;
    const { recordId, targetId, routeMode, gatewayId, workspaceId, memberId, secretaryId, identityId,
      accountId, harnessId, workspacePath, quotaScope } = attribution;
    const legacyId = configDigest(replyId ? ["reply", targetId, recordId, replyId]
      : ["turn", targetId, nativeSessionId || recordId, nativeTurnId || messageId]);
    const record: RuntimeTurnUsageRecord = {
      recordId, targetId, routeMode, ...tokens,
      ...(routeMode === "native" && !subscription(attribution) && estimatedCostUsd !== undefined && { estimatedCostUsd }),
      ...(routeMode === "gateway" && gatewayId && { gatewayId }), ...(workspaceId && { workspaceId }),
      ...(memberId && { memberId }), ...(identityId && { identityId }), ...(accountId !== undefined && { accountId }), ...(harnessId && { harnessId }),
      ...(secretaryId && { secretaryId }), ...(quotaScope && { quotaScope }),
      ...(workspacePath && { workspacePath }), ...(nativeSessionId && { nativeSessionId }), ...(nativeTurnId && { nativeTurnId }),
      id: !replyId && accountId ? configDigest([legacyId, accountId, recordId]) : legacyId,
      startedAt: iso(startedAtMs), ts: iso(endedAtMs), messageId, model, source: usage.source,
      ...(usage.responseIds && { responseIds: usage.responseIds }),
    };
    this.pendingWrites++;
    return this.queue.run(async () => {
      let recorded = false;
      try {
        const from = cutoff(new Date());
        if (this.records.has(record.id) || this.records.get(legacyId)?.recordId === recordId || record.ts < from) return false;
        const oldest = this.records.values().next().value;
        if (this.needsRewrite || this.records.size === MAX_TURNS || (oldest && oldest.ts < from)) {
          await this.rewrite(this.retain([...this.records.values(), record]));
          if (!this.records.has(record.id)) return false;
        } else {
          try { await appendFile(this.file, JSON.stringify(record) + "\n", { mode: 0o600 }); }
          catch (error) { this.needsRewrite = true; throw error; }
          this.records.set(record.id, record);
        }
        recorded = true;
        this.onRecorded?.(record);
        return true;
      } finally {
        this.pendingWrites--;
        this.onSettled?.(capture, recorded);
      }
    });
  }

  rememberGatewayBilling(evidence: ReadonlyMap<string, RecordedUsageBilling>) {
    return this.queue.run(async () => {
      const updated = [...evidence].flatMap(([id, gatewayBilling]) => {
        const row = this.records.get(id);
        return row && !row.gatewayBilling ? [{ ...row, gatewayBilling }] : [];
      });
      if (!updated.length) return;
      if (this.needsRewrite) return this.rewrite(this.retain(new Map([...this.records, ...updated.map(row => [row.id, row] as const)]).values()));
      try { await appendFile(this.file, updated.map(row => JSON.stringify(row) + "\n").join(""), { mode: 0o600 }); }
      catch (error) { this.needsRewrite = true; throw error; }
      for (const row of updated) this.records.set(row.id, row);
    });
  }

  entries(now = new Date()): StoredTurnUsage[] {
    const from = cutoff(now);
    return [...this.records.values()].filter(record => record.ts >= from);
  }

  settledEntries(now: Date): Promise<RuntimeTurnUsageRecord[]> {
    return this.queue.run(async () => this.entries(now));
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
        const pricing = new Set(records.map(row => row.priceSource));
        const priceSource = pricing.size === 1 ? pricing.values().next().value : "mixed";
        return {
          memberId: records[0].memberId, identityId: records[0].identityId, ...totals(records),
          source: records.every(r => r.routeMode === "gateway") ? "gateway" :
            records.some(r => r.routeMode === "gateway") ? "mixed" : "native",
          priceSource, ...(records.every(subscription) && { billing: "subscription" as const }),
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

  private retain(records: Iterable<StoredTurnUsage>) {
    const from = cutoff(new Date());
    return [...records].filter(record => record.ts >= from).sort((a, b) => a.ts.localeCompare(b.ts)).slice(-MAX_TURNS);
  }

  private async rewrite(records: StoredTurnUsage[]) {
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
