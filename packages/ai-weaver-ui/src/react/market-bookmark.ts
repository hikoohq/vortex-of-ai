import type { UiBridge } from "@hikoo-core/ai-law-contracts";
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
interface BookmarkClient extends MarketInstaller {
  list(refresh: boolean): Promise<BookmarkCatalog>;
}

export interface LocalPluginInventoryRow {
  id: string; name?: string; description?: string; kind?: string;
  source: "installed" | "bundled" | "available"; enabled?: boolean;
  activeVersion?: string; installedVersions?: readonly { version: string }[];
  signatureStatus?: string; publisher?: string; loadError?: string;
}

const nativePluginIdForRow = (item: MarketCatalogRow, expectedType: "channel" | "harness_adapter") =>
  `${expectedType === "channel" ? "hikoo.channel-" : "vortex.adapter."}${item.id.replace(/^(?:channels|harness-adapters)\//, "")}`;

const localPluginSummary = (plugin: LocalPluginInventoryRow) =>
  [plugin.description?.trim(), plugin.loadError || (plugin.source !== "available" && plugin.enabled === false ? "已停用 / Disabled" : "")].filter(Boolean).join(" · ") || (plugin.source === "available" ? "随壳内置 · 待安装 / Bundled · Available" : plugin.id);

/** Type filters narrow the display. The shell and Market authenticate and authorize each request. */
export function bookmarkMarketClient(bridge: UiBridge, bookmark: MarketBookmark): BookmarkClient {
  const types: readonly string[] = bookmarkMarkets[bookmark].types;
  const localType = bookmark === "channel" ? "channel" : bookmark === "harness" ? "harness_adapter" : undefined;
  const localPlugins = new Map<string, LocalPluginInventoryRow>();
  const call = <T,>(method: "market.list" | "market.preview" | "market.install", params: Record<string, unknown>): Promise<T> =>
    bridge.invoke<T>(method, params);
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
      localPlugins.clear();
      if (localType && plugins.length > 0) {
        const byNative = new Map(items.map(item => [nativePluginIdForRow(item, localType), item]));
        for (const plugin of plugins) {
          const matched = byNative.get(plugin.id);
          if (matched) { if (plugin.source !== "available" && !matched.local_status) { matched.local_status = "installed"; matched.local_copies = 1; } continue; }
          const id = `plugin:${plugin.id}`, installed = plugin.source !== "available", version = plugin.activeVersion || plugin.installedVersions?.[0]?.version || "0.0.0";
          const tags = [installed ? "bundled" : "available", ...(installed && plugin.enabled === false ? ["disabled"] : []), ...(plugin.loadError ? ["error"] : [])];
          localPlugins.set(id, plugin);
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
      const plugin = localType ? localPlugins.get(request.id) : undefined;
      if (!plugin || !localType) return call<MarketPreview>("market.preview", { ...request });
      const version = plugin.activeVersion || plugin.installedVersions?.[0]?.version || request.version;
      const installed = plugin.source !== "available";
      const target = {
        id: request.id, version, commit: "local", name: plugin.name || plugin.id, type: localType,
        content_sha256: "", dependency_lock: [], publishedPurpose: localPluginSummary(plugin),
        source: (plugin.publisher === "official" ? "official" : "community") as "official" | "community",
        targets: [{ kind: "plugin", id: plugin.id }],
        pluginRelease: {
          pluginId: plugin.id, version, target: "any", archiveSha256: "",
          ...(installed ? { activeVersion: version } : {}), signatureValid: true, targetCompatible: true,
        },
      };
      return {
        pin: { id: request.id, version, commit: "local" }, catalog_revision: 0, previewId: `local:${plugin.id}`,
        ready: false, packages: [target], target, gateways: [], changes: [], harnesses: [], reviews: [],
        issues: installed ? [] : [{ code: "BUNDLED_AVAILABLE", message: "该随壳内置插件尚未安装，请前往「插件与市场 → 发现」一键安装。" }],
      };
    },
    install: request => call<MarketInstallResult>("market.install", { ...request }),
  };
}
