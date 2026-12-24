import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DETAIL_CODES, failedPrecondition, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { hikooEnv } from "./config.js";

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export function unpackedPath(path: string): string {
  return path.replace(/([\\/])app\.asar(?=[\\/])/, "$1app.asar.unpacked");
}

export function bundledPluginsDirectory(entryPath: string): string | undefined {
  const bundled = hikooEnv.bundledPluginsDir;
  if (bundled) return resolve(bundled);
  const archive = /^(.*)[\\/]app\.asar\.unpacked(?:[\\/]|$)/.exec(unpackedPath(entryPath));
  if (archive) return join(archive[1], "bundled-plugins");
}

export class KeyedSerialQueue {
  private readonly queues = new Map<string, { tail: Promise<unknown>; pending: number }>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const entry = this.queues.get(key) ?? { tail: Promise.resolve(), pending: 0 };
    entry.pending += 1;
    this.queues.set(key, entry);
    const result = entry.tail.then(work);
    entry.tail = result
      .catch(() => undefined)
      .finally(() => {
        entry.pending -= 1;
        if (entry.pending === 0 && this.queues.get(key) === entry) {
          this.queues.delete(key);
        }
      });
    return result;
  }

  get size(): number {
    return this.queues.size;
  }
}

export async function ensureDir(dirPath: string, mode = 0o700): Promise<string> {
  const resolved = resolve(dirPath);
  await mkdir(resolved, { recursive: true, mode });
  return resolved;
}

export async function renameWithRetry(temp: string, target: string, beforeRetry?: () => Promise<void>): Promise<void> {
  if (process.platform !== "win32") return rename(temp, target);
  for (const backoff of [25, 50, 100, 200]) {
    try { return await rename(temp, target); }
    catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw error;
      await delay(backoff);
      await beforeRetry?.();
    }
  }
  await rename(temp, target);
}

/**
 * Link only the login file, leaving all session and configuration data local.
 * Idempotent if target exists; when `replaceSymlink` is true, atomically updates
 * an existing symlink to the current resolved source while preserving regular member-owned files.
 */
export async function linkLoginFile(
  source: string,
  target: string,
  options?: { replaceSymlink?: boolean },
): Promise<void> {
  if (!isAbsolute(source) || !isAbsolute(target)) throw invalidArgument("Login paths must be absolute.");
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && (!options?.replaceSymlink || !existing.isSymbolicLink())) return;
  let native: string;
  try { native = await realpath(source); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw failedPrecondition("Log in with the CLI before sharing credentials.", { code: DETAIL_CODES.LOGIN_REQUIRED });
    throw error;
  }
  if (!(await stat(native)).isFile()) throw invalidArgument("Expected a regular login file.");
  if (existing?.isSymbolicLink()) {
    const current = await readlink(target).catch(() => undefined);
    if (current === native) return;
    const parent = dirname(target);
    await ensureDir(parent);
    const temp = join(parent, `.${randomUUID()}.link`);
    try {
      await symlink(native, temp);
      await renameWithRetry(temp, target, async () => {
        if (!(await lstat(target)).isSymbolicLink()) throw failedPrecondition("The member's login file changed during replacement.");
      });
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return;
  }
  await ensureDir(dirname(target));
  try { await symlink(native, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T | undefined>;
export async function readJsonFile<T>(filePath: string, fallback: T): Promise<T>;
export async function readJsonFile<T>(
  filePath: string,
  fallback?: T,
): Promise<T | undefined> {
  try {
    const text = await readFile(filePath, "utf8");
    return JSON.parse(text) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: { mode?: number; compact?: boolean } = {},
): Promise<void> {
  const target = resolve(filePath);
  const parent = dirname(target);
  await ensureDir(parent);
  const temp = join(parent, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(value, null, options.compact ? undefined : 2)}\n`, {
      encoding: "utf8",
      mode: options.mode ?? 0o600,
    });
    await renameWithRetry(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function pathKey(value: string, platform: NodeJS.Platform): string {
  const resolved = (platform === "win32" ? win32 : posix).resolve(value);
  return platform === "darwin" || platform === "win32" ? resolved.normalize("NFC").toLowerCase() : resolved;
}

export function isPathWithin(parentDir: string, targetPath: string, platform = process.platform): boolean {
  const path = platform === "win32" ? win32 : posix;
  const rel = path.relative(pathKey(parentDir, platform), pathKey(targetPath, platform));
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/** Finds the first row whose directory contains a path. Prepares the directories once, for callers with many paths. */
export function directoryFinder<T>(rows: readonly T[], directoryOf: (row: T) => string, platform = process.platform) {
  const directories = rows.map(row => ({ row, path: directoryOf(row), key: pathKey(directoryOf(row), platform) }));
  return (path: string): T | undefined => {
    const key = pathKey(path, platform);
    return directories.find(directory => key.startsWith(directory.key) && isPathWithin(directory.path, path, platform))?.row;
  };
}

export async function walkFiles(root: string, suffix: string): Promise<string[]> {
  const readDirectory = async (dir: string) => (await lstat(dir)).isDirectory()
    ? readdir(dir, { withFileTypes: true }) : [];
  let rootEntries: Dirent[];
  try {
    rootEntries = await readDirectory(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const files: string[] = [];
  const visit = async (dir: string, entries: Dirent[]) => {
    const subdirs: string[] = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) subdirs.push(full);
      else if (entry.isFile() && entry.name.endsWith(suffix)) files.push(full);
    }
    await Promise.all(subdirs.map(async (sub) => {
      const children = await readDirectory(sub).catch(() => undefined);
      if (children) await visit(sub, children);
    }));
  };
  await visit(root, rootEntries);
  return files.sort();
}
