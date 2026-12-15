import type { MarketProvenance } from "./market.js";
import type { GatewayProtocol, HarnessCapabilities, HarnessDefaults } from "./harness.js";

export const IDENTITY_PERMISSION_MODES = ["inherit", "read-only", "edits", "full-access"] as const;
export type IdentityPermissionMode = (typeof IDENTITY_PERMISSION_MODES)[number];

export function isIdentityPermissionMode(value: unknown): value is IdentityPermissionMode {
  return IDENTITY_PERMISSION_MODES.some(mode => mode === value);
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

export interface CoreIdentityItem extends HarnessDefaults {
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
  permissionMode?: IdentityPermissionMode;
  accountId?: string;
  accountPool?: boolean;
  tools?: Array<{ kind: "skill" | "mcp" | "combination"; id: string }>;
  tags?: string[];
  userTags: string[];
  fromMarket: boolean;
  marketCategories: string[];
  marketProvenance?: MarketProvenance;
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
  "modelOverride" | "contextWindowOverride" | "dispatchOnly" | "reasoningEfforts" | "permissionModes"> & {
  supportedModelProtocols: GatewayProtocol[];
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

export const IDENTITY_CORE_METHODS = [
  "identities.catalog", "identities.get", "identities.save", "identities.copy", "identities.attachCombination",
  "identities.derive", "identities.deriveCatalog", "identities.remove", "identities.userTags.set",
] as const;
