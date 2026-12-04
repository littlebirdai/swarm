import { useCallback, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import { useConvex } from "convex/react";
import {
  useInboxStore,
  InboxSession,
  isConvexId,
} from "@codecast/client-store/inbox-store";
import { claimsViewer } from "@codecast/client-store/inbox/utils/session-classify";
import { settleDisownClaims } from "./sync-feed-rows";
export { settleDisownClaims } from "./sync-feed-rows";
import { coverInboxSnapshot } from "@codecast/client-models/inbox-replay-lane";
import { useInboxRecovery } from "./use-inbox-recovery";
import { useServerAuthenticated } from "./use-server-auth-settled";
import { useIsSyncHost } from "./use-sync-role";
import { useWatchEffect } from "./use-watch-effect";
import { markInboxAuthoritative } from "@codecast/client-store/inbox-authority";
import { liveInboxWindowIds } from "@codecast/client-store/inbox/view/inbox-membership";
import { whenInputQuiet } from "@codecast/client-models/input-quiet";

// Record the live (recent) id set, change-guarded so an identical payload doesn't
// re-render every subscriber (or touch IDB). "Old" = cached top-level sessions
// absent from this set (filled by the completeness crawl). Writes go through
// setLiveInboxIds — a sync() action — so the set persists and the next cold boot
// filters its first frame against the last-known authoritative set. A plain
// function (no React deps; it reads/writes the store directly), applied with
// the rows by applyInboxListPayload. With a client, the rows that left the set
// while claiming me are settled through byIds (settleDisownClaims).
export function applyLiveInboxIds(sessions: any[], convex?: any) {
  const ids = sessions.map((x: any) => x._id.toString() as string);
  const next = new Set<string>(ids);
  const state = useInboxStore.getState();
  const prev = state.liveInboxIds;
  if (prev.size === next.size && ids.every((id) => prev.has(id))) return;
  const left = leftClaimingViewer(state, prev, next);
  state.setLiveInboxIds(ids);
  if (convex && left.length)
    void settleDisownClaims(convex, left).catch((error) =>
      console.warn("[syncLog] inbox ownership check failed", error),
    );
}

// The rows that left the live list while claiming me: a foreign run I own.
// Leaving says only that the list stopped returning the row: I was removed as
// an owner (a disown reaches the list as absence), or the row left its scan
// while I still own it (a kill, the age window, the owner-window cap).
export function leftClaimingViewer(
  state: { currentUser?: any; sessions: Record<string, any> },
  prev: ReadonlySet<string>,
  next: ReadonlySet<string>,
): string[] {
  const meId = state.currentUser?._id?.toString?.();
  if (!meId) return [];
  return [...prev].filter(
    (id) =>
      !next.has(id) &&
      isConvexId(id) &&
      !!state.sessions[id] &&
      claimsViewer(state.sessions[id], meId),
  );
}

/**
 * One listInboxSessions payload into the store: the rows through syncTable,
 * then the live id set. The snapshot, the panel fetch and the simulator's
 * host all apply through it. Returns the rows, or null for a
 * payload that holds none.
 */
export function applyInboxListPayload(data: any, convex?: any): any[] | null {
  const sessions = data?.sessions ?? data;
  if (!Array.isArray(sessions)) return null;
  useInboxStore
    .getState()
    .syncTable("sessions", sessions as unknown as InboxSession[]);
  applyLiveInboxIds(sessions, convex);
  const viewer = useInboxStore.getState().currentUser?._id;
  markInboxAuthoritative(viewer ? String(viewer) : null);
  return sessions;
}

export const LIST_INBOX_SESSIONS_ARGS = {
  show_all: false,
  include_liveness: false,
  fast_fields_in_overlay: true,
} as const;

const SNAPSHOT_ARGS = {
  ...LIST_INBOX_SESSIONS_ARGS,
  checkpoint: true,
} as const;

const WINDOW_SETTLE_MS = 1_000;

export function trackInboxWindow(convex: any): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelQuiet: (() => void) | undefined;
  const recompute = () => {
    timer = null;
    cancelQuiet?.();
    cancelQuiet = whenInputQuiet(() => {
      cancelQuiet = undefined;
      const state = useInboxStore.getState();
      const meId = state.currentUser?._id;
      if (!meId || state.syncRole === "follower") return;
      const ids = liveInboxWindowIds(state, String(meId), Date.now());
      applyLiveInboxIds(
        ids.map((_id) => ({ _id })),
        convex,
      );
    }, WINDOW_SETTLE_MS);
  };
  const stop = useInboxStore.subscribe((next, previous) => {
    if (next.sessions === previous.sessions || timer !== null) return;
    timer = setTimeout(recompute, WINDOW_SETTLE_MS);
  });
  return () => {
    stop();
    if (timer !== null) clearTimeout(timer);
    cancelQuiet?.();
  };
}

export function useLiveInboxSessions(positioned = false) {
  const isSyncHost = useIsSyncHost();
  const convex = useConvex();
  const [fetched, setFetched] = useState(false);
  useInboxRecovery(
    api.inboxLists.listInboxSessions,
    isSyncHost && !positioned ? LIST_INBOX_SESSIONS_ARGS : "skip",
    "list",
    undefined,
    useCallback(
      (data: FunctionReturnType<typeof api.inboxLists.listInboxSessions>) => {
        if (!applyInboxListPayload(data, convex)) return false;
        setFetched(true);
        return true;
      },
      [convex],
    ),
    0,
  );

  const scope = useInboxStore((state) => {
    const id = state.currentUser?._id;
    return positioned && id ? `user:${id}` : null;
  });
  const cursorReady = useInboxStore(
    (state) =>
      scope !== null &&
      state.scopeRecords.cursors[scope]?.position !== undefined,
  );
  const reset = useInboxStore((state) =>
    scope ? (state.crawlResets[scope] ?? 0) : 0,
  );
  const authenticated = useServerAuthenticated();
  const [snapshotScope, setSnapshotScope] = useState<string | null>(null);
  const snapshotActive = isSyncHost && authenticated && cursorReady;
  useInboxRecovery(
    api.inboxLists.listInboxSessions,
    snapshotActive ? SNAPSHOT_ARGS : "skip",
    null,
    undefined,
    useCallback(
      async (
        data: FunctionReturnType<typeof api.inboxLists.listInboxSessions>,
        signal: AbortSignal,
      ) => {
        if (
          scope === null ||
          !("checkpoint" in data) ||
          data.checkpoint?.scope !== scope
        )
          return false;
        const { position } = data.checkpoint;
        const currentState = () => {
          const state = useInboxStore.getState();
          const cursor = state.scopeRecords.cursors[scope]?.position;
          if (
            signal.aborted ||
            `user:${state.currentUser?._id}` !== scope ||
            state.syncRole === "follower" ||
            (state.crawlResets[scope] ?? 0) !== reset ||
            cursor === undefined ||
            position < cursor
          )
            return null;
          return { state, cursor };
        };
        const before = currentState();
        if (!before || !Array.isArray(data.sessions)) return false;
        const ids = new Set<string>(
          data.sessions.map((row) => String(row._id)),
        );
        const left = leftClaimingViewer(
          before.state,
          before.state.liveInboxIds,
          ids,
        );
        if (left.length) await settleDisownClaims(convex, left, signal);
        const current = currentState();
        if (!current || !applyInboxListPayload(data)) return false;
        if (current.cursor < position)
          coverInboxSnapshot(convex, scope, position, ids);
        setSnapshotScope(scope);
        return true;
      },
      [convex, scope, reset],
    ),
    reset,
    scope ?? undefined,
  );
  const windowTracked = isSyncHost && scope !== null && snapshotScope === scope;
  useWatchEffect(() => {
    if (windowTracked) return trackInboxWindow(convex);
  }, [convex, windowTracked]);
  const loading = positioned
    ? isSyncHost && (scope === null || snapshotScope !== scope)
    : isSyncHost && !fetched;
  return { loading };
}
