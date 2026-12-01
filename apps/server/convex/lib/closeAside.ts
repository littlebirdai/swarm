import { ownedLiveTurn } from "./owned-live-turn.rules";
import { heartbeatOf } from "./sessionHeartbeat";
// Close is dormancy, not retirement: it may stop an agent only when nothing is
// in flight. The web decides at the click (lib/sessionClose); this is the
// server's own read of the row, so a close the client guessed wrong never cuts
// a turn off or drops a wake. Both sides only gather facts and ask the shared
// closeInFlightReason. Pure reads, no writes.
import {
  cascadeTakesDownRow,
  closeInFlightReason,
  type InFlightFacts,
  isClosedSession,
} from "@codecast/inbox/closedSession";
import {
  deriveLiveAt,
  rowHeartbeatAliveAt,
} from "@codecast/inbox/inboxProjection";
import { HEARTBEAT_ALIVE_MS } from "@codecast/sessions/agentStatus";
import { isLoopFresh } from "@codecast/sessions/loopState";
import { openTasksVouchForWaiting } from "@codecast/sessions/openTasks";
import {
  isBlockedConversation,
  isCurrentBlock,
  nestParentIdOf,
} from "../ccAccountsShared";
import {
  countedTreeRows,
  isCounted,
  sessionTreeLineage,
  MAX_SESSION_NESTING_DEPTH,
} from "./session-nesting.rules";

// The nested group a hide of `lead` takes down with it (cleanup.ts
// cascadeHideToNestedChildren reads exactly this): Task subagents and
// agent-team teammates, newest first, the same bound on each index. The aside
// check reads the same list, so the two can never see different children.
export const NESTED_GROUP_SCAN = 200;
export async function nestedGroupOf(
  ctx: { db: any },
  lead: any,
): Promise<any[]> {
  const leadId = String(lead._id);
  const [taskSubs, spawned] = await Promise.all([
    ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q: any) =>
        q.eq("parent_conversation_id", lead._id),
      )
      .order("desc")
      .take(NESTED_GROUP_SCAN),
    ctx.db
      .query("conversations")
      .withIndex("by_spawned_by", (q: any) =>
        q.eq("spawned_by_conversation_id", lead._id),
      )
      .order("desc")
      .take(NESTED_GROUP_SCAN),
  ]);
  const seen = new Set<string>();
  const out: any[] = [];
  for (const child of [...taskSubs, ...spawned]) {
    const id = String(child._id);
    if (id === leadId || seen.has(id)) continue;
    seen.add(id);
    if (nestParentIdOf(child) === leadId) out.push(child);
  }
  return out;
}

function stillRunning(row: any): boolean {
  return (
    row.status !== "completed" && !row.inbox_killed_at && !isClosedSession(row)
  );
}

export async function nestedSubtreeOf(
  ctx: { db: any },
  lead: any,
  opts?: { runningParentsOnly?: boolean },
): Promise<any[]> {
  const seen = new Set<string>([String(lead._id)]);
  const out: any[] = [];
  let frontier: any[] = [lead];
  for (
    let level = 0;
    level < MAX_SESSION_NESTING_DEPTH && frontier.length > 0;
    level++
  ) {
    const next: any[] = [];
    for (const node of frontier) {
      for (const child of await nestedGroupOf(ctx, node)) {
        const id = String(child._id);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(child);
        if (!opts?.runningParentsOnly || stillRunning(child)) next.push(child);
      }
    }
    frontier = next;
  }
  return out;
}

export async function lifecycleDescendantsOf(ctx: { db: any }, lead: any) {
  const { root, depth } = await sessionTreeLineage(ctx.db, lead);
  const [subtree, counted] = await Promise.all([
    nestedSubtreeOf(ctx, lead),
    countedTreeRows(ctx.db, root._id),
  ]);
  const known = new Set(subtree.map((row) => row._id));
  const rows = new Map();
  for (const row of counted) {
    if (row._id === lead._id) continue;
    if (
      depth === 0 ||
      known.has(row._id) ||
      row.parent_conversation_id === lead._id ||
      (depth === 1 &&
        row.parent_conversation_id &&
        (await ctx.db.get(row.parent_conversation_id))
          ?.parent_conversation_id === lead._id)
    )
      rows.set(row._id, row);
  }
  for (const row of subtree) {
    if (!rows.has(row._id)) rows.set(row._id, row);
  }
  return [...rows.values()];
}

async function closeGroup(ctx: { db: any }, lead: any) {
  const { root } = await sessionTreeLineage(ctx.db, lead);
  const immediate = await nestedGroupOf(ctx, lead);
  const tree = await countedTreeRows(ctx.db, root._id);
  const children = new Set(immediate.map((row) => row._id));
  const descendants =
    root._id === lead._id
      ? tree
      : tree.filter(
          (row) =>
            row.parent_conversation_id === lead._id ||
            children.has(row.parent_conversation_id),
        );
  return [
    ...new Map(
      [...descendants, ...immediate].map((row) => [row._id, row]),
    ).values(),
  ];
}

export function nestedGroupForHide(
  ctx: { db: any },
  lead: any,
  field: "inbox_dismissed_at" | "inbox_stashed_at",
  close = false,
): Promise<any[]> {
  return field === "inbox_dismissed_at"
    ? close
      ? closeGroup(ctx, lead)
      : lifecycleDescendantsOf(ctx, lead)
    : nestedGroupOf(ctx, lead);
}

/** Whether a hide of a lead takes this member of its nested group down (the
 *  cascade's own per-child rule, cleanup.ts cascadeHideToNestedChildren). The
 *  aside check scans exactly the members this admits, so a close is set aside
 *  for precisely the children it would otherwise stop. */
export function cascadeTakesDown(
  child: any,
  field: "inbox_dismissed_at" | "inbox_stashed_at",
  opts?: { forceKill?: boolean; close?: boolean },
): boolean {
  return cascadeTakesDownRow(child, field, {
    ...opts,
    queued: !!child.has_pending_messages,
  });
}

/** Why a close must set this conversation aside (stash) instead of stopping
 *  it: itself in flight, or "nested" when a member of its nested group the
 *  close would take down is. Null when stopping it and its group loses nothing.
 *  It runs inside the gesture's mutation, so a member is judged by what its
 *  row says before anything is read for it, and one that has finished costs no
 *  reads (a lead with hundreds of finished subagents once timed this out). */
export async function closeSetsAsideOnServer(
  ctx: { db: any },
  conv: any,
  now: number,
  opts?: { forceKill?: boolean },
): Promise<string | null> {
  const row = rowInFlightFacts(conv, now);
  const own = isCounted(conv)
    ? closeInFlightReason(await inFlightFactsOnServer(ctx, conv, now))
    : closeInFlightReason({
        ...row,
        inProcessRun: false,
        turnLive: false,
        awaitingInput: false,
        openBackgroundWork: false,
      });
  if (own) return own;
  for (const child of await closeGroup(ctx, conv)) {
    if (
      !cascadeTakesDown(child, "inbox_dismissed_at", {
        forceKill: opts?.forceKill,
        close: true,
      })
    )
      continue;
    const row = rowInFlightFacts(child, now);
    if (row.queued || row.loopFresh || row.limitParked || row.fleetQueued)
      return "nested";
    // Finished, nothing queued, no loop: no process, no wake, nothing to read.
    if (!isCounted(child)) continue;
    if (closeInFlightReason(await inFlightFactsOnServer(ctx, child, now)))
      return "nested";
  }
  return null;
}

// The facts a row carries itself: no reads.
function rowInFlightFacts(
  conv: any,
  now: number,
): Pick<InFlightFacts, "queued" | "loopFresh" | "limitParked" | "fleetQueued"> {
  return {
    queued: !!conv.has_pending_messages,
    loopFresh: !!conv.loop_state && isLoopFresh(conv.loop_state, now),
    // The pre-close row: a close is the dismissal isBlockedConversation would exclude.
    limitParked:
      isBlockedConversation({ ...conv, inbox_dismissed_at: undefined }) &&
      isCurrentBlock(conv, now),
    fleetQueued: conv.subagent_slot === "queued",
  };
}

/** A message still waiting to reach this session: a wake a close never holds
 *  back (getConversationLifecycle's `closed` reads it too). */
export async function hasDeliverableMessage(
  ctx: { db: any },
  convId: any,
): Promise<boolean> {
  for (const status of ["pending", "injected", "failed"] as const) {
    const row = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_status", (q: any) =>
        q.eq("conversation_id", convId).eq("status", status),
      )
      .first();
    if (row) return true;
  }
  return false;
}

/** The shared in-flight facts of one conversation, from the database. */
export async function inFlightFactsOnServer(
  ctx: { db: any },
  conv: any,
  now: number,
): Promise<InFlightFacts> {
  const {
    queued: flagged,
    loopFresh,
    limitParked,
    fleetQueued,
  } = rowInFlightFacts(conv, now);
  const queued = flagged || (await hasDeliverableMessage(ctx, conv._id));
  let inProcessRun = false;
  if (conv.workflow_run_id) {
    const run = await ctx.db.get(conv.workflow_run_id);
    inProcessRun =
      run?.run_kind === "workflow" &&
      (run.status === "running" || run.status === "pending");
  }
  const owned = await ownedLiveTurn(ctx, conv, now);
  if (owned)
    return {
      queued: queued || owned.deliveryInFlight,
      loopFresh,
      inProcessRun,
      turnLive: owned.turn !== null,
      awaitingInput: Boolean(owned.turn?.prompt_ids.length),
      limitParked,
      openBackgroundWork: false,
      fleetQueued,
    };
  let turnLive = false;
  let awaitingInput = false;
  let openBackgroundWork = false;
  const managed = conv.message_count
    ? await ctx.db
        .query("managed_sessions")
        .withIndex("by_conversation_id", (q: any) =>
          q.eq("conversation_id", conv._id),
        )
        .first()
    : null;
  // No process behind it: nothing to cut off mid-turn.
  if (managed) {
    const lastHeartbeat = await heartbeatOf(ctx, managed);
    const live = deriveLiveAt(
      {
        status: conv.status,
        agent_type: conv.agent_type,
        updated_at: conv.updated_at ?? 0,
        message_count: conv.message_count,
        has_pending_messages: !!conv.has_pending_messages,
        agent_status: managed.agent_status ?? null,
        agent_status_updated_at: managed.agent_status_updated_at ?? null,
        last_heartbeat: lastHeartbeat,
        daemon_alive_until: lastHeartbeat + HEARTBEAT_ALIVE_MS,
        last_role_is_user: conv.last_message_role === "user",
        open_tasks: managed.open_tasks ?? null,
        open_tasks_at: managed.open_tasks_at ?? null,
      },
      now,
    );
    turnLive = !live.is_idle;
    // oxfmt-ignore
    openBackgroundWork = openTasksVouchForWaiting(managed.open_tasks_at, managed.open_tasks?.length ?? 0, rowHeartbeatAliveAt({ last_heartbeat: lastHeartbeat }, now));
    awaitingInput =
      live.awaiting_input || managed.agent_status === "permission_blocked";
    if (!turnLive && !awaitingInput) {
      const newest = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q: any) =>
          q.eq("conversation_id", conv._id),
        )
        .order("desc")
        .first();
      awaitingInput =
        !!newest &&
        newest.role === "assistant" &&
        !!newest.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion");
    }
  }
  return {
    queued,
    loopFresh,
    inProcessRun,
    turnLive,
    awaitingInput,
    limitParked,
    openBackgroundWork,
    fleetQueued,
  };
}
