import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { promisify } from "node:util";
import { stripIpv6Brackets, type ResolvedProxyConfig } from "./proxy-tunnel.js";

const exec = promisify(execFile);
let systemCache: { expiresAt: number; result: Promise<Record<string, string>> } | undefined;

function macProxySettings(): Promise<Record<string, string>> {
  if (!systemCache || systemCache.expiresAt <= Date.now()) {
    systemCache = {
      expiresAt: Date.now() + 30_000,
      result: exec("/usr/sbin/scutil", ["--proxy"], { timeout: 1500 }).then(({ stdout }) => {
        const settings = Object.fromEntries([...stdout.matchAll(/^\s*([A-Za-z]\w*)\s*:\s*(.+)$/gm)]
          .map((m) => [m[1], m[2].trim()]));
        const list = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(stdout)?.[1] ?? "";
        settings.ExceptionsList = [...list.matchAll(/^\s*\d+\s*:\s*(.+)$/gm)].map((m) => m[1].trim()).join(",");
        return settings;
      }, () => ({})),
    };
  }
  return systemCache.result;
}

function bypasses(target: URL, raw: string): boolean {
  const host = stripIpv6Brackets(target.hostname).toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return raw.split(",").some((value) => {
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

export async function systemProxyFor(target: URL): Promise<ResolvedProxyConfig | undefined> {
  const env = process.env;
  if (bypasses(target, env.no_proxy ?? env.NO_PROXY ?? "")) return;
  const protocol = target.protocol === "https:" ? "https_proxy" : "http_proxy";
  const value = env[protocol] || env[protocol.toUpperCase()] || env.all_proxy || env.ALL_PROXY;
  if (value) return systemConfiguration(value);
  if (process.platform !== "darwin") return;
  const settings = await macProxySettings();
  const exceptions = (settings.ExcludeSimpleHostnames === "1" ? "<local>," : "") + (settings.ExceptionsList ?? "");
  if (bypasses(target, exceptions)) return;
  const kinds = target.protocol === "https:" ? ["HTTPS", "HTTP", "SOCKS"] : ["HTTP", "SOCKS"];
  for (const kind of kinds) {
    const host = settings[kind + "Proxy"], port = settings[kind + "Port"];
    if (settings[kind + "Enable"] === "1" && host && port) {
      const address = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
      return systemConfiguration((kind === "SOCKS" ? "socks5h" : "http") + "://" + address + ":" + port);
    }
  }
}
