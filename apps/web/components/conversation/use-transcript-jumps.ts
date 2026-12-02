import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useEventListener } from "../../hooks/useEventListener";
import type { useTimelineTurns } from "../../hooks/useTimelineTurns";
import { messageRowKey } from "../../lib/messageRowKey";
import { useInboxStore } from "../../store/inboxStore";
import {
  jumpRowForMessage,
  settleTimelineItemAtOffset,
} from "../conversationScroll";
import type { StickyMessage } from "./conversation-sticky-prompt";
import type { ScrollToEdge } from "./use-transcript-virtualizer";
import type {
  ConversationDensity,
  Message,
  MessageFeedDensity,
  TimelineItem,
} from "./types";

type Turns = ReturnType<typeof useTimelineTurns>;
type JumpEdge = "start" | "end" | null;

const HIGHLIGHT_MS = 2000;
const TARGET_HIGHLIGHT_MS = 3000;
const PAGINATION_COOLDOWN_MS = 1000;
const STORY_JUMP_TRIES = 16;

export interface TranscriptJumpsInput {
  conversationId: string | undefined;
  containerRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  timeline: TimelineItem[];
  timelineRef: RefObject<any[]>;
  loadedIdsRef: RefObject<Set<string>>;
  feedDensity: MessageFeedDensity;
  turnAggregates: Turns["turnAggregates"];
  nudgeRuns: Turns["nudgeRuns"];
  expandedGroups: Set<string>;
  setExpandedGroups: Dispatch<SetStateAction<Set<string>>>;
  setDensity: (d: ConversationDensity) => void;
  setUserScrolled: (v: boolean) => void;
  setHighlightedMessageId: Dispatch<SetStateAction<string | null>>;
  setGuestStayAtTop: (v: boolean) => void;
  targetMessageId: string | undefined;
  targetNonce: number | undefined;
  hasScrolledToTargetRef: RefObject<boolean>;
  onTargetSettledRef: RefObject<
    ((messageId: string, nonce: number | undefined) => void) | undefined
  >;
  activeStickyMsg: StickyMessage | null;
  hasMoreAbove: boolean | undefined;
  hasMoreBelow: boolean | undefined;
  onJumpToTimestamp: ((timestamp: number) => void) | undefined;
  onJumpToStart: (() => void) | undefined;
  onJumpToEnd: (() => void) | undefined;
  jumpPending: JumpEdge;
  setJumpPending: (v: JumpEdge) => void;
  jumpDirectionRef: RefObject<JumpEdge>;
  paginationCooldownRef: RefObject<number>;
  scrollToEdgeRef: RefObject<ScrollToEdge>;
  handleCancelJump: () => void;
}

function clearLocationHash() {
  history.replaceState(
    null,
    "",
    window.location.pathname + window.location.search,
  );
}

export function useTranscriptJumps({
  conversationId,
  containerRef,
  virtualizer,
  timeline,
  timelineRef,
  loadedIdsRef,
  feedDensity,
  turnAggregates,
  nudgeRuns,
  expandedGroups,
  setExpandedGroups,
  setDensity,
  setUserScrolled,
  setHighlightedMessageId,
  setGuestStayAtTop,
  targetMessageId,
  targetNonce,
  hasScrolledToTargetRef,
  onTargetSettledRef,
  activeStickyMsg,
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
}: TranscriptJumpsInput) {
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
        if (tries < STORY_JUMP_TRIES) setTimeout(() => attempt(tries + 1), 150);
      };
      setTimeout(() => attempt(0), 60);
    },
    [
      onJumpToTimestamp,
      setDensity,
      setHighlightedMessageId,
      containerRef,
      loadedIdsRef,
    ],
  );

  const scrollToMessageById = useCallback(
    (messageId: string) => {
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
        setTimeout(() => setHighlightedMessageId(null), HIGHLIGHT_MS);
      } else if (conversationId) {
        useInboxStore
          .getState()
          .requestNavigate(conversationId, { scrollToMessageId: messageId });
      }
    },
    [
      timeline,
      virtualizer,
      conversationId,
      feedDensity,
      turnAggregates,
      nudgeRuns,
      expandedGroups,
      setExpandedGroups,
      setUserScrolled,
      setHighlightedMessageId,
    ],
  );

  const scrollToHash = useCallback(() => {
    if (!timeline.length || !window.location.hash) return;
    if (targetMessageId && !hasScrolledToTargetRef.current) return;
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
          setTimeout(() => setHighlightedMessageId(null), TARGET_HIGHLIGHT_MS);
        }
        clearLocationHash();
      }, 100);
    }
  }, [
    timeline,
    virtualizer,
    targetMessageId,
    hasScrolledToTargetRef,
    setUserScrolled,
    setHighlightedMessageId,
  ]);

  useWatchEffect(() => {
    scrollToHash();
  }, [timeline.length, virtualizer, targetMessageId]);

  useEventListener("hashchange", () => scrollToHash());

  useWatchEffect(() => {
    if (
      !targetMessageId ||
      timeline.length === 0 ||
      hasScrolledToTargetRef.current
    ) {
      return;
    }
    const jump = jumpRowForMessage(targetMessageId, feedDensity, {
      ...turnAggregates,
      nudgeHeadOf: nudgeRuns.headOf,
    });
    const expandKey = jump.expandKey;
    if (expandKey && !expandedGroups.has(expandKey)) {
      setExpandedGroups((prev) => {
        if (prev.has(expandKey)) return prev;
        const next = new Set(prev);
        next.add(expandKey);
        return next;
      });
    }
    const itemIndex = timeline.findIndex(
      (item) => item.type === "message" && item.data._id === jump.scrollToId,
    );
    if (itemIndex >= 0) {
      hasScrolledToTargetRef.current = true;
      setUserScrolled(true);
      const container = containerRef.current;
      if (!container) return;
      const targetItem = timeline[itemIndex];
      const scrollToId = jump.scrollToId;
      settleTimelineItemAtOffset(container, virtualizer, itemIndex, 50, {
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
          setTimeout(() => setHighlightedMessageId(null), TARGET_HIGHLIGHT_MS);
          if (window.location.hash) clearLocationHash();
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
    hasScrolledToTargetRef,
    setExpandedGroups,
    setUserScrolled,
    containerRef,
    timelineRef,
    setHighlightedMessageId,
    onTargetSettledRef,
  ]);

  const handleSelectStickyPrompt = useCallback(() => {
    if (!activeStickyMsg) return;
    if (activeStickyMsg.index >= 0) {
      virtualizer.scrollToIndex(activeStickyMsg.index, { align: "start" });
    } else if (
      activeStickyMsg.id &&
      activeStickyMsg.id !== "__fallback__" &&
      conversationId
    ) {
      useInboxStore.getState().requestNavigate(conversationId, {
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
    conversationId,
    onJumpToStart,
    setJumpPending,
    jumpDirectionRef,
  ]);

  const handleJumpTopClick = useCallback(() => {
    if (jumpPending === "start") {
      handleCancelJump();
    } else if (hasMoreAbove && onJumpToStart) {
      jumpDirectionRef.current = "start";
      setJumpPending("start");
      onJumpToStart();
    } else {
      setUserScrolled(true);
      paginationCooldownRef.current = Date.now() + PAGINATION_COOLDOWN_MS;
      scrollToEdgeRef.current("top");
    }
  }, [
    jumpPending,
    handleCancelJump,
    hasMoreAbove,
    onJumpToStart,
    setJumpPending,
    setUserScrolled,
    jumpDirectionRef,
    paginationCooldownRef,
    scrollToEdgeRef,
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
      paginationCooldownRef.current = Date.now() + PAGINATION_COOLDOWN_MS;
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
    jumpDirectionRef,
    paginationCooldownRef,
    scrollToEdgeRef,
  ]);

  const handleJumpToReaderMessage = useCallback(
    (id: string) => {
      if (!conversationId) return;
      useInboxStore.getState().requestNavigate(conversationId, {
        scrollToMessageId: id,
      });
    },
    [conversationId],
  );

  return {
    jumpToStoryMessage,
    scrollToMessageById,
    handleSelectStickyPrompt,
    handleJumpTopClick,
    handleJumpBottomClick,
    handleJumpToReaderMessage,
  };
}
