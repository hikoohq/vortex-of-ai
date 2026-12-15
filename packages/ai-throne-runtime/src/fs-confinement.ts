/**
 * Generic L3 filesystem confinement primitives: anchored directory verification,
 * TOCTOU-resistant confined reads, and isolated subprocess confined response writes
 * with FD-anchored rollback.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  VortexError, failedPrecondition, forbidden, invalidArgument, isVortexError, unavailable,
} from "@hikoo-core/ai-law-contracts";

export interface AnchoredIntakeTarget {
  intakeRoot: string;
  dir: string;
  fileName: string;
  filePath: string;
  dirDev: bigint;
  dirIno: bigint;
  allowOverwrite?: boolean;
  dirHandle?: FileHandle;
  verifyDirAnchor?: () => Promise<void>;
}

export interface ConfinedRollbackOutcome {
  truncated: boolean;
  verifiedZero: boolean;
  cleaned: boolean;
  retained: string[];
  reason: string;
}

export interface ConfinedWriteHooks {
  /** Test hook to inject a custom writer process factory for protocol-level verification. */
  spawnWriter?: typeof spawn;
  /** Test hook invoked immediately after spawning the confined writer child process. */
  onChildSpawned?: (child: ChildProcess) => void;
  /** Runs after temp file is written inside the pinned directory, immediately before pre-commit checks. */
  beforeCommit?: () => Promise<void> | void;
  /** Runs immediately after atomic rename inside the pinned directory, before final post-commit session verification. */
  afterCommit?: () => Promise<void> | void;
}

const READ_CHUNK_BYTES = 256 * 1024;
const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;
const O_DIRECTORY_FLAG = fsConstants.O_DIRECTORY ?? 0;

function isSinglePathSegment(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !/[\/\\\x00]/.test(name);
}

async function openAnchoredDirectory(dirPath: string): Promise<{ handle?: FileHandle; dev: bigint; ino: bigint }> {
  if (process.platform !== "win32" && O_DIRECTORY_FLAG) {
    let handle: FileHandle | undefined;
    try {
      handle = await open(dirPath, fsConstants.O_RDONLY | O_DIRECTORY_FLAG | O_NOFOLLOW_FLAG);
      const st = await handle.stat({ bigint: true });
      if (!st.isDirectory()) {
        throw forbidden("Market intake directory must be a regular directory.");
      }
      return { handle, dev: st.dev, ino: st.ino };
    } catch (error) {
      await handle?.close().catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOTDIR") {
        throw forbidden("Market intake directory must be a regular directory, not a symlink.");
      }
      throw error;
    }
  }
  const info = await lstat(dirPath, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw forbidden("Market intake directory must be a regular directory, not a symlink.");
  }
  return { dev: info.dev, ino: info.ino };
}

/**
 * Anchor `<home>/cache/market/intake` strictly under `realpath(home)` step-by-step
 * without traversing symlinks at any host-managed segment, returning a pinned
 * directory handle and its `(dev, ino)` identity.
 */
async function ensureAnchoredIntakeRoot(
  home: string | undefined,
  createMissing: boolean,
): Promise<{ root: string; dev: bigint; ino: bigint; handle?: FileHandle }> {
  if (!home) throw failedPrecondition("Market intake cache root is unavailable.");
  const realHome = await realpath(home).catch(() => {
    throw failedPrecondition("Market intake home directory is unavailable.");
  });
  let current = realHome;
  let lastOpened: { handle?: FileHandle; dev: bigint; ino: bigint } | undefined;
  try {
    for (const segment of ["cache", "market", "intake"] as const) {
      await lastOpened?.handle?.close().catch(() => {});
      lastOpened = undefined;
      current = join(current, segment);
      let opened: { handle?: FileHandle; dev: bigint; ino: bigint } | undefined;
      try {
        opened = await openAnchoredDirectory(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!createMissing) {
          throw invalidArgument("Market intake cache directory does not exist.");
        }
        await mkdir(current, { mode: 0o700 }).catch((mkErr: NodeJS.ErrnoException) => {
          if (mkErr.code !== "EEXIST") throw mkErr;
        });
        opened = await openAnchoredDirectory(current);
      }
      const realCurrent = await realpath(current);
      if (realCurrent !== current) {
        await opened.handle?.close().catch(() => {});
        throw forbidden("Market intake cache directory must not traverse symlinks.");
      }
      lastOpened = opened;
    }
    const expectedRoot = join(realHome, "cache", "market", "intake");
    const realRoot = await realpath(current);
    if (realRoot !== expectedRoot || !lastOpened) {
      throw forbidden("Market intake cache root is not anchored under home.");
    }
    const result = { root: realRoot, dev: lastOpened.dev, ino: lastOpened.ino, handle: lastOpened.handle };
    lastOpened = undefined;
    return result;
  } finally {
    await lastOpened?.handle?.close().catch(() => {});
  }
}

/**
 * Resolve a caller-provided intake file path inside the host-anchored intake root,
 * pinning an open directory handle and `(dev, ino)` identity on the destination directory.
 * Caller MUST close `target.dirHandle` in a `finally` block.
 */
export async function resolveAnchoredIntakeTarget(
  home: string | undefined,
  rawPath: unknown,
  forWrite: boolean,
): Promise<AnchoredIntakeTarget> {
  if (typeof rawPath !== "string" || !rawPath || !isAbsolute(rawPath) || /[\x00\r\n]/.test(rawPath)) {
    throw invalidArgument("Market intake file path must be an absolute path inside the market intake cache.");
  }
  const anchoredRoot = await ensureAnchoredIntakeRoot(home, forWrite);
  let dirHandle = anchoredRoot.handle;
  let dirDev = anchoredRoot.dev;
  let dirIno = anchoredRoot.ino;
  const intakeRoot = anchoredRoot.root;
  try {
    const candidate = resolve(rawPath);

    let rel = relative(intakeRoot, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      // Allow lexical home prefix match on platforms where home itself contains a system symlink (e.g. /var -> /private/var)
      const lexicalRoot = resolve(join(home!, "cache", "market", "intake"));
      const lexicalRel = relative(lexicalRoot, candidate);
      if (!lexicalRel || lexicalRel.startsWith("..") || isAbsolute(lexicalRel)) {
        throw forbidden("Market intake file path escapes the market intake cache.");
      }
      rel = lexicalRel;
    }

    const parts = rel.split(sep).filter(Boolean);
    if (parts.length < 1 || parts.length > 2 || parts.some(p => !isSinglePathSegment(p))) {
      throw forbidden("Market intake file path must stay directly within the market intake cache or one existing request directory.");
    }

    let targetDir = intakeRoot;
    const subSegment = parts.length === 2 ? parts[0] : undefined;
    if (subSegment) {
      const subDir = join(intakeRoot, subSegment);
      const subOpened = await openAnchoredDirectory(subDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          throw invalidArgument("Market intake request directory does not exist.");
        }
        throw error;
      });
      const realSub = await realpath(subDir).catch(async (error) => {
        await subOpened.handle?.close().catch(() => {});
        throw error;
      });
      if (realSub !== subDir) {
        await subOpened.handle?.close().catch(() => {});
        throw forbidden("Market intake request directory escapes the market intake cache via symlink.");
      }
      await dirHandle?.close().catch(() => {});
      dirHandle = subOpened.handle;
      dirDev = subOpened.dev;
      dirIno = subOpened.ino;
      targetDir = realSub;
    }

    const fileName = parts[parts.length - 1];
    const filePath = join(targetDir, fileName);
    const existing = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw forbidden("Market intake file must be a regular file, not a symlink or directory.");
      }
    } else if (!forWrite) {
      throw invalidArgument("Market intake request body file does not exist.");
    }

    const expectedDev = dirDev;
    const expectedIno = dirIno;
    const expectedDir = targetDir;
    const pinnedHandle = dirHandle;
    const verifyDirAnchor = async () => {
      if (pinnedHandle) {
        const pinnedSt = await pinnedHandle.stat({ bigint: true }).catch(() => undefined);
        if (!pinnedSt || !pinnedSt.isDirectory() || pinnedSt.dev !== expectedDev || pinnedSt.ino !== expectedIno) {
          throw forbidden("Market intake destination directory identity changed.");
        }
      }
      const reRoot = await ensureAnchoredIntakeRoot(home, false);
      try {
        if (subSegment) {
          const subDir = join(reRoot.root, subSegment);
          const reSub = await openAnchoredDirectory(subDir).catch(() => {
            throw forbidden("Market intake request directory is no longer anchored.");
          });
          try {
            const realSub = await realpath(subDir).catch(() => "");
            if (realSub !== subDir || realSub !== expectedDir || reSub.dev !== expectedDev || reSub.ino !== expectedIno) {
              throw forbidden("Market intake destination directory identity changed.");
            }
          } finally {
            await reSub.handle?.close().catch(() => {});
          }
        } else if (reRoot.root !== expectedDir || reRoot.dev !== expectedDev || reRoot.ino !== expectedIno) {
          throw forbidden("Market intake cache root identity changed.");
        }
      } finally {
        await reRoot.handle?.close().catch(() => {});
      }
    };

    const result: AnchoredIntakeTarget = {
      intakeRoot,
      dir: targetDir,
      fileName,
      filePath,
      dirDev,
      dirIno,
      allowOverwrite: Boolean(existing),
      dirHandle,
      verifyDirAnchor,
    };
    dirHandle = undefined;
    return result;
  } finally {
    await dirHandle?.close().catch(() => {});
  }
}

/**
 * TOCTOU-free bounded read from an opened regular-file handle (O_RDONLY | O_NOFOLLOW | O_NONBLOCK),
 * verifying the parent intake directory anchor remains unchanged across open.
 */
export async function readConfinedBodyFile(
  home: string | undefined,
  rawPath: unknown,
  maxBytes: number,
): Promise<Buffer> {
  const target = await resolveAnchoredIntakeTarget(home, rawPath, false);
  let fh: FileHandle | undefined;
  try {
    await target.verifyDirAnchor?.();
    fh = await open(target.filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
    await target.verifyDirAnchor?.();
    const st = await fh.stat();
    if (!st.isFile()) {
      throw forbidden("Market intake body file must be a regular file.");
    }
    if (st.size > maxBytes) {
      throw invalidArgument("Market intake request body file exceeds maximum size.");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (true) {
      const { bytesRead } = await fh.read(scratch, 0, scratch.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw invalidArgument("Market intake request body file exceeds maximum size.");
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ELOOP") {
      throw forbidden("Market intake file must be a regular file, not a symlink.");
    }
    if (err.code === "ENOENT") {
      throw invalidArgument("Market intake request body file does not exist.");
    }
    throw error;
  } finally {
    await fh?.close().catch(() => {});
    await target.dirHandle?.close().catch(() => {});
  }
}

/**
 * Short-lived child helper that pins `cwd` (kernel AT_FDCWD vnode) to the verified
 * `(expectedDev, expectedIno)` directory before creating any file, so every single-segment
 * relative create, write, rename, and cleanup syscall stays strictly inside the pinned
 * directory even if any ancestor or directory path is moved or symlink-swapped mid-flight.
 */
const CONFINED_RESPONSE_WRITER_SCRIPT = `
const { createHash } = require("node:crypto");
const { constants: C } = require("node:fs");
const { link, lstat, open, rename, unlink } = require("node:fs/promises");

const O_NOFOLLOW = C.O_NOFOLLOW || 0;
const O_DIRECTORY = C.O_DIRECTORY || 0;

function singleSegment(name) {
  return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." && !/[\\/\\\\\\x00]/.test(name);
}

function createStdinReader(stream) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let streamErr = null;
  let waiter = null;
  const wake = () => {
    if (waiter) { const fn = waiter; waiter = null; fn(); }
  };
  stream.on("data", (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    wake();
  });
  stream.on("end", () => { ended = true; wake(); });
  stream.on("error", (err) => { streamErr = err; ended = true; wake(); });

  async function waitMore() {
    if (streamErr) throw streamErr;
    if (ended) return false;
    await new Promise((resolve) => { waiter = resolve; });
    if (streamErr) throw streamErr;
    return buf.length > 0;
  }

  return {
    async copyExact(targetFh, expectedBytes, maxBytes) {
      let written = 0;
      const hash = createHash("sha256");
      while (written < expectedBytes) {
        if (buf.length === 0) {
          const ok = await waitMore();
          if (!ok && buf.length === 0) {
            const err = new Error("ABORTED_STREAM");
            err.hikooCode = "ABORTED";
            throw err;
          }
        }
        const take = Math.min(buf.length, expectedBytes - written);
        const slice = take === buf.length ? buf : buf.subarray(0, take);
        buf = take === buf.length ? Buffer.alloc(0) : buf.subarray(take);
        hash.update(slice);
        let offset = 0;
        while (offset < slice.length) {
          const { bytesWritten } = await targetFh.write(slice, offset, slice.length - offset, null);
          if (bytesWritten <= 0) {
            const err = new Error("Short write while storing Market of AI response.");
            err.hikooCode = "UNAVAILABLE";
            throw err;
          }
          offset += bytesWritten;
          written += bytesWritten;
          if (written > maxBytes) {
            const err = new Error("Market of AI response exceeded size limit.");
            err.hikooCode = "UNAVAILABLE";
            throw err;
          }
        }
      }
      return { written, sha256: hash.digest("hex") };
    },
    async readLine() {
      while (true) {
        const nl = buf.indexOf(0x0a);
        if (nl >= 0) {
          const line = buf.subarray(0, nl).toString("utf8").trim();
          buf = buf.subarray(nl + 1);
          return line;
        }
        if (ended) {
          if (buf.length === 0) return null;
          const rest = buf.toString("utf8").trim();
          buf = Buffer.alloc(0);
          return rest;
        }
        await waitMore();
      }
    },
  };
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sameIdentity(st, dev, ino) {
  return Boolean(st && st.isFile() && !st.isSymbolicLink() && st.dev === dev && st.ino === ino);
}

async function verifyPinnedDir(dirFh, expectedDev, expectedIno) {
  if (dirFh) {
    const st = await dirFh.stat({ bigint: true });
    if (!st.isDirectory() || st.dev !== expectedDev || st.ino !== expectedIno) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (Number(st.uid) !== process.getuid() || (Number(st.mode) & 0o022) !== 0) return false;
    }
  }
  const dot = await lstat(".", { bigint: true }).catch(() => null);
  return Boolean(dot && dot.isDirectory() && dot.dev === expectedDev && dot.ino === expectedIno);
}

/**
 * A+A2 FD-only rollback: NEVER calls name-based unlink/rmdir on rollback or abort paths.
 * Truncates ONLY via the already-opened writable regular-file descriptor \`fh\`, verifies
 * (regular file, ownDev, ownIno) before and after truncate, and confirms size === 0n via
 * the same open descriptor. Never swallows errors; returns an explicit rollback receipt.
 */
async function revokeOwnByFd(retainedNames, fh, ownDev, ownIno) {
  const retained = retainedNames.filter(Boolean);
  if (!fh || ownDev === null || ownIno === null) {
    return {
      truncated: false,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "NO_OPEN_WRITABLE_FD",
    };
  }
  let before;
  try {
    before = await fh.stat({ bigint: true });
  } catch (err) {
    return {
      truncated: false,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "FD_STAT_BEFORE_TRUNCATE_FAILED:" + (err && err.code ? err.code : "ERR"),
    };
  }
  if (!before.isFile() || before.dev !== ownDev || before.ino !== ownIno) {
    return {
      truncated: false,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "FD_IDENTITY_MISMATCH_BEFORE_TRUNCATE",
    };
  }
  try {
    await fh.truncate(0);
  } catch (err) {
    return {
      truncated: false,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "FD_TRUNCATE_FAILED:" + (err && err.code ? err.code : "ERR"),
    };
  }
  let after;
  try {
    after = await fh.stat({ bigint: true });
  } catch (err) {
    return {
      truncated: true,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "FD_STAT_AFTER_TRUNCATE_FAILED:" + (err && err.code ? err.code : "ERR"),
    };
  }
  if (!after.isFile() || after.dev !== ownDev || after.ino !== ownIno) {
    return {
      truncated: true,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "FD_IDENTITY_MISMATCH_AFTER_TRUNCATE",
    };
  }
  if (after.size !== 0n) {
    return {
      truncated: true,
      verifiedZero: false,
      cleaned: false,
      retained,
      reason: "FD_NONZERO_AFTER_TRUNCATE:" + after.size.toString(),
    };
  }
  return {
    truncated: true,
    verifiedZero: true,
    cleaned: false,
    retained,
    reason: retained.length > 0 ? "PENDING_NAME_RETAINED_ZERO_BYTES" : "NO_RETAINED_ENTRIES",
  };
}

(async () => {
  const spec = JSON.parse(process.env.HIKOO_CONFINED_SPEC || "{}");
  const expectedDev = BigInt(spec.expectedDev);
  const expectedIno = BigInt(spec.expectedIno);
  const fileName = spec.fileName;
  const tmpName = spec.tmpName;
  const dataBytes = Number(spec.dataBytes);
  const maxBytes = Number(spec.maxBytes);
  const allowOverwrite = Boolean(spec.allowOverwrite);
  const noFileCreated = {
    truncated: true,
    verifiedZero: true,
    cleaned: true,
    retained: [],
    reason: "NO_FILE_CREATED",
  };
  if (!singleSegment(fileName) || !singleSegment(tmpName) || !Number.isInteger(dataBytes) || dataBytes < 0 || dataBytes > maxBytes) {
    send({ phase: "error", code: "INVALID_ARGUMENT", message: "Invalid confined response parameters.", rollback: noFileCreated });
    process.exit(1);
  }

  let dirFh = null;
  let fh = null;
  let fileOpened = false;
  let ownDev = null;
  let ownIno = null;
  let committed = false;
  let linkedDest = false;
  const reader = createStdinReader(process.stdin);
  try {
    if (process.platform !== "win32" && O_DIRECTORY) {
      dirFh = await open(".", C.O_RDONLY | O_DIRECTORY);
    }
    if (!(await verifyPinnedDir(dirFh, expectedDev, expectedIno))) {
      send({ phase: "error", code: "FORBIDDEN", message: "Market intake destination directory identity changed.", rollback: noFileCreated });
      process.exit(1);
    }

    fh = await open(tmpName, C.O_WRONLY | C.O_CREAT | C.O_EXCL | O_NOFOLLOW, 0o600);
    fileOpened = true;
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) {
      send({
        phase: "error",
        code: "FORBIDDEN",
        message: "Market intake temporary response file is not a regular file.",
        rollback: {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [tmpName],
          reason: "OPENED_TEMP_NOT_REGULAR_FILE",
        },
      });
      process.exit(1);
    }
    ownDev = st.dev;
    ownIno = st.ino;

    const { written, sha256 } = await reader.copyExact(fh, dataBytes, maxBytes);
    const stagedFh = await fh.stat({ bigint: true });
    const stagedName = await lstat(tmpName, { bigint: true }).catch(() => null);
    if (!sameIdentity(stagedName, ownDev, ownIno) || stagedFh.dev !== ownDev || stagedFh.ino !== ownIno ||
        stagedFh.size !== BigInt(written) || stagedFh.nlink !== 1n) {
      const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
      send({ phase: "error", code: "FORBIDDEN", message: "Staged response file identity could not be confirmed.", rollback });
      process.exit(1);
    }

    // Keep fh OPEN across commit and post-commit verification so the kernel proves the exact inode.
    send({ phase: "staged", written, dev: ownDev.toString(), ino: ownIno.toString(), sha256 });
    const decision = await reader.readLine();
    if (decision !== "commit") {
      const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
      send({ phase: rollback.verifiedZero ? "aborted" : "abort_failed", rollback });
      process.exit(rollback.verifiedZero ? 0 : 1);
    }

    if (!(await verifyPinnedDir(dirFh, expectedDev, expectedIno))) {
      const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
      send({ phase: "error", code: "FORBIDDEN", message: "Market intake destination directory identity changed.", rollback });
      process.exit(1);
    }
    const preFh = await fh.stat({ bigint: true });
    const preTmp = await lstat(tmpName, { bigint: true }).catch(() => null);
    if (!sameIdentity(preTmp, ownDev, ownIno) || preFh.dev !== ownDev || preFh.ino !== ownIno ||
        preFh.size !== BigInt(written) || preFh.nlink !== 1n) {
      const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
      send({ phase: "error", code: "FORBIDDEN", message: "Staged response file changed before commit.", rollback });
      process.exit(1);
    }

    const destInfo = await lstat(fileName, { bigint: true }).catch((err) => err.code === "ENOENT" ? null : Promise.reject(err));
    if (destInfo && (destInfo.isSymbolicLink() || !destInfo.isFile())) {
      const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
      send({ phase: "error", code: "FORBIDDEN", message: "Market intake response destination must be a regular file, not a symlink or directory.", rollback });
      process.exit(1);
    }
    if (destInfo && !allowOverwrite) {
      const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
      send({ phase: "error", code: "FORBIDDEN", message: "Unexpected file appeared at response destination before commit.", rollback });
      process.exit(1);
    }

    if (!destInfo && process.platform !== "win32") {
      // Zero-overwrite link: atomically fails with EEXIST if any entry appeared at fileName,
      // and kernel bumping fh.stat().nlink to 2 proves fileName points to this exact open inode.
      try {
        await link(tmpName, fileName);
        linkedDest = true;
      } catch (err) {
        const rollback = await revokeOwnByFd([tmpName], fh, ownDev, ownIno);
        const code = err && err.code === "EEXIST" ? "FORBIDDEN" : "UNAVAILABLE";
        send({ phase: "error", code, message: err && err.code === "EEXIST" ? "Unexpected file appeared at response destination before commit." : err.message, rollback });
        process.exit(1);
      }
      const linkedFh = await fh.stat({ bigint: true });
      const linkedName = await lstat(fileName, { bigint: true }).catch(() => null);
      if (!sameIdentity(linkedName, ownDev, ownIno) || linkedFh.dev !== ownDev || linkedFh.ino !== ownIno ||
          linkedFh.nlink !== 2n || linkedFh.size !== BigInt(written)) {
        const rollback = await revokeOwnByFd([fileName, tmpName], fh, ownDev, ownIno);
        send({ phase: "error", code: "FORBIDDEN", message: "Committed response file identity could not be verified.", rollback });
        process.exit(1);
      }
      await unlink(tmpName);
    } else {
      await rename(tmpName, fileName);
      linkedDest = true;
    }

    const postFh = await fh.stat({ bigint: true });
    const postName = await lstat(fileName, { bigint: true }).catch(() => null);
    if (!sameIdentity(postName, ownDev, ownIno) || postFh.dev !== ownDev || postFh.ino !== ownIno ||
        postFh.nlink !== 1n || postFh.size !== BigInt(written)) {
      const rollback = await revokeOwnByFd([fileName], fh, ownDev, ownIno);
      send({ phase: "error", code: "FORBIDDEN", message: "Committed response file no longer matches written file.", rollback });
      process.exit(1);
    }
    committed = true;
    send({ phase: "committed", written, dev: postFh.dev.toString(), ino: postFh.ino.toString(), sha256 });

    const finalCmd = await reader.readLine();
    if (finalCmd !== "ok") {
      const rollback = await revokeOwnByFd([fileName], fh, ownDev, ownIno);
      send({ phase: rollback.verifiedZero ? "rolled_back" : "rollback_failed", rollback });
      process.exit(rollback.verifiedZero ? 0 : 1);
    }
    send({ phase: "delivered" });
    process.exit(0);
  } catch (err) {
    let rollback;
    if (ownDev !== null && ownIno !== null) {
      rollback = await revokeOwnByFd(committed ? [fileName] : linkedDest ? [fileName, tmpName] : [tmpName], fh, ownDev, ownIno);
    } else if (fileOpened) {
      rollback = {
        truncated: false,
        verifiedZero: false,
        cleaned: false,
        retained: [tmpName],
        reason: "FD_INITIAL_STAT_FAILED:" + (err && err.code ? err.code : "ERR"),
      };
    } else {
      rollback = noFileCreated;
    }
    if (err && err.hikooCode === "ABORTED") {
      send({ phase: rollback.verifiedZero ? "aborted" : "abort_failed", rollback });
      process.exit(rollback.verifiedZero ? 0 : 1);
    }
    send({ phase: "error", code: (err && err.hikooCode) || "UNAVAILABLE", message: err && err.message ? err.message : "Confined response write failed.", rollback });
    process.exit(1);
  } finally {
    if (fh) await fh.close().catch(() => {});
    if (dirFh) await dirFh.close().catch(() => {});
  }
})();
`;

function tryParseRollbackOutcome(raw: unknown): ConfinedRollbackOutcome | null {
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (
      typeof rec.truncated === "boolean" &&
      typeof rec.verifiedZero === "boolean" &&
      typeof rec.cleaned === "boolean" &&
      Array.isArray(rec.retained) &&
      typeof rec.reason === "string"
    ) {
      return {
        truncated: rec.truncated,
        verifiedZero: rec.verifiedZero,
        cleaned: rec.cleaned,
        retained: rec.retained.map(String),
        reason: rec.reason,
      };
    }
  }
  return null;
}

function parseRollbackOutcome(
  raw: unknown,
  fallbackRetained: string[],
  missingReason: string,
): ConfinedRollbackOutcome {
  return tryParseRollbackOutcome(raw) ?? {
    truncated: false,
    verifiedZero: false,
    cleaned: false,
    retained: fallbackRetained,
    reason: missingReason,
  };
}

function attachRollbackOutcome(error: unknown, rollback: ConfinedRollbackOutcome): Error {
  const confirmed = rollback.truncated && rollback.verifiedZero;
  if (isVortexError(error)) {
    const message = confirmed
      ? error.message
      : `${error.message} (rollback zero-byte verification was not confirmed: ${rollback.reason})`;
    return new VortexError(error.code, message, {
      ...(error.details ?? {}),
      rollback,
    });
  }
  const baseMessage = error instanceof Error ? error.message : String(error ?? "Confined response write failed.");
  const message = confirmed
    ? baseMessage
    : `${baseMessage} (rollback zero-byte verification was not confirmed: ${rollback.reason})`;
  const rawCode = (error as { code?: unknown } | null)?.code;
  if (rawCode === "FAILED_PRECONDITION") return failedPrecondition(message, { rollback });
  if (rawCode === "FORBIDDEN") return forbidden(message, { rollback });
  if (rawCode === "INVALID_ARGUMENT") return invalidArgument(message, { rollback });
  return unavailable(message, { rollback });
}

function mapWriterError(
  code: string | undefined,
  message: string,
  rawRollback: unknown,
  fallbackRetained: string[],
): Error {
  const rollback = rawRollback !== undefined
    ? parseRollbackOutcome(rawRollback, fallbackRetained, "MALFORMED_ERROR_ROLLBACK_RECEIPT")
    : {
        truncated: false,
        verifiedZero: false,
        cleaned: false,
        retained: fallbackRetained,
        reason: "MISSING_ERROR_ROLLBACK_RECEIPT",
      };
  const base = code === "FORBIDDEN"
    ? forbidden(message)
    : code === "INVALID_ARGUMENT"
      ? invalidArgument(message)
      : unavailable(message);
  return attachRollbackOutcome(base, rollback);
}

/**
 * Zero-TOCTOU bounded write confined to the verified `(dirDev, dirIno)` directory across
 * temp creation, streaming write, atomic rename commit, and error/session-switch cleanup.
 */
export async function writeConfinedResponseFile(
  target: AnchoredIntakeTarget,
  data: Buffer,
  maxBytes: number,
  assertSessionStillValid: () => void,
  hooks: ConfinedWriteHooks = {},
): Promise<{ written: number; dev: bigint; ino: bigint; sha256: string }> {
  if (data.length > maxBytes) {
    throw unavailable("Market of AI response exceeded size limit.");
  }
  if (!isSinglePathSegment(target.fileName)) {
    throw forbidden("Market intake response file name must be a single path segment.");
  }
  if (target.verifyDirAnchor) {
    await target.verifyDirAnchor();
  } else {
    const check = await openAnchoredDirectory(target.dir).catch(() => {
      throw forbidden("Market intake destination directory is no longer valid.");
    });
    await check.handle?.close().catch(() => {});
    if (check.dev !== target.dirDev || check.ino !== target.dirIno) {
      throw forbidden("Market intake destination directory identity changed.");
    }
  }
  assertSessionStillValid();

  const tmpName = `.market-resp-${randomUUID()}.tmp`;
  const spawnFn = hooks.spawnWriter ?? spawn;
  const child = spawnFn(process.execPath, ["-e", CONFINED_RESPONSE_WRITER_SCRIPT], {
    cwd: target.dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      HIKOO_CONFINED_SPEC: JSON.stringify({
        expectedDev: target.dirDev.toString(),
        expectedIno: target.dirIno.toString(),
        fileName: target.fileName,
        tmpName,
        dataBytes: data.length,
        maxBytes,
        allowOverwrite: Boolean(target.allowOverwrite),
      }),
    },
  });
  hooks.onChildSpawned?.(child);

  let stdoutBuf = "";
  const lines: string[] = [];
  let lineWaiter: (() => void) | undefined;
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnErr: Error | undefined;
  let stdinErr: Error | null = null;
  let stderrText = "";

  const wake = () => {
    if (lineWaiter) {
      const fn = lineWaiter;
      lineWaiter = undefined;
      fn();
    }
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    while (true) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl < 0) break;
      lines.push(stdoutBuf.slice(0, nl).trim());
      stdoutBuf = stdoutBuf.slice(nl + 1);
    }
    wake();
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderrText.length < 4096) stderrText += chunk;
  });
  child.on("error", (err) => {
    spawnErr = err;
    exited = true;
    wake();
  });
  child.on("close", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
    exited = true;
    wake();
  });
  child.stdin?.on("error", (err) => {
    stdinErr = err;
  });

  const nextMessage = async (): Promise<Record<string, unknown> | null> => {
    while (lines.length === 0) {
      if (spawnErr) {
        const err = spawnErr as NodeJS.ErrnoException;
        if (err.code === "ENOENT" || err.code === "ENOTDIR") {
          throw forbidden("Market intake destination directory is no longer valid.");
        }
        throw unavailable(`Failed to start confined response writer: ${err.message}`);
      }
      if (exited) return null;
      await new Promise<void>((resolveWait) => { lineWaiter = resolveWait; });
    }
    const raw = lines.shift()!;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : { phase: "malformed_json" };
    } catch {
      return { phase: "malformed_json" };
    }
  };

  const endStdin = () => {
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch (err) {
      stdinErr ??= err instanceof Error ? err : new Error(String(err));
    }
  };

  const errCodeTag = (err: Error | null): string => {
    if (!err) return "PIPE";
    const code = (err as NodeJS.ErrnoException).code;
    return typeof code === "string" && code ? code : err.message || "PIPE";
  };

  const writeStdin = async (chunk: Buffer | string): Promise<Error | null> => {
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return stdinErr ?? Object.assign(new Error("Writer stdin is closed"), { code: "EPIPE" });
    }
    return await new Promise<Error | null>((resolveWrite) => {
      let settled = false;
      let writeErr: Error | null = stdinErr;
      const done = (err: Error | null) => {
        if (settled) return;
        settled = true;
        stdin.off("error", onErr);
        stdin.off("drain", onDrain);
        stdin.off("close", onClose);
        child.off("close", onClose);
        resolveWrite(err);
      };
      const onErr = (err: Error) => {
        stdinErr = err;
        writeErr = err;
        done(err);
      };
      const onDrain = () => done(writeErr ?? stdinErr);
      const onClose = () => done(writeErr ?? stdinErr);
      stdin.once("error", onErr);
      stdin.once("close", onClose);
      child.once("close", onClose);
      try {
        const ok = stdin.write(chunk, (err) => {
          if (err) {
            stdinErr = err;
            writeErr = err;
            done(err);
          }
        });
        if (ok) {
          done(writeErr ?? stdinErr);
        } else {
          stdin.once("drain", onDrain);
        }
      } catch (err) {
        const caught = err instanceof Error ? err : new Error(String(err));
        stdinErr = caught;
        done(caught);
      }
    });
  };

  const waitExit = async () => {
    if (!exited) {
      await once(child, "close").catch(() => {});
    }
  };

  const resolveTerminalReceipt = (
    reply: Record<string, unknown> | null,
    expectedPhases: readonly string[],
    fallbackRetained: string[],
    malformedReason: string,
    unexpectedPrefix: string,
    missingReason: string,
  ): ConfinedRollbackOutcome => {
    if (!reply) {
      return {
        truncated: false,
        verifiedZero: false,
        cleaned: false,
        retained: fallbackRetained,
        reason: missingReason,
      };
    }
    const phase = String(reply.phase ?? "");
    const supplied = tryParseRollbackOutcome(reply.rollback);
    if (supplied && (expectedPhases.includes(phase) || phase === "error" || phase === "aborted" || phase === "abort_failed" || phase === "rolled_back" || phase === "rollback_failed")) {
      return supplied;
    }
    if (expectedPhases.includes(phase)) {
      return parseRollbackOutcome(reply.rollback, fallbackRetained, malformedReason);
    }
    return {
      truncated: false,
      verifiedZero: false,
      cleaned: false,
      retained: fallbackRetained,
      reason: `${unexpectedPrefix}:${phase || "UNKNOWN"}`,
    };
  };

  let sentFinalOk = false;
  try {
    // Stream payload in bounded chunks, aborting immediately if session changes mid-write.
    try {
      for (let offset = 0; offset < data.length; offset += READ_CHUNK_BYTES) {
        assertSessionStillValid();
        if (exited) break;
        const end = Math.min(offset + READ_CHUNK_BYTES, data.length);
        const streamErr = await writeStdin(data.subarray(offset, end));
        if (streamErr) break;
      }
      assertSessionStillValid();
    } catch (error) {
      let rollback: ConfinedRollbackOutcome;
      try {
        endStdin();
        let reply = await nextMessage().catch(() => null);
        if (reply && reply.phase === "staged") {
          reply = await nextMessage().catch(() => null);
        }
        await waitExit();
        rollback = resolveTerminalReceipt(
          reply,
          ["aborted", "abort_failed", "error"],
          [tmpName],
          "MALFORMED_STREAM_ABORT_RECEIPT",
          "UNEXPECTED_STREAM_ABORT_PHASE",
          stdinErr ? `STREAM_ABORT_PIPE_ERROR_WITHOUT_RECEIPT:${errCodeTag(stdinErr)}` : "MISSING_STREAM_ABORT_RECEIPT",
        );
      } catch (commErr) {
        await waitExit().catch(() => {});
        rollback = {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [tmpName],
          reason: `STREAM_ABORT_HANDSHAKE_FAILED:${commErr instanceof Error ? commErr.message : String(commErr)}`,
        };
      }
      throw attachRollbackOutcome(error, rollback);
    }

    const staged = await nextMessage();
    if (!staged) {
      await waitExit();
      throw attachRollbackOutcome(
        unavailable(stderrText.trim() || "Confined response writer exited unexpectedly."),
        {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [tmpName],
          reason: "MISSING_STAGE_RECEIPT",
        },
      );
    }
    if (staged.phase === "error") {
      await waitExit();
      throw mapWriterError(
        String(staged.code ?? ""),
        String(staged.message ?? "Confined response write failed."),
        staged.rollback,
        [tmpName],
      );
    }
    if (staged.phase !== "staged") {
      await waitExit();
      const rollback = resolveTerminalReceipt(
        staged,
        ["aborted", "abort_failed", "rolled_back", "rollback_failed", "error"],
        [tmpName],
        "MALFORMED_STAGE_RECEIPT",
        "UNEXPECTED_STAGE_PHASE",
        "MISSING_STAGE_RECEIPT",
      );
      throw attachRollbackOutcome(unavailable("Unexpected confined response writer state."), rollback);
    }

    // Re-verify directory anchor and session immediately before committing the file.
    try {
      await hooks.beforeCommit?.();
      if (target.verifyDirAnchor) {
        await target.verifyDirAnchor();
      } else {
        const recheck = await openAnchoredDirectory(target.dir).catch(() => {
          throw forbidden("Market intake destination directory is no longer valid.");
        });
        await recheck.handle?.close().catch(() => {});
        if (recheck.dev !== target.dirDev || recheck.ino !== target.dirIno) {
          throw forbidden("Market intake destination directory identity changed.");
        }
      }
      assertSessionStillValid();
    } catch (error) {
      let rollback: ConfinedRollbackOutcome;
      try {
        const abortWriteErr = await writeStdin("abort\n");
        endStdin();
        const reply = await nextMessage().catch(() => null);
        await waitExit();
        const pipeErr = abortWriteErr ?? stdinErr;
        rollback = resolveTerminalReceipt(
          reply,
          ["aborted", "abort_failed", "error"],
          [tmpName],
          "MALFORMED_ABORT_RECEIPT",
          "UNEXPECTED_ABORT_PHASE",
          pipeErr ? `ABORT_PIPE_ERROR_WITHOUT_RECEIPT:${errCodeTag(pipeErr)}` : "MISSING_ABORT_RECEIPT",
        );
      } catch (commErr) {
        await waitExit().catch(() => {});
        rollback = {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [tmpName],
          reason: `ABORT_HANDSHAKE_FAILED:${commErr instanceof Error ? commErr.message : String(commErr)}`,
        };
      }
      throw attachRollbackOutcome(error, rollback);
    }

    const commitWriteErr = await writeStdin("commit\n");
    const committed = await nextMessage().catch(() => null);
    if (!committed) {
      await waitExit();
      const pipeErr = commitWriteErr ?? stdinErr;
      throw attachRollbackOutcome(
        unavailable(stderrText.trim() || "Confined response writer exited before commit confirmation."),
        {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [target.fileName, tmpName],
          reason: pipeErr ? `COMMIT_PIPE_ERROR_WITHOUT_RECEIPT:${errCodeTag(pipeErr)}` : "MISSING_COMMIT_RECEIPT",
        },
      );
    }
    if (committed.phase === "error") {
      await waitExit();
      throw mapWriterError(
        String(committed.code ?? ""),
        String(committed.message ?? "Confined response commit failed."),
        committed.rollback,
        [target.fileName, tmpName],
      );
    }
    if (committed.phase !== "committed") {
      await waitExit();
      const rollback = resolveTerminalReceipt(
        committed,
        ["aborted", "abort_failed", "rolled_back", "rollback_failed", "error"],
        [target.fileName, tmpName],
        "MALFORMED_COMMIT_RECEIPT",
        "UNEXPECTED_COMMIT_PHASE",
        "MISSING_COMMIT_RECEIPT",
      );
      throw attachRollbackOutcome(unavailable("Unexpected confined response writer commit state."), rollback);
    }

    // Re-check directory anchor and session immediately after commit while the pinned child still holds fh open.
    // If session or directory identity changed, instruct the child to revoke private bytes via open-FD truncate ONLY.
    try {
      await hooks.afterCommit?.();
      assertSessionStillValid();
      if (target.verifyDirAnchor) {
        await target.verifyDirAnchor();
      } else {
        const postCheck = await openAnchoredDirectory(target.dir).catch(() => {
          throw forbidden("Market intake destination directory is no longer valid.");
        });
        await postCheck.handle?.close().catch(() => {});
        if (postCheck.dev !== target.dirDev || postCheck.ino !== target.dirIno) {
          throw forbidden("Market intake destination directory identity changed.");
        }
      }
    } catch (error) {
      let rollback: ConfinedRollbackOutcome;
      try {
        const rollbackWriteErr = await writeStdin("rollback\n");
        endStdin();
        const reply = await nextMessage().catch(() => null);
        await waitExit();
        const pipeErr = rollbackWriteErr ?? stdinErr;
        rollback = resolveTerminalReceipt(
          reply,
          ["rolled_back", "rollback_failed", "error"],
          [target.fileName],
          "MALFORMED_ROLLBACK_RECEIPT",
          "UNEXPECTED_ROLLBACK_PHASE",
          pipeErr ? `ROLLBACK_PIPE_ERROR_WITHOUT_RECEIPT:${errCodeTag(pipeErr)}` : "MISSING_ROLLBACK_RECEIPT",
        );
      } catch (commErr) {
        await waitExit().catch(() => {});
        rollback = {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [target.fileName],
          reason: `ROLLBACK_HANDSHAKE_FAILED:${commErr instanceof Error ? commErr.message : String(commErr)}`,
        };
      }
      throw attachRollbackOutcome(error, rollback);
    }

    sentFinalOk = true;
    const okWriteErr = await writeStdin("ok\n");
    endStdin();
    const finalReply = await nextMessage().catch(() => null);
    await waitExit();
    const finalPipeErr = okWriteErr ?? stdinErr;
    if (finalReply?.phase !== "delivered" || exitCode !== 0 || exitSignal !== null || finalPipeErr) {
      let rollback: ConfinedRollbackOutcome;
      if (finalReply?.phase === "delivered") {
        rollback = {
          truncated: false,
          verifiedZero: false,
          cleaned: false,
          retained: [target.fileName],
          reason: exitCode !== 0 || exitSignal !== null
            ? `WRITER_EXITED_UNCONFIRMED:${exitSignal ?? exitCode}`
            : `DELIVERY_PIPE_ERROR:${errCodeTag(finalPipeErr)}`,
        };
      } else {
        rollback = resolveTerminalReceipt(
          finalReply,
          ["rolled_back", "rollback_failed", "aborted", "abort_failed", "error"],
          [target.fileName],
          "MALFORMED_FINAL_RECEIPT",
          "UNEXPECTED_FINAL_PHASE",
          finalPipeErr
            ? `DELIVERY_PIPE_ERROR_WITHOUT_RECEIPT:${errCodeTag(finalPipeErr)}`
            : exitCode !== 0 || exitSignal !== null
              ? `WRITER_EXITED_UNCONFIRMED:${exitSignal ?? exitCode}`
              : "MISSING_DELIVERY_CONFIRMATION",
        );
      }
      const errMessage = finalReply && typeof finalReply.message === "string" && finalReply.message
        ? finalReply.message
        : "Confined response delivery was not confirmed by writer.";
      throw attachRollbackOutcome(unavailable(errMessage), rollback);
    }
    return {
      written: Number(committed.written),
      dev: BigInt(String(committed.dev)),
      ino: BigInt(String(committed.ino)),
      sha256: String(committed.sha256 ?? ""),
    };
  } finally {
    if (!sentFinalOk) {
      endStdin();
      await waitExit();
    }
  }
}
