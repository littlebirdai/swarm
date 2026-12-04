import { askAnswerRoute } from "@codecast/client-models/ask-answer-route";
import { useConversationProtocol } from "@codecast/client-models/use-fenced-conversation";
import { usePendingPermissions } from "./use-sync-pending-permissions";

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
