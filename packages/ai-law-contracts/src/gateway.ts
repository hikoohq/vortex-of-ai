import type { GatewayProtocol } from "./harness.js";
import type { EgressPreset } from "./network.js";
import type { QuotaMetadata, QuotaSource, QuotaState, QuotaUnit, QuotaWindow } from "./quota.js";

export const GATEWAY_PROVIDER_ADAPTER_CAPABILITY = "gateway.provider-adapter" as const;

export const GATEWAY_PROVIDER_ADAPTER_METHODS = [
  "providerAdapter.info",
  "providerAdapter.planListModels",
  "providerAdapter.parseModels",
  "providerAdapter.classifyError",
  "providerAdapter.planQuotaQuery",
  "providerAdapter.parseQuota",
] as const;

export interface ProviderAdapterCapabilities {
  listModels: boolean;
  queryQuota: boolean;
  classifyError: boolean;
}

export type ProviderQuotaMode = "balance-api" | "rate-limit-headers" | "manual-only";

export interface ProviderRegionalEndpoint {
  id: string;
  label: string;
  upstreamUrl: string;
  protocolUpstreamUrls?: Partial<Record<GatewayProtocol, string>>;
}

export interface ProviderAdapterInfo {
  id: string;
  name: string;
  supportedProtocols: GatewayProtocol[];
  defaultUpstreamUrl?: string;
  protocolUpstreamUrls?: Partial<Record<GatewayProtocol, string>>;
  regionalEndpoints?: ProviderRegionalEndpoint[];
  defaultEnabledProtocols?: GatewayProtocol[];
  quotaMode?: ProviderQuotaMode;
  consoleUrl?: string;
  defaultAuthMode?: "api-key" | "none";
  defaultAuthHeader?: string;
  defaultAuthPrefix?: string;
  sharedAuthHeader?: boolean;
  defaultHeaders?: Record<string, string>;
  capabilities: ProviderAdapterCapabilities;
  egress?: EgressPreset;
}

export interface ProviderRequestPlan {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  includeAuth?: boolean;
}

export interface GatewayRemoteModel {
  id: string;
  name?: string;
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
}

export interface ProviderModelListParseResult {
  models: GatewayRemoteModel[];
  nextCursor?: string;
}

export type ProviderErrorKind =
  | "ok"
  | "quota_exhausted"
  | "rate_limited"
  | "auth_error"
  | "upstream_error"
  | "client_error";

export interface ProviderErrorClassification {
  kind: ProviderErrorKind;
  retryable: boolean;
  retryAfterMs?: number;
  message?: string;
}

export type GatewayHealthStatus = "healthy" | "cooldown" | "exhausted";

export interface GatewayProviderHealth {
  status: GatewayHealthStatus;
  consecutiveFailures: number;
  lastErrorCode?: string;
  lastHttpStatus?: number;
  lastFailureAt?: string;
  cooldownUntil?: number;
  lastSuccessAt?: string;
  message?: string;
}

export type GatewayQuotaState = QuotaState;
export type GatewayQuotaSource = Exclude<QuotaSource, "harness-event">;

export interface GatewayQuotaSnapshot extends QuotaMetadata {
  scope?: "gateway";
  scopeId?: string;
  gatewayId: string;
  state: GatewayQuotaState;
  windows?: QuotaWindow[];
  remaining?: number;
  limit?: number;
  unit?: QuotaUnit;
  resetsAt?: string;
  source: GatewayQuotaSource;
  checkedAt: string;
  message?: string;
}

export const GATEWAY_AUTH_CHANGED_EVENT = "gateway.auth.changed" as const;

export type GatewayAuthState = "logged-in" | "logged-out" | "expired" | "unsupported";

export interface GatewayAuthStatus {
  supported: boolean;
  state: GatewayAuthState;
  accountLabel?: string;
  expiresAt?: string;
  pendingFlow?: { flowId: string; startedAt: string };
  reason?: string;
}

export interface GatewayAuthStartResult {
  flowId: string;
  warnings?: Array<{ code: string }>;
}

export interface GatewayAuthorizedSubscription {
  authorized: true;
  baseUrl: string;
  accessToken: string;
  expiresAt?: string;
}
