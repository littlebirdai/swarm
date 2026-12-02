import type { RefObject } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import type { useNavigatorIndex } from "../../hooks/useNavigatorIndex";
import {
  pickStickyFallback,
  resolveNavigatorCurrentId,
  resolveStickyPrompt,
  topVisibleIndexFromRects,
} from "../../lib/messageNavigator";
import {
  mountedTranscriptRow,
  publishReadingPosition,
  transcriptViewportRects,
} from "./reading-viewport";
import type { StickyMessage } from "./conversation-sticky-prompt";
import type { PaginationProps } from "./use-transcript-scroll-controller";
import type { Message, TimelineItem } from "./types";

type NavigatorIndex = ReturnType<typeof useNavigatorIndex>;

function debugLog(key: string): unknown[] {
  const host = window as unknown as Record<string, unknown[] | undefined>;
  const log = host[key] ?? [];
  host[key] = log;
  return log;
}

const STICKY_FORCE = (() => {
  try {
    return (
      typeof localStorage !== "undefined" &&
      localStorage.getItem("__STICKY_FORCE") === "1"
    );
  } catch {
    return false;
  }
})();

export interface StickyPromptTrackerInput {
  containerRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  timeline: TimelineItem[];
  conversationId: string | undefined;
  stickyUserMsgIndices: NavigatorIndex["stickyUserMsgIndices"];
  navigatorTimelineIndices: NavigatorIndex["navigatorTimelineIndices"];
  timelineMessageIds: NavigatorIndex["timelineMessageIds"];
  serverUserMessages: NavigatorIndex["serverUserMessages"];
  stickyEligibleServerIds: NavigatorIndex["stickyEligibleServerIds"];
  loadedMessageIds: NavigatorIndex["loadedMessageIds"];
  fallbackStickyContent: string | null | undefined;
  headerHeight: number;
  stickyDisabled: boolean;
  setActiveStickyMsg: (value: StickyMessage | null) => void;
  setStickyMsgVisible: (value: boolean) => void;
  setNavigatorCurrentId: (value: string | null) => void;
  jumpPendingRef: RefObject<"start" | "end" | null>;
  paginationPropsRef: RefObject<PaginationProps>;
  dismissedStickyIdsRef: RefObject<Set<string>>;
  stickyHeightRef: RefObject<number>;
  prevStickyMsgIdRef: RefObject<string | null>;
  prevStickyIdxRef: RefObject<number | null>;
  stickyGapRef: RefObject<{ prevIdx: number } | null>;
}

export function useStickyPromptTracker({
  containerRef,
  virtualizer,
  timeline,
  conversationId,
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
}: StickyPromptTrackerInput): void {
  useWatchEffect(() => {
    const el = containerRef.current;
    if (!el) {
      if (stickyUserMsgIndices.length === 0 && !fallbackStickyContent) {
        setActiveStickyMsg(null);
        setStickyMsgVisible(false);
        setNavigatorCurrentId(null);
      }
      return;
    }
    const pass = { ticking: false, frame: 0 };
    const check = () => {
      pass.ticking = false;
      if ((window as any).__STICKY_DEBUG) {
        debugLog("__STICKY_TOP").push({
          scrollTop: el.scrollTop,
          headerHeight,
          stickyDisabled,
          jumpPending: !!jumpPendingRef.current,
          idxCount: stickyUserMsgIndices.length,
          svrLen: serverUserMessages?.length ?? -1,
          hasMoreAbove: paginationPropsRef.current.hasMoreAbove,
          fb: !!fallbackStickyContent,
        });
      }
      if (jumpPendingRef.current) return;
      const scrollTop = el.scrollTop;
      const containerRect = el.getBoundingClientRect();
      const virtualItems = virtualizer.getVirtualItems();
      const rects = transcriptViewportRects(virtualizer, virtualItems);
      const { topVisibleIndex, visible } = topVisibleIndexFromRects(
        rects,
        containerRect.top,
        containerRect.bottom,
      );
      publishReadingPosition(
        conversationId,
        rects,
        topVisibleIndex,
        containerRect.top,
        timelineMessageIds,
      );
      const topTs =
        timeline[Math.max(topVisibleIndex, 0)]?.timestamp ?? Infinity;
      const laterUnloaded = (resolvedIndex: number | undefined) =>
        pickStickyFallback(
          serverUserMessages,
          loadedMessageIds,
          topTs,
          resolvedIndex === undefined
            ? -Infinity
            : (timeline[resolvedIndex]?.timestamp ?? -Infinity),
          stickyEligibleServerIds,
        );
      const navAbove = laterUnloaded(
        resolveStickyPrompt(
          navigatorTimelineIndices,
          topVisibleIndex,
          new Set(),
        )?.index,
      );
      const navId =
        navAbove?.id ??
        resolveNavigatorCurrentId(
          navigatorTimelineIndices,
          timelineMessageIds,
          topVisibleIndex,
          null,
        );
      setNavigatorCurrentId(navId);

      const bannerOff = stickyDisabled && !STICKY_FORCE;
      const stickyInWindow = resolveStickyPrompt(
        stickyUserMsgIndices,
        topVisibleIndex,
        visible,
      );
      const stickyAbove = laterUnloaded(stickyInWindow?.index);
      const stickyResolved = stickyAbove ? null : stickyInWindow;
      if ((window as any).__STICKY_DEBUG) {
        debugLog("__STICKY_LOG").push({
          scrollTop,
          headerHeight,
          stickyDisabled,
          idxCount: stickyUserMsgIndices.length,
          topVisibleIndex,
          navId,
          stickyIdx: stickyResolved?.index ?? null,
          fb: !!fallbackStickyContent,
          clientHeight: el.clientHeight,
          hasMoreAbove: paginationPropsRef.current.hasMoreAbove,
          svrLen: serverUserMessages?.length ?? -1,
        });
      }

      if (bannerOff) {
        setActiveStickyMsg(null);
        setStickyMsgVisible(false);
        return;
      }

      if (stickyResolved) {
        const item = timeline[stickyResolved.index];
        if (item?.type !== "message") return;
        const msg = item.data as Message;
        const msgId = msg._id;
        if (dismissedStickyIdsRef.current.has(msgId)) {
          setActiveStickyMsg(null);
          setStickyMsgVisible(false);
          return;
        }
        let hideForNextMsg = false;
        const stickyBottom = headerHeight + stickyHeightRef.current;
        const nextArrayIdx =
          stickyUserMsgIndices.indexOf(stickyResolved.index) + 1;
        if (nextArrayIdx > 0 && nextArrayIdx < stickyUserMsgIndices.length) {
          const nextTlIdx = stickyUserMsgIndices[nextArrayIdx];
          const nextVItem = virtualItems.find((v) => v.index === nextTlIdx);
          if (nextVItem) {
            const nextDom = mountedTranscriptRow(virtualizer, nextVItem);
            const nextTop = nextDom
              ? nextDom.getBoundingClientRect().top - containerRect.top
              : nextVItem.start - scrollTop;
            if (nextTop < stickyBottom) hideForNextMsg = true;
          }
        }
        const prevId = prevStickyMsgIdRef.current;
        if (msgId !== prevId) {
          if (
            prevId !== null &&
            prevId !== "__fallback__" &&
            prevStickyIdxRef.current !== null
          ) {
            stickyGapRef.current = { prevIdx: prevStickyIdxRef.current };
          }
          prevStickyMsgIdRef.current = msgId;
          prevStickyIdxRef.current = stickyResolved.index;
        }
        let inGap = false;
        if (stickyGapRef.current) {
          const gapVItem = virtualItems.find(
            (v) => v.index === stickyGapRef.current!.prevIdx,
          );
          if (gapVItem) {
            const prevMsgTopVisual = gapVItem.start - scrollTop;
            if (prevMsgTopVisual < headerHeight + 200) {
              inGap = true;
            } else {
              stickyGapRef.current = null;
            }
          } else {
            stickyGapRef.current = null;
          }
        }
        setActiveStickyMsg({
          index: stickyResolved.index,
          content: msg.content!,
          id: msgId,
          fromUserId: msg.from_user_id,
        });
        setStickyMsgVisible(
          !stickyResolved.hidden && !inGap && !hideForNextMsg,
        );
      } else if (stickyAbove) {
        prevStickyMsgIdRef.current = stickyAbove.id;
        prevStickyIdxRef.current = null;
        stickyGapRef.current = null;
        setActiveStickyMsg({
          index: -1,
          content: stickyAbove.content,
          id: stickyAbove.id,
          fromUserId: stickyAbove.fromUserId,
        });
        setStickyMsgVisible(true);
      } else if (fallbackStickyContent && scrollTop > el.clientHeight) {
        prevStickyMsgIdRef.current = "__fallback__";
        prevStickyIdxRef.current = null;
        stickyGapRef.current = null;
        setActiveStickyMsg({
          index: -1,
          content: fallbackStickyContent,
          id: "__fallback__",
        });
        setStickyMsgVisible(true);
      } else {
        prevStickyMsgIdRef.current = null;
        prevStickyIdxRef.current = null;
        stickyGapRef.current = null;
        setActiveStickyMsg(null);
        setStickyMsgVisible(false);
      }
    };
    const schedule = () => {
      if (!pass.ticking) {
        pass.ticking = true;
        pass.frame = requestAnimationFrame(check);
      }
    };
    schedule();
    el.addEventListener("scroll", schedule, { passive: true });
    return () => {
      el.removeEventListener("scroll", schedule);
      cancelAnimationFrame(pass.frame);
    };
  }, [
    stickyUserMsgIndices,
    navigatorTimelineIndices,
    timelineMessageIds,
    virtualizer,
    timeline,
    fallbackStickyContent,
    serverUserMessages,
    stickyEligibleServerIds,
    loadedMessageIds,
    headerHeight,
    stickyDisabled,
    conversationId,
    containerRef,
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
  ]);
}
