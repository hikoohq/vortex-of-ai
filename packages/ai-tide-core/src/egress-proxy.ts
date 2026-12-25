import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage,
  type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  DETAIL_CODES, isEncryptedProxyProtocol, isVortexError, PROXY_NODE_DIRECT, PROXY_NODE_SYSTEM, unavailable,
  type NetworkRoutingConfig, type ProxyNode, type ProxyNodeProbeResult,
} from "@hikoo-core/ai-law-contracts";
import {
  classifyProxyFailure, openProxyConnection, stripIpv6Brackets,
  type ProxyAuthCredentials, type ResolvedProxyConfig,
} from "./proxy-tunnel.js";
import { systemProxyFor } from "./proxy-system.js";

const HANDSHAKE_MS = 10_100;
const loopback = "127.0.0.1";
const probeFailureMessages = {
  auth: "Proxy authentication failed.",
  timeout: "Proxy connection timed out.",
  handshake: "Proxy handshake rejected.",
  unreachable: "Could not reach the test endpoint through this proxy.",
};
const hopHeaders = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

export interface EgressProxyOptions {
  getConfig(): NetworkRoutingConfig | Promise<NetworkRoutingConfig>;
  checkAccess?(target: URL, config: NetworkRoutingConfig): Promise<EgressProxyDenial | undefined>;
  resolveNode(host: string, config: NetworkRoutingConfig): string;
  resolveAuth(nodeId: string): ProxyAuthCredentials | undefined | Promise<ProxyAuthCredentials | undefined>;
  resolveEncryptedNode?(node: ProxyNode): Promise<EgressProxyRoute>;
  pinnedNodeId?: string;
}

type EgressProxyDenial = "local-port-restricted" | "egress-offline" | "domain-blocked" | "domain-not-allowed";
const denyHeader = "X-Hikoo-Sandbox-Deny";

type EgressProxyRoute = ResolvedProxyConfig & { finish?(): void };

function failureStatus(error: unknown) {
  return isVortexError(error) && error.details?.code === DETAIL_CODES.PROXY_KERNEL_MISSING ? 503 : 502;
}

export function proxyNodeUrl(node: Pick<ProxyNode, "protocol" | "host" | "port">): string {
  const host = stripIpv6Brackets(node.host);
  return node.protocol + "://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + node.port;
}

export async function resolveEgressProxy(config: NetworkRoutingConfig, target: URL, id: string,
  resolveAuth: EgressProxyOptions["resolveAuth"],
  resolveEncrypted?: EgressProxyOptions["resolveEncryptedNode"]): Promise<EgressProxyRoute | undefined> {
  if (id === PROXY_NODE_DIRECT) return;
  if (id === PROXY_NODE_SYSTEM) return systemProxyFor(target);
  const node = config.nodes.find((item) => item.id === id && item.enabled !== false);
  if (!node) throw new Error("The selected proxy node is unavailable.");
  if (isEncryptedProxyProtocol(node.protocol)) {
    if (resolveEncrypted) return resolveEncrypted(node);
    throw unavailable("The Xray proxy kernel is not installed.", { code: DETAIL_CODES.PROXY_KERNEL_MISSING });
  }
  return { mode: "custom", url: proxyNodeUrl(node), auth: await resolveAuth(id) };
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const connectionHeaders = String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeaders.has(name) && !connectionHeaders.includes(name)));
}

export function egressRequestOptions(url: URL, socket: Socket | undefined, headers: OutgoingHttpHeaders) {
  if (!socket) return { agent: false as const, headers };
  // agent:false constructs an Agent and bypasses the per-request createConnection callback.
  const routedHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "host"));
  return { createConnection: () => socket, defaultPort: url.protocol === "https:" ? 443 : 80,
    headers: { ...routedHeaders, host: url.host } };
}

function httpTarget(path: string | undefined): URL | undefined {
  if (!path || !/^http:\/\//i.test(path)) return;
  try {
    const url = new URL(path);
    if (!url.username && !url.password && !url.hash) return url;
  } catch { /* Malformed request target. */ }
}

function connectTarget(raw: string | undefined): URL {
  if (!raw || !/^(?:\[[^\]]+\]|[^\/\\@:\s?#]+):[0-9]+$/.test(raw)) throw new Error("Invalid CONNECT authority.");
  // HTTP selects a raw upstream tunnel. The TLS handshake remains between client and destination.
  return new URL("http://" + raw);
}

function directSocket(url: URL, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = connect({ host: stripIpv6Brackets(url.hostname), port: Number(url.port || 80) });
    const abort = () => socket.destroy(signal.reason);
    const detach = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", (error) => { detach(); reject(error); });
    socket.once("connect", () => { detach(); resolve(socket); });
  });
}

export class EgressProxyServer {
  private readonly server = createServer();
  private readonly sockets = new Set<Socket>();
  private opening?: Promise<string>;
  private closing?: Promise<void>;

  constructor(private readonly options: EgressProxyOptions) {
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server.on("request", (req, res) => {
      void this.forward(req, res).catch(error => {
        if (!res.headersSent) res.writeHead(failureStatus(error), { connection: "close" });
        res.end();
        req.resume();
      });
    });
    this.server.on("connect", (req, socket, head) => {
      void this.tunnel(req, socket, head).catch(error => {
        const status = failureStatus(error) === 503 ? "503 Service Unavailable" : "502 Bad Gateway";
        if (!socket.destroyed) socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\n\r\n");
      });
    });
  }

  start(): Promise<string> {
    if (this.closing) return Promise.reject(new Error("Egress proxy is stopping."));
    return this.opening ??= new Promise<string>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, loopback, () => {
        this.server.off("error", onError);
        resolve("http://" + loopback + ":" + (this.server.address() as AddressInfo).port);
      });
    });
  }

  dispose(): Promise<void> {
    return this.closing ??= (async () => {
      await this.opening?.catch(() => {});
      if (!this.server.listening) return;
      const closed = new Promise<void>((done) => this.server.close(() => done()));
      for (const socket of this.sockets) socket.destroy();
      await closed;
    })();
  }

  private async checkTarget(target: URL) {
    const config = await this.options.getConfig();
    const denial = await this.options.checkAccess?.(target, config);
    return { config, denial };
  }

  private route(target: URL, secure: boolean, config: NetworkRoutingConfig): Promise<EgressProxyRoute | undefined> {
    const pinned = this.options.pinnedNodeId;
    const id = this.options.resolveNode(target.hostname, pinned ? { ...config, rules: [], defaultNodeId: pinned } : config);
    return resolveEgressProxy(config, secure ? new URL("https://" + target.host) : target, id, this.options.resolveAuth,
      this.options.resolveEncryptedNode);
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = httpTarget(req.url);
    if (!target) {
      res.writeHead(400, { connection: "close" }).end();
      req.resume();
      return;
    }
    const abort = new AbortController();
    req.once("error", () => abort.abort());
    res.once("close", () => abort.abort());
    const { config, denial } = await this.checkTarget(target);
    if (res.destroyed) return;
    if (denial) {
      res.writeHead(403, { connection: "close", [denyHeader]: denial }).end();
      req.resume();
      return;
    }
    const proxy = await this.route(target, false, config);
    if (res.destroyed) { proxy?.finish?.(); return; }
    if (proxy?.finish) res.once("close", proxy.finish);
    const tunnel = proxy ? await openProxyConnection(target, proxy, HANDSHAKE_MS, abort.signal) : undefined;
    try {
      const headers = forwardHeaders(req.headers);
      headers.host = target.host;
      if (tunnel?.useAbsoluteUrl && tunnel.proxyAuthHeader) headers["proxy-authorization"] = tunnel.proxyAuthHeader;
      const request = httpRequest(target, {
        ...egressRequestOptions(target, tunnel?.socket, headers),
        method: req.method, signal: abort.signal,
        path: tunnel?.useAbsoluteUrl ? target.href : target.pathname + target.search,
      }, (incoming) => {
        res.writeHead(incoming.statusCode ?? 502, forwardHeaders(incoming.headers));
        incoming.once("error", () => res.destroy());
        incoming.pipe(res);
      });
      request.once("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
        req.resume();
      });
      req.pipe(request);
    } catch (error) {
      tunnel?.socket.destroy();
      throw error;
    }
  }

  private async tunnel(req: IncomingMessage, downstream: Duplex, head: Buffer) {
    const target = connectTarget(req.url);
    const abort = new AbortController();
    downstream.on("error", () => abort.abort());
    downstream.once("close", () => abort.abort());
    const { config, denial } = await this.checkTarget(target);
    if (downstream.destroyed) return;
    if (denial) {
      downstream.end(`HTTP/1.1 403 Forbidden\r\n${denyHeader}: ${denial}\r\nConnection: close\r\n\r\n`);
      return;
    }
    const proxy = await this.route(target, true, config);
    if (downstream.destroyed) { proxy?.finish?.(); return; }
    if (proxy?.finish) downstream.once("close", proxy.finish);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(HANDSHAKE_MS)]);
    const upstream = proxy
      ? (await openProxyConnection(target, proxy, HANDSHAKE_MS, signal, { alwaysConnect: true })).socket
      : await directSocket(target, signal);
    if (downstream.destroyed) { upstream.destroy(); return; }
    upstream.once("error", () => downstream.destroy());
    upstream.once("close", () => downstream.destroy());
    downstream.once("close", () => upstream.destroy());
    downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    downstream.pipe(upstream).pipe(downstream);
  }
}

export async function probeProxyNode(
  node: ProxyNode, auth?: ProxyAuthCredentials, options: { targetUrl?: string; timeoutMs?: number } = {},
): Promise<ProxyNodeProbeResult> {
  return probeProxyEndpoint({ mode: "custom", url: proxyNodeUrl(node), auth }, options);
}

export async function probeProxyEndpoint(
  proxy: ResolvedProxyConfig, options: { targetUrl?: string; timeoutMs?: number } = {},
): Promise<ProxyNodeProbeResult> {
  const started = performance.now(), timeoutMs = options.timeoutMs ?? HANDSHAKE_MS;
  let socket: Socket | undefined;
  let signal: AbortSignal | undefined;
  try {
    const target = new URL(options.targetUrl ?? "https://www.gstatic.com/generate_204");
    if ((target.protocol !== "http:" && target.protocol !== "https:") || target.username || target.password) throw new Error();
    signal = AbortSignal.timeout(timeoutMs);
    const tunnel = await openProxyConnection(target, proxy, timeoutMs, signal);
    socket = tunnel.socket;
    const statusCode = await new Promise<number>((resolve, reject) => {
      const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
        ...egressRequestOptions(target, tunnel.socket,
          tunnel.proxyAuthHeader ? { "proxy-authorization": tunnel.proxyAuthHeader } : {}),
        method: "HEAD", signal,
        ...(tunnel.useAbsoluteUrl ? { path: target.href } : {}),
      }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
      request.once("error", reject);
      request.end();
    });
    const latencyMs = Math.round(performance.now() - started);
    return statusCode >= 200 && statusCode < 400
      ? { ok: true, latencyMs, statusCode }
      : { ok: false, latencyMs, statusCode, error: statusCode === 407 ? "Proxy authentication failed." : "Proxy test returned an HTTP error." };
  } catch (error) {
    const kind = classifyProxyFailure(error, signal?.aborted === true);
    return { ok: false, error: probeFailureMessages[kind] };
  } finally { socket?.destroy(); }
}
