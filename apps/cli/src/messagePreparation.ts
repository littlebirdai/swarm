import { redactSecrets } from "./redact.js";
import { filesForWire, type SyncFile } from "./userFiles.js";

export type PreparationImage = {
  mediaType: string;
  data?: string;
  localPath?: string;
  storageId?: string;
  toolUseId?: string;
};
export type { SyncFile as PreparationFile } from "./userFiles.js";
export type PreparationMessage = {
  uuid?: string;
  messageUuid?: string;
  sourceUuid?: string;
  role: string;
  content: string;
  timestamp: number;
  thinking?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
  }>;
  toolResults?: Array<{
    toolUseId: string;
    content: string;
    isError?: boolean;
  }>;
  images?: PreparationImage[];
  files?: SyncFile[];
  subtype?: string;
  model?: string;
  usage?: unknown;
  apiMessageId?: string;
  deliveryIds?: string[];
};
export type PreparedWireMessage = ReturnType<typeof finishPreparationMessage>;

function truncate(value: string, limit: number): string {
  return value.length <= limit
    ? value
    : value.slice(0, limit) + `\n... [truncated ${value.length - limit} chars]`;
}

export function finishPreparationMessage(msg: PreparationMessage) {
  const images = msg.images?.slice(0, 10).flatMap<{
    media_type: string;
    storage_id?: string;
    data?: string;
    tool_use_id?: string;
  }>((img) =>
    img.storageId
      ? [
          {
            media_type: img.mediaType,
            storage_id: img.storageId,
            tool_use_id: img.toolUseId,
          },
        ]
      : img.data
        ? [
            {
              media_type: img.mediaType,
              data: img.data,
              tool_use_id: img.toolUseId,
            },
          ]
        : [],
  );
  const roleMap: Record<string, "user" | "assistant" | "system" | "tool"> = {
    human: "user",
    assistant: "assistant",
    system: "system",
  };
  return {
    message_uuid: msg.messageUuid,
    role: roleMap[msg.role],
    content: truncate(redactSecrets(msg.content), 100_000),
    thinking: msg.thinking
      ? truncate(redactSecrets(msg.thinking), 100_000)
      : undefined,
    tool_calls: msg.toolCalls?.map((tc) => ({
      id: tc.id,
      name: tc.name,
      input: truncate(redactSecrets(JSON.stringify(tc.input)), 50_000),
    })),
    tool_results: msg.toolResults?.map((tr) => ({
      tool_use_id: tr.toolUseId,
      content: truncate(redactSecrets(tr.content), 50_000),
      is_error: tr.isError,
    })),
    images: images?.length ? images : undefined,
    files: filesForWire(msg.files),
    subtype: msg.subtype,
    model: msg.model,
    timestamp: msg.timestamp,
    ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
    ...(msg.apiMessageId !== undefined
      ? { api_message_id: msg.apiMessageId }
      : {}),
    ...(msg.deliveryIds?.length ? { delivery_ids: msg.deliveryIds } : {}),
  };
}
