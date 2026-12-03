import {
  openUserVersionSchema,
  type SqliteDriver,
} from "@platform/engine/sqlite";

export const CACHE_TABLES_SQL = `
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
`;

export const CACHE_TABLES = [
  "message_rows",
  "conversation_meta",
  "collection_rows",
  "meta",
] as const;

export function openSchema(db: SqliteDriver, readOnly: boolean, version = 1) {
  openUserVersionSchema(db, { version, readOnly, create: CACHE_TABLES_SQL });
}

export function clearCacheTables(db: SqliteDriver) {
  db.exec(CACHE_TABLES.map((table) => `DELETE FROM ${table};`).join("\n"));
}
