import { askAnswerRoute } from "../lib/ask-answer-route";
import { useConversationProtocol } from "./use-fenced-conversation";
import { useFencedPromptAddresses } from "./use-sync-fenced-prompt-addresses";

export function useAskAnswerRoute({
  conversationId,
  toolCallId,
  fencedTurnId,
  open,
}: {
  conversationId?: string;
  toolCallId: string;
  fencedTurnId?: string;
  open: boolean;
}) {
  const protocol = useConversationProtocol(conversationId);
  const { ready, rows } = useFencedPromptAddresses(conversationId, open);
  const route = askAnswerRoute({
    protocol,
    ready,
    rows,
    toolCallId,
    fencedTurnId,
  });
  return { protocol, ready, route };
}
