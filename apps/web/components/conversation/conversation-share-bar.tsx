import { useCallback, useState } from "react";
import { useMutation } from "convex/react";
import { Forward } from "lucide-react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { openForwardToChat } from "../../lib/forwardToChat";
import { copyToClipboard, shareOrigin } from "../../lib/utils";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { Button } from "../ui/button";
import type { Message } from "./types";

export interface ConversationShareBarProps {
  open: boolean;
  selectedMessageIds: Set<string>;
  messages: readonly Message[];
  conversationTitle?: string;
  chatOn: boolean;
  onClose: () => void;
}

export function ConversationShareBar({
  open,
  selectedMessageIds,
  messages,
  conversationTitle,
  chatOn,
  onClose,
}: ConversationShareBarProps) {
  const [isCreatingShareLink, setIsCreatingShareLink] = useState(false);
  const [shareIncludeConversation, setShareIncludeConversation] =
    useState(false);
  const generateShareLink = useMutation(api.messages.generateMessageShareLink);

  const handleCancelShareSelection = useCallback(() => {
    setShareIncludeConversation(false);
    onClose();
  }, [onClose]);

  const handleConfirmShare = useCallback(
    async (destination?: "chat") => {
      if (selectedMessageIds.size === 0) return;

      const sortedIds = Array.from(selectedMessageIds).sort((a, b) => {
        const msgA = messages.find((m) => m._id === a);
        const msgB = messages.find((m) => m._id === b);
        return (msgA?.timestamp || 0) - (msgB?.timestamp || 0);
      });
      const includeConversation = shareIncludeConversation || undefined;
      const forwardLabel = selectedMessageIds.size > 1 ? "messages" : "message";
      const forwardPreview = sortedIds
        .map((id) => messages.find((m) => m._id === id)?.content)
        .filter(Boolean)
        .join("\n\n");
      const copiedToast = shareIncludeConversation
        ? "Share link copied! The full conversation is now public via its link."
        : "Share link copied!";

      setIsCreatingShareLink(true);
      try {
        const token = await generateShareLink({
          message_id: sortedIds[0] as Id<"messages">,
          context_before: 0,
          context_after: 0,
          message_ids: sortedIds as Id<"messages">[],
          include_conversation_link: includeConversation,
        });

        const url = `${shareOrigin()}/share/message/${token}`;
        if (destination === "chat") {
          openForwardToChat({
            url,
            label: forwardLabel,
            previewTitle: conversationTitle,
            previewText: forwardPreview,
          });
        } else {
          await copyToClipboard(url);
          toast.success(copiedToast);
        }
        setShareIncludeConversation(false);
        setIsCreatingShareLink(false);
        onClose();
      } catch {
        setIsCreatingShareLink(false);
        toast.error("Failed to create share link");
      }
    },
    [
      selectedMessageIds,
      messages,
      generateShareLink,
      shareIncludeConversation,
      conversationTitle,
      onClose,
    ],
  );

  if (!open) return null;

  return (
    <div
      data-cc-share-bar
      className="absolute bottom-4 inset-x-4 mx-auto w-fit z-50 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 bg-sol-bg-alt border border-sol-border rounded-lg shadow-xl px-4 py-3"
    >
      <span className="text-sm text-sol-text-secondary">
        {selectedMessageIds.size} message
        {selectedMessageIds.size !== 1 ? "s" : ""} selected
      </span>
      <ConsequentialSwitch
        on={shareIncludeConversation}
        ledger={{
          name: "Link full conversation",
          subject: conversationTitle || "This conversation",
          figures: [],
          rows: [
            {
              k: "Shared page",
              v: "Links the whole conversation",
              tone: "warn",
            },
            {
              k: "Who reads it",
              v: "Anyone with the link",
              tone: "warn",
            },
            {
              k: "Selected",
              v: `${selectedMessageIds.size} message${selectedMessageIds.size !== 1 ? "s" : ""}`,
            },
          ],
          confirm: "Link full conversation",
          keep: "Not now",
        }}
        onTurnOn={() => setShareIncludeConversation(true)}
        onTurnOff={() => setShareIncludeConversation(false)}
        trigger={({ on, press, reviewing }) => (
          <label
            className="flex items-center gap-1.5 text-sm text-sol-text-secondary cursor-pointer select-none"
            title="Add a link to the full conversation on the shared page. This makes the conversation viewable by anyone with that link."
          >
            <input
              type="checkbox"
              checked={on}
              onChange={press}
              aria-haspopup="dialog"
              aria-expanded={reviewing}
              className="accent-[var(--sol-cyan)]"
            />
            Link full conversation
            {on && (
              <span className="text-xs text-sol-text-dim">
                (becomes public)
              </span>
            )}
          </label>
        )}
      />
      <button
        onClick={handleCancelShareSelection}
        className="px-3 py-1.5 text-sm text-sol-text-dim hover:text-sol-text-secondary transition-colors"
      >
        Cancel
      </button>
      {chatOn && (
        <button
          onClick={() => handleConfirmShare("chat")}
          disabled={selectedMessageIds.size === 0 || isCreatingShareLink}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-sol-bg hover:bg-sol-border text-sol-text-secondary rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Forward className="w-4 h-4" />
          Send to chat
        </button>
      )}
      <Button
        variant="cyan"
        size="sm"
        onClick={() => handleConfirmShare()}
        disabled={selectedMessageIds.size === 0 || isCreatingShareLink}
      >
        {isCreatingShareLink ? "Creating..." : "Copy share link"}
      </Button>
    </div>
  );
}
