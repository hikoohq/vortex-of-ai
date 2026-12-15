import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { HarnessReadUsageExtraDir, HarnessReadUsageOptions, HarnessUsageReadResult, HarnessUsageRecord } from "@hikoo-core/ai-law-contracts";
import { isPathWithin } from "./storage.js";

export const usageObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export const usageText = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
export const usageCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function usageTime(value: unknown): string | undefined {
  const time = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN;
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function usageId(profile: string, ...ids: unknown[]): string | undefined {
  if (ids.some(value => !usageText(value))) return;
  return createHash("sha256").update(JSON.stringify([profile, ...ids])).digest("hex");
}

export async function* usageJsonLines(file: Awaited<ReturnType<typeof open>>, size: number) {
  if (size === 0) return;
  const input = file.createReadStream({ autoClose: false, start: 0, end: size - 1 });
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    const row = usageObject(raw);
    if (row) yield row;
  }
}

export interface LocalUsageScanTarget {
  path: string;
  root: string;
  attribution?: Omit<HarnessReadUsageExtraDir, "dir">;
}

export async function collectExtraUsageTargets(
  defaultRoot: string,
  extraDirs: readonly HarnessReadUsageExtraDir[] | undefined,
  listFilesForRoot: (root: string, extra?: HarnessReadUsageExtraDir) => Promise<readonly string[]>,
): Promise<LocalUsageScanTarget[]> {
  const targets = new Map<string, LocalUsageScanTarget>();
  const addRoot = async (dir: string, extra?: HarnessReadUsageExtraDir) => {
    const absolute = resolve(dir);
    const realRoot = await realpath(absolute).catch(() => undefined);
    if (extra && !realRoot) return;
    const root = realRoot ?? absolute;
    const attribution = extra && {
      sourceKind: extra.sourceKind, accountId: extra.accountId, identityId: extra.identityId,
      workspaceId: extra.workspaceId, memberId: extra.memberId,
    };
    for (const value of await listFilesForRoot(absolute, extra)) {
      const path = resolve(value);
      if (extra && !isPathWithin(absolute, path)) continue;
      const physical = await realpath(path).catch(() => undefined);
      if (extra && physical !== resolve(root, relative(absolute, path))) continue;
      const key = physical ?? path;
      const current = targets.get(key);
      if (!current || (extra && (!current.attribution || root.length > current.root.length))) {
        targets.set(key, { path, root, attribution });
      }
    }
  };
  await addRoot(defaultRoot);
  for (const extra of extraDirs ?? []) {
    if (isAbsolute(extra.dir)) await addRoot(extra.dir, extra);
  }
  return [...targets.values()];
}

export function withLocalUsageAttribution(row: HarnessUsageRecord, target: LocalUsageScanTarget): HarnessUsageRecord {
  const value = target.attribution;
  if (!value) return row;
  return {
    ...row,
    sourceKind: value.sourceKind,
    accountId: value.accountId ?? row.accountId,
    identityId: value.identityId ?? row.identityId,
    workspaceId: value.workspaceId ?? row.workspaceId,
    memberId: value.memberId ?? row.memberId,
  };
}

const PARSER_VERSION = 2;

export async function scanLocalUsage(
  targetId: string,
  paths: readonly (string | LocalUsageScanTarget)[],
  options: HarnessReadUsageOptions,
  read: (file: Awaited<ReturnType<typeof open>>, path: string, size: number, target: LocalUsageScanTarget) => AsyncIterable<HarnessUsageRecord>,
  parserVersion = PARSER_VERSION,
): Promise<HarnessUsageReadResult> {
  const { since = -Infinity, knownFiles = {} } = options;
  const presentFiles: string[] = [];
  const scannedFiles: HarnessUsageReadResult["scannedFiles"] = [];
  let recordCount = 0;
  let truncated = false;
  for (const item of paths) {
    const target = typeof item === "string" ? { path: item, root: dirname(item) } : item;
    const { path } = target;
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    presentFiles.push(path);
    const { size, mtimeMs } = info;
    const known = knownFiles[path];
    if (known?.size === size && known.mtimeMs === mtimeMs && known.parserVersion === parserVersion) continue;
    if (scannedFiles.length >= 1000 || recordCount >= 4000) {
      truncated = true;
      continue;
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) continue;
    try {
      const records = new Map<string, HarnessUsageRecord>();
      for await (const row of read(file, path, size, target)) {
        if (Date.parse(row.ts) >= since) records.set(row.id, withLocalUsageAttribution(row, target));
      }
      const after = await file.stat();
      if (after.dev !== info.dev || after.ino !== info.ino || after.size !== size || after.mtimeMs !== mtimeMs) continue;
      recordCount += records.size;
      scannedFiles.push({ path, mtimeMs, size, records: [...records.values()] });
    } catch {
      // Keep the prior import if a file is temporarily unreadable.
    } finally {
      await file.close();
    }
  }
  return { targetId, parserVersion, presentFiles, scannedFiles, ...(truncated && { truncated }) };
}
