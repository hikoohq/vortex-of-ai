import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP, type Socket } from "node:net";
import { forbidden, invalidArgument, unavailable } from "@hikoo-core/ai-law-contracts";
import { z } from "@hikoo-core/ai-tide-core";
import { openProxyConnection, stripIpv6Brackets } from "@hikoo-core/ai-tide-core/net";
import type { DownloadProxy } from "./public-download.js";

const limits = { request: 1024 * 1024, response: 2 * 1024 * 1024 };
const nonPublic = new BlockList(), globalV6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(network, prefix, "ipv4");
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  nonPublic.addSubnet(network, prefix, "ipv6");
}

export function publicCommunityAddress(address: string) {
  const family = isIP(address);
  return family === 4 ? !nonPublic.check(address, "ipv4")
    : family === 6 && globalV6.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
}

export function communityEgressUrl(input: string, approved: readonly string[]) {
  const url = URL.parse(input);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
    !approved.includes(url.hostname) || isIP(stripIpv6Brackets(url.hostname)) || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)) {
    throw forbidden("The community plugin requested a host outside its approved HTTPS destinations.");
  }
  return url;
}

const inputSchema = z.strictObject({
  url: z.string().max(8_192), method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
  headers: z.record(z.string(), z.string()), body: z.string().max(Math.ceil(limits.request / 3) * 4).optional(),
});
const unsafeHeader = /^(?:host|content-length|connection|proxy-.*|transfer-encoding|te|trailer|upgrade|expect)$/i;

/** The socket uses an already validated address while TLS still verifies the approved DNS name. */
export async function fetchCommunity(raw: unknown, approved: readonly string[], cancellation: AbortSignal, proxyFor?: DownloadProxy) {
  const input = inputSchema.parse(raw), url = communityEgressUrl(input.url, approved);
  const headers = Object.entries(input.headers);
  if (headers.length > 64 || headers.some(([name, value]) => unsafeHeader.test(name) || /[\r\n\0]/.test(value) ||
    value.length > 8192 || name.length > 128)) throw invalidArgument("Invalid community HTTPS request headers.");
  const bytes = input.body === undefined ? undefined : Buffer.from(input.body, "base64");
  if (bytes && (bytes.length > limits.request || bytes.toString("base64") !== input.body)) throw invalidArgument("Invalid community request body.");
  const timeoutMs = 20_000;
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(timeoutMs)]);
  signal.throwIfAborted();
  const proxy = await proxyFor?.(url);
  let socket: Socket | undefined;
  try {
    signal.throwIfAborted();
    let hostname = url.hostname;
    if (proxy?.url) {
      const route = { ...proxy, url: proxy.url.replace(/^socks5:/i, "socks5h:") };
      ({ socket } = await openProxyConnection(url, route, timeoutMs, signal));
    } else {
      const addresses = await lookup(hostname, { all: true });
      // A TUN resolver can return a synthetic IPv4 address for an approved DNS name.
      if (!addresses.length || addresses.some(({ address }) => !publicCommunityAddress(address) &&
          !(isIP(address) === 4 && /^198\.1[89]\./.test(address)))) {
        throw forbidden("The approved community destination resolves to a private or reserved address.");
      }
      hostname = addresses[0].address;
    }
    signal.throwIfAborted();
    return await new Promise<{ status: number; headers: [string, string][]; body: string }>((done, fail) => {
      const req = request({ hostname, port: 443, servername: url.hostname, rejectUnauthorized: true, signal,
        ...(socket ? { createConnection: () => socket! } : { agent: false }),
        method: input.method, path: url.pathname + url.search, headers: {
          ...Object.fromEntries(headers), host: url.hostname, ...(bytes ? { "content-length": bytes.length } : {}),
        } }, res => {
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > limits.response) res.destroy(unavailable("Community response exceeds its size limit."));
          else chunks.push(chunk);
        });
        res.once("error", fail);
        res.once("end", () => done({ status: res.statusCode ?? 502,
          headers: Object.entries(res.headers).flatMap(([name, value]) =>
            value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(entry => [name, entry] as [string, string])),
          body: Buffer.concat(chunks).toString("base64") }));
      });
      req.once("error", fail);
      req.end(bytes);
    });
  } finally {
    socket?.destroy();
    await proxy?.release?.().catch(() => undefined);
  }
}
