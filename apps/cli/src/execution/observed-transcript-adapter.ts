import { createHash } from "node:crypto";
import { watch as watchPath } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { EdgeJson } from "@codecast/edge-contract";
import type { LocalAgentClientId } from "@codecast/agent-clients/agentClients";
import {
  createProviderAdapter,
  type ProviderAdapterClient,
  type TranscriptDecoder,
  type TranscriptEntry,
  type TranscriptObservation,
  type TranscriptReader,
} from "@codecast/provider-adapter";
import {
  parseCodexSessionFile,
  parseSessionFile,
  parseTranscriptFor,
  type ParsedMessage,
} from "../parser.js";

const lineFramed = new Set<LocalAgentClientId>(["claude", "codex"]);
const turnProving = new Set<LocalAgentClientId>(["claude", "pi", "grok"]);
const turnEndingStops = new Set([
  "end_turn",
  "stop_sequence",
  "max_tokens",
  "refusal",
  "stop",
  "length",
]);

const missing = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

export function nodeTranscriptReader(): TranscriptReader {
  return {
    async identify(path) {
      try {
        const info = await stat(path);
        return { dev: info.dev, ino: info.ino };
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    },
    async open(path, signal) {
      signal.throwIfAborted();
      let file: Awaited<ReturnType<typeof open>>;
      try {
        file = await open(path, "r");
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      const info = await file.stat();
      return {
        identity: { dev: info.dev, ino: info.ino },
        async size(signal) {
          signal.throwIfAborted();
          return (await file.stat()).size;
        },
        async read(position, length, signal) {
          signal.throwIfAborted();
          const buffer = Buffer.alloc(length);
          let filled = 0;
          while (filled < length) {
            const { bytesRead } = await file.read(
              buffer,
              filled,
              length - filled,
              position + filled,
            );
            if (bytesRead === 0) break;
            filled += bytesRead;
            signal.throwIfAborted();
          }
          return buffer.subarray(0, filled);
        },
        close: () => file.close(),
      };
    },
    watch(path, onChange) {
      const name = basename(path);
      try {
        const watcher = watchPath(dirname(path), (_event, changed) => {
          if (changed === null || changed.toString() === name) onChange();
        });
        watcher.on("error", () => watcher.close());
        return { close: () => watcher.close() };
      } catch (error) {
        if (missing(error)) return { close() {} };
        throw error;
      }
    },
  };
}

function fingerprint(message: ParsedMessage) {
  return createHash("sha256")
    .update(message.role)
    .update("\0")
    .update(message.content)
    .update("\0")
    .update(
      (message.toolCalls ?? []).map((call) => call.id).join(",") +
        "|" +
        (message.toolResults ?? []).map((result) => result.toolUseId).join(","),
    )
    .digest("hex")
    .slice(0, 24);
}

export function transcriptProjector(
  agent: LocalAgentClientId,
  openTurn: string | null = null,
) {
  const provesTurns = turnProving.has(agent);
  const occurrences = new Map<string, number>();
  let turn = provesTurns ? openTurn : null;

  function messageId(message: ParsedMessage) {
    if (message.uuid) return message.uuid;
    const digest = fingerprint(message);
    const seen = (occurrences.get(digest) ?? 0) + 1;
    occurrences.set(digest, seen);
    return `${digest}.${seen}`;
  }

  return (messages: readonly ParsedMessage[]): TranscriptEntry[] => {
    const entries: TranscriptEntry[] = [];
    for (const message of messages) {
      const id = messageId(message);
      if (message.role === "system") continue;
      const prompt =
        message.role === "user" &&
        message.content.trim().length > 0 &&
        !message.toolResults?.length;
      if (provesTurns && prompt && turn === null) {
        turn = id;
        entries.push({
          id: `turn.started:${id}`,
          turn,
          payload: { kind: "turn.started", body: {} },
        });
      }
      for (const result of message.toolResults ?? [])
        entries.push({
          id: `tool.result:${result.toolUseId}`,
          turn,
          payload: {
            kind: "tool.result",
            body: {
              call_id: result.toolUseId,
              output: { inline: result.content },
              is_error: result.isError === true,
            },
          },
        });
      if (prompt)
        entries.push({
          id: `message.user:${id}`,
          turn,
          payload: {
            kind: "message.user",
            body: { text: message.content, authors: [] },
          },
        });
      if (message.role !== "assistant") continue;
      if (message.content.trim().length > 0)
        entries.push({
          id: `message.assistant:${id}`,
          turn,
          payload: {
            kind: "message.assistant",
            body: { message_id: id, text: message.content },
          },
        });
      for (const call of message.toolCalls ?? [])
        entries.push({
          id: `tool.call:${call.id}`,
          turn,
          payload: {
            kind: "tool.call",
            body: {
              call_id: call.id,
              name: call.name,
              input: call.input as EdgeJson,
            },
          },
        });
      if (message.usage && message.model)
        entries.push({
          id: `usage:${message.apiMessageId ?? id}`,
          turn,
          payload: {
            kind: "usage",
            body: {
              input_tokens: message.usage.input_tokens,
              output_tokens: message.usage.output_tokens,
              cache_read_tokens: message.usage.cache_read_input_tokens ?? 0,
              cache_write_tokens:
                message.usage.cache_creation_input_tokens ?? 0,
              model: message.model,
            },
          },
        });
      if (
        provesTurns &&
        turn !== null &&
        message.stopReason &&
        turnEndingStops.has(message.stopReason)
      ) {
        entries.push({
          id: `turn.ended:${turn}`,
          turn,
          payload: { kind: "turn.ended", body: { reason: message.stopReason } },
        });
        turn = null;
      }
    }
    return entries;
  };
}

export function transcriptDecoder(
  agent: LocalAgentClientId,
  openTurn: string | null = null,
): TranscriptDecoder {
  if (lineFramed.has(agent)) {
    const project = transcriptProjector(agent, openTurn);
    const codexState: { model?: string } = {};
    return {
      framing: "lines",
      decode: (line) =>
        line.trim().length === 0
          ? []
          : project(
              agent === "codex"
                ? parseCodexSessionFile(line, codexState)
                : parseSessionFile(line),
            ),
    };
  }
  return {
    framing: "document",
    decode: (text) =>
      transcriptProjector(agent)(parseTranscriptFor(agent, text)),
  };
}

export function observedTranscript(
  agent: LocalAgentClientId,
  options: Pick<TranscriptObservation, "paste" | "pollMillis"> & {
    readonly reader?: TranscriptReader;
  } = {},
): TranscriptObservation {
  return {
    reader: options.reader ?? nodeTranscriptReader(),
    decoder: (_spec, { turn }) => transcriptDecoder(agent, turn),
    ...(options.paste && { paste: options.paste }),
    ...(options.pollMillis !== undefined && {
      pollMillis: options.pollMillis,
    }),
  };
}

export function observedTranscriptAdapter(input: {
  readonly agent: LocalAgentClientId;
  readonly version: string;
  readonly transcript?: Parameters<typeof observedTranscript>[1];
}): ProviderAdapterClient {
  return createProviderAdapter({
    provider: { agent: input.agent, version: input.version },
    retainRaw: () => {},
    transcript: observedTranscript(input.agent, input.transcript),
  });
}
