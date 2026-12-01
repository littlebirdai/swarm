import { seedPolicyDecisions } from "../test-helpers/approval-policy.testkit";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { shellRequest } from "@codecast/policy/permissionRules";
import schema from "./schema";

setDefaultTimeout(60_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./approvalDecisions.ts": () => import("./approvalDecisions"),
  "./permissions.ts": () => import("./permissions"),
  "./permissionRules.ts": () => import("./permissionRules"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
};

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", {
      email: "o@x",
      name: "Owner",
      last_heartbeat: Date.now(),
    } as any);
    const other = await ctx.db.insert("users", {
      email: "p@x",
      name: "Other",
    } as any);
    const team = await ctx.db.insert("teams", {
      name: "T",
      created_at: 1,
    } as any);
    const base = {
      user_id: owner,
      is_private: true,
      title: "x",
      created_at: 1,
      updated_at: 1,
      git_remote_url: "git@github.com:Acme/App.git",
      git_root: "/src/app",
    };
    const conv = await ctx.db.insert("conversations", {
      ...base,
      session_id: "s1",
    } as any);
    // A worktree of the same repository: same project.
    const worktree = await ctx.db.insert("conversations", {
      ...base,
      session_id: "s2",
      git_root: "/wt/app-x",
      git_remote_url: "https://github.com/acme/app",
    } as any);
    const teamConv = await ctx.db.insert("conversations", {
      ...base,
      session_id: "s3",
      is_private: false,
      team_id: team,
      team_visibility: "full",
    } as any);
    const unattended = await ctx.db.insert("conversations", {
      ...base,
      session_id: "s4",
      unattended: true,
    } as any);
    const otherRepo = await ctx.db.insert("conversations", {
      ...base,
      session_id: "s5",
      git_remote_url: "git@github.com:acme/other.git",
    } as any);
    return { owner, other, conv, worktree, teamConv, unattended, otherRepo };
  });
  const { api } = await import("./_generated/api");
  const asOwner = t.withIdentity({ subject: `${ids.owner}|x` } as any);
  const asOther = t.withIdentity({ subject: `${ids.other}|x` } as any);
  const check = await seedPolicyDecisions(t, ids.owner, [
    ids.conv,
    ids.worktree,
    ids.teamConv,
    ids.unattended,
    ids.otherRepo,
  ]);
  const rules = () => asOwner.query(api.permissionRules.list, {});
  return { t, ids, api, asOwner, asOther, check, rules };
}

test("a private session inside a team keeps its team's rules", async () => {
  const { api, ids, t, asOwner, check } = await setup();
  const conversation = await t.run(({ db }) => db.get(ids.teamConv));
  await t.run(({ db }) =>
    db.insert("permission_rules", {
      user_id: ids.owner,
      project: "acme/app",
      scope: `team:${conversation!.team_id}`,
      permission: "bash",
      pattern: "git push",
      action: "allow",
      created_at: Date.now(),
    }),
  );
  await t.run((ctx) => ctx.db.patch(ids.teamConv, { is_private: true } as any));
  expect((await check(ids.teamConv, shellRequest("git push"))).outcome).toBe(
    "allow",
  );
  expect((await check(ids.conv, shellRequest("git push"))).outcome).toBe("ask");
});

describe("rules added by hand", () => {
  test("a deny added in Settings wins, and only a member may add to a team's scope", async () => {
    const { api, ids, asOwner, asOther, check, rules } = await setup();
    const row = {
      project: "acme/app",
      scope: `user:${ids.owner}`,
      permission: "bash",
      pattern: "git push *",
      action: "deny" as const,
    };
    await asOwner.mutation(api.permissionRules.add, row);
    await asOwner.mutation(api.permissionRules.add, row);
    expect((await rules()).length).toBe(1);
    expect(
      (await check(ids.conv, shellRequest("git push origin main"))).outcome,
    ).toBe("deny");
    await expect(
      asOther.mutation(api.permissionRules.add, {
        ...row,
        scope: `user:${ids.owner}`,
      }),
    ).rejects.toThrow();
  });
});

describe("denials", () => {
  test("a configured deny wins over a saved approval, attended or not", async () => {
    const { t, ids, check } = await setup();
    await t.run(async (ctx) => {
      const row = {
        user_id: ids.owner,
        project: "acme/app",
        scope: `user:${ids.owner}`,
        permission: "bash",
        created_at: 1,
      };
      await ctx.db.insert("permission_rules", {
        ...row,
        pattern: "git *",
        action: "allow",
      } as any);
      await ctx.db.insert("permission_rules", {
        ...row,
        pattern: "git push *",
        action: "deny",
      } as any);
    });
    const attended = await check(ids.conv, shellRequest("git push --force"));
    expect(attended.outcome).toBe("deny");
    expect(attended.reason).toBe("rule");
    expect((await check(ids.conv, shellRequest("git status"))).outcome).toBe(
      "allow",
    );
    expect(
      (await check(ids.unattended, shellRequest("git push"))).outcome,
    ).toBe("deny");
  });
});

describe("unattended sessions", () => {
  test("D11 opens an unattended ask with a one-hour expiry", async () => {
    const { t, ids, check } = await setup();
    const start = Date.now();
    const decision = await check(ids.unattended, shellRequest("git push"));
    expect(decision.outcome).toBe("ask");
    const cards = await t.run(({ db }) =>
      db.query("pending_permissions").collect(),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.expires_at).toBeGreaterThanOrEqual(start + 3_600_000);
  });

  test("an attended session with no rule asks", async () => {
    const { ids, check } = await setup();
    expect((await check(ids.conv, shellRequest("git push"))).outcome).toBe(
      "ask",
    );
  });
});
