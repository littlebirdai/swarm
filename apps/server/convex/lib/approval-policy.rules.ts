import type { Doc } from "../_generated/dataModel";
import { isUnattendedConversation } from "@codecast/sessions/unattended";
import {
  collectApprovalRulesForAction,
  evaluateApprovalPolicy,
  resolveApprovalLevel,
  type ApprovalLevel,
  type ApprovalLevelSource,
  type OwnerApprovalPolicy,
  type ResolvedApprovalLevel,
  type TeamApprovalPolicy,
} from "@codecast/policy/approval-policy";
import {
  permissionRuleLabel,
  type PermissionRule,
  type PermissionRuleRequest,
} from "@codecast/policy/permissionRules";

type DbCtx = { db: any };

type PolicyConversation = Pick<
  Doc<"conversations">,
  "_id" | "user_id" | "team_id" | "owner_device_id"
> &
  Parameters<typeof isUnattendedConversation>[0];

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

export type PolicySettlement =
  | {
      action: "allow";
      reason: "policy" | "rule";
      level: ApprovalLevel;
      source: ApprovalLevelSource;
    }
  | {
      action: "deny";
      reason: "policy" | "rule" | "unattended";
      level: ApprovalLevel;
      source: ApprovalLevelSource;
      message: string;
    }
  | {
      action: "ask";
      level: ApprovalLevel;
      source: ApprovalLevelSource;
    };

const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;

export async function settleConversationPermission(
  ctx: DbCtx,
  conv: PolicyConversation,
  request: PermissionRuleRequest,
  savedRules: readonly PermissionRule[],
): Promise<PolicySettlement> {
  const layers = await loadConversationApprovalLayers(ctx, conv);
  const resolved = resolveApprovalLevel(request.permission, layers);
  const combinedRules = collectApprovalRulesForAction(request.permission, {
    saved: savedRules,
    ...layers,
  });
  const evaluation = evaluateApprovalPolicy(request, {
    level: resolved.level,
    rules: combinedRules,
    unattended: isUnattendedConversation(conv),
  });
  if (evaluation.action === "deny") {
    if (evaluation.reason === "rule") {
      return {
        action: "deny",
        reason: "rule",
        level: resolved.level,
        source: resolved.source,
        message: `Codecast is set never to allow ${code(permissionRuleLabel(evaluation.rule))} in this project, so ${code(evaluation.pattern.length > 200 ? `${evaluation.pattern.slice(0, 200)}…` : evaluation.pattern)} was not run. Do the work another way, or leave this step to a person.`,
      };
    }
    if (evaluation.reason === "policy") {
      return {
        action: "deny",
        reason: "policy",
        level: resolved.level,
        source: resolved.source,
        message: `Approval policy refuses ${code(request.permission)} actions in this session. Do the work another way, or leave this step to a person.`,
      };
    }
    const shown = evaluation.uncovered
      .slice(0, 5)
      .map((p) => code(p.length > 200 ? `${p.slice(0, 200)}…` : p));
    const what = shown.length ? shown.join(", ") : "this call";
    return {
      action: "deny",
      reason: "unattended",
      level: resolved.level,
      source: resolved.source,
      message: `Nobody is watching this session to approve it, and no saved codecast approval covers ${what}, so it was denied. Reach the goal without it if you can. If it is truly needed, ask a person through \`cast decide\` and wait for the answer, or report it as blocked.`,
    };
  }
  if (evaluation.action === "allow") {
    return {
      action: "allow",
      reason: evaluation.reason,
      level: resolved.level,
      source: resolved.source,
    };
  }
  return {
    action: "ask",
    level: resolved.level,
    source: resolved.source,
  };
}
