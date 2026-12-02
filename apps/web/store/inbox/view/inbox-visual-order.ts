import type { QuestionResolutions } from "../../../lib/decisionQueue";
import { isConvexId } from "../../../lib/entityLinks";
import type { MachineCandidate } from "../../../lib/machinePicker";
import type { InboxViewMode } from "../../clientPrefsTypes";
import type { InboxSession } from "../../inboxStore";
import type {
  BucketAssignmentItem,
  BucketItem,
} from "../../slices/buckets-and-reads-slice";
import {
  type OrgLensState,
  isOrgLensMode,
  groupSessionsForOrgLens,
  orgLensSourcesOf,
} from "../../orgLens";
import {
  resolveInboxViewMode,
  resolveShowOld,
  resolveShowSubagents,
} from "../../slices/client-state-slice";
import type { SessionDecisionItem } from "../../slices/decisions-slice";
import type { PlanItem } from "../../slices/plans-projects-slice";
import { convBucketMap } from "../state/bucket-lookup";
import type {
  BucketFilterTerm,
  ProjectFilterTerm,
} from "../utils/manual-ordering";
import {
  type InboxWalk,
  chipProjectFilters,
  projectOfFromState,
  walkFilterOf,
  chipMatchesSession,
  chipFilterOpts,
  visualOrderSessions,
  chipBucketFilters,
} from "./inbox-chips";
import { favoritesVisualOrder } from "./inbox-favorites";
import {
  groupSessionsForLabelView,
  groupSessionsByPlan,
  planTierFolded,
  planTierOf,
  groupSessionsByMachine,
} from "./inbox-grouping";
import {
  nestedSessionIds,
  hoistNestedUnderParent,
  dropOrphanSubagents,
  nestsWorkers,
} from "./inbox-nesting";
import { placeInboxRows } from "./place-inbox-rows";
import type { PlaceInboxState, PlacedInbox } from "./placement-model";

export type ScheduleNavSets = {
  absorbed: ReadonlySet<string>;
  triggerOrder?: Array<{ key: string; ids: string[] }>;
};

const creationKey = (s: InboxSession) => s.started_at ?? s.updated_at ?? 0;

export function flatViewComparator(
  mode: "time" | "recent",
  manualOrder?: Record<string, number>,
) {
  return (a: InboxSession, b: InboxSession) => {
    if (mode === "recent") {
      return (
        (b.updated_at ?? b.started_at ?? 0) -
          (a.updated_at ?? a.started_at ?? 0) || b._id.localeCompare(a._id)
      );
    }
    const ka = manualOrder?.[a._id] ?? creationKey(a);
    const kb = manualOrder?.[b._id] ?? creationKey(b);
    return kb - ka || b._id.localeCompare(a._id);
  };
}

export function flatViewSessions(
  sortedSessions: InboxSession[],
  subsByParent: Map<string, InboxSession[]>,
  opts: {
    mode: "time" | "recent";
    showSubagents: boolean;
    focusedId?: string | null;
    manualOrder?: Record<string, number>;
    chipMatches?: (s: InboxSession) => boolean;

    freezeOrder?: string[] | null;

    nestWorkers?: boolean;
  },
): InboxSession[] {
  const subIds = opts.showSubagents ? null : nestedSessionIds(subsByParent);
  const list = subIds
    ? sortedSessions.filter(
        (s) => !subIds.has(s._id) || s._id === opts.focusedId,
      )
    : [...sortedSessions];
  list.sort(
    flatViewComparator(
      opts.mode,
      opts.mode === "time" ? opts.manualOrder : undefined,
    ),
  );
  let ordered = list;
  if (opts.mode === "recent" && opts.freezeOrder?.length) {
    const byId = new Map(list.map((s) => [s._id, s]));
    const frozen = opts.freezeOrder
      .map((id) => byId.get(id))
      .filter(Boolean) as InboxSession[];
    const frozenIds = new Set(opts.freezeOrder);
    const fresh = list.filter((s) => !frozenIds.has(s._id));
    ordered = [...frozen, ...fresh];
  }
  return hoistNestedUnderParent(
    dropOrphanSubagents(
      opts.chipMatches ? ordered.filter(opts.chipMatches) : ordered,
      opts.focusedId,
      opts.nestWorkers,
    ),
    opts.nestWorkers,
  );
}

export function visualOrderViewSig(state: {
  clientState: {
    ui?: {
      inbox_view_mode?: InboxViewMode;
      inbox_flat_view?: boolean;
      show_subagents?: boolean;
      inbox_scope?: "mine" | "team";
      inbox_show_old?: boolean;
      modern_style?: boolean;
      modern_focused?: boolean;
    };
  };
  activeProjectFilter?: string | null;
  activeBucketFilter?: string | null;
  chipFilterExclude?: boolean;
  extraBucketFilters?: readonly BucketFilterTerm[];
  extraProjectFilters?: readonly ProjectFilterTerm[];
  showFavorites?: boolean;
  teamInboxIds?: Set<string>;
}): string {
  const ui = state.clientState.ui;
  const terms = (list?: readonly BucketFilterTerm[]) =>
    (list ?? []).map((t) => `${t.exclude ? "-" : "+"}${t.id}`).join(",");
  return [
    resolveInboxViewMode(ui),
    resolveShowOld(ui),
    ui?.inbox_scope ?? "mine",
    resolveShowSubagents(ui),
    state.activeProjectFilter ?? "",
    state.activeBucketFilter ?? "",
    !!state.chipFilterExclude,
    terms(state.extraBucketFilters),
    terms(state.extraProjectFilters),
    !!state.showFavorites,
    state.teamInboxIds?.size ?? 0,
    nestsWorkers(ui),
  ].join("|");
}

export function inboxMemberRows(
  state: PlaceInboxState,
  focusedId: string | null,
): InboxSession[] {
  const out: InboxSession[] = [];
  const seen = new Set<string>();
  for (const scope of ["mine", "team"] as const) {
    const { sorted, placements } = placeInboxRows(state, { focusedId, scope });
    for (const s of sorted) {
      const p = placements.get(s._id);
      if (!p || p.below_fold || seen.has(s._id)) continue;
      seen.add(s._id);
      out.push(s);
    }
  }
  return out;
}

export function computeVisualOrder(
  state: {
    sessions: Record<string, InboxSession>;
    sessionsWithQueuedMessages: Set<string>;
    blockedReviveRequestedAt?: Record<string, number>;
    activeProjectFilter?: string | null;
    activeProjectPath?: string | null;
    extraProjectFilters?: readonly ProjectFilterTerm[];
    pendingMessages: Record<string, any[]>;
    currentSessionId?: string | null;
    pendingSessionCreates: Record<string, unknown>;
    activeBucketFilter?: string | null;
    chipFilterExclude?: boolean;
    extraBucketFilters?: readonly BucketFilterTerm[];
    bucketAssignments: Record<string, BucketAssignmentItem>;
    buckets: Record<string, BucketItem>;
    showFavorites?: boolean;
    favorites?: any[];
    teamInboxIds?: Set<string>;

    sessionsProjection?: Record<string, { epoch: number }>;
    currentUser?: { _id?: string } | null;
    recentFreezeOrder?: string[] | null;
    collapsedSections?: Record<string, boolean>;

    machineRoster?: Array<Pick<MachineCandidate, "device_id">>;
  } & Partial<Omit<OrgLensState, "sessions" | "currentUser">> & {
      scheduleNavSets?: ScheduleNavSets | null;

      sessionDecisions?: Record<string, SessionDecisionItem>;

      questionResolutions?: QuestionResolutions;
      clientState: {
        ui?: {
          inbox_view_mode?: InboxViewMode;
          inbox_flat_view?: boolean;
          inbox_manual_order?: Record<string, number>;
          show_subagents?: boolean;
          inbox_scope?: "mine" | "team";
          inbox_show_old?: boolean;
          modern_style?: boolean;
          modern_focused?: boolean;
        };
      };
    },
  opts: {
    walk?: InboxWalk;
  } = {},
): InboxSession[] {
  const focusedId = state.currentSessionId ?? null;
  const placed = placeInboxRows(state as PlaceInboxState, { focusedId });

  if (state.showFavorites) {
    const order = favoritesVisualOrder(
      state.sessions,
      chipProjectFilters(state),
      state.favorites,
      projectOfFromState(state),
    );
    return opts.walk ? order.filter(walkFilterOf(placed, opts.walk)) : order;
  }
  const bucketByConv = convBucketMap(state.bucketAssignments);
  const mode = resolveInboxViewMode(state.clientState.ui);
  const collapsed = state.collapsedSections ?? {};
  if (mode === "time" || mode === "recent") {
    if (collapsed["all"]) return [];
    const flat = flatViewSessions(placed.sorted, placed.subsByParent, {
      mode,
      showSubagents: resolveShowSubagents(state.clientState.ui),
      focusedId,
      manualOrder: state.clientState.ui?.inbox_manual_order,
      freezeOrder: mode === "recent" ? state.recentFreezeOrder : null,
      chipMatches: (s) =>
        chipMatchesSession(s, chipFilterOpts(state, bucketByConv)),
      nestWorkers: nestsWorkers(state.clientState.ui),
    });

    return opts.walk ? flat.filter(walkFilterOf(placed, opts.walk)) : flat;
  }

  const base = visualOrderSessions(placed, chipProjectFilters(state), {
    bucketFilters: chipBucketFilters(state),
    bucketByConv,
    collapsedSections: mode === "grouped" ? collapsed : undefined,
    walk: opts.walk,
    projectOf: projectOfFromState(state),
  });
  if (mode === "bucket") {
    const { labelGroups, projectGroups } = groupSessionsForLabelView(
      base,
      state.buckets,
      bucketByConv,
    );
    return [
      ...labelGroups.flatMap((g) =>
        collapsed[`bucket_${g.bucket._id}`] ? [] : g.items,
      ),
      ...projectGroups.flatMap((g) =>
        collapsed[`bucketproj_${g.name}`] ? [] : g.items,
      ),
    ];
  }
  if (mode === "plan") {
    const { planGroups, projectGroups } = groupSessionsByPlan(base, {
      plans: state.plans as Record<string, PlanItem> | undefined,
      placements: placed.placements,
      sessions: state.sessions,
    });
    return [
      ...planGroups.flatMap((g) =>
        collapsed[`plan_${g.key}`] ||
        planTierFolded(planTierOf(g.standing.state), collapsed)
          ? []
          : g.items,
      ),
      ...projectGroups.flatMap((g) =>
        collapsed[`planproj_${g.name}`] ? [] : g.items,
      ),
    ];
  }
  if (mode === "machine") {
    const roster = new Set((state.machineRoster ?? []).map((d) => d.device_id));
    const { machineGroups, projectGroups } = groupSessionsByMachine(
      base,
      (id) => roster.has(id),
    );
    return [
      ...machineGroups.flatMap((g) =>
        collapsed[`machine_${g.deviceId}`] ? [] : g.items,
      ),
      ...projectGroups.flatMap((g) =>
        collapsed[`machineproj_${g.name}`] ? [] : g.items,
      ),
    ];
  }
  if (isOrgLensMode(mode)) {
    const { groups, projectGroups } = groupSessionsForOrgLens(
      mode,
      base,
      orgLensSourcesOf(state),
    );
    return [
      ...groups.flatMap((g) => (collapsed[`${mode}_${g.key}`] ? [] : g.items)),
      ...projectGroups.flatMap((g) =>
        collapsed[`${mode}proj_${g.name}`] ? [] : g.items,
      ),
    ];
  }
  if (mode === "trigger") {
    const groups = state.scheduleNavSets?.triggerOrder;
    if (!groups) return base;
    const byId = new Map(base.map((s) => [s._id, s]));
    const walked: InboxSession[] = [];
    const grouped = new Set<string>();
    for (const g of groups) {
      for (const id of g.ids) {
        const sess = byId.get(id);
        if (sess && !grouped.has(id)) {
          grouped.add(id);
          walked.push(sess);
        }
      }
    }
    const { projectGroups } = groupSessionsForLabelView(
      base.filter((s) => !grouped.has(s._id)),
      {},
      {},
    );
    return [
      ...walked,
      ...projectGroups.flatMap((g) =>
        collapsed[`trigproj_${g.name}`] ? [] : g.items,
      ),
    ];
  }
  return base;
}

export function nextSessionPastRemoved(
  ordered: InboxSession[],
  currentId: string,
  removed: ReadonlySet<string>,
): InboxSession | undefined {
  const idx = ordered.findIndex((s) => s._id === currentId);
  return (
    ordered.slice(idx + 1).find((s) => !removed.has(s._id)) ??
    ordered.find((s) => !removed.has(s._id))
  );
}

export const BLANK_SESSION_REUSE_WINDOW_MS = 12 * 60 * 60 * 1000;

export function findReusableBlankSession(
  state: {
    sessions: Record<string, InboxSession>;
    pendingMessages: Record<string, any[]>;
    pendingSessionCreates: Record<string, Promise<string>>;
    currentUser?: any;
  },
  opts: { agentType: string; projectPath?: string; gitRoot?: string },
  now: number = Date.now(),
): string | null {
  const me = state.currentUser?._id?.toString?.();
  const wantPath = opts.projectPath || opts.gitRoot;
  if (!wantPath) return null;
  let best: InboxSession | null = null;
  let bestBorn = 0;
  for (const s of Object.values(state.sessions)) {
    if ((s.message_count ?? 0) !== 0 || s.has_pending) continue;

    if (!isConvexId(s._id) && !state.pendingSessionCreates[s._id]) continue;
    if (state.pendingMessages[s._id]?.length) continue;

    if (
      s.inbox_dismissed_at ||
      s.inbox_stashed_at ||
      s.inbox_snoozed_until ||
      s.is_pinned
    )
      continue;
    if (
      s.is_subagent ||
      s.parent_conversation_id ||
      s.worktree_name ||
      s.workflow_run_id
    )
      continue;
    if (s.active_task || s.active_plan) continue;
    if (s.agent_type !== opts.agentType) continue;
    if ((s.project_path || s.git_root) !== wantPath) continue;

    if (s.user_id && (!me || s.user_id.toString() !== me)) continue;
    const born = s.started_at ?? s.updated_at ?? 0;
    if (!born || now - born > BLANK_SESSION_REUSE_WINDOW_MS) continue;
    if (born > bestBorn) {
      best = s;
      bestBorn = born;
    }
  }
  return best?._id ?? null;
}
