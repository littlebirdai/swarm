import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isClosedAgentPlaceholder, isSilentAgentRow } from "@codecast/chat";
import {
  authorsFor,
  reactionsFor,
  threadSummariesFor,
  type ThreadSummary,
} from "./chat-rows.reads";
import { clampInt, etagOf } from "./cli-etag.helpers";

type ReadCtx = Pick<QueryCtx, "db">;

export const channelDeltaArgs = {
  include_replies: v.optional(v.boolean()),
  after: v.optional(v.number()),
  if_none_match: v.optional(v.string()),
};

export const listMessagesManyArgs = {
  api_token: v.optional(v.string()),
  channel_ids: v.array(v.string()),
  limit: v.optional(v.number()),
  include_replies: v.optional(v.boolean()),
  after_by_channel: v.optional(v.record(v.string(), v.number())),
  if_none_match_by_channel: v.optional(v.record(v.string(), v.string())),
};

type ChannelReadArgs = {
  before?: number;
  cursor?: string;
  limit?: number;
  include_replies?: boolean;
  after?: number;
  if_none_match?: string;
};

export type ChatAuthor = { _id: Id<"users">; name: string; is_bot: boolean };

const REPLIES_PER_THREAD = 50;
const MAX_REPLIES_PER_READ = 500;
const INCREMENTAL_NEW_SCAN = 500;
const INCREMENTAL_EDIT_WINDOW = 200;
export const MAX_READ_MANY_CHANNELS = 25;

export type ChannelReadResult = {
  messages: Doc<"chat_messages">[];
  replies?: Doc<"chat_messages">[];
  reactions: Doc<"chat_reactions">[];
  threads: ThreadSummary[];
  authors: ChatAuthor[];
  has_more: boolean;
  next_cursor: string | null;
  unavailable: boolean;
  incremental?: true;
  cursor: number;
};

export type ChannelReadAnswer = ChannelReadResult & {
  etag?: string;
  unchanged?: true;
};

export type ChannelReadUnchanged = {
  unchanged: true;
  etag: string;
  cursor: number;
};

function changedAtOf(row: Doc<"chat_messages">): number {
  return Math.max(row.created_at, row.edited_at ?? 0, row.deleted_at ?? 0);
}

function showsInChannel(row: Doc<"chat_messages">): boolean {
  return !row.thread_root_id || row.broadcast === true;
}

function readableRow(row: Doc<"chat_messages">): boolean {
  return !isSilentAgentRow(row) || isClosedAgentPlaceholder(row);
}

function maxChangedAt(rows: Doc<"chat_messages">[], floor: number): number {
  let cursor = floor;
  for (const row of rows) cursor = Math.max(cursor, changedAtOf(row));
  return cursor;
}

function byCreatedAt(a: Doc<"chat_messages">, b: Doc<"chat_messages">) {
  return a.created_at - b.created_at || a._creationTime - b._creationTime;
}

function uniqueById(rows: Doc<"chat_messages">[]): Doc<"chat_messages">[] {
  const byId = new Map<string, Doc<"chat_messages">>();
  for (const row of rows) byId.set(row._id.toString(), row);
  return [...byId.values()];
}

async function repliesForRoots(
  ctx: ReadCtx,
  roots: Doc<"chat_messages">[],
): Promise<Doc<"chat_messages">[]> {
  const replies: Doc<"chat_messages">[] = [];
  const newestFirst = [...roots].sort((a, b) => byCreatedAt(b, a));
  for (const root of newestFirst) {
    if (root.thread_root_id) continue;
    const room = MAX_REPLIES_PER_READ - replies.length;
    if (room <= 0) break;
    const page = await ctx.db
      .query("chat_messages")
      .withIndex("by_thread_created", (q: any) =>
        q.eq("thread_root_id", root._id),
      )
      .order("desc")
      .take(REPLIES_PER_THREAD);
    const belonging = page.filter(
      (row) => row.channel_id === root.channel_id && readableRow(row),
    );
    replies.push(...belonging.slice(0, room));
  }
  return replies.sort(byCreatedAt);
}

function safeScanCeiling(fresh: Doc<"chat_messages">[]): number {
  const freshCap = fresh[fresh.length - 1].created_at;
  for (let i = fresh.length - 1; i >= 0; i--)
    if (fresh[i].created_at < freshCap) return fresh[i].created_at;
  return freshCap;
}

async function changedRowsSince(
  ctx: ReadCtx,
  channelId: Id<"chat_channels">,
  after: number,
): Promise<{ rows: Doc<"chat_messages">[]; ceiling: number | null }> {
  const fresh = await ctx.db
    .query("chat_messages")
    .withIndex("by_channel_created", (q: any) =>
      q.eq("channel_id", channelId).gt("created_at", after),
    )
    .order("asc")
    .take(INCREMENTAL_NEW_SCAN);
  const older = await ctx.db
    .query("chat_messages")
    .withIndex("by_channel_created", (q: any) =>
      q.eq("channel_id", channelId).lte("created_at", after),
    )
    .order("desc")
    .take(INCREMENTAL_EDIT_WINDOW);
  const ceiling =
    fresh.length >= INCREMENTAL_NEW_SCAN ? safeScanCeiling(fresh) : null;
  const byId = new Map<string, Doc<"chat_messages">>();
  for (const row of [...older, ...fresh]) {
    const changedAt = changedAtOf(row);
    if (changedAt <= after) continue;
    if (ceiling !== null && changedAt > ceiling) continue;
    byId.set(row._id.toString(), row);
  }
  return { rows: [...byId.values()], ceiling };
}

function takeOldestChanges(
  rows: Doc<"chat_messages">[],
  limit: number,
): { taken: Doc<"chat_messages">[]; truncated: boolean } {
  const sorted = [...rows].sort(
    (a, b) => changedAtOf(a) - changedAtOf(b) || a.created_at - b.created_at,
  );
  if (sorted.length <= limit) return { taken: sorted, truncated: false };
  const boundary = changedAtOf(sorted[limit - 1]);
  let end = limit;
  while (end < sorted.length && changedAtOf(sorted[end]) === boundary) end++;
  return { taken: sorted.slice(0, end), truncated: end < sorted.length };
}

export async function readChannelPage(
  ctx: ReadCtx,
  channel: Doc<"chat_channels">,
  args: ChannelReadArgs,
  paging: { paginate: boolean },
): Promise<ChannelReadResult> {
  const limit = clampInt(args.limit, 1, 100, 50);
  const wantsReplies = args.include_replies === true;

  if (args.after !== undefined) {
    const after = args.after;
    const { rows, ceiling } = await changedRowsSince(ctx, channel._id, after);
    const relevant = rows.filter(
      (row) => readableRow(row) && (showsInChannel(row) || wantsReplies),
    );
    const { taken, truncated } = takeOldestChanges(relevant, limit);
    const messages = taken
      .filter(showsInChannel)
      .sort((a, b) => a.created_at - b.created_at);
    const replies = wantsReplies
      ? taken
          .filter((row) => !!row.thread_root_id)
          .sort((a, b) => a.created_at - b.created_at)
      : [];
    const touchedRootIds = new Set<string>();
    const roots: Doc<"chat_messages">[] = [];
    for (const row of messages) {
      if (row.thread_root_id) continue;
      touchedRootIds.add(row._id.toString());
      roots.push(row);
    }
    for (const reply of replies) {
      const rootId = reply.thread_root_id!;
      if (touchedRootIds.has(rootId.toString())) continue;
      touchedRootIds.add(rootId.toString());
      const root = await ctx.db.get(rootId);
      if (root && root.channel_id === channel._id) roots.push(root);
    }
    const shown = uniqueById([...messages, ...replies]);
    const reactions = await reactionsFor(ctx, shown);
    const threads = await threadSummariesFor(ctx, roots);
    const authors = await authorsFor(ctx, shown);
    const takenCursor = maxChangedAt(taken, after);
    const cursor =
      ceiling !== null && !truncated
        ? Math.max(takenCursor, ceiling)
        : takenCursor;
    const payload = {
      messages,
      ...(wantsReplies ? { replies } : {}),
      reactions,
      threads,
      authors,
      has_more: truncated || ceiling !== null,
      next_cursor: null as string | null,
      unavailable: false,
      incremental: true as const,
      cursor,
    };
    return payload;
  }

  const scan = ctx.db
    .query("chat_messages")
    .withIndex("by_channel_created", (q: any) => {
      const scoped = q.eq("channel_id", channel._id);
      return args.before === undefined
        ? scoped
        : scoped.lt("created_at", args.before);
    })
    .order("desc")
    .filter((q) =>
      q.or(
        q.eq(q.field("thread_root_id"), undefined),
        q.eq(q.field("broadcast"), true),
      ),
    );
  const page = paging.paginate
    ? await scan.paginate({ numItems: limit, cursor: args.cursor ?? null })
    : await scan.take(limit + 1).then((rows) => ({
        page: rows.slice(0, limit),
        isDone: rows.length <= limit,
        continueCursor: "",
      }));

  const messages = [...page.page].reverse().filter(readableRow);
  const threads = await threadSummariesFor(ctx, messages);
  const replies = wantsReplies
    ? await repliesForRoots(
        ctx,
        messages.filter((row) =>
          threads.some((t) => t.root_id === row._id && t.reply_count > 0),
        ),
      )
    : [];
  const shown = uniqueById([...messages, ...replies]);
  const reactions = await reactionsFor(ctx, shown);
  const authors = await authorsFor(ctx, shown);
  const payload = {
    messages,
    ...(wantsReplies ? { replies } : {}),
    reactions,
    threads,
    authors,
    has_more: !page.isDone,
    next_cursor: page.isDone || !paging.paginate ? null : page.continueCursor,
    unavailable: false,
    cursor: maxChangedAt(shown, 0),
  };
  return payload;
}

export async function readManyChannels(
  ctx: ReadCtx,
  args: {
    channel_ids: string[];
    limit?: number;
    include_replies?: boolean;
    after_by_channel?: Record<string, number>;
    if_none_match_by_channel?: Record<string, string>;
  },
  readable: (
    channelId: Id<"chat_channels">,
  ) => Promise<Doc<"chat_channels"> | null>,
): Promise<{
  channels: Record<
    string,
    (ChannelReadResult & { etag: string }) | ChannelReadUnchanged
  >;
}> {
  const requested = [...new Set(args.channel_ids)].slice(
    0,
    MAX_READ_MANY_CHANNELS,
  );
  const channels: Record<
    string,
    (ChannelReadResult & { etag: string }) | ChannelReadUnchanged
  > = {};
  for (const raw of requested) {
    const channelId = ctx.db.normalizeId("chat_channels", raw);
    const channel = channelId ? await readable(channelId) : null;
    if (!channel) continue;
    const page = await readChannelPage(
      ctx,
      channel,
      {
        limit: args.limit,
        include_replies: args.include_replies,
        after: args.after_by_channel?.[raw],
      },
      { paginate: false },
    );
    const etag = etagOf(page);
    channels[raw] =
      args.if_none_match_by_channel?.[raw] === etag
        ? { unchanged: true, etag, cursor: page.cursor }
        : { ...page, etag };
  }
  return { channels };
}
