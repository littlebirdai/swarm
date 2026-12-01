import type { OutboxEntry } from "@platform/engine";
import type { ReplicationUpdate } from "@platform/engine";
import {
  createScopeCommitQueue,
  type ScopeCommitResult,
  type ScopeDeferral,
  type ScopeDiskCommit,
  type ScopeRecords,
} from "./scope-commit";
import { createScopeLogFreshness } from "./scope-log-freshness";
import {
  scopeRowKey,
  scopeRowsByCollection,
  type HeldScopeRows,
  type ScopeRowChange,
} from "./scope-replay-rows";
import { scopeRemovalRows } from "./scope-removals";
import {
  initialScope,
  scopeMachineFromDisk,
  isSubscribed,
  transitionScope,
  type ScopeEntry,
  type ScopeEvent,
} from "./scope-sync-state";

type ScopeReplicaState = {
  scopeMachine: Record<string, ScopeEntry>;
  records: Pick<ScopeRecords, "cursors" | "deferred">;
};

export type ScopeReplicaWrite = {
  scope: string;
  next: ScopeEntry;
  disk: ScopeDiskCommit;
  changes: ScopeCommitResult;
  broadcast?: boolean;
};

type ScopeReplicaPorts = {
  read(): ScopeReplicaState;
  rows(): HeldScopeRows;
  apply(write: ScopeReplicaWrite): void;
  restore(records: ScopeRecords, machine: Record<string, ScopeEntry>): void;
  viewer(): string;
  current(): boolean;
  canPersist(): boolean;
  readProtection(
    rows: ScopeDiskCommit["rows"],
    mode?: ScopeDiskCommit["mode"],
  ): ReadonlySet<string>;
  write(
    input: ScopeDiskCommit,
    fence: () => boolean,
  ): Promise<ScopeCommitResult>;
  load(fence: () => boolean): Promise<ScopeRecords>;
  loadOutboxStrict(): Promise<OutboxEntry[]>;
  reconcileOutbox(entries: OutboxEntry[]): void;
  holdTee?(): () => void;
  publish?(updates: ReplicationUpdate[]): void;
  refreshDeferrals?(keys: readonly string[]): void;
};

function scopeRemovedUpdates(commit: ScopeDiskCommit): ReplicationUpdate[] {
  const removals = scopeRowsByCollection(
    commit.rows.filter((row) => row.row === null),
  );
  return [...removals].map(([key, rows]) => ({
    key,
    kind: "scopeRemoval",
    ids: rows.map((row) => row.id),
    scope: commit.scope,
    reason:
      commit.mode === "revoked"
        ? "revoked"
        : commit.mode === "evicted"
          ? "evicted"
          : "deleted",
    cursor: commit.cursor?.position ?? null,
  }));
}

export function createScopeReplicaRuntime(
  ports: ScopeReplicaPorts,
  epoch: number,
) {
  const commitInOrder = createScopeCommitQueue();
  const freshness = createScopeLogFreshness();
  let counter = 0;

  function entry(scope: string) {
    return ports.read().scopeMachine[scope] ?? initialScope;
  }

  function cursor(scope: string) {
    return ports.read().records.cursors[scope]?.position ?? null;
  }

  function transition(scope: string, event: ScopeEvent) {
    const previous = entry(scope);
    const next = transitionScope(previous, event);
    const clearCursor =
      cursor(scope) !== null &&
      (event.type === "SQLITE_ROTATED" ||
        (event.type === "COMMIT_FAILED" && event.reason === "delta_refused"));
    if (next !== previous || clearCursor) {
      ports.apply({
        scope,
        next,
        disk: {
          scope,
          mode: "metadata",
          rows: [],
          ...(clearCursor ? { cursor: null } : {}),
        },
        changes: { rows: [], deferrals: {} },
      });
    }
  }

  function subscribed() {
    return new Set(
      Object.entries(ports.read().scopeMachine)
        .filter(([, state]) => isSubscribed(state) && !state.tombstoned)
        .map(([scope]) => scope),
    );
  }

  async function commit(
    scope: string,
    event: ScopeEvent,
    disk: ScopeDiskCommit,
    current: () => boolean,
  ) {
    const result = await commitInOrder(disk, {
      current: () => ports.current() && current(),
      canPersist: ports.canPersist,
      readProtection: () => ports.readProtection(disk.rows, disk.mode),
      holdTee: ports.holdTee,
      write: ports.write,
      apply(changes) {
        const next = transitionScope(entry(scope), event);
        ports.publish?.(scopeRemovedUpdates(disk));
        ports.apply({ scope, next, disk, changes });
        if (
          "attempt" in event &&
          (disk.mode === "page" ||
            disk.mode === "delta" ||
            disk.mode === "settle")
        )
          freshness.record(disk.rows.map(scopeRowKey), event.attempt);
      },
      applyRecheck(changes) {
        if (!ports.current() || entry(scope).tombstoned) return;
        ports.apply({
          scope,
          next: entry(scope),
          disk: { scope, mode: "metadata", rows: changes.rows },
          changes,
        });
      },
      refreshDeferrals: ports.refreshDeferrals,
    });
    if (disk.cursor !== undefined && ports.current())
      ports.publish?.([
        {
          key: "scopeCursors",
          hasValue: true,
          value: { [scope]: disk.cursor },
        },
      ]);
    return result;
  }

  async function remove(
    scope: string,
    event: "EVICT" | "SCOPE_REMOVED" | "MISSING_IN_SWEEP",
  ) {
    const prior = entry(scope);
    if (!isSubscribed(prior)) return;
    const change =
      event === "EVICT"
        ? ({ type: event } as const)
        : { type: event, now: Date.now() };
    const next = transitionScope(prior, change);
    const disk: ScopeDiskCommit = {
      scope,
      mode: event === "EVICT" ? "evicted" : "revoked",
      cursor: null,
      rows: scopeRemovalRows(ports.rows(), scope, subscribed(), ports.viewer()),
      claims: { viewer: ports.viewer(), subscribed: [...subscribed()] },
      ...(next.tombstoned
        ? { tombstone: { denyUntil: next.denyUntil, teamId: next.teamId } }
        : {}),
    };
    await commit(scope, change, disk, () => entry(scope) === prior);
  }

  async function removeTeam(team: string) {
    const affected = Object.entries(ports.read().scopeMachine).filter(
      ([, state]) => state.teamId === team && isSubscribed(state),
    );
    for (const [scope] of affected) await remove(scope, "SCOPE_REMOVED");
  }

  async function addTeam(team: string) {
    for (const [scope, state] of Object.entries(ports.read().scopeMachine)) {
      if (
        state.teamId !== team ||
        (state.state !== "revoked" && state.denyUntil === null)
      )
        continue;
      await commit(
        scope,
        { type: "CLEAR_DENIAL" },
        {
          scope,
          mode: "metadata",
          rows: [],
          ...(state.tombstoned
            ? { tombstone: { denyUntil: null, teamId: team } }
            : {}),
        },
        () => entry(scope) === state,
      );
    }
  }

  async function handleHead(
    scope: string,
    head: { position: number; floor: number; v: number },
  ) {
    const prior = entry(scope);
    const existing = ports.read().records.cursors[scope];
    const event = {
      type: "HEAD",
      ...head,
      cursor: existing?.v === head.v ? existing.position : null,
      attempt: `${epoch}.${++counter}`,
    } as const;
    const next = transitionScope(prior, event);
    const clearTombstone = prior.tombstoned && !next.tombstoned;
    const initialize = event.cursor === null && next.state === "live";
    if (clearTombstone || initialize) {
      await commit(
        scope,
        event,
        {
          scope,
          mode: "metadata",
          rows: [],
          ...(clearTombstone ? { tombstone: null } : {}),
          ...(initialize ? { cursor: { position: 0, v: head.v } } : {}),
        },
        () => entry(scope) === prior,
      );
    } else transition(scope, event);
  }

  async function restore() {
    const records = await ports.load(ports.current);
    if (!ports.current()) return;
    const outbox = await ports.loadOutboxStrict();
    if (!ports.current()) return;
    ports.reconcileOutbox(outbox);
    ports.restore(records, scopeMachineFromDisk(records));
  }

  async function releaseDeferrals(keys: readonly string[]) {
    for (const key of keys) {
      const deferral = ports.read().records.deferred[key];
      if (!deferral || !ports.current()) continue;
      const { scope, collection, id, reason } = deferral;
      const prior = entry(scope);
      const mode = reason === "evicted" ? "evicted" : "settle";
      const rows: ScopeDiskCommit["rows"] = [
        {
          collection:
            collection as ScopeDiskCommit["rows"][number]["collection"],
          id,
          row: null,
        },
      ];
      if (ports.readProtection(rows, mode).has(key)) continue;
      if (reason === "evicted" && isSubscribed(prior)) continue;
      await commitInOrder(
        { scope, mode, rows },
        {
          current: () =>
            ports.current() && ports.read().records.deferred[key] === deferral,
          canPersist: ports.canPersist,
          readProtection: () => ports.readProtection(rows, mode),
          holdTee: ports.holdTee,
          write: ports.write,
          apply(changes) {
            const disk: ScopeDiskCommit = { scope, mode, rows: changes.rows };
            ports.publish?.(scopeRemovedUpdates(disk));
            ports.apply({
              scope,
              next: entry(scope),
              disk,
              changes,
            });
          },
        },
      );
    }
  }

  function hasDeferral(rowKey: string): ScopeDeferral | undefined {
    return ports.read().records.deferred[rowKey];
  }

  async function commitRows(input: {
    scope: string;
    cursor?: number;
    rows: ScopeRowChange[];
    mode: "page" | "delta" | "settle";
    event: ScopeEvent;
    current: () => boolean;
  }) {
    return commit(
      input.scope,
      input.event,
      {
        scope: input.scope,
        mode: input.mode,
        rows: input.rows,
        ...(input.cursor === undefined
          ? {}
          : { cursor: { position: input.cursor, v: entry(input.scope).v } }),
      },
      input.current,
    );
  }

  return {
    entry,
    cursor,
    subscribed,
    transition,
    freshness,
    handleHead,
    commitRows,
    remove,
    addTeam,
    removeTeam,
    restore,
    hasDeferral,
    releaseDeferrals,
    nextAttempt: () => `${epoch}.${++counter}`,
  };
}
