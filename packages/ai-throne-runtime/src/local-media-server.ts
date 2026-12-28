import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { DETAIL_CODES, notSupported, type LocalMediaMimeType, type LocalMediaStreamResponse } from "@hikoo-core/ai-law-contracts";

const TTL_MS = 15 * 60_000;
const MAX_LIFETIME_MS = 2 * 60 * 60_000;
const MAX_GRANTS = 256;
const STREAM_CHUNK_BYTES = 64 * 1024;
export const LOCAL_FILE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

interface MediaTarget {
  canonicalPath: string;
  dev: bigint;
  ino: bigint;
  size: number;
  mimeType: LocalMediaMimeType;
  workspaceId?: string;
}

interface MediaGrant extends MediaTarget {
  token: string;
  expiresAt: number;
  maxExpiresAt: number;
}

interface Listener {
  server: Server;
  port: Promise<number>;
}

function parseRange(range: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || size === 0) return;
  const [, first, last] = match;
  if (!first) {
    const suffix = Number(last);
    if (suffix > 0) return { start: Math.max(0, size - suffix), end: size - 1 };
    return;
  }
  const start = Number(first);
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  if (start <= end) return { start, end };
}

function unavailable() {
  return notSupported("Local media streaming is unavailable.", { code: DETAIL_CODES.OPEN_PATH_UNAVAILABLE });
}

function openFailureStatus(error: unknown): number {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" ? 404 : 403;
}

export class LocalMediaServer {
  private readonly grants = new Map<string, MediaGrant>();
  private readonly active = new Map<ServerResponse, MediaGrant>();
  private readonly requests = new Set<Promise<void>>();
  private readonly pendingWorkspaceGrants = new Set<{ workspaceId: string; revoked: boolean }>();
  private listener?: Listener;
  private expiry?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly now: () => number = Date.now) {}

  async issueWorkspace(workspaceId: string, prepare: () => Promise<MediaTarget>): Promise<LocalMediaStreamResponse> {
    if (this.disposed) throw unavailable();
    const pending = { workspaceId, revoked: false };
    this.pendingWorkspaceGrants.add(pending);
    try {
      const target = await prepare();
      if (pending.revoked) throw unavailable();
      return this.issue({ ...target, workspaceId });
    } finally {
      this.pendingWorkspaceGrants.delete(pending);
    }
  }

  async issue(target: MediaTarget): Promise<LocalMediaStreamResponse> {
    if (this.disposed) throw unavailable();
    const now = this.now();
    const grant = { ...target, token: randomBytes(32).toString("base64url"), expiresAt: now + TTL_MS,
      maxExpiresAt: now + MAX_LIFETIME_MS };
    this.grants.set(grant.token, grant);
    const oldest = this.grants.keys().next().value;
    if (this.grants.size > MAX_GRANTS && oldest) this.grants.delete(oldest);
    this.scheduleExpiry();

    const listener = this.listener ??= this.listen();
    const port = await listener.port.catch(() => {
      if (this.listener === listener) this.listener = undefined;
      this.grants.delete(grant.token);
      this.scheduleExpiry();
      throw unavailable();
    });
    if (!this.grants.has(grant.token)) throw unavailable();
    return { streamUrl: `http://127.0.0.1:${port}/media/${grant.token}` };
  }

  revokeWorkspace(workspaceId: string): void {
    for (const pending of this.pendingWorkspaceGrants) {
      if (pending.workspaceId === workspaceId) pending.revoked = true;
    }
    for (const [token, grant] of this.grants) {
      if (grant.workspaceId === workspaceId) this.grants.delete(token);
    }
    for (const [response, grant] of this.active) {
      if (grant.workspaceId === workspaceId) response.destroy();
    }
    this.scheduleExpiry();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.expiry);
    this.grants.clear();
    for (const response of this.active.keys()) response.destroy();
    await this.closeListener(true);
    await Promise.all(this.requests);
  }

  private listen(): Listener {
    const server = createServer((request, response) => {
      if (this.listener?.server !== server) { response.writeHead(403).end(); return; }
      const running = this.serve(request, response).catch(() => response.destroy());
      const completion = running.then(() => { this.requests.delete(completion); });
      this.requests.add(completion);
    });
    const port = new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve((server.address() as AddressInfo).port);
      });
      server.unref();
    });
    return { server, port };
  }

  private async closeListener(interrupt: boolean): Promise<void> {
    const listener = this.listener;
    if (!listener) return;
    this.listener = undefined;
    try { await listener.port; } catch { return; }
    await new Promise<void>(resolve => {
      listener.server.close(() => resolve());
      if (interrupt) listener.server.closeAllConnections();
    });
  }

  private scheduleExpiry(): void {
    clearTimeout(this.expiry);
    const now = this.now();
    let next = Infinity;
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(token);
      else next = Math.min(next, grant.expiresAt);
    }
    for (const [response, grant] of this.active) {
      if (grant.expiresAt <= now) response.destroy();
    }
    if (next === Infinity) { void this.closeListener(false); return; }
    this.expiry = setTimeout(() => this.scheduleExpiry(), next - now).unref();
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const origin = request.headers.origin;
    const token = /^\/media\/([\w-]{43})$/.exec(request.url ?? "")?.[1];
    const grant = token && this.grants.get(token);
    if ((origin !== undefined && origin !== "null" && !origin.startsWith("vortex://")) ||
        !grant || grant.expiresAt <= this.now()) {
      response.writeHead(403).end();
      this.scheduleExpiry();
      return;
    }

    let file: FileHandle | undefined;
    this.active.set(response, grant);
    try {
      file = await open(grant.canonicalPath, LOCAL_FILE_OPEN_FLAGS);
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== grant.dev || stat.ino !== grant.ino) {
        this.grants.delete(grant.token);
        response.writeHead(403).end();
        return;
      }
      const now = this.now();
      if (response.destroyed) return;
      if (!this.grants.has(grant.token) || grant.expiresAt <= now) {
        response.writeHead(403).end();
        return;
      }
      grant.expiresAt = Math.min(now + TTL_MS, grant.maxExpiresAt);
      this.grants.delete(grant.token);
      this.grants.set(grant.token, grant);
      this.scheduleExpiry();

      const size = Math.min(grant.size, Number(stat.size));
      const supplied = request.headers.range;
      const range = supplied === undefined ? { start: 0, end: size - 1 } : parseRange(supplied, size);
      response.setHeader("Content-Type", grant.mimeType);
      response.setHeader("Accept-Ranges", "bytes");
      if (!range) {
        response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
        return;
      }
      if (supplied !== undefined) response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      response.writeHead(supplied === undefined ? 200 : 206, { "Content-Length": range.end - range.start + 1 });
      if (request.method === "HEAD" || size === 0) { response.end(); return; }
      const stream = file.createReadStream({ ...range, highWaterMark: STREAM_CHUNK_BYTES, autoClose: false });
      // The scheduled expiry scan rechecks this deadline. Never rearm a timer per chunk.
      stream.on("data", () => {
        const now = this.now();
        if (now < grant.expiresAt && this.grants.has(grant.token))
          grant.expiresAt = Math.min(now + TTL_MS, grant.maxExpiresAt);
      });
      await pipeline(stream, response);
    } catch (error) {
      if (response.headersSent) response.destroy();
      else {
        const status = openFailureStatus(error);
        if (status === 403) this.grants.delete(grant.token);
        if (!response.destroyed) response.writeHead(status).end();
      }
    } finally {
      this.active.delete(response);
      this.scheduleExpiry();
      await file?.close();
    }
  }
}
