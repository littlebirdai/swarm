import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { pressable } from "../../ops/parts";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import {
  hasDecodedSrc,
  markSrcDecoded,
} from "../../../hooks/useStorageImageUrl";
import { ShortcutTooltip } from "../../KeyboardShortcutsHelp";
import { LivePulseDot } from "../../SessionActivityLine";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { fmtDuration } from "../../triggerCadence";
import {
  monitorRowsFor,
  effectiveMonitorStatus,
  isWatchHostDead,
  reportSaysDead,
  type MonitorStatus,
} from "../../monitorRows";
import { useImageGallery, useGalleryMessageId } from "../../ImageGallery";
import { useInboxStore } from "../../../store/inboxStore";
import { Radar, Terminal } from "lucide-react";
import {
  formatFullTimestamp,
  formatRelativeTime,
} from "../../../lib/conversationFormat";
import { renderAssistantBody } from "../../../lib/renderAssistantBody";
import type { ImageData, ToolCall, ToolResult } from "../types";
import { useImageSrc } from "../../../hooks/useImageSrc";
import { useIsModernStyle } from "../../../hooks/useVisualStyle";
import { ModernImage } from "./ModernImage";
import { ModernMonitorRow, ModernThinking } from "./ModernEventRows";
import { ModernPlanMode } from "./ModernPlanMode";
import { FencedPlanApproval } from "./fenced-plan-approval";
import { ModernAskUserQuestion } from "./modern-ask-user-question";
// Live status badge + latest event for a Monitor or background-Bash block,
// derived from the conversation's message window (monitorRowsFor — one
// memoized scan shared by all blocks). Same anatomy as the trigger block
// above: identity accent + uppercase eyebrow + one-line gist, so standing
// machinery reads as one family.
const MONITOR_BADGE: Record<MonitorStatus, { label: string; cls: string }> = {
  watching: {
    label: "watching",
    cls: "bg-sol-green/10 text-sol-green border-sol-green/30",
  },
  ended: {
    label: "ended",
    cls: "bg-sol-bg-alt text-sol-text-dim border-sol-border/50",
  },
  timed_out: {
    label: "timed out",
    cls: "bg-sol-orange/10 text-sol-orange border-sol-orange/30",
  },
  stopped: {
    label: "stopped",
    cls: "bg-sol-bg-alt text-sol-text-dim border-sol-border/50",
  },
};
// A detached command "runs" rather than "watches", and finishing is its
// purpose ("done"), not a stream folding ("ended"). Workflow runs share the
// same voice.
const BACKGROUND_BADGE_LABEL: Record<MonitorStatus, string> = {
  watching: "running",
  ended: "done",
  timed_out: "timed out",
  stopped: "stopped",
};

export function MonitorBlock({
  tool,
  conversationId,
}: {
  tool: ToolCall;
  conversationId?: string;
}) {
  "use no memo"; // formatRelativeTime() reads the clock as this renders; compiled, the time shown would stop moving.
  const isBackground = tool.name !== "Monitor";
  let input: {
    command?: string;
    description?: string;
    timeout_ms?: number;
    persistent?: boolean;
  } = {};
  try {
    input = JSON.parse(tool.input);
  } catch {}
  const [showCommand, setShowCommand] = useState(false);
  const modern = useIsModernStyle();
  // This watch's own row, not the conversation's message array: the scan is
  // shared and memoized per array, and a row of plain fields compared
  // shallowly re-renders the card only when its own watch changed, never on
  // every streamed message.
  const row = useInboxStore(
    useShallow((s) =>
      conversationId
        ? monitorRowsFor(s.messages[conversationId]).find(
            (r) => r.toolUseId === tool.id,
          )
        : undefined,
    ),
  );
  const now = useCoarseNow(30_000);
  // Background rows carry no timeout, so the scanner's defensive expiry never
  // fires for them — without this gate a dead session's block would claim
  // "running" forever. Narrow boolean subscription: re-renders only when the
  // verdict flips, never on heartbeat churn (see store/wakeSig.ts rules).
  const sessionDead = useInboxStore((s) => {
    if (!conversationId) return false;
    const sess = s.sessions[conversationId];
    return !!sess && isWatchHostDead(sess, now);
  });
  // The daemon's verdict on THIS watch: armed before its last verified report
  // and not in it means the shell is gone (a lost completion notice, a died
  // process) — the block must not claim "running". Narrow boolean subscription.
  const reportedDead = useInboxStore((s) => {
    if (!conversationId || !row) return false;
    const sess = s.sessions[conversationId];
    return !!sess && reportSaysDead(sess, row);
  });
  // Start of the process currently behind this session. A watch armed before it
  // died with the process that armed it — the session being alive says nothing
  // about a shell owned by its predecessor. Narrow numeric subscription.
  const agentStartedAt = useInboxStore(
    (s) =>
      (conversationId
        ? s.sessions[conversationId]?.agent_started_at
        : undefined) ?? undefined,
  );
  const rawStatus: MonitorStatus = row
    ? effectiveMonitorStatus(row, now, agentStartedAt)
    : "watching";
  const status: MonitorStatus =
    rawStatus === "watching" && (sessionDead || reportedDead)
      ? "stopped"
      : rawStatus;
  const failed = isBackground && status === "ended" && (row?.exitCode ?? 0) > 0;
  const badge = failed
    ? {
        label: `exit ${row!.exitCode}`,
        cls: "bg-sol-red/10 text-sol-red border-sol-red/30",
      }
    : {
        cls: MONITOR_BADGE[status].cls,
        label: isBackground
          ? BACKGROUND_BADGE_LABEL[status]
          : MONITOR_BADGE[status].label,
      };
  const watching = status === "watching";
  const commandFirstLine =
    (input.command || "").split("\n").find((l) => l.trim()) || "";
  const Icon = isBackground ? Terminal : Radar;
  // Modern: one row, the status a word (never a pulse), the command behind the chevron.
  if (modern)
    return (
      <ModernMonitorRow
        background={isBackground}
        description={input.description}
        command={input.command}
        status={badge.label}
        tone={failed ? "error" : watching ? "live" : "quiet"}
        events={row?.eventCount ?? 0}
        lastEvent={row?.lastEvent}
        lastEventAt={row?.lastEventAt}
        persistent={input.persistent}
        title={
          input.timeout_ms !== undefined
            ? `Timeout: ${fmtDuration(input.timeout_ms)}`
            : undefined
        }
      />
    );

  return (
    <div
      data-cc-monitor-card
      className={`my-1 rounded border-l-2 ${watching ? "border-sol-blue/60 bg-sol-blue/5" : "border-sol-border/60 bg-sol-bg-alt/30"}`}
    >
      <div className="flex items-center gap-2 px-3 pt-2 pb-1 min-w-0">
        <Icon
          className={`w-3.5 h-3.5 shrink-0 ${watching ? "text-sol-blue/70" : "text-sol-text-dim"}`}
        />
        <span
          data-cc-tech
          className={`text-mark font-medium tracking-wide uppercase shrink-0 ${watching ? "text-sol-blue/70" : "text-sol-text-dim"}`}
        >
          {isBackground ? "Background" : "Monitor"}
        </span>
        {input.persistent && (
          <ShortcutTooltip label="Runs until TaskStop or session end — not a one-shot watch">
            <span
              data-cc-tech
              className="px-1 py-0 rounded border text-meta font-semibold shrink-0 border-sol-blue/40 text-sol-blue/90 bg-sol-blue/10"
            >
              persistent
            </span>
          </ShortcutTooltip>
        )}
        <span className="text-xs text-sol-text truncate min-w-0">
          {input.description ||
            (isBackground ? "background command" : "background watch")}
        </span>
        {(row?.eventCount ?? 0) > 0 && (
          <span
            data-cc-tech
            className="ml-auto shrink-0 text-meta text-sol-text-dim tabular-nums"
          >
            {row!.eventCount} event{row!.eventCount === 1 ? "" : "s"}
          </span>
        )}
        <span
          className={`${(row?.eventCount ?? 0) > 0 ? "" : "ml-auto "}shrink-0 inline-flex items-center gap-1 px-1.5 py-0 rounded text-meta font-semibold border ${badge.cls}`}
          title={
            input.timeout_ms !== undefined
              ? `Timeout: ${fmtDuration(input.timeout_ms)}`
              : undefined
          }
        >
          {watching && <LivePulseDot still />}
          {badge.label}
        </span>
      </div>
      {input.command && (
        <button
          data-cc-tech
          onClick={() => setShowCommand((v) => !v)}
          className="w-full text-left px-3 pb-1.5 font-mono text-meta text-sol-text-dim hover:text-sol-text-muted transition-colors"
          title={
            showCommand
              ? "Collapse the watch command"
              : "Show the full watch command"
          }
        >
          {showCommand ? (
            <pre className="whitespace-pre-wrap break-words">
              {input.command}
            </pre>
          ) : (
            <span className="block truncate">{commandFirstLine}</span>
          )}
        </button>
      )}
      {row?.lastEvent && (
        <div
          data-cc-tech
          className="mx-3 mb-2 flex items-baseline gap-1.5 min-w-0 text-meta leading-snug"
        >
          <span
            className={`truncate min-w-0 font-medium ${watching ? "text-sol-text-muted" : "text-sol-text-dim"}`}
          >
            <span className="mr-0.5 text-sol-blue/50">&gt;</span>
            {row.lastEvent}
          </span>
          {row.lastEventAt !== undefined && (
            <span
              className="ml-auto shrink-0 text-meta text-sol-text-dim whitespace-nowrap"
              title={formatFullTimestamp(row.lastEventAt)}
            >
              {formatRelativeTime(row.lastEventAt)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function PlanModeBlock({
  tool,
  result,
  conversationId,
}: {
  tool: ToolCall;
  result?: ToolResult;
  conversationId?: string;
  messageId?: string;
  onSendMessage?: (content: string) => void;
}) {
  const enter =
    tool.name === "EnterPlanMode" || tool.name === "enter_plan_mode";
  if (enter)
    return (
      <ModernPlanMode
        enter={true}
        plan=""
        result={result}
        waiting={false}
        sent={false}
        pendingCount={0}
        onStart={() => {}}
        onRequestChanges={() => {}}
      />
    );
  let plan = "";
  try {
    plan = JSON.parse(tool.input)?.plan ?? "";
  } catch {}
  return <FencedPlanApproval {...{ tool, result, plan, conversationId }} />;
}

export function AskUserQuestionBlock({
  tool,
  conversationId,
  result,
}: {
  tool: ToolCall;
  conversationId?: string;
  result?: ToolResult;
  onSendMessage?: (content: string) => void;
}) {
  let parsedInput = {};
  try {
    parsedInput = JSON.parse(tool.input) ?? {};
  } catch {}
  return (
    <ModernAskUserQuestion {...{ tool, conversationId, result, parsedInput }} />
  );
}

// Reasoning text, only mounted by the caller when the conversation's global
// "Show thinking" toggle is on (off by default — see showThinking in
// ConversationView). claude/codex redact thinking server-side (empty →
// nothing renders, unchanged), but opencode/pi carry real reasoning that
// would otherwise vanish — and a reasoning-ONLY turn would disappear from
// the timeline entirely. Faded, collapsed to a 2-line preview by default,
// click to expand.
export function ThinkingBlock({ content }: { content: string }) {
  const [expanded, setExpanded] = useState(false);
  const modern = useIsModernStyle();
  if (modern) return <ModernThinking content={content} />;
  const lines = content.split("\n");
  const isLong = lines.length > 2 || content.length > 200;
  const preview = isLong && !expanded ? lines.slice(0, 2).join("\n") : content;
  return (
    <div className="my-0.5 opacity-50">
      <div
        className={`flex items-start gap-1 ${isLong ? "cursor-pointer" : ""}`}
        {...(isLong
          ? {
              ...pressable(() => setExpanded(!expanded)),
              "aria-expanded": expanded,
            }
          : {})}
      >
        {isLong && (
          <svg
            className={`w-3 h-3 mt-0.5 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 5l7 7-7 7"
            />
          </svg>
        )}
        <div className="flex-1 text-sol-text-muted font-mono whitespace-pre-wrap break-words text-xs">
          {preview}
          {isLong && !expanded && "…"}
        </div>
      </div>
    </div>
  );
}

const IMAGE_COLLAPSED_HEIGHT = 100;

export function ImageBlock({ image }: { image: ImageData }) {
  const { src, href, storageResolved, storageMissing } = useImageSrc(image);
  const gallery = useImageGallery();
  const messageId = useGalleryMessageId();
  const modern = useIsModernStyle();

  // Seed "loaded" from the module cache so an already-decoded image skips the
  // overlay on remount instead of flashing it while the HTTP-cached bytes decode.
  const [loaded, setLoaded] = useState(() => hasDecodedSrc(src));
  const [errored, setErrored] = useState(false);

  useWatchEffect(() => {
    setLoaded(hasDecodedSrc(src));
    setErrored(false);
  }, [src]);

  useWatchEffect(() => {
    if (src && gallery)
      gallery.register({ src, href, messageId, storageId: image.storage_id });
  }, [src, href, messageId, image.storage_id, gallery]);

  // Keep the same reserved height when a stored image is missing or undecodable.
  // Returning null here used to collapse image-heavy transcript rows after load,
  // moving the virtualizer's scroll anchor by thousands of pixels.
  if (storageMissing || errored || (!src && storageResolved)) {
    return (
      <div
        className="my-2 max-w-md rounded border border-sol-border bg-sol-bg-alt flex flex-col items-center justify-center gap-1"
        style={{ height: IMAGE_COLLAPSED_HEIGHT }}
        role="status"
      >
        <span className="text-sol-text-muted text-xs">Image unavailable</span>
        <span className="text-sol-text-dim text-meta">
          {errored
            ? "The stored image could not be decoded."
            : "The stored image could not be found."}
        </span>
      </div>
    );
  }

  // Modern shows the whole picture at its aspect ratio (ModernImage, CONV-18).
  if (modern)
    return (
      <ModernImage
        image={image}
        src={src}
        loaded={loaded}
        onLoad={() => {
          markSrcDecoded(src);
          setLoaded(true);
        }}
        onError={() => setErrored(true)}
        onOpen={() => {
          if (src) gallery?.open(src);
        }}
      />
    );

  if (!src) {
    return (
      <div
        className="my-2 max-w-md rounded-t border-x border-t border-sol-border bg-sol-bg-alt flex items-center justify-center"
        style={{ height: IMAGE_COLLAPSED_HEIGHT }}
      >
        <span className="text-sol-text-dim text-xs">Loading image...</span>
      </div>
    );
  }

  return (
    <div
      className="my-2 cursor-pointer relative max-w-md"
      style={{ minHeight: IMAGE_COLLAPSED_HEIGHT }}
      {...pressable(() => gallery?.open(src))}
      aria-label="Open image"
    >
      {!loaded && (
        <div
          className="absolute inset-0 rounded-t border-x border-t border-sol-border bg-sol-bg-alt flex items-center justify-center z-10"
          style={{ height: IMAGE_COLLAPSED_HEIGHT }}
        >
          <span className="text-sol-text-dim text-xs">Loading image...</span>
        </div>
      )}
      <div
        className="overflow-hidden rounded-t border-x border-t border-sol-border hover:border-sol-blue/50 transition-all"
        style={{ height: IMAGE_COLLAPSED_HEIGHT }}
      >
        <img
          src={src}
          alt={image.tool_use_id ? "Image from a tool" : "Attached image"}
          className="w-full"
          style={
            loaded
              ? undefined
              : {
                  width: 0,
                  height: 0,
                  overflow: "hidden",
                  position: "absolute",
                }
          }
          onLoad={() => {
            markSrcDecoded(src);
            setLoaded(true);
          }}
          onError={() => setErrored(true)}
        />
      </div>
      {loaded && !image.uploading && (
        <div
          className="absolute bottom-0 left-0 right-0 h-20 pointer-events-none"
          style={{
            background:
              "linear-gradient(to bottom, transparent, var(--image-fade-bg, var(--sol-bg, #0a0a0a)))",
          }}
        />
      )}
      {image.uploading && (
        <div
          className="absolute inset-0 rounded-t bg-black/40 flex items-center justify-center z-20"
          style={{ height: IMAGE_COLLAPSED_HEIGHT }}
        >
          <svg
            className="w-6 h-6 animate-spin text-white"
            fill="none"
            viewBox="0 0 24 24"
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
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
          </svg>
        </div>
      )}
    </div>
  );
}
