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
  const updateJournal = (next: JournalError | null) => {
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
      if (state.kind === "signedOut" && journalError === "stalled")
        updateJournal(null);
    },
    journal(error: unknown | null) {
      if (error == null) {
        if (journalError !== "blocked") updateJournal(null);
      } else {
        updateJournal(
          /QuotaExceededError|quota/i.test(String(error))
            ? "journalQuota"
            : "idbUnavailable",
        );
      }
    },
    stall(value: boolean) {
      if (value && journalError === null) updateJournal("stalled");
      if (!value && journalError === "stalled") updateJournal(null);
    },
    block(value: boolean) {
      if (value && journalError === null) updateJournal("blocked");
      if (!value && journalError === "blocked") updateJournal(null);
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
