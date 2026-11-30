import { decodeImageBase64 } from "../imagePayload.js";
import type { ParsedMessage } from "../parser.js";
import { redactSecrets } from "../redact.js";
import { filesForWire, type SyncFile } from "../userFiles.js";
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

export async function tryPrepareMessagesInWorker(
  messages: ReadonlyArray<{
    images?: ReadonlyArray<{ storageId?: string }>;
  }>,
  maxImagesPerMessage: number,
  preparedMessages: Array<any>,
  preparedIndexes?: Map<object, number>,
): Promise<boolean> {
  const workerHost = ingestWorkerHost();
  if (!workerHost?.isThreadPool) return false;
  const allOffloaded = messages.every(
    (m) =>
      !m.images?.length ||
      m.images.slice(0, maxImagesPerMessage).every((img) => img.storageId),
  );
  if (!allOffloaded) return false;
  const { messages: wireMessages } = (await workerHost.request(
    "prepareBatch",
    { messages, origin: "service" },
    { timeoutMs: 60_000 },
  )) as { messages: Array<any>; bytes: number[] };
  for (let inputIndex = 0; inputIndex < wireMessages.length; inputIndex++) {
    preparedMessages.push(wireMessages[inputIndex]);
    preparedIndexes?.set(wireMessages[inputIndex], inputIndex);
  }
  return true;
}

function truncateText(value: string, limit: number): string {
  return value.length <= limit
    ? value
    : value.slice(0, limit) + `\n... [truncated ${value.length - limit} chars]`;
}

export async function prepareMessagesLocally(
  messages: ReadonlyArray<{
    messageUuid?: string;
    role: "human" | "assistant" | "system";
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
    images?: Array<{
      mediaType: string;
      data?: string;
      localPath?: string;
      storageId?: string;
      toolUseId?: string;
    }>;
    files?: SyncFile[];
    subtype?: string;
    model?: string;
    usage?: ParsedMessage["usage"];
    apiMessageId?: string;
    deliveryIds?: string[];
  }>,
  opts: {
    maxContentSize: number;
    maxToolResultSize: number;
    maxImagesPerMessage: number;
    maxInlineImageSize: number;
    uploadImage: (data: string, mediaType: string) => Promise<string | null>;
  },
  preparedMessages: Array<any>,
  preparedIndexes?: Map<object, number>,
): Promise<void> {
  const roleMap: Record<string, "user" | "assistant" | "system" | "tool"> = {
    human: "user",
    assistant: "assistant",
    system: "system",
  };
  for (const [inputIndex, msg] of messages.entries()) {
    const redactedContent = truncateText(
      redactSecrets(msg.content),
      opts.maxContentSize,
    );
    const redactedThinking = msg.thinking
      ? truncateText(redactSecrets(msg.thinking), opts.maxContentSize)
      : undefined;
    const toolCalls = msg.toolCalls?.map((tc) => ({
      id: tc.id,
      name: tc.name,
      input: truncateText(
        redactSecrets(JSON.stringify(tc.input)),
        opts.maxToolResultSize,
      ),
    }));
    const toolResults = msg.toolResults?.map((tr) => ({
      tool_use_id: tr.toolUseId,
      content: truncateText(redactSecrets(tr.content), opts.maxToolResultSize),
      is_error: tr.isError,
    }));
    const images: Array<{
      media_type: string;
      storage_id?: string;
      data?: string;
      tool_use_id?: string;
    }> = [];
    if (msg.images && msg.images.length > 0) {
      for (const img of msg.images.slice(0, opts.maxImagesPerMessage)) {
        if (img.storageId) {
          images.push({
            media_type: img.mediaType,
            storage_id: img.storageId,
            tool_use_id: img.toolUseId,
          });
          continue;
        }
        if (!img.data) continue;
        const storageId = await opts.uploadImage(img.data, img.mediaType);
        if (storageId) {
          images.push({
            media_type: img.mediaType,
            storage_id: storageId,
            tool_use_id: img.toolUseId,
          });
        } else {
          const decoded = decodeImageBase64(img.data);
          const dataBytes = decoded?.data.length;
          if (
            decoded &&
            dataBytes !== undefined &&
            dataBytes <= opts.maxInlineImageSize
          ) {
            images.push({
              media_type: decoded.mediaType,
              data: img.data,
              tool_use_id: img.toolUseId,
            });
          } else {
            console.warn(
              decoded
                ? `[SyncService] Image dropped: upload failed and too large for inline (${dataBytes} bytes)`
                : "[SyncService] Image dropped: unsupported or invalid image payload",
            );
          }
        }
      }
    }
    preparedMessages.push({
      message_uuid: msg.messageUuid,
      role: roleMap[msg.role],
      content: redactedContent,
      thinking: redactedThinking,
      tool_calls: toolCalls,
      tool_results: toolResults,
      images: images.length > 0 ? images : undefined,
      files: filesForWire(msg.files),
      subtype: msg.subtype,
      model: msg.model,
      timestamp: msg.timestamp,
      usage: msg.usage,
      api_message_id: msg.apiMessageId,
      ...(msg.deliveryIds?.length ? { delivery_ids: msg.deliveryIds } : {}),
    });
    preparedIndexes?.set(
      preparedMessages[preparedMessages.length - 1],
      inputIndex,
    );
  }
}
