import type { InboxStoreState } from "../inboxStore";
import { sync, action } from "../mutativeMiddleware";
import { withoutSecrets } from "@codecast/secrets/secretShapes";
import { isConvexId } from "../../lib/entityLinks";
import { appendOptimisticMessage } from "./messages-slice";

export type DraftsAndQueueDraft = Pick<
  InboxStoreState,
  | "clientState"
  | "conversations"
  | "drafts"
  | "messages"
  | "newSessionHolds"
  | "pendingMessages"
  | "queuedMessages"
  | "sessions"
>;

export type DraftsAndQueueSliceDeps = {
  holdInNew: (draft: InboxStoreState, convId: string) => void;
};

export type DraftsAndQueueSliceState = {
  sessionsWithQueuedMessages: Set<string>;
};

export type DraftsAndQueueSliceActions = {
  setDraft: (id: string, fields: Record<string, any>) => void;
  getDraft: (id: string) => Record<string, any> | undefined;
  setSessionNewProject: (id: string, on: boolean) => void;
  setSessionHasDraft: (id: string, has: boolean) => void;
  moveDraft: (fromId: string, toId: string) => void;
  clearDraft: (id: string) => void;
  clearDraftFinal: (id: string) => void;
  getQueuedMessages: (id: string) => string[];
  setQueuedMessagesFor: (id: string, list: string[]) => void;
  takeQueuedMessage: (id: string) =>
    | {
        content: string;
        clientId: string;
      }
    | undefined;
  setSessionHasQueuedMessages: (sessionId: string, hasQueued: boolean) => void;
};

export type DraftsAndQueueSlice = DraftsAndQueueSliceState &
  DraftsAndQueueSliceActions;

export function dropDraft(draft: DraftsAndQueueDraft, id: string) {
  delete draft.drafts[id];
  if (!draft.clientState.drafts) draft.clientState.drafts = {};
  draft.clientState.drafts[id] = null;
}

export function createDraftsAndQueueSlice(
  set: any,
  get: () => InboxStoreState,
  deps: DraftsAndQueueSliceDeps,
): DraftsAndQueueSlice {
  return {
    setDraft: sync(function (
      this: DraftsAndQueueDraft,
      id: string,
      fields: Record<string, any>,
    ) {
      if (typeof fields.draft_message === "string")
        fields = {
          ...fields,
          draft_message: withoutSecrets(fields.draft_message),
        };
      this.drafts[id] = fields;
      if (!this.clientState.drafts) this.clientState.drafts = {};
      this.clientState.drafts[id] = fields;
    }),
    getDraft: (id: string) => {
      return get().drafts[id];
    },
    setSessionNewProject: sync(function (
      this: DraftsAndQueueDraft,
      id: string,
      on: boolean,
    ) {
      const row = this.sessions[id];
      if (!row || isConvexId(id)) return;
      if (on) row._newProject = true;
      else delete row._newProject;
    }),
    setSessionHasDraft: sync(function (
      this: DraftsAndQueueDraft,
      id: string,
      has: boolean,
    ) {
      const row = this.sessions[id];
      if (!row) return;
      if (has) {
        row._hasDraft = true;
        row.updated_at = Date.now();
      } else delete row._hasDraft;
    }),
    moveDraft: sync(function (
      this: DraftsAndQueueDraft,
      fromId: string,
      toId: string,
    ) {
      if (fromId === toId) return;
      const draft =
        this.drafts[fromId] ??
        (this.clientState.drafts?.[fromId] &&
        typeof this.clientState.drafts[fromId] === "object"
          ? (this.clientState.drafts[fromId] as Record<string, any>)
          : undefined);
      if (!draft) return;
      this.drafts[toId] = draft;
      delete this.drafts[fromId];
      if (!this.clientState.drafts) this.clientState.drafts = {};
      this.clientState.drafts[toId] = draft;
      this.clientState.drafts[fromId] = null;
    }),
    clearDraft: sync(function (this: DraftsAndQueueDraft, id: string) {
      dropDraft(this, id);
      if (this.sessions[id]?._hasDraft) delete this.sessions[id]._hasDraft;
    }),
    clearDraftFinal: action(function (this: DraftsAndQueueDraft, id: string) {
      dropDraft(this, id);
      if (this.sessions[id]?._hasDraft) delete this.sessions[id]._hasDraft;
      if (/^[a-z0-9]{32}$/.test(id)) {
        if (!this.conversations[id])
          this.conversations[id] = { _id: id } as any;
        (this.conversations[id] as any).draft_message = null;
      }
    }),
    getQueuedMessages: (id: string) => {
      return get().queuedMessages[id] ?? [];
    },
    setQueuedMessagesFor: sync(function (
      this: DraftsAndQueueDraft,
      id: string,
      list: string[],
    ) {
      const previous = (this.pendingMessages[id] ?? []).filter(
        (message) => message._isLocalQueue,
      );
      const kept = new Set<string>();
      for (const [position, content] of list.entries()) {
        const existing = previous.find(
          (message) => message.content === content && !kept.has(message._id),
        );
        const clientId =
          existing?._id ??
          appendOptimisticMessage(
            this,
            id,
            content,
            undefined,
            undefined,
            deps.holdInNew,
          );
        const row = this.pendingMessages[id].find(
          (message) => message._id === clientId,
        )!;
        row._isLocalQueue = true;
        row._queuePosition = position;
        kept.add(clientId);
      }
      if (this.pendingMessages[id]) {
        this.pendingMessages[id] = this.pendingMessages[id].filter(
          (message) => !message._isLocalQueue || kept.has(message._id),
        );
        if (!this.pendingMessages[id].length) delete this.pendingMessages[id];
      }
      if (list.length) this.queuedMessages[id] = list;
      else delete this.queuedMessages[id];
    }),
    takeQueuedMessage: sync(function (this: DraftsAndQueueDraft, id: string) {
      const content = this.queuedMessages[id]?.[0];
      if (content == null) return;
      let row = this.pendingMessages[id]?.find(
        (message) => message._isLocalQueue && message.content === content,
      );
      if (!row) {
        const clientId = appendOptimisticMessage(
          this,
          id,
          content,
          undefined,
          undefined,
          deps.holdInNew,
        );
        row = this.pendingMessages[id].find(
          (message) => message._id === clientId,
        )!;
      }
      delete row._isLocalQueue;
      delete row._queuePosition;
      row._isOptimistic = true;
      row.timestamp = Date.now();
      row._sentBaselineTs = this.sessions[id]?.updated_at;
      const remaining = this.queuedMessages[id].slice(1);
      if (remaining.length) this.queuedMessages[id] = remaining;
      else delete this.queuedMessages[id];
      return { content, clientId: row._clientId || row._id };
    }),
    sessionsWithQueuedMessages: new Set<string>(),
    setSessionHasQueuedMessages: (sessionId: string, hasQueued: boolean) => {
      const prev = get().sessionsWithQueuedMessages;
      if (prev.has(sessionId) === hasQueued) return;
      const next = new Set(prev);
      if (hasQueued) next.add(sessionId);
      else next.delete(sessionId);
      set({ sessionsWithQueuedMessages: next });
    },
  };
}
