import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, invalidArgument, type HarnessNativeAssets, type HarnessSkillMaterial, type NativeMcpAsset, type NativePluginAsset, type NativeSkillAsset } from "@hikoo-core/ai-law-contracts";
import { parseJsonc } from "./config-edit.js";
import { KeyedSerialQueue } from "./storage.js";

const absent = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
};
const entries = (root: string) => readdir(root, { withFileTypes: true }).catch(error => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
  throw error;
});

export async function scanNativeSkills(root: string, origin: NativeSkillAsset["origin"] = "native"): Promise<NativeSkillAsset[]> {
  const assets: NativeSkillAsset[] = [];
  for (const entry of await entries(root)) {
    if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const sourcePath = join(root, entry.name);
    if ((await stat(join(sourcePath, "SKILL.md")).catch(error => {
      if (error.code !== "ENOTDIR") return absent(error);
    }))?.isFile()) assets.push({ name: entry.name, sourcePath, origin });
  }
  return assets;
}

export async function scanNativePluginSkills(root: string): Promise<NativeSkillAsset[]> {
  const assets: NativeSkillAsset[] = [];
  for (const entry of await entries(root)) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(root, entry.name);
    assets.push(...(entry.name === "skills" ? await scanNativeSkills(path, "plugin") : await scanNativePluginSkills(path)));
  }
  return assets;
}

export async function scanNativePlugins(root: string): Promise<NativePluginAsset[]> {
  return (await entries(root)).filter(entry => !entry.name.startsWith(".")).map(({ name }) =>
    ({ name, sourcePath: join(root, name), scope: "native-only" }));
}

export function nativeMcpEntries(sourcePath: string, value: unknown): NativeMcpAsset[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([name, config]) =>
    !/^hikoo-/i.test(name) && config && typeof config === "object" && !Array.isArray(config) && config.enabled !== false
      ? [{ name, sourcePath, config }] : []);
}

export async function readNativeMcpFile(
  sourcePath: string,
  keys: readonly string[] = ["mcpServers"],
  format?: "jsonc",
): Promise<{ mcps: NativeMcpAsset[]; warning?: string }> {
  let raw: string;
  try {
    raw = await readFile(sourcePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { mcps: [] };
    return { mcps: [], warning: `Could not read ${sourcePath}: ${code ?? "error"}` };
  }
  if (!raw.trim()) return { mcps: [] };
  try {
    const doc = format === "jsonc" ? parseJsonc(raw) : JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { mcps: [] };
    const record = doc as Record<string, unknown>;
    const mcps: NativeMcpAsset[] = [];
    for (const key of keys) {
      mcps.push(...nativeMcpEntries(sourcePath, record[key]));
    }
    return { mcps };
  } catch {
    return { mcps: [], warning: `Invalid JSON in ${sourcePath}` };
  }
}

export async function discoverStandardNativeAssets(options: {
  skillDirs?: readonly string[];
  mcpFiles?: readonly (string | { path: string; keys?: readonly string[]; format?: "jsonc" })[];
  pluginDirs?: readonly string[];
}): Promise<HarnessNativeAssets> {
  const skills: NativeSkillAsset[] = [];
  const mcps: NativeMcpAsset[] = [];
  const plugins: NativePluginAsset[] = [];
  const warnings: string[] = [];
  const seenSkills = new Set<string>();
  const seenMcps = new Set<string>();
  const seenPlugins = new Set<string>();

  for (const dir of new Set((options.skillDirs ?? []).map(p => resolve(p)))) {
    for (const skill of await scanNativeSkills(dir, "native")) {
      if (seenSkills.has(skill.name)) continue;
      seenSkills.add(skill.name);
      skills.push(skill);
    }
  }
  for (const dir of new Set((options.pluginDirs ?? []).map(p => resolve(p)))) {
    for (const plugin of await scanNativePlugins(dir)) {
      if (seenPlugins.has(plugin.name)) continue;
      seenPlugins.add(plugin.name);
      plugins.push(plugin);
    }
    for (const skill of await scanNativePluginSkills(dir)) {
      if (seenSkills.has(skill.name)) continue;
      seenSkills.add(skill.name);
      skills.push(skill);
    }
  }
  const unreadableMcpSources: string[] = [];
  const seenMcpFiles = new Set<string>();
  for (const spec of options.mcpFiles ?? []) {
    const filePath = resolve(typeof spec === "string" ? spec : spec.path);
    if (seenMcpFiles.has(filePath)) continue;
    seenMcpFiles.add(filePath);
    const { keys, format } = typeof spec === "string" ? {} : spec;
    const result = await readNativeMcpFile(filePath, keys, format);
    if (result.warning) {
      warnings.push(result.warning);
      unreadableMcpSources.push(filePath);
    }
    for (const mcp of result.mcps) {
      if (seenMcps.has(mcp.name)) continue;
      seenMcps.add(mcp.name);
      mcps.push(mcp);
    }
  }
  return { skills, mcps, plugins, ...(warnings.length ? { warnings, unreadableMcpSources } : {}) };
}

export async function syncNativeExtensionLinks(
  nativeDir: string, harnessDir: string, names: readonly string[], enabled: boolean, subdirs: readonly string[] = [],
) {
  if (!isAbsolute(nativeDir) || !isAbsolute(harnessDir)) throw invalidArgument("Native extension paths must be absolute.");
  if (resolve(nativeDir) === resolve(harnessDir, ...subdirs)) return;
  if (enabled) await mkdir(harnessDir, { recursive: true, mode: 0o700 });
  const root = await lstat(harnessDir).catch(absent);
  if (!root) return;
  if (!root.isDirectory()) throw invalidArgument("Expected a local Harness directory.");
  let targetDir = harnessDir;
  for (const part of subdirs) {
    targetDir = join(targetDir, part);
    if (enabled) await mkdir(targetDir, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const info = await lstat(targetDir).catch(absent);
    if (!info) return;
    if (!info.isDirectory()) throw invalidArgument("Expected a local native extension directory.");
  }
  for (const name of names) {
    const source = join(nativeDir, name), target = join(targetDir, name);
    const existing = await lstat(target).catch(absent);
    if (!enabled) {
      if (!existing?.isSymbolicLink()) continue;
      const link = await readlink(target).catch(absent);
      if (link && resolve(dirname(target), link) === resolve(source)) await unlink(target).catch(absent);
    } else if (!existing) {
      const info = await stat(source).catch(absent);
      if (info) await symlink(source, target, info.isDirectory() ? directoryLinkType(process.platform) : "file");
    }
  }
}

type MountMode = "link" | "copy";
const directoryLinkType = (platform: NodeJS.Platform) => platform === "win32" ? "junction" : "dir";
const junctionFallback = new Set(["EPERM", "EACCES", "ENOSYS", "EXDEV", "EINVAL", "ENOTSUP", "UNKNOWN"]);

async function copySkill(source: string, target: string) {
  await cp(source, target, { recursive: true, force: false, errorOnExist: true, filter: async path => {
    const info = await lstat(path);
    if (!info.isFile() && !info.isDirectory()) throw invalidArgument("Native Harness skill contains an unsupported file.");
    return true;
  } });
}

export async function mountSkillDirectory(sourceDir: string, targetPath: string, options: {
  platform?: NodeJS.Platform;
} = {}): Promise<MountMode> {
  const { platform = process.platform } = options;
  const source = platform === "win32" ? resolve(sourceDir) : sourceDir;
  try {
    await symlink(source, targetPath, directoryLinkType(platform));
    return "link";
  } catch (error) {
    if (platform !== "win32" || !junctionFallback.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  await mkdir(targetPath, { mode: 0o700 });
  try {
    if (!(await lstat(source)).isDirectory()) throw invalidArgument("Expected a frozen Harness skill directory.");
    for (const name of await readdir(source)) await copySkill(join(source, name), join(targetPath, name));
    return "copy";
  } catch (error) {
    await removeMountedSkillDirectory(targetPath, "copy");
    throw error;
  }
}

export async function removeMountedSkillDirectory(targetPath: string, mode?: MountMode): Promise<void> {
  const info = await lstat(targetPath).catch(absent);
  if (info?.isSymbolicLink()) await unlink(targetPath).catch(absent);
  else if (mode === "copy" && info?.isDirectory()) await rm(targetPath, { recursive: true, force: true });
}

const mountedSkills = new Map<string, { snapshot: string; staging: string; mode: MountMode; users: number }>();
const skillQueue = new KeyedSerialQueue();
const stagingPrefix = ".hikoo-mount-", copyMarker = ".hikoo-copy.json";
const linkDestination = async (path: string) => {
  const link = await readlink(path).catch(absent);
  return link && resolve(dirname(path), link);
};

async function sameSkillFiles(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([readdir(left), readdir(right)]);
  if (a.length !== b.length) return false;
  const names = new Set(b);
  for (const name of a) {
    if (!names.has(name)) return false;
    const first = join(left, name), second = join(right, name);
    const [x, y] = await Promise.all([lstat(first), lstat(second)]);
    if (x.isDirectory() && y.isDirectory()) {
      if (!await sameSkillFiles(first, second)) return false;
    } else if (x.isFile() && y.isFile() && x.size === y.size && (x.mode & 0o111) === (y.mode & 0o111)) {
      const [one, two] = await Promise.all([readFile(first), readFile(second)]);
      if (!one.equals(two)) return false;
    } else return false;
  }
  return true;
}

async function recoverSkillMount(root: string, name: string, path: string, info: Awaited<ReturnType<typeof lstat>>) {
  if (info.isSymbolicLink()) {
    const destination = await linkDestination(path);
    if (!destination || basename(destination) !== name) return false;
    const staging = dirname(destination);
    if (dirname(staging) !== root || !basename(staging).startsWith(stagingPrefix) ||
      !(await lstat(staging).catch(absent))?.isDirectory()) return false;
    await removeMountedSkillDirectory(path);
    await rm(staging, { recursive: true, force: true });
    return true;
  }
  if (!info.isDirectory()) return false;
  for (const entry of await entries(root)) {
    if (!entry.isDirectory() || !entry.name.startsWith(stagingPrefix)) continue;
    const staging = join(root, entry.name);
    const marker = await readFile(join(staging, copyMarker), "utf8").catch(absent);
    if (marker !== JSON.stringify(name) || !await sameSkillFiles(path, join(staging, name)).catch(absent)) continue;
    await removeMountedSkillDirectory(path, "copy");
    await rm(staging, { recursive: true, force: true });
    return true;
  }
  return false;
}

async function isMountedSkill(path: string, info: Awaited<ReturnType<typeof lstat>> | undefined, active: {
  snapshot: string; mode: MountMode;
}) {
  if (active.mode === "link") return info?.isSymbolicLink() && await linkDestination(path) === resolve(active.snapshot);
  return info?.isDirectory() && await sameSkillFiles(path, active.snapshot).catch(absent);
}

/** Exposes session skills through a stable native mount shared by equivalent frozen inputs. */
export async function mountHarnessSkills(directory: string, skills: readonly HarnessSkillMaterial[] = []) {
  const acquired: string[] = [];
  const cleanup = async () => {
    await Promise.all(acquired.splice(0).map(path => skillQueue.run(path, async () => {
      const active = mountedSkills.get(path);
      if (!active || --active.users > 0) return;
      mountedSkills.delete(path);
      const info = await lstat(path).catch(absent);
      if (await isMountedSkill(path, info, active)) await removeMountedSkillDirectory(path, active.mode);
      await rm(active.staging, { recursive: true, force: true });
    })));
  };
  try {
    if (!skills.length) return cleanup;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw invalidArgument("Expected a local Harness skills directory.");
    const root = await realpath(directory);
    for (const { name, dirPath } of skills) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
        throw invalidArgument("Invalid native Harness skill name.");
      const source = await realpath(dirPath);
      const path = join(root, name);
      await skillQueue.run(path, async () => {
        const active = mountedSkills.get(path);
        let info = await lstat(path).catch(absent);
        if (!active && info && await recoverSkillMount(root, name, path, info)) info = undefined;
        if (!active && info && await realpath(path).catch(absent) === source) return;
        if (active && await isMountedSkill(path, info, active) && await sameSkillFiles(active.snapshot, source)) {
          active.users++;
        } else if (info || active) {
          throw failedPrecondition("A native Harness skill already uses the requested name.", { name });
        } else {
          const staging = await mkdtemp(join(root, stagingPrefix));
          const snapshot = join(staging, name);
          try {
            await copySkill(source, snapshot);
            const mode = await mountSkillDirectory(snapshot, path);
            if (mode === "copy") {
              await writeFile(join(staging, copyMarker), JSON.stringify(name), { mode: 0o600 }).catch(async error => {
                await removeMountedSkillDirectory(path, mode);
                throw error;
              });
            }
            mountedSkills.set(path, { staging, snapshot, mode, users: 1 });
          } catch (error) {
            await rm(staging, { recursive: true, force: true });
            throw error;
          }
        }
        acquired.push(path);
      });
    }
    return cleanup;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}
