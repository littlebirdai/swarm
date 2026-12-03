import type { Id } from "@codecast/convex/convex/_generated/dataModel";

export * from "@codecast/team/workspace-scope";

/** A workspace key as the args a scoped Convex query takes: a team's id, or personal. */
export function scopeArgsOf(
  workspace: string | null | undefined,
): { workspace: "team"; team_id: Id<"teams"> } | { workspace: "personal" } {
  return workspace?.startsWith("team:")
    ? { workspace: "team", team_id: workspace.slice(5) as Id<"teams"> }
    : { workspace: "personal" };
}
