import { isConvexId } from "@codecast/entities";
import {
  type MachineCandidate,
  pathOnMyMachines,
} from "@codecast/machines/machine-picker";
import {
  type FolderActivity,
  FOLDER_ACTIVE_WINDOW_MS,
} from "@codecast/inbox/rail-folder-filter";
import type { InboxSession } from "../../inbox-store";
import type { BucketAssignmentItem } from "../../slices/buckets-and-reads-slice";
import {
  workProjectChipKey,
  machineChipKey,
  type WorkProjectSource,
  workProjectOf,
} from "../../work-projects";
import { convBucketMap } from "../state/bucket-lookup";
import {
  type ProjectFilterTerm,
  type BucketFilterTerm,
  passesFilterTerms,
} from "../utils/manual-ordering";
import { getProjectName } from "../utils/project-paths";
import type { PlacedInbox } from "./placement-model";

export type InboxWalk = "yourMove" | "decisions" | "needsYou" | "done";

export function walkFilterOf(
  placed: PlacedInbox,
  walk: InboxWalk,
): (s: InboxSession) => boolean {
  if (walk === "decisions") return placed.isQuestion;
  const keep = new Set<string>();
  const add = (rows: InboxSession[]) => {
    for (const s of rows) keep.add(s._id);
  };
  if (walk !== "done") add(placed.needsInput);
  if (walk !== "needsYou") add(placed.done);
  for (const s of placed.newSessions) {
    const ws = placed.placements.get(s._id)?.work_state;
    if (
      (ws === "needs_input" && walk !== "done") ||
      (ws === "done" && walk !== "needsYou")
    )
      keep.add(s._id);
  }
  if (walk === "yourMove")
    return (s) => placed.isQuestion(s) || keep.has(s._id);
  return (s) => !placed.isQuestion(s) && keep.has(s._id);
}

export function chipFilterSection(
  items: readonly InboxSession[],
  subsByParent: ReadonlyMap<string, readonly InboxSession[]>,
  matches: (s: InboxSession) => boolean,
): InboxSession[] {
  const out: InboxSession[] = [];
  const seen = new Set<string>();
  const visit = (row: InboxSession) => {
    if (seen.has(row._id)) return;
    seen.add(row._id);
    if (matches(row)) {
      out.push(row);
      return;
    }
    for (const sub of subsByParent.get(row._id) ?? []) visit(sub);
  };
  for (const s of items) visit(s);
  return out;
}

export function visualOrderSessions(
  placed: PlacedInbox,
  projectFilters?: readonly ProjectFilterTerm[],
  opts: {
    bucketFilters?: readonly BucketFilterTerm[];
    bucketByConv?: Record<string, string | undefined>;

    collapsedSections?: Record<string, boolean>;

    walk?: InboxWalk;

    projectOf?: (sessionId: string) => string | null;
  } = {},
): InboxSession[] {
  const collapsed = opts.collapsedSections;

  const sections: Array<[InboxSession[], string]> = [
    [placed.questions, "questions"],
    [placed.pinned, "pinned"],
    [placed.newSessions, "new"],
    [placed.needsInput, "needs_input"],
    [placed.done, "done"],
    [placed.working, "working"],
    [placed.dormant, "dormant"],
  ];
  const result: InboxSession[] = [];

  const chipOn = !!(projectFilters?.length || opts.bucketFilters?.length);
  const matches = (s: InboxSession) =>
    chipMatchesSession(s, {
      projectFilters,
      bucketFilters: opts.bucketFilters,
      bucketByConv: opts.bucketByConv ?? {},
      projectOf: opts.projectOf,
    });
  for (const [section, key] of sections) {
    if (collapsed?.[key]) continue;
    result.push(
      ...(chipOn
        ? chipFilterSection(section, placed.subsByParent, matches)
        : section),
    );
  }
  return opts.walk ? result.filter(walkFilterOf(placed, opts.walk)) : result;
}

export function computeChipCounts(
  activeSessions: InboxSession[],
  bucketByConv: Record<string, string | undefined>,

  projectOf?: (sessionId: string) => string | null,
): {
  bucketCounts: Record<string, number>;
  projectCounts: Array<[string, number]>;
  projectPathByName: Record<string, string>;

  projectActivity: Record<string, FolderActivity>;

  machineCounts: Array<[string, number]>;
} {
  const bucketCounts: Record<string, number> = {};
  const projCounts: Record<string, number> = {};
  const workCounts: Record<string, number> = {};
  const machineCounts: Record<string, number> = {};
  const projectPathByName: Record<string, string> = {};
  const projectActivity: Record<string, FolderActivity> = {};
  const windowStart = Date.now() - FOLDER_ACTIVE_WINDOW_MS;
  for (const s of activeSessions) {
    const b = bucketByConv[s._id];
    if (b) bucketCounts[b] = (bucketCounts[b] || 0) + 1;
    const name = getProjectName(s.git_root, s.project_path);
    if (name !== "unknown") {
      projCounts[name] = (projCounts[name] || 0) + 1;
      if (!projectPathByName[name])
        projectPathByName[name] = s.git_root || s.project_path || "";
      const at = s.updated_at || s.started_at || 0;
      const act = (projectActivity[name] ??= { recent: 0, lastActive: 0 });
      if (at >= windowStart) act.recent += 1;
      if (at > act.lastActive) act.lastActive = at;
    }
    const work = projectOf?.(s._id);
    if (work) {
      const key = workProjectChipKey(work);
      workCounts[key] = (workCounts[key] || 0) + 1;
    }
    if (s.owner_device_id) {
      const key = machineChipKey(s.owner_device_id);
      machineCounts[key] = (machineCounts[key] || 0) + 1;
    }
  }
  const byCount = (a: [string, number], b: [string, number]) => b[1] - a[1];
  return {
    bucketCounts,
    projectCounts: [
      ...Object.entries(projCounts).sort(byCount),
      ...Object.entries(workCounts).sort(byCount),
    ],
    projectPathByName,
    projectActivity,
    machineCounts: Object.entries(machineCounts).sort(byCount),
  };
}

export function bucketProjectPath(state: {
  activeBucketFilter: string | null;
  chipFilterExclude: boolean;
  sessions: Record<string, InboxSession>;
  bucketAssignments: Record<string, BucketAssignmentItem>;
  machineRoster?: Array<Pick<MachineCandidate, "local_project_roots">>;
}): string | undefined {
  if (!state.activeBucketFilter || state.chipFilterExclude) return undefined;
  const bucketByConv = convBucketMap(state.bucketAssignments);
  let best: InboxSession | undefined;
  for (const s of Object.values(state.sessions)) {
    if (bucketByConv[s._id] !== state.activeBucketFilter) continue;
    const p = s.git_root || s.project_path;
    if (
      !p ||
      (state.machineRoster && !pathOnMyMachines(state.machineRoster, p))
    )
      continue;
    if (!best || s.updated_at > best.updated_at) best = s;
  }
  return best ? best.git_root || best.project_path : undefined;
}

export function chipBucketFilters(state: {
  activeBucketFilter?: string | null;
  chipFilterExclude?: boolean;
  extraBucketFilters?: readonly BucketFilterTerm[];
}): BucketFilterTerm[] {
  if (!state.activeBucketFilter) return [];
  return [
    { id: state.activeBucketFilter, exclude: !!state.chipFilterExclude },
    ...(state.extraBucketFilters ?? []),
  ];
}

export function chipProjectFilters(state: {
  activeProjectFilter?: string | null;
  activeProjectPath?: string | null;
  chipFilterExclude?: boolean;
  extraProjectFilters?: readonly ProjectFilterTerm[];
}): ProjectFilterTerm[] {
  if (!state.activeProjectFilter) return [];
  return [
    {
      id: state.activeProjectFilter,
      path: state.activeProjectPath ?? null,
      exclude: !!state.chipFilterExclude,
    },
    ...(state.extraProjectFilters ?? []),
  ];
}

export function projectAxisKeys(
  s: Pick<
    InboxSession,
    "_id" | "git_root" | "project_path" | "owner_device_id"
  >,
  projectOf?: (sessionId: string) => string | null,
): string[] {
  const keys = [getProjectName(s.git_root, s.project_path)];
  const project = projectOf?.(s._id);
  if (project) keys.push(workProjectChipKey(project));
  if (s.owner_device_id) keys.push(machineChipKey(s.owner_device_id));
  return keys;
}

export function chipFilterOpts(
  state: Parameters<typeof chipProjectFilters>[0] &
    Parameters<typeof chipBucketFilters>[0] &
    Partial<WorkProjectSource>,
  bucketByConv: Record<string, string | undefined>,
): ChipFilterOpts {
  return {
    projectFilters: chipProjectFilters(state),
    bucketFilters: chipBucketFilters(state),
    bucketByConv,
    projectOf: projectOfFromState(state),
  };
}

export function projectOfFromState(
  state: Partial<WorkProjectSource>,
): ((sessionId: string) => string | null) | undefined {
  if (!state.sessions) return undefined;
  const source = state as WorkProjectSource;
  return (id) => workProjectOf(source, id);
}

export type ChipFilterOpts = {
  projectFilters?: readonly ProjectFilterTerm[];
  bucketFilters?: readonly BucketFilterTerm[];
  bucketByConv: Record<string, string | undefined>;
  projectOf?: (sessionId: string) => string | null;
};

const MID_CREATE_STUB_MS = 60 * 60_000;

export function chipMatchesSession(
  s: InboxSession,
  opts: ChipFilterOpts,
): boolean {
  if (
    !isConvexId(s._id) &&
    Date.now() - Math.max(s.started_at ?? 0, s.updated_at ?? 0) <
      MID_CREATE_STUB_MS
  )
    return true;
  if (
    opts.projectFilters?.length &&
    !passesFilterTerms(opts.projectFilters, projectAxisKeys(s, opts.projectOf))
  )
    return false;
  return passesFilterTerms(opts.bucketFilters, opts.bucketByConv[s._id]);
}
