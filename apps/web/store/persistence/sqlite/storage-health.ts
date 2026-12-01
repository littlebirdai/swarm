import type { MemoryReason } from "./epoch-ownership";
import type { ConnectionState } from "./connection-machine";

export type CacheError = Exclude<MemoryReason, "opfs" | "panelNoOwner">;
export type JournalError =
  | "stalled"
  | "blocked"
  | "journalQuota"
  | "idbUnavailable";
type Health = {
  cacheError: CacheError | null;
  journalError: JournalError | null;
};

export function createStorageHealth(publish: (health: Health) => void) {
  let cacheError: Health["cacheError"] = null;
  let journalError: Health["journalError"] = null;
  let retryError: JournalError | null = null;
  let stalled = false;
  let blocked = false;
  const updateJournal = () => {
    const next = blocked ? "blocked" : stalled ? "stalled" : retryError;
    if (next === journalError) return;
    journalError = next;
    publish({ cacheError, journalError });
  };
  return {
    cache(state: ConnectionState) {
      const current = cacheError;
      if (state.kind === "ready" || state.kind === "signedOut")
        cacheError = null;
      if (state.kind === "memoryOnly")
        cacheError =
          state.reason === "opfs" || state.reason === "panelNoOwner"
            ? null
            : state.reason;
      if (cacheError !== current) publish({ cacheError, journalError });
    },
    journal(error: unknown | null) {
      retryError =
        error == null
          ? null
          : /QuotaExceededError|quota/i.test(String(error))
            ? "journalQuota"
            : "idbUnavailable";
      updateJournal();
    },
    stall(value: boolean) {
      stalled = value;
      updateJournal();
    },
    block(value: boolean) {
      blocked = value;
      updateJournal();
    },
  };
}

const listeners = new Set<(healthy: Health) => void>();
export const sqliteStorageHealth = createStorageHealth((health) => {
  for (const listener of listeners) listener(health);
});

export function subscribeSqliteStorageHealth(
  listener: (health: Health) => void,
) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
