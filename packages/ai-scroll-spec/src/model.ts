import { isAbsolute } from "node:path";
import { invalidArgument, isExecutionPermissionMode, isValidHikooId, MAX_CONTEXT_WINDOW_TOKENS, MIN_CONTEXT_WINDOW_TOKENS,
  type ExecutionPermissionMode, type HarnessDefaults, type IdentityMarketRecommendations } from "@hikoo-core/ai-law-contracts";
import type { Issue } from "./issues.js";
import { parseIdentitySupply, type IdentitySupplyConfig } from "./identity-supply.js";
import {
  GATEWAY_PROTOCOL_ORDER,
  isGatewayGroup,
  validateGateway,
  validateGatewayGroupCatalog,
  type Gateway,
} from "./gateway.js";
import {
  checkId,
  common,
  configDigest,
  directories,
  object,
  rejectSecretFields,
  string,
  strings,
  validateAvatarUri,
  versioned,
  type Document,
  type Entry,
  type Kind,
} from "./primitives.js";

export * from "./gateway.js";
export { MAX_CONTEXT_WINDOW_TOKENS, MIN_CONTEXT_WINDOW_TOKENS } from "@hikoo-core/ai-law-contracts";
export {
  assertWritableSpecVersion, checkId, common, configDigest, directories, object, string, versioned,
  FORBIDDEN_SECRET_FIELDS, rejectSecretFields, validateAvatarUri, type Document, type Kind,
} from "./primitives.js";

export type Binding = string | { $secret: string };
export interface ToolRef { kind: "skill" | "mcp"; id: string; version?: string }
export interface Selection { kind: ToolRef["kind"] | "combination"; id: string; version?: string }
export type McpConfig =
  | { type: "stdio"; command: string; args: string[]; cwd?: string; env: Record<string, Binding> }
  | { type: "http" | "sse"; url: string; headers: Record<string, Binding> };
export interface Skill extends Entry<"skill"> { targetId: string; root: string; digest: string; warnings: string[] }
export interface Mcp extends Entry<"mcp"> { targetId: string; config: McpConfig; digest: string }
export interface Combination extends Entry<"combination"> { items: ToolRef[] }
export interface Harness extends Entry<"harness">, HarnessDefaults {
  targetId: string; entryPath: string; label?: string; nativeExtensions?: boolean; shareNativeAssets?: boolean;
}
export interface Identity extends Entry<"identity"> {
  harness?: string; model?: string; reasoningEffort?: string; systemPrompt?: string;
  contextWindowTokens?: number;
  /** @deprecated Legacy permission from an older on-disk identity. */
  readonly permissionMode?: ExecutionPermissionMode;
  tools: Selection[]; gateway?: string; accountId?: string; accountPool?: true;
  supply?: IdentitySupplyConfig;
  avatar?: string;
  marketRecommendations?: IdentityMarketRecommendations;
}
export interface WorkspaceEntry extends Entry<"workspace"> { rootPath: string }
export type Resource = Skill | Mcp | Combination | Harness | Identity | WorkspaceEntry | Gateway;

export type SessionRoute =
  | { mode: "native" }
  | { mode: "account-pool" }
  | { mode: "account"; accountId: string }
  | { mode: "gateway"; gatewayId: string };

export function resolveSessionRoute(
  identity?: Pick<Identity, "gateway" | "accountId"> & { accountPool?: boolean },
): SessionRoute {
  const gatewayId = identity?.gateway?.trim();
  if (gatewayId) return { mode: "gateway", gatewayId };
  if (identity?.accountPool === true) return { mode: "account-pool" };
  if (identity?.accountId) return { mode: "account", accountId: identity.accountId };
  return { mode: "native" };
}

export function parseSessionRoute(raw: unknown): SessionRoute | null {
  if (raw === undefined) return { mode: "native" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const route = raw as Record<string, unknown>;
  if (route.mode === "native") return { mode: "native" };
  if (route.mode === "account-pool") return { mode: "account-pool" };
  if (route.mode === "gateway" && isValidHikooId(route.gatewayId)) {
    return { mode: "gateway", gatewayId: route.gatewayId };
  }
  if (route.mode === "account" && isValidHikooId(route.accountId)) {
    return { mode: "account", accountId: route.accountId };
  }
  return null;
}

export function sameSessionRoute(saved: unknown, current: SessionRoute): boolean {
  const parsed = parseSessionRoute(saved);
  if (!parsed || parsed.mode !== current.mode) return false;
  if (parsed.mode === "native" || parsed.mode === "account-pool") return true;
  if (parsed.mode === "gateway") return current.mode === "gateway" && parsed.gatewayId === current.gatewayId;
  return current.mode === "account" && parsed.accountId === current.accountId;
}

function bindings(id: string, value: unknown): Record<string, Binding> {
  const entries = Object.entries(value === undefined ? {} : object(value, "bindings"));
  return Object.fromEntries(entries.map(([key, item]) => {
    if (!key || /[\x00\r\n/=]/.test(key)) throw invalidArgument("Invalid environment or header key");
    if (typeof item === "string") return [key, item];
    const ref = object(item, key).$secret;
    if (ref !== "mcp/" + id + "/" + key) throw invalidArgument("Secret reference does not belong to MCP " + id + " and key " + key);
    return [key, { $secret: ref }];
  }));
}

export function parseSelections(value: unknown, field = "tools"): Selection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalidArgument(field + " must be an array");
  return value.map((value) => {
    const row = object(value, field + " item");
    if (!["skill", "mcp", "combination"].includes(String(row.kind))) throw invalidArgument("Invalid tool kind");
    if (row.version !== undefined && typeof row.version !== "string") throw invalidArgument("version must be a string");
    return { ...row, kind: row.kind as Selection["kind"], id: checkId(row.id), version: row.version as string | undefined };
  });
}

const MCP_BINDINGS_KEYS = new Set(["env", "headers"]);

function parseContextWindowTokens(value: unknown, allowLegacyContextWindow = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    if (value >= MIN_CONTEXT_WINDOW_TOKENS && value <= MAX_CONTEXT_WINDOW_TOKENS) return value;
    if (allowLegacyContextWindow && value > 0) return undefined;
  }
  throw invalidArgument(`contextWindowTokens must be an integer between ${MIN_CONTEXT_WINDOW_TOKENS} and ${MAX_CONTEXT_WINDOW_TOKENS}.`,
    { field: "contextWindowTokens", min: MIN_CONTEXT_WINDOW_TOKENS, max: MAX_CONTEXT_WINDOW_TOKENS });
}

export function parseHarnessDefault(value: unknown, field: keyof HarnessDefaults, { allowBlank = false } = {}): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || (!allowBlank && !value.trim()))
    throw invalidArgument(field + " must be a non-empty single-line string without control characters.");
  return value.trim() || undefined;
}

function parseMarketRecommendations(value: unknown): IdentityMarketRecommendations {
  const { harness, model, reasoningEffort, gateway, gatewayProtocol, permissionMode: _legacyPermission, ...unknownFields } =
    object(value, "marketRecommendations");
  if (Object.keys(unknownFields).length) throw invalidArgument("Unsupported marketRecommendations field.");
  const protocol = GATEWAY_PROTOCOL_ORDER.find(protocol => protocol === gatewayProtocol);
  if (gatewayProtocol !== undefined && protocol === undefined) {
    throw invalidArgument("Unsupported marketRecommendations.gatewayProtocol.");
  }
  return {
    ...(harness !== undefined && { harness: checkId(harness) }),
    ...(model !== undefined && { model: string(model, "marketRecommendations.model") }),
    ...(reasoningEffort !== undefined && { reasoningEffort: string(reasoningEffort, "marketRecommendations.reasoningEffort") }),
    ...(gateway !== undefined && { gateway: checkId(gateway) }),
    ...(protocol !== undefined && { gatewayProtocol: protocol }),
  };
}

export function parseJson(kind: Exclude<Kind, "skill">, id: string, value: unknown,
  { allowLegacyContextWindow = false } = {}): Exclude<Resource, Skill> {
  if (kind === "gateway") return validateGateway(id, value);
  let doc = versioned(value);
  let contextWindowTokens: number | undefined;
  if (kind === "identity") {
    const { login: _legacyLogin, contextWindowTokens: rawContextWindow, supply: rawSupply, ...identity } = doc;
    contextWindowTokens = parseContextWindowTokens(rawContextWindow, allowLegacyContextWindow);
    const supply = parseIdentitySupply(rawSupply);
    doc = { ...identity, ...(supply && { supply }), ...(contextWindowTokens !== undefined && { contextWindowTokens }) };
  }
  rejectSecretFields(doc, "open " + kind + " document", kind === "mcp" ? { skipKeys: MCP_BINDINGS_KEYS } : undefined);
  const fields = common(id, doc);
  if (kind === "identity") {
    const options: Record<string, string> = {};
    for (const field of ["model", "reasoningEffort", "systemPrompt", "gateway"] as const) {
      if (doc[field] !== undefined) {
        if (typeof doc[field] !== "string") throw invalidArgument(field + " must be a string");
        options[field] = doc[field];
      }
    }
    const { permissionMode } = doc;
    const accountId = doc.accountId === undefined ? undefined : checkId(doc.accountId);
    const { accountPool } = doc;
    if (accountPool !== undefined && typeof accountPool !== "boolean") throw invalidArgument("accountPool must be a boolean.");
    if (accountPool === true && (accountId || options.gateway !== undefined))
      throw invalidArgument("An identity using the account pool cannot specify an account or gateway.");
    if (accountId && options.gateway !== undefined) {
      if (options.gateway.trim()) throw invalidArgument("An identity cannot use both a Harness account and a gateway.");
      delete options.gateway;
    }
    const avatar = doc.avatar === undefined ? undefined : validateAvatarUri(doc.avatar);
    const harness = doc.harness === undefined || doc.harness === "" ? undefined : checkId(doc.harness);
    const marketRecommendations = doc.marketRecommendations === undefined ? undefined : parseMarketRecommendations(doc.marketRecommendations);
    return { ...fields, ...options, kind, harness, tools: parseSelections(doc.tools),
      ...(contextWindowTokens !== undefined && { contextWindowTokens }),
      ...(marketRecommendations !== undefined && { marketRecommendations }),
      ...(accountPool === true && { accountPool }),
      ...(accountId && { accountId }),
      ...(doc.supply !== undefined && { supply: doc.supply as IdentitySupplyConfig }),
      ...(isExecutionPermissionMode(permissionMode) && permissionMode !== "inherit" && { permissionMode }),
      ...(avatar !== undefined ? { avatar } : {}) };
  }
  if (kind === "workspace") {
    const rootPath = string(doc.rootPath, "rootPath");
    if (!isAbsolute(rootPath)) throw invalidArgument("rootPath must be absolute");
    return { ...fields, kind, name: string(doc.name, "name"), rootPath };
  }
  if (kind === "combination") {
    const name = string(doc.name, "name");
    if (!Array.isArray(doc.items)) throw invalidArgument("items must be an array");
    const items = doc.items.map((value): ToolRef => {
      const row = object(value, "item");
      if (row.kind !== "skill" && row.kind !== "mcp") throw invalidArgument("A combination may only reference a skill or MCP");
      if (row.version !== undefined && typeof row.version !== "string") throw invalidArgument("version must be a string");
      return { kind: row.kind, id: checkId(row.id), version: row.version as string | undefined };
    });
    return { ...fields, kind, name, items };
  }
  const targetId = checkId(kind === "harness" ? doc.targetId : doc.targetId ?? id);
  if (kind === "harness") {
    if (doc.id !== id) throw invalidArgument("Harness ID must match filename");
    for (const key of ["nativeExtensions", "shareNativeAssets"]) {
      if (doc[key] !== undefined && typeof doc[key] !== "boolean") throw invalidArgument(key + " must be a boolean");
    }
    const defaultModel = parseHarnessDefault(doc.defaultModel, "defaultModel");
    const defaultReasoningEffort = parseHarnessDefault(doc.defaultReasoningEffort, "defaultReasoningEffort");
    return { ...fields, kind, targetId, entryPath: string(doc.entryPath, "entryPath"),
      nativeExtensions: doc.nativeExtensions !== false, shareNativeAssets: doc.shareNativeAssets !== false,
      label: doc.label === undefined ? undefined : string(doc.label, "label"),
      ...(defaultModel !== undefined && { defaultModel }), ...(defaultReasoningEffort !== undefined && { defaultReasoningEffort }) };
  }
  const type = doc.type === undefined && doc.command !== undefined ? "stdio" : doc.type;
  let config: McpConfig;
  if (type === "stdio") {
    config = { type, command: string(doc.command, "command"), args: strings(doc.args, "args"),
      ...(doc.cwd !== undefined ? { cwd: string(doc.cwd, "cwd") } : {}), env: bindings(id, doc.env) };
  } else if (type === "http" || type === "sse") {
    const url = new URL(string(doc.url, "url"));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw invalidArgument("Expected an HTTP(S) URL without credentials");
    config = { type, url: url.href, headers: bindings(id, doc.headers) };
  } else throw invalidArgument("Unsupported MCP transport");
  return { ...fields, kind, targetId, config, digest: configDigest(config) };
}

export interface ResolvedTool { tool: Skill | Mcp; sources: string[] }
export function resolveTools(catalog: readonly Resource[], selections: readonly Selection[]): { tools: ResolvedTool[]; issues: Issue[] } {
  const byId = new Map(catalog.map((item) => [item.kind + ":" + item.id, item]));
  const targets = new Map<string, ResolvedTool>();
  const conflicts = new Map<string, Set<string>>();
  const issues: Issue[] = [];
  const issue = (code: Issue["code"], details: Issue["details"]) => issues.push({ code, severity: "error", details });
  function add(ref: Selection, source: string): void {
    try {
      object(ref, "selection");
      parseSelections([ref]);
    } catch (error) {
      issue("FIELD_INVALID", { field: "tools", source, message: String(error) }); return;
    }
    const key = ref.kind + ":" + ref.id;
    if (ref.version) issue("TOOL_VERSION_UNSUPPORTED", { kind: ref.kind, id: ref.id, version: ref.version, source });
    const item = byId.get(key);
    if (!item || (item.kind !== "skill" && item.kind !== "mcp" && item.kind !== "combination")) {
      issue("TOOL_NOT_FOUND", { kind: ref.kind, id: ref.id, source });
      return;
    }
    if (item.kind === "combination") {
      for (const child of item.items) add(child, key + "/" + child.kind + ":" + child.id);
      return;
    }
    const target = item.kind + ":" + item.targetId;
    const previous = targets.get(target);
    if (!previous) targets.set(target, { tool: item, sources: [source] });
    else if (previous.tool.digest !== item.digest) {
      let set = conflicts.get(target);
      if (!set) conflicts.set(target, (set = new Set(previous.sources)));
      set.add(source);
    } else {
      if (!previous.sources.includes(source)) previous.sources.push(source);
      conflicts.get(target)?.add(source);
    }
  }
  if (!Array.isArray(selections)) issue("FIELD_INVALID", { field: "tools" });
  else for (const ref of selections) add(ref, String(ref?.kind) + ":" + String(ref?.id));
  for (const [target, sources] of conflicts) issue("TOOL_CONFLICT", { target, sources: [...sources] });
  return { tools: [...targets.values()], issues };
}

export interface IdentityOptions {
  model?: string; reasoningEffort?: string; systemPrompt?: string;
  contextWindowTokens?: number; permissionMode?: ExecutionPermissionMode;
}
export interface IdentityExtra extends IdentityOptions {
  tools?: Selection[];
}
/** Legacy modes are checked in binding order only when the seat or secretary is unconfigured. */
export function resolveEffectivePermissionMode(configured: ExecutionPermissionMode | undefined, ...legacy: unknown[]) {
  return configured === undefined
    ? legacy.find((mode): mode is Exclude<ExecutionPermissionMode, "inherit"> => isExecutionPermissionMode(mode) && mode !== "inherit")
    : configured === "inherit" ? undefined : configured;
}

export function legacyPermissionIdentity({ identity, fallbackOrigin }: { identity?: string; fallbackOrigin?: unknown }, catalog: readonly Resource[]) {
  const find = (id: unknown) => catalog.find((row): row is Identity & { permissionMode: Exclude<ExecutionPermissionMode, "inherit"> } =>
    row.kind === "identity" && row.id === id && row.permissionMode !== undefined && row.permissionMode !== "inherit");
  const origin = fallbackOrigin && typeof fallbackOrigin === "object" && "identity" in fallbackOrigin ? fallbackOrigin.identity : undefined;
  return find(identity) ?? find(origin);
}
export type IdentityRef = { identity: string; harness?: never } | { harness: string; identity?: never };
export function resolveIdentity(catalog: readonly Resource[], ref: IdentityRef, extra: IdentityExtra = {}, omitTools = false) {
  const issues: Issue[] = [];
  const invalid = (field: string) => issues.push({ code: "FIELD_INVALID", severity: "error", details: { field } });
  const input = ref as unknown as Document;
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) { invalid("extra"); extra = {}; }
  if (!input || typeof input !== "object" || (input.identity !== undefined) === (input.harness !== undefined)) invalid("ref");
  for (const field of ["identity", "harness"] as const) {
    if (input?.[field] !== undefined) { try { checkId(input[field]); } catch { invalid(field); } }
  }
  let identity: Identity | undefined;
  let harness: Harness | undefined;
  if (input?.identity !== undefined) {
    identity = catalog.find((r): r is Identity => r.kind === "identity" && r.id === input.identity);
    if (!identity) invalid("identity");
  }
  const harnessId = identity ? identity.harness : input?.harness;
  harness = catalog.find((r): r is Harness => r.kind === "harness" && r.id === harnessId);
  if (identity && !harnessId) {
    const recommendedTargetId = identity.marketRecommendations?.harness;
    issues.push({ code: "HARNESS_UNCONFIGURED", severity: "error", details: { ...(recommendedTargetId && { recommendedTargetId }) } });
  } else if (!harness) issues.push({ code: "HARNESS_NOT_FOUND", severity: "error", details: { id: harnessId } });
  const nativeDefaults = identity?.gateway?.trim() ? undefined : harness;
  const nonBlank = (value: string | undefined) => typeof value === "string" && !value.trim() ? undefined : value;
  const values = {
    model: nonBlank(extra.model) ?? nonBlank(identity?.model) ?? nativeDefaults?.defaultModel,
    reasoningEffort: nonBlank(extra.reasoningEffort) ?? nonBlank(identity?.reasoningEffort) ?? nativeDefaults?.defaultReasoningEffort,
    systemPrompt: extra.systemPrompt ?? identity?.systemPrompt,
  };
  const options: IdentityOptions = {};
  for (const field of ["model", "reasoningEffort", "systemPrompt"] as const) {
    const value = values[field];
    if (value !== undefined) { if (typeof value === "string") options[field] = value; else invalid(field); }
  }
  const contextWindowTokens = parseContextWindowTokens(extra.contextWindowTokens) ?? identity?.contextWindowTokens;
  if (contextWindowTokens !== undefined) options.contextWindowTokens = contextWindowTokens;
  if (extra.permissionMode !== undefined) {
    if (!isExecutionPermissionMode(extra.permissionMode)) invalid("permissionMode");
    else if (extra.permissionMode !== "inherit") options.permissionMode = extra.permissionMode;
  }
  let gateway: Gateway | undefined;
  if (identity?.gateway !== undefined) {
    let validGatewayId = false;
    try { checkId(identity.gateway); validGatewayId = true; } catch { invalid("gateway"); }
    if (validGatewayId) {
      gateway = catalog.find((r): r is Gateway => r.kind === "gateway" && r.id === identity.gateway);
      if (!gateway) issues.push({ code: "GATEWAY_NOT_FOUND", severity: "error", details: { id: identity.gateway } });
      else if (isGatewayGroup(gateway)) {
        const reasons = validateGatewayGroupCatalog(gateway, catalog);
        if (reasons.length > 0) {
          issues.push({ code: "GATEWAY_GROUP_INVALID", severity: "error", details: { id: gateway.id, reasons } });
        }
      }
    }
  }
  if (omitTools) return { harness, identity, gateway, tools: [], options, issues };
  const tools = [...(identity?.tools ?? [])];
  if (extra.tools !== undefined) {
    if (Array.isArray(extra.tools)) tools.push(...extra.tools); else invalid("tools");
  }
  const resolved = resolveTools(catalog, tools);
  return { harness, identity, gateway, tools: resolved.tools, options, issues: [...issues, ...resolved.issues] };
}
export { OFFICIAL_MARKET_CATEGORIES } from "@hikoo-core/ai-law-contracts";
