import { useSessionComposerControl } from "../hooks/use-live-composer-control";
import { isEndedRunLog } from "./conversation/RunLogEndedBar";

import {
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  useImperativeHandle,
  forwardRef,
  useCallback,
  memo,
  Suspense,
  type ForwardedRef,
} from "react";
import { useShortcutContext } from "../shortcuts";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import {
  composerAgentStatus,
  useManagedSessionFields,
} from "../hooks/useSessionComposerControls";
import { getShareTokenScope, shareTokenArg } from "../lib/shareTokenScope";
import { useVirtualizer } from "@tanstack/react-virtual";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { useGuardedBooleanState } from "../hooks/use-guarded-boolean-state";
import {
  shouldFollowStreaming,
  cancelActiveItemSettle,
  settleTimelineItemAtOffset,
} from "./conversationScroll";
import { workingSinceForClock, isProducingAgentStatus } from "./workingStatus";
import { SelectionQuoteToolbar } from "./SelectionQuoteToolbar";
import { useConversationCommentsSync } from "../hooks/useConversationComments";
import { useSyncQuoteDrafts } from "../hooks/useSyncQuoteDrafts";
import { FencedObservedTurnFeeder } from "../hooks/use-sync-observed-fenced-turn";
import { useIsModernStyle } from "../hooks/useVisualStyle";
import { useMutation, useConvex } from "convex/react";
import { api as _typedApi } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useWorkflowRun } from "../hooks/useSyncWorkflows";
import { useDeferUntilSettled } from "../hooks/use-defer-until-settled";
import { stickyPromptContent } from "../lib/messageNavigator";
import { ConversationScrollTools } from "./conversation/conversation-scroll-tools";
import { ConversationShareBar } from "./conversation/conversation-share-bar";
import { ConversationStickyPrompt } from "./conversation/conversation-sticky-prompt";
import { composerPresenceEnabled } from "../lib/composerPresence";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { resolveMessageSender } from "../lib/messageSender";
import { useSenderContext } from "../hooks/useSenderContext";
import { createScrollProgressSignal } from "./conversation/scrollProgressSignal";
import { AskSessionPanel } from "./conversation/AskSessionPanel";
import { openSessionAtMessage } from "../lib/openSessionAtMessage";
import { useCallsAvailable, useTeamFeature } from "../lib/teamFeatures";
import { devRenderCount, devCountElements } from "../lib/devRenderCount";
import { cleanChatOf } from "../lib/cleanThread";
import { HandoffMarker } from "./conversation/sessionChrome";
import { ConversationHeader } from "./conversation/conversation-header";
import { ConversationComposerDock } from "./conversation/conversation-composer-dock";
import { focusComposer } from "../lib/composerControl";
import type {
  ConversationViewHandle,
  ConversationViewProps,
  Message,
  TimelineItem,
} from "./conversation/types";
import { useConversationFileDrop } from "../hooks/useConversationFileDrop";
import { useWorkflowLaunch } from "../hooks/useWorkflowLaunch";
import { usePermissionModeSwitch } from "../hooks/usePermissionModeSwitch";
import { useForkActions } from "../hooks/useForkActions";
import { useTimelineTurns } from "../hooks/useTimelineTurns";
import { useNavigatorIndex } from "../hooks/useNavigatorIndex";
import { useToolResultMaps } from "../hooks/useToolResultMaps";
import { useBrowserAndWakeRows } from "../hooks/useBrowserAndWakeRows";
import { useSessionImages } from "../hooks/useSessionImages";
import { useConversationTaskMaps } from "../hooks/useConversationTaskMaps";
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
  type PageAnchor,
  type PaginationProps,
} from "./conversation/use-transcript-scroll-controller";
import { useStickyPromptTracker } from "./conversation/use-sticky-prompt-tracker";
import { useConversationSearch } from "./conversation/use-conversation-search";

import { attributeMeasurementsByKey } from "../lib/virtualList/attributeByKey";
import { createScrollHold } from "../lib/virtualList/scrollHold";
import { VLIST_LEGACY } from "../lib/virtualList/legacyFlags";
import { ConversationProviders } from "./conversation/conversation-providers";
import { ConversationDropOverlay } from "./conversation/conversation-feed-parts";
import {
  createTimelineRowCaches,
  type TimelineRowContext,
} from "./conversation/timeline-row-context";
import {
  firstRenderedRowAtOrAfter,
  renderTimelineRow,
} from "../lib/timeline-rows/timeline-row";
import { useTimelineRowFacts } from "./conversation/use-timeline-row-facts";
import { useConversationMessages } from "./conversation/use-conversation-messages";
import { useConversationTimeline } from "./conversation/use-conversation-timeline";
import { useConversationPermissions } from "./conversation/use-conversation-permissions";
import { useHostedApproval } from "./conversation/use-hosted-approval";
import { useSessionLifecycle } from "./conversation/use-session-lifecycle";
import { hostedTailCard } from "../lib/conversation/hosted-tail-card";
import { useForkBranches } from "./conversation/use-fork-branches";
import { useForkNavigation } from "./conversation/use-fork-navigation";
import { useConversationShortcuts } from "./conversation/use-conversation-shortcuts";
import { useConversationChrome } from "./conversation/use-conversation-chrome";
import { useSearchHitActivation } from "./conversation/use-search-hit-activation";
import { useTranscriptJumps } from "./conversation/use-transcript-jumps";
import { useReviewComposer } from "./conversation/use-review-composer";
import { useConversationViewPrefs } from "./conversation/use-conversation-view-prefs";
import { useNewItemIds } from "./conversation/use-new-item-ids";
import { useShareSelection } from "./conversation/use-share-selection";
import { useConversationSendHandlers } from "./conversation/use-conversation-send-handlers";
import { useStickyPromptState } from "./conversation/use-sticky-prompt-state";
import { ConversationFeed } from "./conversation/conversation-feed";
import { ConversationFeedLead } from "./conversation/conversation-feed-lead";
import { useKnownPullRequestIds } from "./conversation/use-known-pull-request-ids";
import { useRevealBand } from "./conversation/use-reveal-band";
import { useConversationCommands } from "./conversation/use-conversation-commands";

const api = _typedApi as any;

const CommentDock = lazyNamed(
  () => import("./comments/CommentDock"),
  "CommentDock",
);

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
  const [isNearBottom, setIsNearBottom, , resetIsNearBottom] =
    useGuardedBooleanState(true);
  const [isScrollable, setIsScrollable] = useGuardedBooleanState(false);
  const stableConvKey = conversation?.session_id ?? conversation?._id;
  const prefs = useConversationViewPrefs({
    conversationId: conversation?._id,
    stableConvKey,
    initialDensity,
    stickyPrompt,
  });
  const convex = useConvex();
  const convexConvId =
    conversation?._id && isConvexId(conversation._id)
      ? (conversation._id as Id<"conversations">)
      : undefined;
  const deferredQueriesEnabled = useDeferUntilSettled(conversation?._id);
  const gitDiffData = useQueryNoThrow(
    api.conversationReads.getConversationGitDiff,
    deferredQueriesEnabled && prefs.diffExpanded && convexConvId
      ? { conversation_id: convexConvId, ...shareTokenArg(convexConvId) }
      : "skip",
  ).data;
  const [highlightedMessageId, setHighlightedMessageId] = useState<
    string | null
  >(null);
  const search = useConversationSearch({
    convex,
    convexConvId,
    propHighlightQuery,
    propClearHighlight,
  });
  const scrollAnchorRef = useRef<number | null>(null);
  const prevTimelineLengthRef = useRef<number>(0);
  const isNearBottomRef = useRef(true);
  const scrollToBottomFnRef = useRef<() => void>(() => {});
  const lastScrollTopRef = useRef(0);
  const readerDownAtRef = useRef(0);
  const scrollbarHeldRef = useRef(false);
  const scrollProgressRef = useRef<HTMLDivElement>(null);
  const [navScrollProgress] = useState(() => createScrollProgressSignal(1));
  const hasScrolledToTarget = useRef(false);
  const [jumpPending, _setJumpPending] = useState<"start" | "end" | null>(null);
  const jumpPendingRef = useRef<"start" | "end" | null>(null);
  const setJumpPending = useCallback((v: "start" | "end" | null) => {
    jumpPendingRef.current = v;
    _setJumpPending(v);
  }, []);
  const jumpDirectionRef = useRef<"start" | "end" | null>(null);
  const isPaginatingRef = useRef(false);
  const loadOlderArmedRef = useRef(false);
  const loadNewerArmedRef = useRef(false);
  const paginationCooldownRef = useRef(0);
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
  const chatOn = useTeamFeature("chat");
  const callsAvailable = useCallsAvailable();
  const [isImageLightboxActive, setIsImageLightboxActive] = useState(false);
  const prevStickyMsgIdRef = useRef<string | null>(null);
  const prevStickyIdxRef = useRef<number | null>(null);
  const stickyGapRef = useRef<{ prevIdx: number } | null>(null);
  const dismissedStickyIdsRef = useRef<Set<string>>(new Set());
  const sticky = useStickyPromptState({
    stableConvKey,
    stickyDisabled: prefs.stickyDisabled,
    updateUI: prefs.updateUI,
    dismissedStickyIdsRef,
  });
  const stickyElRef = useRef<HTMLDivElement>(null);
  const stickyHeightRef = useRef(0);
  const headerRef = useRef<HTMLElement>(null);
  const modernStyle = useIsModernStyle();
  const parentLinkId =
    conversation?.parent_conversation_id ||
    (conversation as any)?.spawned_by_conversation_id;
  const [sessionControlOpen, setSessionControlOpen] = useState(false);
  const handedOffFrom = conversation?.handed_off_from_details ?? null;
  const handedOffTo = conversation?.handed_off_to_details ?? null;
  const messageInputRef = useRef<HTMLDivElement>(null);
  const [initialScrollDone, setInitialScrollDone] = useState(false);

  const [_trackedConvId, _setTrackedConvId] = useState(stableConvKey);
  if (_trackedConvId !== stableConvKey) {
    _setTrackedConvId(stableConvKey);
    resetUserScrolled(false);
    setGuestStayAtTop(false);
    resetIsNearTop(true);
    resetIsNearBottom(true);
    setHighlightedMessageId(null);
    search.resetSearch();
    setIsImageLightboxActive(false);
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
    cancelActiveItemSettle();
  }

  const _targetReqKey = `${targetNonce ?? ""}:${targetMessageId ?? ""}`;
  const [_trackedTargetReq, _setTrackedTargetReq] = useState(_targetReqKey);
  if (_trackedTargetReq !== _targetReqKey) {
    _setTrackedTargetReq(_targetReqKey);
    if (targetMessageId) {
      hasScrolledToTarget.current = false;
    }
  }
  const onTargetSettledRef = useRef(onTargetSettled);
  onTargetSettledRef.current = onTargetSettled;

  const convLink = useCallback((id: string) => {
    const token = getShareTokenScope(id);
    return `/conversation/${id}${token ? `?share=${encodeURIComponent(token)}` : ""}`;
  }, []);

  const pinToProfile = useMutation(api.conversationSharing.pinToProfile);
  const unpinFromProfile = useMutation(
    api.conversationSharing.unpinFromProfile,
  );
  const convCommand = useInboxStore((s) => s.convCommand);
  const sendInlineMessage = useInboxStore((s) => s.sendMessage);

  const addOptimisticMsg = useInboxStore((s) => s.addOptimisticMessage);
  const injectSession = useInboxStore((s) => s.injectSession);

  const { user: currentUser } = useCurrentUser();
  const effectiveIsOwner = isOwner;
  const perms = useConversationPermissions({
    conversation,
    currentUserId: currentUser?._id ? String(currentUser._id) : undefined,
    deferredQueriesEnabled,
  });
  const senderContext = useSenderContext({
    id: conversation?.user_id ? String(conversation.user_id) : null,
    name: conversation?.user?.name || conversation?.user?.email?.split("@")[0],
    image: conversation?.user?.avatar_url,
  });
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
  const commentRailW = useInboxStore((s) =>
    conversation && hostsCommentRail
      ? (s.commentRailWidth[conversation._id] ?? 0)
      : 0,
  );
  useConversationCommentsSync(conversation?._id?.toString());
  useSyncQuoteDrafts(conversation?._id?.toString());
  const sendHandlers = useConversationSendHandlers({
    conversationId: conversation?._id,
    conversationActive: conversation?.status === "active",
    isOwner,
    effectiveIsOwner,
    convexConvId,
    scrollToBottomFnRef,
    setUserScrolled,
    addOptimisticMsg,
    sendInlineMessage,
  });
  const shareSel = useShareSelection(stableConvKey, isOwner);
  const managedSession = useManagedSessionFields(conversation?._id);
  const isSessionLive = !!managedSession?.is_connected;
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
  const wf = useWorkflowLaunch({ workflowRun, conversation });
  const effectiveMode = managedSession?.permission_mode || "default";
  const { handleCycleMode, modeSwitching } = usePermissionModeSwitch({
    effectiveMode,
    conversation,
    effectiveIsOwner,
    convexConvId,
    convCommand,
  });
  const msgs = useConversationMessages(conversation);
  const messages = msgs.messages;

  const addOptimisticFork = useInboxStore((s) => s.addOptimisticFork);

  const timelineRef = useRef<any[]>([]);

  const tl = useConversationTimeline({
    conversation,
    messages,
    commits,
    pullRequests,
    hasMoreAbove,
    hasMoreBelow,
    currentUserId: currentUser?._id ? String(currentUser._id) : undefined,
    resolveMsgSender,
  });
  const timeline = tl.timeline;
  timelineRef.current = timeline;
  scrollCtxRef.current = {
    messageCount: conversation?.message_count || messages.length,
    messagesLen: messages.length,
    timelineLen: timeline.length,
    loadedStartIndex: conversation?.loaded_start_index ?? 0,
  };

  const handoffRulesAt = (index: number) =>
    tl.handoffsByIndex
      .get(index)
      ?.map((h) => (
        <HandoffMarker
          key={`${h.to}:${h.at}`}
          handoff={h}
          meId={tl.handoffMeId}
        />
      ));

  const populateInputRef = useRef<
    ((text: string, opts?: { append?: boolean }) => void) | null
  >(null);
  const forkActions = useForkActions({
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
  const fileDrop = useConversationFileDrop({ anyFile: true });

  const cachedUserMessages = useInboxStore((s) =>
    conversation?._id ? s.userMessages[conversation._id] : undefined,
  );

  const turns = useTimelineTurns({
    messages,
    conversation,
    hasMoreAbove,
    timeline,
    messageAuthors: msgs.messageAuthors,
    hasMoreBelow,
    foldWorkingTurns,
  });
  const navIndex = useNavigatorIndex({
    cachedUserMessages,
    messages,
    timeline,
    userMsgKindMap: turns.userMsgKindMap,
  });

  useNewItemIds({
    timeline,
    knownItemIdsRef,
    newItemIdsRef,
    mountTimeRef,
    isPaginatingRef,
  });

  const loadedIdsRef = useRef<Set<string>>(new Set());
  loadedIdsRef.current = useMemo(
    () => new Set(messages.map((m: Message) => m._id)),
    [messages],
  );
  const matchInstancesRef = useRef(search.matchInstances);
  matchInstancesRef.current = search.matchInstances;
  const currentMatchIndexRef = useRef(search.currentMatchIndex);
  currentMatchIndexRef.current = search.currentMatchIndex;

  const sizing = useTranscriptRowSizing({
    timeline,
    feedDensity: prefs.feedDensity,
    foldTurns: prefs.foldTurns,
    foldWorkingTurns,
    modernStyle,
    cleanRows: turns.cleanRows,
    userMsgKindMap: turns.userMsgKindMap,
    commandExpansionMap: turns.commandExpansionMap,
    nudgeRuns: turns.nudgeRuns,
    turnAggregates: turns.turnAggregates,
    expandedGroups: prefs.expandedGroups,
    scrollProgressRef,
    jumpPendingRef,
    scrollCtxRef,
    navScrollProgress,
  });
  const virtualizer = useVirtualizer({
    directDomUpdates: true,
    directDomUpdatesMode: "position",
    onChange: (instance) => {
      sizing.updateScrollProgress(instance);
      sizing.holdRef.current?.onChange();
    },
    useFlushSync: false,
    count: timeline.length,
    getScrollElement: () => containerRef.current,
    getItemKey: sizing.getItemKey,
    estimateSize: sizing.estimateSize,
    measureElement: sizing.measureElement,
    overscan: 6,
    paddingStart: 16,
    paddingEnd: VIRTUAL_PADDING_END,
    isScrollingResetDelay: 150,
    anchorTo: shouldFollowStreaming(userScrolled, guestStayAtTop)
      ? "end"
      : undefined,
    followOnAppend: shouldFollowStreaming(userScrolled, guestStayAtTop)
      ? "auto"
      : false,
    scrollEndThreshold: 8,
  });
  if (!VLIST_LEGACY) attributeMeasurementsByKey(virtualizer);
  sizing.holdRef.current ??= createScrollHold(
    virtualizer,
    () => containerRef.current,
  );
  const rowLookupRef = useRef({ timeline, getItemKey: sizing.getItemKey });
  rowLookupRef.current = { timeline, getItemKey: sizing.getItemKey };
  const { seek, toggleReceipt, scrollHoldRef, revealRowRef } =
    useTranscriptVirtualizerWiring({
      virtualizer,
      conversationId: conversation?._id,
      containerRef,
      timeline,
      getItemKey: sizing.getItemKey,
      rowDensityKey: sizing.rowDensityKey,
      estimateUncachedSize: sizing.estimateUncachedSize,
      estimateSize: sizing.estimateSize,
      holdRef: sizing.holdRef,
      toggleGroup: prefs.toggleGroup,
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
        holdRef: sizing.holdRef,
        userScrolledRef,
        virtualizer,
        timelineLength: timeline.length,
      },
      edge,
      opts,
    );

  const branches = useForkBranches({ conversation, containerRef, timelineRef });

  useShortcutContext("conversation");
  const forkNav = useForkNavigation({
    timeline,
    virtualizer,
    conversationId: conversation?._id ? String(conversation._id) : undefined,
    conversationActive: conversation?.status === "active",
    stableConvKey,
    isOwner,
    effectiveIsOwner,
    convexConvId,
    forkHandler: forkActions.forkHandler,
    handleForkFromMessage: forkActions.handleForkFromMessage,
    convCommand,
  });

  const { copyConversationLink, conversationTeamId } = useConversationShortcuts(
    {
      conversation,
      isOwner,
      effectiveIsOwner,
      hasAnyThinking: msgs.hasAnyThinking,
      feedDensity: prefs.feedDensity,
      containerRef,
      setDensity: prefs.setDensity,
      setDiffExpanded: prefs.setDiffExpanded,
      setShowThinking: prefs.setShowThinking,
      openAskPanel: sendHandlers.openAskPanel,
      handleCycleMode,
    },
  );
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
  const { headerHeight, messageInputHeight, bindHeader, deskClass } =
    useConversationChrome({
      headerRef,
      containerRef,
      stickyElRef,
      stickyHeightRef,
      stickyMsgVisible: sticky.stickyMsgVisible,
      activeStickyId: sticky.activeStickyMsg?.id,
      lastScrollTopRef,
      isNearBottomRef,
      scrollToBottomFnRef,
      setUserScrolled,
    });
  useStickyPromptTracker({
    containerRef,
    virtualizer,
    timeline,
    stickyUserMsgIndices: navIndex.stickyUserMsgIndices,
    navigatorTimelineIndices: navIndex.navigatorTimelineIndices,
    timelineMessageIds: navIndex.timelineMessageIds,
    fallbackStickyContent,
    serverUserMessages: navIndex.serverUserMessages,
    stickyEligibleServerIds: navIndex.stickyEligibleServerIds,
    loadedMessageIds: navIndex.loadedMessageIds,
    headerHeight,
    stickyDisabled: prefs.stickyDisabled,
    setActiveStickyMsg: sticky.setActiveStickyMsg,
    setStickyMsgVisible: sticky.setStickyMsgVisible,
    setNavigatorCurrentId: sticky.setNavigatorCurrentId,
    jumpPendingRef,
    paginationPropsRef,
    dismissedStickyIdsRef,
    stickyHeightRef,
    prevStickyMsgIdRef,
    prevStickyIdxRef,
    stickyGapRef,
    conversationId: conversation?._id,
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
    highlightQuery: search.highlightQuery,
    onJumpToEnd,
    initialScrollDone,
    setInitialScrollDone,
    setIsScrollable,
    setIsNearTop,
    setIsNearBottom,
    setUserScrolled,
    setGuestStayAtTop,
    setJumpPending,
    updateScrollProgress: sizing.updateScrollProgress,
    navScrollProgress,
    scrollToEdgeRef,
    holdRef: sizing.holdRef,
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
    branchAnchorRef: branches.branchAnchorRef,
  });

  const jumps = useTranscriptJumps({
    conversationId: conversation?._id ? String(conversation._id) : undefined,
    containerRef,
    virtualizer,
    timeline,
    timelineRef,
    loadedIdsRef,
    feedDensity: prefs.feedDensity,
    turnAggregates: turns.turnAggregates,
    nudgeRuns: turns.nudgeRuns,
    expandedGroups: prefs.expandedGroups,
    setExpandedGroups: prefs.setExpandedGroups,
    setDensity: prefs.setDensity,
    setUserScrolled,
    setHighlightedMessageId,
    setGuestStayAtTop,
    targetMessageId,
    targetNonce,
    hasScrolledToTargetRef: hasScrolledToTarget,
    onTargetSettledRef,
    activeStickyMsg: sticky.activeStickyMsg,
    hasMoreAbove,
    hasMoreBelow,
    onJumpToTimestamp,
    onJumpToStart,
    onJumpToEnd,
    jumpPending,
    setJumpPending,
    jumpDirectionRef,
    paginationCooldownRef,
    scrollToEdgeRef,
    handleCancelJump,
  });
  useImperativeHandle(
    ref,
    () => ({
      scrollToMessage: jumps.scrollToMessageById,
    }),
    [jumps.scrollToMessageById],
  );
  const branchAnchorRef = branches.branchAnchorRef;
  useLayoutEffect(() => {
    const anchor = branchAnchorRef.current;
    if (!anchor) return;
    if (Date.now() - anchor.at > 15000) {
      branchAnchorRef.current = null;
      return;
    }
    const convId = conversation?._id?.toString();
    if (!convId) return;
    if (convId !== anchor.targetId) {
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
      return;
    } else if (!anchor.jumped) {
      anchor.jumped = true;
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
  const reviewComposer = useReviewComposer({
    conversationId: conversation?._id,
    containerRef,
    stickyElRef,
    virtualizer,
    populateInputRef,
    scrollToMessageById: jumps.scrollToMessageById,
    setUserScrolled,
  });
  useSearchHitActivation({
    containerRef,
    stickyElRef,
    loadedIdsRef,
    currentMatchIndexRef,
    matchInstancesRef,
    virtualizer,
    messages,
    timeline,
    feedDensity: prefs.feedDensity,
    turnAggregates: turns.turnAggregates,
    nudgeRuns: turns.nudgeRuns,
    expandedGroups: prefs.expandedGroups,
    setExpandedGroups: prefs.setExpandedGroups,
    setUserScrolled,
    onJumpToTimestamp,
    pendingHitRef: search.pendingHitRef,
    activeHit: search.activeHit,
    setActiveHit: search.setActiveHit,
    activationSeqRef: search.activationSeqRef,
    activationTick: search.activationTick,
    setCurrentMatchIndex: search.setCurrentMatchIndex,
  });

  const lastLiveAtRef = useRef({ id: "", at: 0 });
  const convIdForLive = conversation?._id ? String(conversation._id) : "";
  if (lastLiveAtRef.current.id !== convIdForLive)
    lastLiveAtRef.current = { id: convIdForLive, at: 0 };
  if (isProducingAgentStatus(managedSession?.agent_status))
    lastLiveAtRef.current.at = Date.now();
  const lastActivityAt =
    Math.max(tl.latestMessageTimestamp ?? 0, lastLiveAtRef.current.at) ||
    conversation?.updated_at ||
    conversation?.started_at ||
    0;
  const hosted = useHostedApproval({
    conversationId: conversation?._id ? String(conversation._id) : undefined,
    agentType: conversation?.agent_type,
    agentStatus: managedSession?.agent_status,
    decisionItem: perms.decisionItem,
    hasDecisionStepper: !!perms.decisionStepper,
    timeline,
  });
  const tailCard =
    !conversation || onSendOverride
      ? null
      : hostedTailCard({
          decisionItem: perms.decisionItem,
          inlineApproval: hosted.inlineApproval,
          runAsk: hosted.runAsk,
          runningPermission: hosted.runningPermission,
          hostedSettledAnswer: hosted.hostedSettledAnswer,
          hostedCardPending: hosted.hostedCardPending,
        });
  const life = useSessionLifecycle({
    conversation,
    managedSession,
    lastActivityAt,
    lastMessageRole: tl.lastMessageRole,
    isThinking: turns.isThinking,
  });
  const restart = life.restart;

  const commands = useConversationCommands({
    conversation,
    managedSession,
    convex,
    convexConvId,
    isOwner,
    effectiveIsOwner,
    pinToProfile,
    unpinFromProfile,
    onRestart: restart.restart,
    onOpenAsk: sendHandlers.openAskPanel,
    onOpenSearch: search.showLocalSearch,
    onToggleMap: forkNav.toggleMap,
    hasAnyThinking: msgs.hasAnyThinking,
    prefs,
    sticky,
  });
  const knownPrIds = useKnownPullRequestIds({
    repository: commands.codeRepository,
    messages,
    pullRequests,
    linkedPullRequests: tl.linkedPullRequests,
    prRefs: tl.transcriptOutcomes.prRefs,
  });
  const toolMaps = useToolResultMaps({
    conversation,
    codeRepository: commands.codeRepository,
    pullRequestIds: knownPrIds,
    foreign: !effectiveIsOwner,
  });
  const band = useRevealBand({
    conversationId: conversation?._id,
    hasDraft: !!conversation?.draft_message,
    headerRef,
    messageInputRef,
  });
  const showSticky =
    sticky.stickyMsgVisible && !!sticky.activeStickyMsg && !band.hostingReveal;
  const { browserRowMap, lastBrowserPage, browserSession, chatWakeMap } =
    useBrowserAndWakeRows({
      conversation,
      globalToolResultMap: toolMaps.globalToolResultMap,
      managedSession,
      userMsgKindMap: turns.userMsgKindMap,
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
      userMsgKindMap: turns.userMsgKindMap,
      agentType: conversation?.agent_type,
      agentStatus: managedSession?.agent_status,
    });
  const [rowCaches] = useState(createTimelineRowCaches);
  const rowCtx: TimelineRowContext = {
    caches: rowCaches,
    timeline,
    conversation,
    userMsgKindMap: turns.userMsgKindMap,
    commandExpansionMap: turns.commandExpansionMap,
    nudgeRuns: turns.nudgeRuns,
    turnAggregates: turns.turnAggregates,
    cleanRows: turns.cleanRows,
    awaitingReplyTo: turns.awaitingReplyTo,
    messageAuthors: msgs.messageAuthors,
    foldWorkingTurns,
    foldTurns: prefs.foldTurns,
    feedDensity: prefs.feedDensity,
    condensedFeed: prefs.condensedFeed,
    showThinking: prefs.showThinking,
    expandedGroups: prefs.expandedGroups,
    toggleGroup: prefs.toggleGroup,
    toggleReceipt,
    retryFold,
    featureMoment,
    handedOffFrom,
    convLink,
    navigateToSession: branches.navigateToSession,
    resolveMsgSender,
    agentNameToChildMap: msgs.agentNameToChildMap,
    highlightedMessageId,
    shareSelectionMode: shareSel.shareSelectionMode,
    selectedMessageIds: shareSel.selectedMessageIds,
    onToggleShareSelection: shareSel.handleToggleMessageSelection,
    onStartShareSelection: shareSel.startShareSelection,
    forkHandler: forkActions.forkHandler,
    forkAnyMessage,
    forkTipUuid,
    forkPointMap: branches.forkPointMap,
    onBranchSwitch: branches.handleBranchSwitch,
    activeBranchId: branches.activeBranchId,
    loadingBranchId: branches.loadingBranchId,
    isSessionDisconnected: life.isSessionDisconnected,
    isSessionConnected: life.isSessionConnected,
    agentStatus: managedSession?.agent_status,
    wfRunCardOwner: tl.wfRunCardOwner,
    workflowRun,
    onGateChoice: wf.handleGateChoice,
    globalToolResultMap: toolMaps.globalToolResultMap,
    globalImageMap: toolMaps.globalImageMap,
    globalFileMap: toolMaps.globalFileMap,
    toolCallChangeSelectionMap: msgs.toolCallChangeSelectionMap,
    taskSubjectMap,
    taskRecordMap,
    canAnswerSession: perms.canAnswerSession,
    onSendInlineMessage: sendHandlers.handleSendInlineMessage,
  };
  const renderItem = (item: TimelineItem, index: number) =>
    renderTimelineRow(rowCtx, item, index);
  const newRuleIndex = firstRenderedRowAtOrAfter(rowCtx, tl.firstUnseenIndex);

  const showLocalSearch = search.showLocalSearch;
  const openLocalSearch = useCallback(() => {
    if (propHighlightQuery) propClearHighlight?.();
    showLocalSearch();
  }, [propHighlightQuery, propClearHighlight, showLocalSearch]);

  const openSessionControl = useCallback(() => {
    setSessionControlOpen(true);
  }, []);
  const { setNavigatorCurrentId } = sticky;
  const { scrollToMessageById } = jumps;
  const handleNavigatorSelect = useCallback(
    (messageId: string) => {
      setNavigatorCurrentId(messageId);
      scrollToMessageById(messageId);
    },
    [setNavigatorCurrentId, scrollToMessageById],
  );
  const runLogEnded = isEndedRunLog(conversation as any, workflowRun);
  const newSessionPage =
    !!conversation &&
    timeline.length === 0 &&
    !(leadNode && !leadPinned) &&
    effectiveIsOwner &&
    showMessageInput &&
    conversation.fork_status !== "copying" &&
    !(conversation.message_count ?? 0) &&
    !runLogEnded;
  const [newSessionFootSlot, setNewSessionFootSlot] =
    useState<HTMLElement | null>(null);
  const [newSessionBelowSlot, setNewSessionBelowSlot] =
    useState<HTMLElement | null>(null);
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
    !perms.permissionsHoldComposer &&
    effectiveIsOwner
  );
  const composerHostsControl =
    ownerComposerMounted &&
    !(band.inRevealBand && !band.bandComposerOpen) &&
    !newSessionPage &&
    !hosted.isHostedConv;

  const el = (
    <ConversationProviders
      referenceScope={referenceScope}
      highlightQuery={search.highlightQuery}
      filePathCtx={toolMaps.filePathCtx}
      repository={commands.codeRepository}
      browserRowMap={browserRowMap}
      browserSession={browserSession}
      revealAncestry={band.revealAncestry}
      chatWakeMap={chatWakeMap}
      hostedAsking={hosted.hostedAsking === true}
      hostedCardShown={hosted.hostedOwnCard}
      galleryConversationId={conversation?._id}
      onJumpToMessage={jumps.scrollToMessageById}
      galleryQuotable={showMessageInput && effectiveIsOwner}
      reviewComposer={reviewComposer}
      teamProposals={perms.teamProposals}
    >
      <main
        data-cc-conversation
        data-cc-context={prefs.showSessionContext ? "" : undefined}
        data-reveal-chrome={
          band.inRevealBand ? "band" : band.hostingReveal ? "host" : undefined
        }
        className="relative flex flex-col bg-sol-bg h-full overflow-x-clip"
        style={commentRailW ? { paddingRight: commentRailW } : undefined}
        onDragEnter={fileDrop.handleDragEnter}
        onDragOver={fileDrop.handleDragOver}
        onDragLeave={fileDrop.handleDragLeave}
        onDrop={fileDrop.handleDrop}
      >
        {feedObservedTurn && (
          <FencedObservedTurnFeeder conversationId={conversation?._id} />
        )}
        {steerClaimFeeder}
        {fileDrop.isDragging &&
          !isHostedAgentType(conversation?.agent_type) && (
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
          simpleViewPref={prefs.simpleViewPref}
          minimalStyle={prefs.minimalStyle}
          showSessionContext={prefs.showSessionContext}
          stickyDisabled={prefs.stickyDisabled}
          diffExpanded={prefs.diffExpanded}
          density={prefs.density}
          hasAnyThinking={msgs.hasAnyThinking}
          showThinking={prefs.showThinking}
          hasLocalAgent={commands.hasLocalAgent}
          isHeaderRestarting={restart.isRestarting}
          chatOn={chatOn}
          callsAvailable={callsAvailable}
          agentStatus={managedSession?.agent_status}
          tmuxSession={managedSession?.tmux_session}
          managedSessionId={managedSession?.session_id}
          isSessionDisconnected={life.isSessionDisconnected}
          isConversationLive={life.isConversationLive}
          isSessionLive={isSessionLive}
          composerHostsControl={composerHostsControl}
          sessionControlOpen={sessionControlOpen}
          onSessionControlOpenChange={setSessionControlOpen}
          codeRepository={commands.codeRepository}
          cloudAgentActions={commands.cloudAgentActions}
          parentLinkId={parentLinkId}
          handedOffFrom={handedOffFrom}
          handedOffTo={handedOffTo}
          forkFamily={branches.forkFamily}
          treePopoverOpen={forkNav.treePopoverOpen}
          conversationTeamId={conversationTeamId}
          lastBrowserPage={lastBrowserPage}
          sessionGalleryItems={sessionGalleryItems}
          filePathBase={toolMaps.filePathBase}
          latestUsage={msgs.latestUsage}
          restartPhase={restart.phase}
          restartStripStage={restart.stage}
          restartFailure={restart.failure}
          restartStartedAt={restart.startedAt}
          senderContext={senderContext}
          navigatorCurrentId={sticky.navigatorCurrentId}
          activeStickyId={sticky.activeStickyMsg?.id ?? null}
          navScrollProgress={navScrollProgress}
          onNavigatorSelect={handleNavigatorSelect}
          highlightQuery={search.highlightQuery}
          isLocalSearchOpen={search.isLocalSearchOpen}
          localSearchInputRef={search.localSearchInputRef}
          localSearchQuery={search.localSearchQuery}
          onLocalSearchQueryChange={search.setLocalSearchQuery}
          onClearHighlight={search.onClearHighlight}
          onPrevMatch={search.goToPrevMatch}
          onNextMatch={search.goToNextMatch}
          searchStatus={search.searchStatus}
          matchCount={search.matchInstances.length}
          currentMatchIndex={search.currentMatchIndex}
          convLink={convLink}
          navigateToSession={branches.navigateToSession}
          onCopyLink={copyConversationLink}
          onCopyTmuxAttach={commands.copyTmuxAttach}
          onCopyAll={commands.handleCopyAll}
          onCopyResumeCommand={commands.handleCopyResumeCommand}
          onOpenSearch={openLocalSearch}
          onOpenAskPanel={sendHandlers.openAskPanel}
          onSetDensity={prefs.setDensity}
          onToggleThinking={prefs.toggleThinking}
          onToggleStickyHeaders={sticky.toggleStickyHeaders}
          onToggleSessionContext={prefs.toggleSessionContext}
          onToggleDiff={prefs.toggleDiff}
          onTogglePublicProfilePin={commands.togglePublicProfilePin}
          onRestartSession={restart.restart}
          onOpenSessionControl={openSessionControl}
          onToggleMap={forkNav.toggleMap}
        />

        {sendHandlers.askOpen && conversation?._id && (
          <AskSessionPanel
            conversationId={String(conversation._id)}
            top={headerHeight}
            inputRef={sendHandlers.askInputRef}
            onCite={(messageId) =>
              openSessionAtMessage(String(conversation._id), messageId)
            }
            onClose={sendHandlers.closeAskPanel}
          />
        )}

        {showSticky && sticky.activeStickyMsg && (
          <ConversationStickyPrompt
            stickyElRef={stickyElRef}
            activeStickyMsg={sticky.activeStickyMsg}
            headerHeight={headerHeight}
            messages={messages}
            serverUserMessages={navIndex.serverUserMessages}
            userMsgKindMap={turns.userMsgKindMap}
            senderContext={senderContext}
            onSelect={jumps.handleSelectStickyPrompt}
            onDismiss={sticky.handleDismissStickyPrompt}
          />
        )}

        <ConversationFeedLead
          conversationId={conversation ? conversation._id.toString() : null}
          gitDiff={gitDiffData}
          diffExpanded={prefs.diffExpanded}
          leadNode={leadNode}
          leadPinned={leadPinned}
        />
        <ConversationFeed
          conversation={conversation}
          convexConvId={convexConvId}
          timeline={timeline}
          messages={messages}
          density={prefs.density}
          feedDensity={prefs.feedDensity}
          containerRef={containerRef}
          virtualizer={virtualizer}
          timelineMessageIds={navIndex.timelineMessageIds}
          isImageLightboxActive={isImageLightboxActive}
          showJumpToast={
            !!isJumpingToTarget || (!!targetMessageId && timeline.length === 0)
          }
          showSticky={showSticky}
          stickyHeight={stickyHeightRef.current}
          leadNode={leadNode}
          leadPinned={leadPinned}
          hideHeader={hideHeader}
          isOwner={isOwner}
          newSessionPage={newSessionPage}
          newSessionSlots={
            newSessionPage
              ? { foot: newSessionFootSlot, below: newSessionBelowSlot }
              : undefined
          }
          newSessionRole={
            newSessionPage
              ? {
                  picked: sendHandlers.roleRecipient,
                  onPick: sendHandlers.setRoleRecipient,
                  onDone: () => focusComposer(),
                }
              : undefined
          }
          agentControls={{
            showWorkflow: wf.showWorkflow,
            onToggleWorkflow: () => wf.setShowWorkflow((v) => !v),
            selectedWorkflowId: wf.selectedWorkflowId,
            onSelectWorkflow: wf.setSelectedWorkflowId,
            workflows: wf.workflows as any,
          }}
          hasMoreAbove={hasMoreAbove}
          hasMoreBelow={hasMoreBelow}
          isLoadingOlder={isLoadingOlder}
          isLoadingNewer={isLoadingNewer}
          foldWorkingTurns={foldWorkingTurns}
          onJumpToStoryMessage={jumps.jumpToStoryMessage}
          rows={{
            listRef: virtualizer.containerRef,
            virtualItems: virtualizer.getVirtualItems(),
            measureElement: virtualizer.measureElement,
            isSeekPlaceholder: seek.placeholder,
            renderItem,
            newItemIds: newItemIdsRef.current,
            showThinking: prefs.showThinking,
            condensedFeed: prefs.condensedFeed,
            forkSelectionIdx: forkNav.forkSelectionIdx,
            newRuleIndex,
            handoffRulesAt,
            isHostedConv: hosted.isHostedConv,
            lastActivityAt,
            now: life.now,
            agentStatus: managedSession?.agent_status,
            hostedTailCard: tailCard,
          }}
          populate={
            effectiveIsOwner
              ? (t, o) => populateInputRef.current?.(t, o)
              : undefined
          }
          handedOffTo={handedOffTo}
          convLink={convLink}
          navigateToSession={branches.navigateToSession}
        />

        <ConversationComposerDock
          conversation={conversation}
          embedded={embedded}
          effectiveIsOwner={effectiveIsOwner}
          showMessageInput={showMessageInput}
          newSessionPage={newSessionPage}
          runLogEnded={runLogEnded}
          permissionsHoldComposer={perms.permissionsHoldComposer}
          ownerComposerMounted={ownerComposerMounted}
          composerHostsControl={composerHostsControl}
          inRevealBand={band.inRevealBand}
          bandComposerOpen={band.bandComposerOpen}
          onOpenBandComposer={band.handleOpenBandComposer}
          messageInputRef={messageInputRef}
          onNewSessionFootSlot={setNewSessionFootSlot}
          onNewSessionBelowSlot={setNewSessionBelowSlot}
          scopedComposerControl={scopedComposerControl}
          composerNode={composerNode}
          composerPlaceholder={composerPlaceholder}
          onSendOverride={onSendOverride}
          onSubmitWithIntent={onSubmitWithIntent}
          onSendAndAdvance={onSendAndAdvance}
          onSendAndDismiss={
            onSendAndDismiss ?? sendHandlers.sendAndStashFallback
          }
          autoFocusInput={autoFocusInput}
          isWaitingForResponse={turns.isWaitingForResponse}
          isThinking={turns.isThinking}
          isConversationLive={life.isConversationLive}
          workingSinceTs={workingSinceForClock(
            tl.latestMessageTimestamp,
            life.now,
          )}
          workingPhrase={hosted.workingPhrase}
          isSessionDisconnected={life.isSessionDisconnected}
          isSessionStarting={life.isSessionStarting}
          isSessionReady={life.isSessionReady}
          agentStatus={composerAgentStatus(managedSession?.agent_status, {
            active: conversation?.status === "active",
            disconnected: life.isSessionDisconnected,
          })}
          deliveryStatus={managedSession?.agent_status as any}
          pendingPermissions={perms.pendingPermissions}
          permissionRole={perms.permissionRole}
          proposalConvId={perms.proposalConvId}
          hasAskUserQuestion={perms.hasAskUserQuestion}
          selectedMessageContent={forkNav.selectedMessageContent}
          selectedMessageUuid={forkNav.selectedMessageUuid}
          onClearSelection={forkNav.handleClearSelection}
          onForkFromMessage={forkActions.forkHandler}
          onForkTail={forkActions.forkTailHandler}
          onSendEscape={sendHandlers.handleSendEscape}
          onOpenNavigator={forkNav.handleOpenNavigator}
          populateInputRef={populateInputRef}
          effectiveMode={effectiveMode}
          modeSwitching={modeSwitching}
          onCycleMode={handleCycleMode}
          onMessageSent={sendHandlers.handleMessageSent}
          onLightboxChange={setIsImageLightboxActive}
          dropFilesRef={fileDrop.dropFilesRef}
          onWorkflowLaunch={
            wf.showWorkflow && wf.selectedWorkflowId
              ? wf.handleWorkflowLaunch
              : undefined
          }
          onSideQuestion={
            !newSessionPage && !onSendOverride
              ? sendHandlers.handleSideQuestion
              : undefined
          }
          askOpen={sendHandlers.askOpen}
          onCloseAskPanel={sendHandlers.closeAskPanel}
          roleRecipientName={sendHandlers.roleRecipient?.name ?? null}
          onSendToRole={sendHandlers.sendToRole}
          workflowRun={workflowRun}
          onGateRespond={wf.handleGateRespond}
          managedSession={managedSession}
          sessionControlOpen={sessionControlOpen}
          onSessionControlOpenChange={setSessionControlOpen}
          forkFamily={branches.forkFamily}
          treePopoverOpen={forkNav.treePopoverOpen}
          mapDrill={forkNav.mapDrill}
          forkAnyMessage={forkAnyMessage}
          onToggleMap={forkNav.toggleMap}
          onCloseMap={forkNav.closeMap}
          onSwitchToConversation={branches.handleTreeSwitchConversation}
          onForkFromBranch={forkActions.handleForkFromBranch}
          onRewindCurrent={forkNav.handleRewindCurrent}
          onForkReply={forkActions.handleForkReply}
          decisionItem={perms.decisionItem}
          pendingDecisions={perms.pendingDecisions}
          decisionStepper={perms.decisionStepper}
          inlineApproval={hosted.inlineApproval}
          targetMessageId={targetMessageId}
          targetNonce={targetNonce}
          onScrollToMessage={jumps.scrollToMessageById}
        />
        <ConversationScrollTools
          timelineLength={timeline.length}
          conversationId={conversation?._id}
          presenceEnabled={
            !!conversation && composerPresenceEnabled(conversation)
          }
          containerRef={containerRef}
          timelineMessageIds={navIndex.timelineMessageIds}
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
          onJumpToTop={jumps.handleJumpTopClick}
          onJumpToBottom={jumps.handleJumpBottomClick}
          onJumpToMessage={jumps.handleJumpToReaderMessage}
        />

        <ConversationShareBar
          open={shareSel.shareSelectionMode}
          selectedMessageIds={shareSel.selectedMessageIds}
          messages={messages}
          conversationTitle={conversation?.title}
          chatOn={chatOn}
          onClose={shareSel.handleCloseShareSelection}
        />
        <SelectionQuoteToolbar conversationId={conversation?._id ?? ""} />
        {conversation && hostsCommentRail && (
          <Suspense fallback={null}>
            <CommentDock
              conversationId={conversation._id.toString()}
              onJumpToMessage={jumps.scrollToMessageById}
            />
          </Suspense>
        )}
      </main>
    </ConversationProviders>
  );
  devCountElements("ConversationView2", el, performance.now() - renderStart);
  return el;
};

export const ConversationView = memo(
  forwardRef<ConversationViewHandle, ConversationViewProps>(
    ConversationViewInner,
  ),
);
