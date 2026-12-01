import { remoteLaunchDevice } from "../test-helpers/execution-boot.testkit";
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import { drainFleet } from "./subagentFleet";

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

function world(points: Point[]) {
  const now = Date.now();
  const history = points.map((p) => ({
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
  const db = makeFakeDb({
    users: [{ _id: OWNER }],
    conversations: [PARENT],
    devices: [remoteLaunchDevice(OWNER, "mac")],
    machine_resources: [
      {
        user_id: OWNER,
        device_id: "mac",
        received_at: now,
        snapshot: { sample: { memoryTotal: 64 * GIB } },
        history,
      },
    ],
  });
  const scheduled: { delay: number; args: unknown }[] = [];
  const ctx = {
    db,
    scheduler: {
      runAfter: async (delay: number, _fn: unknown, args: unknown) => {
        scheduled.push({ delay, args });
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
    db._inserted.filter(
      (e: any) =>
        e.table === "daemon_commands" && e.doc.command === "start_session",
    ).length;
  return { db, ctx, spawn, starts, scheduled };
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

  test("a session's plain spawn asks the machine for a background start; urgent and fleet starts do not", async () => {
    const w = world(NORMAL);
    const plain = { subagent_caps: undefined, parent_session: undefined };
    await w.spawn("plain", plain);
    await w.spawn("urgent plain", { ...plain, urgent: true });
    await w.spawn("fleet worker");
    const priorities = w.db._inserted
      .filter(
        (e: any) =>
          e.table === "daemon_commands" && e.doc.command === "start_session",
      )
      .map((e: any) => JSON.parse(e.doc.args).start_priority ?? null);
    expect(priorities).toEqual(["background", null, null]);
  });
});
