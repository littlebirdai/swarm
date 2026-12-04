import * as deferredCache from "../deferred-cache-policy";
import {
  action,
  asyncAction,
  receiptAsyncAction,
  sync,
  type DurableCreateContinuation,
} from "../mutative-middleware";

export type MentionDocItem = {
  _id: string;
  title: string;
  doc_type: string;
  source_file?: string | null;
  updated_at: number;
  team_id?: string | null;
  user_id?: string | null;
};

export type DocItem = {
  _id: string;
  title: string;
  display_title?: string;
  conversation_id?: string;
  cli_edited_at?: number;
  content: string;
  doc_type: string;
  source: string;
  source_file?: string;
  team_id?: string;
  workspace?: string;
  labels?: string[];
  pinned?: boolean;
  plan_id?: string;
  plan_short_id?: string;
  plan_status?: string;
  parent_id?: string | null;
  sort_order?: number;
  linked_doc_ids?: string[];
  created_at: number;
  updated_at: number;
  archived_at?: number;
};

export type DocDetail = DocItem & {
  conversation?: any;
  related_tasks?: any[];
  related_sessions?: any[];
  _cachedAt?: number;
};

export type DocsDraft = {
  docs: Record<string, DocItem>;
  docDetails: Record<string, DocDetail>;
  currentUser: { _id?: string | number } | null;
};

export type DocsSliceState = {
  docs: Record<string, DocItem>;
  docDetails: Record<string, DocDetail>;
  docProjectPaths: string[];
};

export type DocsSliceActions = {
  createDoc: (
    opts: {
      title: string;
      content?: string;
      doc_type?: string;
      parent_id?: string;
      labels?: string[];
      workspace?: "personal" | "team";
      team_id?: string;
    },
    continuation?: DurableCreateContinuation,
  ) => Promise<any>;
  moveDoc: (id: string, parentId?: string, sortOrder?: number) => Promise<any>;
  updateDoc: (
    id: string,
    fields: {
      content?: string;
      title?: string;
      doc_type?: string;
      labels?: string[];
      overflow?: string;
    },
  ) => void;
  pinDoc: (id: string, pinned: boolean) => Promise<any>;
  archiveDoc: (id: string) => Promise<any>;
  restoreArchivedDoc: (id: string) => void;
  dropDocDetail: (id: string) => void;
  promoteDocToPlan: (docId: string) => Promise<any>;
};

export type DocsSlice = DocsSliceState & DocsSliceActions;

export function createDocsSlice(): DocsSlice {
  return {
    docs: {},
    docDetails: {},
    docProjectPaths: [],

    createDoc: receiptAsyncAction(function (
      this: DocsDraft,
      opts: Record<string, any>,
      continuation?: DurableCreateContinuation,
    ) {
      const stubId =
        typeof opts?.client_key === "string" ? opts.client_key : undefined;
      const me = String(this.currentUser?._id ?? "");
      const team =
        opts?.workspace === "team" && opts.team_id
          ? String(opts.team_id)
          : undefined;
      if (stubId && me && !(this.docs as any)[stubId]) {
        const now = Date.now();
        (this.docs as any)[stubId] = {
          _id: stubId,
          client_key: stubId,
          user_id: me,
          title: String(opts.title ?? ""),
          doc_type: opts.doc_type ?? "note",
          source: "human",
          ...(team ? { team_id: team } : {}),
          workspace: team ? `team:${team}` : `user:${me}`,
          created_at: now,
          updated_at: now,
        };
      }
      return continuation
        ? { continuation, ...(stubId ? { stubId } : {}) }
        : stubId
          ? { stubId }
          : undefined;
    }) as unknown as DocsSliceActions["createDoc"],

    moveDoc: asyncAction(
      function (
        this: DocsDraft,
        id: string,
        parentId?: string,
        sortOrder?: number,
      ) {
        const doc = this.docs[id] as any;
        if (doc) {
          doc.parent_id = parentId;
          if (sortOrder !== undefined) doc.sort_order = sortOrder;
        }
      },
      {
        targets: (_state, id, parent) =>
          parent ? [`docs:${id}`, `docs:${parent}`] : [`docs:${id}`],
      },
    ) as unknown as DocsSliceActions["moveDoc"],

    updateDoc: action(
      function (
        this: DocsDraft,
        id: string,
        fields: {
          content?: string;
          title?: string;
          doc_type?: string;
          labels?: string[];
          overflow?: string;
        },
      ) {
        if (!this.docDetails[id])
          deferredCache.noteDeferredDocEdit(id, Object.keys(fields));
        let changed = false;
        if (this.docs[id]) {
          if (
            fields.content !== undefined &&
            fields.content !== this.docs[id].content
          ) {
            this.docs[id].content = fields.content;
            changed = true;
          }
          if (
            fields.title !== undefined &&
            fields.title !== this.docs[id].title
          ) {
            this.docs[id].title = fields.title;
            changed = true;
          }
          if (
            fields.doc_type !== undefined &&
            fields.doc_type !== (this.docs[id] as any).doc_type
          ) {
            (this.docs[id] as any).doc_type = fields.doc_type;
            changed = true;
          }
          if (fields.labels !== undefined) {
            (this.docs[id] as any).labels = fields.labels;
            changed = true;
          }
          if (fields.overflow !== undefined) {
            (this.docs[id] as any).overflow = fields.overflow;
            changed = true;
          }
          if (changed) this.docs[id].updated_at = Date.now();
        }
        if (this.docDetails[id]) {
          if (fields.content !== undefined)
            this.docDetails[id].content = fields.content;
          if (fields.title !== undefined)
            this.docDetails[id].title = fields.title;
          if (fields.doc_type !== undefined)
            (this.docDetails[id] as any).doc_type = fields.doc_type;
          if (fields.labels !== undefined)
            (this.docDetails[id] as any).labels = fields.labels;
          if (fields.overflow !== undefined)
            (this.docDetails[id] as any).overflow = fields.overflow;
          if (changed) this.docDetails[id].updated_at = Date.now();
        }
      },
      { targets: (_state, id) => [`docs:${id}`] },
    ) as unknown as DocsSliceActions["updateDoc"],

    pinDoc: action(
      function (this: DocsDraft, id: string, pinned: boolean) {
        if (!this.docDetails[id])
          deferredCache.noteDeferredDocEdit(id, ["pinned"]);
        if (this.docs[id]) this.docs[id].pinned = pinned;
        if (this.docDetails[id]) (this.docDetails[id] as any).pinned = pinned;
      },
      { targets: (_state, id) => [`docs:${id}`] },
    ) as unknown as DocsSliceActions["pinDoc"],

    archiveDoc: action(
      function (this: DocsDraft, id: string) {
        deferredCache.noteDeferredDocEdit(id, "archive");
        delete this.docs[id];
        delete this.docDetails[id];
      },
      { targets: (_state, id) => [`docs:${id}`] },
    ) as unknown as DocsSliceActions["archiveDoc"],

    restoreArchivedDoc: action(function (_id: string) {}, {
      targets: (_state, id) => [`docs:${id}`],
    }) as DocsSliceActions["restoreArchivedDoc"],

    dropDocDetail: sync(function (this: DocsDraft, id: string) {
      if (this.docDetails[id]) delete this.docDetails[id];
    }),

    promoteDocToPlan: asyncAction(
      function (this: DocsDraft, _docId: string) {},
      { targets: (_state, id) => [`docs:${id}`] },
    ) as unknown as DocsSliceActions["promoteDocToPlan"],
  };
}
