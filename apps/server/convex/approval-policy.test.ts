import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { shellRequest } from "@codecast/policy/permissionRules";
import { setupPolicyFixture } from "../test-helpers/approval-policy.testkit";
import { installEdgePromptTestClock } from "../test-helpers/edge-prompt.testkit";

setDefaultTimeout(60_000);
installEdgePromptTestClock();

describe("approval policy settings and enforcement", () => {
  test("only team admins can write team approval policy, while members can read it", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await expect(
      asOwner.mutation(api.approvalPolicy.setTeamPolicy, {
        team_id: ids.team,
        policy: {
          actions: { bash: { level: "always_ask", enforcement: "team" } },
        },
      }),
    ).rejects.toThrow();

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
    });

    const memberView = await asOwner.query(api.approvalPolicy.getTeamPolicy, {
      team_id: ids.team,
    });
    expect(memberView).toEqual({
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
      can_edit: false,
    });

    const adminView = await asAdmin.query(api.approvalPolicy.getTeamPolicy, {
      team_id: ids.team,
    });
    expect(adminView?.can_edit).toBe(true);
  });

  test("enforces all four policy levels and lets denylist win over allowlist", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await asOwner.mutation(api.permissionRules.add, {
      project: "acme/app",
      scope: `team:${ids.team}`,
      permission: "bash",
      pattern: "git *",
      action: "allow",
    });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "agent_decides", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "ask", level: "agent_decides" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "ask", level: "always_ask" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "never", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "deny", reason: "policy", level: "never" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_allow", enforcement: "team" } },
        denylist: [
          {
            permission: "bash",
            pattern: "git push --force *",
            action: "deny",
          },
        ],
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("bun test"),
      }),
    ).toMatchObject({ action: "allow", level: "always_allow" });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git push --force origin main"),
      }),
    ).toMatchObject({ action: "deny", reason: "rule", level: "always_allow" });
  });

  test("distinguishes team enforcement from user setting and lets machine owner win", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: {
          bash: { level: "always_ask", enforcement: "team" },
          edit: { level: "always_ask", enforcement: "user" },
        },
      },
    });
    await asOwner.mutation(api.approvalPolicy.setUserPolicy, {
      policy: {
        actions: {
          bash: "always_allow",
          edit: "always_allow",
        },
      },
    });

    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "always_ask", source: "team" });
    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "edit",
      }),
    ).toEqual({ level: "always_allow", source: "user" });

    await asOwner.mutation(api.approvalPolicy.setDevicePolicy, {
      device_id: "mac-owner",
      policy: {
        actions: {
          bash: "never",
        },
      },
    });
    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "never", source: "machine_owner" });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("bun test"),
      }),
    ).toMatchObject({
      action: "deny",
      reason: "policy",
      level: "never",
      source: "machine_owner",
    });
  });

  test("ignores team policy when conversation owner is no longer a team member", async () => {
    const { api, ids, t, asAdmin, asOwner } = await setupPolicyFixture();
    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "never", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "never", source: "team" });

    await t.run(async (ctx) => {
      const membership = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q) =>
          q.eq("user_id", ids.owner).eq("team_id", ids.team),
        )
        .first();
      if (membership) await ctx.db.delete(membership._id);
    });

    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "agent_decides", source: "default" });
  });

  test("user allowlist does not override a team-enforced action while user denylist still applies", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "agent_decides", enforcement: "team" } },
      },
    });
    await asOwner.mutation(api.approvalPolicy.setUserPolicy, {
      policy: {
        actions: {},
        allowlist: [{ permission: "bash", pattern: "git *", action: "allow" }],
        denylist: [
          {
            permission: "bash",
            pattern: "git push --force *",
            action: "deny",
          },
        ],
      },
    });

    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "ask", level: "agent_decides", source: "team" });

    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git push --force origin main"),
      }),
    ).toMatchObject({ action: "deny", reason: "rule" });
  });

  test("rejects mismatched rule actions and oversized lists in policy validators", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await expect(
      asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
        team_id: ids.team,
        policy: {
          actions: {},
          allowlist: [
            { permission: "bash", pattern: "git *", action: "deny" as any },
          ],
        },
      }),
    ).rejects.toThrow();

    await expect(
      asOwner.mutation(api.approvalPolicy.setUserPolicy, {
        policy: {
          actions: {},
          denylist: [
            { permission: "bash", pattern: "git *", action: "allow" as any },
          ],
        },
      }),
    ).rejects.toThrow();

    const oversized = Array.from({ length: 129 }, (_, i) => ({
      permission: "bash",
      pattern: `cmd-${i} *`,
      action: "deny" as const,
    }));
    await expect(
      asOwner.mutation(api.approvalPolicy.setUserPolicy, {
        policy: { actions: {}, denylist: oversized },
      }),
    ).rejects.toThrow();
  });
});
