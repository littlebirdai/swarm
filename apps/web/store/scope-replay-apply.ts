import {
  crawlScopesClearedBy,
  crawlWatermarkScope,
} from "@codecast/inbox/sync-meta-keys";
import {
  openScopeRows,
  markRemoved,
  clearOnUpsert,
  dropForScope,
  removedRowsWindowId,
} from "./removed-rows";
import {
  type PlatformStoreInternals,
  type ReplicationUpdate,
} from "@platform/engine";
import { initialScope, isSubscribed } from "./scope-sync-state";
import { scopeProtectedKeys, scopeRemovalRows } from "./scope-removals";
import {
  scopeCollections,
  scopeRowsByCollection,
  type HeldScopeRows,
} from "./scope-replay-rows";
import {
  mergeScopeRecords,
  splitProtectedRemovals,
  type ScopeDiskCommit,
  type ScopeCursor,
  type ScopedCommitRow,
  type ScopeRecords,
} from "./scope-commit";
import type { ScopeReplicaWrite } from "./scope-replica-runtime";
import type { ScopeEntry } from "./scope-sync-state";

export type ActiveScopeRecords = Pick<ScopeRecords, "cursors" | "deferred">;

export const createScopeRecords = (): ActiveScopeRecords => ({
  cursors: {},
  deferred: {},
});

export function resetScopeCrawl(
  state: {
    syncMeta: Record<string, unknown>;
    crawlResets: Record<string, number>;
  },
  scope: string,
) {
  const crawlScopes = crawlScopesClearedBy(scope);
  for (const key of Object.keys(state.syncMeta)) {
    const target = crawlWatermarkScope(key);
    if (target && crawlScopes.includes(target)) delete state.syncMeta[key];
  }
  for (const target of crawlScopes)
    state.crawlResets[target] = (state.crawlResets[target] ?? 0) + 1;
}

export function applyScopeReplay(
  state: any,
  { scope, next, disk, changes }: ScopeReplicaWrite,
  applyRows?: (collection: string, rows: unknown[]) => void,
) {
  const windowId = removedRowsWindowId();
  const open = openScopeRows(state);
  if (disk.mode === "revoked") {
    dropForScope(state.removedRows, windowId, scope);
    if (scope.startsWith("dir:")) {
      for (const key of Object.keys(state.feedConversations))
        if (key.split("|")[0] === scope.slice(4))
          delete state.feedConversations[key];
    }
  }
  const removedSessions = new Set<string>();
  for (const [collection, rows] of scopeRowsByCollection(changes.rows)) {
    const upserts = rows.flatMap(({ row }) => (row === null ? [] : [row]));
    if (upserts.length && applyRows) {
      applyRows(collection, upserts);
      if (rows.some(({ row }) => row === null))
        state[collection] = { ...state[collection] };
    }
    for (const change of rows) {
      const key = `${collection}:${change.id}`;
      if (change.row === null) {
        const held = state[collection]?.[change.id];
        if (
          held &&
          (disk.mode === "delta" || disk.mode === "settle") &&
          open.has(key)
        )
          markRemoved(
            state.removedRows,
            windowId,
            key,
            held,
            scope,
            Date.now(),
          );
        delete state[collection]?.[change.id];
        if (collection === "sessions") {
          removedSessions.add(change.id);
          delete state.conversations[change.id];
          delete state.messages[change.id];
        }
      } else clearOnUpsert(state.removedRows, windowId, key);
    }
  }
  if (
    removedSessions.size &&
    state.liveInboxIdList?.some((id: string) => removedSessions.has(id))
  ) {
    const ids = state.liveInboxIdList.filter(
      (id: string) => !removedSessions.has(id),
    );
    state.liveInboxIdList = ids;
    state.liveInboxIds = new Set(ids);
  }
  if (
    next.state === "refilling" &&
    state.scopeMachine[scope]?.state !== "refilling" &&
    state.scopeRecords.cursors[scope]
  ) {
    delete state.syncLogScopeStamps[scope];
    resetScopeCrawl(state, scope);
    state.syncLogFloorEpoch++;
  }
  state.scopeMachine[scope] = next;
  if (disk.cursor !== undefined) {
    applyScopeCursors(state, { [scope]: disk.cursor });
    if (disk.cursor === null) delete state.syncLogScopeStamps[scope];
  }
  if (next.state === "live" && state.scopeRecords.cursors[scope])
    state.syncLogScopeStamps[scope] ??= Date.now();
  if (Object.keys(changes.deferrals).length)
    state.scopeRecords.deferred = mergeScopeRecords(
      state.scopeRecords.deferred,
      changes.deferrals,
    );
}

export function applyScopeCursors(
  state: { scopeRecords: ActiveScopeRecords },
  changes: Record<string, ScopeCursor | null>,
) {
  state.scopeRecords.cursors = mergeScopeRecords(
    state.scopeRecords.cursors,
    changes,
  );
}

export function restoreScopeReplay(
  state: any,
  records: ActiveScopeRecords,
  machine: Record<string, ScopeEntry>,
) {
  state.scopeRecords = { cursors: records.cursors, deferred: records.deferred };
  state.scopeMachine = machine;
  state.syncLogScopeStamps = {};
}

export function applyReplicatedScopeRemoval(
  state: any,
  update: ReplicationUpdate,
  protections: Pick<
    PlatformStoreInternals,
    "_isOutboxProtectionReady" | "_protectedOutboxRows"
  >,
) {
  const scope = update.scope;
  if (!scope || !update.ids?.length) return;
  const collection = update.key as ScopedCommitRow["collection"];
  if (
    !scopeCollections.some((key) => key === collection) &&
    collection !== "docDetails" &&
    collection !== "taskComments" &&
    collection !== "conversations"
  )
    return;
  const disk: ScopeDiskCommit = {
    scope,
    mode:
      update.reason === "revoked"
        ? "revoked"
        : update.reason === "evicted"
          ? "evicted"
          : "delta",
    rows: update.ids.map((id) => ({ collection, id, row: null })),
  };
  const changes = splitProtectedRemovals(
    disk,
    scopeProtectedKeys(state as HeldScopeRows, disk.rows, {
      scopeOutboxReady: protections._isOutboxProtectionReady?.() ?? false,
      activeOutboxKeys: protections._protectedOutboxRows?.() ?? new Set(),
      openRows: disk.mode === "evicted" ? openScopeRows(state) : new Set(),
    }),
  );
  applyScopeReplay(state, {
    scope,
    disk,
    changes,
    next: state.scopeMachine[scope] ?? initialScope,
  });
}

export function releaseFollowerScopeRows(
  state: any,
  keys: readonly string[],
  protections: Pick<
    PlatformStoreInternals,
    "_isOutboxProtectionReady" | "_protectedOutboxRows"
  >,
) {
  const groups = new Map<string, ScopeDiskCommit>();
  for (const key of keys) {
    const deferral = state.scopeRecords.deferred[key];
    if (!deferral) continue;
    const { scope, reason, collection, id } = deferral;
    const next = state.scopeMachine[scope];
    if (reason === "evicted" && isSubscribed(next)) continue;
    const groupKey = JSON.stringify([scope, reason]);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        scope,
        mode: reason === "evicted" ? "evicted" : "delta",
        rows: [],
      };
      groups.set(groupKey, group);
    }
    group.rows.push({ collection, id, row: null });
  }
  for (const disk of groups.values()) {
    const changes = splitProtectedRemovals(
      disk,
      scopeProtectedKeys(state, disk.rows, {
        scopeOutboxReady: protections._isOutboxProtectionReady?.() ?? false,
        activeOutboxKeys: protections._protectedOutboxRows?.() ?? new Set(),
        openRows: disk.mode === "evicted" ? openScopeRows(state) : new Set(),
      }),
    );
    if (changes.rows.length)
      applyScopeReplay(state, {
        scope: disk.scope,
        next: state.scopeMachine[disk.scope] ?? initialScope,
        disk,
        changes,
      });
  }
}

export function applyReplicatedScopeState(
  state: any,
  machine: Record<string, ScopeEntry>,
) {
  const previous = state.scopeMachine as Record<string, ScopeEntry>;
  const live = new Set(
    Object.keys(machine).filter(
      (scope) => isSubscribed(machine[scope]) && !machine[scope].tombstoned,
    ),
  );
  for (const [scope, next] of Object.entries(machine)) {
    if (!next.tombstoned || previous[scope]?.tombstoned) continue;
    const rows = scopeRemovalRows(
      state,
      scope,
      live,
      String(state.currentUser?._id ?? ""),
    );
    const disk: ScopeDiskCommit = {
      scope,
      mode: "revoked",
      cursor: null,
      rows,
    };
    applyScopeReplay(state, {
      scope,
      next,
      disk,
      changes: splitProtectedRemovals(disk, new Set()),
    });
  }
  state.scopeMachine = machine;
}
