import { expect, test } from "bun:test";
import { userMayRead } from "./lib/decisionAccess";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { applyPatches } from "./dispatch";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import { stampRunConversation } from "./lib/agentTaskRows";
import { NESTED_GROUP_SCAN } from "./lib/closeAside";
import { isConversationLinkable } from "./lib/gitRefs";
import { mergeParticipantGrantor } from "./lib/participant-rung.state";
import { sessionCardFor } from "./lib/sessionCard";
import { admitLiveOnDevice } from "./lib/session-admission.state";
import { machineLiveLimitFromMemory } from "./lib/session-nesting.rules";
import { enqueueResumeSession } from "./daemonCommandUtils";
import { enqueueLegacyStartSession, enqueueStartSession } from "./devices";
import { enqueuePendingMessage } from "./pendingMessages";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

test("the machine slot calculation uses the configured bytes per agent", () => {
  const previous = process.env.SESSION_MACHINE_AGENT_MEMORY_BYTES;
  try {
    process.env.SESSION_MACHINE_AGENT_MEMORY_BYTES = String(1024 ** 3);
    expect(machineLiveLimitFromMemory(6 * 1024 ** 3)).toBe(6);
  } finally {
    if (previous === undefined)
      delete process.env.SESSION_MACHINE_AGENT_MEMORY_BYTES;
    else process.env.SESSION_MACHINE_AGENT_MEMORY_BYTES = previous;
  }
});

test("a runtime write cannot replace the seat owner", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "immutable seat");
    const first = await rows.user();
    const second = await rows.user();
    const id = await rows.conversation(first, { seat_owner_id: first });
    const writer = makeLifecycleEventDb(db, db);
    await expect(writer.patch(id, { seat_owner_id: second })).rejects.toThrow(
      "nesting owner seat is immutable",
    );
    expect((await db.get(id))?.seat_owner_id).toBe(first);
  });
});

test("resume refuses an unpinned root and an unpinned root with finished children", async () => {
  const t = serverTest();
  await t.run(async (raw) => {
    const rows = fixtureRows(raw.db, "unpinned revive");
    const runner = await rows.user();
    const ctx = { ...raw, db: makeLifecycleEventDb(raw.db, raw.db) };
    const root = await rows.conversation(runner, { status: "completed" });
    const rootWithChild = await rows.conversation(runner, {
      status: "completed",
    });
    await rows.conversation(runner, {
      parent_conversation_id: rootWithChild,
      status: "completed",
    });
    for (const id of [root, rootWithChild]) {
      await expect(
        enqueueResumeSession(ctx, (await raw.db.get(id))!),
      ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
      expect((await raw.db.get(id))?.status).toBe("completed");
    }
    expect(await raw.db.query("daemon_commands").collect()).toEqual([]);
  });
});

test("internal send to a finished standalone session holds when the machine is full", async () => {
  const t = serverTest();
  await t.run(async (raw) => {
    const db = raw.db;
    const rows = fixtureRows(db, "standalone held wake");
    const owner = await rows.user();
    const other = await rows.user();
    const device = "standalone-full";
    await rows.device(owner, { device_id: device });
    for (let index = 0; index < 2; index++)
      await rows.conversation(other, {
        owner_device_id: device,
        live_device_id: device,
      });
    const id = await rows.conversation(owner, {
      status: "completed",
      owner_device_id: device,
    });
    const ctx = { ...raw, db: makeLifecycleEventDb(db, db) };
    const pending = await enqueuePendingMessage(
      ctx,
      (await db.get(id))!,
      owner,
      {
        content: "A routine fired",
        client_id: "routine",
        origin: "scheduler",
      },
    );
    expect(await db.get(pending)).toMatchObject({
      status: "held",
      admission_held: true,
    });
    expect((await db.get(id))?.status).toBe("completed");
    expect(await db.query("daemon_commands").collect()).toEqual([]);
  });
});

test("a closed unpinned root holds an internal send and refuses undismiss", async () => {
  const t = serverTest();
  const { id, owner } = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "closed unpinned internal wake");
    const owner = await rows.user();
    const id = await rows.conversation(owner, {
      inbox_closed_at: 10,
      inbox_dismissed_at: 10,
    });
    const pending = await enqueuePendingMessage(
      ctx,
      (await ctx.db.get(id))!,
      owner,
      {
        content: "Routine output",
        client_id: "hold-unpinned",
        origin: "scheduler",
      },
    );
    expect(await ctx.db.get(pending)).toMatchObject({
      status: "held",
      admission_held: true,
    });
    return { id, owner };
  });
  await expect(
    asUser(t, owner).mutation(api.cliSessionActions.cliSetSessionVisibility, {
      session: id,
      action: "undismiss",
    }),
  ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
  expect(await t.run(({ db }) => db.get(id))).toMatchObject({
    inbox_closed_at: 10,
    inbox_dismissed_at: 10,
  });
});

test("resume admits a closed root before clearing its stamps and retires its deferred fork payload", async () => {
  const t = serverTest();
  const { owner, id } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "closed root revive");
    const owner = await rows.user();
    await rows.device(owner, { device_id: "root-device" });
    return {
      owner,
      id: await rows.conversation(owner, {
        owner_device_id: "root-device",
        inbox_dismissed_at: 10,
        inbox_closed_at: 10,
        fork_daemon_args: "{}",
      }),
    };
  });
  await asUser(t, owner).mutation(api.cliSessionActions.cliResumeSession, {
    session: id,
  });
  await t.run(async ({ db }) => {
    const row = await db.get(id);
    expect(row).toMatchObject({
      status: "active",
      live_device_id: "root-device",
    });
    expect(row?.inbox_dismissed_at).toBeUndefined();
    expect(row?.fork_daemon_args).toBeUndefined();
  });
});

test("a finished daemon report attaches to a full tree without taking a slot", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "finished report");
    const owner = await rows.user();
    const parent = await rows.conversation(owner, {
      owner_device_id: "tree-device",
    });
    for (let index = 0; index < 7; index++)
      await rows.conversation(owner, {
        parent_conversation_id: parent,
        nesting_live_root_id: parent,
      });
    const ctx = { db: makeLifecycleEventDb(db, db) };
    const { conversationId } = await admitLiveOnDevice(ctx, null, {
      kind: "report",
      fields: {
        user_id: owner,
        agent_type: "claude_code",
        started_at: 1,
        updated_at: 1,
        session_id: "historical",
        status: "completed",
        message_count: 1,
        is_private: true,
        parent_conversation_id: parent,
      },
    });
    expect(await db.get(conversationId)).toMatchObject({
      parent_conversation_id: parent,
      status: "completed",
      owner_device_id: "tree-device",
    });
    expect(
      (await db.get(conversationId))?.nesting_live_root_id,
    ).toBeUndefined();
  });
});

test("transcript pagination honors a live share and refuses a viewer without the token", async () => {
  const t = serverTest();
  const { id, viewer, message } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "shared transcript page");
    const owner = await rows.user();
    const viewer = await rows.user();
    const id = await rows.conversation(owner, {
      is_private: true,
      share_token: "current-link",
      share_token_at: Date.now(),
    });
    return { id, viewer, message: await rows.message(id, { timestamp: 5 }) };
  });
  const query = (share_token?: string) =>
    asUser(t, viewer).query(api.conversationMessages.getOlderMessages, {
      conversation_id: id,
      before_timestamp: 6,
      share_token,
    });
  expect(await query("current-link")).toMatchObject({
    messages: [{ _id: message }],
  });
  expect(await query()).toBeNull();
});

test("automated root spawns refuse missing machines and use the gate's pin", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "root spawn placement");
    const owner = await rows.user();
    const ctx = { db: makeLifecycleEventDb(db, db) };
    const fields = {
      user_id: owner,
      agent_type: "claude_code" as const,
      started_at: 1,
      updated_at: 1,
      session_id: "root-spawn",
      status: "active" as const,
      message_count: 0,
      is_private: true,
      owner_device_id: "untrusted-pin",
    };
    await expect(
      admitLiveOnDevice(ctx, null, { kind: "spawn", fields }),
    ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    expect(await db.query("conversations").collect()).toEqual([]);
    await rows.device(owner, { device_id: "root-spawn-machine" });
    const grant = await admitLiveOnDevice(ctx, null, { kind: "spawn", fields });
    expect(grant.device).toBe("root-spawn-machine");
    expect(await db.get(grant.conversationId)).toMatchObject({
      owner_device_id: grant.device,
      live_device_id: grant.device,
    });
  });
});

test("only a fresh standalone legacy start broadcasts without a machine", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fresh legacy broadcast");
    const owner = await rows.user();
    const ctx = { db: makeLifecycleEventDb(db, db) };
    const freshRoot = (session_id: string) =>
      admitLiveOnDevice(ctx, null, {
        kind: "place",
        fields: {
          user_id: owner,
          agent_type: "opencode",
          started_at: 1,
          updated_at: 1,
          session_id,
          status: "active",
          message_count: 0,
          is_private: true,
        },
      });
    const plain = await freshRoot("plain");
    const hasChild = await freshRoot("has-finished-child");
    await rows.conversation(owner, {
      parent_conversation_id: hasChild.conversationId,
      status: "completed",
    });
    const launch = (freshPlacement: typeof plain) =>
      enqueueLegacyStartSession(ctx, owner, {
        conversationId: freshPlacement.conversationId,
        agentType: "opencode",
        freshPlacement,
      });
    expect(await launch(plain)).not.toBeNull();
    await expect(launch(hasChild)).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    const commands = await db.query("daemon_commands").collect();
    expect(commands).toHaveLength(1);
    expect(commands[0].target_device_id).toBeUndefined();
  });
});

test("the legacy fallback uses its owned launch routing result once", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "single launch route");
    const owner = await rows.user();
    await rows.device(owner, {
      device_id: "legacy-device",
      is_remote: true,
      last_seen: Date.now(),
    });
    const writer = makeLifecycleEventDb(db, db);
    let deviceQueries = 0;
    const ctx = {
      db: new Proxy(writer, {
        get(db, field, receiver) {
          if (field !== "query") return Reflect.get(db, field, receiver);
          return (table: "devices") => {
            const initializer = db.query(table);
            if (table !== "devices") return initializer;
            return new Proxy(initializer, {
              get(query, key, queryReceiver) {
                if (key !== "withIndex")
                  return Reflect.get(query, key, queryReceiver);
                return (index: string, ...args: unknown[]) => {
                  if (index === "by_user_id") deviceQueries++;
                  return Reflect.apply(query.withIndex, query, [
                    index,
                    ...args,
                  ]);
                };
              },
            });
          };
        },
      }),
    };
    const freshPlacement = await admitLiveOnDevice(ctx, null, {
      kind: "place",
      fields: {
        user_id: owner,
        agent_type: "claude_code",
        started_at: 1,
        updated_at: 1,
        session_id: "legacy-route",
        project_path: "/repo",
        status: "active",
        message_count: 0,
        is_private: true,
      },
    });
    const command = await enqueueStartSession(ctx, owner, {
      conversationId: freshPlacement.conversationId,
      agentType: "claude",
      projectPath: "/repo",
      freshPlacement,
    });
    expect(command).not.toBeNull();
    expect((await db.get(command!))?.target_device_id).toBe("legacy-device");
    expect(deviceQueries).toBe(1);
  });
});

test("linking follows the seat owner without rewriting fork or nesting ancestry", async () => {
  const t = serverTest();
  const { owner, runner, parent, child, fork, oldParent } = await t.run(
    async ({ db }) => {
      const rows = fixtureRows(db, "link nesting identity");
      const owner = await rows.user();
      const runner = await rows.user();
      await rows.token(owner, "seat-owner-link");
      await rows.token(runner, "runner-link");
      const parent = await rows.conversation(owner, {
        owner_device_id: "parent-machine",
      });
      const oldParent = await rows.conversation(owner);
      const child = await rows.conversation(runner, {
        seat_owner_id: owner,
        status: "completed",
      });
      const fork = await rows.conversation(runner, {
        seat_owner_id: owner,
        forked_from: oldParent,
        status: "completed",
      });
      return { owner, runner, parent, child, fork, oldParent };
    },
  );
  const link = (conversation_id: typeof child, api_token: string) =>
    t.mutation(api.sessionHierarchy.setParentConversation, {
      conversation_id,
      parent_conversation_id: parent,
      api_token,
    });
  await expect(link(child, "runner-link")).rejects.toThrow("Not found");
  await link(child, "seat-owner-link");
  await link(fork, "seat-owner-link");
  const handoff = (child_conversation_id: typeof child) =>
    asUser(t, owner).mutation(api.sessionHierarchy.linkPlanHandoff, {
      child_conversation_id,
      parent_conversation_id: oldParent,
    });
  await expect(handoff(child)).rejects.toThrow("nesting child");
  await expect(handoff(fork)).rejects.toThrow("fork");
  await t.run(async ({ db }) => {
    expect(await db.get(child)).toMatchObject({
      user_id: runner,
      parent_conversation_id: parent,
    });
    expect((await db.get(fork))?.parent_conversation_id).toBeUndefined();
  });
});

test("a team link, MCP card, and insight inherit team access from the root", async () => {
  const t = serverTest();
  const { root, child, viewer, team } = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "team-access surfaces");
    const owner = await rows.user();
    const viewer = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(viewer, team);
    const root = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
    });
    const child = await rows.conversation(owner, {
      team_id: team,
      is_private: true,
      parent_conversation_id: root,
      idle_summary: "Inherited content",
    });
    return { root, child, viewer, team };
  });
  const visibleTeam = () =>
    t.query(internal.sessionInsights.getConversationContextForInsight, {
      conversation_id: child,
    });
  const read = () =>
    t.run(async (ctx) => {
      const row = (await ctx.db.get(child))!;
      return {
        link: await isConversationLinkable(ctx, row, { teamId: team }),
        card: await sessionCardFor(ctx, viewer, row),
      };
    });
  expect(await read()).toMatchObject({
    link: true,
    card: { summary: "Inherited content" },
  });
  expect((await visibleTeam())?.conversation.visible_team_id).toBe(team);
  await t.run(({ db }) => db.patch(root, { is_private: true }));
  expect(await read()).toEqual({ link: false, card: null });
  expect((await visibleTeam())?.conversation.visible_team_id).toBeUndefined();
});

test("changing a participant grantor revokes a lease whose holder no longer has access", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const { db } = ctx;
    const rows = fixtureRows(db, "lease grantor merge");
    const owner = await rows.user();
    const formerGrantor = await rows.user();
    const viewer = await rows.user();
    const id = await rows.conversation(owner, { is_private: true });
    const grant = await db.insert("session_participants", {
      conversation_id: id,
      user_id: viewer,
      granted_by: formerGrantor,
      updated_at: Date.now(),
      rung: "drive",
      revision: 1,
    });
    const claim = await db.insert("claims", {
      conversation_id: id,
      kind: "steer",
      holder: viewer,
      token: 1,
      lease_until: Date.now() + 60_000,
    });
    await mergeParticipantGrantor(ctx, (await db.get(grant))!, owner);
    expect((await db.get(grant))?.granted_by).toBe(owner);
    expect((await db.get(claim))?.holder).toBeUndefined();
  });
});

test("a child co-owner without parent standing cannot close, retire, or delete it", async () => {
  const t = serverTest();
  const { child, owner, coOwner } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "child owner permissions");
    const owner = await rows.user();
    const coOwner = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(coOwner, team);
    const parent = await rows.conversation(owner, {
      team_id: team,
      is_private: true,
    });
    const child = await rows.conversation(owner, {
      team_id: team,
      parent_conversation_id: parent,
      is_subagent: true,
    });
    await db.insert("session_owners", {
      conversation_id: child,
      user_id: coOwner,
      added_by: owner,
      added_at: 1,
    });
    return { child, owner, coOwner };
  });
  const actor = asUser(t, coOwner);
  await actor.mutation(api.dispatch.dispatch, {
    action: "closeSession",
    args: [child],
    patches: { conversations: { [child]: { inbox_dismissed_at: 100 } } },
  });
  await expect(
    actor.mutation(api.cliSessionActions.cliSetSessionVisibility, {
      session: child,
      action: "kill",
    }),
  ).rejects.toThrow("No session found");
  await expect(
    actor.mutation(api.cliSessionActions.cliRetireSession, {
      session: child,
      expected_message_count: 0,
    }),
  ).rejects.toThrow("No session found");
  await expect(
    actor.mutation(api.sessionDelete.deleteSession, {
      conversation_id: child,
    }),
  ).rejects.toThrow("Only the session's owner");
  const row = await t.run(({ db }) => db.get(child));
  expect(row?.inbox_dismissed_at).toBeUndefined();
  expect(row?.inbox_killed_at).toBeUndefined();
  await expect(
    asUser(t, owner).mutation(api.sessionDelete.deleteSession, {
      conversation_id: child,
    }),
  ).resolves.toMatchObject({ deleted: 1 });
});

test("a view-rung teammate can read a decision without either right to answer", async () => {
  const t = serverTest();
  const { id, owner, viewer } = await t.run(async (ctx) => {
    const { db } = ctx;
    const rows = fixtureRows(db, "decision read and answer standing");
    const owner = await rows.user();
    const viewer = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(viewer, team);
    const conversation_id = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
    });
    await db.insert("session_participants", {
      conversation_id,
      user_id: viewer,
      rung: "view",
      revision: 1,
      updated_at: Date.now(),
    });
    const id = await db.insert("session_decisions", {
      conversation_id,
      session_id: "asked-session",
      user_id: owner,
      question: "Decide",
      blocking: false,
      options: [{ label: "Yes" }],
      status: "pending",
      created_at: Date.now(),
    });
    expect(await userMayRead(ctx, viewer, (await db.get(id))!)).toBe(true);
    return { id, owner, viewer };
  });
  const actor = asUser(t, viewer);
  await applyPatchesAs(t, viewer, id);
  expect((await t.run(({ db }) => db.get(id)))?.status).toBe("pending");
  await expect(
    actor.mutation(api.sessionDecisions.resolve, {
      decision_id: id,
      status: "answered",
      answer_index: 0,
    }),
  ).rejects.toThrow("Unauthorized");
  expect((await t.run(({ db }) => db.get(id)))?.status).toBe("pending");
  await asUser(t, owner).mutation(api.sessionDecisions.resolve, {
    decision_id: id,
    status: "answered",
    answer_index: 0,
  });
  expect((await t.run(({ db }) => db.get(id)))?.status).toBe("answered");
});

async function applyPatchesAs(
  t: ReturnType<typeof serverTest>,
  actor: Id<"users">,
  decision: Id<"session_decisions">,
) {
  await t.run((ctx) =>
    applyPatches(ctx, actor, {
      session_decisions: {
        [decision]: { status: "answered", answer_index: 0 },
      },
    }),
  );
}

test("retire and kill find a counted descendant beyond the finished-child scan", async () => {
  const t = serverTest();
  const { owner, parent, child } = await t.run(async (ctx) => {
    const { db } = ctx;
    const rows = fixtureRows(db, "counted descendant outside the recent range");
    const owner = await rows.user();
    const parent = await rows.conversation(owner, { message_count: 0 });
    const child = await rows.conversation(owner, {
      parent_conversation_id: parent,
      is_subagent: true,
      nesting_live_root_id: parent,
      short_id: "old-worker",
    });
    await enqueuePendingMessage(ctx, (await db.get(child))!, owner, {
      content: "Pending descendant work",
      client_id: "old-child-work",
    });
    for (let index = 0; index < NESTED_GROUP_SCAN; index++) {
      await rows.conversation(owner, {
        parent_conversation_id: parent,
        is_subagent: true,
        status: "completed",
      });
    }
    return { owner, parent, child };
  });
  const ownerClient = asUser(t, owner);
  expect(
    await ownerClient.mutation(api.cliSessionActions.cliRetireSession, {
      session: parent,
      expected_message_count: 0,
    }),
  ).toMatchObject({
    retired: false,
    reason: "a message is queued for its nested session old-worker",
  });
  expect(
    (await t.run(({ db }) => db.get(child)))?.inbox_killed_at,
  ).toBeUndefined();
  await ownerClient.mutation(api.sessionRestart.killSession, {
    conversation_id: parent,
    mark_completed: true,
  });
  expect(await t.run(({ db }) => db.get(child))).toMatchObject({
    status: "completed",
    inbox_killed_at: expect.any(Number),
  });
});

test("a trigger run links by seat owner and takes the parent's machine", async () => {
  const t = serverTest();
  await t.run(async (raw) => {
    const { db } = raw;
    const rows = fixtureRows(db, "trigger nesting seat");
    const owner = await rows.user();
    const runner = await rows.user();
    const parent = await rows.conversation(owner, {
      owner_device_id: "tree-machine",
    });
    const child = await rows.conversation(runner, {
      session_id: "trigger-run-session",
      seat_owner_id: owner,
      owner_device_id: "other-machine",
    });
    const task = await db.insert("agent_tasks", {
      user_id: runner,
      created_by_conversation_id: parent,
      title: "Trigger",
      prompt: "Run it",
      schedule_type: "once",
      mode: "propose",
      status: "scheduled",
      retry_count: 0,
      run_count: 0,
      created_at: 1,
    });
    const ctx = { ...raw, db: makeLifecycleEventDb(db, db) };
    const linked = await stampRunConversation(
      ctx,
      runner,
      (await db.get(task))!,
      "trigger-run-session",
    );
    expect(linked?._id).toBe(child);
    expect(await db.get(child)).toMatchObject({
      user_id: runner,
      seat_owner_id: owner,
      agent_task_id: task,
      parent_conversation_id: parent,
      owner_device_id: "tree-machine",
    });
  });
});
