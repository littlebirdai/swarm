import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useSessionEscape } from "../../hooks/useSessionComposerControls";
import { askSideQuestion } from "../../lib/sideAnswers";
import { animatedHideSession } from "../../store/undoActions";
import { newProjectHref, newProjectStartedBy } from "../../store/inboxStore";
import { useRoleRecipient } from "../ComposeRolePicker";

export interface ConversationSendHandlersInput {
  conversationId: string | undefined;
  conversationActive: boolean;
  isOwner: boolean;
  effectiveIsOwner: boolean;
  convexConvId: Id<"conversations"> | undefined;
  scrollToBottomFnRef: RefObject<() => void>;
  setUserScrolled: (v: boolean) => void;
  addOptimisticMsg: (convId: string, content: string) => string;
  sendInlineMessage: (
    convId: string,
    content: string,
    imageIds?: string[],
    clientId?: string,
  ) => void;
}

export function useConversationSendHandlers({
  conversationId,
  conversationActive,
  isOwner,
  effectiveIsOwner,
  convexConvId,
  scrollToBottomFnRef,
  setUserScrolled,
  addOptimisticMsg,
  sendInlineMessage,
}: ConversationSendHandlersInput) {
  const router = useRouter();
  const followTail = useCallback(() => {
    setUserScrolled(false);
    requestAnimationFrame(() => scrollToBottomFnRef.current());
  }, [setUserScrolled, scrollToBottomFnRef]);

  const handleSendInlineMessage = useCallback(
    async (content: string) => {
      if (!conversationId) return;
      const clientId = addOptimisticMsg(conversationId, content);
      followTail();
      sendInlineMessage(conversationId, content, undefined, clientId);
    },
    [conversationId, sendInlineMessage, addOptimisticMsg, followTail],
  );

  const sendEscape = useSessionEscape(convexConvId, {
    active: conversationActive,
    isOwner: effectiveIsOwner,
  });
  const handleSendEscape = useCallback(() => {
    if (!sendEscape()) return;
    followTail();
  }, [sendEscape, followTail]);

  const handleMessageSent = useCallback(() => {
    const projectKey = conversationId
      ? newProjectStartedBy(conversationId)
      : null;
    if (projectKey) router.push(newProjectHref(projectKey));
    followTail();
  }, [followTail, conversationId, router]);

  const sendAndStashFallback = useMemo(
    () =>
      isOwner && conversationId
        ? () => animatedHideSession(conversationId, "stash")
        : undefined,
    [isOwner, conversationId],
  );

  const [askOpen, setAskOpen] = useState(false);
  const askInputRef = useRef<HTMLTextAreaElement | null>(null);
  const openAskPanel = useCallback((focus = true) => {
    setAskOpen(true);
    if (focus) setTimeout(() => askInputRef.current?.focus(), 0);
  }, []);
  const closeAskPanel = useCallback(() => setAskOpen(false), []);
  const askConversationId = conversationId ?? "";
  const handleSideQuestion = useCallback(
    (question: string) => {
      openAskPanel(!question);
      return question ? askSideQuestion(askConversationId, question) : null;
    },
    [askConversationId, openAskPanel],
  );

  const roleSend = useRoleRecipient();
  const { wakeRole, setRecipient } = roleSend;
  const sendToRole = useCallback(
    async (text: string, images?: Parameters<typeof wakeRole>[1]) => {
      const r = await wakeRole(text, images);
      if (!r) return;
      setRecipient(null);
      toast.success(`Sent to ${r.name} · ${r.title}`, {
        action: {
          label: "Open",
          onClick: () => router.push(`/org/${r.role.short_id}`),
        },
      });
    },
    [wakeRole, setRecipient, router],
  );

  return {
    handleSendInlineMessage,
    handleSendEscape,
    handleMessageSent,
    sendAndStashFallback,
    askOpen,
    askInputRef,
    openAskPanel,
    closeAskPanel,
    handleSideQuestion,
    roleRecipient: roleSend.recipient,
    setRoleRecipient: setRecipient,
    sendToRole,
  };
}
