import { realpath, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import semver from "semver";
import {
  DETAIL_CODES, QUOTA_AUTO_REFRESH_OFFLINE_MS, QUOTA_AUTO_REFRESH_ONLINE_MS, UNOBSERVED_QUOTA_AT, callerKey, classifyQuotaState,
  failedPrecondition,
  forbidden,
  invalidArgument,
  isValidAccountFingerprint,
  isValidHikooId,
  isValidPluginId,
  isValidQuotaBucket,
  isPeriodicQuotaWindow,
  isRuntimeQuotaCooldown,
  isVortexError,
  nativeHarnessAccountId,
  needsSubscriptionRecheck,
  normalizeModelFamilyBucket,
  normalizeQuotaBuckets,
  notFound,
  notSupported,
  quotaScopeKey,
  projectQuotaForModel,
  resolveModelQuotaBucketsFromCatalog,
  assertLocalMediaConnection,
  runtimeQuotaCooldownEndsAt,
  type BuiltinMcpListResult,
  type DesktopRestartTarget,
  type ExternalMcpStatusResult,
  type GatewayQuotaSnapshot,
  type HarnessRecoverResult,
  type HarnessModelCatalogEntry,
  type HarnessModelQuotaResolution,
  type NotificationCenterSnapshot,
  type HarnessMcpServer,
  type HarnessAdapter,
  type HarnessInstallation,
  type HarnessConfigureGatewayResult,
  type HarnessesListModelsResult,
  type HarnessReadQuotaOptions,
  type HarnessQuotaUpdate,
  type HarnessAccountPoolRefreshResult,
  type HarnessAccountRecord,
  type HostMcpStaleStatus,
  type PluginModule,
  type QuotaChangedEvent,
  type QuotaGetResult,
  type QuotaListResult,
  type QuotaRefreshInput,
  type QuotaScopeKind,
  type RpcCallContext,
  type RpcHandler,
  type UnifiedQuotaSnapshot,
  type UiPreferences,
  type WorkspaceServicesChangedEvent,
} from "@hikoo-core/ai-law-contracts";
import {
  checkId,
  configDigest,
  freezeTools,
  gatewayDestinationDigest,
  isExternalGateway,
  isSupplyEntryId,
  normalizeUserTags,
  object,
  readCatalog,
  readResource,
  removeResource,
  resolveSessionRoute,
  resolveIdentity,
  resolveTools,
  string as nonEmptyString,
  writeResource,
  type Binding,
  type Harness,
  type Mcp,
  type Selection,
  type ResolvedTool,
  type Resource,
} from "@hikoo-core/ai-scroll-spec";
import type { ChaseRuntime, SessionPlan } from "@hikoo-core/ai-chase-runtime";
import { findPathExecutables, isExecutableFile, KeyedSerialQueue, nonEmptyStringSchema, parseWithSchema, readJsonFile, redactSecrets, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import { checkMcp } from "./mcp-check.js";
import { gatewayCommitSchema, legacyHarnessDigest, SecretVault, type ConfirmedHarnessMeta } from "./vault.js";
import { MemberKeys } from "./member-keys.js";
import { SessionPlanner, type PluginLease } from "./sessions.js";
import { ensureMemberDirectory, registeredWorkspace } from "./session-records.js";
import type { SessionHistory } from "./session-history.js";
import { accountQuotaProfiles, cleanProfilesPath, existingQuotaProfile, reference, type Services } from "./session-helpers.js";
import { ensureAccountDir, existingAccountDir, HarnessAccountManager, poolInput, resolvePoolInput } from "./harness-accounts.js";
import { GatewayAuthManager } from "./gateway-auth.js";
import { PlatformAccountGateway } from "./platform-auth.js";
import { HostTextService } from "./host-text.js";
import { Locations } from "./locations.js";
import { WorkspaceLocations, type WorkspaceDesktopServices } from "./workspace-locations.js";
import { LocalMediaServer } from "./local-media-server.js";
import { checkRunRoot } from "./material-root.js";
import { Harnesses } from "./harnesses.js";
import { canRestartDesktop, invalidateHarnessCapabilities, readHarnessInstallation } from "./harness-capabilities.js";
import { hashFileSha256, inspectBinaryTrust } from "./harness-signature.js";
import { bindHarness, harnessApproval, isSameInstallSource, matchesCodeSignature, matchesHarnessAdapter, resolveHarnessEntry,
  safeHarnessFile, untrustedHarnessDirectories, versionedHarnessPath,
  type HarnessBinding, type HarnessPreview, type HarnessRegistration } from "./harness-trust.js";
import { importAvatar } from "./avatars.js";
import { NetworkService } from "./network-service.js";
import { UserTagsService } from "./user-tags-service.js";
import { identityMethods } from "./identities-service.js";
import { CatalogCache } from "./catalog-cache.js";
import { parseSupplyEntry, SupplyPools } from "./supply-pools.js";
import { assertCorePolicy, canConfirmHarness, type CoreAuthority, type CoreMethod, type CORE_BASE_POLICY } from "./core-policy.js";
import { TerminalService, type TerminalServices } from "./terminal-service.js";
import { isActiveRuntimeQuotaCooldown, isSuccessfulQuotaRead, QuotaStore, storedQuotaScope } from "./quota-store.js";
import { QuotaSubscriptions, subscriptionOverrideSchema } from "./quota-subscriptions.js";
import { QuotaConsumptionStore } from "./quota-consumption-store.js";
import { normalizeTurnUsage, projectRuntimeUsage, TurnUsageStore } from "./turn-usage-store.js";
import { UnifiedUsageService } from "./unified-usage.js";
import { usageAccountBindings } from "./usage-merge.js";
import type { NativeUsageReader } from "./usage-native-scanner.js";
import { Notifications } from "./notifications.js";
import type { RemoteNodeGateway } from "./remote-node-gateway.js";
import type { RemoteNodePool } from "./remote-node-pool.js";
import { RemoteNodeCapabilities } from "./remote-node-capabilities.js";
import { remoteMemberOwner } from "./remote-member-host.js";
import type { RuntimeActivityMonitor } from "./runtime-activity.js";
import { WorkspaceServiceSupervisor } from "./workspace-service-supervisor.js";

const quotaScope = z.enum([...storedQuotaScope.options, "gateway"]);
const quotaListInput = z.strictObject({ scope: quotaScope.optional() });
const quotaGetInput = z.strictObject({ scope: quotaScope, scopeId: hikooIdSchema,
  bucket: z.string().refine(isValidQuotaBucket).optional() });
const quotaRefreshInput = quotaGetInput.extend({ auto: z.boolean().optional() });
const subscriptionSetInput = quotaGetInput.omit({ bucket: true }).extend({ value: subscriptionOverrideSchema.nullable() });
const subscriptionListInput = z.strictObject({ scope: z.literal("gateway") });
const poolRefreshInput = poolInput.extend({ auto: z.boolean().optional() });
const MAX_AUTO_QUOTA_CONCURRENCY = 3;
const QUOTA_OFFLINE_FALLBACK_AGE_MS = 30 * 60_000;
const quotaAutoBackoffTiming = {
  transient: { base: 60_000, max: 30 * 60_000 },
  parse: { base: 10 * 60_000, max: 60 * 60_000 },
};
const externalKeyStatusInput = z.strictObject({ gatewayIds: z.array(hikooIdSchema).optional() });
const externalKeyIdInput = z.strictObject({ gatewayId: hikooIdSchema });
const externalKeySetInput = externalKeyIdInput.extend({
  value: z.string().refine(value => Boolean(value.trim()) && !/[\x00\r\n]/.test(value)),
});
const runtimeUsageInput = z.strictObject({
  workspaceId: hikooIdSchema.optional(), range: z.enum(["today", "7d", "30d", "90d"]).default("90d"),
  includeGateway: z.boolean().default(false),
});
const wizardText = z.string().trim().min(1).max(160).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const configureGatewayInput = z.strictObject({
  targetId: hikooIdSchema,
  baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/v1)?\/?$/).refine(value => URL.canParse(value)),
  modelId: wizardText, modelName: wizardText.optional(), apiKey: z.string().regex(/^sk-hikoo-g-[a-f0-9]{24}-[a-f0-9]{64}$/).optional(),
  phase: z.enum(["probe", "commit"]).optional(),
  probeToken: z.string().regex(/^hikoo-loopback-probe-[a-f0-9]{24}$/).optional(),
  protocol: z.enum(["openai-chat", "openai-responses", "anthropic-messages"]).optional(), timeoutMs: z.number().int().positive().max(660_000).optional(),
}).refine(({ phase, probeToken, apiKey }) => {
  if (phase === "probe") return Boolean(probeToken) && apiKey === undefined;
  if (phase === "commit") return Boolean(apiKey && probeToken);
  return probeToken === undefined;
}, "Invalid gateway wizard credentials for this phase.");
const wizardResult = z.object({
  ok: z.boolean(), saved: z.boolean(), stage: wizardText,
  stages: z.array(z.object({ stage: wizardText, status: z.enum(["done", "skipped", "waiting-login", "aborted", "failed"]),
    detail: z.string().max(1024).optional() })).max(24),
  requiresLogin: z.boolean().optional(), errorCode: z.enum(["LOGIN_REQUIRED", "LOOPBACK_ABORT", "UNSUPPORTED", "DRIVER_UNAVAILABLE", "FAILED"]).optional(),
  message: z.string().max(1024).optional(),
});
const listModelsInput = z.strictObject({ harnessId: hikooIdSchema, accountId: hikooIdSchema.optional() });
const resolveModelBucketsInput = z.strictObject({ targetId: hikooIdSchema, model: nonEmptyStringSchema });
const MAX_MODEL_BUCKET_CACHE = 256;
const modelDiscoveryTimeoutMs = 60_000;
type QuotaChase = Pick<ChaseRuntime, "onSessionQuota" | "sessionQuotaScope" | "clearSessionQuotaScope" | "quotaScopeEpoch" |
  "sessionRecordId" | "turnStartedAt" | "onSessionEvent" | "findLiveHistory" | "tuiPlan" | "readActiveSessionQuota" | "sessionModel" |
  "sessionQuotaBucketMode" | "hasActiveQuotaTurn" | "adapters" | "rebindSupply" | "getSession" | "sessionSupply">;
type StoredQuotaScope = z.infer<typeof storedQuotaScope>;
type StoredQuotaInput = QuotaRefreshInput & { scope: StoredQuotaScope; offlineOnly?: boolean };
type StoredQuotaTarget = Pick<StoredQuotaInput, "scope" | "scopeId">;
type RegisteredHarness = Awaited<ReturnType<Harnesses["list"]>>["harnesses"][number];
const quotaProbeSkipped = Symbol("quota probe skipped");
type GatewayQuotaReport = Omit<GatewayQuotaSnapshot, "state"> & { state: GatewayQuotaSnapshot["state"] | "rate_limited" };

function projectQuotaScope(snapshot: UnifiedQuotaSnapshot, scope: StoredQuotaScope, scopeId: string): UnifiedQuotaSnapshot {
  return snapshot.scope === scope && snapshot.scopeId === scopeId ? snapshot : { ...snapshot, scope, scopeId };
}

function primaryNativeHarness(targetId: string, resources: readonly Resource[]): Harness | undefined {
  let primary: Harness | undefined;
  for (const row of resources) {
    if (row.kind !== "harness" || row.targetId !== targetId || row.nativeExtensions === false) continue;
    if (row.id === targetId) return row;
    if (!primary || row.id < primary.id) primary = row;
  }
  return primary;
}

function quotaCrossedReset(snapshot: HarnessQuotaUpdate, now: number, exhaustedOnly: boolean): boolean {
  const sampled = Date.parse(snapshot.checkedAt);
  const crossed = (at?: string) => {
    const reset = Date.parse(at ?? "");
    return sampled < reset && reset <= now;
  };
  return crossed(snapshot.resetsAt) || Boolean(snapshot.windows?.some(window =>
    isPeriodicQuotaWindow(window, snapshot.source) && crossed(window.resetsAt) &&
    (!exhaustedOnly || classifyQuotaState({ windows: [window] }) === "exhausted")));
}

function declaredMcpSecretKeys({ config }: Mcp) {
  return Object.entries(config.type === "stdio" ? config.env : config.headers)
    .flatMap(([key, value]) => typeof value === "string" ? [] : [key]);
}

type Destination = { harness: Harness; entry: string; provider: string };
type HarnessDestination<T extends HarnessRegistration = Harness> = { harness: T; entry: string; root: string; provider: string; adapter: HarnessAdapter };
type VerifyOfficialAdapter = (targetId: string, provider: string, adapter: HarnessAdapter) => Promise<boolean> | boolean;

function sameOrNewerHarnessEntry(previous: string, current: string): boolean {
  if (previous === current) return true;
  if (!isSameInstallSource(previous, current)) return false;
  const version = versionedHarnessPath(previous)?.version;
  const next = versionedHarnessPath(current)?.version;
  return !version || (!!next && semver.gte(next, version));
}
interface RunRecord {
  callerId: string;
  owner: { ref: string; label: string };
  materialsId: string;
  skillCount: number;
  mcpCount: number;
  createdAt: string;
  root: string;
  attached: boolean;
}
function rpcString(value: unknown, name: string): string {
  if (typeof value !== "string") throw invalidArgument(name + " must be a string.");
  return value;
}

export class OpenResources {
  downloadProxy(target: URL) { return this.network.downloadProxy(target); }
  private readonly runs = new Map<string, RunRecord>();
  private readonly runWriter = new SerialQueue();
  private readonly sessions: SessionPlanner;
  private readonly supplyPools: SupplyPools;
  private readonly locations: Locations;
  private readonly workspaceLocations: WorkspaceLocations;
  private readonly localMedia = new LocalMediaServer();
  private readonly workspaceServices: WorkspaceServiceSupervisor;
  private readonly terminals?: TerminalService;
  readonly harnessAccounts: HarnessAccountManager;
  private readonly chase: QuotaChase;
  private readonly adaptersReady?: () => Promise<unknown>;
  private readonly quota: QuotaStore;
  private readonly subscriptions: QuotaSubscriptions;
  private readonly emitQuota?: (payload: QuotaChangedEvent) => void;
  private readonly quotaConsumption: QuotaConsumptionStore;
  private readonly nativeQuotaMirrors = new Map<string, string>();
  private readonly quotaFingerprints = new KeyedSerialQueue();
  private readonly quotaAutoBackoff = new Map<string, { kind: "transient" | "parse"; delayMs: number; untilMs: number }>();
  private readonly quotaAutoOnlineAt = new Map<string, number>();
  private readonly quotaAutoPending = new Map<string, symbol>();
  private readonly quotaAutoWaiting: Array<(acquired: boolean) => void> = [];
  private quotaAutoActive = 0;
  private quotaAutoRefresh = true;
  private quotaPollingReady = false;
  private quotaPolling = false;
  private quotaPollTimer?: ReturnType<typeof setInterval>;
  private closing = false;
  readonly turnUsage: TurnUsageStore;
  private readonly unifiedUsage: UnifiedUsageService;
  private readonly gatewayQuotaServices: Pick<Services, "gatewayProvider" | "leasePlugin">;
  private readonly gatewayWizards = new Set<string>();
  private readonly offQuota: () => void;
  readonly notifications: Notifications;
  private readonly reopening = new Map<string, { harnessId: string; operation: Promise<HarnessRecoverResult> }>();
  private readonly gatewayAuth: GatewayAuthManager;
  private readonly platformAccount: PlatformAccountGateway;
  private readonly hostText: HostTextService;
  private readonly harnesses: Harnesses;
  private readonly network: NetworkService;
  private readonly tags: UserTagsService;
  private readonly catalog: CatalogCache;
  private readonly identities: ReturnType<typeof identityMethods>;
  private readonly hostMcp: Record<"hostMcp.status" | "hostMcp.reload" | "hostMcp.builtin.list", RpcHandler>;
  private readonly adapterFor: (target: string) => HarnessAdapter;
  private readonly authority: CoreAuthority;
  private readonly isVerifiedOfficialAdapter: VerifyOfficialAdapter;
  private readonly inspectBinaryTrust: typeof inspectBinaryTrust;
  private readonly untrustedHarnessRoots: readonly string[];
  private readonly resourceChanged: (event: { kind: string; id?: string }) => void;
  private readonly harnessDiscoveries = new WeakMap<HarnessAdapter, Promise<HarnessInstallation[]>>();
  private readonly discoveredModelsByTarget = new Map<string, readonly HarnessModelCatalogEntry[]>();
  private readonly modelQuotaBucketCache = new WeakMap<HarnessAdapter, Map<string, readonly string[] | undefined>>();
  private readonly delegateSecretary?: (params: Record<string, unknown>, caller: RpcCallContext) => Promise<unknown> | unknown;
  private readonly requestRestart?: (caller: RpcCallContext) => Promise<{ restarting: true }> | { restarting: true };
  constructor(
    readonly home: string,
    private readonly vault: SecretVault,
    private readonly providerFor: (targetId: string) => string | Promise<string>,
    private readonly privateRoot: string,
    services: { adapterFor(target: string): HarnessAdapter; memberKeys: MemberKeys; daemonEndpoint?: string;
      chase: Pick<ChaseRuntime, "listAdapters"> & Services["chase"] & QuotaChase;
      adaptersReady?(): Promise<unknown>;
      nativeUsage?: NativeUsageReader;
      authority?: CoreAuthority;
      isVerifiedOfficialAdapter?: VerifyOfficialAdapter;
      inspectBinaryTrust?: typeof inspectBinaryTrust;
      untrustedHarnessDirectories?: readonly string[];
      memberOwner(caller: RpcCallContext): string;
      hostMcpStatus?(): { items: HostMcpStaleStatus[] };
      refreshHostMcp?(): Promise<void>;
      notificationsChanged?(snapshot: NotificationCenterSnapshot): void;
      listBuiltinMcp?(): Promise<BuiltinMcpListResult>;
      openDataChanged?(event: { kind: string; id?: string }): void;
      runtimeDir?: string;
      workspaceServicesChanged?(event: WorkspaceServicesChangedEvent): void;
      workspaceActivityChanged?(): void;
      gatewayProvider?(): string;
      toolingProvider?(): string | undefined;
      leasePlugin?(pluginId: string): Promise<PluginLease>;
      harnessAccounts?: Pick<ConstructorParameters<typeof HarnessAccountManager>[0], "adapterFor" | "emit">;
      quota?: { emit(payload: QuotaChangedEvent): void };
      gatewayAuth?: Partial<Pick<ConstructorParameters<typeof GatewayAuthManager>[0], "adapterFor" | "emit" | "openBrowser">>;
      terminals?: TerminalServices;
      workspaceDesktop?: WorkspaceDesktopServices;
      delegateSecretary?: OpenResources["delegateSecretary"];
      platformAccount?: Partial<Pick<ConstructorParameters<typeof PlatformAccountGateway>[0], "origin" | "callbackPath" | "contributionCallbackPath" | "allowedMarket" | "allowedEvaluation" | "emit" | "emitContributionAuth" | "openBrowser">>;
      requestRestart?(caller: RpcCallContext): Promise<{ restarting: true }> | { restarting: true } },
  ) {
    this.chase = services.chase;
    this.gatewayQuotaServices = { gatewayProvider: services.gatewayProvider, leasePlugin: services.leasePlugin };
    this.adaptersReady = services.adaptersReady;
    this.adapterFor = services.adapterFor;
    this.authority = services.authority ?? { isOfficial: () => false, hasPrivilege: () => false };
    this.isVerifiedOfficialAdapter = services.isVerifiedOfficialAdapter ?? (() => false);
    this.inspectBinaryTrust = services.inspectBinaryTrust ?? inspectBinaryTrust;
    this.untrustedHarnessRoots = services.untrustedHarnessDirectories ?? untrustedHarnessDirectories(home);
    this.catalog = new CatalogCache(home);
    const changed = this.resourceChanged = (event: { kind: string; id?: string }) => {
      this.catalog.invalidate(event.kind, event.id);
      services.openDataChanged?.(event);
    };
    this.workspaceServices = new WorkspaceServiceSupervisor(home, services.runtimeDir ?? join(home, "runtime"), {
      emit: services.workspaceServicesChanged, activityChanged: services.workspaceActivityChanged, openDataChanged: changed,
    });
    const MAX_QUOTA_TURNS = 512;
    const quotaTurns = new Map<string, {
      pool: StoredQuotaTarget; recordId?: string; messageId: string; startedAt: number; endedAt?: number;
      awaitingUsage?: boolean;
    }>();
    const quotaTurnKey = (sessionId: string, messageId: string) => `${sessionId}\0${messageId}`;
    const pruneQuotaTurns = (now = Date.now()) => {
      const cutoff = now - QUOTA_AUTO_REFRESH_OFFLINE_MS;
      for (const [key, turn] of quotaTurns) {
        if (turn.endedAt !== undefined && turn.endedAt < cutoff) {
          if (turn.awaitingUsage && this.turnUsage.hasPendingWrites) continue;
          turn.awaitingUsage = false;
          quotaTurns.delete(key);
        }
      }
      if (quotaTurns.size <= MAX_QUOTA_TURNS) return;
      for (const [key, turn] of quotaTurns) {
        if (quotaTurns.size <= MAX_QUOTA_TURNS) break;
        if (turn.endedAt !== undefined && !turn.awaitingUsage) quotaTurns.delete(key);
      }
    };
    const clearTurnAwaiting = (messageId: string | undefined, recordId: string | undefined) => {
      if (!messageId) return;
      for (const active of quotaTurns.values()) {
        if (active.messageId === messageId && (active.recordId === undefined || recordId === undefined || active.recordId === recordId))
          active.awaitingUsage = false;
      }
    };
    const quotaSources = new Map<string, { checkedAt: number; recordId: string }>();
    this.turnUsage = new TurnUsageStore(
      privateRoot,
      turn => {
        clearTurnAwaiting(turn.messageId, turn.recordId);
        void this.quotaConsumption.turnRecorded(turn).catch(() => console.warn("[throne:quota] Failed to settle quota consumption."));
      },
      capture => { clearTurnAwaiting(capture.messageId, capture.attribution.recordId); },
    );
    this.quotaConsumption = new QuotaConsumptionStore(privateRoot, {
      turns: now => this.turnUsage.settledEntries(now),
      activeTurns: pool => {
        pruneQuotaTurns();
        return [...quotaTurns.values()].filter(turn => turn.pool.scope === pool.scope && turn.pool.scopeId === pool.scopeId);
      },
      pricingRules: () => this.unifiedUsage.customModelPrices(),
      modelBuckets: (targetId, model) => this.resolveModelQuotaBuckets(targetId, model),
    });
    this.subscriptions = new QuotaSubscriptions(privateRoot);
    this.emitQuota = services.quota?.emit;
    this.quota = new QuotaStore(home, privateRoot, event => {
      this.publishQuota(event, event.snapshot === null);
      if (event.snapshot && event.snapshot.checkedAt !== UNOBSERVED_QUOTA_AT) void this.notifications.quota(event.snapshot)
        .catch(error => console.error("[throne:daemon] Could not update notifications:", error));
    }, undefined, (scope, scopeId, bucket) => {
      if (bucket === undefined) this.chase.clearSessionQuotaScope(scope, scopeId);
      const id = quotaScopeKey({ scope, id: scopeId, bucket });
      for (const map of [this.quotaAutoBackoff, this.quotaAutoOnlineAt, quotaSources]) {
        map.delete(id);
        if (bucket === undefined) for (const key of map.keys()) if (key.startsWith(id + ":")) map.delete(key);
      }
    }, (prev, next) => {
      const source = quotaSources.get(quotaScopeKey({ scope: next.scope, id: next.scopeId, bucket: next.bucket }));
      void this.quotaConsumption.observeTransition(prev, next, source?.checkedAt === Date.parse(next.checkedAt) ? source.recordId : undefined)
        .catch(() => console.warn("[throne:quota] Failed to save quota consumption."));
    });
    const offQuota = services.chase.onSessionQuota((id, { bucket: reportedBucket, servedModel, ...quota }) => {
      const scope = services.chase.sessionQuotaScope(id);
      if (!scope) return;
      const recordId = services.chase.sessionRecordId(id);
      const epoch = services.chase.quotaScopeEpoch(scope.scope, scope.scopeId);
      const bucket = scope.scope === "harness" && services.chase.sessionQuotaBucketMode(id) === "model-family"
        ? reportedBucket ?? normalizeModelFamilyBucket(servedModel ?? services.chase.sessionModel(id)) ?? scope.bucket : undefined;
      const generation = this.quota.scopeGeneration(scope.scope, scope.scopeId, bucket);
      const current = () => services.chase.quotaScopeEpoch(scope.scope, scope.scopeId) === epoch &&
        this.quota.scopeGeneration(scope.scope, scope.scopeId, bucket) === generation;
      void this.syncQuotaFingerprint(scope.scope, scope.scopeId, { current, verifyNativeLogin: isSuccessfulQuotaRead(quota) }).then(expected => {
        const liveScope = services.chase.sessionQuotaScope(id);
        if (this.closing || expected === null || quota.accountFingerprint !== expected || !current() ||
            (liveScope !== undefined && liveScope !== scope)) return;
        if (recordId) quotaSources.set(quotaScopeKey({ scope: scope.scope, id: scope.scopeId, bucket }),
          { recordId, checkedAt: Date.parse(quota.checkedAt) });
        this.quota.observe(scope.scope, scope.scopeId, { ...quota, ...(bucket !== undefined && { bucket }) });
      }).catch(() => {});
    });
    const offTurns = services.chase.onSessionEvent((id, event) => {
      if (event.type === "turn-started") {
        pruneQuotaTurns();
        const pool = services.chase.sessionQuotaScope(id);
        if (pool) quotaTurns.set(quotaTurnKey(id, event.messageId), {
          pool, recordId: services.chase.sessionRecordId(id), messageId: event.messageId,
          startedAt: services.chase.turnStartedAt(id, event.messageId) ?? Date.now(),
        });
      } else if (event.type === "session-closed") {
        const prefix = `${id}\0`, now = Date.now();
        for (const [key, turn] of quotaTurns) if (key.startsWith(prefix) && turn.endedAt === undefined) turn.endedAt = now;
        pruneQuotaTurns(now);
      } else if (event.type === "turn-completed" || event.type === "turn-failed") {
        const eventMessageId = event.type === "turn-completed" ? event.result.messageId : event.messageId;
        const key = quotaTurnKey(id, eventMessageId);
        let turn = quotaTurns.get(key);
        if (!turn) {
          const pool = services.chase.sessionQuotaScope(id);
          if (pool) {
            turn = {
              pool, recordId: services.chase.sessionRecordId(id), messageId: eventMessageId,
              startedAt: services.chase.turnStartedAt(id, eventMessageId) ?? Date.now(),
            };
            quotaTurns.set(key, turn);
          }
        }
        if (turn) {
          turn.endedAt = Date.now();
          const rawUsage = event.type === "turn-completed"
            ? (event.result.accepted ? event.result.turnUsage : undefined)
            : event.turnUsage;
          turn.awaitingUsage = rawUsage !== undefined && normalizeTurnUsage(rawUsage) !== undefined;
        }
        pruneQuotaTurns();
      }
    });
    this.offQuota = () => { offQuota(); offTurns(); quotaSources.clear(); quotaTurns.clear(); };
    this.tags = new UserTagsService(home, (c) =>
      c.callerKind === "host" || (c.callerKind === "plugin" && this.authority.isOfficial(c.callerId)), changed);
    this.harnesses = new Harnesses(home, vault, this.tags, (harness, allowAutoRenew) => this.previewHarness(harness, allowAutoRenew),
      async harness => {
        const { entry, provider } = await this.harnessDestination(harness);
        return bindHarness(harness, entry, provider, await this.inspectBinaryTrust(entry));
      }, services.chase, services.adaptersReady, changed,
      id => this.cachedQuota("harness", id), (id, switchedTargetId) => this.clearHarnessQuota(id, switchedTargetId));
    this.delegateSecretary = services.delegateSecretary;
    this.requestRestart = services.requestRestart;
    this.network = new NetworkService(home, vault, this.tags, changed, { privateRoot });
    this.harnessAccounts = new HarnessAccountManager({ home, privateRoot,
      adapterFor: async (target) => services.chase.adapters.get(target), emit: () => {},
      getQuota: account => this.cachedQuota("account", account.id, undefined, account),
      clearQuota: account => this.clearAccountQuota(account),
      flushQuotaInvalidations: () => this.quota.flushInvalidations(),
      resolveModelQuotaBuckets: (targetId, model) => this.resolveModelQuotaBuckets(targetId, model),
      ...services.harnessAccounts, confirm: (harness) => this.confirmSession(harness, [], false), terminals: services.terminals });
    this.supplyPools = new SupplyPools({ home, privateRoot, cache: this.catalog, changed, ...this.gatewayQuotaServices,
      accounts: () => this.harnessAccounts.records(), capabilities: targetId => services.chase.adapters.get(targetId)?.capabilities,
      quota: async (harness, account, model) => {
        const snapshot = account ? await this.cachedQuota("account", account.id, undefined, account) : null;
        const native = !account || account.isNative;
        const bucket = native && model && services.chase.adapters.get(harness.targetId)?.capabilities.quotaBuckets === "model-family"
          ? normalizeModelFamilyBucket(model) : undefined;
        const observed = bucket ? await this.cachedQuota("harness", harness.id, bucket) ?? snapshot
          : snapshot ?? (native ? await this.cachedQuota("harness", harness.id) : null);
        const modelId = model?.trim();
        const buckets = modelId ? (await this.resolveModelQuota(harness.targetId, modelId)).quotaBuckets : undefined;
        return observed ? projectQuotaForModel(observed, buckets) : observed;
      },
    });
    this.unifiedUsage = new UnifiedUsageService(privateRoot, {
      native: services.nativeUsage,
      runtime: now => this.turnUsage.entries(now),
      rememberGatewayBilling: evidence => this.turnUsage.rememberGatewayBilling(evidence),
      quotaConsumption: this.quotaConsumption,
      resources: async () => (await this.catalog.read(["workspace", "identity", "gateway"])).resources,
      accounts: async () => new Map((await this.harnessAccounts.records()).map(row => [row.id, row.label])),
      leasePlugin: services.leasePlugin && (id => {
        if (!this.authority.hasPrivilege(id, "gateway")) throw notSupported("The official gateway is unavailable.");
        return services.leasePlugin!(id);
      }),
    });
    this.identities = identityMethods({
      home, authority: this.authority, chase: services.chase, accounts: this.harnessAccounts, supplyPools: this.supplyPools, adaptersReady: services.adaptersReady,
      cache: this.catalog, tags: this.tags, changed, inspectHarness: harness => this.harnesses.inspect(harness),
      toolingProvider: services.toolingProvider, leasePlugin: services.leasePlugin,
      pinLegacyIdentityPermission: async identityId => {
        const groups = "hikoo.as-ai-has-written";
        if (!services.leasePlugin || !this.authority.hasPrivilege(groups, "groups")) return;
        const lease = await services.leasePlugin(groups);
        try {
          await lease.call("groups.pinLegacyIdentityPermission", { identityId }, { callerKind: "host", callerId: "vortex.core" });
        } finally { lease.release(); }
      },
      missingSecretCount: mcp => vault.mcpSecretsStatus(mcp.id, declaredMcpSecretKeys(mcp)).filter(({ configured }) => !configured).length,
      resolveModelQuota: (targetId, model) => this.resolveModelQuota(targetId, model),
    });
    this.sessions = new SessionPlanner({ home, privateRoot, vault, ...services, network: this.network, accounts: this.harnessAccounts,
      supplyPools: this.supplyPools,
      modelReasoningEfforts: (targetId, model) => this.discoveredModelsByTarget.get(targetId)?.find(row => row.id === model)?.reasoningEfforts,
      listWorkspacePorts: workspaceId => this.workspaceServices.listPorts(workspaceId),
      gatewayPort: async () => {
        const gateway = "hikoo.gate-of-ai";
        if (!services.leasePlugin || !this.authority.hasPrivilege(gateway, "gateway")) return;
        let lease: PluginLease | undefined;
        try {
          lease = await services.leasePlugin(gateway);
          const { running, actualPort } = await lease.call<{ running: boolean; actualPort: number | null }>(
            "gateway.status", {}, { callerKind: "host", callerId: "vortex.core" });
          if (running && actualPort !== null && Number.isInteger(actualPort) && actualPort > 0 && actualPort <= 65535) return actualPort;
        } catch { /* The gateway is optional for native sessions. */ }
        finally { lease?.release(); }
      },
      nativeQuotaTarget: async (targetId, harnessId) => await this.nativeQuotaTarget(targetId) ?? { scope: "harness", scopeId: harnessId },
      canOpenMember: (c) => c.callerKind === "host" || c.callerId === remoteMemberOwner ||
        (c.callerKind === "plugin" && this.authority.hasPrivilege(c.callerId, "groups")),
      canOpenAssessment: (c) => c.callerKind === "plugin" && this.authority.hasPrivilege(c.callerId, "evaluation"),
      confirm: (harness, tools, resume) => this.confirmSession(harness, tools, resume),
      freeze: (tools, caller, runsDir) => this.freezeResolved(tools, caller, true, undefined, runsDir),
      servers: (frozen, destination) => Promise.all(frozen.mcp.map(async (m) => (await this.material(m, destination)).server)),
      release: (id, caller) => this.release(id, caller, true),
    });
    this.locations = new Locations(home, privateRoot, services.adapterFor,
      (harness) => this.confirmSession(harness, [], false), this.harnessAccounts, services.chase, services.terminals, this.supplyPools);
    this.workspaceLocations = new WorkspaceLocations(home, services.workspaceDesktop, privateRoot);
    if (services.terminals)
      this.terminals = new TerminalService({ ...services.terminals, shellSandbox: {
        home, network: this.network, runtimeDir: services.runtimeDir, listWorkspacePorts: workspaceId => this.workspaceServices.listPorts(workspaceId),
      } }, this.sessions, privateRoot, services.adapterFor, caller =>
        caller?.callerKind === "host" ||
        caller?.callerKind === "ui" && ["embedded", "standalone"].some(kind => kind === caller.windowKind) &&
          (this.authority.hasPrivilege(caller.callerId, "harness") || this.authority.hasPrivilege(caller.callerId, "identity-auth") ||
            this.authority.hasPrivilege(caller.callerId, "groups")));
    this.notifications = new Notifications(join(home, "cache", "notification-state.json"), async () => {
      const targets = await this.desktopRestartTargets();
      const stale = new Map(services.hostMcpStatus?.().items.map(item => [item.targetId, item]));
      return targets.map(target => {
        const status = stale.get(target.targetId);
        return { ...target, stale: status?.stale, currentVersion: status?.connectedAdapterVersion, targetVersion: status?.adapterVersion };
      });
    }, snapshot => services.notificationsChanged?.(snapshot), async scopeId => {
      const account = await this.harnessAccounts.findRecord(scopeId);
      if (!account) return;
      const { resources } = await this.catalog.read(["harness"]);
      return {
        displayName: account.label?.trim() || account.accountLabel?.trim(),
        harnessId: primaryNativeHarness(account.targetId, resources)?.id,
      };
    });
    this.hostMcp = {
      "hostMcp.status": () => services.hostMcpStatus?.() ?? { items: [] },
      "hostMcp.builtin.list": () => services.listBuiltinMcp?.() ?? { items: [] },
      "hostMcp.reload": async ({ targetId, harnessId, action, confirmed }) => {
        const target = checkId(targetId);
        const selected = harnessId === undefined ? undefined : checkId(harnessId);
        if (action !== "reload-mcp" && action !== "reopen-desktop") throw invalidArgument("Unknown host recovery action.");
        if (confirmed !== undefined && typeof confirmed !== "boolean") throw invalidArgument("confirmed must be a boolean.");
        if (action === "reopen-desktop" && confirmed !== true)
          throw failedPrecondition("Confirm before reopening the desktop app.", { code: DETAIL_CODES.RECOVERY_CONFIRM_REQUIRED, action });
        const { harnesses } = await this.harnesses.list();
        const candidates = harnesses.filter(item => item.targetId === target && item.available && item.granted &&
          (selected === undefined || item.id === selected));
        const [harness] = candidates;
        if (!harness) throw failedPrecondition("A signed and available Harness is required.", { targetId: target });
        if (action === "reload-mcp") {
          const result = await this.locations.recover({ harness: harness.id, action, confirmed });
          if (result.suggestedAction === "reopen-desktop" && !(await this.desktopRestartHarnesses([harness])).length)
            return { ...result, suggestedAction: undefined };
          return result;
        }
        const desktops = await this.desktopRestartHarnesses(candidates);
        const [desktop] = desktops;
        if (!desktop) throw notSupported("This Harness installation cannot restart a desktop app.");
        if (desktops.length > 1)
          throw failedPrecondition("Select a registered Harness to restart.", { targetId: target });
        const recover = () => this.locations.recover({ harness: desktop.id, action, confirmed }, target);
        return this.reopenDesktop(target, desktop.id, recover, services.refreshHostMcp);
      },
    };
    this.gatewayAuth = new GatewayAuthManager({ home, vault, adapterFor: services.adapterFor, ...services.gatewayAuth });
    this.platformAccount = new PlatformAccountGateway({ home, vault, ...services.platformAccount, proxyFor: url => this.network.downloadProxy(url) });
    this.hostText = new HostTextService({
      home,
      vault,
      allowed: services.platformAccount?.allowedMarket,
      gatewayProvider: services.gatewayProvider,
      leasePlugin: services.leasePlugin,
    });
  }

  private async desktopRestartHarnesses(harnesses: RegisteredHarness[]): Promise<RegisteredHarness[]> {
    const desktops = await Promise.all(harnesses.map(async harness => {
      if (!harness.available || !harness.granted) return;
      const adapter = this.chase.adapters.get(harness.targetId);
      if (adapter?.kind !== "desktop") return;
      const installation = await readHarnessInstallation(adapter, harness.resolvedEntry, true);
      if (canRestartDesktop(adapter, installation)) return harness;
    }));
    return desktops.filter(harness => harness !== undefined);
  }

  async desktopRestartTargets(): Promise<DesktopRestartTarget[]> {
    await this.adaptersReady?.();
    if (!this.chase.adapters.list().some(adapter => adapter.kind === "desktop")) return [];
    const { harnesses } = await this.harnesses.list();
    const desktops = await this.desktopRestartHarnesses(harnesses);
    return desktops.map(harness => ({ harnessId: harness.id, targetId: harness.targetId, displayName: harness.name, available: true }));
  }

  private async reopenDesktop(target: string, harnessId: string, recover: () => Promise<HarnessRecoverResult>, refresh?: () => Promise<void>): Promise<HarnessRecoverResult> {
    const existing = this.reopening.get(target);
    if (existing) return existing.harnessId === harnessId ? existing.operation
      : { recovered: false, action: "reopen-desktop", reason: "busy" };
    const operation = recover().then(async result => {
      if (result.recovered) await refresh?.().catch(error => console.error("Could not refresh bridge status:", error));
      return result;
    }).finally(() => this.reopening.delete(target));
    this.reopening.set(target, { harnessId, operation });
    return operation;
  }

  migrateLegacyUserTags(): Promise<boolean> {
    return this.tags.migrateLegacy();
  }

  enableCatalogWatch(): void { this.catalog.enableWatch(); }
  invalidateCatalog(kind?: string, id?: string): void { this.catalog.invalidate(kind, id); }

  async dispose() {
    this.closing = true;
    await this.localMedia.dispose();
    this.setQuotaAutoRefresh(false);
    this.quotaAutoPending.clear();
    this.quotaAutoBackoff.clear();
    this.quotaAutoOnlineAt.clear();
    this.catalog.invalidate();
    this.offQuota();
    try { await this.terminals?.dispose(); }
    finally { await this.workspaceServices.dispose(); }
    this.gatewayAuth.dispose();
    this.platformAccount.dispose();
    await Promise.all([this.harnessAccounts.dispose(), this.hostText.dispose(), this.network.dispose(),
      this.quota.dispose(), this.turnUsage.dispose(), this.quotaConsumption.dispose(), this.supplyPools.flush()]);
  }
  private resolveGatewayOwner(caller: RpcCallContext, providerId: unknown): string {
    if (caller.callerKind === "plugin") {
      if (providerId !== undefined && providerId !== caller.callerId)
        throw forbidden("Cannot access credentials owned by another gateway provider.");
      return caller.callerId;
    }
    if (!isValidPluginId(providerId) || !this.authority.hasPrivilege(providerId, "gateway"))
      throw forbidden("Host gateway requests must specify a verified official gateway providerId.");
    return providerId;
  }
  private gatewayRequest(params: Record<string, unknown>, caller: RpcCallContext) {
    this.resolveGatewayOwner(caller, params.providerId);
    return params;
  }
  private get runsFile() {
    return this.privateRoot ? join(this.privateRoot, "runs.json") : undefined;
  }
  private persistRuns() {
    const file = this.runsFile;
    if (!file) return Promise.resolve();
    const snapshot = [...this.runs.values()];
    return this.runWriter.run(() => writeJsonAtomic(file, snapshot));
  }
  /** Restore recorded ownership. Sessions of an ended daemon are gone, so their runs become releasable by the owner. */
  async recover(): Promise<void> {
    const preferences = await readJsonFile<Pick<UiPreferences, "quotaAutoRefresh">>(join(this.home, "desktop", "ui-preferences.json"))
      .catch(() => undefined);
    this.setQuotaAutoRefresh(preferences?.quotaAutoRefresh !== false);
    await Promise.all([
      this.quota.load(), this.subscriptions.load(), this.notifications.load(), this.turnUsage.recover(), this.quotaConsumption.recover(),
      this.workspaceServices.recover().catch(error => console.warn("[throne:ports] Could not recover the port registry.", error)),
    ]);
    await this.notifications.restoreQuota(await this.storedQuotas());
    const saved = this.runsFile ? await readJsonFile<RunRecord[]>(this.runsFile, []) : [];
    for (const run of Array.isArray(saved) ? saved : []) {
      if (run && typeof run.materialsId === "string" && typeof run.root === "string" && typeof run.callerId === "string")
        this.runs.set(run.materialsId, { ...run, attached: false });
    }
    await this.persistRuns();
    await this.network.recover();
  }

  async startQuotaPolling(): Promise<void> {
    await this.adaptersReady?.();
    if (this.closing || this.quotaPollingReady) return;
    this.quotaPollingReady = true;
    this.setQuotaAutoRefresh(this.quotaAutoRefresh);
    // Automatic dates are not persisted. Restore Codex's local hints before the first timer tick.
    const codex = this.chase.adapters.get("codex-cli");
    if (codex?.readQuotaOffline && codex.capabilities.quotaMode === "offline") await this.pollQuota(codex.targetId);
  }

  setQuotaAutoRefresh(enabled: boolean): void {
    this.quotaAutoRefresh = enabled;
    if (!enabled) {
      clearInterval(this.quotaPollTimer);
      this.quotaPollTimer = undefined;
      this.quotaAutoPending.clear();
      for (const resume of this.quotaAutoWaiting.splice(0)) resume(false);
    } else if (this.quotaPollingReady && !this.quotaPollTimer && !this.closing) {
      this.quotaPollTimer = setInterval(() => this.pollQuota()
        .catch(error => console.warn("[throne:quota] Could not poll quota:", error)), QUOTA_AUTO_REFRESH_OFFLINE_MS).unref();
    }
  }

  private async pollQuota(offlineTarget?: string): Promise<void> {
    if (this.closing || !this.quotaAutoRefresh || this.quotaPolling) return;
    this.quotaPolling = true;
    try {
      const [accounts, { resources }] = await Promise.all([this.harnessAccounts.records(), this.catalog.read(["harness", "identity"])]);
      const requests = new Map<string, StoredQuotaInput>();
      const add = (input: StoredQuotaInput, canonical: StoredQuotaTarget = input) => {
        requests.set(quotaScopeKey({ scope: canonical.scope, id: canonical.scopeId, bucket: input.bucket }), input);
      };
      const native = new Map<string, HarnessAccountRecord>();
      for (const account of accounts) {
        if (offlineTarget && account.targetId !== offlineTarget) continue;
        const input = { scope: "account", scopeId: account.id } as const;
        const target = await this.quotaTarget(input.scope, input.scopeId, account, resources);
        if (target.scope === "harness") native.set(target.scopeId, account);
        if (account.enabled === false || account.lastAuthState === "logged-out") continue;
        const bucketed = target.scope === "harness" && this.chase.adapters.get(account.targetId)?.capabilities.quotaBuckets === "model-family";
        if (!bucketed) add(input, target);
      }
      const observed = this.quota.list({ scope: "harness" });
      for (const harness of resources) {
        if (harness.kind !== "harness" || (offlineTarget && harness.targetId !== offlineTarget)) continue;
        const adapter = this.chase.adapters.get(harness.targetId);
        if (!adapter?.readQuotaOffline || (!this.vault.confirmedHarness(harness.id) &&
            this.vault.legacyHarnessConfirmationState(harness.id) === "pending")) continue;
        const primary = harness.nativeExtensions === false ? harness : primaryNativeHarness(harness.targetId, resources) ?? harness;
        const account = native.get(primary.id);
        if (account?.enabled === false || account?.lastAuthState === "logged-out") continue;
        const canonical = { scope: "harness", scopeId: primary.id } as const;
        if (adapter.capabilities.quotaBuckets !== "model-family") {
          add(account ? { scope: "account", scopeId: account.id } : canonical, canonical);
          continue;
        }
        for (const { scopeId, bucket } of observed) if (scopeId === harness.id) add({ ...canonical, bucket });
        for (const identity of resources) {
          if (identity.kind !== "identity" || identity.harness !== harness.id || resolveSessionRoute(identity).mode !== "native") continue;
          const bucket = normalizeModelFamilyBucket(identity.model?.trim() || harness.defaultModel);
          if (bucket) add({ ...canonical, bucket });
        }
      }
      if (this.closing || !this.quotaAutoRefresh) return;
      await Promise.allSettled([
        ...Array.from(requests.values(), ({ scope, scopeId, bucket }) => this.refreshQuota(scope, scopeId, bucket, true, !!offlineTarget)),
        !offlineTarget && this.withAutomaticQuotaSlot(() => this.gatewayQuotas(true, undefined, true)),
      ]);
    } finally {
      this.quotaPolling = false;
    }
  }
  private async harnessDestination<T extends HarnessRegistration>(harness: T, { resume = false, requireExecutable = true,
    allowAutoRenew = false } = {}): Promise<HarnessDestination<T> | HarnessDestination> {
    if (!isAbsolute(harness.entryPath)) throw invalidArgument("Harness entryPath must be absolute.");
    const provider = await this.providerFor(harness.targetId);
    const adapter = this.adapterFor(harness.targetId);
    let resolved: Awaited<ReturnType<typeof resolveHarnessEntry>>;
    try {
      resolved = await resolveHarnessEntry(harness.entryPath, adapter);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (allowAutoRenew) {
        const renewed = await this.renewMissingHarness(harness, provider, adapter).catch(() => undefined);
        if (renewed) return renewed;
      }
      throw failedPrecondition(resume ? "The original Harness installation was removed." : "The Harness entry file does not exist. Reinstall the CLI or update the Harness entry.",
        resume ? { code: DETAIL_CODES.LOCATION_REMOVED } : { harnessId: harness.id, entryPath: harness.entryPath });
    }
    const { root, entry } = resolved;
    if (requireExecutable && adapter.kind === "cli" && !(await isExecutableFile(entry))) {
      throw failedPrecondition("The Harness entry is not an executable file.", {
        code: DETAIL_CODES.ENTRY_NOT_EXECUTABLE, harnessId: harness.id, entryPath: harness.entryPath,
      });
    }
    return { harness, entry, root, provider, adapter };
  }
  private async readHarness(id: unknown) {
    return await readResource(this.home, "harness", checkId(id)) as Harness;
  }
  async destination(harnessId: unknown): Promise<Destination> {
    return this.harnessDestination(await this.readHarness(harnessId), { requireExecutable: false });
  }
  private async binding(mcp: Mcp, d: Destination) {
    const c = mcp.config;
    let command: string | undefined, cwd: string | undefined;
    if (c.type === "stdio") {
      if (c.cwd && !isAbsolute(c.cwd)) throw invalidArgument("An MCP working directory must be absolute.");
      cwd = await realpath(c.cwd ?? this.home);
      const path =
        isAbsolute(c.command) || /[\\/]/.test(c.command)
          ? resolve(cwd, c.command)
          : (await findPathExecutables([c.command]))[0];
      if (!path) throw failedPrecondition("MCP executable not found.");
      command = await realpath(path);
    }
    const target = {
      config: c,
      command,
      cwd,
      entryPath: d.harness.entryPath,
      resolvedEntry: d.entry,
      targetId: d.harness.targetId,
      provider: d.provider,
    };
    const digest = configDigest(target);
    const key = mcp.id + "/" + d.harness.id;
    const approvalState = this.vault.confirmationState(key, digest);
    return { target, digest, key, granted: approvalState === "granted", approvalState };
  }
  async preview(id: unknown, installation: unknown) {
    const m = (await readResource(this.home, "mcp", checkId(id))) as Mcp;
    const d = await this.destination(installation);
    return this.binding(m, d);
  }
  private async mcpSecretKeys(mcpId: string) {
    return declaredMcpSecretKeys(await readResource(this.home, "mcp", mcpId) as Mcp);
  }
  private async declaredMcpKey(mcpId: string, key: unknown) {
    if (typeof key !== "string" || !(await this.mcpSecretKeys(mcpId)).includes(key))
      throw invalidArgument("Unrecognized credential key.");
    return key;
  }
  private async material(m: Mcp, d: Destination) {
    const bound = await this.binding(m, d);
    if (!bound.granted)
      throw failedPrecondition("Confirm this MCP target and harness before continuing.", {
        mcpId: m.id,
        harnessId: d.harness.id,
      });
    const sensitive: string[] = [];
    const values = (v: Record<string, Binding>) =>
      Object.fromEntries(
        Object.entries(v).map(([key, value]) => {
          if (typeof value === "string") return [key, value];
          const path = "mcp/" + m.id + "/" + key;
          if (value.$secret !== path) throw forbidden("MCP secret key mismatch.");
          const clear = this.vault.decrypt(path);
          sensitive.push(clear);
          return [key, clear];
        }),
      );
    const c = m.config;
    const server: HarnessMcpServer =
      c.type === "stdio"
        ? {
            name: m.targetId,
            transport: "stdio",
            command: bound.target.command!,
            args: c.args,
            cwd: bound.target.cwd,
            env: values(c.env),
          }
        : { name: m.targetId, transport: c.type, url: c.url, headers: values(c.headers) };
    return { server, sensitive };
  }
  private async freeze(selections: unknown, caller: RpcCallContext, attached: boolean, label?: string) {
    if (!Array.isArray(selections)) throw invalidArgument("Expected a tool selection array.");
    const catalog = await readCatalog(this.home, ["skill", "mcp", "combination"]);
    const { tools, issues } = resolveTools(catalog.resources, selections as Selection[]);
    if (issues.some((issue) => issue.severity === "error"))
      throw failedPrecondition("Resolve tool issues before continuing.", { issues });
    return this.freezeResolved(tools, caller, attached, label);
  }
  private async freezeResolved(tools: ResolvedTool[], caller: RpcCallContext, attached: boolean, label?: string, runsDir?: string) {
    const frozen = await freezeTools(this.home, tools, runsDir);
    this.runs.set(frozen.id, {
      callerId: callerKey(caller),
      owner: { ref: caller.callerId, label: label || caller.callerId },
      materialsId: frozen.id,
      skillCount: frozen.skills.length,
      mcpCount: frozen.mcp.length,
      createdAt: new Date().toISOString(),
      root: frozen.root,
      attached,
    });
    await this.persistRuns();
    return frozen;
  }
  private async release(id: string, ctx: RpcCallContext, closing = false) {
    const run = this.runs.get(id);
    if (!run || run.callerId !== callerKey(ctx)) throw forbidden("Unknown material run.");
    if (run.attached && !closing)
      throw failedPrecondition("Close the owning session to release these materials.");
    if (await checkRunRoot(this.home, run)) await rm(run.root, { recursive: true });
    this.runs.delete(id);
    await this.persistRuns();
    return true;
  }
  plan(p: Record<string, unknown>, caller: RpcCallContext, mode: "open" | "openMember" | "resume"): Promise<SessionPlan> {
    return this.sessions.plan(p, caller, mode);
  }

  private async resolveSupply(p: Record<string, unknown>, caller: RpcCallContext) {
    const supplyId = z.string().refine(isSupplyEntryId);
    const params = parseWithSchema(z.strictObject({ ref: z.strictObject({ identity: hikooIdSchema.optional(), harness: hikooIdSchema.optional() }),
      callerScope: z.enum(["member", "human"]), pinnedSupplyId: supplyId.optional(), advanceCursor: z.literal(false).optional(),
      activeBinding: z.strictObject({ entryId: supplyId, lastTurnAtMs: z.number().nonnegative().optional(), sessionRecordId: z.string().min(1).optional(),
        bindingEpoch: z.number().int().nonnegative().optional(), activeProviderId: z.string().min(1).optional(), isNative: z.boolean().optional() }).optional(),
    }), p, "supplyPools.resolve");
    const mode = params.callerScope === "member" ? "enforced" : "advisory";
    if (mode === "enforced" && (caller.callerKind !== "plugin" || !this.authority.hasPrivilege(caller.callerId, "groups")))
      throw forbidden("Member supply previews require the official groups capability.");
    await this.adaptersReady?.();
    const { resources } = await this.catalog.read(["harness", "identity", "gateway"]);
    const { harness, identity, options, issues } = resolveIdentity(resources, reference(params.ref), {}, true);
    if (!harness || issues.some(issue => issue.severity === "error")) throw failedPrecondition("Resolve identity issues before continuing.", { issues });
    const { strategy: _strategy, ...result } = await this.supplyPools.resolve(harness, identity, resources,
      { mode, model: options.model, activeBinding: params.activeBinding, pinnedSupplyId: params.pinnedSupplyId });
    return result;
  }
  activeInWorkspace(p: Record<string, unknown>, caller: RpcCallContext) { return this.sessions.activeInWorkspace(p, caller); }
  activeInWorkspaces(p: Record<string, unknown>, caller: RpcCallContext) { return this.sessions.activeInWorkspaces(p, caller); }
  confirmHistoryHarness(harness: Harness) { return this.confirmSession(harness, [], true); }

  private discoverForRenewal(adapter: HarnessAdapter) {
    const running = this.harnessDiscoveries.get(adapter);
    if (running) return running;
    let timer: ReturnType<typeof setTimeout>;
    const work = Promise.race([
      Promise.resolve().then(() => adapter.discover()),
      new Promise<HarnessInstallation[]>(resolve => { timer = setTimeout(() => resolve([]), 5_000); }),
    ]).catch(() => []).finally(() => {
      clearTimeout(timer);
      this.harnessDiscoveries.delete(adapter);
    });
    this.harnessDiscoveries.set(adapter, work);
    return work;
  }

  private async renewHarness(d: HarnessDestination<HarnessRegistration>, bound: HarnessBinding, previousDigest: string,
    previousEntryPath = d.harness.entryPath): Promise<HarnessDestination | undefined> {
    const { harness, entry, adapter, provider } = d;
    const { id, targetId, entryPath } = harness;
    return this.harnesses.withRegistrationLock(async () => {
      const current = await this.readHarness(id);
      const previous = this.vault.confirmedHarness(id);
      const renewed = current.entryPath === entryPath && previous?.digest === bound.digest;
      if (current.targetId !== targetId || (!renewed && (current.entryPath !== previousEntryPath || previous?.digest !== previousDigest)) ||
          !await this.isVerifiedOfficialAdapter(targetId, provider, adapter)) return;

      const migratePath = current.entryPath !== entryPath;
      const latest = await this.harnessDestination(migratePath
        ? { ...current, entryPath, document: { ...current.document, entryPath } } : current);
      if (latest.provider !== provider || latest.adapter !== adapter || latest.root !== d.root || latest.entry !== entry) return;
      if (!await safeHarnessFile(entryPath, latest, adapter, this.untrustedHarnessRoots) ||
          await hashFileSha256(entry) !== bound.target.binarySha256 ||
          this.chase.adapters.get(targetId) !== adapter) return;
      if (renewed) return latest;

      if (!await this.vault.confirmHarness(id, bound.digest, bound.target, previousDigest)) return;
      if (migratePath) await writeResource(this.home, "harness", id, { entryPath });
      if (previous?.meta) invalidateHarnessCapabilities(adapter, previous.meta.resolvedEntry);
      if (entry !== previous?.meta?.resolvedEntry) invalidateHarnessCapabilities(adapter, entry);
      this.resourceChanged({ kind: "harness", id });
      return latest;
    });
  }

  private async renewMissingHarness(harness: HarnessRegistration, provider: string, adapter: HarnessAdapter) {
    const { id, targetId, entryPath } = harness;
    const previous = this.vault.confirmedHarness(id), meta = previous?.meta;
    const version = versionedHarnessPath(entryPath)?.version;
    if (!version || !previous || !meta?.codeSignature || meta.entryPath !== entryPath ||
        meta.targetId !== targetId || meta.provider !== provider || !await this.isVerifiedOfficialAdapter(targetId, provider, adapter)) return;

    const candidates = (await this.discoverForRenewal(adapter)).flatMap(item => {
      if (!matchesHarnessAdapter(adapter, item) || item.available !== true || !isAbsolute(item.entryPath) ||
          !isSameInstallSource(entryPath, item.entryPath)) return [];
      const next = versionedHarnessPath(item.entryPath)?.version;
      return next && semver.gt(next, version) ? [{ entryPath: item.entryPath, version: next }] : [];
    }).sort((a, b) => semver.rcompare(a.version, b.version));

    for (const candidate of candidates) {
      const next = await this.harnessDestination({ ...harness, entryPath: candidate.entryPath }).catch(() => undefined);
      if (!next || next.adapter !== adapter || next.provider !== provider || !sameOrNewerHarnessEntry(meta.resolvedEntry, next.entry)) continue;
      const trust = await this.inspectBinaryTrust(next.entry).catch(() => undefined);
      if (!trust?.sha256 || trust.signature.status !== "verified" || !matchesCodeSignature(meta.codeSignature, trust.signature.signature)) continue;
      const bound = bindHarness(next.harness, next.entry, next.provider, trust);
      const renewed = await this.renewHarness(next, bound, previous.digest, entryPath);
      if (renewed) return renewed;
    }
  }

  private async evaluateHarnessTrust(d: HarnessDestination, allowAutoRenew: boolean, migrateLegacy = false): Promise<HarnessPreview> {
    const { harness, entry, provider } = d;
    const { id, entryPath, targetId } = harness;
    const trust = await this.inspectBinaryTrust(entry);
    const bound = bindHarness(harness, entry, provider, trust);
    const previous = this.vault.confirmedHarness(id), meta = previous?.meta;
    const previousBinding = legacyHarnessDigest(bound.target);
    const legacy = !previous && this.vault.legacyHarnessConfirmationState(id, previousBinding) === "granted";
    const backfill = !!meta && meta.binarySha256 === undefined && previous?.digest === previousBinding && bound.digest !== previousBinding;
    if ((legacy || backfill) && trust.signature.status !== "invalid") {
      if (legacy ? !migrateLegacy : !allowAutoRenew) return { ...bound, approvalState: "granted" };
      const approved = await this.harnesses.withRegistrationLock(async () => {
        const latest = await this.harnessDestination(await this.readHarness(id));
        if (bindHarness(latest.harness, latest.entry, latest.provider).digest !== previousBinding ||
            (trust.sha256 && await hashFileSha256(latest.entry) !== trust.sha256)) return false;
        return legacy ? this.vault.migrateLegacyHarness(id, bound.digest, bound.target)
          : this.vault.confirmHarness(id, bound.digest, bound.target, previousBinding);
      });
      if (approved) return { ...bound, approvalState: "granted" };
    }

    const approval = harnessApproval(this.vault, id, bound.digest);
    if (allowAutoRenew && approval.approvalState === "changed" && previous && meta?.targetId === targetId && meta.provider === provider) {
      const renewed = await this.renewChangedHarness(d, bound, previous.digest, meta).catch(() => undefined);
      if (renewed) return { ...bound, approvalState: "granted" };
    }
    return { ...bound, ...approval };
  }

  private async renewChangedHarness(d: HarnessDestination, bound: HarnessBinding, previousDigest: string, meta: ConfirmedHarnessMeta) {
    const { harness: { targetId, entryPath }, provider, entry, adapter } = d;
    if (!await this.isVerifiedOfficialAdapter(targetId, provider, adapter) || meta.entryPath !== entryPath ||
        !matchesCodeSignature(meta.codeSignature, bound.target.codeSignature) || !sameOrNewerHarnessEntry(meta.resolvedEntry, entry)) return;
    return this.renewHarness(d, bound, previousDigest);
  }

  private async previewHarness(harness: Harness, allowAutoRenew: boolean) {
    return this.evaluateHarnessTrust(await this.harnessDestination(harness, { allowAutoRenew }), allowAutoRenew, allowAutoRenew);
  }
  async harnessPreview(harnessId: unknown) {
    const preview = await this.previewHarness(await this.readHarness(harnessId), true);
    return { ...preview, granted: preview.approvalState === "granted" };
  }
  private async confirmSession(harness: Harness, tools: ResolvedTool[], resume: boolean) {
    const d = await this.harnessDestination(harness, { resume, allowAutoRenew: true });
    if ((await this.evaluateHarnessTrust(d, true)).approvalState !== "granted")
      throw failedPrecondition("Confirm this Harness target before continuing.", { harnessId: harness.id });
    for (const { tool } of tools) if (tool.kind === "mcp") {
      const bound = await this.binding(tool, d);
      if (!bound.granted) throw failedPrecondition("Confirm this MCP target and Harness before continuing.", { mcpId: tool.id, harnessId: harness.id });
    }
    return d;
  }
  reconcileNativeAssets() { return this.harnesses.reconcileNativeAssets(); }

  private async listHarnessModels({ harnessId, accountId }: z.infer<typeof listModelsInput>): Promise<HarnessesListModelsResult> {
    const degraded: HarnessesListModelsResult = { models: [], degraded: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const deadline = Date.now() + modelDiscoveryTimeoutMs;
    const discover = async (): Promise<HarnessesListModelsResult> => {
      await this.adaptersReady?.();
      const harness = await this.readHarness(harnessId);
      const available = this.chase.adapters.get(harness.targetId);
      if (!available?.listModels || available.capabilities.modelOverride !== true || expired) return degraded;
      const { adapter, entry } = await this.confirmSession(harness, [], false);
      if (!adapter.listModels || expired) return degraded;
      const isolatedConfig = !accountId && harness.nativeExtensions === false;
      let identityProfileDir: string | undefined;
      let harnessDir: string | undefined;
      if (accountId) {
        const account = await this.harnessAccounts.resolveAccount(adapter.targetId, accountId);
        if (account.lastAuthState === "logged-out") return degraded;
        if (account.isNative !== true) {
          identityProfileDir = await existingAccountDir(this.privateRoot, account);
          if (!identityProfileDir) return degraded;
        }
      } else if (isolatedConfig) {
        harnessDir = await existingQuotaProfile(this.home, join(cleanProfilesPath(this.home), adapter.targetId, harnessId));
        if (!harnessDir) return degraded;
      }
      if (expired) return degraded;
      const installation = await adapter.probe(entry);
      if (!installation.available || expired) return degraded;
      const { environment } = await adapter.resolveLocation({
        installation, identityProfileDir, harnessDir, ...(isolatedConfig && { isolatedConfig, nativeExtensions: false }),
      });
      if (expired) return degraded;
      const listed = await adapter.listModels({ entryPath: entry, environment, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (!expired && Array.isArray(listed?.models) && listed.models.length) {
        this.discoveredModelsByTarget.set(adapter.targetId, listed.models);
        this.modelQuotaBucketCache.delete(adapter);
      }
      return listed;
    };
    try {
      return await Promise.race([
        new Promise<HarnessesListModelsResult>(resolve => {
          timer = setTimeout(() => { expired = true; resolve(degraded); }, modelDiscoveryTimeoutMs);
        }),
        discover(),
      ]);
    } catch {
      return degraded;
    } finally {
      clearTimeout(timer);
    }
  }

  private async nativeQuotaTarget(targetId: string, account?: HarnessAccountRecord, resources?: readonly Resource[]): Promise<StoredQuotaTarget | undefined> {
    const primary = primaryNativeHarness(targetId, resources ?? (await this.catalog.read(["harness"])).resources);
    if (primary) return { scope: "harness", scopeId: primary.id };
    const native = account ?? await this.harnessAccounts.findRecord(nativeHarnessAccountId(targetId));
    if (native?.isNative === true) return { scope: "account", scopeId: native.id };
  }

  private async quotaTarget(scope: StoredQuotaScope, scopeId: string, account?: HarnessAccountRecord, resources?: readonly Resource[]) {
    const native = scope === "account" && account?.isNative === true ? await this.nativeQuotaTarget(account.targetId, account, resources) : undefined;
    return native ?? { scope, scopeId };
  }

  private async syncNativeQuotaMirror(scopeId: string, resources: readonly Resource[], targetId?: string) {
    const nativeId = targetId && nativeHarnessAccountId(targetId);
    const account = isValidHikooId(nativeId) ? await this.harnessAccounts.findRecord(nativeId) : undefined;
    if (account?.isNative !== true || !nativeId) {
      this.nativeQuotaMirrors.delete(scopeId);
      return;
    }
    if (primaryNativeHarness(account.targetId, resources)?.id !== scopeId) {
      this.nativeQuotaMirrors.delete(scopeId);
      return account;
    }
    if (this.nativeQuotaMirrors.get(scopeId) === nativeId) return account;
    // A newly available native Harness supersedes the account-only fallback.
    if (this.quota.get("account", nativeId) || this.quota.hasInFlight("account", nativeId))
      await this.quota.invalidate("account", nativeId);
    else this.chase.clearSessionQuotaScope("account", nativeId);
    this.nativeQuotaMirrors.set(scopeId, nativeId);
    return account;
  }

  private async clearAccountQuota(account: HarnessAccountRecord): Promise<void> {
    const options = { loggedOut: account.lastAuthState === "logged-out", forceEmit: true, invalidatedAt: Date.now() };
    if (account.isNative !== true) return this.quota.invalidate("account", account.id, undefined, options);
    const { resources } = await this.catalog.read(["harness"]);
    const primary = primaryNativeHarness(account.targetId, resources);
    for (const [harnessId, nativeId] of this.nativeQuotaMirrors) {
      if (nativeId === account.id && harnessId !== primary?.id) this.nativeQuotaMirrors.delete(harnessId);
    }
    if (primary) this.nativeQuotaMirrors.set(primary.id, account.id);
    await Promise.all([
      ...resources.flatMap(row => row.kind === "harness" && row.targetId === account.targetId && row.nativeExtensions !== false
        ? [this.quota.invalidate("harness", row.id, undefined, options)] : []),
      this.quota.invalidate("account", account.id, undefined, { ...options, forceEmit: !primary }),
    ]);
  }

  private async clearHarnessQuota(scopeId: string, switchedTargetId?: string) {
    const cleared = this.quota.invalidate("harness", scopeId);
    this.nativeQuotaMirrors.delete(scopeId);
    await cleared;
    if (!switchedTargetId) return;
    const nativeId = nativeHarnessAccountId(switchedTargetId);
    for (const [harnessId, mirroredId] of this.nativeQuotaMirrors)
      if (mirroredId === nativeId) this.nativeQuotaMirrors.delete(harnessId);
    const native = await this.harnessAccounts.findRecord(nativeId);
    if (native?.isNative === true) await this.quota.invalidate("account", native.id);
  }

  private async resolveModelQuota(targetId: string, model: string): Promise<HarnessModelQuotaResolution> {
    const quotaScopeBucket = this.chase.adapters.get(targetId)?.capabilities.quotaBuckets === "model-family"
      ? normalizeModelFamilyBucket(model) : undefined;
    const quotaBuckets = await this.resolveModelQuotaBuckets(targetId, model);
    return { ...(quotaBuckets?.length && { quotaBuckets }), ...(quotaScopeBucket && { quotaScopeBucket }) };
  }

  private async resolveModelQuotaBuckets(targetId: string, model: string): Promise<readonly string[] | undefined> {
    const adapter = this.chase.adapters.get(targetId);
    if (!adapter || typeof model !== "string" || !model.trim()) return undefined;
    const key = model.trim().toLowerCase();
    let cache = this.modelQuotaBucketCache.get(adapter);
    if (!cache) {
      cache = new Map();
      this.modelQuotaBucketCache.set(adapter, cache);
    }
    if (cache.has(key)) return cache.get(key);
    const catalog = this.discoveredModelsByTarget.get(targetId);
    let buckets: readonly string[] | undefined;
    try {
      buckets = normalizeQuotaBuckets(await adapter.resolveModelQuotaBuckets?.(model.trim(), catalog)
        ?? resolveModelQuotaBucketsFromCatalog(model.trim(), catalog));
    } catch { return undefined; }
    if (cache.size >= MAX_MODEL_BUCKET_CACHE) cache.delete(cache.keys().next().value as string);
    cache.set(key, buckets);
    return buckets;
  }

  private syncQuotaFingerprint(scope: StoredQuotaScope, scopeId: string,
    { current, firstRead, cached, verifyNativeLogin }: { current?: () => boolean; firstRead?: HarnessQuotaUpdate; cached?: { bucket?: string }; verifyNativeLogin?: boolean } = {}) {
    return this.quotaFingerprints.run(quotaScopeKey({ scope, id: scopeId }), async () => {
      const epoch = this.chase.quotaScopeEpoch(scope, scopeId);
      const valid = () => !this.closing && this.chase.quotaScopeEpoch(scope, scopeId) === epoch && (current?.() ?? true);
      if (!valid()) return null;
      const account = scope === "account" ? await this.harnessAccounts.findRecord(scopeId) : undefined;
      if (scope === "account" && !account) return null;
      const harnesses = scope === "harness" ? (await this.catalog.read(["harness"])).resources : undefined;
      const harness = harnesses?.find((row): row is Harness => row.kind === "harness" && row.id === scopeId);
      const targetId = account?.targetId ?? harness?.targetId;
      const adapter = targetId ? this.chase.adapters.get(targetId) : undefined;
      const native = harnesses && await this.syncNativeQuotaMirror(scopeId, harnesses,
        harness?.nativeExtensions !== false && adapter?.capabilities.identityLogin === true ? targetId : undefined);
      if (!valid()) return null;
      const login = account ?? native;
      if (login?.isNative === true && login.enabled === false) return null;
      let loggedOut = login?.lastAuthState === "logged-out";
      if (loggedOut && login?.isNative && verifyNativeLogin) {
        const status = await this.harnessAccounts.status({ accountId: login.id, harnessId: harness?.id, refresh: true });
        if (!valid()) return null;
        loggedOut = status.state !== "logged-in";
      }
      if (loggedOut && !(firstRead && account && account.isNative !== true)) {
        await this.quota.setActiveFingerprint(scope, scopeId, null);
        return null;
      }
      // Pure manual overrides live outside the store. Automatic dates are bound to a profile.
      const previous = cached && this.quota.get(scope, scopeId, cached.bucket);
      if (cached && !previous &&
          !this.quotaAutoBackoff.has(quotaScopeKey({ scope, id: scopeId, bucket: cached.bucket })))
        return this.quota.getActiveFingerprint(scope, scopeId);
      if (!adapter) return undefined;
      if (!adapter.readAccountFingerprint) {
        await this.quota.setActiveFingerprint(scope, scopeId, undefined);
        return undefined;
      }
      const managed = account?.isNative === true ? undefined : account;
      const isolated = managed || harness?.nativeExtensions === false;
      const configDir = managed ? await existingAccountDir(this.privateRoot, managed).catch(() => undefined)
        : isolated ? await existingQuotaProfile(this.home, join(cleanProfilesPath(this.home), adapter.targetId, scopeId)) : undefined;
      let fingerprint: string | null = null;
      if (!isolated || configDir) {
        const options = configDir ? { environment: { configDir } } : undefined;
        const expectedSubscriptionExpiresAt = previous?.accountFingerprint && previous.subscriptionExpiresAt;
        try {
          fingerprint = await adapter.readAccountFingerprint(expectedSubscriptionExpiresAt ? { ...options, expectedSubscriptionExpiresAt } : options);
          if (expectedSubscriptionExpiresAt && fingerprint === null && valid()) {
            // A missing claim alone does not invalidate the account's measured quota.
            fingerprint = await adapter.readAccountFingerprint(options);
            if (valid() && fingerprint === previous.accountFingerprint &&
                this.quota.get(scope, scopeId, previous.bucket)?.subscriptionExpiresAt === expectedSubscriptionExpiresAt)
              this.quota.clearSubscription(scope, scopeId, previous.bucket);
          }
        } catch { return null; }
      }
      if (!valid()) return null;
      const expected = isValidAccountFingerprint(fingerprint) ? fingerprint : null;
      if (firstRead && (expected === null || firstRead.accountFingerprint !== expected)) return null;
      if (firstRead && account && account.lastAuthState !== "logged-in") {
        // The caller owns the account lock while proving the first managed login.
        await this.harnessAccounts.recordLoginStatus(account.id, { state: "logged-in" });
        if (!valid()) return null;
      }
      // Establishing a fingerprint closes the old flight. Record its verified first
      // observation in the same turn, before another refresh can claim the scope.
      const activated = this.quota.setActiveFingerprint(scope, scopeId, expected);
      if (firstRead) this.quota.record(scope, scopeId, firstRead, { forceEmit: true });
      await activated;
      return expected;
    });
  }

  private subscriptionView(scope: QuotaScopeKind, scopeId: string, snapshot: UnifiedQuotaSnapshot | null, bucket?: string): UnifiedQuotaSnapshot | null {
    const mirror = scope === "harness" && this.nativeQuotaMirrors.get(scopeId);
    const subscriptionOverride = this.subscriptions.get(scope, scopeId) ?? (mirror ? this.subscriptions.get("account", mirror) : undefined);
    // Gate can still be returning its previous override while the change is being broadcast.
    if (snapshot?.subscriptionOverride) {
      const { subscriptionOverride: previous, ...base } = snapshot;
      snapshot = base.checkedAt === UNOBSERVED_QUOTA_AT && !base.subscriptionExpiresAt ? null : base;
    }
    if (!subscriptionOverride) return snapshot;
    return snapshot?.checkedAt ? { ...snapshot, subscriptionOverride } :
      { scope, scopeId, ...(bucket && { bucket }), state: "unknown", source: "adapter-query", checkedAt: UNOBSERVED_QUOTA_AT, subscriptionOverride };
  }

  private publishQuota({ scope, scopeId, snapshot, bucket }: QuotaChangedEvent, invalidated = false) {
    const projected = this.subscriptionView(scope, scopeId, snapshot, bucket);
    const view = invalidated && projected ? { ...projected, observationInvalidated: true as const } : projected;
    this.emitQuota?.({ scope, scopeId, ...(bucket && { bucket }), snapshot: view });
    const nativeId = scope === "harness" && (!bucket || !snapshot) && this.nativeQuotaMirrors.get(scopeId);
    if (nativeId) this.emitQuota?.({ scope: "account", scopeId: nativeId, ...(bucket && { bucket }),
      snapshot: view && projectQuotaScope(view, "account", nativeId) });
    return view;
  }

  private async subscriptionSubject(scope: QuotaScopeKind, scopeId: string) {
    if (scope === "account") {
      const account = await this.harnessAccounts.findRecord(scopeId);
      if (account?.isNative) {
        const { resources } = await this.catalog.read(["harness"]);
        const primary = primaryNativeHarness(account.targetId, resources);
        if (primary) await this.syncNativeQuotaMirror(primary.id, resources, account.targetId);
      }
      return !!account;
    }
    const { resources } = await this.catalog.read([scope]);
    const row = resources.find(item => item.id === scopeId && item.kind === scope);
    if (row?.kind === "gateway") return !isExternalGateway(row);
    if (row?.kind !== "harness") return false;
    if (row.nativeExtensions !== false && this.chase.adapters.get(row.targetId)?.capabilities.identityLogin)
      await this.syncNativeQuotaMirror(scopeId, resources, row.targetId);
    return true;
  }

  private async setSubscription({ scope, scopeId, value }: z.infer<typeof subscriptionSetInput>): Promise<QuotaGetResult> {
    const primary = () => scope === "account" && [...this.nativeQuotaMirrors].find(([, id]) => id === scopeId)?.[0];
    const known = primary();
    const nativeId = known ? scopeId : scope === "harness" ? this.nativeQuotaMirrors.get(scopeId) : undefined;
    await this.subscriptions.set(known ? "harness" : scope, known || scopeId, value, nativeId);
    if (!await this.subscriptionSubject(scope, scopeId)) return { snapshot: null };
    if (scope === "gateway") {
      const raw = (await this.readGatewayQuotas(false, scopeId)).find(item => item.scopeId === scopeId);
      return { snapshot: this.publishQuota({ scope, scopeId, snapshot: raw?.checkedAt ? raw : null }) };
    }
    const mirror = primary();
    const target = mirror ? { scope: "harness" as const, scopeId: mirror } : { scope, scopeId };
    const rows = await this.verifiedQuotaRows(target.scope, target.scopeId);
    const base = rows.find(item => !item.bucket);
    const snapshot = this.publishQuota({ ...target, snapshot: base ?? null });
    for (const item of rows) if (item.bucket) this.publishQuota({ ...target, bucket: item.bucket, snapshot: item });
    return { snapshot: snapshot && projectQuotaScope(snapshot, scope, scopeId) };
  }

  private async cachedQuota(scope: StoredQuotaScope, scopeId: string, bucket?: string, account?: HarnessAccountRecord) {
    if (scope === "account" && !account) {
      account = await this.harnessAccounts.findRecord(scopeId);
      if (!account) return null;
    }
    const target = await this.quotaTarget(scope, scopeId, account);
    const expected = await this.syncQuotaFingerprint(target.scope, target.scopeId, { cached: { bucket } });
    const raw = this.quota.get(target.scope, target.scopeId, bucket);
    const snapshot = this.subscriptionView(target.scope, target.scopeId, raw?.accountFingerprint === expected ? raw : null, bucket);
    if (snapshot && !raw && !await this.subscriptionSubject(scope, scopeId)) return null;
    return snapshot && projectQuotaScope(snapshot, scope, scopeId);
  }

  private async verifiedQuotaRows(scope?: StoredQuotaScope, scopeId?: string) {
    const verified = new Map<string, ReturnType<OpenResources["syncQuotaFingerprint"]>>();
    const result = await Promise.all(this.quota.list({ scope }).map(async item => {
      if (item.scope === "gateway" || (scopeId && item.scopeId !== scopeId)) return null;
      if (item.checkedAt === UNOBSERVED_QUOTA_AT && !await this.subscriptionSubject(item.scope, item.scopeId)) return null;
      const id = quotaScopeKey({ scope: item.scope, id: item.scopeId });
      // A plain fingerprint check for another bucket cannot verify this bucket's claim.
      const shared = item.accountFingerprint && item.subscriptionExpiresAt ? undefined : verified.get(id);
      const fingerprint = shared ?? this.syncQuotaFingerprint(item.scope, item.scopeId, { cached: item });
      verified.set(id, fingerprint);
      const expected = await fingerprint;
      const snapshot = this.quota.get(item.scope, item.scopeId, item.bucket);
      return snapshot?.accountFingerprint === expected ? snapshot : null;
    }));
    return result.filter(row => row !== null);
  }

  private async storedQuotas(scope?: StoredQuotaScope): Promise<UnifiedQuotaSnapshot[]> {
    const result = await this.verifiedQuotaRows(scope);
    const items = result.flatMap(row => this.subscriptionView(row.scope, row.scopeId, row) ?? []);
    for (const kind of scope ? [scope] : storedQuotaScope.options) {
      for (const { scopeId } of this.subscriptions.list(kind)) {
        if (items.some(item => item.scope === kind && item.scopeId === scopeId) || !await this.subscriptionSubject(kind, scopeId)) continue;
        if (kind === "account" && items.some(item => item.scope === "harness" && this.nativeQuotaMirrors.get(item.scopeId) === scopeId)) continue;
        items.push(this.subscriptionView(kind, scopeId, null)!);
      }
    }
    return items;
  }

  private async refreshPool(targetId: string, auto?: boolean): Promise<HarnessAccountPoolRefreshResult> {
    const accounts = (await this.harnessAccounts.records()).filter(record =>
      record.targetId === targetId && record.enabled !== false &&
      (record.lastAuthState !== "logged-out" || auto !== true));
    const results: HarnessAccountPoolRefreshResult["results"] = [];
    const pending = accounts.entries();
    await Promise.all(Array.from({ length: Math.min(MAX_AUTO_QUOTA_CONCURRENCY, accounts.length) }, async () => {
      for (const [index, { id: accountId }] of pending) {
        try {
          const { snapshot } = await this.refreshQuota("account", accountId, undefined, auto);
          results[index] = { accountId, snapshot };
        } catch (error) {
          results[index] = { accountId, snapshot: null, error: isVortexError(error) ? error.code : "UNAVAILABLE" };
        }
      }
    }));
    return { targetId, results, pool: await this.harnessAccounts.resolvePool(targetId) };
  }

  private async gatewayQuotas(refresh: boolean, scopeId?: string, auto?: boolean): Promise<UnifiedQuotaSnapshot[]> {
    const raw = await this.readGatewayQuotas(refresh, scopeId, auto);
    const items = raw.flatMap(row => this.subscriptionView("gateway", row.scopeId, row) ?? []);
    for (const entry of this.subscriptions.list("gateway")) {
      if ((scopeId && scopeId !== entry.scopeId) || items.some(item => item.scopeId === entry.scopeId)) continue;
      if (await this.subscriptionSubject("gateway", entry.scopeId)) items.push(this.subscriptionView("gateway", entry.scopeId, null)!);
    }
    return items;
  }

  private async readGatewayQuotas(refresh: boolean, scopeId?: string, auto?: boolean): Promise<UnifiedQuotaSnapshot[]> {
    const { gatewayProvider, leasePlugin } = this.gatewayQuotaServices;
    let lease: PluginLease | undefined;
    try {
      const provider = gatewayProvider?.();
      if (!provider || !leasePlugin) return [];
      const { resources } = await this.catalog.read(["gateway"]);
      const ids = new Set(resources.flatMap(row => row.kind === "gateway" && !isExternalGateway(row) ? [row.id] : []));
      if (!ids.size || (scopeId && !ids.has(scopeId))) return [];
      lease = await leasePlugin(provider);
      const { snapshots } = await lease.call<{ snapshots: GatewayQuotaReport[] }>("gateways.quota.get",
        { ...(scopeId && { ids: [scopeId] }), refresh, ...(auto && { auto: true }) }, { callerKind: "plugin", callerId: "vortex.core" });
      return snapshots.filter(({ gatewayId }) => ids.has(gatewayId)).map(({ gatewayId, state, ...snapshot }) => ({
        ...snapshot, scope: "gateway", scopeId: gatewayId, state: state === "rate_limited" ? "low" : state,
        ...(state === "rate_limited" && { rateLimited: true }),
      }));
    } catch {
      return [];
    } finally {
      lease?.release();
    }
  }

  private async getQuota({ scope, scopeId, bucket, auto }: QuotaRefreshInput, refresh: boolean): Promise<QuotaGetResult> {
    if (scope === "gateway") {
      const items = (refresh && auto ? await this.withAutomaticQuotaSlot(() => this.gatewayQuotas(true, scopeId, true))
        : await this.gatewayQuotas(refresh, scopeId)) ?? await this.gatewayQuotas(false, scopeId);
      return { snapshot: items.find(item => item.scopeId === scopeId && item.bucket === bucket) ?? null };
    }
    return refresh ? this.refreshQuota(scope, scopeId, bucket, auto) : { snapshot: await this.cachedQuota(scope, scopeId, bucket) };
  }

  private async refreshQuota(scope: StoredQuotaScope, scopeId: string, bucket?: string, auto = false, offlineOnly = false): Promise<QuotaGetResult> {
    if (this.closing) return { snapshot: null };
    await this.adaptersReady?.();
    let account: HarnessAccountRecord | undefined;
    if (scope === "account") {
      account = auto ? await this.harnessAccounts.findRecord(scopeId)
        : await this.harnessAccounts.requireRecord(scopeId);
      if (!account || (auto && (account.enabled === false || account.lastAuthState === "logged-out"))) return { snapshot: null };
      if (account.lastAuthState === "logged-out" && !account.isNative && !this.chase.adapters.get(account.targetId)?.readAccountFingerprint) {
        const status = await this.harnessAccounts.status({ accountId: scopeId, refresh: true });
        if (status.state !== "logged-in") return { snapshot: null };
      }
    }
    const target = await this.quotaTarget(scope, scopeId, account);
    const input = { ...target, bucket, auto, offlineOnly };
    const { snapshot } = await (auto ? this.refreshAutomaticQuota(input)
      : this.refreshStoredQuota(input, await this.syncQuotaFingerprint(target.scope, target.scopeId, { verifyNativeLogin: true }), account));
    const view = this.subscriptionView(target.scope, target.scopeId, snapshot, bucket);
    return { snapshot: view && projectQuotaScope(view, scope, scopeId) };
  }

  private async refreshAutomaticQuota(input: StoredQuotaInput): Promise<QuotaGetResult> {
    const { scope, scopeId, bucket } = input;
    const id = quotaScopeKey({ scope, id: scopeId, bucket });
    const activeFingerprint = () => this.quota.getActiveFingerprint(scope, scopeId);
    const cached = (): QuotaGetResult => {
      const snapshot = this.quota.get(scope, scopeId, bucket);
      return { snapshot: snapshot?.accountFingerprint === activeFingerprint() ? snapshot : null };
    };
    if (this.closing || !this.quotaAutoRefresh || this.quotaAutoPending.has(id) || this.quota.hasInFlight(scope, scopeId, bucket)) return cached();
    const account = scope === "account" ? await this.harnessAccounts.findRecord(scopeId) : undefined;
    if (scope === "account" && (!account || account.enabled === false || account.lastAuthState === "logged-out")) return cached();
    const harness = scope === "harness" ? (await this.catalog.read(["harness"])).resources
      .find((row): row is Harness => row.kind === "harness" && row.id === scopeId) : undefined;
    const targetId = account?.targetId ?? harness?.targetId;
    const adapter = targetId ? this.chase.adapters.get(targetId) : undefined;
    if (!adapter?.readQuotaOffline || (bucket && (scope !== "harness" || adapter.capabilities.quotaBuckets !== "model-family"))) return cached();
    const mode = adapter.capabilities.quotaMode;
    const ttl = mode === "manual-online" ? QUOTA_AUTO_REFRESH_ONLINE_MS : QUOTA_AUTO_REFRESH_OFFLINE_MS;
    const canRefresh = (fingerprint: string | null | undefined) => {
      const now = Date.now();
      if (this.closing || !this.quotaAutoRefresh || this.quota.hasInFlight(scope, scopeId, bucket) ||
          now < (this.quotaAutoBackoff.get(id)?.untilMs ?? -Infinity)) return false;
      if (fingerprint === null || (fingerprint === undefined && adapter.readAccountFingerprint)) return true;
      // Read reset times before the store projects elapsed windows for callers.
      const snapshot = this.quota.getObservation(scope, scopeId, bucket, fingerprint, now);
      if (!snapshot || snapshot.accountFingerprint !== fingerprint) return true;
      if (snapshot.state === "unsupported" || snapshot.errorKind === "auth" || snapshot.errorKind === "retired") return false;
      if (isRuntimeQuotaCooldown(snapshot)) return !isActiveRuntimeQuotaCooldown(snapshot, now);
      return Boolean(snapshot.stale || snapshot.errorKind || now - Date.parse(snapshot.checkedAt) >= ttl ||
        quotaCrossedReset(snapshot, now, mode !== "offline"));
    };
    if (this.quotaAutoPending.has(id) || !canRefresh(activeFingerprint())) return cached();

    const request = Symbol();
    const generation = this.quota.scopeGeneration(scope, scopeId, bucket);
    this.quotaAutoPending.set(id, request);
    const wantsRefresh = () => this.quotaAutoRefresh && this.quotaAutoPending.get(id) === request;
    const current = () => wantsRefresh() && this.quota.scopeGeneration(scope, scopeId, bucket) === generation;
    try {
      return await this.withAutomaticQuotaSlot(async () => {
        const before = activeFingerprint();
        if (!current() || !canRefresh(before)) return cached();
        const fingerprint = await this.syncQuotaFingerprint(scope, scopeId, { current });
        if (fingerprint === null || fingerprint !== activeFingerprint() || !wantsRefresh() ||
            (before === fingerprint && !current()) || !canRefresh(fingerprint)) return cached();
        // A verified fingerprint change may have advanced this scope's generation.
        return this.refreshStoredQuota(input, fingerprint, undefined, wantsRefresh);
      }) ?? cached();
    } finally {
      if (this.quotaAutoPending.get(id) === request) this.quotaAutoPending.delete(id);
    }
  }

  private async withAutomaticQuotaSlot<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (this.closing || !this.quotaAutoRefresh) return;
    const queued = this.quotaAutoActive >= MAX_AUTO_QUOTA_CONCURRENCY;
    if (queued) {
      if (!await new Promise<boolean>(resume => this.quotaAutoWaiting.push(resume))) return;
    } else this.quotaAutoActive++;
    try {
      if (!this.closing && this.quotaAutoRefresh) return await work();
    } finally {
      const next = this.quotaAutoWaiting.shift();
      if (next) next(true);
      else this.quotaAutoActive--;
    }
  }

  private async refreshStoredQuota(input: StoredQuotaInput, expectedFingerprint: string | null | undefined,
    account?: HarnessAccountRecord, wantsRefresh?: () => boolean): Promise<QuotaGetResult> {
    const { scope, scopeId, bucket, auto } = input;
    const id = quotaScopeKey({ scope, id: scopeId, bucket });
    const firstRead = !auto && expectedFingerprint === null;
    const startedGeneration = this.quota.scopeGeneration(scope, scopeId, bucket);
    let verifiedFirstRead = false;
    const result = await this.quota.refresh(scope, scopeId, async (ownsFlight, generation) => {
      const epoch = this.chase.quotaScopeEpoch(scope, scopeId);
      const current = () => !this.closing && (!auto || wantsRefresh?.() === true) && ownsFlight() &&
        this.quota.scopeGeneration(scope, scopeId, bucket) === generation && this.chase.quotaScopeEpoch(scope, scopeId) === epoch;
      const read = this.readQuotaUpdate(input, { current, generation, expectedFingerprint });
      const update = auto ? await read.catch(() => null) : await read;
      if (!current() || update === quotaProbeSkipped) return null;
      if (firstRead) {
        if (update && isSuccessfulQuotaRead(update) && isValidAccountFingerprint(update.accountFingerprint)) {
          const verify = () => this.syncQuotaFingerprint(scope, scopeId, { current, firstRead: { ...update, bucket } });
          const fingerprint = await (scope === "account" ? this.harnessAccounts.withAccountLock(scopeId, verify) : verify());
          verifiedFirstRead = fingerprint === update.accountFingerprint;
        }
        return null;
      }
      if (auto && (!update || update.errorKind === "transient" || update.errorKind === "parse" || isRuntimeQuotaCooldown(update))) {
        const kind = update?.errorKind === "parse" ? "parse" : "transient";
        const previous = this.quotaAutoBackoff.get(id);
        const { base, max } = quotaAutoBackoffTiming[kind];
        const delayMs = Math.min(max, previous?.kind === kind ? previous.delayMs * 2 : base);
        const retryAt = Date.now() + delayMs;
        const resetsAt = update?.resetsAt && isRuntimeQuotaCooldown(update) ? runtimeQuotaCooldownEndsAt(update) : NaN;
        this.quotaAutoBackoff.set(id, { kind, delayMs, untilMs: resetsAt > retryAt ? resetsAt : retryAt });
        return null;
      }
      if (auto) this.quotaAutoBackoff.delete(id);
      return update;
    }, bucket, auto);
    const { snapshot, observation } = result;
    const generationChanged = this.quota.scopeGeneration(scope, scopeId, bucket) !== startedGeneration;
    if (firstRead) {
      // Verifying the first login starts a new generation. Its shared readers see only the current verified snapshot.
      const latest = this.quota.get(scope, scopeId, bucket);
      if (this.closing || (!verifiedFirstRead && !generationChanged) || !latest || !isValidAccountFingerprint(latest.accountFingerprint))
        return { snapshot: null };
      return { snapshot: latest };
    }
    if (generationChanged || !snapshot || snapshot.accountFingerprint !== expectedFingerprint) return { snapshot: null };
    if (!auto && isSuccessfulQuotaRead(observation)) {
      this.quotaAutoBackoff.delete(id);
      if (account && account.lastAuthState !== "logged-in") {
        await this.harnessAccounts.withAccountLock(account.id, async () => {
          const latest = await this.harnessAccounts.findRecord(account.id);
          const cached = this.quota.get(scope, scopeId, bucket);
          if (this.quota.scopeGeneration(scope, scopeId, bucket) === startedGeneration && latest &&
            latest.lastAuthState !== "logged-in" && latest.lastAuthState !== "logged-out" && cached &&
            cached.accountFingerprint === snapshot.accountFingerprint && isSuccessfulQuotaRead(cached))
            await this.harnessAccounts.recordLoginStatus(account.id, { state: "logged-in" });
        });
      }
    }
    return { snapshot };
  }

  private async readQuotaUpdate({ scope, scopeId, bucket, auto, offlineOnly }: StoredQuotaInput, { current, generation, expectedFingerprint }: {
    current: () => boolean; generation: number; expectedFingerprint: string | null | undefined;
  }): Promise<HarnessQuotaUpdate | null | typeof quotaProbeSkipped> {
    const refresh = async (targetId: string, prepare: (passive: boolean) => Promise<HarnessReadQuotaOptions | undefined>,
      confirmEntry: () => Promise<string | undefined>) => {
      const adapter = this.chase.adapters.get(targetId);
      if (!current() || (auto && !adapter?.readQuotaOffline)) return null;
      const bucketed = scope === "harness" && adapter?.capabilities.quotaBuckets === "model-family";
      if (bucket && !bucketed) return null;
      let failed = false;
      const verified = async (update: HarnessQuotaUpdate | null) => {
        if (!current()) return null;
        if (expectedFingerprint !== null && await this.syncQuotaFingerprint(scope, scopeId, { current }) !== expectedFingerprint) return null;
        if (!update && current() && expectedFingerprint && !failed) this.quota.clearSubscription(scope, scopeId, bucket);
        if (expectedFingerprint !== null && update?.accountFingerprint !== expectedFingerprint) return null;
        if (!current() || !update || !this.quota.isAfterInvalidation(scope, scopeId, update)) return null;
        return !bucketed || (update.bucket ?? normalizeModelFamilyBucket(update.servedModel)) === bucket ? update : null;
      };
      const activeQuota = () => this.chase.readActiveSessionQuota(scope, scopeId, bucket, expectedFingerprint ?? undefined, !auto);
      const active = expectedFingerprint === null ? null : await activeQuota();
      if (active) return verified(active);
      if (!current() || !adapter?.readQuotaOffline) return null;
      const offlineAuto = auto === true && adapter.capabilities.quotaMode === "offline";
      const options = await prepare(offlineAuto);
      if (!options || !current()) return null;
      // A manual probe can run before the isolated profile has verifiable credentials.
      if (expectedFingerprint === null && (!options.entryPath || !options.environment?.configDir)) return null;
      const read = (allowOnline: boolean, entryPath = options.entryPath) => adapter.readQuotaOffline!({ ...options, entryPath, manual: !auto, allowOnline, generation,
        ...(expectedFingerprint != null && { expectedFingerprint }) }).catch(() => { failed = true; return null; });
      const update = await verified(await read(Boolean(auto && adapter.capabilities.quotaMode === "manual-online")));
      if (!current()) return null;
      if (offlineAuto && !offlineOnly && this.needsOnlineQuotaFallback(scope, scopeId, bucket, update)) {
        const entryPath = await confirmEntry();
        if (!entryPath || !isAbsolute(entryPath) || !current()) return update;
        const live = await activeQuota();
        if (live) return verified(live);
        if (!current()) return null;
        if (await this.syncQuotaFingerprint(scope, scopeId, { current }) !== expectedFingerprint || !current()) return null;
        if (this.needsOnlineQuotaFallback(scope, scopeId, bucket, update)) {
          this.quotaAutoOnlineAt.set(quotaScopeKey({ scope, id: scopeId }), Date.now());
          return verified(await read(true, entryPath));
        }
      }
      return offlineAuto && !update && !failed ? quotaProbeSkipped : update;
    };
    if (scope === "account") {
      const account = await this.harnessAccounts.findRecord(scopeId);
      if (!account || (auto && (account.enabled === false || account.lastAuthState === "logged-out"))) return null;
      const confirmEntry = () => this.confirmedQuotaEntry(account.targetId);
      if (account.isNative === true) {
        if (expectedFingerprint === null) return null;
        return refresh(account.targetId, async passive => passive ? {} : { entryPath: await confirmEntry() }, confirmEntry);
      }
      return refresh(account.targetId, passive => this.harnessAccounts.withAccountLock(scopeId, async () => {
        if (!current()) return;
        let configDir = await existingAccountDir(this.privateRoot, account);
        const entryPath = !passive && (!auto || (configDir && account.lastAuthState === "logged-in")) ? await confirmEntry() : undefined;
        if (!configDir && entryPath) configDir = await ensureAccountDir(this.privateRoot, account);
        const catalog = await readCatalog(this.home, ["harness", "identity"]);
        // Only identities explicitly bound to this fixed account may expose their 2-level profile;
        // other accounts' 2-level profile directories are never scanned.
        const fixedIdentityIds = catalog.resources.flatMap((row) =>
          row.kind === "identity" && row.accountId === scopeId && row.accountPool !== true ? [row.id] : []);
        const extraDirs = await accountQuotaProfiles(this.privateRoot, account, this.home, fixedIdentityIds);
        if (!extraDirs.length) return;
        return { extraDirs, ...(configDir && { environment: { configDir } }), entryPath };
      }), async () => account.lastAuthState === "logged-in" ? confirmEntry() : undefined);
    }
    const harness = await readResource(this.home, "harness", scopeId).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw notFound("Harness not found.", { harnessId: scopeId });
    }) as Harness;
    if (expectedFingerprint === null && harness.nativeExtensions !== false) return null;
    const confirmEntry = async () => (await this.confirmSession(harness, [], false).catch(() => undefined))?.entry;
    const update = await refresh(harness.targetId, async passive => {
      const entryPath = passive ? undefined : await confirmEntry();
      if (harness.nativeExtensions !== false) return { entryPath };
      const path = join(cleanProfilesPath(this.home), harness.targetId, scopeId);
      const configDir = await existingQuotaProfile(this.home, path);
      if (configDir) return { entryPath, environment: { configDir } };
      if (auto || !entryPath) return;
      await ensureMemberDirectory(this.home, path);
      return { entryPath, environment: { configDir: path } };
    }, confirmEntry);
    if (!update || update === quotaProbeSkipped) return update;
    const latest = await readResource(this.home, "harness", scopeId).catch(() => undefined);
    return latest?.kind === "harness" && latest.targetId === harness.targetId
      && latest.entryPath === harness.entryPath && latest.nativeExtensions === harness.nativeExtensions ? update : null;
  }

  private needsOnlineQuotaFallback(scope: StoredQuotaScope, scopeId: string, bucket: string | undefined, local: HarnessQuotaUpdate | null): boolean {
    const now = Date.now(), id = quotaScopeKey({ scope, id: scopeId });
    if (this.chase.hasActiveQuotaTurn(scope, scopeId) || now - (this.quotaAutoOnlineAt.get(id) ?? -Infinity) < QUOTA_AUTO_REFRESH_ONLINE_MS ||
        now < (this.quotaAutoBackoff.get(quotaScopeKey({ scope, id: scopeId, bucket }))?.untilMs ?? -Infinity)) return false;
    if (local?.state === "unsupported" || local?.errorKind === "auth" || local?.errorKind === "retired") return false;
    const observed = this.quota.getObservation(scope, scopeId, bucket);
    if ([local, observed].some(sample => needsSubscriptionRecheck(sample?.subscriptionExpiresAt, now))) return true;
    return ![local, observed].some(sample => sample && isSuccessfulQuotaRead(sample) &&
      now - Date.parse(sample.checkedAt) < QUOTA_OFFLINE_FALLBACK_AGE_MS && !quotaCrossedReset(sample, now, false));
  }

  private async confirmedQuotaEntry(targetId: string) {
    for (const harness of (await this.catalog.read(["harness"])).resources) {
      if (harness.kind !== "harness" || harness.targetId !== targetId) continue;
      const confirmed = await this.confirmSession(harness, [], false).catch(() => undefined);
      if (confirmed) return confirmed.entry;
    }
  }

  private async configureGateway({ targetId, ...options }: z.infer<typeof configureGatewayInput>): Promise<HarnessConfigureGatewayResult> {
    const fail = (errorCode: NonNullable<HarnessConfigureGatewayResult["errorCode"]>, message: string): HarnessConfigureGatewayResult =>
      ({ ok: false, saved: false, stage: "preflight", stages: [], errorCode, message });
    if (this.gatewayWizards.has(targetId)) return fail("FAILED", "该引擎已有一个配置向导在运行。");
    this.gatewayWizards.add(targetId);
    const invalidCredentials = invalidArgument("harnesses.configureGateway: Invalid gateway wizard credentials for this phase.");
    try {
      await this.adaptersReady?.();
      const adapter = this.chase.adapters.get(targetId);
      if (options.phase === undefined && options.apiKey !== undefined &&
          !adapter?.capabilities.externalKeyConfig?.endsWith("-models-json")) {
        throw invalidCredentials;
      }
      if (!adapter?.configureGateway) return fail("UNSUPPORTED", "此引擎暂不提供自动配置向导。");
      const { resources } = await readCatalog(this.home, ["harness"]);
      let entryPath: string | undefined;
      for (const harness of resources) {
        if (harness.kind !== "harness" || harness.targetId !== targetId) continue;
        entryPath = (await this.confirmSession(harness, [], false).catch(() => undefined))?.entry;
        if (entryPath) break;
      }
      if (adapter.kind === "cli" && !entryPath) return fail("DRIVER_UNAVAILABLE", "请先确认此命令行引擎的安装入口。");
      const result = wizardResult.safeParse(await adapter.configureGateway({ ...options, entryPath }));
      if (!result.success) return fail("FAILED", "配置向导返回了无效的结果。");
      const clean = (value: string) => redactSecrets(value, [options.apiKey, options.probeToken]);
      const { stages, stage, message, ...rest } = result.data;
      return { ...rest, stage: clean(stage), ...(message && { message: clean(message) }),
        stages: stages.map(({ stage, detail, status }) => ({ stage: clean(stage), status, ...(detail && { detail: clean(detail) }) })) };
    } catch (error) {
      if (error === invalidCredentials) throw error;
      return fail("FAILED", "配置向导未能完成，请检查引擎状态后重试。");
    } finally {
      this.gatewayWizards.delete(targetId);
    }
  }

  activeWorkspaceServiceCount(): number { return this.workspaceServices.activeServiceCount(); }

  remoteCapabilities(customTags: () => string[]) {
    return new RemoteNodeCapabilities(() => this.harnesses.list(), () => this.identities["identities.list"]({}), customTags);
  }

  plugin(history?: Pick<SessionHistory, "archive">, externalMcpStatus?: () => Promise<ExternalMcpStatusResult>,
    remote?: RemoteNodeGateway, activity?: RuntimeActivityMonitor, remoteTeams?: {
      pool?: RemoteNodePool;
      capabilities: RemoteNodeCapabilities;
      invoke(method: string, params: Record<string, unknown>): Promise<unknown>;
    }): PluginModule {
    const gateway = () => {
      if (!remote) throw notSupported("Remote access requires the Hikoo daemon and readable private settings.");
      return remote;
    };
    const pool = () => {
      if (!remoteTeams?.pool) throw notSupported("The remote node pool is unavailable.");
      return remoteTeams.pool;
    };
    const remoteCall = (method: string, params: Record<string, unknown>) => {
      if (!remoteTeams) throw notSupported("Remote teams require the Hikoo daemon.");
      return remoteTeams.invoke(method, params);
    };
    const localFileOnly = (handler: (p: Record<string, unknown>) => unknown,
      code?: Parameters<typeof assertLocalMediaConnection>[1]): RpcHandler =>
      (p, caller) => {
        assertLocalMediaConnection(caller, code);
        if (caller?.callerKind === "host" && caller.callerId === "secretary-delegate")
          throw forbidden("Local file actions are unavailable for secretary delegation.");
        return handler(p);
      };
    const baseHandlers = {
      "remote.config.get": () => gateway().configGet(),
      "remote.config.update": p => gateway().configUpdate(p),
      "remote.targets.list": p => remoteCall("remote.targets.list", p),
      "remote.leases.forceRelease": p => remoteCall("remote.leases.forceRelease", p),
      "remote.env.listActive": p => remoteCall("remote.env.listActive", p),
      "remote.env.interrupt": p => remoteCall("remote.env.interrupt", p),
      "remote.env.run": p => remoteCall("remote.env.run", p),
      "remote.leases.manage": p => remoteCall("remote.leases.manage", p),
      "remote.pairing.create": (p, c) => {
        if (p.allowMutual === true && (c?.windowKind === "standalone" ||
            (c?.callerId !== "host" && c?.callerId !== "cli-control")))
          throw forbidden("Mutual pairing must be offered from the local runtime.");
        return gateway().createPairing(p);
      },
      "remote.pairing.cancel": () => gateway().cancelPairing(),
      "remote.pairing.prepareMutual": p => gateway().prepareMutual(p),
      "remote.pairing.commitMutual": p => gateway().commitMutual(p),
      "remote.client.ensureKey": async ({ key }) => {
        if (key !== undefined && (typeof key !== "string" || key.length > 256))
          throw invalidArgument("Invalid mobile client signing key.");
        const client = await this.vault.ensureMobileClientSigningKey(key);
        const bytes = client.export({ type: "pkcs8", format: "der" });
        try { return { key: bytes.toString("base64") }; }
        finally { bytes.fill(0); }
      },
      "remote.client.drainMutualNodes": p => gateway().drainMutualNodes(p),
      "remote.devices.list": () => gateway().listDevices(),
      "remote.devices.revoke": p => gateway().revokeDevice(p),
      "remote.nodes.list": p => pool().list(p),
      "remote.nodes.pair": p => pool().pair(p),
      "remote.nodes.upsert": p => pool().upsert(p),
      "remote.nodes.remove": p => pool().remove(p),
      "remote.nodes.refresh": p => pool().refresh(p),
      "remote.nodes.importLegacy": p => pool().importLegacy(p),
      "remote.node.capabilities": p => {
        if (!remoteTeams) throw notSupported("Remote node capabilities are unavailable.");
        return remoteTeams.capabilities.read(p.force === true);
      },
      "remote.workspace.prepareContext": p => remoteCall("remote.workspace.prepareContext", p),
      "remote.workspace.sync": p => remoteCall("remote.workspace.sync", p),
      "remote.workspace.collect": p => remoteCall("remote.workspace.collect", p),
      "remote.workspace.prepareLocal": p => remoteCall("remote.workspace.prepareLocal", p),
      "remote.workspace.laneTargets": p => remoteCall("remote.workspace.laneTargets", p),
      "remote.workspace.cleanup": p => pool().cleanup(p),
      "remote.member.call": p => remoteCall("remote.member.call", p),
      "activity.status": () => activity?.status() ?? { hasActiveWork: false, activeSessions: 0, updatedAt: new Date().toISOString() },
      ...this.network.methods(),
      ...this.tags.methods(),
      ...this.hostMcp,
      "externalMcp.status": () => {
        if (!externalMcpStatus) throw notSupported("External MCP requires the Hikoo daemon.");
        return externalMcpStatus();
      },
      ...this.notifications.methods(),
      ...this.workspaceServices.methods(),
      "sessions.archive": (p, c) => {
        if (!history) throw notSupported("Session archiving is unavailable.");
        return history.archive(p, c!);
      },
      "sessions.rebindSupply": (p, c) => this.chase.rebindSupply(p, callerKey(c!)),
      "supplyPools.get": async p => {
        await this.adaptersReady?.();
        return this.supplyPools.get(parseWithSchema(poolInput, p, "supplyPools.get").targetId);
      },
      "supplyPools.save": async p => {
        const { targetId, entries, policy } = parseWithSchema(poolInput.extend({ entries: z.array(z.unknown()), policy: z.unknown().optional() }), p, "supplyPools.save");
        await this.adaptersReady?.();
        return this.supplyPools.save(targetId, entries, policy);
      },
      "supplyPools.addEntryFromIdentity": async p => {
        const input = parseWithSchema(z.union([
          poolInput.extend({ entry: z.unknown() }),
          z.strictObject({ identityId: hikooIdSchema, entry: z.unknown(), expectedDocument: z.record(z.string(), z.unknown()).optional() }),
        ]), p, "supplyPools.addEntryFromIdentity");
        await this.adaptersReady?.();
        const entry = parseSupplyEntry(input.entry, { enabled: false });
        if ("targetId" in input) return this.supplyPools.withEntries(input.targetId, [entry], () => this.supplyPools.get(input.targetId));
        return this.supplyPools.addFromIdentity(input.identityId, entry, input.expectedDocument);
      },
      "supplyPools.resetIdentityOverrides": p => {
        const { identityId, entryId } = parseWithSchema(z.strictObject({ identityId: hikooIdSchema, entryId: z.string().refine(isSupplyEntryId).optional() }),
          p, "supplyPools.resetIdentityOverrides");
        return this.supplyPools.resetIdentityOverrides(identityId, entryId);
      },
      "supplyPools.resolve": (p, c) => this.resolveSupply(p, c!),
      ...this.identities,
      "harnesses.list": () => this.harnesses.list(),
      "harnesses.listModels": (p) => this.listHarnessModels(parseWithSchema(listModelsInput, p, "harnesses.listModels")),
      "harnesses.resolveModelQuotaBuckets": async (p) => {
        const { targetId, model } = parseWithSchema(resolveModelBucketsInput, p, "harnesses.resolveModelQuotaBuckets");
        return this.resolveModelQuota(targetId, model);
      },
      "harnesses.configureGateway": (p) => this.configureGateway(parseWithSchema(configureGatewayInput, p, "harnesses.configureGateway")),
      "harnesses.discover": (p) => {
        if (p.force !== undefined && typeof p.force !== "boolean") throw invalidArgument("force must be a boolean.");
        return this.harnesses.discover(p.targetId, { force: p.force });
      },
      "harnesses.save": (p, caller) => {
        if (p.confirm === true && !canConfirmHarness(caller, this.authority)) throw forbidden("Insufficient authority to confirm a Harness.");
        return this.harnesses.save(p);
      },
      "harnesses.remove": (p) => this.harnesses.remove(p.id),
      "harnesses.nativeAssets": (p) => this.harnesses.nativeAssets(p.id),
      "harnesses.syncNativeAssets": (p) => this.harnesses.syncNativeAssets(p.id),
      "harnesses.setNativeOptions": (p) => this.harnesses.setNativeOptions(p),
      "harnesses.nativeLinks": () => this.harnesses.nativeLinks(),
      "harnesses.unlinkNativeAsset": (p) => this.harnesses.unlinkNativeAsset(p.kind, p.id),
      "harness.preview": (p) => this.harnessPreview(p.harnessId),
      "harness.confirm": (p) => this.harnesses.confirm(p.harnessId, rpcString(p.digest, "digest")),
      "mcp.secrets.status": async (p) => {
        const mcpId = checkId(p.mcpId);
        if (p.keys !== undefined && !Array.isArray(p.keys)) throw invalidArgument("Expected credential keys.");
        return this.vault.mcpSecretsStatus(mcpId, p.keys ?? await this.mcpSecretKeys(mcpId));
      },
      "mcp.secrets.set": async (p) => {
        const mcpId = checkId(p.mcpId), key = await this.declaredMcpKey(mcpId, p.key);
        return this.vault.mcpSecretSet(mcpId, key, p.value);
      },
      "mcp.secrets.delete": (p) => this.vault.mcpSecretDelete(checkId(p.mcpId), p.key),
      "mcp.secrets.read": async (p) => {
        const mcpId = checkId(p.mcpId), key = await this.declaredMcpKey(mcpId, p.key);
        return this.vault.mcpSecretRead(mcpId, key);
      },
      "gateway.external.secrets.status": async (p) => {
        const { gatewayIds } = parseWithSchema(externalKeyStatusInput, p, "gateway.external.secrets.status");
        const selected = gatewayIds && new Set(gatewayIds);
        const { resources } = await this.catalog.read(["gateway"]);
        return resources.flatMap(gateway => gateway.kind === "gateway" && isExternalGateway(gateway) && gateway.apiKey &&
          (!selected || selected.has(gateway.id)) ? [this.vault.externalGatewayKeyStatus(gateway.id, gatewayDestinationDigest(gateway))] : []);
      },
      "gateway.external.secrets.set": async (p) => {
        const { gatewayId, value } = parseWithSchema(externalKeySetInput, p, "gateway.external.secrets.set");
        const gateway = await readResource(this.home, "gateway", gatewayId).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound("Gateway configuration was not found.");
          throw error;
        });
        if (gateway.kind !== "gateway" || !isExternalGateway(gateway) || !gateway.apiKey)
          throw failedPrecondition("The external gateway must declare an API key reference.", { gatewayId });
        return this.vault.setExternalGatewayKey(gatewayId, gatewayDestinationDigest(gateway), value);
      },
      "gateway.external.secrets.delete": (p) => {
        const { gatewayId } = parseWithSchema(externalKeyIdInput, p, "gateway.external.secrets.delete");
        return this.vault.deleteExternalGatewayKey(gatewayId);
      },
      "gateway.auth.status": (p, c) => this.gatewayAuth.status(this.gatewayRequest(p, c!)),
      "gateway.auth.start": (p, c) => this.gatewayAuth.start(this.gatewayRequest(p, c!)),
      "gateway.auth.cancel": (p, c) => this.gatewayAuth.cancel(this.gatewayRequest(p, c!)),
      "gateway.auth.logout": (p, c) => this.gatewayAuth.logout(this.gatewayRequest(p, c!)),
      "gateway.authorizeSubscription": (p, c) => this.gatewayAuth.authorizeSubscription(this.gatewayRequest(p, c!)),
      "harnessAccounts.list": (p) => this.harnessAccounts.list(p),
      "harnessAccounts.create": (p) => this.harnessAccounts.create(p),
      "harnessAccounts.update": (p) => this.harnessAccounts.update(p),
      "harnessAccounts.reorder": (p) => this.harnessAccounts.reorder(p),
      "harnessAccounts.setPrimary": (p) => this.harnessAccounts.setPrimary(p),
      "harnessAccounts.pool.resolve": (p) => {
        const { targetId, model, buckets } = parseWithSchema(resolvePoolInput, p, "harnessAccounts.pool.resolve");
        return this.harnessAccounts.resolvePool(targetId, { ...(model !== undefined && { model }), ...(buckets !== undefined && { buckets }) });
      },
      "harnessAccounts.pool.refresh": (p) => {
        const { targetId, auto } = parseWithSchema(poolRefreshInput, p, "harnessAccounts.pool.refresh");
        return this.refreshPool(targetId, auto);
      },
      "harnessAccounts.remove": p => this.supplyPools.identityWrites.run(() =>
        this.harnessAccounts.remove(p, account => this.supplyPools.removeAccount(account))),
      "harnessAccounts.auth.status": (p) => this.harnessAccounts.status(p),
      "harnessAccounts.auth.start": (p) => this.harnessAccounts.start(p),
      "harnessAccounts.auth.cancel": (p) => this.harnessAccounts.cancel(p),
      "harnessAccounts.auth.logout": (p) => this.harnessAccounts.logout(p),
      "platform.account.status": (_p, c) => this.platformAccount.status(c),
      "platform.account.start": (_p, c) => this.platformAccount.start(c),
      "platform.account.cancel": (_p, c) => this.platformAccount.cancel(c),
      "platform.account.logout": (_p, c) => this.platformAccount.logout(c),
      "platform.account.request": (p, c) => this.platformAccount.request(p, c),
      "platform.contribution.authorize": (p, c) => this.platformAccount.authorizeContribution(p, c),
      "platform.contribution.cancel": (p, c) => this.platformAccount.cancelContributionAuth(p, c),
      "host.text.status": (p, c) => this.hostText.status(p, c),
      "host.text.complete": (p, c) => this.hostText.complete(p, c),
      "host.text.cancel": (p, c) => this.hostText.cancel(p, c),
      "quota.list": async (p): Promise<QuotaListResult> => {
        const { scope } = parseWithSchema(quotaListInput, p, "quota.list");
        return { items: scope === "gateway" ? await this.gatewayQuotas(false) : await this.storedQuotas(scope) };
      },
      "quota.get": (p) => this.getQuota(parseWithSchema(quotaGetInput, p, "quota.get"), false),
      "quota.refresh": (p) => this.getQuota(parseWithSchema(quotaRefreshInput, p, "quota.refresh"), true),
      "quota.subscription.list": p => {
        const { scope } = parseWithSchema(subscriptionListInput, p, "quota.subscription.list");
        return { items: this.subscriptions.list(scope) };
      },
      "quota.subscription.set": p => this.setSubscription(parseWithSchema(subscriptionSetInput, p, "quota.subscription.set")),
      "usage.runtime.entries": async () => {
        const accounts = usageAccountBindings((await this.catalog.read(["identity"])).resources);
        return this.turnUsage.entries().map(row => projectRuntimeUsage(row, accounts));
      },
      "usage.runtime.summary": async (p, caller) => {
        if (caller?.callerKind === "plugin" && this.authority.hasPrivilege(caller.callerId, "groups") &&
            !hikooIdSchema.safeParse(p.workspaceId).success) throw forbidden("A registered workspaceId is required.");
        const { workspaceId, range, includeGateway } = parseWithSchema(runtimeUsageInput, p, "usage.runtime.summary");
        if (workspaceId) await registeredWorkspace(this.home, workspaceId);
        const accounts = usageAccountBindings((await this.catalog.read(["identity"])).resources);
        return this.turnUsage.summary(workspaceId, range, includeGateway, accounts);
      },
      "usage.unified.summary": p => this.unifiedUsage.summary(p),
      "usage.unified.ledger": p => this.unifiedUsage.ledger(p),
      "usage.unified.refresh": p => this.unifiedUsage.refresh(p),
      "materials.list": (_, c) => ({
        materials: [...this.runs.values()]
          .filter((r) => r.callerId === callerKey(c!))
          .map(({ root, ...r }) => r),
      }),
      "materials.prepare": async (p, c) => {
        const f = await this.freeze(
          p.selections ?? [],
          c!,
          false,
          p.label === undefined ? undefined : rpcString(p.label, "label"),
        );
        return {
          materialsId: f.id,
          skills: f.skills,
          mcp: f.mcp.map((m) => ({ id: m.id, targetId: m.targetId, digest: m.digest })),
        };
      },
      "materials.release": (p, c) => this.release(nonEmptyString(p.materialsId, "materialsId"), c!),
      "resources.list": () => this.catalog.read(),
      "avatars.import": (p) => importAvatar(this.home, p),
      "locations.openTerminal": (p, c) => this.locations.openTerminal(p, c!),
      "locations.openDesktop": (p, c) => this.locations.openDesktop(p, c!),
      "locations.recover": (p) => this.locations.recover(p),
      "locations.trashItem": (p, c) => this.workspaceLocations.trash(p, c!),
      "locations.revealInFileManager": localFileOnly(p => this.workspaceLocations.reveal(p), DETAIL_CODES.REVEAL_UNAVAILABLE),
      "locations.openWorkspaceFile": localFileOnly(p => this.workspaceLocations.openWorkspace(p)),
      "locations.openLocalFile": localFileOnly(p => this.workspaceLocations.openLocal(p)),
      "locations.revealLocalFile": localFileOnly(p => this.workspaceLocations.revealLocal(p), DETAIL_CODES.REVEAL_UNAVAILABLE),
      "media.issueWorkspaceStream": localFileOnly(p => this.localMedia.issueWorkspace(rpcString(p.workspaceId, "workspaceId"),
        () => this.workspaceLocations.workspaceMedia(p))),
      "media.issueLocalFileStream": localFileOnly(async p => this.localMedia.issue(await this.workspaceLocations.localMedia(p))),
      "browsers.open": (p) => this.locations.openBrowser(p),
      "mcp.preview": (p) => this.preview(p.mcpId, p.harnessId),
      "mcp.confirm": async (p) => {
        const digest = rpcString(p.digest, "digest");
        const b = await this.preview(p.mcpId, p.harnessId);
        if (digest !== b.digest)
          throw failedPrecondition("MCP configuration changed. Review it again.");
        const values = object(p.values ?? {}, "credential values");
        const config = b.target.config;
        const refs = Object.values(config.type === "stdio" ? config.env : config.headers).flatMap((v) =>
          typeof v === "string" ? [] : [v.$secret],
        );
        for (const [key, value] of Object.entries(values))
          if (!refs.includes(key) || typeof value !== "string")
            throw invalidArgument("Unrecognized credential key.");
        await this.vault.confirm(b.key, b.digest, values as Record<string, string>);
        return true;
      },
      "mcp.remove": async (p) => {
        const id = checkId(p.mcpId);
        const removed = await removeResource(this.home, "mcp", id);
        if (removed) this.catalog.invalidate("mcp", id);
        await this.vault.forgetMcp(id);
        return removed;
      },
      "mcp.check": async (p) => {
        const m = (await readResource(this.home, "mcp", checkId(p.mcpId))) as Mcp;
        const d = await this.destination(p.harnessId);
        const { server, sensitive } = await this.material(m, d);
        return checkMcp(server, sensitive);
      },
      "secrets.set": (p, c) => this.vault.set(nonEmptyString(p.key, "key"), rpcString(p.value, "value"), c!),
      "secrets.delete": (p, c) => this.vault.delete(nonEmptyString(p.key, "key"), c!),
      "secrets.status": (p, c) => {
        if (!Array.isArray(p.keys) || !p.keys.every((key) => typeof key === "string"))
          throw invalidArgument("Expected credential keys.");
        if (p.keys.some((key) => key.startsWith("mcp/"))) assertCorePolicy("mcp.secrets.status", c, this.authority);
        return this.vault.status(p.keys, c!);
      },
      "secrets.readOwn": (p, c) => this.vault.readOwn(nonEmptyString(p.key, "key"), c!),
      "gateway.status": (p, c) => {
        const owner = this.resolveGatewayOwner(c!, p.providerId);
        if (!Array.isArray(p.gatewayIds)) throw invalidArgument("Expected gatewayIds array.");
        return this.vault.gatewayStatus(owner, p.gatewayIds as string[]);
      },
      "gateway.commit": (p, c) => {
        const input = parseWithSchema(gatewayCommitSchema, p, "gateway.commit");
        const commit = () => this.vault.gatewayCommit(c!.callerId, input);
        if (input.userTags === undefined) return commit();
        return this.tags.updateMany("gateway", new Map([[input.gatewayId, normalizeUserTags(input.userTags)]]), commit);
      },
      "gateway.revokeConfirmation": (p, c) => {
        const owner = this.resolveGatewayOwner(c!, p.providerId);
        return this.vault.gatewayRevokeConfirmation(owner, p.gatewayId as string);
      },
      "gateway.forget": (p, c) => {
        const owner = this.resolveGatewayOwner(c!, p.providerId);
        const gatewayId = checkId(p.gatewayId);
        this.gatewayAuth.forget(gatewayId);
        return this.vault.gatewayForget(owner, gatewayId);
      },
      "gateway.readAuthorized": (p, c) => {
        return this.vault.gatewayReadAuthorized(c!.callerId, p as unknown as Parameters<SecretVault["gatewayReadAuthorized"]>[1]);
      },
      "secretary.delegate": (p, c) => {
        if (!this.delegateSecretary) throw notSupported("Secretary delegation is unavailable in this environment.");
        return this.delegateSecretary(p, c!);
      },
      "app.restart": async (_p, c) => {
        if (!this.requestRestart) {
          throw notSupported("Desktop shell restart is unavailable in this environment.");
        }
        return this.requestRestart(c!);
      },
    } satisfies Record<keyof typeof CORE_BASE_POLICY, RpcHandler>;
    const remoteTransfers = {
      "remote.env.job.submit": p => remoteCall("remote.env.job.submit", p),
      "remote.env.job.list": p => remoteCall("remote.env.job.list", p),
      "remote.env.job.status": p => remoteCall("remote.env.job.status", p),
      "remote.env.job.logs": p => remoteCall("remote.env.job.logs", p),
      "remote.env.job.cancel": p => remoteCall("remote.env.job.cancel", p),
      "remote.env.job.discard": p => remoteCall("remote.env.job.discard", p),
      "remote.env.job.ack": p => remoteCall("remote.env.job.ack", p),
      "remote.env.job.collect": p => remoteCall("remote.env.job.collect", p),
    } satisfies Record<string, RpcHandler>;
    const handlers = { ...baseHandlers, ...remoteTransfers, ...this.terminals?.methods() };
    const guarded = Object.fromEntries(Object.entries(handlers).map(([method, handler]) => {
      const invoke: RpcHandler = async (p, caller) => {
        const policy = !Object.hasOwn(remoteTransfers, method) ? method as CoreMethod
          : method.startsWith("remote.env.job.") && p.hostId === undefined ? "remote.env.listActive" : "remote.env.run";
        assertCorePolicy(policy, caller, this.authority);
        try {
          return await handler(p, caller);
        } catch (error) {
          if (isVortexError(error) && error.details?.code === "MACOS_PERMISSION_DENIED") {
            void this.notifications.system("MACOS_PERMISSION_DENIED", "macos", "macOS permission required",
              "Check app permissions in System Settings.").catch(console.error);
          }
          throw error;
        }
      };
      return [method, invoke];
    }));
    return {
      manifest: {
        manifestVersion: 1,
        protocolMajor: 1,
        id: "vortex.core",
        name: "Throne resources",
        version: "1.0.0",
        kind: "capability",
        capabilities: [{ name: "hikoo.core", version: 1, methods: Object.keys(guarded) }],
      },
      activate: context => {
        const offLibrary = context.host.onEvent("hikoo.library-of-ai.changed", payload => {
          const event = payload as { workspaceId?: unknown; removed?: boolean; archived?: boolean } | undefined;
          if (typeof event?.workspaceId === "string" && (event.removed === true || event.archived === true) &&
              this.authority.isOfficial("hikoo.library-of-ai")) this.localMedia.revokeWorkspace(event.workspaceId);
        });
        const offWritten = context.host.onEvent("hikoo.as-ai-has-written.workspaceArchived", payload => {
          const event = payload as { workspaceId?: unknown } | undefined;
          if (typeof event?.workspaceId === "string" && this.authority.hasPrivilege("hikoo.as-ai-has-written", "groups"))
            this.localMedia.revokeWorkspace(event.workspaceId);
        });
        return { methods: guarded, dispose: () => { offLibrary(); offWritten(); } };
      },
    };
  }
}
