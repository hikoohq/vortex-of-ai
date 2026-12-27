import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { parseDocument } from "yaml";
import {
  invalidArgument, isEncryptedProxyProtocol, isVortexError, PROXY_NODE_PROTOCOLS, validateProxyNodeXrayOptions,
  type EncryptedProxyProtocol, type ProxyImportSkipped, type ProxyImportSkipReasonCode, type ProxyNode, type ProxyNodeProtocol,
  type ProxyNodeSecret,
} from "@hikoo-core/ai-law-contracts";
import { stripIpv6Brackets, type ProxyAuthCredentials } from "./proxy-tunnel.js";

export interface ProxyImportItem {
  node: ProxyNode;
  auth?: ProxyAuthCredentials;
  secret?: ProxyNodeSecret;
  fourPart?: boolean;
}
export interface ProxyImportResult {
  nodes: ProxyImportItem[];
  skippedUnsupported: ProxyImportSkipped[];
}

type Row = Record<string, unknown>;
type Candidate = Omit<ProxyImportItem, "node"> & { node: Omit<ProxyNode, "id"> };
const uriScheme = /^([a-z][a-z0-9+.-]*):\/\//i;
const fourPart = /^(\[[^\]\s]+\]|[^:\s/\\@#?]+):(\d{1,5}):([^:]*):(.*)$/;
const control = /[\x00-\x1f\x7f]/;
const tlsSocks = new Set(["socks5s", "socks5+tls", "socks5h+tls", "socks+tls"]);
const unsupported = new Set(["hysteria", "hysteria2", "hy2", "tuic", "anytls", "wireguard", "ssr", "snell", ...tlsSocks]);
const isSocks = (protocol: ProxyNodeProtocol) => protocol === "socks5" || protocol === "socks5h";

function record(input: unknown): Row {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
  return input as Row;
}

function rows(input: unknown): { value: unknown; listener?: boolean }[] {
  if (Array.isArray(input)) return input.map(value => ({ value }));
  if (input && typeof input === "object") {
    const data = record(input);
    const keys = ["proxies", "listeners", "nodes"];
    if (keys.some(key => Object.hasOwn(data, key))) {
      return keys.flatMap(key => Array.isArray(data[key])
        ? data[key].map(value => ({ value, listener: key === "listeners" }))
        : Object.hasOwn(data, key) ? [{ value: data[key], listener: key === "listeners" }] : []);
    }
  }
  return [{ value: input }];
}

function hostAndPort(input: unknown, rawPort: unknown) {
  if (typeof input !== "string" || !input || control.test(input) || /[\s@/?#\\%]/.test(input)) throw new Error();
  const address = stripIpv6Brackets(input);
  const ip = isIP(address);
  const host = ip ? address.toLowerCase() : domainToASCII(address).toLowerCase().replace(/\.$/, "");
  if ((input.startsWith("[") && ip !== 6) || !host || host.length > 253 ||
      (!ip && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(host))) throw new Error();
  const port = typeof rawPort === "string" && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : rawPort;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  return { host, port };
}

function label(address: { host: string; port: number }) {
  return (address.host.includes(":") ? "[" + address.host + "]" : address.host) + ":" + address.port;
}

function nameOr(value: unknown, fallback: string) {
  return typeof value === "string" && !control.test(value) ? value.trim().slice(0, 120) || fallback : fallback;
}

function credentials(username: unknown = "", password: unknown = ""): ProxyAuthCredentials | undefined {
  if (typeof username !== "string" || typeof password !== "string" || control.test(username + password) ||
      Buffer.byteLength(username) > 255 || Buffer.byteLength(password) > 255) throw new Error();
  return username || password ? { username, password } : undefined;
}

function standard(protocol: ProxyNodeProtocol, address: ReturnType<typeof hostAndPort>, name: unknown, auth?: ProxyAuthCredentials): Candidate {
  return {
    node: { ...address, protocol, name: nameOr(name, label(address)), ...(auth ? { hasAuth: true } : {}) },
    ...(auth ? { auth } : {}),
  };
}

function decode64(data: string): string {
  if (!/^[a-z0-9+/_-]+={0,2}$/i.test(data) || data.replace(/=+$/, "").length % 4 === 1) throw new Error();
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data, "base64url"));
}

function secretFor(protocol: EncryptedProxyProtocol, value: unknown): ProxyNodeSecret {
  if (typeof value !== "string" || !value || control.test(value)) throw new Error();
  if (protocol === "vless" || protocol === "vmess") {
    if (!/^[!-~]{1,128}$/.test(value)) throw new Error();
    return { uuid: value };
  }
  if (Buffer.byteLength(value) > 512) throw new Error();
  return { password: value };
}

function sub(row: Row, key: string) {
  return row[key] === undefined ? {} : record(row[key]);
}

function encrypted(protocol: EncryptedProxyProtocol, row: Row): Candidate {
  if (typeof row.name === "string" && control.test(row.name)) throw new Error();
  const reality = sub(row, "reality-opts");
  const ws = sub(row, "ws-opts"), grpc = sub(row, "grpc-opts"), xhttp = sub(row, "xhttp-opts");
  const headers = sub(ws, "headers");
  const address = hostAndPort(row.server, row.port);
  const network = row.network === "raw" ? "tcp" : row.network === "websocket" ? "ws"
    : row.network === "splithttp" ? "xhttp" : row.network;
  const security = row.security ?? (row["reality-opts"] !== undefined ? "reality"
    : row.tls === true || row.tls === "tls" ? "tls" : row.tls === false ? "none" : undefined);
  const xray = Object.fromEntries(Object.entries({
    network, security,
    flow: row.flow, encryption: row.encryption,
    cipher: row.cipher,
    alterId: row.alterId,
    sni: row.sni ?? row.servername,
    fingerprint: row["client-fingerprint"],
    alpn: row.alpn, allowInsecure: row["skip-cert-verify"],
    realityPublicKey: reality["public-key"], realityShortId: reality["short-id"],
    realitySpiderX: reality["spider-x"],
    path: ws.path ?? xhttp.path ?? row.path,
    hostHeader: headers.Host ?? headers.host ?? xhttp.host ?? row.hostHeader,
    serviceName: grpc["grpc-service-name"] ?? grpc.serviceName ?? row.serviceName,
    xhttpMode: xhttp.mode ?? row.xhttpMode,
  }).filter(([, value]) => value !== undefined));
  const options = validateProxyNodeXrayOptions(protocol, xray, address.host);
  const secret = secretFor(protocol, protocol === "vless" || protocol === "vmess" ? row.uuid : row.password);
  const credential = secret.uuid ?? (secret.password && secret.password.length >= 8 ? secret.password : undefined);
  if (credential && [options.path, options.realitySpiderX, options.hostHeader, options.serviceName].some(field =>
    field?.includes(credential) || (field?.includes("%") && decodeTransportField(field).includes(credential))))
    throw new ImportSkip("INVALID_NODE_OPTIONS", "Encrypted node transport field must not embed its authentication secret.");
  return {
    node: { ...address, protocol, name: nameOr(row.name, label(address)), hasAuth: true, xray: options },
    secret,
  };
}

function shadowsocksUri(raw: string): Candidate {
  let body = raw.slice(5);
  const hash = body.indexOf("#");
  const name = hash === -1 ? undefined : decodeURIComponent(body.slice(hash + 1));
  if (hash !== -1) body = body.slice(0, hash);
  const queryIndex = body.indexOf("?");
  if (queryIndex !== -1) {
    const query = new URLSearchParams(body.slice(queryIndex + 1));
    if (query.has("plugin")) throw new ImportSkip("SHADOWSOCKS_PLUGIN_UNSUPPORTED", "Shadowsocks SIP003 plugins are not supported.");
    body = body.slice(0, queryIndex);
  }
  if (!body.includes("@")) body = decode64(body);
  const split = body.lastIndexOf("@");
  if (split < 1 || control.test(body)) throw new Error();
  const address = new URL("ss://" + body.slice(split + 1));
  if (address.username || address.password || (address.pathname && address.pathname !== "/") || address.search || address.hash)
    throw new Error();
  const userInfo = decodeURIComponent(body.slice(0, split));
  const decoded = userInfo.includes(":") ? userInfo : decode64(userInfo);
  const colon = decoded.indexOf(":");
  if (colon < 1) throw new Error();
  return encrypted("ss", {
    name, server: address.hostname, port: address.port,
    cipher: decoded.slice(0, colon), password: decoded.slice(colon + 1),
  });
}

function decodeTransportField(field: string): string {
  try { return decodeURIComponent(field); } catch { return field; }
}

function omitEmpty<T>(value: T): T | undefined {
  return value === "" ? undefined : value;
}

function normalizeAlpn(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const entries = value.split(",").map(item => item.trim()).filter(Boolean);
  return entries.length ? entries : undefined;
}

function shareLinkXhttpMode(network: unknown, mode: unknown) {
  if (network === "grpc" && mode !== undefined && mode !== "gun")
    throw new ImportSkip("INVALID_NODE_OPTIONS", "Unsupported gRPC mode.");
  return network === "xhttp" || network === "splithttp" ? mode : undefined;
}

function vmessUri(raw: string): Candidate {
  const row = record(JSON.parse(decode64(raw.slice(8))));
  return encrypted("vmess", {
    name: row.ps, server: row.add, port: row.port, uuid: row.id,
    network: row.net, cipher: row.scy,
    alterId: typeof row.aid === "string" && /^\d{1,5}$/.test(row.aid) ? Number(row.aid) : row.aid,
    security: row.tls || undefined,
    sni: omitEmpty(row.sni), "client-fingerprint": omitEmpty(row.fp),
    alpn: normalizeAlpn(row.alpn),
    path: row.net === "grpc" ? undefined : omitEmpty(row.path), hostHeader: omitEmpty(row.host),
    serviceName: row.net === "grpc" ? omitEmpty(row.path) : undefined,
    xhttpMode: shareLinkXhttpMode(row.net, omitEmpty(row.mode)),
  });
}

function encryptedUri(protocol: EncryptedProxyProtocol, raw: string): Candidate {
  if (protocol === "ss") return shadowsocksUri(raw);
  if (protocol === "vmess") return vmessUri(raw);
  const url = new URL(raw), query = url.searchParams;
  if (url.password || (url.pathname && url.pathname !== "/")) throw new Error();
  const get = (key: string) => omitEmpty(query.get(key) ?? undefined);
  const publicKey = get("pbk"), shortId = get("sid"), spiderX = get("spx");
  const value = decodeURIComponent(url.username);
  const network = get("type");
  return encrypted(protocol, {
    name: decodeURIComponent(url.hash.slice(1)), server: url.hostname, port: url.port,
    uuid: protocol === "vless" ? value : undefined, password: protocol === "trojan" ? value : undefined,
    network, security: get("security"), flow: get("flow"), encryption: get("encryption"),
    sni: get("sni") ?? get("peer"), "client-fingerprint": get("fp"), alpn: normalizeAlpn(get("alpn")),
    "skip-cert-verify": query.has("allowInsecure") ? ["1", "true"].includes(get("allowInsecure") ?? "") : undefined,
    "reality-opts": publicKey || shortId || spiderX ? {
      "public-key": publicKey, "short-id": shortId, "spider-x": spiderX,
    } : undefined,
    path: get("path"), hostHeader: get("host"), serviceName: get("serviceName"),
    xhttpMode: shareLinkXhttpMode(network, get("mode")),
  });
}

class ImportSkip extends Error {
  constructor(readonly reasonCode: ProxyImportSkipReasonCode, message: string) { super(message); }
}
const unsupportedSocksTls = () => new ImportSkip("KERNEL_PROTOCOL_UNSUPPORTED", "TLS over SOCKS5 is not supported by the built-in proxy tunnel.");
const securityEnabled = (value: unknown) => typeof value === "string" && !["", "none", "false"].includes(value.trim().toLowerCase());
const tlsEnabled = (value: unknown) => value === true || value === 1 ||
  typeof value === "string" && !["", "0", "false", "none"].includes(value.trim().toLowerCase());

function checkSocksOptions(row: Row) {
  const { tls, security } = row;
  if (tlsEnabled(tls) || securityEnabled(security) || row["reality-opts"] !== undefined) throw unsupportedSocksTls();
  if (tls !== null && typeof tls === "object") throw invalidArgument("Invalid SOCKS5 TLS option.");
}

function checkStandardQuery(protocol: ProxyNodeProtocol, query: URLSearchParams) {
  const params = [...query];
  if (isSocks(protocol) && params.some(([key, value]) => key === "tls" && tlsEnabled(value) ||
    key === "security" && securityEnabled(value))) throw unsupportedSocksTls();
  if (params.some(([key]) => !isSocks(protocol) || key !== "security" && key !== "tls")) throw new Error();
}

function checkProtocol(type: string): ProxyNodeProtocol {
  if (PROXY_NODE_PROTOCOLS.includes(type as ProxyNodeProtocol)) return type as ProxyNodeProtocol;
  if (tlsSocks.has(type)) throw unsupportedSocksTls();
  if (unsupported.has(type)) throw new ImportSkip("KERNEL_PROTOCOL_UNSUPPORTED", "Protocol is not supported by the built-in Xray-core kernel.");
  throw new ImportSkip("PROTOCOL_UNSUPPORTED", "Unsupported proxy protocol.");
}

export function allocateProxyImportId(node: Pick<ProxyNode, "protocol" | "host" | "port" | "name">, used: Set<string>): string {
  const base = "proxy-" + createHash("sha256").update(JSON.stringify([node.protocol, node.host, node.port, node.name])).digest("hex").slice(0, 12);
  let id = base;
  for (let n = 2; used.has(id); n++) id = base + "-" + n;
  used.add(id);
  return id;
}

export function parseProxyImport(raw: string, options?: { defaultFourPartProtocol?: "http" | "socks5" }): ProxyImportResult {
  const result: ProxyImportResult = { nodes: [], skippedUnsupported: [] };
  if (Buffer.byteLength(raw) > 1024 * 1024) {
    result.skippedUnsupported.push({ name: "Import", type: "document", reasonCode: "DOCUMENT_TOO_LARGE", reason: "Proxy import exceeds 1 MiB." });
    return result;
  }
  const lines = raw.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith("#"));
  if (!lines.length) return result;
  let input: ReturnType<typeof rows>;
  const first = lines[0].trim();
  const firstFour = fourPart.exec(first);
  if (uriScheme.test(first) || (firstFour && Number(firstFour[2]) >= 1 && Number(firstFour[2]) <= 65535)) input = rows(lines);
  else {
    try {
      const doc = parseDocument(raw);
      if (doc.errors.length) throw new Error();
      input = rows(doc.toJS({ maxAliasCount: 64 }));
    } catch {
      result.skippedUnsupported.push({ name: "Import", type: "document", reasonCode: "INVALID_DOCUMENT", reason: "Invalid JSON or YAML proxy configuration." });
      return result;
    }
  }
  const ids = new Set<string>();
  for (const [index, { value, listener }] of input.slice(0, 500).entries()) {
    const name = "Proxy " + (index + 1);
    let type = "unknown";
    try {
      let candidate: Candidate;
      if (typeof value === "string") {
        if (control.test(value)) throw new Error();
        const line = value.trim();
        const parts = fourPart.exec(line);
        if (parts && !uriScheme.test(line)) {
          const protocol = options?.defaultFourPartProtocol === "socks5" ? "socks5h" : "http";
          type = protocol;
          const auth = credentials(parts[3], parts[4]);
          if (!auth) throw new Error();
          candidate = { ...standard(protocol, hostAndPort(parts[1], parts[2]), undefined, auth), fourPart: true };
        } else {
          type = uriScheme.exec(line)?.[1].toLowerCase() ?? type;
          const protocol = checkProtocol(type);
          if (isEncryptedProxyProtocol(protocol)) candidate = encryptedUri(protocol, line);
          else {
            const url = new URL(line);
            checkStandardQuery(protocol, url.searchParams);
            if (url.pathname && url.pathname !== "/") throw new Error();
            const address = hostAndPort(url.hostname, url.port || (type === "http" ? 80 : type === "https" ? 443 : 1080));
            let name = url.hash.slice(1);
            try { name = decodeURIComponent(name); }
            catch (error) { if (!(error instanceof URIError)) throw error; }
            candidate = standard(protocol, address, name.trim(), credentials(decodeURIComponent(url.username), decodeURIComponent(url.password)));
          }
        }
      } else {
        const row = record(value);
        const rawType = row.type ?? row.protocol;
        type = typeof rawType === "string" ? rawType.trim().toLowerCase() : type;
        if (typeof rawType === "string" && control.test(rawType)) throw new Error();
        if (listener && type === "mixed") type = "http";
        if (listener && type === "socks") type = "socks5";
        if (type === "http" && row.tls === true) type = "https";
        const protocol = checkProtocol(type);
        if (isSocks(protocol)) checkSocksOptions(row);
        if (typeof row.name === "string" && control.test(row.name)) throw new Error();
        if (isEncryptedProxyProtocol(protocol)) {
          if (protocol === "ss" && row.plugin !== undefined)
            throw new ImportSkip("SHADOWSOCKS_PLUGIN_UNSUPPORTED", "Shadowsocks SIP003 plugins are not supported.");
          candidate = encrypted(protocol, { ...row, server: row.server ?? row.host });
        } else {
          let host = row.server ?? row.host ?? (listener ? row.listen ?? "127.0.0.1" : undefined);
          if (listener && (host === "*" || host === "0.0.0.0" || host === "::")) host = "127.0.0.1";
          candidate = standard(protocol, hostAndPort(host, row.port), row.name, credentials(row.username, row.password));
        }
      }
      const { node } = candidate;
      result.nodes.push({ ...candidate, node: { ...node, id: allocateProxyImportId(node, ids) } });
    } catch (error) {
      const safeType = PROXY_NODE_PROTOCOLS.includes(type as ProxyNodeProtocol) || unsupported.has(type) ? type : "unknown";
      const detail = error instanceof ImportSkip ? { reasonCode: error.reasonCode, reason: error.message }
        : isVortexError(error) ? { reasonCode: "INVALID_NODE_OPTIONS" as const, reason: error.message }
        : { reasonCode: "INVALID_ENDPOINT_OR_CREDENTIALS" as const, reason: "Invalid proxy endpoint or credentials." };
      result.skippedUnsupported.push({ name, type: safeType, ...detail });
    }
  }
  if (input.length > 500) result.skippedUnsupported.push({ name: "Import", type: "document", reasonCode: "NODE_LIMIT_EXCEEDED", reason: "Proxy import is limited to 500 nodes." });
  return result;
}
