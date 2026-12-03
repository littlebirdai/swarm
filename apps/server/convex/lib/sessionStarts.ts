// session_starts: one small row per conversation (who, which agent, when it
// started, which team can see it), so counting sessions over a window reads
// these instead of conversation rows that carry an embedding, a diff and a
// heartbeat each. Kept in step by makeSessionStartsDb, which every wrapped
// mutation's db passes through (functions.ts): any insert, replace, delete,
// or patch of a field the row derives from re-derives it. The row's team is
// the visibility rule's answer (teamVisibleConvTeam), so a session made
// private leaves its team's count at once.

import { isClosedSession } from "@codecast/inbox/closedSession";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isConversationSafetyBlocked } from "../conversationSafety";
import { teamVisibleConvTeam } from "../privacy";

/** The conversation fields a session_starts row derives from. */
const CARD_FIELDS = [
  "title",
  "project_path",
  "character_avatar",
  "character_name",
  "drawn_icon",
  "org_role_id",
  "standing_role_id",
] as const;
const DERIVED_FROM = [
  "user_id",
  "team_id",
  "is_private",
  "auto_shared",
  "team_visibility",
  "agent_type",
  "started_at",
  "is_subagent",
  "parent_conversation_id",
  ...CARD_FIELDS,
  "owner_device_id",
  "execution_protocol_state",
  "execution_stopped",
  "cloud_placement",
  "migration",
  "pending_api_error_kind",
  "session_error",
  "inbox_killed_at",
  "inbox_closed_at",
  "inbox_dismissed_at",
  "execution_stopped",
  "status",
  "start_hold",
  "shared_blocker_id",
] satisfies (keyof Doc<"conversations">)[];

export function isConversationExecutionStopped(conversation: {
  inbox_killed_at?: number | null;
  inbox_closed_at?: number | null;
  inbox_dismissed_at?: number | null;
  execution_stopped?: boolean | null;
  status?: string | null;
}): boolean {
  return (
    conversation.inbox_killed_at != null ||
    conversation.status === "completed" ||
    conversation.execution_stopped === true ||
    isClosedSession(conversation)
  );
}

export function sessionStartOf(
  db: QueryCtx["db"],
  conversationId: Id<"conversations">,
) {
  return db
    .query("session_starts")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .first();
}

export async function sessionRunnerOf(
  db: QueryCtx["db"],
  conversationId: Id<"conversations">,
): Promise<Id<"users"> | undefined> {
  const start = await sessionStartOf(db, conversationId);
  return start?.user_id ?? (await db.get(conversationId))?.user_id;
}

export function sessionStartFields(conv: Doc<"conversations">) {
  const visible = teamVisibleConvTeam(conv);
  return {
    conversation_id: conv._id,
    user_id: conv.user_id,
    ...(visible ? { visible_team_id: visible } : {}),
    agent_type: String(conv.agent_type),
    started_at: conv.started_at,
    subagent: !!(conv.is_subagent || conv.parent_conversation_id),
    card: cardOf(conv),
    execution_safety_blocked: isConversationSafetyBlocked(conv),
    execution_stopped: isConversationExecutionStopped(conv),
    ...(isConversationExecutionHeld(conv) ? { execution_held: true } : {}),
  };
}

export function isConversationExecutionHeld(conv: {
  shared_blocker_id?: unknown;
  start_hold?: { stopped?: boolean; recheck_at?: number } | null;
}): boolean {
  return (
    !!conv.shared_blocker_id ||
    !!conv.start_hold?.stopped ||
    conv.start_hold?.recheck_at !== undefined
  );
}

// The card holds only the fields the conversation has set, so a row compares
// equal to its re-derivation field for field.
function cardOf(conv: Doc<"conversations">) {
  const card: Record<string, any> = {};
  for (const f of CARD_FIELDS)
    if ((conv as any)[f] !== undefined) card[f] = (conv as any)[f];
  return card as Partial<
    Pick<Doc<"conversations">, (typeof CARD_FIELDS)[number]>
  >;
}

const sameCard = (a: Record<string, any> | undefined, b: Record<string, any>) =>
  !!a &&
  CARD_FIELDS.every(
    (f) =>
      String(a[f] ?? "") === String(b[f] ?? "") &&
      (a[f] === undefined) === (b[f] === undefined),
  );

const same = (row: any, next: ReturnType<typeof sessionStartFields>) =>
  String(row.user_id) === String(next.user_id) &&
  String(row.visible_team_id ?? "") === String(next.visible_team_id ?? "") &&
  row.agent_type === next.agent_type &&
  row.started_at === next.started_at &&
  row.subagent === next.subagent &&
  row.execution_safety_blocked === next.execution_safety_blocked &&
  row.execution_stopped === next.execution_stopped &&
  !!row.execution_held === !!next.execution_held &&
  sameCard(row.card, next.card);

export function isExecutionIdleCard(
  card: {
    execution_stopped?: boolean;
    execution_safety_blocked?: boolean;
    execution_held?: boolean;
  } | null,
): boolean {
  return (
    !card ||
    card.execution_stopped === true ||
    card.execution_safety_blocked === true ||
    card.execution_held === true
  );
}

export async function syncExecutionHeadIdle(
  db: any,
  conversationId: Id<"conversations">,
): Promise<void> {
  await markExecutionHeadIdle(
    db,
    conversationId,
    isExecutionIdleCard(await sessionStartOf(db, conversationId)),
  );
}

async function markExecutionHeadIdle(
  db: any,
  conversationId: Id<"conversations">,
  idle: boolean,
): Promise<void> {
  const heads = await db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q: any) =>
      q.eq("conversation_id", conversationId),
    )
    .take(2);
  for (const head of heads)
    if ((head.execution_idle === true) !== idle)
      await db.patch(head._id, { execution_idle: idle ? true : undefined });
}

/** Re-derive one conversation's row from what it is now: write it, rewrite it, or drop it with the conversation. */
export async function syncSessionStart(
  db: any,
  conversationId: Id<"conversations">,
): Promise<void> {
  const conv = await db.get(conversationId);
  const row = await sessionStartOf(db, conversationId);
  if (!conv) {
    if (!row) return;
    await db.delete(row._id);
    await markExecutionHeadIdle(db, conversationId, true);
    return;
  }
  const next = sessionStartFields(conv);
  if (!row) await db.insert("session_starts", next);
  else if (!same(row, next)) await db.replace(row._id, next);
  const idle = isExecutionIdleCard(next);
  if (isExecutionIdleCard(row) !== idle)
    await markExecutionHeadIdle(db, conversationId, idle);
}

/**
 * The db a mutation sees, with session_starts following conversation writes.
 * Rows are written through the raw db: they are a derived index, not news
 * for the sync log.
 */
export function makeSessionStartsDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const isConversation = (id: any) =>
    !!rawDb.normalizeId("conversations", String(id));
  const isExecutionHead = (id: any) =>
    !!rawDb.normalizeId("conversation_execution_heads", String(id));
  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      if (table === "conversation_execution_heads") {
        const idle = isExecutionIdleCard(
          await sessionStartOf(rawDb, doc.conversation_id),
        );
        return db.insert(table, {
          ...doc,
          execution_idle: idle ? true : undefined,
        });
      }
      const id = await db.insert(table, doc);
      if (table === "conversations") await syncSessionStart(rawDb, id);
      return id;
    },
    async patch(id: any, fields: any) {
      const res = await db.patch(id, fields);
      if (fields && DERIVED_FROM.some((f) => f in fields) && isConversation(id))
        await syncSessionStart(rawDb, id);
      return res;
    },
    async replace(id: any, doc: any) {
      const res = await db.replace(id, doc);
      if (isConversation(id)) await syncSessionStart(rawDb, id);
      if (isExecutionHead(id))
        await syncExecutionHeadIdle(rawDb, doc.conversation_id);
      return res;
    },
    async delete(id: any) {
      const res = await db.delete(id);
      if (isConversation(id)) await syncSessionStart(rawDb, id);
      return res;
    },
  };
}
