import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { failedPrecondition, forbidden, invalidArgument, notFound } from "@hikoo-core/ai-law-contracts";

export function workspaceRelativePath(value: unknown, allowRoot = false): string {
  if (allowRoot && (value === undefined || value === "")) return "";
  if (typeof value !== "string" || !value || isAbsolute(value) || win32.isAbsolute(value) ||
      /^[a-z]:/i.test(value) || /[\\\x00-\x1f\x7f-\x9f]/.test(value) ||
      value.split("/").some(part => !part || part === "." || part === ".." ||
        (process.platform === "win32" && (/[:<>|"?*]/.test(part) || /[ .]$/.test(part))))) {
    throw invalidArgument("Expected a normalized workspace-relative path.");
  }
  return value;
}

export async function inspectWorkspacePath(root: string, value: unknown, allowRoot = false) {
  const relativePath = workspaceRelativePath(value, allowRoot);
  const identity: string[] = [];
  const actualSegments: string[] = [];
  const unsafePath = () => forbidden("Workspace path crosses a link, volume or unsupported file type.", { relativePath });
  let path = root;
  try {
    let info = await lstat(root);
    const device = info.dev;
    if (!info.isDirectory() || await realpath(root) !== root) throw forbidden("Workspace root changed.");
    identity.push(`${device}:${info.ino}`);
    const segments = relativePath ? relativePath.split("/") : [];
    for (const [index, part] of segments.entries()) {
      const candidate = join(path, part);
      info = await lstat(candidate);
      if (info.dev !== device || info.isSymbolicLink() ||
          (!info.isDirectory() && (index !== segments.length - 1 || !info.isFile()))) {
        throw unsafePath();
      }
      const resolved = await realpath(candidate), actualPart = basename(resolved);
      if (dirname(resolved) !== path || actualPart.toLowerCase() !== part.toLowerCase()) throw unsafePath();
      if (resolved !== candidate) {
        const actual = await lstat(resolved);
        if (actual.dev !== device || actual.ino !== info.ino || actual.isSymbolicLink()) throw unsafePath();
      }
      path = resolved;
      actualSegments.push(actualPart);
      identity.push(`${info.dev}:${info.ino}`);
    }
    return { root, path, relativePath: actualSegments.join("/"), info, identity: identity.join("/") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR")
      throw notFound("Workspace path not found.", { relativePath });
    throw error;
  }
}

export async function verifyWorkspacePath(root: string, relativePath: string, identity: string) {
  const current = await inspectWorkspacePath(root, relativePath, true);
  if (current.identity !== identity)
    throw failedPrecondition("Workspace path changed before the operation.", { relativePath });
  return current;
}
