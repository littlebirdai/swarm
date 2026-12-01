import { mayActInSession } from "./lib/participant-access.rules";
import { isConversationExecutionStopped } from "./lib/sessionStarts";
import { findClaim } from "./lib/claims";
import { bindingHasBatonCapability } from "./lib/edge/baton-capabilities.rules";
import { TAKEOVER_FENCE_CAPABILITY } from "@codecast/edge-contract";
import { isConversationSafetyBlocked } from "./conversationSafety";
import { observedTurnValidator } from "./lib/pending-message-enqueue.rules";
import {
  readBrowserSteerContext,
  startSteerTakeover,
  steerQueue,
} from "./lib/edge/steer-takeover.state";
import { mutation, query } from "./functions";
import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { api } from "./_generated/api";
import { participantStanding } from "./lib/participant-access.rules";
import { atLeast, type GrantedRung } from "./lib/participant-rungs.rules";

export const steerClaimState = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }) => {
    const conversation = await ctx.db.get(conversation_id);
    if (
      conversation?.execution_protocol_state !== "fenced" ||
      !conversation.owner_device_id
    )
      return null;
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    const standing = await participantStanding(ctx, viewer, conversation);
    if (!standing) return null;
    const now = Date.now();
    const run = await readBrowserSteerContext(ctx, conversation, now);
    if (
      isConversationSafetyBlocked(conversation) ||
      (!run && !isConversationExecutionStopped(conversation))
    )
      return null;
    const owner = standing.rung === "owner";
    const canSend = atLeast(standing.rung, "drive");
    const takeover = run?.takeover?.state === "pending" ? run.takeover : null;
    const candidate = run?.holder ?? takeover?.previous_holder;
    const holder =
      candidate &&
      (await mayActInSession(ctx, candidate, conversation, "steer"))
        ? candidate
        : undefined;
    const person = holder ? await ctx.db.get(holder) : null;
    const active = run?.head.active_delivery_attempt_id
      ? await ctx.db.get(run.head.active_delivery_attempt_id)
      : null;
    const activeMessage = active ? await ctx.db.get(active.message_id) : null;
    const delivery =
      activeMessage?.from_user_id === viewer &&
      (active?.state === "delivery-started" || active?.state === "ambiguous")
        ? active.state
        : null;
    return {
      _id: conversation_id,
      viewer,
      owner,
      turn: run?.address ?? null,
      holder: holder
        ? { id: holder, name: person?.name?.trim() || "Collaborator" }
        : null,
      baton_token: run?.batonToken ?? null,
      delivery,
      takeover_pending: !!takeover,
      fence_id: owner && !takeover?.handed_out ? (takeover?.id ?? null) : null,
      can_take_over:
        owner &&
        !!run?.address &&
        bindingHasBatonCapability(run.binding, TAKEOVER_FENCE_CAPABILITY) ===
          true,
      can_send: canSend,
      can_steer:
        canSend &&
        !!run?.address &&
        !!run.projection.open_turn?.starter &&
        !takeover &&
        (holder === viewer || (!holder && !active)),
      fresh_for_ms: run
        ? Math.max(
            0,
            Math.min(
              run.lease.expires_at,
              run.holderExpiresAt ?? run.lease.expires_at,
            ) - now,
          )
        : 0,
      queue: run
        ? await steerQueue(ctx, run, viewer)
        : { items: [], more: false, others_waiting: false },
    };
  },
});

export const takeOverSteer = mutation({
  args: {
    conversation_id: v.id("conversations"),
    expected: observedTurnValidator,
    expected_holder: v.id("users"),
    expected_token: v.union(v.number(), v.null()),
  },
  handler: async (ctx, args) => {
    const refused = { status: "refused" } as const;
    const viewer = await getAuthUserId(ctx);
    const conversation = viewer ? await ctx.db.get(args.conversation_id) : null;
    if (
      !viewer ||
      !conversation ||
      (await participantStanding(ctx, viewer, conversation))?.rung !==
        "owner" ||
      isConversationSafetyBlocked(conversation)
    )
      return refused;
    const now = Date.now();
    const run = await readBrowserSteerContext(ctx, conversation, now);
    if (!run) return refused;
    return startSteerTakeover(
      ctx,
      run,
      viewer,
      args.expected,
      args.expected_holder,
      args.expected_token,
      now,
    );
  },
});

export const cancelSteerTakeover = mutation({
  args: { conversation_id: v.id("conversations"), fence_id: v.string() },
  handler: async (ctx, args) => {
    const refused = { status: "refused" } as const;
    const viewer = await getAuthUserId(ctx);
    const conversation = viewer ? await ctx.db.get(args.conversation_id) : null;
    if (
      !viewer ||
      !conversation ||
      (await participantStanding(ctx, viewer, conversation))?.rung !== "owner"
    )
      return refused;
    const row = await findClaim(ctx.db, {
      kind: "steer",
      id: args.conversation_id,
    });
    if (
      !row ||
      row.takeover?.state !== "pending" ||
      row.takeover.handed_out ||
      row.takeover.id !== args.fence_id ||
      row.takeover.owner !== viewer
    )
      return refused;
    await ctx.db.patch(row._id, { takeover: undefined });
    return { status: "cancelled" } as const;
  },
});

export async function dispatchSteerComposer(
  runMutation: MutationCtx["runMutation"],
  [convId, command]: [
    Id<"conversations">,
    (
      | { kind: "cancel"; fenceId: string }
      | {
          kind: "takeover";
          expected: { id: string; run: number; start_event_seq: number };
          holder: Id<"users">;
          token: number | null;
        }
      | {
          kind: "send";
          clientId: string;
          text: string;
          imageIds?: Id<"_storage">[];
          quoteIds?: string[];
          typedWords?: string;
          observed?: { id: string; run: number; start_event_seq: number };
        }
    ),
  ],
) {
  const target = { conversation_id: convId };
  switch (command.kind) {
    case "cancel":
      return runMutation(api.collab.cancelSteerTakeover, {
        ...target,
        fence_id: command.fenceId,
      });
    case "takeover":
      return runMutation(api.collab.takeOverSteer, {
        ...target,
        expected: command.expected,
        expected_holder: command.holder,
        expected_token: command.token,
      });
    case "send":
      try {
        return await runMutation(api.pendingMessages.sendMessageV2, {
          ...target,
          command_id: command.clientId,
          client_id: command.clientId,
          content: command.text,
          image_storage_ids: command.imageIds,
          quote_client_ids: command.quoteIds,
          typed: command.typedWords,
          observed_turn: command.observed,
        });
      } catch (error) {
        if (error instanceof ConvexError && error.data?.code === "STALE_TURN")
          return { status: "rejected", code: "STALE_TURN" } as const;
        throw error;
      }
  }
}

export type ParticipantCommand =
  | { kind: "request"; conversationId: Id<"conversations">; rung: GrantedRung }
  | {
      kind: "grant";
      conversationId: Id<"conversations">;
      userId: Id<"users">;
      rung: GrantedRung;
      requestedAt: number | null;
    }
  | {
      kind: "lower";
      conversationId: Id<"conversations">;
      userId: Id<"users">;
      rung: GrantedRung;
    }
  | {
      kind: "refuse";
      conversationId: Id<"conversations">;
      userId: Id<"users">;
      requestedAt: number;
    };

export function dispatchParticipant(
  runMutation: MutationCtx["runMutation"],
  command: ParticipantCommand,
) {
  switch (command.kind) {
    case "request":
      return runMutation(api.participants.request, {
        conversation_id: command.conversationId,
        rung: command.rung,
      });
    case "grant":
      return runMutation(api.participants.grant, {
        conversation_id: command.conversationId,
        user_id: command.userId,
        rung: command.rung,
        requested_at: command.requestedAt,
      });
    case "lower":
      return runMutation(api.participants.lower, {
        conversation_id: command.conversationId,
        user_id: command.userId,
        rung: command.rung,
      });
    case "refuse":
      return runMutation(api.participants.refuse, {
        conversation_id: command.conversationId,
        user_id: command.userId,
        requested_at: command.requestedAt,
      });
  }
}
