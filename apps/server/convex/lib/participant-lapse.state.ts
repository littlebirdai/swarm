import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { findClaim } from "./claims";
import { participantStanding } from "./participant-access.rules";
import { endLeasesAboveRung } from "./participant-rung.state";
import { rungIdleMs, type LapsingRung } from "./participant-rungs.rules";

const LAPSE_PAGE = 50;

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
  const sent = await db
    .query("pending_messages")
    .withIndex("by_conversation_created", (q) =>
      q.eq("conversation_id", conversationId).gt("created_at", since),
    )
    .order("desc")
    .filter((q) => q.eq(q.field("from_user_id"), userId))
    .first();
  return sent?.created_at ?? 0;
}

export async function lastRungActivity(
  db: DatabaseReader,
  row: Doc<"session_participants"> & { user_id: Id<"users"> },
  rung: LapsingRung,
  since: number,
) {
  const lease = await heldLeaseUntil(
    db,
    row.conversation_id,
    row.user_id,
    rung,
  );
  const sent =
    rung === "drive"
      ? await lastSentAt(db, row.conversation_id, row.user_id, since)
      : 0;
  return Math.max(row.active_at ?? 0, lease, sent);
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
    const last = await lastRungActivity(db, person, rung, cutoff);
    if (last >= cutoff)
      await db.patch(row._id, { active_at: Math.min(last, now) });
    else await lapseRung(db, person, now);
  }
  return rows.length === LAPSE_PAGE;
}
