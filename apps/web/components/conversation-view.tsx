import { useSessionComposerControl } from "../hooks/use-live-composer-control";
import { isEndedRunLog } from "./conversation/RunLogEndedBar";
import { useCloudAgentActions } from "./cloudAgents/sessionAgent";
import { forkFamilyOf } from "../hooks/useForkTree";
import { sessionRepository } from "../lib/repoNavigation";
import {
  knownPullRequestIds,
  madeInTranscript,
  transcriptGitOutcomes,
} from "../lib/gitToolOutcome";
import {
  useConversationCommits,
  useConversationPullRequests,
  useSyncConversationCommits,
  useSyncConversationPullRequestLinks,
  useSyncConversationPullRequests,
} from "../hooks/useSyncTimeline";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  useImperativeHandle,
  forwardRef,
  useCallback,
  memo,
  useContext,
  Suspense,
  type ForwardedRef,
} from "react";
import { useMountEffect } from "../hooks/useMountEffect";
import { useEventListener } from "../hooks/useEventListener";
import { useWatchEffect } from "../hooks/useWatchEffect";
import {
  useShortcutContext,
  usePaneShortcutAction,
  hasOpenModal,
} from "../shortcuts";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import {
  composerAgentStatus,
  useManagedSessionFields,
  useSessionEscape,
} from "../hooks/useSessionComposerControls";
import { getShareTokenScope, shareTokenArg } from "../lib/shareTokenScope";
import { ReferenceScopeContext } from "../lib/entityDisplay";
import { useRecordConversationOpen } from "../lib/accessLogOpen";
import { useVirtualizer } from "@tanstack/react-virtual";
import { isContextOnlyUserMessage } from "../lib/conversationProcessor";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import {
  hostedApprovalAnswer,
  hostedApprovalState,
  hostedAsks,
  type HostedApprovalState,
} from "../lib/hostedApproval";
import { useNowWhen } from "../hooks/useCoarseNow";
import { useGuardedBooleanState } from "../hooks/use-guarded-boolean-state";
import { isAskTool } from "@codecast/render/toolKinds";
import { GOAL_COMMAND } from "../lib/builtinCommands";
import { latestUsageOf } from "../lib/messageReducer";
import { ErrorBoundary } from "./ErrorBoundary";
import { cssZoomOf } from "../lib/cssZoom";
import {
  RevealInBandCtx,
  useHostsReveal,
  useRevealAncestryWith,
} from "../lib/revealHost";
import {
  animatedHideSession,
  toggleSessionsLikeFirst,
} from "../store/undoActions";
import { toast } from "sonner";
import { toastWriteError } from "../lib/dispatch-binding";
import {
  shouldFollowStreaming,
  jumpRowForMessage,
  settleTimelineItemAtOffset,
  cancelActiveItemSettle,
  shouldResumeFollow,
} from "./conversationScroll";
import {
  deriveHostedRunningPhrase,
  deriveRunningPhrase,
  workingSinceForClock,
  isProducingAgentStatus,
} from "./workingStatus";
import { quoteToComposer, submitReview } from "../lib/reviewActions";
import { quoteSelectionIntoReply } from "../lib/quoteSelection";
import { enterReviewNearCenter } from "../lib/reviewNav";
import { SelectionQuoteToolbar } from "./SelectionQuoteToolbar";
import { ReviewScrollIndicators } from "./ReviewNavigation";
import { useReviewNavigation } from "../hooks/useReviewNavigation";
import { useConversationCommentsSync } from "../hooks/useConversationComments";
import { useSyncQuoteDrafts } from "../hooks/useSyncQuoteDrafts";
import { FencedObservedTurnFeeder } from "../hooks/use-sync-observed-fenced-turn";
import {
  useSyncConversationExternalEvents,
  useExternalEvents,
  externalEventsOldestFirst,
} from "../hooks/useSyncExternalEvents";
import {
  isQuietExternalEvent,
  type ExternalEventRecord,
} from "../lib/externalEvents";
import { extractFileChanges } from "../lib/fileChangeExtractor";
import { useIsModernStyle } from "../hooks/useVisualStyle";
import { sessionDisconnected } from "./conversation/agentStatusPill";
import { useMutation, useConvex } from "convex/react";
import { api as _typedApi } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useOwnersFromStore, type HandoffInfo } from "./OwnersBadge";
import { ThreadSuggestions } from "./org/SuggestionSet";
import { useAttachCopy } from "../hooks/useAttachCopy";
import { PERMISSION_SKIP_TOOLS } from "./permission-card";
import { type TeamProposalRole } from "../hooks/useTeamProposals";
import {
  useSyncMyTeamSuggestions,
  useSyncPendingSuggestions,
} from "../hooks/useGuestSuggestions";
import {
  HostedApprovalCard,
  HostedApprovalPending,
  HostedApprovalSettled,
} from "./conversation/HostedApprovalCard";
import {
  PermissionAskCard,
  PermissionRecordLine,
} from "./conversation/PermissionAsk";
import { useRunningPermission } from "../hooks/useRunningPermission";
import {
  DecisionStepperContext,
  usePendingDecisionItems,
} from "../hooks/useDecisionQueue";
import { copyToClipboard, shareOrigin } from "../lib/utils";
import { useWorkflowRun } from "../hooks/useSyncWorkflows";
import {
  usePendingMessageStatus,
  usePendingPermissions,
} from "../hooks/useSyncPendingPermissions";
import { useAckActiveConversation } from "../hooks/useAckActiveConversation";
import { dropScrapedProseTwins } from "../lib/proseTwins";
import {
  markActive,
  planActivation,
  searchMarksIn,
  skipDeadHit,
} from "../lib/conversationSearch";
import { useDeferUntilSettled } from "../hooks/use-defer-until-settled";
import { stickyPromptContent } from "../lib/messageNavigator";
import { ConversationScrollTools } from "./conversation/conversation-scroll-tools";
import { ConversationShareBar } from "./conversation/conversation-share-bar";
import {
  ConversationStickyPrompt,
  type StickyMessage,
} from "./conversation/conversation-sticky-prompt";
import { composerPresenceEnabled } from "../lib/composerPresence";
import { observeComposerBand } from "./conversation/reading-viewport";
import {
  useInboxStore,
  isConvexId,
  isIdleLandingStub,
  newProjectStartedBy,
  newProjectHref,
  viewerCommandsSession,
  type ForkChild,
} from "../store/inboxStore";
import {
  resolveSimpleView,
  resolveVisualStyle,
} from "../store/slices/client-state-slice";
import { computeNewDividerIndex } from "../store/slices/messages-slice";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { useForkNavigationStore } from "../store/forkNavigationStore";
import {
  buildCompositeTimeline,
  mergeTimelineMessages,
} from "../lib/compositeTimeline";
import { useMessageSelection } from "../hooks/useMessageSelection";
import { setupDesktopDrag, desktopHeaderClass } from "../lib/desktop";
import { resolveMessageSender } from "../lib/messageSender";
import { useSenderContext } from "../hooks/useSenderContext";
import { createScrollProgressSignal } from "./conversation/scrollProgressSignal";
import { AskSessionPanel } from "./conversation/AskSessionPanel";
import { askSideQuestion } from "../lib/sideAnswers";
import { openSessionAtMessage } from "../lib/openSessionAtMessage";
import { useCallsAvailable, useTeamFeature } from "../lib/teamFeatures";
import {
  ECHO_SKEW_MS,
  isActiveAgentStatus,
  serverPendingBubbles,
  type LiveAgentStatus,
} from "../lib/pendingBanner";
import {
  sessionStartupState,
  SESSION_STARTING_GRACE_MS,
} from "../lib/sessionLifecycle";
import { messageRowKey } from "../lib/messageRowKey";
import { messageAgentTypes } from "../lib/messageAuthors";
import {
  useSessionRestart,
  ghostRestartContextFor,
} from "../hooks/useSessionRestart";
import { devRenderCount, devCountElements } from "../lib/devRenderCount";
import { GitDiffPanel } from "./conversation/blocks/turnBlocks";
import { cleanChatOf } from "../lib/cleanThread";
import { EMPTY_CHILD_CONVERSATIONS } from "../lib/conversationTurnDefaults";
import {
  canAnchorForkChips,
  directUserOf,
  isHiddenStubMessage,
  normalizePendingContent,
  parseWorkflowEventContent,
} from "./conversation/classify";
import { HandoffMarker } from "./conversation/sessionChrome";
import { ConversationHeader } from "./conversation/conversation-header";
import { ConversationComposerDock } from "./conversation/conversation-composer-dock";
import { useEffortKeys } from "../hooks/useEffortKeys";
import {
  DENSITY_BY_CONVERSATION,
  FEED_DENSITY_CYCLE,
  defaultDensity,
} from "../lib/conversationDensity";
import { followRestoredConversation } from "../lib/followRestoredConversation";
import { NewSessionView } from "./conversation/session-controls";
import { useRoleRecipient } from "./ComposeRolePicker";
import { focusComposer } from "../lib/composerControl";
import type {
  ConversationDensity,
  ConversationViewHandle,
  ConversationViewProps,
  Message,
  MessageFeedDensity,
  TimelineItem,
  ToolCallChangeSelection,
} from "./conversation/types";
import { useConversationFileDrop } from "../hooks/useConversationFileDrop";
import { useWorkflowLaunch } from "../hooks/useWorkflowLaunch";
import { usePermissionModeSwitch } from "../hooks/usePermissionModeSwitch";
import { useForkActions } from "../hooks/useForkActions";
import { useTimelineTurns } from "../hooks/useTimelineTurns";
import { useSessionMentions } from "../hooks/useSessionMentions";
import { useNavigatorIndex } from "../hooks/useNavigatorIndex";
import { useToolResultMaps } from "../hooks/useToolResultMaps";
import { useBrowserAndWakeRows } from "../hooks/useBrowserAndWakeRows";
import { useSessionImages } from "../hooks/useSessionImages";
import { useConversationTaskMaps } from "../hooks/useConversationTaskMaps";
import { keyScopeHasFocus } from "../shortcuts/keyOwnership";
import { adjustScrollForResizeRule } from "../lib/virtualList/resizeAdjust";
import { lazyNamed } from "../lib/lazyNamed";
import {
  useTranscriptRowSizing,
  useTranscriptVirtualizerWiring,
  scrollTranscriptToEdge,
  VIRTUAL_PADDING_END,
  type ScrollToEdge,
} from "./conversation/use-transcript-virtualizer";
import {
  useTranscriptScrollController,
  type BranchAnchor,
  type PageAnchor,
  type PaginationProps,
} from "./conversation/use-transcript-scroll-controller";
import { useStickyPromptTracker } from "./conversation/use-sticky-prompt-tracker";
import { useConversationSearch } from "./conversation/use-conversation-search";
import { useConversationPaletteCommands } from "./conversation/use-conversation-palette-commands";
import { useConversationSessionActions } from "./conversation/use-conversation-session-actions";
import { attributeMeasurementsByKey } from "../lib/virtualList/attributeByKey";
import { createScrollHold } from "../lib/virtualList/scrollHold";
import { VLIST_LEGACY } from "../lib/virtualList/legacyFlags";
import { ConversationProviders } from "./conversation/conversation-providers";
import { TranscriptVirtualRows } from "./conversation/transcript-virtual-rows";
import {
  ConversationDropOverlay,
  ConversationEmptyFeed,
  ConversationFeedPreamble,
  ConversationFeedTail,
  ConversationStoryFeed,
  JumpingToMessageToast,
} from "./conversation/conversation-feed-parts";
import {
  createTimelineRowCaches,
  type TimelineRowContext,
} from "./conversation/timeline-row-context";
import {
  firstRenderedRowAtOrAfter,
  renderTimelineRow,
} from "../lib/timeline-rows/timeline-row";
import { useTimelineRowFacts } from "./conversation/use-timeline-row-facts";

const api = _typedApi as any;

const CommentDock = lazyNamed(
  () => import("./comments/CommentDock"),
  "CommentDock",
);

const EMPTY_PENDING: any[] = [];
const EMPTY_MESSAGES: any[] = [];

// The forwardRef render function itself. Never call it as a plain function
// from another component: its hooks would then run on the caller's fiber, and
// Fast Refresh signs the caller, whose own hook list never changes, so an edit
// that adds a hook here keeps the fiber and crashes on the shifted hook slot
// ("Should have a queue"). The dev sizing happens inside the body instead.
const ConversationViewInner = function ConversationView(
  {
    conversation,
    commits = [],
    pullRequests = [],
    backHref,
    backLabel = "Back",
    headerExtra,
    headerLeft,
    headerEnd,
    hasMoreAbove,
    hasMoreBelow,
    isLoadingOlder,
    isLoadingNewer,
    onLoadOlder,
    onLoadNewer,
    onJumpToStart,
    onJumpToEnd,
    onJumpToTimestamp,
    highlightQuery: propHighlightQuery,
    onClearHighlight: propClearHighlight,
    embedded,
    showMessageInput = true,
    composerControl,
    targetMessageId,
    targetNonce,
    isJumpingToTarget,
    onTargetSettled,
    isOwner = true,
    onSendAndAdvance,
    onSendAndDismiss,
    autoFocusInput,
    fallbackStickyContent: rawFallbackStickyContent,
    onBack,
    subHeaderContent,
    hideHeader,
    onSubmitWithIntent,
    onSendOverride,
    composerNode,
    leadNode,
    leadPinned,
    stickyPrompt = true,
    initialDensity,
    foldWorkingTurns: foldAsked = false,
    openAtTop = false,
    composerPlaceholder,
    hostsCommentRail = true,
    hideHeaderTitle,
  }: ConversationViewProps,
  ref: ForwardedRef<ConversationViewHandle>,
) {
  devRenderCount("ConversationView2");
  const renderStart = performance.now();
  // Clean mode is the seat's own setting (anchors.clean_chat): the page asks
  // for it, and the agent's switch says whether its thread reads that way.
  const foldWorkingTurns = useInboxStore(
    (st) => foldAsked && cleanChatOf((st as any).anchors, conversation?._id),
  );
  const fallbackStickyContent = useMemo(
    () => stickyPromptContent(rawFallbackStickyContent),
    [rawFallbackStickyContent],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [userScrolled, setUserScrolled, userScrolledRef, resetUserScrolled] =
    useGuardedBooleanState(false);
  // Unsigned share-link visitors stay at the top until they choose the tail
  // (jump-to-end / scroll-to-bottom). End-follow and the size-reconciler pin
  // would otherwise yank them to the latest message as rows measure in.
  const [guestStayAtTop, _setGuestStayAtTop] = useState(
    () => !!openAtTop && !targetMessageId && !propHighlightQuery,
  );
  const guestStayAtTopRef = useRef(guestStayAtTop);
  const setGuestStayAtTop = useCallback((v: boolean) => {
    guestStayAtTopRef.current = v;
    _setGuestStayAtTop(v);
  }, []);
  const [isNearTop, setIsNearTop, , resetIsNearTop] =
    useGuardedBooleanState(true);
  // Position twin of isNearTop for the bottom edge (200px band). The jump
  // buttons hide inside these bands — the userScrolled gesture latch alone
  // showed the down arrow on a 2px nudge while still parked at the bottom.
  const [isNearBottom, setIsNearBottom, , resetIsNearBottom] =
    useGuardedBooleanState(true);
  const [isScrollable, setIsScrollable] = useGuardedBooleanState(false);
  const resolveDefaultDensity = useCallback(
    (): ConversationDensity => initialDensity ?? defaultDensity(),
    [initialDensity],
  );
  const [density, setDensityState] = useState<ConversationDensity>(
    resolveDefaultDensity,
  );
  const setDensity = useCallback(
    (d: ConversationDensity) => {
      setDensityState(d);
      if (conversation?._id) DENSITY_BY_CONVERSATION.set(conversation._id, d);
    },
    [conversation?._id],
  );
  // Toggling Simple view retunes the open conversation immediately — but only
  // when the user hasn't explicitly picked a density for it (that choice wins).
  const simpleViewPref = useInboxStore((st) =>
    resolveSimpleView(st.clientState.ui),
  );
  // Minimal tucks the schedule, plan and workflow strips under the header
  // away; this preference (session menu, command palette) brings them back.
  const minimalStyle = useInboxStore(
    (st) => resolveVisualStyle(st.clientState.ui) === "minimal",
  );
  const showSessionContext = useInboxStore(
    (st) => st.clientState.ui?.show_session_context === true,
  );
  useWatchEffect(() => {
    if (conversation?._id && DENSITY_BY_CONVERSATION.has(conversation._id))
      return;
    setDensityState(resolveDefaultDensity());
  }, [simpleViewPref]);
  // Feed-rendering density: story/summary swap the feed out entirely, so the
  // virtualizer (and its height cache keys) only ever sees the first three.
  const feedDensity: MessageFeedDensity =
    density === "condensed" || density === "compact" ? density : "full";
  const condensedFeed = feedDensity !== "full";
  // Turn level folding is compact's own. Fold mode hides machine prompts but
  // never a reply: every text the agent wrote stays on screen.
  const foldTurns = feedDensity === "compact";
  // Disclosure state for the condensed/compact feeds. Compact keys by TURN (the
  // first-assistant message id): opening expands the collapsed turn to full.
  // Condensed keys by RECEIPT OWNER (the message whose row carries the chip):
  // opening reveals just that segment's tools, nested under the chip inside the
  // owner's row — nothing above the click changes, so the reader's spot holds.
  // Cleared when the feed density changes (below) and on conversation switch.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const prevFeedDensityRef = useRef(feedDensity);
  if (prevFeedDensityRef.current !== feedDensity) {
    prevFeedDensityRef.current = feedDensity;
    if (expandedGroups.size) setExpandedGroups(new Set());
  }
  const [diffExpanded, setDiffExpanded] = useState(false);
  // Global thinking visibility, off by default — opencode/pi carry real
  // reasoning text that's otherwise noisy in the timeline. Off = ThinkingBlock
  // doesn't render at all. On, each block still opens collapsed to a 2-line
  // preview (ThinkingBlock's own per-message state).
  const [showThinking, setShowThinking] = useState(false);
  const convex = useConvex();
  const convexConvId =
    conversation?._id && isConvexId(conversation._id)
      ? (conversation._id as Id<"conversations">)
      : undefined;
  // Defer non-critical Convex queries one macrotask past a conversation switch so the
  // message list paints before the cascade fires.
  const deferredQueriesEnabled = useDeferUntilSettled(conversation?._id);
  const gitDiffData = useQueryNoThrow(
    api.conversationReads.getConversationGitDiff,
    deferredQueriesEnabled && diffExpanded && convexConvId
      ? { conversation_id: convexConvId, ...shareTokenArg(convexConvId) }
      : "skip",
  ).data;
  const [highlightedMessageId, setHighlightedMessageId] = useState<
    string | null
  >(null);
  const {
    highlightQuery,
    onClearHighlight,
    matchInstances,
    currentMatchIndex,
    setCurrentMatchIndex,
    searchStatus,
    pendingHitRef,
    activeHit,
    setActiveHit,
    activationSeqRef,
    activationTick,
    isLocalSearchOpen,
    localSearchQuery,
    setLocalSearchQuery,
    localSearchInputRef,
    showLocalSearch,
    goToNextMatch,
    goToPrevMatch,
    resetSearch,
  } = useConversationSearch({
    convex,
    convexConvId,
    propHighlightQuery,
    propClearHighlight,
  });
  // "Ask this session" (a, the palette, the menu, or Ask in the search pill).
  const [askOpen, setAskOpen] = useState(false);
  const askInputRef = useRef<HTMLTextAreaElement | null>(null);
  const askConversationId = conversation?._id ? String(conversation._id) : "";
  const openAskPanel = useCallback((focus = true) => {
    setAskOpen(true);
    if (focus) setTimeout(() => askInputRef.current?.focus(), 0);
  }, []);
  const closeAskPanel = useCallback(() => setAskOpen(false), []);
  // `/btw <question>` in the composer: a side answer in the Ask panel, never a
  // message to the agent; the composer keeps focus. A bare `/btw` opens the
  // panel ready to type.
  const handleSideQuestion = useCallback(
    (question: string) => {
      openAskPanel(!question);
      return question ? askSideQuestion(askConversationId, question) : null;
    },
    [askConversationId, openAskPanel],
  );
  const scrollAnchorRef = useRef<number | null>(null); // savedScrollHeight before a loadOlder
  const prevTimelineLengthRef = useRef<number>(0);
  const isNearBottomRef = useRef(true);
  const scrollToBottomFnRef = useRef<() => void>(() => {});
  const lastScrollTopRef = useRef(0);
  // When the reader last moved toward the tail, and whether they hold the
  // scrollbar; only that movement resumes tail-follow (shouldResumeFollow).
  const readerDownAtRef = useRef(0);
  const scrollbarHeldRef = useRef(false);
  const scrollProgressRef = useRef<HTMLDivElement>(null);
  // Not state: it moves on every scroll frame, and only the message rail reads it.
  const [navScrollProgress] = useState(() => createScrollProgressSignal(1));
  const hasScrolledToTarget = useRef(false);
  const [jumpPending, _setJumpPending] = useState<"start" | "end" | null>(null);
  // Synchronous mirror of jumpPending so scroll handlers / effects can read it
  // without going through React state (which lags a render behind).
  const jumpPendingRef = useRef<"start" | "end" | null>(null);
  const setJumpPending = useCallback((v: "start" | "end" | null) => {
    jumpPendingRef.current = v;
    _setJumpPending(v);
  }, []);
  const jumpDirectionRef = useRef<"start" | "end" | null>(null);
  const isPaginatingRef = useRef(false);
  // Armed by a genuine user scroll-up (wheel/touch) and CONSUMED on each
  // older-page load. This is what keeps "scroll to the top → load older" from
  // running away: the virtualizer re-estimates item heights after every prepend,
  // which jerks scrollTop around and re-crosses any position-based trigger band
  // with no user input. A wheel event, by contrast, is only ever produced by the
  // user's hand — never by the virtualizer or a programmatic scroll — so gating
  // on it ties loading to real scrolling. Stop scrolling and loading stops.
  const loadOlderArmedRef = useRef(false);
  // The mirror for the newer direction (target mode only): armed by a genuine
  // wheel-down, consumed per newer-page load. Without it, the virtualizer's
  // end-anchor snapping to the new bottom after each append re-crossed the
  // bottom trigger band and looped through every remaining page.
  const loadNewerArmedRef = useRef(false);
  // Suppresses scroll-triggered pagination while we programmatically move the
  // scroll position (prepend restore, jump-to-edge, initial snap). Holds a
  // deadline timestamp in ms; 0 means inactive. Self-expiring on purpose: a
  // boolean latch could get stuck `true` if its clear (a starved rAF or a
  // throttled background-tab timer) never ran, permanently killing "scroll to
  // top → load older". A deadline can only ever block for a bounded window.
  const paginationCooldownRef = useRef(0);
  // Captured at pagination trigger time (either direction): the topmost visible
  // message element and its exact viewport offset, so we can pin it right back
  // once the page mounts (above for 'older', below for 'newer'). DOM-measured
  // (not virtualizer estimates) → pixel-perfect. Re-captured on every scroll
  // while the page is in flight, so it holds where the reader is when the page
  // lands, not where they were when it was asked for.
  const pageAnchorRef = useRef<PageAnchor | null>(null);
  const paginationPropsRef = useRef<PaginationProps>({
    hasMoreAbove: false,
    hasMoreBelow: false,
    isLoadingOlder: false,
    isLoadingNewer: false,
    onLoadOlder: undefined,
    onLoadNewer: undefined,
  });
  paginationPropsRef.current = {
    hasMoreAbove: !!hasMoreAbove,
    hasMoreBelow: !!hasMoreBelow,
    isLoadingOlder: !!isLoadingOlder,
    isLoadingNewer: !!isLoadingNewer,
    onLoadOlder,
    onLoadNewer,
  };
  const scrollCtxRef = useRef({
    messageCount: 0,
    messagesLen: 0,
    timelineLen: 0,
    loadedStartIndex: 0,
  });
  const knownItemIdsRef = useRef<Set<string>>(new Set());
  const newItemIdsRef = useRef<Set<string>>(new Set());
  const mountTimeRef = useRef(Date.now());
  const [shareSelectionMode, setShareSelectionMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(
    new Set(),
  );
  const chatOn = useTeamFeature("chat");
  const callsAvailable = useCallsAvailable();
  const [isImageLightboxActive, setIsImageLightboxActive] = useState(false);
  const [stickyMsgVisible, setStickyMsgVisible] = useState(false);
  const prevStickyMsgIdRef = useRef<string | null>(null);
  const prevStickyIdxRef = useRef<number | null>(null);
  const stickyGapRef = useRef<{ prevIdx: number } | null>(null);
  const dismissedStickyIdsRef = useRef<Set<string>>(new Set());
  const stickyElRef = useRef<HTMLDivElement>(null);
  // Last measured card height. The card unmounts while hidden, and the
  // next-prompt test must keep using its height then, or hide/show alternate.
  const stickyHeightRef = useRef(0);
  const stickyPrefDisabled = useInboxStore(
    (s) => s.clientState.ui?.sticky_headers_disabled ?? false,
  );
  const stickyDisabled = stickyPrefDisabled || !stickyPrompt;
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const headerRef = useRef<HTMLElement>(null);
  const modernStyle = useIsModernStyle();
  // Subagents carry parent_conversation_id; visible children (agent-team
  // teammates, spawns) carry spawned_by_conversation_id. The header chip and
  // the overflow menu row both link here, so folding the chip loses nothing.
  const parentLinkId =
    conversation?.parent_conversation_id ||
    (conversation as any)?.spawned_by_conversation_id;
  // The unified session control panel behind the header badge (model, effort,
  // switch, fork, hand off). Controlled here so the overflow menu's one row
  // opens the same panel instead of duplicating it.
  const [sessionControlOpen, setSessionControlOpen] = useState(false);
  const handedOffFrom = conversation?.handed_off_from_details ?? null;
  const handedOffTo = conversation?.handed_off_to_details ?? null;
  const [headerHeight, setHeaderHeight] = useState(32);
  const messageInputRef = useRef<HTMLDivElement>(null);
  const [messageInputHeight, setMessageInputHeight] = useState(0);
  const [initialScrollDone, setInitialScrollDone] = useState(false);

  // Conversation transition: reset per-session state when staying mounted
  // across session switches (no key-based remount). Tracked by the STABLE
  // identity (session_id), not _id: an optimistic fork/create rekeys its row
  // from a stub id to the real Convex id ~1s after creation, and keying this
  // reset on _id treated that pure id-correction as a fresh conversation —
  // wiping scroll/density/expansion state and re-running the snap-to-bottom
  // layout effect, the "flash + scroll up" a beat after forking. session_id is
  // preserved verbatim across the rekey (the daemon resumes by it), so the same
  // logical conversation keeps one key while a real switch still changes it.
  const stableConvKey = conversation?.session_id ?? conversation?._id;
  const [_trackedConvId, _setTrackedConvId] = useState(stableConvKey);
  if (_trackedConvId !== stableConvKey) {
    _setTrackedConvId(stableConvKey);
    resetUserScrolled(false);
    setGuestStayAtTop(false);
    resetIsNearTop(true);
    resetIsNearBottom(true);
    setDensityState(
      (conversation?._id && DENSITY_BY_CONVERSATION.get(conversation._id)) ||
        resolveDefaultDensity(),
    );
    setExpandedGroups(new Set());
    setDiffExpanded(false);
    setShowThinking(false);
    setHighlightedMessageId(null);
    resetSearch();
    setShareSelectionMode(false);
    setSelectedMessageIds(new Set());
    setIsImageLightboxActive(false);
    setStickyMsgVisible(false);
    navScrollProgress.seed(1);
    setInitialScrollDone(false);
    isNearBottomRef.current = true;
    lastScrollTopRef.current = 0;
    prevTimelineLengthRef.current = 0;
    scrollAnchorRef.current = null;
    hasScrolledToTarget.current = false;
    setJumpPending(null);
    jumpDirectionRef.current = null;
    isPaginatingRef.current = false;
    paginationCooldownRef.current = 0;
    scrollCtxRef.current = {
      messageCount: 0,
      messagesLen: 0,
      timelineLen: 0,
      loadedStartIndex: 0,
    };
    knownItemIdsRef.current = new Set();
    newItemIdsRef.current = new Set();
    mountTimeRef.current = Date.now();
    prevStickyMsgIdRef.current = null;
    prevStickyIdxRef.current = null;
    stickyGapRef.current = null;
    dismissedStickyIdsRef.current = new Set();
    // A settle-watcher from the previous conversation corrects against stale
    // data-index rows — kill it before the new conversation paints.
    cancelActiveItemSettle();
  }

  // Reset scroll target tracking when the jump request changes — a new message
  // id, or a new nonce for the same id (clicking "jump to the ask" twice).
  const _targetReqKey = `${targetNonce ?? ""}:${targetMessageId ?? ""}`;
  const [_trackedTargetReq, _setTrackedTargetReq] = useState(_targetReqKey);
  if (_trackedTargetReq !== _targetReqKey) {
    _setTrackedTargetReq(_targetReqKey);
    if (targetMessageId) {
      hasScrolledToTarget.current = false;
    }
  }
  // The settle outlives the render that started it; it reports to the latest host callback.
  const onTargetSettledRef = useRef(onTargetSettled);
  onTargetSettledRef.current = onTargetSettled;

  // A link to a conversation this tab opened through its share link presents
  // that link again (a guest going from a worker back to its parent).
  const convLink = useCallback((id: string) => {
    const token = getShareTokenScope(id);
    return `/conversation/${id}${token ? `?share=${encodeURIComponent(token)}` : ""}`;
  }, []);

  const pinToProfile = useMutation(api.conversationSharing.pinToProfile);
  const unpinFromProfile = useMutation(
    api.conversationSharing.unpinFromProfile,
  );
  // Session-control commands (fork/restart/repair/rewind/sendKeys/sendEscape)
  // route through the local-first convCommand action — optimistic + dispatch
  // outbox — instead of direct useMutation. The command strings map to Convex
  // mutations via SESSION_COMMANDS in convex/dispatch.ts.
  const convCommand = useInboxStore((s) => s.convCommand);
  // Durable send via the dispatch outbox (survives reload mid-send).
  const sendInlineMessage = useInboxStore((s) => s.sendMessage);

  const addOptimisticMsg = useInboxStore((s) => s.addOptimisticMessage);
  const moveDraft = useInboxStore((s) => s.moveDraft);
  const navigateToSession = useInboxStore((s) => s.navigateToSession);
  const injectSession = useInboxStore((s) => s.injectSession);
  const optimisticForkChildren = useInboxStore((s) => s.optimisticForkChildren);

  const { user: currentUser } = useCurrentUser();
  const effectiveIsOwner = isOwner;
  // The session's own questions (AskUserQuestion, plan approval) are answered
  // by the runner's daemon: their controls are live only for the people the
  // server lets command it (commandsSession), never for a team viewer.
  const canAnswerSession = viewerCommandsSession(
    conversation as any,
    currentUser?._id,
  );
  // A teammate's press on a question or a permission becomes a proposal the
  // owner submits; the owner sees those proposals on the same cards
  // (components/conversation/teamProposals, convex teamSuggestions.ts).
  const proposalConvId =
    conversation?._id && isConvexId(String(conversation._id))
      ? String(conversation._id)
      : null;
  const proposalRole = !proposalConvId
    ? null
    : canAnswerSession
      ? ("owner" as const)
      : ((conversation as any)?.access_level === "team" &&
            !["summary", "minimal", "private"].includes(
              (conversation as any)?.team_visibility,
            )) ||
          (conversation as any)?.access_level === "owner"
        ? ("teammate" as const)
        : null;
  const proposalOwnerName =
    (conversation as any)?.user?.name ||
    (conversation as any)?.user?.email?.split("@")[0] ||
    "the owner";
  const teamProposals = useMemo<TeamProposalRole>(
    () =>
      proposalConvId && proposalRole
        ? {
            conversationId: proposalConvId,
            role: proposalRole,
            ownerName: proposalOwnerName,
          }
        : null,
    [proposalConvId, proposalRole, proposalOwnerName],
  );
  // Permission prompts are the runner's alone to answer; anyone else who
  // sees them (a teammate, the owner of a session another account runs)
  // proposes, and keeps their composer.
  const isRunner =
    !!currentUser?._id &&
    String((conversation as any)?.user_id) === String(currentUser._id);
  const permissionRole =
    !proposalConvId || !currentUser?._id
      ? null
      : isRunner
        ? ("runner" as const)
        : ("proposer" as const);
  useSyncPendingSuggestions(
    proposalConvId ?? "",
    proposalRole === "owner",
    currentUser?._id ? String(currentUser._id) : null,
  );
  useSyncMyTeamSuggestions(
    proposalConvId ?? "",
    currentUser?._id ? String(currentUser._id) : null,
    !!proposalConvId && !isRunner,
  );
  // Per-message sender attribution, through lib/messageSender so the bubbles,
  // the sticky banner and the message navigator name the same person. A user
  // message carries from_user_id (team sends into a teammate's daemon, fork
  // replies, and the owner's own rows on newer clients); it resolves against
  // the cached team roster, falling back to a wrapper's name, then the owner.
  const senderContext = useSenderContext({
    id: conversation?.user_id ? String(conversation.user_id) : null,
    name: conversation?.user?.name || conversation?.user?.email?.split("@")[0],
    image: conversation?.user?.avatar_url,
  });
  // Locally-created optimistic rows have no server from_user_id yet, but the
  // sender is by definition the viewer. `wireFrom` is the name a direct send's
  // wrapper carries.
  const resolveMsgSender = useCallback(
    (msg: Message, wireFrom?: string) =>
      resolveMessageSender(
        {
          fromUserId: msg.from_user_id ? String(msg.from_user_id) : undefined,
          wireFrom,
          pending: !!(msg._isOptimistic || msg._isQueued),
        },
        senderContext,
      ),
    [senderContext],
  );
  // Width reserved on the right by the teammate comment rail (per-conversation, so
  // multiple tab panes don't fight). Pads the transcript/composer and nudges the
  // scroll affordances left so nothing hides under the panel.
  // A host that docks the rail itself makes room for it outside this view.
  const commentRailW = useInboxStore((s) =>
    conversation && hostsCommentRail
      ? (s.commentRailWidth[conversation._id] ?? 0)
      : 0,
  );
  // Pipe this conversation's comment thread into the inbox cache once; the dock
  // and the inline per-message threads all read from the store.
  useConversationCommentsSync(conversation?._id?.toString());
  useSyncQuoteDrafts(conversation?._id?.toString());
  // Git activity for this conversation: the feeder subscribes, the store keeps
  // the rows, and the timeline memo below reads them. Same shape as comments.
  useSyncConversationExternalEvents(conversation?._id?.toString());
  const effectiveConversationId = conversation?._id;
  const convIdForEvents = conversation?._id?.toString();
  // Only this conversation's own events: the ones the daemon attributed to it
  // (the one live session in the checkout, or the transcript that printed the
  // sha) and the PR events of the PR it shepherds. Never the team's.
  const externalEventsWhere = useMemo(
    () =>
      convIdForEvents
        ? (e: ExternalEventRecord) =>
            e.conversation_id === convIdForEvents && !isQuietExternalEvent(e)
        : () => false,
    [convIdForEvents],
  );
  const conversationExternalEvents = useExternalEvents(
    externalEventsWhere,
    externalEventsOldestFirst,
  );
  const handleSendInlineMessage = useCallback(
    async (content: string) => {
      if (!conversation || !effectiveConversationId) return;
      const clientId = addOptimisticMsg(effectiveConversationId, content);
      setUserScrolled(false);
      requestAnimationFrame(() => scrollToBottomFnRef.current());
      sendInlineMessage(effectiveConversationId, content, undefined, clientId);
    },
    [
      conversation,
      effectiveConversationId,
      sendInlineMessage,
      addOptimisticMsg,
      setUserScrolled,
    ],
  );
  // Narrow subscription: this monolith only reads agent_status, permission_mode,
  // session_id, is_connected, tmux_session and team_id from the session row — but
  // the row's identity churns every ~1s heartbeat (updated_at / last_heartbeat /
  // is_idle overlay). Subscribing to the whole row re-rendered the entire
  // ConversationView (~120ms) on every heartbeat for a LIVE session. A shallow compare
  // re-renders only when one of these six fields actually changes.
  const managedSession = useManagedSessionFields(effectiveConversationId);
  const isSessionLive = !!managedSession?.is_connected;
  // The command palette's "Copy tmux attach command" — the same gesture as the
  // header pill's copy button, so it copies the same command for the same machine.
  const { copyAttach: copyTmuxAttach } = useAttachCopy(
    managedSession?.tmux_session,
    conversation?._id?.toString(),
  );
  // Store-fed (hooks/useSyncWorkflows): the gate banner paints from the cached
  // run on the first frame; the feeder keeps it live.
  const workflowRun = useWorkflowRun(
    deferredQueriesEnabled && conversation?.workflow_run_id
      ? conversation.workflow_run_id
      : null,
  ) as
    | {
        _id: string;
        status: string;
        gate_prompt?: string;
        gate_choices?: Array<{ key: string; label: string; target: string }>;
        gate_response?: string | null;
      }
    | null
    | undefined;
  const {
    handleGateChoice,
    handleGateRespond,
    showWorkflow,
    setShowWorkflow,
    selectedWorkflowId,
    setSelectedWorkflowId,
    workflows,
    handleWorkflowLaunch,
  } = useWorkflowLaunch({ workflowRun, conversation });
  // Claude Code owns the shift+tab cycle (it changed when auto mode arrived,
  // and bypass is only in it when the launch enabled it), so the client never
  // predicts where a press lands: the daemon presses, reads the mode back off
  // the pane, and publishes it. Until that lands the pill pulses: "switching"
  // is derived from the mode the request started on still being the live
  // mode, so it ends in the render the observed mode arrives, with a bounded
  // fallback for a press the daemon could not honour.
  const effectiveMode = managedSession?.permission_mode || "default";
  const { handleCycleMode, modeSwitching } = usePermissionModeSwitch({
    effectiveMode,
    conversation,
    effectiveIsOwner,
    convexConvId,
    convCommand,
  });
  const forkSelectedIndex = useForkNavigationStore((s) => s.selectedIndex);
  useWatchEffect(() => {
    if (!conversation || !effectiveIsOwner || conversation.status !== "active")
      return;
    // Shift+Tab is also how a keyboard moves focus back. From any focused
    // field or control it does that; the composer takes the chord in its own
    // key handler. Here it is taken only while nothing holds focus and the
    // person's last click or key was in THIS pane, so a second mounted pane
    // never cycles too.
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
  }, [conversation, effectiveIsOwner, handleCycleMode]);
  const messagesFromConv = conversation?.messages;
  const messages = useMemo<Message[]>(() => {
    if (!messagesFromConv) return EMPTY_MESSAGES;
    // Context-only import truncation notices are never user-facing. Rows synced by
    // older CLIs still carry them; drop here (some() guard keeps the common-case
    // array identity stable).
    const base = messagesFromConv.some(
      (m) => m.role === "user" && isContextOnlyUserMessage(m.content),
    )
      ? messagesFromConv.filter(
          (m) => !(m.role === "user" && isContextOnlyUserMessage(m.content)),
        )
      : messagesFromConv;
    // A real (JSONL) AskUserQuestion tool call carries full fidelity. During the
    // brief race before its tool_use is detected, the daemon may also emit a
    // synthetic `interactive-prompt-` scrape of the same on-screen menu — a
    // degraded duplicate that should be hidden. But that duplication only happens
    // when the two land within seconds of each other. TUI slash menus (/model,
    // /agents, …) are *only ever* synthetic and have no JSONL counterpart, so a
    // conversation-global "drop all synthetic polls" filter wrongly erases them.
    // Suppress a synthetic poll only when a real AUQ sits near it in time.
    const withoutProseTwins = dropScrapedProseTwins(base);

    const realAskTimes = withoutProseTwins
      .filter(
        (m) =>
          m.tool_calls?.some((tc) => isAskTool(tc.name)) &&
          !m.message_uuid?.startsWith("interactive-prompt-"),
      )
      .map((m) => m.timestamp);
    if (realAskTimes.length === 0) return withoutProseTwins;
    const DUP_WINDOW_MS = 2 * 60_000;
    return withoutProseTwins.filter((m) => {
      if (!m.message_uuid?.startsWith("interactive-prompt-")) return true;
      return !realAskTimes.some(
        (rt) => Math.abs(rt - m.timestamp) <= DUP_WINDOW_MS,
      );
    });
  }, [messagesFromConv]);

  const messageAuthors = useMemo(
    () => messageAgentTypes(messages, conversation?.agent_type),
    [messages, conversation?.agent_type],
  );

  // Most clients redact thinking server-side now — only opencode (and
  // occasionally pi) still send real reasoning text. Only surface the
  // toggle/shortcut when this conversation actually has some, loaded window
  // included, so the menu doesn't carry a dead entry for everyone else.
  const hasAnyThinking = useMemo(
    () =>
      messages.some(
        (m) =>
          m.role === "assistant" &&
          !!m.thinking &&
          m.thinking.trim().length > 0,
      ),
    [messages],
  );

  const agentNameToChildMap = useMemo(() => {
    const entries = conversation?.agent_name_entries;
    if (Array.isArray(entries)) {
      const map: Record<string, string> = {};
      for (const [name, childId] of entries) {
        if (typeof name !== "string" || typeof childId !== "string") continue;
        map[name] = childId;
      }
      return map;
    }
    return conversation?.agent_name_map as Record<string, string> | undefined;
  }, [conversation?.agent_name_entries, conversation?.agent_name_map]);

  const addOptimisticFork = useInboxStore((s) => s.addOptimisticFork);
  const pruneOptimisticForks = useInboxStore((s) => s.pruneOptimisticForks);
  const preloadForkSessions = useInboxStore((s) => s.preloadForkSessions);

  const forkPointMap = useMemo(() => {
    const map: Record<string, Array<ForkChild>> = {};
    // Forks recorded against a message the timeline hides (a "No response
    // requested." stub) re-anchor to the nearest earlier message that renders
    // branch chips (user/assistant blocks) — chips render attached to their
    // anchor, so a hidden anchor would make the branch invisible everywhere.
    const reanchor: Record<string, string> = {};
    let lastVisibleUuid: string | undefined;
    for (const m of (conversation?.messages || []) as Message[]) {
      if (!m.message_uuid) continue;
      if (isHiddenStubMessage(m)) {
        if (lastVisibleUuid) reanchor[m.message_uuid] = lastVisibleUuid;
      } else if (canAnchorForkChips(m)) {
        lastVisibleUuid = m.message_uuid;
      }
    }
    // Each fork is stamped with the line it was forked from: children came off
    // this conversation, siblings off its parent. The chip row derives the
    // origin line's post-fork size from that stamp (BranchSelector).
    const thisId = conversation?._id?.toString();
    const parentId = conversation?.forked_from?.toString();
    const allForks: ForkChild[] = [
      ...(conversation?.fork_children || []).map(
        (f) => ({ ...f, origin_id: thisId }) as ForkChild,
      ),
      ...(conversation?.fork_siblings || []).map(
        (f) => ({ ...f, origin_id: parentId }) as ForkChild,
      ),
      ...optimisticForkChildren,
    ];
    const seen = new Set<string>();
    for (const fork of allForks) {
      if (seen.has(fork._id)) continue;
      seen.add(fork._id);
      if (fork.parent_message_uuid) {
        const anchor =
          reanchor[fork.parent_message_uuid] ?? fork.parent_message_uuid;
        if (!map[anchor]) map[anchor] = [];
        map[anchor].push(fork);
      }
    }
    return map;
  }, [
    conversation?._id,
    conversation?.forked_from,
    conversation?.fork_children,
    conversation?.fork_siblings,
    conversation?.messages,
    optimisticForkChildren,
  ]);

  useWatchEffect(() => {
    if (!conversation?.fork_children) return;
    const serverIds = new Set(conversation.fork_children.map((f) => f._id));
    pruneOptimisticForks(serverIds);
  }, [conversation?.fork_children, pruneOptimisticForks]);

  // Branch chips are listed straight from the server fork metadata, independent of
  // the local cache. Seed every accessible branch (children, siblings, and the
  // parent) into the store the moment we have that metadata, so clicking any chip
  // is an instant local switch instead of a getConversation fetch-and-spin. The
  // server already filtered these to forks the viewer can open, so preloading can't
  // surface a private session. Gap-fill only — live rows are never downgraded.
  useWatchEffect(() => {
    if (conversation?.fork_children?.length) {
      preloadForkSessions(
        conversation.fork_children as ForkChild[],
        conversation._id?.toString(),
      );
    }
    if (conversation?.fork_siblings?.length) {
      preloadForkSessions(
        conversation.fork_siblings as ForkChild[],
        conversation.forked_from?.toString(),
      );
    }
    const ffd = conversation?.forked_from_details;
    if (ffd?.conversation_id) {
      // Pass the triage fields through: a stashed/dismissed parent must seed
      // as such, or it flashes into the inbox as an active card at boot.
      preloadForkSessions([
        {
          _id: ffd.conversation_id.toString(),
          title: ffd.title || "Parent session",
          inbox_dismissed_at: ffd.inbox_dismissed_at,
          inbox_stashed_at: ffd.inbox_stashed_at,
          inbox_killed_at: ffd.inbox_killed_at,
          inbox_pinned_at: ffd.inbox_pinned_at,
        },
      ]);
    }
  }, [
    conversation?.fork_children,
    conversation?.fork_siblings,
    conversation?.forked_from_details,
    conversation?._id,
    conversation?.forked_from,
    preloadForkSessions,
  ]);

  const activeBranchId = conversation?.forked_from
    ? conversation._id.toString()
    : null;

  const handleStartShareSelection = useCallback((messageId: string) => {
    setShareSelectionMode(true);
    setSelectedMessageIds(new Set([messageId]));
  }, []);

  // Sharing messages by link is the owner's to do (the server refuses anyone
  // else), so the control exists only for them.
  const startShareSelection = isOwner ? handleStartShareSelection : undefined;

  const handleToggleMessageSelection = useCallback((messageId: string) => {
    setSelectedMessageIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  }, []);

  const handleCloseShareSelection = useCallback(() => {
    setShareSelectionMode(false);
    setSelectedMessageIds(new Set());
  }, []);

  const toolCallChangeSelectionMap = useMemo(() => {
    const fileChanges = extractFileChanges(messages as any);
    const map: Record<string, ToolCallChangeSelection> = {};
    for (const change of fileChanges) {
      const key = change.toolCallId || change.id;
      const existing = map[key];
      if (!existing) {
        map[key] = {
          index: change.sequenceIndex,
          range: {
            start: change.sequenceIndex,
            end: change.sequenceIndex,
          },
        };
        continue;
      }
      existing.index = change.sequenceIndex;
      existing.range.end = change.sequenceIndex;
    }
    return map;
  }, [messages]);

  // Store-fed (hooks/useSyncPendingPermissions): the permission stack paints
  // from cached rows on the first frame; a resolved request leaves the store
  // (and disk) on the next push.
  const pendingPermissionsRaw = usePendingPermissions(
    conversation?._id && isConvexId(conversation._id) ? conversation._id : null,
    deferredQueriesEnabled,
    permissionRole === "proposer",
  );
  const pendingPermissions = pendingPermissionsRaw?.filter(
    (p: any) =>
      (p.kind === "permission" && !PERMISSION_SKIP_TOOLS.has(p.tool_name)) ||
      p.question?.type === "form" ||
      p.question?.type === "url",
  );
  // A prompt takes the runner's composer's place until it is answered; a
  // teammate cannot answer it, so their composer stays (and they propose).
  const permissionsHoldComposer =
    !!(pendingPermissions && pendingPermissions.length > 0) &&
    permissionRole !== "proposer";
  const hasAskUserQuestion =
    pendingPermissionsRaw?.some((p: any) => isAskTool(p.tool_name)) ?? false;
  // A `cast decide` ask renders as a card inside the pane: blocking owns the
  // pane, advisory docks above the composer (SessionDecisionCard). The queue
  // supplies a stepper — and, for a poll/permission card, the item itself.
  const decisionStepper = useContext(DecisionStepperContext);
  const pendingDecisions = usePendingDecisionItems(
    conversation?._id && isConvexId(conversation._id) ? conversation._id : null,
  );
  const pendingDecision = pendingDecisions[0] ?? null;
  const decisionItem = pendingDecision ?? decisionStepper?.item ?? null;
  const forkSetSelectedIndex = useForkNavigationStore(
    (s) => s.setSelectedIndex,
  );
  // Branch map open-state. One surface: a command-palette-style popover anchored
  // above the message input. Ctrl+B / the header icon open it at the branch
  // tree (mapDrill = null); double-Esc opens it drilled into the current
  // branch's messages (mapDrill = current conversation id).
  const [treePopoverOpen, setTreePopoverOpen] = useState(false);
  const [mapDrill, setMapDrill] = useState<string | null>(null);

  const timelineRef = useRef<any[]>([]);
  // "Send and stash" outside the inbox queue (the conversation page, a stage
  // pane): the queue passes its own handler with its advance logic; here the
  // viewer's own session simply hides after the send. Guests and non-owners
  // can't triage, so they get no button.
  const sendAndStashConvId = conversation?._id;
  const sendAndStashFallback = useMemo(
    () =>
      isOwner && sendAndStashConvId
        ? () => animatedHideSession(sendAndStashConvId, "stash")
        : undefined,
    [isOwner, sendAndStashConvId],
  );

  const isForkLoading = false;
  const [loadingBranchId, setLoadingBranchId] = useState<string | null>(null);

  // Pending messages: read directly so they ALWAYS render, regardless of what
  // setMessages/mergeMessages/buildCompositeTimeline do to the server message arrays.
  const pendingConvId = effectiveConversationId || conversation?._id || "";
  const pendingMsgs = useInboxStore(
    (s) => s.pendingMessages[pendingConvId] ?? EMPTY_PENDING,
  );
  // Server-side pending row — the SAME pending_messages rail a human web send uses. The local
  // optimistic queue above only exists in the browser that hit Send; this surfaces a queued
  // message to EVERY viewer, and to CLI-originated `cast send`s that no browser optimistically
  // rendered, so it shows as pending immediately (before the JSONL echo) instead of nothing.
  const serverPending = usePendingMessageStatus(
    isConvexId(pendingConvId) ? pendingConvId : null,
  );
  // Slack-style "New" divider anchor: "seen up to" advances only when you leave
  // a session, so it holds steady for the whole visit. Everything strictly after
  // it arrived while you were away.
  const unreadAnchorAt = useInboxStore(
    (s) => s._seenUpToAt[pendingConvId] ?? 0,
  );
  // The server-backed read mark, which is a different thing from the divider
  // above: the divider is where THIS device stopped reading, the ack is what
  // clears the card's unread dot on every device. Presence-gated inside.
  useAckActiveConversation(pendingConvId);
  // Upper bound for the "New" divider — the moment you last focused this
  // session (re-stamped on every entry, including window-focus). Messages newer
  // than this arrived while you were here watching and must not be split off.
  const enteredAt = useInboxStore((s) => s._lastViewedAt[pendingConvId] ?? 0);

  // Commits and pull requests linked to this session but made outside the
  // transcript: a push the webhook matched to it, a commit the daemon
  // published from its checkout, a PR opened from a terminal on its branch.
  // The ones a shell call here produced already render on that call, so they
  // are left out; what remains earns a card of its own in the timeline.
  const gitLinkConversationId = conversation?._id
    ? String(conversation._id)
    : undefined;
  useSyncConversationCommits(gitLinkConversationId);
  useSyncConversationPullRequests(gitLinkConversationId);
  useSyncConversationPullRequestLinks(gitLinkConversationId);
  const linkedCommits = useConversationCommits(gitLinkConversationId);
  const linkedPullRequests = useConversationPullRequests(gitLinkConversationId);
  const transcriptOutcomes = useMemo(
    () => transcriptGitOutcomes(messages as any),
    [messages],
  );
  const outsideCommits = useMemo(
    () =>
      linkedCommits.filter(
        (c: any) =>
          typeof c.sha === "string" &&
          !madeInTranscript(c.sha, transcriptOutcomes.commitShas),
      ),
    [linkedCommits, transcriptOutcomes],
  );
  const outsidePullRequests = useMemo(
    () =>
      linkedPullRequests.filter(
        (p: any) =>
          !transcriptOutcomes.prRefs.has(`${p.repository}#${p.number}`),
      ),
    [linkedPullRequests, transcriptOutcomes],
  );
  const allCommits = useMemo(
    () => (outsideCommits.length ? [...commits, ...outsideCommits] : commits),
    [commits, outsideCommits],
  );
  const allPullRequests = useMemo(
    () =>
      outsidePullRequests.length
        ? [...pullRequests, ...outsidePullRequests]
        : pullRequests,
    [pullRequests, outsidePullRequests],
  );

  const timeline: TimelineItem[] = useMemo(() => {
    const base = buildCompositeTimeline(
      messages,
      allCommits,
      allPullRequests,
      conversationExternalEvents,
      { hasMoreAbove, hasMoreBelow },
    ) as TimelineItem[];
    // Guaranteed render: append any pending messages not already in the timeline.
    // This is the ONLY merge point — the store never mixes pending into messages[].
    const seen = new Set<string>();
    const seenContent = new Map<string, number>();
    const said = (content: string, at: number) => {
      const norm = normalizePendingContent(content);
      seenContent.set(norm, Math.max(seenContent.get(norm) ?? -Infinity, at));
    };
    let newestServerTs = 0;
    for (const item of base) {
      if (item.type === "message") {
        const m = item.data as any;
        seen.add(m._id);
        if (m.client_id) seen.add(m.client_id);
        if (m.role === "user" && m.content) said(m.content, m.timestamp);
        if (
          !m._isOptimistic &&
          !m._isQueued &&
          !m._isFailed &&
          m.timestamp > newestServerTs
        )
          newestServerTs = m.timestamp;
      }
    }
    const toAdd: any[] = pendingMsgs.filter((m: any) => {
      if (seen.has(m._id) || (m._clientId && seen.has(m._clientId)))
        return false;
      // Slash commands: the daemon can't always carry a client_id across the pending
      // "/cmd args" → synced tag-form echo, so also drop a pending command whose canonical
      // content already rendered as a synced message (prevents the command showing twice).
      if (m.role === "user" && m.content) {
        const norm = normalizePendingContent(m.content);
        if (
          norm.startsWith("/") &&
          (seenContent.get(norm) ?? -Infinity) >= m.timestamp - ECHO_SKEW_MS
        )
          return false;
      }
      return true;
    });
    for (const m of toAdd) if (m.content) said(m.content, m.timestamp);
    // Server-side pending rows: every queued message, whichever device or CLI sent it
    // (serverPendingBubbles).
    toAdd.push(
      ...serverPendingBubbles(serverPending, {
        seen,
        seenContent,
        local: toAdd,
        newestServerTs,
        atLiveTail: !hasMoreBelow,
        normalize: normalizePendingContent,
      }),
    );
    return mergeTimelineMessages(base, toAdd) as TimelineItem[];
  }, [
    messages,
    allCommits,
    allPullRequests,
    conversationExternalEvents,
    pendingMsgs,
    serverPending,
    pendingConvId,
    hasMoreAbove,
    hasMoreBelow,
  ]);
  timelineRef.current = timeline;
  scrollCtxRef.current = {
    messageCount: conversation?.message_count || messages.length,
    messagesLen: messages.length,
    timelineLen: timeline.length,
    loadedStartIndex: conversation?.loaded_start_index ?? 0,
  };

  // One card per workflow run: fork copies and transcript round-trips can leave
  // several messages carrying the same run anchor (with or without the
  // workflow_event subtype). The first occurrence owns the card; the rest
  // render nothing.
  const wfRunCardOwner = useMemo(() => {
    const owner = new Map<string, string>();
    for (const item of timeline) {
      if (item.type !== "message") continue;
      const m = item.data as Message;
      if (m.role !== "assistant") continue;
      const ev = parseWorkflowEventContent(m.content);
      if (ev?.__wf === "workflow_run" && ev.run_id && !owner.has(ev.run_id))
        owner.set(ev.run_id, m._id);
    }
    return owner;
  }, [timeline]);

  // Index of the first timeline item that arrived while you were away — newer
  // than your last leave (`unreadAnchorAt`) but no newer than your last focus
  // (`enteredAt`). The "New" divider renders above this row; -1 = nothing new
  // (first-ever visit, or everything unseen actually arrived live this visit).
  const firstUnseenIndex = useMemo(
    () =>
      computeNewDividerIndex(timeline, unreadAnchorAt, enteredAt, (item) => {
        if (item.type !== "message") return false;
        const m = item.data as Message;
        if (m.role !== "user") return false;
        const me = (currentUser as any)?._id;
        if (!me) return false;
        return (
          resolveMsgSender(m, directUserOf((m.content ?? "").trim())?.from)
            .key === String(me)
        );
      }),
    [timeline, unreadAnchorAt, enteredAt, currentUser, resolveMsgSender],
  );
  // Handoff markers, drawn the same way: each transfer sits above the first
  // row at or after the moment it happened, with the assigner's note under
  // the rule. A session handed over after its last message (the usual case:
  // a finished thread passed on) anchors below the final row instead — index
  // timeline.length. Every viewer sees every handoff; the assignee's own
  // "Got it" strip is the header banner.
  const ownersApi = useOwnersFromStore(pendingConvId);
  const handoffMeId = ownersApi.currentUser?._id?.toString?.();
  const handoffsByIndex = useMemo(() => {
    const byIndex = new Map<number, HandoffInfo[]>();
    if (timeline.length === 0) return byIndex;
    for (const h of ownersApi.handoffs) {
      const idx = timeline.findIndex((it) => it.timestamp >= h.at);
      const at = idx === -1 ? timeline.length : idx;
      byIndex.set(at, [...(byIndex.get(at) ?? []), h]);
    }
    return byIndex;
  }, [timeline, ownersApi.handoffs]);
  const handoffRulesAt = (index: number) =>
    handoffsByIndex
      .get(index)
      ?.map((h) => (
        <HandoffMarker key={`${h.to}:${h.at}`} handoff={h} meId={handoffMeId} />
      ));

  const populateInputRef = useRef<
    ((text: string, opts?: { append?: boolean }) => void) | null
  >(null);
  const {
    handleForkFromMessage,
    forkHandler,
    handleForkFromBranch,
    handleForkReply,
    forkTailHandler,
  } = useForkActions({
    injectSession,
    conversation,
    addOptimisticFork,
    currentUser,
    hasMoreAbove,
    convCommand,
    timelineRef,
    populateInputRef,
    addOptimisticMsg,
    sendInlineMessage,
  });
  // Bridge for the quote/comment review UI: lets MessageReview, the selection
  // toolbar, and the review bar push text into the composer without prop-drilling.
  const {
    dropFilesRef,
    isDragging,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  } = useConversationFileDrop({ anyFile: true });

  // Rewind/fork navigator reads the same cached list (populated by
  // useConversationMessages), gated to owners of an active session since
  // rewinding only applies there.
  const cachedUserMessages = useInboxStore((s) =>
    conversation?._id ? s.userMessages[conversation._id] : undefined,
  );
  // Escape in an empty composer interrupts the agent. Every press on an owned,
  // active conversation is forwarded and paints the "user interrupted" line at
  // once (convCommand's optimistic branch). The web does NOT judge whether the
  // agent is mid-turn: its live status is a windowed overlay that goes stale,
  // and a press dropped on a stale "idle" never reached the agent at all. The
  // daemon holds the facts and decides (cli/src/escapeInterrupt.ts); the press
  // time rides along so an Escape aimed at the previous turn cannot cancel the
  // one a queued message started after the press (the 2026-08-28 race).
  const sendEscape = useSessionEscape(convexConvId, {
    active: conversation?.status === "active",
    isOwner: effectiveIsOwner,
  });
  const handleSendEscape = useCallback(() => {
    if (!sendEscape()) return;
    setUserScrolled(false);
    requestAnimationFrame(() => scrollToBottomFnRef.current());
  }, [sendEscape, setUserScrolled]);

  const sentRouter = useRouter();
  const handleMessageSent = useCallback(() => {
    // A send that starts a new project opens the project's page.
    const projectKey = conversation?._id
      ? newProjectStartedBy(conversation._id)
      : null;
    if (projectKey) sentRouter.push(newProjectHref(projectKey));
    setUserScrolled(false);
    requestAnimationFrame(() => scrollToBottomFnRef.current());
  }, [setUserScrolled, conversation?._id, sentRouter]);

  // Double-Esc opens the unified branch map drilled straight into the current
  // branch's messages (the old standalone navigator is retired into the map).
  const mapClosedAtRef = useRef(0);
  const closeMap = useCallback(() => {
    mapClosedAtRef.current = Date.now();
    setTreePopoverOpen(false);
  }, []);
  // The map belongs to the session it was opened on: moving to another
  // session closes it, or it would sit over that one listing the last
  // session's messages.
  useWatchEffect(() => {
    setTreePopoverOpen(false);
  }, [stableConvKey]);
  const handleOpenNavigator = useCallback(() => {
    if (!isOwner || !conversation?._id) return;
    // Escape pressed again and again to get out closes the map on the first
    // press; the presses after it are still leaving, never a new double press
    // that opens it again.
    if (Date.now() - mapClosedAtRef.current < 600) return;
    // Always open — even a disconnected/finished session or one with no user
    // messages yet drills into its (possibly empty) message list. The drilled
    // view fetches its own messages, so it doesn't depend on session status.
    setMapDrill(conversation._id.toString());
    setTreePopoverOpen(true);
  }, [isOwner, conversation?._id]);

  // Branch map rewind (Enter in the drilled current-branch messages): fork at
  // that point and rewind the live session.
  const handleRewindCurrent = useCallback(
    (messageUuid: string, indexFromEnd: number) => {
      if (!conversation) return;
      handleForkFromMessage(messageUuid);
      if (
        effectiveIsOwner &&
        conversation.status === "active" &&
        convexConvId
      ) {
        void convCommand(convexConvId, "rewindSession", {
          steps_back: indexFromEnd + 1,
        }).catch((err) => {
          if (isParkedDispatchError(err)) return;
          toastWriteError(err, "Failed to rewind session");
        });
      }
    },
    [
      handleForkFromMessage,
      conversation,
      effectiveIsOwner,
      convCommand,
      convexConvId,
    ],
  );
  const {
    userMsgKindMap,
    turnAggregates,
    cleanRows,
    awaitingReplyTo,
    commandExpansionMap,
    nudgeRuns,
    isThinking,
    isWaitingForResponse,
  } = useTimelineTurns({
    messages,
    conversation,
    hasMoreAbove,
    timeline,
    messageAuthors,
    hasMoreBelow,
    foldWorkingTurns,
  });
  const {
    sessionSkills,
    sessionFilePaths,
    mentionItemsRef,
    handleMentionQuery,
  } = useSessionMentions({ conversation, managedSession });
  // The owner composer runs /goal itself, so it offers it beside the agent's commands.
  const composerSkills = useMemo(
    () => [
      GOAL_COMMAND,
      ...(sessionSkills ?? []).filter((k) => k.name !== GOAL_COMMAND.name),
    ],
    [sessionSkills],
  );
  const {
    serverUserMessages,
    stickyEligibleServerIds,
    stickyUserMsgIndices,
    navigatorTimelineIndices,
    timelineMessageIds,
    loadedMessageIds,
  } = useNavigatorIndex({
    cachedUserMessages,
    messages,
    timeline,
    userMsgKindMap,
  });

  const [activeStickyMsg, setActiveStickyMsgRaw] =
    useState<StickyMessage | null>(null);
  const [navigatorCurrentId, setNavigatorCurrentId] = useState<string | null>(
    null,
  );
  const setActiveStickyMsg = useCallback((val: StickyMessage | null) => {
    setActiveStickyMsgRaw((prev) => {
      if (prev === val) return prev;
      if (prev === null || val === null) return val;
      if (
        prev.index === val.index &&
        prev.id === val.id &&
        prev.content === val.content
      )
        return prev;
      return val;
    });
  }, []);

  // Track the sticky prompt card's height (stickyHeightRef, read by the sticky
  // scroll check and by the render's insets, which must never read layout)
  // and publish it on the header as --conv-sticky-h for overlays
  // anchored under the header. Imperative write: no re-render on resize.
  useWatchEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const el = stickyElRef.current;
    if (!stickyMsgVisible || !el) {
      header.style.setProperty("--conv-sticky-h", "0px");
      return;
    }
    // From the observer's entries alone: its first one arrives after this
    // frame's layout and before its paint, so the height costs no forced read.
    const ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.borderBoxSize?.[0];
      const h = Math.round(box ? box.blockSize : el.offsetHeight);
      stickyHeightRef.current = h;
      header.style.setProperty("--conv-sticky-h", `${h}px`);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [stickyMsgVisible, activeStickyMsg?.id]);

  useWatchEffect(() => {
    const currentIds = new Set(
      timeline.map((item) => {
        if (item.type === "message") return (item.data as Message)._id;
        if (item.type === "commit")
          return `commit-${(item.data as any).sha || (item.data as any)._id}`;
        // The same ids the row renderer checks against (itemId in the feed below).
        if (item.type === "external_event")
          return `event-${(item.data as any)._id}`;
        return `pr-${(item.data as any)._id}`;
      }),
    );

    // Suppress animation during initial hydration — IDB delivers cached messages first,
    // then Convex syncs the latest. Without this window, the Convex delta would
    // trigger slide-in animations for messages that aren't actually new.
    const isSettling = Date.now() - mountTimeRef.current < 1500;

    if (
      knownItemIdsRef.current.size > 0 &&
      !isPaginatingRef.current &&
      !isSettling
    ) {
      const fresh = new Set<string>();
      for (const id of currentIds) {
        if (!knownItemIdsRef.current.has(id)) {
          if (isConvexId(id)) {
            const item = timeline.find((i) => {
              if (i.type === "message") return (i.data as Message)._id === id;
              if (i.type === "commit")
                return (
                  `commit-${(i.data as any).sha || (i.data as any)._id}` === id
                );
              return `pr-${(i.data as any)._id}` === id;
            });
            if (
              item?.type === "message" &&
              (item.data as Message).role === "user"
            )
              continue;
          }
          fresh.add(id);
        }
      }
      if (fresh.size > 0 && fresh.size <= 20) {
        newItemIdsRef.current = fresh;
        knownItemIdsRef.current = currentIds;
        const timer = setTimeout(() => {
          newItemIdsRef.current = new Set();
        }, 400);
        return () => clearTimeout(timer);
      }
    }

    knownItemIdsRef.current = currentIds;
  }, [timeline]);

  // Ref of loaded message IDs for fast membership checks during navigation.
  const loadedIdsRef = useRef<Set<string>>(new Set());
  loadedIdsRef.current = useMemo(
    () => new Set(messages.map((m: Message) => m._id)),
    [messages],
  );
  const matchInstancesRef = useRef(matchInstances);
  matchInstancesRef.current = matchInstances;
  const currentMatchIndexRef = useRef(currentMatchIndex);
  currentMatchIndexRef.current = currentMatchIndex;

  const jumpToStoryMessage = useCallback(
    (messageId: string, timestamp: number) => {
      setDensity("full");
      setHighlightedMessageId(messageId);
      let jumped = false;
      const attempt = (tries: number) => {
        const el = containerRef.current?.querySelector(
          `#msg-${CSS.escape(messageId)}`,
        );
        if (el) {
          el.scrollIntoView({ block: "center" });
          return;
        }
        if (
          !jumped &&
          tries >= 2 &&
          !loadedIdsRef.current.has(messageId) &&
          onJumpToTimestamp
        ) {
          jumped = true;
          onJumpToTimestamp(timestamp);
        }
        if (tries < 16) setTimeout(() => attempt(tries + 1), 150);
      };
      setTimeout(() => attempt(0), 60);
    },
    [onJumpToTimestamp, setDensity],
  );

  const { handleCopyAll, handleCopyResumeCommand, togglePublicProfilePin } =
    useConversationSessionActions({
      convex,
      convexConvId,
      conversationId: conversation?._id,
      profilePinned: !!conversation?.profile_pinned_at,
      shortId: conversation?.short_id,
      sessionId: conversation?.session_id,
      agentType: conversation?.agent_type,
      projectDir: conversation?.project_path || conversation?.git_root,
      managedSessionId: managedSession?.session_id,
      isOwner,
    });
  // Extract usage from loaded messages (local)
  const latestUsage = useMemo(() => {
    if (!messages || messages.length === 0) return undefined;
    return latestUsageOf(messages as any);
  }, [messages]);

  // Tool/task stats live in ConversationTaskProgress / ...MenuItem so this
  // monolith does not re-render when a streaming TodoWrite updates the store.
  // (See useConversationTaskStats.)

  const {
    getItemKey,
    rowDensityKey,
    estimateUncachedSize,
    estimateSize,
    measureElement,
    updateScrollProgress,
    holdRef,
  } = useTranscriptRowSizing({
    timeline,
    feedDensity,
    foldTurns,
    foldWorkingTurns,
    modernStyle,
    cleanRows,
    userMsgKindMap,
    commandExpansionMap,
    nudgeRuns,
    turnAggregates,
    expandedGroups,
    scrollProgressRef,
    jumpPendingRef,
    scrollCtxRef,
    navScrollProgress,
  });
  const virtualizer = useVirtualizer({
    directDomUpdates: true,
    // Rows placed by `top`, not translate3d: a 3D transform makes every row a
    // compositor layer, and the browser re-layers the whole page on each frame
    // that moves the caret, so each keystroke paid for every visible row.
    directDomUpdatesMode: "position",
    onChange: (instance) => {
      updateScrollProgress(instance);
      holdRef.current?.onChange();
    },
    // A measurement re-renders with the next batch, not synchronously inside
    // the ref or resize callback: synchronous re-renders turned the first
    // paint of a conversation into a chain of commits, each forcing the next
    // row's layout read against a freshly changed page.
    useFlushSync: false,
    count: timeline.length,
    getScrollElement: () => containerRef.current,
    getItemKey,
    estimateSize,
    measureElement,
    // Rows past the viewport kept mounted on each side. Transcript rows are
    // tall, so six still hold more than a screen either way, and a fast fling
    // past them draws placeholders (scrollSeek); every extra row is DOM a
    // conversation switch builds, styles and tears down.
    overscan: 6,
    paddingStart: 16,
    paddingEnd: VIRTUAL_PADDING_END,
    isScrollingResetDelay: 150,
    // Native chat anchoring (virtual-core 3.17+). The virtualizer itself owns
    // bottom-pinning because it's the only thing that knows whether *it* moved
    // the scroll or the user did — a question the old code guessed at from
    // outside with isVirtualizerCorrectingRef and got wrong (the "parked at the
    // bottom, then yanked up a page" jump).
    //   anchorTo:'end'      — when within scrollEndThreshold of the bottom, any
    //                         size change (streaming growth OR an off-screen
    //                         message above re-measuring) re-pins to the bottom;
    //                         and older-message prepends keep the visible item
    //                         stable by key (replaces the manual scrollTop+=delta
    //                         restore — running both double-shifted the view).
    //   followOnAppend:auto — follow a newly appended message ONLY if already at
    //                         the tail; a reader scrolled up is left in place.
    //   scrollEndThreshold  — the pin/follow tolerance; 8px matches the old
    //                         hand-tuned epsilon so a small real scroll-up unpins
    //                         instead of snapping back down.
    // The virtualizer's own proximity heuristic is not enough: streaming row
    // growth and re-measurements can move the geometry without user intent.
    // Gate both mechanisms on our real upward-scroll latch so a reader who left
    // the tail is never pulled back down by a newly rendered chunk.
    anchorTo: shouldFollowStreaming(userScrolled, guestStayAtTop)
      ? "end"
      : undefined,
    followOnAppend: shouldFollowStreaming(userScrolled, guestStayAtTop)
      ? "auto"
      : false,
    scrollEndThreshold: 8,
  });
  if (!VLIST_LEGACY) attributeMeasurementsByKey(virtualizer);
  holdRef.current ??= createScrollHold(virtualizer, () => containerRef.current);
  const rowLookupRef = useRef({ timeline, getItemKey });
  rowLookupRef.current = { timeline, getItemKey };
  const { seek, toggleReceipt, scrollHoldRef, revealRowRef } =
    useTranscriptVirtualizerWiring({
      virtualizer,
      conversationId: conversation?._id,
      containerRef,
      timeline,
      getItemKey,
      rowDensityKey,
      estimateUncachedSize,
      estimateSize,
      holdRef,
      toggleGroup,
      setUserScrolled,
      userScrolledRef,
      guestStayAtTopRef,
      rowLookupRef,
    });
  scrollToBottomFnRef.current = () => {
    virtualizer.scrollToEnd({ behavior: "auto" });
  };
  adjustScrollForResizeRule(virtualizer, (key) => {
    const hold = scrollHoldRef.current;
    const revealRow = revealRowRef.current;
    return (
      (!!hold && key === hold.key && Date.now() < hold.until) ||
      (!!revealRow &&
        String(key) === revealRow.key &&
        Date.now() < revealRow.until)
    );
  });
  const scrollToEdgeRef = useRef<ScrollToEdge>(() => {});
  scrollToEdgeRef.current = (edge, opts) =>
    scrollTranscriptToEdge(
      {
        containerRef,
        holdRef,
        userScrolledRef,
        virtualizer,
        timelineLength: timeline.length,
      },
      edge,
      opts,
    );

  // Fork navigation: message selection (Option+j/k to navigate, Option+f to fork)
  const [selectedMessageContent, setSelectedMessageContent] = useState<
    string | null
  >(null);
  const [selectedMessageUuid, setSelectedMessageUuid] = useState<string | null>(
    null,
  );
  const handleSelectMessage = useCallback(
    (uuid: string | null, content: string | null) => {
      setSelectedMessageUuid(uuid);
      setSelectedMessageContent(content);
    },
    [],
  );
  const handleClearSelection = useCallback(() => {
    forkSetSelectedIndex(null);
    setSelectedMessageContent(null);
    setSelectedMessageUuid(null);
  }, [forkSetSelectedIndex]);
  // Selection is scoped to its conversation, and ConversationView stays
  // mounted across session switches — without this, a rewrite preview left
  // active while switching would inject the old conversation's message into
  // the next composer.
  useWatchEffect(
    () => () => handleClearSelection(),
    [conversation?._id, handleClearSelection],
  );
  const forkSelectionIdx = useForkNavigationStore((s) => s.selectedIndex);
  const { selectedIndex: _forkSelIdx } = useMessageSelection({
    timeline: timeline as any,
    virtualizer,
    onForkFromMessage: forkHandler,
    onSelectMessage: handleSelectMessage,
    enabled: isOwner,
  });

  // One-shot anchor for a scroll-stable branch switch: captured at chip-click
  // time, consumed when the target branch renders. Lives in a ref because
  // ConversationView stays mounted across session switches (no key remount).
  const branchAnchorRef = useRef<BranchAnchor | null>(null);

  // BranchSelector / tree panel: switching branches is a local, store-driven switch —
  // the same instant path the sidebar uses. navigateToSession sets currentSessionId, the
  // inbox re-renders from cache, and QueuePageClient's URL-sync effect updates the address
  // bar via history.replaceState. Routing through `/conversation/{id}` here would instead
  // bounce through the redirector page (server resolveConversation + loading skeleton +
  // redirect back to /inbox) — a full reload for data the store already has.
  // null = switch to the conversation's parent (back to "main"); otherwise switch to that fork.
  const handleBranchSwitch = useCallback(
    (messageUuid: string, convId: string | null) => {
      let targetId: string | undefined;
      if (convId === null) {
        const parentId = conversation?.forked_from;
        if (parentId) targetId = parentId.toString();
      } else {
        targetId = convId;
      }
      if (!targetId) return;
      if (targetId === conversation?._id?.toString()) return;
      // Scroll-stable switch: branches share an identical message prefix (fork
      // copy preserves message_uuid + timestamp), so remember where the fork
      // point sits in the viewport and put its twin back at the same offset
      // after the switch, instead of opening the target at its live tail.
      branchAnchorRef.current = null;
      const tl = timelineRef.current;
      const anchorIdx = tl.findIndex(
        (it) => it.type === "message" && it.data?.message_uuid === messageUuid,
      );
      if (anchorIdx >= 0 && conversation?._id) {
        const container = containerRef.current;
        let offset = 96;
        if (container) {
          const el = container.querySelector(`[data-index="${anchorIdx}"]`);
          if (el) {
            const rect = el.getBoundingClientRect();
            const raw =
              (rect.top - container.getBoundingClientRect().top) /
              cssZoomOf(container);
            // Negative offsets are normal — a tall fork-point message often has
            // its top above the fold while its chips sit in view; restoring the
            // raw value is what keeps the visible part stable. Only clamp so the
            // anchor row keeps a sliver in the viewport (a navigator-driven
            // switch can anchor on a fully off-screen message).
            offset = Math.min(
              Math.max(raw, Math.min(80 - (el as HTMLElement).offsetHeight, 0)),
              Math.max(container.clientHeight - 160, 0),
            );
          }
        }
        branchAnchorRef.current = {
          sourceId: conversation._id.toString(),
          targetId,
          messageUuid,
          timestamp: tl[anchorIdx].data.timestamp,
          offset,
          at: Date.now(),
          jumped: false,
        };
      }
      // Branches are normally preloaded into the store by the effect above, so this
      // is an instant local switch. Belt-and-suspenders: if the target somehow isn't
      // cached yet (a click landing before the seed flushed), seed it from the chip's
      // own metadata so we still avoid the getConversation fetch-and-spin.
      if (!useInboxStore.getState().sessions[targetId]) {
        if (convId === null) {
          const ffd = conversation?.forked_from_details;
          if (ffd?.conversation_id)
            preloadForkSessions([
              {
                _id: ffd.conversation_id.toString(),
                title: ffd.title || "Parent session",
                inbox_dismissed_at: ffd.inbox_dismissed_at,
                inbox_stashed_at: ffd.inbox_stashed_at,
                inbox_killed_at: ffd.inbox_killed_at,
                inbox_pinned_at: ffd.inbox_pinned_at,
              },
            ]);
        } else {
          const child = (conversation?.fork_children || []).find(
            (f) => f._id === targetId,
          );
          const sibling = child
            ? undefined
            : (conversation?.fork_siblings || []).find(
                (f) => f._id === targetId,
              );
          if (child)
            preloadForkSessions(
              [child as ForkChild],
              conversation?._id?.toString(),
            );
          else if (sibling)
            preloadForkSessions(
              [sibling as ForkChild],
              conversation?.forked_from?.toString(),
            );
        }
      }
      // The spinner is now a rare fallback (only if the switch can't resolve locally);
      // it clears when the conversation changes, or via the safety timeout below.
      setLoadingBranchId(convId === null ? "main" : targetId);
      navigateToSession(targetId);
    },
    [
      conversation?.forked_from,
      conversation?._id,
      conversation?.fork_children,
      conversation?.fork_siblings,
      conversation?.forked_from_details,
      navigateToSession,
      preloadForkSessions,
    ],
  );

  // Clear the branch-switch spinner once we've landed on a new conversation, and
  // guard against a switch that never resolves (e.g. a teammate's private fork
  // the resolver denies) by timing the spinner out instead of hanging forever.
  useWatchEffect(() => {
    if (loadingBranchId) setLoadingBranchId(null);
  }, [conversation?._id]);
  useWatchEffect(() => {
    if (!loadingBranchId) return;
    const t = setTimeout(() => setLoadingBranchId(null), 8000);
    return () => clearTimeout(t);
  }, [loadingBranchId]);

  const handleTreeSwitchConversation = useCallback(
    (convId: string) => {
      if (convId === conversation?._id?.toString()) return;
      navigateToSession(convId);
    },
    [conversation?._id, navigateToSession],
  );

  // Open/close the branch map. Shared by the header icon, the menu item, and
  // the Ctrl+B shortcut. Always available — even a single-branch session opens
  // the map (its own branch + drillable message list); only suppressed while a
  // message-fork selection is active.
  // The fork family this session belongs to, from its own details payload
  // (no store sub); null when it has no forks. Names the header chip and the
  // composer's branch control.
  const forkFamily = useMemo(
    () => (conversation ? forkFamilyOf(conversation as any) : null),
    [
      conversation?.forked_from,
      conversation?.fork_children,
      conversation?.fork_siblings,
      conversation?.agent_type,
      conversation?.session_id,
    ],
  );
  const toggleMap = useCallback(() => {
    if (!isOwner || forkSelectionIdx !== null) return;
    setMapDrill(null); // open at the branch tree
    setTreePopoverOpen((o) => !o);
  }, [isOwner, forkSelectionIdx]);

  useShortcutContext("conversation");
  usePaneShortcutAction(
    "conv.toggleTree",
    useCallback(() => {
      if (!isOwner || forkSelectionIdx !== null) return false;
      setMapDrill(null); // open at the branch tree
      setTreePopoverOpen((o) => !o);
      return true;
    }, [isOwner, forkSelectionIdx]),
  );

  // A viewer who came in on a share link passes on that link: the bare
  // conversation URL denies anyone without the token.
  // A regulated team's audit log gets one entry per open (lib/accessLogOpen).
  const conversationTeamId = (conversation as any)?.team_id ?? null;
  useRecordConversationOpen(
    conversation?._id?.toString() ?? null,
    conversationTeamId,
  );
  const copyConversationLink = useCallback(() => {
    const token = getShareTokenScope(conversation?._id);
    const url = token
      ? `${shareOrigin()}/share/${token}`
      : `${shareOrigin()}/conversation/${conversation?._id}`;
    copyToClipboard(url)
      .then(() => toast.success("Link copied"))
      .catch(() => toast.error("Failed to copy"));
  }, [conversation?._id]);
  usePaneShortcutAction("conv.copyLink", copyConversationLink);
  // A share-link viewer resolves this conversation's session references
  // through it, so its shared workers name and open (ReferenceScopeContext).
  const scopeConvId = conversation?._id ? String(conversation._id) : null;
  const scopeToken = getShareTokenScope(scopeConvId);
  const viaShare = !!scopeToken || conversation?.access_level === "shared";
  const referenceScope = useMemo(
    () =>
      scopeConvId && viaShare
        ? { conversationId: scopeConvId, shareToken: scopeToken }
        : null,
    [scopeConvId, viaShare, scopeToken],
  );

  usePaneShortcutAction(
    "conv.favorite",
    useCallback(() => {
      if (!conversation || !isOwner) return;
      toggleSessionsLikeFirst([conversation._id], "favorite");
    }, [conversation, isOwner]),
  );

  // `r` = quote. With text selected inside a reply it quotes THAT selection (the
  // key behind the floating "Quote into reply" button); with nothing selected it
  // enters inline review on the assistant reply nearest the viewport center, so a
  // keyboard-only user can start quoting/commenting without a mouse.
  usePaneShortcutAction(
    "conv.review",
    useCallback(() => {
      if (!conversation) return;
      if (quoteSelectionIntoReply(conversation._id)) return;
      enterReviewNearCenter();
    }, [conversation]),
  );

  usePaneShortcutAction(
    "conv.toggleDiff",
    useCallback(() => {
      if (!conversation?.git_branch) return;
      setDiffExpanded((s) => !s);
    }, [conversation?.git_branch]),
  );

  usePaneShortcutAction(
    "conv.toggleThinking",
    useCallback(() => {
      if (!hasAnyThinking) return;
      setShowThinking((s) => !s);
    }, [hasAnyThinking]),
  );

  // Alt+. / Alt+, (Codex's keys): this session's effort one level up or down,
  // the blank launch and a live session alike.
  useEffortKeys(conversation?._id, {
    blank: (conversation?.message_count ?? 0) === 0,
    enabled: isOwner,
    focusOnly: false,
  });

  usePaneShortcutAction(
    "conv.ask",
    useCallback(() => {
      if (!conversation?._id) return;
      openAskPanel();
    }, [conversation?._id, openAskPanel]),
  );

  // The header's height anchors everything that floats under it (the pinned
  // prompt bubble, the files pill, the jump toast). Bound through a callback
  // ref, not a mount effect: an effect observes whichever node the ref held at
  // mount, and once that node is replaced the observer reports the detached
  // node's height, zero, forever. The pinned bubble then sat under the header
  // with its first line cut. The ref callback follows the element instead and
  // disconnects when it leaves. The height is the fractional border box:
  // offsetHeight rounds (minimal's header is 44.6px, read as 45), and the
  // sub-pixel strip it leaves under the header shows the scrolled text.
  const bindHeader = useCallback((el: HTMLElement | null) => {
    headerRef.current = el;
    if (!el) return;
    // The entry's border box is the same fractional height, and the first one
    // lands after layout and before paint: no forced read on bind.
    if (typeof ResizeObserver === "undefined") {
      setHeaderHeight(el.getBoundingClientRect().height);
      return;
    }
    const ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.borderBoxSize?.[0];
      setHeaderHeight(box ? box.blockSize : el.getBoundingClientRect().height);
    });
    ro.observe(el, { box: "border-box" });
    return () => ro.disconnect();
  }, []);

  const [deskClass, setDeskClass] = useState("");
  useMountEffect(() => {
    setDeskClass(desktopHeaderClass());
  });

  useWatchEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    return setupDesktopDrag(el);
  }, [deskClass]);
  useMountEffect(() =>
    observeComposerBand(containerRef.current, setMessageInputHeight),
  );
  useStickyPromptTracker({
    containerRef,
    virtualizer,
    timeline,
    stickyUserMsgIndices,
    navigatorTimelineIndices,
    timelineMessageIds,
    fallbackStickyContent,
    serverUserMessages,
    stickyEligibleServerIds,
    loadedMessageIds,
    headerHeight,
    stickyDisabled,
    setActiveStickyMsg,
    setStickyMsgVisible,
    setNavigatorCurrentId,
    jumpPendingRef,
    paginationPropsRef,
    dismissedStickyIdsRef,
    stickyHeightRef,
    prevStickyMsgIdRef,
    prevStickyIdxRef,
    stickyGapRef,
    conversationId: conversation?._id,
  });

  const scrollToMessageById = useCallback(
    (messageId: string) => {
      // Open whatever group hides the message: walk the jump until nothing more
      // needs opening, and open it all at once.
      const aggregates = { ...turnAggregates, nudgeHeadOf: nudgeRuns.headOf };
      const opened = new Set(expandedGroups);
      let jump = jumpRowForMessage(messageId, feedDensity, aggregates);
      while (jump.expandKey && !opened.has(jump.expandKey)) {
        opened.add(jump.expandKey);
        jump = jumpRowForMessage(messageId, feedDensity, aggregates);
      }
      if (opened.size !== expandedGroups.size)
        setExpandedGroups((prev) => new Set([...prev, ...opened]));
      const itemIndex = timeline.findIndex(
        (item) => item.type === "message" && item.data._id === jump.scrollToId,
      );

      if (itemIndex >= 0) {
        setUserScrolled(true);
        virtualizer.scrollToIndex(itemIndex, {
          align: "start",
          behavior: "auto",
        });
        setHighlightedMessageId(jump.scrollToId);
        setTimeout(() => setHighlightedMessageId(null), 2000);
      } else if (conversation?._id) {
        useInboxStore
          .getState()
          .requestNavigate(conversation._id, { scrollToMessageId: messageId });
      }
    },
    [
      timeline,
      virtualizer,
      conversation?._id,
      feedDensity,
      turnAggregates,
      nudgeRuns,
      expandedGroups,
    ],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToMessage: scrollToMessageById,
    }),
    [scrollToMessageById],
  );

  const onReviewNavigate = useCallback(() => setUserScrolled(true), []);
  const reviewNavigation = useReviewNavigation(
    containerRef,
    virtualizer,
    scrollToMessageById,
    onReviewNavigate,
    stickyElRef,
  );
  // The composer's send, attached by MessageInput while it is mounted, so a
  // proposal ledger in the thread can press it (S39).
  // Whether one is attached is state, so a ledger reading the bridge draws
  // its controls only while a composer can send (a guest, a non-owner of a
  // shared session, a view with no input: read only).
  const composerSendRef = useRef<(() => void) | null>(null);
  const [composerCanSend, setComposerCanSend] = useState(false);
  // Stable, so the composer's attach effect runs once per mount, not once per bridge value.
  const attachSend = useCallback((send: (() => void) | null) => {
    composerSendRef.current = send;
    setComposerCanSend(!!send);
  }, []);
  const reviewComposer = useMemo(() => {
    const populate = (t: string, o?: { append?: boolean }) =>
      populateInputRef.current?.(t, o);
    return {
      quote: (text: string) => quoteToComposer(text, populate),
      populate,
      submit: () => submitReview(conversation?._id ?? "", populate),
      conversationId: conversation?._id,
      canSend: composerCanSend,
      ...(composerCanSend ? { send: () => composerSendRef.current?.() } : {}),
      attachSend,
      ...reviewNavigation,
    };
  }, [conversation?._id, reviewNavigation, composerCanSend, attachSend]);

  // Freeze the reading position across a hidden spell. A background tab pane
  // is display:none, so this container's geometry collapses to zero; on
  // re-show the browser restores scrollTop, but the virtualizer treats the
  // 0→height resize as a size change and — "at the end" being trivially true
  // at zero geometry — re-pins the view to the bottom. Save the last visible
  // offset when the pane hides and re-assert it when it shows, keeping the
  // tail-follow latch off unless the reader really was at the bottom.
  const hiddenFreezeRef = useRef<{ scrollTop: number; pinned: boolean } | null>(
    null,
  );
  useMountEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    let lastHeight = sc.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = sc.clientHeight;
      if (h === 0 && lastHeight > 0) {
        hiddenFreezeRef.current = {
          scrollTop: lastScrollTopRef.current,
          pinned: isNearBottomRef.current,
        };
      } else if (h > 0 && lastHeight === 0 && hiddenFreezeRef.current) {
        const frozen = hiddenFreezeRef.current;
        hiddenFreezeRef.current = null;
        if (frozen.pinned) {
          scrollToBottomFnRef.current();
        } else {
          setUserScrolled(true);
          // Re-assert across a few ticks: the virtualizer's own resize
          // handling lands on its own schedule and must not win.
          const reassert = () => {
            if (Math.abs(sc.scrollTop - frozen.scrollTop) > 1)
              sc.scrollTop = frozen.scrollTop;
          };
          reassert();
          requestAnimationFrame(reassert);
          setTimeout(reassert, 80);
        }
      }
      lastHeight = h;
    });
    ro.observe(sc);
    return () => ro.disconnect();
  });

  const { handleCancelJump } = useTranscriptScrollController({
    conversationId: conversation?._id,
    containerRef,
    virtualizer,
    timeline,
    messageCount: conversation?.message_count,
    messagesLength: messages.length,
    loadedStartIndex: conversation?.loaded_start_index,
    hasMoreAbove,
    hasMoreBelow,
    isLoadingOlder,
    isLoadingNewer,
    openAtTop,
    highlightQuery,
    onJumpToEnd,
    initialScrollDone,
    setInitialScrollDone,
    setIsScrollable,
    setIsNearTop,
    setIsNearBottom,
    setUserScrolled,
    setGuestStayAtTop,
    setJumpPending,
    updateScrollProgress,
    navScrollProgress,
    scrollToEdgeRef,
    holdRef,
    userScrolledRef,
    isNearBottomRef,
    lastScrollTopRef,
    readerDownAtRef,
    scrollbarHeldRef,
    scrollProgressRef,
    jumpPendingRef,
    jumpDirectionRef,
    scrollCtxRef,
    pageAnchorRef,
    paginationPropsRef,
    paginationCooldownRef,
    loadOlderArmedRef,
    loadNewerArmedRef,
    isPaginatingRef,
    prevTimelineLengthRef,
    branchAnchorRef,
  });

  const scrollToHash = useCallback(() => {
    if (!timeline.length || !window.location.hash) return;
    if (targetMessageId && !hasScrolledToTarget.current) return;
    const targetId = window.location.hash.slice(1);
    const itemIndex = timeline.findIndex((item) => {
      if (item.type === "message") {
        return `msg-${item.data._id}` === targetId;
      } else if (item.type === "commit") {
        return `commit-${item.data.sha}` === targetId;
      }
      return false;
    });
    if (itemIndex >= 0) {
      setUserScrolled(true);
      const item = timeline[itemIndex];
      const msgId = item.type === "message" ? item.data._id : null;
      setTimeout(() => {
        virtualizer.scrollToIndex(itemIndex, {
          align: "center",
          behavior: "smooth",
        });
        if (msgId) {
          setHighlightedMessageId(msgId);
          setTimeout(() => setHighlightedMessageId(null), 3000);
        }
        history.replaceState(
          null,
          "",
          window.location.pathname + window.location.search,
        );
      }, 100);
    }
  }, [timeline, virtualizer, targetMessageId]);

  useWatchEffect(() => {
    scrollToHash();
  }, [timeline.length, virtualizer, targetMessageId]);

  useEventListener("hashchange", () => scrollToHash());

  // Bring the pending search hit into view. One owner for the whole motion:
  // ask the server for the window when the message is not loaded, open the
  // fold it sits in at this density, scroll the virtualizer to its row, then
  // scroll the mark itself into view once the row has rendered its text. A
  // short poll rather than fixed timers, so a slow mount (a long transcript
  // under load) still lands; a hit that never renders a mark (a row the
  // transcript hides, text inside a tag the renderer strips) is skipped in
  // the direction of travel. planActivation (lib/conversationSearch) decides
  // each step; this effect only reads the DOM and acts.
  useWatchEffect(() => {
    void activationTick;
    void messages;
    void expandedGroups;
    if (!pendingHitRef.current) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      if (cancelled) return;
      const hit = pendingHitRef.current;
      const container = containerRef.current;
      if (!hit || !container) return;
      const jump = jumpRowForMessage(hit.messageId, feedDensity, {
        ...turnAggregates,
        nudgeHeadOf: nudgeRuns.headOf,
      });
      const rowIndex = timeline.findIndex(
        (item) => item.type === "message" && item.data._id === jump.scrollToId,
      );
      // The virtualizer's wrapper, not `#msg-<id>`: command cards, plan and
      // skill blocks and system rows carry no message id, but their marks
      // live inside the wrapper all the same.
      const rowEl =
        rowIndex >= 0
          ? container.querySelector(`[data-index="${rowIndex}"]`)
          : null;
      const marks = searchMarksIn(rowEl, hit.messageId);
      const loaded = loadedIdsRef.current.has(hit.messageId);
      const now = Date.now();
      if (loaded && hit.loadedAt === undefined) hit.loadedAt = now;
      const step = planActivation(hit, {
        loaded,
        rowIndex,
        expandKey: jump.expandKey,
        expanded: jump.expandKey ? expandedGroups.has(jump.expandKey) : false,
        mounted: !!rowEl,
        markCount: marks.length,
        canJump: !!onJumpToTimestamp,
        elapsedMs: now - hit.startedAt,
        sinceLoadedMs: hit.loadedAt === undefined ? 0 : now - hit.loadedAt,
      });
      switch (step.kind) {
        case "jump":
          hit.jumped = true;
          onJumpToTimestamp?.(hit.timestamp);
          break;
        case "expand":
          setExpandedGroups((prev) => {
            if (prev.has(step.key)) return prev;
            const next = new Set(prev);
            next.add(step.key);
            return next;
          });
          return; // the effect re-runs on expandedGroups
        case "scrollRow":
          setUserScrolled(true);
          virtualizer.scrollToIndex(step.index, {
            align: "start",
            behavior: "auto",
          });
          container.dispatchEvent(new Event("scroll", { bubbles: true }));
          break;
        case "wait":
          break;
        case "dead": {
          const next = skipDeadHit(
            hit,
            currentMatchIndexRef.current,
            matchInstancesRef.current,
            Date.now(),
          );
          if (!next) {
            pendingHitRef.current = null;
            return;
          }
          pendingHitRef.current = next.hit;
          setCurrentMatchIndex(next.index);
          break;
        }
        case "activate": {
          const target = marks[step.markIndex];
          markActive(container, target);
          setActiveHit({
            messageId: hit.messageId,
            localIndex: step.markIndex,
          });
          setUserScrolled(true);
          // Scroll the feed itself (not every ancestor, as scrollIntoView
          // would) so the mark sits in the band the reader can actually see:
          // below the sticky prompt that floats over the top of the feed.
          const placeInBand = () => {
            const c = container.getBoundingClientRect();
            const top = Math.max(
              c.top,
              stickyElRef.current?.getBoundingClientRect().bottom ?? c.top,
            );
            const r = target.getBoundingClientRect();
            if (r.top >= top + 8 && r.bottom <= c.bottom - 8) return;
            const goal = top + (c.bottom - top) * 0.4;
            container.scrollTop += r.top + r.height / 2 - goal;
          };
          placeInBand();
          pendingHitRef.current = null;
          // The virtualizer re-measures rows as their content mounts (code
          // blocks, images), and a server jump scrolls to its own center a
          // beat later; either can shove the mark out of view. Look again,
          // until a newer hit takes over or the reader moves the feed
          // themselves. Its own token, not the effect's cancel flag: this
          // effect re-runs on every new message.
          const seq = ++activationSeqRef.current;
          let readerMoved = false;
          const onReader = () => {
            readerMoved = true;
          };
          const readerEvents = [
            "wheel",
            "touchmove",
            "pointerdown",
            "keydown",
          ] as const;
          for (const ev of readerEvents)
            container.addEventListener(ev, onReader, {
              passive: true,
              once: true,
            });
          const settle = (last: boolean) => {
            if (last)
              for (const ev of readerEvents)
                container.removeEventListener(ev, onReader);
            if (
              readerMoved ||
              seq !== activationSeqRef.current ||
              !target.isConnected
            )
              return;
            placeInBand();
          };
          for (const ms of [250, 700, 1500, 3000])
            setTimeout(() => settle(ms === 3000), ms);
          return;
        }
      }
      // A jump in flight resolves through `messages`, which re-runs this
      // effect; polling it fast only burns the main thread.
      timer = setTimeout(
        tick,
        step.kind === "wait" && !loadedIdsRef.current.has(hit.messageId)
          ? 500
          : 100,
      );
    };
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activationTick, messages, expandedGroups, timeline, feedDensity]);

  // Keep the active hit painted. Runs after every render while a hit is
  // active (two selector lookups): a row that scrolled out and back, or a
  // message that re-rendered, comes back with plain marks.
  const activeRowIndex = useMemo(() => {
    if (!activeHit) return -1;
    const rowId = jumpRowForMessage(activeHit.messageId, feedDensity, {
      ...turnAggregates,
      nudgeHeadOf: nudgeRuns.headOf,
    }).scrollToId;
    return timeline.findIndex(
      (item) => item.type === "message" && item.data._id === rowId,
    );
  }, [activeHit, timeline, feedDensity, turnAggregates, nudgeRuns]);
  useWatchEffect(() => {
    const container = containerRef.current;
    if (!activeHit || activeRowIndex < 0 || !container) return;
    const marks = searchMarksIn(
      container.querySelector(`[data-index="${activeRowIndex}"]`),
      activeHit.messageId,
    );
    const target = marks[Math.min(activeHit.localIndex, marks.length - 1)];
    if (target && !target.hasAttribute("data-search-active"))
      markActive(container, target);
  });

  useWatchEffect(() => {
    if (
      !targetMessageId ||
      timeline.length === 0 ||
      hasScrolledToTarget.current
    ) {
      return;
    }

    const jump = jumpRowForMessage(targetMessageId, feedDensity, {
      ...turnAggregates,
      nudgeHeadOf: nudgeRuns.headOf,
    });
    // A target folded inside a turn or a receipt group opens its group, and
    // the settle below lands on the row in the same pass: the row exists
    // folded too, the opening only grows what sits under its head, and the
    // settle re-measures for a while anyway. Waiting for the opened render
    // instead left the jump stranded whenever the groups were reset under
    // it (a window of rows landing at the same moment).
    if (jump.expandKey && !expandedGroups.has(jump.expandKey)) {
      setExpandedGroups((prev) => {
        if (prev.has(jump.expandKey!)) return prev;
        const next = new Set(prev);
        next.add(jump.expandKey!);
        return next;
      });
    }

    const itemIndex = timeline.findIndex((item) => {
      if (item.type === "message") {
        return item.data._id === jump.scrollToId;
      }
      return false;
    });

    if (itemIndex >= 0) {
      hasScrolledToTarget.current = true;
      setUserScrolled(true);
      const container = containerRef.current;
      if (!container) return;

      const targetItem = timeline[itemIndex];
      const scrollToId = jump.scrollToId;
      settleTimelineItemAtOffset(container, virtualizer, itemIndex, 50, {
        // A same-session jump starts on the tail timeline and the target-mode
        // window then replaces it — identity + re-resolution keep the settle
        // on the target row across that swap.
        itemKey:
          targetItem?.type === "message"
            ? messageRowKey(targetItem.data as Message)
            : undefined,
        resolveIndex: () =>
          timelineRef.current.findIndex(
            (item: any) =>
              item.type === "message" && item.data._id === scrollToId,
          ),
        onSettled: () => {
          setHighlightedMessageId(scrollToId);
          setTimeout(() => setHighlightedMessageId(null), 3000);
          if (window.location.hash) {
            history.replaceState(
              null,
              "",
              window.location.pathname + window.location.search,
            );
          }
          onTargetSettledRef.current?.(targetMessageId, targetNonce);
        },
      });
    }
  }, [
    targetMessageId,
    targetNonce,
    timeline,
    virtualizer,
    feedDensity,
    turnAggregates,
    expandedGroups,
    nudgeRuns,
  ]);

  // Land a branch switch scroll-stable: once the target conversation renders,
  // find the fork-point message (same message_uuid — fork copies preserve it)
  // and restore it to the viewport offset captured at click time. Everything
  // above the fork point is identical between branches, so the switch reads as
  // "only the content below the fork changed". If the fork point is outside
  // the target's loaded window, jump the window to the fork point's timestamp
  // (also preserved by the copy) and place the anchor when that window lands.
  // Layout effect so the placement happens in the same commit that gated the
  // initial snap-to-bottom above — no bottom-flash in between.
  useLayoutEffect(() => {
    const anchor = branchAnchorRef.current;
    if (!anchor) return;
    if (Date.now() - anchor.at > 15000) {
      // Stale capture from a switch that never landed — don't ambush a later visit.
      branchAnchorRef.current = null;
      return;
    }
    const convId = conversation?._id?.toString();
    if (!convId) return;
    if (convId !== anchor.targetId) {
      // Wandered off to an unrelated conversation — drop the anchor.
      if (convId !== anchor.sourceId) branchAnchorRef.current = null;
      return;
    }
    const itemIndex = timeline.findIndex(
      (item) =>
        item.type === "message" &&
        item.data.message_uuid === anchor.messageUuid,
    );
    if (itemIndex >= 0) {
      branchAnchorRef.current = null;
      const container = containerRef.current;
      if (!container) return;
      setUserScrolled(true);
      settleTimelineItemAtOffset(
        container,
        virtualizer,
        itemIndex,
        anchor.offset,
        { initialDelayMs: 0 },
      );
    } else if (!timeline.some((item) => item.type === "message")) {
      // The target's window has not loaded yet (a branch never opened here):
      // wait for it. A jump is a fixed window with no live tail, so jumping now
      // froze a branch whose fork point its own window holds.
      return;
    } else if (!anchor.jumped) {
      anchor.jumped = true;
      // No window-jump available (embedded views) — fall back to the default landing.
      if (onJumpToTimestamp) onJumpToTimestamp(anchor.timestamp);
      else branchAnchorRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    conversation?._id,
    timeline,
    virtualizer,
    onJumpToTimestamp,
    setUserScrolled,
  ]);

  // Cycle the three local feed densities; the LLM views stay dropdown-only.
  // Bound through the shortcut registry (not a raw keydown) so the key combo, this
  // handler, and every tooltip / help-panel mention all read from one definition —
  // rebind 'conv.cycleDensity' once and the binding and its docs move together.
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

  const latestMessageTimestamp = useMemo(() => {
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type === "message" && (item.data as Message).role !== "system") {
        return item.timestamp;
      }
    }
    return undefined;
  }, [timeline]);
  // ConversationView stays mounted across session switches. Stamp the last
  // moment we saw this row producing so a mid-turn session whose loaded tail
  // is days old is not labeled "3d ago" under a response that just landed.
  const lastLiveAtRef = useRef({ id: "", at: 0 });
  const convIdForLive = conversation?._id ? String(conversation._id) : "";
  if (lastLiveAtRef.current.id !== convIdForLive)
    lastLiveAtRef.current = { id: convIdForLive, at: 0 };
  if (isProducingAgentStatus(managedSession?.agent_status))
    lastLiveAtRef.current.at = Date.now();
  const lastActivityAt =
    Math.max(latestMessageTimestamp ?? 0, lastLiveAtRef.current.at) ||
    conversation?.updated_at ||
    conversation?.started_at ||
    0;
  const lastMessageRole = useMemo(() => {
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type === "message" && (item.data as Message).role !== "system") {
        return (item.data as Message).role;
      }
    }
    return undefined;
  }, [timeline]);
  // What is in flight, for the "working" status line: a multi-minute deploy
  // reads as "Working · 3:14 · running deploy.sh". The composer prefers the
  // row's server side activity stamp; this is its fallback from the loaded
  // timeline. See deriveRunningPhrase.
  // A hosted conversation says its step in the assistant's own words, and a
  // step parked on an approval as waiting for the person's go-ahead.
  // Read from the transcript and the decision row (lib/hostedApproval), never
  // the lagging permission_blocked status alone: once the store holds an
  // answer the step reads in progress, not "Waiting for your go-ahead".
  const isHostedConv = isHostedAgentType(conversation?.agent_type);
  // The selector runs on every store write: derive only when one of its two
  // inputs changed identity, never on a heartbeat.
  const hostedApprovalMemoRef = useRef<{
    msgs: unknown;
    decisions: unknown;
    id: string;
    out: HostedApprovalState;
  } | null>(null);
  const hostedApproval = useInboxStore((st): HostedApprovalState => {
    if (!isHostedConv || !conversation?._id) return "none";
    const id = String(conversation._id);
    const msgs = st.messages[id];
    const decisions = st.sessionDecisions;
    const memo = hostedApprovalMemoRef.current;
    if (
      memo &&
      memo.msgs === msgs &&
      memo.decisions === decisions &&
      memo.id === id
    )
      return memo.out;
    const out = hostedApprovalState(
      msgs as Message[] | undefined,
      Object.values(decisions) as any[],
      id,
    );
    hostedApprovalMemoRef.current = { msgs, decisions, id, out };
    return out;
  });
  const hostedStatusParked =
    managedSession?.agent_status === "permission_blocked";
  const hostedAsking = isHostedConv
    ? hostedAsks(hostedApproval, hostedStatusParked)
    : null;
  // The parked turn's decision row has not landed yet: hold the card's place.
  const hostedCardPending = hostedApproval === "pending" && hostedStatusParked;
  // The answer to this conversation's parked approval, while the transcript
  // still ends on the parked call: the card was answered (the store's row
  // says so at once) and the turn has not moved on yet. The settled card
  // holds its place meanwhile. Its label is the stored one (APPROVAL_ANSWERS).
  const hostedSettledAnswer = hostedApprovalAnswer(hostedApproval);
  // A hosted conversation's own approval, drawn in the transcript right
  // after the step it belongs to rather than docked above the composer, where
  // a short transcript left a screen of empty paper between the two and the
  // card read as a second input. The queue's stepper keeps the decision sheet.
  const hostedOwnCard =
    !!decisionItem &&
    isHostedAgentType(conversation?.agent_type) &&
    !decisionStepper &&
    decisionItem.source === "decide";
  // A permission ask (`cast decide --run`) is the same inline approval in any
  // conversation: the question and Yes / Not now, never a docked sheet.
  const runAsk = useInboxStore(
    (st) =>
      !!decisionItem?.decisionId &&
      !!st.sessionDecisions[decisionItem.decisionId]?.run,
  );
  const inlineApproval =
    hostedOwnCard ||
    (runAsk && !decisionStepper && decisionItem?.source === "decide");
  const runningPermission = useRunningPermission(
    conversation?._id ? String(conversation._id) : undefined,
  );
  const hostedTailCard =
    !conversation || onSendOverride ? null : inlineApproval ? (
      runAsk ? (
        <PermissionAskCard key={decisionItem!.key} item={decisionItem!} />
      ) : (
        <HostedApprovalCard key={decisionItem!.key} item={decisionItem!} keys />
      )
    ) : // A Yes still running: one line holds the card's place until the result lands.
    runningPermission ? (
      <PermissionRecordLine
        question={runningPermission.question}
        outcome="running"
        className="pt-4"
      />
    ) : // The turn parked on an approval before its decision row arrived: hold
    // the card's place in one quiet line.
    !decisionItem && hostedSettledAnswer ? (
      <HostedApprovalSettled label={hostedSettledAnswer} />
    ) : !decisionItem && hostedCardPending ? (
      <HostedApprovalPending />
    ) : null;
  const workingPhrase = useMemo(
    () =>
      hostedAsking === null
        ? deriveRunningPhrase(timeline)
        : deriveHostedRunningPhrase(timeline, hostedAsking),
    [timeline, hostedAsking],
  );
  // Clock for the liveness booleans below. Re-renders THIS whole view only when
  // one of them would flip (45s / 5min since last activity; 30s / 120s of age),
  // not on every tick — an unconditional 10s ticker re-rendered the entire
  // conversation view (60–250ms) forever, for three booleans.
  const startedAtForClock = conversation?.started_at ?? 0;
  const now = useNowWhen((t) => {
    const idle = t - lastActivityAt;
    const age = t - startedAtForClock;
    return `${idle < 45 * 1000 ? 1 : 0}${idle < 5 * 60 * 1000 ? 1 : 0}${age < SESSION_STARTING_GRACE_MS ? 1 : 0}${age < 120_000 ? 1 : 0}`;
  }, 10_000);
  const isSessionConnected =
    !!conversation &&
    conversation.status === "active" &&
    now - lastActivityAt < 5 * 60 * 1000;
  const isWorking =
    isSessionConnected &&
    now - lastActivityAt < 45 * 1000 &&
    lastMessageRole === "assistant";
  const isConversationLive = isWorking;
  // Only a row that says it is not connected (sessionRowFromSummary), and
  // never a hosted conversation (sessionDisconnected).
  const isSessionDisconnected = sessionDisconnected({
    active: !!conversation && conversation.status === "active",
    isConnected: managedSession?.is_connected,
    recentlyMoved: isSessionConnected,
    agentType: conversation?.agent_type,
  });
  const sessionAge = now - (conversation?.started_at ?? 0);
  const isNewEmptySession =
    !!conversation &&
    conversation.status === "active" &&
    (conversation.message_count ?? 0) === 0;
  // A fresh fork has messages but no daemon yet — give it the same
  // "Starting session…" → "Ready" lifecycle above the input as a new session.
  const isFreshFork =
    !!conversation &&
    conversation.status === "active" &&
    !!conversation.forked_from &&
    sessionAge < 120_000;
  // Same Starting…/Ready rule the inbox row renders, so the two never disagree
  // (see lib/sessionLifecycle). The < 120_000 visibility gate keeps the affordance
  // off an old-but-still-empty session — past it, it's just a normal live session.
  // The fresh-launch landing blank starts nothing until its first send.
  const idleLandingStub = useInboxStore((st) =>
    isIdleLandingStub(st, conversation?._id),
  );
  const isFreshSession = (isNewEmptySession && !idleLandingStub) || isFreshFork;
  const sessionStartup = sessionStartupState({
    isConnected: managedSession?.is_connected,
    ageMs: sessionAge,
  });
  const isSessionStarting = isFreshSession && sessionStartup === "starting";
  const isSessionReady =
    isFreshSession && sessionStartup === "ready" && sessionAge < 120_000;

  // The header dropdown's single "Restart session" action. One click drives both
  // recovery codepaths (resume-first, then a forced rebuild if it doesn't come
  // live) so a session is never left dead — see useSessionRestart. "Live" is any
  // authoritative sign the session is up: daemon-connected, the agent active, or
  // recent assistant activity.
  const restartLive =
    !!managedSession?.is_connected ||
    isConversationLive ||
    isThinking ||
    isActiveAgentStatus(
      managedSession?.agent_status as LiveAgentStatus | undefined,
    );
  const restartGhostContext = useCallback(
    () => (conversation?._id ? ghostRestartContextFor(conversation._id) : {}),
    [conversation?._id],
  );
  const onRestartRestored = useCallback(
    (res: unknown) =>
      conversation?._id
        ? followRestoredConversation(res, conversation._id)
        : false,
    [conversation?._id],
  );
  const restartNotify = useCallback(
    (kind: "success" | "error" | "info", message: string) => {
      if (kind === "error") toast.error(message);
      else if (kind === "success") toast.success(message);
      else toast(message);
    },
    [],
  );
  const {
    restart: handleRestartSession,
    isRestarting: isHeaderRestarting,
    phase: restartPhase,
    stage: restartStripStage,
    failure: restartFailure,
    startedAt: restartStartedAt,
  } = useSessionRestart({
    conversationId: conversation?._id ?? "",
    isLive: restartLive,
    ghostContext: restartGhostContext,
    onRestored: onRestartRestored,
    notify: restartNotify,
  });

  const codeRouter = useRouter();
  const codeRepository = conversation ? sessionRepository(conversation) : null;
  // A cloud agent session's actions (Create PR, Apply, Archive), in the palette as in the header and the session menu.
  const cloudAgentActions = useCloudAgentActions(
    conversation?._id,
    effectiveIsOwner,
  );
  // A session with an agent process of its own (not a cloud agent's): the one a restart or a resume command reaches.
  // The hosted assistant has no process at all.
  const hasLocalAgent =
    !!conversation?.session_id &&
    !cloudAgentActions.cloud &&
    !isHostedAgentType(conversation?.agent_type);
  useConversationPaletteCommands({
    conversationId: conversation?._id,
    cloudPalette: cloudAgentActions.palette,
    isOwner,
    hasLocalAgent,
    onRestart: handleRestartSession,
    profilePinned: !!conversation?.profile_pinned_at,
    onTogglePin: togglePublicProfilePin,
    onCopyAll: handleCopyAll,
    onCopyResume: handleCopyResumeCommand,
    hasTmux: !!managedSession?.tmux_session,
    onCopyTmux: copyTmuxAttach,
    onOpenAsk: openAskPanel,
    onOpenSearch: showLocalSearch,
    showThinking,
    hasAnyThinking,
    setShowThinking,
    showSessionContext,
    minimalStyle,
    stickyDisabled,
    updateUI,
    setStickyMsgVisible,
    setActiveStickyMsg,
    codeRepository,
    gitBranch: conversation?.git_branch,
    diffExpanded,
    setDiffExpanded,
    onToggleMap: toggleMap,
    density,
    setDensity,
  });
  const knownPrIdsRaw = useMemo(
    () =>
      knownPullRequestIds(
        codeRepository,
        messages as any,
        [...pullRequests, ...linkedPullRequests],
        transcriptOutcomes.prRefs,
      ),
    [
      codeRepository,
      messages,
      pullRequests,
      linkedPullRequests,
      transcriptOutcomes,
    ],
  );
  // Same members, same set: a streamed message that named no new pull request
  // keeps the context value, so every markdown block below does not re-render.
  const knownPrIdsRef = useRef(knownPrIdsRaw);
  if (
    knownPrIdsRef.current !== knownPrIdsRaw &&
    (knownPrIdsRef.current.size !== knownPrIdsRaw.size ||
      [...knownPrIdsRaw].some((id) => !knownPrIdsRef.current.has(id)))
  ) {
    knownPrIdsRef.current = knownPrIdsRaw;
  }
  const {
    globalToolResultMap,
    globalImageMap,
    globalFileMap,
    filePathBase,
    filePathCtx,
  } = useToolResultMaps({
    conversation,
    codeRepository,
    pullRequestIds: knownPrIdsRef.current,
    foreign: !effectiveIsOwner,
  });
  // What this transcript is nested in, plus itself: the bound a reveal band
  // in it checks before showing a conversation (lib/revealHost).
  const revealAncestry = useRevealAncestryWith(conversation?._id ?? "");
  const inRevealBand = useContext(RevealInBandCtx);
  // Inside a reveal band the transcript is the point: the composer waits
  // behind a small button until the reader means to write (or a draft exists).
  const [bandComposerOpen, setBandComposerOpen] = useState(
    () => !!conversation?.draft_message,
  );
  const focusBandComposerRef = useRef(false);
  const handleOpenBandComposer = useCallback(() => {
    focusBandComposerRef.current = true;
    setBandComposerOpen(true);
  }, []);
  useLayoutEffect(() => {
    if (!bandComposerOpen || !focusBandComposerRef.current) return;
    focusBandComposerRef.current = false;
    messageInputRef.current?.querySelector("textarea")?.focus();
  }, [bandComposerOpen]);
  // Keyed on the conversation as well as the band: one instance of this view
  // serves every session the inbox selects, and a fold left over from the
  // session that hosted a band used to follow the reader to the next one.
  const hostingReveal = useHostsReveal(
    headerRef,
    "[data-cc-conversation]",
    effectiveConversationId,
  );
  // The pinned prompt floats over the top of the transcript; while a band is
  // open here it would cover the band's close strip, so it steps aside.
  const showSticky = stickyMsgVisible && !!activeStickyMsg && !hostingReveal;
  const { browserRowMap, lastBrowserPage, browserSession, chatWakeMap } =
    useBrowserAndWakeRows({
      conversation,
      globalToolResultMap,
      managedSession,
      userMsgKindMap,
    });
  const { sessionGalleryItems } = useSessionImages({
    deferredQueriesEnabled,
    conversation,
  });
  const { taskSubjectMap, taskRecordMap } = useConversationTaskMaps({
    conversation,
    deferredQueriesEnabled,
  });

  const { retryFold, forkAnyMessage, forkTipUuid, featureMoment } =
    useTimelineRowFacts({
      timeline,
      userMsgKindMap,
      agentType: conversation?.agent_type,
      agentStatus: managedSession?.agent_status,
    });
  const [rowCaches] = useState(createTimelineRowCaches);
  const rowCtx: TimelineRowContext = {
    caches: rowCaches,
    timeline,
    conversation,
    userMsgKindMap,
    commandExpansionMap,
    nudgeRuns,
    turnAggregates,
    cleanRows,
    awaitingReplyTo,
    messageAuthors,
    foldWorkingTurns,
    foldTurns,
    feedDensity,
    condensedFeed,
    showThinking,
    expandedGroups,
    toggleGroup,
    toggleReceipt,
    retryFold,
    featureMoment,
    handedOffFrom,
    convLink,
    navigateToSession,
    resolveMsgSender,
    agentNameToChildMap,
    highlightedMessageId,
    shareSelectionMode,
    selectedMessageIds,
    onToggleShareSelection: handleToggleMessageSelection,
    onStartShareSelection: startShareSelection,
    forkHandler,
    forkAnyMessage,
    forkTipUuid,
    forkPointMap,
    onBranchSwitch: handleBranchSwitch,
    activeBranchId,
    loadingBranchId,
    isSessionDisconnected,
    isSessionConnected,
    agentStatus: managedSession?.agent_status,
    wfRunCardOwner,
    workflowRun,
    onGateChoice: handleGateChoice,
    globalToolResultMap,
    globalImageMap,
    globalFileMap,
    toolCallChangeSelectionMap,
    taskSubjectMap,
    taskRecordMap,
    canAnswerSession,
    onSendInlineMessage: handleSendInlineMessage,
  };
  const renderItem = (item: TimelineItem, index: number) =>
    renderTimelineRow(rowCtx, item, index);
  const newRuleIndex = firstRenderedRowAtOrAfter(rowCtx, firstUnseenIndex);

  // "Continued in" chips at the feed's end. Derived per (children, inline map,
  // messages) change rather than per render — it walked all loaded messages
  // on every pass.
  const continuationChildren = useMemo(() => {
    const children = conversation?.child_conversations;
    if (!children || children.length === 0) return EMPTY_CHILD_CONVERSATIONS;
    const childMap = conversation.child_conversation_map || {};
    const messageUuids = new Set(
      messages.map((m) => m.message_uuid).filter(Boolean),
    );
    const renderedInlineIds = new Set(
      Object.entries(childMap)
        .filter(([uuid]) => messageUuids.has(uuid))
        .map(([, childId]) => childId),
    );
    return children.filter(
      (c) =>
        !renderedInlineIds.has(c._id) &&
        !c.is_subagent &&
        c._id !== conversation._id,
    );
  }, [
    conversation?.child_conversations,
    conversation?.child_conversation_map,
    conversation?._id,
    messages,
  ]);

  const openLocalSearch = useCallback(() => {
    if (propHighlightQuery) propClearHighlight?.();
    showLocalSearch();
  }, [propHighlightQuery, propClearHighlight, showLocalSearch]);

  const toggleThinking = useCallback(() => {
    setShowThinking((s) => !s);
  }, []);

  const toggleStickyHeaders = useCallback(() => {
    const next = !stickyDisabled;
    updateUI({ sticky_headers_disabled: next });
    if (next) {
      setStickyMsgVisible(false);
      setActiveStickyMsg(null);
    }
  }, [stickyDisabled, updateUI, setActiveStickyMsg]);

  const toggleSessionContext = useCallback(() => {
    updateUI({ show_session_context: !showSessionContext });
  }, [showSessionContext, updateUI]);

  const toggleDiff = useCallback(() => {
    setDiffExpanded((s) => !s);
  }, []);

  const openSessionControl = useCallback(() => {
    setSessionControlOpen(true);
  }, []);
  const handleNavigatorSelect = useCallback(
    (messageId: string) => {
      setNavigatorCurrentId(messageId);
      scrollToMessageById(messageId);
    },
    [scrollToMessageById],
  );
  // The pinned thread state (`cast state`) is one node with two homes: under
  // the owner composer's status line when that composer is mounted, else in
  // the feed/composer seam (see the render below).
  // An ended run's log has nobody to read a message: the bar replaces the composer.
  const runLogEnded = isEndedRunLog(conversation as any, workflowRun);
  // The new-session page: a blank session its owner is about to start. The
  // composer leaves the bottom edge for the middle of the page, with the
  // project chips above it, the launch pickers in its foot and the project's
  // recent sessions below; NewSessionView fills the two slots by portal.
  const newSessionPage =
    !!conversation &&
    timeline.length === 0 &&
    !(leadNode && !leadPinned) &&
    effectiveIsOwner &&
    showMessageInput &&
    conversation.fork_status !== "copying" &&
    !(conversation.message_count ?? 0) &&
    !runLogEnded;
  const handleSelectStickyPrompt = useCallback(() => {
    if (!activeStickyMsg) return;
    if (activeStickyMsg.index >= 0) {
      virtualizer.scrollToIndex(activeStickyMsg.index, { align: "start" });
    } else if (
      activeStickyMsg.id &&
      activeStickyMsg.id !== "__fallback__" &&
      conversation?._id
    ) {
      useInboxStore.getState().requestNavigate(conversation._id, {
        scrollToMessageId: activeStickyMsg.id,
      });
    } else if (onJumpToStart) {
      jumpDirectionRef.current = "start";
      setJumpPending("start");
      onJumpToStart();
    }
  }, [
    activeStickyMsg,
    virtualizer,
    conversation?._id,
    onJumpToStart,
    setJumpPending,
  ]);
  const handleDismissStickyPrompt = useCallback(
    (id: string) => {
      dismissedStickyIdsRef.current.add(id);
      setStickyMsgVisible(false);
      setActiveStickyMsg(null);
    },
    [setActiveStickyMsg],
  );
  const handleJumpTopClick = useCallback(() => {
    if (jumpPending === "start") {
      handleCancelJump();
    } else if (hasMoreAbove && onJumpToStart) {
      jumpDirectionRef.current = "start";
      setJumpPending("start");
      onJumpToStart();
    } else {
      setUserScrolled(true);
      paginationCooldownRef.current = Date.now() + 1000;
      scrollToEdgeRef.current("top");
    }
  }, [
    jumpPending,
    handleCancelJump,
    hasMoreAbove,
    onJumpToStart,
    setJumpPending,
    setUserScrolled,
  ]);
  const handleJumpBottomClick = useCallback(() => {
    if (jumpPending === "end") {
      handleCancelJump();
    } else if (hasMoreBelow && onJumpToEnd) {
      jumpDirectionRef.current = "end";
      setJumpPending("end");
      setGuestStayAtTop(false);
      onJumpToEnd();
    } else {
      setGuestStayAtTop(false);
      setUserScrolled(false);
      paginationCooldownRef.current = Date.now() + 1000;
      scrollToEdgeRef.current("bottom");
    }
  }, [
    jumpPending,
    handleCancelJump,
    hasMoreBelow,
    onJumpToEnd,
    setJumpPending,
    setGuestStayAtTop,
    setUserScrolled,
  ]);
  const handleJumpToReaderMessage = useCallback(
    (id: string) => {
      if (!conversation?._id) return;
      useInboxStore.getState().requestNavigate(conversation._id, {
        scrollToMessageId: id,
      });
    },
    [conversation?._id],
  );
  const [newSessionFootSlot, setNewSessionFootSlot] =
    useState<HTMLElement | null>(null);
  const [newSessionBelowSlot, setNewSessionBelowSlot] =
    useState<HTMLElement | null>(null);
  // A new request can go to one of the viewer's roles instead (the picker
  // above the headline): the gate sends it into the role's standing session,
  // and this blank session stays unstarted for the next request.
  const roleSend = useRoleRecipient();
  const sendToRole = useCallback(
    async (text: string, images?: Parameters<typeof roleSend.wakeRole>[1]) => {
      const r = await roleSend.wakeRole(text, images);
      if (!r) return;
      roleSend.setRecipient(null);
      toast.success(`Sent to ${r.name} · ${r.title}`, {
        action: {
          label: "Open",
          onClick: () => codeRouter.push(`/org/${r.role.short_id}`),
        },
      });
    },
    [roleSend.wakeRole, roleSend.setRecipient],
  );
  const feedObservedTurn = showMessageInput && effectiveIsOwner;
  const { control: scopedComposerControl, feeder: steerClaimFeeder } =
    useSessionComposerControl(
      conversation?._id,
      currentUser?._id,
      composerControl,
      showMessageInput &&
        !(newSessionPage || onSendOverride || onSubmitWithIntent),
    );
  const ownerComposerMounted = !!(
    showMessageInput &&
    conversation &&
    !runLogEnded &&
    !permissionsHoldComposer &&
    effectiveIsOwner
  );
  // The session control (model, effort, agent, fork, hand off) sits on the
  // composer's status row whenever that composer is up; the header strip
  // keeps a readout and takes the control back only when the composer is gone.
  // The new-session page picks these in its own foot (NewSessionView).
  const composerHostsControl =
    ownerComposerMounted &&
    !(inRevealBand && !bandComposerOpen) &&
    !newSessionPage &&
    !isHostedConv;

  const el = (
    <ConversationProviders
      referenceScope={referenceScope}
      highlightQuery={highlightQuery}
      filePathCtx={filePathCtx}
      repository={codeRepository}
      browserRowMap={browserRowMap}
      browserSession={browserSession}
      revealAncestry={revealAncestry}
      chatWakeMap={chatWakeMap}
      hostedAsking={hostedAsking === true}
      hostedCardShown={hostedOwnCard}
      galleryConversationId={conversation?._id}
      onJumpToMessage={scrollToMessageById}
      galleryQuotable={showMessageInput && effectiveIsOwner}
      reviewComposer={reviewComposer}
      teamProposals={teamProposals}
    >
      <main
        data-cc-conversation
        data-cc-context={showSessionContext ? "" : undefined}
        data-reveal-chrome={
          inRevealBand ? "band" : hostingReveal ? "host" : undefined
        }
        className="relative flex flex-col bg-sol-bg h-full overflow-x-clip"
        style={commentRailW ? { paddingRight: commentRailW } : undefined}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {feedObservedTurn && (
          <FencedObservedTurnFeeder conversationId={conversation?._id} />
        )}
        {steerClaimFeeder}
        {isDragging && !isHostedAgentType(conversation?.agent_type) && (
          <ConversationDropOverlay />
        )}
        <ConversationHeader
          conversation={conversation}
          messages={messages}
          headerRef={bindHeader}
          embedded={embedded}
          deskClass={deskClass}
          isImageLightboxActive={isImageLightboxActive}
          hideHeader={hideHeader}
          hideHeaderTitle={hideHeaderTitle}
          onBack={onBack}
          headerLeft={headerLeft}
          headerExtra={headerExtra}
          headerEnd={headerEnd}
          subHeaderContent={subHeaderContent}
          isOwner={isOwner}
          effectiveIsOwner={effectiveIsOwner}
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
          agentStatus={managedSession?.agent_status}
          tmuxSession={managedSession?.tmux_session}
          managedSessionId={managedSession?.session_id}
          isSessionDisconnected={isSessionDisconnected}
          isConversationLive={isConversationLive}
          isSessionLive={isSessionLive}
          composerHostsControl={composerHostsControl}
          sessionControlOpen={sessionControlOpen}
          onSessionControlOpenChange={setSessionControlOpen}
          codeRepository={codeRepository}
          cloudAgentActions={cloudAgentActions}
          parentLinkId={parentLinkId}
          handedOffFrom={handedOffFrom}
          handedOffTo={handedOffTo}
          forkFamily={forkFamily}
          treePopoverOpen={treePopoverOpen}
          conversationTeamId={conversationTeamId}
          lastBrowserPage={lastBrowserPage}
          sessionGalleryItems={sessionGalleryItems}
          filePathBase={filePathBase}
          latestUsage={latestUsage}
          restartPhase={restartPhase}
          restartStripStage={restartStripStage}
          restartFailure={restartFailure}
          restartStartedAt={restartStartedAt}
          senderContext={senderContext}
          navigatorCurrentId={navigatorCurrentId}
          activeStickyId={activeStickyMsg?.id ?? null}
          navScrollProgress={navScrollProgress}
          onNavigatorSelect={handleNavigatorSelect}
          highlightQuery={highlightQuery}
          isLocalSearchOpen={isLocalSearchOpen}
          localSearchInputRef={localSearchInputRef}
          localSearchQuery={localSearchQuery}
          onLocalSearchQueryChange={setLocalSearchQuery}
          onClearHighlight={onClearHighlight}
          onPrevMatch={goToPrevMatch}
          onNextMatch={goToNextMatch}
          searchStatus={searchStatus}
          matchCount={matchInstances.length}
          currentMatchIndex={currentMatchIndex}
          convLink={convLink}
          navigateToSession={navigateToSession}
          onCopyLink={copyConversationLink}
          onCopyTmuxAttach={copyTmuxAttach}
          onCopyAll={handleCopyAll}
          onCopyResumeCommand={handleCopyResumeCommand}
          onOpenSearch={openLocalSearch}
          onOpenAskPanel={openAskPanel}
          onSetDensity={setDensity}
          onToggleThinking={toggleThinking}
          onToggleStickyHeaders={toggleStickyHeaders}
          onToggleSessionContext={toggleSessionContext}
          onToggleDiff={toggleDiff}
          onTogglePublicProfilePin={togglePublicProfilePin}
          onRestartSession={handleRestartSession}
          onOpenSessionControl={openSessionControl}
          onToggleMap={toggleMap}
        />

        {askOpen && conversation?._id && (
          <AskSessionPanel
            conversationId={String(conversation._id)}
            top={headerHeight}
            inputRef={askInputRef}
            onCite={(messageId) =>
              openSessionAtMessage(String(conversation._id), messageId)
            }
            onClose={closeAskPanel}
          />
        )}

        {showSticky && activeStickyMsg && (
          <ConversationStickyPrompt
            stickyElRef={stickyElRef}
            activeStickyMsg={activeStickyMsg}
            headerHeight={headerHeight}
            messages={messages}
            serverUserMessages={serverUserMessages}
            userMsgKindMap={userMsgKindMap}
            senderContext={senderContext}
            onSelect={handleSelectStickyPrompt}
            onDismiss={handleDismissStickyPrompt}
          />
        )}

        {diffExpanded &&
          gitDiffData &&
          (gitDiffData.git_diff?.trim() ||
            gitDiffData.git_diff_staged?.trim()) && (
            <GitDiffPanel
              gitDiff={gitDiffData.git_diff}
              gitDiffStaged={gitDiffData.git_diff_staged}
            />
          )}

        {/* A pinned lead (the scope page's introduction) sits above the feed, in
          view however far the feed is scrolled; the chronological lead (the
          proposal letter) stays inside it at the transcript's start. */}
        {leadNode && leadPinned && (
          <div
            className="shrink-0 border-b"
            style={{
              borderColor:
                "color-mix(in srgb, var(--sol-border) 22%, transparent)",
            }}
            data-lead-pinned
          >
            {leadNode}
          </div>
        )}
        {/* Open proposals this session posted, pinned over the transcript wherever the thread is opened. A pinned lead (the org drawer's set) already shows them. */}
        {conversation && !(leadNode && leadPinned) && (
          <ErrorBoundary
            name="ThreadSuggestions"
            level="inline"
            fallback={null}
          >
            <ThreadSuggestions conversationId={conversation._id.toString()} />
          </ErrorBoundary>
        )}
        <div
          className={`flex-1 min-h-0 relative flex ${isImageLightboxActive ? "invisible" : ""}`}
        >
          {(isJumpingToTarget ||
            (targetMessageId && timeline.length === 0)) && (
            <JumpingToMessageToast
              top={showSticky ? stickyHeightRef.current + 4 : 0}
            />
          )}
          {conversation && density !== "story" && density !== "summary" && (
            <ReviewScrollIndicators
              conversationId={conversation._id}
              scrollRef={containerRef}
              messageIds={timelineMessageIds}
              virtualizer={virtualizer}
              topInset={showSticky ? stickyHeightRef.current : 0}
            />
          )}
          <div
            ref={containerRef}
            data-sv-feed
            data-cc-density={feedDensity}
            className="flex-1 min-h-0 overflow-y-auto"
            style={{ overflowAnchor: "none" }}
          >
            <div className="flex flex-col min-h-full">
              {conversation &&
              timeline.length === 0 &&
              leadNode &&
              !leadPinned ? (
                <div className="flex-1">{leadNode}</div>
              ) : !conversation || timeline.length === 0 ? (
                <ConversationEmptyFeed
                  conversation={conversation}
                  newSessionPage={newSessionPage}
                  hideHeader={hideHeader}
                  isOwner={isOwner}
                  slots={
                    newSessionPage
                      ? { foot: newSessionFootSlot, below: newSessionBelowSlot }
                      : undefined
                  }
                  role={
                    newSessionPage
                      ? {
                          picked: roleSend.recipient,
                          onPick: roleSend.setRecipient,
                          onDone: () => {
                            focusComposer();
                          },
                        }
                      : undefined
                  }
                  agentControls={{
                    showWorkflow,
                    onToggleWorkflow: () => setShowWorkflow((v) => !v),
                    selectedWorkflowId,
                    onSelectWorkflow: setSelectedWorkflowId,
                    workflows: workflows as any,
                  }}
                />
              ) : (
                <>
                  <ConversationFeedPreamble
                    parentHref={
                      conversation?.parent_conversation_id &&
                      !hasMoreAbove &&
                      !foldWorkingTurns
                        ? convLink(conversation.parent_conversation_id)
                        : null
                    }
                    forkCopying={conversation?.fork_status === "copying"}
                    forkCopied={conversation?.fork_copied}
                    forkCopyTotal={conversation?.fork_copy_total}
                    stableContext={conversation?.stable_context}
                    showStableContext={
                      !hasMoreAbove && !isLoadingOlder && !foldWorkingTurns
                    }
                    lead={
                      leadNode &&
                      !leadPinned &&
                      !hasMoreAbove &&
                      !isLoadingOlder
                        ? leadNode
                        : null
                    }
                  />
                  {density === "story" || density === "summary" ? (
                    <ConversationStoryFeed
                      density={density}
                      conversationId={convexConvId}
                      userName={
                        conversation?.user?.name ||
                        conversation?.user?.email?.split("@")[0]
                      }
                      avatarUrl={conversation?.user?.avatar_url}
                      onJump={jumpToStoryMessage}
                    />
                  ) : (
                    <TranscriptVirtualRows
                      listRef={virtualizer.containerRef}
                      virtualItems={virtualizer.getVirtualItems()}
                      measureElement={virtualizer.measureElement}
                      timeline={timeline}
                      isSeekPlaceholder={seek.placeholder}
                      renderItem={renderItem}
                      newItemIds={newItemIdsRef.current}
                      showThinking={showThinking}
                      condensedFeed={condensedFeed}
                      forkSelectionIdx={forkSelectionIdx}
                      newRuleIndex={newRuleIndex}
                      handoffRulesAt={handoffRulesAt}
                      isHostedConv={isHostedConv}
                      lastActivityAt={lastActivityAt}
                      now={now}
                      hasMoreAbove={hasMoreAbove}
                      hasMoreBelow={hasMoreBelow}
                      isLoadingOlder={isLoadingOlder}
                      earlierLabel={
                        conversation?.message_count &&
                        messages.length < conversation.message_count
                          ? `${conversation.message_count - messages.length} earlier messages`
                          : "Scroll up to load more"
                      }
                      agentStatus={managedSession?.agent_status}
                      hostedTailCard={hostedTailCard}
                      presenceConversationId={
                        conversation && composerPresenceEnabled(conversation)
                          ? conversation._id.toString()
                          : null
                      }
                    />
                  )}
                  <ConversationFeedTail
                    conversationId={
                      conversation ? conversation._id.toString() : null
                    }
                    presenceEnabled={
                      !!conversation && composerPresenceEnabled(conversation)
                    }
                    messages={messages}
                    agentStatus={managedSession?.agent_status}
                    hasMoreBelow={hasMoreBelow}
                    isLoadingNewer={isLoadingNewer}
                    ghostDraftsMarginTop={-(VIRTUAL_PADDING_END - 16)}
                    populate={
                      effectiveIsOwner
                        ? (t, o) => populateInputRef.current?.(t, o)
                        : undefined
                    }
                    handedOffTo={handedOffTo}
                    convLink={convLink}
                    navigateToSession={navigateToSession}
                    continuationLinks={continuationChildren.map((child) => ({
                      id: child._id,
                      title: child.title,
                      href: convLink(child._id),
                    }))}
                  />
                </>
              )}
            </div>
          </div>
        </div>

        <ConversationComposerDock
          conversation={conversation}
          embedded={embedded}
          effectiveIsOwner={effectiveIsOwner}
          showMessageInput={showMessageInput}
          newSessionPage={newSessionPage}
          runLogEnded={runLogEnded}
          permissionsHoldComposer={permissionsHoldComposer}
          ownerComposerMounted={ownerComposerMounted}
          composerHostsControl={composerHostsControl}
          inRevealBand={inRevealBand}
          bandComposerOpen={bandComposerOpen}
          onOpenBandComposer={handleOpenBandComposer}
          messageInputRef={messageInputRef}
          onNewSessionFootSlot={setNewSessionFootSlot}
          onNewSessionBelowSlot={setNewSessionBelowSlot}
          scopedComposerControl={scopedComposerControl}
          composerNode={composerNode}
          composerPlaceholder={composerPlaceholder}
          onSendOverride={onSendOverride}
          onSubmitWithIntent={onSubmitWithIntent}
          onSendAndAdvance={onSendAndAdvance}
          onSendAndDismiss={onSendAndDismiss ?? sendAndStashFallback}
          autoFocusInput={autoFocusInput}
          isWaitingForResponse={isWaitingForResponse}
          isThinking={isThinking}
          isConversationLive={isConversationLive}
          workingSinceTs={workingSinceForClock(latestMessageTimestamp, now)}
          workingPhrase={workingPhrase}
          isSessionDisconnected={isSessionDisconnected}
          isSessionStarting={isSessionStarting}
          isSessionReady={isSessionReady}
          agentStatus={composerAgentStatus(managedSession?.agent_status, {
            active: conversation?.status === "active",
            disconnected: isSessionDisconnected,
          })}
          deliveryStatus={managedSession?.agent_status as any}
          pendingPermissions={pendingPermissions}
          permissionRole={permissionRole}
          proposalConvId={proposalConvId}
          hasAskUserQuestion={hasAskUserQuestion}
          selectedMessageContent={selectedMessageContent}
          selectedMessageUuid={selectedMessageUuid}
          onClearSelection={handleClearSelection}
          onForkFromMessage={forkHandler}
          onForkTail={forkTailHandler}
          onSendEscape={handleSendEscape}
          onOpenNavigator={handleOpenNavigator}
          populateInputRef={populateInputRef}
          effectiveMode={effectiveMode}
          modeSwitching={modeSwitching}
          onCycleMode={handleCycleMode}
          onMessageSent={handleMessageSent}
          onLightboxChange={setIsImageLightboxActive}
          dropFilesRef={dropFilesRef}
          onWorkflowLaunch={
            showWorkflow && selectedWorkflowId
              ? handleWorkflowLaunch
              : undefined
          }
          onSideQuestion={
            !newSessionPage && !onSendOverride ? handleSideQuestion : undefined
          }
          askOpen={askOpen}
          onCloseAskPanel={closeAskPanel}
          roleRecipientName={roleSend.recipient?.name ?? null}
          onSendToRole={sendToRole}
          workflowRun={workflowRun}
          onGateRespond={handleGateRespond}
          skills={
            newSessionPage || onSendOverride ? sessionSkills : composerSkills
          }
          filePaths={sessionFilePaths}
          mentionItemsRef={mentionItemsRef}
          onMentionQuery={handleMentionQuery}
          sessionControlOpen={sessionControlOpen}
          onSessionControlOpenChange={setSessionControlOpen}
          forkFamily={forkFamily}
          treePopoverOpen={treePopoverOpen}
          mapDrill={mapDrill}
          forkAnyMessage={forkAnyMessage}
          onToggleMap={toggleMap}
          onCloseMap={closeMap}
          onSwitchToConversation={handleTreeSwitchConversation}
          onForkFromBranch={handleForkFromBranch}
          onRewindCurrent={handleRewindCurrent}
          onForkReply={handleForkReply}
          decisionItem={decisionItem}
          pendingDecisions={pendingDecisions}
          decisionStepper={decisionStepper}
          inlineApproval={inlineApproval}
          targetMessageId={targetMessageId}
          targetNonce={targetNonce}
          onScrollToMessage={scrollToMessageById}
        />
        <ConversationScrollTools
          timelineLength={timeline.length}
          conversationId={conversation?._id}
          presenceEnabled={
            !!conversation && composerPresenceEnabled(conversation)
          }
          containerRef={containerRef}
          timelineMessageIds={timelineMessageIds}
          scrollProgressRef={scrollProgressRef}
          headerHeight={headerHeight}
          messageInputHeight={messageInputHeight}
          commentRailW={commentRailW}
          hasMoreAbove={hasMoreAbove}
          hasMoreBelow={hasMoreBelow}
          isLoadingOlder={isLoadingOlder}
          isLoadingNewer={isLoadingNewer}
          jumpPending={jumpPending}
          isNearTop={isNearTop}
          isNearBottom={isNearBottom}
          isScrollable={isScrollable}
          userScrolled={userScrolled}
          guestStayAtTop={guestStayAtTop}
          onJumpToTop={handleJumpTopClick}
          onJumpToBottom={handleJumpBottomClick}
          onJumpToMessage={handleJumpToReaderMessage}
        />

        <ConversationShareBar
          open={shareSelectionMode}
          selectedMessageIds={selectedMessageIds}
          messages={messages}
          conversationTitle={conversation?.title}
          chatOn={chatOn}
          onClose={handleCloseShareSelection}
        />
        <SelectionQuoteToolbar conversationId={conversation?._id ?? ""} />
        {conversation && hostsCommentRail && (
          <Suspense fallback={null}>
            <CommentDock
              conversationId={conversation._id.toString()}
              onJumpToMessage={scrollToMessageById}
            />
          </Suspense>
        )}
      </main>
    </ConversationProviders>
  );
  devCountElements("ConversationView2", el, performance.now() - renderStart);
  return el;
};

// memo: the parents (InboxConversation, ConversationDiffLayout) re-run several
// times per session switch on their own hooks; without memo every one of those
// passes re-ran this 5k-line body (measured 44 body executions per switch).
export const ConversationView = memo(
  forwardRef<ConversationViewHandle, ConversationViewProps>(
    ConversationViewInner,
  ),
);
