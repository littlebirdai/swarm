import type { InboxStoreState } from "../inbox-store";
import { sync } from "../mutative-middleware";
import type { GestureMessage } from "../gesture-bridge";
import { revokeCachedAccess } from "../cache-access";
import { dropRowFieldLocks } from "./sync-cleanup-slice";
import { fieldLockTs } from "./replication-slice";
import { dropCachedMessages } from "../store-eviction";
import { stampSyncAckInDraft, type RetireAckedLock } from "./sync-acks-slice";

export type GestureBridgeDraft = Pick<
  InboxStoreState,
  | "conversations"
  | "currentSessionId"
  | "pending"
  | "pendingMessages"
  | "pendingSessionCreates"
  | "sessions"
>;

export type GestureBridgeSliceDeps = {
  retireAckedLockInDraft: RetireAckedLock;
};

export type GestureBridgeSliceState = {};

export type GestureBridgeSliceActions = {
  applyGestureBridge: (msg: GestureMessage) => void;
};

export type GestureBridgeSlice = GestureBridgeSliceState &
  GestureBridgeSliceActions;

function applyGestureInDraft(
  draft: any,
  msg: GestureMessage,
  retireAckedLock: RetireAckedLock,
) {
  if (msg.kind === "revoke") {
    revokeCachedAccess(draft, dropRowFieldLocks, msg.ids, msg.ts, msg.scope);
    return;
  }
  if (msg.kind === "follow") return;
  const notNewer = (
    coll: "sessions" | "conversations",
    id: string,
    field: string,
    current: unknown,
    ts: number,
  ) => {
    const currentTs = typeof current === "number" ? current : 0;
    return (
      Math.max(currentTs, fieldLockTs(draft, `${coll}:${id}:${field}`)) <= ts
    );
  };
  const transitionNotNewer = (id: string, fields: string[], ts: number) =>
    (["sessions", "conversations"] as const).every((coll) => {
      const row = draft[coll][id];
      return (
        !row ||
        fields.every((field) => notNewer(coll, id, field, row[field], ts))
      );
    });
  const write = (
    coll: "sessions" | "conversations",
    id: string,
    field: string,
    value: any,
  ) => {
    const row = draft[coll][id];
    if (!row) return;
    if (row[field] !== value) row[field] = value;
    draft.pending[`${coll}:${id}:${field}`] = {
      type: "field",
      value,
      ts: msg.ts,
    };
  };
  const acceptTransition = (
    id: string,
    constrained: string[],
    changes: {
      shared?: Record<string, any>;
      sessions?: Record<string, any>;
      conversations?: Record<string, any>;
    },
    opts: {
      exact?: boolean;
    } = {},
  ) => {
    if (!transitionNotNewer(id, constrained, msg.ts)) return false;
    for (const coll of ["sessions", "conversations"] as const) {
      const row = draft[coll][id];
      if (!row) continue;
      const next = {
        ...changes.shared,
        ...(changes[coll] ?? {}),
      };
      if (!opts.exact)
        for (const field of constrained) {
          if (!Object.prototype.hasOwnProperty.call(next, field))
            next[field] = row[field];
        }
      for (const [field, value] of Object.entries(next))
        write(coll, id, field, value);
    }
    return true;
  };
  const forget = (
    ids: string[],
    ts: number,
    scope: "session-row" | "all" = "all",
  ) => {
    for (const fid of ids) {
      if (draft.currentSessionId === fid) continue;
      if (draft.pendingMessages[fid]?.length) continue;
      if (fid in draft.pendingSessionCreates) continue;
      delete draft.sessions[fid];
      dropRowFieldLocks(
        draft,
        fid,
        scope === "session-row" ? ["sessions"] : ["sessions", "conversations"],
      );
      draft.pending[`sessions:${fid}`] = { type: "exclude", ts };
      if (scope === "session-row") continue;
      delete draft.conversations[fid];
      dropCachedMessages(draft, fid);
      delete draft.pendingMessages[fid];
      draft.pending[`conversations:${fid}`] = { type: "exclude", ts };
    }
  };
  if (msg.kind === "forget") {
    forget(msg.ids, msg.ts, msg.scope ?? "all");
    return;
  }
  if (msg.kind === "unforget") {
    for (const entry of msg.rows) {
      for (const coll of ["sessions", "conversations"] as const) {
        const row = entry[coll];
        const key = `${coll}:${entry.id}`;
        const lock = draft.pending[key];
        if (lock?.type === "exclude" && (lock.ts ?? 0) > msg.ts) continue;
        if (!row) {
          if (
            coll === "conversations" &&
            entry.sessions &&
            lock?.type === "exclude"
          )
            delete draft.pending[key];
          continue;
        }
        if (!draft[coll][entry.id]) draft[coll][entry.id] = row;
        draft.pending[key] = { type: "include", ts: msg.ts };
      }
    }
    return;
  }
  if (msg.kind === "hide") {
    if (msg.forget?.length) forget(msg.forget, msg.ts);
    const field =
      msg.mode === "kill" ? "inbox_dismissed_at" : "inbox_stashed_at";
    const constrained = [
      "inbox_dismissed_at",
      "inbox_stashed_at",
      "inbox_stash_hidden",
      "inbox_closed_at",
      "inbox_pinned_at",
    ];
    for (const sid of msg.ids) {
      const wrote = msg.writes?.[sid];
      if (wrote) {
        const { is_pinned, ...shared } = wrote;
        acceptTransition(
          sid,
          constrained,
          {
            shared,
            ...(is_pinned !== undefined ? { sessions: { is_pinned } } : {}),
          },
          { exact: true },
        );
        continue;
      }
      if (
        !acceptTransition(sid, constrained, {
          shared: {
            [field]: msg.ts,
            ...(msg.mode === "kill" ? { inbox_stashed_at: null } : {}),
            inbox_stash_hidden:
              msg.mode === "stash" && msg.hidden ? true : null,
            inbox_pinned_at: null,
          },
          sessions: { is_pinned: false },
        })
      )
        continue;
    }
    return;
  }
  if (msg.kind === "restore") {
    for (const sid of msg.ids) {
      acceptTransition(
        sid,
        [
          "inbox_dismissed_at",
          "inbox_stashed_at",
          "inbox_stash_hidden",
          "inbox_killed_at",
        ],
        {
          shared: {
            inbox_dismissed_at: null,
            inbox_stashed_at: null,
            inbox_stash_hidden: null,
            inbox_killed_at: null,
          },
        },
      );
    }
    return;
  }
  if (msg.kind === "ack") {
    stampSyncAckInDraft(
      draft,
      msg.patches,
      msg.ack,
      msg.sentAt,
      msg.lockIds,
      retireAckedLock,
    );
    return;
  }
  if (msg.kind === "fields") {
    const fields = Object.entries(msg.fields);
    const guardFields = [
      ...(fields.some(
        ([key]) => key === "inbox_dismissed_at" || key === "inbox_stashed_at",
      )
        ? ["inbox_dismissed_at", "inbox_stashed_at"]
        : []),
      ...(fields.some(
        ([key]) => key === "is_pinned" || key === "inbox_pinned_at",
      )
        ? ["inbox_pinned_at"]
        : []),
    ];
    acceptTransition(
      msg.id,
      guardFields,
      {
        shared: Object.fromEntries(
          fields.filter(([key]) => key !== "is_pinned"),
        ),
        sessions: Object.fromEntries(
          fields.filter(([key]) => key === "is_pinned"),
        ),
      },
      { exact: msg.exact === true },
    );
    return;
  }
  acceptTransition(msg.id, ["inbox_pinned_at"], {
    shared: { inbox_pinned_at: msg.pinnedAt },
    sessions: { is_pinned: msg.pinned },
  });
}

export function createGestureBridgeSlice(
  deps: GestureBridgeSliceDeps,
): GestureBridgeSlice {
  return {
    applyGestureBridge: sync(function (
      this: GestureBridgeDraft,
      msg: GestureMessage,
    ) {
      applyGestureInDraft(this, msg, deps.retireAckedLockInDraft);
    }),
  };
}
