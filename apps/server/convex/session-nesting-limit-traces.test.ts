import { admitLiveOnDevice } from "./lib/session-admission.state";
import type { MutationCtx } from "./_generated/server";
import { describe, expect, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows, type NewRow } from "../test-helpers/rows.testkit";
import { type Ids, world } from "../test-helpers/session-nesting.testkit";
import { api } from "./_generated/api";
import { closeSetsAsideOnServer } from "./lib/closeAside";
import { killConversation } from "./lib/sessionRestartHelpers";
import { assertCanLinkChild } from "./lib/session-nesting.rules";
import { drainFleet } from "./subagentFleet";
import { enqueuePendingMessage } from "./pendingMessages";
import {
  enqueueResumeSession,
  extractDaemonCommandConversationId,
} from "./daemonCommandUtils";

function spawn(
  ctx: Pick<MutationCtx, "db">,
  parent: Id<"conversations">,
  user: Id<"users">,
  target?: string,
) {
  const now = Date.now();
  return admitLiveOnDevice(ctx, null, {
    kind: "spawn",
    target,
    fields: {
      parent_conversation_id: parent,
      user_id: user,
      session_id: crypto.randomUUID(),
      agent_type: "claude_code",
      status: "active",
      is_private: true,
      started_at: now,
      updated_at: now,
      message_count: 0,
    },
  });
}

describe("tree and machine limits", () => {
  async function treeWith(
    t: ReturnType<typeof serverTest>,
    ids: Ids,
    seed: string,
    children: Array<Partial<NewRow<"conversations">>>,
  ) {
    return t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, seed);
      const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const made: Id<"conversations">[] = [];
      for (const fields of children)
        made.push(
          await rows.conversation(ids.alice, {
            team_id: ids.teamA,
            parent_conversation_id: root,
            is_subagent: true,
            ...fields,
          }),
        );
      return { root, children: made };
    });
  }

  test("L-01 a row the fleet holds counts toward the tree limit: the 9th spawn is refused", async () => {
    const t = serverTest();
    const ids = await world(t, "l01");
    const tree = await treeWith(
      t,
      ids,
      "l01-rows",
      Array.from({ length: 7 }, () => ({ subagent_slot: "queued" })),
    );
    await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l01-device");
      await rows.device(ids.alice, { device_id: "device-1" });
      await ctx.db.patch(tree.root, { owner_device_id: "device-1" });
      for (const child of tree.children)
        await ctx.db.patch(child, { owner_device_id: "device-1" });
    });
    const outcome = await t.run(async (ctx) => {
      try {
        await spawn(ctx, tree.root, ids.alice);
        return "allowed";
      } catch (error) {
        return String(error);
      }
    });
    expect(outcome).toContain("SESSION_NESTING_TREE_LIMIT");
  });

  test("L-03 a new-child link counts toward the tree limit", async () => {
    const t = serverTest();
    const ids = await world(t, "l03");
    const tree = await treeWith(
      t,
      ids,
      "l03-rows",
      Array.from({ length: 7 }, () => ({})),
    );
    const outcome = await t.run(async (ctx) => {
      try {
        await assertCanLinkChild(ctx, (await ctx.db.get(tree.root))!, null);
        return "allowed";
      } catch (error) {
        return String(error);
      }
    });
    expect(outcome).toContain("SESSION_NESTING_TREE_LIMIT");
  });

  test("L-04 attaching a finished child counts its live grandchildren", async () => {
    const t = serverTest();
    const ids = await world(t, "l04");
    const tree = await treeWith(
      t,
      ids,
      "l04-rows",
      Array.from({ length: 6 }, () => ({})),
    );
    const outcome = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l04-loose");
      const loose = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        status: "completed",
      });
      for (let i = 0; i < 2; i++)
        await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          parent_conversation_id: loose,
          is_subagent: true,
        });
      try {
        await assertCanLinkChild(
          ctx,
          (await ctx.db.get(tree.root))!,
          (await ctx.db.get(loose))!,
        );
        return "allowed";
      } catch (error) {
        return String(error);
      }
    });
    expect(outcome).toContain("SESSION_NESTING_TREE_LIMIT");
  });

  test("L-08 cast restart and cast undismiss of a hidden row on a full tree write no un-close before the gate", async () => {
    const t = serverTest();
    const ids = await world(t, "l08");
    const { killed, closed } = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l08-rows");
      await rows.device(ids.alice, { device_id: "device-1" });
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
      });
      for (let i = 0; i < 7; i++)
        await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          parent_conversation_id: root,
          is_subagent: true,
          owner_device_id: "device-1",
        });
      const killedAt = Date.now();
      const killed = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        owner_device_id: "device-1",
        status: "completed",
        inbox_killed_at: killedAt,
        inbox_dismissed_at: killedAt,
      });
      const closedAt = Date.now();
      const closed = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        owner_device_id: "device-1",
        status: "active",
        inbox_closed_at: closedAt,
        inbox_dismissed_at: closedAt,
      });
      return { killed, closed };
    });
    let restartError: unknown;
    try {
      await asUser(t, ids.alice).mutation(
        api.cliSessionActions.cliRestartSession,
        { session: String(killed) },
      );
    } catch (error) {
      restartError = error;
    }
    expect(String(restartError)).toContain("SESSION_NESTING_TREE_LIMIT");
    const row = await t.run((ctx) => ctx.db.get(killed));
    expect(row?.inbox_killed_at).toBeDefined();
    expect(row?.status).toBe("completed");

    let undismissError: unknown;
    try {
      await asUser(t, ids.alice).mutation(
        api.cliSessionActions.cliSetSessionVisibility,
        { session: String(closed), action: "undismiss" },
      );
    } catch (error) {
      undismissError = error;
    }
    expect(String(undismissError)).toContain("SESSION_NESTING_TREE_LIMIT");
    const after = await t.run((ctx) => ctx.db.get(closed));
    expect(after?.status).toBe("active");
    expect(after?.inbox_closed_at).toBeDefined();
    expect(after?.inbox_closed_at).toBe(after?.inbox_dismissed_at);
  });

  test("L-24 a nested spawn pins to the parent's device, refuses SESSION_NESTING_NO_DEVICE on a parent with no device, and refuses a conflicting device", async () => {
    const t = serverTest();
    const ids = await world(t, "l24");
    const parent = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l24-rows");
      return rows.conversation(ids.alice, { team_id: ids.teamA });
    });
    const outcome = await t.run(async (ctx) => {
      try {
        await spawn(ctx, parent, ids.alice);
        return "allowed";
      } catch (error) {
        return String(error);
      }
    });
    expect(outcome).toContain("SESSION_NESTING_NO_DEVICE");
    const pinned = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l24-pinned");
      await rows.device(ids.alice, { device_id: "device-1" });
      return rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
      });
    });
    const admitted = await t.run((ctx) => spawn(ctx, pinned, ids.alice));
    const row = await t.run((ctx) => ctx.db.get(admitted.conversationId));
    expect(row?.owner_device_id).toBe("device-1");
    const conflicting = await t.run(async (ctx) => {
      try {
        await spawn(ctx, pinned, ids.alice, "device-9");
        return "allowed";
      } catch (error) {
        return String(error);
      }
    });
    expect(conflicting).toContain("SESSION_NESTING_NO_DEVICE");
  });

  test("L-25 a counted nesting row is never adopted by another device, on its pin or without one", async () => {
    const t = serverTest();
    const ids = await world(t, "l25");
    const { root, child } = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l25-rows");
      await rows.device(ids.alice, { device_id: "device-1" });
      await rows.device(ids.alice, { device_id: "device-2" });
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
      });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        owner_device_id: "device-1",
      });
      return { root, child };
    });
    const outcome = await asUser(t, ids.alice).mutation(
      api.managedSessions.registerManagedSession,
      {
        session_id: "l25-live",
        pid: 1,
        conversation_id: child,
        device_id: "device-2",
      },
    );
    expect(outcome).toEqual({ notOwner: true, owner: "device-1" });
    const row = await t.run((ctx) => ctx.db.get(child));
    expect(row?.owner_device_id).toBe("device-1");
    const unpinned = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l25-loose");
      return rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
      });
    });
    const adopted = await asUser(t, ids.alice).mutation(
      api.managedSessions.registerManagedSession,
      {
        session_id: "l25-adopt",
        pid: 2,
        conversation_id: unpinned,
        device_id: "device-2",
      },
    );
    expect(adopted).toEqual({ notOwner: true });
    const loose = await t.run((ctx) => ctx.db.get(unpinned));
    expect(loose?.owner_device_id).toBeUndefined();
  });

  test("L-26 the fleet's promotion runs the gate, keeps a refused row queued, notifies the parent, and ignores a stale queued target", async () => {
    const t = serverTest();
    const ids = await world(t, "l26");
    const { child, parent } = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l26-rows");
      await rows.device(ids.alice, { device_id: "device-1" });
      await rows.device(ids.alice, { device_id: "device-9" });
      const parent = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
      });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: parent,
        is_subagent: true,
        owner_device_id: "device-1",
        subagent_slot: "queued",
        subagent_slot_device: "device-1",
        subagent_queued_start: {
          agentType: "claude_code",
          projectPath: "/repo",
          createdAt: Date.now(),
          targetDeviceId: "device-9",
          callerUserId: String(ids.alice),
        },
      });
      return { child, parent };
    });
    const previous = process.env.SESSION_MACHINE_LIVE_LIMIT;
    process.env.SESSION_MACHINE_LIVE_LIMIT = "1";
    let promoted: string[] = [];
    try {
      promoted = await t.run((ctx) => drainFleet(ctx, ids.alice));
    } finally {
      if (previous === undefined) delete process.env.SESSION_MACHINE_LIVE_LIMIT;
      else process.env.SESSION_MACHINE_LIVE_LIMIT = previous;
    }
    expect(promoted).toEqual([]);
    const queued = await t.run((ctx) => ctx.db.get(child));
    expect(queued?.subagent_slot).toBe("queued");
    const notes = await t.run(
      async (ctx) =>
        await ctx.db
          .query("pending_messages")
          .withIndex("by_conversation_id", (q: any) =>
            q.eq("conversation_id", parent),
          )
          .collect(),
    );
    expect(
      notes.some((note) =>
        note.content.includes("SESSION_NESTING_MACHINE_LIMIT"),
      ),
    ).toBe(true);
    const started = await t.run((ctx) => drainFleet(ctx, ids.alice));
    expect(started).toEqual([String(child)]);
    const commands = await t.run(
      async (ctx) =>
        await ctx.db
          .query("daemon_commands")
          .withIndex("by_user_pending", (q: any) =>
            q.eq("user_id", ids.alice).eq("executed_at", undefined),
          )
          .collect(),
    );
    const start = commands.find(
      (command) =>
        command.command === "start_session" &&
        extractDaemonCommandConversationId(command.args) === String(child),
    );
    expect(start?.target_device_id).toBe("device-1");
  });

  test("L-27 an internal send the gate refuses is held, and a gated resume releases it", async () => {
    const t = serverTest();
    const ids = await world(t, "l27");
    const { held, sender, drain } = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l27-rows");
      await rows.device(ids.alice, { device_id: "device-1" });
      await ctx.db.insert("machine_resources", {
        user_id: ids.alice,
        device_id: "device-1",
        received_at: Date.now(),
        snapshot: {
          version: 1,
          deviceId: "device-1",
          platform: "macos",
          sample: {
            at: Date.now(),
            memoryAvailable: 8 * 1024 ** 3,
            memoryAvailableIsEstimate: false,
            memoryTotal: 16 * 1024 ** 3,
            pressure: "normal",
            load1: 0,
            logicalCpus: 8,
          },
          groups: [],
          processes: [],
          omittedProcessCount: 0,
          collectionDurationMs: 0,
          limitations: [],
        },
        history: [],
      });
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
      });
      const children = [];
      for (let i = 0; i < 7; i++)
        children.push(
          await rows.conversation(ids.alice, {
            team_id: ids.teamA,
            parent_conversation_id: root,
            is_subagent: true,
            owner_device_id: "device-1",
          }),
        );
      const sender = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const held = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        owner_device_id: "device-1",
        status: "completed",
      });
      return { held, sender, drain: children[0] };
    });
    const messageId = await t.run(async (ctx) => {
      const target = await ctx.db.get(held);
      return enqueuePendingMessage(ctx, target!, ids.alice, {
        content: "the child turn is done",
        from_conversation_id: sender,
        client_id: "l27-internal",
      });
    });
    const before = await t.run((ctx) => ctx.db.get(held));
    expect(before?.status).toBe("completed");
    const message = await t.run((ctx) => ctx.db.get(messageId));
    expect(message?.status).toBe("held");
    await t.run(async (ctx) => {
      await ctx.db.patch(drain, {
        status: "completed",
        nesting_live_root_id: undefined,
        live_device_id: undefined,
      });
    });
    await t.run(async (ctx) => {
      const target = await ctx.db.get(held);
      await enqueueResumeSession(ctx, target!);
    });
    const after = await t.run((ctx) => ctx.db.get(held));
    expect(after?.status).toBe("active");
    const released = await t.run((ctx) => ctx.db.get(messageId));
    expect(released?.status).toBe("pending");
  });
});

describe("stop and close reach every live descendant", () => {
  test("C-01 a busy grandchild under a finished child sets the close aside", async () => {
    const t = serverTest();
    const ids = await world(t, "c01");
    const verdict = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "c01-rows");
      const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        status: "completed",
      });
      await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: child,
        is_subagent: true,
        has_pending_messages: true,
      });
      return closeSetsAsideOnServer(ctx, (await ctx.db.get(root))!, Date.now());
    });
    expect(verdict).toBe("nested");
  });
});

describe("kill reaches every descendant", () => {
  test("K-01 a kill of the root ends a live grandchild under a finished child", async () => {
    const t = serverTest();
    const ids = await world(t, "k01");
    const grandchild = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "k01-rows");
      const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        status: "completed",
      });
      const grandchild = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: child,
        is_subagent: true,
      });
      await killConversation(ctx, ids.alice, { conversation_id: root });
      return grandchild;
    });
    const row = await t.run((ctx) => ctx.db.get(grandchild));
    expect(row?.inbox_killed_at).toBeDefined();
  });
});
