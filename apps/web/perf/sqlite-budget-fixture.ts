import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installBrowserSqliteWorker } from "../store/persistence/sqlite/__tests__/browser-worker-globals";
import { replaceGlobals } from "../test-helpers/globals";

export function installSqliteBudgetFixture() {
  const restoreWindow = replaceGlobals({ window: new EventTarget() });
  const directory = mkdtempSync(join(tmpdir(), "store-budget-sqlite-"));
  const sqlite = installBrowserSqliteWorker(directory);
  return {
    rowChanges: sqlite.rowChanges,
    database() {
      const database = sqlite.databases.at(-1);
      assert(database, "The budget must exercise the SQLite worker");
      return database;
    },
    restore() {
      sqlite.restore();
      restoreWindow();
      for (const database of sqlite.databases) database.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
