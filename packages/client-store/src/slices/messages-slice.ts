import { parseDecisionAnswer } from "@codecast/decisions/decisionAnswers";
import { parseJointMessage } from "@codecast/messages/jointMessage";
import { current, isDraft } from "mutative";
import { ECHO_SKEW_MS } from "@codecast/messages/pending-banner";
import { getStorePersistence } from "../store-persistence";
import { isInterruptControlMessage } from "../inbox-overlays";
import { action, sync } from "../mutative-middleware";
import type { InboxStoreState } from "../inbox-store";
import {
  MESSAGE_CACHE_PAGE_OVERHEAD,
  adjustMessageCacheBytes,
  evictInactiveMessages,
  messageRowBytes,
  omitRedundantInlineImages,
} from "../store-eviction";

export type OptimisticImage = {
  media_type: string;
  storage_id?: string;
  preview_url?: string;
  uploading?: boolean;
};

export type Message = {
  _id: string;
  message_uuid?: string;
  role: string;
  content?: string;
  timestamp: number;
  thinking?: string;
  tool_calls?: any[];
  tool_results?: any[];
  images?: any[];
  subtype?: string;
  _isOptimistic?: true;
  saveFailed?: true;
  _isQueued?: true;
  _clientId?: string;
  _isFailed?: true;
  _isSettled?: true;
  _settledAt?: number;
  _isLocalQueue?: true;
  _queuePosition?: number;
  _dispatchContent?: string;
  client_id?: string;
  _sentBaselineTs?: number;
};

export type UserMessage = {
  images?: Array<{ media_type: string; storage_id?: string; data?: string }>;
  from_user_id?: string;
  _id: string;
  message_uuid?: string;
  role: "user";
  content: string;
  timestamp: number;
};

export type PaginationState = {
  lastTimestamp: number | null;
  oldestTimestamp: number | null;
  hasMoreAbove: boolean;
  hasMoreBelow: boolean;
  isLoadingOlder: boolean;
  isLoadingNewer: boolean;
  jumpMode: "start" | "end" | null;
  loadedStartIndex: number;
  isSearchingForTarget: boolean;
  initialized: boolean;
};

export type MessagesSliceDeps = {
  holdInNew: (draft: any, convId: string) => void;
};

export type MessagesDraft = Pick<
  InboxStoreState,
  "pending" | "conversations"
> & {
  messages: Record<string, Message[]>;
  pendingMessages: Record<string, Message[]>;
  pagination: Record<string, PaginationState>;
  userMessages: Record<string, UserMessage[]>;
  messageCacheBytes: number;
  messageCacheBytesByConversation: Record<string, number>;
  inlineImageConversationIds: Record<string, true>;
  queuedMessages: Record<string, string[]>;
  pendingSessionCreates: Record<string, Promise<string>>;
  newSessionHolds: Record<string, number>;
  sessions: Record<string, any>;
  currentConversation: any;
  currentSessionId: string | null;
  sidePanelSessionId: string | null;
  viewingDismissedId: string | null;
  pendingNavigateId: string | null;
  _lastViewedAt: Record<string, number>;
};

function canCacheMessages(draft: MessagesDraft, id: string) {
  return (
    draft.pending[`conversations:${id}`]?.value !== "access-denied" &&
    draft.conversations[id]?.content_access !== "summary"
  );
}

export type MessagesSliceState = {
  messages: Record<string, Message[]>;
  pendingMessages: Record<string, Message[]>;
  pagination: Record<string, PaginationState>;
  userMessages: Record<string, UserMessage[]>;
  messageCacheBytes: number;
  messageCacheBytesByConversation: Record<string, number>;
  inlineImageConversationIds: Record<string, true>;
};

export type MessagesSliceActions = {
  trimMessageCache: (releasedIds?: readonly string[]) => void;
  setMessages: (
    convId: string,
    msgs: Message[],
    meta?: Partial<PaginationState>,
    source?: "cache",
  ) => void;
  mergeMessages: (
    convId: string,
    msgs: Message[],
    direction: "prepend" | "append",
    meta?: Partial<PaginationState>,
  ) => void;
  applyTailMessages: (
    convId: string,
    anchorTs: number,
    msgs: Message[],
    lastTimestamp: number | null,
  ) => void;
  setUserMessages: (
    convId: string,
    msgs: UserMessage[],
    source?: "cache",
  ) => void;
  addOptimisticMessage: (
    convId: string,
    content: string,
    images?: Array<OptimisticImage>,
    clientId?: string,
  ) => string;
  markOptimisticAsQueued: (convId: string, content: string) => void;
  markOptimisticAsFailed: (convId: string, clientId: string) => void;
  markOptimisticAsRetrying: (convId: string, clientId: string) => void;
  removeOptimisticMessage: (convId: string, clientId: string) => void;
  settleOptimisticMessage: (convId: string, clientId: string) => void;
  resolvePendingUploads: (
    convId: string,
    clientId: string,
    images: Array<OptimisticImage>,
  ) => void;
  stampPendingDispatchContent: (
    convId: string,
    clientId: string,
    dispatchContent: string,
  ) => void;
  setPagination: (convId: string, update: Partial<PaginationState>) => void;
  initPagination: (convId: string) => void;
};

export type MessagesSlice = MessagesSliceState & MessagesSliceActions;

const DEFAULT_PAGINATION: PaginationState = {
  lastTimestamp: null,
  oldestTimestamp: null,
  hasMoreAbove: false,
  hasMoreBelow: false,
  isLoadingOlder: false,
  isLoadingNewer: false,
  jumpMode: null,
  loadedStartIndex: 0,
  isSearchingForTarget: false,
  initialized: false,
};

function stripImageRef(s: string): string {
  return s.replace(/\[Image[:\s][^\]]*\]/gi, "").trim();
}

export function lastTimelineMessage(
  draft: Pick<MessagesDraft, "messages" | "pendingMessages">,
  convId: string,
): Message | undefined {
  const pending = draft.pendingMessages[convId]?.findLast(
    (m) => !m._isLocalQueue && !m._isFailed,
  );
  return pending ?? draft.messages[convId]?.at(-1);
}

export function appendOptimisticMessage(
  draft: Pick<
    MessagesDraft,
    "messages" | "pendingMessages" | "sessions" | "newSessionHolds"
  >,
  convId: string,
  content: string,
  images?: OptimisticImage[],
  clientId?: string,
  onFirstSend?: (draft: any, convId: string) => void,
): string {
  const id =
    clientId ??
    `optimistic_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  if (
    clientId &&
    draft.pendingMessages[convId]?.some((m) => m._clientId === clientId)
  )
    return id;
  const msg: Message = {
    _id: id,
    role: "user",
    content,
    timestamp: Date.now(),
    _isOptimistic: true,
    ...(isInterruptControlMessage(content) ? {} : { _clientId: id }),
    _sentBaselineTs: isInterruptControlMessage(content)
      ? Math.max(
          draft.sessions[convId]?.updated_at ?? 0,
          draft.messages[convId]?.at(-1)?.timestamp ?? 0,
        )
      : draft.sessions[convId]?.updated_at,
    ...(images && images.length > 0 ? { images } : {}),
  };
  if (
    (draft.sessions[convId]?.message_count ?? 0) === 0 &&
    !draft.pendingMessages[convId]?.length &&
    !isInterruptControlMessage(content)
  ) {
    onFirstSend?.(draft, convId);
  }
  if (!draft.pendingMessages[convId]) draft.pendingMessages[convId] = [];
  draft.pendingMessages[convId].push(msg);
  return id;
}

export function settledSendPassed(msg: Message, messages: Message[]): boolean {
  if (!msg._isSettled || parseDecisionAnswer(msg.content ?? "")) return false;
  const after = (msg._settledAt ?? msg.timestamp) + ECHO_SKEW_MS;
  return messages.some(
    (m) =>
      !m._isOptimistic && !m._isQueued && !m._isFailed && m.timestamp > after,
  );
}

export function pendingSendEchoed(
  msg: Message,
  localMessages: Message[],
): boolean {
  return localMessages.some((m) => {
    if (m.role !== "user" || m._isOptimistic || m._isQueued || m._isFailed)
      return false;
    if (
      m.content?.startsWith("<user-message") &&
      m.timestamp >= msg.timestamp &&
      parseJointMessage(m.content)?.some(
        (p) => p.body === (msg.content ?? "").trim(),
      )
    )
      return true;
    if (msg._clientId) return m.client_id === msg._clientId;
    if (m._id === msg._id) return true;
    return isInterruptControlMessage(msg.content)
      ? isInterruptControlMessage(m.content) &&
          m.timestamp > (msg._sentBaselineTs ?? msg.timestamp - 120_000)
      : stripImageRef(m.content || "") === stripImageRef(msg.content || "") &&
          Math.abs(m.timestamp - msg.timestamp) < 120_000;
  });
}

function messageReplayKey(message: Message): string | null {
  if (message._isOptimistic || message._isQueued || message._isFailed)
    return null;
  if (message.message_uuid) return `uuid:${message.message_uuid}`;
  return `exact:${JSON.stringify([
    message.role,
    message.timestamp,
    message.content || "",
    message.thinking || "",
    message.tool_calls || null,
    message.tool_results || null,
    message.images || null,
    message.subtype || "",
  ])}`;
}

function prunePendingEchoes(
  draft: Pick<MessagesDraft, "pendingMessages">,
  convId: string,
  incoming: Message[],
) {
  const pending = draft.pendingMessages[convId] || [];
  if (pending.length === 0) return;
  const kept = pending.filter(
    (m: Message) =>
      m._isLocalQueue ||
      !(pendingSendEchoed(m, incoming) || settledSendPassed(m, incoming)),
  );
  if (kept.length !== pending.length) {
    draft.pendingMessages[convId] = kept;
  }
}

function serverRowChanged(local: Message, server: Message): boolean {
  return (
    local.content !== server.content ||
    local.thinking !== server.thinking ||
    local.subtype !== server.subtype ||
    JSON.stringify(local.tool_calls ?? null) !==
      JSON.stringify(server.tool_calls ?? null) ||
    JSON.stringify(local.tool_results ?? null) !==
      JSON.stringify(server.tool_results ?? null) ||
    JSON.stringify(local.images ?? null) !==
      JSON.stringify(server.images ?? null)
  );
}

function dedupeReplayedMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const key = messageReplayKey(message);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(message);
  }
  return out;
}

function plain<T>(value: T): T {
  return isDraft(value) ? (current(value as object) as T) : value;
}

function plainMessages(messages: Message[]): Message[] {
  return messages.some(isDraft) ? messages.map(plain) : messages;
}

export function computeNewDividerIndex<T extends { timestamp: number }>(
  timeline: readonly T[],
  seenUpToAt: number,
  enteredAt: number,
  isOwn?: (item: T) => boolean,
): number {
  if (!seenUpToAt) return -1;
  let anchor = seenUpToAt;
  if (isOwn) {
    for (
      let i = timeline.length - 1;
      i >= 0 && timeline[i].timestamp > anchor;
      i--
    ) {
      if (isOwn(timeline[i])) {
        anchor = timeline[i].timestamp;
        break;
      }
    }
  }
  const idx = timeline.findIndex((it) => it.timestamp > anchor);
  if (idx === -1) return -1;
  if (enteredAt && timeline[idx].timestamp > enteredAt) return -1;
  return idx;
}

export function createMessagesSlice(deps: MessagesSliceDeps): MessagesSlice {
  return {
    messages: {},
    pendingMessages: {},
    pagination: {},
    userMessages: {},
    messageCacheBytes: 0,
    messageCacheBytesByConversation: {},
    inlineImageConversationIds: {},

    trimMessageCache: sync(function (
      this: MessagesDraft,
      releasedIds?: readonly string[],
    ) {
      evictInactiveMessages(this, undefined, releasedIds);
    }),

    setMessages: sync(function (
      this: MessagesDraft,
      convId: string,
      msgs: Message[],
      meta?: Partial<PaginationState>,
      source?: "cache",
    ) {
      if (!canCacheMessages(this, convId)) return;
      msgs = dedupeReplayedMessages(omitRedundantInlineImages(msgs));
      prunePendingEchoes(this, convId, msgs);
      const existing = this.messages[convId] || [];
      const incomingNewestTs =
        msgs.length > 0 ? msgs[msgs.length - 1].timestamp : -Infinity;
      const incomingIds = new Set(msgs.map((m: Message) => m._id));
      let delta = this.messages[convId] ? 0 : MESSAGE_CACHE_PAGE_OVERHEAD;
      const newerLocal = existing.filter((m: Message) => {
        if (m.timestamp > incomingNewestTs && !incomingIds.has(m._id))
          return true;
        delta -= messageRowBytes(m);
        return false;
      });
      for (const row of msgs) delta += messageRowBytes(row);
      const merged = newerLocal.length > 0 ? [...msgs, ...newerLocal] : msgs;
      this.messages[convId] = merged;
      adjustMessageCacheBytes(this, convId, delta);
      const pag = {
        ...(this.pagination[convId] || DEFAULT_PAGINATION),
        ...meta,
      };
      this.pagination[convId] = pag;
      if (source !== "cache")
        getStorePersistence()
          .cacheStorage()
          .writeConversationMessages(convId, plainMessages(merged), plain(pag));
      evictInactiveMessages(this, convId);
    }),

    applyTailMessages: sync(function (
      this: MessagesDraft,
      convId: string,
      anchorTs: number,
      msgs: Message[],
      lastTimestamp: number | null,
    ) {
      if (!canCacheMessages(this, convId)) return;
      const existing = this.messages[convId] || [];
      if (anchorTs > 0 && existing.length === 0) return;
      msgs = dedupeReplayedMessages(omitRedundantInlineImages(msgs));
      if (msgs.length === 0) return;
      prunePendingEchoes(this, convId, msgs);
      const tailLast = lastTimestamp ?? msgs[msgs.length - 1].timestamp;
      const incomingIds = new Set(msgs.map((m: Message) => m._id));
      let delta = this.messages[convId] ? 0 : MESSAGE_CACHE_PAGE_OVERHEAD;
      const keep: Message[] = [];
      const newerLocal: Message[] = [];
      for (const row of msgs) delta += messageRowBytes(row);
      for (const row of existing) {
        if (incomingIds.has(row._id)) delta -= messageRowBytes(row);
        else if (row.timestamp <= anchorTs) keep.push(row);
        else if (row.timestamp > tailLast) newerLocal.push(row);
        else delta -= messageRowBytes(row);
      }
      const merged = [...keep, ...msgs, ...newerLocal];
      merged.sort((a: Message, b: Message) => a.timestamp - b.timestamp);
      this.messages[convId] = merged;
      adjustMessageCacheBytes(this, convId, delta);
      const pag = {
        ...(this.pagination[convId] || DEFAULT_PAGINATION),
        initialized: true,
      };
      this.pagination[convId] = pag;
      getStorePersistence()
        .cacheStorage()
        .writeConversationMessages(convId, plainMessages(merged), plain(pag));
      evictInactiveMessages(this, convId);
    }),

    mergeMessages: sync(function (
      this: MessagesDraft,
      convId: string,
      msgs: Message[],
      direction: "prepend" | "append",
      meta?: Partial<PaginationState>,
    ) {
      if (!canCacheMessages(this, convId)) return;
      msgs = dedupeReplayedMessages(omitRedundantInlineImages(msgs));
      prunePendingEchoes(this, convId, msgs);
      const incomingById = new Map(msgs.map((m: Message) => [m._id, m]));
      let refreshed = false;
      let delta = this.messages[convId] ? 0 : MESSAGE_CACHE_PAGE_OVERHEAD;
      const existing = (this.messages[convId] || []).map((m: Message) => {
        const next = incomingById.get(m._id);
        if (!next || !serverRowChanged(m, next)) return m;
        refreshed = true;
        delta += messageRowBytes(next) - messageRowBytes(m);
        return next;
      });
      const existingIds = new Set(existing.map((m: Message) => m._id));
      const existingReplayKeys = new Set(
        existing.map(messageReplayKey).filter((key): key is string => !!key),
      );
      const unique = msgs.filter((m: Message) => {
        if (existingIds.has(m._id)) return false;
        const key = messageReplayKey(m);
        return !key || !existingReplayKeys.has(key);
      });
      if (unique.length === 0 && !meta && !refreshed) return;
      for (const row of unique) delta += messageRowBytes(row);

      const merged =
        direction === "prepend"
          ? [...unique, ...existing]
          : [...existing, ...unique];
      merged.sort((a: Message, b: Message) => a.timestamp - b.timestamp);
      this.messages[convId] = merged;
      adjustMessageCacheBytes(this, convId, delta);
      const pag = meta
        ? { ...(this.pagination[convId] || DEFAULT_PAGINATION), ...meta }
        : this.pagination[convId];
      if (meta) this.pagination[convId] = pag;
      getStorePersistence()
        .cacheStorage()
        .writeConversationMessages(convId, plainMessages(merged), plain(pag));
      evictInactiveMessages(this, convId);
    }),

    setUserMessages: sync(function (
      this: MessagesDraft,
      convId: string,
      msgs: UserMessage[],
      source?: "cache",
    ) {
      if (!canCacheMessages(this, convId)) return;
      msgs = omitRedundantInlineImages(msgs);
      const prev = this.userMessages[convId];
      if (
        prev &&
        prev.length === msgs.length &&
        prev.every((message, index) => {
          const next = msgs[index];
          return (
            message._id === next._id &&
            message.content === next.content &&
            message.timestamp === next.timestamp &&
            message.message_uuid === next.message_uuid &&
            message.from_user_id === next.from_user_id &&
            JSON.stringify(message.images) === JSON.stringify(next.images)
          );
        })
      )
        return;
      let delta = prev ? 0 : MESSAGE_CACHE_PAGE_OVERHEAD;
      for (const row of msgs) delta += messageRowBytes(row);
      for (const row of prev ?? []) delta -= messageRowBytes(row);
      this.userMessages[convId] = msgs;
      adjustMessageCacheBytes(this, convId, delta);
      if (source !== "cache")
        getStorePersistence()
          .cacheStorage()
          .writeConversationUserMessages(convId, msgs);
      evictInactiveMessages(this, convId);
    }),

    addOptimisticMessage: sync(function (
      this: MessagesDraft,
      convId: string,
      content: string,
      images?: Array<OptimisticImage>,
      clientId?: string,
    ) {
      return appendOptimisticMessage(
        this,
        convId,
        content,
        images,
        clientId,
        deps.holdInNew,
      );
    }),

    markOptimisticAsQueued: sync(function (
      this: MessagesDraft,
      convId: string,
      content: string,
    ) {
      const stripped = stripImageRef(content);
      const promote = (m: Message) => {
        if (
          m._isOptimistic &&
          m.role === "user" &&
          stripImageRef(m.content || "") === stripped
        ) {
          const { _isOptimistic, ...rest } = m;
          return { ...rest, _isQueued: true as const };
        }
        return m;
      };
      const pending = this.pendingMessages[convId];
      if (pending) {
        this.pendingMessages[convId] = pending.map(promote);
      }
    }),

    markOptimisticAsFailed: sync(function (
      this: MessagesDraft,
      convId: string,
      clientId: string,
    ) {
      const isRow = (m: Message) =>
        m._clientId === clientId || m._id === clientId;
      const pending = this.pendingMessages[convId];
      if (pending?.some((m) => isRow(m) && !m._isFailed)) {
        this.pendingMessages[convId] = pending.map((m) =>
          isRow(m) && !m._isFailed ? { ...m, _isFailed: true as const } : m,
        );
      }
    }),

    markOptimisticAsRetrying: sync(function (
      this: MessagesDraft,
      convId: string,
      clientId: string,
    ) {
      const pending = this.pendingMessages[convId];
      if (!pending) return;
      this.pendingMessages[convId] = pending.map((m: Message): Message => {
        if (!m._isFailed || (m._clientId !== clientId && m._id !== clientId))
          return m;
        const { _isFailed: _failed, ...rest } = m;
        return { ...rest, _isOptimistic: true as const };
      });
    }),

    removeOptimisticMessage: sync(function (
      this: MessagesDraft,
      convId: string,
      clientId: string,
    ) {
      const pending = this.pendingMessages[convId];
      if (!pending) return;
      const kept = pending.filter(
        (m) => m._clientId !== clientId && m._id !== clientId,
      );
      if (kept.length === pending.length) return;
      if (kept.length === 0) delete this.pendingMessages[convId];
      else this.pendingMessages[convId] = kept;
    }),

    settleOptimisticMessage: sync(function (
      this: MessagesDraft,
      convId: string,
      clientId: string,
    ) {
      const pending = this.pendingMessages[convId];
      if (!pending) return;
      this.pendingMessages[convId] = pending.map((m) => {
        if ((m._clientId !== clientId && m._id !== clientId) || m._isSettled)
          return m;
        const { _isOptimistic, _isQueued, ...rest } = m;
        return { ...rest, _isSettled: true as const, _settledAt: Date.now() };
      });
    }),

    resolvePendingUploads: sync(function (
      this: MessagesDraft,
      convId: string,
      clientId: string,
      images: Array<OptimisticImage>,
    ) {
      const isRow = (m: Message) =>
        m._clientId === clientId || m._id === clientId;
      const keys = this.pendingMessages[convId]?.some(isRow)
        ? [convId]
        : Object.keys(this.pendingMessages).filter((key) =>
            this.pendingMessages[key]?.some(isRow),
          );
      for (const key of keys) {
        this.pendingMessages[key] = this.pendingMessages[key].map((m) =>
          isRow(m) ? { ...m, images } : m,
        );
      }
    }),

    stampPendingDispatchContent: sync(function (
      this: MessagesDraft,
      convId: string,
      clientId: string,
      dispatchContent: string,
    ) {
      const pending = this.pendingMessages[convId];
      if (!pending) return;
      this.pendingMessages[convId] = pending.map((m) =>
        m._clientId === clientId || m._id === clientId
          ? { ...m, _dispatchContent: dispatchContent }
          : m,
      );
    }),

    setPagination: action(function (
      this: MessagesDraft,
      convId: string,
      update: Partial<PaginationState>,
    ) {
      this.pagination = {
        ...this.pagination,
        [convId]: {
          ...(this.pagination[convId] || DEFAULT_PAGINATION),
          ...update,
        },
      };
    }),

    initPagination: action(function (this: MessagesDraft, convId: string) {
      if (this.pagination[convId]) return;
      this.pagination = {
        ...this.pagination,
        [convId]: { ...DEFAULT_PAGINATION },
      };
    }),
  };
}
