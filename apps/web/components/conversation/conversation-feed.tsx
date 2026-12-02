import {
  useMemo,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { ReviewScrollIndicators } from "../ReviewNavigation";
import { composerPresenceEnabled } from "../../lib/composerPresence";
import { EMPTY_CHILD_CONVERSATIONS } from "../../lib/conversationTurnDefaults";
import {
  ConversationEmptyFeed,
  ConversationFeedPreamble,
  ConversationFeedTail,
  ConversationStoryFeed,
  JumpingToMessageToast,
} from "./conversation-feed-parts";
import {
  TranscriptVirtualRows,
  type TranscriptVirtualRowsProps,
} from "./transcript-virtual-rows";
import { VIRTUAL_PADDING_END } from "./use-transcript-virtualizer";
import type {
  ConversationData,
  ConversationDensity,
  Message,
  MessageFeedDensity,
  TimelineItem,
} from "./types";

type EmptyFeedProps = ComponentProps<typeof ConversationEmptyFeed>;

export type FeedRowsProps = Omit<
  TranscriptVirtualRowsProps,
  | "timeline"
  | "hasMoreAbove"
  | "hasMoreBelow"
  | "isLoadingOlder"
  | "earlierLabel"
  | "presenceConversationId"
>;

export interface ConversationFeedProps {
  conversation: ConversationData | null | undefined;
  convexConvId: Id<"conversations"> | undefined;
  timeline: TimelineItem[];
  messages: Message[];
  density: ConversationDensity;
  feedDensity: MessageFeedDensity;
  containerRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  timelineMessageIds: (string | null)[];
  isImageLightboxActive: boolean;
  showJumpToast: boolean;
  showSticky: boolean;
  stickyHeight: number;
  leadNode: ReactNode;
  leadPinned: boolean | undefined;
  hideHeader: boolean | undefined;
  isOwner: boolean;
  newSessionPage: boolean;
  newSessionSlots: EmptyFeedProps["slots"];
  newSessionRole: EmptyFeedProps["role"];
  agentControls: EmptyFeedProps["agentControls"];
  hasMoreAbove: boolean | undefined;
  hasMoreBelow: boolean | undefined;
  isLoadingOlder: boolean | undefined;
  isLoadingNewer: boolean | undefined;
  foldWorkingTurns: boolean;
  onJumpToStoryMessage: (messageId: string, timestamp: number) => void;
  rows: FeedRowsProps;
  populate: ((text: string, opts?: { append?: boolean }) => void) | undefined;
  handedOffTo: ComponentProps<typeof ConversationFeedTail>["handedOffTo"];
  convLink: (id: string) => string;
  navigateToSession: (id: string) => void;
}

export function ConversationFeed({
  conversation,
  convexConvId,
  timeline,
  messages,
  density,
  feedDensity,
  containerRef,
  virtualizer,
  timelineMessageIds,
  isImageLightboxActive,
  showJumpToast,
  showSticky,
  stickyHeight,
  leadNode,
  leadPinned,
  hideHeader,
  isOwner,
  newSessionPage,
  newSessionSlots,
  newSessionRole,
  agentControls,
  hasMoreAbove,
  hasMoreBelow,
  isLoadingOlder,
  isLoadingNewer,
  foldWorkingTurns,
  onJumpToStoryMessage,
  rows,
  populate,
  handedOffTo,
  convLink,
  navigateToSession,
}: ConversationFeedProps) {
  "use no memo";
  const childConversations = conversation?.child_conversations;
  const childConversationMap = conversation?.child_conversation_map;
  const conversationId = conversation?._id;
  const continuationChildren = useMemo(() => {
    if (!childConversations || childConversations.length === 0)
      return EMPTY_CHILD_CONVERSATIONS;
    const childMap = childConversationMap || {};
    const messageUuids = new Set(
      messages.map((m) => m.message_uuid).filter(Boolean),
    );
    const renderedInlineIds = new Set(
      Object.entries(childMap)
        .filter(([uuid]) => messageUuids.has(uuid))
        .map(([, childId]) => childId),
    );
    return childConversations.filter(
      (c) =>
        !renderedInlineIds.has(c._id) &&
        !c.is_subagent &&
        c._id !== conversationId,
    );
  }, [childConversations, childConversationMap, conversationId, messages]);

  const presenceEnabled = composerPresenceEnabled(conversation);
  const storyView = density === "story" || density === "summary";
  const messageCount = conversation?.message_count;
  const earlierLabel =
    messageCount && messages.length < messageCount
      ? `${messageCount - messages.length} earlier messages`
      : "Scroll up to load more";
  const atStart = !hasMoreAbove && !isLoadingOlder;

  return (
    <div
      className={`flex-1 min-h-0 relative flex ${isImageLightboxActive ? "invisible" : ""}`}
    >
      {showJumpToast && (
        <JumpingToMessageToast top={showSticky ? stickyHeight + 4 : 0} />
      )}
      {conversation && !storyView && (
        <ReviewScrollIndicators
          conversationId={conversation._id}
          scrollRef={containerRef}
          messageIds={timelineMessageIds}
          virtualizer={virtualizer}
          topInset={showSticky ? stickyHeight : 0}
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
          {conversation && timeline.length === 0 && leadNode && !leadPinned ? (
            <div className="flex-1">{leadNode}</div>
          ) : !conversation || timeline.length === 0 ? (
            <ConversationEmptyFeed
              conversation={conversation}
              newSessionPage={newSessionPage}
              hideHeader={hideHeader}
              isOwner={isOwner}
              slots={newSessionSlots}
              role={newSessionRole}
              agentControls={agentControls}
            />
          ) : (
            <>
              <ConversationFeedPreamble
                parentHref={
                  conversation.parent_conversation_id &&
                  !hasMoreAbove &&
                  !foldWorkingTurns
                    ? convLink(conversation.parent_conversation_id)
                    : null
                }
                forkCopying={conversation.fork_status === "copying"}
                forkCopied={conversation.fork_copied}
                forkCopyTotal={conversation.fork_copy_total}
                stableContext={conversation.stable_context}
                showStableContext={atStart && !foldWorkingTurns}
                lead={leadNode && !leadPinned && atStart ? leadNode : null}
              />
              {storyView ? (
                <ConversationStoryFeed
                  density={density}
                  conversationId={convexConvId}
                  userName={
                    conversation.user?.name ||
                    conversation.user?.email?.split("@")[0]
                  }
                  avatarUrl={conversation.user?.avatar_url}
                  onJump={onJumpToStoryMessage}
                />
              ) : (
                <TranscriptVirtualRows
                  {...rows}
                  timeline={timeline}
                  hasMoreAbove={hasMoreAbove}
                  hasMoreBelow={hasMoreBelow}
                  isLoadingOlder={isLoadingOlder}
                  earlierLabel={earlierLabel}
                  presenceConversationId={
                    presenceEnabled ? conversation._id.toString() : null
                  }
                />
              )}
              <ConversationFeedTail
                conversationId={conversation._id.toString()}
                presenceEnabled={presenceEnabled}
                messages={messages}
                agentStatus={rows.agentStatus}
                hasMoreBelow={hasMoreBelow}
                isLoadingNewer={isLoadingNewer}
                ghostDraftsMarginTop={-(VIRTUAL_PADDING_END - 16)}
                populate={populate}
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
  );
}
