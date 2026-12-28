import { invalidArgument, isForbiddenGatewayHeader, isForbiddenGatewayTransportHeader } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import { checkId, common, configDigest, object, rejectSecretFields, string, versioned, type Document, type Entry } from "./primitives.js";

export type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
export { isForbiddenGatewayHeader, isForbiddenGatewayTransportHeader } from "@hikoo-core/ai-law-contracts";
export type GatewayAuthMode = "api-key" | "none" | "subscription";
export type GatewayEntryKind = "provider" | "group" | "external";
export type GatewayProxyMode = "default" | "direct" | "node" | "custom";
export interface GatewayProxyPolicy {
  mode: GatewayProxyMode;
  nodeId?: string;
  url?: string;
}
export type GatewayGroupStrategy = "priority" | "round-robin" | "smart-reset";
export interface GatewayGroupRoute {
  gatewayId: string;
  model?: string;
  enabled?: boolean;
}
export interface GatewayVirtualModel {
  id: string;
  displayName?: string;
  exposed?: boolean;
  strategy?: GatewayGroupStrategy;
  routes: GatewayGroupRoute[];
}
export function isAvailableVirtualModel(model: GatewayVirtualModel): boolean {
  return model.exposed !== false && model.routes.some(route => route.enabled !== false);
}
export interface GatewayFailoverPolicy {
  cooldownMs?: number;
  maxAttempts?: number;
  retryableStatuses?: number[];
}
export const GATEWAY_DEFAULT_RETRYABLE_STATUSES = [402, 408, 429, 500, 502, 503, 504, 529] as const;
export interface GatewayModelMapping { id: string; requestModel?: string; contextLength?: number; maxOutputTokens?: number }
export interface ProviderProtocolEndpoint {
  upstreamUrl: string;
  enabled?: boolean;
  defaultModel?: string;
  models?: GatewayModelMapping[];
  headers?: Record<string, string>;
}

interface GatewayBase extends Entry<"gateway"> {
  defaultModel?: string;
  timeoutMs?: number;
}
export interface ProviderGateway extends GatewayBase {
  entryKind?: "provider";
  protocol: GatewayProtocol;
  upstreamUrl: string;
  authMode?: GatewayAuthMode;
  subscriptionTarget?: string;
  authHeader?: string;
  authPrefix?: string;
  headers?: Record<string, string>;
  models?: GatewayModelMapping[];
  endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
  adapter?: string;
  proxy?: GatewayProxyPolicy;
}
export interface ModelGroupGateway extends GatewayBase {
  entryKind: "group";
  protocol?: GatewayProtocol;
  routes: GatewayGroupRoute[];
  virtualModels?: GatewayVirtualModel[];
  strategy?: GatewayGroupStrategy;
  failover?: GatewayFailoverPolicy;
}
export interface ExternalGateway extends GatewayBase {
  entryKind: "external";
  protocol: GatewayProtocol;
  endpoint: string;
  models?: GatewayModelMapping[];
  apiKey?: { $secret: string };
}
export type Gateway = ProviderGateway | ModelGroupGateway | ExternalGateway;
export function isGatewayGroup(gw: Pick<Gateway, "entryKind">): gw is ModelGroupGateway {
  return gw.entryKind === "group";
}
export function isExternalGateway(gw: Pick<Gateway, "entryKind">): gw is ExternalGateway {
  return gw.entryKind === "external";
}
export function isProviderGateway(gw: Pick<Gateway, "entryKind">): gw is ProviderGateway {
  return gw.entryKind === undefined || gw.entryKind === "provider";
}

export const GATEWAY_PROTOCOL_ORDER = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
const GATEWAY_PROTOCOLS: ReadonlySet<string> = new Set(GATEWAY_PROTOCOL_ORDER);
const GATEWAY_PROXY_MODES: ReadonlySet<string> = new Set(["default", "direct", "node", "custom"]);
const GATEWAY_PROXY_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const GATEWAY_ADAPTER_ID = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const GATEWAY_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_GATEWAY_PROXY_FIELDS: ReadonlySet<string> = new Set([
  "username", "user", "password", "pass", "auth", "token", "secret", "credentials",
]);
const PROVIDER_ONLY_GATEWAY_FIELDS = [
  "upstreamUrl", "authMode", "subscriptionTarget", "authHeader", "authPrefix", "headers", "models", "endpoints", "adapter", "proxy",
] as const;
const GROUP_ONLY_GATEWAY_FIELDS = ["routes", "virtualModels", "strategy", "failover"] as const;

function singleLine(value: unknown, field: string): string {
  const text = string(value, field).trim();
  if (/[\x00\r\n]/.test(text)) throw invalidArgument(field + " must be a single line");
  return text;
}

export function normalizeGatewayProxyUrl(raw: unknown): string {
  const text = string(raw, "proxy.url").trim();
  let url: URL;
  try { url = new URL(text); } catch { throw invalidArgument("proxy.url must be a valid HTTP(S) or SOCKS5 URL"); }
  if (!GATEWAY_PROXY_SCHEMES.has(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw invalidArgument("Expected an HTTP(S)/SOCKS5 proxy URL without credentials, query, or fragment");
  }
  if (url.pathname && url.pathname !== "/") {
    throw invalidArgument("Proxy URL must not contain a path");
  }
  if ((url.protocol === "socks5:" || url.protocol === "socks5h:") && !url.port) {
    throw invalidArgument("SOCKS5 proxy URL requires an explicit port");
  }
  if (url.port) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalidArgument("Invalid proxy port");
  }
  return `${url.protocol}//${url.host}`;
}

function validateGatewayProxy(raw: unknown): GatewayProxyPolicy {
  const doc = object(raw, "proxy");
  for (const key of Object.keys(doc)) {
    if (FORBIDDEN_GATEWAY_PROXY_FIELDS.has(key.toLowerCase())) {
      throw invalidArgument("Private credential field is not allowed in open gateway proxy: " + key);
    }
  }
  if (typeof doc.mode !== "string" || !GATEWAY_PROXY_MODES.has(doc.mode)) {
    throw invalidArgument("Invalid gateway proxy mode: " + String(doc.mode));
  }
  const mode = doc.mode as GatewayProxyMode;
  if (mode !== "node" && doc.nodeId !== undefined) throw invalidArgument("proxy.nodeId is only allowed when proxy.mode is node");
  if (mode === "custom") {
    return { mode, url: normalizeGatewayProxyUrl(doc.url) };
  }
  if (doc.url !== undefined) {
    throw invalidArgument("proxy.url is only allowed when proxy.mode is custom");
  }
  return mode === "node" ? { mode, nodeId: checkId(doc.nodeId) } : { mode };
}

export function effectiveGatewayAuth(gw: Pick<ProviderGateway, "protocol" | "authMode" | "authHeader" | "authPrefix">): {
  authMode: GatewayAuthMode;
  authHeader?: string;
  authPrefix?: string;
} {
  const authMode: GatewayAuthMode = gw.authMode ?? "api-key";
  if (authMode === "none" || authMode === "subscription") return { authMode };
  const configuredHeader = gw.authHeader?.trim();
  const useDefaultAnthropicHeader = !configuredHeader && gw.protocol === "anthropic-messages";
  const authHeader = configuredHeader || (useDefaultAnthropicHeader ? "x-api-key" : "Authorization");
  const authPrefix = useDefaultAnthropicHeader && gw.authPrefix?.trim().toLowerCase() === "bearer"
    ? ""
    : gw.authPrefix ?? (authHeader.toLowerCase() === "authorization" ? "Bearer " : "");
  return { authMode, authHeader, authPrefix };
}

type ProviderEndpoints = Pick<ProviderGateway, "protocol" | "upstreamUrl" | "defaultModel" | "models" | "headers" | "endpoints">;
export type ResolvedProviderProtocolEndpoint = ProviderProtocolEndpoint & { protocol: GatewayProtocol };
export interface ProviderProtocolModel extends GatewayModelMapping {
  protocol: GatewayProtocol;
  protocols: GatewayProtocol[];
  isDefault: boolean;
}

function providerProtocolOrder(gw: Pick<ProviderGateway, "protocol" | "endpoints">, includeDisabled = false): GatewayProtocol[] {
  return [gw.protocol, ...GATEWAY_PROTOCOL_ORDER.filter(protocol => protocol !== gw.protocol &&
    gw.endpoints?.[protocol] !== undefined && (includeDisabled || gw.endpoints[protocol].enabled !== false))];
}

function canonicalHeaders(headers: Record<string, string> | undefined) {
  return Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
}

export function resolveProviderProtocolEndpoints(gw: ProviderEndpoints, { includeDisabled = false } = {}): ResolvedProviderProtocolEndpoint[] {
  return providerProtocolOrder(gw, includeDisabled).map(protocol => {
    const endpoint = gw.endpoints?.[protocol];
    const primary = protocol === gw.protocol;
    return {
      ...endpoint,
      protocol,
      upstreamUrl: endpoint?.upstreamUrl ?? gw.upstreamUrl,
      models: endpoint?.models ?? (primary ? gw.models : undefined),
      defaultModel: endpoint?.defaultModel ?? (primary ? gw.defaultModel : undefined),
      headers: endpoint?.headers ? { ...canonicalHeaders(gw.headers), ...canonicalHeaders(endpoint.headers) } : gw.headers,
    };
  });
}

export function getProviderNativeProtocols(gw: Pick<ProviderGateway, "protocol" | "endpoints">): GatewayProtocol[] {
  return providerProtocolOrder(gw);
}

export function getGatewayIngressProtocols(gw: { entryKind?: GatewayEntryKind; protocol?: GatewayProtocol }): GatewayProtocol[] {
  return isExternalGateway(gw) ? (gw.protocol ? [gw.protocol] : []) : [...GATEWAY_PROTOCOL_ORDER];
}

export interface GatewayCatalogModel {
  id: string;
  displayName?: string;
  providerId?: string;
  providerName?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  protocols: GatewayProtocol[];
}

function mergeProtocols(target: GatewayProtocol[], incoming: readonly GatewayProtocol[]): void {
  for (const protocol of incoming) {
    if (!target.includes(protocol)) target.push(protocol);
  }
}

function minPositiveInt(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function collectGroupModels(
  group: Pick<ModelGroupGateway, "defaultModel" | "routes" | "virtualModels">,
  allGateways: readonly Gateway[],
): GatewayCatalogModel[] {
  const byId = new Map(allGateways.map((gw) => [gw.id, gw]));
  const providerCache = new Map<string, ProviderProtocolModel[]>();
  const modelsFor = (provider: ProviderGateway) => {
    let list = providerCache.get(provider.id);
    if (!list) {
      list = collectProviderModels(provider);
      providerCache.set(provider.id, list);
    }
    return list;
  };
  const findProviderModel = (provider: ProviderGateway, id: string) => {
    const list = modelsFor(provider);
    return list.find((m) => m.id === id) ?? list.find((m) => m.requestModel === id);
  };

  if (group.virtualModels?.length) {
    const out: GatewayCatalogModel[] = [];
    for (const vm of group.virtualModels) {
      if (!isAvailableVirtualModel(vm)) continue;
      const protocols: GatewayProtocol[] = [];
      let firstProvider: ProviderGateway | undefined;
      let contextLength: number | undefined;
      let primaryMaxOutput: number | undefined;
      let minMaxOutput: number | undefined;
      let enabledIdx = 0;
      for (const route of vm.routes) {
        if (route.enabled === false) continue;
        const idx = enabledIdx++;
        const target = byId.get(route.gatewayId);
        if (!target || !isProviderGateway(target)) continue;
        firstProvider ??= target;
        const match = route.model !== undefined
          ? findProviderModel(target, route.model)
          : findProviderModel(target, vm.id)
            ?? (target.defaultModel ? findProviderModel(target, target.defaultModel) : undefined)
            ?? modelsFor(target)[0];
        mergeProtocols(protocols, match ? match.protocols : getProviderNativeProtocols(target));
        contextLength = minPositiveInt(contextLength, match?.contextLength);
        if (match?.maxOutputTokens !== undefined) {
          if (idx === 0) primaryMaxOutput = match.maxOutputTokens;
          minMaxOutput = minPositiveInt(minMaxOutput, match.maxOutputTokens);
        }
      }
      const maxOutputTokens = primaryMaxOutput ?? minMaxOutput;
      out.push({
        id: vm.id,
        ...(vm.displayName !== undefined ? { displayName: vm.displayName } : {}),
        ...(firstProvider ? { providerId: firstProvider.id, providerName: firstProvider.name } : {}),
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        protocols,
      });
    }
    return out;
  }

  const models = new Map<string, GatewayCatalogModel>();
  const groupProtocols: GatewayProtocol[] = [];
  const upsert = (
    provider: ProviderGateway,
    entry: { id: string; contextLength?: number; maxOutputTokens?: number; protocols: readonly GatewayProtocol[] },
  ) => {
    const existing = models.get(entry.id);
    if (existing) {
      mergeProtocols(existing.protocols, entry.protocols);
      existing.contextLength = minPositiveInt(existing.contextLength, entry.contextLength);
      existing.maxOutputTokens = minPositiveInt(existing.maxOutputTokens, entry.maxOutputTokens);
    } else {
      models.set(entry.id, {
        id: entry.id,
        providerId: provider.id,
        providerName: provider.name,
        ...(entry.contextLength !== undefined ? { contextLength: entry.contextLength } : {}),
        ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
        protocols: [...entry.protocols],
      });
    }
  };
  let defaultProvider: ProviderGateway | undefined;
  for (const route of group.routes) {
    if (route.enabled === false) continue;
    const target = byId.get(route.gatewayId);
    if (!target || !isProviderGateway(target)) continue;
    const native = getProviderNativeProtocols(target);
    mergeProtocols(groupProtocols, native);
    if (route.model) {
      defaultProvider ??= target;
      const match = findProviderModel(target, route.model);
      upsert(target, {
        id: route.model,
        contextLength: match?.contextLength,
        maxOutputTokens: match?.maxOutputTokens,
        protocols: match ? match.protocols : native,
      });
    } else {
      const targetModels = modelsFor(target);
      if (targetModels.length === 0) defaultProvider ??= target;
      for (const m of targetModels) {
        upsert(target, { id: m.id, contextLength: m.contextLength, maxOutputTokens: m.maxOutputTokens, protocols: m.protocols });
      }
    }
  }
  if (group.defaultModel && defaultProvider && !models.has(group.defaultModel)) {
    models.set(group.defaultModel, {
      id: group.defaultModel,
      providerId: defaultProvider.id,
      providerName: defaultProvider.name,
      protocols: [...groupProtocols],
    });
  }
  return [...models.values()];
}

export function collectProviderModels(gw: ProviderEndpoints, { protocol }: { protocol?: GatewayProtocol } = {}): ProviderProtocolModel[] {
  const models = new Map<string, ProviderProtocolModel>();
  for (const endpoint of resolveProviderProtocolEndpoints(gw)) {
    if (protocol && protocol !== endpoint.protocol) continue;
    const entries = endpoint.models ?? [];
    const fallback: GatewayModelMapping[] = endpoint.defaultModel && !entries.some(model => model.id === endpoint.defaultModel)
      ? [{ id: endpoint.defaultModel }] : [];
    for (const model of [...entries, ...fallback]) {
      const isDefault = model.id === endpoint.defaultModel;
      const existing = models.get(model.id);
      if (existing) {
        existing.protocols.push(endpoint.protocol);
        existing.isDefault ||= isDefault;
        existing.contextLength = minPositiveInt(existing.contextLength, model.contextLength);
        existing.maxOutputTokens = minPositiveInt(existing.maxOutputTokens, model.maxOutputTokens);
      } else {
        models.set(model.id, { ...model, protocol: endpoint.protocol, protocols: [endpoint.protocol], isDefault });
      }
    }
  }
  return [...models.values()];
}

export function resolveProviderModelEndpoint(gw: ProviderEndpoints, modelId?: string, preferredProtocol?: GatewayProtocol) {
  const endpoints = resolveProviderProtocolEndpoints(gw);
  const preferred = endpoints.find(endpoint => endpoint.protocol === preferredProtocol);
  const declaresModel = (endpoint: ResolvedProviderProtocolEndpoint) =>
    modelId !== undefined && (endpoint.defaultModel === modelId ||
      endpoint.models?.some(model => model.id === modelId || model.requestModel === modelId));
  const native = endpoints.find(declaresModel);
  const endpoint = preferred && (!native || declaresModel(preferred)) ? preferred : native ?? endpoints[0];
  return { endpoint, bridged: preferredProtocol !== undefined && endpoint.protocol !== preferredProtocol };
}

export function projectProviderEndpoint(gw: ProviderGateway, protocol = gw.protocol): ProviderGateway {
  const endpoint = resolveProviderProtocolEndpoints(gw).find(value => value.protocol === protocol);
  if (!endpoint) throw invalidArgument("Gateway protocol endpoint is not enabled.", { protocol });
  const { endpoints: _endpoints, ...provider } = gw;
  return { ...provider, protocol, upstreamUrl: endpoint.upstreamUrl,
    defaultModel: endpoint.defaultModel, models: endpoint.models, headers: endpoint.headers };
}

type ProviderDigestInput = Pick<
  ProviderGateway,
  "upstreamUrl" | "protocol" | "authMode" | "subscriptionTarget" | "authHeader" | "authPrefix" | "headers" | "proxy" | "endpoints"
> & { entryKind?: "provider" };
type GroupDigestInput = Pick<ModelGroupGateway, "entryKind" | "routes" | "virtualModels">;
type ExternalDigestInput = Pick<ExternalGateway, "entryKind" | "protocol" | "endpoint" | "apiKey">;

function digestRoutes(routes: readonly GatewayGroupRoute[]) {
  return routes.map((route) => ({
    gatewayId: checkId(route.gatewayId),
    ...(route.model !== undefined ? { model: route.model } : {}),
    enabled: route.enabled !== false,
  }));
}

export function gatewayDestinationDigest(gw: ProviderDigestInput | GroupDigestInput | ExternalDigestInput): string {
  if (gw.entryKind === "external") {
    return configDigest({ entryKind: gw.entryKind, protocol: gw.protocol, endpoint: normalizeExternalEndpoint(gw.endpoint),
      ...(gw.apiKey && { apiKey: gw.apiKey.$secret }) });
  }
  if (gw.entryKind === "group") {
    return configDigest({
      entryKind: "group",
      routes: digestRoutes(gw.routes),
      ...(gw.virtualModels?.length ? { virtualModels: gw.virtualModels.map(
        ({ id, routes }) => ({ id, routes: digestRoutes(routes) }),
      ) } : {}),
    });
  }
  const normalizedUrl = normalizeGatewayUpstreamUrl(gw.upstreamUrl);
  const auth = effectiveGatewayAuth(gw);
  const subscriptionTarget =
    auth.authMode === "subscription" && gw.subscriptionTarget !== undefined
      ? checkId(gw.subscriptionTarget)
      : undefined;
  const headers = canonicalHeaders(gw.headers);
  const hasExtraEndpoints = Object.keys(gw.endpoints ?? {}).some(protocol => protocol !== gw.protocol) ||
    Object.keys(gw.endpoints?.[gw.protocol]?.headers ?? {}).length > 0;
  const endpoints = hasExtraEndpoints ? Object.fromEntries(resolveProviderProtocolEndpoints(gw, { includeDisabled: true }).map(endpoint => {
    const auth = effectiveGatewayAuth({ ...gw, protocol: endpoint.protocol });
    return [endpoint.protocol, {
      upstreamUrl: normalizeGatewayUpstreamUrl(endpoint.upstreamUrl), enabled: endpoint.enabled !== false,
      headers: canonicalHeaders(endpoint.headers), authHeader: auth.authHeader?.toLowerCase(), authPrefix: auth.authPrefix,
    }];
  })) : undefined;
  const proxy = gw.proxy === undefined
    ? undefined
    : gw.proxy.mode === "custom"
      ? { mode: "custom" as const, url: normalizeGatewayProxyUrl(gw.proxy.url) }
      : gw.proxy.mode === "node"
        ? { mode: "node" as const, nodeId: checkId(gw.proxy.nodeId) }
        : { mode: gw.proxy.mode };
  return configDigest({
    upstreamUrl: normalizedUrl,
    protocol: gw.protocol,
    authMode: auth.authMode,
    ...(subscriptionTarget !== undefined ? { subscriptionTarget } : {}),
    ...(auth.authHeader !== undefined ? { authHeader: auth.authHeader.toLowerCase() } : {}),
    ...(auth.authPrefix !== undefined ? { authPrefix: auth.authPrefix } : {}),
    headers,
    ...(endpoints !== undefined ? { endpoints } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
  });
}

function normalizeGatewayUpstreamUrl(raw: unknown): string {
  const text = string(raw, "upstreamUrl").trim();
  let url: URL;
  try { url = new URL(text); } catch { throw invalidArgument("upstreamUrl must be a valid HTTP(S) URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw invalidArgument("Expected an HTTP(S) upstreamUrl without credentials, query, or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

function normalizeExternalEndpoint(raw: unknown): string {
  const text = string(raw, "endpoint").trim();
  const authority = /^https?:\/\/([^/?#\\]+)/i.exec(text)?.[1];
  if (!authority || authority.includes("@") || /[?#\\\x00-\x20]/.test(text) || !URL.canParse(text)) {
    throw invalidArgument("Expected an HTTP(S) endpoint without credentials, query, or fragment");
  }
  return new URL(text).href.replace(/\/+$/, "");
}

function validateTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 5000 || raw > 600_000) {
    throw invalidArgument("timeoutMs must be an integer between 5000 and 600000");
  }
  return raw;
}

function parseGroupStrategy(value: unknown): GatewayGroupStrategy | undefined {
  if (value !== undefined && value !== "priority" && value !== "round-robin" && value !== "smart-reset")
    throw invalidArgument("Invalid gateway group strategy");
  return value;
}

function parseGroupRoutes(id: string, value: unknown, allowEmpty = false): GatewayGroupRoute[] {
  if (allowEmpty && value === undefined) return [];
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw invalidArgument("routes must be a non-empty array");
  }
  const seen = new Set<string>();
  return value.map((item) => {
    const row = object(item, "group route");
    const targetId = checkId(row.gatewayId);
    if (targetId === id) throw invalidArgument("A gateway group cannot reference itself");
    const model = row.model === undefined ? undefined : singleLine(row.model, "routes[].model");
    if (row.enabled !== undefined && typeof row.enabled !== "boolean") {
      throw invalidArgument("routes[].enabled must be a boolean");
    }
    const dedupeKey = `${targetId}\0${model ?? ""}`;
    if (seen.has(dedupeKey)) throw invalidArgument("Duplicate route in gateway group: " + targetId);
    seen.add(dedupeKey);
    return {
      gatewayId: targetId,
      ...(model !== undefined ? { model } : {}),
      ...(row.enabled !== undefined ? { enabled: row.enabled } : {}),
    };
  });
}

function validateGatewayGroup(id: string, fields: ReturnType<typeof common>, doc: Document, protocol?: GatewayProtocol): ModelGroupGateway {
  for (const field of PROVIDER_ONLY_GATEWAY_FIELDS) {
    if (doc[field] !== undefined) throw invalidArgument("Field " + field + " is not allowed on a gateway model group");
  }
  const strategy = parseGroupStrategy(doc.strategy);
  const defaultModel = doc.defaultModel === undefined ? undefined : singleLine(doc.defaultModel, "defaultModel");
  let virtualModels: GatewayVirtualModel[] | undefined;
  if (doc.virtualModels !== undefined) {
    if (!Array.isArray(doc.virtualModels)) throw invalidArgument("virtualModels must be an array");
    const ids = new Set<string>();
    virtualModels = doc.virtualModels.map((value) => {
      const row = object(value, "virtual model");
      const modelId = singleLine(row.id, "virtualModels[].id");
      if (ids.has(modelId)) throw invalidArgument("Duplicate virtual model ID: " + modelId,
        { code: "GATEWAY_DUPLICATE_VIRTUAL_MODEL", modelId });
      ids.add(modelId);
      if (row.exposed !== undefined && typeof row.exposed !== "boolean")
        throw invalidArgument("virtualModels[].exposed must be a boolean");
      const displayName = row.displayName === undefined ? undefined : singleLine(row.displayName, "virtualModels[].displayName");
      const ownStrategy = parseGroupStrategy(row.strategy);
      return {
        id: modelId, routes: parseGroupRoutes(id, row.routes),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(row.exposed !== undefined ? { exposed: row.exposed } : {}),
        ...(ownStrategy !== undefined ? { strategy: ownStrategy } : {}),
      };
    });
  }
  const routes = parseGroupRoutes(id, doc.routes, Boolean(virtualModels?.length));
  let failover: GatewayFailoverPolicy | undefined;
  if (doc.failover !== undefined) {
    const raw = object(doc.failover, "failover");
    const policy: GatewayFailoverPolicy = {};
    if (raw.cooldownMs !== undefined) {
      if (typeof raw.cooldownMs !== "number" || !Number.isSafeInteger(raw.cooldownMs) || raw.cooldownMs < 5000 || raw.cooldownMs > 600_000) {
        throw invalidArgument("failover.cooldownMs must be an integer between 5000 and 600000");
      }
      policy.cooldownMs = raw.cooldownMs;
    }
    if (raw.maxAttempts !== undefined) {
      if (typeof raw.maxAttempts !== "number" || !Number.isSafeInteger(raw.maxAttempts) || raw.maxAttempts < 1 || raw.maxAttempts > 10) {
        throw invalidArgument("failover.maxAttempts must be an integer between 1 and 10");
      }
      policy.maxAttempts = raw.maxAttempts;
    }
    if (raw.retryableStatuses !== undefined) {
      if (!Array.isArray(raw.retryableStatuses) || raw.retryableStatuses.length === 0) {
        throw invalidArgument("failover.retryableStatuses must be a non-empty array");
      }
      const statuses: number[] = [];
      const unique = new Set<number>();
      for (const code of raw.retryableStatuses) {
        if (typeof code !== "number" || !Number.isSafeInteger(code) || code < 400 || code > 599) {
          throw invalidArgument("failover.retryableStatuses entries must be HTTP status codes 400..599");
        }
        if (!unique.has(code)) {
          unique.add(code);
          statuses.push(code);
        }
      }
      policy.retryableStatuses = statuses;
    }
    if (Object.keys(policy).length > 0) failover = policy;
  }
  const timeoutMs = validateTimeoutMs(doc.timeoutMs);
  return {
    ...fields,
    kind: "gateway",
    entryKind: "group",
    ...(protocol !== undefined ? { protocol } : {}),
    routes,
    ...(virtualModels !== undefined ? { virtualModels } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(failover !== undefined ? { failover } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function parseGatewayModels(raw: unknown): GatewayModelMapping[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw invalidArgument("models must be an array");
  const seen = new Set<string>();
  return raw.map((item) => {
    const row = object(item, "model mapping");
    const modelId = singleLine(row.id, "models[].id");
    if (seen.has(modelId)) throw invalidArgument("Duplicate gateway model id: " + modelId);
    seen.add(modelId);
    const requestModel = row.requestModel === undefined ? undefined : singleLine(row.requestModel, "models[].requestModel");
    const { contextLength, maxOutputTokens } = row;
    if (contextLength !== undefined &&
        (typeof contextLength !== "number" || !Number.isSafeInteger(contextLength) || contextLength <= 0)) {
      throw invalidArgument("models[].contextLength must be a positive integer");
    }
    if (maxOutputTokens !== undefined &&
        (typeof maxOutputTokens !== "number" || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0)) {
      throw invalidArgument("models[].maxOutputTokens must be a positive integer");
    }
    return {
      id: modelId,
      ...(requestModel !== undefined && { requestModel }),
      ...(contextLength !== undefined && { contextLength }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    };
  });
}

function validateProviderEndpoint(doc: Document, gateway: Parameters<typeof effectiveGatewayAuth>[0]): ProviderProtocolEndpoint {
  let upstreamUrl: string;
  try { upstreamUrl = normalizeGatewayUpstreamUrl(doc.upstreamUrl); }
  catch (error) {
    throw invalidArgument(error instanceof Error ? error.message : "Invalid upstreamUrl",
      { field: "upstreamUrl", protocol: gateway.protocol });
  }
  const authHeader = effectiveGatewayAuth(gateway).authHeader;
  let headers: Record<string, string> | undefined;
  if (doc.headers !== undefined) {
    const rawHeaders = object(doc.headers, "headers");
    const seen = new Set<string>();
    headers = Object.fromEntries(Object.entries(rawHeaders).map(([rawKey, rawVal]) => {
      const key = rawKey.trim();
      if (!key || !GATEWAY_HEADER_NAME.test(key)) throw invalidArgument("Invalid gateway header name: " + rawKey);
      const lower = key.toLowerCase();
      if (isForbiddenGatewayHeader(key, authHeader)) {
        throw invalidArgument("Forbidden gateway custom header: " + rawKey, { code: "GATEWAY_FORBIDDEN_HEADER", header: key });
      }
      if (seen.has(lower)) throw invalidArgument("Duplicate gateway header: " + rawKey);
      seen.add(lower);
      if (typeof rawVal !== "string" || /[\x00\r\n]/.test(rawVal)) throw invalidArgument("Invalid gateway header value for " + rawKey);
      return [key, rawVal];
    }));
  }
  const defaultModel = doc.defaultModel === undefined ? undefined : singleLine(doc.defaultModel, "defaultModel");
  const models = parseGatewayModels(doc.models);
  return { upstreamUrl, ...(headers !== undefined ? { headers } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}), ...(models !== undefined ? { models } : {}) };
}

function validateExternalGateway(fields: ReturnType<typeof common>, doc: Document, protocol: GatewayProtocol): ExternalGateway {
  const { apiKey: rawKey, ...openFields } = doc;
  rejectSecretFields(openFields, "open gateway document");
  for (const field of [...PROVIDER_ONLY_GATEWAY_FIELDS, ...GROUP_ONLY_GATEWAY_FIELDS]) {
    if (field !== "models" && doc[field] !== undefined) {
      throw invalidArgument(`Field "${field}" is not allowed on an external gateway`);
    }
  }
  let apiKey: ExternalGateway["apiKey"];
  if (rawKey !== undefined) {
    const reference = object(rawKey, "apiKey");
    const path = `gateway/${fields.id}/apiKey`;
    if (reference.$secret !== path || Object.keys(reference).length !== 1) {
      throw invalidArgument("External gateway apiKey must be its own Vault reference.");
    }
    apiKey = { $secret: path };
  }
  const endpoint = normalizeExternalEndpoint(doc.endpoint);
  const models = parseGatewayModels(doc.models);
  const defaultModel = doc.defaultModel === undefined ? undefined : singleLine(doc.defaultModel, "defaultModel");
  const timeoutMs = validateTimeoutMs(doc.timeoutMs);
  return {
    ...fields, document: { ...doc, endpoint }, kind: "gateway", entryKind: "external", protocol, endpoint,
    ...(apiKey && { apiKey }), ...(models && { models }), ...(defaultModel !== undefined && { defaultModel }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
}

export function validateGateway(id: string, value: unknown): Gateway {
  const doc = versioned(value);
  if (doc.entryKind !== "external") rejectSecretFields(doc, "open gateway document");
  const fields = common(id, doc);
  if (doc.entryKind !== undefined && doc.entryKind !== "provider" && doc.entryKind !== "group" && doc.entryKind !== "external") {
    throw invalidArgument("Invalid gateway entryKind: " + String(doc.entryKind));
  }
  if (doc.entryKind === "group") {
    let protocol: GatewayProtocol | undefined;
    if (doc.protocol !== undefined) {
      if (typeof doc.protocol !== "string" || !GATEWAY_PROTOCOLS.has(doc.protocol)) {
        throw invalidArgument("Unsupported gateway protocol: " + String(doc.protocol));
      }
      protocol = doc.protocol as GatewayProtocol;
    }
    return validateGatewayGroup(id, fields, doc, protocol);
  }
  if (typeof doc.protocol !== "string" || !GATEWAY_PROTOCOLS.has(doc.protocol)) {
    throw invalidArgument("Unsupported gateway protocol: " + String(doc.protocol));
  }
  const protocol = doc.protocol as GatewayProtocol;
  if (doc.entryKind === "external") return validateExternalGateway(fields, doc, protocol);
  for (const field of GROUP_ONLY_GATEWAY_FIELDS) {
    if (doc[field] !== undefined) throw invalidArgument(`Field "${field}" is only allowed on a gateway model group`);
  }
  const authMode = doc.authMode;
  if (authMode !== undefined && authMode !== "api-key" && authMode !== "none" && authMode !== "subscription") {
    throw invalidArgument("Invalid gateway authMode");
  }
  const subscriptionTarget = authMode === "subscription" ? checkId(doc.subscriptionTarget) : undefined;
  if (authMode !== "subscription" && doc.subscriptionTarget !== undefined) {
    throw invalidArgument("subscriptionTarget is only allowed when authMode is subscription");
  }
  const authHeader = doc.authHeader === undefined ? undefined : singleLine(doc.authHeader, "authHeader");
  if (authHeader !== undefined) {
    if (!GATEWAY_HEADER_NAME.test(authHeader)) throw invalidArgument("Invalid authHeader name");
    if (isForbiddenGatewayTransportHeader(authHeader)) {
      throw invalidArgument("Forbidden gateway authHeader: " + authHeader, { code: "GATEWAY_FORBIDDEN_HEADER", header: authHeader });
    }
  }
  const authPrefix = doc.authPrefix;
  if (authPrefix !== undefined && (typeof authPrefix !== "string" || /[\x00\r\n]/.test(authPrefix))) {
    throw invalidArgument("Invalid authPrefix");
  }
  const auth: Parameters<typeof effectiveGatewayAuth>[0] = { protocol, authMode, authHeader, authPrefix };
  const primary = validateProviderEndpoint(doc, auth);
  const endpoints: NonNullable<ProviderGateway["endpoints"]> = {};
  const document = { ...doc };
  if (doc.endpoints !== undefined) {
    const rawEndpoints = object(doc.endpoints, "endpoints");
    for (const [name, value] of Object.entries(rawEndpoints)) {
      if (!GATEWAY_PROTOCOLS.has(name)) throw invalidArgument("Unsupported gateway endpoint protocol: " + name);
      const endpointProtocol = name as GatewayProtocol;
      const raw = object(value, "protocol endpoint");
      const endpoint = validateProviderEndpoint(raw, { ...auth, protocol: endpointProtocol });
      if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") throw invalidArgument("Protocol endpoint enabled must be a boolean");
      if (endpointProtocol === protocol) {
        if (raw.enabled === false || endpoint.upstreamUrl !== primary.upstreamUrl)
          throw invalidArgument("The primary protocol endpoint must be enabled and match upstreamUrl");
        if (endpoint.models !== undefined) document.models = primary.models = endpoint.models;
        if (endpoint.defaultModel !== undefined) document.defaultModel = primary.defaultModel = endpoint.defaultModel;
        const hasExtraFields = Object.keys(raw).some(key => !["upstreamUrl", "enabled", "models", "defaultModel", "headers"].includes(key));
        if (Object.keys(endpoint.headers ?? {}).length || hasExtraFields) endpoints[protocol] = endpoint;
      } else {
        if (authMode === "subscription" && raw.enabled !== false)
          throw invalidArgument("Subscription gateways use their authorized protocol endpoint only");
        endpoints[endpointProtocol] = { ...endpoint, ...(raw.enabled === false && { enabled: false }) };
      }
    }
    if (Object.keys(endpoints).length) document.endpoints = Object.fromEntries(Object.entries(endpoints)
      .map(([name, endpoint]) => [name, { ...rawEndpoints[name] as Document, ...endpoint }]));
    else delete document.endpoints;
  }
  let adapter: string | undefined;
  if (doc.adapter !== undefined) {
    adapter = singleLine(doc.adapter, "adapter");
    if (!GATEWAY_ADAPTER_ID.test(adapter)) throw invalidArgument("Invalid gateway adapter ID: " + adapter);
  }
  const proxy = doc.proxy === undefined ? undefined : validateGatewayProxy(doc.proxy);
  const timeoutMs = validateTimeoutMs(doc.timeoutMs);
  return {
    ...fields,
    document,
    kind: "gateway",
    ...(doc.entryKind === "provider" ? { entryKind: "provider" as const } : {}),
    ...primary,
    protocol,
    ...(authMode !== undefined ? { authMode } : {}),
    ...(subscriptionTarget !== undefined ? { subscriptionTarget } : {}),
    ...(authHeader !== undefined ? { authHeader } : {}),
    ...(authPrefix !== undefined ? { authPrefix } : {}),
    ...(document.endpoints !== undefined ? { endpoints } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function validateGatewayGroupCatalog(group: ModelGroupGateway, catalog: readonly { kind: string; id: string }[]): string[] {
  const byId = new Map(catalog.filter((r): r is Gateway => r.kind === "gateway").map((g) => [g.id, g]));
  const routes = [...group.routes, ...(group.virtualModels ?? []).flatMap((model) => model.routes)];
  const reasons = routes.some((route) => route.enabled !== false) ? [] : ["NO_ENABLED_ROUTES"];
  for (const route of routes) {
    const target = byId.get(route.gatewayId);
    if (target && isExternalGateway(target)) {
      reasons.push(`ROUTE_EXTERNAL_UNSUPPORTED:${route.gatewayId}`);
      continue;
    }
    if (route.enabled === false) continue;
    if (!target) {
      reasons.push(`ROUTE_TARGET_NOT_FOUND:${route.gatewayId}`);
    } else if (isGatewayGroup(target)) {
      reasons.push(`ROUTE_NESTED_GROUP:${route.gatewayId}`);
    }
  }
  return reasons;
}
