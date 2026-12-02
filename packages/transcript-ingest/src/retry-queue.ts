import {
  RetryQueue as GenericRetryQueue,
  type RetryOperation as GenericRetryOperation,
  type DroppedOperation as GenericDroppedOperation,
  type LogLevel,
  type ErrorClass,
  defaultClassifyError,
  parseRateLimitDelay,
} from "@platform/cli-kit/retryQueue";
import { AsyncResource } from "node:async_hooks";

export { parseRateLimitDelay };
export type { LogLevel };

export type RetryOperationType =
  | "createConversation"
  | "addPreparedMessages"
  | "updateSessionId";

export interface RetryOperation extends GenericRetryOperation<
  Record<string, unknown>
> {
  type: RetryOperationType;
}

export interface DroppedOperation extends GenericDroppedOperation<
  Record<string, unknown>
> {
  type: RetryOperationType;
  sessionId?: string;
  conversationId?: string;
}

export interface RetryQueueConfig {
  initialDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  concurrency?: number;
  persistPath?: string;
  droppedPath?: string;
  persistDebounceMs?: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onEnqueue?: () => void;
  refusesSession?: (error: string) => boolean;
}

const RETRY_BATCH_CHUNK = 25;
const RETRY_BATCH_MAX_BYTES = 900_000;

function chunkRetryMessages<T>(
  messages: T[],
  maxCount: number = RETRY_BATCH_CHUNK,
  maxBytes: number = RETRY_BATCH_MAX_BYTES,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const msg of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(msg));
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + bytes > maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(msg);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

const messageUuidOf = (msg: unknown): string | undefined =>
  msg && typeof msg === "object"
    ? (msg as { message_uuid?: string }).message_uuid
    : undefined;

const conversationIdOf = (op: {
  params: Record<string, unknown>;
}): string | null =>
  typeof op.params.conversationId === "string"
    ? op.params.conversationId
    : null;

const isAddMessagesFor = (
  op: RetryOperation,
  conversationId: string,
): boolean =>
  op.type === "addPreparedMessages" &&
  op.params.conversationId === conversationId;

export function isStaleConversationError(error: string): boolean {
  return (
    error.includes("Conversation not found") ||
    error.includes(
      "Unauthorized: can only add messages to your own conversations",
    )
  );
}

const LOAD_REFUSALS = [
  "ingest reservation capacity",
  "ingest transaction deadline",
  "TooManyConcurrentRequests",
  "ExpiredInQueue",
  "OptimisticConcurrencyControlFailure",
  "The operation timed out",
];

export function classifyRetryError(error: string): ErrorClass {
  const cls = defaultClassifyError(error);
  if (cls !== "retry") return cls;
  return LOAD_REFUSALS.some((refusal) => error.includes(refusal))
    ? "overload"
    : "retry";
}

function compactConversation(
  ops: RetryOperation[],
  conversationId: string,
  maxCount: number,
): { removeIds: string[]; replacements: RetryOperation[] } | null {
  if (ops.length <= 1) return null;

  const mergedMessages: unknown[] = [];
  const seen = new Set<string>();
  let attempts = 0;
  let createdAt = Date.now();
  let nextRetryAt = Date.now() + 1000;
  let lastError: string | undefined;

  for (const op of ops) {
    attempts = Math.max(attempts, op.attempts);
    createdAt = Math.min(createdAt, op.createdAt);
    nextRetryAt = Math.min(nextRetryAt, op.nextRetryAt);
    if (op.lastError) lastError = op.lastError;
    const msgs = Array.isArray(op.params.messages) ? op.params.messages : [];
    for (const msg of msgs) {
      const uuid = messageUuidOf(msg);
      if (uuid) {
        if (seen.has(uuid)) continue;
        seen.add(uuid);
      }
      mergedMessages.push(msg);
    }
  }

  const chunks = chunkRetryMessages(mergedMessages, maxCount);
  const replacements = chunks.map((chunk, i) => ({
    id: `addPreparedMessages-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-c${i}`,
    type: "addPreparedMessages" as const,
    params: { conversationId, messages: chunk },
    attempts,
    nextRetryAt,
    createdAt,
    lastError,
  }));
  return { removeIds: ops.map((op) => op.id), replacements };
}

function preparedRuns(
  ops: RetryOperation[],
  conversation: string,
  active: (id: string) => boolean = () => false,
) {
  const runs: RetryOperation[][] = [];
  let current: RetryOperation[] = [];
  for (const op of ops) {
    if (conversationIdOf(op) !== conversation) continue;
    if (isAddMessagesFor(op, conversation) && !active(op.id)) {
      current.push(op);
    } else if (current.length) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length) runs.push(current);
  return runs;
}

function healRestoredOperations(
  ops: RetryOperation[],
  log: (message: string, level?: LogLevel) => void,
): { ops: RetryOperation[]; changed: boolean } {
  let discarded = 0;
  let splitFrom = 0;
  let dedupedMsgs = 0;
  const kept: RetryOperation[] = [];
  const seenByConv = new Map<string, Set<string>>();

  for (const op of ops) {
    if (["addMessage", "addMessages"].includes(op.type)) {
      discarded++;
      continue;
    }
    if (
      op.type === "addPreparedMessages" &&
      Array.isArray(op.params?.messages)
    ) {
      const convId = conversationIdOf(op);
      if (convId) {
        let seen = seenByConv.get(convId);
        if (!seen) {
          seen = new Set();
          seenByConv.set(convId, seen);
        }
        const before = op.params.messages.length;
        const survivors = (op.params.messages as unknown[]).filter((m) => {
          const uuid = messageUuidOf(m);
          if (!uuid) return true;
          if (seen!.has(uuid)) return false;
          seen!.add(uuid);
          return true;
        });
        dedupedMsgs += before - survivors.length;
        if (survivors.length === 0) continue;
        op.params = { ...op.params, messages: survivors };
      }

      const chunks = chunkRetryMessages(op.params.messages as unknown[]);
      if (chunks.length > 1) {
        splitFrom++;
        for (let i = 0; i < chunks.length; i++) {
          kept.push({
            id: `${op.type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-c${i}`,
            type: op.type,
            params: { ...op.params, messages: chunks[i] },
            attempts: op.attempts ?? 0,
            nextRetryAt: Date.now() + 1000,
            createdAt: op.createdAt ?? Date.now(),
            lastError: op.lastError,
          });
        }
        continue;
      }
    }
    kept.push(op);
  }

  const preCompact = kept.length;
  let healed = kept;
  for (const convId of seenByConv.keys()) {
    for (const run of preparedRuns(healed, convId)) {
      const compacted = compactConversation(run, convId, RETRY_BATCH_CHUNK);
      if (!compacted) continue;
      const removed = new Set(compacted.removeIds);
      const index = healed.findIndex((op) => removed.has(op.id));
      healed = healed.filter((op) => !removed.has(op.id));
      healed.splice(index, 0, ...compacted.replacements);
    }
  }
  const compactedOps = preCompact - healed.length;

  const heals = [
    discarded > 0 ? `discarded ${discarded} legacy message operations` : "",
    splitFrom > 0 ? `split ${splitFrom} oversized` : "",
    dedupedMsgs > 0 ? `deduped ${dedupedMsgs} duplicate msgs` : "",
    compactedOps > 0 ? `compacted ${compactedOps} ops` : "",
  ]
    .filter(Boolean)
    .join(", ");
  if (heals) log(`Healed the persisted queue: ${heals}`);
  return { ops: healed, changed: heals.length > 0 };
}

type GenericQueue = GenericRetryQueue<Record<string, unknown>>;

const chunkLimitFor = (
  limits: Map<string, number>,
  conversationId: string | null,
): number =>
  (conversationId ? limits.get(conversationId) : undefined) ??
  RETRY_BATCH_CHUNK;

function compactQueuedConversation(
  queue: GenericQueue,
  conversationId: string,
  limits: Map<string, number>,
): void {
  for (const run of preparedRuns(
    queue.getPendingOperations() as RetryOperation[],
    conversationId,
    (id) => queue.isActive(id),
  )) {
    const compacted = compactConversation(
      run,
      conversationId,
      chunkLimitFor(limits, conversationId),
    );
    if (compacted)
      queue.replaceInPlace(compacted.removeIds, compacted.replacements);
  }
}

function splitTimedOutAddMessages(
  queue: GenericQueue,
  op: RetryOperation,
  limits: Map<string, number>,
  log: (message: string, level?: LogLevel) => void,
): boolean {
  if (op.type !== "addPreparedMessages") return false;
  const conversationId = conversationIdOf(op);
  const msgs = Array.isArray(op.params.messages) ? op.params.messages : [];
  if (!conversationId || msgs.length <= 1) return false;

  const mid = Math.ceil(msgs.length / 2);
  const nextLimit = Math.max(1, mid);
  if (nextLimit < chunkLimitFor(limits, conversationId))
    limits.set(conversationId, nextLimit);

  const halves = [msgs.slice(0, mid), msgs.slice(mid)].filter(
    (chunk) => chunk.length > 0,
  );
  queue.replaceInPlace(
    [op.id],
    halves.map((half, i) => ({
      id: `${op.type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-s${i}`,
      type: op.type,
      params: { ...op.params, messages: half },
      attempts: op.attempts,
      nextRetryAt: Date.now() + 1000,
      createdAt: op.createdAt,
      lastError: op.lastError,
    })),
  );
  compactQueuedConversation(queue, conversationId, limits);
  log(
    `Split timed-out addPreparedMessages retry for ${conversationId} from ${msgs.length} msgs into ${halves.map((h) => h.length).join("+")} (new limit ${chunkLimitFor(limits, conversationId)})`,
  );
  return true;
}

export class RetryQueue {
  private readonly queue: GenericQueue;
  private readonly startedAt = Date.now();
  private readonly conversationChunkLimits = new Map<string, number>();
  private readonly log: (message: string, level?: LogLevel) => void;

  constructor({ refusesSession, ...config }: RetryQueueConfig = {}) {
    const limits = this.conversationChunkLimits;
    const log = (this.log = config.onLog ?? (() => {}));
    let healedInPlace = false;

    this.queue = new GenericRetryQueue<Record<string, unknown>>({
      ...definedOnly(config),
      serialKey: (op) => {
        const convId = conversationIdOf(op);
        return convId ? `conv:${convId}` : null;
      },
      onRestore: (ops) => {
        const healed = healRestoredOperations(ops as RetryOperation[], log);
        healedInPlace = healed.changed;
        return healed.ops;
      },
      classifyError: classifyRetryError,
      onFailure: (op, error, queue) => {
        if (
          error.includes("timed out after") &&
          splitTimedOutAddMessages(queue, op as RetryOperation, limits, log)
        ) {
          return true;
        }
        if (isStaleConversationError(error)) {
          queue.drop(
            op,
            `DROPPED ${op.type}: stale conversation ${op.params.conversationId || "unknown"} (${error}). Will re-resolve on next sync.`,
            "warn",
          );
          return true;
        }
        if (refusesSession?.(error)) {
          queue.drop(
            op,
            `DROPPED ${op.type}: the server refuses session ${op.params.sessionId || "unknown"} (${error})`,
            "warn",
          );
          return true;
        }
        return false;
      },
      dropContext: (op) => `. Session: ${op.params.sessionId || "unknown"}`,
      droppedFields: (op) => ({
        sessionId: op.params.sessionId as string | undefined,
        conversationId: op.params.conversationId as string | undefined,
      }),
    });

    if (healedInPlace) this.queue.persistNow({ sync: true });
  }

  private pendingMessageUuids(conversationId: string): Set<string> {
    const uuids = new Set<string>();
    for (const op of this.getPendingOperations()) {
      if (!isAddMessagesFor(op, conversationId)) continue;
      const msgs = op.params.messages;
      if (!Array.isArray(msgs)) continue;
      for (const m of msgs) {
        const uuid = messageUuidOf(m);
        if (uuid) uuids.add(uuid);
      }
    }
    return uuids;
  }

  add(
    type: RetryOperationType,
    params: Record<string, unknown>,
    error?: string,
  ): string {
    if (type !== "addPreparedMessages")
      return this.queue.add(type, params, error);

    let msgs = (params as { messages?: unknown[] }).messages;
    const conversationId = (params as { conversationId?: string })
      .conversationId;

    if (Array.isArray(msgs) && typeof conversationId === "string") {
      const pending = this.pendingMessageUuids(conversationId);
      if (pending.size > 0) {
        const before = msgs.length;
        msgs = msgs.filter((m) => !pending.has(messageUuidOf(m) ?? ""));
        if (msgs.length === 0) {
          this.log(
            `Coalesced addPreparedMessages: all ${before} msgs already queued for ${conversationId}, skipping`,
          );
          return "";
        }
        if (msgs.length < before) {
          this.log(
            `Coalesced addPreparedMessages: dropped ${before - msgs.length}/${before} already-queued msgs for ${conversationId}`,
          );
        }
        params = { ...params, messages: msgs };
      }
    }

    const msgArr: unknown[] = Array.isArray(msgs) ? msgs : [];
    const chunks = Array.isArray(msgs)
      ? chunkRetryMessages(
          msgArr,
          chunkLimitFor(this.conversationChunkLimits, conversationId ?? null),
        )
      : [];

    if (chunks.length > 1) {
      const ids = chunks.map((chunk) =>
        this.queue.add(type, { ...params, messages: chunk }, error),
      );
      if (typeof conversationId === "string") {
        compactQueuedConversation(
          this.queue,
          conversationId,
          this.conversationChunkLimits,
        );
        this.queue.persistNow();
      }
      this.log(
        `Split oversized addPreparedMessages (${msgArr.length} msgs) into ${ids.length} retry chunks`,
      );
      return ids[0] ?? "";
    }

    const id = this.queue.add(type, params, error);
    if (typeof conversationId === "string") {
      compactQueuedConversation(
        this.queue,
        conversationId,
        this.conversationChunkLimits,
      );
      this.queue.persistNow();
    }
    return id;
  }

  setExecutor(executor: (op: RetryOperation) => Promise<boolean>): void {
    this.queue.setExecutor(
      AsyncResource.bind(executor) as (
        op: GenericRetryOperation<Record<string, unknown>>,
      ) => Promise<boolean>,
    );
  }

  start(): void {
    this.queue.start();
  }

  stop(): void {
    this.queue.stop();
  }

  clear(): void {
    this.queue.clear();
  }

  notifyConnectionRestored(): void {
    this.queue.notifyConnectionRestored();
  }

  persistNow(opts: { sync?: boolean } = {}): void {
    this.queue.persistNow(opts);
  }

  getQueueSize(): number {
    return this.queue.getQueueSize();
  }

  getPendingOperations(): RetryOperation[] {
    return this.queue.getPendingOperations() as RetryOperation[];
  }

  getDroppedOperationCount(): number {
    return this.queue.getDroppedOperationCount();
  }

  getDroppedOperations(): DroppedOperation[] {
    return this.queue.getDroppedOperations() as DroppedOperation[];
  }

  clearDroppedOperations(): void {
    this.queue.clearDroppedOperations();
  }

  waitForCompletion(timeoutMs: number = 10000): Promise<boolean> {
    return this.queue.waitForCompletion(timeoutMs);
  }

  hasPendingConversation(conversationId: string): boolean {
    return this.queue.hasPending(
      (op) => op.params.conversationId === conversationId,
    );
  }

  getLogicalQueueSize(): number {
    let count = 0;
    const pendingAddMessagesConversations = new Set<string>();
    for (const op of this.getPendingOperations()) {
      if (
        op.type === "addPreparedMessages" &&
        typeof op.params.conversationId === "string"
      ) {
        pendingAddMessagesConversations.add(op.params.conversationId);
        continue;
      }
      count++;
    }
    return count + pendingAddMessagesConversations.size;
  }

  getHealth(
    stalled: readonly {
      conversationId?: string;
      sessionId: string;
      pendingSince: number;
      lastSyncedAt?: number;
    }[] = [],
  ): {
    ops: number;
    pending: number;
    messages: number;
    conversations: number;
    oldestPendingMs: number;
    noProgressMs: number;
  } {
    const now = Date.now();
    const { lastSuccessAt } = this.queue.getHealth();
    let noProgressMs = now - (lastSuccessAt || this.startedAt);
    let oldestPendingMs = 0;
    let messages = 0;
    const conversations = new Set<string>();
    const addPreparedMessagesConversations = new Set<string>();
    let nonAddMessagesOps = 0;
    const ops = this.getPendingOperations();
    for (const op of ops) {
      const age = now - op.createdAt;
      if (age > oldestPendingMs) oldestPendingMs = age;
      const convId = conversationIdOf(op);
      if (convId) conversations.add(convId);
      if (
        op.type === "addPreparedMessages" &&
        Array.isArray(op.params.messages)
      ) {
        messages += op.params.messages.length;
        if (convId) addPreparedMessagesConversations.add(convId);
        else nonAddMessagesOps++;
      } else {
        nonAddMessagesOps++;
      }
    }
    for (const file of stalled) {
      const key = file.conversationId ?? `session:${file.sessionId}`;
      if (!conversations.has(key)) nonAddMessagesOps++;
      conversations.add(key);
      oldestPendingMs = Math.max(oldestPendingMs, now - file.pendingSince);
      noProgressMs = Math.max(
        noProgressMs,
        now - (file.lastSyncedAt ?? file.pendingSince),
      );
    }
    return {
      ops: ops.length,
      pending: addPreparedMessagesConversations.size + nonAddMessagesOps,
      messages,
      conversations: conversations.size,
      oldestPendingMs,
      noProgressMs: ops.length > 0 || stalled.length > 0 ? noProgressMs : 0,
    };
  }
}

export interface ShutdownFlushable {
  getQueueSize(): number;
  notifyConnectionRestored(): void;
  persistNow(opts?: { sync?: boolean }): void;
}

export async function flushRetryQueueForShutdown(
  queue: ShutdownFlushable,
  timeoutMs: number,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms)),
): Promise<number> {
  if (queue.getQueueSize() === 0) return 0;
  queue.notifyConnectionRestored();
  const pollMs = 100;
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    await sleep(pollMs);
    if (queue.getQueueSize() === 0) break;
  }
  const remaining = queue.getQueueSize();
  queue.persistNow({ sync: true });
  return remaining;
}
