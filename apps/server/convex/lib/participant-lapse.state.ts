import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { findClaim } from "./claims";
import { participantStanding } from "./participant-access.rules";
import { endLeasesAboveRung } from "./participant-rung.state";
import { rungIdleMs, type LapsingRung } from "./participant-rungs.rules";

const LAPSE_PAGE = 50;
const SENT_SCAN = 64;
const ANSWER_SCAN = 32;

async function heldLeaseUntil(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  rung: LapsingRung,
) {
  const kind = rung === "type" ? "terminal" : "steer";
  const row = await findClaim(db, { kind, id: conversationId });
  return row?.holder === userId ? row.lease_until : 0;
}

async function lastSentAt(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  since: number,
) {
  const recent = await db
    .query("pending_messages")
    .withIndex("by_conversation_created", (q) =>
      q.eq("conversation_id", conversationId).gt("created_at", since),
    )
    .order("desc")
    .take(SENT_SCAN);
  return recent.find((row) => row.from_user_id === userId)?.created_at ?? 0;
}

async function lastPromptAnswerAt(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
) {
  const recent = await db
    .query("edge_prompt_answers")
    .withIndex("by_conversation_prompt", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .order("desc")
    .take(ANSWER_SCAN);
  const own = recent.filter((row) => row.actor_user_id === String(userId));
  return Math.max(0, ...own.map((row) => row._creationTime));
}

async function holdsImpliedBaton(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
) {
  const head = await db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  const run = head?.current_epoch;
  if (run === undefined) return false;
  const projection = await db
    .query("run_turn_projections")
    .withIndex("by_conversation_run", (q) =>
      q.eq("conversation_id", conversationId).eq("run", run),
    )
    .unique();
  const turn = projection?.open_turn;
  return (
    turn?.starter?.kind === "person" &&
    turn.starter.id === String(userId) &&
    !turn.baton_converted
  );
}

async function watchLeaseUntil(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
) {
  const share = await db
    .query("terminal_watch_shares")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  if (!share) return 0;
  const leases = await db
    .query("terminal_watch_viewers")
    .withIndex("by_share_user", (q) =>
      q.eq("share", share._id).eq("user_id", userId),
    )
    .take(4);
  const live = leases.filter((lease) => !lease.revoked);
  return Math.max(0, ...live.map((lease) => lease.expires_at));
}

async function driveActivity(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  since: number,
  now: number,
) {
  if (await holdsImpliedBaton(db, conversationId, userId)) return now;
  return Math.max(
    await lastSentAt(db, conversationId, userId, since),
    await lastPromptAnswerAt(db, conversationId, userId),
  );
}

export async function lastRungActivity(
  db: DatabaseReader,
  row: Doc<"session_participants"> & { user_id: Id<"users"> },
  rung: LapsingRung,
  since: number,
  now: number,
) {
  const lease = await heldLeaseUntil(
    db,
    row.conversation_id,
    row.user_id,
    rung,
  );
  const used =
    rung === "drive"
      ? await driveActivity(db, row.conversation_id, row.user_id, since, now)
      : await watchLeaseUntil(db, row.conversation_id, row.user_id);
  return Math.max(row.active_at ?? 0, lease, used);
}

async function lapseRung(
  db: DatabaseWriter,
  row: Doc<"session_participants"> & { user_id: Id<"users"> },
  now: number,
) {
  await db.patch(row._id, {
    rung: undefined,
    granted_by: undefined,
    granted_at: undefined,
    active_at: undefined,
    membership: undefined,
    grantor_membership: undefined,
    device_id: undefined,
    revision: row.revision + 1,
    updated_at: now,
  });
  const conversation = await db.get(row.conversation_id);
  const standing = conversation
    ? await participantStanding({ db }, row.user_id, conversation)
    : null;
  if (standing?.rung === "owner") return;
  await endLeasesAboveRung(
    { db },
    row.conversation_id,
    row.user_id,
    standing?.rung ?? "view",
  );
}

export async function lapseIdleRungs(
  db: DatabaseWriter,
  rung: LapsingRung,
  now: number,
): Promise<boolean> {
  const cutoff = now - rungIdleMs(rung);
  const rows = await db
    .query("session_participants")
    .withIndex("by_rung_active", (q) =>
      q.eq("rung", rung).gte("active_at", 0).lt("active_at", cutoff),
    )
    .take(LAPSE_PAGE);
  for (const row of rows) {
    const userId = row.user_id;
    if (!userId) {
      await db.patch(row._id, { active_at: undefined });
      continue;
    }
    const person = { ...row, user_id: userId };
    const last = await lastRungActivity(db, person, rung, cutoff, now);
    if (last >= cutoff)
      await db.patch(row._id, { active_at: Math.min(last, now) });
    else await lapseRung(db, person, now);
  }
  return rows.length === LAPSE_PAGE;
}
