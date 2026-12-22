import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";
import { DETAIL_CODES, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { shortLine } from "./primitives.js";

export function hostname(value: string): string {
  return value.replace(/^\[([^\]]+)\]$/, "$1").replace(/\.$/, "").toLowerCase();
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("0.0.0.0", "ipv4");
loopback.addAddress("::", "ipv6");
loopback.addAddress("::1", "ipv6");

export function isLiteralLoopbackHost(value: string): boolean {
  const host = hostname(value), family = isIP(host);
  return host === "localhost" || host.endsWith(".localhost") ||
    Boolean(family && loopback.check(host, family === 4 ? "ipv4" : "ipv6"));
}

export function parseHost(value: unknown): string {
  const host = hostname(shortLine(value, "host", 253));
  if (isIP(host)) return host;
  if (/[:\/\\@?#\s]/.test(host)) throw invalidArgument("Expected a proxy hostname or IP address.");
  const ascii = domainToASCII(host);
  if (!ascii || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(ascii)) {
    throw invalidArgument("Expected a proxy hostname or IP address.");
  }
  return ascii;
}

function matchCidr(host: string, address: string, bits: number): boolean {
  if (isIP(host) !== 4) return false;
  const number = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
  const block = 2 ** (32 - bits);
  return Math.floor(number(host) / block) === Math.floor(number(address) / block);
}

function routePatternPreview(pattern: string): string {
  return pattern.split(/[?#]/, 1)[0].replace(/^((?:[a-z][a-z\d+.-]*:)?[\\/]+)?[^\\/]*@/i, "$1").slice(0, 64);
}

export function parsePattern(raw: string, ruleName?: string): string {
  const pattern = raw.trim();
  const cidr = /^([0-9.]+)\/(0|[1-9][0-9]?)$/.exec(pattern);
  if (cidr && isIP(cidr[1]) === 4 && Number(cidr[2]) <= 32) return pattern;
  try {
    return pattern.startsWith("*.") ? "*." + parseHost(pattern.slice(2)) : parseHost(pattern);
  } catch {
    throw invalidArgument("Invalid proxy route pattern.", {
      code: DETAIL_CODES.INVALID_PROXY_ROUTE_PATTERN, pattern: routePatternPreview(pattern), ...(ruleName ? { ruleName } : {}),
    });
  }
}

export function validateDomainPatterns(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 128 || value.some(pattern => typeof pattern !== "string"))
    throw invalidArgument(`${field} 须为最多 128 项的域名或 IP 规则。`, { code: "INVALID_EGRESS_POLICY" });
  return [...new Set(value.map(pattern => parsePattern(pattern)))];
}

export function matchesDomainPattern(host: string, pattern: string): boolean {
  const name = hostname(host);
  if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
  if (!pattern.includes("/")) return name === pattern;
  const [address, bits] = pattern.split("/");
  return matchCidr(name, address, Number(bits));
}
