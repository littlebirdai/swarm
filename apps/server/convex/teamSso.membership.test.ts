import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  refusal,
  setupTeamSso as setup,
  withSsoSecretKey,
  type TeamSsoFixture,
} from "../test-helpers/team-sso.testkit";

setDefaultTimeout(120_000);
withSsoSecretKey();

describe("team membership keeps a live SSO recovery admin", () => {
  test("demoting the last recovery admin is refused while enforced", async () => {
    const s = await setup();
    await s.enforce();
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teams.setMemberRole, {
          team_id: s.team,
          member_user_id: s.ada,
          role: "member",
        }),
      ),
    ).toContain("last SSO recovery admin");
    await s.as(s.ada).mutation(api.teams.setMemberRole, {
      team_id: s.team,
      member_user_id: s.bo,
      role: "member",
    });
  });

  test("removing the last recovery admin is refused while enforced", async () => {
    const s = await setup();
    await s.enforce();
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teams.removeFromTeam, {
          team_id: s.team,
          user_id: s.ada,
        }),
      ),
    ).toContain("last SSO recovery admin");
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teams.removeMember, {
          team_id: s.team,
          member_user_id: s.ada,
        }),
      ),
    ).toContain("last SSO recovery admin");
  });

  test("the last recovery admin cannot leave while enforced, and can once another is named", async () => {
    const s = await setup();
    await s.enforce();
    const leave = () =>
      s.as(s.ada).mutation(api.teams.removeMember, {
        team_id: s.team,
        member_user_id: s.ada,
      });
    expect(await refusal(leave())).toContain("last SSO recovery admin");
    await s.t.run(async (ctx) => {
      const r = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(r!._id, { recovery_admin_ids: [s.ada, s.bo] });
    });
    expect(await refusal(leave())).toBe("accepted");
  });

  test("membership changes are free while SSO is not enforced", async () => {
    const s = await setup();
    await s.draft(s.ada);
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teams.setMemberRole, {
          team_id: s.team,
          member_user_id: s.ada,
          role: "member",
        }),
      ),
    ).toBe("accepted");
  });
});

describe("team SSO during an open recovery bypass", () => {
  const openBypass = async (s: TeamSsoFixture) => {
    await s.enforce();
    await s.as(s.ada).mutation(api.teamSso.startRecoveryBypass, {
      team_id: s.team,
    });
  };

  test("only a recovery admin edits the configuration", async () => {
    const s = await setup();
    await openBypass(s);
    expect(await refusal(s.draft(s.bo, { recovery_admin_ids: [s.bo] }))).toBe(
      "not_recovery_admin",
    );
    expect(await s.row()).toMatchObject({
      phase: "recovery_bypass",
      recovery_admin_ids: [s.ada],
    });
    expect(await s.draft(s.ada)).toEqual({ phase: "draft" });
  });

  test("an enforced config stays locked for every admin", async () => {
    const s = await setup();
    await s.enforce();
    expect(await refusal(s.draft(s.bo))).toBe("enforced_config_locked");
    expect(await refusal(s.draft(s.ada))).toBe("enforced_config_locked");
  });

  test("the open window is shown only to recovery admins", async () => {
    const s = await setup();
    await openBypass(s);
    const view = (user: Id<"users">) =>
      s.as(user).query(api.teamSso.getTeamSsoConfig, { team_id: s.team });
    const ada = await view(s.ada);
    expect(ada?.phase).toBe("recovery_bypass");
    expect(ada?.bypass_until).toBeGreaterThan(Date.now());
    const bo = await view(s.bo);
    expect(bo).toMatchObject({ phase: "enforced", bypass_until: null });
    expect(bo?.recovery_admins.map((a) => a._id)).toEqual([s.ada]);
    const mo = await view(s.mo);
    expect(mo).toMatchObject({
      phase: "enforced",
      bypass_until: null,
      recovery_admins: [],
      team_admins: [],
    });
    expect(JSON.stringify(mo)).not.toContain("recovery_bypass");
  });

  test("only a recovery admin ends the bypass", async () => {
    const s = await setup();
    await openBypass(s);
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teamSso.endRecoveryBypass, { team_id: s.team }),
      ),
    ).toBe("not_recovery_admin");
    expect((await s.row())?.phase).toBe("recovery_bypass");
    expect(
      await s.as(s.ada).mutation(api.teamSso.endRecoveryBypass, {
        team_id: s.team,
      }),
    ).toEqual({ phase: "enforced" });
  });
});

describe("team SSO and retired teams", () => {
  test("a deleted team gives up its domains", async () => {
    const s = await setup();
    const rivalDraft = (domains: string[]) =>
      s.as(s.eve).mutation(api.teamSso.saveDraft, {
        team_id: s.rival,
        protocol: "oidc",
        issuer_url: "https://idp.rival.dev/",
        domains,
        recovery_admin_ids: [s.eve],
      });
    await rivalDraft(["acme.dev"]);
    expect(await refusal(s.draft(s.ada))).toBe("domain_claimed_by_other_team");
    await s.as(s.eve).mutation(api.teams.deleteTeam, {
      team_id: s.rival,
      confirm_name: "Rival",
    });
    const rivalRows = await s.t.run((ctx) =>
      ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.rival))
        .collect(),
    );
    expect(rivalRows).toEqual([]);
    expect(await s.draft(s.ada)).toEqual({ phase: "draft" });
  });

  test("a claim left behind by a deleted team is ignored", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      await ctx.db.insert("team_sso_configs", {
        team_id: s.rival,
        workspace: `team:${s.rival}`,
        phase: "enforced",
        protocol: "oidc",
        issuer_url: "https://idp.rival.dev/",
        domains: ["acme.dev"],
        recovery_admin_ids: [s.eve],
        updated_by: s.eve,
        created_at: 1,
        updated_at: 1,
      });
      await ctx.db.patch(s.rival, { deleted_at: Date.now() } as any);
    });
    expect(await s.draft(s.ada)).toEqual({ phase: "draft" });
  });
});

describe("account deletion keeps a live SSO recovery admin", () => {
  test("the only recovery admin cannot delete their account while SSO is enforced or bypassed", async () => {
    const s = await setup();
    await s.enforce();
    const del = () => s.as(s.ada).mutation(api.users.deleteAccount, {});
    expect(await refusal(del())).toContain("last SSO recovery admin");
    await s.as(s.ada).mutation(api.teamSso.startRecoveryBypass, {
      team_id: s.team,
    });
    expect(await refusal(del())).toContain("last SSO recovery admin");
    await s.t.run(async (ctx) => {
      const r = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(r!._id, { recovery_admin_ids: [s.ada, s.bo] });
    });
    expect(await refusal(del())).toBe("accepted");
  });

  test("another admin deletes their account freely", async () => {
    const s = await setup();
    await s.enforce();
    expect(
      await refusal(s.as(s.bo).mutation(api.users.deleteAccount, {})),
    ).toBe("accepted");
  });
});
