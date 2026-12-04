import type { CodeAnchorText } from "@codecast/comments";
import { afterCommit } from "@platform/engine";
import type { Comment as CommentRow } from "@codecast/comments/comment-thread";
import { isConvexId } from "@codecast/entities";
import {
  isRecordedQuote,
  mirrorQuoteBatch,
  type QuoteDraftWire,
} from "@codecast/comments/quote-draft-wire";
import type { PendingComment } from "@codecast/comments/quote-format";
import { action, receiptAsyncAction, sync } from "../mutative-middleware";
import type { PendingEntry } from "../sync-protocol";
import {
  autoAllowed as wsAutoAllowedPure,
  SESSION_LIST_PANE,
} from "../workspace";
import type { WorkspaceSlice } from "./workspace-slice";

export type CommentsDraft = {
  comments: Record<string, CommentRow>;
  codeComments: Record<string, any>;
  reviewMessageId: string | null;
  reviewActiveBlock: number;
  reviewEditingId: string | null;
  reviewComments: Record<string, PendingComment[]>;
  pending: Record<string, PendingEntry>;
  currentUser: {
    _id?: string | number;
    name?: string;
    github_username?: string;
    github_avatar_url?: string;
    image?: string;
  } | null;
};

export type CommentsSliceState = {
  comments: Record<string, CommentRow>;
  reviewMessageId: string | null;
  reviewActiveBlock: number;
  reviewEditingId: string | null;
  reviewComments: Record<string, PendingComment[]>;
  commentRailAnchor: string | null;
  commentRailNonce: number;
  commentRailWidth: Record<string, number>;
};

export type CommentsSliceActions = {
  setReviewTarget: (messageId: string | null, blockIndex?: number) => void;
  setReviewActiveBlock: (blockIndex: number) => void;
  setReviewEditingId: (id: string | null) => void;
  addReviewComment: (conversationId: string, comment: PendingComment) => void;
  commitReviewComment: (
    conversationId: string,
    id: string,
    body: string,
  ) => void;
  removeReviewComment: (
    conversationId: string,
    id: string,
    sent?: boolean,
  ) => void;
  applyReviewVerdict: (conversationId: string, item: PendingComment) => void;
  clearReviewVerdict: (conversationId: string, id: string) => void;
  clearReviewComments: (conversationId: string, sent?: string[]) => void;
  saveQuoteDrafts: (conversationId: string, drafts: QuoteDraftWire[]) => void;
  removeQuoteDrafts: (clientIds: string[]) => void;
  getReviewComments: (conversationId: string) => PendingComment[];
  setCommentRailOpen: (open: boolean | null) => void;
  openCommentThread: (messageId?: string | null) => void;
  setCommentRailWidth: (conversationId: string, w: number) => void;
  addComment: (
    conversationId: string,
    content: string,
    opts?: {
      messageId?: string;
      parentCommentId?: string;
      filePath?: string;
      lineNumber?: number;
      anchorLines?: CodeAnchorText;
    },
  ) => Promise<unknown>;
  editComment: (commentId: string, content: string) => Promise<unknown>;
  deleteComment: (commentId: string) => Promise<unknown>;
  askAgentInThread: (
    conversationId: string,
    opts?: { messageId?: string; filePath?: string; lineNumber?: number },
  ) => Promise<unknown>;
  resolveCommentThread: (
    conversationId: string,
    anchor: { messageId?: string; filePath?: string; lineNumber?: number },
    resolved: boolean,
  ) => void;
  resolveCodeCommentThread: (commentIds: string[], resolved: boolean) => void;
  editCodeComment: (commentId: string, content: string) => void;
  deleteCodeComment: (commentId: string) => void;
};

export type CommentsSlice = CommentsSliceState & CommentsSliceActions;

type CommentsStoreReader = CommentsSlice &
  Pick<WorkspaceSlice, "workspace" | "wsShow" | "wsHide"> & {
    currentSessionId: string | null;
    viewingDismissedId: string | null;
    clientState: { ui?: { quote_drafts?: boolean } | null };
  };

export const COMMENTS_SYNC_OPTS = {
  comments: { isDelta: true, altKey: "client_id" },
};

export function rekeyReviewCommentsDraft(
  draft: Pick<CommentsDraft, "reviewComments">,
  oldId: string,
  newId: string,
): void {
  if (draft.reviewComments[oldId]) {
    draft.reviewComments[newId] = draft.reviewComments[oldId];
    delete draft.reviewComments[oldId];
  }
}

export function rejectCommentMutationDraft(
  draft: Pick<CommentsDraft, "comments" | "pending">,
  actionName: string,
  localResult: any,
): string[] | false {
  if (actionName === "addComment" || actionName === "askAgentInThread") {
    const clientId = localResult.clientId;
    if (typeof clientId !== "string") return false;
    for (const [id, comment] of Object.entries(draft.comments)) {
      if (id === clientId || (comment as any)?.client_id === clientId) {
        delete draft.comments[id];
        delete draft.pending[`comments:${id}`];
      }
    }
    delete draft.pending[`comments:${clientId}`];
    return ["comments", "pending"];
  }

  if (actionName === "editComment") {
    const optimisticContent = localResult.content;
    const previousContent = localResult.previousContent;
    const commentId = localResult.commentId;
    const clientId = localResult.clientId;
    if (
      typeof optimisticContent !== "string" ||
      typeof previousContent !== "string"
    ) {
      return false;
    }
    const found = Object.entries(draft.comments).find(
      ([id, comment]) =>
        id === commentId ||
        (typeof clientId === "string" &&
          (comment as any)?.client_id === clientId),
    );
    const rowId = found?.[0];
    const comment = found?.[1] as any;
    if (comment?.content === optimisticContent) {
      comment.content = previousContent;
    }
    const possibleIds = new Set(
      [rowId, commentId, clientId].filter(
        (value): value is string => typeof value === "string",
      ),
    );
    for (const id of possibleIds) {
      const key = `comments:${id}:content`;
      if (draft.pending[key]?.value === optimisticContent) {
        delete draft.pending[key];
      }
    }
    return ["comments", "pending"];
  }

  if (actionName === "deleteComment") {
    const snapshot = localResult.optimisticComment as CommentRow | undefined;
    const clientId = localResult.clientId as string | undefined;
    const originalId = snapshot?._id || localResult.commentId;
    if (typeof originalId !== "string") return false;
    delete draft.pending[`comments:${originalId}`];
    if (clientId) {
      delete draft.pending[`comments:${clientId}`];
    }
    const existing = clientId
      ? Object.values(draft.comments).find(
          (comment: any) => comment?.client_id === clientId,
        )
      : undefined;
    if (
      snapshot &&
      !existing &&
      typeof snapshot._id === "string" &&
      !snapshot._id.startsWith("commentstub")
    ) {
      draft.comments[snapshot._id] = snapshot;
    }
    return ["comments", "pending"];
  }

  return false;
}

export function createCommentsSlice(
  set: any,
  get: () => CommentsStoreReader,
): CommentsSlice {
  return {
    comments: {},
    reviewMessageId: null,
    reviewActiveBlock: 0,
    reviewEditingId: null,
    reviewComments: {},
    commentRailAnchor: null,
    commentRailNonce: 0,
    commentRailWidth: {},

    setCommentRailOpen: (open: boolean | null) => {
      const st = get();
      const conv = st.currentSessionId ?? st.viewingDismissedId ?? null;
      if (open === true && conv)
        st.wsShow("context", { kind: "comments", ref: conv });
      else if (wsAutoAllowedPure(st.workspace, "context", SESSION_LIST_PANE))
        st.wsShow("context", SESSION_LIST_PANE);
      else st.wsHide("context", { remember: false });
    },

    openCommentThread: (messageId: string | null = null) =>
      set((s: CommentsSliceState) => ({
        commentRailAnchor: messageId,
        commentRailNonce: s.commentRailNonce + 1,
      })),

    setCommentRailWidth: (conversationId: string, w: number) => {
      const { commentRailWidth } = get();
      if ((commentRailWidth[conversationId] ?? 0) === w) return;
      const next = { ...commentRailWidth };
      if (w) next[conversationId] = w;
      else delete next[conversationId];
      set({ commentRailWidth: next });
    },

    setReviewTarget: (messageId: string | null, blockIndex = 0) =>
      set({
        reviewMessageId: messageId,
        reviewActiveBlock: messageId ? blockIndex : 0,
      }),

    setReviewActiveBlock: (blockIndex: number) =>
      set({ reviewActiveBlock: blockIndex }),

    setReviewEditingId: (id: string | null) => set({ reviewEditingId: id }),

    addReviewComment: sync(function (
      this: CommentsDraft,
      conversationId: string,
      comment: PendingComment,
    ) {
      (this.reviewComments[conversationId] ??= []).push(comment);
      afterCommit(() => mirrorQuoteBatch(get(), conversationId, [comment.id]));
    }),

    commitReviewComment: sync(function (
      this: CommentsDraft,
      conversationId: string,
      id: string,
      body: string,
    ) {
      const c = this.reviewComments[conversationId]?.find((c) => c.id === id);
      if (!c || c.body === body) return;
      c.body = body;
      afterCommit(() => mirrorQuoteBatch(get(), conversationId, [id]));
    }),

    applyReviewVerdict: sync(function (
      this: CommentsDraft,
      conversationId: string,
      item: PendingComment,
    ) {
      const list = (this.reviewComments[conversationId] ??= []);
      const have = list.find(
        (c) =>
          c.messageId === item.messageId &&
          c.blockIndex === item.blockIndex &&
          !c.image &&
          !c.page &&
          !c.proposal,
      );
      const touched = have ? have.id : item.id;
      afterCommit(() => mirrorQuoteBatch(get(), conversationId, [touched]));
      if (!have) return void list.push(item);
      have.verdict = item.verdict;
      have.verdictAt = item.verdictAt;
    }),

    clearReviewVerdict: sync(function (
      this: CommentsDraft,
      conversationId: string,
      id: string,
    ) {
      const c = this.reviewComments[conversationId]?.find((c) => c.id === id);
      if (!c) return;
      delete c.verdict;
      delete c.verdictAt;
      afterCommit(() => mirrorQuoteBatch(get(), conversationId, [id]));
    }),

    removeReviewComment: sync(function (
      this: CommentsDraft,
      conversationId: string,
      id: string,
      sent?: boolean,
    ) {
      const list = this.reviewComments[conversationId] ?? [];
      const removed = list.find((c) => c.id === id);
      if (!removed) return;
      if (!sent && isRecordedQuote(conversationId, removed))
        afterCommit(() => mirrorQuoteBatch(get(), conversationId, [], [id]));
      const next = list.filter((c) => c.id !== id);
      if (next.length) this.reviewComments[conversationId] = next;
      else delete this.reviewComments[conversationId];
      if (this.reviewEditingId === id) this.reviewEditingId = null;
      const targetMsg = this.reviewMessageId;
      if (
        targetMsg &&
        removed.messageId === targetMsg &&
        !next.some((c) => c.messageId === targetMsg)
      ) {
        this.reviewMessageId = null;
        this.reviewActiveBlock = 0;
        this.reviewEditingId = null;
      }
    }),

    clearReviewComments: sync(function (
      this: CommentsDraft,
      conversationId: string,
      sent?: string[],
    ) {
      const list = this.reviewComments[conversationId];
      if (!list) return;
      const keep = new Set(sent ?? []);
      const dropped = list
        .filter((c) => !keep.has(c.id) && isRecordedQuote(conversationId, c))
        .map((c) => c.id);
      if (dropped.length)
        afterCommit(() => mirrorQuoteBatch(get(), conversationId, [], dropped));
      delete this.reviewComments[conversationId];
    }),

    saveQuoteDrafts: action(function (
      this: CommentsDraft,
      _conversationId: string,
      _drafts: QuoteDraftWire[],
    ) {}) as CommentsSliceActions["saveQuoteDrafts"],

    removeQuoteDrafts: action(function (
      this: CommentsDraft,
      _clientIds: string[],
    ) {}) as CommentsSliceActions["removeQuoteDrafts"],

    getReviewComments: (conversationId: string) =>
      get().reviewComments[conversationId] ?? [],

    addComment: receiptAsyncAction(function (
      this: CommentsDraft,
      conversationId: string,
      content: string,
      opts?: {
        messageId?: string;
        parentCommentId?: string;
        filePath?: string;
        lineNumber?: number;
        anchorLines?: CodeAnchorText;
      },
    ) {
      const body = content.trim();
      if (!body) return;
      const clientId = `commentstub-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
      const me = this.currentUser;
      this.comments[clientId] = {
        _id: clientId,
        client_id: clientId,
        conversation_id: conversationId,
        message_id: opts?.messageId,
        parent_comment_id: opts?.parentCommentId,
        file_path: opts?.filePath,
        line_number: opts?.lineNumber,
        anchor_lines: opts?.anchorLines,
        content: body,
        user_id: me?._id ? String(me._id) : "",
        created_at: Date.now(),
        author_kind: "user",
        user: me
          ? {
              _id: String(me._id ?? ""),
              name: me.name ?? "",
              github_username: me.github_username,
              github_avatar_url: me.github_avatar_url,
              image: me.image,
            }
          : null,
      } as CommentRow;
      return {
        conversationId,
        content: body,
        messageId: opts?.messageId,
        parentCommentId: opts?.parentCommentId,
        filePath: opts?.filePath,
        lineNumber: opts?.lineNumber,
        anchorLines: opts?.anchorLines,
        clientId,
        commandId: `legacy-comments-create:${clientId}`,
      };
    }) as unknown as CommentsSliceActions["addComment"],

    editComment: receiptAsyncAction(function (
      this: CommentsDraft,
      commentId: string,
      content: string,
    ) {
      const c = this.comments[commentId] as any;
      const previousContent = typeof c?.content === "string" ? c.content : "";
      const conversationId =
        typeof c?.conversation_id === "string" ? c.conversation_id : undefined;
      const clientId =
        typeof c?.client_id === "string" ? c.client_id : undefined;
      if (c) c.content = content;
      return {
        ...(isConvexId(commentId) ? { commentId } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(clientId ? { clientId } : {}),
        content,
        previousContent,
        commandId: `legacy-comments-update:${clientId || commentId}:${Date.now()}`,
      };
    }) as unknown as CommentsSliceActions["editComment"],

    deleteComment: receiptAsyncAction(function (
      this: CommentsDraft,
      commentId: string,
    ) {
      const comment = this.comments[commentId] as any;
      const optimisticComment = comment
        ? (JSON.parse(JSON.stringify(comment)) as CommentRow)
        : undefined;
      delete this.comments[commentId];
      const clientId = comment?.client_id as string | undefined;
      return {
        ...(isConvexId(commentId) ? { commentId } : {}),
        ...(comment?.conversation_id
          ? { conversationId: String(comment.conversation_id) }
          : {}),
        ...(clientId ? { clientId } : {}),
        ...(optimisticComment ? { optimisticComment } : {}),
        commandId: `legacy-comments-delete:${clientId || commentId}`,
      };
    }) as unknown as CommentsSliceActions["deleteComment"],

    resolveCommentThread: action(function (
      this: CommentsDraft,
      conversationId: string,
      anchor: { messageId?: string; filePath?: string; lineNumber?: number },
      resolved: boolean,
    ) {
      const me = this.currentUser;
      const now = Date.now();
      for (const comment of Object.values(this.comments) as CommentRow[]) {
        if (comment.conversation_id !== conversationId) continue;
        const inThread = anchor.messageId
          ? comment.message_id === anchor.messageId
          : anchor.filePath
            ? !comment.message_id &&
              comment.file_path === anchor.filePath &&
              comment.line_number === anchor.lineNumber
            : !comment.message_id && !comment.file_path;
        if (!inThread) continue;
        comment.resolved_at = resolved ? now : undefined;
        comment.resolved_by = resolved && me?._id ? String(me._id) : undefined;
      }
    }) as CommentsSliceActions["resolveCommentThread"],

    resolveCodeCommentThread: action(function (
      this: CommentsDraft,
      commentIds: string[],
      resolved: boolean,
    ) {
      for (const id of commentIds) {
        const row = this.codeComments?.[id];
        if (row) row.resolved = resolved;
      }
    }) as CommentsSliceActions["resolveCodeCommentThread"],

    editCodeComment: action(function (
      this: CommentsDraft,
      commentId: string,
      content: string,
    ) {
      const row = this.codeComments?.[commentId];
      if (row) row.content = content;
    }) as CommentsSliceActions["editCodeComment"],

    deleteCodeComment: action(function (
      this: CommentsDraft,
      commentId: string,
    ) {
      const rows = this.codeComments;
      if (rows?.[commentId]) delete rows[commentId];
    }) as CommentsSliceActions["deleteCodeComment"],

    askAgentInThread: receiptAsyncAction(function (
      this: CommentsDraft,
      conversationId: string,
      opts?: { messageId?: string; filePath?: string; lineNumber?: number },
    ) {
      const clientId = `commentstub-agent-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
      const me = this.currentUser;
      this.comments[clientId] = {
        _id: clientId,
        client_id: clientId,
        conversation_id: conversationId,
        message_id: opts?.messageId,
        file_path: opts?.filePath,
        line_number: opts?.lineNumber,
        content: "",
        user_id: me?._id ? String(me._id) : "",
        created_at: Date.now(),
        author_kind: "agent",
        agent_status: "thinking",
      } as CommentRow;
      return {
        conversationId,
        messageId: opts?.messageId,
        filePath: opts?.filePath,
        lineNumber: opts?.lineNumber,
        clientId,
        commandId: `legacy-comments-ask:${clientId}`,
      };
    }) as unknown as CommentsSliceActions["askAgentInThread"],
  };
}
