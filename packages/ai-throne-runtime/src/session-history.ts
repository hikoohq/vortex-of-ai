import { realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  DETAIL_CODES, callerKey, failedPrecondition, forbidden, invalidArgument, isVortexError, notFound, notSupported, timeoutError,
  type HarnessArchiveSessionResult, type HarnessHistoryResult, type NativeSessionCandidates, type RpcCallContext, type SessionRecordSummary,
  type SessionsHistoryResult, type SessionsListRecordsResult,
} from "@hikoo-core/ai-law-contracts";
import type { ChaseRuntime } from "@hikoo-core/ai-chase-runtime";
import { checkId, configDigest, harnessPath, parseSessionRoute, readCatalog, workspacePaths, workspaceRelayRecords, type Harness } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, parseWithSchema, hikooIdSchema, z } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId, limitHistory } from "@hikoo-core/ai-tide-core/adapter";
import { existingLocation, memberWorkspace, SessionRecords, type IndexedSessionRecord } from "./session-records.js";
import type { SessionDestination } from "./sessions.js";
import { existingAccountDir, requireAccountLogin, type HarnessAccountManager } from "./harness-accounts.js";
import { accountProfilesPath, cleanProfilesPath, existingQuotaProfile, isGatewayProfileKey, isLegacyMiniMaxNativeLocation, isSessionRecordId, memberAccountProfile,
  poolAccountProfile, poolAccountProfileKey, savedPoolAccountId } from "./session-helpers.js";
import type { SecretVault } from "./vault.js";
import { readCommunityHistory } from "./community-history.js";

type HistoryPrivilege = (caller: RpcCallContext, privilege: "groups" | "sessions-archive" | "harness") => boolean;
export function canReadSessions(caller: RpcCallContext, official: HistoryPrivilege, owner?: string): boolean {
  return caller.callerKind === "host" || (caller.callerKind === "plugin" &&
    (official(caller, "sessions-archive") || owner === callerKey(caller)));
}

const optionalId = z.string().refine((value) => {
  try { return checkId(value) === value; } catch { return false; }
}).optional();
const limit = z.number().int().positive().optional().transform((value) => Math.min(value ?? 50, 200));
const listInput = z.strictObject({
  workspaceId: optionalId, targetId: optionalId, includeNative: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
});
const historyInput = z.strictObject({
  workspaceId: optionalId, memberId: optionalId, recordId: z.string().trim().min(1).optional(),
  targetId: optionalId, nativeSessionId: z.string().optional(), harnessId: optionalId,
  cwd: z.string().refine(isAbsolute).optional(), limit, beforeId: z.string().min(1).optional(), preferOffline: z.boolean().optional(),
});
const archiveInput = z.strictObject({
  recordId: z.string().trim().min(1), workspaceId: optionalId, memberId: optionalId,
}).refine(({ workspaceId, memberId }) => Boolean(workspaceId) === Boolean(memberId));
function input<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw invalidArgument("Invalid session history parameters.");
  return result.data;
}

function limitHistoryPage(result: HarnessHistoryResult, source: SessionsHistoryResult["source"]): SessionsHistoryResult {
  const metadata = { source, nodeId: "local" };
  return { ...limitHistory(result, 2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(metadata))), ...metadata };
}

function nativeKey(targetId: string, nativeSessionId: string) {
  return targetId + "\0" + nativeSessionId;
}
function recordCwd(row?: IndexedSessionRecord): string | undefined {
  const saved = row?.record["x-vortex"] as { cwd?: unknown } | undefined;
  return typeof saved?.cwd === "string" ? saved.cwd : row?.cwd;
}
async function realCwd(cwd: string | undefined) {
  if (cwd && isAbsolute(cwd)) return realpath(cwd).catch(() => undefined);
}
async function workspaceCwd(root: string, cwd: string | undefined) {
  const path = await realCwd(cwd);
  return path && isPathWithin(root, path) ? path : undefined;
}
function byDate(a: { updatedAt?: string; createdAt?: string }, b: { updatedAt?: string; createdAt?: string }) {
  return (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "");
}

function savedPredecessor({ record }: IndexedSessionRecord) {
  const saved = record["x-vortex"] as { predecessorRecordId?: unknown } | undefined;
  const previous = saved?.predecessorRecordId;
  return isSessionRecordId(previous) && previous !== record.id ? previous : undefined;
}

function legacyWorkspacePredecessors(rows: readonly IndexedSessionRecord[]) {
  const seats = new Map<string, IndexedSessionRecord[]>();
  for (const row of rows) {
    if (!row.workspace) continue;
    const key = row.workspace.id + "\0" + row.workspace.memberId;
    const seat = seats.get(key);
    if (seat) seat.push(row);
    else seats.set(key, [row]);
  }
  const legacy = new Map<IndexedSessionRecord, IndexedSessionRecord>();
  for (const seat of seats.values()) {
    const explicit = new Set<string>();
    const parents = new Map<string, string>();
    const root = (id: string) => {
      for (let parent = parents.get(id); parent; parent = parents.get(id)) {
        const grandparent = parents.get(parent);
        if (grandparent) parents.set(id, grandparent);
        id = parent;
      }
      return id;
    };
    const join = (id: string, previous: string) => {
      const from = root(id), to = root(previous);
      if (from === to) return false;
      parents.set(from, to);
      return true;
    };
    for (const row of seat) {
      const previous = savedPredecessor(row);
      if (!previous) continue;
      explicit.add(row.record.id);
      join(row.record.id, previous);
    }
    // Stable sort keeps the stored index order when creation times are equal.
    seat.sort((a, b) => {
      const left = Date.parse(a.record.createdAt), right = Date.parse(b.record.createdAt);
      return (Number.isFinite(left) ? left : 0) - (Number.isFinite(right) ? right : 0);
    });
    for (let i = 1; i < seat.length; i++) {
      const row = seat[i], previous = seat[i - 1], id = row.record.id;
      // Only rows with no predecessor can gain an edge, so connected records would form a cycle.
      if (!explicit.has(id) && join(id, previous.record.id)) legacy.set(row, previous);
    }
  }
  return legacy;
}

export class SessionHistory {
  private readonly records: SessionRecords;
  constructor(
    private readonly home: string, private readonly privateRoot: string, private readonly vault: SecretVault,
    private readonly chase: ChaseRuntime, private readonly official: HistoryPrivilege,
    private readonly confirm: (harness: Harness) => Promise<SessionDestination>,
    private readonly accounts: Pick<HarnessAccountManager, "findRecord">,
  ) { this.records = new SessionRecords(home, privateRoot); }

  private caller(caller: RpcCallContext) {
    if (caller.callerKind !== "host" && caller.callerKind !== "plugin") throw forbidden("Session history requires a host or plugin caller.");
  }
  private savedOwner(targetId: string, nativeSessionId: string) {
    return this.vault.sessionOwner(configDigest([targetId, nativeSessionId]));
  }
  private visible(caller: RpcCallContext, row: IndexedSessionRecord) {
    return canReadSessions(caller, this.official, this.savedOwner(row.record.targetId, row.record.nativeSessionId) ?? row.owner);
  }
  private libraryCaller(caller: RpcCallContext) {
    return caller.callerKind === "plugin" && caller.callerId === "hikoo.library-of-ai" && this.official(caller, "harness");
  }
  private async workspaceRecords(workspaceId: string, root: string) {
    const index = workspacePaths(root).sessions;
    const [seats, standalone, relay] = await Promise.all([
      realpath(index).then(path => path === index ? this.records.listWorkspaceRecords(workspaceId) : [], () => []),
      this.records.listExternal(),
      workspaceRelayRecords(root, workspaceId),
    ]);
    const external = await Promise.all(standalone.map(async row => {
      const savedCwd = recordCwd(row), cwd = await realCwd(savedCwd);
      const missingRelay = !cwd && savedCwd && isAbsolute(savedCwd) && isPathWithin(root, savedCwd) && relay.has(row.record.id);
      if (missingRelay || (cwd && isPathWithin(root, cwd))) return { ...row, cwd };
    }));
    return { rows: [...seats, ...external.filter(row => row !== undefined)], relay };
  }
  private async registered(workspaceId?: string) {
    const [workspace, standalone] = await Promise.all([
      this.records.listWorkspaceRecords(workspaceId),
      workspaceId ? [] : this.records.listExternal(),
    ]);
    return [...workspace, ...standalone];
  }
  private async installations(targetId?: string) {
    const { resources } = await readCatalog(this.home, ["harness"]);
    return resources.filter((item): item is Harness => item.kind === "harness" && (!targetId || item.targetId === targetId));
  }
  private async location(harness: Harness, row?: IndexedSessionRecord) {
    const adapter = this.chase.adapters.require(harness.targetId);
    const { entry } = await this.confirm(harness);
    const installation = { targetId: harness.targetId, displayName: adapter.displayName, kind: adapter.kind,
      entryPath: entry, version: null, available: true };
    const harnessDir = row?.record.harnessDir;
    const saved = row?.record["x-vortex"] as { route?: unknown; isolatedNative?: boolean } | undefined;
    const route = parseSessionRoute(saved?.route);
    if (!route) throw failedPrecondition("Invalid saved session route.", { code: DETAIL_CODES.SESSION_ROUTE_CHANGED });
    const accountId = route.mode === "account" ? route.accountId : route.mode === "account-pool" ? savedPoolAccountId(row!.record) : undefined;
    if (accountId) {
      const account = await this.accounts.findRecord(accountId);
      const native = account?.targetId === harness.targetId && account.isNative === true;
      const root = row?.workspace ? this.privateRoot : accountProfilesPath(this.home);
      const expected = row?.workspace
        ? memberAccountProfile(root, harness.targetId, row.workspace.id, row.workspace.memberId, accountId)
        : row && route.mode === "account-pool"
          ? poolAccountProfile(this.home, harness.targetId, poolAccountProfileKey(row.record.identity, row.record.harnessId), accountId)
          : row?.record.identity && join(root, harness.targetId, checkId(row.record.identity));
      // A removed managed account may share its ID with the new native slot.
      if (!native || (harnessDir && harnessDir === expected)) {
        requireAccountLogin(adapter);
        if (!harnessDir || harnessDir !== expected)
          throw failedPrecondition("The isolated session location was removed.", { code: DETAIL_CODES.LOCATION_REMOVED });
        await existingLocation(root, harnessDir);
        const profile = native ? undefined : await existingAccountDir(this.privateRoot, { id: accountId, targetId: harness.targetId });
        const { environment } = await adapter.resolveLocation({ installation, harnessDir,
          ...(profile ? { identityProfileDir: profile } : { isolatedConfig: true }) });
        return { adapter, entryPath: entry, environment };
      }
    }
    const gatewayRoot = join(this.home, "runtime", "gateway-profiles");
    const cleanRoot = cleanProfilesPath(this.home);
    const clean = route.mode === "native" && !row?.workspace && harnessDir === join(cleanRoot, harness.targetId, harness.id);
    if (row?.workspace) {
      const { root, memberId } = row.workspace;
      const base = harnessPath(root, memberId, harness.targetId), gateway = join(base, "gateway");
      const key = basename(harnessDir ?? "");
      const expected = route.mode === "gateway"
        ? harnessDir === gateway || (isGatewayProfileKey(key) && harnessDir === join(gateway, key))
        : harnessDir === base;
      if (!harnessDir || !expected || !await existingQuotaProfile(root, harnessDir))
        throw failedPrecondition("The original session location was removed.", { code: DETAIL_CODES.LOCATION_REMOVED });
    }
    if (harnessDir && (row?.workspace || clean || isPathWithin(gatewayRoot, harnessDir))) {
      if (!row?.workspace) await existingLocation(clean ? cleanRoot : gatewayRoot, harnessDir);
      const isolatedConfig = !row?.workspace || route.mode === "gateway" || (route.mode === "native" && saved?.isolatedNative === true);
      const { environment } = await adapter.resolveLocation({ installation, harnessDir, isolatedConfig });
      return { adapter, entryPath: entry, environment };
    }
    const { environment, nativeDir } = await adapter.resolveLocation({ installation });
    if (harnessDir && harnessDir !== nativeDir && !(route.mode === "native" && !row?.workspace &&
        await isLegacyMiniMaxNativeLocation(harness.targetId, harnessDir, nativeDir)))
      throw failedPrecondition("The original native location changed.", { code: DETAIL_CODES.LOCATION_REMOVED });
    return { adapter, entryPath: entry, environment };
  }

  async nativeCandidates(raw: Record<string, unknown>, caller: RpcCallContext): Promise<NativeSessionCandidates> {
    if (caller.callerKind !== "plugin" || caller.callerId !== "hikoo.as-ai-has-written" || !this.official(caller, "groups"))
      throw forbidden("Native candidates require the official Written plugin.");
    const { harnessId } = input(z.strictObject({ harnessId: hikooIdSchema }), raw);
    const harness = (await this.installations()).find(item => item.id === harnessId);
    if (!harness) return { items: [], status: "unavailable" };
    const { targetId } = harness, owned = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (const row of await this.registered()) {
        if (row.record.targetId === targetId && !this.visible(caller, row)) owned.add(row.record.nativeSessionId);
      }
      const rows = await Promise.race([
        this.location(harness).then(({ adapter, entryPath, environment }) => {
          if (!adapter.listNativeSessions) throw notSupported("Native session discovery unavailable.");
          return adapter.listNativeSessions({ entryPath, environment, limit: 200 });
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeoutError("Native session discovery timed out.")), 5_000); }),
      ]);
      const items = new Map<string, NativeSessionCandidates["items"][number]>();
      for (const { nativeSessionId, title, updatedAt } of rows.slice(0, 200).sort(byDate)) {
        try { checkNativeSessionId(nativeSessionId); } catch { continue; }
        const owner = this.savedOwner(targetId, nativeSessionId);
        if (!items.has(nativeSessionId) && !owned.has(nativeSessionId) && (!owner || owner === callerKey(caller)))
          items.set(nativeSessionId, { nativeSessionId, title, updatedAt, targetId });
      }
      return { items: [...items.values()].sort((a, b) => byDate(a, b) || a.nativeSessionId.localeCompare(b.nativeSessionId)) };
    } catch (error) {
      return { items: [], status: isVortexError(error) && error.code === "NOT_SUPPORTED" ? "unsupported" : "unavailable" };
    } finally { clearTimeout(timer); }
  }

  async listRecords(raw: Record<string, unknown>, caller: RpcCallContext): Promise<SessionsListRecordsResult> {
    this.caller(caller);
    const { workspaceId, targetId, includeNative, limit: requestedLimit } = input(listInput, raw);
    const scoped = workspaceId && this.libraryCaller(caller);
    const limit = Math.min(requestedLimit ?? (scoped ? 200 : 50), 200);
    if (includeNative && !scoped && !canReadSessions(caller, this.official)) {
      throw forbidden("Native session discovery requires an archive caller.");
    }
    const registeredRoot = workspaceId && (includeNative || scoped) ? (await memberWorkspace(this.home, workspaceId)).root : undefined;
    const root = registeredRoot && scoped ? await realpath(registeredRoot) : registeredRoot;
    const { rows: indexed, relay } = scoped && workspaceId && root ? await this.workspaceRecords(workspaceId, root)
      : { rows: await this.registered(workspaceId), relay: undefined };
    const rows = indexed.filter(({ record }) => typeof record.nativeSessionId === "string" && record.nativeSessionId.trim());
    const legacyPredecessors = legacyWorkspacePredecessors(rows);
    const result: SessionsListRecordsResult = { items: [], warnings: [] };
    const items = new Map<string, SessionRecordSummary>(), otherRecords: SessionRecordSummary[] = [];
    const seenRecords = new Set<string>();
    const archiveCaller = caller.callerKind === "plugin" && this.official(caller, "sessions-archive") ? callerKey(caller) : undefined;
    const registered = rows
      .filter((row) => (!targetId || row.record.targetId === targetId) && (scoped || this.visible(caller, row)))
      .map((row): SessionRecordSummary & { recordId: string } => {
        const { id, identity, harness, targetId, harnessId, nativeSessionId, title, summary, createdAt, updatedAt } = row.record;
        const saved = row.record["x-vortex"] as { relayThreadId?: unknown } | undefined;
        const relayThreadId = relay?.get(id) ?? (typeof saved?.relayThreadId === "string" ? saved.relayThreadId : undefined);
        const previous = legacyPredecessors.get(row);
        const predecessorRecordId = savedPredecessor(row) ??
          (previous && (scoped || this.visible(caller, previous)) ? previous.record.id : undefined);
        let cwd = recordCwd(row);
        if (row.workspace && cwd) cwd = resolve(row.workspace.root, cwd);
        else if (scoped) cwd = row.cwd ?? cwd;
        return {
          sourceKind: row.workspace ? "workspace" : relayThreadId ? "relay" : "standalone", recordId: id, targetId, harnessId, nativeSessionId,
          ...(archiveCaller && !row.workspace &&
            (row.owner !== archiveCaller || this.savedOwner(targetId, nativeSessionId) !== archiveCaller) && { ownerHandoffRequired: true }),
          ...(predecessorRecordId && { predecessorRecordId }),
          identityRef: identity ? { identity } : { harness: harness ?? harnessId },
          ...(row.workspace ? { workspaceId: row.workspace.id, memberId: row.workspace.memberId } : {}),
          ...(relayThreadId && { relayThreadId }),
          ...(typeof title === "string" ? { title } : {}),
          ...(typeof summary === "string" ? { summary } : typeof title === "string" ? { summary: title } : {}),
          ...(typeof updatedAt === "string" ? { updatedAt } : {}),
          cwd, createdAt, nodeId: "local",
          active: Boolean(this.chase.findLiveHistory({ targetId, nativeSessionId })),
        };
      });
    for (const item of registered.sort(byDate)) {
      if (seenRecords.has(item.recordId)) continue;
      seenRecords.add(item.recordId);
      const key = nativeKey(item.targetId, item.nativeSessionId);
      if (!items.has(key)) items.set(key, item);
      else otherRecords.push(item);
    }
    if (includeNative) {
      const installations = await this.installations(targetId);
      const discovered = await Promise.all(installations.map(async (harness) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const rows = await Promise.race([
            this.location(harness).then(({ adapter, entryPath, environment }) => {
              if (!adapter.listNativeSessions) throw notSupported("Native session discovery unavailable.");
              return adapter.listNativeSessions({ entryPath, environment, cwd: root, limit });
            }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(timeoutError("Native session discovery timed out.")), 5_000);
            }),
          ]);
          const local = root && scoped ? await Promise.all(rows.map(async row => ({ ...row, cwd: await workspaceCwd(root, row.cwd) }))) : rows;
          return { rows: local.filter(row => !root || (row.cwd && isAbsolute(row.cwd) && isPathWithin(root, row.cwd))).slice(0, limit), harness };
        } catch (error) {
          const causeCode = (error as { code?: unknown } | null)?.code;
          return { warning: {
            code: "NATIVE_SESSIONS_LIST_FAILED",
            message: `Could not list native sessions for ${harness.targetId}.`,
            targetId: harness.targetId,
            ...(typeof causeCode === "string" && { causeCode }),
          } };
        } finally { clearTimeout(timer); }
      }));
      for (const entry of discovered) {
        if (entry.warning) { result.warnings.push(entry.warning); continue; }
        const { targetId, id: harnessId } = entry.harness;
        for (const { nativeSessionId, cwd, title, createdAt, updatedAt } of entry.rows) {
          const key = nativeKey(targetId, nativeSessionId);
          const previous = items.get(key);
          if (previous) {
            if (updatedAt && updatedAt > (previous.updatedAt ?? previous.createdAt ?? "")) previous.updatedAt = updatedAt;
            if (!previous.title && title) previous.title = title;
            if (!previous.summary && title) previous.summary = title;
            if (scoped && previous.sourceKind === "native" && previous.harnessId !== harnessId) {
              delete previous.harnessId;
              delete previous.identityRef;
            }
          } else if (!scoped || !this.savedOwner(targetId, nativeSessionId)) {
            items.set(key, { sourceKind: "native", targetId, harnessId, identityRef: { harness: harnessId },
              nativeSessionId, cwd, title, summary: title, createdAt, updatedAt,
              nodeId: "local", active: Boolean(this.chase.findLiveHistory({ targetId, nativeSessionId })) });
          }
        }
      }
    }
    result.items = [...items.values(), ...otherRecords].sort(byDate);
    if (!includeNative && requestedLimit !== undefined) result.items = result.items.slice(0, limit);
    return result;
  }

  async history(raw: Record<string, unknown>, caller: RpcCallContext): Promise<SessionsHistoryResult> {
    this.caller(caller);
    const { workspaceId, memberId, recordId, targetId, nativeSessionId, harnessId, cwd, limit, beforeId, preferOffline } =
      input(historyInput, raw);
    let row: IndexedSessionRecord | undefined;
    let native: SessionRecordSummary | undefined;
    const scoped = workspaceId && this.libraryCaller(caller);
    if (scoped && workspaceId) {
      if (recordId) {
        if (targetId || nativeSessionId || harnessId || cwd) throw invalidArgument("Select one session locator.");
        const root = await realpath((await memberWorkspace(this.home, workspaceId)).root);
        const { rows } = await this.workspaceRecords(workspaceId, root);
        row = rows.find(entry =>
          entry.record.id === recordId && entry.workspace?.memberId === memberId);
        if (!row) throw notFound("Session record not found in this workspace.", { code: DETAIL_CODES.RECORD_NOT_FOUND });
      } else {
        if (!targetId || !nativeSessionId || memberId || cwd) throw invalidArgument("Select one session locator.");
        const { items } = await this.listRecords({ workspaceId, targetId, includeNative: true, limit: 200 }, caller);
        native = items.find(entry => entry.sourceKind === "native" && entry.nativeSessionId === nativeSessionId);
        if (!native) throw notFound("Native session not found in this workspace.");
        if (!native.harnessId || (harnessId && harnessId !== native.harnessId)) throw invalidArgument("The original native Harness could not be identified.");
      }
    } else if (workspaceId || memberId) {
      if (!workspaceId || !memberId || targetId || nativeSessionId || harnessId || cwd)
        throw invalidArgument("Select one session locator.");
      if (!canReadSessions(caller, this.official) && !this.official(caller, "groups"))
        throw forbidden("Workspace member history requires a groups or archive caller.");
      row = await this.records.currentWorkspaceRecord(workspaceId, memberId, recordId);
    } else if (recordId) {
      if (targetId || nativeSessionId || harnessId || cwd) throw invalidArgument("Select one session locator.");
      row = (await this.registered()).find((entry) => entry.record.id === recordId && this.visible(caller, entry));
      if (!row) throw notFound("Session record not found.", { code: DETAIL_CODES.RECORD_NOT_FOUND });
    } else {
      if (!targetId) throw invalidArgument("Expected targetId and nativeSessionId.");
      const nativeId = checkNativeSessionId(nativeSessionId);
      row = (await this.registered()).find(({ record }) => record.targetId === targetId && record.nativeSessionId === nativeId);
    }
    const target = row?.record.targetId ?? targetId!;
    const nativeId = checkNativeSessionId(row?.record.nativeSessionId ?? nativeSessionId);
    const live = this.chase.findLiveHistory({ targetId: target, nativeSessionId: nativeId });
    const owner = (row ? undefined : live?.owner) ?? this.savedOwner(target, nativeId) ?? row?.owner;
    if (!scoped && !(recordId && !workspaceId) && !canReadSessions(caller, this.official, owner)) {
      throw forbidden(row ? "Session record belongs to another caller." : "Session history belongs to another caller.");
    }
    if (live && live.owner !== owner && !canReadSessions(caller, this.official, live.owner))
      throw forbidden("Session history belongs to another caller.");
    if (!preferOffline && live?.history) return limitHistoryPage(await live.history({ limit, beforeId }), "live");
    if (target.startsWith("community-")) {
      const archived = await readCommunityHistory(this.home, target, nativeId, { limit, beforeId });
      if (archived) return limitHistoryPage(archived, "offline");
    }

    const requestedHarness = row?.record.harnessId ?? native?.harnessId ?? harnessId;
    if (harnessId && requestedHarness !== harnessId) throw invalidArgument("Harness does not match the session record.");
    const resolvedCwd = scoped && row && !row.workspace ? row.cwd : recordCwd(row) ?? native?.cwd ?? cwd;
    const historyCwd = resolvedCwd && (row?.workspace ? resolve(row.workspace.root, resolvedCwd) : resolvedCwd);
    if (row?.workspace && historyCwd && !isPathWithin(row.workspace.root, historyCwd))
      throw invalidArgument("Member cwd must stay inside its workspace.");
    const liveHistory = live?.history;
    const liveFallback = preferOffline && liveHistory
      ? async () => limitHistoryPage(await liveHistory({ limit, beforeId }), "live")
      : undefined;
    const installations = await this.installations(target);
    const harness = requestedHarness ? installations.find(({ id }) => id === requestedHarness) : installations[0];
    if (!harness) {
      if (liveFallback) return liveFallback();
      throw notFound("Harness installation not found.");
    }
    const location = await this.location(harness, row).catch(error => {
      if (liveFallback && isVortexError(error) && error.details?.code === DETAIL_CODES.LOCATION_REMOVED) return undefined;
      throw error;
    });
    if (!location?.adapter.readHistory) {
      if (liveFallback) return liveFallback();
      throw notSupported("Offline history unavailable.");
    }
    const options = { entryPath: location.entryPath, environment: location.environment, nativeSessionId: nativeId,
      ...(historyCwd && { cwd: historyCwd }), limit, beforeId };
    try {
      return limitHistoryPage(await location.adapter.readHistory(options), "offline");
    } catch (error) {
      if (liveFallback) return liveFallback();
      throw error;
    }
  }

  async archive(raw: Record<string, unknown>, caller: RpcCallContext): Promise<HarnessArchiveSessionResult & { unsupported?: true }> {
    if (caller.callerKind !== "host" && (caller.callerKind !== "plugin" || !this.official(caller, "groups")))
      throw forbidden("Session archiving requires the host or an official groups caller.");
    const { recordId, workspaceId, memberId } = parseWithSchema(archiveInput, raw, "sessions.archive");
    const row = workspaceId && memberId
      ? await this.records.currentWorkspaceRecord(workspaceId, memberId, recordId)
      : (await this.records.listExternal()).find(entry => entry.record.id === recordId);
    if (!row || !this.visible(caller, row))
      throw notFound("Session record not found.", { code: DETAIL_CODES.RECORD_NOT_FOUND });
    if ((row.record["x-vortex"] as { attachedNative?: boolean } | undefined)?.attachedNative !== false)
      return { archived: false };
    const { targetId, nativeSessionId, harnessId } = row.record;
    const adapter = this.chase.adapters.get(targetId);
    if (adapter && (adapter.capabilities.archiveSession !== true || !adapter.archiveSession))
      return { archived: false, unsupported: true };
    const nativeId = checkNativeSessionId(nativeSessionId);
    const harness = (await this.installations(targetId)).find(entry => entry.id === harnessId);
    if (!harness) throw notFound("Harness installation not found.");
    const location = await this.location(harness, row);
    if (location.adapter.capabilities.archiveSession !== true || !location.adapter.archiveSession)
      return { archived: false, unsupported: true };
    const savedCwd = recordCwd(row);
    const cwd = savedCwd && (row.workspace ? resolve(row.workspace.root, savedCwd) : savedCwd);
    if (row.workspace && cwd && !isPathWithin(row.workspace.root, cwd))
      throw invalidArgument("Member cwd must stay inside its workspace.");
    // Reuse the native-session reservation shared by headless opens and TUI takeovers.
    const release = this.chase.reserveTui(targetId, nativeId);
    try {
      return await location.adapter.archiveSession({
        entryPath: location.entryPath, environment: location.environment, nativeSessionId: nativeId, cwd,
      });
    } finally {
      release();
    }
  }
}
