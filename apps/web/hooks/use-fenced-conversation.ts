import { useInboxStore } from "../store/inboxStore";

export function useFencedConversation(conversationId: string | undefined) {
  return useInboxStore(
    (s) =>
      conversationId !== undefined &&
      s.conversations[conversationId]?.execution_protocol_state === "fenced",
  );
}
