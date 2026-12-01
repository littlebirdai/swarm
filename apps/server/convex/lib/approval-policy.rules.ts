import type { Doc } from "../_generated/dataModel";
import {
  resolveApprovalLevel,
  type OwnerApprovalPolicy,
  type ResolvedApprovalLevel,
  type TeamApprovalPolicy,
} from "@codecast/policy/approval-policy";
type DbCtx = { db: any };

type PolicyConversation = Pick<
  Doc<"conversations">,
  "_id" | "user_id" | "team_id" | "owner_device_id"
>;

export interface ConversationApprovalLayers {
  team: TeamApprovalPolicy | null;
  user: OwnerApprovalPolicy | null;
  machineOwner: OwnerApprovalPolicy | null;
  version: { team: number; user: number; device: number };
}

export async function loadConversationApprovalLayers(
  ctx: DbCtx,
  conv: Pick<Doc<"conversations">, "user_id" | "team_id" | "owner_device_id">,
): Promise<ConversationApprovalLayers> {
  const [membership, teamDoc, userDoc, deviceDoc] = await Promise.all([
    conv.team_id
      ? ctx.db
          .query("team_memberships")
          .withIndex("by_user_team", (q: any) =>
            q.eq("user_id", conv.user_id).eq("team_id", conv.team_id),
          )
          .first()
      : null,
    conv.team_id ? ctx.db.get(conv.team_id) : null,
    ctx.db.get(conv.user_id),
    conv.owner_device_id
      ? ctx.db
          .query("devices")
          .withIndex("by_user_device", (q: any) =>
            q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id),
          )
          .first()
      : null,
  ]);
  const activeTeam =
    membership && teamDoc && !teamDoc.deleted_at ? teamDoc : null;
  return {
    version: {
      team: activeTeam?.approval_policy_version ?? 0,
      user: userDoc?.approval_policy_version ?? 0,
      device: deviceDoc?.approval_policy_version ?? 0,
    },
    team: activeTeam?.approval_policy ?? null,
    user: userDoc?.approval_policy ?? null,
    machineOwner: deviceDoc?.approval_policy ?? null,
  };
}

export async function resolveConversationApproval(
  ctx: DbCtx,
  conv: Pick<Doc<"conversations">, "user_id" | "team_id" | "owner_device_id">,
  actionType: string,
): Promise<ResolvedApprovalLevel> {
  const layers = await loadConversationApprovalLayers(ctx, conv);
  return resolveApprovalLevel(actionType, layers);
}
