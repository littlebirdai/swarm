import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  createTranscriptBatchWriter,
  type PendingTranscriptRow,
  type TranscriptSyncLike,
} from "../src/batch-writer";
import { RetryQueue } from "../src/retry-queue";

type Message = { uuid?: string; role: string; content: string };
type Row = PendingTranscriptRow & { role: string; content: string };

class AuthExpired extends Error {}

function fixture(sync: Partial<TranscriptSyncLike<unknown>> = {}) {
  const logs: string[] = [];
  const retries = new Set<string>();
  const woken: string[] = [];
  const saved: Array<Record<string, string>> = [];
  const calls: Array<{ conversationId: string; messages: unknown[] }> = [];
  const service: TranscriptSyncLike<unknown> = {
    prepareForSync: async (_id, messages) => messages,
    addPreparedMessages: async (params) => {
      calls.push(params);
    },
    addMessages: async (params, hooks) => {
      hooks?.beforeBatch?.();
      calls.push(params);
      hooks?.onBatchAccepted?.(params.messages.map((_, i) => i));
    },
    offloadWireImages: async () => false,
    createConversation: async () => "created",
    updateSessionId: async () => undefined,
    ...sync,
  };
  const writer = createTranscriptBatchWriter<
    Message,
    Row,
    TranscriptSyncLike<unknown>
  >({
    pendingRows: 4,
    log: (message) => logs.push(message),
    checkDeadline: () => {},
    serialize: (_key, run) => run(),
    ingestRecord: () => undefined,
    retainedWeight: async () => 100,
    toPendingRow: (message, filePath, fileSize) => ({
      ...message,
      filePath,
      fileSize,
    }),
    mapForSync: (message) => message,
    stat: async () => null,
    isAuthExpiredError: (error) => error instanceof AuthExpired,
    handleAuthFailure: () => true,
    resetAuthFailureCount: () => {},
    saveConversationCache: (cache) => saved.push({ ...cache }),
    cachedSessionFor: (cache, conversationId) =>
      Object.keys(cache).find((key) => cache[key] === conversationId),
    onConversationCreated: () => {},
    markRetry: (sessionId) => retries.add(sessionId),
    clearRetry: (sessionId) => retries.delete(sessionId),
    noteFailure: () => {},
    assertAuthority: () => {},
    wake: (source) => woken.push(source.sessionId),
    defer: () => {},
  });
  const queue = new RetryQueue({});
  return { writer, service, queue, logs, retries, woken, saved, calls };
}

const message = (uuid: string): Message => ({
  uuid,
  role: "assistant",
  content: uuid,
});

it.effect("a failed batch is queued for retry with its prepared messages", () =>
  Effect.gen(function* () {
    const { writer, service, queue } = fixture({
      addPreparedMessages: async () => {
        throw new Error("network down");
      },
    });
    const outcome = yield* Effect.promise(() =>
      writer.syncBatch([message("m1")], "conv", service, queue),
    );
    expect(outcome).toEqual({
      authExpired: false,
      conversationNotFound: false,
      accepted: false,
      retryFromSource: false,
    });
    expect(queue.hasPendingConversation("conv")).toBe(true);
    queue.clear();
  }),
);

it.effect(
  "a conversation with a retry backlog buffers new messages behind it",
  () =>
    Effect.gen(function* () {
      const { writer, service, queue, calls } = fixture();
      queue.add("addPreparedMessages", {
        conversationId: "conv",
        messages: [{ message_uuid: "old" }],
      });
      yield* Effect.promise(() =>
        writer.syncBatch([message("m2")], "conv", service, queue),
      );
      expect(calls).toEqual([]);
      expect(queue.getHealth().messages).toBe(2);
      queue.clear();
    }),
);

it.effect("an expired login reports authExpired and queues nothing", () =>
  Effect.gen(function* () {
    const { writer, service, queue } = fixture({
      addPreparedMessages: async () => {
        throw new AuthExpired("expired");
      },
    });
    const outcome = yield* Effect.promise(() =>
      writer.syncBatch([message("m1")], "conv", service, queue),
    );
    expect(outcome.authExpired).toBe(true);
    expect(queue.getQueueSize()).toBe(0);
  }),
);

it.effect("flushing pending rows sends them once and retires them", () =>
  Effect.gen(function* () {
    const { writer, service, calls } = fixture();
    const pending: Record<string, Row[]> = {};
    yield* Effect.promise(() =>
      writer.retainPending(
        pending,
        "s1",
        [message("a"), message("b")],
        "/f",
        9,
      ),
    );
    expect(pending.s1?.length).toBe(2);
    const done = yield* Effect.promise(() =>
      writer.flushPending(pending, "s1", "conv", { s1: "conv" }, service),
    );
    expect(done).toBe(true);
    expect(pending.s1).toBeUndefined();
    expect(calls.length).toBe(1);
  }),
);

it.effect(
  "a stale conversation drops the cached mapping and keeps the rows",
  () =>
    Effect.gen(function* () {
      const { writer, service, saved, retries } = fixture({
        addMessages: async () => {
          throw new Error("Conversation not found");
        },
      });
      const pending: Record<string, Row[]> = {};
      const cache: Record<string, string> = { s1: "conv" };
      yield* Effect.promise(() =>
        writer.retainPending(pending, "s1", [message("a")], "/f", 9),
      );
      const done = yield* Effect.promise(() =>
        writer.flushPending(pending, "s1", "conv", cache, service),
      );
      expect(done).toBe(false);
      expect(cache).toEqual({});
      expect(saved).toEqual([{}]);
      expect(pending.s1?.length).toBe(1);
      expect(retries.has("s1")).toBe(true);
    }),
);

it.effect("retaining more rows than the pending window refuses the pass", () =>
  Effect.gen(function* () {
    const { writer, logs } = fixture();
    const pending: Record<string, Row[]> = {};
    yield* Effect.promise(() =>
      writer.retainPending(
        pending,
        "s1",
        ["a", "b", "c", "d", "e"].map(message),
        "/f",
        9,
      ),
    );
    expect(pending.s1).toBeUndefined();
    expect(logs.some((line) => line.includes("pending count capacity"))).toBe(
      true,
    );
  }),
);

it.effect(
  "a superseded session rebind is discarded without a server call",
  () =>
    Effect.gen(function* () {
      let rebinds = 0;
      const { writer, service, queue } = fixture({
        updateSessionId: async () => {
          rebinds++;
        },
      });
      let updates = 0;
      const done = yield* Effect.promise(() =>
        writer.executeRetryOperation(
          {
            id: "op",
            type: "updateSessionId",
            params: { conversationId: "conv", sessionId: "old" },
            attempts: 0,
            nextRetryAt: 0,
            createdAt: 0,
          },
          {
            syncService: service,
            conversationCache: { fresh: "conv" },
            pendingMessages: {},
            retryQueue: queue,
            updateState: () => updates++,
          },
        ),
      );
      expect(done).toBe(true);
      expect(rebinds).toBe(0);
      expect(updates).toBe(1);
    }),
);
