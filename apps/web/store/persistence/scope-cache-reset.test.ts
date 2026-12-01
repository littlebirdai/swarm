import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  META_PREFIX,
  OUTBOX_KEY,
  collectionRowKey,
} from "../idbCacheKeys.native";
import {
  nativeCacheVersionKey,
  resetNativeCacheVersion,
} from "./native-cache-version";
import { CACHE_SCHEMA_VERSION } from "./schema";

test.each([false, true])(
  "native schema reset preserves ownership and unsent writes with SQL available = %s",
  (useSql) => {
    const database = new Database(":memory:");
    database.exec(
      "CREATE TABLE storage (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const put = database.query("INSERT OR REPLACE INTO storage VALUES (?, ?)");
    const kept: [string, string][] = [
      [OUTBOX_KEY, '[{"id":"unsent"}]'],
      [META_PREFIX + "cacheOwner", '{"principal":"owner"}'],
      [META_PREFIX + "currentUser", '{"_id":"owner"}'],
      ["externalSetting", "keep"],
    ];
    const read = (key: string) =>
      database
        .query<{ value: string }, [string]>(
          "SELECT value FROM storage WHERE key = ?",
        )
        .get(key)?.value ?? null;
    const storage = {
      getItemSync: read,
      setItemSync: (key: string, value: string) => {
        put.run(key, value);
      },
      getAllKeysSync: () =>
        database
          .query<{ key: string }, []>("SELECT key FROM storage")
          .all()
          .map(({ key }) => key),
      removeItemSync: (key: string) => {
        database.run("DELETE FROM storage WHERE key = ?", [key]);
      },
    };
    try {
      for (const [key, value] of kept) put.run(key, value);
      const staleRow = collectionRowKey("tasks", "stale");
      const staleCursor = META_PREFIX + "synclog:v1:user:owner";
      put.run(staleRow, "{}");
      put.run(staleCursor, "{}");
      put.run(nativeCacheVersionKey, String(CACHE_SCHEMA_VERSION - 1));
      const sql = useSql
        ? {
            withTransactionSync: (body: () => void) =>
              database.transaction(body)(),
            runSync: (statement: string, params: (string | number)[]) =>
              database.run(statement, params),
          }
        : undefined;

      resetNativeCacheVersion(storage, sql);
      expect(read(staleRow)).toBeNull();
      expect(read(staleCursor)).toBeNull();
      expect(read(nativeCacheVersionKey)).toBe(String(CACHE_SCHEMA_VERSION));
      for (const [key, value] of kept) expect(read(key)).toBe(value);
      put.run(staleRow, '{"_id":"fresh"}');
      resetNativeCacheVersion(storage, sql);
      expect(read(staleRow)).toBe('{"_id":"fresh"}');
    } finally {
      database.close();
    }
  },
);
