import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { dirname, join } from "node:path";
import { domainToASCII } from "node:url";
import {
  DETAIL_CODES, invalidArgument, isVortexError, isEncryptedProxyProtocol, PROXY_NODE_DIRECT, PROXY_NODE_PROTOCOLS, PROXY_NODE_SYSTEM,
  validateProxyNodeXrayOptions, type MarketMirrorUrlErrorReason, type NetworkRoutingConfig, type ProxyNode, type ProxyNodeProtocol,
  type ProxyNodeSecret, type VendorRouteRule,
} from "@hikoo-core/ai-law-contracts";
import { resolveHikooHome } from "./files.js";
import { assertWritableSpecVersion, checkId, object, rejectSecretFields, shortLine, strings, type Document } from "./primitives.js";
import { normalizeUserTags } from "./user-tags.js";

export function networkRoutingPath(home?: string): string {
  return join(resolveHikooHome(home), "network-routing.json");
}

function hostname(value: string): string {
  return value.replace(/^\[([^\]]+)\]$/, "$1").replace(/\.$/, "").toLowerCase();
}

const nonPublic = new BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const)
  nonPublic.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const)
  nonPublic.addSubnet(address, bits, "ipv6");

export function isPublicDownloadHost(value: string): boolean {
  const host = hostname(value), family = isIP(host);
  return host !== "localhost" && !host.endsWith(".localhost") &&
    (!family || !nonPublic.check(host, family === 4 ? "ipv4" : "ipv6"));
}

export function publicHttpsUrl(raw: string | URL): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || !isPublicDownloadHost(url.hostname))
    throw invalidArgument("Expected a public HTTPS URL without embedded credentials.");
  return url;
}

const marketMirrorErrors: Record<MarketMirrorUrlErrorReason, string> = {
  invalid_url: "Expected an HTTPS market mirror URL.",
  credentials: "Market mirror URL cannot contain credentials.",
  query_or_fragment: "Market mirror URL cannot contain a query or fragment.",
  private_host: "Market mirror URL must use a public host.",
};

function invalidMarketMirrorUrl(reason: MarketMirrorUrlErrorReason) {
  return invalidArgument(marketMirrorErrors[reason], { code: DETAIL_CODES.MARKET_MIRROR_URL_INVALID, reason });
}

export function validateMarketMirrorUrl(value: unknown): string | undefined {
  if (value === undefined || (typeof value === "string" && !value.trim())) return;
  if (typeof value !== "string") throw invalidMarketMirrorUrl("invalid_url");
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw invalidMarketMirrorUrl("invalid_url"); }
  if (url.protocol !== "https:") throw invalidMarketMirrorUrl("invalid_url");
  if (url.username || url.password) throw invalidMarketMirrorUrl("credentials");
  if (!isPublicDownloadHost(url.hostname)) throw invalidMarketMirrorUrl("private_host");
  if (/[?#]/.test(url.href)) throw invalidMarketMirrorUrl("query_or_fragment");
  return url.href;
}

function parseHost(value: unknown): string {
  const host = hostname(shortLine(value, "host", 253));
  if (isIP(host)) return host;
  if (/[:\/\\@?#\s]/.test(host)) throw invalidArgument("Expected a proxy hostname or IP address.");
  const ascii = domainToASCII(host);
  if (!ascii || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(ascii)) {
    throw invalidArgument("Expected a proxy hostname or IP address.");
  }
  return ascii;
}

function optionalBoolean(doc: Document, key: string): boolean | undefined {
  const value = doc[key];
  if (value !== undefined && typeof value !== "boolean") throw invalidArgument(key + " must be a boolean.");
  return value;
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

function parsePattern(raw: string, ruleName?: string): string {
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

function validateNode(raw: unknown): ProxyNode {
  const node = object(raw, "proxy node");
  if (Object.keys(node).some(key => ["username", "uuid"].includes(key.toLowerCase())))
    throw invalidArgument("Private proxy node credentials belong in the Vault.");
  const id = checkId(node.id);
  if (id === PROXY_NODE_DIRECT || id === PROXY_NODE_SYSTEM) throw invalidArgument("Reserved proxy node ID.");
  const protocol = node.protocol as ProxyNodeProtocol;
  if (!PROXY_NODE_PROTOCOLS.includes(protocol)) throw invalidArgument("Invalid proxy node protocol.");
  const host = parseHost(node.host);
  const xray = isEncryptedProxyProtocol(protocol) ? validateProxyNodeXrayOptions(protocol, node.xray === undefined ? {} : node.xray, host) : undefined;
  if (!xray && node.xray !== undefined) throw invalidArgument("Standard proxy nodes cannot have Xray options.");
  const port = node.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
    throw invalidArgument("Invalid proxy node port.");
  const hasAuth = optionalBoolean(node, "hasAuth"), enabled = optionalBoolean(node, "enabled");
  return {
    ...node,
    id, name: shortLine(node.name, "proxy node name", 120), protocol, host, port,
    ...(hasAuth !== undefined ? { hasAuth } : {}), ...(enabled !== undefined ? { enabled } : {}),
    ...(xray ? { xray } : {}),
  };
}

export function validateNetworkRoutingConfig(value: unknown): NetworkRoutingConfig {
  const { nodeAuth: _nodeAuth, nodeUserTags: _nodeUserTags, listenPort: _listenPort, ...doc } = object(value, "network-routing.json");
  rejectSecretFields(doc, "network-routing.json");
  if (doc.specVersion !== "1" || !Array.isArray(doc.nodes) || !Array.isArray(doc.rules))
    throw invalidArgument("Invalid network-routing.json configuration.");
  const nodes = doc.nodes.map(validateNode);
  const nodeIds = new Set(nodes.map((node) => node.id));
  if (nodeIds.size !== nodes.length) throw invalidArgument("Duplicate proxy node ID.");
  nodeIds.add(PROXY_NODE_DIRECT).add(PROXY_NODE_SYSTEM);
  const nodeId = (value: unknown) => {
    const id = checkId(value);
    if (!nodeIds.has(id)) throw invalidArgument("Unknown proxy node: " + id);
    return id;
  };
  const ids = new Set<string>();
  const rules = doc.rules.map((raw): VendorRouteRule => {
    const rule = object(raw, "egress rule");
    const { kind } = rule;
    if (kind !== "provider" && kind !== "channel" && kind !== "custom") throw invalidArgument("Invalid egress rule kind.");
    const id = checkId(rule.id);
    if (ids.has(id)) throw invalidArgument("Duplicate egress rule ID.");
    ids.add(id);
    const ruleName = typeof rule.label === "string" ? rule.label.trim() || id : id;
    const domains = [...new Set(strings(rule.domains, "rule domains").map(pattern => parsePattern(pattern, ruleName)))];
    if (!domains.length) throw invalidArgument("An egress rule needs at least one domain or IP range.");
    const enabled = optionalBoolean(rule, "enabled");
    return {
      ...rule,
      id, kind, domains, nodeId: nodeId(rule.nodeId), label: shortLine(rule.label, "egress rule label", 120),
      ...(enabled !== undefined ? { enabled } : {}),
    };
  });
  const harnessLockdown = optionalBoolean(doc, "harnessLockdown");
  const { marketMirrorUrl: rawMirrorUrl, ...fields } = doc;
  const marketMirrorUrl = validateMarketMirrorUrl(rawMirrorUrl);
  return {
    ...fields,
    specVersion: "1", nodes, rules, defaultNodeId: nodeId(doc.defaultNodeId ?? PROXY_NODE_SYSTEM),
    ...(harnessLockdown !== undefined ? { harnessLockdown } : {}),
    ...(marketMirrorUrl !== undefined ? { marketMirrorUrl } : {}),
  };
}

const credentialControl = /[\x00-\x1f\x7f]/;

export function validateStandardProxyAuth(username: unknown, password: unknown): { username: string; password: string } {
  if (typeof username !== "string" || typeof password !== "string" || (!username && !password) ||
      credentialControl.test(username + password) || Buffer.byteLength(username) > 255 || Buffer.byteLength(password) > 255)
    throw invalidArgument("Expected proxy credentials.");
  return { username, password };
}

export function validateProxyNodeSecret(node: ProxyNode, { username, password, uuid }: Document): ProxyNodeSecret {
  if (node.protocol === "vless" || node.protocol === "vmess") {
    if (username !== undefined || password !== undefined || typeof uuid !== "string" || !/^[!-~]{1,128}$/.test(uuid))
      throw invalidArgument("Expected only the proxy UUID.");
    return { uuid };
  }
  if (node.protocol === "trojan" || node.protocol === "ss") {
    if (username !== undefined || uuid !== undefined || typeof password !== "string" ||
        !password || credentialControl.test(password) || Buffer.byteLength(password) > 512)
      throw invalidArgument("Expected only the proxy password.");
    return { password };
  }
  if (uuid !== undefined) throw invalidArgument("Standard proxy nodes do not use a UUID.");
  return validateStandardProxyAuth(username ?? "", password ?? "");
}

export function validateNetworkRoutingSave({ config, nodeAuth, nodeUserTags, listenPort, ...flat }: Document) {
  const document = object(config ?? flat, "network-routing.json");
  if (Object.hasOwn(document, "nodeAuth") || Object.hasOwn(document, "nodeUserTags"))
    throw invalidArgument("Supply nodeAuth and nodeUserTags alongside config.");
  if (listenPort !== undefined || Object.hasOwn(document, "listenPort"))
    throw invalidArgument("Supply listenPort alongside config through the Gateway.");
  const routing = validateNetworkRoutingConfig(document);
  const nodes = new Map(routing.nodes.map(node => [node.id, node]));
  const credentials = new Map<string, ProxyNodeSecret | null>();
  if (nodeAuth !== undefined) for (const [id, secret] of Object.entries(object(nodeAuth, "nodeAuth"))) {
    const node = nodes.get(id);
    if (!node) throw invalidArgument("Unknown proxy node in nodeAuth: " + id);
    if (secret === null) credentials.set(id, null);
    else {
      const fields = object(secret, "nodeAuth credential");
      if (Object.entries(fields).some(([key, value]) =>
        !["username", "password", "uuid"].includes(key) || (value !== undefined && typeof value !== "string")))
        throw invalidArgument("Invalid nodeAuth credential fields.");
      credentials.set(id, validateProxyNodeSecret(node, fields));
    }
  }
  const tags = new Map<string, string[]>();
  if (nodeUserTags !== undefined) for (const [id, values] of Object.entries(object(nodeUserTags, "nodeUserTags"))) {
    if (!nodes.has(id) && id !== PROXY_NODE_DIRECT && id !== PROXY_NODE_SYSTEM)
      throw invalidArgument("Unknown proxy node in nodeUserTags: " + id);
    if (!Array.isArray(values)) throw invalidArgument("Expected a proxy node user tag array.");
    tags.set(id, normalizeUserTags(values));
  }
  return { config: routing, nodeAuth: credentials, nodeUserTags: nodeUserTags === undefined ? undefined : tags };
}

async function readNetworkRoutingDocument(file: string): Promise<unknown> {
  let text: string;
  try { text = await readFile(file, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  return JSON.parse(text);
}

export async function readNetworkRoutingConfig(home?: string): Promise<NetworkRoutingConfig | undefined> {
  const raw = await readNetworkRoutingDocument(networkRoutingPath(home));
  return raw === undefined ? undefined : validateNetworkRoutingConfig(raw);
}

function extensions(value: object | undefined, known: readonly string[]) {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !known.includes(key)));
}

export async function writeNetworkRoutingConfig(home: string, value: unknown): Promise<NetworkRoutingConfig> {
  const config = validateNetworkRoutingConfig(value);
  const file = networkRoutingPath(home);
  const previous = await readNetworkRoutingDocument(file).then(raw => {
    assertWritableSpecVersion(raw, file);
    return raw === undefined ? undefined : validateNetworkRoutingConfig(raw);
  }).catch(error => {
    if (error instanceof SyntaxError || (isVortexError(error) && error.code === "INVALID_ARGUMENT")) return undefined;
    throw error;
  });
  const nodes = new Map(previous?.nodes.map(node => [node.id, node]));
  const rules = new Map(previous?.rules.map(rule => [rule.id, rule]));
  const document: NetworkRoutingConfig = {
    ...extensions(previous, ["specVersion", "nodes", "rules", "defaultNodeId", "harnessLockdown", "marketMirrorUrl"]),
    ...config,
    nodes: config.nodes.map(node => ({
      ...extensions(nodes.get(node.id), ["id", "name", "protocol", "host", "port", "hasAuth", "enabled", "xray"]), ...node,
    })),
    rules: config.rules.map(rule => ({
      ...extensions(rules.get(rule.id), ["id", "kind", "label", "domains", "nodeId", "enabled"]), ...rule,
    })),
  };
  const directory = dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(document, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return document;
}

export function resolveEgressNode(host: string, config: NetworkRoutingConfig): string {
  const name = hostname(host);
  if (name === "localhost" || name === "::1" || name === "::ffff:127.0.0.1" ||
      (isIP(name) === 4 && name.startsWith("127."))) return PROXY_NODE_DIRECT;
  for (const rule of config.rules) {
    if (rule.enabled === false) continue;
    if (rule.domains.some((pattern) => {
      if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
      if (!pattern.includes("/")) return name === pattern;
      const [address, bits] = pattern.split("/");
      return matchCidr(name, address, Number(bits));
    })) return rule.nodeId;
  }
  return config.defaultNodeId || PROXY_NODE_SYSTEM;
}
