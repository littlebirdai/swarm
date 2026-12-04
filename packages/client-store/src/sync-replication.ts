import { withReplicatedApply } from "./follower-persistence";
import { getStorePersistence } from "./store-persistence";
import {
  applyReplicatedScopeUpdate,
  promoteScopeReplica,
  scopeSnapshotOptions,
  scopeHostFor,
  trackScopeHost,
} from "./scope-replication-lifecycle";
import { desktopWindowKeys } from "./desktop-panel-keys";
import {
  createFollowerDemand,
  setActiveFollowerDemand,
} from "./follower-demand";
import {
  evictFollowerKeys,
  followerRestoreReady,
  keyHasPendingProtection,
  restoreFollowerKeys,
} from "./follower-key-residency";
import {
  isReplicationControlKey,
  routeKeyGroups,
} from "./replication-key-groups";
import { scopeViewTransportFor } from "./scope-view-transport";
import { isReplicatedEphemeralKey } from "./replicated-ephemeral-keys";
import { takeHostRole } from "./host-role";
import {
  panelReplicationTransport,
  scopedSnapshotSource,
  type DemandChunk,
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
import { overlayReplicatedPullRequests } from "./card-pull-request-rows";
import {
  createReplicationFollower,
  createReplicationHost,
  type ReplicationChannel,
  type ReplicationFollower,
  type ReplicationHost,
  type ReplicationUpdate,
} from "@platform/engine";
import { useInboxStore, hasSyncRegistryEntry } from "./inbox-store";
import { SESSIONS_PRESERVE_FIELDS } from "./inbox/state/held-overlay-facts";
import { INBOX_FACT_FIELDS } from "@codecast/inbox/inboxFields";
import {
  replicationChannelName,
  replicationLock,
  replicationPersistence,
  transportAvailable,
} from "./storage-transport";
import { syncTransaction } from "./sync-transaction";
import type { OpsRailBadge } from "./slices/replication-slice";
import { markInboxAuthoritative } from "./inbox-authority";
export { applyBridgedGesture } from "./apply-bridged-gesture";
import {
  followerActionTee,
  setActionTee,
  type MutUpdate,
} from "./follower-mut-tee";
export {
  buildMutUpdates,
  followerActionTee,
  offerRollbackToHost,
  setFollowerTee,
  type MutUpdate,
} from "./follower-mut-tee";
import {
  isReplicatedCollectionKey,
  REPLICATED_STORE_KEYS,
} from "./client-sync-registry";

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
} | null = null;

export function stopSyncReplication(opts?: { accountReset?: boolean }): void {
  running?.stop(opts);
}

export function isElectedSyncHost(): boolean {
  return running?.status().holdsLock === true;
}

export function scopeReplicationHost(viewer: string) {
  const state = useInboxStore.getState();
  if (state.syncRole !== "host" || state.currentUser?._id !== viewer)
    return null;
  const status = running?.status();
  if (status && (!status.holdsLock || status.principalId !== viewer))
    return null;
  return scopeHostFor(state._dispatch);
}

export function scopeWriterStatus(principal: string) {
  const status = running?.status();
  if (status?.principalId !== principal)
    return transportAvailable() ? "solo" : "owner";
  if (status.elected) return "owner";
  return isElectedSyncHost() ? "promoting" : "solo";
}

export function canWriteSharedDocDetails(principalId: string): boolean {
  if (useInboxStore.getState().syncRole !== "host") return false;
  if (!transportAvailable()) return true;
  const status = running?.status();
  return status?.holdsLock === true && status.principalId === principalId;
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

/** The host runtime an elected window runs. A follower's mut lands as its optimistic rows, held under the same locks. */
export function replicationHostFor(
  hostId: string,
  channel: ReplicationChannel,
  getState: () => any,
): ReplicationHost {
  const host = createReplicationHost({
    hostId,
    ...scopedSnapshotSource(channel, getState),
    replicatedKeys: REPLICATED_STORE_KEYS,
    isCollectionKey: isReplicatedCollectionKey,
    ...scopeSnapshotOptions(getState),
    applyUpdates: (updates) =>
      applyUpdatesToStore(updates, { optimistic: true }),
  });
  return trackScopeHost(getState()._dispatch, host);
}

const DEMAND_BATCH_ROWS = 256;

export function demandSnapshotFor(
  host: ReplicationHost | null,
  getState: () => Record<string, any>,
  keys: readonly string[],
): Iterator<DemandChunk, void> | undefined {
  if (!host) return undefined;
  return demandBatches(
    getState,
    keys.filter((key) => REPLICATED_STORE_KEYS.includes(key)),
  );
}

function* demandBatches(
  getState: () => Record<string, any>,
  keys: readonly string[],
): Generator<DemandChunk, void> {
  let batch: ReplicationUpdate[] = [];
  let completed: string[] = [];
  let rows = 0;
  const take = (done: boolean): DemandChunk => {
    const chunk = { updates: batch, done, completed };
    batch = [];
    completed = [];
    rows = 0;
    return chunk;
  };
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    const last = keyIndex === keys.length - 1;
    if (!isReplicatedCollectionKey(key)) {
      batch.push({ key, value: getState()[key], hasValue: true });
      rows++;
      completed.push(key);
      if (rows >= DEMAND_BATCH_ROWS || last) yield take(last);
      continue;
    }
    const ids = Object.keys(getState()[key] ?? {});
    if (!ids.length) {
      batch.push({ key, upserts: [] });
      completed.push(key);
      if (last) yield take(true);
      continue;
    }
    for (let start = 0; start < ids.length;) {
      const slice = ids.slice(start, start + DEMAND_BATCH_ROWS - rows);
      const state = getState();
      const table = state[key] ?? {};
      const { snapshotOmit } = scopeSnapshotOptions(() => state);
      batch.push({
        key,
        upserts: slice
          .filter((id) => Object.hasOwn(table, id) && !snapshotOmit?.(key, id))
          .map((id) => table[id]),
      });
      start += slice.length;
      rows += slice.length;
      const keyDone = start >= ids.length;
      if (keyDone) completed.push(key);
      if (rows >= DEMAND_BATCH_ROWS || (keyDone && last))
        yield take(keyDone && last);
    }
  }
}

/** The follower runtime. The host's rows land through applyUpdatesToStore, authoritative for this window. */
export function replicationFollowerFor(
  selfId: string,
  channel: ReplicationChannel,
  onSynced: (synced: boolean) => void,
  details?: ReturnType<typeof createDetailInvalidationTransport>,
  keys: readonly string[] | (() => ReadonlySet<string>) = REPLICATED_STORE_KEYS,
  beforeSnapshot?: () => void,
): ReplicationFollower {
  const fixed =
    typeof keys === "function" || keys === REPLICATED_STORE_KEYS
      ? undefined
      : new Set(keys);
  const scope = typeof keys === "function" ? keys : fixed && (() => fixed);
  return createReplicationFollower({
    selfId,
    channel,
    replicatedKeys: typeof keys === "function" ? REPLICATED_STORE_KEYS : keys,
    isCollectionKey: isReplicatedCollectionKey,
    applyUpdates: (batch, origin, hostCommit) => {
      const held = scope?.();
      const updates = held
        ? batch.filter(
            ({ key }) => held.has(key) || isReplicationControlKey(key),
          )
        : batch;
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
    beforeSnapshot,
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
    getStorePersistence().sqliteAdoptCursor("replica");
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
    if (applyReplicatedScopeUpdate(state, original, opts?.optimistic ?? false))
      continue;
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
      // Twin keys: the persisted value has an in-memory Set companion the
      // ordinary sync path derives elsewhere — use their dedicated setters.
      if (u.key === "liveInboxIdList") {
        if (Array.isArray(u.value) && u.value.length > 0)
          state.setLiveInboxIds(u.value);
        continue;
      }
      if (u.key === "opsRailBadge") {
        state.setOpsRailBadge(u.value as OpsRailBadge);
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
  getStorePersistence().sqliteInvalidateCursor();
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
    return () => {};
  }
  const account = detailReadPosition();
  const selfId =
    typeof crypto !== "undefined" && (crypto as any).randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const keys = desktopWindowKeys()?.filter(isReplicated);
  const fixedKeys = keys && new Set(keys);
  const demand = keys
    ? undefined
    : createFollowerDemand({
        initial: routeKeyGroups(
          typeof location === "undefined" ? "/" : location.pathname,
        ),
        announce: () => transport.demand(),
        evict: evictFollowerKeys,
        protects: keyHasPendingProtection,
      });
  setActiveFollowerDemand(demand ?? null);
  const wanted = (): ReadonlySet<string> => fixedKeys ?? demand!.wanted();
  const transport = panelReplicationTransport(
    replicationChannelName(opts.principalId),
    selfId,
    opts.eligible && !keys,
    wanted,
    (message) => {
      if (stopped || elected) return;
      const held = wanted();
      applyUpdatesToStore(message.updates.filter(({ key }) => held.has(key)));
    },
  );
  const restoreReleased = (
    current: () => boolean,
    then: (restored: boolean) => void,
  ) => {
    demand?.hold();
    const pending = demand ? [...demand.released()] : [];
    if (!pending.length) {
      then(true);
      return;
    }
    void restoreFollowerKeys(pending, current, () =>
      followerRestoreReady(opts.principalId),
    ).then((restored) => {
      if (restored) demand?.restored(pending);
      then(restored);
    });
  };
  const soloCurrent = () =>
    !stopped && !elected && !isElectedSyncHost() && !follower?.synced();
  const electedCurrent = () => !stopped && isElectedSyncHost();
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
      if (soloCurrent()) restoreReleased(soloCurrent, goSolo);
    }, SOLO_FALLBACK_MS);
  };
  const goSolo = (restored: boolean) => {
    if (!restored) {
      if (soloCurrent()) armSoloFallback();
      else if (follower?.synced() && !elected) demand?.follow();
      return;
    }
    if (soloCurrent()) {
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
    } else if (follower?.synced() && !elected) demand?.follow();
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
          persistence.discardSkipped();
          (useInboxStore.getState() as any)._setIDBWrite(
            persistence.followerWrite,
          );
          setActionTee(followerActionTee(channel, selfId));
          scopeView?.startFollowing();
          markInboxAuthoritative(opts.principalId);
          demand?.follow();
          retention.soon();
        } else {
          scopeView?.stopFollowing(false);
          setDeferredSharedCacheSource("joining");
          armSoloFallback();
        }
      },
      details,
      wanted,
      () => {
        if (elected || useInboxStore.getState().syncRole !== "host") return;
        setRole("follower");
        useInboxStore.getState().demoteScopeReplica(true);
      },
    );
    armSoloFallback();
  };

  const becomeElectedHost = () => {
    if (stopped || !isElectedSyncHost()) return;
    if (soloTimer) clearTimeout(soloTimer);
    const retry = () => {
      promotionRetry = setTimeout(becomeElectedHost, 1000);
    };
    restoreReleased(electedCurrent, (restored) => {
      if (!electedCurrent()) return;
      if (!restored) {
        retry();
        return;
      }
      void promoteScopeReplica({
        principal: opts.principalId,
        current: () => !stopped && isElectedSyncHost(),
        finish: finishPromotion,
        retry,
      });
    });
  };
  const finishPromotion = (
    previousDocs: ReturnType<typeof useInboxStore.getState>["docs"],
  ) => {
    if (stopped || !isElectedSyncHost()) return;
    elected = true;
    demand?.stop();
    setActiveFollowerDemand(null);
    if (useInboxStore.getState().syncRole === "host")
      getStorePersistence().sqliteInvalidateCursor();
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
        transport.activateHost((added) =>
          demandSnapshotFor(host, useInboxStore.getState, added),
        );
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
    if (details)
      stopArchivedDocs = watchArchivedDocs(details.report, previousDocs);
  };

  const retention = startTimedDocRetention(
    useInboxStore.getState,
    () => !stopped && detailAccountIsCurrent(account) && !!details?.canSweep(),
    () => details?.ownsDisk() === true,
  );
  setDeferredSharedCacheSource("joining");
  startFollower();

  const stop = (opts?: { accountReset?: boolean }) => {
    if (stopped) return;
    stopped = true;
    retention.stop();
    scopeView?.stop();
    stopArchivedDocs?.();
    if (soloTimer) clearTimeout(soloTimer);
    clearTimeout(promotionRetry);
    demand?.stop();
    setActiveFollowerDemand(null);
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
    status: () => ({
      principalId: opts.principalId,
      role: useInboxStore.getState().syncRole,
      elected,
      holdsLock: lock.held(),
      synced: follower?.synced() ?? false,
      selfId,
    }),
  };
  if (typeof window !== "undefined")
    Reflect.set(window, "__syncReplication", running.status);
  if (opts.eligible && !keys) lock.request(() => stopped, becomeElectedHost);
  return stop;
}
