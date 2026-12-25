import { join } from "node:path";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  busy, canKeepQuotaLowState, canUsePaidQuotaFallback, classifyQuotaState, isPeriodicQuotaWindow, isQuotaWindowShortLabel, isRuntimeQuotaCooldown,
  isValidAccountFingerprint, isValidQuotaBucket, primaryQuotaWindowKey, projectQuotaSnapshot, quotaScopeKey, quotaWindowResetAt, runtimeQuotaCooldownEndsAt,
  type HarnessQuotaUpdate, type QuotaChangedEvent, type QuotaGetResult, type QuotaWindow, type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { readJsonFile, redactLogText, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";

const QUOTA_HEARTBEAT_MS = 60_000;
export const storedQuotaScope = z.enum(["account", "harness"]);
type Scope = z.infer<typeof storedQuotaScope>;
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const amount = z.number().nonnegative();
const unit = z.enum(["usd", "cny", "credits", "requests", "tokens", "percent"]);
const quantity = { remaining: amount.optional(), limit: amount.optional(), unit: unit.optional(), resetsAt: timestamp.optional() };
const windowKey = z.string().regex(/^[a-z0-9_-]{1,64}$/i);
const label = z.string().max(160);
const window = z.object({ ...quantity, key: windowKey, usedPercent: amount.max(100).optional(),
  label: label.optional(), poolId: windowKey.optional(), group: windowKey.optional(),
  bucket: z.string().refine(isValidQuotaBucket).optional(),
  status: z.enum(["low", "exhausted"]).optional(),
  models: z.array(label).max(32).optional(), windowMinutes: z.number().positive().optional(), observedAt: timestamp.optional() });
const snapshotSchema = z.object({
  ...quantity,
  scope: storedQuotaScope,
  scopeId: hikooIdSchema,
  bucket: z.string().refine(isValidQuotaBucket).optional(),
  state: z.enum(["ok", "low", "exhausted", "unknown", "unsupported"]),
  source: z.enum(["adapter-query", "response-header", "harness-event", "runtime-error"]),
  checkedAt: timestamp,
  windows: z.array(window).optional(),
  message: z.string().optional(),
  planLabel: label.optional(),
  consoleUrl: z.url({ protocol: /^https$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password;
  }).optional(),
  stale: z.boolean().optional(),
  errorKind: z.enum(["transient", "auth", "retired", "parse"]).optional(),
  bucketsGrouped: z.boolean().optional(),
  paidCreditsAvailable: z.literal(true).optional(),
  paidCreditsFallback: z.boolean().optional(),
  accountFingerprint: z.string().refine(isValidAccountFingerprint).optional(),
  burnRate: z.object({ windowKey: windowKey.optional(), percentPerHour: z.number().positive(),
    projectedExhaustedAt: timestamp.optional(), confidence: z.enum(["medium", "high"]) }).optional(),
  balanceBreakdown: z.array(z.object({ label, amount: z.number(), unit,
    kind: z.enum(["cash", "grant", "credits", "key-limit", "account-credits"]).optional() })).max(8).optional(),
});
const cacheSchema = z.object({ version: z.literal(1), items: z.array(z.unknown()),
  invalidatedAt: z.record(z.string(), z.number().int().nonnegative()).optional() });
const key = (scope: Scope, scopeId: string, bucket?: string) => quotaScopeKey({ scope, id: scopeId, bucket });

function preserveWindowReset(window: QuotaWindow, snapshot: UnifiedQuotaSnapshot, observedAt: string): QuotaWindow {
  if (window.resetsAt !== undefined) return window;
  const reset = new Date(quotaWindowResetAt(window, { ...snapshot, checkedAt: observedAt }));
  return Number.isNaN(reset.getTime()) ? window : { ...window, resetsAt: reset.toISOString() };
}

function sanitize(input: unknown, windowTimes: WeakMap<QuotaWindow, string>, restoring = false) {
  const parsed = snapshotSchema.safeParse(input);
  if (!parsed.success) return null;
  const { state, message, windows: reported, ...snapshot } = parsed.data;
  const windows = reported?.map(({ observedAt, ...window }) => {
    const sampledAt = restoring && observedAt && observedAt < snapshot.checkedAt ? observedAt : snapshot.checkedAt;
    const restored = sampledAt === snapshot.checkedAt ? window : preserveWindowReset(window, parsed.data, sampledAt);
    windowTimes.set(restored, sampledAt);
    return restored;
  });
  const classified = classifyQuotaState({ ...snapshot, windows });
  const keepState = Boolean(snapshot.errorKind) || state === "unsupported" || state === "exhausted" || canKeepQuotaLowState(parsed.data)
    || (state === "ok" && classified === "unknown");
  const safeMessage = message && Array.from(redactLogText(message).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim()).slice(0, 160).join("");
  return { ...snapshot,
    state: keepState ? state : classified,
    ...(windows?.length && { windows }), ...(safeMessage && { message: safeMessage }),
  };
}

type StoredQuotaSnapshot = NonNullable<ReturnType<typeof sanitize>>;

export function isActiveRuntimeQuotaCooldown(snapshot: UnifiedQuotaSnapshot, now: number): boolean {
  return isRuntimeQuotaCooldown(snapshot) && (runtimeQuotaCooldownEndsAt(snapshot) > now ||
    snapshot.windows?.some(window => window.bucket !== undefined && window.resetsAt !== undefined &&
      Date.parse(window.resetsAt) > now && classifyQuotaState({ windows: [window] }) === "exhausted") === true);
}

function canReplaceObservation(previous: StoredQuotaSnapshot | undefined, report: StoredQuotaSnapshot): boolean {
  if (!previous) return true;
  if (Date.parse(previous.checkedAt) > Date.parse(report.checkedAt)) return false;
  const inconclusive = report.errorKind || report.stale || report.state === "unknown" || report.state === "unsupported";
  return !(inconclusive && previous.accountFingerprint === report.accountFingerprint &&
    isActiveRuntimeQuotaCooldown(previous, Date.now()));
}

function updatedBucket(update: HarnessQuotaUpdate): string | null | undefined {
  if (update.updatedWindowBucket !== undefined) return update.updatedWindowBucket;
  if (update.source !== "runtime-error" || !Array.isArray(update.windows)) return;
  const bucket = update.windows[0]?.bucket;
  if (bucket && update.windows.every(window => window?.bucket === bucket)) return bucket;
}

function mergeWindowUpdate(
  snapshot: StoredQuotaSnapshot, previous: StoredQuotaSnapshot, updatedBucket: string | null, now: number,
  windowTimes: WeakMap<QuotaWindow, string>,
): StoredQuotaSnapshot {
  const retained = previous.windows?.flatMap(window => {
    if ((window.bucket ?? null) === updatedBucket) return [];
    const sampledAt = windowTimes.get(window) ?? previous.checkedAt;
    const carried = sampledAt === snapshot.checkedAt ? window : preserveWindowReset(window, previous, sampledAt);
    if (quotaWindowResetAt(carried, previous) <= now) return [];
    if (carried !== window) windowTimes.set(carried, sampledAt);
    return [carried];
  }) ?? [];
  const { windows: updated = [], resetsAt: reportedReset, paidCreditsFallback: _fallback, message, ...next } = snapshot;
  const windows = updatedBucket === null ? [...updated, ...retained] : [...retained, ...updated];
  const credits = updatedBucket === null ? snapshot : previous;
  const merged = { ...next, windows, remaining: credits.remaining, limit: credits.limit, unit: credits.unit,
    paidCreditsAvailable: credits.paidCreditsAvailable };
  const paidCreditsFallback = canUsePaidQuotaFallback(merged);
  const runtimeCooldown = isRuntimeQuotaCooldown(snapshot);
  const resetWindows = runtimeCooldown ? updated : windows;
  const primaryKey = primaryQuotaWindowKey({ windows: resetWindows });
  const windowReset = resetWindows.find(window => window.key === primaryKey)?.resetsAt ??
    resetWindows.flatMap(window => window.resetsAt ?? []).sort()[0];
  const resetsAt = runtimeCooldown ? reportedReset ?? windowReset : windowReset;
  const state = runtimeCooldown ? snapshot.state : paidCreditsFallback ? "low" : classifyQuotaState(merged);
  return { ...merged, state, ...(resetsAt && { resetsAt }),
    ...(paidCreditsFallback ? { paidCreditsFallback: true, message: message ?? previous.message } : message ? { message } : {}) };
}

export function isSuccessfulQuotaRead(snapshot?: HarnessQuotaUpdate | null): boolean {
  return Boolean(snapshot && !snapshot.errorKind && !snapshot.stale &&
    snapshot.state !== "unknown" && snapshot.state !== "unsupported" && !isRuntimeQuotaCooldown(snapshot));
}

export class QuotaStore {
  private readonly file: string;
  private readonly legacyFile: string;
  private readonly writer = new SerialQueue();
  private readonly items = new Map<string, StoredQuotaSnapshot>();
  private readonly runtimeCooldowns = new Map<string, StoredQuotaSnapshot>();
  private readonly flights = new Map<string, QuotaFlight>();
  private readonly generations = new Map<string, number>();
  private readonly lastEmittedAt = new Map<string, number>();
  private readonly lastEmittedSnapshot = new Map<string, StoredQuotaSnapshot>();
  private readonly activeFingerprints = new Map<string, string | null>();
  private readonly invalidatedAt = new Map<string, number>();
  private readonly windowTimes = new WeakMap<QuotaWindow, string>();
  private generation = 0;
  private dirty = false;

  constructor(
    home: string, privateRoot: string, private readonly emit?: (event: QuotaChangedEvent) => void,
    private readonly now = () => Date.now(),
    private readonly onInvalidate?: (scope: Scope, scopeId: string, bucket?: string) => void,
    private readonly onTransition?: (prev: UnifiedQuotaSnapshot, next: UnifiedQuotaSnapshot) => void,
  ) {
    this.file = join(home, "cache", "quota-snapshots.json");
    this.legacyFile = join(privateRoot, "quota-cache.json");
  }

  async load(): Promise<void> {
    const file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error; });
    let data: unknown;
    try {
      if (file) {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1) return;
        await file.chmod(0o600);
        data = JSON.parse(await file.readFile("utf8"));
      } else {
        data = await readJsonFile<unknown>(this.legacyFile);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    } finally {
      await file?.close();
    }
    const cache = cacheSchema.safeParse(data);
    if (!cache.success) return;
    for (const [id, at] of Object.entries(cache.data.invalidatedAt ?? {})) {
      if (at > (this.invalidatedAt.get(id) ?? -Infinity)) this.invalidatedAt.set(id, at);
    }
    for (const value of cache.data.items) {
      const snapshot = sanitize(value, this.windowTimes, true);
      if (!snapshot || !this.isAfterInvalidation(snapshot.scope, snapshot.scopeId, snapshot)) continue;
      delete snapshot.message;
      const id = key(snapshot.scope, snapshot.scopeId, snapshot.bucket);
      if (canReplaceObservation(this.latestObservation(id), snapshot)) {
        this.setObservation(id, snapshot);
        this.lastEmittedAt.set(id, Date.parse(snapshot.checkedAt));
        this.lastEmittedSnapshot.set(id, snapshot);
      }
    }
    if (!file) await this.persist();
  }

  observe(scope: Scope, scopeId: string, update: HarnessQuotaUpdate): void {
    const { bucket } = update;
    if (bucket !== undefined && !isValidQuotaBucket(bucket)) return;
    if (!this.acceptsFingerprint(scope, scopeId, update.accountFingerprint) || !this.isAfterInvalidation(scope, scopeId, update)) return;
    const id = key(scope, scopeId, bucket), pending = this.flights.get(id);
    if (pending?.started || (pending?.observation &&
      (updatedBucket(update) !== undefined || updatedBucket(pending.observation) !== undefined))) {
      if (!pending.started && pending.observation) {
        const queued = pending.observation;
        pending.observation = undefined;
        this.record(scope, scopeId, queued);
      }
      this.record(scope, scopeId, update);
      return;
    }
    const flight = pending ?? this.schedule(scope, scopeId, bucket);
    if (!flight.observation || Date.parse(update.checkedAt) >= Date.parse(flight.observation.checkedAt)) flight.observation = update;
  }

  refresh(scope: Scope, scopeId: string, read: QuotaRead, bucket?: string, auto = false): Promise<QuotaReadResult> {
    const id = key(scope, scopeId, bucket);
    const flight = this.flights.get(id) ?? this.schedule(scope, scopeId, bucket);
    if (flight.requests >= 16) throw busy("此账号的额度刷新请求过多，请稍后再试。");
    flight.requests++;
    if (!flight.read) {
      flight.read = read;
      flight.auto = auto;
    }
    if (auto || !flight.auto) return flight.result;

    const generation = this.scopeGeneration(scope, scopeId, bucket);
    return flight.manualResult ??= flight.result.then(result => {
      if (!flight.completed || this.scopeGeneration(scope, scopeId, bucket) !== generation) return { snapshot: null };
      if (isSuccessfulQuotaRead(result.observation)) {
        const latest = this.latestObservation(id);
        if (latest && this.lastEmittedSnapshot.get(id) !== latest) {
          this.emitPersisted(scope, scopeId, latest);
        }
        return { snapshot: this.get(scope, scopeId, bucket), observation: latest ?? result.observation };
      }
      // The automatic flight is closed before its manual waiters start a shared retry.
      return this.refresh(scope, scopeId, read, bucket);
    });
  }

  scopeGeneration(scope: Scope, scopeId: string, bucket?: string): number {
    return this.generations.get(key(scope, scopeId, bucket)) ?? this.generations.get(key(scope, scopeId)) ?? 0;
  }

  hasInFlight(scope: Scope, scopeId: string, bucket?: string): boolean {
    return this.flights.has(key(scope, scopeId, bucket));
  }

  private schedule(scope: Scope, scopeId: string, bucket?: string): QuotaFlight {
    const id = key(scope, scopeId, bucket);
    const current = () => this.flights.get(id) === flight;
    const flight: QuotaFlight = { started: false, requests: 0, result: Promise.resolve().then(async () => {
      try {
        flight.started = true;
        const before = this.latestObservation(id);
        if (current() && flight.observation) this.record(scope, scopeId, flight.observation);
        if (current() && flight.read) {
          const update = await flight.read(current, this.scopeGeneration(scope, scopeId, bucket));
          if (update && current()) {
            const { bucket: _reportedBucket, ...report } = update;
            this.record(scope, scopeId, { ...report, ...(bucket && { bucket }) }, { forceEmit: !flight.auto });
          }
        }
        const after = current() ? this.latestObservation(id) : undefined;
        // Equal timestamps can change the cached snapshot without advancing the sample.
        const observation = after && (!before || Date.parse(after.checkedAt) > Date.parse(before.checkedAt))
          ? after : undefined;
        if (flight.read && !flight.auto && observation && isSuccessfulQuotaRead(observation) &&
            this.lastEmittedSnapshot.get(id) !== observation) {
          this.emitPersisted(scope, scopeId, observation);
        }
        flight.completed = current();
        return { snapshot: this.get(scope, scopeId, bucket), observation: flight.completed ? observation : undefined };
      } finally {
        if (current()) this.flights.delete(id);
      }
    }) };
    this.flights.set(id, flight);
    return flight;
  }

  record(scope: Scope, scopeId: string, update: HarnessQuotaUpdate, options?: { forceEmit?: boolean }): UnifiedQuotaSnapshot | null {
    const updatedWindowBucket = updatedBucket(update);
    if (updatedWindowBucket != null && !isValidQuotaBucket(updatedWindowBucket)) return null;
    const report = sanitize({ ...update, scope, scopeId }, this.windowTimes);
    if (!report || !this.acceptsFingerprint(scope, scopeId, report.accountFingerprint) || !this.isAfterInvalidation(scope, scopeId, report)) return null;
    const { bucket } = report;
    const id = key(scope, scopeId, bucket);
    const previous = this.latestObservation(id);
    if (!canReplaceObservation(previous, report)) return this.get(scope, scopeId, bucket);
    const base = previous?.windows?.length ? previous : this.items.get(id);
    const snapshot = updatedWindowBucket !== undefined && base && base.accountFingerprint === report.accountFingerprint &&
      !base.errorKind && !base.stale
      ? mergeWindowUpdate(report, base, updatedWindowBucket, this.now(), this.windowTimes) : report;
    if (previous && isDeepStrictEqual(previous, snapshot)) {
      const emitted = this.lastEmittedSnapshot.get(id);
      if (options?.forceEmit && isSuccessfulQuotaRead(previous) &&
          (!emitted || Date.parse(previous.checkedAt) > Date.parse(emitted.checkedAt))) {
        return this.emitPersisted(scope, scopeId, previous);
      }
      return this.get(scope, scopeId, bucket);
    }
    this.setObservation(id, snapshot);
    if (previous && previous.checkedAt < snapshot.checkedAt && previous.accountFingerprint === snapshot.accountFingerprint &&
      isSuccessfulQuotaRead(previous) && isSuccessfulQuotaRead(snapshot)) this.emitTransitions(previous, snapshot);
    const { checkedAt: _checkedAt, ...payload } = snapshot;
    const { checkedAt: _previousCheckedAt, ...previousPayload } = previous ?? {};
    const payloadSame = isDeepStrictEqual(previousPayload, payload);
    const now = this.now();
    const checkedAtAdvanced = !previous || Date.parse(snapshot.checkedAt) > Date.parse(previous.checkedAt);
    const manualFreshEmit = Boolean(options?.forceEmit && checkedAtAdvanced && isSuccessfulQuotaRead(snapshot));
    const shouldEmit = !payloadSame || manualFreshEmit || now - (this.lastEmittedAt.get(id) ?? -Infinity) >= QUOTA_HEARTBEAT_MS;
    if (!shouldEmit) return this.get(scope, scopeId, bucket);
    return this.emitPersisted(scope, scopeId, snapshot);
  }

  private emitPersisted(scope: Scope, scopeId: string, snapshot: StoredQuotaSnapshot): UnifiedQuotaSnapshot {
    const { bucket } = snapshot;
    const id = key(scope, scopeId, bucket);
    void this.persist().catch(() => console.warn("[throne:quota] Failed to save the quota cache."));
    this.lastEmittedAt.set(id, this.now());
    this.lastEmittedSnapshot.set(id, snapshot);
    const projected = this.get(scope, scopeId, bucket)!;
    this.emit?.({ scope, scopeId, ...(bucket && { bucket }), snapshot: projected });
    return projected;
  }

  private emitTransitions(previous: StoredQuotaSnapshot, next: StoredQuotaSnapshot) {
    if (!this.onTransition) return;
    // A partial report retains other windows at their last measured times.
    const intervals = new Map<string, QuotaWindow[]>();
    for (const window of previous.windows ?? []) {
      const checkedAt = this.windowTimes.get(window) ?? previous.checkedAt;
      const windows = intervals.get(checkedAt) ?? [];
      windows.push(window);
      intervals.set(checkedAt, windows);
    }
    if (!intervals.size) this.onTransition(previous, next);
    for (const [checkedAt, windows] of intervals) this.onTransition({ ...previous, checkedAt, windows }, next);
  }

  private latestObservation(id: string): StoredQuotaSnapshot | undefined {
    return this.runtimeCooldowns.get(id) ?? this.items.get(id);
  }

  private setObservation(id: string, snapshot: StoredQuotaSnapshot): void {
    const previous = this.items.get(id);
    if (isRuntimeQuotaCooldown(snapshot) && previous && previous.accountFingerprint === snapshot.accountFingerprint && !previous.errorKind &&
      previous.windows?.some(window => isPeriodicQuotaWindow(window, previous.source))) {
      this.runtimeCooldowns.set(id, snapshot);
    } else {
      this.runtimeCooldowns.delete(id);
      this.items.set(id, snapshot);
    }
  }

  list({ scope }: { scope?: Scope } = {}): UnifiedQuotaSnapshot[] {
    return [...this.items.values()].filter(snapshot => !scope || snapshot.scope === scope)
      .flatMap(snapshot => this.get(snapshot.scope, snapshot.scopeId, snapshot.bucket) ?? []);
  }

  private acceptsFingerprint(scope: Scope, scopeId: string, observed?: string, expected?: string): boolean {
    const active = this.getActiveFingerprint(scope, scopeId);
    return (observed === undefined || isValidAccountFingerprint(observed)) &&
      (active === undefined || (active !== null && observed === active)) &&
      (expected === undefined || observed === expected);
  }

  getActiveFingerprint(scope: Scope, scopeId: string): string | null | undefined {
    return this.activeFingerprints.get(key(scope, scopeId));
  }

  isAfterInvalidation(scope: Scope, scopeId: string, sample: Pick<HarnessQuotaUpdate, "checkedAt" | "accountFingerprint">): boolean {
    const at = this.invalidatedAt.get(key(scope, scopeId));
    return sample.accountFingerprint !== undefined || at === undefined || Date.parse(sample.checkedAt) > at;
  }

  async setActiveFingerprint(scope: Scope, scopeId: string, fingerprint: string | null | undefined): Promise<void> {
    const id = key(scope, scopeId);
    const previous = this.activeFingerprints.get(id);
    if (previous === fingerprint) return;
    if (fingerprint === undefined) this.activeFingerprints.delete(id);
    else this.activeFingerprints.set(id, fingerprint);
    const outdated = [...this.items.values(), ...this.runtimeCooldowns.values()].some(snapshot =>
      snapshot.scope === scope && snapshot.scopeId === scopeId && snapshot.accountFingerprint !== fingerprint);
    if (previous !== undefined || outdated) await this.invalidateObservations(scope, scopeId);
  }

  get(scope: Scope, scopeId: string, bucket?: string, expectedFingerprint?: string): UnifiedQuotaSnapshot | null {
    const now = Date.now();
    const snapshot = this.getObservation(scope, scopeId, bucket, expectedFingerprint, now);
    return snapshot && projectQuotaSnapshot(snapshot, now);
  }

  getObservation(scope: Scope, scopeId: string, bucket?: string, expectedFingerprint?: string, now = Date.now()): UnifiedQuotaSnapshot | null {
    const id = key(scope, scopeId, bucket);
    const cooldown = this.runtimeCooldowns.get(id);
    const snapshot = cooldown && isActiveRuntimeQuotaCooldown(cooldown, now) ? cooldown : this.items.get(id);
    return snapshot && this.acceptsFingerprint(scope, scopeId, snapshot.accountFingerprint, expectedFingerprint) ? snapshot : null;
  }

  invalidate(scope: Scope, scopeId: string, bucket?: string, options?: {
    loggedOut?: boolean; forceEmit?: boolean; invalidatedAt?: number;
  }): Promise<void> {
    if (bucket === undefined) {
      const id = key(scope, scopeId);
      if (options?.loggedOut) this.activeFingerprints.set(id, null);
      else this.activeFingerprints.delete(id);
      const at = options?.invalidatedAt;
      if (at !== undefined && at > (this.invalidatedAt.get(id) ?? -Infinity)) {
        this.invalidatedAt.set(id, at);
        this.dirty = true;
      }
    }
    return this.invalidateObservations(scope, scopeId, bucket, options?.forceEmit);
  }

  private async invalidateObservations(scope: Scope, scopeId: string, bucket?: string, forceEmit = false): Promise<void> {
    this.onInvalidate?.(scope, scopeId, bucket);
    const id = key(scope, scopeId, bucket);
    const keys = new Set([id]);
    if (bucket === undefined) {
      for (const map of [this.items, this.runtimeCooldowns, this.flights, this.generations, this.lastEmittedAt, this.lastEmittedSnapshot])
        for (const candidate of map.keys()) if (candidate.startsWith(id + ":")) keys.add(candidate);
    }
    this.generations.set(id, ++this.generation);
    const cleared = new Set<string | undefined>();
    for (const candidate of keys) {
      if (candidate !== id) this.generations.delete(candidate);
      this.flights.delete(candidate);
      this.lastEmittedAt.delete(candidate);
      this.lastEmittedSnapshot.delete(candidate);
      const snapshot = this.latestObservation(candidate);
      if (snapshot) cleared.add(snapshot.bucket);
      this.runtimeCooldowns.delete(candidate);
      this.items.delete(candidate);
    }
    if (cleared.size) this.dirty = true;
    const saved = this.flushInvalidations();
    if (forceEmit) cleared.add(bucket);
    for (const clearedBucket of cleared)
      this.emit?.({ scope, scopeId, ...(clearedBucket && { bucket: clearedBucket }), snapshot: null });
    await saved;
  }

  async dispose(): Promise<void> {
    this.flights.clear();
    await this.writer.run(async () => {});
  }

  flushInvalidations(): Promise<void> | undefined {
    if (this.dirty) return this.persist(true);
  }

  private persist(onlyInvalidations = false): Promise<void> {
    return this.writer.run(async () => {
      if (onlyInvalidations && !this.dirty) return;
      const generation = this.generation;
      // Restore each scope's last successful observation before its temporary cooldown.
      await writeJsonAtomic(this.file, { version: 1,
        ...(this.invalidatedAt.size && { invalidatedAt: Object.fromEntries(this.invalidatedAt) }),
        items: [...this.items.values(), ...this.runtimeCooldowns.values()].map(({ message, planLabel, consoleUrl, balanceBreakdown, burnRate, windows, ...row }) => ({
          ...row,
          ...(windows && { windows: windows.map(window => {
            const { key, label, status, usedPercent, remaining, limit, unit, resetsAt, windowMinutes, bucket } = window;
            const observedAt = this.windowTimes.get(window);
            return { key, ...(isQuotaWindowShortLabel(label) && { label }), ...(status && { status }),
              usedPercent, remaining, limit, unit, resetsAt, windowMinutes, ...(bucket && { bucket }),
              ...(observedAt && observedAt !== row.checkedAt && { observedAt }) };
          }) }),
        })),
      }, { mode: 0o600 });
      if (generation === this.generation) this.dirty = false;
    });
  }
}

type QuotaRead = (current: () => boolean, generation: number) => Promise<HarnessQuotaUpdate | null>;
type QuotaReadResult = QuotaGetResult & { observation?: UnifiedQuotaSnapshot };
interface QuotaFlight {
  requests: number;
  started: boolean;
  completed?: boolean;
  auto?: boolean;
  observation?: HarnessQuotaUpdate;
  read?: QuotaRead;
  result: Promise<QuotaReadResult>;
  manualResult?: Promise<QuotaReadResult>;
}
