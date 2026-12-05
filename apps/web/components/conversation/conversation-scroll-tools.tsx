import { type RefObject } from "react";
import type { Id } from "@swarm/convex/convex/_generated/dataModel";
import { ReadingMarks } from "./ReadingMarks";

export interface ConversationScrollToolsProps {
  timelineLength: number;
  conversationId: Id<"conversations"> | undefined;
  presenceEnabled: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  timelineMessageIds: readonly (string | null)[];
  scrollProgressRef: RefObject<HTMLDivElement | null>;
  headerHeight: number;
  messageInputHeight: number;
  commentRailW: number;
  hasMoreAbove?: boolean;
  hasMoreBelow?: boolean;
  isLoadingOlder?: boolean;
  isLoadingNewer?: boolean;
  jumpPending: "start" | "end" | null;
  isNearTop: boolean;
  isNearBottom: boolean;
  isScrollable: boolean;
  userScrolled: boolean;
  guestStayAtTop: boolean;
  onJumpToTop: () => void;
  onJumpToBottom: () => void;
  onJumpToMessage: (messageId: string) => void;
}

export function ConversationScrollTools({
  timelineLength,
  conversationId,
  presenceEnabled,
  containerRef,
  timelineMessageIds,
  scrollProgressRef,
  headerHeight,
  messageInputHeight,
  commentRailW,
  hasMoreAbove,
  hasMoreBelow,
  isLoadingOlder,
  isLoadingNewer,
  jumpPending,
  isNearTop,
  isNearBottom,
  isScrollable,
  userScrolled,
  guestStayAtTop,
  onJumpToTop,
  onJumpToBottom,
  onJumpToMessage,
}: ConversationScrollToolsProps) {
  if (timelineLength <= 0) return null;

  const showTopButton =
    (!isNearTop && isScrollable) ||
    Boolean(hasMoreAbove) ||
    jumpPending === "start";
  const showBottomButton =
    ((userScrolled || guestStayAtTop) && !isNearBottom && isScrollable) ||
    Boolean(hasMoreBelow) ||
    jumpPending === "end";
  const topBusy = Boolean(isLoadingOlder) || jumpPending === "start";
  const bottomBusy =
    (Boolean(isLoadingNewer) && Boolean(hasMoreBelow)) || jumpPending === "end";

  return (
    <>
      {conversationId && presenceEnabled && (
        <ReadingMarks
          conversationId={conversationId.toString()}
          scrollRef={containerRef}
          messageIds={timelineMessageIds}
          onJump={onJumpToMessage}
          top={headerHeight}
          bottom={messageInputHeight}
        />
      )}
      <div
        data-cc-scroll-tools
        className="absolute right-3 sm:right-8 z-30 flex items-stretch gap-2.5"
        style={{
          bottom: Math.max(messageInputHeight + 16, 115),
          transform: commentRailW
            ? `translateX(-${commentRailW}px)`
            : undefined,
          transition: "transform 160ms ease",
        }}
      >
        <div
          className={`flex flex-col gap-2 modern:gap-0.5 modern:rounded-full modern:border modern:border-[var(--cs-raised-line)] modern:bg-[var(--cs-pill)] modern:p-1 modern:shadow-[var(--cs-shadow-pill)] ${
            showTopButton || showBottomButton
              ? ""
              : "modern:opacity-0 modern:pointer-events-none"
          }`}
        >
          <button
            onClick={onJumpToTop}
            className={`group p-1.5 sm:p-2 rounded-full bg-sol-bg-alt border border-sol-border shadow-lg hover:bg-sol-cyan hover:text-white transition-all modern:border-transparent modern:bg-transparent modern:p-1.5 modern:text-sol-text-muted modern:shadow-none modern:hover:bg-[var(--cs-hover)] modern:hover:text-sol-text ${showTopButton ? "opacity-100" : "opacity-0 pointer-events-none modern:hidden"}`}
            tabIndex={showTopButton ? undefined : -1}
            aria-hidden={showTopButton ? undefined : true}
            aria-label={
              jumpPending === "start" ? "Cancel jump to top" : "Scroll to top"
            }
          >
            {topBusy ? (
              <>
                <svg
                  className="w-4 h-4 sm:w-5 sm:h-5 animate-spin group-hover:hidden"
                  viewBox="0 0 24 24"
                  fill="none"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
                <svg
                  className="w-4 h-4 sm:w-5 sm:h-5 hidden group-hover:block"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </>
            ) : (
              <svg
                className="w-4 h-4 sm:w-5 sm:h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M5 10l7-7m0 0l7 7m-7-7v18"
                />
              </svg>
            )}
          </button>
          <button
            onClick={onJumpToBottom}
            className={`group p-1.5 sm:p-2 rounded-full bg-sol-bg-alt border border-sol-border shadow-lg transition-all hover:bg-sol-cyan hover:text-white modern:border-transparent modern:bg-transparent modern:p-1.5 modern:text-sol-text-muted modern:shadow-none modern:hover:bg-[var(--cs-hover)] modern:hover:text-sol-text ${showBottomButton ? "opacity-100" : "opacity-0 pointer-events-none modern:hidden"}`}
            tabIndex={showBottomButton ? undefined : -1}
            aria-hidden={showBottomButton ? undefined : true}
            aria-label={
              jumpPending === "end"
                ? "Cancel jump to bottom"
                : "Scroll to bottom"
            }
          >
            {bottomBusy ? (
              <>
                <svg
                  className="w-4 h-4 sm:w-5 sm:h-5 animate-spin group-hover:hidden"
                  viewBox="0 0 24 24"
                  fill="none"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
                <svg
                  className="w-4 h-4 sm:w-5 sm:h-5 hidden group-hover:block"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </>
            ) : (
              <svg
                className="w-4 h-4 sm:w-5 sm:h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M19 14l-7 7m0 0l-7-7m7 7V3"
                />
              </svg>
            )}
          </button>
        </div>
        {(isScrollable || hasMoreAbove || hasMoreBelow) && (
          <div className="hidden sm:block w-2 self-stretch bg-sol-bg-highlight rounded-full overflow-hidden">
            <div
              data-cc-scroll-progress
              ref={scrollProgressRef}
              className="w-full bg-sol-green/80 rounded-full"
              style={{
                height: "0%",
                transition: "height 0.15s ease-out",
              }}
            />
          </div>
        )}
      </div>
    </>
  );
}
