import { createHash, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DETAIL_CODES, alreadyExists, failedPrecondition, invalidArgument, notFound } from "@hikoo-core/ai-law-contracts";
import { parseMarkdownFrontmatter, SKILL_FRONTMATTER_MAX_ALIASES } from "./frontmatter.js";
import { checkId, common, directories, parseJson, versioned, type Document, type Kind, type Resource, type ResolvedTool, type Skill } from "./model.js";
import { readWorkspaceFile, workspaceFileForStorage, workspacePaths, type WorkspaceFile } from "./workspace.js";
import { inspectWorkspacePath } from "./workspace-path.js";
import { canonicalSandboxPath } from "./workspace-sandbox.js";

export function resolveHikooHome(override?: string): string {
  return resolve(override ?? process.env.HIKOO_HOME ?? join(homedir(), ".hikoo"));
}
export function globalKnowledgeDir(home?: string): string {
  return join(resolveHikooHome(home), "knowledge");
}
export function globalHistorianFile(home?: string): string {
  return join(resolveHikooHome(home), "historian.json");
}
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const excluded = new Set([".git", ".DS_Store", "node_modules", "__pycache__"]);
const isTemp = (name: string) => name.startsWith(".") && name.endsWith(".tmp");
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
async function directory(home: string, name: string, create = false): Promise<string> {
  const path = join(home, name);
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw failedPrecondition("Expected a resource directory: " + name);
  return realpath(path);
}
async function checkedFile(root: string, file: string): Promise<Buffer> {
  const path = await realpath(file);
  if (!inside(root, path)) throw invalidArgument("File is outside its resource root");
  if (!(await stat(path)).isFile()) throw failedPrecondition("Expected a regular resource file");
  return readFile(path);
}
async function recoverSkillBackup(parent: string, id: string): Promise<void> {
  const dest = join(parent, id), backup = join(parent, ".hikoo-previous-" + id);
  const exists = (p: string) => lstat(p).then(() => true, (e) => { if (absent(e)) return false; throw e; });
  if (await exists(backup)) {
    if (await exists(dest)) await rm(backup, { recursive: true, force: true });
    else await rename(backup, dest);
  }
}
interface SelectedEntry { path: string; size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint }
interface CachedSkill { fingerprint: string; digest: string; name?: string; description?: string; sidecar: Document }
const MAX_SKILL_CACHE_ENTRIES = 512;
const skillCache = new Map<string, CachedSkill>();

function skillFingerprint(entries: readonly SelectedEntry[]): string {
  return entries.map((e) => `${e.path}\0${e.size}\0${e.mtimeNs}\0${e.ctimeNs}\0${e.ino}`).join("\n");
}

async function selectedEntries(root: string): Promise<SelectedEntry[]> {
  const files: SelectedEntry[] = [];
  async function visit(local: string, parents: string[]): Promise<void> {
    const path = await realpath(join(root, local));
    if (!inside(root, path)) throw invalidArgument("Skill link escapes its root: " + local);
    if (relative(root, path).split(sep).some((part) => excluded.has(part) || isTemp(part))) return;
    const info = await stat(path, { bigint: true });
    if (info.isFile()) {
      files.push({ path: local, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino });
      return;
    }
    if (!info.isDirectory() || parents.includes(path)) throw invalidArgument("Unsupported or cyclic skill entry: " + local);
    for (const child of await readdir(path)) {
      if (!excluded.has(child) && !isTemp(child)) await visit(local ? local + "/" + child : child, [...parents, path]);
    }
  }
  await visit("", []);
  return files.sort((a, b) => compare(a.path, b.path));
}

async function selectedFiles(root: string): Promise<string[]> {
  return (await selectedEntries(root)).map((entry) => entry.path);
}
function lengthPrefix(size: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(size));
  return buf;
}
async function skillFiles(root: string, destination?: string, entries?: readonly SelectedEntry[]) {
  const hash = createHash("sha256");
  let markdown: string | undefined;
  let sidecar: Document = { specVersion: "1" };
  const paths = entries ? entries.map((entry) => entry.path) : await selectedFiles(root);
  for (const path of paths) {
    const bytes = await checkedFile(root, join(root, path));
    const name = Buffer.from(path);
    hash.update(lengthPrefix(name.length)).update(name).update(lengthPrefix(bytes.length)).update(bytes);
    if (path === "SKILL.md") markdown = bytes.toString("utf8");
    if (path === ".hikoo-skill.json") sidecar = versioned(JSON.parse(bytes.toString("utf8")));
    if (destination) {
      const mode = (await stat(join(root, path))).mode & 0o100 ? 0o700 : 0o600;
      const target = join(destination, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: "wx", mode });
    }
  }
  if (markdown === undefined) throw invalidArgument("Missing SKILL.md", { code: DETAIL_CODES.SKILL_MISSING_ENTRYPOINT });
  return { digest: hash.digest("hex"), markdown, sidecar };
}
export async function readSkill(path: string, id: string): Promise<Skill> {
  checkId(id);
  const root = await realpath(path);
  const entries = await selectedEntries(root);
  const fingerprint = skillFingerprint(entries);
  let cached = skillCache.get(root);
  if (cached && cached.fingerprint === fingerprint) {
    skillCache.delete(root);
    skillCache.set(root, cached);
  } else {
    skillCache.delete(root);
    const { markdown, digest, sidecar } = await skillFiles(root, undefined, entries);
    const front = parseMarkdownFrontmatter(markdown, { maxAliasCount: SKILL_FRONTMATTER_MAX_ALIASES, stringScalars: true });
    cached = {
      fingerprint,
      digest,
      name: typeof front.name === "string" ? front.name.trim() || undefined : undefined,
      description: typeof front.description === "string" ? front.description.trim() || undefined : undefined,
      sidecar,
    };
    if (skillCache.size >= MAX_SKILL_CACHE_ENTRIES) skillCache.delete(skillCache.keys().next().value!);
    skillCache.set(root, cached);
  }
  const sidecar = structuredClone(cached.sidecar);
  const { digest, name, description } = cached;
  const sidecarName = typeof sidecar.name === "string" && sidecar.name.trim() ? sidecar.name.trim() : undefined;
  const sidecarDesc = typeof sidecar.description === "string" && sidecar.description.trim() ? sidecar.description.trim() : undefined;
  return { ...common(id, sidecar), kind: "skill", root, digest, targetId: checkId(sidecar.targetId ?? id),
    name: sidecarName ?? name ?? id, description: sidecarDesc ?? description ?? id, warnings: [
      ...(!name ? ["Missing frontmatter name"] : []), ...(!description ? ["Missing frontmatter description"] : []),
    ] };
}
export async function readResource(home: string, kind: Kind, id: string): Promise<Resource> {
  checkId(id);
  const dir = await directory(home, directories[kind]);
  return readResourceInDirectory(dir, kind, id);
}

async function readResourceInDirectory(dir: string, kind: Kind, id: string): Promise<Resource> {
  if (kind === "skill") {
    await recoverSkillBackup(dir, id);
    return readSkill(join(dir, id), id);
  }
  const file = join(dir, id + ".json");
  if (!(await lstat(file)).isFile()) throw failedPrecondition("Expected a regular JSON resource: " + id);
  return parseJson(kind, id, JSON.parse((await checkedFile(dir, file)).toString("utf8")), { allowLegacyContextWindow: true });
}
export interface Catalog { resources: Resource[]; errors: { kind: Kind; file: string; message: string }[] }
export async function readCatalog(home: string, kinds: Kind[] = ["skill", "mcp", "combination", "harness", "identity", "workspace", "gateway"]): Promise<Catalog> {
  const result: Catalog = { resources: [], errors: [] };
  for (const kind of kinds) {
    let dir: string;
    let names: string[];
    try {
      dir = await directory(home, directories[kind]);
      names = await readdir(dir);
    }
    catch (error) {
      if (!absent(error)) result.errors.push({ kind, file: directories[kind], message: String(error) });
      continue;
    }
    if (kind === "skill") {
      let recovered = false;
      for (const name of names) {
        if (name.startsWith(".hikoo-previous-")) {
          try {
            await recoverSkillBackup(dir, checkId(name.slice(".hikoo-previous-".length)));
            recovered = true;
          } catch {}
        }
      }
      if (recovered) names = await readdir(dir);
    }
    const files = names.sort(compare).filter((name) => !name.startsWith(".hikoo-stage-") &&
      !name.startsWith(".hikoo-previous-") && !isTemp(name) && !excluded.has(name) && (kind === "skill" || name.endsWith(".json")));
    const batchSize = kind === "skill" ? 4 : 32;
    for (let start = 0; start < files.length; start += batchSize) {
      const batch = files.slice(start, start + batchSize);
      const rows = await Promise.allSettled(batch.map(async (name) => {
        const id = checkId(kind === "skill" ? name : name.slice(0, -5));
        return readResourceInDirectory(dir, kind, id);
      }));
      for (const [index, row] of rows.entries()) {
        if (row.status === "fulfilled") result.resources.push(row.value);
        else result.errors.push({ kind, file: batch[index], message: String(row.reason) });
      }
    }
  }
  return result;
}

type WorkspaceLocation = { workspaceId: string; root: string; repositories: string[]; mountedPaths: string[] };

export function workspaceLocationPaths({ root, repositories, mountedPaths }: WorkspaceLocation) {
  return [root, ...repositories, ...mountedPaths];
}

export async function otherWorkspaceLocations(home: string, workspaceId: string, includeTargets = true) {
  const { resources, errors } = await readCatalog(home, ["workspace"]);
  if (errors.some(issue => issue.file === "workspaces"))
    throw failedPrecondition("Could not read registered workspace directories.");
  const locations: WorkspaceLocation[] = [];
  for (const entry of resources) {
    if (entry.kind !== "workspace" || entry.id === workspaceId) continue;
    const root = await canonicalSandboxPath(entry.rootPath).catch(() => entry.rootPath);
    const repositories: string[] = [], mountedPaths: string[] = [];
    locations.push({ workspaceId: entry.id, root, repositories, mountedPaths });
    if (!includeTargets) continue;
    // The catalog still protects the registered root when its local manifest is unreadable.
    const doc = await inspectWorkspacePath(root, ".hikoo/workspace.json")
      .then(() => readWorkspaceFile(root)).catch(() => undefined);
    if (doc?.id !== entry.id) continue;
    for (const repo of doc.repos)
      repositories.push(await canonicalSandboxPath(repo.path).catch(() => repo.path));
    for (const path of doc.mountedPaths ?? [])
      mountedPaths.push(await canonicalSandboxPath(path).catch(() => path));
  }
  return locations;
}

export async function writeResource(home: string, kind: Kind, id: string, patch: Document, { createOnly = false, replace = false } = {}): Promise<void> {
  checkId(id);
  const dir = await directory(home, directories[kind], true);
  const local = kind === "skill" ? await realpath(join(dir, id)) : dir;
  const file = join(local, kind === "skill" ? ".hikoo-skill.json" : id + ".json");
  let previous: Document = { specVersion: "1" };
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw failedPrecondition("Expected a regular resource document");
    if (createOnly) throw alreadyExists("Resource already exists.", { kind, id });
    previous = versioned(JSON.parse((await checkedFile(await realpath(local), file)).toString("utf8")));
  } catch (error) { if (!absent(error)) throw error; }
  const next = versioned(replace ? patch : { ...previous, ...patch });
  // Identity reads omit the legacy login field, so carry it through full-document writes here.
  if (replace && kind === "identity") next.login = previous.login;
  const references = kind === "combination" ? "items" : kind === "identity" ? "tools" : undefined;
  if (!replace && references && Array.isArray(previous[references]) && Array.isArray(patch[references])) {
    const rows = previous[references].filter((v: unknown) => v && typeof v === "object");
    next[references] = patch[references].map((v: Document) => {
      if (!v || typeof v !== "object") return v;
      const merged = { ...rows.find((r) => r.kind === v.kind && r.id === v.id), ...v } as Document;
      if (!("version" in v) || v.version === undefined) delete merged.version;
      return merged;
    });
  }
  if (!replace && kind === "mcp") {
    for (const field of ["env", "headers"]) {
      const old = previous[field] as Record<string, unknown> | undefined;
      const values = patch[field];
      if (!old || !values || typeof values !== "object" || Array.isArray(values)) continue;
      next[field] = Object.fromEntries(Object.entries(values).map(([key, value]) => {
        const prior = old[key];
        return [key, value && typeof value === "object" && prior && typeof prior === "object"
          ? { ...prior, ...value } : value];
      }));
    }
  }
  if (kind === "skill") { common(id, next); checkId(next.targetId ?? id); }
  else parseJson(kind, id, next, { allowLegacyContextWindow: !replace && !Object.hasOwn(patch, "contextWindowTokens") });
  const temp = join(local, "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    if (createOnly) {
      await link(temp, file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw alreadyExists("Resource already exists.", { kind, id });
        throw error;
      });
    } else {
      await rename(temp, file);
    }
  } finally { await rm(temp, { force: true }); }
}
export async function freezeTools(home: string, tools: readonly ResolvedTool[], runsDir?: string) {
  const parent = runsDir === undefined ? await directory(home, "runs", true) : await directory(dirname(runsDir), basename(runsDir), true);
  const id = randomBytes(8).toString("hex");
  const root = join(parent, id);
  await mkdir(root, { mode: 0o700 });
  try {
    const skills: { id: string; targetId: string; path: string; digest: string }[] = [];
    const mcp = [];
    for (const { tool } of tools) {
      if (tool.kind === "mcp") { mcp.push(structuredClone(tool)); continue; }
      const path = join(root, "skills", checkId(tool.targetId));
      const copied = await skillFiles(tool.root, path);
      if (copied.digest !== tool.digest || (await skillFiles(path)).digest !== tool.digest) {
        throw failedPrecondition("Skill changed during freeze: " + tool.id);
      }
      skills.push({ id: tool.id, targetId: tool.targetId, path, digest: tool.digest });
    }
    return { id, root, skills, mcp };
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}

export async function removeResource(home: string, kind: Kind, id: string): Promise<boolean> {
  checkId(id);
  try {
    const parent = await directory(home, directories[kind]);
    const path = join(parent, kind === "skill" ? id : id + ".json");
    const info = await lstat(path);
    await readResource(home, kind, id);
    // Removing a linked skill unlinks the directory entry, preserving its external source.
    await rm(path, { recursive: kind === "skill" && info.isDirectory() });
    return true;
  } catch (e) { if (absent(e)) return false; throw e; }
}

/** Import the same selected bytes used for runtime freezing. */
export async function putSkill(home: string, id: string,
  source: { directory: string } | { files: Record<string, string | { bytes: Buffer; executable: boolean }> },
  patch: Document, replace = false, prepareStage?: (stage: string) => Promise<void>,
) {
  const parent = await directory(home,"skills",true), dest = join(parent,checkId(id));
  const backup = join(parent,".hikoo-previous-"+id);
  const exists = async (p:string) => lstat(p).then(()=>true,e=>{if(absent(e))return false;throw e;});
  await recoverSkillBackup(parent, id);
  const prior = await exists(dest) ? await readSkill(dest,id) : undefined;
  if (prior && !replace) throw alreadyExists("Skill already exists: "+id, { id });
  const stage = await mkdtemp(join(parent,".hikoo-stage-"));
  let saved = false;
  try {
    if ("directory" in source) {
      const root=await realpath(source.directory);
      if (inside(root,stage)) throw invalidArgument("Skill source contains its destination.");
      await skillFiles(root,stage);
    } else {
      for (const [file,body] of Object.entries(source.files)) {
        const parts=file.split("/");
        if ((typeof body !== "string" && !Buffer.isBuffer(body?.bytes)) ||
            parts.some(p=>!p||p==="."||p===".."||/[\\:\x00]/.test(p)||excluded.has(p))) throw invalidArgument("Invalid skill file.");
        const path = join(stage, ...parts);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const bytes = typeof body === "string" ? body : body.bytes;
        const mode = typeof body !== "string" && body.executable ? 0o700 : 0o600;
        await writeFile(path, bytes, { flag: "wx", mode });
      }
    }
    const sourceMeta = (await readSkill(stage,id)).document;
    const meta=versioned({...prior?.document,...sourceMeta,...patch});
    await writeFile(join(stage,".hikoo-skill.json"),JSON.stringify(meta,null,2)+"\n",{mode:0o600});
    await prepareStage?.(stage);
    const result=await readSkill(stage,id);
    if (prior) { await rename(dest,backup); saved=true; }
    try { await rename(stage,dest); } catch(e) { if(saved) await rename(backup,dest);throw e; }
    if(saved)await rm(backup,{recursive:true,force:true});
    return {...result,root:dest};
  } finally { await rm(stage,{recursive:true,force:true}); }
}
export async function inspectSkill(path:string,id:string) {
  const skill=await readSkill(path,id);
  const files=await selectedFiles(skill.root);
  const sizes=await Promise.all(files.map(f=>stat(join(skill.root,f))));
  return {name:skill.name,targetId:skill.targetId,entryFile:"SKILL.md",fileCount:files.length,totalBytes:sizes.reduce((n,s)=>n+s.size,0),warnings:skill.warnings};
}
export async function skillContent(skill:Skill) { return (await checkedFile(skill.root,join(skill.root,"SKILL.md"))).toString("utf8"); }
export async function skillTextFiles(skill:Skill) {
  const entries: [string,string][]=[];
  for (const f of await selectedFiles(skill.root)) {
    if(f!==".hikoo-skill.json")entries.push([f,(await checkedFile(skill.root,join(skill.root,f))).toString("utf8")]);
  }
  return Object.fromEntries(entries);
}

async function createJson(file: string, document: Document) {
  const handle = await open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw alreadyExists("Resource already exists: " + basename(file));
    throw error;
  });
  try {
    try { await handle.writeFile(JSON.stringify(document, null, 2) + "\n"); }
    finally { await handle.close(); }
  } catch (error) {
    await rm(file);
    throw error;
  }
}

export type WorkspaceDocumentInput = Pick<WorkspaceFile, "repos" | "ownership" | "clonedPaths" | "mountedPaths" | "sandbox">;

export async function createWorkspace(home: string, input: WorkspaceDocumentInput & { id?: string; name: string; rootPath: string },
  afterRegister?: (id: string) => Promise<void>) {
  const id = checkId(input.id ?? input.name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64));
  const registration = { specVersion: "1", name: input.name, rootPath: input.rootPath };
  parseJson("workspace", id, registration);
  const { name, repos, clonedPaths, mountedPaths, sandbox, ownership = "in-place" } = input;
  const workspace = workspaceFileForStorage(input.rootPath, { specVersion: "1", id, name, repos, ownership, clonedPaths, mountedPaths, sandbox });
  let rootStat;
  try { rootStat = await stat(input.rootPath); }
  catch (error) {
    if (absent(error)) throw notFound("Workspace rootPath does not exist: " + input.rootPath);
    throw error;
  }
  if (!rootStat.isDirectory()) throw failedPrecondition("rootPath must be an existing directory");
  const registryDir = await directory(home, "workspaces", true), paths = workspacePaths(input.rootPath);
  // Cleanup removes <root>/.hikoo, so it must never be the open home or contain it.
  if (inside(join(await realpath(input.rootPath), ".hikoo"), await realpath(home)))
    throw failedPrecondition("rootPath must not be the folder that holds the Hikoo home");
  const file = join(registryDir, id + ".json");
  const madeMetadata = await mkdir(paths.hikoo, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") return false;
    throw error;
  });
  if (!(await lstat(paths.hikoo)).isDirectory()) throw failedPrecondition("Expected a workspace directory");
  try {
    await createJson(paths.workspace, workspace);
    try {
      await writeResource(home, "workspace", id, registration, { createOnly: true });
      try { await afterRegister?.(id); }
      catch (error) { await rm(file); throw error; }
    } catch (error) {
      await rm(paths.workspace);
      throw error;
    }
  } catch (error) {
    if (madeMetadata) await rmdir(paths.hikoo).catch(() => undefined);
    throw error;
  }
  return { id };
}
