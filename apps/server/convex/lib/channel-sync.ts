import { isClosedAgentPlaceholder, isSilentAgentRow } from "@codecast/chat";
import type { Doc } from "../_generated/dataModel";

export const CHANNEL_ENTITIES: ReadonlySet<string> = new Set([
  "chat_messages",
  "chat_reactions",
]);

export function admitsChatMessage(row: Doc<"chat_messages">): boolean {
  return !isSilentAgentRow(row) || isClosedAgentPlaceholder(row);
}

export function channelSyncScope(channelId: string): string {
  return `channel:${channelId}`;
}
