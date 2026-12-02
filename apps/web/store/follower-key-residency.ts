import {
  CLIENT_SYNC_REGISTRY,
  type ClientSyncRegistryEntry,
  type ClientSyncStoreKey,
} from "./clientSyncRegistry";
import { cacheStorage, PERSISTENCE_AVAILABLE } from "./idb-cache";
import { hydrateMergeValue } from "./inbox-hydration";
import { useInboxStore } from "./inboxStore";
import { dropRevokedRowMap } from "./scope-revocation-gate";

export function keyHasPendingProtection(key: string): boolean {
  const prefix = `${key}:`;
  for (const pendingKey in useInboxStore.getState().pending)
    if (pendingKey.startsWith(prefix)) return true;
  return false;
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

const persisted = (key: string) =>
  !!(
    CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as
      | ClientSyncRegistryEntry
      | undefined
  )?.persistence;

export async function restoreFollowerKeys(
  keys: readonly string[],
  current: () => boolean,
  storage: Pick<typeof cacheStorage, "loadCache"> = cacheStorage,
  available = PERSISTENCE_AVAILABLE,
): Promise<boolean> {
  const read = keys.filter(persisted);
  if (!read.length || !available) return current();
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
    const merge = hydrateMergeValue(
      key,
      dropRevokedRowMap(state, key, value),
      values[key],
      state.pending,
    );
    if (merge.apply) updates[key] = merge.value;
    else if (isEmptyValue(values[key])) updates[key] = value;
  }
  if (Object.keys(updates).length) useInboxStore.setState(updates as never);
  return true;
}
