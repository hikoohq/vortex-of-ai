import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { promisify } from "node:util";
import { stripIpv6Brackets, type ResolvedProxyConfig } from "./proxy-tunnel.js";

const exec = promisify(execFile);
type Command = (file: string, args: string[], options: { timeout: number; windowsHide: boolean }) => Promise<{ stdout: string }>;
type ProxySettings = { http?: string; https?: string; socks?: string; bypass?: string };
const systemCache = new WeakMap<Command, Map<NodeJS.Platform, { expiresAt: number; result: Promise<ProxySettings> }>>();

function addressFor(host: string, port: string, scheme: string) {
  if (!host || !port || port === "0") return;
  const address = isIP(host) === 6 ? "[" + host + "]" : host;
  return scheme + "://" + address + ":" + port;
}

async function macProxySettings(run: Command): Promise<ProxySettings> {
  const { stdout } = await run("/usr/sbin/scutil", ["--proxy"], { timeout: 1_500, windowsHide: true });
  const settings = Object.fromEntries([...stdout.matchAll(/^\s*([A-Za-z]\w*)\s*:\s*(.+)$/gm)]
    .map((m) => [m[1], m[2].trim()]));
  const list = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(stdout)?.[1] ?? "";
  const bypass = (settings.ExcludeSimpleHostnames === "1" ? "<local>," : "") +
    [...list.matchAll(/^\s*\d+\s*:\s*(.+)$/gm)].map(m => m[1].trim()).join(",");
  const get = (kind: string, scheme: string) => settings[kind + "Enable"] === "1"
    ? addressFor(settings[kind + "Proxy"], settings[kind + "Port"], scheme) : undefined;
  return { http: get("HTTP", "http"), https: get("HTTPS", "http"), socks: get("SOCKS", "socks5h"), bypass };
}

async function windowsProxySettings(run: Command): Promise<ProxySettings> {
  const { stdout } = await run("reg.exe", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
    { timeout: 1_500, windowsHide: true });
  const values = Object.fromEntries([...stdout.matchAll(/^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s+(.+)$/gim)]
    .map(([, key, value]) => [key.toLowerCase(), value.trim()]));
  if (!/^(?:0x)?0*1$/i.test(values.proxyenable ?? "") || !values.proxyserver) return {};
  const server = values.proxyserver, bypass = values.proxyoverride;
  if (!server.includes("=")) return { http: server, https: server, bypass };
  const endpoints = Object.fromEntries(server.split(";").map(entry => entry.trim().split("=", 2))
    .map(([kind, value]) => [kind.toLowerCase(), value?.trim()]));
  const socks = endpoints.socks;
  return { http: endpoints.http, https: endpoints.https, socks: socks && (socks.includes("://") ? socks : "socks5h://" + socks), bypass };
}

async function linuxProxySettings(run: Command): Promise<ProxySettings> {
  const schema = "org.gnome.system.proxy";
  const get = (suffix: string, key: string) => run("gsettings", ["get", schema + suffix, key], { timeout: 1_500, windowsHide: true })
    .then(({ stdout }) => stdout.trim(), () => "");
  const unquote = (value: string) => value.replace(/^(['"])(.*)\1$/, "$2");
  if (unquote(await get("", "mode")) !== "manual") return {};
  const endpoint = async (kind: string, scheme: string) => {
    const [host, port] = await Promise.all([get("." + kind, "host"), get("." + kind, "port")]);
    return addressFor(unquote(host), port, scheme);
  };
  const [http, https, socks, ignores] = await Promise.all([
    endpoint("http", "http"), endpoint("https", "http"), endpoint("socks", "socks5h"), get("", "ignore-hosts"),
  ]);
  const bypass = [...ignores.matchAll(/(['"])([^'"]*)\1/g)].map(m => m[2]).join(",");
  return { http, https, socks, bypass };
}

function systemSettings(platform: NodeJS.Platform, run: Command): Promise<ProxySettings> {
  const read = platform === "darwin" ? macProxySettings : platform === "win32" ? windowsProxySettings
    : platform === "linux" ? linuxProxySettings : undefined;
  if (!read) return Promise.resolve({});
  let cache = systemCache.get(run);
  if (!cache) {
    cache = new Map();
    systemCache.set(run, cache);
  }
  const cached = cache.get(platform), now = Date.now();
  if (cached && cached.expiresAt > now) return cached.result;
  const result = read(run).catch(() => ({}));
  cache.set(platform, { expiresAt: now + 30_000, result });
  return result;
}

function bypasses(target: URL, raw: string, windowsOverride = false): boolean {
  const host = stripIpv6Brackets(target.hostname).toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return raw.split(/[,;]/).some((value) => {
    const pattern = value.trim().toLowerCase();
    if (pattern === "*") return true;
    if (pattern === "<local>") return !isIP(host) && !host.includes(".");
    if (stripIpv6Brackets(pattern) === host) return true;
    const [, address, bits] = /^(.+)\/(\d+)$/.exec(pattern) ?? [];
    const family = address && isIP(address);
    if (family && isIP(host) === family && Number(bits) <= (family === 4 ? 32 : 128)) {
      const block = new BlockList(), type = family === 4 ? "ipv4" : "ipv6";
      block.addSubnet(address, Number(bits), type);
      return block.check(host, type);
    }
    const [, domain, expectedPort] = /^(\[[^\]]+\]|[^:]+?)(?::(\d+))?$/.exec(pattern) ?? [];
    if (!domain || (expectedPort && expectedPort !== port)) return false;
    if (windowsOverride && /^(?:\d{1,3}\.){1,3}\*$/.test(domain))
      return isIP(host) === 4 && host.startsWith(domain.slice(0, -1));
    const suffix = stripIpv6Brackets(domain).replace(/^\*?\./, "");
    return host === suffix || (domain !== suffix && host.endsWith("." + suffix));
  });
}

function systemConfiguration(value: string): ResolvedProxyConfig {
  const url = new URL(value.includes("://") ? value : "http://" + value);
  const auth = url.username || url.password ? {
    username: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  } : undefined;
  url.username = url.password = "";
  return { mode: "custom", url: url.href, ...(auth ? { auth } : {}) };
}

export async function systemProxyFor(target: URL, { env = process.env, platform = process.platform, run = exec }:
  { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; run?: Command } = {}): Promise<ResolvedProxyConfig | undefined> {
  if (bypasses(target, env.no_proxy ?? env.NO_PROXY ?? "")) return;
  const protocol = target.protocol === "https:" ? "https_proxy" : "http_proxy";
  const value = env[protocol] || env[protocol.toUpperCase()] || env.all_proxy || env.ALL_PROXY;
  if (value) return systemConfiguration(value);
  const settings = await systemSettings(platform, run);
  if (bypasses(target, settings.bypass ?? "", platform === "win32")) return;
  const address = (target.protocol === "https:" ? settings.https : undefined) || settings.http || settings.socks;
  if (address) return systemConfiguration(address);
}
