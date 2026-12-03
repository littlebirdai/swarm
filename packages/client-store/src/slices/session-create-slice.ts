import type { InboxStoreState, InboxSession } from "../inbox-store";
import { asyncAction } from "../mutative-middleware";
import { launchSnapshotFromRow } from "../inbox/state/session-rekey";
import type { ProjectItem } from "./plans-projects-slice";
import { defaultAgentType } from "@codecast/hosted-assistant/default-agent";
import {
  isHostedAgentType,
  modelOptionKey,
} from "@codecast/agent-clients/agentClients";
import {
  wakesOnUse,
  type MachineCandidate,
} from "@codecast/machines/machine-picker";
import { cloudPlacementFor } from "@codecast/cloud-hosts/cloudPlacement";
import { resolveCloudStartFrom } from "./client-state-slice";
import { findReusableBlankSession } from "../inbox/view/inbox-visual-order";
import type { BucketAssignmentItem } from "./buckets-and-reads-slice";
import { promptTitle } from "@codecast/hosted-assistant/assistant";

export type SessionCreateDraft = Pick<
  InboxStoreState,
  "currentUser" | "projects" | "sessions"
>;

export type SessionCreateSliceDeps = {
  resumePostCreateBucketIntentFor: (
    convexId: string,
    explicitBucketId?: string,
  ) => void;
};

export type SessionCreateSliceState = {};

export type SessionCreateSliceActions = {
  createSession: (opts: {
    agent_type: string;
    project_path?: string;
    git_root?: string;
    session_id?: string;
    linked_object?: {
      type: string;
      id: string;
    };
    model?: string;
    effort?: string;
    isolated?: boolean;
    worktree_name?: string;
    stable_mode?: string;
    stable_exclude?: string[];
    target_device_id?: string;
    cloud_device_id?: string;
    cloud_workspace?: "isolated" | "shared";
    cloud_start_from?: "checkout" | "origin_main";
    agent_definition?: string;
    private?: boolean;
    first_message?: string;
    first_message_client_id?: string;
    project_id?: string;
    project_default?: boolean;
    new_project?: {
      title: string;
      client_key: string;
      description?: string;
      team_id?: string;
    };
  }) => Promise<any>;
  createSessionFromStub: (
    stubId: string,
    fallback?: {
      agentType?: string;
      projectPath?: string;
      gitRoot?: string;
      private?: boolean;
      model?: string;
      targetDeviceId?: string;
      firstMessage?: {
        content: string;
        clientId: string;
      };
    },
  ) => Promise<any>;
  beginOptimisticSession: (opts: {
    agentType: string;
    projectPath?: string;
    gitRoot?: string;
    reuse?: boolean;
    deferCreate?: boolean;
    landing?: boolean;
    resumeStubId?: string;
    create: (stubId: string) => Promise<string>;
  }) => {
    stubId: string;
    ready: Promise<string>;
    materialize: () => Promise<string>;
  };
};

export type SessionCreateSlice = SessionCreateSliceState &
  SessionCreateSliceActions;

export const newProjectKeyOf = (stubId: string): string => `pjstub-${stubId}`;

function newProjectFor(
  s: {
    drafts: Record<string, any>;
    pendingMessages: Record<
      string,
      Array<{
        role?: string;
        content?: string;
      }>
    >;
    clientState: any;
  },
  stubId: string,
  firstMessage?: string,
) {
  const text =
    firstMessage ??
    s.pendingMessages[stubId]?.find((m) => m.role === "user" && m.content)
      ?.content ??
    s.drafts[stubId]?.draft_message;
  const team = s.clientState?.ui?.active_team_id as string | undefined;
  const description = text?.trim().slice(0, 2000);
  return {
    title: promptTitle(text) || "New project",
    client_key: newProjectKeyOf(stubId),
    ...(description ? { description } : {}),
    ...(team ? { team_id: team } : {}),
  };
}

function stubTitle(agentType: string, firstMessage?: string): string {
  if (!isHostedAgentType(agentType)) return "New session";
  return promptTitle(firstMessage) || "New conversation";
}

export function createSessionCreateSlice(
  get: () => InboxStoreState,
  deps: SessionCreateSliceDeps,
): SessionCreateSlice {
  return {
    createSession: asyncAction(function (
      this: SessionCreateDraft,
      opts: {
        agent_type: string;
        project_path?: string;
        git_root?: string;
        session_id?: string;
        linked_object?: {
          type: string;
          id: string;
        };
        model?: string;
        effort?: string;
        isolated?: boolean;
        worktree_name?: string;
        stable_mode?: string;
        stable_exclude?: string[];
        target_device_id?: string;
        cloud_device_id?: string;
        cloud_workspace?: "isolated" | "shared";
        cloud_start_from?: "checkout" | "origin_main";
        agent_definition?: string;
        private?: boolean;
        first_message?: string;
        first_message_client_id?: string;
        project_id?: string;
        project_default?: boolean;
        new_project?: {
          title: string;
          client_key: string;
          description?: string;
          team_id?: string;
        };
      },
    ) {
      const sessionId =
        opts.session_id ||
        Math.random().toString(36).slice(2) +
          Math.random().toString(36).slice(2);
      if (!opts.session_id) opts.session_id = sessionId;
      const existing = this.sessions[sessionId];
      const linkedObject = opts.linked_object ?? existing?._linkedObject;
      const now = Date.now();
      const normalizedModel = opts.model
        ? opts.agent_type === "claude_code"
          ? `claude-${opts.model}`
          : opts.model
        : existing?.model;
      const nextSession = {
        ...existing,
        _id: sessionId,
        session_id: sessionId,
        title: stubTitle(opts.agent_type, opts.first_message),
        updated_at: now,
        started_at: existing?.started_at ?? now,
        project_path: opts.project_path,
        git_root: opts.git_root,
        agent_type: opts.agent_type,
        message_count: 0,
        is_idle: true,
        has_pending: false,
        last_user_message: null,
        ...(linkedObject ? { _linkedObject: linkedObject } : {}),
        ...(opts.project_id
          ? {
              project_id: opts.project_id,
              ...(opts.project_default ? { _projectDefault: true } : {}),
            }
          : {}),
        ...(opts.new_project
          ? { project_id: opts.new_project.client_key, _projectDefault: true }
          : {}),
        ...(normalizedModel ? { model: normalizedModel } : {}),
        ...(opts.effort || existing?.effort
          ? { effort: opts.effort ?? existing?.effort }
          : {}),
        ...(opts.stable_mode || existing?.stable_mode
          ? { stable_mode: opts.stable_mode ?? existing?.stable_mode }
          : {}),
        ...(opts.agent_definition || existing?.agent_definition
          ? {
              agent_definition:
                opts.agent_definition ?? existing?.agent_definition,
            }
          : {}),
        ...(opts.stable_exclude?.length || existing?.stable_exclude?.length
          ? { stable_exclude: opts.stable_exclude ?? existing?.stable_exclude }
          : {}),
        ...(opts.cloud_device_id
          ? {
              owner_device_id: opts.cloud_device_id,
              cloud_placement: "pending" as const,
              cloud_workspace: opts.cloud_workspace ?? "isolated",
            }
          : {}),
      } as InboxSession;
      nextSession._launchSnapshot = launchSnapshotFromRow(nextSession);
      this.sessions[sessionId] = nextSession;
      const np = opts.new_project;
      const me = String(this.currentUser?._id ?? "");
      if (np && !this.projects[np.client_key] && (np.team_id || me)) {
        this.projects[np.client_key] = {
          _id: np.client_key,
          client_key: np.client_key,
          title: np.title,
          ...(np.description ? { description: np.description } : {}),
          status: "active",
          ...(np.team_id ? { team_id: np.team_id } : {}),
          workspace: np.team_id ? `team:${np.team_id}` : `user:${me}`,
          default_session_id: sessionId,
          created_at: now,
          updated_at: now,
        } as ProjectItem;
      }
    }) as unknown as SessionCreateSliceActions["createSession"],
    createSessionFromStub: (
      stubId: string,
      fallback?: {
        agentType?: string;
        projectPath?: string;
        gitRoot?: string;
        private?: boolean;
        model?: string;
        targetDeviceId?: string;
        firstMessage?: {
          content: string;
          clientId: string;
        };
      },
    ) => {
      const s = get();
      const cur = (s.sessions[stubId] || s.conversations[stubId]) as any;
      const agentType =
        cur?.agent_type || fallback?.agentType || defaultAgentType(s);
      if (isHostedAgentType(agentType)) {
        return s.createSession({
          agent_type: agentType,
          session_id: stubId,
          ...(fallback?.firstMessage
            ? {
                first_message: fallback.firstMessage.content,
                first_message_client_id: fallback.firstMessage.clientId,
              }
            : {}),
        });
      }
      const projectPath = cur?.project_path ?? fallback?.projectPath;
      const gitRoot = cur?.git_root ?? fallback?.gitRoot ?? projectPath;
      const modelKey = modelOptionKey(cur?.model ?? fallback?.model, agentType);
      const targetDeviceId = (cur?.target_device_id ??
        fallback?.targetDeviceId) as string | null | undefined;
      const roster: MachineCandidate[] = s.machineRoster;
      const stamped = targetDeviceId
        ? roster.find((d: MachineCandidate) => d.device_id === targetDeviceId)
        : undefined;
      const locals = roster.filter((d: MachineCandidate) => !d.is_remote);
      const cloudDevice =
        stamped &&
        wakesOnUse(stamped) &&
        (!projectPath ||
          cloudPlacementFor({
            target: stamped,
            locals,
            paths: [gitRoot || projectPath],
          }) !== "native")
          ? stamped
          : undefined;
      return s.createSession({
        agent_type: agentType,
        project_path: projectPath,
        git_root: gitRoot || undefined,
        session_id: stubId,
        ...(fallback?.private ? { private: true } : {}),
        ...(targetDeviceId ? { target_device_id: targetDeviceId } : {}),
        ...(cur?._linkedObject?.type && cur?._linkedObject?.id
          ? { linked_object: cur._linkedObject }
          : {}),
        ...(cur?.project_id
          ? {
              project_id: cur.project_id,
              ...(cur._projectDefault ? { project_default: true } : {}),
            }
          : {}),
        ...(cur?._newProject && !cur?.project_id
          ? {
              new_project: newProjectFor(
                s,
                stubId,
                fallback?.firstMessage?.content,
              ),
            }
          : {}),
        ...(modelKey !== "default" ? { model: modelKey } : {}),
        ...(cur?.effort ? { effort: cur.effort } : {}),
        ...(cloudDevice
          ? {
              cloud_device_id: cloudDevice.device_id,
              target_device_id: cloudDevice.device_id,
              cloud_workspace: s.cloudSharedCheckout
                ? ("shared" as const)
                : ("isolated" as const),
              cloud_start_from: s.cloudSharedCheckout
                ? ("origin_main" as const)
                : resolveCloudStartFrom(s.clientState.ui),
            }
          : {}),
        ...(s.isolatedWorktreeMode && !cloudDevice ? { isolated: true } : {}),
        ...(cur?.stable_mode ? { stable_mode: cur.stable_mode } : {}),
        ...(cur?.stable_exclude?.length
          ? { stable_exclude: cur.stable_exclude }
          : {}),
        ...(cur?.agent_definition
          ? { agent_definition: cur.agent_definition }
          : {}),
      });
    },
    beginOptimisticSession: (opts: {
      agentType: string;
      projectPath?: string;
      gitRoot?: string;
      reuse?: boolean;
      deferCreate?: boolean;
      landing?: boolean;
      resumeStubId?: string;
      create: (stubId: string) => Promise<string>;
    }) => {
      const store = get();
      const bucketAtCreate = store.chipFilterExclude
        ? null
        : store.activeBucketFilter;
      if (opts.reuse) {
        const existing = findReusableBlankSession(store as any, opts);
        if (existing) {
          const pendingCreate = store.pendingSessionCreates[existing];
          const ready = pendingCreate ?? Promise.resolve(existing);
          const existingAssignment = (
            Object.values(store.bucketAssignments) as BucketAssignmentItem[]
          ).find((row) => row.conversation_id === existing);
          if (bucketAtCreate && !existingAssignment) {
            const existingSession = store.sessions[existing];
            const existingConversation = store.conversations[existing];
            if (existingSession) {
              store.syncRecord("sessions", existing, {
                ...existingSession,
                _postCreateBucketId: bucketAtCreate,
              });
            }
            if (existingConversation) {
              store.syncRecord("conversations", existing, {
                ...existingConversation,
                _postCreateBucketId: bucketAtCreate,
              });
            }
            ready
              .then((id: string) => {
                const real = get().getConvexId(id) ?? id;
                deps.resumePostCreateBucketIntentFor(real, bucketAtCreate);
              })
              .catch(() => {});
          }
          return { stubId: existing, ready, materialize: () => ready };
        }
      }
      const resume =
        opts.resumeStubId &&
        store.sessions[opts.resumeStubId] &&
        !store.pendingSessionCreates[opts.resumeStubId]
          ? opts.resumeStubId
          : null;
      const stubId =
        resume ??
        Math.random().toString(36).slice(2) +
          Math.random().toString(36).slice(2);
      const now = Date.now();
      if (!resume) {
        store.syncRecord("conversations", stubId, {
          _id: stubId,
          _creationTime: now,
          user_id: "",
          agent_type: opts.agentType,
          session_id: stubId,
          project_path: opts.projectPath,
          git_root: opts.gitRoot,
          started_at: now,
          updated_at: now,
          message_count: 0,
          status: "active",
          title: stubTitle(opts.agentType),
          messages: [],
          ...(bucketAtCreate ? { _postCreateBucketId: bucketAtCreate } : {}),
          ...(opts.landing ? { _landing: true } : {}),
        });
        store.syncRecord("sessions", stubId, {
          _id: stubId,
          session_id: stubId,
          title: stubTitle(opts.agentType),
          updated_at: now,
          started_at: now,
          project_path: opts.projectPath,
          git_root: opts.gitRoot,
          agent_type: opts.agentType,
          message_count: 0,
          is_idle: true,
          has_pending: false,
          last_user_message: null,
          ...(bucketAtCreate ? { _postCreateBucketId: bucketAtCreate } : {}),
          ...(opts.landing ? { _landing: true } : {}),
        });
      }
      let fired = false;
      let readyPromise: Promise<string> | null = null;
      const fire = (): Promise<string> => {
        if (fired) return readyPromise as Promise<string>;
        fired = true;
        const ready = opts.create(stubId).then((convexId: string) => {
          if (convexId) {
            store.resolveSessionId(stubId, convexId);
          }
          return convexId;
        });
        store.trackSessionCreate(stubId, ready);
        ready.catch(() => {});
        readyPromise = ready;
        return ready;
      };
      const ready = opts.deferCreate ? Promise.resolve(stubId) : fire();
      return { stubId, ready, materialize: fire };
    },
  };
}
