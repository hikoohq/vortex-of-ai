import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

export interface ProxyAuthCredentials {
  username: string;
  password: string;
}

export interface ResolvedProxyConfig {
  mode: "direct" | "default" | "custom";
  url?: string;
  auth?: ProxyAuthCredentials;
}

export interface ProxyTunnelResult {
  socket: Socket;
  useAbsoluteUrl: boolean;
  proxyAuthHeader?: string;
}

const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function formatAuthority(hostname: string, port: number): string {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return `${host}:${port}`;
}

export function encodeBasicProxyAuth(auth: ProxyAuthCredentials): string {
  return `Basic ${Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64")}`;
}

export function proxyCredentialSecrets(proxy?: ResolvedProxyConfig, includeUsername = true): string[] {
  if (!proxy?.auth) return [];
  const { username, password } = proxy.auth;
  return [
    ...(proxy.url?.startsWith("http") ? [encodeBasicProxyAuth(proxy.auth).slice("Basic ".length)] : []),
    password, ...(includeUsername ? [username] : []),
  ];
}

function defaultPort(protocol: string): number {
  if (protocol === "https:") return 443;
  if (protocol === "http:") return 80;
  return 1080;
}

function ipv4ToBytes(ip: string): Buffer {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return Buffer.from(parts);
}

function ipv6ToBytes(ip: string): Buffer {
  const raw = stripIpv6Brackets(ip).split("%")[0];
  const halves = raw.split("::");
  if (halves.length > 2) throw new Error(`Invalid IPv6 address: ${ip}`);
  const parsePart = (segment: string): number[] => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const v4 = ipv4ToBytes(token);
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        const val = Number.parseInt(token, 16);
        if (!Number.isInteger(val) || val < 0 || val > 0xffff) throw new Error(`Invalid IPv6 group: ${token}`);
        out.push(val);
      }
    }
    return out;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) throw new Error(`Invalid IPv6 address: ${ip}`);
  const groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(groups[i], i * 2);
  return buf;
}

class SocketReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private err: Error | undefined;
  private waiter: (() => void) | undefined;

  private readonly onData = (chunk: Buffer) => {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.wake();
  };
  private readonly onEnd = () => { this.ended = true; this.wake(); };
  private readonly onClose = () => { this.ended = true; this.wake(); };
  private readonly onError = (error: Error) => { this.err = error; this.wake(); };

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onClose);
    socket.once("error", this.onError);
  }

  private wake(): void {
    const fn = this.waiter;
    this.waiter = undefined;
    fn?.();
  }

  private waitForMore(): Promise<void> {
    if (this.err) return Promise.reject(this.err);
    if (this.ended) return Promise.reject(new Error("Proxy connection closed unexpectedly during handshake."));
    return new Promise((resolve) => { this.waiter = resolve; });
  }

  async readExact(count: number): Promise<Buffer> {
    while (this.buf.length < count) await this.waitForMore();
    const out = this.buf.subarray(0, count);
    this.buf = this.buf.subarray(count);
    return out;
  }

  async readUntil(delimiter: Buffer, maxBytes: number): Promise<Buffer> {
    while (true) {
      const idx = this.buf.indexOf(delimiter);
      if (idx !== -1) {
        const end = idx + delimiter.length;
        const out = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end);
        return out;
      }
      if (this.buf.length > maxBytes) throw new Error("Proxy handshake header exceeded size limit.");
      await this.waitForMore();
    }
  }

  detach(): void {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onClose);
    this.socket.off("error", this.onError);
    if (this.buf.length > 0) {
      const rest = this.buf;
      this.buf = Buffer.alloc(0);
      this.socket.unshift(rest);
    }
  }
}

function waitForEvent(socket: Socket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off(event, onOk);
      socket.off("error", onErr);
      socket.off("close", onClose);
    };
    const onOk = () => { cleanup(); resolve(); };
    const onErr = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error("Proxy connection closed during connect.")); };
    socket.once(event, onOk);
    socket.once("error", onErr);
    socket.once("close", onClose);
  });
}

function writeAll(socket: Socket, data: Buffer | string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(data, (err) => (err ? reject(err) : resolve()));
  });
}

async function upgradeToTls(baseSocket: Socket, host: string, trackSocket: (socket: Socket) => void): Promise<Socket> {
  const tlsSocket = tlsConnect({
    socket: baseSocket,
    host,
    servername: isIP(host) ? undefined : host,
    rejectUnauthorized: true,
  });
  trackSocket(tlsSocket);
  await waitForEvent(tlsSocket, "secureConnect");
  return tlsSocket;
}

async function connectHttpOrHttpsProxy(
  proxyUrl: URL,
  targetUrl: URL,
  auth: ProxyAuthCredentials | undefined,
  trackSocket: (s: Socket) => void,
  alwaysConnect: boolean,
): Promise<ProxyTunnelResult> {
  const proxyHostRaw = stripIpv6Brackets(proxyUrl.hostname);
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : defaultPort(proxyUrl.protocol);
  const isHttpsProxy = proxyUrl.protocol === "https:";
  const proxySocket: Socket = isHttpsProxy
    ? tlsConnect({
        host: proxyHostRaw, port: proxyPort, servername: isIP(proxyHostRaw) ? undefined : proxyHostRaw,
        rejectUnauthorized: true,
      })
    : netConnect({ host: proxyHostRaw, port: proxyPort });
  trackSocket(proxySocket);
  await waitForEvent(proxySocket, isHttpsProxy ? "secureConnect" : "connect");

  const proxyAuthHeader = auth ? encodeBasicProxyAuth(auth) : undefined;
  if (targetUrl.protocol === "http:" && !alwaysConnect) {
    return { socket: proxySocket, useAbsoluteUrl: true, proxyAuthHeader };
  }

  const targetHostRaw = stripIpv6Brackets(targetUrl.hostname);
  const targetPort = targetUrl.port ? Number(targetUrl.port) : defaultPort(targetUrl.protocol);
  const authority = formatAuthority(targetUrl.hostname, targetPort);
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    ...(proxyAuthHeader ? [`Proxy-Authorization: ${proxyAuthHeader}`] : []),
    "Proxy-Connection: Keep-Alive",
    "",
    "",
  ];
  const reader = new SocketReader(proxySocket);
  try {
    await writeAll(proxySocket, lines.join("\r\n"));
    const headerBuf = await reader.readUntil(Buffer.from("\r\n\r\n"), MAX_CONNECT_HEADER_BYTES);
    const statusLine = headerBuf.toString("latin1").split("\r\n", 1)[0] ?? "";
    const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
    const status = match ? Number(match[1]) : 0;
    if (status === 407) throw new ProxyAuthenticationError();
    if (status !== 200) {
      throw new Error(`HTTP proxy CONNECT tunnel failed (${status || "invalid response"}).`);
    }
  } finally {
    reader.detach();
  }

  const socket = targetUrl.protocol === "http:" ? proxySocket : await upgradeToTls(proxySocket, targetHostRaw, trackSocket);
  return { socket, useAbsoluteUrl: false };
}

async function connectSocks5Proxy(
  proxyUrl: URL,
  targetUrl: URL,
  auth: ProxyAuthCredentials | undefined,
  trackSocket: (s: Socket) => void,
): Promise<ProxyTunnelResult> {
  const proxyHostRaw = stripIpv6Brackets(proxyUrl.hostname);
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : 1080;
  const socket = netConnect({ host: proxyHostRaw, port: proxyPort });
  trackSocket(socket);
  await waitForEvent(socket, "connect");

  const reader = new SocketReader(socket);
  try {
    const methods = auth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    await writeAll(socket, methods);
    const greeting = await reader.readExact(2);
    if (greeting[0] !== 0x05) throw new Error("Invalid SOCKS5 greeting response.");
    const chosen = greeting[1];
    if (chosen === 0xff) throw new ProxyAuthenticationError();
    if (chosen === 0x02) {
      if (!auth) throw new ProxyAuthenticationError();
      const uBuf = Buffer.from(auth.username, "utf8");
      const pBuf = Buffer.from(auth.password, "utf8");
      if (!uBuf.length || !pBuf.length || uBuf.length > 255 || pBuf.length > 255) throw new ProxyAuthenticationError();
      await writeAll(socket, Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
      const authReply = await reader.readExact(2);
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new ProxyAuthenticationError();
    } else if (chosen !== 0x00) {
      throw new Error(`Unsupported SOCKS5 authentication method: ${chosen}.`);
    }

    const targetHostRaw = stripIpv6Brackets(targetUrl.hostname);
    const targetPort = targetUrl.port ? Number(targetUrl.port) : defaultPort(targetUrl.protocol);
    let atyp: number;
    let addrBytes: Buffer;
    const ipVersion = isIP(targetHostRaw);
    if (ipVersion === 4) {
      atyp = 0x01;
      addrBytes = ipv4ToBytes(targetHostRaw);
    } else if (ipVersion === 6) {
      atyp = 0x04;
      addrBytes = ipv6ToBytes(targetHostRaw);
    } else {
      const domainBuf = Buffer.from(targetHostRaw, "utf8");
      if (domainBuf.length === 0 || domainBuf.length > 255) throw new Error("Invalid target domain length for SOCKS5.");
      atyp = 0x03;
      addrBytes = Buffer.concat([Buffer.from([domainBuf.length]), domainBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    await writeAll(socket, Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBytes, portBuf]));

    const replyHead = await reader.readExact(4);
    if (replyHead[0] !== 0x05) throw new Error("Invalid SOCKS5 CONNECT response.");
    const code = replyHead[1];
    if (code !== 0x00) {
      const kind = code >= 0x03 && code <= 0x06 ? "unreachable" : "handshake";
      throw new ProxyConnectError(`SOCKS5 CONNECT failed with reply code 0x${code.toString(16)}.`, false, false, undefined, kind);
    }
    if (replyHead[3] === 0x01) await reader.readExact(6);
    else if (replyHead[3] === 0x04) await reader.readExact(18);
    else if (replyHead[3] === 0x03) {
      const len = (await reader.readExact(1))[0];
      await reader.readExact(len + 2);
    } else {
      throw new Error(`Unsupported SOCKS5 bound address type: ${replyHead[3]}.`);
    }
  } finally {
    reader.detach();
  }

  if (targetUrl.protocol === "https:") {
    const tlsSocket = await upgradeToTls(socket, stripIpv6Brackets(targetUrl.hostname), trackSocket);
    return { socket: tlsSocket, useAbsoluteUrl: false };
  }
  return { socket, useAbsoluteUrl: false };
}

export class ProxyAuthenticationError extends Error {
  constructor() { super("Proxy authentication failed."); }
}

export type ProxyConnectFailureKind = "timeout" | "auth" | "handshake" | "unreachable";

export function classifyProxyFailure(error: unknown, timedOut = false): ProxyConnectFailureKind {
  if (error instanceof ProxyConnectError) {
    if (error.kind === "auth" || error.cause instanceof ProxyAuthenticationError) return "auth";
    if (error.kind === "timeout" || error.timedOut || timedOut) return "timeout";
    return error.kind === "handshake" ? "handshake" : "unreachable";
  }
  const cause = error as { name?: unknown; code?: unknown } | undefined;
  if (timedOut || cause?.name === "TimeoutError" || cause?.code === "ETIMEDOUT") return "timeout";
  const code = cause?.code;
  if (typeof code === "string"
    && /^(?:ERR_(?:TLS|SSL)_|CERT_|UNABLE_TO_VERIFY_|(?:DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|EPROTO)$)/.test(code)) {
    return "handshake";
  }
  return "unreachable";
}

function proxyConnectFailureKind(cause: unknown, timedOut: boolean, connected = false): ProxyConnectFailureKind {
  if (cause instanceof ProxyAuthenticationError) return "auth";
  const kind = classifyProxyFailure(cause, timedOut);
  return connected && kind === "unreachable" ? "handshake" : kind;
}

export class ProxyConnectError extends Error {
  constructor(
    message: string, readonly timedOut: boolean, readonly abortedByClient: boolean, override readonly cause?: unknown,
    readonly kind: ProxyConnectFailureKind = proxyConnectFailureKind(cause, timedOut),
  ) {
    super(message);
    this.name = "ProxyConnectError";
  }
}

function proxyAbortError(reason: unknown): ProxyConnectError {
  return (reason as { name?: string } | undefined)?.name === "TimeoutError"
    ? new ProxyConnectError("Proxy connection handshake timed out.", true, false)
    : new ProxyConnectError("Client disconnected.", false, true);
}

export async function openProxyConnection(
  targetUrl: URL,
  proxy: ResolvedProxyConfig,
  timeoutMs: number,
  clientSignal?: AbortSignal,
  { alwaysConnect = false }: { alwaysConnect?: boolean } = {},
): Promise<ProxyTunnelResult> {
  if (!proxy.url) throw new ProxyConnectError("Proxy URL is missing.", false, false);
  if (clientSignal?.aborted) throw proxyAbortError(clientSignal.reason);

  const proxyUrl = new URL(proxy.url);
  const sockets = new Set<Socket>();
  let connected = false;
  const trackSocket = (s: Socket) => {
    if (!sockets.size) s.once("connect", () => { connected = true; });
    sockets.add(s);
  };
  const destroyAll = () => { for (const s of sockets) if (!s.destroyed) s.destroy(); };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const raceGuards = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(proxyAbortError(clientSignal?.reason));
    clientSignal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      reject(new ProxyConnectError("Proxy connection handshake timed out.", true, false));
    }, Math.max(1, timeoutMs));
  });
  // Prevent unhandled rejection if handshake finishes first.
  raceGuards.catch(() => undefined);

  try {
    const connectWork = proxyUrl.protocol === "http:" || proxyUrl.protocol === "https:"
      ? connectHttpOrHttpsProxy(proxyUrl, targetUrl, proxy.auth, trackSocket, alwaysConnect)
      : proxyUrl.protocol === "socks5:" || proxyUrl.protocol === "socks5h:"
        ? connectSocks5Proxy(proxyUrl, targetUrl, proxy.auth, trackSocket)
        : Promise.reject(new Error(`Unsupported proxy scheme: ${proxyUrl.protocol}`));
    return await Promise.race([connectWork, raceGuards]);
  } catch (error) {
    destroyAll();
    if (error instanceof ProxyConnectError) throw error;
    const kind = proxyConnectFailureKind(error, false, connected);
    throw new ProxyConnectError(
      error instanceof Error ? error.message : String(error),
      kind === "timeout",
      false,
      error,
      kind,
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) clientSignal?.removeEventListener("abort", onAbort);
  }
}
