import type {
  SqliteDriver,
  SqliteStatement,
  SqlValue,
} from "@platform/engine/sqlite";
import { optionalNative } from "./optionalNative";

export type ExpoSqliteExecuteResult<Row> = {
  getFirstSync(): Row | null;
  getAllSync(): Row[];
  resetSync(): void;
  changes: number;
  lastInsertRowId: number;
};

export type ExpoSqliteStatement = {
  executeSync<Row>(params: SqlValue[]): ExpoSqliteExecuteResult<Row>;
  finalizeSync(): void;
};

export type ExpoSqliteDatabase = {
  execSync(source: string): void;
  prepareSync(source: string): ExpoSqliteStatement;
  closeSync(): void;
};

type ExpoSqliteModule = {
  openDatabaseSync(databaseName: string): ExpoSqliteDatabase;
};

export type MobileSqliteDriver = SqliteDriver & { close(): void };

const BUSY_TIMEOUT_PRAGMA = "PRAGMA busy_timeout = 5000;";
const CACHE_PRAGMAS = `PRAGMA journal_mode = WAL; ${BUSY_TIMEOUT_PRAGMA}`;

function expoStatement<Row>(
  statement: ExpoSqliteStatement,
): SqliteStatement<Row> {
  function execute<Value>(
    params: SqlValue[],
    read: (result: ExpoSqliteExecuteResult<Row>) => Value,
  ): Value {
    const result = statement.executeSync<Row>(params);
    try {
      return read(result);
    } finally {
      result.resetSync();
    }
  }
  return {
    get: (...params) => execute(params, (result) => result.getFirstSync()),
    all: (...params) => execute(params, (result) => result.getAllSync()),
    run: (...params) =>
      execute(params, (result) => ({
        changes: result.changes,
        lastInsertRowid: result.lastInsertRowId,
      })),
    finalize: () => statement.finalizeSync(),
  };
}

export function expoSqliteDriver(
  database: ExpoSqliteDatabase,
): MobileSqliteDriver {
  let depth = 0;
  function rollback(savepoint: string | null) {
    try {
      database.execSync(
        savepoint
          ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint};`
          : "ROLLBACK",
      );
    } catch {}
  }
  return {
    exec(sql) {
      database.execSync(sql);
    },
    prepare<Row>(sql: string) {
      return expoStatement<Row>(database.prepareSync(sql));
    },
    transaction<Result>(body: () => Result) {
      return () => {
        const savepoint = depth === 0 ? null : `codecast_savepoint_${depth}`;
        database.execSync(
          savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE",
        );
        depth += 1;
        let result: Result;
        try {
          result = body();
        } catch (error) {
          depth -= 1;
          rollback(savepoint);
          throw error;
        }
        depth -= 1;
        try {
          database.execSync(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
        } catch (error) {
          rollback(savepoint);
          throw error;
        }
        return result;
      };
    },
    close() {
      database.closeSync();
    },
  };
}

export function openMobileSqliteDriver(
  databaseName: string,
  options: { cachePragmas: boolean } = { cachePragmas: true },
): MobileSqliteDriver | null {
  const sqlite = optionalNative(
    "ExpoSQLite",
    () => require("expo-sqlite") as ExpoSqliteModule,
  );
  if (!sqlite) return null;
  let database: ExpoSqliteDatabase | null = null;
  try {
    database = sqlite.openDatabaseSync(databaseName);
    database.execSync(
      options.cachePragmas ? CACHE_PRAGMAS : BUSY_TIMEOUT_PRAGMA,
    );
    return expoSqliteDriver(database);
  } catch (error) {
    console.warn(`[sqlite] ${databaseName} could not be opened`, error);
    try {
      database?.closeSync();
    } catch {}
    return null;
  }
}
