import { track } from "@codecast/analytics/track";
import { useRemovedScopeProbes } from "./use-removed-scope-probes";
import { openScopeRows } from "@codecast/client-store/removed-rows";
import { api } from "@codecast/convex/convex/_generated/api";
import type { PlatformStoreInternals } from "@platform/engine";
import { admitUnheldSessions } from "@codecast/client-store/cache-retention";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import { getStorePersistence } from "@codecast/client-store/store-persistence";
import { createScopeReplicaRuntime } from "@codecast/client-store/scope-replica-runtime";
import { scopeProtectedKeys } from "@codecast/client-store/scope-removals";
import type { HeldScopeRows } from "@codecast/client-store/scope-replay-rows";
import {
  scopeWriterStatus,
  scopeReplicationHost,
} from "@codecast/client-store/sync-replication";
import { beginSyncInflight } from "@codecast/client-store/sync-activity";
import {
  checkReplaySignal,
  inboxReplaySignal,
  resetInboxReplayLanes,
  withReplayTimeout,
} from "@codecast/client-models/inbox-replay-lane";
import {
  buildCatchUpRunner,
  scopedCatchUpScopes,
  useScopedSyncChangeFeed,
} from "./use-scope-subscriptions";
import { batchGet, queryReplay, type Collection } from "./sync-feed-rows";
import {
  MAX_SYNC_HEAD_SCOPES,
  readInlineRanges,
  readScopeHeads,
  type InlineScopeRange,
  type ScopeHead,
  type ScopeHeadsWake,
} from "@codecast/client-models/sync-heads";
import { createScopeReplay } from "./scope-replay";

export { batchGet, chunkIds, BYIDS_CHUNK } from "./sync-feed-rows";
const ENTITY_COLLECTION: Record<string, Collection> = {
  conversations: "sessions",
  tasks: "tasks",
  docs: "docs",
  plans: "plans",
  projects: "projects",
};
const COLLECTIONS = Object.values(ENTITY_COLLECTION);

export type FeedChange = { entity_type: string; entity_id: string };

export function emptyIdsByCollection(): Record<Collection, string[]> {
  return { sessions: [], tasks: [], docs: [], plans: [], projects: [] };
}

export function planFeedApply(
  changes: FeedChange[],
): Record<Collection, string[]> {
  const plan = emptyIdsByCollection();
  const seen = new Set<string>();
  for (const c of changes) {
    const coll = ENTITY_COLLECTION[c.entity_type];
    if (!coll) continue;
    const key = `${coll}:${c.entity_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    plan[coll].push(c.entity_id);
  }
  return plan;
}

export async function applyEntityIds(
  convex: any,
  idsByCollection: Record<Collection, string[]>,
  opts: { fromLog?: boolean; signal?: AbortSignal } = {},
): Promise<Set<string>> {
  const applied = new Set<string>();
  const store = useInboxStore.getState();
  for (const coll of COLLECTIONS) {
    const ids = idsByCollection[coll];
    if (!ids?.length) continue;
    checkReplaySignal(opts.signal);
    const rows = await batchGet(convex, coll, ids, opts.signal);
    checkReplaySignal(opts.signal);
    store.clearFeedExcludes(coll, ids);
    const state = useInboxStore.getState();
    let admitted = rows;
    if (coll === "sessions" && opts.fromLog) {
      const unheld = rows.filter(
        (r: any) => heldRow(state, coll, String(r._id)) === undefined,
      );
      if (unheld.length) {
        const ok = new Set(
          admitUnheldSessions(
            unheld,
            Object.values(state.sessions),
            state.liveInboxIdList,
            state.currentSessionId,
            Date.now(),
          ),
        );
        admitted = rows.filter((r: any) => !unheld.includes(r) || ok.has(r));
      }
    }
    if (admitted.length)
      store.syncTable(coll, admitted as any, { isDelta: true } as any);
    const present = new Set(rows.map((r: any) => String(r._id)));
    for (const id of ids) {
      if (present.has(id)) applied.add(`${coll}:${id}`);
    }
    const missing = ids.filter((id) => !present.has(id));
    if (missing.length) {
      const viewer = state.currentUser?._id;
      if (viewer)
        scopeReplicationHost(viewer)?.publish([
          {
            key: coll,
            kind: "scopeRemoval",
            ids: missing,
            scope: `user:${viewer}`,
            reason: "deleted",
            cursor: null,
          },
        ]);
      store.removeAuthorizedScopeRows(coll, missing);
    }
  }
  return applied;
}

function heldRow(state: any, coll: Collection, id: string): any {
  const row = state[coll]?.[id];
  if (row !== undefined || coll !== "sessions") return row;
  return state.conversations?.[id] ?? state.messages?.[id];
}

let applyTally = { direct: 0, refetch: 0, resyncs: 0 };
let flushTimer: ReturnType<typeof setTimeout> | null = null;
function flushApplyTally(): void {
  flushTimer = null;
  const { direct, refetch, resyncs } = applyTally;
  if (!direct && !refetch && !resyncs) return;
  applyTally = { direct: 0, refetch: 0, resyncs: 0 };
  if (direct || refetch)
    track("synclog_apply", {
      direct,
      refetch,
      ratio: direct / (direct + refetch),
    });
  if (resyncs) track("synclog_resync", { count: resyncs });
}
function tallyApply(direct: number, refetch: number, resyncs = 0): void {
  applyTally.direct += direct;
  applyTally.refetch += refetch;
  applyTally.resyncs += resyncs;
  if (!flushTimer) flushTimer = setTimeout(flushApplyTally, 60_000);
}
if (
  typeof document !== "undefined" &&
  typeof document.addEventListener === "function"
) {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushApplyTally();
  });
}

type ReplaySession = ReturnType<typeof createReplaySession>;
let sessions = new WeakMap<object, ReplaySession>();

export function __changeFeedSimSlots() {
  return {
    get: () => ({ sessions, applyTally, flushTimer }),
    set: (value: {
      sessions: typeof sessions;
      applyTally: typeof applyTally;
      flushTimer: typeof flushTimer;
    }) => {
      sessions = value.sessions;
      applyTally = value.applyTally;
      flushTimer = value.flushTimer;
    },
    fresh: () => ({
      sessions: new WeakMap<object, ReplaySession>(),
      applyTally: { direct: 0, refetch: 0, resyncs: 0 },
      flushTimer: null,
    }),
  };
}

function teamOfScope(scope: string) {
  if (scope.startsWith("dir:")) return scope.slice(4);
  const state = useInboxStore.getState();
  const row = scope.startsWith("project:")
    ? state.projects[scope.slice(8)]
    : scope.startsWith("channel:")
      ? state.chatChannels[scope.slice(8)]
      : null;
  const workspace = (row as { workspace?: string } | undefined)?.workspace;
  const parts = workspace?.split(":") ?? [];
  const [kind, team, channel] = parts;
  if (kind === "team" && parts.length === 2 && team) return team;
  if (
    kind === "restricted" &&
    parts.length === 3 &&
    team &&
    scope === `channel:${channel}`
  )
    return team;
  return null;
}

function createReplaySession(
  convex: object,
  signal: AbortSignal,
  viewer: string,
) {
  const store = () =>
    useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> &
      PlatformStoreInternals;
  const persistence = getStorePersistence();
  const scopeAccount = persistence.account();
  const scopeStorage = () => persistence.cacheStorage().scopeStorage;
  const epoch = scopeAccount.epoch();
  const current = () =>
    !signal.aborted &&
    epoch === scopeAccount.epoch() &&
    store().currentUser?._id === viewer &&
    store().syncRole !== "follower" &&
    scopeWriterStatus(viewer) !== "promoting";
  const canPersist = () =>
    persistence.available() &&
    scopeAccount.current() === viewer &&
    scopeWriterStatus(viewer) === "owner";
  const readProtection = (
    rows: Parameters<typeof scopeProtectedKeys>[1],
    mode?: string,
  ) =>
    scopeProtectedKeys(store() as any, rows, {
      scopeOutboxReady: store()._isOutboxProtectionReady?.() ?? false,
      activeOutboxKeys: store()._protectedOutboxRows?.() ?? new Set(),
      openRows: mode === "evicted" ? openScopeRows(store()) : new Set(),
    });
  let authorized = false;
  const replica = createScopeReplicaRuntime(
    {
      read: () => ({
        scopeMachine: store().scopeMachine,
        records: store().scopeRecords,
      }),
      rows: () => store() as unknown as HeldScopeRows,
      apply: (write) => {
        store().applyScopeReplay({
          ...write,
          broadcast: !!scopeReplicationHost(viewer),
        });
      },
      restore: (records, machine) =>
        store().restoreScopeReplay(records, machine),
      viewer: () => viewer,
      current,
      canPersist,
      readProtection,
      write: (input, fence) =>
        scopeStorage()!.commit(
          input,
          fence,
          (entry) => store()._scopeOutboxKeys?.(entry) ?? [],
          () => readProtection(input.rows, input.mode),
          () =>
            current() &&
            canPersist() &&
            !store().scopeMachine[input.scope]?.tombstoned,
        ),
      load: (fence) => persistence.loadScopeRecords(fence),
      refreshDeferrals: (keys) => {
        void replica.releaseDeferrals(keys).catch(() => {});
      },
      holdTee: () => scopeReplicationHost(viewer)?.holdTee() ?? (() => {}),
      publish: (updates) => scopeReplicationHost(viewer)?.publish(updates),
      loadOutboxStrict: () => persistence.loadOutboxStrict(),
      reconcileOutbox: (entries) => {
        for (const entry of entries)
          store()._trackOutboxEntry?.(
            entry.id,
            store()._scopeOutboxKeys?.(entry) ?? [],
          );
      },
    },
    epoch,
  );
  const replay = createScopeReplay(
    convex,
    {
      ...replica,
      current,
      held: () => store() as unknown as HeldScopeRows,
      viewer: () => viewer,
      authReady: () =>
        authorized &&
        (typeof document === "undefined" ||
          document.visibilityState !== "hidden"),
      commit: replica.commitRows,
      applied(direct, refetch) {
        if (direct || refetch) {
          store().noteSyncLogApply(direct, refetch);
          tallyApply(direct, refetch);
        }
      },
      revoke: (scope) => replica.remove(scope, "MISSING_IN_SWEEP"),
      disowned: (ids) => store().dropRevokedConversations(ids, true),
      async lifecycle(events, source) {
        for (const event of events) {
          if (
            event.entity === "member" &&
            event.event === "scope_removed" &&
            source?.startsWith("dir:")
          )
            store().purgeMemberTeamRows(source.slice(4), event.id);
          if (event.entity !== "scope") continue;
          if (event.event === "scope_removed")
            await replica.removeTeam(event.id);
          if (event.event === "scope_added") {
            await replica.addTeam(event.id);
            store().reconcileScopeSubscriptions(Date.now());
          }
        }
      },
    },
    signal,
  );
  const stopRotation = scopeStorage()?.onRotation?.(() => {
    if (!current() || !canPersist()) return;
    for (const scope of replica.subscribed()) {
      replica.transition(scope, {
        type: "SQLITE_ROTATED",
        attempt: replica.nextAttempt(),
      });
      replay.wake(scope);
    }
  });
  const stop = useInboxStore.subscribe((next, previous) => {
    if (!current()) return;
    if (
      next.pending === previous.pending &&
      next.scopeViewTargets === previous.scopeViewTargets
    )
      return;
    void replica
      .releaseDeferrals(Object.keys(next.scopeRecords.deferred))
      .catch(() => {});
  });
  store()._setProtectionReleased?.((keys) => {
    void replica.releaseDeferrals(keys).catch(() => {});
  });
  signal.addEventListener(
    "abort",
    () => {
      stop();
      stopRotation?.();
      store()._setProtectionReleased?.(null);
    },
    { once: true },
  );
  const wakeEdge = (skip?: ReadonlySet<string>) => {
    for (const scope of replica.subscribed()) {
      if (!skip?.has(scope)) replay.wake(scope, true);
    }
  };
  let restored: Promise<void> | undefined;
  return {
    signal,
    viewer,
    current,
    replica,
    replay,
    wakeEdge,
    authorize(value: boolean, wake = true) {
      const edge = value && !authorized;
      authorized = value;
      if (edge && wake) wakeEdge();
      return edge;
    },
    ready() {
      if (!canPersist()) return Promise.resolve();
      return (restored ??= replica.restore().catch((error) => {
        restored = undefined;
        throw error;
      }));
    },
  };
}

function replaySession(convex: object, signal: AbortSignal) {
  const viewer = String(useInboxStore.getState().currentUser?._id ?? "");
  if (!viewer) return;
  let session = sessions.get(convex);
  if (
    !session ||
    session.signal !== signal ||
    session.viewer !== viewer ||
    !session.current()
  ) {
    session = createReplaySession(convex, signal, viewer);
    sessions.set(convex, session);
  }
  return session;
}

async function acceptHead(
  session: ReplaySession,
  head: ScopeHead,
  v: number,
  inline?: InlineScopeRange,
  startSeq?: number,
  edge = false,
) {
  if (!session.current()) return;
  session.replica.transition(head.scope_key, {
    type: "SUBSCRIBE",
    teamId: teamOfScope(head.scope_key),
    now: Date.now(),
  });
  const before = session.replica.entry(head.scope_key);
  const cursor = session.replica.cursor(head.scope_key);
  await session.replica.handleHead(head.scope_key, { ...head, v });
  if (
    cursor !== null &&
    before.state !== "refilling" &&
    session.replica.entry(head.scope_key).state === "refilling"
  )
    tallyApply(0, 0, 1);
  if (inline && startSeq !== undefined)
    session.replay.offer(head.scope_key, inline, startSeq);
  await session.replay.drain(head.scope_key, edge);
}

export async function catchUpScope(
  convex: object,
  head: ScopeHead,
  _purgedTeams: Set<string>,
  account = inboxReplaySignal(convex),
): Promise<void> {
  const session = replaySession(convex, account);
  if (!session) return;
  await session.ready();
  session.authorize(true);
  await acceptHead(session, head, 1);
}

export async function catchUp(
  convex: object,
  account = inboxReplaySignal(convex),
  opts?: {
    scopes?: readonly string[];
    heads?: ReadonlyMap<string, ReactiveHead>;
  },
): Promise<void> {
  const store = useInboxStore.getState();
  const scopeList = scopedCatchUpScopes(store, opts?.scopes);
  const session = replaySession(convex, account);
  if (!session) return;
  await session.ready();
  if (!session.current()) return;
  if (!opts?.scopes) {
    const wanted = new Set(scopeList);
    for (const scope of session.replica.subscribed())
      if (!wanted.has(scope)) await session.replica.remove(scope, "EVICT");
  }
  const known = opts?.scopes ? opts.heads : undefined;
  const dirtyList = known
    ? scopeList.filter((scope) => !caughtUpTo(session, known.get(scope)))
    : scopeList;
  for (let first = 0; first < dirtyList.length; first += MAX_SYNC_HEAD_SCOPES) {
    const scopes = dirtyList.slice(first, first + MAX_SYNC_HEAD_SCOPES);
    for (const scope of scopes)
      session.replica.transition(scope, {
        type: "SUBSCRIBE",
        now: Date.now(),
        teamId: teamOfScope(scope),
      });
    const from = scopes.map((scope) => session.replica.cursor(scope));
    const startSeq = session.replica.freshness.sequence();
    const reply = await withReplayTimeout(account, (signal) =>
      queryReplay(convex, api.syncLog.getHeads, { scopes, from }, signal),
    );
    if (!session.current()) return;
    const { authState, heads } = readScopeHeads(scopes, reply);
    const inline = readInlineRanges(scopes, reply);
    if (authState !== "authenticated") {
      session.authorize(false);
      continue;
    }
    const authEdge = session.authorize(true, false);
    const missing = new Set(scopes);
    for (const head of heads) missing.delete(head.scope_key);
    for (const scope of missing)
      await session.replica.remove(scope, "MISSING_IN_SWEEP");
    await Promise.all(
      heads.map((head) =>
        acceptHead(
          session,
          head,
          reply.v,
          inline.get(head.scope_key),
          startSeq,
          authEdge,
        ),
      ),
    );
    if (authEdge)
      session.wakeEdge(new Set(heads.map((head) => head.scope_key)));
  }
}

type ReactiveHead = ScopeHead & { v: number };

function caughtUpTo(session: ReplaySession, head: ReactiveHead | undefined) {
  if (!head) return false;
  const entry = session.replica.entry(head.scope_key);
  const cursor = session.replica.cursor(head.scope_key);
  return (
    entry.state === "live" &&
    entry.v === head.v &&
    cursor !== null &&
    cursor === head.position &&
    head.floor <= cursor
  );
}

export function createCatchUpRunner(
  convex: object,
  opts: { onError?: (e: unknown) => void; onSettled?: () => void } = {},
) {
  const reactiveHeads = new Map<string, ReactiveHead>();
  const runner = buildCatchUpRunner(
    convex,
    {
      runCatchUp: (client, account, scoped) =>
        catchUp(
          client,
          account,
          scoped ? { ...scoped, heads: reactiveHeads } : scoped,
        ),
      beginInflight: () => beginSyncInflight("range"),
      replaySignal: inboxReplaySignal,
      resetLanes: resetInboxReplayLanes,
    },
    opts,
  );
  const cancel = runner.cancel;
  return Object.assign(runner, {
    cancel: () => {
      reactiveHeads.clear();
      cancel();
    },
    noteHeads: (wake: ScopeHeadsWake) => {
      for (const scope of wake.scopes) reactiveHeads.delete(scope);
      if (wake.authState !== "authenticated" || wake.v === null) return;
      for (const head of wake.heads)
        reactiveHeads.set(head.scope_key, { ...head, v: wake.v });
    },
    forgetHeads: () => reactiveHeads.clear(),
    wakeEdge: () => sessions.get(convex)?.wakeEdge(),
    setAuthenticated: (value: boolean) =>
      sessions.get(convex)?.authorize(value, false),
    releaseProtectedRows() {
      const session = replaySession(convex, inboxReplaySignal(convex));
      if (!session?.current()) return;
      void session.replica
        .releaseDeferrals(
          Object.keys(useInboxStore.getState().scopeRecords.deferred),
        )
        .catch(() => {});
    },
  });
}

export function useSyncChangeFeed(): void {
  useRemovedScopeProbes();
  useScopedSyncChangeFeed(createCatchUpRunner, resetInboxReplayLanes, {
    debounceMs: 150,
    tickMs: 60_000,
  });
}
