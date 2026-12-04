import { isConvexId } from "@codecast/entities";
import {
  action,
  receiptAsyncAction,
  type DurableCreateContinuation,
} from "../mutative-middleware";
import { writeAsServerShape } from "../server-shape";
import type { PendingEntry } from "../sync-protocol";
import {
  findSessionReadInDraft,
  type SessionReadItem,
} from "../inbox/state/session-reads";

export const BUCKETS_AND_READS_SYNC_OPTS = {
  buckets: { isDelta: true, altKey: "name" },
  bucketAssignments: { isDelta: true, altKey: "conversation_id" },
} as const;

export type BucketItem = {
  _id: string;
  user_id?: string;
  name: string;
  color?: string;
  sort_order?: number;
  archived_at?: number;
  created_at: number;
  updated_at: number;
};

export type BucketAssignmentItem = {
  _id: string;
  user_id?: string;
  conversation_id: string;
  bucket_id?: string | null;
  updated_at: number;
};

export type BucketFields = {
  name?: string;
  color?: string;
  sort_order?: number;
  archived_at?: number | null;
};

export type BucketsAndReadsSliceState = {
  buckets: Record<string, BucketItem>;
  bucketAssignments: Record<string, BucketAssignmentItem>;
  sessionReads: Record<string, SessionReadItem>;
};

export type BucketsAndReadsSliceActions = {
  ackSessionRead: (conversationId: string, at?: number) => void;
  markSessionUnread: (conversationId: string) => void;
  writeSessionAck: (conversationId: string, stamp: number) => void;
  writeSessionUnread: (conversationId: string) => void;
  createBucket: (
    opts: { name: string; color?: string },
    continuation?: DurableCreateContinuation,
  ) => Promise<{ bucketId: string }>;
  updateBucket: (id: string, fields: BucketFields) => void;
  assignSessionToBucket: (
    conversationId: string,
    bucketId: string | null,
  ) => void;
};

export type BucketsAndReadsSlice = BucketsAndReadsSliceState &
  BucketsAndReadsSliceActions;

export type BucketsAndReadsDraft = BucketsAndReadsSliceState & {
  sessions: Record<string, any>;
  conversations: Record<string, any>;
};

type BucketsAndReadsGet = () => BucketsAndReadsSlice & {
  getConvexId: (id: string) => string | undefined;
};

export function assignSessionBucketDraft(
  draft: BucketsAndReadsDraft,
  conversationId: string,
  bucketId: string | null,
  deferred = !isConvexId(conversationId),
) {
  const now = Date.now();
  if (deferred) {
    for (const row of [
      draft.sessions[conversationId],
      draft.conversations[conversationId],
    ] as any[]) {
      if (!row) continue;
      if (bucketId) row._postCreateBucketId = bucketId;
      else delete row._postCreateBucketId;
    }
  }
  const clearSupersededIntent = (row: any) => {
    if (row?._postCreateBucketId && row._postCreateBucketId !== bucketId) {
      delete row._postCreateBucketId;
    }
  };
  clearSupersededIntent(draft.sessions[conversationId]);
  clearSupersededIntent(draft.conversations[conversationId]);
  const existing = (
    Object.values(draft.bucketAssignments) as BucketAssignmentItem[]
  ).find((a) => a.conversation_id === conversationId);
  const previous = existing
    ? {
        rowId: String(existing._id),
        bucketId: existing.bucket_id ?? null,
        updatedAt: existing.updated_at,
      }
    : null;
  if (existing) {
    existing.bucket_id = bucketId ?? undefined;
    existing.updated_at = now;
  } else {
    const stubId = `bucketassign-${conversationId}`;
    draft.bucketAssignments[stubId] = {
      _id: stubId,
      conversation_id: conversationId,
      bucket_id: bucketId ?? undefined,
      updated_at: now,
    };
  }
  return {
    conversationId,
    bucketId,
    previous,
    optimisticRowId: String(existing?._id ?? `bucketassign-${conversationId}`),
  };
}

export function rejectCreateBucketInDraft(
  draft: BucketsAndReadsDraft & { pending: Record<string, PendingEntry> },
  localResult: any,
  getConvexId: (id: string) => string | undefined,
): { keys: string[]; resumeConversationIds: string[] } | null {
  const stubId = localResult?.stubId;
  if (typeof stubId !== "string") return null;
  const resumeConversationIds: string[] = [];
  for (const assignment of localResult.deferredAssignments ?? []) {
    const conversationId =
      getConvexId(assignment.conversationId) ?? assignment.conversationId;
    const current = (
      Object.values(draft.bucketAssignments) as BucketAssignmentItem[]
    ).find((row) => row.conversation_id === conversationId);
    if (current?.bucket_id === stubId) {
      assignSessionBucketDraft(
        draft,
        conversationId,
        assignment.previous?.bucketId ?? null,
        true,
      );
      resumeConversationIds.push(conversationId);
    }
  }
  delete draft.buckets[stubId];
  delete draft.pending[`buckets:${stubId}`];
  for (const [key, entry] of Object.entries(draft.pending)) {
    if (
      entry.type === "field" &&
      entry.value === stubId &&
      (key.endsWith(":bucket_id") || key.endsWith(":_postCreateBucketId"))
    ) {
      delete draft.pending[key];
    }
  }
  return {
    keys: [
      "buckets",
      "bucketAssignments",
      "sessions",
      "conversations",
      "pending",
    ],
    resumeConversationIds,
  };
}

type BucketReceiptDraft = Pick<
  BucketsAndReadsSliceState,
  "buckets" | "bucketAssignments"
> & {
  pending: Record<string, PendingEntry>;
};

export function acknowledgeCreateBucketAssignDraft(
  draft: BucketReceiptDraft,
  conversationIds: readonly string[],
  bucketId: string,
): void {
  for (const conversationId of conversationIds) {
    if (!isConvexId(conversationId)) continue;
    const existing = (
      Object.values(draft.bucketAssignments) as BucketAssignmentItem[]
    ).find((row) => row.conversation_id === conversationId);
    if (existing) {
      existing.bucket_id = bucketId;
      existing.updated_at = Date.now();
    } else {
      const stubId = `bucketassign-${conversationId}`;
      draft.bucketAssignments[stubId] = {
        _id: stubId,
        conversation_id: conversationId,
        bucket_id: bucketId,
        updated_at: Date.now(),
      };
    }
  }
}

export function rejectUpdateBucketDraft(
  draft: BucketReceiptDraft,
  localResult: any,
): string[] | false {
  const bucketId = localResult.bucketId;
  const fields = localResult.fields;
  const previous = localResult.previous;
  const bucket =
    typeof bucketId === "string" ? (draft.buckets[bucketId] as any) : null;
  if (!bucket || !fields || !previous) return false;
  for (const [field, optimisticValue] of Object.entries(fields)) {
    const normalizedOptimistic =
      optimisticValue === null ? undefined : optimisticValue;
    if (bucket[field] !== normalizedOptimistic) continue;
    const prior = previous[field];
    if (prior === undefined) delete bucket[field];
    else bucket[field] = prior;
    delete draft.pending[`buckets:${bucketId}:${field}`];
  }
  return ["buckets", "pending"];
}

export function rejectAssignSessionToBucketDraft(
  draft: BucketReceiptDraft,
  localResult: any,
): string[] | false {
  const conversationId = localResult.conversationId;
  const requestedBucketId = localResult.bucketId ?? null;
  const optimisticRowId = localResult.optimisticRowId;
  if (typeof conversationId !== "string" || typeof optimisticRowId !== "string")
    return false;
  const found = Object.entries(draft.bucketAssignments).find(
    ([, row]) => (row as any)?.conversation_id === conversationId,
  );
  const current = found?.[1] as any;
  if ((current?.bucket_id ?? null) !== requestedBucketId)
    return ["bucketAssignments", "pending"];
  const previous = localResult.previous;
  if (previous && typeof previous.rowId === "string") {
    const rowId = found?.[0] ?? previous.rowId;
    if (current) {
      current.bucket_id = previous.bucketId ?? undefined;
      current.updated_at = previous.updatedAt;
    }
    delete draft.pending[`bucketAssignments:${rowId}:bucket_id`];
  } else if (found) {
    delete draft.bucketAssignments[found[0]];
    delete draft.pending[`bucketAssignments:${found[0]}`];
  }
  delete draft.pending[`bucketAssignments:${optimisticRowId}:bucket_id`];
  return ["bucketAssignments", "pending"];
}

export function createBucketsAndReadsSlice(
  get: BucketsAndReadsGet,
): BucketsAndReadsSlice {
  return {
    buckets: {},
    bucketAssignments: {},
    sessionReads: {},
    ackSessionRead: (conversationId: string, at?: number) => {
      if (!conversationId) return;
      const now = Date.now();
      const stamp = Math.min(at && at > 0 ? at : now, now);
      const existing = findSessionReadInDraft(get(), conversationId);
      if (
        existing &&
        existing.acknowledged_at >= stamp &&
        !existing.manual_unread
      )
        return;
      get().writeSessionAck(conversationId, stamp);
    },
    writeSessionAck: action(function (
      this: BucketsAndReadsDraft,
      conversationId: string,
      stamp: number,
    ) {
      const now = Date.now();
      const existing = findSessionReadInDraft(this, conversationId);
      if (existing) {
        if (existing.acknowledged_at < stamp) existing.acknowledged_at = stamp;
        delete existing.manual_unread;
        existing.updated_at = now;
      } else {
        const stubId = `sessionread-${conversationId}`;
        this.sessionReads[stubId] = {
          _id: stubId,
          conversation_id: conversationId,
          acknowledged_at: stamp,
          updated_at: now,
        };
      }
    }),
    markSessionUnread: (conversationId: string) => {
      if (!conversationId) return;
      if (findSessionReadInDraft(get(), conversationId)?.manual_unread) return;
      get().writeSessionUnread(conversationId);
    },
    writeSessionUnread: action(function (
      this: BucketsAndReadsDraft,
      conversationId: string,
    ) {
      const now = Date.now();
      const existing = findSessionReadInDraft(this, conversationId);
      if (existing) {
        existing.manual_unread = true;
        existing.updated_at = now;
      } else {
        const stubId = `sessionread-${conversationId}`;
        this.sessionReads[stubId] = {
          _id: stubId,
          conversation_id: conversationId,
          acknowledged_at: 0,
          manual_unread: true,
          updated_at: now,
        };
      }
    }),
    createBucket: receiptAsyncAction(function (
      this: BucketsAndReadsDraft,
      opts: { name: string; color?: string },
      continuation?: DurableCreateContinuation,
    ) {
      const name = (opts?.name || "").trim();
      if (!name) return;
      const stubId = `bucketstub-${Math.random().toString(36).slice(2)}`;
      const now = Date.now();
      const maxOrder = Object.values(this.buckets).reduce(
        (m, b) => Math.max(m, b.sort_order ?? 0),
        0,
      );
      this.buckets[stubId] = {
        _id: stubId,
        name,
        sort_order: maxOrder + 1024,
        ...(opts.color ? { color: opts.color } : {}),
        created_at: now,
        updated_at: now,
      };
      if (continuation?.kind === "assignBucket") {
        const conversationIds: string[] = [];
        const deferredAssignments: ReturnType<
          typeof assignSessionBucketDraft
        >[] = [];
        for (const id of continuation.conversationIds) {
          const conversationId = get().getConvexId(id) ?? id;
          if (isConvexId(conversationId)) {
            conversationIds.push(conversationId);
          } else if (
            this.sessions[conversationId] ||
            this.conversations[conversationId]
          ) {
            deferredAssignments.push(
              assignSessionBucketDraft(this, conversationId, stubId),
            );
          }
        }
        return {
          stubId,
          deferredAssignments,
          ...(conversationIds.length
            ? { continuation: { ...continuation, conversationIds } }
            : {}),
        };
      }
      return { stubId, ...(continuation ? { continuation } : {}) };
    }) as unknown as BucketsAndReadsSliceActions["createBucket"],
    updateBucket: action(function (
      this: BucketsAndReadsDraft,
      id: string,
      fields: BucketFields,
    ) {
      const bucket = this.buckets[id] as any;
      if (!bucket) return;
      const previous: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields))
        if (v !== undefined) previous[k] = bucket[k];
      writeAsServerShape(bucket, fields);
      return { bucketId: id, fields, previous };
    }),
    assignSessionToBucket: action(function (
      this: BucketsAndReadsDraft,
      conversationId: string,
      bucketId: string | null,
    ) {
      return assignSessionBucketDraft(this, conversationId, bucketId);
    }),
  };
}
