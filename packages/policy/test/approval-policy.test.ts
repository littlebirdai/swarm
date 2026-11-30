import { describe, expect, test } from "bun:test";
import {
  APPROVAL_LEVELS,
  evaluateApprovalPolicy,
  fromCodexApprovalPolicy,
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
});
