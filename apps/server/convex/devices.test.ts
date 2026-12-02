import { describe, expect, test } from "bun:test";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { enqueueStartSession, planConversationOwnershipClaim } from "./devices";
import { resolveOwnerDeviceView } from "./lib/ownerDevice";
import { makeFakeDb } from "./testDb";

const NOW = 1_000_000_000;
const fresh = NOW - 10_000;
const stale = NOW - DEVICE_ONLINE_MS - 1;

describe("planConversationOwnershipClaim", () => {
  test("allows unowned and same-owner claims", () => {
    expect(
      planConversationOwnershipClaim({
        claimantDeviceId: "local-a",
        now: NOW,
      }),
    ).toEqual({ won: true });

    expect(
      planConversationOwnershipClaim({
        ownerDeviceId: "local-a",
        claimantDeviceId: "local-a",
        now: NOW,
      }),
    ).toEqual({ won: true });
  });

  test("blocks stealing from a live local owner", () => {
    expect(
      planConversationOwnershipClaim({
        ownerDeviceId: "local-a",
        claimantDeviceId: "local-b",
        ownerDevice: { is_remote: false, last_seen: fresh },
        claimantDevice: { is_remote: false, last_seen: fresh },
        now: NOW,
      }),
    ).toEqual({ won: false, owner: "local-a" });
  });

  test("allows reclaim from an offline local owner or a remote owner", () => {
    expect(
      planConversationOwnershipClaim({
        ownerDeviceId: "local-a",
        claimantDeviceId: "local-b",
        ownerDevice: { is_remote: false, last_seen: stale },
        claimantDevice: { is_remote: false, last_seen: fresh },
        now: NOW,
      }),
    ).toEqual({ won: true });

    expect(
      planConversationOwnershipClaim({
        ownerDeviceId: "remote-a",
        claimantDeviceId: "local-b",
        ownerDevice: { is_remote: true, last_seen: fresh },
        claimantDevice: { is_remote: false, last_seen: fresh },
        now: NOW,
      }),
    ).toEqual({ won: true });
  });

  test("prevents a remote device from auto-claiming unless it already owns the conversation", () => {
    expect(
      planConversationOwnershipClaim({
        claimantDeviceId: "remote-a",
        claimantDevice: { is_remote: true, last_seen: fresh },
        now: NOW,
      }),
    ).toEqual({ won: false, owner: undefined });

    expect(
      planConversationOwnershipClaim({
        claimantDeviceId: "remote-a",
        claimantIsRemote: true,
        now: NOW,
      }),
    ).toEqual({ won: false, owner: undefined });

    expect(
      planConversationOwnershipClaim({
        ownerDeviceId: "local-a",
        claimantDeviceId: "remote-a",
        ownerDevice: { is_remote: false, last_seen: stale },
        claimantDevice: { is_remote: true, last_seen: fresh },
        now: NOW,
      }),
    ).toEqual({ won: false, owner: "local-a" });

    expect(
      planConversationOwnershipClaim({
        ownerDeviceId: "local-a",
        claimantDeviceId: "remote-a",
        ownerDevice: { is_remote: false, last_seen: stale },
        claimantIsRemote: true,
        now: NOW,
      }),
    ).toEqual({ won: false, owner: "local-a" });
  });
});

describe("enqueueStartSession execution-protocol gate", () => {
  const USER = "users_1" as any;
  const CONVERSATION = "conversations_1" as any;

  const conversation = (execution_protocol_state?: string) => ({
    _id: CONVERSATION,
    user_id: USER,
    project_path: "/work/project",
    ...(execution_protocol_state ? { execution_protocol_state } : {}),
  });
});

describe("enqueueStartSession codecast default model", () => {
  const USER = "users_1" as any;
  const CONVERSATION = "conversations_1" as any;

  const seed = (
    userExtra: Record<string, any>,
    convExtra: Record<string, any> = {},
  ) =>
    makeFakeDb({
      users: [{ _id: USER, ...userExtra }],
      conversations: [
        {
          _id: CONVERSATION,
          user_id: USER,
          project_path: "/work/project",
          ...convExtra,
        },
      ],
      devices: [
        { device_id: "legacy-device", user_id: USER, last_seen: Date.now() },
      ],
      daemon_commands: [],
    });

  const commandModel = (db: any) =>
    JSON.parse(db._tables.daemon_commands[0].args).model;
});

describe("enqueueStartSession Claude account token", () => {
  const USER = "users_1" as any;
  const CONVERSATION = "conversations_1" as any;
  const DEVICE = "local-1";

  const seed = (profiles: any[]) =>
    makeFakeDb({
      users: [{ _id: USER }],
      conversations: [
        {
          _id: CONVERSATION,
          user_id: USER,
          project_path: "/work/project",
          owner_device_id: DEVICE,
        },
      ],
      devices: [
        {
          _id: "device_1",
          user_id: USER,
          device_id: DEVICE,
          label: "Mac",
          last_seen: Date.now(),
          cc_session_tokens: false,
          cc_accounts: { active_email: "a@x.com", profiles },
        },
      ],
      daemon_commands: [],
    });
});

describe("resolveOwnerDeviceView", () => {
  // A session Mr Bot's account RUNS (conv.user_id) but Ashot OWNS. The device
  // row lives under the runner, so a lookup scoped to the viewer finds nothing
  // and reports the live owner as offline — which every caller reads as
  // "unowned" and proceeds past the guard.
  const RUNNER = "user-mrbot";
  const VIEWER = "user-ashot";
  const secondPartyDb = (lastSeen: number) =>
    makeFakeDb({
      devices: [
        {
          user_id: RUNNER,
          device_id: "ec2-mac",
          is_remote: true,
          last_seen: lastSeen,
        },
        {
          user_id: VIEWER,
          device_id: "laptop",
          is_remote: false,
          last_seen: fresh,
        },
      ],
    });

  test("finds the owner device under the runner, not the viewer", async () => {
    const db = secondPartyDb(fresh);
    expect(
      await resolveOwnerDeviceView(
        { db } as any,
        { user_id: RUNNER, owner_device_id: "ec2-mac" },
        NOW,
      ),
    ).toEqual({
      owner_device_id: "ec2-mac",
      owner_is_remote: true,
      owner_online: true,
    });
  });

  test("a stale owner still resolves, just offline", async () => {
    const db = secondPartyDb(stale);
    expect(
      await resolveOwnerDeviceView(
        { db } as any,
        { user_id: RUNNER, owner_device_id: "ec2-mac" },
        NOW,
      ),
    ).toEqual({
      owner_device_id: "ec2-mac",
      owner_is_remote: true,
      owner_online: false,
    });
  });

  test("an unowned conversation reports no device", async () => {
    const db = secondPartyDb(fresh);
    expect(
      await resolveOwnerDeviceView({ db } as any, { user_id: RUNNER }, NOW),
    ).toEqual({
      owner_device_id: null,
      owner_is_remote: false,
      owner_online: false,
    });
  });

  test("keeps the owner id when the device row is missing entirely", async () => {
    const db = makeFakeDb({ devices: [] });
    expect(
      await resolveOwnerDeviceView(
        { db } as any,
        { user_id: RUNNER, owner_device_id: "ec2-mac" },
        NOW,
      ),
    ).toEqual({
      owner_device_id: "ec2-mac",
      owner_is_remote: false,
      owner_online: false,
    });
  });
});

describe("enqueueStartSession cloud placement chokepoint", () => {
  const USER = "users_1" as any;
  const BOT = "users_bot" as any;
  const CONVERSATION = "conversations_1" as any;
  const host = (user = USER) => ({
    _id: `dev_host_${user}`,
    user_id: user,
    device_id: `host-${user}`,
    label: "Linux - ip-1-2-3-4",
    platform: "linux",
    is_remote: true,
    last_seen: stale,
    local_project_roots: ["/home/ubuntu/work/app"],
    cloud_host: { managed_by: "laptop", state: "stopped", at: 0 },
  });
  const laptop = (user = USER) => ({
    _id: `dev_laptop_${user}`,
    user_id: user,
    device_id: `laptop-${user}`,
    label: "mac",
    platform: "darwin",
    is_remote: false,
    last_seen: fresh,
    local_project_roots: ["/Users/me/src/app"],
  });
  const row = (over: Record<string, any> = {}) => ({
    _id: CONVERSATION,
    user_id: USER,
    session_id: "sess",
    project_path: "/Users/me/src/app",
    git_root: "/Users/me/src/app",
    owner_device_id: `laptop-${USER}`,
    ...over,
  });
  const db = (
    conv: any,
    devices = [host(), laptop()],
    users: any[] = [{ _id: USER }],
  ) =>
    makeFakeDb({ users, conversations: [conv], devices, daemon_commands: [] });
  const commands = (d: any) =>
    d._tables.daemon_commands.map((c: any) => c.command);
});

// The laptop offline→online re-issue of stranded cloud_spawns lives in
// users.daemonHeartbeat (the beat the daemon actually sends) — see
// users.cloudReissue.test.ts. registerDevice is the bare upsert.
