import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DETAIL_CODES, callerKey, busy, conflict, failedPrecondition, forbidden, invalidArgument, notSupported, unavailable,
  isExecutionPermissionMode, isValidAccountFingerprint, isValidHikooId, isValidQuotaBucket, isVortexError, nativeHarnessAccountId, normalizeModelFamilyBucket,
  type ExecutionPermissionMode, type HarnessAccountRecord, type HarnessAdapter, type HarnessCapabilities, type HarnessHistoryResult, type HarnessInstallation, type HarnessModelEndpoint,
  type GatewayIssueEndpointInput, type GatewayThresholdPolicy, type HarnessSession, type HarnessSessionOptions, type RpcCallContext, type SessionsActiveInWorkspacesResult,
  type SessionSandboxSpec, type SupplyPoolEntry, type WorkspaceActiveSession } from "@hikoo-core/ai-law-contracts";
import { acquireWorkspaceArtifactLock, canonicalSandboxPath, collectProviderModels, configDigest, freezeTools,
  getGatewayIngressProtocols, getProviderNativeProtocols, harnessPath, isExternalGateway, isGatewayGroup, isLiteralLoopbackHost, isProviderGateway,
  isSupplyEntryId, legacyPermissionIdentity, memberWorkspaceRoot, object, parseSessionRoute, projectIdentitySupply, readCatalog, readGroup, readResource,
  resolveEffectivePermissionMode, resolveIdentity, resolveProviderModelEndpoint, resolveSessionRoute, resolveTools, workspacePaths,
  supplyEntryFromSession, type Gateway, type GatewayProtocol, type GroupMember, type IdentityExtra, type Issue, type ProviderGateway, type Resource,
  type SessionRecord, type SessionRoute } from "@hikoo-core/ai-scroll-spec";
import type { SessionPlan, SessionSupplyBinding } from "@hikoo-core/ai-chase-runtime";
import { isPathWithin, redactLogText, resolveElectronNodeExecPath, unpackedPath } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId } from "@hikoo-core/ai-tide-core/adapter";
import { accountLoginRequired, existingAccountDir } from "./harness-accounts.js";
import { requirePoolSupply } from "./supply-pools.js";
import { prepareHarnessEgress, type HarnessEgress } from "./harness-egress.js";
import { isAgentBrowserMcpServer, isLocalBrowserTool, isPlaywrightMcpServer, playwrightBrowsersPath,
  prepareWorkspaceSandbox, workspaceSandboxEnvKeys } from "./harness-workspace-sandbox.js";
import { privateDirectory } from "./local-security.js";
import { existingLocation, registeredWorkspace, SessionRecords, workspaceMember, type IndexedSessionRecord } from "./session-records.js";
import { buildExternalGatewayEndpoint, collectMemberExtraDirs, directCaller, existingQuotaProfile, fields, id, isSessionRecordId,
  memberAccountProfile, parseHostMcpParam, parseSavedHostMcp, parseSessionSandbox, poolAccountProfile, poolAccountProfileKey, reference, requireSameSessionRoute, resolveSessionSandbox,
  requireSavedRoute, savedPoolAccountId, sessionLocation, string, validateIssuedGatewayEndpoint,
  type Input, type PluginLease, type Services, type SessionDestination } from "./session-helpers.js";

export type { PluginLease, SessionDestination } from "./session-helpers.js";
type PlanMode = "open" | "openMember" | "resume" | "workbenchOpen" | "workbenchResume";
type PlannerInput = Input & { secretaryId?: string };
type ActiveRecord = { workspaceId?: string; memberId?: string; cwd: string; permissionMode?: ExecutionPermissionMode;
  pending?: boolean; release: () => Promise<void>; released?: true };
type PoolBinding = { accountId: string; accountFingerprint?: string; isNative?: true; installation: HarnessInstallation };
type PreviousPoolTurn = { harnessId: string; targetId: string; memberRoot?: string; recordId?: string; session: HarnessSession };
type SupplyTurn = PreviousPoolTurn & Parameters<NonNullable<SessionPlan["prepareNextTurn"]>>[0] & {
  binding: SessionSupplyBinding;
  protocol?: GatewayProtocol;
};
type SelectedSupply = {
  entry: SupplyPoolEntry;
  policy: GatewayThresholdPolicy;
  bindingEpoch: number;
  pinnedSupplyId?: string;
  activeProviderId?: string;
  isNative?: boolean;
  retryNativeLogin: boolean;
  account?: PoolBinding;
  continuation?: string;
  fullHistory?: boolean;
  finishAllocation?: (check?: () => void) => Promise<void>;
  cancelAllocation?: () => Promise<void>;
};
const poolHistoryLimit = 20;
const poolHistoryPrefix = "以下是上一账号的近期对话，仅用于续接。\n";

function gatewayProfileKey(recordId: string, record?: SessionRecord, supplyId?: string) {
  if (!record || record["x-vortex"]?.recordProfile === true)
    return configDigest(["record", recordId]).slice(0, 20);
  if (supplyId && record["x-vortex"]?.supplyProfile === true) return configDigest(supplyId).slice(0, 20);
}

function continuationFromHistory(history?: HarnessHistoryResult, full = false): string | undefined {
  const lines: string[] = [];
  const prefix = full ? "以下是上一会话的完整对话，仅用于续接。\n" : poolHistoryPrefix;
  let remaining = full ? Infinity : 8_000 - prefix.length;
  for (const message of (history?.messages ?? []).slice(full ? 0 : -poolHistoryLimit).reverse()) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = redactLogText(message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
      .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, "[REDACTED]")
      .replace(/^\s*(?:set-cookie|cookie):[^\n]*/gim, "[REDACTED]"))
      .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[REDACTED]").trim();
    if (!text) continue;
    const line = (message.role === "user" ? "用户：" : "助手：") + text;
    lines.push(line.slice(0, remaining));
    remaining -= line.length + 1;
    if (remaining <= 0) break;
  }
  return lines.length ? prefix + lines.reverse().join("\n") : undefined;
}

async function fullSupplyContinuation(read: HarnessSession["history"]): Promise<string | undefined> {
  if (!read) throw failedPrecondition("Full conversation history is required to reopen the Responses session.");
  const pages: HarnessHistoryResult["messages"][] = [];
  const cursors = new Set<string>();
  let beforeId: string | undefined;
  for (;;) {
    const page = await read({ beforeId });
    pages.push(page.messages);
    if (!page.truncated) break;
    const next = page.oldestId ?? page.messages[0]?.id;
    if (!next || cursors.has(next)) throw failedPrecondition("Could not load full conversation history.");
    cursors.add(next);
    beforeId = next;
  }
  return continuationFromHistory({ messages: pages.reverse().flat(), truncated: false }, true);
}

function validateHostMcpOptions(hostMcp: Input["hostMcp"], { omitTools, assessmentWorkspace, relayThreadId }: Record<string, unknown>) {
  if (!hostMcp) return;
  if (omitTools === true) throw invalidArgument("A tool-free session cannot mount host MCP.");
  if (assessmentWorkspace === true) throw invalidArgument("An assessment workspace cannot mount host MCP.");
  if (relayThreadId !== undefined && hostMcp !== "hikoo-relay")
    throw invalidArgument("A relay thread can only mount its relay host MCP.");
}

function resolveSeatPermissionMode(member: GroupMember, catalog: readonly Resource[]) {
  return resolveEffectivePermissionMode(member.permissionMode, legacyPermissionIdentity(member, catalog)?.permissionMode);
}

const toolScopeLabels = {
  "member-tools": ["成员岗位工具", "该成员岗位设置"],
  "group-tools": ["项目组共享工具", "项目组设置"],
  "extra-tools": ["会话附加工具", "本次会话的工具选项"],
} as const;

function toolIssueMessage(issue: Issue, scope: keyof typeof toolScopeLabels): string {
  const [label, settings] = toolScopeLabels[scope];
  const { kind, id, target, version } = issue.details;
  const kindLabel = kind === "skill" ? "技能" : kind === "mcp" ? "MCP 工具" : "工具组合";
  switch (issue.code) {
    case "TOOL_NOT_FOUND":
      return `${label}中的${kindLabel}「${id}」不存在或已卸载，请在${settings}中移除或重新选择`;
    case "TOOL_VERSION_UNSUPPORTED":
      return `${label}中的${kindLabel}「${id}」指定了不受支持的版本「${version}」，请在${settings}中取消版本指定`;
    case "TOOL_CONFLICT":
      return scope === "extra-tools"
        ? `${label}「${target}」存在重复挂载冲突，请检查${settings}`
        : `成员岗位或项目组工具「${target}」存在重复挂载冲突，请检查成员岗位与项目组工具设置`;
    default:
      return `${label}配置无效，请检查${settings}中的工具类型、ID 和版本`;
  }
}

function sessionToolError(catalog: readonly Resource[], { member, extra }: Input, issues: readonly Issue[]) {
  const selections = [
    ["member-tools", member?.member.tools],
    ["group-tools", member?.group.sharedTools],
    ["extra-tools", extra.tools],
  ] as const;
  const resolvedScopes = selections.flatMap(([scope, tools]) => tools?.length ? [{ scope, ...resolveTools(catalog, tools) }] : []);
  // Match repeated validation issues in the order in which the tool selections were merged.
  const scopeIssues = [...resolvedScopes].reverse().flatMap(({ scope, issues }) => issues.map(issue => ({ scope, issue })));
  const enriched = issues.map(issue => {
    if (issue.severity !== "error") return issue;
    const index = scopeIssues.findIndex(candidate => isDeepStrictEqual(candidate.issue, issue));
    const directScope = index >= 0 ? scopeIssues.splice(index, 1)[0].scope : undefined;
    const conflictScope = issue.code === "TOOL_CONFLICT" ? resolvedScopes.find(({ tools }) =>
      tools.some(({ tool }) => `${tool.kind}:${tool.targetId}` === issue.details.target))?.scope : undefined;
    const scope = directScope ?? conflictScope ?? "extra-tools";
    return { ...issue, message: toolIssueMessage(issue, scope), details: { ...issue.details, scope } };
  });
  const primary = enriched.find(issue => "message" in issue)!;
  return failedPrecondition(`${primary.message}。`, { userFacing: true, scope: primary.details.scope, issues: enriched });
}

export class SessionPlanner {
  private readonly records: SessionRecords;
  private readonly active = new Map<string, ActiveRecord>();
  constructor(private readonly services: Services) { this.records = new SessionRecords(services.home, services.privateRoot); }

  touchStandaloneRecord(recordId: string) { return this.records.touchStandaloneRecord(recordId); }
  async activeInWorkspace(params: Record<string, unknown>, caller: RpcCallContext): Promise<WorkspaceActiveSession[]> {
    directCaller(caller); fields(params, ["workspaceId", "includePending"]);
    if (params.includePending !== undefined && typeof params.includePending !== "boolean") throw invalidArgument("Invalid includePending.");
    const workspaceId = id(params.workspaceId, "workspaceId");
    const { rootPath } = await registeredWorkspace(this.services.home, workspaceId);
    const root = await canonicalSandboxPath(rootPath);
    return [...this.active].filter(([, row]) => (row.workspaceId === workspaceId || !row.memberId && isPathWithin(root, row.cwd)) &&
      (!row.pending || params.includePending === true))
      .map(([recordId, { memberId, cwd }]) => ({ ...(memberId && { memberId }), recordId, cwd }));
  }
  async activeInWorkspaces(params: Record<string, unknown>, caller: RpcCallContext): Promise<SessionsActiveInWorkspacesResult> {
    directCaller(caller); fields(params, ["workspaceIds", "includePending"]);
    const maxWorkspaceIds = 500;
    if (!Array.isArray(params.workspaceIds) || params.workspaceIds.length > maxWorkspaceIds)
      throw invalidArgument(`Expected up to ${maxWorkspaceIds} workspace IDs.`);
    if (params.includePending !== undefined && typeof params.includePending !== "boolean") throw invalidArgument("Invalid includePending.");
    const workspaceIds = [...new Set(Array.from(params.workspaceIds, value => id(value, "workspaceId")))];
    const activeRows = [...this.active].filter(([, row]) => !row.pending || params.includePending === true);
    if (!activeRows.length) return { workspaces: Object.fromEntries(workspaceIds.map(workspaceId => [workspaceId, []])) };
    type IndexedRow = { recordId: string; row: ActiveRecord; index: number };
    const byWorkspace = new Map<string, IndexedRow[]>(), unscopedRows: IndexedRow[] = [];
    activeRows.forEach(([recordId, row], index) => {
      const { workspaceId, memberId } = row, indexed = { recordId, row, index };
      if (workspaceId !== undefined) {
        const rows = byWorkspace.get(workspaceId);
        if (rows) rows.push(indexed);
        else byWorkspace.set(workspaceId, [indexed]);
      }
      if (!memberId) unscopedRows.push(indexed);
    });
    const lookup = async (workspaceId: string): Promise<readonly [string, WorkspaceActiveSession[]]> => {
      const scopedRows = byWorkspace.get(workspaceId) ?? [];
      if (!scopedRows.length && !unscopedRows.length) return [workspaceId, []];
      const root = await registeredWorkspace(this.services.home, workspaceId).then(async ({ rootPath }) => {
        const canonicalRoot = await canonicalSandboxPath(rootPath);
        return (await stat(canonicalRoot)).isDirectory() ? canonicalRoot : undefined;
      }).catch(() => undefined);
      const sessions = root ? [...scopedRows, ...unscopedRows.filter(({ row }) => row.workspaceId !== workspaceId && isPathWithin(root, row.cwd))]
        .sort((a, b) => a.index - b.index)
        .map(({ recordId, row: { memberId, cwd } }) => ({ ...(memberId && { memberId }), recordId, cwd })) : [];
      return [workspaceId, sessions];
    };
    const entries: Array<readonly [string, WorkspaceActiveSession[]]> = [];
    const batchSize = 32;
    for (let start = 0; start < workspaceIds.length; start += batchSize) {
      entries.push(...await Promise.all(workspaceIds.slice(start, start + batchSize).map(lookup)));
    }
    return { workspaces: Object.fromEntries(entries) };
  }
  async plan(params: Record<string, unknown>, caller: RpcCallContext, mode: PlanMode, replacing?: SessionPlan["release"]): Promise<SessionPlan> {
    let sandbox: SessionSandboxSpec | undefined;
    if (mode === "workbenchOpen" || mode === "workbenchResume") {
      const { workspaceIsolation, ...launch } = params;
      if (workspaceIsolation !== undefined) {
        if (typeof workspaceIsolation !== "boolean") throw invalidArgument("工作区隔离开关须为布尔值。", { code: "INVALID_SESSION_SANDBOX" });
        sandbox = { scope: workspaceIsolation ? "workspace" : "none" };
      }
      params = launch;
    }
    let input = mode === "workbenchResume"
      ? await this.workbenchResume(await this.records.findForWorkbench(string(params.recordId, "recordId")), caller, sandbox)
      : await this.input(params, caller, mode === "workbenchOpen" ? "open" : mode);
    if (mode === "workbenchOpen") {
      await existingLocation(input.cwd, input.cwd);
      input = { ...input, workbench: true, sandbox, extra: {}, permissionMode: undefined, omitTools: false, hostMcp: false };
    }
    return (await this.planInput(input, replacing))!;
  }

  async requireCurrentTuiPermission(plan: SessionPlan, caller: RpcCallContext,
    seat?: { workspaceId: string; memberId: string }, secretaryMode?: ExecutionPermissionMode) {
    if (secretaryMode !== undefined && !this.services.canOpenMember(caller)) throw forbidden("Execution permission overrides require the official groups capability.");
    const active = plan.recordId ? this.active.get(plan.recordId) : undefined;
    if (active?.workspaceId && active.memberId) {
      if (seat && (seat.workspaceId !== active.workspaceId || seat.memberId !== active.memberId))
        throw invalidArgument("The live session belongs to another seat.");
      seat = { workspaceId: active.workspaceId, memberId: active.memberId };
    }
    const planned = active ? active.permissionMode : plan.options.permissionMode;
    let current = secretaryMode === undefined ? planned : resolveEffectivePermissionMode(secretaryMode);
    if (seat) {
      const { member } = await workspaceMember(this.services.home, seat.workspaceId, seat.memberId);
      current = resolveSeatPermissionMode(member, (await readCatalog(this.services.home, ["identity"])).resources);
    }
    if (planned !== current) throw failedPrecondition("Execution permission changed. Rebuild the session before taking it over.");
  }

  private async planInput(input: PlannerInput, replacing?: SessionPlan["release"], previousPool?: PreviousPoolTurn,
    supplyTurn?: SupplyTurn): Promise<SessionPlan | undefined> {
    const { caller } = input;
    const prior = supplyTurn ?? previousPool;
    if (prior) input = { ...input, member: await this.currentPoolMember(input, prior.memberRoot) };
    const catalog = await readCatalog(this.services.home);
    if (input.record && !catalog.resources.some((r) => r.kind === "harness" && r.id === input.record!.harnessId))
      throw failedPrecondition("The original Harness installation was removed.", { code: DETAIL_CODES.LOCATION_REMOVED });
    const profile = input.profileMember;
    const seat = profile && (await readGroup(profile.root))?.members.find(row => row.id === profile.memberId);
    const savedPermission = (input.record?.["x-vortex"] as { permissionMode?: unknown } | undefined)?.permissionMode;
    const workbenchReadOnly = input.workbench && (profile ?
      (seat ? resolveSeatPermissionMode(seat, catalog.resources) : savedPermission) === "read-only" :
      input.sandbox?.scope === "secretary" && savedPermission === "read-only");
    const permissionMode = workbenchReadOnly ? "read-only" : input.workbench || input.omitTools || input.assessmentWorkspace ? undefined
      : input.member ? resolveSeatPermissionMode(input.member.member, catalog.resources) : input.permissionMode;
    const extra = { ...input.extra, permissionMode, tools: [
      ...(input.extra.tools ?? []), ...(input.member?.group.sharedTools ?? []), ...(input.member?.member.tools ?? []),
    ] };
    const resolved = resolveIdentity(catalog.resources, input.ref, extra, input.omitTools);
    if (resolved.issues.some(issue => issue.severity === "error")) {
      const base = resolveIdentity(catalog.resources, input.ref, { ...extra, tools: undefined }, input.omitTools);
      if (base.issues.some(issue => issue.severity === "error"))
        throw failedPrecondition("Resolve identity issues before continuing.", { issues: resolved.issues });
      throw sessionToolError(catalog.resources, input, resolved.issues);
    }
    const harness = resolved.harness!;
    if (input.workbench && input.nativeSessionId) {
      const nativeId = input.nativeSessionId;
      const entry = await this.records.findWorkbenchNative(harness.targetId, nativeId);
      if (entry) {
        const recorded = await this.workbenchResume(entry, caller, input.sandbox);
        if (recorded.ref.identity !== input.ref.identity || recorded.ref.harness !== input.ref.harness ||
            entry.record.harnessId !== harness.id || await realpath(input.cwd).catch(() => undefined) !== recorded.cwd) {
          throw conflict("The native session is bound to another identity, Harness or directory.",
            { code: DETAIL_CODES.SESSION_RECORD_CONFLICT, recordId: entry.record.id });
        }
        return this.planInput(recorded, replacing);
      } else if (this.services.vault.sessionOwner(configDigest([harness.targetId, nativeId]))) {
        throw failedPrecondition("The native session is bound but its original record is missing.",
          { code: DETAIL_CODES.SESSION_RECORD_MISSING, nativeSessionId: nativeId });
      }
    }
    const previousHarness = input.record ?? prior;
    if (previousHarness && (harness.id !== previousHarness.harnessId || harness.targetId !== previousHarness.targetId))
      throw failedPrecondition("The original Harness installation changed.", { code: DETAIL_CODES.LOCATION_REMOVED });
    const targetAdapter = this.services.adapterFor(harness.targetId);
    if (input.record && !resolved.identity?.supply && !input.record["x-vortex"]?.boundSupplyEntry)
      requireSavedRoute(input.record, resolveSessionRoute(resolved.identity));
    if (previousPool) requireSameSessionRoute({ mode: "account-pool" }, resolveSessionRoute(resolved.identity));
    if (input.workbench && (input.nativeSessionId || input.record?.nativeSessionId) && targetAdapter.capabilities.tuiResume !== true)
      throw notSupported("This harness does not support resuming an interactive CLI session.",
        { code: "TUI_RESUME_UNSUPPORTED", targetId: harness.targetId });
    if (input.assessmentWorkspace && targetAdapter.capabilities.assessmentWorkspace !== true) {
      throw notSupported("This Harness cannot confine assessment tools to a workspace.");
    }
    if (input.omitTools && targetAdapter.capabilities.toolFreeSessions !== true) {
      throw notSupported(`Harness "${harness.targetId}" cannot guarantee a tool-free session.`, {
        code: "ADAPTER_TOOL_FREE_UNSUPPORTED", targetId: harness.targetId,
      });
    }
    if (targetAdapter.capabilities.mcp !== true) {
      const tools = resolved.tools.filter(({ tool }) => tool.kind === "mcp").map(({ tool }) => tool.targetId);
      if (tools.length) throw notSupported(`Harness "${harness.targetId}" does not support MCP servers.`,
        { code: "ADAPTER_MCP_UNSUPPORTED", targetId: harness.targetId, tools });
    }
    let approval: Promise<SessionDestination> | undefined;
    const destination = () => approval ??= this.services.confirm(harness, resolved.tools, Boolean(input.record));
    const excludedEntries = new Set<string>();
    for (;;) {
      const selected = await this.selectSupply(input, resolved, destination, catalog.resources, targetAdapter, excludedEntries, supplyTurn);
      if (supplyTurn && !selected) return;
      try {
        return await this.planSelected(input, resolved, await destination(), catalog.resources, targetAdapter, replacing, previousPool, selected);
      } catch (error) {
        await selected?.cancelAllocation?.();
        if (!selected?.retryNativeLogin || !isVortexError(error) || error.details?.code !== DETAIL_CODES.LOGIN_REQUIRED) throw error;
        excludedEntries.add(selected.entry.id);
      }
    }
  }

  private async selectSupply(input: PlannerInput, resolved: ReturnType<typeof resolveIdentity>, destination: () => Promise<SessionDestination>,
    resources: Resource[], adapter: HarnessAdapter, excludedEntries: Set<string>, turn?: SupplyTurn): Promise<SelectedSupply | undefined> {
    const { supplyPools } = this.services;
    const { identity, harness, gateway } = resolved;
    const targetId = harness!.targetId;
    if (gateway && isExternalGateway(gateway)) {
      if (input.pinnedSupplyId || turn) throw failedPrecondition("External gateways use their direct endpoint.");
      return;
    }
    let stored = await supplyPools.persisted(targetId);
    const saved = input.record?.["x-vortex"];
    if (!stored && !identity?.supply && !input.pinnedSupplyId && !saved?.boundSupplyEntry &&
        !saved?.pinnedSupplyId && saved?.pendingPinnedSupplyId === undefined && !turn) {
      // New base launches use the same implicit account order as supplyPools.resolve.
      if (identity || input.record || input.nativeSessionId || !adapter.capabilities.identityLogin ||
          !(await this.services.accounts.records()).some(account => account.targetId === targetId && !account.isNative)) return;
    }
    const savedEntry = input.record && (supplyEntryFromSession(input.record) ??
      projectIdentitySupply(identity, targetId, resources.filter((row): row is Gateway => row.kind === "gateway")).projectedEntry?.id);
    const pending = turn ? turn.binding.pendingPinnedSupplyId : saved?.pendingPinnedSupplyId;
    const oldPin = turn ? turn.binding.pinnedSupplyId : input.pinnedSupplyId ?? saved?.pinnedSupplyId;
    const cooldown = turn?.supplyFailure?.kind === "source" ? turn.supplyFailure : undefined;
    const recentFailure = turn && cooldown && { entryId: turn.binding.entryId, cooldown };
    let pin = pending === null ? undefined : pending ?? (cooldown && cooldown.retryAtMs > Date.now() ? undefined : oldPin);
    const activeBinding = turn?.binding ?? (savedEntry && { entryId: savedEntry, lastTurnAtMs: saved?.lastTurnAtMs, sessionRecordId: input.record?.id });
    let wanted = input.workbench && input.record ? savedEntry : pin;
    if (input.workbench && input.record && !wanted) throw failedPrecondition("The original supply binding is missing.");
    const mode = input.member && !input.workbench ? "enforced" as const : "advisory" as const;
    const automatic = () => !wanted && !input.nativeSessionId;
    const decide = () => supplyPools.resolve(harness!, identity, resources, {
      mode, model: resolved.options.model, capabilities: adapter.capabilities, activeBinding, recentFailure, excludedEntries,
      pinnedSupplyId: wanted, recoverNativeLogin: automatic(), stored: stored ?? null,
    });
    let reservation: Awaited<ReturnType<typeof supplyPools.reserve>> | undefined;
    const reserve = async () => {
      reservation = await supplyPools.reserve(targetId);
      stored = await supplyPools.persisted(targetId);
    };
    let held = false;
    try {
      if (!activeBinding && !wanted && (identity?.supply?.strategyOverride ?? stored?.policy.strategy) === "session-round-robin")
        await reserve();
      for (;;) {
        let decision = await decide();
        if (turn && pending === undefined && pin && !decision.selectedEntry) {
          pin = wanted = undefined;
          decision = await decide();
        }
        const active = decision.candidates.find(row => row.entry.id === activeBinding?.entryId);
        const hard = mode === "enforced" && active?.band === "below-hard" && active.unavailableReason === "all_below_hard";
        const full = Boolean(turn && (turn.supplyFailure?.kind === "full-context" && mode === "enforced" && active?.policy.enabled ||
          hard && turn.protocol === "openai-responses" && turn.binding.lastTurnAtMs !== undefined));
        const groupSwitch = turn && pending === undefined && hard && active.hasAlternativeInGroup;
        if (groupSwitch && !full) return;
        const picked = groupSwitch ? active.entry : decision.selectedEntry;
        if (turn && !full && picked?.id === turn.binding.entryId &&
            (picked.kind === "gateway" || active?.isNative === turn.binding.isNative && turn.quotaScopeIsCurrent())) {
          if (pending !== undefined) {
            await turn.binding.persist({ pendingPinnedSupplyId: undefined, pinnedSupplyId: pin });
            turn.binding.pendingPinnedSupplyId = undefined;
            turn.binding.pinnedSupplyId = pin;
          }
          return;
        }
        const entry = picked ?? requirePoolSupply(decision);
        const { isNative, policy, activeRoute } = decision.candidates.find(row => row.entry.id === entry.id)!;
        const changed = Boolean(turn || savedEntry && entry.id !== savedEntry);
        const cold = decision.strategy === "session-round-robin" && !wanted && (!activeBinding || changed);
        if (cold && !reservation) {
          await reserve();
          continue;
        }
        if (turn) {
          if (turn.command) throw failedPrecondition("The current supply is unavailable for native commands.");
          const { state } = await turn.session.status();
          if (state !== "idle" && state !== "error") throw busy("The current supply session is active.");
        }
        let account: PoolBinding | undefined;
        if (entry.kind === "account" && !isNative) {
          const installation = await adapter.probe((await destination()).entry);
          if (!installation.available) throw failedPrecondition(installation.reason ?? "Harness installation is unavailable.");
          try {
            const { id: accountId, accountFingerprint, isNative: accountIsNative } = await this.services.accounts.resumePoolAccount(adapter, installation,
              entry.accountId, resolved.options.model, false);
            account = { accountId, accountFingerprint, isNative: accountIsNative, installation };
          } catch (error) {
            if (!automatic() || !isVortexError(error) ||
                ![DETAIL_CODES.LOGIN_REQUIRED, DETAIL_CODES.ACCOUNT_NOT_FOUND].some(code => code === error.details?.code)) throw error;
            excludedEntries.add(entry.id);
            continue;
          }
        }
        if (input.nativeSessionId && !input.record && (identity?.supply?.mode === "follow-base" || !identity) && entry.kind !== "account")
          throw invalidArgument("Resume a recorded session to attach its gateway supply.");
        const bindingEpoch = (turn?.binding.bindingEpoch ?? saved?.bindingEpoch ?? 0) + Number(changed);
        const continuation = turn && (full ? await fullSupplyContinuation(turn.session.history?.bind(turn.session))
          : continuationFromHistory(await turn.session.history?.({ limit: poolHistoryLimit }).catch(() => undefined)));
        held = cold;
        return { entry, policy, bindingEpoch, pinnedSupplyId: pin, account, continuation: continuation || undefined,
          isNative, retryNativeLogin: isNative === true && automatic(), activeProviderId: activeRoute?.providerId,
          fullHistory: !turn && hard && saved?.gatewayProtocol === "openai-responses",
          ...(held && reservation && { finishAllocation: reservation.commit, cancelAllocation: reservation.cancel }) };
      }
    } finally { if (!held) await reservation?.cancel(); }
  }

  private async planSelected(input: PlannerInput, resolved: ReturnType<typeof resolveIdentity>, destination: SessionDestination,
    resources: Resource[], targetAdapter: HarnessAdapter, replacing?: SessionPlan["release"], previousPool?: PreviousPoolTurn,
    selected?: SelectedSupply): Promise<SessionPlan> {
    const { caller } = input;
    const harness = resolved.harness!;
    const { accounts, supplyPools } = this.services;
    const oldRoute = resolveSessionRoute(resolved.identity);
    const entry = selected?.entry;
    const saved = input.record;
    const savedEntry = saved && supplyEntryFromSession(saved);
    const retained = saved && (!savedEntry || savedEntry === entry?.id) ? parseSessionRoute(saved["x-vortex"]?.route) : undefined;
    let currentRoute = oldRoute;
    if (entry?.kind === "gateway") {
      const gateway = resources.find((row): row is Gateway => row.kind === "gateway" && row.id === entry.gatewayId);
      if (!gateway || isExternalGateway(gateway)) throw failedPrecondition("The selected gateway was removed.");
      currentRoute = { mode: "gateway", gatewayId: entry.gatewayId };
      resolved = { ...resolved, gateway, options: { ...resolved.options, model: entry.lockedModelId } };
    } else if (entry?.kind === "account") {
      const fixed = !selected?.isNative && retained?.mode === "account" && retained.accountId === entry.accountId ||
        !resolved.identity?.supply && oldRoute.mode === "account" && oldRoute.accountId === entry.accountId;
      currentRoute = fixed ? { mode: "account", accountId: entry.accountId }
        : selected?.isNative ? { mode: "native" } : { mode: "account-pool" };
      resolved = { ...resolved, gateway: undefined };
    }
    const { gateway } = resolved;
    if (saved && (!selected || !savedEntry)) requireSavedRoute(saved, currentRoute);
    if (saved && entry && savedEntry && savedEntry !== entry.id) {
      if (input.workbench) throw failedPrecondition("The original supply is unavailable.");
      const owner = this.services.vault.sessionOwner(configDigest([saved.targetId, saved.nativeSessionId]));
      if (owner && caller.callerKind !== "host" && owner !== callerKey(caller)) throw forbidden("Native session belongs to another caller.");
      if (this.active.has(saved.id)) throw busy("This session record is already open.");
      const old = parseSessionRoute(saved["x-vortex"]?.route);
      if (old?.mode === "account-pool") selected!.continuation = await this.poolContinuation(input, targetAdapter, await targetAdapter.probe(destination.entry), saved);
      else if (old && saved.nativeSessionId && targetAdapter.readHistory) {
        const gatewayKey = old.mode === "gateway" ? gatewayProfileKey(saved.id, saved, savedEntry) : undefined;
        const prior = await sessionLocation(this.services, input, destination, old, resolved.identity?.id, undefined, gatewayKey);
        try {
          const read = (options?: Parameters<NonNullable<HarnessSession["history"]>>[0]) => targetAdapter.readHistory!({
            ...options, entryPath: prior.installation.entryPath, environment: prior.environment, cwd: input.cwd,
            nativeSessionId: checkNativeSessionId(saved.nativeSessionId),
          });
          selected!.continuation = selected!.fullHistory ? await fullSupplyContinuation(read)
            : continuationFromHistory(await read({ limit: poolHistoryLimit }).catch(() => undefined));
        } finally { prior.releaseAccountSession?.(); }
      } else if (selected!.fullHistory) await fullSupplyContinuation(undefined);
      input = { ...input, record: undefined, nativeSessionId: undefined, poolSwitch: true, predecessorRecordId: saved.id };
    }
    let pool: PoolBinding | undefined;
    let continuation = selected?.continuation;
    if (currentRoute.mode === "account-pool") {
      if (!input.record && input.nativeSessionId)
        throw invalidArgument("Resume a recorded session to use an account pool.");
      const installation = selected?.account?.installation ?? await targetAdapter.probe(destination.entry);
      if (!installation.available) throw failedPrecondition(installation.reason ?? "Harness installation is unavailable.");
      if (selected?.account) pool = selected.account;
      else {
        const { id: accountId, accountFingerprint, isNative } = entry?.kind === "account"
          ? await accounts.resolveAccount(harness.targetId, entry.accountId) : input.workbench && input.record
          ? await accounts.resumePoolAccount(targetAdapter, installation, savedPoolAccountId(input.record), resolved.options.model)
          : await accounts.selectPoolAccount(targetAdapter, installation, resolved.options.model);
        pool = { accountId, accountFingerprint, isNative, installation };
      }
      const { accountId, accountFingerprint } = pool;
      const savedFingerprint = (input.record?.["x-vortex"] as { resolvedAccountFingerprint?: unknown } | undefined)?.resolvedAccountFingerprint;
      if (input.record && (!entry && savedPoolAccountId(input.record) !== accountId ||
          (isValidAccountFingerprint(savedFingerprint) && savedFingerprint !== accountFingerprint))) {
        if (input.workbench) throw failedPrecondition("The original Harness account login changed.");
        const record = input.record;
        const active = this.active.get(record.id);
        if (active && active.release !== replacing) throw busy("This session record is already open.");
        const owner = this.services.vault.sessionOwner(configDigest([record.targetId, record.nativeSessionId]));
        if (owner && caller.callerKind !== "host" && owner !== callerKey(caller))
          throw forbidden("Native session belongs to another caller.");
        continuation = await this.poolContinuation(input, targetAdapter, installation, record);
        input = { ...input, record: undefined, nativeSessionId: undefined, predecessorRecordId: record.id,
          title: input.title ?? (typeof record.title === "string" ? record.title : undefined) };
      } else if (previousPool) {
        const record = previousPool.recordId ? await this.records.find(previousPool.recordId, caller,
          input.member?.registration.id, input.member?.member.id).catch(() => undefined) : undefined;
        continuation = await this.poolContinuation(input, targetAdapter, installation, record, previousPool.session);
      }
    }
    const resumesNativeSession = Boolean(input.nativeSessionId || input.record?.nativeSessionId);
    if (!input.workbench && resumesNativeSession && !targetAdapter.capabilities.resume) {
      throw notSupported(`Harness "${harness.targetId}" does not support resuming an existing native session.`);
    }
    if (!input.workbench && input.nativeSessionId) {
      const existingOwner = this.services.vault.sessionOwner(configDigest([harness.targetId, input.nativeSessionId]));
      if (existingOwner && caller.callerKind !== "host" && existingOwner !== callerKey(caller)) {
        throw forbidden("Native session belongs to another caller.");
      }
      if (existingOwner) {
        const existingRecord = await this.records.findByNative(harness.targetId, input.nativeSessionId);
        if (existingRecord) {
          requireSavedRoute(existingRecord, currentRoute);
          if (entry && supplyEntryFromSession(existingRecord) !== entry.id)
            throw failedPrecondition("Resume the original record to use its supply binding.", { code: DETAIL_CODES.SESSION_ROUTE_CHANGED });
        }
      }
    }
    let sessionProtocol: GatewayProtocol | undefined;
    if (gateway) {
      const supported = targetAdapter.capabilities.supportedModelProtocols ?? [];
      const compatible = getGatewayIngressProtocols(gateway).filter(protocol => supported.includes(protocol));
      const model = resolved.options.model;
      let preferred: GatewayProtocol[] | undefined;
      if (isProviderGateway(gateway)) {
        const modelProtos = model ? collectProviderModels(gateway).find(({ id }) => id === model)?.protocols : undefined;
        preferred = modelProtos?.length ? modelProtos : getProviderNativeProtocols(gateway);
      } else if (isGatewayGroup(gateway)) {
        const providersById = new Map(resources
          .filter((r): r is ProviderGateway => r.kind === "gateway" && isProviderGateway(r))
          .map(r => [r.id, r]));
        const exposed = gateway.virtualModels?.filter(vm => vm.exposed !== false);
        const targetVm = exposed?.length
          ? exposed.find(vm => vm.id === (model ?? gateway.defaultModel)) ?? exposed[0]
          : undefined;
        const routes = (targetVm?.routes ?? gateway.routes).filter(r => r.enabled !== false);
        const firstRoute = routes.find(r => providersById.has(r.gatewayId));
        const firstTarget = firstRoute && providersById.get(firstRoute.gatewayId);
        if (firstTarget) {
          const epProto = resolveProviderModelEndpoint(firstTarget, firstRoute.model ?? model).endpoint.protocol;
          preferred = [epProto, ...getProviderNativeProtocols(firstTarget).filter(p => p !== epProto)];
        }
      }
      sessionProtocol = preferred?.find(protocol => compatible.includes(protocol)) ?? compatible[0];
      if (!sessionProtocol) {
        throw notSupported(
          `Harness "${harness.targetId}" does not support gateway "${gateway.id}".`,
          {
            code: "GATEWAY_PROTOCOL_INCOMPATIBLE",
            targetId: harness.targetId,
            ...(gateway.protocol ? { protocol: gateway.protocol } : {}),
            supportedProtocols: supported,
          },
        );
      }
    }
    const workspaceRoot = input.member?.root ?? input.profileMember?.root;
    const recordId = input.record?.id ?? randomUUID();
    const memberId = input.member?.member.id ?? input.profileMember?.memberId;
    const workspaceId = input.member?.registration.id ?? input.profileMember?.workspaceId;
    const cwd = await canonicalSandboxPath(input.cwd);
    let previous: ActiveRecord | undefined;
    const unregister = () => {
      if (this.active.get(recordId) !== active) return;
      if (previous && !previous.released) this.active.set(recordId, previous);
      else this.active.delete(recordId);
    };
    const active: ActiveRecord = { workspaceId, memberId, cwd, permissionMode: resolved.options.permissionMode,
      pending: true, release: async () => unregister() };
    const register = () => {
      previous = this.active.get(recordId);
      if (previous && previous.release !== replacing) throw busy("This session record is already open.");
      this.active.set(recordId, active);
    };
    // Cleanup checks pending records under this lock. Slow startup can proceed after registration.
    if (workspaceRoot) {
      const unlock = await acquireWorkspaceArtifactLock(workspaceRoot);
      try { register(); }
      finally { await unlock().catch(error => { unregister(); throw error; }); }
    }
    let releaseAccountSession: (() => void) | undefined;
    const releaseOnError = (error: unknown): never => {
      unregister();
      releaseAccountSession?.();
      throw error;
    };
    const accountId = currentRoute.mode === "account" ? currentRoute.accountId : pool?.accountId;
    const locate = async () => {
      const gatewayKey = currentRoute.mode === "gateway" && !input.nativeSessionId
        ? gatewayProfileKey(recordId, input.record, entry?.kind === "gateway" ? entry.id : undefined)
        : entry?.kind === "gateway" ? configDigest(entry.id).slice(0, 20) : undefined;
      const location = await sessionLocation(this.services, input, destination, currentRoute, resolved.identity?.id, pool, gatewayKey);
      releaseAccountSession = location.releaseAccountSession;
      if (!gateway && !pool) {
        const { adapter, installation, environment } = location;
        const status = await adapter.loginStatus({ installation, environment, model: resolved.options.model });
        if (location.account) await accounts.recordLoginStatus(location.account.id, status);
        else if (currentRoute.mode === "native" && !location.isolatedNative && adapter.capabilities.identityLogin && status.state !== "unknown") {
          // Unbound native sessions can probe in parallel. Only the shared slot write needs a lock.
          const id = nativeHarnessAccountId(harness.targetId);
          await accounts.withAccountLock(id, async () => {
            if ((await accounts.findRecord(id))?.isNative) await accounts.recordLoginStatus(id, status);
          });
        }
        if (status.state === "logged-out") throw accountLoginRequired(location.account);
      }
      return location;
    };
    const location = await (accountId
      ? accounts.withAccountLock(accountId, locate) : locate()).catch(releaseOnError);
    const { installation, environment, harnessDir } = location;
    const skippedSkills = targetAdapter.capabilities.skills === true ? [] :
      resolved.tools.flatMap(({ tool }) => tool.kind === "skill" ? [tool.targetId] : []);
    const toolsToFreeze = skippedSkills.length ? resolved.tools.filter(({ tool }) => tool.kind !== "skill") : resolved.tools;
    const frozen = await this.services.freeze(toolsToFreeze, caller, input.member ? workspacePaths(input.member.root).runs : undefined)
      .catch(releaseOnError);
    let pluginLease: PluginLease | undefined;
    let gatewayLeaseId: string | undefined;
    let modelEndpoint: HarnessModelEndpoint | undefined;
    let invalidatedReason: string | null = null;
    const invalidationListeners = new Set<(reason: string) => void>();
    let offPluginExit: (() => void) | undefined;
    let claimed = false;
    let trackedLease: ReturnType<typeof supplyPools.trackLease> | undefined;

    const cleanupPreClaim = async () => {
      releaseAccountSession?.();
      trackedLease?.release();
      offPluginExit?.();
      offPluginExit = undefined;
      invalidationListeners.clear();
      try {
        if (gatewayLeaseId && pluginLease) {
          const leaseId = gatewayLeaseId;
          gatewayLeaseId = undefined;
          try {
            await pluginLease.call(
              "gateway.revokeEndpoint",
              { leaseId },
              { callerKind: "plugin", callerId: "vortex.core" },
            );
          } catch {}
        }
      } finally {
        try {
          if (pluginLease) {
            const lease = pluginLease;
            pluginLease = undefined;
            lease.release();
          }
        } finally {
          await this.services.release(frozen.id, caller).catch(() => {});
        }
      }
    };

    try {
      if (gateway && isExternalGateway(gateway)) {
        modelEndpoint = buildExternalGatewayEndpoint(gateway, this.services.vault);
      } else if (gateway) {
        if (!this.services.gatewayProvider || !this.services.leasePlugin) {
          throw failedPrecondition("Model gateway service is unavailable.", { code: DETAIL_CODES.GATEWAY_PROVIDER_UNAVAILABLE });
        }
        const providerId = this.services.gatewayProvider();
        pluginLease = await this.services.leasePlugin(providerId);
        offPluginExit = pluginLease.onExit(() => {
          if (invalidatedReason !== null) return;
          invalidatedReason = `Gateway plugin "${providerId}" exited.`;
          for (const listener of [...invalidationListeners]) {
            try {
              listener(invalidatedReason);
            } catch {}
          }
          invalidationListeners.clear();
        });
        const locked = entry?.kind === "gateway" ? { lockedModelId: entry.lockedModelId, sessionAffinityKey: recordId,
          thresholdPolicy: selected!.policy } satisfies Pick<GatewayIssueEndpointInput, "lockedModelId" | "sessionAffinityKey" | "thresholdPolicy"> : undefined;
        const issued = await pluginLease.call<{ leaseId?: unknown; endpoint?: unknown }>(
          "gateway.issueEndpoint",
          { gatewayId: gateway.id, targetId: harness.targetId, protocol: sessionProtocol!, ...locked,
            ...(resolved.identity && { identityId: resolved.identity.id }),
            workspaceId: input.member?.registration.id ?? input.profileMember?.workspaceId,
            memberId: input.member?.member.id ?? input.profileMember?.memberId,
            ...(input.secretaryId && { secretaryId: input.secretaryId, recordId }),
            workspacePath: await realpath(workspaceRoot ?? input.cwd).catch(() => workspaceRoot ?? input.cwd) },
          { callerKind: "plugin", callerId: "vortex.core" },
        );
        if (typeof issued?.leaseId === "string" && issued.leaseId.trim()) {
          gatewayLeaseId = issued.leaseId.trim();
        }
        if (!gatewayLeaseId) {
          throw failedPrecondition("Gateway plugin returned a missing leaseId.", {
            code: "GATEWAY_ENDPOINT_INVALID",
            gatewayId: gateway.id,
          });
        }
        modelEndpoint = validateIssuedGatewayEndpoint(gateway, issued.endpoint, sessionProtocol!, locked?.lockedModelId);
        if (locked && entry && selected) {
          trackedLease = supplyPools.trackLease(harness.targetId, resolved.identity?.id, entry, selected.policy, pluginLease, gatewayLeaseId);
          await trackedLease.refresh();
        }
        if (invalidatedReason !== null) {
          throw unavailable(invalidatedReason);
        }
      }

      let egress: HarnessEgress | undefined;
      const release = async () => {
        if (active.released) return;
        active.released = true;
        releaseAccountSession?.();
        await selected?.cancelAllocation?.();
        trackedLease?.release();
        offPluginExit?.();
        offPluginExit = undefined;
        invalidationListeners.clear();
        try {
          if (gatewayLeaseId && pluginLease) {
            const leaseId = gatewayLeaseId;
            gatewayLeaseId = undefined;
            try {
              await pluginLease.call(
                "gateway.revokeEndpoint",
                { leaseId },
                { callerKind: "plugin", callerId: "vortex.core" },
              );
            } catch {}
          }
        } finally {
          try {
            if (pluginLease) {
              const lease = pluginLease;
              pluginLease = undefined;
              lease.release();
            }
          } finally {
            unregister();
            try { await egress?.release(); }
            finally {
              try { if (!input.workbench) await this.services.memberKeys.revoke(recordId); }
              finally { await this.services.release(frozen.id, caller); }
            }
          }
        }
      };
      if (!workspaceRoot) register();
      active.release = release;
      active.pending = Boolean(input.handoff || input.poolSwitch);
      claimed = true;
      const onInvalidated: SessionPlan["onInvalidated"] = gateway
        ? (listener) => {
            if (invalidatedReason !== null) {
              listener(invalidatedReason);
              return () => {};
            }
            invalidationListeners.add(listener);
            return () => {
              invalidationListeners.delete(listener);
            };
          }
        : undefined;
      try {
        const scope = await resolveSessionSandbox(this.services.home, input, cwd, resources);
        const browserLoopback = scope && !("secretary" in scope) && toolsToFreeze.some(({ tool }) => isLocalBrowserTool(tool));
        const readPolicy = scope && "readPolicy" in scope ? scope.readPolicy : undefined;
        const modelUrl = modelEndpoint && new URL(modelEndpoint.baseUrl);
        const modelPort = modelUrl && isLiteralLoopbackHost(modelUrl.hostname)
          ? Number(modelUrl.port || (modelUrl.protocol === "https:" ? 443 : 80)) : undefined;
        let gatewayPort: ReturnType<NonNullable<Services["gatewayPort"]>> | undefined;
        const listLocalPorts = async () => {
          const [gateway, ...leases] = await Promise.all([gatewayPort ??= this.services.gatewayPort?.() ?? Promise.resolve(undefined),
            ...(scope?.workspaceIds ?? []).map(id => this.services.listWorkspacePorts?.(id) ?? [])]);
          return [...(modelPort ? [modelPort] : []), ...(gateway ? [gateway] : []), ...leases.flatMap(rows => rows.map(row => row.port))];
        };
        const workspace = scope ? await prepareWorkspaceSandbox(scope.root, scope.workspace,
          memberId ?? "ext-" + configDigest(recordId).slice(0, 12), harnessDir, environment, this.services.home, this.services.privateRoot,
          installation.kind, harness.targetId === "codex-cli" && !environment?.configDir, resolved.options.permissionMode === "read-only",
          input.hostMcp ? join(this.services.privateRoot, "members", recordId + ".key") : undefined, scope) : undefined;
        const spawnPrefix = 'workspaceSandboxLaunch' in targetAdapter.capabilities && targetAdapter.capabilities.workspaceSandboxLaunch === true;
        const linuxHostLoopback = installation.targetId === "opencode-cli" && /^v?1\./.test(installation.version ?? "");
        egress = await prepareHarnessEgress(this.services.network, destination.entry, installation.kind, workspace?.environment ?? environment,
          this.services.privateRoot, { workspace, spawnPrefix, linuxHostLoopback, proxyPolicy: {
            policy: browserLoopback ? { ...scope.policy, localPortMode: "all-local" } : scope?.policy,
            readPolicy: browserLoopback && readPolicy ? async () => ({ ...await readPolicy(), localPortMode: "all-local" }) : readPolicy,
            listLocalPorts,
          } });
        const plan = await this.finish(
          input, destination, egress, location,
          resolved, frozen, recordId, release, currentRoute, targetAdapter.capabilities, modelEndpoint, onInvalidated, pool?.accountFingerprint, selected, sessionProtocol,
        );
        if (skippedSkills.length) (plan.warnings ??= []).push({
          code: "ADAPTER_SKILLS_UNSUPPORTED",
          message: `Harness "${harness.targetId}" does not support mounting skills: ${skippedSkills.join(", ")}.`,
        });
        if (accountId) {
          plan.serializeOpen = work => accounts.withAccountLock(accountId, async () => {
            const identity = resolved.identity && await readResource(this.services.home, "identity", resolved.identity.id).catch(error => {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            });
            if (!selected) requireSameSessionRoute(currentRoute, resolveSessionRoute(identity?.kind === "identity" ? identity : undefined));
            else if (resolved.identity && !isDeepStrictEqual(resolved.identity.document, identity?.document))
              throw failedPrecondition("The identity supply changed during startup.", { code: DETAIL_CODES.SESSION_ROUTE_CHANGED });
            const record = await accounts.resolveAccount(targetAdapter.targetId, accountId);
            if (record.lastAuthState === "logged-out" || (!selected && pool && record.enabled === false)) throw accountLoginRequired(record);
            if (pool) {
              const latest = await readResource(this.services.home, "harness", harness.id);
              if ((resolved.identity && (identity?.kind !== "identity" || identity.harness !== harness.id)) || latest.kind !== "harness" ||
                  latest.targetId !== harness.targetId || latest.entryPath !== destination.harness.entryPath)
                throw failedPrecondition("The original Harness installation changed.", { code: DETAIL_CODES.LOCATION_REMOVED });
              if (previousPool && input.member) {
                const member = await this.currentPoolMember(input, previousPool.memberRoot);
                if (!isDeepStrictEqual(member?.group.sharedTools, input.member.group.sharedTools) ||
                    !isDeepStrictEqual(member?.member.tools, input.member.member.tools))
                  throw failedPrecondition("The member tool authorization changed during session startup.");
                if (member?.member.permissionMode !== input.member.member.permissionMode)
                  throw failedPrecondition("The member execution permission changed during session startup.");
              }
              if ((record.isNative === true) !== (pool.isNative === true) || record.accountFingerprint !== pool.accountFingerprint ||
                  (pool.accountFingerprint && targetAdapter.readAccountFingerprint &&
                    await this.readPoolFingerprint(targetAdapter, record) !== pool.accountFingerprint))
                throw failedPrecondition("The Harness account login changed during session startup.");
            }
            return work();
          });
        }
        if (selected && plan.supply && !input.workbench) {
          const binding = plan.supply;
          plan.prepareNextTurn = async current => {
            const replacement = await this.planInput({ ...input, record: undefined, nativeSessionId: undefined, handoff: undefined,
              poolSwitch: true, predecessorRecordId: current.recordId }, undefined, undefined, { ...current, binding, protocol: sessionProtocol,
              harnessId: harness.id, targetId: harness.targetId, memberRoot: scope?.member ? scope.root : undefined });
            if (!replacement) await trackedLease?.refresh();
            return replacement;
          };
        } else if (pool && !input.workbench) {
          const binding = pool;
          if (continuation) plan.continuation = continuation;
          plan.prepareNextTurn = async current => {
            const decision = await accounts.resolvePool(harness.targetId, { model: resolved.options.model });
            if (decision.selectedAccountId === binding.accountId && current.quotaScopeIsCurrent() &&
                await this.poolLoginMatches(binding, targetAdapter, harness.id, current.command) && current.quotaScopeIsCurrent()) return;
            if (current.command) throw failedPrecondition("The current account is unavailable for native commands.");
            const { state } = await current.session.status();
            if (state !== "idle" && state !== "error") throw busy("The current account session is active.");
            return this.planInput({ ...input, record: undefined, nativeSessionId: undefined, handoff: undefined,
              poolSwitch: true, predecessorRecordId: current.recordId }, undefined, {
              session: current.session, recordId: current.recordId, harnessId: harness.id,
              targetId: harness.targetId, memberRoot: scope?.member ? scope.root : undefined,
            });
          };
        }
        if (continuation) plan.continuation = continuation;
        return plan;
      } catch (error) {
        await release();
        throw error;
      }
    } catch (error) {
      if (!claimed) {
        unregister();
        await cleanupPreClaim();
      }
      throw error;
    }
  }

  private async currentPoolMember(input: Input, originalRoot: string | undefined): Promise<Input["member"]> {
    const saved = input.member;
    if (!saved) return;
    if (!this.services.canOpenMember(input.caller)) throw forbidden("Member sessions require an official project-group capability.");
    const fresh = await workspaceMember(this.services.home, saved.registration.id, saved.member.id);
    if (fresh.root !== saved.root || await realpath(fresh.root).catch(() => undefined) !== originalRoot ||
        fresh.member.identity !== input.ref.identity || fresh.member.harness !== input.ref.harness)
      throw failedPrecondition("The original member assignment changed.", { code: DETAIL_CODES.SESSION_ROUTE_CHANGED });
    return fresh;
  }

  private async readPoolFingerprint(adapter: HarnessAdapter, account: HarnessAccountRecord): Promise<string | null> {
    if (!adapter.readAccountFingerprint) return null;
    if (account.isNative === true) return adapter.readAccountFingerprint().catch(() => null);
    const configDir = await existingAccountDir(this.services.privateRoot, account).catch(() => undefined);
    return configDir ? adapter.readAccountFingerprint({ environment: { configDir } }).catch(() => null) : null;
  }

  private async poolLoginMatches(binding: PoolBinding, adapter: HarnessAdapter, harnessId: string, command: boolean): Promise<boolean> {
    const { accountId, accountFingerprint } = binding;
    const account = await this.services.accounts.resolveAccount(adapter.targetId, accountId);
    if (account.enabled === false || account.lastAuthState === "logged-out" || account.accountFingerprint !== accountFingerprint ||
        (account.isNative === true) !== (binding.isNative === true)) return false;
    if (!command && accountFingerprint && adapter.readAccountFingerprint)
      return await this.readPoolFingerprint(adapter, account) === accountFingerprint;
    const status = await this.services.accounts.status({ accountId, harnessId, refresh: true });
    return status.accountFingerprint === accountFingerprint && status.supported &&
      (command ? status.state === "logged-in" : status.state !== "logged-out");
  }

  private async poolContinuation(input: Input, adapter: HarnessAdapter, installation: HarnessInstallation,
    record?: SessionRecord, live?: HarnessSession): Promise<string | undefined> {
    const liveHistory = continuationFromHistory(await live?.history?.({ limit: poolHistoryLimit }).catch(() => undefined));
    if (liveHistory) return liveHistory;
    if (!record?.nativeSessionId || !adapter.readHistory) return;
    const { home, privateRoot, accounts } = this.services;
    const accountId = savedPoolAccountId(record);
    const member = input.profileMember ?? (input.member && {
      root: input.member.root, workspaceId: input.member.registration.id, memberId: input.member.member.id,
    });
    const history = await (async () => {
      const account = await accounts.findRecord(accountId);
      const native = account?.targetId === record.targetId && account.isNative === true;
      const identityProfileDir = native ? undefined : await existingAccountDir(privateRoot, { targetId: record.targetId, id: accountId });
      if (!native && !identityProfileDir) return;
      const harnessDir = native ? member && harnessPath(member.root, member.memberId, record.targetId)
        : member ? memberAccountProfile(privateRoot, record.targetId, member.workspaceId, member.memberId, accountId)
          : poolAccountProfile(home, record.targetId, poolAccountProfileKey(record.identity, record.harnessId), accountId);
      const { environment, nativeDir } = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir });
      const expected = harnessDir ?? nativeDir;
      const root = native ? member?.root ?? nativeDir : member ? privateRoot : home;
      if (record.harnessDir !== expected || !await existingQuotaProfile(root, expected)) return;
      return adapter.readHistory!({ entryPath: installation.entryPath, environment, cwd: input.cwd,
        nativeSessionId: checkNativeSessionId(record.nativeSessionId), limit: poolHistoryLimit });
    })().catch(() => undefined);
    return continuationFromHistory(history);
  }
  private async workbenchResume({ record, workspace, cwd: externalCwd, owner }: IndexedSessionRecord, caller: RpcCallContext,
    override?: SessionSandboxSpec): Promise<PlannerInput> {
    if (!record.nativeSessionId) throw failedPrecondition("The record has no native session ID.");
    const saved = object(record["x-vortex"] ?? {}, "record configuration");
    const boundOwner = this.services.vault.sessionOwner(configDigest([record.targetId, record.nativeSessionId]));
    const sourceOwner = owner ?? saved.sessionOwner;
    if (!boundOwner) throw failedPrecondition("The original native session binding is missing.",
      { code: DETAIL_CODES.SESSION_RECORD_MISSING, recordId: record.id });
    if ((sourceOwner !== undefined && sourceOwner !== boundOwner) ||
        (sourceOwner === undefined && boundOwner.startsWith("plugin:") && typeof saved.ownerPluginId === "string" &&
          boundOwner !== "plugin:" + saved.ownerPluginId)) {
      throw conflict("The session record disagrees with its native owner.", { code: DETAIL_CODES.SESSION_RECORD_CONFLICT, recordId: record.id });
    }
    const savedCwd = workspace ? saved.cwd ?? record.cwd : externalCwd;
    if (typeof savedCwd !== "string" || !savedCwd.trim()) throw failedPrecondition("The original session directory was not recorded.");
    const cwd = workspace ? resolve(workspace.root, savedCwd) : savedCwd;
    if (!isAbsolute(cwd)) throw invalidArgument("Record cwd must be absolute.");
    const sandbox = workspace ? undefined : parseSessionSandbox(saved.sandbox);
    return { caller, ref: reference(record), record, cwd: await existingLocation(workspace?.root ?? cwd, cwd), profileMember: workspace &&
      { root: workspace.root, workspaceId: workspace.id, memberId: workspace.memberId },
      workbench: true, sandbox: sandbox?.scope === "secretary" ? sandbox : override ?? sandbox,
      extra: {}, permissionMode: undefined, omitTools: false, hostMcp: false,
      ...(isValidHikooId(saved.secretaryId) && { secretaryId: saved.secretaryId }),
      ...(saved.assessmentWorkspace === true && { assessmentWorkspace: true }) };
  }

  private async input(params: Record<string, unknown>, caller: RpcCallContext, mode: "open" | "openMember" | "resume"): Promise<PlannerInput> {
    directCaller(caller);
    fields(params, mode === "open" ? ["identity", "harness", "cwd", "extra", "hostMcp", "nativeSessionId", "omitTools", "handoff", "relayThreadId", "assessmentWorkspace", "predecessorRecordId", "permissionMode", "secretaryId", "sandbox", "pinnedSupplyId"] : mode === "openMember"
      ? ["workspaceId", "memberId", "extra", "hostMcp", "handoff", "predecessorRecordId", "pinnedSupplyId"] : ["workspaceId", "memberId", "recordId", "permissionMode", "secretaryId", "sandbox", "pinnedSupplyId"]);
    const { pinnedSupplyId } = params;
    if (pinnedSupplyId !== undefined && !isSupplyEntryId(pinnedSupplyId)) throw invalidArgument("Invalid pinnedSupplyId.");
    if (params.sandbox !== undefined && !this.services.canOpenMember(caller)) throw forbidden("会话沙箱配置仅允许宿主与官方项目组插件指定。");
    if (params.sandbox !== undefined && params.memberId !== undefined)
      throw invalidArgument("成员会话使用所属工作区的沙箱策略。", { code: "INVALID_SESSION_SANDBOX" });
    const sandbox = parseSessionSandbox(params.sandbox);
    const { permissionMode } = params;
    if (permissionMode !== undefined) {
      if (!this.services.canOpenMember(caller)) throw forbidden("Execution permission overrides require the official groups capability.");
      if (!isExecutionPermissionMode(permissionMode)) throw invalidArgument("Invalid permissionMode.");
      if (params.workspaceId !== undefined) throw invalidArgument("Configure execution permissions on the project-group seat.");
    }
    const predecessorRecordId = params.predecessorRecordId;
    if (predecessorRecordId !== undefined) {
      if (!this.services.canOpenMember(caller)) throw forbidden("Session predecessors require the official groups capability.");
      if (!isSessionRecordId(predecessorRecordId)) throw invalidArgument("Invalid predecessorRecordId.");
    }
    let handoff: Input["handoff"];
    if (params.handoff !== undefined) {
      if (!this.services.canOpenMember(caller)) throw forbidden("Private handoff requires the official groups capability.");
      const input = object(params.handoff, "handoff");
      fields(input, ["previousRecordId", "prompt"]);
      const prompt = string(input.prompt, "handoff prompt");
      if (prompt.length > 12_000) throw invalidArgument("Handoff prompt is too long.");
      const previousRecordId = input.previousRecordId;
      if (previousRecordId !== undefined && !isSessionRecordId(previousRecordId)) throw invalidArgument("Invalid handoff.previousRecordId.");
      if (predecessorRecordId && previousRecordId && predecessorRecordId !== previousRecordId)
        throw invalidArgument("predecessorRecordId and handoff.previousRecordId must match.");
      if (mode === "openMember" && !previousRecordId && !predecessorRecordId)
        throw invalidArgument("A member handoff requires a previous record.");
      handoff = { prompt, previousRecordId };
    }
    let rawExtra: Record<string, unknown>;
    try { rawExtra = object(params.extra === undefined ? {} : params.extra, "extra"); }
    catch { throw invalidArgument("extra must be an object."); }
    fields(rawExtra, ["model", "reasoningEffort", "systemPrompt", "tools", "title", "contextWindowTokens"]);
    const { contextWindowTokens } = rawExtra;
    if (contextWindowTokens !== undefined &&
        (typeof contextWindowTokens !== "number" || !Number.isSafeInteger(contextWindowTokens) || contextWindowTokens <= 0)) {
      throw invalidArgument("extra.contextWindowTokens must be a positive safe integer.");
    }
    let title: string | undefined;
    if (rawExtra.title !== undefined) {
      if (typeof rawExtra.title !== "string") throw invalidArgument("extra.title must be a non-empty string.");
      const normalized = rawExtra.title.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
      if (!normalized) throw invalidArgument("extra.title must be a non-empty string.");
      title = Array.from(normalized).slice(0, 120).join("");
    }
    const { title: _ignoredTitle, ...extraWithoutTitle } = rawExtra;
    let extra = extraWithoutTitle as IdentityExtra;
    if (extra.tools !== undefined && !Array.isArray(extra.tools)) throw invalidArgument("extra.tools must be an array.");
    if (mode === "open") {
      const cwd = string(params.cwd, "cwd");
      if (!isAbsolute(cwd)) throw invalidArgument("cwd must be absolute.");
      let nativeSessionId: string | undefined;
      if (params.nativeSessionId !== undefined) {
        if (handoff || predecessorRecordId) throw invalidArgument("Handoff and session predecessors require a new session.");
        nativeSessionId = string(params.nativeSessionId, "nativeSessionId").trim();
        if (
          nativeSessionId.length > 256 ||
          nativeSessionId === "." ||
          nativeSessionId === ".." ||
          /[\\/\u0000-\u001f\u007f-\u009f]/.test(nativeSessionId)
        ) {
          throw invalidArgument("Invalid nativeSessionId.");
        }
      }
      const relayThreadId = params.relayThreadId === undefined ? undefined : id(params.relayThreadId, "relayThreadId");
      if (relayThreadId && !this.services.canOpenMember(caller)) throw forbidden("Relay sessions require an official project-group capability.");
      if (params.secretaryId !== undefined && !this.services.canOpenMember(caller))
        throw forbidden("Secretary attribution requires the official groups capability.");
      const secretaryId = params.secretaryId === undefined ? undefined : id(params.secretaryId, "secretaryId");
      const hostMcp = parseHostMcpParam(params.hostMcp, relayThreadId === undefined ? "hikoo-secretary" : "hikoo-relay");
      if (hostMcp && !this.services.canOpenMember(caller)) throw forbidden("Host MCP sessions require an official project-group capability.");
      if (params.omitTools !== undefined && typeof params.omitTools !== "boolean") throw invalidArgument("omitTools must be a boolean.");
      if (params.assessmentWorkspace !== undefined) {
        const canAssess = this.services.canOpenAssessment
          ? this.services.canOpenAssessment(caller)
          : caller.callerKind === "plugin" && Boolean(caller.callerPrivileges?.includes("evaluation"));
        if (!canAssess) throw forbidden("Assessment workspaces require an official evaluation capability.");
        if (params.assessmentWorkspace !== true || nativeSessionId || params.omitTools || handoff || relayThreadId) {
          throw invalidArgument("Expected a new assessment workspace without host MCP.");
        }
      }
      validateHostMcpOptions(hostMcp, params);
      return { caller, ref: reference(params), cwd, extra, title, ...(nativeSessionId ? { nativeSessionId } : {}),
        hostMcp, relayThreadId, secretaryId, permissionMode, sandbox, omitTools: params.omitTools === true, handoff, predecessorRecordId, pinnedSupplyId,
        ...(params.assessmentWorkspace === true && { assessmentWorkspace: true }) };
    }
    if ((params.workspaceId === undefined) !== (params.memberId === undefined)) throw invalidArgument("workspaceId and memberId must be supplied together.");
    if (params.workspaceId !== undefined && !this.services.canOpenMember(caller)) throw forbidden("Member sessions require an official project-group capability.");
    const member = params.workspaceId === undefined ? undefined : await workspaceMember(this.services.home,
      id(params.workspaceId, "workspaceId"), id(params.memberId, "memberId"));
    if (mode === "openMember" && !member) throw invalidArgument("A workspace and member are required.");
    const record = mode === "resume" ? await this.records.find(string(params.recordId, "recordId"), caller,
      member?.registration.id, member?.member.id) : undefined;
    if (record?.nativeSessionId) {
      const owner = this.services.vault.sessionOwner(configDigest([record.targetId, record.nativeSessionId]));
      if (caller.callerKind !== "host" && owner !== callerKey(caller)) throw forbidden("Session record belongs to another caller.");
    }
    const saved = record ? object(record["x-vortex"] ?? {}, "record configuration") : undefined;
    const savedPermissionMode = saved?.permissionMode;
    const relayThreadId = isValidHikooId(saved?.relayThreadId) ? saved.relayThreadId : undefined;
    if (saved?.extra !== undefined) extra = object(saved.extra, "record extra") as IdentityExtra;
    const cwd = member ? (saved?.cwd === undefined ? resolve(memberWorkspaceRoot(member.root, member.member), member.member.cwd ?? ".")
      : resolve(member.root, string(saved.cwd, "record cwd"))) : string(record?.cwd, "record cwd");
    if (member && !isPathWithin(member.root, cwd)) throw invalidArgument("Member cwd must stay inside its workspace.");
    const hostMcp = mode === "resume"
      ? parseSavedHostMcp(saved?.hostMcp)
      : parseHostMcpParam(params.hostMcp, "hikoo-group-chat");
    if (hostMcp && !this.services.canOpenMember(caller)) throw forbidden("Host MCP sessions require an official project-group capability.");
    if (saved) validateHostMcpOptions(hostMcp, saved);
    if (hostMcp === "hikoo-secretary" && member)
      throw invalidArgument("Secretary host MCP cannot be used on a member session.");
    if (hostMcp === "hikoo-group-chat" && !member) throw invalidArgument("Group chat host MCP requires a member session.");
    if (hostMcp === "hikoo-relay" && (member || !relayThreadId))
      throw invalidArgument("Relay host MCP requires a relay thread session.");
    let secretaryId = isValidHikooId(saved?.secretaryId) ? saved.secretaryId : undefined;
    if (params.secretaryId !== undefined) {
      if (!this.services.canOpenMember(caller) || member || hostMcp !== "hikoo-secretary")
        throw forbidden("Secretary attribution requires an owned secretary session.");
      const requested = id(params.secretaryId, "secretaryId");
      if (saved?.secretaryId !== undefined && saved.secretaryId !== requested)
        throw forbidden("Session record belongs to another secretary.");
      secretaryId = requested;
    }
    return { caller, ref: reference(record ?? member!.member), cwd, extra, title: mode === "resume" ? undefined : title,
      member, record, hostMcp, relayThreadId, secretaryId, sandbox: !member ? sandbox ?? parseSessionSandbox(saved?.sandbox) : undefined,
      omitTools: saved?.omitTools === true, handoff, predecessorRecordId, pinnedSupplyId,
      permissionMode: permissionMode ?? (!member && isExecutionPermissionMode(savedPermissionMode) ? savedPermissionMode : undefined),
      ...(saved?.assessmentWorkspace === true && { assessmentWorkspace: true }) };
  }
  private async finish(input: PlannerInput, destination: SessionDestination, egress: HarnessEgress,
    { harnessDir, account, isolatedNative }: Pick<Awaited<ReturnType<typeof sessionLocation>>, "harnessDir" | "account" | "isolatedNative">,
    { options, tools, identity, gateway }: Pick<ReturnType<typeof resolveIdentity>, "options" | "tools" | "identity" | "gateway">,
    frozen: Awaited<ReturnType<typeof freezeTools>>, recordId: string, release: () => Promise<void>,
    route: SessionRoute, { quotaBuckets, contextWindowOverride, reasoningEfforts, permissionModes }: HarnessCapabilities, modelEndpoint?: HarnessModelEndpoint,
    onInvalidated?: SessionPlan["onInvalidated"], accountFingerprint?: string, selected?: SelectedSupply, gatewayProtocol?: GatewayProtocol): Promise<SessionPlan> {
    const mcpServers = await this.services.servers(frozen, destination);
    const env = egress.environment.env;
    if (egress.wrapMcpCommand && env?.HIKOO_SANDBOX_TMP_ROOT && env.TMPDIR) {
      const agentBrowser = mcpServers.filter(isAgentBrowserMcpServer);
      const agentKeys = ["AGENT_BROWSER_ARGS", "AGENT_BROWSER_SOCKET_DIR"].filter(key => env[key] !== undefined);
      if (agentKeys.length) {
        const defaults = Object.fromEntries(agentKeys.map(key => [key, env[key]]));
        for (const server of agentBrowser)
          server.command = await egress.wrapMcpCommand(server.command, defaults, server.env);
      }
      const playwright = mcpServers.filter(isPlaywrightMcpServer).filter(server => !agentBrowser.includes(server));
      if (playwright.length) {
        await privateDirectory(join(env.HIKOO_SANDBOX_TMP_ROOT, "pw-home"));
        const defaults = { HOME: join(env.TMPDIR, "pw-home"), PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath() };
        const keys = ["TMPDIR", "TMP", "TEMP", ...workspaceSandboxEnvKeys, "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
        const inherited = Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
        for (const server of playwright)
          server.command = await egress.wrapMcpCommand(server.command, { ...defaults, ...inherited }, server.env);
      }
    }
    const warnings: NonNullable<SessionPlan["warnings"]> = egress.warning ? [egress.warning] : [];
    const { quotaBucket: savedBucket, permissionMode: _savedPermissionMode, secretaryId: _savedSecretaryId, ...saved } =
      (input.record?.["x-vortex"] ?? {}) as Record<string, unknown>;
    const accountId = account?.id;
    const { permissionMode, contextWindowTokens, model, reasoningEffort, ...otherOptions } = options;
    const effectiveModel = model ?? modelEndpoint?.defaultModelId;
    const endpointModel = modelEndpoint?.models?.find(({ id }) => id === effectiveModel);
    const explicitOverride = contextWindowOverride === true ? contextWindowTokens : undefined;
    const configuredContextWindowTokens = explicitOverride ?? endpointModel?.contextLength;
    const requestModel = gateway && isExternalGateway(gateway)
      ? endpointModel?.requestModel ?? effectiveModel
      : effectiveModel;
    const bucket = route.mode === "native" && quotaBuckets === "model-family"
      ? normalizeModelFamilyBucket(effectiveModel) ?? (isValidQuotaBucket(savedBucket) ? savedBucket : undefined) : undefined;
    let ownerPluginId: string | undefined;
    if (input.member || input.hostMcp) {
      ownerPluginId = typeof saved.ownerPluginId === "string" ? saved.ownerPluginId
        : input.hostMcp ? this.services.memberOwner(input.caller) : input.caller.callerId;
      if (input.hostMcp && (!this.services.canOpenMember({ callerKind: "plugin", callerId: ownerPluginId }) ||
        (input.caller.callerKind !== "host" && ownerPluginId !== input.caller.callerId))) throw forbidden("Invalid host MCP owner.");
      if (input.hostMcp) {
        if (mcpServers.some((m) => m.name === input.hostMcp)) warnings.push({ code: "HOST_MCP_NAME_CONFLICT" });
        else {
          const scope = input.member ? "member" : input.hostMcp === "hikoo-relay" ? "relay" : "secretary";
          const key = await this.services.memberKeys.issue({
            scope, workspaceId: input.member?.registration.id ?? "", memberId: input.member?.member.id ?? "",
            recordId, ownerPluginId, hostMcpName: input.hostMcp,
          }, input.member?.root);
          mcpServers.push({ name: input.hostMcp, transport: "stdio", command: resolveElectronNodeExecPath(),
            args: [unpackedPath(fileURLToPath(new URL("./host-mcp.mjs", import.meta.url)))],
            env: { ELECTRON_RUN_AS_NODE: "1", HIKOO_MEMBER_KEY_FILE: key.file,
              HIKOO_HOST_MCP_NAME: input.hostMcp,
              ...(this.services.daemonEndpoint && { HIKOO_DAEMON_ENDPOINT: this.services.daemonEndpoint }) } });
        }
      }
    }
    const resolvedTools = tools.map(({ tool: { kind, targetId, digest } }) => ({ kind, targetId, digest }))
      .sort((a, b) => {
        const left = a.kind + ":" + a.targetId, right = b.kind + ":" + b.targetId;
        return left < right ? -1 : left > right ? 1 : 0;
      });
    const predecessorRecordId = input.predecessorRecordId ?? input.handoff?.previousRecordId;
    const previousRecordId = (input.handoff || input.poolSwitch) && predecessorRecordId;
    const activeProviderId = selected?.activeProviderId ?? (selected?.entry.kind === "gateway" && gateway && isProviderGateway(gateway)
      ? gateway.id : input.record?.["x-vortex"]?.activeProviderId);
    const observeGroupProvider = async () => {
      if (selected?.entry.kind !== "gateway" || !gateway || !isGatewayGroup(gateway)) return;
      const { id: entryId, gatewayId, lockedModelId } = selected.entry;
      const observed = await this.services.supplyPools.evaluateGateway([{ entryId, gatewayId, lockedModelId,
        sessionAffinityKey: recordId, policy: selected.policy }]).catch(() => undefined);
      return observed?.entries.find(row => row.entryId === entryId)?.activeRoute?.providerId;
    };
    const record: SessionRecord = { ...input.record, id: recordId, ...input.ref, harnessId: destination.harness.id,
      targetId: destination.harness.targetId, harnessDir, nativeSessionId: input.record?.nativeSessionId ?? input.nativeSessionId ?? "",
      createdAt: input.record?.createdAt ?? new Date().toISOString(),
      ...(input.title ? { title: input.title } : {}),
      "x-vortex": { ...saved, cwd: input.member ? relative(input.member.root, input.cwd) || "." : input.cwd,
        extra: input.extra, hostMcp: input.hostMcp, ownerPluginId, route, resolvedTools,
        ...(effectiveModel && { effectiveModel }),
        ...(gatewayProtocol && { gatewayProtocol }),
        ...(!input.record && !input.nativeSessionId && route.mode === "gateway" && { recordProfile: true }),
        ...(!input.record && input.nativeSessionId && selected?.entry.kind === "gateway" && { supplyProfile: true }),
        ...(selected && { boundSupplyEntry: selected.entry.id, bindingEpoch: selected.bindingEpoch, pinnedSupplyId: selected.pinnedSupplyId,
          pendingPinnedSupplyId: undefined, activeProviderId }),
        ...(permissionMode !== undefined && { permissionMode }),
        ...(route.mode === "account-pool" && { resolvedAccountId: accountId, resolvedAccountFingerprint: accountFingerprint }),
        ...(bucket && { quotaBucket: bucket }),
        ...(!input.record && { attachedNative: Boolean(input.nativeSessionId) }),
        ...(!input.record && isolatedNative && { isolatedNative: true }),
        ...(input.relayThreadId && { relayThreadId: input.relayThreadId }),
        ...(input.secretaryId && { secretaryId: input.secretaryId }),
        ...(!input.member && !input.profileMember && input.sandbox && { sandbox: input.sandbox }),
        ...(predecessorRecordId && predecessorRecordId !== recordId && { predecessorRecordId }),
        ...(input.omitTools ? { omitTools: true } : {}),
        ...(input.assessmentWorkspace && { assessmentWorkspace: true }) } };
    const location = input.member ? { root: input.member.root, memberId: input.member.member.id, previousRecordId } : undefined;
    const save = () => this.records.save(record, input.caller, input.cwd, location);
    let nativeBound = false;
    const bindNative = input.workbench && input.record ? undefined : async (nativeSessionId: string) => {
      const key = configDigest([record.targetId, nativeSessionId]);
      const owner = this.services.vault.sessionOwner(key);
      if (input.workbench && owner) throw conflict("The native session acquired a record during startup. Retry from the original record.",
        { code: DETAIL_CODES.SESSION_RECORD_CONFLICT });
      if (!owner) await this.services.vault.claimSession(key, callerKey(input.caller));
      else if (input.caller.callerKind !== "host" && owner !== callerKey(input.caller)) throw forbidden("Native session belongs to another caller.");
      (record["x-vortex"] as Record<string, unknown>).sessionOwner = owner ?? callerKey(input.caller);
      record.nativeSessionId = nativeSessionId;
      if (supply && supply.lastTurnAtMs !== record["x-vortex"]?.lastTurnAtMs) {
        const state = record["x-vortex"]!;
        state.lastTurnAtMs = supply.lastTurnAtMs;
        state.activeProviderId = supply.activeProviderId = await observeGroupProvider() ?? supply.activeProviderId;
      }
      await save();
      nativeBound = true;
      const active = this.active.get(recordId);
      if (active) active.pending = false;
    };
    const member = input.member;
    const restoreCurrent = member && previousRecordId
      ? () => this.records.restoreCurrent(member.root, member.member.id, recordId, previousRecordId) : undefined;
    // Amp issues its thread ID only on the first turn. A secretary can enter TUI before that.
    const persistOpen = Boolean(selected || (input.secretaryId && !input.record && !input.nativeSessionId && record.targetId === "amp-cli"));
    const rollbackOpen = persistOpen && !input.record ? async () => {
      if (input.handoff && nativeBound && restoreCurrent) await restoreCurrent();
      else await this.records.discardOpen(recordId, location);
    } : restoreCurrent;
    const supply: SessionSupplyBinding | undefined = selected && {
      entryId: selected.entry.id, sessionRecordId: recordId, bindingEpoch: selected.bindingEpoch,
      pinnedSupplyId: selected.pinnedSupplyId, lastTurnAtMs: input.record?.["x-vortex"]?.lastTurnAtMs,
      activeProviderId,
      ...(selected.entry.kind === "account" && { isNative: route.mode === "native" || account?.isNative === true }),
      persist: async changes => {
        const providerId = changes.lastTurnAtMs === undefined ? undefined : await observeGroupProvider();
        const updated = providerId ? { ...changes, activeProviderId: providerId } : changes;
        await this.records.patchSupply(recordId, selected.bindingEpoch, updated, location);
        Object.assign(record["x-vortex"]!, updated);
        if (providerId) supply!.activeProviderId = providerId;
      },
    };
    const commitOpen = persistOpen && (async (check?: () => void) => {
      if (!nativeBound && !(input.workbench && input.record)) await save();
      if (selected?.finishAllocation) await selected.finishAllocation(check);
      else check?.();
      const active = this.active.get(recordId);
      if (active) active.pending = false;
    });
    const stageOpen = selected && !input.record && input.handoff
      ? () => this.records.save(record, input.caller, input.cwd, location, false) : undefined;
    const extraDirs = input.member ? await collectMemberExtraDirs(input.member, input.cwd) : [];
    const nativeAccount = account?.isNative === true;
    const quotaScope: SessionPlan["quotaScope"] = nativeAccount || (route.mode === "native" && !isolatedNative)
      ? await this.services.nativeQuotaTarget(record.targetId, destination.harness.id)
      : account ? { scope: "account", scopeId: account.id }
        : route.mode === "native" ? { scope: "harness", scopeId: destination.harness.id } : undefined;
    const workspacePath = member?.root ?? input.profileMember?.root ?? input.cwd;
    const modelEfforts = selected?.entry.kind === "gateway" && effectiveModel
      ? this.services.modelReasoningEfforts?.(record.targetId, effectiveModel) ?? reasoningEfforts : reasoningEfforts;
    return {
      targetId: record.targetId,
      recordId,
      ...(supply && { supply, stageOpen }),
      ...(commitOpen && { commitOpen }),
      warnings,
      usageAttribution: {
        workspaceId: member?.registration.id ?? input.profileMember?.workspaceId,
        memberId: member?.member.id ?? input.profileMember?.memberId,
        secretaryId: input.secretaryId,
        identityId: identity?.id, harnessId: record.harnessId, targetId: record.targetId,
        routeMode: route.mode === "account-pool" ? "account" : route.mode, ...(route.mode === "gateway" && { gatewayId: route.gatewayId }),
        ...(accountId !== undefined && { accountId }),
        ...(quotaScope && { quotaScope: { scope: quotaScope.scope, id: quotaScope.scopeId, ...(bucket && { bucket }) } }),
        workspacePath: await realpath(workspacePath).catch(() => workspacePath), recordId, configuredModel: effectiveModel,
      },
      workbenchMeta: {
        ...(input.workbench && { workspaceIsolation: Boolean(input.profileMember || input.sandbox?.scope === "workspace") }),
        identityId: identity?.id,
        harnessId: destination.harness.id,
        identityName: identity?.name ?? destination.harness.label ?? destination.harness.name,
        supplySummary: route.mode === "gateway" ? gateway?.name ?? route.gatewayId
          : nativeAccount ? "native" : accountId ?? "native",
        toolCount: frozen.skills.length + frozen.mcp.length,
      },
      ...(quotaScope && { quotaScope: { ...quotaScope, ...(accountFingerprint && { accountFingerprint }),
        ...(bucket && quotaScope.scope === "harness" && { bucket }) } }),
      ...(configuredContextWindowTokens !== undefined && { configuredContextWindowTokens }),
      options: {
        ...otherOptions,
        ...(reasoningEffort && (route.mode !== "gateway" || modelEfforts?.includes(reasoningEffort)) && { reasoningEffort }),
        ...(contextWindowOverride === true && configuredContextWindowTokens !== undefined && { contextWindowTokens: configuredContextWindowTokens }),
        ...(permissionMode !== undefined && permissionMode !== "inherit" &&
          (permissionModes === undefined || permissionModes.includes(permissionMode) || input.workbench && permissionMode === "read-only") && { permissionMode }),
        ...(input.omitTools ? { omitTools: true } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(requestModel ? { model: requestModel } : {}),
        ...(modelEndpoint && { modelEndpoint: endpointModel && requestModel !== endpointModel.id
          ? { ...modelEndpoint, selectedModelId: endpointModel.id } : modelEndpoint }),
        environment: record["x-vortex"]?.recordProfile === true ? egress.environment : { ...egress.environment, sharedProfile: true },
        entryPath: egress.entryPath,
        cwd: input.cwd,
        ...(input.assessmentWorkspace && { assessmentWorkspace: true }),
        ...(extraDirs.length ? { extraDirs } : {}),
        action: input.record?.nativeSessionId || input.nativeSessionId ? "resume" : "new",
        nativeSessionId: input.record?.nativeSessionId || input.nativeSessionId,
        skills: frozen.skills.map((s) => {
          const source = tools.find(({ tool }) => tool.kind === "skill" && tool.id === s.id)?.tool;
          const text = source?.description?.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() ?? "";
          const description = Array.from(text).slice(0, 160).join("");
          return { name: s.targetId, dirPath: s.path, entryFile: join(s.path, "SKILL.md"),
            ...(description && description !== s.targetId ? { description } : {}) };
        }),
        mcpServers,
      },
      bindNative,
      ...(egress.tuiLauncher && { tuiLauncher: egress.tuiLauncher }),
      rollbackOpen,
      initialPrompt: input.handoff?.prompt,
      release,
      ...(egress.fallback ? { retryOnLaunchError: (error: unknown, options: HarnessSessionOptions) => {
        const fallback = egress.fallback?.(error);
        if (!fallback) return;
        warnings.push(fallback.warning);
        return { ...options, entryPath: fallback.entryPath, environment: fallback.environment };
      } } : {}),
      ...(onInvalidated ? { onInvalidated } : {}),
    };
  }
}
