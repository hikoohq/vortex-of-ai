import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { invalidArgument, USER_TAG_KINDS, type UserTagKind, type UserTagsStoreFile } from "@hikoo-core/ai-law-contracts";
import { resolveHikooHome } from "./files.js";
import { checkId, object, shortLine, strings, type Document } from "./primitives.js";

export function userTagsPath(home?: string): string {
  return join(resolveHikooHome(home), "user-tags.json");
}

export function userTagKey(kind: UserTagKind, id: unknown): string {
  if (!USER_TAG_KINDS.includes(kind)) throw invalidArgument("Unknown user tag resource kind.");
  return kind + ":" + (kind === "session" ? shortLine(id, "session id", 320) : checkId(id));
}

export function normalizeUserTags(raw: unknown): string[] {
  const tags = [...new Set(strings(raw, "user tags").map((tag) => shortLine(tag, "user tag", 40)))];
  if (tags.length > 32) throw invalidArgument("A resource may have at most 32 user tags.");
  return tags;
}

export function readLenientTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = item.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

export async function readUserTagsFile(home?: string): Promise<UserTagsStoreFile & Document> {
  let text: string;
  try { text = await readFile(userTagsPath(home), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { specVersion: "1", items: {} };
    throw error;
  }
  return validateUserTagsFile(JSON.parse(text));
}

export function validateUserTagsFile(value: unknown): UserTagsStoreFile & Document {
  const doc = object(value, "user-tags.json");
  if (doc.specVersion !== "1") throw invalidArgument("Unsupported user-tags.json specVersion.");
  const { items: rawItems, categories: rawCategories, migratedLegacy, ...extensions } = doc;
  const items = object(rawItems, "user-tags.json items");
  const categories = rawCategories === undefined ? undefined : object(rawCategories, "user-tags.json categories");
  return {
    ...extensions,
    specVersion: "1",
    ...(migratedLegacy === true && { migratedLegacy: true }),
    items: Object.fromEntries(Object.entries(items).map(([key, tags]) => [key, readLenientTags(tags)])),
    ...(categories && { categories: Object.fromEntries(Object.entries(categories).map(([key, values]) => [key, readLenientTags(values)])) }),
  };
}

export function resolveResourceUserTags(store: UserTagsStoreFile, kind: UserTagKind, id: string): string[] {
  const key = userTagKey(kind, id);
  const tags = Object.hasOwn(store.items, key) ? store.items[key] : [];
  const categories = store.categories && Object.hasOwn(store.categories, key) ? store.categories[key] : [];
  return [...new Set([...tags, ...categories])];
}
