import { redactSecrets } from "../redact.js";
import type { AppServerPromptDetails } from "@codecast/provider-adapter";
import type { EdgeJson } from "@codecast/edge-contract";
import {
  approvalElicitationUrl,
  approvalFormFields,
} from "@codecast/policy/approval-form";
import {
  makeFunctionReference,
  type FunctionArgs,
  type FunctionReturnType,
} from "convex/server";
import type { api } from "../../../server/convex/_generated/api";
import type { SyncService } from "../syncService";
import {
  classifyClaudeTool,
  classifyCodexApproval,
  classifyFiles,
  codexSafeCommand,
  type ApprovalWorkspace,
} from "./approval-request";

type Input = FunctionArgs<typeof api.approvalDecisions.decide>;
type Decision = FunctionReturnType<typeof api.approvalDecisions.decide>;
type ConversationId = Input["conversation_id"];

const decide = makeFunctionReference<"mutation", Input, Decision>(
  "approvalDecisions:decide",
);
export const approvalLookupFailure =
  "Swarm could not check the approval policy, so this was not run.";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function approvalArgumentPreview(input: unknown) {
  return JSON.stringify(input, (key, value) => {
    if (typeof value !== "string") return value;
    const prefix = `${key}=`;
    const redacted = redactSecrets(prefix + value);
    return redacted.startsWith(prefix)
      ? redacted.slice(prefix.length)
      : redactSecrets(value);
  });
}

function questionFor(prompt: AppServerPromptDetails): Input["question"] {
  const summary = prompt.summary;
  if (!summary.trim()) return;
  if (
    prompt.method === "mcpServer/elicitation/request" ||
    prompt.method === "elicitation"
  ) {
    const schema = record(prompt.params.requestedSchema);
    if (prompt.params.mode === "url") {
      const url = approvalElicitationUrl(prompt.params.url);
      if (!url) return;
      return { type: "url", summary, url };
    }
    if (
      !schema ||
      !approvalFormFields(schema) ||
      !["form", "openai/form", "openaiForm"].includes(
        String(prompt.params.mode),
      )
    )
      return;
    return { type: "form", summary, schema };
  }
  if (
    !Array.isArray(prompt.params.questions) ||
    !prompt.params.questions.length
  )
    return;
  const questions = [];
  const ids = new Set<string>();
  for (const entry of prompt.params.questions) {
    const field = record(entry);
    if (
      typeof field?.id !== "string" ||
      !field.id.trim() ||
      typeof field?.question !== "string" ||
      !field.question.trim() ||
      field.isSecret === true ||
      ids.has(field.id)
    )
      return;
    const id = field.id;
    ids.add(id);
    questions.push({
      id,
      label: field.question,
      allow_text: field.isOther === true,
      options: Array.isArray(field.options)
        ? field.options.flatMap((value, index) => {
            const option = record(value);
            return typeof option?.label === "string"
              ? [{ id: `${id}#${index}`, label: option.label }]
              : [];
          })
        : [],
    });
  }
  return { type: "input", summary, questions };
}

async function callDecision(sync: SyncService, input: Input) {
  const timeout = AbortSignal.timeout(30_000);
  const fallback = {
    outcome: "deny" as const,
    reason: "lookup_failed",
    message: approvalLookupFailure,
  };
  const lost = new Promise<typeof fallback>((resolve) => {
    timeout.addEventListener("abort", () => resolve(fallback), { once: true });
  });
  try {
    const result = await Promise.race([
      sync.getClient().mutation(decide, input, { skipQueue: true }),
      lost,
    ]);
    return (["allow", "deny", "ask", "defer"] as const).includes(
      result?.outcome,
    )
      ? result
      : fallback;
  } catch {
    return fallback;
  }
}

type CardResult = { cardId: string } | { answer: EdgeJson };

function codexProviderApproval(
  prompt: AppServerPromptDetails,
  workspace: ApprovalWorkspace,
): Omit<Input, "api_token" | "conversation_id" | "run_id" | "stage"> {
  const params = prompt.params;
  const aspects = classifyCodexApproval(
    prompt.method,
    params,
    workspace,
    prompt.filePaths,
  );
  const isQuestion = aspects[0]?.class === "question";
  const question = isQuestion ? questionFor(prompt) : undefined;
  const kind = isQuestion
    ? question?.type === "url"
      ? "question_escalation"
      : "question_routine"
    : "permission";
  const primary = aspects[0];
  if (isQuestion && !question && primary) primary.class = "unclassified";
  return {
    request_key: prompt.requestKey,
    kind,
    aspects,
    tool_name: prompt.method,
    tool_call_id: typeof params.itemId === "string" ? params.itemId : undefined,
    arguments_preview: isQuestion
      ? redactSecrets(prompt.summary)
      : approvalArgumentPreview(prompt.rawInput ?? params),
    question,
  };
}

export async function decideCodexPrompt(
  sync: SyncService,
  prompt: AppServerPromptDetails,
  address: {
    conversationId: string;
    run: number;
    turn: string | null;
    fencingToken: string;
  },
  workspace: ApprovalWorkspace,
): Promise<CardResult> {
  const input = {
    ...codexProviderApproval(prompt, workspace),
    api_token: sync.getApiToken() ?? "",
    conversation_id: address.conversationId as ConversationId,
    run_id: `fenced:${address.run}`,
    fencing_token: address.fencingToken,
    ...(address.turn !== null && {
      fenced_prompt_id: prompt.promptId,
      fenced_prompt_turn_id: address.turn,
    }),
  } as const;
  if (address.turn === null) {
    await callDecision(sync, { ...input, stage: "no_open_turn" });
    return { answer: { type: "deny" } };
  }
  if (
    prompt.method === "item/commandExecution/requestApproval" &&
    codexSafeCommand(prompt.params, workspace)
  ) {
    const pre = await callDecision(sync, { ...input, stage: "pre_check" });
    if (pre.outcome === "deny")
      return {
        answer: {
          type: "deny",
          message:
            "message" in pre
              ? (pre.message ?? approvalLookupFailure)
              : "The approval policy refuses this request.",
        },
      };
    if (pre.outcome === "allow" || pre.outcome === "defer")
      return { answer: { type: "allow" } };
  }

  const result = await callDecision(sync, {
    ...input,
    stage: "provider_asked",
  });
  if ("answer" in result && result.answer)
    return { answer: result.answer as EdgeJson };
  if (result.outcome === "ask" && "card_id" in result && result.card_id)
    return { cardId: result.card_id };
  return result.outcome === "allow"
    ? { answer: { type: "allow" } }
    : { answer: { type: "deny" } };
}

type RunDecision = (
  args: Omit<Input, "api_token" | "conversation_id" | "run_id">,
) => ReturnType<typeof callDecision>;

export async function codexHookDecision(
  decide: RunDecision,
  cwd: string,
  hook: Record<string, unknown>,
): Promise<string | undefined> {
  const tool = hook.tool_name;
  if (typeof tool !== "string" || !tool || typeof hook.tool_use_id !== "string")
    return approvalLookupFailure;
  if (tool === "Bash" || tool === "apply_patch") return;
  const args = record(hook.tool_input);
  const workspace = { cwd };
  const aspect =
    tool === "spawn_agent"
      ? classifyClaudeTool(
          "Agent",
          { subagent_type: args?.agent_type ?? args?.role },
          workspace,
        )
      : tool === "view_image"
        ? {
            ...classifyFiles(
              "read",
              typeof args?.path === "string" ? [args.path] : [],
              workspace,
            ),
            permission: "image",
          }
        : classifyClaudeTool(tool, args ?? {}, workspace);
  const result = await decide({
    request_key: `codex-hook:${hook.session_id}:${hook.agent_id ?? ""}:${hook.tool_use_id}`,
    stage: "pre_check",
    kind: "permission",
    aspects: [aspect],
    tool_name: tool,
    tool_call_id: hook.tool_use_id,
    arguments_preview: tool,
  });
  if (result.outcome === "ask")
    return "This tool needs approval, which Codex cannot request for it.";
  if (result.outcome === "deny")
    return "message" in result
      ? (result.message ?? "The approval policy refuses this request.")
      : "The approval policy refuses this request.";
}

function claudeCardQuestion(
  tool: string,
  params: Readonly<Record<string, unknown>>,
  summary: string,
): Input["question"] {
  if (tool === "ExitPlanMode") {
    return {
      type: "plan",
      summary,
      questions: [
        {
          id: "plan",
          label: "Start on this plan?",
          options: [{ id: "approve", label: "Approve plan" }],
        },
      ],
    };
  }
  if (
    tool !== "AskUserQuestion" ||
    !Array.isArray(params.questions) ||
    !params.questions.length
  )
    return;
  const questions = [];
  for (const [index, value] of params.questions.entries()) {
    const field = record(value);
    if (
      typeof field?.question !== "string" ||
      !field.question.trim() ||
      field.isSecret === true
    )
      return;
    const id = String(index);
    const options = Array.isArray(field.options)
      ? field.options.flatMap((value, optionIndex) => {
          const option = record(value);
          return typeof option?.label === "string"
            ? [{ id: `${id}#${optionIndex}`, label: option.label }]
            : [];
        })
      : [];
    questions.push({
      id,
      label: field.question,
      multiple: field.multiSelect === true,
      allow_text: true,
      options,
    });
  }
  return { type: "input", summary, questions };
}

function claudeProviderApproval(
  prompt: AppServerPromptDetails,
  workspace: ApprovalWorkspace,
): Omit<Input, "api_token" | "conversation_id" | "run_id"> {
  const elicitation = prompt.method === "elicitation";
  const aspect = elicitation
    ? {
        permission: "question",
        patterns: [],
        always: [],
        class: "question" as "question" | "unclassified",
      }
    : classifyClaudeTool(prompt.method, prompt.params, workspace);
  const question =
    aspect.class === "question"
      ? elicitation
        ? questionFor(prompt)
        : claudeCardQuestion(prompt.method, prompt.params, prompt.summary)
      : undefined;
  if (aspect.class === "question" && !question) aspect.class = "unclassified";
  return {
    request_key: prompt.requestKey,
    stage: "provider_asked",
    kind:
      question?.type === "url"
        ? "question_escalation"
        : question
          ? "question_routine"
          : "permission",
    aspects: [aspect],
    tool_call_id: prompt.requestKey,
    tool_name: prompt.method,
    arguments_preview: redactSecrets(prompt.summary),
    question,
  };
}

export async function decideClaudePrompt(
  sync: SyncService,
  prompt: AppServerPromptDetails,
  address: {
    conversationId: string;
    run: number;
    turn: string;
    fencingToken: string;
  },
  workspace: ApprovalWorkspace,
): Promise<CardResult> {
  const verdict = await callDecision(sync, {
    ...claudeProviderApproval(prompt, workspace),
    api_token: sync.getApiToken() ?? "",
    conversation_id: address.conversationId as ConversationId,
    run_id: `fenced:${address.run}`,
    fencing_token: address.fencingToken,
    fenced_prompt_id: prompt.promptId,
    fenced_prompt_turn_id: address.turn,
  });
  if ("answer" in verdict && verdict.answer)
    return { answer: verdict.answer as EdgeJson };
  if (verdict.outcome === "ask" && "card_id" in verdict && verdict.card_id)
    return { cardId: verdict.card_id };
  return verdict.outcome === "allow"
    ? { answer: { type: "allow" } }
    : {
        answer: {
          type: "deny",
          message:
            "message" in verdict
              ? (verdict.message ?? approvalLookupFailure)
              : "The approval policy refuses this request.",
        },
      };
}

export function fencedApprovalDecision(
  sync: SyncService,
  spec: { session: string; run: number; fencing_token: string },
): RunDecision {
  return (input) =>
    callDecision(sync, {
      ...input,
      api_token: sync.getApiToken() ?? "",
      conversation_id: spec.session as ConversationId,
      run_id: `fenced:${spec.run}`,
      fencing_token: spec.fencing_token,
    });
}

export async function claudeHookDecision(
  sync: SyncService,
  spec: { session: string; run: number; cwd: string; fencing_token: string },
  hook: Record<string, unknown>,
) {
  const tool = hook.tool_name;
  if (typeof tool !== "string" || !tool || typeof hook.tool_use_id !== "string")
    return { outcome: "deny", message: approvalLookupFailure } as const;
  const aspect = classifyClaudeTool(tool, record(hook.tool_input) ?? {}, {
    cwd: spec.cwd,
  });
  if (aspect.class === "question") return { outcome: "defer" } as const;
  return callDecision(sync, {
    api_token: sync.getApiToken() ?? "",
    conversation_id: spec.session as ConversationId,
    run_id: `fenced:${spec.run}`,
    fencing_token: spec.fencing_token,
    request_key: hook.tool_use_id,
    stage: "pre_check",
    kind: "permission",
    aspects: [aspect],
    tool_call_id: hook.tool_use_id,
    tool_name: tool,
    arguments_preview: tool,
  });
}

type RegisterArgs = FunctionArgs<typeof api.approvalDecisions.registerRun>;
type RegisterResult = FunctionReturnType<
  typeof api.approvalDecisions.registerRun
>;
type SettledArgs = FunctionArgs<typeof api.approvalDecisions.settledForRuns>;
type SettledResult = FunctionReturnType<
  typeof api.approvalDecisions.settledForRuns
>;
type EndArgs = FunctionArgs<typeof api.approvalDecisions.endRun>;

const registerRun = makeFunctionReference<
  "mutation",
  RegisterArgs,
  RegisterResult
>("approvalDecisions:registerRun");
const settledForRuns = makeFunctionReference<
  "query",
  SettledArgs,
  SettledResult
>("approvalDecisions:settledForRuns");
const endRun = makeFunctionReference<"mutation", EndArgs, boolean>(
  "approvalDecisions:endRun",
);

type UnfencedApproval = {
  conversation_id: ConversationId;
  run_id: string;
  channel: "structured" | "none";
  decide: (
    args: Omit<Input, "api_token" | "conversation_id" | "run_id">,
  ) => ReturnType<typeof callDecision>;
  wait: (
    cardId: string,
    signal: AbortSignal,
  ) => Promise<SettledResult[number]["answer"]>;
  end: () => Promise<boolean>;
};
const unfencedRuns = new Map<string, UnfencedApproval>();

export function answerUnfencedClaudePrompt(
  run: UnfencedApproval,
  prompt: AppServerPromptDetails,
  cwd: string,
  signal: AbortSignal,
): Promise<EdgeJson> {
  return answerUnfencedPrompt(
    run,
    claudeProviderApproval(prompt, { cwd }),
    signal,
  );
}

export async function answerUnfencedCodexPrompt(
  run: UnfencedApproval,
  prompt: AppServerPromptDetails,
  cwd: string,
  signal: AbortSignal,
  hasTurn: boolean,
): Promise<EdgeJson> {
  const workspace = { cwd };
  const input = codexProviderApproval(prompt, workspace);
  if (!hasTurn) {
    await run.decide({ ...input, stage: "no_open_turn" });
    return { type: "deny" };
  }
  if (
    prompt.method === "item/commandExecution/requestApproval" &&
    codexSafeCommand(prompt.params, workspace)
  ) {
    const tentative = await run.decide({ ...input, stage: "pre_check" });
    if (tentative.outcome === "allow" || tentative.outcome === "defer")
      return { type: "allow" };
    if (tentative.outcome === "deny") return { type: "deny" };
  }
  return answerUnfencedPrompt(
    run,
    { ...input, stage: "provider_asked" },
    signal,
  );
}

export function answerUnfencedAcpPrompt(
  run: UnfencedApproval,
  prompt: AppServerPromptDetails,
  cwd: string,
  signal: AbortSignal,
) {
  const tool =
    prompt.params.kind === "execute"
      ? "Bash"
      : prompt.params.kind === "edit"
        ? "Edit"
        : prompt.params.kind === "read"
          ? "Read"
          : "Unclassified";
  return answerUnfencedPrompt(
    run,
    {
      request_key: prompt.requestKey,
      stage: "provider_asked",
      kind: "permission",
      aspects: [
        classifyClaudeTool(tool, record(prompt.params.rawInput) ?? {}, { cwd }),
      ],
      tool_name: tool,
      tool_call_id: prompt.requestKey,
      arguments_preview: redactSecrets(prompt.summary),
    },
    signal,
  );
}

async function answerUnfencedPrompt(
  run: UnfencedApproval,
  input: Omit<Input, "api_token" | "conversation_id" | "run_id">,
  signal: AbortSignal,
): Promise<EdgeJson> {
  const verdict = await run.decide(input);
  if ("answer" in verdict && verdict.answer) return verdict.answer as EdgeJson;
  if (verdict.outcome === "ask" && "card_id" in verdict && verdict.card_id) {
    const ready = await run.wait(verdict.card_id, signal);
    return (ready as EdgeJson) ?? { type: "cancel" };
  }
  return verdict.outcome === "allow"
    ? { type: "allow" }
    : {
        type: "deny",
        ...("message" in verdict && verdict.message
          ? { message: verdict.message }
          : {}),
      };
}

export function registeredUnfencedApproval(conversationId: string) {
  return unfencedRuns.get(conversationId);
}

export async function registerUnfencedApproval(
  sync: SyncService,
  input: Omit<
    RegisterArgs,
    "api_token" | "conversation_id" | "parent_conversation_id"
  > & {
    conversation_id?: string;
    parent_conversation_id?: string;
  },
) {
  const result = await sync.getClient().mutation(
    registerRun,
    {
      ...input,
      api_token: sync.getApiToken() ?? "",
      conversation_id: input.conversation_id as RegisterArgs["conversation_id"],
      parent_conversation_id:
        input.parent_conversation_id as RegisterArgs["parent_conversation_id"],
    },
    { skipQueue: true },
  );
  if (result.status !== "registered") throw new Error(result.message);
  const address = {
    conversation_id: result.conversation_id,
    run_id: result.run_id,
  };

  const registration: UnfencedApproval = {
    ...address,
    channel: input.channel,
    decide: (args: Omit<Input, "api_token" | "conversation_id" | "run_id">) =>
      callDecision(sync, {
        ...args,
        ...address,
        api_token: sync.getApiToken() ?? "",
      }),
    async wait(cardId: string, signal: AbortSignal) {
      while (!signal.aborted) {
        try {
          const rows = await sync.getClient().query(settledForRuns, {
            api_token: sync.getApiToken() ?? "",
            runs: [address],
          });
          const card = rows.find(({ _id }) => _id === cardId);
          if (!card)
            return { type: "deny", message: approvalLookupFailure } as const;
          if (card.status !== "pending")
            return card.answer ?? ({ type: "cancel" } as const);
        } catch {
          if (signal.aborted) break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      }
    },
    async end() {
      const ended = await sync.getClient().mutation(
        endRun,
        {
          ...address,
          api_token: sync.getApiToken() ?? "",
        },
        { skipQueue: true },
      );
      if (unfencedRuns.get(address.conversation_id) === registration)
        unfencedRuns.delete(address.conversation_id);
      return ended;
    },
  };
  unfencedRuns.set(address.conversation_id, registration);
  return registration;
}

export async function unfencedClaudeHook(
  run: UnfencedApproval,
  hook: Record<string, unknown>,
  workspace: ApprovalWorkspace,
  signal: AbortSignal,
) {
  const event = hook.hook_event_name;
  if (event === "SessionEnd") {
    await run.end();
    return {};
  }

  const isElicitation = event === "Elicitation";
  if (!isElicitation && event !== "PreToolUse" && event !== "PermissionRequest")
    return {};
  const tool =
    typeof hook.tool_name === "string" ? hook.tool_name : "Elicitation";
  const payload = record(hook.tool_input) ?? {};
  const aspect = isElicitation
    ? {
        permission: "question",
        class: "question" as const,
        patterns: [],
        always: [],
      }
    : tool === "Unclassified"
      ? {
          permission: "*",
          class: "unclassified" as const,
          patterns: [],
          always: [],
        }
      : classifyClaudeTool(tool, payload, workspace);
  if (aspect.class === "question" && event === "PreToolUse") return {};

  const summary = typeof hook.message === "string" ? hook.message : tool;
  const key = isElicitation
    ? typeof hook.elicitation_id === "string"
      ? `claude-elicitation:${hook.session_id}:${hook.elicitation_id}`
      : ""
    : typeof hook.tool_use_id === "string"
      ? hook.tool_use_id
      : "";
  const question = isElicitation
    ? questionFor({
        promptId: key,
        requestKey: key,
        method: "mcpServer/elicitation/request",
        params: {
          mode: hook.mode,
          requestedSchema: hook.requested_schema,
          url: hook.url,
        },
        filePaths: [],
        summary,
      })
    : claudeCardQuestion(tool, payload, summary);
  const kind =
    question?.type === "url"
      ? "question_escalation"
      : question
        ? "question_routine"
        : "permission";
  const decision = await run.decide({
    request_key: key,
    stage: event === "PreToolUse" ? "pre_check" : "provider_asked",
    kind,
    aspects: [aspect],
    tool_name: tool,
    tool_call_id: key,
    arguments_preview: redactSecrets(summary),
    question,
  });

  if (event === "PreToolUse") {
    if (decision.outcome === "defer") return {};
    return {
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: decision.outcome,
        ...("message" in decision && {
          permissionDecisionReason: decision.message,
        }),
      },
    };
  }
  const answer =
    "answer" in decision && decision.answer
      ? decision.answer
      : decision.outcome === "allow"
        ? { type: "allow" as const }
        : decision.outcome === "ask" &&
            "card_id" in decision &&
            decision.card_id
          ? await run.wait(decision.card_id, signal)
          : {
              type: "deny" as const,
              message: "message" in decision ? decision.message : undefined,
            };
  if (!answer) return { retry: true };
  if (isElicitation) {
    return {
      hookSpecificOutput: {
        hookEventName: "Elicitation",
        ...(answer.type === "elicitation"
          ? { action: answer.action, content: answer.content }
          : { action: answer.type === "cancel" ? "cancel" : "decline" }),
      },
    };
  }
  if (answer.type === "answers" && question?.questions?.length) {
    const answers = Object.fromEntries(
      question.questions.map((field) => [
        field.label,
        (answer.answers[field.id] ?? []).join(", "),
      ]),
    );
    return {
      hookSpecificOutput: {
        hookEventName: event,
        decision: { behavior: "allow", updatedInput: { ...payload, answers } },
      },
    };
  }
  const allow =
    answer.type === "allow" ||
    (tool === "ExitPlanMode" &&
      answer.type === "option" &&
      answer.option_id === "approve");
  return {
    hookSpecificOutput: {
      hookEventName: event,
      decision: allow
        ? { behavior: "allow" }
        : {
            behavior: "deny",
            message: answer.type === "deny" ? answer.message : undefined,
          },
    },
  };
}
