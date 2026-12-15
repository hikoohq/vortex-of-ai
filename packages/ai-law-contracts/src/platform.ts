import { forbidden, invalidArgument } from "./errors.js";
import type { OfficialPrivilege } from "./plugin.js";

export const PLATFORM_ACCOUNT_CHANGED_EVENT = "platform.account.changed" as const;
export const PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT = "platform.contribution.auth.changed" as const;

/**
 * Opaque scenario reference passed across the evaluation -> market boundary
 * as a Step 1 -> Step 2 UI receipt (never persisted into published template packages).
 * Market validates only structural shape and never parses scenario semantics.
 */
export interface ScenarioRef {
  readonly id: string;
  readonly version?: string;
  readonly commit?: string;
  readonly privateScenarioId?: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly name?: string;
}

const SCENARIO_REF_ID = /^(?:scenarios\/)?[a-z0-9][a-z0-9_-]{0,79}$/;
const ASSESSMENT_PACKAGE_ID = /^(?:scenarios|judges)\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;
const SHA1_HEX = /^[a-f0-9]{40}$/;
const GIT_COMMIT_HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const UUID_V4_LIKE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const DRAFT_ID = /^[A-Za-z0-9_-]{1,80}$/;

function optionalSafeString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
}

/** Validate and normalize an opaque L0 ScenarioRef without inspecting scenario content. */
export function normalizeScenarioRef(value: unknown): ScenarioRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const id = optionalSafeString(raw.id, 100);
  if (!id || !SCENARIO_REF_ID.test(id)) return undefined;
  const version = optionalSafeString(raw.version, 80);
  if (version !== undefined && !SEMVER.test(version)) return undefined;
  const commit = optionalSafeString(raw.commit, 40)?.toLowerCase();
  if (commit !== undefined && !SHA1_HEX.test(commit)) return undefined;
  const privateScenarioId = optionalSafeString(raw.privateScenarioId, 64)?.toLowerCase();
  if (privateScenarioId !== undefined && !UUID_V4_LIKE.test(privateScenarioId)) return undefined;
  const prNumber = typeof raw.prNumber === "number" && Number.isInteger(raw.prNumber) && raw.prNumber > 0
    ? raw.prNumber
    : undefined;
  const prUrl = optionalSafeString(raw.prUrl, 512);
  if (prUrl !== undefined && !/^https?:\/\//i.test(prUrl)) return undefined;
  const name = optionalSafeString(raw.name, 160);
  return {
    id,
    ...(version !== undefined ? { version } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(privateScenarioId !== undefined ? { privateScenarioId } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

/** L0 install intent routed by the shell to the active `market` capability destination. */
export interface MarketInstallIntent {
  readonly pageId: "market";
  readonly tab: "market";
  readonly itemId: string;
  readonly intentId: string;
  readonly intentVersion: string;
  readonly intentCommit: string;
}

/** L0 publish intent routed by the shell to the active `market` capability destination. */
export interface MarketPublishIntent {
  readonly pageId: "market";
  readonly tab: "publish";
  readonly action: string;
  readonly itemId?: string;
  readonly companionScenarioRef?: ScenarioRef;
  readonly returnPageId?: string;
}

export type PlatformEndpointPrivilege = Extract<OfficialPrivilege, "market" | "evaluation">;

export interface PlatformEndpointSpec {
  readonly method: "GET" | "POST";
  readonly requiredPrivilege: PlatformEndpointPrivilege;
  readonly pathTemplate: string;
  readonly pathParams?: Readonly<Record<string, RegExp>>;
  readonly allowedQueryKeys?: readonly string[];
  readonly requiredQueryKeys?: readonly string[];
  readonly queryPatterns?: Readonly<Record<string, RegExp>>;
  /** Whether request may use confined local bodyFile / responseFile transport. */
  readonly allowFileIo?: boolean;
  /** Whether request requires an explicit expectedUserId bound to the active session. */
  readonly requireUserBinding?: boolean;
  /** Whether request requires an explicit visibility ("private" | "public") field in JSON body. */
  readonly requireExplicitVisibility?: boolean;
  /** Whether endpoint is unauthenticated public metadata (no bearer token attached). */
  readonly anonymous?: boolean;
}

const SAFE_QUERY_VALUE = /^[^\x00-\x1f\x7f]{1,200}$/;

/**
 * Authoritative L0 policy table of named Hikoo platform endpoints.
 * The kernel (`PlatformAccountGateway`) enforces these rules strictly by caller privilege;
 * plugins call endpoints by name and can never supply arbitrary paths or self-declare allowlists.
 */
export const PLATFORM_ENDPOINTS = {
  // ---- Market privilege family (/api/me, /api/market/*) ----
  "market.me": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/me",
  },
  "market.taxonomy": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/taxonomy",
    allowedQueryKeys: ["include"],
    queryPatterns: { include: /^identity_targets$/ },
  },
  "market.avatars.upload": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/avatars",
  },
  "market.submissions.templateIdentities": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/template/identities",
  },
  "market.submissions.communityStatus": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/community/status",
  },
  "market.submissions.identityBase": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/identity/base",
    allowedQueryKeys: ["id"],
    queryPatterns: { id: SAFE_QUERY_VALUE },
  },
  "market.submissions.templateBase": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/template/base",
    allowedQueryKeys: ["id", "type"],
    queryPatterns: { id: SAFE_QUERY_VALUE, type: SAFE_QUERY_VALUE },
  },
  "market.submissions.inspect": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/inspect",
  },
  "market.submissions.mcpInspect": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/mcp/inspect",
  },
  "market.submissions.preview": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/preview",
    allowedQueryKeys: ["view"],
    queryPatterns: { view: /^desktop$/ },
    allowFileIo: true,
  },
  "market.submissions.get": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/:draftId",
    pathParams: { draftId: DRAFT_ID },
    allowedQueryKeys: ["view"],
    queryPatterns: { view: /^desktop$/ },
    allowFileIo: true,
  },
  "market.submissions.confirm": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/submissions/:draftId/confirm",
    pathParams: { draftId: DRAFT_ID },
    allowFileIo: true,
  },
  "market.contributions.preview": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/contributions/preview",
    allowedQueryKeys: ["view"],
    queryPatterns: { view: /^desktop$/ },
    allowFileIo: true,
  },
  "market.contributions.get": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/contributions/:draftId",
    pathParams: { draftId: DRAFT_ID },
    allowedQueryKeys: ["view"],
    queryPatterns: { view: /^desktop$/ },
    allowFileIo: true,
  },
  "market.contributions.confirm": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/contributions/:draftId/confirm",
    pathParams: { draftId: DRAFT_ID },
    allowFileIo: true,
  },
  "market.contributions.authorization": {
    method: "GET",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/contributions/:draftId/authorization",
    pathParams: { draftId: DRAFT_ID },
  },
  "market.contributions.authorize": {
    method: "POST",
    requiredPrivilege: "market",
    pathTemplate: "/api/market/contributions/:draftId/authorize",
    pathParams: { draftId: DRAFT_ID },
  },

  // ---- Evaluation privilege family (/api/eval/*) ----
  "eval.scenarios.list": {
    method: "GET",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/scenarios",
    anonymous: true,
  },
  "eval.judge.latest": {
    method: "GET",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/judge/latest",
    anonymous: true,
  },
  "eval.assessmentPackage": {
    method: "GET",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/assessment-package",
    allowedQueryKeys: ["id", "commit_sha", "version"],
    requiredQueryKeys: ["id", "commit_sha"],
    queryPatterns: {
      id: ASSESSMENT_PACKAGE_ID,
      commit_sha: GIT_COMMIT_HEX,
      version: SEMVER,
    },
    anonymous: true,
  },
  "eval.runs.create": {
    method: "POST",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/runs",
    requireUserBinding: true,
    requireExplicitVisibility: true,
  },
  "eval.runs.get": {
    method: "GET",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/runs/:runId",
    pathParams: { runId: UUID_V4_LIKE },
    requireUserBinding: true,
  },
  "eval.runs.complete": {
    method: "POST",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/runs/:runId/complete",
    pathParams: { runId: UUID_V4_LIKE },
    requireUserBinding: true,
  },
  "eval.privateScenarios.list": {
    method: "GET",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/private-scenarios",
    requireUserBinding: true,
  },
  "eval.privateScenarios.get": {
    method: "GET",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/private-scenarios/:scenarioId",
    pathParams: { scenarioId: UUID_V4_LIKE },
    allowedQueryKeys: ["version", "content_sha256"],
    requiredQueryKeys: ["version", "content_sha256"],
    queryPatterns: {
      version: SEMVER,
      content_sha256: SHA256_HEX,
    },
    requireUserBinding: true,
  },
  "eval.privateScenarios.sync": {
    method: "POST",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/private-scenarios",
    requireUserBinding: true,
  },
  "eval.privateScenarios.contributionPreview": {
    method: "POST",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/private-scenarios/:scenarioId/contributions/preview",
    pathParams: { scenarioId: UUID_V4_LIKE },
    requireUserBinding: true,
  },
  "eval.privateScenarios.contributionConfirm": {
    method: "POST",
    requiredPrivilege: "evaluation",
    pathTemplate: "/api/eval/private-scenarios/:scenarioId/contributions/:draftId/confirm",
    pathParams: { scenarioId: UUID_V4_LIKE, draftId: UUID_V4_LIKE },
    requireUserBinding: true,
  },
} as const satisfies Record<string, PlatformEndpointSpec>;

export type PlatformEndpointId = keyof typeof PLATFORM_ENDPOINTS;

export interface PlatformAccountRequestParams {
  endpoint: PlatformEndpointId;
  pathParams?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  bodyFile?: string;
  responseFile?: string;
  expectedUserId?: string;
}

export interface ResolvedPlatformEndpoint {
  readonly endpoint: PlatformEndpointId;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly spec: PlatformEndpointSpec;
}

export function isPlatformEndpointId(value: unknown): value is PlatformEndpointId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PLATFORM_ENDPOINTS, value);
}

/**
 * Resolve a named L0 platform endpoint + validated pathParams/query into a concrete HTTP path.
 * Throws `forbidden` for unknown endpoints and `invalidArgument` for invalid parameters.
 */
export function resolvePlatformEndpoint(
  endpoint: unknown,
  pathParams?: unknown,
  query?: unknown,
): ResolvedPlatformEndpoint {
  if (!isPlatformEndpointId(endpoint)) {
    throw forbidden(`Platform endpoint "${String(endpoint ?? "")}" is not permitted.`);
  }
  const spec: PlatformEndpointSpec = PLATFORM_ENDPOINTS[endpoint];

  const paramMap = pathParams === undefined
    ? {}
    : (pathParams && typeof pathParams === "object" && !Array.isArray(pathParams)
      ? (pathParams as Record<string, unknown>)
      : (() => { throw invalidArgument(`Platform endpoint "${endpoint}" pathParams must be an object.`); })());

  const expectedParams = spec.pathParams ?? {};
  const expectedParamKeys = Object.keys(expectedParams);
  for (const key of Object.keys(paramMap)) {
    if (!Object.prototype.hasOwnProperty.call(expectedParams, key)) {
      throw invalidArgument(`Unexpected path parameter "${key}" for platform endpoint "${endpoint}".`);
    }
  }

  let resolvedPath = spec.pathTemplate;
  for (const key of expectedParamKeys) {
    const raw = paramMap[key];
    if (typeof raw !== "string" || !expectedParams[key].test(raw)) {
      throw invalidArgument(`Invalid path parameter "${key}" for platform endpoint "${endpoint}".`);
    }
    resolvedPath = resolvedPath.replace(`:${key}`, raw);
  }

  const queryMap = query === undefined
    ? {}
    : (query && typeof query === "object" && !Array.isArray(query)
      ? (query as Record<string, unknown>)
      : (() => { throw invalidArgument(`Platform endpoint "${endpoint}" query must be an object.`); })());

  const allowedKeys = new Set(spec.allowedQueryKeys ?? []);
  const requiredKeys = spec.requiredQueryKeys ?? [];
  const patterns = spec.queryPatterns ?? {};
  const searchParams = new URLSearchParams();

  for (const [key, raw] of Object.entries(queryMap)) {
    if (raw === undefined) continue;
    if (!allowedKeys.has(key)) {
      throw invalidArgument(`Unsupported query parameter "${key}" for platform endpoint "${endpoint}".`);
    }
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 200) {
      throw invalidArgument(`Invalid query parameter "${key}" for platform endpoint "${endpoint}".`);
    }
    if (key === "version" && raw.length > 80) {
      throw invalidArgument(`Query parameter "version" exceeds max length for platform endpoint "${endpoint}".`);
    }
    const pattern = patterns[key];
    if (pattern && !pattern.test(raw)) {
      throw invalidArgument(`Invalid value for query parameter "${key}" on platform endpoint "${endpoint}".`);
    }
    searchParams.set(key, raw);
  }

  for (const reqKey of requiredKeys) {
    if (!searchParams.has(reqKey)) {
      throw invalidArgument(`Missing required query parameter "${reqKey}" for platform endpoint "${endpoint}".`);
    }
  }

  const qs = searchParams.toString();
  return {
    endpoint,
    method: spec.method,
    path: qs ? `${resolvedPath}?${qs}` : resolvedPath,
    spec,
  };
}
