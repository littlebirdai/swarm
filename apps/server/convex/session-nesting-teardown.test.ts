import { expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";
import { participantStanding } from "./lib/participant-access.rules";
import { flushAccessChanges } from "./lib/nesting-access-flush.state";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

async function personTurn() {
  const t = serverTest();
  const world = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "nesting turn");
    const owner = await rows.user();
    const holder = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team, { role: "admin" });
    await rows.membership(holder, team);
    const conversation = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
    });
    const now = Date.now();
    const binding_id = await db.insert("execution_bindings", {
      conversation_id: conversation,
      epoch: 1,
      owner_user_id: owner,
      owner_device_id: "machine",
      daemon_boot_id: "boot",
      requested_agent: "codex",
      transport: "app-server",
      project_path: "/fixture",
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: [],
      state: "ready",
      created_at: now,
      updated_at: now,
    });
    const fields = {
      conversation_id: conversation,
      owner_user_id: owner,
      binding_id,
      run: 1,
      status: "active" as const,
      turn_ids: ["turn"],
      open_turn: {
        id: "turn",
        prompt_ids: [],
        starter: { kind: "person" as const, id: holder },
      },
      received_at: now,
    };
    const writer: MutationCtx["db"] = makeLifecycleEventDb(db, db);
    const projection = await writer.insert("run_turn_projections", fields);
    return { owner, holder, team, fields, projection };
  });
  return {
    t,
    ...world,
    indexed: () =>
      t.run(({ db }) =>
        db
          .query("run_turn_projections")
          .withIndex("by_open_turn_person_starter", (q) =>
            q.eq("open_turn_person_starter", world.holder),
          )
          .collect(),
      ),
  };
}

test("insert, patch, and replace keep the implied baton index in sync with the open turn", async () => {
  const w = await personTurn();
  expect((await w.indexed()).map(({ _id }) => _id)).toEqual([w.projection]);
  await w.t.run(async ({ db }) => {
    const writer: MutationCtx["db"] = makeLifecycleEventDb(db, db);
    await writer.patch(w.projection, { open_turn: null });
  });
  expect(await w.indexed()).toEqual([]);
  await w.t.run(async ({ db }) => {
    const writer: MutationCtx["db"] = makeLifecycleEventDb(db, db);
    await writer.replace(w.projection, w.fields);
  });
  expect((await w.indexed()).map(({ _id }) => _id)).toEqual([w.projection]);
});

test.each(["membership", "account"] as const)(
  "%s removal converts the departing person's implied baton",
  async (scope) => {
    const w = await personTurn();
    expect(await w.indexed()).toHaveLength(1);
    if (scope === "membership") {
      await asUser(w.t, w.owner).mutation(api.teams.removeFromTeam, {
        team_id: w.team,
        user_id: w.holder,
      });
    } else {
      await w.t.mutation(internal.accountDelete.purgeAccount, {
        user_id: w.holder,
      });
    }
    expect(await w.indexed()).toEqual([]);
    expect(await w.t.run(({ db }) => db.get(w.projection))).toMatchObject({
      open_turn: { id: "turn", baton_converted: true },
    });
  },
);

test.each(["share_redemptions", "conversation_read_grants"] as const)(
  "deleting a %s row ends the descendant lease that relied on it",
  async (table) => {
    const t = serverTest();
    const { root, child, viewer, access, claim } = await t.run(
      async ({ db }) => {
        const rows = fixtureRows(db, table);
        const owner = await rows.user();
        const viewer = await rows.user();
        const team = await rows.team();
        await rows.membership(owner, team);
        await rows.membership(viewer, team);
        const root = await rows.conversation(owner, {
          team_id: team,
          is_private: true,
          share_token: "live-link",
          share_token_at: Date.now(),
        });
        const child = await rows.conversation(owner, {
          team_id: team,
          parent_conversation_id: root,
          is_private: true,
        });
        const access =
          table === "share_redemptions"
            ? await db.insert(table, {
                user_id: viewer,
                conversation_id: root,
                token: "live-link",
                used_at: Date.now(),
              })
            : await db.insert(table, {
                user_id: viewer,
                conversation_id: root,
                source: "mention",
                granted_by: owner,
                created_at: Date.now(),
              });
        for (const id of [root, child]) {
          await db.insert("session_participants", {
            conversation_id: id,
            user_id: viewer,
            rung: "drive",
            revision: 1,
            updated_at: Date.now(),
          });
        }
        const claim = await db.insert("claims", {
          conversation_id: child,
          kind: "steer",
          holder: viewer,
          token: 1,
          lease_until: Date.now() + 30_000,
        });
        return { root, child, viewer, access, claim };
      },
    );
    await t.run(async ({ db }) => {
      const writer: MutationCtx["db"] = makeLifecycleEventDb(db, db);
      expect(
        await participantStanding({ db }, viewer, (await db.get(root))!),
      ).toMatchObject({
        rung: "drive",
      });
      expect(
        await participantStanding({ db }, viewer, (await db.get(child))!),
      ).toMatchObject({
        rung: "drive",
      });
      await writer.delete(access);
      await flushAccessChanges({ db: writer } as MutationCtx);
    });
    expect((await t.run(({ db }) => db.get(claim)))?.holder).toBeUndefined();
  },
);
