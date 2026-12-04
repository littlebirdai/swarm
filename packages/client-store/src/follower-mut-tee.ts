import { extractReplicationUpdates } from "@platform/engine";
import type {
  ActionTeeMeta,
  ReplicationChannel,
  ReplicationUpdate,
} from "@platform/engine";
import { useInboxStore } from "./inbox-store";
import { isMutRowKey, REPLICATED_STORE_KEYS } from "./client-sync-registry";

const isReplicated = (key: string) => REPLICATED_STORE_KEYS.includes(key);

export type MutUpdate = ReplicationUpdate & {
  fields?: Record<string, Record<string, unknown>>;
  /** The action's time on the follower: the mirrored lock's `ts`, so the write's later acknowledgement (sent after the action) matches it. */
  ts?: number;
  /** Rows the follower put back whole (an undo of a hide that forgot them): the host lifts the excludes its own forget planted. */
  readds?: string[];
  /** A refused write rolled back on the follower: per row and field, the value the server refused. The host releases the lock it mirrored on that value and takes `fields` without locking them. */
  release?: Record<string, Record<string, unknown>>;
};

export function buildMutUpdates(
  patches: readonly any[],
  state: any,
): MutUpdate[] {
  const updates: MutUpdate[] = extractReplicationUpdates(
    patches,
    state,
    isReplicated,
    isMutRowKey,
  );
  const ts = Date.now();
  const edited = new Map<string, Map<string, Record<string, unknown>>>();
  const whole = new Map<string, Set<string>>();
  const readded = new Map<string, Set<string>>();
  for (const patch of patches) {
    const path = patch.path as (string | number)[];
    if (path.length < 2) continue;
    const key = String(path[0]);
    if (!isReplicated(key) || !isMutRowKey(key)) continue;
    const id = String(path[1]);
    if (path.length === 2) {
      // The row itself was set or removed: whole-row semantics for this id.
      let w = whole.get(key);
      if (!w) whole.set(key, (w = new Set()));
      w.add(id);
      if (
        patch.op === "add" &&
        (key === "sessions" || key === "conversations")
      ) {
        let r = readded.get(key);
        if (!r) readded.set(key, (r = new Set()));
        r.add(id);
      }
      continue;
    }
    if (path.length !== 3) continue; // a nested edit: the row ships whole
    let rows = edited.get(key);
    if (!rows) edited.set(key, (rows = new Map()));
    let f = rows.get(id);
    if (!f) rows.set(id, (f = {}));
    const field = String(path[2]);
    f[field] = state?.[key]?.[id]?.[field];
  }
  for (const u of updates) {
    const back = readded.get(u.key);
    if (back && u.upserts?.some((row: any) => back.has(String(row._id)))) {
      u.readds = [...back];
      u.ts ??= ts;
    }
    const rows = edited.get(u.key);
    if (!rows || !u.upserts) continue;
    const w = whole.get(u.key);
    const fields: Record<string, Record<string, unknown>> = {};
    const upserts: any[] = [];
    for (const row of u.upserts) {
      const id = String(row._id);
      const f = rows.get(id);
      if (f && !w?.has(id) && Object.keys(f).length > 0) fields[id] = f;
      else upserts.push(row);
    }
    if (Object.keys(fields).length > 0) {
      u.fields = fields;
      u.ts = ts;
    }
    if (upserts.length > 0) u.upserts = upserts;
    else delete u.upserts;
  }
  return updates;
}

/**
 * A synced follower's action tee (wire to `_setActionTee`): its own
 * optimistic writes, offered to the host as field-level muts. The engine's
 * own mutTee ships whole rows; buildMutUpdates keeps an edited row from
 * overlaying the host's fresher copy.
 */
export function followerActionTee(channel: ReplicationChannel, selfId: string) {
  return (
    _name: string,
    patches: any[],
    state: any,
    meta?: ActionTeeMeta,
  ): void => {
    const updates = buildMutUpdates(patches, state);
    if (meta?.refused) {
      for (const u of updates) {
        if (!u.fields) continue;
        const release: Record<string, Record<string, unknown>> = {};
        for (const l of meta.refused) {
          if (l.storeKey !== u.key || !u.fields[l.recordId]) continue;
          (release[l.recordId] ??= {})[l.field] = l.value;
        }
        if (Object.keys(release).length > 0) u.release = release;
      }
    }
    if (updates.length > 0)
      channel.post({ type: "mut", from: selfId, updates });
  };
}

type FollowerTee = ReturnType<typeof followerActionTee>;

// The tee each store offers its writes through while its window follows a
// host, keyed by the store's own tee setter (one per store).
const followerTees = new WeakMap<object, FollowerTee>();

/** Wire `state`'s store to offer its writes through `tee`, or stop with null. */
export function setFollowerTee(state: any, tee: FollowerTee | null): void {
  if (tee) followerTees.set(state._setActionTee, tee);
  else followerTees.delete(state._setActionTee);
  state._setActionTee(tee);
}

export const setActionTee = (tee: FollowerTee | null) =>
  setFollowerTee(useInboxStore.getState(), tee);

/**
 * A refused write this window rolled back by hand: a sync() undo of a field
 * no lock protects, which the engine's refused-lock tee never sees. Offer it
 * to the host the same way, naming the value the server refused per row
 * (`before`, the collection as it stood before the rollback), so the host
 * releases the lock it mirrored on that value. A no-op unless this window
 * follows a host; a host's own rollback reaches IDB and its followers
 * through its write-through.
 */
export function offerRollbackToHost(
  actionName: string,
  key: string,
  field: string,
  before: Record<string, any>,
): void {
  const state = useInboxStore.getState() as any;
  const followerTee = followerTees.get(state._setActionTee);
  if (!followerTee) return;
  const after = state[key] ?? {};
  const patches: any[] = [];
  const refused: NonNullable<ActionTeeMeta["refused"]> = [];
  for (const id in before) {
    const row = after[id];
    const value = before[id]?.[field];
    if (!row || row[field] === value) continue;
    patches.push({ op: "replace", path: [key, id, field], value: row[field] });
    refused.push({
      key: `${key}:${id}:${field}`,
      storeKey: key,
      recordId: id,
      field,
      ts: Date.now(),
      value,
      prior: row[field],
      hadPrior: true,
    });
  }
  if (patches.length > 0) followerTee(actionName, patches, state, { refused });
}
