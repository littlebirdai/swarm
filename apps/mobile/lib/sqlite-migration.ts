import { encode, type SqliteDriver } from "@platform/engine/sqlite";
import { messageStorage } from "@codecast/persistence/sqlite/messages";
import { PENDING_JOURNAL_PREFIX } from "@codecast/persistence/pending-message-journal";
import { toDispatchEntry } from "./dispatch-outbox";
import { prepareMobileCache } from "./sqlite-cache";
import {
  openMobileSqliteDriver,
  type MobileSqliteDriver,
} from "./sqlite-driver";

export const LEGACY_MIGRATION_KEY = "legacyStorageMigration:v1";
export const LEGACY_KV_DATABASE = "ExpoSQLiteStorage";
export const LEGACY_PENDING_INPUT_DATABASE = "codecast-pending-input";
export const LEGACY_DISPATCH_DATABASE = "codecast-mobile-dispatch.db";

const COLLECTION_PREFIX = "col:";
const META_PREFIX = "meta:";
const CONVERSATION_ROWS_PREFIX = "meta:conversations:";
const CONVMSG_PREFIX = "convmsg:";
const CONVUSERMSG_PREFIX = "convusermsg:";
const OUTBOX_KEY = "dispatchOutbox";
const PENDING_INPUT_PREFIX = "pendingInput:v1:";
const CATCH_UP_PREFIX = "notifCatchUp:";
const DURABLE_PREFIXES = [
  PENDING_INPUT_PREFIX,
  PENDING_JOURNAL_PREFIX,
  CATCH_UP_PREFIX,
];

export type LegacyKvEntry = { key: string; value: string | null };

export type LegacyKvSource = {
  entries(): Promise<LegacyKvEntry[]>;
};

export type LegacyOutboxRow = {
  principalId: string;
  id: string;
  entryJson: string;
  ts: number;
};

export type LegacyOutboxSource = {
  rows(): Promise<LegacyOutboxRow[]>;
};

export type LegacySources = {
  kv?: LegacyKvSource[];
  outbox?: LegacyOutboxSource[];
};

export type MigrationCounts = {
  outbox: number;
  collectionRows: number;
  meta: number;
  durable: number;
  conversations: number;
  skipped: number;
};

export type MigrationResult =
  | { status: "already-migrated" }
  | ({ status: "migrated" } & MigrationCounts)
  | { status: "failed"; error: unknown };

type OutboxWrite = { accountId: string; id: string; ts: number; value: string };

type MigrationPlan = {
  outbox: OutboxWrite[];
  blobRows: Array<{ collection: string; id: string; row: object }>;
  rows: Array<{ collection: string; id: string; row: object }>;
  meta: Array<{ key: string; value: string }>;
  durable: Array<{ key: string; value: string }>;
  conversations: Array<{
    id: string;
    messages: unknown[];
    pagination: unknown;
  }>;
  userMessages: Array<{ id: string; messages: unknown[] }>;
  owners: Set<string | null>;
  skipped: number;
};

function parseJson(value: string | null): unknown {
  if (value == null) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function blobRows(
  collection: string,
  blob: unknown,
): Array<{ collection: string; id: string; row: object }> {
  const rows = Array.isArray(blob)
    ? blob.map((row) => [isRecord(row) ? row._id : undefined, row] as const)
    : isRecord(blob)
      ? Object.entries(blob)
      : [];
  return rows.flatMap(([id, row]) =>
    typeof id === "string" && isRecord(row) ? [{ collection, id, row }] : [],
  );
}

function legacyOwner(entries: LegacyKvEntry[]): string | null {
  const stored = entries.find(({ key }) => key === META_PREFIX + "currentUser");
  const owner = parseJson(stored?.value ?? null);
  return isRecord(owner) && typeof owner._id === "string" ? owner._id : null;
}

function isOutboxOrDurableKey(key: string): boolean {
  return (
    key === OUTBOX_KEY ||
    DURABLE_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

function rowTimestamp(row: Record<string, unknown>): number | null {
  const timestamp =
    row.timestamp ?? row.updated_at ?? row.created_at ?? row._creationTime;
  return typeof timestamp === "number" && Number.isFinite(timestamp)
    ? timestamp
    : null;
}

function foreignCache(
  stored: { value: string } | null,
  owners: Set<string | null>,
): boolean {
  const current = parseJson(stored?.value ?? null);
  if (!isRecord(current) || typeof current._id !== "string") return false;
  return [...owners].some((owner) => owner !== current._id);
}

function planOutboxRow(row: LegacyOutboxRow): OutboxWrite | null {
  const entry = toDispatchEntry(parseJson(row.entryJson));
  if (!entry || entry.id !== row.id || !row.principalId.trim()) return null;
  if (entry.accountId !== undefined && entry.accountId !== row.principalId)
    return null;
  return {
    accountId: row.principalId,
    id: row.id,
    ts: entry.ts,
    value: row.entryJson,
  };
}

function planKvOutbox(
  value: string | null,
  owner: string | null,
  plan: MigrationPlan,
): void {
  const entries = parseJson(value);
  if (!Array.isArray(entries)) {
    plan.skipped += 1;
    return;
  }
  for (const raw of entries) {
    const entry = toDispatchEntry(raw);
    const accountId = entry?.accountId?.trim() || owner?.trim() || "";
    if (!entry || !accountId) {
      plan.skipped += 1;
      continue;
    }
    plan.outbox.push({
      accountId,
      id: entry.id,
      ts: entry.ts,
      value: JSON.stringify(raw),
    });
  }
}

function planKvEntry(
  { key, value }: LegacyKvEntry,
  owner: string | null,
  plan: MigrationPlan,
): void {
  if (key === OUTBOX_KEY) return planKvOutbox(value, owner, plan);
  if (DURABLE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    if (value == null || parseJson(value) === undefined) plan.skipped += 1;
    else plan.durable.push({ key, value });
    return;
  }
  if (key.startsWith(CONVMSG_PREFIX)) {
    const stored = parseJson(value);
    if (isRecord(stored) && Array.isArray(stored.messages))
      plan.conversations.push({
        id: key.slice(CONVMSG_PREFIX.length),
        messages: stored.messages,
        pagination: stored.pagination,
      });
    else plan.skipped += 1;
    return;
  }
  if (key.startsWith(CONVUSERMSG_PREFIX)) {
    const stored = parseJson(value);
    if (Array.isArray(stored))
      plan.userMessages.push({
        id: key.slice(CONVUSERMSG_PREFIX.length),
        messages: stored,
      });
    else plan.skipped += 1;
    return;
  }
  const collectionKey = key.startsWith(CONVERSATION_ROWS_PREFIX)
    ? "conversations:" + key.slice(CONVERSATION_ROWS_PREFIX.length)
    : key === META_PREFIX + "conversations"
      ? "conversations"
      : key.startsWith(COLLECTION_PREFIX)
        ? key.slice(COLLECTION_PREFIX.length)
        : null;
  if (collectionKey !== null) {
    const stored = parseJson(value);
    const split = collectionKey.indexOf(":");
    if (split < 0) {
      const rows = blobRows(collectionKey, stored);
      if (!rows.length && stored === undefined) plan.skipped += 1;
      plan.blobRows.push(...rows);
    } else if (isRecord(stored)) {
      plan.rows.push({
        collection: collectionKey.slice(0, split),
        id: collectionKey.slice(split + 1),
        row: stored,
      });
    } else {
      plan.skipped += 1;
    }
    return;
  }
  if (key.startsWith(META_PREFIX)) {
    if (value == null || parseJson(value) === undefined) plan.skipped += 1;
    else plan.meta.push({ key: key.slice(META_PREFIX.length), value });
  }
}

function emptyPlan(): MigrationPlan {
  return {
    outbox: [],
    blobRows: [],
    rows: [],
    meta: [],
    durable: [],
    conversations: [],
    userMessages: [],
    owners: new Set(),
    skipped: 0,
  };
}

function planRows(plan: MigrationPlan, outboxRows: LegacyOutboxRow[]): void {
  for (const row of outboxRows) {
    const write = planOutboxRow(row);
    if (write) plan.outbox.push(write);
    else plan.skipped += 1;
  }
}

function planEntries(plan: MigrationPlan, entries: LegacyKvEntry[]): void {
  const owner = legacyOwner(entries);
  if (entries.some(({ key }) => !isOutboxOrDurableKey(key)))
    plan.owners.add(owner);
  for (const entry of entries) planKvEntry(entry, owner, plan);
}

async function readPlan(sources: LegacySources): Promise<MigrationPlan> {
  const plan = emptyPlan();
  for (const source of sources.outbox ?? [])
    planRows(plan, await source.rows());
  for (const source of sources.kv ?? [])
    planEntries(plan, await source.entries());
  return plan;
}

function migrated(db: SqliteDriver): boolean {
  const marker = db.prepare<{ value: string }>(
    "SELECT value FROM durable_meta WHERE key = ?",
  );
  try {
    return marker.get(LEGACY_MIGRATION_KEY) !== null;
  } finally {
    marker.finalize?.();
  }
}

function applyPlan(db: SqliteDriver, plan: MigrationPlan): MigrationCounts {
  const messages = messageStorage(db);
  const statements = {
    insertOutbox: db.prepare(`
      INSERT INTO outbox (account_id, id, ts, value) VALUES (?, ?, ?, ?)
      ON CONFLICT (account_id, id) DO NOTHING
    `),
    adoptRow: db.prepare(`
      INSERT INTO collection_rows (collection, id, timestamp, value) VALUES (?, ?, ?, ?)
      ON CONFLICT (collection, id) DO NOTHING
    `),
    adoptMeta: db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO NOTHING
    `),
    readCurrentUser: db.prepare<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'currentUser'",
    ),
    conversationState: db.prepare<{ hasUserMessages: number }>(
      "SELECT user_messages IS NOT NULL AS hasUserMessages FROM conversation_meta WHERE id = ?",
    ),
    adoptDurable: db.prepare(`
      INSERT INTO durable_meta (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO NOTHING
    `),
    putMarker: db.prepare(`
      INSERT INTO durable_meta (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `),
    counted: db.prepare<{ count: number }>(
      "SELECT count(*) AS count FROM outbox",
    ),
  };
  const {
    insertOutbox,
    adoptRow,
    adoptMeta,
    readCurrentUser,
    conversationState,
    adoptDurable,
    putMarker,
    counted,
  } = statements;
  try {
    return db.transaction(() => {
      const before = counted.get()?.count ?? 0;
      for (const row of plan.outbox)
        insertOutbox.run(row.accountId, row.id, row.ts, row.value);
      for (const { key, value } of plan.durable) adoptDurable.run(key, value);
      const adoptCache = !foreignCache(readCurrentUser.get(), plan.owners);
      if (adoptCache) {
        for (const { collection, id, row } of [
          ...plan.rows,
          ...plan.blobRows,
        ]) {
          const record = row as Record<string, unknown>;
          adoptRow.run(
            collection,
            id,
            rowTimestamp(record),
            encode(record, collection),
          );
        }
        for (const { key, value } of plan.meta) adoptMeta.run(key, value);
        for (const { id, messages: rows, pagination } of plan.conversations)
          if (!conversationState.get(id)) messages.write(id, rows, pagination);
        for (const { id, messages: rows } of plan.userMessages)
          if (!conversationState.get(id)?.hasUserMessages)
            messages.writeUserMessages(id, rows);
      }
      const counts: MigrationCounts = {
        outbox: (counted.get()?.count ?? 0) - before,
        collectionRows: adoptCache
          ? plan.blobRows.length + plan.rows.length
          : 0,
        meta: adoptCache ? plan.meta.length : 0,
        durable: plan.durable.length,
        conversations: adoptCache ? plan.conversations.length : 0,
        skipped: plan.skipped,
      };
      putMarker.run(
        LEGACY_MIGRATION_KEY,
        JSON.stringify({ at: Date.now(), ...counts }),
      );
      return counts;
    })();
  } finally {
    for (const statement of Object.values(statements)) statement.finalize?.();
  }
}

export async function migrateLegacyStorage(
  db: SqliteDriver,
  sources: LegacySources,
): Promise<MigrationResult> {
  try {
    prepareMobileCache(db);
    if (migrated(db)) return { status: "already-migrated" };
    const plan = await readPlan(sources);
    if (migrated(db)) return { status: "already-migrated" };
    return { status: "migrated", ...applyPlan(db, plan) };
  } catch (error) {
    return { status: "failed", error };
  }
}

function tableExists(db: SqliteDriver, table: string): boolean {
  const lookup = db.prepare<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  );
  try {
    return lookup.get(table) !== null;
  } finally {
    lookup.finalize?.();
  }
}

function readLegacyKv(db: SqliteDriver): LegacyKvEntry[] {
  if (!tableExists(db, "storage")) return [];
  const rows = db.prepare<LegacyKvEntry>(
    "SELECT key, value FROM storage ORDER BY key",
  );
  try {
    return rows.all();
  } finally {
    rows.finalize?.();
  }
}

function readLegacyOutbox(db: SqliteDriver): LegacyOutboxRow[] {
  if (!tableExists(db, "mobile_dispatch_outbox")) return [];
  const rows = db.prepare<LegacyOutboxRow>(`
    SELECT principal_id AS principalId, id, entry_json AS entryJson, ts
    FROM mobile_dispatch_outbox ORDER BY principal_id, ts, id
  `);
  try {
    return rows.all();
  } finally {
    rows.finalize?.();
  }
}

export function sqliteLegacyKvSource(db: SqliteDriver): LegacyKvSource {
  return {
    async entries() {
      return readLegacyKv(db);
    },
  };
}

export function sqliteLegacyOutboxSource(db: SqliteDriver): LegacyOutboxSource {
  return {
    async rows() {
      return readLegacyOutbox(db);
    },
  };
}

type OpenedLegacyDatabases = {
  kv: SqliteDriver[];
  outbox: SqliteDriver[];
  close(): void;
};

function openLegacyDatabases(): OpenedLegacyDatabases | null {
  const opened: MobileSqliteDriver[] = [];
  const close = () => {
    for (const driver of opened.splice(0)) {
      try {
        driver.close();
      } catch {}
    }
  };
  const open = (name: string) => {
    const driver = openMobileSqliteDriver(name, { cachePragmas: false });
    if (driver) opened.push(driver);
    return driver;
  };
  const kv = open(LEGACY_KV_DATABASE);
  const pendingInput = kv && open(LEGACY_PENDING_INPUT_DATABASE);
  const dispatch = pendingInput && open(LEGACY_DISPATCH_DATABASE);
  if (!kv || !pendingInput || !dispatch) {
    close();
    return null;
  }
  return { kv: [kv, pendingInput], outbox: [dispatch], close };
}

export function migrateLegacyDatabases(
  db: SqliteDriver,
  legacy: { kv: SqliteDriver[]; outbox: SqliteDriver[] },
): MigrationResult {
  try {
    prepareMobileCache(db);
    if (migrated(db)) return { status: "already-migrated" };
    const plan = emptyPlan();
    for (const source of legacy.outbox)
      planRows(plan, readLegacyOutbox(source));
    for (const source of legacy.kv) planEntries(plan, readLegacyKv(source));
    return { status: "migrated", ...applyPlan(db, plan) };
  } catch (error) {
    return { status: "failed", error };
  }
}

export function migrateLegacyStorageOnDevice(
  db: SqliteDriver,
): MigrationResult {
  try {
    prepareMobileCache(db);
    if (migrated(db)) return { status: "already-migrated" };
  } catch (error) {
    return { status: "failed", error };
  }
  const legacy = openLegacyDatabases();
  if (!legacy)
    return {
      status: "failed",
      error: new Error("The legacy databases could not be opened"),
    };
  try {
    return migrateLegacyDatabases(db, legacy);
  } finally {
    legacy.close();
  }
}
