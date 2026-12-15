import { join } from "node:path";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  busy, canKeepQuotaLowState, classifyQuotaState, isPeriodicQuotaWindow, isRuntimeQuotaCooldown,
  isValidAccountFingerprint, isValidQuotaBucket, projectQuotaSnapshot, quotaScopeKey, runtimeQuotaCooldownEndsAt,
  type HarnessQuotaUpdate, type QuotaChangedEvent, type QuotaGetResult, type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { readJsonFile, redactLogText, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";

const MANUAL_COOLDOWN_MS = 10 * 60_000;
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
  models: z.array(label).max(32).optional(), windowMinutes: z.number().positive().optional() });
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
  cooldownUntil: timestamp.optional(),
  paidCreditsFallback: z.boolean().optional(),
  accountFingerprint: z.string().refine(isValidAccountFingerprint).optional(),
  burnRate: z.object({ windowKey: windowKey.optional(), percentPerHour: z.number().positive(),
    projectedExhaustedAt: timestamp.optional(), confidence: z.enum(["medium", "high"]) }).optional(),
  balanceBreakdown: z.array(z.object({ label, amount: z.number(), unit,
    kind: z.enum(["cash", "grant", "credits", "key-limit", "account-credits"]).optional() })).max(8).optional(),
});
const cacheSchema = z.object({ version: z.literal(1), items: z.array(z.unknown()) });
const key = (scope: Scope, scopeId: string, bucket?: string) => quotaScopeKey({ scope, id: scopeId, bucket });

function sanitize(input: unknown) {
  const parsed = snapshotSchema.safeParse(input);
  if (!parsed.success) return null;
  const { state, message, windows, ...snapshot } = parsed.data;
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

export class QuotaStore {
  private readonly file: string;
  private readonly legacyFile: string;
  private readonly writer = new SerialQueue();
  private readonly items = new Map<string, StoredQuotaSnapshot>();
  private readonly runtimeCooldowns = new Map<string, StoredQuotaSnapshot>();
  private readonly flights = new Map<string, QuotaFlight>();
  private readonly generations = new Map<string, number>();
  private readonly cooldowns = new Map<string, string>();
  private readonly lastEmittedAt = new Map<string, number>();
  private readonly activeFingerprints = new Map<string, string | null>();
  private generation = 0;

  constructor(
    home: string, privateRoot: string, private readonly emit?: (event: QuotaChangedEvent) => void,
    private readonly now = () => Date.now(),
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
    for (const value of cache.data.items) {
      const snapshot = sanitize(value);
      if (!snapshot) continue;
      delete snapshot.message;
      const id = key(snapshot.scope, snapshot.scopeId, snapshot.bucket);
      if (snapshot.cooldownUntil && Date.parse(snapshot.cooldownUntil) > Date.now()) this.cooldowns.set(id, snapshot.cooldownUntil);
      const previous = this.latestObservation(id);
      if (!previous || Date.parse(previous.checkedAt) <= Date.parse(snapshot.checkedAt)) {
        this.setObservation(id, snapshot);
        this.lastEmittedAt.set(id, Date.parse(snapshot.checkedAt));
      }
    }
    if (!file) await this.persist();
  }

  observe(scope: Scope, scopeId: string, update: HarnessQuotaUpdate): void {
    const { bucket } = update;
    if (bucket !== undefined && !isValidQuotaBucket(bucket)) return;
    if (!this.acceptsFingerprint(scope, scopeId, update.accountFingerprint)) return;
    const id = key(scope, scopeId, bucket), pending = this.flights.get(id);
    if (pending?.started) {
      this.record(scope, scopeId, update);
      return;
    }
    const flight = pending ?? this.schedule(scope, scopeId, bucket);
    if (!flight.observation || Date.parse(update.checkedAt) >= Date.parse(flight.observation.checkedAt)) flight.observation = update;
  }

  refresh(scope: Scope, scopeId: string, read: QuotaRead, bucket?: string): Promise<QuotaGetResult> {
    const id = key(scope, scopeId, bucket);
    if (Date.parse(this.cooldowns.get(id) ?? "") > Date.now()) return Promise.resolve({ snapshot: this.get(scope, scopeId, bucket) });
    this.cooldowns.delete(id);
    const flight = this.flights.get(id) ?? this.schedule(scope, scopeId, bucket);
    if (flight.requests >= 16) throw busy("此账号的额度刷新请求过多，请稍后再试。");
    flight.requests++;
    flight.read ??= read;
    return flight.result;
  }

  private schedule(scope: Scope, scopeId: string, bucket?: string): QuotaFlight {
    const id = key(scope, scopeId, bucket);
    const current = () => this.flights.get(id) === flight;
    const flight: QuotaFlight = { started: false, requests: 0, result: Promise.resolve().then(async () => {
      try {
        flight.started = true;
        if (current() && flight.observation) this.record(scope, scopeId, flight.observation);
        if (current() && flight.read) {
          const before = this.latestObservation(id);
          const update = await flight.read(current, this.generations.get(id) ?? this.generations.get(key(scope, scopeId)) ?? 0);
          if (update && current() && this.acceptsFingerprint(scope, scopeId, update.accountFingerprint)) {
            const { bucket: _reportedBucket, ...report } = update;
            const until = Date.parse(report.cooldownUntil ?? "");
            const now = Date.now();
            if (until > now) this.cooldowns.set(id, new Date(Math.min(until, now + MANUAL_COOLDOWN_MS)).toISOString());
            if (this.latestObservation(id) === before)
              this.record(scope, scopeId, { ...report, ...(bucket && { bucket }) }, until <= now || !Number.isFinite(until));
            if (until > now) await this.persist().catch(() => console.warn("[throne:quota] Failed to save the quota cooldown."));
          }
        }
        return { snapshot: this.get(scope, scopeId, bucket) };
      } finally {
        if (current()) this.flights.delete(id);
      }
    }) };
    this.flights.set(id, flight);
    return flight;
  }

  record(scope: Scope, scopeId: string, update: HarnessQuotaUpdate, save = true): UnifiedQuotaSnapshot | null {
    const snapshot = sanitize({ ...update, scope, scopeId });
    if (!snapshot || !this.acceptsFingerprint(scope, scopeId, snapshot.accountFingerprint)) return null;
    const { bucket } = snapshot;
    const id = key(scope, scopeId, bucket);
    const previous = this.latestObservation(id);
    if (previous && (Date.parse(previous.checkedAt) > Date.parse(snapshot.checkedAt) || isDeepStrictEqual(previous, snapshot)))
      return this.get(scope, scopeId, bucket);
    const { checkedAt: _checkedAt, ...payload } = snapshot;
    const { checkedAt: _previousCheckedAt, ...previousPayload } = previous ?? {};
    const payloadSame = isDeepStrictEqual(previousPayload, payload);
    this.setObservation(id, snapshot);
    const now = this.now();
    const shouldEmit = !payloadSame || now - (this.lastEmittedAt.get(id) ?? -Infinity) >= QUOTA_HEARTBEAT_MS;
    if (!shouldEmit) return this.get(scope, scopeId, bucket);
    if (save) void this.persist().catch(() => console.warn("[throne:quota] Failed to save the quota cache."));
    this.lastEmittedAt.set(id, now);
    const projected = this.get(scope, scopeId, bucket)!;
    this.emit?.({ scope, scopeId, ...(bucket && { bucket }), snapshot: projected });
    return projected;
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
    const active = this.activeFingerprints.get(key(scope, scopeId));
    return (observed === undefined || isValidAccountFingerprint(observed)) &&
      (active === undefined || (active !== null && observed === active)) &&
      (expected === undefined || observed === expected);
  }

  async setActiveFingerprint(scope: Scope, scopeId: string, fingerprint: string | null): Promise<void> {
    const id = key(scope, scopeId);
    const previous = this.activeFingerprints.get(id);
    if (previous === fingerprint) return;
    this.activeFingerprints.set(id, fingerprint);
    const outdated = [...this.items.values(), ...this.runtimeCooldowns.values()].some(snapshot =>
      snapshot.scope === scope && snapshot.scopeId === scopeId && snapshot.accountFingerprint !== fingerprint);
    if (previous !== undefined || outdated) await this.invalidateObservations(scope, scopeId);
  }

  get(scope: Scope, scopeId: string, bucket?: string, expectedFingerprint?: string): UnifiedQuotaSnapshot | null {
    const id = key(scope, scopeId, bucket);
    const now = Date.now(), until = this.cooldowns.get(id);
    const cooldown = this.runtimeCooldowns.get(id);
    const snapshot = cooldown && runtimeQuotaCooldownEndsAt(cooldown) > now ? cooldown : this.items.get(id);
    if (!snapshot || !this.acceptsFingerprint(scope, scopeId, snapshot.accountFingerprint, expectedFingerprint)) return null;
    const { cooldownUntil, ...value } = projectQuotaSnapshot(snapshot, now);
    return until && Date.parse(until) > now ? { ...value, cooldownUntil: until } : value;
  }

  invalidate(scope: Scope, scopeId: string, bucket?: string): Promise<void> {
    if (bucket === undefined) this.activeFingerprints.delete(key(scope, scopeId));
    return this.invalidateObservations(scope, scopeId, bucket);
  }

  private async invalidateObservations(scope: Scope, scopeId: string, bucket?: string): Promise<void> {
    const id = key(scope, scopeId, bucket);
    const keys = new Set([id]);
    if (bucket === undefined) {
      for (const map of [this.items, this.runtimeCooldowns, this.flights, this.cooldowns, this.generations, this.lastEmittedAt])
        for (const candidate of map.keys()) if (candidate.startsWith(id + ":")) keys.add(candidate);
    }
    this.generations.set(id, ++this.generation);
    let changed = false;
    for (const candidate of keys) {
      if (candidate !== id) this.generations.delete(candidate);
      this.flights.delete(candidate);
      this.lastEmittedAt.delete(candidate);
      const runtime = this.runtimeCooldowns.delete(candidate);
      const cooled = this.cooldowns.delete(candidate);
      changed = this.items.delete(candidate) || runtime || cooled || changed;
    }
    if (changed) await this.persist();
  }

  async dispose(): Promise<void> {
    this.flights.clear();
    await this.writer.run(async () => {});
  }

  private persist(): Promise<void> {
    // Restore each scope's last successful observation before its temporary cooldown.
    return this.writer.run(() => writeJsonAtomic(this.file, { version: 1,
      items: [...this.items.values(), ...this.runtimeCooldowns.values()].map(({ message, planLabel, consoleUrl, balanceBreakdown, burnRate, windows, cooldownUntil, ...row }) => ({
        ...row, cooldownUntil: this.cooldowns.get(key(row.scope, row.scopeId, row.bucket)),
        ...(windows && { windows: windows.map(({ key, usedPercent, remaining, limit, unit, resetsAt, windowMinutes }) =>
          ({ key, usedPercent, remaining, limit, unit, resetsAt, windowMinutes })) }),
      })),
    }, { mode: 0o600 }));
  }
}

type QuotaRead = (current: () => boolean, generation: number) => Promise<HarnessQuotaUpdate | null>;
interface QuotaFlight {
  requests: number;
  started: boolean;
  observation?: HarnessQuotaUpdate;
  read?: QuotaRead;
  result: Promise<QuotaGetResult>;
}
