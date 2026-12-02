import { isConvexId } from "../../../lib/entityLinks";
import type { InboxSession } from "../../inboxStore";
import {
  isSessionUnread,
  type SessionActivityFacts,
} from "@codecast/sessions/sessionRead";

export type SessionReadItem = {
  _id: string;
  conversation_id: string;
  acknowledged_at: number;
  manual_unread?: boolean;
  updated_at: number;
};

const sessionReadMaps = new WeakMap<
  Record<string, SessionReadItem>,
  Record<string, SessionReadItem>
>();

export function sessionReadMap(
  reads: Record<string, SessionReadItem>,
): Record<string, SessionReadItem> {
  const cached = sessionReadMaps.get(reads);
  if (cached) return cached;
  const winner: Record<string, SessionReadItem> = {};
  for (const r of Object.values(reads)) {
    const prev = winner[r.conversation_id];
    if (prev) {
      const realness = Number(isConvexId(r._id)) - Number(isConvexId(prev._id));
      if (
        realness < 0 ||
        (realness === 0 && (r.updated_at ?? 0) <= (prev.updated_at ?? 0))
      )
        continue;
    }
    winner[r.conversation_id] = r;
  }
  sessionReadMaps.set(reads, winner);
  return winner;
}

export function findSessionReadInDraft(
  draft: { sessionReads: Record<string, SessionReadItem> },
  conversationId: string,
): SessionReadItem | undefined {
  let best: SessionReadItem | undefined;
  for (const id in draft.sessionReads) {
    const row = draft.sessionReads[id];
    if (row?.conversation_id !== conversationId) continue;
    if (!best) {
      best = row;
      continue;
    }
    const realness = Number(isConvexId(row._id)) - Number(isConvexId(best._id));
    if (
      realness > 0 ||
      (realness === 0 && (row.updated_at ?? 0) > (best.updated_at ?? 0))
    )
      best = row;
  }
  return best;
}

const sessionUnreadMaps = new WeakMap<
  Record<string, InboxSession>,
  WeakMap<
    Record<string, SessionReadItem>,
    WeakMap<Record<string, number>, Record<string, boolean>>
  >
>();

type UnreadVerdict = {
  mark: SessionReadItem | undefined;
  viewed: number | undefined;
  unread: boolean;
  a: number;
  b: number;
};

const sessionUnreadByRow = new WeakMap<InboxSession, UnreadVerdict>();

function unreadVerdictOf(
  session: InboxSession,
  id: string,
  mark: SessionReadItem | undefined,
  viewed: number | undefined,
): UnreadVerdict {
  let verdict = sessionUnreadByRow.get(session);
  if (!verdict || verdict.mark !== mark || verdict.viewed !== viewed) {
    let a = 0x811c9dc5,
      b = 5381;
    for (let i = 0; i < id.length; i++) {
      const c = id.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = (Math.imul(b, 33) + c) | 0;
    }
    verdict = {
      mark,
      viewed,
      unread: isSessionUnread({
        ...sessionActivityFacts(session),
        mark,
        localViewedAt: viewed,
      }),
      a,
      b,
    };
    sessionUnreadByRow.set(session, verdict);
  }
  return verdict;
}

export function sessionUnreadMap(state: {
  sessions: Record<string, InboxSession>;
  sessionReads: Record<string, SessionReadItem>;
  _lastViewedAt: Record<string, number>;
}): Record<string, boolean> {
  let byReads = sessionUnreadMaps.get(state.sessions);
  if (!byReads)
    sessionUnreadMaps.set(state.sessions, (byReads = new WeakMap()));
  let byViewed = byReads.get(state.sessionReads);
  if (!byViewed) byReads.set(state.sessionReads, (byViewed = new WeakMap()));
  const cached = byViewed.get(state._lastViewedAt);
  if (cached) return cached;
  const marks = sessionReadMap(state.sessionReads);
  const out: Record<string, boolean> = {};
  for (const id in state.sessions) {
    const session = state.sessions[id];
    if (!session) continue;
    if (unreadVerdictOf(session, id, marks[id], state._lastViewedAt[id]).unread)
      out[id] = true;
  }
  byViewed.set(state._lastViewedAt, out);
  return out;
}

export function sessionActivityFacts(
  row:
    | {
        updated_at?: number;
        turn_completed_at?: number | null;
        agent_status_boundary?: boolean | null;
      }
    | undefined
    | null,
): SessionActivityFacts {
  return {
    updatedAt: row?.updated_at ?? 0,
    turnCompletedAt: row?.turn_completed_at ?? null,
    statusBoundary: row?.agent_status_boundary ?? null,
  };
}

export function sessionUnreadWakeSig(state: {
  sessions: Record<string, InboxSession>;
  sessionReads: Record<string, SessionReadItem>;
  _lastViewedAt: Record<string, number>;
}): string {
  let byReads = sessionUnreadSigs.get(state.sessions);
  if (!byReads)
    sessionUnreadSigs.set(state.sessions, (byReads = new WeakMap()));
  let byViewed = byReads.get(state.sessionReads);
  if (!byViewed) byReads.set(state.sessionReads, (byViewed = new WeakMap()));
  const cached = byViewed.get(state._lastViewedAt);
  if (cached !== undefined) return cached;

  let a = 0,
    b = 0,
    n = 0;
  const add = (verdict: UnreadVerdict) => {
    a = (a + verdict.a) | 0;
    b = (b + verdict.b) | 0;
    n++;
  };
  const built = sessionUnreadMaps
    .get(state.sessions)
    ?.get(state.sessionReads)
    ?.get(state._lastViewedAt);
  if (built) {
    for (const id in built) add(sessionUnreadByRow.get(state.sessions[id])!);
  } else {
    const marks = sessionReadMap(state.sessionReads);
    for (const id in state.sessions) {
      const session = state.sessions[id];
      if (!session) continue;
      const verdict = unreadVerdictOf(
        session,
        id,
        marks[id],
        state._lastViewedAt[id],
      );
      if (verdict.unread) add(verdict);
    }
  }
  const sig = `${n}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
  byViewed.set(state._lastViewedAt, sig);
  return sig;
}

const sessionUnreadSigs = new WeakMap<
  object,
  WeakMap<object, WeakMap<object, string>>
>();
