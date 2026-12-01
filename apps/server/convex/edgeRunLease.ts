import { abortDeviceMove } from "./lib/edge/device-move-abort.state";
import { moveSourceEnded } from "./lib/edge/device-move-proof.rules";
import type { Doc } from "./_generated/dataModel";
import type { MigrationStatus } from "./lib/sessionMigrationPlan";
import { deviceMoveStatus } from "./lib/edge/device-move-status.rules";
import { recordNormalMove } from "./lib/edge/device-move-entry.state";
import {
  driveDeviceMove,
  runDeviceMoveStep,
  startDeviceMoveDriver,
} from "./lib/edge/device-move-driver.state";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { listTeamMachines } from "./sessionLaunch";
import { canAccessConversation } from "./lib/access";
import { isConversationSafetyBlocked } from "./conversationSafety";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import {
  expireMoveSettlement,
  findForceFencedDeviceBinding,
  recordDeviceMove,
} from "./lib/edge/device-move.state";
import {
  cancelUnprovenMove,
  activateDeviceMove,
  confirmMoveSourceBoot,
  confirmMoveSourceStopped,
  prepareDeviceMove,
  retargetDeviceMove,
} from "./lib/edge/device-move-transition.state";
import {
  appendClaimedEvents,
  claimRunLease,
  releaseRunLease,
  renewRunLease,
} from "./lib/edge/runLease";

const address = { bearer: v.string(), conversation_id: v.string() };
const fence = { ...address, run: v.number(), fencing_token: v.string() };

export const claim = internalMutation({
  args: {
    ...address,
    machine: v.string(),
    boot: v.string(),
    claim_id: v.string(),
  },
  handler: claimRunLease,
});

export const renew = internalMutation({
  args: { ...fence, stopping: v.optional(v.boolean()) },
  handler: renewRunLease,
});
export const release = internalMutation({
  args: fence,
  handler: releaseRunLease,
});

export const append = internalMutation({
  args: {
    ...fence,
    events_json: v.string(),
    abandon_terminal_seq: v.optional(v.number()),
  },
  handler: appendClaimedEvents,
});

const moveTarget = {
  conversation_id: v.id("conversations"),
  expected_source_epoch: v.number(),
  destination_device_id: v.string(),
};

export const recordMove = internalMutation({
  args: { ...moveTarget, destination_runner_id: v.id("users") },
  handler: (ctx, args): Promise<string> =>
    recordNormalMove(ctx, args, Date.now()),
});

const DONE_RECEIPT_MS = 30_000;

type ForcedMoveOption = {
  _id: Doc<"conversations">["_id"];
  epoch: number;
  sourceLabel: string;
  offlineAfter: number;
  requestedDestination: string | null;
  requestedDeviceId?: string;
  doneAt?: number;
  progress: "requested" | "preparing" | "moving" | "done" | "failed" | null;
  status: MigrationStatus | null;
  failure: string | null;
  doneUntil?: number;
  failedMove?: { move_id: string; revision: number };
  moveId?: string;
  destinations: { id: string; label: string }[];
};

export const forcedMoveOptions = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }): Promise<ForcedMoveOption[]> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const conversation = await ctx.db.get(conversation_id);
    if (
      conversation?.execution_protocol_state !== "fenced" ||
      !conversation.owner_device_id ||
      isConversationSafetyBlocked(conversation)
    )
      return [];
    const sourceId = conversation.owner_device_id;
    const head = await ctx.db
      .query("conversation_execution_heads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversation_id", conversation_id),
      )
      .unique();
    if (head?.protocol_state !== "fenced" || head.current_epoch === undefined)
      return [];
    const move = head.device_move;
    const isOwner =
      conversation.user_id === userId && head.owner_user_id === userId;
    const receipt = head.last_device_move;
    let done:
      | Pick<
          ForcedMoveOption,
          | "progress"
          | "requestedDestination"
          | "requestedDeviceId"
          | "doneAt"
          | "doneUntil"
          | "moveId"
        >
      | undefined;
    if (
      !move &&
      receipt &&
      receipt.epoch === head.current_epoch &&
      Date.now() < receipt.activated_at + DONE_RECEIPT_MS &&
      (isOwner ||
        (receipt.source_runner_id === userId &&
          (await canAccessConversation(ctx, userId, conversation))))
    ) {
      const device = await ctx.db
        .query("devices")
        .withIndex("by_user_device", (q) =>
          q
            .eq("user_id", receipt.destination_runner_id)
            .eq("device_id", receipt.destination_device_id),
        )
        .first();
      done = {
        requestedDestination:
          device?.display_name ||
          device?.label ||
          receipt.destination_device_id,
        requestedDeviceId: receipt.destination_device_id,
        progress: receipt.forced ? "done" : null,
        doneAt: receipt.activated_at,
        doneUntil: receipt.activated_at + DONE_RECEIPT_MS,
        ...(!receipt.forced && { moveId: receipt.move_id }),
      };
    }
    if (!isOwner)
      return done
        ? [
            {
              _id: conversation_id,
              epoch: head.current_epoch,
              sourceLabel: "",
              offlineAfter: 0,
              status: "done",
              failure: null,
              destinations: [],
              ...done,
            },
          ]
        : [];
    if (move?.phase === "aborting" && !move.replacement) return [];
    if (
      !move &&
      (head.pending_epoch !== undefined ||
        (head.successor_intent?.status === "pending" &&
          head.successor_intent.expected_current_epoch === head.current_epoch))
    )
      return [];
    const own = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) => q.eq("user_id", userId))
      .collect();
    const shared = await listTeamMachines(ctx, userId);
    const ownIds = new Set(own.map(({ device_id }) => device_id));
    const sharedCounts = new Map<string, number>();
    for (const { device } of shared)
      sharedCounts.set(
        device.device_id,
        (sharedCounts.get(device.device_id) ?? 0) + 1,
      );
    const eligible: Doc<"devices">[] = [
      ...own,
      ...shared
        .filter(
          ({ device }) =>
            !ownIds.has(device.device_id) &&
            sharedCounts.get(device.device_id) === 1,
        )
        .map(({ device }) => device),
    ];
    const failed = move?.driver?.step === "failed";
    const candidates =
      move && !failed && (move.forced !== undefined || moveSourceEnded(move))
        ? []
        : eligible.filter(
            (device) =>
              device.device_id !== sourceId &&
              device.device_id.length > 0 &&
              device.device_id.trim() === device.device_id &&
              (!move ||
                failed ||
                (device.device_id === move.destination_device_id &&
                  device.user_id === move.destination_runner_id)),
          );
    const destinations = (
      await Promise.all(
        candidates.map(async (device) => {
          if (
            await findForceFencedDeviceBinding(
              ctx,
              conversation_id,
              device.device_id,
            )
          )
            return null;
          return {
            id: device.device_id,
            label: device.display_name || device.label,
          };
        }),
      )
    ).filter((device) => device !== null);
    const target = move?.replacement ?? move;
    const requested =
      target &&
      eligible.find(
        (device) =>
          device.device_id === target.destination_device_id &&
          device.user_id === target.destination_runner_id,
      );
    const source = own.find(({ device_id }) => device_id === sourceId);
    return [
      {
        _id: conversation_id,
        epoch: head.current_epoch,
        sourceLabel: source?.display_name || source?.label || "Old computer",
        offlineAfter: source ? source.last_seen + DEVICE_ONLINE_MS : 0,
        requestedDestination: target
          ? requested?.display_name ||
            requested?.label ||
            target.destination_device_id
          : null,
        progress: failed
          ? ("failed" as const)
          : !move?.forced
            ? null
            : move.driver?.step === "restore" ||
                move.driver?.step === "activate" ||
                (move.driver?.moved ?? 0) > 0
              ? ("moving" as const)
              : move.driver?.prepared_at !== undefined ||
                  (move.driver?.retries ?? 0) > 0
                ? ("preparing" as const)
                : ("requested" as const),
        status: move ? deviceMoveStatus(move, sourceId) : done ? "done" : null,
        failure:
          move?.driver?.step === "failed"
            ? (move.driver.last_error ?? "The device move could not finish")
            : null,
        ...(move?.move_id && !move.forced && { moveId: move.move_id }),
        ...(target && { requestedDeviceId: target.destination_device_id }),
        ...(move?.move_id &&
          move.driver?.step === "failed" && {
            failedMove: {
              move_id: move.move_id,
              revision: move.driver.revision,
            },
          }),
        destinations,
        ...done,
      },
    ];
  },
});

export const forceMove = mutation({
  args: {
    ...moveTarget,
    acknowledge_source_may_still_run: v.literal(true),
    retry_failed_move: v.optional(
      v.object({ move_id: v.string(), revision: v.number() }),
    ),
  },
  handler: async (ctx, args): Promise<string> => {
    const userId = await getAuthUserId(ctx);
    if (!userId)
      throw new ConvexError(
        "Forcing a move requires a signed-in session owner",
      );
    const now = Date.now();
    const { moveId, headId, sourceEpoch, resumeDriver } =
      await recordDeviceMove(ctx, { ...args, forced_by: userId }, now);
    await expireMoveSettlement(ctx, headId, sourceEpoch, now);
    await startDeviceMoveDriver(
      ctx,
      {
        conversation_id: args.conversation_id,
        move_id: moveId,
      },
      resumeDriver,
    );
    return moveId;
  },
});

export const expireMoveProof = internalMutation({
  args: { conversation_id: v.id("conversations"), move_id: v.string() },
  handler: (ctx, args) => cancelUnprovenMove(ctx, args, Date.now()),
});

export const cancelMove = mutation({
  args: { conversation_id: v.id("conversations"), move_id: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const userId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    const head = await ctx.db
      .query("conversation_execution_heads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversation_id", args.conversation_id),
      )
      .unique();
    if (
      !userId ||
      conversation?.execution_protocol_state !== "fenced" ||
      conversation.user_id !== userId ||
      head?.owner_user_id !== userId
    )
      throw new ConvexError("Only the session owner can cancel its move");
    return cancelUnprovenMove(ctx, args, Date.now());
  },
});

export const chooseMoveDestination = mutation({
  args: {
    ...moveTarget,
    failed_move: v.object({ move_id: v.string(), revision: v.number() }),
  },
  handler: async (ctx, args): Promise<string> => {
    const userId = await getAuthUserId(ctx);
    if (!userId)
      throw new ConvexError(
        "Choosing a destination requires the session owner",
      );
    const { moveId, resumeDriver } = await recordDeviceMove(
      ctx,
      {
        conversation_id: args.conversation_id,
        expected_source_epoch: args.expected_source_epoch,
        destination_device_id: args.destination_device_id,
        chosen_by: userId,
        retry_failed_move: args.failed_move,
      },
      Date.now(),
    );
    await startDeviceMoveDriver(
      ctx,
      { conversation_id: args.conversation_id, move_id: moveId },
      resumeDriver,
    );
    return moveId;
  },
});

export const expireMove = internalMutation({
  args: {
    head_id: v.id("conversation_execution_heads"),
    source_epoch: v.number(),
  },
  handler: (ctx, args) =>
    expireMoveSettlement(ctx, args.head_id, args.source_epoch, Date.now()),
});

const recordedMoveAddress = {
  conversation_id: v.id("conversations"),
  move_id: v.string(),
};
const moveAddress = { ...recordedMoveAddress, bearer: v.string() };
const moveTicket = { ...recordedMoveAddress, revision: v.number() };

export const driveMove = internalMutation({
  args: moveTicket,
  handler: driveDeviceMove,
});
export const runMoveStep = internalMutation({
  args: moveTicket,
  handler: runDeviceMoveStep,
});

export const prepareMove = internalMutation({
  args: { ...moveAddress, daemon_boot_id: v.string() },
  handler: (ctx, args) => prepareDeviceMove(ctx, args, Date.now()),
});

export const confirmMoveSourceStop = internalMutation({
  args: {
    bearer: v.string(),
    conversation_id: v.string(),
    move_id: v.string(),
    run: v.number(),
    daemon_boot_id: v.string(),
    runtime_id: v.optional(v.string()),
    fencing_token: v.optional(v.string()),
    parked: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<"recorded" | "duplicate"> => {
    const conversationId = ctx.db.normalizeId(
      "conversations",
      args.conversation_id,
    );
    if (!conversationId)
      throw new ConvexError("The move record is missing or has changed");
    const address = { ...args, conversation_id: conversationId };
    const status = await confirmMoveSourceStopped(ctx, address, Date.now());
    if (status === "recorded") await startDeviceMoveDriver(ctx, address);
    return status;
  },
});

export const confirmMoveSourceReplacementBoot = internalMutation({
  args: { ...moveAddress, daemon_boot_id: v.string() },
  handler: async (ctx, args): Promise<void> => {
    await confirmMoveSourceBoot(ctx, args, Date.now());
    await startDeviceMoveDriver(ctx, args);
  },
});

export const retargetMove = internalMutation({
  args: moveAddress,
  handler: (ctx, args) => retargetDeviceMove(ctx, args, Date.now()),
});

export const abortMove = internalMutation({
  args: moveAddress,
  handler: (ctx, args) => abortDeviceMove(ctx, args, Date.now()),
});

export const activateMove = internalMutation({
  args: {
    ...moveAddress,
    daemon_boot_id: v.string(),
    runtime_id: v.string(),
    operation_id: v.string(),
  },
  handler: (ctx, args) => activateDeviceMove(ctx, args, Date.now()),
});

export const prune = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const limit = 500;
    const rows = await ctx.db
      .query("run_leases")
      .withIndex("by_retention", (q) => q.lte("retain_until", Date.now()))
      .take(limit);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === limit)
      await ctx.scheduler.runAfter(0, internal.edgeRunLease.prune, {});
    return rows.length;
  },
});

export const pruneTerminalPanes = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const limit = 500;
    const rows = await ctx.db
      .query("run_terminal_panes")
      .withIndex("by_retention", (q) => q.lte("retain_until", Date.now()))
      .take(limit);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === limit)
      await ctx.scheduler.runAfter(
        0,
        internal.edgeRunLease.pruneTerminalPanes,
        {},
      );
    return rows.length;
  },
});
