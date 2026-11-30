import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";

type OpenTurn = NonNullable<Doc<"run_turn_projections">["open_turn"]>;
type ActiveRung = "drive" | "type";

export async function stampRungActivity(
  db: DatabaseWriter,
  participant: Doc<"session_participants"> | null,
  userId: Id<"users">,
  rung: ActiveRung,
  at: number,
) {
  if (
    participant?.user_id === userId &&
    participant.rung === rung &&
    (participant.active_at ?? 0) < at
  )
    await db.patch(participant._id, { active_at: at });
}

async function stampPersonActivity(
  db: DatabaseWriter,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  rung: ActiveRung,
  at: number,
) {
  const participant = await db
    .query("session_participants")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversation_id", conversationId).eq("user_id", userId),
    )
    .unique();
  await stampRungActivity(db, participant, userId, rung, at);
}

export async function recordBatonEnd(
  db: DatabaseWriter,
  conversationId: Id<"conversations">,
  before: OpenTurn | null | undefined,
  after: OpenTurn | null | undefined,
  now: number,
) {
  if (before?.starter?.kind !== "person" || before.baton_converted) return;
  if (after && after.id === before.id && !after.baton_converted) return;
  const starter = db.normalizeId("users", before.starter.id);
  if (starter)
    await stampPersonActivity(db, conversationId, starter, "drive", now);
}

export async function recordWatchEnd(
  db: DatabaseWriter,
  viewer: Doc<"terminal_watch_viewers">,
  now: number,
) {
  if (viewer.revoked) return;
  const share = await db.get(viewer.share);
  if (share)
    await stampPersonActivity(
      db,
      share.conversation_id,
      viewer.user_id,
      "type",
      Math.min(viewer.expires_at, now),
    );
}
