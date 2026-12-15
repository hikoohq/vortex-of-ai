import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import type { FilterField } from "./filter-bar.js";

/** Centralized origin & update labels for all local workbenches. */
export function originFilterLabel(): string {
  return tr("shared.origin.filterLabel", "来源");
}

export function originMarketLabel(): string {
  return tr("shared.origin.market", "市场安装");
}

export function originLocalLabel(): string {
  return tr("shared.origin.local", "本地新建");
}

export function originUpdatableLabel(): string {
  return tr("shared.origin.updatable", "可更新");
}

export function checkUpdatesLabel(): string {
  return tr("shared.origin.checkUpdates", "检查更新");
}

export interface BuildOriginFilterOptions {
  quick?: boolean;
  harnessCount?: number;
  harnessLabel?: string;
}

/** Builds a unified local-vs-market origin FilterField for any local workbench. */
export function buildOriginFilterField(
  localCount: number,
  marketCount: number,
  options?: BuildOriginFilterOptions,
): FilterField | null {
  const harnessCount = options?.harnessCount ?? 0;
  const rawOptions = [
    { value: "local", label: originLocalLabel(), count: localCount },
    { value: "market", label: originMarketLabel(), count: marketCount },
    ...(harnessCount > 0
      ? [{ value: "harness", label: options?.harnessLabel ?? tr("shared.origin.harness", "引擎原生"), count: harnessCount }]
      : []),
  ].filter((opt) => (opt.count ?? 0) > 0);
  if (rawOptions.length === 0) return null;
  return {
    id: "origin",
    label: originFilterLabel(),
    ...(options?.quick ? { quick: true } : {}),
    options: rawOptions,
  };
}

export interface OriginBadgeOptions {
  fromMarket?: boolean;
  hasUpdate?: boolean;
  /** Optional role prefix such as "秘书长" for Chief Secretary cards. */
  prefix?: string;
}

/** Formats the unified card origin/update badge across all local workbenches. */
export function originBadgeLabel({ fromMarket, hasUpdate, prefix }: OriginBadgeOptions): string {
  const base = hasUpdate
    ? originUpdatableLabel()
    : fromMarket
      ? originMarketLabel()
      : originLocalLabel();
  return prefix ? `${prefix} · ${base}` : base;
}

export interface MarketCategorizedItem {
  fromMarket?: boolean;
  marketCategories?: readonly string[];
  marketProvenance?: { marketCategories?: readonly string[] } | null;
  document?: Record<string, unknown>;
  categories?: readonly string[];
}

/** Extracts read-only market shelf categories for a local copy installed from Market. */
export function extractMarketCategories(item?: MarketCategorizedItem | null): string[] {
  if (!item?.fromMarket) return [];
  if (Array.isArray(item.marketCategories) && item.marketCategories.length > 0) {
    return [...item.marketCategories];
  }
  if (Array.isArray(item.marketProvenance?.marketCategories) && item.marketProvenance.marketCategories.length > 0) {
    return [...item.marketProvenance.marketCategories];
  }
  const raw = item.document?.categories ?? item.categories;
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
  }
  return [];
}

/** Formats the human-readable market source name from provenance metadata. */
export function formatMarketSourceLabel(
  provenance?: { marketId?: string; sourceId?: string; sourceName?: string } | null,
): string {
  const id = (provenance?.marketId ?? provenance?.sourceId)?.trim();
  if (!id || id === "official") return tr("shared.market.officialSource", "市场");
  return provenance?.sourceName?.trim() || id;
}

export interface MarketPublishOverlayOptions {
  mode: "skill" | "mcp" | "identity" | "group_template" | "secretary_template" | "provider_preset";
  localId?: string;
  returnPageId?: string;
  allowedTypes?: readonly string[];
  /** Invoked when the shell overlay is unavailable (e.g. standalone window or `hikoo.market` not installed). */
  onFallback?: () => void;
}

/**
 * Opens the native in-place Market of AI publish drawer overlay.
 * Falls back cleanly to `onFallback` when `hikoo.market` is unavailable or running standalone.
 */
export async function openMarketPublishOverlay(
  bridge: UiBridge | null | undefined,
  options: MarketPublishOverlayOptions,
): Promise<boolean> {
  if (!bridge) {
    options.onFallback?.();
    return false;
  }
  try {
    const res = await bridge.invoke<{ marketPublishOpen?: boolean }>("shell.overlay.setMarketPublish", {
      open: true,
      request: {
        tab: "publish",
        action: options.mode,
        ...(options.localId ? { itemId: options.localId } : {}),
        ...(options.returnPageId ? { originBookmark: options.returnPageId } : {}),
        ...(options.allowedTypes?.length ? { allowedTypes: [...options.allowedTypes] } : {}),
      },
    });
    if (res?.marketPublishOpen) return true;
  } catch {
    // Fall through to offline fallback when overlay is unavailable.
  }
  options.onFallback?.();
  return false;
}
