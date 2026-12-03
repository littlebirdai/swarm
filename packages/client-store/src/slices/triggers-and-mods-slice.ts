import type { SyncOpts, InboxStoreState, TriggerEdit } from "../inbox-store";
import { action, sync, asyncAction } from "../mutative-middleware";
import { isTriggerEditable } from "@codecast/triggers/trigger-editable";
import type { SavedViewRow } from "../client-prefs-types";

export type TriggersAndModsDraft = Pick<
  InboxStoreState,
  | "agentTasks"
  | "clientState"
  | "foreignTriggers"
  | "recentProjects"
  | "recentProjectsByDevice"
  | "savedViews"
  | "sessions"
>;

export type TriggersAndModsSliceState = {};

export type TriggersAndModsSliceActions = {
  triggerAction: (
    taskId: string,
    verb: "pause" | "resume" | "runNow" | "cancel" | "reactivate",
    focus?: string,
  ) => void;
  deleteTrigger: (taskId: string) => void;
  addProjectSource: (
    projectId: string,
    source: {
      channel_id?: string;
      event?: string;
      title: string;
    },
    clientKey: string,
  ) => void;
  stopHostedTurn: (conversationId: string) => void;
  setTriggerInterval: (taskId: string, intervalMs: number) => void;
  editTrigger: (taskId: string, fields: TriggerEdit) => boolean;
  createSavedView: (opts: {
    name: string;
    page: "tasks" | "docs" | "plans" | "decisions" | "workspace";
    prefs: any;
    shared?: boolean;
    icon?: string;
    client_key?: string;
    team_id?: string;
  }) => any;
  updateSavedView: (id: string, fields: Record<string, any>) => void;
  deleteSavedView: (id: string) => void;
  setModEnabled: (id: string, enabled: boolean) => void;
  setModLocalDevice: (id: string, device: string, on: boolean) => void;
  createModObject: (opts: {
    prefix: string;
    title: string;
    status?: string;
    fields?: Record<string, unknown>;
    body?: string;
    team_id?: string;
    client_key?: string;
  }) => any;
  updateModObject: (
    id: string,
    patch: {
      title?: string;
      status?: string;
      fields?: Record<string, unknown>;
      body?: string;
      archived?: boolean;
    },
  ) => void;
  setRecentProjects: (
    projects: Array<{
      path: string;
      count: number;
      lastActive: number;
      team_id?: string | null;
    }>,
  ) => void;
  setRecentProjectsForDevice: (
    deviceId: string,
    projects: Array<{
      path: string;
      count: number;
      lastActive: number;
      suggested?: boolean;
    }>,
  ) => void;
  setAnchorCleanChat: (anchorId: string, on: boolean) => void;
  requestNavPromptIndex: (conversationId: string, shareToken?: string) => void;
  checkReplayCaptureLength: (replayId: string) => void;
  publishToDirectory: (opts: {
    conversation_id: string;
    title: string;
    description?: string;
    tags?: string[];
  }) => Promise<any>;
  setPrShepherd: (
    prId: string,
    conversationId: string | undefined,
    enabled: boolean,
  ) => void;
};

export const TRIGGERS_AND_MODS_SYNC_OPTS: Record<string, SyncOpts> = {
  savedViews: { altKey: "client_key" },
  extRows: { altKey: "client_key" },
};

export type TriggersAndModsSlice = TriggersAndModsSliceState &
  TriggersAndModsSliceActions;

export function createTriggersAndModsSlice(): TriggersAndModsSlice {
  return {
    triggerAction: action(function (
      this: TriggersAndModsDraft,
      taskId: string,
      verb: "pause" | "resume" | "runNow" | "cancel" | "reactivate",
      focus?: string,
    ) {
      const t =
        (this.agentTasks as any)[taskId] ??
        (this.foreignTriggers as any)[taskId];
      if (!t) return;
      const now = Date.now();
      switch (verb) {
        case "pause":
          t.status = "paused";
          break;
        case "resume":
          t.status = "scheduled";
          break;
        case "runNow":
          t.status = "scheduled";
          t.run_at = now;
          t.requested_run_source = "manual";
          t.requested_run_focus = focus;
          break;
        case "cancel":
          t.status = "completed";
          break;
        case "reactivate":
          t.status = "scheduled";
          t.run_at =
            now +
            (t.schedule_type === "recurring" && t.interval_ms
              ? t.interval_ms
              : 60000);
          break;
      }
    }),
    deleteTrigger: action(function (
      this: TriggersAndModsDraft,
      taskId: string,
    ) {
      delete (this.agentTasks as any)[taskId];
      delete (this.foreignTriggers as any)[taskId];
    }),
    addProjectSource: action(
      function (
        this: TriggersAndModsDraft,
        projectId: string,
        source: {
          channel_id?: string;
          event?: string;
          title: string;
        },
        clientKey: string,
      ) {
        const event_type = source.channel_id ? "chat_message" : source.event!;
        (this.agentTasks as any)[clientKey] = {
          _id: clientKey,
          client_key: clientKey,
          project_id: projectId,
          title: source.title,
          prompt: "",
          schedule_type: "event",
          event_filter: {
            event_type,
            ...(source.channel_id ? { channel_id: source.channel_id } : {}),
          },
          status: "scheduled",
          mode: "apply",
          retry_count: 0,
          run_count: 0,
          created_at: Date.now(),
        };
      },
      { targets: (_state, id) => [`projects:${id}`] },
    ),
    stopHostedTurn: action(function (
      this: TriggersAndModsDraft,
      conversationId: string,
    ) {
      const row = (this.sessions as any)[conversationId];
      if (row) row.agent_status = "idle";
    }),
    setTriggerInterval: action(function (
      this: TriggersAndModsDraft,
      taskId: string,
      intervalMs: number,
    ) {
      const t =
        (this.agentTasks as any)[taskId] ??
        (this.foreignTriggers as any)[taskId];
      if (!t || t.schedule_type !== "recurring") return;
      const last =
        typeof t.last_run_at === "number" ? t.last_run_at : Date.now();
      t.interval_ms = intervalMs;
      if (t.status === "scheduled")
        t.run_at = Math.max(Date.now(), last + intervalMs);
    }),
    editTrigger: action(function (
      this: TriggersAndModsDraft,
      taskId: string,
      fields: TriggerEdit,
    ) {
      const t =
        (this.agentTasks as any)[taskId] ??
        (this.foreignTriggers as any)[taskId];
      if (t && !isTriggerEditable(t.status)) return false;
      if (!t) return true;
      if (fields.title !== undefined) t.title = fields.title.trim() || t.title;
      if (fields.prompt?.trim()) t.prompt = fields.prompt.trim();
      if (fields.mode !== undefined)
        t.mode = fields.mode === "apply" ? "apply" : "propose";
      if (fields.agent_type !== undefined)
        t.agent_type = fields.agent_type || "claude";
      if (fields.project_path !== undefined)
        t.project_path = fields.project_path || undefined;
      if (fields.schedule_type === "recurring" && fields.interval_ms) {
        t.schedule_type = "recurring";
        t.interval_ms = fields.interval_ms;
        t.run_at = fields.run_at ?? Date.now() + fields.interval_ms;
      } else if (fields.schedule_type === "event") {
        t.schedule_type = "event";
        t.run_at = undefined;
        t.interval_ms = undefined;
      } else if (fields.schedule_type === "once") {
        t.schedule_type = "once";
        t.run_at = fields.run_at ?? Date.now();
        t.interval_ms = undefined;
      } else if (fields.schedule_type === undefined) {
        if (fields.interval_ms !== undefined)
          t.interval_ms = fields.interval_ms;
        if (fields.run_at !== undefined) t.run_at = fields.run_at;
      }
      return true;
    }),
    createSavedView: action(function (
      this: TriggersAndModsDraft,
      opts: {
        name: string;
        page: "tasks" | "docs" | "plans" | "decisions" | "workspace";
        prefs: any;
        shared?: boolean;
        icon?: string;
        client_key?: string;
        team_id?: string;
      },
    ) {
      if (!opts.client_key) {
        opts.client_key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      }
      const teamId = this.clientState.ui?.active_team_id;
      if (teamId && opts.team_id === undefined) opts.team_id = teamId;
      opts.shared = !!opts.shared && !!opts.team_id;
      const key = opts.client_key;
      const stubId = `temp_view_${key}`;
      this.savedViews[stubId] = {
        _id: stubId,
        client_key: key,
        team_id: opts.team_id,
        name: opts.name,
        page: opts.page,
        prefs: opts.prefs ?? {},
        shared: opts.shared,
        icon: opts.icon,
        is_mine: true,
        created_at: Date.now(),
        updated_at: Date.now(),
      } as SavedViewRow;
      return { ...opts };
    }),
    updateSavedView: action(function (
      this: TriggersAndModsDraft,
      id: string,
      fields: Record<string, any>,
    ) {
      const row = (this.savedViews as any)[id];
      if (row) Object.assign(row, fields, { updated_at: Date.now() });
    }),
    deleteSavedView: action(function (this: TriggersAndModsDraft, id: string) {
      delete (this.savedViews as any)[id];
    }),
    setModEnabled: action(function (
      this: TriggersAndModsDraft,
      id: string,
      enabled: boolean,
    ) {
      const row = ((this as any).mods ?? {})[id];
      if (row) Object.assign(row, { enabled, updated_at: Date.now() });
    }),
    setModLocalDevice: action(function (
      this: TriggersAndModsDraft,
      id: string,
      device: string,
      on: boolean,
    ) {
      const row = ((this as any).mods ?? {})[id];
      if (!row) return;
      const rest = (row.local_off ?? []).filter((d: string) => d !== device);
      row.local_off = on ? rest : [...rest, device];
    }),
    createModObject: action(function (
      this: TriggersAndModsDraft,
      opts: {
        prefix: string;
        title: string;
        status?: string;
        fields?: Record<string, unknown>;
        body?: string;
        team_id?: string;
        client_key?: string;
      },
    ) {
      if (!opts.client_key)
        opts.client_key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const teamId =
        opts.team_id === undefined
          ? this.clientState.ui?.active_team_id
          : opts.team_id;
      const userId = String((this as any).currentUser?._id ?? "");
      const workspace = teamId ? `team:${teamId}` : `user:${userId}`;
      const stubId = `temp_obj_${opts.client_key}`;
      const coll = ((this as any).extRows ??= {});
      const now = Date.now();
      coll[stubId] = {
        _id: stubId,
        client_key: opts.client_key,
        user_id: userId,
        ...(teamId ? { team_id: teamId } : {}),
        workspace,
        prefix: opts.prefix,
        short_id: `${opts.prefix}-…`,
        title: opts.title,
        status: opts.status,
        fields: opts.fields ?? {},
        body: opts.body,
        created_at: now,
        updated_at: now,
      };
      return {
        prefix: opts.prefix,
        title: opts.title,
        status: opts.status,
        fields: opts.fields,
        body: opts.body,
        workspace,
        client_key: opts.client_key,
      };
    }),
    updateModObject: action(function (
      this: TriggersAndModsDraft,
      id: string,
      patch: {
        title?: string;
        status?: string;
        fields?: Record<string, unknown>;
        body?: string;
        archived?: boolean;
      },
    ) {
      const row = ((this as any).extRows ?? {})[id];
      if (!row) return;
      const { fields, ...rest } = patch;
      Object.assign(row, rest, { updated_at: Date.now() });
      if (fields) row.fields = { ...(row.fields ?? {}), ...fields };
    }),
    setRecentProjects: sync(function (
      this: TriggersAndModsDraft,
      projects: Array<{
        path: string;
        count: number;
        lastActive: number;
      }>,
    ) {
      this.recentProjects = projects;
    }),
    setRecentProjectsForDevice: sync(function (
      this: TriggersAndModsDraft,
      deviceId: string,
      projects: Array<{
        path: string;
        count: number;
        lastActive: number;
        suggested?: boolean;
      }>,
    ) {
      this.recentProjectsByDevice[deviceId] = projects;
    }),
    setAnchorCleanChat: action(function (
      this: TriggersAndModsDraft,
      anchorId: string,
      on: boolean,
    ) {
      const row = (this as any).anchors?.[anchorId];
      if (row) row.clean_chat = on;
    }),
    requestNavPromptIndex: action(function (
      this: TriggersAndModsDraft,
      _conversationId: string,
      _shareToken?: string,
    ) {}),
    checkReplayCaptureLength: action(function (
      this: TriggersAndModsDraft,
      _replayId: string,
    ) {}),
    publishToDirectory: asyncAction(function (
      this: TriggersAndModsDraft,
      _opts: Record<string, any>,
    ) {}) as unknown as TriggersAndModsSliceActions["publishToDirectory"],
    setPrShepherd: action(function (
      this: TriggersAndModsDraft,
      prId: string,
      conversationId: string | undefined,
      enabled: boolean,
    ) {
      const row = (this as any).pullRequests?.[prId];
      if (!row) return;
      row.shepherd_enabled = enabled && row.state === "open";
      if (conversationId) row.shepherd_conversation_id = conversationId;
    }),
  };
}
