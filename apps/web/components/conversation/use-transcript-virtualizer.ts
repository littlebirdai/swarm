import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import type { useTimelineTurns } from "../../hooks/useTimelineTurns";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useScrollSeek } from "../../hooks/useScrollSeek";
import { msUntilInputQuiet, TYPING_QUIET_MS } from "../../lib/inputQuiet";
import { useOpenReveal } from "../../lib/revealHost";
import { messageRowKey, uniqueRowKeys } from "../../lib/messageRowKey";
import type { ScrollHold } from "../../lib/virtualList/scrollHold";
import { whileWindowVisible } from "../../lib/windowVisibleWork";
import { VLIST_LEGACY } from "../../lib/virtualList/legacyFlags";
import {
  VIRT_HEIGHT_CACHE,
  virtHeightKey,
  recordVirtHeight,
} from "../../lib/virtualList/virt-height-cache";
import { isUnrenderedBox } from "../conversationScroll";
import type { createScrollProgressSignal } from "./scrollProgressSignal";
import { estimateTimelineRowSize } from "./timeline-row-size";
import type {
  Message,
  MessageFeedDensity,
  TimelineItem,
  UserMessageKind,
} from "./types";

type TimelineTurns = ReturnType<typeof useTimelineTurns>;

export const VIRTUAL_PADDING_END = 100;

function reconLog(): unknown[] {
  const host = window as unknown as Record<string, unknown[] | undefined>;
  const log = host.__RECON_LOG ?? [];
  host.__RECON_LOG = log;
  return log;
}

export interface TranscriptScrollContext {
  messageCount: number;
  messagesLen: number;
  timelineLen: number;
  loadedStartIndex: number;
}

export type ScrollToEdge = (
  edge: "top" | "bottom",
  opts?: { bailOnUserScroll?: boolean; holdMs?: number },
) => void;

export interface TranscriptRowSizingInput {
  timeline: TimelineItem[];
  feedDensity: MessageFeedDensity;
  foldTurns: boolean;
  foldWorkingTurns: boolean;
  modernStyle: boolean;
  cleanRows: TimelineTurns["cleanRows"];
  userMsgKindMap: Map<string, UserMessageKind>;
  commandExpansionMap: TimelineTurns["commandExpansionMap"];
  nudgeRuns: TimelineTurns["nudgeRuns"];
  turnAggregates: TimelineTurns["turnAggregates"];
  expandedGroups: Set<string>;
  scrollProgressRef: RefObject<HTMLDivElement | null>;
  jumpPendingRef: RefObject<"start" | "end" | null>;
  scrollCtxRef: RefObject<TranscriptScrollContext>;
  navScrollProgress: ReturnType<typeof createScrollProgressSignal>;
}

export function useTranscriptRowSizing({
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
}: TranscriptRowSizingInput) {
  "use no memo";
  const rowKeys = useMemo(
    () =>
      uniqueRowKeys(
        timeline.map((item) => {
          if (item.type === "message")
            return messageRowKey(item.data as Message);
          if (item.type === "commit")
            return `commit-${(item.data as any).sha || (item.data as any)._id}`;
          if (item.type === "external_event")
            return `event-${(item.data as any)._id}`;
          return `pr-${(item.data as any)._id}`;
        }),
      ),
    [timeline],
  );
  const getItemKey = useCallback(
    (index: number) => rowKeys[index] ?? index,
    [rowKeys],
  );

  const rowDensityKey = useCallback(
    (index: number): string => {
      const base = `${foldWorkingTurns ? `${feedDensity}:fold` : feedDensity}${modernStyle ? ":m" : ""}`;
      if (feedDensity === "full") return base;
      const item = timeline[index];
      if (item?.type !== "message") return base;
      const msg = item.data as Message;
      const groupKey = foldTurns
        ? turnAggregates.turnKeyOf.get(msg._id)
        : msg._id;
      const expanded = groupKey ? expandedGroups.has(groupKey) : false;
      return `${base}:${expanded ? "e" : "c"}`;
    },
    [
      feedDensity,
      foldWorkingTurns,
      foldTurns,
      timeline,
      turnAggregates,
      expandedGroups,
      modernStyle,
    ],
  );

  const estimateUncachedSize = useCallback(
    (index: number) =>
      estimateTimelineRowSize(
        {
          timeline,
          feedDensity,
          foldTurns,
          foldWorkingTurns,
          cleanRows,
          userMsgKindMap,
          commandExpansionMap,
          nudgeRuns,
          turnAggregates,
          expandedGroups,
        },
        index,
      ),
    [
      timeline,
      feedDensity,
      foldTurns,
      foldWorkingTurns,
      cleanRows,
      userMsgKindMap,
      commandExpansionMap,
      nudgeRuns,
      turnAggregates,
      expandedGroups,
    ],
  );

  const estimateSize = useCallback(
    (index: number) => {
      const estimate = estimateUncachedSize(index);
      if (estimate === 0) return 0;
      return (
        VIRT_HEIGHT_CACHE.get(
          virtHeightKey(getItemKey(index), rowDensityKey(index)),
        ) ?? estimate
      );
    },
    [estimateUncachedSize, getItemKey, rowDensityKey],
  );

  const measureElement = useCallback(
    (
      element: Element,
      entry: ResizeObserverEntry | undefined,
      instance: any,
    ) => {
      const horizontal = instance.options.horizontal;
      const index = instance.indexFromElement(element);
      if (index < 0) return 0;
      const key = instance.options.getItemKey(index);
      const stampedKey = (element as HTMLElement).dataset?.vkey;
      if (
        VLIST_LEGACY &&
        stampedKey !== undefined &&
        stampedKey !== String(key)
      ) {
        return (
          instance.itemSizeCache.get(key) ??
          instance.options.estimateSize(index)
        );
      }
      const box = entry?.borderBoxSize?.[0];
      let size: number;
      if (isUnrenderedBox(box)) {
        return (
          instance.itemSizeCache.get(key) ??
          VIRT_HEIGHT_CACHE.get(virtHeightKey(key, rowDensityKey(index))) ??
          instance.options.estimateSize(index)
        );
      }
      if (box) {
        size = Math.round(horizontal ? box.inlineSize : box.blockSize);
      } else {
        return (
          instance.itemSizeCache.get(key) ??
          VIRT_HEIGHT_CACHE.get(virtHeightKey(key, rowDensityKey(index))) ??
          instance.options.estimateSize(index)
        );
      }
      if (index >= 0 && (element as HTMLElement).dataset?.seek === undefined)
        recordVirtHeight(virtHeightKey(key, rowDensityKey(index)), size);
      return size;
    },
    [rowDensityKey],
  );

  const updateScrollProgress = useCallback(
    (instance: Virtualizer<HTMLDivElement, Element>) => {
      if (!scrollProgressRef.current || jumpPendingRef.current) return;
      const ctx = scrollCtxRef.current;
      let progress: number;
      if (ctx.messageCount > 150) {
        const items = instance.getVirtualItems();
        if (items.length === 0) return;
        const centerIdx = items[Math.floor(items.length / 2)].index;
        progress = Math.max(
          0,
          Math.min(
            1,
            (ctx.loadedStartIndex +
              (centerIdx / Math.max(ctx.timelineLen, 1)) * ctx.messagesLen) /
              ctx.messageCount,
          ),
        );
      } else {
        const maxScroll =
          instance.getTotalSize() - (instance.scrollRect?.height ?? 0);
        progress =
          maxScroll > 0
            ? Math.max(0, Math.min(1, (instance.scrollOffset ?? 0) / maxScroll))
            : 1;
      }
      scrollProgressRef.current.style.height = `${progress * 100}%`;
      navScrollProgress.set(progress);
    },
    [navScrollProgress, scrollProgressRef, scrollCtxRef, jumpPendingRef],
  );
  const holdRef = useRef<ScrollHold | null>(null);
  return {
    getItemKey,
    rowDensityKey,
    estimateUncachedSize,
    estimateSize,
    measureElement,
    updateScrollProgress,
    holdRef,
  };
}

export interface TranscriptVirtualizerWiringInput {
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  conversationId: string | undefined;
  containerRef: RefObject<HTMLDivElement | null>;
  timeline: TimelineItem[];
  getItemKey: (index: number) => string | number;
  rowDensityKey: (index: number) => string;
  estimateUncachedSize: (index: number) => number;
  estimateSize: (index: number) => number;
  holdRef: RefObject<ScrollHold | null>;
  toggleGroup: (key: string) => void;
  setUserScrolled: (value: boolean) => void;
  userScrolledRef: RefObject<boolean>;
  guestStayAtTopRef: RefObject<boolean>;
  rowLookupRef: RefObject<{
    timeline: TimelineItem[];
    getItemKey: (index: number) => string | number;
  }>;
}

export function useTranscriptVirtualizerWiring({
  virtualizer,
  conversationId,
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
}: TranscriptVirtualizerWiringInput) {
  "use no memo";
  const seek = useScrollSeek(containerRef, () =>
    virtualizer.getVirtualItems().map((v) => v.key),
  );
  useMountEffect(() => () => holdRef.current?.release());
  useWatchEffect(
    () => () => holdRef.current?.release(),
    [conversationId, holdRef],
  );

  const rowLayoutsRef = useRef(new Map<string | number, string>());
  useLayoutEffect(() => {
    const previous = rowLayoutsRef.current;
    const layouts = new Map<string | number, string>();
    const corrections: { index: number; size: number }[] = [];
    let canMeasure: boolean | undefined;
    for (let index = 0; index < timeline.length; index++) {
      const key = getItemKey(index);
      const estimate = estimateUncachedSize(index);
      const layout = `${rowDensityKey(index)}:${estimate}`;
      layouts.set(key, layout);
      if (!previous.has(key) || previous.get(key) === layout) continue;
      const element = virtualizer.elementsCache.get(key) as
        | HTMLElement
        | undefined;
      if (canMeasure === undefined)
        canMeasure = containerRef.current?.offsetParent != null;
      const mounted =
        canMeasure &&
        element?.isConnected &&
        element.dataset.index === String(index) &&
        element.dataset.vkey === String(key);
      corrections.push({
        index,
        size:
          estimate === 0
            ? 0
            : mounted
              ? element.offsetHeight
              : estimateSize(index),
      });
    }
    rowLayoutsRef.current = layouts;
    for (const { index, size } of corrections)
      virtualizer.resizeItem(index, size);
  }, [
    timeline.length,
    getItemKey,
    rowDensityKey,
    estimateUncachedSize,
    estimateSize,
    virtualizer,
    containerRef,
  ]);

  const scrollHoldRef = useRef<{ key: string | number; until: number } | null>(
    null,
  );
  const openReveal = useOpenReveal();
  const revealRowRef = useRef<{ key: string; until: number } | null>(null);
  useLayoutEffect(() => {
    const anchor = openReveal?.anchor;
    const key =
      anchor && containerRef.current?.contains(anchor)
        ? anchor.closest<HTMLElement>("[data-vkey]")?.dataset.vkey
        : undefined;
    if (key) {
      revealRowRef.current = { key, until: Infinity };
      setUserScrolled(true);
    } else if (revealRowRef.current) {
      revealRowRef.current = {
        ...revealRowRef.current,
        until: Date.now() + 800,
      };
    }
  }, [openReveal, setUserScrolled, containerRef]);
  const toggleReceipt = useCallback(
    (ownerId: string) => {
      const { timeline: tl, getItemKey: keyOf } = rowLookupRef.current;
      const index = tl.findIndex(
        (it) => it.type === "message" && (it.data as Message)._id === ownerId,
      );
      if (index >= 0)
        scrollHoldRef.current = { key: keyOf(index), until: Date.now() + 800 };
      setUserScrolled(true);
      toggleGroup(ownerId);
    },
    [toggleGroup, setUserScrolled, rowLookupRef],
  );
  useMountEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    const onDown = (e: PointerEvent) => {
      const grip = (e.target as Element | null)?.closest?.(".height-grip");
      const key = grip?.closest<HTMLElement>("[data-vkey]")?.dataset.vkey;
      if (!key) return;
      scrollHoldRef.current = { key, until: Infinity };
      setUserScrolled(true);
      const release = () => {
        window.removeEventListener("pointerup", release, true);
        window.removeEventListener("pointercancel", release, true);
        if (scrollHoldRef.current?.key === key)
          scrollHoldRef.current = { key, until: Date.now() + 800 };
      };
      window.addEventListener("pointerup", release, true);
      window.addEventListener("pointercancel", release, true);
    };
    sc.addEventListener("pointerdown", onDown, true);
    return () => sc.removeEventListener("pointerdown", onDown, true);
  });

  useWatchEffect(() => {
    const tick = () => {
      if (msUntilInputQuiet(TYPING_QUIET_MS) > 0) return;
      if (virtualizer.isScrolling) return;
      const container = containerRef.current;
      if (!container || container.offsetParent === null) return;
      const byIndex = new Map(
        virtualizer.getVirtualItems().map((v) => [v.index, v]),
      );
      if (byIndex.size === 0) return;
      const nearBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight <
        100;
      const corrections: { index: number; size: number }[] = [];
      for (const el of container.querySelectorAll<HTMLElement>(
        "[data-index]",
      )) {
        const v = byIndex.get(Number(el.dataset.index));
        if (!v || el.dataset.vkey !== String(v.key)) continue;
        const real = el.offsetHeight;
        if (Math.abs(real - v.size) > 1) {
          if ((window as any).__RECON_DEBUG)
            reconLog().push({
              i: v.index,
              from: v.size,
              to: real,
            });
          corrections.push({ index: v.index, size: real });
        }
      }
      for (const { index, size } of corrections)
        virtualizer.resizeItem(index, size);
      if (
        corrections.length > 0 &&
        nearBottom &&
        !userScrolledRef.current &&
        !guestStayAtTopRef.current
      )
        virtualizer.scrollToEnd({ behavior: "auto" });
    };
    return whileWindowVisible(() => {
      const idle: { id: number | null } = { id: null };
      const ric =
        typeof requestIdleCallback === "function" ? requestIdleCallback : null;
      const id = setInterval(() => {
        if (!ric) return tick();
        if (idle.id === null)
          idle.id = ric(
            () => {
              idle.id = null;
              tick();
            },
            { timeout: 1000 },
          );
      }, 1000);
      return () => {
        clearInterval(id);
        if (idle.id !== null) cancelIdleCallback(idle.id);
      };
    }, tick);
  }, [virtualizer, userScrolledRef, containerRef, guestStayAtTopRef]);

  return { seek, toggleReceipt, scrollHoldRef, revealRowRef };
}

export interface ScrollToEdgeTarget {
  containerRef: RefObject<HTMLDivElement | null>;
  holdRef: RefObject<ScrollHold | null>;
  userScrolledRef: RefObject<boolean>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  timelineLength: number;
}

export function scrollTranscriptToEdge(
  target: ScrollToEdgeTarget,
  edge: "top" | "bottom",
  opts?: { bailOnUserScroll?: boolean; holdMs?: number },
): void {
  const { containerRef, holdRef, userScrolledRef, virtualizer } = target;
  const sc = containerRef.current;
  if (!sc) return;
  if (!VLIST_LEGACY) {
    holdRef.current?.set(edge, {
      holdMs: opts?.holdMs ?? 1000,
      bail: opts?.bailOnUserScroll ? () => userScrolledRef.current : undefined,
    });
    return;
  }
  const pull = () => {
    if (opts?.bailOnUserScroll && userScrolledRef.current) return;
    if (edge === "top") {
      if (target.timelineLength > 0)
        virtualizer.scrollToIndex(0, { align: "start" });
      sc.scrollTop = 0;
    } else {
      if (target.timelineLength > 0)
        virtualizer.scrollToIndex(target.timelineLength - 1, { align: "end" });
      sc.scrollTop = sc.scrollHeight;
    }
    queueMicrotask(() => {
      if (sc.isConnected)
        sc.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
  };
  pull();
  requestAnimationFrame(pull);
  [100, 300, 600].forEach((ms) => setTimeout(pull, ms));
}
