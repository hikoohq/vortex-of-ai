import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { failedPrecondition, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { isPathWithin, readJsonFile, writeJsonAtomic } from "@hikoo-core/ai-tide-core";

const exec = promisify(execFile);
const APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{1,127}$/;
export const MACOS_FAMILY_DIR_NAME = "Hikoo";

const absent = (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
};

const canonical = (path: string) => realpath(path).catch(absent);

export function isPermissionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; stderr?: unknown; message?: unknown };
  if (err.code === "EACCES" || err.code === "EPERM" || err.code === "EROFS") return true;
  const text = [err.stderr, err.message].filter((v): v is string => typeof v === "string").join("\n");
  return /Permission denied|Operation not permitted|Read-only file system/i.test(text);
}

export function formatMacosRelocateError(error: unknown, appName: string): {
  permissionDenied: boolean;
  message: string;
} {
  if (isPermissionError(error)) {
    return {
      permissionDenied: true,
      message: `当前账户对 /Applications/Hikoo/ 无写入权限，已保留原应用且未改动任何文件。可继续直接运行，或由管理员手动将 ${appName}.app 拖入 /Applications/Hikoo/ 目录。`,
    };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return {
    permissionDenied: false,
    message: `${detail}\n\n可手动将 ${appName}.app 拖入 /Applications/Hikoo/ 目录，或继续直接运行当前版本。`,
  };
}

export function extractMacosAppBundlePath(execPath: string): string | undefined {
  if (!execPath || !isAbsolute(execPath)) return undefined;
  const macosDir = dirname(execPath);
  if (basename(macosDir) !== "MacOS") return undefined;
  const contentsDir = dirname(macosDir);
  if (basename(contentsDir) !== "Contents") return undefined;
  const bundlePath = dirname(contentsDir);
  return bundlePath.endsWith(".app") ? bundlePath : undefined;
}

export type MacosAppSourceKind = "read-only-volume" | "top-level-applications" | "user-transient";

export interface InspectMacosAppLocationOptions {
  execPath: string;
  appName: string;
  isPackaged: boolean;
  isolated?: boolean;
  platform?: NodeJS.Platform;
  applicationsRoot?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
}

export type MacosAppLocationInspection =
  | { shouldPrompt: false; reason: string }
  | {
      shouldPrompt: true;
      sourceBundlePath: string;
      sourceKind: MacosAppSourceKind;
      shouldTrashSourceAfterRelocate: boolean;
      targetFamilyDir: string;
      targetBundlePath: string;
      targetExecPath: string;
      fromReadOnlyVolume: boolean;
    };

export async function inspectMacosAppLocation(
  options: InspectMacosAppLocationOptions,
): Promise<MacosAppLocationInspection> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "darwin") return { shouldPrompt: false, reason: "non-darwin" };
  if (!options.isPackaged) return { shouldPrompt: false, reason: "unpackaged" };
  if (options.isolated || env.HIKOO_SKIP_APP_RELOCATE === "1") {
    return { shouldPrompt: false, reason: "disabled" };
  }
  const appName = options.appName.trim();
  if (!APP_NAME_RE.test(appName)) return { shouldPrompt: false, reason: "invalid-app-name" };
  const sourceBundlePath = extractMacosAppBundlePath(options.execPath);
  if (!sourceBundlePath) return { shouldPrompt: false, reason: "not-in-app-bundle" };

  const applicationsRoot = resolve(options.applicationsRoot ?? "/Applications");
  const userHome = resolve(options.userHome ?? homedir());
  const targetFamilyDir = join(applicationsRoot, MACOS_FAMILY_DIR_NAME);
  const targetBundlePath = join(targetFamilyDir, `${appName}.app`);
  const execBasename = basename(options.execPath);
  const targetExecPath = join(targetBundlePath, "Contents", "MacOS", execBasename);

  const realSource = (await canonical(sourceBundlePath)) ?? resolve(sourceBundlePath);
  const realFamilyDir = (await canonical(targetFamilyDir)) ?? targetFamilyDir;
  const userFamilyDir = (await canonical(join(userHome, "Applications", MACOS_FAMILY_DIR_NAME)))
    ?? join(userHome, "Applications", MACOS_FAMILY_DIR_NAME);

  if (isPathWithin(realFamilyDir, realSource) || isPathWithin(userFamilyDir, realSource)) {
    return { shouldPrompt: false, reason: "already-in-family-dir" };
  }

  const realVolumes = (await canonical("/Volumes")) ?? "/Volumes";
  const fromReadOnlyVolume =
    isPathWithin(realVolumes, realSource) ||
    isPathWithin("/Volumes", sourceBundlePath) ||
    realSource.includes("/AppTranslocation/") ||
    sourceBundlePath.includes("/AppTranslocation/");

  const downloadsDir = (await canonical(join(userHome, "Downloads"))) ?? join(userHome, "Downloads");
  const desktopDir = (await canonical(join(userHome, "Desktop"))) ?? join(userHome, "Desktop");
  const realAppsRoot = (await canonical(applicationsRoot)) ?? applicationsRoot;
  const inTopLevelApplications = dirname(realSource) === realAppsRoot;
  const inTransientUserDir = isPathWithin(downloadsDir, realSource) || isPathWithin(desktopDir, realSource);

  if (!fromReadOnlyVolume && !inTransientUserDir && !inTopLevelApplications) {
    return { shouldPrompt: false, reason: "custom-location" };
  }

  const sourceKind: MacosAppSourceKind = fromReadOnlyVolume
    ? "read-only-volume"
    : inTopLevelApplications
      ? "top-level-applications"
      : "user-transient";

  return {
    shouldPrompt: true,
    sourceBundlePath,
    sourceKind,
    // Only a writable top-level /Applications/<App>.app is moved to Trash after relocation to avoid duplicates.
    shouldTrashSourceAfterRelocate: sourceKind === "top-level-applications",
    targetFamilyDir,
    targetBundlePath,
    targetExecPath,
    fromReadOnlyVolume,
  };
}

export async function readMacosBundleIdentifier(bundlePath: string): Promise<string | undefined> {
  const contentsDir = join(bundlePath, "Contents");
  const contentsStat = await lstat(contentsDir).catch(absent);
  if (!contentsStat || contentsStat.isSymbolicLink() || !contentsStat.isDirectory()) return undefined;
  const plistPath = join(contentsDir, "Info.plist");
  const plistStat = await lstat(plistPath).catch(absent);
  if (!plistStat || plistStat.isSymbolicLink() || !plistStat.isFile()) return undefined;

  try {
    const { stdout } = await exec("plutil", ["-convert", "json", "-o", "-", plistPath], { timeout: 3000 });
    const parsed = JSON.parse(stdout) as { CFBundleIdentifier?: unknown } | null;
    if (typeof parsed?.CFBundleIdentifier === "string" && parsed.CFBundleIdentifier.trim()) {
      return parsed.CFBundleIdentifier.trim();
    }
  } catch {
    // Fallback for XML plists on non-darwin test hosts where plutil is absent.
    const raw = await readFile(plistPath, "utf8").catch(() => "");
    const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/.exec(raw);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

export interface RelocateMacosAppOptions {
  sourceBundlePath: string;
  appName: string;
  expectedBundleId: string;
  execBasename?: string;
  applicationsRoot?: string;
  copyBundle?: (src: string, dst: string) => Promise<void>;
  readBundleId?: (bundlePath: string) => Promise<string | undefined>;
  onRelocated?: (targetExecPath: string) => Promise<void>;
}

export interface RelocateMacosAppResult {
  targetFamilyDir: string;
  targetBundlePath: string;
  targetExecPath: string;
  replacedExisting: boolean;
}

async function defaultCopyBundle(src: string, dst: string): Promise<void> {
  await exec("ditto", [src, dst]);
}

async function verifyTargetOwnershipForReplace(
  targetBundlePath: string,
  expectedBundleId: string,
  readBundleId: (bundlePath: string) => Promise<string | undefined>,
): Promise<boolean> {
  const existingTarget = await lstat(targetBundlePath).catch(absent);
  if (!existingTarget) return false;
  if (existingTarget.isSymbolicLink() || !existingTarget.isDirectory()) {
    throw failedPrecondition(
      `目标位置 ${targetBundlePath} 存在同名符号链接或非应用目录，已拒绝替换并保持原样。`,
    );
  }
  const actualBundleId = await readBundleId(targetBundlePath);
  if (!actualBundleId || actualBundleId !== expectedBundleId) {
    throw failedPrecondition(
      `目标位置 ${targetBundlePath} 属于其他应用或无法确认应用标识（预期 ${expectedBundleId}），已拒绝替换并保持原样。`,
    );
  }
  return true;
}

export async function relocateMacosAppToFamilyDir(
  options: RelocateMacosAppOptions,
): Promise<RelocateMacosAppResult> {
  const appName = options.appName.trim();
  if (!APP_NAME_RE.test(appName)) {
    throw invalidArgument("Invalid macOS application name.");
  }
  const expectedBundleId = options.expectedBundleId?.trim();
  if (!expectedBundleId || !BUNDLE_ID_RE.test(expectedBundleId)) {
    throw invalidArgument("Invalid expected macOS bundle identifier.");
  }
  const sourceBundlePath = resolve(options.sourceBundlePath);
  if (!sourceBundlePath.endsWith(".app")) {
    throw invalidArgument("Source path must be a macOS .app bundle.");
  }
  const sourceStat = await lstat(sourceBundlePath).catch(absent);
  if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw failedPrecondition("Source application bundle does not exist.");
  }

  const applicationsRoot = resolve(options.applicationsRoot ?? "/Applications");
  const appsStat = await lstat(applicationsRoot).catch(absent);
  if (!appsStat || appsStat.isSymbolicLink() || !appsStat.isDirectory()) {
    throw failedPrecondition(`Applications directory is unavailable: ${applicationsRoot}`);
  }
  const realAppsRoot = await realpath(applicationsRoot);

  const familyDir = join(applicationsRoot, MACOS_FAMILY_DIR_NAME);
  await mkdir(familyDir, { recursive: true });
  const familyStat = await lstat(familyDir);
  if (familyStat.isSymbolicLink() || !familyStat.isDirectory()) {
    throw failedPrecondition(`Expected ${familyDir} to be a directory.`);
  }
  const realFamilyDir = await realpath(familyDir);
  if (!isPathWithin(realAppsRoot, realFamilyDir)) {
    throw failedPrecondition("Target Hikoo Applications directory resolves outside Applications.");
  }

  const expectedBundleName = `${appName}.app`;
  const targetBundlePath = join(realFamilyDir, expectedBundleName);
  const execBasename = options.execBasename?.trim() || appName;
  const targetExecPath = join(targetBundlePath, "Contents", "MacOS", execBasename);
  const readBundleId = options.readBundleId ?? readMacosBundleIdentifier;

  // Verify existing target BEFORE copying or checking realpath equality (rejects symlink pointing back to source).
  const targetExistsBeforeCopy = await verifyTargetOwnershipForReplace(
    targetBundlePath,
    expectedBundleId,
    readBundleId,
  );
  const realSource = await realpath(sourceBundlePath);
  if (targetExistsBeforeCopy) {
    const realTarget = await realpath(targetBundlePath);
    if (realSource === realTarget) {
      return {
        targetFamilyDir: realFamilyDir,
        targetBundlePath,
        targetExecPath,
        replacedExisting: false,
      };
    }
  }

  const nonce = randomUUID();
  const stagingPath = join(realFamilyDir, `.${expectedBundleName}.staging-${nonce}`);
  const backupPath = join(realFamilyDir, `.${expectedBundleName}.backup-${nonce}`);
  const copyBundle = options.copyBundle ?? defaultCopyBundle;
  let replacedExisting = false;
  let installedNewTarget = false;

  try {
    await copyBundle(realSource, stagingPath);
    // Re-verify existing target ownership immediately before swap so nothing unrelated is ever replaced.
    const shouldReplace = await verifyTargetOwnershipForReplace(
      targetBundlePath,
      expectedBundleId,
      readBundleId,
    );
    if (shouldReplace) {
      replacedExisting = true;
      await rename(targetBundlePath, backupPath);
      try {
        await rename(stagingPath, targetBundlePath);
        installedNewTarget = true;
      } catch (error) {
        await rename(backupPath, targetBundlePath).catch(() => {});
        throw error;
      }
    } else {
      await rename(stagingPath, targetBundlePath);
      installedNewTarget = true;
    }

    if (options.onRelocated) {
      try {
        await options.onRelocated(targetExecPath);
      } catch (error) {
        if (installedNewTarget) {
          await rename(targetBundlePath, stagingPath).catch(async () => {
            await rm(targetBundlePath, { recursive: true, force: true }).catch(() => {});
          });
          if (replacedExisting) {
            await rename(backupPath, targetBundlePath).catch(() => {});
          }
        }
        throw error;
      }
    }

    if (replacedExisting) {
      await rm(backupPath, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(stagingPath, { recursive: true, force: true }).catch(() => {});
  }

  return {
    targetFamilyDir: realFamilyDir,
    targetBundlePath,
    targetExecPath,
    replacedExisting,
  };
}

interface RelocateDismissalStore {
  dismissed: Record<string, string>;
}

const dismissalFile = (home: string) => join(home, "desktop", "app-location-dismissed.json");

export async function isRelocatePromptDismissed(
  home: string,
  bundleId: string,
  sourceBundlePath: string,
): Promise<boolean> {
  const store = await readJsonFile<RelocateDismissalStore>(dismissalFile(home), { dismissed: {} });
  return store.dismissed?.[bundleId] === sourceBundlePath;
}

export async function dismissRelocatePrompt(
  home: string,
  bundleId: string,
  sourceBundlePath: string,
): Promise<void> {
  const file = dismissalFile(home);
  const store = await readJsonFile<RelocateDismissalStore>(file, { dismissed: {} });
  await writeJsonAtomic(file, {
    dismissed: { ...(store.dismissed ?? {}), [bundleId]: sourceBundlePath },
  });
}
