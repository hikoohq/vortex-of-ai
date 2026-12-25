import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import {
  failedPrecondition, forbidden, invalidArgument, notFound, REMOTE_ASSET_CHUNK_BYTES,
  type RemoteAssetChunk, type RemoteAssetFile, type RemoteAssetManifest,
  type RemoteAssetManifestRequest, type RemoteAssetReadChunkRequest,
} from "@hikoo-core/ai-law-contracts";
import { isPathWithin } from "@hikoo-core/ai-tide-core";

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};
const compressible = new Set([".js", ".mjs", ".css", ".html", ".json", ".svg"]);
const gzipBudget = 32 * 1024 * 1024;
const compress = promisify(gzip);

export function assetMimeType(path: string): string {
  return mimeTypes[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export function assetPathSegments(path: string): string[] {
  const parts = path.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[\\:\p{Cc}]/u.test(part))) {
    throw forbidden("Invalid remote asset path.");
  }
  return parts;
}

export function assertAvatarAssetName(path: string): void {
  if (assetPathSegments(path).length !== 1 || !/\.(?:png|jpe?g|webp)$/i.test(path)) {
    throw forbidden("Invalid avatar asset name.");
  }
}

export function assetSha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

async function assetRealPath(path: string): Promise<string> {
  return realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw notFound("Remote asset unavailable.");
    throw error;
  });
}

async function publicFile(root: string, path: string): Promise<string> {
  const file = await assetRealPath(join(root, ...assetPathSegments(path)));
  if (file === root || !isPathWithin(root, file)) throw forbidden("Remote asset is outside its public directory.");
  return file;
}

async function describeFile(file: string, path: string): Promise<RemoteAssetFile> {
  const info = await stat(file);
  if (!info.isFile()) throw notFound("Remote asset unavailable.");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return { path, size: info.size, sha256: hash.digest("hex"), mimeType: assetMimeType(path) };
}

interface AssetLocation {
  baseDir: string;
  entry: string;
  version: string;
}

interface MountedAssets {
  root: string;
  manifest: RemoteAssetManifest;
  byPath: Map<string, RemoteAssetFile>;
}

export class RemoteAssetStore {
  private readonly mounts = new Map<string, Promise<MountedAssets>>();
  private readonly compressed = new Map<string, Buffer>();
  private readonly compressing = new Map<string, Promise<Buffer>>();
  private compressedBytes = 0;

  constructor(private readonly options: {
    app?: AssetLocation;
    plugin(id: string): AssetLocation | undefined;
    avatarsDir: string;
  }) {}

  invalidatePlugins(): void {
    for (const key of this.mounts.keys()) if (key !== "app") this.mounts.delete(key);
  }

  async manifest(request: RemoteAssetManifestRequest): Promise<RemoteAssetManifest> {
    return (await this.mount(request)).manifest;
  }

  private mount(request: RemoteAssetManifestRequest): Promise<MountedAssets> {
    const key = request.scope === "app" ? "app" : `plugin:${request.pluginId}`;
    const cached = this.mounts.get(key);
    if (cached) return cached;
    const location = request.scope === "app" ? this.options.app : this.options.plugin(request.pluginId);
    if (!location) throw notFound("Remote UI assets are unavailable.");
    const pending = this.scan(request, location);
    this.mounts.set(key, pending);
    void pending.catch(() => { if (this.mounts.get(key) === pending) this.mounts.delete(key); });
    return pending;
  }

  private async scan(request: RemoteAssetManifestRequest, location: AssetLocation): Promise<MountedAssets> {
    const base = await assetRealPath(location.baseDir);
    const parts = assetPathSegments(location.entry);
    let root = base;
    if (request.scope === "plugin") {
      if (parts.length < 2) throw forbidden("Plugin UI requires a public subdirectory.");
      root = await publicFile(base, parts.shift()!);
    }
    const entryPath = parts.join("/");
    await publicFile(root, entryPath);
    const files: RemoteAssetFile[] = [];
    async function walk(dir: string, parent: string): Promise<void> {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const path = parent + item.name;
        if (item.isDirectory()) await walk(join(dir, item.name), path + "/");
        else if (item.isFile()) files.push(await describeFile(await publicFile(root, path), path));
      }
    }
    await walk(root, "");
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const byPath = new Map(files.map(file => [file.path, file]));
    if (!byPath.has(entryPath)) throw notFound("Remote UI entry is unavailable.");
    const mountKey = assetSha256(Buffer.from(JSON.stringify([location.version, entryPath, files])));
    return { root, manifest: { ...request, mountKey, entryPath, files }, byPath };
  }

  async readChunk(request: RemoteAssetReadChunkRequest): Promise<RemoteAssetChunk> {
    const { path, offset, maxBytes = REMOTE_ASSET_CHUNK_BYTES } = request;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 || maxBytes > REMOTE_ASSET_CHUNK_BYTES) throw invalidArgument("Invalid remote asset byte range.");
    let file: string;
    let info: RemoteAssetFile;
    if (request.scope === "avatars") {
      assertAvatarAssetName(path);
      file = await publicFile(await assetRealPath(this.options.avatarsDir), path);
      info = await describeFile(file, path);
    } else {
      const scope: RemoteAssetManifestRequest = request.scope === "app"
        ? { scope: "app" } : { scope: "plugin", pluginId: request.pluginId };
      const mount = await this.mount(scope);
      if (request.mountKey !== undefined && request.mountKey !== mount.manifest.mountKey) {
        throw notFound("Remote asset mount changed.");
      }
      file = await publicFile(mount.root, path);
      const entry = mount.byPath.get(path);
      if (!entry) throw notFound("Remote asset unavailable.");
      info = entry;
    }
    const encoding = request.acceptEncoding === "gzip" && compressible.has(extname(path).toLowerCase()) &&
      info.size <= gzipBudget ? "gzip" : "identity";
    const packed = encoding === "gzip" ? await this.encoded(file, info.sha256) : undefined;
    const totalBytes = packed?.length ?? info.size;
    if (offset > totalBytes) throw invalidArgument("Remote asset offset is past the end.");
    const size = Math.min(totalBytes - offset, maxBytes);
    let bytes: Buffer;
    if (packed) bytes = packed.subarray(offset, offset + size);
    else {
      const handle = await open(file, "r");
      try {
        const live = await handle.stat();
        if (!live.isFile() || live.size !== info.size) throw failedPrecondition("Remote asset changed during transfer.");
        bytes = Buffer.alloc(size);
        const { bytesRead } = await handle.read(bytes, 0, size, offset);
        if (bytesRead !== size) throw failedPrecondition("Remote asset changed during transfer.");
      } finally {
        await handle.close();
      }
    }
    return { dataB64: bytes.toString("base64"), encoding, mimeType: info.mimeType,
      offset, byteLength: bytes.length, totalBytes, sha256: info.sha256, eof: offset + size === totalBytes };
  }

  private async encoded(file: string, sha256: string): Promise<Buffer> {
    const cached = this.compressed.get(sha256);
    if (cached) return cached;
    const inflight = this.compressing.get(sha256);
    if (inflight) return inflight;
    const pending = readFile(file).then(bytes => {
      if (assetSha256(bytes) !== sha256) throw failedPrecondition("Remote asset changed during transfer.");
      return compress(bytes);
    }).then(bytes => {
      while (this.compressedBytes + bytes.length > gzipBudget && this.compressed.size) {
        const oldest = this.compressed.keys().next().value!;
        this.compressedBytes -= this.compressed.get(oldest)!.length;
        this.compressed.delete(oldest);
      }
      if (bytes.length <= gzipBudget) {
        this.compressed.set(sha256, bytes);
        this.compressedBytes += bytes.length;
      }
      return bytes;
    });
    this.compressing.set(sha256, pending);
    try { return await pending; }
    finally { this.compressing.delete(sha256); }
  }
}
