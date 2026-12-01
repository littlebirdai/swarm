import type { ParsedMessage } from "../parser.js";
import { redactSecrets } from "../redact.js";
import {
  finishPreparationMessage,
  type PreparationMessage,
  type PreparedWireMessage,
} from "../messagePreparation.js";
import { validatePreparedOutput } from "../messagePreparationValidation.js";
import { ingestWorkerHost } from "./bridge.js";

export type RawSyncInput = {
  uuid?: string;
  role: string;
  content: string;
  timestamp: number;
  thinking?: string;
  toolCalls?: any;
  toolResults?: any;
  images?: any;
  files?: any;
  subtype?: string;
  model?: string;
  usage?: ParsedMessage["usage"];
  apiMessageId?: string;
  sourceUuid?: string;
};

export type MappedSyncMessage = {
  messageUuid?: string;
  role: "human" | "assistant" | "system";
  content: string;
  timestamp: number;
  thinking?: string;
  toolCalls?: any;
  toolResults?: any;
  images?: any;
  files?: any;
  subtype?: string;
  model?: string;
  usage?: ParsedMessage["usage"];
  apiMessageId?: string;
  sourceUuid?: string;
};

export function mapSyncRole(role: string): "human" | "assistant" | "system" {
  return role === "user" ? "human" : role === "system" ? "system" : "assistant";
}

export function mapMessageForSync(
  msg: RawSyncInput,
  redactInLoop: boolean,
): MappedSyncMessage {
  return {
    messageUuid: msg.uuid,
    sourceUuid: msg.sourceUuid,
    role: mapSyncRole(msg.role),
    content: redactInLoop ? redactSecrets(msg.content) : msg.content,
    timestamp: msg.timestamp,
    thinking: msg.thinking,
    toolCalls: msg.toolCalls,
    toolResults: msg.toolResults,
    images: msg.images,
    files: msg.files,
    subtype: msg.subtype,
    model: msg.model,
    usage: msg.usage,
    apiMessageId: msg.apiMessageId,
  };
}

export async function prepareMessagesForSync(
  messages: PreparationMessage[],
): Promise<PreparedWireMessage[]> {
  const host = ingestWorkerHost();
  if (!host) return messages.map(finishPreparationMessage);
  const output = await host.request(
    "prepareBatch",
    { messages },
    { timeoutMs: 60_000 },
  );
  return (await validatePreparedOutput(output, messages.length)).messages;
}
