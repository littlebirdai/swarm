import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import {
  deleteSomeTerminalRows,
  deleteTerminalShare,
  deleteTerminalViewer,
} from "./lib/terminalWatchRows";
import { deleteBookmarkWithRevision } from "./bookmarkViewWrites";
import { nextTerminalControl } from "./lib/claims";
import { deleteModState } from "./lib/mod-state-rows";
import { assertNoTeamLosesLastRecoveryAdmin } from "./lib/teamSsoConfig";
import { endPersonBatons, releaseGrantsBy } from "./lib/participant-rung.state";
import {
  releaseClearedTaskClaim,
  releaseSessionTaskClaim,
} from "./lib/taskClaims";

// Deleting an account runs in budgeted background passes: an account with a
// few hundred sessions holds far more rows than one mutation can delete inside
// its time limit. Access goes first (sign-in sessions and CLI tokens), so the
// account is unusable from the first pass; the user row and its sign-in
// identities go last, once nothing else references it.

// (table, index, field) for every row the account owns. Index leads on field.
const FIRST: ReadonlyArray<readonly [string, string, string]> = [
  ["authSessions", "userId", "userId"],
  ["api_tokens", "by_user_id", "user_id"],
  ["mcp_broker_capabilities", "by_user_session", "user_id"],
];
const AFTER_CONVERSATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["session_participants", "by_user", "user_id"],
  ["decisions", "by_user_id", "user_id"],
  ["patterns", "by_user_id", "user_id"],
  ["sync_cursors", "by_user_id", "user_id"],
  ["rate_limits", "by_user_endpoint", "user_id"],
  ["pending_messages", "by_user_status", "from_user_id"],
  ["managed_sessions", "by_user_id", "user_id"],
  ["side_answers", "by_user", "user_id"],
  ["relay_viewer_grants", "by_user", "user_id"],
  ["suggestion_outcomes", "by_user_created", "user_id"],
  ["notifications", "by_recipient", "recipient_user_id"],
  ["daemon_logs", "by_user_timestamp", "user_id"],
  ["reviews", "by_reviewer", "reviewer_user_id"],
  ["team_activity_events", "by_actor", "actor_user_id"],
  ["team_memberships", "by_user_id", "user_id"],
  ["directory_team_mappings", "by_user_id", "user_id"],
  ["client_state", "by_user_id", "user_id"],
  ["approval_decisions", "by_owner", "owner_user_id"],
  ["approval_runs", "by_owner", "owner_user_id"],
  ["edge_prompt_answers", "by_owner", "owner_user_id"],
  ["edge_transcript_receipts", "by_owner", "owner_user_id"],
  ["run_leases", "by_owner", "owner_user_id"],
  ["pending_worktree_retirements", "by_owner_device_key", "owner_user_id"],
  ["run_event_cursors", "by_owner", "owner_user_id"],
  ["run_terminal_panes", "by_owner", "owner_user_id"],
  ["run_turn_projections", "by_owner", "owner_user_id"],
  ["sso_auth_requests", "by_user_id", "user_id"],
  ["authAccounts", "userIdAndProvider", "userId"],
];

const PASS_BUDGET = 500;
const CONVERSATIONS_PER_PASS = 100;
const TERMINAL_ROWS_PER_PASS = 20;
const TERMINAL_SCAN_FACTOR = 10;

async function deleteOwned(
  ctx: MutationCtx,
  userId: Id<"users">,
  tables: ReadonlyArray<readonly [string, string, string]>,
  budget: number,
): Promise<number> {
  for (const [table, index, field] of tables) {
    if (budget <= 0) break;
    const rows = await (ctx.db as any)
      .query(table)
      .withIndex(index, (q: any) => q.eq(field, userId))
      .take(budget);
    for (const row of rows) await ctx.db.delete(row._id);
    budget -= rows.length;
  }
  return budget;
}

/** One budgeted pass over the account. Returns true when rows remain. */
export async function purgeAccountPass(
  ctx: MutationCtx,
  userId: Id<"users">,
): Promise<boolean> {
  let budget = await deleteOwned(ctx, userId, FIRST, PASS_BUDGET);
  if (budget <= 0) return true;

  const heldClaims = await ctx.db
    .query("claims")
    .withIndex("by_holder", (q) => q.eq("holder", userId))
    .take(budget);
  for (const claim of heldClaims) {
    if (claim.kind === "task") {
      await releaseClearedTaskClaim(ctx, claim);
      if (claim.request_holder === userId) {
        await ctx.db.patch(claim._id, {
          request_id: undefined,
          request_holder: undefined,
        });
      }
      continue;
    }
    await ctx.db.patch(claim._id, {
      holder: undefined,
      lease_until: 0,
      ...(claim.request_holder === userId
        ? { request_id: undefined, request_holder: undefined }
        : {}),
      ...(claim.purpose !== undefined ? { purpose: undefined } : {}),
      ...(claim.task !== undefined ? { task: undefined } : {}),
      ...(claim.terminal && {
        terminal: {
          ...nextTerminalControl(claim.terminal),
          ended_at: Date.now(),
        },
      }),
    });
  }
  budget -= heldClaims.length;
  if (budget <= 0) return true;

  const receipts = await ctx.db
    .query("claims")
    .withIndex("by_request_holder", (q) => q.eq("request_holder", userId))
    .take(budget);
  for (const claim of receipts) {
    await ctx.db.patch(claim._id, {
      request_id: undefined,
      request_holder: undefined,
    });
  }
  budget -= receipts.length;
  if (budget <= 0) return true;
  budget -= (await endPersonBatons(ctx, userId, budget)).length;
  if (budget <= 0) return true;
  for (const [index, field] of [
    ["by_takeover_owner", "takeover.owner"],
    ["by_takeover_previous_holder", "takeover.previous_holder"],
  ] as const) {
    const claims = await ctx.db
      .query("claims")
      .withIndex(index, (q) => q.eq(field, userId))
      .take(budget);
    for (const claim of claims) {
      const takeover = claim.takeover;
      if (!takeover) continue;
      await ctx.db.patch(claim._id, {
        takeover: {
          ...takeover,
          owner: takeover.owner === userId ? undefined : takeover.owner,
          previous_holder:
            takeover.previous_holder === userId
              ? undefined
              : takeover.previous_holder,
        },
      });
    }
    budget -= claims.length;
    if (budget <= 0) return true;
  }

  const shares = await ctx.db
    .query("terminal_watch_shares")
    .withIndex("by_owner_team", (q) => q.eq("owner_id", userId))
    .take(TERMINAL_ROWS_PER_PASS * TERMINAL_SCAN_FACTOR);
  const sharesDeleted = await deleteSomeTerminalRows(
    shares,
    (share) => deleteTerminalShare(ctx.db, share),
    TERMINAL_ROWS_PER_PASS,
  );
  if (
    sharesDeleted === TERMINAL_ROWS_PER_PASS ||
    (sharesDeleted > 0 &&
      shares.length === TERMINAL_ROWS_PER_PASS * TERMINAL_SCAN_FACTOR)
  )
    return true;
  const views = await ctx.db
    .query("terminal_watch_viewers")
    .withIndex("by_user", (q) => q.eq("user_id", userId))
    .take(TERMINAL_ROWS_PER_PASS * TERMINAL_SCAN_FACTOR);
  const viewsDeleted = await deleteSomeTerminalRows(
    views,
    (view) => deleteTerminalViewer(ctx.db, view),
    TERMINAL_ROWS_PER_PASS,
  );
  if (
    viewsDeleted === TERMINAL_ROWS_PER_PASS ||
    (viewsDeleted > 0 &&
      views.length === TERMINAL_ROWS_PER_PASS * TERMINAL_SCAN_FACTOR)
  )
    return true;

  // Each conversation's own rows are purged by its own scheduled job.
  const conversations = await ctx.db
    .query("conversations")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .take(CONVERSATIONS_PER_PASS);
  for (const conv of conversations) {
    if (conv.active_task_id) {
      await releaseSessionTaskClaim(ctx, conv, undefined, {
        skipUnbindConv: true,
      });
    }
    await ctx.db.delete(conv._id);
    await ctx.scheduler.runAfter(
      0,
      internal.sessionDelete.purgeConversationRows,
      {
        conversation_id: String(conv._id),
      },
    );
  }
  if (conversations.length === CONVERSATIONS_PER_PASS) return true;

  const bookmarks = await ctx.db
    .query("bookmarks")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .take(budget);
  for (const b of bookmarks) await deleteBookmarkWithRevision(ctx, b);
  budget -= bookmarks.length;
  if (budget <= 0) return true;

  const mods = await ctx.db
    .query("mods")
    .withIndex("by_user_name", (q) => q.eq("user_id", userId))
    .collect();
  for (const mod of mods) {
    if (budget <= 0) return true;
    budget -= await deleteModState(ctx, mod, budget);
  }
  if (budget <= 0) return true;

  budget -= await releaseGrantsBy(ctx, userId, budget);
  if (budget <= 0) return true;

  budget = await deleteOwned(ctx, userId, AFTER_CONVERSATIONS, budget);
  if (budget <= 0) return true;

  if (await ctx.db.get(userId)) await ctx.db.delete(userId);
  return false;
}

export const purgeAccount = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args): Promise<void> => {
    if (await purgeAccountPass(ctx, args.user_id)) {
      await ctx.scheduler.runAfter(
        0,
        internal.accountDelete.purgeAccount,
        args,
      );
    }
  },
});

/** The signed-in user deletes their own account. Returns at once; the data
 *  goes in background passes, starting with every way to sign in. */
export async function startAccountDeletion(ctx: MutationCtx) {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  if (!(await ctx.db.get(userId))) throw new Error("User not found");
  await assertNoTeamLosesLastRecoveryAdmin(ctx, userId);
  await ctx.scheduler.runAfter(0, internal.accountDelete.purgeAccount, {
    user_id: userId,
  });
  return { completed: true, message: "Account permanently deleted" };
}

// Support path: delete an account on its owner's behalf (apps/server/run.sh).
export const adminDeleteAccount = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .unique();
    if (!user) throw new Error("User not found");
    await assertNoTeamLosesLastRecoveryAdmin(ctx, user._id);
    await ctx.scheduler.runAfter(0, internal.accountDelete.purgeAccount, {
      user_id: user._id,
    });
    return { user_id: user._id };
  },
});
