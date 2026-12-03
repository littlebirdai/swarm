import type { SqliteDriver } from "@platform/engine/sqlite";
import type { CatchUpStorage } from "@codecast/notifications/catch-up";
import { mobileCacheDriver } from "./sqlite-cache";
import { openMobileSqliteDriver } from "./sqlite-driver";
import { LEGACY_KV_DATABASE } from "./sqlite-migration";

export type LegacyCatchUpSource = {
  getItem(key: string): Promise<string | null>;
};

export function createSqliteCatchUpStorage(
  db: SqliteDriver,
  legacy: LegacyCatchUpSource | null,
): CatchUpStorage {
  const read = db.prepare<{ value: string }>(
    "SELECT value FROM meta WHERE key = ?",
  );
  const write = db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
  `);
  const adopt = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING",
  );
  return {
    async getItem(key) {
      const stored = read.get(key);
      if (stored) return stored.value;
      if (!legacy) return null;
      let carried: string | null = null;
      try {
        carried = await legacy.getItem(key);
      } catch {
        return null;
      }
      if (carried == null) return null;
      adopt.run(key, carried);
      return read.get(key)?.value ?? null;
    },
    async setItem(key, value) {
      write.run(key, value);
    },
  };
}

export function sqliteLegacyCatchUpSource(
  db: SqliteDriver,
): LegacyCatchUpSource {
  return {
    async getItem(key) {
      const table = db.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'storage'",
      );
      try {
        if (!table.get()) return null;
      } finally {
        table.finalize?.();
      }
      const read = db.prepare<{ value: string | null }>(
        "SELECT value FROM storage WHERE key = ?",
      );
      try {
        return read.get(key)?.value ?? null;
      } finally {
        read.finalize?.();
      }
    },
  };
}

export function openSqliteCatchUpStorage(): CatchUpStorage | null {
  const db = mobileCacheDriver();
  if (!db) return null;
  const legacy = openMobileSqliteDriver(LEGACY_KV_DATABASE, {
    cachePragmas: false,
  });
  return createSqliteCatchUpStorage(
    db,
    legacy ? sqliteLegacyCatchUpSource(legacy) : null,
  );
}
