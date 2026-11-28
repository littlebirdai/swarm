import { fencedMoveRefusal } from "./lib/fenced-device-move.rules";
import { internalMutation } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { RATE_LIMIT_WINDOW_MS } from "./rateLimit";
import { transferManagedSession } from "./lib/sessionHeartbeat";
import { patchCommentWithRevision } from "./commentViewWrites";
import { getComment } from "./commentStore";
import {
  commentIdOf,
  isConversationComment,
} from "./lib/conversationCommentRows";
import { moveBookmarkPrincipalWithRevision } from "./bookmarkViewWrites";
import { clearTerminalClaim } from "./lib/claims";
import {
  mergeParticipantGrantor,
  mergeParticipantRow,
} from "./lib/participant-rung.state";
import { releaseClearedTaskClaim } from "./lib/taskClaims";
import { mergeReadAnchor } from "./lib/conversationReadAnchors";

// (table, field, indexName | null) — when indexName is present, use the
// indexed query; otherwise fall back to a small filter scan. All app tables
// that reference v.id("users") in the schema are covered, plus the two auth
// tables that carry a userId.
const USER_REFS: Array<{ table: string; field: string; index: string | null }> =
  [
    // App tables with by_user_id (or equivalent leading-on-user) index.
    { table: "daemon_commands", field: "user_id", index: "by_user_pending" },
    { table: "team_memberships", field: "user_id", index: "by_user_id" },
    { table: "directory_team_mappings", field: "user_id", index: "by_user_id" },
    { table: "conversations", field: "user_id", index: "by_user_id" },
    { table: "bookmarks", field: "user_id", index: "by_user_id" },
    { table: "decisions", field: "user_id", index: "by_user_id" },
    { table: "patterns", field: "user_id", index: "by_user_id" },
    { table: "file_touches", field: "user_id", index: "by_user_file" },
    { table: "comments", field: "user_id", index: "by_user_id" },
    { table: "sync_cursors", field: "user_id", index: "by_user_id" },
    { table: "rate_limits", field: "user_id", index: "by_user_endpoint" },
    { table: "api_tokens", field: "user_id", index: "by_user_id" },
    { table: "edge_prompt_answers", field: "owner_user_id", index: "by_owner" },
    {
      table: "edge_transcript_receipts",
      field: "owner_user_id",
      index: "by_owner",
    },
    { table: "session_participants", field: "user_id", index: "by_user" },
    {
      table: "session_participants",
      field: "granted_by",
      index: "by_granted_by_rung",
    },
    { table: "claims", field: "holder", index: "by_holder" },
    { table: "claims", field: "request_holder", index: "by_request_holder" },
    { table: "run_event_cursors", field: "owner_user_id", index: "by_owner" },
    { table: "run_terminal_panes", field: "owner_user_id", index: "by_owner" },
    {
      table: "run_turn_projections",
      field: "owner_user_id",
      index: "by_owner",
    },
    // The same transfer moves the dependent heartbeat row.
    { table: "managed_sessions", field: "user_id", index: "by_user_id" },
    { table: "session_metrics", field: "user_id", index: "by_user_collected" },
    { table: "reviews", field: "reviewer_user_id", index: "by_reviewer" },
    {
      table: "team_activity_events",
      field: "actor_user_id",
      index: "by_actor",
    },
    {
      table: "session_insights",
      field: "actor_user_id",
      index: "by_actor_generated_at",
    },
    { table: "day_timelines", field: "user_id", index: "by_user_date" },
    // Team Changes editions have no user_id; the index equality never reaches
    // them, so a merge leaves a team's editions alone.
    { table: "digests", field: "user_id", index: "by_user_scope_date" },
    {
      table: "notifications",
      field: "recipient_user_id",
      index: "by_recipient",
    },
    { table: "agent_tasks", field: "user_id", index: "by_user_run_at" },
    { table: "projects", field: "user_id", index: "by_user_id" },
    { table: "plans", field: "user_id", index: "by_user_id" },
    { table: "tasks", field: "user_id", index: "by_user_id" },
    { table: "orchestration_events", field: "user_id", index: "by_user_id" },
    { table: "progress_events", field: "user_id", index: "by_user_id" },
    { table: "docs", field: "user_id", index: "by_user_id" },
    { table: "doc_presence", field: "user_id", index: "by_user_doc" },
    { table: "workflows", field: "user_id", index: "by_user_id" },
    { table: "workflow_runs", field: "user_id", index: "by_user_id" },
    { table: "client_state", field: "user_id", index: "by_user_id" },
    { table: "daemon_logs", field: "user_id", index: "by_user_timestamp" },
    { table: "plan_templates", field: "user_id", index: "by_user_id" },
    { table: "entity_subscriptions", field: "user_id", index: "by_user" },
    // v2 local-first substrate. Comment view revisions live in the conversation
    // OWNER's domain, so remapping conversations.user_id without migrating these
    // heads resets every merged conversation's revision to 0 for viewers —
    // clients then reject the "moved backwards" coverage and their durable
    // comment views freeze (matrix SRV-05). Receipts must follow the principal
    // or replayed command ids re-execute as duplicates after a merge.
    {
      table: "local_view_heads",
      field: "principal_id",
      index: "by_principal_contract_view",
    },
    {
      table: "local_command_receipts",
      field: "principal_id",
      index: "by_principal_command",
    },
    { table: "authSessions", field: "userId", index: "userId" },
    { table: "authAccounts", field: "userId", index: "userIdAndProvider" },
    {
      table: "pending_messages",
      field: "from_user_id",
      index: "by_user_status",
    },
    // App tables without an index on the user field — small filter scans.
    // Caller may need to re-run if `more` returns true.
    { table: "public_conversations", field: "user_id", index: null },
    { table: "public_comments", field: "user_id", index: null },
    { table: "review_comments", field: "author_user_id", index: null },
    { table: "pending_permissions", field: "resolved_by", index: null },
    {
      table: "github_app_installations",
      field: "installed_by_user_id",
      index: null,
    },
    { table: "message_shares", field: "user_id", index: null },
    { table: "system_config", field: "updated_by", index: null },
    { table: "plans", field: "owner_id", index: null },
    { table: "projects", field: "owner_id", index: null },
    { table: "entity_conversations", field: "user_id", index: null },
    { table: "conversation_read_anchors", field: "user_id", index: "by_user" },
    { table: "relay_viewer_grants", field: "user_id", index: "by_user" },
  ];

// Tables we deliberately skip because they have no user-keyed index and are
// too large to scan within one mutation's read budget. The caller gets a
// `skipped_tables` field listing them so the gap is visible — typically
// these only carry historical provenance and don't affect access checks.
const SKIPPED_LARGE_TABLES: Array<{
  table: string;
  field: string;
  reason: string;
}> = [
  {
    table: "messages",
    field: "from_user_id",
    reason: "no index on optional field; messages table too large to scan",
  },
  {
    table: "notifications",
    field: "actor_user_id",
    reason: "no index on actor; large table",
  },
  {
    table: "task_history",
    field: "user_id",
    reason: "no index; potentially large",
  },
];

// Caps to keep one mutation under the 100MB read budget. Indexed tables can
// pull up to LIMIT matching rows; filter-scan tables are capped tighter
// because each call pays for a full-table read up to FILTER_SCAN_LIMIT.
const INDEXED_LIMIT = 1000;
const FILTER_SCAN_LIMIT = 200;

// Two revision domains collapse into one when principals merge. The merged
// head must be STRICTLY newer than anything either domain ever served —
// clients hold durable coverage from the old domain, and both an equal and a
// lower merged revision would wedge them (equal blocks access transitions by
// design; lower is rejected as moved-backwards). max(from, to) + 1 satisfies
// both, and the +1 also forces a refresh where content may have re-based.
async function mergeLocalViewHead(
  ctx: { db: any },
  row: { _id: string; contract_id: string; view_key: string; revision: number },
  toUserId: string,
): Promise<void> {
  const existing = await ctx.db
    .query("local_view_heads")
    .withIndex("by_principal_contract_view", (q: any) =>
      q
        .eq("principal_id", toUserId)
        .eq("contract_id", row.contract_id)
        .eq("view_key", row.view_key),
    )
    .unique();
  const revision = Math.max(row.revision, existing?.revision ?? 0) + 1;
  if (existing) {
    await ctx.db.patch(existing._id, { revision, updated_at: Date.now() });
    await ctx.db.delete(row._id);
  } else {
    await ctx.db.patch(row._id, {
      principal_id: toUserId,
      revision,
      updated_at: Date.now(),
    });
  }
}

async function mergeRelayViewerGrant(
  ctx: { db: any },
  source: { _id: any; conversation_id: any; expires_at: number },
  toUserId: Id<"users">,
): Promise<void> {
  const matches = await ctx.db
    .query("relay_viewer_grants")
    .withIndex("by_conversation_user", (q: any) =>
      q.eq("conversation_id", source.conversation_id).eq("user_id", toUserId),
    )
    .collect();
  if (matches.length === 0) {
    await ctx.db.patch(source._id, { user_id: toUserId });
    return;
  }
  const [survivor, ...duplicates] = matches;
  const maxExpires = Math.max(
    source.expires_at,
    ...matches.map((row: { expires_at: number }) => row.expires_at),
  );
  if (survivor.expires_at !== maxExpires) {
    await ctx.db.patch(survivor._id, { expires_at: maxExpires });
  }
  for (const duplicate of duplicates) await ctx.db.delete(duplicate._id);
  await ctx.db.delete(source._id);
}

export const mergeDuplicateUser = internalMutation({
  args: {
    from_user_id: v.id("users"),
    to_user_id: v.id("users"),
    dry_run: v.boolean(),
    delete_source: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    if (args.from_user_id === args.to_user_id) {
      throw new Error("from_user_id must differ from to_user_id");
    }

    const from = await ctx.db.get(args.from_user_id);
    const to = await ctx.db.get(args.to_user_id);
    if (!from || !to) {
      throw new Error("from or to user not found");
    }
    if (
      from.email &&
      to.email &&
      from.email.toLowerCase() !== to.email.toLowerCase()
    ) {
      throw new Error(
        `email mismatch — from=${from.email} to=${to.email}; aborting to avoid merging unrelated accounts`,
      );
    }

    if (!args.dry_run) {
      const head = await ctx.db
        .query("conversation_execution_heads")
        .withIndex("by_owner_state", (q) =>
          q.eq("owner_user_id", args.from_user_id),
        )
        .first();
      if (head)
        fencedMoveRefusal(
          { execution_protocol_state: head.protocol_state },
          "throw",
        );
    }

    const perTable: Record<string, number> = {};
    let totalUpdated = 0;
    let more = false;

    for (const { table, field, index } of USER_REFS) {
      let rows: any[];
      if (index) {
        rows = await ctx.db
          .query(table as any)
          .withIndex(index as any, (q: any) => q.eq(field, args.from_user_id))
          .take(INDEXED_LIMIT + 1);
        if (rows.length > INDEXED_LIMIT) {
          more = true;
          rows.length = INDEXED_LIMIT;
        }
      } else {
        rows = await ctx.db
          .query(table as any)
          .filter((q) => q.eq(q.field(field), args.from_user_id))
          .take(FILTER_SCAN_LIMIT + 1);
        if (rows.length > FILTER_SCAN_LIMIT) {
          more = true;
          rows.length = FILTER_SCAN_LIMIT;
        }
      }
      if (rows.length === 0) continue;
      const key = `${table}.${field}`;
      perTable[key] = (perTable[key] ?? 0) + rows.length;
      totalUpdated += rows.length;
      if (!args.dry_run) {
        for (const row of rows) {
          if (table === "session_participants") {
            if (field === "user_id")
              await mergeParticipantRow(ctx, row, args.to_user_id, Date.now());
            else await mergeParticipantGrantor(ctx, row, args.to_user_id);
          } else if (table === "claims") {
            if (field === "holder") {
              if (row.kind === "task") await releaseClearedTaskClaim(ctx, row);
              else await clearTerminalClaim(ctx, row);
            } else
              await ctx.db.patch(row._id, {
                request_id: undefined,
                request_holder: undefined,
              });
          } else if (table === "bookmarks" && field === "user_id") {
            await moveBookmarkPrincipalWithRevision(ctx, row, args.to_user_id);
          } else if (
            table === "review_comments" &&
            isConversationComment(row)
          ) {
            // A conversation comment: its author moves through the comment
            // writer, so the conversation's comment view advances.
            const comment = await getComment(ctx, commentIdOf(row));
            if (comment)
              await patchCommentWithRevision(ctx, comment, {
                user_id: args.to_user_id,
              });
          } else if (table === "managed_sessions") {
            await transferManagedSession(
              ctx,
              row._id as Id<"managed_sessions">,
              args.to_user_id,
            );
          } else if (table === "local_view_heads") {
            await mergeLocalViewHead(ctx, row as any, args.to_user_id);
          } else if (table === "conversation_read_anchors") {
            await mergeReadAnchor(ctx, row, args.to_user_id);
          } else if (table === "relay_viewer_grants") {
            await mergeRelayViewerGrant(ctx, row, args.to_user_id);
          } else if (table === "rate_limits") {
            const matches = await ctx.db
              .query("rate_limits")
              .withIndex("by_user_endpoint", (q) =>
                q.eq("user_id", args.to_user_id).eq("endpoint", row.endpoint),
              )
              .collect();
            const counters: Doc<"rate_limits">[] = [...matches, row];
            const [survivor, ...duplicates] = counters;
            const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
            let windowStart = survivor.window_start;
            let count = 0;
            let lastRequestAt = survivor.last_request_at;
            let sequence = survivor.sequence;
            for (const counter of counters) {
              windowStart = Math.max(windowStart, counter.window_start);
              if (counter.window_start >= cutoff)
                count += counter.request_count;
              if (counter.last_request_at !== undefined)
                lastRequestAt = Math.max(
                  lastRequestAt ?? 0,
                  counter.last_request_at,
                );
              if (counter.sequence !== undefined)
                sequence = Math.max(sequence ?? 0, counter.sequence);
            }
            await ctx.db.patch(survivor._id, {
              user_id: args.to_user_id,
              window_start: windowStart,
              request_count: count,
              last_request_at: lastRequestAt,
              sequence,
            });
            for (const duplicate of duplicates)
              await ctx.db.delete(duplicate._id);
          } else {
            if (table === "conversations" && field === "user_id")
              fencedMoveRefusal(row, "throw");
            await ctx.db.patch(row._id, { [field]: args.to_user_id } as any);
          }
        }
      }
    }

    // users.muted_members — array of user ids. The list of users that could
    // have the source in their muted list is small (hundreds at most).
    const mutedScans = await ctx.db
      .query("users")
      .filter((q) => q.neq(q.field("muted_members"), undefined))
      .take(500);
    let mutedTouched = 0;
    for (const u of mutedScans) {
      const muted = (u as any).muted_members as string[] | undefined;
      if (!muted || !muted.includes(args.from_user_id)) continue;
      mutedTouched++;
      if (!args.dry_run) {
        const updated = muted.map((m) =>
          m === args.from_user_id ? args.to_user_id : m,
        );
        await ctx.db.patch(u._id, { muted_members: updated } as any);
      }
    }
    if (mutedTouched > 0) {
      perTable["users.muted_members"] = mutedTouched;
      totalUpdated += mutedTouched;
    }

    let sourceDeleted = false;
    if (!args.dry_run && args.delete_source && !more) {
      // Refuse if any remaining row still references from_user_id.
      let stragglers = 0;
      for (const { table, field, index } of USER_REFS) {
        const row = index
          ? await ctx.db
              .query(table as any)
              .withIndex(index as any, (q: any) =>
                q.eq(field, args.from_user_id),
              )
              .first()
          : await ctx.db
              .query(table as any)
              .filter((q) => q.eq(q.field(field), args.from_user_id))
              .first();
        if (row) stragglers++;
      }
      if (stragglers > 0) {
        throw new Error(
          `cannot delete source user — ${stragglers} table(s) still reference ${args.from_user_id}`,
        );
      }
      await ctx.db.delete(args.from_user_id);
      sourceDeleted = true;
    }

    return {
      from: {
        _id: from._id,
        email: (from as any).email,
        name: (from as any).name,
      },
      to: { _id: to._id, email: (to as any).email, name: (to as any).name },
      dry_run: args.dry_run,
      total_updated: totalUpdated,
      per_table: perTable,
      more,
      source_deleted: sourceDeleted,
      skipped_tables: SKIPPED_LARGE_TABLES,
    };
  },
});
