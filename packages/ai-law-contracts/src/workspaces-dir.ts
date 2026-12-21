import { isValidHikooId } from "./ids.js";

export const DEFAULT_WORKSPACES_DIR_NAME = "hikoo-workspaces";

export type DefaultWorkspacesDirErrorReason =
  | "invalid_path" | "relative_path" | "volume_root"
  | "protected_path" | "not_directory" | "broken_symlink" | "parent_not_writable";

export function hasAsciiWorkspaceSlug(idOrName: string): boolean {
  return /[a-z0-9]/i.test(idOrName.normalize("NFKD"));
}

export function slugifyWorkspaceDirName(idOrName: string): string {
  const slug = idOrName.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64).replace(/-$/, "") || "workspace";
  return isValidHikooId(slug) ? slug : slug + "-ws";
}

function windowsPath(path: string, platform?: string): boolean {
  return platform === undefined ? /^(?:[a-z]:|\\\\)/i.test(path) : platform === "win32";
}

function stripTrailingSeparators(path: string, windows: boolean): string {
  if (windows) {
    const normalized = path.replace(/\//g, "\\");
    if (/^[a-z]:\\+$/i.test(normalized)) return normalized.slice(0, 3);
    return normalized.replace(/\\+$/, "") || "\\";
  }
  return path.replace(/\/+$/, "") || "/";
}

export function workspaceRootPathKey(path: string, platform?: string): string {
  const windows = windowsPath(path, platform);
  const normalized = stripTrailingSeparators(path, windows);
  if (platform === "darwin") {
    return normalized.normalize("NFC").toLowerCase().replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, "");
  }
  return windows ? normalized.normalize("NFC").toLowerCase() : normalized;
}

function childPath(base: string, child: string, windows: boolean): string {
  const path = stripTrailingSeparators(base, windows);
  const separator = windows ? "\\" : "/";
  return path.endsWith(separator) ? path + child : path + separator + child;
}

export function defaultWorkspacesDirPath(homeDir: string, platform?: string): string {
  return childPath(homeDir, DEFAULT_WORKSPACES_DIR_NAME, windowsPath(homeDir, platform));
}

export function resolveDefaultWorkspacesDir(configured?: string, homeDir?: string, platform?: string): string {
  const path = configured?.trim();
  if (!path) return homeDir ? defaultWorkspacesDirPath(homeDir, platform) : `~/${DEFAULT_WORKSPACES_DIR_NAME}`;
  const windows = windowsPath(path, platform) || (homeDir !== undefined && windowsPath(homeDir, platform));
  if (homeDir && path === "~") return stripTrailingSeparators(homeDir, windows);
  if (homeDir && (path.startsWith("~/") || (windows && path.startsWith("~\\")))) {
    const suffix = path.slice(2).replace(windows ? /^[\\/]+/ : /^\/+/, "");
    return stripTrailingSeparators(childPath(homeDir, suffix, windows), windows);
  }
  return stripTrailingSeparators(path, windows);
}

export function suggestWorkspaceRootPath(baseDir: string, idOrName: string, options?: {
  existingPaths?: readonly string[];
  platform?: string;
}): string {
  const windows = windowsPath(baseDir, options?.platform);
  const slug = slugifyWorkspaceDirName(idOrName);
  const platform = options?.platform ?? (windows ? "win32" : undefined);
  const key = (path: string) => workspaceRootPathKey(path, platform);
  const taken = new Set(options?.existingPaths?.map(key));
  let candidate = childPath(baseDir, slug, windows);
  for (let suffix = 2; taken.has(key(candidate)); suffix++) {
    candidate = childPath(baseDir, `${slug}-${suffix}`, windows);
  }
  return candidate;
}
