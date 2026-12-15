/** Resolves or rejects like `work`, or rejects with `onTimeout()` once `timeoutMs` passes first. */
export function settleWithin<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    timer.unref?.();
  });
  // A failure that arrives after the deadline (e.g. the aborted load of a disposed view) is expected.
  work.catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
