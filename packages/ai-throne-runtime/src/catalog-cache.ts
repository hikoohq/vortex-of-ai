import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  directories,
  readCatalog,
  readResource,
  type Catalog,
  type Kind,
  type Skill,
} from "@hikoo-core/ai-scroll-spec";
import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import { readJsonFile } from "@hikoo-core/ai-tide-core";

export const SUPPLY_POOLS_DIRECTORY = "supply-pools";

const ALL_KINDS: readonly Kind[] = ["skill", "mcp", "combination", "harness", "identity", "workspace", "gateway"];

interface KindEntry { dirStamp: string; at: number; catalog: Catalog }
type SkillSlot = { ok: true; skill: Skill } | { ok: false; missing: boolean; message: string };
interface SkillEntry { dirStamp: string; at: number; slot: SkillSlot }
// In-place edits inside a skill folder do not touch the kind directory's mtime; the file watcher
// invalidates those, and this bound caps how long a missed watcher event can serve stale content.
const MAX_ENTRY_AGE_MS = 30_300;
const fresh = (entry: { dirStamp: string; at: number } | undefined, stamp: string) =>
  entry !== undefined && entry.dirStamp === stamp && Date.now() - entry.at < MAX_ENTRY_AGE_MS;

function isKind(value: string): value is Kind {
  return Object.hasOwn(directories, value);
}

async function isSymbolicSkill(home: string, name: string): Promise<boolean> {
  try { return (await lstat(join(home, directories.skill, name))).isSymbolicLink(); }
  catch { return false; }
}

async function dirStamp(home: string, kind: Kind): Promise<string> {
  try {
    const info = await stat(join(home, directories[kind]), { bigint: true });
    return `${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return `err:${Date.now()}`;
  }
}

export class CatalogCache {
  private readonly byKind = new Map<Kind, KindEntry>();
  private readonly skills = new Map<string, SkillEntry>();
  private readonly generations = new Map<Kind, number>();
  private readonly supplyPools = new Map<string, { stamp: string; value: unknown }>();
  private watched = false;

  constructor(private readonly home: string) {}

  enableWatch(): void {
    this.watched = true;
  }

  invalidate(kind?: string, id?: string): void {
    if (!kind) {
      for (const k of ALL_KINDS) this.generations.set(k, this.gen(k) + 1);
      this.byKind.clear();
      this.skills.clear();
      this.supplyPools.clear();
      return;
    }
    if (kind === SUPPLY_POOLS_DIRECTORY) {
      if (id) this.supplyPools.delete(id);
      else this.supplyPools.clear();
      return;
    }
    if (!isKind(kind)) return;
    this.generations.set(kind, this.gen(kind) + 1);
    this.byKind.delete(kind);
    if (kind === "skill") {
      if (id) this.skills.delete(id);
      else this.skills.clear();
    }
  }

  async readSupplyPool(targetId: string): Promise<unknown> {
    const root = join(this.home, SUPPLY_POOLS_DIRECTORY);
    const file = join(root, `${targetId}.json`);
    try {
      if (!(await lstat(root)).isDirectory()) throw invalidArgument("Expected a supply pools directory.");
      const info = await lstat(file, { bigint: true });
      if (!info.isFile()) throw invalidArgument("Expected a regular supply pool JSON file.");
      const stamp = `${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
      const cached = this.supplyPools.get(targetId);
      if (this.watched && cached?.stamp === stamp) return cached.value;
      const value = await readJsonFile<unknown>(file);
      if (this.watched) this.supplyPools.set(targetId, { stamp, value });
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.supplyPools.delete(targetId);
    }
  }

  async read(kinds: readonly Kind[] = ALL_KINDS): Promise<Catalog> {
    if (!this.watched) return readCatalog(this.home, [...kinds]);
    const parts = await Promise.all(kinds.map((kind) => this.readKind(kind)));
    return {
      resources: parts.flatMap((part) => part.resources),
      errors: parts.flatMap((part) => part.errors),
    };
  }

  async readSkills(ids: Iterable<string>): Promise<Catalog> {
    const list = [...new Set(ids)];
    if (list.length === 0) return { resources: [], errors: [] };
    if (!this.watched) {
      const slots = await Promise.all(list.map((id) => this.loadSkill(id)));
      return this.collectSkills(list, slots);
    }
    const stamp = await dirStamp(this.home, "skill");
    const slots = await Promise.all(list.map((id) => this.readCachedSkill(id, stamp)));
    return this.collectSkills(list, slots);
  }

  private gen(kind: Kind): number {
    return this.generations.get(kind) ?? 0;
  }

  private async readKind(kind: Kind): Promise<Catalog> {
    const stamp = await dirStamp(this.home, kind);
    const cached = this.byKind.get(kind);
    if (fresh(cached, stamp)) return cached!.catalog;
    const gen = this.gen(kind);
    const catalog = await readCatalog(this.home, [kind]);
    if (kind === "skill") {
      const names = [...catalog.resources.map((r) => r.id), ...catalog.errors.map((e) => e.file)];
      if ((await Promise.all(names.map((name) => isSymbolicSkill(this.home, name)))).some(Boolean)) {
        return catalog;
      }
    }
    if (this.gen(kind) === gen) this.byKind.set(kind, { dirStamp: stamp, at: Date.now(), catalog });
    return catalog;
  }

  private async readCachedSkill(id: string, stamp: string): Promise<SkillSlot> {
    const cached = this.skills.get(id);
    if (fresh(cached, stamp)) return cached!.slot;
    const gen = this.gen("skill");
    const linked = await isSymbolicSkill(this.home, id);
    const slot = await this.loadSkill(id);
    if (!linked && this.gen("skill") === gen) this.skills.set(id, { dirStamp: stamp, at: Date.now(), slot });
    return slot;
  }

  private async loadSkill(id: string): Promise<SkillSlot> {
    try {
      return { ok: true, skill: (await readResource(this.home, "skill", id)) as Skill };
    } catch (error) {
      return { ok: false, missing: (error as NodeJS.ErrnoException).code === "ENOENT", message: String(error) };
    }
  }

  private collectSkills(ids: readonly string[], slots: readonly SkillSlot[]): Catalog {
    const resources: Catalog["resources"] = [];
    const errors: Catalog["errors"] = [];
    for (let i = 0; i < ids.length; i++) {
      const slot = slots[i];
      if (slot.ok) resources.push(slot.skill);
      else if (!slot.missing) errors.push({ kind: "skill", file: ids[i], message: slot.message });
    }
    return { resources, errors };
  }
}
