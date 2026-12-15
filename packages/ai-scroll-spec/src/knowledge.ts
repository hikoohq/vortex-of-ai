import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stringify } from "yaml";
import {
  alreadyExists, invalidArgument, notFound, type KnowledgeEntryDetail, type KnowledgeEntrySummary, type KnowledgeFrontmatter,
  type KnowledgeTier, type KnowledgeWriteMode,
} from "@hikoo-core/ai-law-contracts";
import { globalKnowledgeDir, resolveHikooHome } from "./files.js";
import { splitFrontmatter } from "./frontmatter.js";
import { checkId } from "./primitives.js";
import { repoKnowledgeDir, workspacePaths } from "./workspace.js";

export interface KnowledgeFolder {
  tier: KnowledgeTier;
  root: string;
  directory: string;
  workspaceId?: string;
  repoId?: string;
}

export interface KnowledgeLocation {
  tier: KnowledgeTier;
  workspaceId?: string;
  workspaceRoot?: string;
  repoRoot?: string;
  repoId?: string;
  repoDocsRelPath?: string;
}

export interface KnowledgeWorkspaceTarget {
  workspaceId: string;
  workspaceRoot: string;
  repoDocsRelPath?: string;
  repos?: readonly { id: string; path: string }[];
}

export interface KnowledgeScope {
  tier: KnowledgeTier;
  workspaceId?: string;
  repoId?: string;
}

const MAX_READ_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 256 * 1024;
const PREVIEW_BYTES = 4096;
const writes = new Map<string, Promise<void>>();
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function safeRelativePath(value: string): boolean {
  return Boolean(value.trim()) && !isAbsolute(value) && !/^[a-z]:/i.test(value) &&
    !/[\\\p{Cc}]/u.test(value) && !value.split("/").includes("..");
}

export function isMarkdownPath(value: string): boolean {
  return safeRelativePath(value) && /\.md$/i.test(value);
}

export function checkMarkdownSize(content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) throw invalidArgument("Markdown exceeds 256 KB.");
}

export function resolveKnowledgeFolder(home: string, location: KnowledgeLocation): KnowledgeFolder {
  const { tier, workspaceId, workspaceRoot, repoRoot, repoId, repoDocsRelPath } = location;
  if (tier === "global") return { tier, root: resolveHikooHome(home), directory: globalKnowledgeDir(home) };
  if (tier === "workspace" && workspaceRoot) {
    const root = resolve(workspaceRoot);
    return { tier, root, directory: workspacePaths(root).chronicle, workspaceId };
  }
  if (tier === "repo" && repoId) {
    checkId(repoId);
    const trimmedRel = typeof repoDocsRelPath === "string" ? repoDocsRelPath.trim() : "";
    if (trimmedRel) {
      if (!repoRoot || !safeRelativePath(trimmedRel))
        throw invalidArgument("Repository knowledge must stay inside its repository.");
      const root = resolve(repoRoot);
      return { tier, root, directory: resolve(root, trimmedRel), workspaceId, repoId };
    }
    if (workspaceRoot) {
      const root = resolve(workspaceRoot);
      return { tier, root, directory: repoKnowledgeDir(root, repoId), workspaceId, repoId };
    }
  }
  throw invalidArgument("Missing workspace or repository for the selected knowledge tier.");
}

export function parseKnowledgeFrontmatter(markdown: string): { body: string; frontmatter?: KnowledgeFrontmatter & Record<string, unknown> } {
  const front = splitFrontmatter(markdown);
  if (!front) return { body: markdown };
  const { data, body } = front;
  if (!["workspace", "echoes", "manual"].some((source) => source === data.source) ||
      typeof data.createdAt !== "string") return { body: markdown };
  const frontmatter: KnowledgeFrontmatter & Record<string, unknown> = {
    ...data,
    source: data.source as KnowledgeFrontmatter["source"],
    createdAt: data.createdAt,
  };
  for (const key of ["provider", "topic", "updatedAt"] as const)
    if (typeof data[key] !== "string") delete frontmatter[key];
  for (const key of ["sessions", "tags"] as const)
    if (!Array.isArray(data[key]) || !data[key].every((entry) => typeof entry === "string")) delete frontmatter[key];
  return { frontmatter, body };
}

export function formatKnowledgeMarkdown(body: string, frontmatter: KnowledgeFrontmatter): string {
  return "---\n" + stringify(frontmatter) + "---\n\n" + body.trimStart();
}

export function summarizeKnowledgeMarkdown(path: string, markdown: string) {
  const { body, frontmatter } = parseKnowledgeFrontmatter(markdown);
  const heading = /^#[ \t]+([^\r\n]+)/m.exec(body);
  const text = (heading ? body.slice(heading.index + heading[0].length) : body).trim();
  return {
    title: heading?.[1].trim() || basename(path).replace(/\.md$/i, ""),
    excerpt: (text.split(/\r?\n[ \t]*\r?\n/, 1)[0] ?? "").replace(/\s+/g, " ").slice(0, 160),
    ...(frontmatter ? { frontmatter } : {}),
  };
}

async function checkedDirectory(folder: KnowledgeFolder, local: string, create = false): Promise<string> {
  const within = relative(folder.root, resolve(folder.directory, local));
  if (isAbsolute(within) || within === ".." || within.startsWith(".." + sep))
    throw invalidArgument("Markdown directory escapes its root.");
  if (create && folder.tier === "global") await mkdir(folder.root, { recursive: true, mode: 0o700 });
  let current = await realpath(folder.root);
  for (const segment of within.split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (create) await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(current)).isDirectory()) throw invalidArgument("Expected a directory without symbolic links.");
  }
  return current;
}

async function filePath(folder: KnowledgeFolder, path: string, create = false): Promise<string> {
  if (!isMarkdownPath(path)) throw invalidArgument("Expected a relative Markdown path without traversal.");
  return join(await checkedDirectory(folder, dirname(path), create), basename(path));
}

async function readMarkdown(file: string, preview = false): Promise<{ info: Stats; content: string }> {
  if (!(await lstat(file)).isFile()) throw invalidArgument("Expected a regular Markdown file without symbolic links.");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalidArgument("Expected a regular Markdown file.");
    if (!preview && info.size > MAX_READ_BYTES) throw invalidArgument("Markdown exceeds 512 KB.");
    const buffer = Buffer.alloc(Math.min(info.size, preview ? PREVIEW_BYTES : MAX_READ_BYTES));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { info, content: buffer.toString("utf8", 0, offset) };
  } finally { await handle.close(); }
}

function summary(folder: KnowledgeFolder, relativePath: string, content: string, info: Stats): KnowledgeEntrySummary {
  return {
    tier: folder.tier, workspaceId: folder.workspaceId, repoId: folder.repoId, relativePath,
    ...summarizeKnowledgeMarkdown(relativePath, content), updatedAt: info.mtime.toISOString(), sizeBytes: info.size,
  };
}

export async function scanKnowledge(folder: KnowledgeFolder, recursive = true): Promise<KnowledgeEntrySummary[]> {
  const entries: KnowledgeEntrySummary[] = [];
  async function visit(local: string): Promise<void> {
    const dir = await checkedDirectory(folder, local);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = local ? local + "/" + entry.name : entry.name;
      if (!safeRelativePath(path)) continue;
      if (recursive && entry.isDirectory()) await visit(path).catch((error) => { if (!absent(error)) throw error; });
      if (entry.isFile() && isMarkdownPath(path)) {
        try {
          const { info, content } = await readMarkdown(join(dir, entry.name), true);
          entries.push(summary(folder, path, content, info));
        } catch (error) { if (!absent(error)) throw error; }
      }
    }
  }
  await visit("").catch((error) => { if (!absent(error)) throw error; });
  return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.relativePath.localeCompare(b.relativePath));
}

export async function readKnowledgeEntry(folder: KnowledgeFolder, relativePath: string): Promise<KnowledgeEntryDetail> {
  try {
    const { info, content } = await readMarkdown(await filePath(folder, relativePath));
    return { ...summary(folder, relativePath, content, info), content };
  } catch (error) { if (absent(error)) throw notFound("Markdown entry not found."); throw error; }
}

export async function writeKnowledgeEntry(
  folder: KnowledgeFolder, relativePath: string, content: string, mode: KnowledgeWriteMode = "create",
): Promise<void> {
  if (mode !== "create" && mode !== "overwrite" && mode !== "append") throw invalidArgument("Unknown Markdown write mode.");
  checkMarkdownSize(content);
  const file = await filePath(folder, relativePath, mode !== "append");
  const pending = (writes.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const existing = await lstat(file).catch((error) => { if (!absent(error)) throw error; });
    if (existing && !existing.isFile()) throw invalidArgument("Expected a regular Markdown file without symbolic links.");
    if (mode === "append") {
      if (!existing) throw notFound("Markdown entry not found.");
      const addition = Buffer.from("\n\n" + parseKnowledgeFrontmatter(content).body.trimStart(), "utf8");
      const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw invalidArgument("Expected a regular Markdown file.");
        if (info.size + addition.length > MAX_WRITE_BYTES) throw invalidArgument("Markdown exceeds 256 KB.");
        const { bytesWritten } = await handle.write(addition);
        if (bytesWritten !== addition.length) throw new Error("Incomplete Markdown append.");
      } finally { await handle.close(); }
      return;
    }
    const temp = join(dirname(file), "." + randomUUID() + ".tmp");
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { await handle.writeFile(content, "utf8"); } finally { await handle.close(); }
      if (mode === "create") {
        await link(temp, file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") {
            throw alreadyExists("Markdown entry already exists: " + relativePath, { code: "ENTRY_ALREADY_EXISTS" });
          }
          throw error;
        });
      } else {
        await rename(temp, file);
      }
    } finally { await rm(temp, { force: true }); }
  });
  writes.set(file, pending);
  try { await pending; } finally { if (writes.get(file) === pending) writes.delete(file); }
}

/** Single-source three-tier KnowledgeBase (T7) shared across Historian, Library, and Echoes. */
export class KnowledgeBase {
  private readonly home: string;

  constructor(home?: string) {
    this.home = resolveHikooHome(home);
  }

  resolveFolder(scope: KnowledgeScope, workspaces: readonly KnowledgeWorkspaceTarget[] = []): KnowledgeFolder {
    if (scope.tier === "global") return resolveKnowledgeFolder(this.home, { tier: "global" });
    const ws = scope.workspaceId ? workspaces.find((item) => item.workspaceId === scope.workspaceId) : undefined;
    if (!ws) throw notFound("Workspace not found for the selected knowledge tier.");
    if (scope.tier === "workspace") {
      return resolveKnowledgeFolder(this.home, {
        tier: "workspace",
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
      });
    }
    if (scope.tier === "repo" && scope.repoId) {
      const repo = ws.repos?.find((item) => item.id === scope.repoId);
      if (!repo) throw notFound("Repository not found for the selected knowledge tier.");
      const repoDocsRelPath = ws.repoDocsRelPath?.trim() || undefined;
      return resolveKnowledgeFolder(this.home, {
        tier: "repo",
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
        repoId: scope.repoId,
        repoRoot: repo.path,
        repoDocsRelPath,
      });
    }
    throw invalidArgument("Missing workspace or repository for the selected knowledge tier.");
  }

  async list(
    workspaces: readonly KnowledgeWorkspaceTarget[] = [],
    filter: { tier?: KnowledgeTier; workspaceId?: string; repoId?: string } = {},
  ): Promise<KnowledgeEntrySummary[]> {
    const folders: KnowledgeFolder[] = [];
    const seen = new Set<string>();
    const add = (folder: KnowledgeFolder) => {
      const key = `${folder.tier}\0${folder.workspaceId ?? ""}\0${folder.repoId ?? ""}\0${folder.directory}`;
      if (!seen.has(key)) {
        seen.add(key);
        folders.push(folder);
      }
    };

    if ((!filter.tier || filter.tier === "global") && !filter.workspaceId && !filter.repoId) {
      add(resolveKnowledgeFolder(this.home, { tier: "global" }));
    }
    for (const ws of workspaces) {
      if (filter.workspaceId && ws.workspaceId !== filter.workspaceId) continue;
      if ((!filter.tier || filter.tier === "workspace") && !filter.repoId) {
        add(resolveKnowledgeFolder(this.home, {
          tier: "workspace",
          workspaceId: ws.workspaceId,
          workspaceRoot: ws.workspaceRoot,
        }));
      }
      if (!filter.tier || filter.tier === "repo") {
        const repoDocsRelPath = ws.repoDocsRelPath?.trim() || undefined;
        for (const repo of ws.repos ?? []) {
          if (filter.repoId && repo.id !== filter.repoId) continue;
          add(resolveKnowledgeFolder(this.home, {
            tier: "repo",
            workspaceId: ws.workspaceId,
            workspaceRoot: ws.workspaceRoot,
            repoId: repo.id,
            repoRoot: repo.path,
            repoDocsRelPath,
          }));
        }
      }
    }

    const scanned = await Promise.all(
      folders.map((folder) => scanKnowledge(folder).catch((error) => {
        if (absent(error)) return [] as KnowledgeEntrySummary[];
        throw error;
      })),
    );
    return scanned
      .flat()
      .sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.tier.localeCompare(b.tier) ||
        (a.workspaceId ?? "").localeCompare(b.workspaceId ?? "") ||
        (a.repoId ?? "").localeCompare(b.repoId ?? "") ||
        a.relativePath.localeCompare(b.relativePath),
      );
  }

  read(
    scope: KnowledgeScope,
    relativePath: string,
    workspaces: readonly KnowledgeWorkspaceTarget[] = [],
  ): Promise<KnowledgeEntryDetail> {
    return readKnowledgeEntry(this.resolveFolder(scope, workspaces), relativePath);
  }

  async save(
    scope: KnowledgeScope,
    relativePath: string,
    content: string,
    mode: KnowledgeWriteMode = "create",
    workspaces: readonly KnowledgeWorkspaceTarget[] = [],
  ): Promise<KnowledgeEntryDetail> {
    const folder = this.resolveFolder(scope, workspaces);
    await writeKnowledgeEntry(folder, relativePath, content, mode);
    return readKnowledgeEntry(folder, relativePath);
  }
}

export function createKnowledgeBase(home?: string): KnowledgeBase {
  return new KnowledgeBase(home);
}
