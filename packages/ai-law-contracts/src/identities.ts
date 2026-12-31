import type { MarketProvenance } from "./market.js";
import { EXECUTION_PERMISSION_MODES, isExecutionPermissionMode,
  type ExecutionPermissionMode, type GatewayProtocol, type HarnessCapabilities, type HarnessDefaults } from "./harness.js";
import type { HarnessModelQuotaResolution } from "./quota.js";
import type { IdentitySupplyConfig } from "./supply-pool.js";

export const IDENTITY_PERMISSION_MODES = EXECUTION_PERMISSION_MODES;
export type IdentityPermissionMode = ExecutionPermissionMode;
export const isIdentityPermissionMode = isExecutionPermissionMode;

export const IDENTITY_NAME_PLACEHOLDER = "{identity}" as const;

export function hasIdentityNamePlaceholder(value: string | null | undefined): boolean {
  return typeof value === "string" && value.includes(IDENTITY_NAME_PLACEHOLDER);
}

/**
 * Expands `{identity}` placeholders in a dynamic member or secretary display name template.
 * - Static names without `{identity}` are returned unchanged.
 * - Non-empty `identityName` replaces `{identity}` via callback (safe against `$&` / `$1` sequences)
 *   and strips any nested `{identity}` tokens inside `identityName`.
 * - Missing/empty `identityName` strips `{identity}` and collapses extra whitespace.
 * - If the rendered string is empty, falls back to the first non-empty string in `fallbacks`.
 */
export function resolveIdentityNameTemplate(
  rawTemplate: string,
  identityName?: string | null,
  fallbacks?: readonly (string | null | undefined)[],
): string {
  if (!rawTemplate.includes(IDENTITY_NAME_PLACEHOLDER)) return rawTemplate;
  const cleanedIdentity = (identityName ?? "").replaceAll(IDENTITY_NAME_PLACEHOLDER, "").trim();
  const rendered = cleanedIdentity
    ? rawTemplate.replaceAll(IDENTITY_NAME_PLACEHOLDER, () => cleanedIdentity).trim()
    : rawTemplate.replaceAll(IDENTITY_NAME_PLACEHOLDER, "").replace(/\s+/gu, " ").trim();
  if (rendered) return rendered;
  if (fallbacks) {
    for (const candidate of fallbacks) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

export type CoreIdentityRef =
  | { identity: string; harness?: never }
  | { harness: string; identity?: never };

export interface CoreIdentityIssue {
  code: string;
  severity: "error" | "warning";
  details: Record<string, unknown>;
}

export interface CoreIdentityToolSource {
  harnessId: string;
  targetId: string;
  displayName: string;
  sourcePath?: string;
  origin?: "native" | "plugin";
}

export interface CoreIdentityResolvedTool {
  kind: "skill" | "mcp";
  id: string;
  name: string;
  targetId: string;
  digest: string;
  sources: string[];
}

export interface IdentityMarketRecommendations {
  harness?: string;
  model?: string;
  reasoningEffort?: string;
  gateway?: string;
  gatewayProtocol?: GatewayProtocol;
}

export interface CoreIdentityItem extends HarnessDefaults, HarnessModelQuotaResolution {
  ref: CoreIdentityRef;
  id: string;
  name: string;
  default: boolean;
  isNativeDefault?: true;
  nativeExtensions?: boolean;
  harnessId?: string;
  targetId?: string;
  description?: string;
  avatar?: string;
  gateway?: string;
  gatewayName?: string;
  model?: string;
  reasoningEffort?: string;
  contextWindowTokens?: number;
  /** @deprecated Legacy permission from an older on-disk identity. */
  readonly permissionMode?: ExecutionPermissionMode;
  accountId?: string;
  accountPool?: boolean;
  supply?: IdentitySupplyConfig;
  tools?: Array<{ kind: "skill" | "mcp" | "combination"; id: string }>;
  tags?: string[];
  userTags: string[];
  fromMarket: boolean;
  marketCategories: string[];
  marketProvenance?: MarketProvenance;
  readonly marketRecommendations?: IdentityMarketRecommendations;
  readonly pendingSetup?: boolean;
  issues: CoreIdentityIssue[];
  document?: Record<string, unknown>;
  systemPrompt?: string;
  resolvedTools?: CoreIdentityResolvedTool[];
}

export interface IdentitiesListInput {
  includeDefault?: boolean;
  includeDocument?: boolean;
  includeResolvedTools?: boolean;
  includeSystemPrompt?: boolean;
}

export interface IdentitiesListResult {
  identities: CoreIdentityItem[];
  issues: Array<{ kind: string; file: string; message: string }>;
}

export type CoreIdentityDocumentItem = CoreIdentityItem & { document: Record<string, unknown> };
export type AdapterCapabilitySummary = Pick<HarnessCapabilities,
  "identityLogin" | "openDesktop" | "openDesktopDirectory" | "openTui" | "tuiResume" |
  "modelOverride" | "contextWindowOverride" | "dispatchOnly" | "reasoningEfforts" | "permissionModes" | "quotaMode" | "authMethods"> & {
  supportedModelProtocols: GatewayProtocol[];
  supportsOfflineQuota?: boolean;
};

export interface IdentitiesCatalogInput {
  includeDocument?: true;
}

export interface IdentitySaveInput {
  id: string;
  document: Record<string, unknown>;
  create?: boolean;
  userTags?: string[];
  expectedDocument?: Record<string, unknown>;
  preservePublicLabels?: boolean;
  replaceDocument?: true;
}

export type IdentityCopyInput = CoreIdentityRef & {
  newId: string;
  name?: string;
  combinationId?: string;
};

export interface IdentityAttachCombinationInput {
  identity: string;
  combinationId: string;
}

export interface IdentityRemoveInput {
  identity: string;
  removeBrowsers?: boolean;
}

export type IdentityUserTagsInput = CoreIdentityRef & { userTags: string[] };

export interface IdentityUserTagsResult {
  ref: CoreIdentityRef;
  userTags: string[];
}

export type InlineToolKind = "skill" | "mcp" | "combination";

export interface InlineToolGetInput {
  kind: InlineToolKind;
  id: string;
}

export interface InlineToolMcpBinding {
  key: string;
  secret: boolean;
  configured: boolean;
  publicValue?: string;
}

export interface InlineToolSkillDetail {
  kind: "skill";
  id: string;
  name: string;
  description?: string;
  targetId: string;
  digest: string;
  entryFile: string;
  content: string;
  contentRevision?: string;
  userTags: string[];
  warnings: string[];
  harnessSource?: CoreIdentityToolSource;
  readOnly: boolean;
}

export interface InlineToolMcpDetail {
  kind: "mcp";
  id: string;
  name: string;
  description?: string;
  targetId: string;
  digest: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env: InlineToolMcpBinding[];
  headers: InlineToolMcpBinding[];
  userTags: string[];
  harnessSource?: CoreIdentityToolSource;
  readOnly: boolean;
}

export interface InlineToolCombinationItem {
  kind: "skill" | "mcp";
  id: string;
  version?: string;
}

export interface InlineToolCombinationDetail {
  kind: "combination";
  id: string;
  name: string;
  description?: string;
  revision: string;
  items: InlineToolCombinationItem[];
  userTags: string[];
  readOnly: false;
}

export type InlineToolDetail = InlineToolSkillDetail | InlineToolMcpDetail | InlineToolCombinationDetail;

export type InlineToolSaveInput =
  | {
    kind: "skill";
    id: string;
    name?: string;
    description?: string;
    content?: string;
    expectedContentRevision?: string;
    userTags?: string[];
  }
  | {
    kind: "mcp";
    id: string;
    name: string;
    description?: string;
    userTags?: string[];
    metadataOnly: true;
    transport?: never;
  }
  | {
    metadataOnly?: never;
    kind: "mcp";
    id: string;
    name: string;
    description?: string;
    transport: "stdio" | "http" | "sse";
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    env?: string[];
    headers?: string[];
    secretValues?: Record<string, string>;
    clearSecretKeys?: string[];
    userTags?: string[];
  }
  | {
    kind: "combination";
    id: string;
    expectedRevision: string;
    name: string;
    description?: string;
    items: InlineToolCombinationItem[];
    userTags?: string[];
  };

export interface InlineToolSaveResult {
  kind: InlineToolKind;
  id: string;
  revision?: string;
}

export const IDENTITY_CORE_METHODS = [
  "identities.catalog", "identities.get", "identities.save", "identities.copy", "identities.attachCombination",
  "identities.derive", "identities.deriveCatalog", "identities.remove", "identities.userTags.set",
] as const;
