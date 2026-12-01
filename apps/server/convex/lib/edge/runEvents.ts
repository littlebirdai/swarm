import { isConversationExecutionStopped } from "../sessionStarts";
import { releaseQueuedRows } from "../../pendingMessageWrites";
import { settleCard } from "../approval-card.state";
import { endApprovalRun, fencedApprovalRunId } from "../approval-run.state";
import { bindingHasBatonCapability } from "./baton-capabilities.rules";
import { retainTerminalEvents } from "./terminal-events.state";
import type {
  CanonicalEvent,
  EdgeJson,
  EventsAppendResponse,
} from "@codecast/edge-contract";
import {
  projectTurn,
  TURN_PROJECTION_VERSION,
  TURN_STARTER_PROJECTION_VERSION,
  type TurnProjection,
} from "@codecast/session-contract/turn-projection";
import {
  classifyPrompt,
  STEER_BATON_CAPABILITY,
} from "@codecast/edge-contract";
import { findClaim } from "../claims";
import { convexToJson } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { recordBatonEnd } from "../participant-activity.state";

type Db = Pick<MutationCtx, "db">;
type Epoch = Pick<
  Doc<"execution_bindings">,
  "_id" | "conversation_id" | "owner_user_id" | "epoch"
>;
export type AppendResult = Extract<
  EventsAppendResponse,
  { results: unknown }
>["results"][number];

function eventCursor(ctx: Db, conversation: Id<"conversations">, run: number) {
  return ctx.db
    .query("run_event_cursors")
    .withIndex("by_conversation_run", (q) =>
      q.eq("conversation_id", conversation).eq("run", run),
    )
    .unique();
}

async function previousEventSeq(ctx: Db, binding: Epoch) {
  const prior = await ctx.db
    .query("run_event_cursors")
    .withIndex("by_conversation_run", (q) =>
      q.eq("conversation_id", binding.conversation_id).lt("run", binding.epoch),
    )
    .order("desc")
    .first();
  return prior?.last_event_seq ?? 0;
}

function turnProjection(
  ctx: Db,
  binding: Pick<Epoch, "conversation_id" | "epoch">,
) {
  return ctx.db
    .query("run_turn_projections")
    .withIndex("by_conversation_run", (q) =>
      q.eq("conversation_id", binding.conversation_id).eq("run", binding.epoch),
    )
    .unique();
}

function runFields(binding: Epoch) {
  return {
    conversation_id: binding.conversation_id,
    owner_user_id: binding.owner_user_id,
    binding_id: binding._id,
    run: binding.epoch,
  };
}

export async function seedEventRun(
  ctx: Db,
  binding: Id<"execution_bindings">,
  conversation: Pick<Doc<"conversations">, "_id" | "user_id">,
  epoch: number,
  now: number,
) {
  await activateEventRun(
    ctx,
    {
      _id: binding,
      conversation_id: conversation._id,
      owner_user_id: conversation.user_id,
      epoch,
    },
    now,
  );
}

export async function activateEventRun(ctx: Db, binding: Epoch, now: number) {
  const cursor = await eventCursor(ctx, binding.conversation_id, binding.epoch);
  if (cursor) return cursor;

  const base = await previousEventSeq(ctx, binding);
  const fields = runFields(binding);
  const sequence = { last_event_seq: base, base_event_seq: base };
  await ctx.db.insert("run_event_cursors", { ...fields, ...sequence });
  await ctx.db.insert("run_turn_projections", {
    ...fields,
    status: "active",
    projection_version: TURN_PROJECTION_VERSION,
    turn_ids: [],
    open_turn: null,
    received_at: now,
  });
  return sequence;
}

async function clearRunTakeover(
  ctx: Db,
  conversationId: Id<"conversations">,
  epoch: number,
  turns?: ReadonlySet<string>,
) {
  const claim = await findClaim(ctx.db, { kind: "steer", id: conversationId });
  if (
    claim?.takeover?.run === epoch &&
    (!turns || turns.has(claim.takeover.turn))
  ) {
    await ctx.db.patch(claim._id, { takeover: undefined });
  }
}

export async function endExecutionRun(
  ctx: Db,
  conversationId: Id<"conversations">,
  epoch: number,
  reason: string,
  now: number,
  bootReset = false,
) {
  const row = await turnProjection(ctx, {
    conversation_id: conversationId,
    epoch,
  });
  if (
    row &&
    (row.open_turn ||
      row.turn_ids.length > 0 ||
      (bootReset && row.projection_version !== TURN_PROJECTION_VERSION))
  ) {
    await recordBatonEnd(ctx.db, conversationId, row.open_turn, null, now);
    await ctx.db.patch(row._id, {
      open_turn: null,
      turn_ids: [],
      received_at: now,
      ...(bootReset ? { projection_version: TURN_PROJECTION_VERSION } : {}),
    });
  }
  await clearRunTakeover(ctx, conversationId, epoch);
  await endApprovalRun(ctx, conversationId, reason, {
    runId: fencedApprovalRunId(epoch),
  });
}

type OpenTurn = NonNullable<Doc<"run_turn_projections">["open_turn"]>;
type TurnStarted = Extract<CanonicalEvent, { kind: "turn.started" }>;
type PromptDetails = NonNullable<OpenTurn["prompt_details"]>[number];
const MAX_QUESTIONS_PER_PROMPT = 32;
const MAX_QUESTION_ID_LENGTH = 256;
const MAX_PROMPT_DETAILS_BYTES = 32_768;

function questionDetails(value: EdgeJson): PromptDetails["questions"] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_QUESTIONS_PER_PROMPT
  )
    return;
  const questions: NonNullable<PromptDetails["questions"]> = [];
  const ids = new Set<string>();
  for (const question of value) {
    if (
      !question ||
      typeof question !== "object" ||
      Array.isArray(question) ||
      typeof question.id !== "string" ||
      question.id.length > MAX_QUESTION_ID_LENGTH ||
      !question.id.trim() ||
      typeof question.is_secret !== "boolean" ||
      ids.has(question.id)
    )
      return;
    ids.add(question.id);
    questions.push({ id: question.id, is_secret: question.is_secret });
  }
  if (new TextEncoder().encode(JSON.stringify(questions)).length <= 16_384)
    return questions;
}

function projectPromptTurn(
  initial: TurnProjection,
  previousDetails: readonly PromptDetails[],
  events: readonly CanonicalEvent[],
  batonEnabled: boolean,
) {
  let state = initial;
  let opened: TurnStarted | undefined;
  const details = new Map(
    previousDetails.map((prompt) => [prompt.prompt_id, prompt]),
  );
  const setDetails = (prompt: PromptDetails) => {
    const fits = (candidate: PromptDetails) => {
      const proposed = new Map(details).set(candidate.prompt_id, candidate);
      const bytes = new TextEncoder().encode(
        JSON.stringify([...proposed.values()]),
      );
      return bytes.length <= MAX_PROMPT_DETAILS_BYTES;
    };
    if (fits(prompt)) details.set(prompt.prompt_id, prompt);
  };
  for (const event of events) {
    const before = state.openTurn;
    switch (event.kind) {
      case "context": {
        const { data } = event.body;
        if (
          !before ||
          before.id !== event.turn ||
          !data ||
          typeof data !== "object" ||
          Array.isArray(data) ||
          typeof data.prompt_id !== "string"
        )
          break;
        const prompt = details.get(data.prompt_id);
        if (
          prompt?.kind !== "question" ||
          prompt.questions ||
          (prompt.routine_question && event.source !== "provider")
        )
          break;
        const questions = questionDetails(data.questions);
        if (questions) setDetails({ ...prompt, questions });
        break;
      }
      case "session.started":
      case "session.ended":
      case "turn.started":
      case "turn.ended":
      case "prompt.opened":
      case "prompt.settled": {
        state = projectTurn(state, [event]);
        const after = state.openTurn;
        if (before?.id !== after?.id) details.clear();
        if (!after) opened = undefined;
        else if (!before && event.kind === "turn.started") opened = event;
        if (event.kind === "prompt.opened") {
          const { prompt_id, kind, tool_call_id, options } = event.body;
          const permanentOptionIds = (options ?? [])
            .filter(
              (option) =>
                option.kind === "allow_always" ||
                option.kind === "reject_always",
            )
            .map((option) => option.id);
          if (
            (kind === "question" || kind === "permission") &&
            !before?.promptIds.includes(prompt_id) &&
            after?.promptIds.includes(prompt_id)
          )
            setDetails({
              prompt_id,
              kind,
              ...(tool_call_id ? { tool_call_id } : {}),
              ...(batonEnabled &&
              event.source === "provider" &&
              classifyPrompt(event.body, "question") === "routine"
                ? { routine_question: true as const }
                : {}),
              ...(permanentOptionIds.length
                ? { permanent_option_ids: permanentOptionIds }
                : {}),
            });
        } else if (
          event.kind === "prompt.settled" &&
          !after?.promptIds.includes(event.body.prompt_id)
        ) {
          details.delete(event.body.prompt_id);
        }
        break;
      }
    }
  }
  const promptDetails = [...details.values()];
  return {
    opened,
    status: state.status,
    turn_ids: [...state.turnIds],
    open_turn: state.openTurn && {
      id: state.openTurn.id,
      prompt_ids: [...state.openTurn.promptIds],
      ...(promptDetails.length ? { prompt_details: promptDetails } : {}),
    },
  };
}

async function verifiedStarter(
  ctx: Db,
  binding: Doc<"execution_bindings">,
  starter: TurnStarted["body"]["starter"],
) {
  if (!starter) return;
  const head = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", binding.conversation_id),
    )
    .unique();
  if (
    head?.current_epoch !== binding.epoch ||
    head.active_delivery_state !== "delivery-started" ||
    !head.active_delivery_attempt_id
  )
    return;

  const attempt = await ctx.db.get(head.active_delivery_attempt_id);
  if (
    attempt?.state !== "delivery-started" ||
    attempt.conversation_id !== binding.conversation_id ||
    attempt.execution_epoch !== binding.epoch ||
    attempt.configuration_revision !== binding.configuration_revision ||
    attempt.owner_device_id !== binding.owner_device_id ||
    attempt.daemon_boot_id !== binding.daemon_boot_id ||
    attempt.runtime_id !== binding.runtime_id
  )
    return;

  const message = await ctx.db.get(attempt.message_id);
  if (
    message?.active_delivery_attempt_id !== attempt._id ||
    message.conversation_id !== binding.conversation_id ||
    message.execution_epoch !== binding.epoch ||
    message.delivery_intent === "steer" ||
    message.origin !== undefined ||
    message.delivery_status !== "delivery-started"
  )
    return;

  if (starter.kind === "agent") {
    if (starter.id === message.from_conversation_id) return starter;
  } else if (
    message.from_conversation_id === undefined &&
    message.human === true &&
    starter.id === message.from_user_id
  )
    return starter;
}

async function finishApprovalTurn(
  ctx: Db,
  binding: Doc<"execution_bindings">,
  suffix: readonly CanonicalEvent[],
  now: number,
  endedTurn?: string,
) {
  const turns = new Set<string>(endedTurn ? [endedTurn] : []);
  const prompts = new Map<string, Set<string>>();
  for (const event of suffix) {
    if (!event.turn) continue;
    if (event.kind === "turn.ended") turns.add(event.turn);
    if (event.kind === "prompt.settled") {
      const keys = prompts.get(event.turn) ?? new Set<string>();
      keys.add(event.body.prompt_id);
      prompts.set(event.turn, keys);
    }
  }
  if (turns.size === 0 && prompts.size === 0) return;
  if (turns.size) {
    await clearRunTakeover(ctx, binding.conversation_id, binding.epoch, turns);
    if (binding.required_capabilities.includes(STEER_BATON_CAPABILITY)) {
      const conversation = await ctx.db.get(binding.conversation_id);
      if (conversation && !isConversationExecutionStopped(conversation))
        await releaseQueuedRows(ctx, binding.conversation_id);
    }
  }

  const runId = fencedApprovalRunId(binding.epoch);
  const cards = await ctx.db
    .query("pending_permissions")
    .withIndex("by_run", (q) => q.eq("run_id", runId).eq("status", "pending"))
    .filter((q) => q.eq(q.field("conversation_id"), binding.conversation_id))
    .collect();
  for (const card of cards) {
    if (
      card.fenced_prompt_id === undefined ||
      !card.fenced_prompt_turn_id ||
      (!turns.has(card.fenced_prompt_turn_id) &&
        !prompts.get(card.fenced_prompt_turn_id)?.has(card.fenced_prompt_id))
    )
      continue;
    await settleCard(
      ctx,
      card,
      {
        status: "cancelled",
        answer: { type: "cancel" },
        settled_by: { kind: "system", reason: "agent_cancelled" },
      },
      now,
    );
  }

  for (const turn of new Set([...turns, ...prompts.keys()])) {
    const rows = await ctx.db
      .query("edge_prompt_answers")
      .withIndex("by_run_turn_pending", (q) =>
        q
          .eq("conversation_id", binding.conversation_id)
          .eq("run", binding.epoch)
          .eq("turn_id", turn)
          .eq("finished_at", undefined),
      )
      .collect();
    for (const row of rows) {
      if (turns.has(turn) || prompts.get(turn)?.has(row.prompt_id)) {
        await transitionPromptAnswer(ctx, { kind: "finish", answer: row, now });
      }
    }
  }
}

export async function appendRunEvents(
  ctx: Db,
  binding: Doc<"execution_bindings">,
  events: readonly CanonicalEvent[],
  now: number,
  abandonTerminalSeq?: number,
  leaseId?: Id<"run_leases">,
): Promise<AppendResult> {
  const session = String(binding.conversation_id);
  const cursor = await eventCursor(ctx, binding.conversation_id, binding.epoch);
  const base = cursor?.last_event_seq ?? (await previousEventSeq(ctx, binding));
  const suffix = events.filter(({ seq }) => seq > base);
  const first = suffix[0];
  if (!first) return { session, status: "appended", through_seq: base };
  if (first.seq !== base + 1) {
    if (abandonTerminalSeq !== base + 1 || first.seq !== base + 2)
      return { session, status: "gap", expected_seq: base + 1 };
    suffix.unshift({
      ...first,
      seq: abandonTerminalSeq,
      kind: "context",
      body: { data: null },
      source: "observed",
      turn: null,
    });
  }

  const conflict = await retainTerminalEvents(ctx, binding, suffix, now);
  if (conflict !== undefined)
    return { session, status: "conflict", seq: conflict };

  const row = await turnProjection(ctx, binding);
  if (
    !row ||
    row.projection_version === TURN_PROJECTION_VERSION ||
    row.projection_version === TURN_STARTER_PROJECTION_VERSION
  ) {
    const before = {
      projection_version: row?.projection_version ?? TURN_PROJECTION_VERSION,
      status: row?.status ?? "active",
      turn_ids: row?.turn_ids ?? [],
      open_turn: row?.open_turn ?? null,
    } as const;
    const batonEnabled = bindingHasBatonCapability(
      binding,
      STEER_BATON_CAPABILITY,
    );
    const {
      opened,
      open_turn: projectedTurn,
      ...projection
    } = projectPromptTurn(
      {
        session,
        run: binding.epoch,
        status: before.status,
        eventSeq: base,
        turnIds: before.turn_ids,
        openTurn: before.open_turn && {
          id: before.open_turn.id,
          promptIds: before.open_turn.prompt_ids,
        },
      },
      before.open_turn?.prompt_details ?? [],
      suffix,
      batonEnabled,
    );
    let projection_version = TURN_PROJECTION_VERSION;
    let open_turn: OpenTurn | null = projectedTurn;
    if (batonEnabled) {
      if (!open_turn) projection_version = TURN_STARTER_PROJECTION_VERSION;
      else if (opened) {
        const starter = await verifiedStarter(
          ctx,
          binding,
          opened.body.starter,
        );
        const claim = await findClaim(ctx.db, {
          kind: "steer",
          id: binding.conversation_id,
        });
        projection_version = TURN_STARTER_PROJECTION_VERSION;
        open_turn = {
          ...open_turn,
          ...(starter && { starter }),
          start_event_seq: opened.seq,
          ...(claim?.holder !== undefined &&
            claim.lease_until > now && {
              baton_converted: true,
            }),
        };
      } else if (
        before.projection_version === TURN_STARTER_PROJECTION_VERSION &&
        before.open_turn?.start_event_seq !== undefined
      ) {
        projection_version = TURN_STARTER_PROJECTION_VERSION;
        const {
          starter,
          start_event_seq,
          baton_converted,
          starter_claim_token,
        } = before.open_turn;
        open_turn = {
          ...open_turn,
          ...(starter && { starter }),
          start_event_seq,
          ...(baton_converted !== undefined && { baton_converted }),
          ...(starter_claim_token !== undefined && { starter_claim_token }),
        };
      }
    }
    if (leaseId) {
      const endedTurn =
        before.open_turn?.id !== open_turn?.id
          ? before.open_turn?.id
          : undefined;
      await finishApprovalTurn(ctx, binding, suffix, now, endedTurn);
    }
    const after = {
      projection_version,
      ...projection,
      open_turn,
    };
    if (!row) {
      await ctx.db.insert("run_turn_projections", {
        ...runFields(binding),
        ...after,
        received_at: now,
      });
    } else if (
      JSON.stringify(convexToJson(before)) !==
      JSON.stringify(convexToJson(after))
    ) {
      const { projection_version: version, ...fields } = after;
      await recordBatonEnd(
        ctx.db,
        binding.conversation_id,
        before.open_turn,
        open_turn,
        now,
      );
      await ctx.db.patch(row._id, {
        ...fields,
        ...(version !== before.projection_version && {
          projection_version: version,
        }),
        received_at: now,
      });
    }
  }

  const through_seq = suffix.at(-1)!.seq;
  if (cursor) await ctx.db.patch(cursor._id, { last_event_seq: through_seq });
  else
    await ctx.db.insert("run_event_cursors", {
      ...runFields(binding),
      last_event_seq: through_seq,
      base_event_seq: base,
    });

  return { session, status: "appended", through_seq };
}
import { transitionPromptAnswer } from "./prompt-answer.state";
