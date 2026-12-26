import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, statSync } from "node:fs";
import { access, lstat, mkdir, readlink, realpath, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, posix, relative, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { failedPrecondition, invalidArgument, type ResolvedSandboxPolicy, type SandboxPolicy } from "@hikoo-core/ai-law-contracts";
import { checkId } from "./model.js";
import { workspacePaths, type WorkspaceRepo } from "./workspace.js";

export const seatbeltExecutable = "/usr/bin/sandbox-exec";
export const workspaceTmpLinkBase = "/tmp/sk";
const execute = promisify(execFile);

export function resolveSandboxPolicy(raw?: SandboxPolicy,
  defaults: Pick<ResolvedSandboxPolicy, "fileScope" | "localPortMode"> = { fileScope: "workspace", localPortMode: "restricted" },
): ResolvedSandboxPolicy {
  const fileScope = raw?.fileScope ?? (raw?.enabled === false ? "full-machine"
    : raw?.extraWritePaths?.length ? "workspace-plus" : defaults.fileScope);
  return {
    fileScope,
    extraWritePaths: fileScope === "workspace-plus" ? raw?.extraWritePaths ?? [] : [],
    localPortMode: raw?.localPortMode ?? defaults.localPortMode,
    allowedLocalPorts: raw?.allowedLocalPorts ?? [],
    egressMode: raw?.egressMode ?? undefined,
    allowedDomains: raw?.allowedDomains ?? [],
  };
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
}

function within(root: string, path: string, platform: NodeJS.Platform) {
  const paths = platform === "win32" ? win32 : posix;
  if (platform === "darwin" || platform === "win32") {
    root = paths.resolve(root).normalize("NFC").toLowerCase();
    path = paths.resolve(path).normalize("NFC").toLowerCase();
  }
  const rel = paths.relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + paths.sep) && !paths.isAbsolute(rel);
}

export function isWorkspaceVolumeRoot(path: string) {
  return isVolumeRoot(path, process.platform);
}

function isVolumeRoot(path: string, platform: NodeJS.Platform) {
  const lower = path.toLowerCase();
  const paths = platform === "win32" ? win32 : posix;
  if (path === paths.parse(path).root || (platform === "darwin" && (lower === "/volumes" || dirname(lower) === "/volumes"))) return true;
  if (platform !== "linux") return false;
  try {
    return statSync(path).dev !== statSync(dirname(path)).dev;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export async function existingSandboxDirectory(path: string) {
  const actual = await realpath(path).catch(missing);
  if (actual && (await stat(actual).catch(missing))?.isDirectory()) return actual;
}

interface SandboxPathEnvironment {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export function workspaceSandboxProtectedPaths(hikooHome: string, {
  platform = process.platform, env = process.env, homeDir = homedir(),
}: SandboxPathEnvironment = {}) {
  const paths = platform === "win32" ? win32 : posix;
  const protectedPaths = [hikooHome, ...[".hikoo", ".ssh", ".aws"].map(name => paths.join(homeDir, name))];
  if (env.HIKOO_PRIVATE_HOME) protectedPaths.push(env.HIKOO_PRIVATE_HOME);
  if (platform === "win32") protectedPaths.push(win32.join(env.LOCALAPPDATA || homeDir, "Hikoo"));
  else if (platform === "darwin") protectedPaths.push(join(homeDir, "Library", "Application Support", "Hikoo"));
  else if (platform === "linux") protectedPaths.push(join(env.XDG_STATE_HOME || join(homeDir, ".local", "state"), "hikoo"));
  return protectedPaths;
}

export async function canonicalSandboxPath(path: string): Promise<string> {
  const actual = await realpath(path).catch(missing);
  if (actual) return actual;
  const ancestor = dirname(path);
  return ancestor === path ? path : join(await canonicalSandboxPath(ancestor), relative(ancestor, path));
}

export async function resolveWorkspaceExtraWritePaths(paths: string[], hikooHome: string, {
  platform = process.platform, canonicalize = canonicalSandboxPath, existingDirectory = existingSandboxDirectory,
  allowMissing = false, ...environment
}: SandboxPathEnvironment & {
  canonicalize?: typeof canonicalSandboxPath;
  existingDirectory?: typeof existingSandboxDirectory;
  allowMissing?: boolean;
} = {}): Promise<string[]> {
  if (paths.length === 0) return [];
  const protectedPaths = await Promise.all([...workspaceSandboxProtectedPaths(hikooHome, { ...environment, platform }),
    ...(platform === "win32" ? [] : [workspaceTmpLinkBase])].map(canonicalize));
  const resolved = await Promise.all(paths.map(async path => {
    const actual = await existingDirectory(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOTDIR") throw error;
    });
    if (!actual) {
      const absent = allowMissing && await lstat(path).then(() => false, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return true;
        if (error.code !== "ENOTDIR") throw error;
        return false;
      });
      if (!absent) throw invalidArgument("Sandbox write path must be an existing directory.", { code: "SANDBOX_WRITE_PATH_MISSING", path });
    }
    const candidate = actual ?? await canonicalize(path);
    if (isVolumeRoot(candidate, platform) ||
        protectedPaths.some(protectedPath => within(protectedPath, candidate, platform) || within(candidate, protectedPath, platform))) {
      throw invalidArgument("Sandbox write path overlaps a protected location.", { code: "SANDBOX_WRITE_PATH_PROTECTED", path });
    }
    return actual;
  }));
  return [...new Set(resolved.filter(path => path !== undefined))];
}

export async function workspaceSandboxWriteRoots(root: string, repos: WorkspaceRepo[]) {
  const directories = await Promise.all(repos.map(repo => existingSandboxDirectory(repo.path)));
  const roots = [...new Set([root, ...directories.filter(path => path !== undefined)])];
  if (roots.some(isWorkspaceVolumeRoot)) throw invalidArgument("A volume root cannot be a default workspace write path.");
  return roots;
}

export function isNestedSeatbeltFailure(message: string) {
  return /sandbox[_ -]?(?:apply|init).*operation not permitted|sandbox.*already (?:active|applied)|nested sandbox/i.test(message);
}

export async function probeWorkspaceSeatbelt(profile = "(version 1)(allow default)"): Promise<{
  supported: boolean;
  reason?: string;
  nested?: true;
}> {
  if (process.platform !== "darwin") return { supported: false, reason: "工作区写边界仅适用于 macOS。" };
  try {
    await execute(seatbeltExecutable, ["-p", profile, "/usr/bin/true"], { timeout: 2000 });
    return { supported: true };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (isNestedSeatbeltFailure(failure.stderr ?? failure.message))
      return { supported: false, nested: true, reason: "当前进程已在 Seatbelt 内，无法叠加工作区沙箱。" };
    return {
      supported: false,
      reason: failure.code === "ENOENT"
        ? "当前系统暂不支持工作区安全隔离，不影响正常使用，只是无法限制 AI 写入其他目录。"
        : "当前系统环境下暂时无法启用工作区安全隔离，不影响正常使用，只是无法限制 AI 写入其他目录。",
    };
  }
}

async function executableOnPath(name: string) {
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = resolve(directory, name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch { /* Try the next PATH entry. */ }
  }
}

async function probeLinuxWorkspaceSandbox() {
  const base = { platform: "linux" as const, proxyEnforced: true };
  const [bwrap, socat] = await Promise.all([executableOnPath("bwrap"), executableOnPath("socat")]);
  if (!bwrap) return { ...base, supported: false, reason: "未检测到 bubblewrap，当前仅由引擎与代理层约束。" };
  try {
    await execute(bwrap, ["--ro-bind", "/", "/", "--", "/usr/bin/true"], { timeout: 2000 });
  } catch {
    return { ...base, supported: false, reason: "当前 Linux 环境无法启用 bubblewrap，当前仅由引擎与代理层约束。" };
  }
  return { ...base, supported: true, bwrap, socat,
    ...(!socat && { reason: "未检测到 socat，网络与本机端口由代理层约束。" }) };
}

let linuxProbe: ReturnType<typeof probeLinuxWorkspaceSandbox> | undefined;
let seatbeltProbe: ReturnType<typeof probeWorkspaceSeatbelt> | undefined;
export async function probeWorkspaceSandbox(platform = process.platform) {
  if (platform === "linux") {
    const probe = await (linuxProbe ??= probeLinuxWorkspaceSandbox());
    return { ...probe, processTreeIsolated: false, writeBoundaryLevel: probe.supported ? "os-kernel" as const : "none" as const };
  }
  if (platform === "darwin") {
    const probe = await (seatbeltProbe ??= probeWorkspaceSeatbelt());
    return { ...probe, platform, proxyEnforced: true, processTreeIsolated: false,
      writeBoundaryLevel: probe.supported ? "os-kernel" as const : "none" as const };
  }
  const base = { platform, supported: false, proxyEnforced: true, writeBoundaryLevel: "none" as const };
  if (platform === "win32") {
    const helper = process.env.HIKOO_WIN_JOB_HELPER;
    let processTreeIsolated = false;
    if (helper && win32.isAbsolute(helper)) {
      try { processTreeIsolated = statSync(helper, { throwIfNoEntry: false })?.isFile() === true; }
      catch { /* A helper that cannot be read is unavailable. */ }
    }
    return { ...base, processTreeIsolated,
      reason: "Windows 暂不支持系统级目录写锁定；Hikoo 会配置本机代理与独立临时目录（但不阻止程序绕过代理直接联网），并在运行条件就绪时自动回收子进程树。" };
  }
  return { ...base, processTreeIsolated: false, reason: "当前平台由底层引擎权限与本机代理层约束。" };
}

function tmpLinkForCanonicalRoot(root: string) {
  return join(workspaceTmpLinkBase, createHash("sha256").update(root).digest("hex").slice(0, 8));
}

export async function workspaceTmpLinkPath(root: string): Promise<string> {
  return tmpLinkForCanonicalRoot(await realpath(root));
}

async function privateLinkBase(create: boolean) {
  const base = join(await realpath(dirname(workspaceTmpLinkBase)), "sk");
  if (create) {
    await mkdir(base, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const entry = await lstat(base).catch(missing);
  return entry?.isDirectory() && entry.uid === process.getuid?.() && (entry.mode & 0o777) === 0o700;
}

export async function inspectWorkspaceTmpLink(root: string): Promise<{ path: string; exists: boolean; valid: boolean; target?: string; stale?: boolean }> {
  root = await realpath(root);
  const path = tmpLinkForCanonicalRoot(root);
  const status = { path, exists: false, valid: false };
  if (process.platform !== "darwin" || !await privateLinkBase(false)) return status;
  const entry = await lstat(path).catch(missing);
  if (!entry) return status;
  if (!entry.isSymbolicLink()) return { ...status, exists: true };
  const target = await readlink(path);
  const tmp = workspacePaths(root).tmp;
  if (entry.uid !== process.getuid?.() || target !== tmp) return { path, exists: true, target, valid: false };
  const parent = await lstat(dirname(tmp)).catch(missing);
  if (parent && (!parent.isDirectory() || await realpath(dirname(tmp)) !== dirname(tmp)))
    return { path, exists: true, target, valid: false };
  const directory = await lstat(tmp).catch(missing);
  const valid = directory?.isDirectory() === true && await realpath(path).catch(missing) === tmp;
  return { path, exists: true, target, valid, stale: !directory };
}

export async function ensureWorkspaceTmpLink(root: string, memberId: string): Promise<string> {
  root = await realpath(root);
  if (!await privateLinkBase(true)) throw failedPrecondition("The workspace short-link directory is not private.");
  const { hikoo, tmp } = workspacePaths(root);
  for (const directory of [hikoo, tmp, join(tmp, checkId(memberId))]) {
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await existingSandboxDirectory(directory) !== directory)
      throw failedPrecondition("The workspace temporary directory must be a local directory.", { directory });
  }
  const path = tmpLinkForCanonicalRoot(root);
  await symlink(tmp, path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await inspectWorkspaceTmpLink(root)).valid)
    throw failedPrecondition("The workspace short link has an unexpected owner or target.", { path });
  return join(path, memberId);
}

export async function removeStaleWorkspaceTmpLink(root: string): Promise<boolean> {
  root = await realpath(root);
  const status = await inspectWorkspaceTmpLink(root);
  if (!status.stale || status.target !== workspacePaths(root).tmp) return false;
  const entry = await lstat(status.path).catch(missing);
  if (!entry?.isSymbolicLink() || entry.uid !== process.getuid?.() || await readlink(status.path) !== status.target) return false;
  // A replaced directory or symlink is a conflict, not proof that the old target disappeared.
  if (await lstat(status.target).catch(missing)) return false;
  await unlink(status.path);
  return true;
}
