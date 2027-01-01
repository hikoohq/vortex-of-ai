import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assessSupplyQuota, cacheTtlMs, conflict, DETAIL_CODES, effectiveThresholds, failedPrecondition, gatewayThresholdPolicy,
  invalidArgument, isLockedSupplyModelId, isVortexError, nativeHarnessAccountId, notFound, parseThresholdsInput, resolveSupplyPool,
  type GatewayEvaluatePoolEntriesResult, type GatewayPoolEvaluationInput, type GatewayThresholdPolicy, type GatewayUpdateLeasePolicyResult,
  type HarnessAccountRecord, type HarnessCapabilities, type HarnessSupplyPoolDocument, type IdentitySupplyConfig,
  type SupplyActiveBinding, type SupplyPoolCandidate, type SupplyPoolEntry, type SupplyPoolResolveResult, type SupplyPoolStrategy, type SupplyPoolsGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import {
  checkId, gatewaySupplyModels, getGatewayIngressProtocols, isExternalGateway, isGatewayGroup, isSupplyEntryId, object,
  parseSupplyStrategy, projectIdentitySupply, readResource, writeResource,
  type Document, type Gateway, type Harness, type Identity, type Resource,
} from "@hikoo-core/ai-scroll-spec";
import { KeyedSerialQueue, readJsonFile, SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { CatalogCache, SUPPLY_POOLS_DIRECTORY } from "./catalog-cache.js";
import type { PluginLease } from "./session-helpers.js";

const coreCaller = { callerKind: "plugin", callerId: "vortex.core" } as const;
const nativeEntryId = (targetId: string) => `acct:${nativeHarnessAccountId(targetId)}` as const;
type SupplyEntryIncompatibility = "ACCOUNT_TARGET_MISMATCH" | "IDENTITY_LOGIN_UNSUPPORTED" |
  "GATEWAY_PROTOCOL_INCOMPATIBLE" | "GATEWAY_LOCKED_MODEL_REQUIRED";

function incompatibleSupplyEntry(code: SupplyEntryIncompatibility, entryId: string, targetId: string) {
  return failedPrecondition("The supply entry is incompatible with this target.", { code, entryId, targetId });
}

export function parseSupplyEntry(raw: unknown, defaults?: { enabled: boolean }): SupplyPoolEntry {
  const row = object(raw, "supply entry");
  const enabled = defaults?.enabled ?? row.enabled;
  if (typeof enabled !== "boolean") throw invalidArgument("Supply entry enabled must be a boolean.");
  const thresholds = row.thresholds == null ? {} : { thresholds: parseThresholdsInput(row.thresholds) };
  let entry: SupplyPoolEntry;
  if (row.kind === "account") {
    const accountId = checkId(row.accountId);
    entry = { id: `acct:${accountId}`, kind: "account", accountId, enabled, ...thresholds };
  } else if (row.kind === "gateway") {
    const gatewayId = checkId(row.gatewayId), lockedModelId = row.lockedModelId;
    if (!isLockedSupplyModelId(lockedModelId)) {
      throw invalidArgument("Choose one concrete gateway model.", { code: DETAIL_CODES.GATEWAY_LOCKED_MODEL_REQUIRED, gatewayId });
    }
    entry = { id: `gw:${gatewayId}:${lockedModelId}`, kind: "gateway", gatewayId, lockedModelId, enabled, ...thresholds };
  } else throw invalidArgument("Invalid supply entry kind.");
  if ((!defaults || row.id !== undefined) && row.id !== entry.id) throw invalidArgument("Supply entry ID does not match its source.");
  return entry;
}

function poolDocument(targetId: string, entries: unknown, policy: unknown): HarnessSupplyPoolDocument {
  if (!Array.isArray(entries)) throw invalidArgument("Expected an array of supply entries.");
  const parsed = entries.map(entry => parseSupplyEntry(entry));
  if (new Set(parsed.map(row => row.id)).size !== parsed.length) throw invalidArgument("Duplicate supply entries.");
  const strategy = policy == null || policy === "" || policy === 0 ? "priority"
    : parseSupplyStrategy(object(policy, "supply policy").strategy ?? "priority");
  return { specVersion: "1", targetId, entries: parsed, policy: { strategy, ...parseThresholdsInput(policy) } };
}

function supplyEntries(pool: HarnessSupplyPoolDocument, supply?: IdentitySupplyConfig, pinned?: string) {
  const order = new Map(supply?.orderOverride?.map((id, rank) => [id, rank]));
  return pool.entries.filter(entry => entry.id === pinned || (supply?.mode === "locked-whitelist"
    ? supply.whitelist?.includes(entry.id) : (supply?.overrides?.[entry.id] ?? (entry.enabled ? "on" : "off")) === "on"))
    .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
}

function assertExpected(current: Document, expected?: Document) {
  if (expected !== undefined && !isDeepStrictEqual(current, expected))
    throw conflict("身份配置已更改，请重新预览。", { code: "MERGE_STATE_CHANGED" });
}

export function requirePoolSupply(result: SupplyPoolResolveResult): SupplyPoolEntry {
  if (result.selectedEntry) return result.selectedEntry;
  if (result.candidates.some(entry => entry.unavailableReason === "gateway_evaluation_unavailable"))
    throw failedPrecondition("The gateway cannot evaluate a locked supply entry. Update the gateway plugin.", {
      code: DETAIL_CODES.GATEWAY_PROVIDER_UNAVAILABLE,
    });
  throw failedPrecondition("No supply is available for this session.", { code: DETAIL_CODES.SUPPLY_POOL_BLOCKED,
    poolBlocked: result.poolBlocked, candidates: result.candidates });
}

interface SupplyPoolsOptions {
  home: string;
  privateRoot: string;
  cache: CatalogCache;
  accounts(): Promise<HarnessAccountRecord[]>;
  capabilities(targetId: string): HarnessCapabilities | undefined;
  quota(harness: Harness, account: HarnessAccountRecord | undefined, model?: string): Promise<UnifiedQuotaSnapshot | null>;
  gatewayProvider?(): string;
  leasePlugin?(pluginId: string): Promise<PluginLease>;
  changed(event: { kind: string; id: string }): void;
}

type ResolveOptions = {
  activeBinding?: SupplyActiveBinding;
  pinnedSupplyId?: string;
  mode: GatewayThresholdPolicy["mode"];
  model?: string;
  capabilities?: HarnessCapabilities;
  excludedEntries?: ReadonlySet<string>;
  recentFailure?: { entryId: string; cooldown: { retryAtMs: number } };
  recoverNativeLogin?: boolean;
  stored?: HarnessSupplyPoolDocument | null;
  cursor?: number;
};

type SupplyDecision = SupplyPoolResolveResult & { strategy: SupplyPoolStrategy };

function applyRecentFailure(row: SupplyPoolCandidate, recent: ResolveOptions["recentFailure"], now: number): SupplyPoolCandidate {
  if (row.entry.id !== recent?.entryId) return row;
  if (!row.available || row.band === "unavailable") {
    const reset = row.unblockAt === undefined ? NaN : Date.parse(row.unblockAt);
    if (row.band === "unavailable" && reset > now) recent.cooldown.retryAtMs = reset;
    return row;
  }
  if (recent.cooldown.retryAtMs <= now) return row;
  return { ...row, available: false, band: "unavailable", unavailableReason: "recent_failure",
    unblockAt: new Date(recent.cooldown.retryAtMs).toISOString() };
}

export class SupplyPools {
  readonly identityWrites = new SerialQueue();
  private readonly poolWrites = new KeyedSerialQueue();
  private readonly pendingCold = new Map<string, Promise<void>>();
  private readonly cursorWrites = new SerialQueue();
  private readonly cursorFile: string;
  private readonly leases = new Set<{ targetId: string; refresh: (force?: boolean) => Promise<void> }>();

  constructor(private readonly options: SupplyPoolsOptions) {
    this.cursorFile = join(options.privateRoot, "harness-accounts", "pool-runtime.json");
  }

  async persisted(targetId: string): Promise<HarnessSupplyPoolDocument | undefined> {
    const raw = await this.options.cache.readSupplyPool(checkId(targetId));
    if (raw === undefined) return;
    const { specVersion, targetId: savedTarget, entries, policy } = object(raw, "supply pool");
    if (specVersion !== "1" || savedTarget !== targetId) throw invalidArgument("Supply pool document does not match its target.");
    return this.withNative(poolDocument(targetId, entries, policy));
  }

  private base(targetId: string, accounts: HarnessAccountRecord[], stored?: HarnessSupplyPoolDocument): HarnessSupplyPoolDocument {
    // Older pools may still contain deleted managed accounts.
    if (stored) return { ...stored, entries: stored.entries.filter(entry => entry.kind !== "account" ||
      entry.id === nativeEntryId(targetId) || accounts.some(account => account.id === entry.accountId)) };
    const entries = accounts.filter(row => row.targetId === targetId && (row.isNative || row.id !== nativeHarnessAccountId(targetId)))
      .map(({ id, enabled }): SupplyPoolEntry => ({ id: `acct:${id}`, kind: "account", accountId: id, enabled: enabled !== false }));
    return this.withNative(poolDocument(targetId, entries, undefined));
  }

  private withNative(pool: HarnessSupplyPoolDocument): HarnessSupplyPoolDocument {
    const { targetId } = pool;
    if (pool.entries.some(row => row.id === nativeEntryId(targetId))) return pool;
    return { ...pool, entries: [{ kind: "account", id: nativeEntryId(targetId), accountId: nativeHarnessAccountId(targetId), enabled: true }, ...pool.entries] };
  }

  private async inventory(targetId: string) {
    const [{ resources }, accounts, stored] = await Promise.all([
      this.options.cache.read(["harness", "identity", "gateway"]), this.options.accounts(), this.persisted(targetId),
    ]);
    const harnesses = resources.filter((row): row is Harness => row.kind === "harness" && row.targetId === targetId);
    if (!harnesses.length) throw notFound("Supply pool target is not registered.", { targetId });
    return { resources, accounts, stored, gateways: resources.filter((row): row is Gateway => row.kind === "gateway"), harnesses };
  }

  private project(targetId: string, inventory: Awaited<ReturnType<SupplyPools["inventory"]>>, base: HarnessSupplyPoolDocument): SupplyPoolsGetResult {
    const entries = new Map(base.entries.map(entry => [entry.id, entry]));
    const overrides: SupplyPoolsGetResult["overrides"] = [], diagnostics: SupplyPoolsGetResult["diagnostics"] = [];
    const harnessIds = new Set(inventory.harnesses.map(row => row.id));
    for (const row of inventory.resources) {
      if (row.kind !== "identity" || !row.harness || !harnessIds.has(row.harness)) continue;
      const { supply, projectedEntry, diagnostic } = projectIdentitySupply(row, targetId, inventory.gateways);
      if (projectedEntry && !entries.has(projectedEntry.id)) entries.set(projectedEntry.id, projectedEntry);
      if (diagnostic) diagnostics.push({ identityId: row.id, ...diagnostic });
      if (supply && (supply.mode === "locked-whitelist" || Object.keys(supply).length > 1))
        overrides.push({ identityId: row.id, name: row.name, supply });
    }
    return { pool: { ...base, entries: [...entries.values()] }, overrides, diagnostics };
  }

  async get(targetId: string): Promise<SupplyPoolsGetResult> {
    const inventory = await this.inventory(targetId);
    return this.project(targetId, inventory, this.base(targetId, inventory.accounts, inventory.stored));
  }

  private entryProblem(entry: SupplyPoolEntry, targetId: string, gateways: readonly Gateway[], accounts: readonly HarnessAccountRecord[],
    caps = this.options.capabilities(targetId), native = entry.id === nativeEntryId(targetId)):
    SupplyEntryIncompatibility | "ACCOUNT_NOT_FOUND" | "GATEWAY_NOT_MANAGED" | undefined {
    if (entry.kind === "account") {
      if (native) return;
      const account = accounts.find(row => row.id === entry.accountId);
      return !account ? DETAIL_CODES.ACCOUNT_NOT_FOUND : account.targetId !== targetId ? DETAIL_CODES.ACCOUNT_TARGET_MISMATCH
        : caps?.identityLogin !== true ? DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED : undefined;
    }
    const gateway = gateways.find(row => row.id === entry.gatewayId);
    if (!gateway || isExternalGateway(gateway)) return "GATEWAY_NOT_MANAGED";
    if (!caps || caps.modelOverride === false || !getGatewayIngressProtocols(gateway).some(p => caps.supportedModelProtocols?.includes(p)))
      return "GATEWAY_PROTOCOL_INCOMPATIBLE";
    const models = gatewaySupplyModels(gateway, gateways);
    if (!isLockedSupplyModelId(entry.lockedModelId) || (isGatewayGroup(gateway) && gateway.virtualModels?.length
      ? !models.includes(entry.lockedModelId) : models.length > 0 && !models.includes(entry.lockedModelId) && gateway.defaultModel !== entry.lockedModelId))
      return DETAIL_CODES.GATEWAY_LOCKED_MODEL_REQUIRED;
  }

  private validateEntry(entry: SupplyPoolEntry, targetId: string, inventory: Awaited<ReturnType<SupplyPools["inventory"]>>) {
    const code = this.entryProblem(entry, targetId, inventory.gateways, inventory.accounts);
    if (code === "GATEWAY_NOT_MANAGED") throw invalidArgument("Only managed gateways can join a supply pool.", { entryId: entry.id, targetId });
    if (code === DETAIL_CODES.ACCOUNT_NOT_FOUND)
      throw notFound("Supply account not found.", { code: DETAIL_CODES.ACCOUNT_NOT_FOUND, entryId: entry.id, targetId });
    if (code) throw incompatibleSupplyEntry(code, entry.id, targetId);
  }

  async validateIdentity(identity: Identity, targetId: string, additional?: SupplyPoolEntry,
    previousAccountId = identity.accountId): Promise<SupplyPoolEntry[]> {
    if (!identity.supply) return [];
    const inventory = await this.inventory(targetId);
    const base = this.base(targetId, inventory.accounts, inventory.stored);
    const storedIds = new Set(base.entries.map(entry => entry.id));
    const entries = this.project(targetId, inventory, base).pool.entries;
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    if (additional) byId.set(additional.id, additional);
    const { mode, whitelist, overrides, orderOverride, entryThresholdsOverride } = identity.supply;
    const ids = new Set([...(mode === "locked-whitelist" ? whitelist ?? [] : Object.keys(overrides ?? {})),
      ...orderOverride ?? [], ...Object.keys(entryThresholdsOverride ?? {})]);
    if (ids.has(nativeEntryId(targetId)) && previousAccountId === nativeHarnessAccountId(targetId) &&
        inventory.accounts.some(account => account.id === previousAccountId && account.targetId === targetId && !account.isNative))
      throw invalidArgument("The legacy managed login shares the native slot ID. Choose a different supply entry.", { targetId });
    const toWrite: SupplyPoolEntry[] = [];
    for (const id of ids) {
      const entry = isSupplyEntryId(id) && byId.get(id);
      if (!entry) throw invalidArgument("Identity references an unknown supply entry.", { entryId: id, targetId });
      if (!storedIds.has(entry.id)) toWrite.push(entry);
      if (mode !== "follow-base" || overrides?.[id] !== "off") this.validateEntry(entry, targetId, inventory);
    }
    return toWrite;
  }

  async removeAccount({ targetId, id }: HarnessAccountRecord) {
    if (id === nativeHarnessAccountId(targetId)) return;
    await this.poolWrites.run(targetId, async () => {
      const pool = await this.persisted(targetId);
      if (!pool) return;
      const entries = pool.entries.filter(entry => entry.id !== `acct:${id}`);
      if (entries.length === pool.entries.length) return;
      await this.write({ ...pool, entries });
      this.options.changed({ kind: SUPPLY_POOLS_DIRECTORY, id: targetId });
    });
  }

  async save(targetId: string, entries: unknown, policy: unknown): Promise<SupplyPoolsGetResult> {
    const document = this.withNative(poolDocument(targetId, entries, policy));
    await this.poolWrites.run(targetId, async () => {
      const inventory = await this.inventory(targetId);
      for (const entry of document.entries) this.validateEntry(entry, targetId, inventory);
      await this.write(document);
    });
    this.options.changed({ kind: SUPPLY_POOLS_DIRECTORY, id: targetId });
    await this.refreshLeases(targetId);
    return this.get(targetId);
  }

  private file(targetId: string) { return join(this.options.home, SUPPLY_POOLS_DIRECTORY, `${targetId}.json`); }

  private async write(pool: HarnessSupplyPoolDocument) {
    const path = this.file(pool.targetId);
    await writeJsonAtomic(path, pool);
    this.options.cache.invalidate(SUPPLY_POOLS_DIRECTORY, pool.targetId);
  }

  async withEntries<T>(targetId: string, entries: SupplyPoolEntry[], commit: () => Promise<T>): Promise<T> {
    return this.poolWrites.run(targetId, async () => {
      const inventory = await this.inventory(targetId);
      const base = this.base(targetId, inventory.accounts, inventory.stored);
      for (const entry of entries) this.validateEntry(entry, targetId, inventory);
      const added = entries.filter(entry => !base.entries.some(row => row.id === entry.id));
      if (!added.length) return commit();
      await this.write({ ...base, entries: [...base.entries, ...added.map(entry => ({ ...entry, enabled: false }))] });
      let result: T;
      try { result = await commit(); }
      catch (error) {
        try {
          if (inventory.stored) await this.write(inventory.stored);
          else await unlink(this.file(targetId));
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "Supply entry could not be rolled back.");
        } finally { this.options.cache.invalidate(SUPPLY_POOLS_DIRECTORY, targetId); }
        throw error;
      }
      this.options.changed({ kind: SUPPLY_POOLS_DIRECTORY, id: targetId });
      return result;
    });
  }

  private async identity(identityId: string) {
    const row = await readResource(this.options.home, "identity", identityId).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound("Identity not found.");
      throw error;
    }) as Identity;
    if (!row.harness) throw failedPrecondition("Configure a Harness for this identity first.");
    const { targetId } = await readResource(this.options.home, "harness", row.harness) as Harness;
    const { resources } = await this.options.cache.read(["gateway"]);
    const gateways = resources.filter((entry): entry is Gateway => entry.kind === "gateway");
    const { supply, projectedEntry } = projectIdentitySupply(row, targetId, gateways);
    if (gateways.some(gateway => gateway.id === row.gateway && isExternalGateway(gateway)))
      throw failedPrecondition("External gateway identities use their direct endpoint.");
    return { row, targetId, supply, projectedEntry };
  }

  async addFromIdentity(identityId: string, entry: SupplyPoolEntry, expected?: Document) {
    return this.identityWrites.run(async () => {
      const { row, targetId, supply = { mode: "locked-whitelist" } } = await this.identity(identityId);
      const next: IdentitySupplyConfig = supply.mode === "follow-base"
        ? { ...supply, overrides: { ...supply.overrides, [entry.id]: "on" } }
        : { ...supply, whitelist: [...new Set([...supply.whitelist ?? [], entry.id])] };
      const toWrite = await this.validateIdentity({ ...row, supply: next }, targetId, entry);
      await this.withEntries(targetId, toWrite, async () => {
        assertExpected((await readResource(this.options.home, "identity", identityId)).document, expected ?? row.document);
        await this.writeIdentity(identityId, next);
      });
      await this.refreshLeases(targetId);
      return { ...(await this.get(targetId)), supply: next };
    });
  }

  async resetIdentityOverrides(identityId: string, entryId?: string) {
    return this.identityWrites.run(async () => {
      const { row, targetId, supply, projectedEntry } = await this.identity(identityId);
      const next: IdentitySupplyConfig = !entryId || !supply ? { mode: "follow-base" } : { ...supply };
      if (entryId && supply) {
        if (supply.overrides) next.overrides = Object.fromEntries(Object.entries(supply.overrides).filter(([id]) => id !== entryId));
        if (supply.entryThresholdsOverride)
          next.entryThresholdsOverride = Object.fromEntries(Object.entries(supply.entryThresholdsOverride).filter(([id]) => id !== entryId));
        if (supply.whitelist) next.whitelist = supply.whitelist.filter(id => id !== entryId);
        if (supply.orderOverride) next.orderOverride = supply.orderOverride.filter(id => id !== entryId);
      }
      const commit = async () => {
        assertExpected((await readResource(this.options.home, "identity", identityId)).document, row.document);
        await this.writeIdentity(identityId, next);
      };
      if (projectedEntry && next.whitelist?.includes(projectedEntry.id)) await this.withEntries(targetId, [projectedEntry], commit);
      else await commit();
      await this.refreshLeases(targetId);
      return { ...(await this.get(targetId)), supply: next };
    });
  }

  private async writeIdentity(id: string, supply: IdentitySupplyConfig) {
    await writeResource(this.options.home, "identity", id, { gateway: undefined, accountId: undefined, accountPool: undefined, supply });
    this.options.changed({ kind: "identity", id });
  }

  async resolve(harness: Harness, identity: Identity | undefined, resources: readonly Resource[], options: ResolveOptions): Promise<SupplyDecision> {
    const { targetId } = harness;
    const gateways = resources.filter((row): row is Gateway => row.kind === "gateway");
    const projection = projectIdentitySupply(identity, targetId, gateways);
    if (projection.diagnostic) throw failedPrecondition("Choose one concrete gateway model.", projection.diagnostic);
    if (!projection.supply) return { candidates: [], strategy: "priority" };
    const [accounts, stored] = await Promise.all([this.options.accounts(), options.stored === undefined ? this.persisted(targetId) : options.stored]);
    const base = this.base(targetId, accounts, stored ?? undefined);
    const entries = [...base.entries];
    const projected = projection.projectedEntry;
    if (projected && !entries.some(entry => entry.id === projected.id)) entries.push(projected);
    // An old fixed account is still addressable when created before the current base pool.
    if (!identity?.supply && identity?.accountId && !entries.some(entry => entry.id === `acct:${identity.accountId}`))
      entries.push({ id: `acct:${identity.accountId}`, kind: "account", accountId: identity.accountId, enabled: false });
    const now = Date.now(), { supply } = projection;
    const mode = options.mode;
    const strategy = supply?.strategyOverride ?? base.policy.strategy;
    const pendingGateway: GatewayPoolEvaluationInput[] = [];
    const activeId = options.activeBinding?.entryId;
    const effective = supplyEntries({ ...base, entries }, supply, options.pinnedSupplyId);
    const local = await Promise.all(effective.map(async (entry): Promise<SupplyPoolCandidate> => {
      const policy = gatewayThresholdPolicy(effectiveThresholds(entry, base.policy, supply), mode);
      const account = entry.kind === "account" ? accounts.find(row => row.id === entry.accountId) : undefined;
      const legacyFixed = entry.kind === "account" && !identity?.supply && identity?.accountId === entry.accountId;
      const isNative = entry.kind === "account" && entry.id === nativeEntryId(targetId) &&
        (!legacyFixed || account?.targetId === targetId && account.isNative === true);
      const baseCandidate = { entry, policy, ...(entry.kind === "account" && { isNative }) };
      const unavailable = (unavailableReason: string): SupplyPoolCandidate => ({ ...baseCandidate,
        available: false, band: "unavailable", quotaClass: "unknown-observation", unavailableReason });
      if (options.excludedEntries?.has(entry.id)) return unavailable("logged_out");
      const problem = this.entryProblem(entry, targetId, gateways, accounts, options.capabilities, isNative);
      if (problem) return unavailable(problem);
      if (entry.kind === "gateway") {
        const { gatewayId, lockedModelId } = entry;
        pendingGateway.push({ entryId: entry.id, gatewayId, lockedModelId, policy,
          ...(entry.id === activeId && options.activeBinding?.sessionRecordId && { sessionAffinityKey: options.activeBinding.sessionRecordId }) });
        return unavailable("gateway_unavailable");
      }
      const quotaAccount = isNative && (account?.isNative !== true || account.targetId !== targetId) ? undefined : account;
      const loggedOut = quotaAccount?.lastAuthState === "logged-out";
      if (loggedOut && (!isNative || !options.recoverNativeLogin || activeId === entry.id)) return unavailable("logged_out");
      const quota = await this.options.quota(harness, quotaAccount, options.model);
      const snapshot = loggedOut && quota?.errorKind === "auth" ? undefined : quota;
      return { ...baseCandidate, ...(snapshot && { snapshot }), ...assessSupplyQuota(snapshot, policy, now) };
    }));
    const gateway = pendingGateway.length ? await this.evaluateGateway(pendingGateway, now) : undefined;
    const byId = new Map(gateway?.entries.map(row => [row.entryId, row]));
    const queriedIds = new Set(pendingGateway.map(entry => entry.entryId));
    const candidates = local.map(row => {
      const remote = byId.get(row.entry.id);
      if (!remote) return !gateway && queriedIds.has(row.entry.id) ? { ...row, unavailableReason: "gateway_evaluation_unavailable" } : row;
      const { available, band, quotaClass, activeRoute, hasAlternativeInGroup, unblockAt, unavailableReason } = remote;
      return { entry: row.entry, policy: row.policy, available, band, quotaClass, activeRoute, hasAlternativeInGroup, unblockAt, unavailableReason,
        ...(activeRoute?.snapshot && { snapshot: activeRoute.snapshot }) };
    }).map(row => applyRecentFailure(row, options.recentFailure, now));
    const active = candidates.find(row => row.entry.id === activeId);
    const gatewayId = active?.activeRoute?.providerId ?? (active?.entry.kind === "gateway" ? active.entry.gatewayId : undefined);
    const activeGateway = gateways.find(gateway => gateway.id === gatewayId);
    const provider = [targetId, active?.activeRoute?.providerName, active?.activeRoute?.providerId,
      activeGateway && !isExternalGateway(activeGateway) && !isGatewayGroup(activeGateway) && activeGateway.adapter].filter(Boolean).join(" ");
    const lastTurnAt = options.activeBinding?.lastTurnAtMs;
    const isCacheHot = lastTurnAt !== undefined && now >= lastTurnAt && now - lastTurnAt < cacheTtlMs(provider);
    return { ...resolveSupplyPool(candidates, { strategy, mode, activeEntryId: activeId, isCacheHot,
      cursor: options.cursor ?? (strategy === "session-round-robin" ? (await this.cursors())[targetId] : undefined),
      pinnedSupplyId: options.pinnedSupplyId, nowMs: now }), strategy };
  }

  async evaluateGateway(entries: GatewayPoolEvaluationInput[], nowMs = Date.now()): Promise<GatewayEvaluatePoolEntriesResult | undefined> {
    const { gatewayProvider, leasePlugin } = this.options;
    if (!gatewayProvider || !leasePlugin) return;
    let lease: PluginLease | undefined;
    try {
      lease = await leasePlugin(gatewayProvider());
      return await lease.call<GatewayEvaluatePoolEntriesResult>("gateways.evaluatePoolEntries", { entries, nowMs }, coreCaller);
    } catch (error) {
      if (!isVortexError(error) || !(error.code === "NOT_SUPPORTED" || !lease && error.code === "NOT_FOUND")) throw error;
    } finally { lease?.release(); }
  }

  async policyFor(targetId: string, identityId: string | undefined, entry: SupplyPoolEntry, mode: GatewayThresholdPolicy["mode"]) {
    const [pool, identity] = await Promise.all([this.persisted(targetId), identityId
      ? readResource(this.options.home, "identity", identityId).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }) as Promise<Identity | undefined> : undefined]);
    return gatewayThresholdPolicy(effectiveThresholds(pool?.entries.find(row => row.id === entry.id) ?? { ...entry, thresholds: undefined },
      pool?.policy, identity?.supply), mode);
  }

  trackLease(targetId: string, identityId: string | undefined, entry: SupplyPoolEntry, initialPolicy: GatewayThresholdPolicy,
    lease: PluginLease, leaseId: string) {
    let current: GatewayThresholdPolicy | undefined = initialPolicy;
    const row = { targetId, refresh: async (force = false) => {
      if (!this.leases.has(row)) return;
      const thresholdPolicy = await this.policyFor(targetId, identityId, entry, initialPolicy.mode);
      if (!this.leases.has(row) || !force && isDeepStrictEqual(current, thresholdPolicy)) return;
      const { updated } = await lease.call<GatewayUpdateLeasePolicyResult>("gateway.updateLeasePolicy", { updates: [{ leaseId, thresholdPolicy }] }, coreCaller);
      if (updated.includes(leaseId)) current = thresholdPolicy;
    } };
    this.leases.add(row);
    return { release: () => { this.leases.delete(row); }, refresh: () => this.poolWrites.run(targetId, () => row.refresh()) };
  }

  refreshLeases(targetId: string) {
    return this.poolWrites.run(targetId, async () => {
      await Promise.all([...this.leases].filter(lease => lease.targetId === targetId).map(lease => lease.refresh(true)));
    });
  }

  private async cursors() {
    return (await readJsonFile<{ rrCursors: Record<string, number> }>(this.cursorFile))?.rrCursors ?? {};
  }

  async reserve(targetId: string) {
    let prior: Promise<void> | undefined;
    while ((prior = this.pendingCold.get(targetId))) await prior;
    let complete!: () => void;
    const done = new Promise<void>(resolve => { complete = resolve; });
    this.pendingCold.set(targetId, done);
    const cancel = async () => {
      if (this.pendingCold.get(targetId) !== done) return;
      this.pendingCold.delete(targetId);
      complete();
    };
    return { cancel, commit: async (check?: () => void) => {
      try {
        await this.cursorWrites.run(async () => {
          if (this.pendingCold.get(targetId) !== done) return;
          const rrCursors = await this.cursors();
          check?.();
          await writeJsonAtomic(this.cursorFile, { rrCursors: { ...rrCursors, [targetId]: (rrCursors[targetId] ?? 0) + 1 } });
        });
      } finally { await cancel(); }
    } };
  }

  async flush() { await this.cursorWrites.run(async () => {}); }
}
