import { askAnswerRoute } from "../lib/ask-answer-route";
import { findToolCallPromptAddress } from "../store/fenced-prompt-answer";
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

export function useToolAskRoute({
  tool,
  conversationId,
  parsedInput,
  result,
}: {
  tool: { id: string };
  conversationId?: string;
  parsedInput: { fencedTurnId?: string };
  result?: unknown;
}) {
  return useAskAnswerRoute({
    conversationId,
    toolCallId: tool.id,
    fencedTurnId: parsedInput.fencedTurnId,
    open: !result,
  }).route;
}

export function usePlanApprovalRoute(
  conversationId: string | undefined,
  toolCallId: string,
  open: boolean,
): "fenced" | "steer" | "wait" {
  const protocol = useConversationProtocol(conversationId);
  const { ready, rows } = useFencedPromptAddresses(conversationId, open);
  if (
    protocol === "fenced" ||
    findToolCallPromptAddress(rows, toolCallId, "permission")
  )
    return "fenced";
  return protocol === "unfenced" && ready ? "steer" : "wait";
}
