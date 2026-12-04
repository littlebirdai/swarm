import {
  CLIENT_SYNC_REGISTRY,
  type ClientSyncRegistryEntry,
  type ClientSyncStoreKey,
} from "./client-sync-registry";
import { getStorePersistence } from "./store-persistence";
import type { CacheStorage } from "./persistence/cache-storage";
import { HYDRATION_ON_READ_KEYS } from "./deferred-cache-policy";
import { _hydrating } from "./persistence/hydration";
import { isProtectedRow } from "./persistence/protected-rows";
import { hydrateMergeValue } from "./inbox-hydration";
import { useInboxStore } from "./inbox-store";
import { dropRevokedRowMap } from "./scope-revocation-gate";

const NO_JOURNAL: ReadonlySet<string> = new Set();

export function keyHasPendingProtection(key: string): boolean {
  const state = useInboxStore.getState();
  const prefix = `${key}:`;
  for (const pendingKey in state.pending)
    if (pendingKey.startsWith(prefix)) return true;
  const rows = (state as unknown as Record<string, unknown>)[key];
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return false;
  for (const [id, row] of Object.entries(rows))
    if (isProtectedRow(key, id, row, NO_JOURNAL)) return true;
  return false;
}

export function followerRestoreReady(principal: string | null): boolean {
  return (
    !!principal &&
    getStorePersistence().account().current() === principal &&
    useInboxStore.getState().clientStateInitialized &&
    !_hydrating
  );
}

export function evictFollowerKeys(keys: readonly string[]): void {
  if (!keys.length) return;
  const initial = useInboxStore.getInitialState() as unknown as Record<
    string,
    unknown
  >;
  useInboxStore.setState(
    Object.fromEntries(
      keys.map((key) => [key, structuredClone(initial[key])]),
    ) as never,
  );
}

function isEmptyValue(value: unknown): boolean {
  if (value == null) return true;
  if (value instanceof Set || value instanceof Map) return value.size === 0;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && Object.keys(value).length === 0;
}

const restorable = (key: string) =>
  !HYDRATION_ON_READ_KEYS.has(key) &&
  !!(
    CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as
      | ClientSyncRegistryEntry
      | undefined
  )?.persistence;

export async function restoreFollowerKeys(
  keys: readonly string[],
  current: () => boolean,
  ready: () => boolean,
  storage: Pick<
    CacheStorage,
    "loadCache"
  > = getStorePersistence().cacheStorage(),
  available = getStorePersistence().available(),
): Promise<boolean> {
  const read = keys.filter(restorable);
  if (!read.length || !available) return current();
  if (!ready()) return false;
  let disk: Record<string, unknown> | null;
  try {
    disk = await storage.loadCache(read, {
      pending: useInboxStore.getState().pending,
    });
  } catch {
    return false;
  }
  if (!current()) return false;
  const state = useInboxStore.getState();
  const values = state as unknown as Record<string, unknown>;
  const updates: Record<string, unknown> = {};
  for (const key of read) {
    const value = disk?.[key];
    if (value == null) continue;
    const filtered = dropRevokedRowMap(state, key, value);
    const merge = hydrateMergeValue(key, filtered, values[key], state.pending);
    if (merge.apply) updates[key] = merge.value;
    else if (isEmptyValue(values[key])) updates[key] = filtered;
  }
  if (Object.keys(updates).length) useInboxStore.setState(updates as never);
  return true;
}
