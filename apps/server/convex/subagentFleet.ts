// The subagent fleet (packages/agent-clients/src/subagentFleet.ts): how many workers a
// session and a machine run at once, the queue a spawn joins when either is
// full, and the merge of an isolated worker's changes into its parent's
// checkout when it finishes done.
//
// A worker's slot lives on its own row (`subagent_slot`). Three things move it:
//   spawn    spawn.createSessionFromCli files the row queued, then drains the
//            queue, which starts it at once when its limits have room
//   end      a done or blocked declaration (cast state, cast task done,
//            cast task handoff) or a kill frees the slot and drains again;
//            so does a turn that settles without one (atRest), because a
//            stopped worker waiting on its parent runs nothing
//   drain    starts every queued row the limits now admit, first in first out
// The merge rides the same end: a done worker with merge_back_on_done and a
// worktree gets a merge_back command on the machine that holds the worktree,
// which reports back here; blocked and killed workers keep their worktree, and
// the parent is told either way.
import { v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import {
  enqueueFreshLocalSession,
  launchPromptId,
} from "./lib/fenced-session-launch.state";
import { enqueuePendingMessage, formatSessionMessage } from "./pendingMessages";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "./inboxFilters";
import { type AgentClientId } from "@codecast/agent-clients/agentClients";
import { type AgentDefinitionSpec } from "@codecast/agents/agentDefinitions";
import {
  drainQueue,
  mergeBackNote,
  normalizeSubagentCaps,
  type MergeBackStatus,
  type SlotRow,
  type SubagentCaps,
  type SubagentOutcome,
} from "@codecast/agent-clients/subagentFleet";
import { ACTIVE_AGENT_STATUSES } from "@codecast/sessions/agentStatus";
import {
  decideStart,
  type MemoryBrakeSample,
  type StartDecision,
} from "@codecast/machines/memory-brake";
import { isCounted } from "./lib/session-nesting.rules";
import {
  admitLiveOnDevice,
  isAdmissionRefusal,
  type AdmissionGrant,
} from "./lib/session-admission.state";
import { startGate } from "@codecast/sessions/crash-loop-hold";
import { recordStartFailure } from "./lib/crash-loop-hold.state";
import {
  detachSharedBlocker,
  scheduleStartHoldRecheck,
} from "./lib/shared-blocker.state";

/** Everything a queued row needs to start later exactly as it would have now. */
export interface QueuedStart {
  agentType: AgentClientId;
  projectPath?: string;
  sessionId: string;
  isolated?: boolean;
  worktreeName?: string;
  model?: string;
  effort?: string;
  ccAccount?: string;
  targetDeviceId?: string | null;
  definition?: AgentDefinitionSpec;
  callerUserId?: string;
  prompt?: string;
  // Who the brief is from, when that is not the caller: the person whose send
  // started the spawning session's turn (actingPersonOf).
  briefFromUserId?: string;
  urgent?: boolean;
  background?: boolean;
  createdAt: number;
}

/** Start a spawned row: the start_session command and its seeded first turn. */
export async function startSpawnedSession(
  ctx: any,
  runnerUserId: Id<"users">,
  conversationId: Id<"conversations">,
  start: QueuedStart,
  freshPlacement?: AdmissionGrant,
): Promise<boolean> {
  const outcome = await enqueueFreshLocalSession(ctx, runnerUserId, {
    conversationId,
    freshPlacement,
    agentType: start.agentType,
    projectPath: start.projectPath,
    sessionId: start.sessionId,
    isolated: start.isolated,
    worktreeName: start.worktreeName,
    model: start.model,
    effort: start.effort,
    ccAccount: start.ccAccount,
    createdAt: start.createdAt,
    targetDeviceId: start.targetDeviceId ?? null,
    definition: start.definition,
    callerUserId: (start.callerUserId as Id<"users"> | undefined) ?? null,
    ...(start.background ? { background: true } : {}),
  });
  if (outcome === "failed") return false;
  // Seed the first turn as a plain user message (raw, not wrapped as a
  // session-message) over the pending-message rail the UI uses for a new
  // session's first message: delivered once the daemon spawns and the agent
  // is ready. Never before the start: a pending message on a row nobody runs
  // yet would bring the session up and walk past the queue.
  const prompt = (start.prompt ?? "").trim();
  if (prompt) {
    const conversation = await ctx.db.get(conversationId);
    const author = (start.briefFromUserId ??
      start.callerUserId ??
      runnerUserId) as Id<"users">;
    await enqueuePendingMessage(ctx, conversation, author, {
      content: prompt,
      client_id: launchPromptId(conversation, "spawn"),
    });
  }
  return true;
}

const SLOT_SCAN = 500;

function slotRowOf(doc: any): SlotRow {
  return {
    id: String(doc._id),
    parent: doc.parent_conversation_id
      ? String(doc.parent_conversation_id)
      : null,
    device: doc.subagent_slot_device ?? null,
    slot: doc.subagent_slot,
    at: doc.subagent_slot_at ?? doc._creationTime ?? 0,
    caps: normalizeSubagentCaps(doc.subagent_caps),
  };
}

/** One user's running and queued workers. */
export async function fleetRowsOf(
  ctx: { db: any },
  userId: Id<"users">,
): Promise<any[]> {
  const read = (slot: "running" | "queued") =>
    ctx.db
      .query("conversations")
      .withIndex("by_user_subagent_slot", (q: any) =>
        q.eq("user_id", userId).eq("subagent_slot", slot),
      )
      .take(SLOT_SCAN);
  return [...(await read("running")), ...(await read("queued"))];
}

/**
 * The caller's running and queued workers, for `cast queue`: queued ones in
 * the order the drain will start them, each with the caps it was queued under.
 */
export const queueStatus = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Authentication required");
    const docs = await fleetRowsOf(ctx, auth.userId);
    return docs
      .map((doc) => ({
        ...slotRowOf(doc),
        title: typeof doc.title === "string" ? doc.title : null,
      }))
      .sort((a, b) =>
        a.slot === b.slot ? a.at - b.at : a.slot === "running" ? -1 : 1,
      );
  },
});

/**
 * Whether a running worker's turn has settled for good: its session left the
 * active statuses one idle grace ago, after it took the slot, and it is not
 * parked on a wake of its own (dormant, waiting). A worker that stops without
 * declaring done or blocked costs the machine nothing while it waits, so it
 * gives its slot back; one that wakes again later runs without re-queueing.
 */
/** How long a started worker may take to register its session. */
const WORKER_START_WINDOW_MS = 15 * 60_000;

async function atRest(ctx: any, doc: any, now: number): Promise<boolean> {
  const session = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) =>
      q.eq("conversation_id", doc._id),
    )
    .first();
  // No session row once the start window has passed: the daemon reaped it
  // after its heartbeats stopped, so no agent is running there.
  if (!session)
    return now - (doc.subagent_slot_at ?? 0) >= WORKER_START_WINDOW_MS;
  const status = session.agent_status;
  if (
    !status ||
    ACTIVE_AGENT_STATUSES.has(status) ||
    status === "dormant" ||
    status === "waiting"
  )
    return false;
  const since = session.agent_status_updated_at ?? 0;
  return (
    since > (doc.subagent_slot_at ?? 0) &&
    now - since >= NEEDS_INPUT_IDLE_CHECK_DELAY_MS
  );
}

/** Start every queued worker the limits now admit. Returns the started ids. */
export async function drainFleet(
  ctx: any,
  userId: Id<"users">,
): Promise<string[]> {
  const now = Date.now();
  const docs: any[] = [];
  for (const doc of await fleetRowsOf(ctx, userId)) {
    const missingDevice =
      doc.subagent_slot === "queued" &&
      doc.owner_device_id &&
      !(await ctx.db
        .query("devices")
        .withIndex("by_device_id", (q: any) =>
          q.eq("device_id", doc.owner_device_id),
        )
        .first());
    if (!isCounted(doc) || missingDevice) {
      await ctx.db.patch(doc._id, {
        subagent_slot: undefined,
        subagent_queued_start: undefined,
        subagent_held_since: undefined,
        subagent_recheck_at: undefined,
        subagent_resume_note: undefined,
      });
      continue;
    }
    if (doc.subagent_slot === "running" && (await atRest(ctx, doc, now))) {
      await ctx.db.patch(doc._id, { subagent_slot: undefined });
      continue;
    }
    docs.push(doc);
  }
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const running = new Map<string, number>();
  const deviceOf = (doc: any): string | null =>
    doc.subagent_slot_device ?? doc.owner_device_id ?? null;
  for (const doc of docs) {
    const device = deviceOf(doc);
    if (doc.subagent_slot === "running" && device)
      running.set(device, (running.get(device) ?? 0) + 1);
  }
  const samples = new Map<string, MemoryBrakeSample[]>();
  const brakeFor = async (
    doc: any,
    tentative?: Map<string, number>,
  ): Promise<StartDecision> => {
    const device = deviceOf(doc);
    if (device && !samples.has(device))
      samples.set(device, await hostMemorySamples(ctx, userId, device));
    return decideStart(
      device ? (samples.get(device) ?? []) : [],
      {
        urgent: doc.subagent_queued_start?.urgent === true,
        activeRuns: device
          ? (running.get(device) ?? 0) + (tentative?.get(device) ?? 0)
          : 0,
        heldSince: doc.subagent_held_since,
      },
      now,
    );
  };
  const held = new Map<string, HeldDecision>();
  const gated = new Set<string>();
  for (const doc of docs)
    if (
      doc.subagent_slot === "queued" &&
      (doc.shared_blocker_id || !startGate(doc.start_hold, now).admit)
    )
      gated.add(String(doc._id));
  const tentative = new Map<string, number>();
  for (const doc of docs
    .filter((d) => d.subagent_slot === "queued" && !gated.has(String(d._id)))
    .sort((a, b) => {
      const x = slotRowOf(a),
        y = slotRowOf(b);
      return x.at - y.at || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
    })) {
    const brake = await brakeFor(doc, tentative);
    if (!brake.admit) {
      held.set(String(doc._id), brake);
      continue;
    }
    const device = deviceOf(doc);
    if (device) tentative.set(device, (tentative.get(device) ?? 0) + 1);
  }
  const started = drainQueue(
    docs
      .filter((d) => !held.has(String(d._id)) && !gated.has(String(d._id)))
      .map(slotRowOf),
  );
  const promoted: string[] = [];
  for (const id of started) {
    const doc = byId.get(id)!;
    const brake = await brakeFor(doc);
    if (!brake.admit) {
      held.set(id, brake);
      continue;
    }
    let target = doc.owner_device_id;
    if (doc.parent_conversation_id && !doc.parent_message_uuid) {
      try {
        target = (await admitLiveOnDevice(ctx, doc, { kind: "promotion" }))
          .device;
      } catch (error) {
        if (!isAdmissionRefusal(error)) throw error;
        const parent = await ctx.db.get(doc.parent_conversation_id);
        if (parent && doc.subagent_queued_start) {
          const ref = doc.short_id ?? String(doc._id).slice(0, 7);
          await enqueuePendingMessage(ctx, parent, parent.user_id, {
            content: `Child session ${ref} could not start: ${String(error)}`,
            from_conversation_id: doc._id,
            client_id: `nesting-refusal:${doc._id}:${doc.subagent_queued_start.createdAt}`,
          });
        }
        continue;
      }
    }
    const start = doc.subagent_queued_start as QueuedStart | undefined;
    await ctx.db.patch(doc._id, {
      subagent_slot: "running",
      subagent_slot_at: Date.now(),
      subagent_queued_start: undefined,
      subagent_held_since: undefined,
      subagent_recheck_at: undefined,
      subagent_resume_note: undefined,
    });
    promoted.push(id);
    if (!start && doc.subagent_resume_note)
      await enqueuePendingMessage(ctx, doc, doc.user_id, {
        content: doc.subagent_resume_note,
        client_id: `fleet-resume:${doc._id}:${doc.subagent_slot_at ?? 0}`,
      });
    // A row queued before this code knew how to start it has nothing to run;
    // it still takes the slot it was given, and its owner sees it idle.
    if (start) {
      const ok = await startSpawnedSession(ctx, doc.user_id, doc._id, {
        ...start,
        targetDeviceId: target ?? null,
      });
      if (!ok) {
        promoted.pop();
        await ctx.db.patch(doc._id, {
          subagent_slot: "queued",
          subagent_slot_at: doc.subagent_slot_at,
          subagent_queued_start: start,
        });
        const record = await recordStartFailure(
          ctx,
          doc._id,
          now,
          "START_NOT_FILED: the start command could not be filed",
        );
        if (record.held)
          await scheduleStartHoldRecheck(ctx, doc._id, record.hold, now);
        continue;
      }
    }
    const device = deviceOf(doc);
    if (device) running.set(device, (running.get(device) ?? 0) + 1);
  }
  await scheduleHeldRecheck(ctx, userId, docs, byId, held, now);
  return promoted;
}

const FLEET_BRAKE_RECHECK_MS = 60_000;
const FLEET_BRAKE_MIN_RECHECK_MS = 1_000;

type HeldDecision = Extract<StartDecision, { admit: false }>;

async function scheduleHeldRecheck(
  ctx: any,
  userId: Id<"users">,
  docs: any[],
  byId: Map<string, any>,
  held: Map<string, HeldDecision>,
  now: number,
): Promise<void> {
  if (held.size === 0) return;
  let releaseAt = Infinity;
  for (const [id, brake] of held) {
    releaseAt = Math.min(releaseAt, brake.releaseAt);
    if (byId.get(id)?.subagent_held_since === undefined)
      await ctx.db.patch(byId.get(id)._id, {
        subagent_held_since: brake.heldSince,
      });
  }
  const pendingAt = docs
    .filter((doc) => doc.subagent_slot === "queued")
    .map((doc) => doc.subagent_recheck_at)
    .filter((at): at is number => typeof at === "number" && at > now)
    .reduce<number | undefined>(
      (latest, at) => (latest === undefined || at > latest ? at : latest),
      undefined,
    );
  if (pendingAt !== undefined) {
    for (const id of held.keys())
      if (byId.get(id).subagent_recheck_at !== pendingAt)
        await ctx.db.patch(byId.get(id)._id, {
          subagent_recheck_at: pendingAt,
        });
    return;
  }
  const at =
    now +
    Math.max(
      FLEET_BRAKE_MIN_RECHECK_MS,
      Math.min(FLEET_BRAKE_RECHECK_MS, releaseAt - now),
    );
  await ctx.scheduler.runAfter(
    at - now,
    internal.subagentFleet.recheckHeldFleet,
    {
      user_id: userId,
    },
  );
  for (const id of held.keys())
    await ctx.db.patch(byId.get(id)._id, { subagent_recheck_at: at });
}

async function hostMemorySamples(
  ctx: any,
  userId: Id<"users">,
  device: string,
): Promise<MemoryBrakeSample[]> {
  const resources = await ctx.db
    .query("machine_resources")
    .withIndex("by_user_device", (q: any) =>
      q.eq("user_id", userId).eq("device_id", device),
    )
    .unique();
  return (resources?.history ?? []).map((point: any) => ({
    at: point.at,
    pressure: point.pressure,
    swapUsedBytes: point.swapUsedBytes,
    swapInBytes: point.swapInBytes,
  }));
}

export const recheckHeldFleet = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args) => {
    await drainFleet(ctx, args.user_id);
  },
});

/**
 * File a new worker in the fleet and start it if its limits allow, else leave
 * it queued. The start runs here or later from drainFleet, never both.
 */
export async function admitSubagent(
  ctx: any,
  conversationId: Id<"conversations">,
  runnerUserId: Id<"users">,
  opts: { device: string | null; caps: SubagentCaps; start: QueuedStart },
): Promise<{ queued: boolean }> {
  await ctx.db.patch(conversationId, {
    subagent_slot: "queued",
    subagent_slot_at: Date.now(),
    subagent_caps: opts.caps,
    ...(opts.device ? { subagent_slot_device: opts.device } : {}),
    subagent_queued_start: opts.start,
  });
  const started = await drainFleet(ctx, runnerUserId);
  return { queued: !started.includes(String(conversationId)) };
}

/**
 * A worker ended: free its slot, start what the queue now admits, and settle
 * its worktree. Idempotent: a second declaration of the same end finds no
 * slot and no pending merge, and does nothing.
 */
export async function subagentEnded(
  ctx: any,
  conv: any,
  outcome: SubagentOutcome,
): Promise<void> {
  const fresh = await releaseSubagentSlot(ctx, conv);
  if (fresh && outcome !== "blocked")
    await detachSharedBlocker(ctx, fresh, Date.now());
  if (fresh) await settleWorktree(ctx, fresh, outcome);
}

/** A worker's process stopped without the worker ending (a Close): free its
 *  slot and start what the queue now admits, settling nothing. Returns the
 *  fresh row, or null when it is not a worker. */
export async function releaseSubagentSlot(
  ctx: any,
  conv: any,
): Promise<any | null> {
  if (!conv?.parent_conversation_id) return null;
  const fresh = await ctx.db.get(conv._id);
  if (!fresh) return null;
  if (fresh.subagent_slot) {
    await ctx.db.patch(fresh._id, {
      subagent_slot: undefined,
      subagent_queued_start: undefined,
      subagent_held_since: undefined,
      subagent_recheck_at: undefined,
      subagent_resume_note: undefined,
    });
    await drainFleet(ctx, fresh.user_id);
  }
  return fresh;
}

/** A row's fleet facts as the inbox carries them: its slot, what it counts
 *  against (the web derives its place in the queue from these), and what
 *  became of its worktree's changes. */
export function fleetRowFields(conv: any) {
  return {
    subagent_slot: conv.subagent_slot ?? null,
    subagent_slot_at: conv.subagent_slot_at ?? null,
    subagent_slot_device: conv.subagent_slot_device ?? null,
    subagent_caps: conv.subagent_caps ?? null,
    merge_back: conv.merge_back ?? null,
  };
}

/** The thread-state and task statuses that end a worker's turn at its slot. */
export function outcomeOfDeclaration(
  status: string | null | undefined,
): SubagentOutcome | null {
  if (status === "done") return "done";
  if (status === "blocked" || status === "needs_context") return "blocked";
  return null;
}

async function settleWorktree(
  ctx: any,
  worker: any,
  outcome: SubagentOutcome,
): Promise<void> {
  if (!worker.merge_back_on_done || !worker.worktree_path) return;
  // A merge already running or finished for this worktree stays as it is.
  if (
    worker.merge_back?.state === "pending" ||
    worker.merge_back?.state === "merged"
  )
    return;
  const parent = await ctx.db.get(worker.parent_conversation_id);
  if (outcome !== "done") {
    await recordMergeBack(
      ctx,
      worker,
      parent,
      { state: "kept", at: Date.now() },
      outcome,
    );
    return;
  }
  const target = parent?.git_root || parent?.project_path;
  const sameMachine =
    !!parent &&
    !!worker.owner_device_id &&
    parent.owner_device_id === worker.owner_device_id;
  if (!target || !sameMachine) {
    const reason = !target
      ? "the parent session has no checkout"
      : "the worktree is on another machine than the parent";
    await recordMergeBack(
      ctx,
      worker,
      parent,
      { state: "failed", at: Date.now(), reason },
      outcome,
    );
    return;
  }
  const attempt = (worker.merge_back_attempt ?? 0) + 1;
  await ctx.db.patch(worker._id, {
    merge_back: { state: "pending", at: Date.now() },
    merge_back_attempt: attempt,
  });
  await ctx.db.insert("daemon_commands", {
    user_id: worker.user_id,
    command: "merge_back",
    args: JSON.stringify({
      conversation_id: worker._id,
      worktree_path: worker.worktree_path,
      target_path: target,
      attempt,
    }),
    created_at: Date.now(),
    target_device_id: worker.owner_device_id,
  });
}

async function recordMergeBack(
  ctx: any,
  worker: any,
  parent: any,
  status: MergeBackStatus,
  outcome: SubagentOutcome,
  attempt = (worker.merge_back_attempt ?? 0) + 1,
): Promise<void> {
  await ctx.db.patch(worker._id, {
    merge_back: status,
    merge_back_attempt: attempt,
  });
  const note = mergeBackNote(
    {
      short_id: worker.short_id ?? String(worker._id).slice(0, 7),
      worktree_path: worker.worktree_path,
    },
    status,
    outcome,
  );
  // A parent that is gone or killed is not woken to read about its workers:
  // the message would bring back a session someone retired.
  if (
    !note ||
    !parent ||
    parent.inbox_killed_at ||
    parent.status === "completed"
  )
    return;
  await enqueuePendingMessage(ctx, parent, parent.user_id, {
    content: formatSessionMessage(
      worker.short_id ?? String(worker._id).slice(0, 7),
      note,
    ),
    from_conversation_id: worker._id,
    client_id: `merge-back:${worker._id}:attempt:${attempt}`,
  });
}

// The machine that ran a merge_back command reports what it did.
export async function applyMergeBackReport(
  ctx: any,
  userId: Id<"users">,
  args: {
    conversation_id: Id<"conversations">;
    attempt?: number;
    state: "merged" | "empty" | "conflict" | "failed";
    files?: string[];
    reason?: string;
  },
): Promise<void> {
  const worker = await ctx.db.get(args.conversation_id);
  if (!worker || String(worker.user_id) !== String(userId))
    throw new Error("Conversation not found");
  const prior = worker.merge_back as MergeBackStatus | undefined;
  if (
    args.attempt !== undefined &&
    (args.attempt !== worker.merge_back_attempt || prior?.state !== "pending")
  )
    return;
  const parent = worker.parent_conversation_id
    ? await ctx.db.get(worker.parent_conversation_id)
    : null;
  const status: MergeBackStatus = {
    state: args.state,
    at: Date.now(),
    ...(args.files?.length ? { files: args.files.slice(0, 200) } : {}),
    ...(args.reason ? { reason: args.reason.slice(0, 500) } : {}),
  };
  if (
    prior?.state === status.state &&
    prior.reason === status.reason &&
    JSON.stringify(prior.files) === JSON.stringify(status.files)
  )
    return;
  const attempt =
    prior?.state === "pending" ? (worker.merge_back_attempt ?? 1) : undefined;
  await recordMergeBack(ctx, worker, parent, status, "done", attempt);
}

export const reportMergeBack = mutation({
  args: {
    api_token: v.string(),
    conversation_id: v.id("conversations"),
    attempt: v.optional(v.number()),
    state: v.union(
      v.literal("merged"),
      v.literal("empty"),
      v.literal("conflict"),
      v.literal("failed"),
    ),
    files: v.optional(v.array(v.string())),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, ...args }) => {
    const auth = await verifyApiToken(ctx, api_token);
    if (!auth) throw new Error("Unauthorized");
    await applyMergeBackReport(ctx, auth.userId, args);
    return { ok: true };
  },
});
