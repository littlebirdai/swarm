import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";
import {
  ownedBootRow,
  remoteLaunchDevice,
} from "../test-helpers/execution-boot.testkit";
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import {
  nestParentIdOf,
  isSubagentConversation,
  isAgentTeamWorker,
} from "./ccAccountsShared";
import { rollupParentIdOf } from "@codecast/inbox/inboxMembership";

const OWNER = "spawn-owner";
const PARENT = {
  _id: "parent-conversation",
  user_id: OWNER,
  session_id: "parent-uuid",
  short_id: "parent-",
  owner_device_id: "nesting-machine",
};
const FOREIGN = {
  _id: "foreign-conversation",
  user_id: "someone-else",
  session_id: "foreign-uuid",
};

async function spawn(args: Record<string, unknown>) {
  const db = makeFakeDb(
    fencedSeed({
      devices: [remoteLaunchDevice(OWNER, "nesting-machine")],
      execution_daemon_boots: [ownedBootRow(OWNER, "nesting-machine")],
      users: [{ _id: OWNER }],
      conversations: [PARENT, FOREIGN],
      managed_sessions: [
        {
          _id: "managed-codex",
          user_id: OWNER,
          session_id: "codex-uuid",
          conversation_id: PARENT._id,
        },
      ],
    }),
  );
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
  };
  const result = await (createSessionFromCli as any)._handler(ctx, {
    agent_type: "codex",
    project_path: "/repo",
    ...args,
  });
  return { db, result, row: await db.get(result.conversation_id) };
}

describe("plain spawn origin", () => {
  test.each([PARENT.session_id, PARENT.short_id, PARENT._id, "codex-uuid"])(
    "persists caller %s without nesting",
    async (spawner_session) => {
      const { row, result, db } = await spawn({ spawner_session });
      expect(row.spawned_by_conversation_id).toBe(PARENT._id);
      expect(isSubagentConversation(row)).toBe(false);
      expect(nestParentIdOf(row)).toBeNull();
      expect(rollupParentIdOf(row)).toBeNull();
      expect(result.parent_short_id).toBeUndefined();
      expect(
        db._inserted.some((entry: any) => entry.table === "execution_bindings"),
      ).toBe(true);
    },
  );

  test.each([undefined, "unknown-session", FOREIGN.session_id])(
    "does not invent an origin for %s",
    async (spawner_session) => {
      const { row } = await spawn({ spawner_session });
      expect(row.spawned_by_conversation_id).toBeUndefined();
      expect(nestParentIdOf(row)).toBeNull();
    },
  );

  test("explicit subagent parent still owns nesting", async () => {
    const { row } = await spawn({
      spawner_session: "codex-uuid",
      parent_session: PARENT.session_id,
    });
    expect(row.spawned_by_conversation_id).toBe(PARENT._id);
    expect(isSubagentConversation(row)).toBe(true);
    expect(nestParentIdOf(row)).toBe(PARENT._id);
    expect(rollupParentIdOf(row)).toBe(PARENT._id);
  });

  test("a spawned session leading its own team stays independent", async () => {
    const { row } = await spawn({ spawner_session: PARENT.session_id });
    const lead = {
      ...row,
      agent_team_name: "worker-team",
      agent_name: "team-lead",
    };
    expect(isAgentTeamWorker(lead)).toBe(false);
    expect(nestParentIdOf(lead)).toBeNull();
    expect(rollupParentIdOf(lead)).toBeNull();
    const teammate = { ...lead, agent_name: "reviewer" };
    expect(isAgentTeamWorker(teammate)).toBe(true);
    expect(nestParentIdOf(teammate)).toBe(PARENT._id);
    expect(rollupParentIdOf(teammate)).toBe(PARENT._id);
  });

  test("isAgentTeamWorker does not need the lead link", () => {
    expect(
      isAgentTeamWorker({ agent_team_name: "t", agent_name: "reviewer" }),
    ).toBe(true);
    expect(
      isAgentTeamWorker({ agent_team_name: "t", agent_name: "team-lead" }),
    ).toBe(false);
    expect(isAgentTeamWorker({})).toBe(false);
  });
});

describe("a shared cloud park from the CLI", () => {
  const park = async (devices: any[], cloud_device_id = "box") => {
    const db = makeFakeDb(
      fencedSeed({
        users: [{ _id: OWNER }],
        conversations: [],
        devices,
      }),
    );
    const ctx = {
      db,
      auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
    };
    const result = await (createSessionFromCli as any)._handler(ctx, {
      agent_type: "codex",
      project_path: "/home/ubuntu/work/codecast",
      cloud_workspace: "shared",
      cloud_device_id,
      cloud_checkout_path: "/home/ubuntu/work/codecast",
    });
    return await db.get(result.conversation_id);
  };
  const host = {
    _id: "dev_box",
    user_id: OWNER,
    device_id: "box",
    is_remote: true,
    platform: "linux",
    last_seen: Date.now(),
  };

  test("the row parks on the caller's own cloud host", async () => {
    expect(await park([host])).toMatchObject({
      owner_device_id: host.device_id,
      cloud_workspace: "shared",
      cloud_placement: "pending",
      cloud_checkout_path: "/home/ubuntu/work/codecast",
    });
  });

  test("a device that is not the caller's wake-on-use host is refused, so no row claims the checkout", async () => {
    // Somebody else's host, a laptop of the caller's, and an id of nothing.
    await expect(park([{ ...host, user_id: "someone-else" }])).rejects.toThrow(
      "Not a cloud host you own",
    );
    await expect(park([{ ...host, is_remote: false }])).rejects.toThrow(
      "Not a cloud host you own",
    );
    await expect(park([host], "not-a-device")).rejects.toThrow(
      "Not a cloud host you own",
    );
  });
});

describe("a handoff starts on the source's machine", () => {
  test("even when another online machine claims the same path", async () => {
    const now = Date.now();
    const path = "/home/ubuntu/src/union-mobile";
    const db = makeFakeDb(
      fencedSeed({
        users: [{ _id: OWNER }],
        conversations: [
          { ...PARENT, project_path: path, owner_device_id: "source-box" },
        ],
        devices: [
          {
            _id: "d1",
            user_id: OWNER,
            device_id: "source-box",
            is_remote: true,
            platform: "linux",
            last_seen: now - 10 * 60_000,
            local_project_roots: [path],
          },
          {
            _id: "d2",
            user_id: OWNER,
            device_id: "other-vm",
            platform: "linux",
            last_seen: now,
            local_project_roots: ["/home/ubuntu/src"],
          },
        ],
        execution_daemon_boots: [
          ownedBootRow(OWNER, "source-box"),
          ownedBootRow(OWNER, "other-vm"),
        ],
      }),
    );
    const ctx = {
      db,
      scheduler: { runAfter: async () => {} },
      auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
    };
    const result = await (createSessionFromCli as any)._handler(ctx, {
      agent_type: "claude_code",
      prompt: "continue",
      project_path: path,
      spawner_session: PARENT._id,
      handoff_from_session: PARENT._id,
    });
    const child = await db.get(result.conversation_id);
    const start = db._inserted.find(
      (e: any) => e.table === "execution_bindings",
    )?.doc;
    expect(child.owner_device_id).toBe("source-box");
    expect(start?.owner_device_id).toBe("source-box");
  });
});

describe("who a session's spawn brief is from", () => {
  const TEAMMATE = "teammate";
  const briefSender = async (spawner: Record<string, unknown>) => {
    const db = makeFakeDb(
      fencedSeed({
        users: [{ _id: OWNER }, { _id: TEAMMATE }],
        conversations: [{ ...PARENT, ...spawner }, FOREIGN],
        devices: [remoteLaunchDevice(OWNER, "nesting-machine")],
        execution_daemon_boots: [ownedBootRow(OWNER, "nesting-machine")],
      }),
    );
    const ctx = {
      db,
      auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) },
    };
    await (createSessionFromCli as any)._handler(ctx, {
      agent_type: "codex",
      spawner_session: spawner._id ?? PARENT.session_id,
      project_path: "/repo",
      prompt: "Investigate this for me",
    });
    const brief = db._inserted.find(
      (entry: any) => entry.table === "pending_messages",
    );
    return (
      brief?.doc?.from_user_id ??
      (await db.query("pending_messages").collect())[0]?.from_user_id
    );
  };

  test("a teammate's send started the spawner's turn: the brief is theirs, not the runner's", async () => {
    expect(
      await briefSender({ last_turn_origin: "person", last_turn_by: TEAMMATE }),
    ).toBe(TEAMMATE);
  });

  test("the runner's own turn or a machine turn keeps the caller", async () => {
    expect(
      await briefSender({ last_turn_origin: "person", last_turn_by: OWNER }),
    ).toBe(OWNER);
    expect(
      await briefSender({
        last_turn_origin: "machine",
        last_turn_by: TEAMMATE,
      }),
    ).toBe(OWNER);
    expect(await briefSender({})).toBe(OWNER);
  });
});
