import { accessSync, constants, statSync } from "node:fs";
import { posix } from "node:path";

const mainExecutable = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/;
const helperExecutable = /^(.*\.app)\/Contents\/Frameworks\/([^/]+) Helper\.app\/Contents\/MacOS\/\2 Helper$/;

type MacExecutableOptions = {
  platform?: NodeJS.Platform;
  isExecutable?: (path: string) => boolean;
};

function canExecute(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOuterMacAppBundlePath(targetPath: string): string | undefined {
  const bundle = /^(.*\.app)(?:\/Contents(?:\/.*)?|\/?)$/.exec(targetPath)?.[1];
  return bundle && (/^(.*\.app)\/Contents\/Frameworks\/[^/]+\.app$/.exec(bundle)?.[1] ?? bundle);
}

export function resolveElectronNodeExecPath(
  execPath = process.execPath,
  { platform = process.platform, isExecutable = canExecute }: MacExecutableOptions = {},
): string {
  if (platform !== "darwin" || helperExecutable.test(execPath)) return execPath;
  const match = mainExecutable.exec(execPath);
  if (!match) return execPath;
  const [, bundle, executable] = match;
  for (const name of new Set([executable, posix.basename(bundle, ".app")])) {
    const helper = name + " Helper";
    const candidate = posix.join(bundle, "Contents", "Frameworks", helper + ".app", "Contents", "MacOS", helper);
    if (isExecutable(candidate)) return candidate;
  }
  return execPath;
}

export function resolveMacMainAppExecPath(
  execPath = process.execPath,
  { platform = process.platform, isExecutable = canExecute }: MacExecutableOptions = {},
): string {
  if (platform !== "darwin") return execPath;
  const match = helperExecutable.exec(execPath);
  if (!match) return execPath;
  const [, bundle, name] = match;
  const candidate = posix.join(bundle, "Contents", "MacOS", name);
  return isExecutable(candidate) ? candidate : execPath;
}
