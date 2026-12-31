import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isPathWithin } from "./storage.js";

export function publicUiPathSegments(path: string) {
  const segments = path.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === ".." ||
    /[\\:\x00-\x1f]/.test(segment))) return;
  return segments;
}

export function pluginUiMountKey(version: string, root: string, releaseSha256?: string) {
  const hash = createHash("sha256").update(root);
  if (releaseSha256) hash.update("\0").update(releaseSha256);
  return version + "+" + hash.digest("hex").slice(0, releaseSha256 ? 16 : 8);
}

export async function resolvePluginUiFiles(baseDir: string, entry: string, version: string, releaseSha256?: string) {
  const segments = publicUiPathSegments(entry);
  if (segments?.[0] !== "ui" || segments.length < 2) return;
  const root = join(await realpath(baseDir), "ui");
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) return;
  const mountKey = pluginUiMountKey(version, root, releaseSha256);
  return { root, mountKey, entry: segments.slice(1) };
}

export async function openPublicUiFile(root: string, segments: string[]) {
  if (!segments.length || segments.some(segment => publicUiPathSegments(segment)?.length !== 1)) return;
  const path = join(root, ...segments);
  if (!isPathWithin(root, path) || await realpath(path) !== path) return;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (info.isFile() && info.dev === current.dev && info.ino === current.ino && await realpath(path) === path) return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
}
