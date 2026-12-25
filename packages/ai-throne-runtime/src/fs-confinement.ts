import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync,
  unlinkSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { forbidden, failedPrecondition, invalidArgument, unavailable } from "@hikoo-core/ai-law-contracts";

export interface AnchoredIntakeTarget {
  dir: string;
  fileName: string;
  filePath: string;
  allowOverwrite: boolean;
  dirHandle?: FileHandle;
  verifyDirAnchor: () => void;
}

export interface ConfinedWriteHooks {
  /** Runs before entering the synchronous write and publish section. */
  beforePublish?: () => void | Promise<void>;
}

const intakeSegments = ["cache", "market", "intake"];
const noFollow = constants.O_NOFOLLOW ?? 0;
const directoryFlag = constants.O_DIRECTORY ?? 0;
const nonblock = constants.O_NONBLOCK ?? 0;
const isSingleSegment = (name: string) => Boolean(name) && name !== "." && name !== ".." && !/[/\\\x00]/.test(name);

function entry(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function anchorDirectory(path: string, createMissing: boolean) {
  if (!entry(path) && createMissing) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const info = entry(path);
  if (!info) throw invalidArgument("Market intake cache or request directory does not exist.");
  if (!info.isDirectory() || realpathSync(path) !== path) {
    throw forbidden("Market intake directory must be anchored and must not traverse symlinks.");
  }
  return info;
}

function regularFile(path: string) {
  const info = entry(path);
  if (info && !info.isFile()) throw forbidden("Market intake file must be a regular file, not a symlink or directory.");
  return info;
}

const unexpectedDestination = () => forbidden("Unexpected file appeared at the market intake response destination.");

export async function resolveAnchoredIntakeTarget(
  home: string | undefined, rawPath: unknown, forWrite: boolean,
): Promise<AnchoredIntakeTarget> {
  if (typeof rawPath !== "string" || !isAbsolute(rawPath) || /[\x00\r\n]/.test(rawPath)) {
    throw invalidArgument("Market intake file path must be an absolute path inside the market intake cache.");
  }
  if (!home) throw failedPrecondition("Market intake cache root is unavailable.");
  let realHome: string;
  try { realHome = realpathSync(home); }
  catch { throw failedPrecondition("Market intake home directory is unavailable."); }
  const root = join(realHome, ...intakeSegments);
  const inside = (path: string) => Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  const candidate = resolve(rawPath);
  const realRelative = relative(root, candidate);
  const rel = inside(realRelative) ? realRelative : relative(join(resolve(home), ...intakeSegments), candidate);
  const parts = rel.split(sep);
  if (!inside(rel) || parts.length > 2 || parts.some(part => !isSingleSegment(part))) {
    throw forbidden("Market intake file must stay within the intake cache or one existing request directory.");
  }
  const fileName = parts.pop()!;
  const dir = join(root, ...parts);
  const filePath = join(dir, fileName);
  let current = realHome;
  for (const segment of intakeSegments) {
    current = join(current, segment);
    anchorDirectory(current, forWrite);
  }
  const { dev, ino } = anchorDirectory(dir, false);
  const verifyDirAnchor = () => {
    const current = anchorDirectory(dir, false);
    if (current.dev !== dev || current.ino !== ino) {
      throw forbidden("Market intake destination directory identity changed.");
    }
  };
  const existing = regularFile(filePath);
  if (!existing && !forWrite) throw invalidArgument("Market intake request body file does not exist.");
  const dirHandle = directoryFlag ? await open(dir, constants.O_RDONLY | directoryFlag | noFollow) : undefined;
  try {
    if (dirHandle) {
      const pinned = await dirHandle.stat({ bigint: true });
      if (pinned.dev !== dev || pinned.ino !== ino) throw forbidden("Market intake destination directory identity changed.");
    }
    verifyDirAnchor();
    return { dir, fileName, filePath, allowOverwrite: Boolean(existing), dirHandle, verifyDirAnchor };
  } catch (error) {
    await dirHandle?.close();
    throw error;
  }
}

export async function readConfinedBodyFile(home: string | undefined, rawPath: unknown, maxBytes: number): Promise<Buffer> {
  const target = await resolveAnchoredIntakeTarget(home, rawPath, false);
  let file: FileHandle | undefined;
  try {
    file = await open(target.filePath, constants.O_RDONLY | noFollow | nonblock);
    const info = await file.stat({ bigint: true });
    target.verifyDirAnchor();
    const current = regularFile(target.filePath);
    if (!info.isFile() || !current || current.dev !== info.dev || current.ino !== info.ino) {
      throw forbidden("Market intake body file identity changed.");
    }
    if (info.size > maxBytes) throw invalidArgument("Market intake request body file exceeds maximum size.");
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return Buffer.concat(chunks, total);
      total += bytesRead;
      if (total > maxBytes) throw invalidArgument("Market intake request body file exceeds maximum size.");
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw forbidden("Market intake file must be a regular file, not a symlink.");
    if (code === "ENOENT") throw invalidArgument("Market intake request body file does not exist.");
    throw error;
  } finally {
    await file?.close().catch(() => {});
    await target.dirHandle?.close().catch(() => {});
  }
}

export async function writeConfinedResponseFile(
  target: AnchoredIntakeTarget, data: Buffer, maxBytes: number, assertSessionStillValid: () => void,
  hooks: ConfinedWriteHooks = {},
): Promise<{ written: number; dev: bigint; ino: bigint; sha256: string }> {
  if (data.length > maxBytes) throw unavailable("Market of AI response exceeded size limit.");
  if (!isSingleSegment(target.fileName) || join(target.dir, target.fileName) !== target.filePath) {
    throw forbidden("Market intake response file name must be a single path segment.");
  }
  if (hooks.beforePublish) await hooks.beforePublish();

  // Keep the session checks and publication in the same event-loop turn.
  target.verifyDirAnchor();
  assertSessionStillValid();
  const tmpPath = join(target.dir, ".market-resp-" + randomUUID() + ".tmp");
  const tmpFd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
  let stagedFile: BigIntStats | undefined;
  let hasTemporaryName = true;
  try {
    stagedFile = fstatSync(tmpFd, { bigint: true });
    writeFileSync(tmpFd, data);
    assertSessionStillValid();
    target.verifyDirAnchor();
    const staged = entry(tmpPath);
    if (!staged?.isFile() || staged.dev !== stagedFile.dev || staged.ino !== stagedFile.ino || staged.nlink !== 1n) {
      throw forbidden("Market intake temporary response file identity changed.");
    }
    if (regularFile(target.filePath) && !target.allowOverwrite) {
      throw unexpectedDestination();
    }
    if (!target.allowOverwrite && process.platform !== "win32") {
      try {
        linkSync(tmpPath, target.filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw unexpectedDestination();
        throw error;
      }
    } else {
      renameSync(tmpPath, target.filePath);
      hasTemporaryName = false;
    }
  } catch (primaryError) {
    try { ftruncateSync(tmpFd, 0); } catch {}
    try { fsyncSync(tmpFd); } catch {}
    throw primaryError;
  } finally {
    try { closeSync(tmpFd); } catch {}
    if (hasTemporaryName) {
      try {
        target.verifyDirAnchor();
        const staged = entry(tmpPath);
        if (staged?.isFile() && staged.dev === stagedFile?.dev && staged.ino === stagedFile.ino) unlinkSync(tmpPath);
      } catch {}
    }
  }
  return { written: data.length, dev: stagedFile.dev, ino: stagedFile.ino, sha256: createHash("sha256").update(data).digest("hex") };
}
