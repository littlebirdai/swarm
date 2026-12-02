import { GROUP_WINDOW_MS } from "@codecast/chat";
import { isRecoveryContinueClientId } from "@codecast/agent-clients/apiErrorBanner";
import type { useTimelineTurns } from "../../hooks/useTimelineTurns";
import type { useToolResultMaps } from "../../hooks/useToolResultMaps";
import type { SessionHandoffCard } from "./SessionHandoff";
import type { useConversationTaskMaps } from "../../hooks/useConversationTaskMaps";
import type { ForkChild } from "../../store/inboxStore";
import type { pickFeatureMoment } from "../../lib/featureMoments";
import type { foldHostedRetries } from "../../lib/hostedNotice";
import type { resolveMessageSender } from "../../lib/messageSender";
import { sameMessageAuthor } from "../../lib/messageAuthors";
import { sameStringArray, stripSystemTags } from "./classify";
import type {
  CondensedReceipt,
  ConversationViewProps,
  Message,
  MessageFeedDensity,
  ReceiptEntry,
  TimelineItem,
  ToolCallChangeSelection,
  ToolResult,
  UserMessageKind,
} from "./types";

type TimelineTurns = ReturnType<typeof useTimelineTurns>;
type ToolResultMaps = ReturnType<typeof useToolResultMaps>;
type TaskMaps = ReturnType<typeof useConversationTaskMaps>;

export type RetryFold =
  | (ReturnType<typeof foldHostedRetries> & { personTurns: number })
  | null;

export type FeatureMoment = ReturnType<typeof pickFeatureMoment>;

export interface WorkflowRunRow {
  _id: string;
  status: string;
  gate_prompt?: string;
  gate_choices?: Array<{ key: string; label: string; target: string }>;
  gate_response?: string | null;
}

interface AssistantRowEntry {
  timeline: TimelineItem[];
  messageAuthors: Map<string, string | undefined>;
  showThinking: boolean;
  isFirstInSequence: boolean;
  runMessageIds: string[];
}

interface ToolResultsEntry {
  globalToolResultMap: ToolResultMaps["globalToolResultMap"];
  results: ToolResult[] | undefined;
}

interface ReceiptEntryCache {
  entries: ReceiptEntry[];
  expanded: boolean;
  toggleReceipt: (ownerId: string) => void;
  value: CondensedReceipt | undefined;
}

interface CollapseEntry {
  turnKey: string;
  toggleGroup: (key: string) => void;
  fn: () => void;
}

export interface TimelineRowCaches {
  assistantRows: WeakMap<Message, AssistantRowEntry>;
  toolResults: WeakMap<Message, ToolResultsEntry>;
  receipts: WeakMap<Message, ReceiptEntryCache>;
  collapseHandlers: WeakMap<Message, CollapseEntry>;
}

export function createTimelineRowCaches(): TimelineRowCaches {
  return {
    assistantRows: new WeakMap(),
    toolResults: new WeakMap(),
    receipts: new WeakMap(),
    collapseHandlers: new WeakMap(),
  };
}

export interface TimelineRowContext {
  caches: TimelineRowCaches;
  timeline: TimelineItem[];
  conversation: ConversationViewProps["conversation"];
  userMsgKindMap: Map<string, UserMessageKind>;
  commandExpansionMap: TimelineTurns["commandExpansionMap"];
  nudgeRuns: TimelineTurns["nudgeRuns"];
  turnAggregates: TimelineTurns["turnAggregates"];
  cleanRows: TimelineTurns["cleanRows"];
  awaitingReplyTo: TimelineTurns["awaitingReplyTo"];
  messageAuthors: Map<string, string | undefined>;
  foldWorkingTurns: boolean;
  foldTurns: boolean;
  feedDensity: MessageFeedDensity;
  condensedFeed: boolean;
  showThinking: boolean;
  expandedGroups: Set<string>;
  toggleGroup: (key: string) => void;
  toggleReceipt: (ownerId: string) => void;
  retryFold: RetryFold;
  featureMoment: FeatureMoment;
  handedOffFrom: Parameters<typeof SessionHandoffCard>[0]["source"];
  convLink: (id: string) => string;
  navigateToSession: (id: string) => void;
  resolveMsgSender: (
    msg: Message,
    wireFrom?: string,
  ) => ReturnType<typeof resolveMessageSender>;
  agentNameToChildMap: Record<string, string> | undefined;
  highlightedMessageId: string | null;
  shareSelectionMode: boolean;
  selectedMessageIds: Set<string>;
  onToggleShareSelection: (messageId: string) => void;
  onStartShareSelection: ((messageId: string) => void) | undefined;
  forkHandler: ((messageUuid: string) => void) | undefined;
  forkAnyMessage: boolean;
  forkTipUuid: string | undefined;
  forkPointMap: Record<string, Array<ForkChild>>;
  onBranchSwitch: (messageUuid: string, convId: string | null) => void;
  activeBranchId: string | null;
  loadingBranchId: string | null;
  isSessionDisconnected: boolean;
  isSessionConnected: boolean;
  agentStatus: string | undefined;
  wfRunCardOwner: Map<string, string>;
  workflowRun: WorkflowRunRow | null | undefined;
  onGateChoice: (choice: string) => void;
  globalToolResultMap: ToolResultMaps["globalToolResultMap"];
  globalImageMap: ToolResultMaps["globalImageMap"];
  globalFileMap: ToolResultMaps["globalFileMap"];
  toolCallChangeSelectionMap: Record<string, ToolCallChangeSelection>;
  taskSubjectMap: TaskMaps["taskSubjectMap"];
  taskRecordMap: TaskMaps["taskRecordMap"];
  canAnswerSession: boolean;
  onSendInlineMessage: (content: string) => void | Promise<void>;
}

export function previousNonToolResultMessage(
  ctx: TimelineRowContext,
  index: number,
): Message | null {
  for (let i = index - 1; i >= 0; i--) {
    const prevItem = ctx.timeline[i];
    if (!prevItem || prevItem.type !== "message") continue;
    const prevMsg = prevItem.data as Message;
    if (prevMsg.role === "user") {
      const kind = ctx.userMsgKindMap.get(prevMsg._id);
      if (
        kind?.kind === "tool_results_only" ||
        kind?.kind === "command" ||
        kind?.kind === "bash_input" ||
        kind?.kind === "bash_output"
      )
        continue;
    }
    return prevMsg;
  }
  return null;
}

export function nextMessage(
  ctx: TimelineRowContext,
  index: number,
): Message | null {
  for (let i = index + 1; i < ctx.timeline.length; i++) {
    if (ctx.timeline[i]?.type === "message")
      return ctx.timeline[i].data as Message;
  }
  return null;
}

export function turnEndedSilent(
  ctx: TimelineRowContext,
  index: number,
): boolean {
  let started = false;
  for (let i = index + 1; i < ctx.timeline.length; i++) {
    const item = ctx.timeline[i];
    if (item?.type !== "message") continue;
    const m = item.data as Message;
    if (m.role === "assistant") {
      if (m.content?.trim()) return false;
      started = true;
    } else if (
      m.role === "user" &&
      started &&
      ctx.userMsgKindMap.get(m._id)?.kind !== "tool_results_only"
    )
      return true;
  }
  return false;
}

export function lastPersonWords(
  ctx: TimelineRowContext,
  index: number,
): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    const item = ctx.timeline[i];
    if (item?.type !== "message") continue;
    const m = item.data as Message;
    if (m.role !== "user") continue;
    const kind = ctx.userMsgKindMap.get(m._id)?.kind ?? "normal";
    if (kind !== "normal" && kind !== "direct_user") continue;
    const text = m.content?.trim();
    if (text) return text;
  }
  return undefined;
}

export function isRecoveryContinue(m: Message | null | undefined): boolean {
  return (
    !!m &&
    m.role === "user" &&
    (isRecoveryContinueClientId(m.client_id) || !!(m as any)._recoveryContinue)
  );
}

export function forkHandlerFor(
  ctx: TimelineRowContext,
  messageUuid: string | undefined,
): ((messageUuid: string) => void) | undefined {
  return ctx.forkHandler &&
    (ctx.forkAnyMessage || (!!messageUuid && messageUuid === ctx.forkTipUuid))
    ? ctx.forkHandler
    : undefined;
}

export function assistantRowDerived(
  ctx: TimelineRowContext,
  msg: Message,
  index: number,
): AssistantRowEntry {
  const { timeline, messageAuthors, showThinking } = ctx;
  const cache = ctx.caches.assistantRows;
  const hit = cache.get(msg);
  if (
    hit &&
    hit.timeline === timeline &&
    hit.messageAuthors === messageAuthors &&
    hit.showThinking === showThinking
  )
    return hit;
  let prevIdx = index - 1;
  while (prevIdx >= 0) {
    const checkItem = timeline[prevIdx];
    if (checkItem.type === "commit") {
      prevIdx--;
      continue;
    }
    if (checkItem.type !== "message") break;
    const checkMsg = checkItem.data as Message;
    if (checkMsg.role !== "assistant") break;
    const hasVisibleContent =
      (checkMsg.content &&
        stripSystemTags(checkMsg.content).trim().length > 0) ||
      (checkMsg.tool_calls && checkMsg.tool_calls.length > 0) ||
      (showThinking &&
        checkMsg.thinking &&
        checkMsg.thinking.trim().length > 0) ||
      (checkMsg.images && checkMsg.images.length > 0);
    if (hasVisibleContent) break;
    prevIdx--;
  }
  const prevItem = prevIdx >= 0 ? timeline[prevIdx] : null;
  const prevMsg =
    prevItem?.type === "message" ? (prevItem.data as Message) : null;
  const isFirstInSequence =
    !prevMsg ||
    prevMsg.role !== "assistant" ||
    !sameMessageAuthor(prevMsg, msg, messageAuthors) ||
    msg.timestamp - prevMsg.timestamp > GROUP_WINDOW_MS;
  let runMessageIds: string[] = [];
  for (let i = index; i >= 0; i--) {
    const checkItem = timeline[i];
    if (!checkItem) break;
    if (checkItem.type !== "message") continue;
    const checkMsg = checkItem.data as Message;
    if (checkMsg.role === "user") break;
    if (checkMsg.role === "assistant") runMessageIds.unshift(checkMsg._id);
  }
  for (let i = index + 1; i < timeline.length; i++) {
    const checkItem = timeline[i];
    if (!checkItem) break;
    if (checkItem.type !== "message") continue;
    const checkMsg = checkItem.data as Message;
    if (checkMsg.role === "user") break;
    if (checkMsg.role === "assistant") runMessageIds.push(checkMsg._id);
  }
  if (hit && sameStringArray(hit.runMessageIds, runMessageIds))
    runMessageIds = hit.runMessageIds;
  const entry = {
    timeline,
    messageAuthors,
    showThinking,
    isFirstInSequence,
    runMessageIds,
  };
  cache.set(msg, entry);
  return entry;
}

export function relevantToolResultsFor(
  ctx: TimelineRowContext,
  msg: Message,
): ToolResult[] | undefined {
  const { globalToolResultMap } = ctx;
  const cache = ctx.caches.toolResults;
  const hit = cache.get(msg);
  if (hit && hit.globalToolResultMap === globalToolResultMap)
    return hit.results;
  let results = msg.tool_calls
    ?.map(
      (tc) =>
        msg.tool_results?.find((tr) => tr.tool_use_id === tc.id) ||
        globalToolResultMap[tc.id],
    )
    .filter((tr): tr is ToolResult => tr !== undefined);
  if (
    hit &&
    hit.results &&
    results &&
    hit.results.length === results.length &&
    hit.results.every((r, i) => r === results![i])
  )
    results = hit.results;
  cache.set(msg, { globalToolResultMap, results });
  return results;
}

export function condensedReceiptFor(
  ctx: TimelineRowContext,
  msg: Message,
  entries: ReceiptEntry[],
  expanded: boolean,
): CondensedReceipt | undefined {
  if (!entries.length) return undefined;
  const { toggleReceipt } = ctx;
  const cache = ctx.caches.receipts;
  const hit = cache.get(msg);
  if (
    hit &&
    hit.entries === entries &&
    hit.expanded === expanded &&
    hit.toggleReceipt === toggleReceipt
  )
    return hit.value;
  const value = { entries, expanded, onToggle: () => toggleReceipt(msg._id) };
  cache.set(msg, { entries, expanded, toggleReceipt, value });
  return value;
}

export function collapseTurnHandlerFor(
  ctx: TimelineRowContext,
  msg: Message,
  turnKey: string,
): () => void {
  const { toggleGroup } = ctx;
  const cache = ctx.caches.collapseHandlers;
  const hit = cache.get(msg);
  if (hit && hit.turnKey === turnKey && hit.toggleGroup === toggleGroup)
    return hit.fn;
  const fn = () => toggleGroup(turnKey);
  cache.set(msg, { turnKey, toggleGroup, fn });
  return fn;
}
