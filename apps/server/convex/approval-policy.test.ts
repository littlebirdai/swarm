import { internal } from "./_generated/api";
import {
  describe,
  expect,
  setSystemTime,
  setDefaultTimeout,
  test,
} from "bun:test";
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
    const { api, ids, asAdmin, asOwner, decide } = await setupPolicyFixture();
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
      await decide(ids.teamConv, shellRequest("git status")),
    ).toMatchObject({ outcome: "ask", reason: "provider_asked" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
    });
    expect(
      await decide(ids.teamConv, shellRequest("git status")),
    ).toMatchObject({ outcome: "ask", reason: "policy" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "never", enforcement: "team" } },
      },
    });
    expect(
      await decide(ids.teamConv, shellRequest("git status")),
    ).toMatchObject({ outcome: "deny", reason: "policy" });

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
    expect(await decide(ids.teamConv, shellRequest("bun test"))).toMatchObject({
      outcome: "allow",
    });
    expect(
      await decide(ids.teamConv, shellRequest("git push --force origin main")),
    ).toMatchObject({ outcome: "deny", reason: "floor" });
  });

  test("distinguishes team enforcement from user setting and lets machine owner win", async () => {
    const { api, ids, asAdmin, asOwner, decide } = await setupPolicyFixture();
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
    expect(await decide(ids.teamConv, shellRequest("bun test"))).toMatchObject({
      outcome: "deny",
      reason: "policy",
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
    const { api, ids, asAdmin, asOwner, decide } = await setupPolicyFixture();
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
      await decide(ids.teamConv, shellRequest("git status")),
    ).toMatchObject({ outcome: "ask" });

    expect(
      await decide(ids.teamConv, shellRequest("git push --force origin main")),
    ).toMatchObject({ outcome: "deny", reason: "rule" });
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

test.each(["S2", "S3", "S4"] as const)(
  "%s increments policy and schedules the correct card recheck",
  async (id) => {
    const { asOwner, ids, t, api } = await setupPolicyFixture();
    const policy = { actions: { bash: "never" as const } };
    if (id === "S2") {
      await asOwner.mutation(api.permissionRules.add, {
        project: "acme/app",
        scope: `user:${ids.owner}`,
        permission: "bash",
        pattern: "git status",
        action: "deny",
      });
    } else if (id === "S3") {
      await asOwner.mutation(api.approvalPolicy.setUserPolicy, { policy });
    } else {
      await asOwner.mutation(api.approvalPolicy.setDevicePolicy, {
        device_id: "mac-owner",
        policy,
      });
    }
    const state = await t.run(async ({ db }) => ({
      version:
        id === "S4"
          ? (
              await db
                .query("devices")
                .withIndex("by_user_device", (q) =>
                  q.eq("user_id", ids.owner).eq("device_id", "mac-owner"),
                )
                .first()
            )?.approval_policy_version
          : (await db.get(ids.owner))?.approval_policy_version,
      jobs: await db.system.query("_scheduled_functions").collect(),
    }));
    expect(state.version).toBe(1);
    expect(state.jobs).toContainEqual(
      expect.objectContaining({
        name: "approvalDecisions:recheckOpen",
        args: [
          expect.objectContaining({
            phase: "cards",
            target:
              id === "S4"
                ? { scope: "device", id: "mac-owner", owner_user_id: ids.owner }
                : { scope: "user", id: ids.owner },
          }),
        ],
      }),
    );
  },
);

test.each([
  ["G9/T2", true, 3_600_000, "expired", "unattended_timeout"],
  ["G7/T3", false, 86_400_000, "session_ended", "abandoned"],
] as const)(
  "%s settles the card only when its deadline arrives",
  async (_id, unattended, ms, status, reason) => {
    const { t, ids, decide } = await setupPolicyFixture();
    await t.run(({ db }) => db.patch(ids.personalConv, { unattended }));
    const openedAt = Date.now();
    expect(
      await decide(ids.personalConv, shellRequest("git status")),
    ).toMatchObject({ outcome: "ask" });
    const sweep = () =>
      t.mutation(internal.approvalDecisions.sweepCards, {
        cursor: null,
        fenced: false,
      });
    const cards = () =>
      t.run(({ db }) => db.query("pending_permissions").collect());
    setSystemTime(new Date(openedAt + ms - 1));
    await sweep();
    expect(await cards()).toMatchObject([{ status: "pending" }]);
    setSystemTime(new Date(openedAt + ms));
    await sweep();
    expect(await cards()).toMatchObject([
      { status, settled_by: { kind: "system", reason } },
    ]);
  },
);

test("an unrelated viewer cannot resolve a private conversation's policy", async () => {
  const { asHolder, api, ids } = await setupPolicyFixture();
  await expect(
    asHolder.query(api.approvalPolicy.resolveForConversation, {
      conversation_id: ids.personalConv,
      action_type: "bash",
    }),
  ).rejects.toThrow("Not authorized");
});
