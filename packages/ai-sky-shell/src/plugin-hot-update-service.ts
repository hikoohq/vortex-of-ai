import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT, THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT,
  canonicalHotUpdateJson, compareStrictSemver, forbidden, invalidArgument,
  isVortexError, matchesOfficialPluginWithdrawal, releaseStatement, unavailable, validateOfficialPluginHotUpdateManifest,
  type NetworkEgressEndpoint, type OfficialPluginHotUpdateEntry, type OfficialPluginHotUpdateManifest,
  type OfficialPluginWithdrawnEntry, type PluginHotUpdateBlockReason, type PluginHotUpdateChannel,
  type PluginHotUpdateItemStatus, type PluginHotUpdateRollbackNotice, type PluginHotUpdateState,
} from "@hikoo-core/ai-law-contracts";
import { egressRequestOptions, openProxyConnection, systemProxyFor } from "@hikoo-core/ai-tide-core/net";
import { KeyedSerialQueue, SerialQueue, verifyEd25519Statement, verifyHotUpdateManifest } from "@hikoo-core/ai-tide-core";
import { DEFAULT_PLATFORM_ORIGIN, type PluginHotUpdateDaemonState, type ReleaseIdentity,
  type ThroneClient } from "@hikoo-core/ai-throne-runtime";
import type { UpdatePollerClock, UpdatePowerMonitorLike } from "./update-poller.js";

export const PLUGIN_HOT_UPDATE_POLL_INTERVAL_MS = 20 * 60_000;
const maxManifestBytes = 1024 * 1024;
const maxArchiveBytes = 256 * 1024 * 1024;
const revalidateTimeoutMs = 3_000;
const localAdmissionRetryMs = 1_000;

type HotUpdateThrone = Pick<ThroneClient,
  "syncPluginHotUpdateManifest" | "stagePluginHotUpdate" | "discardStagedPluginHotUpdate" |
  "checkPluginSwitchAdmission" | "updatePluginHotUpdateUiActivity" | "commitPluginHotUpdate" |
  "applyWithdrawnPluginRollback" | "getPluginHotUpdateDaemonState">;

export interface PluginHotUpdateServiceOptions {
  throne: HotUpdateThrone;
  updatesBlocked: boolean;
  origin?: string;
  channel?: PluginHotUpdateChannel;
  allowLoopbackHttp?: boolean;
  releasePublicKeyPem?: string;
  downloadsDir: string;
  egressEndpoint?: () => Promise<NetworkEgressEndpoint | undefined>;
  checkShellUiIdle: (pluginId: string) => { idle: boolean; reasons: PluginHotUpdateBlockReason[] };
  onChange?: (state: PluginHotUpdateState) => void;
  revalidateTimeoutMs?: number;
}

type Snapshot = { url: string; etag?: string; manifest: OfficialPluginHotUpdateManifest };
type Rollback = { active: ReleaseIdentity; rule: OfficialPluginWithdrawnEntry };
type Plan = {
  key: string;
  entry?: OfficialPluginHotUpdateEntry;
  rollback?: Rollback;
  controller: AbortController;
  status: PluginHotUpdateItemStatus;
  staged?: boolean;
  wasBlocked?: boolean;
};
type PendingSwitch = { plan: Plan; observation?: "cleared" | "failed" };
type InstalledPlugin = PluginHotUpdateDaemonState["plugins"][number];
type PlanRequest = Omit<Plan, "controller" | "wasBlocked">;

const identity = ({ version, target, sha256 }: ReleaseIdentity) => ({ version, target, sha256 });
const sameIdentity = (a?: ReleaseIdentity, b?: ReleaseIdentity) =>
  !!a && !!b && a.version === b.version && a.target === b.target && a.sha256 === b.sha256;
const pluginError = (error: unknown, fallback: string) => isVortexError(error) && error.details?.code || fallback;
const compareEntries = (a: OfficialPluginHotUpdateEntry, b: OfficialPluginHotUpdateEntry) =>
  compareStrictSemver(b.version, a.version) || Number(a.target === "any") - Number(b.target === "any");
const withinDeadline = (limit: number | undefined, maximum: number) =>
  limit && Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.min(limit, maximum)) : maximum;
const locallyBlocked = ({ status }: Plan) => (status.phase === "ready" || status.phase === "queued-apply") &&
  !!status.blockedReasons?.length &&
  status.blockedReasons.every(reason => reason === "in-flight-rpc" || reason === "gateway-busy");

function releaseUrl(raw: string, allowLoopbackHttp: boolean) {
  const url = new URL(raw);
  if (url.username || url.password || url.hash ||
    (url.protocol !== "https:" && !(allowLoopbackHttp && url.protocol === "http:" && url.hostname === "127.0.0.1")))
    throw invalidArgument("Invalid official plugin update URL.");
  return url;
}

async function abortable<T>(signal: AbortSignal, work: Promise<T>) {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function readManifest(response: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxManifestBytes) throw unavailable("The official plugin update manifest is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export class PluginHotUpdateService {
  readonly updatesBlocked: boolean;
  private readonly origin: string;
  private readonly throne: HotUpdateThrone;
  private readonly lifetime = new AbortController();
  private channelLifetime = new AbortController();
  private readonly accepted = new Map<PluginHotUpdateChannel, Snapshot>();
  private readonly snapshots = new SerialQueue();
  private readonly artifacts = new KeyedSerialQueue();
  private readonly plans = new Map<string, Plan>();
  private readonly observing = new Map<string, PluginHotUpdateItemStatus>();
  private readonly dismissed = new Set<string>();
  private rollbacks: PluginHotUpdateRollbackNotice[] = [];
  private channel: PluginHotUpdateChannel;
  private checkedAt?: string;
  private errorCode?: string;
  private lastApplied?: PluginHotUpdateState["lastApplied"];
  private revision = 0;
  private checking?: { channel: PluginHotUpdateChannel; task: Promise<PluginHotUpdateState> };
  private checks = 0;
  private applying?: Promise<void>;
  private applyAgain = false;
  private pendingSwitch?: PendingSwitch;
  private localAdmissionRetry?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: PluginHotUpdateServiceOptions) {
    this.updatesBlocked = options.updatesBlocked;
    this.origin = releaseUrl(options.origin ?? DEFAULT_PLATFORM_ORIGIN, options.allowLoopbackHttp === true).origin;
    this.channel = options.channel ?? "stable";
    this.throne = options.throne;
  }

  getState(): PluginHotUpdateState {
    const items = [...this.plans.values()].map(plan => plan.status);
    items.push(...[...this.observing].filter(([id]) => !this.plans.has(id)).map(([, item]) => item));
    return {
      channel: this.channel, revision: this.revision, checkedAt: this.checkedAt, errorCode: this.errorCode,
      status: items.some(item => item.phase === "applying") ? "applying" : this.checks > 0 ? "checking" :
        this.errorCode ? "error" : items.length ? "ready" : "idle",
      items: items.map(item => ({ ...item, blockedReasons: item.blockedReasons?.slice() })),
      recentRollbacks: this.rollbacks.filter(notice => !this.dismissed.has(notice.id)).map(notice => ({ ...notice })),
      lastApplied: this.lastApplied && { ...this.lastApplied },
    };
  }

  checkForUpdates({ channel = this.channel, forceNoCache = false }: {
    channel?: PluginHotUpdateChannel; forceNoCache?: boolean;
  } = {}): Promise<PluginHotUpdateState> {
    if (this.updatesBlocked || this.lifetime.signal.aborted) return Promise.resolve(this.getState());
    if (channel !== this.channel) {
      this.channelLifetime.abort();
      this.channelLifetime = new AbortController();
      this.channel = channel;
      this.revision = 0;
      this.checkedAt = undefined;
      this.errorCode = undefined;
      this.checks = 0;
      this.checking = undefined;
      for (const plan of this.plans.values()) this.remove(plan);
    }
    if (!forceNoCache && this.checking?.channel === channel) return this.checking.task;
    const signal = this.channelLifetime.signal;
    this.checks++;
    this.changed();
    const task = this.refresh(channel, forceNoCache, signal).then(() => {
      if (!signal.aborted) void this.evaluatePlans();
    }, error => {
      if (!signal.aborted) this.errorCode = pluginError(error, "PLUGIN_HOT_UPDATE_CHECK_FAILED");
    }).finally(() => {
      if (signal.aborted) return;
      this.checks--;
      if (this.checking?.task === task) this.checking = undefined;
      this.changed();
    }).then(() => this.getState());
    if (!forceNoCache) this.checking = { channel, task };
    return task;
  }

  async requestApply(pluginId?: string): Promise<PluginHotUpdateState> {
    if (this.updatesBlocked) throw forbidden("Unofficial builds cannot apply official plugin updates.", { code: "UNOFFICIAL_BUILD" });
    for (const plan of this.plans.values()) {
      if (pluginId !== undefined && pluginId !== plan.status.pluginId) continue;
      plan.status = { ...plan.status, userRequestedApply: true, silentAutoApply: undefined };
      if (plan.staged && plan.status.blockedReasons?.length) plan.status.phase = "queued-apply";
    }
    this.changed();
    await this.evaluatePlans();
    return this.getState();
  }

  notifyShellActivityChanged(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.pendingSwitch) {
      const request = this.switchRequest(this.pendingSwitch.plan.status.pluginId);
      if (!request.uiIdle) void this.throne.updatePluginHotUpdateUiActivity(request).catch(() => {});
    }
    void this.evaluatePlans();
  }

  handleDaemonEvent(topic: string, raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const payload = raw as { pluginId?: string; version?: string; failed?: boolean };
    const pending = this.pendingSwitch;
    const pendingForward = pending && !pending.plan.rollback && pending.plan.status.pluginId === payload.pluginId ? pending : undefined;
    if (topic === THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT && payload.pluginId) {
      const notice = raw as PluginHotUpdateRollbackNotice;
      this.rollbacks = [notice, ...this.rollbacks.filter(row => row.id !== notice.id)].slice(0, 10);
      this.observing.delete(payload.pluginId);
      if (pendingForward && pendingForward.plan.status.targetVersion === notice.failedVersion) pendingForward.observation = "failed";
      this.clearApplied(payload.pluginId);
      this.changed();
    } else if (topic === THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT && payload.pluginId && payload.version) {
      const forward = pendingForward?.plan.status.targetVersion === payload.version ? pendingForward : undefined;
      if (forward && forward.observation !== "failed") forward.observation = payload.failed ? "failed" : "cleared";
      if (payload.failed) this.clearApplied(payload.pluginId);
      const item = this.observing.get(payload.pluginId);
      if (item?.targetVersion === payload.version) {
        this.observing.delete(payload.pluginId);
        if (!payload.failed && !forward) this.recordApplied(item, payload.version);
      }
      if (payload.failed || item?.targetVersion === payload.version) this.changed();
    }
    if (topic === THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT || topic === "throne.plugin.updated" ||
      topic === "harness.session.event" || topic === "terminal.state" || topic === "terminal.exit")
      this.notifyShellActivityChanged();
  }

  dismissRollbackNotice(noticeId: string): PluginHotUpdateState {
    this.dismissed.add(noticeId);
    this.changed();
    return this.getState();
  }

  dispose(): void {
    this.lifetime.abort();
    this.channelLifetime.abort();
    clearTimeout(this.localAdmissionRetry);
    for (const plan of this.plans.values()) this.remove(plan);
  }

  private changed() {
    if (!this.lifetime.signal.aborted) this.options.onChange?.(this.getState());
  }

  private async request(url: URL, headers: Record<string, string>, signal: AbortSignal, timeoutMs: number) {
    signal.throwIfAborted();
    const route = url.hostname === "127.0.0.1" ? undefined
      : await abortable(signal, this.options.egressEndpoint?.() ?? Promise.resolve(undefined));
    const proxy = url.hostname === "127.0.0.1" || route?.mode === "direct" ? undefined
      : route ? { mode: "custom" as const, url: route.url } : await abortable(signal, systemProxyFor(url));
    const socket = proxy?.url ? (await openProxyConnection(url, proxy, timeoutMs, signal)).socket : undefined;
    try {
      signal.throwIfAborted();
      const request = url.protocol === "https:" ? httpsRequest : httpRequest;
      return await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(url, { ...egressRequestOptions(url, socket, headers), signal, method: "GET" }, resolve);
        req.once("error", reject);
        req.end();
      });
    } catch (error) {
      socket?.destroy();
      throw error;
    }
  }

  private async getSnapshot(channel: PluginHotUpdateChannel, force: boolean, signal: AbortSignal) {
    const timeout = force ? withinDeadline(this.options.revalidateTimeoutMs, revalidateTimeoutMs) : 15_000;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const cached = this.accepted.get(channel);
    for (const path of ["/api/releases/plugins/hot-update?channel=" + channel, "/releases/plugins-hot-update-" + channel + ".json"]) {
      const url = new URL(path, this.origin);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (force) headers["Cache-Control"] = "no-cache";
      else if (cached?.url === url.href && cached.etag) headers["If-None-Match"] = cached.etag;
      const res = await this.request(url, headers, deadline, timeout);
      if (res.statusCode !== 200) {
        res.destroy();
        if (res.statusCode === 304 && !force && cached?.url === url.href) return cached;
        if (res.statusCode === 404) continue;
        throw unavailable("The official plugin update source is unavailable.");
      }
      const manifest = validateOfficialPluginHotUpdateManifest(await readManifest(res),
        { allowLoopbackHttp: this.options.allowLoopbackHttp });
      deadline.throwIfAborted();
      if (manifest.channel !== channel) throw invalidArgument("Unexpected official plugin update channel.",
        { code: "PLUGIN_HOT_UPDATE_MANIFEST_INVALID" });
      if (!verifyHotUpdateManifest(manifest, this.options.releasePublicKeyPem)) throw forbidden("Invalid official plugin update signature.",
        { code: "PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID" });
      return { url: url.href, etag: res.headers.etag, manifest };
    }
    throw unavailable("The official plugin update manifest was not found.");
  }

  private async refresh(channel: PluginHotUpdateChannel, force: boolean, lifetime: AbortSignal) {
    const signal = force ? AbortSignal.any([lifetime, AbortSignal.timeout(
      withinDeadline(this.options.revalidateTimeoutMs, revalidateTimeoutMs))]) : lifetime;
    const snapshot = await this.getSnapshot(channel, force, signal);
    await abortable(signal, this.snapshots.run(async () => {
      signal.throwIfAborted();
      await this.throne.syncPluginHotUpdateManifest({ channel, manifest: snapshot.manifest });
      signal.throwIfAborted();
      this.accepted.set(channel, snapshot);
      this.checkedAt = new Date().toISOString();
      this.revision = snapshot.manifest.revision;
      this.errorCode = undefined;

      for (const plan of this.plans.values()) {
        const { entry, rollback } = plan;
        if (!rollback && entry && (!snapshot.manifest.entries.some(row => canonicalHotUpdateJson(row) === plan.key) ||
          snapshot.manifest.withdrawn.some(rule => matchesOfficialPluginWithdrawal(rule, entry)))) this.remove(plan);
      }
      this.reconcile(snapshot.manifest, await this.throne.getPluginHotUpdateDaemonState(), signal);
      this.changed();
    }));
  }

  private reconcile(manifest: OfficialPluginHotUpdateManifest, daemon: PluginHotUpdateDaemonState, signal: AbortSignal) {
    signal.throwIfAborted();
    const installed = new Map(daemon.plugins.map(plugin => [plugin.pluginId, plugin]));
    for (const notice of daemon.recentRollbacks) {
      if (this.rollbacks.some(row => row.id === notice.id)) continue;
      this.rollbacks.push(notice);
      if (this.lastApplied?.pluginId === notice.pluginId && this.lastApplied.at <= notice.at) this.clearApplied(notice.pluginId);
    }
    this.rollbacks = this.rollbacks.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10);
    for (const id of this.observing.keys()) {
      if (!installed.get(id)?.observing) this.observing.delete(id);
    }
    for (const plugin of daemon.plugins) {
      if (!plugin.observing) continue;
      const previous = this.observing.get(plugin.pluginId);
      const pending = this.pendingSwitch?.plan;
      const sameObservation = previous?.observingDeadlineMs === plugin.observing.deadlineMs &&
        previous.targetVersion === plugin.observing.candidate.version && previous.target === plugin.observing.candidate.target;
      const silentAutoApply = sameObservation ? previous.silentAutoApply
        : pending?.entry?.pluginId === plugin.pluginId && sameIdentity(pending.entry, plugin.observing.candidate)
          ? pending.status.silentAutoApply : undefined;
      this.observing.set(plugin.pluginId, { pluginId: plugin.pluginId, title: plugin.title,
        currentVersion: plugin.active?.version, targetVersion: plugin.observing.candidate.version,
        target: plugin.observing.candidate.target, observingDeadlineMs: plugin.observing.deadlineMs, phase: "observing",
        silentAutoApply });
    }
    const entries = new Map<string, OfficialPluginHotUpdateEntry[]>();
    for (const entry of manifest.entries) {
      if (entry.target !== "any" && entry.target !== daemon.platformTarget ||
        installed.get(entry.pluginId)?.dismissedReleases?.some(row => sameIdentity(row, entry)) ||
        daemon.withdrawals.some(rule => matchesOfficialPluginWithdrawal(rule, entry))) continue;
      const versions = entries.get(entry.pluginId) ?? [];
      versions.push(entry);
      entries.set(entry.pluginId, versions);
    }
    const next = new Map<string, PlanRequest>();
    for (const plugin of daemon.plugins) {
      const active = plugin.active;
      if (!active) continue;
      const rule = daemon.withdrawals.find(row => row.action === "rollback" &&
        matchesOfficialPluginWithdrawal(row, { pluginId: plugin.pluginId, ...active }));
      if (!rule) continue;
      const candidates = entries.get(plugin.pluginId)?.sort(compareEntries) ?? [];
      const usable = (row: ReleaseIdentity) => !plugin.quarantinedReleases.some(item => sameIdentity(item, row)) &&
        !plugin.dismissedReleases?.some(item => sameIdentity(item, row)) &&
        !daemon.withdrawals.some(item => matchesOfficialPluginWithdrawal(item, { pluginId: plugin.pluginId, ...row }));
      const entry = plugin.enabled ? candidates.find(row => row.version === rule.rollbackToVersion && usable(row)) : undefined;
      const fallback = entry ?? plugin.versions.filter(row => compareStrictSemver(row.version, active.version) < 0 && usable(row))
        .sort((a, b) => compareStrictSemver(b.version, a.version))[0];
      if (!fallback) continue;
      const rollback = { rule, active };
      next.set(plugin.pluginId, { rollback, entry, key: canonicalHotUpdateJson({ rollback, entry }),
        staged: entry && sameIdentity(entry, plugin.staged), status: {
          pluginId: plugin.pluginId, title: plugin.title, currentVersion: active.version,
          targetVersion: fallback.version, target: fallback.target,
          phase: "ready",
        } });
    }

    const excluded = new Set(daemon.noAutoInstall);
    for (const [pluginId, candidates] of entries) {
      const plugin = installed.get(pluginId);
      if (excluded.has(pluginId) || plugin?.enabled === false || plugin?.observing) continue;
      const versions = candidates.filter(row => !plugin?.active || compareStrictSemver(row.version, plugin.active.version) > 0)
        .sort(compareEntries);
      const entry = versions.find(row => !plugin?.quarantinedReleases.some(release => sameIdentity(release, row))) ?? versions[0];
      if (!entry) continue;
      const phase = plugin?.quarantinedReleases.some(row => sameIdentity(row, entry)) ? "quarantined" :
        sameIdentity(plugin?.staged, entry) ? "staged" : "downloading";
      const rollback = next.get(pluginId), current = this.plans.get(pluginId);
      const stalled = current?.rollback && current.key === rollback?.key && current.status.phase === "ready";
      if (rollback && (phase === "quarantined" || !stalled && !sameIdentity(current?.entry, entry))) continue;
      next.set(pluginId, { key: canonicalHotUpdateJson(entry), entry, staged: phase === "staged",
        status: this.forwardStatus(entry, plugin, phase) });
    }
    for (const plan of this.plans.values()) {
      const id = plan.status.pluginId;
      const replacement = next.get(id);
      if (!replacement && plan.status.phase === "applying" &&
        sameIdentity(plan.entry, installed.get(id)?.observing?.candidate)) continue;
      if (replacement?.key !== plan.key || plan.status.phase === "error") this.remove(plan);
    }
    let added = false;
    for (const [id, request] of next) {
      if (this.plans.has(id)) continue;
      const plan = { ...request, controller: new AbortController() };
      this.plans.set(id, plan);
      added = true;
      if (plan.status.phase === "downloading") this.download(plan);
    }
    if (added) void this.evaluatePlans();
  }

  private forwardStatus(entry: OfficialPluginHotUpdateEntry, plugin: InstalledPlugin | undefined, phase: PluginHotUpdateItemStatus["phase"]) {
    return { pluginId: entry.pluginId, title: plugin?.title, currentVersion: plugin?.active?.version, phase,
      targetVersion: entry.version, target: entry.target };
  }

  private remove(plan: Plan, discard = true) {
    const id = plan.status.pluginId;
    if (this.plans.get(id) === plan) this.plans.delete(id);
    plan.controller.abort();
    const entry = plan.entry;
    if (discard && entry && (plan.staged || plan.status.phase === "downloading" || plan.status.phase === "applying")) {
      void this.artifacts.run(id, async () => {
        await this.throne.discardStagedPluginHotUpdate({ pluginId: id, ...identity(entry) });
      }).catch(() => {});
    }
  }

  private download(plan: Plan) {
    const entry = plan.entry!;
    const id = entry.pluginId;
    void this.artifacts.run(id, async () => {
      const signal = AbortSignal.any([plan.controller.signal, AbortSignal.timeout(90_000)]);
      let temp: string | undefined;
      try {
        signal.throwIfAborted();
        if (!this.options.releasePublicKeyPem || !verifyEd25519Statement(releaseStatement(entry), entry.signature,
          this.options.releasePublicKeyPem)) throw forbidden("Invalid official plugin release signature.", { code: "PLUGIN_SIGNATURE_INVALID" });
        if (entry.sizeBytes > maxArchiveBytes) throw unavailable("The official plugin archive is too large.");
        await mkdir(this.options.downloadsDir, { recursive: true, mode: 0o700 });
        temp = await mkdtemp(join(this.options.downloadsDir, ".hot-update-"));
        const source = join(temp, "archive.tar.gz");
        await this.downloadArchive(entry, source, signal);
        signal.throwIfAborted();
        await this.throne.stagePluginHotUpdate({ entry, source });
        if (plan.controller.signal.aborted) return;
        plan.staged = true;
        plan.status.phase = "staged";
        this.changed();
        void this.evaluatePlans();
      } catch (error) {
        if (!plan.controller.signal.aborted) this.planError(plan, error, "PLUGIN_HOT_UPDATE_DOWNLOAD_FAILED");
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
      }
    }).catch(error => this.planError(plan, error, "PLUGIN_HOT_UPDATE_DOWNLOAD_FAILED"));
  }

  private async downloadArchive(entry: OfficialPluginHotUpdateEntry, source: string, signal: AbortSignal) {
    let url = releaseUrl(entry.downloadUrl, this.options.allowLoopbackHttp === true);
    let response: IncomingMessage;
    for (let redirect = 0; ; redirect++) {
      response = await this.request(url, {}, signal, 30_000);
      if (response.statusCode === 200) break;
      response.destroy();
      if (redirect >= 5 || !response.headers.location || ![301, 302, 303, 307, 308].includes(response.statusCode ?? 0))
        throw unavailable("The official plugin archive could not be downloaded.");
      url = releaseUrl(new URL(response.headers.location, url).href, this.options.allowLoopbackHttp === true);
    }
    const hash = createHash("sha256");
    let bytes = 0;
    const digestMismatch = () => forbidden("Plugin archive does not match the signed manifest.", { code: "PLUGIN_DIGEST_MISMATCH" });
    const digest = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > entry.sizeBytes) { callback(digestMismatch()); return; }
      hash.update(chunk);
      callback(null, chunk);
    } });
    await pipeline(response, digest, createWriteStream(source, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== entry.sizeBytes || hash.digest("hex") !== entry.sha256) throw digestMismatch();
  }

  private evaluatePlans(localOnly = false): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve();
    if (!localOnly) this.applyAgain = true;
    return this.applying ??= Promise.resolve().then(async () => {
      try {
        do {
          const plans = [...this.plans.values()];
          const eligible = this.applyAgain ? plans : plans.filter(locallyBlocked);
          this.applyAgain = false;
          for (const plan of eligible) await this.tryApply(plan);
        } while (this.applyAgain && !this.lifetime.signal.aborted);
      } finally {
        this.applying = undefined;
        this.scheduleLocalAdmissionRetry();
      }
    });
  }

  private scheduleLocalAdmissionRetry() {
    if (this.lifetime.signal.aborted || ![...this.plans.values()].some(locallyBlocked)) {
      clearTimeout(this.localAdmissionRetry);
      this.localAdmissionRetry = undefined;
      return;
    }
    this.localAdmissionRetry ??= setTimeout(() => {
      this.localAdmissionRetry = undefined;
      void this.evaluatePlans(true);
    }, localAdmissionRetryMs).unref();
  }

  private switchRequest(pluginId: string) {
    const ui = this.options.checkShellUiIdle(pluginId);
    return { pluginId, uiIdle: ui.idle, uiBlockReasons: ui.reasons };
  }

  private recordApplied(item: PluginHotUpdateItemStatus, version: string) {
    this.lastApplied = { pluginId: item.pluginId, pluginTitle: item.title, version, at: new Date().toISOString() };
  }

  private clearApplied(pluginId: string) {
    if (this.lastApplied?.pluginId === pluginId) this.lastApplied = undefined;
  }

  private async tryApply(plan: Plan) {
    const signal = plan.controller.signal;
    if (signal.aborted || !["ready", "staged", "queued-apply"].includes(plan.status.phase)) return;
    const id = plan.status.pluginId;
    const blocked = (reasons: PluginHotUpdateBlockReason[]) => {
      plan.wasBlocked = true;
      plan.status = { ...plan.status, phase: plan.status.userRequestedApply || plan.rollback ? "queued-apply" : "ready",
        blockedReasons: reasons, silentAutoApply: undefined };
      this.changed();
    };
    try {
      const admission = await this.throne.checkPluginSwitchAdmission(this.switchRequest(id));
      if (signal.aborted) return;
      if (!admission.idle) { blocked(admission.reasons); return; }
      if (plan.staged) {
        await this.refresh(this.channel, true, this.channelLifetime.signal);
        if (signal.aborted) return;
      }
      const request = this.switchRequest(id);
      if (!request.uiIdle) { blocked(request.uiBlockReasons); return; }

      plan.status = { ...plan.status, phase: "applying", blockedReasons: undefined,
        silentAutoApply: !plan.wasBlocked && !plan.status.userRequestedApply && !plan.rollback ? true : undefined };
      const pending: PendingSwitch = this.pendingSwitch = { plan };
      const switching = plan.rollback
        ? this.throne.applyWithdrawnPluginRollback({ ...request, ...identity(plan.rollback.active),
          rollbackToVersion: plan.rollback.rule.rollbackToVersion })
        : this.throne.commitPluginHotUpdate({ ...request, ...identity(plan.entry!) });
      this.changed();
      const result = await switching;
      if (signal.aborted) return;
      if (result.blockedReasons.length) { blocked(result.blockedReasons); return; }
      if (result.applied) {
        this.remove(plan, false);
        if (plan.rollback) this.clearApplied(id);
        else if (result.version && pending.observation !== "failed") {
          if (result.observingDeadlineMs !== undefined && pending.observation !== "cleared") this.observing.set(id,
            { ...plan.status, phase: "observing", observingDeadlineMs: result.observingDeadlineMs });
          else this.recordApplied(plan.status, result.version);
        }
        this.changed();
      } else if (plan.rollback && plan.entry && !plan.staged) {
        plan.status.phase = "downloading";
        this.changed();
        this.download(plan);
      } else {
        plan.status = { ...plan.status, phase: "ready", silentAutoApply: undefined };
        this.changed();
      }
    } catch (error) {
      if (signal.aborted) return;
      if (isVortexError(error) && error.details?.code === "PLUGIN_HOT_UPDATE_PLAN_STALE") {
        this.remove(plan);
        this.changed();
      } else if (plan.status.phase !== "applying") {
        blocked([]);
        this.errorCode = pluginError(error, "PLUGIN_HOT_UPDATE_CHECK_FAILED");
        this.changed();
      } else {
        this.planError(plan, error, "PLUGIN_HOT_UPDATE_APPLY_FAILED");
      }
    } finally {
      this.pendingSwitch = undefined;
    }
  }

  private planError(plan: Plan, error: unknown, fallback: string) {
    if (plan.controller.signal.aborted) return;
    const code = pluginError(error, fallback);
    plan.status = { ...plan.status, errorCode: code, silentAutoApply: undefined,
      phase: code === "PLUGIN_HOT_UPDATE_QUARANTINED" ? "quarantined" : "error" };
    this.changed();
  }
}

export class PluginHotUpdatePoller {
  private readonly clock: UpdatePollerClock;
  private readonly intervalMs: number;
  private readonly focusDebounceMs: number;
  private initial?: ReturnType<typeof setTimeout>;
  private interval?: ReturnType<typeof setInterval>;
  private pending = false;
  private disposed = false;
  private lastFocus?: number;
  private readonly wake = () => { void this.pollOnce(); };

  constructor(private readonly options: {
    service: Pick<PluginHotUpdateService, "checkForUpdates">;
    intervalMs?: number;
    focusDebounceMs?: number;
    powerMonitor?: UpdatePowerMonitorLike;
    isAlive?: () => boolean;
    clock?: Partial<UpdatePollerClock>;
    onError?: (error: unknown) => void;
  }) {
    this.intervalMs = positiveDelay(options.intervalMs, PLUGIN_HOT_UPDATE_POLL_INTERVAL_MS);
    this.focusDebounceMs = positiveDelay(options.focusDebounceMs, 15_000);
    this.clock = { now: Date.now, setTimeout, clearTimeout, setInterval, clearInterval, ...options.clock };
  }

  start(): void {
    if (this.disposed || this.interval !== undefined) return;
    this.interval = this.clock.setInterval(this.wake, this.intervalMs);
    this.interval?.unref?.();
    this.options.powerMonitor?.on("resume", this.wake);
    this.options.powerMonitor?.on("unlock-screen", this.wake);
    this.initial = this.clock.setTimeout(() => {
      this.initial = undefined;
      this.wake();
    }, 0);
    this.initial?.unref?.();
  }

  async pollOnce(): Promise<boolean> {
    if (this.disposed || this.pending || this.options.isAlive?.() === false) return false;
    this.pending = true;
    try {
      await this.options.service.checkForUpdates();
      return true;
    } catch (error) {
      this.options.onError?.(error);
      return false;
    } finally {
      this.pending = false;
    }
  }

  triggerFocus(): void {
    const now = this.clock.now();
    if (this.disposed || this.options.isAlive?.() === false ||
      this.lastFocus !== undefined && now - this.lastFocus < this.focusDebounceMs) return;
    this.lastFocus = now;
    void this.pollOnce();
  }

  dispose(): void {
    this.disposed = true;
    if (this.initial !== undefined) this.clock.clearTimeout(this.initial);
    this.initial = undefined;
    if (this.interval === undefined) return;
    this.clock.clearInterval(this.interval);
    this.interval = undefined;
    const power = this.options.powerMonitor;
    const off = power?.off ?? power?.removeListener;
    off?.call(power, "resume", this.wake);
    off?.call(power, "unlock-screen", this.wake);
  }
}

function positiveDelay(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}
