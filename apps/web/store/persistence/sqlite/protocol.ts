import type {
  ScopeCommitResult,
  ScopeDiskCommit,
  ScopeRecords,
} from "../../scope-commit";
import type { Patch } from "mutative";
import type { CachedConversation } from "../storage";

export const SQLITE_WORKER_TIMEOUT_MS = 2500;
export const SQLITE_LOCK_PREFIX = "codecast-sqlite-lock";
export const SQLITE_CHANNEL_PREFIX = "codecast-sqlite-channel";
export const SQLITE_EPOCH_STORAGE_KEY = "codecast:sqlite-cache-epoch:v1";
export const SQLITE_OPFS_DIR_PREFIX = "codecast-sqlite-";
export const SQLITE_DB_FILENAME = "/cache.sqlite3";

export type CachedDocDetailRef = {
  _id: string;
  workspace?: string;
  cachedAt?: number | null;
};

export type CacheEpoch = {
  schemaVersion: number;
  accountEpoch: number;
  generation: number;
  principal: string | null;
  copyLineage: number;
  updatedAt: number;
};

export function epochId(
  epoch: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
): string {
  return `v${epoch.schemaVersion}-a${epoch.accountEpoch}-g${epoch.generation}`;
}

export function epochDirectory(
  epoch: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
): string {
  return `/${SQLITE_OPFS_DIR_PREFIX}${epochId(epoch)}`;
}

const EPOCH_DIR_PATTERN = /^codecast-sqlite-v(\d+)-a(\d+)-g(\d+)$/;

export function parseEpochDirectoryName(
  name: string,
): Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation"> | null {
  const clean = name.replace(/^\/+/, "");
  const match = EPOCH_DIR_PATTERN.exec(clean);
  if (!match) return null;
  const schemaVersion = Number(match[1]);
  const accountEpoch = Number(match[2]);
  const generation = Number(match[3]);
  if (
    !Number.isSafeInteger(schemaVersion) ||
    !Number.isSafeInteger(accountEpoch) ||
    !Number.isSafeInteger(generation)
  )
    return null;
  return { schemaVersion, accountEpoch, generation };
}

export function compareEpochOrder(
  a: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
  b: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
): number {
  if (a.schemaVersion !== b.schemaVersion)
    return a.schemaVersion - b.schemaVersion;
  if (a.accountEpoch !== b.accountEpoch) return a.accountEpoch - b.accountEpoch;
  return a.generation - b.generation;
}

export function epochVfsName(
  epoch: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
): string {
  return `opfs-sahpool-${epochId(epoch)}`;
}

export function epochLockName(
  epoch: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
): string {
  return `${SQLITE_LOCK_PREFIX}:v${epoch.schemaVersion}:a${epoch.accountEpoch}:g${epoch.generation}`;
}

export function epochChannelName(
  epoch: Pick<CacheEpoch, "schemaVersion" | "accountEpoch" | "generation">,
): string {
  return `${SQLITE_CHANNEL_PREFIX}:v${epoch.schemaVersion}:a${epoch.accountEpoch}:g${epoch.generation}`;
}

export function addressedChannelName(
  baseChannel: string,
  targetId: string,
): string {
  return `${baseChannel}:to:${targetId}`;
}

export function sameEpoch(
  a: CacheEpoch | null | undefined,
  b: CacheEpoch | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.schemaVersion === b.schemaVersion &&
    a.accountEpoch === b.accountEpoch &&
    a.generation === b.generation &&
    a.principal === b.principal &&
    a.copyLineage === b.copyLineage
  );
}

export function parseCacheEpoch(raw: string | null): CacheEpoch | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CacheEpoch> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.schemaVersion !== "number" ||
      typeof parsed.accountEpoch !== "number" ||
      typeof parsed.generation !== "number" ||
      typeof parsed.copyLineage !== "number" ||
      ![
        parsed.schemaVersion,
        parsed.accountEpoch,
        parsed.generation,
        parsed.copyLineage,
      ].every((n) => Number.isSafeInteger(n) && n > 0) ||
      parsed.copyLineage > parsed.generation ||
      !(typeof parsed.principal === "string" || parsed.principal === null)
    )
      return null;
    return {
      schemaVersion: parsed.schemaVersion,
      accountEpoch: parsed.accountEpoch,
      generation: parsed.generation,
      principal: parsed.principal,
      copyLineage: parsed.copyLineage,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export type EpochStore = {
  read(): CacheEpoch | null;
  write(epoch: CacheEpoch): boolean | void;
  subscribe?(listener: (epoch: CacheEpoch | null) => void): () => void;
};

export type ChannelEndpoint = {
  post(data: unknown): void;
  close(): void;
};

export type ChannelTransport = {
  open(
    channelName: string,
    onMessage: (data: unknown) => void,
  ): ChannelEndpoint;
};

export type LockAdapter = {
  request(
    name: string,
    signal: AbortSignal,
    onAcquired: () => Promise<void> | void,
    mode?: "exclusive" | "shared",
  ): Promise<void>;
};

export type WorkerHandle = {
  postMessage(message: unknown): void;
  terminate(): void;
};

export type WorkerSpawner = (
  epoch: CacheEpoch,
  onMessage: (data: unknown) => void,
  onError: (message: string) => void,
) => WorkerHandle;

export type SqliteErrorCode =
  | "scope-delta-refused"
  | "epoch-mismatch"
  | "owner-mismatch"
  | "write-failed"
  | "unencodable"
  | "quota-exceeded"
  | "opfs-missing"
  | "copy-unreadable"
  | "version-mismatch"
  | "internal";

export type SqliteWritePatchPayload = {
  patches: Patch[];
  state: Record<string, unknown>;
  snapshotDrops?: Record<string, string[]>;
  evictions?: Record<string, string[]>;
};

export type SqliteFlushConversation = {
  conversationId: string;
  deleteFirst?: true;
  messages?: { rows: unknown[]; pagination: unknown };
  userMessages?: unknown[];
};

export type SqliteFlushBatchPayload = {
  removedRowsWindow?: string;
  authorizedDeletes?: Record<string, string[]>;
  patches?: Patch[];
  state?: Record<string, unknown>;
  snapshotDrops?: Record<string, string[]>;
  evictions?: Record<string, string[]>;
  conversations?: SqliteFlushConversation[];
};

export type SqliteWorkerPayloads = {
  ping: Record<string, never>;
  loadScopeRecords: Record<string, never>;
  writeScopeCommit: { commit: ScopeDiskCommit; protectedRows: string[] };
  loadCache: {
    removedRowsWindow?: string;
    keys?: readonly string[];
    context?: Record<string, unknown>;
  };
  writePatches: SqliteWritePatchPayload;
  flushBatch: SqliteFlushBatchPayload;
  loadConversationMessages: { conversationId: string };
  writeConversationMessages: {
    conversationId: string;
    messages: unknown[];
    pagination: unknown;
  };
  writeConversationUserMessages: {
    conversationId: string;
    messages: unknown[];
  };
  deleteDocDetails: {
    ids: string[];
  };
  readDocDetailRefs: Record<string, never>;
};

export type SqliteWorkerResults = {
  ping: { ok: true; workerId: string; epochId: string };
  loadScopeRecords: ScopeRecords | null;
  writeScopeCommit: ScopeCommitResult;
  loadCache: Record<string, any> | null;
  writePatches: void;
  flushBatch: void;
  loadConversationMessages: CachedConversation | null;
  writeConversationMessages: void;
  writeConversationUserMessages: void;
  deleteDocDetails: string[];
  readDocDetailRefs: CachedDocDetailRef[];
};

export type SqliteWorkerOp = keyof SqliteWorkerPayloads;

export type SqliteWorkerRequest<K extends SqliteWorkerOp = SqliteWorkerOp> = {
  type: "request";
  id: string;
  replyTo: string;
  epochId: string;
  principal: string | null;
  op: K;
  payload: SqliteWorkerPayloads[K];
};

export type SqliteWorkerResponse =
  | {
      type: "response";
      id: string;
      workerId: string;
      epochId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "response";
      id: string;
      workerId: string;
      epochId: string;
      ok: false;
      error: string;
      code: SqliteErrorCode;
    };

export type SqliteWorkerAnnouncement =
  | {
      type: "worker-ready";
      workerId: string;
      epochId: string;
      epoch: CacheEpoch;
    }
  | {
      type: "worker-closing";
      workerId: string;
      epochId: string;
    }
  | {
      type: "worker-epoch-failed";
      workerId: string;
      epochId: string;
      epoch: CacheEpoch;
      reason: string;
      code: SqliteErrorCode;
    }
  | { type: "quota-exceeded"; workerId: string; epochId: string }
  | {
      type: "worker-opfs-missing";
      workerId: string;
      epochId: string;
      error: string;
    };

export type SqliteChannelMessage =
  | {
      type: "discover";
      replyTo: string;
      epochId: string;
    }
  | SqliteWorkerRequest
  | SqliteWorkerResponse
  | SqliteWorkerAnnouncement;

export type ResetPreparation = {
  convexCollections: string[];
  protectedRows: { collection: string; id: string }[];
  capture: {
    collection: string;
    id: string;
    timestamp: number | null;
    value: string;
  }[];
};

export type SqliteOwnerInitMessage = {
  type: "init";
  epoch: CacheEpoch;
  copyFrom?: CacheEpoch;
  unpublished?: boolean;
  publishedEpoch?: CacheEpoch;
  reset?: ResetPreparation;
};

export type SqliteOwnerCloseMessage = {
  type: "close";
};

export type SqliteOwnerCommand =
  | SqliteOwnerInitMessage
  | SqliteOwnerCloseMessage
  | { type: "publish" }
  | SqliteWorkerRequest;
