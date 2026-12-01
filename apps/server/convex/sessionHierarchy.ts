import { applyHideTransition } from "./cleanup";
import { internal } from "./_generated/api";
import { recomputeWorkspaceForConversation } from "./lib/access";
import { advanceCommentsAccessRevision } from "./commentViewWrites";
import { deleteDepartedShareRedemptions } from "./lib/teamMembershipEnd";
import { admitLiveOnDevice } from "./lib/session-admission.state";
import { internalMutation, mutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  patchConversationLifecycle,
  stampConversationHide,
} from "./lib/sessionStatusWriter";
import { getAuthenticatedUserId } from "./lib/conversationHelpers";
import { isNestingChild, nestingOwnerOf } from "./lib/session-nesting.rules";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { enqueuePendingMessage, formatSessionMessage } from "./pendingMessages";

export const reportNestingRefusal = mutation({
  args: {
    api_token: v.optional(v.string()),
    child_session: v.string(),
    attempted_parent_session: v.optional(v.string()),
    reason: v.string(),
    requested_prompt: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const child = await findConversationByAnyRef(
      ctx,
      args.child_session,
      userId,
    );
    if (!child) return { reported: false };
    const parentId = isNestingChild(child)
      ? child.parent_conversation_id
      : undefined;
    const parent = args.attempted_parent_session
      ? await findConversationByAnyRef(
          ctx,
          args.attempted_parent_session,
          userId,
        )
      : parentId
        ? await ctx.db.get(parentId)
        : null;
    if (
      !parent ||
      parent.user_id !== userId ||
      parent.inbox_killed_at ||
      parent.status === "completed"
    ) {
      return { reported: false };
    }
    const childRef = child.short_id ?? String(child._id).slice(0, 7);
    const boundedReason = args.reason.trim().slice(0, 500);
    const promptLine = args.requested_prompt?.trim()
      ? `\nRequested child task: ${args.requested_prompt.trim().slice(0, 200)}`
      : "";
    const note = `Child session ${childRef} could not start a child session: ${boundedReason}${promptLine}`;
    await enqueuePendingMessage(ctx, parent, parent.user_id, {
      content: formatSessionMessage(childRef, note),
      from_conversation_id: child._id,
      client_id: `nesting-refusal:${child._id}:${Date.now()}`,
    });
    return { reported: true, parent_conversation_id: parent._id };
  },
});

export const clearParentMessageUuid = mutation({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Unauthorized");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Can only modify your own conversations");
    }
    if (conversation.parent_conversation_id) {
      const parent = await ctx.db.get(conversation.parent_conversation_id);
      if (!parent || parent.user_id.toString() !== authUserId.toString()) {
        throw new Error("Parent not found");
      }
      await admitLiveOnDevice(ctx, conversation, {
        kind: "link",
        parent,
        patch: {},
      });
      return true;
    }
    await ctx.db.patch(args.conversation_id, {
      parent_message_uuid: undefined,
    });
    return true;
  },
});

export const setParentConversation = mutation({
  args: {
    conversation_id: v.id("conversations"),
    parent_conversation_id: v.id("conversations"),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || nestingOwnerOf(conv) !== userId) throw new Error("Not found");
    if (
      conv.parent_conversation_id ||
      conv.parent_message_uuid ||
      conv.forked_from
    )
      return;
    // The parent must be the caller's too (linkSessions' rule): a link to
    // someone else's conversation surfaces its title in the caller's lists.
    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || nestingOwnerOf(parent) !== userId)
      throw new Error("Not found");
    await admitLiveOnDevice(ctx, conv, {
      kind: "link",
      parent,
      patch: { is_subagent: true },
    });
  },
});

export const backfillIsSubagent = mutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const batchSize = args.limit ?? 200;
    const result = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .paginate({ numItems: batchSize, cursor: args.cursor ?? null });

    let patched = 0;
    for (const conv of result.page) {
      if (conv.is_subagent !== undefined) continue;
      if (conv.parent_conversation_id && !conv.parent_message_uuid) {
        await ctx.db.patch(conv._id, { is_subagent: true });
        patched++;
      }
    }
    const nextCursor = !result.isDone ? result.continueCursor : null;
    return { scanned: result.page.length, patched, nextCursor };
  },
});

export const linkSessions = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    child_conversation_id: v.id("conversations"),
    subagent_description: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    // A row parented to itself is a subagent of nothing: every list that
    // skips children (inbox, team feed, Now) hides it for good.
    if (args.parent_conversation_id === args.child_conversation_id) return;

    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || parent.user_id !== userId)
      throw new Error("Parent not found");

    const child = await ctx.db.get(args.child_conversation_id);
    if (!child || child.user_id !== userId) throw new Error("Child not found");

    if (child.parent_conversation_id) return;
    await admitLiveOnDevice(ctx, child, {
      kind: "link",
      parent,
      patch: {
        is_subagent: true,
        inbox_dismissed_at: Date.now(),
        ...(args.subagent_description && !child.subagent_description
          ? { subagent_description: args.subagent_description }
          : {}),
      },
    });
  },
});

// Link a VISIBLE child to the session that spawned it (agent-team teammate →
// its lead). Unlike linkSessions this neither marks the child a subagent nor
// dismisses it — the child stays a first-class inbox card; the pointer only
// powers the "Parent" click-through and teammate-name resolution. Also stamps
// both sides with the agent-team identity: the child's teamName/agentName come
// from its JSONL stamps, and the lead (whose transcript is never stamped) gets
// agent_name "team-lead" so siblings can resolve it by name.
export const linkSpawnedBy = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    child_conversation_id: v.id("conversations"),
    agent_team_name: v.optional(v.string()),
    agent_name: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || parent.user_id !== userId)
      throw new Error("Parent not found");

    const child = await ctx.db.get(args.child_conversation_id);
    if (!child || child.user_id !== userId) throw new Error("Child not found");

    if (!child.spawned_by_conversation_id) {
      await ctx.db.patch(args.child_conversation_id, {
        spawned_by_conversation_id: args.parent_conversation_id,
        ...(args.agent_team_name && !child.agent_team_name
          ? { agent_team_name: args.agent_team_name }
          : {}),
        ...(args.agent_name && !child.agent_name
          ? { agent_name: args.agent_name }
          : {}),
      });
    }

    if (args.agent_team_name && !parent.agent_team_name) {
      await ctx.db.patch(args.parent_conversation_id, {
        agent_team_name: args.agent_team_name,
        ...(parent.agent_name ? {} : { agent_name: "team-lead" }),
      });
    }
  },
});

export const linkPlanHandoff = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    child_conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const child = await ctx.db.get(args.child_conversation_id);
    if (!child || nestingOwnerOf(child) !== userId)
      throw new Error("Child not found");

    if (isNestingChild(child))
      throw new Error("A nesting child cannot become a plan handoff");
    if (child.parent_message_uuid === "plan-handoff") return;
    if (child.parent_message_uuid || child.forked_from)
      throw new Error("A fork cannot become a plan handoff");
    if (args.parent_conversation_id === args.child_conversation_id) return;
    // The parent must be the caller's too (linkSessions' rule).
    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || nestingOwnerOf(parent) !== userId)
      throw new Error("Parent not found");

    await ctx.db.patch(args.child_conversation_id, {
      parent_conversation_id: args.parent_conversation_id,
      parent_message_uuid: "plan-handoff",
    });
  },
});

export const adminLookupConversation = mutation({
  args: {
    conversation_id: v.optional(v.id("conversations")),
    session_id: v.optional(v.string()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    let conv;
    if (args.conversation_id) {
      conv = await ctx.db.get(args.conversation_id);
      if (conv && conv.user_id.toString() !== userId.toString()) conv = null;
    } else if (args.session_id) {
      conv = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q: any) =>
          q.eq("session_id", args.session_id),
        )
        .filter((q: any) => q.eq(q.field("user_id"), userId))
        .first();
    }
    if (!conv) return null;
    return {
      _id: conv._id,
      session_id: conv.session_id,
      title: conv.title,
      parent_conversation_id: conv.parent_conversation_id,
      parent_message_uuid: conv.parent_message_uuid,
      is_subagent: conv.is_subagent,
      inbox_dismissed_at: conv.inbox_dismissed_at,
      project_path: conv.project_path,
      created_at: conv._creationTime,
    };
  },
});

export const adminFindChildren = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const children = await ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q) =>
        q.eq("parent_conversation_id", args.parent_conversation_id),
      )
      .collect();
    // Scope to the caller's own children, matching adminLookupConversation. The
    // sibling was correctly user-scoped; this one dropped it and listed any
    // parent's children.
    return children
      .filter((c) => c.user_id.toString() === userId.toString())
      .map((c) => ({
        _id: c._id,
        session_id: c.session_id,
        title: c.title,
        is_subagent: c.is_subagent,
        parent_conversation_id: c.parent_conversation_id,
      }));
  },
});

export const adminLinkChildrenBySessionId = mutation({
  args: {
    parent_session_id: v.string(),
    child_session_ids: v.array(v.string()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");

    const parent = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) =>
        q.eq("session_id", args.parent_session_id),
      )
      .filter((q) => q.eq(q.field("user_id"), userId))
      .first();
    if (!parent) throw new Error("Parent not found");

    const results: Array<{
      session_id: string;
      status: string;
      conversation_id?: string;
    }> = [];
    for (const childSessionId of args.child_session_ids) {
      const child = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", childSessionId))
        .filter((q) => q.eq(q.field("user_id"), userId))
        .first();
      if (!child) {
        results.push({ session_id: childSessionId, status: "not_found" });
        continue;
      }
      if (child.parent_conversation_id === parent._id) {
        results.push({
          session_id: childSessionId,
          status: "already_linked",
          conversation_id: child._id,
        });
        continue;
      }
      await admitLiveOnDevice(ctx, child, {
        kind: "link",
        parent,
        patch: {
          is_subagent: true,
          inbox_dismissed_at: Date.now(),
        },
      });
      results.push({
        session_id: childSessionId,
        status: "linked",
        conversation_id: child._id,
      });
    }
    return {
      parent_id: parent._id,
      parent_session_id: parent.session_id,
      results,
    };
  },
});

export const adminUnlinkSession = mutation({
  args: {
    session_id: v.string(),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), userId))
      .first();
    if (!conv) throw new Error("Not found");
    await patchConversationLifecycle(ctx, conv._id, {
      parent_conversation_id: undefined,
      is_subagent: undefined,
    });
    return { unlinked: conv._id };
  },
});

export const purgeDepartedShareRedemptions = internalMutation({
  args: {
    user_id: v.id("users"),
    team_id: v.id("teams"),
    cursor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await deleteDepartedShareRedemptions(
      ctx,
      args.user_id,
      args.team_id,
      args.cursor,
    );
  },
});

export const recomputeTreeWorkspaces = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    depth: v.optional(v.number()),
    cursor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const depth = args.depth ?? 0;
    const row = await ctx.db.get(args.conversation_id);
    if (row && !args.cursor) {
      await recomputeWorkspaceForConversation(ctx, row);
      if (depth > 0) await advanceCommentsAccessRevision(ctx, row);
    }
    if (!row || depth >= 2) return;
    const children = await ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q) =>
        q.eq("parent_conversation_id", row._id),
      )
      .paginate({ cursor: args.cursor ?? null, numItems: 100 });
    for (const child of children.page) {
      if (!isNestingChild(child)) continue;
      await ctx.scheduler.runAfter(
        0,
        internal.sessionHierarchy.recomputeTreeWorkspaces,
        {
          conversation_id: child._id,
          depth: depth + 1,
        },
      );
    }
    if (!children.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.sessionHierarchy.recomputeTreeWorkspaces,
        {
          conversation_id: row._id,
          depth,
          cursor: children.continueCursor,
        },
      );
    }
  },
});

export const clearPresence = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const presence = await ctx.db.query("user_presence").take(500);
    for (const row of presence) await ctx.db.delete(row._id);
    if (presence.length === 500)
      return {
        presence: presence.length,
        ended: 0,
        done: false,
        cursor: args.cursor,
      };
    const page = await ctx.db.query("conversations").paginate({
      cursor: args.cursor ?? null,
      numItems: 16,
      maximumBytesRead: 512 * 1024,
    });
    let ended = 0;
    for (const row of page.page) {
      if (
        !row.parent_conversation_id ||
        row.parent_message_uuid ||
        row.status === "completed"
      )
        continue;
      const at = Date.now();
      await stampConversationHide(ctx, row._id, "inbox_dismissed_at", at);
      await applyHideTransition(
        ctx,
        row,
        { inbox_dismissed_at: at },
        {
          cascade: false,
          forceKill: true,
          cause: "session-nesting-reset",
        },
      );
      ended++;
    }
    return {
      presence: presence.length,
      ended,
      done: page.isDone,
      cursor: page.continueCursor,
    };
  },
});
