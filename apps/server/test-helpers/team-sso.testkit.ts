import { afterAll, beforeAll } from "bun:test";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { serverTest } from "./database.testkit";

const KEY_ENV = "CONNECTION_SECRETS_KEY";
export const CLIENT_SECRET = "idp-client-secret-" + "x".repeat(24);
export const ISSUER = "https://idp.acme.dev/oauth2";
export function withSsoSecretKey() {
  let previousKey: string | undefined;
  beforeAll(() => {
    previousKey = process.env[KEY_ENV];
    process.env[KEY_ENV] = "test-deployment-key-0123456789abcdef";
  });
  afterAll(() => {
    if (previousKey === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = previousKey;
  });
}

export async function setupTeamSso() {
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
  const verify = async (user: Id<"users">, succeeded = true) =>
    t.mutation(internal.teamSso.recordVerificationResult, {
      team_id: ids.team,
      user_id: user,
      succeeded,
      expected_updated_at: (await row())?.updated_at ?? 0,
    });
  const enforce = async () => {
    await draft(ids.ada);
    const ada = as(ids.ada);
    await verify(ids.ada);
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
  return { t, ...ids, as, draft, row, events, verify, enforce, signIn };
}

export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error: any) {
    const data = error?.data;
    if (data?.code === "FORBIDDEN") return `FORBIDDEN ${data.message ?? ""}`;
    return data?.code ?? String(error?.message ?? error);
  }
  return "accepted";
}

export type TeamSsoFixture = Awaited<ReturnType<typeof setupTeamSso>>;
