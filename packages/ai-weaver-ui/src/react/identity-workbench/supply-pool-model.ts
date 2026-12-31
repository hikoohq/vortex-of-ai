import {
  isLockedSupplyModelId,
  isNativeHarnessAccountId,
  nativeHarnessAccountId,
  normalizePoolThresholds,
  thresholdsEnabled,
  type HarnessAccountSummary,
  type HarnessSupplyPoolDocument,
  type IdentitySupplyConfig,
  type SoftHardThresholds,
  type SupplyIdentityOverride,
  type SupplyPoolCandidate,
  type SupplyPoolEntry,
  type SupplyPoolPolicy,
  type SupplyPoolResolveResult,
  type SupplyPoolStrategy,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import {
  formatHarnessAccountDisplayLabel,
  nativeHarnessAccountSlotLabel,
  nativeHarnessAccountSubtitle,
} from "../account-display.js";
import {
  extractGatewayModelCandidates,
  isGatewayCompatibleWithProtocols,
} from "../model-effort-model.js";
import { summarizeDisplayQuota, type QuotaDisplaySnapshot } from "../quota-components/types.js";
import { accountQuotaToDisplaySnapshot, quotaToDisplaySnapshot } from "./account-pool-view.js";
import type { EffectiveHarnessCapabilities, IdentityGatewaySummary } from "./model.js";

export interface SupplyThresholdDraft {
  soft: string;
  hard: string;
}

export type SupplyThresholdValidation =
  | { valid: true; value: SoftHardThresholds }
  | { valid: false; message: string; invalidField: "soft" | "hard" | "both" };

/**
 * Converts a stored percentage threshold into a blank-by-default text field value.
 * `0`, `undefined`, `null` represent disabled thresholds and render blank `""`
 * (never pre-filled with 20 or 5).
 */
export function formatThresholdDraftValue(value?: number | null): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  return String(value);
}

export function thresholdsToDraft(thresholds?: Partial<SoftHardThresholds> | null): SupplyThresholdDraft {
  return {
    soft: formatThresholdDraftValue(thresholds?.softThresholdPercent),
    hard: formatThresholdDraftValue(thresholds?.hardThresholdPercent),
  };
}

function parseSingleThresholdInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return null;
  return parsed;
}

/**
 * Validates soft/hard percentage drafts strictly enforcing `0 <= hard <= soft <= 100`.
 * Blank inputs normalize to `0` (disabled).
 */
export function validateThresholdDraft(draft: SupplyThresholdDraft): SupplyThresholdValidation {
  const soft = parseSingleThresholdInput(draft.soft);
  const hard = parseSingleThresholdInput(draft.hard);
  if (soft === null || hard === null) {
    return {
      valid: false,
      invalidField: soft === null && hard === null ? "both" : soft === null ? "soft" : "hard",
      message: tr("shared.supplyPool.errThresholdRange", "阈值必须为 0 至 100 之间的有限数字。"),
    };
  }
  if (hard > soft) {
    return {
      valid: false,
      invalidField: "both",
      message: tr(
        "shared.supplyPool.errHardExceedsSoft",
        "硬线（切换完毕阈值）不能高于软线（切换开始阈值）；若仅需硬线保护，请将软线设为不低于硬线的值。",
      ),
    };
  }
  return {
    valid: true,
    value: { softThresholdPercent: soft, hardThresholdPercent: hard },
  };
}

export function formatThresholdsSummaryChip(thresholds: SoftHardThresholds): string {
  if (!thresholdsEnabled(thresholds)) {
    return tr("shared.supplyPool.summaryExplicitOff", "阈值显式关闭");
  }
  if (thresholds.hardThresholdPercent <= 0) {
    return tr("shared.supplyPool.summarySoftOnly", "软线 {soft}%", {
      soft: thresholds.softThresholdPercent,
    });
  }
  return tr("shared.supplyPool.summaryThresholds", "软 {soft}% / 硬 {hard}%", {
    soft: thresholds.softThresholdPercent,
    hard: thresholds.hardThresholdPercent,
  });
}

export function formatSupplyStrategyLabel(strategy: SupplyPoolStrategy): string {
  switch (strategy) {
    case "free-first":
      return tr("shared.supplyPool.strategyFreeFirst", "免费窗口先于付费 Credit");
    case "session-round-robin":
      return tr("shared.supplyPool.strategyRoundRobin", "按会话平均消耗");
    case "priority":
    default:
      return tr("shared.supplyPool.strategyPriority", "顺序（默认）");
  }
}

export function nativeSupplyEntryId(targetId: string): `acct:${string}` {
  return `acct:${nativeHarnessAccountId(targetId)}`;
}

export function isNativeSupplyEntry(entry: Pick<SupplyPoolEntry, "id" | "kind">, targetId: string): boolean {
  return entry.kind === "account" && entry.id === nativeSupplyEntryId(targetId);
}

/**
 * Filters gateways eligible to join a Harness base supply pool:
 * - Strictly excludes `entryKind === "external"` (external direct gateways bypass proxy model lock).
 * - Requires `modelOverride !== false` and overlapping supported ingress protocols.
 */
export function listCompatibleManagedGateways(
  gateways: readonly IdentityGatewaySummary[],
  capabilities?: EffectiveHarnessCapabilities | null,
): IdentityGatewaySummary[] {
  if (capabilities?.modelOverride === false) return [];
  const supported = capabilities?.supportedModelProtocols;
  return gateways.filter((gw) => {
    if (gw.entryKind === "external") return false;
    if (supported !== undefined && !isGatewayCompatibleWithProtocols(gw, supported)) return false;
    return true;
  });
}

/** Lists valid concrete model IDs lockable on a managed gateway or model group (never `"*"`). */
export function listGatewayLockableModels(gateway: IdentityGatewaySummary | undefined): string[] {
  if (!gateway || gateway.entryKind === "external") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of extractGatewayModelCandidates(gateway)) {
    const id = item.id.trim();
    if (isLockedSupplyModelId(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  const def = gateway.defaultModel?.trim();
  if (def && isLockedSupplyModelId(def) && !seen.has(def)) {
    seen.add(def);
    out.push(def);
  }
  return out;
}

export interface SupplyEntryDisplayMeta {
  id: SupplyPoolEntry["id"];
  kind: SupplyPoolEntry["kind"];
  isNative: boolean;
  title: string;
  subtitle?: string;
  typeLabel: string;
  lockedModelId?: string;
  gatewayName?: string;
  account?: HarnessAccountSummary;
  gateway?: IdentityGatewaySummary;
}

export function describeSupplyEntry(
  entry: SupplyPoolEntry,
  context: {
    targetId: string;
    accountsById: ReadonlyMap<string, HarnessAccountSummary>;
    gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  },
): SupplyEntryDisplayMeta {
  if (entry.kind === "account") {
    const account = context.accountsById.get(entry.accountId);
    const isNative =
      entry.id === nativeSupplyEntryId(context.targetId) ||
      isNativeHarnessAccountId(entry.accountId) ||
      account?.isNative === true;
    if (isNative) {
      return {
        id: entry.id,
        kind: "account",
        isNative: true,
        title: account ? formatHarnessAccountDisplayLabel(account) : nativeHarnessAccountSlotLabel(),
        subtitle: account ? nativeHarnessAccountSubtitle(account) : undefined,
        typeLabel: tr("shared.supplyPool.typeNative", "原生"),
        account,
      };
    }
    return {
      id: entry.id,
      kind: "account",
      isNative: false,
      title: account ? formatHarnessAccountDisplayLabel(account) : entry.accountId,
      subtitle: account?.accountLabel?.trim() || undefined,
      typeLabel: tr("shared.supplyPool.typeAccount", "订阅号"),
      account,
    };
  }

  const gateway = context.gatewaysById.get(entry.gatewayId);
  const gatewayName = gateway?.name?.trim() || entry.gatewayId;
  const isGroup = gateway?.entryKind === "group";
  return {
    id: entry.id,
    kind: "gateway",
    isNative: false,
    title: `${gatewayName} · ${entry.lockedModelId}`,
    typeLabel: isGroup
      ? tr("shared.supplyPool.typeGroup", "模型组")
      : tr("shared.supplyPool.typeGateway", "网关"),
    lockedModelId: entry.lockedModelId,
    gatewayName,
    gateway,
  };
}

/**
 * Resolves the display quota snapshot for a supply pool entry from available caches
 * (accounts, base harness quota, gateway quota, or live `supplyPools.resolve` candidate).
 */
export function resolveSupplyEntryQuotaSnapshot(
  entry: SupplyPoolEntry,
  context: {
    targetId: string;
    accountsById: ReadonlyMap<string, HarnessAccountSummary>;
    harnessQuota?: UnifiedQuotaSnapshot | null;
    gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
    candidate?: SupplyPoolCandidate | null;
    nowMs?: number;
  },
): QuotaDisplaySnapshot | null {
  const nowMs = context.nowMs ?? Date.now();
  const candidateSnap = context.candidate?.activeRoute?.snapshot ?? context.candidate?.snapshot;
  if (candidateSnap) {
    return quotaToDisplaySnapshot(candidateSnap, nowMs);
  }
  if (entry.kind === "account") {
    const account = context.accountsById.get(entry.accountId);
    if (account?.quota) return accountQuotaToDisplaySnapshot(account, undefined, nowMs);
    if (isNativeSupplyEntry(entry, context.targetId) && context.harnessQuota) {
      return quotaToDisplaySnapshot(context.harnessQuota, nowMs);
    }
    return null;
  }
  const gwSnap = context.gatewayQuotasById?.get(entry.gatewayId);
  return gwSnap ? quotaToDisplaySnapshot(gwSnap, nowMs) : null;
}

/**
 * Produces a concise quota text such as `5H 80%` / `7D 15%` with zero "剩" word.
 * Returns `null` when no renderable quota metrics exist.
 */
export function formatCompactSupplyQuotaLabel(
  snapshot: QuotaDisplaySnapshot | null | undefined,
  locale: string,
  nowMs = Date.now(),
): string | null {
  if (!snapshot) return null;
  const summary = summarizeDisplayQuota(snapshot, locale, nowMs, { omitBucketPrefix: true });
  const text = summary.text.trim();
  if (!text) return null;
  if (snapshot.state === "unknown" && !snapshot.windows?.length && snapshot.remaining === undefined && !snapshot.errorKind) {
    return null;
  }
  return text;
}

export type ReverseOverrideTagKind = "force-on" | "force-off" | "locked-whitelist" | "legacy-native" | "advanced";

export interface ReverseOverrideEntryRecord {
  identityId: string;
  identityName: string;
  kind: ReverseOverrideTagKind;
  detailLabel: string;
  canResetEntry: boolean;
}

export interface ReverseOverrideIdentityRecord {
  identityId: string;
  identityName: string;
  mode: IdentitySupplyConfig["mode"];
  isLegacyNativeLock: boolean;
  tags: Array<{ kind: ReverseOverrideTagKind; label: string; entryId?: string }>;
}

export interface ReverseOverridesSummary {
  totalIdentities: number;
  byEntryId: Map<string, ReverseOverrideEntryRecord[]>;
  identities: ReverseOverrideIdentityRecord[];
}

export function buildReverseOverridesSummary(
  pool: Pick<HarnessSupplyPoolDocument, "targetId" | "entries">,
  overrides: readonly SupplyIdentityOverride[],
  context: {
    accountsById: ReadonlyMap<string, HarnessAccountSummary>;
    gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  },
): ReverseOverridesSummary {
  const byEntryId = new Map<string, ReverseOverrideEntryRecord[]>();
  const identities: ReverseOverrideIdentityRecord[] = [];
  const entryById = new Map<string, SupplyPoolEntry>(pool.entries.map((entry) => [entry.id, entry]));
  const entryIds = new Set<string>(entryById.keys());
  const nativeId = nativeSupplyEntryId(pool.targetId);

  const pushEntry = (entryId: string, record: ReverseOverrideEntryRecord) => {
    const list = byEntryId.get(entryId) ?? [];
    list.push(record);
    byEntryId.set(entryId, list);
  };

  const entryLabel = (entryId: string): string => {
    const found = entryById.get(entryId);
    return found ? describeSupplyEntry(found, { targetId: pool.targetId, ...context }).title : entryId;
  };

  for (const ov of overrides) {
    const supply = pruneStaleFollowBaseOffOverrides(ov.supply, entryIds);
    const tags: ReverseOverrideIdentityRecord["tags"] = [];
    const whitelist = supply.whitelist ?? [];
    const isLegacyNativeLock =
      supply.mode === "locked-whitelist" && whitelist.length === 1 && whitelist[0] === nativeId;

    if (supply.mode === "locked-whitelist") {
      tags.push({
        kind: isLegacyNativeLock ? "legacy-native" : "locked-whitelist",
        label: isLegacyNativeLock
          ? tr("shared.supplyPool.overrideLegacyNative", "锁定白名单（旧原生）")
          : tr("shared.supplyPool.overrideLocked", "锁定白名单"),
      });
      for (const entryId of whitelist) {
        pushEntry(entryId, {
          identityId: ov.identityId,
          identityName: ov.name,
          kind: isLegacyNativeLock ? "legacy-native" : "locked-whitelist",
          detailLabel: isLegacyNativeLock
            ? tr("shared.supplyPool.overrideLegacyNative", "锁定白名单（旧原生）")
            : tr("shared.supplyPool.overrideLocked", "锁定白名单"),
          canResetEntry: false,
        });
      }
    } else if (supply.overrides) {
      for (const [entryId, state] of Object.entries(supply.overrides)) {
        const kind: ReverseOverrideTagKind = state === "on" ? "force-on" : "force-off";
        const stateText =
          state === "on"
            ? tr("shared.supplyPool.overrideForceOn", "强开")
            : tr("shared.supplyPool.overrideForceOff", "强关");
        tags.push({ kind, label: `${stateText} · ${entryLabel(entryId)}`, entryId });
        pushEntry(entryId, {
          identityId: ov.identityId,
          identityName: ov.name,
          kind,
          detailLabel: stateText,
          canResetEntry: true,
        });
      }
    }

    const hasAdvanced = Boolean(
      (supply.orderOverride && supply.orderOverride.length > 0) ||
        supply.strategyOverride !== undefined ||
        supply.thresholdsOverride !== undefined ||
        (supply.entryThresholdsOverride && Object.keys(supply.entryThresholdsOverride).length > 0),
    );
    if (hasAdvanced) {
      tags.push({
        kind: "advanced",
        label: tr("shared.supplyPool.overrideAdvanced", "高级覆写"),
      });
      for (const entryId of Object.keys(supply.entryThresholdsOverride ?? {})) {
        pushEntry(entryId, {
          identityId: ov.identityId,
          identityName: ov.name,
          kind: "advanced",
          detailLabel: tr("shared.supplyPool.overrideAdvanced", "高级覆写"),
          canResetEntry: true,
        });
      }
    }

    if (tags.length > 0) {
      identities.push({
        identityId: ov.identityId,
        identityName: ov.name,
        mode: supply.mode,
        isLegacyNativeLock,
        tags,
      });
    }
  }

  return {
    totalIdentities: identities.length,
    byEntryId,
    identities,
  };
}

/**
 * Prunes deleted managed-account `"off"` overrides (and their orphaned order / entry-threshold
 * references) in `follow-base` mode, while keeping `"on"` overrides, gateway entries, and
 * `locked-whitelist` entries intact so invalid active references remain visible and rejected.
 */
export function pruneStaleFollowBaseOffOverrides(
  supply: IdentitySupplyConfig,
  knownEntryIds: ReadonlySet<string>,
): IdentitySupplyConfig {
  if (supply.mode !== "follow-base") return cleanIdentitySupplyConfig(supply);
  const isStaleDeletedAccount = (id: string) =>
    id.startsWith("acct:") && !knownEntryIds.has(id) && supply.overrides?.[id] !== "on";

  const nextOverrides = supply.overrides
    ? Object.fromEntries(
        Object.entries(supply.overrides).filter(
          ([id, value]) => !(value === "off" && id.startsWith("acct:") && !knownEntryIds.has(id)),
        ),
      )
    : undefined;
  const nextOrder = supply.orderOverride?.filter((id) => !isStaleDeletedAccount(id));
  const nextEntryThresholds = supply.entryThresholdsOverride
    ? Object.fromEntries(
        Object.entries(supply.entryThresholdsOverride).filter(([id]) => !isStaleDeletedAccount(id)),
      )
    : undefined;

  return cleanIdentitySupplyConfig({
    ...supply,
    overrides: nextOverrides,
    orderOverride: nextOrder,
    entryThresholdsOverride: nextEntryThresholds,
  });
}

/**
 * Projects pending locked-whitelist gateway entries (e.g. a legacy multi-model gateway identity
 * that just picked a concrete locked model before saving) into the displayed base pool view.
 */
export function withPendingGatewayWhitelistEntries(
  pool: HarnessSupplyPoolDocument,
  supply: IdentitySupplyConfig | undefined,
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>,
): HarnessSupplyPoolDocument {
  if (supply?.mode !== "locked-whitelist" || !supply.whitelist?.length) return pool;
  const existing = new Set<string>(pool.entries.map((entry) => entry.id));
  const additions: SupplyPoolEntry[] = [];
  for (const id of supply.whitelist) {
    if (existing.has(id) || !id.startsWith("gw:")) continue;
    const rest = id.slice(3);
    const sep = rest.indexOf(":");
    if (sep <= 0) continue;
    const gatewayId = rest.slice(0, sep);
    const lockedModelId = rest.slice(sep + 1);
    if (!gatewaysById.has(gatewayId) || !isLockedSupplyModelId(lockedModelId)) continue;
    const entryId: `gw:${string}:${string}` = `gw:${gatewayId}:${lockedModelId}`;
    existing.add(entryId);
    additions.push({
      id: entryId,
      kind: "gateway",
      gatewayId,
      lockedModelId,
      enabled: false,
    });
  }
  return additions.length > 0 ? { ...pool, entries: [...pool.entries, ...additions] } : pool;
}

/**
 * Enables a newly added supply entry on an identity draft while preserving all unsaved
 * mode, override, order, strategy, and threshold edits.
 */
export function enableSupplyEntryInDraft(
  supply: IdentitySupplyConfig,
  entryId: SupplyPoolEntry["id"],
): IdentitySupplyConfig {
  if (supply.mode === "locked-whitelist") {
    return cleanIdentitySupplyConfig({
      ...supply,
      whitelist: [...new Set([...(supply.whitelist ?? []), entryId])],
    });
  }
  return cleanIdentitySupplyConfig({
    ...supply,
    overrides: { ...(supply.overrides ?? {}), [entryId]: "on" },
  });
}

/** Normalizes an `IdentitySupplyConfig` to sparse minimal form for persistence & equality checks. */
export function cleanIdentitySupplyConfig(supply: IdentitySupplyConfig): IdentitySupplyConfig {
  const mode = supply.mode;
  const overridesEntries =
    mode === "follow-base" && supply.overrides
      ? Object.entries(supply.overrides).filter(([, value]) => value === "on" || value === "off")
      : [];
  const whitelist =
    mode === "locked-whitelist" ? [...new Set(supply.whitelist ?? [])] : undefined;
  const orderOverride =
    supply.orderOverride && supply.orderOverride.length > 0 ? [...new Set(supply.orderOverride)] : undefined;
  const entryThresholdEntries = supply.entryThresholdsOverride
    ? Object.entries(supply.entryThresholdsOverride).filter(([, value]) => value != null)
    : [];

  return {
    mode,
    ...(overridesEntries.length > 0 ? { overrides: Object.fromEntries(overridesEntries) } : {}),
    ...(whitelist !== undefined ? { whitelist } : {}),
    ...(orderOverride ? { orderOverride } : {}),
    ...(supply.strategyOverride ? { strategyOverride: supply.strategyOverride } : {}),
    ...(supply.thresholdsOverride ? { thresholdsOverride: normalizePoolThresholds(supply.thresholdsOverride) } : {}),
    ...(entryThresholdEntries.length > 0
      ? {
          entryThresholdsOverride: Object.fromEntries(
            entryThresholdEntries.map(([id, value]) => [id, normalizePoolThresholds(value)]),
          ),
        }
      : {}),
  };
}

export function isIdentitySupplyEqual(
  a?: IdentitySupplyConfig,
  b?: IdentitySupplyConfig,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return JSON.stringify(cleanIdentitySupplyConfig(a)) === JSON.stringify(cleanIdentitySupplyConfig(b));
}

/** Resolves the ordered list of entries in a base pool with optional identity order override applied. */
export function orderSupplyPoolEntries(
  entries: readonly SupplyPoolEntry[],
  orderOverride?: readonly string[],
): SupplyPoolEntry[] {
  if (!orderOverride?.length) return [...entries];
  const rank = new Map(orderOverride.map((id, idx) => [id, idx]));
  return [...entries].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
}

/** Computes the effective enabled supply entries for an identity (mirrors backend `supplyEntries`). */
export function resolveEffectiveIdentitySupplyEntries(
  pool: Pick<HarnessSupplyPoolDocument, "entries">,
  supply?: IdentitySupplyConfig,
): SupplyPoolEntry[] {
  const ordered = orderSupplyPoolEntries(pool.entries, supply?.orderOverride);
  return ordered.filter((entry) =>
    supply?.mode === "locked-whitelist"
      ? Boolean(supply.whitelist?.includes(entry.id))
      : (supply?.overrides?.[entry.id] ?? (entry.enabled ? "on" : "off")) === "on",
  );
}

/**
 * When ALL effective enabled entries for an identity are gateway entries
 * locking the exact same model, returns that locked model ID so the Identity model selector
 * shows a read-only lock banner.
 */
export function resolveUniqueLockedModel(
  pool: Pick<HarnessSupplyPoolDocument, "entries"> | null | undefined,
  supply?: IdentitySupplyConfig,
): { lockedModelId: string | null; hasGatewayEntries: boolean; hasAccountEntries: boolean } {
  if (!pool) return { lockedModelId: null, hasGatewayEntries: false, hasAccountEntries: false };
  const effective = resolveEffectiveIdentitySupplyEntries(pool, supply);
  let hasGatewayEntries = false;
  let hasAccountEntries = false;
  const models = new Set<string>();
  for (const entry of effective) {
    if (entry.kind === "gateway") {
      hasGatewayEntries = true;
      models.add(entry.lockedModelId);
    } else {
      hasAccountEntries = true;
    }
  }
  const lockedModelId =
    effective.length > 0 && !hasAccountEntries && hasGatewayEntries && models.size === 1
      ? [...models][0]!
      : null;
  return { lockedModelId, hasGatewayEntries, hasAccountEntries };
}

export function reorderSupplyEntries(
  entries: readonly SupplyPoolEntry[],
  fromIndex: number,
  toIndex: number,
): SupplyPoolEntry[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= entries.length ||
    toIndex >= entries.length
  ) {
    return [...entries];
  }
  const next = [...entries];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

export function normalizePoolPolicyForSave(
  strategy: SupplyPoolStrategy,
  thresholds: SoftHardThresholds,
): SupplyPoolPolicy {
  return {
    strategy,
    softThresholdPercent: thresholds.softThresholdPercent,
    hardThresholdPercent: thresholds.hardThresholdPercent,
  };
}

export function resolveSelectedCandidateFromDecision(
  result: SupplyPoolResolveResult | null | undefined,
): SupplyPoolCandidate | null {
  if (!result?.selectedEntry) return null;
  return result.candidates.find((c) => c.entry.id === result.selectedEntry!.id) ?? null;
}

export function formatResolvedBindingSourceLabel(
  candidate: SupplyPoolCandidate | null | undefined,
  context: {
    targetId: string;
    accountsById: ReadonlyMap<string, HarnessAccountSummary>;
    gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  },
): string | null {
  if (!candidate) return null;
  const meta = describeSupplyEntry(candidate.entry, context);
  if (candidate.entry.kind === "gateway" && candidate.activeRoute?.providerName?.trim()) {
    return `${candidate.activeRoute.providerName.trim()} · ${candidate.entry.lockedModelId}`;
  }
  return meta.title;
}
