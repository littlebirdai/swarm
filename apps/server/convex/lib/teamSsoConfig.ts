import {
  effectiveSsoPhase,
  type SsoPhase,
  type TeamSsoState,
} from "@codecast/policy/sso-state";
import type { Doc, Id } from "../_generated/dataModel";
import { workspaceKey } from "./accessKeys";

export const LAST_SSO_RECOVERY_ADMIN =
  "Cannot remove or demote the last SSO recovery admin while SSO is enforced";

export function teamSsoConfig(
  ctx: { db: any },
  teamId: Id<"teams">,
): Promise<Doc<"team_sso_configs"> | null> {
  return ctx.db
    .query("team_sso_configs")
    .withIndex("by_workspace", (q: any) =>
      q.eq("workspace", workspaceKey({ type: "team", teamId })),
    )
    .first();
}

export function teamSsoStateOf(
  row: Doc<"team_sso_configs"> | null,
): TeamSsoState {
  if (!row)
    return {
      phase: "unconfigured",
      protocol: null,
      issuerUrl: null,
      domains: [],
      recoveryAdminIds: [],
      verifiedAt: null,
      bypassUntil: null,
      updatedAt: 0,
    };
  return {
    phase: row.phase,
    protocol: row.protocol,
    issuerUrl: row.issuer_url,
    domains: row.domains,
    recoveryAdminIds: row.recovery_admin_ids.map(String),
    verifiedAt: row.verified_at ?? null,
    bypassUntil: row.bypass_until ?? null,
    updatedAt: row.updated_at,
  };
}

export async function liveTeamAdminIds(
  ctx: { db: any },
  teamId: Id<"teams">,
): Promise<Set<string>> {
  const memberships: Doc<"team_memberships">[] = await ctx.db
    .query("team_memberships")
    .withIndex("by_team_id", (q: any) => q.eq("team_id", teamId))
    .collect();
  return new Set(
    memberships.filter((m) => m.role === "admin").map((m) => String(m.user_id)),
  );
}

export function ssoIsEnforced(state: TeamSsoState, now: number): boolean {
  const phase = effectiveSsoPhase(state, now);
  return phase === "enforced" || phase === "recovery_bypass";
}

export async function assertSsoRecoveryAdminRemains(
  ctx: { db: any },
  teamId: Id<"teams">,
  departingAdminId: Id<"users">,
): Promise<void> {
  const state = teamSsoStateOf(await teamSsoConfig(ctx, teamId));
  if (!ssoIsEnforced(state, Date.now())) return;
  if (!state.recoveryAdminIds.includes(String(departingAdminId))) return;
  const admins = await liveTeamAdminIds(ctx, teamId);
  admins.delete(String(departingAdminId));
  if (!state.recoveryAdminIds.some((id) => admins.has(id)))
    throw new Error(LAST_SSO_RECOVERY_ADMIN);
}

export async function assertNoTeamLosesLastRecoveryAdmin(
  ctx: { db: any },
  userId: Id<"users">,
): Promise<void> {
  const memberships: Doc<"team_memberships">[] = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  for (const m of memberships) {
    if (m.role !== "admin") continue;
    const team = await ctx.db.get(m.team_id);
    if (!team || team.deleted_at) continue;
    await assertSsoRecoveryAdminRemains(ctx, m.team_id, userId);
  }
}

export async function teamSsoClaimsByPhase(
  ctx: { db: any },
  phases: readonly SsoPhase[],
): Promise<Doc<"team_sso_configs">[]> {
  const sets = await Promise.all(
    phases.map((phase) =>
      ctx.db
        .query("team_sso_configs")
        .withIndex("by_phase", (q: any) => q.eq("phase", phase))
        .collect(),
    ),
  );
  return sets.flat();
}

export async function withLiveRecoveryAdmins(
  ctx: { db: any },
  teamId: Id<"teams">,
  state: TeamSsoState,
): Promise<TeamSsoState> {
  const admins = await liveTeamAdminIds(ctx, teamId);
  return {
    ...state,
    recoveryAdminIds: state.recoveryAdminIds.filter((id) => admins.has(id)),
  };
}
