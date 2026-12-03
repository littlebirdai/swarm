import { useSyncExternalStore } from "react";

import { getClientHooksRuntime } from "./runtime";

type Clock = {
  now: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  deferred: (() => void) | null;
};

const DEFER_MIN_INTERVAL_MS = 10_000;
const TICK_MAX_DEFER_MS = 3_000;
const _clocks = new Map<number, Clock>();

function clockFor(intervalMs: number): Clock {
  let c = _clocks.get(intervalMs);
  if (!c) {
    c = { now: Date.now(), listeners: new Set(), timer: null, deferred: null };
    _clocks.set(intervalMs, c);
  }
  return c;
}

export function subscribeCoarseTick(
  intervalMs: number,
  listener: () => void,
): () => void {
  const c = clockFor(intervalMs);
  c.listeners.add(listener);
  if (c.timer === null) {
    const tick = () => {
      c.deferred = null;
      c.now = Date.now();
      c.listeners.forEach((l) => l());
    };
    c.timer = setInterval(() => {
      if (intervalMs < DEFER_MIN_INTERVAL_MS) tick();
      else if (!c.deferred) {
        let ran = false;
        const cancel = getClientHooksRuntime().whenInputQuiet(() => {
          ran = true;
          tick();
        }, TICK_MAX_DEFER_MS);
        if (!ran) c.deferred = cancel;
      }
    }, intervalMs);
  }
  return () => {
    c.listeners.delete(listener);
    if (c.listeners.size === 0 && c.timer !== null) {
      clearInterval(c.timer);
      c.timer = null;
      c.deferred?.();
      c.deferred = null;
    }
  };
}

export function tickCoarseClocks(): void {
  const now = Date.now();
  for (const c of _clocks.values()) {
    if (c.timer === null) continue;
    c.now = now;
    c.listeners.forEach((l) => l());
  }
}

export function useCoarseNow(intervalMs: number): number {
  const c = clockFor(intervalMs);
  if (c.timer === null) c.now = Date.now();
  return useSyncExternalStore(
    (notify) => subscribeCoarseTick(intervalMs, notify),
    () => c.now,
    () => c.now,
  );
}
