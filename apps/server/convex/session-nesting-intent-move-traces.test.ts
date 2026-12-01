import { syncSessionStart } from "./lib/sessionStarts";
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { type Ids, world } from "../test-helpers/session-nesting.testkit";
import { performMoveSessionToDevice } from "./devices";
import { executionWorkFor } from "./lib/execution-work.feed";
import { requestOwnedRunStop } from "./lib/execution-binding.state";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./lib/execution-binding.validators";
import { SESSION_NESTING_MACHINE_LIMIT } from "./lib/session-nesting.rules";

describe("the owned work feed and the stale intent", () => {
  async function fencedHead(
    t: ReturnType<typeof serverTest>,
    ids: Ids,
    seed: string,
    expectedCurrentEpoch: number,
    status: "pending" | "activated" = "pending",
  ) {
    return t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, seed);
      const conv = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
        agent_type: "codex",
        execution_protocol_state: "fenced",
      });
      await ctx.db.insert("conversation_execution_heads", {
        conversation_id: conv,
        owner_user_id: ids.alice,
        protocol_state: "fenced" as const,
        protocol_version: 1,
        current_epoch: 1,
        admission_epoch: 1,
        next_conversation_sequence: 1,
        next_nonterminal_sequence: 1,
        created_at: 1,
        updated_at: 1,
        successor_intent: {
          intent_id: `launch:${seed}:2`,
          requested_by_user_id: ids.alice,
          expected_current_epoch: expectedCurrentEpoch,
          kind: "restart" as const,
          policy: "drain-current" as const,
          requested_agent: "codex" as const,
          transport: "app-server" as const,
          project_path: "/repo",
          configuration_revision: 2,
          owner_device_id: "device-1",
          protocol_version: 1,
          required_capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
          status,
          ...(status === "activated" ? { activated_at: 1 } : {}),
          created_at: 1,
        },
      });
      await ctx.db.insert("execution_bindings", {
        conversation_id: conv,
        epoch: 1,
        owner_user_id: ids.alice,
        owner_device_id: "device-1",
        daemon_boot_id: "boot-1",
        requested_agent: "codex" as const,
        transport: "app-server" as const,
        project_path: "/repo",
        configuration_revision: 1,
        protocol_version: 1,
        required_capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
        state: "starting" as const,
        created_at: 1,
        updated_at: 1,
      });
      await syncSessionStart(ctx.db, conv);
      return conv;
    });
  }

  const workPoll = {
    daemon_boot_id: "boot-1",
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
  };

  test("L-17 the feed filters an intent whose expected epoch is off, and hands out a matching one", async () => {
    const t = serverTest();
    const ids = await world(t, "l17");
    const stale = await fencedHead(t, ids, "l17-stale", 2);
    const fresh = await fencedHead(t, ids, "l17-fresh", 1);
    const { work } = await t.run((ctx) =>
      executionWorkFor(ctx, ids.alice, "device-1", false, workPoll),
    );
    const byConversation = new Map(work.map((w) => [w.conversationId, w]));
    expect(byConversation.get(String(stale))?.pendingIntent).toBeUndefined();
    expect(byConversation.get(String(fresh))?.pendingIntent).toBeDefined();
  });

  test("a stale successor intent blocks neither move options nor a replacement request", async () => {
    const t = serverTest();
    const ids = await world(t, "stale-intent");
    const stale = await fencedHead(t, ids, "stale-head", 2);
    const live = await fencedHead(t, ids, "live-intent", 1);
    await t.run(async ({ db }) => {
      await fixtureRows(db, "intent destination").device(ids.alice, {
        device_id: "device-2",
        last_seen: Date.now(),
      });
    });
    const owner = asUser(t, ids.alice);
    const options = (conversation_id: typeof stale) =>
      owner.query(api.edgeRunLease.forcedMoveOptions, { conversation_id });
    expect(await options(stale)).toMatchObject([
      { destinations: [{ id: "device-2" }] },
    ]);
    expect(await options(live)).toEqual([]);
    const replace = (conversation_id: typeof stale) =>
      owner.mutation(api.executionBindings.requestExecutionSuccessorIntent, {
        conversation_id,
        intent_id: "fresh-request",
        expected_current_epoch: 1,
        kind: "restart",
        policy: "drain-current",
      });
    await expect(replace(stale)).resolves.toMatchObject({
      state: "pending",
      expectedCurrentEpoch: 1,
    });
    await expect(replace(live)).rejects.toThrow(
      "EXECUTION_SUCCESSOR_INTENT_ALREADY_PENDING",
    );
  });

  test("L-18 the stop writer clears any intent that was not activated, and leaves an activated receipt alone", async () => {
    const t = serverTest();
    const ids = await world(t, "l18");
    const stale = await fencedHead(t, ids, "l18-stale", 2);
    const fresh = await fencedHead(t, ids, "l18-fresh", 1);
    const activated = await fencedHead(t, ids, "l18-kept", 1, "activated");
    await t.run(async (ctx) => {
      await requestOwnedRunStop(ctx, stale, false);
      await requestOwnedRunStop(ctx, fresh, false);
      await requestOwnedRunStop(ctx, activated, false);
    });
    const heads = await t.run(async (ctx) => ({
      stale: await ctx.db
        .query("conversation_execution_heads")
        .withIndex("by_conversation", (q: any) =>
          q.eq("conversation_id", stale),
        )
        .first(),
      fresh: await ctx.db
        .query("conversation_execution_heads")
        .withIndex("by_conversation", (q: any) =>
          q.eq("conversation_id", fresh),
        )
        .first(),
      activated: await ctx.db
        .query("conversation_execution_heads")
        .withIndex("by_conversation", (q: any) =>
          q.eq("conversation_id", activated),
        )
        .first(),
    }));
    expect(heads.stale?.successor_intent).toBeUndefined();
    expect(heads.fresh?.successor_intent).toBeUndefined();
    expect(heads.activated?.successor_intent?.status).toBe("activated");
  });
});

describe("device moves", () => {
  test("L-19 a move onto a remote device with room stamps the destination", async () => {
    const t = serverTest();
    const ids = await world(t, "l19");
    const conv = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l19-rows");
      const now = Date.now();
      await rows.device(ids.alice, {
        device_id: "device-1",
        label: "remote host",
        platform: "linux",
        is_remote: true,
        last_seen: now,
        local_project_roots: ["/repo"],
      });
      await rows.device(ids.alice, {
        device_id: "device-9",
        label: "laptop",
        platform: "macos",
        last_seen: now,
      });
      return rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-9",
        project_path: "/repo/a",
      });
    });
    await t.run((ctx) =>
      performMoveSessionToDevice(ctx, ids.alice, {
        conversation_id: conv,
        owner_device_id: "device-1",
        project_path: "/repo/b",
      }),
    );
    const row = await t.run((ctx) => ctx.db.get(conv));
    expect(row?.owner_device_id).toBe("device-1");
    expect(row?.subagent_slot).toBeUndefined();
    expect(row?.subagent_queued_start).toBeUndefined();
  });

  test("L-20 a move onto a full device is refused and writes nothing", async () => {
    const t = serverTest();
    const ids = await world(t, "l20");
    const conv = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "l20-rows");
      const now = Date.now();
      await rows.device(ids.alice, {
        device_id: "device-1",
        label: "remote host",
        platform: "linux",
        is_remote: true,
        last_seen: now,
        local_project_roots: ["/repo"],
      });
      await rows.device(ids.alice, {
        device_id: "device-9",
        label: "laptop",
        platform: "macos",
        last_seen: now,
      });
      await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-1",
        project_path: "/repo/full",
      });
      return rows.conversation(ids.alice, {
        team_id: ids.teamA,
        owner_device_id: "device-9",
        project_path: "/repo/b",
      });
    });
    const previous = process.env.SESSION_MACHINE_LIVE_LIMIT;
    process.env.SESSION_MACHINE_LIVE_LIMIT = "1";
    let moveError: unknown;
    try {
      await t.run((ctx) =>
        performMoveSessionToDevice(ctx, ids.alice, {
          conversation_id: conv,
          owner_device_id: "device-1",
          project_path: "/repo/c",
        }),
      );
    } catch (error) {
      moveError = error;
    } finally {
      if (previous === undefined) delete process.env.SESSION_MACHINE_LIVE_LIMIT;
      else process.env.SESSION_MACHINE_LIVE_LIMIT = previous;
    }
    expect(String(moveError)).toContain(SESSION_NESTING_MACHINE_LIMIT);
    const row = await t.run((ctx) => ctx.db.get(conv));
    expect(row?.owner_device_id).toBe("device-9");
    expect(row?.project_path).toBe("/repo/b");
    expect(row?.subagent_slot).toBeUndefined();
    expect(row?.subagent_queued_start).toBeUndefined();
  });
});
