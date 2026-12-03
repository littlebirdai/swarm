import { getStoreRuntime } from "../store-runtime";
import type { InboxStoreState, InboxSession } from "../inbox-store";
import { action, sync } from "../mutative-middleware";
import { dropCachedMessages } from "../store-eviction";
import { broadcastGesture, type BridgedField } from "../gesture-bridge";
import { bridgeUserId } from "../inbox/utils/viewer-id";
import { BLOCKED_REVIVE_TTL_MS, convHasPendingSend } from "../inbox-overlays";
import { isSessionHidden } from "../inbox/utils/session-classify";
import { declareViewNav } from "../view-nav";
import {
  setDismissedView,
  recordCurrentConversationPointer,
} from "./navigation-slice";
import { nestParentIdOf } from "@codecast/convex/convex/ccAccountsShared";
import {
  nextSessionPastRemoved,
  computeVisualOrder,
} from "../inbox/view/inbox-visual-order";
import { syncActiveInboxTabPath } from "./tabs-slice";
import type { UserRest } from "@codecast/inbox/inboxProjection";
import { isOrphanOrSubagent } from "@codecast/inbox/inboxMembership";
import { cascadeTakesDownRow } from "@codecast/inbox/closedSession";
import { isForeignSession } from "@codecast/org/live-entities";
import { isConvexId } from "@codecast/entities";
import {
  closeSetsAside,
  closeFactsOf,
  nestedInFlightOf,
} from "../session-close";

type HideResult = {
  hidden: string[];
  forgotten: string[];
  writes: Record<
    string,
    Partial<Record<BridgedField, number | boolean | null>>
  >;
  ts: number;
};

export type SessionTriageDraft = Pick<
  InboxStoreState,
  | "_lastViewedAt"
  | "_seenMessageCount"
  | "_seenUpToAt"
  | "activeTabId"
  | "blockedReviveRequestedAt"
  | "bucketAssignments"
  | "buckets"
  | "clientState"
  | "clientStateInitialized"
  | "collapsedSections"
  | "conversations"
  | "currentConversation"
  | "currentSessionId"
  | "currentUser"
  | "inlineImageConversationIds"
  | "lastFocusedConversationId"
  | "messageCacheBytes"
  | "messageCacheBytesByConversation"
  | "messages"
  | "pagination"
  | "pending"
  | "pendingHighlightQuery"
  | "pendingMessages"
  | "pendingNavigateId"
  | "pendingScrollToMessageId"
  | "pendingScrollToMessageTimestamp"
  | "pendingSessionCreates"
  | "queuedMessages"
  | "recentVisits"
  | "sessions"
  | "sessionsWithQueuedMessages"
  | "showMySessions"
  | "sidePanelSessionId"
  | "tabs"
  | "userMessages"
  | "viewingDismissedId"
>;

export type SessionTriageSliceState = {};

export type SessionTriageSliceActions = {
  stashSession: (
    id: string,
    opts?: {
      hidden?: boolean;
    },
  ) => void;
  killSession: (id: string) => void;
  closeSession: (id: string) =>
    | {
        aside: string[];
      }
    | undefined;
  closeSessions: (ids: string[]) =>
    | {
        aside: string[];
      }
    | undefined;
  deleteSession: (id: string) => void;
  killSessions: (ids: string[]) => void;
  markSessionsDismissed: (ids: string[]) => void;
  markBlockedAcknowledged: (ids: string[]) => void;
  markBlockedReviveRequested: (ids: string[]) => void;
  clearBlockedReviveRequested: (ids: string[]) => void;
  restoreSession: (id: string) => void;
  snoozeSession: (id: string, until: number) => void;
  wakeSnoozedSession: (id: string) => void;
  deferSession: (id: string) => void;
  setSessionRest: (id: string, rest: UserRest) => void;
  markKilling: (id: string) => void;
};

export type SessionTriageSlice = SessionTriageSliceState &
  SessionTriageSliceActions;

function hideSessionInDraft(
  draft: any,
  id: string,
  mode: "stash" | "kill",
  now: number = Date.now(),
  stashHidden = false,
  close = false,
): HideResult {
  const field = mode === "kill" ? "inbox_dismissed_at" : "inbox_stashed_at";
  const stashHiddenValue = mode === "stash" && stashHidden ? true : null;
  const sessionValues = Object.values(draft.sessions) as InboxSession[];
  const directIds = sessionValues
    .filter((s) => s._id !== id && nestParentIdOf(s) === id)
    .map((s) => s._id);
  const directSet = new Set(directIds);
  const groupIds =
    mode === "kill"
      ? [
          ...directIds,
          ...sessionValues
            .filter(
              (s) =>
                s._id !== id &&
                !directSet.has(s._id) &&
                directSet.has(nestParentIdOf(s) ?? ""),
            )
            .map((s) => s._id),
        ]
      : directIds;
  const childIds =
    mode === "stash"
      ? groupIds.filter((cid) => !isOrphanOrSubagent(draft.sessions[cid]))
      : close
        ? groupIds.filter((cid) =>
            cascadeTakesDownRow(draft.sessions[cid], field, {
              forceKill: true,
              close: true,
              queued: !!draft.sessions[cid]?.has_pending,
            }),
          )
        : groupIds;
  const allIds = [id, ...childIds];
  const me = draft.currentUser?._id?.toString?.();
  const hidden: string[] = [];
  const forgotten: string[] = [];
  const writes: HideResult["writes"] = {};
  const newSessionId = sessionPastRemoved(draft, [id, ...groupIds]);
  for (const sid of allIds) {
    const ownerSess = draft.sessions[sid];
    const isForeign =
      !!ownerSess && isForeignSession(ownerSess, draft.conversations[sid], me);
    if (!isConvexId(sid) || isForeign) {
      delete draft.sessions[sid];
      delete draft.conversations[sid];
      dropCachedMessages(draft, sid);
      forgotten.push(sid);
      continue;
    }
    hidden.push(sid);
    const sess = draft.sessions[sid];
    const wasPinned = sess?.is_pinned;
    const wrote: Partial<Record<BridgedField, number | boolean | null>> = {
      [field]: now,
    };
    if (sess) {
      sess[field] = now;
      if (sess.inbox_snoozed_until) sess.inbox_snoozed_until = null;
      if (mode === "kill" && sess.inbox_stashed_at) {
        sess.inbox_stashed_at = null;
        wrote.inbox_stashed_at = null;
      }
      if (mode === "stash" || sess.inbox_stash_hidden) {
        sess.inbox_stash_hidden = stashHiddenValue;
        wrote.inbox_stash_hidden = stashHiddenValue;
      }
      if (wasPinned) {
        sess.is_pinned = false;
        sess.inbox_pinned_at = null;
        wrote.is_pinned = false;
        wrote.inbox_pinned_at = null;
      }
    }
    const conv = draft.conversations[sid];
    if (conv) {
      conv[field] = now;
      if (conv.inbox_snoozed_until) conv.inbox_snoozed_until = null;
      if (mode === "kill" && conv.inbox_stashed_at) {
        conv.inbox_stashed_at = null;
        wrote.inbox_stashed_at = null;
      }
      if (mode === "stash" || conv.inbox_stash_hidden) {
        conv.inbox_stash_hidden = stashHiddenValue;
        wrote.inbox_stash_hidden = stashHiddenValue;
      }
      if (wasPinned) {
        conv.inbox_pinned_at = null;
        wrote.inbox_pinned_at = null;
      }
    }
    if (mode === "kill") {
      for (const coll of ["sessions", "conversations"]) {
        const key = `${coll}:${sid}:inbox_killed_at`;
        const lock = draft.pending[key];
        if (lock?.type === "field" && lock.value == null)
          delete draft.pending[key];
      }
    }
    writes[sid] = wrote;
  }
  advanceSelection(draft, newSessionId);
  return { hidden, forgotten, writes, ts: now };
}

function sessionPastRemoved(draft: any, removedIds: string[]): string | null {
  if (!draft.currentSessionId || !removedIds.includes(draft.currentSessionId))
    return draft.currentSessionId;
  const next = nextSessionPastRemoved(
    computeVisualOrder(draft),
    draft.currentSessionId,
    new Set(removedIds),
  );
  return next?._id ?? null;
}

function advanceSelection(draft: any, newSessionId: string | null) {
  declareViewNav("gesture");
  draft.currentSessionId = newSessionId;
  recordCurrentConversationPointer(draft, newSessionId ?? undefined);
  syncActiveInboxTabPath(draft, newSessionId);
}

function closeInDraft(
  draft: any,
  ids: string[],
): {
  aside: string[];
} {
  const now = Date.now();
  const rows = Object.values(draft.sessions) as InboxSession[];
  const aside = ids.filter((id) => {
    const row = draft.sessions[id] ?? draft.conversations[id];
    return (
      !!row &&
      closeSetsAside(
        closeFactsOf(
          row,
          0,
          now,
          convHasPendingSend(draft.pendingMessages?.[id], now),
          nestedInFlightOf(rows, id, now),
        ),
      )
    );
  });
  const merge = (mode: "stash" | "kill", list: string[]) => {
    const merged: HideResult = {
      hidden: [],
      forgotten: [],
      writes: {},
      ts: now,
    };
    for (const id of list) {
      const r = hideSessionInDraft(
        draft,
        id,
        mode,
        now,
        false,
        mode === "kill",
      );
      merged.hidden.push(...r.hidden);
      merged.forgotten.push(...r.forgotten);
      Object.assign(merged.writes, r.writes);
      if (mode === "kill") {
        for (const sid of r.hidden) {
          if (draft.sessions[sid]) draft.sessions[sid].inbox_closed_at = now;
          if (draft.conversations[sid])
            draft.conversations[sid].inbox_closed_at = now;
          if (r.writes[sid]) r.writes[sid].inbox_closed_at = now;
        }
      }
    }
    announceHide(draft, mode, merged);
  };
  if (aside.length < ids.length) getStoreRuntime().soundKill();
  else getStoreRuntime().soundDismiss();
  merge("stash", aside);
  merge(
    "kill",
    ids.filter((id) => !aside.includes(id)),
  );
  return { aside };
}

function announceHide(
  draft: any,
  mode: "stash" | "kill",
  result: HideResult,
  stashHidden = false,
) {
  if (result.hidden.length === 0 && result.forgotten.length === 0) return;
  broadcastGesture(
    {
      kind: "hide",
      mode,
      ...(stashHidden ? { hidden: true } : {}),
      ids: result.hidden,
      ...(result.forgotten.length ? { forget: result.forgotten } : {}),
      writes: result.writes,
      ts: result.ts,
    },
    bridgeUserId(draft),
  );
}

function setSessionSnoozeInDraft(
  draft: SessionTriageDraft,
  id: string,
  until: number,
) {
  if (!Number.isFinite(until) || until <= 0)
    throw new Error("Invalid snooze time");
  const session = draft.sessions[id] ?? draft.conversations[id];
  if (
    !session ||
    session.inbox_killed_at ||
    !isConvexId(id) ||
    isForeignSession(
      session,
      draft.conversations[id],
      draft.currentUser?._id?.toString(),
    )
  )
    return false;
  for (const row of [draft.sessions[id], draft.conversations[id]]) {
    if (!row) continue;
    row.inbox_snoozed_until = until;
    row.inbox_stashed_at = null;
    row.inbox_dismissed_at = null;
    row.inbox_pinned_at = null;
    if ("is_pinned" in row) row.is_pinned = false;
  }
  return true;
}

export function clearSessionSnoozeInDraft(
  draft: Pick<SessionTriageDraft, "sessions" | "conversations">,
  id: string,
) {
  for (const row of [draft.sessions[id], draft.conversations[id]]) {
    if (row?.inbox_snoozed_until) row.inbox_snoozed_until = null;
  }
}

export function createSessionTriageSlice(): SessionTriageSlice {
  return {
    stashSession: action(function (
      this: SessionTriageDraft,
      id: string,
      opts?: {
        hidden?: boolean;
      },
    ) {
      getStoreRuntime().soundDismiss();
      const hidden = !!opts?.hidden;
      announceHide(
        this,
        "stash",
        hideSessionInDraft(this, id, "stash", Date.now(), hidden),
        hidden,
      );
    }),
    killSession: action(function (this: SessionTriageDraft, id: string) {
      getStoreRuntime().soundKill();
      announceHide(this, "kill", hideSessionInDraft(this, id, "kill"));
    }),
    closeSession: action(function (this: SessionTriageDraft, id: string) {
      return closeInDraft(this, [id]);
    }),
    closeSessions: action(function (this: SessionTriageDraft, ids: string[]) {
      if (ids.length === 0) return;
      return closeInDraft(this, ids);
    }),
    deleteSession: action(function (this: SessionTriageDraft, id: string) {
      advanceSelection(this, sessionPastRemoved(this, [id]));
      delete this.sessions[id];
      delete this.conversations[id];
      dropCachedMessages(this, id);
      delete this.pendingMessages[id];
      broadcastGesture(
        { kind: "forget", ids: [id], ts: Date.now() },
        bridgeUserId(this),
      );
    }),
    killSessions: action(function (this: SessionTriageDraft, ids: string[]) {
      if (ids.length === 0) return;
      getStoreRuntime().soundKill();
      const now = Date.now();
      const merged: HideResult = {
        hidden: [],
        forgotten: [],
        writes: {},
        ts: now,
      };
      for (const id of ids) {
        const r = hideSessionInDraft(this, id, "kill", now);
        merged.hidden.push(...r.hidden);
        merged.forgotten.push(...r.forgotten);
        Object.assign(merged.writes, r.writes);
      }
      announceHide(this, "kill", merged);
    }),
    markSessionsDismissed: sync(function (
      this: SessionTriageDraft,
      ids: string[],
    ) {
      const now = Date.now();
      const stamped: string[] = [];
      for (const id of ids) {
        const sess = this.sessions[id];
        if (sess && !sess.inbox_dismissed_at) {
          sess.inbox_dismissed_at = now;
          stamped.push(id);
        }
        if (
          this.conversations[id] &&
          !(this.conversations[id] as any).inbox_dismissed_at
        ) {
          (this.conversations[id] as any).inbox_dismissed_at = now;
        }
      }
      if (stamped.length) {
        broadcastGesture(
          { kind: "hide", mode: "kill", ids: stamped, ts: now },
          bridgeUserId(this),
        );
      }
    }),
    markBlockedAcknowledged: sync(function (
      this: SessionTriageDraft,
      ids: string[],
    ) {
      for (const id of ids) {
        const sess = this.sessions[id];
        if (sess) {
          sess.pending_api_error = false;
          sess.pending_api_error_kind = null;
          sess.pending_api_error_at = null;
        }
        const conv = this.conversations[id] as any;
        if (conv) {
          conv.pending_api_error = false;
          conv.pending_api_error_kind = null;
          conv.pending_api_error_at = null;
        }
      }
    }),
    markBlockedReviveRequested: sync(function (
      this: SessionTriageDraft,
      ids: string[],
    ) {
      const now = Date.now();
      for (const [id, at] of Object.entries(this.blockedReviveRequestedAt)) {
        if (now - at > BLOCKED_REVIVE_TTL_MS)
          delete this.blockedReviveRequestedAt[id];
      }
      for (const id of ids) this.blockedReviveRequestedAt[id] = now;
    }),
    clearBlockedReviveRequested: sync(function (
      this: SessionTriageDraft,
      ids: string[],
    ) {
      for (const id of ids) delete this.blockedReviveRequestedAt[id];
    }),
    restoreSession: action(function (this: SessionTriageDraft, id: string) {
      const now = Date.now();
      const childIds = Object.values(
        this.sessions as Record<string, InboxSession>,
      )
        .filter((s) => isSessionHidden(s) && s.parent_conversation_id === id)
        .map((s) => s._id);
      const allIds = [id, ...childIds];
      for (const sid of allIds) {
        if (this.sessions[sid]) {
          this.sessions[sid].inbox_dismissed_at = null;
          this.sessions[sid].inbox_stashed_at = null;
          this.sessions[sid].inbox_snoozed_until = null;
          this.sessions[sid].inbox_killed_at = null;
        }
        const conv = this.conversations[sid] as any;
        if (conv) {
          conv.inbox_dismissed_at = null;
          conv.inbox_stashed_at = null;
          conv.inbox_snoozed_until = null;
          conv.inbox_killed_at = null;
        }
      }
      declareViewNav("gesture");
      this.currentSessionId = id;
      setDismissedView(this, null);
      recordCurrentConversationPointer(this, id);
      broadcastGesture(
        { kind: "restore", ids: allIds, ts: now },
        bridgeUserId(this),
      );
    }),
    snoozeSession: action(function (
      this: SessionTriageDraft,
      id: string,
      until: number,
    ) {
      const ids = [
        id,
        ...Object.values(this.sessions)
          .filter((row) => nestParentIdOf(row) === id)
          .map((row) => row._id),
      ];
      const next = nextSessionPastRemoved(
        computeVisualOrder(this),
        id,
        new Set(ids),
      );
      if (!setSessionSnoozeInDraft(this, id, until)) return;
      for (const sid of ids.slice(1)) setSessionSnoozeInDraft(this, sid, until);
      if (ids.includes(this.currentSessionId ?? "")) {
        declareViewNav("gesture");
        this.currentSessionId = next?._id ?? null;
        recordCurrentConversationPointer(this, next?._id);
        syncActiveInboxTabPath(this, next?._id ?? null);
      }
      if (ids.includes(this.viewingDismissedId ?? ""))
        setDismissedView(this, null);
      if (ids.includes(this.sidePanelSessionId ?? ""))
        this.sidePanelSessionId = next?._id ?? null;
    }),
    wakeSnoozedSession: action(function (this: SessionTriageDraft, id: string) {
      const now = Math.floor(Date.now() / 60000) * 60000;
      if (!setSessionSnoozeInDraft(this, id, now)) return;
      for (const sid of Object.values(this.sessions)
        .filter((row) => nestParentIdOf(row) === id && row.inbox_snoozed_until)
        .map((row) => row._id)) {
        setSessionSnoozeInDraft(this, sid, now);
      }
    }),
    deferSession: action(function (this: SessionTriageDraft, id: string) {
      const now = Date.now();
      clearSessionSnoozeInDraft(this, id);
      if (this.sessions[id]) {
        this.sessions[id].is_deferred = true;
        this.sessions[id].inbox_deferred_at = now;
      }
      if (this.conversations[id])
        (this.conversations[id] as any).inbox_deferred_at = now;
    }),
    setSessionRest: action(function (
      this: SessionTriageDraft,
      id: string,
      rest: UserRest,
    ) {
      const now = Date.now();
      clearSessionSnoozeInDraft(this, id);
      if (this.sessions[id]) {
        this.sessions[id].user_rest = rest;
        this.sessions[id].inbox_rest = rest;
        this.sessions[id].inbox_rest_at = now;
      }
      if (this.conversations[id]) {
        (this.conversations[id] as any).inbox_rest = rest;
        (this.conversations[id] as any).inbox_rest_at = now;
      }
    }),
    markKilling: action(function (this: SessionTriageDraft, id: string) {
      let newSessionId = this.currentSessionId;
      if (this.currentSessionId === id) {
        const next = nextSessionPastRemoved(
          computeVisualOrder(this),
          id,
          new Set([id]),
        );
        newSessionId = next?._id ?? null;
      }
      delete this.sessions[id];
      broadcastGesture(
        { kind: "forget", ids: [id], scope: "session-row", ts: Date.now() },
        bridgeUserId(this),
      );
      declareViewNav("gesture");
      this.currentSessionId = newSessionId;
      recordCurrentConversationPointer(this, newSessionId ?? undefined);
      syncActiveInboxTabPath(this, newSessionId);
    }),
  };
}
