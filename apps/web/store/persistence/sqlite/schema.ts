export type AfterCommit = (callback: () => void) => void;

export type SqlValue = string | number | null;

export type SqliteDriver = {
  exec(sql: string): unknown;
  prepare<Row>(sql: string): {
    get(...params: SqlValue[]): Row | null;
    all(...params: SqlValue[]): Row[];
    run(...params: SqlValue[]): unknown;
    finalize?(): void;
  };
  transaction<Result>(body: () => Result): () => Result;
};

export function openSchema(db: SqliteDriver, readOnly: boolean, version = 1) {
  const pragma = db.prepare<{ user_version: number }>("PRAGMA user_version");
  const stored = pragma.get()?.user_version;
  pragma.finalize?.();
  if (stored === version) return;
  if (stored !== 0 || readOnly)
    throw new Error("Unsupported SQLite cache version");
  db.transaction(() => {
    db.exec(`
        CREATE TABLE meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE collection_rows (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          timestamp REAL,
          value TEXT NOT NULL,
          PRIMARY KEY (collection, id)
        );
        CREATE TABLE conversation_meta (
          id TEXT NOT NULL PRIMARY KEY,
          pagination TEXT,
          latest_timestamp REAL,
          user_messages TEXT,
          touched_at INTEGER NOT NULL
        );
        CREATE TABLE message_rows (
          conversation_id TEXT NOT NULL,
          message_key TEXT NOT NULL,
          position REAL NOT NULL,
          value TEXT NOT NULL,
          PRIMARY KEY (conversation_id, message_key)
        );
        CREATE INDEX message_order ON message_rows (conversation_id, position, message_key);
      `);
    db.exec(`PRAGMA user_version=${version}`);
  })();
}

export class UnencodableValueError extends TypeError {}

export function encode(value: unknown, scope: string): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new UnencodableValueError(
      `Cannot encode SQLite ${scope} as JSON: ${String(error)}`,
    );
  }
  if (json === undefined)
    throw new UnencodableValueError(`Cannot encode SQLite ${scope} as JSON`);
  return json;
}
