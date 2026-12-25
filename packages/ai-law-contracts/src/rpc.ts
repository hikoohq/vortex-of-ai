import { ERROR_REGISTRY, ERROR_RPC_CODES, errorRef, findErrorEntry } from "./error-registry.js";
import { VortexError, isVortexError, type VortexErrorCode } from "./errors.js";
import type { OfficialPrivilege } from "./plugin.js";

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: {
    vortexCode?: VortexErrorCode;
    /** The detail code, or the category when the error has none. */
    code?: string;
    /** The public error reference, such as `GW-1040`. */
    ref?: string;
    details?: Record<string, unknown> | string;
    [key: string]: unknown;
  } | string;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  APPLICATION_ERROR: -32000,
} as const;

export type RpcCallerKind = "host" | "plugin" | "ui" | "cli" | "member";
export type RpcWindowKind = "host" | "embedded" | "standalone";
export const HOST_MCP_BY_SCOPE = {
  member: "hikoo-group-chat",
  secretary: "hikoo-secretary",
  relay: "hikoo-relay",
} as const;
export type HostMcpName = (typeof HOST_MCP_BY_SCOPE)[keyof typeof HOST_MCP_BY_SCOPE];
export type MarketPage = "skill" | "mcp" | "hand" | "secretary" | "channel" | "templates" | "gate" | "harness" | "identity";
export interface MarketCaller {
  readonly page: MarketPage;
  readonly document: string;
}
export const MARKET_CAPABILITY = "market";
export const EVALUATION_CAPABILITY = "evaluation";
export const MARKET_PLUGIN_ID = "hikoo.market";
/** Capabilities whose default/explicit provider resolution requires a daemon-verified official privilege. */
export const PRIVILEGED_CAPABILITIES: Readonly<Record<string, OfficialPrivilege>> = {
  [MARKET_CAPABILITY]: "market",
  [EVALUATION_CAPABILITY]: "evaluation",
  groups: "groups",
  gateway: "gateway",
};
export const isMarketBrowseMethod = (method: unknown) =>
  method === "market.list" || method === "market.preview" || method === "market.install";
export const isMarketScopedMethod = (method: unknown) =>
  isMarketBrowseMethod(method) || method === "market.uninstall" || method === "market.adopted.list";

export function isMarketCaller(caller: RpcCallContext): boolean {
  const market = caller.marketCaller;
  if (!market || typeof market.document !== "string" || !market.document || market.document.length > 256) return false;
  if (caller.callerKind === "host") return caller.callerId === "host" && market.page === "harness";
  if (caller.callerKind !== "ui") return false;
  switch (caller.callerId) {
    case "hikoo.hand-of-ai": return market.page === "skill" || market.page === "mcp" || market.page === "hand";
    case "hikoo.as-ai-has-written": return market.page === "secretary" || market.page === "channel" || market.page === "templates";
    case "hikoo.gate-of-ai": return market.page === "gate";
    case "hikoo.path-of-ai": return market.page === "identity" || market.page === "harness";
    default: return false;
  }
}

export interface RpcCallContext {
  readonly callerId: string;
  readonly callerKind: RpcCallerKind;
  /** Assigned by the daemon to the authenticated CLI socket. */
  readonly connectionId?: string;
  readonly windowKind?: RpcWindowKind;
  /** Verified official privileges assigned by ThroneRuntime for plugin-to-plugin calls; untrusted callers cannot forge this. */
  readonly callerPrivileges?: readonly OfficialPrivilege[];
  readonly member?: {
    scope?: keyof typeof HOST_MCP_BY_SCOPE;
    workspaceId: string;
    memberId: string;
    recordId: string;
    ownerPluginId: string;
    hostMcpName?: HostMcpName;
  };
  /** Version of the plugin UI that issued this call, bound by the shell. */
  readonly expectedPluginVersion?: string;
  /** Set by the authenticated shell for Market of AI calls. */
  readonly marketCaller?: MarketCaller;
  /** Assigned by the daemon to its authenticated terminal transport. */
  readonly terminalPeer?: { connectionId: string; webContentsId?: number };
}

export type RpcHandler = (
  params: Record<string, unknown>,
  context?: RpcCallContext,
) => Promise<unknown> | unknown;

export interface RpcInvoker {
  call<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult>;
  notify?(method: string, params?: Record<string, unknown>): void;
}

const rpcSystemCodes = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EACCES", "EPERM", "ENOENT", "ENOSPC"]);

function systemCodeOf(error: unknown): string | undefined {
  for (let depth = 0; depth <= 2 && error && typeof error === "object"; depth++) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && rpcSystemCodes.has(code)) return code;
    error = cause;
  }
}

const rpcCategories = new Map<number, VortexErrorCode>(
  (Object.entries(ERROR_RPC_CODES) as [VortexErrorCode, number][]).map(([category, code]) => [code, category]));
const CATEGORY_REFS = new Set(ERROR_REGISTRY.filter(({ code }) => Object.hasOwn(ERROR_RPC_CODES, code)).map(({ ref }) => ref));

export function toJsonRpcError(error: unknown): JsonRpcErrorObject {
  if (isVortexError(error)) {
    const detailCode = error.details?.code;
    const ref = errorRef(error);
    return {
      code: ERROR_RPC_CODES[error.code] ?? JSON_RPC_ERRORS.APPLICATION_ERROR,
      message: error.message,
      data: {
        vortexCode: error.code,
        code: typeof detailCode === "string" ? detailCode : error.code,
        ...(ref && { ref }),
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  const sysCode = systemCodeOf(error);
  return {
    code: JSON_RPC_ERRORS.INTERNAL_ERROR,
    message: "Internal error.",
    data: { vortexCode: "INTERNAL", code: "INTERNAL", ref: errorRef({ code: "INTERNAL" }), ...(sysCode && { details: { sysCode } }) },
  };
}

export function fromJsonRpcError(error: JsonRpcErrorObject): VortexError {
  const dataRecord =
    error.data !== null && typeof error.data === "object" && !Array.isArray(error.data)
      ? (error.data as Record<string, unknown>)
      : undefined;
  const vortexCode = typeof dataRecord?.vortexCode === "string"
    ? (dataRecord.vortexCode as VortexError["code"])
    : undefined;
  if (vortexCode) {
    let details = dataRecord?.details as Record<string, unknown> | undefined;
    const ref = dataRecord?.ref;
    if (typeof ref === "string" && /^[A-Z]{2}-\d{4}$/.test(ref) && !CATEGORY_REFS.has(ref) &&
        findErrorEntry(details?.code)?.ref !== ref) {
      if (details === undefined) details = { ref };
      else if (details !== null && typeof details === "object" && details.ref === undefined) {
        const prototype = Object.getPrototypeOf(details);
        if (prototype === Object.prototype || prototype === null) details = { ...details, ref };
      }
    }
    return new VortexError(vortexCode, error.message, details);
  }
  const details: Record<string, unknown> | undefined =
    error.data === undefined
      ? undefined
      : dataRecord ?? { raw: error.data };
  if (error.code === JSON_RPC_ERRORS.INVALID_PARAMS) {
    return new VortexError("INVALID_ARGUMENT", error.message, details);
  }
  if (error.code === JSON_RPC_ERRORS.METHOD_NOT_FOUND) {
    return new VortexError("NOT_SUPPORTED", error.message, details);
  }
  return new VortexError(rpcCategories.get(error.code) ?? "INTERNAL", error.message, details);
}

/** Internal resource ownership includes the authenticated caller category. */
export function callerKey(caller: RpcCallContext): string {
  return caller.callerKind + ':' + caller.callerId;
}
