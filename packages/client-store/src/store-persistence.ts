import type { OutboxEntry, PendingEntry } from "@platform/engine";
import type { Patch } from "mutative";
import type { CacheEpoch } from "@codecast/persistence/sqlite/cache-epoch";
import type { CacheStorage } from "./persistence/cache-storage";
import type { ScopeRecords } from "./scope-commit";
import type { ScopeReplicaDisk } from "./scope-replica-hydrate";

export type CacheError =
  | "ownerBusy"
  | "idbUnavailable"
  | "idbBlocked"
  | "epochStore"
  | "schemaNewer"
  | "opfsQuota"
  | "rotationLimit";

export type JournalError =
  | "stalled"
  | "blocked"
  | "journalQuota"
  | "idbUnavailable";

export type PersistenceAccount = {
  current(): string | null;
  epoch(): number;
};

export type PatchWriter = (
  patches: Patch[],
  state: object,
) => void | Promise<void>;

export type StorePersistenceAdapter = {
  available(): boolean;
  schemaVersion(): number;
  cacheStorage(): CacheStorage;
  account(): PersistenceAccount;
  loadScopeRecords(fence: () => boolean): Promise<ScopeRecords>;
  loadScopeReplica(fence: () => boolean): Promise<ScopeReplicaDisk>;
  loadOutboxStrict(): Promise<OutboxEntry[]>;
  setUpgradeBlockedListener(fn: ((blocked: boolean) => void) | null): void;
  createFollowerWriter(getState: () => object): PatchWriter;
  storageStalled(stalled: boolean): void;
  storageBlocked(blocked: boolean): void;
  sqliteReadyEpoch(): CacheEpoch | null;
  sqlitePruneIncludeLocks(
    candidates: Readonly<Record<string, PendingEntry>>,
    stillOrphaned: (key: string) => boolean,
  ): Promise<string[]>;
  sqliteInboxBootDetached(): void;
  sqliteInboxBootResumed(): boolean;
  sqliteAfterDetach(): Promise<void> | undefined;
  sqliteBackCursor(): void;
  sqliteAdoptCursor(source: "feed" | "replica"): void;
  sqliteInvalidateCursor(): void;
  cursorCollections(): readonly string[];
  readCachedDocDetails(): Promise<Array<{ _id: string; workspace?: string }>>;
  readCachedDocDetailIds(): Promise<string[]>;
  persistedDocDetailWorkspace(id: string): string | undefined;
  compactPersistedDocDetails(ids: readonly string[]): void;
  pruneCachedDocDetails(
    current: () => boolean,
    protect: () => (id: string) => boolean,
  ): Promise<void>;
};

const HEADLESS_CACHE_STORAGE: CacheStorage = {
  loadCache: async () => null,
  loadPaintCache: async () => null,
  setHydrating: () => {},
  writePatches: () => {},
  flushPersistence: async () => {},
  deleteConversationMessages: async () => {},
  loadConversationMessages: async () => null,
  writeConversationMessages: () => {},
  writeConversationUserMessages: () => {},
  enqueueDispatch: () => {},
  removeDispatch: () => {},
  loadOutbox: async () => [],
  outboxAccountId: () => null,
  persistPendingMessageChanges: () => {},
  purgeLocalCache: async () => {},
};

const HEADLESS_ACCOUNT: PersistenceAccount = {
  current: () => null,
  epoch: () => 0,
};

export const HEADLESS_STORE_PERSISTENCE: StorePersistenceAdapter = {
  available: () => false,
  schemaVersion: () => 0,
  cacheStorage: () => HEADLESS_CACHE_STORAGE,
  account: () => HEADLESS_ACCOUNT,
  loadScopeRecords: async () => ({ cursors: {}, tombstones: {}, deferred: {} }),
  loadScopeReplica: async () => ({
    records: { cursors: {}, tombstones: {}, deferred: {} },
    rows: {},
  }),
  loadOutboxStrict: async () => [],
  setUpgradeBlockedListener: () => {},
  createFollowerWriter: () => () => {},
  storageStalled: () => {},
  storageBlocked: () => {},
  sqliteReadyEpoch: () => null,
  sqlitePruneIncludeLocks: async () => [],
  sqliteInboxBootDetached: () => {},
  sqliteInboxBootResumed: () => false,
  sqliteAfterDetach: () => undefined,
  sqliteBackCursor: () => {},
  sqliteAdoptCursor: () => {},
  sqliteInvalidateCursor: () => {},
  cursorCollections: () => [],
  readCachedDocDetails: async () => [],
  readCachedDocDetailIds: async () => [],
  persistedDocDetailWorkspace: () => undefined,
  compactPersistedDocDetails: () => {},
  pruneCachedDocDetails: async () => {},
};

let persistence: StorePersistenceAdapter = HEADLESS_STORE_PERSISTENCE;

export function configureStorePersistence(
  adapter: StorePersistenceAdapter,
): void {
  persistence = adapter;
}

export function getStorePersistence(): StorePersistenceAdapter {
  return persistence;
}

export function lazyStorePersistence(
  load: () => StorePersistenceAdapter,
): StorePersistenceAdapter {
  let loaded: StorePersistenceAdapter | undefined;
  const forward =
    (key: keyof StorePersistenceAdapter) =>
    (...args: unknown[]) =>
      ((loaded ??= load())[key] as (...args: unknown[]) => unknown)(...args);
  return Object.fromEntries(
    Object.keys(HEADLESS_STORE_PERSISTENCE).map((key) => [
      key,
      forward(key as keyof StorePersistenceAdapter),
    ]),
  ) as StorePersistenceAdapter;
}
