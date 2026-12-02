import { reconcileFavoritesWithLocks } from "../inbox/view/inbox-favorites";
import type { SyncOpts, InboxStoreState, PublicShareKind } from "../inboxStore";
import { action } from "../mutativeMiddleware";
import { clearSessionSnoozeInDraft } from "./session-triage-slice";
import { broadcastGesture } from "../gestureBridge";
import { bridgeUserId } from "../inbox/utils/viewer-id";
import { isNestedIdentity } from "@codecast/inbox/inboxMembership";
import {
  isFavoriteInStore,
  withFavoriteMembership,
} from "../inbox/view/inbox-favorites";
import { patchConversationRows } from "../inbox/state/conversation-row-writes";

export type SessionMarksDraft = Pick<
  InboxStoreState,
  "bookmarks" | "conversations" | "favorites" | "sessions"
>;

export type SessionMarksSliceState = {};

export type SessionMarksSliceActions = {
  pinSession: (id: string) => void;
  adoptSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  setSessionCharacter: (
    id: string,
    next: {
      avatar?: string | null;
      name?: string | null;
    },
  ) => void;
  setSessionCharacters: (
    entries: Array<{
      id: string;
      avatar?: string | null;
      name?: string | null;
    }>,
  ) => void;
  toggleFavorite: (id: string) => void;
  toggleBookmark: (conversationId: string, messageId: string) => void;
  dismissBrowserPaneOffer: (id: string, at: number) => void;
  setPrivacy: (id: string, isPrivate: boolean) => void;
  setShareLink: (id: string, token: string | null) => void;
  setObjectShareLink: (
    kind: PublicShareKind,
    id: string,
    token: string | null,
  ) => void;
  setTeamVisibility: (
    id: string,
    visibility: "summary" | "full" | null,
  ) => void;
};

export const SESSION_MARKS_SYNC_OPTS: Record<string, SyncOpts> = {
  favorites: {
    kind: "list",
    normalize: (list: any, state: any) =>
      reconcileFavoritesWithLocks(list ?? [], state),
  },
};

export type SessionMarksSlice = SessionMarksSliceState &
  SessionMarksSliceActions;

function writeCharacterInDraft(
  draft: SessionMarksDraft,
  id: string,
  next: {
    avatar?: string | null;
    name?: string | null;
  },
) {
  for (const row of [draft.sessions[id], draft.conversations[id]] as Array<
    Record<string, unknown> | undefined
  >) {
    if (!row) continue;
    if (next.avatar !== undefined) row.character_avatar = next.avatar;
    if (next.name !== undefined) row.character_name = next.name;
  }
}

const SHARE_COLLECTIONS: Record<PublicShareKind, string[]> = {
  doc: ["docs", "docDetails"],
  plan: ["plans"],
  task: ["tasks"],
  call: [],
  project: ["projects"],
  initiative: ["initiatives"],
  decision: ["sessionDecisions", "decisionDetails", "handledDecisions"],
  stack: ["decisionStacks"],
  trigger: ["agentTasks", "foreignTriggers"],
  run: ["workflowRuns"],
  card: ["weeklyCards"],
};

export function createSessionMarksSlice(): SessionMarksSlice {
  return {
    pinSession: action(function (this: SessionMarksDraft, id: string) {
      clearSessionSnoozeInDraft(this, id);
      const newPinned = !this.sessions[id]?.is_pinned;
      const now = Date.now();
      const pinnedAt = newPinned ? now : null;
      if (this.sessions[id]) {
        this.sessions[id].is_pinned = newPinned;
        this.sessions[id].inbox_pinned_at = pinnedAt;
      }
      if (this.conversations[id]) {
        (this.conversations[id] as any).inbox_pinned_at = pinnedAt;
      }
      broadcastGesture(
        { kind: "pin", id, pinned: newPinned, pinnedAt, ts: now },
        bridgeUserId(this),
      );
    }),
    adoptSession: action(function (this: SessionMarksDraft, id: string) {
      const row = this.sessions[id];
      if (!row || !isNestedIdentity(row)) return;
      const now = Date.now();
      row.inbox_adopted_at = now;
      const conv = this.conversations[id] as any;
      if (conv) conv.inbox_adopted_at = now;
    }),
    renameSession: action(function (
      this: SessionMarksDraft,
      id: string,
      title: string,
    ) {
      if (this.sessions[id]) this.sessions[id].title = title;
      if (this.conversations[id]) {
        this.conversations[id].title = title;
        this.conversations[id].title_is_custom = true;
      }
    }),
    setSessionCharacter: action(function (
      this: SessionMarksDraft,
      id: string,
      next: {
        avatar?: string | null;
        name?: string | null;
      },
    ) {
      writeCharacterInDraft(this, id, next);
    }),
    setSessionCharacters: action(function (
      this: SessionMarksDraft,
      entries: Array<{
        id: string;
        avatar?: string | null;
        name?: string | null;
      }>,
    ) {
      for (const e of entries) writeCharacterInDraft(this, e.id, e);
    }),
    toggleFavorite: action(function (this: SessionMarksDraft, id: string) {
      const next = !isFavoriteInStore(this as any, id);
      if (this.sessions[id]) (this.sessions[id] as any).is_favorite = next;
      if (!this.conversations[id]) this.conversations[id] = { _id: id } as any;
      (this.conversations[id] as any).is_favorite = next;
      this.favorites = withFavoriteMembership(
        this.favorites as any[],
        id,
        next,
        this.conversations[id],
      );
    }),
    toggleBookmark: action(function (
      this: SessionMarksDraft,
      conversationId: string,
      messageId: string,
    ) {
      const list = this.bookmarks as any[];
      const idx = list.findIndex((b) => b.message_id === messageId);
      if (idx !== -1) list.splice(idx, 1);
      else
        list.unshift({
          _id: `temp_${messageId}`,
          conversation_id: conversationId,
          message_id: messageId,
          created_at: Date.now(),
        });
    }),
    dismissBrowserPaneOffer: action(function (
      this: SessionMarksDraft,
      id: string,
      at: number,
    ) {
      const apply = (c: any) => {
        if (!c?.browser_pane_offer || c.browser_pane_offer.opened_at) return;
        c.browser_pane_offer = { ...c.browser_pane_offer, opened_at: at };
      };
      apply(this.sessions[id]);
      apply(this.conversations[id]);
    }),
    setPrivacy: action(function (
      this: SessionMarksDraft,
      id: string,
      isPrivate: boolean,
    ) {
      patchConversationRows(this, id, (c) => {
        c.is_private = isPrivate;
        if (isPrivate) c.team_visibility = "private";
      });
    }),
    setShareLink: action(function (
      this: SessionMarksDraft,
      id: string,
      token: string | null,
    ) {
      patchConversationRows(this, id, (c) => {
        c.share_token = token ?? null;
        if (!token) c.profile_pinned_at = undefined;
      });
    }),
    setObjectShareLink: action(function (
      this: SessionMarksDraft,
      kind: PublicShareKind,
      id: string,
      token: string | null,
    ) {
      for (const key of SHARE_COLLECTIONS[kind]) {
        const coll = (this as any)[key] as Record<string, any> | undefined;
        if (!coll) continue;
        for (const row of coll[id]
          ? [coll[id]]
          : Object.values(coll).filter((r: any) => r?._id === id)) {
          row.share_token = token ?? undefined;
        }
      }
    }),
    setTeamVisibility: action(function (
      this: SessionMarksDraft,
      id: string,
      visibility: "summary" | "full" | null,
    ) {
      patchConversationRows(this, id, (c) => {
        c.team_visibility = visibility ?? undefined;
        c.is_private = false;
      });
    }),
  };
}
