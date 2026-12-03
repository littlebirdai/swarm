import type { InboxStoreState, MergeSpec, SyncOpts } from "./inbox-store";
import { valueEqual } from "./same-value";
import { isDraft, original, current } from "mutative";
import { applyShapeLocks, applySyncTable } from "./sync-protocol";
import { isConvexId } from "@codecast/entities";
import {
  pendingLaunchReconfigure,
  rekeyId,
  rekeyPending,
} from "./inbox/state/session-rekey";
import { noteSnapshotSync } from "./persistence/collection-diff";
import {
  SYNC_ACTIVITY_FIELDS,
  applyHeldOverlayFacts,
} from "./inbox/state/held-overlay-facts";
import { noteSyncApply } from "./sync-activity";
import type { BucketAssignmentItem } from "./slices/buckets-and-reads-slice";

export type SyncRowApplyDeps = {
  registry: Record<string, SyncOpts>;
  scheduleResolvedSessionContinuations: (
    sessionId: string,
    launchReconfigure: Record<string, any> | null,
  ) => void;
  scheduleResolvedChatChannelSends: (channelId: string) => void;
  resumePostCreateSessionIntents: () => void;
};

function applyMerge(
  local: any,
  server: any,
  spec: MergeSpec,
  initialized: boolean,
): any {
  if (typeof spec === "function") return spec(local, server, initialized);
  if (typeof spec === "string") {
    switch (spec) {
      case "replace":
        return server;
      case "local_wins":
        if (!initialized || local == null) return server;
        if (
          typeof local === "object" &&
          typeof server === "object" &&
          !Array.isArray(local) &&
          !Array.isArray(server)
        ) {
          return { ...server, ...local };
        }
        return local;
      case "set_union":
        return [...new Set([...(server ?? []), ...(local ?? [])])];
      case "deep_merge":
        if (
          local != null &&
          server != null &&
          typeof local === "object" &&
          typeof server === "object" &&
          !Array.isArray(local) &&
          !Array.isArray(server)
        ) {
          return { ...local, ...server };
        }
        return server ?? local;
      default:
        return server;
    }
  }
  const result = { ...server };
  let allSame = local != null && typeof local === "object";
  for (const [key, fieldSpec] of Object.entries(
    spec as Record<string, MergeSpec>,
  )) {
    result[key] = keepLocalIfEqual(
      local?.[key],
      applyMerge(local?.[key], server?.[key], fieldSpec, initialized),
    );
    if (allSame && result[key] !== local[key]) allSame = false;
  }
  if (allSame) {
    for (const key of new Set([
      ...Object.keys(result),
      ...Object.keys(local),
    ])) {
      if (key in (spec as object)) continue;
      if (!valueEqual(result[key], local[key])) {
        allSame = false;
        break;
      }
    }
    if (allSame) return local;
  }
  return result;
}

function keepLocalIfEqual<T>(local: T, merged: T): T {
  return local != null && merged !== local && valueEqual(local, merged)
    ? local
    : merged;
}

export function createApplyIncomingSyncRows(deps: SyncRowApplyDeps) {
  return function applyIncomingSyncRows(
    this: InboxStoreState,
    field: string,
    incoming: any,
    opts?: SyncOpts,
    useDraftPending = false,
  ) {
    if (!incoming && incoming !== 0) return;
    const config = deps.registry[field]
      ? { ...deps.registry[field], ...opts }
      : opts || {};
    const kind = config.kind ?? "collection";
    const base = (isDraft(this) ? original(this) : this) as any;
    const holdLocks = (value: any, shape: "list" | "singleton") => {
      const out = applyShapeLocks(
        field,
        shape,
        value,
        base.pending ?? {},
        base[field],
        { rowKey: config.rowKey, altKey: config.altKey },
      );
      if (out.pending !== base.pending) (this as any).pending = out.pending;
      return out.value;
    };
    if (kind === "scalar" || kind === "list") {
      if (config.normalize) incoming = config.normalize(incoming, this);
      if (kind === "list") incoming = holdLocks(incoming, "list");
      if (!config.transform && !config.extra) {
        const current = base[field];
        if (Object.is(current, incoming)) return;
        if (
          kind === "list" &&
          Array.isArray(current) &&
          Array.isArray(incoming) &&
          JSON.stringify(current) === JSON.stringify(incoming)
        )
          return;
      }
      (this as any)[field] = incoming;
      if (config.transform) config.transform(this, incoming, incoming, false);
      if (config.extra) Object.assign(this, config.extra);
      return;
    }
    if (kind === "singleton") {
      if (config.normalize) incoming = config.normalize(incoming, this);
      incoming = holdLocks(incoming, "singleton");
      const local = (this as any)[field];
      const comparable = base[field];
      const initKey = `${field}Initialized`;
      const initialized = (this as any)[initKey] ?? false;
      if (
        !config.transform &&
        !config.merge &&
        !config.extra &&
        comparable &&
        incoming &&
        JSON.stringify(comparable) === JSON.stringify(incoming)
      ) {
        return;
      }
      const result = config.merge
        ? applyMerge(
            isDraft(local) ? current(local) : local,
            incoming,
            config.merge,
            initialized,
          )
        : incoming;
      (this as any)[field] = result;
      if (config.transform)
        config.transform(this, (this as any)[field], incoming, initialized);
      if (initKey in this) (this as any)[initKey] = true;
      if (config.extra) Object.assign(this, config.extra);
      return;
    }
    if (!Array.isArray(incoming)) {
      if (process.env.NODE_ENV !== "production") {
        console.error(
          `[sync] ${field}: collection push is not an array (${typeof incoming}); dropped`,
        );
      }
      return;
    }
    const prevCollection = base[field] || {};
    if (config.normalize) incoming = config.normalize(incoming, base);
    if (config.stripFields?.length) {
      incoming = (incoming as any[]).map((r: any) => {
        let out = r;
        for (const f of config.stripFields!) {
          if (out[f] !== undefined) {
            if (out === r) out = { ...r };
            delete out[f];
          }
        }
        return out;
      });
    }
    let { table, pending } = applySyncTable(
      field,
      incoming,
      useDraftPending
        ? isDraft(this.pending)
          ? current(this.pending)
          : this.pending
        : base.pending,
      prevCollection,
      config.isDelta ||
        config.ignoreFields ||
        config.deepFields ||
        config.preserveFields ||
        config.pruneAbsentScope
        ? {
            isDelta: config.isDelta,
            ignoreFields: config.ignoreFields,
            deepFields: config.deepFields as string[] | undefined,
            preserveFields: config.preserveFields,
            pruneAbsentScope: config.pruneAbsentScope,
          }
        : undefined,
    );
    if (config.altKey) {
      const mutTable = () => {
        if (table === prevCollection) table = { ...table };
        return table;
      };
      const mutPending = () => {
        if (pending === base.pending) pending = { ...pending };
        return pending;
      };
      const incomingByAlt = new Map(
        (incoming as any[]).map((r: any) => [r[config.altKey!], r]),
      );
      for (const oldId in prevCollection) {
        if (isConvexId(oldId)) continue;
        const old = prevCollection[oldId];
        const match = incomingByAlt.get((old as any)[config.altKey!] || oldId);
        if (match) {
          const launchReconfigure =
            field === "sessions" ? pendingLaunchReconfigure(old) : null;
          rekeyId(this, oldId, match._id);
          rekeyPending(mutPending(), oldId, match._id);
          if (oldId !== match._id && table[oldId]) {
            mutTable();
            if (!table[match._id]) {
              table[match._id] = { ...(table[oldId] as any), _id: match._id };
            } else if (config.preserveFields) {
              for (const field of config.preserveFields) {
                if (
                  (table[match._id] as any)[field] == null &&
                  (table[oldId] as any)[field] != null
                ) {
                  table[match._id] = {
                    ...(table[match._id] as any),
                    [field]: (table[oldId] as any)[field],
                  };
                }
              }
            }
            delete table[oldId];
          }
          const fp = `${field}:${match._id}:`;
          for (const [key, entry] of Object.entries(pending)) {
            if (entry.type !== "field" || !key.startsWith(fp)) continue;
            if (table[match._id]) {
              mutTable()[match._id] = {
                ...(table[match._id] as any),
                [key.slice(fp.length)]: entry.value,
              };
            }
          }
          if (field === "sessions" && isConvexId(match._id)) {
            deps.scheduleResolvedSessionContinuations(
              match._id,
              launchReconfigure,
            );
          }
          if (field === "chatChannels" && isConvexId(match._id)) {
            deps.scheduleResolvedChatChannelSends(match._id);
          }
          if (field === "buckets" && isConvexId(match._id)) {
            setTimeout(() => deps.resumePostCreateSessionIntents(), 0);
          }
        } else if (!table[oldId]) {
          mutTable()[oldId] = old as any;
        }
      }
    }
    if (config.keepSelected) {
      const selectedId = (this as any)[config.keepSelected];
      if (selectedId && !table[selectedId] && prevCollection[selectedId]) {
        table[selectedId] = prevCollection[selectedId];
      }
    }
    if (!config.isDelta) {
      noteSnapshotSync(
        field,
        (incoming as any[]).map((r: any) => String(r._id)),
        table === prevCollection
          ? []
          : Object.keys(prevCollection).filter((id) => !table[id]),
      );
    }
    if (
      !config.altKey &&
      !config.extra &&
      !config.transform &&
      base.pending === pending
    ) {
      if (table === prevCollection) return;
      if (prevCollection) {
        const newKeys = Object.keys(table);
        if (
          newKeys.length === Object.keys(prevCollection).length &&
          newKeys.every((k) => prevCollection[k] === table[k])
        ) {
          return;
        }
      }
    }
    if (
      SYNC_ACTIVITY_FIELDS.has(field) &&
      (base[field] !== table || base.pending !== (pending as any))
    )
      noteSyncApply();
    if (base[field] !== table) (this as any)[field] = Object.freeze(table);
    if (base.pending !== (pending as any)) this.pending = pending as any;
    if (field === "sessions")
      this.pending = applyHeldOverlayFacts(
        this.sessions as Record<string, unknown>,
        this.pending,
      );
    if (field === "bucketAssignments") {
      for (const row of Object.values(table) as BucketAssignmentItem[]) {
        if (!isConvexId(String(row._id))) continue;
        const clear = (session: any) => {
          if (session?._postCreateBucketId) {
            delete session._postCreateBucketId;
          }
        };
        clear(this.sessions[row.conversation_id]);
        clear(this.conversations[row.conversation_id]);
      }
    }
    if (config.transform)
      config.transform(this, table, incoming, false, prevCollection);
    if (config.extra) Object.assign(this, config.extra);
  };
}
