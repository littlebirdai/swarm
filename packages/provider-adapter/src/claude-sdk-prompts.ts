import {
  parsePromptAnswer,
  type EdgeJson,
  type PromptOpened,
} from "@codecast/edge-contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Questions, type Prompt } from "./claude-sdk-schema";
import { diagnostic, type DurablePayload } from "./provider-events";

export function approvalPrompt(
  wire: typeof Prompt.Type,
  promptId: string,
  sessionId: string,
) {
  const { request } = wire;
  if (request.subtype === "elicitation") {
    return {
      promptId,
      requestKey: `claude-elicitation:${sessionId}:${wire.request_id}`,
      method: "elicitation",
      params: {
        mode: request.mode,
        requestedSchema: request.requested_schema,
        url: request.url,
      },
      filePaths: [],
      summary: request.message,
    };
  }
  return {
    promptId,
    requestKey: request.tool_use_id,
    method: request.tool_name,
    params: { ...request.input, itemId: request.tool_use_id },
    filePaths: [],
    summary: request.description ?? request.tool_name,
  };
}

export const describePrompt = Effect.fn("claude-sdk.describe-prompt")(
  function* (wire: typeof Prompt.Type, promptId: string) {
    const { request } = wire;
    if (request.subtype === "elicitation") {
      const events: DurablePayload[] = [
        {
          kind: "prompt.opened",
          body: {
            prompt_id: promptId,
            kind: "question",
            summary: diagnostic(request.message),
            tool_call_id: wire.request_id,
            tool_name: "Elicitation",
          },
        },
      ];
      return { events, questions: undefined, offered: [] };
    }
    const question = request.tool_name === "AskUserQuestion";
    const plan = request.tool_name === "ExitPlanMode";
    const decoded = question
      ? yield* Effect.result(
          Schema.decodeUnknownEffect(Questions)(request.input),
        )
      : undefined;
    if (decoded?._tag === "Failure") return;
    const questions = decoded?.success.questions;
    if (
      questions &&
      new Set(questions.map((entry) => entry.question)).size !==
        questions.length
    )
      return;
    const first = questions?.[0];
    let offered: NonNullable<PromptOpened["options"]> = [];
    if (!questions) {
      offered = [
        { id: "allow", label: "Allow", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ];
    } else if (questions.length === 1 && first && !first.multiSelect) {
      offered = first.options.slice(0, 16).map(({ label }, index) => ({
        id: String(index),
        label: diagnostic(label).slice(0, 128) || `Option ${index + 1}`,
      }));
    }
    const summary = diagnostic(
      questions?.map((entry) => entry.question).join(" ") ??
        request.description ??
        request.tool_name,
    );
    const events: DurablePayload[] = [
      {
        kind: "prompt.opened",
        body: {
          prompt_id: promptId,
          kind: question || plan ? "question" : "permission",
          ...(summary ? { summary } : {}),
          ...(offered.length ? { options: offered } : {}),
          tool_call_id: request.tool_use_id,
          tool_name: diagnostic(request.tool_name).slice(0, 128) || "Tool",
        },
      },
    ];
    if (questions)
      events.push({
        kind: "context",
        body: {
          data: {
            prompt_id: promptId,
            questions: questions.map((entry, index) => ({
              id: String(index),
              question: diagnostic(entry.question),
              header: diagnostic(entry.header),
              is_secret: false,
              multi_select: entry.multiSelect ?? false,
              options: entry.options
                .slice(0, 16)
                .map(({ label, description }, option) => ({
                  id: String(option),
                  label: diagnostic(label),
                  description: diagnostic(description),
                })),
            })),
          },
        },
      });
    return { events, questions, offered };
  },
);

export type PromptDetails = NonNullable<
  Effect.Success<ReturnType<typeof describePrompt>>
>;

export function reply(requestId: string, response: object) {
  return {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  };
}

export const prepareAnswer = Effect.fn("claude-sdk.prepare-answer")(function* (
  wire: typeof Prompt.Type,
  details: PromptDetails,
  body: EdgeJson,
): Effect.fn.Return<{ response: object; publicAnswer: EdgeJson } | undefined> {
  const decoded = parsePromptAnswer(body);
  if (!decoded.ok) return;
  const entry = decoded.value;
  if (wire.request.subtype === "elicitation") {
    if (entry.type === "deny" || entry.type === "cancel")
      return {
        response: { action: entry.type === "cancel" ? "cancel" : "decline" },
        publicAnswer: body,
      };
    if (entry.type !== "elicitation") return;
    return {
      response: { action: entry.action, content: entry.content },
      publicAnswer: { type: "elicitation", action: entry.action },
    };
  }
  const { input, tool_use_id: toolUseID } = wire.request;
  if (entry.type === "deny" || entry.type === "cancel")
    return {
      response: {
        behavior: "deny",
        message:
          (entry.type === "deny" ? entry.message : undefined) ??
          "The user denied the request.",
        toolUseID,
      },
      publicAnswer: body,
    };
  if (
    entry.type === "allow" ||
    (wire.request.tool_name === "ExitPlanMode" &&
      entry.type === "option" &&
      entry.option_id === "approve")
  )
    return {
      response: { behavior: "allow", updatedInput: input, toolUseID },
      publicAnswer: body,
    };
  if (entry.type === "option" && typeof entry.option_id === "string") {
    const question =
      details.questions?.length === 1 ? details.questions[0] : undefined;
    const index = /^0#(\d+)$/.exec(entry.option_id)?.[1];
    if (!question || index === undefined) return;
    const option = question.options[Number(index)];
    if (!option) return;
    return {
      response: {
        behavior: "allow",
        updatedInput: {
          ...input,
          answers: { [question.question]: option.label },
        },
        toolUseID,
      },
      publicAnswer: body,
    };
  }
  if (entry.type === "answers" && details.questions) {
    const mapped = entry.answers;
    if (!mapped || typeof mapped !== "object" || Array.isArray(mapped)) return;
    const selected = [];
    for (const [index, question] of details.questions.entries()) {
      const values = mapped[String(index)];
      if (
        !Array.isArray(values) ||
        !values.length ||
        !values.every((value) => typeof value === "string") ||
        (!question.multiSelect && values.length !== 1)
      )
        return;
      selected.push([question.question, values.join(", ")]);
    }
    return {
      response: {
        behavior: "allow",
        updatedInput: { ...input, answers: Object.fromEntries(selected) },
        toolUseID,
      },
      publicAnswer: {
        type: "answers",
        answers: Object.fromEntries(
          Object.entries(entry.answers).map(([id, values]) => [
            id,
            values.map(diagnostic),
          ]),
        ),
      },
    };
  }
});
