import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import type { MarketCatalogRow, MarketRows } from "./market-model.js";
import type { MarketInstaller, MarketInstallResult, MarketPreview, MarketRelease } from "./market-preview-model.js";

export const bookmarkMarkets = {
  hand: { types: ["skill", "mcp"], title: "Skill 与 MCP 市场", en: "Skill and MCP market" },
  secretary: { types: ["secretary_template", "channel"], title: "秘书模板市场", en: "Secretary template market" },
  templates: { types: ["group_template"], title: "项目组模板市场", en: "Group template market" },
  gate: { types: ["provider_preset"], title: "模型供应商市场", en: "Model provider market" },
  harness: { types: ["harness_adapter"], title: "Harness 适配器市场", en: "Harness adapter market" },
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

/** Type filters narrow the display. The shell and Path authenticate and authorize each request. */
export function bookmarkMarketClient(bridge: UiBridge, bookmark: MarketBookmark): BookmarkClient {
  const types: readonly string[] = bookmarkMarkets[bookmark].types;
  function call<T>(method: "market.list" | "market.preview" | "market.install", params: Record<string, unknown>): Promise<T> {
    if (bookmark === "harness") {
      return bridge.invoke<T>("throne.callCapability", { capability: "market", method, params });
    }
    return bridge.invoke<T>(method, params);
  }
  return {
    async list(refresh) {
      const catalog = await call<BookmarkCatalog>("market.list", { types: [...types], refresh });
      const items = catalog.items.filter(item => types.includes(item.type));
      const ids = new Set(items.map(item => item.id));
      return { ...catalog, items, releases: catalog.releases.filter(release => ids.has(release.id)) };
    },
    preview: request => call<MarketPreview>("market.preview", { ...request }),
    install: request => call<MarketInstallResult>("market.install", { ...request }),
  };
}
