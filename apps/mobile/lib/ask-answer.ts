import {
  type AskAnswerRoute,
  fencedAskAnswer,
} from "@codecast/web/lib/ask-answer-route";
import {
  type FencedPromptAddress,
  type FencedPromptAnswerActions,
  submitFencedPromptAnswer,
} from "@codecast/web/store/fenced-prompt-answer";

export type MobileAskStore = FencedPromptAnswerActions & {
  fencedPromptAddresses: Record<string, FencedPromptAddress>;
  addOptimisticMessage: (conversationId: string, content: string) => string;
  sendMessageWhenReady: (
    conversationId: string,
    content: string,
    attachments: undefined,
    clientId: string,
  ) => unknown;
};

export type MobileAskPick = {
  conversationId: string;
  questions: readonly { id?: string }[];
  picks: Readonly<Record<number, string>>;
  pollKey: string;
  label: string;
};

export function pickMobileAsk(
  store: MobileAskStore,
  route: AskAnswerRoute,
  pick: MobileAskPick,
): "sent" | "pending" | "refused" {
  if (route.kind === "fenced") {
    if (!route.answerable) return "refused";
    const answer = fencedAskAnswer(route.address, pick.questions, pick.picks);
    if (!answer) return "pending";
    return submitFencedPromptAnswer(store, route.address, answer)
      ? "sent"
      : "refused";
  }
  if (route.kind !== "steer") return "refused";
  const content = JSON.stringify({
    __cc_poll: true,
    keys: [pick.pollKey],
    display: pick.label,
  });
  const clientId = store.addOptimisticMessage(pick.conversationId, content);
  store.sendMessageWhenReady(pick.conversationId, content, undefined, clientId);
  return "sent";
}
