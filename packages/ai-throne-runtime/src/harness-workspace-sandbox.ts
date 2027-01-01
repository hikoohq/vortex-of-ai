import { lstat, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { HarnessEnvironmentSpec, HarnessMcpServer, ResolvedSandboxPolicy } from "@hikoo-core/ai-law-contracts";
import { isPathWithin } from "@hikoo-core/ai-tide-core";
import { canonicalSandboxPath, ensureWorkspaceTmpLink, existingSandboxDirectory, isWorkspaceVolumeRoot, probeWorkspaceSandbox,
  resolveSandboxPolicy, resolveWorkspaceExtraWritePaths,
  workspacePaths, workspaceArtifactLockName, workspaceQuarantineName, workspaceSandboxProtectedPaths, workspaceSandboxWriteRoots, workspaceTmpLinkBase,
  type Mcp, type Skill, type WorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { hostTokenFile, privateDirectory } from "./local-security.js";

const devices = ["/dev/null", "/dev/tty", "/dev/dtracehelper"];
const subpath = (path: string) => "(subpath " + JSON.stringify(path) + ")";
const literal = (path: string) => "(literal " + JSON.stringify(path) + ")";
function pathRegex(directory: string, suffix: string) {
  const prefix = directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return "(regex " + JSON.stringify("^" + prefix + suffix + "$") + ")";
}

function relativeSegments(parent: string, child: string, platform: NodeJS.Platform): string[] | undefined {
  if (!isPathWithin(parent, child, platform)) return;
  const normalize = (value: string) => {
    const resolved = posix.resolve(value);
    return platform === "darwin" ? resolved.normalize("NFC").toLowerCase() : resolved;
  };
  const rel = posix.relative(normalize(parent), normalize(child));
  return rel ? rel.split("/").filter(Boolean) : [];
}

async function engineDirectory(path: string): Promise<string | undefined> {
  // Bubblewrap requires existing bind sources. Seatbelt can name a future directory.
  if (process.platform !== "darwin") return existingSandboxDirectory(path);
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return;
    throw error;
  });
  if (entry) return existingSandboxDirectory(path);
  const parent = dirname(path);
  // Resolve the existing ancestor before allowing an engine to create its state.
  if (parent !== path && await engineDirectory(parent)) return canonicalSandboxPath(path);
}

async function accountWritePaths(accountDir?: string, files: readonly string[] = []) {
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
  return [...new Set(allowed.flat())];
}

const previewEnvironment = {
  ELECTRON_DISABLE_SANDBOX: "1",
  QTWEBENGINE_DISABLE_SANDBOX: "1",
  PLAYWRIGHT_MCP_SANDBOX: "false",
  PLAYWRIGHT_MCP_ISOLATED: "true",
  AGENT_BROWSER_ARGS: "--no-sandbox",
};
const cacheDirectories = {
  npm_config_cache: "npm", YARN_CACHE_FOLDER: "yarn", BUN_INSTALL_CACHE_DIR: "bun",
  GOCACHE: "go-build", GOMODCACHE: "go-mod", GOPATH: "go", CARGO_HOME: "cargo",
  GRADLE_USER_HOME: "gradle", PIP_CACHE_DIR: "pip", UV_CACHE_DIR: "uv",
};
export const playwrightProxyEnvKey = "PLAYWRIGHT_MCP_PROXY_SERVER";
export const workspaceSandboxEnvKeys = [
  "MAC_CHROMIUM_TMPDIR", "AGENT_BROWSER_SOCKET_DIR", ...Object.keys(previewEnvironment), ...Object.keys(cacheDirectories), playwrightProxyEnvKey,
];
export const playwrightBrowsersPath = () => process.platform === "linux"
  ? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright")
  : join(homedir(), "Library", "Caches", "ms-playwright");

export function isPlaywrightMcpServer(server: HarnessMcpServer): server is Extract<HarnessMcpServer, { transport: "stdio" }> {
  const executable = /(?:^|[@/\\_-])(?:playwright\/mcp|playwright-mcp|mcp-server-playwright)(?:@|$|[/\\])/i;
  return server.transport === "stdio" && [server.command, ...(server.args ?? [])].some(value => executable.test(value));
}

const agentBrowserExecutable = /(?:^|[@/\\_-])agent-browser(?:@|$|[/\\])/i;

export function isAgentBrowserMcpServer(server: HarnessMcpServer): server is Extract<HarnessMcpServer, { transport: "stdio" }> {
  return server.transport === "stdio" && [server.command, ...(server.args ?? [])].some(value => agentBrowserExecutable.test(value));
}

export function isLocalBrowserTool(tool: Skill | Mcp): boolean {
  if (tool.kind === "skill") {
    const browser = /^(?:agent-browser|playwright(?:-cli)?)$/i;
    return [tool.targetId, tool.id].some(value => browser.test(value));
  }
  const browser = /(?:^|[@/\\_-])(?:playwright\/mcp|playwright-mcp|mcp-server-playwright|chrome-devtools-mcp|(?:modelcontextprotocol\/)?server-puppeteer|mcp-server-puppeteer)(?:@|$|[/\\])/i;
  const { config } = tool;
  return config.type === "stdio" && [config.command, ...config.args].some(value => agentBrowserExecutable.test(value) || browser.test(value));
}

function missingGitPath(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

async function gitEntries(path: string) {
  return await readdir(path, { withFileTypes: true }).catch(missingGitPath) ?? [];
}

type WorkspaceLocation = { root: string; repos: WorkspaceFile["repos"] };
type PathRule = { path: string; tree?: true; seatbeltOnly?: true };

async function gitWriteDenials(locations: WorkspaceLocation[], defaultRoots: string[], extra: string[]) {
  const paths = new Map<string, PathRule>();
  const registered = new Set(await Promise.all(locations.flatMap(({ repos }) => repos.map(repo => repo.path)).map(existingSandboxDirectory)));
  const worktrees = locations.map(({ root }) => workspacePaths(root).worktrees);
  const patterns: string[] = [];
  function protectConfig(gitDir: string, worktreeConfig = false) {
    const config = join(gitDir, "config"), hooks = join(gitDir, "hooks"), worktree = join(gitDir, "config.worktree");
    paths.set(config, { path: config });
    paths.set(hooks, { path: hooks, tree: true });
    if (worktreeConfig) paths.set(worktree, { path: worktree });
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
        paths.set(marker, { path: marker, seatbeltOnly: true });
        protectConfig(marker, true);
      }
      continue;
    }
    const gitDir = await canonicalSandboxPath(marker);
    const type = markerType.isSymbolicLink() ? await lstat(gitDir).catch(missingGitPath) : markerType;
    if (!type?.isFile() || !worktrees.some(directory => isPathWithin(directory, repo)))
      paths.set(marker, { path: marker, seatbeltOnly: true });
    if (type?.isDirectory()) {
      protectConfig(gitDir, true);
      const linked = join(gitDir, "worktrees");
      patterns.push(pathRegex(linked, "/[^/]+/(config(\\.worktree)?|hooks(/.*)?)"));
      if (process.platform === "linux") {
        for (const { name } of (await gitEntries(linked)).filter(entry => entry.isDirectory()))
          protectConfig(join(linked, name), true);
      }
      await protectModules(join(gitDir, "modules"));
    } else if (type?.isFile()) {
      const pointer = /^gitdir: (.+)$/.exec((await readFile(gitDir, "utf8")).trimEnd());
      if (!pointer) continue;
      const target = await canonicalSandboxPath(resolve(repo, pointer[1]));
      protectConfig(target, true);
      const common = (await readFile(join(target, "commondir"), "utf8").catch(missingGitPath))?.trimEnd();
      if (common) protectConfig(await canonicalSandboxPath(resolve(target, common)));
    }
  }
  return { paths: await canonicalRules([...paths.values()]), patterns };
}

async function canonicalRules(rules: PathRule[]) {
  return (await Promise.all(rules.map(async rule => {
    const path = await canonicalSandboxPath(rule.path);
    return path === rule.path ? [rule] : [rule, { ...rule, path }];
  }))).flat();
}

export interface WorkspaceFileBoundary {
  restrictWrites: boolean;
  writeRoots: string[];
  accountWriteFiles: string[];
  hostWriteDenials: PathRule[];
  writeDenials: PathRule[];
  reopenedRoots: string[];
  privateFiles: string[];
  privateTempRoots: string[];
  privateTrees: Array<{ path: string; visible?: string; memberKeys?: true }>;
}

export interface WorkspaceSandbox {
  requested: boolean;
  environment?: HarnessEnvironmentSpec;
  rules?: string;
  fileBoundary?: WorkspaceFileBoundary;
  tempRoot?: string;
  sandboxEnv?: Record<string, string>;
  release?(): Promise<void>;
}

interface WorkspaceSandboxContext {
  platform?: NodeJS.Platform;
  policy?: ResolvedSandboxPolicy;
  additionalWorkspaces?: WorkspaceLocation[];
  workspaceRegistered?: boolean;
  ephemeralTemp?: boolean;
  member?: boolean;
  secretary?: { workspace: string; isChief?: boolean };
  runtimeDir?: string;
}

function seatbeltFileRules(boundary: WorkspaceFileBoundary, gitPatterns: string[]) {
  const block = (op: "read" | "write", rules: string[]) => rules.length ?
    "(deny file-" + op + "* " + [...new Set(rules)].join(" ") + ")" : "";
  const allow = (op: "read" | "write", rules: string[]) => rules.length ?
    "(allow file-" + op + "* " + [...new Set(rules)].join(" ") + ")" : "";
  const pathRule = ({ path, tree }: PathRule) => (tree ? subpath : literal)(path);
  return (boundary.restrictWrites ? "(deny file-write*)" +
    allow("write", [...boundary.writeRoots.map(subpath), ...devices.map(literal)]) : "") +
    block("write", boundary.hostWriteDenials.map(pathRule)) +
    (boundary.restrictWrites ? allow("write", [...boundary.reopenedRoots.map(subpath), ...boundary.accountWriteFiles.map(literal)]) : "") +
    block("write", [...boundary.writeDenials.map(pathRule), ...gitPatterns]) +
    block("read", [...boundary.privateFiles.map(literal), ...boundary.privateTempRoots.map(dir => pathRegex(dir, "/\\.[^/]+\\.tmp"))]) +
    boundary.privateTrees.map(({ path, visible, memberKeys }) =>
      block("read", memberKeys ? [pathRegex(path, "/([^/]+\\.key|\\.[^/]+\\.tmp)")] : [subpath(path)]) +
      (visible ? allow("read", [memberKeys ? literal(visible) : subpath(visible)]) : "")).join("");
}

export async function prepareWorkspaceSandbox(
  root: string, workspace: WorkspaceFile | Pick<WorkspaceFile, "repos" | "sandbox">, memberId: string, harnessDir: string | undefined,
  environment: HarnessEnvironmentSpec | undefined, hikooHome: string, privateRoot: string, kind: "cli" | "desktop",
  nativeCodex = false, readOnly = false, allowedMemberKeyFile?: string,
  context: WorkspaceSandboxContext = {},
): Promise<WorkspaceSandbox> {
  const requested = true;
  const platform = context.platform ?? process.platform;
  if (kind !== "cli") return { environment, requested };
  const policy = context.policy ?? resolveSandboxPolicy(workspace.sandbox);
  if (platform === "win32") {
    if (!readOnly) await resolveWorkspaceExtraWritePaths(policy.extraWritePaths, hikooHome, { platform, allowMissing: true });
    const temp = await mkdtemp(join(tmpdir(), "hikoo-sandbox-"));
    const release = () => rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    const tempRoot = await realpath(temp).catch(async error => { await release(); throw error; });
    const env = Object.fromEntries(Object.entries(environment?.env ?? {}).filter(([key]) => !/^(TMPDIR|TMP|TEMP)$/i.test(key)));
    return { requested, tempRoot, environment: { ...environment, env: { ...env, TMPDIR: temp, TMP: temp, TEMP: temp } }, release };
  }
  if (platform !== "darwin" && platform !== "linux") return { environment, requested };
  const controlled = policy.fileScope !== "full-machine";
  const restrictWrites = controlled || readOnly;
  const locations = [{ root, repos: workspace.repos }, ...(context.additionalWorkspaces ?? [])];
  const defaultRoots = controlled && !readOnly ? (await Promise.all(locations.map(({ root, repos }) => workspaceSandboxWriteRoots(root, repos)))).flat() : [];
  const paths = workspacePaths(root), registered = context.workspaceRegistered !== false;
  const extra = controlled && !readOnly ? await resolveWorkspaceExtraWritePaths(policy.extraWritePaths, hikooHome) : [];
  const { accountDir, configDir, dataDir, stateDir, cacheDir } = environment ?? {};
  const enginePaths = [harnessDir, configDir, dataDir, stateDir, cacheDir];
  if (nativeCodex) {
    enginePaths.push(environment?.env?.CODEX_HOME ?? join(homedir(), ".codex"), environment?.env?.CODEX_SQLITE_HOME);
  }
  const [engine, canonicalHome, userHome, privateDir] = await Promise.all([
    Promise.all(enginePaths.filter(
      (value): value is string => value !== undefined && isAbsolute(value),
    ).map(engineDirectory)),
    canonicalSandboxPath(hikooHome),
    canonicalSandboxPath(homedir()),
    canonicalSandboxPath(privateRoot),
  ]);
  const engineRoots = engine.filter((path): path is string => path !== undefined && !isWorkspaceVolumeRoot(path) && !isPathWithin(path, userHome));
  const secretaryRoot = join(canonicalHome, "secretary"), ownWorkspace = context.secretary?.workspace;
  const reserved = [secretaryRoot, join(canonicalHome, "runtime"), join(canonicalHome, "plugins")];
  const reopenedRoots = new Set<string>();
  if (ownWorkspace && !readOnly) {
    for (const { path } of await canonicalRules([{ path: ownWorkspace }])) reopenedRoots.add(path);
  }
  if (controlled && !readOnly) {
    for (const path of defaultRoots) {
      if (isPathWithin(canonicalHome, path) && path !== canonicalHome &&
        !reserved.some(dir => isPathWithin(dir, path) || isPathWithin(path, dir))) reopenedRoots.add(path);
    }
  }
  const hostDenials = controlled ? (await canonicalRules(workspaceSandboxProtectedPaths(hikooHome).map(path => ({ path, tree: true })))).map(({ path }) => path) : [];
  const runtimeDirs = await Promise.all([join(hikooHome, "runtime"), join(userHome, ".hikoo", "runtime"),
    ...(context.runtimeDir ? [context.runtimeDir] : [])].map(canonicalSandboxPath));
  const memberDir = await canonicalSandboxPath(join(privateDir, "members"));
  const secretFiles = [...["vault.key", "vault.json", hostTokenFile].map(name => join(privateDir, name)),
    ...runtimeDirs.map(dir => join(dir, "daemon.json"))];
  const secretAliases = await Promise.all(secretFiles.map(path => canonicalSandboxPath(path).catch(error => {
    if (["EPERM", "EACCES"].includes(error.code)) return path;
    throw error;
  })));
  const privateFiles = [...new Set([...secretFiles, ...secretAliases])];
  const credentials = controlled ? (await canonicalRules([join(userHome, ".ssh"), join(userHome, ".aws")].map(path => ({ path })))).map(({ path }) => path) : [];
  if (hostDenials.length) {
    const memberAccountProfiles = join(privateDir, "account-profiles");
    const profileContainers = [...new Set([
      join(privateDir, "harness-accounts"),
      join(canonicalHome, "runtime", "account-profiles"),
      join(canonicalHome, "runtime", "gateway-profiles"),
      join(canonicalHome, "runtime", "clean-profiles"),
      join(userHome, ".hikoo", "runtime", "account-profiles"),
      join(userHome, ".hikoo", "runtime", "gateway-profiles"),
      join(userHome, ".hikoo", "runtime", "clean-profiles"),
    ])];
    const isTrustedProfileDir = (dir: string) => {
      const memberSegments = relativeSegments(memberAccountProfiles, dir, platform);
      if (memberSegments && memberSegments.length >= 5 && memberSegments[1] === "members") return true;
      return profileContainers.some(container => (relativeSegments(container, dir, platform)?.length ?? 0) >= 2);
    };
    const forbiddenSubtrees = [
      memberDir,
      join(privateDir, "harness-launchers"),
      secretaryRoot,
      join(canonicalHome, "plugins"),
      ...credentials,
    ];
    for (const candidate of new Set(engineRoots)) {
      const existing = await existingSandboxDirectory(candidate);
      if (!existing || isWorkspaceVolumeRoot(existing) || isPathWithin(existing, userHome, platform)) continue;
      if (!hostDenials.some(denied => (relativeSegments(denied, existing, platform)?.length ?? 0) >= 1)) continue;
      if (!isTrustedProfileDir(existing)) continue;
      if (forbiddenSubtrees.some(blocked => isPathWithin(blocked, existing, platform) || isPathWithin(existing, blocked, platform))) continue;
      reopenedRoots.add(existing);
    }
  }
  const allowedKey = allowedMemberKeyFile && join(await canonicalSandboxPath(dirname(allowedMemberKeyFile)), basename(allowedMemberKeyFile));
  const privateTrees: WorkspaceFileBoundary["privateTrees"] = [{ path: memberDir, visible: allowedKey, memberKeys: true }];
  if (context.member ?? !context.secretary) privateTrees.push({ path: secretaryRoot });
  if (ownWorkspace && !context.secretary?.isChief) privateTrees.push({ path: join(secretaryRoot, "items"), visible: dirname(ownWorkspace) });
  privateTrees.push(...credentials.map(path => ({ path })));
  const git = controlled && !readOnly ? await gitWriteDenials(locations, defaultRoots, extra) : { paths: [], patterns: [] };
  const workspaceDenials = controlled ? (registered ? locations : locations.slice(1)).flatMap(({ root }) => {
    const p = workspacePaths(root);
    return [{ path: p.hikoo, seatbeltOnly: true as const }, { path: p.workspace }, { path: p.group },
      { path: join(p.tmp, "events.lock") }, { path: join(p.hikoo, workspaceArtifactLockName) },
      { path: join(p.hikoo, workspaceQuarantineName), tree: true as const }];
  }) : [];
  const writeDenials = await canonicalRules([...workspaceDenials, ...git.paths,
    ...(controlled && process.platform === "darwin" ? [workspaceTmpLinkBase, playwrightBrowsersPath()].map(path => ({ path, tree: true as const })) : []),
    ...credentials.map(path => ({ path, tree: true as const })),
    { path: memberDir, tree: true }, { path: join(privateDir, "harness-launchers"), tree: true }]);
  const accountFiles = await accountWritePaths(accountDir, environment?.accountWritableFiles);
  const useShortLink = !context.ephemeralTemp && registered && process.platform === "darwin" && (await probeWorkspaceSandbox()).supported;
  const prefix = join(tmpdir(), "hikoo-sandbox-");
  // Reserve space for CLI socket names in macOS sun_path, including mkdtemp's six random bytes.
  const short = useShortLink ? await ensureWorkspaceTmpLink(root, memberId) :
    await mkdtemp(platform === "darwin" && Buffer.byteLength(prefix) + 6 > 56 ? "/tmp/hikoo-sbx-" : prefix);
  let release = useShortLink ? undefined : () => rm(short, { recursive: true, force: true });
  try {
    const tempRoot = await realpath(short);
    const cacheDir = await privateDirectory(join(registered && controlled && !readOnly ? paths.hikoo : tempRoot, "cache"));
    const cacheBase = cacheDir === join(tempRoot, "cache") ? join(short, "cache") : cacheDir;
    const spec: HarnessEnvironmentSpec = { ...environment, env: { ...environment?.env, TMPDIR: short, TMP: short, TEMP: short } };
    // An eight-byte directory leaves room for default.sock after a 64-byte member ID.
    const browserSocketDir = restrictWrites ? await mkdtemp(join(tempRoot, "ab")) : undefined;
    if (browserSocketDir) release ??= () => rm(browserSocketDir, { recursive: true, force: true });
    const sandboxEnv: Record<string, string> | undefined = browserSocketDir ? {
      ...(process.platform === "darwin" && { MAC_CHROMIUM_TMPDIR: short }),
      ...previewEnvironment,
      AGENT_BROWSER_SOCKET_DIR: join(short, basename(browserSocketDir)),
      ...Object.fromEntries(Object.entries(cacheDirectories).map(([key, name]) => [key, join(cacheBase, name)])),
    } : undefined;
    const boundary: WorkspaceFileBoundary = {
      restrictWrites, writeRoots: [...new Set([...defaultRoots, ...extra, ...engineRoots, tempRoot, cacheDir])],
      accountWriteFiles: accountFiles, hostWriteDenials: hostDenials.map(path => ({ path, tree: true })),
      writeDenials: [...writeDenials, ...privateFiles.map(path => ({ path }))], reopenedRoots: [...reopenedRoots], privateFiles,
      privateTempRoots: [...new Set([privateDir, ...runtimeDirs])], privateTrees,
    };
    const rules = process.platform === "darwin" ? seatbeltFileRules(boundary, git.patterns) : undefined;
    return { environment: spec, requested, rules, fileBoundary: boundary, tempRoot, sandboxEnv, release };
  } catch (error) {
    await release?.();
    throw error;
  }
}
