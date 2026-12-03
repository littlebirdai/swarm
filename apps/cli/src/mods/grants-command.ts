import type { Command } from "commander";
import { apiPost, type PublishDeps } from "../castApi.js";
import {
  loadWorkspaceRoster,
  resolveWorkspaceForRead,
  resolveWorkspaceForWrite,
  type Workspace,
} from "../resolveWorkspace.js";

export const GRANT_MOVES = ["approve", "suspend", "resume", "revoke"] as const;
export type GrantMove = (typeof GRANT_MOVES)[number];

type ListedGrant = {
  extension_id: string;
  state: string;
  capabilities?: string[];
  requested_capabilities?: string[];
};

export function workspaceBody(
  workspace: Workspace,
): { team_id: string } | { personal: true } {
  return workspace.kind === "team"
    ? { team_id: workspace.teamId }
    : { personal: true };
}

export function formatGrants(workspace: string, grants: ListedGrant[]): string {
  if (!grants.length) return `No extension grants in ${workspace}.`;
  const width = Math.max(...grants.map((g) => g.extension_id.length));
  const lines = grants.map((grant) => {
    const approved = grant.capabilities ?? [];
    const requested = (grant.requested_capabilities ?? []).filter(
      (capability) => !approved.includes(capability),
    );
    return [
      grant.extension_id.padEnd(width),
      grant.state.padEnd(11),
      approved.length ? approved.join(", ") : "-",
      requested.length ? `(requested: ${requested.join(", ")})` : "",
    ]
      .join("  ")
      .trimEnd();
  });
  return [workspace, ...lines].join("\n");
}

async function workspaceFor(
  deps: PublishDeps,
  team: string | undefined,
  write: boolean,
): Promise<Workspace> {
  const roster = await loadWorkspaceRoster(
    async () => await apiPost(deps, "/cli/teams", {}, { read: true }),
  );
  return write
    ? resolveWorkspaceForWrite(roster, team)
    : resolveWorkspaceForRead(roster, team);
}

export function approvedCapabilities(options: {
  capability?: string[];
  capabilities?: boolean;
}): string[] {
  const none = options.capabilities === false;
  if (none && options.capability?.length)
    throw new Error("pass --capability or --no-capabilities, not both");
  if (none) return [];
  if (!options.capability?.length)
    throw new Error(
      "approve names what it grants: --capability <capability...>, or --no-capabilities",
    );
  return options.capability;
}

const TEAM_HELP = "The workspace: a team name or id, or personal";

export function registerModGrantsCommand(
  mod: Command,
  deps: PublishDeps,
): void {
  const grants = mod
    .command("grants")
    .description(
      "Extension grants in a workspace: what each mod may do, and the moves that change it",
    )
    .option("--team <team>", TEAM_HELP)
    .option("--json", "Print JSON")
    .action(async (options: { team?: string; json?: boolean }) => {
      const workspace = await workspaceFor(deps, options.team, false);
      const res = await apiPost(
        deps,
        "/cli/mods/grants",
        workspaceBody(workspace),
        { read: true },
      );
      if (options.json)
        return console.log(JSON.stringify(res.grants ?? [], null, 2));
      console.log(formatGrants(res.workspace, res.grants ?? []));
    });

  for (const move of GRANT_MOVES) {
    const command = grants
      .command(`${move} <name>`)
      .description(
        move === "approve"
          ? "Approve a requested grant with exactly the capabilities you name"
          : move === "suspend"
            ? "Pause a grant: its calls are refused until resumed"
            : move === "resume"
              ? "Resume a suspended grant with the capabilities it held"
              : "Revoke a grant and every capability it holds",
      );
    if (move === "approve")
      command
        .option("--capability <capability...>", "A capability to grant")
        .option("--no-capabilities", "Approve with no capabilities");
    command.action(async (name: string, _options: unknown, self: Command) => {
      const options = self.optsWithGlobals<{
        team?: string;
        capability?: string[];
        capabilities?: boolean;
      }>();
      const capabilities =
        move === "approve" ? approvedCapabilities(options) : undefined;
      const workspace = await workspaceFor(deps, options.team, true);
      const res = await apiPost(deps, "/cli/mods/grant-move", {
        ...workspaceBody(workspace),
        extension_id: name,
        move,
        ...(capabilities ? { capabilities } : {}),
      });
      console.log(
        `ok ${name}: grant ${res.state} in ${res.workspace}${res.capabilities?.length ? ` (${res.capabilities.join(", ")})` : ""}`,
      );
    });
  }
}
