import { describe, expect, test } from "bun:test";
import {
  APPROVAL_LEVELS,
  collectApprovalRulesForAction,
  evaluateApprovalPolicy,
  fromCodexApprovalPolicy,
  MAX_ACTION_KEYS,
  MAX_POLICY_RULES,
  normalizeOwnerApprovalPolicy,
  normalizeTeamApprovalPolicy,
  resolveApprovalLevel,
  toCodexApprovalPolicy,
  type OwnerApprovalPolicy,
  type TeamApprovalPolicy,
} from "../src/approval-policy";
import { shellRequest, type PermissionRule } from "../src/permissionRules";

describe("approval policy resolution", () => {
  test("defaults to agent_decides when no layer sets a policy", () => {
    expect(resolveApprovalLevel("bash", {})).toEqual({
      level: "agent_decides",
      source: "default",
    });
  });

  test("enforces team policy when enforcement is team and machine owner has no override", () => {
    const team: TeamApprovalPolicy = {
      actions: {
        bash: { level: "always_ask", enforcement: "team" },
      },
    };
    const user: OwnerApprovalPolicy = {
      actions: { bash: "always_allow" },
    };
    expect(resolveApprovalLevel("bash", { team, user })).toEqual({
      level: "always_ask",
      source: "team",
    });
  });

  test("uses user setting when team enforcement is user, falling back to team level as default", () => {
    const team: TeamApprovalPolicy = {
      actions: {
        bash: { level: "always_ask", enforcement: "user" },
        edit: { level: "never", enforcement: "user" },
      },
    };
    const user: OwnerApprovalPolicy = {
      actions: { bash: "always_allow" },
    };
    expect(resolveApprovalLevel("bash", { team, user })).toEqual({
      level: "always_allow",
      source: "user",
    });
    expect(resolveApprovalLevel("edit", { team, user })).toEqual({
      level: "never",
      source: "team_default",
    });
  });

  test("machine owner wins over team policy whenever they disagree", () => {
    const strictTeam: TeamApprovalPolicy = {
      actions: {
        bash: { level: "never", enforcement: "team" },
        edit: { level: "always_allow", enforcement: "team" },
      },
    };
    const machineOwner: OwnerApprovalPolicy = {
      actions: {
        bash: "always_ask",
        edit: "never",
      },
    };
    expect(
      resolveApprovalLevel("bash", { team: strictTeam, machineOwner }),
    ).toEqual({
      level: "always_ask",
      source: "machine_owner",
    });
    expect(
      resolveApprovalLevel("edit", { team: strictTeam, machineOwner }),
    ).toEqual({
      level: "never",
      source: "machine_owner",
    });
  });

  test("resolves exact action type, then mcp prefix, then wildcard", () => {
    const team: TeamApprovalPolicy = {
      actions: {
        "*": { level: "always_ask", enforcement: "team" },
        mcp: { level: "never", enforcement: "team" },
        mcp__github__list_issues: {
          level: "always_allow",
          enforcement: "team",
        },
      },
    };
    expect(resolveApprovalLevel("mcp__github__list_issues", { team })).toEqual({
      level: "always_allow",
      source: "team",
    });
    expect(resolveApprovalLevel("mcp__slack__post", { team })).toEqual({
      level: "never",
      source: "team",
    });
    expect(resolveApprovalLevel("read", { team })).toEqual({
      level: "always_ask",
      source: "team",
    });
  });
});

describe("approval policy evaluation", () => {
  const allowGit: PermissionRule = {
    permission: "bash",
    pattern: "git *",
    action: "allow",
  };
  const denyForcePush: PermissionRule = {
    permission: "bash",
    pattern: "git push --force *",
    action: "deny",
  };

  test("evaluates all four policy levels", () => {
    const request = shellRequest("git status");

    expect(
      evaluateApprovalPolicy(request, {
        level: "agent_decides",
        rules: [allowGit],
      }),
    ).toEqual({ action: "allow", reason: "rule", level: "agent_decides" });

    expect(
      evaluateApprovalPolicy(request, {
        level: "agent_decides",
        rules: [],
      }),
    ).toEqual({
      action: "ask",
      reason: "agent_decides",
      level: "agent_decides",
      uncovered: ["git status"],
    });

    expect(
      evaluateApprovalPolicy(request, {
        level: "always_ask",
        rules: [allowGit],
      }),
    ).toEqual({ action: "ask", reason: "policy", level: "always_ask" });

    expect(
      evaluateApprovalPolicy(request, {
        level: "always_allow",
        rules: [],
      }),
    ).toEqual({ action: "allow", reason: "policy", level: "always_allow" });

    expect(
      evaluateApprovalPolicy(request, {
        level: "never",
        rules: [allowGit],
      }),
    ).toEqual({ action: "deny", reason: "policy", level: "never" });
  });

  test("denylist wins over allowlist and over always_allow", () => {
    const forcePush = shellRequest("git push --force origin main");

    const withAlwaysAllow = evaluateApprovalPolicy(forcePush, {
      level: "always_allow",
      rules: [allowGit, denyForcePush],
    });
    expect(withAlwaysAllow).toMatchObject({
      action: "deny",
      reason: "rule",
      level: "always_allow",
      rule: denyForcePush,
    });

    const withAgentDecides = evaluateApprovalPolicy(forcePush, {
      level: "agent_decides",
      rules: [allowGit, denyForcePush],
    });
    expect(withAgentDecides).toMatchObject({
      action: "deny",
      reason: "rule",
      level: "agent_decides",
      rule: denyForcePush,
    });
  });

  test("unattended sessions deny asks under agent_decides and always_ask", () => {
    const request = shellRequest("git status");
    expect(
      evaluateApprovalPolicy(request, {
        level: "agent_decides",
        rules: [],
        unattended: true,
      }),
    ).toMatchObject({
      action: "deny",
      reason: "unattended",
      level: "agent_decides",
    });
    expect(
      evaluateApprovalPolicy(request, {
        level: "always_ask",
        rules: [allowGit],
        unattended: true,
      }),
    ).toMatchObject({
      action: "deny",
      reason: "unattended",
      level: "always_ask",
    });
    expect(
      evaluateApprovalPolicy(request, {
        level: "always_allow",
        rules: [],
        unattended: true,
      }),
    ).toEqual({ action: "allow", reason: "policy", level: "always_allow" });
  });
});

describe("normalization and Codex mapping", () => {
  test("exports the four canonical approval levels", () => {
    expect(APPROVAL_LEVELS).toEqual([
      "agent_decides",
      "always_ask",
      "always_allow",
      "never",
    ]);
  });

  test("normalizes team and owner policies and drops invalid entries", () => {
    expect(
      normalizeTeamApprovalPolicy({
        actions: {
          " Bash ": { level: "always_ask", enforcement: "team" },
          bad: { level: "unknown" as never, enforcement: "team" },
        },
        denylist: [
          { permission: "Bash", pattern: " rm -rf * ", action: "deny" },
        ],
        allowlist: [
          { permission: "read", pattern: " /repo/* ", action: "allow" },
        ],
      }),
    ).toEqual({
      actions: {
        bash: { level: "always_ask", enforcement: "team" },
      },
      denylist: [{ permission: "bash", pattern: "rm -rf *", action: "deny" }],
      allowlist: [{ permission: "read", pattern: "/repo/*", action: "allow" }],
    });

    expect(
      normalizeOwnerApprovalPolicy({
        actions: {
          EDIT: "never",
          invalid: "nope" as never,
        },
      }),
    ).toEqual({
      actions: { edit: "never" },
    });
  });

  test("maps between canonical approval levels and Codex app-server values", () => {
    expect(toCodexApprovalPolicy("agent_decides")).toBe("on-request");
    expect(toCodexApprovalPolicy("always_ask")).toBe("untrusted");
    expect(toCodexApprovalPolicy("always_allow")).toBe("never");
    expect(toCodexApprovalPolicy("never")).toBe("untrusted");

    expect(fromCodexApprovalPolicy("on-request")).toBe("agent_decides");
    expect(fromCodexApprovalPolicy("on-failure")).toBe("agent_decides");
    expect(fromCodexApprovalPolicy("untrusted")).toBe("always_ask");
    expect(fromCodexApprovalPolicy("never")).toBe("always_allow");
  });

  test("denylist cannot be bypassed under always_allow by empty patterns, mcp prefix, mixed case, or opaque calls", () => {
    const wildcardDeny: PermissionRule = {
      permission: "bash",
      pattern: "*",
      action: "deny",
    };
    const mcpDeny: PermissionRule = {
      permission: "mcp",
      pattern: "*",
      action: "deny",
    };
    const specificDeny: PermissionRule = {
      permission: "bash",
      pattern: "rm -rf *",
      action: "deny",
    };

    expect(
      evaluateApprovalPolicy(
        { permission: "bash", patterns: [], always: [] },
        { level: "always_allow", rules: [wildcardDeny] },
      ),
    ).toMatchObject({ action: "deny", reason: "rule" });

    expect(
      evaluateApprovalPolicy(
        {
          permission: "mcp__github__delete_repo",
          patterns: ["*"],
          always: [],
        },
        { level: "always_allow", rules: [mcpDeny] },
      ),
    ).toMatchObject({ action: "deny", reason: "rule" });

    expect(
      evaluateApprovalPolicy(
        { permission: "Bash", patterns: ["rm -rf /tmp"], always: [] },
        { level: "always_allow", rules: [specificDeny] },
      ),
    ).toMatchObject({ action: "deny", reason: "rule" });

    expect(
      evaluateApprovalPolicy(
        {
          permission: "bash",
          patterns: ["eval $CMD"],
          always: [],
          opaque: true,
        },
        { level: "always_allow", rules: [specificDeny] },
      ),
    ).toMatchObject({ action: "ask", reason: "policy" });

    expect(
      evaluateApprovalPolicy(
        { permission: "bash", patterns: [], always: [] },
        { level: "always_allow", rules: [specificDeny] },
      ),
    ).toMatchObject({ action: "ask", reason: "policy" });
  });

  test("ignores user allowlist when team enforces the action, while keeping user denylist", () => {
    const team: TeamApprovalPolicy = {
      actions: {
        bash: { level: "agent_decides", enforcement: "team" },
        edit: { level: "agent_decides", enforcement: "user" },
      },
    };
    const user: OwnerApprovalPolicy = {
      actions: {},
      allowlist: [
        { permission: "bash", pattern: "git *", action: "allow" },
        { permission: "edit", pattern: "/repo/*", action: "allow" },
      ],
      denylist: [{ permission: "bash", pattern: "rm *", action: "deny" }],
    };

    const bashRules = collectApprovalRulesForAction("bash", { team, user });
    expect(bashRules).toEqual([
      { permission: "bash", pattern: "rm *", action: "deny" },
    ]);

    const editRules = collectApprovalRulesForAction("edit", { team, user });
    expect(editRules).toContainEqual({
      permission: "edit",
      pattern: "/repo/*",
      action: "allow",
    });

    const withMachineOverride = collectApprovalRulesForAction("bash", {
      team,
      user,
      machineOwner: { actions: { bash: "agent_decides" } },
    });
    expect(withMachineOverride).toContainEqual({
      permission: "bash",
      pattern: "git *",
      action: "allow",
    });
  });

  test("rejects policies whose action or rule lists exceed bounds instead of truncating", () => {
    const tooManyActions: Record<string, "always_ask"> = {};
    for (let i = 0; i <= MAX_ACTION_KEYS; i++) {
      tooManyActions[`tool_${i}`] = "always_ask";
    }
    expect(() =>
      normalizeOwnerApprovalPolicy({ actions: tooManyActions }),
    ).toThrow();

    const tooManyRules = Array.from(
      { length: MAX_POLICY_RULES + 1 },
      (_, i) => ({
        permission: "bash",
        pattern: `cmd-${i} *`,
        action: "deny" as const,
      }),
    );
    expect(() =>
      normalizeTeamApprovalPolicy({ actions: {}, denylist: tooManyRules }),
    ).toThrow();
  });
});
