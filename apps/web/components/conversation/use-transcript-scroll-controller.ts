import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { cssZoomOf } from "../../lib/cssZoom";
import { visibleInterval } from "../../lib/windowVisibleWork";
import { VLIST_LEGACY } from "../../lib/virtualList/legacyFlags";
import type { ScrollHold } from "../../lib/virtualList/scrollHold";
import {
  initialScrollEdge,
  isJumpReadyToScroll,
  loadOlderNeedsNoRead,
  READER_SCROLL_WINDOW_MS,
  releaseScrollTarget,
  shouldLoadNewer,
  shouldLoadOlder,
  shouldResumeFollow,
} from "../conversationScroll";
import type { createScrollProgressSignal } from "./scrollProgressSignal";
import type {
  ScrollToEdge,
  TranscriptScrollContext,
} from "./use-transcript-virtualizer";
import type { TimelineItem } from "./types";

const TOP_LOAD_TRIGGER_PX = 600;
const BOTTOM_LOAD_TRIGGER_PX = 600;

export interface PageAnchor {
  id: string;
  relTop: number;
  scrollHeight: number;
  scrollTop: number;
  dir: "older" | "newer";
  until: number;
  loading?: boolean;
}

export interface PaginationProps {
  hasMoreAbove: boolean;
  hasMoreBelow: boolean;
  isLoadingOlder: boolean;
  isLoadingNewer: boolean;
  onLoadOlder: (() => void) | undefined;
  onLoadNewer: (() => void) | undefined;
}

export interface BranchAnchor {
  sourceId: string;
  targetId: string;
  messageUuid: string;
  timestamp: number;
  offset: number;
  at: number;
  jumped: boolean;
}

export function capturePageAnchor(
  pageAnchorRef: RefObject<PageAnchor | null>,
  sc: HTMLElement,
  dir: "older" | "newer",
  until = Date.now() + 15_000,
): void {
  const scTop = sc.getBoundingClientRect().top;
  let anchorEl: Element | null = null;
  for (const m of sc.querySelectorAll('[id^="msg-"]')) {
    if (m.getBoundingClientRect().bottom > scTop + 1) {
      anchorEl = m;
      break;
    }
  }
  pageAnchorRef.current = anchorEl
    ? {
        id: anchorEl.id,
        relTop: (anchorEl.getBoundingClientRect().top - scTop) / cssZoomOf(sc),
        scrollHeight: sc.scrollHeight,
        scrollTop: sc.scrollTop,
        dir,
        until,
        loading: pageAnchorRef.current?.loading,
      }
    : null;
}

function virtualListOverfills(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
): boolean {
  const viewport = virtualizer.scrollRect?.height ?? 0;
  return viewport > 0 && virtualizer.getTotalSize() > viewport;
}

export interface TranscriptScrollControllerInput {
  conversationId: string | undefined;
  containerRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  timeline: TimelineItem[];
  messageCount: number | undefined;
  messagesLength: number;
  loadedStartIndex: number | undefined;
  hasMoreAbove: boolean | undefined;
  hasMoreBelow: boolean | undefined;
  isLoadingOlder: boolean | undefined;
  isLoadingNewer: boolean | undefined;
  openAtTop: boolean;
  highlightQuery: string | undefined;
  onJumpToEnd: (() => void) | undefined;
  initialScrollDone: boolean;
  setInitialScrollDone: (done: boolean) => void;
  setIsScrollable: (value: boolean) => void;
  setIsNearTop: (value: boolean) => void;
  setIsNearBottom: (value: boolean) => void;
  setUserScrolled: (value: boolean) => void;
  setGuestStayAtTop: (value: boolean) => void;
  setJumpPending: (value: "start" | "end" | null) => void;
  updateScrollProgress: (
    instance: Virtualizer<HTMLDivElement, Element>,
  ) => void;
  navScrollProgress: ReturnType<typeof createScrollProgressSignal>;
  scrollToEdgeRef: RefObject<ScrollToEdge>;
  holdRef: RefObject<ScrollHold | null>;
  userScrolledRef: RefObject<boolean>;
  isNearBottomRef: RefObject<boolean>;
  lastScrollTopRef: RefObject<number>;
  readerDownAtRef: RefObject<number>;
  scrollbarHeldRef: RefObject<boolean>;
  scrollProgressRef: RefObject<HTMLDivElement | null>;
  jumpPendingRef: RefObject<"start" | "end" | null>;
  jumpDirectionRef: RefObject<"start" | "end" | null>;
  scrollCtxRef: RefObject<TranscriptScrollContext>;
  pageAnchorRef: RefObject<PageAnchor | null>;
  paginationPropsRef: RefObject<PaginationProps>;
  paginationCooldownRef: RefObject<number>;
  loadOlderArmedRef: RefObject<boolean>;
  loadNewerArmedRef: RefObject<boolean>;
  isPaginatingRef: RefObject<boolean>;
  prevTimelineLengthRef: RefObject<number>;
  branchAnchorRef: RefObject<BranchAnchor | null>;
}

export function useTranscriptScrollController({
  containerRef,
  isNearBottomRef,
  setIsScrollable,
  setIsNearTop,
  setIsNearBottom,
  pageAnchorRef,
  lastScrollTopRef,
  paginationCooldownRef,
  setUserScrolled,
  scrollbarHeldRef,
  readerDownAtRef,
  scrollProgressRef,
  jumpPendingRef,
  scrollCtxRef,
  virtualizer,
  isLoadingOlder,
  isLoadingNewer,
  paginationPropsRef,
  loadOlderArmedRef,
  loadNewerArmedRef,
  userScrolledRef,
  isPaginatingRef,
  updateScrollProgress,
  messageCount,
  messagesLength,
  loadedStartIndex,
  timeline,
  initialScrollDone,
  setInitialScrollDone,
  hasMoreAbove,
  hasMoreBelow,
  openAtTop,
  highlightQuery,
  branchAnchorRef,
  navScrollProgress,
  scrollToEdgeRef,
  holdRef,
  jumpDirectionRef,
  setGuestStayAtTop,
  setJumpPending,
  onJumpToEnd,
  conversationId,
  prevTimelineLengthRef,
}: TranscriptScrollControllerInput): { handleCancelJump: () => void } {
  "use no memo";
  useMountEffect(() => {
    const scrollContainer = containerRef.current;
    if (!scrollContainer) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
      if (clientHeight === 0) return;
      const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
      const isAtBottom = distanceFromBottom < 100;
      isNearBottomRef.current = isAtBottom;

      setIsScrollable(scrollHeight > clientHeight + 10);
      setIsNearTop(scrollTop < 200);
      setIsNearBottom(distanceFromBottom < 200);

      const inFlight = pageAnchorRef.current;
      if (inFlight && Date.now() <= inFlight.until)
        capturePageAnchor(
          pageAnchorRef,
          scrollContainer,
          inFlight.dir,
          inFlight.until,
        );

      const scrolledDown = scrollTop > lastScrollTopRef.current + 2;
      const scrolledUp = scrollTop < lastScrollTopRef.current - 2;
      lastScrollTopRef.current = scrollTop;

      if (scrolledUp && Date.now() >= paginationCooldownRef.current) {
        setUserScrolled(true);
      }

      const readerMovingDown =
        scrollbarHeldRef.current ||
        Date.now() - readerDownAtRef.current < READER_SCROLL_WINDOW_MS;
      if (
        shouldResumeFollow({
          nearBottom: isAtBottom,
          scrolledDown,
          readerMovingDown,
        })
      ) {
        setUserScrolled(false);
      }

      if (scrollProgressRef.current && !jumpPendingRef.current) {
        const ctx = scrollCtxRef.current;
        const totalMessages = ctx.messageCount;
        const isPaginated = totalMessages > 150;
        let progress: number;
        if (isPaginated) {
          const items = virtualizer.getVirtualItems();
          if (items.length > 0) {
            const centerIdx = items[Math.floor(items.length / 2)].index;
            const tLen = Math.max(ctx.timelineLen, 1);
            progress =
              totalMessages > 0
                ? Math.max(
                    0,
                    Math.min(
                      1,
                      (ctx.loadedStartIndex +
                        (centerIdx / tLen) * ctx.messagesLen) /
                        totalMessages,
                    ),
                  )
                : 1;
          } else {
            progress = 0;
          }
        } else {
          const maxScroll = scrollHeight - clientHeight;
          progress = maxScroll > 0 ? scrollTop / maxScroll : 1;
        }
        scrollProgressRef.current.style.height = `${progress * 100}%`;
      }
    };

    scrollContainer.addEventListener("scroll", handleScroll);
    const scrollRafId = requestAnimationFrame(handleScroll);

    return () => {
      cancelAnimationFrame(scrollRafId);
      scrollContainer.removeEventListener("scroll", handleScroll);
    };
  });
  useWatchEffect(() => {
    const a = pageAnchorRef.current;
    if (!a) return;
    if (isLoadingOlder || isLoadingNewer) a.loading = true;
    else if (a.loading) pageAnchorRef.current = null;
  }, [isLoadingOlder, isLoadingNewer, pageAnchorRef]);
  const maybeLoadOlder = useCallback(() => {
    const sc = containerRef.current;
    const pp = paginationPropsRef.current;
    if (
      !sc ||
      !pp.onLoadOlder ||
      !pp.hasMoreAbove ||
      pp.isLoadingOlder ||
      pp.isLoadingNewer ||
      Date.now() < paginationCooldownRef.current
    )
      return;
    const observed = virtualizer.scrollRect;
    if (
      observed &&
      loadOlderNeedsNoRead({
        armed: loadOlderArmedRef.current,
        viewport: observed.height,
        totalSize: virtualizer.getTotalSize(),
        scrollOffset: virtualizer.scrollOffset ?? 0,
        triggerPx: TOP_LOAD_TRIGGER_PX,
      })
    )
      return;
    if (sc.clientHeight === 0) return;
    const underfilled = sc.scrollHeight <= sc.clientHeight;
    if (!loadOlderArmedRef.current && !underfilled) return;
    if (
      !shouldLoadOlder({
        underfilled,
        nearTop: sc.scrollTop < TOP_LOAD_TRIGGER_PX,
        userScrolled: userScrolledRef.current,
        hasMoreAbove: pp.hasMoreAbove,
        isLoadingOlder: pp.isLoadingOlder,
        isLoadingNewer: pp.isLoadingNewer,
        cooldownActive: Date.now() < paginationCooldownRef.current,
      })
    )
      return;
    loadOlderArmedRef.current = false;
    capturePageAnchor(pageAnchorRef, sc, "older");
    isPaginatingRef.current = true;
    paginationCooldownRef.current = Date.now() + 700;
    pp.onLoadOlder();
  }, [
    containerRef,
    paginationPropsRef,
    paginationCooldownRef,
    virtualizer,
    loadOlderArmedRef,
    userScrolledRef,
    isPaginatingRef,
    pageAnchorRef,
  ]);

  const maybeLoadNewer = useCallback(() => {
    const sc = containerRef.current;
    const pp = paginationPropsRef.current;
    if (
      !sc ||
      !pp.onLoadNewer ||
      !pp.hasMoreBelow ||
      pp.isLoadingOlder ||
      pp.isLoadingNewer ||
      Date.now() < paginationCooldownRef.current
    )
      return;
    if (virtualizer.scrollRect?.height === 0) return;
    if (!loadNewerArmedRef.current && virtualListOverfills(virtualizer)) return;
    if (sc.clientHeight === 0) return;
    if (!loadNewerArmedRef.current && sc.scrollHeight > sc.clientHeight) return;
    if (
      !shouldLoadNewer({
        nearBottom:
          sc.scrollHeight - sc.scrollTop - sc.clientHeight <
          BOTTOM_LOAD_TRIGGER_PX,
        hasMoreBelow: pp.hasMoreBelow,
        isLoadingOlder: pp.isLoadingOlder,
        isLoadingNewer: pp.isLoadingNewer,
        cooldownActive: Date.now() < paginationCooldownRef.current,
      })
    )
      return;
    loadNewerArmedRef.current = false;
    capturePageAnchor(pageAnchorRef, sc, "newer");
    isPaginatingRef.current = true;
    paginationCooldownRef.current = Date.now() + 700;
    pp.onLoadNewer();
  }, [
    containerRef,
    paginationPropsRef,
    paginationCooldownRef,
    virtualizer,
    loadNewerArmedRef,
    isPaginatingRef,
    pageAnchorRef,
  ]);

  const totalSize = virtualizer.getTotalSize();
  useWatchEffect(() => {
    updateScrollProgress(virtualizer);
  }, [
    messageCount,
    messagesLength,
    timeline.length,
    loadedStartIndex,
    totalSize,
    virtualizer,
    updateScrollProgress,
  ]);

  useWatchEffect(() => {
    if (!initialScrollDone) return;
    const fill = () => {
      maybeLoadOlder();
      maybeLoadNewer();
    };
    fill();
    const wait = paginationCooldownRef.current - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(fill, wait + 16);
    return () => clearTimeout(timer);
  }, [
    initialScrollDone,
    timeline.length,
    totalSize,
    hasMoreAbove,
    hasMoreBelow,
    isLoadingOlder,
    isLoadingNewer,
    paginationCooldownRef,
    maybeLoadOlder,
    maybeLoadNewer,
  ]);

  useLayoutEffect(() => {
    const a = pageAnchorRef.current;
    if (!a) return;
    pageAnchorRef.current = null;
    if (Date.now() > a.until) return;
    const sc = containerRef.current;
    if (!sc) return;
    paginationCooldownRef.current = Date.now() + 500;
    const pinExact = () => {
      const el = sc.querySelector(`#${CSS.escape(a.id)}`);
      if (!el) return false;
      const correction =
        (el.getBoundingClientRect().top - sc.getBoundingClientRect().top) /
          cssZoomOf(sc) -
        a.relTop;
      if (correction !== 0) sc.scrollTop += correction;
      lastScrollTopRef.current = sc.scrollTop;
      return true;
    };
    if (!pinExact()) {
      if (a.dir === "older") {
        const grew = sc.scrollHeight - a.scrollHeight;
        if (grew > 0) {
          sc.scrollTop += grew;
          lastScrollTopRef.current = sc.scrollTop;
        }
      } else {
        sc.scrollTop = a.scrollTop;
        lastScrollTopRef.current = sc.scrollTop;
      }
    }
    requestAnimationFrame(() => {
      pinExact();
      paginationCooldownRef.current = 0;
    });
  }, [
    timeline.length,
    pageAnchorRef,
    containerRef,
    paginationCooldownRef,
    lastScrollTopRef,
  ]);

  useWatchEffect(() => {
    const hasNewMessages = timeline.length > prevTimelineLengthRef.current;
    prevTimelineLengthRef.current = timeline.length;
    if (!initialScrollDone) return;
    if (hasNewMessages && isPaginatingRef.current) {
      isPaginatingRef.current = false;
    }
  }, [
    timeline.length,
    initialScrollDone,
    prevTimelineLengthRef,
    isPaginatingRef,
  ]);

  const stopLegacyLandingRef = useRef<(() => void) | null>(null);
  const stopLandingCooldownRef = useRef<(() => void) | null>(null);
  useLayoutEffect(
    () => () => {
      stopLegacyLandingRef.current?.();
      stopLandingCooldownRef.current?.();
    },
    [conversationId],
  );

  useLayoutEffect(() => {
    if (timeline.length === 0 || initialScrollDone) return;
    const edge = initialScrollEdge({
      guest: !!openAtTop,
      hasExplicitTarget: !!(window.location.hash || highlightQuery),
    });
    if (edge === null) {
      setInitialScrollDone(true);
      return;
    }
    if (branchAnchorRef.current?.targetId === conversationId) {
      setInitialScrollDone(true);
      return;
    }
    const scheduleLandingCooldown = (el: HTMLDivElement) => {
      stopLandingCooldownRef.current?.();
      const timer = setTimeout(() => {
        stopLandingCooldownRef.current = null;
        paginationCooldownRef.current = 0;
        if (el.isConnected) el.dispatchEvent(new Event("scroll"));
      }, 1000);
      stopLandingCooldownRef.current = () => clearTimeout(timer);
    };
    const sc = containerRef.current;
    if (sc && edge === "top") {
      paginationCooldownRef.current = Date.now() + 1000;
      if (timeline.length > 0) virtualizer.scrollToIndex(0, { align: "start" });
      sc.scrollTop = 0;
      lastScrollTopRef.current = 0;
      navScrollProgress.set(0);
      scheduleLandingCooldown(sc);
      setInitialScrollDone(true);
      return;
    }
    if (sc) {
      paginationCooldownRef.current = Date.now() + 1000;
      if (!VLIST_LEGACY) {
        scrollToEdgeRef.current("bottom", {
          bailOnUserScroll: true,
          holdMs: 8000,
        });
        lastScrollTopRef.current = sc.scrollTop;
        scheduleLandingCooldown(sc);
        setInitialScrollDone(true);
        return;
      }
      scrollToEdgeRef.current("bottom", { bailOnUserScroll: true });
      lastScrollTopRef.current = sc.scrollTop;
      const settleStart = Date.now();
      stopLegacyLandingRef.current?.();
      const stop = visibleInterval(() => {
        const el = containerRef.current;
        if (!el || userScrolledRef.current || Date.now() - settleStart > 8000) {
          stop();
          return;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight > 20)
          scrollToEdgeRef.current("bottom", { bailOnUserScroll: true });
      }, 350);
      stopLegacyLandingRef.current = stop;
      scheduleLandingCooldown(sc);
    }
    setInitialScrollDone(true);
  }, [
    timeline.length,
    highlightQuery,
    initialScrollDone,
    virtualizer,
    openAtTop,
    conversationId,
    branchAnchorRef,
    containerRef,
    lastScrollTopRef,
    navScrollProgress,
    paginationCooldownRef,
    scrollToEdgeRef,
    setInitialScrollDone,
    userScrolledRef,
  ]);

  useWatchEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    const release = () => {
      releaseScrollTarget(virtualizer);
      holdRef.current?.release();
    };
    const readerEvents = ["touchmove", "pointerdown", "keydown"] as const;
    for (const ev of readerEvents)
      sc.addEventListener(ev, release, { passive: true });
    const movingDown = () => {
      readerDownAtRef.current = Date.now();
    };
    const touch: { y: number | null } = { y: null };
    const onTouchStart = (e: TouchEvent) => {
      touch.y = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y == null) return;
      if (touch.y != null && y < touch.y) movingDown();
      touch.y = y;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable || t?.closest?.("input, textarea, select"))
        return;
      if (["ArrowDown", "PageDown", "End", " "].includes(e.key)) movingDown();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target !== sc || e.offsetX <= sc.clientWidth) return;
      scrollbarHeldRef.current = true;
      const up = () => {
        scrollbarHeldRef.current = false;
        movingDown();
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
      };
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
    };
    sc.addEventListener("touchstart", onTouchStart, { passive: true });
    sc.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("keydown", onKeyDown, true);
    sc.addEventListener("pointerdown", onPointerDown);
    const onWheel = (e: WheelEvent) => {
      release();
      if (e.deltaY > 0) movingDown();
      if (e.deltaY < 0) {
        setUserScrolled(true);
        loadOlderArmedRef.current = true;
        maybeLoadOlder();
      } else if (e.deltaY > 0) {
        loadNewerArmedRef.current = true;
        maybeLoadNewer();
      }
    };
    sc.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      sc.removeEventListener("wheel", onWheel);
      sc.removeEventListener("touchstart", onTouchStart);
      sc.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKeyDown, true);
      sc.removeEventListener("pointerdown", onPointerDown);
      for (const ev of readerEvents) sc.removeEventListener(ev, release);
    };
  }, [
    setUserScrolled,
    virtualizer,
    containerRef,
    holdRef,
    readerDownAtRef,
    scrollbarHeldRef,
    loadOlderArmedRef,
    loadNewerArmedRef,
    maybeLoadOlder,
    maybeLoadNewer,
  ]);

  useLayoutEffect(() => {
    if (
      !isJumpReadyToScroll({
        direction: jumpDirectionRef.current,
        hasTimeline: timeline.length > 0,
        isLoadingOlder: paginationPropsRef.current.isLoadingOlder,
        isLoadingNewer: paginationPropsRef.current.isLoadingNewer,
      })
    )
      return;
    const dir = jumpDirectionRef.current!;
    jumpDirectionRef.current = null;
    paginationCooldownRef.current = Date.now() + 900;
    setUserScrolled(dir === "start");
    if (dir === "end") setGuestStayAtTop(false);

    scrollToEdgeRef.current(dir === "start" ? "top" : "bottom");

    const edgeProgress = dir === "start" ? 0 : 1;
    if (scrollProgressRef.current)
      scrollProgressRef.current.style.height = `${edgeProgress * 100}%`;
    navScrollProgress.set(edgeProgress);

    setJumpPending(null);
  }, [
    timeline,
    virtualizer,
    jumpDirectionRef,
    paginationPropsRef,
    paginationCooldownRef,
    setUserScrolled,
    setGuestStayAtTop,
    scrollToEdgeRef,
    scrollProgressRef,
    navScrollProgress,
    setJumpPending,
  ]);

  const handleCancelJump = useCallback(() => {
    jumpDirectionRef.current = null;
    setJumpPending(null);
    paginationCooldownRef.current = Date.now() + 500;
    onJumpToEnd?.();
  }, [onJumpToEnd, setJumpPending, jumpDirectionRef, paginationCooldownRef]);
  return { handleCancelJump };
}
