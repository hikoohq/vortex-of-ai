import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, invalidArgument, type HarnessNativeAssets, type HarnessSkillMaterial, type NativeMcpAsset, type NativePluginAsset, type NativeSkillAsset } from "@hikoo-core/ai-law-contracts";
import { KeyedSerialQueue } from "./storage.js";

const absent = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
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
    const doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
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
  mcpFiles?: readonly (string | { path: string; keys?: readonly string[] })[];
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
  const seenMcpFiles = new Set<string>();
  for (const spec of options.mcpFiles ?? []) {
    const filePath = resolve(typeof spec === "string" ? spec : spec.path);
    if (seenMcpFiles.has(filePath)) continue;
    seenMcpFiles.add(filePath);
    const keys = typeof spec === "string" ? ["mcpServers"] : (spec.keys ?? ["mcpServers"]);
    const result = await readNativeMcpFile(filePath, keys);
    if (result.warning) warnings.push(result.warning);
    for (const mcp of result.mcps) {
      if (seenMcps.has(mcp.name)) continue;
      seenMcps.add(mcp.name);
      mcps.push(mcp);
    }
  }
  return { skills, mcps, plugins, ...(warnings.length ? { warnings } : {}) };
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
      if (info) await symlink(source, target, info.isDirectory() ? "dir" : "file");
    }
  }
}

const mountedSkills = new Map<string, { snapshot: string; staging: string; users: number }>();
const skillQueue = new KeyedSerialQueue();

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

/** Exposes session skills through a stable native mount shared by equivalent frozen inputs. */
export async function mountHarnessSkills(directory: string, skills: readonly HarnessSkillMaterial[] = []) {
  const acquired: string[] = [];
  const cleanup = async () => {
    for (const path of acquired.splice(0)) {
      await skillQueue.run(path, async () => {
        const active = mountedSkills.get(path);
        if (!active || --active.users > 0) return;
        mountedSkills.delete(path);
        const info = await lstat(path).catch(absent);
        if (info?.isSymbolicLink() && await readlink(path).catch(absent) === active.snapshot)
          await unlink(path).catch(absent);
        await rm(active.staging, { recursive: true, force: true });
      });
    }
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
        // Clean up orphaned `.hikoo-mount-*` symlinks left behind by a previous crashed process.
        if (!active && info?.isSymbolicLink()) {
          const linkTarget = await readlink(path).catch(absent);
          const resolvedTarget = linkTarget ? resolve(dirname(path), linkTarget) : undefined;
          const stalePrefix = join(root, ".hikoo-mount-");
          if (resolvedTarget && resolvedTarget.startsWith(stalePrefix)) {
            await unlink(path).catch(absent);
            const staleStaging = dirname(resolvedTarget);
            if (staleStaging.startsWith(stalePrefix)) await rm(staleStaging, { recursive: true, force: true }).catch(() => undefined);
            info = undefined;
          }
        }
        const existing = info ? await realpath(path).catch(absent) : undefined;
        if (active && existing === active.snapshot && await sameSkillFiles(active.snapshot, source)) {
          active.users++;
        } else if (existing === source && !active) {
          return;
        } else if (info || active) {
          throw failedPrecondition("A native Harness skill already uses the requested name.", { name });
        } else {
          const staging = await mkdtemp(join(root, ".hikoo-mount-"));
          const snapshot = join(staging, name);
          try {
            await cp(source, snapshot, {
              recursive: true,
              filter: async path => {
                const info = await lstat(path);
                if (!info.isFile() && !info.isDirectory())
                  throw invalidArgument("Native Harness skill contains an unsupported file.", { name });
                return true;
              },
            });
            await symlink(snapshot, path, "dir");
          } catch (error) {
            await rm(staging, { recursive: true, force: true });
            throw error;
          }
          mountedSkills.set(path, { staging, snapshot, users: 1 });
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
