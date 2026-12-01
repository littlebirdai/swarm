import { withReplicatedApply } from "./followerPersistence";
import {
  sqliteAdoptCursor,
  sqliteInvalidateCursor,
} from "./persistence/sqlite/store-runtime";
import { authPrincipal } from "../lib/authPrincipal";
import {
  loadScopeReplica,
  loadOutboxStrict,
  PERSISTENCE_AVAILABLE,
} from "./idb-cache";
import type { PlatformStoreInternals } from "@platform/engine";
import type { ScopeCursor, ScopeDeferral } from "./scope-commit";
import type { ScopeEntry } from "./scope-sync-state";
import { desktopWindowKeys } from "./desktop-panel-keys";
import { scopeViewTransportFor } from "./scope-view-transport";
import { isReplicatedEphemeralKey } from "./replicated-ephemeral-keys";
import { takeHostRole } from "./host-role";
import {
  panelReplicationTransport,
  scopedSnapshotSource,
} from "./desktop-panel-transport";
import { setDeferredSharedCacheSource } from "./deferred-cache-policy";
import { forgetSeenBeforeOwnEcho } from "./replication-lock-echo";
export { forgetSeenBeforeOwnEcho } from "./replication-lock-echo";
import type { Patch } from "mutative";
import { cacheEvictionsFor, withoutEvictionPatches } from "./cache-eviction";
import {
  acceptRecoveryFeed,
  canHydrateDetail,
  detailAccountIsCurrent,
  detailReadPosition,
  setDetailInvalidationReporter,
} from "./doc-detail-cache";
import { startLocalDocReplication } from "./sync-replication-local";
import { startTimedDocRetention } from "./timed-doc-retention";
import { createDetailInvalidationTransport } from "./detail-invalidation-transport";
import {
  hideInvalidatedDetails,
  persistDetailInvalidation,
  verifyDetailInvalidation,
  watchArchivedDocs,
  collectCompleteDocCrawlAbsences,
  type DetailAuthorityReader,
} from "./doc-detail-authority";
// Cross-window replication wiring: election, transport, and the store hookup
// for the sync-host design (docs/architecture/sync-host.md).
//
// Exactly one window per origin is the elected sync host — it mounts the
// global feeders (gated on `syncRole` in the store), owns IndexedDB
// write-through, and broadcasts every write to the replicated slice. Every
// other window is a follower: feeders skipped, no state write-through, shared
// slice applied from the host's broadcasts, its own optimistic writes offered
// back as muts.
//
// Active windows start with host behavior and demote to follower after a
// snapshot from a living host. An unclaimed warm spare has no transport. A
// follower that loses its host falls back to host behavior ("solo") until a
// host answers again, so no window can be starved by a dead or absent host.
// Election uses the Web Locks API: the lock holder is the one elected host;
// the lock releasing (window closed, crashed) promotes the next eligible
// window automatically.

import { overlayReplicatedPullRequests } from "../lib/cardPullRequestRows";
import {
  createReplicationFollower,
  createReplicationHost,
  extractReplicationUpdates,
  type ActionTeeMeta,
  type ReplicationChannel,
  type ReplicationFollower,
  type ReplicationHost,
  type ReplicationUpdate,
} from "@platform/engine";
import {
  useInboxStore,
  hasSyncRegistryEntry,
  SESSIONS_PRESERVE_FIELDS,
} from "./inboxStore";
import { INBOX_FACT_FIELDS } from "@codecast/inbox/inboxFields";
import {
  replicationChannelName,
  replicationLock,
  replicationPersistence,
  transportAvailable,
} from "./storage-transport";
import { syncTransaction } from "./syncTransaction";
import { markInboxAuthoritative } from "./inbox-authority";
import type { GestureMessage } from "./gestureBridge";
export { applyBridgedGesture } from "./apply-bridged-gesture";
import {
  isMutRowKey,
  isReplicatedCollectionKey,
  REPLICATED_STORE_KEYS,
} from "./clientSyncRegistry";

// A follower with no synced stream for this long acts as its own host (solo)
// until a snapshot arrives. Covers: no other window, a wedged host, a palette
// or people window running with the app closed.
const SOLO_FALLBACK_MS = 8000;

export type SyncReplicationStatus = {
  principalId: string | null;
  role: "host" | "follower";
  elected: boolean;
  /** The Web Lock is held right now (elected AND not yet stopped). */
  holdsLock: boolean;
  synced: boolean;
  selfId: string;
};

let running: {
  stop: (opts?: { accountReset?: boolean }) => void;
  status: () => SyncReplicationStatus;
  host?: () => ReplicationHost | null;
} | null = null;

/** Stop this window's replication now, whatever role it held: channel closed,
 *  lock released, write-through restored. The account boundary calls this
 *  synchronously so no further message is sent or accepted for the old account. */
export function stopSyncReplication(opts?: { accountReset?: boolean }): void {
  running?.stop(opts);
}

export function isElectedSyncHost(): boolean {
  return running?.status().holdsLock === true;
}

export function scopeReplicationHost(viewer: string) {
  const status = running?.status();
  return status?.holdsLock && status.principalId === viewer
    ? running?.host?.()
    : null;
}

export function canWriteSharedDocDetails(principalId: string): boolean {
  if (useInboxStore.getState().syncRole !== "host") return false;
  if (!transportAvailable()) return true;
  const status = running?.status();
  return status?.holdsLock === true && status.principalId === principalId;
}

// A follower's mut: its action's writes as the host should apply them. A
// row the action only EDITED ships as the fields it wrote (`fields`), never
// as the whole row — the follower's copy of every other field is a moment
// behind the host's, and a whole-row overlay would put the host's fresher
// server state back a step (a stash the log just delivered, for one) until
// something re-delivers it. A row the action created or replaced outright
// ships whole, as before. Built from the action's own patches, so the field
// set is exact.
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

const isReplicated = (key: string) => REPLICATED_STORE_KEYS.includes(key);

// A follower mounts no liveness overlay, so the host's replicated row is its
// only writer of the overlay facts: they land verbatim, a null included. The
// fact preserve list exists for base channels that ship null for facts they
// do not own, and applied here it kept a fact the host had already cleared.
const REPLICA_SESSIONS_OPTS = {
  preserveFields: SESSIONS_PRESERVE_FIELDS.filter(
    (f) => !(INBOX_FACT_FIELDS as readonly string[]).includes(f),
  ),
};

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

const setActionTee = (tee: FollowerTee | null) =>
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

/** The host runtime an elected window runs. A follower's mut lands as its optimistic rows, held under the same locks. */
export function replicationHostFor(
  hostId: string,
  channel: ReplicationChannel,
  getState: () => any,
): ReplicationHost {
  return createReplicationHost({
    hostId,
    ...scopedSnapshotSource(channel, getState),
    replicatedKeys: REPLICATED_STORE_KEYS,
    isCollectionKey: isReplicatedCollectionKey,
    snapshotOmit: (key, id) =>
      !!getState().scopeRecords?.deferred[`${key}:${id}`],
    snapshotRemovals: () => {
      const { scopeRecords } = getState();
      const removals: ReplicationUpdate[] = Object.values(
        scopeRecords?.deferred ?? {},
      ).map((value) => {
        const { collection, id, scope, reason } = value as ScopeDeferral;
        return {
          key: collection,
          kind: "scopeRemoval",
          ids: [id],
          scope,
          reason: reason === "evicted" ? "evicted" : "deleted",
          cursor: null,
        };
      });
      const cursors = scopeRecords?.cursors;
      if (cursors && Object.keys(cursors).length)
        removals.push({ key: "scopeCursors", hasValue: true, value: cursors });
      return removals;
    },
    applyUpdates: (updates) =>
      applyUpdatesToStore(updates, { optimistic: true }),
  });
}

/** The follower runtime. The host's rows land through applyUpdatesToStore, authoritative for this window. */
export function replicationFollowerFor(
  selfId: string,
  channel: ReplicationChannel,
  onSynced: (synced: boolean) => void,
  details?: ReturnType<typeof createDetailInvalidationTransport>,
  keys: readonly string[] = REPLICATED_STORE_KEYS,
): ReplicationFollower {
  const scope = keys === REPLICATED_STORE_KEYS ? undefined : new Set(keys);
  return createReplicationFollower({
    selfId,
    channel,
    replicatedKeys: keys,
    isCollectionKey: isReplicatedCollectionKey,
    applyUpdates: (batch, origin, hostCommit) => {
      const updates = scope ? batch.filter(({ key }) => scope.has(key)) : batch;
      for (const update of updates) {
        if (
          update.key === "docDetails" &&
          update.kind === "authoritativeRemoval" &&
          update.ids
        )
          details?.applyRemoval(update.ids, origin);
      }
      applyUpdatesToStore(updates, { recoverDetails: hostCommit && !!details });
    },
    onPosition: details?.onPosition,
    onSnapshot: details?.onSnapshot,
    onOwnEcho: forgetSeenBeforeOwnEcho,
    onSynced,
  });
}

export function promoteToHost(
  follower: ReplicationFollower | null,
  startHost: () => ReplicationHost,
): ReplicationHost {
  follower?.stop();
  setRole("host");
  setActionTee(null);
  return startHost();
}

// Land one batch of replicated updates through the store's own sync actions,
// so pending protection, merge policies, and the no-op bails all behave as if
// the rows came from a live query.
//
// `optimistic` marks a follower's mut applied on the host: the rows are a
// sibling window's local writes, not server truth, so a lock this window
// already holds on them (the gesture bridge's, planted a moment earlier for
// the same gesture) survives the merge. Without that the value echo of the
// mut itself retires the bridge lock, and any stale push in flight (a live
// window result, a crawl page) undoes the gesture on the host — the
// 2026-09-02 desktop resurrection. Only held locks are carried: a follower's
// row also ships every field it did NOT write, so a diff against this
// window's copy would lock stale values the server never echoes.
//
// Authoritative rows arriving on a follower release that window's SETTLED
// locks first (same bound as the host's heal, releaseSettledFieldLocks): a
// lock whose echo never comes — the write was superseded elsewhere — would
// otherwise re-assert the follower's stale value over every host row forever.
export function applyUpdatesToStore(
  updates: MutUpdate[],
  opts?: { optimistic?: boolean; recoverDetails?: boolean },
): void {
  // One replayed page is one logical change, but it writes a key at a time —
  // and every one of those writes used to visit every subscriber. Replicated
  // applies ride the same transaction as a feeder's, so the page costs one
  // visit (ct-49548).
  if (updates.some((update) => update.key === "syncMeta"))
    sqliteAdoptCursor("replica");
  withReplicatedApply(() =>
    syncTransaction(() => applyUpdatesToStoreInner(updates, opts)),
  );
}

function applyUpdatesToStoreInner(
  updates: MutUpdate[],
  opts?: { optimistic?: boolean; recoverDetails?: boolean },
): void {
  const state = useInboxStore.getState();
  for (const original of updates) {
    if (original.kind === "authoritativeRemoval") continue;
    if (original.kind === "scopeRemoval") {
      if (!opts?.optimistic) state.applyReplicatedScopeRemoval(original);
      continue;
    }
    if (opts?.optimistic && isReplicatedEphemeralKey(original.key)) continue;
    const u =
      original.key === "docDetails" && original.upserts
        ? {
            ...original,
            upserts: original.upserts.filter((row) =>
              opts?.recoverDetails
                ? acceptRecoveryFeed(String(row._id), detailReadPosition())
                : canHydrateDetail(String(row._id)),
            ),
          }
        : original;
    if (u.fields && opts?.optimistic) {
      // The sibling's field writes land as the gesture bridge lands a triage
      // gesture: the value, and a lock on it until the server echoes it.
      useInboxStore
        .getState()
        .applyReplicatedFields(u.key, u.fields, u.ts, u.release);
    }
    if (u.hasValue) {
      if (u.value == null) continue;
      if (u.key === "sessionsProjection") {
        state.applyReplicatedProjection(u.value as any);
        continue;
      }
      if (u.key === "scopeCursors") {
        if (!opts?.optimistic) {
          const cursors = u.value as Record<string, ScopeCursor | null>;
          state.applyReplicatedScopeCursors(cursors);
          for (const [scope, cursor] of Object.entries(cursors))
            if (cursor)
              state.retireAckedPending(scope, cursor.position, {
                restore: true,
              });
        }
        continue;
      }
      if (u.key === "scopeMachine") {
        state.applyReplicatedScopeMachine(
          u.value as Record<string, ScopeEntry>,
        );
        continue;
      }

      // Twin keys: the persisted value has an in-memory Set companion the
      // ordinary sync path derives elsewhere — use their dedicated setters.
      if (u.key === "liveInboxIdList") {
        if (Array.isArray(u.value) && u.value.length > 0)
          state.setLiveInboxIds(u.value);
        continue;
      }
      if (u.key === "teamInboxIdSnapshot") {
        const snap = u.value as { team_id?: string | null; ids?: string[] };
        if (Array.isArray(snap.ids))
          state.setTeamInboxIds(snap.ids, snap.team_id ?? null);
        continue;
      }
      // Keys with a SYNC_REGISTRY entry apply under their registered kind;
      // for the rest, derive the kind from the value's shape so a map or an
      // array is never mistaken for collection rows.
      state.syncTable(
        u.key,
        u.value,
        hasSyncRegistryEntry(u.key)
          ? undefined
          : {
              kind: Array.isArray(u.value)
                ? "list"
                : typeof u.value === "object"
                  ? "singleton"
                  : "scalar",
            },
      );
      continue;
    }
    if (u.upserts?.length) {
      if (opts?.optimistic) {
        if (
          u.readds?.length &&
          (u.key === "sessions" || u.key === "conversations")
        ) {
          // The delta merge below skips an excluded id, so a row the follower
          // put back after this window forgot it lands the way the gesture
          // bridge lands it: excludes lifted, row put, include lock held.
          const coll = u.key;
          const back = new Set(u.readds);
          const rows = u.upserts
            .filter((row: any) => back.has(String(row._id)))
            .map((row: any) => ({ id: String(row._id), [coll]: row }));
          useInboxStore.getState().applyGestureBridge({
            kind: "unforget",
            rows,
            ts: u.ts ?? Date.now(),
          });
        }
        const current = useInboxStore.getState();
        // Every lock this window holds on the sibling's rows, which the merge
        // below would read as a value echo and retire.
        const entries: Array<{
          id: string;
          field: string;
          value: unknown;
          ts?: number;
          ack?: unknown;
        }> = [];
        const pendingEntries = Object.entries(current.pending);
        for (const row of u.upserts) {
          const prefix = `${u.key}:${String(row._id)}:`;
          for (const [k, entry] of pendingEntries) {
            if (!k.startsWith(prefix) || (entry as any)?.type !== "field")
              continue;
            entries.push({
              id: String(row._id),
              field: k.slice(prefix.length),
              value: (entry as any).value,
              ts: (entry as any).ts,
              ack: (entry as any).ack,
            });
          }
        }
        current.syncTable(u.key, u.upserts, { isDelta: true });
        if (entries.length)
          useInboxStore.getState().protectReplicatedWrite(u.key, entries);
      } else {
        state.releaseSettledFieldLocks(
          u.upserts.map((row: any) => String(row._id)),
        );
        // The host's chip feed sends a pull request with only what a chip
        // draws when the host never cached the full row; over a full row this
        // window holds (its PR page open), it lands as the same overlay.
        const upserts =
          u.key === "pullRequests"
            ? overlayReplicatedPullRequests(
                u.upserts,
                (state as any).pullRequests,
                (state as any).pending,
              )
            : u.upserts;
        state.syncTable(u.key, upserts, {
          isDelta: true,
          ...(u.key === "sessions" ? REPLICA_SESSIONS_OPTS : {}),
        });
      }
    }
    if (u.removes?.length) state._applyReplicatedRemovals(u.key, u.removes);
  }
}

function setRole(role: "host" | "follower"): void {
  if (useInboxStore.getState().syncRole === role) return;
  useInboxStore.setState({ syncRole: role });
  sqliteInvalidateCursor();
}

/**
 * Start replication for this window. Idempotent per window; `eligible` says
 * whether this window may be ELECTED host (it mounts the full shell and its
 * feeders). Ineligible windows (palette, people) are followers when a host
 * lives and solo hosts otherwise. `principalId` is the account the window
 * acts for; with none (signed out) there is nothing to replicate and the
 * window stays a self-sufficient host. Returns a stop for unmount/HMR.
 */
export function startSyncReplication(opts: {
  eligible: boolean;
  principalId: string | null;
  detailAuthority?: DetailAuthorityReader;
}): () => void {
  if (running) return running.stop;
  setRole("host");
  const authority = opts.principalId ? opts.detailAuthority : undefined;
  if (!transportAvailable() || !opts.principalId) {
    if (authority) {
      const local = startLocalDocReplication(
        opts.principalId,
        authority,
        () => {
          running = null;
        },
      );
      running = local;
      return local.stop;
    }
    // No transport (React Native, SSR, ancient browser) or no account: stay
    // host, changed nothing. Share pages and tests land here too.
    return () => {};
  }
  const account = detailReadPosition();
  const selfId =
    typeof crypto !== "undefined" && (crypto as any).randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const keys = desktopWindowKeys()?.filter(isReplicated);
  const transport = panelReplicationTransport(
    replicationChannelName(opts.principalId),
    selfId,
    opts.eligible,
    keys,
  );
  let stopped = false;
  let elected = false;
  let follower: ReplicationFollower | null = null;
  let host: ReplicationHost | null = null;
  let soloTimer: ReturnType<typeof setTimeout> | null = null;
  let promotionRetry: ReturnType<typeof setTimeout> | undefined;
  let stopArchivedDocs: (() => void) | undefined;
  const lock = replicationLock(opts.principalId);

  const persistence = replicationPersistence(() => useInboxStore.getState());
  const details = authority
    ? createDetailInvalidationTransport({
        selfId,
        channel: transport.channel,
        host: () => host,
        verify: (request, current) =>
          verifyDetailInvalidation(authority, request, current),
        deleteDetails: (ids, current) =>
          persistDetailInvalidation(ids, current),
        apply: hideInvalidatedDetails,
        current: () => !stopped && detailAccountIsCurrent(account),
        onHostActivity: () => {
          if (!elected && !follower?.synced()) armSoloFallback();
        },
      })
    : undefined;
  const baseChannel = details?.channel ?? transport.channel;
  const scopeView = scopeViewTransportFor(selfId, baseChannel, useInboxStore);
  const channel = scopeView?.channel ?? baseChannel;
  if (details && authority)
    setDetailInvalidationReporter(
      (evidence) => {
        if (!details.report(evidence)) return false;
        if (evidence.cause !== "crawl") hideInvalidatedDetails(evidence.ids);
        return true;
      },
      authority.detail,
      collectCompleteDocCrawlAbsences,
    );

  const armSoloFallback = () => {
    if (soloTimer) clearTimeout(soloTimer);
    soloTimer = setTimeout(() => {
      if (!stopped && !elected && !follower?.synced()) {
        // No living host answered — behave as our own (feeders on, own
        // write-through, no mut tee). The follower runtime stays up: a later
        // snapshot demotes us again.
        takeHostRole({
          installWriter: () => {
            setActionTee(null);
            (useInboxStore.getState() as any)._setIDBWrite(
              keys ? persistence.followerWrite : persistence.hostWrite,
            );
          },
          setRole: () => setRole("host"),
          start: () => {
            if (keys) persistence.discardSkipped();
            else persistence.persistSkipped();
            details?.enterSolo();
            scopeView?.stopFollowing(false);
          },
          useDiskCache: () => setDeferredSharedCacheSource("disk"),
        });
        retention.soon();
      }
    }, SOLO_FALLBACK_MS);
  };

  const startFollower = () => {
    (useInboxStore.getState() as any)._setIDBWrite(persistence.bootWrite);
    follower = replicationFollowerFor(
      selfId,
      channel,
      (synced) => {
        if (stopped || elected) return;
        if (synced) {
          if (soloTimer) clearTimeout(soloTimer);
          setRole("follower");
          setDeferredSharedCacheSource("replica");
          // The host persists the shared slice; nothing skipped is owed.
          persistence.discardSkipped();
          (useInboxStore.getState() as any)._setIDBWrite(
            persistence.followerWrite,
          );
          setActionTee(followerActionTee(channel, selfId));
          scopeView?.startFollowing();
          markInboxAuthoritative(opts.principalId);
          retention.soon();
        } else {
          scopeView?.stopFollowing(false);
          setDeferredSharedCacheSource("joining");
          armSoloFallback();
        }
      },
      details,
      keys,
    );
    armSoloFallback();
  };

  const becomeElectedHost = () => {
    if (stopped || !lock.held()) return;
    if (soloTimer) clearTimeout(soloTimer);
    if (
      !PERSISTENCE_AVAILABLE ||
      authPrincipal.current() !== opts.principalId
    ) {
      finishPromotion();
      return;
    }
    const epoch = authPrincipal.epoch();
    const current = () =>
      !stopped && lock.held() && authPrincipal.epoch() === epoch;
    const state = useInboxStore.getState() as ReturnType<
      typeof useInboxStore.getState
    > &
      PlatformStoreInternals;
    if (!state.clientStateInitialized) {
      promotionRetry = setTimeout(becomeElectedHost, 1000);
      return;
    }
    void (async () => {
      const disk = await loadScopeReplica(current);
      if (!current()) return;
      const outbox = await loadOutboxStrict();
      if (!current()) return;
      const protectionReady = await state._seedOutboxProtection?.(
        async () => outbox,
      );
      if (!current()) return;
      if (protectionReady === false)
        throw new Error("Scope outbox protection unavailable");
      state.adoptScopeReplica(disk);
      finishPromotion();
    })().catch(() => {
      if (current()) promotionRetry = setTimeout(becomeElectedHost, 1000);
    });
  };

  const finishPromotion = () => {
    if (stopped || !lock.held()) return;
    elected = true;
    if (useInboxStore.getState().syncRole === "host") sqliteInvalidateCursor();
    if (soloTimer) clearTimeout(soloTimer);
    takeHostRole({
      installWriter: () =>
        (useInboxStore.getState() as any)._setIDBWrite(
          (patches: Patch[], state: any) => {
            const evictions = cacheEvictionsFor(patches, state);
            const persisted = persistence.hostWrite(patches, state);
            host?.tee(
              withoutEvictionPatches(patches, evictions),
              state,
              evictions,
            );
            return persisted;
          },
        ),
      setRole: () => {
        follower?.stop();
        follower = null;
        setRole("host");
        setActionTee(null);
      },
      start: () => {
        transport.activateHost();
        scopeView?.startHost();
        host = replicationHostFor(selfId, channel, () =>
          useInboxStore.getState(),
        );
        persistence.persistSkipped();
        details?.promote();
      },
      useDiskCache: () => setDeferredSharedCacheSource("disk"),
    });
    retention.soon();
    if (details) stopArchivedDocs = watchArchivedDocs(details.report);
  };

  const retention = startTimedDocRetention(
    useInboxStore.getState,
    () => !stopped && detailAccountIsCurrent(account) && !!details?.canSweep(),
    () => details?.ownsDisk() === true,
  );
  setDeferredSharedCacheSource("joining");
  startFollower();

  if (opts.eligible && !keys) lock.request(() => stopped, becomeElectedHost);

  const stop = (opts?: { accountReset?: boolean }) => {
    if (stopped) return;
    stopped = true;
    retention.stop();
    scopeView?.stop();
    stopArchivedDocs?.();
    if (soloTimer) clearTimeout(soloTimer);
    clearTimeout(promotionRetry);
    follower?.stop();
    host?.stop();
    if (details) setDetailInvalidationReporter();
    lock.release();
    transport.close();
    const leave = {
      installWriter: () => {
        setActionTee(null);
        (useInboxStore.getState() as any)._setIDBWrite(
          keys ? persistence.followerWrite : persistence.hostWrite,
        );
      },
      setRole: () => setRole("host"),
      start: () => {},
      useDiskCache: () => setDeferredSharedCacheSource("disk"),
    };
    if (opts?.accountReset) {
      leave.installWriter();
      leave.setRole();
      leave.useDiskCache();
    } else takeHostRole(leave);
    running = null;
  };

  running = {
    stop,
    host: () => host,
    status: () => ({
      principalId: opts.principalId,
      role: useInboxStore.getState().syncRole,
      elected,
      holdsLock: lock.held(),
      synced: follower?.synced() ?? false,
      selfId,
    }),
  };
  if (typeof window !== "undefined") {
    (window as any).__syncReplication = running.status;
  }
  return stop;
}
