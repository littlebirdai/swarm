import type { ConnectionState } from "./connection-machine";
import type { CursorBackingState } from "./cursor-backing";
import type { SqliteWorkerCacheClient } from "./worker-client";

type Hooks = {
  clear(keepDispatch: boolean): void;
  state(state: ConnectionState["kind"]): void;
  generationRotated(): void;
  cursorState(): CursorBackingState;
};

let hooks: Hooks | undefined;
let client: SqliteWorkerCacheClient | undefined;
let phase: ConnectionState["kind"] = "cold";

export function bindSqliteStoreRuntime(next: Hooks) {
  hooks = next;
}

export function attachSqliteStoreClient(next: SqliteWorkerCacheClient) {
  client = next;
}

export function sqliteHandlesAccountChanges(): boolean {
  return Boolean(
    client && phase !== "cold" && phase !== "warmSpare" && phase !== "closed",
  );
}

export function sqliteConnectionChanged(state: ConnectionState) {
  phase = state.kind;
  hooks?.state(phase);
}

export const sqliteAccountCleared = (keepDispatch: boolean) =>
  hooks?.clear(keepDispatch);
export const sqliteGenerationRotated = () => hooks?.generationRotated();
export const sqliteCursorState = () =>
  hooks?.cursorState() ?? {
    host: false,
    state: {},
    evicted: new Set<string>(),
  };
export const sqliteBackCursor = () => client?.backCursor();
export const sqliteAdoptCursor = (source: "feed" | "replica") =>
  client?.adoptCursor(source);
