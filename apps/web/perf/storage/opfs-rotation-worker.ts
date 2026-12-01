import type { Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import {
  createWasmSqliteDriver,
  openOpfsSahPoolDatabase,
  type SahPoolStatic,
} from "../../store/persistence/sqlite/driver";
import {
  copyPool,
  prepareCopiedDatabase,
  type PoolDirectory,
} from "../../store/persistence/sqlite/opfs-copy";
import { retryPoolCopy } from "../../store/persistence/sqlite/pool-copy-retry";
import {
  SQLITE_DB_FILENAME,
  epochDirectory,
  epochId,
  epochVfsName,
  type CacheEpoch,
} from "../../store/persistence/sqlite/protocol";
import { openSchema } from "../../store/persistence/sqlite/schema";
import { check } from "./fixture";

const keepCursor = "synclog:v1:active";
const staleCursor = "synclog:v1:stale";
const moduleUrl = "/sqlite/index.mjs";

export function pagerSpills(
  sqlite: Sqlite3Static,
  pointer: number | undefined,
) {
  check(pointer, "SQLite crash fixture has no connection");
  const { wasm, capi } = sqlite;
  const current = wasm.alloc(4);
  const highwater = wasm.alloc(4);
  try {
    const result = capi.sqlite3_db_status(
      pointer,
      capi.SQLITE_DBSTATUS_CACHE_SPILL,
      current,
      highwater,
      0,
    );
    check(result === capi.SQLITE_OK, "Could not read SQLite pager spill count");
    const spills = wasm.peek32(current);
    check(spills > 0, "Crash fixture did not spill dirty database pages");
    return spills;
  } finally {
    wasm.dealloc(highwater);
    wasm.dealloc(current);
  }
}

export const rotationOperations = {
  async seedRotation(source: CacheEpoch, hot: boolean) {
    const { default: init }: typeof import("@sqlite.org/sqlite-wasm") =
      await import(moduleUrl);
    const sqlite = await init();
    const pool = await (sqlite as SahPoolStatic).installOpfsSAHPoolVfs({
      name: epochVfsName(source),
      directory: epochDirectory(source),
      preserveOnInitFailure: true,
      forceReinitIfPreviouslyFailed: true,
    });
    const db = new pool.OpfsSAHPoolDb(SQLITE_DB_FILENAME);
    const driver = createWasmSqliteDriver(db);
    db.exec("PRAGMA journal_mode=TRUNCATE; PRAGMA synchronous=FULL");
    openSchema(driver, false, source.schemaVersion);
    const insert = driver.prepare("INSERT INTO meta VALUES (?, ?)");
    try {
      driver.transaction(() => {
        insert.run("committed", JSON.stringify("original"));
        insert.run(
          keepCursor,
          JSON.stringify({ generationId: epochId(source), cursor: 42 }),
        );
        insert.run(
          staleCursor,
          JSON.stringify({ generationId: "stale", cursor: 13 }),
        );
        for (let i = 0; i < 24; i++)
          insert.run(`large:${i}`, JSON.stringify("x".repeat(8192)));
      })();
    } finally {
      insert.finalize?.();
    }
    if (!hot) return;
    db.exec(`
      PRAGMA cache_size=1;
      PRAGMA cache_spill=ON;
      BEGIN IMMEDIATE;
      UPDATE meta SET value = '"uncommitted"' WHERE key = 'committed';
      UPDATE meta SET value = replace(value, 'x', 'y') WHERE key GLOB 'large:*';
      INSERT INTO meta VALUES ('uncommitted', 'true');
    `);
    pagerSpills(sqlite, db.pointer);
  },

  async inspectRotation(source: CacheEpoch, target: CacheEpoch) {
    const { default: init }: typeof import("@sqlite.org/sqlite-wasm") =
      await import(moduleUrl);
    const sqlite = await init();
    const root = await navigator.storage.getDirectory();
    await retryPoolCopy(
      () => copyPool(root as unknown as PoolDirectory, source, target),
      () =>
        root
          .removeEntry(epochDirectory(target).slice(1), { recursive: true })
          .catch(() => {}),
      async () => {},
    );
    const db = await openOpfsSahPoolDatabase(sqlite, target);
    try {
      prepareCopiedDatabase(db.driver, source, target);
      const meta = db.driver.prepare<{ value: string }>(
        "SELECT value FROM meta WHERE key = ?",
      );
      const integrity = db.driver.prepare<{ quick_check: string }>(
        "PRAGMA quick_check",
      );
      try {
        return {
          committed: meta.get("committed")?.value,
          uncommitted: meta.get("uncommitted")?.value,
          largeValue: (
            JSON.parse(meta.get("large:0")?.value ?? '""') as string
          ).slice(0, 1),
          cursor: meta.get(keepCursor)?.value,
          staleCursor: meta.get(staleCursor)?.value,
          integrity: integrity.get()?.quick_check,
        };
      } finally {
        meta.finalize?.();
        integrity.finalize?.();
      }
    } finally {
      await db.close();
    }
  },
};
