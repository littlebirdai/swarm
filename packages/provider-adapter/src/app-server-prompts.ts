import { parsePromptAnswer } from "@codecast/edge-contract";
import type { EdgeJson } from "@codecast/edge-contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { diagnostic, type DurablePayload } from "./provider-events";
import { QuestionAnswers, Prompt } from "./app-server-schema";

export function describePrompt(
  wire: typeof Prompt.Type,
  key: string,
): DurablePayload[] {
  const question = wire.method === "item/tool/requestUserInput";
  const elicitation =
    wire.method === "mcpServer/elicitation/request" &&
    wire.params._meta?.codex_approval_kind !== "mcp_tool_call";
  const { itemId } = wire.params;
  const summary = diagnostic(
    question
      ? wire.params.questions.map(({ question }) => question).join(" ")
      : wire.method === "mcpServer/elicitation/request"
        ? wire.params.message
        : (wire.params.reason ??
          (wire.method === "item/commandExecution/requestApproval"
            ? wire.params.command
            : undefined)),
  );
  const events: DurablePayload[] = [
    {
      kind: "prompt.opened",
      body: {
        prompt_id: key,
        kind: question || elicitation ? "question" : "permission",
        ...(itemId?.trim() && itemId.length <= 256
          ? { tool_call_id: itemId }
          : {}),
        ...(summary ? { summary } : {}),
      },
    },
  ];
  if (question)
    events.push({
      kind: "context",
      body: {
        data: {
          prompt_id: key,
          questions: wire.params.questions.map((entry) => ({
            id: entry.id,
            question: diagnostic(entry.question),
            ...(entry.header ? { header: diagnostic(entry.header) } : {}),
            is_other: entry.isOther ?? false,
            is_secret: entry.isSecret ?? false,
            ...(entry.options
              ? {
                  options: entry.options.map(
                    ({ label, description }, index) => ({
                      id: `${entry.id}#${index}`,
                      label: diagnostic(label),
                      description: diagnostic(description),
                    }),
                  ),
                }
              : {}),
          })),
        },
      },
    });
  return events;
}

export const prepareAnswer = Effect.fn("app-server.prepare-answer")(function* (
  wire: typeof Prompt.Type,
  body: EdgeJson,
): Effect.fn.Return<{ result: object; publicAnswer: EdgeJson } | undefined> {
  const decoded = parsePromptAnswer(body);
  if (!decoded.ok) return;
  const entry = decoded.value;
  const { type } = entry;
  if (wire.method === "mcpServer/elicitation/request") {
    const isTool = wire.params._meta?.codex_approval_kind === "mcp_tool_call";
    if (
      (type === "allow" && isTool) ||
      (type === "elicitation" && entry.action === "accept")
    ) {
      return {
        result: {
          action: "accept",
          content:
            type === "elicitation" && !isTool ? (entry.content ?? {}) : {},
          _meta: null,
        },
        publicAnswer: body,
      };
    }
    if (
      type === "deny" ||
      type === "cancel" ||
      (type === "elicitation" &&
        (entry.action === "decline" || entry.action === "cancel"))
    ) {
      return {
        result: {
          action:
            type === "cancel" ||
            (type === "elicitation" && entry.action === "cancel")
              ? "cancel"
              : "decline",
        },
        publicAnswer: body,
      };
    }
    return;
  }
  if (wire.method === "item/tool/requestUserInput") {
    if (type === "deny" || type === "cancel") {
      return {
        result: { answers: {} },
        publicAnswer: body,
      };
    }
    if (type === "option") {
      for (const question of wire.params.questions) {
        const option = question.options?.find(
          (_, index) => `${question.id}#${index}` === entry.option_id,
        );
        if (option && !question.isSecret) {
          return {
            result: { answers: { [question.id]: { answers: [option.label] } } },
            publicAnswer: body,
          };
        }
      }
      return;
    }
    if (type !== "answers") return;
    const payload = {
      answers: Object.fromEntries(
        Object.entries(entry.answers).map(([key, value]) => [
          key,
          { answers: value },
        ]),
      ),
    };
    const parsed = yield* Effect.result(
      Schema.decodeUnknownEffect(QuestionAnswers)(payload, {
        onExcessProperty: "error",
      }),
    );
    if (parsed._tag === "Failure") return;
    const questions = new Map(
      wire.params.questions.map((question) => [question.id, question]),
    );
    const entries = Object.entries(parsed.success.answers);
    if (!entries.every(([id]) => questions.has(id))) return;
    return {
      result: parsed.success,
      publicAnswer: {
        type: "answers",
        answers: Object.fromEntries(
          entries.map(([id, { answers }]) => [
            id,
            questions.get(id)?.isSecret
              ? answers.map(() => "[redacted]")
              : [...answers],
          ]),
        ),
      },
    };
  }
  if (type !== "allow" && type !== "deny" && type !== "cancel") return;
  if (wire.method === "item/permissions/requestApproval")
    return {
      result: {
        permissions: type === "allow" ? wire.params.permissions : {},
        scope: "turn",
      },
      publicAnswer: body,
    };
  const offered =
    wire.method === "item/commandExecution/requestApproval"
      ? wire.params.availableDecisions
      : undefined;
  const decision =
    type === "allow"
      ? "accept"
      : type === "cancel" && (!offered || offered.includes("cancel"))
        ? "cancel"
        : "decline";
  if (offered && !offered.includes(decision)) return;
  return { result: { decision }, publicAnswer: body };
});

export function decodeAppServerPrompt(method: string, params: object) {
  return Schema.decodeUnknownOption(Prompt)({ method, params });
}

export async function appServerWireAnswer(
  method: string,
  params: object,
  answer: EdgeJson,
) {
  const prompt = decodeAppServerPrompt(method, params);
  if (prompt._tag === "None") return;
  const prepared = await Effect.runPromise(prepareAnswer(prompt.value, answer));
  return prepared?.result;
}
