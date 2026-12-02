import { afterEach, describe, expect, jest, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { makeChangeTrackedDb } from "./changeLog";
import { projectAction } from "./lib/sync-range.reads";
import {
  asUser,
  serverTest,
  type ServerTest,
} from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const EXT = "acme.board";
const CARDS = {
  name: "cards",
  prefix: "card",
  home: "workspace",
  fields: {
    lane: { type: "enum", options: ["todo", "doing", "done"] },
    owner: { type: "string" },
    points: { type: "number" },
  },
  index: ["lane", "owner", "points"],
};
const NOTES = {
  name: "notes",
  prefix: "note",
  home: "conversation",
  fields: { text: { type: "string" } },
};
const SPRINTS = {
  name: "sprints",
  prefix: "spr",
  home: "project",
  fields: { goal: { type: "string" } },
};

const EXTRA_CAPS = [
  "read:ext.sprints",
  "write:ext.sprints",
  "read:ext.notes",
  "write:ext.notes",
];

afterEach(() => {
  jest.useRealTimers();
});

async function seed(capabilities = ["read:ext.cards", "write:ext.cards"]) {
  jest.useFakeTimers();
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-rows");
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const outsider = await rows.user({ name: "Outsider" });
    const leaver = await rows.user({ name: "Leaver" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(owner, team, { role: "admin" });
    await rows.membership(teammate, team);
    const leaverMembership = await rows.membership(leaver, team);
    const project = await ctx.db.insert("projects", {
      user_id: owner,
      team_id: team,
      workspace: `team:${team}`,
      home_scope: `dir:${team}`,
      title: "Main",
      status: "active",
      created_at: 1,
      updated_at: 1,
    });
    return {
      owner,
      teammate,
      outsider,
      leaver,
      team,
      leaverMembership,
      project,
    };
  });
  const ws = `team:${ids.team}`;
  const target = { workspace: ws, extension_id: EXT };
  await asUser(t, ids.owner).mutation(api.extGrants.requestInstall, {
    ...target,
    version_range: "^1",
    capabilities: [...capabilities, ...EXTRA_CAPS],
    collections: [CARDS, SPRINTS, NOTES],
  });
  await asUser(t, ids.owner).mutation(api.extGrants.approveGrant, {
    ...target,
    capabilities: [...capabilities, ...EXTRA_CAPS],
  });
  await settle(t);
  return { t, ws, target, ...ids };
}

async function settle(t: ServerTest) {
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
}

async function actionsFor(t: ServerTest, entityId: string) {
  return t.run(async (ctx) =>
    (await ctx.db.query("sync_actions").collect())
      .filter((a) => a.entity_id === entityId)
      .sort((a, b) => a.position - b.position),
  );
}

async function range(t: ServerTest, user: Id<"users">, scope_key: string) {
  return asUser(t, user).query(api.syncLog.getRange, {
    scope_key,
    from: 0,
    cargo: true,
  });
}

function actionOf(page: Awaited<ReturnType<typeof range>>, entityId: string) {
  if ("status" in page) return undefined;
  return page.actions.filter((a) => a.entity_id === entityId).at(-1);
}

describe("the change log tracks extension rows", () => {
  test("before: a mod_objects write emits no sync action; after: an ext_rows write emits upsert, patch and delete actions", async () => {
    const t = serverTest();
    await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "ext-rows-before-after");
      const user = await rows.user();
      const db = makeChangeTrackedDb(ctx.db);
      const ws = `user:${user}`;
      await db.insert("mod_objects", {
        user_id: user,
        workspace: ws,
        prefix: "card",
        number: 1,
        short_id: "card-1",
        title: "Mod object",
        created_at: 1,
        updated_at: 1,
      });
      expect(await ctx.db.query("sync_actions").collect()).toHaveLength(0);

      const id = await db.insert("ext_rows", {
        extension_id: EXT,
        collection: "cards",
        workspace: ws,
        user_id: user,
        prefix: "card",
        number: 1,
        short_id: "card-1",
        title: "Ext row",
        k1: "todo",
        fields: { lane: "todo" },
        created_at: 1,
        updated_at: 1,
      });
      const afterInsert = await ctx.db.query("sync_actions").collect();
      expect(afterInsert).toHaveLength(1);
      expect(afterInsert[0]).toMatchObject({
        scope_key: ws,
        entity_type: "ext_rows",
        entity_id: String(id),
        op: "upsert",
        access_owner: String(user),
        access_key: ws,
        full: true,
      });
      expect(afterInsert[0].patch).toMatchObject({
        home_scope: ws,
        k1: "todo",
        fields: { lane: "todo" },
      });
      expect((await ctx.db.get(id as Id<"ext_rows">))?.home_scope).toBe(ws);

      await db.patch(id, { k1: "done", fields: { lane: "done" } });
      const afterPatch = await ctx.db.query("sync_actions").collect();
      expect(afterPatch).toHaveLength(1);
      expect(afterPatch[0].patch).toMatchObject({ k1: "done" });

      await db.delete(id);
      const afterDelete = await ctx.db.query("sync_actions").collect();
      expect(afterDelete).toHaveLength(1);
      expect(afterDelete[0].op).toBe("delete");
      expect(afterDelete[0].access_key).toBeUndefined();
    });
  });
});

describe("extension rows end to end", () => {
  test("a created row reaches the owner and teammates through getRange and never an outsider or a removed member", async () => {
    const {
      t,
      ws,
      target,
      owner,
      teammate,
      outsider,
      leaver,
      team,
      leaverMembership,
    } = await seed();
    await t.run(async (ctx) => ctx.db.delete(leaverMembership));
    const created = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "First card",
      fields: { lane: "todo", owner: "ana", points: 3 },
    });
    await settle(t);
    const id = String(created.id);
    expect(created.short_id).toBe("card-1");

    const row = await t.run(async (ctx) => ctx.db.get(created.id));
    expect(row).toMatchObject({
      workspace: ws,
      team_id: team,
      home_scope: `dir:${team}`,
      k1: "todo",
      k2: "ana",
      k3: "3",
    });

    const actions = await actionsFor(t, id);
    expect(actions.map((a) => [a.scope_key, a.op, a.entity_type])).toEqual([
      [`dir:${team}`, "upsert", "ext_rows"],
    ]);
    for (const a of actions) {
      expect(a.access_owner).toBe(String(owner));
      expect(a.access_key).toBe(ws);
    }

    const ownerSees = actionOf(await range(t, owner, `dir:${team}`), id);
    expect(ownerSees?.op).toBe("upsert");
    expect(
      actionOf(await range(t, owner, `user:${owner}`), id),
    ).toBeUndefined();
    const teammateSees = actionOf(await range(t, teammate, `dir:${team}`), id);
    expect(teammateSees?.op).toBe("upsert");
    expect(teammateSees?.patch).toMatchObject({
      title: "First card",
      fields: { lane: "todo", owner: "ana", points: 3 },
      k1: "todo",
    });

    for (const user of [outsider, leaver]) {
      const page = await range(t, user, `dir:${team}`);
      expect("authorized" in page ? page.authorized : true).toBe(false);
      expect("actions" in page ? page.actions : []).toEqual([]);
      const own = await range(t, user, `user:${user}`);
      expect(actionOf(own, id)).toBeUndefined();
      const ownerScope = await range(t, user, `user:${owner}`);
      expect("authorized" in ownerScope ? ownerScope.authorized : true).toBe(
        false,
      );
    }

    expect(
      (await asUser(t, teammate).query(api.extRows.byIds, { ids: [id] })).map(
        (r) => String(r._id),
      ),
    ).toEqual([id]);
    for (const user of [outsider, leaver])
      expect(
        await asUser(t, user).query(api.extRows.byIds, { ids: [id] }),
      ).toEqual([]);
    expect(
      await asUser(t, leaver).query(api.extRows.getRow, { id: created.id }),
    ).toBeNull();
  });

  test("a creator removed from the team receives none of the later edits to their row", async () => {
    const { t, target, teammate, leaver, team, leaverMembership } = await seed([
      "read:ext.cards",
      "write:ext.cards",
    ]);
    const created = await asUser(t, leaver).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "Leaver card",
      fields: { lane: "todo" },
    });
    await settle(t);
    const id = String(created.id);
    await t.run(async (ctx) => ctx.db.delete(leaverMembership));
    await asUser(t, teammate).mutation(api.extRows.updateRow, {
      id: created.id,
      title: "Secret plan",
      body: "Secret body",
      fields: { lane: "done", owner: "bo" },
    });
    await settle(t);

    const own = await range(t, leaver, `user:${leaver}`);
    expect(
      ("actions" in own ? (own.actions ?? []) : []).filter(
        (a) => a.entity_id === id,
      ),
    ).toEqual([]);
    const dir = await range(t, leaver, `dir:${team}`);
    expect("authorized" in dir ? dir.authorized : true).toBe(false);
    expect("actions" in dir ? dir.actions : []).toEqual([]);
    expect(
      await asUser(t, leaver).query(api.extRows.byIds, { ids: [id] }),
    ).toEqual([]);
    expect(
      await asUser(t, leaver).query(api.extRows.getRow, { id: created.id }),
    ).toBeNull();
    const all = await actionsFor(t, id);
    expect(all.map((a) => a.scope_key)).toEqual([`dir:${team}`]);
    const teammateSees = actionOf(await range(t, teammate, `dir:${team}`), id);
    expect(teammateSees?.patch).toMatchObject({
      title: "Secret plan",
      k1: "done",
    });
    expect(teammateSees?.patch).not.toHaveProperty("body");
    expect(teammateSees?.omitted).toContain("body");
  });

  test("the sync projection authorizes ext_rows by workspace key only, never by owner", async () => {
    const row = {
      position: 1,
      entity_type: "ext_rows",
      entity_id: "r1",
      op: "upsert",
      scope_key: "user:leaver",
      access_owner: "leaver",
      access_key: "team:T",
      patch: { title: "x" },
    };
    expect(
      projectAction(row, {
        userId: "leaver",
        heldKeys: new Set(["user:leaver"]),
      }).op,
    ).toBe("delete");
    expect(
      projectAction(row, {
        userId: "mate",
        heldKeys: new Set(["user:mate", "team:T"]),
      }).op,
    ).toBe("upsert");
    expect(
      projectAction(
        { ...row, entity_type: "tasks" },
        { userId: "leaver", heldKeys: new Set(["user:leaver"]) },
      ).op,
    ).toBe("upsert");
  });

  test("an update re-projects k1..k4 and a delete revokes the row from every scope", async () => {
    const { t, target, owner, teammate, team } = await seed();
    const created = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "Card",
      fields: { lane: "todo", owner: "ana" },
    });
    await asUser(t, teammate).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "Other",
      fields: { lane: "done", owner: "bo" },
    });
    await asUser(t, teammate).mutation(api.extRows.updateRow, {
      id: created.id,
      fields: { lane: "doing", owner: null },
    });
    await settle(t);
    const row = await t.run(async (ctx) => ctx.db.get(created.id));
    expect(row?.k1).toBe("doing");
    expect(row?.k2).toBeUndefined();
    expect(row?.fields).toEqual({ lane: "doing" });

    const list = (where?: { field: string; value: unknown }) =>
      asUser(t, teammate).query(api.extRows.listRows, {
        ...target,
        collection: "cards",
        ...(where ? { where } : {}),
      });
    expect(
      (await list({ field: "lane", value: "doing" })).map((r) => r.title),
    ).toEqual(["Card"]);
    expect(
      (await list({ field: "owner", value: "bo" })).map((r) => r.title),
    ).toEqual(["Other"]);
    expect(await list({ field: "lane", value: "todo" })).toEqual([]);
    await expect(list({ field: "color", value: 1 })).rejects.toThrow(
      'cards has no indexed field "color"',
    );

    const dirPatch = actionOf(
      await range(t, teammate, `dir:${team}`),
      String(created.id),
    );
    expect(dirPatch?.op).toBe("upsert");
    expect(dirPatch?.patch).toMatchObject({ k1: "doing" });

    await asUser(t, owner).mutation(api.extRows.archiveRow, { id: created.id });
    expect((await list()).map((r) => r.title)).toEqual(["Other"]);

    await asUser(t, owner).mutation(api.extRows.deleteRow, { id: created.id });
    await settle(t);
    const actions = await actionsFor(t, String(created.id));
    expect(actions.map((a) => [a.scope_key, a.op])).toEqual([
      [`dir:${team}`, "delete"],
    ]);
    expect(
      actionOf(await range(t, teammate, `dir:${team}`), String(created.id))?.op,
    ).toBe("delete");
  });

  test("a project home row is stamped with its project scope", async () => {
    const { t, target, owner, teammate, project } = await seed();
    await expect(
      asUser(t, owner).mutation(api.extRows.createRow, {
        ...target,
        collection: "sprints",
        title: "No project",
        fields: {},
      }),
    ).rejects.toThrow("sprints rows need a project");
    const created = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "sprints",
      title: "Sprint 1",
      fields: { goal: "ship" },
      project_id: project,
    });
    await settle(t);
    expect(
      (await t.run(async (ctx) => ctx.db.get(created.id)))?.home_scope,
    ).toBe(`project:${project}`);
    expect(
      actionOf(
        await range(t, teammate, `project:${project}`),
        String(created.id),
      )?.op,
    ).toBe("upsert");
  });

  test("fields are validated against the declared collection", async () => {
    const { t, target, owner } = await seed();
    const create = (fields: Record<string, unknown>) =>
      asUser(t, owner).mutation(api.extRows.createRow, {
        ...target,
        collection: "cards",
        title: "Card",
        fields,
      });
    await expect(create({ color: "red" })).rejects.toThrow(
      'cards has no field "color"',
    );
    await expect(create({ lane: "later" })).rejects.toThrow(
      "lane must be one of",
    );
    await expect(create({ points: "3" })).rejects.toThrow(
      "points must be a finite number",
    );
    await expect(
      asUser(t, owner).mutation(api.extRows.createRow, {
        ...target,
        collection: "boards",
        title: "x",
        fields: {},
      }),
    ).rejects.toThrow("Missing capability: write:ext.boards");
    expect(
      await t.run(async (ctx) => ctx.db.query("ext_rows").collect()),
    ).toEqual([]);
  });
});

describe("capability refusals", () => {
  test("a grant without write refuses writes naming write:ext.cards and still serves reads", async () => {
    const { t, target, owner } = await seed(["read:ext.cards"]);
    await expect(
      asUser(t, owner).mutation(api.extRows.createRow, {
        ...target,
        collection: "cards",
        title: "Card",
        fields: {},
      }),
    ).rejects.toThrow("Missing capability: write:ext.cards");
    expect(
      await asUser(t, owner).query(api.extRows.listRows, {
        ...target,
        collection: "cards",
      }),
    ).toEqual([]);
  });

  test("a grant without read refuses reads naming read:ext.cards", async () => {
    const { t, target, owner } = await seed(["write:ext.cards"]);
    const created = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "Card",
      fields: {},
    });
    await expect(
      asUser(t, owner).query(api.extRows.listRows, {
        ...target,
        collection: "cards",
      }),
    ).rejects.toThrow("Missing capability: read:ext.cards");
    await expect(
      asUser(t, owner).query(api.extRows.getRow, { id: created.id }),
    ).rejects.toThrow("Missing capability: read:ext.cards");
    expect(
      await asUser(t, owner).query(api.extRows.byIds, {
        ids: [String(created.id)],
      }),
    ).toEqual([]);
  });

  test("suspending or revoking the grant blocks reads and writes at once", async () => {
    const { t, target, owner, teammate } = await seed();
    const created = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "Card",
      fields: {},
    });
    const tryAll = async () => {
      await expect(
        asUser(t, teammate).query(api.extRows.listRows, {
          ...target,
          collection: "cards",
        }),
      ).rejects.toThrow("Missing capability: read:ext.cards");
      await expect(
        asUser(t, teammate).mutation(api.extRows.updateRow, {
          id: created.id,
          title: "Edited",
        }),
      ).rejects.toThrow("Missing capability: write:ext.cards");
      await expect(
        asUser(t, owner).mutation(api.extRows.deleteRow, { id: created.id }),
      ).rejects.toThrow("Missing capability: write:ext.cards");
    };
    await asUser(t, owner).mutation(api.extGrants.suspendGrant, target);
    await tryAll();
    await asUser(t, owner).mutation(api.extGrants.resumeGrant, target);
    await asUser(t, teammate).mutation(api.extRows.updateRow, {
      id: created.id,
      title: "Edited",
    });
    await asUser(t, owner).mutation(api.extGrants.revokeGrant, target);
    await tryAll();
    expect((await t.run(async (ctx) => ctx.db.get(created.id)))?.title).toBe(
      "Edited",
    );
  });

  test("an outsider is refused even though the grant holds the capability", async () => {
    const { t, target, outsider } = await seed();
    await expect(
      asUser(t, outsider).mutation(api.extRows.createRow, {
        ...target,
        collection: "cards",
        title: "Card",
        fields: {},
      }),
    ).rejects.toThrow(
      "Missing capability: write:ext.cards (the caller has no access to this workspace)",
    );
  });
});

describe("conversation homes stay inside their workspace", () => {
  async function conversations(
    t: ServerTest,
    owner: Id<"users">,
    team: Id<"teams">,
  ) {
    return t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "ext-rows-conversations");
      const otherTeam = await rows.team({ name: "Other" });
      await rows.membership(owner, otherTeam, { role: "admin" });
      const privateConv = await rows.conversation(owner, {
        team_id: team,
        is_private: true,
      });
      const teamConv = await rows.conversation(owner, {
        team_id: team,
        is_private: false,
        team_visibility: "full",
      });
      const otherTeamConv = await rows.conversation(owner, {
        team_id: otherTeam,
        is_private: false,
        team_visibility: "full",
      });
      return { otherTeam, privateConv, teamConv, otherTeamConv };
    });
  }

  test("a conversation from another workspace is refused in all three directions", async () => {
    const { t, target, owner, team } = await seed();
    const c = await conversations(t, owner, team);
    const note = (workspace: string, conversation_id: Id<"conversations">) =>
      asUser(t, owner).mutation(api.extRows.createRow, {
        workspace,
        extension_id: EXT,
        collection: "notes",
        title: "Note",
        fields: { text: "x" },
        conversation_id,
      });

    await expect(note(target.workspace, c.privateConv)).rejects.toThrow(
      "Forbidden: that conversation is not in this workspace",
    );
    await expect(note(target.workspace, c.otherTeamConv)).rejects.toThrow(
      "Forbidden: that conversation is not in this workspace",
    );

    const personal = { workspace: `user:${owner}`, extension_id: EXT };
    await asUser(t, owner).mutation(api.extGrants.requestInstall, {
      ...personal,
      version_range: "^1",
      capabilities: ["write:ext.notes"],
      collections: [NOTES],
    });
    await asUser(t, owner).mutation(api.extGrants.approveGrant, {
      ...personal,
      capabilities: ["write:ext.notes"],
    });
    await expect(note(personal.workspace, c.teamConv)).rejects.toThrow(
      "Forbidden: that conversation is not in this workspace",
    );

    expect(
      await t.run(async (ctx) => ctx.db.query("ext_rows").collect()),
    ).toEqual([]);

    const inTeam = await note(target.workspace, c.teamConv);
    const inPersonal = await note(personal.workspace, c.privateConv);
    const stored = await t.run(async (ctx) => [
      await ctx.db.get(inTeam.id),
      await ctx.db.get(inPersonal.id),
    ]);
    expect(stored.map((r) => r?.workspace)).toEqual([
      target.workspace,
      personal.workspace,
    ]);
  });
});

describe("foreign rows reveal nothing", () => {
  test("an outsider learns neither that a row exists nor its collection", async () => {
    const { t, target, owner, outsider } = await seed();
    const created = await asUser(t, owner).mutation(api.extRows.createRow, {
      ...target,
      collection: "cards",
      title: "Card",
      fields: {},
    });
    expect(
      await asUser(t, outsider).query(api.extRows.getRow, { id: created.id }),
    ).toBeNull();
    for (const call of [
      () =>
        asUser(t, outsider).mutation(api.extRows.updateRow, {
          id: created.id,
          title: "x",
        }),
      () =>
        asUser(t, outsider).mutation(api.extRows.archiveRow, {
          id: created.id,
        }),
      () =>
        asUser(t, outsider).mutation(api.extRows.deleteRow, { id: created.id }),
    ]) {
      const error = await call().then(
        () => null,
        (e: Error) => e.message,
      );
      expect(error).toContain("Row not found");
      expect(error).not.toContain("cards");
    }
  });
});

describe("listRows", () => {
  test("serves k3 lookups, ignores a NaN limit and is not starved by archived rows", async () => {
    const { t, target, owner } = await seed();
    const ids = [];
    for (const points of [1, 2, 3])
      ids.push(
        (
          await asUser(t, owner).mutation(api.extRows.createRow, {
            ...target,
            collection: "cards",
            title: `Card ${points}`,
            fields: { lane: "todo", points },
          })
        ).id,
      );
    await asUser(t, owner).mutation(api.extRows.archiveRow, { id: ids[1] });
    await asUser(t, owner).mutation(api.extRows.archiveRow, { id: ids[2] });
    const list = (extra: Record<string, unknown>) =>
      asUser(t, owner).query(api.extRows.listRows, {
        ...target,
        collection: "cards",
        ...extra,
      });
    expect((await list({ limit: 1 })).map((r) => r.title)).toEqual(["Card 1"]);
    expect(
      (await list({ limit: 1, where: { field: "lane", value: "todo" } })).map(
        (r) => r.title,
      ),
    ).toEqual(["Card 1"]);
    expect((await list({ limit: Number.NaN })).map((r) => r.title)).toEqual([
      "Card 1",
    ]);
    expect(
      (
        await list({
          where: { field: "points", value: 3 },
          include_archived: true,
        })
      ).map((r) => r.title),
    ).toEqual(["Card 3"]);
    expect(await list({ where: { field: "points", value: 3 } })).toEqual([]);
    expect((await list({ include_archived: true })).length).toBe(3);
  });
});
