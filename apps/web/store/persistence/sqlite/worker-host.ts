import { ScopeCommitFailure } from "../../scope-commit";
import type { SqliteWorkerPayloads } from "./protocol";
import { UnreadableCopy } from "./opfs-copy";
import type { Patch } from "mutative";
import { noteSnapshotSync } from "../../idb-collection-diff";
import { createSqliteCache } from "./cache-storage";
import {
  isOpfsMissingError,
  isQuotaError,
  isVersionMismatchError,
} from "./driver";
import {
  addressedChannelName,
  epochChannelName,
  epochId,
  type CacheEpoch,
  type ChannelEndpoint,
  type ChannelTransport,
  type SqliteErrorCode,
  type SqliteFlushBatchPayload,
  type SqliteWorkerAnnouncement,
  type SqliteWorkerOp,
  type SqliteWorkerRequest,
  type SqliteWorkerResponse,
} from "./protocol";
import { UnencodableValueError, type SqliteDriver } from "./schema";
import {
  INITIAL_WORKER_HOST_STATE,
  canWorkerHostServeQueued,
  isWorkerHostClosed,
  isWorkerHostReady,
  isWorkerHostStopping,
  transitionWorkerHost,
  workerHostFailure,
  type WorkerHostEvent,
  type WorkerHostState,
} from "./worker-host-machine";

export type OpenedWorkerDatabase = {
  driver: SqliteDriver;
  close(): Promise<void> | void;
  removeStorage?: () => Promise<void> | void;
};

export type SqliteWorkerHostDeps = {
  workerId: string;
  epoch: CacheEpoch;
  channelTransport: ChannelTransport;
  unpublished?: boolean;
  cleanupQuota?: (published: boolean) => Promise<void>;
  publishedEpochId?: string;
  openDatabase: (
    epoch: CacheEpoch,
    onWriteError: (error: unknown) => void,
  ) => Promise<OpenedWorkerDatabase>;
  postToOwner: (
    message: SqliteWorkerResponse | SqliteWorkerAnnouncement,
  ) => void;
};

export type SqliteWorkerHost = {
  start(): Promise<boolean>;
  handleOwnerMessage(message: unknown): Promise<void>;
  close(): Promise<void>;
};

const MAX_PEER_OUTBOXES = 16;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArrayRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const list of Object.values(value)) {
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string"))
      return false;
  }
  return true;
}

function isValidPatches(patches: unknown): boolean {
  if (!Array.isArray(patches)) return false;
  return patches.every(
    (item) =>
      isPlainObject(item) &&
      typeof item.op === "string" &&
      Array.isArray(item.path) &&
      item.path.every(
        (seg) => typeof seg === "string" || typeof seg === "number",
      ),
  );
}

function isValidFlushConversations(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (!isPlainObject(item) || typeof item.conversationId !== "string")
      return false;
    if (item.deleteFirst !== undefined && item.deleteFirst !== true)
      return false;
    if (item.messages !== undefined) {
      if (!isPlainObject(item.messages) || !Array.isArray(item.messages.rows))
        return false;
    }
    if (item.userMessages !== undefined && !Array.isArray(item.userMessages))
      return false;
    return true;
  });
}

const VALID_OPS = new Set<string>([
  "ping",
  "loadCache",
  "loadScopeRecords",
  "writeScopeCommit",
  "writePatches",
  "flushBatch",
  "loadConversationMessages",
  "writeConversationMessages",
  "writeConversationUserMessages",
  "deleteDocDetails",
  "readDocDetailRefs",
]);

function hasValidPatchEnvelope(payload: Record<string, unknown>): boolean {
  if (!isValidPatches(payload.patches) || !isPlainObject(payload.state))
    return false;
  if (
    payload.snapshotDrops !== undefined &&
    !isStringArrayRecord(payload.snapshotDrops)
  )
    return false;
  if (
    payload.evictions !== undefined &&
    !isStringArrayRecord(payload.evictions)
  )
    return false;
  return true;
}

function hasValidPayload(op: SqliteWorkerOp, payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  if (op === "ping" || op === "readDocDetailRefs" || op === "loadScopeRecords")
    return true;
  if (op === "writeScopeCommit") {
    const commit = payload.commit;
    return (
      isPlainObject(commit) &&
      typeof commit.scope === "string" &&
      ["page", "delta", "settle", "evicted", "revoked", "metadata"].includes(
        String(commit.mode),
      ) &&
      Array.isArray(commit.rows) &&
      commit.rows.every(
        (row) =>
          isPlainObject(row) &&
          typeof row.collection === "string" &&
          typeof row.id === "string" &&
          (row.row === null ||
            (isPlainObject(row.row) && row.row._id === row.id)),
      ) &&
      Array.isArray(payload.protectedRows) &&
      payload.protectedRows.every((key) => typeof key === "string")
    );
  }
  if (op === "loadCache") {
    if (
      payload.keys !== undefined &&
      (!Array.isArray(payload.keys) ||
        payload.keys.some((k) => typeof k !== "string"))
    )
      return false;
    if (payload.context !== undefined && !isPlainObject(payload.context))
      return false;
    return true;
  }
  if (op === "writePatches") return hasValidPatchEnvelope(payload);
  if (op === "flushBatch") {
    if (payload.patches !== undefined || payload.state !== undefined) {
      if (!hasValidPatchEnvelope(payload)) return false;
    }
    if (
      payload.conversations !== undefined &&
      !isValidFlushConversations(payload.conversations)
    )
      return false;
    return payload.patches !== undefined || payload.conversations !== undefined;
  }
  if (op === "loadConversationMessages") {
    return typeof payload.conversationId === "string";
  }
  if (
    op === "writeConversationMessages" ||
    op === "writeConversationUserMessages"
  ) {
    return (
      typeof payload.conversationId === "string" &&
      Array.isArray(payload.messages)
    );
  }
  if (op === "deleteDocDetails") {
    return (
      Array.isArray(payload.ids) &&
      payload.ids.every((id) => typeof id === "string")
    );
  }
  return false;
}

export function createSqliteWorkerHost(
  deps: SqliteWorkerHostDeps,
): SqliteWorkerHost {
  const { workerId, epoch, channelTransport, openDatabase, postToOwner } = deps;
  const publishedEpochId = deps.publishedEpochId ?? epochId(epoch);
  const currentEpochId = epochId(epoch);
  const baseChannel = epochChannelName(epoch);
  const ownChannelName = addressedChannelName(baseChannel, workerId);

  let sharedChannel: ChannelEndpoint | null = null;
  let ownChannel: ChannelEndpoint | null = null;
  const peerOutboxes = new Map<string, ChannelEndpoint>();

  let openedDb: OpenedWorkerDatabase | null = null;
  let cache: ReturnType<typeof createSqliteCache> | null = null;
  let state: WorkerHostState = INITIAL_WORKER_HOST_STATE;
  const dispatch = (event: WorkerHostEvent) => {
    state = transitionWorkerHost(state, event);
  };
  let pendingWriteError: unknown = null;
  let opQueue: Promise<void> = Promise.resolve();

  const outboxFor = (replyTo: string): ChannelEndpoint | null => {
    if (!channelTransport || isWorkerHostClosed(state)) return null;
    const existing = peerOutboxes.get(replyTo);
    if (existing) {
      peerOutboxes.delete(replyTo);
      peerOutboxes.set(replyTo, existing);
      return existing;
    }
    if (peerOutboxes.size >= MAX_PEER_OUTBOXES) {
      const oldest = peerOutboxes.keys().next().value;
      if (oldest !== undefined) {
        const oldEndpoint = peerOutboxes.get(oldest);
        peerOutboxes.delete(oldest);
        try {
          oldEndpoint?.close();
        } catch {}
      }
    }
    const endpoint = channelTransport.open(
      addressedChannelName(baseChannel, replyTo),
      () => {},
    );
    peerOutboxes.set(replyTo, endpoint);
    return endpoint;
  };

  const announce = (message: SqliteWorkerAnnouncement) => {
    try {
      postToOwner(message);
    } catch {}
    try {
      sharedChannel?.post(message);
    } catch {}
  };

  const reply = (
    source: "owner" | "peer",
    replyTo: string,
    message: SqliteWorkerResponse,
  ) => {
    try {
      if (source === "owner") {
        postToOwner(message);
        return;
      }
      outboxFor(replyTo)?.post(message);
    } catch {
      if (source === "peer") {
        const endpoint = peerOutboxes.get(replyTo);
        peerOutboxes.delete(replyTo);
        try {
          endpoint?.close();
        } catch {}
      }
    }
  };

  const reportQuota = () =>
    announce({
      type: "quota-exceeded",
      workerId,
      epochId: sharedChannel ? currentEpochId : publishedEpochId,
    });

  const failEpoch = (reason: string, code: SqliteErrorCode) => {
    if (workerHostFailure(state) !== null) return;
    dispatch({ type: "fail", reason });
    announce({
      type: "worker-epoch-failed",
      workerId,
      epochId: currentEpochId,
      epoch,
      reason,
      code,
    });
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = opQueue.then(task, task);
    opQueue = next.catch(() => {});
    return next;
  };

  const processRequest = async (
    raw: unknown,
    source: "owner" | "peer",
  ): Promise<void> => {
    if (!isPlainObject(raw) || raw.type !== "request") return;
    if (typeof raw.id !== "string" || typeof raw.replyTo !== "string") return;

    const id = raw.id;
    const replyTo = raw.replyTo;
    const respondOk = (result: unknown) =>
      reply(source, replyTo, {
        type: "response",
        id,
        workerId,
        epochId: currentEpochId,
        ok: true,
        result,
      });

    const respondErr = (code: SqliteErrorCode, error: string) =>
      reply(source, replyTo, {
        type: "response",
        id,
        workerId,
        epochId: currentEpochId,
        ok: false,
        error,
        code,
      });

    if (typeof raw.epochId !== "string" || typeof raw.op !== "string") {
      respondErr("internal", "Malformed request");
      return;
    }
    if (raw.principal !== null && typeof raw.principal !== "string") {
      respondErr("internal", "Malformed principal");
      return;
    }
    const req = raw as unknown as SqliteWorkerRequest;

    if (req.epochId !== currentEpochId) {
      respondErr("epoch-mismatch", "Epoch mismatch");
      return;
    }
    const failure = workerHostFailure(state);
    if (failure !== null) {
      respondErr("write-failed", failure);
      return;
    }
    if (
      !canWorkerHostServeQueued(state) ||
      isWorkerHostClosed(state) ||
      !cache ||
      !openedDb
    ) {
      respondErr("epoch-mismatch", "Worker is not ready");
      return;
    }
    if (!VALID_OPS.has(req.op)) {
      respondErr("internal", `Unknown op: ${String(req.op)}`);
      return;
    }
    if (!hasValidPayload(req.op, req.payload)) {
      respondErr("internal", "Invalid request payload");
      return;
    }
    if (req.op === "ping") {
      respondOk({ ok: true, workerId, epochId: currentEpochId });
      return;
    }
    if (req.principal === null || req.principal !== epoch.principal) {
      respondErr("owner-mismatch", "Principal mismatch");
      return;
    }

    const isRead =
      req.op === "loadCache" ||
      req.op === "loadScopeRecords" ||
      req.op === "loadConversationMessages" ||
      req.op === "readDocDetailRefs";
    try {
      if (req.op === "loadScopeRecords") {
        respondOk(await cache.loadScopeRecords(currentEpochId));
        return;
      }
      if (req.op === "loadCache") {
        const payload = req.payload as {
          keys?: readonly string[];
          context?: Record<string, unknown>;
          removedRowsWindow?: string;
        };
        const result = await cache.loadCache(payload.keys, {
          ...payload.context,
          removedRowsWindow: payload.removedRowsWindow,
        });
        respondOk(result);
        return;
      }
      if (req.op === "loadConversationMessages") {
        const payload = req.payload as { conversationId: string };
        const result = await cache.loadConversationMessages(
          payload.conversationId,
        );
        respondOk(result);
        return;
      }
      if (req.op === "readDocDetailRefs") {
        const result = (await cache.readCachedDocDetails?.()) ?? [];
        respondOk(result);
        return;
      }

      const storage = cache;
      const write = async () => {
        pendingWriteError = null;
        let writeResult: unknown = undefined;
        if (req.op === "writeScopeCommit") {
          const payload =
            req.payload as SqliteWorkerPayloads["writeScopeCommit"];
          writeResult = storage.writeScopeCommit(
            payload.commit,
            currentEpochId,
            new Set(payload.protectedRows),
            () =>
              req.epochId === currentEpochId &&
              canWorkerHostServeQueued(state) &&
              !isWorkerHostClosed(state),
          );
        } else if (req.op === "flushBatch") {
          const payload = req.payload as SqliteFlushBatchPayload;
          if (payload.snapshotDrops) {
            for (const [key, ids] of Object.entries(payload.snapshotDrops)) {
              if (ids.length) noteSnapshotSync(key, [], ids);
            }
          }
          storage.flushBatch(payload);
        } else if (req.op === "writePatches") {
          const payload = req.payload as {
            patches: Patch[];
            state: Record<string, unknown>;
            snapshotDrops?: Record<string, string[]>;
          };
          if (payload.snapshotDrops) {
            for (const [key, ids] of Object.entries(payload.snapshotDrops)) {
              if (ids.length) noteSnapshotSync(key, [], ids);
            }
          }
          await storage.writePatches(payload.patches, payload.state);
        } else if (req.op === "writeConversationMessages") {
          const payload = req.payload as {
            conversationId: string;
            messages: unknown[];
            pagination: unknown;
          };
          storage.writeConversationMessages(
            payload.conversationId,
            payload.messages,
            payload.pagination,
          );
        } else if (req.op === "writeConversationUserMessages") {
          const payload = req.payload as {
            conversationId: string;
            messages: unknown[];
          };
          storage.writeConversationUserMessages(
            payload.conversationId,
            payload.messages,
          );
        } else if (req.op === "deleteDocDetails") {
          const payload = req.payload as { ids: string[] };
          writeResult =
            (await storage.deleteInvalidatedDocDetails?.(
              payload.ids,
              () => true,
            )) ?? [];
        }

        if (pendingWriteError) throw pendingWriteError;
        return writeResult;
      };
      const writeResult = await write().catch(async (error: unknown) => {
        if (!isQuotaError(error) || !deps.cleanupQuota) throw error;
        await deps.cleanupQuota(Boolean(sharedChannel));
        return write();
      });
      respondOk(writeResult);
    } catch (error) {
      if (
        error instanceof ScopeCommitFailure &&
        error.reason === "delta_refused"
      ) {
        respondErr("scope-delta-refused", error.message);
        return;
      }
      if (!isRead) {
        if (isQuotaError(error)) {
          respondErr("quota-exceeded", String(error));
          reportQuota();
          return;
        }
        if (error instanceof UnencodableValueError) {
          respondErr("unencodable", String(error));
          return;
        }
        const reason = String(error);
        failEpoch(reason, "write-failed");
        respondErr("write-failed", reason);
        return;
      }
      respondErr("internal", String(error));
    }
  };

  const handleChannelMessage = (data: unknown) => {
    if (isWorkerHostStopping(state) || !data || typeof data !== "object")
      return;
    const msg = data as { type?: string; replyTo?: string; epochId?: string };
    if (msg.type === "discover") {
      if (
        !isWorkerHostReady(state) ||
        workerHostFailure(state) !== null ||
        msg.epochId !== currentEpochId ||
        typeof msg.replyTo !== "string"
      )
        return;
      try {
        outboxFor(msg.replyTo)?.post({
          type: "worker-ready",
          workerId,
          epochId: currentEpochId,
          epoch,
        } satisfies SqliteWorkerAnnouncement);
      } catch {}
      return;
    }
    if (msg.type === "request") {
      void enqueue(() => processRequest(data, "peer"));
    }
  };

  let resourcesClosed = false;
  const closeResources = async () => {
    if (resourcesClosed) return;
    resourcesClosed = true;
    dispatch({ type: "finish-close" });
    const channel = sharedChannel;
    sharedChannel = null;
    ownChannel?.close();
    ownChannel = null;
    for (const endpoint of peerOutboxes.values()) {
      try {
        endpoint.close();
      } catch {}
    }
    peerOutboxes.clear();
    if (openedDb) {
      const dbToClose = openedDb;
      openedDb = null;
      await dbToClose.close();
    }
    const message = {
      type: "worker-closing",
      workerId,
      epochId: currentEpochId,
    } as const;
    try {
      channel?.post(message);
    } finally {
      channel?.close();
      postToOwner(message);
    }
  };

  const connectChannels = () => {
    sharedChannel = channelTransport.open(baseChannel, handleChannelMessage);
    ownChannel = channelTransport.open(ownChannelName, handleChannelMessage);
  };
  const ready = () =>
    ({
      type: "worker-ready",
      workerId,
      epochId: currentEpochId,
      epoch,
    }) as const;

  return {
    async start() {
      if (isWorkerHostStopping(state)) return false;
      dispatch({ type: "begin-open" });
      try {
        if (!deps.unpublished) connectChannels();
        openedDb = await openDatabase(epoch, (error) => {
          pendingWriteError = error;
        });
      } catch (error) {
        if (isWorkerHostStopping(state)) return false;
        if (isQuotaError(error)) reportQuota();
        else if (isOpfsMissingError(error)) {
          announce({
            type: "worker-opfs-missing",
            workerId,
            epochId: currentEpochId,
            error: String(error),
          });
        } else {
          const code: SqliteErrorCode = isVersionMismatchError(error)
            ? "version-mismatch"
            : error instanceof UnreadableCopy
              ? "copy-unreadable"
              : "write-failed";
          failEpoch(String(error), code);
        }
        await this.close();
        return false;
      }
      if (isWorkerHostStopping(state)) {
        await openedDb.close();
        openedDb = null;
        return false;
      }
      try {
        cache = createSqliteCache(
          openedDb.driver,
          {
            current: () => epoch.principal,
            resolve: async () => epoch.principal,
            tokenState: () => (epoch.principal ? "named" : "absent"),
            epoch: () => epoch.accountEpoch,
          },
          "read-write",
          epoch.schemaVersion,
        );
      } catch (error) {
        const code: SqliteErrorCode = isVersionMismatchError(error)
          ? "version-mismatch"
          : "internal";
        failEpoch(String(error), code);
        await this.close();
        return false;
      }
      dispatch({ type: "open-ready" });
      announce(ready());
      return true;
    },
    async handleOwnerMessage(message: unknown) {
      if (!message || typeof message !== "object") return;
      const msg = message as { type?: string };
      if (
        msg.type === "publish" &&
        isWorkerHostReady(state) &&
        deps.unpublished &&
        !sharedChannel
      ) {
        connectChannels();
        announce(ready());
      }
      if (msg.type === "request" && isWorkerHostReady(state)) {
        await enqueue(() => processRequest(message, "owner"));
      }
    },
    async close() {
      if (state.kind === "ready") {
        dispatch({ type: "begin-drain" });
      } else if (state.kind === "uninitialized" || state.kind === "opening") {
        dispatch({ type: "finish-close" });
      }
      await enqueue(closeResources);
    },
  };
}
