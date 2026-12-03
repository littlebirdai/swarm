import {
  roleAssigneeInfo,
  sameAssigneeInfo,
  type AssigneeInfo as ResolvedAssignee,
  type AssigneeRole,
} from "./orgAssignee";

export type Member = {
  _id: string;
  name?: string;
  email?: string;
  image?: string;
  github_avatar_url?: string;
  github_username?: string;
};
export type AssigneeInfo = ResolvedAssignee | null;

/**
 * What we call a person. ONE rule, so a teammate with a GitHub handle and no
 * display name is not "sarah" in chat and "sarah@example.com" on every task and
 * doc chip. Chat's lib/chatViews calls this too.
 */
export function memberDisplayName(
  m: Member | null | undefined,
  fallback = "Unknown",
): string {
  return m?.name || m?.github_username || m?.email || fallback;
}

/** Their face: an uploaded image, else whatever GitHub has. */
export function memberAvatarUrl(
  m: Member | null | undefined,
): string | undefined {
  return m?.image || m?.github_avatar_url;
}

/**
 * Resolve a task/doc assignee's display info from the live team roster, keyed by
 * the (optimistically-updated) assignee id. The server-enriched `fallback` is
 * used only for ids not in the local roster, so a just-reassigned task shows the
 * right person instantly while anyone outside the roster still renders.
 */
export function resolveAssigneeInfo(
  assignee: string | null | undefined,
  fallback: any,
  teamMembers: Member[] | null | undefined,
  currentUser: Member | null | undefined,
  roles?: readonly AssigneeRole[] | null,
): AssigneeInfo {
  if (!assignee) return null;
  const m = teamMembers?.find((x) => x && x._id === assignee);
  if (m)
    return {
      name: memberDisplayName(m),
      image: memberAvatarUrl(m),
      github_username: m.github_username,
    };
  // A role owns the task (org-roles-run-work.md R5): its face, name and handle
  // come from the org tree slice, so a rename or a new face shows on every task
  // at once, and a task just handed to a role shows it before the server echo.
  const role = roles?.find((r) => r && String(r._id) === assignee);
  if (role) return roleAssigneeInfo(role);
  if (currentUser && (assignee === currentUser._id || assignee === "me")) {
    return {
      name: memberDisplayName(currentUser),
      image: memberAvatarUrl(currentUser),
      github_username: currentUser.github_username,
    };
  }
  if (fallback) return fallback;
  // A bare name typed by hand ("Priya") names a person; an id nobody here can
  // resolve (a teammate who left, a role since removed) names nobody rather
  // than a 32 character string.
  return isEntityId(assignee) ? null : { name: String(assignee) };
}

export const isEntityId = (value: string): boolean =>
  /^[a-z0-9]{32}$/.test(value);

/** What a surface prints for an assignee key: the resolved name, the bare
 *  name a person typed, or, for an id nobody here can resolve, a phrase that
 *  says so instead of the id. */
export function assigneeLabelOf(
  key: string,
  info: { name: string } | null | undefined,
): string {
  if (info?.name) return info.name;
  return isEntityId(key) ? "Outside the team" : key;
}

/**
 * Is this cached session a TEAMMATE's (injected by viewing/searching), not the
 * current user's own? The ownership signal is split across the session row and
 * the conversation meta, and either may be missing — a thin injected row can
 * carry no user_id at all while conversations[id].is_own (the access resolver's
 * verdict, written on every view) knows the truth. Every consumer that needs
 * ownership (author chip, stash/kill semantics) MUST resolve through here;
 * checking session.user_id alone misses exactly those thin rows.
 *
 * Precedence: conv.is_own true / session owned_by_me / owner match (any positive
 * ownership signal wins — a session ASSIGNED to me is mine to triage even though
 * another account runs it) → conv.is_own false → user_id vs me → source-provided
 * author_name (team sources null it for own sessions) → assume mine.
 *
 * owned_by_me outranks a NEGATIVE is_own verdict deliberately: is_own is stamped
 * on view, owned_by_me on every inbox delivery — after "assign to me" the meta
 * from a pre-assignment view is stale exactly when the flag is fresh.
 *
 * This answers "whose ACCOUNT is this", not "whose inbox is it in". A session I
 * run and then assign to a teammate is still mine by this test — it keeps its
 * owner controls and its author chip — and leaves my inbox through the scope
 * rule instead (isForeignRow, which adds isAssignedAwayFromViewer).
 */
export function isForeignSession(
  session: {
    user_id?: string;
    author_name?: string | null;
    owned_by_me?: boolean;
    owner_user_id?: string | null;
  },
  conv: { user_id?: string; is_own?: boolean } | null | undefined,
  myId: string | null | undefined,
): boolean {
  // A co-owner seat is mine whatever the assignment says.
  if (session.owned_by_me) return false;
  // Assignment decides whose session this is, ahead of "I started it": a
  // session handed to someone else leaves the runner's inbox, so the runner
  // reads it as another person's even though they ran it.
  if (myId && session.owner_user_id) return session.owner_user_id !== myId;
  if (conv?.is_own === true) return false;
  if (conv?.is_own === false) return true;
  const uid = session.user_id ?? conv?.user_id;
  if (uid && myId) return uid !== myId;
  return !!session.author_name; // no ownership signal (or "me" unknown) → assume mine
}

/**
 * Aggregate a plan's progress counts from a task list, mirroring the server's
 * recalcProgress so an optimistic status change moves the bar instantly.
 * Dropped tasks are excluded from the total (matching the server).
 */
export function computePlanProgress(
  tasks: Array<{ status?: string }> | null | undefined,
): { total: number; done: number; in_progress: number; open: number } {
  let total = 0,
    done = 0,
    in_progress = 0,
    open = 0;
  for (const t of tasks || []) {
    if (t.status === "dropped") continue;
    total++;
    if (t.status === "done") done++;
    else if (t.status === "in_progress" || t.status === "in_review")
      in_progress++;
    else if (t.status === "open" || t.status === "backlog") open++;
  }
  return { total, done, in_progress, open };
}

// The raw, user-editable fields the store owns authoritatively. When overlaying a
// live store task onto a server snapshot we copy exactly these (so the snapshot's
// server-only enrichment — origin_session, session_count, etc. — is preserved).
// blocked_by and waits carry the task graph, so a plan graph shows a blocker or
// wait the moment it is edited (task-graph.md TG12).
const LIVE_TASK_FIELDS = [
  "status",
  "priority",
  "title",
  "assignee",
  "labels",
  "execution_status",
  "description",
  "updated_at",
  "blocked_by",
  "waits",
] as const;

// A list field from the store and the same list from a server snapshot are two
// arrays even when equal, so lists compare by content: a reference check would
// rebuild every row on every pass.
const sameField = (a: unknown, b: unknown) =>
  a === b ||
  (Array.isArray(a) &&
    Array.isArray(b) &&
    JSON.stringify(a) === JSON.stringify(b));

/**
 * Overlay live store tasks onto a server-query snapshot (e.g. plan.tasks), so a
 * view bound to the snapshot reflects optimistic edits immediately. Keeps the
 * snapshot's server-only fields, applies the store's authoritative raw fields,
 * and re-derives assignee_info from the live roster. Returns the snapshot row
 * unchanged (same reference) when nothing diverges, to preserve memoization.
 */
export function mergeLiveTasks(
  snapshotTasks: any[] | null | undefined,
  storeTasks: Record<string, any>,
  teamMembers?: Member[] | null,
  currentUser?: Member | null,
  roles?: readonly AssigneeRole[] | null,
): any[] {
  if (!Array.isArray(snapshotTasks)) return snapshotTasks as any;
  return snapshotTasks.map((t) => {
    const live = storeTasks[t._id];
    const assignee = live ? live.assignee : t.assignee;
    const assignee_info = resolveAssigneeInfo(
      assignee,
      t.assignee_info,
      teamMembers,
      currentUser,
      roles,
    );
    let merged = sameAssigneeInfo(assignee_info, t.assignee_info)
      ? t
      : { ...t, assignee_info };
    if (live) {
      for (const f of LIVE_TASK_FIELDS) {
        if (live[f] !== undefined && !sameField(live[f], t[f])) {
          if (merged === t) merged = { ...t, assignee_info };
          merged[f] = live[f];
        }
      }
    }
    return merged;
  });
}
