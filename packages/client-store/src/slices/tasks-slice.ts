import {
  removedRowsWindowId,
  resolveRowTargets,
  type TargetRows,
} from "../removed-rows";
import type { GraphRefStatus, TaskWait } from "@codecast/tasks/graph";
import type { TaskCommentsRow } from "@codecast/inbox/detail-rows";
import { action, asyncAction, sync } from "../mutative-middleware";
import type { PendingEntry } from "../sync-protocol";
import {
  addWaitDraft,
  removeBlockerEdge,
  removeBlocksEdge,
  removeWaitDraft,
  rollbackWaitDraft,
  setBlockerEdge,
  setRelatedEdge,
  type TaskWaitInput,
} from "../task-graph-draft";
import { taskCreateStub, taskStubId } from "../task-stub";
import type { ThreadInboxRow } from "../thread-types";
import type { PlanRef } from "./plans-projects-slice";

export type TaskStep = {
  title: string;
  done?: boolean;
  verification?: string;
};

export type TaskExecutionStatus =
  | "done"
  | "done_with_concerns"
  | "blocked"
  | "needs_context";

export type IssueProvider = "linear" | "github";

export type TaskExternal = {
  provider: IssueProvider;
  id: string;
  identifier: string;
  url: string;
  number?: number;
  repo?: string;
  team_key?: string;
  source_id?: string;
  remote_updated_at: number;
  synced_at: number;
  assignee_label?: string;
  state_name?: string;
  last_error?: string;
};

export type TaskCommentExternal = {
  provider: IssueProvider;
  id: string;
  url?: string;
  author?: string;
};

export type TaskRef = {
  _id: string;
  short_id: string;
  title: string;
  status: string;
};

export type MentionTaskItem = {
  _id: string;
  title: string;
  short_id: string;
  status: string;
  priority: string;
  updated_at: number;
  team_id?: string | null;
  user_id?: string | null;
};

export type TaskCloseGuard = {
  status: "done" | "dropped";
  statusId?: string;
  parents: Array<{ shortId: string; open: TaskItem[] }>;
};

export type TaskItem = {
  _id: string;
  short_id: string;
  title: string;
  share_token?: string;
  description?: string;
  task_type: string;
  status: string;
  priority: string;
  source: string;
  triage_status?: string;
  promoted?: boolean;
  client_key?: string;
  parent_id?: string | null;
  sort_order?: number;
  duplicate_of?: string;
  labels?: string[];
  blocked_by?: string[];
  blocks?: string[];
  waits?: TaskWait[];
  found_during?: string;
  superseded_by?: string;
  related?: string[];
  graph_missing?: string[];
  graph_status?: GraphRefStatus[];
  user_id?: string;
  assignee?: string;
  assignee_info?: { name: string; image?: string } | null;
  confidence?: number;
  created_at: number;
  updated_at: number;
  closed_at?: number;
  creator?: { name: string; image?: string };
  plan?: PlanRef;
  activeSession?: {
    session_id: string;
    title?: string;
    agent_status?: string;
    agent_type?: string;
  } | null;
  source_agent_type?: string | null;
  origin_session?: {
    conversation_id: string;
    session_id: string;
    title?: string;
    started_by?: string;
    last_message_at?: number;
    message_count?: number;
  } | null;
  session_count?: number;
  created_from_conversation?: string;
  from_call?: string;
  conversation_ids?: string[];
  steps?: TaskStep[];
  acceptance_criteria?: string[];
  execution_status?: TaskExecutionStatus;
  execution_concerns?: string;
  verification_evidence?: string;
  files_changed?: string[];
  estimated_minutes?: number;
  actual_minutes?: number;
  started_at?: number;
  team_id?: string;
  workspace?: string;
  workflow_run_id?: string;
  workflow_node_id?: string;
  project_path?: string;
  project_id?: string;
  plan_id?: string;
  external?: TaskExternal;
};

export type TaskDetail = TaskItem & {
  comments?: any[];
  comment_count?: number;
  linked_conversations?: any[];
  related_docs?: any[];
  source_insight?: any;
  creator?: { _id: string; name: string; image?: string };
  history?: any[];
  created_from_conversation?: string;
  plan?: PlanRef;
};

export const TASKS_SYNC_OPTS = {
  tasks: {
    isDelta: true,
    altKey: "client_key",
    preserveFields: [
      "comment_count",
      "history",
      "linked_conversations",
      "related_docs",
      "source_insight",
      "graph_missing",
      "graph_status",
    ],
  },
};

function cascadeCloseDraft(
  draft: { tasks: Record<string, TaskItem> },
  parentId: string,
  status: string,
) {
  const all = Object.values(draft.tasks) as any[];
  const queue = [String(parentId)];
  let guard = 0;
  while (queue.length > 0 && guard++ < 500) {
    const cur = queue.shift()!;
    for (const t of all) {
      if (!t.parent_id || String(t.parent_id) !== cur) continue;
      queue.push(String(t._id));
      if (t.status !== "done" && t.status !== "dropped") t.status = status;
    }
  }
}

export type TasksDraft = {
  tasks: Record<string, TaskItem>;
  taskComments: Record<string, TaskCommentsRow>;
  threadInbox: Record<string, ThreadInboxRow>;
  threadUnread: number;
  pending: Record<string, PendingEntry>;
  currentUser: { _id?: string | number } | null;
};

export type TasksSliceState = {
  tasks: Record<string, TaskItem>;
  taskActiveSessions: Record<string, any>;
  taskOriginBadges: Record<
    string,
    NonNullable<TaskItem["origin_session"]> & { agent_type?: string }
  >;
  taskComments: Record<string, TaskCommentsRow>;
  taskFilter: { status: string };
  taskCloseGuard: TaskCloseGuard | null;
};

export type TasksSliceActions = {
  setTaskFilter: (filter: Partial<{ status: string }>) => void;
  setTaskCloseGuard: (g: TaskCloseGuard | null) => void;
  updateTaskStatus: (
    shortId: string,
    status: string,
    subtaskResolution?: "cascade" | "only_parent",
  ) => Promise<any>;
  updateTask: (
    shortId: string,
    fields: {
      status?: string;
      status_id?: string;
      priority?: string;
      title?: string;
      description?: string;
      labels?: string[];
      triage_status?: string;
      assignee?: string;
      execution_status?: string;
      project_id?: string;
      project_path?: string;
      parent?: string;
      sort_order?: number;
      duplicate_of?: string;
      from_call?: string;
      readiness?: string;
      readiness_note?: string;
      subtask_resolution?: "cascade" | "only_parent";
    },
  ) => Promise<any>;
  addBlocker: (shortId: string, blocker: string) => Promise<any>;
  removeBlocker: (
    shortId: string,
    blocker: string,
    forms?: string[],
  ) => Promise<any>;
  removeBlocks: (shortId: string, dependent: string) => Promise<any>;
  addWait: (shortId: string, input: TaskWaitInput) => Promise<any>;
  rollbackWait: (shortId: string, waitId: string) => void;
  removeWait: (shortId: string, waitId: string) => Promise<any>;
  relateTasks: (shortId: string, other: string) => Promise<any>;
  unrelateTasks: (shortId: string, other: string) => Promise<any>;
  createTask: (opts: {
    title: string;
    description?: string;
    task_type?: string;
    priority?: string;
    status?: string;
    status_id?: string;
    project_id?: string;
    labels?: string[];
    assignee?: string;
    plan_id?: string;
    team_id?: string;
    workspace?: string;
    project_path?: string;
    parent?: string;
    client_key?: string;
    from_call?: string;
  }) => Promise<any>;
  removeTaskStub: (clientKey: string) => void;
  addTaskComment: (
    shortId: string,
    text: string,
    commentType?: string,
    imageIds?: string[],
  ) => Promise<any>;
  assignTaskToAgent: (
    shortId: string,
    agentType: string,
    initialMessage?: string,
  ) => Promise<any>;
};

export type TasksSlice = TasksSliceState & TasksSliceActions;

function taskWriteTargets(
  state: TargetRows,
  ref: string,
  options?: { cascade?: boolean; parent?: string },
) {
  const taskKeys = resolveRowTargets(state, "tasks", ref);
  const result = new Set([
    ...taskKeys,
    ...resolveRowTargets(state, "tasks", options?.parent),
  ]);
  if (!options?.cascade) return [...result];
  const prefix = `${removedRowsWindowId()}:tasks:`;
  const tasks = [
    ...Object.values(state.tasks ?? {}),
    ...Object.values(state.removedRows ?? {})
      .filter((entry) => entry._id.startsWith(prefix))
      .map((entry) => entry.row),
  ];
  const byParent = new Map<string, typeof tasks>();
  for (const row of tasks) {
    if (typeof row.parent_id !== "string") continue;
    const siblings = byParent.get(row.parent_id);
    if (siblings) siblings.push(row);
    else byParent.set(row.parent_id, [row]);
  }
  for (const parent of taskKeys) {
    for (const child of byParent.get(parent.slice(6)) ?? []) {
      const childKey = `tasks:${child._id}`;
      if (result.has(childKey)) continue;
      result.add(childKey);
      taskKeys.push(childKey);
    }
  }
  return [...result];
}

export function createTasksSlice(set: any): TasksSlice {
  return {
    tasks: {},
    taskActiveSessions: {} as Record<string, any>,
    taskOriginBadges: {},
    taskComments: {},
    taskFilter: { status: "" },
    taskCloseGuard: null,

    setTaskFilter: (filter: Partial<{ status: string }>) => {
      set((s: TasksSliceState) => ({
        taskFilter: { ...s.taskFilter, ...filter },
      }));
    },

    setTaskCloseGuard: (g: TaskCloseGuard | null) => set({ taskCloseGuard: g }),

    updateTaskStatus: action(
      function (
        this: TasksDraft,
        shortId: string,
        status: string,
        subtaskResolution?: "cascade" | "only_parent",
      ) {
        const copies = Object.values(this.tasks).filter(
          (t: any) => t.short_id === shortId,
        ) as TaskItem[];
        for (const task of copies) {
          if (status !== task.status) (task as any).status_id = undefined;
          task.status = status;
          task.updated_at = Date.now();
          if (status === "done" || status === "dropped")
            (task as any).closed_at = Date.now();
        }
        if (
          (status === "done" || status === "dropped") &&
          subtaskResolution === "cascade"
        ) {
          for (const id of new Set(copies.map((t) => String(t._id))))
            cascadeCloseDraft(this, id, status);
        }
      },
      {
        targets: (state, ref, status, mode) =>
          taskWriteTargets(state, ref, {
            cascade:
              mode === "cascade" && (status === "done" || status === "dropped"),
          }),
      },
    ) as unknown as TasksSliceActions["updateTaskStatus"],

    updateTask: action(
      function (
        this: TasksDraft,
        shortId: string,
        fields: Record<string, any>,
      ) {
        const copies = Object.values(this.tasks).filter(
          (t: any) => t.short_id === shortId,
        ) as TaskItem[];
        const { parent, subtask_resolution, ...rest } = fields;
        const parentRow = parent
          ? (Object.values(this.tasks).find(
              (t: any) => t.short_id === parent || t._id === parent,
            ) as TaskItem | undefined)
          : undefined;
        const clearStatusId = rest.status_id === "";
        if (clearStatusId) delete rest.status_id;
        if (rest.from_call === "") rest.from_call = undefined;
        for (const task of copies) {
          if (
            clearStatusId ||
            (rest.status &&
              rest.status !== (task as any).status &&
              rest.status_id === undefined)
          ) {
            (task as any).status_id = undefined;
          }
          Object.assign(task, rest, { updated_at: Date.now() });
          if (parent !== undefined) {
            if (!parent) (task as any).parent_id = undefined;
            else if (parentRow) (task as any).parent_id = parentRow._id;
          }
        }
        if (
          (fields.status === "done" || fields.status === "dropped") &&
          subtask_resolution === "cascade"
        ) {
          for (const id of new Set(copies.map((t) => String(t._id))))
            cascadeCloseDraft(this, id, fields.status);
        }
        const me = this.currentUser?._id
          ? String(this.currentUser._id)
          : undefined;
        if (
          rest.assignee &&
          me &&
          String(rest.assignee) !== me &&
          !String(rest.assignee).startsWith("agent:")
        ) {
          for (const id of new Set(copies.map((t) => String(t._id)))) {
            const rowId = `task:${id}`;
            const row = this.threadInbox[rowId];
            if (!row) continue;
            if (row.unread > 0 && this.threadUnread > 0) this.threadUnread -= 1;
            delete this.threadInbox[rowId];
            this.pending[`threadInbox:${rowId}`] = {
              type: "exclude",
              ts: Date.now(),
            };
          }
        }
      },
      {
        targets: (state, ref, fields) =>
          taskWriteTargets(state, ref, {
            parent: fields.parent,
            cascade:
              fields.subtask_resolution === "cascade" &&
              (fields.status === "done" || fields.status === "dropped"),
          }),
      },
    ) as unknown as TasksSliceActions["updateTask"],

    addBlocker: asyncAction(
      function (this: TasksDraft, shortId: string, blocker: string) {
        setBlockerEdge(this.tasks, shortId, blocker, true);
      },
      { targets: (state, a, b) => resolveRowTargets(state, "tasks", a, b) },
    ) as unknown as TasksSliceActions["addBlocker"],

    removeBlocker: action(
      function (
        this: TasksDraft,
        shortId: string,
        blocker: string,
        forms: string[] = [],
      ) {
        removeBlockerEdge(this.tasks, shortId, blocker, forms);
      },
      {
        targets: (state, a, b, forms) =>
          resolveRowTargets(state, "tasks", a, b, ...(forms ?? [])),
      },
    ) as unknown as TasksSliceActions["removeBlocker"],

    removeBlocks: action(
      function (this: TasksDraft, shortId: string, dependent: string) {
        removeBlocksEdge(this.tasks, shortId, dependent);
      },
      { targets: (state, a, b) => resolveRowTargets(state, "tasks", a, b) },
    ) as unknown as TasksSliceActions["removeBlocks"],

    addWait: asyncAction(
      function (this: TasksDraft, shortId: string, input: TaskWaitInput) {
        addWaitDraft(
          this.tasks,
          shortId,
          input,
          this.currentUser?._id ? String(this.currentUser._id) : undefined,
        );
      },
      { targets: (state, ref) => resolveRowTargets(state, "tasks", ref) },
    ) as unknown as TasksSliceActions["addWait"],

    rollbackWait: sync(function (
      this: TasksDraft,
      shortId: string,
      waitId: string,
    ) {
      rollbackWaitDraft(this.tasks, shortId, waitId);
    }),

    removeWait: action(
      function (this: TasksDraft, shortId: string, waitId: string) {
        removeWaitDraft(this.tasks, shortId, waitId);
      },
      { targets: (state, ref) => resolveRowTargets(state, "tasks", ref) },
    ) as unknown as TasksSliceActions["removeWait"],

    relateTasks: asyncAction(
      function (this: TasksDraft, shortId: string, other: string) {
        setRelatedEdge(this.tasks, shortId, other, true);
      },
      { targets: (state, a, b) => resolveRowTargets(state, "tasks", a, b) },
    ) as unknown as TasksSliceActions["relateTasks"],

    unrelateTasks: action(
      function (this: TasksDraft, shortId: string, other: string) {
        setRelatedEdge(this.tasks, shortId, other, false);
      },
      { targets: (state, a, b) => resolveRowTargets(state, "tasks", a, b) },
    ) as unknown as TasksSliceActions["unrelateTasks"],

    createTask: asyncAction(function (this: TasksDraft, opts: any) {
      if (!opts.client_key)
        opts.client_key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const tempId = taskStubId(opts.client_key);
      const parentRow = opts.parent
        ? (Object.values(this.tasks).find(
            (t: any) => t.short_id === opts.parent || t._id === opts.parent,
          ) as TaskItem | undefined)
        : undefined;
      this.tasks[tempId] = taskCreateStub(opts.client_key, {
        title: opts.title,
        description: opts.description,
        task_type: opts.task_type || "task",
        status: opts.status || "open",
        status_id: opts.status_id || undefined,
        priority: opts.priority || "medium",
        source: "human",
        labels: opts.labels,
        assignee: opts.assignee,
        parent_id: parentRow?._id ?? undefined,
        plan_id: opts.plan_id ?? (parentRow as any)?.plan_id,
        project_id: opts.project_id ?? (parentRow as any)?.project_id,
        team_id: opts.team_id ?? parentRow?.team_id,
        from_call: opts.from_call,
      }) as any as TaskItem;
    }) as unknown as TasksSliceActions["createTask"],

    removeTaskStub: sync(function (this: TasksDraft, clientKey: string) {
      const tempId = taskStubId(clientKey);
      if (!this.tasks[tempId]) return;
      delete this.tasks[tempId];
      delete (this.pending as any)[`tasks:${tempId}`];
      (this.pending as any)[`tasks:${tempId}`] = {
        type: "exclude",
        ts: Date.now(),
      };
    }),

    addTaskComment: action(
      function (
        this: TasksDraft,
        shortId: string,
        text: string,
        commentType?: string,
        imageIds?: string[],
      ) {
        const task = Object.values(this.tasks).find(
          (t: any) => t.short_id === shortId,
        ) as any;
        if (task) {
          const threads = this.taskComments;
          const id = String(task._id);
          if (!threads[id])
            threads[id] = {
              _id: id,
              comments: [],
              as_of: 0,
              _cachedAt: Date.now(),
            };
          threads[id].comments.push({
            _id: `temp_${Date.now()}`,
            author: "You",
            text,
            comment_type: commentType || "note",
            image_storage_ids:
              imageIds && imageIds.length ? imageIds : undefined,
            created_at: Date.now(),
          });
        }
      },
      { targets: (state, ref) => resolveRowTargets(state, "tasks", ref) },
    ) as unknown as TasksSliceActions["addTaskComment"],

    assignTaskToAgent: asyncAction(
      function (
        this: TasksDraft,
        _shortId: string,
        _agentType: string,
        _initialMessage?: string,
      ) {},
      { targets: (state, ref) => resolveRowTargets(state, "tasks", ref) },
    ) as unknown as TasksSliceActions["assignTaskToAgent"],
  };
}
