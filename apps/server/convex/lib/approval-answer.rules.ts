import { decideApproval } from "@codecast/policy/approval-decision";
import { validApprovalFormContent } from "@codecast/policy/approval-form";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { findClaim } from "./claims";
import { checkConversationAccess } from "../privacy";
import {
  cardAnswerer,
  rememberableAllowRules,
} from "./approval-authority.rules";
import { approvalRun, approvalRunLease } from "./approval-run.state";
import { settleCard } from "./approval-card.state";
import { approvalCardPromptDigest } from "./approval-card-digest.rules";
import {
  approvalSessionStopped,
  liveApprovalPolicy,
  expiredMessage,
  policyChanged,
} from "./approval-evaluation.rules";
import { permissionProjectKey, permissionScopeKey } from "./permissionRules";
import { recordAuthorityEvent } from "./authorityEvents";
import { settlePermissionProposals } from "../teamSuggestions";

type Card = Doc<"pending_permissions">;
type Answer = NonNullable<Card["answer"]>;

export const staleApprovalAnswer = {
  status: "refused",
  code: "STALE_OR_UNAUTHORIZED_PROMPT",
  message: "This prompt is no longer available.",
} as const;
const accepted = { status: "accepted" } as const;

function typedRefusal(code: string, message: string) {
  return { status: "refused" as const, code, message };
}

function validAnswer(card: Card, response: Answer) {
  if (card.kind === "permission") {
    return (
      response.type === "allow" ||
      response.type === "deny" ||
      (card.action_key?.startsWith("mcp__") &&
        response.type === "elicitation" &&
        response.action !== "cancel")
    );
  }
  const question = card.question;
  if (!question) return false;
  if (response.type === "deny") return true;
  if (question.type === "url" || question.type === "form")
    return (
      response.type === "elicitation" &&
      JSON.stringify(response).length <= 32_768 &&
      (question.type === "form" && response.action === "accept"
        ? validApprovalFormContent(question.schema, response.content)
        : response.content === undefined)
    );
  if (response.type === "option") {
    return (
      question.questions?.length === 1 &&
      (question.questions[0]?.options?.some(
        (option) => option.id === response.option_id,
      ) ??
        false)
    );
  }
  if (response.type !== "answers" || JSON.stringify(response).length > 32_768)
    return false;
  if (
    !question.questions?.length ||
    Object.keys(response.answers).length !== question.questions.length
  )
    return false;
  return Object.entries(response.answers).every(([id, values]) => {
    const field = question.questions?.find((entry) => entry.id === id);
    return (
      field &&
      values.length > 0 &&
      (field.multiple || values.length === 1) &&
      values.every(
        (value) =>
          field.allow_text ||
          field.options?.some((option) => option.label === value),
      )
    );
  });
}

async function persistRules(
  ctx: MutationCtx,
  conversation: Doc<"conversations">,
  card: Card,
  policy: Awaited<ReturnType<typeof liveApprovalPolicy>>,
  action: "allow" | "deny",
) {
  const project = permissionProjectKey(conversation);
  if (!project)
    return "This session has no repository or folder, so Swarm cannot save a rule for it.";
  const aspects = card.aspects;
  if (!aspects.length) return "Swarm cannot save a rule for this request.";
  if (
    action === "allow" &&
    !rememberableAllowRules(conversation, card, policy).length
  )
    return "Swarm cannot save an allow rule for this request.";
  if (
    aspects.some((aspect) => !aspect.always.length && !aspect.patterns.length)
  )
    return "Swarm cannot save a rule for this request.";
  const existing = new Set(
    policy.saved
      .filter((row) => row.action === action)
      .map((row) => JSON.stringify([row.permission, row.pattern])),
  );
  const now = Date.now();
  const scope = permissionScopeKey(conversation);
  for (const aspect of aspects) {
    for (const pattern of aspect.always.length
      ? aspect.always
      : aspect.patterns) {
      const key = JSON.stringify([aspect.permission, pattern]);
      if (existing.has(key)) continue;
      existing.add(key);
      await ctx.db.insert("permission_rules", {
        user_id: conversation.user_id,
        permission: aspect.permission,
        pattern,
        action,
        project,
        scope,
        created_at: now,
        source_conversation_id: conversation._id,
      });
    }
  }
}

export async function answerApproval(
  ctx: MutationCtx,
  actor: Id<"users">,
  args: {
    card_id: Id<"pending_permissions">;
    answer: Answer;
    remember: boolean;
    prompt_digest: string;
  },
) {
  const card = await ctx.db.get(args.card_id);
  if (!card) return staleApprovalAnswer;
  const conversation = await ctx.db.get(card.conversation_id);
  if (!conversation || approvalSessionStopped(conversation))
    return staleApprovalAnswer;
  const answerer = await cardAnswerer(ctx, conversation, card);
  if (answerer !== actor) {
    if (
      actor === conversation.user_id ||
      (card.kind === "question_routine" &&
        conversation.execution_protocol_state === "fenced")
    )
      return staleApprovalAnswer;
    const access = await checkConversationAccess(ctx, actor, conversation);
    if (access === "denied") return staleApprovalAnswer;
    const deviceId = conversation.owner_device_id;
    const machine =
      access !== "owner" && deviceId
        ? await ctx.db
            .query("devices")
            .withIndex("by_user_device", (q) =>
              q.eq("user_id", actor).eq("device_id", deviceId),
            )
            .first()
        : null;
    const knownOwner = access === "owner" || !!machine;
    const claim = knownOwner
      ? null
      : await findClaim(ctx.db, {
          kind: "steer",
          id: conversation._id,
        });
    if (
      knownOwner ||
      (claim?.holder === actor && claim.lease_until > Date.now())
    )
      return typedRefusal(
        "SESSION_OWNER_REQUIRED",
        "Only the session owner can answer this.",
      );
    return staleApprovalAnswer;
  }
  if (card.status !== "pending") {
    return {
      ...typedRefusal("ALREADY_ANSWERED", "Already answered."),
      answer: card.answer,
    };
  }
  if (args.prompt_digest !== approvalCardPromptDigest(card))
    return typedRefusal(
      "PROMPT_CHANGED",
      "This prompt changed. Review it again before you answer.",
    );
  const run = await approvalRun(ctx, conversation._id, card.run_id);
  if (
    run?.status !== "live" ||
    (card.fenced_prompt_id !== undefined && !(await approvalRunLease(ctx, run)))
  ) {
    await settleCard(ctx, card, {
      status: "session_ended",
      answer: { type: "cancel" },
      settled_by: { kind: "system", reason: "session_ended" },
    });
    return staleApprovalAnswer;
  }
  if (card.expires_at !== undefined && card.expires_at <= Date.now()) {
    await settleCard(ctx, card, {
      status: "expired",
      answer: { type: "deny", message: expiredMessage },
      settled_by: { kind: "system", reason: "unattended_timeout" },
    });
    return typedRefusal("PROMPT_EXPIRED", expiredMessage);
  }
  if (!validAnswer(card, args.answer)) {
    return typedRefusal(
      "INVALID_PROMPT_ANSWER",
      "This answer does not match the prompt.",
    );
  }
  const permits =
    args.answer.type === "allow" ||
    (args.answer.type === "elicitation" && args.answer.action === "accept");
  const policy = await liveApprovalPolicy(ctx, conversation);
  if (
    card.kind === "permission" &&
    permits &&
    decideApproval(
      card.aspects,
      policy,
      "provider_asked",
      conversation.tool_fence,
    ).outcome === "deny"
  ) {
    await settleCard(ctx, card, {
      status: "declined_by_policy",
      answer: { type: "deny", message: policyChanged },
      settled_by: { kind: "system", reason: "policy_changed" },
    });
    await settlePermissionProposals(ctx, card, "denied");
    return typedRefusal("DECLINED_BY_POLICY", policyChanged);
  }
  if (args.remember) {
    if (card.kind !== "permission" || actor !== conversation.user_id) {
      return typedRefusal(
        "CANNOT_REMEMBER",
        "Swarm cannot save a rule for this request.",
      );
    }
    const failure = await persistRules(
      ctx,
      conversation,
      card,
      policy,
      permits ? "allow" : "deny",
    );
    if (failure) return typedRefusal("CANNOT_REMEMBER", failure);
  }
  const status =
    card.kind === "permission" ? (permits ? "approved" : "denied") : "answered";
  const answer =
    args.answer.type === "deny"
      ? { ...args.answer, message: args.answer.message?.slice(0, 2000) }
      : args.answer;
  const settled_by = { kind: "person", id: actor } as const;
  await settleCard(ctx, card, { status, answer, settled_by });
  if (status !== "answered") await settlePermissionProposals(ctx, card, status);
  await recordAuthorityEvent(ctx, {
    kind: "permission_answered",
    actor_user_id: actor,
    conversation,
    detail: {
      before: { status: "pending", tool_name: card.tool_name },
      after: { status, permission_id: card._id },
    },
  });

  if (args.remember && permits) {
    const nextPolicy = await liveApprovalPolicy(ctx, conversation);
    const pending = await ctx.db
      .query("pending_permissions")
      .withIndex("by_conversation_status", (q) =>
        q.eq("conversation_id", conversation._id).eq("status", "pending"),
      )
      .collect();
    for (const sibling of pending) {
      if (
        sibling.kind === "permission" &&
        sibling.run_id === run.run_id &&
        decideApproval(
          sibling.aspects,
          nextPolicy,
          "provider_asked",
          conversation.tool_fence,
        ).outcome === "allow"
      ) {
        await settleCard(ctx, sibling, {
          status: "approved",
          answer: { type: "allow" },
          settled_by,
        });
        await settlePermissionProposals(ctx, sibling, "approved");
      }
    }
  }

  return accepted;
}
