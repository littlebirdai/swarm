import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { dispatchScope } from "./extDispatch";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const MANIFEST = { name: "reader", permissions: { connectors: ["union"] } };

async function seed(shared: boolean) {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-dispatch");
    const member = await rows.user({ name: "Member" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(member, team);
    const now = Date.now();
    await ctx.db.insert("event_sources", {
      workspace: `team:${team}`,
      team_id: team,
      owner_user_id: member,
      short_id: "src-1",
      provider: "app",
      name: "union",
      promote: [],
      status: "paused",
      created_at: now,
      updated_at: now,
    } as any);
    const mod = await ctx.db.insert("mods", {
      user_id: member,
      team_id: team,
      shared,
      name: "reader",
      manifest: MANIFEST,
      code: "",
      rev: 1,
      version: 0,
      enabled: true,
      created_at: now,
      updated_at: now,
    } as any);
    const workspace = shared ? `team:${team}` : `user:${member}`;
    await ctx.db.insert("ext_grants", {
      extension_id: "reader",
      version_range: ">=0",
      workspace,
      user_id: member,
      state: "granted",
      capabilities: ["read:union"],
      requested_capabilities: [],
      collections: [],
      created_at: now,
      updated_at: now,
    });
    return { member, team, mod };
  });
  return { t, ...ids };
}

const read = (mod: Id<"mods">, extra: Record<string, unknown> = {}) => ({
  mod_id: mod,
  method: "connector.read" as const,
  args_json: JSON.stringify(["union", "issues", {}]),
  ...extra,
});

test("the grant check and the connector read use one scope, taken from the mod", () => {
  const user = "u1" as Id<"users">;
  const team = "t1" as Id<"teams">;
  expect(dispatchScope({ user_id: user, team_id: team, shared: true })).toEqual(
    { key: `team:${team}`, workspace: "team", team_id: team },
  );
  for (const mod of [
    { user_id: user, team_id: team, shared: false },
    { user_id: user, shared: true },
    { user_id: user },
  ])
    expect(dispatchScope(mod)).toEqual({
      key: `user:${user}`,
      workspace: "personal",
    });
});

test("a personal mod with a personal read grant cannot read its team's connector, and cannot name a team", async () => {
  const { t, member, mod } = await seed(false);
  await expect(
    asUser(t, member).action(
      api.extDispatch.call,
      read(mod, { team_id: "anything" }) as any,
    ),
  ).rejects.toThrow();
  const res = await asUser(t, member)
    .action(api.extDispatch.call, read(mod))
    .catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
  expect(res.ok).toBe(false);
  expect(String(res.error)).not.toContain("src-1");
});

test("a shared team mod reads through the team's connector", async () => {
  const { t, member, mod } = await seed(true);
  const res = await asUser(t, member)
    .action(api.extDispatch.call, read(mod))
    .catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
  expect(res).toMatchObject({ ok: false, error: "src-1 is paused" });
});
