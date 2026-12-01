import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import {
  isSilentAgentRow,
  isVisibleAgentPending,
  threadFaceKey,
} from "@codecast/chat";
import { oneLine } from "../chatText";
import { displayName } from "./displayNames";

type ReadCtx = Pick<QueryCtx, "db">;

// Names for the rows just returned: one bounded read per DISTINCT author in the
// page, not a roster join. This is what lets a reader attribute a message from
// someone who has since LEFT the team — the roster no longer carries them, but
// the words still need a name over them. Sanitized like every other name that
// crosses into someone else's screen.
export async function authorsFor(
  ctx: ReadCtx,
  rows: Array<Doc<"chat_messages"> | null>,
): Promise<Array<{ _id: Id<"users">; name: string; is_bot: boolean }>> {
  const seen = new Set<string>();
  const out: Array<{ _id: Id<"users">; name: string; is_bot: boolean }> = [];
  for (const row of rows) {
    if (!row) continue;
    const key = row.user_id.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const user = await ctx.db.get(row.user_id);
    out.push({
      _id: row.user_id,
      name: oneLine(displayName(user), 60),
      is_bot: !!user?.is_bot,
    });
  }
  return out;
}

// How many replies to scan per root for its rollup. Most roots have none, so
// the scan usually returns immediately; a long thread reads as "25+".
const THREAD_SUMMARY_SCAN = 26;

export type ThreadSummary = {
  root_id: Id<"chat_messages">;
  channel_id: Id<"chat_channels">;
  reply_count: number;
  reply_capped: boolean;
  last_reply_at: number;
  // Newest distinct repliers, newest first — the faces on the affordance.
  reply_user_ids: Id<"users">[];
  // The same repliers with the face to draw: a line mirrored in from Slack is
  // written by the workspace's one bridge user, so the ids alone drew every
  // Slack replier as the bridge. Distinct by the rendered identity (shared
  // threadFaceKey), and a Slack person's snapshot rides along.
  reply_faces: Array<{
    user_id: Id<"users">;
    slack?: {
      user?: string;
      name: string;
      avatar_url?: string;
      is_bot?: boolean;
    };
    // A session typed the reply (stored under its human): the face is the session.
    session?: { id: string; title?: string; agent_type?: string };
  }>;
  // Set when the newest reply is an agent's and still unfinished, so the
  // channel can say "Anchor is thinking" without opening the thread. Without
  // this, an in-flight answer is invisible from the room it was asked in.
  agent_status?: "thinking" | "streaming" | "error";
};

// Derived per page, never denormalized: a counter on the root would make every
// reply re-version the fattest row in the table (the hot-document pattern), and
// a tombstoned reply would leave a stale count behind.
export async function threadSummariesFor(
  ctx: ReadCtx,
  roots: Doc<"chat_messages">[],
): Promise<ThreadSummary[]> {
  const out: ThreadSummary[] = [];
  for (const root of roots) {
    if (root.deleted_at || root.thread_root_id) continue;
    const replies = await ctx.db
      .query("chat_messages")
      .withIndex("by_thread_created", (q: any) =>
        q.eq("thread_root_id", root._id),
      )
      .order("desc")
      .take(THREAD_SUMMARY_SCAN);
    // A silent placeholder (the anchor listening, or having chosen to stay
    // quiet) is not a reply: it must not count, show a face, or say "thinking".
    const live = replies.filter(
      (r) =>
        r.channel_id === root.channel_id &&
        !r.deleted_at &&
        !isSilentAgentRow(r),
    );
    if (live.length === 0) continue;
    const seen = new Set<string>();
    const faces: Id<"users">[] = [];
    const replyFaces: ThreadSummary["reply_faces"] = [];
    for (const r of live) {
      const key = threadFaceKey(r);
      if (seen.has(key)) continue;
      seen.add(key);
      faces.push(r.user_id);
      const ext = r.external_author;
      replyFaces.push(
        ext
          ? {
              user_id: r.user_id,
              slack: {
                user: r.external?.user,
                name: ext.name,
                avatar_url: ext.avatar_url,
                is_bot: ext.is_bot,
              },
            }
          : r.origin === "agent" &&
              r.origin_session_id &&
              r.author_kind !== "agent"
            ? {
                user_id: r.user_id,
                session: {
                  id: r.origin_session_id,
                  title: r.origin_session_title,
                  agent_type: r.origin_agent_type,
                },
              }
            : { user_id: r.user_id },
      );
      if (faces.length >= 4) break;
    }
    const newest = live[0];
    // Only agent rows carry a status: the anchor's, or a session's thinking row.
    const pendingAgent =
      isVisibleAgentPending(newest.agent_status) ||
      newest.agent_status === "error";
    out.push({
      root_id: root._id,
      channel_id: root.channel_id,
      reply_count: Math.min(live.length, THREAD_SUMMARY_SCAN - 1),
      reply_capped: live.length >= THREAD_SUMMARY_SCAN,
      last_reply_at: newest.created_at,
      reply_user_ids: faces,
      reply_faces: replyFaces,
      ...(pendingAgent ? { agent_status: newest.agent_status as any } : {}),
    });
  }
  return out;
}

export async function reactionsFor(
  ctx: ReadCtx,
  messages: Doc<"chat_messages">[],
): Promise<Doc<"chat_reactions">[]> {
  const perMessage = await Promise.all(
    messages.map((message) =>
      ctx.db
        .query("chat_reactions")
        .withIndex("by_message", (q: any) => q.eq("message_id", message._id))
        .collect()
        .then((rows) =>
          rows.filter((row) => row.channel_id === message.channel_id),
        ),
    ),
  );
  return perMessage.flat();
}

export async function chatExtraFor(ctx: ReadCtx, rows: Doc<"chat_messages">[]) {
  const reactions = await reactionsFor(ctx, rows);
  const authors = await authorsFor(ctx, rows);
  const threads = await threadSummariesFor(ctx, rows);
  return { reactions, authors, threads };
}
