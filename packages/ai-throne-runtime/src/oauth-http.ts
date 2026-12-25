import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { Socket } from "node:net";
import { invalidArgument, unavailable } from "@hikoo-core/ai-law-contracts";
import { normalizeGatewayProxyUrl, object } from "@hikoo-core/ai-scroll-spec";
import { openProxyConnection, type ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";

interface Options {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  proxy?: unknown;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
  signal?: AbortSignal;
}

function proxyOptions(raw: unknown): ResolvedProxyConfig | undefined {
  if (raw === undefined) return;
  const { mode, url, auth } = typeof raw === "string" ? { url: raw } : object(raw, "proxy");
  if (mode === "direct" && url === undefined && auth === undefined) return;
  if (mode !== undefined && mode !== "default" && mode !== "custom") throw invalidArgument("Invalid OAuth proxy mode.");
  const proxy: ResolvedProxyConfig = { mode: mode ?? "custom", url: normalizeGatewayProxyUrl(url) };
  if (auth === undefined) return proxy;
  const { username, password } = object(auth, "proxy.auth");
  if (typeof username !== "string" || typeof password !== "string" || /[\r\n\x00]/.test(username + password))
    throw invalidArgument("Invalid OAuth proxy credentials.");
  return { ...proxy, auth: { username, password } };
}

export function isLoopbackHost(host: string) {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export function oauthUrl(raw: unknown, allowLoopbackHttp = false) {
  let url: URL;
  if (typeof raw !== "string") throw invalidArgument("Expected an OAuth endpoint URL.");
  try { url = new URL(raw); } catch { throw invalidArgument("Invalid OAuth endpoint URL."); }
  if (url.username || url.password || url.href.includes("#") ||
      !(url.protocol === "https:" || (allowLoopbackHttp && url.protocol === "http:" && isLoopbackHost(url.hostname))))
    throw invalidArgument("OAuth endpoints require HTTPS without credentials or fragments.");
  return url;
}

const request = (url: URL) => url.protocol === "https:" ? httpsRequest : httpRequest;
const transportFailure = () => unavailable("OAuth request failed.");

function send(url: URL, options: Options, signal: AbortSignal, tunnel?: Socket) {
  const headers: Record<string, string> = { ...options.headers, ...(options.body === undefined ? {} : {
    "Content-Length": String(Buffer.byteLength(options.body)),
  }) };
  if (tunnel && !Object.keys(headers).some(name => name.toLowerCase() === "host")) headers.Host = url.host;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    // agent:false creates a new agent, which would ignore a per-request createConnection.
    const connection = tunnel ? { createConnection: () => tunnel, defaultPort: url.protocol === "https:" ? 443 : 80 }
      : { agent: false as const };
    const requestOptions: RequestOptions = {
      ...connection, headers, method: options.method ?? "GET", signal, rejectUnauthorized: true,
    };
    const req = request(url)(url, requestOptions, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          reject(transportFailure());
          req.destroy();
        } else chunks.push(chunk);
      });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end(options.body);
  });
}

export async function oauthRequest(rawUrl: string, options: Options = {}) {
  const url = oauthUrl(rawUrl, options.allowLoopbackHttp);
  const proxy = proxyOptions(options.proxy);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let tunnel: Socket | undefined;
  try {
    signal.throwIfAborted();
    if (proxy) {
      ({ socket: tunnel } = await openProxyConnection(url, proxy, timeoutMs, signal, { alwaysConnect: true }));
      signal.throwIfAborted();
    }
    return await send(url, options, signal, tunnel);
  } catch {
    throw transportFailure();
  } finally {
    tunnel?.destroy();
  }
}
