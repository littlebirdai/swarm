import { afterEach, describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { purgeAccountPass } from "./accountDelete";
import { teamDeletionSteps } from "./lib/deletionPlans";
import { purgeRow } from "./lib/purgeTree";

const TOKEN = "e".repeat(64);
const backends: ReturnType<typeof serverTest>[] = [];

afterEach(async () => {
  for (const t of backends.splice(0))
    await t.finishAllScheduledFunctions(() => {}).catch(() => {});
});

async function seed(shared: boolean) {
  const t = serverTest();
  backends.push(t);
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, `mod-state-rows-${shared}`);
    const ana = await rows.user({ name: "Ana" });
    const ben = await rows.user({ name: "Ben" });
    const cat = await rows.user({ name: "Cat" });
    const team = await rows.team({ name: "Union" });
    await rows.membership(ana, team);
    await rows.membership(ben, team);
    await rows.token(ana, TOKEN);
    const now = Date.now();
    const mod = await ctx.db.insert("mods", {
      user_id: ana,
      team_id: team,
      shared,
      name: "union",
      manifest: {},
      code: "",
      local_code: "x",
      local_hash: "h",
      rev: 1,
      version: 0,
      enabled: true,
      created_at: now,
      updated_at: now,
    } as any);
    const grant = await ctx.db.insert("ext_grants", {
      extension_id: "union",
      version_range: ">=0",
      workspace: `user:${ana}`,
      user_id: ana,
      state: "granted",
      capabilities: [],
      requested_capabilities: [],
      collections: [],
      created_at: now,
      updated_at: now,
    });
    return { ana, ben, cat, team, mod, grant };
  });
  const publish = (key: string, value: unknown) =>
    t.mutation(api.modLocal.cliPublish, {
      api_token: TOKEN,
      name: "union",
      key,
      value,
      device_name: "host",
    });
  const stateOf = (user: Id<"users">) =>
    asUser(t, user).query(api.modLocal.webState, { team_id: ids.team });
  const stored = () =>
    t.run((ctx) =>
      ctx.db
        .query("ext_rows")
        .filter((q) => q.eq(q.field("collection"), "mod-state"))
        .collect(),
    );
  return { t, ...ids, publish, stateOf, stored };
}

describe("a local half's published values", () => {
  test("round-trip through ext_rows under the mod's workspace key", async () => {
    const own = await seed(false);
    expect(await own.publish("contact:1", { title: "Javier" })).toEqual({
      ok: true,
    });
    expect(await own.publish("contact:1", { title: "Javier" })).toEqual({
      ok: true,
      unchanged: true,
    });
    const [row] = await own.stored();
    expect(row).toMatchObject({
      extension_id: "union",
      workspace: `user:${own.ana}`,
      k1: String(own.mod),
      fields: { key: "contact:1", value: { title: "Javier" } },
    });
    expect(row.team_id).toBeUndefined();
    expect(await own.stateOf(own.ana)).toMatchObject([
      {
        _id: row._id,
        mod_id: own.mod,
        key: "contact:1",
        value: { title: "Javier" },
        device_name: "host",
      },
    ]);
    await own.publish("contact:1", { title: "Javi" });
    expect((await own.stateOf(own.ana))[0].value).toEqual({ title: "Javi" });
    expect(await own.stored()).toHaveLength(1);

    const shared = await seed(true);
    await shared.publish("contact:1", {});
    expect((await shared.stored())[0].workspace).toBe(`team:${shared.team}`);
  });

  test("are readable only by holders of the workspace key", async () => {
    const shared = await seed(true);
    await shared.publish("contact:1", {});
    expect((await shared.stateOf(shared.ben)).map((r: any) => r.key)).toEqual([
      "contact:1",
    ]);
    expect(await shared.stateOf(shared.cat)).toEqual([]);

    const own = await seed(false);
    await own.publish("contact:1", {});
    expect(await own.stateOf(own.ben)).toEqual([]);
    expect(await own.stateOf(own.ana)).toHaveLength(1);
  });

  test("stay out of the generic extension row readers", async () => {
    const own = await seed(false);
    await own.publish("contact:1", {});
    expect(await asUser(own.t, own.ana).query(api.extRows.webList, {})).toEqual(
      [],
    );
  });

  test.each(["suspended", "revoked"] as const)(
    "go dark and refuse writes while the grant is %s",
    async (state) => {
      const shared = await seed(true);
      await shared.publish("contact:1", {});
      await shared.t.run((ctx) => ctx.db.patch(shared.grant, { state }));
      expect(await shared.stateOf(shared.ana)).toEqual([]);
      expect(await shared.stateOf(shared.ben)).toEqual([]);
      expect(await shared.publish("contact:2", {})).toEqual({
        error: `the extension grant is ${state}`,
      });
      expect(await shared.stored()).toHaveLength(1);
    },
  );

  test("cap the number of keys", async () => {
    const own = await seed(false);
    for (let i = 0; i < 100; i++) await own.publish(`k${i}`, i);
    expect(await own.publish("k100", 100)).toEqual({
      error: "a mod publishes at most 100 keys",
    });
  });
});

describe("authorization and sync", () => {
  test("an author removed from the team cannot write the shared mod's values", async () => {
    const shared = await seed(true);
    await shared.t.run(async (ctx) => {
      const membership = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_id", (q) => q.eq("user_id", shared.ana))
        .first();
      if (membership) await ctx.db.delete(membership._id);
    });
    expect(await shared.publish("contact:1", {})).toEqual({
      error: "you no longer hold the workspace of union",
    });
    expect(await shared.stored()).toEqual([]);
  });

  test("values never enter the sync log, so a grant change cannot leak them through it", async () => {
    const shared = await seed(true);
    await shared.publish("contact:1", { secret: "kept local" });
    await shared.publish("contact:1", { secret: "changed" });
    const actions = await shared.t.run((ctx) =>
      ctx.db
        .query("sync_actions")
        .filter((q) => q.eq(q.field("entity_type"), "ext_rows"))
        .collect(),
    );
    expect(actions).toEqual([]);
    const range = await asUser(shared.t, shared.ben).query(
      api.syncLog.getRange,
      { scope_key: `dir:${shared.team}`, from: 0, cargo: true },
    );
    expect(JSON.stringify(range)).not.toContain("kept local");
    expect(JSON.stringify(range)).not.toContain("changed");
  });
});

describe("cleanup", () => {
  test("removing the mod deletes its values", async () => {
    const shared = await seed(true);
    await shared.publish("contact:1", {});
    await shared.t.mutation(api.mods.cliRemove, {
      api_token: TOKEN,
      name: "union",
    });
    expect(await shared.stored()).toEqual([]);
  });

  test("deleting the author's account deletes its values", async () => {
    const own = await seed(false);
    await own.publish("contact:1", {});
    await own.t.run(async (ctx) => {
      while (await purgeAccountPass(ctx as any, own.ana));
    });
    expect(await own.stored()).toEqual([]);
  });

  test.each([true, false])(
    "deleting the team deletes the values of its mods (shared: %s)",
    async (sharedMod) => {
      const world = await seed(sharedMod);
      await world.publish("contact:1", {});
      const step = teamDeletionSteps().find(({ table }) => table === "mods");
      if (!step) throw new Error("Missing team mod purge plan");
      await world.t.run(async (ctx) =>
        purgeRow(ctx, step, await ctx.db.get(world.mod), { left: 1000 }, {}),
      );
      expect(await world.stored()).toEqual([]);
    },
  );
});
