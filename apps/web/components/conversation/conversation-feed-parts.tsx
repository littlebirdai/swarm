import type { ComponentProps, ReactNode } from "react";
import Link from "next/link";
import { StableContextCards } from "../StableContextCards";
import { GhostDrafts } from "./GhostDrafts";
import { RelayStreamingReplies } from "./relay-streaming-replies";
import { SessionHandoffNotice } from "./SessionHandoff";
import { NewSessionView } from "./session-controls";
import {
  MessagesUnavailableState,
  SummaryOnlyState,
  ThreadTailLoader,
} from "./sessionChrome";
import { StoryTimelineView, ThreadSummaryView } from "./blocks/turnBlocks";
import type { ConversationViewProps, Message } from "./types";

type FeedConversation = NonNullable<ConversationViewProps["conversation"]>;

const SPINNER_PATH =
  "M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z";

function Spinner({ className }: { className: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24">
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path className="opacity-75" fill="currentColor" d={SPINNER_PATH} />
    </svg>
  );
}

export function ConversationDropOverlay() {
  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center bg-sol-bg/95"
      style={{ animation: "fadeIn 150ms ease-out" }}
    >
      <div className="border-2 border-dashed border-sol-cyan rounded-xl p-12 text-center">
        <svg
          className="w-10 h-10 mx-auto mb-3 text-sol-cyan"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.5}
            d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
          />
        </svg>
        <p className="text-sol-cyan text-sm font-medium">
          Drop images or a screen recording
        </p>
      </div>
    </div>
  );
}

export function JumpingToMessageToast({ top }: { top: number }) {
  return (
    <div
      className="absolute inset-x-0 z-20 flex justify-center pt-3 sm:pt-4 pointer-events-none"
      style={{ top, animation: "fadeIn 150ms ease-out" }}
    >
      <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-sol-cyan/15 text-sol-cyan border border-sol-cyan/30 backdrop-blur-md text-xs font-medium shadow-md">
        <Spinner className="w-3.5 h-3.5 animate-spin" />
        Jumping to message...
      </div>
    </div>
  );
}

export interface ConversationEmptyFeedProps {
  conversation: FeedConversation | null | undefined;
  newSessionPage: boolean;
  hideHeader: boolean | undefined;
  isOwner: boolean;
  slots: ComponentProps<typeof NewSessionView>["slots"];
  role: ComponentProps<typeof NewSessionView>["role"];
  agentControls: ComponentProps<typeof NewSessionView>["agentControls"];
}

export function ConversationEmptyFeed({
  conversation,
  newSessionPage,
  hideHeader,
  isOwner,
  slots,
  role,
  agentControls,
}: ConversationEmptyFeedProps) {
  return (
    <div
      className={`flex-1 flex flex-col items-center gap-3 ${newSessionPage ? "justify-end pt-6 pb-5" : hideHeader ? "justify-start pt-6" : "justify-start pt-16"}`}
    >
      {conversation &&
        ((conversation as any).content_access === "summary" ? (
          <SummaryOnlyState conversation={conversation as any} />
        ) : conversation.fork_status === "copying" ||
          (conversation.message_count ?? 0) > 0 ? (
          <MessagesUnavailableState
            messageCount={conversation.message_count ?? 0}
            forkStatus={conversation.fork_status}
            forkCopied={conversation.fork_copied}
            forkTotal={conversation.fork_copy_total}
          />
        ) : isOwner ? (
          <NewSessionView
            conversation={conversation}
            slots={slots}
            role={role}
            agentControls={agentControls}
          />
        ) : (
          <p className="text-sm text-sol-text-dim">No messages yet.</p>
        ))}
    </div>
  );
}

export interface ConversationFeedPreambleProps {
  parentHref: string | null;
  forkCopying: boolean;
  forkCopied: number | undefined;
  forkCopyTotal: number | undefined;
  stableContext: FeedConversation["stable_context"] | undefined;
  showStableContext: boolean;
  lead: ReactNode;
}

export function ConversationFeedPreamble({
  parentHref,
  forkCopying,
  forkCopied,
  forkCopyTotal,
  stableContext,
  showStableContext,
  lead,
}: ConversationFeedPreambleProps) {
  return (
    <>
      {parentHref && (
        <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-2 pb-1">
          <Link
            href={parentHref}
            className="inline-flex items-center gap-1.5 text-xs text-sol-cyan/70 hover:text-sol-cyan transition-colors"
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
            Spawned from parent session
          </Link>
        </div>
      )}
      {forkCopying && (
        <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-2 pb-1">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-sol-cyan/10 border border-sol-cyan/30 text-sol-cyan text-meta">
            <Spinner className="w-3 h-3 animate-spin" />
            <span className="tabular-nums">
              Copying messages from parent
              {forkCopyTotal
                ? ` · ${(forkCopied ?? 0).toLocaleString()} / ${forkCopyTotal.toLocaleString()}`
                : ` · ${(forkCopied ?? 0).toLocaleString()} copied`}
            </span>
          </div>
        </div>
      )}
      {stableContext && showStableContext && (
        <StableContextCards stableContext={stableContext} />
      )}
      {lead}
    </>
  );
}

export interface ConversationStoryFeedProps {
  density: "story" | "summary";
  conversationId: ComponentProps<typeof StoryTimelineView>["conversationId"];
  userName: string | undefined;
  avatarUrl: string | null | undefined;
  onJump: (messageId: string, timestamp: number) => void;
}

export function ConversationStoryFeed({
  density,
  conversationId,
  userName,
  avatarUrl,
  onJump,
}: ConversationStoryFeedProps) {
  return (
    <div className="conv-col mx-auto px-4 sm:px-5 md:px-6">
      {density === "story" ? (
        <StoryTimelineView
          conversationId={conversationId}
          userName={userName}
          avatarUrl={avatarUrl ?? undefined}
          onJump={onJump}
        />
      ) : (
        <ThreadSummaryView
          conversationId={conversationId}
          userName={userName}
          avatarUrl={avatarUrl ?? undefined}
          onJump={onJump}
        />
      )}
    </div>
  );
}

export interface ContinuationLink {
  id: string;
  title: string | undefined;
  href: string;
}

export interface ConversationFeedTailProps {
  conversationId: string | null;
  presenceEnabled: boolean;
  messages: Message[];
  agentStatus: string | undefined;
  hasMoreBelow: boolean | undefined;
  isLoadingNewer: boolean | undefined;
  ghostDraftsMarginTop: number;
  populate: ((text: string, opts?: { append?: boolean }) => void) | undefined;
  handedOffTo: ComponentProps<typeof SessionHandoffNotice>["details"] | null;
  convLink: (id: string) => string;
  navigateToSession: (id: string) => void;
  continuationLinks: ContinuationLink[];
}

export function ConversationFeedTail({
  conversationId,
  presenceEnabled,
  messages,
  agentStatus,
  hasMoreBelow,
  isLoadingNewer,
  ghostDraftsMarginTop,
  populate,
  handedOffTo,
  convLink,
  navigateToSession,
  continuationLinks,
}: ConversationFeedTailProps) {
  return (
    <>
      {!hasMoreBelow && conversationId && (
        <RelayStreamingReplies
          conversationId={conversationId}
          messages={messages}
          agentStatus={agentStatus}
        />
      )}
      {!hasMoreBelow && conversationId && presenceEnabled && (
        <div style={{ marginTop: ghostDraftsMarginTop }}>
          <GhostDrafts conversationId={conversationId} populate={populate} />
        </div>
      )}
      {hasMoreBelow && (
        <div className="conv-col w-full mx-auto px-4 sm:px-5 md:px-6">
          <ThreadTailLoader loading={!!isLoadingNewer} />
        </div>
      )}
      {handedOffTo && !hasMoreBelow && (
        <div className="conv-col mx-auto px-4 sm:px-5 md:px-6">
          <SessionHandoffNotice
            details={handedOffTo}
            convLink={convLink}
            navigateToSession={navigateToSession}
          />
        </div>
      )}
      {continuationLinks.length > 0 && !hasMoreBelow && (
        <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-3 pb-8">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-mark text-sol-text-secondary uppercase tracking-wider font-medium">
              Continued in
            </span>
            {continuationLinks.map((child) => (
              <Link
                key={child.id}
                href={child.href}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs bg-sol-cyan/15 text-sol-text-secondary border border-sol-cyan/30 hover:bg-sol-cyan/25 hover:text-sol-text transition-colors max-w-[400px]"
              >
                <svg
                  className="w-2.5 h-2.5 flex-shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M13 7l5 5m0 0l-5 5m5-5H6"
                  />
                </svg>
                <span className="truncate min-w-0">{child.title}</span>
              </Link>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
