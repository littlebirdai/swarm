import {
  splitDiskScopeRemovals,
  scopeRemovalCollections,
} from "../scope-removals";
import {
  decodeScopeRecords,
  legacyTeamCursorPrefix,
  ensureScopeFence,
  mergeScopeRecords,
  scopeCursorPrefix,
  scopeDeferralsKey,
  scopeTombstoneKey,
  ScopeCommitFailure,
  type ScopeDeferral,
  type ScopeDiskCommit,
  type ScopeTombstone,
} from "../scope-commit";
import type { OutboxEntry } from "@platform/engine";
import {
  META_PREFIX,
  COLLECTION_PREFIX,
  collectionRowKey,
} from "../idbCacheKeys.native";

type NativeCommitStorage = {
  getItem(key: string): Promise<string | null>;
  removeItem(key: string): Promise<void>;
};
type NativeSql = {
  getFirstAsync(
    sql: string,
    ...params: string[]
  ): Promise<{ value: string } | null>;
  getAllAsync<T>(sql: string, ...params: string[]): Promise<T[]>;
  runAsync(sql: string, ...params: string[]): Promise<unknown>;
};

type NativeScopeDatabase = NativeSql & {
  withExclusiveTransactionAsync(
    run: (tx: NativeSql) => Promise<void>,
  ): Promise<void>;
};

export function nativeScopeCommitStorage(
  Storage: NativeCommitStorage | null,
  storageKeys: () => Promise<string[]>,
  openDatabase: () => Promise<NativeScopeDatabase | null> | null,
  outboxKey: string,
  loadOutboxStrict: () => Promise<OutboxEntry[]>,
  flushNativePersistence: () => Promise<void>,
  readPrincipal: () => string | null,
  lastPersisted: Map<string, Map<string, unknown>>,
) {
  async function loadScopeRecords(fence: () => boolean) {
    ensureScopeFence(fence);
    if (!Storage) throw new ScopeCommitFailure("storage");
    const scopePrefix = META_PREFIX + scopeCursorPrefix;
    const keys = (await storageKeys()).filter((key) =>
      key.startsWith(scopePrefix),
    );
    ensureScopeFence(fence);
    keys.push(META_PREFIX + scopeTombstoneKey, META_PREFIX + scopeDeferralsKey);
    const rows: Array<{ key: string; value: unknown }> = [];
    for (const key of keys) {
      if (key.startsWith(META_PREFIX + legacyTeamCursorPrefix)) {
        await Storage.removeItem(key);
        ensureScopeFence(fence);
        continue;
      }
      const raw = await Storage.getItem(key);
      ensureScopeFence(fence);
      if (raw !== null)
        rows.push({
          key: key.slice(META_PREFIX.length),
          value: JSON.parse(raw),
        });
    }
    return decodeScopeRecords(rows);
  }

  async function writeScopeCommit(
    commit: ScopeDiskCommit,
    fence: () => boolean,
    rowKeys: (entry: OutboxEntry) => Iterable<string>,
    memoryProtected: () => ReadonlySet<string>,
  ) {
    const owner = readPrincipal();
    const current = () => fence() && owner === readPrincipal();
    ensureScopeFence(current);
    if (!Storage) throw new ScopeCommitFailure("storage");
    const stored = await loadOutboxStrict();
    ensureScopeFence(current);
    await flushNativePersistence();
    ensureScopeFence(current);
    const database = await openDatabase();
    ensureScopeFence(current);
    if (!database) throw new ScopeCommitFailure("storage");
    let committed: ReturnType<typeof splitDiskScopeRemovals> | undefined;
    await database.withExclusiveTransactionAsync(async (tx) => {
      ensureScopeFence(current);
      const get = async (key: string) => {
        const result = await tx.getFirstAsync(
          "SELECT value FROM storage WHERE key = ?",
          key,
        );
        ensureScopeFence(current);
        return result ? JSON.parse(result.value) : undefined;
      };
      const write = async (key: string, value: unknown) => {
        if (value === undefined)
          await tx.runAsync("DELETE FROM storage WHERE key = ?", key);
        else
          await tx.runAsync(
            "INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value",
            key,
            JSON.stringify(value),
          );
        ensureScopeFence(current);
      };
      const outbox = (await get(outboxKey)) as OutboxEntry[] | undefined;
      const protectedRows = new Set(memoryProtected());
      for (const entry of [...stored, ...(outbox ?? [])])
        if (entry.accountId === owner || entry.accountId === undefined)
          for (const key of rowKeys(entry)) protectedRows.add(key);
      const disk = Object.fromEntries(
        await Promise.all(
          (commit.claims ? scopeRemovalCollections : []).map(
            async (collection) => {
              const rows = await tx.getAllAsync<{ value: string }>(
                "SELECT value FROM storage WHERE key >= ? AND key < ?",
                COLLECTION_PREFIX + collection + ":",
                COLLECTION_PREFIX + collection + ";",
              );
              ensureScopeFence(current);
              return [
                collection,
                Object.fromEntries(
                  rows.map(({ value }) => {
                    const row = JSON.parse(value);
                    return [row._id, row];
                  }),
                ),
              ];
            },
          ),
        ),
      );
      const result = splitDiskScopeRemovals(commit, disk, protectedRows);
      for (const { collection, id, row } of result.rows)
        await write(collectionRowKey(collection, id), row ?? undefined);
      if (commit.mode === "revoked") {
        await tx.runAsync(
          "DELETE FROM storage WHERE key LIKE ? AND json_extract(value, '$.scope') = ?",
          COLLECTION_PREFIX + "removedRows:%",
          commit.scope,
        );
        ensureScopeFence(current);
      }
      if (Object.keys(result.deferrals).length) {
        const key = META_PREFIX + scopeDeferralsKey;
        const prior = (await get(key)) as
          | Record<string, ScopeDeferral>
          | undefined;
        await write(key, mergeScopeRecords(prior, result.deferrals));
      }
      if (commit.tombstone !== undefined) {
        const key = META_PREFIX + scopeTombstoneKey;
        const prior = (await get(key)) as
          | Record<string, ScopeTombstone>
          | undefined;
        await write(
          key,
          mergeScopeRecords(prior, { [commit.scope]: commit.tombstone }),
        );
      }
      if (commit.cursor !== undefined)
        await write(
          META_PREFIX + scopeCursorPrefix + commit.scope,
          commit.cursor ?? undefined,
        );
      committed = result;
    });
    ensureScopeFence(current);
    const result = committed!;
    for (const { collection, id, row } of result.rows) {
      let shadow = lastPersisted.get(collection);
      if (row) {
        if (!shadow) lastPersisted.set(collection, (shadow = new Map()));
        shadow.set(id, row);
      } else shadow?.delete(id);
    }
    return result;
  }

  return { loadScopeRecords, writeScopeCommit };
}

export function nativeScopeAccount(readPrincipal: () => string | null) {
  let currentPrincipal: string | null = null;
  let accountEpoch = 0;
  function current() {
    const principal = readPrincipal();
    if (currentPrincipal !== principal) {
      currentPrincipal = principal;
      accountEpoch++;
    }
    return principal;
  }
  return {
    current,
    epoch() {
      current();
      return accountEpoch;
    },
  };
}
