import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { conflict, invalidArgument, isValidPluginId, MOBILE_HOST_ID } from "@hikoo-core/ai-law-contracts";
import { extname, join, resolve } from "node:path";
import type { Protocol } from "electron";
import { isPathWithin } from "@hikoo-core/ai-tide-core";
import { assetMimeType } from "@hikoo-core/ai-throne-runtime";

type AvatarResolver = (file: string, nodeId?: string) => Promise<{ bytes: Uint8Array; mimeType: string } | undefined> | undefined;

export interface StaticProtocolOptions {
  scheme?: string;
  /** Optional default mount at `<scheme>://app/`. */
  rootDir?: string;
  /** Named host mounts: `<scheme>://<host>/...` -> local directory. */
  mounts?: Record<string, string>;
  defaultFile?: string;
  csp?: string;
  resolveAvatar?: AvatarResolver;
}

export interface StaticProtocolRegistry {
  readonly scheme: string;
  mount(host: string, rootDir: string): string;
  mountVersion(host: string, version: string, rootDir: string): string;
  pruneVersions(host: string, keepVersions: Iterable<string>): number;
  useSession(protocol: Protocol): void;
  unmount(host: string): void;
  setAvatarResolver(resolve: AvatarResolver): void;
  urlFor(host: string, entryPath?: string): string;
}

const DEFAULT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: vortex://avatars https:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; media-src 'self' blob: http://127.0.0.1:*;";
const AVATAR_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const prepared = new WeakSet<Protocol>();
const sessions = new WeakMap<Protocol, Map<string, StaticProtocolRegistry>>();

/** Call during Electron main entry initialization, before app readiness. */
export function prepareSkyProtocol(protocol: Protocol): void {
  if (prepared.has(protocol)) return;
  protocol.registerSchemesAsPrivileged([{ scheme: "vortex", privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true,
  } }]);
  prepared.add(protocol);
}

export function registerStaticProtocol(
  protocol: Protocol, options: StaticProtocolOptions = {},
): StaticProtocolRegistry {
  const scheme = options.scheme ?? "vortex";
  const existing = sessions.get(protocol)?.get(scheme);
  const registry = existing ?? createRegistry(scheme, options);
  if (!existing) registry.useSession(protocol);
  if (options.resolveAvatar) registry.setAvatarResolver(options.resolveAvatar);
  if (options.rootDir) registry.mount("app", options.rootDir);
  for (const [host, dir] of Object.entries(options.mounts ?? {})) registry.mount(host, dir);
  return registry;
}

function createRegistry(scheme: string, options: StaticProtocolOptions): StaticProtocolRegistry {
  const roots = new Map<string, string>();
  const etags = new Map<string, string>();
  const defaultFile = options.defaultFile ?? "index.html";
  const csp = options.csp ?? DEFAULT_CSP;
  let resolveAvatar = options.resolveAvatar;

  function mount(key: string, dir: string, allowReplace = false): string {
    const root = realpathSync(dir);
    const previous = roots.get(key);
    if (!allowReplace && previous && previous !== root) throw conflict("Static mount already has a different root: " + key);
    roots.set(key, root);
    return scheme + "://" + key + "/";
  }

  async function serve(request: Request): Promise<Response> {
    let url: URL;
    let segments: string[];
    try {
      url = new URL(request.url);
      segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (segments.some((s) => s === "." || s === ".." || /[\\/\x00]/.test(s))) {
        return new Response("Bad Request", { status: 400 });
      }
    } catch { return new Response("Bad Request", { status: 400 }); }
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    const host = url.hostname.toLowerCase();
    const avatar = host === "avatars";
    const nodeId = avatar ? url.searchParams.get("nodeId") : null;
    const remoteNode = nodeId !== null && nodeId !== "local";
    if (remoteNode && (!MOBILE_HOST_ID.test(nodeId) || segments.length !== 1))
      return new Response("Bad Request", { status: 400 });
    const avatarCache = nodeId === null && resolveAvatar ? "private, no-store" : "private, max-age=31536000, immutable";
    if (avatar && !AVATAR_EXTENSIONS.has(extname(segments.at(-1) ?? "").toLowerCase()))
      return new Response("Forbidden", { status: 403 });
    if (avatar && segments.length === 1 && nodeId !== "local") {
      const remote = resolveAvatar?.(segments[0], nodeId ?? undefined);
      if (remote || remoteNode) {
        try {
          const asset = await remote;
          if (!asset) return new Response("Not Found", { status: 404 });
          return new Response(request.method === "HEAD" ? null : new Uint8Array(asset.bytes), { headers: {
            "content-type": asset.mimeType, "content-security-policy": csp,
            "x-content-type-options": "nosniff", "cache-control": avatarCache,
          } });
        } catch { return new Response("Not Found", { status: 404 }); }
      }
    }
    const versionKey = host + "/" + segments[0];
    const versionRoot = avatar ? undefined : roots.get(versionKey);
    const root = versionRoot ?? roots.get(host);
    if (!root) return new Response("Not Found", { status: 404 });
    if (versionRoot) segments.shift();
    try {
      let file = await realpath(resolve(root, ...segments));
      if (!isPathWithin(root, file)) return new Response("Forbidden", { status: 403 });
      const info = await stat(file);
      if (avatar && (!info.isFile() || !AVATAR_EXTENSIONS.has(extname(file).toLowerCase())))
        return new Response("Forbidden", { status: 403 });
      if (info.isDirectory()) file = await realpath(join(file, defaultFile));
      if (!isPathWithin(root, file)) return new Response("Forbidden", { status: 403 });
      const ext = extname(file).toLowerCase();
      const etagValue = avatar ? undefined : (versionRoot ? etags.get(versionKey) : etags.get(host));
      const noCache = !avatar && (ext === ".html" || !versionRoot);
      const etag = noCache && etagValue ? `"${etagValue}"` : undefined;
      const headers: Record<string, string> = {
        "content-type": assetMimeType(file),
        "content-security-policy": csp,
        "x-content-type-options": "nosniff",
        ...(avatar ? { "cache-control": avatarCache } : {}),
        ...(noCache ? { "cache-control": "no-cache" } : {}),
        ...(etag ? { etag } : {}),
      };
      if (etag && request.headers.get("if-none-match")?.trim() === etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(request.method === "HEAD" ? null : new Uint8Array(await readFile(file)), { headers });
    } catch { return new Response("Not Found", { status: 404 }); }
  }

  const registry: StaticProtocolRegistry = {
    scheme,
    mount(host, dir) {
      const key = host.trim().toLowerCase();
      if (!isValidPluginId(key)) throw invalidArgument("Invalid static host.");
      return mount(key, dir);
    },
    mountVersion(host, version, dir) {
      const normalizedHost = host.trim().toLowerCase();
      if (!isValidPluginId(normalizedHost) || normalizedHost === "app" || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(version)) {
        throw invalidArgument("Invalid plugin UI host or version.");
      }
      const versionKey = normalizedHost + "/" + version;
      const url = mount(versionKey, dir);
      etags.set(versionKey, version);
      mount(normalizedHost, dir, true);
      etags.set(normalizedHost, version);
      return url;
    },
    pruneVersions(host, keepVersions) {
      const normalizedHost = host.trim().toLowerCase();
      const prefix = normalizedHost + "/";
      const keep = new Set<string>();
      for (const version of keepVersions) keep.add(prefix + version);
      const activeTag = etags.get(normalizedHost);
      if (activeTag) keep.add(prefix + activeTag);
      let removed = 0;
      for (const key of [...roots.keys()]) {
        if (key.startsWith(prefix) && !keep.has(key)) {
          roots.delete(key);
          etags.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
    useSession(protocol) {
      let map = sessions.get(protocol);
      if (!map) { map = new Map(); sessions.set(protocol, map); }
      const current = map.get(scheme);
      if (current === registry) return;
      if (current) throw conflict("Session already serves a different static registry.");
      protocol.handle(scheme, serve);
      map.set(scheme, registry);
    },
    unmount(host) {
      const normalizedHost = host.trim().toLowerCase();
      for (const key of [...roots.keys()]) {
        if (key === normalizedHost || key.startsWith(normalizedHost + "/")) {
          roots.delete(key);
          etags.delete(key);
        }
      }
    },
    setAvatarResolver(resolve) { resolveAvatar = resolve; },
    urlFor(host, path = "") {
      return scheme + "://" + host.trim().toLowerCase() + "/" + path.replace(/^\/+/, "");
    },
  };
  return registry;
}
