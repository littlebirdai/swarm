import {
  HEADLESS_STORE_PERSISTENCE,
  configureStorePersistence,
  type StorePersistenceAdapter,
} from "@codecast/client-store/store-persistence";
import { CACHE_SCHEMA_VERSION } from "@codecast/client-store/cache-schema-version";
import { followerPersistencePatches } from "@codecast/client-store/follower-persistence";
import type { CacheStorage } from "@codecast/client-store/persistence/cache-storage";
import type { SqliteDriver } from "@platform/engine/sqlite";
import { mobileCacheDriver } from "./sqlite-cache";
import {
  createSqliteCacheStorage,
  type CachePrincipalSource,
  type MobileCacheStore,
  type SplitRow,
} from "./sqlite-cache-storage";
import { migrateLegacyStorageOnDevice } from "./sqlite-migration";
import { principalOutbox, type PrincipalOutbox } from "./sqlite-outbox";

type Patch = Parameters<CacheStorage["writePatches"]>[0][number];

let principalSource: CachePrincipalSource | null = null;
let store: MobileCacheStore | null = null;
const principalOutboxes = new WeakMap<
  SqliteDriver,
  Map<string, PrincipalOutbox>
>();

export function setCachePrincipalSource(
  source: CachePrincipalSource | null,
): void {
  principalSource = source;
  store?.principalChanged();
}

export function mobileStorePersistence(
  cache: MobileCacheStore,
): StorePersistenceAdapter {
  return {
    ...HEADLESS_STORE_PERSISTENCE,
    available: () => true,
    schemaVersion: () => CACHE_SCHEMA_VERSION,
    cacheStorage: () => cache.cacheStorage,
    account: () => cache.account,
    loadScopeRecords: cache.loadScopeRecords,
    loadScopeReplica: cache.loadScopeReplica,
    loadOutboxStrict: cache.loadOutboxStrict,
    createFollowerWriter: () => {
      const remembered = new Set<string>();
      return (patches: Patch[], state: object) => {
        const local = followerPersistencePatches(patches, state, remembered);
        if (local.length) return cache.cacheStorage.writePatches(local, state);
      };
    },
  };
}

function openMobileCacheStore(): MobileCacheStore | null {
  const db = mobileCacheDriver();
  if (!db) return null;
  const migration = migrateLegacyStorageOnDevice(db);
  if (migration.status === "failed")
    console.warn(
      "[sqlite] the legacy cache could not be moved",
      migration.error,
    );
  try {
    return createSqliteCacheStorage(db, {
      principalSource: () => principalSource,
    });
  } catch (error) {
    console.warn("[sqlite] the mobile cache could not be opened", error);
    return null;
  }
}

export function installMobileStorePersistence(): void {
  store ??= openMobileCacheStore();
  configureStorePersistence(
    store ? mobileStorePersistence(store) : HEADLESS_STORE_PERSISTENCE,
  );
}

export function purgeLocalCache(
  options?: Parameters<CacheStorage["purgeLocalCache"]>[0],
): Promise<void> {
  return store?.cacheStorage.purgeLocalCache(options) ?? Promise.resolve();
}

export function flushPersistence(): Promise<void> {
  return store?.cacheStorage.flushPersistence() ?? Promise.resolve();
}

export function loadSplitRows(name: string): Promise<SplitRow[]> {
  return store?.loadSplitRows(name) ?? Promise.resolve([]);
}

export function persistSplitRows(
  name: string,
  upserts: SplitRow[],
  removes: readonly string[],
): void {
  store?.persistSplitRows(name, upserts, removes);
}

export async function openPrincipalOutbox(
  principalId: string,
): Promise<PrincipalOutbox> {
  const db = mobileCacheDriver();
  if (!db) throw new Error("The mobile outbox database could not be opened");
  let opened = principalOutboxes.get(db);
  if (!opened) principalOutboxes.set(db, (opened = new Map()));
  let outbox = opened.get(principalId);
  if (!outbox)
    opened.set(principalId, (outbox = principalOutbox(db, principalId)));
  return outbox;
}
