import {
  nextMembershipVisibility,
  type TeamVisibilityLevel,
  type VisibilityChangeMode,
} from "@codecast/convex/convex/teamVisibility";
import { isHeadOfPeopleRole } from "@codecast/org/orgLead";
import { DEFAULT_TEAM_FEATURES } from "@codecast/policy/teamFeatures";
import { teamMembersOf } from "@codecast/team/active-team";
import { isConvexId } from "@codecast/entities";
import { settingsDataKey } from "@codecast/inbox/settings-data";
import { REGISTRY_SYNC_OPTS } from "../client-sync-registry";
import {
  action,
  asyncAction,
  isParkedDispatchError,
  sync,
} from "../mutative-middleware";

const PRESENCE_QUANTUM_MS = 60_000;
const PRESENCE_FIELDS = [
  "daemon_last_seen",
  "last_heartbeat",
  "last_seen",
  "recent_session_updated",
  "presence_input_at",
  "viewing_since",
];
const COUNTER_QUANTUM = 16;
const COUNTER_FIELDS = ["recent_session_messages"];

export function quantizePresence<T>(rec: T): T {
  if (!rec || typeof rec !== "object") return rec;
  let out: any = rec;
  const setQ = (k: string, q: number, v: number) => {
    if (q !== v) {
      if (out === rec) out = { ...(rec as any) };
      out[k] = q;
    }
  };
  for (const k of PRESENCE_FIELDS) {
    const v = (rec as any)[k];
    if (typeof v === "number")
      setQ(k, Math.floor(v / PRESENCE_QUANTUM_MS) * PRESENCE_QUANTUM_MS, v);
  }
  for (const k of COUNTER_FIELDS) {
    const v = (rec as any)[k];
    if (typeof v === "number")
      setQ(k, Math.floor(v / COUNTER_QUANTUM) * COUNTER_QUANTUM, v);
  }
  return out;
}

export function quantizePresenceList<T>(list: T): T {
  return (Array.isArray(list) ? list.map(quantizePresence) : list) as T;
}

export const TEAMS_SYNC_OPTS = {
  teamMembers: {
    ...REGISTRY_SYNC_OPTS.teamMembers,
    normalize: quantizePresenceList,
  },
};

export type TeamsDraft = {
  teams: any[];
  teamMembers: any[];
  anchors?: Record<string, any>;
  currentUser: { _id?: string | number; active_team_id?: string } | null;
  clientState: { ui?: { active_team_id?: string } };
  settingsData?: Record<string, any>;
};

export type TeamsSliceState = {
  teams: any[];
  teamMembers: any[];
};

export type TeamsSliceActions = {
  createTeam: (opts: {
    name: string;
    icon?: string;
    icon_color?: string;
    discoverable?: boolean;
  }) => Promise<string>;
  dispatchCreateTeam: (
    stubId: string,
    opts: {
      name: string;
      icon?: string;
      icon_color?: string;
      discoverable?: boolean;
    },
  ) => Promise<string>;
  resolveTeamStub: (stubId: string, teamId: string) => void;
  discardTeamStub: (
    stubId: string,
    previousActiveTeamId: string | undefined,
  ) => void;
  deleteTeam: (
    teamId: string,
    confirmName: string,
    opts?: { permanent?: boolean },
  ) => Promise<void>;
  dispatchDeleteTeam: (
    teamId: string,
    confirmName: string,
    fallbackTeamId: string | undefined,
    permanent?: boolean,
  ) => Promise<unknown>;
  restoreTeamRow: (team: any, previousActiveTeamId: string | undefined) => void;
  renameTeam: (teamId: string, name: string) => Promise<unknown>;
  updateTeamIcon: (
    teamId: string,
    fields: { icon?: string; icon_color?: string },
  ) => Promise<unknown>;
  updateTeamTaskStatuses: (
    teamId: string,
    statuses: { id: string; name: string; category: string; color?: string }[],
  ) => Promise<unknown>;
  setTeamDefaultFlow: (teamId: string, slug: string | null) => Promise<unknown>;
  setTeamWorkspaceAgent: (
    teamId: string,
    roleId: string | null,
  ) => Promise<unknown>;
  setTeamMemberRole: (
    teamId: string,
    userId: string,
    role: "member" | "admin",
  ) => Promise<unknown>;
  removeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
  setTeamMembershipVisibility: (
    teamId: string,
    visibility: TeamVisibilityLevel,
    mode?: VisibilityChangeMode,
  ) => void;
  setActiveTeamPointer: (teamId: string | null) => void;
  setTeamFeature: (teamId: string, feature: string, enabled: boolean) => void;
  setTeamBudget: (teamId: string, capUsd: number) => void;
  setTeamPolicy: (teamId: string, policy: Record<string, unknown>) => void;
  revokeTeamReadKey: (teamId: string, keyId: string) => void;
};

export type TeamsSlice = TeamsSliceState & TeamsSliceActions;

export function createTeamsSlice(
  get: () => TeamsDraft & TeamsSliceActions,
): TeamsSlice {
  return {
    teams: [],
    teamMembers: [],

    createTeam: async (opts: {
      name: string;
      icon?: string;
      icon_color?: string;
      discoverable?: boolean;
    }) => {
      const name = (opts?.name || "").trim();
      if (!name) throw new Error("Team name is required");
      const stubId = `team-stub-${Math.random().toString(36).slice(2)}`;
      const previousActiveTeamId = get().clientState.ui?.active_team_id;
      try {
        const teamId = await get().dispatchCreateTeam(stubId, {
          ...opts,
          name,
        });
        if (typeof teamId !== "string" || !teamId)
          throw new Error("Team create returned no id");
        get().resolveTeamStub(stubId, teamId);
        return teamId;
      } catch (error) {
        if (isParkedDispatchError(error)) {
          for (let i = 0; i < 60; i++) {
            await new Promise((r) => setTimeout(r, 250));
            const echoed = (get().teams ?? []).find(
              (t: any) =>
                t?.client_key === stubId && isConvexId(String(t?._id)),
            );
            if (echoed) {
              get().resolveTeamStub(stubId, String(echoed._id));
              return String(echoed._id);
            }
          }
        }
        get().discardTeamStub(stubId, previousActiveTeamId);
        throw error;
      }
    },

    dispatchCreateTeam: asyncAction(function (
      this: TeamsDraft,
      stubId: string,
      opts: {
        name: string;
        icon?: string;
        icon_color?: string;
        discoverable?: boolean;
      },
    ) {
      this.teams = [
        ...(this.teams ?? []),
        {
          _id: stubId,
          name: opts.name,
          icon: opts.icon,
          icon_color: opts.icon_color,
          role: "admin",
          memberCount: 1,
          created_at: Date.now(),
          features: { ...DEFAULT_TEAM_FEATURES },
        },
      ];
      if (!this.clientState.ui) this.clientState.ui = {};
      this.clientState.ui.active_team_id = stubId;
    }) as unknown as TeamsSliceActions["dispatchCreateTeam"],

    resolveTeamStub: sync(function (
      this: TeamsDraft,
      stubId: string,
      teamId: string,
    ) {
      this.teams = (this.teams ?? []).map((t: any) =>
        t?._id === stubId ? { ...t, _id: teamId } : t,
      );
      if (this.clientState.ui?.active_team_id === stubId)
        this.clientState.ui.active_team_id = teamId;
    }),

    discardTeamStub: sync(function (
      this: TeamsDraft,
      stubId: string,
      previousActiveTeamId: string | undefined,
    ) {
      this.teams = (this.teams ?? []).filter((t: any) => t?._id !== stubId);
      if (this.clientState.ui?.active_team_id === stubId)
        this.clientState.ui.active_team_id = previousActiveTeamId;
    }),

    deleteTeam: async (
      teamId: string,
      confirmName: string,
      opts?: { permanent?: boolean },
    ) => {
      const team = (get().teams ?? []).find((t: any) => t?._id === teamId);
      if (!team) throw new Error("Team not found");
      const previousActiveTeamId = get().clientState.ui?.active_team_id;
      const fallback = (get().teams ?? [])
        .filter((t: any) => t?._id !== teamId && isConvexId(String(t?._id)))
        .sort((a: any, b: any) => (a?.joined_at ?? 0) - (b?.joined_at ?? 0))[0];
      try {
        await get().dispatchDeleteTeam(
          teamId,
          confirmName,
          fallback?._id,
          !!opts?.permanent,
        );
      } catch (error) {
        if (!isParkedDispatchError(error))
          get().restoreTeamRow(team, previousActiveTeamId);
        throw error;
      }
    },

    dispatchDeleteTeam: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      _confirmName: string,
      fallbackTeamId: string | undefined,
      _permanent?: boolean,
    ) {
      this.teams = (this.teams ?? []).filter((t: any) => t?._id !== teamId);
      if (!this.clientState.ui) this.clientState.ui = {};
      if (this.clientState.ui.active_team_id === teamId)
        this.clientState.ui.active_team_id = fallbackTeamId;
    }) as unknown as TeamsSliceActions["dispatchDeleteTeam"],

    restoreTeamRow: sync(function (
      this: TeamsDraft,
      team: any,
      previousActiveTeamId: string | undefined,
    ) {
      if (!(this.teams ?? []).some((t: any) => t?._id === team?._id))
        this.teams = [...(this.teams ?? []), team];
      if (!this.clientState.ui) this.clientState.ui = {};
      this.clientState.ui.active_team_id = previousActiveTeamId;
    }),

    renameTeam: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      name: string,
    ) {
      const team = (this.teams ?? []).find((t: any) => t?._id === teamId);
      if (team) team.name = name;
    }) as unknown as TeamsSliceActions["renameTeam"],

    updateTeamIcon: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      fields: { icon?: string; icon_color?: string },
    ) {
      const team = (this.teams ?? []).find((t: any) => t?._id === teamId);
      if (!team) return;
      if (fields.icon !== undefined) team.icon = fields.icon;
      if (fields.icon_color !== undefined) team.icon_color = fields.icon_color;
    }) as unknown as TeamsSliceActions["updateTeamIcon"],

    updateTeamTaskStatuses: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      statuses: {
        id: string;
        name: string;
        category: string;
        color?: string;
      }[],
    ) {
      const team = (this.teams ?? []).find((t: any) => t?._id === teamId);
      if (team) team.task_statuses = statuses;
    }) as unknown as TeamsSliceActions["updateTeamTaskStatuses"],

    setTeamDefaultFlow: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      slug: string | null,
    ) {
      const team = (this.teams ?? []).find((t: any) => t?._id === teamId);
      if (team) team.default_flow = slug ?? undefined;
    }) as unknown as TeamsSliceActions["setTeamDefaultFlow"],

    setTeamWorkspaceAgent: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      roleId: string | null,
    ) {
      const seats = Object.values((this as any).anchors ?? {}).filter(
        (a: any) =>
          a?.scope_type === "team" && String(a.team_id) === teamId && a.role,
      ) as any[];
      const chosen =
        (roleId && seats.find((a) => String(a.role._id) === roleId)) ||
        seats.find((a) => isHeadOfPeopleRole(a.role));
      if (!chosen) return;
      for (const a of seats) a.is_root = a === chosen;
    }) as unknown as TeamsSliceActions["setTeamWorkspaceAgent"],

    setTeamMemberRole: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      userId: string,
      role: "member" | "admin",
    ) {
      if (this.clientState.ui?.active_team_id !== teamId) return;
      const member = teamMembersOf(this).find(
        (m: any) => String(m?._id) === userId,
      );
      if (member) member.role = role;
    }) as unknown as TeamsSliceActions["setTeamMemberRole"],

    removeTeamMember: asyncAction(function (
      this: TeamsDraft,
      teamId: string,
      userId: string,
    ) {
      if (this.clientState.ui?.active_team_id !== teamId) return;
      this.teamMembers = (this.teamMembers ?? []).filter(
        (m: any) => String(m?._id) !== userId,
      );
    }) as unknown as TeamsSliceActions["removeTeamMember"],

    setTeamMembershipVisibility: action(function (
      this: TeamsDraft,
      teamId: string,
      visibility: TeamVisibilityLevel,
      mode: VisibilityChangeMode = "everything",
    ) {
      const team = (this.teams as any[]).find(
        (t) => t && String(t._id) === String(teamId),
      );
      if (!team) return;
      const next = nextMembershipVisibility(team, visibility, mode, Date.now());
      team.visibility = next.visibility;
      team.visibility_history = next.visibility_history;
    }),

    setActiveTeamPointer: action(function (
      this: TeamsDraft,
      teamId: string | null,
    ) {
      if (this.currentUser)
        (this.currentUser as any).active_team_id = teamId ?? undefined;
    }),

    setTeamFeature: action(function (
      this: TeamsDraft,
      teamId: string,
      feature: string,
      enabled: boolean,
    ) {
      const team = (this.teams as any[]).find(
        (t) => t && String(t._id) === String(teamId),
      );
      if (!team) return;
      team.features = { ...(team.features ?? {}), [feature]: enabled };
    }),

    setTeamPolicy: action(function (
      this: TeamsDraft,
      teamId: string,
      policy: Record<string, unknown>,
    ) {
      const team = (this.teams as any[]).find(
        (t) => t && String(t._id) === String(teamId),
      );
      if (team) team.policy = policy;
    }),

    revokeTeamReadKey: action(function (
      this: TeamsDraft,
      teamId: string,
      keyId: string,
    ) {
      const key = settingsDataKey(
        "teamReadKeys",
        (this.currentUser as any)?._id,
        teamId,
      );
      const row = key
        ? (this.settingsData as any)[key]?.value?.find(
            (k: any) => String(k._id) === keyId,
          )
        : undefined;
      if (row && !row.revoked_at) row.revoked_at = Date.now();
    }),

    setTeamBudget: action(function (
      this: TeamsDraft,
      teamId: string,
      capUsd: number,
    ) {
      const key = settingsDataKey(
        "teamBudget",
        (this.currentUser as any)?._id,
        teamId,
      );
      const row = key ? (this.settingsData as any)[key] : undefined;
      if (row?.value)
        row.value = { ...row.value, cap_usd: Math.round(capUsd * 100) / 100 };
    }),
  };
}
