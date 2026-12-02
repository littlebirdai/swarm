import type { ConvexReactClient } from "convex/react";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { useAttachCopy } from "../../hooks/useAttachCopy";
import type { useManagedSessionFields } from "../../hooks/useManagedSessionFields";
import { sessionRepository } from "../../lib/repoNavigation";
import { useCloudAgentActions } from "../cloudAgents/sessionAgent";
import { useConversationPaletteCommands } from "./use-conversation-palette-commands";
import {
  useConversationSessionActions,
  type ConversationSessionActionsInput,
} from "./use-conversation-session-actions";
import type { useConversationViewPrefs } from "./use-conversation-view-prefs";
import type { useStickyPromptState } from "./use-sticky-prompt-state";
import type { ConversationData } from "./types";

export interface ConversationCommandsInput {
  conversation: ConversationData | null | undefined;
  managedSession: ReturnType<typeof useManagedSessionFields>;
  convex: ConvexReactClient;
  convexConvId: Id<"conversations"> | undefined;
  isOwner: boolean;
  effectiveIsOwner: boolean;
  pinToProfile: ConversationSessionActionsInput["pinToProfile"];
  unpinFromProfile: ConversationSessionActionsInput["unpinFromProfile"];
  onRestart: () => void;
  onOpenAsk: () => void;
  onOpenSearch: () => void;
  onToggleMap: () => void;
  hasAnyThinking: boolean;
  prefs: ReturnType<typeof useConversationViewPrefs>;
  sticky: ReturnType<typeof useStickyPromptState>;
}

export function useConversationCommands({
  conversation,
  managedSession,
  convex,
  convexConvId,
  isOwner,
  effectiveIsOwner,
  pinToProfile,
  unpinFromProfile,
  onRestart,
  onOpenAsk,
  onOpenSearch,
  onToggleMap,
  hasAnyThinking,
  prefs,
  sticky,
}: ConversationCommandsInput) {
  const conversationId = conversation?._id;
  const { copyAttach: copyTmuxAttach } = useAttachCopy(
    managedSession?.tmux_session,
    conversationId?.toString(),
  );
  const sessionActions = useConversationSessionActions({
    convex,
    convexConvId,
    conversationId,
    profilePinned: !!conversation?.profile_pinned_at,
    shortId: conversation?.short_id,
    sessionId: conversation?.session_id,
    agentType: conversation?.agent_type,
    projectDir: conversation?.project_path || conversation?.git_root,
    managedSessionId: managedSession?.session_id,
    isOwner,
    pinToProfile,
    unpinFromProfile,
  });
  const codeRepository = conversation ? sessionRepository(conversation) : null;
  const cloudAgentActions = useCloudAgentActions(
    conversationId,
    effectiveIsOwner,
  );
  const hasLocalAgent =
    !!conversation?.session_id &&
    !cloudAgentActions.cloud &&
    !isHostedAgentType(conversation?.agent_type);
  useConversationPaletteCommands({
    conversationId,
    cloudPalette: cloudAgentActions.palette,
    isOwner,
    hasLocalAgent,
    onRestart,
    profilePinned: !!conversation?.profile_pinned_at,
    onTogglePin: sessionActions.togglePublicProfilePin,
    onCopyAll: sessionActions.handleCopyAll,
    onCopyResume: sessionActions.handleCopyResumeCommand,
    hasTmux: !!managedSession?.tmux_session,
    onCopyTmux: copyTmuxAttach,
    onOpenAsk,
    onOpenSearch,
    showThinking: prefs.showThinking,
    hasAnyThinking,
    setShowThinking: prefs.setShowThinking,
    showSessionContext: prefs.showSessionContext,
    minimalStyle: prefs.minimalStyle,
    stickyDisabled: prefs.stickyDisabled,
    updateUI: prefs.updateUI,
    setStickyMsgVisible: sticky.setStickyMsgVisible,
    setActiveStickyMsg: sticky.setActiveStickyMsg,
    codeRepository,
    gitBranch: conversation?.git_branch,
    diffExpanded: prefs.diffExpanded,
    setDiffExpanded: prefs.setDiffExpanded,
    onToggleMap,
    density: prefs.density,
    setDensity: prefs.setDensity,
  });
  return {
    copyTmuxAttach,
    ...sessionActions,
    codeRepository,
    cloudAgentActions,
    hasLocalAgent,
  };
}
