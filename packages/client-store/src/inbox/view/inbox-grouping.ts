import type { InboxSession, SessionRoleSnapshot } from "../../inbox-store";
import type { BucketItem } from "../../slices/buckets-and-reads-slice";
import type { PlanItem } from "../../slices/plans-projects-slice";
import { sortLabels } from "../utils/manual-ordering";
import { getProjectName } from "../utils/project-paths";
import {
  sessionWorkState,
  orchestrationGroupLabelOf,
} from "../utils/session-classify";
import { isOrphanOrSubagent } from "@codecast/inbox/inboxMembership";
import {
  type InboxBucket,
  inboxSortTimeOfRow,
  inboxEpoch,
} from "@codecast/inbox/inboxProjection";
import type { WorkState } from "@codecast/sessions/workState";
import {
  type PlanStanding,
  type PlanMember,
  derivePlanState,
  PLAN_STATE_RANK,
  PLAN_MOVING_MS,
} from "@codecast/tasks/planState";

export const byPinThenActivity = (a: InboxSession, b: InboxSession) =>
  Number(!!b.is_pinned) - Number(!!a.is_pinned) ||
  (b.updated_at ?? 0) - (a.updated_at ?? 0);

function buildProjectGroups(
  byProject: Map<string, InboxSession[]>,
): Array<{ name: string; items: InboxSession[] }> {
  return Array.from(byProject.entries())
    .map(([name, list]) => ({ name, items: list.sort(byPinThenActivity) }))
    .sort(
      (a, b) =>
        (a.name === "other" ? 1 : 0) - (b.name === "other" ? 1 : 0) ||
        b.items.length - a.items.length,
    );
}

export function groupSessionsBy<G>(
  items: InboxSession[],
  keyOf: (s: InboxSession) => string | null,
  buildPrimary: (byPrimary: Map<string, InboxSession[]>) => G[],
): {
  primaryGroups: G[];
  projectGroups: Array<{ name: string; items: InboxSession[] }>;
} {
  const byPrimary = new Map<string, InboxSession[]>();
  const byProject = new Map<string, InboxSession[]>();
  const seen = new Set<string>();
  for (const sess of items) {
    if (seen.has(sess._id)) continue;
    seen.add(sess._id);
    const k = keyOf(sess);
    if (k !== null) {
      if (!byPrimary.has(k)) byPrimary.set(k, []);
      byPrimary.get(k)!.push(sess);
    } else {
      const project = getProjectName(sess.git_root, sess.project_path);
      const pkey = project === "unknown" ? "other" : project;
      if (!byProject.has(pkey)) byProject.set(pkey, []);
      byProject.get(pkey)!.push(sess);
    }
  }
  return {
    primaryGroups: buildPrimary(byPrimary),
    projectGroups: buildProjectGroups(byProject),
  };
}

export function groupSessionsForLabelView(
  items: InboxSession[],
  buckets: Record<string, BucketItem>,
  bucketByConv: Record<string, string | undefined>,
): {
  labelGroups: Array<{ bucket: BucketItem; items: InboxSession[] }>;
  projectGroups: Array<{ name: string; items: InboxSession[] }>;
} {
  const { primaryGroups, projectGroups } = groupSessionsBy(
    items,

    (sess) => {
      const b = bucketByConv[sess._id];
      return b && buckets[b] && !buckets[b].archived_at ? b : null;
    },

    (byBucket) =>
      sortLabels(buckets)
        .map((bucket) => ({
          bucket,
          items: (byBucket.get(bucket._id) ?? []).sort(byPinThenActivity),
        }))
        .filter((g) => g.items.length > 0),
  );
  return { labelGroups: primaryGroups, projectGroups };
}

export function groupSessionsByMachine(
  items: InboxSession[],
  named: (deviceId: string) => boolean,
): {
  machineGroups: Array<{ deviceId: string; items: InboxSession[] }>;
  projectGroups: Array<{ name: string; items: InboxSession[] }>;
} {
  const { primaryGroups, projectGroups } = groupSessionsBy(
    items,
    (sess) =>
      sess.owner_device_id && named(sess.owner_device_id)
        ? sess.owner_device_id
        : null,
    (byMachine) =>
      Array.from(byMachine.entries())
        .map(([deviceId, list]) => ({
          deviceId,
          items: list.sort(byPinThenActivity),
        }))
        .sort((a, b) => b.items.length - a.items.length),
  );
  return { machineGroups: primaryGroups, projectGroups };
}

export type PlanGroup = {
  key: string;
  label: string;

  title: string;
  items: InboxSession[];
  standing: PlanStanding;
  plan: PlanItem | null;

  role: SessionRoleSnapshot | null;
};

export type RestingPlan = { plan: PlanItem; state: "stalled" | "finished" };

export const PLAN_TIERS = ["needs_you", "moving", "parked", "quiet"] as const;

export type PlanTier = (typeof PLAN_TIERS)[number];

export function planTierOf(state: PlanStanding["state"]): PlanTier {
  return state === "needs_you" || state === "moving" || state === "parked"
    ? state
    : "quiet";
}

const TIER_OPEN_BY_DEFAULT: Record<PlanTier, boolean> = {
  needs_you: true,
  moving: true,
  parked: false,
  quiet: false,
};

export const planTierKey = (tier: PlanTier) =>
  `plan_tier_${tier}_${TIER_OPEN_BY_DEFAULT[tier] ? "closed" : "open"}`;

export function planTierFolded(
  tier: PlanTier,
  collapsed: Record<string, boolean>,
): boolean {
  return TIER_OPEN_BY_DEFAULT[tier]
    ? !!collapsed[planTierKey(tier)]
    : !collapsed[planTierKey(tier)];
}

const QUIET_BUCKETS: ReadonlySet<InboxBucket> = new Set<InboxBucket>([
  "hidden",
  "stashed",
  "snoozed",
  "dismissed",
]);

const SURFACED_PLAN_STATES: ReadonlySet<PlanStanding["state"]> = new Set([
  "needs_you",
  "moving",
  "parked",
]);

export function groupSessionsByPlan(
  items: InboxSession[],
  opts: {
    plans?: Record<string, PlanItem>;
    placements?: ReadonlyMap<
      string,
      { bucket: InboxBucket; work_state: WorkState }
    >;

    sessions?: Record<string, InboxSession>;

    restingFrom?: readonly PlanItem[];
    now?: number;
  } = {},
): {
  planGroups: PlanGroup[];
  projectGroups: Array<{ name: string; items: InboxSession[] }>;
  restingPlans: RestingPlan[];
} {
  const now = opts.now ?? Date.now();
  const plans = opts.plans ?? {};
  const memberOf = (sess: InboxSession): PlanMember => {
    const placed = opts.placements?.get(sess._id);

    let work_state: WorkState =
      placed?.bucket === "questions"
        ? "needs_input"
        : (placed?.work_state ?? sessionWorkState(sess, now));
    const quiet = placed
      ? QUIET_BUCKETS.has(placed.bucket)
      : !!(sess.inbox_stashed_at || sess.is_anchor || sess.standing_role_id);
    if (work_state === "needs_input" && quiet) work_state = "done";
    return {
      id: sess._id,
      work_state,
      at: inboxSortTimeOfRow(sess, work_state, inboxEpoch(now)).at,
    };
  };
  const { primaryGroups: listed, projectGroups } = groupSessionsBy(
    items,
    (sess) => sess.active_plan?.short_id ?? null,
    (byPlan) => Array.from(byPlan.entries()),
  );
  const listedByPlan = new Map(listed);
  const boundByPlan = new Map<string, InboxSession[]>();
  for (const sess of Object.values(opts.sessions ?? {})) {
    const key = sess.active_plan?.short_id;
    if (!key || sess.inbox_dismissed_at || sess.inbox_killed_at) continue;
    if (!boundByPlan.has(key)) boundByPlan.set(key, []);
    boundByPlan.get(key)!.push(sess);
  }
  const planGroups: PlanGroup[] = [];
  for (const key of new Set([...listedByPlan.keys(), ...boundByPlan.keys()])) {
    const shown = listedByPlan.get(key) ?? [];
    const members = new Map(
      [...(boundByPlan.get(key) ?? []), ...shown].map((x) => [x._id, x]),
    );
    const any = shown[0] ?? members.values().next().value!;
    const plan = plans[any.active_plan!._id] ?? null;
    const standing = derivePlanState(
      plan,
      [...members.values()].map(memberOf),
      now,
    );
    if (!shown.length && !SURFACED_PLAN_STATES.has(standing.state)) continue;
    const sorted = [...members.values()].sort(byPinThenActivity);

    const roots = sorted.filter(
      (x) => !x.spawned_by_conversation_id && !isOrphanOrSubagent(x),
    );
    const lead = (roots.length ? roots : sorted).reduce((a, b) =>
      (b.message_count ?? 0) > (a.message_count ?? 0) ? b : a,
    );
    planGroups.push({
      key,
      label: orchestrationGroupLabelOf(any)!,
      title: plan?.title ?? any.active_plan!.title,
      items: [lead, ...shown.filter((x) => x !== lead).sort(byPinThenActivity)],
      standing,
      plan,
      role: lead.role ?? null,
    });
  }

  planGroups.sort(
    (a, b) =>
      PLAN_STATE_RANK[a.standing.state] - PLAN_STATE_RANK[b.standing.state] ||
      (a.standing.askedAt ?? 0) - (b.standing.askedAt ?? 0) ||
      (b.standing.movedAt ?? 0) - (a.standing.movedAt ?? 0) ||
      b.items.length - a.items.length ||
      a.label.localeCompare(b.label),
  );
  const grouped = new Set(planGroups.map((g) => g.items[0].active_plan!._id));
  const restingPlans: RestingPlan[] = [];
  for (const plan of opts.restingFrom ?? Object.values(plans)) {
    if (grouped.has(plan._id) || !plan.progress?.total) continue;

    if (now - (plan.updated_at ?? 0) < PLAN_MOVING_MS) continue;
    const { state } = derivePlanState(plan, [], now);
    if (state === "stalled" || state === "finished")
      restingPlans.push({ plan, state });
  }
  restingPlans.sort(
    (a, b) => (b.plan.updated_at ?? 0) - (a.plan.updated_at ?? 0),
  );
  return { planGroups, projectGroups, restingPlans };
}
