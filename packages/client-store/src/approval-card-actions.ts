import type { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionArgs } from "convex/server";
import type { InboxStoreState } from "./inbox-store";
import { action, sync } from "./mutative-middleware";

export type ApprovalCardAnswer = FunctionArgs<
  typeof api.approvalDecisions.answer
>["answer"];
export type ApprovalAnswerer = { can_answer: boolean; name: string };

export type ApprovalCard = {
  _id: string;
  conversation_id: string;
  kind: "permission" | "question_routine" | "question_escalation";
  tool_call_id?: string;
  answerer?: ApprovalAnswerer;
  question?: {
    type: "input" | "plan" | "form" | "url";
    summary: string;
    schema?: Record<string, unknown>;
    url?: string;
    questions?: Array<{
      id: string;
      label: string;
      multiple?: boolean;
      allow_text?: boolean;
      options?: Array<{ id: string; label: string }>;
    }>;
  };
  status: string;
  answer_pending?: boolean;
  prompt_digest: string;
};

export function promptAnswererLabel(answerer: ApprovalAnswerer | undefined) {
  return answerer
    ? `Answers · ${answerer.can_answer ? "You" : answerer.name}`
    : undefined;
}

export function findQuestionCard(
  rows: readonly ApprovalCard[],
  toolCallId: string,
) {
  return rows.find(
    (row) => row.kind !== "permission" && row.tool_call_id === toolCallId,
  );
}

export interface ApprovalCardActions {
  answerApprovalCard(
    cardId: string,
    answer: ApprovalCardAnswer,
    remember: boolean,
    promptDigest: string,
  ): void;
  finishApprovalCard(cardId: string, settled: boolean): void;
}

type Draft = Pick<
  InboxStoreState,
  "pendingPermissions" | "questionResolutions" | "sessions"
>;

export const approvalCardActions: ApprovalCardActions = {
  answerApprovalCard: action(function (this: Draft, cardId: string) {
    const card = this.pendingPermissions[cardId] as ApprovalCard | undefined;
    if (card) card.answer_pending = true;
  }),
  finishApprovalCard: sync(function (
    this: Draft,
    cardId: string,
    settled: boolean,
  ) {
    const card = this.pendingPermissions[cardId] as ApprovalCard | undefined;
    if (!card) return;
    if (!settled) {
      delete card.answer_pending;
      return;
    }
    delete this.pendingPermissions[cardId];
    const conversationId = card.conversation_id;
    const hasPending = Object.values(this.pendingPermissions).some(
      (row: any) =>
        row.conversation_id === conversationId && row.status === "pending",
    );
    if (!hasPending) {
      this.questionResolutions[conversationId] = {
        at: Date.now(),
        message_count: this.sessions[conversationId]?.message_count ?? 0,
      };
    }
  }),
};

export function submitApprovalAnswer(
  store: ApprovalCardActions & Pick<InboxStoreState, "pendingPermissions">,
  cardId: string,
  answer: ApprovalCardAnswer,
  remember = false,
) {
  const current = store.pendingPermissions[cardId] as ApprovalCard | undefined;
  if (
    !current?.prompt_digest ||
    current.status !== "pending" ||
    current.answer_pending ||
    current.answerer?.can_answer === false
  )
    return false;
  store.answerApprovalCard(cardId, answer, remember, current.prompt_digest);
  return true;
}
