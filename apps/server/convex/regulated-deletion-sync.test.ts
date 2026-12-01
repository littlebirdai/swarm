import { expect, jest, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { DELETION_PASS_BUDGET } from "./regulatedDeletion";
import { deletionOf, setup } from "../test-helpers/regulated-deletion.testkit";

test("a drain between team deletion passes cannot restore directory actions", async () => {
  jest.useFakeTimers();
  try {
    const { t, admin, teamA, as } = await setup();
    const scope_key = `dir:${teamA}`;
    const slot = await t.run(async ({ db }) => {
      for (let position = 1; position <= DELETION_PASS_BUDGET; position++) {
        await db.insert("sync_actions", {
          scope_key,
          position,
          entity_type: "tasks",
          entity_id: String(position),
          op: "upsert",
          ts: 1,
        });
      }
      await db.insert("sync_heads", {
        scope_key,
        position: DELETION_PASS_BUDGET,
        floor: 0,
        updated_at: 1,
      });
      return db.insert("sync_outbox", {
        scope_key,
        entity_type: "tasks",
        entity_id: "pending-task",
        op: "upsert",
        revision: 1,
        delivered_revision: 0,
        position: 0,
        pending: true,
        updated_at: 1,
      });
    });
    const deletion = await as(admin).mutation(
      api.regulatedDeletion.destroyTeam,
      {
        team_id: teamA,
        confirm_name: "Acme Health",
      },
    );
    const args = { deletion_id: deletion.deletion_id, gen: 0 };
    expect(
      await t.mutation(internal.regulatedDeletion.runDeletion, args),
    ).toEqual({ done: false });
    const between = await t.run(async ({ db }) => ({
      slot: await db.get(slot),
      head: await db
        .query("sync_heads")
        .withIndex("by_scope", (q) => q.eq("scope_key", scope_key))
        .unique(),
      remaining: await db
        .query("sync_actions")
        .withIndex("by_scope_position", (q) => q.eq("scope_key", scope_key))
        .first(),
    }));
    expect(between.remaining).not.toBeNull();
    await t.mutation(internal.syncOutbox.drain, { id: slot });
    expect(
      await t.run(({ db }) =>
        db
          .query("sync_heads")
          .withIndex("by_scope", (q) => q.eq("scope_key", scope_key))
          .unique(),
      ),
    ).toEqual(between.head);
    expect(between.slot).toBeNull();
    expect(
      await t.mutation(internal.regulatedDeletion.runDeletion, args),
    ).toEqual({ done: true });
    expect(
      await t.run(async (ctx) => ({
        done: (await deletionOf("team", String(teamA))(ctx))?.status,
        actions: await ctx.db
          .query("sync_actions")
          .withIndex("by_scope_position", (q) => q.eq("scope_key", scope_key))
          .collect(),
        heads: await ctx.db
          .query("sync_heads")
          .withIndex("by_scope", (q) => q.eq("scope_key", scope_key))
          .collect(),
      })),
    ).toEqual({ done: "done", actions: [], heads: [] });
  } finally {
    jest.useRealTimers();
  }
});
