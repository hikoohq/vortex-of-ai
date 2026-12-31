import { lstat, realpath, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  alreadyExists, configuredGatewayName, conflict, isVortexError, DETAIL_CODES, failedPrecondition, invalidArgument, MARKET_MARKER, notFound,
  nativeHarnessAccountId, registeredHarnessDisplayNames,
  type AdapterCapabilitySummary, type CoreIdentityDocumentItem, type CoreIdentityIssue, type CoreIdentityItem, type CoreIdentityRef,
  type HarnessAccountRecord, type HarnessModelQuotaResolution, type IDENTITY_CORE_METHODS, type IdentitiesCatalogInput, type IdentitiesListInput, type IdentitiesListResult,
  type IdentityAttachCombinationInput, type IdentityCopyInput, type IdentityRemoveInput, type IdentitySaveInput, type IdentityUserTagsInput,
  type IdentityUserTagsResult, type InlineToolDetail, type InlineToolSaveResult, type RpcHandler, type UserTagsStoreFile,
  type SupplyPoolEntry,
} from "@hikoo-core/ai-law-contracts";
import type { ChaseRuntime } from "@hikoo-core/ai-chase-runtime";
import {
  assertIdentityIdAvailable, collectGroupModels, collectProviderModels, getGatewayIngressProtocols, getProviderNativeProtocols, isAvailableVirtualModel,
  identityDocument, isExternalGateway, isGatewayGroup, isProviderGateway,
  normalizeUserTags, parseJson, projectIdentitySupply, readHarnessNativeLinks, readMcpHarnessSource, readResource, readUserTagsFile,
  requireIdentityFile, resolveProviderModelEndpoint, resolveProviderProtocolEndpoints, resolveSessionRoute, resolveIdentity,
  resolveResourceUserTags, writeResource,
  type Catalog, type Combination, type Document, type Gateway, type GatewayProtocol, type Harness, type IdentitiesCatalogResult,
  type Identity, type IdentityCatalogGateway, type IdentityCatalogTool, type Kind, type Mcp, type Selection, type SessionRoute, type Skill,
} from "@hikoo-core/ai-scroll-spec";
import { nonEmptyStringSchema, parseWithSchema, hikooIdSchema, z } from "@hikoo-core/ai-tide-core";
import type { CatalogCache } from "./catalog-cache.js";
import { canCallCore, type CoreAuthority } from "./core-policy.js";
import { summarizeHarnessCapabilities } from "./harness-capabilities.js";
import type { HarnessAccountManager } from "./harness-accounts.js";
import type { PluginLease } from "./session-helpers.js";
import type { SupplyPools } from "./supply-pools.js";
import { readMarketIdentityIds, type UserTagsService } from "./user-tags-service.js";

const listInput: z.ZodType<IdentitiesListInput> = z.object({
  includeDefault: z.boolean().optional(),
  includeDocument: z.boolean().optional(),
  includeResolvedTools: z.boolean().optional(),
  includeSystemPrompt: z.boolean().optional(),
});
const catalogInput: z.ZodType<IdentitiesCatalogInput> = z.strictObject({ includeDocument: z.literal(true).optional() });
const identityRef = z.strictObject({ identity: hikooIdSchema });
const harnessRef = z.strictObject({ harness: hikooIdSchema });
const getInput: z.ZodType<CoreIdentityRef> = z.union([identityRef, harnessRef]);
const inlineToolRef = z.object({ kind: z.enum(["skill", "mcp", "combination"]), id: hikooIdSchema });
const inlineToolGetInput = inlineToolRef.strict();
const tagsInput = { userTags: z.array(z.string()) };
const userTagsInput: z.ZodType<IdentityUserTagsInput> = z.union([identityRef.extend(tagsInput), harnessRef.extend(tagsInput)]);
const saveInput: z.ZodType<IdentitySaveInput> = z.strictObject({
  id: hikooIdSchema, document: z.record(z.string(), z.unknown()), create: z.boolean().optional(), userTags: tagsInput.userTags.optional(),
  expectedDocument: z.record(z.string(), z.unknown()).optional(),
  preservePublicLabels: z.boolean().optional(),
  replaceDocument: z.literal(true).optional(),
}).refine(input => !input.replaceDocument || (!input.create && input.expectedDocument !== undefined),
  "Replacing an identity document requires the current document.");
const deriveInput = z.strictObject({
  source: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("identity"), identityId: hikooIdSchema }),
    z.strictObject({ kind: z.literal("harness"), harnessId: hikooIdSchema })]),
  id: hikooIdSchema, name: nonEmptyStringSchema, model: nonEmptyStringSchema.optional(),
  reasoningEffort: nonEmptyStringSchema.optional(),
  contextWindowTokens: z.number().int().positive().safe().optional(),
  route: z.discriminatedUnion("mode", [z.strictObject({ mode: z.literal("native") }),
    z.strictObject({ mode: z.literal("account-pool") }),
    z.strictObject({ mode: z.literal("gateway"), gatewayId: hikooIdSchema }),
    z.strictObject({ mode: z.literal("account"), accountId: hikooIdSchema })]).optional(),
});
function displayIdentity({ id, ref, name, harnessId, targetId, avatar, description, model, quotaBuckets, quotaScopeBucket, reasoningEffort,
  contextWindowTokens, gateway, gatewayName, accountId, accountPool, supply }: CoreIdentityItem) {
  return { id, ref, name, harnessId, targetId, avatar, description, model, ...(quotaBuckets?.length && { quotaBuckets }),
    ...(quotaScopeBucket && { quotaScopeBucket }), reasoningEffort, contextWindowTokens,
    gateway, gatewayName, accountId, accountPool, ...(supply && { supply }) };
}
const copyFields = { newId: hikooIdSchema, name: nonEmptyStringSchema.optional(), combinationId: hikooIdSchema.optional() };
const copyInput: z.ZodType<IdentityCopyInput> = z.union([identityRef.extend(copyFields), harnessRef.extend(copyFields)]);
const attachInput: z.ZodType<IdentityAttachCombinationInput> = identityRef.extend({ combinationId: hikooIdSchema });
const removeInput: z.ZodType<IdentityRemoveInput> = identityRef.extend({ removeBrowsers: z.boolean().optional() });

const clearedFields = Object.fromEntries([
  "name", "description", "tags", "harness", "model", "reasoningEffort", "contextWindowTokens", "systemPrompt", "tools", "gateway", "accountId", "accountPool", "login",
  "avatar", "categories", "category", "localCategories", "userTags", "permissionMode",
].map(field => [field, undefined]));

function missingResource(error: NodeJS.ErrnoException, description: string) {
  if (error.code === "ENOENT") throw notFound(description + " not found.");
  throw error;
}

function withDocument(item: IdentitiesListResult["identities"][number]): CoreIdentityDocumentItem {
  if (!item.document) throw failedPrecondition("Identity document is unavailable.");
  return { ...item, document: item.document };
}

function referencedSkillIds(resources: Catalog["resources"]): Set<string> {
  const combinations = new Map(resources.flatMap(item => item.kind === "combination" ? [[item.id, item.items] as const] : []));
  const skillIds = new Set<string>(), visited = new Set<string>();
  function collect({ kind, id }: Selection) {
    if (kind === "skill") skillIds.add(id);
    else if (kind === "combination" && !visited.has(id)) {
      visited.add(id);
      combinations.get(id)?.forEach(collect);
    }
  }
  for (const item of resources) if (item.kind === "identity") item.tools.forEach(collect);
  return skillIds;
}

function withHarnessDisplayNames(resources: Catalog["resources"], names: ReadonlyMap<string, string>) {
  return resources.map(row => {
    const name = row.kind === "harness" && names.get(row.id);
    return name ? { ...row, name, label: name } : row;
  });
}

interface IdentityServices {
  home: string;
  authority: CoreAuthority;
  chase: Pick<ChaseRuntime, "listAdapters">;
  accounts: Pick<HarnessAccountManager, "records">;
  supplyPools: SupplyPools;
  inspectHarness(harness: Harness): Promise<{ resolvedEntry: string; capabilities?: AdapterCapabilitySummary }>;
  adaptersReady?: () => Promise<unknown>;
  cache: CatalogCache;
  tags: Pick<UserTagsService, "update">;
  changed(event: { kind: string; id: string }): void;
  toolingProvider?(): string | undefined;
  leasePlugin?(pluginId: string): Promise<PluginLease>;
  pinLegacyIdentityPermission?(identityId: string): Promise<void>;
  missingSecretCount(mcp: Mcp): number;
  resolveModelQuota?(targetId: string, model: string): Promise<HarnessModelQuotaResolution>;
}

function resolveGatewayNativeProtocols(row: Gateway, gatewayById: ReadonlyMap<string, Gateway>): GatewayProtocol[] {
  if (isExternalGateway(row)) return [row.protocol];
  if (isProviderGateway(row)) return getProviderNativeProtocols(row);
  const routes = row.virtualModels?.length
    ? row.virtualModels.filter(isAvailableVirtualModel).flatMap(vm => vm.routes)
    : row.routes;
  const out: GatewayProtocol[] = [];
  for (const route of routes) {
    if (route.enabled === false) continue;
    const target = gatewayById.get(route.gatewayId);
    if (!target || !isProviderGateway(target)) continue;
    for (const protocol of getProviderNativeProtocols(target)) {
      if (!out.includes(protocol)) out.push(protocol);
    }
  }
  return out;
}

function validateIdentityRoute(route: SessionRoute, harness: Harness, caps?: AdapterCapabilitySummary, gateway?: Gateway,
  account?: HarnessAccountRecord): GatewayProtocol | undefined {
  if (route.mode === "gateway") {
    if (!gateway) throw notFound("Gateway not found.");
    const supportedProtocols = caps?.supportedModelProtocols ?? [];
    const compatible = getGatewayIngressProtocols(gateway).filter(protocol => supportedProtocols.includes(protocol));
    const native = isProviderGateway(gateway) ? getProviderNativeProtocols(gateway).find(protocol => compatible.includes(protocol)) : undefined;
    const protocol = native ?? compatible[0];
    if (!protocol) throw failedPrecondition("Gateway protocol is incompatible with the engine.", { code: "GATEWAY_PROTOCOL_INCOMPATIBLE" });
    return protocol;
  }
  if (route.mode === "account") {
    if (route.accountId === nativeHarnessAccountId(harness.targetId)) return;
    if (!account) throw notFound("Account not found.", { code: DETAIL_CODES.ACCOUNT_NOT_FOUND, accountId: route.accountId });
    if (account.targetId !== harness.targetId)
      throw failedPrecondition("Account does not match the engine.", { code: DETAIL_CODES.ACCOUNT_TARGET_MISMATCH });
  }
  if ((route.mode === "account" || route.mode === "account-pool") && caps?.identityLogin !== true)
    throw failedPrecondition("Engine does not support managed accounts.", { code: DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED });
}

type IdentityProjectionContext = {
  resources: Catalog["resources"];
  tagStore: UserTagsStoreFile;
  accountById: ReadonlyMap<string, HarnessAccountRecord>;
  marketIdentities: ReadonlySet<string>;
  adaptersByTarget: ReadonlyMap<string, AdapterCapabilitySummary>;
  capabilitiesByHarness: ReadonlyMap<string, AdapterCapabilitySummary>;
};

function projectIdentityItem(resource: Identity | Harness, ref: CoreIdentityRef, input: IdentitiesListInput,
  { harness, identity, gateway, options, issues, tools }: ReturnType<typeof resolveIdentity>,
  { adapter, accountById, marketIdentities, tagStore, modelQuota, gateways }: Pick<IdentityProjectionContext, "accountById" | "marketIdentities" | "tagStore"> & {
    adapter?: AdapterCapabilitySummary;
    modelQuota?: HarnessModelQuotaResolution;
    gateways: Gateway[];
  }): CoreIdentityItem {
  const defaultIdentity = resource.kind === "harness";
  const identityIssues: CoreIdentityIssue[] = [...issues];
  if (harness && adapter) {
    const { targetId } = harness;
    const supportedProtocols = adapter.supportedModelProtocols;
    if (gateway && !getGatewayIngressProtocols(gateway).some(protocol => supportedProtocols.includes(protocol))) {
      identityIssues.push({ code: "GATEWAY_PROTOCOL_INCOMPATIBLE", severity: "error",
        details: { targetId, ...(gateway.protocol ? { protocol: gateway.protocol } : {}), supportedProtocols } });
    }
  }
  if (identity?.accountId && harness) {
    const { accountId } = identity;
    const account = accountById.get(accountId);
    const code = accountId === nativeHarnessAccountId(harness.targetId) ? undefined
      : adapter && adapter.identityLogin !== true ? DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED
      : !account ? DETAIL_CODES.ACCOUNT_NOT_FOUND
      : account.targetId !== harness.targetId ? DETAIL_CODES.ACCOUNT_TARGET_MISMATCH : undefined;
    if (code) identityIssues.push({ code, severity: "error",
      details: { accountId, targetId: harness.targetId, harnessId: harness.id, accountTargetId: account?.targetId } });
  }
  const projection = harness && projectIdentitySupply(identity, harness.targetId, gateways);
  if (projection?.diagnostic) identityIssues.push({ code: projection.diagnostic.code, severity: "error", details: projection.diagnostic });
  const marker = defaultIdentity ? undefined : resource.document[MARKET_MARKER];
  const fromMarket = Boolean(marker) || (!defaultIdentity && marketIdentities.has(resource.id));
  const categories = resource.categories;
  const tags = identity?.tags;
  const userTags = resolveResourceUserTags(tagStore, resource.kind, resource.id);
  const harnessId = defaultIdentity ? resource.id : resource.harness;
  const { quotaBuckets, quotaScopeBucket } = modelQuota ?? {};
  return {
    ref, id: resource.id, default: defaultIdentity,
    name: defaultIdentity ? `${resource.label ?? resource.name} · 本机原生` : resource.name,
    ...(defaultIdentity && { isNativeDefault: true as const, nativeExtensions: resource.nativeExtensions !== false,
      ...(resource.defaultModel !== undefined && { defaultModel: resource.defaultModel }),
      ...(resource.defaultReasoningEffort !== undefined && { defaultReasoningEffort: resource.defaultReasoningEffort }) }),
    harnessId, pendingSetup: !defaultIdentity && !harnessId,
    targetId: harness?.targetId, description: resource.description, avatar: identity?.avatar,
    gateway: identity?.gateway, gatewayName: configuredGatewayName(gateway?.document.name),
    model: options.model, reasoningEffort: options.reasoningEffort, ...(quotaBuckets?.length && { quotaBuckets }),
    ...(quotaScopeBucket && resolveSessionRoute(identity).mode === "native" && { quotaScopeBucket }),
    accountId: identity?.accountId,
    ...(identity?.accountPool && { accountPool: true }),
    ...(projection?.supply && { supply: projection.supply }),
    ...(options.contextWindowTokens !== undefined && { contextWindowTokens: options.contextWindowTokens }),
    ...(identity?.permissionMode && { permissionMode: identity.permissionMode }),
    tools: identity?.tools.map(({ kind, id }) => ({ kind, id })), tags,
    userTags, fromMarket, marketCategories: fromMarket ? categories ?? [] : [],
    ...(identity?.marketRecommendations !== undefined && { marketRecommendations: identity.marketRecommendations }),
    issues: identityIssues,
    ...(input.includeDocument && { document: defaultIdentity ? { specVersion: "1", harness: resource.id } : resource.document }),
    ...(input.includeSystemPrompt && { systemPrompt: options.systemPrompt }),
    ...(input.includeResolvedTools && { resolvedTools: tools.map(({ tool: { kind, id, name, targetId, digest }, sources }) =>
      ({ kind, id, name, targetId, digest, sources })) }),
  };
}

export function identityMethods({ home, authority, chase, accounts, supplyPools, inspectHarness, adaptersReady, cache, tags, changed,
  toolingProvider, leasePlugin, pinLegacyIdentityPermission, missingSecretCount, resolveModelQuota }: IdentityServices) {
  const writes = supplyPools.identityWrites;

  async function callTooling<T>(method: "core.tool.get" | "core.tool.save", params: Record<string, unknown>): Promise<T> {
    const provider = toolingProvider?.();
    if (!provider || !leasePlugin) {
      throw failedPrecondition("An official tooling plugin with inline configuration support is required.", {
        code: DETAIL_CODES.TOOLING_PROVIDER_UNAVAILABLE,
      });
    }
    const lease = await leasePlugin(provider);
    try {
      return await lease.call<T>(method, params, { callerKind: "plugin", callerId: "vortex.core" });
    } finally {
      lease.release();
    }
  }

  function adapterCapabilitiesByTarget() {
    return new Map(chase.listAdapters().map(adapter =>
      [adapter.targetId, summarizeHarnessCapabilities(adapter.capabilities, adapter.supportsOfflineQuota === true)]));
  }

  async function project(resource: Identity | Harness, input: IdentitiesListInput, context: IdentityProjectionContext) {
    const ref: CoreIdentityRef = resource.kind === "harness" ? { harness: resource.id } : { identity: resource.id };
    const resolved = resolveIdentity(context.resources, ref);
    const { harness, identity, options } = resolved;
    const adapter = harness && (context.capabilitiesByHarness.get(harness.id) ?? context.adaptersByTarget.get(harness.targetId));
    const effectiveModel = options.model?.trim();
    const modelQuota = resource.kind === "identity" && !identity?.gateway?.trim() && harness?.targetId && effectiveModel
      ? await resolveModelQuota?.(harness.targetId, effectiveModel).catch(() => undefined) : undefined;
    return projectIdentityItem(resource, ref, input, resolved, { ...context, adapter, modelQuota,
      gateways: context.resources.filter((row): row is Gateway => row.kind === "gateway") });
  }

  async function read(input: IdentitiesListInput, includeInventory = false) {
    await adaptersReady?.();
    const kinds: Kind[] = includeInventory ? ["identity", "harness", "skill", "mcp", "combination", "gateway"]
      : ["identity", "harness", "mcp", "combination", "gateway"];
    const emptyLinks: Awaited<ReturnType<typeof readHarnessNativeLinks>> = { skills: {}, mcps: {} };
    const [catalog, tagStore, records, marketIdentities, nativeLinks] = await Promise.all([
      cache.read(kinds),
      readUserTagsFile(home),
      accounts.records(),
      readMarketIdentityIds(home),
      includeInventory ? readHarnessNativeLinks(home).catch(() => emptyLinks) : Promise.resolve(emptyLinks),
    ]);
    const skillIds = referencedSkillIds(catalog.resources);
    if (!includeInventory) {
      const skills = await cache.readSkills(skillIds);
      catalog.resources.push(...skills.resources);
      catalog.errors.push(...skills.errors);
    }
    const adaptersByTarget = adapterCapabilitiesByTarget();
    const harnessRows = catalog.resources.filter((row): row is Harness => row.kind === "harness");
    const installations = await Promise.all(harnessRows.map(async row => ({ ...row, ...await inspectHarness(row) })));
    const capabilitiesByHarness = new Map(installations.flatMap(row => row.capabilities ? [[row.id, row.capabilities] as const] : []));
    const names = registeredHarnessDisplayNames(installations);
    const resources = withHarnessDisplayNames(catalog.resources, names);
    const projection = { resources, tagStore, marketIdentities, adaptersByTarget, capabilitiesByHarness,
      accountById: new Map(records.map(account => [account.id, account])) };
    const identities: IdentitiesListResult["identities"] = [];
    for (const resource of resources) {
      if (resource.kind === "identity" || (resource.kind === "harness" && input.includeDefault !== false))
        identities.push(await project(resource, input, projection));
    }
    const issues = includeInventory ? catalog.errors.filter(issue => issue.kind !== "skill" || skillIds.has(issue.file)) : catalog.errors;
    return { identities, issues, resources, records, tagStore, nativeLinks,
      adapterCapabilities: Object.fromEntries(adaptersByTarget), harnessCapabilities: Object.fromEntries(capabilitiesByHarness) };
  }

  async function get(ref: CoreIdentityRef) {
    const { identities, adapterCapabilities, harnessCapabilities } = await read({ includeDocument: true });
    const item = identities.find(item => item.ref.identity === ref.identity && item.ref.harness === ref.harness);
    if (!item) throw notFound("Identity not found.");
    return { ...withDocument(item), adapterCapabilities, harnessCapabilities };
  }

  async function readSingleIdentity(id: string) {
    await adaptersReady?.();
    const [identity, catalog, tagStore, records, marketIdentities] = await Promise.all([
      readResource(home, "identity", id).catch(error => missingResource(error, "Identity")) as Promise<Identity>,
      cache.read(["harness", "mcp", "combination", "gateway"]),
      readUserTagsFile(home),
      accounts.records(),
      readMarketIdentityIds(home),
    ]);
    const resources = [identity, ...catalog.resources];
    const adaptersByTarget = adapterCapabilitiesByTarget();
    const harness = catalog.resources.find((row): row is Harness => row.kind === "harness" && row.id === identity.harness);
    const peers = harness ? catalog.resources.filter((row): row is Harness =>
      row.kind === "harness" && row.targetId === harness.targetId && row.id !== harness.id) : [];
    const [skills, installation, peerPaths] = await Promise.all([
      cache.readSkills(referencedSkillIds(resources)),
      harness && inspectHarness(harness),
      Promise.all(peers.map(async row => ({ ...row, resolvedEntry: await realpath(row.entryPath).catch(() => undefined) }))),
    ]);
    resources.push(...skills.resources);
    const names = registeredHarnessDisplayNames(harness ? [{ ...harness, ...installation }, ...peerPaths] : []);
    const capabilitiesByHarness = new Map<string, AdapterCapabilitySummary>();
    if (harness && installation?.capabilities) capabilitiesByHarness.set(harness.id, installation.capabilities);
    const item = await project(identity, { includeDocument: true }, {
      resources: withHarnessDisplayNames(resources, names), tagStore, marketIdentities, adaptersByTarget, capabilitiesByHarness,
      accountById: new Map(records.map(account => [account.id, account])),
    });
    return { ...withDocument(item), adapterCapabilities: Object.fromEntries(adaptersByTarget),
      harnessCapabilities: Object.fromEntries(capabilitiesByHarness) };
  }

  async function write(id: string, document: Document, createOnly: boolean, userTags?: string[], replace = false,
    supply?: { targetId: string; entries: SupplyPoolEntry[]; expected?: Document }) {
    if (createOnly) await assertIdentityIdAvailable(home, id);
    const commit = async () => {
      if (supply?.entries.length && supply.expected && !isDeepStrictEqual((await readResource(home, "identity", id)).document, supply.expected))
        throw conflict("身份配置已更改，请重新预览。", { code: "MERGE_STATE_CHANGED" });
      await writeResource(home, "identity", id, document, { createOnly, replace });
    };
    const save = async () => {
      if (userTags === undefined) await commit();
      else await tags.update("identity", id, userTags, commit);
    };
    if (supply?.entries.length) await supplyPools.withEntries(supply.targetId, supply.entries, save);
    else await save();
    changed({ kind: "identity", id });
    if (supply) await supplyPools.refreshLeases(supply.targetId);
    return readSingleIdentity(id);
  }

  async function validateSavedRoute(identity: Identity, previous?: Identity) {
    const route = resolveSessionRoute(identity);
    if (route.mode === "native") return;
    if (!identity.harness) throw failedPrecondition("Configure a Harness for this identity first.", { code: "HARNESS_UNCONFIGURED" });
    if (identity.harness === previous?.harness && isDeepStrictEqual(route, resolveSessionRoute(previous))) return;
    await adaptersReady?.();
    const harness = await readResource(home, "harness", identity.harness).catch(error => missingResource(error, "Harness")) as Harness;
    const { capabilities } = await inspectHarness(harness);
    const adapter = chase.listAdapters().find(row => row.targetId === harness.targetId);
    const caps = capabilities ?? (adapter && summarizeHarnessCapabilities(adapter.capabilities));
    const gateway = route.mode === "gateway"
      ? await readResource(home, "gateway", route.gatewayId).catch(error => missingResource(error, "Gateway")) as Gateway : undefined;
    const account = route.mode === "account" ? (await accounts.records()).find(row => row.id === route.accountId) : undefined;
    if (route.mode === "account-pool" && await supplyPools.persisted(harness.targetId)) return;
    validateIdentityRoute(route, harness, caps, gateway, account);
  }

  async function supplyChange(identity: Identity, document: Document, current?: Identity) {
    if (!identity.harness) {
      if (identity.supply) for (const field of ["gateway", "accountId", "accountPool"]) document[field] = undefined;
      return;
    }
    const harness = await readResource(home, "harness", identity.harness).catch(error => missingResource(error, "Harness")) as Harness;
    const { resources } = await cache.read(["gateway"]);
    const gateways = resources.filter((row): row is Gateway => row.kind === "gateway");
    const gateway = gateways.find(row => row.id === identity.gateway);
    if (gateway && isExternalGateway(gateway)) {
      if (identity.supply) throw invalidArgument("External gateway identities use their direct endpoint.");
      return;
    }
    const projection = projectIdentitySupply({ ...identity, supply: undefined }, harness.targetId, gateways);
    const newIdentity = !current && resolveSessionRoute(identity).mode === "native";
    const selected = identity.supply ?? (projection.projectedEntry ? projection.supply : undefined) ??
      (newIdentity ? { mode: "follow-base" as const } : undefined);
    if (!selected) return;
    // Removing a managed account leaves harmless force-off references in saved identities.
    if (selected.mode === "follow-base" && selected.overrides) {
      const off = Object.entries(selected.overrides).filter(([id, value]) => id.startsWith("acct:") && value === "off" &&
        current?.supply?.overrides?.[id] === "off" && id !== `acct:${nativeHarnessAccountId(harness.targetId)}`);
      if (off.length) {
        const known = new Set((await accounts.records()).map(row => `acct:${row.id}`));
        for (const [id] of off) if (!known.has(id)) {
          delete selected.overrides[id];
          delete selected.entryThresholdsOverride?.[id];
          selected.orderOverride = selected.orderOverride?.filter(entry => entry !== id);
        }
        if (!Object.keys(selected.overrides).length) delete selected.overrides;
        if (!Object.keys(selected.entryThresholdsOverride ?? {}).length) delete selected.entryThresholdsOverride;
        if (!selected.orderOverride?.length) delete selected.orderOverride;
      }
    }
    let additional = projection.projectedEntry;
    if (current?.gateway && !current.supply && selected.mode === "locked-whitelist") {
      const prefix = `gw:${current.gateway}:`;
      let pending = selected.whitelist?.filter(id => id.startsWith(prefix)) ?? [];
      if (pending.length > 1) {
        const { pool } = await supplyPools.get(harness.targetId);
        pending = pending.filter(id => !pool.entries.some(entry => entry.id === id));
      }
      if (pending.length === 1) {
        const model = pending[0].slice(prefix.length);
        additional = projectIdentitySupply({ ...current, model }, harness.targetId, gateways).projectedEntry;
      }
    }
    const entries = await supplyPools.validateIdentity({ ...identity, supply: selected }, harness.targetId, additional, current?.accountId);
    document.supply = selected;
    for (const field of ["gateway", "accountId", "accountPool"]) document[field] = undefined;
    return { targetId: harness.targetId, entries, expected: current?.document };
  }

  async function save({ id, document: raw, create, userTags: rawTags, expectedDocument, preservePublicLabels, replaceDocument }: IdentitySaveInput) {
    const marketAdopted = !create && (await readMarketIdentityIds(home)).has(id);
    const document = identityDocument(id, raw, { preservePublicLabels: preservePublicLabels || marketAdopted });
    const identity = parseJson("identity", id, document) as Identity;
    const userTags = rawTags === undefined ? undefined : normalizeUserTags(rawTags);
    if (create) {
      if (!identity.supply) await validateSavedRoute(identity);
      delete document[MARKET_MARKER];
      return write(id, document, true, userTags, false, await supplyChange(identity, document));
    }
    await requireIdentityFile(home, id);
    const current = await readResource(home, "identity", id) as Identity;
    if (expectedDocument !== undefined && !isDeepStrictEqual(current.document, expectedDocument)) {
      throw conflict("身份配置已更改，请重新预览。", { code: "MERGE_STATE_CHANGED" });
    }
    if (!identity.supply && (raw.supply === null || resolveSessionRoute(identity).mode !== "native")) document.supply = undefined;
    if (!identity.supply) await validateSavedRoute(identity, current);
    const supply = await supplyChange(identity, document, current);
    if ((current as Identity).permissionMode !== undefined) await pinLegacyIdentityPermission?.(id);
    document[MARKET_MARKER] = current.document[MARKET_MARKER];
    if (!replaceDocument || document.marketRecommendations === undefined) {
      document.marketRecommendations = (current as Identity).marketRecommendations;
    }
    if (replaceDocument) return write(id, document, false, userTags, true, supply);
    if ((document[MARKET_MARKER] || marketAdopted) && (!Array.isArray(document.categories) || !document.categories.length) && current.categories?.length) {
      document.categories = current.categories;
    }
    if (marketAdopted && !Object.hasOwn(raw, "tags") && Array.isArray(current.document.tags) && current.document.tags.length) {
      const preserved = identityDocument(id, { specVersion: "1", harness: document.harness, tags: current.document.tags }, { preservePublicLabels: true }).tags;
      if (preserved) document.tags = preserved;
    }
    const patch = { ...clearedFields, ...document };
    if (!document[MARKET_MARKER] && !marketAdopted) {
      for (const field of ["tags", "categories"] as const) {
        if (!Object.hasOwn(raw, field)) delete patch[field];
        else if (!preservePublicLabels) patch[field] = raw[field];
      }
    }
    return write(id, patch, false, userTags, false, supply);
  }

  async function withCombination(tools: Selection[], combinationId: string) {
    await readResource(home, "combination", combinationId).catch(error => missingResource(error, "Combination"));
    if (tools.some(tool => tool.kind === "combination" && tool.id === combinationId)) return tools;
    return [...tools, { kind: "combination", id: combinationId } satisfies Selection];
  }

  async function attachCombination({ identity, combinationId }: IdentityAttachCombinationInput) {
    await requireIdentityFile(home, identity);
    const { document } = await readResource(home, "identity", identity);
    const tools = (document.tools ?? []) as Selection[];
    const updated = await withCombination(tools, combinationId);
    return updated === tools ? get({ identity }) : write(identity, { tools: updated }, false);
  }

  async function copy({ newId, name, combinationId, ...ref }: IdentityCopyInput) {
    const source = await get(ref);
    const document = identityDocument(newId, { ...source.document, ...(name !== undefined && { name }) });
    delete document[MARKET_MARKER];
    delete document.marketRecommendations;
    if (combinationId !== undefined)
      document.tools = await withCombination((document.tools ?? []) as Selection[], combinationId);
    let userTags: string[];
    try { userTags = normalizeUserTags(source.userTags); }
    catch { throw failedPrecondition("源身份的标签超过保存上限，请先整理后再复制。", { code: "IDENTITY_TAGS_LIMIT" }); }
    return write(newId, document, true, userTags);
  }

  async function remove({ identity, removeBrowsers }: IdentityRemoveInput) {
    const file = await requireIdentityFile(home, identity);
    const browserRoot = join(home, "browsers");
    if (removeBrowsers) {
      const directory = await lstat(browserRoot).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (directory && !directory.isDirectory()) throw invalidArgument("Expected a regular browser profiles directory.");
    }
    await unlink(file);
    changed({ kind: "identity", id: identity });
    await tags.update("identity", identity).catch(() => undefined);
    if (removeBrowsers) await rm(join(browserRoot, identity), { recursive: true, force: true });
    return { removed: true as const };
  }

  async function setUserTags({ userTags: raw, ...ref }: IdentityUserTagsInput): Promise<IdentityUserTagsResult> {
    const [kind, id] = ref.identity === undefined ? ["harness", ref.harness] as const : ["identity", ref.identity] as const;
    await readResource(home, kind, id).catch(error => missingResource(error, "Identity"));
    const userTags = normalizeUserTags(raw);
    await tags.update(kind, id, userTags);
    return { ref, userTags };
  }

  return {
    "identities.derive": params => writes.run(async () => {
      const { source, id, name, model, route, contextWindowTokens, reasoningEffort: requestedEffort } =
        parseWithSchema(deriveInput, params, "identities.derive");
      const ref = source.kind === "identity" ? { identity: source.identityId } : { harness: source.harnessId };
      const { resources, records, adapterCapabilities, harnessCapabilities } = await read({});
      const { identity, harness } = resolveIdentity(resources, ref, {}, true);
      if (!harness || (source.kind === "identity" && !identity)) throw notFound("Identity source or engine was not found.");
      const previous = resolveSessionRoute(identity), selected = route ?? previous;
      const gateway = selected.mode === "gateway" ? resources.find((row): row is Gateway => row.kind === "gateway" && row.id === selected.gatewayId) : undefined;
      const caps = harnessCapabilities[harness.id] ?? adapterCapabilities[harness.targetId];
      const account = selected.mode === "account" ? records.find(({ id }) => id === selected.accountId) : undefined;
      const followPool = selected.mode === "account-pool" && (!route || !!await supplyPools.persisted(harness.targetId));
      const gatewayProtocol = followPool ? undefined
        : validateIdentityRoute(selected, harness, caps, gateway, account);
      const { description, avatar, systemPrompt, tools } = identity ?? {};
      let reasoningEffort = requestedEffort ?? identity?.reasoningEffort;
      if (requestedEffort !== undefined && caps?.reasoningEfforts?.length && !caps.reasoningEfforts.includes(requestedEffort))
        reasoningEffort = undefined;
      const defaultModel = gateway && isProviderGateway(gateway)
        ? (resolveProviderModelEndpoint(gateway, undefined, gatewayProtocol).endpoint.defaultModel ?? gateway.defaultModel)
        : gateway?.defaultModel;
      const document = identityDocument(id, { specVersion: "1", name, harness: harness.id, description, avatar, systemPrompt, reasoningEffort, tools,
        contextWindowTokens,
        model: model ?? (JSON.stringify(selected) === JSON.stringify(previous) ? identity?.model ?? defaultModel : defaultModel),
        ...(selected.mode === "gateway" && { gateway: selected.gatewayId }),
        ...(selected.mode === "account" && { accountId: selected.accountId }),
        ...(selected.mode === "account-pool" && (followPool ? { supply: { mode: "follow-base" } } : { accountPool: true })),
        ...(selected.mode === "native" && { supply: route
          ? { mode: "locked-whitelist", whitelist: [`acct:${nativeHarnessAccountId(harness.targetId)}`] } : { mode: "follow-base" } }) });
      try { return displayIdentity(await write(id, document, true, undefined, false, selected.mode === "gateway" && gateway && !isExternalGateway(gateway)
        ? await supplyChange(parseJson("identity", id, document) as Identity, document) : undefined)); }
      catch (error) {
        if (isVortexError(error) && error.code === "ALREADY_EXISTS") throw alreadyExists("Identity ID is already in use.", { code: "ID_EXISTS" });
        throw error;
      }
    }),
    "identities.deriveCatalog": async params => {
      parseWithSchema(z.strictObject({}), params ?? {}, "identities.deriveCatalog");
      const { identities, resources, records, adapterCapabilities, harnessCapabilities } = await read({});
      const harnesses = resources.flatMap(row => row.kind === "harness" ? [{
        id: row.id, name: row.label ?? row.name, targetId: row.targetId,
        ...(row.nativeExtensions === false && { nativeExtensions: false as const }),
        ...(row.defaultModel !== undefined && { defaultModel: row.defaultModel }),
        ...(row.defaultReasoningEffort !== undefined && { defaultReasoningEffort: row.defaultReasoningEffort }),
      }] : []);
      const allGateways = resources.filter((row): row is Gateway => row.kind === "gateway");
      const gatewayById = new Map(allGateways.map(row => [row.id, row]));
      const gateways = allGateways.map(row => {
        const entryKind = row.entryKind ?? "provider";
        const base = {
          id: row.id, name: row.name, entryKind,
          ...(row.protocol !== undefined && { protocol: row.protocol }),
          ...(row.defaultModel !== undefined && { defaultModel: row.defaultModel }),
          protocols: getGatewayIngressProtocols(row),
          nativeProtocols: resolveGatewayNativeProtocols(row, gatewayById),
        };
        if (isGatewayGroup(row)) {
          const allRoutes = row.virtualModels?.length ? row.virtualModels.flatMap(vm => vm.routes) : row.routes;
          const routeCount = allRoutes.filter(r => r.enabled !== false).length;
          const virtualModelCount = row.virtualModels?.length
            ? row.virtualModels.filter(isAvailableVirtualModel).length : undefined;
          return {
            ...base,
            routeCount,
            ...(virtualModelCount !== undefined && { virtualModelCount }),
            models: collectGroupModels(row, allGateways),
          };
        }
        if (!isProviderGateway(row)) {
          return {
            ...base,
            models: row.models?.map(({ id, contextLength, maxOutputTokens }) => ({
              id,
              ...(contextLength !== undefined && { contextLength }),
              ...(maxOutputTokens !== undefined && { maxOutputTokens }),
              protocols: [row.protocol],
            })),
          };
        }
        return {
          ...base,
          defaultModelsByProtocol: Object.fromEntries(resolveProviderProtocolEndpoints(row)
            .filter(({ defaultModel }) => defaultModel !== undefined).map(({ protocol, defaultModel }) => [protocol, defaultModel])),
          models: collectProviderModels(row).map(({ id, protocol, protocols, contextLength, maxOutputTokens }) => ({
            id, protocol, protocols,
            ...(contextLength !== undefined && { contextLength }),
            ...(maxOutputTokens !== undefined && { maxOutputTokens }),
          })),
        };
      });
      return { harnesses, gateways,
        accounts: records.flatMap(account => harnesses.filter(harness => harness.targetId === account.targetId)
          .map(harness => ({ id: account.id, label: account.label, harnessId: harness.id, ...(account.isNative && { isNative: true as const }) }))),
        sources: identities.filter(item => !item.default && !item.pendingSetup).map(displayIdentity),
        adapterCapabilities, harnessCapabilities,
        adapterProtocols: Object.fromEntries(Object.entries(adapterCapabilities).map(([id, caps]) => [id, caps.supportedModelProtocols])) };
    },
    "identities.list": async (params): Promise<IdentitiesListResult> => {
      const { identities, issues } = await read(parseWithSchema(listInput, params ?? {}, "identities.list"));
      return { identities, issues };
    },
    "identities.catalog": async (params, caller): Promise<IdentitiesCatalogResult> => {
      parseWithSchema(catalogInput, params ?? {}, "identities.catalog");
      const { identities, issues, resources, adapterCapabilities, harnessCapabilities, tagStore, nativeLinks } =
        await read({ includeDocument: true }, true);
      const tools: IdentityCatalogTool[] = resources
        .filter((resource): resource is Skill | Mcp | Combination =>
          resource.kind === "skill" || resource.kind === "mcp" || resource.kind === "combination")
        .map((resource) => {
          const userTags = resolveResourceUserTags(tagStore, resource.kind, resource.id);
          const harnessSource =
            resource.kind === "skill"
              ? nativeLinks.skills[resource.id]
              : resource.kind === "mcp"
                ? readMcpHarnessSource(resource.document) ?? nativeLinks.mcps[resource.id]
                : undefined;
          return {
            ...resource,
            userTags,
            ...(harnessSource ? { harnessSource } : {}),
            ...(resource.kind === "combination" ? { itemCount: resource.items.length } : {}),
            ...(resource.kind === "mcp" ? { missingSecretCount: missingSecretCount(resource) } : {}),
          };
        });
      const allGateways = resources.filter((resource): resource is Gateway => resource.kind === "gateway");
      const gatewayById = new Map(allGateways.map(row => [row.id, row]));
      const catalogGateways: IdentityCatalogGateway[] = allGateways.map(row => ({
        ...row,
        protocols: getGatewayIngressProtocols(row),
        nativeProtocols: resolveGatewayNativeProtocols(row, gatewayById),
        ...(isGatewayGroup(row) ? { aggregatedModels: collectGroupModels(row, allGateways) } : {}),
      }));
      return {
        identities: identities.map(withDocument),
        harnesses: resources.filter((resource): resource is Harness => resource.kind === "harness"),
        tools,
        toolingConfigAvailable: Boolean(leasePlugin && toolingProvider?.()) &&
          canCallCore("identities.tool.get", caller, authority) && canCallCore("identities.tool.save", caller, authority),
        gateways: catalogGateways,
        adapterProtocols: Object.fromEntries(Object.entries(adapterCapabilities).map(([id, caps]) => [id, caps.supportedModelProtocols])),
        adapterCapabilities, harnessCapabilities,
        issues,
      };
    },
    "identities.get": params => get(parseWithSchema(getInput, params, "identities.get")),
    "identities.tool.get": params => callTooling<InlineToolDetail>("core.tool.get",
      parseWithSchema(inlineToolGetInput, params, "identities.tool.get")),
    "identities.tool.save": async params => {
      const { kind, id } = parseWithSchema(inlineToolRef, params, "identities.tool.save");
      const result = await callTooling<InlineToolSaveResult>("core.tool.save", params);
      changed({ kind, id });
      return result;
    },
    "identities.save": params => writes.run(() => save(parseWithSchema(saveInput, params, "identities.save"))),
    "identities.copy": params => writes.run(() => copy(parseWithSchema(copyInput, params, "identities.copy"))),
    "identities.attachCombination": params => writes.run(() => attachCombination(parseWithSchema(attachInput, params, "identities.attachCombination"))),
    "identities.remove": params => writes.run(() => remove(parseWithSchema(removeInput, params, "identities.remove"))),
    "identities.userTags.set": params => writes.run(() => setUserTags(parseWithSchema(userTagsInput, params, "identities.userTags.set"))),
  } satisfies Record<"identities.list" | "identities.tool.get" | "identities.tool.save" | (typeof IDENTITY_CORE_METHODS)[number], RpcHandler>;
}
