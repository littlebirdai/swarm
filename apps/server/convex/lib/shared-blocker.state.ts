import {
  holdRecheckAt,
  type StartHold,
} from "@codecast/sessions/crash-loop-hold";
import {
  SHARED_BLOCKER_OPTIONS,
  sharedBlockerKey,
  sharedBlockerQuestion,
  sharedBlockerWaitText,
  type SharedBlockerCause,
} from "@codecast/sessions/shared-blocker";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { nextShortId } from "../counters";
import { computeWorkspaceKey } from "./accessKeys";
import {
  clearSharedBlockerWait,
  writeThreadState,
} from "./sessionStatusWriter";

const SHARED_BLOCKER_SCAN = 500;

export async function scheduleStartHoldRecheck(
  ctx: any,
  conversationId: Id<"conversations">,
  hold: StartHold | undefined,
  now: number,
): Promise<void> {
  const at = holdRecheckAt(hold);
  if (at === null || !hold) return;
  await ctx.scheduler.runAfter(
    Math.max(0, at - now),
    internal.fleetBlockers.recheckStartHold,
    { conversation_id: conversationId },
  );
  await ctx.db.patch(conversationId, {
    start_hold: { ...hold, recheck_at: at },
  });
}

export function workerWorkspace(worker: any): string {
  return computeWorkspaceKey({ user_id: worker.user_id }, worker);
}

export function sharedBlockerKeyFor(
  worker: any,
  cause: SharedBlockerCause,
): string {
  return sharedBlockerKey({
    workspace: workerWorkspace(worker),
    kind: cause.kind,
    repository: worker.git_remote_url ?? worker.git_root ?? worker.project_path,
  });
}

export async function sharedBlockerWorkers(
  ctx: any,
  cardId: Id<"session_decisions">,
): Promise<any[]> {
  return await ctx.db
    .query("conversations")
    .withIndex("by_shared_blocker", (q: any) =>
      q.eq("shared_blocker_id", cardId),
    )
    .take(SHARED_BLOCKER_SCAN);
}

async function fileSharedBlockerCard(
  ctx: any,
  worker: any,
  cause: SharedBlockerCause,
  key: string,
  workspace: string,
  now: number,
): Promise<any> {
  const parent =
    worker.parent_conversation_id &&
    (await ctx.db.get(worker.parent_conversation_id));
  const owner =
    parent && workerWorkspace(parent) === workspace ? parent : worker;
  const team = workspace.startsWith("team:")
    ? workspace.slice("team:".length)
    : null;
  const id = await ctx.db.insert("session_decisions", {
    conversation_id: owner._id,
    session_id: owner.session_id,
    user_id: worker.user_id,
    short_id: await nextShortId(ctx.db, "sd"),
    question: sharedBlockerQuestion(cause, 1),
    context_md: `Several workers stopped on the same cause: ${cause.label}. Fix the cause, then choose Retry all to resume every worker that waits on it.`,
    kind: "single",
    options: SHARED_BLOCKER_OPTIONS.map((o) => ({ ...o })),
    blocking: true,
    silent: true,
    status: "pending",
    created_at: now,
    ...(team ? { team_id: team } : {}),
    shared_blocker: { key, kind: cause.kind, label: cause.label, workspace },
    shared_blocker_key: key,
  });
  await ctx.db.insert("decision_inbox", {
    decision_id: id,
    user_id: worker.user_id,
    status: "pending",
    created_at: now,
    status_at: now,
  });
  return await ctx.db.get(id);
}

export async function joinSharedBlocker(
  ctx: any,
  worker: any,
  cause: SharedBlockerCause,
  now: number,
): Promise<{ card: Id<"session_decisions">; at: number }> {
  const workspace = workerWorkspace(worker);
  const key = sharedBlockerKeyFor(worker, cause);
  const card =
    (await ctx.db
      .query("session_decisions")
      .withIndex("by_shared_blocker_status", (q: any) =>
        q.eq("shared_blocker_key", key).eq("status", "pending"),
      )
      .first()) ??
    (await fileSharedBlockerCard(ctx, worker, cause, key, workspace, now));
  const joined = String(worker.shared_blocker_id ?? "") === String(card._id);
  if (!joined && worker.shared_blocker_id)
    await detachSharedBlocker(ctx, worker, now);
  if (!joined) await ctx.db.patch(worker._id, { shared_blocker_id: card._id });
  const at = await writeThreadState(
    ctx,
    worker,
    sharedBlockerWaitText(card.short_id, cause),
    "dormant",
  );
  if (!joined) {
    const count = (await sharedBlockerWorkers(ctx, card._id)).length;
    await ctx.db.patch(card._id, {
      question: sharedBlockerQuestion(cause, count),
      updated_at: now,
    });
  }
  return { card: card._id, at };
}

export async function detachSharedBlocker(
  ctx: any,
  worker: any,
  now: number,
): Promise<void> {
  if (!worker?.shared_blocker_id) return;
  const fresh = await ctx.db.get(worker._id);
  const cardId = fresh?.shared_blocker_id;
  if (!cardId) return;
  await ctx.db.patch(fresh._id, { shared_blocker_id: undefined });
  await clearSharedBlockerWait(ctx, fresh);
  const card = await ctx.db.get(cardId);
  if (!card || card.status !== "pending" || !card.shared_blocker) return;
  const remaining = (await sharedBlockerWorkers(ctx, cardId)).length;
  if (remaining > 0) {
    await ctx.db.patch(cardId, {
      question: sharedBlockerQuestion(
        card.shared_blocker as SharedBlockerCause,
        remaining,
      ),
      updated_at: now,
    });
    return;
  }
  await ctx.db.patch(cardId, {
    status: "withdrawn",
    resolved_at: now,
    withdrawn_reason: "No worker waits on this cause",
  });
  const rows = await ctx.db
    .query("decision_inbox")
    .withIndex("by_decision", (q: any) => q.eq("decision_id", cardId))
    .collect();
  for (const r of rows)
    if (r.status !== "done")
      await ctx.db.patch(r._id, { status: "done", status_at: now });
}
