import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { failedPrecondition, forbidden, invalidArgument, isValidHikooId, REMOTE_ASSET_CHUNK_BYTES,
  type DispatchBaselineManifest, type RepoBaselinePin } from "@hikoo-core/ai-law-contracts";
import { workspaceRelativePath, type WorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, KeyedSerialQueue, parseWithSchema, z } from "@hikoo-core/ai-tide-core";

const run = promisify(execFile);
const chunkBytes = REMOTE_ASSET_CHUNK_BYTES;
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const transferId = z.string().uuid();
const workspaceId = z.string().refine(isValidHikooId);
const ignoredPaths = [":(glob)**/.hikoo/**", ":(glob)**/node_modules/**"];
const exclusions = [".", ...ignoredPaths.map(spec => spec.replace(":(glob)", ":(exclude,glob)"))];
const gitIdentity = { GIT_AUTHOR_NAME: "Hikoo", GIT_AUTHOR_EMAIL: "runtime@hikoo.invalid",
  GIT_COMMITTER_NAME: "Hikoo", GIT_COMMITTER_EMAIL: "runtime@hikoo.invalid" };

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const overrides = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env };
  const { stdout } = await run("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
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
  let path = root;
  for (const part of relative(root, child).split(sep)) {
    path = join(path, part);
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(path)).isDirectory()) throw forbidden("Remote repository paths cannot contain links.");
  }
  return path;
}

async function currentTree(repo: string, head: string) {
  return scratch(async dir => {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const index = await gitIndex(repo);
    await copyFile(index, env.GIT_INDEX_FILE).catch(async error => {
      if (error.code !== "ENOENT") throw error;
      await git(repo, ["read-tree", head], env);
    });
    await git(repo, ["reset", head, "--", ...ignoredPaths], env);
    await git(repo, ["add", "-A", "--", ...exclusions], env);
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

async function hashFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const pinSchema = z.strictObject({ repoId: workspaceId, relativePath: z.string(), branch: z.string().min(1).max(255),
  hubHeadOid: oid, dispatchBaseOid: oid, isDirtySnapshot: z.boolean() });
export const manifestSchema = z.strictObject({ workspaceId, memberId: workspaceId, dispatchId: workspaceId, repos: z.array(pinSchema) });
const coordinates = { memberId: workspaceId, repoId: workspaceId };
const bundleSchema = z.strictObject({ size: z.number().positive().int().safe(), sha256: digest });
const offsetSchema = z.number().nonnegative().int().safe();
const chunkSchema = z.strictObject({ offset: offsetSchema, data: z.string().min(1).max(4 * Math.ceil(chunkBytes / 3)), sha256: digest });
type Bundle = z.infer<typeof bundleSchema>;
type Chunk = z.infer<typeof chunkSchema>;
type ReturnBundle = { id: string; pin: RepoBaselinePin; result: string; info: Bundle };
type Transfer = { pin: RepoBaselinePin; info: Bundle; returned?: { dispatchId: string; result: string; canonical: boolean } };
type Call = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
type ReturnedRef = {
  repoId: string; branch: string; trackingRef: string; hubHeadOid: string; dispatchBaseOid: string;
  workerResultOid: string; changedFiles: number; updatedAt: string;
};

async function createBundle(repo: string, path: string, commit: string, base?: string) {
  const ref = "refs/hikoo/bundle/" + randomUUID();
  await git(repo, ["update-ref", ref, commit]);
  try { await git(repo, ["bundle", "create", path, ref, ...(base ? ["^" + base] : [])]); }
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

export class RemoteWorkspaceSync {
  private readonly writes = new KeyedSerialQueue();

  async sync(root: string, workspace: WorkspaceFile, memberId: string, dispatchId: string, call: Call) {
    const repos = await Promise.all(workspace.repos.map(async repo => {
      const relativePath = remoteRepoRelativePath(root, repo.path);
      const dir = await realpath(resolve(root, relativePath));
      if (!isPathWithin(await realpath(root), dir) || dir !== await realpath(await git(dir, ["rev-parse", "--show-toplevel"])))
        throw forbidden("Remote sync requires a Git repository inside the workspace.");
      const hubHeadOid = await git(dir, ["rev-parse", "--verify", "HEAD"]);
      const headTree = await git(dir, ["rev-parse", hubHeadOid + "^{tree}"]);
      const tree = await currentTree(dir, hubHeadOid);
      const isDirtySnapshot = headTree !== tree;
      const dispatchBaseOid = isDirtySnapshot
        ? await commitTree(dir, tree, hubHeadOid, await git(dir, ["show", "-s", "--format=%cI", hubHeadOid])) : hubHeadOid;
      const branch = await git(dir, ["symbolic-ref", "--short", "HEAD"]).catch(() => repo.defaultBranch ?? "detached");
      const pin = { repoId: repo.id, relativePath, branch, hubHeadOid, dispatchBaseOid, isDirtySnapshot };
      return { dir, pin };
    }));
    const manifest = parseWithSchema(manifestSchema, { workspaceId: workspace.id, memberId, dispatchId, repos: repos.map(repo => repo.pin) });
    for (const { dir, pin } of repos) {
      const coords = { workspaceId: workspace.id, memberId, repoId: pin.repoId };
      const known = await call<{ tip: boolean; head: boolean; previous?: string }>("remote.workspace.bundle.has", { ...coords, pin });
      if (known.tip) continue;
      const previous = known.previous && oid.safeParse(known.previous).success && await exists(dir, known.previous) &&
        await git(dir, ["merge-base", "--is-ancestor", known.previous, pin.dispatchBaseOid]).then(() => true, () => false) ? known.previous : undefined;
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
    await call("remote.workspace.applyBaseline", manifest);
    return manifest;
  }

  async collect(root: string, workspace: WorkspaceFile, memberId: string, call: Call): Promise<ReturnedRef[]> {
    const rows: ReturnedRef[] = [];
    for (const repo of workspace.repos) {
      const coords = { workspaceId: workspace.id, memberId, repoId: repo.id };
      const returned = await call<ReturnBundle | ReturnBundle[] | null>("remote.workspace.bundle.collect", { ...coords, includeMounted: true });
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
          const trackingRef = "refs/remotes/hikoo/" + memberId + "/" + pin.branch;
          await git(dir, ["check-ref-format", trackingRef]);
          const changedFiles = await scratch(async folder => {
            const path = join(folder, "returned.bundle");
            await (await open(path, "wx", 0o600)).close();
            for (let offset = 0; offset < info.size; offset += chunkBytes) {
              const chunk = await call<Chunk>("remote.workspace.bundle.read", { ...coords, id, offset });
              await writeChunk(path, chunk, info.size);
            }
            await checkBundle(path, info);
            const ref = await verifyBundle(dir, path, result);
            await git(dir, ["fetch", "--no-tags", "--no-write-fetch-head", path, "+" + ref + ":" + trackingRef]);
            return (await git(dir, ["diff", "--name-only", "-z", pin.dispatchBaseOid, result, "--"])).split("\0").filter(Boolean).length;
          });
          if (Array.isArray(returned)) await call("remote.workspace.bundle.ack", { ...coords, id });
          rows.push({ repoId: repo.id, branch: pin.branch, trackingRef, hubHeadOid: pin.hubHeadOid,
            dispatchBaseOid: pin.dispatchBaseOid, workerResultOid: result, changedFiles, updatedAt: new Date().toISOString() });
        }
      } finally {
        await Promise.all(bundles.map(({ id }) => call("remote.workspace.bundle.drop", { ...coords, id }).catch(() => {})));
      }
    }
    return rows;
  }

  async checkout(cache: string, root: string, manifest: DispatchBaselineManifest, previous: DispatchBaselineManifest | undefined,
    persist: () => Promise<void>) {
    const dispatchRef = "refs/hikoo/dispatch/" + manifest.memberId + "/" + manifest.dispatchId;
    const plans = await Promise.all(manifest.repos.map(async pin => {
      const repo = await this.cacheRepo(cache, pin.repoId);
      if (!await exists(repo, pin.dispatchBaseOid)) throw failedPrecondition("The remote dispatch baseline has not been transferred.");
      const path = join(root, remoteRepoRelativePath(root, pin.relativePath));
      if (dirname(path) !== root) await ownedRemoteDirectory(root, dirname(path));
      const folder = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (folder && !folder.isDirectory()) throw forbidden("Remote checkout is not a directory.");
      const old = previous?.repos.find(row => row.repoId === pin.repoId);
      const saved = await git(repo, ["rev-parse", "--verify", dispatchRef]).catch(() => undefined);
      if (saved && saved !== pin.dispatchBaseOid) throw failedPrecondition("The dispatch ID already has a different baseline.");
      if (!await lstat(join(path, ".git")).then(() => true, () => false)) {
        if (folder && (await readdir(path)).length) throw failedPrecondition("The remote checkout directory is not empty.");
        return { pin, repo, path, saved, original: undefined };
      }
      const head = await git(path, ["rev-parse", "HEAD"]);
      const headTree = await git(path, ["rev-parse", "HEAD^{tree}"]);
      const tree = await currentTree(path, head);
      const dirty = head !== old?.dispatchBaseOid || tree !== headTree;
      if (dirty && (!previous || old?.relativePath !== pin.relativePath ||
        tree !== await git(repo, ["rev-parse", "--verify", returnRef(manifest.memberId, previous.dispatchId) + "^{tree}"]).catch(() => undefined)))
        throw failedPrecondition("The remote checkout has changes based on an earlier dispatch.");
      const branch = await git(path, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => undefined);
      const index = await gitIndex(path);
      return { pin, repo, path, saved, original: { head, headTree, tree, branch, index, bytes: await readFile(index), dirty } };
    }));
    const rollback: Array<() => Promise<unknown>> = [];
    try {
      for (const { pin, repo, path, original } of plans) {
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
            await git(path, ["clean", "-fd", "--", ...exclusions]);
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
      const failures: unknown[] = [];
      for (const undo of rollback.reverse()) await undo().catch(failure => failures.push(failure));
      if (failures.length) throw new AggregateError([error, ...failures], "Remote dispatch failed and could not be fully restored.");
      throw error;
    }
  }

  private cacheRepo(cache: string, repoId: string) {
    const folder = join(cache, "repos", repoId);
    return this.writes.run(folder, async () => {
      await ownedRemoteDirectory(cache, folder);
      if (!await lstat(join(folder, "HEAD")).then(() => true, () => false)) await git(folder, ["init", "--bare"]);
      return folder;
    });
  }

  async bundle(cache: string, root: string, method: string, raw: Record<string, unknown>, manifest?: DispatchBaselineManifest) {
    const { memberId, repoId } = parseWithSchema(z.object(coordinates), raw);
    const repo = await this.cacheRepo(cache, repoId);
    const transfers = await ownedRemoteDirectory(cache, join(cache, "bundles", memberId, repoId));
    const { id, pin, info } = parseWithSchema(z.object({ id: transferId.optional(), pin: pinSchema.optional(), info: bundleSchema.optional() }), raw);
    const path = id && join(transfers, id + ".bundle");
    const metadata = id && join(transfers, id + ".json");
    if (method === "has" && pin) {
      const [tip, head] = await Promise.all([exists(repo, pin.dispatchBaseOid), exists(repo, pin.hubHeadOid)]);
      const previous = manifest?.repos.find(row => row.repoId === repoId)?.dispatchBaseOid;
      return { tip, head, previous };
    }
    if (method === "collect") {
      const pin = manifest?.repos.find(row => row.repoId === repoId);
      const includeMounted = raw.includeMounted === true;
      if (!manifest || !pin) return includeMounted ? [] : null;
      const plan = [{ dir: join(root, remoteRepoRelativePath(root, pin.relativePath)), pin, canonical: true }];
      const mounted = mountedPath(root, memberId, repoId);
      if (includeMounted && await lstat(join(mounted, ".git")).then(() => true, () => false)) {
        const branch = await git(mounted, ["branch", "--show-current"]);
        const dispatchBaseOid = await git(repo, ["rev-parse", "--verify", mountedRef(memberId)])
          .catch(() => git(mounted, ["merge-base", "HEAD", pin.dispatchBaseOid]));
        plan.push({ dir: mounted, pin: { ...pin, branch: branch || pin.branch, dispatchBaseOid }, canonical: false });
      }
      const bundles: ReturnBundle[] = [];
      const staged: string[] = [];
      try {
        for (const { dir, pin: baseline, canonical } of plan) {
          const tree = await currentTree(dir, await git(dir, ["rev-parse", "HEAD"]));
          if (tree === await git(dir, ["rev-parse", baseline.dispatchBaseOid + "^{tree}"])) continue;
          if (bundles.some(bundle => bundle.pin.branch === baseline.branch))
            throw failedPrecondition("The remote checkout and mounted worktree have changes on the same return branch.");
          const result = await commitTree(dir, tree, baseline.dispatchBaseOid, await git(dir, ["show", "-s", "--format=%cI", baseline.dispatchBaseOid]));
          const id = randomUUID(), file = join(transfers, id + ".bundle"), meta = join(transfers, id + ".json");
          staged.push(file, meta);
          await createBundle(dir, file, result, baseline.dispatchBaseOid);
          const info = await bundleInfo(file);
          const transfer: Transfer = { pin: baseline, info, returned: { dispatchId: manifest.dispatchId, result, canonical } };
          await writeFile(meta, JSON.stringify(transfer), { flag: "wx", mode: 0o600 });
          bundles.push({ id, pin: baseline, result, info });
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
          await git(repo, ["update-ref", returnRef(memberId, staged.returned.dispatchId), staged.returned.result]);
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

  async manageWorktree(cache: string, root: string, memberId: string, repos: WorkspaceFile["repos"],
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
    if (!repos.some(repo => repo.id === repoId)) throw invalidArgument("Unknown remote worktree repository.");
    const repo = await this.cacheRepo(cache, repoId), path = pathFor(repoId);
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
