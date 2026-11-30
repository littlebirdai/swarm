import type { AskAnswerRoute } from "@codecast/web/lib/ask-answer-route";

export type MobileAskStore = {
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
  pollKey: string;
  label: string;
};

export function pickMobileAsk(
  store: MobileAskStore,
  route: AskAnswerRoute,
  pick: MobileAskPick,
): "sent" | "refused" {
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
