import { askAnswerRoute } from "../lib/ask-answer-route";
import { useConversationProtocol } from "./use-fenced-conversation";
import { usePendingPermissions } from "./useSyncPendingPermissions";

export function useAskAnswerRoute({
  conversationId,
  toolCallId,
  open,
}: {
  conversationId?: string;
  toolCallId: string;
  fencedTurnId?: string;
  open: boolean;
}) {
  const protocol = useConversationProtocol(conversationId);
  const rows = usePendingPermissions(conversationId, open);
  return {
    protocol,
    ready: rows !== undefined,
    route: askAnswerRoute({ rows: rows ?? [], toolCallId }),
  };
}
