import { constants, createReadStream, createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createGunzip } from "node:zlib";
import { extract } from "tar";
import semver from "semver";
import {
  CHANNEL_PROVIDER_CAPABILITY,
  HARNESS_ADAPTER_CAPABILITY,
  MARKET_PLUGIN_ID,
  THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT,
  THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT,
  busy,
  canonicalHotUpdateJson,
  compareStrictSemver,
  conflict,
  failedPrecondition,
  forbidden,
  hotUpdateChannelForVersion,
  invalidArgument,
  isHotUpdatableOfficialPluginId,
  isOfficialPluginId,
  isValidPluginId,
  isVortexError,
  notFound,
  validatePluginManifest,
  type PluginManifest,
  type OfficialPluginHotUpdateEntry,
  type OfficialPluginWithdrawnEntry,
  type PluginHotUpdateBlockReason,
  type PluginHotUpdateChannel,
  type PluginHotUpdateRollbackNotice,
  type PluginHotUpdateRollbackReason,
  type PluginInstance,
  type PluginStatus,
  type PluginUiHealthReport,
  type UiPreferences,
  type VortexError,
} from "@hikoo-core/ai-law-contracts";
import { communityMaterialSchema, communitySpkiSha256, isOfficialReleaseKey, isPathWithin, readJsonFile, resolvePluginUiFiles, SerialQueue, writeJsonAtomic,
  type CommunityMaterial, type SignedCommunityRevocations } from "@hikoo-core/ai-tide-core";
import {
  archiveLimit, boundedArchive, checkReleaseSource, digestArchive, keyFingerprint,
  parseReleaseSignature, platformTarget, publicPem, publisherFingerprint, readReleaseSignature,
  readSmallLocalFile, recordedSignatureStatus, requireHotUpdateNativeHelpers, verifySignatureBytes,
  type InstalledRelease, type PluginSignatureStatus, type PluginVerifyParams, type PluginVerifyResult as BaseVerifyResult,
  type ReleaseSignature,
} from "./installer-verify.js";
import { GATEWAY_PORT_NOT_RETAINED, PluginSwitchBlocked, type PluginReplacementOptions, type ThroneRuntime } from "./runtime.js";
import { downloadHttps, type DownloadProxy } from "./public-download.js";
import { TelegramReplacement, telegramPluginId } from "./telegram-replacement.js";
import type { SecretVault } from "./vault.js";
import { communityId, communitySandboxSupported, needsCommunitySandbox } from "./community-sandbox.js";
import { CommunityRevocationStore, type CommunityInstalled } from "./community-revocations.js";
import { defaultLogger } from "./plugin-logger.js";
import { availableBundledPlugin, bundledPluginDisplay, onRequestOnly } from "./bundled-plugin-meta.js";
import { PluginHotUpdateStore } from "./plugin-hot-update-store.js";

export type {
  InstalledRelease, PluginSignatureStatus, PluginVerifyParams, ReleaseSignature,
} from "./installer-verify.js";

export type PluginVerifyResult = BaseVerifyResult & { requiresMarket?: true; reason?: string };
const requiresMarket = { requiresMarket: true, reason: "Install this plugin through Market of AI for its approved isolation policy." } as const;

const marketCenterProtected = () => forbidden("「插件与市场」中心为核心组件，不可停用或卸载");

export interface PluginInventoryItem {
  id: string;
  name: string;
  kind?: PluginManifest["kind"];
  description?: string;
  capabilities?: string[];
  /** `available`: shipped with the app but installed only when the user asks, as channel plugins are. */
  source: "installed" | "bundled" | "available";
  publisher: "official" | "trusted" | "untrusted";
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  marketRecovery?: { kind: "rollback" | "bundled"; version: string; target?: string };
  signatureStatus: PluginSignatureStatus;
  state: PluginStatus["state"] | "load-error" | "disabled" | "disabled-revoked" | "available";
  enabled: boolean;
  error?: string;
  versions: Array<InstalledRelease & { compatible: boolean; active: boolean }>;
}

export interface PluginInventory {
  officialKeyConfigured: boolean;
  officialKeyTrusted?: boolean;
  officialKeyFingerprint?: string;
  platformTarget: string;
  plugins: PluginInventoryItem[];
  trustedPublishers: Array<{ pluginId: string; fingerprint: string }>;
}

interface RecordOfPlugin {
  enabled?: boolean;
  activeVersion: string;
  activeTarget: string;
  versions: InstalledRelease[];
  dismissedReleases?: ReleaseIdentity[];
  quarantinedReleases?: ReleaseIdentity[];
  staged?: { entry: OfficialPluginHotUpdateEntry; owned: boolean };
  previousHealthy?: ReleaseIdentity;
  observing?: PluginObservation;
  lastRollback?: PluginHotUpdateRollbackNotice;
}

type PluginObservation = {
  candidate: ReleaseIdentity;
  previousHealthy?: ReleaseIdentity;
  startedAtMs: number;
  deadlineMs: number;
  instanceId?: string;
  mountKey?: string;
  failureReason?: PluginHotUpdateRollbackReason;
  cleanShutdownRemainingMs?: number;
};
type PluginWatchdog = {
  observation: PluginObservation;
  mountingViews: Map<string, number>;
  timer?: ReturnType<typeof setTimeout>;
  failurePending?: boolean;
};

export type ReleaseIdentity = Pick<InstalledRelease, "version" | "target" | "sha256">;
export type PluginSwitchRequest = { pluginId: string; uiIdle: boolean; uiBlockReasons?: PluginHotUpdateBlockReason[] };
export type PluginCommitRequest = PluginSwitchRequest & ReleaseIdentity;
export type PluginWithdrawnRollbackRequest = PluginSwitchRequest &
  Pick<OfficialPluginWithdrawnEntry, "version" | "target" | "sha256" | "rollbackToVersion">;
export type PluginDiscardRequest = { pluginId: string } & Partial<ReleaseIdentity>;
export type PluginSwitchResult = {
  applied: boolean; blockedReasons: PluginHotUpdateBlockReason[]; version?: string; observingDeadlineMs?: number;
};
export interface PluginHotUpdateDaemonState {
  platformTarget: string;
  withdrawals: OfficialPluginWithdrawnEntry[];
  noAutoInstall: string[];
  recentRollbacks: PluginHotUpdateRollbackNotice[];
  plugins: Array<{
    pluginId: string; title?: string; enabled: boolean; active?: ReleaseIdentity;
    versions: ReleaseIdentity[]; staged?: ReleaseIdentity; quarantinedReleases: ReleaseIdentity[];
    dismissedReleases?: ReleaseIdentity[];
    observing?: { candidate: ReleaseIdentity; deadlineMs: number };
  }>;
}

type ReleaseSelection = "explicit" | ReleaseIdentity;
type ActivationOptions = {
  bundled?: boolean;
  runtimeTarget?: string;
  onCommitted?: () => void;
  selection?: ReleaseSelection;
  replacement?: PluginReplacementOptions;
  beforeCommit?: () => void;
  updateRecord?: (record: RecordOfPlugin, instanceId?: string) => RecordOfPlugin;
};
type PluginHotUpdateOptions = {
  ephemeralKey?: boolean;
  allowLoopbackHttp?: boolean;
  packagedMac?: boolean;
  checkActivity?: (id: string) => PluginHotUpdateBlockReason[];
  observationMs?: number;
  uiMountTimeoutMs?: number;
};

export type MarketExecutableType = "channel" | "harness_adapter";
type ActivePlugin = { version: string; target?: string; sha256?: string } | null;
export interface MarketInstallPolicy {
  type: MarketExecutableType;
  runtimeTarget?: string;
  expectedActive: ActivePlugin;
  community?: CommunityMaterial;
}

const installedCommunity = (row?: InstalledRelease): row is CommunityInstalled => !!row?.community && !!row.signerSpkiSha256;
const releaseIdentity = ({ version, target, sha256 }: InstalledRelease) => ({ version, target, sha256 });
const sameIdentity = (a?: ReleaseIdentity, b?: ReleaseIdentity) => !!a && !!b &&
  a.version === b.version && a.target === b.target && a.sha256 === b.sha256;
const isStageOnly = (record: RecordOfPlugin | undefined, release: ReleaseIdentity) =>
  record?.staged?.owned === true && sameIdentity(record.staged.entry, release);
const installedVersions = (record?: RecordOfPlugin) =>
  (Array.isArray(record?.versions) ? record.versions : []).filter(row => !isStageOnly(record, row));
const matchesPartialIdentity = (row: ReleaseIdentity, filter: Partial<ReleaseIdentity>) =>
  (filter.version === undefined || row.version === filter.version) &&
  (filter.target === undefined || row.target === filter.target) && (filter.sha256 === undefined || row.sha256 === filter.sha256);
const sameSlot = (a: ReleaseIdentity, b: ReleaseIdentity) => a.version === b.version && a.target === b.target;
const uiArchiveIdentity = (id: string, row?: InstalledRelease) => isHotUpdatableOfficialPluginId(id) ? row?.sha256 : undefined;
const stalePlan = () => failedPrecondition("The plugin release is no longer the recommended update.",
  { code: "PLUGIN_HOT_UPDATE_PLAN_STALE" });
const isStalePlan = (error: unknown) => isVortexError(error) && error.details?.code === "PLUGIN_HOT_UPDATE_PLAN_STALE";
const gatewayRestoreFailure = (error: unknown): VortexError | undefined => error instanceof AggregateError
  ? error.errors.slice(1).find((failure): failure is VortexError =>
    isVortexError(failure) && failure.details?.code === GATEWAY_PORT_NOT_RETAINED)
  : undefined;
const revoked = (reason?: string) => forbidden(reason || "This community plugin release was revoked.", { code: "PLUGIN_REVOKED" });

const releaseMetadata = ".hikoo-release.json";
const watchdogAdmissionRetryMs = 1_000;

async function unpack(file: string, root: string) {
  let problem: Error | undefined;
  const bounded = boundedArchive();
  const pipe = pipeline(createReadStream(file), createGunzip(), bounded);
  pipe.catch(() => {});
  const chunks = bounded[Symbol.asyncIterator]();
  // Keep reading the gzip stream after the parser reaches the tar end marker.
  const input: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({ next: () => chunks.next() }),
  };
  try {
    await extract({
      input,
      cwd: root,
      strict: true,
      preservePaths: false,
      noChmod: true,
      preserveOwner: false,
      filter(path, item) {
        const entry = item as { type?: string; size: number };
        const parts = path.replace(/\/$/, "").split("/");
        if (
          !["File", "Directory"].includes(entry.type ?? "") ||
          parts.some((p) => !p || p === "." || p === ".." || /[\\\x00-\x1f]/.test(p)) ||
          entry.size > archiveLimit
        ) {
          problem ??= invalidArgument("Unsupported plugin archive entry.");
          return false;
        }
        return !problem;
      },
    });
    while (!(await chunks.next()).done);
    await pipe;
  } finally {
    bounded.destroy();
    await pipe.catch(() => {});
  }
  if (problem) throw problem;
}
async function publishDirectory(src: string, dest: string) {
  for (let n = 0; ; n++) {
    try {
      await rename(src, dest);
      return;
    } catch (e) {
      if (
        process.platform !== "win32" ||
        n === 5 ||
        !["EBUSY", "EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")
      )
        throw e;
      await delay(40 * (n + 1));
    }
  }
}
async function fetchHttpsArchive(source: string, proxy?: DownloadProxy): Promise<Readable> {
  const res = await downloadHttps(source, 90_000, proxy);
  const status = res.statusCode ?? 0;
  if (status >= 200 && status < 300) return res;
  res.destroy();
  throw failedPrecondition("Plugin download failed.", { status });
}
export class PluginInstaller {
  readonly loadErrors = new Map<string, string>();
  private readonly jobs = new Map<string, SerialQueue>();
  private readonly writer = new SerialQueue();
  /** Directories of releases shipped with the app, as passed to `preinstall`. */
  private readonly bundledDirs = new Set<string>();
  private state: Record<string, RecordOfPlugin> = Object.create(null);
  private trusted: Record<string, string> = Object.create(null);
  private readonly telegram?: TelegramReplacement;
  private readonly communityQueue = new SerialQueue();
  private readonly revocations: CommunityRevocationStore;
  private readonly hotUpdates: PluginHotUpdateStore;
  private readonly observers = new Map<string, PluginWatchdog>();
  private readonly switchRequests = new Map<string, Set<PluginSwitchRequest>>();
  private readonly stopWatching: Array<() => void> = [];
  private hotUpdatesClosed = false;
  constructor(
    private readonly throne: ThroneRuntime,
    private readonly privateRoot: string,
    private readonly official?: string,
    private readonly prepare?: (manifest: PluginManifest, instance: PluginInstance, runtimeTarget?: string) => Promise<() => void>,
    private readonly downloadProxy?: DownloadProxy,
    private readonly onDeactivate?: (id: string) => void,
    vault?: SecretVault,
    revocationAuthority?: string,
    private readonly hotUpdateOptions: PluginHotUpdateOptions = {},
  ) {
    if (vault) this.telegram = new TelegramReplacement(throne.layout.rootDir, throne.layout.pluginDirs(telegramPluginId).dataDir, vault);
    this.revocations = new CommunityRevocationStore(privateRoot, revocationAuthority);
    this.hotUpdates = new PluginHotUpdateStore(privateRoot, official, hotUpdateOptions.allowLoopbackHttp);
    for (const [topic, reason] of [
      ["throne.worker.exited", "watchdog-exit"], ["throne.plugin.error", "watchdog-error"],
    ] as const) {
      this.stopWatching.push(throne.onEvent(topic, raw => {
        const { pluginId, instanceId } = raw as { pluginId: string; instanceId?: string };
        if (instanceId && isHotUpdatableOfficialPluginId(pluginId)) this.handleWatchdogFailure(pluginId, reason, { instanceId });
      }));
    }
  }
  private get registry() {
    return join(this.throne.layout.rootDir, "registry.json");
  }
  private get publishers() {
    return join(this.privateRoot, "publishers.json");
  }
  private get dismissedFile() {
    return join(this.throne.layout.rootDir, "bundled-dismissed.json");
  }
  private async markDismissed(id: string, dismissed: boolean) {
    const ids = new Set(await readJsonFile<string[]>(this.dismissedFile, []));
    if (ids.has(id) === dismissed) return;
    if (dismissed) ids.add(id);
    else ids.delete(id);
    await writeJsonAtomic(this.dismissedFile, [...ids]);
  }
  private directory(id: string, r: InstalledRelease) {
    return join(this.throne.layout.pluginsDir, id, r.version, r.target);
  }
  private queue(id: string) {
    let job = this.jobs.get(id);
    if (!job) this.jobs.set(id, (job = new SerialQueue()));
    return job;
  }
  private runRelease<T>(id: string, action: () => Promise<T>) {
    const run = () => this.queue(id).run(action);
    return communityId(id) ? this.communityQueue.run(run) : run();
  }

  private communityRecord(signed: ReleaseSignature, type: MarketExecutableType, source: CommunityMaterial): CommunityInstalled {
    const material = communityMaterialSchema.parse(source);
    const { pin, release, publisherPem, build } = material;
    const prefix = type === "channel" ? "channels/" : "harness-adapters/";
    if (!pin.id.startsWith(prefix) || pin.version !== signed.version || signed.target !== "any" ||
      signed.pluginId !== release.native_plugin_id || signed.pluginId !== "community." + release.owner_namespace_slug + "." + pin.id.slice(prefix.length) ||
      release.archive_sha256 !== signed.sha256 || build.archive_sha256 !== signed.sha256 ||
      communitySpkiSha256(publisherPem) !== release.signer_spki_sha256 ||
      (type === "harness_adapter" ? !release.target_id?.startsWith("community-" + release.owner_github_id + "-") : release.target_id !== undefined)) {
      throw forbidden("The verified market pin, publisher and signed native release disagree.");
    }
    return { ...releaseIdentity(signed), signerSpkiSha256: release.signer_spki_sha256,
      community: { marketId: pin.id, release, publisherPem, egressHosts: material.egressHosts } };
  }

  private async requireRunnableCommunity(release: CommunityInstalled, installing = false) {
    if (!this.revocations.revision) throw forbidden("No verified community revocation snapshot.");
    const match = this.revocations.match(release);
    const disabled = this.revocations.disabled(release);
    if (disabled) throw revoked(disabled);
    if (installing && match?.severity === "yank") throw forbidden(match.reason, { code: "RELEASE_YANKED" });
    if (!this.publisherKey(release.community.release.native_plugin_id)) throw forbidden("The community publisher is no longer trusted.");
    if (!await communitySandboxSupported()) {
      throw failedPrecondition("This host cannot enforce the declared community isolation policy.", { code: "COMMUNITY_SANDBOX_UNSUPPORTED" });
    }
  }

  private communityRuntime(row: CommunityInstalled) {
    return { privateRoot: this.privateRoot, egressHosts: row.community.egressHosts, ...(row.community.marketId.startsWith("channels/") ? {
      channelFile: join(this.throne.layout.rootDir, "channels", row.community.marketId.split("/")[1] + ".json"),
    } : {}) };
  }

  async syncCommunityRevocations(envelope: SignedCommunityRevocations) {
    return this.communityQueue.run(async () => {
      const next = this.revocations.prepare(envelope);
      const active = Object.keys(this.state).map(id => this.installedActive(id)).filter(installedCommunity);
      await this.revocations.commit(next, active);
      for (const [id, record] of Object.entries(this.state)) {
        const denied = record.versions.filter(installedCommunity).filter(row => this.revocations.disabled(row));
        if (!denied.length) continue;
        await this.queue(id).run(async () => {
          const row = this.installedActive(id);
          const reason = installedCommunity(row) && this.revocations.disabled(row);
          const visible = reason && !!this.throne.getPluginManifest(id);
          if (reason) this.onDeactivate?.(id);
          await this.throne.disableCommunityReleases(id, new Set(denied.map(row => this.directory(id, row))));
          if (visible) this.throne.emitEvent("throne.community.revoked", { pluginId: id, reason, revision: this.revocations.revision });
        });
      }
      return { revision: this.revocations.revision };
    });
  }
  async load(onAdapterLoadFailed?: (id: string) => void) {
    this.loadErrors.clear();
    this.trusted = await readJsonFile(this.publishers, {});
    await this.revocations.load();
    await this.hotUpdates.load();
    this.state = await readJsonFile(this.registry, {});
    await this.telegram?.recover(this.installedActive(telegramPluginId));
    for (const [id, r] of Object.entries(this.state)) {
      if (r.enabled === false) continue;
      let adapter = isValidPluginId(id) && id.startsWith("vortex.adapter.");
      try {
        let active = this.installedActive(id);
        let recoveredManifest: PluginManifest | undefined;
        if (!active && r.staged) continue;
        adapter ||= Boolean(active?.community?.release?.target_id);
        const official = isHotUpdatableOfficialPluginId(id);
        if (active && official && (sameIdentity(r.observing?.candidate, active) ||
          this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(active) }, true))) {
          const recovered = await this.recoverHotUpdateOnLoad(id, active, r);
          active = recovered?.release;
          recoveredManifest = recovered?.manifest;
        }
        if (
          !active ||
          !isValidPluginId(id) ||
          !semver.valid(active.version) ||
          !this.isSelectableRelease(id, active)
        )
          throw failedPrecondition("Invalid active plugin record.");
        const dir = this.directory(id, active);
        const m = recoveredManifest ?? await this.manifest(dir, id, active);
        adapter ||= m.kind === "harness-adapter";
        if (communityId(id)) {
          if (!installedCommunity(active)) throw forbidden("Community release is missing its approved origin.");
          if (this.revocations.disabled(active)) continue;
          await this.requireRunnableCommunity(active);
        }
        this.throne.registerManifest(m, dir, installedCommunity(active) ? this.communityRuntime(active) : undefined,
          uiArchiveIdentity(id, active));
        const observing = this.installedRecord(id)?.observing;
        if (observing && sameIdentity(observing.candidate, active)) this.watchObservation(id, observing);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.loadErrors.set(id, message);
        if (adapter) onAdapterLoadFailed?.(id);
        console.error(`[throne:installer] Failed to load plugin "${id}": ${message}`);
      }
    }
  }
  /**
   * Installs or upgrades the releases shipped with the app. Plugins installed only on request are
   * upgraded when already installed and otherwise wait for `installBundled`.
   */
  async preinstall(directory: string): Promise<string[]> {
    this.bundledDirs.add(directory);
    const installed: string[] = [];
    for (const { name, source, signature, error } of (await this.bundledReleases(directory))
      .sort((a, b) => semver.rcompare(a.signature?.version ?? "0.0.0", b.signature?.version ?? "0.0.0"))) {
      try {
        if (error !== undefined) throw error;
        if (!signature || !this.isOfficial(signature.pluginId)) throw forbidden("Bundled releases must have an official signature.");
        if (onRequestOnly(signature.pluginId) && !this.installedRecord(signature.pluginId)) continue;
        if (this.matchesTarget(signature.target) && await this.install(source, signature, false, true)) {
          installed.push(signature.pluginId);
        }
      } catch (error) {
        console.error(`[throne:installer] Could not preinstall "${name}":`, error instanceof Error ? error.message : String(error));
      }
    }
    return installed;
  }
  /** Release archives in a shipped directory, each with its signature statement or the error reading it. */
  private async bundledReleases(directory: string) {
    let entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const manifestPath = join(directory, "manifest.json");
    try {
      const manifest = await readJsonFile<{ releases: unknown }>(manifestPath);
      if (manifest !== undefined) {
        const names = manifest?.releases;
        if (!Array.isArray(names) || !names.every(name => typeof name === "string")) throw invalidArgument("Invalid bundled releases.");
        const shipped = new Set(names);
        entries = entries.filter(entry => shipped.has(entry.name));
      }
    } catch (error) { return [{ name: "manifest.json", source: manifestPath, signature: undefined, error }]; }
    return Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith(".tar.gz")).map(async ({ name }) => {
      const source = join(directory, name);
      try {
        return { name, source, signature: parseReleaseSignature(JSON.parse(
          await readSmallLocalFile(source + ".signature.json", 64 * 1024, "Release signature"))), error: undefined };
      } catch (error) {
        return { name, source, signature: undefined, error };
      }
    }));
  }
  /** Shipped releases for explicit installation, including Market recovery. */
  private async availableBundled() {
    let dismissed: Set<string> | undefined;
    const available = new Map<string, { source: string; signature: ReleaseSignature }>();
    for (const directory of this.bundledDirs) {
      for (const { source, signature } of await this.bundledReleases(directory).catch(() => [])) {
        if (!signature || !this.isOfficial(signature.pluginId) || !this.matchesTarget(signature.target)) continue;
        const id = signature.pluginId;
        if (id !== MARKET_PLUGIN_ID) {
          if (this.installedRecord(id)) continue;
          if (!onRequestOnly(id)) {
            dismissed ??= new Set(await readJsonFile<string[]>(this.dismissedFile, []));
            if (!dismissed.has(id)) continue;
          }
        }
        const current = available.get(id);
        if (!current || semver.gt(signature.version, current.signature.version)) available.set(id, { source, signature });
      }
    }
    return [...available.values()];
  }

  private activity(request: PluginSwitchRequest) {
    return () => [
      ...(this.hotUpdatesClosed ? ["switching" as const] : []),
      ...(this.hotUpdateOptions.checkActivity?.(request.pluginId) ?? []),
      ...(!request.uiIdle ? request.uiBlockReasons?.length ? request.uiBlockReasons : ["dirty-view" as const] : []),
    ];
  }

  checkPluginSwitchAdmission(params: PluginSwitchRequest) {
    this.requireHotUpdateId(params.pluginId);
    return this.throne.checkPluginSwitchAdmission(params.pluginId, this.activity(params));
  }

  updatePluginHotUpdateUiActivity(params: PluginSwitchRequest) {
    this.requireHotUpdateId(params.pluginId);
    if (params.uiIdle) return;
    for (const request of this.switchRequests.get(params.pluginId) ?? []) {
      request.uiIdle = false;
      request.uiBlockReasons = params.uiBlockReasons;
    }
  }

  private async withSwitchActivity(params: PluginSwitchRequest,
    work: (checkActivity: () => PluginHotUpdateBlockReason[]) => Promise<PluginSwitchResult>) {
    const id = params.pluginId;
    this.requireHotUpdateId(id);
    const request = { ...params };
    const pending = this.switchRequests.get(id) ?? new Set<PluginSwitchRequest>();
    this.switchRequests.set(id, pending);
    pending.add(request);
    try {
      return await this.queue(id).run(() => work(this.activity(request)));
    } finally {
      pending.delete(request);
      if (!pending.size) this.switchRequests.delete(id);
    }
  }

  async syncPluginHotUpdateManifest(channel: PluginHotUpdateChannel, manifest: unknown) {
    const result = await this.hotUpdates.sync(channel, manifest);
    for (const [id, record] of Object.entries(this.state)) {
      if (!record.staged || this.isRecommended(record.staged.entry)) continue;
      void this.queue(id).run(async () => {
        const current = this.installedRecord(id)?.staged;
        if (current && !this.isRecommended(current.entry)) await this.discardHotStage(id, current.entry);
      }).catch(error => defaultLogger("installer").warn("Could not discard an obsolete hot update.", { id, error }));
    }
    return result;
  }

  async getPluginHotUpdateDaemonState(): Promise<PluginHotUpdateDaemonState> {
    const noAutoInstall = new Set(await readJsonFile<string[]>(this.dismissedFile, []));
    for (const { pluginId } of this.hotUpdates.entries) {
      if (!this.installedActive(pluginId) && (onRequestOnly(pluginId) || this.throne.getPluginManifest(pluginId)))
        noAutoInstall.add(pluginId);
    }
    const plugins = Object.entries(this.state).filter(([id]) => isHotUpdatableOfficialPluginId(id));
    return {
      platformTarget,
      noAutoInstall: [...noAutoInstall],
      withdrawals: this.hotUpdates.withdrawals,
      recentRollbacks: plugins.flatMap(([, record]) => record.lastRollback ? [record.lastRollback] : [])
        .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10),
      plugins: plugins.map(([pluginId, record]) => {
        const active = this.installedActive(pluginId);
        return {
          pluginId, title: this.throne.getPluginManifest(pluginId)?.name, enabled: record.enabled !== false,
          active: active && releaseIdentity(active),
          versions: installedVersions(record).filter(row => this.isSelectableRelease(pluginId, row)).map(releaseIdentity),
          staged: record.staged && releaseIdentity(record.staged.entry),
          observing: record.observing && { candidate: record.observing.candidate, deadlineMs: record.observing.deadlineMs },
          quarantinedReleases: record.quarantinedReleases ?? [],
          dismissedReleases: record.dismissedReleases,
        };
      }),
    };
  }

  private requireHotUpdateId(id: string) {
    if (!isHotUpdatableOfficialPluginId(id)) throw invalidArgument("This plugin is outside official hot updates.");
  }

  private isRecommended(entry: OfficialPluginHotUpdateEntry) {
    const current = this.hotUpdates.recommendation(entry);
    if (!current || canonicalHotUpdateJson(entry) !== canonicalHotUpdateJson(current)) return false;
    const { pluginId: id } = entry;
    const active = this.installedActive(id);
    const rollback = active && this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(active) }, true);
    const fallback = rollback?.rollbackToVersion === entry.version;
    const record = this.installedRecord(id);
    return !this.hotUpdates.entries.some(row => {
      if (row.pluginId !== id || !this.matchesTarget(row.target) || fallback && row.version !== entry.version ||
          this.hotUpdates.withdrawal(row) || record?.quarantinedReleases?.some(release => sameIdentity(release, row)) ||
          record?.dismissedReleases?.some(release => sameIdentity(release, row))) return false;
      const order = compareStrictSemver(row.version, entry.version);
      return order > 0 || order === 0 && row.target === platformTarget && entry.target === "any";
    });
  }

  private requireRecommendation(entry: OfficialPluginHotUpdateEntry) {
    if (this.hotUpdatesClosed || !this.isRecommended(entry)) throw stalePlan();
  }

  private async publishHotUpdateFiles(id: string, release: InstalledRelease, stage: string, temp: string, publish: () => Promise<void>) {
    const dest = this.directory(id, release);
    const record = this.installedRecord(id);
    const prior = record?.versions.find(row => sameSlot(row, release));
    const protectedRelease = [this.installedActive(id), record?.previousHealthy, record?.observing?.previousHealthy]
      .some(row => row && sameSlot(row, release));
    if (protectedRelease || this.throne.isReleaseInUse(dest)) {
      if (!sameIdentity(prior, release)) throw conflict("A different active or recovery archive occupies the plugin slot.");
      if (!await this.installableManifest(dest, id, release).catch(() => undefined))
        throw failedPrecondition("The existing recovery release is unavailable.");
      const metadata = await readJsonFile<ReleaseSignature>(join(stage, releaseMetadata));
      await writeJsonAtomic(join(dest, releaseMetadata), metadata);
      await publish();
      return;
    }
    const existing = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const backup = join(temp, "previous");
    if (existing) await publishDirectory(dest, backup);
    let moved = false;
    try {
      await publishDirectory(stage, dest);
      moved = true;
      await publish();
    } catch (error) {
      if (moved) await this.removeReleaseDir(dest);
      if (existing) await publishDirectory(backup, dest);
      throw error;
    }
  }

  stagePluginHotUpdate(entry: OfficialPluginHotUpdateEntry, source: string) {
    const id = entry.pluginId;
    this.requireHotUpdateId(id);
    if (!hotUpdateChannelForVersion(entry.version)) throw invalidArgument("Hot updates require an official prerelease version.");
    return this.queue(id).run(async () => {
      this.requireRecommendation(entry);
      const record = this.installedRecord(id);
      const active = this.installedActive(id);
      if (record?.enabled === false || !active && (onRequestOnly(id) || this.throne.getPluginManifest(id) ||
        (await readJsonFile<string[]>(this.dismissedFile, [])).includes(id))) throw stalePlan();
      const withdrawal = active && this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(active) }, true);
      if (active && compareStrictSemver(entry.version, active.version) <= 0 && withdrawal?.rollbackToVersion !== entry.version)
        throw failedPrecondition("Use explicit rollback for older versions.", { code: "PLUGIN_DOWNGRADE_BLOCKED" });
      if (!this.matchesTarget(entry.target) || !isAbsolute(source) || entry.sizeBytes > archiveLimit)
        throw invalidArgument("Invalid staged plugin archive source, size or platform.");
      if (!this.official || !verifySignatureBytes(entry, this.official))
        throw forbidden("Invalid release signature.", { code: "PLUGIN_SIGNATURE_INVALID" });
      if (record?.quarantinedReleases?.some(row => sameIdentity(row, entry)))
        throw failedPrecondition("This plugin archive has been quarantined.", { code: "PLUGIN_HOT_UPDATE_QUARANTINED" });
      if (record?.dismissedReleases?.some(row => sameIdentity(row, entry))) throw stalePlan();
      if (record?.staged && !this.isRecommended(record.staged.entry)) await this.discardHotStage(id, record.staged.entry);
      const retained = this.installedRecord(id);
      const prior = retained?.versions.find(row => sameSlot(row, entry));
      const retainedStage = retained?.staged;
      if (prior && !sameIdentity(prior, entry) && !record?.quarantinedReleases?.some(row => sameIdentity(row, prior)))
        throw conflict("Different archive already registered for this version and target.");
      if (prior && retainedStage && canonicalHotUpdateJson(retainedStage.entry) === canonicalHotUpdateJson(entry) &&
        await this.installableManifest(this.directory(id, prior), id, prior).catch(() => undefined)) return prior;

      const sourceInfo = await lstat(source);
      if (!sourceInfo.isFile() || sourceInfo.size !== entry.sizeBytes)
        throw forbidden("Plugin archive size does not match the signed manifest.", { code: "PLUGIN_DIGEST_MISMATCH" });
      const dir = this.throne.layout.pluginsDir;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = await mkdtemp(join(dir, ".stage-"));
      try {
        const archive = join(temp, "archive");
        const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const digest = await digestArchive(input.createReadStream({ autoClose: false }),
          createWriteStream(archive, { flags: "wx", mode: 0o600 })).finally(() => input.close());
        if (digest !== entry.sha256 || (await lstat(archive)).size !== entry.sizeBytes)
          throw forbidden("Plugin archive digest mismatch.", { code: "PLUGIN_DIGEST_MISMATCH" });
        const stage = join(temp, "contents");
        await mkdir(stage, { mode: 0o700 });
        await unpack(archive, stage);
        const release: InstalledRelease = releaseIdentity(entry);
        await this.installableManifest(stage, id, release);
        if (await readJsonFile(join(stage, releaseMetadata)) !== undefined) throw invalidArgument("Reserved release metadata.");
        await requireHotUpdateNativeHelpers(stage, release.target, active && this.directory(id, active),
          this.hotUpdateOptions.packagedMac);
        const { signature } = entry;
        const dest = this.directory(id, release);
        await writeJsonAtomic(join(stage, releaseMetadata), { pluginId: id, ...release, signature });
        await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
        await this.throne.waitForRetiringRelease(dest);
        return await this.hotUpdates.withCurrent(async () => {
          this.requireRecommendation(entry);
          if (retainedStage && !sameIdentity(retainedStage.entry, entry)) await this.discardHotStage(id, retainedStage.entry);
          await this.publishHotUpdateFiles(id, release, stage, temp, () => this.writePluginRecord(id, current => ({
            ...current, versions: this.addVersion(current.versions, release),
            staged: { entry, owned: !sameIdentity(prior, entry) ||
              retainedStage?.owned === true && sameIdentity(retainedStage.entry, entry) },
          })));
          return release;
        });
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });
  }

  discardStagedPluginHotUpdate({ pluginId, ...filter }: PluginDiscardRequest) {
    this.requireHotUpdateId(pluginId);
    return this.queue(pluginId).run(() => this.discardHotStage(pluginId, filter));
  }

  private async discardHotStage(id: string, filter: Partial<ReleaseIdentity>) {
    const record = this.installedRecord(id);
    const staged = record?.staged;
    if (!staged || !matchesPartialIdentity(staged.entry, filter)) return false;
    const remove = staged.owned &&
      ![this.installedActive(id), record?.previousHealthy, record?.observing?.previousHealthy]
        .some(row => sameIdentity(row, staged.entry)) && !this.throne.isReleaseInUse(this.directory(id, staged.entry));
    await this.writePluginRecord(id, current => ({
      ...current, staged: undefined, versions: remove ? current.versions.filter(row => !sameIdentity(row, staged.entry)) : current.versions,
    }));
    if (remove) await this.removeReleaseDir(this.directory(id, staged.entry));
    return true;
  }

  commitPluginHotUpdate(params: PluginCommitRequest): Promise<PluginSwitchResult> {
    const id = params.pluginId;
    return this.withSwitchActivity(params, async checkActivity => {
      const record = this.installedRecord(id);
      const entry = record?.staged?.entry;
      const release = record?.versions.find(row => sameIdentity(row, params));
      if (!entry || !release || !sameIdentity(entry, params) || record?.enabled === false) throw stalePlan();
      const current = this.installedActive(id);
      if (current && compareStrictSemver(release.version, current.version) <= 0) throw stalePlan();
      if (record?.observing) return { applied: false, blockedReasons: ["switching"] };
      this.requireRecommendation(entry);
      if (!this.isSelectableRelease(id, release)) throw stalePlan();
      const dir = this.directory(id, release);
      const manifest = await this.installableManifest(dir, id, release);
      const files = manifest.ui && await resolvePluginUiFiles(dir, manifest.ui.entry, release.version, release.sha256).catch(() => undefined);
      const previousHealthy = current && this.throne.getPluginStatus(id)?.state !== "error"
        ? releaseIdentity(current) : record?.previousHealthy;
      try {
        await this.activate(manifest, release, true, {
          replacement: { checkActivity, hotUpdate: true },
          beforeCommit: () => this.requireRecommendation(entry),
          updateRecord: (next, instanceId) => {
            const startedAtMs = Date.now();
            return {
              ...next, staged: undefined, previousHealthy,
              observing: { candidate: releaseIdentity(release), previousHealthy, startedAtMs,
                deadlineMs: startedAtMs + (this.hotUpdateOptions.observationMs ?? 30_000), instanceId: instanceId!,
                mountKey: files ? files.mountKey : undefined },
            };
          },
        });
      } catch (error) {
        const published = this.installedRecord(id)?.observing;
        if (!sameIdentity(published?.candidate, release)) {
          const failedRestore = gatewayRestoreFailure(error);
          const cause = error instanceof AggregateError ? error.errors[0] : error;
          if (isStalePlan(cause)) throw failedRestore ?? stalePlan();
          const reasons = cause instanceof PluginSwitchBlocked ? cause.reasons : checkActivity();
          if (reasons.length) {
            if (error instanceof AggregateError) throw failedRestore ?? error;
            return { applied: false, blockedReasons: reasons };
          }
          await this.writePluginRecord(id, row => this.quarantine(row, release));
          await this.discardHotStage(id, release).catch(error =>
            defaultLogger("installer").warn("Could not discard a quarantined hot update.", { id, error }));
          defaultLogger("installer").warn("Plugin hot-update handshake failed.", { id, version: release.version, error });
          if (failedRestore) throw failedRestore;
          throw failedPrecondition("The candidate failed its startup handshake.", { code: "PLUGIN_HOT_UPDATE_QUARANTINED" });
        }
        defaultLogger("installer").warn("A post-commit plugin handoff failed.", { id, version: release.version, error });
      }
      const observing = this.installedRecord(id)?.observing;
      if (observing) this.watchObservation(id, observing);
      await this.pruneOldVersions(id);
      return { applied: true, blockedReasons: [], version: release.version,
        observingDeadlineMs: observing?.deadlineMs };
    });
  }

  private async findHealthyRollback(id: string, active: InstalledRelease, suggested?: string, allowStaged = false) {
    const record = this.installedRecord(id);
    const lower = (record?.versions ?? []).filter(row => !sameIdentity(row, active) && semver.valid(row.version) &&
      semver.lt(row.version, active.version) && this.isSelectableRelease(id, row)).sort((a, b) =>
        Number(b.version === suggested) - Number(a.version === suggested) ||
        Number(sameIdentity(b, record?.previousHealthy)) - Number(sameIdentity(a, record?.previousHealthy)) ||
        semver.rcompare(a.version, b.version) || Number(b.target === platformTarget) - Number(a.target === platformTarget));
    for (const row of lower) {
      if ((isStageOnly(record, row) && (!allowStaged || row.version !== suggested || !this.isRecommended(record!.staged!.entry))) ||
        record?.dismissedReleases?.some(dismissed => sameIdentity(dismissed, row)) ||
        this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(row) })) continue;
      const dir = this.directory(id, row);
      if (await recordedSignatureStatus(join(dir, releaseMetadata), id, row, this.official) !== "verified") continue;
      const manifest = await this.installableManifest(dir, id, row).catch(() => undefined);
      if (manifest) return { release: row, manifest };
    }
  }

  applyWithdrawnPluginRollback(params: PluginWithdrawnRollbackRequest): Promise<PluginSwitchResult> {
    const id = params.pluginId;
    return this.withSwitchActivity(params, async checkActivity => {
      const active = this.installedActive(id);
      const match = active && this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(active) }, true);
      if (!active || !match || !matchesPartialIdentity(active, params)) return { applied: false, blockedReasons: [] };
      const fallback = await this.findHealthyRollback(id, active, match.rollbackToVersion, true);
      if (!fallback) return { applied: false, blockedReasons: [] };
      try {
        await this.restoreHealthyRelease(id, active, fallback, "withdrawn-rollback", {
          checkActivity,
          beforeCommit: () => {
            const rule = this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(active) }, true);
            if (!rule) throw stalePlan();
            this.requireRollbackTarget(id, fallback.release);
            const record = this.installedRecord(id);
            if (isStageOnly(record, fallback.release) &&
              (fallback.release.version !== rule.rollbackToVersion || !this.isRecommended(record!.staged!.entry))) throw stalePlan();
          },
        });
        return { applied: true, blockedReasons: [], version: fallback.release.version };
      } catch (error) {
        if (error instanceof PluginSwitchBlocked) return { applied: false, blockedReasons: error.reasons };
        throw gatewayRestoreFailure(error) ?? error;
      }
    });
  }

  private quarantine(record: RecordOfPlugin, release: ReleaseIdentity): RecordOfPlugin {
    const identity = releaseIdentity(release);
    const quarantinedReleases = (record.quarantinedReleases ?? []).filter(row => !sameIdentity(row, identity));
    return { ...record, quarantinedReleases: [...quarantinedReleases, identity] };
  }

  private requireRollbackTarget(id: string, release: InstalledRelease) {
    if (this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(release) })) throw stalePlan();
  }

  private rollbackNotice(id: string, active: InstalledRelease, fallback: { release: InstalledRelease; manifest: PluginManifest },
    reason: PluginHotUpdateRollbackReason): PluginHotUpdateRollbackNotice {
    return { id: randomUUID(), pluginId: id, pluginTitle: fallback.manifest.name, failedVersion: active.version,
      rollbackVersion: fallback.release.version, reason, at: new Date().toISOString() };
  }

  private async restoreHealthyRelease(id: string, active: InstalledRelease,
    fallback: { release: InstalledRelease; manifest: PluginManifest }, reason: PluginHotUpdateRollbackReason,
    options: { checkActivity?: () => PluginHotUpdateBlockReason[]; beforeCommit?: () => void } = {}) {
    const notice = this.rollbackNotice(id, active, fallback, reason);
    await this.activate(fallback.manifest, fallback.release, this.installedRecord(id)?.enabled !== false, {
      replacement: { rolledBack: true, checkActivity: options.checkActivity,
        restartPreviousOnFailure: reason === "withdrawn-rollback" },
      beforeCommit: options.beforeCommit,
      updateRecord: record => this.quarantine({ ...record, previousHealthy: undefined, lastRollback: notice }, active),
    });
    this.clearWatchdog(id);
    this.throne.emitEvent(THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT, notice);
    await this.pruneOldVersions(id);
  }

  private async recoverHotUpdateOnLoad(id: string, active: InstalledRelease, record: RecordOfPlugin) {
    const withdrawn = this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(active) }, true);
    const observed = sameIdentity(record.observing?.candidate, active) ? record.observing : undefined;
    const remaining = observed?.cleanShutdownRemainingMs;
    const clean = observed && !observed.failureReason && typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0;
    if (clean && !withdrawn && this.isSelectableRelease(id, active)) {
      const manifest = await this.installableManifest(this.directory(id, active), id, active).catch(() => undefined);
      if (manifest) {
        const now = Date.now();
        await this.writePluginRecord(id, row => ({ ...row, observing: { ...observed, instanceId: undefined,
          startedAtMs: now, deadlineMs: now + remaining, cleanShutdownRemainingMs: undefined } }));
        return { release: active, manifest };
      }
    }
    const fallback = await this.findHealthyRollback(id, active, withdrawn?.rollbackToVersion ?? observed?.previousHealthy?.version);
    if (!fallback) {
      if (observed) await this.writePluginRecord(id, row => this.quarantine({
        ...row, observing: undefined, previousHealthy: undefined, activeVersion: "", activeTarget: "",
      }, active));
      return;
    }
    const reason = withdrawn && (!observed || clean) ? "withdrawn-rollback" : "watchdog-restart-recovery";
    await this.writer.run(() => this.recordRelease(id, fallback.release, true, undefined, next =>
      this.quarantine({ ...next, previousHealthy: undefined, lastRollback: this.rollbackNotice(id, active, fallback, reason) }, active)));
    return fallback;
  }

  reportPluginUiHealth(report: PluginUiHealthReport) {
    const { pluginId: id, mountKey, state, viewId } = report;
    if (!isHotUpdatableOfficialPluginId(id)) return Promise.resolve(false);
    if (!report.healthy || state === "failed") return this.handleWatchdogFailure(id, "watchdog-ui-unhealthy", { mountKey, viewId });
    const reportedAt = Date.now();
    return this.queue(id).run(async () => {
      const watchdog = this.currentWatchdog(id);
      if (this.hotUpdatesClosed || !watchdog || watchdog.observation.failureReason ||
        watchdog.observation.mountKey !== mountKey) return false;
      const deadline = watchdog.observation.deadlineMs;
      const pending = viewId ? watchdog.mountingViews.get(viewId) : undefined;
      if (reportedAt > deadline && (state === "mounting" || pending === undefined)) return false;
      if (state === "mounting" && viewId && pending === undefined) {
        watchdog.mountingViews.set(viewId, reportedAt + (this.hotUpdateOptions.uiMountTimeoutMs ?? 20_000));
        this.scheduleWatchdog(id, watchdog);
      } else if (viewId && pending !== undefined && (state === "loaded" || state === "cancelled")) {
        if (reportedAt > pending) return this.rollbackUnhealthyObservation(id, watchdog.observation, "watchdog-ui-unhealthy");
        watchdog.mountingViews.delete(viewId);
        this.scheduleWatchdog(id, watchdog);
      }
      return true;
    });
  }

  private handleWatchdogFailure(id: string, reason: PluginHotUpdateRollbackReason,
    source: { mountKey: string; viewId?: string } | { instanceId: string }): Promise<boolean> {
    const observedAt = Date.now();
    const currentInstance = "instanceId" in source && this.throne.getPluginInstanceId(id) === source.instanceId;
    const matches = ({ observation, mountingViews }: PluginWatchdog) => {
      if (observation.failureReason) return false;
      if ("mountKey" in source) return observation.mountKey === source.mountKey &&
        (observedAt <= observation.deadlineMs || (source.viewId ? mountingViews.has(source.viewId) : mountingViews.size > 0));
      return (observation.instanceId === undefined ? currentInstance : observation.instanceId === source.instanceId) &&
        (observedAt <= observation.deadlineMs || mountingViews.size > 0);
    };
    const watchdog = this.currentWatchdog(id);
    if (watchdog && matches(watchdog)) watchdog.failurePending = true;
    const replay = this.queue(id).run(async () => {
      const current = this.currentWatchdog(id);
      if (this.hotUpdatesClosed || !current || !matches(current)) return false;
      return this.rollbackUnhealthyObservation(id, current.observation, reason);
    });
    // Runtime events have no awaiting caller. Preserve the observation record if recovery itself fails.
    void replay.catch(error => defaultLogger("installer").error("Could not roll back an unhealthy plugin.", { id, error }));
    return replay;
  }

  private async rollbackUnhealthyObservation(id: string, observed: PluginObservation, reason: PluginHotUpdateRollbackReason) {
    const active = this.installedActive(id);
    if (!active || !sameIdentity(active, observed.candidate)) return false;
    const failed = observed.failureReason ? observed : { ...observed, failureReason: reason };
    if (failed !== observed) await this.writePluginRecord(id, row => this.quarantine({ ...row, observing: failed }, active));
    this.clearWatchdog(id);
    for (;;) {
      const fallback = await this.findHealthyRollback(id, active, observed.previousHealthy?.version);
      if (!fallback) break;
      try {
        await this.restoreHealthyRelease(id, active, fallback, reason, {
          beforeCommit: () => this.requireRollbackTarget(id, fallback.release),
        });
        return true;
      } catch (error) {
        if (isStalePlan(error)) continue;
        if (error instanceof PluginSwitchBlocked) {
          this.watchObservation(id, failed);
          return true;
        }
        await this.disableFailedObservation(id, active,
          error instanceof Error ? error.message : "The previous plugin release could not be restored.");
        throw error;
      }
    }
    await this.disableFailedObservation(id, active, "The plugin failed its startup health check and has no compatible recovery release.");
    return true;
  }

  private async disableFailedObservation(id: string, active: InstalledRelease, message: string) {
    await this.writePluginRecord(id, row => ({
      ...row, observing: undefined, activeVersion: "", activeTarget: "", previousHealthy: undefined,
    }));
    this.loadErrors.set(id, message);
    try { await this.deactivate(id); }
    finally {
      this.throne.emitEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, {
        pluginId: id, version: active.version, failed: true,
      });
    }
  }

  private currentWatchdog(id: string) {
    const watchdog = this.observers.get(id);
    return watchdog?.observation === this.installedRecord(id)?.observing ? watchdog : undefined;
  }

  private clearWatchdog(id: string) {
    clearTimeout(this.observers.get(id)?.timer);
    this.observers.delete(id);
  }

  private watchObservation(id: string, observation: PluginObservation) {
    this.clearWatchdog(id);
    if (this.hotUpdatesClosed) return;
    const watchdog: PluginWatchdog = { observation, mountingViews: new Map() };
    this.observers.set(id, watchdog);
    this.scheduleWatchdog(id, watchdog);
  }

  private scheduleWatchdog(id: string, watchdog: PluginWatchdog) {
    const { observation, mountingViews } = watchdog;
    clearTimeout(watchdog.timer);
    const now = Date.now();
    let due = observation.failureReason ? now + watchdogAdmissionRetryMs
      : mountingViews.size && now >= observation.deadlineMs ? Infinity : observation.deadlineMs;
    for (const deadline of mountingViews.values()) due = Math.min(due, deadline);
    const timer = setTimeout(() => {
      void this.queue(id).run(async () => {
        if (this.hotUpdatesClosed || this.observers.get(id) !== watchdog || watchdog.timer !== timer) return;
        if (this.currentWatchdog(id) !== watchdog) { this.clearWatchdog(id); return; }
        const now = Date.now();
        if (observation.failureReason) {
          await this.rollbackUnhealthyObservation(id, observation, observation.failureReason);
        } else if ([...mountingViews.values()].some(deadline => now >= deadline)) {
          await this.rollbackUnhealthyObservation(id, observation, "watchdog-ui-unhealthy");
        } else if (now >= observation.deadlineMs && !mountingViews.size) {
          await this.writePluginRecord(id, row => ({ ...row, observing: undefined }));
          this.clearWatchdog(id);
          this.throne.emitEvent(THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT,
            { pluginId: id, version: observation.candidate.version });
        } else {
          this.scheduleWatchdog(id, watchdog);
        }
      }).catch(error => defaultLogger("installer").error("Could not finish a plugin observation.", { id, error }));
    }, Math.max(0, due - now)).unref();
    watchdog.timer = timer;
  }

  prepareHotUpdateShutdown() {
    this.hotUpdatesClosed = true;
    const stoppingAt = Date.now();
    const observations = [...this.observers].filter(([id, watchdog]) =>
      this.currentWatchdog(id) === watchdog && this.throne.getPluginStatus(id)?.state !== "error");
    for (const [, watchdog] of this.observers) clearTimeout(watchdog.timer);
    return async (clean: boolean) => {
      this.disposeHotUpdates();
      if (!clean || !observations.length) return;
      await this.writer.run(async () => {
        const next = { ...this.state };
        let changed = false;
        for (const [id, { observation, failurePending }] of observations) {
          const record = this.installedRecord(id);
          if (record?.observing !== observation || observation.failureReason || failurePending) continue;
          next[id] = { ...record, observing: { ...observation,
            cleanShutdownRemainingMs: Math.max(0, observation.deadlineMs - stoppingAt) } };
          changed = true;
        }
        if (changed) await this.writeRegistry(next);
      });
    };
  }

  disposeHotUpdates() {
    this.hotUpdatesClosed = true;
    for (const id of this.observers.keys()) this.clearWatchdog(id);
    for (const off of this.stopWatching) off();
  }

  private async usableMarketRelease(v: InstalledRelease) {
    const id = MARKET_PLUGIN_ID;
    if (!semver.valid(v.version) || !this.isSelectableRelease(id, v)) return false;
    const dir = this.directory(id, v);
    return await recordedSignatureStatus(join(dir, releaseMetadata), id, v, this.official) === "verified"
      && !!await this.installableManifest(dir, id, v).catch(() => undefined);
  }

  private async marketRollback(active: string) {
    const versions = installedVersions(this.installedRecord(MARKET_PLUGIN_ID));
    const older = versions.filter(v => semver.valid(v.version) && semver.lt(v.version, active));
    for (const v of older.sort((a, b) => semver.rcompare(a.version, b.version))) {
      if (await this.usableMarketRelease(v)) return v;
    }
  }

  async installBundled(id: string, allowRecoveryDowngrade = false) {
    const release = (await this.availableBundled()).find(({ signature }) => signature.pluginId === id);
    if (!release) throw notFound("No shipped release of this plugin is waiting to be installed.", { pluginId: id });
    const recovery = id === MARKET_PLUGIN_ID ? (allowRecoveryDowngrade ? "recover-older" : "recover-bundled") : undefined;
    return this.install(release.source, release.signature, false, recovery);
  }
  private matchesTarget(target: string) {
    return target === "any" || target === platformTarget;
  }
  private isSelectableRelease(id: string, release: InstalledRelease) {
    return this.matchesTarget(release.target) &&
      !this.installedRecord(id)?.quarantinedReleases?.some(row => sameIdentity(row, release)) &&
      !this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(release) }, true);
  }
  isOfficial(id: string) {
    return isOfficialPluginId(id);
  }
  async isVerifiedOfficialAdapter(id: string): Promise<boolean> {
    if (!this.isOfficial(id)) return false;
    const record = this.installedRecord(id);
    if (!record || record.enabled === false) return false;
    const active = this.installedActive(id);
    if (!active || !semver.valid(active.version) || !this.matchesTarget(active.target)) return false;
    const manifest = this.throne.getPluginManifest(id), baseDir = this.throne.getPluginBaseDir(id);
    const dir = this.directory(id, active);
    if (manifest?.kind !== "harness-adapter" || manifest.version !== active.version || !baseDir || resolve(baseDir) !== resolve(dir)) return false;
    return await recordedSignatureStatus(join(dir, releaseMetadata), id, active, this.official) === "verified" &&
      this.installedRecord(id) === record && this.throne.getPluginManifest(id) === manifest && this.throne.getPluginBaseDir(id) === baseDir;
  }
  isDisabled(id: string) {
    return this.installedRecord(id)?.enabled === false;
  }
  private publisherKey(id: string) {
    if (this.isOfficial(id)) return this.official;
    return Object.hasOwn(this.trusted, id) ? this.trusted[id] : undefined;
  }
  private installedRecord(id: string) {
    return Object.hasOwn(this.state, id) ? this.state[id] : undefined;
  }
  activeSha256(id: string): string | undefined {
    const record = this.installedRecord(id);
    return record?.versions.find(v => v.version === record.activeVersion && v.target === record.activeTarget)?.sha256;
  }
  private activeVersion(id: string) {
    const version = this.installedRecord(id)?.activeVersion ?? this.throne.getPluginManifest(id)?.version;
    return semver.valid(version) ? version : undefined;
  }
  private activeRelease(id: string): ActivePlugin {
    const version = this.activeVersion(id);
    if (!version) return null;
    const active = this.installedActive(id);
    return active ? releaseIdentity(active) : { version };
  }

  private installedActive(id: string) {
    const record = this.installedRecord(id);
    return record?.versions.find(release => release.version === record.activeVersion && release.target === record.activeTarget);
  }

  async resumeReadyChannel(id: string) {
    if (id !== telegramPluginId) return;
    await this.queue(id).run(() => this.resumeTelegram());
  }

  private async resumeTelegram() {
    const active = this.installedActive(telegramPluginId);
    if (active) await this.telegram?.resume(active, params => this.throne.call(telegramPluginId, "channel.config.save", params));
  }

  private requireActiveRelease(id: string, expected: ActivePlugin) {
    if (!isDeepStrictEqual(this.activeRelease(id), expected))
      throw failedPrecondition("The active plugin release changed. Preview the market package again.", { code: "PREVIEW_CHANGED" });
  }
  async inventory(locale?: string): Promise<PluginInventory> {
    if (!locale?.trim()) {
      const prefs = await readJsonFile<Pick<UiPreferences, "locale">>(join(this.throne.layout.rootDir, "desktop", "ui-preferences.json"))
        .catch(() => undefined);
      locale = typeof prefs?.locale === "string" ? prefs.locale : undefined;
    }
    const ids = new Set(Object.entries(this.state)
      .filter(([, record]) => !record?.staged?.owned || installedVersions(record).length > 0)
      .map(([id]) => id));
    for (const { id } of this.throne.listPlugins()) {
      if (this.throne.getPluginBaseDir(id) !== undefined) ids.add(id);
    }
    const trustedPublishers = Object.keys(this.trusted).sort()
      .map((pluginId) => ({ pluginId, fingerprint: keyFingerprint(this.trusted[pluginId]) }));
    const plugins = await Promise.all([...ids].sort().map(async (id): Promise<PluginInventoryItem> => {
      const record = this.installedRecord(id);
      const installed = record !== undefined;
      let manifest = this.throne.getPluginManifest(id);
      const status = this.throne.getPluginStatus(id);
      const loadError = this.loadErrors.get(id);
      const pem = this.publisherKey(id);
      const versions = installedVersions(record)
        .filter((v) => semver.valid(v?.version) && typeof v.target === "string")
        .sort((a, b) => semver.rcompare(a.version, b.version) || a.target.localeCompare(b.target))
        .map((row) => ({
          ...releaseIdentity(row), ...(row.signerSpkiSha256 && { signerSpkiSha256: row.signerSpkiSha256 }),
          compatible: this.matchesTarget(row.target),
          active: row.version === record?.activeVersion && row.target === record.activeTarget,
        }));
      const active = versions.find((v) => v.active);
      const enabled = record?.enabled !== false;
      if ((!enabled || !manifest) && active && isValidPluginId(id) && this.matchesTarget(active.target))
        manifest = await this.manifest(this.directory(id, active), id, active).catch(() => undefined);
      const registered = this.installedActive(id);
      const disabled = installedCommunity(registered) ? this.revocations.disabled(registered) : undefined;
      const signatureStatus = !installed ? "bundled"
        : active && isValidPluginId(id) && /^[a-z0-9-]+$/.test(active.target)
          ? await recordedSignatureStatus(join(this.directory(id, active), releaseMetadata), id, active,
            installedCommunity(registered) ? registered.community.publisherPem : pem)
          : "invalid";
      const display = this.isOfficial(id) ? bundledPluginDisplay(id, locale) : undefined;
      return {
        id, name: (id.startsWith("hikoo.channel-") ? display?.name : undefined) ?? manifest?.name ?? display?.name ?? id, kind: manifest?.kind,
        description: display?.description ?? manifest?.description,
        capabilities: manifest?.capabilities?.map((capability) => capability.name),
        source: installed ? "installed" : "bundled",
        publisher: this.isOfficial(id) ? "official" : pem ? "trusted" : "untrusted",
        activeVersion: installed ? record?.activeVersion : manifest?.version,
        activeTarget: record?.activeTarget, activeSha256: active?.sha256, signatureStatus,
        enabled, state: disabled ? "disabled-revoked" : !enabled ? "disabled" : loadError !== undefined ? "load-error" : status?.state ?? "registered",
        error: disabled ?? loadError ?? status?.error, versions,
      };
    }));
    const shipped = await this.availableBundled();
    for (const { signature } of shipped) {
      if (signature.pluginId !== MARKET_PLUGIN_ID && !ids.has(signature.pluginId))
        plugins.push(availableBundledPlugin(signature, locale));
    }
    const market = plugins.find(row => row.id === MARKET_PLUGIN_ID);
    const bundle = shipped.find(row => row.signature.pluginId === MARKET_PLUGIN_ID)?.signature;
    const current = market?.activeVersion;
    if (market && current && semver.valid(current) && (market.state === "load-error" || market.state === "error" ||
      market.activeTarget && !this.matchesTarget(market.activeTarget) || bundle && semver.gt(current, bundle.version))) {
      const older = await this.marketRollback(current);
      if (older) market.marketRecovery = { kind: "rollback", version: older.version, target: older.target };
      else if (bundle && this.official && verifySignatureBytes(bundle, this.official))
        market.marketRecovery = { kind: "bundled", version: bundle.version, target: bundle.target };
    }
    return {
      officialKeyConfigured: Boolean(this.official),
      officialKeyTrusted: !this.hotUpdateOptions.ephemeralKey && isOfficialReleaseKey(this.official),
      officialKeyFingerprint: publisherFingerprint(this.official),
      platformTarget, plugins, trustedPublishers,
    };
  }
  async verify(params: PluginVerifyParams): Promise<PluginVerifyResult> {
    const report = await this.verifyRelease(params);
    const signed = report.signature;
    if (!signed) return report;
    if (!communityId(signed.pluginId)) {
      if (!report.ok || report.digestStatus !== "matched") return report;
      await mkdir(this.throne.layout.rootDir, { recursive: true, mode: 0o700 });
      const stage = await mkdtemp(join(this.throne.layout.rootDir, ".market-preview-"));
      try {
        await unpack(params.source.trim(), stage);
        if (!needsCommunitySandbox(await this.installableManifest(stage, signed.pluginId, signed))) return report;
      } catch (error) {
        return { ...report, ok: false, reasons: [...report.reasons, error instanceof Error ? error.message : String(error)] };
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    return { ...report, ok: false, ...requiresMarket, reasons: [...report.reasons, requiresMarket.reason] };
  }

  private async verifyRelease(params: PluginVerifyParams): Promise<PluginVerifyResult> {
    const source = params.source.trim();
    const sourceCheck = await checkReleaseSource(source);
    const signatureCheck = await readReleaseSignature(source, sourceCheck.sourceKind, params);
    const signed = signatureCheck.signature;
    const reasons = sourceCheck.sourceError ? [sourceCheck.sourceError] : [];
    const report: PluginVerifyResult = {
      ...sourceCheck, ...signatureCheck, ok: false, digestStatus: "skipped", reasons,
    };
    if (!signed) {
      reasons.push(signatureCheck.signatureError ?? "Release signature is missing.");
      return report;
    }
    const isOfficial = this.isOfficial(signed.pluginId);
    const pem = this.publisherKey(signed.pluginId);
    const targetCompatible = this.matchesTarget(signed.target);
    const active = this.activeRelease(signed.pluginId);
    const activeVersion = active?.version;
    const order = activeVersion ? semver.compare(signed.version, activeVersion) : undefined;
    const action = order === undefined ? "install"
      : order > 0 ? "upgrade" : order === 0 ? "reinstall" : "downgrade-blocked";
    const trustStatus = isOfficial ? pem ? "official" : "official-key-missing"
      : pem ? "trusted" : "untrusted";
    const signatureValid = Boolean(pem && verifySignatureBytes(signed, pem));
    if (!targetCompatible) reasons.push("Plugin release target is incompatible with " + platformTarget + ".");
    if (action === "downgrade-blocked") reasons.push("Use explicit rollback for older versions.");
    if (!pem) {
      reasons.push(isOfficial ? "The official publisher key is not configured."
        : "No approved publisher key for " + signed.pluginId);
    } else if (!signatureValid) reasons.push("Invalid release signature.");

    report.digestStatus = "unreadable";
    if (report.sourceValid && report.sourceKind === "https") report.digestStatus = "pending-download";
    if (report.sourceValid && report.sourceKind === "local") {
      try {
        report.actualSha256 = await digestArchive(createReadStream(source));
        report.digestStatus = report.actualSha256 === signed.sha256 ? "matched" : "mismatch";
        if (report.digestStatus === "mismatch") reasons.push("Plugin archive digest mismatch.");
      } catch (error) {
        report.digestError = error instanceof Error ? error.message : String(error);
        reasons.push(report.digestError);
      }
    }
    return {
      ...report, isOfficial, targetCompatible, activeVersion, activeTarget: active?.target, activeSha256: active?.sha256, action, trustStatus, signatureValid,
      publisherFingerprint: publisherFingerprint(pem),
      ok: report.sourceValid && targetCompatible && signatureValid && action !== "downgrade-blocked" &&
        (report.digestStatus === "matched" || report.digestStatus === "pending-download"),
    };
  }
  verifyMarket(source: string, signature: ReleaseSignature, type: MarketExecutableType, community: CommunityMaterial):
    ReturnType<PluginInstaller["verifyCommunityMarket"]>;
  verifyMarket(source: string, signature: ReleaseSignature, type: MarketExecutableType, community?: CommunityMaterial): Promise<PluginVerifyResult>;
  async verifyMarket(source: string, signature: ReleaseSignature, type: MarketExecutableType, community?: CommunityMaterial) {
    if (community) return this.verifyCommunityMarket(source, signature, type, community);
    const report = await this.verifyRelease({ source, signature });
    if (report.trustStatus !== "official" || report.digestStatus !== "matched") {
      return { ...report, ok: false, reasons: [...report.reasons, "Market of AI requires a local archive signed by the official host publisher."] };
    }
    if (!report.ok) return report;
    const stage = await mkdtemp(join(this.throne.layout.rootDir, ".market-preview-"));
    try {
      await unpack(source, stage);
      await this.marketManifest(stage, signature, type);
      const recoveryPending = signature.pluginId === telegramPluginId && await this.telegram?.pending(this.installedActive(telegramPluginId));
      return recoveryPending ? { ...report, recoveryPending } : report;
    } catch (error) {
      return { ...report, ok: false, reasons: [...report.reasons, error instanceof Error ? error.message : String(error)] };
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  private async verifyCommunityMarket(source: string, signed: ReleaseSignature, type: MarketExecutableType, material: CommunityMaterial) {
    const release = this.communityRecord(signed, type, material);
    const { revision } = await this.syncCommunityRevocations(material.revocations);
    const report = await this.verifyRelease({ source, signature: signed });
    const pinned = this.publisherKey(signed.pluginId);
    const localPinnedSpkiSha256 = pinned ? communitySpkiSha256(pinned) : null;
    const catalogPublisherSpkiSha256 = release.signerSpkiSha256;
    const localTrustStatus = !localPinnedSpkiSha256 ? "untrusted" as const
      : catalogPublisherSpkiSha256 === localPinnedSpkiSha256 ? "trusted" as const : "key-rotated" as const;
    const isolationSupport = await communitySandboxSupported() ? "enforced" as const : "unsupported" as const;
    const match = this.revocations.match(release);
    const disabled = this.revocations.disabled(release);
    const revocationStatus = disabled ? "critical" as const : match?.severity ?? "clear";
    const adoptable = revocationStatus === "clear" || revocationStatus === "advisory";
    let archiveSignatureValid = verifySignatureBytes(signed, material.publisherPem);
    const reasons: string[] = [];
    if (archiveSignatureValid && report.digestStatus === "matched") {
      const stage = await mkdtemp(join(this.throne.layout.rootDir, ".market-preview-"));
      try { await unpack(source, stage); await this.marketManifest(stage, signed, type); }
      catch (error) { reasons.push(String(error)); archiveSignatureValid = false; }
      finally { await rm(stage, { recursive: true, force: true }); }
    }
    if (!archiveSignatureValid || report.digestStatus !== "matched") reasons.push("The sealed community archive or signature is invalid.");
    if (!report.targetCompatible || report.action === "downgrade-blocked") reasons.push("The local platform or active release requires explicit rollback.");
    if (!adoptable) reasons.push(disabled ?? match?.reason ?? "The community release was revoked.");
    if (material.publisherKeyStatus !== "active") reasons.push("This historical publisher key is unavailable for new installation.");
    if (isolationSupport !== "enforced") reasons.push("The required community isolation policy is unsupported.");
    const verified = reasons.length === 0;
    if (localTrustStatus !== "trusted") reasons.push("Confirm the publisher of this pinned community release.");
    return { ...report, ok: verified && localTrustStatus === "trusted", reasons, archiveSignatureValid, localTrustStatus,
      catalogPublisherSpkiSha256, localPinnedSpkiSha256, isolationSupport, revocationStatus, adoptable,
      revocationReason: disabled ?? match?.reason, fixedVersion: match && "fixed_version" in match ? match.fixed_version : undefined,
      revocationRevision: revision,
      trustIntent: verified && localTrustStatus !== "trusted" };
  }

  async trustCommunityPin(source: string, signed: ReleaseSignature, type: MarketExecutableType, material: CommunityMaterial, expected: {
    expectedPreviousSpkiSha256: string | null; expectedNextSpkiSha256: string; revocationRevision: number;
  }) {
    const report = await this.verifyCommunityMarket(source, signed, type, material);
    if (!report.trustIntent || report.localPinnedSpkiSha256 !== expected.expectedPreviousSpkiSha256 ||
      report.catalogPublisherSpkiSha256 !== expected.expectedNextSpkiSha256 || report.revocationRevision !== expected.revocationRevision) {
      throw conflict("Publisher confirmation changed. Preview the market release again.");
    }
    const release = this.communityRecord(signed, type, material);
    return this.runRelease(signed.pluginId, () => this.writer.run(async () => {
      const pinned = this.publisherKey(signed.pluginId);
      if (this.revocations.revision !== expected.revocationRevision ||
        (pinned ? communitySpkiSha256(pinned) : null) !== expected.expectedPreviousSpkiSha256) {
        throw conflict("Publisher trust or revocation revision changed.");
      }
      const match = this.revocations.match(release);
      if (match?.severity === "critical") throw revoked(match.reason);
      if (match?.severity === "yank") throw forbidden(match.reason, { code: "RELEASE_YANKED" });
      const next = { ...this.trusted, [signed.pluginId]: publicPem(material.publisherPem) };
      await writeJsonAtomic(this.publishers, next);
      this.trusted = next;
      return true;
    }));
  }
  async trust(id: string, key: string) {
    if (!isValidPluginId(id) || this.isOfficial(id))
      throw forbidden("Official publisher trust is embedded in the application.");
    if (communityId(id)) throw forbidden("Confirm this community publisher from its locked Marketplace release.");
    const pem = publicPem(key);
    return this.writer.run(async () => {
      if (Object.hasOwn(this.trusted, id) && this.trusted[id] !== pem)
        throw conflict("Publisher key is already pinned.");
      const next = { ...this.trusted, [id]: pem };
      await writeJsonAtomic(this.publishers, next);
      this.trusted = next;
      return true;
    });
  }
  async trustFile(id: string, publicKeyPath: string) {
    return this.trust(id, await readSmallLocalFile(publicKeyPath, 16 * 1024, "Public key file"));
  }
  async untrust(id: string): Promise<boolean> {
    if (!isValidPluginId(id)) throw invalidArgument("Invalid plugin ID.");
    if (this.isOfficial(id)) throw forbidden("Official publisher trust is embedded in the application.");
    return this.runRelease(id, async () => {
      const removed = await this.writer.run(async () => {
        if (!Object.hasOwn(this.trusted, id)) return false;
        const next = { ...this.trusted };
        delete next[id];
        await writeJsonAtomic(this.publishers, next);
        this.trusted = next;
        return true;
      });
      if (removed && communityId(id)) {
        this.onDeactivate?.(id);
        await this.throne.disableCommunityReleases(id, new Set(this.installedRecord(id)?.versions.map(row => this.directory(id, row))));
      }
      return removed;
    });
  }

  async uninstallCommunity(id: string) {
    if (!isValidPluginId(id) || !communityId(id)) throw invalidArgument("Expected a community plugin ID.");
    return this.runRelease(id, async () => {
      const record = this.installedRecord(id);
      if (!record) return false;
      await this.writer.run(async () => {
        const next = { ...this.state };
        delete next[id];
        await writeJsonAtomic(this.registry, next);
        this.state = next;
      });
      this.onDeactivate?.(id);
      await this.throne.disableCommunityReleases(id, new Set(record.versions.map(row => this.directory(id, row))));
      await rm(join(this.throne.layout.pluginsDir, id), { recursive: true, force: true });
      this.loadErrors.delete(id);
      return true;
    });
  }
  private async manifest(dir: string, id: string, release: InstalledRelease) {
    const m = validatePluginManifest(await readJsonFile(join(dir, "plugin.json")));
    if (
      m.id !== id ||
      m.version !== release.version ||
      (m.platforms &&
        !m.platforms.includes("any") &&
        !m.platforms.includes(platformTarget))
    )
      throw invalidArgument("Manifest and release target disagree.");
    if (m.entry?.command || (m.kind !== "ui" && !m.entry?.module))
      throw invalidArgument("Only JavaScript plugin modules are supported.");
    if (m.entry?.module) {
      const f = await realpath(resolve(dir, m.entry.module));
      if (!isPathWithin(await realpath(dir), f) || !/\.m?js$/i.test(f) || !(await lstat(f)).isFile())
        throw invalidArgument("Invalid JavaScript module entry.");
      await access(f, constants.R_OK);
    }
    return m;
  }
  // A missing page prevents installing or reusing a release, but its backend can still load.
  private async installableManifest(dir: string, id: string, release: InstalledRelease) {
    const m = await this.manifest(dir, id, release);
    if (m.ui) {
      const page = await realpath(resolve(dir, m.ui.entry));
      if (!isPathWithin(await realpath(dir), page) || !(await lstat(page)).isFile())
        throw invalidArgument("Invalid plugin UI entry.");
      await access(page, constants.R_OK);
    }
    return m;
  }
  private async marketManifest(dir: string, signed: ReleaseSignature, type: MarketExecutableType) {
    const m = await this.installableManifest(dir, signed.pluginId, signed);
    const [kind, capability] = type === "channel"
      ? ["capability", CHANNEL_PROVIDER_CAPABILITY] : ["harness-adapter", HARNESS_ADAPTER_CAPABILITY];
    if (m.kind !== kind || !m.capabilities?.some(c => c.name === capability))
      throw invalidArgument("The native plugin kind or capability disagrees with the market package.");
    if (communityId(m.id) && (m.ui || m.capabilities?.length !== 1 || m.capabilities[0]?.version !== 1)) {
      throw invalidArgument("Community executable manifests may declare only the approved native capability.");
    }
    if (await readJsonFile(join(dir, releaseMetadata))) throw invalidArgument("Reserved release metadata.");
    return m;
  }
  async install(source: string, signature: ReleaseSignature, allowAdapter = false,
    bundledOrMarket?: boolean | "recover-bundled" | "recover-older" | MarketInstallPolicy) {
    const recoverBundled = bundledOrMarket === "recover-bundled" || bundledOrMarket === "recover-older";
    const bundled = bundledOrMarket === true || recoverBundled;
    const market = typeof bundledOrMarket === "object" ? bundledOrMarket : undefined;
    const signed = parseReleaseSignature(signature);
    if (!signed || !this.matchesTarget(signed.target))
      throw invalidArgument("Invalid release statement or incompatible target.");
    const { pluginId: id, version, target, sha256 } = signed;
    if (market && !this.isOfficial(id) && !market.community || communityId(id) && !market?.community) {
      throw forbidden(requiresMarket.reason, { requiresMarket: true });
    }
    if (market?.community) await this.syncCommunityRevocations(market.community.revocations);
    return this.runRelease(id, async () => {
      const pem = this.publisherKey(id);
      if (!pem) throw forbidden("No approved publisher key for " + id, { code: "PLUGIN_PUBLISHER_UNTRUSTED", pluginId: id });
      if (!verifySignatureBytes(signed, pem)) throw forbidden("Invalid release signature.", { code: "PLUGIN_SIGNATURE_INVALID" });
      const community = market?.community && this.communityRecord(signed, market.type, market.community);
      if (community) {
        if (communitySpkiSha256(pem) !== community.signerSpkiSha256) throw forbidden("The publisher trust must match the pinned release.");
        await this.requireRunnableCommunity(community, true);
        if (market?.community?.publisherKeyStatus !== "active") throw forbidden("This historical publisher key is unavailable for new installation.",
          { code: "PUBLISHER_KEY_INACTIVE" });
      }
      if (market) {
        this.requireActiveRelease(id, market.expectedActive);
        if (market.type === "harness_adapter" && !allowAdapter) throw forbidden("Approve the Harness adapter in the Marketplace preview.");
      }
      const prev = this.installedRecord(id);
      const activeVersion = this.activeVersion(id);
      const active = this.installedActive(id);
      const prior = Array.isArray(prev?.versions)
        ? prev.versions.find((r) => r.version === version && r.target === target)
        : undefined;
      let refreshBundledOfficial = recoverBundled && !!prior && prev?.activeVersion === version && prev.activeTarget === target;
      let reserveBundled = false;
      if (isHotUpdatableOfficialPluginId(id)) {
        if (prev?.quarantinedReleases?.some(row => sameIdentity(row, signed))) {
          if (bundled && !recoverBundled) return;
          throw failedPrecondition("This plugin archive has been quarantined.", { code: "PLUGIN_HOT_UPDATE_QUARANTINED" });
        }
        if (this.hotUpdates.withdrawal(signed)) {
          if (bundled && !recoverBundled) return;
          throw stalePlan();
        }
      }
      if (bundled && !recoverBundled) {
        const dismissed = prev?.dismissedReleases;
        if (dismissed?.some(row => isDeepStrictEqual(row, releaseIdentity(signed)))) return;
        if (activeVersion && semver.gt(activeVersion, version)) {
          if (!active || !hotUpdateChannelForVersion(active.version) ||
              (await readJsonFile<string[]>(this.dismissedFile, [])).includes(id) ||
              await this.findHealthyRollback(id, active)) return;
          reserveBundled = true;
        } else if (activeVersion && semver.eq(activeVersion, version)) {
          if (!this.isOfficial(id) || !prior || prev?.activeVersion !== version || prev.activeTarget !== target) return;
          if ((await readJsonFile<string[]>(this.dismissedFile, [])).includes(id)) return;
          const metadata = join(this.directory(id, prior), releaseMetadata);
          if (await recordedSignatureStatus(metadata, id, prior, pem) === "verified") return;
          refreshBundledOfficial = true;
        } else {
          if ((await readJsonFile<string[]>(this.dismissedFile, [])).includes(id)) return;
          // A fixed archive for a previously declined version may replace its retained copy.
          refreshBundledOfficial = this.isOfficial(id) && !!prior &&
            !!dismissed?.some(row => isDeepStrictEqual(row, releaseIdentity(prior)));
        }
      }
      const downgrade = activeVersion && semver.lt(version, activeVersion);
      if (downgrade && !reserveBundled) {
        if (id !== MARKET_PLUGIN_ID || bundledOrMarket !== "recover-older" || await this.marketRollback(activeVersion))
          throw failedPrecondition("Use explicit rollback for older versions.", { code: "PLUGIN_DOWNGRADE_BLOCKED" });
        refreshBundledOfficial = true;
      }
      if (prior && prior.sha256 !== sha256 && !refreshBundledOfficial)
        throw conflict("Different archive already registered for this version and target.");
      await mkdir(this.throne.layout.pluginsDir, { recursive: true, mode: 0o700 });
      const temp = await mkdtemp(join(this.throne.layout.pluginsDir, ".stage-"));
      let preserveBackup = false;
      try {
        const input = isAbsolute(source) ? createReadStream(source) : await fetchHttpsArchive(source, this.downloadProxy);
        const archive = join(temp, "archive");
        const digest = await digestArchive(input, createWriteStream(archive, { flags: "wx", mode: 0o600 }));
        if (digest !== sha256) throw forbidden("Plugin archive digest mismatch.", { code: "PLUGIN_DIGEST_MISMATCH" });
        const release: InstalledRelease = community ?? { version, target, sha256 };
        const dest = this.directory(id, release);
        const enabled = recoverBundled || prev?.enabled !== false;
        if (refreshBundledOfficial && !recoverBundled && prior?.sha256 === sha256) {
          const existingManifest = await this.installableManifest(dest, id, release).catch(() => undefined);
          if (existingManifest) {
            await writeJsonAtomic(join(dest, releaseMetadata), signed);
            this.loadErrors.delete(id);
            if (enabled && !this.throne.getPluginManifest(id))
              this.throne.registerManifest(existingManifest, dest, undefined, uiArchiveIdentity(id, prior));
            return release;
          }
        }
        const same = !refreshBundledOfficial && prior && prev?.activeVersion === version && prev.activeTarget === target;
        let repair = false;
        if (same) {
          const manifest = await this.installableManifest(dest, id, release).catch(() => undefined);
          if (manifest && !market && needsCommunitySandbox(manifest))
            throw forbidden(requiresMarket.reason, { requiresMarket: true });
          const status = this.throne.getPluginStatus(id);
          repair = !manifest || this.loadErrors.has(id) || enabled && (status?.version !== version ||
            status.state === "error" || this.throne.getPluginBaseDir(id) !== resolve(dest));
        }
        if (same && !repair) {
          if (!bundled) await this.writer.run(async () => {
            if (prev.dismissedReleases?.some(row => semver.lte(row.version, version))) {
              await this.recordRelease(id, prior, enabled, "explicit");
            }
            await this.markDismissed(id, false);
          });
          if (id === telegramPluginId) await this.resumeTelegram();
          await this.pruneOldVersions(id);
          return release;
        }
        const stage = join(temp, "contents");
        await mkdir(stage, { mode: 0o700 });
        await unpack(archive, stage);
        const m = market ? await this.marketManifest(stage, signed, market.type) : await this.installableManifest(stage, id, release);
        if (needsCommunitySandbox(m) && !community) throw forbidden(requiresMarket.reason, { requiresMarket: true });
        if (!market && await readJsonFile(join(stage, releaseMetadata)))
          throw invalidArgument("Reserved release metadata.");
        await writeJsonAtomic(join(stage, releaseMetadata), { ...signed,
          ...(community ? { signerSpkiSha256: community.signerSpkiSha256 } : {}) });
        await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
        if (reserveBundled) {
          await this.publishHotUpdateFiles(id, release, stage, temp, async () => {
            await this.writePluginRecord(id, record => ({
              ...record, versions: this.addVersion(record.versions, release), previousHealthy: releaseIdentity(release),
              staged: record.staged && sameIdentity(record.staged.entry, release)
                ? { ...record.staged, owned: false } : record.staged,
            }));
          });
          return;
        }
        const previous = downgrade ? this.installedActive(id) : undefined;
        const options: ActivationOptions = {
          bundled: bundled && !recoverBundled, runtimeTarget: community?.community.release.target_id ?? market?.runtimeTarget,
          selection: previous ? releaseIdentity(previous)
            : !bundled || recoverBundled ? "explicit" : undefined,
        };
        if (!refreshBundledOfficial && !repair) {
          const existing = await readJsonFile<ReleaseSignature>(join(dest, releaseMetadata));
          if (existing && (existing.sha256 !== sha256 || existing.signature !== signed.signature))
            throw conflict("Immutable plugin directory exists.");
          // A rollback can leave the damaged release on disk with matching metadata.
          if (existing || prior) repair = !existing || !await this.installableManifest(dest, id, release).catch(() => undefined);
          else await publishDirectory(stage, dest);
        }
        if (refreshBundledOfficial || repair) {
          await this.replaceRelease(m, release, stage, dest, join(temp, "backup"), enabled,
            () => { preserveBackup = true; }, options);
          if (options.bundled) return release;
        } else {
          await this.activate(m, release, enabled, options);
        }
        await this.pruneOldVersions(id);
        if (!bundled) await this.writer.run(() => this.markDismissed(id, false));
        return release;
      } finally {
        if (!preserveBackup) await rm(temp, { recursive: true, force: true });
      }
    });
  }
  private async replaceRelease(
    m: PluginManifest, release: InstalledRelease, stage: string, dest: string, backup: string,
    enabled: boolean, preserveBackup: () => void, options: ActivationOptions,
  ) {
    const id = m.id;
    const resolvedDest = resolve(dest);
    const prevManifest = this.throne.getPluginManifest(id);
    const prevBaseDir = this.throne.getPluginBaseDir(id);
    const wasRunning = this.throne.getPluginStatus(id)?.state === "running";
    let stoppedForReplace = false;
    let backedUp = false;
    let published = false;
    let registryCommitted = false;
    try {
      if (this.throne.isReleaseInUse(resolvedDest) && prevBaseDir !== resolvedDest)
        throw failedPrecondition("The bundled plugin directory is still in use.");
      // Even an idle registration must be detached before a caller can start it during the switch.
      if (prevBaseDir === resolvedDest) {
        stoppedForReplace = true;
        await this.throne.unregister(id, 2_500);
        if (this.throne.isReleaseInUse(resolvedDest))
          throw failedPrecondition("The bundled plugin directory is still in use.");
      }
      const existing = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing) {
        await publishDirectory(dest, backup);
        backedUp = true;
      }
      await publishDirectory(stage, dest);
      published = true;
      await this.activate(m, release, enabled, {
        ...options, onCommitted: () => { registryCommitted = true; },
      });
    } catch (error) {
      if (!registryCommitted) {
        try {
          if (published) await this.removeReleaseDir(dest);
          if (backedUp) {
            await publishDirectory(backup, dest);
            backedUp = false;
          }
          if (stoppedForReplace && prevManifest && !this.throne.getPluginManifest(id)) {
            const active = this.installedActive(id);
            this.throne.registerManifest(prevManifest, resolvedDest, installedCommunity(active) ? this.communityRuntime(active) : undefined,
              uiArchiveIdentity(id, active));
            if (wasRunning) await this.throne.start(id).catch(() => undefined);
          }
        } catch (rollbackError) {
          if (backedUp) preserveBackup();
          defaultLogger("installer").error("Could not restore bundled plugin release.", {
            id, backup: backedUp ? backup : undefined, error: rollbackError,
          });
        }
      }
      throw error;
    }
  }
  private removeReleaseDir(dir: string) {
    return rm(dir, { recursive: true, force: true });
  }

  private async pruneOldVersions(id: string) {
    const record = this.installedRecord(id);
    if (!record || record.versions.length <= 1) return;
    const active = record.versions.find(row => row.version === record.activeVersion && row.target === record.activeTarget);
    if (!active) return;
    const candidates = installedVersions(record)
      .filter(row => row.target === active.target && row.version !== active.version && semver.valid(row.version) &&
        this.isSelectableRelease(id, row))
      .sort((a, b) => semver.rcompare(a.version, b.version));
    const rollback = candidates.find(row => semver.lt(row.version, active.version)) ?? candidates[0];
    // Consecutive RCs can both be withdrawn. Keep one stable release behind them.
    const stable = isHotUpdatableOfficialPluginId(id) && semver.prerelease(active.version)
      ? installedVersions(record).filter(row => semver.valid(row.version) && !semver.prerelease(row.version) &&
        semver.lt(row.version, active.version) && this.isSelectableRelease(id, row) &&
        !record.dismissedReleases?.some(item => sameIdentity(item, row)) &&
        !this.hotUpdates.withdrawal({ pluginId: id, ...releaseIdentity(row) }))
        .sort((a, b) => semver.rcompare(a.version, b.version))[0]
      : undefined;
    const pluginsDir = this.throne.layout.pluginsDir;
    const pluginDir = join(pluginsDir, id);
    const realPluginsDir = await realpath(pluginsDir).catch(() => null);
    if (!realPluginsDir) return;
    const removed = new Set<InstalledRelease>();
    for (const row of record.versions) {
      if ([active, rollback, stable, record.previousHealthy, record.observing?.previousHealthy, record.staged?.entry]
        .some(keep => sameIdentity(keep, row))) continue;
      if (!semver.valid(row.version) || !/^[a-z0-9-]+$/.test(row.target)) continue;
      const directory = this.directory(id, row);
      if (!isPathWithin(pluginDir, directory)) continue;
      const parent = dirname(directory);
      try {
        const realParent = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        // A version directory redirected by a symlink can point at another release.
        if (realParent && realParent !== join(realPluginsDir, id, row.version)) continue;
        if (this.throne.isReleaseInUse(directory)) continue;
        await this.removeReleaseDir(directory);
        removed.add(row);
        if (realParent) await rmdir(parent).catch(() => {});
      } catch (error) {
        if (!["ENOENT", "EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? ""))
          defaultLogger("installer").warn("Could not prune plugin release.", { id, version: row.version, target: row.target, error });
      }
    }
    if (removed.size) {
      try {
        await this.writer.run(async () => {
          const current = this.installedRecord(id);
          if (current) await this.writeRegistry({ ...this.state, [id]: { ...current, versions: current.versions.filter(row => !removed.has(row)) } });
        });
      } catch (error) {
        defaultLogger("installer").warn("Could not write pruned plugin releases to the registry.", { id, error });
      }
    }
  }

  private async writeRegistry(next: Record<string, RecordOfPlugin>) {
    await writeJsonAtomic(this.registry, next);
    this.state = next;
  }
  private writePluginRecord(id: string, update: (record: RecordOfPlugin) => RecordOfPlugin) {
    return this.writer.run(async () => {
      const current = this.installedRecord(id) ?? { activeVersion: "", activeTarget: "", versions: [] };
      await this.writeRegistry({ ...this.state, [id]: update(current) });
    });
  }
  private addVersion(versions: InstalledRelease[], release: InstalledRelease) {
    if (versions.some(row => sameSlot(row, release)))
      return versions.map(row => sameSlot(row, release) ? release : row);
    return [...versions, release];
  }
  private async recordRelease(id: string, v: InstalledRelease, enabled: boolean, selection?: ReleaseSelection,
    updateRecord?: (record: RecordOfPlugin) => RecordOfPlugin) {
    const record = this.installedRecord(id);
    const versions = record?.versions ?? [];
    let dismissedReleases = record?.dismissedReleases ?? [];
    if (selection === "explicit") {
      dismissedReleases = dismissedReleases.filter(row => semver.gt(row.version, v.version));
    } else if (selection) {
      dismissedReleases = dismissedReleases.filter(row => !isDeepStrictEqual(row, selection));
      dismissedReleases.push(selection);
      dismissedReleases = dismissedReleases.filter(row => semver.gt(row.version, v.version) ||
        (semver.eq(row.version, v.version) && row.sha256 !== v.sha256));
    }
    const next: RecordOfPlugin = {
      ...record,
      activeVersion: v.version, activeTarget: v.target, enabled,
      dismissedReleases: dismissedReleases.length ? dismissedReleases : undefined,
      versions: this.addVersion(versions, v),
      observing: undefined,
      staged: record?.staged && !sameSlot(record.staged.entry, v) ? record.staged : undefined,
    };
    await this.writeRegistry({ ...this.state, [id]: updateRecord?.(next) ?? next });
    this.loadErrors.delete(id);
  }
  private async activate(
    m: PluginManifest, v: InstalledRelease, enabled = true,
    { bundled, runtimeTarget, onCommitted, selection, beforeCommit, updateRecord, replacement }: ActivationOptions = {},
  ) {
    const publish = (instanceId?: string) => {
      const record = () => this.writer.run(async () => {
        if (beforeCommit && this.hotUpdatesClosed) throw new PluginSwitchBlocked(["switching"]);
        beforeCommit?.();
        const reasons = replacement?.checkActivity?.();
        if (reasons?.length) throw new PluginSwitchBlocked(reasons);
        await this.recordRelease(m.id, v, enabled, selection, next => updateRecord?.(next, instanceId) ?? next);
        onCommitted?.();
      });
      return beforeCommit ? this.hotUpdates.withCurrent(record) : record();
    };
    if (bundled || !enabled) {
      await publish();
      if (enabled) {
        await this.throne.unregister(m.id);
        this.throne.registerManifest(m, this.directory(m.id, v), installedCommunity(v) ? this.communityRuntime(v) : undefined,
          uiArchiveIdentity(m.id, v));
      }
    } else {
      const telegram = m.id === telegramPluginId ? this.telegram : undefined;
      if (telegram) {
        await telegram.checkTarget(v);
        await this.resumeTelegram();
      }
      await this.throne.replace(
        m,
        this.directory(m.id, v),
        async (instance, instanceId) => {
          const activate = await this.prepare?.(m, instance, runtimeTarget);
          await publish(instanceId);
          return activate;
        },
        telegram?.handoff(v),
        installedCommunity(v) ? this.communityRuntime(v) : undefined,
        { ...replacement, releaseSha256: uiArchiveIdentity(m.id, v) },
      );
    }
  }
  async rollback(id: string, version: string, target: string, expectedActive?: InstalledRelease,
    activity: PluginSwitchRequest = { pluginId: id, uiIdle: true }) {
    if (!isValidPluginId(id)) throw invalidArgument("Invalid plugin ID.");
    return this.runRelease(id, async () => {
      if (expectedActive && !isDeepStrictEqual(this.activeRelease(id), expectedActive)) return null;
      const v = installedVersions(this.installedRecord(id)).find(r => r.version === version && r.target === target);
      if (!v) throw notFound("Release was never installed.");
      if (!this.isSelectableRelease(id, v)) throw failedPrecondition("The selected plugin release is unavailable on this desktop.");
      if (id === MARKET_PLUGIN_ID && !await this.usableMarketRelease(v))
        throw failedPrecondition("The selected Market release is unavailable or unverified.");
      if (communityId(id)) {
        if (!installedCommunity(v)) throw forbidden("Historical release is missing its approved community origin.");
        await this.requireRunnableCommunity(v);
      }
      const previous = this.installedActive(id);
      if (!previous || !isDeepStrictEqual(releaseIdentity(previous), releaseIdentity(v))) {
        try {
          await this.activate(await this.manifest(this.directory(id, v), id, v), v, this.state[id].enabled !== false, {
            runtimeTarget: v.community?.release.target_id, selection: previous && releaseIdentity(previous),
            // An expected release identifies compensation for a failed market install.
            replacement: expectedActive ? undefined : { checkActivity: this.activity(activity), rolledBack: true },
          });
        } catch (error) {
          if (error instanceof PluginSwitchBlocked) throw busy(error.message, { blockedReasons: error.reasons });
          throw error;
        }
      } else if (id === telegramPluginId) await this.resumeTelegram();
      return v;
    });
  }
  private mutableRecord(id: string): RecordOfPlugin {
    if (!isValidPluginId(id)) throw invalidArgument("Invalid plugin ID.");
    if (id === "vortex.core" || id === "vortex.chase") throw forbidden("The built-in runtime cannot be changed.");
    const record = this.installedRecord(id);
    if (!record) throw notFound("Plugin is not installed.");
    return record;
  }
  private async deactivate(id: string) {
    const stopping = this.throne.unregister(id, 2_500);
    this.onDeactivate?.(id);
    await stopping;
  }
  async setEnabled(id: string, enabled: boolean) {
    if (id === MARKET_PLUGIN_ID && !enabled) throw marketCenterProtected();
    return this.queue(id).run(async () => {
      const record = this.mutableRecord(id);
      if (enabled === (record.enabled !== false)) return { id, enabled };
      if (enabled) {
        const active = installedVersions(record).find(v => v.version === record.activeVersion && v.target === record.activeTarget);
        if (!active || !semver.valid(active.version) || !this.isSelectableRelease(id, active))
          throw failedPrecondition("Invalid active plugin record.");
        await this.activate(await this.manifest(this.directory(id, active), id, active), active);
      } else {
        await this.writer.run(() => this.writeRegistry({ ...this.state, [id]: { ...record, enabled } }));
        await this.deactivate(id);
        this.loadErrors.delete(id);
      }
      return { id, enabled };
    });
  }
  async uninstall(id: string) {
    if (id === MARKET_PLUGIN_ID) throw marketCenterProtected();
    if (communityId(id)) {
      if (!await this.uninstallCommunity(id)) throw notFound("Plugin is not installed.", { pluginId: id });
      return { id, removed: true };
    }
    return this.queue(id).run(async () => {
      this.mutableRecord(id);
      await this.writer.run(async () => {
        await this.markDismissed(id, true);
        const next = { ...this.state };
        delete next[id];
        await this.writeRegistry(next);
      });
      await this.deactivate(id);
      await rm(join(this.throne.layout.pluginsDir, id), { recursive: true, force: true });
      this.loadErrors.delete(id);
      return { id, removed: true };
    });
  }

  async uninstallNew(id: string, expected: InstalledRelease) {
    if (!isValidPluginId(id)) throw invalidArgument("Invalid plugin ID.");
    return this.runRelease(id, () => this.writer.run(async () => {
      if (!isDeepStrictEqual(this.activeRelease(id), expected)) return false;
      if (this.installedRecord(id)?.versions.length !== 1) throw failedPrecondition("This plugin is not a first install.");
      const active = this.installedActive(id);
      const manifest = this.throne.getPluginManifest(id);
      await this.throne.unregister(id);
      const next = { ...this.state };
      delete next[id];
      try {
        await writeJsonAtomic(this.registry, next);
      } catch (error) {
        if (manifest) {
          this.throne.registerManifest(manifest, this.directory(id, expected), installedCommunity(active) ? this.communityRuntime(active) : undefined,
            uiArchiveIdentity(id, active));
          await this.throne.start(id);
        }
        throw error;
      }
      this.state = next;
      this.onDeactivate?.(id);
      return true;
    }));
  }
}
