import { isConvexId } from "@codecast/entities";
import { isForeignSession } from "@codecast/org/live-entities";
import { liveFactsOf } from "@codecast/inbox/session-liveness";
import type { InboxSession } from "../../inbox-store";
import { isOrphanOrSubagent } from "@codecast/inbox/inboxMembership";
import {
  type WorkingSetRow,
  isAssignedAwayFromViewer,
  type LiveFacts,
  type ProjectableInboxRow,
  type InboxBucket,
  placeProjectableRow,
  deriveLiveAt,
  inboxEpoch,
} from "@codecast/inbox/inboxProjection";
import type { WorkState } from "@codecast/sessions/workState";

export function workingSetRowOf(s: InboxSession): WorkingSetRow {
  return {
    _id: s._id,
    status: s.status ?? "active",
    updated_at: s.updated_at ?? 0,
    message_count: s.message_count ?? 0,
    title: s.title ?? null,
    is_subagent: s.is_subagent ?? null,
    parent_conversation_id: s.parent_conversation_id || undefined,
    parent_message_uuid: s.parent_message_uuid ?? null,

    is_workflow_primary: s.is_workflow_primary ?? null,
    workflow_run_id: s.workflow_run_id ?? null,
    inbox_killed_at: s.inbox_killed_at ?? null,
    inbox_pinned_at:
      s.inbox_pinned_at ?? (s.is_pinned ? s.updated_at || 1 : null),
    inbox_dismissed_at: s.inbox_dismissed_at ?? null,
    inbox_stashed_at: s.inbox_stashed_at ?? null,
    inbox_snoozed_until: s.inbox_snoozed_until ?? null,
    inbox_adopted_at: s.inbox_adopted_at ?? null,
    has_pending_messages: s.has_pending ?? null,
    owned_by_me: s.owned_by_me ?? null,

    spawned_by_conversation_id: s.spawned_by_conversation_id ?? null,
    agent_team_name: s.agent_team_name ?? null,
    agent_name: s.agent_name ?? null,

    org_role_id: s.org_role_id ?? null,
    standing_role_id: s.standing_role_id ?? null,
  };
}

const memberCandidateByRow = new WeakMap<InboxSession, boolean>();

export function isMemberCandidate(s: InboxSession): boolean {
  let v = memberCandidateByRow.get(s);
  if (v === undefined)
    memberCandidateByRow.set(
      s,
      (v = isConvexId(s._id) && !isOrphanOrSubagent(s)),
    );
  return v;
}

const foreignByRow = new WeakMap<
  InboxSession,
  { meId: string; foreign: boolean }
>();

export function isForeignRow(
  s: InboxSession,
  meId: string | null | undefined,
): boolean {
  if (!meId) return false;
  const hit = foreignByRow.get(s);
  if (hit && hit.meId === meId) return hit.foreign;
  const foreign = isForeignRowUncached(s, meId);
  foreignByRow.set(s, { meId, foreign });
  return foreign;
}

function isForeignRowUncached(s: InboxSession, meId: string): boolean {
  if (!isConvexId(s._id)) return false;
  if (isAssignedAwayFromViewer(s, meId)) return true;
  if (!s.user_id) return false;
  return isForeignSession(s, undefined, meId);
}

export function projectableRowOf(
  s: InboxSession,
  live: LiveFacts,
): ProjectableInboxRow {
  const base = workingSetRowOf(s);
  return {
    ...base,
    inbox_rest: s.inbox_rest ?? s.user_rest ?? null,
    inbox_rest_at: s.inbox_rest_at ?? (s.user_rest ? s.updated_at || 1 : null),
    anchor_id: s.is_anchor ? s._id : null,
    armed_trigger_kind: s.armed_trigger_kind ?? null,
    loop_state: s.loop_state ?? null,
    settle_verdict: s.settle_verdict ?? null,
    settle_verdict_at: s.settle_verdict ? s.updated_at || 1 : null,
    thread_state_status: s.thread_state_status ?? null,
    pending_api_error: s.pending_api_error === true,
    session_error: s.session_error ?? null,
    last_user_message: s.last_user_message ?? null,
    agent_status: live.agent_status,
    is_idle: live.is_idle,
    is_unresponsive: live.is_unresponsive,
    awaiting_input: live.awaiting_input,
    last_turn_allows_park: s.last_turn_allows_park ?? null,
    agent_status_updated_at: s.agent_status_updated_at ?? null,

    agent_status_boundary: s.agent_status_boundary ?? null,

    turn_completed_at: s.turn_completed_at ?? null,
    started_at: s.started_at ?? null,
    last_heartbeat: s.last_heartbeat ?? null,
    liveness_lease_end: s.liveness_lease_end ?? null,
    last_role_is_user: s.last_role_is_user ?? null,
    auq_open: s.auq_open ?? null,
    daemon_alive_until: s.daemon_alive_until ?? null,
    producing_until: s.producing_until ?? null,
    open_tasks: s.open_tasks ?? null,
    open_tasks_at: s.open_tasks_at ?? null,
  };
}

export type RowPlacementEntry = {
  epoch: number;
  live: string;
  asking: boolean;
  bucket: InboxBucket;
  work_state: WorkState;
};

const _rowPlacementCache = new WeakMap<object, RowPlacementEntry>();

export function liveKeyOf(live: LiveFacts): string {
  return `${live.agent_status ?? ""}|${live.is_idle ? 1 : 0}${live.is_unresponsive ? 1 : 0}${live.awaiting_input ? 1 : 0}`;
}

export function sharedPlacementOf(
  s: InboxSession,
  live: LiveFacts,
  asking: boolean,
  epoch: number,
): RowPlacementEntry {
  const key = liveKeyOf(live);
  const hit = _rowPlacementCache.get(s);
  if (hit && hit.epoch === epoch && hit.live === key && hit.asking === asking)
    return hit;
  const p = placeProjectableRow(projectableRowOf(s, live), asking, epoch);
  const entry: RowPlacementEntry = {
    epoch,
    live: key,
    asking,
    bucket: p.bucket,
    work_state: p.work_state,
  };
  _rowPlacementCache.set(s, entry);
  return entry;
}

export type RailPlacement = { bucket: InboxBucket; state: WorkState };

const _railRowCache = new WeakMap<object, { key: string; p: RailPlacement }>();

export function railRowPlacement(s: InboxSession, now: number): RailPlacement {
  const live = deriveLiveAt(liveFactsOf(s), now);
  const epoch = inboxEpoch(now);
  const key = `${epoch}|${liveKeyOf(live)}`;
  const hit = _railRowCache.get(s);
  if (hit && hit.key === key) return hit.p;
  const placed = placeProjectableRow(projectableRowOf(s, live), false, epoch);
  const p: RailPlacement = { bucket: placed.bucket, state: placed.work_state };
  _railRowCache.set(s, { key, p });
  return p;
}
