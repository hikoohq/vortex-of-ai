import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import type { HarnessAdapterSummary, HarnessEntry } from "@hikoo-core/ai-weaver-ui/react";

export interface SharedHarnessesListResponse {
  harnesses?: HarnessEntry[];
  adapters?: HarnessAdapterSummary[];
}

export const MCP_PREVIEW_CONCURRENCY = 4;

const inFlightHarnessesListByBridge = new WeakMap<UiBridge, Promise<SharedHarnessesListResponse>>();

/**
 * Coalesces concurrent in-flight `harnesses.list({})` calls on the same bridge instance.
 * Clears immediately upon settlement so subsequent refreshes or change events always fetch fresh state.
 */
export function invokeSharedHarnessesList(bridge: UiBridge): Promise<SharedHarnessesListResponse> {
  const existing = inFlightHarnessesListByBridge.get(bridge);
  if (existing) return existing;
  const request = bridge.invoke<SharedHarnessesListResponse>("harnesses.list", {}).finally(() => {
    if (inFlightHarnessesListByBridge.get(bridge) === request) {
      inFlightHarnessesListByBridge.delete(bridge);
    }
  });
  inFlightHarnessesListByBridge.set(bridge, request);
  return request;
}

/**
 * Drops any in-flight shared `harnesses.list({})` entry for `bridge` so change events
 * (e.g. `harnesses.changed`, account logout, manual refresh) immediately issue a fresh query.
 */
export function invalidateSharedHarnessesList(bridge: UiBridge | null | undefined): void {
  if (!bridge) return;
  inFlightHarnessesListByBridge.delete(bridge);
}

export interface ConcurrencyLimiter {
  run<T>(task: () => Promise<T>, shouldRun?: () => boolean): Promise<PromiseSettledResult<T> | null>;
}

/**
 * Shared bounded-concurrency queue across overlapping refresh cycles on the same shell instance.
 * Pending items re-check `shouldRun` right upon acquiring a slot so superseded work is skipped
 * without issuing an RPC.
 */
export function createConcurrencyLimiter(concurrency: number): ConcurrencyLimiter {
  const limit = Math.max(1, Math.floor(concurrency));
  let active = 0;
  const waiters: Array<() => void> = [];

  const release = () => {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) next();
  };

  const acquire = async (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };

  return {
    async run<T>(task: () => Promise<T>, shouldRun?: () => boolean): Promise<PromiseSettledResult<T> | null> {
      if (shouldRun && !shouldRun()) return null;
      await acquire();
      if (shouldRun && !shouldRun()) {
        release();
        return null;
      }
      try {
        const value = await task();
        return { status: "fulfilled", value };
      } catch (reason) {
        return { status: "rejected", reason };
      } finally {
        release();
      }
    },
  };
}

/**
 * Executes async work over `items` with at most `concurrency` in-flight calls at once.
 * Checks `shouldContinue` before claiming each next item so superseded runs stop promptly.
 * When a shared `limiter` is provided, overlapping calls across refresh cycles share its slot pool.
 */
export async function mapWithConcurrencySettled<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldContinue?: () => boolean,
  limiter?: ConcurrencyLimiter,
): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = new Array(items.length);
  if (items.length === 0) return results;
  if (limiter) {
    await Promise.all(
      items.map(async (item, index) => {
        const settled = await limiter.run(() => worker(item, index), shouldContinue);
        if (settled) results[index] = settled;
      }),
    );
    return results;
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      if (shouldContinue && !shouldContinue()) return;
      const index = cursor++;
      if (index >= items.length) return;
      try {
        const value = await worker(items[index]!, index);
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
