import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  alreadyExists, invalidArgument, notFound,
  type AdapterCapabilitySummary, type CoreIdentityDocumentItem, type IdentitiesListResult,
} from "@hikoo-core/ai-law-contracts";
import {
  checkId, directories, object, parseJson, validateAvatarUri, type Combination, type Document, type Gateway,
  type GatewayCatalogModel, type GatewayProtocol, type Harness, type Identity, type Mcp, type Skill,
} from "./model.js";
import type { HarnessAssetSource } from "./native-links.js";

export type IdentityCatalogTool = (Skill | Mcp | Combination) & {
  userTags?: string[];
  harnessSource?: HarnessAssetSource;
  itemCount?: number;
  /** Number of declared MCP secret bindings without a stored Vault value. */
  missingSecretCount?: number;
};

export type IdentityCatalogGateway = Gateway & {
  protocols?: GatewayProtocol[];
  nativeProtocols?: GatewayProtocol[];
  aggregatedModels?: GatewayCatalogModel[];
};

export interface IdentitiesCatalogResult extends IdentitiesListResult {
  identities: CoreIdentityDocumentItem[];
  harnesses: Harness[];
  tools: IdentityCatalogTool[];
  gateways: IdentityCatalogGateway[];
  toolingConfigAvailable?: boolean;
  adapterProtocols?: Record<string, GatewayProtocol[]>;
  adapterCapabilities?: Record<string, AdapterCapabilitySummary>;
  harnessCapabilities?: Record<string, AdapterCapabilitySummary>;
}

const identityFile = (home: string, id: string) => join(home, directories.identity, checkId(id) + ".json");
const missingFile = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
};

export async function requireIdentityFile(home: string, id: string): Promise<string> {
  const file = identityFile(home, id);
  try {
    if (!(await lstat(join(home, directories.identity))).isDirectory() || !(await lstat(file)).isFile()) {
      throw invalidArgument("Expected a regular identity JSON file in the identities directory.");
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw notFound("Identity not found.");
    throw error;
  }
  return file;
}

export async function assertIdentityIdAvailable(home: string, id: string): Promise<void> {
  const files = await Promise.all([identityFile(home, id), join(home, "browsers", id)].map(file => lstat(file).catch(missingFile)));
  if (files.some(Boolean)) throw alreadyExists("Identity ID or browser directory already exists.", { code: "ID_EXISTS", id });
}

function publicLabels(value: unknown, field: "tags" | "categories"): string[] {
  if (!Array.isArray(value) || (field === "categories" && value.length > 16)) {
    throw invalidArgument(field === "categories" ? "categories must be an array of up to 16 strings." : "tags must be an array of strings.");
  }
  return [...new Set(value.map(raw => {
    const label = typeof raw === "string" ? raw.trim() : "";
    if (!label || typeof raw !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw) || [...label].length > 40) {
      throw invalidArgument(field + " must be non-empty single-line strings up to 40 characters.");
    }
    return label;
  }))];
}

export function identityDocument(id: string, value: unknown, { preservePublicLabels = false } = {}): Document {
  const doc = { ...object(value, "document") };
  if (Object.hasOwn(doc, "id")) doc.id = id;
  for (const field of ["login", "category", "localCategories", "userTags", "permissionMode"]) delete doc[field];
  if (doc.harness === "") delete doc.harness;
  if (doc.marketRecommendations !== undefined) {
    const { permissionMode: _legacyPermission, ...recommendations } = object(doc.marketRecommendations, "marketRecommendations");
    if (Object.keys(recommendations).length) doc.marketRecommendations = recommendations;
    else delete doc.marketRecommendations;
  }
  if (doc.contextWindowTokens === undefined) delete doc.contextWindowTokens;
  for (const field of ["tags", "categories"] as const) {
    const labels = preservePublicLabels && doc[field] !== undefined ? publicLabels(doc[field], field) : [];
    if (labels.length) doc[field] = labels;
    else delete doc[field];
  }
  const avatar = typeof doc.avatar === "string" ? doc.avatar.trim() || undefined : doc.avatar;
  if (avatar === undefined) delete doc.avatar;
  else doc.avatar = validateAvatarUri(avatar);
  const { supply } = parseJson("identity", id, doc) as Identity;
  if (supply) doc.supply = supply;
  else delete doc.supply;
  return doc;
}
