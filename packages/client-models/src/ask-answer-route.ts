import {
  findQuestionCard,
  type ApprovalCard,
} from "@codecast/client-store/approval-card-actions";

export type AskAnswerRoute =
  | { kind: "card"; card: ApprovalCard; answerable: boolean }
  | { kind: "wait" };

export function askAnswerRoute({
  rows,
  toolCallId,
}: {
  rows: readonly ApprovalCard[];
  toolCallId: string;
}): AskAnswerRoute {
  const card = findQuestionCard(rows, toolCallId);
  if (!card) return { kind: "wait" };
  return {
    kind: "card",
    card,
    answerable: !card.answer_pending && card.answerer?.can_answer !== false,
  };
}
