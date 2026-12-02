import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { toast } from "sonner";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useEffortKeys } from "../../hooks/useEffortKeys";
import { usePaneShortcutAction, hasOpenModal } from "../../shortcuts";
import { keyScopeHasFocus } from "../../shortcuts/keyOwnership";
import { getShareTokenScope } from "../../lib/shareTokenScope";
import { useRecordConversationOpen } from "../../lib/accessLogOpen";
import { copyToClipboard, shareOrigin } from "../../lib/utils";
import { quoteSelectionIntoReply } from "../../lib/quoteSelection";
import { enterReviewNearCenter } from "../../lib/reviewNav";
import { FEED_DENSITY_CYCLE } from "../../lib/conversationDensity";
import { toggleSessionsLikeFirst } from "../../store/undoActions";
import type {
  ConversationData,
  ConversationDensity,
  MessageFeedDensity,
} from "./types";

export interface ConversationShortcutsInput {
  conversation: ConversationData | null | undefined;
  isOwner: boolean;
  effectiveIsOwner: boolean;
  hasAnyThinking: boolean;
  feedDensity: MessageFeedDensity;
  containerRef: RefObject<HTMLDivElement | null>;
  setDensity: (d: ConversationDensity) => void;
  setDiffExpanded: Dispatch<SetStateAction<boolean>>;
  setShowThinking: Dispatch<SetStateAction<boolean>>;
  openAskPanel: () => void;
  handleCycleMode: () => void;
}

export function useConversationShortcuts({
  conversation,
  isOwner,
  effectiveIsOwner,
  hasAnyThinking,
  feedDensity,
  containerRef,
  setDensity,
  setDiffExpanded,
  setShowThinking,
  openAskPanel,
  handleCycleMode,
}: ConversationShortcutsInput) {
  const conversationId = conversation?._id;
  const conversationTeamId = (conversation as any)?.team_id ?? null;
  useRecordConversationOpen(
    conversationId?.toString() ?? null,
    conversationTeamId,
  );

  const copyConversationLink = useCallback(() => {
    const token = getShareTokenScope(conversationId);
    const url = token
      ? `${shareOrigin()}/share/${token}`
      : `${shareOrigin()}/conversation/${conversationId}`;
    copyToClipboard(url)
      .then(() => toast.success("Link copied"))
      .catch(() => toast.error("Failed to copy"));
  }, [conversationId]);
  usePaneShortcutAction("conv.copyLink", copyConversationLink);

  usePaneShortcutAction(
    "conv.favorite",
    useCallback(() => {
      if (!conversationId || !isOwner) return;
      toggleSessionsLikeFirst([conversationId], "favorite");
    }, [conversationId, isOwner]),
  );

  usePaneShortcutAction(
    "conv.review",
    useCallback(() => {
      if (!conversationId) return;
      if (quoteSelectionIntoReply(conversationId)) return;
      enterReviewNearCenter();
    }, [conversationId]),
  );

  const gitBranch = conversation?.git_branch;
  usePaneShortcutAction(
    "conv.toggleDiff",
    useCallback(() => {
      if (!gitBranch) return;
      setDiffExpanded((s) => !s);
    }, [gitBranch, setDiffExpanded]),
  );

  usePaneShortcutAction(
    "conv.toggleThinking",
    useCallback(() => {
      if (!hasAnyThinking) return;
      setShowThinking((s) => !s);
    }, [hasAnyThinking, setShowThinking]),
  );

  useEffortKeys(conversationId, {
    blank: (conversation?.message_count ?? 0) === 0,
    enabled: isOwner,
    focusOnly: false,
  });

  usePaneShortcutAction(
    "conv.ask",
    useCallback(() => {
      if (!conversationId) return;
      openAskPanel();
    }, [conversationId, openAskPanel]),
  );

  usePaneShortcutAction(
    "conv.cycleDensity",
    useCallback(() => {
      setDensity(
        FEED_DENSITY_CYCLE[
          (FEED_DENSITY_CYCLE.indexOf(feedDensity) + 1) %
            FEED_DENSITY_CYCLE.length
        ],
      );
    }, [feedDensity, setDensity]),
  );

  useWatchEffect(() => {
    if (!conversation || !effectiveIsOwner || conversation.status !== "active")
      return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey)
        return;
      if (e.target !== document.body) return;
      if (hasOpenModal()) return;
      if (
        !keyScopeHasFocus(
          containerRef.current?.closest<HTMLElement>("[data-cc-conversation]"),
        )
      )
        return;
      e.preventDefault();
      handleCycleMode();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [conversation, effectiveIsOwner, handleCycleMode, containerRef]);

  return { copyConversationLink, conversationTeamId };
}
