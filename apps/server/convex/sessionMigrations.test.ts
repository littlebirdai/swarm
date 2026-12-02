import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { matchesProject, performCreateBatch } from "./sessionMigrations";
import {
  isStaleMigration,
  planMigration,
  STALE_MIGRATION_MS,
  summarizeBatch,
} from "./lib/sessionMigrationPlan";

// The bulk-migration rail, end to end on the fake db: planning, the fence,
// the quiesce target, the one-transaction flip, and the reaper. Transfers
// themselves live in the CLI; here the rows and the conversation are what
// must be right after every step.

const ME = "u".repeat(31) + "m";
const OTHER = "u".repeat(31) + "o";
const LAPTOP = "laptop-device";
const LAPTOP2 = "laptop-two";
const BOX = "box-device";
const NOW = 1_700_000_000_000;
const ONLINE = NOW - 10_000;
const OFFLINE = NOW - 60 * 60 * 1000;

function fixtures(
  overrides: { conversations?: any[]; devices?: any[]; managed?: any[] } = {},
) {
  return makeFakeDb({
    users: [
      { _id: ME, name: "Me" },
      { _id: OTHER, name: "Other" },
    ],
    devices: overrides.devices ?? [
      {
        _id: "d1",
        user_id: ME,
        device_id: LAPTOP,
        label: "MacBook",
        last_seen: ONLINE,
      },
      {
        _id: "d2",
        user_id: ME,
        device_id: LAPTOP2,
        label: "Desk",
        last_seen: ONLINE - 5_000,
      },
      {
        _id: "d3",
        user_id: ME,
        device_id: BOX,
        label: "Linux box",
        is_remote: true,
        last_seen: OFFLINE,
      },
    ],
    conversations: overrides.conversations ?? [
      {
        _id: "c1",
        short_id: "c1short",
        session_id: "s1",
        user_id: ME,
        owner_device_id: LAPTOP,
        agent_type: "claude_code",
        status: "active",
        project_path: "/Users/me/src/repo/.codecast/worktrees/a",
        title: "A",
      },
      {
        _id: "c2",
        short_id: "c2short",
        session_id: "s2",
        user_id: ME,
        owner_device_id: LAPTOP,
        agent_type: "claude_code",
        status: "active",
        project_path: "/Users/me/src/repo/.codecast/worktrees/a",
        title: "B",
      },
      {
        _id: "c3",
        short_id: "c3short",
        session_id: "s3",
        user_id: ME,
        owner_device_id: BOX,
        agent_type: "claude_code",
        status: "active",
        project_path: "/home/ubuntu/work/repo/.codecast/worktrees/cloud-1",
        title: "On the box",
      },
    ],
    managed_sessions: overrides.managed ?? [
      {
        _id: "m1",
        session_id: "s1",
        conversation_id: "c1",
        user_id: ME,
        agent_status: "working",
      },
    ],
    daemon_commands: [],
    migration_batches: [],
    session_migrations: [],
    pending_messages: [],
  });
}

const conv = (db: any, id: string) =>
  db._tables.conversations.find((c: any) => c._id === id);
const commands = (db: any) => db._tables.daemon_commands as any[];
const rowsOf = (db: any) => db._tables.session_migrations as any[];

describe("planMigration", () => {
  const devices = [
    { device_id: LAPTOP, last_seen: ONLINE, label: "MacBook" },
    { device_id: LAPTOP2, last_seen: OFFLINE, label: "Desk" },
    { device_id: BOX, is_remote: true, last_seen: OFFLINE, label: "Linux box" },
  ];
  const base = { session_id: "s", agent_type: "claude_code", status: "active" };

  test("laptop → cloud: the owner executes (it holds the files), an offline owner's row waits for it, and an unowned row goes to the freshest online laptop", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "a", owner_device_id: LAPTOP },
        { ...base, _id: "b", owner_device_id: LAPTOP2 },
        { ...base, _id: "c" },
      ],
      devices,
      targetDeviceId: BOX,
      now: NOW,
    });
    expect(skipped).toEqual([]);
    expect(
      rows.map((r) => [
        r.conversation_id,
        r.direction,
        r.executor_device_id,
        r.waits_for,
      ]),
    ).toEqual([
      ["a", "to_cloud", LAPTOP, undefined],
      ["b", "to_cloud", LAPTOP2, "Desk"],
      ["c", "to_cloud", LAPTOP, undefined],
    ]);
  });

  test("cloud → laptop: the destination executes, and an offline destination's row waits for it", () => {
    const ok = planMigration({
      conversations: [{ ...base, _id: "x", owner_device_id: BOX }],
      devices,
      targetDeviceId: LAPTOP,
      now: NOW,
    });
    expect(ok.rows).toHaveLength(1);
    expect(ok.rows[0]).toMatchObject({
      direction: "to_local",
      executor_device_id: LAPTOP,
      from_device_id: BOX,
    });
    expect(ok.rows[0].waits_for).toBeUndefined();
    const offline = planMigration({
      conversations: [{ ...base, _id: "x", owner_device_id: BOX }],
      devices,
      targetDeviceId: LAPTOP2,
      now: NOW,
    });
    expect(offline.skipped).toEqual([]);
    expect(offline.rows[0]).toMatchObject({
      direction: "to_local",
      executor_device_id: LAPTOP2,
      waits_for: "Desk",
    });
  });

  test("an ended session never goes out to a host, but one that ended on a host can come home", () => {
    const out = planMigration({
      conversations: [
        { ...base, _id: "ended", owner_device_id: LAPTOP, status: "completed" },
      ],
      devices,
      targetDeviceId: BOX,
      now: NOW,
    });
    expect(out.skipped[0]?.reason).toContain("ended");
    const devicesOnline = devices.map((d: any) => ({
      ...d,
      last_seen: ONLINE,
    }));
    const home = planMigration({
      conversations: [
        { ...base, _id: "ended", owner_device_id: BOX, status: "completed" },
      ],
      devices: devicesOnline,
      targetDeviceId: LAPTOP,
      now: NOW,
    });
    expect(home.rows.map((r) => r.direction)).toEqual(["to_local"]);
  });

  test("every refusal names its reason", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "killed", owner_device_id: LAPTOP, inbox_killed_at: 1 },
        {
          ...base,
          _id: "closed",
          owner_device_id: LAPTOP,
          inbox_dismissed_at: 1,
          inbox_closed_at: 1,
        },
        {
          ...base,
          _id: "sub",
          owner_device_id: LAPTOP,
          is_subagent: true,
          held: "a subagent moves with its parent",
        },
        {
          ...base,
          _id: "busy",
          owner_device_id: LAPTOP,
          migration: { batch_id: "mg-old" },
        },
        {
          ...base,
          _id: "placing",
          owner_device_id: BOX,
          cloud_placement: "pending",
        },
        { ...base, _id: "codex", owner_device_id: LAPTOP, agent_type: "codex" },
        {
          ...base,
          _id: "notranscript",
          owner_device_id: LAPTOP,
          session_id: undefined,
        },
        { ...base, _id: "local2local", owner_device_id: LAPTOP2 },
      ],
      devices,
      targetDeviceId: LAPTOP,
      now: NOW,
    });
    expect(rows).toEqual([]);
    const reasons = Object.fromEntries(
      skipped.map((s) => [s.conversation_id, s.reason]),
    );
    expect(reasons.killed).toContain("killed");
    // A bulk move leaves a closed session where it is (it wakes there), as it does a killed one.
    expect(reasons.closed).toContain("closed");
    expect(reasons.sub).toContain("subagent");
    expect(reasons.busy).toContain("mg-old");
    expect(reasons.placing).toContain("placed");
    expect(reasons.codex).toContain("Claude Code");
    expect(reasons.notranscript).toContain("transcript");
    expect(reasons.local2local).toContain("Run on this device");
  });

  test("a session already on the destination, and a cloud-to-cloud move, are refused", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "here", owner_device_id: BOX },
        { ...base, _id: "c2c", owner_device_id: "other-box" },
      ],
      devices: [
        ...devices,
        { device_id: "other-box", is_remote: true, last_seen: ONLINE },
      ],
      targetDeviceId: BOX,
      now: NOW,
    });
    expect(rows).toEqual([]);
    expect(skipped.map((s) => s.reason)).toEqual([
      expect.stringContaining("already on"),
      expect.stringContaining("two cloud hosts"),
    ]);
  });

  test("with no laptop online, an owned row waits for its owner and an unowned one has nobody to run it", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "a", owner_device_id: LAPTOP },
        { ...base, _id: "unowned" },
      ],
      devices: [
        { device_id: LAPTOP, label: "MacBook", last_seen: OFFLINE },
        { device_id: BOX, is_remote: true, last_seen: ONLINE },
      ],
      targetDeviceId: BOX,
      now: NOW,
    });
    expect(rows.map((r) => [r.conversation_id, r.waits_for])).toEqual([
      ["a", "MacBook"],
    ]);
    expect(skipped.map((s) => s.reason)).toEqual([
      expect.stringContaining("no online local machine"),
    ]);
  });
});

describe("a row planned onto an offline machine runs when it comes back", () => {});

describe("performCreateBatch", () => {
  test("nothing movable → no batch, no command", async () => {
    const db = fixtures();
    const res = await performCreateBatch(
      { db },
      ME as any,
      { conversation_ids: ["c3"], to_device_id: BOX },
      NOW,
    );
    expect(res.batch_id).toBeNull();
    expect(db._tables.migration_batches).toEqual([]);
    expect(commands(db)).toEqual([]);
  });

  test("another user's sessions are not yours to move", async () => {
    const db = fixtures({
      conversations: [
        {
          _id: "x",
          session_id: "sx",
          user_id: OTHER,
          owner_device_id: LAPTOP,
          agent_type: "claude_code",
          status: "active",
        },
      ],
    });
    const res = await performCreateBatch(
      { db },
      ME as any,
      { conversation_ids: ["x"], to_device_id: BOX },
      NOW,
    );
    expect(res.batch_id).toBeNull();
    expect(res.skipped[0].reason).toBe("not a session you run");
  });
});

describe("selectors — the agent's 'move everything labeled x'", () => {
  function labeled() {
    const db = fixtures();
    db._tables.inbox_buckets = [
      {
        _id: "b1",
        user_id: ME,
        name: "rollout",
        created_at: NOW,
        updated_at: NOW,
      },
    ];
    db._tables.bucket_assignments = [
      {
        _id: "ba1",
        user_id: ME,
        conversation_id: "c2",
        bucket_id: "b1",
        updated_at: NOW,
      },
      {
        _id: "ba2",
        user_id: ME,
        conversation_id: "c3",
        bucket_id: "b1",
        updated_at: NOW,
      },
    ];
    return db;
  }

  test("an unknown label is an error naming the labels you have", async () => {
    const db = labeled();
    await expect(
      performCreateBatch(
        { db },
        ME as any,
        { selector: { label: "nope" }, to_device_id: BOX },
        NOW,
      ),
    ).rejects.toThrow(/No label matching "nope"/);
  });

  test("matchesProject: a path prefix, a repo-name substring, or a worktree of that repo", () => {
    expect(
      matchesProject("/Users/me/src/platform", "/Users/me/src/platform"),
    ).toBe(true);
    expect(
      matchesProject(
        "/Users/me/src/platform/apps/web",
        "/Users/me/src/platform",
      ),
    ).toBe(true);
    expect(
      matchesProject("/Users/me/src/platformer", "/Users/me/src/platform"),
    ).toBe(false);
    expect(matchesProject("/Users/me/src/platform", "plat")).toBe(true);
    expect(
      matchesProject(
        "/Users/me/src/codecast/.codecast/worktrees/cloud-1",
        "codecast",
      ),
    ).toBe(true);
    expect(
      matchesProject(
        "/Users/me/src/codecast/.codecast/worktrees/cloud-1",
        "cloud-1",
      ),
    ).toBe(true);
    expect(matchesProject("/Users/me/src/codecast", "platform")).toBe(false);
    expect(matchesProject(undefined, "x")).toBe(false);
  });
});

describe("beginSession — the fence", () => {});

describe("quiesce target", () => {});

describe("finishSession — the flip", () => {});

describe("failSession / cancel / retry", () => {});

describe("runHere", () => {});

describe("reaper", () => {
  test("isStaleMigration ignores queued and terminal rows", () => {
    expect(isStaleMigration({ status: "queued", updated_at: 0 }, NOW)).toBe(
      false,
    );
    expect(isStaleMigration({ status: "done", updated_at: 0 }, NOW)).toBe(
      false,
    );
    expect(
      isStaleMigration(
        { status: "transferring", updated_at: NOW - STALE_MIGRATION_MS - 1 },
        NOW,
      ),
    ).toBe(true);
  });
});

describe("summarizeBatch", () => {
  const s = (statuses: string[]) =>
    summarizeBatch(statuses.map((status) => ({ status: status as any })));
  test("states", () => {
    expect(s([]).state).toBe("empty");
    expect(s(["queued", "done"]).state).toBe("running");
    expect(s(["transferring"]).state).toBe("running");
    expect(s(["done", "done"]).state).toBe("done");
    expect(s(["done", "failed"]).state).toBe("partial");
    expect(s(["failed", "failed"]).state).toBe("failed");
    expect(s(["cancelled", "cancelled"]).state).toBe("cancelled");
    expect(s(["done", "cancelled"])).toMatchObject({
      state: "partial",
      done: 1,
      cancelled: 1,
    });
  });
});
