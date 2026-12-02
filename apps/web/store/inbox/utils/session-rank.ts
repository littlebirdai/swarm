import { isConvexId } from "../../../lib/entityLinks";
import type { InboxSession } from "../../inboxStore";
import {
  type SessionRestState,
  type SessionVerdict,
  verdictOfWorkState,
  classifySession,
  isSessionHidden,
} from "./session-classify";
import {
  type InboxSortTime,
  inboxEpoch,
  inboxSortTimeOfRow,
} from "@codecast/inbox/inboxProjection";
import type { WorkState } from "@codecast/sessions/workState";

const REST_RANK: Record<SessionRestState, number> = {
  needs_input: 0,
  done: 1,
  dormant: 2,
};

export function rankVerdictOf(
  s: InboxSession,
  placement?: { work_state: WorkState } | null,
): SessionVerdict {
  return placement
    ? verdictOfWorkState(placement.work_state)
    : classifySession(s);
}

type SortRank = [number, number, number, number, number, number, number];

const _sortRankCache = new WeakMap<
  object,
  { work_state: WorkState; rank: SortRank }
>();

export function sessionSortRank(
  s: InboxSession,
  placement?: { work_state: WorkState } | null,
): SortRank {
  const work_state = sortWorkStateOf(s, placement);
  const hit = _sortRankCache.get(s);
  if (hit && hit.work_state === work_state) return hit.rank;
  const rank = buildSortRank(s, verdictOfWorkState(work_state));
  _sortRankCache.set(s, { work_state, rank });
  return rank;
}

function buildSortRank(s: InboxSession, c: SessionVerdict): SortRank {
  return [
    s.is_pinned ? 0 : 1,
    s.is_deferred ? 1 : 0,
    isConvexId(s._id) ? 1 : 0,
    (s.message_count ?? 0) === 0 ? 0 : 1,
    c.waiting ? 0 : 1,

    c.waiting ? REST_RANK[c.rest] : 0,
    c.idle ? 0 : 1,
  ];
}

function sortWorkStateOf(
  s: InboxSession,
  placement?: { work_state: WorkState } | null,
): WorkState {
  if (placement) return placement.work_state;
  const c = rankVerdictOf(s, null);
  return c.waiting ? c.rest : c.idle ? "idle" : "working";
}

type SortKeyEntry = {
  work_state: WorkState;
  epoch: number;
  time: InboxSortTime;
};

const _sortKeyCache = new WeakMap<object, SortKeyEntry>();

export function sessionSortTime(
  s: InboxSession,
  placement: { work_state: WorkState } | null,
  now: number,
): InboxSortTime {
  const work_state = sortWorkStateOf(s, placement);

  const epoch = inboxEpoch(now);
  const hit = _sortKeyCache.get(s);
  if (hit && hit.work_state === work_state && hit.epoch === epoch)
    return hit.time;
  const time = inboxSortTimeOfRow(s, work_state, epoch);
  _sortKeyCache.set(s, { work_state, epoch, time });
  return time;
}

export const sessionSortKey = (
  s: InboxSession,
  placement: { work_state: WorkState } | null,
  now: number,
) => sessionSortTime(s, placement, now).key;

export type RankedSession = {
  s: InboxSession;
  rank: ReturnType<typeof sessionSortRank>;
  key: number;
};

export function compareDeferred(a: InboxSession, b: InboxSession): number {
  if (!!a.is_deferred !== !!b.is_deferred) return a.is_deferred ? 1 : -1;
  if (!a.is_deferred) return 0;
  return (a.inbox_deferred_at ?? 0) - (b.inbox_deferred_at ?? 0);
}

export function compareRankedSessions(
  a: RankedSession,
  b: RankedSession,
): number {
  for (let i = 0; i < a.rank.length; i++) {
    if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i];
  }
  const deferred = compareDeferred(a.s, b.s);
  if (deferred) return deferred;
  if (a.key !== b.key) return a.key - b.key;
  return a.s._id < b.s._id ? -1 : a.s._id > b.s._id ? 1 : 0;
}

export function sortSessions(
  sessions: Record<string, InboxSession>,
): InboxSession[] {
  const now = Date.now();
  const keyed: RankedSession[] = Object.values(sessions)
    .filter((s) => !isSessionHidden(s))
    .map((s) => ({
      s,
      rank: sessionSortRank(s),
      key: sessionSortKey(s, null, now),
    }));
  keyed.sort(compareRankedSessions);
  return keyed.map((x) => x.s);
}
