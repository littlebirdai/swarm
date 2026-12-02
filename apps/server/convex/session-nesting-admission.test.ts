import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { listConversationComments } from "./commentStore";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import {
  admitLiveOnDevice,
  insertAdmittedStartCommand,
} from "./lib/session-admission.state";
import type { MutationCtx } from "./_generated/server";

test("a grant is single-use and can route only its own conversation", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "grant");
    const user = await rows.user();
    await rows.device(user, { device_id: "grant-device" });
    const conversation = await rows.conversation(user, {
      owner_device_id: "grant-device",
    });
    const other = await rows.conversation(user);
    const grant = await admitLiveOnDevice(
      ctx,
      { _id: conversation },
      { kind: "start" },
    );
    const command = {
      command: "start_session" as const,
      conversation_id: conversation,
      user_id: user,
      args: JSON.stringify({ conversation_id: conversation }),
      created_at: Date.now(),
    };
    expect(() =>
      insertAdmittedStartCommand(ctx, grant, {
        ...command,
        conversation_id: other,
      }),
    ).toThrow("belongs to another conversation");
    const id = await insertAdmittedStartCommand(ctx, grant, command);
    expect((await ctx.db.get(id))?.target_device_id).toBe("grant-device");
    expect(() => insertAdmittedStartCommand(ctx, grant, command)).toThrow(
      "already used",
    );
  });
});

test("the lifecycle wrapper refuses dynamic placement and un-close patches", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "dynamic-write");
    const user = await rows.user();
    const at = Date.now();
    const root = await rows.conversation(user);
    const row = await rows.conversation(user, {
      parent_conversation_id: root,
      owner_device_id: "one",
      inbox_dismissed_at: at,
      inbox_closed_at: at,
    });
    const db: MutationCtx["db"] = makeLifecycleEventDb(ctx.db, ctx.db);
    const placement = Object.assign({}, { ["owner_device_id"]: "two" });
    const unclose = Object.assign({}, { ["inbox_closed_at"]: undefined });
    const derived = Object.assign({}, { ["live_device_id"]: "two" });
    await expect(db.patch(row, placement)).rejects.toThrow(
      "bypassed session admission",
    );
    await expect(db.patch(row, unclose)).rejects.toThrow(
      "bypassed session admission",
    );
    await expect(db.patch(row, derived)).rejects.toThrow(
      "Derived nesting key was written directly",
    );
    expect(await ctx.db.get(row)).toMatchObject({
      owner_device_id: "one",
      inbox_closed_at: at,
    });
  });
});

test("simultaneous nested starts share the last machine slot", async () => {
  const t = serverTest();
  const { root, user } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "last-slot");
    const user = await rows.user();
    await rows.device(user, { device_id: "shared" });
    const root = await rows.conversation(user, { owner_device_id: "shared" });
    return { root, user };
  });
  const spawn = (session_id: string) =>
    t.run(
      async ({ db }) =>
        (
          await admitLiveOnDevice({ db: makeLifecycleEventDb(db, db) }, null, {
            kind: "spawn",
            fields: {
              user_id: user,
              parent_conversation_id: root,
              session_id,
              agent_type: "claude_code",
              is_private: false,
              status: "active",
              started_at: Date.now(),
              updated_at: Date.now(),
              message_count: 0,
            },
          })
        ).conversationId,
    );
  const results = await Promise.allSettled([spawn("first"), spawn("second")]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const refused = results.find((result) => result.status === "rejected");
  expect(String(refused?.reason)).toContain("SESSION_NESTING_MACHINE_LIMIT");
  const children = await t.run(({ db }) =>
    db
      .query("conversations")
      .withIndex("by_nesting_live_root", (q) =>
        q.eq("nesting_live_root_id", root),
      )
      .collect(),
  );
  expect(children).toHaveLength(1);
  expect(children[0]?.live_device_id).toBe("shared");
});

test("a deleted machine refuses a nested revive and leaves the child completed", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "deleted-pin");
    const user = await rows.user();
    const device = await rows.device(user, { device_id: "removed" });
    const root = await rows.conversation(user, { owner_device_id: "removed" });
    const child = await rows.conversation(user, {
      owner_device_id: "removed",
      parent_conversation_id: root,
      status: "completed",
    });
    await db.delete(device);
    const wrapped = makeLifecycleEventDb(db, db);
    await expect(
      admitLiveOnDevice(
        { db: wrapped },
        { _id: child },
        { kind: "revive", patch: { status: "active" } },
      ),
    ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    expect(await db.get(child)).toMatchObject({
      status: "completed",
      owner_device_id: "removed",
    });
    expect((await db.get(child))?.live_device_id).toBeUndefined();
  });
});

test("unpark refuses on a machine occupied by two other accounts", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "machine-unpark");
    const user = await rows.user();
    const seatA = await rows.user();
    const seatB = await rows.user();
    await rows.device(user, { device_id: "shared-physical-device" });
    for (const account of [seatA, seatB]) {
      await rows.conversation(account, {
        owner_device_id: "shared-physical-device",
      });
    }
    const parked = await rows.conversation(user, {
      owner_device_id: "shared-physical-device",
      cloud_placement: "pending",
    });
    expect((await ctx.db.get(parked))?.live_device_id).toBeUndefined();
    await expect(
      admitLiveOnDevice(
        ctx,
        { _id: parked },
        {
          kind: "unpark",
          patch: { cloud_placement: undefined },
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_MACHINE_LIMIT");
    expect((await ctx.db.get(parked))?.cloud_placement).toBe("pending");
  });
});

test("only a root can move and it waits for every counted descendant to finish", async () => {
  const t = serverTest();
  await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "move-tree");
    const user = await rows.user();
    await rows.device(user, { device_id: "source" });
    await rows.device(user, { device_id: "destination" });
    const root = await rows.conversation(user, { owner_device_id: "source" });
    const middle = await rows.conversation(user, {
      parent_conversation_id: root,
      owner_device_id: "source",
      status: "completed",
    });
    const leaf = await rows.conversation(user, {
      parent_conversation_id: middle,
      owner_device_id: "source",
    });
    const db: MutationCtx["db"] = makeLifecycleEventDb(ctx.db, ctx.db);
    await expect(
      admitLiveOnDevice(
        { db },
        { _id: leaf },
        {
          kind: "move",
          target: "destination",
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    await expect(
      admitLiveOnDevice(
        { db },
        { _id: root },
        {
          kind: "move",
          target: "destination",
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_TREE_BUSY");
    await db.patch(leaf, { status: "completed" });
    await admitLiveOnDevice(
      { db },
      { _id: root },
      { kind: "move", target: "destination" },
    );
    expect((await db.get(leaf))?.owner_device_id).toBe("source");
    await admitLiveOnDevice(
      { db },
      { _id: leaf },
      { kind: "revive", patch: { status: "active" } },
    );
    expect(await db.get(leaf)).toMatchObject({
      owner_device_id: "destination",
      live_device_id: "destination",
      nesting_live_root_id: root,
    });
  });
});

test("an offline machine keeps a counted pin and remains the target of a child revive", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "offline machine");
    const user = await rows.user();
    const device = await rows.device(user, { device_id: "offline" });
    await rows.device(user, { device_id: "online", last_seen: Date.now() });
    const ctx = { db: makeLifecycleEventDb(db, db) as MutationCtx["db"] };
    const root = await admitLiveOnDevice(ctx, null, {
      kind: "place",
      target: "offline",
      fields: {
        user_id: user,
        session_id: "offline-root",
        agent_type: "claude_code",
        is_private: false,
        status: "active",
        started_at: Date.now(),
        updated_at: Date.now(),
        message_count: 0,
      },
    });
    const child = await rows.conversation(user, {
      parent_conversation_id: root.conversationId,
      owner_device_id: "online",
      status: "completed",
    });
    await db.patch(device, { last_seen: Date.now() - 180_000 });
    const grant = await admitLiveOnDevice(
      ctx,
      { _id: child },
      {
        kind: "revive",
        patch: { status: "active" },
      },
    );
    expect(grant.device).toBe("offline");
    expect(await db.get(root.conversationId)).toMatchObject({
      owner_device_id: "offline",
      live_device_id: "offline",
    });
    expect(await db.get(child)).toMatchObject({
      owner_device_id: "offline",
      nesting_live_root_id: root.conversationId,
      live_device_id: "offline",
    });
  });
});

test("clearing a message fork link makes it a counted child on the root's device", async () => {
  const t = serverTest();
  const { user, root, fork } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fork-to-child");
    const user = await rows.user();
    await rows.device(user, { device_id: "tree-device" });
    const root = await rows.conversation(user, {
      owner_device_id: "tree-device",
    });
    const fork = await rows.conversation(user, {
      parent_conversation_id: root,
      parent_message_uuid: "message",
      owner_device_id: "fork-device",
    });
    return { user, root, fork };
  });
  await asUser(t, user).mutation(api.sessionHierarchy.clearParentMessageUuid, {
    conversation_id: fork,
  });
  const row = await t.run(({ db }) => db.get(fork));
  expect(row?.parent_message_uuid).toBeUndefined();
  expect(row).toMatchObject({
    parent_conversation_id: root,
    owner_device_id: "tree-device",
    nesting_live_root_id: root,
    live_device_id: "tree-device",
  });
});

test("a person can start a standalone root on a full machine and it takes a slot", async () => {
  const t = serverTest();
  const user = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fresh root placement");
    const user = await rows.user();
    const other = await rows.user();
    await rows.ownedDevice(user, { device_id: "full", last_seen: Date.now() });
    for (let index = 0; index < 2; index++) {
      await rows.conversation(other, {
        owner_device_id: "full",
        live_device_id: "full",
      });
    }
    return user;
  });
  const root = await asUser(t, user).mutation(
    api.conversationLifecycle.createQuickSession,
    {
      session_id: "new-root-on-full-machine",
    },
  );
  await t.run(async ({ db }) => {
    const row = await db.get(root);
    const bindings = await db.query("execution_bindings").collect();
    expect(row).toMatchObject({
      owner_device_id: "full",
      live_device_id: "full",
      execution_protocol_state: "fenced",
    });
    expect(bindings).toMatchObject([{ owner_device_id: "full" }]);
  });
});

test("a fast-path fork on a full device leaves neither a fork nor a launch", async () => {
  const t = serverTest();
  const { user, parent } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "fast fork limit");
    const user = await rows.user();
    const other = await rows.user();
    await rows.device(user, { device_id: "fork-full" });
    const parent = await rows.conversation(user, {
      owner_device_id: "fork-full",
      live_device_id: "fork-full",
    });
    await rows.conversation(other, {
      owner_device_id: "fork-full",
      live_device_id: "fork-full",
    });
    return { user, parent };
  });
  await expect(
    asUser(t, user).mutation(api.conversationForks.forkFromMessage, {
      conversation_id: parent,
      session_id: "refused-fork",
    }),
  ).rejects.toThrow("SESSION_NESTING_MACHINE_LIMIT");
  await t.run(async ({ db }) => {
    expect(await db.query("daemon_commands").collect()).toEqual([]);
    expect(await db.query("conversations").collect()).toHaveLength(2);
  });
});

test("a daemon report records a running child even if the tree is already full", async () => {
  const t = serverTest();
  const { user, root, reported } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "running child report");
    const user = await rows.user();
    const root = await rows.conversation(user, {
      owner_device_id: "report-device",
      live_device_id: "report-device",
    });
    for (let index = 0; index < 7; index++) {
      await rows.conversation(user, {
        owner_device_id: "report-device",
        live_device_id: "report-device",
        parent_conversation_id: root,
        nesting_live_root_id: root,
      });
    }
    const reported = await rows.conversation(user, {
      owner_device_id: "report-device",
      parent_conversation_id: root,
      status: "completed",
    });
    return { user, root, reported };
  });
  await asUser(t, user).mutation(api.conversationStatus.markSessionActive, {
    conversation_id: reported,
  });
  const row = await t.run(({ db }) => db.get(reported));
  expect(row).toMatchObject({
    status: "active",
    live_device_id: "report-device",
    nesting_live_root_id: root,
  });
});

test("moving a root across accounts refuses even when all its children finished", async () => {
  const t = serverTest();
  await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "cross-account tree");
    const runner = await rows.user();
    const destination = await rows.user();
    await rows.device(runner, { device_id: "source" });
    await rows.device(destination, { device_id: "target" });
    const root = await rows.conversation(runner, { owner_device_id: "source" });
    await rows.conversation(runner, {
      parent_conversation_id: root,
      owner_device_id: "source",
      status: "completed",
    });
    const ctx = { db: makeLifecycleEventDb(db, db) as MutationCtx["db"] };
    await expect(
      admitLiveOnDevice(
        ctx,
        { _id: root },
        {
          kind: "move",
          target: "target",
          patch: { user_id: destination },
        },
      ),
    ).rejects.toThrow("SESSION_NESTING_NO_DEVICE");
    expect(await db.get(root)).toMatchObject({
      user_id: runner,
      owner_device_id: "source",
    });
  });
});

test("a blank agent switch on a full machine leaves the existing agent and creates no command", async () => {
  const t = serverTest();
  const { user, child } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "blank switch admission");
    const user = await rows.user();
    const other = await rows.user();
    await rows.ownedDevice(user, { device_id: "switch-full" });
    const root = await rows.conversation(user, {
      owner_device_id: "switch-full",
      live_device_id: "switch-full",
    });
    const child = await rows.conversation(user, {
      agent_type: "claude_code",
      message_count: 0,
      parent_conversation_id: root,
      owner_device_id: "switch-full",
      status: "completed",
    });
    await rows.conversation(other, {
      owner_device_id: "switch-full",
      live_device_id: "switch-full",
    });
    return { user, child };
  });
  await expect(
    asUser(t, user).mutation(api.sessionControl.switchSessionAgent, {
      conversation_id: child,
      agent_type: "codex",
    }),
  ).rejects.toThrow("SESSION_NESTING_MACHINE_LIMIT");
  await t.run(async ({ db }) => {
    expect(await db.get(child)).toMatchObject({
      agent_type: "claude_code",
      status: "completed",
    });
    expect(await db.query("daemon_commands").collect()).toEqual([]);
  });
});

test.each([false, true])(
  "a comment ask uses the nesting gate when the machine is full=%s",
  async (full) => {
    const t = serverTest();
    const { user, parent } = await t.run(async ({ db }) => {
      const rows = fixtureRows(db, "comment ask");
      const user = await rows.user();
      await rows.device(user, { device_id: "ask-machine" });
      const parent = await rows.conversation(user, {
        owner_device_id: "ask-machine",
        live_device_id: "ask-machine",
      });
      if (full) {
        const other = await rows.user();
        await rows.conversation(other, {
          owner_device_id: "ask-machine",
          live_device_id: "ask-machine",
        });
      }
      return { user, parent };
    });
    const receipt = await asUser(t, user).mutation(
      api.comments.askAgentInThreadV2,
      {
        conversation_id: parent,
        command_id: "ask-in-thread",
        client_id: "ask-comment",
      },
    );
    expect(receipt).toMatchObject({ status: "acknowledged" });
    const state = await t.run(async ({ db }) => ({
      comments: await listConversationComments({ db }, parent),
      commands: await db.query("daemon_commands").collect(),
      children: await db
        .query("conversations")
        .withIndex("by_parent_conversation_id", (q) =>
          q.eq("parent_conversation_id", parent),
        )
        .collect(),
    }));
    expect(state.comments).toHaveLength(1);
    if (full) {
      expect(state.comments[0]?.content).toContain(
        "SESSION_NESTING_MACHINE_LIMIT",
      );
      expect(state.children).toEqual([]);
      expect(state.commands).toEqual([]);
    } else {
      expect(state.children).toMatchObject([
        {
          owner_device_id: "ask-machine",
          nesting_live_root_id: parent,
        },
      ]);
      expect(state.commands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ target_device_id: "ask-machine" }),
        ]),
      );
    }
  },
);
