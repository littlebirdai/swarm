import { describe, expect, test } from "bun:test";
import {
  APPROVAL_LEVELS,
  collectApprovalRulesForAction,
  MAX_ACTION_KEYS,
  MAX_POLICY_RULES,
  normalizeOwnerApprovalPolicy,
  normalizeTeamApprovalPolicy,
  resolveApprovalLevel,
  type OwnerApprovalPolicy,
  type TeamApprovalPolicy,
} from "../src/approval-policy";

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

  test("P2 and P12: a device tightens the team floor", () => {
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
      level: "never",
      source: "team",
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

describe("normalization", () => {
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
    expect(withMachineOverride).toEqual(bashRules);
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
