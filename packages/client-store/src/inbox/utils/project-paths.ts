import {
  type MachineCandidate,
  pathOnMyMachines,
  savedDefaultProject,
} from "@codecast/machines/machine-picker";
import { projectRootOf } from "@codecast/machines/recent-project-paths";
import type { InboxSession } from "../../inbox-store";
import { projectAxisNoun } from "../../work-projects";

export function getProjectName(gitRoot?: string, projectPath?: string): string {
  const path = gitRoot || projectPath;
  if (!path) return "unknown";
  return path.split("/").filter(Boolean).pop() || "unknown";
}

export function resolveComposeProjectPath(opts: {
  context?: { projectPath?: string; gitRoot?: string };
  conversation: { projectPath?: string; gitRoot?: string };
  activeProjectFilter?: string | null;
  activeProjectPath?: string | null;

  chipFilterExclude?: boolean;
  recentProjects?: Array<{ path: string; team_id?: string | null }>;
  machineRoster?: Array<Pick<MachineCandidate, "local_project_roots">>;
  teamId?: string | null;

  defaultProject?: string;
}): string | undefined {
  const { context, conversation, recentProjects, machineRoster, teamId } = opts;
  const teamPath = teamId
    ? recentProjects?.find(
        (p) =>
          p.team_id != null &&
          String(p.team_id) === teamId &&
          (!machineRoster || pathOnMyMachines(machineRoster, p.path)),
      )?.path
    : undefined;
  const activeProjectFilter = opts.chipFilterExclude
    ? null
    : opts.activeProjectFilter;
  const activeProjectPath = opts.chipFilterExclude
    ? null
    : opts.activeProjectPath;

  const rawConvPath =
    !activeProjectFilter ||
    projectAxisNoun(activeProjectFilter) !== "folder" ||
    getProjectName(conversation.gitRoot, conversation.projectPath) ===
      activeProjectFilter
      ? conversation.projectPath || conversation.gitRoot
      : undefined;

  const convPath =
    rawConvPath &&
    (!machineRoster || pathOnMyMachines(machineRoster, rawConvPath))
      ? projectRootOf(rawConvPath)
      : undefined;
  const chipPath = ownCheckoutPath(activeProjectPath, {
    name: activeProjectFilter,
    recentProjects,
    machineRoster,
  });
  const recentPath = recentProjects?.find(
    (p) => !machineRoster || pathOnMyMachines(machineRoster, p.path),
  )?.path;
  return (
    context?.projectPath ||
    context?.gitRoot ||
    teamPath ||
    opts.defaultProject ||
    convPath ||
    chipPath ||
    recentPath ||
    undefined
  );
}

export function ownCheckoutPath(
  path: string | null | undefined,
  opts: {
    name?: string | null;
    sessions?: Record<string, InboxSession>;
    recentProjects?: Array<{ path: string }>;
    machineRoster?: Array<Pick<MachineCandidate, "local_project_roots">>;
  },
): string | undefined {
  if (!path) return undefined;
  if (!opts.machineRoster || pathOnMyMachines(opts.machineRoster, path))
    return path;
  return findProjectPathByName(opts.name || getProjectName(path), opts);
}

export function defaultNewSessionPath(
  st: {
    currentConversation: { projectPath?: string; gitRoot?: string };
    activeProjectFilter?: string | null;
    activeProjectPath?: string | null;
    chipFilterExclude?: boolean;
    recentProjects?: Array<{ path: string; team_id?: string | null }>;
    machineRoster?: Array<Pick<MachineCandidate, "local_project_roots">>;
    clientState?: { ui?: { default_project?: string | null } | null };
  },
  teamId?: string | null,
): string | undefined {
  return resolveComposeProjectPath({
    teamId,
    defaultProject: savedDefaultProject(
      st.clientState?.ui,
      st.machineRoster ?? [],
    ),
    conversation: st.currentConversation,
    activeProjectFilter: st.activeProjectFilter,
    activeProjectPath: st.activeProjectPath,
    chipFilterExclude: st.chipFilterExclude,
    recentProjects: st.recentProjects,
    machineRoster: st.machineRoster,
  });
}

export function findProjectPathByName(
  name: string,
  opts: {
    sessions?: Record<string, InboxSession>;
    recentProjects?: Array<{ path: string }>;
    machineRoster?: Array<Pick<MachineCandidate, "local_project_roots">>;
  },
): string | undefined {
  const { sessions, recentProjects, machineRoster } = opts;
  const onMine = (p: string) =>
    !machineRoster || pathOnMyMachines(machineRoster, p);
  const recent = recentProjects?.find(
    (r) => getProjectName(r.path) === name && onMine(r.path),
  );
  if (recent) return recent.path;
  for (const s of Object.values(sessions ?? {})) {
    const p = s.git_root || s.project_path;
    if (p && getProjectName(s.git_root, s.project_path) === name && onMine(p))
      return p;
  }
  for (const d of machineRoster ?? []) {
    const root = d.local_project_roots?.find((r) => getProjectName(r) === name);
    if (root) return root;
  }
  return undefined;
}
