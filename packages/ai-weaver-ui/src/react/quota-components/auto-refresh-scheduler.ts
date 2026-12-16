import {
  isPeriodicQuotaWindow,
  QUOTA_AUTO_REFRESH_OFFLINE_MS,
  QUOTA_AUTO_REFRESH_ONLINE_MS,
  type HarnessQuotaMode,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";

export type QuotaAutoRefreshTier = "offline" | "online";

export interface AutoQuotaRefreshTarget {
  /** Stable key, e.g. `${scope}:${id}` or `${scope}:${id}:${bucket}`. */
  key: string;
  /** Tiered cadence: "offline" (60s) | "online" (5m). */
  tier: QuotaAutoRefreshTier;
  /** Cached observation timestamp (ISO string or epoch ms); null/undefined means uncached. */
  checkedAt?: string | number | null;
  /** Optional periodic reset timestamp that wakes a refresh once elapsed. */
  resetsAt?: string | number | null;
  /** Whether automatic refresh is allowed for this target (defaults to true). */
  eligible?: boolean;
  /** Silent refresh callback; returns latest checkedAt or void. Errors are caught and backed off. */
  refresh: () => Promise<string | number | null | void>;
}

export interface AutoQuotaRefreshHandle {
  /** Resets timer cadence and clears local backoff after an explicit manual refresh. */
  markRefreshed: (key?: string, refreshedAtMs?: number) => void;
}

export interface AutoQuotaSchedulerOptions {
  maxConcurrency?: number;
  intervalsMs?: Partial<Record<QuotaAutoRefreshTier, number>>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface AutoQuotaScheduler extends AutoQuotaRefreshHandle {
  setActive: (active: boolean) => void;
  setTargets: (targets: readonly AutoQuotaRefreshTarget[]) => void;
  dispose: () => void;
}

const MIN_TIMER_DELAY_MS = 250;
const DEFAULT_MAX_CONCURRENCY = 3;
const INITIAL_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;

interface TargetRuntimeState {
  lastAttemptAtMs: number | null;
  lastRefreshAtMs: number | null;
  consecutiveFailures: number;
  backoffUntilMs: number;
}

function parseTimestampMs(value?: string | number | null): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function resolveHarnessAutoRefreshTier(
  adapter?: {
    supportsOfflineQuota?: boolean;
    quotaMode?: HarnessQuotaMode;
    capabilities?: { quotaMode?: HarnessQuotaMode };
  } | null,
): QuotaAutoRefreshTier | null {
  if (!adapter) return null;
  if (adapter.supportsOfflineQuota === false) return null;
  const mode = adapter.quotaMode ?? adapter.capabilities?.quotaMode;
  if (mode === "manual-online") return "online";
  if (mode === "offline") return "offline";
  return adapter.supportsOfflineQuota === true ? "offline" : null;
}

export interface AutoRefreshSnapshotLike {
  state?: string;
  source?: UnifiedQuotaSnapshot["source"];
  checkedAt?: string;
  resetsAt?: string;
  windows?: UnifiedQuotaSnapshot["windows"];
  rateLimited?: boolean;
  stale?: boolean;
  errorKind?: UnifiedQuotaSnapshot["errorKind"];
}

export function isFreshValidQuotaSnapshot(
  snapshot?: AutoRefreshSnapshotLike | null,
  prevCheckedAt?: string | number | null,
): boolean {
  if (!snapshot) return false;
  if (snapshot.stale === true) return false;
  if (snapshot.errorKind) return false;
  if (snapshot.state === "unsupported") return false;
  const nextMs = parseTimestampMs(snapshot.checkedAt);
  if (nextMs === null) return false;
  const prevMs = parseTimestampMs(prevCheckedAt);
  if (prevMs !== null && nextMs <= prevMs) return false;
  return true;
}

export function isSnapshotAutoRefreshSkippable(
  snapshot?: Pick<AutoRefreshSnapshotLike, "state" | "errorKind"> | null,
): boolean {
  if (!snapshot) return false;
  return (
    snapshot.state === "unsupported" ||
    snapshot.errorKind === "auth" ||
    snapshot.errorKind === "retired"
  );
}

/**
 * Extracts the earliest post-observation reset timestamp for periodic exhaustion
 * or runtime cooldown recovery so the scheduler wakes once after reset.
 */
export function resolveAutoRefreshResetsAt(
  snapshot?: AutoRefreshSnapshotLike | null,
): string | null {
  if (!snapshot || isSnapshotAutoRefreshSkippable(snapshot)) return null;
  const checkedAtMs = parseTimestampMs(snapshot.checkedAt);
  let earliestMs = Infinity;
  let earliestIso: string | null = null;

  const consider = (raw?: string) => {
    const ms = parseTimestampMs(raw);
    if (ms === null) return;
    if (checkedAtMs !== null && ms <= checkedAtMs) return;
    if (ms < earliestMs) {
      earliestMs = ms;
      earliestIso = raw!;
    }
  };

  if (
    snapshot.resetsAt &&
    (snapshot.state === "exhausted" ||
      snapshot.state === "low" ||
      snapshot.state === "rate_limited" ||
      snapshot.rateLimited === true)
  ) {
    consider(snapshot.resetsAt);
  }

  for (const win of snapshot.windows ?? []) {
    if (!win.resetsAt || !isPeriodicQuotaWindow(win, snapshot.source)) continue;
    const depleted =
      (typeof win.remaining === "number" && Number.isFinite(win.remaining) && win.remaining <= 0) ||
      (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent) && win.usedPercent >= 100);
    if (depleted || snapshot.state === "exhausted") {
      consider(win.resetsAt);
    }
  }

  return earliestIso;
}

export function createAutoQuotaScheduler(options: AutoQuotaSchedulerOptions = {}): AutoQuotaScheduler {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  const intervals: Record<QuotaAutoRefreshTier, number> = {
    offline: Math.max(1_000, options.intervalsMs?.offline ?? QUOTA_AUTO_REFRESH_OFFLINE_MS),
    online: Math.max(1_000, options.intervalsMs?.online ?? QUOTA_AUTO_REFRESH_ONLINE_MS),
  };
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));

  let active = false;
  let disposed = false;
  let targets: readonly AutoQuotaRefreshTarget[] = [];
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let scheduledKind: "immediate" | "future" | null = null;
  let scheduledDueMs: number | null = null;

  const inFlight = new Set<string>();
  const stateByKey = new Map<string, TargetRuntimeState>();

  const clearScheduledTimer = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
    scheduledKind = null;
    scheduledDueMs = null;
  };

  const getOrCreateState = (key: string): TargetRuntimeState => {
    let entry = stateByKey.get(key);
    if (!entry) {
      entry = {
        lastAttemptAtMs: null,
        lastRefreshAtMs: null,
        consecutiveFailures: 0,
        backoffUntilMs: 0,
      };
      stateByKey.set(key, entry);
    }
    return entry;
  };

  const computeDueAtMs = (target: AutoQuotaRefreshTarget): number => {
    const entry = stateByKey.get(target.key);
    const intervalMs = intervals[target.tier];
    const checkedAtMs = parseTimestampMs(target.checkedAt);
    const resetsAtMs = parseTimestampMs(target.resetsAt);

    let lastKnownMs: number | null = null;
    if (checkedAtMs !== null) lastKnownMs = checkedAtMs;
    if (entry?.lastAttemptAtMs !== null && entry?.lastAttemptAtMs !== undefined) {
      lastKnownMs = lastKnownMs === null ? entry.lastAttemptAtMs : Math.max(lastKnownMs, entry.lastAttemptAtMs);
    }
    if (entry?.lastRefreshAtMs !== null && entry?.lastRefreshAtMs !== undefined) {
      lastKnownMs = lastKnownMs === null ? entry.lastRefreshAtMs : Math.max(lastKnownMs, entry.lastRefreshAtMs);
    }

    let dueAtMs = lastKnownMs === null ? 0 : lastKnownMs + intervalMs;
    if (resetsAtMs !== null && (lastKnownMs === null || resetsAtMs > lastKnownMs) && resetsAtMs < dueAtMs) {
      dueAtMs = resetsAtMs;
    }
    if (entry && entry.backoffUntilMs > 0 && entry.backoffUntilMs > dueAtMs) {
      dueAtMs = entry.backoffUntilMs;
    }
    return dueAtMs;
  };

  const runTarget = (target: AutoQuotaRefreshTarget) => {
    const key = target.key;
    inFlight.add(key);

    let resultPromise: Promise<string | number | null | void>;
    try {
      resultPromise = Promise.resolve(target.refresh());
    } catch (err) {
      resultPromise = Promise.reject(err);
    }

    void resultPromise.then(
      (returned) => {
        inFlight.delete(key);
        if (disposed) return;
        const finishedAt = now();
        const entry = getOrCreateState(key);
        entry.lastAttemptAtMs = finishedAt;
        entry.consecutiveFailures = 0;
        entry.backoffUntilMs = 0;
        const returnedMs = parseTimestampMs(
          typeof returned === "string" || typeof returned === "number" ? returned : null,
        );
        if (returnedMs !== null) {
          entry.lastRefreshAtMs =
            entry.lastRefreshAtMs === null ? returnedMs : Math.max(entry.lastRefreshAtMs, returnedMs);
        }
        if (active) scheduleNext();
      },
      () => {
        inFlight.delete(key);
        if (disposed) return;
        const finishedAt = now();
        const entry = getOrCreateState(key);
        entry.lastAttemptAtMs = finishedAt;
        const attempt = entry.consecutiveFailures;
        entry.consecutiveFailures = attempt + 1;
        const backoffMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** attempt);
        entry.backoffUntilMs = finishedAt + backoffMs;
        if (active) scheduleNext();
      },
    );
  };

  const flushDue = () => {
    clearScheduledTimer();
    if (!active || disposed) return;

    const currentNow = now();
    const dueCandidates: Array<{ target: AutoQuotaRefreshTarget; dueAtMs: number; index: number }> = [];
    const seenKeys = new Set<string>();

    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index]!;
      if (target.eligible === false || !target.key || seenKeys.has(target.key) || inFlight.has(target.key)) {
        continue;
      }
      seenKeys.add(target.key);
      const dueAtMs = computeDueAtMs(target);
      if (dueAtMs <= currentNow) {
        dueCandidates.push({ target, dueAtMs, index });
      }
    }

    dueCandidates.sort((a, b) => a.dueAtMs - b.dueAtMs || a.index - b.index);

    for (const candidate of dueCandidates) {
      if (inFlight.size >= maxConcurrency) break;
      if (!active || disposed) break;
      runTarget(candidate.target);
    }

    if (active && !disposed) {
      scheduleNext();
    }
  };

  const scheduleNext = () => {
    if (!active || disposed) {
      clearScheduledTimer();
      return;
    }
    if (inFlight.size >= maxConcurrency) {
      clearScheduledTimer();
      return;
    }

    const currentNow = now();
    let earliestDueMs = Infinity;
    const seenKeys = new Set<string>();

    for (const target of targets) {
      if (target.eligible === false || !target.key || seenKeys.has(target.key) || inFlight.has(target.key)) {
        continue;
      }
      seenKeys.add(target.key);
      const dueAtMs = computeDueAtMs(target);
      if (dueAtMs < earliestDueMs) earliestDueMs = dueAtMs;
    }

    if (!Number.isFinite(earliestDueMs)) {
      clearScheduledTimer();
      return;
    }

    if (earliestDueMs <= currentNow) {
      if (timerId !== null && scheduledKind === "immediate") return;
      clearScheduledTimer();
      scheduledKind = "immediate";
      scheduledDueMs = 0;
      timerId = setTimer(flushDue, 0);
      return;
    }

    if (timerId !== null && scheduledKind === "future" && scheduledDueMs === earliestDueMs) {
      return;
    }
    clearScheduledTimer();
    scheduledKind = "future";
    scheduledDueMs = earliestDueMs;
    const delay = Math.max(MIN_TIMER_DELAY_MS, earliestDueMs - currentNow);
    timerId = setTimer(flushDue, delay);
  };

  return {
    setActive(nextActive: boolean) {
      if (disposed) return;
      if (nextActive === active) return;
      active = nextActive;
      if (!active) {
        clearScheduledTimer();
      } else {
        scheduleNext();
      }
    },
    setTargets(nextTargets: readonly AutoQuotaRefreshTarget[]) {
      if (disposed) return;
      targets = nextTargets;
      if (active) scheduleNext();
    },
    markRefreshed(key?: string, refreshedAtMs?: number) {
      if (disposed) return;
      const ts = refreshedAtMs !== undefined && Number.isFinite(refreshedAtMs) ? refreshedAtMs : now();
      if (key) {
        const entry = getOrCreateState(key);
        entry.lastAttemptAtMs = ts;
        entry.lastRefreshAtMs = ts;
        entry.consecutiveFailures = 0;
        entry.backoffUntilMs = 0;
      } else {
        const keys = new Set<string>(stateByKey.keys());
        for (const target of targets) {
          if (target.key) keys.add(target.key);
        }
        for (const k of keys) {
          const entry = getOrCreateState(k);
          entry.lastAttemptAtMs = ts;
          entry.lastRefreshAtMs = ts;
          entry.consecutiveFailures = 0;
          entry.backoffUntilMs = 0;
        }
      }
      if (active) scheduleNext();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      clearScheduledTimer();
      inFlight.clear();
      stateByKey.clear();
      targets = [];
    },
  };
}
