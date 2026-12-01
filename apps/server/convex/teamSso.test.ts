import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { serverTest } from "../test-helpers/database.testkit";
import { evaluateSignIn } from "./teamSso";

setDefaultTimeout(120_000);

const KEY_ENV = "CONNECTION_SECRETS_KEY";
const CLIENT_SECRET = "idp-client-secret-" + "x".repeat(24);
const ISSUER = "https://idp.acme.dev/oauth2";
let previousKey: string | undefined;
beforeAll(() => {
  previousKey = process.env[KEY_ENV];
  process.env[KEY_ENV] = "test-deployment-key-0123456789abcdef";
});
afterAll(() => {
  if (previousKey === undefined) delete process.env[KEY_ENV];
  else process.env[KEY_ENV] = previousKey;
});

async function setup() {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const user = (name: string) =>
      ctx.db.insert("users", {
        name,
        email: `${name.toLowerCase()}@acme.dev`,
      } as any);
    const [ada, bo, mo, guest] = [
      await user("Ada"),
      await user("Bo"),
      await user("Mo"),
      await user("Guest"),
    ];
    const team = await ctx.db.insert("teams", {
      name: "Acme",
      invite_code: "ACME1234",
      created_at: 1,
    } as any);
    const join = (user_id: Id<"users">, role: "admin" | "member") =>
      ctx.db.insert("team_memberships", {
        user_id,
        team_id: team,
        role,
        visibility: "full",
        joined_at: 1,
      } as any);
    await join(ada, "admin");
    await join(bo, "admin");
    await join(mo, "member");
    const eve = await ctx.db.insert("users", {
      name: "Eve",
      email: "eve@rival.dev",
    } as any);
    const rival = await ctx.db.insert("teams", {
      name: "Rival",
      invite_code: "RIVL1234",
      created_at: 1,
    } as any);
    await ctx.db.insert("team_memberships", {
      user_id: eve,
      team_id: rival,
      role: "admin",
      visibility: "full",
      joined_at: 1,
    } as any);
    return { ada, bo, mo, guest, team, eve, rival };
  });
  const as = (user: Id<"users">) =>
    t.withIdentity({ subject: `${user}|session` });
  const draft = (
    user: Id<"users">,
    extra: Partial<{
      protocol: "oidc" | "saml";
      client_id: string;
      issuer_url: string;
      domains: string[];
      recovery_admin_ids: Id<"users">[];
      client_secret: string;
    }> = {},
  ) =>
    as(user).mutation(api.teamSso.saveDraft, {
      team_id: ids.team,
      protocol: "oidc",
      issuer_url: ISSUER,
      domains: ["ACME.dev"],
      recovery_admin_ids: [ids.ada],
      client_id: "codecast",
      ...extra,
    });
  const row = () =>
    t.run((ctx) =>
      ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", ids.team))
        .first(),
    );
  const events = () =>
    t.run((ctx) =>
      ctx.db
        .query("authority_events")
        .withIndex("by_workspace_created", (q) =>
          q.eq("workspace", `team:${ids.team}`),
        )
        .collect(),
    );
  const enforce = async () => {
    await draft(ids.ada);
    const ada = as(ids.ada);
    await ada.mutation(api.teamSso.recordVerification, {
      team_id: ids.team,
      succeeded: true,
    });
    await ada.mutation(api.teamSso.setEnforcementMode, {
      team_id: ids.team,
      mode: "enforced",
    });
  };
  const signIn = (
    user: Id<"users"> | undefined,
    email: string,
    auth_method: "password" | "sso" | "oauth" = "password",
  ) =>
    t.query(internal.teamSso.evaluateSignIn, {
      email,
      auth_method,
      ...(user ? { user_id: user } : {}),
    });
  return { t, ...ids, as, draft, row, events, enforce, signIn };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error: any) {
    const data = error?.data;
    if (data?.code === "FORBIDDEN") return `FORBIDDEN ${data.message ?? ""}`;
    return data?.code ?? String(error?.message ?? error);
  }
  return "accepted";
}

describe("team SSO lifecycle", () => {
  test("draft, verify, optional, enforce, bypass, end, disable; each step audited in its transaction", async () => {
    const s = await setup();
    const ada = s.as(s.ada);
    expect(await s.draft(s.ada)).toEqual({ phase: "draft" });
    expect(
      await ada.mutation(api.teamSso.recordVerification, {
        team_id: s.team,
        succeeded: true,
      }),
    ).toEqual({ phase: "verified" });
    expect(
      await ada.mutation(api.teamSso.setEnforcementMode, {
        team_id: s.team,
        mode: "optional",
      }),
    ).toEqual({ phase: "optional" });
    expect(
      await ada.mutation(api.teamSso.setEnforcementMode, {
        team_id: s.team,
        mode: "enforced",
      }),
    ).toEqual({ phase: "enforced" });
    const bypass = await ada.mutation(api.teamSso.startRecoveryBypass, {
      team_id: s.team,
      duration_ms: 48 * 60 * 60 * 1000,
    });
    expect(bypass.phase).toBe("recovery_bypass");
    expect(bypass.bypass_until! - Date.now()).toBeLessThanOrEqual(
      24 * 60 * 60 * 1000,
    );
    expect(
      await ada.mutation(api.teamSso.endRecoveryBypass, { team_id: s.team }),
    ).toEqual({ phase: "enforced" });
    expect(
      await ada.mutation(api.teamSso.disableSso, { team_id: s.team }),
    ).toEqual({ phase: "unconfigured" });

    const stored = await s.row();
    expect(stored).toMatchObject({
      phase: "unconfigured",
      domains: [],
      recovery_admin_ids: [],
      workspace: `team:${s.team}`,
    });
    expect(stored?.issuer_url).toBeNull();
    const kinds = (await s.events()).map((e) => [
      e.kind,
      (e.detail.after as any).phase,
    ]);
    expect(kinds).toEqual([
      ["sso_config_changed", "draft"],
      ["sso_config_changed", "verified"],
      ["sso_enforcement_changed", "optional"],
      ["sso_enforcement_changed", "enforced"],
      ["sso_recovery_bypass_changed", "recovery_bypass"],
      ["sso_recovery_bypass_changed", "enforced"],
      ["sso_enforcement_changed", "unconfigured"],
    ]);
    const listed = await ada.query(api.authorityEvents.list, {
      kind: "sso_enforcement_changed",
    });
    expect(listed.length).toBe(3);
  });

  test("a refused transition writes neither the config nor an audit row", async () => {
    const s = await setup();
    await s.draft(s.ada);
    const before = await s.row();
    expect(
      await refusal(
        s.as(s.ada).mutation(api.teamSso.setEnforcementMode, {
          team_id: s.team,
          mode: "enforced",
        }),
      ),
    ).toBe("verification_required");
    expect(await s.row()).toEqual(before);
    expect((await s.events()).length).toBe(1);
  });
});

describe("team SSO authority", () => {
  test("a member who is not an admin is refused every write", async () => {
    const s = await setup();
    const mo = s.as(s.mo);
    expect(await refusal(s.draft(s.mo))).toContain("team admin required");
    for (const call of [
      mo.mutation(api.teamSso.recordVerification, {
        team_id: s.team,
        succeeded: true,
      }),
      mo.mutation(api.teamSso.setEnforcementMode, {
        team_id: s.team,
        mode: "enforced",
      }),
      mo.mutation(api.teamSso.startRecoveryBypass, { team_id: s.team }),
      mo.mutation(api.teamSso.endRecoveryBypass, { team_id: s.team }),
      mo.mutation(api.teamSso.disableSso, { team_id: s.team }),
    ])
      expect(await refusal(call)).toContain("team admin required");
    expect(await refusal(s.draft(s.guest))).toContain("membership required");
    expect(await s.row()).toBeNull();
  });

  test("an admin removed from the team loses access at once", async () => {
    const s = await setup();
    await s.draft(s.bo, { recovery_admin_ids: [s.bo] });
    await s.t.run(async (ctx) => {
      const m = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q) =>
          q.eq("user_id", s.bo).eq("team_id", s.team),
        )
        .first();
      await ctx.db.delete(m!._id);
    });
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teamSso.disableSso, { team_id: s.team }),
      ),
    ).toContain("membership required");
    expect(
      await s.as(s.bo).query(api.teamSso.getTeamSsoConfig, { team_id: s.team }),
    ).toBeNull();
  });

  test("enforce is refused without verification and without a live recovery admin", async () => {
    const s = await setup();
    const ada = s.as(s.ada);
    const enforce = () =>
      refusal(
        ada.mutation(api.teamSso.setEnforcementMode, {
          team_id: s.team,
          mode: "enforced",
        }),
      );
    expect(await enforce()).toBe("verification_required");
    await s.draft(s.ada, { recovery_admin_ids: [] });
    expect(await enforce()).toBe("verification_required");
    await ada.mutation(api.teamSso.recordVerification, {
      team_id: s.team,
      succeeded: true,
    });
    expect(await enforce()).toBe("recovery_admin_required");

    await s.draft(s.ada, { recovery_admin_ids: [s.bo] });
    await ada.mutation(api.teamSso.recordVerification, {
      team_id: s.team,
      succeeded: true,
    });
    await s.t.run(async (ctx) => {
      const m = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q) =>
          q.eq("user_id", s.bo).eq("team_id", s.team),
        )
        .first();
      await ctx.db.patch(m!._id, { role: "member" });
    });
    expect(await enforce()).toBe("recovery_admin_required");
    expect((await s.row())?.phase).toBe("verified");
  });

  test("a recovery admin must be a team admin when the draft is saved", async () => {
    const s = await setup();
    expect(await refusal(s.draft(s.ada, { recovery_admin_ids: [s.mo] }))).toBe(
      "invalid_config",
    );
  });

  test("only a recovery admin opens a bypass", async () => {
    const s = await setup();
    await s.draft(s.ada);
    const ada = s.as(s.ada);
    await ada.mutation(api.teamSso.recordVerification, {
      team_id: s.team,
      succeeded: true,
    });
    await ada.mutation(api.teamSso.setEnforcementMode, {
      team_id: s.team,
      mode: "enforced",
    });
    expect(
      await refusal(
        s.as(s.bo).mutation(api.teamSso.startRecoveryBypass, {
          team_id: s.team,
        }),
      ),
    ).toBe("not_recovery_admin");
    expect((await s.row())?.phase).toBe("enforced");
  });

  test("an expired bypass reads and admits as enforced again", async () => {
    const s = await setup();
    await s.enforce();
    const ada = s.as(s.ada);
    await ada.mutation(api.teamSso.startRecoveryBypass, { team_id: s.team });
    expect(await s.signIn(s.ada, "ada@acme.dev")).toEqual({
      decision: "allow_recovery_bypass",
      effective_phase: "recovery_bypass",
      reason: "recovery_admin_bypass",
    });
    expect(await s.signIn(s.mo, "mo@acme.dev")).toEqual({
      decision: "require_sso",
      effective_phase: "enforced",
      reason: "sso_required",
    });

    await s.t.run(async (ctx) => {
      const r = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(r!._id, { bypass_until: Date.now() - 1 });
    });
    expect(await s.signIn(s.ada, "ada@acme.dev")).toEqual({
      decision: "require_sso",
      effective_phase: "enforced",
      reason: "sso_required",
    });
    const view = await ada.query(api.teamSso.getTeamSsoConfig, {
      team_id: s.team,
    });
    expect(view?.phase).toBe("enforced");
    expect(view?.bypass_until).toBeNull();
    expect(
      await refusal(
        ada.mutation(api.teamSso.saveDraft, {
          team_id: s.team,
          protocol: "oidc",
          issuer_url: ISSUER,
          domains: ["acme.dev"],
          recovery_admin_ids: [s.ada],
        }),
      ),
    ).toBe("enforced_config_locked");
  });

  test("enforced domains need SSO for the team's members; other domains and SSO sign-ins pass", async () => {
    const s = await setup();
    expect((await s.signIn(s.mo, "mo@acme.dev")).decision).toBe("allow");
    await s.enforce();
    expect((await s.signIn(s.mo, "mo@acme.dev")).decision).toBe("require_sso");
    expect((await s.signIn(s.mo, "MO@ACME.DEV", "oauth")).decision).toBe(
      "require_sso",
    );
    expect((await s.signIn(s.mo, "mo@acme.dev", "sso")).decision).toBe("allow");
    expect((await s.signIn(s.mo, "x@partner.io")).decision).toBe("allow");
    expect((await s.signIn(s.guest, "guest@acme.dev")).decision).toBe("allow");
    expect((await s.signIn(undefined, "new@acme.dev")).decision).toBe("allow");
  });

  test("sign-in evaluation is internal only", () => {
    expect(evaluateSignIn.isInternal).toBe(true);
    expect((evaluateSignIn as { isPublic?: boolean }).isPublic).toBeUndefined();
  });
  test.each([
    "http://idp.acme.dev",
    "https://127.0.0.1/",
    "https://169.254.169.254/",
    "https://idp.internal/",
    "https://u:p@idp.acme.dev/",
  ])("refuses the issuer %s", async (issuer_url) => {
    const s = await setup();
    expect(await refusal(s.draft(s.ada, { issuer_url }))).toBe(
      "invalid_config",
    );
    expect(await s.row()).toBeNull();
    expect(await s.events()).toEqual([]);
  });

  test("the client secret is stored encrypted and never returned", async () => {
    const s = await setup();
    await s.draft(s.ada, { client_secret: CLIENT_SECRET });
    const stored = await s.row();
    expect(stored?.client_secret_enc).toBeTruthy();
    expect(stored?.client_secret_enc).not.toContain(CLIENT_SECRET);
    for (const user of [s.ada, s.mo]) {
      const view = await s
        .as(user)
        .query(api.teamSso.getTeamSsoConfig, { team_id: s.team });
      const text = JSON.stringify(view);
      expect(view?.has_client_secret).toBe(true);
      expect(text).not.toContain(stored!.client_secret_enc!);
      expect(text).not.toContain(CLIENT_SECRET);
      expect(Object.keys(view!)).not.toContain("client_secret_enc");
    }
    const audit = JSON.stringify(await s.events());
    expect(audit).not.toContain(CLIENT_SECRET);
    expect(audit).not.toContain(stored!.client_secret_enc!);
    expect(
      await s.as(s.guest).query(api.teamSso.getTeamSsoConfig, {
        team_id: s.team,
      }),
    ).toBeNull();
  });
});

describe("team SSO domain claims", () => {
  test.each(["gmail.com", "Outlook.com", "icloud.com"])(
    "refuses the consumer domain %s",
    async (domain) => {
      const s = await setup();
      expect(await refusal(s.draft(s.ada, { domains: [domain] }))).toBe(
        "consumer_domain_disallowed",
      );
      expect(await s.row()).toBeNull();
    },
  );

  test("another team cannot claim a domain this team holds, nor defeat its bypass", async () => {
    const s = await setup();
    await s.enforce();
    await s.as(s.ada).mutation(api.teamSso.startRecoveryBypass, {
      team_id: s.team,
    });
    const eve = s.as(s.eve);
    expect(
      await refusal(
        eve.mutation(api.teamSso.saveDraft, {
          team_id: s.rival,
          protocol: "oidc",
          issuer_url: "https://idp.rival.dev/",
          domains: ["rival.dev", "acme.dev"],
          recovery_admin_ids: [s.eve],
        }),
      ),
    ).toBe("domain_claimed_by_other_team");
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
        created_at: Date.now() + 1,
        updated_at: Date.now() + 1,
      });
    });
    expect(
      await refusal(
        eve.mutation(api.teamSso.setEnforcementMode, {
          team_id: s.rival,
          mode: "enforced",
        }),
      ),
    ).toBe("domain_claimed_by_other_team");
    expect((await s.signIn(s.ada, "ada@acme.dev")).decision).toBe(
      "allow_recovery_bypass",
    );
    expect((await s.signIn(s.guest, "guest@acme.dev")).decision).toBe("allow");
  });

  test("the first team to claim a domain keeps it until it disables SSO", async () => {
    const s = await setup();
    await s.draft(s.ada);
    const rivalDraft = () =>
      s.as(s.eve).mutation(api.teamSso.saveDraft, {
        team_id: s.rival,
        protocol: "oidc",
        issuer_url: "https://idp.rival.dev/",
        domains: ["acme.dev"],
        recovery_admin_ids: [s.eve],
      });
    expect(await refusal(rivalDraft())).toBe("domain_claimed_by_other_team");
    await s.as(s.ada).mutation(api.teamSso.disableSso, { team_id: s.team });
    expect(await rivalDraft()).toEqual({ phase: "draft" });
  });
});

describe("team SSO relaxing and clearing", () => {
  test("only a recovery admin relaxes or disables enforced SSO", async () => {
    const s = await setup();
    await s.enforce();
    const bo = s.as(s.bo);
    expect(
      await refusal(
        bo.mutation(api.teamSso.setEnforcementMode, {
          team_id: s.team,
          mode: "optional",
        }),
      ),
    ).toBe("not_recovery_admin");
    expect(
      await refusal(bo.mutation(api.teamSso.disableSso, { team_id: s.team })),
    ).toBe("not_recovery_admin");
    expect((await s.row())?.phase).toBe("enforced");
    expect(
      await s.as(s.ada).mutation(api.teamSso.setEnforcementMode, {
        team_id: s.team,
        mode: "optional",
      }),
    ).toEqual({ phase: "optional" });
    expect(
      await bo.mutation(api.teamSso.disableSso, { team_id: s.team }),
    ).toEqual({ phase: "unconfigured" });
  });

  test("disabling a team with no configuration writes nothing", async () => {
    const s = await setup();
    expect(
      await s.as(s.ada).mutation(api.teamSso.disableSso, { team_id: s.team }),
    ).toEqual({ phase: "unconfigured" });
    expect(await s.row()).toBeNull();
    expect(await s.events()).toEqual([]);
  });

  test("switching protocol clears the client ID and secret", async () => {
    const s = await setup();
    await s.draft(s.ada, { client_secret: CLIENT_SECRET });
    expect(await s.row()).toMatchObject({ client_id: "codecast" });
    await s.as(s.ada).mutation(api.teamSso.saveDraft, {
      team_id: s.team,
      protocol: "saml",
      issuer_url: ISSUER,
      domains: ["acme.dev"],
      recovery_admin_ids: [s.ada],
    });
    const stored = await s.row();
    expect(stored?.protocol).toBe("saml");
    expect(stored?.client_id).toBeUndefined();
    expect(stored?.client_secret_enc).toBeUndefined();
    await s.draft(s.ada, {
      protocol: "saml",
      client_id: "",
      client_secret: CLIENT_SECRET,
    });
    expect((await s.row())?.client_secret_enc).toBeTruthy();
    expect((await s.row())?.client_id).toBeUndefined();
    await s.as(s.ada).mutation(api.teamSso.saveDraft, {
      team_id: s.team,
      protocol: "saml",
      issuer_url: ISSUER,
      domains: ["acme.dev"],
      recovery_admin_ids: [s.ada],
      client_secret: "",
    });
    expect((await s.row())?.client_secret_enc).toBeUndefined();
  });
});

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
