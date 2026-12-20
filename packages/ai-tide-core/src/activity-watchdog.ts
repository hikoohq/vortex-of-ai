export const DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS = 900_000;

export interface ActivityWatchdog {
  touch(): void;
  clear(): void;
  readonly timedOut: boolean;
}

export function createActivityWatchdog(idleTimeoutMs: number, onTimeout: () => void): ActivityWatchdog {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    timer = setTimeout(() => {
      timer = undefined;
      timedOut = true;
      onTimeout();
    }, idleTimeoutMs);
    timer.unref();
  };
  if (idleTimeoutMs > 0) arm();
  return {
    touch() {
      if (!timer) return;
      clear();
      arm();
    },
    clear,
    get timedOut() { return timedOut; },
  };
}
