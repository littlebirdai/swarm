export type ConversationProtocol = "fenced" | "unfenced" | "unknown";

type ProtocolRow = {
  execution_protocol_state?: unknown;
  access_level?: unknown;
};

export function conversationProtocol(
  conversations: Record<string, ProtocolRow | undefined>,
  conversationId: string | undefined,
): ConversationProtocol {
  if (conversationId === undefined) return "unfenced";
  const row = conversations[conversationId];
  const state = row?.execution_protocol_state;
  if (state === "fenced") return "fenced";
  if (state !== undefined || row?.access_level !== undefined) return "unfenced";
  return "unknown";
}
