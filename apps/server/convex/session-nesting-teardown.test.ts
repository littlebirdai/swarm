import { expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";
import { participantStanding } from "./lib/participant-access.rules";
import { flushAccessChanges } from "./lib/nesting-access-flush.state";
import { admitLiveOnDevice } from "./lib/session-admission.state";
import { writeShareLink } from "./conversationSharing";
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

test.each([
  "share redemption deleted",
  "mention grant deleted",
  "co-owner removed",
  "share token revoked",
  "parent deleted",
  "parent rescoped",
  "runner changed",
  "parent rung lowered",
] as const)(
  "%s ends the descendant lease that relied on the previous access",
  async (event) => {
    const t = serverTest();
    const { root, child, owner, viewer, access, claim, parentRung } =
      await t.run(async ({ db }) => {
        const rows = fixtureRows(db, event);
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
          event === "mention grant deleted"
            ? await db.insert("conversation_read_grants", {
                user_id: viewer,
                conversation_id: root,
                source: "mention",
                granted_by: owner,
                created_at: Date.now(),
              })
            : event === "co-owner removed"
              ? await db.insert("session_owners", {
                  user_id: viewer,
                  conversation_id: root,
                  added_by: owner,
                  added_at: Date.now(),
                })
              : await db.insert("share_redemptions", {
                  user_id: viewer,
                  conversation_id: root,
                  token: "live-link",
                  used_at: Date.now(),
                });
        const rung = {
          user_id: viewer,
          rung: "drive" as const,
          revision: 1,
          updated_at: Date.now(),
        };
        const parentRung = await db.insert("session_participants", {
          conversation_id: root,
          ...rung,
        });
        await db.insert("session_participants", {
          conversation_id: child,
          ...rung,
        });
        const claim = await db.insert("claims", {
          conversation_id: child,
          kind: "steer",
          holder: viewer,
          token: 1,
          lease_until: Date.now() + 30_000,
        });
        return { root, child, owner, viewer, access, claim, parentRung };
      });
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
      if (event === "share token revoked") {
        await writeShareLink({ db: writer }, owner, root, null);
      } else if (event === "parent deleted") {
        await writer.delete(root);
      } else if (event === "parent rescoped") {
        await writer.patch(root, { team_id: undefined });
      } else if (event === "runner changed") {
        const replacement = await fixtureRows(db, "runner change").user();
        await writer.patch(root, { user_id: replacement });
      } else if (event === "parent rung lowered") {
        await writer.patch(parentRung, { rung: "view" });
      } else {
        await writer.delete(access);
      }
      await flushAccessChanges({ db: writer } as MutationCtx);
    });
    expect((await t.run(({ db }) => db.get(claim)))?.holder).toBeUndefined();
  },
);

test("lowering a root to summary removes descendant transcript access and ends its steer lease", async () => {
  const t = serverTest();
  const { owner, viewer, root, child, claim } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "nested summary");
    const team = await rows.team();
    const owner = await rows.user();
    const viewer = await rows.user();
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(viewer, team);
    const root = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
    });
    const child = await rows.conversation(owner, {
      team_id: team,
      parent_conversation_id: root,
      is_private: true,
      title: "Child summary",
      first_prompt: "private transcript",
    });
    const claim = await db.insert("claims", {
      conversation_id: child,
      kind: "steer",
      holder: viewer,
      token: 1,
      lease_until: Date.now() + 30_000,
    });
    return { owner, viewer, root, child, claim };
  });
  const query = () =>
    asUser(t, viewer).query(api.conversationReads.getConversationWithMeta, {
      conversation_id: child,
    });
  expect(await query()).toMatchObject({ first_prompt: "private transcript" });
  await asUser(t, owner).mutation(api.conversationPrivacy.setTeamVisibility, {
    conversation_id: root,
    team_visibility: "summary",
  });
  const summary = await query();
  expect(summary).toMatchObject({
    title: "Child summary",
    content_access: "summary",
  });
  expect(summary).not.toHaveProperty("first_prompt");
  expect((await t.run(({ db }) => db.get(claim)))?.holder).toBeUndefined();
});

test("a departed seat holder cannot read a bot session through its former owner grant", async () => {
  const t = serverTest();
  const { admin, viewer, team, session } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "departed bot owner");
    const team = await rows.team();
    const admin = await rows.user();
    const viewer = await rows.user();
    const bot = await rows.user({ is_bot: true, team_id: team });
    await rows.membership(admin, team, { role: "admin" });
    await rows.membership(viewer, team);
    const session = await rows.conversation(bot, {
      team_id: team,
      is_private: true,
      seat_owner_id: viewer,
      owner_user_id: viewer,
    });
    await db.insert("session_owners", {
      conversation_id: session,
      user_id: viewer,
      added_by: admin,
      added_at: Date.now(),
    });
    return { admin, viewer, team, session };
  });
  const query = () =>
    asUser(t, viewer).query(api.conversationReads.getConversationWithMeta, {
      conversation_id: session,
    });
  expect(await query()).toMatchObject({ _id: session, is_own: true });
  await asUser(t, admin).mutation(api.teams.removeFromTeam, {
    team_id: team,
    user_id: viewer,
  });
  expect(await query()).toEqual({ _id: session, access: "denied" });
  expect((await t.run(({ db }) => db.get(session)))?.seat_owner_id).toBe(
    viewer,
  );
});

test("moving a root ends Type on its finished descendants before they are repinned", async () => {
  const t = serverTest();
  const { owner, root, child, grant } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "device move teardown");
    const team = await rows.team();
    const owner = await rows.user();
    const viewer = await rows.user();
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(viewer, team);
    await rows.device(owner, { device_id: "old-machine" });
    await rows.device(owner, { device_id: "new-machine" });
    const root = await rows.conversation(owner, {
      team_id: team,
      owner_device_id: "old-machine",
    });
    const child = await rows.conversation(owner, {
      team_id: team,
      parent_conversation_id: root,
      owner_device_id: "old-machine",
      status: "completed",
    });
    const grant = await db.insert("session_participants", {
      conversation_id: child,
      user_id: viewer,
      granted_by: owner,
      rung: "type",
      device_id: "old-machine",
      revision: 1,
      updated_at: Date.now(),
    });
    return { owner, root, child, grant };
  });
  await t.run(async ({ db }) => {
    const writer: MutationCtx["db"] = makeLifecycleEventDb(db, db);
    const ctx = { db: writer } as MutationCtx;
    await admitLiveOnDevice(ctx, (await writer.get(root))!, {
      kind: "move",
      target: "new-machine",
    });
    await flushAccessChanges(ctx);
  });
  await t.run(async ({ db }) => {
    expect((await db.get(root))?.owner_device_id).toBe("new-machine");
    expect((await db.get(child))?.owner_device_id).toBe("old-machine");
    expect(await db.get(grant)).toMatchObject({ revision: 2 });
    expect((await db.get(grant))?.rung).toBeUndefined();
  });
});
