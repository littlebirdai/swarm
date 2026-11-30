import {
  type FencedPromptAddress,
  findFencedPromptAddress,
  findToolCallPromptAddress,
} from "../store/fenced-prompt-answer";
import type { ConversationProtocol } from "./conversation-protocol";

export type AskAnswerRoute =
  | { kind: "fenced"; address: FencedPromptAddress; answerable: boolean }
  | { kind: "steer" }
  | { kind: "wait" };

export function askAnswerRoute({
  protocol,
  ready,
  rows,
  toolCallId,
  fencedTurnId,
}: {
  protocol: ConversationProtocol;
  ready: boolean;
  rows: readonly FencedPromptAddress[];
  toolCallId: string;
  fencedTurnId?: string;
}): AskAnswerRoute {
  const address = fencedTurnId
    ? findFencedPromptAddress(rows, toolCallId, fencedTurnId, "question")
    : findToolCallPromptAddress(rows, toolCallId);
  if (address)
    return {
      kind: "fenced",
      address,
      answerable:
        !address.submitted &&
        !address.accepted &&
        !address.feedAbsent &&
        address.answerer?.can_answer !== false &&
        !address.questions.some(({ is_secret }) => is_secret),
    };
  if (fencedTurnId || protocol !== "unfenced" || !ready)
    return { kind: "wait" };
  return { kind: "steer" };
}

export function fencedAskAnswer(
  address: FencedPromptAddress,
  questions: readonly { id?: string }[],
  picks: Readonly<Record<number, string>>,
): { answers: Record<string, { answers: string[] }> } | undefined {
  if (address.questions.length !== questions.length) return;
  const answers: Record<string, { answers: string[] }> = {};
  for (const [index, question] of questions.entries()) {
    const id = question.id ?? address.questions[index]?.id;
    const label = picks[index];
    if (!id || label === undefined) return;
    answers[id] = { answers: [label] };
  }
  return { answers };
}
