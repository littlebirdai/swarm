import { resolveRowTargets } from "../removed-rows";
import type {
  InitiativeMetric,
  InitiativeRow,
} from "@codecast/goals/initiative";
import {
  attachProjectStubDraft,
  detachProjectStubDraft,
  rekeyInitiativeProjectDraft,
} from "../initiative-slice";
import {
  action,
  asyncAction,
  receiptAsyncAction,
  type DurableCreateContinuation,
} from "../mutative-middleware";
import {
  projectLeadScopeOutcome,
  pushRoleFieldsIntent,
  windowOrgTree,
  type OrgSliceData,
} from "../org-slice";
import { writeAsServerShape } from "../server-shape";
import type { PendingEntry } from "../sync-protocol";

export type PlanRef = {
  _id: string;
  short_id: string;
  title: string;
  status: string;
};

export type MentionPlanItem = {
  _id: string;
  title: string;
  short_id: string;
  status: string;
  goal?: string;
  updated_at: number;
  team_id?: string | null;
  user_id?: string | null;
};

export type PlanItem = {
  _id: string;
  short_id: string;
  title: string;
  goal?: string;
  success_metrics?: string[];
  priority?: "p0" | "p1" | "p2" | "p3";
  owner_role_id?: string;
  non_goals?: string[];
  project_id?: string;
  status: string;
  source: string;
  team_id?: string;
  workspace?: string;
  progress?: { total: number; done: number; in_progress: number; open: number };
  task_count?: number;
  session_count?: number;
  created_at: number;
  updated_at: number;
};

export type ProjectItem = {
  _id: string;
  short_id?: string;
  client_key?: string;
  title: string;
  description?: string;
  instructions?: string;
  status: string;
  team_id?: string | null;
  workspace?: string;
  color?: string;
  icon?: string;
  target_date?: number;
  labels?: string[];
  project_path?: string;
  goal?: string;
  success_metrics?: string[];
  metrics?: InitiativeMetric[];
  priority?: "p0" | "p1" | "p2" | "p3";
  owner_role_id?: string;
  non_goals?: string[];
  risks?: string[];
  budget?: { tokens_per_day?: number; hands_per_day?: number };
  created_at: number;
  updated_at: number;
};

export type PlansProjectsDraft = OrgSliceData & {
  plans: Record<string, PlanItem>;
  projects: Record<string, ProjectItem>;
  initiatives: Record<string, InitiativeRow>;
  pending: Record<string, PendingEntry>;
  clientState: { ui?: { active_team_id?: string | null } };
  currentUser: { _id?: string | number } | null;
};

export type PlansProjectsSliceState = {
  plans: Record<string, PlanItem>;
  projects: Record<string, ProjectItem>;
};

export type PlansProjectsSliceActions = {
  createPlan: (
    opts: {
      title: string;
      body?: string;
      goal?: string;
      acceptance_criteria?: string[];
      status?: string;
      source?: string;
      project_id?: string;
      model_stylesheet?: string;
      fidelity?: string;
      join_policy?: string;
      join_k?: number;
      workspace?: "personal" | "team";
      team_id?: string;
    },
    continuation?: DurableCreateContinuation,
  ) => Promise<any>;
  updatePlan: (
    shortId: string,
    fields: {
      title?: string;
      project_id?: string;
      goal?: string;
      acceptance_criteria?: string[];
      status?: string;
      task_ids?: string[];
      context_pointers?: Array<{ label: string; path_or_url: string }>;
      success_metrics?: string[];
      priority?: "p0" | "p1" | "p2" | "p3" | null;
      owner_role_id?: string | null;
      non_goals?: string[];
    },
  ) => void;
  ensurePlanDoc: (planShortId: string) => Promise<any>;
  createProject: (
    opts: {
      title: string;
      description?: string;
      status?: string;
      color?: string;
      icon?: string;
      workspace?: "personal" | "team";
      team_id?: string;
      client_key?: string;
    },
    continuation?: DurableCreateContinuation,
  ) => Promise<any>;
  updateProject: (
    id: string,
    fields: {
      title?: string;
      description?: string;
      instructions?: string;
      status?: string;
      color?: string;
      icon?: string;
      target_date?: number | null;
      goal?: string;
      success_metrics?: string[];
      priority?: "p0" | "p1" | "p2" | "p3" | null;
      owner_role_id?: string | null;
      non_goals?: string[];
      risks?: string[];
      budget?: { tokens_per_day?: number; hands_per_day?: number } | null;
      project_path?: string | null;
      metrics?: InitiativeMetric[];
    },
  ) => void;
  setProjectLead: (
    projectId: string,
    roleId: string | null,
    opts?: { leave_sessions?: boolean },
  ) => Promise<{ scope?: string; took_over?: string } | null | undefined>;
};

export type PlansProjectsSlice = PlansProjectsSliceState &
  PlansProjectsSliceActions;

export function acknowledgeCreateProjectAttachDraft(
  draft: Pick<PlansProjectsDraft, "projects" | "pending" | "initiatives">,
  row: any,
): void {
  const stubId = typeof row?.client_key === "string" ? row.client_key : null;
  if (!row || typeof row._id !== "string" || !stubId) return;
  if (draft.projects[stubId]) {
    if (!draft.projects[row._id])
      draft.projects[row._id] = { ...draft.projects[stubId], ...row };
    delete draft.projects[stubId];
  }
  delete draft.pending[`projects:${stubId}`];
  rekeyInitiativeProjectDraft(draft as any, stubId, row._id);
}

export function rejectCreateProjectDraft(
  draft: Pick<PlansProjectsDraft, "projects" | "pending" | "initiatives">,
  localResult: any,
): string[] | false {
  const stubId = localResult?.stubId;
  if (typeof stubId !== "string") return false;
  delete draft.projects[stubId];
  delete draft.pending[`projects:${stubId}`];
  detachProjectStubDraft(draft as any, stubId);
  return ["projects", "initiatives", "pending"];
}

const CREATED_ROW_COLLECTIONS = {
  createDoc: "docs",
  createPlan: "plans",
  createProject: "projects",
} as const;

export function seedCreatedRowDraft(
  draft: Record<string, any>,
  actionName: string,
  continuation: { kind: string },
  row: any,
): boolean {
  if (!(actionName in CREATED_ROW_COLLECTIONS)) return false;
  const collection =
    draft[
      CREATED_ROW_COLLECTIONS[
        actionName as keyof typeof CREATED_ROW_COLLECTIONS
      ]
    ];
  if (
    continuation.kind === "navigate" &&
    row &&
    typeof row._id === "string" &&
    collection &&
    !collection[row._id]
  )
    collection[row._id] = row;
  return true;
}

export function createPlansProjectsSlice(): PlansProjectsSlice {
  return {
    plans: {},
    projects: {},

    createPlan: receiptAsyncAction(function (
      this: PlansProjectsDraft,
      _opts: Record<string, any>,
      continuation?: DurableCreateContinuation,
    ) {
      return continuation ? { continuation } : undefined;
    }) as unknown as PlansProjectsSliceActions["createPlan"],

    updatePlan: action(
      function (
        this: PlansProjectsDraft,
        shortId: string,
        fields: Record<string, any>,
      ) {
        const plan = Object.values(this.plans).find(
          (p: any) => p.short_id === shortId || p._id === shortId,
        ) as any;
        if (plan) writeAsServerShape(plan, fields);
      },
      { targets: (state, ref) => resolveRowTargets(state, "plans", ref) },
    ) as PlansProjectsSliceActions["updatePlan"],

    ensurePlanDoc: asyncAction(
      function (this: PlansProjectsDraft, _planShortId: string) {},
      { targets: (state, ref) => resolveRowTargets(state, "plans", ref) },
    ) as unknown as PlansProjectsSliceActions["ensurePlanDoc"],

    createProject: receiptAsyncAction(function (
      this: PlansProjectsDraft,
      opts: {
        title: string;
        client_key?: string;
        workspace?: "personal" | "team";
        team_id?: string;
        [k: string]: any;
      },
      continuation?: DurableCreateContinuation,
    ) {
      const stubId = opts?.client_key;
      const title = (opts?.title || "").trim();
      const me = String(this.currentUser?._id ?? "");
      const team =
        opts?.workspace === "team" && opts.team_id ? opts.team_id : undefined;
      if (stubId && title && (team || me)) {
        const now = Date.now();
        this.projects[stubId] = {
          _id: stubId,
          client_key: stubId,
          title,
          status: opts.status || "active",
          ...(team ? { team_id: team } : {}),
          workspace: team ? `team:${team}` : `user:${me}`,
          created_at: now,
          updated_at: now,
        } as ProjectItem;
        if (continuation?.kind === "attachToInitiative")
          attachProjectStubDraft(this, continuation.initiativeId, stubId);
      }
      return continuation
        ? { continuation, ...(stubId ? { stubId } : {}) }
        : stubId
          ? { stubId }
          : undefined;
    }) as unknown as PlansProjectsSliceActions["createProject"],

    updateProject: action(
      function (
        this: PlansProjectsDraft,
        id: string,
        fields: Record<string, any>,
      ) {
        const project =
          (this.projects as any)[id] ??
          Object.values(this.projects).find((p: any) => p._id === id);
        if (project) writeAsServerShape(project, fields);
      },
      { targets: (_state, id) => [`projects:${id}`] },
    ) as PlansProjectsSliceActions["updateProject"],

    setProjectLead: asyncAction(
      function (
        this: PlansProjectsDraft,
        projectId: string,
        roleId: string | null,
        _opts?: { leave_sessions?: boolean },
      ) {
        const project = (this.projects as any)[projectId];
        if (project) writeAsServerShape(project, { owner_role_id: roleId });
        const tree = windowOrgTree(this);
        const role = roleId
          ? tree?.roles.find((r) => r._id === roleId)
          : undefined;
        if (!tree || !role) return;
        if (projectLeadScopeOutcome(tree, projectId, role).kind !== "add")
          return;
        pushRoleFieldsIntent(this, role._id, {
          scope: {
            project_ids: [...role.scope.project_ids, projectId],
            plan_ids: role.scope.plan_ids,
          },
        });
      },
      { targets: (_state, id) => [`projects:${id}`] },
    ) as unknown as PlansProjectsSliceActions["setProjectLead"],
  };
}
