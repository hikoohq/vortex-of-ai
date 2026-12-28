import type { MarketRevocation } from "./market-model.js";

/** Structural view of the existing Path install contract. The panel needs no plugin/runtime dependency. */
import { clampReasoningEffort, matchNormalizedModelKey, normalizeModelKey } from "./model-effort-model.js";

export interface MarketPin { id: string; version: string; commit: string }
export interface MarketRelease { id: string; version: string; commit_sha: string; content_sha256: string; revocation?: MarketRevocation }
export type MarketProtocol = "openai-responses" | "anthropic-messages" | "openai-chat";
export type MarketAuthMode = "api-key" | "subscription" | "none";
export interface MarketFallbackPolicy { mode?: "prompt" | "auto"; maxWaitHours?: number }
export interface MarketIdentityHintView { name?: string; harness?: string; model?: string; reasoningEffort?: string }
export type MarketIdentitySupplyChoice = { mode: "gateway"; gatewayId: string } | { mode: "native" } | { mode: "account"; accountId: string };
export type MarketIdentityModelChoice = { mode: "explicit"; model: string } | { mode: "engine-default" };
export type MarketTemplateIdentityBindingChoice =
  | { mode: "use-existing"; localId: string }
  | { mode: "new-bind"; harnessId: string; supply?: MarketIdentitySupplyChoice; modelChoice?: MarketIdentityModelChoice; reasoningEffortChoice?: string | null }
  | { mode: "pending" }
  | { mode: "omit" }
  | { mode: "install-new" };
export interface MarketIdentityOptions {
  model?: string; reasoningEffort?: string; login?: "harness" | "identity"; gatewayId?: string | null;
  supply?: MarketIdentitySupplyChoice | null; modelChoice?: MarketIdentityModelChoice | null; reasoningEffortChoice?: string | null;
}
export interface MarketLocalReadyIdentityOption {
  localId: string; name: string; harnessId: string; targetId?: string; gatewayId?: string; gatewayName?: string;
  model?: string; reasoningEffort?: string; marketId?: string;
}
export interface MarketLocalRouteModelOption { id: string; label?: string; supportedEfforts?: string[] }
export interface MarketLocalReadyRouteOption {
  routeKey: string; harnessId: string; harnessName: string; targetId?: string; supply: MarketIdentitySupplyChoice;
  gatewayName?: string; canOverrideModel: boolean; engineEfforts?: string[]; models: MarketLocalRouteModelOption[];
}
export type MarketIdentityMatchTier = "same-origin" | "same-model-exact" | "same-model-diff" | "other-ready";
export type MarketSeatUpgradeDiff = "new" | "updated" | "unchanged" | "previously-omitted";
export interface MarketIdentityCandidateRank { localId: string; tier: MarketIdentityMatchTier; sameEngine: boolean; exactEffortMatch: boolean; recommendedEffort?: string }
export interface MarketRouteDefaultSuggestion { routeKey: string; model?: string; reasoningEffort?: string; effortClamped?: boolean; recommendedEffort?: string; sameModel: boolean }
export interface MarketSeatIdentityEntry {
  depMarketId: string; templateIdentityId: string; name: string; role: "primary" | "fallback"; position: number;
  hint?: MarketIdentityHintView; upgradeDiff?: MarketSeatUpgradeDiff;
  effectiveChoice: MarketTemplateIdentityBindingChoice; boundLocalId?: string;
}
export interface MarketSeatIdentityChain {
  seatKey: string; seatName: string; seatRole?: string; fallbackPolicy?: MarketFallbackPolicy;
  entries: MarketSeatIdentityEntry[]; effectivePrimary?: string; effectiveFallbacks: string[];
  allOmitted: boolean; promotedFromFallback?: string;
}
export interface MarketIdentitySelectionPlan {
  isUpgrade: boolean;
  localReadyIdentities: MarketLocalReadyIdentityOption[];
  localReadyRoutes: MarketLocalReadyRouteOption[];
  identities: Array<{
    depMarketId: string; templateIdentityId: string; name: string; usedBySeats: string[];
    hint?: MarketIdentityHintView; upgradeDiff?: MarketSeatUpgradeDiff;
    rankedLocalIdentities: MarketIdentityCandidateRank[]; defaultNewBind?: MarketRouteDefaultSuggestion;
    effectiveChoice: MarketTemplateIdentityBindingChoice; userSelected: boolean;
    lockedHistorical?: { localId: string; kind: "reused-existing" | "adopted-copy" };
  }>;
  seats: MarketSeatIdentityChain[];
}
export interface MarketSecretaryGovernance { approvalMode?: "manual" | "auto-routine" | "auto-all"; permissionMode?: "read-only" | "edits" | "full-access"; permissions?: { workspaceAndRepos?: boolean; groupOperations?: boolean; channelsAndPlugins?: boolean } }
export interface MarketProviderOptions { protocol?: MarketProtocol; upstreamUrl?: string; authMode?: MarketAuthMode; subscriptionTarget?: string; defaultModel?: string; apiKey?: string }
export type MarketMergeChoice = "keep-local" | "use-upstream";
export type MarketMergeFieldKind = "upstream" | "local" | "conflict" | "historical-drift";
export type MarketMergeStatus = "install" | "up-to-date" | "fast-forward" | "three-way" | "conflicts";
export interface MarketMergeFieldItem { id: string; path: string; kind: MarketMergeFieldKind; base: unknown; local: unknown; upstream: unknown; defaultChoice: MarketMergeChoice | null }
export interface MarketUpgradeItem { packageId: string; type: string; name: string; localId: string; baseVersion?: string; targetVersion: string; status: MarketMergeStatus | "skipped"; fields: MarketMergeFieldItem[] }
export interface MarketOptions {
  harnesses?: Record<string, string>; localIds?: Record<string, string>; identities?: Record<string, MarketIdentityOptions>;
  secretaries?: Record<string, { applyRecommendedGovernance?: boolean }>; groups?: Record<string, { applyRecommendedPermissions?: boolean }>;
  workspace?: string; providers?: Record<string, MarketProviderOptions>;
  routes?: Record<string, Record<string, Record<string, string>>>; confirmations?: string[]; keepExisting?: string[];
  choices?: Record<string, Record<string, MarketMergeChoice>>;
  identityBindings?: Record<string, MarketTemplateIdentityBindingChoice | null>;
}
export interface MarketEffectiveOptions { workspace?: string; providers?: Record<string, Omit<MarketProviderOptions, "apiKey">>; routes?: MarketOptions["routes"] }
export interface MarketTarget { kind: string; id: string }
export interface MarketPluginRelease {
  pluginId: string; version: string; target: string; archiveSha256: string; publisherFingerprint?: string;
  activeVersion?: string; activeTarget?: string; activeSha256?: string;
  action?: "install" | "upgrade" | "reinstall" | "downgrade-blocked"; signatureValid: boolean; targetCompatible: boolean;
}
export interface MarketBrowserProfileNotice {
  localId: string; status: "reused-same-origin" | "auto-isolated" | "collision-confirm-required" | "reused-confirmed";
  suggestedLocalId?: string; collidedLocalId?: string; priorMarketId?: string;
}
export interface MarketGroupTemplateSource {
  description?: string; leadMemberId?: string; rules?: string; sharedTools?: { kind: string; id: string }[];
  fallback?: MarketFallbackPolicy; patrol?: { enabled?: boolean; memberId?: string; intervalMinutes?: number };
  idleWatch?: { mode?: string; lanes?: { id: string; name?: string; memberIds: string[] }[] }; orgChart?: unknown; applyRecommendedPermissions?: boolean;
  members: {
    id: string; name: string; overrideName?: string; resolvedName?: string; role?: string; identity?: string;
    identityHint?: MarketIdentityHintView; fallbackIdentities?: string[]; fallbackIdentityHints?: Record<string, MarketIdentityHintView>;
    harness?: string; instructions?: string; tools?: { kind: string; id: string }[]; permissionMode?: "read-only" | "edits" | "full-access";
  }[];
}
export interface MarketIdentityTemplateSource { description?: string; avatar?: string; systemPrompt?: string; tools?: { kind: string; id: string }[] }
export interface MarketSkillSource { description?: string; body?: string; files?: string[] }
export interface MarketMcpSource { description?: string; transport?: string; command?: string; args?: string[]; url?: string; envKeys?: string[]; headerKeys?: string[] }
export interface MarketProviderSource {
  description?: string; supportedProtocols?: string[]; defaultUpstreamUrl?: string; defaultAuthMode?: string; defaultModel?: string;
  capabilities?: { listModels?: boolean; queryQuota?: boolean; classifyError?: boolean };
}
export interface MarketPackage extends MarketPin {
  name: string; type: string; content_sha256: string; dependency_lock: MarketRelease[];
  source?: "official" | "community"; ownerGithub?: string; summary?: string; targets: MarketTarget[]; publishedPurpose?: string;
  secretarySource?: {
    name?: string; resolvedName?: string; description?: string; avatar?: string; soul?: string; memory?: string;
    identity?: string; identityHint?: MarketIdentityHintView; fallback?: MarketFallbackPolicy;
    fallbackIdentities?: string[]; fallbackIdentityHints?: Record<string, MarketIdentityHintView>;
    dispatchOnly?: boolean; patrolIntervalMinutes?: number; recommendedGovernance?: MarketSecretaryGovernance; applyRecommendedGovernance?: boolean;
  };
  groupSource?: MarketGroupTemplateSource; identitySource?: MarketIdentityTemplateSource;
  skillSource?: MarketSkillSource; mcpSource?: MarketMcpSource; providerSource?: MarketProviderSource;
  browserProfile?: MarketBrowserProfileNotice; requiresWorkspace?: boolean; requiresAuthorization?: boolean;
  pluginRelease?: MarketPluginRelease;
  communityPluginRelease?: {
    ownerGithub: string; ownerGithubId: string; sourceRepo: string; sourceCommit: string; buildMode: string;
    catalogPublisherSpkiSha256: string; localPinnedSpkiSha256: string | null;
    localTrustStatus: "untrusted" | "trusted" | "key-rotated"; isolationSupport: "enforced" | "unsupported";
    revocationStatus: "clear" | MarketRevocation["severity"]; revocationReason?: string; fixedVersion?: string;
    adoptable: boolean; egressHosts: string[]; declaredCapabilities: string[]; declaredRuntimeTarget?: string; trustIntent: boolean;
  };
  identity?: MarketIdentityOptions & { login: "harness" | "identity"; protocol?: MarketProtocol; loginModes: ("harness" | "identity")[]; canOverrideModel: boolean; reasoningEfforts?: string[] };
  provider?: { supportedProtocols: MarketProtocol[]; defaultProtocol: MarketProtocol; defaultUpstreamUrl?: string; defaultAuthMode: MarketAuthMode; authModes: MarketAuthMode[]; subscriptionTargets: { id: string; name: string }[] };
  tiers?: { id: string; name: string; protocol: MarketProtocol; routes: { provider: string; model: string }[] }[];
  skillInstances?: readonly { localId: string; base: { version: string } }[];
  mcpInstances?: readonly { localId: string; base: { version: string } }[];
  identityInstances?: readonly { localId: string; base: { version: string } }[];
  templateInstances?: readonly { localId: string; resourceType: string; base: { version: string } }[];
  skillUpgrade?: string; mcpUpgrade?: string; identityUpgrade?: string; templateUpgrade?: string;
}
export interface MarketGateway { id: string; name: string; protocol?: MarketProtocol; entryKind?: "provider" | "group" | "external"; authMode: MarketAuthMode; authorized: boolean }
interface HarnessChoice { id: string; name: string; targetId: string }
export interface MarketChange {
  packageId: string; target: MarketTarget; action: "create" | "reuse" | "replace";
  fields: { path: string; before?: unknown; after?: unknown }[];
  confirmationId?: string; confirmed: boolean; canKeepExisting?: boolean; suggestedLocalId?: string; collision?: true;
  danglingCombinations?: readonly { id: string; name: string }[];
}
interface MarketIssue { code: string; message: string; packageId?: string; field?: string }
export interface MarketPreview<P extends MarketPackage = MarketPackage> {
  pin: MarketPin; catalog_revision: number; previewId: string; ready: boolean;
  packages: P[]; target: P; gateways: MarketGateway[]; changes: MarketChange[];
  harnesses: { key: string; packageId: string; targetId: string; harnessId?: string; matches: HarnessChoice[]; alternatives: HarnessChoice[] }[];
  reviews: { confirmationId: string; packageId: string; kind?: string; label: string; value: string; confirmed: boolean }[];
  issues: MarketIssue[]; effectiveOptions?: MarketEffectiveOptions; upgrades?: MarketUpgradeItem[];
  seatIdentityPlan?: MarketIdentitySelectionPlan;
}
export type MarketPreviewRequest = MarketPin & { options?: MarketOptions };
export type MarketInstallRequest = MarketPreviewRequest & { previewId: string };
export type MarketInstallResult<P extends MarketPackage = MarketPackage> = { ok: true; target: P; packages: P[] } | { ok: false; error: MarketIssue };
export interface MarketInstaller<P extends MarketPackage = MarketPackage> {
  preview(request: MarketPreviewRequest): Promise<MarketPreview<P>>;
  install(request: MarketInstallRequest): Promise<MarketInstallResult<P>>;
}

export function sameMarketPin(a: MarketPin, b: MarketPin): boolean {
  return a.id === b.id && a.version === b.version && a.commit === b.commit;
}

export const clampMarketReasoningEffort = clampReasoningEffort;

export function matchMarketModelScore(actual: string | undefined, expected: string | undefined): 0 | 1 | 2 {
  const key = normalizeModelKey(expected);
  return key ? matchNormalizedModelKey(key, actual) : 0;
}

export function buildNewBindChoiceForRoute(
  route: MarketLocalReadyRouteOption,
  hint?: MarketIdentityHintView,
  preferredModel?: string,
  preferredEffort?: string | null,
): Extract<MarketTemplateIdentityBindingChoice, { mode: "new-bind" }> {
  let modelOpt: MarketLocalRouteModelOption | undefined;
  let modelChoice: MarketIdentityModelChoice | undefined;
  if (route.canOverrideModel) {
    const wanted = preferredModel?.trim();
    if (wanted) {
      modelOpt = route.models.find((m) => m.id === wanted) ?? route.models.find((m) => matchMarketModelScore(m.id, wanted) > 0);
      modelChoice = { mode: "explicit", model: modelOpt?.id ?? wanted };
    } else if (route.models.length > 0) {
      const matched = [...route.models].map((m) => ({ m, score: matchMarketModelScore(m.id, hint?.model) })).sort((a, b) => b.score - a.score)[0];
      modelOpt = matched && matched.score > 0 ? matched.m : route.models[0];
      modelChoice = { mode: "explicit", model: modelOpt.id };
    } else {
      modelChoice = { mode: "engine-default" };
    }
  }
  const supported = modelOpt ? modelOpt.supportedEfforts : route.engineEfforts;
  const requestedEffort = preferredEffort === null ? undefined : (preferredEffort ?? hint?.reasoningEffort);
  const clamped = clampMarketReasoningEffort(requestedEffort, supported);
  const reasoningEffortChoice = supported !== undefined && supported.length === 0 ? null : (clamped.value ?? (preferredEffort === null ? null : undefined));
  return {
    mode: "new-bind", harnessId: route.harnessId, supply: route.supply,
    ...(modelChoice ? { modelChoice } : {}),
    ...(reasoningEffortChoice !== undefined ? { reasoningEffortChoice } : {}),
  };
}

export function buildQuickModeBindings(
  plan: MarketIdentitySelectionPlan,
  mode: "all" | "local-only",
): Record<string, MarketTemplateIdentityBindingChoice> {
  const out: Record<string, MarketTemplateIdentityBindingChoice> = {};
  if (mode === "all") {
    for (const item of plan.identities) {
      if (item.effectiveChoice.mode !== "omit") out[item.depMarketId] = item.effectiveChoice;
      else {
        const best = item.rankedLocalIdentities.find((r) => r.tier === "same-origin" || r.tier === "same-model-exact");
        out[item.depMarketId] = best ? { mode: "use-existing", localId: best.localId } : { mode: "pending" };
      }
    }
    return out;
  }
  const claimed = new Set(plan.identities.map((i) => i.effectiveChoice.mode === "use-existing" ? i.effectiveChoice.localId : "").filter(Boolean));
  for (const item of plan.identities) {
    if (item.effectiveChoice.mode === "use-existing" || item.effectiveChoice.mode === "new-bind") out[item.depMarketId] = item.effectiveChoice;
    else {
      const matched = item.rankedLocalIdentities.find((r) => r.tier === "same-origin" || r.tier === "same-model-exact" || (r.tier === "same-model-diff" && !claimed.has(r.localId)));
      out[item.depMarketId] = matched ? { mode: "use-existing", localId: matched.localId } : { mode: "omit" };
    }
  }
  return out;
}

export function isDanglingChangeConfirmed(
  change: MarketChange,
  reviews: readonly Pick<MarketPreview["reviews"][number], "confirmationId" | "confirmed">[],
): boolean {
  if (!change.confirmationId || !change.confirmed) return false;
  const matched = reviews.find((r) => r.confirmationId === change.confirmationId);
  return matched ? matched.confirmed : true;
}

export function partitionMarketConfirmations<R extends Pick<MarketPreview["reviews"][number], "confirmationId" | "confirmed">>(
  reviews: readonly R[], changes: readonly MarketChange[],
) {
  const danglingChanges = changes.filter((c) => c.action === "create" && Boolean(c.danglingCombinations?.length));
  const danglingIds = new Set(danglingChanges.map((c) => c.confirmationId).filter((id): id is string => Boolean(id)));
  return {
    danglingChanges,
    unconfirmedDanglingChanges: danglingChanges.filter((c) => !isDanglingChangeConfirmed(c, reviews)),
    unconfirmedSecurityReviews: reviews.filter((r) => !r.confirmed && !danglingIds.has(r.confirmationId)),
  };
}

export interface MarketSecretaryIdentityConflictState {
  readonly packageId: string;
  readonly field: MarketMergeFieldItem;
  readonly localId: string;
  readonly upstreamId: string;
  readonly choice: MarketMergeChoice | null;
  readonly resolvedLocalId: string | null;
}

export function resolveSecretaryIdentityConflictState(
  preview: Pick<MarketPreview, "target" | "upgrades"> | undefined,
  options: Pick<MarketOptions, "choices"> | undefined,
): MarketSecretaryIdentityConflictState | null {
  if (!preview || preview.target.type !== "secretary_template") return null;
  const upgrade = preview.upgrades?.find(
    (item) => item.packageId === preview.target.id && item.type === "secretary_template",
  );
  if (!upgrade) return null;
  const field = upgrade.fields.find((entry) => entry.kind === "conflict" && entry.path === "identity");
  if (!field) return null;
  const localId = typeof field.local === "string" ? field.local.trim() : "";
  const upstreamId = typeof field.upstream === "string" ? field.upstream.trim() : "";
  const choice = options?.choices?.[upgrade.packageId]?.[field.id] ?? field.defaultChoice ?? null;
  const resolvedLocalId =
    choice === "keep-local" ? (localId || null) : choice === "use-upstream" ? (upstreamId || null) : null;
  return {
    packageId: upgrade.packageId,
    field,
    localId,
    upstreamId,
    choice,
    resolvedLocalId,
  };
}

export function prunePackageFieldChoice(
  choices: MarketOptions["choices"],
  packageId: string,
  fieldId: string,
): MarketOptions["choices"] {
  const pkgChoices = choices?.[packageId];
  if (!pkgChoices || !Object.hasOwn(pkgChoices, fieldId)) return choices;
  const nextPkg = { ...pkgChoices };
  delete nextPkg[fieldId];
  const next = { ...choices };
  if (Object.keys(nextPkg).length > 0) next[packageId] = nextPkg;
  else delete next[packageId];
  return Object.keys(next).length > 0 ? next : undefined;
}
