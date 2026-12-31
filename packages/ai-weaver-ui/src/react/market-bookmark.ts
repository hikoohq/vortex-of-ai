import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import type { MarketCatalogRow, MarketRows } from "./market-model.js";
import type { MarketInstaller, MarketInstallResult, MarketPreview, MarketRelease } from "./market-preview-model.js";

export const bookmarkMarkets = {
  skill: { types: ["skill"], title: "Skill 市场", en: "Skill market" },
  mcp: { types: ["mcp"], title: "MCP 市场", en: "MCP market" },
  secretary: { types: ["secretary_template"], title: "秘书模板市场", en: "Secretary template market" },
  channel: { types: ["channel"], title: "外部渠道市场", en: "External channel market" },
  templates: { types: ["group_template"], title: "项目组模板市场", en: "Group template market" },
  gate: { types: ["provider_preset"], title: "模型供应商市场", en: "Model provider market" },
  harness: { types: ["harness_adapter"], title: "AI 引擎适配器市场", en: "AI engine adapter market" },
  identity: { types: ["identity_template"], title: "身份模板市场", en: "Identity template market" },
} as const;
export type MarketBookmark = keyof typeof bookmarkMarkets;
export interface BookmarkCatalog extends MarketRows<MarketCatalogRow & { content_sha256: string }> {
  catalog_revision: number;
  releases: MarketRelease[];
}
export interface BookmarkClient extends MarketInstaller {
  list(refresh: boolean): Promise<BookmarkCatalog>;
  getPluginState?(pluginId: string): LocalPluginInventoryRow | undefined;
  setPluginEnabled?(pluginId: string, enabled: boolean): Promise<{ id: string; enabled: boolean }>;
}

export interface LocalPluginInventoryRow {
  id: string; name?: string; description?: string; kind?: string;
  source: "installed" | "bundled" | "available"; enabled?: boolean;
  activeVersion?: string; installedVersions?: readonly { version: string }[];
  signatureStatus?: string; publisher?: string; loadError?: string;
}

const nativePluginIdForRow = (item: MarketCatalogRow, expectedType: "channel" | "harness_adapter") =>
  `${expectedType === "channel" ? "hikoo.channel-" : "vortex.adapter."}${item.id.replace(/^(?:channels|harness-adapters)\//, "")}`;

const localPluginSummary = (plugin: LocalPluginInventoryRow) => {
  const en = i18n.get().startsWith("en");
  return [plugin.description?.trim(), plugin.loadError || (plugin.source !== "available" && plugin.enabled === false ? (en ? "Disabled" : "已停用") : "")].filter(Boolean).join(" · ") || (plugin.source === "available" ? (en ? "Built-in (install on demand)" : "内置（按需安装）") : "");
};

const pluginVersion = (plugin: LocalPluginInventoryRow, fallback = "0.0.0") =>
  plugin.activeVersion || plugin.installedVersions?.[0]?.version || fallback;

const pluginStateTags = (plugin: LocalPluginInventoryRow, installed = plugin.source !== "available") =>
  [installed && plugin.enabled === false && "disabled", plugin.loadError && "error"].filter((t): t is string => Boolean(t));

function buildLocalPluginPackage(plugin: LocalPluginInventoryRow, localType: "channel" | "harness_adapter", version: string) {
  const installed = plugin.source !== "available";
  return {
    id: `plugin:${plugin.id}`, version, commit: "local", name: plugin.name || plugin.id, type: localType,
    content_sha256: "", dependency_lock: [], publishedPurpose: localPluginSummary(plugin),
    source: (plugin.publisher === "official" ? "official" : "community") as "official" | "community",
    targets: [{ kind: "plugin", id: plugin.id }],
    pluginRelease: {
      pluginId: plugin.id, version, target: "any", archiveSha256: "",
      ...(installed ? { activeVersion: version } : { action: "install" as const }),
      signatureValid: true, targetCompatible: true,
    },
  };
}

/** Type filters narrow the display. The shell and Market authenticate and authorize each request. */
export function bookmarkMarketClient(bridge: UiBridge, bookmark: MarketBookmark): BookmarkClient {
  const types: readonly string[] = bookmarkMarkets[bookmark].types;
  const localType = bookmark === "channel" ? "channel" : bookmark === "harness" ? "harness_adapter" : undefined;
  const localOnlyIds = new Set<string>();
  const pluginsByNativeId = new Map<string, LocalPluginInventoryRow>();
  const call = <T,>(method: "market.list" | "market.preview" | "market.install", params: Record<string, unknown>): Promise<T> =>
    bridge.invoke<T>(method, params);
  const localPluginFor = (id: string) =>
    localType && localOnlyIds.has(id) ? pluginsByNativeId.get(id.slice(7)) : undefined;
  return {
    async list(refresh) {
      const [catalogRes, inv] = await Promise.all([
        call<BookmarkCatalog>("market.list", { types: [...types], refresh }).catch((error) => ({ error })),
        localType ? bridge.invoke<{ plugins?: readonly LocalPluginInventoryRow[] }>("market.plugin.inventory", { expectedType: localType }).catch(() => ({ plugins: [] })) : undefined,
      ]);
      const plugins = inv?.plugins ?? [];
      if ("error" in catalogRes && plugins.length === 0) throw catalogRes.error;
      const catalog: BookmarkCatalog = "error" in catalogRes ? { catalog_revision: 0, items: [], releases: [] } : catalogRes;
      const items = catalog.items.filter(item => types.includes(item.type)).map(item => ({ ...item }));
      const ids = new Set(items.map(item => item.id));
      const releases = catalog.releases.filter(release => ids.has(release.id));
      localOnlyIds.clear();
      pluginsByNativeId.clear();
      if (localType && plugins.length > 0) {
        const byNative = new Map(items.map(item => [nativePluginIdForRow(item, localType), item]));
        for (const plugin of plugins) {
          pluginsByNativeId.set(plugin.id, plugin);
          const matched = byNative.get(plugin.id);
          const installed = plugin.source !== "available";
          if (matched && installed) {
            if (!matched.local_status) { matched.local_status = "installed"; matched.local_copies = 1; }
            const extraTags = pluginStateTags(plugin, true).filter(tag => !matched.tags?.includes(tag));
            if (extraTags.length > 0) matched.tags = [...(matched.tags ?? []), ...extraTags];
            continue;
          }
          const id = `plugin:${plugin.id}`, version = pluginVersion(plugin);
          const tags = [installed ? "bundled" : "available", ...pluginStateTags(plugin, installed)];
          localOnlyIds.add(id);
          items.push({
            id, version, commit_sha: "local", content_sha256: "", type: localType, name: plugin.name || plugin.id,
            summary: localPluginSummary(plugin), source: plugin.publisher === "official" ? "official" : "community",
            owner_github: plugin.publisher === "official" ? "hikoo" : undefined, tags, ...(installed ? { local_status: "installed" as const, local_copies: 1 } : {}),
          });
          releases.push({ id, version, commit_sha: "local", content_sha256: "" });
        }
      }
      return { ...catalog, items, releases };
    },
    preview: async (request) => {
      let plugin = localPluginFor(request.id);
      if (!plugin || !localType) return call<MarketPreview>("market.preview", { ...request });
      const inv = await bridge.invoke<{ plugins?: readonly LocalPluginInventoryRow[] }>("market.plugin.inventory", { expectedType: localType }).catch(() => undefined);
      const fresh = inv?.plugins?.find(p => p.id === plugin!.id);
      if (fresh) { plugin = fresh; pluginsByNativeId.set(plugin.id, fresh); }
      const version = pluginVersion(plugin, request.version);
      const target = buildLocalPluginPackage(plugin, localType, version);
      return {
        pin: { id: request.id, version, commit: "local" }, catalog_revision: 0, previewId: `local:${plugin.id}`,
        ready: true, packages: [target], target, gateways: [], harnesses: [], reviews: [], issues: [],
        changes: plugin.source !== "available" ? [] : [{ packageId: request.id, target: { kind: "plugin", id: plugin.id }, action: "create", fields: [], confirmed: true }],
      };
    },
    install: async (request) => {
      const plugin = localPluginFor(request.id);
      if (!plugin || !localType) return call<MarketInstallResult>("market.install", { ...request });
      await bridge.invoke<{ id: string; installed: true }>("market.plugin.installBundled", { pluginId: plugin.id, expectedType: localType });
      const version = pluginVersion(plugin, request.version);
      const updated: LocalPluginInventoryRow = { ...plugin, source: "installed", enabled: true, activeVersion: version };
      pluginsByNativeId.set(plugin.id, updated);
      const target = buildLocalPluginPackage(updated, localType, version);
      return { ok: true, target, packages: [target] };
    },
    ...(localType ? {
      getPluginState: (pluginId: string) => pluginsByNativeId.get(pluginId),
      setPluginEnabled: async (pluginId: string, enabled: boolean) => {
        const res = await bridge.invoke<{ id: string; enabled: boolean }>("market.plugin.setEnabled", { pluginId, expectedType: localType, enabled });
        const existing = pluginsByNativeId.get(pluginId);
        if (existing) pluginsByNativeId.set(pluginId, { ...existing, enabled: res.enabled });
        return res;
      },
    } : {}),
  };
}
