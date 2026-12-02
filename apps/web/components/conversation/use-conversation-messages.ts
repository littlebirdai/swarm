import { useMemo } from "react";
import { isAskTool } from "@codecast/render/toolKinds";
import { isContextOnlyUserMessage } from "../../lib/conversationProcessor";
import { dropScrapedProseTwins } from "../../lib/proseTwins";
import { messageAgentTypes } from "../../lib/messageAuthors";
import { extractFileChanges } from "../../lib/fileChangeExtractor";
import { latestUsageOf } from "../../lib/messageReducer";
import type {
  ConversationData,
  Message,
  ToolCallChangeSelection,
} from "./types";

const EMPTY_MESSAGES: Message[] = [];
const SCRAPED_ASK_DUPLICATE_WINDOW_MS = 2 * 60_000;

export function useConversationMessages(
  conversation: ConversationData | null | undefined,
) {
  const messagesFromConv = conversation?.messages;
  const messages = useMemo<Message[]>(() => {
    if (!messagesFromConv) return EMPTY_MESSAGES;
    const base = messagesFromConv.some(
      (m) => m.role === "user" && isContextOnlyUserMessage(m.content),
    )
      ? messagesFromConv.filter(
          (m) => !(m.role === "user" && isContextOnlyUserMessage(m.content)),
        )
      : messagesFromConv;
    const withoutProseTwins = dropScrapedProseTwins(base);
    const realAskTimes = withoutProseTwins
      .filter(
        (m) =>
          m.tool_calls?.some((tc) => isAskTool(tc.name)) &&
          !m.message_uuid?.startsWith("interactive-prompt-"),
      )
      .map((m) => m.timestamp);
    if (realAskTimes.length === 0) return withoutProseTwins;
    return withoutProseTwins.filter((m) => {
      if (!m.message_uuid?.startsWith("interactive-prompt-")) return true;
      return !realAskTimes.some(
        (rt) => Math.abs(rt - m.timestamp) <= SCRAPED_ASK_DUPLICATE_WINDOW_MS,
      );
    });
  }, [messagesFromConv]);

  const agentType = conversation?.agent_type;
  const messageAuthors = useMemo(
    () => messageAgentTypes(messages, agentType),
    [messages, agentType],
  );

  const hasAnyThinking = useMemo(
    () =>
      messages.some(
        (m) =>
          m.role === "assistant" &&
          !!m.thinking &&
          m.thinking.trim().length > 0,
      ),
    [messages],
  );

  const agentNameEntries = conversation?.agent_name_entries;
  const agentNameMap = conversation?.agent_name_map;
  const agentNameToChildMap = useMemo(() => {
    if (Array.isArray(agentNameEntries)) {
      const map: Record<string, string> = {};
      for (const [name, childId] of agentNameEntries) {
        if (typeof name !== "string" || typeof childId !== "string") continue;
        map[name] = childId;
      }
      return map;
    }
    return agentNameMap as Record<string, string> | undefined;
  }, [agentNameEntries, agentNameMap]);

  const toolCallChangeSelectionMap = useMemo(() => {
    const fileChanges = extractFileChanges(messages as any);
    const map: Record<string, ToolCallChangeSelection> = {};
    for (const change of fileChanges) {
      const key = change.toolCallId || change.id;
      const existing = map[key];
      if (!existing) {
        map[key] = {
          index: change.sequenceIndex,
          range: {
            start: change.sequenceIndex,
            end: change.sequenceIndex,
          },
        };
        continue;
      }
      existing.index = change.sequenceIndex;
      existing.range.end = change.sequenceIndex;
    }
    return map;
  }, [messages]);

  const latestUsage = useMemo(() => {
    if (!messages || messages.length === 0) return undefined;
    return latestUsageOf(messages as any);
  }, [messages]);

  return {
    messages,
    messageAuthors,
    hasAnyThinking,
    agentNameToChildMap,
    toolCallChangeSelectionMap,
    latestUsage,
  };
}
