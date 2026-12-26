import type { KeyObject } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  failedPrecondition, forbidden, isValidPluginId, REMOTE_PROTOCOL_VERSION, unavailable,
  type BoundHostProfile, type CapabilityDeclaration, type ConnectionTier, type MobilePairingPayloadV1,
  type PluginManifest, type PluginStatus, type RemoteAssetChunk, type RemoteAssetManifest,
  type RemoteEvent, type RemoteSessionInfo, type RpcCallContext, type RuntimeTargetSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { mobileIdentityId, mobilePublicKey } from "@hikoo-core/ai-tide-core";
import type { ThroneClient } from "./client.js";
import { hostCallTimeoutMs } from "./turn-rpc.js";
import { RemoteAssetCache } from "./remote-asset-cache.js";
import { assetPathSegments } from "./remote-assets.js";
import { parseRemotePairingCode, probeRemoteHost, type RemoteConnection } from "./remote-node-transport.js";

type EventListener = Parameters<ThroneClient["onEvent"]>[0];
type StateListener = (state: RuntimeTargetSnapshot) => void;
type PluginDescription = { manifest: PluginManifest; ui?: { mountKey: string; entryPath: string } };
type RemoteLink = RemoteConnection & { outstanding: Set<Promise<unknown>> };

export interface RemoteThroneClientOptions {
  identity: KeyObject;
  cacheRoot: string;
  deviceName?: string;
  signal?: AbortSignal;
}

export class RemoteThroneClient {
  private profileValue: BoundHostProfile;
  private snapshot: RuntimeTargetSnapshot;
  private readonly lifetime = new AbortController();
  private readonly events = new Set<EventListener>();
  private readonly states = new Set<StateListener>();
  private readonly links = new Set<RemoteLink>();
  private readonly assets: RemoteAssetCache;
  private readonly deviceName: string;
  private link?: RemoteLink;
  private opening?: Promise<void>;
  private reconnecting?: Promise<void>;
  private eventSeq?: number;
  private preferTimer?: NodeJS.Timeout;

  private constructor(profile: BoundHostProfile, private readonly options: RemoteThroneClientOptions) {
    this.profileValue = profile;
    this.snapshot = { kind: "remote", hostId: profile.hostId, hostAlias: profile.hostAlias,
      platform: "", status: "probing", lastOnlineAt: profile.lastOnlineAt };
    this.deviceName = options.deviceName?.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 64) || "Hikoo Desktop";
    this.assets = new RemoteAssetCache(join(options.cacheRoot, profile.hostId), input =>
      this.request<RemoteAssetChunk>("remote.assets.readChunk", input));
  }

  static async pair(code: string, options: RemoteThroneClientOptions): Promise<RemoteThroneClient> {
    const pairing = parseRemotePairingCode(code);
    const profile: BoundHostProfile = {
      hostId: pairing.hid, hostAlias: pairing.alias, hostSigningPublicKey: pairing.hpub,
      deviceId: mobileIdentityId("dev", mobilePublicKey(options.identity)), pairedAt: new Date().toISOString(),
      endpoints: { lan: pairing.lan, privateNet: pairing.vpn, relayUrl: pairing.relay },
    };
    return (await this.open(profile, options, pairing));
  }

  static connect(profile: BoundHostProfile, options: RemoteThroneClientOptions): Promise<RemoteThroneClient> {
    return this.open(profile, options);
  }

  private static async open(profile: BoundHostProfile, options: RemoteThroneClientOptions, pairing?: MobilePairingPayloadV1) {
    if (profile.hostId !== mobileIdentityId("host", profile.hostSigningPublicKey) ||
        profile.deviceId !== mobileIdentityId("dev", mobilePublicKey(options.identity))) {
      throw forbidden("Remote device identity does not match its saved binding.");
    }
    const client = new RemoteThroneClient(profile, options);
    try {
      await client.openLink({ pairing, signal: options.signal });
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  get profile(): BoundHostProfile { return this.profileValue; }
  get target(): RuntimeTargetSnapshot { return this.snapshot; }

  onEvent(listener: EventListener) {
    this.events.add(listener);
    return () => { this.events.delete(listener); };
  }

  onStateChanged(listener: StateListener) {
    this.states.add(listener);
    return () => { this.states.delete(listener); };
  }

  async retry(): Promise<void> {
    if (this.snapshot.status === "revoked") {
      throw forbidden("This device is no longer paired.", { code: "MOBILE_DEVICE_REVOKED" });
    }
    if (this.link && !this.link.peer.isClosed) return;
    this.opening ??= this.openLink({}).catch(error => {
      this.disconnected(error);
      throw error;
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }

  close(): void {
    this.lifetime.abort();
    clearTimeout(this.preferTimer);
    for (const link of this.links) link.peer.close();
    this.events.clear();
    this.states.clear();
  }

  request<TResult = unknown>(method: string, params: Record<string, unknown> = {}, timeout?: number): Promise<TResult> {
    const link = this.link;
    if (!link || link.peer.isClosed) {
      return Promise.reject(this.snapshot.status === "revoked"
        ? forbidden("This device is no longer paired.", { code: "MOBILE_DEVICE_REVOKED" })
        : unavailable("Remote runtime is offline."));
    }
    const result = link.peer.call<TResult>(method, params, timeout);
    link.outstanding.add(result);
    const done = () => { link.outstanding.delete(result); };
    void result.then(done, done);
    return result;
  }

  listPlugins() { return this.request<PluginStatus[]>("throne.listPlugins"); }
  listCapabilities() { return this.request<CapabilityDeclaration[]>("throne.listCapabilities"); }

  async getPluginManifest(id: string): Promise<PluginManifest | undefined> {
    return (await this.request<PluginDescription | null>("throne.pluginManifest", { id }))?.manifest;
  }

  async getPluginDescriptor(id: string) {
    if (!isValidPluginId(id)) throw forbidden("Invalid remote plugin ID.");
    const descriptor = await this.request<PluginDescription | null>("throne.pluginManifest", { id });
    if (!descriptor?.manifest.ui || !descriptor.ui) return;
    if (descriptor.manifest.id !== id) throw forbidden("Remote plugin ID mismatch.");
    const [prefix, ...entry] = assetPathSegments(descriptor.manifest.ui.entry);
    const assets = await this.request<RemoteAssetManifest>("remote.assets.manifest", { scope: "plugin", pluginId: id });
    if (assets.scope !== "plugin" || assets.pluginId !== id || assets.mountKey !== descriptor.ui.mountKey ||
        assets.entryPath !== descriptor.ui.entryPath || assets.entryPath !== entry.join("/")) {
      throw failedPrecondition("The remote plugin UI changed during download.");
    }
    const baseDir = await this.assets.plugin(id, prefix, assets);
    return { manifest: descriptor.manifest, baseDir };
  }

  async getPluginBaseDir(id: string) { return (await this.getPluginDescriptor(id))?.baseDir; }

  fetchAvatar(name: string) { return this.assets.avatar(name); }

  call(id: string, method: string, params: Record<string, unknown>, context?: RpcCallContext) {
    return this.request("throne.call", { id, method, params, window: context }, hostCallTimeoutMs(method, params));
  }

  callCapability(capability: string, method: string, params: Record<string, unknown>, id?: string, context?: RpcCallContext) {
    return this.request("throne.callCapability", { id, capability, method, params, window: context }, hostCallTimeoutMs(method, params));
  }

  getPluginInventory(...[locale]: Parameters<ThroneClient["getPluginInventory"]>): ReturnType<ThroneClient["getPluginInventory"]> {
    return this.request("throne.plugins.inventory", { locale });
  }
  setPluginEnabled(params: Parameters<ThroneClient["setPluginEnabled"]>[0]): ReturnType<ThroneClient["setPluginEnabled"]> {
    return this.request("throne.plugins.setEnabled", params);
  }
  uninstallPlugin(params: Parameters<ThroneClient["uninstallPlugin"]>[0]): ReturnType<ThroneClient["uninstallPlugin"]> {
    return this.request("throne.plugins.uninstall", params);
  }
  installBundledPlugin(params: Parameters<ThroneClient["installBundledPlugin"]>[0]): ReturnType<ThroneClient["installBundledPlugin"]> {
    return this.request("throne.plugins.installBundled", params);
  }
  rollbackPlugin(params: Parameters<ThroneClient["rollbackPlugin"]>[0]): ReturnType<ThroneClient["rollbackPlugin"]> {
    return this.request("throne.plugins.rollback", params);
  }

  private async openLink(options: { pairing?: MobilePairingPayloadV1; signal?: AbortSignal; upgrade?: RemoteLink }) {
    const signal = AbortSignal.any(options.signal
      ? [options.signal, this.lifetime.signal] : [this.lifetime.signal]);
    const connection = await probeRemoteHost(this.profile, this.options.identity, this.deviceName, {
      pairing: options.pairing, signal, betterThan: options.upgrade?.tier,
    });
    const link: RemoteLink = { ...connection, outstanding: new Set() };
    this.links.add(link);
    const staged: RemoteEvent[] = [];
    let committed = false;
    const abort = () => link.peer.close();
    signal.addEventListener("abort", abort, { once: true });
    link.peer.onClose(error => {
      this.links.delete(link);
      if (this.link !== link || this.lifetime.signal.aborted) return;
      this.link = undefined;
      this.disconnected(error);
      this.keepReconnecting();
    });
    link.peer.onNotification("remote.event", params => {
      const event = params as unknown as RemoteEvent;
      if (typeof event.topic !== "string" || !Number.isSafeInteger(event.seq) || event.seq < 0) return;
      if (this.link === link) this.acceptEvent(event);
      else if (!committed) staged.push(event);
    });
    try {
      signal.throwIfAborted();
      const info = await link.peer.call<RemoteSessionInfo>("remote.session.info", {}, 10_000);
      if (info.hostId !== this.profile.hostId || info.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
        throw failedPrecondition("Incompatible remote runtime node.", { code: "PROTOCOL_INCOMPATIBLE" });
      }
      const previousCursor = this.eventSeq;
      const { eventSeq } = await link.peer.call<{ eventSeq: number }>(
        "remote.events.subscribe", { afterEventSeq: previousCursor }, 10_000,
      );
      signal.throwIfAborted();
      if (link.peer.isClosed || (options.upgrade && this.link !== options.upgrade)) {
        throw unavailable("Remote route changed during connection.");
      }
      const old = this.link;
      this.link = link;
      committed = true;
      const lastOnlineAt = new Date().toISOString();
      this.profileValue = { ...this.profile, hostAlias: info.hostAlias, endpoints: info.endpoints,
        lastActiveTier: link.tier, lastOnlineAt };
      this.update({ kind: "remote", status: "connected", hostId: info.hostId, hostAlias: info.hostAlias,
        platform: info.platform, homeDir: info.homeDir, hikooHome: info.hikooHome, tier: link.tier, lastOnlineAt });
      let refreshed = false;
      for (const event of staged) {
        if (event.topic === "throne.reconnected") refreshed = true;
        this.acceptEvent(event);
      }
      staged.length = 0;
      this.eventSeq ??= eventSeq;
      if (previousCursor !== undefined && !refreshed) this.emit("throne.reconnected", {});
      if (old) void Promise.allSettled(old.outstanding).then(() => old.peer.close());
      this.scheduleUpgrade();
    } catch (error) {
      link.peer.close();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private acceptEvent(event: RemoteEvent): void {
    if (event.topic === "throne.reconnected") this.eventSeq = event.seq;
    else if (event.seq !== 0) {
      if (event.seq <= (this.eventSeq ?? 0)) return;
      this.eventSeq = event.seq;
    }
    this.emit(event.topic, event.payload, event.owner, event.terminalWebContentsId);
  }

  private emit(...args: Parameters<EventListener>): void {
    for (const listener of this.events) {
      try { listener(...args); } catch { /* isolate shell event listeners */ }
    }
  }

  private update(state: RuntimeTargetSnapshot): void {
    this.snapshot = state;
    for (const listener of this.states) {
      try { listener(state); } catch { /* isolate shell state listeners */ }
    }
  }

  private disconnected(error?: unknown): void {
    clearTimeout(this.preferTimer);
    const errorCode = (error as { details?: { code?: string } } | undefined)?.details?.code;
    this.update({ ...this.snapshot, status: errorCode === "MOBILE_DEVICE_REVOKED" ? "revoked" : "offline", errorCode });
  }

  private keepReconnecting(): void {
    const { signal } = this.lifetime;
    this.reconnecting ??= (async () => {
      for (let attempt = 0; !signal.aborted && !this.link && this.snapshot.status !== "revoked"; attempt++) {
        await delay(Math.min(30_000, 1_000 * 2 ** attempt), undefined, { signal, ref: false });
        if (this.link) return;
        try { await this.retry(); } catch { /* Retries stop on revocation or client disposal. */ }
      }
    })().catch(() => {}).finally(() => { this.reconnecting = undefined; });
  }

  private scheduleUpgrade(): void {
    clearTimeout(this.preferTimer);
    const current = this.link;
    if (!current || current.tier === "lan") return;
    this.preferTimer = setTimeout(() => {
      if (this.link !== current) return;
      void this.openLink({ upgrade: current }).catch(() => {
        if (this.link === current) this.scheduleUpgrade();
      });
    }, 60_000);
    this.preferTimer.unref();
  }
}
