import { useInboxStore } from "@codecast/client-store/inbox-store";
import { conversationProtocol } from "./conversation-protocol";

export function useConversationProtocol(conversationId: string | undefined) {
  return useInboxStore((s) =>
    conversationProtocol(s.conversations, conversationId),
  );
}

export function useFencedConversation(conversationId: string | undefined) {
  return useConversationProtocol(conversationId) === "fenced";
}
