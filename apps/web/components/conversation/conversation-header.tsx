import { Suspense, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronLeft, Split, Workflow } from "lucide-react";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { firstUserPromptOf } from "../../hooks/useForkTree";
import { useConversationIdentityRow } from "../../hooks/useLiveIdentityRow";
import {
  type RestartPhase,
  type RestartStage,
} from "../../hooks/useSessionRestart";
import { useSqueezeToFit } from "../../hooks/useSqueezeToFit";
import { useTitlebarHead } from "../../hooks/useTitlebarHead";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { cleanContent, cleanTitle } from "../../lib/conversationProcessor";
import { conversationTitle, hostedTitle } from "../../lib/conversationTitle";
import type { GalleryItem } from "../../lib/galleryItems";
import { HEADER_CHIP } from "../../lib/headerChip";
import { lazyNamed } from "../../lib/lazyNamed";
import type { SenderContext } from "../../lib/messageSender";
import type { UsageData } from "../../lib/messageReducer";
import type { IdentityRow } from "../../lib/sessionIdentity";
import { withShortcut } from "../../shortcuts";
import { useInboxStore } from "../../store/inboxStore";
import { ConversationAssignmentBadge } from "../AssignmentBadge";
import { ContextRail } from "../ContextRail";
import { SessionDaemonChip, SessionHooksOffChip } from "../DaemonStatusChip";
import { ErrorBoundary } from "../ErrorBoundary";
import { LocalMirrorChip } from "../LocalMirror";
import { MessageNavButton } from "../MessageBrowserPopover";
import { AssignedToYouBanner } from "../OwnersBadge";
import { PlanBadge } from "../PlanTaskHoverCard";
import { TmuxAttachPill } from "../TmuxAttachPill";
import { AnchorHeaderFact } from "../anchor/AnchorHeaderPill";
import { BrowserPaneOfferChip } from "../browser/BrowserPaneOfferChip";
import { BrowserWatchSplit } from "../browser/BrowserWatchSplit";
import { SessionCallPill } from "../calls/SessionCallPill";
import type { BrowserRowState } from "../castCommand";
import { CloudAgentLink } from "../cloudAgents";
import type { CloudAgentActions } from "../cloudAgents/sessionAgent";
import { IdentityFace, SessionMark } from "../identity";
import { CharacterPicker } from "../identity/CharacterPicker";
import { SessionIdentityLine } from "../identity/SessionIdentityLine";
import { RunThroughFlow } from "../line/widgets/RunThroughFlow";
import { BackControl } from "../nav/BackControl";
import { ConversationViewers } from "../presence/ViewerFaces";
import { BranchCodeLink } from "../repo/RepositoryLinks";
import { CursorPopover, useContextMenu } from "../ui/context-menu";
import { TaskContextPanel } from "../work/TaskContextPanel";
import { SessionWorktreePills } from "../worktree/WorktreePill";
import {
  ConversationHeaderBar,
  ConversationHeaderTitle,
} from "./ConversationHeaderBar";
import { PeerTransferStrip } from "./PeerTransferStrip";
import { RewindStagedChip } from "./RewindToHere";
import { SessionCanvasToggle } from "./SessionCanvasToggle";
import { HandoffLinkChip } from "./SessionHandoff";
import { SessionStatusSlot } from "./SessionStatusSlot";
import { ConversationHeaderSearch } from "./conversation-header-search";
import { DormantWakeChip } from "./dormant-wake-chip";
import { SessionOverflowMenu } from "./session-overflow-menu";
import type { ScrollProgressSignal } from "./scrollProgressSignal";
import {
  ConversationMetadata,
  ConversationTaskProgress,
  DeviceMoveStatusStrip,
  RestartStatusStrip,
  SessionGalleryButton,
} from "./sessionChrome";
import type {
  ConversationData,
  ConversationDensity,
  HandoffLinkDetails,
  Message,
} from "./types";

const ConversationTerminalSplit = lazyNamed(
  () => import("../terminal/session-terminal"),
  "ConversationTerminalSplit",
);
const SessionHuddleButton = lazyNamed(
  () => import("../calls/OccupancyChip"),
  "SessionHuddleButton",
);

export interface ConversationHeaderProps {
  conversation: ConversationData | null | undefined;
  messages: Message[];
  headerRef: (el: HTMLElement | null) => void;
  embedded?: boolean;
  deskClass: string;
  isImageLightboxActive: boolean;
  hideHeader?: boolean;
  hideHeaderTitle?: boolean;
  onBack?: () => void;
  headerLeft?: ReactNode;
  headerExtra?: ReactNode;
  headerEnd?: ReactNode;
  subHeaderContent?: ReactNode;
  guest: boolean;
  isOwner: boolean;
  effectiveIsOwner: boolean;
  simpleViewPref: boolean;
  minimalStyle: boolean;
  showSessionContext: boolean;
  stickyDisabled: boolean;
  diffExpanded: boolean;
  density: ConversationDensity;
  hasAnyThinking: boolean;
  showThinking: boolean;
  hasLocalAgent: boolean;
  isHeaderRestarting: boolean;
  chatOn: boolean;
  callsAvailable: boolean;
  agentStatus?: string;
  tmuxSession?: string | null;
  managedSessionId?: string;
  isSessionDisconnected: boolean;
  isConversationLive: boolean;
  isSessionLive: boolean;
  composerHostsControl: boolean;
  sessionControlOpen: boolean;
  onSessionControlOpenChange: (open: boolean) => void;
  codeRepository: string | null;
  cloudAgentActions: CloudAgentActions;
  parentLinkId?: string | null;
  handedOffFrom: HandoffLinkDetails | null;
  handedOffTo: HandoffLinkDetails | null;
  forkFamily: { count: number; heading: string } | null;
  treePopoverOpen: boolean;
  conversationTeamId: string | null;
  lastBrowserPage: BrowserRowState | null;
  sessionGalleryItems: GalleryItem[];
  filePathBase?: string | null;
  latestUsage?: UsageData;
  restartPhase: RestartPhase;
  restartStripStage: RestartStage | null;
  restartFailure: string | null;
  restartStartedAt: number | null;
  senderContext: SenderContext;
  navigatorCurrentId: string | null;
  activeStickyId: string | null;
  navScrollProgress: ScrollProgressSignal;
  onNavigatorSelect: (messageId: string) => void;
  highlightQuery?: string;
  isLocalSearchOpen: boolean;
  localSearchInputRef: React.RefObject<HTMLInputElement | null>;
  localSearchQuery: string;
  onLocalSearchQueryChange: (query: string) => void;
  onClearHighlight: () => void;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  searchStatus: "idle" | "searching" | "done" | "error";
  matchCount: number;
  currentMatchIndex: number;
  convLink: (id: string) => string;
  navigateToSession: (id: string) => void;
  onCopyLink: () => void;
  onCopyTmuxAttach: () => void;
  onCopyAll: () => void;
  onCopyResumeCommand: (agent: "claude" | "codex") => Promise<void>;
  onOpenSearch: () => void;
  onOpenAskPanel: () => void;
  onSetDensity: (density: ConversationDensity) => void;
  onToggleThinking: () => void;
  onToggleStickyHeaders: () => void;
  onToggleSessionContext: () => void;
  onToggleDiff: () => void;
  onTogglePublicProfilePin: () => void;
  onRestartSession: () => void;
  onOpenSessionControl: () => void;
  onToggleMap: () => void;
}

export function ConversationHeader({
  conversation,
  messages,
  headerRef,
  embedded,
  deskClass,
  isImageLightboxActive,
  hideHeader,
  hideHeaderTitle,
  onBack,
  headerLeft,
  headerExtra,
  headerEnd,
  subHeaderContent,
  guest,
  isOwner,
  effectiveIsOwner,
  simpleViewPref,
  minimalStyle,
  showSessionContext,
  stickyDisabled,
  diffExpanded,
  density,
  hasAnyThinking,
  showThinking,
  hasLocalAgent,
  isHeaderRestarting,
  chatOn,
  callsAvailable,
  agentStatus,
  tmuxSession,
  managedSessionId,
  isSessionDisconnected,
  isConversationLive,
  isSessionLive,
  composerHostsControl,
  sessionControlOpen,
  onSessionControlOpenChange,
  codeRepository,
  cloudAgentActions,
  parentLinkId,
  handedOffFrom,
  handedOffTo,
  forkFamily,
  treePopoverOpen,
  conversationTeamId,
  lastBrowserPage,
  sessionGalleryItems,
  filePathBase,
  latestUsage,
  restartPhase,
  restartStripStage,
  restartFailure,
  restartStartedAt,
  senderContext,
  navigatorCurrentId,
  activeStickyId,
  navScrollProgress,
  onNavigatorSelect,
  highlightQuery,
  isLocalSearchOpen,
  localSearchInputRef,
  localSearchQuery,
  onLocalSearchQueryChange,
  onClearHighlight,
  onPrevMatch,
  onNextMatch,
  searchStatus,
  matchCount,
  currentMatchIndex,
  convLink,
  navigateToSession,
  onCopyLink,
  onCopyTmuxAttach,
  onCopyAll,
  onCopyResumeCommand,
  onOpenSearch,
  onOpenAskPanel,
  onSetDensity,
  onToggleThinking,
  onToggleStickyHeaders,
  onToggleSessionContext,
  onToggleDiff,
  onTogglePublicProfilePin,
  onRestartSession,
  onOpenSessionControl,
  onToggleMap,
}: ConversationHeaderProps) {
  "use no memo";
  const modernStyle = useIsModernStyle();
  const titlebarHeadRef = useTitlebarHead<HTMLDivElement>();
  const squeezeRowRef = useRef<HTMLDivElement>(null);
  useSqueezeToFit(squeezeRowRef, 7);

  const renamingSessionId = useInboxStore((s) => s.renamingSessionId);
  const isRenaming = renamingSessionId === conversation?._id;
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  useWatchEffect(() => {
    if (isRenaming) {
      setRenameDraft(cleanTitle(conversation?.title || ""));
      setTimeout(() => renameInputRef.current?.select(), 0);
    }
  }, [isRenaming]);

  const identityRow = useConversationIdentityRow(conversation?._id);
  const headerCharacterPicker = useContextMenu<IdentityRow[]>();

  const title = isHostedAgentType(conversation?.agent_type)
    ? hostedTitle(conversation as any, null, () =>
        firstUserPromptOf(messages),
      ) || conversationTitle(null)
    : cleanTitle(conversation?.title || "New Session");
  const truncatedTitle = title.length > 60 ? title.slice(0, 57) + "..." : title;

  return (
    <>
      <ConversationHeaderBar
        headerRef={headerRef}
        headRef={titlebarHeadRef}
        squeezeRowRef={squeezeRowRef}
        className={`${embedded ? "sticky top-0 z-20 bg-sol-bg-alt" : ""} ${!embedded ? deskClass : ""} ${isImageLightboxActive ? "invisible" : ""} ${hideHeader ? "hidden" : ""}`}
        lead={
          <>
            {onBack && modernStyle && (
              <BackControl compact className="md:hidden" />
            )}
            {onBack && !modernStyle && (
              <button
                type="button"
                onClick={onBack}
                aria-label="Back to all sessions"
                title="All sessions"
                data-cc-conv-back
                className="-ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </button>
            )}
            {headerLeft}
            {!onBack &&
              !embedded &&
              isHostedAgentType(conversation?.agent_type) && (
                <Link
                  href="/inbox"
                  aria-label="Back to Inbox"
                  data-cc-conv-back
                  className="sm:hidden -ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden />
                </Link>
              )}
            {identityRow && !modernStyle && (
              <IdentityFace
                row={identityRow}
                size={22}
                className="flex-shrink-0"
                onPick={(e) =>
                  headerCharacterPicker.open(e, [identityRow], { force: true })
                }
                side="bottom"
                align="start"
              />
            )}
          </>
        }
        title={
          hideHeaderTitle && !isRenaming ? null : isRenaming ? (
            <input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => {
                const trimmed = renameDraft.trim();
                if (
                  trimmed &&
                  trimmed !== cleanTitle(conversation?.title || "")
                ) {
                  useInboxStore
                    .getState()
                    .renameSession(conversation!._id, trimmed);
                }
                useInboxStore.setState({ renamingSessionId: null });
              }}
              onKeyDown={(e) => {
                const { key, isComposing, keyCode } = e.nativeEvent;
                if (isComposing || keyCode === 229) return;
                if (key === "Enter") e.currentTarget.blur();
                if (key === "Escape") {
                  useInboxStore.setState({ renamingSessionId: null });
                }
              }}
              className="text-xs sm:text-sm font-medium text-sol-text-secondary flex-1 min-w-0 bg-transparent border-b border-sol-cyan focus:outline-none"
            />
          ) : (
            <ConversationHeaderTitle
              lead={
                modernStyle && conversation ? (
                  <SessionMark
                    session={conversation as any}
                    size={20}
                    className="flex-shrink-0"
                    onPick={
                      identityRow
                        ? (e) =>
                            headerCharacterPicker.open(e, [identityRow], {
                              force: true,
                            })
                        : undefined
                    }
                  />
                ) : undefined
              }
              text={
                identityRow ? (
                  <SessionIdentityLine
                    row={identityRow}
                    title={truncatedTitle}
                    className="max-w-full align-bottom"
                  />
                ) : (
                  truncatedTitle
                )
              }
              tooltip={
                conversation?.messages?.[0]?.content
                  ? (cleanContent(conversation.messages[0].content)?.slice(
                      0,
                      200,
                    ) ?? undefined)
                  : undefined
              }
              onDoubleClick={() => {
                if (isOwner) {
                  useInboxStore.setState({
                    renamingSessionId: conversation!._id,
                  });
                }
              }}
            />
          )
        }
        titlePills={
          conversation &&
          !guest && (
            <>
              <SessionCallPill conversationId={conversation._id.toString()} />
              <BrowserPaneOfferChip
                conversationId={conversation._id.toString()}
              />
            </>
          )
        }
        status={
          isHostedAgentType(conversation?.agent_type) ? null : (
            <>
              <SessionStatusSlot
                conversationId={conversation?._id}
                agentStatus={agentStatus}
                disconnected={isSessionDisconnected}
                live={isConversationLive}
                onRestart={onRestartSession}
              />
              <DormantWakeChip conversationId={conversation?._id} />
              <RewindStagedChip
                conversationId={conversation?._id}
                forkedFrom={conversation?.forked_from}
              />
            </>
          )
        }
        facts={
          conversation && (
            <>
              <ConversationMetadata
                agentType={conversation.agent_type}
                model={conversation.model}
                effort={(conversation as any).effort}
                startedAt={conversation.started_at}
                messageCount={conversation.message_count}
                shortId={conversation.short_id}
                conversationId={conversation._id}
                canEditModel={effectiveIsOwner && !composerHostsControl}
                controlOpen={sessionControlOpen}
                onControlOpenChange={onSessionControlOpenChange}
              />
              {!guest && (
                <>
                  <AnchorHeaderFact
                    conversationId={conversation._id.toString()}
                  />
                  <CloudAgentLink actions={cloudAgentActions} />
                  <BranchCodeLink session={conversation} />
                  <SessionWorktreePills
                    session={conversation}
                    repository={codeRepository}
                    className="text-meta max-w-[180px]"
                  />
                  {(conversation as any)?.active_plan && (
                    <span data-simple-hide className="contents">
                      <PlanBadge plan={(conversation as any).active_plan} />
                    </span>
                  )}
                  {(conversation as any)?.workflow_run_id &&
                    !(conversation as any)?.is_workflow_sub &&
                    ["pending", "running", "paused"].includes(
                      (conversation as any)?.workflow_run_status,
                    ) && (
                      <span data-simple-hide className="contents">
                        <Link
                          href={`/workflows/runs/${(conversation as any).workflow_run_id}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-meta flex-shrink-0 bg-sol-cyan/10 text-sol-cyan border border-sol-cyan/20 hover:bg-sol-cyan/20 transition-colors max-w-[180px]"
                          title={`Workflow ${(conversation as any).workflow_run_status}${(conversation as any).workflow_run_name ? `: ${(conversation as any).workflow_run_name}` : ""} — open the live run`}
                        >
                          <span className="w-1 h-1 rounded-full bg-sol-cyan animate-pulse motion-reduce:animate-none" />
                          <Workflow className="w-2.5 h-2.5 flex-shrink-0" />
                          <span className="truncate">
                            {(conversation as any).workflow_run_name ||
                              "workflow"}
                          </span>
                        </Link>
                      </span>
                    )}
                </>
              )}
            </>
          )
        }
        actions={
          conversation && (
            <>
              {!guest && parentLinkId && (
                <Link
                  href={convLink(parentLinkId)}
                  onClick={(e) => {
                    if (
                      e.metaKey ||
                      e.ctrlKey ||
                      e.shiftKey ||
                      e.altKey ||
                      e.button !== 0
                    ) {
                      return;
                    }
                    e.preventDefault();
                    navigateToSession(parentLinkId);
                  }}
                  className={`cq-sq6 ${HEADER_CHIP}`}
                  title="View parent conversation"
                >
                  <svg
                    className="w-3 h-3"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"
                    />
                  </svg>
                  <span className="cq-sq2">Parent</span>
                </Link>
              )}
              {!guest && handedOffFrom && (
                <HandoffLinkChip
                  details={handedOffFrom}
                  direction="from"
                  convLink={convLink}
                  navigateToSession={navigateToSession}
                />
              )}
              {!guest && handedOffTo && (
                <HandoffLinkChip
                  details={handedOffTo}
                  direction="to"
                  convLink={convLink}
                  navigateToSession={navigateToSession}
                />
              )}
              {!guest && forkFamily && (
                <button
                  data-branch-map-toggle
                  onClick={onToggleMap}
                  className={`cq-sq6 ${HEADER_CHIP} ${treePopoverOpen ? "bg-sol-bg-alt text-sol-text" : ""}`}
                  title={withShortcut(
                    `Branch map: ${forkFamily.heading}`,
                    "conv.toggleTree",
                  )}
                >
                  <Split className="w-3 h-3" />
                  {forkFamily.count > 1 && (
                    <span className="tabular-nums">{forkFamily.count}</span>
                  )}
                </button>
              )}
              {!guest && isOwner && conversation?._id && (
                <RunThroughFlow
                  conversationId={String(conversation._id)}
                  sessionTitle={conversation.title || "This session"}
                />
              )}
              <span
                data-cc-runner
                data-cc-keep="live"
                className="inline-flex items-center flex-shrink-0"
              >
                <ConversationAssignmentBadge
                  conversation={conversation}
                  isOwner={isOwner}
                  guest={guest}
                  compact={simpleViewPref}
                />
                {conversation?._id && !guest && (
                  <>
                    <SessionDaemonChip
                      conversationId={String(conversation._id)}
                    />
                    <SessionHooksOffChip
                      conversationId={String(conversation._id)}
                    />
                  </>
                )}
                {!guest && (
                  <span data-simple-dim className="inline-flex items-stretch">
                    <TmuxAttachPill
                      tmuxSession={tmuxSession}
                      agentType={conversation?.agent_type}
                      isLive={isSessionLive}
                      conversationKey={conversation?._id.toString()}
                      canSwitchBackend={isOwner}
                    />
                  </span>
                )}
              </span>
              {conversation?._id && !guest && (
                <LocalMirrorChip
                  conversationId={String(conversation._id)}
                  compact={simpleViewPref}
                />
              )}
              {conversation?._id && !guest && (
                <ConversationViewers
                  conversationId={String(conversation._id)}
                  className="cq-sq4"
                />
              )}
              {conversation._id && !guest && callsAvailable && (
                <span data-cc-keep="live" className="contents">
                  <Suspense fallback={null}>
                    <SessionHuddleButton
                      conversationId={String(conversation._id)}
                    />
                  </Suspense>
                </span>
              )}
              <span
                aria-hidden
                className="w-px h-3.5 bg-sol-border/60 mx-0.5 flex-shrink-0"
              />
              <ConversationHeaderSearch
                conversationId={String(conversation._id)}
                guest={guest}
                highlightQuery={highlightQuery}
                isLocalSearchOpen={isLocalSearchOpen}
                localSearchInputRef={localSearchInputRef}
                localSearchQuery={localSearchQuery}
                onLocalSearchQueryChange={onLocalSearchQueryChange}
                onClearHighlight={onClearHighlight}
                onPrevMatch={onPrevMatch}
                onNextMatch={onNextMatch}
                searchStatus={searchStatus}
                matchCount={matchCount}
                currentMatchIndex={currentMatchIndex}
                onOpenAskPanel={onOpenAskPanel}
              />
              {sessionGalleryItems.length > 0 && (
                <SessionGalleryButton items={sessionGalleryItems} />
              )}
              {!guest && conversation?._id && (
                <SessionCanvasToggle
                  conversationId={String(conversation._id)}
                />
              )}
              {headerExtra}
              <SessionOverflowMenu
                conversation={conversation}
                guest={guest}
                isOwner={isOwner}
                effectiveIsOwner={effectiveIsOwner}
                modernStyle={modernStyle}
                simpleViewPref={simpleViewPref}
                minimalStyle={minimalStyle}
                showSessionContext={showSessionContext}
                stickyDisabled={stickyDisabled}
                diffExpanded={diffExpanded}
                density={density}
                hasAnyThinking={hasAnyThinking}
                showThinking={showThinking}
                hasLocalAgent={hasLocalAgent}
                isHeaderRestarting={isHeaderRestarting}
                chatOn={chatOn}
                callsAvailable={callsAvailable}
                tmuxSession={tmuxSession ?? undefined}
                filePathBase={filePathBase}
                parentLinkId={parentLinkId}
                handedOffFrom={handedOffFrom}
                handedOffTo={handedOffTo}
                latestUsage={latestUsage}
                cloudAgentActions={cloudAgentActions}
                convLink={convLink}
                navigateToSession={navigateToSession}
                onCopyLink={onCopyLink}
                onCopyTmuxAttach={onCopyTmuxAttach}
                onCopyAll={onCopyAll}
                onCopyResumeCommand={onCopyResumeCommand}
                onOpenSearch={onOpenSearch}
                onOpenAskPanel={onOpenAskPanel}
                onSetDensity={onSetDensity}
                onToggleThinking={onToggleThinking}
                onToggleStickyHeaders={onToggleStickyHeaders}
                onToggleSessionContext={onToggleSessionContext}
                onToggleDiff={onToggleDiff}
                onTogglePublicProfilePin={onTogglePublicProfilePin}
                onRestartSession={onRestartSession}
                onOpenSessionControl={onOpenSessionControl}
                onToggleMap={onToggleMap}
              />
            </>
          )
        }
        end={headerEnd}
        strips={
          <>
            {conversation?._id && !guest && (
              <ConversationTaskProgress conversationId={conversation._id} />
            )}
            <RestartStatusStrip
              phase={restartPhase}
              stage={restartStripStage}
              failure={restartFailure}
              startedAt={restartStartedAt}
              onRetry={onRestartSession}
            />
            {conversation?._id && !guest && (
              <DeviceMoveStatusStrip conversationId={conversation._id} />
            )}
            {conversation?._id && !guest && isOwner && (
              <PeerTransferStrip
                conversationId={conversation._id}
                onRetry={onRestartSession}
              />
            )}
          </>
        }
      >
        {conversation && (
          <div className="absolute top-full right-3 mt-24 z-30">
            <MessageNavButton
              conversationId={conversation._id}
              senders={senderContext}
              currentMessageId={navigatorCurrentId ?? activeStickyId ?? null}
              loadedMessages={messages}
              scrollProgress={navScrollProgress}
              onScrollToMessage={onNavigatorSelect}
            />
          </div>
        )}
        {conversation && !guest && (
          <ErrorBoundary
            name="ConversationTerminal"
            level="inline"
            fallback={null}
          >
            <Suspense fallback={null}>
              <ConversationTerminalSplit
                convKey={conversation._id.toString()}
                teamTerminal={!!conversationTeamId}
                tmuxSession={tmuxSession}
              />
            </Suspense>
            <BrowserWatchSplit
              convKey={conversation._id.toString()}
              sessionUuid={managedSessionId}
              tmuxSession={tmuxSession}
              lastPage={lastBrowserPage}
            />
          </ErrorBoundary>
        )}
        <ContextRail>
          {conversation && !guest && (conversation as any).active_task && (
            <TaskContextPanel
              task={(conversation as any).active_task}
              sessionId={conversation._id.toString()}
            />
          )}
          {subHeaderContent}
        </ContextRail>
        {conversation && !guest && (
          <AssignedToYouBanner conversationId={conversation._id.toString()} />
        )}
      </ConversationHeaderBar>
      <CursorPopover state={headerCharacterPicker}>
        {(rows) => (
          <CharacterPicker
            rows={rows as any}
            onDone={headerCharacterPicker.close}
          />
        )}
      </CursorPopover>
    </>
  );
}
