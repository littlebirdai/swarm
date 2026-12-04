import { getStoreRuntime } from "../store-runtime";
import type { InboxStoreState } from "../inbox-store";
import {
  sessionIdsWithPending,
  holdOverlayFacts,
  type SessionsProjectionSlot,
  type InboxProjectionStamp,
} from "../inbox/state/held-overlay-facts";
import { sync } from "../mutative-middleware";
import { isDraft, original } from "mutative";
import {
  overlayRowUnchanged,
  mergeOverlayFacts,
  expireOmittedInboxLeases,
} from "../inbox-overlay-facts";
import { isForeignRow, workingSetRowOf } from "../inbox/utils/row-adapters";
import { monotonicNow } from "../sync-activity";
import { isDetailPinned } from "@codecast/inbox/detail-rows";
import { holdsUnsentComment } from "../store-eviction";
import { dropDetailsOfRemovedParents } from "../scope-subscriptions";
import { claimsViewer } from "../inbox/utils/session-classify";
import type { PendingEntry } from "../sync-protocol";

export type ReplicationDraft = Pick<
  InboxStoreState,
  | "currentUser"
  | "liveInboxIdList"
  | "liveInboxIds"
  | "pending"
  | "sessions"
  | "sessionsProjection"
  | "teamInboxIdSnapshot"
  | "teamInboxIds"
>;

export type ReplicationSliceDeps = {
  retiredAckTs: ReadonlyMap<string, number>;
};

export type OpsRailBadge = { n: number; words: string };

export type ReplicationSliceState = {
  sessionsProjection: Record<string, SessionsProjectionSlot>;
  opsRailBadge: OpsRailBadge | null;
  livenessHeldAt: number | null;
  livenessHoldSeq: number;
};

export type ReplicationSliceActions = {
  holdLiveness: (at: number) => void;
  releaseLiveness: (seq: number) => void;
  applyInboxLivenessPayload: (scopeKey: string, payload: any) => void;
  applyReplicatedProjection: (
    slots: Record<string, SessionsProjectionSlot>,
  ) => void;
  applyReplicatedFields: (
    key: string,
    fields: Record<string, Record<string, unknown>>,
    ts?: number,
    release?: Record<string, Record<string, unknown>>,
  ) => void;
  protectReplicatedWrite: (
    key: string,
    entries: Array<{
      id: string;
      field: string;
      value: unknown;
      ts?: number;
      ack?: unknown;
    }>,
  ) => void;
  _applyReplicatedRemovals: (key: string, ids: string[]) => void;
  setLiveInboxIds: (ids: string[]) => void;
  setOpsRailBadge: (badge: OpsRailBadge) => void;
  setTeamInboxIds: (ids: string[], teamId: string | null) => void;
  clearDisownedClaims: (ids: string[]) => void;
};

export type ReplicationSlice = ReplicationSliceState & ReplicationSliceActions;

function sameLockValue(a: unknown, b: unknown): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      typeof a === "object" &&
      typeof b === "object" &&
      JSON.stringify(a) === JSON.stringify(b))
  );
}

export function fieldLockTs(draft: any, key: string): number {
  const pending = draft.pending[key];
  return pending?.type === "field" && typeof pending.ts === "number"
    ? pending.ts
    : 0;
}

function fieldLockEntry(
  value: unknown,
  ts: number,
  ack?: unknown,
): PendingEntry {
  return (
    ack ? { type: "field", value, ts, ack } : { type: "field", value, ts }
  ) as PendingEntry;
}

export function createReplicationSlice(
  set: any,
  get: () => InboxStoreState,
  deps: ReplicationSliceDeps,
): ReplicationSlice {
  return {
    sessionsProjection: {},
    opsRailBadge: null,
    livenessHeldAt: null,
    livenessHoldSeq: 0,
    holdLiveness: (at: number) => {
      const { livenessHeldAt, livenessHoldSeq } = get();
      set({
        livenessHeldAt:
          livenessHeldAt == null ? at : Math.min(livenessHeldAt, at),
        livenessHoldSeq: livenessHoldSeq + 1,
      });
    },
    releaseLiveness: (seq: number) => {
      const { livenessHeldAt, livenessHoldSeq } = get();
      if (livenessHeldAt == null || seq !== livenessHoldSeq) return;
      set({ livenessHeldAt: null });
      getStoreRuntime().tickCoarseClocks();
    },
    applyInboxLivenessPayload: sync(function (
      this: ReplicationDraft,
      scopeKey: string,
      payload: any,
    ) {
      const liveness = payload?.liveness ?? payload;
      if (!liveness || typeof liveness !== "object") return;
      const stamps: Record<string, InboxProjectionStamp> = {};
      const held: Record<string, Record<string, unknown>> = {};
      const collection = this.sessions;
      const baseSessions = isDraft(collection)
        ? (original(collection) ?? collection)
        : collection;
      const lockedIds = sessionIdsWithPending(
        isDraft(this.pending) ? original(this.pending) : this.pending,
      );
      for (const id in liveness) {
        const row = liveness[id];
        if (!row || typeof row !== "object") continue;
        if (row.bucket !== undefined) {
          stamps[id] = {
            bucket: row.bucket,
            work_state: row.work_state,
            asking: !!row.asking,
            below_fold: !!row.below_fold,
            bucket_stale_at: row.bucket_stale_at ?? null,
            stale_bucket: row.stale_bucket ?? null,
          };
        }
        const base = baseSessions[id];
        if (
          base &&
          !lockedIds.has(id) &&
          overlayRowUnchanged(
            base as Record<string, unknown>,
            row as Record<string, unknown>,
          )
        )
          continue;
        const target = collection[id] as Record<string, unknown> | undefined;
        if (!target) {
          held[id] = row as Record<string, unknown>;
          continue;
        }
        this.pending = mergeOverlayFacts(
          target,
          row as Record<string, unknown>,
          this.pending,
        );
      }
      holdOverlayFacts(scopeKey, held);
      const projection = payload?.projection;
      if (projection && typeof projection === "object") {
        expireOmittedInboxLeases(
          collection,
          baseSessions,
          liveness,
          projection,
          isForeignRow,
          workingSetRowOf,
        );
        this.sessionsProjection[scopeKey] = {
          v: typeof projection.v === "number" ? projection.v : 0,
          epoch: typeof projection.epoch === "number" ? projection.epoch : 0,
          receivedAtMono: monotonicNow(),
          tally: projection.tally,
          set_digest: projection.set_digest ?? null,
          truncated: Array.isArray(projection.truncated)
            ? projection.truncated
            : [],
          stamps,
        };
      }
    }),
    applyReplicatedProjection: sync(function (
      this: ReplicationDraft,
      slots: Record<string, SessionsProjectionSlot>,
    ) {
      if (!slots || typeof slots !== "object") return;
      const receivedAtMono = monotonicNow();
      for (const scopeKey in slots) {
        const slot = slots[scopeKey];
        if (!slot || typeof slot !== "object") continue;
        this.sessionsProjection[scopeKey] = { ...slot, receivedAtMono };
      }
    }),
    applyReplicatedFields: sync(function (
      this: ReplicationDraft,
      key: string,
      fields: Record<string, Record<string, unknown>>,
      ts: number = Date.now(),
      release?: Record<string, Record<string, unknown>>,
    ) {
      const rows = (this as any)[key] as Record<string, any> | undefined;
      if (!rows) return;
      for (const id in fields) {
        const row = rows[id];
        if (!row) continue;
        for (const [field, value] of Object.entries(fields[id])) {
          if (release?.[id] && field in release[id]) {
            const refused = release[id][field];
            const rk = `${key}:${id}:${field}`;
            const held = this.pending[rk] as any;
            const mirrored =
              held?.type === "field" && sameLockValue(held.value, refused);
            if (
              !mirrored &&
              (held?.type === "field" || !sameLockValue(row[field], refused))
            )
              continue;
            if (mirrored) delete this.pending[rk];
            if (value === undefined) delete row[field];
            else row[field] = value;
            continue;
          }
          const k = `${key}:${id}:${field}`;
          const prev = this.pending[k] as any;
          const locked = prev?.type === "field";
          if (locked && fieldLockTs(this, k) > ts) continue;
          if (!locked && (deps.retiredAckTs.get(k) ?? -Infinity) >= ts)
            continue;
          if (
            field === "inbox_killed_at" &&
            value == null &&
            typeof row[field] === "number" &&
            row[field] >= ts
          )
            continue;
          if (
            !locked &&
            value !== undefined &&
            sameLockValue(row[field], value)
          )
            continue;
          if (value === undefined) delete row[field];
          else row[field] = value;
          const ack =
            locked && prev.ack && sameLockValue(prev.value, value)
              ? prev.ack
              : undefined;
          this.pending[k] = fieldLockEntry(value, ts, ack);
        }
      }
    }),
    protectReplicatedWrite: sync(function (
      this: ReplicationDraft,
      key: string,
      entries: Array<{
        id: string;
        field: string;
        value: unknown;
        ts?: number;
        ack?: unknown;
      }>,
    ) {
      const rows = (this as any)[key] as Record<string, any> | undefined;
      if (!rows) return;
      const now = Date.now();
      for (const { id, field, value, ts = now, ack } of entries) {
        const row = rows[id];
        if (!row) continue;
        if (!sameLockValue(row[field], value)) continue;
        this.pending[`${key}:${id}:${field}`] = fieldLockEntry(value, ts, ack);
      }
    }),
    _applyReplicatedRemovals: sync(function (
      this: ReplicationDraft,
      key: string,
      ids: string[],
    ) {
      const table = (this as any)[key];
      if (!table) return;
      const removed: string[] = [];
      for (const id of ids) {
        if (this.pending[`${key}:${id}`]?.type === "include") continue;
        if (isDetailPinned(key, id)) continue;
        if (holdsUnsentComment(table[id])) continue;
        if (table[id] !== undefined) {
          delete table[id];
          removed.push(id);
        }
      }
      if (removed.length > 0) dropDetailsOfRemovedParents(this, key, removed);
    }),
    setLiveInboxIds: sync(function (this: ReplicationDraft, ids: string[]) {
      this.liveInboxIds = new Set(ids);
      this.liveInboxIdList = ids;
    }),
    setOpsRailBadge: sync(function (
      this: Pick<InboxStoreState, "opsRailBadge">,
      badge: OpsRailBadge,
    ) {
      if (
        this.opsRailBadge?.n === badge.n &&
        this.opsRailBadge.words === badge.words
      )
        return;
      this.opsRailBadge = { n: badge.n, words: badge.words };
    }),
    setTeamInboxIds: sync(function (
      this: ReplicationDraft,
      ids: string[],
      teamId: string | null,
    ) {
      this.teamInboxIds = new Set(ids);
      this.teamInboxIdSnapshot = { team_id: teamId ?? null, ids };
    }),
    clearDisownedClaims: sync(function (this: ReplicationDraft, ids: string[]) {
      const meId = this.currentUser?._id?.toString?.();
      if (!meId) return;
      for (const id of ids) {
        const s = this.sessions[id];
        if (!s || !claimsViewer(s, meId)) continue;
        s.owned_by_me = false;
        s.owner_user_id = null;
      }
    }),
  };
}
