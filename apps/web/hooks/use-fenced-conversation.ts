import { useInboxStore } from "../store/inboxStore";
import { findToolCallPromptAddress } from "../store/fenced-prompt-answer";
import { conversationProtocol } from "../lib/conversation-protocol";
import { useFencedPromptRows } from "./use-sync-fenced-prompt-addresses";

export function useConversationProtocol(conversationId: string | undefined) {
  return useInboxStore((s) =>
    conversationProtocol(s.conversations, conversationId),
  );
}

export function useFencedConversation(conversationId: string | undefined) {
  return useConversationProtocol(conversationId) === "fenced";
}

export function useFencedAsk({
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
  const protocol = useConversationProtocol(conversationId);
  const addressed = !!findToolCallPromptAddress(
    useFencedPromptRows(conversationId),
    tool.id,
  );
  return (
    !!parsedInput.fencedTurnId ||
    protocol === "fenced" ||
    (!result && (protocol === "unknown" || addressed))
  );
}
