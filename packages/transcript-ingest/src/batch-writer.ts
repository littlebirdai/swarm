import {
  TranscriptCustodyLedger,
  type CustodyEntry,
  type CustodyFileStat,
} from "./custody-ledger";
import {
  isStaleConversationError,
  type RetryOperation,
  type RetryQueue,
} from "./retry-queue";

export const TRANSCRIPT_PENDING_BYTES = 2 * 1024 * 1024;
export const TRANSCRIPT_PENDING_GLOBAL_BYTES = 32 * 1024 * 1024;
export const TRANSCRIPT_PENDING_GLOBAL_ROWS = 8192;

export type TranscriptIngestRecord = {
  key: string;
  signature: string;
  identity: string;
  client: string;
  file: string;
  weight: number;
  sourceSize: number;
};

export type TranscriptMessageLike = { uuid?: string; role: string };

export type PendingTranscriptRow = {
  uuid?: string;
  filePath: string;
  fileSize: number;
  ingestKey?: string;
  ingestSignature?: string;
  ingestIdentity?: string;
  ingestClient?: string;
};

export type ConversationCacheLike = Record<string, string>;

export type TranscriptBatchOutcome = {
  authExpired: boolean;
  conversationNotFound: boolean;
  accepted: boolean;
  retryFromSource: boolean;
};

type BatchHooks = {
  onBatchAccepted?: (inputIndexes: readonly number[]) => void;
  beforeBatch?: () => void;
};

export interface TranscriptSyncLike<Prepared> {
  prepareForSync(
    conversationId: string,
    messages: unknown[],
  ): Promise<Prepared[]>;
  addPreparedMessages(
    params: {
      conversationId: string;
      messages: Prepared[];
      reconcileRemoteExisting?: boolean;
    },
    hooks?: BatchHooks,
  ): Promise<unknown>;
  addMessages(
    params: { conversationId: string; messages: unknown[] },
    hooks?: BatchHooks,
  ): Promise<unknown>;
  offloadWireImages(messages: Prepared[]): Promise<boolean>;
  createConversation(params: { sessionId: string }): Promise<string>;
  updateSessionId(
    conversationId: string,
    sessionId: string,
    projectPath?: string,
    gitRoot?: string,
    gitRemoteUrl?: string,
    notARepo?: boolean,
  ): Promise<unknown>;
}

export type TranscriptWriterHost<
  Message extends TranscriptMessageLike,
  Row extends PendingTranscriptRow,
  Sync extends TranscriptSyncLike<unknown>,
> = {
  pendingRows: number;
  log(message: string, level?: "warn"): void;
  checkDeadline(): void;
  serialize<T>(key: string, run: () => Promise<T>): Promise<T>;
  ingestRecord(message: object): TranscriptIngestRecord | undefined;
  retainedWeight(message: object): Promise<number>;
  toPendingRow(
    message: Message,
    filePath: string,
    fileSize: number,
    record: TranscriptIngestRecord | undefined,
  ): Row;
  mapForSync(message: Message): unknown;
  stat(file: string): Promise<CustodyFileStat | null>;
  isAuthExpiredError(error: unknown): boolean;
  handleAuthFailure(): boolean;
  resetAuthFailureCount(): void;
  saveConversationCache(cache: ConversationCacheLike): void;
  cachedSessionFor(
    cache: ConversationCacheLike,
    conversationId: string,
  ): string | undefined;
  onConversationCreated(
    sessionId: string,
    conversationId: string,
    cache: ConversationCacheLike,
    sync: Sync,
  ): void;
  markRetry(sessionId: string): void;
  clearRetry(sessionId: string): void;
  noteFailure(sessionId: string, reason: string): void;
  assertAuthority(
    sessionId: string,
    conversationId: string | undefined,
    cache: ConversationCacheLike,
    keys?: readonly string[],
  ): void;
  wake(source: { client: string; file: string; sessionId: string }): void;
  defer(file: string, sessionId: string): void;
};

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export type TranscriptBatchWriter<
  Message extends TranscriptMessageLike,
  Row extends PendingTranscriptRow,
  Sync extends TranscriptSyncLike<unknown>,
> = ReturnType<typeof createTranscriptBatchWriter<Message, Row, Sync>>;

export function createTranscriptBatchWriter<
  Message extends TranscriptMessageLike,
  Row extends PendingTranscriptRow,
  Sync extends TranscriptSyncLike<unknown>,
>(host: TranscriptWriterHost<Message, Row, Sync>) {
  type Pending = Record<string, Row[]>;
  const retainedWeights = new WeakMap<object, number>();
  const versions = new WeakMap<Pending, object>();
  type Totals = { bytes: number; count: number };
  type Ledger = { global: Totals; sessions: Map<string, Totals> };
  const ledgers = new WeakMap<Pending, Ledger>();
  let capacityLogAt = 0;

  const capacityRefused = (sessionId: string, kind: string): void => {
    host.markRetry(sessionId);
    host.noteFailure(sessionId, `${kind} capacity refused`);
    if (Date.now() - capacityLogAt < 5000) return;
    capacityLogAt = Date.now();
    const { receipts, reserved, bytes } = custody.stats();
    host.log(
      `Transcript ${sessionId} ${kind} capacity; source remains unread; receipts=${receipts} reserved=${reserved} bytes=${bytes}`,
    );
  };

  const custody = new TranscriptCustodyLedger(capacityRefused, host.stat);

  const pendingKey = (row: Row) =>
    row.uuid ? `uuid:${row.uuid}` : row.ingestKey;

  const publish = (pending: Pending, sessionId: string, rows: Row[]) => {
    const ledger = ledgers.get(pending);
    if (ledger) {
      const before = ledger.sessions.get(sessionId);
      if (before) {
        ledger.global.bytes -= before.bytes;
        ledger.global.count -= before.count;
        ledger.sessions.delete(sessionId);
      }
      if (rows.some((row) => !retainedWeights.has(row)))
        ledgers.delete(pending);
      else if (rows.length) {
        let bytes = 0;
        for (const row of rows) bytes += retainedWeights.get(row) ?? 0;
        ledger.sessions.set(sessionId, { bytes, count: rows.length });
        ledger.global.bytes += bytes;
        ledger.global.count += rows.length;
      }
    }
    if (rows.length) pending[sessionId] = rows;
    else delete pending[sessionId];
    versions.set(pending, {});
  };

  const retire = (
    pending: Pending,
    sessionId: string,
    accepted: ReadonlySet<Row>,
  ): void => {
    const current = pending[sessionId];
    if (!current) return;
    const remaining = current.filter((row) => !accepted.has(row));
    if (remaining.length !== current.length)
      publish(pending, sessionId, remaining);
  };

  const weightOf = async (row: object) => {
    const known = retainedWeights.get(row);
    if (known !== undefined) return known;
    const weight = await host.retainedWeight(row);
    retainedWeights.set(row, weight);
    return weight;
  };

  async function ledgerFor(pending: Pending): Promise<Ledger> {
    const known = ledgers.get(pending);
    if (known) return known;
    const version = versions.get(pending);
    const ledger: Ledger = {
      global: { bytes: 0, count: 0 },
      sessions: new Map(),
    };
    let checked = 0;
    for (const [sessionId, rows] of Object.entries(pending)) {
      let bytes = 0;
      for (const row of rows) {
        bytes += await weightOf(row);
        if (++checked % 128 === 0) {
          await yieldToLoop();
          host.checkDeadline();
        }
      }
      ledger.sessions.set(sessionId, { bytes, count: rows.length });
      ledger.global.bytes += bytes;
      ledger.global.count += rows.length;
    }
    const installed = ledgers.get(pending);
    if (installed) return installed;
    if (versions.get(pending) === version) ledgers.set(pending, ledger);
    return ledger;
  }

  async function retainPendingTranscript(
    pending: Pending,
    sessionId: string,
    messages: Message[],
    filePath: string,
    fileSize: number,
  ): Promise<void> {
    host.markRetry(sessionId);
    const version = versions.get(pending);
    const original = pending[sessionId];
    const snapshot = [...(original ?? [])];
    const candidate = [...snapshot];
    const indexes = new Map<string, number>();
    for (let i = 0; i < candidate.length; i++) {
      const key = pendingKey(candidate[i]!);
      if (key) indexes.set(key, i);
    }
    for (const message of messages) {
      const record = host.ingestRecord(message);
      const weight = record
        ? record.weight + 2 * (record.key.length + filePath.length) + 1024
        : (await host.retainedWeight(message)) + 2 * filePath.length + 1024;
      if (weight > TRANSCRIPT_PENDING_BYTES) {
        capacityRefused(sessionId, "pending row");
        return;
      }
      const row = host.toPendingRow(message, filePath, fileSize, record);
      retainedWeights.set(row, weight);
      const key = pendingKey(row);
      const index = key ? indexes.get(key) : undefined;
      if (index === undefined) {
        if (candidate.length >= host.pendingRows) {
          capacityRefused(sessionId, "pending count");
          return;
        }
        if (key) indexes.set(key, candidate.length);
        candidate.push(row);
      } else candidate[index] = row;
    }
    let ownerBytes = 0;
    const generations = new Set<string>();
    for (const row of candidate) {
      ownerBytes += await weightOf(row);
      generations.add(JSON.stringify([row.filePath, row.ingestIdentity]));
    }
    if (ownerBytes > TRANSCRIPT_PENDING_BYTES || generations.size > 2) {
      capacityRefused(sessionId, "pending owner");
      return;
    }
    const ledger = await ledgerFor(pending);
    const own = ledger.sessions.get(sessionId);
    const globalBytes = ledger.global.bytes - (own?.bytes ?? 0);
    const globalCount = ledger.global.count - (own?.count ?? 0);
    if (
      globalBytes + ownerBytes > TRANSCRIPT_PENDING_GLOBAL_BYTES ||
      globalCount + candidate.length > TRANSCRIPT_PENDING_GLOBAL_ROWS
    ) {
      capacityRefused(sessionId, "pending global");
      return;
    }
    if (versions.get(pending) !== version) {
      capacityRefused(sessionId, "pending publication changed");
      return;
    }
    if (
      pending[sessionId] !== original ||
      (original &&
        (original.length !== snapshot.length ||
          snapshot.some((row, i) => original[i] !== row)))
    )
      return;
    publish(pending, sessionId, candidate);
  }

  async function flushBatch(
    rows: Row[],
    conversationId: string,
    sync: Sync,
    onAccepted?: () => void,
    onBatchAccepted?: (inputIndexes: readonly number[]) => void,
    beforeBatch?: () => void,
  ): Promise<"accepted" | "stale" | "auth" | "unresolved"> {
    const messages = [];
    for (let i = 0; i < rows.length; i++) {
      const {
        filePath: _filePath,
        fileSize: _fileSize,
        ingestKey: _ingestKey,
        ingestSignature: _ingestSignature,
        ingestIdentity: _ingestIdentity,
        ingestClient: _ingestClient,
        uuid,
        ...message
      } = rows[i]!;
      messages.push({ ...message, messageUuid: uuid });
      if (i % 128 === 127) await yieldToLoop();
    }
    try {
      await sync.addMessages(
        { conversationId, messages },
        onBatchAccepted || beforeBatch
          ? { onBatchAccepted, beforeBatch }
          : undefined,
      );
      onAccepted?.();
      return "accepted";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isStaleConversationError(message)) return "stale";
      if (host.isAuthExpiredError(error)) return "auth";
      host.log(`Batch pending flush unresolved: ${message}`);
      return "unresolved";
    }
  }

  async function flushPending(
    pending: Pending,
    sessionId: string,
    conversationId: string,
    cache: ConversationCacheLike,
    sync: Sync,
  ): Promise<boolean> {
    if (cache[sessionId] !== conversationId) {
      host.markRetry(sessionId);
      return false;
    }
    host.checkDeadline();
    const snapshot = (pending[sessionId] ?? []).slice(0, host.pendingRows);
    if (!snapshot.length) return true;
    const unsent = snapshot.filter(
      (row) =>
        !row.ingestKey ||
        !row.ingestSignature ||
        !custody.has(conversationId, row.ingestKey, row.ingestSignature),
    );
    const entries: Array<CustodyEntry | undefined> = [];
    for (const row of unsent) {
      if (row.ingestKey && row.ingestSignature && row.ingestIdentity)
        entries.push({
          key: row.ingestKey,
          signature: row.ingestSignature,
          file: row.filePath,
          identity: row.ingestIdentity,
          size: 0,
        });
      else if (!row.uuid) {
        capacityRefused(sessionId, "unproven pending receipt");
        return false;
      } else entries.push(undefined);
    }
    const reservation = custody.reserve(sessionId, conversationId, entries);
    if (!reservation) return false;
    const accept = (inputIndexes?: readonly number[]) => {
      reservation.accept(inputIndexes);
      const accepted = new Set(
        inputIndexes ? inputIndexes.map((index) => unsent[index]!) : unsent,
      );
      retire(pending, sessionId, accepted);
      for (const row of accepted)
        if (row.ingestClient)
          host.wake({
            client: row.ingestClient,
            file: row.filePath,
            sessionId,
          });
    };
    try {
      retire(
        pending,
        sessionId,
        new Set(snapshot.filter((row) => !unsent.includes(row))),
      );
      const outcome = unsent.length
        ? await flushBatch(unsent, conversationId, sync, accept, accept, () =>
            host.assertAuthority(sessionId, conversationId, cache),
          )
        : "accepted";
      if (outcome !== "accepted") {
        if (outcome !== "auth") host.markRetry(sessionId);
        else for (const row of unsent) host.defer(row.filePath, sessionId);
        if (outcome === "stale" && cache[sessionId] === conversationId) {
          delete cache[sessionId];
          host.saveConversationCache(cache);
        }
        return false;
      }
      for (const row of snapshot)
        if (row.ingestClient)
          host.wake({
            client: row.ingestClient,
            file: row.filePath,
            sessionId,
          });
      if (cache[sessionId] !== conversationId) {
        host.markRetry(sessionId);
        return false;
      }
      host.checkDeadline();
      retire(pending, sessionId, new Set(snapshot));
      const remaining = pending[sessionId] ?? [];
      if (remaining.length) host.markRetry(sessionId);
      return !remaining.length;
    } finally {
      reservation.release();
    }
  }

  async function syncBatch(
    messages: Message[],
    conversationId: string,
    sync: Sync,
    queue: RetryQueue,
    enqueueOnFailure = true,
    onAccepted?: () => void,
    onBatchAccepted?: (inputIndexes: readonly number[]) => void,
    beforeBatch?: () => void,
  ): Promise<TranscriptBatchOutcome> {
    const unresolved = (
      fields: Partial<TranscriptBatchOutcome>,
    ): TranscriptBatchOutcome => ({
      authExpired: false,
      conversationNotFound: false,
      accepted: false,
      retryFromSource: false,
      ...fields,
    });
    let dispatchRefused = false;
    const guard = beforeBatch
      ? () => {
          try {
            beforeBatch();
          } catch (error) {
            dispatchRefused = true;
            throw error;
          }
        }
      : undefined;
    let prepared: unknown[];
    try {
      prepared = await sync.prepareForSync(
        conversationId,
        messages.map((message) => host.mapForSync(message)),
      );
    } catch (error) {
      host.log(
        `Batch preparation failed (${messages.length} msgs): ${String(error)}`,
      );
      return unresolved({
        authExpired: host.isAuthExpiredError(error),
        retryFromSource: true,
      });
    }
    guard?.();
    if (queue.hasPendingConversation(conversationId)) {
      host.log(
        `Conversation ${conversationId.slice(0, 12)} already has retry backlog; buffering ${messages.length} new msgs into retry queue`,
      );
      if (enqueueOnFailure)
        queue.add(
          "addPreparedMessages",
          { conversationId, messages: prepared },
          "conversation backlog already queued",
        );
      return unresolved({});
    }
    try {
      await sync.addPreparedMessages(
        { conversationId, messages: prepared },
        onBatchAccepted || guard
          ? { onBatchAccepted, beforeBatch: guard }
          : undefined,
      );
      onAccepted?.();
      host.resetAuthFailureCount();
      return unresolved({ accepted: true });
    } catch (error) {
      if (dispatchRefused) throw error;
      if (host.isAuthExpiredError(error) && host.handleAuthFailure())
        return unresolved({ authExpired: true });
      const message = error instanceof Error ? error.message : String(error);
      if (isStaleConversationError(message))
        return unresolved({ conversationNotFound: true });
      host.log(
        `Batch sync failed (${messages.length} msgs), queueing for retry: ${message}`,
      );
      if (enqueueOnFailure)
        queue.add(
          "addPreparedMessages",
          { conversationId, messages: prepared },
          message,
        );
      return unresolved({});
    }
  }

  async function syncMessages(
    messages: Message[],
    conversationId: string,
    sync: Sync,
    queue: RetryQueue,
    pending: Pending,
    sessionId: string,
    cache: ConversationCacheLike,
    authorityKeys: readonly string[] = [sessionId],
  ) {
    const unresolved = {
      authExpired: false,
      conversationNotFound: false,
      accepted: false,
    };
    if (authorityKeys.some((key) => cache[key] !== conversationId)) {
      host.markRetry(sessionId);
      return unresolved;
    }
    host.checkDeadline();
    if (!(await flushPending(pending, sessionId, conversationId, cache, sync)))
      return unresolved;
    const remaining: Message[] = [];
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      const record = host.ingestRecord(message);
      if (!record || !custody.has(conversationId, record.key, record.signature))
        remaining.push(message);
      if (i % 128 === 127) {
        await yieldToLoop();
        host.checkDeadline();
      }
    }
    for (
      let offset = 0;
      offset < remaining.length;
      offset += host.pendingRows
    ) {
      host.assertAuthority(sessionId, conversationId, cache, authorityKeys);
      const batch = remaining.slice(offset, offset + host.pendingRows);
      const entries: Array<CustodyEntry | undefined> = [];
      for (const message of batch) {
        if (message.uuid) {
          entries.push(undefined);
          continue;
        }
        const record = host.ingestRecord(message);
        if (!record) {
          capacityRefused(sessionId, "unproven direct receipt");
          return unresolved;
        }
        entries.push({
          key: record.key,
          signature: record.signature,
          file: record.file,
          identity: record.identity,
          size: record.sourceSize,
        });
      }
      const reservation = custody.reserve(sessionId, conversationId, entries);
      if (!reservation) return unresolved;
      try {
        const result = await syncBatch(
          batch,
          conversationId,
          sync,
          queue,
          batch.every((message) => !!message.uuid),
          reservation.accept,
          reservation.accept,
          () =>
            host.assertAuthority(
              sessionId,
              conversationId,
              cache,
              authorityKeys,
            ),
        );
        if (authorityKeys.some((key) => cache[key] !== conversationId)) {
          host.markRetry(sessionId);
          return { ...result, accepted: false, conversationNotFound: false };
        }
        host.checkDeadline();
        if (!result.accepted) {
          if (!result.authExpired) host.markRetry(sessionId);
          else
            for (const message of batch) {
              const record = host.ingestRecord(message);
              if (record) host.defer(record.file, sessionId);
            }
          return result;
        }
      } finally {
        reservation.release();
      }
    }
    host.assertAuthority(sessionId, conversationId, cache, authorityKeys);
    return { authExpired: false, conversationNotFound: false, accepted: true };
  }

  async function retryCreateConversation(
    params: { sessionId: string },
    cache: ConversationCacheLike,
    pending: Pending,
    sync: Sync,
    updateState: () => void,
  ): Promise<boolean> {
    return host.serialize(`ingest-session:${params.sessionId}`, async () => {
      const before = cache[params.sessionId];
      const created = await sync.createConversation(params);
      host.checkDeadline();
      const current = cache[params.sessionId];
      const conversationId = current !== before && current ? current : created;
      cache[params.sessionId] = conversationId;
      host.saveConversationCache(cache);
      host.log(
        `Retry: Created conversation ${conversationId} for session ${params.sessionId}`,
      );
      host.onConversationCreated(params.sessionId, conversationId, cache, sync);
      try {
        if (
          !(await flushPending(
            pending,
            params.sessionId,
            conversationId,
            cache,
            sync,
          ))
        )
          return false;
      } finally {
        host.clearRetry(params.sessionId);
      }
      updateState();
      return true;
    });
  }

  async function executeRetryOperation(
    op: RetryOperation,
    deps: {
      syncService: Sync;
      conversationCache: ConversationCacheLike;
      pendingMessages: Pending;
      retryQueue: Pick<RetryQueue, "persistNow">;
      updateState: () => void;
    },
  ): Promise<boolean> {
    if (op.type === "createConversation")
      return retryCreateConversation(
        op.params as { sessionId: string },
        deps.conversationCache,
        deps.pendingMessages,
        deps.syncService,
        deps.updateState,
      );
    if (op.type === "updateSessionId") {
      const params = op.params as {
        conversationId: string;
        sessionId: string;
        projectPath?: string;
        gitRoot?: string;
        gitRemoteUrl?: string;
        notARepo?: boolean;
      };
      const preferred = host.cachedSessionFor(
        deps.conversationCache,
        params.conversationId,
      );
      if (preferred !== params.sessionId) {
        host.log(
          `Retry: updateSessionId superseded for ${params.conversationId.slice(0, 12)} (queued ${params.sessionId.slice(0, 8)}, live ${preferred ? preferred.slice(0, 8) : "none"})`,
        );
        deps.updateState();
        return true;
      }
      await deps.syncService.updateSessionId(
        params.conversationId,
        params.sessionId,
        params.projectPath,
        params.gitRoot,
        params.gitRemoteUrl,
        params.notARepo,
      );
      host.log(
        `Retry: Rebound session ${params.sessionId.slice(0, 8)} -> conversation ${params.conversationId.slice(0, 12)}`,
      );
      deps.updateState();
      return true;
    }
    if (op.type === "addPreparedMessages") {
      const params = op.params as {
        conversationId: string;
        messages: unknown[];
      };
      if (await deps.syncService.offloadWireImages(params.messages))
        deps.retryQueue.persistNow();
      await deps.syncService.addPreparedMessages({
        ...params,
        reconcileRemoteExisting: true,
      });
      deps.updateState();
      host.log(
        `Retry: Batch synced ${params.messages.length} messages for ${params.conversationId.slice(0, 12)}`,
      );
      return true;
    }
    return false;
  }

  function queueConversation(
    queue: RetryQueue,
    params: Record<string, unknown>,
    error: string,
  ): string {
    const existing = queue
      .getPendingOperations()
      .find(
        (op) =>
          op.type === "createConversation" &&
          op.params.sessionId === params.sessionId,
      );
    return existing?.id ?? queue.add("createConversation", params, error);
  }

  return {
    custody,
    retainedWeights,
    capacityRefused,
    publishPending: publish,
    retirePending: retire,
    retainPending: retainPendingTranscript,
    flushPendingBatch: flushBatch,
    flushPending,
    syncBatch,
    syncMessages,
    retryCreateConversation,
    executeRetryOperation,
    queueConversation,
    prune: (file?: string, missingSession?: string) =>
      custody.prune(file, missingSession),
    retireConsumed: (sessionId: string, consumed: ReadonlySet<string>) =>
      custody.retireConsumed(sessionId, consumed),
  };
}
