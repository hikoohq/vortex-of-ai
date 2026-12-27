import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { DETAIL_CODES, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { shortLine } from "./primitives.js";
import { hostname } from "./egress-route.js";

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
