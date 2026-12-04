import type { OutboxEntry } from "@platform/engine";
import { encode, type SqliteDriver } from "@platform/engine/sqlite";
import { decodeOutboxRow } from "@codecast/persistence/outbox-row";
import { toDispatchEntry } from "./dispatch-outbox";

export const OUTBOX_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS outbox (
    account_id TEXT NOT NULL,
    id TEXT NOT NULL,
    ts REAL NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (account_id, id)
  );
  CREATE INDEX IF NOT EXISTS outbox_order ON outbox (account_id, ts, id);
`;

export type SqliteOutbox = {
  enqueue(entry: OutboxEntry): void;
  remove(id: string): void;
  load(): OutboxEntry[];
  close(): void;
};

export function decodeStoredOutboxEntry(value: string): OutboxEntry | null {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    return toDispatchEntry(decodeOutboxRow(parsed));
  } catch {
    return null;
  }
}

export function createSqliteOutbox(
  db: SqliteDriver,
  accountId: string,
): SqliteOutbox {
  if (!accountId.trim())
    throw new Error("A verified account is required for the outbox");
  db.exec(OUTBOX_TABLE_SQL);
  const upsert = db.prepare(`
    INSERT INTO outbox (account_id, id, ts, value) VALUES (?, ?, ?, ?)
    ON CONFLICT (account_id, id) DO UPDATE SET ts = excluded.ts, value = excluded.value
  `);
  const removeRow = db.prepare(
    "DELETE FROM outbox WHERE account_id = ? AND id = ?",
  );
  const readRows = db.prepare<{ id: string; value: string }>(
    "SELECT id, value FROM outbox WHERE account_id = ? ORDER BY ts, id",
  );
  return {
    enqueue(entry) {
      if (entry.accountId !== accountId) return;
      upsert.run(accountId, entry.id, entry.ts, encode(entry, "outbox"));
    },
    remove(id) {
      removeRow.run(accountId, id);
    },
    load() {
      const entries: OutboxEntry[] = [];
      for (const row of readRows.all(accountId)) {
        const entry = decodeStoredOutboxEntry(row.value);
        if (
          entry &&
          entry.id === row.id &&
          (entry.accountId ?? accountId) === accountId
        ) {
          entries.push({ ...entry, accountId });
          continue;
        }
        removeRow.run(accountId, row.id);
      }
      return entries;
    },
    close() {
      for (const statement of [upsert, removeRow, readRows])
        statement.finalize?.();
    },
  };
}

export type PrincipalOutbox = {
  enqueue(entry: OutboxEntry): void;
  remove(id: string): Promise<void>;
  load(): Promise<OutboxEntry[]>;
};

export function principalOutbox(
  db: SqliteDriver,
  principalId: string,
): PrincipalOutbox {
  const outbox = createSqliteOutbox(db, principalId);
  return {
    enqueue(entry) {
      if (entry.accountId !== principalId) return;
      outbox.enqueue(entry);
    },
    async remove(id) {
      outbox.remove(id);
    },
    async load() {
      return outbox.load();
    },
  };
}
