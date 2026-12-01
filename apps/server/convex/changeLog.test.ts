import { describe, expect, test } from "bun:test";
import { scopeFromDoc, trackedTableOf, makeChangeTrackedDb } from "./changeLog";
import { makeSyncAckCollector } from "./lib/sync-log.state";
import { projectAction } from "./lib/sync-range.reads";
import { drainSyncOutbox } from "./syncOutbox";
import { enqueueSyncAction } from "./syncOutboxWriter";
import {
  asUser,
  requireFixture,
  serverTest,
} from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import schema from "./schema";

describe("scopeFromDoc", () => {
  test("extracts owner + team, stringified", () => {
    expect(scopeFromDoc({ user_id: "users:1", team_id: "teams:9" })).toEqual({
      owner_user_id: "users:1",
      team_id: "teams:9",
    });
  });
  test("team is undefined when absent", () => {
    expect(scopeFromDoc({ user_id: "users:1" })).toEqual({
      owner_user_id: "users:1",
      team_id: undefined,
    });
  });
  test("null doc yields no owner (delete of an already-gone row)", () => {
    expect(scopeFromDoc(null)).toEqual({
      owner_user_id: undefined,
      team_id: undefined,
    });
  });
});

async function setup() {
  const t = serverTest();
  const people = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "change log accounts");
    const user = await rows.user();
    const peer = await rows.user();
    return { user, peer };
  });
  const readSync = (scope?: string) =>
    t.run(async ({ db }) =>
      (await db.query("sync_actions").collect())
        .filter((row) => !scope || row.scope_key === scope)
        .sort((a, b) => a.position - b.position),
    );
  return { t, ...people, readSync };
}

describe("trackedTableOf", () => {
  test("identifies each tracked table from an id", async () => {
    const c = await setup();
    await c.t.run(async ({ db }) => {
      const rows = fixtureRows(db, "tracked row IDs");
      const project = await db.insert("projects", {
        user_id: c.user,
        title: "Release",
        status: "active",
        created_at: 1,
        updated_at: 1,
      });
      expect(trackedTableOf(db, await rows.conversation(c.user))).toBe(
        "conversations",
      );
      expect(trackedTableOf(db, await rows.task(c.user))).toBe("tasks");
      expect(trackedTableOf(db, await rows.doc(c.user))).toBe("docs");
      expect(trackedTableOf(db, await rows.plan(c.user))).toBe("plans");
      expect(trackedTableOf(db, project)).toBe("projects");
    });
  });

  test("returns null for untracked ids", async () => {
    const c = await setup();
    await c.t.run(async ({ db }) => {
      const rows = fixtureRows(db, "untracked row IDs");
      const conversation = await rows.conversation(c.user);
      expect(trackedTableOf(db, await rows.message(conversation))).toBeNull();
      expect(trackedTableOf(db, c.user)).toBeNull();
    });
  });
});

function withoutCargo(row: Record<string, unknown>) {
  const thin = { ...row };
  for (const field of [
    "patch",
    "unset",
    "full",
    "partial",
    "omitted",
    "access_owner",
    "access_key",
    "access_grants",
  ])
    delete thin[field];
  return thin;
}

describe("makeChangeTrackedDb: session owners fan-out", () => {
  async function ownedConversation() {
    const c = await setup();
    const conv = await c.t.run(({ db }) =>
      fixtureRows(
        makeChangeTrackedDb(db),
        "co-owned conversation",
      ).conversation(c.user),
    );
    const membership = {
      conversation_id: conv,
      user_id: c.peer,
      added_by: c.user,
      added_at: 1,
    };
    const addOwner = () =>
      c.t.run(({ db }) =>
        makeChangeTrackedDb(db).insert("session_owners", membership),
      );
    return { ...c, conv, membership, addOwner };
  }

  test("a session_owners insert emits a thin upsert in the new owner's scope, stamped with their grant", async () => {
    const c = await ownedConversation();
    await c.addOwner();
    const rows = await c.readSync(`user:${c.peer}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_type: "conversations",
      entity_id: c.conv,
      op: "upsert",
      access_owner: c.user,
      access_grants: [c.peer],
    });
    expect(rows[0].patch).toBeUndefined();
  });

  test("the runner joining as an owner appends nothing new", async () => {
    const c = await ownedConversation();
    const before = await c.readSync();
    await c.t.run(({ db }) =>
      makeChangeTrackedDb(db).insert("session_owners", {
        ...c.membership,
        user_id: c.user,
      }),
    );
    expect(await c.readSync()).toEqual(before);
  });

  test("a co-owner's patch lands positions in both the runner's and the co-owner's scope", async () => {
    const c = await ownedConversation();
    const scopes = await c.t.run(async ({ db }) => {
      await db.insert("session_owners", c.membership);
      const collector = makeSyncAckCollector();
      await makeChangeTrackedDb(db, collector).patch(c.conv, {
        inbox_pinned_at: 5,
      });
      return collector.positions.map((p) => p.scope_key).sort();
    });
    expect(scopes).toEqual([`user:${c.user}`, `user:${c.peer}`].sort());
    const [row] = await c.readSync(`user:${c.peer}`);
    expect(row).toMatchObject({ op: "upsert", access_grants: [c.peer] });
    expect(row.patch).toMatchObject({ inbox_pinned_at: 5 });
  });

  test("removing an owner emits only a personal revocation and later writes stop reaching that scope", async () => {
    const c = await ownedConversation();
    const row = await c.addOwner();
    const before = await c.readSync(`user:${c.peer}`);
    await c.t.run(async ({ db }) => {
      const writer = makeChangeTrackedDb(db);
      await writer.delete(row);
      await writer.patch(c.conv, { title: "renamed" });
    });
    expect(await c.readSync(`user:${c.peer}`)).toEqual([
      withoutCargo(before[0]),
      expect.objectContaining({
        entity_type: "session_owner",
        entity_id: `session-owner:${c.conv}`,
        op: "scope_removed",
      }),
    ]);
    expect(
      (await c.readSync(`user:${c.user}`))[0].access_grants,
    ).toBeUndefined();
  });

  test("a former co-owner who reads the log later gets no cargo from before the removal", async () => {
    const c = await ownedConversation();
    const row = await c.addOwner();
    await c.t.run(({ db }) =>
      makeChangeTrackedDb(db).patch(c.conv, {
        last_message_preview: "Rotate the signing key",
      }),
    );
    const scope = `user:${c.peer}`;
    const accessKey = `user:${c.user}`;
    const receipt = await c.t.run(({ db }) =>
      enqueueSyncAction(
        { db },
        scope,
        "conversations",
        String(c.conv),
        "upsert",
        {
          cargo: { patch: { last_message_preview: "Rotate the signing key" } },
          access: async () => ({
            access_owner: String(c.user),
            access_key: accessKey,
            access_grants: [String(c.peer)],
          }),
        },
      ),
    );
    await c.t.run((ctx) => drainSyncOutbox(ctx, receipt.id));
    const [stamped] = await c.readSync(scope);
    expect(stamped).toMatchObject({
      patch: { last_message_preview: "Rotate the signing key" },
      access_owner: c.user,
      access_key: accessKey,
      access_grants: [c.peer],
    });
    const readRange = () =>
      asUser(c.t, c.peer).query(api.syncLog.getRange, {
        scope_key: scope,
        from: 0,
        limit: 50,
        cargo: true,
      });
    const reader = { userId: String(c.peer), heldKeys: new Set<string>() };
    expect(await readRange()).toMatchObject({
      actions: [projectAction(stamped, reader)],
    });

    await c.t.run(({ db }) => makeChangeTrackedDb(db).delete(row));
    const [after] = await c.readSync(scope);
    for (const field of [
      "patch",
      "access_owner",
      "access_key",
      "access_grants",
    ] as const) {
      expect(after[field]).toBeUndefined();
    }
    expect(projectAction(after, reader)).toEqual({
      position: after.position,
      entity_type: "conversations",
      entity_id: c.conv,
      op: "upsert",
    });
    expect(await readRange()).toMatchObject({
      actions: [
        projectAction(after, reader),
        expect.objectContaining({
          entity_type: "session_owner",
          op: "scope_removed",
        }),
      ],
    });
    expect(
      (await c.readSync(`user:${c.user}`))[0].patch?.last_message_preview,
    ).toBe("Rotate the signing key");
  });

  test("a removal strips the former co-owner's pending outbox cargo", async () => {
    const c = await ownedConversation();
    const row = await c.addOwner();
    await c.t.run((ctx) =>
      enqueueSyncAction(
        { db: ctx.db },
        `user:${c.peer}`,
        "conversations",
        String(c.conv),
        "upsert",
        {
          cargo: { patch: { last_message_preview: "Rotate the signing key" } },
          access: async () => ({
            access_owner: String(c.user),
            access_grants: [String(c.peer)],
          }),
        },
      ),
    );
    await c.t.run(({ db }) => makeChangeTrackedDb(db).delete(row));
    const outbox = await c.t.run(({ db }) => db.query("sync_outbox").collect());
    const slot = outbox.find((r) => r.scope_key === `user:${c.peer}`);
    expect(slot).toMatchObject({ pending: true, op: "upsert" });
    expect(slot?.cargo).toBeUndefined();
    expect(slot?.access).toBeUndefined();
  });
});

test("tracked insert, patch, replace and delete emit through the scoped log", async () => {
  expect(Object.hasOwn(schema.tables, "change_log")).toBe(false);
  const c = await setup();
  const scope = `user:${c.user}`;
  const id = await c.t.run(({ db }) =>
    fixtureRows(makeChangeTrackedDb(db), "scoped writer").task(c.user, {
      title: "Inserted",
    }),
  );
  const expectUpsert = async (position: number, title: string) => {
    expect(await c.readSync(scope)).toMatchObject([
      { entity_id: id, op: "upsert", position, patch: { title } },
    ]);
  };
  await expectUpsert(1, "Inserted");

  await c.t.run(({ db }) =>
    makeChangeTrackedDb(db).patch(id, { title: "Patched" }),
  );
  await expectUpsert(2, "Patched");

  await c.t.run(async ({ db }) => {
    const { _id, _creationTime, ...task } = requireFixture(
      await db.get(id),
      "task before replace",
    );
    await makeChangeTrackedDb(db).replace(id, { ...task, title: "Replaced" });
  });
  await expectUpsert(3, "Replaced");

  await c.t.run(({ db }) => makeChangeTrackedDb(db).delete(id));
  const rows = await c.readSync(scope);
  expect(rows).toMatchObject([{ entity_id: id, op: "delete", position: 4 }]);
  expect(rows[0].patch).toBeUndefined();
});
