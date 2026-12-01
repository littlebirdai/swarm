import { promptDigest } from "@codecast/edge-contract";
import type { Doc } from "../_generated/dataModel";

export type DigestedCard = Pick<
  Doc<"pending_permissions">,
  | "request_key"
  | "fenced_prompt_id"
  | "fenced_prompt_turn_id"
  | "kind"
  | "question"
  | "tool_name"
  | "tool_call_id"
  | "arguments_preview"
  | "aspects"
  | "intent"
  | "removals"
  | "subagent_type"
>;

export function approvalCardPromptDigest(card: DigestedCard): string {
  const question = card.question;
  return promptDigest({
    prompt_id: card.fenced_prompt_id ?? card.request_key ?? "",
    turn_id: card.fenced_prompt_turn_id,
    kind: card.kind ?? "permission",
    summary: question?.summary,
    question_type: question?.type,
    url: question?.url,
    schema: question?.schema,
    questions: question?.questions,
    tool: {
      name: card.tool_name,
      call_id: card.tool_call_id,
      command: card.arguments_preview,
      aspects: (card.aspects ?? []).map(({ permission, patterns, always }) => ({
        permission,
        patterns,
        always,
      })),
    },
    context: {
      intent: card.intent,
      subagent_type: card.subagent_type,
      removals: card.removals,
    },
  });
}
