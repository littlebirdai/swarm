// The server half of codecast's permission rules (@codecast/policy/permissionRules has the parsing and matching). A rule belongs to the
// person whose sessions it settles, and applies inside one project (the
// repository, so its worktrees and clones share it) and one workspace (the
// team the session works in, or the person's own: a rule kept in a team's
// session does not settle their personal work, nor the reverse). The
// workspace is the session's team, not its visibility, so making a session
// private keeps the rules it works under.
// Only its owner reads or removes it: an approval governs commands on the
// owner's own machines, and nobody else's answer may widen that.
import type { Doc } from "../_generated/dataModel";
import { repositoryKeyOfRemote } from "@codecast/capabilities/capabilityScopes";

type ConvLike = Pick<
  Doc<"conversations">,
  "_id" | "user_id" | "team_id" | "git_remote_url" | "git_root" | "project_path"
>;

/** The project a conversation's rules live under: its repository (owner/name,
 *  the key every clone and worktree share), else its checkout path. */
export function permissionProjectKey(
  conv: Pick<ConvLike, "git_remote_url" | "git_root" | "project_path">,
): string {
  return (
    repositoryKeyOfRemote(conv.git_remote_url) ||
    conv.git_root ||
    conv.project_path ||
    ""
  );
}

/** The workspace a conversation's rules live under. Scope, not access: the
 *  rule is read by its owner alone. */
export function permissionScopeKey(
  conv: Pick<ConvLike, "user_id" | "team_id">,
): string {
  return conv.team_id ? `team:${conv.team_id}` : `user:${conv.user_id}`;
}

type Ctx = { db: any };

export async function rulesForConversation(
  ctx: Ctx,
  conv: Omit<ConvLike, "_id">,
): Promise<Doc<"permission_rules">[]> {
  // No repository and no path: no project to hold rules, so none apply.
  if (!permissionProjectKey(conv)) return [];
  const scope = permissionScopeKey(conv);
  const rows: Doc<"permission_rules">[] = await ctx.db
    .query("permission_rules")
    .withIndex("by_user_project", (q: any) =>
      q.eq("user_id", conv.user_id).eq("project", permissionProjectKey(conv)),
    )
    .collect();
  return rows.filter((r) => r.scope === scope);
}
