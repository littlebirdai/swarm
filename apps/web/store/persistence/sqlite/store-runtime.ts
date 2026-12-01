import type { PendingEntry } from "@platform/engine";
import type { ConnectionState } from "./connection-machine";
import type { CursorBackingState } from "./cursor-backing";
export { cursorCollections } from "./cursor-backing";
type CursorClient = {
  backCursor(): void;
  invalidateCursor(): void;
  adoptCursor(source: "feed" | "replica"): void;
};

type Hooks = {
  clear(keepDispatch: boolean): void;
  bootDetached(): void;
  bootResumed(): boolean;
  state(state: ConnectionState["kind"]): void;
  generationRotated(): void;
  fallbackToMemory(): void;
  cursorState(): CursorBackingState;
  canPrepareEmpty(): boolean;
};

let hooks: Hooks | undefined;
type PruneIncludeLocks = (
  candidates: Readonly<Record<string, PendingEntry>>,
  stillOrphaned: (key: string) => boolean,
) => Promise<string[]>;

let client: { cursor: CursorClient; prune: PruneIncludeLocks } | undefined;
let detach: Promise<void> | undefined;
let connection: ConnectionState | undefined;

export function bindSqliteStoreRuntime(next: Hooks) {
  hooks = next;
  return () => {
    if (hooks === next) hooks = undefined;
  };
}

export function attachSqliteStoreClient(
  next: CursorClient,
  prune: PruneIncludeLocks,
) {
  client = { cursor: next, prune };
}

export const sqliteCachePhase = () => connection?.kind ?? "cold";
export const sqliteReadyEpoch = () =>
  connection?.kind === "ready" ? connection.epoch : null;
export const sqlitePruneIncludeLocks: PruneIncludeLocks = async (
  candidates,
  stillOrphaned,
) => client?.prune(candidates, stillOrphaned) ?? [];
export const sqliteDetach = (task: Promise<void>) => {
  detach = task;
};
export const sqliteAfterDetach = () => detach;
export const sqliteInvalidateCursor = () => client?.cursor.invalidateCursor();

export function sqliteHandlesAccountChanges(): boolean {
  const phase = sqliteCachePhase();
  return Boolean(
    client && phase !== "cold" && phase !== "warmSpare" && phase !== "closed",
  );
}

export function sqliteConnectionChanged(state: ConnectionState) {
  connection = state;
  hooks?.state(state.kind);
}

export const sqliteInboxBootDetached = () => hooks?.bootDetached();
export const sqliteInboxBootResumed = () => hooks?.bootResumed() === true;
export const sqliteAccountCleared = (keepDispatch: boolean) =>
  hooks?.clear(keepDispatch);
export const sqliteGenerationRotated = () => hooks?.generationRotated();
export const sqliteFallbackToMemory = () => hooks?.fallbackToMemory();
export const sqliteMayPrepareEmpty = () => hooks?.canPrepareEmpty() === true;
export const sqliteCursorState = () =>
  hooks?.cursorState() ?? {
    host: false,
    state: {},
    evicted: new Set<string>(),
  };
export const sqliteBackCursor = () => client?.cursor.backCursor();
export const sqliteAdoptCursor = (source: "feed" | "replica") =>
  client?.cursor.adoptCursor(source);
