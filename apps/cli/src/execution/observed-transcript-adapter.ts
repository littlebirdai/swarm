import { createHash } from "node:crypto";
import { watch as watchPath, type FSWatcher } from "node:fs";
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
  extractMessages,
  parseCodexSessionFile,
  parseSessionLine,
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
  "cancelled",
  "error",
  "aborted",
]);
const claudeInterruptMarker = "[Request interrupted by user";
const watchRetryMillis = 1000;

const missing = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

export function nodeTranscriptReader(
  retryMillis = watchRetryMillis,
): TranscriptReader {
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
      let identity: { dev: number; ino: number };
      try {
        const info = await file.stat();
        signal.throwIfAborted();
        identity = { dev: info.dev, ino: info.ino };
      } catch (error) {
        await file.close().catch(() => {});
        throw error;
      }
      return {
        identity,
        async stat(signal) {
          signal.throwIfAborted();
          const info = await file.stat();
          return { size: info.size, modified: info.mtimeMs };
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
      let watcher: FSWatcher | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      const schedule = () => {
        if (closed || retry) return;
        retry = setTimeout(() => {
          retry = undefined;
          try {
            if (establish()) onChange();
          } catch {
            schedule();
          }
        }, retryMillis);
        retry.unref?.();
      };
      const establish = () => {
        try {
          const current = watchPath(dirname(path), (_event, changed) => {
            if (changed === null || changed.toString() === name) onChange();
          });
          current.on("error", () => {
            current.close();
            if (watcher === current) watcher = undefined;
            schedule();
          });
          watcher = current;
          return true;
        } catch (error) {
          if (!missing(error)) throw error;
          schedule();
          return false;
        }
      };
      establish();
      return {
        close() {
          closed = true;
          if (retry) clearTimeout(retry);
          watcher?.close();
          watcher = undefined;
        },
      };
    },
  };
}

function digest(message: ParsedMessage) {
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

const tokens = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER)
    : 0;

export interface ProjectedLine {
  readonly offset?: number;
  readonly queued?: boolean;
}

export function transcriptProjector(
  agent: LocalAgentClientId,
  openTurn: string | null = null,
) {
  const provesTurns = turnProving.has(agent);
  const occurrences = new Map<string, number>();
  let turn = provesTurns ? openTurn : null;

  function messageId(
    message: ParsedMessage,
    index: number,
    line: ProjectedLine,
  ) {
    if (message.uuid) return message.uuid;
    const hash = digest(message);
    if (line.offset !== undefined) return `${line.offset}.${index}.${hash}`;
    const seen = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, seen);
    return `${hash}.${seen}`;
  }

  return (
    messages: readonly ParsedMessage[],
    line: ProjectedLine = {},
  ): TranscriptEntry[] => {
    const entries: TranscriptEntry[] = [];
    const end = (reason: string) => {
      if (turn === null) return;
      entries.push({
        id: `turn.ended:${turn}`,
        turn,
        payload: { kind: "turn.ended", body: { reason } },
      });
      turn = null;
    };
    const results = (message: ParsedMessage, id: string) => {
      for (const [index, result] of (message.toolResults ?? []).entries()) {
        const callId = result.toolUseId || `${id}:result:${index}`;
        entries.push({
          id: `tool.result:${callId}`,
          turn,
          payload: {
            kind: "tool.result",
            body: {
              call_id: callId,
              output: { inline: result.content },
              is_error: result.isError === true,
            },
          },
        });
      }
    };
    for (const [index, message] of messages.entries()) {
      if (message.role === "system") continue;
      const id = messageId(message, index, line);
      if (
        agent === "claude" &&
        message.role === "user" &&
        message.content.startsWith(claudeInterruptMarker)
      ) {
        if (provesTurns) end("interrupted");
        continue;
      }
      const prompt =
        message.role === "user" &&
        message.content.trim().length > 0 &&
        !message.toolResults?.length;
      if (provesTurns && prompt && !line.queued && turn !== id) {
        if (agent === "claude") end("interrupted");
        if (turn === null) {
          turn = id;
          entries.push({
            id: `turn.started:${id}`,
            turn,
            payload: { kind: "turn.started", body: {} },
          });
        }
      }
      if (message.role === "user") {
        results(message, id);
        if (prompt)
          entries.push({
            id: `message.user:${id}`,
            turn,
            payload: {
              kind: "message.user",
              body: { text: message.content, authors: [] },
            },
          });
        continue;
      }
      if (message.content.trim().length > 0)
        entries.push({
          id: `message.assistant:${id}`,
          turn,
          payload: {
            kind: "message.assistant",
            body: { message_id: id, text: message.content },
          },
        });
      for (const [index, call] of (message.toolCalls ?? []).entries()) {
        const callId = call.id || `${id}:call:${index}`;
        entries.push({
          id: `tool.call:${callId}`,
          turn,
          payload: {
            kind: "tool.call",
            body: {
              call_id: callId,
              name: call.name || "unknown",
              input: call.input as EdgeJson,
            },
          },
        });
      }
      results(message, id);
      if (message.usage && message.model && message.stopReason)
        entries.push({
          id: `usage:${message.apiMessageId ?? id}`,
          turn,
          payload: {
            kind: "usage",
            body: {
              input_tokens: tokens(message.usage.input_tokens),
              output_tokens: tokens(message.usage.output_tokens),
              cache_read_tokens: tokens(message.usage.cache_read_input_tokens),
              cache_write_tokens: tokens(
                message.usage.cache_creation_input_tokens,
              ),
              model: message.model,
            },
          },
        });
      if (
        provesTurns &&
        message.stopReason &&
        turnEndingStops.has(message.stopReason)
      )
        end(message.stopReason);
    }
    return entries;
  };
}

function opencodeCompleted(text: string) {
  const completed = new Set<string>();
  try {
    const document = JSON.parse(text) as {
      messages?: { info?: { id?: string; time?: { completed?: number } } }[];
    };
    for (const message of document.messages ?? [])
      if (message.info?.id && message.info.time?.completed)
        completed.add(message.info.id);
  } catch {
    return completed;
  }
  return completed;
}

export function settledMessages(
  agent: LocalAgentClientId,
  text: string,
  messages: readonly ParsedMessage[],
): readonly ParsedMessage[] {
  if (agent === "opencode") {
    const completed = opencodeCompleted(text);
    const open = messages.findIndex(
      (message) =>
        message.role === "assistant" &&
        (!message.uuid || !completed.has(message.uuid)),
    );
    return open === -1 ? messages : messages.slice(0, open);
  }
  if (agent === "grok") {
    const last = messages.at(-1);
    return last?.role === "assistant" &&
      !last.stopReason &&
      !last.toolResults?.length
      ? messages.slice(0, -1)
      : messages;
  }
  return messages;
}

export function transcriptDecoder(
  agent: LocalAgentClientId,
  openTurn: string | null = null,
): TranscriptDecoder {
  const provesTurns = turnProving.has(agent);
  if (lineFramed.has(agent)) {
    let project = transcriptProjector(agent, openTurn);
    let codexState: { model?: string } = {};
    return {
      framing: "lines",
      provesTurns,
      decode(line, { offset }) {
        if (line.trim().length === 0) return [];
        if (agent === "codex")
          return project(parseCodexSessionFile(line, codexState), { offset });
        const entry = parseSessionLine(line, { quiet: true });
        if (!entry) return [];
        return project(extractMessages([entry]), {
          offset,
          queued: entry.type === "attachment",
        });
      },
      reset() {
        project = transcriptProjector(agent, null);
        codexState = {};
      },
    };
  }
  return {
    framing: "document",
    provesTurns,
    decode: (text) =>
      transcriptProjector(agent)(
        settledMessages(agent, text, parseTranscriptFor(agent, text)),
      ),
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
