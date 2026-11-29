import { useMemo, useRef, useState, type RefObject } from "react";
import { Bot, CornerDownRight, Workflow } from "lucide-react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { agentColorMap } from "../../lib/conversationBlockStyles";
import {
  resolveMessageSender,
  type SenderContext,
} from "../../lib/messageSender";
import { EntityIdPill } from "../EntityIdPill";
import { MessagePromptPreview } from "../MessagePromptPreview";
import { UserIcon } from "./blocks/shared";
import { SlashCommandChip } from "./blocks/systemBlocks";
import { cleanStickyContent, stickyCommand } from "./classify";
import type { ImageData, UserMessageKind } from "./types";

export interface StickyMessage {
  index: number;
  content: string;
  id: string;
  fromUserId?: string;
}

export interface StickyMessageMediaSource {
  _id: string;
  images?: ImageData[];
}

export interface ConversationStickyPromptProps {
  stickyElRef: RefObject<HTMLDivElement | null>;
  activeStickyMsg: StickyMessage;
  headerHeight: number;
  messages: readonly StickyMessageMediaSource[];
  serverUserMessages: readonly StickyMessageMediaSource[] | undefined;
  userMsgKindMap: Map<string, UserMessageKind>;
  senderContext: SenderContext;
  onSelect: () => void;
  onDismiss: (id: string) => void;
}

export function ConversationStickyPrompt({
  stickyElRef,
  activeStickyMsg,
  headerHeight,
  messages,
  serverUserMessages,
  userMsgKindMap,
  senderContext,
  onSelect,
  onDismiss,
}: ConversationStickyPromptProps) {
  const [stickyExpanded, setStickyExpanded] = useState(false);
  const [stickyClamped, setStickyClamped] = useState(false);
  const stickyTextRef = useRef<HTMLDivElement>(null);

  const stickyCmd = stickyCommand(activeStickyMsg.content);
  const stickyMessageId = activeStickyMsg.id;

  const stickyImages = useMemo(() => {
    if (!stickyMessageId) return undefined;
    return (
      messages.find((message) => message._id === stickyMessageId)?.images ??
      serverUserMessages?.find((message) => message._id === stickyMessageId)
        ?.images
    );
  }, [stickyMessageId, messages, serverUserMessages]);

  useWatchEffect(() => {
    setStickyExpanded(false);
  }, [activeStickyMsg.id]);

  useWatchEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = stickyTextRef.current;
      setStickyClamped(el ? el.scrollHeight > el.clientHeight + 1 : false);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeStickyMsg.id, activeStickyMsg.content, stickyExpanded]);

  const kind = userMsgKindMap.get(activeStickyMsg.id);
  const stickySender =
    kind?.kind === "session_message" || kind?.kind === "workflow_frame"
      ? null
      : resolveMessageSender(
          {
            fromUserId: activeStickyMsg.fromUserId
              ? String(activeStickyMsg.fromUserId)
              : undefined,
            wireFrom: kind?.kind === "direct_user" ? kind.from : undefined,
          },
          senderContext,
        );

  return (
    <div
      ref={stickyElRef}
      className="absolute left-0 right-0 z-[15] px-2 sm:px-3 md:px-4 pt-1 cursor-pointer"
      style={{ top: headerHeight }}
      onClick={onSelect}
    >
      <div className="conv-col mx-auto">
        <div
          data-sv-sticky
          className="bg-[color-mix(in_srgb,var(--sol-blue)_10%,var(--sol-bg))] px-4 py-3 rounded-b-lg border border-sol-blue/30 shadow-lg relative group"
        >
          <div
            data-sv-sticky-tools
            className="absolute top-1.5 right-1.5 flex items-center gap-0.5"
          >
            {(stickyClamped || stickyExpanded) && (
              <button
                className="p-0.5 rounded hover:bg-sol-blue/20 text-sol-text-dim hover:text-sol-text opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
                aria-label={stickyExpanded ? "Collapse" : "Show full message"}
                onClick={(e) => {
                  e.stopPropagation();
                  setStickyExpanded((v) => !v);
                }}
              >
                <svg
                  className="w-3.5 h-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d={stickyExpanded ? "M5 15l7-7 7 7" : "M19 9l-7 7-7-7"}
                  />
                </svg>
              </button>
            )}
            <button
              className="p-0.5 rounded hover:bg-sol-blue/20 text-sol-text-dim hover:text-sol-text opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
              aria-label="Dismiss"
              onClick={(e) => {
                e.stopPropagation();
                onDismiss(activeStickyMsg.id);
              }}
            >
              <svg
                className="w-3.5 h-3.5"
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
            </button>
          </div>
          <div data-sv-sticky-who className="flex items-center gap-2 mb-1">
            {kind?.kind === "session_message" ? (
              kind.variant === "agent" ? (
                <>
                  <Bot className="w-4 h-4 text-sol-violet" />
                  <span className="text-sol-violet text-xs">Report from</span>
                  <span
                    className={`px-1.5 py-0.5 rounded border text-meta font-mono ${agentColorMap.purple}`}
                  >
                    {kind.from}
                  </span>
                </>
              ) : (
                <>
                  <CornerDownRight className="w-4 h-4 text-sol-cyan" />
                  <span className="text-sol-cyan text-xs">Message from</span>
                  <EntityIdPill shortId={kind.from} />
                </>
              )
            ) : kind?.kind === "workflow_frame" ? (
              <>
                <Workflow className="w-4 h-4 text-sol-cyan" />
                <span className="text-sol-cyan text-xs">
                  {kind.frame === "user request" ? "Request" : "Workflow task"}
                </span>
              </>
            ) : stickySender ? (
              <>
                <UserIcon avatarUrl={stickySender.image} />
                <span className="text-sol-blue text-xs font-medium">
                  {stickySender.name}
                </span>
              </>
            ) : null}
          </div>
          <div data-sv-sticky-body className="pl-8 pr-4">
            {stickyCmd && (
              <SlashCommandChip
                cmdName={stickyCmd.cmdName}
                className={stickyCmd.args ? "mb-1.5" : ""}
              />
            )}
            {(!stickyCmd || stickyCmd.args) && (
              <MessagePromptPreview
                content={
                  stickyCmd
                    ? stickyCmd.args
                    : cleanStickyContent(activeStickyMsg.content)
                }
                images={stickyImages}
                messageId={
                  activeStickyMsg.id && activeStickyMsg.id !== "__fallback__"
                    ? activeStickyMsg.id
                    : undefined
                }
                variant="sticky"
                compactQuotes={!stickyExpanded}
                textRef={stickyTextRef}
                textClassName={`text-sm text-sol-text whitespace-pre-wrap ${stickyExpanded ? "max-h-[50vh] overflow-y-auto cursor-auto select-text" : "line-clamp-3"}`}
                onTextClick={
                  stickyExpanded ? (e) => e.stopPropagation() : undefined
                }
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
