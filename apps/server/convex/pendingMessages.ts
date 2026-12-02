import {
  releaseHeldSessionMessages,
  shouldHoldRefusedSessionSend,
} from "./lib/pending-session-admission.state";
import { isNestingChild } from "./lib/session-nesting.rules";
import { admitLiveOnDevice } from "./lib/session-admission.state";
import { requestOwnedResume } from "./lib/fenced-session-resume.state";
import { admitAgentSend } from "./lib/execution-steer-admission.rules";
import { writePendingStatus } from "./lib/sessionStatusWriter";
import { heartbeatsFor } from "./lib/sessionHeartbeat";
import { isReservedDevice } from "@codecast/cloud-hosts/cloudPlacement";
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/sessions/pendingStatus";
import { noteScreenRecordingSent } from "./lib/screenRecordingSent";
import { steeringOwnerFor, suggestFromTeammate } from "./teamSuggestions";
import { isWorkflowRunLog } from "./lib/runLog";
import { adoptionRefusesRemoteInput } from "./lib/watch-adopt.state";
import { fail } from "./lib/execution-binding.validators";
import {
  advanceNonterminalHead,
  executionHead,
} from "./lib/execution-binding.state";
import { hasNonterminalDelivery } from "./lib/execution-queue.reads";
import { isTerminalDeliveryState } from "./lib/executionQueue";
import { clientRunAnswerRefusal } from "./lib/commandRuns";
import { formatShare, formatTokens, wakeCost, wakeFieldsOf } from "./wakeCost";
import { noteWriteCause } from "./lifecycleEvents";
import type { RegisteredMutation } from "convex/server";
import {
  mutation,
  query,
  internalMutation,
  internalQuery,
  internalAction,
  type QueryCtx,
} from "./functions";
import { v, type Infer } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  HOSTED_IMAGE_REFUSAL,
  HOSTED_INPUT_MAX_CHARS,
  type WakeCause,
} from "@codecast/hosted-assistant/assistant";
import {
  findConversationByAnyRef,
  findConversationByAnyRefWhere,
} from "./conversationSessionLookup";
import { checkConversationAccess, standsWithRunner } from "./privacy";
import { mayActInSession } from "./lib/participant-access.rules";
import {
  ackAssignmentOnEngage,
  addSessionOwnerRow,
  conversationHasHumanStarter,
  listSessionOwnerIds,
  syncPrimaryOwnerCache,
} from "./sessionOwners";
import {
  admitFencedHumanSend,
  observedTurnValidator,
  requireFencedClientId,
  type PendingMessageEnqueueFields,
} from "./lib/pending-message-enqueue.rules";
import { requireUser } from "./lib/auth";
import { runLocalCommand } from "./localFirstCommands";
import {
  composerChannel,
  insertEnqueuedPendingMessage,
  releaseQueuedRows,
  reviveConversationOnDelivery,
} from "./pendingMessageWrites";
import { patchConversationLifecycle } from "./lib/sessionStatusWriter";
import {
  formatUserMessage,
  formatSessionMessage,
  sessionMessageIntentOf,
  restoreFrameTags,
  SESSION_MESSAGE_OPEN_TAG,
  type SessionMessageIntent,
} from "@codecast/messages/machineMessages";
import { isReviveClientId } from "@codecast/agent-clients/apiErrorBanner";
import { isStashHidden } from "@codecast/inbox/inboxProjection";
import { sendArrival, type SendArrival } from "@codecast/messages/sendArrival";
import {
  answeredThreadStateFields,
  hasThreadState,
} from "@codecast/sessions/threadState";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import {
  HEARTBEAT_ALIVE_MS,
  SETTLE_VERDICT_STATUSES,
  trustedAgentStatus,
} from "@codecast/sessions/agentStatus";
import { autoRecoveryEnabled, listOnlineDevices } from "./ccAccountsShared";
import { resolveOwnerDeviceView } from "./lib/ownerDevice";
import { messagesCommandCoverageTarget } from "./messageViewContracts";
import {
  allocateFencedDeliveryMetadata,
  cancelFencedDeliveriesOnKill,
} from "./executionBindings";
import { requestRemoteWake } from "./cloudWake";
import { clearPaneRefused } from "./lib/paneRefusal";
import { bringNestedThreadToInbox } from "./inboxFilters";
import { hostedInputWaits } from "./assistant/input";
import { isConversationSafetyBlocked } from "./conversationSafety";
import {
  pendingQueueRelinkBudget,
  pendingQueueRelinkOf,
  pendingQueueRelinkOwner,
  relinkPendingQueue,
} from "./lib/pending-queue-relink.state";
import type { MutationCtx } from "./_generated/server";
import {
  stuckApplyArgs,
  stuckRetryUpdate,
  writeStuckRetries,
  type ApplyStuckArgs,
} from "./lib/pending-message-liveness.rules";
import { sessionRunnerOf, sessionStartOf } from "./lib/sessionStarts";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { countersFor } from "./lib/orgCaps";
import { liveRolesByHandle } from "./lib/orgAccess";
import {
  byQueueOrder,
  headOfEachQueue,
  isControlMessage,
  isWaitingInQueue,
  queueAtBefore,
} from "./lib/sessionQueue";
export { headOfEachQueue, isControlMessage };
import {
  formatJointMessage,
  jointPartsOf,
} from "@codecast/messages/jointMessage";
import { quotesWaiting, stampQuotesSent } from "./quoteDrafts";
import { pendingMessageMatchesProductIntent } from "./lib/pending-message-intent.rules";

export {
  MESSAGES_VIEW_CONTRACT_ID,
  messagesCommandCoverageTarget,
  messagesGrantKey,
  messagesViewKey,
} from "./messageViewContracts";

export async function canSendProductMessage(
  ctx: { db: any },
  userId: Id<"users">,
  conversation: any,
): Promise<boolean> {
  return mayActInSession(ctx, userId, conversation, "queue");
}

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

type WakeScheduler = {
  runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown>;
};

/** The one wake rule for a hosted conversation: a row became pending, so the
 *  turn engine runs (assistant/entry.ts wake). A safety stop never starts a
 *  turn. Returns false for any other conversation, which a daemon serves. */
export async function wakeHostedConversation(
  ctx: { scheduler?: WakeScheduler },
  conversation: any,
  cause: WakeCause,
): Promise<boolean> {
  if (!isHostedAgentType(conversation?.agent_type)) return false;
  if (isConversationSafetyBlocked(conversation)) return true;
  if (!ctx.scheduler)
    throw new Error("A hosted conversation needs a scheduler to wake");
  await ctx.scheduler.runAfter(0, internal.assistant.entry.wake, {
    conversation_id: conversation._id,
    cause,
  });
  return true;
}

type PendingStatus =
  | "pending"
  | "injected"
  | "delivered"
  | "failed"
  | "undeliverable"
  | "cancelled"
  | "held";
const TERMINAL_STATUSES = new Set<PendingStatus>(["delivered", "cancelled"]);

export function isTerminalPendingStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status as PendingStatus);
}

// Enough for the bottom of a 220-column pane (the dialog and the composer
// under it); the rest is scrollback nobody needs to decide.
const HOLD_SCREEN_MAX_CHARS = 6000;

async function rependPendingMessage(
  ctx: { db: any },
  message: {
    _id: Id<"pending_messages">;
    conversation_id: Id<"conversations">;
    status: string;
    retry_count: number;
  },
  retryCount: number,
  hold?: { reason: string; screen?: string },
  force?: boolean,
): Promise<boolean> {
  if (isTerminalPendingStatus(message.status)) return false;
  const conversation = await ctx.db.get(message.conversation_id);
  if (conversation && isConversationSafetyBlocked(conversation)) return false;
  await writePendingStatus(ctx, message._id, {
    status: "pending" as const,
    retry_count: retryCount,
    delivered_at: undefined,
    paste_verified_at: undefined,
    delivery_disposition_reason: hold?.reason,
    delivery_hold_screen: hold?.screen,
    ...(force ? { delivery_force: true } : {}),
  });
  return true;
}

export async function patchPendingMessageStatus(
  ctx: { db: any },
  message: {
    _id: Id<"pending_messages">;
    conversation_id: Id<"conversations">;
    status: string;
    _creationTime?: number;
    delivery_status?: string;
    delivery_disposition_reason?: string;
  },
  patch: {
    status: PendingStatus;
    delivered_at?: number;
    paste_verified_at?: number;
  },
): Promise<boolean> {
  if (message.delivery_status !== undefined) return false;
  if (isTerminalPendingStatus(message.status)) return false;
  if (patch.status === "delivered") {
    if (message.status === "held") return false;
    const conversation = await ctx.db.get(message.conversation_id);
    if (conversation?.execution_protocol_state === "fenced") return false;
  }
  // Leaving the unconfirmed state (a late echo, a cancel) drops the reason with it.
  const leavesUnconfirmed =
    isUnconfirmedRow(message) && patch.status !== "failed";
  await writePendingStatus(
    ctx,
    message,
    leavesUnconfirmed
      ? { ...patch, delivery_disposition_reason: undefined }
      : patch,
  );
  if (patch.status === "delivered")
    await clearPaneRefused(ctx, message.conversation_id);
  if (patch.status === "delivered" || patch.status === "cancelled") {
    await clearHasPendingIfQuiet(ctx, message.conversation_id);
  }
  return true;
}

// When a conversation changes runner (a cross-account move or device claim), every row still
// waiting to be delivered follows it. The denormalized owner_user_id otherwise keeps pointing at
// the previous runner, whose daemon no longer serves the conversation, while the new runner's
// daemon refuses the row as someone else's: the message strands as "pending" forever.
export async function rehomeUndeliveredMessages(
  ctx: { db: any; scheduler?: MutationCtx["scheduler"] },
  conversationId: Id<"conversations">,
  runnerId: Id<"users">,
  budget = pendingQueueRelinkBudget(),
): Promise<void> {
  await relinkPendingQueue(ctx, conversationId, runnerId, budget);
}

// A pending message has two parties with rights over it: the SENDER (from_user_id — can cancel,
// retry, and read status of their own outgoing message) and the OWNER (whose daemon delivers it
// and writes its status). For a self-send they're the same user; for a team send they differ.
// Every non-delivery mutation funnels through this so a teammate's daemon and the original sender
// can both act, but no unrelated user can.
export async function senderOrOwnerCanAct(
  ctx: { db: any },
  message: {
    conversation_id: Id<"conversations">;
    from_user_id: Id<"users">;
    owner_user_id?: Id<"users">;
  },
  authUserId: Id<"users">,
): Promise<boolean> {
  if (message.from_user_id.toString() === authUserId.toString()) return true;
  const conversation = await ctx.db.get(message.conversation_id);
  return conversation?.user_id === authUserId;
}

// Shared insert path for queueing a message to a conversation's daemon: dedups on
// client_id, inserts the pending row, and wakes the conversation (un-dismisses,
// flips completed→active). Both human sends (sendMessageToSession) and session→
// session sends (sendSessionMessage) funnel through here so the wake-up rules
// stay in one place.
type EnqueueCtx = {
  db: any;
  scheduler?: {
    runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown>;
  };
};

export type MessageSender = "person" | "server";

async function refusesWatchOnly(ctx: EnqueueCtx, conversation: any) {
  return (
    !isWorkflowRunLog(conversation) &&
    (await adoptionRefusesRemoteInput(ctx, conversation))
  );
}

export async function enqueuePendingMessage(
  ctx: EnqueueCtx,
  conversation: any,
  fromUserId: Id<"users">,
  fields: PendingMessageEnqueueFields,
): Promise<Id<"pending_messages">> {
  const queued = await enqueueFromSender(
    ctx,
    conversation,
    fromUserId,
    fields,
    "person",
  );
  if (!queued) fail("WATCH_ONLY_NO_INJECT", "The session is watch-only");
  return queued;
}

export async function enqueueServerMessage(
  ctx: EnqueueCtx,
  conversation: any,
  fromUserId: Id<"users">,
  fields: PendingMessageEnqueueFields,
): Promise<Id<"pending_messages"> | null> {
  return enqueueFromSender(ctx, conversation, fromUserId, fields, "server");
}

export async function enqueueFromSender(
  ctx: EnqueueCtx,
  conversation: any,
  fromUserId: Id<"users">,
  fields: PendingMessageEnqueueFields,
  sender: MessageSender,
): Promise<Id<"pending_messages"> | null> {
  if (!fields.hold && (!fields.defer || conversation.standing_role_id))
    conversation = (await ctx.db.get(conversation._id)) ?? conversation;
  if (
    conversation?.status === "completed" &&
    !conversation.execution_protocol_state &&
    typeof conversation.session_error === "string" &&
    conversation.session_error.startsWith("Owned launch failed: ")
  ) {
    throw new Error(conversation.session_error);
  }
  if (await refusesWatchOnly(ctx, conversation)) {
    if (sender === "person")
      fail("WATCH_ONLY_NO_INJECT", "The session is watch-only");
    return null;
  }
  if (
    sender === "server" &&
    !fields.client_id &&
    conversation.execution_protocol_state === "fenced"
  )
    fields = { ...fields, client_id: `server:${crypto.randomUUID()}` };
  // Every producer reaches this point, not only the ones that check
  // canSendProductMessage (session-to-session sends, role messages), so the
  // owner-only rule for hosted input is enforced here as well.
  if (
    isHostedAgentType(conversation.agent_type) &&
    String(fromUserId) !== String(conversation.user_id)
  ) {
    throw new Error("Only the owner can send to a hosted conversation");
  }
  // Machine frames (a routine firing, a run outcome) are built by server code
  // and bounded by their writers; what a person sends is bounded here. The
  // public sendMessageToSession refuses `origin` for a hosted target, so on
  // these conversations "scheduler" is a server-only signal.
  if (
    isHostedAgentType(conversation.agent_type) &&
    fields.origin !== "scheduler" &&
    fields.content.length > HOSTED_INPUT_MAX_CHARS
  ) {
    throw new Error(
      `A message to the assistant can be at most ${HOSTED_INPUT_MAX_CHARS.toLocaleString("en-US")} characters`,
    );
  }
  // The turn engine sends the model text only, so an image here would be
  // dropped without a word; refuse it so the composer can say so.
  if (
    isHostedAgentType(conversation.agent_type) &&
    (fields.image_storage_id || fields.image_storage_ids?.length)
  ) {
    throw new Error(HOSTED_IMAGE_REFUSAL);
  }
  // A Run on a `cast decide --run` card reaches the session only from the server, with the output (lib/commandRuns.ts).
  const runRefusal = await clientRunAnswerRefusal(
    ctx,
    fields.content,
    fields.client_id,
  );
  if (runRefusal) throw new Error(runRefusal);
  if (fields.client_id) {
    const existing = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_client_id", (q: any) =>
        q
          .eq("conversation_id", conversation._id)
          .eq("client_id", fields.client_id),
      )
      .first();
    if (existing) return existing._id;
  }

  if (
    fields.origin === "scheduler" &&
    !fields.client_id &&
    !conversation.execution_protocol_state &&
    !fields.image_storage_id &&
    !fields.image_storage_ids?.length
  ) {
    for (const status of [
      "pending",
      "injected",
      "failed",
      "undeliverable",
      "held",
    ]) {
      const queued = await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_status", (q: any) =>
          q.eq("conversation_id", conversation._id).eq("status", status),
        )
        .collect();
      const existing = queued.find(
        (row: any) =>
          row.origin === "scheduler" &&
          row.from_user_id === fromUserId &&
          row.content === fields.content &&
          !row.image_storage_id &&
          !row.image_storage_ids?.length &&
          // Nothing will deliver an unconfirmed row again, so a new firing is a new wake.
          !isUnconfirmedRow(row) &&
          (row.kill_generation ?? 0) ===
            (conversation.pending_kill_generation ?? 0),
      );
      if (existing) return existing._id;
    }
  }

  // A run's own log has no agent: a turn there would only start a fresh one
  // that asks what it is for (jx73gnf, 2026-10-23). Whatever is sent stays on
  // its record and wakes nothing. The run's gates are answered by their own
  // mutation (respondToGate), never through here.
  const deferred =
    !fields.queue &&
    (fields.hold ||
      (fields.defer && !conversation.standing_role_id) ||
      isWorkflowRunLog(conversation));
  const admissionHeld =
    !fields.queue &&
    !deferred &&
    !fields.observed_turn &&
    (await shouldHoldRefusedSessionSend(ctx, conversation, fields));
  const held = deferred || admissionHeld;
  const admission =
    !held &&
    conversation.execution_protocol_state === "fenced" &&
    fields.human &&
    fields.client_id &&
    !fields.origin &&
    !fields.from_conversation_id
      ? await admitFencedHumanSend(
          ctx,
          conversation._id,
          fromUserId,
          fields.client_id,
          fields.queue ? undefined : fields.observed_turn,
        )
      : !held &&
          fields.client_id &&
          !fields.human &&
          fields.from_conversation_id &&
          !fields.origin &&
          conversation.execution_protocol_state === "fenced"
        ? await admitAgentSend(
            ctx,
            conversation,
            fields.from_conversation_id,
            fromUserId,
            fields.queue === true,
          )
        : undefined;
  const messageFields = {
    conversationId: conversation._id,
    fromUserId,
    ownerUserId: conversation.user_id,
    fromConversationId: fields.from_conversation_id,
    content: fields.content,
    clientId: fields.client_id,
    human: fields.human,
    channel: fields.channel,
    typedText: fields.typed_text,
  };
  if (fields.queue || held) {
    const fenced =
      fields.queue && admission
        ? await allocateFencedDeliveryMetadata(
            ctx,
            conversation,
            fields.client_id,
          )
        : null;
    return await insertEnqueuedPendingMessage(ctx, {
      ...messageFields,
      createdAt: Date.now(),
      queued: fields.queue,
      held,
      admissionHeld,
      delivery: fenced ? { ...fenced, admission } : undefined,
    });
  }

  await noteScreenRecordingSent(
    ctx,
    conversation._id,
    fromUserId,
    fields.content,
  );

  // Sending into a thread you were HANDED is the acknowledgment — retire the
  // sender's unacked "assigned to you" ping so it can't outlive their reply.
  // Machine-initiated injections (the trigger scheduler) don't count: nobody
  // saw anything.
  if (fields.origin !== "scheduler") {
    await ackAssignmentOnEngage(ctx, conversation._id, fromUserId);
  }

  // This is the sole insertion choke point for every producer. Legacy rows are
  // unchanged. Fenced rows require a caller-stable client_id, receive their
  // server sequence/epoch here, and use that same id as delivery_id end-to-end.
  if (
    conversation.execution_protocol_state === "fenced" &&
    !fields.observed_turn
  )
    await requestOwnedResume(ctx, conversation, { send: true });
  const fenced = await allocateFencedDeliveryMetadata(
    ctx,
    conversation,
    fields.client_id,
  );

  const messageId = await insertEnqueuedPendingMessage(
    ctx,
    {
      ...messageFields,
      imageStorageId: fields.image_storage_id,
      imageStorageIds: fields.image_storage_ids,
      origin: fields.origin,
      createdAt: Date.now(),
      quiet: fields.quiet,
      delivery: fenced ? { ...fenced, admission } : undefined,
    },
    conversation,
  );

  // Deferred notes ride this turn (see `defer`). Rows queued for the end of
  // the turn wait for it (releaseQueuedForUser), whoever sends meanwhile.
  await releaseHeldSessionMessages(ctx, conversation);
  // Work for a cloud host that is asleep: ask a local daemon to boot it.
  if (!isConversationSafetyBlocked(conversation))
    await requestRemoteWake(ctx, conversation);

  // A hosted conversation has no daemon to poll for this row: wake its turn
  // engine, which consumes the pending rows itself. A turn already running
  // picks the row up before it stops (assistant/entry.ts wake).
  await wakeHostedConversation(
    ctx,
    conversation,
    fields.wake_cause ??
      (fields.origin === "scheduler" ? "routine" : "message"),
  );
  const machineWake = fields.origin === "scheduler";
  const answersThreadState =
    fields.human === true && hasThreadState(conversation);
  await admitLiveOnDevice(ctx, conversation, {
    kind: "patch",
    patch: {
      updated_at: Date.now(),
      has_pending_messages: true,
      ...(conversation.status === "completed" ? { status: "active" } : {}),
      ...(conversation.inbox_dismissed_at
        ? { inbox_dismissed_at: undefined }
        : {}),
      ...(conversation.inbox_stashed_at &&
      !((machineWake || fields.quiet) && isStashHidden(conversation))
        ? { inbox_stashed_at: undefined }
        : {}),
      ...(conversation.inbox_killed_at ? { inbox_killed_at: undefined } : {}),
      ...(conversation.execution_stopped
        ? { execution_stopped: undefined }
        : {}),
      ...(!machineWake && !fields.quiet && conversation.inbox_snoozed_until
        ? { inbox_snoozed_until: undefined }
        : {}),
      ...(answersThreadState ? answeredThreadStateFields() : {}),
      // New input opens a new turn, which owes its own report (workerSettle.ts).
      ...(conversation.reported_to_parent_at
        ? { reported_to_parent_at: undefined }
        : {}),
    },
  });
  // "I messaged it, show it to me": a nested session through its parent, or
  // adopted on its own when that parent is never listed (a flow station).
  if (fields.human === true) await bringNestedThreadToInbox(ctx, conversation);

  // A line into a standing session is one of the role's wakes today (the
  // number `cast brief` and org.health show against its cap).
  if (conversation.standing_role_id) {
    const role = await ctx.db.get(conversation.standing_role_id);
    if (role) {
      const counters = countersFor(role, Date.now());
      await ctx.db.patch(role._id, {
        counters: { ...counters, wakes: counters.wakes + 1 },
      });
    }
  }

  return messageId;
}

// A role and the standing session that hears for it, or null when the role
// cannot be reached: retired, no live session, or its workspace has the org
// feature off (nothing shows the role, so nothing runs under its name).
export async function reachableRole(
  ctx: any,
  roleId: Id<"org_roles">,
): Promise<{ role: any; standing: any } | null> {
  const role = await ctx.db.get(roleId);
  if (!role || role.status === "retired" || !role.anchor_id) return null;
  if (
    !(await workspaceHasFeature(
      ctx,
      { team_id: role.team_id, user_id: role.scope_user_id },
      "org",
    ))
  )
    return null;
  const anchor = await ctx.db.get(role.anchor_id);
  const standing =
    anchor?.conversation_id && anchor.status !== "decommissioned"
      ? await ctx.db.get(anchor.conversation_id)
      : null;
  return standing ? { role, standing } : null;
}

// A line into a role's standing session (docs/architecture/org-staffing.md
// S25): a role hears about its world the way any session does, as a plain
// message. Null when the role cannot be reached (reachableRole). The sender
// defaults to the session's host. A bare line always goes out in the envelope
// `cast send` uses, from the session that caused it or else from codecast:
// bare, the thread would paint it as the host's own typed words.
export async function tellRole(
  ctx: any,
  roleId: Id<"org_roles">,
  fields: {
    content: string;
    client_id?: string;
    from_user_id?: Id<"users">;
    from_conversation_id?: Id<"conversations">;
    human?: boolean;
  },
): Promise<Id<"pending_messages"> | null> {
  const conversation = (await reachableRole(ctx, roleId))?.standing;
  if (!conversation) return null;
  const { from_user_id, client_id, ...rest } = fields;
  if (!fields.content.startsWith("<")) {
    const from = fields.from_conversation_id
      ? await ctx.db.get(fields.from_conversation_id)
      : null;
    rest.content = from
      ? formatSessionMessage(
          from.short_id ?? String(from._id).slice(0, 7),
          fields.content,
        )
      : formatSessionMessage("unknown", fields.content, { name: "codecast" });
  }
  return await enqueueServerMessage(
    ctx,
    conversation,
    from_user_id ?? conversation.user_id,
    { ...rest, client_id },
  );
}

export const sendMessageToSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    content: v.string(),
    image_storage_id: v.optional(v.id("_storage")),
    image_storage_ids: v.optional(v.array(v.id("_storage"))),
    client_id: v.optional(v.string()),
    // See enqueuePendingMessage: only the daemon's task scheduler passes
    // "scheduler". Self-declared, but the only effect is LESS resurfacing
    // (a hidden stash survives), so a spoofed value can't grab attention.
    origin: v.optional(v.literal("scheduler")),
    // A person wrote this (see enqueuePendingMessage.human). The daemon's own
    // calls (account-switch revives, scheduler injections) leave it unset.
    human: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error(
        "Unauthorized: can only send messages to your own conversations",
      );
    }
    // On a hosted conversation `origin` lifts the input cap and wakes a turn
    // as a routine, so only server code may set it there (routine firings and
    // run outcomes call enqueuePendingMessage directly).
    if (args.origin && isHostedAgentType(conversation.agent_type)) {
      throw new Error(
        "Only the server sends machine input to a hosted conversation",
      );
    }
    // A daemon's crash revive is an automatic continue like the server's own,
    // held to the recovery mode the person chose. Checked here so every daemon
    // version obeys it.
    if (isReviveClientId(args.client_id)) {
      const { primary } = await listOnlineDevices(ctx, authUserId, Date.now());
      if (!autoRecoveryEnabled(primary)) return null;
    }

    return await enqueuePendingMessage(ctx, conversation, authUserId, {
      content: args.content,
      image_storage_id: args.image_storage_id,
      image_storage_ids: args.image_storage_ids,
      client_id: requireFencedClientId(conversation, args.client_id),
      origin: args.origin,
      human: args.human === true && args.origin !== "scheduler",
    });
  },
});

/**
 * Durable product send intent. Unlike the legacy mutation this is session-auth
 * only, desired exactly once by command/client id, and returns a payload-free
 * receipt whose coverage is later proven by the conversation message view.
 */
export const sendMessageV2 = mutation({
  args: {
    command_id: v.string(),
    conversation_id: v.id("conversations"),
    content: v.string(),
    image_storage_ids: v.optional(v.array(v.id("_storage"))),
    client_id: v.string(),
    observed_turn: v.optional(observedTurnValidator),
    // The composer quotes this message carries (quoteDrafts.ts): stamped sent
    // here, in the transaction that queues it.
    quote_client_ids: v.optional(v.array(v.string())),
    // The words the person typed, sent by the composer's own submit
    // (composerChannel). Left out of the command fingerprint, so a redrive
    // that lacks it still matches its receipt.
    typed: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const imageStorageIds = args.image_storage_ids?.length
      ? args.image_storage_ids
      : undefined;
    const quoteClientIds = args.quote_client_ids?.length
      ? args.quote_client_ids
      : undefined;
    return runLocalCommand(
      ctx,
      {
        principalId: userId,
        commandId: args.command_id,
        commandName: "messages.send/v2",
        arguments: {
          conversationId: args.conversation_id,
          content: args.content,
          imageStorageIds,
          clientId: args.client_id,
          // Only when present, so a send without quotes keeps the fingerprint
          // every earlier receipt was written with.
          ...(quoteClientIds ? { quoteClientIds } : {}),
          ...(args.observed_turn ? { observedTurn: args.observed_turn } : {}),
        },
      },
      async () => {
        if (args.command_id !== args.client_id) {
          return {
            status: "rejected" as const,
            code: "INVALID_ARGUMENT",
            message: "command_id and client_id must be the same canonical id",
          };
        }

        const conversation = await ctx.db.get(args.conversation_id);
        if (!conversation) {
          return {
            status: "rejected" as const,
            code: "MISSING",
            message: "Conversation not found",
          };
        }
        if (!(await canSendProductMessage(ctx, userId, conversation))) {
          return {
            status: "rejected" as const,
            code: "FORBIDDEN",
            message: "Conversation send access was revoked",
          };
        }

        const existingRows = await ctx.db
          .query("pending_messages")
          .withIndex("by_conversation_client_id", (q) =>
            q
              .eq("conversation_id", conversation._id)
              .eq("client_id", args.client_id),
          )
          .collect();
        if (existingRows.length > 1) {
          return {
            status: "rejected" as const,
            code: "CLIENT_ID_INVARIANT",
            message: "Conversation contains duplicate rows for this client id",
          };
        }
        const existing = existingRows[0];
        if (
          existing &&
          !(await pendingMessageMatchesProductIntent(
            ctx,
            existing,
            conversation,
            userId,
            {
              content: args.content,
              imageStorageIds,
              clientId: args.client_id,
            },
          ))
        ) {
          return {
            status: "rejected" as const,
            code: "CLIENT_ID_REUSED",
            message:
              "This client id is already bound to different message intent",
          };
        }

        // Coverage is proven by this same id on the authoritative transcript.
        // An old transcript row without our exact pending intent must therefore
        // block admission; otherwise a fresh command could appear covered before
        // its newly enqueued message was ever delivered.
        const existingTranscriptMessage = await ctx.db
          .query("messages")
          .withIndex("by_conversation_client_id", (q) =>
            q
              .eq("conversation_id", conversation._id)
              .eq("client_id", args.client_id),
          )
          .first();
        if (!existing && existingTranscriptMessage) {
          return {
            status: "rejected" as const,
            code: "CLIENT_ID_REUSED",
            message:
              "This client id is already present in the conversation transcript",
          };
        }

        const waiting = await quotesWaiting(
          ctx,
          conversation._id,
          quoteClientIds,
        );
        if (!existing) {
          // Session login only (requireUser).
          await enqueuePendingMessage(ctx, conversation, userId, {
            content: args.content,
            image_storage_ids: imageStorageIds,
            client_id: args.client_id,
            human: true,
            observed_turn: args.observed_turn,
            ...composerChannel(args.typed),
          });
        }
        const quotes = quoteClientIds
          ? await stampQuotesSent(
              ctx,
              userId,
              conversation._id,
              args.client_id,
              quoteClientIds,
              waiting,
            )
          : undefined;
        return {
          status: "acknowledged" as const,
          coverageViews: [],
          coverageCommandIds: [messagesCommandCoverageTarget(conversation._id)],
          ...(quotes ? { result: { quotes } } : {}),
        };
      },
    );
  },
});

// The wire format for a session→session message lives with its parsers in
// the shared contract (machineMessages.formatSessionMessage); re-exported
// here for the callers that write it.
export { formatSessionMessage };

// A session may always answer one that wrote to it, whatever the writer's
// sharing says: the writer opened the channel, and an answer grants nothing
// beyond it. Without this, a session moved onto a teammate's machine (now run
// by their account) could not reply to the private session that briefed it
// (jx74yqy to jx75sbx, 2026-10-24). The recent rows suffice: a reply follows
// the message it answers. The channel lasts while the replier still stands on
// a team with the writer's runner: a member removed since keeps no way into
// a former teammate's agent.
const REPLY_WINDOW = 200;
async function wroteTo(
  ctx: { db: any },
  writer: any,
  recipient: any,
): Promise<boolean> {
  const recent = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) =>
      q.eq("conversation_id", recipient._id),
    )
    .order("desc")
    .take(REPLY_WINDOW);
  return recent.some(
    (row: any) => String(row.from_conversation_id ?? "") === String(writer._id),
  );
}

const ledBy = (c: any, leadId: string): boolean =>
  [c?.parent_conversation_id, c?.spawned_by_conversation_id].some(
    (id) => id && String(id) === leadId,
  );

// The session a send (and `cast send --status`) addresses: a role handle's
// standing session, else the ref, among sessions the caller may message or
// that wrote to the sender. A short id is 7 characters and collides often, and
// a session learns its lead's and its correspondents' ids from the
// `<session-message from>` header, so a colliding short id resolves to the
// candidate nearest the sender: its own lead, then its own worker, then one
// that wrote to it, then the newest. Newest alone sent 117 workers' reports
// meant for the Marketplaces lead to a newer reviewer sharing its prefix
// (week of 2026-11-17).
async function resolveSendTarget(
  ctx: { db: any },
  authUserId: Id<"users">,
  to: string,
  sender: any | null,
): Promise<{ target: any | null; role: boolean }> {
  const roleTarget = await standingSessionForHandle(ctx, authUserId, to);
  if (roleTarget)
    return {
      target: (await canSendProductMessage(ctx, authUserId, roleTarget))
        ? roleTarget
        : null,
      role: true,
    };
  const target = await findConversationByAnyRefWhere(
    ctx,
    to,
    async (conversation) =>
      (await canSendProductMessage(ctx, authUserId, conversation)) ||
      (!!sender &&
        (await wroteTo(ctx, conversation, sender)) &&
        (await standsWithRunner(ctx, authUserId, conversation.user_id))),
    sender
      ? async (conversation) => {
          if (ledBy(sender, String(conversation._id))) return 0;
          if (ledBy(conversation, String(sender._id))) return 1;
          return (await wroteTo(ctx, conversation, sender)) ? 2 : 3;
        }
      : undefined,
  );
  return { target, role: false };
}

// Send a message from one of the user's sessions to another — your own OR a teammate's. The
// target must be a session you can already see (own it, or it's shared to a team you're in); the
// access rule is exactly the feed-visibility rule (checkConversationAccess). The text is injected
// into the target session as a normal user turn (via the existing pending_messages rail), wrapped
// so both the agent and the UI can attribute it to the sender.
// The send itself, factored out of the mutation so it can be driven in tests without the auth
// wrapper. Resolves the target (own-or-team), attributes the sender, queues the message, and
// reports whether the target currently has a live daemon.
//
// `direct` = a person typed this into the session from the dashboard (the web
// CollabComposer). There is no sender session to attribute, and it must not
// read as one: the agent attributes an unknown-session wrapper to a relay it
// cannot verify. The text is wrapped as <user-message from="Name"> instead,
// so the agent knows a human wrote it and who, and every surface renders it
// as that person's own words.
export async function performSessionSend(
  ctx: { db: any },
  authUserId: Id<"users">,
  // `target`: a session the caller already resolved and checked (a role's
  // standing session behind `cast role wake`); it skips the `to` lookup.
  args: {
    to: string;
    from?: string;
    body: string;
    client_id?: string;
    raw?: boolean;
    direct?: boolean;
    wake?: boolean;
    queue?: boolean;
    quiet?: boolean;
    intent?: SessionMessageIntent;
    image_storage_ids?: Id<"_storage">[];
    target?: any;
  },
): Promise<{
  // null when the send waits as a suggestion for the owner (suggestion_id).
  message_id: Id<"pending_messages"> | null;
  suggestion_id?: Id<"guest_suggestions">;
  to_short_id: string;
  from_short_id: string;
  cross_user: boolean;
  target_live: boolean;
  arrives: SendArrival;
  auto_owned: boolean;
}> {
  const body = args.body ?? "";
  if (!body.trim()) throw new Error("Message body is empty");
  // An intent rides the session-message wrapper; a raw or direct send has none.
  if (args.intent && args.intent !== "request" && (args.raw || args.direct)) {
    throw new Error(
      "--done and --fyi mark a message from a session; they do not apply to --raw or direct sends",
    );
  }

  // `--raw` exists so a live session can receive `/model opus` as its own
  // user's slash command. A report body sent `--raw` is injected without
  // <session-message> tags and the receiving thread paints it as something
  // the human typed. Refuse that; the sender should drop --raw (or pass
  // --wake) so the wrapper stays on.
  if (args.raw && !/^\/[a-zA-Z]/.test(body.trim())) {
    throw new Error(
      "--raw is only for slash commands (/model, /effort). Drop --raw so the message is attributed to the sending session.",
    );
  }

  // The sender needs the Drive rung on the target session (lib/participant-access.rules.ts).
  // `cast send @handle` addresses a role's standing session (org-roles-standing.md
  // T3): the handle resolves in the caller's boundaries, then the row below
  // is the session; the same access rule applies to it.
  // The sender resolves among the caller's own sessions only, so a session
  // can speak only as one its caller runs.
  const fromRef = args.from?.trim();
  const ownSender = fromRef
    ? await findConversationByAnyRef(ctx, fromRef, authUserId)
    : null;
  // A role's standing session (named by handle, or resolved by `cast role wake`)
  // is never held as killed or idle below.
  const { target, role: roleTarget } = args.target
    ? { target: args.target, role: true }
    : await resolveSendTarget(ctx, authUserId, args.to, ownSender);
  if (!target) {
    throw new Error(
      `No session found for "${args.to}" (you can only message your own sessions, sessions shared with your team, sessions where the owner gave you the Drive rung, or a session that messaged yours)`,
    );
  }

  const isCrossUser = target.user_id.toString() !== authUserId.toString();
  const senderUser =
    isCrossUser || args.direct ? await ctx.db.get(authUserId) : null;

  // A person typing into a teammate's session from the dashboard while one of
  // its owners is in it: the words wait as a suggestion that owner sends,
  // edits or dismisses (teamSuggestions.ts). Unattended sessions take them
  // straight in, below.
  if (
    args.direct &&
    !args.target &&
    !args.raw &&
    !args.image_storage_ids?.length &&
    senderUser &&
    !senderUser.is_bot
  ) {
    const steeringOwner = await steeringOwnerFor(
      ctx,
      target,
      authUserId,
      Date.now(),
    );
    if (steeringOwner) {
      const suggestionId = await suggestFromTeammate(
        ctx,
        target,
        senderUser,
        steeringOwner,
        body,
        !!args.queue,
      );
      return {
        message_id: null,
        suggestion_id: suggestionId,
        to_short_id: target.short_id ?? target._id.toString().slice(0, 7),
        from_short_id: "unknown",
        cross_user: isCrossUser,
        target_live: true,
        arrives: "with_owner" as SendArrival,
        auto_owned: false,
      };
    }
  }

  // A raw send is the text as typed — the rail the web's model/effort picker
  // rides for `/model <alias>` — so it reads to the agent as its own user's
  // input. Own sessions only: unwrapped text in a teammate's session would be
  // indistinguishable from something they typed.
  if (args.raw && isCrossUser) {
    throw new Error(
      "--raw sends only into your own sessions (a teammate's session always gets the attributed wrapper)",
    );
  }

  // A message never claims a session a person started. The runner (user_id),
  // or the original author if the session later moved machines, already owns
  // the outcome; putting the sender on the owner set would move the thread
  // into their inbox. Auto-claim remains only for bot-run threads with an
  // empty owner set — a shared-machine session no human has taken yet.
  // Reassignment of a person's session stays explicit (cast own / the owners
  // menu). Bot senders never own: nobody reads their inbox, and a bot
  // claiming a bot-run thread would block the first human engager.
  //
  // "Unowned" means the canonical owner SET is empty. The owner_user_id cache
  // is ALSO checked as a safety net: a legacy row written before the
  // session_owners backfill has a cached owner but no join row, and must never
  // be auto-claimed out from under them. Claiming writes through both.
  let autoOwned = false;
  // A role's own session is owned by whom the role reports to, and has no
  // owner when it reports to a role (sessionOwners.stampSeatOwners): writing to
  // it never claims it.
  if (isCrossUser && !senderUser?.is_bot && !target.standing_role_id) {
    const existingOwners = await listSessionOwnerIds(ctx, target._id);
    if (
      existingOwners.length === 0 &&
      !target.owner_user_id &&
      !(await conversationHasHumanStarter(ctx, target))
    ) {
      await addSessionOwnerRow(ctx, target._id, authUserId, authUserId);
      await syncPrimaryOwnerCache(ctx, target._id);
      autoOwned = true;
    }
  }

  // Resolve the sender to its short_id for attribution. The CLI passes whatever
  // detectCurrentSessionId found (a Claude session_id) or an explicit --from ref;
  // an unresolvable/missing sender still delivers, just without a clickable pill.
  let fromShortId = "unknown";
  let fromConversationId: Id<"conversations"> | undefined;
  let senderConversation: any = null;
  if (fromRef) {
    const sender = ownSender;
    senderConversation = sender;
    if (sender) {
      fromShortId = sender.short_id ?? sender._id.toString().slice(0, 7);
      fromConversationId = sender._id;
    } else if (/^jx[a-z0-9]{5,}$/i.test(fromRef)) {
      fromShortId = fromRef.slice(0, 7);
    } else {
      // A sender that names itself but resolves to nothing is an agent whose
      // identity is wrong (a Codex thread id, a session that never synced).
      // Never deliver that as "unknown": the recipient cannot reply to it, and
      // a human's instruction laundered through it reads as an unverifiable
      // relay. Only a send with NO sender at all (browser, system relays,
      // `direct`) takes the unattributed path.
      throw new Error(
        `Sender session "${fromRef}" not found — pass --from <your session short id>`,
      );
    }
  }

  // A killed session is not restarted by another session's send unless the
  // sender started it: someone retired it, and the send says so and stops
  // unless the sender passes --wake. A merely idle session always takes the
  // message: refusing sends to sessions idle past their prompt cache parked
  // 33 messages in files on one machine and left their work waiting
  // (jx7eahf, 2026-11-12). Only callers that ask for the check get it
  // (wake: false); older CLIs and relays send as before.
  if (
    args.wake === false &&
    senderConversation &&
    !args.raw &&
    !args.direct &&
    !roleTarget
  ) {
    const cost = wakeCost({ ...target, ...wakeFieldsOf(target) }, Date.now());
    const ownWorker = [
      target.spawned_by_conversation_id,
      target.parent_conversation_id,
    ].some((id) => id != null && String(id) === String(senderConversation._id));
    if (cost.killed && !ownWorker) {
      throw new Error(
        killedSendMessage(
          target.short_id ?? String(target._id).slice(0, 7),
          cost,
        ),
      );
    }
  }

  // Display name for the sender: the direct wrapper always carries it, and a
  // session wrapper carries it when `from` has no clickable session (the common
  // case for a link collaborator). A self-send from a session is already
  // attributed by its own session pill.
  const senderName =
    senderUser?.name ||
    senderUser?.github_username ||
    senderUser?.email?.split("@")[0] ||
    undefined;
  const fromName = isCrossUser ? senderName : undefined;

  const messageId = await enqueuePendingMessage(ctx, target, authUserId, {
    content: args.raw
      ? body
      : args.direct
        ? formatUserMessage(senderName ?? "a teammate", body)
        : formatSessionMessage(fromShortId, body, {
            name: fromName,
            intent: args.intent,
          }),
    image_storage_ids: args.image_storage_ids?.length
      ? args.image_storage_ids
      : undefined,
    client_id: requireFencedClientId(target, args.client_id),
    // The failure-feedback channel: the stuck-message cron tells this session when the send sits
    // undelivered (planStuckSendNotify decides which waits are worth saying).
    from_conversation_id: fromConversationId,
    // No sender session means a person typed this (a link collaborator's
    // composer, a detached `cast send`). A raw send is the model/effort
    // picker's slash command, a gesture rather than a message.
    human: !fromRef && !args.raw,
    queue: !!args.queue && !!args.direct,
    // Only a session hands work over out of sight; a person's send always shows the session.
    quiet: !!args.quiet && !!senderConversation && !args.raw && !args.direct,
  });
  if (
    senderConversation &&
    !args.raw &&
    !args.direct &&
    String(senderConversation.parent_conversation_id) === String(target._id)
  ) {
    await ctx.db.patch(senderConversation._id, {
      reported_to_parent_at: Date.now(),
    });
  }

  // Immediate liveness signal so the CLI can warn "the session looks offline" right away,
  // rather than the sender only finding out via the cron's delayed notice. The
  // daemon that owns the session delivers it, and an idle session's own
  // heartbeat goes quiet while that daemon is still online and resumes it.
  // `arrives` says when it lands; `target_live` stays for CLIs that predate it.
  const now = Date.now();
  const { arrives, live: targetLive } = await arrivalFor(
    ctx,
    target,
    !!args.queue && !!args.direct,
    now,
  );

  return {
    message_id: messageId,
    to_short_id: target.short_id ?? target._id.toString().slice(0, 7),
    from_short_id: fromShortId,
    cross_user: isCrossUser,
    target_live: targetLive,
    arrives,
    auto_owned: autoOwned,
  };
}

export function killedSendMessage(
  shortId: string,
  cost: ReturnType<typeof wakeCost>,
): string {
  // The share says how heavy that context is without the reader having to know
  // which model the session runs: 480k means one thing on a 200k model and
  // another on a million.
  const share = formatShare(cost.contextShare);
  const size = cost.contextTokens
    ? ` (about ${formatTokens(cost.contextTokens)} tokens${share ? `, ${share} of its context window` : ""})`
    : "";
  return `Not sent. ${shortId} was killed. Sending would restart it and load its whole context${size} before it reads your message. If it owns work this message changes, send again with --wake. To ask what it did, read it instead: cast read ${shortId}, cast diff ${shortId}.`;
}

// "@handle" → the standing session of the live role with that handle in the
// caller's personal space or any of their teams; null for any other ref.
async function standingSessionForHandle(
  ctx: { db: any },
  userId: Id<"users">,
  ref: string,
): Promise<any | null> {
  if (!ref.startsWith("@")) return null;
  const handle = ref.slice(1).trim().toLowerCase();
  if (!handle) return null;
  const candidates: any[] = await liveRolesByHandle(
    ctx,
    { scope_user_id: userId },
    handle,
  );
  const memberships = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  for (const m of memberships)
    candidates.push(
      ...(await liveRolesByHandle(ctx, { team_id: m.team_id }, handle)),
    );
  const role = candidates.find((r) => r.anchor_id);
  if (!role) return null;
  const anchor = await ctx.db.get(role.anchor_id);
  return anchor?.conversation_id
    ? await ctx.db.get(anchor.conversation_id)
    : null;
}

export const sendSessionMessage = mutation({
  args: {
    to: v.string(),
    from: v.optional(v.string()),
    body: v.string(),
    client_id: v.optional(v.string()),
    api_token: v.optional(v.string()),
    raw: v.optional(v.boolean()),
    direct: v.optional(v.boolean()),
    // false = hold the send when the target is killed or idle past the prompt
    // cache lifetime (the CLI's default); true or absent = deliver regardless.
    wake: v.optional(v.boolean()),
    // A person's "Queue for later": held for the end of the agent's turn in
    // the session's shared queue (enqueuePendingMessage.queue). Direct sends only.
    queue: v.optional(v.boolean()),
    // A session's send that leaves a hidden stash hidden, as a trigger's wake
    // does (enqueuePendingMessage.quiet). Ignored without a sender session.
    quiet: v.optional(v.boolean()),
    // What the sender wants back (formatSessionMessage): request is the default.
    intent: v.optional(
      v.union(v.literal("request"), v.literal("inform"), v.literal("done")),
    ),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    return await performSessionSend(ctx, authUserId, {
      ...args,
      client_id: args.client_id,
    });
  },
});

// `cast send --status <session>`: this session's recent sends into that one,
// newest first. Both stamps are the server's: `typed_in_at` when the daemon saw
// its paste accepted in the composer, `delivered_at` when the row was
// confirmed delivered (the transcript echo, or the daemon's own delivery ack).
// The target resolves under the same rule a send does, so a sender that could
// no longer message it cannot read its delivery state either.
export const SEND_STATUS_LIMIT = 10;
export async function sendStatusFor(
  ctx: { db: any },
  authUserId: Id<"users">,
  args: { to: string; from: string },
): Promise<{
  to_short_id: string;
  sends: Array<{
    created_at: number;
    status: string;
    typed_in_at?: number;
    delivered_at?: number;
    reason?: string;
    intent: SessionMessageIntent;
    preview: string;
  }>;
}> {
  const sender = await findConversationByAnyRef(ctx, args.from, authUserId);
  if (!sender)
    throw new Error(
      `Sender session "${args.from}" not found; pass --from <your session short id>`,
    );
  const { target } = await resolveSendTarget(ctx, authUserId, args.to, sender);
  if (!target)
    throw new Error(`No session found for "${args.to}" that you can message`);
  const rows = await ctx.db
    .query("pending_messages")
    .withIndex("by_from_conversation", (q: any) =>
      q
        .eq("from_conversation_id", sender._id)
        .eq("conversation_id", target._id),
    )
    .order("desc")
    .take(SEND_STATUS_LIMIT);
  return {
    to_short_id: target.short_id ?? String(target._id).slice(0, 7),
    sends: rows.map((row: any) => ({
      created_at: row.created_at,
      status: sendStatusOf(row),
      typed_in_at: row.paste_verified_at,
      reason:
        row.status === "delivered" || isUnconfirmedRow(row)
          ? undefined
          : row.delivery_disposition_reason,
      delivered_at: row.status === "delivered" ? row.delivered_at : undefined,
      intent: sessionMessageIntentOf(row.content),
      preview: restoreFrameTags(
        String(row.content ?? "")
          .replace(SESSION_MESSAGE_OPEN_TAG, "")
          .replace(/\n?<\/session-message>\s*$/, ""),
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80),
    })),
  };
}

// A send that may have landed reads "unconfirmed", never "failed" or
// "cancelled": its paste was accepted but no echo confirmed it (failed as
// unconfirmed, then cancelled by the 24h expiry), or a fenced delivery was
// abandoned as ambiguous. A sender told "failed" resends, and the recipient
// reads it twice.
function sendStatusOf(row: any): string {
  if (isUnconfirmedRow(row)) return "unconfirmed";
  if (
    row.status === "cancelled" &&
    !row.merged_into &&
    (row.paste_verified_at || /ambiguous/.test(row.delivery_status ?? ""))
  )
    return "unconfirmed";
  return row.status;
}

export const sendStatus = query({
  args: { to: v.string(), from: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId)
      throw new Error("Authentication failed: invalid token or session");
    return await sendStatusFor(ctx, authUserId, args);
  },
});

export async function retryPendingMessageForUser(
  ctx: { db: any; scheduler?: WakeScheduler },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  // force: the person read the held screen and chose "Send anyway".
  ref: { messageId?: string; clientId?: string; force?: boolean },
): Promise<string> {
  if (!ref.messageId && !ref.clientId)
    throw new Error("Message identity required");
  const message = ref.messageId
    ? await ctx.db.get(ref.messageId)
    : await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_client_id", (q: any) =>
          q.eq("conversation_id", conversationId).eq("client_id", ref.clientId),
        )
        .first();
  if (!message) return "not_found";
  if (message.conversation_id !== conversationId)
    throw new Error("Message belongs to another conversation");
  if (!(await senderOrOwnerCanAct(ctx, message, userId)))
    throw new Error("Unauthorized: can only retry messages you sent or own");
  if (isTerminalPendingStatus(message.status) || message.status === "injected")
    return message.status;
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) throw new Error("conversation_deleted");
  if (isConversationSafetyBlocked(conversation))
    throw new Error("Delivery is blocked by the session's safety stop");
  if (!isHostedAgentType(conversation.agent_type)) {
    throw new Error(
      "Delivery is managed by the session's runtime; retry is not available",
    );
  }
  if (
    (message.kill_generation ?? 0) < (conversation.pending_kill_generation ?? 0)
  ) {
    throw new Error("This message was stopped when the session was killed");
  }
  if (await rependPendingMessage(ctx, message, 0, undefined, ref.force))
    await wakeHostedConversation(ctx, conversation, "message");
  await ctx.db.patch(conversationId, { has_pending_messages: true });
  return "pending";
}

// User-initiated stop of one queued message, looked up the same way as retry
// (server id or the send's client id). Terminal: the healer never revives
// cancelled. A fenced row that has not started delivery is cancelled the same
// way a kill would; one already in the pane is left alone so we do not strand
// the delivery slot.
export async function cancelPendingMessageForUser(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ref: { messageId?: string; clientId?: string },
): Promise<string> {
  if (!ref.messageId && !ref.clientId)
    throw new Error("Message identity required");
  const message = ref.messageId
    ? await ctx.db.get(ref.messageId)
    : await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_client_id", (q: any) =>
          q.eq("conversation_id", conversationId).eq("client_id", ref.clientId),
        )
        .first();
  if (!message) return "not_found";
  if (message.conversation_id !== conversationId)
    throw new Error("Message belongs to another conversation");
  if (!(await senderOrOwnerCanAct(ctx, message, userId))) {
    throw new Error("Unauthorized: can only cancel messages you sent or own");
  }
  return await cancelUndeliveredMessage(ctx, message);
}

const DELIVERY_IN_FLIGHT = new Set([
  "claimed",
  "delivery-started",
  "ambiguous",
]);

export async function cancelUndeliveredMessage(
  ctx: { db: any },
  message: Doc<"pending_messages">,
  opts?: { skipClearFlag?: boolean },
): Promise<string> {
  if (isTerminalPendingStatus(message.status)) return message.status;
  if (
    message.delivery_status !== undefined &&
    isTerminalDeliveryState(message.delivery_status)
  )
    return message.delivery_status;
  if (DELIVERY_IN_FLIGHT.has(message.delivery_status ?? ""))
    throw new Error("This message is already being delivered to the session");
  await writePendingStatus(ctx, message._id, {
    status: "cancelled" as const,
    ...(message.delivery_status === "pending"
      ? {
          delivery_status: "cancelled-by-supersession" as const,
          active_delivery_attempt_id: undefined,
        }
      : {}),
  });
  if (message.conversation_sequence !== undefined) {
    const head = await executionHead(ctx, message.conversation_id);
    if (head) await advanceNonterminalHead(ctx, head, Date.now());
  }
  if (!opts?.skipClearFlag)
    await clearHasPendingIfQuiet(ctx, message.conversation_id);
  return "cancelled";
}

/**
 * Move a waiting message in its session's queue: directly before `beforeId`,
 * or to the end when it is null. Anyone who may send into the session may
 * reorder its queue; only waiting rows move, and nothing jumps ahead of a
 * message the session is already taking.
 */
export async function reorderQueuedForUser(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ref: { messageId: string; beforeId: string | null },
): Promise<string> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return "not_found";
  if (!(await canSendProductMessage(ctx, userId, conversation)))
    throw new Error(
      "Only people who can send into this session can reorder its queue",
    );
  const rows = (
    await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q: any) =>
        q.eq("conversation_id", conversationId),
      )
      .collect()
  )
    .filter(
      (m: any) =>
        SHOWN_PENDING_STATUSES.has(m.status) ||
        (m.status === "held" && m.queued),
    )
    .sort(byQueueOrder);
  const moving = rows.find((m: any) => String(m._id) === ref.messageId);
  if (!moving || !isWaitingInQueue(moving)) return "not_waiting";
  const at = queueAtBefore(
    rows.filter(
      (m: any) => m !== moving && m.conversation_sequence === undefined,
    ),
    ref.beforeId,
  );
  if (at === null) return "not_waiting";
  await ctx.db.patch(moving._id, { queue_at: at });
  return "moved";
}

/**
 * Fold two waiting messages into one turn whose parts name each author
 * (packages/messages/src/jointMessage.ts). The earlier row keeps its place and takes
 * the joint text and both rows' images; the later one is cancelled with
 * merged_into pointing at it.
 */
export async function mergeQueuedForUser(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ref: { messageId: string; intoId: string },
): Promise<string> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return "not_found";
  if (!(await canSendProductMessage(ctx, userId, conversation)))
    throw new Error(
      "Only people who can send into this session can merge its queue",
    );
  const pair = [
    await ctx.db.get(ref.messageId as Id<"pending_messages">),
    await ctx.db.get(ref.intoId as Id<"pending_messages">),
  ];
  if (
    pair.some(
      (m: any) =>
        !m ||
        String(m.conversation_id) !== String(conversationId) ||
        !isWaitingInQueue(m),
    ) ||
    ref.messageId === ref.intoId
  )
    return "not_waiting";
  const [keep, absorb] = [...pair].sort(byQueueOrder) as any[];
  const nameOf = async (m: any) => {
    const u: any = await ctx.db.get(m.from_user_id);
    return (
      u?.name || u?.github_username || u?.email?.split("@")[0] || "Someone"
    );
  };
  const parts = [
    ...jointPartsOf(keep.content, await nameOf(keep)),
    ...jointPartsOf(absorb.content, await nameOf(absorb)),
  ];
  const images = [keep, absorb].flatMap(
    (m: any) =>
      m.image_storage_ids ?? (m.image_storage_id ? [m.image_storage_id] : []),
  );
  await ctx.db.patch(keep._id, {
    content: formatJointMessage(parts),
    ...(images.length
      ? { image_storage_ids: images, image_storage_id: undefined }
      : {}),
    // The joint message carries both rows' words, so neither person's typed mark stands (lib/messageProvenance).
    channel: undefined,
    typed_text: undefined,
  });
  await writePendingStatus(ctx, absorb, {
    status: "cancelled" as const,
    merged_into: keep._id,
  });
  return "merged";
}

/** Release the session's queue now, for anyone who may send into it (releaseQueuedRows). */
export async function releaseQueuedForUser(
  ctx: { db: any; scheduler?: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
): Promise<number> {
  const conversation = await ctx.db.get(conversationId);
  if (
    !conversation ||
    !(await canSendProductMessage(ctx, userId, conversation))
  )
    return 0;
  const released = await releaseQueuedRows(ctx, conversationId);
  if (released) {
    if (!isConversationSafetyBlocked(conversation))
      await requestRemoteWake(ctx, conversation);
    await wakeHostedConversation(ctx, conversation, "message");
  }
  return released;
}

// The daemon's release: a "stop and send" whose Escape found no turn to stop
// has no settle coming, so the daemon lets the queued row go itself.
export const releaseQueued = mutation({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    return await releaseQueuedForUser(ctx, userId, args.conversation_id);
  },
});

export const reorderQueued = mutation({
  args: {
    conversation_id: v.id("conversations"),
    message_id: v.string(),
    before_id: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return await reorderQueuedForUser(ctx, userId, args.conversation_id, {
      messageId: args.message_id,
      beforeId: args.before_id,
    });
  },
});

export const mergeQueued = mutation({
  args: {
    conversation_id: v.id("conversations"),
    message_id: v.string(),
    into_id: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return await mergeQueuedForUser(ctx, userId, args.conversation_id, {
      messageId: args.message_id,
      intoId: args.into_id,
    });
  },
});

// User-initiated stop. The retry loop is otherwise indefinite (the healer always revives a
// stranded message), so this is the escape hatch for a message that genuinely can't land —
// e.g. a conversation whose session is gone for good. Terminal: never revived.
export const cancelPendingMessage = mutation({
  args: {
    message_id: v.id("pending_messages"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cancelPendingMessage");
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) {
      throw new Error("Message not found");
    }
    // Either party can stop it: the sender retracts their outgoing message, or the target owner
    // clears an unwanted incoming one from a teammate.
    if (!(await senderOrOwnerCanAct(ctx, message, authUserId))) {
      throw new Error("Unauthorized: can only cancel messages you sent or own");
    }

    const updated = await patchPendingMessageStatus(ctx, message, {
      status: "cancelled" as const,
    });

    return { success: true, skipped: !updated };
  },
});

// Kill is TERMINAL for messages already queued. The retry loop is otherwise indefinite, so a
// message queued before a kill kept retrying afterwards and could still land — reviving a
// conversation that carries kill metadata (observed live: a killed session woke up and ran 193
// more messages while still stamped inbox_killed_at), or, once its retries were exhausted,
// stranding the row as status "completed" + has_pending_messages true forever.
//
// This does NOT violate the cardinal rule (the system never drops a user message on its own):
// killing a session is the user's own explicit stop gesture, and `cancelled` is exactly the
// terminal state the per-message cancel button writes. Only messages queued BEFORE the kill are
// touched — a LATER send re-enqueues and revives the session normally, because enqueue clears the
// dismissed/stashed/killed flags (see the wake-up rules above).
//
// Fenced (delivery-protocol v2) rows can't be patched to "cancelled" from here — that would
// strand their delivery_attempts row and the execution head's active slot — so they go through
// the epoch machinery's sanctioned cancel (cancelFencedDeliveriesOnKill), which terminalizes
// everything that hasn't started and leaves a delivery-started/ambiguous effect for the delivery
// machinery to resolve. Those few stay counted in has_pending_messages, which is the honest
// answer; classifyWorkState keeps the killed row out of the Working bucket regardless.
//
// BUDGETED, because kill must never be the gesture that fails on exactly the sessions it exists
// for. A runaway session can hold thousands of rows; an unbounded sweep would blow the mutation's
// write limit and throw. So one transaction cancels at most KILL_CANCEL_BUDGET rows and hands any
// remainder to a scheduled continuation — the kill itself always lands fast, and the queue still
// drains to empty. Callers without a scheduler (tests, non-mutation ctx) simply stop at the budget.
const KILL_CANCEL_BUDGET = 300;
const KILL_CANCEL_PAGE = 100;

export async function cancelQueuedMessagesOnKill(
  ctx: { db: any; scheduler?: any },
  conversationId: Id<"conversations">,
  options: { continuation?: boolean; cutoffGeneration?: number } = {},
): Promise<number> {
  if (options.continuation && options.cutoffGeneration === undefined) return 0;
  const conversation = await ctx.db.get(conversationId);
  const cutoff = options.continuation
    ? options.cutoffGeneration!
    : (conversation?.pending_kill_generation ?? 0);
  if (!options.continuation && conversation) {
    await ctx.db.patch(conversationId, { pending_kill_generation: cutoff + 1 });
  }
  let budget = KILL_CANCEL_BUDGET;
  let cancelled = 0;
  let fencedRemain = false;
  // Only a FENCED conversation can hold fenced rows, and that sweep is the
  // expensive one — gate it on the conversation's own marker rather than paying
  // a scan on every ordinary kill.
  if (conversation?.execution_protocol_state) {
    const fenced = await cancelFencedDeliveriesOnKill(
      ctx,
      conversationId,
      Date.now(),
      budget,
      cutoff,
    );
    cancelled += fenced.cancelled;
    budget -= fenced.cancelled;
    fencedRemain = fenced.more && fenced.cancelled > 0;
  }
  for (const status of NON_TERMINAL_PENDING_STATUSES) {
    // DRAIN, don't sample: a queue deeper than one page must not survive a kill.
    // Each pass re-queries the same status because a cancel moves the row out of
    // it; stop as soon as a page cancels nothing, so a row this path may not
    // touch (an in-flight fenced delivery) can't spin the loop forever.
    while (budget > 0) {
      const rows = await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_status_kill_generation", (q: any) =>
          q
            .eq("conversation_id", conversationId)
            .eq("status", status)
            .lte("kill_generation", cutoff),
        )
        .take(Math.min(KILL_CANCEL_PAGE, budget));
      if (rows.length === 0) break;
      let progressed = 0;
      for (const row of rows) {
        if (
          await patchPendingMessageStatus(ctx, row, {
            status: "cancelled" as const,
          })
        )
          progressed++;
      }
      if (progressed === 0) break;
      cancelled += progressed;
      budget -= progressed;
    }
  }
  // Also the repair for an ALREADY-stranded row: a kill whose queue has since gone terminal
  // (undeliverable → cancelled here, or nothing left at all) still clears the stale flag.
  await clearHasPendingIfQuiet(ctx, conversationId);
  // Spent the whole budget → there may be more. Finish it in its own transaction;
  // a continuation that finds nothing left simply stops.
  if ((budget <= 0 || fencedRemain) && ctx.scheduler) {
    await ctx.scheduler.runAfter(
      0,
      internal.pendingMessages.continueKillCancellation,
      {
        conversation_id: conversationId,
        cutoff_generation: cutoff,
      },
    );
  }
  return cancelled;
}

// Overflow continuation for cancelQueuedMessagesOnKill — one budgeted pass per run,
// re-scheduling itself (from inside the same helper) while rows remain.
export const continueKillCancellation = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    cutoff_generation: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cancelled = await cancelQueuedMessagesOnKill(
      ctx as any,
      args.conversation_id,
      {
        continuation: true,
        cutoffGeneration: args.cutoff_generation,
      },
    );
    return { cancelled };
  },
});

// Clear a conversation's has_pending_messages flag once nothing is still in flight — no
// `pending` and no `injected` message remains. Every terminal transition (delivered, cancelled)
// funnels through here so the flag, and therefore the inbox "Working" bucket, can never drift
// from the actual message state.
export async function clearHasPendingIfQuiet(
  ctx: { db: any },
  conversationId: Id<"conversations">,
): Promise<void> {
  if (await hasNonterminalDelivery(ctx, conversationId)) return;
  const remainingPending = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversationId).eq("status", "pending"),
    )
    .first();
  if (remainingPending) return;
  const remainingInjected = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversationId).eq("status", "injected"),
    )
    .first();
  if (!remainingInjected) {
    // Legacy cleanup can encounter a pending row whose conversation was
    // already removed. The terminal message transition is still valid; there
    // is simply no denormalized conversation flag left to clear.
    const conversation = await ctx.db.get(conversationId);
    if (!conversation) return;
    await ctx.db.patch(conversationId, { has_pending_messages: false });
  }
}

// Mark a single pending message delivered (terminal) and clear the conversation's
// has_pending_messages flag when nothing else is in flight. Shared by the echo
// ack inside addMessages (the reliable path — fires whenever the agent echoes the message,
// on any sync path) and available to other callers.
export async function markPendingDelivered(
  ctx: { db: any },
  message: {
    _id: Id<"pending_messages">;
    conversation_id: Id<"conversations">;
    status: string;
    _creationTime?: number;
    delivery_status?: string;
  },
): Promise<boolean> {
  return await patchPendingMessageStatus(ctx, message, {
    status: "delivered" as const,
    delivered_at: Date.now(),
  });
}

const SHOWN_PENDING_STATUSES = new Set<string>([
  "pending",
  "injected",
  "failed",
  "undeliverable",
]);
// The delivered rows getConversationPendingMessage reports: those that went in
// within an hour of the newest delivery, at most this many. Measured from the
// data, not the clock, so the answer changes only when a row does.
const RECENT_DELIVERY_MS = 60 * 60_000;
const RECENT_DELIVERY_ROWS = 10;

// How many messages a kill (or a person) cancelled `cast read --queued` still shows, newest first.
const QUEUE_CANCELLED_SHOWN = 20;

// `cast read <session> --queued`: every message waiting to go into a session,
// in the order the session will take them, with its whole text, plus the most
// recent cancelled ones. A kill cancels the queue, and the daemon log keeps
// only a message's first line, so this is where their text is read back
// (GitHub #88). Anyone who can read the session sees its queue, as on the web.
export const cliQueue = query({
  args: { session: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conv = await findConversationByAnyRefWhere(
      ctx,
      args.session,
      async (c) =>
        (await checkConversationAccess(ctx, userId, c as any)) !== "denied",
    );
    if (!conv)
      throw new Error(
        `No session found for "${args.session}" (you can only read sessions you can see)`,
      );
    const rows = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", conv._id))
      .collect();
    const names = new Map<string, string>();
    for (const m of rows) {
      const key = m.from_user_id.toString();
      if (names.has(key)) continue;
      const u: any = await ctx.db.get(m.from_user_id);
      names.set(
        key,
        u?.name || u?.github_username || u?.email?.split("@")[0] || "Someone",
      );
    }
    const shown = (m: (typeof rows)[number]) => ({
      message_id: m._id,
      created_at: m.created_at,
      status: m.status as string,
      content: m.content,
      hold_reason: m.delivery_disposition_reason ?? null,
      retry_count: m.retry_count ?? 0,
      from_name: names.get(m.from_user_id.toString()) ?? null,
    });
    return {
      short_id: conv.short_id ?? conv._id.toString().slice(0, 7),
      title: conv.title ?? null,
      queued: rows
        .filter(
          (m) => SHOWN_PENDING_STATUSES.has(m.status) || m.status === "held",
        )
        .sort(byQueueOrder)
        .map(shown),
      cancelled: rows
        .filter((m) => m.status === "cancelled")
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, QUEUE_CANCELLED_SHOWN)
        .map(shown),
    };
  },
});

export const getConversationPendingMessage = query({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) return null;

    const msgs = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", args.conversation_id),
      )
      .collect();

    // The owner of this conversation sees the "delivering…" indicator for ANY in-flight message
    // on it (including one a teammate sent them); the sender also sees their own outgoing one.
    const conversation = await ctx.db.get(args.conversation_id);
    const isOwner = conversation?.user_id?.toString() === authUserId.toString();
    const visible = msgs.filter(
      (m) => isOwner || m.from_user_id.toString() === authUserId.toString(),
    );
    // The queue is everyone's: anyone who can read the session sees every
    // message waiting to go into it, whoever sent it, with their face. Each
    // is about to land in the transcript they already read, and a shared
    // session's people steer it together (reorder, merge).
    const sharedQueue =
      isOwner ||
      (!!conversation &&
        (await checkConversationAccess(ctx, authUserId, conversation)) !==
          "denied");
    // The oldest undelivered message, whatever its current status. Every
    // delivery attempt flips a row to "injected" and a hold flips it back, so
    // preferring "pending" hopped the card between queued messages on each
    // retry (2026-09-14). Queue order is the order the session will take them.
    // With nothing in flight, report the newest settled row instead of null. A
    // viewer whose transcript tail lags the server (minutes under load) keeps
    // a delivered message on screen until its echo arrives, instead of
    // watching it vanish; a cancelled row tells the viewer to drop it.
    // `inflight` lists EVERY undelivered row in queue order: each one is a
    // message the transcript does not hold yet, and each must render. A
    // session that stays down queues several; showing only the oldest hid
    // the rest for 33 hours on 2026-09-30.
    const authors = new Map<string, { name: string; image?: string }>();
    for (const m of msgs) {
      const key = m.from_user_id.toString();
      if (authors.has(key)) continue;
      const u: any = await ctx.db.get(m.from_user_id);
      authors.set(key, {
        name:
          u?.name || u?.github_username || u?.email?.split("@")[0] || "Someone",
        image: u?.image || u?.github_avatar_url || undefined,
      });
    }
    const shown = (m: (typeof msgs)[number]) => ({
      message_id: m._id,
      client_id: m.client_id,
      created_at: m.created_at,
      delivered_at: m.delivered_at,
      queue_at: m.queue_at,
      retry_count: m.retry_count,
      status: m.status as string,
      content: m.content,
      hold_reason: m.delivery_disposition_reason,
      hold_screen: m.delivery_hold_screen,
      delivery_status: m.delivery_status,
      queued: m.queued,
      from_user_id: m.from_user_id,
      from_name: authors.get(m.from_user_id.toString())?.name,
      from_image: authors.get(m.from_user_id.toString())?.image,
    });
    const inflight = (sharedQueue ? msgs : visible)
      .filter(
        (m) =>
          SHOWN_PENDING_STATUSES.has(m.status) ||
          (m.status === "held" && m.queued),
      )
      .sort(byQueueOrder);
    // The primary is what the viewer's delivery tracker watches: never a row
    // held on purpose (queued for the end of the turn), which is not late, and
    // never one failed as unconfirmed, which waits for a person, not a resume.
    const msg =
      inflight.find(
        (m) =>
          visible.includes(m) && m.status !== "held" && !isUnconfirmedRow(m),
      ) ??
      visible
        .filter((m) => TERMINAL_STATUSES.has(m.status as PendingStatus))
        .sort((a, b) => b.created_at - a.created_at)[0] ??
      null;
    // `delivered` lists the rows that went in lately, newest first, whatever
    // else is in flight. A viewer's tail can lag the server by minutes, and
    // until a row's echo reaches it the row is the only copy of that message
    // on screen; two sends delivered together each need theirs.
    const delivered = (sharedQueue ? msgs : visible)
      .filter((m) => m.status === "delivered")
      .sort(
        (a, b) =>
          (b.delivered_at ?? b.created_at) - (a.delivered_at ?? a.created_at),
      );
    const newestDelivery = delivered[0]
      ? (delivered[0].delivered_at ?? delivered[0].created_at)
      : 0;
    const recent = delivered
      .filter(
        (m) =>
          (m.delivered_at ?? m.created_at) >=
          newestDelivery - RECENT_DELIVERY_MS,
      )
      .slice(0, RECENT_DELIVERY_ROWS)
      .map(shown);
    // Others' queued messages with none of the viewer's own: the queue alone,
    // with no primary row for the viewer's delivery tracker to act on.
    if (!msg)
      return inflight.length || recent.length
        ? { inflight: inflight.map(shown), delivered: recent }
        : null;
    return { ...shown(msg), inflight: inflight.map(shown), delivered: recent };
  },
});

export const getMessageStatus = query({
  args: {
    message_id: v.id("pending_messages"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const message = await ctx.db.get(args.message_id);
    if (!message) throw new Error("Message not found");

    if (message.from_user_id !== authUserId) {
      const runner = await sessionRunnerOf(ctx.db, message.conversation_id);
      let owner =
        runner &&
        (message.delivery_status === undefined
          ? (message.owner_user_id ?? runner)
          : runner);
      if (runner && owner !== runner)
        owner =
          (await pendingQueueRelinkOwner(ctx.db, message, runner)) ?? owner;
      if (owner !== authUserId)
        throw new Error(
          "Unauthorized: can only check status of messages you sent or own",
        );
    }

    return {
      status: message.status,
      created_at: message.created_at,
      delivered_at: message.delivered_at,
      retry_count: message.retry_count,
    };
  },
});

const HOSTED_INPUT_WAKE_GRACE_MS = 120_000;

export { UNCONFIRMED_DELIVERY_REASON };

/** A row failed as unconfirmed: it may have reached the agent, so nothing but a person's retry or its late echo moves it. */
export function isUnconfirmedRow(row: {
  status: string;
  delivery_disposition_reason?: string;
}): boolean {
  return (
    row.status === "failed" &&
    row.delivery_disposition_reason === UNCONFIRMED_DELIVERY_REASON
  );
}

export function isStaleHostedInput(
  msg: { status: string; content: string; created_at: number },
  now: number,
): boolean {
  return (
    msg.status === "pending" &&
    now - msg.created_at >= HOSTED_INPUT_WAKE_GRACE_MS &&
    !isControlMessage(msg.content)
  );
}

// A live managed session that would take a message now: settled, or stuck in
// a start-up state long enough that waiting on it is pointless.
function managedSessionReady(s: any, now: number): boolean {
  const transitionAt =
    s.agent_status_updated_at ?? s.agent_started_at ?? s._creationTime;
  const stalledTransition =
    ["starting", "resuming", "connected"].includes(s.agent_status) &&
    typeof transitionAt === "number" &&
    now - transitionAt >= 5 * 60_000;
  return (
    s.agent_status === "idle" ||
    SETTLE_VERDICT_STATUSES.has(s.agent_status) ||
    stalledTransition
  );
}

// Claude Code takes a message mid-turn with its next tool result, both typed
// into its pane and queued into an SDK host (seen on 2.1.322-323 as a
// queued_command attachment). A Claude process with neither has no way in.
function readsTypeAhead(target: any, s: any): boolean {
  return (
    target.agent_type === "claude_code" &&
    (!!s.tmux_session || s.backend === "sdk")
  );
}

// When a send to `target` will arrive, from its live managed sessions (status
// after the same trust decay the inbox applies, so a stale "working" left by a
// lost hook reads as settled) and its owner's daemon (sendArrival).
async function arrivalFor(
  ctx: { db: any },
  target: any,
  queued: boolean,
  now: number,
): Promise<{ arrives: SendArrival; live: boolean }> {
  const sessions = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) =>
      q.eq("conversation_id", target._id),
    )
    .collect();
  const beats = await heartbeatsFor(ctx, sessions);
  const live = sessions.filter(
    (_: any, i: number) => now - beats[i] < HEARTBEAT_ALIVE_MS,
  );
  const ownerOnline =
    live.length > 0 ||
    (await resolveOwnerDeviceView(ctx, target, now)).owner_online;
  const arrives = sendArrival({
    safetyBlocked: isConversationSafetyBlocked(target),
    runLog: isWorkflowRunLog(target),
    hosted: isHostedAgentType(target.agent_type),
    sessions: live.map((s: any) => {
      const status = trustedAgentStatus(
        s.agent_status,
        s.agent_status_updated_at,
        now,
      );
      return {
        status,
        ready: managedSessionReady({ ...s, agent_status: status }, now),
        typeAhead: readsTypeAhead(target, s),
      };
    }),
    queued,
    ownerOnline,
  });
  return { arrives, live: ownerOnline };
}

export const STUCK_MESSAGES_PER_PAGE = 16;
export const STUCK_MESSAGE_PAGES_PER_RUN = 32;
export const STUCK_MESSAGE_RUN_BUDGET_MS = 40_000;
const FRESH_STUCK_MESSAGE_WINDOW_MS = 30 * 60_000;
const stuckCursor = v.object({
  through: v.number(),
  createdAt: v.number(),
  creationTime: v.number(),
});
type StuckCursor = Infer<typeof stuckCursor>;
type StuckGroup = {
  conversationId: Id<"conversations">;
  ids: Id<"pending_messages">[];
};
type StuckPlan = { groups: StuckGroup[]; next?: StuckCursor | null };
type RetryUpdate = Infer<typeof stuckRetryUpdate>;
type ApplyStuckResult = Awaited<ReturnType<typeof wakeStaleHostedInput>>;

export const retryStuckMessages = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    const now = Date.now();
    const deadline = now + STUCK_MESSAGE_RUN_BUDGET_MS;
    const hostedChecked = new Set<Id<"conversations">>();
    const attempted = new Set<Id<"pending_messages">>();
    let failed = 0;
    let firstError: unknown;

    async function applyPage(
      groups: StuckGroup[],
      clearCompleted: boolean,
    ): Promise<RetryUpdate[]> {
      const updates: RetryUpdate[] = [];
      for (const { conversationId, ids: groupIds } of groups) {
        const ids = groupIds.filter((id) => !attempted.has(id));
        if (clearCompleted) {
          for (const messageId of groupIds) {
            if (attempted.has(messageId))
              updates.push({ conversationId, messageId });
          }
        }
        if (ids.length === 0) continue;
        for (const id of ids) attempted.add(id);

        try {
          const result: ApplyStuckResult = await ctx.runMutation(
            internal.pendingMessages.applyStuckMessages,
            {
              ids,
              now: Date.now(),
              allowHostedWake: !hostedChecked.has(conversationId),
            },
          );
          if (result.checkedHosted) hostedChecked.add(conversationId);
          if (clearCompleted)
            for (const messageId of ids)
              updates.push({ conversationId, messageId });
        } catch (error) {
          failed++;
          firstError ??= error;
          for (const messageId of ids)
            updates.push({ conversationId, messageId, reason: "apply_failed" });
        }
      }
      return updates;
    }

    const fresh: StuckGroup[] = await ctx.runQuery(
      internal.pendingMessages.planFreshStuckMessages,
      { now },
    );
    const freshUpdates = await applyPage(fresh, true);
    if (freshUpdates.length > 0) {
      await ctx.runMutation(
        internal.pendingMessages.checkpointStuckMessagePage,
        { now, updates: freshUpdates },
      );
    }

    let retriesRemain = true;
    let sweepRemains = true;
    for (
      let page = 0;
      page < STUCK_MESSAGE_PAGES_PER_RUN && (retriesRemain || sweepRemains);
      page++
    ) {
      if (Date.now() >= deadline) break;
      if (retriesRemain) {
        const groups: StuckGroup[] = await ctx.runQuery(
          internal.pendingMessages.planStuckMessageRetries,
          { now },
        );
        retriesRemain = groups.length > 0;
        if (retriesRemain) {
          const updates = await applyPage(groups, true);
          await ctx.runMutation(
            internal.pendingMessages.checkpointStuckMessagePage,
            { now, updates },
          );
        }
      }

      if (Date.now() >= deadline) break;
      if (sweepRemains) {
        const { groups, next }: StuckPlan = await ctx.runQuery(
          internal.pendingMessages.planStuckMessages,
          { now },
        );
        const updates = await applyPage(groups, false);
        if (next !== undefined || updates.length > 0) {
          await ctx.runMutation(
            internal.pendingMessages.checkpointStuckMessagePage,
            { now, updates, next },
          );
        }
        sweepRemains = next != null;
      }
    }

    if (failed) {
      console.warn(
        `retryStuckMessages: ${failed} conversation apply failure(s) queued for retry: ${String(firstError).slice(0, 300)}`,
      );
    }
  },
});

export const planStuckMessages = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<StuckPlan> => {
    const state = await ctx.db.query("pending_message_sweep_state").first();
    const cursor = state?.cursor ?? null;
    const { candidates, next } = await readStuckMessagePage(
      ctx.db,
      args.now,
      cursor,
    );
    const groups = await planStuckMessageGroups(ctx, args.now, candidates);
    return { groups, ...(next || cursor ? { next } : {}) };
  },
});

export const planFreshStuckMessages = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, { now }): Promise<StuckGroup[]> => {
    const candidates = await ctx.db
      .query("pending_messages")
      .withIndex("by_status_created", (q) =>
        q
          .eq("status", "pending")
          .gt("created_at", now - FRESH_STUCK_MESSAGE_WINDOW_MS)
          .lte("created_at", now - HOSTED_INPUT_WAKE_GRACE_MS),
      )
      .order("desc")
      .take(STUCK_MESSAGES_PER_PAGE);
    return planStuckMessageGroups(ctx, now, candidates);
  },
});

export const planStuckMessageRetries = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, { now }): Promise<StuckGroup[]> =>
    groupStuckMessages(
      await ctx.db
        .query("pending_message_sweep_retries")
        .withIndex("by_reason_attempted", (q) =>
          q.eq("reason", "apply_failed").lt("attempted_at", now),
        )
        .take(STUCK_MESSAGES_PER_PAGE),
    ),
});

export const checkpointStuckMessagePage = internalMutation({
  args: {
    now: v.number(),
    next: v.optional(v.union(stuckCursor, v.null())),
    updates: v.array(stuckRetryUpdate),
  },
  handler: async (ctx, { now, next, updates }): Promise<void> => {
    if (next !== undefined) {
      const state = await ctx.db.query("pending_message_sweep_state").first();
      if (state) await ctx.db.patch(state._id, { cursor: next });
      else if (next)
        await ctx.db.insert("pending_message_sweep_state", { cursor: next });
    }
    await writeStuckRetries(ctx.db, now, updates);
  },
});

async function readStuckMessagePage(
  db: QueryCtx["db"],
  now: number,
  cursor: StuckCursor | null,
) {
  const through = cursor?.through ?? now;
  const equalTime = cursor
    ? await db
        .query("pending_messages")
        .withIndex("by_status_created", (q) =>
          q
            .eq("status", "pending")
            .eq("created_at", cursor.createdAt)
            .gt("_creationTime", cursor.creationTime),
        )
        .take(STUCK_MESSAGES_PER_PAGE)
    : [];
  const remaining = STUCK_MESSAGES_PER_PAGE - equalTime.length;
  const later =
    remaining === 0
      ? []
      : await db
          .query("pending_messages")
          .withIndex("by_status_created", (q) => {
            const range = q.eq("status", "pending");
            return (
              cursor ? range.gt("created_at", cursor.createdAt) : range
            ).lte("created_at", through);
          })
          .take(remaining);
  const candidates = equalTime.concat(later);
  const last = candidates.at(-1);
  const next =
    last && candidates.length === STUCK_MESSAGES_PER_PAGE
      ? {
          through,
          createdAt: last.created_at,
          creationTime: last._creationTime,
        }
      : null;
  return { candidates, next };
}

async function planStuckMessageGroups(
  ctx: { db: QueryCtx["db"] },
  now: number,
  candidates: Doc<"pending_messages">[],
): Promise<StuckGroup[]> {
  const { acted } = await wakeStaleHostedInput(
    ctx,
    now,
    candidates,
    true,
    async () => true,
  );
  const actedIds = new Set(acted);
  return groupStuckMessages(
    candidates
      .filter((msg) => actedIds.has(msg._id))
      .map((msg) => ({
        message_id: msg._id,
        conversation_id: msg.conversation_id,
      })),
  );
}

function groupStuckMessages(
  rows: {
    message_id: Id<"pending_messages">;
    conversation_id: Id<"conversations">;
  }[],
): StuckGroup[] {
  const groups = new Map<Id<"conversations">, StuckGroup>();
  for (const row of rows) {
    const group = groups.get(row.conversation_id);
    if (group) group.ids.push(row.message_id);
    else
      groups.set(row.conversation_id, {
        conversationId: row.conversation_id,
        ids: [row.message_id],
      });
  }
  return [...groups.values()];
}

export const applyStuckMessages: RegisteredMutation<
  "internal",
  ApplyStuckArgs,
  Promise<ApplyStuckResult>
> = internalMutation({
  args: stuckApplyArgs,
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cron:retryStuckMessages");
    const candidates = (
      await Promise.all(args.ids.map((id) => ctx.db.get(id)))
    ).filter(
      (row): row is Doc<"pending_messages"> =>
        row !== null && row.status === "pending",
    );
    return wakeStaleHostedInput(
      ctx,
      args.now,
      candidates,
      args.allowHostedWake,
      (effect) => effect(),
    );
  },
});

async function wakeStaleHostedInput(
  ctx: { db: any; scheduler?: WakeScheduler },
  now: number,
  candidates: Doc<"pending_messages">[],
  allowHostedWake: boolean,
  perform: (effect: () => Promise<boolean | void>) => Promise<boolean | void>,
) {
  const acted = new Set<Id<"pending_messages">>();
  const conversations = new Map<string, any>();
  const checked = new Set<string>();
  const rewoken = new Set<string>();
  let waiting = 0;
  for (const msg of candidates) {
    const conversationId = String(msg.conversation_id);
    if (!conversations.has(conversationId))
      conversations.set(conversationId, await ctx.db.get(msg.conversation_id));
    const conversation = conversations.get(conversationId);
    if (!conversation || !isHostedAgentType(conversation.agent_type)) continue;
    if (isConversationSafetyBlocked(conversation)) {
      waiting++;
      continue;
    }
    if (
      !allowHostedWake ||
      checked.has(conversationId) ||
      !isStaleHostedInput(msg, now)
    )
      continue;
    checked.add(conversationId);
    if (
      await perform(
        async () =>
          !(await hostedInputWaits(ctx, msg.conversation_id)) &&
          (await wakeHostedConversation(ctx, conversation, "continue")),
      )
    ) {
      rewoken.add(conversationId);
      acted.add(msg._id);
    } else {
      waiting++;
    }
  }
  if (rewoken.size > 0)
    await perform(async () => {
      console.log(
        `retryStuckMessages: rewoke ${rewoken.size} hosted conversation(s), ${waiting} waiting`,
      );
    });
  return {
    waiting,
    rewoken: rewoken.size,
    acted: [...acted],
    checkedHosted: checked.size > 0,
  };
}

const NON_TERMINAL_PENDING_STATUSES = [
  "pending",
  "injected",
  "failed",
  "undeliverable",
  "held",
] as const;

/**
 * Read only the indexed non-terminal queue before applying the operator's age
 * cutoff. The pending_messages table is dominated by terminal delivered rows;
 * a table-level filter scans that entire history and makes even a small manual
 * cleanup time out before it can report a dry run.
 */
export async function collectOldPendingMessages(
  ctx: { db: any },
  cutoff: number,
  perStatusLimit = 500,
): Promise<any[]> {
  const matches: any[] = [];
  for (const status of NON_TERMINAL_PENDING_STATUSES) {
    const rows = await ctx.db
      .query("pending_messages")
      .withIndex("by_status", (q: any) => q.eq("status", status))
      .order("asc")
      .take(perStatusLimit);
    for (const row of rows) {
      if (
        row.created_at < cutoff &&
        !DELIVERY_IN_FLIGHT.has(row.delivery_status ?? "") &&
        !(
          row.delivery_status !== undefined &&
          isTerminalDeliveryState(row.delivery_status)
        )
      ) {
        matches.push(row);
      }
    }
  }
  return matches;
}

// EXPLICIT, USER-INITIATED bulk cancel. The cardinal rule forbids the system from EVER dropping a
// user message on its own — but the user can choose to stop messages, and this is the bulk form of
// that (cancel = the same terminal state as the per-message cancelPendingMessage button). It is
// only ever invoked by hand on explicit request (e.g. "kill the really old pending messages"),
// never wired into a cron. Cancels non-terminal messages older than `older_than_ms` and clears the
// conversation flag. dry_run reports the count without mutating.
export const cancelOldPendingMessages = internalMutation({
  args: {
    older_than_ms: v.number(),
    dry_run: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - args.older_than_ms;
    const limit = Math.max(1, Math.min(Math.floor(args.limit ?? 200), 500));
    const matches = await collectOldPendingMessages(ctx, cutoff, limit);
    matches.sort((a, b) => a.created_at - b.created_at);
    const selected = matches.slice(0, limit);
    const affectedConvs = new Set<Id<"conversations">>();
    for (const row of selected) {
      affectedConvs.add(row.conversation_id);
      if (!args.dry_run)
        await cancelUndeliveredMessage(ctx, row, { skipClearFlag: true });
    }
    if (!args.dry_run) {
      for (const convId of affectedConvs) {
        await clearHasPendingIfQuiet(ctx, convId);
      }
    }
    return {
      cancelled: selected.length,
      matched: matches.length,
      conversations: affectedConvs.size,
      has_more: matches.length > selected.length,
      dry_run: !!args.dry_run,
    };
  },
});
