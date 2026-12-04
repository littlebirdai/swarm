// Trial projects (convex lineTrial.ts) for the /trial page: the workspace's
// trial cards and projects, each feed the whole set of one workspace (several
// workspaces can be fed at once: the line's For you lists every one), and each
// trial's spend, one row per project.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useFeederWorkspace } from "./useWorkspaceArgs";
import {
  useActiveWorkspaceKey,
  useWorkspacesCollection,
} from "./useWorkspaceCollection";
import type { WorkspaceKey } from "../lib/workspaceScope";
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { trialHref } from "../lib/trialHref";
import { currentOnly } from "@codecast/line/superseded";
import type {
  TrialCardRow,
  TrialRunRow,
  TrialProjectRow,
  TrialSpendRow,
} from "@codecast/client-models/line/trial-types";

const api = _api as any;

export type {
  TrialCardRow,
  TrialDecision,
  TrialWithdrawn,
  TrialCited,
  TrialEvidence,
  TrialRunRow,
  TrialDispatch,
  TrialProjectRow,
  TrialQuotaRow,
  TrialSpendRow,
} from "@codecast/client-models/line/trial-types";

function useTeamArgs(workspace?: string | null) {
  const { args } = useFeederWorkspace(workspace);
  const teamId = args === "skip" ? "skip" : (args.team_id ?? "");
  // The workspace is named outright: lineTrial's reads take the CLI's scope
  // args, where a bare team_id falls back to the personal workspace.
  return useMemo(
    () =>
      teamId === "skip"
        ? "skip"
        : teamId
          ? { workspace: "team" as const, team_id: teamId }
          : { workspace: "personal" as const },
    [teamId],
  );
}

/** A feed is the complete set of its workspace's rows: rows of other workspaces fed beside it stay. */
const wholeWorkspace = (key: string | null) =>
  key
    ? {
        isDelta: true,
        pruneAbsentScope: (r: { workspace?: string }) => r.workspace === key,
      }
    : undefined;

/** Feeder: a workspace's trial cards, projects and runs; the active one unless `workspace` names another. */
export function useSyncTrial(workspace?: string | null) {
  const args = useTeamArgs(workspace);
  const { key } = useFeederWorkspace(workspace);
  const opts = useMemo(() => ({ syncOpts: wholeWorkspace(key) }), [key]);
  const cards = useSyncCollection(
    "trialCards",
    api.lineTrial.cards,
    args as any,
    opts,
  );
  useSyncCollection("trialProjects", api.lineTrial.projects, args as any, opts);
  useSyncCollection("trialRuns", api.lineTrial.runs, args as any, opts);
  return cards;
}

/** The query answers one project's row; the collection takes a list. */
const SPEND_OPTS = {
  select: (row: TrialSpendRow | null) => (row ? [row] : []),
};

/** Feeder: one trial project's spend. */
export function useSyncTrialSpend(projectId: string | null) {
  const args = useTeamArgs();
  const queryArgs = useMemo(
    () =>
      args === "skip" || !projectId ? "skip" : { ...args, project: projectId },
    [args, projectId],
  );
  return useSyncCollection(
    "trialSpend",
    api.lineTrial.spend,
    queryArgs as any,
    SPEND_OPTS,
  );
}

const cardSig = (r: TrialCardRow) =>
  `${r.superseded?.why ?? ""}|${r.status}|${r.superseded_by?.card ?? r.superseded_by?.task ?? ""}|${r.answer?.key ?? ""}|${r.run_status}|${r.task_status}|${r.task_title}|${r.task_name ?? ""}|${r.updated_at}|${r.evidence ? `${r.evidence.findings}/${r.evidence.conversations}/${r.evidence.moved_to.join(",")}/${r.evidence.gone?.length ?? 0}` : ""}|${r.audience?.asked.join(",") ?? ""}`;

/** The workspaces a trial reader lists: those named, else the active one. */
function useReadKeys(
  workspaces?: readonly WorkspaceKey[],
): readonly (WorkspaceKey | null)[] {
  const active = useActiveWorkspaceKey();
  return useMemo(() => workspaces ?? [active], [workspaces, active]);
}

/** Reader: the active workspace's trial cards (or `workspaces`'), newest first. Superseded cards are left out unless `all` (history readers: a problem's attempts, a card's own page). */
export function useTrialCards(
  opts: { all?: boolean; workspaces?: readonly WorkspaceKey[] } = {},
): TrialCardRow[] {
  const rows = useWorkspacesCollection<TrialCardRow>(
    "trialCards",
    cardSig,
    useReadKeys(opts.workspaces),
  );
  const all = !!opts.all;
  return useMemo(
    () => currentOnly(rows, all).sort((a, b) => b.created_at - a.created_at),
    [rows, all],
  );
}

const runSig = (r: TrialRunRow) =>
  `${r.superseded?.why ?? ""}|${r.status}|${r.run_id}|${r.node_id}|${r.fail_reason}|${r.task_title}|${r.task_name ?? ""}|${r.updated_at}|${r.stopped?.findings ?? ""}|${r.stopped?.words ?? ""}`;

/** Reader: the active workspace's trial runs (or `workspaces`'), the latest per problem, newest first. Superseded runs are left out unless `all`. */
export function useTrialRuns(
  opts: { all?: boolean; workspaces?: readonly WorkspaceKey[] } = {},
): TrialRunRow[] {
  const all = !!opts.all;
  const rows = useWorkspacesCollection<TrialRunRow>(
    "trialRuns",
    runSig,
    useReadKeys(opts.workspaces),
  );
  return useMemo(
    () => currentOnly(rows, all).sort((a, b) => b.updated_at - a.updated_at),
    [rows, all],
  );
}

/** Reader: the active workspace's trial projects (or `workspaces`'). */
export function useTrialProjects(
  workspaces?: readonly WorkspaceKey[],
): TrialProjectRow[] {
  return useWorkspacesCollection<TrialProjectRow>(
    "trialProjects",
    projectSig,
    useReadKeys(workspaces),
  );
}
const projectSig = (r: TrialProjectRow) =>
  `${r.title}|${r.since}|${r.dispatch === undefined ? "?" : r.dispatch ? `${r.dispatch.held ?? ""}|${r.dispatch.cap_usd}|${r.dispatch.max_runs ?? ""}` : "off"}`;

/** Reader: one trial project's spend. A row cached in an earlier shape reads as not there yet, until the server's arrives. */
export function useTrialSpend(projectId: string | null): TrialSpendRow | null {
  const s = useTrackedStore([
    (st) => (projectId ? (st as any).trialSpend?.[projectId]?.at : null),
  ]);
  const row: TrialSpendRow | null = projectId
    ? ((s as any).trialSpend?.[projectId] ?? null)
    : null;
  return row?.billed?.model?.team_budget && row.subscription ? row : null;
}

/** /trial opened on one trial project, in the workspace it lives in (lib/trialHref), so the link lands on that trial
 *  whatever workspace the app sits on. The project row the store holds names both; without it, plain /trial. */
export function useTrialHref(
  projectId: string | null | undefined,
  card?: string | null,
  tab?: string | null,
): string {
  const row = useInboxStore((s) => {
    if (!projectId) return null;
    const p =
      (
        s.projects as
          | Record<string, { short_id?: string; workspace?: string | null }>
          | undefined
      )?.[projectId] ??
      (
        s as {
          trialProjects?: Record<
            string,
            { short_id?: string; workspace?: string | null }
          >;
        }
      ).trialProjects?.[projectId];
    return p ? `${p.workspace ?? ""}|${p.short_id ?? projectId}` : null;
  });
  // Pressed on /line, the trial page leads back to the very item (lib/trialHref `from`).
  const from =
    typeof window === "undefined"
      ? null
      : `${window.location.pathname}${window.location.search}`;
  if (!row) return trialHref({ card, tab, from });
  const [workspace, project] = row.split("|");
  return trialHref({ workspace: workspace || null, project, card, tab, from });
}
