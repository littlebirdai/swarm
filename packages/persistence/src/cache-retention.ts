import { WORKING_SET_RECENCY_MS } from "@codecast/inbox/inboxProjection";
import { isConvexId } from "@codecast/entities";
import { partitionCacheRetention } from "@platform/engine";

// The message page the server sends on open (useConversationMessages' snapshot
// fetch). The persisted cache keeps the same tail per conversation, applied
// when a write flushes, never inside a store draft (a copy made there holds
// draft proxies that are revoked before the flush). Persisting every message
// wrote one 24 MB row for an 8337 message transcript, serialized it again on
// every push to that conversation, and made a phone parse 78 MB of such rows
// at boot. Older rows load from the server through hasMoreAbove, exactly as
// they do after a cold open.
export const MESSAGE_PAGE_SIZE = 200;

export function persistedMessageTail<T>(
  messages: readonly T[],
  pagination: Record<string, unknown> | undefined,
): { messages: T[]; pagination: Record<string, unknown> | undefined } {
  if (messages.length <= MESSAGE_PAGE_SIZE)
    return { messages: messages as T[], pagination };
  return {
    messages: messages.slice(-MESSAGE_PAGE_SIZE),
    pagination: { ...(pagination ?? {}), hasMoreAbove: true },
  };
}

// Retention for the persisted sessions collection, applied at hydration. The
// in-memory sessions map is never-prune BY DESIGN (rows the UI holds must not
// vanish mid-session), which means the on-disk cache is append-only across
// months: every team-board visit, deep link, and crawl top-up leaves a row
// forever. A long-lived install was measured hydrating ~7,000 rows (5k+ older
// than 30 days, 4k belonging to teammates) into a map whose live inbox renders
// ~134 — and every O(N) pass (syncTable, wake signatures, placeInboxRows,
// sortSessions) paid the 7k price on each liveness flip, pinning the main
// thread. Boot is the one safe moment to shed that weight: nothing holds refs
// yet, and everything the UI can actually reach is kept —
//   • the server-authoritative live inbox set (liveInboxIdList),
//   • the restored focus target,
//   • optimistic stubs (non-Convex ids — local truths the server can't restore),
//   • pinned rows (an explicit keep),
//   • stashed/dismissed rows inside the reconcile window (the Stashed/Killed
//     browse views),
//   • anything touched inside the TTL, capped at the newest MAX_CACHED_SESSIONS.
// Anything older is dropped from memory AND disk; it stays reachable via
// search/deep-link, which re-fetch from the server and re-seed the cache.
export const SESSION_CACHE_TTL_MS = WORKING_SET_RECENCY_MS; // the shared recency horizon (server scan, selection, reconcile window)
export const MAX_CACHED_SESSIONS = 1200;

const sessionStampedAt = (row: any): number =>
  Math.max(
    row.updated_at ?? 0,
    row._creationTime ?? 0,
    row.inbox_stashed_at ?? 0,
    row.inbox_dismissed_at ?? 0,
  );

/**
 * The session rows a change stream may add to a replica that does not hold
 * them: the ones hydration would keep if they were already in the cache beside
 * the rows it holds (in the live inbox, pinned, or inside the TTL and among the
 * newest MAX_CACHED_SESSIONS). The in-memory map never prunes, so whatever a
 * feeder adds stays until the next boot; asking the hydration policy here is
 * what keeps a feeder from adding what that boot would drop. A row that
 * carries no stamp at all cannot be judged old, and is let in.
 */
export function admitUnheldSessions<T extends { _id: string }>(
  candidates: T[],
  held: any[],
  liveInboxIdList: string[] | undefined,
  lastFocusedId: string | null | undefined,
  now: number,
): T[] {
  if (!candidates.length) return candidates;
  const kept = new Set(
    partitionSessionRetention(
      [...held, ...candidates],
      liveInboxIdList,
      lastFocusedId,
      now,
    ).keep.map((r) => r._id),
  );
  return candidates.filter((r) => sessionStampedAt(r) === 0 || kept.has(r._id));
}

export function partitionSessionRetention(
  rows: any[],
  liveInboxIdList: string[] | undefined,
  lastFocusedId: string | null | undefined,
  now: number,
): { keep: any[]; drop: string[] } {
  const liveIds = new Set(liveInboxIdList ?? []);
  return partitionCacheRetention(rows, now, {
    ttlMs: SESSION_CACHE_TTL_MS,
    maxRows: MAX_CACHED_SESSIONS,
    alwaysKeep: (row) =>
      liveIds.has(row._id) ||
      row._id === lastFocusedId ||
      !isConvexId(row._id) ||
      !!row.is_pinned,
    stampedAt: sessionStampedAt,
    sortStamp: (row) => row.updated_at ?? 0,
  });
}

// Retention for the persisted docDetails collection (doc bodies + detail
// joins), applied at hydration. Rows enter only when a doc is OPENED (the
// detail query) or body-prefetched for the recent list page, so growth tracks
// what the user actually reads — but nothing ever removed rows, and bodies are
// the heavy bytes the thin `docs` list cache deliberately sheds. Cap by
// last-open recency (`_cachedAt`, stamped by the sync hook) with the doc's own
// updated_at as the fallback for rows from older builds. A dropped body stays
// one round-trip away: opening the doc re-fetches and re-seeds it.
export const DOC_DETAIL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CACHED_DOC_DETAILS = 200;

export function partitionDocDetailRetention(
  rows: any[],
  now: number,
  protectedIds?: ReadonlySet<string>,
): { keep: any[]; drop: string[] } {
  return partitionCacheRetention(rows, now, {
    ttlMs: DOC_DETAIL_CACHE_TTL_MS,
    maxRows: MAX_CACHED_DOC_DETAILS,
    alwaysKeep: (row) =>
      !isConvexId(row._id) ||
      !!row.pinned ||
      protectedIds?.has(row._id) === true,
    stampedAt: (row) => Math.max(row._cachedAt ?? 0, row.updated_at ?? 0),
    sortStamp: (row) => Math.max(row._cachedAt ?? 0, row.updated_at ?? 0),
  });
}

// Retention for the detail collections split off the task and pull request
// lists (lib/detailRows), applied at hydration like docDetails above. The
// same caps hold while a window lives (the store evicts past them on every
// insert, inboxStore evictDetailRows); this pass is what bounds the disk a
// window that never wrote the row still reads at boot, and ages rows out.
// Capped by last-open recency (`_cachedAt`). A dropped row is one read away:
// the surface that shows it fetches it again.
export const DETAIL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const detailRetention =
  (maxRows: number) =>
  (rows: any[], now: number): { keep: any[]; drop: string[] } =>
    partitionCacheRetention(rows, now, {
      ttlMs: DETAIL_CACHE_TTL_MS,
      maxRows,
      alwaysKeep: () => false,
      stampedAt: (row) => row._cachedAt ?? 0,
      sortStamp: (row) => row._cachedAt ?? 0,
    });

export function pendingDocDetailIds(
  pending: Record<string, unknown>,
): Set<string> {
  const ids = new Set<string>();
  for (const key in pending) {
    const [collection, id] = key.split(":", 2);
    if (id && (collection === "docs" || collection === "docDetails"))
      ids.add(id);
  }
  return ids;
}
