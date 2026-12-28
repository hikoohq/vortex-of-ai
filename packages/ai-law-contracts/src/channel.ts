export const CHANNEL_PROVIDER_CAPABILITY = "channel.provider" as const;
export const CHANNEL_BRIDGE_CAPABILITY = "channel.bridge" as const;
export const DEFAULT_CHANNEL_ACCOUNT_ID = "default" as const;

export const CHANNEL_PROVIDER_METHODS = [
  "channel.status",
  "channel.deliver",
] as const;

export const CHANNEL_MANAGER_METHODS = [
  "channel.config.get",
  "channel.config.save",
  "channel.secret.reveal",
  "channel.auth.action",
  "channel.pairing.manage",
  "channel.bindings.set",
  "channel.bindings.upsert",
  "channel.bindings.remove",
  "channel.sendTest",
  "channel.accounts.list",
  "channel.accounts.create",
  "channel.accounts.delete",
  "channel.account.bindSecretary",
] as const;

export const CHANNEL_BRIDGE_METHODS = [
  "channelBridge.listTargets",
  "channelBridge.inbound",
] as const;

export const CHANNEL_BINDINGS_CHANGED_EVENT = "bindings.changed" as const;

export function channelBindingsChangedTopic(pluginId: string): string {
  return `${pluginId}.${CHANNEL_BINDINGS_CHANGED_EVENT}`;
}

export const CHANNEL_STATE_CHANGED_EVENT = "state.changed" as const;

export function channelStateChangedTopic(pluginId: string): string {
  return `${pluginId}.${CHANNEL_STATE_CHANGED_EVENT}`;
}

export const CHANNEL_CONNECTION_STATES = [
  "stopped",
  "connecting",
  "connected",
  "reconnecting",
  "error",
] as const;
export type ChannelConnectionState = (typeof CHANNEL_CONNECTION_STATES)[number];

export type ChannelRouteTarget = { kind: "secretary"; secretaryId?: string };

export interface ChannelBinding {
  externalChatId: string;
  label?: string;
  target: ChannelRouteTarget;
}

export interface ChannelStatusBinding {
  externalChatId: string;
  target: ChannelRouteTarget;
  /** The external conversation, independent of its internal secretary target. */
  chatType?: "private" | "group" | "unknown";
  allowGroupPush?: boolean;
}

export interface ChannelAccountStatus {
  accountId: string;
  label?: string;
  enabled: boolean;
  state: ChannelConnectionState;
  secretaryId?: string | null;
  accountLabel?: string;
  lastError?: string;
  bindings: ChannelStatusBinding[];
}

export interface ChannelStatusResponse {
  pluginId: string;
  displayName?: string;
  nodeId: string;
  accounts: ChannelAccountStatus[];
}

export type ChannelAccountsListResponse = ChannelStatusResponse;

export interface ChannelAccountCreateInput {
  accountId?: string;
  label?: string;
  secretaryId?: string | null;
  enabled?: boolean;
}

export interface ChannelAccountCreateResponse {
  account: ChannelAccountStatus;
}

export interface ChannelAccountDeleteInput {
  accountId: string;
}

export interface ChannelAccountDeleteResponse {
  deleted: boolean;
  accountId: string;
}

export interface ChannelAccountBindSecretaryInput {
  accountId?: string;
  secretaryId: string | null;
}

export interface ChannelAccountBindSecretaryResponse {
  accountId: string;
  secretaryId: string | null;
}

export interface QrMatrixData {
  size: number;
  modules: string;
}

export type ChannelConfigField = {
  key: string;
  label: string;
  required?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
} & (
  | { kind: "secret"; configured: boolean; value?: never }
  | { kind: "text" | "boolean" | "select" | "number"; configured?: boolean; value?: string | number | boolean }
);

export interface ChannelAuthFlow {
  mode?: "qr" | "code" | "token" | "webhook";
  status?: string;
  qr?: QrMatrixData;
  pairingCode?: string;
  expiresAt?: string;
  hint?: string;
}

export interface ChannelPairingState {
  code?: string;
  expiresAt?: string;
  allowlist: Array<{ senderId: string; label?: string; privateChatId?: string; addedAt?: string }>;
}

export interface ChannelConfigGetInput {
  accountId?: string;
}

export interface ChannelConfigGetResponse {
  pluginId: string;
  displayName?: string;
  accountId: string;
  label?: string;
  secretaryId?: string | null;
  enabled: boolean;
  state: ChannelConnectionState;
  accountLabel?: string;
  lastError?: string;
  fields: ChannelConfigField[];
  authFlow?: ChannelAuthFlow;
  actions?: Array<ChannelAuthActionInput["action"]>;
  pairing?: ChannelPairingState;
  bindings: ChannelBinding[];
  nodeId: string;
}

export interface ChannelConfigSaveInput {
  accountId?: string;
  label?: string;
  secretaryId?: string | null;
  enabled?: boolean;
  fields?: Record<string, unknown>;
  /** A null value removes the corresponding Vault credential. */
  secrets?: Record<string, string | null>;
}

export interface ChannelSecretRevealInput {
  accountId?: string;
  key: string;
}

export interface ChannelSecretRevealResponse {
  key: string;
  value: string;
}

export interface ChannelAuthActionInput {
  accountId?: string;
  action: "startQr" | "cancelQr" | "startCode" | "logout" | "test" | "webhookSync";
  params?: Record<string, unknown>;
}

export interface ChannelPairingManageInput {
  accountId?: string;
  action: "start" | "addSender" | "revoke";
  senderId?: string;
  label?: string;
  privateChatId?: string;
}

export interface ChannelSendTestInput {
  accountId?: string;
  externalChatId: string;
  text?: string;
}

export const CHANNEL_ATTACHMENT_KINDS = ["image", "audio", "file"] as const;
export type ChannelAttachmentKind = (typeof CHANNEL_ATTACHMENT_KINDS)[number];
export const DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE = 10;
export const MAX_CHANNEL_MESSAGE_MEDIA_BYTES = 25 * 1024 * 1024;

export interface ChannelAttachment {
  kind: ChannelAttachmentKind;
  filename?: string;
  mimeType: string;
  /** Original binary length in bytes. */
  bytes?: number;
  /** Bounded inline payload for transfers between plugin workers. */
  dataBase64?: string;
  /** Only usable within a trusted scope after path validation. */
  localPath?: string;
  url?: string;
  transcript?: string;
  durationSec?: number;
  width?: number;
  height?: number;
}

export interface ChannelDeliverInput {
  accountId?: string;
  externalChatId: string;
  text: string;
  replyToExternalId?: string;
  attachments?: ChannelAttachment[];
}

export interface ChannelDeliverResponse {
  delivered: true;
  externalMessageIds: string[];
  warnings?: string[];
}

export interface ChannelBindingsSetInput {
  accountId?: string;
  bindings: ChannelBinding[];
}

export interface ChannelBindingsUpsertInput {
  accountId?: string;
  binding: ChannelBinding;
}

export interface ChannelBindingsRemoveInput {
  accountId?: string;
  externalChatId: string;
}

export interface ChannelBridgeTargetsResponse {
  secretaries: Array<{ id: string; name: string }>;
}

export interface ChannelBridgeInboundInput {
  channelPluginId?: string;
  accountId?: string;
  externalChatId: string;
  externalMessageId: string;
  senderId?: string;
  senderName?: string;
  text: string;
  attachments?: ChannelAttachment[];
  target: ChannelRouteTarget;
}

export interface ChannelBridgeInboundResponse {
  accepted: true;
  duplicate?: boolean;
  messageId?: string;
  routedTo?: ChannelRouteTarget;
}
