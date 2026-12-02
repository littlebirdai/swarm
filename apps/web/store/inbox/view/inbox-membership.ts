import { isConvexId } from "../../../lib/entityLinks";
import {
  type DeclaredInboxOverlay,
  type InboxOverlayDeps,
  overlaysAffecting,
  collectInboxOverlayDeps,
} from "../../inboxOverlays";
import type { InboxSession } from "../../inboxStore";
import { EMPTY_PENDING_SEND_IDS } from "../state/pending-send";
import { sessionsWakeSig, membershipTimeSig } from "../state/wake-signatures";
import {
  isMemberCandidate,
  workingSetRowOf,
  isForeignRow,
} from "../utils/row-adapters";
import { isOrphanOrSubagent } from "@codecast/inbox/inboxMembership";
import {
  type InboxTruncation,
  type WorkingSetRow,
  selectWorkingSet,
  computeFold,
  inboxEpoch,
} from "@codecast/inbox/inboxProjection";

export type InboxMembership = {
  epoch: number;

  members: ReadonlySet<string>;

  belowFold: ReadonlySet<string>;
  truncated: InboxTruncation[];
};

let _membershipKey: string | null = null;

let _membershipVal: InboxMembership | null = null;

export function computeInboxMembership(
  sessions: Record<string, InboxSession>,
  epoch: number,
): InboxMembership {
  const key = `${sessionsWakeSig(sessions)}\x1e${membershipTimeSig(sessions)}\x1e${epoch}`;
  if (_membershipVal && _membershipKey === key) return _membershipVal;
  const rows: WorkingSetRow[] = [];
  for (const s of Object.values(sessions)) {
    if (!isMemberCandidate(s)) continue;
    rows.push(workingSetRowOf(s));
  }
  const { members, truncated } = selectWorkingSet(rows, epoch);
  const { belowFold } = computeFold(members);
  _membershipVal = {
    epoch,
    members: new Set(members.keys()),
    belowFold,
    truncated,
  };
  _membershipKey = key;
  return _membershipVal;
}

export function renderInboxEpoch(
  sessionsProjection: Record<string, { epoch: number }> | undefined,
  now: number,
): number {
  const payloadEpoch = sessionsProjection?.["mine"]?.epoch ?? 0;
  return Math.max(payloadEpoch, inboxEpoch(now));
}

export function inboxWindowIds(
  sessions: Record<string, InboxSession>,
  meId: string,
  epoch: number,
): string[] {
  const rows: WorkingSetRow[] = [];
  for (const row of Object.values(sessions))
    if (isMemberCandidate(row) && !isForeignRow(row, meId))
      rows.push(workingSetRowOf(row));
  const { members } = selectWorkingSet(rows, epoch);
  const ids = [...members.keys()];
  for (const [id, row] of Object.entries(sessions)) {
    const parentId = row.parent_conversation_id;
    if (
      !parentId ||
      members.has(id) ||
      !members.has(parentId) ||
      !isOrphanOrSubagent(row) ||
      row.message_count === 0
    )
      continue;
    const parent = sessions[parentId];
    if (parent?.inbox_dismissed_at || parent?.inbox_stashed_at) continue;
    ids.push(id);
  }
  return ids;
}

export function liveInboxWindowIds(
  state: {
    sessions: Record<string, InboxSession>;
    sessionsProjection: Record<string, { epoch: number }> | undefined;
  },
  meId: string,
  now: number,
): string[] {
  return inboxWindowIds(
    state.sessions,
    meId,
    renderInboxEpoch(state.sessionsProjection, now),
  );
}

const KEEP_VISIBLE_OVERLAYS: ReadonlySet<DeclaredInboxOverlay> = new Set([
  "create_stub",
  "focused",
  "draft_blank",
]);

export const IN_FLIGHT_OVERLAYS: ReadonlySet<DeclaredInboxOverlay> = new Set([
  "pending_send",
  "revive",
]);

export const wearsAny = (
  id: string,
  deps: InboxOverlayDeps,
  set: ReadonlySet<DeclaredInboxOverlay>,
) => overlaysAffecting(id, deps).some((o) => set.has(o));

export function keepOverlayDeps(
  sessions: Record<string, InboxSession>,
  focusedId: string | null,
  pendingSessionCreates: Record<string, unknown> | undefined,
): InboxOverlayDeps {
  return collectInboxOverlayDeps(
    {
      sessions,
      pending: {},
      pendingSessionCreates: pendingSessionCreates ?? {},
      currentSessionId: focusedId,
      sessionsWithQueuedMessages: EMPTY_PENDING_SEND_IDS,
      blockedReviveRequestedAt: {},
    },
    0,
  );
}

export function partitionWorkingSet(
  sessions: Record<string, InboxSession>,
  membership: InboxMembership,
  opts: {
    showOld: boolean;
    focusedId?: string | null;
    deps?: InboxOverlayDeps;
  },
): { visibleSessions: Record<string, InboxSession>; oldCount: number } {
  const deps =
    opts.deps ?? keepOverlayDeps(sessions, opts.focusedId ?? null, undefined);
  let dropped = 0;
  let oldCount = 0;
  const visibleSessions: Record<string, InboxSession> = {};
  for (const [id, sess] of Object.entries(sessions)) {
    const overlayKept =
      isOrphanOrSubagent(sess) || wearsAny(id, deps, KEEP_VISIBLE_OVERLAYS);
    if (overlayKept) {
      visibleSessions[id] = sess;
      continue;
    }
    if (!membership.members.has(id)) {
      dropped++;
      continue;
    }
    if (membership.belowFold.has(id)) {
      oldCount++;
      if (!opts.showOld) {
        dropped++;
        continue;
      }
    }
    visibleSessions[id] = sess;
  }
  if (dropped === 0) return { visibleSessions: sessions, oldCount };
  return { visibleSessions, oldCount };
}

const EMPTY_TEAM_INBOX_IDS: ReadonlySet<string> = new Set<string>();

export type TeamInboxIdsState = {
  teamInboxIds?: ReadonlySet<string>;
  teamInboxIdSnapshot?: { team_id: string | null } | null;
  clientState: { ui?: { active_team_id?: string | null } };
};

export function teamInboxIdsOf(st: TeamInboxIdsState): ReadonlySet<string> {
  const ids = st.teamInboxIds;
  if (!ids || ids.size === 0) return EMPTY_TEAM_INBOX_IDS;
  return (st.teamInboxIdSnapshot?.team_id ?? null) ===
    (st.clientState.ui?.active_team_id ?? null)
    ? ids
    : EMPTY_TEAM_INBOX_IDS;
}

type InboxScopeEntry = {
  scope: "mine" | "team";
  meId: string | null | undefined;
  teamInboxIds: ReadonlySet<string>;
  focusedId: string | null | undefined;
  value: Record<string, InboxSession>;
};

const inboxScopeCache = new WeakMap<object, InboxScopeEntry[]>();

const INBOX_SCOPE_SLOTS = 4;

export function filterInboxScope(
  sessions: Record<string, InboxSession>,
  scope: "mine" | "team",
  meId: string | null | undefined,
  teamInboxIds: ReadonlySet<string> = EMPTY_TEAM_INBOX_IDS,
  focusedId?: string | null,
): Record<string, InboxSession> {
  const entries = inboxScopeCache.get(sessions);
  const hit = entries?.find(
    (e) =>
      e.scope === scope &&
      e.meId === meId &&
      e.teamInboxIds === teamInboxIds &&
      e.focusedId === focusedId,
  );
  if (hit) return hit.value;
  const value = computeInboxScope(
    sessions,
    scope,
    meId,
    teamInboxIds,
    focusedId,
  );
  const next = [
    { scope, meId, teamInboxIds, focusedId, value },
    ...(entries ?? []),
  ].slice(0, INBOX_SCOPE_SLOTS);
  inboxScopeCache.set(sessions, next);
  return value;
}

function computeInboxScope(
  sessions: Record<string, InboxSession>,
  scope: "mine" | "team",
  meId: string | null | undefined,
  teamInboxIds: ReadonlySet<string> = EMPTY_TEAM_INBOX_IDS,
  focusedId?: string | null,
): Record<string, InboxSession> {
  if (scope === "team" && teamInboxIds.size > 0) {
    const out: Record<string, InboxSession> = {};
    for (const id in sessions) {
      if (!Object.hasOwn(sessions, id)) continue;
      const s = sessions[id];
      if (teamInboxIds.has(id) || id === focusedId || !isConvexId(id))
        out[id] = s;
    }
    return out;
  }

  let anyForeign = false;
  for (const id in sessions) {
    if (!Object.hasOwn(sessions, id)) continue;
    const s = sessions[id];
    if (s._id !== focusedId && isForeignRow(s, meId)) {
      anyForeign = true;
      break;
    }
  }
  if (!anyForeign) return sessions;
  const out: Record<string, InboxSession> = {};
  for (const id in sessions) {
    if (!Object.hasOwn(sessions, id)) continue;
    const s = sessions[id];
    if (id === focusedId || !isForeignRow(s, meId)) out[id] = s;
  }
  return out;
}

export function filterInboxScopeFromState(
  st: TeamInboxIdsState & {
    sessions: Record<string, InboxSession>;
    clientState: { ui?: { inbox_scope?: "mine" | "team" } };
    currentUser?: { _id: unknown } | null;
    currentSessionId: string | null;
  },
): Record<string, InboxSession> {
  return filterInboxScope(
    st.sessions,
    st.clientState.ui?.inbox_scope ?? "mine",
    st.currentUser?._id?.toString?.() ?? null,
    teamInboxIdsOf(st),
    st.currentSessionId,
  );
}

export function resetMembershipMemo(): void {
  _membershipKey = null;
  _membershipVal = null;
}

type MembershipMemoSlots = {
  _membershipKey: string | null;
  _membershipVal: InboxMembership | null;
};

export function __inboxMembershipWindowSlots() {
  return {
    fresh: (): MembershipMemoSlots => ({
      _membershipKey: null,
      _membershipVal: null,
    }),
    get: (): MembershipMemoSlots => ({ _membershipKey, _membershipVal }),
    set: (s: MembershipMemoSlots): void => {
      _membershipKey = s._membershipKey;
      _membershipVal = s._membershipVal;
    },
  };
}
