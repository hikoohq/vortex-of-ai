import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  defaultWorkspacesDirPath as defaultPath, DETAIL_CODES, failedPrecondition, invalidArgument, isVortexError,
  resolveDefaultWorkspacesDir as resolvePath, sanitizeUiPreferences, slugifyWorkspaceDirName,
  suggestWorkspaceRootPath as suggestPath, workspaceRootPathKey, type DefaultWorkspacesDirErrorReason,
} from "@hikoo-core/ai-law-contracts";
import { createWorkspace, otherWorkspaceLocations, workspaceLocationPaths, type WorkspaceDocumentInput } from "./files.js";
import { checkId } from "./model.js";
import { workspacePaths } from "./workspace.js";
import { canonicalSandboxPath, isWorkspaceVolumeRoot, workspaceSandboxProtectedPaths, workspaceTmpLinkBase } from "./workspace-sandbox.js";

export function defaultWorkspacesDirPath(homeDir = homedir()): string {
  return defaultPath(homeDir, process.platform);
}

export function resolveDefaultWorkspacesDir(configured?: string, homeDir = homedir()): string {
  return resolvePath(configured, homeDir, process.platform);
}

export function suggestWorkspaceRootPath(baseDir: string, idOrName: string, options?: { existingPaths?: readonly string[] }): string {
  return suggestPath(baseDir, idOrName, { ...options, platform: process.platform });
}

async function readUiPreferences(hikooHome: string) {
  const raw = await readFile(join(hikooHome, "desktop", "ui-preferences.json"), "utf8").catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  return sanitizeUiPreferences(raw === undefined ? undefined : JSON.parse(raw));
}

export async function readDefaultWorkspacesDir(hikooHome: string, homeDir?: string): Promise<string> {
  const configured = (await readUiPreferences(hikooHome)).defaultWorkspacesDir;
  return resolveDefaultWorkspacesDir(configured, homeDir);
}

export async function readExternalMcpEnabled(hikooHome: string): Promise<boolean> {
  return readUiPreferences(hikooHome).then(prefs => prefs.externalMcpEnabled === true, () => false);
}

const messages: Record<DefaultWorkspacesDirErrorReason, string> = {
  invalid_path: "Enter a valid default workspace directory.",
  relative_path: "The default workspace directory must be an absolute path.",
  volume_root: "A volume root cannot be the default workspace directory.",
  protected_path: "The default workspace directory overlaps a protected location.",
  not_directory: "The default workspace directory must point to a directory.",
  broken_symlink: "The default workspace directory contains a broken symbolic link.",
  parent_not_writable: "The default workspace directory or its nearest existing parent is not writable.",
};

function invalidDir(reason: DefaultWorkspacesDirErrorReason) {
  return invalidArgument(messages[reason], { code: DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, reason });
}

async function directoryPath(path: string): Promise<{ canonical: string; ancestor: string }> {
  const entry = await lstat(path).catch(error => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code === "EACCES" || code === "EPERM") throw invalidDir("parent_not_writable");
    throw invalidDir(code === "ENOTDIR" ? "not_directory" : code === "ELOOP" ? "broken_symlink" : "invalid_path");
  });
  if (!entry) {
    const parent = dirname(path);
    if (parent === path) return { canonical: path, ancestor: path };
    const { canonical, ancestor } = await directoryPath(parent);
    return { canonical: join(canonical, basename(path)), ancestor };
  }
  const target = entry.isSymbolicLink() ? await stat(path).catch(error => {
    const code = (error as NodeJS.ErrnoException).code;
    throw invalidDir(code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" ? "broken_symlink" : "invalid_path");
  }) : entry;
  if (!target.isDirectory()) throw invalidDir("not_directory");
  const canonical = await realpath(path).catch(() => { throw invalidDir("invalid_path"); });
  return { canonical, ancestor: canonical };
}

function within(root: string, path: string): boolean {
  if (process.platform === "darwin" || process.platform === "win32") {
    root = root.normalize("NFC").toLowerCase();
    path = path.normalize("NFC").toLowerCase();
  }
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function overlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

function absoluteDirectoryPath(dir: string, homeDir?: string): string {
  const text = sanitizeUiPreferences({ defaultWorkspacesDir: dir }).defaultWorkspacesDir;
  if (!text) throw invalidDir("invalid_path");
  const expanded = resolveDefaultWorkspacesDir(text, homeDir);
  if (!isAbsolute(expanded) || (process.platform === "win32" && parse(expanded).root === sep)) {
    throw invalidDir("relative_path");
  }
  return resolve(expanded);
}

function canonicalOrResolved(path: string): Promise<string> {
  return canonicalSandboxPath(path).catch(() => resolve(path));
}

async function validateDirectory(path: string, hikooHome: string, homeDir?: string) {
  const { canonical, ancestor } = await directoryPath(path);
  if (isWorkspaceVolumeRoot(canonical)) throw invalidDir("volume_root");

  const protectedPaths = homeDir === undefined
    ? workspaceSandboxProtectedPaths(hikooHome)
    : [hikooHome, ...[".hikoo", ".ssh", ".aws"].map(name => join(homeDir, name))];
  protectedPaths.push(join(homeDir ?? homedir(), ".gemini"), workspaceTmpLinkBase);
  const canonicalProtectedPaths = await Promise.all(protectedPaths.map(canonicalOrResolved));
  if ([...protectedPaths, ...canonicalProtectedPaths].some(path => overlaps(path, canonical))) {
    throw invalidDir("protected_path");
  }
  return { canonical, ancestor };
}

function requireWritable(ancestor: string): Promise<void> {
  return access(ancestor, constants.W_OK).catch(() => { throw invalidDir("parent_not_writable"); });
}

export async function validateDefaultWorkspacesDir(dir: string, hikooHome: string, homeDir?: string): Promise<string> {
  const { canonical, ancestor } = await validateDirectory(absoluteDirectoryPath(dir, homeDir), hikooHome, homeDir);
  await requireWritable(ancestor);
  return canonical;
}

export async function validateDefaultWorkspacesDirSetting(value: unknown, hikooHome: string, homeDir?: string): Promise<string | undefined> {
  if (value == null || (typeof value === "string" && !value.trim())) return undefined;
  if (typeof value !== "string") throw invalidDir("invalid_path");
  const path = absoluteDirectoryPath(value, homeDir);
  const { canonical, ancestor } = await validateDirectory(path, hikooHome, homeDir);
  const canonicalDefault = await canonicalOrResolved(defaultWorkspacesDirPath(homeDir));
  if (workspaceRootPathKey(canonical, process.platform) === workspaceRootPathKey(canonicalDefault, process.platform)) {
    if (overlaps(path, resolve(hikooHome))) throw invalidDir("protected_path");
    return undefined;
  }
  await requireWritable(ancestor);
  return canonical;
}

async function registeredPaths(hikooHome: string): Promise<string[]> {
  return (await otherWorkspaceLocations(hikooHome, "")).flatMap(workspaceLocationPaths);
}

function isMissing(path: string): Promise<boolean> {
  return lstat(path).then(() => false, error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  });
}

async function createParent(base: string, hikooHome: string, homeDir?: string): Promise<void> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  if (await validateDefaultWorkspacesDir(base, hikooHome, homeDir) !== base) {
    throw failedPrecondition("The default workspace directory has changed.");
  }
}

async function claimDirectory(path: string): Promise<boolean> {
  try {
    await mkdir(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

async function findWorkspaceRootPath(baseDir: string, idOrName: string, hikooHome: string, homeDir: string | undefined,
  claim: boolean): Promise<string> {
  const base = await validateDefaultWorkspacesDir(baseDir, hikooHome, homeDir);
  const registered = await registeredPaths(hikooHome);
  if (registered.some(root => within(root, base))) {
    throw failedPrecondition("The default workspace directory is inside a registered workspace.");
  }
  if (claim) await createParent(base, hikooHome, homeDir);
  const slug = slugifyWorkspaceDirName(idOrName);
  for (let suffix = 1; ; suffix++) {
    const name = suffix === 1 ? slug : `${slug}-${suffix <= 1000 ? suffix : randomBytes(4).toString("hex")}`;
    const candidate = join(base, name);
    if (registered.some(root => overlaps(root, candidate))) continue;
    if (await (claim ? claimDirectory(candidate) : isMissing(candidate))) return candidate;
  }
}

export function planWorkspaceRootPath(baseDir: string, idOrName: string, hikooHome: string, homeDir?: string): Promise<string> {
  return findWorkspaceRootPath(baseDir, idOrName, hikooHome, homeDir, false);
}

export function allocateWorkspaceRootPath(baseDir: string, idOrName: string, hikooHome: string, homeDir?: string): Promise<string> {
  return findWorkspaceRootPath(baseDir, idOrName, hikooHome, homeDir, true);
}

export async function validatePlannedWorkspaceRootPath(path: string, hikooHome: string, storageParentDir?: string, homeDir?: string) {
  const changed = () => failedPrecondition("The planned workspace directory changed or is already in use. Submit a new proposal.");
  const base = await validateDefaultWorkspacesDir(storageParentDir ?? await readDefaultWorkspacesDir(hikooHome, homeDir), hikooHome, homeDir);
  if (!isAbsolute(path) || resolve(path) !== path || dirname(path) !== base) throw changed();
  const registered = await registeredPaths(hikooHome);
  if (registered.some(root => overlaps(root, path)) || !await isMissing(path)) throw changed();
  return base;
}

export async function allocatePlannedWorkspaceRootPath(path: string, hikooHome: string, homeDir?: string, storageParentDir?: string): Promise<string> {
  const base = await validatePlannedWorkspaceRootPath(path, hikooHome, storageParentDir, homeDir);
  await createParent(base, hikooHome, homeDir);
  if (!await claimDirectory(path))
    throw failedPrecondition("The planned workspace directory changed or is already in use. Submit a new proposal.");
  return path;
}

function registrationPath(hikooHome: string, id: string): string {
  return join(hikooHome, "workspaces", id + ".json");
}

export async function findAvailableWorkspaceId(hikooHome: string, name: string): Promise<string> {
  const slug = /[a-z0-9]/i.test(name.normalize("NFKD")) ? slugifyWorkspaceDirName(name) : undefined;
  for (let count = 1; ; count++) {
    const suffix = count === 1 ? "" : `-${count <= 1000 ? count : randomBytes(4).toString("hex")}`;
    const id = slug ? slug.slice(0, 64 - suffix.length) + suffix : `ws-${randomBytes(4).toString("hex")}`;
    if (await isMissing(registrationPath(hikooHome, id))) return id;
  }
}

/** Only call for a directory exclusively created for this request. */
export async function releaseUnregisteredWorkspaceRoot(hikooHome: string, root: string): Promise<void> {
  const registered = await registeredPaths(hikooHome).catch(() => undefined);
  if (!registered || registered.some(path => overlaps(path, root))) return;
  await rmdir(workspacePaths(root).hikoo).catch(() => undefined);
  await rmdir(root).catch(() => undefined);
}

export async function createWorkspaceInDefaultDir(hikooHome: string,
  { storageParentDir, ...input }: Omit<Parameters<typeof createWorkspace>[1], "rootPath"> & { storageParentDir?: string },
  options: {
    rootPath?: string;
    prepare?: (rootPath: string) => Promise<Partial<WorkspaceDocumentInput>>;
    afterRegister?: (id: string) => Promise<void>;
  } = {}):
  Promise<{ id: string; rootPath: string }> {
  const base = storageParentDir ?? await readDefaultWorkspacesDir(hikooHome);
  const exact = options.rootPath === undefined ? undefined : join(
    await validateDefaultWorkspacesDir(dirname(options.rootPath), hikooHome), basename(options.rootPath));
  const register = async (id: string) => {
    const rootPath = exact === undefined ? await allocateWorkspaceRootPath(base, id, hikooHome)
      : await allocatePlannedWorkspaceRootPath(exact, hikooHome, undefined, base);
    const claimed = await lstat(rootPath);
    try {
      const prepared = await options.prepare?.(rootPath);
      return { ...await createWorkspace(hikooHome, { ownership: "managed", ...input, ...prepared, id, rootPath }, options.afterRegister), rootPath };
    } catch (error) {
      try {
        if (options.prepare) {
          const current = await lstat(rootPath);
          if (current.dev === claimed.dev && current.ino === claimed.ino && await realpath(rootPath) === rootPath &&
              !(await registeredPaths(hikooHome)).some(path => overlaps(path, rootPath))) {
            await rm(rootPath, { recursive: true });
          }
        } else {
          await releaseUnregisteredWorkspaceRoot(hikooHome, rootPath);
        }
      } catch {
        // Preserve the preparation or registration error if rollback fails.
      }
      throw error;
    }
  };
  if (input.id !== undefined) return register(checkId(input.id));
  if (options.rootPath !== undefined) return register(await findAvailableWorkspaceId(hikooHome, input.name));
  for (;;) {
    const id = await findAvailableWorkspaceId(hikooHome, input.name);
    try {
      return await register(id);
    } catch (error) {
      if (!isVortexError(error) || error.code !== "ALREADY_EXISTS" || await isMissing(registrationPath(hikooHome, id))) throw error;
    }
  }
}
