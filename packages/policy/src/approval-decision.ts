import {
  collectApprovalRulesForAction,
  hasRelevantDenyRule,
  resolveApprovalLevel,
  teamApprovalEntry,
  type ApprovalLevel,
  type ApprovalLayers,
} from "./approval-policy";
import {
  evaluatePermission,
  type PermissionRuleRequest,
} from "./permissionRules";

export type ApprovalRequestClass =
  | "plain"
  | "opaque"
  | "protected"
  | "inert"
  | "question"
  | "unclassified";

export type ApprovalAspect = PermissionRuleRequest & {
  class: ApprovalRequestClass;
};

export type ApprovalDecision =
  | { outcome: "allow"; reason: "policy" | "rule" }
  | {
      outcome: "deny";
      reason: "floor" | "rule" | "opaque" | "policy" | "unclassified";
    }
  | {
      outcome: "ask";
      reason: "protected" | "question" | "policy" | "provider_asked";
    }
  | { outcome: "defer"; reason: "agent_decides" };

const PRIORITY: Record<ApprovalDecision["outcome"], number> = {
  allow: 0,
  defer: 1,
  ask: 2,
  deny: 3,
};

function exactLayers(
  actionKey: string,
  layers: ApprovalLayers,
): ApprovalLayers {
  const team = layers.team?.actions[actionKey];
  const user = layers.user?.actions[actionKey];
  const machine = layers.machineOwner?.actions[actionKey];
  return {
    team: team ? { actions: { [actionKey]: team } } : null,
    user: user ? { actions: { [actionKey]: user } } : null,
    machineOwner: machine ? { actions: { [actionKey]: machine } } : null,
  };
}

function decideAspect(
  aspect: ApprovalAspect,
  layers: ApprovalLayers,
  stage: "pre_check" | "provider_asked" | "no_open_turn",
  toolFence: readonly string[] | undefined,
): ApprovalDecision {
  if (aspect.class === "unclassified")
    return { outcome: "deny", reason: "unclassified" };
  if (aspect.class === "question")
    return { outcome: "ask", reason: "question" };

  const key = aspect.permission.trim().toLowerCase();
  const request = {
    ...aspect,
    permission: key,
    opaque: aspect.class === "opaque" || aspect.opaque,
  };
  const inert = aspect.class === "inert";
  const rules = collectApprovalRulesForAction(key, layers);
  const relevantRules = inert
    ? rules.filter((rule) => rule.permission === key)
    : rules;

  if (
    (toolFence !== undefined && !toolFence.includes(key)) ||
    evaluatePermission(
      request,
      (layers.team?.denylist ?? []).filter(
        (rule) => !inert || rule.permission === key,
      ),
    ).action === "deny"
  ) {
    return { outcome: "deny", reason: "floor" };
  }
  const verdict = evaluatePermission(request, relevantRules);
  if (verdict.action === "deny") return { outcome: "deny", reason: "rule" };
  if (request.opaque && hasRelevantDenyRule(key, relevantRules)) {
    return { outcome: "deny", reason: "opaque" };
  }

  const { level } = resolveApprovalLevel(
    key,
    inert ? exactLayers(key, layers) : layers,
  );
  if (level === "never") return { outcome: "deny", reason: "policy" };
  if (aspect.class === "protected")
    return { outcome: "ask", reason: "protected" };
  if (inert || level === "always_allow")
    return { outcome: "allow", reason: "policy" };
  if (verdict.action === "allow") return { outcome: "allow", reason: "rule" };
  if (level === "always_ask") return { outcome: "ask", reason: "policy" };
  if (stage === "provider_asked")
    return { outcome: "ask", reason: "provider_asked" };
  return { outcome: "defer", reason: "agent_decides" };
}

export function decideApproval(
  aspects: readonly ApprovalAspect[],
  layers: ApprovalLayers,
  stage: "pre_check" | "provider_asked" | "no_open_turn",
  toolFence?: readonly string[],
): ApprovalDecision {
  if (aspects.length === 0) return { outcome: "deny", reason: "unclassified" };
  let decision: ApprovalDecision = { outcome: "allow", reason: "policy" };
  for (const aspect of aspects) {
    const next = decideAspect(aspect, layers, stage, toolFence);
    if (
      PRIORITY[next.outcome] > PRIORITY[decision.outcome] ||
      (next.reason === "rule" && decision.outcome === "allow")
    ) {
      decision = next;
    }
    if (decision.outcome === "deny") return decision;
  }
  return decision;
}

export interface ApprovalLaunchFacts {
  rule?: "l4";
  multi_agent?: boolean;
  view_image?: boolean;
  mcp_enabled?: readonly string[];
}

export function codexApprovalLaunchFacts(
  configuredServers: readonly string[],
  layers: ApprovalLayers,
) {
  const agentRules = collectApprovalRulesForAction("agent", layers);
  return {
    multi_agent:
      resolveApprovalLevel("agent", layers).level !== "never" &&
      !hasRelevantDenyRule("agent", agentRules),
    view_image: resolveApprovalLevel("image", layers).level !== "never",
    mcp_enabled: configuredServers.filter(
      (server) =>
        resolveApprovalLevel(`mcp__${server}`, layers).level !== "never",
    ),
  };
}

export function approvalLaunchAllowed(
  launch: ApprovalLaunchFacts,
  layers: ApprovalLayers,
): boolean {
  const keys = new Set([
    "*",
    ...Object.keys(layers.team?.actions ?? {}),
    ...Object.keys(layers.user?.actions ?? {}),
    ...Object.keys(layers.machineOwner?.actions ?? {}),
  ]);
  const rules = [
    ...(layers.team?.denylist ?? []),
    ...(layers.user?.denylist ?? []),
    ...(layers.machineOwner?.denylist ?? []),
    ...(layers.saved ?? []),
  ];
  if (launch.rule === "l4") {
    if (rules.some((rule) => rule.action === "deny")) return false;
    for (const key of keys) {
      const { level } = resolveApprovalLevel(key, layers);
      if (level === "always_ask" || level === "never") return false;
      if (
        teamApprovalEntry(key, layers)?.enforcement === "team" &&
        toolRequiresApproval(teamApprovalEntry(key, layers)?.level)
      )
        return false;
    }
    return true;
  }
  if (
    launch.multi_agent &&
    (resolveApprovalLevel("agent", layers).level === "never" ||
      hasRelevantDenyRule("agent", rules))
  )
    return false;
  if (
    launch.view_image &&
    resolveApprovalLevel("image", layers).level === "never"
  )
    return false;
  return !(launch.mcp_enabled ?? []).some(
    (server) =>
      resolveApprovalLevel(`mcp__${server}`, layers).level === "never",
  );
}

function toolRequiresApproval(level: ApprovalLevel | undefined) {
  return level === "always_ask" || level === "never";
}
