import type { VortexErrorCode } from "./errors.js";

/**
 * One registered error. Every detail code that Hikoo passes in `details.code` has an entry, and so
 * does every category for errors that carry no detail code. User-facing copy is keyed by `code`.
 */
export interface ErrorRegistryEntry {
  /** The symbolic code: the detail code, or the category for errors without one. */
  readonly code: string;
  /**
   * The stable public reference users quote when reporting a problem, such as `GW-1040`: an area,
   * then four digits. References are issued by the maintainers and never reused or renumbered;
   * ask for one rather than choosing it.
   */
  readonly ref: string;
  /** The categories this code is raised with, the usual one first. */
  readonly categories: readonly [VortexErrorCode, ...VortexErrorCode[]];
  /** Whether repeating the same request unchanged can succeed. */
  readonly retryable: boolean;
}

/**
 * The JSON-RPC error code for each category: -32000 minus the number of the matching gRPC status,
 * inside the range JSON-RPC reserves for implementations. Invalid arguments keep JSON-RPC's own
 * -32602, and -32601 stays reserved for methods that do not exist.
 */
export const ERROR_RPC_CODES: Readonly<Record<VortexErrorCode, number>> = {
  INVALID_ARGUMENT: -32602,
  TIMEOUT: -32004,
  NOT_FOUND: -32005,
  ALREADY_EXISTS: -32006,
  FORBIDDEN: -32007,
  BUSY: -32008,
  FAILED_PRECONDITION: -32009,
  CONFLICT: -32010,
  NOT_SUPPORTED: -32012,
  INTERNAL: -32013,
  UNAVAILABLE: -32014,
  UNAUTHORIZED: -32016,
};

const entry = (
  code: string, ref: string, categories: VortexErrorCode | ErrorRegistryEntry["categories"], retryable = false,
): ErrorRegistryEntry => ({ code, ref, categories: typeof categories === "string" ? [categories] : categories, retryable });

export const ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  // CO: Categories used without a detail code
  entry("INVALID_ARGUMENT", "CO-1008", "INVALID_ARGUMENT"),
  entry("NOT_FOUND", "CO-1015", "NOT_FOUND"),
  entry("ALREADY_EXISTS", "CO-1024", "ALREADY_EXISTS"),
  entry("CONFLICT", "CO-1038", "CONFLICT"),
  entry("FAILED_PRECONDITION", "CO-1040", "FAILED_PRECONDITION"),
  entry("UNAUTHORIZED", "CO-1052", "UNAUTHORIZED"),
  entry("FORBIDDEN", "CO-1067", "FORBIDDEN"),
  entry("UNAVAILABLE", "CO-1078", "UNAVAILABLE", true),
  entry("NOT_SUPPORTED", "CO-1080", "NOT_SUPPORTED"),
  entry("TIMEOUT", "CO-1090", "TIMEOUT", true),
  entry("BUSY", "CO-1107", "BUSY", true),
  entry("INTERNAL", "CO-1112", "INTERNAL"),
  // AP: App, local service, vault, terminals and system file actions
  entry("DAEMON_DISCOVERY_INVALID", "AP-1007", "FAILED_PRECONDITION"),
  entry("DAEMON_START_FAILED", "AP-1018", "UNAVAILABLE", true),
  entry("DAEMON_STOPPED", "AP-1020", "UNAVAILABLE", true),
  entry("PAYLOAD_TOO_LARGE", "AP-1039", "INVALID_ARGUMENT"),
  entry("PROTOCOL_INCOMPATIBLE", "AP-1047", "FAILED_PRECONDITION"),
  entry("TERMINAL_CWD_NOT_FOUND", "AP-1050", "FAILED_PRECONDITION"),
  entry("TERMINAL_START_FAILED", "AP-1065", "UNAVAILABLE", true),
  entry("VAULT_MASTER_KEY_INVALID", "AP-1077", "FAILED_PRECONDITION"),
  entry("TERMINAL_PLATFORM_UNSUPPORTED", "AP-1082", "NOT_SUPPORTED"),
  entry("TRASH_UNAVAILABLE", "AP-1090", "NOT_SUPPORTED"),
  entry("REVEAL_UNAVAILABLE", "AP-1104", "NOT_SUPPORTED"),
  entry("HOST_TOKEN_MISSING", "AP-1115", "FAILED_PRECONDITION"),
  entry("DAEMON_VERSION_NEWER", "AP-1126", "FAILED_PRECONDITION"),
  entry("DAEMON_STOPPING", "AP-1137", "FAILED_PRECONDITION", true),
  entry("OPEN_PATH_UNAVAILABLE", "AP-1148", "NOT_SUPPORTED"),
  entry("UNSAFE_OPEN_BLOCKED", "AP-1159", "FORBIDDEN"),
  entry("LOCAL_FILE_PROTECTED", "AP-1160", "FORBIDDEN"),
  entry("UNOFFICIAL_BUILD", "AP-1170", "FORBIDDEN"),
  // MB: Remote runtime connection and pairing
  entry("MOBILE_PAIRING_INVALID", "MB-1010", "FAILED_PRECONDITION"),
  entry("MOBILE_HOST_IDENTITY_MISMATCH", "MB-1020", "UNAUTHORIZED"),
  entry("MOBILE_DEVICE_REVOKED", "MB-1050", "FORBIDDEN"),
  entry("MOBILE_GATEWAY_DISABLED", "MB-1060", "FAILED_PRECONDITION"),
  entry("MOBILE_INVALID_FRAME", "MB-1070", "INVALID_ARGUMENT"),
  entry("PUSH_PAYLOAD_VIOLATION", "MB-1080", "INVALID_ARGUMENT"),
  entry("MOBILE_DEVICE_LIMIT", "MB-1090", "FAILED_PRECONDITION"),
  entry("REMOTE_SECRET_REVEAL_DISABLED", "MB-1100", "FORBIDDEN"),
  entry("REMOTE_MUTUAL_NOT_OFFERED", "MB-1110", "FORBIDDEN"),
  entry("REMOTE_MUTUAL_SELF_PAIR", "MB-1120", "INVALID_ARGUMENT"),
  entry("NODE_OFFLINE", "MB-1130", "UNAVAILABLE", true),
  entry("REMOTE_FEATURE_UNSUPPORTED", "MB-1140", "FAILED_PRECONDITION"),
  entry("DEVICE_BUSY", "MB-1150", "BUSY", true),
  entry("LANE_NODE_REQUIRES_READ_ONLY", "MB-1160", "INVALID_ARGUMENT"),
  entry("REMOTE_SEAT_NOT_PREPARED", "MB-1170", "NOT_FOUND"),
  entry("REMOTE_WORKSPACE_RECOVERING", "MB-1180", "UNAVAILABLE", true),
  entry("JOB_SUBMITTING", "MB-1190", ["UNAVAILABLE", "BUSY"], true),
  entry("JOB_NOT_FOUND", "MB-1200", "NOT_FOUND"),
  entry("JOB_OUTPUT_EXPIRED", "MB-1210", "NOT_FOUND"),
  entry("JOB_LOG_CURSOR_LOST", "MB-1220", "FAILED_PRECONDITION"),
  entry("JOB_PENDING_INDEX", "MB-1230", "FAILED_PRECONDITION"),
  entry("ASSET_SOURCE_CHANGED", "MB-1240", "FAILED_PRECONDITION"),
  entry("ASSET_DESTINATION_CONFLICT", "MB-1250", "FAILED_PRECONDITION"),
  entry("ASSET_PATH_TRACKED_BY_GIT", "MB-1260", "FAILED_PRECONDITION"),
  // HN: Harnesses and adapters
  entry("ADAPTER_MCP_TRANSPORT_UNSUPPORTED", "HN-1003", "NOT_SUPPORTED"),
  entry("ADAPTER_MCP_UNSUPPORTED", "HN-1010", "NOT_SUPPORTED"),
  entry("ADAPTER_TOOL_FREE_UNSUPPORTED", "HN-1023", "NOT_SUPPORTED"),
  entry("DESKTOP_DIRECTORY_UNSUPPORTED", "HN-1035", "NOT_SUPPORTED"),
  entry("ENTRY_NOT_EXECUTABLE", "HN-1046", ["INVALID_ARGUMENT", "FAILED_PRECONDITION"]),
  entry("HARNESS_UNAVAILABLE", "HN-1053", "FAILED_PRECONDITION"),
  entry("HARNESS_UNCONFIRMED", "HN-1060", "FAILED_PRECONDITION"),
  entry("TUI_RESUME_UNSUPPORTED", "HN-1079", "NOT_SUPPORTED"),
  entry("HARNESS_PATH_MISMATCH", "HN-1089", "FAILED_PRECONDITION"),
  entry("HARNESS_UNCONFIGURED", "HN-1091", "FAILED_PRECONDITION"),
  entry("HARNESS_ENTRY_RELATIVE", "HN-1102", "INVALID_ARGUMENT"),
  entry("HARNESS_ENTRY_NOT_FOUND", "HN-1114", ["INVALID_ARGUMENT", "FAILED_PRECONDITION"]),
  entry("MCP_COMMAND_NOT_FOUND", "HN-1127", ["FAILED_PRECONDITION", "INVALID_ARGUMENT"]),
  entry("MCP_PREVIEW_INVALID_COMMAND", "HN-1138", ["FAILED_PRECONDITION", "INVALID_ARGUMENT"]),
  entry("ACP_INITIALIZE_TIMEOUT", "HN-1140", "TIMEOUT", true),
  entry("ACP_SESSION_OPEN_TIMEOUT", "HN-1150", "TIMEOUT", true),
  // ID: Identities, accounts and logins
  entry("ACCOUNT_IN_USE", "ID-1006", "FAILED_PRECONDITION"),
  entry("ACCOUNT_NOT_FOUND", "ID-1018", "NOT_FOUND"),
  entry("ACCOUNT_TARGET_MISMATCH", "ID-1023", "FAILED_PRECONDITION"),
  entry("IDENTITY_DESKTOP_UNSUPPORTED", "ID-1033", "FAILED_PRECONDITION"),
  entry("IDENTITY_LOGIN_UNSUPPORTED", "ID-1042", ["NOT_SUPPORTED", "FAILED_PRECONDITION"]),
  entry("IDENTITY_TAGS_LIMIT", "ID-1055", "FAILED_PRECONDITION"),
  entry("ID_EXISTS", "ID-1066", "ALREADY_EXISTS"),
  entry("LOGIN_FAILED", "ID-1071", "FAILED_PRECONDITION"),
  entry("LOGIN_REQUIRED", "ID-1086", "FAILED_PRECONDITION"),
  entry("MERGE_STATE_CHANGED", "ID-1090", "CONFLICT"),
  entry("ACCOUNT_POOL_EXHAUSTED", "ID-1103", "FAILED_PRECONDITION", true),
  entry("TOOLING_PROVIDER_UNAVAILABLE", "ID-1110", "FAILED_PRECONDITION"),
  entry("ISOLATED_PROFILE_INVALID", "ID-1120", "FAILED_PRECONDITION"),
  entry("INVALID_AVATAR_URI", "ID-1131", "INVALID_ARGUMENT"),
  entry("SUPPLY_POOL_BLOCKED", "ID-1141", "FAILED_PRECONDITION", true),
  // Shared by project members and tool combinations. Keep the original public reference.
  entry("TOOL_CONFLICT", "AW-1646", "INVALID_ARGUMENT"),
  // GW: Model gateways and text completion
  entry("EMPTY_TEXT_RESPONSE", "GW-1009", "UNAVAILABLE", true),
  entry("GATEWAY_AUTH_FAILED", "GW-1011", "FAILED_PRECONDITION"),
  entry("GATEWAY_DESKTOP_UNSUPPORTED", "GW-1028", "FAILED_PRECONDITION"),
  entry("GATEWAY_ENDPOINT_INVALID", "GW-1034", "FAILED_PRECONDITION"),
  entry("GATEWAY_KEY_DESTINATION_CHANGED", "GW-1040", "FAILED_PRECONDITION"),
  entry("GATEWAY_LEASE_REVOKE_UNCONFIRMED", "GW-1056", "UNAVAILABLE", true),
  entry("GATEWAY_LOGIN_NOT_APPLICABLE", "GW-1069", "FAILED_PRECONDITION"),
  entry("GATEWAY_PROFILE_IN_USE", "GW-1073", "FAILED_PRECONDITION"),
  entry("GATEWAY_PROTOCOL_INCOMPATIBLE", "GW-1081", ["FAILED_PRECONDITION", "NOT_SUPPORTED"]),
  entry("GATEWAY_PROVIDER_UNAVAILABLE", "GW-1098", "FAILED_PRECONDITION"),
  entry("GATEWAY_UPSTREAM_ERROR", "GW-1108", "UNAVAILABLE", true),
  entry("NOT_SUBSCRIPTION_GATEWAY", "GW-1117", "FAILED_PRECONDITION"),
  entry("SUBSCRIPTION_DESTINATION_MISMATCH", "GW-1124", "FAILED_PRECONDITION"),
  entry("SUBSCRIPTION_UNSUPPORTED", "GW-1136", "FAILED_PRECONDITION"),
  entry("TEXT_COMPLETE_CANCELLED", "GW-1143", "UNAVAILABLE"),
  entry("TEXT_COMPLETE_TIMEOUT", "GW-1151", "TIMEOUT", true),
  entry("TOOL_FREE_SUMMARIZER_UNAVAILABLE", "GW-1169", "FAILED_PRECONDITION"),
  entry("GATEWAY_KEY_MISSING", "GW-1177", "FAILED_PRECONDITION"),
  entry("GATEWAY_FORBIDDEN_HEADER", "GW-1180", "INVALID_ARGUMENT"),
  entry("GATEWAY_DUPLICATE_VIRTUAL_MODEL", "GW-1190", "INVALID_ARGUMENT"),
  entry("GATEWAY_LOCKED_MODEL_REQUIRED", "GW-1201", ["INVALID_ARGUMENT", "FAILED_PRECONDITION"]),
  entry("GATEWAY_HARD_THRESHOLD_REQUIRES_FULL_CONTEXT", "GW-1212", "FAILED_PRECONDITION", true),
  // SS: Sessions, workspaces, their files, worktrees and services
  entry("ENTRY_ALREADY_EXISTS", "SS-1006", "ALREADY_EXISTS"),
  entry("LOCATION_REMOVED", "SS-1017", "FAILED_PRECONDITION"),
  entry("MEMBER_NOT_FOUND", "SS-1021", "NOT_FOUND"),
  entry("NATIVE_MODE_CHANGED", "SS-1038", "FAILED_PRECONDITION"),
  entry("RECORD_NOT_FOUND", "SS-1045", "NOT_FOUND"),
  entry("RECOVERY_CONFIRM_REQUIRED", "SS-1057", "FAILED_PRECONDITION"),
  entry("SESSION_RECORD_CONFLICT", "SS-1065", "CONFLICT"),
  entry("SESSION_RECORD_MISSING", "SS-1072", "FAILED_PRECONDITION"),
  entry("SESSION_ROUTE_CHANGED", "SS-1085", "FAILED_PRECONDITION"),
  entry("WORKSPACE_NOT_FOUND", "SS-1094", ["NOT_FOUND", "FAILED_PRECONDITION"]),
  entry("WORKTREE_NOT_LINKED", "SS-1101", "FAILED_PRECONDITION"),
  entry("GIT_NOT_INSTALLED", "SS-1118", "FAILED_PRECONDITION"),
  entry("GIT_NOT_REPO", "SS-1122", "FAILED_PRECONDITION"),
  entry("GIT_BRANCH_OR_DIR_CONFLICT", "SS-1136", "FAILED_PRECONDITION"),
  entry("WORKTREE_DIR_EXISTS", "SS-1143", "INVALID_ARGUMENT"),
  entry("PORT_CONFLICT", "SS-1159", "CONFLICT"),
  entry("PORT_RANGE_EXHAUSTED", "SS-1168", "CONFLICT"),
  entry("SERVICE_MANAGED_PORT", "SS-1175", "FAILED_PRECONDITION"),
  entry("SERVICE_NOT_FOUND", "SS-1183", "NOT_FOUND"),
  entry("SERVICE_START_FAILED", "SS-1197", "FAILED_PRECONDITION"),
  entry("DEFAULT_WORKSPACES_DIR_INVALID", "SS-1204", "INVALID_ARGUMENT"),
  entry("SKILL_MISSING_ENTRYPOINT", "SS-1215", "INVALID_ARGUMENT"),
  entry("EXPORT_DEST_EXISTS", "SS-1226", ["FAILED_PRECONDITION", "ALREADY_EXISTS"]),
  entry("SANDBOX_WRITE_PATH_MISSING", "SS-1230", "INVALID_ARGUMENT"),
  entry("SANDBOX_WRITE_PATH_PROTECTED", "SS-1240", "INVALID_ARGUMENT"),
  entry("WORKSPACE_FILE_NOT_FOUND", "SS-1250", "NOT_FOUND"),
  entry("MEMBER_CWD_OUTSIDE_WORKSPACE", "SS-1260", "INVALID_ARGUMENT"),
  entry("INVALID_WORKSPACE_SANDBOX_POLICY", "SS-1270", "INVALID_ARGUMENT"),
  entry("INVALID_SESSION_SANDBOX", "SS-1280", "INVALID_ARGUMENT"),
  entry("WORKSPACE_SANDBOX_UNAVAILABLE", "SS-1290", "FAILED_PRECONDITION"),
  // NW: Network routing and the proxy kernel
  entry("PROXY_IMPORT_TOKEN_EXPIRED", "NW-1005", "FAILED_PRECONDITION"),
  entry("PROXY_KERNEL_DOWNLOAD_FAILED", "NW-1018", ["UNAVAILABLE", "FAILED_PRECONDITION"], true),
  entry("PROXY_KERNEL_INSTALLING", "NW-1022", "BUSY", true),
  entry("PROXY_KERNEL_INVALID_BINARY", "NW-1038", "INVALID_ARGUMENT"),
  entry("PROXY_KERNEL_MISSING", "NW-1047", "UNAVAILABLE"),
  entry("PROXY_KERNEL_SHA256_MISMATCH", "NW-1052", "FAILED_PRECONDITION"),
  entry("PROXY_KERNEL_START_FAILED", "NW-1062", "UNAVAILABLE", true),
  entry("PROXY_KERNEL_UNSUPPORTED_PLATFORM", "NW-1073", "NOT_SUPPORTED"),
  entry("PROXY_NODE_SECRET_MISSING", "NW-1088", "FAILED_PRECONDITION"),
  entry("INVALID_PROXY_ROUTE_PATTERN", "NW-1091", "INVALID_ARGUMENT"),
  entry("MARKET_MIRROR_URL_INVALID", "NW-1102", "INVALID_ARGUMENT"),
  entry("INVALID_EGRESS_POLICY", "NW-1110", "INVALID_ARGUMENT"),
  // PL: Plugins, the market and channels
  entry("CHANNEL_RESUME_PENDING", "PL-1000", "FAILED_PRECONDITION", true),
  entry("COMMUNITY_SANDBOX_UNSUPPORTED", "PL-1016", "FAILED_PRECONDITION"),
  entry("MARKET_LOGIN_REQUIRED", "PL-1027", "FAILED_PRECONDITION"),
  entry("PLUGIN_DIGEST_MISMATCH", "PL-1030", "FORBIDDEN"),
  entry("PLUGIN_DOWNGRADE_BLOCKED", "PL-1047", "FAILED_PRECONDITION"),
  entry("PLUGIN_PUBLISHER_UNTRUSTED", "PL-1056", "FORBIDDEN"),
  entry("PLUGIN_REVOKED", "PL-1066", "FORBIDDEN"),
  entry("PLUGIN_SIGNATURE_INVALID", "PL-1073", "FORBIDDEN"),
  entry("PREVIEW_CHANGED", "PL-1086", "FAILED_PRECONDITION"),
  entry("PUBLISHER_KEY_INACTIVE", "PL-1098", "FORBIDDEN"),
  entry("RELEASE_YANKED", "PL-1101", "FORBIDDEN"),
  entry("REVOCATION_AUTHORITY_MISSING", "PL-1113", "FORBIDDEN"),
  entry("UPSTREAM_CHANGED", "PL-1122", "FAILED_PRECONDITION"),
  entry("PUBLISHER_RESERVED_PREFIX", "PL-1134", ["INVALID_ARGUMENT", "FORBIDDEN"]),
  entry("PUBLISHER_INVALID_PEM", "PL-1145", "INVALID_ARGUMENT"),
  entry("PLUGIN_HOT_UPDATE_MANIFEST_INVALID", "PL-1150", "INVALID_ARGUMENT"),
  entry("PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID", "PL-1160", "FORBIDDEN"),
  entry("PLUGIN_HOT_UPDATE_MANIFEST_REPLAY", "PL-1170", "FAILED_PRECONDITION"),
  entry("PLUGIN_HOT_UPDATE_PLAN_STALE", "PL-1180", "FAILED_PRECONDITION"),
  entry("PLUGIN_HOT_UPDATE_NATIVE_HELPER", "PL-1200", "FAILED_PRECONDITION"),
  entry("PLUGIN_HOT_UPDATE_QUARANTINED", "PL-1210", "FAILED_PRECONDITION"),
  entry("PLUGIN_HOT_UPDATE_CHECK_FAILED", "PL-1220", "UNAVAILABLE", true),
  entry("PLUGIN_HOT_UPDATE_DOWNLOAD_FAILED", "PL-1230", "UNAVAILABLE", true),
  entry("PLUGIN_HOT_UPDATE_APPLY_FAILED", "PL-1240", "FAILED_PRECONDITION", true),
  entry("PLUGIN_HOT_UPDATE_GATEWAY_PORT_NOT_RETAINED", "PL-1250", "FAILED_PRECONDITION"),
];

const registryKey = Symbol.for("vortex-of-ai.error-registry");
const registryGlobal = globalThis as typeof globalThis & {
  [registryKey]?: { byCode: Map<string, ErrorRegistryEntry>; byRef: Map<string, ErrorRegistryEntry> };
};
// The bundled worker and its plugin can load separate copies of the contracts.
const { byCode, byRef } = registryGlobal[registryKey] ??= { byCode: new Map(), byRef: new Map() };
for (const item of ERROR_REGISTRY) {
  if (byCode.has(item.code) || byRef.has(item.ref)) continue;
  byCode.set(item.code, item);
  byRef.set(item.ref, item);
}
const REF = /^[A-Z]{2}-\d{4}$/;

/** Registers the plugin's issued references without changing existing entries. */
export function registerErrorRefs(entries: readonly ErrorRegistryEntry[]): void {
  const pendingCodes = new Map<string, ErrorRegistryEntry>();
  const pendingRefs = new Map<string, ErrorRegistryEntry>();
  for (const item of entries) {
    if (typeof item.code !== "string" || !item.code.trim()) throw new Error("An error registry code must be nonempty.");
    if (typeof item.ref !== "string" || !REF.test(item.ref)) throw new Error(`Invalid error reference for ${item.code}.`);
    if (!Array.isArray(item.categories) || !item.categories.length ||
        [...item.categories].some((category) => typeof category !== "string" || !Object.hasOwn(ERROR_RPC_CODES, category))) {
      throw new Error(`Invalid error categories for ${item.code}.`);
    }
    const existing = byCode.get(item.code) ?? pendingCodes.get(item.code);
    if (existing) {
      if (existing.ref !== item.ref) throw new Error(`Error code ${item.code} already has a different reference.`);
      continue;
    }
    if (byRef.has(item.ref) || pendingRefs.has(item.ref)) {
      throw new Error(`Error reference ${item.ref} already belongs to another code.`);
    }
    pendingCodes.set(item.code, item);
    pendingRefs.set(item.ref, item);
  }
  for (const [code, item] of pendingCodes) byCode.set(code, item);
  for (const [ref, item] of pendingRefs) byRef.set(ref, item);
}

export function findErrorEntry(code: unknown): ErrorRegistryEntry | undefined {
  return typeof code === "string" ? byCode.get(code) : undefined;
}

type ErrorLike = { readonly code?: unknown; readonly details?: unknown } | null | undefined;

/**
 * The reference for a specific error: an explicit `details.ref` (plugins issue their own), else the
 * entry for `details.code`. Errors identified only by their category have none.
 */
export function detailErrorRef(error: ErrorLike): string | undefined {
  const details = error?.details !== null && typeof error?.details === "object" ? error.details as Record<string, unknown> : undefined;
  if (typeof details?.ref === "string" && REF.test(details.ref)) return details.ref;
  const item = findErrorEntry(details?.code);
  return item && !Object.hasOwn(ERROR_RPC_CODES, item.code) ? item.ref : undefined;
}

/** The reference for any error-like value, falling back to the entry for its category. */
export function errorRef(error: ErrorLike): string | undefined {
  return detailErrorRef(error) ?? findErrorEntry(error?.code)?.ref;
}
