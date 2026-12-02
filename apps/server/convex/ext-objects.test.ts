import { afterEach, describe, expect, jest, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  asUser,
  serverTest,
  type ServerTest,
} from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const BUG_KIND = {
  prefix: "bug",
  title: "Bug",
  statuses: ["open", "fixing", "done"],
  fields: {
    severity: { type: "enum", options: ["p0", "p1", "p2"] },
    area: { type: "text" },
  },
};

afterEach(() => {
  jest.useRealTimers();
});

async function seed() {
  jest.useFakeTimers();
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-objects");
    const admin = await rows.user({ name: "Admin" });
    const member = await rows.user({ name: "Member" });
    const outsider = await rows.user({ name: "Outsider" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(admin, team, { role: "admin" });
    await rows.membership(member, team);
    await rows.token(member, "member-token");
    await ctx.db.insert("mods", {
      user_id: admin,
      team_id: team,
      shared: true,
      name: "bugs",
      manifest: { name: "bugs", objects: [BUG_KIND] },
      code: "",
      rev: 1,
      version: 1,
      enabled: true,
      created_at: 1,
      updated_at: 1,
    });
    return { admin, member, outsider, team };
  });
  return { t, ...ids, ws: `team:${ids.team}` };
}

async function settle(t: ServerTest) {
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
}

async function grantOf(t: ServerTest, workspace: string) {
  return t.run(async (ctx) =>
    ctx.db
      .query("ext_grants")
      .withIndex("by_workspace_extension", (q) =>
        q.eq("workspace", workspace).eq("extension_id", "bugs"),
      )
      .unique(),
  );
}

describe("mod objects stored as extension rows", () => {
  test("a kind is refused until an admin grants it, then rows land in ext_rows under the declaring mod", async () => {
    const { t, admin, member, ws } = await seed();
    const create = (who: Id<"users">, title: string, extra = {}) =>
      asUser(t, who).mutation(api.extRows.webCreate, {
        workspace: ws,
        prefix: "bug",
        title,
        ...extra,
      });

    await expect(create(member, "Before any grant")).rejects.toThrow(
      'No extension in this workspace has a grant for "bug" objects',
    );

    expect(
      await asUser(t, member).mutation(api.extRows.webGrantKind, {
        workspace: ws,
        prefix: "bug",
      }),
    ).toMatchObject({ extension_id: "bugs", state: "requested" });
    await expect(create(member, "While requested")).rejects.toThrow(
      "No extension in this workspace has a grant",
    );

    expect(
      await asUser(t, admin).mutation(api.extRows.webGrantKind, {
        workspace: ws,
        prefix: "bug",
      }),
    ).toMatchObject({ extension_id: "bugs", state: "granted" });
    const grant = await grantOf(t, ws);
    expect(grant?.capabilities).toEqual(["read:ext.bug", "write:ext.bug"]);
    expect(grant?.collections).toEqual([
      {
        name: "bug",
        prefix: "bug",
        home: "workspace",
        fields: {
          severity: { type: "enum", options: ["p0", "p1", "p2"] },
          area: { type: "string" },
        },
      },
    ]);

    const made = await create(member, "Login misaligned", {
      fields: { severity: "p1" },
      client_key: "k1",
    });
    expect(made.short_id).toBe("bug-1");
    expect(
      (await create(member, "Login misaligned", { client_key: "k1" })).id,
    ).toBe(made.id);
    const row = await t.run(async (ctx) => ctx.db.get(made.id));
    expect(row).toMatchObject({
      extension_id: "bugs",
      collection: "bug",
      workspace: ws,
      status: "open",
      fields: { severity: "p1" },
      client_key: "k1",
    });

    await expect(
      create(member, "Bad severity", { fields: { severity: "p9" } }),
    ).rejects.toThrow("severity must be one of p0, p1, p2");
    await expect(
      asUser(t, member).mutation(api.extRows.webUpdate, {
        id: made.id,
        status: "wontfix",
      }),
    ).rejects.toThrow("status must be one of open, fixing, done");
    await asUser(t, admin).mutation(api.extRows.webUpdate, {
      id: made.id,
      status: "done",
    });
    expect((await t.run(async (ctx) => ctx.db.get(made.id)))?.status).toBe(
      "done",
    );
  });

  test("webList fails closed when the grant stops being active, and never reaches outsiders", async () => {
    const { t, admin, member, outsider, ws } = await seed();
    await asUser(t, admin).mutation(api.extRows.webGrantKind, {
      workspace: ws,
      prefix: "bug",
    });
    const made = await asUser(t, member).mutation(api.extRows.webCreate, {
      workspace: ws,
      prefix: "bug",
      title: "Crash on save",
    });
    await settle(t);
    const listed = async (who: Id<"users">) =>
      (await asUser(t, who).query(api.extRows.webList, {})).map((r) =>
        String(r._id),
      );
    expect(await listed(member)).toEqual([String(made.id)]);
    expect(await listed(outsider)).toEqual([]);

    await asUser(t, admin).mutation(api.extGrants.suspendGrant, {
      workspace: ws,
      extension_id: "bugs",
    });
    expect(await listed(member)).toEqual([]);
    await expect(
      asUser(t, member).mutation(api.extRows.webUpdate, {
        id: made.id,
        title: "Renamed",
      }),
    ).rejects.toThrow();
    await expect(
      asUser(t, outsider).mutation(api.extRows.webCreate, {
        workspace: ws,
        prefix: "bug",
        title: "Not my team",
      }),
    ).rejects.toThrow("That workspace is not one you belong to");
  });

  test("the CLI routes create, update, get and list through the same grant", async () => {
    const { t, admin, team, ws } = await seed();
    const cli = { api_token: "member-token" };
    expect(
      await t.mutation(api.extRows.cliCreate, {
        ...cli,
        prefix: "bug",
        title: "No grant yet",
        team_id: team,
      }),
    ).toEqual({
      error:
        'No extension in this workspace has a grant for "bug" objects (cast obj grant bug)',
    });
    await asUser(t, admin).mutation(api.extRows.webGrantKind, {
      workspace: ws,
      prefix: "bug",
    });
    const made = await t.mutation(api.extRows.cliCreate, {
      ...cli,
      prefix: "bug",
      title: "From the CLI",
      team_id: team,
    });
    expect(made).toMatchObject({ short_id: "bug-1" });
    expect(
      await t.mutation(api.extRows.cliUpdate, {
        ...cli,
        short_id: "bug-1",
        status: "fixing",
      }),
    ).toMatchObject({ short_id: "bug-1" });
    const got = await t.query(api.extRows.cliGet, {
      ...cli,
      short_id: "bug-1",
    });
    expect(got).toMatchObject({
      object: { title: "From the CLI", status: "fixing" },
      kind: { prefix: "bug" },
    });
    const listed = await t.query(api.extRows.cliList, {
      ...cli,
      prefix: "bug",
    });
    expect(
      "objects" in listed ? (listed.objects ?? []).map((o) => o.short_id) : [],
    ).toEqual(["bug-1"]);
    expect(
      await t.query(api.extRows.cliKinds, { api_token: "member-token" }),
    ).toMatchObject({ kinds: [{ prefix: "bug", mod: "bugs" }] });
  });
});
