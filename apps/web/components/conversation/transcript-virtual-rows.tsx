import type { ReactNode, Ref } from "react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { GalleryMessageScope } from "../ImageGallery";
import { formatRelativeTime } from "../../lib/conversationFormat";
import { shouldShowIdleGap } from "../workingStatus";
import { ReaderFaces } from "./ReadingMarks";
import { EdgeMessagesIndicator, TimelineRule } from "./sessionChrome";
import { isToolReceiptRow } from "./classify";
import { timelineItemId } from "../../lib/timeline-rows/timeline-row";
import type { Message, TimelineItem } from "./types";

export interface TranscriptVirtualRowsProps {
  listRef: Ref<HTMLDivElement>;
  virtualItems: VirtualItem[];
  measureElement: (element: Element | null) => void;
  timeline: TimelineItem[];
  isSeekPlaceholder: (key: string | number | bigint) => boolean;
  renderItem: (item: TimelineItem, index: number) => ReactNode;
  newItemIds: Set<string>;
  showThinking: boolean;
  condensedFeed: boolean;
  forkSelectionIdx: number | null;
  newRuleIndex: number;
  handoffRulesAt: (index: number) => ReactNode;
  isHostedConv: boolean;
  lastActivityAt: number;
  now: number;
  hasMoreAbove: boolean | undefined;
  hasMoreBelow: boolean | undefined;
  isLoadingOlder: boolean | undefined;
  earlierLabel: string;
  agentStatus: string | undefined;
  hostedTailCard: ReactNode;
  presenceConversationId: string | null;
}

export function TranscriptVirtualRows({
  listRef,
  virtualItems,
  measureElement,
  timeline,
  isSeekPlaceholder,
  renderItem,
  newItemIds,
  showThinking,
  condensedFeed,
  forkSelectionIdx,
  newRuleIndex,
  handoffRulesAt,
  isHostedConv,
  lastActivityAt,
  now,
  hasMoreAbove,
  hasMoreBelow,
  isLoadingOlder,
  earlierLabel,
  agentStatus,
  hostedTailCard,
  presenceConversationId,
}: TranscriptVirtualRowsProps) {
  "use no memo";
  return (
    <div
      ref={listRef}
      style={{
        width: "100%",
        position: "relative",
      }}
    >
      {(hasMoreAbove || isLoadingOlder) && (
        <EdgeMessagesIndicator dir="up" loading={!!isLoadingOlder}>
          {earlierLabel}
        </EdgeMessagesIndicator>
      )}
      {virtualItems.map((virtualItem) => {
        const item = timeline[virtualItem.index];
        if (isSeekPlaceholder(virtualItem.key)) {
          return (
            <div
              key={virtualItem.key}
              data-index={virtualItem.index}
              data-vkey={String(virtualItem.key)}
              data-seek=""
              ref={measureElement}
              style={{
                position: "absolute",
                left: 0,
                width: "100%",
                height: virtualItem.size,
              }}
            />
          );
        }
        const content = renderItem(item, virtualItem.index);
        const isNew = newItemIds.has(timelineItemId(item));
        const isToolRow =
          item.type === "message" &&
          isToolReceiptRow(item.data as Message, showThinking);
        const isForkSelected =
          forkSelectionIdx !== null && forkSelectionIdx === virtualItem.index;
        const isBelowForkSelection =
          forkSelectionIdx !== null && virtualItem.index > forkSelectionIdx;
        const isTail = virtualItem.index === timeline.length - 1;
        const showNewRule = virtualItem.index === newRuleIndex;
        const rulesHere = handoffRulesAt(virtualItem.index);
        const showIdleGap =
          isTail &&
          !isHostedConv &&
          shouldShowIdleGap({
            lastActivityAt,
            now,
            hasMoreBelow: !!hasMoreBelow,
            agentStatus,
          });
        const tailRules =
          isTail && !hasMoreBelow ? handoffRulesAt(timeline.length) : undefined;
        const visible =
          !!content ||
          showNewRule ||
          !!rulesHere ||
          showIdleGap ||
          !!tailRules ||
          (isTail && !hasMoreBelow && !!hostedTailCard);
        const messageId =
          item.type === "message" ? (item.data as Message)._id : undefined;
        return (
          <div
            key={virtualItem.key}
            data-index={virtualItem.index}
            data-vkey={String(virtualItem.key)}
            ref={measureElement}
            style={{
              position: "absolute",
              left: 0,
              width: "100%",
              ...(visible ? {} : { height: 0, overflow: "hidden" }),
            }}
          >
            {visible && (
              <div
                className={`relative conv-col mx-auto px-4 sm:px-5 md:px-6 ${condensedFeed || isToolRow ? "py-px" : "py-0.5 sm:py-1"} ${isNew ? "animate-message-in" : ""} ${isForkSelected ? "ring-2 ring-sol-cyan/60 bg-sol-cyan/5 rounded-lg" : ""} ${isBelowForkSelection ? "opacity-30 pointer-events-none" : ""} transition-opacity`}
              >
                {showNewRule && (
                  <TimelineRule color="var(--sol-orange)" label="New messages">
                    <span className="text-mark font-semibold uppercase tracking-[0.15em] text-sol-orange">
                      New
                    </span>
                  </TimelineRule>
                )}
                {rulesHere}
                {content && (
                  <GalleryMessageScope messageId={messageId}>
                    {content}
                  </GalleryMessageScope>
                )}
                {showIdleGap && (
                  <TimelineRule
                    color="var(--sol-border)"
                    className="mt-5 mb-1"
                    faint
                  >
                    <span className="text-meta text-sol-text-dim/60">
                      {formatRelativeTime(lastActivityAt)}
                    </span>
                  </TimelineRule>
                )}
                {tailRules}
                {isTail && !hasMoreBelow && hostedTailCard}
                {messageId && presenceConversationId && (
                  <ReaderFaces
                    conversationId={presenceConversationId}
                    messageId={messageId}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
