import { PROXY_NODE_DIRECT, PROXY_NODE_SYSTEM, type NetworkRoutingConfig } from "@hikoo-core/ai-law-contracts";

export function hostname(value: string): string {
  return value.replace(/^\[([^\]]+)\]$/, "$1").replace(/\.$/, "").toLowerCase();
}

function isIPv4(host: string): boolean {
  const octets = host.split(".");
  return octets.length === 4 && octets.every(octet => /^(0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255);
}

export function isLiteralLoopbackHost(value: string): boolean {
  const host = hostname(value);
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0") return true;
  if (host.startsWith("127.")) return isIPv4(host);
  if (!host.includes(":") || !/^[a-f0-9:.]+$/.test(host)) return false;
  // Canonical IPv6 also covers expanded and IPv4-mapped loopback literals.
  let ip: string;
  try { ip = new URL("http://[" + host + "]").hostname; } catch { return false; }
  return ip === "[::]" || ip === "[::1]" || ip === "[::ffff:0:0]" || /^\[::ffff:7f[\da-f]{2}:/.test(ip);
}

function matchCidr(host: string, address: string, bits: number): boolean {
  if (!isIPv4(host)) return false;
  const number = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
  const block = 2 ** (32 - bits);
  return Math.floor(number(host) / block) === Math.floor(number(address) / block);
}

export function matchesDomainPattern(host: string, pattern: string): boolean {
  const name = hostname(host);
  if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
  if (!pattern.includes("/")) return name === pattern;
  const [address, bits] = pattern.split("/");
  return matchCidr(name, address, Number(bits));
}

export function resolveEgressRoute(upstream: string, config: NetworkRoutingConfig): {
  nodeId: string; reason: "loopback" | "rule" | "default"; ruleId?: string; ruleLabel?: string;
} {
  const raw = upstream.trim();
  const host = hostname(raw.includes("://") ? new URL(raw).hostname
    : raw.startsWith("[") || /^[^:]+:\d+$/.test(raw) ? new URL("http://" + raw).hostname : raw);
  if (isLiteralLoopbackHost(host)) return { nodeId: PROXY_NODE_DIRECT, reason: "loopback" };
  for (const rule of config.rules) {
    if (rule.enabled !== false && rule.domains.some(pattern => matchesDomainPattern(host, pattern)))
      return { nodeId: rule.nodeId, reason: "rule", ruleId: rule.id, ruleLabel: rule.label };
  }
  return { nodeId: config.defaultNodeId || PROXY_NODE_SYSTEM, reason: "default" };
}
