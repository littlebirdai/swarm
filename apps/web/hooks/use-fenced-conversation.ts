import { useInboxStore } from "../store/inboxStore";

export type ConversationProtocol = "fenced" | "unfenced" | "unknown";

export function conversationProtocol(
  conversations: Record<string, { execution_protocol_state?: unknown }>,
  conversationId: string | undefined,
): ConversationProtocol {
  if (conversationId === undefined) return "unfenced";
  const state = conversations[conversationId]?.execution_protocol_state;
  if (state === undefined) return "unknown";
  return state === "fenced" ? "fenced" : "unfenced";
}

export function useConversationProtocol(conversationId: string | undefined) {
  return useInboxStore((s) =>
    conversationProtocol(s.conversations, conversationId),
  );
}

export function useFencedConversation(conversationId: string | undefined) {
  return useConversationProtocol(conversationId) === "fenced";
}

export function useFencedAsk(
  conversationId: string | undefined,
  input: { fencedTurnId?: string },
  result: unknown,
) {
  const protocol = useConversationProtocol(conversationId);
  return (
    !!input.fencedTurnId ||
    protocol === "fenced" ||
    (protocol === "unknown" && !result)
  );
}
