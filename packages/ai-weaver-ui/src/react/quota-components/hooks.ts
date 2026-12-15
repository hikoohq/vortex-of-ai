import { useEffect, useState } from "react";

const LOCAL_CLOCK_TICK_MS = 30_000;
const MAX_EXPIRY_TIMER_MS = 24 * 60 * 60 * 1000;

/**
 * Lightweight 30s local clock hook for live quota countdowns and freshness labels.
 * Zero timers run when `enabled` is false.
 */
export function useQuotaLocalClock(enabled: boolean): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setTick((n) => n + 1), LOCAL_CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [enabled]);
  return Date.now();
}

/**
 * Schedules a single exact wake-up just after the earliest window/cooldown expiry
 * (within 24h) so expired windows flip cleanly without waiting for the next 30s tick.
 */
export function useQuotaExpiryWakeup(expiryMs: number | null): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (expiryMs === null) return;
    const delay = Math.max(0, expiryMs - Date.now()) + 50;
    if (delay > MAX_EXPIRY_TIMER_MS + 1_000) return;
    const timer = setTimeout(() => setTick((n) => n + 1), delay);
    return () => clearTimeout(timer);
  }, [expiryMs, tick]);
  return tick;
}
