import {
  evaluatePermission,
  type PermissionRule,
  type PermissionRuleRequest,
} from "./permissionRules";

export const APPROVAL_LEVELS = [
  "agent_decides",
  "always_ask",
  "always_allow",
  "never",
] as const;

export type ApprovalLevel = (typeof APPROVAL_LEVELS)[number];

export const POLICY_ENFORCEMENTS = ["team", "user"] as const;

export type PolicyEnforcement = (typeof POLICY_ENFORCEMENTS)[number];

export type CodexApprovalPolicy =
  | "untrusted"
  | "on-failure"
  | "on-request"
  | "never";

export interface ApprovalAllowRule extends PermissionRule {
  action: "allow";
}

export interface ApprovalDenyRule extends PermissionRule {
  action: "deny";
}

export interface TeamActionPolicy {
  level: ApprovalLevel;
  enforcement: PolicyEnforcement;
}

export interface TeamApprovalPolicy {
  actions: Record<string, TeamActionPolicy>;
  allowlist?: ApprovalAllowRule[];
  denylist?: ApprovalDenyRule[];
}

export interface OwnerApprovalPolicy {
  actions: Record<string, ApprovalLevel>;
  allowlist?: ApprovalAllowRule[];
  denylist?: ApprovalDenyRule[];
}

export type ApprovalLevelSource =
  | "machine_owner"
  | "team"
  | "user"
  | "team_default"
  | "default";

export interface ResolvedApprovalLevel {
  level: ApprovalLevel;
  source: ApprovalLevelSource;
}

export type ApprovalEvaluation =
  | { action: "allow"; reason: "policy" | "rule"; level: ApprovalLevel }
  | {
      action: "deny";
      reason: "rule";
      level: ApprovalLevel;
      rule: PermissionRule;
      pattern: string;
    }
  | { action: "deny"; reason: "policy"; level: "never" }
  | {
      action: "deny";
      reason: "unattended";
      level: "agent_decides" | "always_ask" | "always_allow";
      uncovered: string[];
    }
  | { action: "ask"; reason: "policy"; level: "always_ask" | "always_allow" }
  | {
      action: "ask";
      reason: "agent_decides";
      level: "agent_decides";
      uncovered: string[];
    };

export const MAX_ACTION_KEYS = 64;
export const MAX_ACTION_KEY_LENGTH = 80;
export const MAX_POLICY_RULES = 128;
export const MAX_PATTERN_LENGTH = 300;

export function isApprovalLevel(value: unknown): value is ApprovalLevel {
  return (
    typeof value === "string" &&
    (APPROVAL_LEVELS as readonly string[]).includes(value)
  );
}

export function isPolicyEnforcement(
  value: unknown,
): value is PolicyEnforcement {
  return (
    typeof value === "string" &&
    (POLICY_ENFORCEMENTS as readonly string[]).includes(value)
  );
}

function normalizeActionKey(key: string): string | null {
  const trimmed = key.trim().toLowerCase().slice(0, MAX_ACTION_KEY_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

function lookupAction<T>(
  actions: Record<string, T> | undefined,
  actionType: string,
): T | undefined {
  if (!actions) return undefined;
  const key = normalizeActionKey(actionType);
  if (!key) return actions["*"];
  if (Object.prototype.hasOwnProperty.call(actions, key)) return actions[key];
  if (
    key.startsWith("mcp__") &&
    Object.prototype.hasOwnProperty.call(actions, "mcp")
  ) {
    return actions.mcp;
  }
  if (Object.prototype.hasOwnProperty.call(actions, "*")) return actions["*"];
  return undefined;
}

function normalizeRules<A extends "allow" | "deny">(
  rules: readonly PermissionRule[] | undefined,
  expectedAction: A,
): Array<{ permission: string; pattern: string; action: A }> | undefined {
  if (!Array.isArray(rules) || rules.length === 0) return undefined;
  if (rules.length > MAX_POLICY_RULES) {
    throw new Error(
      `Approval policy rule list exceeds maximum of ${MAX_POLICY_RULES} entries`,
    );
  }
  const result: Array<{ permission: string; pattern: string; action: A }> = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const permission = normalizeActionKey(String(rule.permission ?? ""));
    const pattern = String(rule.pattern ?? "")
      .trim()
      .slice(0, MAX_PATTERN_LENGTH);
    if (!permission || !pattern) continue;
    const dedupe = `${permission}\u0000${pattern}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    result.push({ permission, pattern, action: expectedAction });
  }
  return result.length > 0 ? result : undefined;
}

export function normalizeTeamApprovalPolicy(
  input: TeamApprovalPolicy | null | undefined,
): TeamApprovalPolicy {
  const actions: Record<string, TeamActionPolicy> = {};
  if (input?.actions && typeof input.actions === "object") {
    const entries = Object.entries(input.actions);
    if (entries.length > MAX_ACTION_KEYS) {
      throw new Error(
        `Approval policy actions exceed maximum of ${MAX_ACTION_KEYS} entries`,
      );
    }
    for (const [rawKey, entry] of entries) {
      const key = normalizeActionKey(rawKey);
      if (
        !key ||
        !entry ||
        !isApprovalLevel(entry.level) ||
        !isPolicyEnforcement(entry.enforcement)
      ) {
        continue;
      }
      actions[key] = { level: entry.level, enforcement: entry.enforcement };
    }
  }
  const allowlist = normalizeRules(input?.allowlist, "allow");
  const denylist = normalizeRules(input?.denylist, "deny");
  return {
    actions,
    ...(allowlist ? { allowlist } : {}),
    ...(denylist ? { denylist } : {}),
  };
}

export function normalizeOwnerApprovalPolicy(
  input: OwnerApprovalPolicy | null | undefined,
): OwnerApprovalPolicy {
  const actions: Record<string, ApprovalLevel> = {};
  if (input?.actions && typeof input.actions === "object") {
    const entries = Object.entries(input.actions);
    if (entries.length > MAX_ACTION_KEYS) {
      throw new Error(
        `Approval policy actions exceed maximum of ${MAX_ACTION_KEYS} entries`,
      );
    }
    for (const [rawKey, level] of entries) {
      const key = normalizeActionKey(rawKey);
      if (!key || !isApprovalLevel(level)) continue;
      actions[key] = level;
    }
  }
  const allowlist = normalizeRules(input?.allowlist, "allow");
  const denylist = normalizeRules(input?.denylist, "deny");
  return {
    actions,
    ...(allowlist ? { allowlist } : {}),
    ...(denylist ? { denylist } : {}),
  };
}

export function resolveApprovalLevel(
  actionType: string,
  layers: {
    team?: TeamApprovalPolicy | null;
    user?: OwnerApprovalPolicy | null;
    machineOwner?: OwnerApprovalPolicy | null;
  },
): ResolvedApprovalLevel {
  const machineLevel = lookupAction(layers.machineOwner?.actions, actionType);
  if (machineLevel !== undefined) {
    return { level: machineLevel, source: "machine_owner" };
  }
  const teamEntry = lookupAction(layers.team?.actions, actionType);
  if (teamEntry?.enforcement === "team") {
    return { level: teamEntry.level, source: "team" };
  }
  const userLevel = lookupAction(layers.user?.actions, actionType);
  if (userLevel !== undefined) {
    return { level: userLevel, source: "user" };
  }
  if (teamEntry) {
    return { level: teamEntry.level, source: "team_default" };
  }
  return { level: "agent_decides", source: "default" };
}

function hasRelevantDenyRule(
  actionType: string,
  rules: readonly PermissionRule[],
): boolean {
  const key = normalizeActionKey(actionType);
  return rules.some((rule) => {
    if (rule.action !== "deny") return false;
    const rulePerm = normalizeActionKey(rule.permission);
    if (!rulePerm) return false;
    return (
      rulePerm === "*" ||
      (key !== null &&
        (rulePerm === key || (rulePerm === "mcp" && key.startsWith("mcp__"))))
    );
  });
}

export function collectApprovalRulesForAction(
  actionType: string,
  layers: {
    saved?: readonly PermissionRule[];
    team?: TeamApprovalPolicy | null;
    user?: OwnerApprovalPolicy | null;
    machineOwner?: OwnerApprovalPolicy | null;
  },
): PermissionRule[] {
  const resolved = resolveApprovalLevel(actionType, layers);
  const teamEnforced = resolved.source === "team";
  const rules: PermissionRule[] = [];
  if (layers.machineOwner?.denylist)
    rules.push(...layers.machineOwner.denylist);
  if (layers.user?.denylist) rules.push(...layers.user.denylist);
  if (layers.team?.denylist) rules.push(...layers.team.denylist);
  if (layers.saved) rules.push(...layers.saved);
  if (layers.machineOwner?.allowlist)
    rules.push(...layers.machineOwner.allowlist);
  if (!teamEnforced && layers.user?.allowlist)
    rules.push(...layers.user.allowlist);
  if (layers.team?.allowlist) rules.push(...layers.team.allowlist);
  return rules;
}

export function collectApprovalRules(layers: {
  saved?: readonly PermissionRule[];
  team?: TeamApprovalPolicy | null;
  user?: OwnerApprovalPolicy | null;
  machineOwner?: OwnerApprovalPolicy | null;
}): PermissionRule[] {
  return collectApprovalRulesForAction("*", layers);
}

export function evaluateApprovalPolicy(
  request: PermissionRuleRequest,
  options: {
    level: ApprovalLevel;
    rules: readonly PermissionRule[];
    unattended?: boolean;
  },
): ApprovalEvaluation {
  const { level, rules, unattended = false } = options;
  const verdict = evaluatePermission(request, rules);
  if (verdict.action === "deny") {
    return {
      action: "deny",
      reason: "rule",
      level,
      rule: verdict.rule,
      pattern: verdict.pattern,
    };
  }
  if (level === "never") {
    return { action: "deny", reason: "policy", level: "never" };
  }
  if (level === "always_ask") {
    if (unattended) {
      return {
        action: "deny",
        reason: "unattended",
        level: "always_ask",
        uncovered: request.patterns,
      };
    }
    return { action: "ask", reason: "policy", level: "always_ask" };
  }
  if (level === "always_allow") {
    if (
      (request.opaque || request.patterns.length === 0) &&
      hasRelevantDenyRule(request.permission, rules)
    ) {
      if (unattended) {
        return {
          action: "deny",
          reason: "unattended",
          level: "always_allow",
          uncovered: request.patterns,
        };
      }
      return { action: "ask", reason: "policy", level: "always_allow" };
    }
    return { action: "allow", reason: "policy", level: "always_allow" };
  }
  if (verdict.action === "allow") {
    return { action: "allow", reason: "rule", level: "agent_decides" };
  }
  if (unattended) {
    return {
      action: "deny",
      reason: "unattended",
      level: "agent_decides",
      uncovered: verdict.uncovered,
    };
  }
  return {
    action: "ask",
    reason: "agent_decides",
    level: "agent_decides",
    uncovered: verdict.uncovered,
  };
}

export function toCodexApprovalPolicy(
  level: ApprovalLevel,
): CodexApprovalPolicy {
  switch (level) {
    case "agent_decides":
      return "on-request";
    case "always_ask":
      return "untrusted";
    case "always_allow":
      return "never";
    case "never":
      return "untrusted";
  }
}

export function fromCodexApprovalPolicy(
  policy: CodexApprovalPolicy,
): ApprovalLevel {
  switch (policy) {
    case "untrusted":
      return "always_ask";
    case "on-failure":
    case "on-request":
      return "agent_decides";
    case "never":
      return "always_allow";
  }
}
