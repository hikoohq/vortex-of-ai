import { lstat, mkdir, readFile, readdir, readlink, rm, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, invalidArgument, isValidHikooId, isVortexError, MARKET_MARKER, type RpcCallContext, type RpcHandler, type UserTagKind } from "@hikoo-core/ai-law-contracts";
import { assertWritableSpecVersion, directories, harnessNativeLinksPath, normalizeUserTags, readLenientTags,
  readMarketAdoptedIds, readUserTagsFile, resolveResourceUserTags, SKILL_FRONTMATTER_MAX_ALIASES, splitFrontmatter,
  userTagKey, userTagsPath, validateUserTagsFile, type Document, type MarketAdoptedIdSets } from "@hikoo-core/ai-scroll-spec";
import { readJsonFile, SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";

function record(value: unknown): Document | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Document;
}

function absent(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

async function subdirectories(root: string, ...parts: string[]): Promise<string | undefined> {
  for (const part of parts) {
    root = join(root, part);
    if (!(await lstat(root).catch(absent))?.isDirectory()) return;
  }
  return root;
}

async function readRegularFile(file: string, followSymlink = false): Promise<string | undefined> {
  const info = await (followSymlink ? stat(file) : lstat(file)).catch(absent);
  if (info?.isFile()) return readFile(file, "utf8").catch(absent);
}

type DocumentRead = { status: "missing" } | { status: "invalid" } | { status: "ok"; doc: Document; text: string };

async function readDocument(file: string, followSymlink = false): Promise<DocumentRead> {
  const text = await readRegularFile(file, followSymlink);
  if (text === undefined) return { status: "missing" };
  try {
    const doc = record(JSON.parse(text));
    if (doc) {
      assertWritableSpecVersion(doc, file);
      return { status: "ok", doc, text };
    }
  } catch (error) {
    if (isVortexError(error) && error.code === "FAILED_PRECONDITION") {
      console.warn(`[throne:tags] ${file}: ${error.message}`);
    } else if (!(error instanceof SyntaxError)) throw error;
  }
  return { status: "invalid" };
}

function docTags(doc: Document): string[] {
  return [...readLenientTags(doc.tags), ...readLenientTags(doc.userTags)];
}

function docCategories(doc: Document): string[] {
  const { categories } = doc;
  const values = Object.hasOwn(doc, "categories") && (Array.isArray(categories) || categories == null || categories === "")
    ? categories : [doc.category];
  return [...readLenientTags(values), ...readLenientTags(doc.localCategories)];
}

function stripFields(doc: Document, ...fields: string[]): boolean {
  const present = fields.filter((field) => Object.hasOwn(doc, field));
  for (const field of present) delete doc[field];
  return present.length > 0;
}

const resourcePaths = {
  identity: [directories.identity], mcp: [directories.mcp], combination: [directories.combination],
  harness: [directories.harness], gateway: [directories.gateway], template: ["templates", "groups"],
  skill: [directories.skill],
} satisfies Partial<Record<UserTagKind, string[]>>;

export async function readMarketIdentityIds(home: string): Promise<Set<string>> {
  return (await readMarketAdoptedIds(home)).identity;
}

function isAdoptedByKind(adopted: MarketAdoptedIdSets, kind: string, id: string): boolean {
  if (kind === "identity") return adopted.identity.has(id);
  if (kind === "skill") return adopted.skill.has(id);
  if (kind === "mcp") return adopted.mcp.has(id);
  if (kind === "gateway") return adopted.gateway.has(id);
  if (kind === "template") return adopted.groupTemplate.has(id);
  if (kind === "secretary") return adopted.secretary.has(id);
  return false;
}

export class UserTagsService {
  private readonly writes = new SerialQueue();

  constructor(
    private readonly home: string,
    private readonly official: (caller: RpcCallContext) => boolean,
    private readonly changed: (event: { kind: string; id?: string; resourceKind?: UserTagKind }) => void,
  ) {}

  migrateLegacy(): Promise<boolean> {
    return this.writes.run(async () => {
      const path = userTagsPath(this.home);
      const info = await lstat(path).catch(absent);
      if (info && !info.isFile()) return false;
      const stored = await readDocument(path);
      if (stored.status === "invalid") return false;
      let store: ReturnType<typeof validateUserTagsFile>;
      try {
        store = validateUserTagsFile(stored.status === "ok" ? stored.doc : { specVersion: "1", items: {} });
      } catch (error) {
        if (isVortexError(error) && error.code === "INVALID_ARGUMENT") return false;
        throw error;
      }
      if (store.migratedLegacy) return false;

      const initialItems = new Set(Object.keys(store.items));
      const initialCategories = new Set(Object.keys(store.categories ?? {}));
      const nextItems = new Map<string, string[]>();
      const nextCategories = new Map<string, string[]>();
      const cleanup = new Map<string, { doc: Document; text: string }>();
      const merge = (key: string, tags: string[] = [], categories: string[] = []) => {
        if (initialItems.has(key)) nextItems.set(key, store.items[key]);
        else if (tags.length) nextItems.set(key, [...new Set(tags)]);
        if (initialCategories.has(key)) categories = store.categories![key];
        const filtered = [...new Set(categories.filter((tag) => tag !== "__uncategorized__"))];
        if (filtered.length) nextCategories.set(key, filtered);
      };
      for (const key of [...initialItems, ...initialCategories]) merge(key);

      const local = await subdirectories(this.home, "local");
      const native = local && await readDocument(harnessNativeLinksPath(this.home));
      const nativeSkills = native && native.status === "ok" ? record(record(native.doc.links)?.skills) ?? {} : {};
      const adopted = await readMarketAdoptedIds(this.home);
      for (const [kind, parts] of Object.entries(resourcePaths)) {
        const dir = await subdirectories(this.home, ...parts);
        if (!dir) continue;
        const skill = kind === "skill";
        for (const name of (await readdir(dir).catch(absent)) ?? []) {
          if (!skill && !name.endsWith(".json")) continue;
          const id = skill ? name : name.slice(0, -5);
          if (!isValidHikooId(id)) continue;
          const entryPath = join(dir, name);
          let readOnly = false;
          if (skill) {
            const info = await lstat(entryPath).catch(absent);
            if (!info?.isDirectory()) {
              if (!info?.isSymbolicLink() || !Object.hasOwn(nativeSkills, id)) continue;
              const source = record(nativeSkills[id])?.sourcePath;
              if (typeof source !== "string" || !isAbsolute(source)) continue;
              const target = await readlink(entryPath).catch(absent);
              if (target === undefined || resolve(dir, target) !== source || !(await stat(entryPath).catch(absent))?.isDirectory()) continue;
              readOnly = true;
            }
          }
          const file = skill ? join(entryPath, ".hikoo-skill.json") : entryPath;
          const loaded = await readDocument(file, readOnly);
          if (loaded.status === "invalid" || (!skill && loaded.status === "missing")) continue;
          const doc = loaded.status === "ok" ? loaded.doc : {};
          const marketAdopted = isAdoptedByKind(adopted, kind, id);
          const market = Boolean(doc[MARKET_MARKER]) || marketAdopted || (kind === "template" && doc.source === "market");
          const marketTemplate = kind === "template" && market;
          const tags = marketTemplate || marketAdopted ? readLenientTags(doc.userTags) : docTags(doc);
          const categories = market ? readLenientTags(doc.localCategories) : docCategories(doc);
          if (skill && !market) {
            const markdown = await readRegularFile(join(entryPath, "SKILL.md"), readOnly);
            try {
              const front = splitFrontmatter(markdown ?? "", {
                strict: true, maxAliasCount: SKILL_FRONTMATTER_MAX_ALIASES, stringScalars: true,
              });
              if (front) {
                tags.push(...docTags(front.data));
                categories.push(...docCategories(front.data));
              }
            } catch { /* Skip malformed frontmatter without rewriting the Markdown. */ }
          }
          merge(userTagKey(kind as UserTagKind, id), tags, categories);
          if (readOnly) continue;
          let dirty = stripFields(doc, "userTags", "localCategories");
          if (!market) dirty = stripFields(doc, "category") || dirty;
          if (market && !Object.hasOwn(doc, "categories") && Object.hasOwn(doc, "category")) {
            const singular = readLenientTags([doc.category]).filter(value => value.length <= 40 && value !== "__uncategorized__");
            if (singular.length) {
              doc.categories = singular;
              delete doc.category;
              dirty = true;
            }
          }
          if (dirty && loaded.status === "ok") cleanup.set(file, loaded);
        }
      }

      const secretary = await subdirectories(this.home, "secretary");
      if (secretary) {
        const registry = join(secretary, "secretaries.json");
        const missing = await lstat(registry).then(() => false, (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return true;
        });
        const file = missing ? join(secretary, "config.json") : registry;
        const loaded = await readDocument(file);
        if (loaded.status === "ok") {
          const { doc } = loaded;
          for (const value of missing ? [doc] : Array.isArray(doc.items) ? doc.items : []) {
            const item = record(value), id = missing ? "default" : item?.id;
            if (!item || !isValidHikooId(id)) continue;
            const market = Boolean(item[MARKET_MARKER]) || adopted.secretary.has(id);
            merge(userTagKey("secretary", id), market ? readLenientTags(item.userTags) : docTags(item), readLenientTags(item.localCategories));
            if (stripFields(item, "userTags", "localCategories")) cleanup.set(file, loaded);
          }
        }
      }

      const echoes = await subdirectories(this.home, "echoes");
      if (echoes) {
        const file = join(echoes, "meta.json");
        const loaded = await readDocument(file);
        const doc = loaded.status === "ok" ? loaded.doc : undefined, entries = record(doc?.entries);
        if (doc && entries) for (const [id, value] of Object.entries(entries)) {
          const entry = record(value);
          if (!entry) continue;
          let key: string;
          try { key = userTagKey("session", id); } catch { continue; }
          merge(key, readLenientTags(entry.tags));
        }
      }

      await mkdir(this.home, { recursive: true, mode: 0o700 });
      const latest = await readDocument(path);
      if (latest.status !== stored.status || (latest.status === "ok" && stored.status === "ok" && latest.text !== stored.text)) return false;
      const { categories: _legacyCategories, ...document } = store;
      await writeJsonAtomic(path, {
        ...document, specVersion: "1", migratedLegacy: true, items: Object.fromEntries(nextItems),
        ...(nextCategories.size && { categories: Object.fromEntries(nextCategories) }),
      });
      for (const [file, { doc, text }] of cleanup) {
        const info = await lstat(file).catch(() => undefined);
        if (!info?.isFile() || (info.mode & 0o222) === 0) continue;
        const current = await readDocument(file);
        if (current.status !== "ok" || current.text !== text) continue;
        await writeJsonAtomic(file, doc).catch(() => undefined);
      }
      return true;
    });
  }

  update(kind: UserTagKind, id: unknown, tags?: string[], writeResource?: () => Promise<void>) {
    return this.writeTags(kind, new Map([[id, tags]]), async changed => {
      if (!changed) return false;
      await writeResource?.();
      return tags ?? true;
    });
  }

  updateMany<T>(kind: UserTagKind, tags: ReadonlyMap<string, string[]>, publish: () => Promise<T>): Promise<T> {
    return tags.size ? this.writeTags(kind, tags, publish) : publish();
  }

  private writeTags<T>(kind: UserTagKind, tagsById: ReadonlyMap<unknown, string[] | undefined>, publish: (changed: boolean) => Promise<T>) {
    const updates = [...tagsById].map(([id, tags]) => [userTagKey(kind, id), tags] as const);
    return this.writes.run(async () => {
      const path = userTagsPath(this.home);
      const previous = await readJsonFile<unknown>(path);
      const store = validateUserTagsFile(previous === undefined ? { specVersion: "1", items: {} } : previous);
      const changedIds: string[] = [];
      for (const [key, tags] of updates) {
        if (tags !== undefined) store.items[key] = tags;
        else if (Object.hasOwn(store.items, key) || Object.hasOwn(store.categories ?? {}, key)) delete store.items[key];
        else continue;
        if (tags !== undefined && !store.migratedLegacy) (store.categories ??= {})[key] = [];
        else if (store.categories) delete store.categories[key];
        changedIds.push(key.slice(kind.length + 1));
      }
      if (!changedIds.length) return publish(false);
      if (store.categories && !Object.keys(store.categories).length) delete store.categories;
      await writeJsonAtomic(path, store);
      let result: T;
      try {
        result = await publish(true);
      } catch (error) {
        try {
          if (previous === undefined) await rm(path, { force: true });
          else await writeJsonAtomic(path, previous);
        } catch {
          throw failedPrecondition("Resource write failed and user tags could not be restored.");
        }
        throw error;
      }
      for (const id of changedIds) this.changed({ kind: "user-tags", resourceKind: kind, id });
      return result;
    });
  }

  methods() {
    return {
      "tags.list": (_params, caller) => this.writes.run(async () => {
        const canReadCategories = Boolean(caller && this.official(caller));
        const { specVersion, migratedLegacy, items, categories } = await readUserTagsFile(this.home);
        return { specVersion, ...(migratedLegacy && { migratedLegacy: true }), items, ...(canReadCategories && categories && { categories }) };
      }),
      "tags.get": (params, caller) => this.writes.run(async () => {
        const canReadCategories = Boolean(caller && this.official(caller));
        const kind = params.kind as UserTagKind, key = userTagKey(kind, params.id);
        const id = key.slice(kind.length + 1);
        const store = await readUserTagsFile(this.home);
        return resolveResourceUserTags(canReadCategories ? store : { specVersion: store.specVersion, items: store.items }, kind, id);
      }),
      "tags.set": (params) => {
        if (!Array.isArray(params.tags)) throw invalidArgument("Expected a user tag array.");
        return this.update(params.kind as UserTagKind, params.id, normalizeUserTags(params.tags));
      },
      "tags.remove": (params) => this.update(params.kind as UserTagKind, params.id),
    } satisfies Record<string, RpcHandler>;
  }
}
