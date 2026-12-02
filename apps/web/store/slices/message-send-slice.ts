import { REGISTRY_SYNC_OPTS } from "../clientSyncRegistry";
import { carryReleasedQueueRows } from "../../lib/sharedQueue";
import type { SyncOpts, InboxStoreState } from "../inboxStore";
import {
  asyncAction,
  action,
  sync,
  isRefusedDispatchError,
} from "../mutativeMiddleware";
import {
  rehold,
  reorderQueueRows,
  mergeQueueRows,
} from "../../lib/sharedQueue";
import { clearSessionSnoozeInDraft } from "./session-triage-slice";
import {
  hasThreadState,
  answeredThreadStateFields,
} from "@codecast/sessions/threadState";
import { isConvexId } from "../../lib/entityLinks";

export type MessageSendDraft = Pick<
  InboxStoreState,
  | "conversations"
  | "currentUser"
  | "fencedObservedTurns"
  | "guestSuggestions"
  | "pendingMessages"
  | "questionResolutions"
  | "sessions"
  | "workflowRuns"
>;

export type MessageSendSliceDeps = {
  notePendingMessageSendRequested: (clientId?: string) => void;
};

export type MessageSendSliceState = {};

export type MessageSendSliceActions = {
  retryPendingMessage: (
    convId: string,
    ref: {
      messageId?: string;
      clientId?: string;
      force?: boolean;
    },
  ) => Promise<string>;
  cancelPendingMessage: (
    convId: string,
    ref: {
      messageId?: string;
      clientId?: string;
    },
  ) => Promise<string>;
  queueMessage: (
    convId: string,
    content: string,
    clientId: string,
    typed?: string,
  ) => void;
  releaseQueued: (convId: string) => void;
  rollbackRelease: (convId: string) => void;
  reorderQueued: (
    convId: string,
    messageId: string,
    beforeId: string | null,
  ) => void;
  mergeQueued: (convId: string, messageId: string, intoId: string) => void;
  sendMessage: (
    convId: string,
    content: string,
    imageIds?: string[],
    clientId?: string,
    quoteIds?: string[],
    typed?: string,
    observeTurn?: boolean,
  ) => void;
  sendMessageWhenReady: (
    convId: string,
    content: string,
    imageIds?: string[],
    clientId?: string,
    typed?: string,
  ) => void;
  resumeSession: (convId: string) => Promise<any>;
  sendEscape: (convId: string) => Promise<any>;
  stopAndSend: (
    convId: string,
    content: string,
    clientId: string,
  ) => Promise<any>;
  respondToGate: (runId: string, response: string) => void;
  proposeAnswer: (
    conversationId: string,
    toolUseId: string,
    body: string,
    clientKey: string,
    authorName: string,
  ) => Promise<unknown>;
  proposePermission: (
    conversationId: string,
    permissionId: string,
    decision: "approved" | "denied",
    clientKey: string,
    authorName: string,
  ) => Promise<unknown>;
  sendGuestSuggestion: (
    suggestionId: string,
    body?: string,
  ) => Promise<unknown>;
  dismissGuestSuggestion: (suggestionId: string) => void;
  withdrawTeamSuggestion: (
    suggestionId: string,
    conversationId: string,
  ) => void;
  sendTeamSuggestionNow: (suggestionId: string, conversationId: string) => void;
};

export const MESSAGE_SEND_SYNC_OPTS: Record<string, SyncOpts> = {
  pendingMessageStatus: {
    ...REGISTRY_SYNC_OPTS.pendingMessageStatus,
    normalize: (rows: any, state: any) =>
      carryReleasedQueueRows(rows, state?.pendingMessageStatus),
  },
};

export type MessageSendSlice = MessageSendSliceState & MessageSendSliceActions;

export function draftQueuedRow(
  draft: MessageSendDraft,
  convId: string,
  content: string,
  clientId: string,
): void {
  const me = draft.currentUser as any;
  const status = ((draft as any).pendingMessageStatus[convId] ??= {
    _id: convId,
    conversation_id: convId,
  });
  status.inflight = [
    ...(status.inflight ?? []),
    {
      message_id: clientId,
      client_id: clientId,
      created_at: Date.now(),
      status: "held",
      queued: true,
      content,
      from_user_id: me?._id ? String(me._id) : undefined,
      from_name: me?.name || me?.email?.split("@")[0],
      from_image: me?.image || me?.github_avatar_url,
    },
  ];
}

export function createMessageSendSlice(
  get: () => InboxStoreState,
  deps: MessageSendSliceDeps,
): MessageSendSlice {
  return {
    retryPendingMessage: asyncAction(function (
      this: MessageSendDraft,
      convId: string,
      ref: {
        messageId?: string;
        clientId?: string;
        force?: boolean;
      },
    ) {
      const status = (this as any).pendingMessageStatus?.[convId];
      for (const row of [status, ...(status?.inflight ?? [])]) {
        if (
          !row ||
          !(
            (ref.messageId && row.message_id === ref.messageId) ||
            (ref.clientId && row.client_id === ref.clientId)
          )
        )
          continue;
        delete row.hold_reason;
        delete row.hold_screen;
      }
    }) as unknown as MessageSendSliceActions["retryPendingMessage"],
    cancelPendingMessage: asyncAction(function (
      this: MessageSendDraft,
      convId: string,
      ref: {
        messageId?: string;
        clientId?: string;
      },
    ) {
      const pending = this.pendingMessages[convId];
      if (pending) {
        const kept = pending.filter((m) => {
          if (
            ref.clientId &&
            (m._clientId === ref.clientId || m._id === ref.clientId)
          )
            return false;
          if (
            ref.messageId &&
            (m._id === ref.messageId ||
              m._id === `serverpending_${ref.messageId}`)
          )
            return false;
          return true;
        });
        if (kept.length !== pending.length) {
          if (kept.length === 0) delete this.pendingMessages[convId];
          else this.pendingMessages[convId] = kept;
        }
      }
      const status = (this as any).pendingMessageStatus?.[convId];
      if (
        status &&
        ((ref.messageId && status.message_id === ref.messageId) ||
          (ref.clientId && status.client_id === ref.clientId))
      ) {
        delete (this as any).pendingMessageStatus[convId];
      }
    }) as unknown as MessageSendSliceActions["cancelPendingMessage"],
    queueMessage: action(function (
      this: MessageSendDraft,
      convId: string,
      content: string,
      clientId: string,
      _typed?: string,
    ) {
      draftQueuedRow(this, convId, content, clientId);
    }),
    releaseQueued: action(function (this: MessageSendDraft, convId: string) {
      const row = (this as any).pendingMessageStatus?.[convId];
      for (const r of row?.inflight ?? [])
        if (r.status === "held" && r.queued) r.status = "pending";
    }),
    rollbackRelease: sync(function (this: MessageSendDraft, convId: string) {
      rehold((this as any).pendingMessageStatus?.[convId]?.inflight);
    }),
    reorderQueued: action(function (
      this: MessageSendDraft,
      convId: string,
      messageId: string,
      beforeId: string | null,
    ) {
      const row = (this as any).pendingMessageStatus?.[convId];
      if (row?.inflight)
        row.inflight = reorderQueueRows(row.inflight, messageId, beforeId);
    }),
    mergeQueued: action(function (
      this: MessageSendDraft,
      convId: string,
      messageId: string,
      intoId: string,
    ) {
      const row = (this as any).pendingMessageStatus?.[convId];
      if (row?.inflight)
        row.inflight = mergeQueueRows(row.inflight, messageId, intoId);
    }),
    sendMessage: action(function (
      this: MessageSendDraft,
      _convId: string,
      _content: string,
      _imageIds?: string[],
      _clientId?: string,
      _quoteIds?: string[],
      _typed?: string,
      observeTurn?: boolean,
    ) {
      clearSessionSnoozeInDraft(this, _convId);
      deps.notePendingMessageSendRequested(_clientId);
      const row = this.sessions[_convId];
      const isPollAnswer =
        _content.startsWith("{") && _content.includes("__cc_poll");
      if (row && (isPollAnswer || row.awaiting_input)) {
        this.questionResolutions[_convId] = {
          at: Date.now(),
          message_count: (row.message_count ?? 0) + 1,
        };
      }
      for (const target of [row, this.conversations[_convId]]) {
        if (target && hasThreadState(target))
          Object.assign(target, answeredThreadStateFields());
      }
      const clientId = _clientId?.trim() ? undefined : crypto.randomUUID();
      const turn = this.fencedObservedTurns[_convId];
      if (
        observeTurn &&
        turn?.observed_turn &&
        turn.local_lease_deadline > performance.now()
      )
        return {
          ...(clientId && { clientId }),
          observed_turn: { ...turn.observed_turn },
        };
      if (clientId) return { clientId };
    }),
    sendMessageWhenReady: (
      convId: string,
      content: string,
      imageIds?: string[],
      clientId?: string,
      typed?: string,
    ) => {
      const send = (id: string) =>
        typed
          ? get().sendMessage(id, content, imageIds, clientId, undefined, typed)
          : get().sendMessage(id, content, imageIds, clientId);
      if (isConvexId(convId)) {
        send(convId);
        return;
      }
      void get()
        .awaitConvexId(convId)
        .then(
          (realId: string) => send(realId),
          (error: unknown) => {
            if (!isRefusedDispatchError(error)) return;
            if (clientId) get().markOptimisticAsFailed(convId, clientId);
            console.error(
              "[store] send into an uncreated session failed",
              error,
            );
          },
        );
    },
    resumeSession: (convId: string) =>
      get().convCommand(convId, "resumeSession"),
    sendEscape: (convId: string) =>
      get().convCommand(convId, "sendEscapeToSession", {
        pressed_at: Date.now(),
        request_id: crypto.randomUUID(),
      }),
    stopAndSend: (convId: string, content: string, clientId: string) =>
      get().convCommand(convId, "stopAndSendToSession", {
        content,
        client_id: clientId,
        pressed_at: Date.now(),
        request_id: crypto.randomUUID(),
      }),
    respondToGate: action(function (
      this: MessageSendDraft,
      runId: string,
      _response: string,
    ) {
      const run = this.workflowRuns[runId] as any;
      if (run?.status === "paused") run.status = "running";
    }),
    proposeAnswer: asyncAction(function (
      this: MessageSendDraft,
      conversationId: string,
      toolUseId: string,
      body: string,
      clientKey: string,
      authorName: string,
    ) {
      const me = this.currentUser?._id ? String(this.currentUser._id) : null;
      for (const [id, r] of Object.entries(this.guestSuggestions) as Array<
        [string, any]
      >) {
        if (
          r?.kind === "answer" &&
          r.tool_use_id === toolUseId &&
          r.status === "pending" &&
          String(r.author_user_id) === me
        )
          delete this.guestSuggestions[id];
      }
      this.guestSuggestions[clientKey] = {
        _id: clientKey,
        client_key: clientKey,
        conversation_id: conversationId,
        author_user_id: me,
        guest_name: authorName,
        kind: "answer",
        tool_use_id: toolUseId,
        body: body.trim(),
        status: "pending",
        created_at: Date.now(),
      };
    }) as unknown as MessageSendSliceActions["proposeAnswer"],
    proposePermission: asyncAction(function (
      this: MessageSendDraft,
      conversationId: string,
      permissionId: string,
      decision: "approved" | "denied",
      clientKey: string,
      authorName: string,
    ) {
      const me = this.currentUser?._id ? String(this.currentUser._id) : null;
      for (const [id, r] of Object.entries(this.guestSuggestions) as Array<
        [string, any]
      >) {
        if (
          r?.kind === "permission" &&
          String(r.permission_id) === permissionId &&
          r.status === "pending" &&
          String(r.author_user_id) === me
        )
          delete this.guestSuggestions[id];
      }
      this.guestSuggestions[clientKey] = {
        _id: clientKey,
        client_key: clientKey,
        conversation_id: conversationId,
        author_user_id: me,
        guest_name: authorName,
        kind: "permission",
        permission_id: permissionId,
        decision,
        body: decision === "approved" ? "Allow" : "Deny",
        status: "pending",
        created_at: Date.now(),
      };
    }) as unknown as MessageSendSliceActions["proposePermission"],
    sendGuestSuggestion: asyncAction(function (
      this: MessageSendDraft,
      suggestionId: string,
      _body?: string,
    ) {
      delete this.guestSuggestions[suggestionId];
    }) as unknown as MessageSendSliceActions["sendGuestSuggestion"],
    dismissGuestSuggestion: action(function (
      this: MessageSendDraft,
      suggestionId: string,
    ) {
      delete this.guestSuggestions[suggestionId];
    }),
    withdrawTeamSuggestion: action(function (
      this: MessageSendDraft,
      suggestionId: string,
      _conversationId: string,
    ) {
      delete this.guestSuggestions[suggestionId];
    }),
    sendTeamSuggestionNow: action(function (
      this: MessageSendDraft,
      suggestionId: string,
      _conversationId: string,
    ) {
      delete this.guestSuggestions[suggestionId];
    }),
  };
}
