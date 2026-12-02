import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { MessageSquare } from "lucide-react";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { toast } from "sonner";
import {
  goalCanPause,
  goalCanResume,
  goalObjectiveProblem,
  parseGoalCommand,
  sessionGoalOf,
} from "@codecast/messages/sessionGoal";
import type { DecisionStepper } from "../../hooks/useDecisionQueue";
import type { QueueItem } from "../../lib/decisionQueue";
import { composerPresenceEnabled } from "../../lib/composerPresence";
import { conversationProtocol } from "../../lib/conversation-protocol";
import { sessionGoalLedger } from "../../lib/sessionGoalLedger";
import { useInboxStore } from "../../store/inboxStore";
import { useSessionMentions } from "../../hooks/useSessionMentions";
import type { useManagedSessionFields } from "../../hooks/useManagedSessionFields";
import { GOAL_COMMAND } from "../../lib/builtinCommands";
import { BranchMapLayers, ForkMapBox, ForkMapFallback } from "../ForkTreePanel";
import { MessageInput } from "../message-input";
import { PreloadPublishedPage } from "../PublishedPageEmbed";
import { HeaderModelControl } from "../SessionControlMenu";
import { ThreadDecisionCard } from "../SessionDecisionCard";
import { SessionGoalPill } from "../SessionGoalPill";
import { ThreadStatePanel } from "../ThreadStatePanel";
import { CollabRequestBanner, OwnerComposerPresence } from "../collab-composer";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { ConversationPermissionDock } from "./conversation-permission-dock";
import { RunLogEndedBar } from "./RunLogEndedBar";
import { SharedQueue } from "./SharedQueue";
import type { ComposerControlFlag } from "./composer-control-model";
import { NewSessionFoot, NonOwnerMessageInput } from "./session-controls";
import type { ConversationData } from "./types";

export interface ConversationComposerDockProps {
  conversation: ConversationData | null | undefined;
  embedded?: boolean;
  effectiveIsOwner: boolean;
  showMessageInput: boolean;
  newSessionPage: boolean;
  runLogEnded: boolean;
  permissionsHoldComposer: boolean;
  ownerComposerMounted: boolean;
  composerHostsControl: boolean;
  inRevealBand: boolean;
  bandComposerOpen: boolean;
  onOpenBandComposer: () => void;
  messageInputRef: RefObject<HTMLDivElement | null>;
  onNewSessionFootSlot: (el: HTMLElement | null) => void;
  onNewSessionBelowSlot: (el: HTMLElement | null) => void;
  scopedComposerControl: ComposerControlFlag | undefined;
  composerNode?: ReactNode;
  composerPlaceholder?: string;
  onSendOverride?: (
    content: string,
    images?: Array<{
      storageId?: string;
      previewUrl: string;
      mime: string;
      uploading: boolean;
    }>,
  ) => Promise<void>;
  onSubmitWithIntent?: (navigate: boolean) => void;
  onSendAndAdvance?: () => void;
  onSendAndDismiss?: () => void;
  autoFocusInput?: boolean;
  isWaitingForResponse: boolean;
  isThinking: boolean;
  isConversationLive: boolean;
  workingSinceTs: number | undefined;
  workingPhrase: string | undefined;
  isSessionDisconnected: boolean;
  isSessionStarting: boolean;
  isSessionReady: boolean;
  agentStatus: string | undefined;
  deliveryStatus: string | undefined;
  pendingPermissions: any[] | undefined;
  permissionRole: "runner" | "proposer" | null;
  proposalConvId: string | null;
  hasAskUserQuestion: boolean;
  selectedMessageContent: string | null;
  selectedMessageUuid: string | null;
  onClearSelection: () => void;
  onForkFromMessage?: (uuid: string) => void;
  onForkTail?: () => Promise<string | null>;
  onSendEscape: () => void;
  onOpenNavigator: () => void;
  populateInputRef: MutableRefObject<
    ((text: string, opts?: { append?: boolean }) => void) | null
  >;
  effectiveMode: string;
  modeSwitching: boolean;
  onCycleMode: () => void;
  onMessageSent: () => void;
  onLightboxChange: (active: boolean) => void;
  dropFilesRef: MutableRefObject<((files: File[]) => void) | null>;
  onWorkflowLaunch?: (goal: string) => Promise<void>;
  onSideQuestion?: (question: string) => Promise<string | null> | null;
  askOpen: boolean;
  onCloseAskPanel: () => void;
  roleRecipientName?: string | null;
  onSendToRole?: (
    text: string,
    images?: Array<{
      storageId?: string;
      previewUrl: string;
      mime: string;
      uploading: boolean;
    }>,
  ) => Promise<void>;
  workflowRun:
    | {
        _id: string;
        status: string;
        gate_prompt?: string;
        gate_choices?: Array<{ key: string; label: string; target: string }>;
        gate_response?: string | null;
      }
    | null
    | undefined;
  onGateRespond: (key: string) => void;
  managedSession: ReturnType<typeof useManagedSessionFields>;
  sessionControlOpen: boolean;
  onSessionControlOpenChange: (open: boolean) => void;
  forkFamily: { count: number; heading: string } | null;
  treePopoverOpen: boolean;
  mapDrill: string | null;
  forkAnyMessage: boolean;
  onToggleMap: () => void;
  onCloseMap: () => void;
  onSwitchToConversation: (convId: string) => void;
  onForkFromBranch: (
    branchId: string,
    messageUuid: string,
    content: string,
  ) => void;
  onRewindCurrent: (messageUuid: string, indexFromEnd: number) => void;
  onForkReply?: (text: string) => void;
  decisionItem: QueueItem | null;
  pendingDecisions: QueueItem[];
  decisionStepper: DecisionStepper | null;
  inlineApproval: boolean;
  targetMessageId?: string;
  targetNonce?: number;
  onScrollToMessage: (messageId: string) => void;
}

export function ConversationComposerDock({
  conversation,
  embedded,
  effectiveIsOwner,
  showMessageInput: showMessageInputProp,
  newSessionPage,
  runLogEnded,
  permissionsHoldComposer,
  ownerComposerMounted,
  composerHostsControl,
  inRevealBand,
  bandComposerOpen,
  onOpenBandComposer,
  messageInputRef,
  onNewSessionFootSlot,
  onNewSessionBelowSlot,
  scopedComposerControl,
  composerNode,
  composerPlaceholder,
  onSendOverride,
  onSubmitWithIntent,
  onSendAndAdvance,
  onSendAndDismiss,
  autoFocusInput,
  isWaitingForResponse,
  isThinking,
  isConversationLive,
  workingSinceTs,
  workingPhrase,
  isSessionDisconnected,
  isSessionStarting,
  isSessionReady,
  agentStatus,
  deliveryStatus,
  pendingPermissions,
  permissionRole,
  proposalConvId,
  hasAskUserQuestion,
  selectedMessageContent,
  selectedMessageUuid,
  onClearSelection,
  onForkFromMessage,
  onForkTail,
  onSendEscape,
  onOpenNavigator,
  populateInputRef,
  effectiveMode,
  modeSwitching,
  onCycleMode,
  onMessageSent,
  onLightboxChange,
  dropFilesRef,
  onWorkflowLaunch,
  onSideQuestion,
  askOpen,
  onCloseAskPanel,
  roleRecipientName,
  onSendToRole,
  workflowRun,
  onGateRespond,
  managedSession,
  sessionControlOpen,
  onSessionControlOpenChange,
  forkFamily,
  treePopoverOpen,
  mapDrill,
  forkAnyMessage,
  onToggleMap,
  onCloseMap,
  onSwitchToConversation,
  onForkFromBranch,
  onRewindCurrent,
  onForkReply,
  decisionItem,
  pendingDecisions,
  decisionStepper,
  inlineApproval,
  targetMessageId,
  targetNonce,
  onScrollToMessage,
}: ConversationComposerDockProps) {
  const {
    sessionSkills,
    sessionFilePaths: filePaths,
    mentionItemsRef,
    handleMentionQuery: onMentionQuery,
  } = useSessionMentions({ conversation, managedSession });
  const composerSkills = useMemo(
    () => [
      GOAL_COMMAND,
      ...(sessionSkills ?? []).filter((k) => k.name !== GOAL_COMMAND.name),
    ],
    [sessionSkills],
  );
  const skills =
    newSessionPage || onSendOverride ? sessionSkills : composerSkills;
  const remoteInputAllowed = useInboxStore((state) => {
    if (!conversation?._id || isHostedAgentType(conversation.agent_type))
      return true;
    const adoption = state.watchAdoptOptions[conversation._id];
    if (adoption) return adoption.canInjectRemoteInput.allowed;
    return (
      conversationProtocol(state.conversations, conversation._id) === "fenced"
    );
  });
  const showMessageInput = showMessageInputProp && remoteInputAllowed;
  const clearComposerRef = useRef<(() => void) | null>(null);
  const [goalReview, setGoalReview] = useState<{
    objective: string;
    resume: boolean;
  } | null>(null);
  const goalConversationId = conversation?._id ? String(conversation._id) : "";

  const handleGoalCommand = useCallback(
    (text: string): boolean => {
      const cmd = parseGoalCommand(text);
      if (!cmd || !goalConversationId) return false;
      const st = useInboxStore.getState();
      const goal = sessionGoalOf(st.sessionGoals, goalConversationId);
      const live = goal && goal.status !== "cleared" ? goal : null;
      if (cmd.op === "set") {
        const problem = goalObjectiveProblem(cmd.objective);
        if (problem) toast(problem);
        else setGoalReview({ objective: cmd.objective, resume: false });
        return true;
      }
      if (cmd.op === "resume") {
        if (live && goalCanResume(live)) {
          setGoalReview({ objective: live.objective, resume: true });
        } else {
          toast(
            live
              ? `The goal is ${live.status === "done" ? "met" : "running"}`
              : "No goal on this session",
          );
        }
        return true;
      }
      if (!live) toast("No goal on this session");
      else if (cmd.op === "show") {
        toast(
          `Goal ${live.status === "active" ? "running" : live.status === "done" ? "met" : live.status}, round ${live.rounds}/${live.max_rounds}`,
          { description: live.reason || live.objective },
        );
      } else if (cmd.op === "pause") {
        if (goalCanPause(live)) st.pauseSessionGoal(goalConversationId);
        else toast(`The goal is ${live.status}`);
      } else if (cmd.op === "clear") {
        st.clearSessionGoal(goalConversationId);
      }
      clearComposerRef.current?.();
      return true;
    },
    [goalConversationId],
  );

  const confirmGoal = useCallback(() => {
    const review = goalReview;
    setGoalReview(null);
    if (!review || !goalConversationId) return;
    const st = useInboxStore.getState();
    if (review.resume) st.resumeSessionGoal(goalConversationId);
    else {
      st.setSessionGoal(
        goalConversationId,
        review.objective,
        `goal-${goalConversationId}-${Date.now().toString(36)}`,
      );
    }
    clearComposerRef.current?.();
  }, [goalReview, goalConversationId]);

  const threadStatePanel = conversation ? (
    <div data-cc-thread-state>
      <SessionGoalPill
        conversationId={conversation._id.toString()}
        sessionTitle={conversation.title || "This session"}
        canSteer={effectiveIsOwner}
      />
      {goalReview && (
        <SwitchReview
          ledger={sessionGoalLedger({
            objective: goalReview.objective,
            session: conversation.title || "This session",
            resume: goalReview.resume,
          })}
          onClose={() => setGoalReview(null)}
          onConfirm={confirmGoal}
        />
      )}
      <ThreadStatePanel
        conversationId={conversation._id.toString()}
        threadState={conversation.thread_state}
        threadStateAt={conversation.thread_state_at}
        threadStateMsgCount={conversation.thread_state_msg_count}
        threadStateStatus={conversation.thread_state_status}
        messageCount={conversation.message_count}
        canClear={effectiveIsOwner}
      />
    </div>
  ) : null;

  return (
    <>
      {conversation &&
        treePopoverOpen &&
        !(showMessageInput && !permissionsHoldComposer) && (
          <ForkMapFallback
            conversation={conversation}
            conversationId={conversation._id.toString()}
            currentBranchId={conversation._id.toString()}
            open={treePopoverOpen}
            initialDrillId={mapDrill}
            onClose={onCloseMap}
            onSwitchToConversation={onSwitchToConversation}
            onForkFromBranch={onForkFromBranch}
            forkAnyMessage={forkAnyMessage}
            onRewindCurrent={onRewindCurrent}
          />
        )}

      {!ownerComposerMounted && !onSendOverride && threadStatePanel}

      {decisionItem && conversation && !onSendOverride && !inlineApproval && (
        <ThreadDecisionCard
          conversationId={conversation._id}
          asks={pendingDecisions}
          fallback={decisionStepper?.item ?? null}
          stepper={decisionStepper}
          targetNonce={targetMessageId ? targetNonce : undefined}
          scrollToMessage={onScrollToMessage}
        />
      )}
      {pendingDecisions[1]?.reportSlug && (
        <PreloadPublishedPage
          slug={pendingDecisions[1].reportSlug}
          decision={pendingDecisions[1].key.replace(/^decide:/, "")}
        />
      )}

      {showMessageInput && conversation && runLogEnded && workflowRun && (
        <RunLogEndedBar run={workflowRun as any} />
      )}

      {showMessageInput &&
        conversation &&
        !runLogEnded &&
        !permissionsHoldComposer && (
          <div ref={messageInputRef} className="relative">
            {inRevealBand && !bandComposerOpen ? (
              <div className="flex justify-end px-4 pb-3 pt-1">
                <button
                  type="button"
                  onClick={onOpenBandComposer}
                  className="flex items-center gap-1.5 rounded-full border border-sol-border bg-sol-bg-alt px-3 py-1 text-xs text-sol-text-muted transition-colors hover:border-sol-blue/50 hover:text-sol-text"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  Message
                </button>
              </div>
            ) : (
              <>
                {!effectiveIsOwner ? (
                  <NonOwnerMessageInput
                    conversation={conversation}
                    composerControl={scopedComposerControl}
                    onForkReply={onForkReply}
                    autoFocusInput={autoFocusInput}
                    onPopulateInput={populateInputRef}
                  />
                ) : (
                  <>
                    {workflowRun?.status === "paused" &&
                    workflowRun.gate_prompt ? (
                      <div className="absolute left-0 right-0 bottom-full flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-1.5 bg-sol-bg border-t border-sol-magenta/20 text-xs">
                        <span className="text-sol-magenta font-semibold shrink-0">
                          Gate
                        </span>
                        <span
                          className="text-sol-text-muted truncate flex-1 min-w-[8rem]"
                          title={workflowRun.gate_prompt}
                        >
                          {workflowRun.gate_prompt}
                        </span>
                        {workflowRun.gate_choices?.map((choice) => (
                          <button
                            key={choice.key}
                            onClick={() => onGateRespond(choice.key)}
                            className="shrink-0 px-1.5 py-0.5 text-meta font-mono font-medium text-sol-magenta border border-sol-magenta/30 rounded hover:bg-sol-magenta/10 transition-colors disabled:opacity-40"
                          >
                            [{choice.key}]{" "}
                            {choice.label.replace(/^\[.\]\s*/, "")}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <MessageInput
                      key={conversation.session_id || conversation._id}
                      conversationId={conversation._id}
                      sharedDraft={
                        composerPresenceEnabled(conversation) &&
                        !onSendOverride &&
                        !newSessionPage
                      }
                      composerControl={scopedComposerControl}
                      status={conversation.status}
                      embedded={embedded}
                      hero={newSessionPage}
                      sessionControl={
                        composerHostsControl && (
                          <HeaderModelControl
                            variant="composer"
                            conversationId={conversation._id}
                            agentType={conversation.agent_type}
                            model={conversation.model}
                            effort={(conversation as any).effort}
                            messageCount={conversation.message_count}
                            canEdit
                            open={sessionControlOpen}
                            onOpenChange={onSessionControlOpenChange}
                          />
                        )
                      }
                      composerFoot={
                        newSessionPage ? (
                          <NewSessionFoot
                            slotRef={onNewSessionFootSlot}
                            dropRef={dropFilesRef}
                          />
                        ) : undefined
                      }
                      onSendAndAdvance={onSendAndAdvance}
                      onSendAndDismiss={onSendAndDismiss}
                      autoFocusInput={autoFocusInput}
                      initialDraft={conversation.draft_message}
                      isWaitingForResponse={isWaitingForResponse}
                      isThinking={isThinking}
                      isConversationLive={isConversationLive}
                      workingSinceTs={workingSinceTs}
                      workingPhrase={workingPhrase}
                      isSessionDisconnected={
                        conversation.is_workflow_primary
                          ? false
                          : isSessionDisconnected
                      }
                      isSessionStarting={isSessionStarting}
                      isSessionReady={isSessionReady}
                      sessionId={conversation.session_id}
                      agentType={conversation.agent_type}
                      agentStatus={agentStatus as any}
                      deliveryStatus={deliveryStatus}
                      pendingPermissionsCount={
                        permissionRole === "proposer"
                          ? 0
                          : (pendingPermissions?.length ?? 0)
                      }
                      hasAskUserQuestion={hasAskUserQuestion}
                      selectedMessageContent={selectedMessageContent}
                      selectedMessageUuid={selectedMessageUuid}
                      onClearSelection={onClearSelection}
                      onForkFromMessage={onForkFromMessage}
                      onForkTail={onForkTail}
                      onSendEscape={onSendEscape}
                      onOpenNavigator={onOpenNavigator}
                      onPopulateInput={populateInputRef}
                      permissionMode={effectiveMode}
                      permissionModePending={modeSwitching}
                      onCycleMode={onCycleMode}
                      onMessageSent={onMessageSent}
                      onLightboxChange={onLightboxChange}
                      onDropFiles={dropFilesRef}
                      acceptFiles
                      onWorkflowLaunch={onWorkflowLaunch}
                      onSideQuestion={
                        !newSessionPage && !onSendOverride
                          ? onSideQuestion
                          : undefined
                      }
                      onEscapeClose={askOpen ? onCloseAskPanel : undefined}
                      onGoalCommand={
                        newSessionPage || onSendOverride
                          ? undefined
                          : handleGoalCommand
                      }
                      clearInputRef={clearComposerRef}
                      onGateSend={
                        onSendOverride ??
                        (newSessionPage && roleRecipientName
                          ? onSendToRole
                          : workflowRun?.status === "paused"
                            ? onGateRespond
                            : undefined)
                      }
                      composerNode={
                        <>
                          {composerPresenceEnabled(conversation) && (
                            <SharedQueue
                              conversationId={conversation._id.toString()}
                              canSteerQueue
                            />
                          )}
                          {composerPresenceEnabled(conversation) && (
                            <OwnerComposerPresence
                              conversationId={conversation._id.toString()}
                              allowJoint={
                                !scopedComposerControl?.enabled ||
                                scopedComposerControl.shared?.facts.role !==
                                  "suggester"
                              }
                              showHere={!!conversation.share_token}
                              onPopulate={(t) => populateInputRef.current?.(t)}
                            />
                          )}
                          <CollabRequestBanner
                            conversationId={conversation._id.toString()}
                          />
                          {composerNode}
                        </>
                      }
                      composerPlaceholder={
                        newSessionPage && roleRecipientName
                          ? `Ask ${roleRecipientName} for anything…`
                          : composerPlaceholder
                      }
                      skills={skills}
                      filePaths={filePaths}
                      mentionItemsRef={mentionItemsRef}
                      onMentionQuery={onMentionQuery}
                      onSubmitWithIntent={onSubmitWithIntent}
                      threadStateNode={
                        onSendOverride ? undefined : threadStatePanel
                      }
                      branchControl={
                        forkFamily && !newSessionPage && !onSendOverride ? (
                          <BranchMapLayers
                            heading={forkFamily.heading}
                            open={treePopoverOpen}
                            onToggle={onToggleMap}
                          />
                        ) : undefined
                      }
                      branchMapNode={
                        treePopoverOpen ? (
                          <ForkMapBox
                            tray
                            open
                            className="max-h-[55vh]"
                            conversation={conversation}
                            conversationId={conversation._id.toString()}
                            currentBranchId={conversation._id.toString()}
                            initialDrillId={mapDrill}
                            onClose={onCloseMap}
                            onSwitchToConversation={onSwitchToConversation}
                            onForkFromBranch={onForkFromBranch}
                            forkAnyMessage={forkAnyMessage}
                            onRewindCurrent={onRewindCurrent}
                          />
                        ) : null
                      }
                    />
                  </>
                )}
              </>
            )}
          </div>
        )}

      {newSessionPage && (
        <div
          ref={onNewSessionBelowSlot}
          className="flex-1 min-h-0 overflow-y-auto pb-6"
        />
      )}

      <ConversationPermissionDock
        pendingPermissions={pendingPermissions}
        permissionRole={permissionRole}
        proposalConvId={proposalConvId}
        embedded={embedded}
      />
    </>
  );
}
