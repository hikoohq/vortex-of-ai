import type { MarketRevocation } from "./market-model.js";

/** Structural view of the existing Path install contract. The panel needs no plugin/runtime dependency. */
export interface MarketPin { id: string; version: string; commit: string }
export interface MarketRelease {
  id: string; version: string; commit_sha: string; content_sha256: string;
  revocation?: MarketRevocation;
}
export type MarketProtocol = "openai-responses" | "anthropic-messages" | "openai-chat";
export type MarketAuthMode = "api-key" | "subscription" | "none";
export interface MarketIdentityOptions { model?: string; reasoningEffort?: string; login?: "harness" | "identity"; gatewayId?: string | null; applyRecommendedPermission?: boolean }
export interface MarketSecretaryGovernance { approvalMode?: "manual" | "auto-routine" | "auto-all"; permissions?: { workspaceAndRepos?: boolean; groupOperations?: boolean; channelsAndPlugins?: boolean } }
export interface MarketProviderOptions {
  protocol?: MarketProtocol; upstreamUrl?: string; authMode?: MarketAuthMode;
  subscriptionTarget?: string; defaultModel?: string; apiKey?: string;
}
export interface MarketOptions {
  harnesses?: Record<string, string>; localIds?: Record<string, string>; identities?: Record<string, MarketIdentityOptions>;
  secretaries?: Record<string, { applyRecommendedGovernance?: boolean }>; workspace?: string; providers?: Record<string, MarketProviderOptions>;
  routes?: Record<string, Record<string, Record<string, string>>>; confirmations?: string[]; keepExisting?: string[];
}
export interface MarketEffectiveOptions {
  workspace?: string;
  providers?: Record<string, Omit<MarketProviderOptions, "apiKey">>;
  routes?: MarketOptions["routes"];
}
export interface MarketTarget { kind: string; id: string }
export interface MarketPluginRelease {
  pluginId: string; version: string; target: string; archiveSha256: string; publisherFingerprint?: string;
  activeVersion?: string; activeTarget?: string; activeSha256?: string;
  action?: "install" | "upgrade" | "reinstall" | "downgrade-blocked";
  signatureValid: boolean; targetCompatible: boolean;
}
export interface MarketBrowserProfileNotice {
  localId: string;
  status: "reused-same-origin" | "auto-isolated" | "collision-confirm-required" | "reused-confirmed";
  suggestedLocalId?: string;
  collidedLocalId?: string;
  priorMarketId?: string;
}
export interface MarketGroupTemplateSource {
  description?: string;
  leadMemberId?: string;
  rules?: string;
  sharedTools?: { kind: string; id: string }[];
  patrol?: { enabled?: boolean; memberId?: string; intervalMinutes?: number };
  idleWatch?: { mode?: string; lanes?: { id: string; name?: string; memberIds: string[] }[] };
  orgChart?: unknown;
  members: {
    id: string;
    name: string;
    overrideName?: string;
    resolvedName?: string;
    role?: string;
    identity?: string;
    harness?: string;
    instructions?: string;
    tools?: { kind: string; id: string }[];
  }[];
}
export interface MarketIdentityTemplateSource {
  description?: string;
  avatar?: string;
  systemPrompt?: string;
  tools?: { kind: string; id: string }[];
}
export interface MarketSkillSource {
  description?: string;
  body?: string;
  files?: string[];
}
export interface MarketMcpSource {
  description?: string;
  transport?: string;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
}
export interface MarketProviderSource {
  description?: string;
  supportedProtocols?: string[];
  defaultUpstreamUrl?: string;
  defaultAuthMode?: string;
  defaultModel?: string;
  capabilities?: { listModels?: boolean; queryQuota?: boolean; classifyError?: boolean };
}
export interface MarketPackage extends MarketPin {
  name: string; type: string; content_sha256: string; dependency_lock: MarketRelease[];
  targets: MarketTarget[];
  publishedPurpose?: string;
  secretarySource?: { name?: string; resolvedName?: string; description?: string; avatar?: string; soul?: string; memory?: string; dispatchOnly?: boolean; patrolIntervalMinutes?: number; recommendedGovernance?: MarketSecretaryGovernance; applyRecommendedGovernance?: boolean };
  groupSource?: MarketGroupTemplateSource;
  identitySource?: MarketIdentityTemplateSource;
  skillSource?: MarketSkillSource;
  mcpSource?: MarketMcpSource;
  providerSource?: MarketProviderSource;
  browserProfile?: MarketBrowserProfileNotice;
  requiresWorkspace?: boolean; requiresAuthorization?: boolean;
  pluginRelease?: MarketPluginRelease;
  communityPluginRelease?: {
    ownerGithub: string; ownerGithubId: string; sourceRepo: string; sourceCommit: string; buildMode: string;
    catalogPublisherSpkiSha256: string; localPinnedSpkiSha256: string | null;
    localTrustStatus: "untrusted" | "trusted" | "key-rotated"; isolationSupport: "enforced" | "unsupported";
    revocationStatus: "clear" | MarketRevocation["severity"]; revocationReason?: string; fixedVersion?: string;
    adoptable: boolean; egressHosts: string[]; declaredCapabilities: string[];
    declaredRuntimeTarget?: string; trustIntent: boolean;
  };
  identity?: MarketIdentityOptions & { login: "harness" | "identity"; protocol?: MarketProtocol; loginModes: ("harness" | "identity")[]; canOverrideModel: boolean; reasoningEfforts?: string[]; recommendedPermissionMode?: "read-only" | "edits" | "full-access" };
  provider?: {
    supportedProtocols: MarketProtocol[]; defaultProtocol: MarketProtocol; defaultUpstreamUrl?: string;
    defaultAuthMode: MarketAuthMode; authModes: MarketAuthMode[]; subscriptionTargets: { id: string; name: string }[];
  };
  tiers?: { id: string; name: string; protocol: MarketProtocol; routes: { provider: string; model: string }[] }[];
  skillInstances?: readonly { localId: string; base: { version: string } }[];
  mcpInstances?: readonly { localId: string; base: { version: string } }[];
  identityInstances?: readonly { localId: string; base: { version: string } }[];
  templateInstances?: readonly { localId: string; resourceType: string; base: { version: string } }[];
  skillUpgrade?: string;
  mcpUpgrade?: string;
  identityUpgrade?: string;
  templateUpgrade?: string;
}
export interface MarketGateway {
  id: string; name: string; protocol?: MarketProtocol; entryKind?: "provider" | "group" | "external"; authMode: MarketAuthMode; authorized: boolean;
}
interface HarnessChoice { id: string; name: string; targetId: string }
export interface MarketChange {
  packageId: string; target: MarketTarget; action: "create" | "reuse" | "replace";
  fields: { path: string; before?: unknown; after?: unknown }[];
  confirmationId?: string; confirmed: boolean;
  canKeepExisting?: boolean; suggestedLocalId?: string;
}
interface MarketIssue { code: string; message: string; packageId?: string }
export interface MarketPreview<P extends MarketPackage = MarketPackage> {
  pin: MarketPin; catalog_revision: number; previewId: string; ready: boolean;
  packages: P[]; target: P; gateways: MarketGateway[]; changes: MarketChange[];
  harnesses: { key: string; packageId: string; targetId: string; harnessId?: string; matches: HarnessChoice[]; alternatives: HarnessChoice[] }[];
  reviews: { confirmationId: string; packageId: string; label: string; value: string; confirmed: boolean }[];
  issues: MarketIssue[]; effectiveOptions?: MarketEffectiveOptions;
}
export type MarketPreviewRequest = MarketPin & { options?: MarketOptions };
export type MarketInstallRequest = MarketPreviewRequest & { previewId: string };
export type MarketInstallResult<P extends MarketPackage = MarketPackage> =
  | { ok: true; target: P; packages: P[] } | { ok: false; error: MarketIssue };
export interface MarketInstaller<P extends MarketPackage = MarketPackage> {
  preview(request: MarketPreviewRequest): Promise<MarketPreview<P>>;
  install(request: MarketInstallRequest): Promise<MarketInstallResult<P>>;
}

export function sameMarketPin(a: MarketPin, b: MarketPin): boolean {
  return a.id === b.id && a.version === b.version && a.commit === b.commit;
}
