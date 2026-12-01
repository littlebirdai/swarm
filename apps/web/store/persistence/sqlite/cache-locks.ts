import type { LockAdapter } from "./protocol";

export const CACHE_OWNER_LOCK = "codecast-cache-owner";
export const OWNER_READ_TIMEOUT_MS = 2500;
export const QUIESCE_TIMEOUT_MS = 2500;
export const FALLBACK_TIMEOUT_MS = 2500;
export const COPY_TIMEOUT_MS = 5000;

export type LockLease = {
  release(): void;
  lost: Promise<void>;
};

export function acquireCacheLock(
  locks: LockAdapter,
  name: string,
  parent: AbortSignal,
  options?: { mode?: "shared"; deadline?: { ms: number; error: Error } },
): Promise<LockLease> {
  const held = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<LockLease>();
  const lost = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  if (signal.aborted) return Promise.reject(signal.reason);
  const abort = () => grant.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const limit = options?.deadline;
  const timer =
    limit && setTimeout(() => deadline.abort(limit.error), limit.ms);
  const stopWaiting = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  };
  void Promise.resolve()
    .then(() => {
      signal.throwIfAborted();
      return locks.request(
        name,
        signal,
        () => {
          if (signal.aborted) return;
          stopWaiting();
          grant.resolve({ release: () => held.resolve(), lost: lost.promise });
          return held.promise;
        },
        options?.mode,
      );
    })
    .then(() => {
      grant.reject(
        signal.reason ?? new Error("SQLite lock ended before grant"),
      );
    }, grant.reject)
    .finally(() => {
      stopWaiting();
      lost.resolve();
    });
  return grant.promise.finally(stopWaiting);
}

export async function within<T>(
  parent: AbortSignal,
  timeoutMs: number,
  timeout: Error,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  signal.throwIfAborted();
  const stop = Promise.withResolvers<never>();
  const abort = () => stop.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => deadline.abort(timeout), timeoutMs);
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return run(signal);
      }),
      stop.promise,
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
