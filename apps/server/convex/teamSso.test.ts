import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { serverTest } from "../test-helpers/database.testkit";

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
    return { ada, bo, mo, guest, team };
  });
  const as = (user: Id<"users">) =>
    t.withIdentity({ subject: `${user}|session` });
  const draft = (
    user: Id<"users">,
    extra: Partial<{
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
  return { t, ...ids, as, draft, row, events };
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
    await ada.mutation(api.teamSso.startRecoveryBypass, { team_id: s.team });
    const signIn = (user: Id<"users">, email: string) =>
      s.as(user).query(api.teamSso.evaluateSignIn, {
        email,
        auth_method: "password",
      });
    expect((await signIn(s.ada, "ada@acme.dev")).decision).toBe(
      "allow_recovery_bypass",
    );
    expect((await signIn(s.mo, "mo@acme.dev")).decision).toBe("require_sso");

    await s.t.run(async (ctx) => {
      const r = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(r!._id, { bypass_until: Date.now() - 1 });
    });
    expect(await signIn(s.ada, "ada@acme.dev")).toEqual({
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

  test("enforced domains need SSO; other domains and SSO sign-ins pass", async () => {
    const s = await setup();
    const signIn = (email: string, auth_method: "password" | "sso" | "oauth") =>
      s.t.query(api.teamSso.evaluateSignIn, { email, auth_method });
    expect((await signIn("mo@acme.dev", "password")).decision).toBe("allow");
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
    expect((await signIn("mo@acme.dev", "password")).decision).toBe(
      "require_sso",
    );
    expect((await signIn("MO@ACME.DEV", "oauth")).decision).toBe("require_sso");
    expect((await signIn("mo@acme.dev", "sso")).decision).toBe("allow");
    expect((await signIn("x@partner.io", "password")).decision).toBe("allow");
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
