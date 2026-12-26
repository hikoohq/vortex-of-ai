import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  failedPrecondition, forbidden, REMOTE_ASSET_CHUNK_BYTES, type RemoteAssetChunk,
  type RemoteAssetFile, type RemoteAssetManifest, type RemoteAssetReadChunkRequest,
} from "@hikoo-core/ai-law-contracts";
import { assetMimeType, assetPathSegments, assetSha256, assertAvatarAssetName } from "./remote-assets.js";

const unzip = promisify(gunzip);
const digest = /^[a-f0-9]{64}$/;
const avatarMaxBytes = 512 * 1024;

const assetMismatch = () => failedPrecondition("Remote asset failed its SHA-256 or size check.");
type ReadChunk = (request: RemoteAssetReadChunkRequest) => Promise<RemoteAssetChunk>;

export class RemoteAssetCache {
  private readonly pending = new Map<string, Promise<string>>();

  constructor(private readonly root: string, private readonly readChunk: ReadChunk) {}

  plugin(id: string, prefix: string, assets: RemoteAssetManifest): Promise<string> {
    if (!digest.test(assets.mountKey)) throw forbidden("Invalid remote asset mount key.");
    const dir = join(this.root, "plugins", ...assetPathSegments(id), assets.mountKey);
    const existing = this.pending.get(dir);
    if (existing) return existing;
    const pending = this.downloadPlugin(dir, id, prefix, assets).finally(() => { this.pending.delete(dir); });
    this.pending.set(dir, pending);
    return pending;
  }

  private async downloadPlugin(dir: string, id: string, prefix: string, assets: RemoteAssetManifest): Promise<string> {
    if (assetPathSegments(prefix).length !== 1) throw forbidden("Invalid plugin UI directory.");
    const complete = async () => await readFile(join(dir, ".complete"), "utf8").catch(() => undefined) === assets.mountKey;
    if (await complete()) return dir;
    await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(dirname(dir), ".download-"));
    try {
      const files = [...assets.files];
      const paths = new Set<string>();
      for (const file of files) {
        assetPathSegments(file.path);
        if (paths.has(file.path) || !digest.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) {
          throw assetMismatch();
        }
        paths.add(file.path);
      }
      if (!paths.has(assets.entryPath)) throw assetMismatch();
      let next = 0;
      let failed = false;
      const worker = async () => {
        try {
          while (!failed && next < files.length) {
            const file = files[next++];
            const bytes = await this.fetch({ scope: "plugin", pluginId: id, mountKey: assets.mountKey,
              path: file.path, offset: 0, acceptEncoding: "gzip" }, file);
            const target = join(staging, prefix, ...assetPathSegments(file.path));
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
          }
        } catch (error) {
          failed = true;
          throw error;
        }
      };
      const results = await Promise.allSettled(Array.from({ length: Math.min(3, files.length) }, worker));
      const rejected = results.find(result => result.status === "rejected");
      if (rejected) throw rejected.reason;
      await writeFile(join(staging, ".complete"), assets.mountKey, { mode: 0o600 });
      try { await rename(staging, dir); }
      catch (error) { if (!await complete()) throw error; }
      return dir;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async avatar(name: string): Promise<{ bytes: Buffer; mimeType: string }> {
    assertAvatarAssetName(name);
    const dir = join(this.root, "avatars");
    const path = join(dir, name);
    const cached = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (cached) return { bytes: cached, mimeType: assetMimeType(name) };
    const bytes = await this.fetch({ scope: "avatars", path: name, offset: 0 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(dir, ".download-"));
    try {
      const file = join(staging, name);
      await writeFile(file, bytes, { mode: 0o600 });
      await rename(file, path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { bytes, mimeType: assetMimeType(name) };
  }

  private async fetch(request: RemoteAssetReadChunkRequest, expected?: RemoteAssetFile): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let offset = 0;
    let first: RemoteAssetChunk | undefined;
    do {
      const chunk = await this.readChunk({ ...request, offset });
      first ??= chunk;
      const bytes = Buffer.from(chunk.dataB64, "base64");
      const limit = expected?.size ?? avatarMaxBytes;
      if (!digest.test(chunk.sha256) || (expected && chunk.sha256 !== expected.sha256) ||
          !Number.isSafeInteger(chunk.totalBytes) || chunk.totalBytes < 0 ||
          chunk.totalBytes !== first.totalBytes || chunk.sha256 !== first.sha256 ||
          chunk.encoding !== first.encoding || chunk.offset !== offset ||
          bytes.toString("base64") !== chunk.dataB64 || bytes.length > REMOTE_ASSET_CHUNK_BYTES ||
          chunk.byteLength !== bytes.length || offset + bytes.length > chunk.totalBytes ||
          chunk.eof !== (offset + bytes.length === chunk.totalBytes) || (!chunk.eof && !bytes.length) ||
          (chunk.encoding === "gzip" ? !expected || chunk.totalBytes > limit + 65_536 :
            chunk.encoding !== "identity" || chunk.totalBytes > limit)) {
        throw assetMismatch();
      }
      chunks.push(bytes);
      offset += bytes.length;
    } while (offset < first.totalBytes);
    const packed = Buffer.concat(chunks, offset);
    const bytes = first.encoding === "gzip"
      ? await unzip(packed, { maxOutputLength: Math.max(1, expected!.size) }).catch(() => { throw assetMismatch(); })
      : packed;
    if ((expected && bytes.length !== expected.size) || assetSha256(bytes) !== first.sha256) throw assetMismatch();
    return bytes;
  }
}
