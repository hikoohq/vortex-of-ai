import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { connect } from "node:tls";
import { failedPrecondition, forbidden } from "@hikoo-core/ai-law-contracts";
import { isPublicDownloadHost, publicHttpsUrl } from "@hikoo-core/ai-scroll-spec";
import { openProxyConnection, stripIpv6Brackets, type ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";

type DownloadRoute = ResolvedProxyConfig & { release?(): Promise<void> };
export type DownloadProxy = (target: URL) => Promise<DownloadRoute | undefined>;
export class RequiredDownloadProxyError extends Error {
  constructor(override readonly cause: unknown) { super("The required download proxy is unavailable."); }
}

function response(url: URL, options: RequestOptions): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => get(url, options, resolve).once("error", reject));
}

async function request(url: URL, timeout: number, proxyFor?: DownloadProxy, cancellation?: AbortSignal) {
  const host = stripIpv6Brackets(url.hostname);
  const deadline = AbortSignal.timeout(timeout);
  const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
  signal.throwIfAborted();
  const proxy = await proxyFor?.(url).catch(error => {
    if (error instanceof RequiredDownloadProxyError) throw error.cause;
  });
  if (proxy?.url) {
    // Let the proxy resolve the original hostname, including for SOCKS downloads.
    const target = new URL(url);
    target.protocol = "http:";
    target.port = url.port || "443";
    const route = { ...proxy, url: proxy.url.replace(/^socks5:/i, "socks5h:") };
    try {
      const tunnel = await openProxyConnection(target, route, timeout, signal, { alwaysConnect: true });
      const socket = connect({ socket: tunnel.socket, host, servername: isIP(host) ? undefined : host, rejectUnauthorized: true });
      try {
        const reply = await response(url, { createConnection: () => socket, headers: { host: url.host }, signal });
        if (proxy.release) reply.once("close", () => { void proxy.release?.().catch(() => {}); });
        return reply;
      } catch (error) { socket.destroy(); throw error; }
    } catch (error) {
      if (proxy.release) {
        await proxy.release();
        throw error;
      }
    }
  }
  signal.throwIfAborted();
  const addresses = await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicDownloadHost(address)))
    throw forbidden("Download host resolves to a private address.");
  const { address, family } = addresses[0];
  return response(url, {
    agent: false, signal,
    lookup: (_host, options, callback) => options.all ? callback(null, addresses) : callback(null, address, family),
  });
}

export async function downloadHttps(source: string | URL, timeout: number, proxyFor?: DownloadProxy, cancellation?: AbortSignal) {
  let url = publicHttpsUrl(source);
  for (let hops = 0; ; hops++) {
    const res = await request(url, timeout, proxyFor, cancellation);
    const status = res.statusCode ?? 0;
    if (status < 300 || status >= 400) return res;
    const location = res.headers.location;
    res.destroy();
    if (!location || hops === 5) throw failedPrecondition("Invalid or excessive HTTPS download redirects.");
    url = publicHttpsUrl(new URL(location, url));
  }
}
