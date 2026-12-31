import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { copyFile, lstat, open, readdir, realpath, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { failedPrecondition, forbidden, invalidArgument, isRemoteCallerScopeId, isValidHikooId, MOBILE_HOST_ID, notFound } from "@hikoo-core/ai-law-contracts";
import { inspectWorkspacePath, workspaceTransferPath, type WorkspaceAssetDirSpec } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, KeyedSerialQueue, parseWithSchema, readJsonFile, renameWithRetry, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { ownedRemoteDirectory } from "./remote-workspace-sync.js";

export const assetChunkBytes = 1024 * 1024;
export const assetWindow = 4;
const id = z.string().refine(isValidHikooId);
const host = z.string().regex(MOBILE_HOST_ID);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const offsetSchema = z.number().int().nonnegative().safe().multipleOf(assetChunkBytes);
const filePath = z.string().transform(workspaceTransferPath);
const lane = z.object({ id: z.string().refine(isRemoteCallerScopeId), branch: z.string().min(1).max(255), mode: z.enum(["legacy-seat", "lane-writer"]) });
export const assetSourceScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("hub-local"), laneId: id.optional() }),
  z.strictObject({ kind: z.literal("remote-seat"), hostId: host, memberId: id, lane: lane.optional() }),
  z.strictObject({ kind: z.literal("remote-job"), hostId: host, jobId: z.string().uuid() }),
]);
export const assetSource = z.object({ workspaceId: id, assetId: id, sourceScope: assetSourceScope });
export const assetBinding = assetSource.extend({ manifestVersion: digest });
const assetFile = z.strictObject({ path: filePath, size: z.number().int().nonnegative().safe(),
  version: z.string().max(256), sha256: digest });
const assetManifest = assetBinding.extend({ files: z.array(assetFile) });
const chunkSchema = z.strictObject({ offset: offsetSchema, sha256: digest,
  data: z.string().max(4 * Math.ceil(assetChunkBytes / 3)) });
export type AssetSource = z.infer<typeof assetSource>;
export type AssetManifest = z.infer<typeof assetManifest>;
type AssetFile = z.infer<typeof assetFile>;
type Chunk = z.infer<typeof chunkSchema>;
type Call = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
export type AssetMount = { prefix: string; root: string; readOnly: boolean };
type FileStore = { root: string; cache: string; scope: string; mount?: AssetMount; ephemeral?: boolean };

const sourceKey = (source: AssetSource) => JSON.stringify([source.workspaceId, source.assetId, source.sourceScope]);
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const manifestVersion = (source: AssetSource, files: AssetFile[]) => hash(JSON.stringify([sourceKey(source), files]));
const drift = () => failedPrecondition("The asset source changed. Obtain a new manifest before retrying.", { code: "ASSET_SOURCE_CHANGED" });
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const version = (info: Stats) => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
const pathKey = (path: string) => path.normalize("NFC").toLowerCase();

function countOutputBytes(size: number, total: number) {
  if (size > 2 * 1024 ** 3 || total + size > 10 * 1024 ** 3)
    throw invalidArgument("Job outputs exceed 2 GiB per file or 10 GiB per job.");
  return total + size;
}

async function hashHandle(file: FileHandle) {
  const sha = createHash("sha256");
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) sha.update(chunk);
  return sha.digest("hex");
}

async function regularFile<T>(root: string, path: string, use: (file: FileHandle, info: Stats) => Promise<T>) {
  const inspected = await inspectWorkspacePath(root, path);
  const file = await open(inspected.path, constants.O_RDONLY | flags);
  try {
    const info = await file.stat();
    if (!info.isFile() || version(info) !== version(inspected.info)) throw drift();
    const result = await use(file, info);
    if (version(await file.stat()) !== version(info) ||
        (await inspectWorkspacePath(root, path)).identity !== inspected.identity) throw drift();
    return result;
  } finally { await file.close(); }
}

function location(root: string, path: string, mount?: AssetMount) {
  if (!mount) return { root, path };
  if (path === mount.prefix) return { root: mount.root, path: "" };
  if (!path.startsWith(mount.prefix + "/")) throw forbidden("The path is outside the configured asset mount.");
  return { root: mount.root, path: path.slice(mount.prefix.length + 1) };
}

export function decodeAssetChunk(raw: unknown, offset: number, size: number) {
  const chunk = parseWithSchema(chunkSchema, raw);
  const bytes = Buffer.from(chunk.data, "base64");
  if (chunk.offset !== offset || bytes.length !== Math.min(assetChunkBytes, size - offset) ||
      bytes.toString("base64") !== chunk.data || hash(bytes) !== chunk.sha256)
    throw failedPrecondition("The asset chunk failed integrity verification.");
  return bytes;
}

export function assetSubscribers(assets: WorkspaceAssetDirSpec[] | undefined, hostId: string) {
  // Only legacy entries with no subscription field target every node. An explicit [] targets none.
  return (assets ?? []).filter(asset => asset.nodeIds === undefined || asset.nodeIds.includes(hostId));
}

export class RemoteAssetBridge {
  private readonly sources = new Map<string, { root: string; manifest: AssetManifest }>();
  private readonly targets = new Map<string, { root: string; scope: string; manifest: AssetManifest }>();
  private readonly writes = new KeyedSerialQueue();

  forgetSource(root: string, source: AssetSource) {
    this.sources.delete(JSON.stringify([root, sourceKey(source)]));
  }

  forgetTarget(scope: string) {
    for (const [key, transfer] of this.targets) if (transfer.scope === scope) this.targets.delete(key);
  }

  forgetJob(root: string, jobId: string) {
    for (const [key, row] of this.sources) {
      const { sourceScope } = row.manifest;
      if (row.root === root && sourceScope.kind === "remote-job" && sourceScope.jobId === jobId) this.sources.delete(key);
    }
  }

  forgetDirectory(root: string) {
    for (const [key, row] of this.sources) if (isPathWithin(root, row.root)) this.sources.delete(key);
    for (const [key, row] of this.targets) if (isPathWithin(root, row.root)) this.targets.delete(key);
  }

  async manifest(rootPath: string, source: AssetSource, paths: string[], options: { mount?: AssetMount; output?: boolean } = {}) {
    const root = await realpath(rootPath);
    const key = JSON.stringify([root, sourceKey(source)]);
    const indexPath = options.output ? undefined : join(await ownedRemoteDirectory(root, join(root, ".hikoo", "asset-index")),
      source.assetId + ".json");
    return this.writes.run(indexPath ?? key, async () => {
      const saved = indexPath && await readJsonFile<AssetManifest>(indexPath);
      const old = new Map((saved && sourceKey(saved) === sourceKey(source) ? saved.files : []).map(file => [file.path, file]));
      const files: AssetFile[] = [], seen = new Map<string, string>();
      let total = 0;
      const visit = async (rawPath: string) => {
        const path = workspaceTransferPath(rawPath), key = pathKey(path);
        const local = location(root, path, options.mount);
        const { path: actual, info } = await inspectWorkspacePath(local.root, local.path, !local.path);
        if (info.isDirectory()) {
          for (const name of (await readdir(actual)).sort()) await visit(path + "/" + name);
          return;
        }
        if (seen.get(key) === path) return;
        if (seen.has(key)) throw invalidArgument("Transfer paths collide on a case-insensitive filesystem.");
        seen.set(key, path);
        files.push(await regularFile(local.root, local.path, async (file, info) => {
          if (options.output) total = countOutputBytes(info.size, total);
          const token = version(info), cached = old.get(path);
          return { path, size: info.size, version: token, sha256: cached?.version === token ? cached.sha256 : await hashHandle(file) };
        }));
      };
      for (const path of paths) await visit(path);
      files.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
      const manifest = checkAssetManifest({ ...source, files, manifestVersion: manifestVersion(source, files) });
      if (indexPath) await writeJsonAtomic(indexPath, manifest, { mode: 0o600, compact: true });
      this.sources.set(key, { root, manifest });
      return manifest;
    });
  }

  async read(rootPath: string, raw: Record<string, unknown>, mount?: AssetMount): Promise<Chunk> {
    const binding = parseWithSchema(assetBinding, raw);
    const { path, offset } = parseWithSchema(z.object({ path: filePath, offset: offsetSchema }), raw);
    const root = await realpath(rootPath);
    const manifest = this.sources.get(JSON.stringify([root, sourceKey(binding)]))?.manifest;
    const entry = manifest?.files.find(file => file.path === path);
    if (!entry || manifest?.manifestVersion !== binding.manifestVersion || offset >= entry.size) throw drift();
    const local = location(root, path, mount);
    try {
      return await regularFile(local.root, local.path, async (file, info) => {
        if (version(info) !== entry.version || info.size !== entry.size) throw drift();
        const bytes = Buffer.allocUnsafe(Math.min(assetChunkBytes, entry.size - offset));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
        if (bytesRead !== bytes.length) throw drift();
        return { offset, sha256: hash(bytes), data: bytes.toString("base64") };
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "NOT_FOUND") throw drift();
      throw error;
    }
  }

  async receive(store: FileStore, method: string, raw: Record<string, unknown>, allowedPaths: string[]) {
    const binding = parseWithSchema(assetBinding, raw);
    const key = JSON.stringify([store.scope, store.mount?.root, store.mount?.prefix, binding.workspaceId, binding.assetId]);
    return this.writes.run(key, async () => {
      if (method === "begin") {
        const manifest = store.ephemeral ? checkOutputManifest(raw) : checkAssetManifest(raw);
        if (manifest.files.some(file => !allowedPaths.some(path => file.path === path || file.path.startsWith(path + "/"))))
          throw forbidden("The transfer includes a file outside the declared paths.");
        this.targets.set(key, { root: store.root, scope: store.scope, manifest });
        return true;
      }
      const manifest = this.targets.get(key)?.manifest;
      if (!manifest || sourceKey(manifest) !== sourceKey(binding) || manifest.manifestVersion !== binding.manifestVersion)
        throw notFound("Begin this asset transfer before writing it.");
      if (method === "finish") {
        try { await this.install(store, manifest); }
        finally { this.targets.delete(key); }
        return true;
      }
      const path = parseWithSchema(filePath, raw.path);
      const entry = manifest.files.find(file => file.path === path);
      if (!entry) throw invalidArgument("The file is outside the transfer manifest.");
      if (store.mount?.readOnly) {
        const local = location(store.root, path, store.mount);
        if (method === "offset" && await regularFile(local.root, local.path, hashHandle) === entry.sha256) return entry.size;
        throw forbidden("This asset mount is read-only.");
      }
      const blob = await this.blobPath(store, entry);
      return this.writes.run(blob, async () => {
        const cached = await lstat(blob).catch(missing);
        if (cached && !cached.isFile()) throw forbidden("Invalid asset cache file.");
        if (cached?.size === entry.size) return method === "offset" ? entry.size
          : Math.min(parseWithSchema(offsetSchema, raw.offset) + assetChunkBytes, entry.size);
        const part = blob + ".part";
        const file = await open(part, constants.O_CREAT | constants.O_RDWR | flags, 0o600);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1) throw forbidden("Invalid asset partial file.");
          const present = info.size === entry.size ? info.size : Math.min(entry.size, Math.floor(info.size / assetChunkBytes) * assetChunkBytes);
          if (present !== info.size) await file.truncate(present);
          if (method === "offset") return present;
          if (method !== "writeChunk") throw invalidArgument("Unknown asset transfer operation.");
          const offset = parseWithSchema(offsetSchema, raw.offset);
          if (offset > present || offset >= entry.size) throw failedPrecondition("Asset chunks must be written in order.");
          const bytes = decodeAssetChunk(raw.chunk, offset, entry.size);
          if (offset === present) {
            const { bytesWritten } = await file.write(bytes, 0, bytes.length, offset);
            if (bytesWritten !== bytes.length) throw failedPrecondition("The asset chunk could not be fully written.");
            await file.datasync();
          }
          return offset + bytes.length;
        } finally { await file.close(); }
      });
    });
  }

  private async blobPath(store: FileStore, entry: AssetFile) {
    const name = store.ephemeral ? hash(entry.path + "\0" + entry.sha256) : entry.sha256;
    return join(await ownedRemoteDirectory(store.cache, join(store.cache, "blobs", name.slice(0, 2))), name);
  }

  private async install(store: FileStore, manifest: AssetManifest) {
    const root = await realpath(store.root);
    const index = await ownedRemoteDirectory(root, join(root, ".hikoo", "asset-index"));
    if (store.ephemeral) {
      const indexPath = join(index, "job-output-hashes.json");
      return this.writes.run(indexPath, async () => {
        const saved = await readJsonFile<Record<string, string>>(indexPath);
        const legacy = saved ? undefined : await readJsonFile<AssetManifest>(join(index, "outputs.received.json"));
        const old = new Map(saved ? Object.entries(saved) : (legacy?.sourceScope.kind === "remote-job" ? legacy.files : [])
          .map(file => [pathKey(file.path), file.sha256]));
        await this.installFiles(store, manifest, root, old, async entry => {
          old.set(pathKey(entry.path), entry.sha256);
          await writeJsonAtomic(indexPath, Object.fromEntries(old), { mode: 0o600, compact: true });
        });
      });
    }
    const indexPath = join(index, manifest.assetId + ".received.json");
    const previous = await readJsonFile<AssetManifest>(indexPath);
    const old = new Map((previous?.files ?? []).map(file => [pathKey(file.path), file.sha256]));
    await this.installFiles(store, manifest, root, old);
    await writeJsonAtomic(indexPath, manifest, { mode: 0o600, compact: true });
  }

  private async installFiles(store: FileStore, manifest: AssetManifest, root: string, old: Map<string, string>,
    installed?: (entry: AssetFile) => Promise<void>) {
    const currentHash = (local: ReturnType<typeof location>) => regularFile(local.root, local.path, hashHandle).catch(error => {
      if (error.code !== "NOT_FOUND") throw error;
    });
    for (const entry of manifest.files) {
      const local = location(root, entry.path, store.mount);
      const current = await currentHash(local);
      if (current === entry.sha256) {
        if (old.get(pathKey(entry.path)) !== entry.sha256) await installed?.(entry);
        continue;
      }
      if (store.mount?.readOnly || (current !== undefined && current !== old.get(pathKey(entry.path))))
        throw failedPrecondition("The destination is read-only or has local changes: " + entry.path, { code: "ASSET_DESTINATION_CONFLICT" });
      const blob = await this.blobPath(store, entry);
      await this.writes.run(blob, async () => {
        const info = await lstat(blob).catch(missing);
        const part = blob + ".part";
        const input = info ? blob : part;
        const verified = await regularFile(dirname(input), basename(input), async (file, info) =>
          info.size === entry.size && await hashHandle(file) === entry.sha256);
        if (!verified) {
          await rm(input, { force: true });
          throw failedPrecondition("The received asset failed SHA-256 verification.");
        }
        const destination = join(local.root, local.path);
        if (dirname(destination) !== local.root) await ownedRemoteDirectory(local.root, dirname(destination));
        if (store.ephemeral) {
          if (await currentHash(local) !== current)
            throw failedPrecondition("The destination changed during the asset transfer.", { code: "ASSET_DESTINATION_CONFLICT" });
          await renameWithRetry(input, destination);
          return;
        }
        if (!info) await renameWithRetry(part, blob);
        const temp = join(dirname(destination), "." + randomUUID() + ".part");
        try {
          await copyFile(blob, temp, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
          if (await currentHash(local) !== current)
            throw failedPrecondition("The destination changed during the asset transfer.", { code: "ASSET_DESTINATION_CONFLICT" });
          await renameWithRetry(temp, destination);
        } finally { await rm(temp, { force: true }); }
      });
      await installed?.(entry);
    }
  }
}

export function checkAssetManifest(raw: unknown): AssetManifest {
  const manifest = parseWithSchema(assetManifest, raw);
  const seen = new Set<string>();
  for (const entry of manifest.files) {
    const name = pathKey(entry.path);
    if (seen.has(name)) throw invalidArgument("The transfer manifest has duplicate paths.");
    seen.add(name);
  }
  if (manifest.manifestVersion !== manifestVersion(manifest, manifest.files)) throw drift();
  // Leave room for the encrypted envelope and its Base64 encoding.
  if (Buffer.byteLength(JSON.stringify(manifest)) > 2 * 1024 * 1024)
    throw invalidArgument("Split this directory into smaller transfer manifests.");
  return manifest;
}

export function checkOutputManifest(raw: unknown): AssetManifest {
  const manifest = checkAssetManifest(raw);
  manifest.files.reduce((total, entry) => countOutputBytes(entry.size, total), 0);
  return manifest;
}

export async function relayAsset(manifest: AssetManifest, read: (path: string, offset: number) => Promise<unknown>, target: Call) {
  const { files, ...binding } = checkAssetManifest(manifest);
  await target("begin", manifest);
  for (const { path, size } of files) {
    const request = { ...binding, path };
    let cursor = parseWithSchema(z.number().int().nonnegative().max(size), await target("offset", request));
    if (cursor !== size) offsetSchema.parse(cursor);
    const pending = new Map<number, Promise<unknown>>();
    const fill = () => {
      if (cursor >= size) return;
      const part = read(path, cursor);
      void part.catch(() => {});
      pending.set(cursor, part);
      cursor += assetChunkBytes;
    };
    for (let slot = 0; slot < assetWindow; slot++) fill();
    try {
      for (const [offset, part] of pending) {
        const chunk = await part;
        decodeAssetChunk(chunk, offset, size);
        if (await target("writeChunk", { ...request, offset, chunk }) !== Math.min(offset + assetChunkBytes, size))
          throw failedPrecondition("The target did not acknowledge the asset chunk.");
        pending.delete(offset);
        fill();
      }
    } finally { await Promise.allSettled(pending.values()); }
  }
  await target("finish", binding);
}
