import type { AuthPrincipalTracker } from "@platform/auth/web";
import type { CacheStorage } from "../storage";
import type { EpochRequests } from "./epoch-requests";
import type { MemoryCacheStorage } from "./memory-fallback";
import { loadWorkerConversation } from "./load-worker-conversation";
import type { CacheEpoch } from "./protocol";
import type { WorkerConnection } from "./worker-connection";
import type { createWriteBuffer } from "./write-buffer";

type Transcripts = Pick<
  CacheStorage,
  | "deleteConversationMessages"
  | "loadConversationMessages"
  | "writeConversationMessages"
  | "writeConversationUserMessages"
>;

export function workerTranscripts(ports: {
  auth: Pick<AuthPrincipalTracker, "current" | "resolve" | "epoch">;
  buffer: ReturnType<typeof createWriteBuffer>;
  connection: Pick<WorkerConnection, "ensureActiveEpoch">;
  requests: EpochRequests;
  memory: MemoryCacheStorage;
  inactive(): boolean;
  inMemory(): boolean;
  hydrating(): boolean;
  stillCurrent(epoch: number, principal: string | null): boolean;
  scheduleFlush(): void;
  flush(): Promise<void>;
  handleWorkerError(epoch: CacheEpoch, error: unknown): void;
}): Transcripts {
  const {
    auth,
    buffer,
    memory,
    inactive,
    inMemory,
    hydrating,
    scheduleFlush,
    flush,
  } = ports;
  return {
    async deleteConversationMessages(ids) {
      const principal = auth.current();
      if (inactive() || !principal || !ids.length) return;
      if (inMemory()) return memory.deleteConversationMessages(ids);
      buffer.deleteConversationMessages(principal, ids, auth.epoch());
      scheduleFlush();
      await flush();
    },
    loadConversationMessages: (id) => loadWorkerConversation(id, ports),
    writeConversationMessages(conversationId, messages, pagination) {
      if (inactive() || hydrating()) return;
      const principal = auth.current();
      if (principal === null) return;
      if (inMemory()) {
        memory.writeConversationMessages(conversationId, messages, pagination);
        return;
      }
      const batch = buffer.ensure(principal);
      const prev = batch.conversations.get(conversationId);
      batch.conversations.set(conversationId, {
        ...prev,
        messages: { rows: messages, pagination },
      });
      scheduleFlush();
    },
    writeConversationUserMessages(conversationId, messages) {
      if (inactive() || hydrating()) return;
      const principal = auth.current();
      if (principal === null) return;
      if (inMemory()) {
        memory.writeConversationUserMessages(conversationId, messages);
        return;
      }
      const batch = buffer.ensure(principal);
      const prev = batch.conversations.get(conversationId);
      batch.conversations.set(conversationId, {
        ...prev,
        userMessages: messages,
      });
      scheduleFlush();
    },
  };
}
