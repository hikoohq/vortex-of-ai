import { invalidArgument } from "./errors.js";
import type { CoreIdentityRef } from "./identities.js";
import type { HarnessQuotaUpdate } from "./quota.js";
import { HOST_MCP_BY_SCOPE } from "./rpc.js";
import type { SecretValue } from "./secrets.js";
import type { HarnessTuiConnection, TuiTakeoverMode } from "./terminal.js";

export const HARNESS_ADAPTER_CAPABILITY = "harness.adapter" as const;

export const DESKTOP_APPROVAL_STALL_CODE = "DESKTOP_APPROVAL_STALL" as const;
export const DESKTOP_STALL_DEFAULT_MS = 45_000 as const;

export const DESKTOP_APPROVAL_SOFT_CONSTRAINT =
  "【桌面审批与沙箱约束】当前会话由 Hikoo 远程托管，用户可能无法及时看到宿主桌面窗口弹出的本机命令或权限审批弹窗。" +
  "如遇沙箱限制、高风险命令或需要人工确认的操作，请优先在对话中简明说明阻塞原因与所需权限，或通过已挂载的 Hikoo MCP 工具汇报，避免盲目触发会阻塞等待的原生审批弹窗。";

export function appendDesktopSoftConstraint(systemPrompt?: string): string {
  const existing = systemPrompt?.trim();
  if (!existing) return DESKTOP_APPROVAL_SOFT_CONSTRAINT;
  if (existing.includes(DESKTOP_APPROVAL_SOFT_CONSTRAINT)) return existing;
  return `${existing}\n\n${DESKTOP_APPROVAL_SOFT_CONSTRAINT}`;
}

export function formatDesktopStallNotice(): string {
  return "桌面端长时间无新输出，可能弹出了本机确认或审批窗口，请前往桌面端处理。";
}

export type HarnessTargetKind = "cli" | "desktop";

export const EXECUTION_PERMISSION_MODES = ["inherit", "read-only", "edits", "full-access"] as const;
export type ExecutionPermissionMode = (typeof EXECUTION_PERMISSION_MODES)[number];
export function isExecutionPermissionMode(value: unknown): value is ExecutionPermissionMode {
  return EXECUTION_PERMISSION_MODES.some(mode => mode === value);
}

export type GatewayProtocol = "openai-chat" | "openai-responses" | "anthropic-messages";

export interface HarnessSubscriptionProfile {
  readonly issuer: string;
  readonly baseUrl: string;
  readonly protocols: readonly GatewayProtocol[];
  readonly scopes: readonly string[];
  readonly requiredScopes?: readonly string[];
  readonly resource?: string;
  readonly dynamicClientId: string;
  readonly clientName: string;
  readonly supportsQuota: boolean;
}

export interface HarnessNativeCommand {
  name: string;
  description?: string;
  argHint?: string;
  dispatch: "prompt" | "rpc";
  source?: "builtin" | "project" | "skill";
}

export type HarnessReleaseTier = "ga" | "beta" | "launcher-only";
export type HarnessQuotaMode = "offline" | "manual-online";
export type HarnessQuotaBucketMode = "shared" | "model-family";

export interface HarnessDefaults {
  defaultModel?: string;
  defaultReasoningEffort?: string;
}

export interface HarnessCapabilities {
  nativeCommands?: readonly HarnessNativeCommand[];
  /** Honest public release tier presented in capability matrices and detail views. */
  releaseTier?: HarnessReleaseTier;
  /** Distinguishes true local offline quota from explicit manual online CLI queries. */
  quotaMode?: HarnessQuotaMode;
  /** Native quota is shared unless the adapter declares model-family buckets. */
  quotaBuckets?: HarnessQuotaBucketMode;
  /** Can dispatch prompts without observing the native turn result. */
  dispatchOnly?: boolean;
  reasoningEfforts?: readonly string[];
  permissionModes?: readonly Exclude<ExecutionPermissionMode, "inherit">[];
  /** Can omit built-in tools and discoverable user extensions from a native session. */
  toolFreeSessions?: boolean;
  detect: boolean;
  launch: boolean;
  resume: boolean;
  interrupt: boolean;
  history: boolean;
  archiveSession?: boolean;
  mcp: boolean;
  skills: boolean;
  skillInjection?: "native-directory" | "prompt";
  externalKeyConfig?: "workbuddy-models-json" | "codebuddy-models-json" | "manual-in-app" | "qoder-pty-wizard" | "trae-desktop-wizard";
  modelOverride: boolean;
  /** Supports configuring the model's context window at session launch. */
  contextWindowOverride?: boolean;
  isolatedProfile: boolean;
  steer?: boolean;
  openDesktop?: boolean;
  openDesktopPlatforms?: readonly string[];
  appBundleEntries?: readonly string[];
  /** Supports opening a specific directory. Defaults to openDesktop. */
  openDesktopDirectory?: boolean;
  /** Supports interactive CLI TUI launch via prepareTuiLaunch. Defaults to false. */
  openTui?: boolean;
  /** Supports interactive CLI TUI resume. Requires openTui and defaults to false. */
  tuiResume?: boolean;
  recoveryActions?: readonly HarnessRecoveryAction[];
  supportedModelProtocols?: GatewayProtocol[];
  /** Supports a workspace-confined, non-interactive assessment session. */
  assessmentWorkspace?: boolean;
  /** Supports workspace sandbox launch isolation. */
  workspaceSandboxLaunch?: boolean;
  identityLogin?: boolean;
  /** Selectable managed login methods, with the recommended method first. */
  authMethods?: readonly HarnessAuthFlowKind[];
  subscriptionOAuth?: boolean;
}

export type HarnessInstallationCapabilityOverride = Partial<Pick<HarnessCapabilities,
  "openTui" | "tuiResume" | "openDesktop" | "openDesktopDirectory" | "supportedModelProtocols" | "identityLogin" | "permissionModes">>;

export function mergeHarnessCapabilities<T extends Partial<HarnessCapabilities>>(
  base: T, override?: HarnessInstallationCapabilityOverride | null,
): T {
  const capabilities = { ...base };
  if (override) {
    for (const key of ["openTui", "tuiResume", "openDesktop", "identityLogin"] as const) {
      if (typeof override[key] === "boolean") capabilities[key] = base[key] === true && override[key];
    }
    if (typeof override.openDesktopDirectory === "boolean")
      capabilities.openDesktopDirectory = base.openDesktop === true && base.openDesktopDirectory !== false && override.openDesktopDirectory;
    const protocols = override.supportedModelProtocols;
    if (Array.isArray(protocols))
      capabilities.supportedModelProtocols = (base.supportedModelProtocols ?? []).filter(protocol => protocols.includes(protocol));
    const permissionModes = override.permissionModes;
    if (Array.isArray(permissionModes) && Array.isArray(base.permissionModes))
      capabilities.permissionModes = base.permissionModes.filter(mode => permissionModes.includes(mode));
  }
  if (capabilities.openTui === false) capabilities.tuiResume = false;
  if (capabilities.openDesktop === false) capabilities.openDesktopDirectory = false;
  return capabilities;
}

export interface HarnessInstallation {
  targetId: string;
  displayName: string;
  kind: HarnessTargetKind;
  entryPath: string;
  version: string | null;
  available: boolean;
  configDir?: string | null;
  capabilities?: HarnessInstallationCapabilityOverride;
  reason?: string;
}

export interface HarnessSkillMaterial {
  name: string;
  dirPath: string;
  entryFile?: string;
  version?: string;
  description?: string;
}

export type HarnessMcpServer =
  | {
      name: string;
      transport: "stdio";
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, SecretValue>;
    }
  | {
      name: string;
      transport: "http" | "sse";
      url: string;
      headers?: Record<string, SecretValue>;
    };

export interface HarnessEnvironmentSpec {
  /** Other sessions may use this profile. Do not install per-session instructions at fixed paths. */
  sharedProfile?: boolean;
  accountDir?: string;
  /** Paths relative to accountDir that the sandboxed harness may rewrite in place (shared credentials). */
  accountWritableFiles?: readonly string[];
  homeDir?: string;
  configDir?: string;
  dataDir?: string;
  stateDir?: string;
  cacheDir?: string;
  tempDir?: string;
  env?: Record<string, string>;
}

export interface HarnessLocationOptions {
  installation: HarnessInstallation;
  harnessDir?: string;
  isolatedConfig?: boolean;
  identityProfileDir?: string;
  nativeExtensions?: boolean;
}
export interface HarnessLocation { environment: HarnessEnvironmentSpec; nativeDir: string }
export interface HarnessLoginShareOptions {
  nativeDir: string;
  harnessDir: string;
  identityProfileDir?: string;
  installation?: HarnessInstallation;
  isolatedConfig?: boolean;
  nativeExtensions?: boolean;
}
export interface NativeSkillAsset { name: string; sourcePath: string; origin?: "native" | "plugin" }
export interface NativeMcpAsset { name: string; sourcePath: string; config: Record<string, unknown> }
export interface NativePluginAsset { name: string; sourcePath: string; scope: "native-only" }
export interface HarnessNativeAssets {
  skills: NativeSkillAsset[]; mcps: NativeMcpAsset[]; plugins: NativePluginAsset[]; warnings?: string[];
  /** Resolved MCP sources whose contents could not be read or parsed this scan. */
  unreadableMcpSources?: string[];
}
export interface HarnessDiscoverNativeAssetsOptions { harnessId: string; entryPath: string }
export interface HarnessNativeLinkView {
  kind: "skill" | "mcp";
  id: string;
  name: string;
  harnessId: string;
  targetId: string;
  displayName: string;
  sourcePath: string;
  origin?: "native" | "plugin";
  linked: boolean;
}
export interface HarnessNativeAssetsResult {
  id: string;
  targetId: string;
  supported: boolean;
  nativeExtensions: boolean;
  shareNativeAssets: boolean;
  isolatedProfile: boolean;
  skills: HarnessNativeLinkView[];
  mcps: HarnessNativeLinkView[];
  plugins: NativePluginAsset[];
  warnings: string[];
  nativeSummary?: { skills: number; mcps: number; plugins: number; syncedAt?: string };
}
export interface HarnessLoginStatusOptions {
  installation?: HarnessInstallation;
  environment: HarnessEnvironmentSpec;
  /** When opening a session, check the model the caller actually selected. */
  model?: string;
}
export interface HarnessLoginStatus {
  state: "logged-in" | "logged-out" | "unknown";
  accountLabel?: string;
  accountFingerprint?: string;
  method?: HarnessAuthFlowKind;
}

export const HARNESS_AUTH_FLOW_KINDS = ["browser", "device-code", "terminal"] as const;
export type HarnessAuthFlowKind = (typeof HARNESS_AUTH_FLOW_KINDS)[number];
export function isHarnessAuthFlowKind(value: unknown): value is HarnessAuthFlowKind {
  return HARNESS_AUTH_FLOW_KINDS.some(kind => kind === value);
}

export type HarnessAuthState = "logged-in" | "logged-out" | "unknown" | "unsupported";

export interface HarnessAuthStartOptions {
  installation: HarnessInstallation;
  environment: HarnessEnvironmentSpec;
  browserLauncherPath?: string;
  method?: HarnessAuthFlowKind;
  /** @deprecated Compatibility preference for adapters that do not read method. */
  preferDeviceCode?: boolean;
}

export interface HarnessAuthStartResult {
  flowId: string;
  kind: HarnessAuthFlowKind;
  terminalArgs?: string[];
  verificationUri?: string;
  userCode?: string;
  expiresInSec?: number;
  authUrl?: string;
}

export interface HarnessAuthCancelOptions {
  flowId: string;
}

export interface HarnessAuthLogoutOptions {
  installation?: HarnessInstallation;
  environment: HarnessEnvironmentSpec;
}

export interface HarnessAuthEvent {
  flowId: string;
  state: "completed" | "failed" | "cancelled";
  reason?: string;
}

export interface HarnessModelEndpoint {
  providerId?: string;
  protocol?: GatewayProtocol;
  baseUrl: string;
  apiKey: string;
  defaultModelId?: string;
  /** Catalog ID selected before an external alias was mapped to its request name. */
  selectedModelId?: string;
  models?: Array<{ id: string; requestModel?: string; contextLength?: number; maxOutputTokens?: number }>;
}

export interface HarnessSessionOptions {
  /** Omit native tools and automatic extension discovery for this session. */
  omitTools?: boolean;
  entryPath: string;
  cwd: string;
  extraDirs?: string[];
  action: "new" | "resume";
  nativeSessionId?: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  contextWindowTokens?: number;
  permissionMode?: ExecutionPermissionMode;
  systemPrompt?: string;
  skills?: HarnessSkillMaterial[];
  mcpServers?: HarnessMcpServer[];
  environment?: HarnessEnvironmentSpec;
  modelEndpoint?: HarnessModelEndpoint;
  timeoutMs?: number;
  assessmentWorkspace?: true;
}

export interface HarnessTuiPrepareOptions {
  /** Host-prepared launch options, including the confirmed entry path and working directory. */
  options: HarnessSessionOptions;
  connection?: HarnessTuiConnection | null;
  /** Request a launch-specific probe for a fresh embedded workbench session. */
  discoverNativeSession?: boolean;
  /** Whether the host will wrap the launch in a write-boundary sandbox. */
  outerWriteBoundary?: boolean;
  /** Host-validated directory for temporary launch materials. */
  sandboxTempRoot?: string;
}

/** JSON-serializable launch details returned across the adapter RPC boundary. */
export interface HarnessTuiPrepareResult {
  /** Defaults to options.entryPath. Any supplied path must resolve to the same entry. */
  command?: string;
  args: string[];
  /** Defaults to the resolved options.cwd. Any supplied path must resolve to the same directory. */
  cwd?: string;
  /** Isolated child environment. The host strips HIKOO_SANDBOX_* before spawning. */
  env: Record<string, string>;
  mode: TuiTakeoverMode;
  nativeSessionId?: string;
  canDiscoverNativeSession?: true;
  /** Opaque handle for releasing adapter-owned resources. */
  cleanupToken?: string;
}

export interface HarnessTuiPreparedLaunch extends Omit<HarnessTuiPrepareResult, "cleanupToken" | "canDiscoverNativeSession"> {
  /** One non-waiting lookup, scoped to this launch. */
  discoverNativeSession?: () => Promise<string | undefined>;
  cleanup?: () => Promise<void>;
}

export interface HarnessTuiCleanupOptions {
  token: string;
}

export interface HarnessTuiCleanupResult {
  cleaned: boolean;
}

export type HarnessMessagePart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool";
      callId?: string;
      name: string;
      title?: string;
      status?: "pending" | "running" | "completed" | "error";
      input?: string;
      output?: string;
    }
  | { type: "file"; filename?: string; mimeType?: string }
  | { type: "patch"; files: string[] }
  | { type: "notice"; text: string; level?: "info" | "warn" | "error"; code?: string };

export interface HarnessMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt?: string;
  modelId?: string;
  /** Model confirmed by the provider for this turn. Absent when no native evidence is available. */
  observedModel?: string;
  parts: HarnessMessagePart[];
}

export type HarnessSessionState =
  | "starting"
  | "running"
  | "idle"
  | "unknown"
  | "exited"
  | "error";

export interface HarnessSessionMetrics {
  model?: string;
  tokensPerSec?: number;
  speedBasis?: "stream" | "turn";
  contextUsedTokens?: number;
  contextWindowTokens?: number;
  contextPercent?: number;
  updatedAt?: string;
}

export interface HarnessSessionStatus {
  availableCommands?: readonly HarnessNativeCommand[];
  state: HarnessSessionState;
  nativeSessionId: string | null;
  reason?: string;
  metrics?: HarnessSessionMetrics;
}

export type HarnessTurnEvent =
  | { type: "commands"; commands: readonly HarnessNativeCommand[] }
  | { type: "turn-started"; messageId: string }
  | { type: "text-delta"; messageId: string; delta: string }
  | { type: "reasoning-delta"; messageId: string; delta: string }
  | {
      type: "tool-update";
      messageId: string;
      callId?: string;
      name: string;
      status: "pending" | "running" | "completed" | "error";
      title?: string;
      input?: string;
      output?: string;
    }
  | {
      type: "notice";
      messageId?: string;
      text: string;
      level?: "info" | "warn" | "error";
      code?: string;
    }
  | { type: "metrics"; messageId?: string; metrics: HarnessSessionMetrics; resetContext?: boolean }
  | {
      type: "async-reply";
      replyId: string;
      /** Message IDs of the turns that started the background work. */
      originMessageIds?: string[];
      text: string;
      servedModel?: string;
      observedModel?: string;
      metrics?: HarnessSessionMetrics;
      turnUsage?: HarnessTurnUsage;
    }
  | { type: "turn-completed"; result: HarnessTurnResult }
  | {
      type: "turn-failed";
      stopReason?: HarnessTurnResult["stopReason"];
      messageId: string;
      error: string;
      nativeSessionId?: string;
      nativeTurnId?: string;
      servedModel?: string;
      turnUsage?: HarnessTurnUsage;
    }
  | { type: "session-closed"; reason?: string };

export interface HarnessQuotaEvent { type: "quota"; quota: HarnessQuotaUpdate; }

export interface HarnessTurnUsage {
  source: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
  /** Native estimate for this turn's completed messages. IDs identify the counted evidence. */
  estimatedCost?: { amount: number; currency: string; source: string; responseIds: string[] };
  responseIds?: string[];
}

export interface HarnessTurnToolCall {
  callId: string;
  name: string;
  status: "completed" | "error";
  sourceLine?: number;
  outputLine?: number;
}

export interface HarnessTurnResult {
  messageId: string;
  nativeSessionId: string;
  nativeTurnId?: string;
  nativeReasoningEffort?: { value: string; source: string; sourceLine?: number };
  accepted: boolean;
  complete: boolean;
  stopReason?: "max_tokens" | "max_turn_requests";
  text?: string;
  servedModel?: string;
  /** Model confirmed by the provider for this turn. Absent when no native evidence is available. */
  observedModel?: string;
  error?: string;
  messages?: HarnessMessage[];
  metrics?: HarnessSessionMetrics;
  turnUsage?: HarnessTurnUsage;
  toolObservable?: boolean;
  toolCalls?: HarnessTurnToolCall[];
}

export const CHAT_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ChatImageMimeType = typeof CHAT_IMAGE_MIME_TYPES[number];

/** Image metadata for chat storage and clients. */
export interface ChatImageAttachment {
  id: string;
  mimeType: ChatImageMimeType;
  bytes: number;
  width?: number;
  height?: number;
  name?: string;
}

/** Path resolved by the host before handing an image to a Harness. */
export interface HarnessImageAttachment {
  path: string;
  mimeType: ChatImageMimeType;
  bytes?: number;
  name?: string;
}

export interface HarnessSendOptions {
  messageId?: string;
  signal?: AbortSignal;
  attachments?: HarnessImageAttachment[];
  /** The prompt carries an explicit native slash command. */
  nativeCommand?: boolean;
}

export type HarnessSteerOptions = HarnessSendOptions;

export const HARNESS_STEER_REASONS = {
  TURN_ENDED: "STEER_TURN_ENDED",
  STATE_UNKNOWN: "STEER_STATE_UNKNOWN",
  UNVERIFIED: "STEER_UNVERIFIED",
  BRIDGE_UNCONFIRMED: "STEER_BRIDGE_UNCONFIRMED",
} as const;

export type HarnessSteerResult =
  | { accepted: true; mode: "native"; turnId?: string }
  | { accepted: true; mode: "queued" }
  | { accepted: false; outcome: "not-sent"; reason: string }
  | { accepted: false; outcome: "unverified"; reason: string };

export interface HarnessOpenDesktopOptions {
  installation: HarnessInstallation;
  cwd: string;
  /** Whether to open the working directory instead of the application's main window. */
  openDirectory?: boolean;
  environment?: HarnessEnvironmentSpec;
  nativeExtensions?: boolean;
}

export interface HarnessOpenDesktopResult {
  opened: boolean;
  /** Whether an explicitly requested working directory was applied. */
  directoryApplied?: boolean;
}

export type HarnessRecoveryAction = "reload-mcp" | "reopen-desktop";

export type HostMcpChannelName = import("./rpc.js").HostMcpName;
export interface BuiltinMcpToolInfo {
  name: string;
  description: string;
  readOnly?: boolean;
}

export interface BuiltinMcpServerInfo {
  name: HostMcpChannelName;
  scope: keyof typeof HOST_MCP_BY_SCOPE;
  providerPluginId: string;
  providerVersion: string;
  tools: BuiltinMcpToolInfo[];
}

export interface BuiltinMcpListResult {
  items: BuiltinMcpServerInfo[];
}

export type HostMcpCatalogChannel = { tools: unknown[]; fingerprint: string; count: number };
export type HostMcpCatalog = {
  providerPluginId: string;
  providerVersion: string;
  channels: Partial<Record<HostMcpChannelName, HostMcpCatalogChannel>>;
};

export function builtinMcpList({ channels, providerPluginId, providerVersion }: HostMcpCatalog): BuiltinMcpListResult {
  const scopes = Object.keys(HOST_MCP_BY_SCOPE) as BuiltinMcpServerInfo["scope"][];
  return { items: scopes.flatMap(scope => {
    const name = HOST_MCP_BY_SCOPE[scope], channel = channels[name];
    if (!channel) return [];
    const tools = channel.tools.flatMap((tool): BuiltinMcpToolInfo[] => {
      if (!tool || typeof tool !== "object") return [];
      const { name, description, annotations } = tool as {
        name?: unknown; description?: unknown; annotations?: { readOnlyHint?: unknown };
      };
      if (typeof name !== "string" || typeof description !== "string") return [];
      const readOnly = annotations?.readOnlyHint;
      return [{ name, description, ...(typeof readOnly === "boolean" && { readOnly }) }];
    });
    return [{ name, scope, providerPluginId, providerVersion, tools }];
  }) };
}
export type HostMcpSyncResult = {
  targetId: string;
  adapterVersion?: string;
  updatedChannels: HostMcpChannelName[];
  hostReloadRequired: boolean;
  reason?: string;
  suggestedAction?: HarnessRecoveryAction;
  cachedCounts?: Partial<Record<HostMcpChannelName, number>>;
};
export type HostMcpStaleStatus = {
  targetId: string;
  displayName?: string;
  stale: boolean;
  reason?: string;
  providerPluginId?: string;
  providerVersion?: string;
  adapterVersion?: string;
  connectedAdapterVersion?: string;
  cachedCounts?: Partial<Record<HostMcpChannelName, number>>;
  liveCounts?: Partial<Record<HostMcpChannelName, number>>;
  suggestedAction?: HarnessRecoveryAction;
};

export interface HarnessRecoverOptions {
  action: HarnessRecoveryAction;
  installation: HarnessInstallation;
  cwd: string;
  environment?: HarnessEnvironmentSpec;
}

export interface HarnessRecoverResult {
  recovered: boolean;
  action: HarnessRecoveryAction;
  reason?: string;
  suggestedAction?: HarnessRecoveryAction;
}

export interface HarnessHistoryOptions {
  limit?: number;
  beforeId?: string;
}

export interface SessionsHistoryOptions extends HarnessHistoryOptions {
  preferOffline?: boolean;
}

export interface HarnessHistoryResult {
  messages: HarnessMessage[];
  truncated: boolean;
  oldestId?: string;
}

export interface HarnessReadHistoryOptions extends HarnessHistoryOptions {
  entryPath: string;
  environment?: HarnessEnvironmentSpec;
  nativeSessionId: string;
  cwd?: string;
}

export interface HarnessArchiveSessionOptions {
  entryPath: string;
  nativeSessionId: string;
  cwd?: string;
  environment?: HarnessEnvironmentSpec;
}

export interface HarnessArchiveSessionResult {
  archived: boolean;
}

export interface HarnessNativeSessionSummary {
  targetId: string;
  nativeSessionId: string;
  title?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  sourceDir?: string;
}

export interface NativeSessionCandidates {
  items: Pick<HarnessNativeSessionSummary, "nativeSessionId" | "title" | "updatedAt" | "targetId">[];
  status?: "unavailable" | "unsupported";
}

export interface HarnessListNativeSessionsOptions {
  entryPath: string;
  environment?: HarnessEnvironmentSpec;
  cwd?: string;
  limit?: number;
}

export type SessionRecordSourceKind = "workspace" | "relay" | "standalone" | "native";

export interface SessionRecordSummary {
  sourceKind: SessionRecordSourceKind;
  /** Archive caller can read this record but must hand off to continue it. */
  ownerHandoffRequired?: boolean;
  recordId?: string;
  predecessorRecordId?: string;
  workspaceId?: string;
  memberId?: string;
  relayThreadId?: string;
  identityRef?: CoreIdentityRef;
  targetId: string;
  harnessId?: string;
  nativeSessionId: string;
  title?: string;
  summary?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  active?: boolean;
  nodeId?: string;
}

export interface SessionsListRecordsWarning {
  code: string;
  message: string;
  targetId?: string;
}

export interface SessionsListRecordsResult {
  items: SessionRecordSummary[];
  warnings: SessionsListRecordsWarning[];
}

export interface SessionsHistoryResult extends HarnessHistoryResult {
  source: "live" | "offline";
  nodeId: string;
}

export interface HarnessReadQuotaOptions {
  /** Explicit user refresh. */
  manual?: boolean;
  /** The caller has authorized an online probe after applying automatic refresh limits. */
  allowOnline?: boolean;
  expectedFingerprint?: string;
  entryPath?: string;
  generation?: number;
  environment?: HarnessEnvironmentSpec;
  nativeSessionId?: string;
  extraDirs?: string[];
}

export interface HarnessConfigureGatewayOptions {
  baseUrl: string;
  modelId: string;
  phase?: "probe" | "commit";
  probeToken?: string;
  apiKey?: string;
  modelName?: string;
  protocol?: GatewayProtocol;
  entryPath?: string;
  timeoutMs?: number;
}

export interface HarnessConfigureGatewayStage {
  stage: string;
  status: "done" | "skipped" | "waiting-login" | "aborted" | "failed";
  detail?: string;
}

export interface HarnessConfigureGatewayResult {
  ok: boolean;
  saved: boolean;
  stage: string;
  stages: HarnessConfigureGatewayStage[];
  requiresLogin?: boolean;
  errorCode?: "LOGIN_REQUIRED" | "LOOPBACK_ABORT" | "UNSUPPORTED" | "DRIVER_UNAVAILABLE" | "FAILED";
  message?: string;
}

export interface HarnessSession {
  invokeCommand?(name: string, args?: string, options?: HarnessSendOptions): Promise<HarnessTurnResult>;
  readonly id: string;
  readonly targetId: string;
  readonly nativeSessionId: string | null;
  tuiConnection?(): Promise<HarnessTuiConnection | null> | HarnessTuiConnection | null;
  fileSize?(): Promise<number | null>;
  status(): Promise<HarnessSessionStatus>;
  send(text: string, options?: HarnessSendOptions): Promise<HarnessTurnResult>;
  steer?(text: string, options?: HarnessSteerOptions): Promise<HarnessSteerResult>;
  interrupt?(): Promise<void>;
  history?(options?: HarnessHistoryOptions): Promise<HarnessHistoryResult>;
  readQuota?(options?: Pick<HarnessReadQuotaOptions, "manual">): Promise<HarnessQuotaUpdate | null>;
  onQuota?(listener: (quota: HarnessQuotaUpdate) => void): () => void;
  onNativeSession?(listener: (nativeSessionId: string) => void): () => void;
  onEvent(listener: (event: HarnessTurnEvent) => void): () => void;
  close(): Promise<void>;
}

export interface HarnessLaunchPlan {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface HarnessUsageKnownFile {
  mtimeMs: number;
  size: number;
  parserVersion?: number;
  records?: number;
}

export type HarnessUsageSourceKind = "account-pool" | "clean-profile" | "member-harness";

export interface HarnessReadUsageExtraDir {
  dir: string;
  sourceKind: HarnessUsageSourceKind;
  accountId?: string;
  identityId?: string;
  workspaceId?: string;
  memberId?: string;
}

export interface HarnessReadUsageOptions {
  since?: number;
  knownFiles?: Record<string, HarnessUsageKnownFile>;
  extraDirs?: HarnessReadUsageExtraDir[];
}

export interface HarnessUsageRecord {
  /** Session attribution supplied by the host after matching the native profile. */
  recordId?: string;
  secretaryId?: string;
  gatewayId?: string;
  granularity?: "turn";
  startedAt?: string;
  source?: string;
  executionId?: string;
  nativeSessionId?: string;
  responseId?: string;
  workspaceId?: string;
  memberId?: string;
  identityId?: string;
  sourceKind?: HarnessUsageSourceKind;
  accountId?: string;
  gatewayRouted?: boolean;
  id: string;
  ts: string;
  model?: string;
  upstreamModel?: string;
  workspacePath?: string;
  inputTokens?: number;
  outputTokens?: number;
  freshInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  visibleOutputTokens?: number;
  reasoningTokens?: number;
}

export interface HarnessUsageScannedFile {
  path: string;
  mtimeMs: number;
  size: number;
  records: HarnessUsageRecord[];
}

export interface HarnessUsageReadResult {
  targetId: string;
  parserVersion?: number;
  presentFiles: string[];
  scannedFiles: HarnessUsageScannedFile[];
  truncated?: boolean;
  notices?: string[];
}

export interface HarnessListModelsOptions {
  entryPath: string;
  environment?: HarnessEnvironmentSpec;
  timeoutMs?: number;
}

export type HarnessModelCatalogGrouping = "none" | "provider";

export interface HarnessModelCatalogEntry {
  id: string;
  label?: string;
  providerId?: string;
  /**
   * An empty array explicitly disables reasoning effort for this model. A nonempty array
   * declares its supported efforts in adapter order, without duplicates.
   * Only an omitted value allows fallback to catalog or adapter capability defaults.
   */
  reasoningEfforts?: readonly string[];
  contextWindowTokens?: number;
  /** Declared quota bucket IDs this model consumes. Omitted = unrestricted (show all windows). */
  quotaBuckets?: readonly string[];
}

export interface HarnessListModelsResult {
  /**
   * Defaults to "none". Group by provider only when the adapter declares "provider"
   * and supplies at least two distinct nonempty provider IDs. Never infer IDs from model names.
   */
  grouping?: HarnessModelCatalogGrouping;
  /** A model's own reasoning choices take precedence over catalog and adapter defaults. */
  models: HarnessModelCatalogEntry[];
  reasoningEfforts?: readonly string[];
  source: "cli" | "protocol" | "config" | "static";
}

export type HarnessesListModelsResult = HarnessListModelsResult | { models: []; degraded: true };

export interface HarnessInstallGuide {
  summary: string;
  summaryEn?: string;
  downloadUrl: string;
  installCommand?: string;
  steps: readonly string[];
  stepsEn?: readonly string[];
}

export function resolveHarnessInstallGuide(guide: HarnessInstallGuide, locale: string): HarnessInstallGuide {
  if (!locale.toLowerCase().startsWith("en") || (guide.summaryEn === undefined && guide.stepsEn === undefined)) return guide;
  return { ...guide, summary: guide.summaryEn ?? guide.summary, steps: guide.stepsEn ?? guide.steps };
}

export interface HarnessAdapter {
  readonly installGuide?: HarnessInstallGuide;
  readonly cliVersionRange?: string;
  readonly targetId: string;
  readonly displayName: string;
  readonly kind: HarnessTargetKind;
  readonly capabilities: HarnessCapabilities;
  readonly subscriptionProfile?: HarnessSubscriptionProfile;
  readonly loginSharing: "link" | "copy" | "relogin";
  resolveLocation(options: HarnessLocationOptions): Promise<HarnessLocation>;
  shareLogin(options: HarnessLoginShareOptions): Promise<void>;
  discoverNativeAssets?(options: HarnessDiscoverNativeAssetsOptions): Promise<HarnessNativeAssets>;
  readUsage?(options?: HarnessReadUsageOptions): Promise<HarnessUsageReadResult>;
  readQuotaOffline?(options?: HarnessReadQuotaOptions): Promise<HarnessQuotaUpdate | null>;
  readAccountFingerprint?(options?: {
    environment?: HarnessEnvironmentSpec;
    /** When reusing a cached expiry, return null if the profile no longer has that claim. */
    expectedSubscriptionExpiresAt?: string;
  }): Promise<string | null>;
  configureGateway?(options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult>;
  listModels?(options: HarnessListModelsOptions): Promise<HarnessListModelsResult>;
  /**
   * Declares which quota bucket IDs a model consumes. Omitted = fall back to the model catalog entry,
   * then show all windows. Shared windows (no `bucket`) always remain visible.
   */
  resolveModelQuotaBuckets?(
    model: string,
    catalog?: readonly HarnessModelCatalogEntry[],
  ): readonly string[] | undefined | Promise<readonly string[] | undefined>;
  loginStatus(options: HarnessLoginStatusOptions): Promise<HarnessLoginStatus>;
  authStart?(options: HarnessAuthStartOptions): Promise<HarnessAuthStartResult>;
  authCancel?(options: HarnessAuthCancelOptions): Promise<{ cancelled: boolean }>;
  authLogout?(options: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }>;
  onAuthEvent?(listener: (event: HarnessAuthEvent) => void): () => void;
  discover(): Promise<HarnessInstallation[]>;
  probe(entryPath: string): Promise<HarnessInstallation>;
  openSession(options: HarnessSessionOptions): Promise<HarnessSession>;
  readHistory?(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult>;
  archiveSession?(options: HarnessArchiveSessionOptions): Promise<HarnessArchiveSessionResult>;
  listNativeSessions?(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]>;
  prepareLaunch?(options: HarnessSessionOptions): Promise<HarnessLaunchPlan>;
  prepareTuiLaunch?(options: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch>;
  openDesktop?(options: HarnessOpenDesktopOptions): Promise<HarnessOpenDesktopResult>;
  recover?(options: HarnessRecoverOptions): Promise<HarnessRecoverResult>;
  syncHostMcp?(catalog: HostMcpCatalog): Promise<HostMcpSyncResult>;
  onHostMcpChange?(listener: (result: HostMcpSyncResult) => void): () => void;
}

export type HarnessAdapterInfo = Pick<
  HarnessAdapter,
  "targetId" | "displayName" | "kind" | "capabilities" | "subscriptionProfile" | "cliVersionRange" | "loginSharing" | "installGuide"
>;

const nonEmptyText = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const singleLine = (value: unknown): value is string => nonEmptyText(value) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const nonEmptyObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;

function validateInstallGuide(input: unknown): HarnessInstallGuide {
  if (!nonEmptyObject(input)) throw invalidArgument("Invalid Harness install guide.");
  const { summary, summaryEn, downloadUrl, installCommand, steps, stepsEn } = input;
  const validSteps = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length >= 1 && value.length <= 4 && value.every(singleLine);
  const url = typeof downloadUrl === "string" && URL.canParse(downloadUrl) ? new URL(downloadUrl) : undefined;
  if (!singleLine(summary) || summary.length > 120 || !singleLine(downloadUrl) ||
      url?.protocol !== "https:" || url.username || url.password ||
      (installCommand !== undefined && !singleLine(installCommand)) ||
      (summaryEn !== undefined && (!singleLine(summaryEn) || summaryEn.length > 200)) ||
      !validSteps(steps) || (stepsEn !== undefined && !validSteps(stepsEn)))
    throw invalidArgument("Invalid Harness install guide.");
  return { summary, downloadUrl, steps,
    ...(installCommand !== undefined && { installCommand }),
    ...(summaryEn !== undefined && { summaryEn }),
    ...(stepsEn !== undefined && { stepsEn }) };
}

function validateNativeCommands(input: unknown): void {
  if (!Array.isArray(input)) throw invalidArgument("Invalid Harness native commands.");
  const names = new Set<string>();
  for (const command of input) {
    if (!nonEmptyObject(command)) throw invalidArgument("Invalid Harness native command.");
    const { name, dispatch, description, argHint, source } = command;
    if (typeof name !== "string" || !name.length || name.length > 128 || /[\s/\p{Cc}]/u.test(name) ||
        (dispatch !== "prompt" && dispatch !== "rpc") ||
        (description !== undefined && !singleLine(description)) ||
        (argHint !== undefined && !singleLine(argHint)) ||
        (source !== undefined && source !== "builtin" && source !== "project" && source !== "skill"))
      throw invalidArgument("Invalid Harness native command.");
    const key = name.toLowerCase();
    if (names.has(key)) throw invalidArgument("Duplicate Harness native command: " + name);
    names.add(key);
  }
}

export function validateAdapterInfo(input: unknown): HarnessAdapterInfo {
  if (!nonEmptyObject(input)) throw invalidArgument("Invalid Harness adapter info.");
  const { targetId, displayName, cliVersionRange, kind, loginSharing, capabilities, subscriptionProfile } = input;
  if (!nonEmptyText(targetId) || !nonEmptyText(displayName) || !nonEmptyText(cliVersionRange) ||
      (kind !== "cli" && kind !== "desktop") ||
      (loginSharing !== "link" && loginSharing !== "copy" && loginSharing !== "relogin") ||
      !nonEmptyObject(capabilities) || (subscriptionProfile !== undefined && !nonEmptyObject(subscriptionProfile)))
    throw invalidArgument("Invalid Harness adapter info.");
  const platforms = capabilities.openDesktopPlatforms;
  const { archiveSession, dispatchOnly, reasoningEfforts, externalKeyConfig, skillInjection, releaseTier,
    quotaMode, quotaBuckets, workspaceSandboxLaunch, nativeCommands, authMethods } = capabilities;
  if (nativeCommands !== undefined) validateNativeCommands(nativeCommands);
  if (authMethods !== undefined && (!Array.isArray(authMethods) || !authMethods.length ||
      new Set(authMethods).size !== authMethods.length || !Array.from(authMethods).every(isHarnessAuthFlowKind)))
    throw invalidArgument("Invalid Harness auth methods.");
  if (releaseTier !== undefined && releaseTier !== "ga" && releaseTier !== "beta" && releaseTier !== "launcher-only")
    throw invalidArgument("Invalid Harness release tier.");
  if (quotaMode !== undefined && quotaMode !== "offline" && quotaMode !== "manual-online")
    throw invalidArgument("Invalid Harness quota mode.");
  if (quotaBuckets !== undefined && quotaBuckets !== "shared" && quotaBuckets !== "model-family")
    throw invalidArgument("Invalid Harness quota bucket mode.");
  if (workspaceSandboxLaunch !== undefined && typeof workspaceSandboxLaunch !== "boolean")
    throw invalidArgument("Invalid Harness workspaceSandboxLaunch capability.");
  if (externalKeyConfig !== undefined && externalKeyConfig !== "workbuddy-models-json" &&
      externalKeyConfig !== "codebuddy-models-json" && externalKeyConfig !== "manual-in-app" &&
      externalKeyConfig !== "qoder-pty-wizard" && externalKeyConfig !== "trae-desktop-wizard")
    throw invalidArgument("Invalid Harness external Key configuration.");
  if (skillInjection !== undefined && skillInjection !== "native-directory" && skillInjection !== "prompt")
    throw invalidArgument("Invalid Harness skill injection.");
  if (dispatchOnly !== undefined && typeof dispatchOnly !== "boolean")
    throw invalidArgument("Invalid Harness dispatchOnly capability.");
  if (archiveSession !== undefined && typeof archiveSession !== "boolean")
    throw invalidArgument("Invalid Harness archiveSession capability.");
  if (reasoningEfforts !== undefined && (!Array.isArray(reasoningEfforts) || !reasoningEfforts.every(nonEmptyText)))
    throw invalidArgument("Invalid Harness reasoning efforts.");
  const { permissionModes } = capabilities;
  if (permissionModes !== undefined && (!Array.isArray(permissionModes) || !permissionModes.length ||
      new Set(permissionModes).size !== permissionModes.length ||
      !Array.from(permissionModes).every(mode => mode !== "inherit" && isExecutionPermissionMode(mode))))
    throw invalidArgument("Invalid Harness permission modes.");
  if (platforms !== undefined && (!Array.isArray(platforms) || !platforms.length || !platforms.every(nonEmptyText)))
    throw invalidArgument("Invalid Harness desktop platforms.");
  for (const key of ["openTui", "tuiResume", "openDesktopDirectory", "contextWindowOverride"] as const) {
    if (capabilities[key] !== undefined && typeof capabilities[key] !== "boolean")
      throw invalidArgument("Invalid Harness " + key + " capability.");
  }
  if (capabilities.tuiResume === true && capabilities.openTui !== true)
    throw invalidArgument("Harness tuiResume requires openTui.");
  const entries = capabilities.appBundleEntries;
  if (entries !== undefined && (!Array.isArray(entries) || !entries.length || !entries.every(entry =>
    nonEmptyText(entry) && !entry.startsWith("/") && !entry.includes("..") && !/[\\\p{Cc}]/u.test(entry))))
    throw invalidArgument("Invalid Harness app bundle entries.");
  return { targetId, displayName, cliVersionRange, kind, loginSharing,
    capabilities: capabilities as unknown as HarnessCapabilities,
    ...(subscriptionProfile && { subscriptionProfile: subscriptionProfile as unknown as HarnessSubscriptionProfile }),
    ...(input.installGuide !== undefined && { installGuide: validateInstallGuide(input.installGuide) }),
  };
}

export function adapterInfoForPlatform(info: HarnessAdapterInfo, platform: string): HarnessAdapterInfo {
  const { openDesktopPlatforms, recoveryActions } = info.capabilities;
  if (!openDesktopPlatforms || openDesktopPlatforms.includes(platform)) return info;
  return { ...info, capabilities: { ...info.capabilities, openDesktop: false,
    ...(recoveryActions && { recoveryActions: recoveryActions.filter(action => action !== "reopen-desktop") }),
  } };
}
