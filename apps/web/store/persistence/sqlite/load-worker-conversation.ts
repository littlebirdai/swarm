import type { CacheStorage, CachedConversation } from "../storage";
import type { EpochRequests } from "./epoch-requests";
import { computeLatestTimestamp } from "./memory-fallback";
import type { CacheEpoch } from "./protocol";
import type { WorkerConnection } from "./worker-connection";
import type { SqliteWorkerClientDeps } from "./worker-client-deps";
import type { WriteBuffer } from "./write-buffer";

export async function loadWorkerConversation(
  conversationId: string,
  deps: {
    auth: Pick<SqliteWorkerClientDeps["auth"], "resolve" | "epoch">;
    buffer: Pick<WriteBuffer, "current">;
    connection: Pick<WorkerConnection, "ensureActiveEpoch">;
    memory: Pick<CacheStorage, "loadConversationMessages">;
    requests: EpochRequests;
    inactive(): boolean;
    inMemory(): boolean;
    stillCurrent(authEpoch: number, principal: string | null): boolean;
    handleWorkerError(epoch: CacheEpoch, error: unknown): void;
  },
): Promise<CachedConversation | null> {
  const {
    auth,
    buffer,
    connection,
    memory,
    requests,
    inactive,
    inMemory,
    stillCurrent,
    handleWorkerError,
  } = deps;
  if (inactive()) return null;
  const principal = await auth.resolve();
  const authEpoch = auth.epoch();
  if (!stillCurrent(authEpoch, principal)) return null;
  if (inMemory()) {
    const result = await memory.loadConversationMessages(conversationId);
    return stillCurrent(authEpoch, principal) ? result : null;
  }
  if (principal === null) {
    await connection.ensureActiveEpoch();
    return null;
  }
  const buffered = buffer.current(principal)?.conversations.get(conversationId);
  if (buffered?.messages || buffered?.deleteAtAuthEpoch === authEpoch) {
    if (!buffered.messages && !buffered.userMessages) return null;
    const messages = buffered.messages?.rows ?? [];
    return {
      messages: [...messages],
      pagination: buffered.messages?.pagination,
      latestTimestamp: computeLatestTimestamp(messages),
      userMessages: buffered.userMessages
        ? [...buffered.userMessages]
        : undefined,
    } satisfies CachedConversation;
  }
  const epoch = await connection.ensureActiveEpoch();
  if (!epoch && inMemory()) {
    const result = await memory.loadConversationMessages(conversationId);
    return stillCurrent(authEpoch, principal) ? result : null;
  }
  if (!epoch) return null;
  try {
    const result = await requests.send(
      epoch,
      principal,
      "loadConversationMessages",
      { conversationId },
    );
    if (!stillCurrent(authEpoch, principal)) return null;
    if (buffered?.userMessages) {
      return {
        messages: result?.messages ?? [],
        pagination: result?.pagination,
        latestTimestamp: result?.latestTimestamp ?? 0,
        userMessages: [...buffered.userMessages],
      };
    }
    return result;
  } catch (error) {
    if (inMemory()) {
      const result = await memory.loadConversationMessages(conversationId);
      return stillCurrent(authEpoch, principal) ? result : null;
    }
    handleWorkerError(epoch, error);
    return null;
  }
}
