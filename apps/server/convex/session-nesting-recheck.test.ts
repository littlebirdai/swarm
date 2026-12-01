import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { provisionStandingAgent } from "./anchors";
import { makeChangeTrackedDb } from "./changeLog";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import { MIN_MACHINE_LIVE_LIMIT } from "./lib/session-nesting.rules";
import { performReparentSession } from "./sessionOwnership";
import { spawnSessionCore } from "./spawn";
import { createRunCore } from "./workflow_runs";

test("a child co-owner needs parent standing to command it or change its owners", async () => {
  const t = serverTest();
  const { child, owner, coOwner, role } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "nested ownership commands");
    const owner = await rows.user();
    const coOwner = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team, { role: "admin", visibility: "full" });
    await rows.membership(coOwner, team, { role: "admin" });
    const parent = await rows.conversation(owner, {
      team_id: team,
      is_private: true,
    });
    const child = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
      parent_conversation_id: parent,
      owner_user_id: coOwner,
      owner_device_id: "nested-device",
    });
    await db.insert("session_owners", {
      conversation_id: child,
      user_id: coOwner,
      added_by: owner,
      added_at: 1,
    });
    const role = await rows.role(coOwner, {
      scope_type: "team",
      team_id: team,
    });
    return { child, owner, coOwner, role };
  });
  const actor = asUser(t, coOwner);
  for (const command of [
    api.cliSessionActions.cliRestartSession,
    api.cliSessionActions.cliResumeSession,
    api.cliSessionActions.cliHibernateSession,
  ]) {
    await expect(actor.mutation(command, { session: child })).rejects.toThrow(
      "No session found",
    );
  }
  await expect(
    actor.mutation(api.sessionOwnership.setSessionOwners, {
      session_id: child,
      owners: [],
    }),
  ).rejects.toThrow("No session found");
  await expect(
    t.run((ctx) =>
      performReparentSession(ctx, coOwner, {
        session_id: child,
        target: { kind: "role", role_id: role },
      }),
    ),
  ).rejects.toThrow("Session not found");
  expect((await t.run(({ db }) => db.get(child)))?.owner_user_id).toBe(coOwner);
  expect(
    await t.run(({ db }) => db.query("daemon_commands").collect()),
  ).toEqual([]);
  await expect(
    asUser(t, owner).mutation(api.sessionOwnership.setSessionOwners, {
      session_id: child,
      owners: [],
    }),
  ).resolves.toMatchObject({ owners: [] });
});

test("replace and lazy task scope backfill inherit the linked child's workspace", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "nested home scope writer");
    const owner = await rows.user();
    const team = await rows.team();
    const project = await rows.project(owner, { workspace: `team:${team}` });
    const root = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
    });
    const child = await rows.conversation(owner, {
      team_id: team,
      parent_conversation_id: root,
      is_private: true,
    });
    const replace = await rows.task(owner, {
      created_from_conversation: child,
    });
    const backfill = await rows.task(owner, {
      created_from_conversation: child,
      project_id: project,
    });
    expect((await db.get(replace))?.workspace).toBeUndefined();
    expect((await db.get(backfill))?.home_scope).toBeUndefined();
    expect((await db.get(backfill))?.workspace).toBeUndefined();
    const writer = makeChangeTrackedDb(db);
    const { _id, _creationTime, ...fields } = (await db.get(replace))!;
    await writer.replace(replace, { ...fields, title: "Replaced" });
    await writer.patch(backfill, { title: "Backfilled" });
    expect({
      replace: (await db.get(replace))?.home_scope,
      backfill: (await db.get(backfill))?.home_scope,
    }).toEqual({ replace: `dir:${team}`, backfill: `project:${project}` });
  });
});

test.each(["anchor", "workflow"] as const)(
  "a root created by %s needs a machine and stamps the human at the end of the role chain",
  async (kind) => {
    const t = serverTest();
    const { host, seat, role } = await t.run(async ({ db }) => {
      const rows = fixtureRows(db, "machine and role chain");
      const host = await rows.user();
      const seat = await rows.user();
      const lead = await rows.role(host, {
        scope_user_id: host,
        reports_to: { kind: "user", user_id: seat },
      });
      const manager = await rows.role(host, {
        scope_user_id: host,
        reports_to: { kind: "role", role_id: lead },
      });
      const role = await rows.role(host, {
        scope_user_id: host,
        reports_to: { kind: "role", role_id: manager },
      });
      return { host, seat, role };
    });
    const start = (expectedRowsOnRefusal?: Id<"conversations">[]) =>
      t.run(async (raw) => {
        const ctx = { ...raw, db: makeLifecycleEventDb(raw.db, raw.db) };
        const provision = async () => {
          if (kind === "anchor") {
            return (
              await provisionStandingAgent(ctx, host, {
                scope_type: "user",
                name: "Standing role",
                bootstrap: false,
                agent_type: "opencode",
                role: {
                  _id: role,
                  bootstrap: {
                    handle: "role",
                    scopeNames: [],
                    parentName: "Manager",
                    startsOnItsOwn: false,
                  },
                },
              })
            ).conversation_id;
          }
          return (
            await createRunCore(ctx, host, {
              workflow_name: "Run",
              org_role_id: role,
            })
          ).primary_conversation_id;
        };
        return provision().catch(async (error: unknown) => {
          if (expectedRowsOnRefusal) {
            const rows = await raw.db.query("conversations").collect();
            expect(rows.map((row) => row._id).sort()).toEqual(
              [...expectedRowsOnRefusal].sort(),
            );
          }
          throw error;
        });
      });
    await expect(start([])).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    const live = await t.run(async ({ db }) => {
      const rows = fixtureRows(db, "role host machine");
      await rows.device(host, { device_id: "role-machine" });
      return Promise.all(
        Array.from({ length: MIN_MACHINE_LIVE_LIMIT }, () =>
          rows.conversation(host, {
            owner_device_id: "role-machine",
            live_device_id: "role-machine",
          }),
        ),
      );
    });
    await expect(start(live)).rejects.toThrow("SESSION_NESTING_MACHINE_LIMIT");
    await t.run(({ db }) => db.delete(live[0]!));
    const id = await start();
    expect(await t.run(({ db }) => db.get(id!))).toMatchObject({
      user_id: host,
      seat_owner_id: seat,
      owner_device_id: "role-machine",
    });
  },
);

test("a human parent supplies the seat owner for a child running on a team bot", async () => {
  const t = serverTest();
  await t.run(async (raw) => {
    const rows = fixtureRows(raw.db, "bot child under human parent");
    const parentOwner = await rows.user();
    const team = await rows.team();
    const bot = await rows.user({ is_bot: true, team_id: team });
    await rows.membership(parentOwner, team, { visibility: "full" });
    await rows.device(bot, { device_id: "team-bot" });
    const parent = await rows.conversation(parentOwner, {
      team_id: team,
      owner_device_id: "team-bot",
    });
    const ctx = { ...raw, db: makeLifecycleEventDb(raw.db, raw.db) };
    const { conversationId } = await spawnSessionCore(ctx, parentOwner, {
      agentType: "opencode",
      targetDeviceId: "team-bot",
      subagentFields: { parent_conversation_id: parent, is_subagent: true },
    });
    expect(await raw.db.get(conversationId)).toMatchObject({
      user_id: bot,
      seat_owner_id: parentOwner,
      parent_conversation_id: parent,
      owner_device_id: "team-bot",
    });
  });
});

test("resyncing an existing fork skips the tree check for a parent it cannot attach", async () => {
  const t = serverTest();
  const { owner, root, fork } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fork report with full tree");
    const owner = await rows.user();
    const root = await rows.conversation(owner);
    const origin = await rows.conversation(owner);
    const fork = await rows.conversation(owner, {
      forked_from: origin,
      session_id: "fork-report",
    });
    for (let i = 0; i < 7; i++) {
      await rows.conversation(owner, {
        parent_conversation_id: root,
        nesting_live_root_id: root,
      });
    }
    return { owner, root, fork };
  });
  await asUser(t, owner).mutation(
    api.conversationLifecycle.createConversation,
    {
      user_id: owner,
      agent_type: "claude_code",
      session_id: "fork-report",
      parent_conversation_id: root,
      title: "Updated fork",
    },
  );
  const row = await t.run(({ db }) => db.get(fork));
  expect(row?.forked_from).toBeDefined();
  expect(row?.parent_conversation_id).toBeUndefined();
});
