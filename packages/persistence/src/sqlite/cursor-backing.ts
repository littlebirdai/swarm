import type { CacheEpoch } from "./cache-epoch";

export function accountKeyOf(epoch: CacheEpoch | null): string | null {
  if (!epoch) return null;
  return `${epoch.principal}|v${epoch.schemaVersion}|a${epoch.accountEpoch}`;
}

export function sameAccountEpoch(a: CacheEpoch, b: CacheEpoch): boolean {
  return (
    a.principal === b.principal &&
    a.schemaVersion === b.schemaVersion &&
    a.accountEpoch === b.accountEpoch
  );
}

export function readsSyncCursor(keys: readonly string[] | undefined): boolean {
  return !keys || keys.includes("syncMeta");
}

export function rotatedEpochToRetry(
  hydrated: CacheEpoch | null,
  failed: CacheEpoch,
  active: CacheEpoch | null,
  keys: readonly string[] | undefined,
): CacheEpoch | null {
  if (!active || !readsSyncCursor(keys)) return null;
  if (hydrated && sameAccountEpoch(hydrated, failed)) return null;
  if (!sameAccountEpoch(active, failed)) return null;
  return active.generation > failed.generation ? active : null;
}

export const cursorCollections: readonly string[] = [
  "sessions",
  "tasks",
  "docs",
  "plans",
  "projects",
] as const;
export type CursorBackingState = {
  host: boolean;
  state: Record<string, unknown>;
  evicted: ReadonlySet<string>;
};

export function canBackCursor(
  state: CursorBackingState | undefined,
): state is CursorBackingState {
  return Boolean(
    state?.host &&
    state.state.syncMeta != null &&
    cursorCollections.every(
      (collection) =>
        Object.hasOwn(state.state, collection) &&
        !state.evicted.has(collection),
    ),
  );
}

export function fullCursorPatches(
  state: CursorBackingState,
): import("mutative").Patch[] {
  return [...cursorCollections, "syncMeta"].map((collection) => ({
    op: "replace",
    path: [collection],
    value: state.state[collection],
  }));
}
