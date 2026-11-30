import Dexie from "dexie";
import type { PendingEntry } from "@platform/engine";
import { DOCS_SHOTS } from "../../lib/docsShots/flag";
import { recordCacheEvent } from "../cache-events";
import type { OutboxRow } from "./outbox-row";
import { SYSTEM_TABLES } from "./schema";
import { storageTimings } from "./storage-timings";

export const JOURNAL_DB_NAME = "codecast-durable-v1";
export const JOURNAL_DB_VERSION = 1;
const LEGACY_STORE_DB_NAME = "codecast-store";
const LEGACY_STORE_DELETE_LOCK = `${JOURNAL_DB_NAME}:legacy-store-delete`;

// Docs shots (lib/docsShots) render a fixture world and keep nothing.
export let PERSISTENCE_AVAILABLE = typeof window !== "undefined" && !DOCS_SHOTS;

type LegacyDeleteLock = {
  request<T>(
    name: string,
    options: { mode: "exclusive" },
    cb: () => Promise<T> | T,
  ): Promise<T>;
};

function isWarmSpareWindow(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    (window as { __CODECAST_ELECTRON__?: { isWarmSpare?: boolean } })
      .__CODECAST_ELECTRON__?.isWarmSpare,
  );
}

class CacheDB extends Dexie {
  meta!: Dexie.Table<{ key: string; value: any }, string>;
  pendingEntries!: Dexie.Table<
    { key: string; accountId: string; value: PendingEntry },
    string
  >;
  dispatchOutbox!: Dexie.Table<OutboxRow, string>;

  constructor() {
    super(JOURNAL_DB_NAME);
    this.version(JOURNAL_DB_VERSION).stores(SYSTEM_TABLES);
  }

  async deleteLegacyStoreOnce(
    idb?: unknown,
    locks?: LegacyDeleteLock | null,
  ): Promise<void> {
    const target =
      (idb as
        | {
            deleteDatabase?: (name: string) => unknown;
            databases?: () => Promise<Array<{ name?: string }>>;
          }
        | undefined) ??
      ((this as any)._deps?.indexedDB as
        | {
            deleteDatabase?: (name: string) => unknown;
            databases?: () => Promise<Array<{ name?: string }>>;
          }
        | undefined) ??
      (typeof indexedDB !== "undefined" ? indexedDB : undefined);
    if (!target || typeof target.deleteDatabase !== "function") return;
    const hasLegacyStore = async (): Promise<boolean> => {
      if (typeof target.databases !== "function") return true;
      const dbs = await target.databases();
      return dbs.some((entry) => entry.name === LEGACY_STORE_DB_NAME);
    };
    try {
      if (!(await hasLegacyStore())) return;
    } catch {
      return;
    }
    const run = async () => {
      if (!(await hasLegacyStore())) return;
      await new Promise<void>((resolve) => {
        try {
          const req = target.deleteDatabase!(LEGACY_STORE_DB_NAME) as
            | {
                onsuccess?: (() => void) | null;
                onerror?: (() => void) | null;
                onblocked?: (() => void) | null;
              }
            | undefined;
          if (!req || typeof req !== "object") {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          req.onsuccess = finish;
          req.onerror = finish;
          req.onblocked = finish;
        } catch {
          resolve();
        }
      });
    };
    const lockManager =
      locks !== undefined
        ? locks
        : typeof navigator !== "undefined" && navigator.locks
          ? (navigator.locks as unknown as LegacyDeleteLock)
          : null;
    try {
      if (lockManager && typeof lockManager.request === "function") {
        await lockManager.request(
          LEGACY_STORE_DELETE_LOCK,
          { mode: "exclusive" },
          run,
        );
      } else {
        await run();
      }
    } catch {}
  }
}

export const db = new CacheDB();
db.use({
  stack: "dbcore",
  create(core) {
    return {
      table(name) {
        const table = core.table(name);
        return {
          ...table,
          mutate(request) {
            const started = performance.now();
            try {
              return table.mutate(request);
            } finally {
              storageTimings.recordWrite(
                request.type,
                performance.now() - started,
              );
            }
          },
        };
      },
    };
  },
});

// A schema upgrade needs every other Codecast tab on this origin to release
// its connection; a tab that is mid-hydration for a few seconds holds the
// upgrader, and every outbox write in THIS tab queues behind the blocked open
// ("durable enqueue still uncommitted"). Dexie's own warning reads as noise —
// name the cause so the fix (close/reload other tabs) is obvious. The store
// hears about it too: of every way a durable write can stall, this is the one
// the user can end themselves, so the storage banner names it instead of
// reporting a generic slowdown.
let upgradeBlockedListener: ((blocked: boolean) => void) | null = null;
// Event bookkeeping for the hooks below: a close this window caused, whether
// it has read a populated cache, and whether its own purge is running.
let closeExpected: "purge" | "versionchange" | null = null;
let cacheServed = false;
let purgeInProgress = false;
export function setUpgradeBlockedListener(
  fn: ((blocked: boolean) => void) | null,
) {
  upgradeBlockedListener = fn;
}
let dbEventsAttached = false;
function attachDbEvents(): void {
  if (!PERSISTENCE_AVAILABLE || dbEventsAttached) return;
  dbEventsAttached = true;
  db.on("blocked", (ev: any) => {
    console.warn(
      `[idbCache] ${JOURNAL_DB_NAME} upgrade to schema v${JOURNAL_DB_VERSION} is blocked by another Codecast tab still on schema v${Math.ceil((ev?.oldVersion ?? 0) / 10)} — close or reload other tabs`,
    );
    upgradeBlockedListener?.(true);
  });
  // "ready" fires once the open (and so the upgrade) went through; sticky so
  // it also fires for a reopen after a versionchange close.
  db.on(
    "ready",
    () => {
      upgradeBlockedListener?.(false);
      if (PERSISTENCE_AVAILABLE && !isWarmSpareWindow()) {
        queueMicrotask(() => {
          void db.deleteLegacyStoreOnce();
        });
      }
    },
    true,
  );
  // The other side (this tab is the holder) is Dexie's default versionchange
  // handler: it closes with auto-reopen so the upgrader can proceed.

  // What happens to the database underneath this window, recorded so a lost
  // or purged cache leaves a trace (store/cache-events.ts). Dexie fires
  // `close` for every close, its own included, so the closes this window
  // expects (a purge, a versionchange) are named and the rest are the
  // browser force-closing the store.
  db.on("versionchange", (ev: any) => {
    closeExpected = "versionchange";
    recordCacheEvent("db-versionchange", {
      oldVersion: ev?.oldVersion ?? null,
      newVersion: ev?.newVersion ?? null,
    });
  });
  db.on("close", () => {
    const expected = closeExpected;
    closeExpected = null;
    if (expected) return;
    recordCacheEvent("db-closed", { servedCache: cacheServed });
  });
  // A database created from nothing. At first boot that is ordinary; after
  // this window already read a populated cache, and outside its own purge,
  // the store was lost under a running window.
  db.on("populate", () => {
    // The purge's own reopen is covered by its "purge" event. A first boot
    // and a store lost before boot look the same here, so only a loss under
    // a window that was already reading the cache is reported.
    if (purgeInProgress) return;
    recordCacheEvent(
      "db-created",
      { servedCache: cacheServed },
      { report: cacheServed },
    );
  });
}
attachDbEvents();

const testReopenListeners: Array<() => void> = [];

export function registerTestReopen(fn: () => void): void {
  testReopenListeners.push(fn);
}

export function bindWindowFlush(flush: () => void): () => void {
  let boundWindow: Window | null = null;
  const onVisibilityChange = () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    )
      flush();
  };
  const detach = () => {
    if (boundWindow && typeof boundWindow.removeEventListener === "function") {
      boundWindow.removeEventListener("pagehide", flush);
      boundWindow.removeEventListener("visibilitychange", onVisibilityChange);
    }
    boundWindow = null;
  };
  const rebind = () => {
    detach();
    if (
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    boundWindow = window;
    window.addEventListener("pagehide", flush);
    window.addEventListener("visibilitychange", onVisibilityChange);
  };
  rebind();
  registerTestReopen(rebind);
  return () => {
    detach();
    const index = testReopenListeners.indexOf(rebind);
    if (index >= 0) testReopenListeners.splice(index, 1);
  };
}

// Test hook: Dexie copies the IndexedDB API into the instance at construction
// and remembers a failed open, so a test running after another file already
// touched the singleton (no IndexedDB in the process then) must hand the
// instance fake-indexeddb and reopen it.
export function _refreshPersistenceAvailableForTests(): void {
  PERSISTENCE_AVAILABLE = typeof window !== "undefined" && !DOCS_SHOTS;
}

export async function _reopenForTests(deps: {
  indexedDB: unknown;
  IDBKeyRange: unknown;
}): Promise<unknown> {
  PERSISTENCE_AVAILABLE = typeof window !== "undefined" && !DOCS_SHOTS;
  attachDbEvents();
  closeExpected = null;
  cacheServed = false;
  purgeInProgress = false;
  for (const listener of testReopenListeners) listener();
  Object.assign((db as any)._deps, deps);
  db.close();
  const opened = await db.open();
  await db.deleteLegacyStoreOnce(deps.indexedDB);
  return opened;
}

export function markCacheServed() {
  cacheServed = true;
}

export function setPurgeInProgress(inProgress: boolean) {
  purgeInProgress = inProgress;
}

export function deleteCacheDatabase() {
  closeExpected = "purge";
  return db.delete();
}

export function reopenAfterPurge() {
  closeExpected = null;
  // Dexie 4 does NOT reopen on its own after delete(): every later access
  // throws DatabaseClosedError. A signed-out page navigates away, but a
  // window that purged on an account boundary keeps running for the next
  // account, so reopen (an empty database with the current schema) now.
  return db.open().catch((error) =>
    recordCacheEvent("db-open-failed", {
      step: "reopen-after-purge",
      error: String(error),
    }),
  );
}
