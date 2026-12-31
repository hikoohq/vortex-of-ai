export type VortexErrorCode =
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "CONFLICT"
  | "FAILED_PRECONDITION"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "UNAVAILABLE"
  | "NOT_SUPPORTED"
  | "TIMEOUT"
  | "BUSY"
  | "INTERNAL";

export const DETAIL_CODES = {
  RECOVERY_CONFIRM_REQUIRED: "RECOVERY_CONFIRM_REQUIRED",
  LOGIN_REQUIRED: "LOGIN_REQUIRED",
  LOGIN_FAILED: "LOGIN_FAILED",
  ISOLATED_PROFILE_INVALID: "ISOLATED_PROFILE_INVALID",
  INVALID_AVATAR_URI: "INVALID_AVATAR_URI",
  IDENTITY_LOGIN_UNSUPPORTED: "IDENTITY_LOGIN_UNSUPPORTED",
  ACCOUNT_IN_USE: "ACCOUNT_IN_USE",
  ACCOUNT_NOT_FOUND: "ACCOUNT_NOT_FOUND",
  ACCOUNT_POOL_EXHAUSTED: "ACCOUNT_POOL_EXHAUSTED",
  SUPPLY_POOL_BLOCKED: "SUPPLY_POOL_BLOCKED",
  GATEWAY_LOCKED_MODEL_REQUIRED: "GATEWAY_LOCKED_MODEL_REQUIRED",
  GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT: "GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT",
  ACCOUNT_TARGET_MISMATCH: "ACCOUNT_TARGET_MISMATCH",
  GATEWAY_LOGIN_NOT_APPLICABLE: "GATEWAY_LOGIN_NOT_APPLICABLE",
  IDENTITY_DESKTOP_UNSUPPORTED: "IDENTITY_DESKTOP_UNSUPPORTED",
  DESKTOP_DIRECTORY_UNSUPPORTED: "DESKTOP_DIRECTORY_UNSUPPORTED",
  TERMINAL_PLATFORM_UNSUPPORTED: "TERMINAL_PLATFORM_UNSUPPORTED",
  TERMINAL_START_FAILED: "TERMINAL_START_FAILED",
  ENTRY_NOT_EXECUTABLE: "ENTRY_NOT_EXECUTABLE",
  HARNESS_UNAVAILABLE: "HARNESS_UNAVAILABLE",
  HARNESS_UNCONFIGURED: "HARNESS_UNCONFIGURED",
  HARNESS_ENTRY_RELATIVE: "HARNESS_ENTRY_RELATIVE",
  HARNESS_ENTRY_NOT_FOUND: "HARNESS_ENTRY_NOT_FOUND",
  MCP_COMMAND_NOT_FOUND: "MCP_COMMAND_NOT_FOUND",
  MCP_PREVIEW_INVALID_COMMAND: "MCP_PREVIEW_INVALID_COMMAND",
  GATEWAY_PROVIDER_UNAVAILABLE: "GATEWAY_PROVIDER_UNAVAILABLE",
  TOOLING_PROVIDER_UNAVAILABLE: "TOOLING_PROVIDER_UNAVAILABLE",
  LOCATION_REMOVED: "LOCATION_REMOVED",
  SESSION_ROUTE_CHANGED: "SESSION_ROUTE_CHANGED",
  NATIVE_MODE_CHANGED: "NATIVE_MODE_CHANGED",
  RECORD_NOT_FOUND: "RECORD_NOT_FOUND",
  SESSION_RECORD_CONFLICT: "SESSION_RECORD_CONFLICT",
  SESSION_RECORD_MISSING: "SESSION_RECORD_MISSING",
  WORKSPACE_NOT_FOUND: "WORKSPACE_NOT_FOUND",
  OPEN_PATH_UNAVAILABLE: "OPEN_PATH_UNAVAILABLE",
  UNSAFE_OPEN_BLOCKED: "UNSAFE_OPEN_BLOCKED",
  LOCAL_FILE_PROTECTED: "LOCAL_FILE_PROTECTED",
  DEFAULT_WORKSPACES_DIR_INVALID: "DEFAULT_WORKSPACES_DIR_INVALID",
  SKILL_MISSING_ENTRYPOINT: "SKILL_MISSING_ENTRYPOINT",
  EXPORT_DEST_EXISTS: "EXPORT_DEST_EXISTS",
  PORT_CONFLICT: "PORT_CONFLICT",
  PORT_RANGE_EXHAUSTED: "PORT_RANGE_EXHAUSTED",
  SERVICE_NOT_FOUND: "SERVICE_NOT_FOUND",
  SERVICE_MANAGED_PORT: "SERVICE_MANAGED_PORT",
  SERVICE_START_FAILED: "SERVICE_START_FAILED",
  DEVICE_BUSY: "DEVICE_BUSY",
  LANE_NODE_REQUIRES_READ_ONLY: "LANE_NODE_REQUIRES_READ_ONLY",
  PROTOCOL_INCOMPATIBLE: "PROTOCOL_INCOMPATIBLE",
  REMOTE_FEATURE_UNSUPPORTED: "REMOTE_FEATURE_UNSUPPORTED",
  REMOTE_SEAT_NOT_PREPARED: "REMOTE_SEAT_NOT_PREPARED",
  TRASH_UNAVAILABLE: "TRASH_UNAVAILABLE",
  REVEAL_UNAVAILABLE: "REVEAL_UNAVAILABLE",
  UPSTREAM_CHANGED: "UPSTREAM_CHANGED",
  PUBLISHER_RESERVED_PREFIX: "PUBLISHER_RESERVED_PREFIX",
  PUBLISHER_INVALID_PEM: "PUBLISHER_INVALID_PEM",
  PROXY_KERNEL_MISSING: "PROXY_KERNEL_MISSING",
  PROXY_NODE_SECRET_MISSING: "PROXY_NODE_SECRET_MISSING",
  INVALID_PROXY_ROUTE_PATTERN: "INVALID_PROXY_ROUTE_PATTERN",
  MARKET_MIRROR_URL_INVALID: "MARKET_MIRROR_URL_INVALID",
  PROXY_KERNEL_INSTALLING: "PROXY_KERNEL_INSTALLING",
  PROXY_KERNEL_SHA256_MISMATCH: "PROXY_KERNEL_SHA256_MISMATCH",
  PROXY_KERNEL_INVALID_BINARY: "PROXY_KERNEL_INVALID_BINARY",
  PROXY_KERNEL_UNSUPPORTED_PLATFORM: "PROXY_KERNEL_UNSUPPORTED_PLATFORM",
  PROXY_KERNEL_DOWNLOAD_FAILED: "PROXY_KERNEL_DOWNLOAD_FAILED",
  PROXY_KERNEL_START_FAILED: "PROXY_KERNEL_START_FAILED",
  PROXY_IMPORT_TOKEN_EXPIRED: "PROXY_IMPORT_TOKEN_EXPIRED",
} as const;

export type DetailCode = (typeof DETAIL_CODES)[keyof typeof DETAIL_CODES];
export interface VortexErrorDetails {
  code?: DetailCode | (string & {});
  [key: string]: unknown;
}

export interface SerializedVortexError {
  code: VortexErrorCode;
  message: string;
  details?: VortexErrorDetails;
}

const errorBrand = Symbol.for("vortex-of-ai.error");

export class VortexError extends Error {
  readonly [errorBrand] = true;
  readonly code: VortexErrorCode;
  readonly details?: VortexErrorDetails;

  constructor(
    code: VortexErrorCode,
    message: string,
    details?: VortexErrorDetails | Record<string, unknown>,
  ) {
    super(message);
    this.name = "VortexError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  toJSON(): SerializedVortexError {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isVortexError(value: unknown): value is VortexError {
  return typeof value === "object" && value !== null &&
    Reflect.get(value, errorBrand) === true &&
    typeof Reflect.get(value, "code") === "string" && typeof Reflect.get(value, "message") === "string";
}

export const invalidArgument = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("INVALID_ARGUMENT", message, details);

export const notFound = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("NOT_FOUND", message, details);

export const alreadyExists = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("ALREADY_EXISTS", message, details);

export const conflict = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("CONFLICT", message, details);

export const failedPrecondition = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("FAILED_PRECONDITION", message, details);

export const unauthorized = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("UNAUTHORIZED", message, details);

export const forbidden = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("FORBIDDEN", message, details);

export const unavailable = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("UNAVAILABLE", message, details);

export const notSupported = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("NOT_SUPPORTED", message, details);

export const timeoutError = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("TIMEOUT", message, details);

export const busy = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("BUSY", message, details);

export const internalError = (message: string, details?: VortexErrorDetails | Record<string, unknown>) =>
  new VortexError("INTERNAL", message, details);
