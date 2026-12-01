import {
  META_PREFIX,
  OUTBOX_KEY,
  PENDING_INPUT_PREFIX,
  isPurgeable,
  ownedKeysWhere,
} from "../idbCacheKeys.native";
import { CACHE_SCHEMA_VERSION } from "./schema";

export const nativeCacheVersionKey = META_PREFIX + "cacheSchemaVersion";

export function resetNativeCacheVersion(
  storage: {
    getItemSync(key: string): string | null;
    setItemSync(key: string, value: string): void;
    getAllKeysSync(): string[];
    removeItemSync(key: string): void;
  },
  db?: {
    withTransactionSync(body: () => void): void;
    runSync(sql: string, params: Array<string | number>): unknown;
  },
) {
  const version = String(CACHE_SCHEMA_VERSION);
  if (storage.getItemSync(nativeCacheVersionKey) === version) return;
  const keep = [
    OUTBOX_KEY,
    META_PREFIX + "currentUser",
    META_PREFIX + "cacheOwner",
  ];
  if (db) {
    const { where, params } = ownedKeysWhere(PENDING_INPUT_PREFIX);
    db.withTransactionSync(() => {
      db.runSync(
        `DELETE FROM storage WHERE ${where} AND key NOT IN (?, ?, ?)`,
        [...params, ...keep],
      );
      db.runSync("INSERT OR REPLACE INTO storage (key, value) VALUES (?, ?)", [
        nativeCacheVersionKey,
        version,
      ]);
    });
  } else {
    for (const key of storage.getAllKeysSync())
      if (!keep.includes(key) && isPurgeable(key, PENDING_INPUT_PREFIX))
        storage.removeItemSync(key);
    storage.setItemSync(nativeCacheVersionKey, version);
  }
}
