import { normalizeTokenList } from "./dual-tag-fields.js";

const STORAGE_KEY = "hikoo.market.bookmarks.v1";
export const MARKET_BOOKMARKS_EVENT = "hikoo:market-bookmarks-changed";

export type MarketBookmarkMap = Record<string, string[]>;

function readStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function parseMarketBookmarks(raw: string | null | undefined): MarketBookmarkMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: MarketBookmarkMap = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = id.trim();
      if (!cleanId || !Array.isArray(value)) continue;
      const tags = normalizeTokenList(
        value.filter((entry): entry is string => typeof entry === "string"),
        32,
      );
      if (tags.length > 0) out[cleanId] = tags;
    }
    return out;
  } catch {
    return {};
  }
}

export function readMarketBookmarks(): MarketBookmarkMap {
  const storage = readStorage();
  if (!storage) return {};
  try {
    return parseMarketBookmarks(storage.getItem(STORAGE_KEY));
  } catch {
    return {};
  }
}

export function updateMarketBookmarkMap(
  current: Readonly<MarketBookmarkMap>,
  itemId: string,
  nextTags: readonly string[],
): MarketBookmarkMap {
  const cleanId = itemId.trim();
  if (!cleanId) return { ...current };
  const normalized = normalizeTokenList(nextTags, 32);
  const next: MarketBookmarkMap = { ...current };
  if (normalized.length > 0) {
    next[cleanId] = normalized;
  } else {
    delete next[cleanId];
  }
  return next;
}

export function saveMarketItemBookmarks(itemId: string, nextTags: readonly string[]): MarketBookmarkMap {
  const updated = updateMarketBookmarkMap(readMarketBookmarks(), itemId, nextTags);
  const storage = readStorage();
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // Ignore quota / private-mode storage errors; keep in-memory state responsive.
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(MARKET_BOOKMARKS_EVENT));
    } catch {
      // Ignore environments without CustomEvent support.
    }
  }
  return updated;
}

export function filterMarketItemsByBookmarks<T extends { id: string }>(
  items: readonly T[],
  bookmarks: Readonly<MarketBookmarkMap>,
  activeTags: readonly string[],
): T[] {
  if (activeTags.length === 0) return [...items];
  const wanted = new Set(activeTags.map((tag) => tag.trim()).filter(Boolean));
  if (wanted.size === 0) return [...items];
  return items.filter((item) => {
    const itemTags = bookmarks[item.id];
    if (!itemTags || itemTags.length === 0) return false;
    return itemTags.some((tag) => wanted.has(tag));
  });
}
