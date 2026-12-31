export const UPDATE_CENTER_MARKET_CHANGED_EVENT = "shell.update.marketChanged" as const;

export interface BuildTrust {
  reason: "official" | "unpackaged" | "ephemeral-key" | "missing-key" | "third-party-key" | "macos-signature-untrusted";
  repositoryUrl: string;
  releasesUrl: string;
}

// Keep these in sync with scripts/release/release-catalog.mjs. Retired app codes use the main repository.
const appRepositories = new Map([
  ["sub-gateway", "gate-of-ai"], ["sub-skill-mcp", "hand-of-ai"], ["sub-identity", "path-of-ai"],
  ["sub-workspace", "library-of-ai"], ["sub-session", "echoes-of-ai"],
]);

export function buildTrustForApp(appCode: string, reason: BuildTrust["reason"]): BuildTrust {
  const repositoryUrl = "https://github.com/hikoohq/" + (appRepositories.get(appCode) ?? "hikoo");
  return { reason, repositoryUrl, releasesUrl: repositoryUrl + "/releases" };
}

export type UpdateCenterMarketManualReason =
  | "modified"
  | "needs-rebind"
  | "requires-confirmation"
  | "not-ready"
  | "preview-failed";

export interface UpdateCenterMarketItem {
  type: string;
  localId: string;
  marketId: string;
  name: string;
  currentVersion: string;
  targetVersion: string;
  targetCommit: string;
  modified: boolean;
  batchEligible: boolean;
  needsRebind?: boolean;
  previewId?: string;
  requiresManualReason?: UpdateCenterMarketManualReason;
}

export interface UpdateCenterMarketSnapshot {
  items: UpdateCenterMarketItem[];
  catalogUnavailable?: boolean;
  checkedAt?: string;
}

export interface UpdateCenterMarketSingleResult {
  ok: boolean;
  requiresManual?: boolean;
  reason?: UpdateCenterMarketManualReason;
  localId: string;
  marketId: string;
  type: string;
  version?: string;
  errorCode?: string;
  message?: string;
}

export interface UpdateCenterMarketBatchResult {
  updated: Array<{ localId: string; marketId: string; version: string }>;
  skippedModified: Array<{ localId: string; marketId: string }>;
  skippedManual: Array<{ localId: string; marketId: string; reason: UpdateCenterMarketManualReason }>;
  failed: Array<{ localId: string; marketId: string; errorCode?: string; message?: string }>;
}

type MarketUpgrade = {
  packageId?: string;
  localId?: string;
  status?: string;
  fields?: Array<{ kind?: string }>;
};

type InitialSelections = {
  identityBindings?: unknown[];
  identities?: unknown[];
  directSeats?: unknown[];
};

function hasUnresolvedSelections(selections?: InitialSelections): boolean {
  type Slot = { selected?: unknown };
  type SlotRow = { slot?: Slot } | null;
  type IdentityRow = { harness?: Slot; supply?: Slot; model?: Slot; reasoningEffort?: Slot } | null;
  const bindings = selections?.identityBindings as SlotRow[] | undefined;
  const seats = selections?.directSeats as SlotRow[] | undefined;
  const identities = selections?.identities as IdentityRow[] | undefined;
  return Boolean(bindings?.some(row => row?.slot?.selected == null) || seats?.some(row => row?.slot?.selected == null) ||
    identities?.some(row => row?.harness?.selected == null || row.supply?.selected == null || row.model?.selected == null ||
      (row.reasoningEffort && row.reasoningEffort.selected == null)));
}

function isModified(upgrade: MarketUpgrade): boolean {
  return upgrade.status === "three-way" || upgrade.status === "conflicts" ||
    Boolean(upgrade.fields?.some(({ kind }) => kind === "local" || kind === "conflict" || kind === "historical-drift"));
}

export function classifyMarketUpgradeSafety(
  copy: {
    type: string;
    localId: string;
    name?: string;
    needsRebind?: boolean;
    base: { id: string; version: string; commit: string };
    update: { id: string; version: string; commit: string };
  },
  preview?: {
    previewId?: string;
    ready?: boolean;
    packages?: Array<{
      requiresAuthorization?: boolean;
      requiresWorkspace?: boolean;
      communityPluginRelease?: { trustIntent?: unknown };
    }>;
    upgrades?: MarketUpgrade[];
    dependencies?: Array<{ requiresLocalConfirm?: boolean }>;
    initialSelections?: InitialSelections;
  },
): UpdateCenterMarketItem {
  const target = preview?.upgrades?.find(row => row.packageId === copy.update.id && row.localId === copy.localId);
  const modified = target !== undefined && isModified(target);
  let requiresManualReason: UpdateCenterMarketManualReason | undefined;
  if (modified) requiresManualReason = "modified";
  else if (copy.needsRebind) requiresManualReason = "needs-rebind";
  else if (!preview) requiresManualReason = "preview-failed";
  else if (preview.packages?.some(pkg => pkg.requiresAuthorization || pkg.requiresWorkspace || pkg.communityPluginRelease?.trustIntent) ||
    preview.dependencies?.some(dep => dep.requiresLocalConfirm) || hasUnresolvedSelections(preview.initialSelections) ||
    // Installing the target also applies its dependency plan.
    preview.upgrades?.some(row => row.packageId !== copy.update.id && isModified(row))) {
    requiresManualReason = "requires-confirmation";
  } else if (preview.ready !== true || target?.status !== "fast-forward") requiresManualReason = "not-ready";

  return {
    type: copy.type,
    localId: copy.localId,
    marketId: copy.update.id,
    name: copy.name ?? copy.localId,
    currentVersion: copy.base.version,
    targetVersion: copy.update.version,
    targetCommit: copy.update.commit,
    modified,
    batchEligible: requiresManualReason === undefined,
    ...(copy.needsRebind !== undefined && { needsRebind: copy.needsRebind }),
    ...(preview?.previewId !== undefined && { previewId: preview.previewId }),
    ...(requiresManualReason && { requiresManualReason }),
  };
}
