import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { HarnessEnvironmentSpec, HarnessMcpServer } from "@hikoo-core/ai-law-contracts";
import { isPathWithin } from "@hikoo-core/ai-tide-core";
import { canonicalSandboxPath, ensureWorkspaceTmpLink, existingSandboxDirectory, isWorkspaceVolumeRoot, resolveWorkspaceExtraWritePaths,
  workspacePaths, workspaceArtifactLockName, workspaceQuarantineName, workspaceSandboxProtectedPaths, workspaceSandboxWriteRoots, workspaceTmpLinkBase,
  type WorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { hostTokenFile, privateDirectory } from "./local-security.js";

const devices = ["/dev/null", "/dev/tty", "/dev/dtracehelper"];
const subpath = (path: string) => "(subpath " + JSON.stringify(path) + ")";
const literal = (path: string) => "(literal " + JSON.stringify(path) + ")";
function pathRegex(directory: string, suffix: string) {
  const prefix = directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return "(regex " + JSON.stringify("^" + prefix + suffix + "$") + ")";
}

async function accountWriteLiterals(accountDir?: string, files: readonly string[] = []) {
  if (!accountDir || !isAbsolute(accountDir) || !files.length) return [];
  const base = resolve(accountDir);
  const root = await existingSandboxDirectory(base);
  if (!root) return [];

  // Preserve case when comparing paths so a case-sensitive volume cannot widen the grant.
  const inside = (parent: string, child: string) => {
    const relative = posix.relative(parent, child);
    return relative !== "" && relative !== ".." && !relative.startsWith("../");
  };
  const allowed = await Promise.all(files.map(async file => {
    if (isAbsolute(file)) return [];
    const path = join(base, file);
    if (!inside(base, path)) return [];
    const canonical = await canonicalSandboxPath(path);
    return inside(root, canonical) ? [path, canonical] : [];
  }));
  return [...new Set(allowed.flat())].map(literal);
}

const previewEnvironment = {
  ELECTRON_DISABLE_SANDBOX: "1",
  QTWEBENGINE_DISABLE_SANDBOX: "1",
  PLAYWRIGHT_MCP_SANDBOX: "false",
  PLAYWRIGHT_MCP_ISOLATED: "true",
};
const cacheDirectories = { npm_config_cache: "npm", YARN_CACHE_FOLDER: "yarn", BUN_INSTALL_CACHE_DIR: "bun" };
export const playwrightProxyEnvKey = "PLAYWRIGHT_MCP_PROXY_SERVER";
export const workspaceSandboxEnvKeys = [
  "MAC_CHROMIUM_TMPDIR", ...Object.keys(previewEnvironment), ...Object.keys(cacheDirectories), playwrightProxyEnvKey,
];
export const playwrightBrowsersPath = () => join(homedir(), "Library", "Caches", "ms-playwright");

export function isPlaywrightMcpServer(server: HarnessMcpServer): server is Extract<HarnessMcpServer, { transport: "stdio" }> {
  const executable = /(?:^|[@/\\_-])(?:playwright\/mcp|playwright-mcp|mcp-server-playwright)(?:@|$|[/\\])/i;
  return server.transport === "stdio" && [server.command, ...(server.args ?? [])].some(value => executable.test(value));
}

function missingGitPath(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

async function gitEntries(path: string) {
  return await readdir(path, { withFileTypes: true }).catch(missingGitPath) ?? [];
}

async function gitWriteDenials(root: string, workspace: WorkspaceFile, defaultRoots: string[], extra: string[]) {
  const paths = new Map<string, typeof literal>();
  const registered = new Set(await Promise.all([...new Set(workspace.repos.map(repo => repo.path))].map(existingSandboxDirectory)));
  const rules = new Set([pathRegex(join(root, "worktrees"), "/[^/]+/[^/]+/\\.git")]);
  function protectConfig(gitDir: string, worktreeConfig = false) {
    paths.set(join(gitDir, "config"), literal);
    paths.set(join(gitDir, "hooks"), subpath);
    if (worktreeConfig) paths.set(join(gitDir, "config.worktree"), literal);
  }
  async function protectModules(dir: string): Promise<void> {
    const entries = await gitEntries(dir);
    if (entries.some(entry => !entry.isDirectory() && (entry.name === "config" || entry.name === "HEAD"))) {
      protectConfig(dir);
      await protectModules(join(dir, "modules"));
    } else {
      for (const entry of entries) if (entry.isDirectory()) await protectModules(join(dir, entry.name));
    }
  }
  for (const repo of new Set([...defaultRoots, ...extra])) {
    const marker = join(repo, ".git");
    const markerType = await lstat(marker).catch(missingGitPath);
    if (!markerType) {
      if (registered.has(repo)) {
        paths.set(marker, literal);
        protectConfig(marker, true);
      }
      continue;
    }
    paths.set(marker, literal);
    const gitDir = await canonicalSandboxPath(marker);
    const type = markerType.isSymbolicLink() ? await lstat(gitDir).catch(missingGitPath) : markerType;
    if (type?.isDirectory()) {
      protectConfig(gitDir, true);
      rules.add(pathRegex(join(gitDir, "worktrees"), "/[^/]+/(commondir|gitdir|config\\.worktree)"));
      await protectModules(join(gitDir, "modules"));
    } else if (type?.isFile()) {
      const pointer = /^gitdir: (.+)$/.exec((await readFile(gitDir, "utf8")).trimEnd());
      if (!pointer) continue;
      const target = await canonicalSandboxPath(resolve(repo, pointer[1]));
      protectConfig(target, true);
      paths.set(join(target, "commondir"), literal);
      paths.set(join(target, "gitdir"), literal);
      const common = (await readFile(join(target, "commondir"), "utf8").catch(missingGitPath))?.trimEnd();
      if (common) protectConfig(await canonicalSandboxPath(resolve(target, common)));
    }
  }
  await Promise.all([...paths].map(async ([path, rule]) => {
    const canonical = await canonicalSandboxPath(path);
    rules.add(rule(path));
    rules.add(rule(canonical));
  }));
  return rules;
}

export async function prepareWorkspaceSandbox(
  root: string, workspace: WorkspaceFile, memberId: string, harnessDir: string,
  environment: HarnessEnvironmentSpec | undefined, hikooHome: string, privateRoot: string, kind: "cli" | "desktop",
  nativeCodex = false, readOnly = false, allowedMemberKeyFile?: string,
) {
  const requested = workspace.sandbox?.enabled !== false;
  if (kind !== "cli" || process.platform !== "darwin") return { environment, requested };

  const defaultRoots = readOnly ? [] : await workspaceSandboxWriteRoots(root, workspace.repos);
  const paths = workspacePaths(root);
  const short = await ensureWorkspaceTmpLink(root, memberId), tempRoot = await realpath(short);
  const spec: HarnessEnvironmentSpec = { ...environment, env: { ...environment?.env, TMPDIR: short, TMP: short, TEMP: short } };
  if (!requested) return { environment: spec, requested, tempRoot };

  const cacheDirPath = await privateDirectory(join(readOnly ? tempRoot : paths.hikoo, "cache"));
  const cacheBase = readOnly ? join(short, "cache") : cacheDirPath;
  const sandboxEnv: Record<string, string> = {
    MAC_CHROMIUM_TMPDIR: short,
    ...previewEnvironment,
    ...Object.fromEntries(Object.entries(cacheDirectories).map(([key, name]) => [key, join(cacheBase, name)])),
  };
  const { accountDir, configDir, dataDir, stateDir, cacheDir } = environment ?? {};
  const enginePaths = [harnessDir, configDir, dataDir, stateDir, cacheDir];
  if (nativeCodex) {
    enginePaths.push(environment?.env?.CODEX_HOME ?? join(homedir(), ".codex"), environment?.env?.CODEX_SQLITE_HOME);
  }
  const [extra, engine, protectedPaths, gemini, userHome] = await Promise.all([
    readOnly ? [] : resolveWorkspaceExtraWritePaths(workspace.sandbox?.extraWritePaths ?? [], hikooHome),
    Promise.all(enginePaths.filter(
      (value): value is string => value !== undefined && isAbsolute(value),
    ).map(existingSandboxDirectory)),
    Promise.all([...workspaceSandboxProtectedPaths(hikooHome), workspaceTmpLinkBase, join(paths.hikoo, workspaceQuarantineName),
      playwrightBrowsersPath()].map(canonicalSandboxPath)),
    canonicalSandboxPath(join(homedir(), ".gemini")),
    canonicalSandboxPath(homedir()),
  ]);
  const ownGemini = await canonicalSandboxPath(harnessDir) === gemini ||
    Boolean(configDir && isAbsolute(configDir) && await canonicalSandboxPath(configDir) === gemini);
  if (!ownGemini) protectedPaths.push(gemini);
  const engineRoots = engine.filter((path): path is string => path !== undefined && !isWorkspaceVolumeRoot(path) && !isPathWithin(path, userHome));
  const writable = [...new Set([...defaultRoots, ...extra, ...engineRoots, ...(readOnly ? [tempRoot] : [])])].map(subpath);
  const literals = [...devices.map(literal), ...await accountWriteLiterals(accountDir, environment?.accountWritableFiles)];
  const blocked = [...new Set(protectedPaths)].map(subpath);
  blocked.push(...[paths.hikoo, paths.workspace, paths.group, join(paths.tmp, "events.lock"), join(paths.hikoo, workspaceArtifactLockName)].map(literal));
  if (!readOnly) blocked.push(...await gitWriteDenials(root, workspace, defaultRoots, extra));

  const [privateDir, ...runtimeDirs] = await Promise.all([
    privateRoot, join(hikooHome, "runtime"), join(homedir(), ".hikoo", "runtime"),
  ].map(canonicalSandboxPath));
  const members = join(privateDir, "members");
  // The vault and the host-role token are neither readable nor writable.
  const vaultFiles = [join(privateDir, "vault.key"), join(privateDir, "vault.json"), join(privateDir, hostTokenFile)];
  const [memberDir, ...vaultPaths] = await Promise.all([members, ...vaultFiles].map(canonicalSandboxPath));
  blocked.push(subpath(members), subpath(memberDir), ...[...vaultFiles, ...vaultPaths].map(literal));

  const daemonPaths = await Promise.all([...new Set(runtimeDirs)].map(dir => canonicalSandboxPath(join(dir, "daemon.json"))));
  const unreadable = [...daemonPaths, ...vaultPaths].map(literal);
  unreadable.push(pathRegex(memberDir, "/[^/]+\\.key"));
  for (const dir of new Set([privateDir, ...runtimeDirs])) unreadable.push(pathRegex(dir, "/\\.[^/]+\\.tmp"));

  // Key issuance replaces the leaf. Resolve its directory without following the old leaf.
  const allowedKey = allowedMemberKeyFile
    ? literal(join(await canonicalSandboxPath(dirname(allowedMemberKeyFile)), basename(allowedMemberKeyFile)))
    : undefined;
  const rules = "(deny file-write*)" +
    "(allow file-write* " + [...writable, ...literals].join(" ") + ")" +
    "(deny file-write* " + [...new Set(blocked)].join(" ") + ")" +
    "(deny file-read* " + [...new Set(unreadable)].join(" ") + ")" +
    (allowedKey ? "(allow file-read* " + allowedKey + ")" : "");
  return { environment: spec, requested, rules, tempRoot, sandboxEnv };
}
