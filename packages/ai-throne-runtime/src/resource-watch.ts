import { unwatchFile, watch, watchFile, type FSWatcher, type Stats } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { directories } from "@hikoo-core/ai-scroll-spec";
import { SUPPLY_POOLS_DIRECTORY } from "./catalog-cache.js";

const openFiles = [
  ["user-tags.json", "user-tags"], ["network-routing.json", "network-routing"], ["historian.json", "historian"],
  ["echoes/sources.json", "echoes", "sources"], ["echoes/meta.json", "echoes", "meta"],
] as const;
type Change = { kind: string; id?: string };
const isMarkdown = (name: string) => /\.md$/i.test(name);
function missingDirectory(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

export async function watchResources(
  home: string,
  changed: (data: Change) => void,
  onInvalidate?: (data: Change) => void,
  onSupplyPoolInvalidate?: (data: Change) => void,
) {
  const watchers = new Map<string, FSWatcher>();
  const stopPolling: (() => void)[] = [];
  const pending = new Map<string, NodeJS.Timeout>();
  const schedule = (kind: string, id?: string) => {
    const key = kind + "/" + (id ?? "");
    clearTimeout(pending.get(key));
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        changed({ kind, id });
      }, 90),
    );
  };
  const resourceChanged = (kind: string, id?: string) => {
    (kind === SUPPLY_POOLS_DIRECTORY ? onSupplyPoolInvalidate : onInvalidate)?.({ kind, id });
    schedule(kind, id);
  };
  function attach(kind: string, dir: string) {
    watchers.get(kind)?.close();
    watchers.delete(kind);
    try {
      const w = watch(join(home, dir), { recursive: true }, (_, file) => {
        const first = file?.split(/[\\/]/)[0];
        if (!first) return resourceChanged(kind);
        const id = kind === "skill" ? first : first.replace(/\.json$/, "");
        if (/^[a-z0-9][a-z0-9-]*$/.test(id)) resourceChanged(kind, id);
        else if (!first.endsWith(".tmp")) (kind === SUPPLY_POOLS_DIRECTORY ? onSupplyPoolInvalidate : onInvalidate)?.({ kind });
      });
      w.on("error", () => resourceChanged(kind));
      watchers.set(kind, w);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const knowledge = join(home, "knowledge");
  async function listMarkdown() {
    const entries = await readdir(knowledge, { recursive: true, withFileTypes: true }).catch(missingDirectory);
    return new Set(entries?.filter(entry => entry.isFile() && isMarkdown(entry.name))
      .map(entry => relative(knowledge, join(entry.parentPath, entry.name))));
  }
  function attachKnowledge() {
    watchers.get("knowledge")?.close();
    watchers.delete("knowledge");
    try {
      const watcher = watch(knowledge, { recursive: true }, (_, file) => {
        if (file && isMarkdown(file)) schedule("knowledge", file);
      });
      watcher.on("error", () => {});
      watchers.set("knowledge", watcher);
    } catch (error) {
      missingDirectory(error as NodeJS.ErrnoException);
    }
  }
  function poll(path: string, onChange: (current: Stats, previous: Stats) => void) {
    watchFile(path, { interval: 250, persistent: false }, onChange);
    stopPolling.push(() => unwatchFile(path, onChange));
  }
  const kinds = Object.entries({ ...directories, ...(onSupplyPoolInvalidate && { [SUPPLY_POOLS_DIRECTORY]: SUPPLY_POOLS_DIRECTORY }) });
  for (const [kind, dir] of kinds) {
    await mkdir(join(home, dir), { recursive: true, mode: 0o700 });
    attach(kind, dir);
  }
  let knowledgeInfo = await lstat(knowledge).catch(missingDirectory);
  let markdown = await listMarkdown();
  let closed = false;
  const parent = watch(home, (_, file) => {
    for (const [kind, dir] of kinds)
      if (file === dir) {
        attach(kind, dir);
        resourceChanged(kind);
      }
  });
  // A directory watch can coalesce distinct filenames on macOS. Poll only the open singleton files.
  for (const [file, kind, id] of openFiles) {
    poll(join(home, file), (current, previous) => {
      if (current.ino !== previous.ino || current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs)
        schedule(kind, id);
    });
  }
  attachKnowledge();
  // Read the initial directory state before arming the watcher. A just-created directory can miss its first FSEvents event.
  let checkingKnowledge: Promise<void> | undefined;
  const knowledgePoll = setInterval(() => {
    checkingKnowledge ??= (async () => {
      const current = await lstat(knowledge).catch(missingDirectory);
      if (closed) return;
      const replaced = current?.ino !== knowledgeInfo?.ino || current?.isDirectory() !== knowledgeInfo?.isDirectory();
      if (!replaced && current?.mtimeMs === knowledgeInfo?.mtimeMs && current?.ctimeMs === knowledgeInfo?.ctimeMs) return;
      if (replaced) attachKnowledge();
      const next = await listMarkdown();
      if (closed) return;
      for (const file of next) if (!markdown.has(file)) schedule("knowledge", file);
      for (const file of markdown) if (!next.has(file)) schedule("knowledge", file);
      markdown = next;
      knowledgeInfo = current;
    })().catch(() => {}).finally(() => { checkingKnowledge = undefined; });
  }, 250).unref();
  return () => {
    closed = true;
    parent.close();
    clearInterval(knowledgePoll);
    for (const stop of stopPolling) stop();
    for (const w of watchers.values()) w.close();
    for (const t of pending.values()) clearTimeout(t);
  };
}
