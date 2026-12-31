import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { failedPrecondition, forbidden, invalidArgument, isValidHikooId, REMOTE_ASSET_CHUNK_BYTES,
  type DispatchBaselineManifest, type RemoteLaneMount, type RepoBaselinePin } from "@hikoo-core/ai-law-contracts";
import { inspectWorkspacePath, workspaceRelativePath, workspaceTransferPath, type WorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, KeyedSerialQueue, parseWithSchema, z } from "@hikoo-core/ai-tide-core";

const run = promisify(execFile);
const chunkBytes = REMOTE_ASSET_CHUNK_BYTES;
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const transferId = z.string().uuid();
const workspaceId = z.string().refine(isValidHikooId);
const cacheWrites = new KeyedSerialQueue();
const ignoredPaths = [":(glob)**/.hikoo/**", ":(glob)**/node_modules/**"];
const excluded = (paths: string[]) => [".", ...[...ignoredPaths, ...paths].map(spec => spec.replace(/^:\(/, ":(exclude,"))];
const gitIdentity = { GIT_AUTHOR_NAME: "Hikoo", GIT_AUTHOR_EMAIL: "runtime@hikoo.invalid",
  GIT_COMMITTER_NAME: "Hikoo", GIT_COMMITTER_EMAIL: "runtime@hikoo.invalid" };

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const overrides = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env };
  const { stdout } = await run("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", "-c", "core.quotepath=false", ...args],
    { cwd, env: overrides, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  return stdout.trim();
}

async function scratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "hikoo-bundle-"));
  try { return await fn(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

export function remoteRepoRelativePath(root: string, path: string, platform = process.platform): string {
  const paths = platform === "win32" ? win32 : posix;
  const rel = paths.isAbsolute(path) ? paths.relative(root, path) : path;
  if (rel === "" || rel === ".") throw invalidArgument("A remote repository must be in a subdirectory of the workspace.");
  const canonical = workspaceRelativePath(rel.split(paths.sep).join("/"));
  const parts = canonical.toLowerCase().split("/");
  if ([".hikoo", "docs", "worktrees"].includes(parts[0]) || parts.some(part =>
    /[<>:"|?*]/.test(part) || /[. ]$/.test(part) || /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
    part === ".git" || part === "node_modules")) {
    throw invalidArgument("Remote repositories require a portable workspace-relative path.");
  }
  return canonical;
}

export async function ownedRemoteDirectory(root: string, child: string) {
  if (!isPathWithin(root, child) || child === root) throw forbidden("Remote repository path is outside its workspace.");
  const parts = workspaceRelativePath(relative(root, child).split(sep).join("/")).split("/");
  let path = await realpath(root);
  if (!(await lstat(path)).isDirectory()) throw forbidden("Remote workspace root must be a directory.");
  for (const part of parts) {
    path = join(path, part);
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(path)).isDirectory()) throw forbidden("Remote repository paths cannot contain links.");
  }
  return path;
}

export async function existingRemoteDirectory(root: string, child: string) {
  const path = relative(root, child).split(sep).join("/");
  const checked = await inspectWorkspacePath(await realpath(root), path);
  if (!checked.info.isDirectory()) throw forbidden("The remote directory has been replaced.");
  return checked.path;
}

function transferSpecs(repoPath: string, paths: readonly string[]) {
  const relative = paths.map(workspaceTransferPath);
  const repo = repoPath.toLowerCase();
  if (relative.some(path => repo === path.toLowerCase() || repo.startsWith(path.toLowerCase() + "/")))
    throw invalidArgument("A transfer path cannot contain a Git checkout.");
  return relative.filter(path => path.toLowerCase().startsWith(repo + "/"))
    .map(path => ":(top,literal,icase)" + path.slice(repoPath.length + 1));
}

async function checkGitTransferPaths(repo: string, specs: string[], tree?: string) {
  if (!specs.length) return;
  const args = ["ls-files", "-z", "--", ...specs];
  const tracked = tree ? await scratch(async folder => {
    const env = { GIT_INDEX_FILE: join(folder, "index") };
    await git(repo, ["read-tree", tree], env);
    return git(repo, args, env);
  }) : await git(repo, args);
  if (tracked) throw failedPrecondition("A transfer path contains files tracked by Git.", { code: "ASSET_PATH_TRACKED_BY_GIT" });
}

async function inspectTransferPaths(workspace: WorkspaceFile, sourceRoot: string, outputs: string[]) {
  const assets = new Set((workspace.assetDirs ?? []).map(asset => asset.path));
  const paths = [...assets, ...outputs];
  if (!paths.length) return paths;
  const canonical = await realpath(sourceRoot);
  for (const path of paths) {
    const entry = await inspectWorkspacePath(canonical, workspaceTransferPath(path)).catch(error => {
      if (error.code !== "NOT_FOUND") throw error;
    });
    if (entry && assets.has(path) && !entry.info.isDirectory()) throw invalidArgument("An asset path must be a directory.");
  }
  return paths;
}

export async function assertWorkspaceTransferPaths(root: string, workspace: WorkspaceFile, sourceRoot = root, outputs: string[] = []) {
  const paths = await inspectTransferPaths(workspace, sourceRoot, outputs);
  if (!paths.length) return;
  for (const repo of workspace.repos) {
    const relative = remoteRepoRelativePath(root, repo.path);
    await checkGitTransferPaths(join(sourceRoot, relative), transferSpecs(relative, paths));
  }
}

export async function assertManifestTransferPaths(root: string, manifest: DispatchBaselineManifest, paths: string[]) {
  for (const pin of manifest.repos) {
    const repo = remoteRepoRelativePath(root, pin.relativePath);
    const specs = transferSpecs(repo, paths);
    if (specs.length) await checkGitTransferPaths(await existingRemoteDirectory(root, join(root, repo)), specs);
  }
}

const pendingIndexFailure = () => failedPrecondition("远端暂存区仍有未回传的内容，请先保存暂存区。", { code: "JOB_PENDING_INDEX" });
async function ancestor(repo: string, parent: string, child: string) {
  return git(repo, ["merge-base", "--is-ancestor", parent, child]).then(() => true, error => {
    if (error.code === 1) return false;
    throw error;
  });
}

async function currentTree(repo: string, head: string, paths: string[] = []) {
  return scratch(async dir => {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const index = await gitIndex(repo);
    await copyFile(index, env.GIT_INDEX_FILE).catch(async error => {
      if (error.code !== "ENOENT") throw error;
      await git(repo, ["read-tree", head], env);
    });
    await git(repo, ["reset", head, "--", ...ignoredPaths, ...paths], env);
    await git(repo, ["add", "-A", "--", ...excluded(paths)], env);
    return git(repo, ["write-tree"], env);
  });
}

function gitIndex(repo: string) {
  return git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
}

function returnRef(memberId: string, dispatchId: string) {
  return "refs/hikoo/returned/" + memberId + "/" + dispatchId;
}

function mountedRef(memberId: string) { return "refs/hikoo/mounted/" + memberId; }
function mountedPath(root: string, memberId: string, repoId: string) { return join(root, "worktrees", memberId, repoId); }

function commitTree(repo: string, tree: string, parent: string, date: string) {
  return git(repo, ["commit-tree", tree, "-p", parent, "-m", "Hikoo workspace snapshot"],
    { ...gitIdentity, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

async function exists(repo: string, object: string) {
  return git(repo, ["cat-file", "-e", object + "^{commit}"]).then(() => true, () => false);
}

type Undo = () => Promise<unknown>;

export async function rollbackCheckout(rollback: Undo[], error: unknown): Promise<never> {
  const failures: unknown[] = [];
  for (const undo of rollback.reverse()) await undo().catch(failure => failures.push(failure));
  if (failures.length) throw new AggregateError([error, ...failures], "Remote dispatch failed and could not be fully restored.");
  throw error;
}

async function checkoutBranch(path: string, branch: string, rollback?: Undo[]) {
  const ref = "refs/heads/" + branch;
  const original = await git(path, ["symbolic-ref", "-q", "HEAD"]).catch(() => "");
  if (original === ref) return;
  const create = !await exists(path, ref);
  const prior = rollback && (original ? [original.slice("refs/heads/".length)] : ["--detach", await git(path, ["rev-parse", "HEAD"])]);
  await git(path, ["checkout", "--no-overwrite-ignore", ...(create ? ["-b", branch, "HEAD"] : [branch])]);
  if (prior) rollback?.push(async () => {
    await git(path, ["checkout", "--no-overwrite-ignore", ...prior]);
    if (create) await git(path, ["update-ref", "-d", ref]);
  });
}

async function hasIndependentIndex(path: string, head: string, savedTree?: string) {
  const changes = async (base: string) => (await git(path, ["diff", "--cached", "--no-renames", "--name-only", "-z", base, "--"]))
    .split("\0").filter(Boolean);
  const staged = await changes(head);
  if (!staged.length) return false;
  if (!savedTree) return true;
  const unmatched = new Set(await changes(savedTree));
  return staged.some(file => unmatched.has(file));
}

async function hashFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const pinSchema = z.strictObject({ repoId: workspaceId, relativePath: z.string(), branch: z.string().min(1).max(255),
  hubHeadOid: oid, dispatchBaseOid: oid, isDirtySnapshot: z.boolean(),
  hubDiverged: z.boolean().optional(), deliveredHubOid: oid.optional(), integratedHubOid: oid.optional() });
export const manifestSchema = z.strictObject({ workspaceId, memberId: workspaceId, dispatchId: workspaceId, repos: z.array(pinSchema) });
const coordinates = { memberId: workspaceId, repoId: workspaceId };
const bundleSchema = z.strictObject({ size: z.number().positive().int().safe(), sha256: digest });
const offsetSchema = z.number().nonnegative().int().safe();
const chunkSchema = z.strictObject({ offset: offsetSchema, data: z.string().min(1).max(4 * Math.ceil(chunkBytes / 3)), sha256: digest });
type Bundle = z.infer<typeof bundleSchema>;
type Chunk = z.infer<typeof chunkSchema>;
type ReturnBundle = { id: string; pin: RepoBaselinePin; result: string; info: Bundle; pendingIndex?: boolean };
type Transfer = { pin: RepoBaselinePin; info: Bundle; returned?: { dispatchId: string; result: string; canonical: boolean } };
type Call = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
type ReturnedRef = {
  repoId: string; branch: string; trackingRef: string; hubHeadOid: string; dispatchBaseOid: string;
  workerResultOid: string; changedFiles: number; updatedAt: string;
  archivedPreviousOid?: string; hubDiverged?: boolean; pendingIndex?: boolean;
};
type SnapshotSource = { dir: string; pin: RepoBaselinePin };

async function createBundle(repo: string, path: string, commit: string, base?: string) {
  const effectiveBase = base && base !== commit ? base : undefined;
  const ref = "refs/hikoo/bundle/" + randomUUID();
  await git(repo, ["update-ref", ref, commit]);
  try { await git(repo, ["bundle", "create", path, ref, ...(effectiveBase ? ["^" + effectiveBase] : [])]); }
  finally { await git(repo, ["update-ref", "-d", ref, commit]); }
}

async function verifyBundle(repo: string, path: string, expected: string) {
  const heads = await git(repo, ["bundle", "list-heads", path]);
  const [commit, ref] = heads.split(" ");
  if (commit !== expected || !/^refs\/hikoo\/bundle\/[0-9a-f-]{36}$/.test(ref ?? "")) throw invalidArgument("Git bundle tip does not match the manifest.");
  await git(repo, ["bundle", "verify", path]);
  return ref;
}

async function bundleInfo(path: string): Promise<Bundle> {
  return { size: (await stat(path)).size, sha256: await hashFile(path) };
}

async function readChunk(path: string, offset: number): Promise<Chunk> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(chunkBytes);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (bytesRead === 0) throw invalidArgument("Git bundle chunk is out of range.");
    const bytes = buffer.subarray(0, bytesRead);
    return { offset, data: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally { await file.close(); }
}

async function writeChunk(path: string, raw: unknown, size: number) {
  const chunk = parseWithSchema(chunkSchema, raw);
  const bytes = Buffer.from(chunk.data, "base64");
  if (bytes.length !== Math.min(chunkBytes, size - chunk.offset) || chunk.offset % chunkBytes !== 0 ||
      createHash("sha256").update(bytes).digest("hex") !== chunk.sha256) throw invalidArgument("Git bundle chunk failed validation.");
  const file = await open(path, "r+");
  try {
    if ((await file.stat()).size !== chunk.offset) throw invalidArgument("Unexpected Git bundle chunk offset.");
    if ((await file.write(bytes, 0, bytes.length, chunk.offset)).bytesWritten !== bytes.length) throw failedPrecondition("Could not write the full Git bundle chunk.");
  } finally { await file.close(); }
}

async function checkBundle(path: string, info: Bundle) {
  if ((await stat(path)).size !== info.size || await hashFile(path) !== info.sha256) throw invalidArgument("Git bundle checksum mismatch.");
}

// Older writers linked directly to the shared bare repository. Move only this lane's
// worktree metadata, publishing each pointer after its HEAD and index are in place.
async function adoptWriter(root: string, shared: string, repo: string, path: string) {
  const refs = await git(shared, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads",
    "refs/remotes/hub", "refs/hikoo/returned", "refs/hikoo/mounted"]);
  for (const row of refs.split("\n").filter(Boolean)) {
    const [ref, value] = row.split(" ");
    await git(repo, ["update-ref", ref, value]);
  }
  const entries = await git(shared, ["worktree", "list", "--porcelain", "-z"]);
  const mounts = entries.split("\0").filter(row => row.startsWith("worktree ")).map(row => row.slice(9))
    .filter(dir => isPathWithin(join(root, "worktrees"), dir));
  const worktrees = await ownedRemoteDirectory(repo, join(repo, "worktrees"));
  for (const dir of [...mounts, path]) {
    const old = await realpath(await git(dir, ["rev-parse", "--absolute-git-dir"]));
    if (!isPathWithin(join(shared, "worktrees"), old)) {
      if (dir !== path && isPathWithin(worktrees, old)) continue;
      throw forbidden("Unexpected lane worktree metadata.");
    }
    const target = await mkdtemp(join(worktrees, "lane-"));
    await cp(old, target, { recursive: true });
    const pointer = join(dir, ".git." + randomUUID());
    await writeFile(pointer, "gitdir: " + target + "\n", { flag: "wx", mode: 0o600 });
    await rename(pointer, join(dir, ".git"));
  }
}

export class RemoteWorkspaceSync {
  private readonly writes = new KeyedSerialQueue();
  private readonly configured = new Set<string>();

  async snapshot(root: string, workspace: WorkspaceFile, sourceRoot = root, memberCwd?: string, memberId?: string,
    outputs: string[] = []): Promise<SnapshotSource[]> {
    const transferPaths = await inspectTransferPaths(workspace, sourceRoot, outputs);
    return Promise.all(workspace.repos.map(async repo => {
      const relativePath = remoteRepoRelativePath(root, repo.path);
      const mounted = memberId && memberCwd && isPathWithin(mountedPath(sourceRoot, memberId, repo.id), memberCwd) &&
        await git(memberCwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
      const dir = await realpath(mounted && resolve(mounted) === mountedPath(sourceRoot, memberId!, repo.id) ? mounted : resolve(sourceRoot, relativePath));
      if (!isPathWithin(await realpath(sourceRoot), dir) || dir !== await realpath(await git(dir, ["rev-parse", "--show-toplevel"])))
        throw forbidden("Remote sync requires a Git repository inside the workspace.");
      const paths = transferSpecs(relativePath, transferPaths);
      await checkGitTransferPaths(dir, paths);
      const hubHeadOid = await git(dir, ["rev-parse", "--verify", "HEAD"]);
      const headTree = await git(dir, ["rev-parse", hubHeadOid + "^{tree}"]);
      await checkGitTransferPaths(dir, paths, hubHeadOid);
      const tree = await currentTree(dir, hubHeadOid, paths);
      const isDirtySnapshot = headTree !== tree;
      const dispatchBaseOid = isDirtySnapshot
        ? await commitTree(dir, tree, hubHeadOid, await git(dir, ["show", "-s", "--format=%cI", hubHeadOid])) : hubHeadOid;
      const branch = await git(dir, ["symbolic-ref", "--short", "HEAD"]).catch(() => repo.defaultBranch ?? "detached");
      const pin = { repoId: repo.id, relativePath, branch, hubHeadOid, dispatchBaseOid, isDirtySnapshot };
      return { dir, pin };
    }));
  }

  async assertNoIndependentIndex(root: string, manifest: DispatchBaselineManifest, transferPaths: string[]) {
    for (const pin of manifest.repos) {
      const path = remoteRepoRelativePath(root, pin.relativePath);
      const owned = await existingRemoteDirectory(root, join(root, path));
      const mounted = mountedPath(root, manifest.memberId, pin.repoId);
      const checkouts = [owned];
      if (await lstat(join(mounted, ".git")).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      })) checkouts.push(await existingRemoteDirectory(root, mounted));
      for (const checkout of checkouts) {
        const head = await git(checkout, ["rev-parse", "HEAD"]);
        if (await hasIndependentIndex(checkout, head) &&
            await hasIndependentIndex(checkout, head, await currentTree(checkout, head, transferSpecs(path, transferPaths))))
          throw pendingIndexFailure();
      }
    }
  }

  async sync(root: string, workspace: WorkspaceFile, memberId: string, dispatchId: string, call: Call,
    sources?: SnapshotSource[], outputs: string[] = []): Promise<DispatchBaselineManifest> {
    const repos = sources ?? await this.snapshot(root, workspace, root, undefined, undefined, outputs);
    const manifest = parseWithSchema(manifestSchema, { workspaceId: workspace.id, memberId, dispatchId, repos: repos.map(repo => repo.pin) });
    for (const { dir, pin } of repos) {
      const coords = { workspaceId: workspace.id, memberId, repoId: pin.repoId };
      const known = await call<{ tip: boolean; head: boolean; previous?: string }>("remote.workspace.bundle.has", { ...coords, pin });
      if (known.tip || (known.head && pin.hubHeadOid === pin.dispatchBaseOid)) continue;
      const previous = known.previous && oid.safeParse(known.previous).success && await exists(dir, known.previous) &&
        await git(dir, ["merge-base", "--is-ancestor", known.previous, pin.dispatchBaseOid]).then(() => true, () => false) ? known.previous : undefined;
      if (previous === pin.dispatchBaseOid) continue;
      await scratch(async folder => {
        const path = join(folder, "dispatch.bundle");
        await createBundle(dir, path, pin.dispatchBaseOid, known.head ? pin.hubHeadOid : previous);
        const info = await bundleInfo(path), id = randomUUID();
        try {
          await call("remote.workspace.bundle.begin", { ...coords, id, info, pin });
          for (let offset = 0; offset < info.size; offset += chunkBytes) {
            await call("remote.workspace.bundle.write", { ...coords, id, chunk: await readChunk(path, offset) });
          }
          await call("remote.workspace.bundle.finish", { ...coords, id });
        } finally { await call("remote.workspace.bundle.drop", { ...coords, id }).catch(() => {}); }
      });
    }
    return await call<DispatchBaselineManifest | undefined>("remote.workspace.applyBaseline", manifest) ?? manifest;
  }

  async collect(root: string, workspace: WorkspaceFile, memberId: string, call: Call,
    lane?: RemoteLaneMount, kind: "lane" | "env" | "snapshot" = "lane",
    snapshotPins: RepoBaselinePin[] = []): Promise<ReturnedRef[]> {
    const rows: ReturnedRef[] = [];
    for (const repo of workspace.repos) {
      const coords = { workspaceId: workspace.id, memberId, repoId: repo.id };
      const snapshotPin = snapshotPins.find(pin => pin.repoId === repo.id);
      if (kind === "snapshot" && !snapshotPin) continue;
      const returned = await call<ReturnBundle | ReturnBundle[] | null>(
        kind === "snapshot" ? "remote.workspace.bundle.snapshot" : "remote.workspace.bundle.collect", { ...coords, includeMounted: true,
          ...(kind === "snapshot" && { snapshotPin }) });
      const bundles = Array.isArray(returned) ? returned : returned ? [returned] : [];
      try {
        for (const bundle of bundles) {
          const id = transferId.parse(bundle.id);
          const pin = pinSchema.parse(bundle.pin);
          const result = oid.parse(bundle.result);
          const info = bundleSchema.parse(bundle.info);
          const dir = await realpath(resolve(root, remoteRepoRelativePath(root, repo.path)));
          if (!isPathWithin(await realpath(root), dir) || pin.repoId !== repo.id || !await exists(dir, pin.dispatchBaseOid))
            throw invalidArgument("Returned Git bundle has no matching dispatch baseline.");
          const canonicalLane = lane && kind === "lane" && lane.mode !== "legacy-seat" && pin.branch === lane.branch;
          const trackingRef = kind === "snapshot" ? "refs/hikoo/snapshots/" + memberId
            : kind === "env" ? "refs/remotes/hikoo/env/" + (lane?.id ?? memberId) + "/" + repo.id
            : canonicalLane ? "refs/remotes/hikoo/lane/" + lane.id : "refs/remotes/hikoo/" + memberId + "/" + pin.branch;
          await git(dir, ["check-ref-format", trackingRef]);
          let archivedPreviousOid: string | undefined;
          const changedFiles = await scratch(async folder => {
            const path = join(folder, "returned.bundle");
            await (await open(path, "wx", 0o600)).close();
            for (let offset = 0; offset < info.size; offset += chunkBytes) {
              const chunk = await call<Chunk>("remote.workspace.bundle.read", { ...coords, id, offset });
              await writeChunk(path, chunk, info.size);
            }
            await checkBundle(path, info);
            const ref = await verifyBundle(dir, path, result);
            await git(dir, ["fetch", "--no-tags", "--no-write-fetch-head", path, ref]);
            await this.writes.run(dir + ":" + trackingRef, async () => {
              const old = await git(dir, ["rev-parse", "--verify", trackingRef]).catch(() => undefined);
              if (canonicalLane && old && !await ancestor(dir, old, result) && !await ancestor(dir, old, "HEAD")) {
                const archive = "refs/hikoo/archive/lane/" + lane.id + "/";
                await git(dir, ["update-ref", archive + Date.now() + "-" + old.slice(0, 12), old]);
                const refs = (await git(dir, ["for-each-ref", "--sort=-refname", "--format=%(refname)", archive])).split("\n");
                for (const stale of refs.slice(32)) await git(dir, ["update-ref", "-d", stale]);
                archivedPreviousOid = old;
              }
              await git(dir, ["update-ref", trackingRef, result, old ?? ""]);
            });
            const base = canonicalLane ? await git(dir, ["merge-base", pin.dispatchBaseOid, result]) : pin.dispatchBaseOid;
            return (await git(dir, ["diff", "--name-only", "-z", base, result, "--"])).split("\0").filter(Boolean).length;
          });
          if (kind !== "snapshot" && Array.isArray(returned)) await call("remote.workspace.bundle.ack", { ...coords, id });
          rows.push({ repoId: repo.id, branch: pin.branch, trackingRef, hubHeadOid: pin.hubHeadOid,
            dispatchBaseOid: pin.dispatchBaseOid, workerResultOid: result, changedFiles, updatedAt: new Date().toISOString(),
            ...(bundle.pendingIndex === true && { pendingIndex: true }),
            ...(archivedPreviousOid && { archivedPreviousOid }), ...(pin.hubDiverged !== undefined && { hubDiverged: pin.hubDiverged }) });
        }
      } finally {
        await Promise.all(bundles.map(({ id }) => call("remote.workspace.bundle.drop", { ...coords, id }).catch(() => {})));
      }
    }
    return rows;
  }

  async snapshotOnHub(root: string, workspace: WorkspaceFile, memberId: string, pins: RepoBaselinePin[], call: Call) {
    const parsed = pins.map(pin => pinSchema.parse(pin));
    const sources = workspace.repos.map(repo => {
      const relativePath = remoteRepoRelativePath(root, repo.path);
      const pin = parsed.find(pin => pin.repoId === repo.id && pin.relativePath === relativePath);
      if (!pin) throw failedPrecondition("The authoritative snapshot did not include " + repo.id + ".");
      return { dir: resolve(root, relativePath), pin };
    });
    const known = await Promise.all(sources.map(({ dir, pin }) => exists(dir, pin.dispatchBaseOid)));
    await this.collect(root, workspace, memberId, call, undefined, "snapshot", sources.filter((_row, index) => !known[index]).map(({ pin }) => pin));
    return sources;
  }

  async integratedReturns(root: string, workspace: WorkspaceFile, manifest: DispatchBaselineManifest, input: unknown) {
    const candidates = parseWithSchema(z.array(z.object({ repoId: workspaceId, workerResultOid: oid })), input);
    const integrated = await Promise.all(candidates.map(async ({ repoId, workerResultOid }) => {
      const pin = manifest.repos.find(row => row.repoId === repoId);
      const repo = workspace.repos.find(row => row.id === repoId);
      if (!repo || pin?.hubDiverged !== false) return;
      const dir = await realpath(resolve(root, remoteRepoRelativePath(root, repo.path)));
      if (!isPathWithin(await realpath(root), dir)) throw forbidden("Repository is outside the workspace.");
      if (await exists(dir, workerResultOid) && await ancestor(dir, workerResultOid, pin.hubHeadOid)) return { repoId, workerResultOid };
    }));
    return integrated.filter(row => row !== undefined);
  }

  async prepareLocalLane(root: string, workspace: WorkspaceFile, mount: RemoteLaneMount, sources?: SnapshotSource[], preserve = false) {
    const base = await ownedRemoteDirectory(root, join(root, "lanes", mount.id));
    const plans = [];
    for (const repo of workspace.repos) {
      const relativePath = remoteRepoRelativePath(root, repo.path);
      const dir = await realpath(resolve(root, relativePath));
      const path = join(base, relativePath);
      if (!isPathWithin(await realpath(root), dir) || isPathWithin(base, dir))
        throw forbidden("The lane source repository must be in the workspace root.");
      if (dirname(path) !== base) await ownedRemoteDirectory(base, dirname(path));
      const canonicalRepo = await realpath(await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
      const existing = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (existing) {
        if (!existing.isDirectory() || await realpath(await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== canonicalRepo ||
            await realpath(await git(path, ["rev-parse", "--show-toplevel"])) !== await realpath(path))
          throw failedPrecondition("The lane checkout path already exists: " + relativePath);
      }
      const tip = sources?.find(row => row.pin.repoId === repo.id)?.pin.dispatchBaseOid;
      if (mount.mode === "lane-mirror" && !tip) throw failedPrecondition("The authoritative lane snapshot is unavailable.");
      const unchanged = Boolean(tip && existing && await git(path, ["rev-parse", "HEAD"]) === tip &&
        !await git(path, ["symbolic-ref", "-q", "HEAD"]).catch(() => ""));
      plans.push({ dir, path, existing, tip, unchanged });
    }
    if (preserve && plans.some(plan => !plan.unchanged)) return { deferred: true };
    for (const { dir, path, existing, tip, unchanged } of plans) {
      if (mount.mode === "lane-writer") {
        if (existing) await checkoutBranch(path, mount.branch);
        else if (await exists(dir, "refs/heads/" + mount.branch))
          await git(dir, ["worktree", "add", "--", path, mount.branch]);
        else await git(dir, ["worktree", "add", "-b", mount.branch, "--", path, "HEAD"]);
      } else if (tip && !unchanged) {
        if (existing) await git(path, ["checkout", "--detach", "--no-overwrite-ignore", tip]);
        else await git(dir, ["worktree", "add", "--detach", "--", path, tip]);
      }
    }
  }

  async checkoutLane(cache: string, root: string, manifest: DispatchBaselineManifest, mount: RemoteLaneMount,
    previous?: DispatchBaselineManifest, cleanEnvironment = false, rollback: Undo[] = [],
    transferPaths: string[] = []): Promise<DispatchBaselineManifest> {
    const privateCache = (mount.mode !== "lane-mirror" || cleanEnvironment) && await ownedRemoteDirectory(root, join(root, ".hikoo"));
    const plans = await Promise.all(manifest.repos.map(async pin => {
      const shared = await this.cacheRepo(cache, pin.repoId);
      const repo = privateCache ? await this.cacheRepo(privateCache, pin.repoId, shared) : shared;
      const path = join(root, remoteRepoRelativePath(root, pin.relativePath));
      if (!await exists(repo, pin.dispatchBaseOid)) throw failedPrecondition("The lane baseline has not been transferred.");
      const paths = transferSpecs(pin.relativePath, transferPaths);
      await checkGitTransferPaths(repo, paths, pin.dispatchBaseOid);
      if (dirname(path) !== root) await ownedRemoteDirectory(root, dirname(path));
      const directory = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (directory && !directory.isDirectory()) throw forbidden("Lane checkout is not a directory.");
      const gitEntry = directory && await lstat(join(path, ".git")).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (!gitEntry && directory && (await readdir(path)).length) throw failedPrecondition("The lane checkout directory is not empty.");
      if (gitEntry) {
        const common = await realpath(await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
        if (privateCache && common === await realpath(shared)) await adoptWriter(root, shared, repo, path);
        else if (common !== await realpath(repo)) throw failedPrecondition("The existing lane checkout uses another Git repository.");
      }
      await git(repo, ["check-ref-format", "refs/heads/" + mount.branch]);
      await git(repo, ["check-ref-format", "refs/remotes/hub/" + pin.branch]);
      if (gitEntry) await checkGitTransferPaths(path, paths);
      return { repo, path, pin, paths, ready: Boolean(gitEntry) };
    }));
    const repos: RepoBaselinePin[] = [];
    try {
      for (const { repo, path, pin, paths, ready } of plans) {
        const deliveredHubOid = pin.dispatchBaseOid;
        if (mount.mode === "lane-mirror") {
          if (ready) {
            if (cleanEnvironment) {
              await git(path, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "."]);
              await git(path, ["clean", "-fd", "--", ...excluded(paths)]);
            }
            const old = await git(path, ["rev-parse", "HEAD"]);
            await git(path, ["checkout", "--detach", "--no-overwrite-ignore", deliveredHubOid]);
            rollback.push(() => git(path, ["checkout", "--detach", "--no-overwrite-ignore", old]));
          } else {
            await git(repo, ["worktree", "add", "--detach", "--", path, deliveredHubOid]);
            rollback.push(() => git(repo, ["worktree", "remove", "--", path]));
          }
          repos.push(pin);
          continue;
        }
        const hubRef = "refs/remotes/hub/" + pin.branch;
        const oldHub = await git(repo, ["rev-parse", "--verify", hubRef]).catch(() => undefined);
        await git(repo, ["update-ref", hubRef, deliveredHubOid]);
        rollback.push(() => git(repo, ["update-ref", ...(oldHub ? [hubRef, oldHub] : ["-d", hubRef]), deliveredHubOid]));
        const branch = "refs/heads/" + mount.branch;
        if (!ready) {
          const create = !await exists(repo, branch);
          await git(repo, ["worktree", "add", ...(create ? ["-b", mount.branch] : []), "--", path, create ? deliveredHubOid : mount.branch]);
          rollback.push(async () => {
            await git(repo, ["worktree", "remove", "--", path]);
            if (create) await git(repo, ["update-ref", "-d", branch, deliveredHubOid]);
          });
          if (create) {
            repos.push({ ...pin, deliveredHubOid, integratedHubOid: deliveredHubOid, hubDiverged: false });
            continue;
          }
        } else await checkoutBranch(path, mount.branch, rollback);
        const head = await git(path, ["rev-parse", "HEAD"]);
        let integratedHubOid: string | undefined = deliveredHubOid;
        let hubDiverged = !await ancestor(repo, deliveredHubOid, head);
        const old = previous?.repos.find(row => row.repoId === pin.repoId);
        const priorSnapshot = old?.isDirtySnapshot && old.dispatchBaseOid === head && old.integratedHubOid === head && head !== deliveredHubOid;
        if (hubDiverged || priorSnapshot) {
          const tree = await currentTree(path, head, paths);
          const clean = tree === await git(path, ["rev-parse", head + "^{tree}"]);
          const previousReturn = previous && (await git(repo, ["rev-parse", "--verify",
            returnRef(previous.memberId, previous.dispatchId)]).catch(() => undefined));
          const saved = previousReturn && await ancestor(repo, previousReturn, deliveredHubOid) ? previousReturn : undefined;
          const acknowledged = saved && tree === await git(repo, ["rev-parse", saved + "^{tree}"]);
          const replace = priorSnapshot && clean && !await hasIndependentIndex(path, head);
          if (replace || (hubDiverged && await ancestor(repo, head, deliveredHubOid) && (clean || acknowledged))) {
            if (!replace && await hasIndependentIndex(path, head, saved))
              throw failedPrecondition("泳道存在尚未合入的暂存内容。请先检查并保存暂存区，再同步主控变更。");
            const index = await gitIndex(path);
            const bytes = await readFile(index);
            if (clean) await git(path, ["checkout", "-B", mount.branch, "--no-overwrite-ignore", deliveredHubOid]);
            else if (previousReturn) await this.advanceAcknowledged(path, branch, head, previousReturn, deliveredHubOid);
            rollback.push(async () => {
              await git(path, ["read-tree", "--reset", "-u", tree]);
              await git(path, ["update-ref", branch, head, deliveredHubOid]);
              await writeFile(index, bytes);
            });
            hubDiverged = false;
          } else if (priorSnapshot) {
            // The withdrawn snapshot is still mounted until its local edits are resolved.
            repos.push({ ...old, deliveredHubOid, hubDiverged: true });
            continue;
          } else {
            integratedHubOid = await git(repo, ["merge-base", deliveredHubOid, head]).catch(error => {
              if (error.code !== 1) throw error;
              return undefined;
            });
          }
        }
        repos.push({ ...pin, deliveredHubOid, integratedHubOid, hubDiverged });
      }
      return { ...manifest, repos };
    } catch (error) { return rollbackCheckout(rollback, error); }
  }

  private async advanceAcknowledged(path: string, branch: string, head: string, prior: string, next: string) {
    const index = await gitIndex(path);
    const saved = await readFile(index);
    let updated = false;
    try {
      // The working files already match the acknowledged tree. Let Git check for
      // collisions against it before applying the new tree to the live files.
      await git(path, ["read-tree", prior]);
      await git(path, ["update-index", "--refresh"]);
      await git(path, ["read-tree", "-m", "-u", prior, next]);
      updated = true;
      await git(path, ["update-ref", branch, next, head]);
    } catch (error) {
      try {
        if (updated) await git(path, ["read-tree", "-m", "-u", next, prior]);
      } finally { await writeFile(index, saved); }
      throw error;
    }
  }

  async checkout(cache: string, root: string, manifest: DispatchBaselineManifest, previous: DispatchBaselineManifest | undefined,
    persist: () => Promise<void>, transferPaths: string[] = []) {
    const dispatchRef = "refs/hikoo/dispatch/" + manifest.memberId + "/" + manifest.dispatchId;
    const plans = await Promise.all(manifest.repos.map(async pin => {
      const repo = await this.cacheRepo(cache, pin.repoId);
      if (!await exists(repo, pin.dispatchBaseOid)) throw failedPrecondition("The remote dispatch baseline has not been transferred.");
      const path = join(root, remoteRepoRelativePath(root, pin.relativePath));
      const paths = transferSpecs(pin.relativePath, transferPaths);
      await checkGitTransferPaths(repo, paths, pin.dispatchBaseOid);
      if (dirname(path) !== root) await ownedRemoteDirectory(root, dirname(path));
      const folder = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (folder && !folder.isDirectory()) throw forbidden("Remote checkout is not a directory.");
      const old = previous?.repos.find(row => row.repoId === pin.repoId);
      const saved = await git(repo, ["rev-parse", "--verify", dispatchRef]).catch(() => undefined);
      if (saved && saved !== pin.dispatchBaseOid) throw failedPrecondition("The dispatch ID already has a different baseline.");
      if (!await lstat(join(path, ".git")).then(() => true, () => false)) {
        if (folder && (await readdir(path)).length) throw failedPrecondition("The remote checkout directory is not empty.");
        return { pin, repo, path, paths, saved, original: undefined };
      }
      const head = await git(path, ["rev-parse", "HEAD"]);
      const headTree = await git(path, ["rev-parse", "HEAD^{tree}"]);
      await checkGitTransferPaths(path, paths);
      const tree = await currentTree(path, head, paths);
      const dirty = head !== old?.dispatchBaseOid || tree !== headTree;
      if (dirty && (!previous || old?.relativePath !== pin.relativePath ||
        tree !== await git(repo, ["rev-parse", "--verify", returnRef(manifest.memberId, previous.dispatchId) + "^{tree}"]).catch(() => undefined)))
        throw failedPrecondition("The remote checkout has changes based on an earlier dispatch.");
      const branch = await git(path, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => undefined);
      const index = await gitIndex(path);
      return { pin, repo, path, paths, saved, original: { head, headTree, tree, branch, index, bytes: await readFile(index), dirty } };
    }));
    const rollback: Array<() => Promise<unknown>> = [];
    try {
      for (const { pin, repo, path, paths, original } of plans) {
        if (!original) {
          await git(repo, ["worktree", "add", "--detach", path, pin.dispatchBaseOid]);
          rollback.push(() => git(repo, ["worktree", "remove", "--force", "--", path]));
        } else if (original.dirty || original.head !== pin.dispatchBaseOid) {
          rollback.push(async () => {
            await git(path, ["checkout", "--force", "--detach", original.head]);
            if (original.tree !== original.headTree) await git(path, ["read-tree", "--reset", "-u", original.tree]);
            if (original.branch) await git(path, ["symbolic-ref", "HEAD", original.branch]);
            await writeFile(original.index, original.bytes);
          });
          if (original.dirty) {
            await git(path, ["reset", "--hard", original.head]);
            await git(path, ["clean", "-fd", "--", ...excluded(paths)]);
          }
          await git(path, ["checkout", "--detach", "--no-overwrite-ignore", pin.dispatchBaseOid]);
        }
      }
      for (const { pin, repo, saved } of plans) {
        if (saved) continue;
        await git(repo, ["update-ref", dispatchRef, pin.dispatchBaseOid, ""]);
        rollback.push(() => git(repo, ["update-ref", "-d", dispatchRef, pin.dispatchBaseOid]));
      }
      await persist();
    } catch (error) {
      return rollbackCheckout(rollback, error);
    }
  }

  private cacheRepo(cache: string, repoId: string, shared?: string) {
    const folder = join(cache, "repos", repoId);
    return cacheWrites.run(folder, async () => {
      await ownedRemoteDirectory(cache, folder);
      if (!await lstat(join(folder, "HEAD")).then(() => true, () => false)) {
        await git(folder, ["init", "--bare"]);
        this.configured.delete(folder);
      }
      if (!this.configured.has(folder)) {
        if (shared) await writeFile(join(folder, "objects", "info", "alternates"), join(shared, "objects") + "\n",
          { flag: "wx" }).catch(error => { if (error.code !== "EEXIST") throw error; });
        await git(folder, ["config", "--local", "core.autocrlf", "false"]);
        await git(folder, ["config", "--local", "core.longpaths", "true"]);
        this.configured.add(folder);
      }
      return folder;
    });
  }

  async bundle(cache: string, root: string, method: string, raw: Record<string, unknown>, manifest?: DispatchBaselineManifest,
    mount?: RemoteLaneMount, transferPaths: string[] = [], transferRoot?: string) {
    const { memberId, repoId } = parseWithSchema(z.object(coordinates), raw);
    const repo = await this.cacheRepo(cache, repoId);
    const transfers = transferRoot ? await ownedRemoteDirectory(transferRoot, join(transferRoot, "bundles", repoId))
      : await ownedRemoteDirectory(cache, join(cache, "bundles", memberId, repoId));
    const { id, pin, info } = parseWithSchema(z.object({ id: transferId.optional(), pin: pinSchema.optional(), info: bundleSchema.optional() }), raw);
    const path = id && join(transfers, id + ".bundle");
    const metadata = id && join(transfers, id + ".json");
    if (method === "has" && pin) {
      const tipProbe = exists(repo, pin.dispatchBaseOid);
      const headProbe = pin.hubHeadOid === pin.dispatchBaseOid ? tipProbe : exists(repo, pin.hubHeadOid);
      const [tip, head] = await Promise.all([tipProbe, headProbe]);
      const previous = manifest?.repos.find(row => row.repoId === repoId)?.dispatchBaseOid;
      // A saved pin for the requested tip must agree with its object probe.
      return { tip, head, previous: !tip && previous === pin.dispatchBaseOid ? undefined : previous };
    }
    if (method === "collect" || method === "snapshot") {
      const pin = manifest?.repos.find(row => row.repoId === repoId);
      const includeMounted = raw.includeMounted === true;
      if (!manifest || !pin) return includeMounted ? [] : null;
      const snapshotPin = method === "snapshot" ? parseWithSchema(pinSchema, raw.snapshotPin) : undefined;
      const checkout = join(root, remoteRepoRelativePath(root, pin.relativePath));
      if (snapshotPin && (snapshotPin.repoId !== pin.repoId || snapshotPin.relativePath !== pin.relativePath ||
          !await exists(checkout, snapshotPin.dispatchBaseOid))) throw invalidArgument("Unknown authoritative snapshot.");
      const plan = [{ dir: checkout, pin, canonical: true }];
      const mounted = mountedPath(root, memberId, repoId);
      if (method !== "snapshot" && includeMounted && await lstat(join(mounted, ".git")).then(() => true, () => false)) {
        const branch = await git(mounted, ["branch", "--show-current"]);
        const dispatchBaseOid = await git(mounted, ["rev-parse", "--verify", mountedRef(memberId)])
          .catch(() => git(mounted, ["merge-base", "HEAD", pin.dispatchBaseOid]));
        plan.push({ dir: mounted, pin: { ...pin, branch: branch || pin.branch, dispatchBaseOid }, canonical: false });
      }
      const bundles: ReturnBundle[] = [];
      const staged: string[] = [];
      try {
        for (const { dir, pin: baseline, canonical } of plan) {
          const head = snapshotPin?.hubHeadOid ?? await git(dir, ["rev-parse", "HEAD"]);
          const paths = transferSpecs(baseline.relativePath, transferPaths);
          await checkGitTransferPaths(dir, paths, head);
          if (!snapshotPin) await checkGitTransferPaths(dir, paths);
          const tree = snapshotPin ? await git(dir, ["rev-parse", snapshotPin.dispatchBaseOid + "^{tree}"]) : await currentTree(dir, head, paths);
          const clean = tree === await git(dir, ["rev-parse", head + "^{tree}"]);
          const preserveHistory = mount !== undefined || method === "snapshot";
          const base = preserveHistory ? await git(dir, ["merge-base", baseline.dispatchBaseOid, head]) : baseline.dispatchBaseOid;
          const pendingIndex = method === "collect" && await hasIndependentIndex(dir, head, tree);
          if (pendingIndex && transferRoot) throw pendingIndexFailure();
          if (method !== "snapshot" && (preserveHistory ? clean && head === base
            : tree === await git(dir, ["rev-parse", base + "^{tree}"]))) {
            if (pendingIndex) throw failedPrecondition("远端暂存区仍有未回传的内容，请先保存暂存区。");
            continue;
          }
          const branch = canonical && mount?.mode === "lane-writer" ? mount.branch : baseline.branch;
          if (bundles.some(bundle => bundle.pin.branch === branch))
            throw failedPrecondition("The remote checkout and mounted worktree have changes on the same return branch.");
          const result = snapshotPin?.dispatchBaseOid ?? (preserveHistory && clean ? head : await commitTree(dir, tree, preserveHistory ? head : base,
            await git(dir, ["show", "-s", "--format=%cI", preserveHistory ? head : base])));
          const id = randomUUID(), file = join(transfers, id + ".bundle"), meta = join(transfers, id + ".json");
          staged.push(file, meta);
          await createBundle(dir, file, result, result === base ? undefined : base);
          const info = await bundleInfo(file);
          const transfer: Transfer = { pin: { ...baseline, branch }, info, returned: { dispatchId: manifest.dispatchId, result, canonical } };
          await writeFile(meta, JSON.stringify(transfer), { flag: "wx", mode: 0o600 });
          bundles.push({ id, pin: transfer.pin, result, info, ...(pendingIndex && { pendingIndex }) });
        }
        return includeMounted ? bundles : bundles[0] ?? null;
      } catch (error) {
        await Promise.allSettled(staged.map(file => rm(file, { force: true })));
        throw error;
      }
    }
    if (!id || !path || !metadata) throw invalidArgument("A Git bundle transfer ID is required.");
    return this.writes.run(path, async () => {
      if (method === "read") return readChunk(path, offsetSchema.parse(raw.offset));
      if (method === "drop") {
        await rm(path, { force: true });
        await rm(metadata, { force: true });
        return true;
      }
      if (method === "begin" && pin && info && pin.repoId === repoId) {
        await (await open(path, "wx", 0o600)).close();
        const file = await open(metadata, "wx", 0o600);
        try { await file.writeFile(JSON.stringify({ pin, info })); }
        finally { await file.close(); }
        return true;
      }
      const file = await open(metadata, "r");
      let staged: Transfer;
      try { staged = JSON.parse(await file.readFile("utf8")); }
      finally { await file.close(); }
      if (method === "ack" && staged.returned) {
        if (staged.returned.canonical && staged.returned.dispatchId === manifest?.dispatchId)
          await git(join(root, remoteRepoRelativePath(root, staged.pin.relativePath)),
            ["update-ref", returnRef(manifest.memberId, staged.returned.dispatchId), staged.returned.result]);
        return true;
      }
      if (method === "write") {
        await writeChunk(path, raw.chunk, staged.info.size);
        return true;
      }
      if (method === "finish") {
        await checkBundle(path, staged.info);
        const ref = await verifyBundle(repo, path, staged.pin.dispatchBaseOid);
        await git(repo, ["fetch", "--no-tags", "--no-write-fetch-head", path, ref + ":refs/hikoo/incoming/" + id]);
        return true;
      }
      throw invalidArgument("Unsupported Git bundle operation.");
    });
  }

  async manageWorktree(root: string, memberId: string, repos: WorkspaceFile["repos"],
    raw: Record<string, unknown>, manifest?: DispatchBaselineManifest) {
    const action = parseWithSchema(z.enum(["list", "create", "remove"]), raw.action);
    if (raw.memberId !== undefined && raw.memberId !== memberId) throw forbidden("Remote worktrees are scoped to your seat.");
    const pathFor = (repo: string) => mountedPath(root, memberId, repo);
    if (action === "list") {
      const rows = await Promise.all(repos.map(async repo => {
        const path = pathFor(repo.id);
        if (!await lstat(join(path, ".git")).then(() => true, () => false)) return;
        return { repoId: repo.id, path, branch: await git(path, ["branch", "--show-current"]) };
      }));
      return { action, worktrees: rows.flatMap(row => row ? [row] : []) };
    }
    const { repoId, branch, from } = parseWithSchema(z.object({ repoId: workspaceId,
      branch: z.string().min(1).optional(), from: z.string().min(1).optional() }), raw);
    const repo = repos.find(row => row.id === repoId)?.path, path = pathFor(repoId);
    if (!repo) throw invalidArgument("Unknown remote worktree repository.");
    await ownedRemoteDirectory(root, dirname(path));
    if (action === "remove") {
      await git(repo, ["worktree", "remove", "--", path]);
      await git(repo, ["update-ref", "-d", mountedRef(memberId)]);
      return { action, repoId, memberId, removed: true };
    }
    if (!branch) throw invalidArgument("A worktree branch is required.");
    await git(repo, ["check-ref-format", "refs/heads/" + branch]);
    const base = from ?? manifest?.repos.find(pin => pin.repoId === repoId)?.dispatchBaseOid;
    if (!base) throw failedPrecondition("Prepare a dispatch baseline before mounting a remote worktree.");
    const start = await git(repo, ["rev-parse", "--verify", "--end-of-options", base + "^{commit}"]);
    await git(repo, ["worktree", "add", "-b", branch, "--", path, start]);
    await git(repo, ["update-ref", mountedRef(memberId), start]);
    return { action, repoId, memberId, path, branch };
  }
}
