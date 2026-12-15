import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { USAGE_RETENTION_DAYS, type HarnessReadUsageOptions, type HarnessUsageReadResult, type HarnessUsageScannedFile,
  type UnifiedUsageNativeMeta } from "@hikoo-core/ai-law-contracts";
import { isPathWithin, readJsonFile, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { offlineUsageEntry, type LocalUsageEntry } from "./usage-merge.js";

export interface NativeUsageReader {
  targets(): Promise<string[]>;
  read(targetId: string, options: HarnessReadUsageOptions): Promise<HarnessUsageReadResult | undefined>;
  scopeUsage?(results: HarnessUsageReadResult[]): Promise<{
    results: HarnessUsageReadResult[];
    filePaths: ReadonlyMap<string, string>;
    recordDirs: ReadonlyMap<string, string>;
  }>;
}

type CachedFile = HarnessUsageScannedFile & { targetId: string; parserVersion?: number };
type CachedUsage = { specVersion?: string; targetId?: string; parsedFiles?: CachedFile[] };
type NativeUsageSnapshot = { results: HarnessUsageReadResult[]; meta: UnifiedUsageNativeMeta };
const SPEC_VERSION = "4";
const MAX_BATCH_ROUNDS = 64;
const fileKey = (targetId: string, path: string) => JSON.stringify([targetId, path]);
const safeShardName = (targetId: string) => /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(targetId)
  ? targetId : `_h_${createHash("sha256").update(targetId).digest("hex").slice(0, 24)}`;

function validCachedFile(file: CachedFile): boolean {
  return typeof file?.path === "string" && isAbsolute(file.path) && typeof file.targetId === "string" &&
    Number.isFinite(file.mtimeMs) && Number.isSafeInteger(file.size) && file.size >= 0 &&
    (file.parserVersion === undefined || Number.isFinite(file.parserVersion)) && Array.isArray(file.records);
}

function ignoreMissing(error: NodeJS.ErrnoException): void {
  if (error.code !== "ENOENT") throw error;
}

async function updateShard(dir: string, targetId: string, parsedFiles: CachedFile[]): Promise<void> {
  const path = join(dir, `${safeShardName(targetId)}.json`);
  if (!isPathWithin(dir, path)) throw new Error("Invalid usage cache shard path.");
  if (!parsedFiles.length) return unlink(path).catch(ignoreMissing);
  await writeJsonAtomic(path, { specVersion: SPEC_VERSION, targetId, parsedFiles }, { mode: 0o600, compact: true });
}

function logCacheError(error: NodeJS.ErrnoException): void {
  console.error("[usage] Could not update the native usage cache:", error.code ?? error.name);
}

export class NativeUsageScanner {
  private readonly cacheDir: string;
  private readonly cacheFile: string;
  private migratedFromLegacy = false;
  private index?: Map<string, CachedFile>;
  private snapshot?: NativeUsageSnapshot;
  private inFlight?: Promise<NativeUsageSnapshot>;
  private readonly notices = new Map<string, string[]>();

  constructor(privateRoot: string, private readonly reader?: NativeUsageReader) {
    this.cacheDir = join(privateRoot, "usage-native-cache");
    this.cacheFile = join(privateRoot, "usage-native-cache.json");
  }

  async read() {
    const snapshot = this.snapshot ? {
      ...this.snapshot, meta: { ...this.snapshot.meta, cacheHit: true, filesScanned: 0, scanDurationMs: 0 },
    } : await this.refresh();
    const scoped = await this.reader?.scopeUsage?.(snapshot.results);
    const unique = new Map<string, LocalUsageEntry>();
    for (const { targetId, scannedFiles } of scoped?.results ?? snapshot.results) {
      for (const file of scannedFiles) {
        const path = scoped?.filePaths.get(file.path) ?? file.path;
        for (const row of file.records) {
          const entry = offlineUsageEntry(targetId, row, path);
          if (entry && (unique.get(entry.id)?.ts ?? "") < entry.ts) unique.set(entry.id, entry);
        }
      }
    }
    return { entries: [...unique.values()], meta: snapshot.meta, recordDirs: scoped?.recordDirs };
  }

  refresh(): Promise<NativeUsageSnapshot> {
    return this.inFlight ??= this.scan().finally(() => { this.inFlight = undefined; });
  }

  private async load() {
    const index = new Map<string, CachedFile>();
    const entries = await readdir(this.cacheDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      try {
        const shard = await readJsonFile<CachedUsage>(join(this.cacheDir, entry.name));
        if (shard?.specVersion !== SPEC_VERSION || typeof shard.targetId !== "string" ||
            entry.name !== `${safeShardName(shard.targetId)}.json` || !Array.isArray(shard.parsedFiles)) continue;
        for (const file of shard.parsedFiles) {
          if (validCachedFile(file) && file.targetId === shard.targetId) index.set(fileKey(file.targetId, file.path), file);
        }
      } catch { /* A damaged shard does not prevent loading the others. */ }
    }
    if (index.size) return index;
    const legacy = await readJsonFile<CachedUsage>(this.cacheFile).catch(() => undefined);
    if (legacy?.specVersion !== SPEC_VERSION || !Array.isArray(legacy.parsedFiles)) return index;
    this.migratedFromLegacy = true;
    for (const file of legacy.parsedFiles) {
      if (validCachedFile(file)) {
        index.set(fileKey(file.targetId, file.path), file);
      }
    }
    return index;
  }

  private async migrateLegacy(byTarget: Map<string, CachedFile[]>): Promise<void> {
    const staging = await mkdtemp(join(dirname(this.cacheDir), ".usage-native-cache-"));
    try {
      const shards = join(staging, "shards");
      await mkdir(shards, { mode: 0o700 });
      for (const [targetId, files] of byTarget) await updateShard(shards, targetId, files);
      // Publish the complete set together. A partial set must not hide the legacy file on restart.
      await rename(this.cacheDir, join(staging, "invalid")).catch(ignoreMissing);
      await rename(shards, this.cacheDir);
      this.migratedFromLegacy = false;
      await unlink(this.cacheFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") console.error("[usage] Could not remove the legacy native usage cache:", error.code ?? error.name);
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async scanTarget(targetId: string, initial: CachedFile[], since: number) {
    const files = new Map(initial.map(file => [file.path, file]));
    let scanned = 0;
    for (let round = 0; round < MAX_BATCH_ROUNDS; round++) {
      const knownFiles = Object.fromEntries([...files.values()].map(({ path, size, mtimeMs, parserVersion, records }) =>
        [path, { size, mtimeMs, parserVersion, records: records.length }]));
      const result = await this.reader?.read(targetId, { since, knownFiles }).catch(() => undefined);
      if (result?.targetId !== targetId) break;
      const present = new Set(result.presentFiles);
      for (const path of files.keys()) if (!present.has(path)) files.delete(path);
      for (const file of result.scannedFiles) {
        if (!isAbsolute(file.path) || !present.has(file.path)) continue;
        files.set(file.path, { ...file, targetId, parserVersion: result.parserVersion });
        scanned++;
      }
      this.notices.set(targetId, result.notices ?? []);
      if (!result.truncated || !result.scannedFiles.length) break;
    }
    return { files, scanned };
  }

  private async scan(): Promise<NativeUsageSnapshot> {
    const start = performance.now(), now = new Date();
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1 - USAGE_RETENTION_DAYS).getTime();
    const prior = this.index ?? await this.load();
    const byTarget = new Map<string, CachedFile[]>();
    for (const file of prior.values()) {
      const files = byTarget.get(file.targetId) ?? [];
      files.push(file);
      byTarget.set(file.targetId, files);
    }
    const targetIds = await this.reader?.targets().catch(() => []) ?? [];
    const scanned = await Promise.all([...new Set(targetIds)].map(async targetId => ({ targetId,
      ...await this.scanTarget(targetId, byTarget.get(targetId) ?? [], since),
    })));
    for (const { targetId, files } of scanned) byTarget.set(targetId, [...files.values()]);
    const next = new Map<string, CachedFile>();
    const nextByTarget = new Map<string, CachedFile[]>();
    const changedTargets = new Set<string>();
    const targets: UnifiedUsageNativeMeta["targets"] = Object.create(null);
    const results: HarnessUsageReadResult[] = [];
    for (const [targetId, files] of byTarget) {
      if (!files.length) continue;
      const scannedFiles: CachedFile[] = [], ids = new Set<string>();
      for (const file of files) {
        const records = file.records.filter(row => row && Date.parse(row.ts) >= since);
        const retained = records.length === file.records.length ? file : { ...file, records };
        const key = fileKey(targetId, file.path);
        next.set(key, retained);
        if (prior.get(key) !== retained) changedTargets.add(targetId);
        scannedFiles.push(retained);
        for (const record of records) {
          if (offlineUsageEntry(targetId, record, file.path)) ids.add(record.id);
        }
      }
      nextByTarget.set(targetId, scannedFiles);
      results.push({ targetId, scannedFiles, presentFiles: scannedFiles.map(file => file.path) });
      targets[targetId] = { files: files.length, records: ids.size };
    }
    for (const [key, file] of prior) if (!next.has(key)) changedTargets.add(file.targetId);
    const changed = changedTargets.size > 0;
    this.index = next;
    if (this.migratedFromLegacy) {
      await this.migrateLegacy(nextByTarget).catch(logCacheError);
    } else {
      for (const targetId of changedTargets) {
        await updateShard(this.cacheDir, targetId, nextByTarget.get(targetId) ?? []).catch(logCacheError);
      }
    }
    const notices = [...this.notices.values()].flat();
    return this.snapshot = { results, meta: {
      scannedAt: now.toISOString(), cacheHit: !changed, scanDurationMs: performance.now() - start,
      filesScanned: scanned.reduce((sum, target) => sum + target.scanned, 0), dedupedNativeCount: 0,
      targets, ...(notices.length && { notices }),
    } };
  }
}
