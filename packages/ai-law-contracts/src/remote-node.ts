import type { SandboxPolicy } from "./sandbox.js";
import type { ExecutionPermissionMode } from "./harness.js";
import type { WorkspacePortRange, WorkspaceServiceSpec } from "./workspace-services.js";
import { isValidHikooId } from "./ids.js";

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_PEER_INFLIGHT_RPCS = 64;
export const REMOTE_ASSET_CHUNK_BYTES = 256 * 1024;
export const REMOTE_ENV_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;

// These identifiers are shared with clients using the original wire protocol.
export const MOBILE_PAIRING_TTL_MS = 180_000;
export const MOBILE_MUTUAL_OFFER_TTL_MS = 60_000;
export const MOBILE_DIRECT_PATH = "/hikoo/v1";
export const MOBILE_DEVICE_REVOKED_CLOSE = 4403;
export const MOBILE_WAKE_TOPIC = "hikoo.as-ai-has-written.mobile.wake";
export const MOBILE_HOST_ID = /^hk_host_[0-9a-f]{32}$/;
export const MOBILE_DEVICE_ID = /^hk_dev_[0-9a-f]{32}$/;
export const MOBILE_SESSION_ID = /^[0-9a-f]{32}$/;

export type ConnectionTier = "lan" | "private" | "relay";
export const REMOTE_NODES_CHANGED_EVENT = "core.remoteNodes.changed";
export const REMOTE_ENV_TASKS_CHANGED_EVENT = "core.remoteEnv.changed";
export const REMOTE_TARGETS_CHANGED_EVENT = "core.remoteTargets.changed";
export const REMOTE_EXECUTION_PHASE_EVENT = "core.remoteExecution.phase";
export const SHARED_NEW_REMOTE_FEATURES = ["async-job-v1", "asset-sync-v1", "generic-artifact-v1"] as const;
export const REMOTE_SUPPORTED_FEATURES = ["lanes-v1", "env-borrow-v1", "target-probes-v1", "device-lease-v1",
  ...SHARED_NEW_REMOTE_FEATURES] as const;
export type RemoteFeature = (typeof REMOTE_SUPPORTED_FEATURES)[number];

export const MOUNTED_TARGET_KINDS = ["android-device", "android-avd", "ios-simulator", "ios-device", "docker", "wsl", "gpu"] as const;
export type MountedTargetKind = (typeof MOUNTED_TARGET_KINDS)[number];

export function isRemoteCallerScopeId(value: string): boolean {
  return (value.startsWith("seat-") && isValidHikooId(value.slice(5))) || isValidHikooId(value);
}
export interface MountedTargetLeaseInfo {
  holderKey: string;
  hubHostId: string;
  workspaceId: string;
  memberId: string;
  mode: "task" | "seat";
  summary?: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface RemoteLeaseForceReleaseInput {
  deviceId: string;
  expectedHolderKey?: string;
  expectedAcquiredAt?: string;
}

export interface RemoteLeaseForceReleaseResult { released: boolean; stale?: boolean }

export interface MountedTargetEnvironment {
  id: string;
  kind: MountedTargetKind;
  name: string;
  state: "online" | "booted" | "available" | "offline" | "unauthorized";
  exclusive: boolean;
  details?: Record<string, string>;
  redlineNote?: string;
  lease?: MountedTargetLeaseInfo;
}

export type RemoteExecutionPhase = "syncing-code" | "preparing-env" | "waiting-device-lease" | "executing" | "collecting-output";
export interface RemoteEnvTaskSummary {
  runId: string;
  hubHostId: string;
  hubAlias?: string;
  workspaceId: string;
  workspaceName?: string;
  memberId: string;
  memberName?: string;
  command: string;
  startedAt: string;
  deviceIds?: string[];
}

export const REMOTE_ASYNC_JOB_DEFAULT_TIMEOUT_MS = 14_400_000;
export const REMOTE_ASYNC_JOB_MAX_TIMEOUT_MS = 86_400_000;
export const REMOTE_ASYNC_JOB_MAX_LOG_READ_BYTES = 256 * 1024;

export type RemoteAsyncJobExecState = "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted_by_reboot";
export type RemoteAsyncJobDeliveryState = "waiting_exec" | "pending_collect" | "collect_failed" | "acknowledged" | "discarded" | "expired";

export interface RemoteAsyncJobSummary {
  jobId: string;
  hubHostId: string;
  hubAlias?: string;
  workspaceId: string;
  workspaceName?: string;
  memberId: string;
  memberName?: string;
  callerScope: string;
  command: string;
  deviceIds?: string[];
  execState: RemoteAsyncJobExecState;
  deliveryState: RemoteAsyncJobDeliveryState;
  exitCode?: number | null;
  startedAt: string;
  finishedAt?: string;
  deadlineAt: string;
  retainUntil?: string;
}

export interface RemoteEnvCommandResult {
  runId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  interrupted: boolean;
  targets: MountedTargetEnvironment[];
}

export interface RemoteSandboxStatus { supported: boolean; backend?: string; reason?: string }
export interface RemoteTargetsListResult {
  targets: MountedTargetEnvironment[];
  probedAt: string;
  sandbox: RemoteSandboxStatus;
}

export interface RemoteNodeHarnessSummary {
  id: string;
  name: string;
  targets: { targetId: string; displayName: string; available: boolean }[];
}

export interface RemoteNodeIdentitySummary {
  id: string;
  name: string;
  harnessId?: string;
  targetId?: string;
  avatar?: string;
  available: boolean;
  default?: boolean;
}

export interface NodeCapabilitiesProfile {
  os: string;
  arch: string;
  platformTag: string;
  osRelease: string;
  harnesses: RemoteNodeHarnessSummary[];
  identities: RemoteNodeIdentitySummary[];
  toolTags: string[];
  customTags?: string[];
  targets?: MountedTargetEnvironment[];
  sandbox?: RemoteSandboxStatus;
  envBorrow?: { enabled: boolean; activeCount?: number };
  remoteFeatures?: string[];
  daemonVersion?: string;
  probedAt?: string;
}

export interface PairedRemoteNodeSnapshot {
  hostId: string;
  hostAlias: string;
  connectionStatus: "connected" | "probing" | "offline" | "revoked";
  tier?: ConnectionTier;
  capabilities?: NodeCapabilitiesProfile;
  pairedAt: string;
  lastOnlineAt?: string;
  errorCode?: string;
  remoteVersion?: string;
  localVersion?: string;
}

export interface RepoBaselinePin {
  repoId: string;
  relativePath: string;
  branch: string;
  hubHeadOid: string;
  dispatchBaseOid: string;
  isDirtySnapshot: boolean;
  hubDiverged?: boolean;
  deliveredHubOid?: string;
  integratedHubOid?: string;
}

export interface DispatchBaselineManifest {
  workspaceId: string;
  memberId: string;
  dispatchId: string;
  repos: RepoBaselinePin[];
}

type RemoteToolSelection = { id: string; kind: "skill" | "mcp" | "combination"; version?: string };

export interface RemoteLaneMount {
  id: string;
  branch: string;
  mode: "lane-writer" | "lane-mirror" | "legacy-seat";
  targetEnvIds?: string[];
}

export interface RemoteExecutionContext {
  workspaceId: string;
  workspaceName: string;
  leaseId: string;
  adoptLease?: boolean;
  lane?: RemoteLaneMount;
  member: {
    id: string;
    name: string;
    role: string;
    identity?: string;
    harness?: string;
    cwd?: string;
    instructions?: string;
    tools?: RemoteToolSelection[];
    permissionMode?: ExecutionPermissionMode;
    fallbackOrigin?: { identity?: string; harness?: string };
  };
  repos: { id: string; relativePath: string; defaultBranch?: string }[];
  sandbox?: SandboxPolicy;
  portRange?: WorkspacePortRange;
  services?: WorkspaceServiceSpec[];
  sharedTools?: RemoteToolSelection[];
  rules: string;
}

export interface HostEndpointCandidates {
  lan: string[];
  privateNet: string[];
  relayUrl?: string;
}

export interface BoundHostProfile {
  hostId: string;
  hostAlias: string;
  hostSigningPublicKey: string;
  deviceId: string;
  endpoints: HostEndpointCandidates;
  pairedAt: string;
  lastOnlineAt?: string;
  lastActiveTier?: ConnectionTier;
}

export interface MobilePairingPayloadV1 {
  v: 1;
  hid: string;
  alias: string;
  hpub: string;
  pid: string;
  tok: string;
  exp: number;
  lan: string[];
  vpn: string[];
  relay?: string;
  mutual?: boolean;
}

export interface MutualPairingOffer {
  hostId: string;
  hostAlias: string;
  hostPub: string;
  endpoints: HostEndpointCandidates;
  nonce: string;
  ts: number;
  hostSig: string;
}

export interface MutualPairingAccept {
  deviceId: string;
  devicePub: string;
  deviceName: string;
  ts: number;
  hostSig: string;
  deviceSig: string;
}

export interface MutualPairingResult {
  requested: boolean;
  completed: boolean;
  errorCode?: string;
}

export const REMOTE_MUTUAL_PAIRED_EVENT = "remote.mutual.paired";

export function isLocalRemotePairingMethod(method: string): boolean {
  return method.startsWith("remote.client.") ||
    method === "remote.pairing.prepareMutual" || method === "remote.pairing.commitMutual";
}

export function isLocalRemotePoolMethod(method: string): boolean {
  return method === "remote.nodes.upsert" || method === "remote.nodes.importLegacy";
}

export interface RemotePairingResult {
  code: string;
  qrSvg: string;
  expiresAt: number;
}

export interface AuthorizedAssetMountSpec {
  hostPath: string;
  mode: "ro" | "rw";
}

export interface RemoteGatewayConfig {
  enabled: boolean;
  hostAlias: string;
  listenHost: "0.0.0.0" | "127.0.0.1";
  port?: number;
  privateNet: string[];
  relayUrl?: string;
  allowSecretReveal: boolean;
  customTags?: string[];
  allowEnvBorrow?: boolean;
  storageRoot?: string;
  deviceNotes?: Record<string, string>;
  authorizedAssetMounts?: Record<string, AuthorizedAssetMountSpec>;
}

export type RemoteGatewayConfigPatch = Partial<Omit<RemoteGatewayConfig, "port" | "relayUrl" | "storageRoot" | "deviceNotes" | "authorizedAssetMounts">> & {
  port?: number | null;
  relayUrl?: string | null;
  storageRoot?: string | null;
  deviceNotes?: Record<string, string | null>;
  authorizedAssetMounts?: Record<string, AuthorizedAssetMountSpec | null>;
};

export interface RemoteGatewayStatus extends RemoteGatewayConfig {
  hostId: string;
  hostSigningPublicKey: string;
  endpoints: HostEndpointCandidates;
  relayState: "unconfigured" | "disabled" | "reconnecting" | "connected";
  mdnsActive: boolean;
  readonly osSandboxSupported: boolean;
  readonly osSandboxReason?: string;
  readonly resolvedStorageRoot?: string;
}

export interface RemoteDeviceRecord {
  deviceId: string;
  deviceName: string;
  deviceSigningPublicKey: string;
  pairedAt: string;
  lastSeenAt: string;
}

export interface RemoteDeviceStatus extends RemoteDeviceRecord {
  activeTier?: ConnectionTier;
}

export interface MobileClientHello {
  t: "client_hello";
  v: 1;
  mode: "pair" | "session";
  hostId: string;
  deviceId: string;
  deviceName?: string;
  devicePub: string;
  ephPub: string;
  nonce: string;
  ts: number;
  pairingId?: string;
  pairProof?: string;
  sig: string;
}

export interface MobileServerHello {
  t: "server_hello";
  v: 1;
  ephPub: string;
  nonce: string;
  hostAlias: string;
  sig: string;
}

export interface MobileEncryptedFrame {
  t: "enc";
  seq: number;
  ct: string;
}

export function mobileClientTranscript(hello: Omit<MobileClientHello, "sig">): string {
  return ["hikoo-mobile-v1:client_hello", hello.mode, hello.hostId, hello.deviceId,
    hello.devicePub, hello.ephPub, hello.nonce, hello.ts, hello.pairingId ?? ""].join("\n");
}

export function mobileServerTranscript(client: MobileClientHello, server: Omit<MobileServerHello, "sig">): string {
  return ["hikoo-mobile-v1:server_hello", client.hostId, client.deviceId, client.ephPub,
    server.ephPub, client.nonce, server.nonce].join("\n");
}

export interface RemoteSessionInfo {
  protocolVersion: typeof REMOTE_PROTOCOL_VERSION;
  hostId: string;
  hostAlias: string;
  version: string;
  platform: string;
  arch?: string;
  duplex?: true;
  homeDir: string;
  hikooHome: string;
  tier: ConnectionTier;
  endpoints: HostEndpointCandidates;
  allowSecretReveal: boolean;
  eventSeq: number;
  serverTime: string;
  shellUiMountKey: string | null;
  remoteFeatures?: string[];
}

export interface RemoteEvent {
  seq: number;
  topic: string;
  payload: unknown;
  owner?: string;
  terminalWebContentsId?: number;
}

export type RemoteAssetManifestRequest = { scope: "app" } | { scope: "plugin"; pluginId: string };

export interface RemoteAssetFile {
  path: string;
  size: number;
  sha256: string;
  mimeType: string;
}

export type RemoteAssetManifest = RemoteAssetManifestRequest & {
  mountKey: string;
  entryPath: string;
  files: RemoteAssetFile[];
};

export type RemoteAssetEncoding = "gzip" | "identity";

export type RemoteAssetReadChunkRequest = (RemoteAssetManifestRequest | { scope: "avatars" }) & {
  mountKey?: string;
  path: string;
  offset: number;
  maxBytes?: number;
  acceptEncoding?: RemoteAssetEncoding;
};

export interface RemoteAssetChunk {
  dataB64: string;
  encoding: RemoteAssetEncoding;
  mimeType: string;
  offset: number;
  byteLength: number;
  totalBytes: number;
  sha256: string;
  eof: boolean;
}

export const PUSH_EVENT_KINDS = ["approval.pending", "group.escalated", "secretary.replied"] as const;
export type PushEventKind = (typeof PUSH_EVENT_KINDS)[number];

export interface MobileWakeEvent {
  eventKind: PushEventKind;
  rawDedupId: string;
  urgency: "high" | "normal";
}

export interface RedactedPushWakePayload {
  v: 1;
  eventKind: PushEventKind;
  hostId: string;
  hostAlias: string;
  dedupKey: string;
  occurredAt: string;
  urgency: "high" | "normal";
}

export interface RemotePushRegistration {
  platform: "ios" | "android" | "web";
  pushToken: string;
  locale: "zh-CN" | "en";
}

export const RUNTIME_ACTIVITY_CHANGED_EVENT = "core.activity.changed";

export interface RuntimeActivityStatus {
  hasActiveWork: boolean;
  activeSessions: number;
  updatedAt: string;
}

export const PLAINTEXT_SECRET_READ_METHODS: ReadonlySet<string> = new Set([
  "secrets.readOwn",
  "mcp.secrets.read",
  "ui.mcp.secrets.read",
  "network.nodes.revealSecret",
  "gateway.network.nodes.revealSecret",
  "gateway.readAuthorized",
]);

export function isPlaintextSecretReadMethod(method: string): boolean {
  return PLAINTEXT_SECRET_READ_METHODS.has(method) ||
    method.endsWith(".secret.reveal") || method.endsWith(".revealSecret");
}
