import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  resolveIdentityNameTemplate,
  type GatewayUsageFeed,
  type UnifiedUsageFacets,
  type UnifiedUsageGroupBy,
  type UnifiedUsageHeatmapCell,
  type UnifiedUsageLedgerEntry,
  type UnifiedUsageLedgerQuery,
  type UnifiedUsageQuery,
  type UnifiedUsageRow,
} from "@hikoo-core/ai-law-contracts";
import { readGroup, type Resource } from "@hikoo-core/ai-scroll-spec";
import { directoryFinder, redactLogText } from "@hikoo-core/ai-tide-core";
import { inWindow, type UsageBucket, type UsageWindow } from "./usage-stats.js";

const filters = ["workspaceId", "workspacePath", "memberId", "secretaryId", "recordId", "identityId", "accountId", "targetId", "model", "groupId", "externalKeyId"] as const;
export const unattributed = "__unattributed__";
export const safeUsageText = (value?: string, max = 160) => typeof value === "string"
  ? redactLogText(value).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max) || undefined : undefined;

/** Remembers results for one query: its many records repeat a few paths, models and names. */
function remember<V>(compute: (value: string) => V): (value: string) => V {
  const known = new Map<string, V>();
  return value => {
    if (!known.has(value)) known.set(value, compute(value));
    return known.get(value)!;
  };
}

type UsageDimensions = Pick<UsageBucket, typeof filters[number] | "externalKeyName" | "gatewayId" | "source">;
export function matchesUsage(row: UsageDimensions, query: UnifiedUsageQuery) {
  return (!query.source || query.source === "all" || row.source === query.source) &&
    (query.gatewayId === undefined || row.gatewayId === query.gatewayId || row.groupId === query.gatewayId ||
      query.gatewayId === "" && !row.gatewayId) &&
    filters.every(key => {
      const selected = query[key];
      if (selected === undefined) return true;
      if (selected === unattributed) {
        if (key === "workspaceId" || key === "workspacePath") return !row.workspaceId && !row.workspacePath;
        if (key === "memberId" || key === "secretaryId" || key === "identityId" || key === "accountId" || key === "externalKeyId") return !row[key];
      }
      return (row[key] ?? "") === selected;
    });
}

export function matchesLedger(row: UnifiedUsageLedgerEntry, query: UnifiedUsageLedgerQuery) {
  if (!matchesUsage(row, query)) return false;
  const status = query.status;
  if (typeof status === "number" && row.httpStatus !== status) return false;
  if (status === "error" && !row.error || (status === "ok" || status === "success") && row.error) return false;
  if (status === "429" || status === "5xx" || status === "timeout" || status === "network" || status === "other") {
    if (status !== row.errorKind) return false;
  }
  const failedOver = row.failoverSaved || (row.failoverAttempts ?? 0) > 0;
  return (!query.failoverOnly || failedOver) && (query.preset !== "errors-failover" || row.error || failedOver) &&
    (query.preset !== "slow-ttft" || row.ttftMs !== undefined);
}

export async function usageLabels(resources: readonly Resource[], accountLabels: ReadonlyMap<string, string>, feed?: GatewayUsageFeed) {
  const workspaces = resources.flatMap(row => row.kind === "workspace" ? [row] : []);
  const roots = await Promise.all(workspaces.map(async row => ({ ...row, rootPath: await realpath(row.rootPath).catch(() => row.rootPath) })));
  roots.sort((a, b) => b.rootPath.length - a.rootPath.length);
  const workspaceNames = new Map(workspaces.map(row => [row.id, safeUsageText(row.name)]));
  const identities = resources.flatMap(row => row.kind === "identity" ? [row] : []);
  const identityNames = new Map(identities.map(row => [row.id, safeUsageText(row.name)]));
  const groups = await Promise.all(workspaces.map(async row => [row.id, await readGroup(row.rootPath).catch(() => undefined)] as const));
  const memberNames = new Map(groups.map(([id, group]) => [id, new Map(group?.members.map(member => {
    const identity = member.identity ? identityNames.get(member.identity) : member.harness;
    const raw = member.overrideName?.trim() || member.name;
    const name = resolveIdentityNameTemplate(raw, identity, [member.identity, member.harness, member.id]);
    return [member.id, safeUsageText(name)];
  }))]));
  const gateways = new Map(Object.entries(feed?.gatewayNames ?? {}));
  const gatewayName = (id?: string) => id ? safeUsageText(gateways.get(id)) ?? id : undefined;
  const findRoot = directoryFinder(roots, root => root.rootPath);
  const workspaceAt = remember(path => isAbsolute(path) ? findRoot(path)?.id : undefined);
  const pathText = remember(path => safeUsageText(path, 1024));
  const nameText = remember(name => safeUsageText(name));
  const accountLabel = remember(id => safeUsageText(accountLabels.get(id)) ?? id);
  const scope = <T extends UsageDimensions & { workspaceName?: string; memberName?: string; identityName?: string; accountLabel?: string }>(row: T): T => {
    const { workspacePath, memberId, identityId, accountId, externalKeyName, model } = row;
    const workspaceId = row.workspaceId ?? (workspacePath ? workspaceAt(workspacePath) : undefined);
    return { ...row, workspaceId, workspacePath: workspacePath ? pathText(workspacePath) : undefined,
      workspaceName: workspaceId ? workspaceNames.get(workspaceId) : undefined,
      memberName: workspaceId && memberId ? memberNames.get(workspaceId)?.get(memberId) : undefined,
      identityName: identityId ? identityNames.get(identityId) : undefined,
      accountLabel: accountId ? accountLabel(accountId) : undefined,
      externalKeyName: externalKeyName ? nameText(externalKeyName) : undefined, model: nameText(model) ?? "(unknown)",
    };
  };
  return { scope, gatewayName };
}

type RowIdentity = Omit<UnifiedUsageRow, keyof import("@hikoo-core/ai-law-contracts").UnifiedUsageTotals | "source" | "priceSource">;
type UsageRowDimensions = UsageDimensions & Pick<UsageBucket, "date" | "workspaceName" | "memberName" | "secretaryName" | "identityName"
  | "accountLabel" | "upstreamModel">;
export function usageRow(bucket: UsageRowDimensions, by: UnifiedUsageGroupBy, gatewayName: (id?: string) => string | undefined): RowIdentity {
  const { workspaceId, workspacePath, workspaceName, memberId, memberName, identityId, identityName, accountId, accountLabel,
    secretaryId, targetId, gatewayId, groupId, date, model, source, upstreamModel, externalKeyId, externalKeyName } = bucket;
  const workspace = workspaceId ?? workspacePath;
  const workspaceLabel = workspaceName ?? workspace;
  const keyed = (key?: string, label = key): RowIdentity => ({ key: key ?? unattributed, label: label ?? "未归因", model: "", gatewayId: "" });
  switch (by) {
    case "workspace": return { ...keyed(workspace, workspaceLabel), workspaceId, workspacePath, workspaceName };
    case "member": return { ...keyed(JSON.stringify([workspace, memberId, identityId]),
      [memberName ?? memberId, identityName ?? identityId].filter(Boolean).join(" · ") || "未归因"),
      workspaceId, workspacePath, workspaceName, memberId, memberName, identityId, identityName };
    case "secretary": {
      const secretaryName = safeUsageText(bucket.secretaryName);
      return { ...keyed(secretaryId, secretaryName ?? secretaryId), secretaryId, ...(secretaryName && { secretaryName }) };
    }
    case "identity": return { ...keyed(identityId, identityName ?? identityId), identityId, identityName };
    case "account": return { ...keyed(accountId, accountLabel ?? accountId), accountId, accountLabel };
    case "target": return { ...keyed(targetId), targetId };
    case "model": return { ...keyed(model), model };
    case "source": return keyed(source);
    case "provider": return { ...keyed(gatewayId ?? targetId, gatewayName(gatewayId) ?? targetId), gatewayId: gatewayId ?? "", targetId: gatewayId ? undefined : targetId };
    case "group": return { ...keyed(groupId ?? "__direct__", gatewayName(groupId) ?? "直连供应商"), groupId };
    case "external-key": return { ...keyed(externalKeyId, externalKeyName ?? externalKeyId), externalKeyId, externalKeyName };
    case "date": return { ...keyed(date), date };
    case "detail": return { ...keyed(JSON.stringify([source, gatewayId, groupId, targetId, accountId, model]),
      [gatewayName(groupId), gatewayName(gatewayId) ?? targetId, model].filter(Boolean).join(" · ")),
      gatewayId: gatewayId ?? "", groupId, targetId, model, upstreamModel, accountId, accountLabel };
  }
}

export function usageFacets(buckets: readonly UsageBucket[], gatewayName: (id?: string) => string | undefined): UnifiedUsageFacets {
  const unique = <T>(items: Array<T | undefined>, key: (row: T) => string) =>
    [...new Map(items.flatMap(item => item === undefined ? [] : [[key(item), item] as const])).values()].sort((a, b) => key(a).localeCompare(key(b)));
  const secretaryNames = new Map<string, string>();
  for (const { secretaryId, secretaryName } of buckets) {
    if (secretaryId) secretaryNames.set(secretaryId, safeUsageText(secretaryName) ?? secretaryNames.get(secretaryId) ?? secretaryId);
  }
  return {
    workspaces: unique(buckets.map(({ workspaceId, workspacePath, workspaceName }) => workspaceId || workspacePath
      ? { workspaceId, workspacePath, workspaceName: workspaceName ?? workspaceId ?? workspacePath! } : undefined), row => row.workspaceId ?? row.workspacePath!),
    members: unique(buckets.map(({ workspaceId, workspacePath, memberId, memberName }) => memberId
      ? { workspaceId, workspacePath, memberId, memberName: memberName ?? memberId } : undefined), row => JSON.stringify([row.workspaceId ?? row.workspacePath, row.memberId])),
    secretaries: [...secretaryNames].sort(([a], [b]) => a.localeCompare(b)).map(([secretaryId, secretaryName]) => ({ secretaryId, secretaryName })),
    identities: unique(buckets.map(({ identityId, identityName }) => identityId ? { identityId, identityName: identityName ?? identityId } : undefined), row => row.identityId),
    accounts: unique(buckets.map(({ accountId, accountLabel }) => accountId ? { accountId, accountLabel: accountLabel ?? accountId } : undefined), row => row.accountId),
    targets: unique(buckets.map(row => row.targetId), id => id), models: unique(buckets.map(row => row.model), id => id),
    gateways: unique(buckets.map(({ gatewayId }) => gatewayId ? { gatewayId, gatewayName: gatewayName(gatewayId) ?? gatewayId } : undefined), row => row.gatewayId),
    externalKeys: unique(buckets.map(({ externalKeyId, externalKeyName }) => externalKeyId ? { externalKeyId, externalKeyName: externalKeyName ?? externalKeyId } : undefined), row => row.externalKeyId),
  };
}

export function usageHeatmap(buckets: readonly UsageBucket[], window: UsageWindow, query: UnifiedUsageQuery, feed?: GatewayUsageFeed) {
  const cells = new Map<number, UnifiedUsageHeatmapCell>();
  const precise = new Map<string, [tokens: number, requests: number]>();
  const add = (date: string, hour: number, tokens: number, requests: number) => {
    if (!requests || !inWindow(date, hour, window)) return;
    const weekday = (new Date(`${date}T00:00:00`).getDay() + 6) % 7;
    const key = weekday * 24 + hour;
    const cell = cells.get(key) ?? { weekday, hour, tokens: 0, requests: 0 };
    cell.tokens += tokens;
    cell.requests += requests;
    cells.set(key, cell);
  };
  for (const { date, hour, requests, inputTokens, outputTokens, gatewayId, groupId, source } of buckets) {
    if (hour === undefined) continue;
    const tokens = inputTokens + outputTokens;
    add(date, hour, tokens, requests);
    if (source === "gateway" && gatewayId) {
      const key = JSON.stringify([date, gatewayId, groupId, hour]);
      const pair = precise.get(key) ?? [0, 0];
      pair[0] += tokens;
      pair[1] += requests;
      precise.set(key, pair);
    }
  }
  if ((!query.source || query.source === "all" || query.source === "gateway") &&
      filters.every(key => key === "groupId" || query[key] === undefined)) {
    for (const [date, scopes] of Object.entries(feed?.dayHours ?? {})) {
      if (!inWindow(date, undefined, { ...window, start: Date.parse(window.fromDate + "T00:00:00") })) continue;
      for (const [scope, hours] of Object.entries(scopes)) {
        let ids: unknown;
        try { ids = JSON.parse(scope); } catch { continue; }
        if (!Array.isArray(ids) || typeof ids[0] !== "string") continue;
        const [gateway, group] = ids;
        if (query.gatewayId !== undefined && query.gatewayId !== gateway && query.gatewayId !== group ||
            query.groupId !== undefined && query.groupId !== (group ?? "")) continue;
        for (const [slot, pair] of Object.entries(hours)) {
          if (!pair) continue;
          const hour = Number(slot);
          const [tokens, requests] = precise.get(JSON.stringify([date, gateway, group, hour])) ?? [0, 0];
          add(date, hour, Math.max(0, pair[0] - tokens), Math.max(0, pair[1] - requests));
        }
      }
    }
  }
  return [...cells].sort(([a], [b]) => a - b).map(([, cell]) => cell);
}

export function publicUsageEntry(row: UnifiedUsageLedgerEntry): UnifiedUsageLedgerEntry {
  return {
    id: row.id, ts: row.ts, source: row.source, nativeOrigin: row.nativeOrigin, gatewayId: safeUsageText(row.gatewayId),
    groupId: safeUsageText(row.groupId), externalKeyId: safeUsageText(row.externalKeyId), externalKeyName: safeUsageText(row.externalKeyName),
    targetId: safeUsageText(row.targetId), workspaceId: safeUsageText(row.workspaceId), workspaceName: safeUsageText(row.workspaceName),
    workspacePath: safeUsageText(row.workspacePath, 1024), memberId: safeUsageText(row.memberId), memberName: safeUsageText(row.memberName),
    secretaryId: safeUsageText(row.secretaryId), secretaryName: safeUsageText(row.secretaryName), recordId: safeUsageText(row.recordId, 256),
    identityId: safeUsageText(row.identityId), identityName: safeUsageText(row.identityName), accountId: safeUsageText(row.accountId),
    accountLabel: safeUsageText(row.accountLabel), protocol: row.protocol, model: safeUsageText(row.model) ?? "(unknown)",
    upstreamModel: safeUsageText(row.upstreamModel), billing: row.billing, priceSource: row.priceSource, unpricedRequests: row.unpricedRequests,
    httpStatus: row.httpStatus, error: row.error, errorKind: row.errorKind, errorCode: safeUsageText(row.errorCode),
    failoverAttempts: row.failoverAttempts, failoverSaved: row.failoverSaved, freshInputTokens: row.freshInputTokens,
    cacheReadTokens: row.cacheReadTokens, cacheWriteTokens: row.cacheWriteTokens, visibleOutputTokens: row.visibleOutputTokens,
    reasoningTokens: row.reasoningTokens, totalTokens: row.totalTokens, estimatedCostUsd: row.estimatedCostUsd, cacheSavedUsd: row.cacheSavedUsd,
    ttftMs: row.ttftMs, durationMs: row.durationMs, tps: row.tps,
  };
}
