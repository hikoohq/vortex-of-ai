import { createHash, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  busy, failedPrecondition, forbidden, invalidArgument, isLocalRemotePairingMethod, isLocalRemotePoolMethod, isPlaintextSecretReadMethod, isValidPluginId,
  MOBILE_DEVICE_ID, MOBILE_DEVICE_REVOKED_CLOSE, MOBILE_DIRECT_PATH, MOBILE_HOST_ID, MOBILE_MUTUAL_OFFER_TTL_MS, MOBILE_PAIRING_TTL_MS,
  MAX_PEER_INFLIGHT_RPCS, MOBILE_SESSION_ID, PUSH_EVENT_KINDS, REMOTE_MAX_FRAME_BYTES, REMOTE_PROTOCOL_VERSION, REMOTE_SUPPORTED_FEATURES,
  isValidHikooId, toJsonRpcError, unavailable, mobileClientTranscript, type ConnectionTier, type MobileClientHello,
  type RemoteDeviceStatus, type MobileEncryptedFrame, type RemoteEvent, type RemoteGatewayConfig, type RemoteGatewayStatus,
  type BoundHostProfile, type MobilePairingPayloadV1, type MutualPairingAccept, type MutualPairingOffer,
  type RemotePairingResult, type RemoteSessionInfo, type RedactedPushWakePayload,
} from "@hikoo-core/ai-law-contracts";
import {
  acceptMobileWebSocket, advertiseMobileGateway, connectMobileWebSocket, generateMobileEphemeralKey, JsonRpcPeer,
  isMobileLanAddress, mobileBytes, mobileEndpoints, mobileIdentityId, mobilePairingProofMatches, mobilePublicKey,
  mobileMutualAcceptTranscript, mobileMutualOfferTranscript, mobileRelayRegisterTranscript, mobileRelayRevokeTranscript,
  mobileSessionCipher, mobileSign, mobileVerify,
  isPathWithin, parseWithSchema, readJsonFile, renderMobileQr, SerialQueue, signMobileServerHello, writeJsonAtomic, z,
  type MobileFrameCipher, type MobileWebSocket,
} from "@hikoo-core/ai-tide-core";
import { canonicalSandboxPath, isWorkspaceVolumeRoot, probeWorkspaceSandbox } from "@hikoo-core/ai-scroll-spec";
import { type RemoteAssetStore } from "./remote-assets.js";
import { remoteEndpoint } from "./remote-node-transport.js";
import { hostCallTimeoutMs } from "./turn-rpc.js";
import type { TerminalPeer } from "./pty-session.js";

const maxDevices = 16;
const maxPeers = 64;
const maxReplayEvents = 512;
const mutualEligibleMs = 30_000;
const hostIdSchema = z.string().regex(MOBILE_HOST_ID);
const deviceId = z.string().regex(MOBILE_DEVICE_ID);
const mountKey = z.string().refine(isValidHikooId);
const mountSpec = z.strictObject({ hostPath: z.string().min(1), mode: z.enum(["ro", "rw"]) });
const safeName = z.string().trim().min(1).max(32).refine(value => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value));
const safeDeviceName = z.string().trim().min(1).max(64).refine(value => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value));
const urlInput = (relay: boolean) => z.string().trim().min(1).max(512).refine(value => {
  try {
    const url = new URL(value);
    const protocols = relay ? ["http:", "https:", "ws:", "wss:"] : ["ws:", "wss:"];
    if (!protocols.includes(url.protocol) || url.username || url.password || url.hash) return false;
    if (!relay) return true;
    if (/[?#\\\r\n\t]/.test(value)) return false;
    // URL parsing normalizes dot segments, so validate the path as supplied.
    const rawPath = value.replace(/^[a-z]+:\/*[^/]+/i, "");
    const segments = rawPath.split("/").map(segment => decodeURIComponent(segment));
    return segments.every(segment => segment !== "." && segment !== ".." && !/[\\/]/.test(segment)) &&
      !segments.join("/").replace(/\/+$/g, "").endsWith("/v1/client");
  } catch { return false; }
}, "Expected a valid connection URL.");
const configSchema = z.strictObject({
  enabled: z.boolean(),
  hostAlias: safeName,
  listenHost: z.enum(["0.0.0.0", "127.0.0.1"]),
  port: z.number().int().min(1).max(65535).optional(),
  privateNet: z.array(urlInput(false)).max(16),
  relayUrl: urlInput(true).optional(),
  allowSecretReveal: z.boolean(),
  customTags: z.array(z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).max(32).optional(),
  allowEnvBorrow: z.boolean().optional(),
  storageRoot: z.string().min(1).optional(),
  deviceNotes: z.record(z.string().min(1).max(256), z.string().max(280)).optional(),
  authorizedAssetMounts: z.record(mountKey, mountSpec).optional(),
});
const configPatch = configSchema.partial().extend({
  port: configSchema.shape.port.nullable(),
  relayUrl: configSchema.shape.relayUrl.nullable(),
  storageRoot: configSchema.shape.storageRoot.nullable(),
  deviceNotes: z.record(z.string().min(1).max(256), z.string().max(280).nullable()).optional(),
  authorizedAssetMounts: z.record(mountKey, mountSpec.nullable()).optional(),
});
const pushRegistration = z.strictObject({
  platform: z.enum(["ios", "android", "web"]),
  pushToken: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
  locale: z.enum(["zh-CN", "en"]),
});
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const mutualNonce = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const endpointsSchema = z.strictObject({
  lan: z.array(urlInput(false)).max(16),
  privateNet: z.array(urlInput(false)).max(16),
  relayUrl: urlInput(true).optional(),
});
const offerSchema = z.strictObject({
  hostId: hostIdSchema, hostAlias: safeName, hostPub: publicKey, endpoints: endpointsSchema,
  nonce: mutualNonce, ts: z.number().int().safe(), hostSig: signature,
});
const acceptSchema = z.strictObject({
  deviceId, devicePub: publicKey, deviceName: safeName, ts: z.number().int().safe(),
  hostSig: signature, deviceSig: signature,
});
const queuedNodeSchema = z.strictObject({
  receipt: z.string().uuid(),
  profile: z.strictObject({
    hostId: hostIdSchema, hostAlias: safeName, hostSigningPublicKey: publicKey,
    deviceId, endpoints: endpointsSchema, pairedAt: z.string(),
  }),
});
const stateSchema = z.strictObject({
  config: configSchema.extend({ allowSecretReveal: z.boolean().default(false) }),
  devices: z.array(z.strictObject({
    deviceId, deviceName: safeDeviceName, deviceSigningPublicKey: z.string().length(43),
    pairedAt: z.string(), lastSeenAt: z.string(),
  })).max(maxDevices).refine(devices => new Set(devices.map(device => device.deviceId)).size === devices.length),
  push: z.record(deviceId, pushRegistration).default({}),
  mutualNodes: z.array(queuedNodeSchema).optional(),
});
const clientHelloSchema = z.strictObject({
  t: z.literal("client_hello"), v: z.literal(1), mode: z.enum(["pair", "session"]),
  hostId: z.string().length(40), deviceId, deviceName: safeDeviceName.optional(),
  devicePub: z.string().length(43), ephPub: z.string().length(43), nonce: z.string().length(22),
  ts: z.number().int().safe(), pairingId: z.string().regex(MOBILE_SESSION_ID).optional(),
  pairProof: z.string().length(43).optional(), sig: z.string().length(86),
});
const requestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(200), z.number().int().safe()]),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const responseSchema = requestSchema.pick({ jsonrpc: true, id: true }).extend({
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
}).refine(value => Object.hasOwn(value, "result") !== Object.hasOwn(value, "error"));
const appAsset = z.strictObject({ scope: z.literal("app") });
const pluginAsset = z.strictObject({ scope: z.literal("plugin"), pluginId: z.string().refine(isValidPluginId) });
const assetManifestRequest = z.discriminatedUnion("scope", [appAsset, pluginAsset]);
const range = {
  path: z.string(),
  mountKey: z.string().optional(),
  offset: z.number().int().nonnegative().safe(),
  maxBytes: z.number().int().positive().safe().optional(),
  acceptEncoding: z.enum(["gzip", "identity"]).optional(),
};
const assetChunkRequest = z.discriminatedUnion("scope", [
  appAsset.extend(range), pluginAsset.extend(range), z.strictObject({ scope: z.literal("avatars"), ...range }),
]);

type GatewayState = z.infer<typeof stateSchema>;
type Listener = { server: Server; port: number; ipv6: boolean };
type RelayLink = { url: string; abort: AbortController; socket?: MobileWebSocket; ready: boolean };
type Pairing = { id: string; secret: string; expiresAt: number; allowMutual: boolean };
type LogicalPeer = {
  readonly connectionId: string;
  tier: ConnectionTier;
  deviceId?: string;
  expectedDeviceId?: string;
  cipher?: MobileFrameCipher;
  subscribed?: boolean;
  mutualEligibleUntil?: number;
  handshaking: boolean;
  inFlight: number;
  timeout?: NodeJS.Timeout;
  send(text: string): boolean;
  close(code: number): void;
  reverse: JsonRpcPeer;
  receiveResponse(response: unknown): void;
  closeRpc(): void;
  reverseReady?: boolean;
};

export interface RemoteNodeGatewayOptions {
  privateRoot: string;
  hikooHome: string;
  assets: RemoteAssetStore;
  signingKey(): Promise<KeyObject>;
  clientSigningKey?(): Promise<KeyObject>;
  onMutualPaired?(profile: BoundHostProfile): void | Promise<void>;
  version?: string;
  invoke(method: string, params: Record<string, unknown>, connectionId: string, deviceId: string): Promise<unknown>;
  detachPeer?(peer: TerminalPeer): void;
  detachRemote?(connectionId: string, deviceId: string, stillDuplex: boolean): void;
  revokeRemoteDevice?(deviceId: string): Promise<void>;
  hasActiveRemoteWork?(): boolean;
  storageChanged?(): void | Promise<void>;
  borrowDisabled?(): void | Promise<void>;
  now?: () => number;
  warn?(message: string, error: unknown): void;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function assertRemoteRuntimeAccess(allowSecretReveal: boolean, method: string, params: Record<string, unknown>) {
  const delegated = method === "throne.call" || method === "throne.callCapability" || method === "secretary.delegate";
  if (method === "throne.call" || method === "throne.callCapability") {
    method = typeof params.method === "string" ? params.method : "";
    params = object(params.params);
  }
  while (method === "secretary.delegate") {
    method = typeof params.method === "string" ? params.method : "";
    params = object(params.params);
  }
  if (isLocalRemotePairingMethod(method) ||
      (method === "remote.pairing.create" && params.allowMutual === true)) {
    throw forbidden("Mutual pairing setup requires the local runtime.");
  }
  if (!allowSecretReveal && isPlaintextSecretReadMethod(method)) {
    throw forbidden("Plaintext secret reveal is disabled for remote clients.", { code: "REMOTE_SECRET_REVEAL_DISABLED" });
  }
  if (method === "remote.config.update" && (params.allowSecretReveal === true || params.enabled === false ||
      Object.hasOwn(params, "allowEnvBorrow") || Object.hasOwn(params, "storageRoot") || Object.hasOwn(params, "deviceNotes") ||
      Object.hasOwn(params, "authorizedAssetMounts"))) {
    throw forbidden("Change these remote access settings on the runtime node.");
  }
  if (method === "remote.leases.forceRelease" || method === "remote.env.interrupt" || method === "remote.env.listActive")
    throw forbidden("Manage active environment tasks on their runtime node.");
  if (delegated && (method === "remote.env.run" || method === "remote.leases.manage" || method === "remote.workspace.prepareLocal" ||
      method.startsWith("remote.env.job.") || method.startsWith("remote.asset.")))
    throw forbidden("Use an authenticated group member to invoke this operation.");
  if (method === "preferences.update" && Object.hasOwn(params, "externalMcpEnabled")) {
    throw forbidden("Change external MCP access on the runtime node.");
  }
  if (isLocalRemotePoolMethod(method)) throw forbidden("Change the local node pool from its runtime node.");
}

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function closeListener(listener?: Listener): Promise<void> {
  return new Promise(resolve => listener ? listener.server.close(() => resolve()) : resolve());
}

function relayBasePath(pathname: string) {
  return pathname.replace(/\/+$/g, "").replace(/\/v1\/host$/, "");
}

function endpointForRelay(base: string) {
  const url = new URL(base);
  url.pathname = `${relayBasePath(url.pathname)}/v1/host`;
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  return url;
}

const disabled = () => failedPrecondition("Enable access on the runtime node.", { code: "MOBILE_GATEWAY_DISABLED" });
const pairingInvalid = () => failedPrecondition("Create a new pairing code on the runtime node.", { code: "MOBILE_PAIRING_INVALID" });
const mutualNotOffered = () => forbidden("Mutual pairing was not offered for this connection.", { code: "REMOTE_MUTUAL_NOT_OFFERED" });
const selfPair = () => invalidArgument("A runtime node cannot pair with itself.", { code: "REMOTE_MUTUAL_SELF_PAIR" });
const revoked = () => forbidden("This device is no longer paired.", { code: "MOBILE_DEVICE_REVOKED" });
const invalidFrame = () => invalidArgument("Invalid mobile frame.", { code: "MOBILE_INVALID_FRAME" });
const tooLarge = () => invalidArgument("The remote response exceeds the transport limit.", { code: "PAYLOAD_TOO_LARGE" });

export class RemoteNodeGateway {
  private readonly file: string;
  private readonly now: () => number;
  private readonly queue = new SerialQueue();
  private readonly peers = new Set<LogicalPeer>();
  private readonly nonces = new Map<string, number>();
  private readonly relayPeers = new Map<string, LogicalPeer>();
  private readonly mutualOffers = new Map<string, { peerHostId: string; peerDeviceId: string; expiresAt: number }>();
  private readonly reverseLinks = new EventEmitter().setMaxListeners(0);
  private readonly events: Array<{ event: RemoteEvent; deviceId?: string }> = [];
  private eventSeq = 0;
  private listener?: Listener;
  private discovery?: ReturnType<typeof advertiseMobileGateway>;
  private link?: RelayLink;
  private pairing?: Pairing;
  private stopped = false;
  private changingStorage = false;

  private constructor(private readonly options: RemoteNodeGatewayOptions, private state: GatewayState) {
    this.file = join(options.privateRoot, "remote-gateway.json");
    this.now = options.now ?? Date.now;
  }

  static async open(options: RemoteNodeGatewayOptions): Promise<RemoteNodeGateway> {
    const load = async (name: string) => {
      const file = join(options.privateRoot, name);
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!info) return;
      if (!info.isFile()) throw failedPrecondition("Invalid private remote settings file.");
      return stateSchema.parse(await readJsonFile(file));
    };
    const current = await load("remote-gateway.json");
    const legacy = current ? undefined : await load("mobile-gateway.json");
    const state = current ?? legacy ?? {
      config: { enabled: false, allowSecretReveal: false, listenHost: "0.0.0.0", privateNet: [],
        hostAlias: hostname().replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 32) || "Hikoo" },
      devices: [], push: {},
    } satisfies GatewayState;
    const service = new RemoteNodeGateway(options, state);
    if (legacy) await service.save(legacy);
    if (state.config.enabled) {
      try { await service.configUpdate({}); }
      catch (error) {
        options.warn?.("Could not restore the remote listener.", error);
        service.syncRelay();
      }
    }
    return service;
  }

  private async identity() {
    const key = await this.options.signingKey();
    const hostSigningPublicKey = mobilePublicKey(key);
    return { key, hostSigningPublicKey, hostId: mobileIdentityId("host", hostSigningPublicKey) };
  }

  private endpoints() {
    const { config } = this.state;
    const relay = config.relayUrl && new URL(config.relayUrl);
    if (relay) relay.pathname = relayBasePath(relay.pathname);
    return mobileEndpoints(this.listener?.port, config.listenHost, this.listener?.ipv6 ?? false, config.privateNet, relay ? relay.href : undefined);
  }

  async configGet(): Promise<RemoteGatewayStatus> {
    const [{ hostId, hostSigningPublicKey }, sandbox] = await Promise.all([this.identity(), probeWorkspaceSandbox()]);
    const { config } = this.state;
    return {
      ...config, allowEnvBorrow: config.allowEnvBorrow === true, hostId, hostSigningPublicKey, endpoints: this.endpoints(),
      relayState: !config.relayUrl ? "unconfigured" : !config.enabled ? "disabled" : this.link?.ready ? "connected" : "reconnecting",
      mdnsActive: this.discovery?.active ?? false,
      osSandboxSupported: sandbox.supported, osSandboxReason: sandbox.reason, resolvedStorageRoot: this.storageRoot,
    };
  }

  configUpdate(params: Record<string, unknown>): Promise<RemoteGatewayStatus> {
    const patch = parseWithSchema(configPatch, params);
    return this.queue.run(async () => {
      if (this.stopped) throw unavailable("Remote gateway is stopping.");
      const old = this.state.config;
      const changingStorage = patch.storageRoot !== undefined && (patch.storageRoot ?? undefined) !== old.storageRoot;
      if (changingStorage && this.options.hasActiveRemoteWork?.()) throw busy("Wait for remote turns and borrowed commands to finish before moving storage.");
      this.changingStorage = changingStorage;
      try { return await this.applyConfigPatch(old, patch, changingStorage); }
      finally { this.changingStorage = false; }
    });
  }

  private async storageDirectory(path: string) {
    if (!isAbsolute(path)) throw invalidArgument("Remote storage requires an existing absolute directory.");
    const entry = await lstat(path).catch(() => undefined);
    if (!entry?.isDirectory()) throw invalidArgument("Remote storage must be an existing directory.");
    const actual = await realpath(path);
    const protectedPaths = await Promise.all([this.options.hikooHome, ...[".hikoo", ".ssh", ".aws"].map(dir => join(homedir(), dir))]
      .map(canonicalSandboxPath));
    if (isWorkspaceVolumeRoot(actual) || protectedPaths.some(root => isPathWithin(root, actual) || isPathWithin(actual, root)))
      throw invalidArgument("Remote storage cannot overlap protected directories or use the volume root.");
    return actual;
  }

  private async assetMountDirectory(path: string) {
    if (!isAbsolute(path) || /[\p{Cc}]/u.test(path)) throw invalidArgument("An asset mount requires an absolute directory.");
    const home = resolve(homedir()), canonicalHome = await canonicalSandboxPath(home);
    const protectedPaths = [this.options.hikooHome, this.options.privateRoot, this.storageRoot,
      ...[home, canonicalHome].flatMap(base => [".hikoo", ".ssh", ".aws", ".gnupg"].map(dir => join(base, dir))),
      ...(process.platform === "win32" ? [process.env.SystemRoot].filter((value): value is string => Boolean(value))
        : process.platform === "darwin" ? ["/System", "/private/etc"] : ["/etc"])];
    const check = (candidate: string) => {
      if (isWorkspaceVolumeRoot(candidate) || protectedPaths.some(root => isPathWithin(root, candidate) || isPathWithin(candidate, root)))
        throw forbidden("An asset mount cannot overlap a protected directory or use the volume root.");
    };
    check(resolve(path));
    const entry = await lstat(path).catch(() => undefined);
    if (!entry?.isDirectory()) throw invalidArgument("An asset mount must be an existing directory.");
    const actual = await realpath(path);
    check(actual);
    return actual;
  }

  async authorizedAssetMount(key: string) {
    const mount = Object.hasOwn(this.state.config.authorizedAssetMounts ?? {}, key) && this.state.config.authorizedAssetMounts![key];
    if (!mount || await this.assetMountDirectory(mount.hostPath) !== mount.hostPath)
      throw forbidden("The asset mount must be authorized on this node.");
    return mount;
  }

  private async applyConfigPatch(old: RemoteGatewayConfig, patch: z.infer<typeof configPatch>, changingStorage: boolean) {
      const notes = patch.deviceNotes && new Map(Object.entries(old.deviceNotes ?? {}));
      if (notes) for (const [id, note] of Object.entries(patch.deviceNotes!)) {
        if (note === null) notes.delete(id);
        else notes.set(id, note);
      }
      const mounts = new Map(Object.entries(old.authorizedAssetMounts ?? {}));
      for (const [id, mount] of Object.entries(patch.authorizedAssetMounts ?? {})) {
        if (mount === null) mounts.delete(id);
        else mounts.set(id, { ...mount, hostPath: await this.assetMountDirectory(mount.hostPath) });
      }
      const next: RemoteGatewayConfig = { ...old, ...patch, port: patch.port === null ? undefined : patch.port ?? old.port,
        relayUrl: patch.relayUrl === null ? undefined : patch.relayUrl ?? old.relayUrl,
        storageRoot: patch.storageRoot === null ? undefined : patch.storageRoot ? await this.storageDirectory(patch.storageRoot) : old.storageRoot,
        deviceNotes: notes ? Object.fromEntries(notes) : old.deviceNotes,
        authorizedAssetMounts: patch.authorizedAssetMounts ? Object.fromEntries(mounts) : old.authorizedAssetMounts };
      const { hostId } = await this.identity();
      const previous = this.listener;
      const replace = next.enabled && (!previous || next.listenHost !== old.listenHost || next.port !== previous.port);
      let staged: Listener | undefined;
      const samePort = replace && previous !== undefined && next.port === previous.port;
      try {
        if (samePort) previous.server.close();
        if (replace) staged = await this.listen(next);
        if (staged) next.port = staged.port;
        if (changingStorage) await this.options.storageChanged?.();
        if (JSON.stringify(next) !== JSON.stringify(old)) await this.save({ ...this.state, config: next });
      } catch (error) {
        if (staged) await closeListener(staged);
        if (samePort) {
          this.listener = await this.listen(old).catch(restoreError => {
            this.options.warn?.("Could not restore the previous remote listener.", restoreError);
            return undefined;
          });
        }
        throw error;
      }
      if (old.allowEnvBorrow && !next.allowEnvBorrow) await this.options.borrowDisabled?.();
      if (staged || !next.enabled) {
        this.discovery?.stop();
        this.listener = staged;
        this.discovery = staged && next.listenHost === "0.0.0.0" ? advertiseMobileGateway(hostId, staged.port) : undefined;
        for (const peer of this.peers) if (!next.enabled || peer.tier !== "relay") this.disconnect(peer, 1001);
        if (previous && !samePort) await closeListener(previous);
      }
      if (staged || !next.enabled || old.relayUrl !== next.relayUrl || old.hostAlias !== next.hostAlias ||
          JSON.stringify(old.privateNet) !== JSON.stringify(next.privateNet)) this.pairing = undefined;
      if (!next.enabled) this.mutualOffers.clear();
      this.syncRelay();
      return this.configGet();
  }

  createPairing(params: Record<string, unknown> = {}): Promise<RemotePairingResult> {
    const { allowMutual = false } = parseWithSchema(z.object({ allowMutual: z.boolean().optional() }), params);
    return this.queue.run(async () => {
      if (!this.state.config.enabled || this.stopped) throw disabled();
      const { hostId, hostSigningPublicKey } = await this.identity();
      const { hostAlias } = this.state.config;
      const endpoints = this.endpoints();
      const pairing = {
        id: randomBytes(16).toString("hex"), secret: randomBytes(32).toString("base64url"),
        expiresAt: this.now() + MOBILE_PAIRING_TTL_MS, allowMutual,
      };
      const payload: MobilePairingPayloadV1 = {
        v: 1, hid: hostId, alias: hostAlias, hpub: hostSigningPublicKey, pid: pairing.id, tok: pairing.secret, exp: pairing.expiresAt,
        lan: endpoints.lan.slice(0, 4), vpn: endpoints.privateNet, ...(endpoints.relayUrl && { relay: endpoints.relayUrl }),
        ...(allowMutual && { mutual: true }),
      };
      const codeFor = () => "HIKOO1-" + Buffer.from(JSON.stringify(payload)).toString("base64url");
      let code = codeFor();
      // A QR symbol has a fixed capacity. Session info supplies the full endpoint list after pairing.
      while (Buffer.byteLength(code) > 2953 && payload.vpn.length > 1) {
        payload.vpn.pop();
        code = codeFor();
      }
      const qrSvg = renderMobileQr(code);
      this.pairing = pairing;
      return { code, qrSvg, expiresAt: pairing.expiresAt };
    });
  }

  cancelPairing(): Promise<boolean> {
    return this.queue.run(async () => { this.pairing = undefined; return true; });
  }

  prepareMutual(params: Record<string, unknown>): Promise<MutualPairingOffer> {
    const { peerHostId, peerDeviceId } = parseWithSchema(z.strictObject({ peerHostId: hostIdSchema, peerDeviceId: deviceId }), params);
    return this.queue.run(async () => {
      if (!this.state.config.enabled || this.stopped) throw disabled();
      if (this.state.devices.length >= maxDevices)
        throw failedPrecondition("Remove an existing mobile device first.", { code: "MOBILE_DEVICE_LIMIT" });
      const { key, hostId, hostSigningPublicKey: hostPub } = await this.identity();
      if (hostId === peerHostId) throw selfPair();
      const ts = this.now();
      for (const [nonce, offer] of this.mutualOffers) if (offer.expiresAt <= ts) this.mutualOffers.delete(nonce);
      if (this.mutualOffers.size >= maxPeers) throw busy("Too many pending mutual pairings.");
      const nonce = randomBytes(16).toString("base64url");
      const endpoints = this.endpoints();
      const offer = { hostId, hostPub, hostAlias: this.state.config.hostAlias,
        endpoints: { ...endpoints, lan: endpoints.lan.slice(0, 16) }, nonce, ts };
      const hostSig = mobileSign(key, mobileMutualOfferTranscript(peerHostId, peerDeviceId, offer));
      this.mutualOffers.set(nonce, { peerHostId, peerDeviceId, expiresAt: ts + MOBILE_MUTUAL_OFFER_TTL_MS });
      return { ...offer, hostSig };
    });
  }

  commitMutual(params: Record<string, unknown>): Promise<boolean> {
    const { nonce, accept } = parseWithSchema(z.strictObject({ nonce: mutualNonce, accept: acceptSchema }), params);
    return this.queue.run(async () => {
      if (!this.state.config.enabled || this.stopped) throw disabled();
      const offer = this.mutualOffers.get(nonce);
      const now = this.now();
      if (!offer || offer.expiresAt <= now) throw pairingInvalid();
      const { hostId } = await this.identity();
      const transcript = mobileMutualAcceptTranscript(offer.peerHostId, offer.peerDeviceId, hostId, nonce, accept);
      // The local shell verifies the host signature against the pairing code before committing.
      if (Math.abs(now - accept.ts) > 120_000 ||
          !mobileVerify(accept.devicePub, transcript, accept.deviceSig) ||
          mobileIdentityId("dev", accept.devicePub) !== accept.deviceId) throw invalidFrame();
      const old = this.state.devices.find(device => device.deviceId === accept.deviceId);
      if (!old && this.state.devices.length >= maxDevices)
        throw failedPrecondition("Remove an existing mobile device first.", { code: "MOBILE_DEVICE_LIMIT" });
      const timestamp = new Date(now).toISOString();
      const record = { deviceId: accept.deviceId, deviceName: accept.deviceName, deviceSigningPublicKey: accept.devicePub,
        pairedAt: old?.pairedAt ?? timestamp, lastSeenAt: timestamp };
      await this.save({ ...this.state, devices: [...this.state.devices.filter(device => device.deviceId !== accept.deviceId), record] });
      this.mutualOffers.delete(nonce);
      return true;
    });
  }

  drainMutualNodes(params: Record<string, unknown>): Promise<z.infer<typeof queuedNodeSchema>[]> {
    const { claimed = [] } = parseWithSchema(z.strictObject({ claimed: z.array(queuedNodeSchema.shape.receipt).optional() }), params);
    return this.queue.run(async () => {
      const current = this.state.mutualNodes ?? [];
      const receipts = new Set(claimed);
      const pending = current.filter(node => !receipts.has(node.receipt));
      if (pending.length !== current.length) await this.save({ ...this.state, mutualNodes: pending });
      return pending;
    });
  }

  private async exchangeMutual(peer: LogicalPeer, params: Record<string, unknown>): Promise<MutualPairingAccept> {
    const { profile, receipt, reply } = await this.queue.run(async () => {
      const until = peer.mutualEligibleUntil;
      peer.mutualEligibleUntil = undefined;
      const now = this.now();
      const deviceId = peer.deviceId;
      if (!deviceId || !this.peers.has(peer) || until === undefined || now >= until || !this.options.clientSigningKey)
        throw mutualNotOffered();
      const offer = parseWithSchema(offerSchema, params);
      const { key, hostId } = await this.identity();
      if (offer.hostId === hostId) throw selfPair();
      try {
        mobileBytes(offer.nonce, 16);
        if (Math.abs(now - offer.ts) > 120_000 || mobileIdentityId("host", offer.hostPub) !== offer.hostId ||
            !mobileVerify(offer.hostPub, mobileMutualOfferTranscript(hostId, deviceId, offer), offer.hostSig)) throw invalidFrame();
        for (const url of [...offer.endpoints.lan, ...offer.endpoints.privateNet]) remoteEndpoint(url);
        if (offer.endpoints.relayUrl) remoteEndpoint(offer.endpoints.relayUrl, true);
      } catch { throw invalidFrame(); }
      const clientKey = await this.options.clientSigningKey();
      if (!this.peers.has(peer) || this.now() >= until) throw mutualNotOffered();
      const devicePub = mobilePublicKey(clientKey);
      const accept = { deviceId: mobileIdentityId("dev", devicePub), devicePub, deviceName: this.state.config.hostAlias, ts: this.now() };
      const transcript = mobileMutualAcceptTranscript(hostId, deviceId, offer.hostId, offer.nonce, accept);
      const reply = { ...accept, hostSig: mobileSign(key, transcript), deviceSig: mobileSign(clientKey, transcript) };
      const profile: BoundHostProfile = { hostId: offer.hostId, hostAlias: offer.hostAlias,
        hostSigningPublicKey: offer.hostPub, endpoints: offer.endpoints, deviceId: accept.deviceId,
        pairedAt: new Date(now).toISOString() };
      const queued = (this.state.mutualNodes ?? []).filter(node => node.profile.hostId !== offer.hostId);
      const receipt = randomUUID();
      await this.save({ ...this.state, mutualNodes: [...queued, { profile, receipt }] });
      return { profile, receipt, reply };
    });
    try {
      await this.options.onMutualPaired?.(profile);
    } catch (error) {
      await this.drainMutualNodes({ claimed: [receipt] }).catch(cause => this.options.warn?.("Could not discard a failed mutual pairing.", cause));
      throw error;
    }
    return reply;
  }

  listDevices(): RemoteDeviceStatus[] {
    return this.state.devices.map(device => {
      const peers = [...this.peers].filter(peer => peer.deviceId === device.deviceId && peer.cipher);
      const activeTier = (["lan", "private", "relay"] as const).find(tier => peers.some(peer => peer.tier === tier));
      return { ...device, ...(activeTier && { activeTier }) };
    });
  }

  hasSubscribedPeers(): boolean {
    for (const peer of this.peers) if (peer.subscribed && !peer.reverseReady) return true;
    return false;
  }

  get customTags(): string[] { return this.state.config.customTags ?? []; }
  get config(): Readonly<RemoteGatewayConfig> { return this.state.config; }
  get storageRoot(): string { return this.state.config.storageRoot ?? this.options.hikooHome; }
  async assertStorageReady() {
    const root = this.state.config.storageRoot;
    if (root && (!await lstat(root).then(entry => entry.isDirectory(), () => false) || await realpath(root) !== root))
      throw failedPrecondition("The remote storage directory was moved or replaced.");
    if (this.changingStorage) throw busy("Remote storage is being changed.");
  }
  isDuplex(connectionId: string): boolean {
    return [...this.peers].some(peer => peer.connectionId === connectionId && peer.cipher && peer.reverseReady);
  }
  isDeviceConnected(connectionId: string, deviceId: string): boolean {
    return this.isDevicePaired(deviceId) &&
      [...this.peers].some(peer => peer.connectionId === connectionId && peer.deviceId === deviceId && peer.cipher);
  }

  isDevicePaired(deviceId: string): boolean {
    return this.state.devices.some(device => device.deviceId === deviceId);
  }

  async callPeer<T>(id: string, method: string, params: Record<string, unknown>): Promise<T> {
    const request = { ...params, requestId: randomUUID() };
    let deadline: number | undefined;
    for (;;) {
      if (this.stopped || !this.state.devices.some(device => device.deviceId === id)) throw revoked();
      const peer = [...this.peers].reverse().find(candidate => candidate.deviceId === id && candidate.reverseReady);
      if (peer) {
        try {
          return await peer.reverse.call<T>(method, request, hostCallTimeoutMs(method, params));
        }
        catch (error) {
          if (!peer.reverse.isClosed) throw error;
          deadline ??= Date.now() + 15_000;
        }
      } else {
        deadline ??= Date.now() + 15_000;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw unavailable("Remote node is offline.", { code: "NODE_OFFLINE" });
        await once(this.reverseLinks, id, { signal: AbortSignal.timeout(remaining) }).catch(() => {
          throw unavailable("Remote node is offline.", { code: "NODE_OFFLINE" });
        });
      }
      if (deadline <= Date.now()) throw unavailable("Remote node is offline.", { code: "NODE_OFFLINE" });
    }
  }

  revokeDevice(params: Record<string, unknown>): Promise<boolean> {
    const { deviceId: id } = parseWithSchema(z.strictObject({ deviceId }), params);
    return this.queue.run(async () => {
      if (!this.state.devices.some(device => device.deviceId === id)) {
        await this.options.revokeRemoteDevice?.(id);
        return false;
      }
      const identity = this.link?.ready ? await this.identity() : undefined;
      const push = { ...this.state.push };
      delete push[id];
      await this.save({ ...this.state, devices: this.state.devices.filter(device => device.deviceId !== id), push });
      if (identity && this.link?.ready) {
        const ts = this.now();
        this.sendRelay({ type: "host_revoke_device", hostId: identity.hostId, deviceId: id, ts,
          sig: mobileSign(identity.key, mobileRelayRevokeTranscript(identity.hostId, id, ts)) });
      }
      for (const peer of this.peers) if (peer.deviceId === id) this.disconnect(peer, MOBILE_DEVICE_REVOKED_CLOSE);
      this.reverseLinks.emit(id);
      await this.options.revokeRemoteDevice?.(id);
      return true;
    });
  }

  observe(topic: string, payload: unknown, owner?: string, terminalPeer?: TerminalPeer) {
    if (this.stopped || !this.state.config.enabled) return;
    if (topic === "terminal.data" && !terminalPeer) return;
    const type = object(object(payload).event).type;
    const stream = Boolean(terminalPeer) ||
      (topic === "harness.session.event" && (type === "text-delta" || type === "reasoning-delta"));
    const event: RemoteEvent = { topic, payload: payload ?? null, owner,
      seq: stream ? 0 : ++this.eventSeq, terminalWebContentsId: terminalPeer?.webContentsId };
    if (!stream) {
      this.events.push({ event });
      if (this.events.length > maxReplayEvents) this.events.shift();
    }
    for (const peer of this.peers) {
      if (peer.subscribed && (!terminalPeer || terminalPeer.connectionId === peer.connectionId)) this.sendEvent(peer, event);
    }
  }

  observePeer(deviceId: string, topic: string, payload: unknown) {
    if (this.stopped) return;
    const event: RemoteEvent = { seq: ++this.eventSeq, topic, payload };
    this.events.push({ event, deviceId });
    if (this.events.length > maxReplayEvents) this.events.shift();
    for (const peer of this.peers) if (peer.reverseReady && peer.deviceId === deviceId) this.sendEvent(peer, event);
  }

  async wake(raw: unknown) {
    if (!this.link?.ready) return;
    const link = this.link;
    const { eventKind, rawDedupId, urgency } = object(raw);
    const kind = PUSH_EVENT_KINDS.find(value => value === eventKind);
    if (!kind || typeof rawDedupId !== "string" || !rawDedupId || rawDedupId.length > 512 ||
        (urgency !== "high" && urgency !== "normal")) return;
    const { hostId } = await this.identity();
    if (this.link !== link || !link.ready) return;
    const payload: RedactedPushWakePayload = {
      v: 1, eventKind: kind, hostId, hostAlias: this.state.config.hostAlias,
      dedupKey: "wake_" + createHash("sha256").update(hostId + ":" + rawDedupId).digest("hex").slice(0, 32),
      occurredAt: new Date(this.now()).toISOString(), urgency,
    };
    this.sendRelay({ type: "push_wake", payload });
  }

  stop(): Promise<void> {
    return this.queue.run(async () => {
      this.stopped = true;
      for (const device of this.state.devices) this.reverseLinks.emit(device.deviceId);
      this.pairing = undefined;
      this.discovery?.stop();
      this.stopRelay();
      for (const peer of this.peers) this.disconnect(peer, 1001);
      const listener = this.listener;
      this.listener = undefined;
      await closeListener(listener);
      this.nonces.clear();
      this.mutualOffers.clear();
      this.events.length = 0;
    });
  }

  private async save(state: GatewayState) {
    await writeJsonAtomic(this.file, state, { mode: 0o600 });
    this.state = state;
  }

  private async listen(config: RemoteGatewayConfig): Promise<Listener> {
    const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, (_request, response) => {
      response.writeHead(404, { Connection: "close" }).end();
    });
    const listen = (host?: string) => new Promise<AddressInfo>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port: config.port ?? 0, host }, () => {
        server.off("error", reject);
        resolve(server.address() as AddressInfo);
      });
    });
    const address = await listen(config.listenHost === "0.0.0.0" ? undefined : config.listenHost);
    const listener: Listener = { server, port: address.port, ipv6: address.family === "IPv6" };
    server.on("error", error => this.options.warn?.("Remote listener error.", error));
    server.on("upgrade", (request, socket, head) => {
      if (request.url !== MOBILE_DIRECT_PATH || this.listener !== listener || !this.state.config.enabled || this.peers.size >= maxPeers) {
        socket.once("error", () => socket.destroy());
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      const ws = acceptMobileWebSocket(request, socket, head, REMOTE_MAX_FRAME_BYTES);
      if (!ws) return;
      const address = request.socket.remoteAddress ?? "";
      const peer = this.newPeer(isMobileLanAddress(address) ? "lan" : "private", text => ws.send(text), code => ws.close(code));
      ws.onMessage(text => this.receive(peer, text));
      ws.onClose(() => this.disconnect(peer));
    });
    return listener;
  }

  private newPeer(tier: ConnectionTier, send: LogicalPeer["send"], close: LogicalPeer["close"], expectedDeviceId?: string) {
    let receiveResponse: (response: unknown) => void = () => {};
    let closeRpc: () => void = () => {};
    const gateway = this;
    let peer: LogicalPeer;
    const reverse = new JsonRpcPeer({
      get isClosed() { return !gateway.peers.has(peer); },
      send: message => gateway.send(peer, message, true),
      onMessage: listener => { receiveResponse = listener; return () => {}; },
      onClose: listener => { closeRpc = listener; return () => {}; },
      close: () => gateway.disconnect(peer, 1011),
    }, { defaultTimeoutMs: 120_000 });
    peer = { connectionId: "remote:" + randomUUID(), tier, expectedDeviceId,
      handshaking: false, inFlight: 0, send, close, reverse, receiveResponse, closeRpc };
    peer.timeout = setTimeout(() => this.disconnect(peer, 1008), 8_000);
    peer.timeout.unref();
    this.peers.add(peer);
    return peer;
  }

  private disconnect(peer: LogicalPeer, code?: number) {
    if (!this.peers.delete(peer)) return;
    peer.closeRpc();
    clearTimeout(peer.timeout);
    peer.cipher?.destroy();
    peer.cipher = undefined;
    this.options.detachPeer?.({ connectionId: peer.connectionId });
    if (peer.deviceId) this.options.detachRemote?.(peer.connectionId, peer.deviceId,
      [...this.peers].some(other => other.deviceId === peer.deviceId && other.reverseReady && other.cipher));
    if (code !== undefined) peer.close(code);
  }

  private receive(peer: LogicalPeer, text: string) {
    if (!this.peers.has(peer)) return;
    if (!peer.cipher) {
      if (peer.handshaking || text.length > 4096) { this.disconnect(peer, 1008); return; }
      peer.handshaking = true;
      void this.queue.run(() => this.handshake(peer, json(text))).catch(error => {
        if (!this.peers.has(peer)) return;
        const code = object(toJsonRpcError(error).data).code ?? "MOBILE_INVALID_FRAME";
        peer.send(JSON.stringify({ t: "handshake_error", code }));
        this.disconnect(peer, code === "MOBILE_DEVICE_REVOKED" ? MOBILE_DEVICE_REVOKED_CLOSE : 1008);
      });
      return;
    }
    let plaintext: string;
    try { plaintext = peer.cipher.open(json(text) as MobileEncryptedFrame); }
    catch { this.disconnect(peer, 1008); return; }
    const message = json(plaintext);
    if (peer.reverseReady && !Object.hasOwn(object(message), "method")) {
      const response = responseSchema.safeParse(message);
      if (response.success) { peer.receiveResponse(response.data); return; }
    }
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) { this.disconnect(peer, 1008); return; }
    const { id, method, params = {} } = parsed.data;
    if (peer.inFlight >= MAX_PEER_INFLIGHT_RPCS) {
      this.sendError(peer, id, busy("Remote RPC concurrency limit reached."));
      return;
    }
    peer.inFlight++;
    void (async () => {
      try {
        const result = await this.rpc(peer, method, params);
        this.send(peer, { jsonrpc: "2.0", id, result: result ?? null }, true);
      } catch (error) {
        this.sendError(peer, id, error);
      } finally {
        peer.inFlight--;
        if (!this.peers.has(peer)) this.options.detachPeer?.({ connectionId: peer.connectionId });
      }
    })().catch(() => this.disconnect(peer, 1011));
  }

  private sendError(peer: LogicalPeer, id: string | number, error: unknown): void {
    this.send(peer, { jsonrpc: "2.0", id, error: toJsonRpcError(error) });
  }

  private async handshake(peer: LogicalPeer, raw: unknown) {
    if (!this.peers.has(peer) || !this.state.config.enabled || this.stopped) throw disabled();
    const parsed = clientHelloSchema.safeParse(raw);
    if (!parsed.success) throw invalidFrame();
    const hello: MobileClientHello = parsed.data;
    const { key, hostId } = await this.identity();
    const now = this.now();
    if (hello.hostId !== hostId || Math.abs(now - hello.ts) > 120_000 ||
        (peer.expectedDeviceId && hello.deviceId !== peer.expectedDeviceId)) throw invalidFrame();
    try {
      mobileBytes(hello.nonce, 16);
      if (mobileIdentityId("dev", hello.devicePub) !== hello.deviceId) throw invalidFrame();
    } catch { throw invalidFrame(); }
    if (!mobileVerify(hello.devicePub, mobileClientTranscript(hello), hello.sig)) throw invalidFrame();

    const record = this.state.devices.find(device => device.deviceId === hello.deviceId);
    if (hello.mode === "session" && (!record || record.deviceSigningPublicKey !== hello.devicePub)) throw revoked();
    if (hello.mode === "session" && (hello.pairingId !== undefined || hello.pairProof !== undefined)) throw invalidFrame();
    const nonceKey = hello.deviceId + ":" + hello.nonce;
    for (const [nonce, expires] of this.nonces) {
      if (expires <= now) this.nonces.delete(nonce);
    }
    if (this.nonces.has(nonceKey) || this.nonces.size >= 8192) throw invalidFrame();
    const pairing = hello.mode === "pair" ? this.pairing : undefined;
    if (hello.mode === "pair") {
      if (!pairing || pairing.id !== hello.pairingId || now > pairing.expiresAt || !mobilePairingProofMatches(pairing.secret, hello)) {
        throw pairingInvalid();
      }
      if (!record && this.state.devices.length >= maxDevices) {
        throw failedPrecondition("Remove an existing mobile device first.", { code: "MOBILE_DEVICE_LIMIT" });
      }
    }

    const ephemeral = generateMobileEphemeralKey();
    const server = signMobileServerHello(key, hello, { t: "server_hello", v: 1, ephPub: mobilePublicKey(ephemeral),
      nonce: randomBytes(16).toString("base64url"), hostAlias: this.state.config.hostAlias });
    let cipher: MobileFrameCipher | undefined;
    try {
      cipher = mobileSessionCipher("host", ephemeral, hello, server);
      const timestamp = new Date(now).toISOString();
      const updated = {
        deviceId: hello.deviceId, deviceName: hello.mode === "pair" ? hello.deviceName ?? "Mobile" : record!.deviceName,
        deviceSigningPublicKey: hello.devicePub, pairedAt: record?.pairedAt ?? timestamp, lastSeenAt: timestamp,
      };
      if (!this.peers.has(peer)) return;
      await this.save({ ...this.state, devices: [...this.state.devices.filter(device => device.deviceId !== hello.deviceId), updated] });
      if (hello.mode === "pair") this.pairing = undefined;
      this.nonces.set(nonceKey, now + 300_000);
      if (!this.peers.has(peer)) return;
      peer.deviceId = hello.deviceId;
      if (pairing?.allowMutual) peer.mutualEligibleUntil = this.now() + mutualEligibleMs;
      peer.cipher = cipher;
      cipher = undefined;
      clearTimeout(peer.timeout);
      if (!peer.send(JSON.stringify(server))) this.disconnect(peer, 1011);
    } finally { cipher?.destroy(); }
  }

  private async rpc(peer: LogicalPeer, method: string, params: Record<string, unknown>) {
    assertRemoteRuntimeAccess(this.state.config.allowSecretReveal, method, params);
    switch (method) {
      case "remote.pairing.mutualExchange":
        return this.exchangeMutual(peer, params);
      case "remote.session.info": {
        const { hostId } = await this.identity();
        const shellUiMountKey = await Promise.resolve().then(() => this.options.assets.manifest({ scope: "app" }))
          .then(manifest => manifest.mountKey).catch(() => null);
        return { protocolVersion: REMOTE_PROTOCOL_VERSION, hostId, hostAlias: this.state.config.hostAlias,
          version: this.options.version ?? "0", platform: process.platform, arch: process.arch, duplex: true, homeDir: homedir(),
          hikooHome: this.options.hikooHome, tier: peer.tier, endpoints: this.endpoints(),
          allowSecretReveal: this.state.config.allowSecretReveal, eventSeq: this.eventSeq,
          serverTime: new Date(this.now()).toISOString(), shellUiMountKey, remoteFeatures: [...REMOTE_SUPPORTED_FEATURES] } satisfies RemoteSessionInfo;
      }
      case "remote.events.subscribe": {
        const { afterEventSeq, duplex } = parseWithSchema(z.strictObject({ afterEventSeq: z.number().int().nonnegative().safe().optional(), duplex: z.literal(true).optional() }), params);
        peer.subscribed = true;
        if (duplex) {
          peer.reverseReady = true;
          this.reverseLinks.emit(peer.deviceId!);
        }
        if (afterEventSeq !== undefined) {
          const first = this.events[0]?.event.seq ?? this.eventSeq + 1;
          if (afterEventSeq < first - 1 || afterEventSeq > this.eventSeq) {
            this.sendEvent(peer, { topic: "throne.reconnected", payload: {}, seq: this.eventSeq });
          } else {
            for (const { event, deviceId } of this.events) {
              if (event.seq > afterEventSeq && (!deviceId || (peer.reverseReady && peer.deviceId === deviceId))) this.sendEvent(peer, event);
            }
          }
        }
        return { eventSeq: this.eventSeq };
      }
      case "remote.push.register":
      case "remote.push.unregister": {
        const entry = method === "remote.push.register" ? parseWithSchema(pushRegistration, params) : undefined;
        return this.queue.run(async () => {
          const id = peer.deviceId!;
          if (!this.peers.has(peer) || !this.state.devices.some(device => device.deviceId === id)) throw revoked();
          const push = { ...this.state.push };
          if (entry) push[id] = entry;
          else delete push[id];
          await this.save({ ...this.state, push });
          if (entry) this.sendRelay({ type: "register_push_device", deviceId: id, ...entry });
          else this.sendRelay({ type: "unregister_push_device", deviceId: id });
          return true;
        });
      }
      case "remote.assets.manifest":
        return this.options.assets.manifest(parseWithSchema(assetManifestRequest, params));
      case "remote.assets.readChunk":
        return this.options.assets.readChunk(parseWithSchema(assetChunkRequest, params));
      default:
        if ((method.startsWith("remote.workspace.") || method.startsWith("remote.member.")) && !peer.reverseReady)
          throw forbidden("Remote execution requires a connected hub.");
        return this.options.invoke(method, params, peer.connectionId, peer.deviceId!);
    }
  }

  private sendEvent(peer: LogicalPeer, event: RemoteEvent): void {
    this.send(peer, { jsonrpc: "2.0", method: "remote.event", params: event });
  }

  private send(peer: LogicalPeer, data: unknown, isResponse = false) {
    if (!peer.cipher || !this.peers.has(peer)) return;
    const plaintext = JSON.stringify(data);
    // Reserve the Relay envelope and JSON escaping for an encrypted frame.
    const maxBytes = REMOTE_MAX_FRAME_BYTES - (peer.tier === "relay" ? 256 : 0);
    if (peer.cipher.sealedLength(plaintext) > maxBytes) {
      if (isResponse) throw tooLarge();
      return;
    }
    if (!peer.send(JSON.stringify(peer.cipher.seal(plaintext)))) this.disconnect(peer, 1011);
  }

  private stopRelay() {
    const current = this.link;
    this.link = undefined;
    current?.abort.abort();
    current?.socket?.close(1001);
    for (const peer of this.relayPeers.values()) this.disconnect(peer);
    this.relayPeers.clear();
  }

  private syncRelay() {
    const { enabled, relayUrl } = this.state.config;
    if (enabled && relayUrl && this.link?.url === relayUrl) return;
    this.stopRelay();
    if (!enabled || !relayUrl || this.stopped) return;
    const link: RelayLink = { url: relayUrl, ready: false, abort: new AbortController() };
    this.link = link;
    let failures = 0;
    const connect = async () => {
      if (this.link !== link) return;
      try {
        const identity = await this.identity();
        const socket = await connectMobileWebSocket(endpointForRelay(link.url), REMOTE_MAX_FRAME_BYTES, link.abort.signal);
        if (this.link !== link) { socket.close(1001); return; }
        link.socket = socket;
        let registering = false;
        let pong: Buffer | undefined;
        let pongTimeout: NodeJS.Timeout | undefined;
        const registration = setTimeout(() => socket.close(1008), 5_000);
        registration.unref();
        const ping = setInterval(() => {
          pong = randomBytes(8);
          socket.ping(pong);
          pongTimeout = setTimeout(() => socket.close(1001), 10_000);
          pongTimeout.unref();
        }, 25_000);
        ping.unref();
        socket.onPong(bytes => {
          if (!pong?.equals(bytes)) return;
          pong = undefined;
          clearTimeout(pongTimeout);
        });
        socket.onClose(() => {
          clearTimeout(registration);
          clearTimeout(pongTimeout);
          clearInterval(ping);
          if (this.link !== link) return;
          link.ready = false;
          link.socket = undefined;
          for (const peer of this.relayPeers.values()) this.disconnect(peer);
          this.relayPeers.clear();
          retry();
        });
        socket.onMessage(text => {
          if (this.link !== link || link.socket !== socket) return;
          const data = object(json(text));
          if (!link.ready) {
            const { nonce, ts } = data;
            if (data.type === "relay_challenge" && !registering && typeof nonce === "string" &&
                typeof ts === "number" && Number.isSafeInteger(ts) && Math.abs(this.now() - ts) <= 120_000) {
              try { mobileBytes(nonce, 32); } catch { socket.close(1008); return; }
              registering = true;
              const { hostId, hostSigningPublicKey: hostPub, key } = identity;
              socket.send(JSON.stringify({ type: "host_register", hostId, hostPub, nonce, ts,
                sig: mobileSign(key, mobileRelayRegisterTranscript(hostId, nonce, ts)) }));
            } else if (registering && data.type === "host_registered" && data.hostId === identity.hostId) {
              clearTimeout(registration);
              link.ready = true;
              failures = 0;
              for (const [deviceId, entry] of Object.entries(this.state.push)) {
                this.sendRelay({ type: "register_push_device", deviceId, ...entry });
              }
            } else socket.close(1008);
            return;
          }
          this.relayFrame(data);
        });
      } catch { retry(); }
    };
    const retry = () => {
      if (this.link !== link) return;
      const delay = Math.min(30_000, 1_000 * 2 ** failures++);
      const timer = setTimeout(() => {
        link.abort.signal.removeEventListener("abort", cancel);
        void connect();
      }, delay + Math.random() * delay * 0.2);
      const cancel = () => clearTimeout(timer);
      link.abort.signal.addEventListener("abort", cancel, { once: true });
      timer.unref();
    };
    void connect();
  }

  private sendRelay(data: unknown) {
    return this.link?.ready === true && this.link.socket?.send(JSON.stringify(data)) === true;
  }

  private relayFrame(data: Record<string, unknown>) {
    const { type, sessionId, deviceId, frame } = data;
    if (typeof sessionId !== "string" || !MOBILE_SESSION_ID.test(sessionId) ||
        typeof deviceId !== "string" || !MOBILE_DEVICE_ID.test(deviceId)) return;
    const peer = this.relayPeers.get(sessionId);
    if (type === "peer_attached") {
      if (peer) return;
      if (this.peers.size >= maxPeers) {
        this.sendRelay({ type: "peer_detached", sessionId, deviceId, code: 1013 });
        return;
      }
      this.relayPeers.set(sessionId, this.newPeer("relay",
        frame => this.sendRelay({ type: "relay_envelope", sessionId, deviceId, frame }),
        code => {
          this.relayPeers.delete(sessionId);
          this.sendRelay({ type: "peer_detached", sessionId, deviceId, code });
        }, deviceId));
      return;
    }
    if (peer?.expectedDeviceId !== deviceId) return;
    if (type === "peer_detached") {
      this.relayPeers.delete(sessionId);
      this.disconnect(peer);
    } else if (type === "relay_envelope" && typeof frame === "string") {
      this.receive(peer, frame);
    }
  }
}
