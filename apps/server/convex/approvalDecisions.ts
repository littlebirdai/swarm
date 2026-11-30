import {
  answerApproval,
  staleApprovalAnswer,
} from "./lib/approval-answer.rules";
import {
  approvalSessionStopped,
  liveApprovalPolicy,
  expiredMessage,
  policyChanged,
} from "./lib/approval-evaluation.rules";
import { hasPendingApproval } from "./lib/approval-input.rules";
import { transitionPromptAnswer } from "./lib/edge/prompt-answer.state";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyDeviceApiToken } from "@platform/auth/convex";
import {
  approvalLaunchAllowed,
  codexApprovalLaunchFacts,
  decideApproval,
} from "@codecast/policy/approval-decision";
import {
  approvalElicitationUrl,
  approvalFormPublicSchema,
} from "@codecast/policy/approval-form";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
} from "./functions";
import { insertStartedConversation } from "./conversationLifecycle";
import { inheritedChildPrivacy, resolveCreationPrivacy } from "./privacy";
import {
  approvalRun,
  approvalRunLease,
  endApprovalRun,
  startUnfencedApprovalRun,
} from "./lib/approval-run.state";
import { settleCard, transitionApprovalCard } from "./lib/approval-card.state";
import { loadConversationApprovalLayers } from "./lib/approval-policy.rules";
import { rulesForConversation } from "./lib/permissionRules";
import {
  approvalAspect,
  approvalCardAnswer,
  approvalCardKind,
  approvalLaunch,
  approvalQuestion,
  approvalStage,
} from "./lib/approval-run.validators";
import { agentClientValidator } from "./lib/execution-binding.validators";
import { permissionRemovalValidator } from "./lib/permissionRemoval";
import { killConversation } from "./lib/sessionRestartHelpers";
import { settlePermissionProposals } from "./teamSuggestions";

const lookupError =
  "Swarm could not check the approval policy, so this was not run.";
const unsupportedLaunch =
  "This agent cannot follow the approval policy for this session.";
const noOpenTurn =
  "This request arrived after its turn ended, so it was declined.";
const deny = {
  outcome: "deny",
  reason: "context",
  message: lookupError,
} as const;
type Card = Doc<"pending_permissions">;

export const codexLaunchFacts = query({
  args: {
    api_token: v.string(),
    cwd: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    session_id: v.optional(v.string()),
    servers: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    if (!auth || args.servers.length > 200) return null;
    const current = args.conversation_id
      ? await ctx.db.get(args.conversation_id)
      : args.session_id
        ? await ctx.db
            .query("conversations")
            .withIndex("by_session_id", (q) =>
              q.eq("session_id", args.session_id!),
            )
            .filter((q) => q.eq(q.field("user_id"), auth.userId))
            .first()
        : null;
    if (
      (args.conversation_id && !current) ||
      (current &&
        (current.user_id !== auth.userId ||
          (current.owner_device_id &&
            current.owner_device_id !== auth.deviceId) ||
          approvalSessionStopped(current)))
    )
      return null;
    const privacy =
      current ?? (await resolveCreationPrivacy(ctx, auth.userId, args.cwd));
    const scope = {
      user_id: auth.userId,
      owner_device_id: auth.deviceId,
      team_id: privacy.team_id,
      project_path: current?.project_path ?? args.cwd,
      git_root: current?.git_root,
      git_remote_url: current?.git_remote_url,
    };
    const [layers, saved] = await Promise.all([
      loadConversationApprovalLayers(ctx, scope),
      rulesForConversation(ctx, scope),
    ]);
    return codexApprovalLaunchFacts(args.servers, { ...layers, saved });
  },
});

export const registerRun = mutation({
  args: {
    api_token: v.string(),
    agent: agentClientValidator,
    cwd: v.string(),
    session_id: v.string(),
    unattended: v.boolean(),
    tool_fence: v.optional(v.array(v.string())),
    channel: v.union(v.literal("structured"), v.literal("none")),
    launch: approvalLaunch,
    conversation_id: v.optional(v.id("conversations")),
    parent_conversation_id: v.optional(v.id("conversations")),
    team_id: v.optional(v.id("teams")),
    fork: v.boolean(),
  },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    if (!auth) return { status: "refused" as const, message: lookupError };
    const current = args.conversation_id
      ? await ctx.db.get(args.conversation_id)
      : args.fork
        ? null
        : await ctx.db
            .query("conversations")
            .withIndex("by_session_id", (q) =>
              q.eq("session_id", args.session_id),
            )
            .filter((q) => q.eq(q.field("user_id"), auth.userId))
            .first();
    if (
      (args.conversation_id && !current) ||
      (current &&
        (current.user_id !== auth.userId ||
          (current.owner_device_id &&
            current.owner_device_id !== auth.deviceId) ||
          current.execution_protocol_state === "fenced" ||
          approvalSessionStopped(current)))
    )
      return { status: "refused" as const, message: lookupError };
    if (args.team_id) {
      const membership = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q) =>
          q.eq("user_id", auth.userId).eq("team_id", args.team_id!),
        )
        .first();
      if (!membership)
        return { status: "refused" as const, message: lookupError };
    }
    const parent = args.parent_conversation_id
      ? await ctx.db.get(args.parent_conversation_id)
      : null;
    if (args.parent_conversation_id && parent?.user_id !== auth.userId) {
      return { status: "refused" as const, message: lookupError };
    }
    const privacy =
      current ??
      inheritedChildPrivacy(parent, auth.userId) ??
      (await resolveCreationPrivacy(ctx, auth.userId, args.cwd, args.team_id));
    const scope = {
      user_id: auth.userId,
      owner_device_id: auth.deviceId,
      team_id: privacy.team_id,
      project_path: current?.project_path ?? args.cwd,
      git_root: current?.git_root,
      git_remote_url: current?.git_remote_url,
    };
    const layers = await loadConversationApprovalLayers(ctx, scope);
    const saved = await rulesForConversation(ctx, scope);
    const launch =
      args.channel === "none" ? { rule: "l4" as const } : args.launch;
    if (!approvalLaunchAllowed(launch, { ...layers, saved })) {
      return { status: "refused" as const, message: unsupportedLaunch };
    }
    const unattended = parent
      ? parent.unattended === true
      : (current?.unattended ?? args.unattended);
    const launchFields = {
      owner_device_id: auth.deviceId,
      unattended,
      tool_fence: args.tool_fence ?? current?.tool_fence,
    };
    let conversationId = current?._id;
    if (conversationId) await ctx.db.patch(conversationId, launchFields);
    else {
      conversationId = await insertStartedConversation(ctx, auth.userId, {
        agent_type: args.agent === "claude" ? "claude_code" : args.agent,
        session_id: args.session_id,
        project_path: args.cwd,
        started_at: Date.now(),
        extra: {
          ...launchFields,
          team_id: privacy.team_id,
          is_private: privacy.is_private,
          auto_shared: privacy.auto_shared,
          ...(parent && { parent_conversation_id: parent._id }),
        },
      });
    }
    const runId = await startUnfencedApprovalRun(ctx, {
      owner_device_id: auth.deviceId,
      conversation_id: conversationId,
      owner_user_id: auth.userId,
      team_id: scope.team_id ?? null,
      agent: args.agent,
      channel: args.channel,
      launch,
    });
    return {
      status: "registered" as const,
      conversation_id: conversationId,
      run_id: runId,
    };
  },
});

const decisionArgs = {
  api_token: v.string(),
  conversation_id: v.id("conversations"),
  run_id: v.string(),
  request_key: v.string(),
  stage: approvalStage,
  fencing_token: v.optional(v.string()),
  kind: approvalCardKind,
  aspects: v.array(approvalAspect),
  tool_name: v.string(),
  tool_call_id: v.optional(v.string()),
  arguments_preview: v.string(),
  question: v.optional(approvalQuestion),
  fenced_prompt_id: v.optional(v.string()),
  fenced_prompt_turn_id: v.optional(v.string()),
  subagent_type: v.optional(v.string()),
  subagent_conversation_id: v.optional(v.id("conversations")),
  intent: v.optional(v.string()),
  removals: v.optional(v.array(permissionRemovalValidator)),
};

export const decide = mutation({
  args: decisionArgs,
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return deny;
    const [auth, run] = await Promise.all([
      verifyDeviceApiToken(ctx, args.api_token),
      approvalRun(ctx, conversation._id, args.run_id),
    ]);
    const contextValid =
      !!auth &&
      auth.userId === conversation.user_id &&
      auth.deviceId === conversation.owner_device_id &&
      run?.status === "live" &&
      run.channel === "structured" &&
      run.owner_user_id === auth.userId &&
      run.owner_device_id === auth.deviceId &&
      !approvalSessionStopped(conversation);
    const policy = await liveApprovalPolicy(ctx, conversation);
    const question = args.question;
    const form =
      question?.type === "form"
        ? approvalFormPublicSchema(question.schema)
        : undefined;
    const questionUrl =
      question?.type === "url"
        ? approvalElicitationUrl(question.url)
        : undefined;
    const invalid =
      !args.request_key ||
      args.request_key.length > 512 ||
      args.aspects.length === 0 ||
      args.aspects.length > 8 ||
      args.aspects.some(
        ({ permission, patterns, always }) =>
          !permission.trim() ||
          permission.length > 80 ||
          patterns.length > 32 ||
          always.length > 32 ||
          [...patterns, ...always].some((pattern) => pattern.length > 32_000),
      ) ||
      (args.kind === "permission" &&
        args.aspects.some(({ class: type }) => type === "question")) ||
      (args.kind !== "permission" &&
        (!args.question?.summary.trim() ||
          args.question.summary.length > 500 ||
          JSON.stringify(args.question).length > 32_768 ||
          (question?.type === "form" && !form) ||
          (question?.type === "url" &&
            (!questionUrl || args.kind !== "question_escalation")) ||
          args.aspects.some(({ class: type }) => type !== "question")));
    const fenced = conversation.execution_protocol_state === "fenced";
    const position =
      contextValid && fenced && run ? await approvalRunLease(ctx, run) : null;
    const live =
      contextValid &&
      (!fenced ||
        (position &&
          (position.lease === null ||
            position.lease.fencing_token === args.fencing_token)));
    const prior =
      live && !invalid && args.stage !== "pre_check"
        ? await ctx.db
            .query("pending_permissions")
            .withIndex("by_conversation_request_key", (q) =>
              q
                .eq("conversation_id", conversation._id)
                .eq("request_key", args.request_key),
            )
            .unique()
        : null;
    const first = args.aspects[0];
    const verdict = !live
      ? deny
      : invalid
        ? { outcome: "deny" as const, reason: "unclassified" }
        : decideApproval(
            args.aspects,
            policy,
            args.stage,
            conversation.tool_fence,
          );
    const result =
      prior && prior.run_id === args.run_id
        ? {
            outcome: "ask" as const,
            reason: "duplicate",
            card_id: prior._id,
            answer: prior.answer,
          }
        : verdict;
    const now = Date.now();
    await ctx.db.insert("approval_decisions", {
      conversation_id: conversation._id,
      owner_user_id: conversation.user_id,
      run_id: args.run_id.slice(0, 128),
      request_key: args.request_key.slice(0, 512),
      stage: args.stage,
      action_key: first?.permission.slice(0, 80) ?? "",
      class: first?.class ?? "unclassified",
      outcome: result.outcome,
      reason: result.reason,
      policy_version: policy.version,
      decided_at: now,
    });
    if (prior)
      return prior.run_id === args.run_id
        ? { ...result, policy_version: policy.version }
        : deny;
    if (!auth || !first || !live || invalid)
      return { ...result, policy_version: policy.version };
    if (
      args.stage === "pre_check" ||
      (result.outcome !== "ask" && args.stage !== "no_open_turn")
    )
      return { ...result, policy_version: policy.version };
    if (
      fenced &&
      args.stage !== "no_open_turn" &&
      (!args.fenced_prompt_id?.trim() ||
        !args.fenced_prompt_turn_id?.trim() ||
        args.fenced_prompt_id.length > 256 ||
        args.fenced_prompt_turn_id.length > 256)
    )
      return deny;
    if (
      !fenced &&
      (args.fenced_prompt_id !== undefined ||
        args.fenced_prompt_turn_id !== undefined)
    )
      return deny;

    const expiry =
      conversation.unattended && args.stage !== "no_open_turn"
        ? now +
          (Number(process.env.APPROVAL_UNATTENDED_ASK_TIMEOUT_MS) || 3_600_000)
        : undefined;
    const id = await transitionApprovalCard(ctx, {
      kind: "open",
      card: {
        conversation_id: conversation._id,
        session_id: conversation.session_id ?? "",
        run_id: args.run_id,
        request_key: args.request_key,
        class: first.class,
        action_key: first.permission,
        aspects: args.aspects,
        kind: args.kind,
        question:
          question?.type === "form"
            ? { type: "form", summary: question.summary, schema: form }
            : question?.type === "url"
              ? { type: "url", summary: question.summary, url: questionUrl }
              : question,
        owner_user_id: conversation.user_id,
        owner_device_id: auth.deviceId,
        team_id: conversation.team_id ?? null,
        tool_name: args.tool_name.slice(0, 128),
        tool_call_id: args.tool_call_id?.slice(0, 256),
        arguments_preview: args.arguments_preview.slice(0, 500),
        rule_request: {
          permission: first.permission,
          patterns: first.patterns,
          always: first.always,
          opaque: first.opaque,
        },
        policy_version: policy.version,
        subagent_type: args.subagent_type?.slice(0, 80),
        subagent_conversation_id: args.subagent_conversation_id,
        intent: args.intent?.slice(0, 200),
        removals: args.removals?.slice(0, 5),
        fenced_prompt_id: args.fenced_prompt_id,
        fenced_prompt_turn_id: args.fenced_prompt_turn_id,
        created_at: now,
        expires_at: expiry,
      },
    });
    if (expiry !== undefined)
      await ctx.scheduler.runAt(
        expiry,
        internal.approvalDecisions.settleExpired,
        { card_id: id },
      );
    if (args.stage === "no_open_turn") {
      await settleCard(ctx, (await ctx.db.get(id))!, {
        status: "declined_by_policy",
        answer: { type: "deny", message: noOpenTurn },
        settled_by: { kind: "system", reason: "no_open_turn" },
      });
      return {
        outcome: "deny" as const,
        reason: "no_open_turn",
        message: noOpenTurn,
        card_id: id,
        policy_version: policy.version,
      };
    }
    return { ...result, card_id: id, policy_version: policy.version };
  },
});

async function expireCard(ctx: MutationCtx, card: Card, now: number) {
  await settleCard(
    ctx,
    card,
    {
      status: "expired",
      answer: { type: "deny", message: expiredMessage },
      settled_by: { kind: "system", reason: "unattended_timeout" },
    },
    now,
  );
}

export const settleExpired = internalMutation({
  args: { card_id: v.id("pending_permissions") },
  handler: async (ctx, { card_id }) => {
    const card = await ctx.db.get(card_id);
    const now = Date.now();
    if (card?.expires_at && card.expires_at <= now)
      await expireCard(ctx, card, now);
  },
});

export const endRun = mutation({
  args: {
    api_token: v.string(),
    conversation_id: v.id("conversations"),
    run_id: v.string(),
  },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    const run = await approvalRun(ctx, args.conversation_id, args.run_id);
    if (
      !auth ||
      !run ||
      run.owner_user_id !== auth.userId ||
      run.owner_device_id !== auth.deviceId
    )
      return false;
    await endApprovalRun(ctx, run.conversation_id, "provider_exit", {
      runId: run.run_id,
    });
    return true;
  },
});

export const settledForRuns = query({
  args: {
    api_token: v.string(),
    runs: v.array(
      v.object({ conversation_id: v.id("conversations"), run_id: v.string() }),
    ),
  },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    if (!auth) return [];
    const cards: Card[] = [];
    for (const item of args.runs.slice(0, 100)) {
      const run = await approvalRun(ctx, item.conversation_id, item.run_id);
      if (
        run?.owner_user_id !== auth.userId ||
        run.owner_device_id !== auth.deviceId
      )
        continue;
      const rows = await ctx.db
        .query("pending_permissions")
        .withIndex("by_run", (q) => q.eq("run_id", item.run_id))
        .filter((q) => q.eq(q.field("conversation_id"), item.conversation_id))
        .collect();
      cards.push(...rows.filter((card) => card.fenced_prompt_id === undefined));
    }
    return cards.map(({ _id, run_id, request_key, status, answer }) => ({
      _id,
      run_id,
      request_key,
      status,
      answer,
    }));
  },
});

export const answer = mutation({
  args: {
    card_id: v.id("pending_permissions"),
    answer: approvalCardAnswer,
    remember: v.boolean(),
  },
  handler: async (ctx, args) => {
    const actor = await getAuthUserId(ctx);
    return actor ? answerApproval(ctx, actor, args) : staleApprovalAnswer;
  },
});

export const recheckOpen = internalMutation({
  args: {
    target: v.union(
      v.object({ scope: v.literal("team"), id: v.id("teams") }),
      v.object({ scope: v.literal("user"), id: v.id("users") }),
      v.object({
        scope: v.literal("device"),
        owner_user_id: v.id("users"),
        id: v.string(),
      }),
      v.object({ scope: v.literal("conversation"), id: v.id("conversations") }),
    ),
    phase: v.union(v.literal("cards"), v.literal("runs")),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { target, phase, cursor }) => {
    const table = phase === "cards" ? "pending_permissions" : "approval_runs";
    const status = phase === "cards" ? "pending" : "live";
    const query = ctx.db.query(table);
    const range =
      target.scope === "team"
        ? query.withIndex("by_team_status", (q) =>
            q.eq("team_id", target.id).eq("status", status),
          )
        : target.scope === "user"
          ? query.withIndex("by_owner_status", (q) =>
              q.eq("owner_user_id", target.id).eq("status", status),
            )
          : target.scope === "device"
            ? query.withIndex("by_device_status", (q) =>
                q
                  .eq("owner_user_id", target.owner_user_id)
                  .eq("owner_device_id", target.id)
                  .eq("status", status),
              )
            : query.withIndex("by_conversation_status", (q) =>
                q.eq("conversation_id", target.id).eq("status", status),
              );
    const page = await range.paginate({
      cursor,
      numItems: 100,
      maximumBytesRead: 2 * 1024 * 1024,
    });
    const policies = new Map<
      Id<"conversations">,
      Awaited<ReturnType<typeof liveApprovalPolicy>>
    >();
    for (const row of page.page) {
      if ("tool_name" in row && row.kind !== "permission") continue;
      const conversation = await ctx.db.get(row.conversation_id);
      if (!conversation) continue;
      let policy = policies.get(conversation._id);
      if (!policy) {
        policy = await liveApprovalPolicy(ctx, conversation);
        policies.set(conversation._id, policy);
      }
      if ("tool_name" in row) {
        if (
          decideApproval(
            row.aspects,
            policy,
            "provider_asked",
            conversation.tool_fence,
          ).outcome === "deny"
        ) {
          await settleCard(ctx, row, {
            status: "declined_by_policy",
            answer: { type: "deny", message: policyChanged },
            settled_by: { kind: "system", reason: "policy_changed" },
          });
          await settlePermissionProposals(ctx, row, "denied");
        }
      } else if (!approvalLaunchAllowed(row.launch, policy)) {
        const reason =
          "The approval policy changed, and this agent cannot follow it.";
        await endApprovalRun(ctx, conversation._id, reason, {
          runId: row.run_id,
        });
        await killConversation(
          ctx,
          conversation.user_id,
          { conversation_id: conversation._id },
          { keepWorkspace: true, cause: "approval_policy", retiring: true },
        );
      }
    }
    if (!page.isDone || phase === "cards") {
      await ctx.scheduler.runAfter(0, internal.approvalDecisions.recheckOpen, {
        target,
        phase: page.isDone ? "runs" : phase,
        cursor: page.isDone ? null : page.continueCursor,
      });
    }
  },
});

export const sweepCards = internalMutation({
  args: { cursor: v.union(v.string(), v.null()), fenced: v.boolean() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const page = await ctx.db
      .query("pending_permissions")
      .withIndex("by_status_expires", (q) => q.eq("status", "pending"))
      .paginate({
        cursor: args.cursor,
        numItems: 100,
        maximumBytesRead: 2 * 1024 * 1024,
      });
    for (const card of page.page) {
      const fenced = card.fenced_prompt_id !== undefined;
      if (fenced !== args.fenced || !card.run_id) continue;
      if (fenced) {
        const run = await approvalRun(ctx, card.conversation_id, card.run_id);
        if (!run || !(await approvalRunLease(ctx, run, now))) {
          if (run)
            await endApprovalRun(ctx, card.conversation_id, "lease_ended", {
              runId: card.run_id,
            });
          else
            await settleCard(
              ctx,
              card,
              {
                status: "session_ended",
                answer: { type: "cancel" },
                settled_by: { kind: "system", reason: "session_ended" },
              },
              now,
            );
          continue;
        }
      } else if (card.owner_user_id && card.owner_device_id) {
        const device = await ctx.db
          .query("devices")
          .withIndex("by_user_device", (q) =>
            q
              .eq("user_id", card.owner_user_id!)
              .eq("device_id", card.owner_device_id!),
          )
          .first();
        const limit =
          Number(process.env.APPROVAL_ABANDONED_CARD_MS) || 86_400_000;
        if (now - Math.max(device?.last_seen ?? 0, card.created_at) >= limit) {
          await settleCard(
            ctx,
            card,
            {
              status: "session_ended",
              answer: { type: "cancel" },
              settled_by: { kind: "system", reason: "abandoned" },
            },
            now,
          );
          continue;
        }
      }
      if (card.expires_at && card.expires_at <= now)
        await expireCard(ctx, card, now);
    }
    if (!page.isDone)
      await ctx.scheduler.runAfter(0, internal.approvalDecisions.sweepCards, {
        ...args,
        cursor: page.continueCursor,
      });
  },
});

export const sweepAnswers = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const ttl = Number(process.env.EDGE_ANSWER_TTL_MS) || 600_000;
    const rows = await ctx.db
      .query("edge_prompt_answers")
      .withIndex("by_finished", (q) =>
        q.eq("finished_at", undefined).lt("_creationTime", now - ttl),
      )
      .take(500);
    for (const answer of rows)
      await transitionPromptAnswer(ctx, { kind: "finish", answer, now });
    if (rows.length === 500)
      await ctx.scheduler.runAfter(
        0,
        internal.approvalDecisions.sweepAnswers,
        {},
      );
  },
});

export const prune = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const [audit, answers] = await Promise.all([
      ctx.db
        .query("approval_decisions")
        .withIndex("by_decided", (q) =>
          q.lt("decided_at", now - 30 * 86_400_000),
        )
        .take(500),
      ctx.db
        .query("edge_prompt_answers")
        .withIndex("by_finished", (q) =>
          q.gt("finished_at", 0).lt("finished_at", now - 86_400_000),
        )
        .take(500),
    ]);
    for (const row of [...audit, ...answers]) await ctx.db.delete(row._id);
    const statuses = [
      "approved",
      "denied",
      "cancelled",
      "answered",
      "session_ended",
      "declined_by_policy",
      "expired",
    ] as const;
    let complete = audit.length < 500 && answers.length < 500;
    for (const status of statuses) {
      const cards = await ctx.db
        .query("pending_permissions")
        .withIndex("by_status_resolved", (q) =>
          q
            .eq("status", status)
            .gt("resolved_at", 0)
            .lt("resolved_at", now - 86_400_000),
        )
        .take(500);
      for (const card of cards) await ctx.db.delete(card._id);
      complete &&= cards.length < 500;
    }
    if (!complete)
      await ctx.scheduler.runAfter(0, internal.approvalDecisions.prune, {});
  },
});

export const hasOpenCard = query({
  args: { api_token: v.string(), conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.api_token);
    const conversation = await ctx.db.get(args.conversation_id);
    if (
      !auth ||
      conversation?.user_id !== auth.userId ||
      conversation.owner_device_id !== auth.deviceId
    )
      return true;
    return hasPendingApproval(ctx, args.conversation_id);
  },
});
