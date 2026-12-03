import { isConvexId } from "@codecast/entities";
import { agentStatusAt } from "@codecast/inbox/session-liveness";
import { BLOCKED_REVIVE_TTL_MS } from "../../inbox-overlays";
import type { InboxSession } from "../../inbox-store";
import { liveKeyOf, projectableRowOf } from "./row-adapters";
import {
  isSubagentConversation,
  isAgentSpawnedConversation,
  nestParentIdOf,
} from "@codecast/convex/convex/ccAccountsShared";
import {
  isHardBlocked,
  rowArmedHomes,
  type InboxBucket,
  type LiveFacts,
  placeProjectableRow,
  inboxEpoch,
  commandsSession,
  isUnderRole,
} from "@codecast/inbox/inboxProjection";
import { ACTIVE_AGENT_STATUSES } from "@codecast/sessions/agentStatus";
import type { WorkState } from "@codecast/sessions/workState";

export function isSessionHidden(
  s: Pick<
    InboxSession,
    "inbox_dismissed_at" | "inbox_stashed_at" | "inbox_snoozed_until"
  >,
): boolean {
  return (
    !!s.inbox_dismissed_at ||
    !!s.inbox_stashed_at ||
    (s.inbox_snoozed_until ?? 0) > Date.now()
  );
}

export type AgentStatusFacts = Pick<
  InboxSession,
  | "agent_status"
  | "updated_at"
  | "last_heartbeat"
  | "liveness_lease_end"
  | "open_tasks"
  | "open_tasks_at"
>;

export function isAgentActive(
  session: AgentStatusFacts,
  now = Date.now(),
): boolean {
  const status = agentStatusAt(session, now);
  return !!status && ACTIVE_AGENT_STATUSES.has(status);
}

export function showsBlockedBadge(
  pendingApiError: boolean | undefined,
  hasPendingSend: boolean,
  reviveRequestedAt: number | undefined,
  now: number,
): boolean {
  if (!pendingApiError || hasPendingSend) return false;
  return !(
    reviveRequestedAt != null && now - reviveRequestedAt < BLOCKED_REVIVE_TTL_MS
  );
}

export type SessionRestState = "needs_input" | "done" | "dormant";

export type SessionVerdict = {
  idle: boolean;
  waiting: boolean;
  rest: SessionRestState;
};

export function verdictOfWorkState(ws: WorkState): SessionVerdict {
  const waiting = ws === "needs_input" || ws === "done" || ws === "dormant";
  return {
    waiting,
    rest: waiting ? (ws as SessionRestState) : "needs_input",
    idle: ws !== "working",
  };
}

export function isSessionEffectivelyIdle(session: InboxSession): boolean {
  return classifySession(session).idle;
}

export function isSessionHardBlocked(
  session: AgentStatusFacts &
    Pick<
      InboxSession,
      | "_id"
      | "message_count"
      | "awaiting_input"
      | "is_unresponsive"
      | "pending_api_error"
      | "inbox_killed_at"
      | "thread_state_status"
      | "armed_trigger_kind"
      | "loop_state"
      | "agent_type"
      | "last_user_message"
      | "last_turn_allows_park"
    >,
  sessionsWithQueuedMessages?: Set<string>,
  now = Date.now(),
): boolean {
  if (sessionsWithQueuedMessages?.has(session._id)) return false;
  if (session.inbox_killed_at) return false;
  return isHardBlocked({
    awaitingInput: !!session.awaiting_input,
    pendingApiError: session.pending_api_error === true,
    agentStatus: agentStatusAt(session, now),
    messageCount: session.message_count ?? 0,
    isUnresponsive: !!session.is_unresponsive,
    declaredStatus: session.thread_state_status ?? null,

    hasPending: false,
    ...rowArmedHomes(
      {
        armed_trigger_kind: session.armed_trigger_kind ?? null,
        loop_state: session.loop_state ?? null,
        agent_type: session.agent_type,
        last_turn_allows_park: session.last_turn_allows_park ?? null,
        last_user_message: session.last_user_message ?? null,
      },
      now,
    ),
  });
}

type RowVerdict = { bucket: InboxBucket; work_state: WorkState };

const _placementCache = new WeakMap<object, { live: string; p: RowVerdict }>();

const _classifyCache = new WeakMap<RowVerdict, SessionVerdict>();

export function sessionPlacement(
  s: InboxSession,
  now = Date.now(),
): RowVerdict {
  const live: LiveFacts = {
    agent_status: agentStatusAt(s, now) ?? null,
    is_idle: !!s.is_idle,
    is_unresponsive: !!s.is_unresponsive,
    awaiting_input: !!s.awaiting_input,
    daemon_alive: !!s.is_connected,
  };
  const key = liveKeyOf(live);
  const hit = _placementCache.get(s);
  if (hit && hit.live === key) return hit.p;
  const p = placeProjectableRow(
    projectableRowOf(s, live),
    false,
    inboxEpoch(s.updated_at ?? 0),
  );
  _placementCache.set(s, { live: key, p });
  return p;
}

export function sessionWorkState(s: InboxSession, now = Date.now()): WorkState {
  return sessionPlacement(s, now).work_state;
}

export function classifySession(
  s: InboxSession,
  now = Date.now(),
): SessionVerdict {
  const p = sessionPlacement(s, now);
  let c = _classifyCache.get(p);
  if (!c) {
    c = verdictOfWorkState(p.work_state);
    _classifyCache.set(p, c);
  }
  return c;
}

export function getSessionRenderKey(
  session: Pick<InboxSession, "_id" | "session_id"> | null | undefined,
): string | null {
  if (!session) return null;
  return (session as InboxSession).session_id || session._id;
}

export function isSub(s: InboxSession): boolean {
  return isSubagentConversation(s) || isAgentSpawnedConversation(s);
}

export function isFork(s: InboxSession): boolean {
  return !!s.forked_from;
}

const WORKTREE_PATH_RE = /\/\.(?:codecast\/worktrees|conductor)\/([^/]+)/;

export function worktreeKeyOf(s: InboxSession): string | null {
  if (s.worktree_name) return s.worktree_name;
  const path = s.project_path || s.git_root || "";
  const m = path.match(WORKTREE_PATH_RE);
  return m ? m[1] : null;
}

export function orchestrationGroupLabelOf(s: InboxSession): string | null {
  if (s.active_plan) {
    const title = s.active_plan.title?.trim();
    return title
      ? `${s.active_plan.short_id} · ${title}`
      : s.active_plan.short_id;
  }
  const wt = worktreeKeyOf(s);
  return wt ? `⑂ ${wt}` : null;
}

export function claimsViewer(
  s: {
    user_id?: string | null;
    owned_by_me?: boolean;
    owner_user_id?: string | null;
  },
  meId: string,
): boolean {
  if (!s.user_id || s.user_id === meId) return false;
  return !!s.owned_by_me || s.owner_user_id === meId;
}

export function waitsOnViewer(
  s: Pick<InboxSession, "_id" | "user_id" | "owner_user_id">,
  meId: string | null,
): boolean {
  if (!isConvexId(s._id)) return true;
  return viewerCommandsSession(s, meId);
}

export function viewerCommandsSession(
  row:
    | {
        user_id?: string | { toString(): string } | null;
        owner_user_id?: string | { toString(): string } | null;
      }
    | null
    | undefined,
  meId: string | { toString(): string } | null | undefined,
): boolean {
  if (!row || meId == null || !row.user_id) return true;
  return commandsSession(row, meId);
}

export function isUnsentConversation(
  s: { message_count?: number; last_user_message?: string | null },
  sending = false,
): boolean {
  return !sending && !(s.message_count ?? 0) && !s.last_user_message;
}

export function isSpawnedWorker(s: InboxSession): boolean {
  if (nestParentIdOf(s) || isUnderRole(s)) return false;
  if (s.is_workflow_sub) return !!s.workflow_run_id;
  if (!s.spawned_by_conversation_id) return false;
  return !(s.agent_team_name && s.agent_name === "team-lead");
}

export function workerNeedsYou(
  bucket: InboxBucket | null | undefined,
): boolean {
  return bucket === "questions" || bucket === "needs_input";
}
