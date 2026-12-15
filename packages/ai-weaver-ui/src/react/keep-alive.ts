import { useEffect } from "react";

export interface ViewKeepAliveSnapshot {
  readonly keepAlive: boolean;
  readonly reason?: string;
}

const counts = new Map<string, number>();
let total = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Subscriber errors must not break keep-alive reference counting.
    }
  }
}

/** Marks the current embedded view as holding unsaved or modal state that must not be reclaimed. */
export function acquireKeepViewAlive(reason = "busy"): () => void {
  const key = reason || "busy";
  const wasActive = total > 0;
  counts.set(key, (counts.get(key) ?? 0) + 1);
  total += 1;
  let released = false;
  if (!wasActive) notify();
  return () => {
    if (released) return;
    released = true;
    total = Math.max(0, total - 1);
    const next = (counts.get(key) ?? 1) - 1;
    if (next > 0) counts.set(key, next);
    else counts.delete(key);
    if (total === 0) notify();
  };
}

export function getKeepViewAliveSnapshot(): ViewKeepAliveSnapshot {
  if (total <= 0) return { keepAlive: false };
  const reason = counts.keys().next().value;
  return { keepAlive: true, reason };
}

export function subscribeKeepViewAlive(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Prevents idle reclamation of the enclosing embedded view while `active` is true. */
export function useKeepViewAlive(active: boolean, reason = "busy"): void {
  useEffect(() => {
    if (!active) return;
    return acquireKeepViewAlive(reason);
  }, [active, reason]);
}
