import { admitLiveOnDevice } from "./session-admission.state";
// Pure heartbeat rules for managed_sessions rows: no reads, no writes.
import {
  ACTIVE_AGENT_STATUSES,
  HEARTBEAT_REFRESH_MS,
  HEARTBEAT_ALIVE_MS,
  type AgentStatus,
} from "@codecast/sessions/agentStatus";

import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import type { NoticeKind } from "@codecast/hosted-assistant/assistant";
import {
  clearedThreadStateFields,
  type ThreadStateStatus,
} from "@codecast/sessions/threadState";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { pendingQueueRelinkOwner } from "./pending-queue-relink.state";
import type { StartHold } from "@codecast/sessions/crash-loop-hold";
import { isSharedBlockerWaitText } from "@codecast/sessions/shared-blocker";
import { statusWriteIsStale, type StatusStamps } from "./heartbeatPatch";
import { heartbeatRow, resolveHeartbeat } from "./sessionHeartbeat";

// Shared by heartbeat + heartbeatBatch: compute one session's heartbeat patch.
// The heartbeat carries the daemon's current
// agent_status so the server self-heals a dropped transition — but only
// overwrites when the incoming client_ts isn't older than the last applied write
// time, and only advances agent_status_updated_at on an ACTUAL status change
// (the heartbeat re-sends the current status, so bumping it unconditionally
// would track "last heard" instead of "entered this status", which idle
// detection depends on).
// Refresh last_heartbeat at most this often (HEARTBEAT_REFRESH_MS, owned by
// @codecast/sessions/agentStatus because the liveness window is derived from it).
// The throttle means the stamp advances on the first flush PAST it, not on the
// flush cadence: 60s apart in steady state and 85s behind a late flush, which
// is why HEARTBEAT_ALIVE_MS is derived from this number rather than guessed
// alongside it. A status change and an ACTIVE reassertion persist their
// ordering stamp immediately: a reasserted "working" must defeat a delayed
// older park write. A SETTLED reassertion (idle, done, stopped, dormant,
// hibernated) rides the same throttle as last_heartbeat: every beat carries a
// fresh client_ts, so stamping each one wrote every settled session's row on
// every 30s flush and re-ran each subscription that reads it (89k row writes
// an hour across 810 sessions, 707 of them settled, 2026-11-10).

// Returns null when neither status ordering nor heartbeat freshness advances.
export function buildHeartbeatPatch(
  session: StatusStamps & { last_heartbeat?: number },
  agentStatus: string | undefined,
  clientTs: number | undefined,
  now: number,
): Record<string, any> | null {
  const patch: Record<string, any> = {};
  let statusChanged = false;
  // oxfmt-ignore
  const heartbeatStale = !session.last_heartbeat || now - session.last_heartbeat > HEARTBEAT_REFRESH_MS;
  if (agentStatus) {
    const tsStale = statusWriteIsStale(session, agentStatus, clientTs);
    const settledReassertion =
      agentStatus === session.agent_status &&
      !ACTIVE_AGENT_STATUSES.has(agentStatus);
    if (
      !tsStale &&
      (clientTs ?? now) > (session.agent_status_write_at ?? 0) &&
      (!settledReassertion || heartbeatStale)
    ) {
      patch.agent_status_write_at = clientTs ?? now;
    }
    // Only write agent_status when it actually changes — re-writing the same
    // value is a no-op mutation that still invalidates every reader.
    if (!tsStale && agentStatus !== session.agent_status) {
      patch.agent_status = agentStatus;
      patch.agent_status_updated_at = clientTs || now;
      // A new status is a new settle; the boundary claim described the old one
      // (ct-49533). undefined deletes the field.
      patch.agent_status_boundary = undefined;
      statusChanged = true;
    }
  }
  if (statusChanged || heartbeatStale) {
    patch.last_heartbeat = now;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

export async function applyHeartbeat(
  ctx: MutationCtx,
  session: Doc<"managed_sessions">,
  agentStatus: string | undefined,
  clientTs: number | undefined,
  now: number,
) {
  const row = await heartbeatRow(ctx, session._id);
  const lastHeartbeat = resolveHeartbeat(session, row?.heartbeat_at);
  const patch = buildHeartbeatPatch(
    {
      ...session,
      agent_status_write_at: heartbeatOrderingStamp(session, row),
      last_heartbeat: lastHeartbeat,
    },
    agentStatus,
    clientTs,
    now,
  );
  const at = patch?.last_heartbeat ?? lastHeartbeat;
  await persistSessionHeartbeat(
    ctx,
    session._id,
    session.user_id,
    row,
    at,
    patch?.agent_status_write_at,
  );
  const status = patch?.agent_status;
  const lease =
    !session.hosted &&
    (!session.liveness_lease || session.liveness_lease.expired)
      ? await startInboxLease(ctx, session, at, now)
      : undefined;
  if (status || lease) {
    await ctx.db.patch(session._id, {
      ...(status && {
        agent_status: status,
        last_heartbeat: at,
        agent_status_updated_at: patch?.agent_status_updated_at,
        agent_status_boundary: undefined,
      }),
      ...(lease && { ...lease, last_heartbeat: at }),
    });
  }
  return patch;
}

function heartbeatOrderingStamp(
  session: Doc<"managed_sessions">,
  heartbeat: Doc<"session_heartbeats"> | null,
) {
  const side = heartbeat?.agent_status_write_at;
  return side === undefined
    ? session.agent_status_write_at
    : Math.max(
        side,
        session.agent_status_write_at ?? session.agent_status_updated_at ?? 0,
      );
}

export async function writeSessionHeartbeat(
  ctx: Pick<MutationCtx, "db">,
  id: Id<"managed_sessions">,
  userId: Id<"users">,
  at: number,
) {
  const row = await heartbeatRow(ctx, id);
  await persistSessionHeartbeat(ctx, id, userId, row, at);
}

async function persistSessionHeartbeat(
  ctx: Pick<MutationCtx, "db">,
  id: Id<"managed_sessions">,
  userId: Id<"users">,
  row: Doc<"session_heartbeats"> | null,
  at: number,
  writeAt?: number,
) {
  if (!row) {
    await ctx.db.insert("session_heartbeats", {
      managed_session_id: id,
      user_id: userId,
      heartbeat_at: at,
      ...(writeAt !== undefined && { agent_status_write_at: writeAt }),
    });
  } else {
    const advance =
      writeAt !== undefined && writeAt > (row.agent_status_write_at ?? 0);
    if (row.heartbeat_at !== at || advance) {
      await ctx.db.patch(row._id, {
        ...(row.heartbeat_at !== at && { heartbeat_at: at }),
        ...(advance && { agent_status_write_at: writeAt }),
      });
    }
  }
}

export async function startInboxLease(
  ctx: Pick<MutationCtx, "scheduler">,
  {
    _id: id,
    hosted,
    liveness_lease_generation: previousGeneration = 0,
  }: Pick<
    Doc<"managed_sessions">,
    "_id" | "hosted" | "liveness_lease_generation"
  >,
  heartbeat: number,
  now: number,
) {
  if (hosted) return undefined;
  const end = heartbeat + HEARTBEAT_ALIVE_MS;
  if (end <= now) return undefined;
  const generation = previousGeneration + 1;
  await ctx.scheduler.runAfter(
    end - now,
    internal.managedSessions.checkInboxLivenessLease,
    { id, end, generation },
  );
  return {
    liveness_lease: { end, expired: false },
    liveness_lease_generation: generation,
  };
}

export async function checkInboxLease(
  ctx: MutationCtx,
  id: Id<"managed_sessions">,
  end: number,
  generation?: number,
): Promise<void> {
  const session = await ctx.db.get(id);
  if (
    session?.hosted ||
    session?.liveness_lease?.end !== end ||
    session.liveness_lease.expired ||
    session.liveness_lease_generation !== generation
  )
    return;
  const row = await heartbeatRow(ctx, id);
  const latest = resolveHeartbeat(session, row?.heartbeat_at);
  const now = Date.now();
  const remaining = latest + HEARTBEAT_ALIVE_MS - now;
  if (remaining > 0) {
    await ctx.scheduler.runAfter(
      remaining,
      internal.managedSessions.checkInboxLivenessLease,
      { id, end, generation },
    );
    return;
  }
  await ctx.db.patch(id, {
    last_heartbeat: latest,
    liveness_lease: { end: latest + HEARTBEAT_ALIVE_MS, expired: true },
  });
}

export type AgentStatusWrite = {
  conversation_id: Id<"conversations">;
  agent_status: AgentStatus;
  client_ts?: number;
  permission_mode?: Doc<"managed_sessions">["permission_mode"];
  open_tasks?: Doc<"managed_sessions">["open_tasks"];
  presumed?: boolean;
  hibernated_at?: number | null;
  session_boundary?: boolean;
  turn_completed_at?: number;
};

export async function writeAgentStatus(
  ctx: MutationCtx,
  session: Doc<"managed_sessions">,
  args: AgentStatusWrite,
  conversation?: Doc<"conversations"> | null,
) {
  if (statusWriteIsStale(session, args.agent_status, args.client_ts))
    return null;
  const active = ACTIVE_AGENT_STATUSES.has(args.agent_status);
  const row = await heartbeatRow(ctx, session._id);
  if (
    statusWriteIsStale(
      session,
      args.agent_status,
      args.client_ts,
      row?.agent_status_write_at,
    )
  )
    return null;
  const now = Date.now();
  const patch: Record<string, any> = {
    agent_status: args.agent_status,
    agent_status_boundary: args.session_boundary === true ? true : undefined,
  };
  if (args.turn_completed_at !== undefined) {
    patch.turn_completed_at = args.turn_completed_at;
  }

  if (args.permission_mode !== undefined) {
    patch.permission_mode = args.permission_mode;
  }
  if (args.hibernated_at !== undefined) {
    patch.hibernated_at =
      args.hibernated_at === null ? undefined : args.hibernated_at;
  }
  if (args.open_tasks !== undefined) {
    patch.open_tasks = args.open_tasks;
    patch.open_tasks_at = Date.now();
  }

  if (args.agent_status !== session.agent_status) {
    patch.agent_status_updated_at = args.client_ts ?? Date.now();
  }
  if (
    conversation?.start_hold &&
    !session.hosted &&
    args.turn_completed_at !== undefined &&
    args.turn_completed_at > (session.turn_completed_at ?? 0)
  )
    await clearStartHold(ctx, conversation);

  const at = active ? now : resolveHeartbeat(session, row?.heartbeat_at);
  const writeAt = args.client_ts ?? now;
  if (!active && session.liveness_lease_generation === undefined)
    patch.agent_status_write_at = writeAt;
  await persistSessionHeartbeat(
    ctx,
    session._id,
    session.user_id,
    row,
    at,
    writeAt,
  );
  if (active) {
    patch.last_heartbeat = at;
    if (
      !session.hosted &&
      (!session.liveness_lease || session.liveness_lease.expired)
    ) {
      const lease = await startInboxLease(ctx, session, at, now);
      Object.assign(patch, lease ?? { liveness_lease: undefined });
    }
  }

  if (Object.keys(patch).length > 0) {
    await ctx.db.patch(session._id, patch);
  }

  return patch;
}

export function writeInferredAgentStatus(
  ctx: Pick<MutationCtx, "db">,
  id: Id<"managed_sessions">,
  status: AgentStatus,
) {
  return ctx.db.patch(id, {
    agent_status: status,
    agent_status_updated_at: Date.now(),
  });
}

export async function ensureHostedManagedSession(
  ctx: MutationCtx,
  conversation: Doc<"conversations">,
): Promise<Doc<"managed_sessions">> {
  if (!isHostedAgentType(conversation.agent_type)) {
    throw new Error(
      "Only a hosted assistant conversation has a hosted status row",
    );
  }
  const existing = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) =>
      q.eq("conversation_id", conversation._id),
    )
    .first();
  if (existing) {
    if (existing.hosted) return existing;
    await ctx.db.patch(existing._id, { hosted: true });
    return { ...existing, hosted: true };
  }
  const now = Date.now();
  const id = await ctx.db.insert("managed_sessions", {
    session_id: conversation.session_id,
    conversation_id: conversation._id,
    user_id: conversation.user_id,
    pid: 0,
    started_at: now,
    last_heartbeat: 0,
    agent_status: "idle",
    agent_status_updated_at: now,
    hosted: true,
  });
  await writeSessionHeartbeat(ctx, id, conversation.user_id, 0);
  return (await ctx.db.get(id))!;
}

type HostedTurnFields = Omit<Doc<"assistant_turns">, "_id" | "_creationTime">;

export function insertHostedTurn(ctx: MutationCtx, fields: HostedTurnFields) {
  return ctx.db.insert("assistant_turns", fields);
}

export function patchHostedTurnStatus(
  ctx: MutationCtx,
  id: Id<"assistant_turns">,
  fields: Pick<HostedTurnFields, "status"> & Partial<HostedTurnFields>,
) {
  return ctx.db.patch(id, fields);
}

export function writeHostedStop(
  ctx: MutationCtx,
  id: Id<"conversations">,
  kind: NoticeKind | undefined,
) {
  return ctx.db.patch(id, { hosted_stop: kind });
}

export async function writeThreadState(
  ctx: MutationCtx,
  conv: Pick<Doc<"conversations">, "_id" | "message_count">,
  text: string,
  status: ThreadStateStatus,
  result?: string | null,
) {
  const at = Date.now();
  await ctx.db.patch(conv._id, {
    thread_state: text,
    thread_state_at: at,
    thread_state_msg_count: conv.message_count ?? 0,
    thread_state_status: status,
    thread_state_result: result ?? undefined,
    thread_state_result_at: result ? at : undefined,
  });
  return at;
}

export async function writeStartHold(
  ctx: Pick<MutationCtx, "db">,
  conv: Pick<Doc<"conversations">, "_id" | "message_count">,
  hold: StartHold,
  needsInput?: { text: string; at: number },
): Promise<StartHold> {
  if (!needsInput) {
    await ctx.db.patch(conv._id, { start_hold: hold });
    return hold;
  }
  const next = { ...hold, needs_input_at: needsInput.at };
  await ctx.db.patch(conv._id, {
    start_hold: next,
    thread_state: needsInput.text,
    thread_state_at: needsInput.at,
    thread_state_msg_count: conv.message_count ?? 0,
    thread_state_status: "blocked",
    thread_state_result: undefined,
    thread_state_result_at: undefined,
  });
  return next;
}

export async function clearStartHold(
  ctx: Pick<MutationCtx, "db">,
  target: Id<"conversations"> | Doc<"conversations">,
): Promise<boolean> {
  const conv = typeof target === "string" ? await ctx.db.get(target) : target;
  const hold = conv?.start_hold;
  if (!conv || !hold) return false;
  const ownsThreadState =
    hold.needs_input_at !== undefined &&
    conv.thread_state_at === hold.needs_input_at;
  await ctx.db.patch(conv._id, {
    start_hold: undefined,
    ...(ownsThreadState ? clearedThreadStateFields() : {}),
  });
  return true;
}

export async function releaseStartHold(
  ctx: Pick<MutationCtx, "db">,
  conv: Doc<"conversations">,
): Promise<void> {
  const hold = conv.start_hold;
  if (!hold) return;
  const ownsThreadState =
    hold.needs_input_at !== undefined &&
    conv.thread_state_at === hold.needs_input_at;
  await ctx.db.patch(conv._id, {
    start_hold: { ...hold, recheck_at: undefined, needs_input_at: undefined },
    ...(ownsThreadState ? clearedThreadStateFields() : {}),
  });
}

export async function clearSharedBlockerWait(
  ctx: Pick<MutationCtx, "db">,
  conv: Doc<"conversations">,
): Promise<boolean> {
  if (
    conv.thread_state_status !== "dormant" ||
    !isSharedBlockerWaitText(conv.thread_state)
  )
    return false;
  await ctx.db.patch(conv._id, clearedThreadStateFields());
  return true;
}

export function clearThreadState(
  ctx: Pick<MutationCtx, "db">,
  id: Id<"conversations">,
) {
  return ctx.db.patch(id, clearedThreadStateFields());
}

type ConversationFields = Omit<Doc<"conversations">, "_id" | "_creationTime">;
type HideStamp = "inbox_killed_at" | "inbox_dismissed_at" | "inbox_closed_at";
type LifecycleAdmissionField =
  | HideStamp
  | "owner_device_id"
  | "cloud_placement"
  | "seat_owner_id";
type LifecyclePatch = Omit<
  Partial<ConversationFields>,
  LifecycleAdmissionField | "status"
> & {
  status?: Exclude<ConversationFields["status"], "active">;
};

type HideFields = Pick<LifecyclePatch, "status" | "execution_stopped">;

export function stampConversationHide<Fields extends HideFields>(
  ctx: Pick<MutationCtx, "db">,
  id: Id<"conversations">,
  field: HideStamp,
  at: number,
  fields?: Fields & Record<Exclude<keyof Fields, keyof HideFields>, never>,
) {
  return ctx.db.patch(id, { ...fields, [field]: at });
}

export function patchConversationLifecycle<Fields extends LifecyclePatch>(
  ctx: {
    db: {
      patch(
        id: Id<"conversations">,
        fields: Partial<ConversationFields>,
      ): Promise<void>;
    };
  },
  id: Id<"conversations">,
  fields: Fields &
    Record<Extract<keyof Fields, LifecycleAdmissionField>, never>,
  probe?: ConversationFields["agent_status_probe"],
) {
  return ctx.db.patch(
    id,
    probe ? { ...fields, agent_status_probe: probe } : fields,
  );
}

export type PlainConversationFields = Omit<
  ConversationFields,
  | "owner_device_id"
  | "seat_owner_id"
  | "cloud_placement"
  | "inbox_killed_at"
  | "inbox_dismissed_at"
  | "inbox_closed_at"
  | "parent_conversation_id"
  | "parent_message_uuid"
>;

export async function insertConversationWithStatus<
  Fields extends PlainConversationFields,
>(
  ctx: Pick<MutationCtx, "db">,
  fields: Fields & Record<Extract<"seat_owner_id", keyof Fields>, never>,
) {
  return (await admitLiveOnDevice(ctx, null, { kind: "place", fields }))
    .conversationId;
}

type PendingMessageFields = Omit<
  Doc<"pending_messages">,
  "_id" | "_creationTime"
>;

type PendingStatusTarget = Pick<
  Doc<"pending_messages">,
  "_id" | "conversation_id" | "delivery_protocol_version"
> & { status: string; _creationTime?: number };

export async function writePendingStatus(
  ctx: Pick<MutationCtx, "db">,
  target: Id<"pending_messages"> | PendingStatusTarget,
  fields: Pick<PendingMessageFields, "status"> & Partial<PendingMessageFields>,
) {
  const id = typeof target === "string" ? target : target._id;
  if (fields.status === "delivered" || fields.status === "cancelled") {
    const row =
      typeof target === "string" || target._creationTime === undefined
        ? await ctx.db.get(id)
        : target;
    const owner = row && (await pendingQueueRelinkOwner(ctx.db, row));
    if (owner) return ctx.db.patch(id, { ...fields, owner_user_id: owner });
  }
  return ctx.db.patch(id, fields);
}
