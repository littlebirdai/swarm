import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import { internalMutation, mutation } from "./functions";
import type { Id } from "./_generated/dataModel";
import { startGate, type StartHold } from "@codecast/sessions/crash-loop-hold";
import {
  sharedBlockerCause,
  sharedBlockerResumeNote,
  type SharedBlockerCause,
  type SharedBlockerOutcome,
} from "@codecast/sessions/shared-blocker";
import { enqueuePendingMessage } from "./pendingMessages";
import { drainFleet, releaseSubagentSlot } from "./subagentFleet";
import { isCounted } from "./lib/session-nesting.rules";
import { hasOwnerStanding } from "./lib/participant-access.rules";
import {
  clearSharedBlockerWait,
  clearStartHold,
  releaseStartHold,
} from "./lib/sessionStatusWriter";
import {
  joinSharedBlocker,
  scheduleStartHoldRecheck,
  sharedBlockerWorkers,
  workerWorkspace,
} from "./lib/shared-blocker.state";

const START_HOLD_RESUME_NOTE = "The start hold has ended. Continue your work.";

async function wakeOrRequeue(
  ctx: any,
  conv: any,
  note: string,
  at: number,
): Promise<boolean> {
  if (!isCounted(conv)) return false;
  await clearSharedBlockerWait(ctx, conv);
  if (!conv.parent_conversation_id) {
    await enqueuePendingMessage(ctx, conv, conv.user_id, {
      content: note,
      client_id: `resume:${conv._id}:${at}`,
    });
    return true;
  }
  if (conv.subagent_slot) return true;
  await ctx.db.patch(conv._id, {
    subagent_slot: "queued",
    subagent_slot_at: at,
    subagent_resume_note: note,
  });
  return true;
}

async function resumeAfterHold(
  ctx: any,
  id: Id<"conversations">,
  at: number,
): Promise<void> {
  const fresh: any = await ctx.db.get(id);
  if (!fresh || fresh.shared_blocker_id) return;
  if (await wakeOrRequeue(ctx, fresh, START_HOLD_RESUME_NOTE, at))
    if (fresh.parent_conversation_id) await drainFleet(ctx, fresh.user_id);
}

export async function resumeHeldStart(
  ctx: any,
  conv: any,
  at: number,
): Promise<boolean> {
  if (!(await clearStartHold(ctx, conv))) return false;
  await resumeAfterHold(ctx, conv._id, at);
  return true;
}

async function attachSharedBlocker(
  ctx: any,
  worker: any,
  cause: SharedBlockerCause,
  now: number,
) {
  const joined = await joinSharedBlocker(ctx, worker, cause, now);
  const fresh = await ctx.db.get(worker._id);
  if (fresh?.subagent_slot) await releaseSubagentSlot(ctx, fresh);
  return joined;
}

export async function settleStartFailure(
  ctx: any,
  conversationId: Id<"conversations">,
  failure: { code: string; message: string },
  now: number,
): Promise<{ held: boolean; shared_blocker_id: string | null }> {
  const conv = await ctx.db.get(conversationId);
  if (!conv) return { held: false, shared_blocker_id: null };
  const cause = conv.parent_conversation_id
    ? sharedBlockerCause({ code: failure.code, text: failure.message })
    : null;
  const joined = cause
    ? await attachSharedBlocker(ctx, conv, cause, now)
    : null;
  const held = !startGate(conv.start_hold, now).admit;
  if (held) {
    if (!joined && conv.parent_conversation_id)
      await releaseSubagentSlot(ctx, conv);
    await scheduleStartHoldRecheck(ctx, conv._id, conv.start_hold, now);
  }
  return { held, shared_blocker_id: joined ? String(joined.card) : null };
}

export const recheckStartHold = internalMutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conv: any = await ctx.db.get(args.conversation_id);
    const hold: StartHold | undefined = conv?.start_hold;
    if (!conv || !hold || hold.recheck_at === undefined) return;
    const now = Date.now();
    const gate = startGate(hold, now);
    if (!gate.admit) {
      if (gate.until !== null)
        await ctx.scheduler.runAfter(
          Math.max(1, gate.until - now),
          internal.fleetBlockers.recheckStartHold,
          { conversation_id: conv._id },
        );
      return;
    }
    await releaseStartHold(ctx, conv);
    await resumeAfterHold(ctx, conv._id, now);
  },
});

export const resumeStartHold = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const conv: any = await ctx.db.get(args.conversation_id);
    if (!conv || !(await hasOwnerStanding(ctx, userId, conv)))
      throw new Error("Conversation not found");
    return { resumed: await resumeHeldStart(ctx, conv, Date.now()) };
  },
});

function outcomeOf(verdict: {
  status: string;
  answer_index?: number;
}): SharedBlockerOutcome {
  return verdict.status === "answered" && verdict.answer_index === 0
    ? "resolved"
    : "dismissed";
}

export async function settleSharedBlocker(
  ctx: any,
  row: any,
  verdict: { status: string; answer_index?: number },
  now: number,
): Promise<number> {
  if (!row.shared_blocker_key || !row.shared_blocker) return 0;
  const cause = row.shared_blocker as SharedBlockerCause & {
    workspace: string;
  };
  const note = sharedBlockerResumeNote(cause, outcomeOf(verdict));
  let resumed = 0;
  const owners = new Set<string>();
  for (const worker of await sharedBlockerWorkers(ctx, row._id)) {
    await ctx.db.patch(worker._id, { shared_blocker_id: undefined });
    const fresh: any = await ctx.db.get(worker._id);
    if (!fresh) continue;
    if (workerWorkspace(fresh) !== cause.workspace) {
      await joinSharedBlocker(ctx, fresh, cause, now);
      continue;
    }
    await clearStartHold(ctx, fresh);
    const current: any = await ctx.db.get(worker._id);
    if (await wakeOrRequeue(ctx, current, note, now)) {
      resumed++;
      if (current.parent_conversation_id) owners.add(String(current.user_id));
    }
  }
  for (const owner of owners) await drainFleet(ctx, owner as Id<"users">);
  return resumed;
}

export async function routeDeclaredBlocker(
  ctx: any,
  conv: any,
  text: string,
): Promise<{ card: Id<"session_decisions">; at: number } | null> {
  if (!conv?.parent_conversation_id) return null;
  const cause = sharedBlockerCause({ text });
  if (!cause) return null;
  return await attachSharedBlocker(ctx, conv, cause, Date.now());
}
