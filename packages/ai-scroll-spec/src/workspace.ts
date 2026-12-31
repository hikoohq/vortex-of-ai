import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import {
  failedPrecondition, invalidArgument, isExecutionPermissionMode, isLockedSupplyModelId, isReservedGroupLaneId, isSensitiveTransferFilename,
  isSupplyEntryId, isValidHikooId,
  MAX_WORKSPACE_CLONED_PATHS, MOBILE_HOST_ID, nativeHarnessAccountId,
  SANDBOX_EGRESS_MODES, SANDBOX_FILE_SCOPES, SANDBOX_LOCAL_PORT_MODES,
  validateWorkspaceRelativeMemberCwd,
  type ExecutionPermissionMode, type SandboxPolicy, type WorkspaceHistorianConfig, type WorkspaceOwnership, type WorkspacePortRange,
  type SupplyEntryId, type WorkspaceServiceProtocol, type WorkspaceServiceSpec,
} from "@hikoo-core/ai-law-contracts";
import { checkId, object, parseSelections, parseSessionRoute, resolveEffectivePermissionMode, string, versioned, type Document, type Selection } from "./model.js";
import { shortLine, validateAvatarUri } from "./primitives.js";
import { validateDomainPatterns } from "./network-patterns.js";
import { workspaceRelativePath } from "./workspace-path.js";

export type { WorkspaceHistorianConfig };
export { RESERVED_GROUP_MEMBER_IDS, validateWorkspaceRelativeMemberCwd } from "@hikoo-core/ai-law-contracts";
export { MAX_WORKSPACE_CLONED_PATHS, type WorkspaceCreateTargetInput, type WorkspaceInspectTargetsResult,
  type WorkspaceOwnership, type WorkspaceTargetMode } from "@hikoo-core/ai-law-contracts";
export {
  DEFAULT_PORT_RANGE, WORKSPACE_SERVICES_CHANGED_EVENT,
  type WorkspacePortLease, type WorkspacePortLeaseKind, type WorkspacePortRange,
  type WorkspaceServiceLogLine, type WorkspaceServicePortSpec, type WorkspaceServiceProtocol,
  type WorkspaceServiceSnapshot, type WorkspaceServiceSpec, type WorkspaceServiceStatus,
  type WorkspaceServicesChangedEvent, type WorkspaceServicesRpc,
} from "@hikoo-core/ai-law-contracts";
export interface WorkspaceRepo extends Document { id: string; path: string; defaultBranch?: string }
export interface WorkspaceClonedEntry extends Document {
  /** Canonical POSIX path relative to the workspace root. */
  path: string;
  /** Absolute path of the original material. */
  clonedFrom: string;
  clonedAt: string;
}
export type WorkspaceRepoProvenance =
  | { origin: "cloned"; clonedFrom: string; clonedAt: string }
  | { origin: "mounted" };
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export type WorkspaceCowPolicy = "auto" | "copy";
export interface WorkspaceSandboxPolicy extends Document, SandboxPolicy {}
export interface WorkspaceAssetDirSpec {
  id: string;
  path: string;
  nodeIds?: string[];
  hostMountKey?: string;
}
export interface WorkspaceFile extends Document {
  specVersion: string;
  id: string;
  name: string;
  repos: WorkspaceRepo[];
  ownership?: WorkspaceOwnership;
  clonedPaths?: WorkspaceClonedEntry[];
  mountedPaths?: string[];
  description?: string;
  archived?: boolean;
  cowPolicy?: WorkspaceCowPolicy;
  defaultClonePaths?: string[];
  exportExcludes?: string[];
  historian?: WorkspaceHistorianConfig;
  sandbox?: WorkspaceSandboxPolicy;
  portRange?: WorkspacePortRange;
  services?: WorkspaceServiceSpec[];
  assetDirs?: WorkspaceAssetDirSpec[];
}

const transferControlDirs = new Set([".hikoo", "docs", "worktrees", "lanes", ".git", "node_modules"]);
const transferControlSegments = new Set([".hikoo", ".git", "node_modules"]);

export function workspaceTransferPath(value: unknown): string {
  const path = workspaceRelativePath(value);
  if (path.split("/").some((part, index) =>
      (index === 0 ? transferControlDirs : transferControlSegments).has(part.toLowerCase()) || isSensitiveTransferFilename(part) ||
      /[<>:"|?*\p{Cc}]/u.test(part) || /[ .]$/.test(part) ||
      /^(?:aux|con|nul|prn|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)))
    throw invalidArgument("Expected a portable non-sensitive transfer path.");
  return path;
}

export function validateWorkspaceAssetDirs(value: unknown): WorkspaceAssetDirSpec[] {
  const entries = value === undefined ? [] : array(value, "assetDirs");
  const ids = new Set<string>(), paths: string[] = [];
  return entries.map(entry => {
    const row = object(entry, "assetDirs entry");
    const id = checkId(row.id), path = workspaceTransferPath(row.path);
    const key = path.normalize("NFC").toLowerCase();
    if (ids.has(id.toLowerCase()) || paths.some(other => key === other || key.startsWith(other + "/") || other.startsWith(key + "/")))
      throw invalidArgument("Asset IDs must be unique and asset paths must not overlap.");
    ids.add(id.toLowerCase());
    paths.push(key);
    const nodeIds = row.nodeIds === undefined ? undefined : array(row.nodeIds, "assetDirs.nodeIds").map(value => {
      if (typeof value !== "string" || !MOBILE_HOST_ID.test(value)) throw invalidArgument("Invalid asset subscriber node ID.");
      return value;
    });
    const hostMountKey = row.hostMountKey === undefined ? undefined : checkId(row.hostMountKey);
    return { id, path, ...(nodeIds && { nodeIds }), ...(hostMountKey && { hostMountKey }) };
  });
}

/**
 * Resolves effective workspace archived state with legacy compatibility:
 * explicit `workspace.archived` wins; otherwise falls back to bound group
 * completion (`completed`) or sidebar archive preference.
 */
export function resolveWorkspaceArchived(
  workspace?: Pick<WorkspaceFile, "archived"> | null,
  groupLifecycle?: string | null,
  listArchived = false,
): boolean {
  if (typeof workspace?.archived === "boolean") return workspace.archived;
  return groupLifecycle === "completed" || Boolean(listArchived);
}
export interface GroupMember extends Document {
  id: string; name: string; identity?: string; harness?: string; role: string; cwd?: string;
  nodeId?: string;
  laneId?: string;
  instructions?: string; tools?: Selection[];
  permissionMode?: ExecutionPermissionMode;
  overrideName?: string; overrideAvatar?: string;
}
export interface GroupLane {
  id: string;
  name: string;
  executionNodeId?: string;
  branch?: string;
  targetEnvIds?: string[];
}
export interface Group extends Document {
  specVersion: string; name: string; leadMemberId: string; members: GroupMember[]; sharedTools?: Selection[]; rules: string;
  avatar?: string;
  lanes?: GroupLane[];
}

export const groupLaneBranch = (lane: Pick<GroupLane, "id" | "branch">): string => lane.branch ?? "lane/" + lane.id;

export type MemberExecutionScope =
  | { kind: "root-local" }
  | { kind: "legacy-seat"; nodeId: string; laneId: string; branch: string }
  | { kind: "lane-writer" | "lane-mirror"; nodeId?: string; laneId: string; branch: string; lane: GroupLane };

export function resolveMemberExecutionScope(group: Pick<Group, "lanes">, member: Pick<GroupMember, "id" | "nodeId" | "laneId">): MemberExecutionScope {
  if (!member.laneId) return member.nodeId
    ? { kind: "legacy-seat", nodeId: member.nodeId, laneId: "seat-" + member.id, branch: "seat/" + member.id }
    : { kind: "root-local" };
  const lane = group.lanes?.find(row => row.id === member.laneId);
  if (!lane) throw invalidArgument("member.laneId must reference a group lane.");
  return {
    kind: lane.executionNodeId === member.nodeId ? "lane-writer" : "lane-mirror",
    nodeId: member.nodeId, laneId: lane.id, branch: groupLaneBranch(lane), lane,
  };
}

export function memberWorkspaceRoot(root: string, member: Pick<GroupMember, "nodeId" | "laneId">): string {
  return member.laneId && !member.nodeId ? join(root, "lanes", checkId(member.laneId)) : root;
}

export function validateGroupLane(value: unknown): GroupLane {
  const lane = object(value, "lane"), id = checkId(lane.id);
  if (isReservedGroupLaneId(id)) throw invalidArgument("Reserved lane ID: " + id);
  shortLine(lane.name, "lane.name", 60);
  if (lane.executionNodeId !== undefined &&
      (typeof lane.executionNodeId !== "string" || !MOBILE_HOST_ID.test(lane.executionNodeId)))
    throw invalidArgument("Invalid lane.executionNodeId.");
  if (lane.branch !== undefined) {
    const branch = string(lane.branch, "lane.branch");
    if (branch === "HEAD" || branch.startsWith("-") || branch.endsWith(".") || branch.includes("..") || branch.includes("@{") ||
        /[\s\x00-\x20\x7f~^:?*\[\\]/.test(branch) ||
        branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")))
      throw invalidArgument("Invalid lane branch: " + branch);
  }
  if (lane.targetEnvIds !== undefined) {
    const ids = array(lane.targetEnvIds, "lane.targetEnvIds");
    for (const target of ids) shortLine(target, "lane.targetEnvIds item", 256);
  }
  return lane as unknown as GroupLane;
}
export interface SessionRecord extends Document {
  id: string; identity?: string; harness?: string; harnessId: string; targetId: string;
  harnessDir: string; nativeSessionId: string; createdAt: string; nodeId?: string;
  "x-vortex"?: Document & {
    boundSupplyEntry?: SupplyEntryId;
    /** A remote mirror can await its native ID without storing the worker's supply entry. */
    remoteNativePending?: true;
    bindingEpoch?: number;
    activeProviderId?: string;
    pendingPinnedSupplyId?: string | null;
    pinnedSupplyId?: string;
    lastTurnAtMs?: number;
  };
}

export function supplyEntryFromSession(record: SessionRecord): SupplyEntryId | undefined {
  const saved = record["x-vortex"];
  if (isSupplyEntryId(saved?.boundSupplyEntry)) return saved.boundSupplyEntry;
  const route = parseSessionRoute(saved?.route);
  switch (route?.mode) {
    case "native": return `acct:${nativeHarnessAccountId(record.targetId)}`;
    case "account": return `acct:${route.accountId}`;
    case "account-pool": return isValidHikooId(saved?.resolvedAccountId) ? `acct:${saved.resolvedAccountId}` : undefined;
    case "gateway": {
      const model = saved?.effectiveModel ?? saved?.model ?? record.model;
      return isLockedSupplyModelId(model) ? `gw:${route.gatewayId}:${model}` : undefined;
    }
  }
}

export interface SessionIndex extends Document { specVersion: string; current: string; records: SessionRecord[] }
export type Cursors = Record<string, number>;
interface EventBase extends Document { seq: number; id: string; ts: string }
export type GroupEvent = EventBase & (
  | { type: "message"; from: string; text: string; mentions: string[]; rootUserMessageId: string; handledMessageId?: string; kind?: "steer" }
  | { type: "ack"; from: string; messageId: string }
  | { type: "delivery"; messageId: string; to: string; status: "queued" | "delivered" | "unverified" | "failed"; auto: boolean; reason?: string }
);

export function workspacePaths(root: string) {
  if (!isAbsolute(root)) throw invalidArgument("Workspace root must be absolute");
  const hikoo = join(root, ".hikoo"), relay = join(hikoo, "relay");
  return { root, hikoo, workspace: join(hikoo, "workspace.json"), group: join(hikoo, "group.json"),
    events: join(hikoo, "messages", "events.jsonl"), cursors: join(hikoo, "messages", "cursors.json"),
    sessions: join(hikoo, "sessions"), harness: join(hikoo, "harness"), runs: join(hikoo, "runs"),
    tmp: join(hikoo, "tmp"), worktrees: join(root, "worktrees"), docs: join(root, "docs"),
    chronicle: join(hikoo, "chronicle"), repoKnowledge: join(hikoo, "repo-knowledge"), relay, relayThreads: join(relay, "threads") };
}
export function relayThreadPaths(root: string, threadId: string) {
  const dir = join(workspacePaths(root).relayThreads, checkId(threadId));
  return { dir, meta: join(dir, "meta.json"), events: join(dir, "events.jsonl"), subagents: join(dir, "subagents.json") };
}
export const SUBAGENT_WORKTREE_PREFIX = "subagent-";
export function subagentWorktreeMemberId(subagentId: string): string {
  const id = checkId(subagentId);
  return id.startsWith(SUBAGENT_WORKTREE_PREFIX) ? id : checkId(SUBAGENT_WORKTREE_PREFIX + id);
}
export function repoKnowledgeDir(root: string, repoId: string) {
  return join(workspacePaths(root).repoKnowledge, checkId(repoId));
}
export function memberPaths(root: string, memberId: string) {
  const paths = workspacePaths(root), id = checkId(memberId);
  return { sessionIndex: join(paths.sessions, id + ".json"), harness: join(paths.harness, id), worktrees: join(paths.worktrees, id) };
}
export function harnessPath(root: string, memberId: string, targetId: string) {
  return join(memberPaths(root, memberId).harness, checkId(targetId));
}
export function worktreePath(root: string, memberId: string, repoId: string) {
  return join(memberPaths(root, memberId).worktrees, checkId(repoId));
}
export function browserPath(home: string, identityId: string, browser: string) {
  return join(home, "browsers", checkId(identityId), checkId(browser));
}
function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw invalidArgument(field + " must be an array");
  return value;
}
function uniqueIds(rows: Document[], field: string): void {
  const ids = rows.map((r) => checkId(r.id));
  if (new Set(ids).size !== ids.length) throw invalidArgument(field + " contains duplicate IDs");
}
function reference(row: Document): void {
  if ((row.identity !== undefined) === (row.harness !== undefined)) throw invalidArgument("Expected exactly one identity or harness");
  checkId(row.identity ?? row.harness);
}
function absolute(value: unknown, field: string): string {
  const path = string(value, field);
  if (!isAbsolute(path)) throw invalidArgument(field + " must be absolute");
  return path;
}
function integer(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw invalidArgument(field + " must be a safe integer");
  return value;
}
function timestamp(value: unknown, field: string): void {
  const text = string(value, field);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text) || !Number.isFinite(Date.parse(text)))
    throw invalidArgument(field + " must be an ISO timestamp");
}
export function validateWorkspaceHistorianConfig(value: unknown): WorkspaceHistorianConfig {
  const historian = object(value, "historian");
  for (const field of ["enabled", "promptOnClose"] as const)
    if (historian[field] !== undefined && typeof historian[field] !== "boolean")
      throw invalidArgument("historian." + field + " must be a boolean");
  if (historian.identityId !== undefined) checkId(historian.identityId);
  if (historian.harnessId !== undefined && historian.identityId !== undefined)
    throw invalidArgument("historian.identityId and historian.harnessId are mutually exclusive");
  if (historian.harnessId !== undefined) checkId(historian.harnessId);
  if (historian.overrideName !== undefined) shortLine(historian.overrideName, "historian.overrideName", 80);
  if (historian.overrideAvatar !== undefined) validateAvatarUri(historian.overrideAvatar, "historian.overrideAvatar");
  if (historian.autoIntervalMinutes !== undefined &&
      integer(historian.autoIntervalMinutes, "historian.autoIntervalMinutes") > 10080)
    throw invalidArgument("historian.autoIntervalMinutes must be at most 10080");
  if (historian.repoDocsRelPath !== undefined) {
    if (typeof historian.repoDocsRelPath !== "string") throw invalidArgument("historian.repoDocsRelPath must be a string");
    const path = historian.repoDocsRelPath.trim();
    if (path && (isAbsolute(path) || /^[a-z]:/i.test(path) || path.includes("..") || /[\\\x00-\x1f\x7f-\x9f]/.test(path)))
      throw invalidArgument("historian.repoDocsRelPath must stay inside its repository");
  }
  const instruction = historian.defaultInstruction;
  if (instruction !== undefined && (typeof instruction !== "string" || [...instruction].length > 400 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(instruction)))
    throw invalidArgument("historian.defaultInstruction must be at most 400 characters without control characters");
  return historian as WorkspaceHistorianConfig;
}

export function validateWorkspaceSandboxPolicy(value: unknown): WorkspaceSandboxPolicy {
  const { fileScope, localPortMode, allowedLocalPorts, egressMode, allowedDomains, blockedDomains: _globalOnly,
    ...sandbox } = object(value, "sandbox");
  const invalid = (message: string) => invalidArgument(message, { code: "INVALID_WORKSPACE_SANDBOX_POLICY" });
  const option = <T extends string>(raw: unknown, options: readonly T[], message: string): T | undefined => {
    if (raw === undefined) return;
    const match = options.find(choice => choice === raw);
    if (!match) throw invalid(message);
    return match;
  };
  if (sandbox.enabled !== undefined && typeof sandbox.enabled !== "boolean")
    throw invalidArgument("sandbox.enabled must be a boolean");
  if (sandbox.extraWritePaths !== undefined) {
    const paths = array(sandbox.extraWritePaths, "sandbox.extraWritePaths");
    if (paths.length > 32) throw invalidArgument("sandbox.extraWritePaths must have at most 32 entries");
    sandbox.extraWritePaths = [...new Set(paths.map(value => {
      const path = absolute(value, "sandbox.extraWritePaths item");
      if (/[\x00-\x1f\x7f-\x9f]/.test(path))
        throw invalidArgument("sandbox.extraWritePaths cannot contain control characters");
      return path;
    }))];
  }
  const scope = option(fileScope, SANDBOX_FILE_SCOPES, "无效的文件访问范围。");
  const ports = option(localPortMode, SANDBOX_LOCAL_PORT_MODES, "无效的本机端口策略。");
  const egress = egressMode === null ? null : option(egressMode, SANDBOX_EGRESS_MODES, "无效的工作区外网访问方式。");
  const domains = validateDomainPatterns(allowedDomains, "工作区允许域名");
  if (allowedLocalPorts !== undefined && (!Array.isArray(allowedLocalPorts) || allowedLocalPorts.length > 64 ||
    allowedLocalPorts.some(port => !Number.isInteger(port) || port < 1 || port > 65535)))
    throw invalid("本机端口须为 1 至 65535 的整数，最多 64 项。");
  return {
    ...sandbox,
    ...(scope !== undefined && { fileScope: scope }),
    ...(ports !== undefined && { localPortMode: ports }),
    ...(allowedLocalPorts !== undefined && { allowedLocalPorts: [...new Set(allowedLocalPorts)] }),
    ...(egress !== undefined && { egressMode: egress }),
    ...(domains !== undefined && { allowedDomains: domains }),
  };
}

const controlCharacters = /[\x00-\x1f\x7f-\x9f]/;
const forbiddenServiceEnvKeys = new Set([
  "HIKOO_WORKSPACE_ID", "HIKOO_SERVICE_ID", "HIKOO_MEMBER_KEY", "HIKOO_DAEMON_TOKEN",
  "ELECTRON_RUN_AS_NODE", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "NODE_OPTIONS",
]);

export function isReservedWorkspaceServiceEnvKey(key: string): boolean {
  return forbiddenServiceEnvKeys.has(key.toUpperCase());
}

function plainObject(value: unknown, field: string): Document {
  const record = object(value, field), prototype: unknown = Object.getPrototypeOf(record);
  if (prototype !== Object.prototype && prototype !== null) throw invalidArgument(field + " must be a plain object");
  return record;
}

export function validateWorkspacePort(value: unknown, field = "port"): number {
  const port = integer(value, field, 1024);
  if (port > 65535) throw invalidArgument(field + " must be at most 65535");
  return port;
}

export function validateWorkspacePortRange(value: unknown): WorkspacePortRange {
  const range = plainObject(value, "portRange");
  const start = validateWorkspacePort(range.start, "portRange.start");
  const end = validateWorkspacePort(range.end, "portRange.end");
  if (start > end) throw invalidArgument("portRange.start must not exceed portRange.end");
  return { ...range, start, end };
}

export function validateWorkspaceServiceProtocol(value: unknown): WorkspaceServiceProtocol {
  if (value !== "http" && value !== "https" && value !== "tcp")
    throw invalidArgument('protocol must be "http", "https", or "tcp"');
  return value;
}

export function validateWorkspaceServiceUrl(value: unknown, field = "service.urlTemplate"): string {
  const url = string(value, field);
  if (url.length > 512 || controlCharacters.test(url) || !/^(?:https?|tcp):\/\//.test(url))
    throw invalidArgument(field + " must begin with http://, https://, or tcp:// and contain at most 512 characters");
  return url;
}

function validateServiceEnvKey(key: unknown, field: string): void {
  if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || isReservedWorkspaceServiceEnvKey(key))
    throw invalidArgument(field + " must use a valid, non-reserved environment variable name");
}

function validateServiceCommand(value: unknown): void {
  if (typeof value === "string") {
    if (value.trim() && value.length <= 2048 && !value.includes("\x00")) return;
  } else if (Array.isArray(value) && value.length >= 1 && value.length <= 64) {
    const executable = value[0];
    if (typeof executable === "string" && executable.trim() && !controlCharacters.test(executable) &&
        Array.from(value).every(arg => typeof arg === "string" && !arg.includes("\x00"))) return;
  }
  throw invalidArgument("service.command must be a valid shell command or an executable with arguments");
}

export function validateWorkspaceServices(value: unknown): WorkspaceServiceSpec[] {
  const entries = array(value, "services");
  if (entries.length > 32) throw invalidArgument("services must have at most 32 entries");
  const services: WorkspaceServiceSpec[] = [];
  const ids = new Set<string>();
  for (const entry of entries) {
    const service = plainObject(entry, "service"), id = checkId(service.id);
    if (ids.has(id)) throw invalidArgument("Duplicate service ID: " + id);
    ids.add(id);
    shortLine(service.name, "service.name", 80);
    validateServiceCommand(service.command);
    if (service.cwd !== undefined) workspaceRelativePath(service.cwd, true);
    if (service.env !== undefined) {
      const env = Object.entries(plainObject(service.env, "service.env"));
      if (env.length > 64) throw invalidArgument("service.env must have at most 64 entries");
      for (const [key, val] of env) {
        validateServiceEnvKey(key, "service.env");
        if (typeof val !== "string" || val.length > 4096 || val.includes("\x00"))
          throw invalidArgument("service.env values must be strings of at most 4096 characters without NUL");
      }
    }
    if (service.port !== undefined) {
      const port = plainObject(service.port, "service.port");
      if (port.preferred !== undefined) validateWorkspacePort(port.preferred, "service.port.preferred");
      if (port.envVar !== undefined) validateServiceEnvKey(port.envVar, "service.port.envVar");
      if (port.protocol !== undefined) validateWorkspaceServiceProtocol(port.protocol);
    }
    if (service.urlTemplate !== undefined) validateWorkspaceServiceUrl(service.urlTemplate);
    if (service.healthPath !== undefined) {
      const path = string(service.healthPath, "service.healthPath");
      if (!path.startsWith("/") || path.length > 256 || /\s/.test(path) || controlCharacters.test(path))
        throw invalidArgument("service.healthPath must start with / and contain at most 256 characters without whitespace or control characters");
    }
    if (service.healthTimeoutMs !== undefined &&
        (typeof service.healthTimeoutMs !== "number" || !Number.isInteger(service.healthTimeoutMs) ||
         service.healthTimeoutMs <= 0 || service.healthTimeoutMs > 3_600_000)) {
      throw invalidArgument("service.healthTimeoutMs must be an integer between 1 and 3600000");
    }
    if (service.autoStart !== undefined && typeof service.autoStart !== "boolean")
      throw invalidArgument("service.autoStart must be a boolean");
    services.push({ ...service } as WorkspaceServiceSpec);
  }
  return services;
}

export function validateWorkspaceFile(value: unknown): WorkspaceFile {
  const doc = versioned(value);
  checkId(doc.id); string(doc.name, "name");
  const repos = array(doc.repos, "repos").map((value) => {
    const row = object(value, "repo"); checkId(row.id); absolute(row.path, "repo.path");
    if (row.defaultBranch !== undefined) string(row.defaultBranch, "defaultBranch");
    return row;
  });
  uniqueIds(repos, "repos");
  validateWorkspaceAssetDirs(doc.assetDirs);
  if (doc.ownership !== undefined && doc.ownership !== "managed" && doc.ownership !== "in-place")
    throw invalidArgument('ownership must be "managed" or "in-place"');
  if (doc.clonedPaths !== undefined) {
    const entries = array(doc.clonedPaths, "clonedPaths");
    if (entries.length > MAX_WORKSPACE_CLONED_PATHS)
      throw invalidArgument("Too many workspace clone records.");
    const paths = new Set<string>();
    for (const entry of entries) {
      const row = object(entry, "clonedPaths entry");
      const path = workspaceRelativePath(row.path);
      if (path.split("/")[0].toLowerCase() === ".hikoo" || paths.has(path))
        throw invalidArgument("Clone paths must be unique and outside .hikoo.");
      paths.add(path);
      const source = absolute(row.clonedFrom, "clonedFrom");
      const time = string(row.clonedAt, "clonedAt");
      if (/[\x00-\x1f\x7f-\x9f]/.test(source) || !isoTimestamp.test(time) || !Number.isFinite(Date.parse(time)))
        throw invalidArgument("Invalid workspace clone source or timestamp.");
    }
  }
  if (doc.mountedPaths !== undefined) {
    for (const value of array(doc.mountedPaths, "mountedPaths")) {
      if (controlCharacters.test(absolute(value, "mountedPaths item")))
        throw invalidArgument("mountedPaths cannot contain control characters.");
    }
  }
  if (doc.description !== undefined && typeof doc.description !== "string")
    throw invalidArgument("description must be a string");
  if (doc.archived !== undefined && typeof doc.archived !== "boolean")
    throw invalidArgument("archived must be a boolean");
  if (doc.cowPolicy !== undefined && doc.cowPolicy !== "auto" && doc.cowPolicy !== "copy")
    throw invalidArgument('cowPolicy must be "auto" or "copy"');
  for (const [field, max] of [["defaultClonePaths", 32], ["exportExcludes", 64]] as const) {
    if (doc[field] === undefined) continue;
    const paths = array(doc[field], field);
    if (paths.length > max) throw invalidArgument(`${field} must have at most ${max} entries`);
    for (const path of paths) string(path, `${field} item`);
  }
  if (doc.historian !== undefined) validateWorkspaceHistorianConfig(doc.historian);
  return {
    ...doc,
    ...(doc.sandbox !== undefined && { sandbox: validateWorkspaceSandboxPolicy(doc.sandbox) }),
    ...(doc.portRange !== undefined && { portRange: validateWorkspacePortRange(doc.portRange) }),
    ...(doc.services !== undefined && { services: validateWorkspaceServices(doc.services) }),
  } as WorkspaceFile;
}
export function validateGroup(value: unknown): Group {
  const doc = versioned(value);
  string(doc.name, "name"); checkId(doc.leadMemberId);
  if (doc.avatar !== undefined) validateAvatarUri(doc.avatar, "avatar");
  if (typeof doc.rules !== "string") throw invalidArgument("rules must be a string");
  const lanes = doc.lanes === undefined ? [] : array(doc.lanes, "lanes").map(validateGroupLane);
  if (lanes.length > 32) throw invalidArgument("A group can contain at most 32 lanes.");
  const lanesById = new Map(lanes.map(lane => [lane.id, lane]));
  if (lanesById.size !== lanes.length || new Set(lanes.map(lane => lane.id.toLowerCase())).size !== lanes.length)
    throw invalidArgument("Lane IDs must be unique.");
  if (new Set(lanes.map(lane => groupLaneBranch(lane).toLowerCase())).size !== lanes.length)
    throw invalidArgument("Lane branches must be unique.");
  const members = array(doc.members, "members").map((value) => {
    const row = object(value, "member"); checkId(row.id); string(row.name, "member.name");
    reference(row);
    if (row.nodeId !== undefined && (typeof row.nodeId !== "string" || !MOBILE_HOST_ID.test(row.nodeId)))
      throw invalidArgument("Invalid member.nodeId.");
    if (typeof row.role !== "string") throw invalidArgument("role must be a string");
    if (row.instructions !== undefined && typeof row.instructions !== "string")
      throw invalidArgument("member.instructions must be a string");
    if (row.permissionMode !== undefined && !isExecutionPermissionMode(row.permissionMode))
      throw invalidArgument("Invalid member.permissionMode.");
    if (row.laneId !== undefined) {
      const lane = lanesById.get(checkId(row.laneId));
      if (!lane) throw invalidArgument("member.laneId must reference a group lane.");
      if (row.nodeId !== lane.executionNodeId &&
          resolveEffectivePermissionMode(row.permissionMode as ExecutionPermissionMode | undefined) !== "read-only") {
        throw invalidArgument("A member on another node must be read-only. Move the member to the lane's execution node, set read-only permission, or use a local lane with remote environment borrowing.", {
          code: "LANE_NODE_REQUIRES_READ_ONLY", memberId: row.id, laneId: lane.id,
        });
      }
    }
    if (row.overrideName !== undefined) shortLine(row.overrideName, "member.overrideName", 80);
    if (row.overrideAvatar !== undefined) validateAvatarUri(row.overrideAvatar, "member.overrideAvatar");
    parseSelections(row.tools, "member.tools");
    if (row.cwd !== undefined) validateWorkspaceRelativeMemberCwd(string(row.cwd, "cwd"));
    return row;
  });
  uniqueIds(members, "members");
  if (!members.some((m) => m.id === doc.leadMemberId)) throw invalidArgument("leadMemberId must reference a member");
  parseSelections(doc.sharedTools, "sharedTools");
  return doc as Group;
}
export function validateSessionIndex(value: unknown): SessionIndex {
  const doc = versioned(value);
  string(doc.current, "current");
  const records = array(doc.records, "records").map((value) => {
    const row = object(value, "record");
    string(row.id, "record.id"); reference(row); checkId(row.harnessId); checkId(row.targetId);
    if (row.nodeId !== undefined) {
      if (typeof row.nodeId !== "string" || !MOBILE_HOST_ID.test(row.nodeId)) throw invalidArgument("Invalid record.nodeId.");
      const path = string(row.harnessDir, "harnessDir");
      if (!posix.isAbsolute(path) && (!win32.isAbsolute(path) || win32.parse(path).root.length <= 1))
        throw invalidArgument("harnessDir must be absolute on the record's node");
    } else absolute(row.harnessDir, "harnessDir");
    const extension = row["x-vortex"] as SessionRecord["x-vortex"];
    const pending = row.nodeId === undefined
      ? typeof extension?.boundSupplyEntry === "string"
      : extension?.remoteNativePending === true;
    if (row.nativeSessionId !== "" || !pending) string(row.nativeSessionId, "nativeSessionId");
    timestamp(row.createdAt, "createdAt");
    return row;
  });
  if (new Set(records.map((r) => r.id)).size !== records.length) throw invalidArgument("Duplicate record IDs");
  if (!records.some((r) => r.id === doc.current)) throw invalidArgument("current must reference a record");
  return doc as SessionIndex;
}
export function validateCursors(value: unknown): Cursors {
  const doc = object(value, "cursors");
  for (const [id, seq] of Object.entries(doc)) { checkId(id); integer(seq, "cursor"); }
  return doc as Cursors;
}
export function validateEvent(value: unknown): GroupEvent {
  const doc = object(value, "event"); integer(doc.seq, "seq", 1); string(doc.id, "id");
  timestamp(doc.ts, "ts");
  if (doc.type === "message") {
    if (doc.from !== "user" && doc.from !== "system") checkId(doc.from);
    string(doc.text, "text"); string(doc.rootUserMessageId, "rootUserMessageId");
    for (const id of array(doc.mentions, "mentions")) checkId(id);
    if (doc.handledMessageId !== undefined) string(doc.handledMessageId, "handledMessageId");
    if (doc.kind !== undefined && doc.kind !== "steer") throw invalidArgument("Invalid message kind");
    if (doc.from === "user" && doc.rootUserMessageId !== doc.id) throw invalidArgument("User message must be its own root");
  } else if (doc.type === "ack") {
    checkId(doc.from); string(doc.messageId, "messageId");
  } else if (doc.type === "delivery") {
    checkId(doc.to); string(doc.messageId, "messageId");
    if (!["queued", "delivered", "unverified", "failed"].includes(String(doc.status))) throw invalidArgument("Invalid delivery status");
    if (typeof doc.auto !== "boolean") throw invalidArgument("auto must be boolean");
    if (doc.reason !== undefined) string(doc.reason, "reason");
  } else throw invalidArgument("Unknown event type");
  return doc as GroupEvent;
}
async function regularText(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw failedPrecondition("Expected a regular workspace file");
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

export interface RelayActiveThreadGuard {
  threadId: string; title?: string; status: string; activeTurnId?: string;
}
export interface RelayActiveSubagentGuard {
  threadId: string; subagentId: string; status: string;
  worktreeMemberId?: string; repoId?: string; branch?: string; cleanupStatus?: string;
}
export interface RelayCleanupGuardResult {
  blocked: boolean;
  activeThreads: RelayActiveThreadGuard[];
  activeSubagents: RelayActiveSubagentGuard[];
}

const missingDirectory = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
};
const isLocalDirectory = async (path: string) => (await lstat(path).catch(missingDirectory))?.isDirectory() === true;
const relayObject = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Document : undefined;
const relayText = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;

async function readRelayJson(path: string): Promise<unknown> {
  try { return JSON.parse(await regularText(path)); }
  catch (error) {
    if (error instanceof SyntaxError ||
        ["ENOENT", "ENOTDIR", "ELOOP", "FAILED_PRECONDITION"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

async function relayDirectories(root: string) {
  const paths = workspacePaths(root);
  for (const directory of [paths.hikoo, paths.relay, paths.relayThreads]) {
    if (!await isLocalDirectory(directory)) return [];
  }
  const entries = await readdir(paths.relayThreads, { withFileTypes: true }).catch(missingDirectory) ?? [];
  return entries.filter(entry => entry.isDirectory() && isValidHikooId(entry.name)).map(entry => entry.name);
}

export async function countWorkspaceRelayThreads(root: string): Promise<number> {
  return (await relayDirectories(root)).length;
}

export async function workspaceRelayRecords(root: string, workspaceId: string) {
  const records = new Map<string, string>();
  for (const threadId of await relayDirectories(root)) {
    const { meta, subagents } = relayThreadPaths(root, threadId);
    const thread = relayObject(await readRelayJson(meta));
    if (thread?.id !== threadId || thread.workspaceId !== workspaceId) continue;
    const stored = await readRelayJson(subagents);
    const agents = Array.isArray(stored) ? stored : relayObject(stored)?.items;
    const receipt = relayObject(thread.lastCommandReceipt);
    const rows = [...Object.values(relayObject(thread.participantSessions) ?? {}), ...(Array.isArray(agents) ? agents : []), receipt];
    for (const row of rows) {
      const recordId = relayText(relayObject(row)?.recordId);
      if (recordId) records.set(recordId, threadId);
    }
    const previousId = relayText(receipt?.previousRecordId);
    if (previousId) records.set(previousId, threadId);
  }
  return records;
}

export async function inspectRelayCleanupGuard(root: string): Promise<RelayCleanupGuardResult> {
  const activeThreads: RelayActiveThreadGuard[] = [], activeSubagents: RelayActiveSubagentGuard[] = [];
  for (const threadId of await relayDirectories(root)) {
    const files = relayThreadPaths(root, threadId);
    const meta = relayObject(await readRelayJson(files.meta)), threadStatus = relayText(meta?.status);
    const title = relayText(meta?.title), activeTurnId = relayText(meta?.activeTurnId);
    if (threadStatus === "active" || activeTurnId)
      activeThreads.push({ threadId, status: threadStatus ?? "active", ...(title && { title }), ...(activeTurnId && { activeTurnId }) });
    const stored = await readRelayJson(files.subagents), items = Array.isArray(stored) ? stored : relayObject(stored)?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const row = relayObject(item), subagentId = row?.id ?? row?.subagentId;
      if (!row || !isValidHikooId(subagentId)) continue;
      const status = relayText(row.status) ?? "unknown", cleanupStatus = relayText(row.cleanupStatus);
      const worktreeMemberId = isValidHikooId(row.worktreeMemberId) ? row.worktreeMemberId : undefined;
      const repoId = isValidHikooId(row.repoId) ? row.repoId : undefined, branch = relayText(row.branch);
      if (status !== "queued" && status !== "running") {
        if (!worktreeMemberId || cleanupStatus === "cleaned") continue;
        const directory = repoId ? worktreePath(root, worktreeMemberId, repoId) : memberPaths(root, worktreeMemberId).worktrees;
        if (!await isLocalDirectory(directory)) continue;
        if (!repoId) {
          const entries = await readdir(directory, { withFileTypes: true }).catch(missingDirectory);
          if (!entries?.some(entry => entry.isDirectory() && isValidHikooId(entry.name))) continue;
        }
      }
      activeSubagents.push({ threadId, subagentId, status, ...(worktreeMemberId && { worktreeMemberId }),
        ...(repoId && { repoId }), ...(branch && { branch }), ...(cleanupStatus && { cleanupStatus }) });
    }
  }
  return { blocked: activeThreads.length > 0 || activeSubagents.length > 0, activeThreads, activeSubagents };
}

async function read<T>(file: string, validate: (value: unknown) => T): Promise<T | undefined> {
  try { return validate(JSON.parse(await regularText(file))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
}
async function write<T>(file: string, value: T, validate: (value: unknown) => T): Promise<void> {
  const document = validate(value);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if (!(await lstat(dirname(file))).isDirectory()) throw failedPrecondition("Expected a workspace directory");
  const temp = join(dirname(file), "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(document, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}
// Only the on-disk document uses relative repo paths. RPCs and Git keep absolute paths.
export function workspaceFileForStorage(root: string, value: unknown): WorkspaceFile {
  const doc = validateWorkspaceFile(value);
  const repos = doc.repos.map(repo => {
    const path = relative(root, repo.path);
    if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) return repo;
    return { ...repo, path: path ? workspaceRelativePath(path.split(sep).join("/")) : "." };
  });
  return { ...doc, repos };
}
export const readWorkspaceFile = (root: string) => read(workspacePaths(root).workspace, value => {
  const doc = versioned(value);
  for (const entry of array(doc.repos, "repos")) {
    const repo = object(entry, "repo");
    const path = string(repo.path, "repo.path");
    if (!isAbsolute(path)) repo.path = path === "." ? root : join(root, workspaceRelativePath(path));
  }
  return validateWorkspaceFile(doc);
});
export const writeWorkspaceFile = (root: string, value: WorkspaceFile) =>
  write(workspacePaths(root).workspace, value, document => workspaceFileForStorage(root, document));
export const readGroup = (root: string) => read(workspacePaths(root).group, validateGroup);
export const writeGroup = (root: string, value: Group) => write(workspacePaths(root).group, value, validateGroup);
export const readSessionIndex = (root: string, memberId: string) => read(memberPaths(root, memberId).sessionIndex, validateSessionIndex);
export const writeSessionIndex = (root: string, memberId: string, value: SessionIndex) => write(memberPaths(root, memberId).sessionIndex, value, validateSessionIndex);
export const readCursors = async (root: string) => (await read(workspacePaths(root).cursors, validateCursors)) ?? {};
export const writeCursors = (root: string, value: Cursors) => write(workspacePaths(root).cursors, value, validateCursors);

export async function readEvents(file: string, afterSeq = 0): Promise<GroupEvent[]> {
  integer(afterSeq, "afterSeq");
  let text: string;
  try { text = await regularText(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const lines = text.split("\n"), events: GroupEvent[] = [], ids = new Set<string>();
  let last = 0;
  for (const [i, line] of lines.entries()) {
    if (!line && i === lines.length - 1) continue;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch (error) { if (i === lines.length - 1) break; throw invalidArgument("Invalid event JSON line"); }
    const event = validateEvent(value);
    if (event.seq <= last || ids.has(event.id)) throw failedPrecondition("Events must have increasing seq and unique IDs");
    last = event.seq; ids.add(event.id);
    if (event.seq > afterSeq) events.push(event);
  }
  return events;
}
/** The project-group service owns serialization and sequence assignment for this append-only log. */
export async function appendEvent(file: string, event: GroupEvent): Promise<void> {
  validateEvent(event);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const handle = await open(file, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!(await handle.stat()).isFile()) throw failedPrecondition("Expected a regular event log");
    await handle.appendFile(JSON.stringify(event) + "\n");
  } finally { await handle.close(); }
}
