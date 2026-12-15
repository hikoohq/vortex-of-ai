import { invalidArgument } from "./errors.js";
import type { EncryptedProxyProtocol, ProxyNodeXrayOptions } from "./network.js";

const stringLimits = {
  flow: 32, encryption: 64, cipher: 32, network: 16, security: 16, sni: 253, fingerprint: 32,
  realityPublicKey: 128, realityShortId: 16, realitySpiderX: 256, path: 512, hostHeader: 253,
  serviceName: 256, xhttpMode: 16,
} as const;
const control = /[\x00-\x1f\x7f]/;
const vmessCiphers = ["auto", "aes-128-gcm", "chacha20-poly1305", "none", "zero"];
const ssCiphers = [
  "aes-128-gcm", "aes-256-gcm", "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305",
  "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305",
];
const flows = ["xtls-rprx-vision", "xtls-rprx-vision-udp443"];

function privateIpv4(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function privateXrayHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.includes(":")) {
    let ipv6: string;
    try { ipv6 = new URL("http://[" + host + "]").hostname.slice(1, -1); }
    catch { return false; }
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(ipv6);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      return privateIpv4(high >>> 8, high & 255);
    }
    return ipv6 === "::" || ipv6 === "::1" || /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(ipv6);
  }
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return false;
  const [a, b, c, d] = host.split(".").map(Number);
  return [a, b, c, d].every(octet => octet <= 255) && privateIpv4(a, b);
}

export function validateProxyNodeXrayOptions(protocol: EncryptedProxyProtocol, value: unknown, host?: string): ProxyNodeXrayOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidArgument("Expected Xray proxy options.");
  for (const [key, field] of Object.entries(value)) {
    if (Object.hasOwn(stringLimits, key)) {
      if (typeof field !== "string" || field.length > stringLimits[key as keyof typeof stringLimits] || control.test(field))
        throw invalidArgument("Invalid Xray option: " + key);
    } else if (key === "alterId") {
      if (typeof field !== "number" || !Number.isInteger(field) || field < 0 || field > 65535)
        throw invalidArgument("Invalid VMess alterId.");
    } else if (key === "allowInsecure") {
      if (typeof field !== "boolean") throw invalidArgument("Expected a boolean for allowInsecure.");
      if (field) throw invalidArgument("TLS allowInsecure is not supported by Xray-core v26.");
    } else if (key === "alpn") {
      if (!Array.isArray(field) || field.length > 8 || field.some(x => typeof x !== "string" || !x || x.length > 32 || control.test(x)))
        throw invalidArgument("Invalid Xray ALPN.");
    } else {
      throw invalidArgument("Unknown Xray option. Keep credentials in the Vault.");
    }
  }
  const options = value as ProxyNodeXrayOptions;
  const { network = "tcp", security = protocol === "trojan" ? "tls" : "none", flow, cipher } = options;
  if (!["tcp", "ws", "grpc", "xhttp"].includes(network) || (protocol === "ss" && network !== "tcp"))
    throw invalidArgument("Unsupported Xray transport network.");
  if (!["none", "tls", "reality"].includes(security) || (protocol === "ss" && security !== "none") ||
      (protocol === "vmess" && security === "reality"))
    throw invalidArgument("Selected transport security is not supported for this protocol.");
  if (security === "reality" && network === "ws")
    throw invalidArgument("REALITY security is only supported with tcp, grpc, or xhttp transport.");
  if (host !== undefined && security === "none" &&
      (protocol === "trojan" || (protocol === "vless" && (options.encryption ?? "none") === "none")) && !privateXrayHost(host))
    throw invalidArgument("Plaintext VLESS or Trojan requires TLS or REALITY for public hosts in Xray-core v26.");
  if ((flow !== undefined && protocol !== "vless") ||
      (flow && (!flows.includes(flow) || network !== "tcp" || security === "none")))
    throw invalidArgument("VLESS flow requires tcp transport with tls or reality security.");
  if ((options.encryption !== undefined && protocol !== "vless") ||
      (options.alterId !== undefined && protocol !== "vmess"))
    throw invalidArgument("Selected options are not supported for this protocol.");
  if ((protocol === "ss" && (!cipher || !ssCiphers.includes(cipher))) ||
      (protocol === "vmess" && cipher !== undefined && !vmessCiphers.includes(cipher)) ||
      (cipher !== undefined && protocol !== "vmess" && protocol !== "ss"))
    throw invalidArgument("Unsupported proxy cipher.");

  if (options.sni !== undefined &&
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(options.sni))
    throw invalidArgument("Invalid Xray server name.");
  if (security === "reality" && (!options.sni || !options.realityPublicKey))
    throw invalidArgument("REALITY requires a public key and server name.");
  if (options.realityPublicKey !== undefined && !/^[A-Za-z0-9_-]+$/.test(options.realityPublicKey))
    throw invalidArgument("Invalid REALITY public key.");
  if (options.realityShortId !== undefined && !/^(?:[0-9a-f]{2}){0,8}$/i.test(options.realityShortId))
    throw invalidArgument("Invalid REALITY short ID.");
  if (options.xhttpMode !== undefined && !["auto", "packet-up", "stream-up", "stream-one"].includes(options.xhttpMode))
    throw invalidArgument("Unsupported XHTTP mode.");
  if ([options.path, options.realitySpiderX].some(path => path && (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))) ||
      (options.hostHeader && /[\s/\\@#?]/.test(options.hostHeader)) ||
      (options.serviceName && /[\\?#]/.test(options.serviceName)))
    throw invalidArgument("Invalid Xray transport path or host.");
  return options;
}
