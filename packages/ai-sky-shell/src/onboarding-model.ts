import {
  classifyHarnessInstallSource,
  isValidHikooId,
  registeredHarnessDisplayNames,
  sanitizeHarnessInstallLabel,
  stripLegacyHarnessDisplaySuffix,
  type HarnessInstallationCapabilityOverride,
  type OnboardingAction,
  type ShellBookmarkPageId,
  type ShellFocusPayload,
} from "@hikoo-core/ai-law-contracts";

export const SKY_ONBOARDING_STORAGE_KEY = "hikoo.guide.sky-shell" as const;

export interface StoredOnboardingState {
  collapsed?: boolean;
  dismissed?: boolean;
  completed?: boolean;
  suppressAutoOpen?: boolean;
  version?: number;
}

export type OnboardingStepId = 1 | 2;

export function parseStoredOnboardingState(raw: string | null | undefined): StoredOnboardingState {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const { collapsed, dismissed, completed, suppressAutoOpen, version } = parsed as Record<string, unknown>;
    return {
      ...(typeof collapsed === "boolean" && { collapsed }),
      ...(typeof dismissed === "boolean" && { dismissed }),
      ...(typeof completed === "boolean" && { completed }),
      ...(typeof suppressAutoOpen === "boolean" && { suppressAutoOpen }),
      ...(typeof version === "number" && Number.isSafeInteger(version) && { version }),
    };
  } catch {
    return {};
  }
}

export function serializeOnboardingState(state: StoredOnboardingState): string {
  return JSON.stringify(state);
}

export function shouldAutoOpenOnboarding({ loaded, trustedHarnessCount, gatewayCount, stored }: {
  loaded: boolean;
  trustedHarnessCount: number;
  gatewayCount: number;
  stored: StoredOnboardingState;
}): boolean {
  return loaded && trustedHarnessCount === 0 && gatewayCount === 0 && stored.suppressAutoOpen !== true;
}

export function resolveInitialOnboardingStep(trustedHarnessCount: number): OnboardingStepId {
  return trustedHarnessCount > 0 ? 2 : 1;
}

export type OnboardingHarnessStatus = "trusted" | "pending" | "changed" | "unregistered";

export interface OnboardingHarnessLike {
  id: string;
  name: string;
  label?: string;
  targetId: string;
  entryPath: string;
  resolvedEntry?: string;
  previousResolvedEntry?: string;
  previousTargetId?: string;
  available: boolean;
  granted: boolean;
  approvalState?: "granted" | "pending" | "changed";
  quota?: { errorKind?: string | null } | null;
  capabilities?: HarnessInstallationCapabilityOverride;
}

export interface OnboardingDiscoveredLike {
  targetId: string;
  displayName: string;
  kind: "cli" | "desktop";
  entryPath: string;
  resolvedEntry?: string;
  version?: string | null;
  configDir?: string | null;
  capabilities?: HarnessInstallationCapabilityOverride;
  available: boolean;
  registeredId: string | null;
}

export interface OnboardingCandidateItem {
  key: string;
  targetId: string;
  displayName: string;
  kind?: "cli" | "desktop";
  version: string | null;
  entryPath: string;
  expectedResolvedEntry: string;
  previousResolvedEntry?: string;
  previousTargetId?: string;
  registeredId: string | null;
  status: OnboardingHarnessStatus;
  needsTrustAction: boolean;
  defaultChecked: boolean;
  launchUnavailable?: true;
}

export function normalizeComparablePath(input: string): string {
  const path = input.trim();
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) {
    const root = path.match(/^[a-z]:[\\/]/i)?.[0];
    const trimmed = path.replace(/[\\/]+$/, "");
    return root && trimmed === root.slice(0, -1) ? root : trimmed;
  }
  return path.replace(/\/+$/, "") || (path.startsWith("/") ? "/" : "");
}

function harnessPathKey(targetId: string, path: string): string {
  return targetId + ":" + normalizeComparablePath(path);
}

function pathsMatch(actualResolvedEntry: string, expectedResolvedEntry: string): boolean {
  const comparablePath = normalizeComparablePath(actualResolvedEntry);
  // Trailing whitespace can be part of a real filename.
  const sameWhitespace = actualResolvedEntry === expectedResolvedEntry ||
    (actualResolvedEntry === actualResolvedEntry.trimEnd() && expectedResolvedEntry === expectedResolvedEntry.trimEnd());
  return Boolean(comparablePath) && comparablePath === normalizeComparablePath(expectedResolvedEntry) && sameWhitespace;
}

function semverParts(version: string | null): string[] | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i
    .exec(version?.trim() ?? "");
  if (!match) return;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some(part => /^0\d+$/.test(part))) return;
  return [...match.slice(1, 4), ...prerelease];
}

function compareSemver(a: string[] | undefined, b: string[] | undefined): number {
  if (!a || !b) return Number(Boolean(a)) - Number(Boolean(b));
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const numericA = /^\d+$/.test(a[i]), numericB = /^\d+$/.test(b[i]);
    if (numericA !== numericB) return numericA ? -1 : 1;
    if (numericA && a[i].length !== b[i].length) return a[i].length - b[i].length;
    return a[i] > b[i] ? 1 : -1;
  }
  if (a.length === 3 || b.length === 3) return b.length - a.length;
  return a.length - b.length;
}

function desktopOnly(capabilities?: HarnessInstallationCapabilityOverride): boolean {
  return capabilities?.openTui === false && capabilities.openDesktop === true;
}

function launchUnavailable(capabilities?: HarnessInstallationCapabilityOverride): boolean {
  return capabilities?.openTui === false && capabilities.openDesktop === false;
}

export function mergeOnboardingCandidates(
  harnesses: readonly OnboardingHarnessLike[],
  discovered: readonly OnboardingDiscoveredLike[],
): OnboardingCandidateItem[] {
  const byId = new Map(harnesses.map((harness) => [harness.id, harness]));
  const registeredNames = registeredHarnessDisplayNames(harnesses);
  const byPath = new Map<string, OnboardingHarnessLike>();
  for (const harness of harnesses) {
    const pathKey = harnessPathKey(harness.targetId, harness.resolvedEntry || harness.entryPath);
    const previous = byPath.get(pathKey);
    if (!previous || (harness.available && (!previous.available || harness.granted))) byPath.set(pathKey, harness);
  }

  const candidates: OnboardingCandidateItem[] = [];
  const defaults = new Map<string, { item: OnboardingCandidateItem; version?: string[]; standaloneCli: boolean }>();
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  function addCandidate(targetId: string, displayName: string, registered?: OnboardingHarnessLike, found?: OnboardingDiscoveredLike) {
    const entryPath = registered?.entryPath || found?.entryPath || "";
    const expectedResolvedEntry = (registered?.available && registered.resolvedEntry) ||
      found?.resolvedEntry || entryPath;
    if (!normalizeComparablePath(expectedResolvedEntry)) return;
    const registeredId = registered?.id ?? found?.registeredId ?? null;
    const pathKey = harnessPathKey(targetId, expectedResolvedEntry);
    const discoveredPathKey = found ? harnessPathKey(targetId, found.resolvedEntry || found.entryPath) : pathKey;
    const duplicate = seenPaths.has(pathKey) || seenPaths.has(discoveredPathKey) || (registeredId && seenIds.has(registeredId));
    seenPaths.add(pathKey);
    seenPaths.add(discoveredPathKey);
    if (registeredId) seenIds.add(registeredId);
    if (duplicate) return;

    const status: OnboardingHarnessStatus = registered?.available && registered.granted ? "trusted"
      : registered?.approvalState === "changed" ? "changed"
        : registeredId ? "pending" : "unregistered";
    const previousResolvedEntry = status === "changed" && registered?.previousResolvedEntry?.trim()
      ? registered.previousResolvedEntry.trim() : undefined;
    const previousTargetId = status === "changed" && registered?.previousTargetId?.trim()
      ? registered.previousTargetId.trim() : undefined;
    const discoveredExactMatch = Boolean(
      found && pathsMatch(expectedResolvedEntry, found.resolvedEntry || found.entryPath),
    );
    const capabilities = found?.capabilities ?? registered?.capabilities;
    const kind = desktopOnly(capabilities) ? "desktop" : found?.kind;
    const item: OnboardingCandidateItem = {
      key: registeredId ? "harness:" + registeredId : pathKey,
      targetId,
      displayName: (registered && registeredNames.get(registered.id)) || registered?.label || registered?.name || displayName,
      ...(kind && { kind }),
      version: found?.version ?? null,
      entryPath,
      expectedResolvedEntry,
      ...(previousResolvedEntry && { previousResolvedEntry }),
      ...(previousTargetId && { previousTargetId }),
      registeredId,
      status,
      needsTrustAction: status !== "trusted",
      defaultChecked: false,
      ...(launchUnavailable(capabilities) && { launchUnavailable: true }),
    };
    candidates.push(item);
    if (!found || !discoveredExactMatch || status === "trusted" || status === "changed" || item.launchUnavailable) return;
    const configDir = normalizeComparablePath(found.configDir ?? "");
    const configKey = /^(?:[a-z]:[\\/]|\\\\)/i.test(configDir) ? configDir.replace(/\\/g, "/").toLowerCase() : configDir;
    const group = `${targetId}\0${configKey}`;
    const preferred = defaults.get(group);
    const version = semverParts(item.version);
    const standaloneCli = kind === "cli" && classifyHarnessInstallSource(found.entryPath, found.resolvedEntry).originKind === "cli";
    if (!preferred || (compareSemver(version, preferred.version) || Number(standaloneCli) - Number(preferred.standaloneCli) ||
        Number(status === "pending") - Number(preferred.item.status === "pending")) > 0) {
      defaults.set(group, { item, version, standaloneCli });
    }
  }

  // If discovery reports an alias and a registered path, keep the registration.
  const available = discovered.filter((item) => item.available)
    .sort((a, b) => Number(Boolean(b.registeredId)) - Number(Boolean(a.registeredId)));
  for (const found of available) {
    const registered = found.registeredId
      ? byId.get(found.registeredId)
      : byPath.get(harnessPathKey(found.targetId, found.resolvedEntry || found.entryPath));
    addCandidate(found.targetId, found.displayName, registered?.targetId === found.targetId ? registered : undefined, found);
  }
  for (const harness of harnesses) {
    if (harness.available) addCandidate(harness.targetId, harness.name, harness);
  }
  for (const { item } of defaults.values()) item.defaultChecked = true;
  return candidates.sort((a, b) => Number(a.status === "trusted") - Number(b.status === "trusted"));
}

export interface OnboardingTrustInvoker {
  invoke<TResult = unknown>(method: string, params?: Record<string, unknown>): Promise<TResult>;
}

type OnboardingTrustItem = Pick<OnboardingCandidateItem, "key" | "targetId" | "displayName">;

export type OnboardingTrustItemOutcome =
  | (OnboardingTrustItem & { harnessId: string; status: "already-trusted" | "trusted" })
  | (OnboardingTrustItem & {
    harnessId?: string; status: "path-mismatch"; expectedResolvedEntry: string; actualResolvedEntry: string;
  })
  | (OnboardingTrustItem & { harnessId?: string; status: "failed"; error: string });

export interface OnboardingTrustBatchResult {
  outcomes: OnboardingTrustItemOutcome[];
  trustedHarnessIds: string[];
  succeededCount: number;
  skippedTrustedCount: number;
  mismatchCount: number;
  failedCount: number;
  recommendedHarnessId: string | null;
}

function isCli(targetId: string, kind?: string): boolean {
  return kind ? kind === "cli" : targetId.endsWith("-cli");
}

function extractPathMismatch(error: unknown): { actualResolvedEntry: string } | null {
  if (!error || typeof error !== "object") return null;
  const details = (error as { details?: Record<string, unknown> }).details;
  if (!details || details.code !== "HARNESS_PATH_MISMATCH") return null;
  return {
    actualResolvedEntry: typeof details.actualResolvedEntry === "string" ? details.actualResolvedEntry : "",
  };
}

async function trustHarness(
  invoker: OnboardingTrustInvoker,
  item: OnboardingCandidateItem,
): Promise<OnboardingTrustItemOutcome> {
  const { key, targetId, displayName, expectedResolvedEntry } = item;
  const outcome = { key, targetId, displayName };
  let harnessId = item.registeredId ?? undefined;
  if (harnessId && item.status === "trusted") return { ...outcome, harnessId, status: "already-trusted" };

  try {
    if (!harnessId) {
      const saved = await invoker.invoke<{
        id: string;
        available?: boolean;
        granted?: boolean;
        resolvedEntry?: string;
        targetId?: string;
      }>("harnesses.save", {
        targetId,
        entryPath: item.entryPath,
        label: sanitizeHarnessInstallLabel(stripLegacyHarnessDisplaySuffix(displayName)),
        create: true,
        confirm: true,
        expectedResolvedEntry,
        shareNativeAssets: true,
      });
      if (!isValidHikooId(saved?.id)) throw new Error("Harness registration did not return a valid ID.");
      harnessId = saved.id;
      if (saved.targetId !== undefined && saved.targetId !== targetId) {
        throw new Error("Harness target changed. Scan again before confirming.");
      }
      const actualResolvedEntry = saved.resolvedEntry ?? "";
      if (!pathsMatch(actualResolvedEntry, expectedResolvedEntry)) {
        return { ...outcome, harnessId, status: "path-mismatch", expectedResolvedEntry, actualResolvedEntry };
      }
      if (saved.available === false || saved.granted !== true) {
        throw new Error("Harness confirmation was not accepted.");
      }
      return { ...outcome, harnessId, status: "trusted" };
    }
    const preview = await invoker.invoke<{
      target?: { resolvedEntry?: string; targetId?: string };
      digest?: string;
      granted?: boolean;
    }>("harness.preview", { harnessId });
    const actualResolvedEntry = preview?.target?.resolvedEntry ?? "";
    if (!pathsMatch(actualResolvedEntry, expectedResolvedEntry)) {
      return { ...outcome, harnessId, status: "path-mismatch", expectedResolvedEntry, actualResolvedEntry };
    }
    if (preview.target?.targetId !== undefined && preview.target.targetId !== targetId) {
      throw new Error("Harness target changed. Scan again before confirming.");
    }
    if (preview.granted !== true) {
      const digest = preview.digest;
      if (!digest?.trim()) throw new Error("Harness preview did not return a confirmation digest.");
      const confirmed = await invoker.invoke<boolean>("harness.confirm", { harnessId, digest });
      if (confirmed !== true) throw new Error("Harness confirmation was not accepted.");
    }
    return { ...outcome, harnessId, status: "trusted" };
  } catch (error) {
    const mismatch = extractPathMismatch(error);
    if (mismatch) {
      return {
        ...outcome,
        harnessId,
        status: "path-mismatch",
        expectedResolvedEntry,
        actualResolvedEntry: mismatch.actualResolvedEntry,
      };
    }
    return { ...outcome, harnessId, status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function trustSelectedHarnesses(
  invoker: OnboardingTrustInvoker,
  selectedItems: readonly OnboardingCandidateItem[],
): Promise<OnboardingTrustBatchResult> {
  const outcomes: OnboardingTrustItemOutcome[] = [];
  const trustedIds = new Set<string>();
  let preferredCliId: string | undefined;
  let firstLaunchableId: string | undefined;
  let succeededCount = 0;
  let skippedTrustedCount = 0;
  let mismatchCount = 0;
  let failedCount = 0;
  for (const item of selectedItems) {
    const outcome = await trustHarness(invoker, item);
    outcomes.push(outcome);
    switch (outcome.status) {
      case "trusted":
      case "already-trusted":
        if (outcome.status === "trusted") succeededCount++;
        else skippedTrustedCount++;
        if (isValidHikooId(outcome.harnessId)) {
          trustedIds.add(outcome.harnessId);
          if (!item.launchUnavailable) {
            firstLaunchableId ??= outcome.harnessId;
            if (isCli(item.targetId, item.kind)) preferredCliId ??= outcome.harnessId;
          }
        }
        break;
      case "path-mismatch": mismatchCount++; break;
      case "failed": failedCount++; break;
    }
  }
  const trustedHarnessIds = [...trustedIds];
  return {
    outcomes, trustedHarnessIds, succeededCount, skippedTrustedCount, mismatchCount, failedCount,
    recommendedHarnessId: preferredCliId ?? firstLaunchableId ?? null,
  };
}

export interface OnboardingAdapterLike {
  targetId: string;
  displayName: string;
  kind?: string;
  installGuide?: { summary: string; installCommand?: string; downloadUrl?: string; steps: readonly string[] };
}

const FEATURED_CLI_TARGETS = ["claude-code-cli", "codex-cli", "opencode-cli", "gemini-cli"];
const MAX_FEATURED_INSTALL_GUIDES = 4;

export function pickFeaturedInstallGuideAdapters<T extends OnboardingAdapterLike>(
  adapters: readonly T[],
  limit = MAX_FEATURED_INSTALL_GUIDES,
): { featured: T[]; totalWithGuide: number; hasMore: boolean } {
  const rank = (adapter: T) => {
    const priority = FEATURED_CLI_TARGETS.indexOf(adapter.targetId);
    if (priority >= 0) return priority;
    return FEATURED_CLI_TARGETS.length + (isCli(adapter.targetId, adapter.kind) ? 0 : 1);
  };
  const withGuide = adapters.filter((adapter) => adapter.installGuide?.summary.trim())
    .sort((a, b) => rank(a) - rank(b) || a.displayName.localeCompare(b.displayName));
  const featured = withGuide.slice(0, Math.min(MAX_FEATURED_INSTALL_GUIDES, Math.max(0, limit)));
  return { featured, totalWithGuide: withGuide.length, hasMore: withGuide.length > featured.length };
}

export type OnboardingScenarioId = OnboardingAction;

export interface OnboardingScenarioTarget {
  pageId: ShellBookmarkPageId;
  focus?: Omit<ShellFocusPayload, "pageId">;
  requiresPluginInstall?: boolean;
  missingPluginPageId?: ShellBookmarkPageId;
}

export function pickPreferredTrustedHarnessId(
  harnesses: readonly OnboardingHarnessLike[],
  preferredId?: string | null,
): string | undefined {
  const trusted = harnesses.filter((harness) => harness.available && harness.granted && isValidHikooId(harness.id) && !launchUnavailable(harness.capabilities));
  const explicit = trusted.find((harness) => harness.id === preferredId);
  if (explicit) return explicit.id;
  const healthy = trusted.filter((harness) => harness.quota?.errorKind !== "auth");
  const pool = healthy.length > 0 ? healthy : trusted;
  return pool.find((harness) => !desktopOnly(harness.capabilities) && isCli(harness.targetId))?.id ?? pool[0]?.id;
}

export function resolveOnboardingSelectedHarnessId(
  harnesses: readonly OnboardingHarnessLike[],
  userSelectedId: string | null | undefined,
  batchRecommendedId?: string | null,
): string | null {
  return (
    pickPreferredTrustedHarnessId(harnesses, userSelectedId) ??
    (userSelectedId || null) ??
    (batchRecommendedId || null)
  );
}

export function buildOnboardingScenarioNavigation({ scenario, selectedHarnessId, cwd, installedPageIds }: {
  scenario: OnboardingScenarioId;
  selectedHarnessId?: string | null;
  cwd?: string | null;
  installedPageIds: ReadonlySet<string>;
}): OnboardingScenarioTarget {
  const focus = { action: scenario, ...(isValidHikooId(selectedHarnessId) && { selectedHarnessId }) };
  if (scenario === "write-code") {
    const pageId = "written-chat" as const;
    if (!installedPageIds.has(pageId)) {
      return { pageId: "market", focus: { tab: "installed" }, requiresPluginInstall: true, missingPluginPageId: pageId };
    }
    const safeCwd = cwd && cwd.length <= 1024 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(cwd) && cwd.trim();
    return {
      pageId,
      focus: { ...focus, section: "chat", tab: "cli-groups", ...(safeCwd && { cwd: safeCwd }) },
    };
  }
  const section = scenario === "browse-templates" ? "templates" : "secretary";
  const pageId = "written-" + section as "written-templates" | "written-secretary";
  if (!installedPageIds.has(pageId)) {
    return { pageId: "market", focus: { tab: "installed" }, requiresPluginInstall: true, missingPluginPageId: pageId };
  }
  return { pageId, focus: { ...focus, section } };
}
