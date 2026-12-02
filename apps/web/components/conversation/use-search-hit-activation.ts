import {
  useMemo,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import type { useTimelineTurns } from "../../hooks/useTimelineTurns";
import {
  markActive,
  planActivation,
  searchMarksIn,
  skipDeadHit,
} from "../../lib/conversationSearch";
import { jumpRowForMessage } from "../conversationScroll";
import type { useConversationSearch } from "./use-conversation-search";
import type { Message, MessageFeedDensity, TimelineItem } from "./types";

type Search = ReturnType<typeof useConversationSearch>;
type Turns = ReturnType<typeof useTimelineTurns>;

const SETTLE_DELAYS_MS = [250, 700, 1500, 3000];
const LAST_SETTLE_MS = 3000;
const READER_EVENTS = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

export interface SearchHitActivationInput {
  containerRef: RefObject<HTMLDivElement | null>;
  stickyElRef: RefObject<HTMLDivElement | null>;
  loadedIdsRef: RefObject<Set<string>>;
  currentMatchIndexRef: RefObject<number>;
  matchInstancesRef: RefObject<Search["matchInstances"]>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  messages: Message[];
  timeline: TimelineItem[];
  feedDensity: MessageFeedDensity;
  turnAggregates: Turns["turnAggregates"];
  nudgeRuns: Turns["nudgeRuns"];
  expandedGroups: Set<string>;
  setExpandedGroups: Dispatch<SetStateAction<Set<string>>>;
  setUserScrolled: (v: boolean) => void;
  onJumpToTimestamp: ((timestamp: number) => void) | undefined;
  pendingHitRef: Search["pendingHitRef"];
  activeHit: Search["activeHit"];
  setActiveHit: Search["setActiveHit"];
  activationSeqRef: Search["activationSeqRef"];
  activationTick: Search["activationTick"];
  setCurrentMatchIndex: Search["setCurrentMatchIndex"];
}

export function useSearchHitActivation({
  containerRef,
  stickyElRef,
  loadedIdsRef,
  currentMatchIndexRef,
  matchInstancesRef,
  virtualizer,
  messages,
  timeline,
  feedDensity,
  turnAggregates,
  nudgeRuns,
  expandedGroups,
  setExpandedGroups,
  setUserScrolled,
  onJumpToTimestamp,
  pendingHitRef,
  activeHit,
  setActiveHit,
  activationSeqRef,
  activationTick,
  setCurrentMatchIndex,
}: SearchHitActivationInput) {
  const latestRef = useRef({ turnAggregates, nudgeRuns, onJumpToTimestamp });
  useWatchEffect(() => {
    latestRef.current = { turnAggregates, nudgeRuns, onJumpToTimestamp };
  });
  useWatchEffect(() => {
    const { turnAggregates, nudgeRuns, onJumpToTimestamp } = latestRef.current;
    void activationTick;
    void messages;
    void expandedGroups;
    if (!pendingHitRef.current) return;
    const run = { cancelled: false };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      if (run.cancelled) return;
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
          return;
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
          const seq = ++activationSeqRef.current;
          let readerMoved = false;
          const onReader = () => {
            readerMoved = true;
          };
          for (const ev of READER_EVENTS)
            container.addEventListener(ev, onReader, {
              passive: true,
              once: true,
            });
          const settle = (last: boolean) => {
            if (last)
              for (const ev of READER_EVENTS)
                container.removeEventListener(ev, onReader);
            if (
              readerMoved ||
              seq !== activationSeqRef.current ||
              !target.isConnected
            )
              return;
            placeInBand();
          };
          for (const ms of SETTLE_DELAYS_MS)
            setTimeout(() => settle(ms === LAST_SETTLE_MS), ms);
          return;
        }
      }
      timer = setTimeout(
        tick,
        step.kind === "wait" && !loadedIdsRef.current.has(hit.messageId)
          ? 500
          : 100,
      );
    };
    tick();
    return () => {
      run.cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    activationTick,
    messages,
    expandedGroups,
    timeline,
    feedDensity,
    containerRef,
    stickyElRef,
    loadedIdsRef,
    currentMatchIndexRef,
    matchInstancesRef,
    virtualizer,
    setExpandedGroups,
    setUserScrolled,
    pendingHitRef,
    setActiveHit,
    activationSeqRef,
    setCurrentMatchIndex,
  ]);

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
}
