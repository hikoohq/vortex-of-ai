import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { isValidPluginId, isValidStrictSemver, type ThinShellServerInfo } from "@hikoo-core/ai-law-contracts";
import { openPublicUiFile, resolvePluginUiFiles } from "@hikoo-core/ai-tide-core";
import type { ThroneRuntime } from "./runtime.js";

const prefix = "/thin-shell/plugins";
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'";
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".woff": "font/woff", ".woff2": "font/woff2", ".wasm": "application/wasm",
};
const cookieName = "HikooThinShell";

type ThinShellRuntime = Pick<ThroneRuntime, "listPlugins" | "getPluginDescriptor">;

function finish(response: ServerResponse, status: number) {
  response.writeHead(status).end();
}

export class ThinShellStaticServer {
  private readonly token = randomBytes(32).toString("hex");
  private readonly server = createServer((request, response) => {
    void this.serve(request, response).catch(error => {
      if (response.headersSent) { response.destroy(); return; }
      const code = (error as NodeJS.ErrnoException).code;
      finish(response, ["ENOENT", "ENOTDIR", "EISDIR"].includes(code ?? "") ? 404 :
        ["EACCES", "EPERM", "ELOOP"].includes(code ?? "") ? 403 : error instanceof URIError ? 400 : 500);
    });
  });

  constructor(private readonly runtime: ThinShellRuntime) {}

  async start(port: number) {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      this.server.once("error", failed);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", failed);
        resolve();
      });
    });
  }

  info(): ThinShellServerInfo {
    const address = this.server.address() as AddressInfo | null;
    return address ? { enabled: true, origin: "http://127.0.0.1:" + address.port, token: this.token } : { enabled: false };
  }

  async close() {
    if (!this.server.listening) return;
    await new Promise<void>(resolve => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private async locate(id: string) {
    const descriptor = this.runtime.getPluginDescriptor(id);
    const { manifest, baseDir, releaseSha256 } = descriptor ?? {};
    if (!manifest?.ui || !baseDir || !isValidStrictSemver(manifest.version)) return;
    const ui = await resolvePluginUiFiles(baseDir, manifest.ui.entry, manifest.version, releaseSha256);
    if (ui) return { ...ui, title: manifest.ui.title ?? manifest.name, version: manifest.version };
  }

  private async serve(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-cache, must-revalidate");
    response.setHeader("Content-Security-Policy", csp);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    const raw = request.url ?? "";
    const queryAt = raw.indexOf("?");
    const path = queryAt < 0 ? raw : raw.slice(0, queryAt);
    if (path !== prefix && !path.startsWith(prefix + "/")) return finish(response, 404);
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      return finish(response, 405);
    }
    const query = queryAt < 0 ? null : new URLSearchParams(raw.slice(queryAt + 1)).get("token");
    const cookie = request.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1);
    const credential = request.headers["x-hikoo-thin-shell-token"] ?? query ?? cookie;
    if (credential === undefined) return finish(response, 401);
    if (typeof credential !== "string" || credential.length !== 64 || !/^[a-f0-9]{64}$/.test(credential) ||
      !timingSafeEqual(Buffer.from(credential, "hex"), Buffer.from(this.token, "hex"))) return finish(response, 403);
    if (query === this.token) {
      response.setHeader("Set-Cookie", cookieName + "=" + this.token + "; Path=" + prefix + "; HttpOnly; SameSite=Strict");
    }

    if (path === prefix) {
      const records = await Promise.all(this.runtime.listPlugins().map(async ({ id }) => {
        const ui = await this.locate(id).catch(() => undefined);
        if (!ui) return;
        const { title, version, mountKey, entry } = ui;
        const entryPath = [prefix, encodeURIComponent(id), "ui", ...entry.map(encodeURIComponent)].join("/");
        return { id, title, version, mountKey, entryPath };
      }));
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(JSON.stringify(records.filter(record => record !== undefined)));
      return;
    }

    const [id, uiSegment, ...asset] = path.slice(prefix.length + 1).split("/").map(decodeURIComponent);
    if (!isValidPluginId(id) || uiSegment !== "ui" || !asset.length) return finish(response, 404);
    const ui = await this.locate(id);
    if (!ui) return finish(response, 404);
    const handle = await openPublicUiFile(ui.root, asset);
    if (!handle) return finish(response, 403);
    try {
      const etag = '"' + ui.version + "+" + ui.mountKey + '"';
      response.setHeader("ETag", etag);
      response.setHeader("X-Hikoo-Plugin-Version", ui.version);
      response.setHeader("Content-Type", mime[extname(asset[asset.length - 1]).toLowerCase()] ?? "application/octet-stream");
      const previous = request.headers["if-none-match"]?.split(",").map(tag => tag.trim().replace(/^W\//, ""));
      if (previous?.includes(etag) || previous?.includes("*")) return finish(response, 304);
      await pipeline(handle.createReadStream({ autoClose: false }), response);
    } finally {
      await handle.close();
    }
  }
}
