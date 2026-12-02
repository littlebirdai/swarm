import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";
import {
  ownedBootRow,
  remoteLaunchDevice,
} from "../test-helpers/execution-boot.testkit";
import { describe, expect, setSystemTime, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import { drainFleet, releaseSubagentSlot } from "./subagentFleet";
import { getFunctionName } from "convex/server";
import { internal } from "./_generated/api";

const OWNER = "brake-owner";
const PARENT = {
  _id: "brake-parent",
  user_id: OWNER,
  session_id: "brake-parent-uuid",
  short_id: "brakep0",
  git_root: "/repo",
  project_path: "/repo",
  owner_device_id: "mac",
  live_device_id: "mac",
  status: "active",
  message_count: 3,
};

type Point = {
  ago: number;
  pressure: "normal" | "elevated" | "critical";
  swapUsedBytes?: number;
  swapInBytes?: number;
};

const GIB = 1024 ** 3;

function historyOf(points: Point[], now: number) {
  return points.map((p) => ({
    at: now - p.ago,
    memoryTotal: 64 * GIB,
    memoryAvailable: 8 * GIB,
    memoryAvailableIsEstimate: true,
    pressure: p.pressure,
    load1: 1,
    logicalCpus: 8,
    ...(p.swapUsedBytes === undefined
      ? {}
      : { swapUsedBytes: p.swapUsedBytes }),
    ...(p.swapInBytes === undefined ? {} : { swapInBytes: p.swapInBytes }),
  }));
}

function world(points: Point[]) {
  const now = Date.now();
  const history = historyOf(points, now);
  const db = makeFakeDb(
    fencedSeed({
      users: [{ _id: OWNER }],
      conversations: [PARENT],
      devices: [remoteLaunchDevice(OWNER, "mac")],
      execution_daemon_boots: [ownedBootRow(OWNER, "mac")],
      machine_resources: [
        {
          user_id: OWNER,
          device_id: "mac",
          received_at: now,
          snapshot: { sample: { memoryTotal: 64 * GIB } },
          history,
        },
      ],
    }),
  );
  const scheduled: { delay: number; args: unknown }[] = [];
  const recheckFn = getFunctionName(internal.subagentFleet.recheckHeldFleet);
  const ctx = {
    db,
    scheduler: {
      runAfter: async (delay: number, fn: any, args: unknown) => {
        if (getFunctionName(fn) === recheckFn) scheduled.push({ delay, args });
        return null;
      },
    },
    auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
  };
  const spawn = (prompt: string, extra: Record<string, unknown> = {}) =>
    (createSessionFromCli as any)._handler(ctx, {
      prompt,
      agent_type: "claude_code",
      project_path: "/repo",
      git_root: "/repo",
      parent_session: PARENT.session_id,
      spawner_session: PARENT.session_id,
      subagent_caps: {},
      spawn_device_id: "mac",
      ...extra,
    });
  const starts = () =>
    db._inserted.filter((e: any) => e.table === "execution_bindings").length;
  const runJob = () => drainFleet(ctx, OWNER as any);
  const refresh = async () => {
    const [row] = await db.query("machine_resources").collect();
    await db.patch(row._id, { history: historyOf(points, Date.now()) });
  };
  return { db, ctx, spawn, starts, scheduled, runJob, refresh };
}

const SUSTAINED_CRITICAL: Point[] = [
  { ago: 150_000, pressure: "critical" },
  { ago: 90_000, pressure: "critical" },
  { ago: 30_000, pressure: "critical" },
];

const NORMAL: Point[] = [
  { ago: 150_000, pressure: "normal", swapUsedBytes: GIB, swapInBytes: 0 },
  { ago: 90_000, pressure: "normal", swapUsedBytes: GIB, swapInBytes: 0 },
  { ago: 30_000, pressure: "normal", swapUsedBytes: GIB, swapInBytes: 0 },
];

describe("the fleet memory brake", () => {
  test("sustained critical pressure holds a second worker while the first one runs", async () => {
    const w = world(SUSTAINED_CRITICAL);
    const first = await w.spawn("first");
    const second = await w.spawn("second");
    expect(first.queued).toBeUndefined();
    expect(second.queued).toBe(true);
    expect(w.starts()).toBe(1);
    const held = await w.db.get(second.conversation_id);
    expect(held.subagent_slot).toBe("queued");
    expect(typeof held.subagent_held_since).toBe("number");
    expect(w.scheduled.length).toBeGreaterThan(0);
  });

  test("a swap-in spike inside the last three minutes holds a worker at normal pressure", async () => {
    const w = world([
      { ago: 150_000, pressure: "normal", swapInBytes: 0 },
      { ago: 90_000, pressure: "normal", swapInBytes: 0 },
      { ago: 30_000, pressure: "normal", swapInBytes: GIB },
    ]);
    await w.spawn("first");
    const second = await w.spawn("second");
    expect(second.queued).toBe(true);
    expect(w.starts()).toBe(1);
  });

  test("pressure older than three minutes does not hold a worker", async () => {
    const w = world([
      { ago: 400_000, pressure: "critical", swapInBytes: 0 },
      { ago: 300_000, pressure: "critical", swapInBytes: 4 * GIB },
      { ago: 30_000, pressure: "normal", swapInBytes: 4 * GIB },
    ]);
    await w.spawn("first");
    const second = await w.spawn("second");
    expect(second.queued).toBeUndefined();
    expect(w.starts()).toBe(2);
  });

  test("normal load never holds a worker", async () => {
    const w = world(NORMAL);
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await w.spawn(`task ${i}`));
    expect(results.map((r) => r.queued)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(w.starts()).toBe(5);
  });

  test("the first worker starts under critical pressure", async () => {
    const w = world(SUSTAINED_CRITICAL);
    const first = await w.spawn("first");
    expect(first.queued).toBeUndefined();
    expect(w.starts()).toBe(1);
  });

  test("an urgent worker starts under critical pressure", async () => {
    const w = world(SUSTAINED_CRITICAL);
    await w.spawn("first");
    const urgent = await w.spawn("urgent", { urgent: true });
    expect(urgent.queued).toBeUndefined();
    expect(w.starts()).toBe(2);
  });

  test("a held worker starts once it has waited the maximum hold", async () => {
    const w = world(SUSTAINED_CRITICAL);
    await w.spawn("first");
    const second = await w.spawn("second");
    expect(second.queued).toBe(true);
    await w.db.patch(second.conversation_id, {
      subagent_held_since: Date.now() - 10 * 60_000,
    });
    const started = await drainFleet(w.ctx, OWNER as any);
    expect(started).toEqual([second.conversation_id]);
    expect(w.starts()).toBe(2);
    const row = await w.db.get(second.conversation_id);
    expect(row.subagent_slot).toBe("running");
    expect(row.subagent_held_since).toBeUndefined();
  });

  test("a session's plain spawn is marked as a background start; urgent and fleet starts are not", async () => {
    const w = world(NORMAL);
    const plain = { subagent_caps: undefined, parent_session: undefined };
    const spawned = [
      await w.spawn("plain", plain),
      await w.spawn("urgent plain", { ...plain, urgent: true }),
      await w.spawn("fleet worker"),
    ];
    const marks = [];
    for (const s of spawned)
      marks.push((await w.db.get(s.conversation_id)).start_priority ?? null);
    expect(marks).toEqual(["background", null, null]);
  });

  test("a held worker never takes a machine slot ahead of an urgent worker", async () => {
    const w = world(SUSTAINED_CRITICAL);
    const caps = { subagent_caps: { per_machine: 2 } };
    const w1 = await w.spawn("w1", caps);
    const w2 = await w.spawn("w2", caps);
    expect([w1.queued, w2.queued]).toEqual([undefined, true]);
    const w3 = await w.spawn("w3", { ...caps, urgent: true });
    expect(w3.queued).toBeUndefined();
    expect((await w.db.get(w3.conversation_id)).subagent_slot).toBe("running");
    expect((await w.db.get(w2.conversation_id)).subagent_slot).toBe("queued");
    expect(w.starts()).toBe(2);
  });

  test("a worker at its maximum hold takes a free slot ahead of a newer held worker", async () => {
    const w = world(SUSTAINED_CRITICAL);
    const caps = { subagent_caps: { per_machine: 2 } };
    await w.spawn("w1", caps);
    const w2 = await w.spawn("w2", caps);
    const w3 = await w.spawn("w3", caps);
    await w.db.patch(w3.conversation_id, {
      subagent_held_since: Date.now() - 10 * 60_000,
    });
    expect(await drainFleet(w.ctx, OWNER as any)).toEqual([w3.conversation_id]);
    expect((await w.db.get(w2.conversation_id)).subagent_slot).toBe("queued");
  });

  test("three held workers keep one recheck pending, and each recheck schedules one more", async () => {
    const w = world(SUSTAINED_CRITICAL);
    await w.spawn("first");
    await w.spawn("a");
    await w.spawn("b");
    await w.spawn("c");
    expect(w.scheduled).toHaveLength(1);
    await drainFleet(w.ctx, OWNER as any);
    expect(w.scheduled).toHaveLength(1);
    const start = Date.now();
    try {
      setSystemTime(start + 60_000);
      await w.runJob();
      expect(w.scheduled).toHaveLength(2);
      await drainFleet(w.ctx, OWNER as any);
      expect(w.scheduled).toHaveLength(2);
    } finally {
      setSystemTime();
    }
  });

  test("killing the first held worker keeps one recheck loop, and a stale recheck does not start a second", async () => {
    const w = world(SUSTAINED_CRITICAL);
    await w.spawn("first");
    const a = await w.spawn("a");
    await w.spawn("b");
    expect(w.scheduled).toHaveLength(1);
    await releaseSubagentSlot(w.ctx, await w.db.get(a.conversation_id));
    expect(w.scheduled).toHaveLength(1);
    const start = Date.now();
    try {
      setSystemTime(start + 60_000);
      await w.runJob();
      expect(w.scheduled).toHaveLength(2);
      setSystemTime(start + 61_000);
      await w.runJob();
      expect(w.scheduled).toHaveLength(2);
      setSystemTime(start + 120_000);
      await w.refresh();
      await w.runJob();
      expect(w.scheduled).toHaveLength(3);
    } finally {
      setSystemTime();
    }
  });

  test("with no worker running, a second normal worker does not take the last machine slot from an urgent one", async () => {
    const w = world(SUSTAINED_CRITICAL);
    const caps = { subagent_caps: { per_machine: 2 } };
    const at = Date.now();
    const queue = async (
      prompt: string,
      extra: Record<string, unknown> = {},
    ) => {
      const row = await w.spawn(prompt, { ...caps, ...extra });
      await w.db.patch(row.conversation_id, {
        subagent_slot: "queued",
        subagent_slot_at: at + w.db._inserted.length,
        subagent_queued_start: {
          ...(await w.db.get(row.conversation_id)).subagent_queued_start,
          agentType: "claude",
          sessionId: prompt,
          createdAt: at,
          ...extra,
        },
      });
      return row.conversation_id;
    };
    const w1 = await queue("w1");
    const w2 = await queue("w2");
    const w3 = await queue("w3", { urgent: true });
    const started = await drainFleet(w.ctx, OWNER as any);
    expect(started.sort()).toEqual([w1, w3].sort());
    expect((await w.db.get(w2)).subagent_slot).toBe("queued");
  });
});
