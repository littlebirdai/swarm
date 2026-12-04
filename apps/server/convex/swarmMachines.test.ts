import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";
import { insertDevice } from "../test-helpers/device.testkit";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import type { Id } from "./_generated/dataModel";
import { dispatch } from "./dispatch";
import { makeFakeDb } from "./testDb";
import { bindDevice, swarmMachineUserData, startHeld } from "./swarmMachines";
import { sha256Hex } from "./lib/awsSigV4";
import {
  claimCloudWake,
  performCloudWake,
  requestRemoteWake,
} from "./cloudWake";
import { DEVICE_ONLINE_MS } from "./deviceRouting";

const ME = "users_me" as Id<"users">;
const keys = [
  "SWARM_MACHINES_USERS",
  "SWARM_MACHINES_AWS_ACCESS_KEY_ID",
  "SWARM_MACHINES_AWS_SECRET_ACCESS_KEY",
  "SWARM_CLOUD_WAKE_HOSTS",
];
let saved: Array<string | undefined>;
beforeEach(() => {
  saved = keys.map((k) => process.env[k]);
  keys.forEach((k) => delete process.env[k]);
  process.env.SWARM_MACHINES_USERS = ME;
});
afterEach(() =>
  keys.forEach((k, i) =>
    saved[i] === undefined
      ? delete process.env[k]
      : (process.env[k] = saved[i]),
  ),
);

function setup(extra: Record<string, any[]> = {}) {
  const db = makeFakeDb(
    fencedSeed({
      rate_limits: [],
      directory_team_mappings: [],
      conversations: [],
      daemon_commands: [],
      local_view_heads: [],
      docs: [],
      plans: [],
      tasks: [],
      session_owners: [],
      pending_messages: [],
      swarm_machines: [],
      devices: [],
      users: [{ _id: ME }],
      team_memberships: [],
      ...extra,
    }),
  );
  const scheduled: Array<{ fn: string; args: any }> = [];
  const scheduler = {
    runAfter: async (_d: number, fn: any, args: any) => {
      scheduled.push({ fn: getFunctionName(fn), args });
    },
  };
  const ctx = {
    auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) },
    db,
    scheduler,
  };
  const create = (args: Record<string, unknown> = {}) =>
    (dispatch as any)._handler(ctx, {
      action: "createSession",
      args: [
        {
          session_id: "stub-1",
          agent_type: "swarm",
          first_message: "hello",
          first_message_client_id: "c1",
          ...args,
        },
      ],
    });
  return { db, ctx, scheduled, create };
}

describe("Cast on a swarm machine", () => {
  test("a person not enabled keeps the hosted engine", async () => {
    process.env.SWARM_MACHINES_USERS = "someone_else";
    const { db, create } = setup({
      assistant_turns: [],
      wallets: [],
      wallet_ledger: [],
    });
    try {
      await create();
    } catch {}
    expect(db._tables.swarm_machines).toEqual([]);
    expect(
      db._tables.conversations.every((c: any) => c.agent_type !== "pi"),
    ).toBe(true);
  });
});

describe("waking a swarm machine", () => {
  const machineRow = {
    _id: "cm1",
    user_id: ME,
    region: "us-west-2",
    status: "ready",
    device_id: "machine-1",
    instance_id: "i-0123456789abcdef0",
    held_conversation_ids: [],
    launch_attempts: 1,
    created_at: 0,
    updated_at: 0,
  };
  const asleep = () => ({
    _id: "d1",
    user_id: ME,
    device_id: "machine-1",
    platform: "linux",
    is_remote: true,
    last_seen: Date.now() - DEVICE_ONLINE_MS * 3,
  });

  test("queued work on an asleep machine schedules a server wake", async () => {
    const { ctx, scheduled } = setup({
      swarm_machines: [machineRow],
      devices: [asleep()],
    });
    expect(
      await requestRemoteWake(ctx, {
        user_id: ME,
        owner_device_id: "machine-1",
      }),
    ).toBe(true);
    expect(scheduled.map((s) => s.fn)).toContain("cloudWake:wake");
  });

  test("the wake uses the swarm keys and refuses when the running cap is full", async () => {
    process.env.SWARM_MACHINES_AWS_ACCESS_KEY_ID = "AKIATEST";
    process.env.SWARM_MACHINES_AWS_SECRET_ACCESS_KEY = "secret";
    const { ctx } = setup({
      swarm_machines: [machineRow],
      devices: [asleep()],
    });
    await requestRemoteWake(ctx, { user_id: ME, owner_device_id: "machine-1" });
    const device = ctx.db._tables.devices[0];
    await ctx.db.patch(device._id, {
      cloud_wake: { ...device.cloud_wake, next_attempt_at: 0 },
    });
    const args = {
      ownerUserId: ME,
      deviceId: "machine-1",
      requestAt: device.wake_requested_at,
    };
    const runCtx = {
      runMutation: async (ref: any, a: any) =>
        getFunctionName(ref).endsWith(":claim") ? claimCloudWake(ctx, a) : null,
    };
    let started: any = null;
    const full = await performCloudWake(
      runCtx,
      args,
      (async (host: any, creds: any) => {
        started = { host, creds };
        return { status: "starting" };
      }) as any,
      async () => false,
    );
    expect(full).toMatchObject({
      claimed: true,
      error: "InsufficientInstanceCapacity",
      retryable: true,
    });
    expect(started).toBeNull();
  });
});

test("first-boot script refuses values that could break out of it", () => {
  expect(() =>
    swarmMachineUserData({
      site: "https://x.example",
      proxyKey: "castm_ab'; rm -rf /",
      setupToken: "t",
    }),
  ).toThrow();
  const script = swarmMachineUserData({
    site: "https://convex.swarm.littlebird.ai",
    proxyKey: "castm_abc",
    setupToken: "tok_123",
  });
  expect(script).toContain(
    "https://convex.swarm.littlebird.ai/cli/swarm/anthropic",
  );
  expect(script).toContain("swarm login tok_123");
});
