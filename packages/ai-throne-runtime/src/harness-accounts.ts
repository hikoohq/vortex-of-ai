import { randomUUID } from "node:crypto";
import { lstat, rm } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import {
  DETAIL_CODES, HARNESS_AUTH_FLOW_KINDS, NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL, alreadyExists, busy,
  failedPrecondition, invalidArgument, isNativeHarnessAccountId, isValidAccountFingerprint, isValidHikooId, isVortexError,
  nativeHarnessAccountId, notFound, notSupported, resolveHarnessAccountPool, unavailable,
  type HarnessAccountAuthStatusResult, type HarnessAccountRecord, type HarnessAccountsChangedEvent,
  type HarnessAccountPoolCandidate, type HarnessAccountPoolDecision, type HarnessAccountsListResult, type HarnessAccountsOrderResult, type HarnessAccountUsageRef,
  type HarnessAdapter, type HarnessAuthEvent, type HarnessAuthFlowKind, type HarnessAuthStartResult, type HarnessEnvironmentSpec,
  type HarnessInstallation, type HarnessLoginStatus,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { checkId, readCatalog, type Harness } from "@hikoo-core/ai-scroll-spec";
import {
  buildIsolatedEnv, isPathWithin, KeyedSerialQueue, parseWithSchema, readJsonFile,
  SerialQueue, hikooIdSchema, writeJsonAtomic, z,
} from "@hikoo-core/ai-tide-core";
import { openExternalBrowser, planBrowser, writeBrowserLauncher, writeBrowserOpenShimDir } from "./launchers.js";
import { ensureMemberDirectory } from "./session-records.js";
import { openAuthTerminal } from "./terminal-auth.js";
import type { EmbeddedTerminals } from "./pty-manager.js";

const accountInput = z.strictObject({ accountId: hikooIdSchema });
const authInput = accountInput.extend({ harnessId: hikooIdSchema.optional() });
const authStartInput = authInput.extend({ method: z.enum(HARNESS_AUTH_FLOW_KINDS).optional() });
const statusInput = authInput.extend({ refresh: z.boolean().optional() });
const listInput = z.strictObject({ targetId: hikooIdSchema.optional() });
export const poolInput = z.strictObject({ targetId: hikooIdSchema });
export const resolvePoolInput = poolInput.extend({
  model: z.string().trim().min(1).optional(),
  buckets: z.array(z.string()).optional(),
});
export type ResolvePoolOptions = { model?: string; buckets?: readonly string[] };
const labelInput = z.string().trim().min(1).max(80);
const createInput = poolInput.extend({ id: hikooIdSchema.optional(), label: labelInput, enabled: z.boolean().default(true) });
const updateInput = accountInput.extend({ label: labelInput.optional(), enabled: z.boolean().optional() })
  .refine(({ label, enabled }) => label !== undefined || enabled !== undefined, "Provide a label or enabled.");
const reorderInput = poolInput.extend({ accountIds: z.array(hikooIdSchema) });
const ttl = 30 * 60_000;

type Options = {
  home: string;
  privateRoot: string;
  adapterFor(targetId: string): Promise<HarnessAdapter | undefined>;
  confirm(harness: Harness): Promise<{ entry: string }>;
  emit(event: HarnessAccountsChangedEvent): void;
  getQuota?(account: HarnessAccountRecord): UnifiedQuotaSnapshot | null | Promise<UnifiedQuotaSnapshot | null>;
  clearQuota?(account: HarnessAccountRecord): Promise<void> | void;
  flushQuotaInvalidations?(): Promise<void> | void;
  resolveModelQuotaBuckets?(targetId: string, model: string): Promise<readonly string[] | undefined>;
  terminals?: EmbeddedTerminals;
};
type Available = { adapter: HarnessAdapter; installation: HarnessInstallation };
type TargetReason = typeof DETAIL_CODES.HARNESS_UNAVAILABLE | "HARNESS_UNCONFIRMED" | typeof DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED;
type StartResult = HarnessAuthStartResult & { warnings?: { code: string }[] };
type Flow = Available & {
  account: HarnessAccountRecord;
  environment: HarnessEnvironmentSpec;
  result?: StartResult;
  startedAt: string;
  timer?: ReturnType<typeof setTimeout>;
  off?: () => void;
  browser?: string;
  browserOpenShimDir?: string;
  terminal?: (stop: boolean) => Promise<void>;
  terminalStart?: HarnessLoginStatus;
  finish?: Promise<void>;
};

const codeOf = (error: unknown) => (error as { code?: string } | null)?.code;
const accountRoot = (privateRoot: string) => join(privateRoot, "harness-accounts");
const nativeSlotCreatedAt = new Date(0).toISOString();
type AccountLocation = Pick<HarnessAccountRecord, "id" | "targetId" | "isNative">;
function requireManagedAccount(account: AccountLocation) {
  if (account.isNative === true) throw notSupported("The local native Harness login is read-only.");
}
function accountDirectory(privateRoot: string, account: AccountLocation) {
  requireManagedAccount(account);
  const dir = join(accountRoot(privateRoot), checkId(account.targetId), checkId(account.id));
  if (!isPathWithin(privateRoot, dir))
    throw failedPrecondition("Invalid Harness account location.", { code: DETAIL_CODES.ISOLATED_PROFILE_INVALID });
  return dir;
}
async function directoryExists(dir: string) {
  const info = await lstat(dir).catch(error => {
    if (codeOf(error) !== "ENOENT") throw error;
  });
  if (info && !info.isDirectory())
    throw failedPrecondition("Expected a private Harness account directory.", { code: DETAIL_CODES.ISOLATED_PROFILE_INVALID });
  return Boolean(info);
}
export async function existingAccountDir(privateRoot: string, account: AccountLocation) {
  const dir = accountDirectory(privateRoot, account);
  if (await directoryExists(accountRoot(privateRoot)) && await directoryExists(dirname(dir)) && await directoryExists(dir))
    return dir;
}
export async function ensureAccountDir(privateRoot: string, account: AccountLocation) {
  const dir = accountDirectory(privateRoot, account);
  await ensureMemberDirectory(privateRoot, dir);
  return dir;
}
export function accountLoginRequired(account?: AccountLocation) {
  if (!account || account.isNative === true)
    return failedPrecondition("Log in with the CLI before starting this session.", { code: DETAIL_CODES.LOGIN_REQUIRED });
  return failedPrecondition("Log in with this Harness account first.",
    { code: DETAIL_CODES.LOGIN_REQUIRED, loginMode: "account", accountId: account.id });
}
function targetError(reason: TargetReason) {
  return reason === DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED
    ? notSupported("This Harness does not support managed accounts.", { code: reason })
    : failedPrecondition("Confirm an available Harness before managing this account.", { code: reason });
}
export function requireAccountLogin(adapter: HarnessAdapter) {
  if (adapter.capabilities.identityLogin !== true) throw targetError(DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED);
}
function accountNotFound(accountId: string) {
  return notFound("Harness account not found.", { code: DETAIL_CODES.ACCOUNT_NOT_FOUND, accountId });
}

async function readLoginStatus({ adapter, installation }: Available, identityProfileDir?: string, model?: string) {
  const { environment } = await adapter.resolveLocation({ installation, identityProfileDir });
  return adapter.loginStatus({ installation, environment, model });
}

function orderedRecords(records: readonly HarnessAccountRecord[]): HarnessAccountRecord[] {
  const byTarget = new Map<string, HarnessAccountRecord[]>();
  for (const record of records) {
    const rows = byTarget.get(record.targetId) ?? [];
    rows.push(record);
    byTarget.set(record.targetId, rows);
  }
  return [...byTarget.values()].flatMap(rows => rows
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    .map((record, index) => ({ ...record, priority: index + 1, enabled: record.enabled !== false })));
}
function browserUrl(value: string | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return value;
  } catch {}
}

export class HarnessAccountManager {
  private readonly registry: string;
  private readonly writer = new SerialQueue();
  private readonly locks = new KeyedSerialQueue();
  private readonly flows = new Map<string, Flow>();
  private closed = false;

  constructor(private readonly options: Options) {
    this.registry = join(accountRoot(options.privateRoot), "registry.json");
  }

  withAccountLock<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    return this.locks.run(accountId, work);
  }

  private async persistedRecords(): Promise<HarnessAccountRecord[]> {
    if (!await directoryExists(accountRoot(this.options.privateRoot))) return [];
    const info = await lstat(this.registry).catch(error => {
      if (codeOf(error) !== "ENOENT") throw error;
    });
    if (!info) return [];
    if (!info.isFile()) throw failedPrecondition("Expected a private Harness account registry.");
    return readJsonFile<HarnessAccountRecord[]>(this.registry, []);
  }

  async records(): Promise<HarnessAccountRecord[]> {
    return this.mergeRecords(await this.persistedRecords());
  }

  private async mergeRecords(persisted: HarnessAccountRecord[]): Promise<HarnessAccountRecord[]> {
    const { resources } = await readCatalog(this.options.home, ["harness"]);
    const managed: HarnessAccountRecord[] = [];
    const native = new Map<string, HarnessAccountRecord>();
    for (const row of persisted) {
      if (row.isNative === true && row.id === nativeHarnessAccountId(row.targetId)) native.set(row.id, row);
      else managed.push(row.isNative === true ? { ...row, isNative: undefined } : row);
    }
    const managedIds = new Set(managed.map(row => row.id));
    const managedTargets = new Set(managed.map(row => row.targetId));
    const targets = new Set([...resources.flatMap(row => row.kind === "harness" ? [row.targetId] : []), ...managedTargets]);
    const slots = await Promise.all([...targets].map(async targetId => {
      const id = nativeHarnessAccountId(targetId);
      if (!isValidHikooId(id) || managedIds.has(id)) return;
      const identityLogin = (await this.options.adapterFor(targetId))?.capabilities.identityLogin;
      if (identityLogin !== true && !(managedTargets.has(targetId) && identityLogin !== false)) return;
      const record = native.get(id);
      return { createdAt: nativeSlotCreatedAt, updatedAt: nativeSlotCreatedAt,
        ...record, id, targetId, isNative: true as const, label: NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL };
    }));
    return orderedRecords([...managed, ...slots.filter(slot => slot !== undefined)]);
  }

  private writeTargetRecords(persisted: HarnessAccountRecord[], targetId: string, records: HarnessAccountRecord[]) {
    const index = persisted.findIndex(row => row.targetId === targetId);
    const next = persisted.filter(row => row.targetId !== targetId);
    next.splice(index < 0 ? next.length : index, 0, ...records);
    return writeJsonAtomic(this.registry, next);
  }

  async resolveAccount(targetId: string, accountId: string): Promise<HarnessAccountRecord> {
    const record = await this.requireRecord(accountId);
    if (record.targetId !== targetId)
      throw failedPrecondition("The Harness account belongs to another execution target.",
        { code: DETAIL_CODES.ACCOUNT_TARGET_MISMATCH, accountId, targetId, accountTargetId: record.targetId });
    return record;
  }

  async list(raw: Record<string, unknown>): Promise<HarnessAccountsListResult> {
    const { targetId } = parseWithSchema(listInput, raw, "harnessAccounts.list");
    const records = (await this.records()).filter(record => !targetId || record.targetId === targetId);
    return { accounts: await this.summaries(records) };
  }

  private async withQuota(records: readonly HarnessAccountRecord[]) {
    return Promise.all(records.map(async record => ({ ...record, quota: await this.options.getQuota?.(record) ?? null })));
  }

  private async summaries(records: readonly HarnessAccountRecord[], pool?: HarnessAccountPoolDecision) {
    const [rows, usage] = await Promise.all([this.withQuota(records), this.usage()]);
    return this.summarize(rows, usage, pool);
  }

  private summarize(rows: Awaited<ReturnType<HarnessAccountManager["withQuota"]>>,
    usage: Awaited<ReturnType<HarnessAccountManager["usage"]>>, pool?: HarnessAccountPoolDecision) {
    const pools = new Map(pool ? [[pool.targetId, pool]] : []);
    for (const { targetId } of rows) {
      if (!pools.has(targetId)) pools.set(targetId, resolveHarnessAccountPool(targetId, rows));
    }
    const candidates = new Map([...pools.values()].flatMap(decision => decision.candidates.map(candidate => [candidate.accountId, candidate] as const)));
    return rows.map(record => {
      const flow = this.flows.get(record.id);
      const candidate = candidates.get(record.id)!;
      return { ...record, rank: candidate.rank, enabled: candidate.enabled, poolTier: candidate.tier,
        isPoolActive: pools.get(record.targetId)?.selectedAccountId === record.id,
        usedBy: usage.get(record.id) ?? [],
        pendingFlow: flow?.result && { flowId: flow.result.flowId, state: "pending" as const, startedAt: flow.startedAt } };
    });
  }

  async resolvePool(targetId: string, options: ResolvePoolOptions = {}): Promise<HarnessAccountPoolDecision> {
    const records = (await this.records()).filter(record => record.targetId === targetId);
    const model = options.model?.trim();
    const buckets = options.buckets ?? (model ? await this.options.resolveModelQuotaBuckets?.(targetId, model) : undefined);
    return resolveHarnessAccountPool(targetId, await this.withQuota(records), Date.now(), buckets);
  }

  async resumePoolAccount(adapter: HarnessAdapter, installation: HarnessInstallation, accountId: string, model?: string, legacyOrder = true) {
    requireAccountLogin(adapter);
    return this.withAccountLock(accountId, async () => {
      const account = await this.findRecord(accountId);
      if (!account || account.targetId !== adapter.targetId || legacyOrder && account.enabled === false)
        throw failedPrecondition("The original Harness account is unavailable.");
      const dir = account.isNative ? undefined : await existingAccountDir(this.options.privateRoot, account);
      if (!account.isNative && !dir) throw accountLoginRequired(account);
      const status = await readLoginStatus({ adapter, installation }, dir, model);
      const updated = await this.recordLoginStatus(accountId, status);
      if (status.state === "logged-out") throw accountLoginRequired(account);
      return { ...updated, accountFingerprint: status.accountFingerprint };
    });
  }

  async selectPoolAccount(adapter: HarnessAdapter, installation: HarnessInstallation, model?: string): Promise<HarnessAccountRecord> {
    requireAccountLogin(adapter);
    const { targetId } = adapter;
    let decision = await this.resolvePool(targetId, { model });
    const nativeId = nativeHarnessAccountId(targetId);
    let recovered: HarnessAccountRecord | undefined;
    if (decision.candidates.some(row => row.accountId === nativeId && row.reason === "logged-out")) {
      recovered = await this.withAccountLock(nativeId, async () => {
        const account = await this.findRecord(nativeId);
        if (!account?.isNative || account.enabled === false || account.lastAuthState !== "logged-out") return;
        const status = await readLoginStatus({ adapter, installation }, undefined, model).catch(() => undefined);
        if (status?.state === "logged-in") return this.recordLoginStatus(nativeId, status);
      });
      if (recovered) decision = await this.resolvePool(targetId, { model });
    }
    const rejected = new Map<string, HarnessAccountPoolCandidate["reason"]>();
    for (const tier of ["free-window", "paid-credits"] as const) {
      for (const { accountId } of decision.candidates.filter(candidate => candidate.tier === tier)) {
        const ready = await this.withAccountLock(accountId, async () => {
          const account = await this.requireRecord(accountId).catch(error => {
            if (!isVortexError(error) || error.details?.code !== DETAIL_CODES.ACCOUNT_NOT_FOUND) throw error;
          });
          if (!account || account.targetId !== targetId) { rejected.set(accountId, "profile-unavailable"); return; }
          if (account.enabled === false) { rejected.set(accountId, "disabled"); return; }
          if (account.lastAuthState === "logged-out") { rejected.set(accountId, "logged-out"); return; }
          if (account.isNative && recovered && account.updatedAt === recovered.updatedAt) return account;
          const native = account.isNative === true;
          const dir = native ? undefined : await existingAccountDir(this.options.privateRoot, account).catch(() => undefined);
          if (!native && !dir) { rejected.set(accountId, "profile-unavailable"); return; }
          const status = await readLoginStatus({ adapter, installation }, dir, model).catch(() => undefined);
          if (!status) { rejected.set(accountId, "login-check-failed"); return; }
          const updated = await this.recordLoginStatus(accountId, status);
          if (status.state === "logged-out") { rejected.set(accountId, "logged-out"); return; }
          if (updated.enabled === false) { rejected.set(accountId, "disabled"); return; }
          return updated;
        });
        if (ready) return ready;
      }
    }
    const candidates = decision.candidates.map(candidate => rejected.has(candidate.accountId)
      ? { ...candidate, tier: "unavailable", reason: rejected.get(candidate.accountId) } : candidate);
    const earliestResetAt = candidates.flatMap(candidate => candidate.resetsAt ?? []).sort()[0];
    throw failedPrecondition("No Harness account is available in the pool.", {
      code: DETAIL_CODES.ACCOUNT_POOL_EXHAUSTED, targetId, earliestResetAt, candidates,
    });
  }

  async reorder(raw: Record<string, unknown>): Promise<HarnessAccountsOrderResult> {
    const { targetId, accountIds } = parseWithSchema(reorderInput, raw, "harnessAccounts.reorder");
    return this.writeOrder(records => {
      const pool = records.filter(record => record.targetId === targetId);
      const byId = new Map(pool.map(record => [record.id, record]));
      if (byId.size !== accountIds.length || new Set(accountIds).size !== accountIds.length ||
        accountIds.some(id => !byId.has(id))) throw invalidArgument("Provide every account of the target exactly once.");
      return { targetId, ordered: accountIds.map(id => byId.get(id)!) };
    });
  }

  async setPrimary(raw: Record<string, unknown>): Promise<HarnessAccountsOrderResult> {
    const { accountId } = parseWithSchema(accountInput, raw, "harnessAccounts.setPrimary");
    return this.writeOrder(records => {
      const primary = records.find(record => record.id === accountId);
      if (!primary) throw accountNotFound(accountId);
      const { targetId } = primary;
      return { targetId, ordered: [{ ...primary, enabled: true },
        ...records.filter(record => record.targetId === targetId && record.id !== accountId)] };
    });
  }

  private async writeOrder(order: (records: HarnessAccountRecord[]) => { targetId: string; ordered: HarnessAccountRecord[] }) {
    const { targetId, records } = await this.writer.run(async () => {
      const persisted = await this.persistedRecords();
      const current = await this.mergeRecords(persisted);
      const { targetId, ordered } = order(current);
      const updatedAt = new Date().toISOString();
      const records = ordered.map((record, index) => ({ ...record, priority: index + 1, updatedAt }));
      if (records.length) {
        await this.writeTargetRecords(persisted, targetId, records);
        this.emit(records[0], "reordered");
      }
      return { targetId, records };
    });
    const [rows, usage] = await Promise.all([this.withQuota(records), this.usage()]);
    const pool = resolveHarnessAccountPool(targetId, rows);
    return { accounts: this.summarize(rows, usage, pool), pool };
  }

  async create(raw: Record<string, unknown>): Promise<HarnessAccountRecord> {
    const { id = randomUUID(), targetId, label, enabled } = parseWithSchema(createInput, raw, "harnessAccounts.create");
    if (isNativeHarnessAccountId(id)) throw invalidArgument("Harness account IDs with the native prefix are reserved.");
    const adapter = await this.options.adapterFor(targetId);
    if (!adapter) throw targetError(DETAIL_CODES.HARNESS_UNAVAILABLE);
    requireAccountLogin(adapter);
    return this.withAccountLock(id, () => this.writer.run(async () => {
      const persisted = await this.persistedRecords();
      if (persisted.some(row => row.id === id)) throw alreadyExists("This Harness account ID is already in use.", { accountId: id });
      const records = (await this.mergeRecords(persisted)).filter(row => row.targetId === targetId);
      await ensureAccountDir(this.options.privateRoot, { targetId, id });
      const now = new Date().toISOString();
      const priority = records.length + 1;
      const record: HarnessAccountRecord = { id, targetId, label, priority, enabled, lastAuthState: "logged-out", createdAt: now, updatedAt: now };
      await this.writeTargetRecords(persisted, targetId, [...records, record]);
      this.emit(record, "created");
      return record;
    }));
  }

  async update(raw: Record<string, unknown>): Promise<HarnessAccountRecord> {
    const { accountId, label, enabled } = parseWithSchema(updateInput, raw, "harnessAccounts.update");
    return this.withAccountLock(accountId, async () => {
      const record = await this.updateRecord(accountId, {
        ...(label !== undefined && { label }), ...(enabled !== undefined && { enabled }),
      });
      if (record.isNative === true && enabled === false) await this.options.clearQuota?.(record);
      this.emit(record, "updated");
      return record;
    });
  }

  async remove(raw: Record<string, unknown>, removeSupply: (record: HarnessAccountRecord) => Promise<void>) {
    const { accountId } = parseWithSchema(accountInput, raw, "harnessAccounts.remove");
    return this.withAccountLock(accountId, async () => {
      const record = await this.requireRecord(accountId);
      requireManagedAccount(record);
      const requireUnused = async () => {
        const usedBy = (await this.usage()).get(accountId) ?? [];
        if (usedBy.length) throw failedPrecondition("Unbind the identities that use this Harness account first.",
          { code: DETAIL_CODES.ACCOUNT_IN_USE, accountId, usedBy });
      };
      await requireUnused();
      await this.cancelLocked(accountId);
      const dir = await existingAccountDir(this.options.privateRoot, record);
      await this.writer.run(async () => {
        await requireUnused();
        const persisted = (await this.persistedRecords()).filter(row => row.id !== accountId);
        const ids = new Set(persisted.map(row => row.id));
        const remaining = (await this.mergeRecords(persisted)).filter(row => row.targetId === record.targetId && ids.has(row.id));
        // The same ID can become a native slot as soon as the managed row disappears.
        await this.options.clearQuota?.(record);
        await this.writeTargetRecords(persisted, record.targetId, remaining);
      });
      if (dir) {
        try {
          const target = await this.target(record.targetId);
          if (!("reason" in target) && target.adapter.authLogout) await this.logoutProfile(target, dir);
        } catch {
          // The local profile can still be removed if its CLI is unavailable.
        }
        await rm(dir, { recursive: true, force: true });
      }
      await removeSupply(record);
      this.emit(record, "removed");
      return { removed: true };
    });
  }

  async status(raw: Record<string, unknown>): Promise<HarnessAccountAuthStatusResult> {
    const { accountId, refresh, harnessId } = parseWithSchema(statusInput, raw, "harnessAccounts.auth.status");
    if (refresh !== true) return this.authStatus(await this.requireRecord(accountId));
    return this.withAccountLock(accountId, async () => {
      const account = await this.requireRecord(accountId);
      // Only the terminal exit may settle an interactive login, even when an old login still works.
      if (this.flows.get(accountId)?.result?.kind === "terminal") return this.authStatus(account);
      let status: HarnessLoginStatus = { state: "logged-out" };
      const native = account.isNative === true;
      const dir = native ? undefined : await existingAccountDir(this.options.privateRoot, account);
      if (native || dir) {
        const target = await this.target(account.targetId, harnessId);
        if ("reason" in target) {
          const unsupported = target.reason === DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED;
          return { ...this.authStatus(account), supported: !unsupported, state: unsupported ? "unsupported" : "unknown", reason: target.reason };
        }
        status = await readLoginStatus(target, dir);
      }
      const flow = status.state === "logged-in" ? this.flows.get(accountId) : undefined;
      // The account captured at start may still be signed in while a replacement login is pending.
      if (flow && flow.account.lastAuthState === "logged-in" &&
          (!isValidAccountFingerprint(flow.account.accountFingerprint) || !isValidAccountFingerprint(status.accountFingerprint) ||
            status.accountFingerprint === flow.account.accountFingerprint)) {
        return this.authStatus(account);
      }
      const updated = await this.recordLoginStatus(accountId, status, { notify: !flow, reauthenticated: Boolean(flow) });
      if (flow) await this.finishLocked(flow, "cancelled", undefined, status.state);
      return { ...this.authStatus(updated), method: status.method };
    });
  }

  async recordLoginStatus(accountId: string, status: HarnessLoginStatus,
    { notify = true, reauthenticated = false, forceClear = false } = {}): Promise<HarnessAccountRecord> {
    const previous = await this.requireRecord(accountId);
    if (!reauthenticated && this.flows.get(accountId)?.result?.kind === "terminal") return previous;
    const loggedOut = status.state === "logged-out";
    const fingerprint = isValidAccountFingerprint(status.accountFingerprint) ? status.accountFingerprint : undefined;
    const updated = await this.updateRecord(accountId, { lastAuthState: status.state, lastCheckedAt: new Date().toISOString(),
      ...((loggedOut || reauthenticated || status.accountLabel !== undefined) && { accountLabel: loggedOut ? undefined : status.accountLabel }),
      ...((loggedOut || reauthenticated || fingerprint) && { accountFingerprint: loggedOut ? undefined : fingerprint }) });
    const changedFingerprint = previous.accountFingerprint !== updated.accountFingerprint;
    const changedLabel = previous.accountLabel !== updated.accountLabel;
    // The native quota may already be cached under its verified fingerprint before the first status check.
    const fingerprintWasKnown = previous.accountFingerprint !== undefined || previous.isNative !== true;
    if (forceClear || reauthenticated || (loggedOut && previous.lastAuthState !== "logged-out") ||
        (changedFingerprint && fingerprintWasKnown) || (previous.accountLabel && changedLabel)) {
      await this.options.clearQuota?.(updated);
    } else {
      // The registry may already reflect a transition whose quota cache write failed.
      await this.options.flushQuotaInvalidations?.();
    }
    if (notify && (changedFingerprint || changedLabel || previous.lastAuthState !== updated.lastAuthState))
      this.emit(updated, "auth-changed", updated.lastAuthState);
    return updated;
  }

  async start(raw: Record<string, unknown>): Promise<StartResult> {
    const { accountId, harnessId, method } = parseWithSchema(authStartInput, raw, "harnessAccounts.auth.start");
    return this.withAccountLock(accountId, async () => {
      if (this.closed) throw unavailable("Harness account login is shutting down.");
      if (this.flows.has(accountId)) throw busy("A Harness account login is already in progress.");
      const account = await this.requireRecord(accountId);
      requireManagedAccount(account);
      const target = await this.target(account.targetId, harnessId);
      if ("reason" in target) throw targetError(target.reason);
      const { authMethods } = target.adapter.capabilities;
      if (method && authMethods && !authMethods.includes(method))
        throw invalidArgument("This Harness does not support the selected login method.");
      const effectiveMethod = method ?? authMethods?.[0];
      const environment = await this.authEnvironment(account, target);
      if (this.closed) throw unavailable("Harness account login is shutting down.");
      const flow: Flow = { ...target, account, environment, startedAt: new Date().toISOString() };
      this.flows.set(accountId, flow);
      flow.timer = setTimeout(() => {
        void this.finish(flow, "cancelled", "LOGIN_EXPIRED").catch(() => {});
      }, ttl).unref();
      try { return await this.begin(flow, effectiveMethod); }
      catch (error) {
        await this.finishLocked(flow, "failed", "LOGIN_FAILED");
        throw error;
      }
    });
  }

  async cancel(raw: Record<string, unknown>) {
    const { accountId } = parseWithSchema(accountInput, raw, "harnessAccounts.auth.cancel");
    return this.withAccountLock(accountId, async () => ({ cancelled: await this.cancelLocked(accountId) }));
  }

  async logout(raw: Record<string, unknown>) {
    const { accountId, harnessId } = parseWithSchema(authInput, raw, "harnessAccounts.auth.logout");
    return this.withAccountLock(accountId, async () => {
      const account = await this.requireRecord(accountId);
      requireManagedAccount(account);
      await this.cancelLocked(accountId);
      const target = await this.target(account.targetId, harnessId);
      if ("reason" in target) throw targetError(target.reason);
      const dir = await existingAccountDir(this.options.privateRoot, account);
      if (dir) await this.logoutProfile(target, dir);
      const record = await this.recordLoginStatus(accountId, { state: "logged-out" }, { notify: false, forceClear: true });
      this.emit(record, "auth-changed", "logged-out");
      return { loggedOut: true };
    });
  }

  async dispose() {
    this.closed = true;
    await Promise.allSettled(Array.from(this.flows.values(), flow => this.finish(flow, "cancelled")));
  }

  async findRecord(accountId: string): Promise<HarnessAccountRecord | undefined> {
    return (await this.records()).find(row => row.id === accountId);
  }

  async requireRecord(accountId: string) {
    const record = await this.findRecord(accountId);
    if (!record) throw accountNotFound(accountId);
    return record;
  }

  private updateRecord(accountId: string, patch: Partial<HarnessAccountRecord>) {
    return this.writer.run(async () => {
      const persisted = await this.persistedRecords();
      const records = await this.mergeRecords(persisted);
      const index = records.findIndex(row => row.id === accountId);
      if (index === -1) throw accountNotFound(accountId);
      if (patch.label !== undefined) requireManagedAccount(records[index]);
      const record = { ...records[index], ...patch, updatedAt: new Date().toISOString() };
      records[index] = record;
      await this.writeTargetRecords(persisted, record.targetId, records.filter(row => row.targetId === record.targetId));
      return record;
    });
  }

  private async usage() {
    const { resources } = await readCatalog(this.options.home, ["identity", "harness"]);
    const usage = new Map<string, HarnessAccountUsageRef[]>();
    const targets = new Map(resources.flatMap(row => row.kind === "harness" ? [[row.id, row.targetId] as const] : []));
    for (const identity of resources) {
      if (identity.kind !== "identity" || !identity.harness) continue;
      const { supply, harness: harnessId } = identity;
      const targetId = targets.get(harnessId);
      const native = targetId && `acct:${nativeHarnessAccountId(targetId)}`;
      const entries = supply?.mode === "locked-whitelist" ? supply.whitelist ?? []
        : Object.entries(supply?.overrides ?? {}).flatMap(([entryId, value]) => value === "on" ? [entryId] : []);
      const accountIds = new Set(entries.flatMap(entryId => entryId.startsWith("acct:") && entryId !== native ? [entryId.slice(5)] : []));
      if (!supply && identity.accountId) accountIds.add(identity.accountId);
      for (const accountId of accountIds) {
        const rows = usage.get(accountId) ?? [];
        rows.push({ identityId: identity.id, identityName: identity.name, harnessId });
        usage.set(accountId, rows);
      }
    }
    return usage;
  }

  private pendingFlow(accountId: string): HarnessAccountAuthStatusResult["pendingFlow"] {
    const flow = this.flows.get(accountId);
    if (!flow?.result) return;
    return { ...flow.result, startedAt: flow.startedAt };
  }

  private authStatus(record: HarnessAccountRecord): HarnessAccountAuthStatusResult {
    return { accountId: record.id, targetId: record.targetId, supported: true, state: record.lastAuthState ?? "unknown",
      accountLabel: record.accountLabel, checkedAt: record.lastCheckedAt, pendingFlow: this.pendingFlow(record.id),
      ...(isValidAccountFingerprint(record.accountFingerprint) && { accountFingerprint: record.accountFingerprint }) };
  }

  private emit(record: HarnessAccountRecord, action: HarnessAccountsChangedEvent["action"],
    state?: HarnessAccountsChangedEvent["state"], reason?: string) {
    this.options.emit({ accountId: record.id, targetId: record.targetId, action,
      ...(state && { state }), ...(reason && { reason }) });
  }

  private async target(targetId: string, preferred?: string): Promise<Available | { reason: TargetReason }> {
    const adapter = await this.options.adapterFor(targetId);
    if (!adapter) return { reason: DETAIL_CODES.HARNESS_UNAVAILABLE };
    if (adapter.capabilities.identityLogin !== true) return { reason: DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED };
    const { resources } = await readCatalog(this.options.home, ["harness"]);
    const harnesses = resources.filter((row): row is Harness => row.kind === "harness" && row.targetId === targetId);
    if (!harnesses.length) return { reason: DETAIL_CODES.HARNESS_UNAVAILABLE };
    harnesses.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
    let reason: TargetReason = "HARNESS_UNCONFIRMED";
    for (const harness of harnesses) {
      try {
        const { entry } = await this.options.confirm(harness);
        const installation = await adapter.probe(entry);
        if (installation.available) {
          return installation.capabilities?.identityLogin === false
            ? { reason: DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED }
            : { adapter, installation };
        }
        reason = DETAIL_CODES.HARNESS_UNAVAILABLE;
      } catch (error) {
        const code = codeOf(error);
        if (code === "FAILED_PRECONDITION") continue;
        if (!["ENOENT", "NOT_FOUND", "UNAVAILABLE", "TIMEOUT", "NOT_SUPPORTED"].includes(code ?? "")) throw error;
        reason = DETAIL_CODES.HARNESS_UNAVAILABLE;
      }
    }
    return { reason };
  }

  private async authEnvironment(account: HarnessAccountRecord, { adapter, installation }: Available) {
    const dir = await ensureAccountDir(this.options.privateRoot, account);
    return (await adapter.resolveLocation({ installation, identityProfileDir: dir })).environment;
  }

  private async logoutProfile({ adapter, installation }: Available, dir: string) {
    if (!adapter.authLogout) throw targetError(DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED);
    const { environment } = await adapter.resolveLocation({ installation, identityProfileDir: dir });
    if (!(await adapter.authLogout({ installation, environment })).loggedOut)
      throw failedPrecondition("The adapter could not clear the Harness account login.");
  }

  private async cancelLocked(accountId: string) {
    const flow = this.flows.get(accountId);
    if (flow) await this.finishLocked(flow, "cancelled");
    return Boolean(flow);
  }

  private async begin(flow: Flow, method?: HarnessAuthFlowKind): Promise<StartResult> {
    const { adapter, account, installation, environment } = flow;
    const { home, privateRoot } = this.options;
    if (!adapter.authStart) throw targetError(DETAIL_CODES.IDENTITY_LOGIN_UNSUPPORTED);
    const dir = accountDirectory(privateRoot, account);
    for (const path of new Set([environment.dataDir, environment.tempDir])) {
      if (path && path !== dir) await ensureMemberDirectory(dir, path);
    }
    const browser = await planBrowser(home, account.id);
    flow.browser = await writeBrowserLauncher(privateRoot, browser);
    const early = new Map<string, HarnessAuthEvent>();
    const onEvent = (event: HarnessAuthEvent) => {
      if (!flow.result) early.set(event.flowId, event);
      else if (event.flowId === flow.result.flowId)
        void this.finish(flow, event.state, event.reason).catch(() => {});
    };
    flow.off = adapter.onAuthEvent?.(onEvent);
    const { flowId, kind, verificationUri, userCode, expiresInSec, authUrl, terminalArgs } = await adapter.authStart({
      installation, environment, browserLauncherPath: flow.browser,
      ...(method && { method }), preferDeviceCode: method ? method === "device-code" : true,
    });
    const url = browserUrl(verificationUri);
    const result = flow.result = { flowId, kind, verificationUri: url, userCode, authUrl: browserUrl(authUrl),
      expiresInSec: expiresInSec ?? ttl / 1000, ...(!browser.isolated ? { warnings: [{ code: "BROWSER_NOT_ISOLATED" }] } : {}) };
    const completed = early.get(flowId);
    early.clear();
    if (completed) onEvent(completed);
    if (!flow.finish && kind === "device-code" && url) {
      const opened = await openExternalBrowser(url, { args: browser.args });
      if (opened.code !== 0 && browser.isolated) {
        await openExternalBrowser(url);
        result.warnings = [{ code: "BROWSER_NOT_ISOLATED" }];
      }
    } else if (!flow.finish && kind === "terminal") {
      if (adapter.targetId === "opencode-cli") {
        flow.terminalStart = await adapter.loginStatus({ installation, environment }).catch(() => ({ state: "unknown" as const }));
      }
      flow.browserOpenShimDir = await writeBrowserOpenShimDir(privateRoot, flow.browser);
      const basePath = environment.env?.PATH ?? process.env.PATH ?? "";
      const terminalEnv = buildIsolatedEnv(process.env, {
        ...environment.env,
        BROWSER: flow.browser,
        ...(flow.browserOpenShimDir
          ? { PATH: basePath ? `${flow.browserOpenShimDir}${delimiter}${basePath}` : flow.browserOpenShimDir }
          : {}),
      });
      flow.terminal = await openAuthTerminal(privateRoot, installation.entryPath,
        terminalEnv,
        success => { void this.finish(flow, success ? "completed" : "failed", success ? undefined : "LOGIN_FAILED").catch(() => {}); },
        this.options.terminals, terminalArgs);
    }
    return result;
  }

  private finish(flow: Flow, state: HarnessAuthEvent["state"], reason?: string) {
    return flow.finish ??= this.withAccountLock(flow.account.id, () => this.finishLocked(flow, state, reason));
  }

  private async finishLocked(flow: Flow, state: HarnessAuthEvent["state"], reason?: string,
    authState: HarnessLoginStatus["state"] = "unknown") {
    const { account, result, adapter, installation, environment } = flow;
    if (this.flows.get(account.id) !== flow) return;
    clearTimeout(flow.timer);
    flow.off?.();
    try {
      if (result && (state !== "completed" || result.kind === "terminal"))
        await adapter.authCancel?.({ flowId: result.flowId });
      if (state === "completed") {
        let status: HarnessLoginStatus;
        try { status = await adapter.loginStatus({ installation, environment }); }
        catch {
          reason = "STATUS_READ_FAILED";
          await this.options.clearQuota?.(await this.requireRecord(account.id));
          return;
        }
        const before = flow.terminalStart;
        if (before) {
          const previous = before.accountFingerprint ?? (before.state === "unknown" ? account.accountFingerprint : undefined);
          if (status.state === "unknown" || (status.state === "logged-in" && !isValidAccountFingerprint(status.accountFingerprint)) ||
              (before.state !== "logged-out" && !isValidAccountFingerprint(previous))) {
            reason = "STATUS_READ_FAILED";
            return;
          }
          if (status.state !== "logged-in" || status.accountFingerprint === previous) {
            reason = "LOGIN_FAILED";
            return;
          }
        }
        await this.recordLoginStatus(account.id, status, { notify: false, reauthenticated: true });
        authState = status.state;
      }
    } finally {
      try {
        try { await flow.terminal?.(state === "cancelled"); }
        finally {
          try { if (flow.browser) await rm(flow.browser, { force: true }); }
          finally { if (flow.browserOpenShimDir) await rm(flow.browserOpenShimDir, { recursive: true, force: true }); }
        }
      } finally {
        this.flows.delete(account.id);
        this.emit(account, "auth-changed", authState, reason);
      }
    }
  }
}
