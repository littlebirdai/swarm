import { extractInlineImages } from "./inlineImage.js";
import type { ThreadItem } from "./codex-app-server.js";
import type {
  ParsedMessage,
  ToolCall,
  ToolResult,
  ImageBlock,
} from "./parser.js";

function imageMediaTypeForPath(imagePath: string): string {
  const cleanPath = imagePath.split(/[?#]/, 1)[0].toLowerCase();
  if (cleanPath.endsWith(".jpg") || cleanPath.endsWith(".jpeg"))
    return "image/jpeg";
  if (cleanPath.endsWith(".gif")) return "image/gif";
  if (cleanPath.endsWith(".webp")) return "image/webp";
  if (cleanPath.endsWith(".bmp")) return "image/bmp";
  if (cleanPath.endsWith(".svg")) return "image/svg+xml";
  if (cleanPath.endsWith(".avif")) return "image/avif";
  return "image/png";
}

export function threadItemToMessage(
  item: ThreadItem,
  timestamp = Date.now(),
): ParsedMessage | null {
  switch (item.type) {
    case "userMessage": {
      const texts: string[] = [];
      const images: ImageBlock[] = [];
      for (const input of item.content) {
        if (input.type === "text") {
          texts.push(input.text);
        } else if (input.type === "localImage") {
          images.push({
            mediaType: imageMediaTypeForPath(input.path),
            localPath: input.path,
          });
        }
      }
      return {
        uuid: item.id,
        role: "user",
        content: texts.join("\n"),
        timestamp,
        images: images.length > 0 ? images : undefined,
      };
    }

    case "agentMessage": {
      return {
        uuid: item.id,
        role: "assistant",
        content: item.text,
        timestamp,
        subtype: item.phase || undefined,
      };
    }

    case "reasoning": {
      const thinkingText =
        item.content.length > 0
          ? item.content.join("\n")
          : item.summary.join("\n");
      if (!thinkingText) return null;
      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        thinking: thinkingText,
      };
    }

    case "commandExecution": {
      const output = extractInlineImages(item.aggregatedOutput || "");
      const toolCalls: ToolCall[] = [
        {
          id: item.id,
          name: "commandExecution",
          input: { command: item.command, cwd: item.cwd },
        },
      ];
      const toolResults: ToolResult[] = [
        {
          toolUseId: item.id,
          content: output.text,
          isError: item.status === "failed",
        },
      ];
      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        toolCalls,
        toolResults,
        images:
          output.paths.length > 0
            ? output.paths.map((localPath) => ({
                mediaType: imageMediaTypeForPath(localPath),
                localPath,
                toolUseId: item.id,
              }))
            : undefined,
      };
    }

    case "fileChange": {
      const diffSummary = item.changes
        .map(
          (c) =>
            `${typeof c.kind === "string" ? c.kind : c.kind.type}: ${c.path}`,
        )
        .join("\n");
      const fullDiff = item.changes
        .map((c) => {
          const kind = typeof c.kind === "string" ? c.kind : c.kind.type;
          if (kind === "add" || kind === "delete") {
            const lines = c.diff ? c.diff.replace(/\n$/, "").split("\n") : [];
            const adding = kind === "add";
            return (
              `--- ${adding ? "/dev/null" : c.path}\n+++ ${adding ? c.path : "/dev/null"}\n` +
              `@@ -${adding ? "0,0" : `1,${lines.length}`} +${adding ? `1,${lines.length}` : "0,0"} @@\n` +
              lines.map((line) => `${adding ? "+" : "-"}${line}`).join("\n")
            );
          }
          return /^diff --git |^--- [^\n]*\n\+\+\+ /m.test(c.diff)
            ? c.diff
            : `--- ${c.path}\n+++ ${c.path}\n${c.diff}`;
        })
        .join("\n");
      const toolCalls: ToolCall[] = [
        {
          id: item.id,
          name: "fileChange",
          input: { changes: diffSummary },
        },
      ];
      const toolResults: ToolResult[] = [
        {
          toolUseId: item.id,
          content: fullDiff,
          isError: item.status === "failed" || item.status === "declined",
        },
      ];
      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        toolCalls,
        toolResults,
      };
    }

    case "mcpToolCall": {
      let args: Record<string, unknown> = {};
      if (
        item.arguments &&
        typeof item.arguments === "object" &&
        !Array.isArray(item.arguments)
      ) {
        args = item.arguments as Record<string, unknown>;
      } else if (item.arguments !== undefined) {
        args = { input: item.arguments };
      }

      const toolCalls: ToolCall[] = [
        {
          id: item.id,
          name: `${item.server}__${item.tool}`,
          input: args,
        },
      ];

      let resultContent = "";
      if (item.error) {
        resultContent = item.error.message;
      } else if (item.result?.content) {
        resultContent = JSON.stringify(item.result.content);
      }

      const toolResults: ToolResult[] = [
        {
          toolUseId: item.id,
          content: resultContent,
          isError: item.status === "failed" || !!item.error,
        },
      ];

      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        toolCalls,
        toolResults,
      };
    }

    case "dynamicToolCall": {
      let args: Record<string, unknown> = {};
      if (
        item.arguments &&
        typeof item.arguments === "object" &&
        !Array.isArray(item.arguments)
      ) {
        args = item.arguments as Record<string, unknown>;
      } else if (item.arguments !== undefined) {
        args = { input: item.arguments };
      }

      const toolCalls: ToolCall[] = [
        {
          id: item.id,
          name: item.tool,
          input: args,
        },
      ];
      // What the tool answered, once it has (the text parts of its output).
      const toolResults: ToolResult[] | undefined = item.contentItems
        ? [
            {
              toolUseId: item.id,
              content: item.contentItems
                .map((c) => c.text ?? "")
                .filter(Boolean)
                .join("\n"),
              isError: item.status === "failed" || item.success === false,
            },
          ]
        : undefined;

      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        toolCalls,
        ...(toolResults ? { toolResults } : {}),
      };
    }

    case "collabAgentToolCall": {
      const toolCalls: ToolCall[] = [
        {
          id: item.id,
          name: `collab:${item.tool}`,
          input: {
            sender: item.senderThreadId,
            receivers: item.receiverThreadIds,
            prompt: item.prompt || "",
          },
        },
      ];
      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        toolCalls,
      };
    }

    case "webSearch": {
      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        toolCalls: [
          {
            id: item.id,
            name: "webSearch",
            input: { query: item.query },
          },
        ],
      };
    }

    case "plan": {
      return {
        uuid: item.id,
        role: "assistant",
        content: item.text,
        timestamp,
        subtype: "plan",
      };
    }

    case "imageView": {
      return {
        uuid: item.id,
        role: "assistant",
        content: "",
        timestamp,
        images: [
          {
            mediaType: imageMediaTypeForPath(item.path),
            localPath: item.path,
          },
        ],
      };
    }

    case "imageGeneration": {
      return {
        uuid: item.id,
        role: "assistant",
        content: item.result,
        timestamp,
        subtype: "imageGeneration",
      };
    }

    case "contextCompaction":
      return null;

    default:
      return null;
  }
}

export function threadItemsToMessages(items: ThreadItem[]): ParsedMessage[] {
  let currentText = "";
  let currentThinking = "";
  let currentImages: ImageBlock[] = [];
  let lastUuid: string | undefined;

  const messages: ParsedMessage[] = [];
  const baseTimestamp = Date.now();
  let timestampOffset = 0;

  const nextTimestamp = () => baseTimestamp + timestampOffset++;

  const flushAssistant = () => {
    if (currentText || currentThinking || currentImages.length > 0) {
      messages.push({
        uuid: lastUuid,
        role: "assistant",
        content: currentText.trim(),
        timestamp: nextTimestamp(),
        thinking: currentThinking.trim() || undefined,
        images: currentImages.length > 0 ? [...currentImages] : undefined,
      });
      currentText = "";
      currentThinking = "";
      currentImages = [];
      lastUuid = undefined;
    }
  };

  for (const item of items) {
    if (item.type === "userMessage") {
      flushAssistant();
      continue;
    }

    if (item.type === "contextCompaction") continue;

    if (item.type === "agentMessage") {
      currentText += (currentText ? "\n" : "") + item.text;
      lastUuid = lastUuid || item.id;
      continue;
    }

    if (item.type === "reasoning") {
      const text =
        item.content.length > 0
          ? item.content.join("\n")
          : item.summary.join("\n");
      if (text) {
        currentThinking += (currentThinking ? "\n" : "") + text;
      }
      continue;
    }

    if (item.type === "plan") {
      currentText += (currentText ? "\n" : "") + item.text;
      lastUuid = lastUuid || item.id;
      continue;
    }

    if (item.type === "imageView") {
      currentImages.push({
        mediaType: imageMediaTypeForPath(item.path),
        localPath: item.path,
      });
      // Progress sync rebuilds the whole completed-item list after every item.
      // Without a stable uuid an image-only group is inserted again on every
      // rebuild instead of patching the same message.
      lastUuid = lastUuid || item.id;
      continue;
    }

    const converted = threadItemToMessage(item);
    if (converted) {
      flushAssistant();
      messages.push({
        ...converted,
        timestamp: nextTimestamp(),
      });
    }
  }

  flushAssistant();
  return messages;
}
