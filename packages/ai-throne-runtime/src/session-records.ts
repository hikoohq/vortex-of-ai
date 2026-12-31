import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DETAIL_CODES, callerKey, conflict, failedPrecondition, isNativeHarnessAccountId, isValidHikooId, notFound,
  type HarnessUsageRecord, type HarnessUsageReadResult, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { checkId, harnessPath, memberPaths, parseSessionRoute, readCatalog, readGroup, readResource, readSessionIndex, readWorkspaceFile, workspacePaths, writeSessionIndex,
  type Group, type SessionRecord, type WorkspaceEntry } from "@hikoo-core/ai-scroll-spec";
import { directoryFinder, isPathWithin, readJsonFile, SerialQueue, hikooIdSchema, writeJsonAtomic } from "@hikoo-core/ai-tide-core";

export async function registeredWorkspace(home: string, workspaceId: string): Promise<WorkspaceEntry> {
  try { return await readResource(home, "workspace", checkId(workspaceId)) as WorkspaceEntry; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw notFound("Workspace not found.", { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId });
  }
}
export async function memberWorkspace(home: string, workspaceId: string) {
  const registration = await registeredWorkspace(home, workspaceId);
  const workspace = await readWorkspaceFile(registration.rootPath);
  if (!workspace || workspace.id !== workspaceId) throw notFound("Workspace registration does not match its root.", { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId });
  return { registration, workspace, root: registration.rootPath };
}
export async function workspaceMember(home: string, workspaceId: string, memberId: string) {
  const workspace = await memberWorkspace(home, workspaceId), group = await readGroup(workspace.root);
  const member = group?.members.find((m) => m.id === checkId(memberId));
  if (!member || !group) throw notFound("Project-group member not found.", { code: "MEMBER_NOT_FOUND", memberId });
  return { ...workspace, group: group as Group, member };
}
export async function existingLocation(root: string, path: string) {
  try {
    const actual = await realpath(path);
    if (!(await lstat(actual)).isDirectory() || !isPathWithin(await realpath(root), actual)) throw new Error("Location left its workspace");
    return actual;
  } catch {
    throw failedPrecondition("The original session location was removed.", { code: DETAIL_CODES.LOCATION_REMOVED });
  }
}
export async function ensureMemberDirectory(root: string, path: string) {
  if (!isPathWithin(root, path) || path === root) throw failedPrecondition("Invalid member location.");
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    try { await mkdir(current, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!(await lstat(current)).isDirectory()) throw failedPrecondition("Member directories must stay inside the workspace.");
  }
}
export interface ExternalSessionRecord extends SessionRecord { callerId: string; cwd: string }
export interface IndexedSessionRecord {
  record: SessionRecord;
  cwd?: string;
  owner?: string;
  workspace?: { id: string; root: string; memberId: string };
}
type UsageScope = Pick<HarnessUsageRecord, "workspaceId" | "memberId" | "identityId" | "accountId" | "gatewayRouted">;
type RootedUsageScope = {
  path: string; createdAt: string; scope: UsageScope;
  recordId: string; secretaryId?: string; gatewayId?: string;
};
interface UsageScopeIndex {
  byNativeKey: Map<string, RootedUsageScope[]>;
  directories: Array<{ targetId: string; path: string; scope: UsageScope | null }>;
  roots: Map<string, string>;
  recordDirs: Map<string, string>;
}
const nativeKey = (targetId: string, nativeId: string) => JSON.stringify([targetId, nativeId]);
const normalizedPath = (path: string) => realpath(path).catch(() => resolve(path));
function profileIdentity(parent: string, path: string) {
  if (!isPathWithin(parent, path)) return;
  const [identityId, child] = relative(parent, path).split(sep);
  if (child && hikooIdSchema.safeParse(identityId).success) return identityId;
}
function indexUsageScope(index: Map<string, UsageScope | null>, key: string, scope: UsageScope) {
  const previous = index.get(key);
  if (previous === undefined) index.set(key, scope);
  else if (previous && previous.workspaceId === scope.workspaceId && previous.memberId === scope.memberId && previous.accountId === scope.accountId) {
    index.set(key, { workspaceId: scope.workspaceId, memberId: scope.memberId,
      accountId: scope.accountId,
      identityId: previous.identityId === scope.identityId ? scope.identityId : undefined,
      gatewayRouted: previous.gatewayRouted === scope.gatewayRouted ? scope.gatewayRouted : undefined });
  } else index.set(key, null);
}

export class SessionRecords {
  private readonly writer = new SerialQueue();
  private readonly file: string;
  private pendingUsageIndex?: Promise<UsageScopeIndex>;
  constructor(private readonly home: string, privateRoot: string) { this.file = join(privateRoot, "session-records.json"); }
  async listExternal(): Promise<IndexedSessionRecord[]> {
    const records = await readJsonFile<ExternalSessionRecord[]>(this.file, []);
    return records.map(({ id, identity, harness, harnessId, targetId, nativeSessionId, harnessDir, createdAt, callerId, cwd, title, updatedAt, "x-vortex": settings }) => ({
      record: { id, identity, harness, harnessId, targetId, nativeSessionId, harnessDir, createdAt, "x-vortex": settings,
        ...(typeof title === "string" ? { title } : {}), ...(typeof updatedAt === "string" ? { updatedAt } : {}) },
      owner: callerId,
      cwd,
    }));
  }
  async listWorkspaceRecords(workspaceId?: string): Promise<IndexedSessionRecord[]> {
    const { resources } = await readCatalog(this.home, ["workspace"]);
    return this.readWorkspaceRecords(resources.filter((entry): entry is WorkspaceEntry =>
      entry.kind === "workspace" && (!workspaceId || entry.id === workspaceId)));
  }
  private async readWorkspaceRecords(workspaces: readonly WorkspaceEntry[]): Promise<IndexedSessionRecord[]> {
    return (await Promise.all(workspaces.map(async ({ id, rootPath: root }) => {
      const workspace = await readWorkspaceFile(root).catch(() => undefined);
      if (workspace?.id !== id) return [];
      const names = await readdir(workspacePaths(root).sessions, { withFileTypes: true }).catch(() => []);
      return (await Promise.all(names.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map(async ({ name }) => {
        const memberId = name.slice(0, -5);
        try {
          const index = await readSessionIndex(root, memberId);
          return (index?.records ?? []).map((record) => ({ record, workspace: { id, root, memberId } }));
        } catch { return []; }
      }))).flat();
    }))).flat();
  }
  private async usageIndex(): Promise<UsageScopeIndex> {
    const { resources } = await readCatalog(this.home, ["workspace"]);
    const workspaces = resources.filter((entry): entry is WorkspaceEntry => entry.kind === "workspace");
    const [workspaceRows, external, roots] = await Promise.all([this.readWorkspaceRecords(workspaces), this.listExternal(),
      Promise.all(workspaces.map(entry => normalizedPath(entry.rootPath).then(root => [entry.id, root] as const))).then(rows => new Map(rows)),
    ]);
    const byNativeKey = new Map<string, RootedUsageScope[]>();
    const byHarnessDir = new Map<string, UsageScope | null>();
    const directories = new Map<string, Promise<string>>();
    const recordDirs = new Map<string, string>();
    for (const { record, workspace } of [...workspaceRows, ...external]) {
      const settings = record["x-vortex"] as { route?: unknown; resolvedAccountId?: unknown; secretaryId?: unknown } | undefined;
      const route = settings?.route === undefined ? null : parseSessionRoute(settings.route);
      const scope = { workspaceId: workspace?.id, memberId: workspace?.memberId, identityId: record.identity,
        accountId: route?.mode === "account" ? route.accountId
          : route?.mode === "account-pool" && isValidHikooId(settings?.resolvedAccountId) ? settings.resolvedAccountId : undefined,
        gatewayRouted: route ? route.mode === "gateway" : undefined };
      if (isAbsolute(record.harnessDir)) {
        let directory = directories.get(record.harnessDir);
        if (!directory) {
          directory = normalizedPath(record.harnessDir);
          directories.set(record.harnessDir, directory);
        }
        const path = await directory;
        recordDirs.set(record.id, path);
        if (record.nativeSessionId) {
          const key = nativeKey(record.targetId, record.nativeSessionId);
          const matches = byNativeKey.get(key) ?? [];
          matches.push({ path, createdAt: record.createdAt, scope, recordId: record.id,
            secretaryId: isValidHikooId(settings?.secretaryId) ? settings.secretaryId : undefined,
            gatewayId: route?.mode === "gateway" ? route.gatewayId : undefined });
          byNativeKey.set(key, matches);
        }
        const workspaceRoot = workspace && roots.get(workspace.id);
        const gatewayRoot = workspace && workspaceRoot ? join(harnessPath(workspaceRoot, workspace.memberId, record.targetId), "gateway")
          : join(this.home, "runtime", "gateway-profiles", record.targetId);
        indexUsageScope(byHarnessDir, JSON.stringify([record.targetId, path]), {
          ...scope, gatewayRouted: scope.gatewayRouted && isPathWithin(gatewayRoot, path) ? true : undefined,
        });
      }
    }
    const resolvedDirs = [...byHarnessDir].map(([key, scope]) => {
      const [targetId, path] = JSON.parse(key) as [string, string];
      return { targetId, path, scope };
    }).sort((a, b) => b.path.length - a.path.length);
    for (const scopes of byNativeKey.values()) scopes.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { byNativeKey, directories: resolvedDirs, roots, recordDirs };
  }
  async enrichUsage(results: HarnessUsageReadResult[]): Promise<HarnessUsageReadResult[]> {
    return (await this.scopeUsage(results, true)).results;
  }
  async scopeUsage(results: HarnessUsageReadResult[], includeBindingHint = false) {
    const filePaths = new Map<string, string>();
    if (!results.some(result => result.scannedFiles.some(file => file.records.length))) {
      return { results, filePaths, recordDirs: new Map<string, string>() };
    }
    const { byNativeKey, directories, roots, recordDirs } = await (this.pendingUsageIndex ??= this.usageIndex()
      .finally(() => { this.pendingUsageIndex = undefined; }));
    const scoped = await Promise.all(results.map(async result => {
      const findDirectory = directoryFinder(directories.filter(dir => dir.targetId === result.targetId), dir => dir.path);
      const scannedFiles = await Promise.all(result.scannedFiles.map(async file => {
        if (!file.records.length) return file;
        const path = await normalizedPath(file.path);
        filePaths.set(file.path, path);
        const fallback = findDirectory(path)?.scope;
        const accountIdentity = profileIdentity(join(this.home, "runtime", "account-profiles", result.targetId), path);
        const gatewayIdentity = profileIdentity(join(this.home, "runtime", "gateway-profiles", result.targetId), path);
        const filename = basename(file.path, extname(file.path));
        // A file holds up to thousands of records of the same few sessions, so each directory is compared once.
        const compared = new Map<string, boolean>();
        const seenTurnSessions = new Set<string>();
        const inDirectory = (directory: string) => {
          if (!compared.has(directory)) compared.set(directory, isPathWithin(directory, path));
          return compared.get(directory)!;
        };
        return { ...file, records: file.records.map(record => {
          const identityId = gatewayIdentity ?? accountIdentity ?? record.identityId;
          // The account attached to an identity directory by the adapter is the current binding, not historical evidence.
          const accountId = accountIdentity ? undefined : record.accountId;
          const matchesScope = (scope: UsageScope) => (!record.workspaceId || record.workspaceId === scope.workspaceId) &&
            (!record.memberId || record.memberId === scope.memberId) && (!identityId || !scope.identityId || identityId === scope.identityId) &&
            (!accountId || !scope.accountId || accountId === scope.accountId);
          const nativeSessionId = record.nativeSessionId ?? record.executionId ?? filename;
          const firstTurn = record.granularity === "turn" && !seenTurnSessions.has(nativeSessionId);
          if (firstTurn) seenTurnSessions.add(nativeSessionId);
          const matches = (byNativeKey.get(nativeKey(result.targetId, nativeSessionId)) ?? []).filter(row => matchesScope(row.scope));
          const rooted = matches.filter(row => inDirectory(row.path));
          const time = Date.parse(record.ts);
          const historical = rooted.find(row => Date.parse(row.createdAt) <= time) ?? (rooted.length === 1 ? rooted[0] : undefined);
          // Only a unique profile/session match may absorb a CLI timestamp rounded down to seconds.
          const owner = record.nativeSessionId && historical &&
            Date.parse(historical.createdAt) <= time + (rooted.length === 1 ? 2000 : 0) &&
            !rooted.some(row => row !== historical && Date.parse(row.createdAt) === Date.parse(historical.createdAt))
            ? historical : undefined;
          const legacy = !record.sourceKind && !identityId && matches.length === 1 &&
            matches[0].scope.gatewayRouted !== true &&
            (!matches[0].scope.accountId || isNativeHarnessAccountId(matches[0].scope.accountId)) ? matches[0] : undefined;
          const sharedAccount = record.sourceKind === "account-pool" && accountId && matches.length === 1 &&
            matches[0].scope.accountId === accountId && matches[0].scope.gatewayRouted !== true ? matches[0] : undefined;
          const exact = (historical ?? legacy ?? sharedAccount)?.scope;
          const scope = exact ?? fallback;
          const root = record.workspaceId && roots.get(record.workspaceId);
          const gatewayProfile = gatewayIdentity || record.sourceKind === "member-harness" && root && record.memberId &&
            inDirectory(join(harnessPath(root, record.memberId, result.targetId), "gateway"));
          const accountFallback = accountIdentity ? (includeBindingHint ? record.accountId : undefined) : fallback?.accountId;
          return { ...record, nativeSessionId: record.nativeSessionId ?? (exact ? nativeSessionId : undefined),
            recordId: owner?.recordId, secretaryId: owner?.secretaryId, gatewayId: owner?.gatewayId,
            startedAt: record.startedAt ?? (firstTurn ? owner?.createdAt : undefined),
            workspaceId: record.workspaceId ?? scope?.workspaceId, memberId: record.memberId ?? scope?.memberId,
            identityId: identityId ?? scope?.identityId,
            accountId: accountId ?? exact?.accountId ?? accountFallback,
            gatewayRouted: gatewayProfile ? true : record.gatewayRouted ?? scope?.gatewayRouted ??
              (record.sourceKind === "member-harness" ? false : undefined) };
        }) };
      }));
      return { ...result, scannedFiles };
    }));
    return { results: scoped, filePaths, recordDirs };
  }
  async currentWorkspaceRecord(workspaceId: string, memberId: string, recordId?: string): Promise<IndexedSessionRecord> {
    const current = recordId === undefined ? await workspaceMember(this.home, workspaceId, memberId) : undefined;
    const { root } = current ?? await memberWorkspace(this.home, workspaceId);
    const index = await readSessionIndex(root, checkId(memberId));
    const record = index?.records.find((row) => row.id === (recordId ?? index.current));
    if (!record) throw notFound("Session record not found.", { code: DETAIL_CODES.RECORD_NOT_FOUND });
    const member = current?.member ?? (await readGroup(root))?.members.find((row) => row.id === memberId);
    return { record, workspace: { id: workspaceId, root, memberId }, cwd: join(root, member?.cwd ?? ".") };
  }
  async find(recordId: string, caller: RpcCallContext, workspaceId?: string, memberId?: string) {
    const record = workspaceId && memberId
      ? (await readSessionIndex((await workspaceMember(this.home, workspaceId, memberId)).root, memberId))?.records.find((r) => r.id === recordId)
      : (await readJsonFile<ExternalSessionRecord[]>(this.file, [])).find((r) => r.id === recordId);
    if (!record) throw notFound("Session record not found.", { code: DETAIL_CODES.RECORD_NOT_FOUND, recordId });
    if (!workspaceId && caller.callerKind !== "host" && record.callerId !== callerKey(caller))
      throw notFound("Session record not found.", { code: DETAIL_CODES.RECORD_NOT_FOUND, recordId });
    return record;
  }
  async findForWorkbench(recordId: string) {
    const entry = await this.matchWorkbenchRecord(record => record.id === recordId, { recordId });
    if (!entry) throw notFound("Session record not found.", { code: DETAIL_CODES.RECORD_NOT_FOUND, recordId });
    return entry;
  }
  findWorkbenchNative(targetId: string, nativeSessionId: string) {
    return this.matchWorkbenchRecord(record => record.targetId === targetId && record.nativeSessionId === nativeSessionId, { targetId, nativeSessionId });
  }
  private async matchWorkbenchRecord(matches: (record: SessionRecord) => boolean, locator: Record<string, string>) {
    const [external, workspace] = await Promise.all([this.listExternal(), this.listWorkspaceRecords()]);
    const found = [...external, ...workspace].filter(({ record }) => matches(record));
    if (found.length > 1) throw conflict("Multiple session records match the requested session.",
      { code: DETAIL_CODES.SESSION_RECORD_CONFLICT, ...locator });
    return found[0];
  }
  async findByNative(targetId: string, nativeSessionId: string): Promise<SessionRecord | undefined> {
    const external = await readJsonFile<ExternalSessionRecord[]>(this.file, []);
    for (let i = external.length - 1; i >= 0; i--) {
      const r = external[i];
      if (r.targetId === targetId && r.nativeSessionId === nativeSessionId) return r;
    }
    const catalog = await readCatalog(this.home, ["workspace"]);
    for (const entry of catalog.resources) {
      if (entry.kind !== "workspace") continue;
      const group = await readGroup(entry.rootPath).catch(() => undefined);
      if (!group) continue;
      for (const member of group.members) {
        const index = await readSessionIndex(entry.rootPath, member.id).catch(() => undefined);
        const records = index?.records ?? [];
        const current = records.find(r => r.id === index?.current);
        if (current?.targetId === targetId && current.nativeSessionId === nativeSessionId) return current;
        for (let i = records.length - 1; i >= 0; i--) {
          const r = records[i];
          if (r.targetId === targetId && r.nativeSessionId === nativeSessionId) return r;
        }
      }
    }
    return undefined;
  }
  save(record: SessionRecord, caller: RpcCallContext, cwd: string, location?: { root: string; memberId: string; previousRecordId?: string },
    activate = true) {
    return this.writer.run(async () => {
      if (location) {
        const index = await readSessionIndex(location.root, location.memberId);
        if (location.previousRecordId && index?.current && index.current !== location.previousRecordId && index.current !== record.id)
          throw conflict("The member session changed during handoff.");
        const records = index?.records ?? [];
        const at = records.findIndex(r => r.id === record.id);
        if (at === -1) records.push(record);
        else records[at] = record;
        const current = activate ? record.id : index?.current ?? record.id;
        await writeSessionIndex(location.root, location.memberId, { ...index, specVersion: "1", current, records });
      } else {
        const records = await readJsonFile<ExternalSessionRecord[]>(this.file, []);
        const previous = records.find((r) => r.id === record.id);
        await writeJsonAtomic(this.file, [...records.filter((r) => r.id !== record.id),
          { ...record, callerId: previous?.callerId ?? callerKey(caller), cwd }]);
      }
    });
  }

  patchSupply(recordId: string, epoch: number, changes: Pick<NonNullable<SessionRecord["x-vortex"]>,
    "lastTurnAtMs" | "pendingPinnedSupplyId" | "pinnedSupplyId" | "activeProviderId">,
    location?: { root: string; memberId: string }) {
    return this.writer.run(async () => {
      const patch = (rows: SessionRecord[]) => {
        const record = rows.find(row => row.id === recordId);
        if (record?.["x-vortex"]?.bindingEpoch !== epoch) return false;
        Object.assign(record["x-vortex"], changes);
        return true;
      };
      if (location) {
        const index = await readSessionIndex(location.root, location.memberId);
        if (index && patch(index.records)) await writeSessionIndex(location.root, location.memberId, index);
      } else {
        const records = await readJsonFile<ExternalSessionRecord[]>(this.file, []);
        if (patch(records)) await writeJsonAtomic(this.file, records);
      }
    });
  }

  discardOpen(recordId: string, location?: { root: string; memberId: string; previousRecordId?: string }) {
    return this.writer.run(async () => {
      if (!location) {
        const records = await readJsonFile<ExternalSessionRecord[]>(this.file, []);
        const remaining = records.filter(row => row.id !== recordId);
        if (records.length !== remaining.length) await writeJsonAtomic(this.file, remaining);
        return;
      }
      const { root, memberId, previousRecordId } = location;
      const index = await readSessionIndex(root, memberId);
      if (!index?.records.some(row => row.id === recordId)) return;
      const records = index.records.filter(row => row.id !== recordId);
      const current = index.current !== recordId ? index.current
        : records.find(row => row.id === previousRecordId)?.id ?? records.at(-1)?.id;
      if (current) await writeSessionIndex(root, memberId, { ...index, current, records });
      else await rm(memberPaths(root, memberId).sessionIndex, { force: true });
    });
  }

  touchStandaloneRecord(recordId: string) {
    return this.writer.run(async () => {
      const records = await readJsonFile<ExternalSessionRecord[]>(this.file, []);
      const record = records.find(row => row.id === recordId);
      if (!record || (record["x-vortex"] as { relayThreadId?: string } | undefined)?.relayThreadId) return false;
      record.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.file, records);
      return true;
    });
  }

  restoreCurrent(root: string, memberId: string, attempted: string, previous: string) {
    return this.writer.run(async () => {
      const index = await readSessionIndex(root, memberId);
      if (index?.current !== attempted) return;
      if (index.records.some(record => record.id === previous)) {
        await writeSessionIndex(root, memberId, { ...index, current: previous });
      } else if (index.records.every(record => record.id === attempted)) {
        // The predecessor only reserved its ID, so there was no ledger before this attempt.
        await rm(memberPaths(root, memberId).sessionIndex, { force: true });
      }
    });
  }
}
