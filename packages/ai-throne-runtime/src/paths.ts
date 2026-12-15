import { join, resolve } from "node:path";
import { ensureDir } from "@hikoo-core/ai-tide-core";

export interface PluginDirectories {
  readonly dataDir: string;
  readonly configDir: string;
  readonly cacheDir: string;
}

export interface ThroneLayout {
  readonly rootDir: string;
  readonly pluginsDir: string;
  readonly stateFile: string;
  pluginDirs(pluginId: string): PluginDirectories;
  ensurePluginDirs(pluginId: string): Promise<PluginDirectories>;
}

export function createThroneLayout(rootDir: string): ThroneLayout {
  const root = resolve(rootDir);
  const pluginsDir = join(root, "plugins");
  const stateFile = join(root, "throne-state.json");

  function pluginDirs(pluginId: string): PluginDirectories {
    return {
      dataDir: join(root, "data", pluginId),
      configDir: join(root, "config", pluginId),
      cacheDir: join(root, "cache", pluginId),
    };
  }

  async function ensurePluginDirs(pluginId: string): Promise<PluginDirectories> {
    const dirs = pluginDirs(pluginId);
    await Promise.all([
      ensureDir(dirs.dataDir),
      ensureDir(dirs.configDir),
      ensureDir(dirs.cacheDir),
    ]);
    return dirs;
  }

  return {
    rootDir: root,
    pluginsDir,
    stateFile,
    pluginDirs,
    ensurePluginDirs,
  };
}
