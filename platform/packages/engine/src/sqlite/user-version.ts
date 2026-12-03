import type { SqliteDriver } from "./driver";

export const UNSUPPORTED_VERSION_MESSAGE = "Unsupported SQLite cache version";

export function readUserVersion(db: SqliteDriver): number | undefined {
  const pragma = db.prepare<{ user_version: number }>("PRAGMA user_version");
  try {
    return pragma.get()?.user_version;
  } finally {
    pragma.finalize?.();
  }
}

export function openUserVersionSchema(
  db: SqliteDriver,
  options: { version: number; readOnly: boolean; create: string },
): void {
  const stored = readUserVersion(db);
  if (stored === options.version) return;
  if (stored !== 0 || options.readOnly)
    throw new Error(UNSUPPORTED_VERSION_MESSAGE);
  db.transaction(() => {
    db.exec(options.create);
    db.exec(`PRAGMA user_version=${options.version}`);
  })();
}
