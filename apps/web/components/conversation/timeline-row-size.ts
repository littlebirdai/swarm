import type { useTimelineTurns } from "../../hooks/useTimelineTurns";
import { cleanKeepsSystemRow } from "../../lib/cleanThread";
import { COMPACT_TAIL_HEIGHT } from "../../lib/conversationTurnDefaults";
import { FOLD_KEPT_USER_KINDS, isAlwaysVisibleToolCall } from "./classify";
import type {
  Message,
  MessageFeedDensity,
  TimelineItem,
  UserMessageKind,
} from "./types";

type TimelineTurns = ReturnType<typeof useTimelineTurns>;

export interface TimelineRowSizeModel {
  timeline: TimelineItem[];
  feedDensity: MessageFeedDensity;
  foldTurns: boolean;
  foldWorkingTurns: boolean;
  cleanRows: TimelineTurns["cleanRows"];
  userMsgKindMap: Map<string, UserMessageKind>;
  commandExpansionMap: TimelineTurns["commandExpansionMap"];
  nudgeRuns: TimelineTurns["nudgeRuns"];
  turnAggregates: TimelineTurns["turnAggregates"];
  expandedGroups: Set<string>;
}

function estimateUserRowSize(
  model: TimelineRowSizeModel,
  msg: Message,
): number {
  const { commandExpansionMap, nudgeRuns } = model;
  const kind = model.userMsgKindMap.get(msg._id);
  if (
    model.foldWorkingTurns &&
    !FOLD_KEPT_USER_KINDS.has(kind?.kind ?? "normal")
  )
    return 0;
  switch (kind?.kind) {
    case "command":
      return 120;
    case "bash_input":
      return 130;
    case "bash_output":
      return commandExpansionMap.consumed.has(msg._id) ? 0 : 110;
    case "interrupt":
      return 30;
    case "machine_move":
      return commandExpansionMap.consumed.has(msg._id) ? 0 : 40;
    case "agent_switch":
      return commandExpansionMap.consumed.has(msg._id) ? 0 : 40;
    case "session_escalation":
      return kind.escalation.line ? 110 : 40;
    case "continuation":
      return 30;
    case "screen_recording":
      return 480;
    case "normal":
      if (nudgeRuns.folded.has(msg._id)) return 0;
      if (nudgeRuns.runs.has(msg._id)) return 36;
      break;
    case "skill_expansion":
      return commandExpansionMap.consumed.has(msg._id) ? 0 : 44;
    case "task_notification":
      return 40;
    case "scheduled_task":
      return 56;
    case "goal_round":
      return 44;
    case "role_brief":
      return 44;
    case "workflow_frame":
      return kind.frame === "user request" ? 44 : 100;
    case "teammate_events":
      return 80;
    case "task_prompt":
      return 0;
    case "compaction_prompt":
      return 0;
    case "compaction_summary":
      return 60;
    case "noise":
      return 0;
    case "tool_results_only":
      return 0;
    case "empty":
      return 0;
    case "poll_response":
      return 0;
  }
  return 100;
}

export function estimateTimelineRowSize(
  model: TimelineRowSizeModel,
  index: number,
): number {
  const { cleanRows, turnAggregates, expandedGroups, feedDensity } = model;
  const item = model.timeline[index];
  if (!item) return 100;

  if (item.type === "commit") return 80;
  if (item.type === "external_event") return 44;
  if (item.type === "pull_request") return 120;

  const msg = item.data as Message;
  if (cleanRows && msg.role === "assistant")
    return cleanRows.has(msg._id) ? 120 : 0;
  if (
    cleanRows &&
    msg.role === "system" &&
    !cleanKeepsSystemRow(msg.content, msg.subtype)
  )
    return 0;
  if (model.foldTurns && msg.role === "assistant") {
    const turnKey = turnAggregates.turnKeyOf.get(msg._id);
    if (turnKey && !expandedGroups.has(turnKey)) {
      const lastText = turnAggregates.lastTextOf.get(turnKey);
      if (lastText) return msg._id === lastText ? COMPACT_TAIL_HEIGHT : 0;
      return turnAggregates.firstAssistOf.get(turnKey) === msg._id ? 64 : 0;
    }
  }
  if (feedDensity === "condensed" && msg.role === "assistant") {
    if (turnAggregates.absorbed.has(msg._id)) return 0;
    const hasTextContent = msg.content && msg.content.trim().length > 0;
    const receiptToolCount =
      turnAggregates.receiptOf
        .get(msg._id)
        ?.reduce((n, e) => n + e.tools.length, 0) ?? 0;
    const groupHeight =
      receiptToolCount > 0 && expandedGroups.has(msg._id)
        ? Math.min(receiptToolCount * 36, 400)
        : 0;
    if (msg.tool_calls?.some((tc) => isAlwaysVisibleToolCall(tc)))
      return 200 + groupHeight;
    if (!hasTextContent && receiptToolCount > 0) return 28 + groupHeight;
    if (groupHeight) return 200 + groupHeight;
  }

  if (msg.role === "system") return 8;
  if (msg.role === "user") return estimateUserRowSize(model, msg);
  if (msg.role === "assistant") {
    const hasTextContent = msg.content && msg.content.trim().length > 0;
    const toolCount = msg.tool_calls?.length || 0;
    if (
      !hasTextContent &&
      !msg.thinking &&
      !msg.images?.length &&
      toolCount === 0
    )
      return 8;
    if (!hasTextContent && toolCount > 0) return Math.min(toolCount * 20, 200);
    return 200;
  }
  return 40;
}
