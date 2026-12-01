import {
  decodeScopeRecords,
  ensureScopeFence,
  mergeScopeRecords,
  scopeCursorPrefix,
  scopeDeferralsKey,
  scopeTombstoneKey,
  splitProtectedRemovals,
  ScopeCommitFailure,
  type ScopeDeferral,
  type ScopeDiskCommit,
  type ScopeTombstone,
} from "../scope-commit";
import type { OutboxEntry } from "@platform/engine";
import { META_PREFIX, collectionRowKey } from "../idbCacheKeys.native";

type NativeCommitStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
};
export function nativeScopeCommitStorage(
  Storage: NativeCommitStorage | null,
  storageKeys: () => Promise<string[]>,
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
    const protectedRows = new Set(memoryProtected());
    for (const entry of stored)
      for (const key of rowKeys(entry)) protectedRows.add(key);
    const result = splitProtectedRemovals(commit, protectedRows);
    await flushNativePersistence();
    ensureScopeFence(current);
    const cursorKey = META_PREFIX + scopeCursorPrefix + commit.scope;
    if (commit.cursor === null) {
      await Storage.removeItem(cursorKey);
      ensureScopeFence(current);
    }
    for (const { collection, id, row } of result.rows) {
      const key = collectionRowKey(collection, id);
      if (row) await Storage.setItem(key, JSON.stringify(row));
      else await Storage.removeItem(key);
      ensureScopeFence(current);
    }
    if (Object.keys(result.deferrals).length) {
      const key = META_PREFIX + scopeDeferralsKey;
      const raw = await Storage.getItem(key);
      ensureScopeFence(current);
      const prior: Record<string, ScopeDeferral> = raw ? JSON.parse(raw) : {};
      await Storage.setItem(
        key,
        JSON.stringify(mergeScopeRecords(prior, result.deferrals)),
      );
      ensureScopeFence(current);
    }
    if (commit.tombstone !== undefined) {
      const key = META_PREFIX + scopeTombstoneKey;
      const raw = await Storage.getItem(key);
      ensureScopeFence(current);
      const prior: Record<string, ScopeTombstone> = raw ? JSON.parse(raw) : {};
      await Storage.setItem(
        key,
        JSON.stringify(
          mergeScopeRecords(prior, { [commit.scope]: commit.tombstone }),
        ),
      );
      ensureScopeFence(current);
    }
    if (commit.cursor) {
      await Storage.setItem(cursorKey, JSON.stringify(commit.cursor));
      ensureScopeFence(current);
    }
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
