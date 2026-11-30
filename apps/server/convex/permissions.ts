import { verifyDeviceApiToken } from "@platform/auth/convex";
import { settleCard } from "./lib/approval-card.state";
import {
  cardAnswerer,
  rememberableAllowRules,
} from "./lib/approval-authority.rules";
import { loadConversationApprovalLayers } from "./lib/approval-policy.rules";
import { redactSecrets } from "./redact";
import { settlePermissionProposals, viewerSeesDetail } from "./teamSuggestions";
import { mutation, query, internalMutation } from "./functions";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { readOwnedPromptCards } from "./lib/owned-prompt-cards.query";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import type { Id } from "./_generated/dataModel";
import {
  finishPromptAnswer,
  nextPromptAnswer,
  observedFencedTurn,
} from "./lib/edge/prompt-answers.route";
import { checkConversationAccess } from "./privacy";
export async function getAuthenticatedUserId(
  ctx: { db: any },
  apiToken?: string,
): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) {
    return sessionUserId;
  }

  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) {
      return result.userId;
    }
  }

  return null;
}

export const cancelPermissionRequest = mutation({
  args: { permission_id: v.id("pending_permissions"), api_token: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    const card = await ctx.db.get(args.permission_id);
    if (!auth || !card || card.status !== "pending") return false;
    const conversation = await ctx.db.get(card.conversation_id);
    if (
      conversation?.user_id !== auth.userId ||
      conversation.owner_device_id !== auth.deviceId
    )
      return false;
    const settled = await settleCard(ctx, card, {
      status: "cancelled",
      answer: { type: "cancel" },
      settled_by: { kind: "system", reason: "agent_cancelled" },
    });
    if (settled) await settlePermissionProposals(ctx, card, "cancelled");
    return settled;
  },
});

export const getObservedFencedTurn = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }) =>
    observedFencedTurn(ctx, conversation_id, await getAuthUserId(ctx)),
});

const edgeDevice = {
  bearer: v.string(),
  machine: v.string(),
  boot: v.string(),
};
export const nextEdgePromptAnswer = internalMutation({
  args: edgeDevice,
  handler: nextPromptAnswer,
});
export const finishEdgePromptAnswer = internalMutation({
  args: {
    ...edgeDevice,
    command_id: v.string(),
    claim: v.optional(
      v.object({
        session: v.string(),
        run: v.number(),
        fencing_token: v.string(),
      }),
    ),
  },
  handler: finishPromptAnswer,
});

export const cancelPendingPermissions = mutation({
  args: {
    session_id: v.string(),
    // Only cancel records created at or before this timestamp. Guards against
    // a race where the daemon triggers cancellation on transition out of
    // permission_blocked, but Claude Code emits a fresh permission_prompt for
    // the next tool while the cancel is in flight. Without this guard, the
    // cancel mutation could land after the new record is inserted and
    // erroneously cancel it.
    created_before: v.optional(v.number()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    if (!auth) return 0;
    const cutoff = args.created_before ?? Date.now();
    const pending = await ctx.db
      .query("pending_permissions")
      .withIndex("by_session", (q) => q.eq("session_id", args.session_id))
      .filter((q) =>
        q.and(
          q.eq(q.field("status"), "pending"),
          q.lte(q.field("created_at"), cutoff),
        ),
      )
      .collect();

    let cancelled = 0;
    for (const p of pending) {
      const conv = await ctx.db.get(p.conversation_id);
      if (
        p.fenced_prompt_id !== undefined ||
        conv?.user_id !== auth.userId ||
        conv.owner_device_id !== auth.deviceId
      )
        continue;
      if (
        await settleCard(ctx, p, {
          status: "cancelled",
          answer: { type: "cancel" },
          settled_by: { kind: "system", reason: "agent_cancelled" },
        })
      ) {
        await settlePermissionProposals(ctx, p, "cancelled");
        cancelled++;
      }
    }
    return cancelled;
  },
});

export const listOwnedPromptCards = query({
  args: {
    conversation_id: v.id("conversations"),
    paginationOpts: paginationOptsValidator,
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    const conversation = await ctx.db.get(args.conversation_id);
    if (
      !auth ||
      conversation?.user_id !== auth.userId ||
      conversation.owner_device_id !== auth.deviceId ||
      conversation.execution_protocol_state !== "fenced"
    )
      throw new Error("Fenced prompt cards are unavailable");

    return readOwnedPromptCards(ctx, conversation._id, args.paginationOpts);
  },
});

export const getPendingPermissions = query({
  args: {
    conversation_id: v.id("conversations"),
    // A client that draws proposals for non-runners (web teamProposals) asks
    // for their rows; any other client keeps getting only the runner's, so
    // it never draws an Approve its viewer cannot press.
    as_proposer: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return [];
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return [];
    }

    // The runner answers. A team member or owner who can open the session
    // sees the same rows so they can propose an answer the runner presses
    // (teamSuggestions.proposePermissionFor). A share link's viewer does not.
    const runner = conversation.user_id.toString() === userId.toString();
    // A bot-run session's prompts are answered from that account's own view,
    // which never shows a person's proposal, so nobody is offered one.
    const proposer =
      !runner &&
      args.as_proposer &&
      !(await ctx.db.get(conversation.user_id))?.is_bot &&
      (await viewerSeesDetail(ctx, userId, conversation));
    const sharedFenced =
      !runner &&
      conversation.execution_protocol_state === "fenced" &&
      (await checkConversationAccess(ctx, userId, conversation)) !== "denied";
    if (!runner && !proposer && !sharedFenced) return [];

    const permissions = await ctx.db
      .query("pending_permissions")
      .withIndex("by_conversation_status", (q) =>
        q.eq("conversation_id", args.conversation_id).eq("status", "pending"),
      )
      .collect();
    const policy =
      runner && permissions.some((card) => card.kind === "permission")
        ? await loadConversationApprovalLayers(ctx, conversation)
        : null;
    return Promise.all(
      permissions
        .sort((a, b) => a.created_at - b.created_at)
        .map(async (card) => {
          const user = await cardAnswerer(ctx, conversation, card);
          const answerer = {
            can_answer: user === userId,
            name: (await ctx.db.get(user))?.name ?? "Session owner",
          };
          if (runner)
            return {
              ...card,
              answerer,
              remember_allow: policy
                ? rememberableAllowRules(conversation, card, policy)
                : [],
            };
          const question =
            card.kind === "question_routine" && card.question?.type === "form"
              ? {
                  type: "form" as const,
                  summary: card.question.summary,
                  schema: card.question.schema,
                }
              : card.kind === "question_routine" &&
                  card.question?.type === "input"
                ? {
                    type: "input" as const,
                    summary: card.question.summary,
                    questions: card.question.questions?.map(
                      ({ id, label, options, multiple }) => ({
                        id,
                        label,
                        multiple,
                        options: options?.map(({ id, label }) => ({
                          id,
                          label,
                        })),
                      }),
                    ),
                  }
                : undefined;
          return {
            _id: card._id,
            _creationTime: card._creationTime,
            conversation_id: card.conversation_id,
            kind: card.kind,
            tool_name: card.tool_name,
            tool_call_id: card.tool_call_id,
            arguments_preview: proposer
              ? redactSecrets(card.arguments_preview)
              : "",
            status: card.status,
            created_at: card.created_at,
            question,
            answerer,
          };
        }),
    );
  },
});
