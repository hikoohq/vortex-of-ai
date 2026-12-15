import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, invalidArgument, isValidHikooId, isVortexError, notFound } from "@hikoo-core/ai-law-contracts";
import { isExecutableFile, runProcess, type RunProcessOptions } from "./process.js";

type GitOptions = Pick<RunProcessOptions, "env" | "timeoutMs" | "maxOutputBytes" | "signal">;
type WorktreeRepo = { id: string; path: string; defaultBranch?: string };
export interface SpecWorktree {
  memberId: string;
  repoId: string;
  path: string;
  commonDir: string;
  branch: string;
  changes: string[];
  origin?: "subagent";
}

const safeGitArgs = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const macCltDir = "/Library/Developer/CommandLineTools";
const missingClt = /^\s*(?:xcrun:\s*error:\s*(?:(?:invalid\s+)?active developer path|missing\s+DEVELOPER_DIR\s+path)|xcode-select:\s*note:\s*no developer tools were found|xcode-select\s+--install\s*$)/im;
const notGitRepo = /^fatal: (?:not a git repository|invalid gitfile format|no path in gitfile|too large to be a \.git file|gitfile does not point to a valid repository)\b/im;
const statusArgs = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"];
const withoutNewline = (value: string) => value.replace(/\r?\n$/, "");

export async function runSafeGit(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), LC_ALL: "C" };
  const runOptions = { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, ...options, cwd, env };
  const argv = [...safeGitArgs, ...args];
  let result = await runProcess("git", argv, runOptions);
  if (process.platform === "darwin" && result.code !== 0 && !result.error && !result.timedOut && missingClt.test(result.stderr)) {
    const explicit = env.DEVELOPER_DIR?.trim();
    const explicitValid = explicit && isAbsolute(explicit) && await isExecutableFile(join(explicit, "usr", "bin", "git"));
    const cltGit = join(macCltDir, "usr", "bin", "git");
    if (!explicitValid && await isExecutableFile(cltGit)) {
      result = await runProcess(cltGit, argv, { ...runOptions, env: { ...env, DEVELOPER_DIR: macCltDir } });
    }
  }
  if (result.error || result.timedOut || result.code !== 0) {
    const reason = result.error || result.stderr.trim() || result.stdout.trim();
    const missingGit = /\bENOENT\b/i.test(result.error ?? "") && await stat(cwd).then(info => info.isDirectory(), () => false);
    if (missingGit || missingClt.test(result.stderr))
      throw failedPrecondition("未检测到可用的 Git，请安装 Git 后重试。", { args, reason, code: "GIT_NOT_INSTALLED" });
    if (result.error || result.timedOut || result.code === null)
      throw failedPrecondition("Git 操作未能完成，请检查仓库状态。", { args, reason });
    if (notGitRepo.test(result.stderr))
      throw failedPrecondition("所选目录不是 Git 仓库，请确认仓库路径。", { args, reason, code: "GIT_NOT_REPO" });
    if (/already exists|already checked out|is already used by worktree/i.test(reason))
      throw failedPrecondition("目标目录或分支已存在冲突。", { args, reason, code: "GIT_BRANCH_OR_DIR_CONFLICT" });
    throw failedPrecondition("Git 操作未能完成，请检查仓库状态。", { args, reason });
  }
  if (result.stdoutTruncated) throw failedPrecondition("Git output exceeded the scan limit.");
  return result.stdout;
}

export function parseGitPorcelainPaths(porcelain: string): string[] {
  const fields = porcelain.split("\0"), paths = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry) continue;
    paths.add(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && fields[i + 1]) paths.add(fields[++i]);
  }
  return [...paths];
}

function absolutePath(path: string) {
  if (!isAbsolute(path)) throw invalidArgument("Expected an absolute path.");
  return path;
}

export function specWorktreePath(root: string, memberId: string, repoId: string): string {
  if (!isValidHikooId(memberId) || !isValidHikooId(repoId))
    throw invalidArgument("Invalid worktree member or repository ID.");
  return join(absolutePath(root), "worktrees", memberId, repoId);
}

function existingPath(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
}

async function hasValidGitFileDir(path: string): Promise<boolean> {
  const gitFile = join(path, ".git"), info = await existingPath(gitFile);
  if (!info?.isFile() || info.size > 1024 * 1024) return false;

  const contents = await readFile(gitFile, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code ?? "")) throw error;
  });
  const target = /^gitdir: ([^\r\n\0]+)[\r\n]*$/.exec(contents ?? "")?.[1];
  if (!target?.trim()) return false;

  const targetInfo = await stat(resolve(path, target)).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL"].includes(error.code ?? "")) throw error;
  });
  return targetInfo?.isDirectory() ?? false;
}

async function idDirectories(path: string) {
  if (!(await existingPath(path))?.isDirectory()) return [];
  return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory() && isValidHikooId(entry.name));
}

async function isRegisteredWorktree(commonDir: string, targetPath: string, options?: GitOptions): Promise<boolean> {
  const output = await runSafeGit(commonDir, ["--git-dir", commonDir, "worktree", "list", "--porcelain", "-z"], options);
  for (const record of output.split("\0\0")) {
    const first = record.split("\0")[0];
    if (!first?.startsWith("worktree ")) continue;
    const resolved = await realpath(first.slice(9)).catch(() => undefined);
    if (resolved === targetPath) return true;
  }
  return false;
}

async function linkedCommonDir(path: string, options?: GitOptions) {
  if (!(await existingPath(path))?.isDirectory() || await realpath(path) !== path ||
      !(await hasValidGitFileDir(path))) return;
  const git = (args: string[]) => runSafeGit(path, ["rev-parse", ...args], options).then(withoutNewline);
  const top = await git(["--show-toplevel"]).catch(error => {
    if (!isVortexError(error) || error.details?.code !== "GIT_NOT_REPO") throw error;
  });
  if (!top || await realpath(top) !== path) return;
  const [common, own] = await Promise.all([git(["--git-common-dir"]), git(["--git-dir"])]);
  const [commonDir, gitDir] = await Promise.all([realpath(resolve(path, common)), realpath(resolve(path, own))]);
  if (commonDir === gitDir) return;
  if (await isRegisteredWorktree(commonDir, path, options)) return commonDir;
}

export async function listSpecWorktrees(root: string, options?: GitOptions): Promise<SpecWorktree[]> {
  root = await realpath(absolutePath(root));
  const base = join(root, "worktrees"), rows: SpecWorktree[] = [];
  for (const { name: memberId } of await idDirectories(base)) {
    for (const { name: repoId } of await idDirectories(join(base, memberId))) {
      const path = specWorktreePath(root, memberId, repoId), commonDir = await linkedCommonDir(path, options);
      if (!commonDir) continue;
      const [branch, status] = await Promise.all([
        runSafeGit(path, ["rev-parse", "--abbrev-ref", "HEAD"], options),
        runSafeGit(path, statusArgs, options),
      ]);
      rows.push({ memberId, repoId, path, commonDir, branch: withoutNewline(branch), changes: parseGitPorcelainPaths(status),
        ...(memberId.startsWith("subagent-") && { origin: "subagent" as const }) });
    }
  }
  return rows;
}

export async function createSpecBranch(repo: WorktreeRepo, name: string, from?: string, options?: GitOptions) {
  const cwd = absolutePath(repo.path);
  name = name.trim();
  await runSafeGit(cwd, ["check-ref-format", "--branch", name], options);
  const ref = (from ?? repo.defaultBranch ?? "HEAD").trim();
  const commit = withoutNewline(await runSafeGit(cwd, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], options));
  await runSafeGit(cwd, ["branch", "--", name, commit], options);
  return { name };
}

export async function createSpecWorktree(root: string, repo: WorktreeRepo, memberId: string, branch: string, options?: GitOptions) {
  const cwd = absolutePath(repo.path), path = specWorktreePath(await realpath(absolutePath(root)), memberId, repo.id);
  branch = branch.trim();
  await runSafeGit(cwd, ["check-ref-format", "--branch", branch], options);
  await runSafeGit(cwd, ["show-ref", "--verify", "--", "refs/heads/" + branch], options);
  const parent = dirname(path);
  for (const dir of [dirname(parent), parent]) {
    await mkdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(dir)).isDirectory()) throw failedPrecondition("工作树上级路径必须是真实目录。", { path: dir });
  }
  if (await existingPath(path)) throw invalidArgument("工作树目标目录已存在。", { code: "WORKTREE_DIR_EXISTS" });
  await runSafeGit(cwd, ["worktree", "add", "--", path, branch], options);
  return { path };
}

export async function removeSpecWorktree(root: string, memberId: string, repoId: string, options?: GitOptions) {
  root = await realpath(absolutePath(root));
  const path = specWorktreePath(root, memberId, repoId), commonDir = await linkedCommonDir(path, options);
  if (!commonDir) throw notFound("Worktree not found.");
  const files = parseGitPorcelainPaths(await runSafeGit(path, statusArgs, options));
  if (files.length) {
    throw failedPrecondition("工作树有未提交的改动或未跟踪的文件，请先处理这些文件。", {
      dirtyWorktrees: [{ memberId, repoId, path, files }],
    });
  }
  await runSafeGit(root, ["--git-dir", commonDir, "worktree", "remove", "--", path], options);
  return { removed: true };
}
