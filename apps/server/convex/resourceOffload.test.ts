import { insertDevice } from "../test-helpers/device.testkit";
import { expect, test, setDefaultTimeout } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "./schema";
import { storeResourceSnapshot } from "./machineResources";
import type { MachineResourceSnapshot } from "@codecast/machines/systemResources";

setDefaultTimeout(60_000);

const start = makeFunctionReference<"mutation">("resourceOffload:start");
const preflight = makeFunctionReference<"query">("resourceOffload:preflight");
const modules = {
  "./dispatch.ts": () => import("./dispatch"),
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./resourceOffload.ts": () => import("./resourceOffload"),
  "./sessionMigrations.ts": () => import("./sessionMigrations"),
  "./moveRehearsals.ts": () => import("./moveRehearsals"),
};
async function setup() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const data = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", {});
    const other = await ctx.db.insert("users", {});
    await insertDevice(ctx.db, {
      user_id: user,
      device_id: "mac",
      label: "Mac",
      platform: "darwin",
      last_seen: now,
    });
    const target = await insertDevice(ctx.db, {
      user_id: user,
      device_id: "linux",
      label: "Linux",
      platform: "linux",
      is_remote: true,
      last_seen: now,
    });
    const conv = await ctx.db.insert("conversations", {
      user_id: user,
      session_id: "s1",
      owner_device_id: "mac",
      agent_type: "claude_code",
      status: "active",
      is_private: true,
      message_count: 1,
      started_at: now,
      updated_at: now,
    });
    const snapshot: MachineResourceSnapshot = {
      version: 1,
      deviceId: "mac",
      platform: "darwin",
      sample: {
        at: now,
        memoryTotal: 10000,
        memoryAvailable: 5000,
        memoryAvailableIsEstimate: true,
        pressure: "normal",
        load1: 100,
        logicalCpus: 8,
        processCount: 1,
      },
      processes: [
        {
          pid: 123,
          ppid: 1,
          name: "claude",
          kind: "agent",
          cpu: 20,
          rss: 100,
          sessionId: "s1",
        },
      ],
      groups: [{ kind: "agent", cpu: 20, rss: 100, processCount: 1 }],
      omittedProcessCount: 0,
      collectionDurationMs: 1,
      limitations: [],
    };
    await storeResourceSnapshot(ctx, user, snapshot, now);
    return { user, other, conv, target, snapshot };
  });
  const args = {
    source_device_id: "mac",
    wait_for_idle_ms: 60_000,
    selections: [
      {
        conversation_id: data.conv,
        session_id: "s1",
        destination_id: "linux",
        attested: [] as string[],
      },
    ],
  };
  return { t, authed: t.withIdentity({ subject: data.user }), args, ...data };
}

test("a pin or host failure after preview cannot be overridden by attestations", async () => {
  const { t, authed, args, conv, target } = await setup();
  args.selections[0].attested = (
    await authed.query(preflight, args)
  ).checks[0].pending;
  await t.run((ctx) => ctx.db.patch(conv, { inbox_pinned_at: Date.now() }));
  await expect(authed.mutation(start, args)).rejects.toThrow("Pinned");
  await t.run(async (ctx) => {
    await ctx.db.patch(conv, { inbox_pinned_at: undefined });
    await ctx.db.patch(target, {
      host_readiness: {
        at: Date.now(),
        setup: { ok: false, error: "service failed" },
      },
    });
  });
  await expect(authed.mutation(start, args)).rejects.toThrow(
    "Host setup failed",
  );
  expect(
    await t.run((ctx) => ctx.db.query("migration_batches").collect()),
  ).toEqual([]);
});

test("stale resource evidence and duplicate selections cannot start a transfer", async () => {
  const { t, authed, args } = await setup();
  await expect(
    authed.mutation(start, {
      ...args,
      selections: [...args.selections, ...args.selections],
    }),
  ).rejects.toThrow("once");
  await t.run(async (ctx) => {
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, { received_at: Date.now() - 300000 });
  });
  await expect(authed.mutation(start, args)).rejects.toThrow(
    "The laptop last reported its resources 5 min ago",
  );
});

test("live children and combined destination memory prevent unsafe bulk starts", async () => {
  const { t, authed, args, conv, user, snapshot } = await setup();
  const child = await t.run((ctx) =>
    ctx.db.insert("conversations", {
      user_id: user,
      session_id: "child",
      parent_conversation_id: conv,
      is_subagent: true,
      agent_type: "claude_code",
      status: "active",
      is_private: true,
      message_count: 0,
      started_at: Date.now(),
      updated_at: Date.now(),
    }),
  );
  // A child row with no process of its own (a Task subagent that ran inside the parent) moves with it.
  expect(
    (await authed.query(preflight, args)).checks[0].blockers.join(),
  ).not.toContain("unfinished subagents");
  await t.run(async (ctx) => {
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, {
      snapshot: {
        ...snapshot,
        processes: [
          ...snapshot.processes,
          { ...snapshot.processes[0], pid: 200, sessionId: "child" },
        ],
      },
    });
  });
  expect(
    (await authed.query(preflight, args)).checks[0].blockers.join(),
  ).toContain("unfinished subagents");
  const second = await t.run(async (ctx) => {
    await ctx.db.patch(child, { status: "completed" });
    const second = await ctx.db.insert("conversations", {
      user_id: user,
      session_id: "s2",
      owner_device_id: "mac",
      agent_type: "claude_code",
      status: "active",
      is_private: true,
      message_count: 1,
      started_at: Date.now(),
      updated_at: Date.now(),
    });
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, {
      snapshot: {
        ...snapshot,
        processes: [
          ...snapshot.processes,
          { ...snapshot.processes[0], pid: 124, sessionId: "s2" },
        ],
      },
    });
    await storeResourceSnapshot(ctx, user, {
      ...snapshot,
      deviceId: "linux",
      platform: "linux",
      processes: [],
      sample: { ...snapshot.sample, memoryAvailable: 150 },
    });
    return second;
  });
  args.selections.push({
    conversation_id: second,
    session_id: "s2",
    destination_id: "linux",
    attested: [],
  });
  const preview = await authed.query(preflight, args);
  expect(
    preview.checks.every((c: any) =>
      c.blockers.some((b: string) => b.includes("selected group")),
    ),
  ).toBe(true);
  expect(
    await t.run((ctx) => ctx.db.query("migration_batches").collect()),
  ).toEqual([]);
});

test("stable client batch identities survive replay without duplicate moves", async () => {
  const { t, authed, args } = await setup();
  args.selections[0].attested = (
    await authed.query(preflight, args)
  ).checks[0].pending;
  const request = {
    ...args,
    client_batch_id: "rb_test",
    batch_ids: [{ destination_id: "linux", batch_id: "mg-stable123" }],
  };
  const first = await authed.mutation(start, request);
  expect(first.batches[0].batch_id).toBe("mg-stable123");
  expect((await authed.mutation(start, request)).replayed).toBe(true);
  expect(
    await t.run((ctx) => ctx.db.query("migration_batches").collect()),
  ).toHaveLength(1);
  expect(
    await t.run((ctx) => ctx.db.query("session_migrations").collect()),
  ).toHaveLength(1);
  await expect(
    authed.mutation(start, { ...request, wait_for_idle_ms: 120000 }),
  ).rejects.toThrow("already used");
});

test("a refused queued request is a durable failed batch and cannot bypass new preflight through retry", async () => {
  const { t, authed, args } = await setup();
  const request = {
    ...args,
    client_batch_id: "rb_refused",
    batch_ids: [{ destination_id: "linux", batch_id: "mg-refused123" }],
  };
  const result = await authed.mutation(start, request);
  expect(result.error).toContain("Confirm:");
  const rows = await t.run((ctx) =>
    ctx.db.query("session_migrations").collect(),
  );
  expect(rows[0].status).toBe("failed");
  expect(rows[0].error).toContain("Confirm:");
  expect(
    await t.run((ctx) => ctx.db.query("daemon_commands").collect()),
  ).toHaveLength(0);
  expect((await authed.mutation(start, request)).replayed).toBe(true);
  await expect(
    authed.mutation(
      makeFunctionReference<"mutation">("sessionMigrations:retryFailed"),
      { batch_id: "mg-refused123" },
    ),
  ).rejects.toThrow("Review resource offload again");
});

test("a running teammate holds its spawner; a spawned session outside a team does not", async () => {
  const { t, authed, args, conv, user, snapshot } = await setup();
  const mate = await t.run((ctx) =>
    ctx.db.insert("conversations", {
      user_id: user,
      session_id: "mate",
      spawned_by_conversation_id: conv,
      agent_type: "claude_code",
      status: "active",
      is_private: true,
      message_count: 0,
      started_at: Date.now(),
      updated_at: Date.now(),
    }),
  );
  await t.run(async (ctx) => {
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, {
      snapshot: {
        ...snapshot,
        processes: [
          ...snapshot.processes,
          { ...snapshot.processes[0], pid: 300, sessionId: "mate" },
        ],
      },
    });
  });
  expect(
    (await authed.query(preflight, args)).checks[0].blockers.join(),
  ).not.toContain("unfinished subagents");
  await t.run((ctx) => ctx.db.patch(mate, { agent_team_name: "crew" }));
  expect(
    (await authed.query(preflight, args)).checks[0].blockers.join(),
  ).toContain("unfinished subagents");
  await expect(t.query(preflight, args)).rejects.toThrow(
    "Authentication required",
  );
});
