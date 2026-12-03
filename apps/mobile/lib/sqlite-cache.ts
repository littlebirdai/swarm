import {
  transactAfterCommit,
  type SqliteDriver,
} from "@platform/engine/sqlite";
import {
  collectionStorage,
  type CollectionRules,
} from "@codecast/persistence/sqlite/collections";
import { messageStorage } from "@codecast/persistence/sqlite/messages";
import { openSchema } from "@codecast/persistence/sqlite/schema";
import { openMobileSqliteDriver } from "./sqlite-driver";
import { OUTBOX_TABLE_SQL } from "./sqlite-outbox";

export const MOBILE_CACHE_DATABASE = "codecast-mobile-cache.db";

export const NO_COLLECTION_RULES: CollectionRules = {
  collectionKeys: new Set(),
  metaKeys: new Set(),
  retention: {},
  rowValidator: () => undefined,
  rowHydrator: () => undefined,
  isDetailPinned: () => false,
};

export const DURABLE_META_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS durable_meta (
    key TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export function prepareMobileCache(db: SqliteDriver): void {
  openSchema(db, false);
  db.exec(OUTBOX_TABLE_SQL);
  db.exec(DURABLE_META_TABLE_SQL);
}

type CollectionWrite = ReturnType<typeof collectionStorage>["write"];
type Patches = Parameters<CollectionWrite>[0];
export type MobileCacheWriteOptions = Parameters<CollectionWrite>[3];

export function createMobileCache(db: SqliteDriver, rules: CollectionRules) {
  prepareMobileCache(db);
  const collections = collectionStorage(db, rules);
  const messages = messageStorage(db);
  return {
    load(keys: readonly string[] | undefined, context: Record<string, any>) {
      return transactAfterCommit(db, (afterCommit) =>
        collections.load(keys, context, afterCommit),
      );
    },
    write(
      patches: Patches,
      state: Record<string, any>,
      options?: MobileCacheWriteOptions,
    ) {
      transactAfterCommit(db, (afterCommit) =>
        collections.write(patches, state, afterCommit, options),
      );
    },
    getMeta: collections.getMeta,
    setMeta(key: string, value: unknown) {
      transactAfterCommit(db, () => collections.setMeta(key, value));
    },
    loadConversation: messages.load,
    writeConversation(id: string, rows: unknown[], pagination: unknown) {
      transactAfterCommit(db, (afterCommit) => {
        messages.write(id, rows, pagination);
        messages.retain(afterCommit);
      });
    },
    writeUserMessages(id: string, rows: unknown[]) {
      transactAfterCommit(db, () => messages.writeUserMessages(id, rows));
    },
    deleteConversations(ids: readonly string[]) {
      transactAfterCommit(db, () => messages.delete(ids));
    },
  };
}

let openedCache: SqliteDriver | null | undefined;

export function mobileCacheDriver(): SqliteDriver | null {
  if (openedCache !== undefined) return openedCache;
  const driver = openMobileSqliteDriver(MOBILE_CACHE_DATABASE);
  if (!driver) {
    openedCache = null;
    return null;
  }
  try {
    prepareMobileCache(driver);
    openedCache = driver;
  } catch (error) {
    console.warn("[sqlite] the mobile cache schema could not be opened", error);
    driver.close();
    openedCache = null;
  }
  return openedCache;
}
