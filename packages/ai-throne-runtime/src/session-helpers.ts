import { lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DETAIL_CODES, failedPrecondition, forbidden, invalidArgument,
  type ExecutionPermissionMode, type HarnessAccountRecord, type HarnessAdapter, type HarnessInstallation, type HarnessMcpServer, type HarnessModelEndpoint, type HostMcpName,
  type RpcCallContext, type SessionSandboxSpec, type WorkspacePortLease } from "@hikoo-core/ai-law-contracts";
import { checkId, freezeTools, gatewayDestinationDigest, harnessPath, isAvailableVirtualModel, isGatewayGroup, memberPaths, object, parseSessionRoute,
  resolveSandboxPolicy, sameSessionRoute, validateWorkspaceSandboxPolicy, workspacePaths,
  type ExternalGateway, type Gateway, type GatewayProtocol, type Harness, type IdentityExtra, type IdentityRef, type ResolvedTool,
  type Resource, type SessionRecord, type SessionRoute } from "@hikoo-core/ai-scroll-spec";
import { hikooIdSchema, isExecutableFile, isPathWithin, z } from "@hikoo-core/ai-tide-core";
import type { ChaseRuntime, SessionPlan } from "@hikoo-core/ai-chase-runtime";
import { accountLoginRequired, existingAccountDir, requireAccountLogin, type HarnessAccountManager } from "./harness-accounts.js";
import type { MemberKeys } from "./member-keys.js";
import { ensureMemberDirectory, existingLocation, memberWorkspace, type workspaceMember } from "./session-records.js";
import type { SecretVault } from "./vault.js";
import type { NetworkService } from "./network-service.js";
import type { SupplyPools } from "./supply-pools.js";

export interface PluginLease {
  readonly version: string;
  release(): void;
  onExit(fn: () => void): () => void;
  call<T = unknown>(method: string, params: Record<string, unknown>, context: RpcCallContext): Promise<T>;
}
export interface SessionDestination { harness: Harness; entry: string; provider: string }
export interface Services {
  home: string; privateRoot: string; vault: SecretVault; memberKeys: MemberKeys; network: NetworkService;
  daemonEndpoint?: string;
  accounts: HarnessAccountManager;
  supplyPools: SupplyPools;
  chase: Pick<ChaseRuntime, "hasConflictingAccountSession" | "reserveAccountSession">;
  adapterFor(target: string): HarnessAdapter;
  nativeQuotaTarget(targetId: string, harnessId: string): Promise<NonNullable<SessionPlan["quotaScope"]>>;
  modelReasoningEfforts?(targetId: string, model: string): readonly string[] | undefined;
  canOpenMember(caller: RpcCallContext): boolean;
  canOpenAssessment?(caller: RpcCallContext): boolean;
  memberOwner(caller: RpcCallContext): string;
  gatewayProvider?(): string;
  gatewayPort?(): Promise<number | undefined>;
  listWorkspacePorts?(workspaceId: string): Promise<WorkspacePortLease[]>;
  leasePlugin?(pluginId: string): Promise<PluginLease>;
  confirm(harness: Harness, tools: ResolvedTool[], resume: boolean): Promise<SessionDestination>;
  freeze(tools: ResolvedTool[], caller: RpcCallContext, runsDir?: string): ReturnType<typeof freezeTools>;
  servers(frozen: Awaited<ReturnType<typeof freezeTools>>, destination: SessionDestination): Promise<HarnessMcpServer[]>;
  release(id: string, caller: RpcCallContext): Promise<unknown>;
}
type MemberLocation = Awaited<ReturnType<typeof workspaceMember>>;
interface MemberProfile { root: string; workspaceId: string; memberId: string }
export interface Input {
  handoff?: { previousRecordId?: string; prompt: string };
  predecessorRecordId?: string;
  caller: RpcCallContext; ref: IdentityRef; cwd: string; extra: IdentityExtra; title?: string;
  permissionMode?: ExecutionPermissionMode;
  omitTools?: boolean;
  assessmentWorkspace?: true;
  nativeSessionId?: string; member?: MemberLocation; record?: SessionRecord; hostMcp: HostMcpName | false;
  relayThreadId?: string;
  profileMember?: MemberProfile;
  sandbox?: SessionSandboxSpec;
  poolSwitch?: true;
  pinnedSupplyId?: string;
  workbench?: true;
}

const sandboxInput = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("none") }),
  z.strictObject({ scope: z.literal("workspace"), workspaceId: hikooIdSchema.optional() }),
  z.strictObject({ scope: z.literal("secretary"), ownWorkspaceDir: z.string().refine(path => isAbsolute(path) && !/\p{Cc}/u.test(path)),
    managedWorkspaceIds: z.array(hikooIdSchema), policy: z.unknown().optional(), isChief: z.boolean().optional() }),
]);

export function parseSessionSandbox(raw: unknown): SessionSandboxSpec | undefined {
  if (raw === undefined) return;
  const result = sandboxInput.safeParse(raw);
  if (!result.success) throw invalidArgument("无效的会话沙箱配置。", { code: "INVALID_SESSION_SANDBOX" });
  const value = result.data;
  return value.scope !== "secretary" ? value : { ...value, managedWorkspaceIds: [...new Set(value.managedWorkspaceIds)],
    policy: value.policy === undefined ? undefined : validateWorkspaceSandboxPolicy(value.policy) };
}

async function registeredSandboxScope(home: string, { root, workspace, registration }: Awaited<ReturnType<typeof memberWorkspace>>, member: boolean) {
  return { root: await realpath(root), workspace, policy: resolveSandboxPolicy(workspace.sandbox),
    workspaceIds: [registration.id], workspaceRegistered: true, member,
    readPolicy: async () => resolveSandboxPolicy((await memberWorkspace(home, registration.id)).workspace.sandbox) };
}

export async function resolveWorkspaceSandbox(home: string, cwd: string, catalog: readonly Resource[], workspaceId?: string) {
  if (workspaceId) return registeredSandboxScope(home, await memberWorkspace(home, workspaceId), false);
  const candidates = await Promise.all(catalog.flatMap(entry => entry.kind === "workspace" ? [
    realpath(entry.rootPath).then(root => ({ id: entry.id, root }), () => undefined),
  ] : []));
  const match = candidates.flatMap(entry => entry && isPathWithin(entry.root, cwd) ? [entry] : [])
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (match) return registeredSandboxScope(home, await memberWorkspace(home, match.id), false);
  return { root: cwd, workspace: { repos: [] }, workspaceIds: [], workspaceRegistered: false, member: false,
    policy: resolveSandboxPolicy(), readPolicy: undefined };
}

export async function resolveSessionSandbox(home: string, input: Input, cwd: string, catalog: readonly Resource[]) {
  const { sandbox } = input;
  const profile = input.member ?? (input.profileMember && await memberWorkspace(home, input.profileMember.workspaceId));
  if (profile) return registeredSandboxScope(home, profile, true);
  if (!sandbox || sandbox.scope === "none") return;
  if (sandbox.scope === "workspace") return resolveWorkspaceSandbox(home, cwd, catalog, sandbox.workspaceId);
  const items = join(home, "secretary", "items");
  const secretaryId = relative(items, dirname(sandbox.ownWorkspaceDir));
  if (!hikooIdSchema.safeParse(secretaryId).success || resolve(sandbox.ownWorkspaceDir) !== join(items, secretaryId, "workspace"))
    throw invalidArgument("秘书的可写目录必须为本地秘书工作目录。", { code: "INVALID_SESSION_SANDBOX" });
  const ownWorkspace = await existingLocation(join(items, secretaryId), sandbox.ownWorkspaceDir);
  const workspaceIds = sandbox.managedWorkspaceIds.filter(id => catalog.some(entry => entry.kind === "workspace" && entry.id === id));
  const additionalWorkspaces = await Promise.all(workspaceIds.map(async id => {
    const { root, workspace } = await memberWorkspace(home, id);
    return { root: await realpath(root), repos: workspace.repos };
  }));
  const { fileScope, localPortMode, extraWritePaths, enabled } = sandbox.policy ?? {};
  const policy = resolveSandboxPolicy({ fileScope, localPortMode, extraWritePaths, enabled }, {
    fileScope: sandbox.isChief ? "full-machine" : "workspace", localPortMode: "all-local",
  });
  return { root: ownWorkspace, workspace: { repos: [] }, workspaceIds, workspaceRegistered: false, member: false, policy,
    secretary: { workspace: ownWorkspace, isChief: sandbox.isChief }, additionalWorkspaces };
}
export function parseHostMcpParam(raw: unknown, allowed: HostMcpName | readonly HostMcpName[]): HostMcpName | false {
  if (raw === undefined) return false;
  const names = typeof allowed === "string" ? [allowed] : allowed;
  if (Array.isArray(raw) && raw.length <= 1) {
    if (!raw.length) return false;
    const row = raw[0];
    if (row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).length === 1 && Object.hasOwn(row, "name")) {
      const name = names.find(candidate => candidate === row.name);
      if (name) return name;
    }
  }
  throw invalidArgument(`Expected a host MCP declaration for ${names.join(" or ")}.`);
}
export function parseSavedHostMcp(raw: unknown): HostMcpName | false {
  if (raw === true || raw === "hikoo-group-chat") return "hikoo-group-chat";
  if (raw === "hikoo-secretary" || raw === "hikoo-relay") return raw;
  return false;
}
export const string = (value: unknown, field: string) => {
  if (typeof value !== "string" || !value.trim()) throw invalidArgument(field + " is required.");
  return value;
};
export function isSessionRecordId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim() && !/\p{Cc}/u.test(value);
}
export const id = (value: unknown, field: string) => {
  try { return checkId(value); } catch { throw invalidArgument("Invalid " + field + "."); }
};
export function fields(params: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(params).some((key) => !allowed.includes(key))) throw invalidArgument("Unsupported session parameter.");
}
export function directCaller(caller: RpcCallContext) {
  if (!caller?.callerId || !["host", "plugin"].includes(caller.callerKind)) throw forbidden("A host or plugin caller is required.");
}
export function reference(value: { identity?: unknown; harness?: unknown }): IdentityRef {
  if ((value.identity !== undefined) === (value.harness !== undefined)) throw invalidArgument("Expected exactly one identity or harness.");
  return value.identity !== undefined ? { identity: id(value.identity, "identity") } : { harness: id(value.harness, "harness") };
}
export function requireSavedRoute(record: SessionRecord, currentRoute: SessionRoute) {
  const saved = object(record["x-vortex"] ?? {}, "record configuration");
  requireSameSessionRoute(saved.route, currentRoute);
}
export function requireSameSessionRoute(previousRoute: unknown, currentRoute: SessionRoute) {
  if (!sameSessionRoute(previousRoute, currentRoute)) {
    throw failedPrecondition("The login route changed. Open a new session for the current route.",
      { code: DETAIL_CODES.SESSION_ROUTE_CHANGED, previousRoute: parseSessionRoute(previousRoute), currentRoute });
  }
}
const singleLineNonEmpty = z.string().refine((v) => v.trim().length > 0 && !/[\x00\r\n]/.test(v));
const tokenLimit = z.number().int().positive().safe().optional();
const issuedGatewayEndpointSchema = z.object({
  protocol: z.string(),
  apiKey: singleLineNonEmpty,
  baseUrl: z.string().trim().min(1),
  providerId: z.string().trim().min(1).optional(),
  defaultModelId: singleLineNonEmpty.transform((v) => v.trim()).optional(),
  models: z.array(z.object({
    id: singleLineNonEmpty.transform((v) => v.trim()),
    contextLength: tokenLimit,
    maxOutputTokens: tokenLimit,
  })).optional(),
});
export function validateIssuedGatewayEndpoint(gateway: Gateway, raw: unknown, expectedProtocol: GatewayProtocol,
  lockedModelId?: string): HarnessModelEndpoint {
  const invalid = (message: string, extra?: Record<string, unknown>) =>
    failedPrecondition(message, { code: "GATEWAY_ENDPOINT_INVALID", gatewayId: gateway.id, ...extra });
  const parsed = issuedGatewayEndpointSchema.safeParse(raw);
  if (!parsed.success) throw invalid("Gateway plugin returned a missing or malformed endpoint.");
  const ep = parsed.data;
  if (ep.protocol !== expectedProtocol) {
    throw invalid("Gateway endpoint protocol does not match the authorized gateway.", { expectedProtocol });
  }
  let url: URL;
  try { url = new URL(ep.baseUrl); } catch { throw invalid("Gateway endpoint baseUrl is not a valid URL."); }
  const port = Number(url.port);
  const expectedPath = expectedProtocol === "anthropic-messages" ? `/g/${gateway.id}` : `/g/${gateway.id}/v1`;
  if (
    url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !Number.isInteger(port) || port < 1 || port > 65535 ||
    url.username || url.password || url.search || url.hash || url.pathname !== expectedPath
  ) {
    throw invalid("Gateway endpoint baseUrl does not match the expected loopback proxy route.");
  }
  if (lockedModelId !== undefined && ep.defaultModelId !== lockedModelId) {
    throw invalid("Gateway endpoint default model does not match the locked model.", { lockedModelId });
  }
  const models = lockedModelId !== undefined ? [ep.models?.find(model => model.id === lockedModelId) ?? { id: lockedModelId }]
    : isGatewayGroup(gateway) && gateway.virtualModels?.length
    ? gateway.virtualModels.filter(isAvailableVirtualModel).map(({ id }) => ep.models?.find(model => model.id === id) ?? { id })
    : ep.models;
  return {
    ...(ep.providerId ? { providerId: ep.providerId } : {}),
    protocol: expectedProtocol,
    baseUrl: url.href,
    apiKey: ep.apiKey,
    ...(ep.defaultModelId ? { defaultModelId: ep.defaultModelId } : {}),
    ...(models ? { models } : {}),
  };
}
export function buildExternalGatewayEndpoint(gateway: ExternalGateway, vault: SecretVault): HarnessModelEndpoint {
  const apiKey = gateway.apiKey ? vault.externalGatewayKey(gateway.id, gatewayDestinationDigest(gateway)) : "hikoo-external-no-key";
  if (!apiKey) {
    throw failedPrecondition("Configure the external gateway key in desktop settings.", {
      code: "GATEWAY_KEY_MISSING", gatewayId: gateway.id,
    });
  }
  return {
    protocol: gateway.protocol, baseUrl: gateway.endpoint, apiKey,
    ...(gateway.defaultModel && { defaultModelId: gateway.defaultModel }),
    ...(gateway.models && { models: gateway.models.map(model => ({ ...model })) }),
  };
}
export const cleanProfilesPath = (home: string) => join(home, "runtime", "clean-profiles");
export const accountProfilesPath = (home: string) => join(home, "runtime", "account-profiles");
export const memberAccountProfile = (privateRoot: string, targetId: string, workspaceId: string, memberId: string, accountId: string) =>
  join(privateRoot, "account-profiles", checkId(targetId), "members", checkId(workspaceId), checkId(memberId), checkId(accountId));
export const poolAccountProfile = (home: string, targetId: string, identityId: string, accountId: string) =>
  join(accountProfilesPath(home), checkId(targetId), checkId(identityId), checkId(accountId));
export const poolAccountProfileKey = (identityId: string | undefined, harnessId: string | undefined) => checkId(identityId ?? harnessId);

export function savedPoolAccountId(record: SessionRecord): string {
  return id(object(record["x-vortex"] ?? {}, "record configuration").resolvedAccountId, "resolvedAccountId");
}

export function isGatewayProfileKey(name: string): boolean {
  return /^[0-9a-f]{20}$/.test(name);
}

export async function existingQuotaProfile(root: string, dir: string): Promise<string | undefined> {
  if (!isPathWithin(root, dir)) return;
  const actual = await existingLocation(root, dir).catch(() => undefined);
  if (actual && actual === join(await realpath(root), relative(root, dir))) return actual;
}

export async function accountQuotaProfiles(privateRoot: string, account: Pick<HarnessAccountRecord, "id" | "targetId" | "isNative">,
  home?: string, fixedIdentityIds?: readonly string[]): Promise<string[]> {
  const { id: accountId, targetId } = account;
  const accountDir = await existingAccountDir(privateRoot, account);
  const profiles = accountDir ? [accountDir] : [];
  const members = await existingQuotaProfile(privateRoot, join(privateRoot, "account-profiles", targetId, "members"));
  if (members) {
    for (const workspace of await readdir(members, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      for (const member of await readdir(join(members, workspace.name), { withFileTypes: true })) {
        if (!member.isDirectory()) continue;
        const dir = await existingQuotaProfile(members, join(members, workspace.name, member.name, accountId));
        if (dir) profiles.push(dir);
      }
    }
  }
  if (home) {
    const root = accountProfilesPath(home);
    const target = await existingQuotaProfile(home, join(root, checkId(targetId)));
    if (target) {
      // Fixed-account sessions for non-project identities live at `<target>/<identityId>` (2 levels).
      const fixed = new Set((fixedIdentityIds ?? []).map((identityId) => {
        try { return checkId(identityId); } catch { return ""; }
      }).filter(Boolean));
      for (const identity of await readdir(target, { withFileTypes: true })) {
        if (!identity.isDirectory()) continue;
        if (fixed.has(identity.name)) {
          const fixedDir = await existingQuotaProfile(target, join(target, identity.name));
          if (fixedDir) profiles.push(fixedDir);
        }
        const dir = await existingQuotaProfile(target, join(target, identity.name, accountId));
        if (dir) profiles.push(dir);
      }
    }
  }
  return profiles;
}

export async function sessionProfile(services: Pick<Services, "home" | "privateRoot" | "accounts">, adapter: HarnessAdapter,
  route: SessionRoute, member?: MemberProfile, identityId?: string, harness?: Pick<Harness, "id" | "nativeExtensions">, poolAccountId?: string,
  gatewaySupplyKey?: string) {
  let identityProfileDir: string | undefined;
  const accountId = route.mode === "account" ? route.accountId : route.mode === "account-pool" ? checkId(poolAccountId) : undefined;
  let account: HarnessAccountRecord | undefined;
  if (accountId) {
    requireAccountLogin(adapter);
    account = await services.accounts.resolveAccount(adapter.targetId, accountId);
  }
  const managedAccount = account?.isNative === true ? undefined : account;
  if (managedAccount) {
    identityProfileDir = await existingAccountDir(services.privateRoot, managedAccount);
    if (!identityProfileDir) throw accountLoginRequired(managedAccount);
  }
  const accountProfilesRoot = managedAccount ? (member ? services.privateRoot : accountProfilesPath(services.home)) : undefined;
  const gatewayProfilesRoot = route.mode === "gateway" ? join(services.home, "runtime", "gateway-profiles") : undefined;
  const nativeExtensions = !identityId && route.mode === "native" && harness ? harness.nativeExtensions !== false : undefined;
  const isolatedConfig = Boolean(gatewayProfilesRoot || (nativeExtensions === false && adapter.capabilities.isolatedProfile));
  const cleanProfilesRoot = !member && nativeExtensions === false && isolatedConfig
    ? cleanProfilesPath(services.home) : undefined;
  const nativeOptions = { ...(nativeExtensions !== undefined && { nativeExtensions }), ...(isolatedConfig && { isolatedConfig }) };
  let targetDir: string | undefined;
  if (member) {
    const base = harnessPath(member.root, member.memberId, adapter.targetId);
    targetDir = managedAccount
      ? memberAccountProfile(services.privateRoot, adapter.targetId, member.workspaceId, member.memberId, managedAccount.id)
      : gatewayProfilesRoot ? join(base, "gateway", gatewaySupplyKey ?? "") : base;
  } else if (accountProfilesRoot) {
    targetDir = poolAccountId ? poolAccountProfile(services.home, adapter.targetId, poolAccountProfileKey(identityId, harness?.id), poolAccountId)
      : join(accountProfilesRoot, adapter.targetId, checkId(identityId));
  } else if (gatewayProfilesRoot && (identityId || gatewaySupplyKey && harness)) {
    targetDir = join(gatewayProfilesRoot, adapter.targetId, identityId ?? harness!.id, gatewaySupplyKey ?? "");
  } else if (cleanProfilesRoot && harness) {
    targetDir = join(cleanProfilesRoot, adapter.targetId, harness.id);
  }
  return { account, accountProfilesRoot, gatewayProfilesRoot, cleanProfilesRoot, home: services.home, identityProfileDir, targetDir, nativeOptions };
}

export async function ensureSessionProfile(
  { targetDir, accountProfilesRoot, gatewayProfilesRoot, cleanProfilesRoot, home }: Awaited<ReturnType<typeof sessionProfile>>,
  memberRoot?: string,
) {
  if (!targetDir) return;
  if (accountProfilesRoot) await ensureMemberDirectory(memberRoot ? accountProfilesRoot : home, targetDir);
  else if (memberRoot) await ensureMemberDirectory(memberRoot, targetDir);
  else if (cleanProfilesRoot) await ensureMemberDirectory(home, targetDir);
  else if (gatewayProfilesRoot) {
    await mkdir(gatewayProfilesRoot, { recursive: true, mode: 0o700 });
    await ensureMemberDirectory(gatewayProfilesRoot, targetDir);
  }
}

function wasMiniMaxInstallDirectory(targetId: string, previousDir: string) {
  return targetId === "minimax-code-cli" && previousDir === join(homedir(), ".minimax-code");
}

export async function isLegacyMiniMaxNativeLocation(targetId: string, previousDir: string, nativeDir: string) {
  const home = homedir();
  if (!wasMiniMaxInstallDirectory(targetId, previousDir) || nativeDir !== join(home, ".minimax")) return false;
  await existingLocation(home, nativeDir);
  return true;
}

export async function probeHarnessLocation(adapter: HarnessAdapter, entry: string, probed?: HarnessInstallation) {
  const installation = probed ?? await adapter.probe(entry);
  if (installation.available || adapter.kind !== "cli" || installation.kind !== "cli" ||
      installation.reason !== "VERSION_PROBE_TIMEOUT" || !await isExecutableFile(entry)) return installation;
  const { reason: _timeout, ...rest } = installation;
  return { ...rest, available: true, version: null };
}

export async function sessionLocation(services: Services, input: Input, destination: SessionDestination,
  route: SessionRoute, identityId?: string, pool?: { accountId: string; installation: HarnessInstallation }, gatewaySupplyKey?: string) {
  const { targetId } = destination.harness, adapter = services.adapterFor(targetId);
  const member = input.profileMember ?? (input.member &&
    { root: input.member.root, workspaceId: input.member.registration.id, memberId: input.member.member.id });
  const profile = await sessionProfile(services, adapter, route, member, identityId, destination.harness, pool?.accountId, gatewaySupplyKey);
  const { accountProfilesRoot, gatewayProfilesRoot, cleanProfilesRoot, identityProfileDir, targetDir, nativeOptions } = profile;
  const previousDir = input.record?.harnessDir;
  async function checkResumeDir(currentDir: string) {
    if (!previousDir || previousDir === currentDir) return;
    const cleanDir = join(cleanProfilesPath(services.home), targetId, destination.harness.id);
    if (!input.member && !identityId && route.mode === "native" && (previousDir === cleanDir || currentDir === cleanDir) &&
        (await stat(previousDir).catch(() => undefined))?.isDirectory()) {
      throw failedPrecondition("该会话创建于另一种原生扩展模式；如需继续，请将「本机原生引擎直通原生插件与配置」开关切回原模式后重试，或新建会话。",
        { code: DETAIL_CODES.NATIVE_MODE_CHANGED, previousDir, currentDir });
    }
    throw failedPrecondition("The original session location changed.", { code: DETAIL_CODES.LOCATION_REMOVED });
  }
  const legacyNative = previousDir && !targetDir && !member && route.mode === "native" &&
    wasMiniMaxInstallDirectory(targetId, previousDir);
  if (previousDir) {
    if (targetDir) await checkResumeDir(targetDir);
    const checkRoot = accountProfilesRoot ?? member?.root ?? gatewayProfilesRoot ?? cleanProfilesRoot ?? previousDir;
    if (!legacyNative) await existingLocation(checkRoot, previousDir);
  }
  const installation = await probeHarnessLocation(adapter, destination.entry, pool?.installation);
  if (!installation.available) throw failedPrecondition(installation.reason ?? "Harness installation is unavailable.");
  const location = await adapter.resolveLocation({ installation, harnessDir: targetDir, identityProfileDir, ...nativeOptions });
  if (previousDir && !targetDir) {
    const migrated = legacyNative && await isLegacyMiniMaxNativeLocation(targetId, previousDir, location.nativeDir);
    if (!migrated) {
      if (legacyNative) await existingLocation(previousDir, previousDir);
      await checkResumeDir(location.nativeDir);
    }
  }
  if (input.member) await existingLocation(input.member.root, input.cwd).catch((error) => {
    throw input.record ? error : failedPrecondition("The member's cwd does not exist inside its workspace.", { field: "cwd", memberId: input.member!.member.id });
  });
  if (!input.record || accountProfilesRoot) await ensureSessionProfile(profile, member?.root);
  const releaseAccountSession = accountProfilesRoot
    ? services.chase.reserveAccountSession(targetId, location.environment) : undefined;
  try {
    if (targetDir && !gatewayProfilesRoot && (accountProfilesRoot || cleanProfilesRoot || member)) {
      await adapter.shareLogin({ nativeDir: location.nativeDir, harnessDir: targetDir, identityProfileDir, installation, ...nativeOptions });
    }
    return { adapter, installation, environment: location.environment, harnessDir: targetDir ?? location.nativeDir, releaseAccountSession,
      account: profile.account, isolatedNative: route.mode === "native" && Boolean(targetDir && nativeOptions.isolatedConfig) };
  } catch (error) {
    releaseAccountSession?.();
    throw error;
  }
}

export async function collectMemberExtraDirs(member: MemberLocation, cwd: string): Promise<string[]> {
  const realRoot = await realpath(member.root).catch(() => resolve(member.root));
  const realCwd = await realpath(cwd).catch(() => resolve(cwd));
  const paths = workspacePaths(member.root);
  const realHikoo = await realpath(paths.hikoo).catch(() => join(realRoot, ".hikoo"));
  const realWorktrees = await realpath(paths.worktrees).catch(() => join(realRoot, "worktrees"));
  const docsPath = join(realRoot, "docs");
  const seen = new Set<string>();
  const extraDirs: string[] = [];

  const addIfAllowed = async (
    candidate: string,
    opts?: { confineWithin?: string; forbidWorktrees?: boolean },
  ): Promise<void> => {
    let realCandidate: string;
    try {
      realCandidate = await realpath(candidate);
      if (!(await stat(realCandidate)).isDirectory()) return;
    } catch {
      return;
    }
    if (isPathWithin(realCandidate, realRoot) || isPathWithin(realHikoo, realCandidate)) return;
    if (opts?.forbidWorktrees && (isPathWithin(realWorktrees, realCandidate) || isPathWithin(realCandidate, realWorktrees))) {
      return;
    }
    if (opts?.confineWithin && !isPathWithin(opts.confineWithin, realCandidate)) return;
    if (isPathWithin(realCwd, realCandidate)) return;
    if (seen.has(realCandidate)) return;
    seen.add(realCandidate);
    extraDirs.push(realCandidate);
  };

  for (const repo of member.workspace.repos) {
    await addIfAllowed(repo.path, { forbidWorktrees: true });
  }

  const memberWorktreesDir = memberPaths(member.root, member.member.id).worktrees;
  const memberWtInfo = await lstat(memberWorktreesDir).catch(() => undefined);
  const realMemberWorktreesDir =
    memberWtInfo && memberWtInfo.isDirectory() && !memberWtInfo.isSymbolicLink()
      ? await realpath(memberWorktreesDir).catch(() => undefined)
      : undefined;
  if (realMemberWorktreesDir && realMemberWorktreesDir === join(realWorktrees, member.member.id)) {
    const entries = await readdir(realMemberWorktreesDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try { checkId(entry.name); } catch { continue; }
      const wtDir = join(realMemberWorktreesDir, entry.name);
      const gitMarker = await lstat(join(wtDir, ".git")).catch(() => undefined);
      if (!gitMarker?.isFile()) continue;
      await addIfAllowed(wtDir, { confineWithin: realMemberWorktreesDir });
    }
  }

  if (!isPathWithin(realCwd, docsPath)) {
    let docsInfo = await lstat(docsPath).catch((error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" ? null : undefined,
    );
    if (docsInfo === null) {
      await mkdir(docsPath, { recursive: true }).catch(() => undefined);
      docsInfo = await lstat(docsPath).catch(() => undefined);
    }
    if (docsInfo && docsInfo.isDirectory() && !docsInfo.isSymbolicLink()) {
      await addIfAllowed(docsPath, { confineWithin: realRoot });
    }
  }
  return extraDirs;
}
