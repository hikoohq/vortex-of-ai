import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { invalidArgument, isExecutionPermissionMode, isValidMarketPath, isValidHikooId, MARKET_MARKER,
  type GatewayProtocol, type MarketResourceKind } from "@hikoo-core/ai-law-contracts";
import { stringify } from "yaml";
import { readSkill, skillTextFiles } from "./files.js";
import { SKILL_FRONTMATTER_MAX_ALIASES, splitFrontmatter } from "./frontmatter.js";
import { configDigest, object, rejectSecretFields, type Document } from "./primitives.js";

/** Paths are relative to the Skill entry directory, after removing package metadata. */
export function isPublicMarketSkillPath(path: string) {
  return path.split("/").every(part => {
    const name = part.toLowerCase();
    if (name.startsWith(".env")) return /^\.env(?:\..+)?\.example$/.test(name);
    return name !== ".git" && name !== ".ds_store" && !name.startsWith(".hikoo-")
      && name !== "node_modules" && name !== "__pycache__" && !(name.startsWith(".") && name.endsWith(".tmp"));
  });
}

export const MARKET_CATALOG_LAYOUT = {
  skill: { slot: "skills", dir: "skills" },
  mcp: { slot: "mcps", dir: "mcps" },
  combination: { slot: "combinations", dir: "combinations" },
  "identity-template": { slot: "identityTemplates", dir: "identity-templates" },
  "provider-preset": { slot: "providerPresets", dir: "provider-presets" },
  "gateway-group": { slot: "gatewayGroups", dir: "gateway-groups" },
  "group-template": { slot: "groupTemplates", dir: "group-templates" },
  "secretary-template": { slot: "secretaryTemplates", dir: "secretary-templates" },
} as const satisfies Record<MarketResourceKind, { slot: string; dir: string }>;

/** Root directory for Market of AI plugin state (`~/.hikoo/market`). */
export function marketStateDir(home: string): string {
  return join(home, "market");
}

/** Root directory for Market of AI bare git object cache (`~/.hikoo/cache/market/objects.git`). */
export function marketCatalogCacheDir(home: string): string {
  return join(home, "cache", "market", "objects.git");
}

export function marketPackageCacheDir(home: string): string {
  return join(home, "cache", "market", "packages");
}

/** Root directory for Market of AI confined publication intake files (`~/.hikoo/cache/market/intake`). */
export function marketIntakeCacheDir(home: string): string {
  return join(home, "cache", "market", "intake");
}

/** Root directory for Evaluation plugin state (`~/.hikoo/evaluation`). */
export function evaluationStateDir(home: string): string {
  return join(home, "evaluation");
}

/** Root directory for local evaluation run records (`~/.hikoo/evaluation/runs`). */
export function evaluationRunsDir(home: string): string {
  return join(home, "evaluation", "runs");
}

/** Root directory for user-authored local scenarios (`~/.hikoo/evaluation/local-scenarios`). */
export function evaluationLocalScenariosDir(home: string): string {
  return join(home, "evaluation", "local-scenarios");
}

export function marketPathParts(path: string): string[] {
  if (!isValidMarketPath(path)) throw invalidArgument("Invalid relative market file path.");
  return path.split("/");
}

export function marketSkillFiles(raw: unknown): Record<string, string> {
  const asset = object(raw, "skill asset");
  const files = asset.files && typeof asset.files === "object" ? object(asset.files, "skill files") : asset;
  const entries = Object.entries(files).flatMap(([path, value]) => {
    if (path === ".hikoo-skill.json") return [];
    marketPathParts(path);
    if (typeof value !== "string") throw invalidArgument("Expected a text file: " + path);
    return [[path, value] as const];
  });
  const result = Object.fromEntries(entries);
  if (!Object.hasOwn(result, "SKILL.md")) throw invalidArgument("Missing SKILL.md.");
  return result;
}

export function marketAssetFingerprint(kind: MarketResourceKind, rawAsset: unknown): string {
  if (kind === "skill") return configDigest(marketSkillFiles(rawAsset));
  const { updatedAt: _updatedAt, createdAt: _createdAt, ...payload } = object(rawAsset, "market asset");
  return configDigest(payload);
}

const privateFields = new Set(["localCategories", "userTags", "accountId", "permissionMode", "marketRecommendations", MARKET_MARKER]);
const credentialKey = /(?:^|[-_])(?:api[-_]?key|access[-_]?(?:key|token)|private[-_]?key|token|secret|password)$|^(?:authorization|proxy-authorization|cookie|set-cookie)$/i;

function marketCredentialView(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(marketCredentialView);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    // MCP binding references are public handles. Never include their resolved values.
    if (item && typeof item === "object" && Object.keys(item).length === 1 && typeof item.$secret === "string" &&
        /^mcp\/[a-z0-9][a-z0-9-]{0,63}\//.test(item.$secret) && item.$secret.split("/").slice(2).join("/") === key) return [];
    if (credentialKey.test(key)) throw invalidArgument("Private credential field is not allowed in a market asset: " + key);
    if (/(?:url|avatar)$/i.test(key) && typeof item === "string" && URL.canParse(item)) {
      const url = new URL(item);
      if (url.username || url.password || [...url.searchParams.keys()].some((name) => credentialKey.test(name)))
        throw invalidArgument("Credential-bearing URLs are not allowed in a market asset.");
    }
    return [[key, marketCredentialView(item)]];
  }));
}

export function stripPrivateMarketFields(raw: Document, strippedFields?: Set<string>, kind?: MarketResourceKind): Document {
  function strip(value: unknown, path: (string | number)[]): unknown {
    if (Array.isArray(value)) return value.map((item, index) => strip(item, [...path, index]));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      const publicPermission = key === "permissionMode" && isExecutionPermissionMode(item) && (
        (kind === "group-template" && path.length === 2 && path[0] === "members" && typeof path[1] === "number") ||
        (kind === "secretary-template" && path.length === 1 && path[0] === "recommendedGovernance" && item !== "inherit")
      );
      if (!privateFields.has(key) || publicPermission) return [[key, strip(item, [...path, key])]];
      strippedFields?.add(key);
      return [];
    }));
  }
  const payload = object(strip(raw, []), "market asset");
  rejectSecretFields(marketCredentialView(payload), "market asset");
  return payload;
}

export function cleanMarketSkillMarkdown(markdown: string, publishing?: Set<string>): string {
  const front = splitFrontmatter(markdown, {
    strict: true,
    label: "SKILL.md",
    maxAliasCount: SKILL_FRONTMATTER_MAX_ALIASES,
  });
  if (!front) return markdown;
  const stripped = new Set<string>();
  const clean = stripPrivateMarketFields(front.data, stripped);
  if (!publishing) {
    if (stripped.size) throw invalidArgument("SKILL.md frontmatter contains private fields.");
    return markdown;
  }
  for (const field of ["category", "categories", "tags"]) {
    if (!Object.hasOwn(clean, field)) continue;
    delete clean[field];
    stripped.add(field);
  }
  if (!stripped.size) return markdown;
  for (const field of stripped) publishing.add(field);
  return front.open + stringify(clean).trimEnd() + front.close + front.body;
}

function assertPublicMarketDocument(raw: Document, kind?: MarketResourceKind): void {
  const stripped = new Set<string>();
  stripPrivateMarketFields(raw, stripped, kind);
  if (stripped.size) throw invalidArgument("Market asset contains private fields: " + [...stripped].join(", "));
}

export function assertPublicMarketAsset(kind: MarketResourceKind, raw: Document): void {
  if (kind === "skill") cleanMarketSkillMarkdown(marketSkillFiles(raw)["SKILL.md"]);
  else assertPublicMarketDocument(raw, kind);
}

export async function readLocalMarketAsset(root: string, kind: MarketResourceKind, path: string, id: string): Promise<Document> {
  const file = await realpath(join(root, ...marketPathParts(path)));
  const rel = relative(await realpath(root), file);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw invalidArgument("Market asset is outside the catalog root.");
  if (kind === "skill") {
    const skill = await readSkill(file, id);
    assertPublicMarketDocument(skill.document);
    return { files: await skillTextFiles(skill) };
  }
  return object(JSON.parse(await readFile(file, "utf8")), "market asset");
}

const providerPresetAdapters = new Set([
  "openai", "anthropic", "openrouter", "deepseek", "google-gemini", "xai", "groq", "mistral", "together",
  "fireworks", "deepinfra", "cerebras", "perplexity", "siliconflow", "moonshot", "dashscope", "bigmodel",
  "volcengine-ark", "minimax", "baichuan", "hunyuan", "stepfun", "yi-01ai", "qianfan", "nvidia-nim",
  "ollama", "lmstudio", "vllm", "generic-openai", "opencode-go",
]);

export function normalizeProviderPresetBaseline(raw: unknown, preferredProtocol?: GatewayProtocol): Document {
  const preset = object(raw, "provider preset");
  const supported = Array.isArray(preset.supportedProtocols)
    ? preset.supportedProtocols.filter((value) => ["openai-chat", "openai-responses", "anthropic-messages"].includes(value))
    : [];
  const protocol = preferredProtocol && supported.includes(preferredProtocol) ? preferredProtocol : supported[0];
  if (!protocol) throw invalidArgument("Provider preset must support a gateway protocol.");
  const adapter = preset.adapter === undefined ? preset.id : preset.adapter;
  const protocolUrls = preset.protocolUpstreamUrls && typeof preset.protocolUpstreamUrls === "object" && !Array.isArray(preset.protocolUpstreamUrls)
    ? preset.protocolUpstreamUrls as Record<string, unknown>
    : undefined;
  const upstreamUrl = typeof protocolUrls?.[protocol] === "string" && protocolUrls[protocol].trim()
    ? protocolUrls[protocol]
    : preset.defaultUpstreamUrl;
  const inheritsOpenAiDefaultAuth = protocol === "anthropic-messages"
    && supported[0] !== "anthropic-messages"
    && typeof preset.defaultAuthHeader === "string"
    && preset.defaultAuthHeader.trim().toLowerCase() === "authorization"
    && (preset.defaultAuthPrefix === undefined || preset.defaultAuthPrefix === "Bearer ");
  return {
    specVersion: "1", entryKind: "provider", protocol, name: preset.name, description: preset.description,
    ...(typeof adapter === "string" && providerPresetAdapters.has(adapter) ? { adapter } : {}),
    upstreamUrl, authMode: preset.defaultAuthMode ?? "api-key",
    authHeader: inheritsOpenAiDefaultAuth ? undefined : preset.defaultAuthHeader,
    authPrefix: inheritsOpenAiDefaultAuth ? undefined : preset.defaultAuthPrefix,
    headers: preset.defaultHeaders,
    defaultModel: preset.defaultModel, models: preset.models, timeoutMs: preset.timeoutMs,
  };
}

/** Local resource IDs installed from Market of AI, read from `~/.hikoo/market/installations.json`. */
export interface MarketAdoptedIdSets {
  identity: Set<string>;
  skill: Set<string>;
  mcp: Set<string>;
  gateway: Set<string>;
  groupTemplate: Set<string>;
  secretary: Set<string>;
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Read-only L1 lookup of local IDs installed from Market of AI.
 * Allows any local workbench to distinguish market-installed copies from locally created configs
 * without coupling to the `hikoo.market` plugin.
 */
export async function readMarketAdoptedIds(home: string): Promise<MarketAdoptedIdSets> {
  const sets: MarketAdoptedIdSets = {
    identity: new Set(),
    skill: new Set(),
    mcp: new Set(),
    gateway: new Set(),
    groupTemplate: new Set(),
    secretary: new Set(),
  };
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(marketStateDir(home), "installations.json"), "utf8"));
  } catch {
    return sets;
  }
  const doc = plainRecord(raw);
  if (!doc) return sets;

  const isV2 = doc.schemaVersion === 2;
  const collectInstanceKeys = (map: Record<string, unknown> | undefined, target: Set<string>) => {
    if (!map) return;
    for (const [key, value] of Object.entries(map)) {
      const row = plainRecord(value);
      if (!row) continue;
      const id = typeof row.localId === "string" && isValidHikooId(row.localId) ? row.localId : key;
      if (isValidHikooId(id)) target.add(id);
    }
  };

  const identityInstances = isV2 ? plainRecord(doc.identityInstances) : undefined;
  const skillInstances = isV2 ? plainRecord(doc.skillInstances) : undefined;
  const mcpInstances = isV2 ? plainRecord(doc.mcpInstances) : undefined;
  const templateInstances = isV2 ? plainRecord(doc.templateInstances) : undefined;

  collectInstanceKeys(identityInstances, sets.identity);
  collectInstanceKeys(skillInstances, sets.skill);
  collectInstanceKeys(mcpInstances, sets.mcp);

  if (templateInstances) {
    for (const value of Object.values(templateInstances)) {
      const row = plainRecord(value);
      if (!row || typeof row.localId !== "string" || !isValidHikooId(row.localId)) continue;
      if (row.resourceType === "provider_preset") sets.gateway.add(row.localId);
      else if (row.resourceType === "group_template") sets.groupTemplate.add(row.localId);
      else if (row.resourceType === "secretary_template") sets.secretary.add(row.localId);
    }
  }

  const packages = isV2 ? plainRecord(doc.packages) : doc;
  if (packages) {
    for (const value of Object.values(packages)) {
      const targets = plainRecord(value)?.targets;
      if (!Array.isArray(targets)) continue;
      for (const entry of targets) {
        const ref = plainRecord(entry);
        if (!ref || typeof ref.id !== "string" || !isValidHikooId(ref.id)) continue;
        if (ref.kind === "gateway") sets.gateway.add(ref.id);
        else if (ref.kind === "identity" && !identityInstances) sets.identity.add(ref.id);
        else if (ref.kind === "skill" && !skillInstances) sets.skill.add(ref.id);
        else if (ref.kind === "mcp" && !mcpInstances) sets.mcp.add(ref.id);
        else if (ref.kind === "group-template" && !templateInstances) sets.groupTemplate.add(ref.id);
        else if (ref.kind === "secretary" && !templateInstances) sets.secretary.add(ref.id);
      }
    }
  }
  return sets;
}
