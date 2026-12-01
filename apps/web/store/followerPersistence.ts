import type { Patch } from "mutative";
import {
  CLIENT_SYNC_REGISTRY,
  type ClientSyncRegistryEntry,
  REPLICATION_CLASSIFICATION,
  WEB_COLLECTION_ID_KINDS,
} from "./clientSyncRegistry";
import {
  isProtectedRow,
  pendingRowKey,
} from "./persistence/sqlite/protected-rows";

let replicated = false;

export function withReplicatedApply<T>(apply: () => T): T {
  const previous = replicated;
  replicated = true;
  try {
    return apply();
  } finally {
    replicated = previous;
  }
}

export function followerPersistencePatches(
  patches: Patch[],
  state: object = {},
  remembered: Set<string> = new Set(),
): Patch[] {
  if (replicated) return [];
  const data = state as Record<string, Record<string, unknown> | undefined>;
  const journal = new Set(
    Object.entries(data.pending ?? {}).map(([key, value]) =>
      pendingRowKey(key, (value as { type?: string } | undefined)?.type),
    ),
  );
  const result: Patch[] = [];
  for (const patch of patches) {
    if (patch.path[0] === "removedRows") continue;
    const key = String(patch.path[0]) as keyof typeof CLIENT_SYNC_REGISTRY;
    const entry: ClientSyncRegistryEntry | undefined =
      CLIENT_SYNC_REGISTRY[key];
    if (
      REPLICATION_CLASSIFICATION[key] === "local" &&
      entry?.persistence?.perWindow
    ) {
      result.push(patch);
      continue;
    }
    if (!WEB_COLLECTION_ID_KINDS.has(key)) continue;
    const prefix = `${key}:`;
    const rows = data[key] ?? {};
    if (patch.path.length === 1) {
      for (const [id, value] of Object.entries(rows)) {
        if (!isProtectedRow(key, id, value, journal)) continue;
        remembered.add(prefix + id);
        result.push({ op: "replace", path: [key, id], value });
      }
      for (const name of remembered) {
        if (!name.startsWith(prefix)) continue;
        const id = name.slice(prefix.length);
        if (Object.hasOwn(rows, id)) continue;
        remembered.delete(name);
        result.push({ op: "remove", path: [key, id] });
      }
      continue;
    }
    const id = String(patch.path[1]);
    const row = rows[id];
    if (
      row === undefined &&
      (remembered.delete(prefix + id) || isProtectedRow(key, id, row, journal))
    ) {
      result.push(patch);
    } else if (row !== undefined && isProtectedRow(key, id, row, journal)) {
      remembered.add(prefix + id);
      result.push(patch);
    }
  }
  return result;
}
