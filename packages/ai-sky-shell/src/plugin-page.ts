import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { CHANNEL_PROVIDER_CAPABILITY, forbidden, invalidArgument, isValidPluginId, type OfficialPrivilege, type PluginManifest, type PluginStatus,
  type RpcCallContext, type CapabilityDeclaration } from "@hikoo-core/ai-law-contracts";
import { isPathWithin, pluginUiMountKey } from "@hikoo-core/ai-tide-core";
import type { PluginVerifyParams, ThroneClient } from "@hikoo-core/ai-throne-runtime";

type MaybePromise<T> = T | Promise<T>;
export interface SkyThrone {
  onEvent?: ThroneClient["onEvent"];
  onRequest?: ThroneClient["onRequest"];
  listPlugins(): MaybePromise<PluginStatus[]>;
  listCapabilities(): MaybePromise<CapabilityDeclaration[]>;
  getPluginManifest(id: string): MaybePromise<PluginManifest | undefined>;
  getPluginDescriptor?(id: string): MaybePromise<{ manifest: PluginManifest; baseDir: string; releaseSha256?: string } | undefined>;
  getPluginBaseDir(id: string): MaybePromise<string | undefined>;
  getPluginInventory?: ThroneClient["getPluginInventory"];
  syncPluginHotUpdateManifest?: ThroneClient["syncPluginHotUpdateManifest"];
  stagePluginHotUpdate?: ThroneClient["stagePluginHotUpdate"];
  discardStagedPluginHotUpdate?: ThroneClient["discardStagedPluginHotUpdate"];
  checkPluginSwitchAdmission?: ThroneClient["checkPluginSwitchAdmission"];
  updatePluginHotUpdateUiActivity?: ThroneClient["updatePluginHotUpdateUiActivity"];
  commitPluginHotUpdate?: ThroneClient["commitPluginHotUpdate"];
  applyWithdrawnPluginRollback?: ThroneClient["applyWithdrawnPluginRollback"];
  reportPluginUiHealth?: ThroneClient["reportPluginUiHealth"];
  getPluginHotUpdateDaemonState?: ThroneClient["getPluginHotUpdateDaemonState"];
  getThinShellInfo?: ThroneClient["getThinShellInfo"];
  verifyPluginRelease?: ThroneClient["verifyPluginRelease"];
  installPlugin?: ThroneClient["installPlugin"];
  setPluginEnabled?: ThroneClient["setPluginEnabled"];
  uninstallPlugin?: ThroneClient["uninstallPlugin"];
  installBundledPlugin?: ThroneClient["installBundledPlugin"];
  rollbackPlugin?: ThroneClient["rollbackPlugin"];
  trustPublisher?: ThroneClient["trustPublisher"];
  untrustPublisher?: ThroneClient["untrustPublisher"];
  reviewMarketPublisher?: ThroneClient["reviewMarketPublisher"];
  confirmMarketPublisher?: ThroneClient["confirmMarketPublisher"];
  uninstallCommunityPlugin?: ThroneClient["uninstallCommunityPlugin"];
  call(id: string, method: string, params: Record<string, unknown>, context: RpcCallContext): Promise<unknown>;
  callCapability(capability: string, method: string, params: Record<string, unknown>, id: string | undefined, context: RpcCallContext): Promise<unknown>;
}

export interface PluginPage {
  id: string;
  version: string;
  mountKey: string;
  root: string;
  url: string;
  title: string;
  modes?: ("standalone" | "embedded")[];
  privileges?: PluginManifest["privileges"];
}

type PluginDescriptor = { manifest: PluginManifest; baseDir?: string; releaseSha256?: string };
interface ActivePlugin {
  descriptor: Promise<PluginDescriptor | undefined>;
  page?: Promise<PluginPage | undefined>;
}

const activePlugins = new WeakMap<SkyThrone, Map<string, ActivePlugin>>();

async function describePlugin(throne: SkyThrone, id: string): Promise<PluginDescriptor | undefined> {
  const descriptor = await throne.getPluginDescriptor?.(id);
  if (descriptor) return descriptor;
  const manifest = await throne.getPluginManifest(id);
  if (!manifest) return;
  return { manifest, baseDir: manifest.ui ? await throne.getPluginBaseDir(id) : undefined };
}

function activePlugin(throne: SkyThrone, id: string): ActivePlugin {
  let active = activePlugins.get(throne);
  if (!active) activePlugins.set(throne, active = new Map());
  const existing = active.get(id);
  if (existing) return existing;
  const entry: ActivePlugin = { descriptor: describePlugin(throne, id) };
  active.set(id, entry);
  const discard = () => { if (active.get(id) === entry) active.delete(id); };
  void entry.descriptor.then((descriptor) => { if (!descriptor) discard(); }, discard);
  return entry;
}

export function invalidatePluginPages(throne: SkyThrone, id?: string): void {
  if (id) activePlugins.get(throne)?.delete(id);
  else activePlugins.get(throne)?.clear();
}

function loadPage(entry: ActivePlugin, id: string): Promise<PluginPage | undefined> {
  if (entry.page) return entry.page;
  const pending = entry.descriptor.then((descriptor) => resolvePluginPage(id, descriptor));
  entry.page = pending;
  void pending.catch(() => { entry.page = undefined; });
  return pending;
}

export function pluginPage(throne: SkyThrone, id: string): Promise<PluginPage | undefined> {
  return loadPage(activePlugin(throne, id), id);
}

/** Find the active plugin ID providing a capability from a pre-fetched plugin list. */
export function findCapabilityPluginId(
  plugins: PluginStatus[] | undefined,
  capability: string,
  requiredPrivilege?: OfficialPrivilege,
): string | undefined {
  if (!Array.isArray(plugins)) return undefined;
  for (const plugin of plugins) {
    if (!plugin?.capabilities?.some((c) => c.name === capability)) continue;
    if (requiredPrivilege && !plugin.privileges?.includes(requiredPrivilege)) continue;
    return plugin.id;
  }
  return undefined;
}

/** Resolve the active plugin ID providing a capability (optionally requiring a daemon-verified privilege). */
export async function capabilityPluginId(
  throne: SkyThrone,
  capability: string,
  requiredPrivilege?: OfficialPrivilege,
): Promise<string | undefined> {
  return findCapabilityPluginId(await throne.listPlugins?.(), capability, requiredPrivilege);
}

/** Resolve the embedded UI page for the plugin providing a capability. */
export async function capabilityPluginPage(
  throne: SkyThrone,
  capability: string,
  requiredPrivilege?: OfficialPrivilege,
): Promise<PluginPage | undefined> {
  const id = await capabilityPluginId(throne, capability, requiredPrivilege);
  return id ? pluginPage(throne, id) : undefined;
}

async function resolvePluginPage(id: string, descriptor?: PluginDescriptor): Promise<PluginPage | undefined> {
  const manifest = descriptor?.manifest;
  if (!manifest?.ui) return;
  if (!isValidPluginId(id) || id === "app" || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(manifest.version)) {
    throw invalidArgument("Invalid plugin UI identity.");
  }
  const base = descriptor?.baseDir;
  if (!base) return;
  const segments = manifest.ui.entry.split("/");
  if (segments.length < 2 || segments.some((s) => !s || s === "." || s === ".." || /[\\:\x00]/.test(s))) {
    throw invalidArgument("Plugin UI entry must be in a public subdirectory.");
  }
  const bundle = await realpath(base);
  const root = await realpath(join(bundle, segments[0]));
  const target = await realpath(join(root, ...segments.slice(1)));
  if (root === bundle || !isPathWithin(bundle, root) || !isPathWithin(root, target)) throw forbidden("Invalid plugin UI root.");
  const mountKey = pluginUiMountKey(manifest.version, root, descriptor?.releaseSha256);
  const path = [mountKey, ...segments.slice(1)].map(encodeURIComponent).join("/");
  return { id, version: manifest.version, mountKey, root, url: "vortex://" + id + "/" + path,
    title: manifest.ui.title ?? manifest.name, modes: manifest.ui.modes, privileges: manifest.privileges };
}

export async function listPluginTools(throne: SkyThrone) {
  const plugins = await throne.listPlugins();
  const entries = await Promise.all(plugins.map(async ({ id }) => {
    const entry = activePlugin(throne, id);
    const manifest = (await entry.descriptor)?.manifest;
    if (!manifest?.ui || manifest.capabilities?.some((capability) => capability.name === CHANNEL_PROVIDER_CAPABILITY))
      return null;
    const modes = manifest.ui.modes ?? ["standalone"];
    let embeddedUrl: string | undefined;
    if (modes.includes("embedded")) {
      try {
        const page = await loadPage(entry, id);
        if (page) embeddedUrl = `${page.url}#embedded`;
      } catch {
        // Skip invalid UI entry when listing.
      }
    }
    return {
      id: manifest.id,
      title: manifest.ui.title ?? manifest.name,
      version: manifest.version,
      description: manifest.description ?? "",
      capabilities: (manifest.capabilities ?? []).map((c) => c.name),
      modes,
      ...(embeddedUrl ? { embeddedUrl } : {}),
    };
  }));
  return entries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
}

type PluginManagementRoute = (throne: SkyThrone, params: Record<string, unknown>, locale: string) => unknown;
export const pluginManagementRoutes: ReadonlyMap<string, PluginManagementRoute> = new Map<string, PluginManagementRoute>([
  ["throne.plugins.inventory", (throne, _params, locale) => throne.getPluginInventory?.(locale)],
  ["throne.plugins.verify", (throne, params) => throne.verifyPluginRelease?.(params as PluginVerifyParams)],
  ["throne.plugins.install", (throne, params) => {
    const release = params as Parameters<ThroneClient["installPlugin"]>[0];
    const source = typeof release.source === "string" ? release.source.trim() : "";
    return throne.installPlugin?.({ ...release, source });
  }],
  ["throne.plugins.rollback", (throne, params) =>
    throne.rollbackPlugin?.(params as Parameters<ThroneClient["rollbackPlugin"]>[0])],
  ["throne.plugins.setEnabled", (throne, params) =>
    throne.setPluginEnabled?.(params as Parameters<ThroneClient["setPluginEnabled"]>[0])],
  ["throne.plugins.uninstall", (throne, params) =>
    throne.uninstallPlugin?.(params as Parameters<ThroneClient["uninstallPlugin"]>[0])],
  ["throne.plugins.installBundled", (throne, params) =>
    throne.installBundledPlugin?.(params as Parameters<ThroneClient["installBundledPlugin"]>[0])],
  ["throne.plugins.trust", (throne, params) =>
    throne.trustPublisher?.(params as Parameters<ThroneClient["trustPublisher"]>[0])],
  ["throne.plugins.untrust", (throne, params) =>
    throne.untrustPublisher?.(params as Parameters<ThroneClient["untrustPublisher"]>[0])],
]);
