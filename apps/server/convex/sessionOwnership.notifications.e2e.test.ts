import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import {
  addSessionOwner,
  removeSessionOwner,
  setSessionOwner,
  setSessionOwners,
} from "./sessionOwnership";
import { performReparentSessionToDevice } from "./devices";
import { performPushFlush, summarizePushBatch } from "./pushRouter";

const ASHOT = "u".repeat(31) + "a";
const JASON = "u".repeat(31) + "j";
const SAM = "u".repeat(31) + "s";
const CONV = "c".repeat(32);

function world(ownerIds: string[] = [SAM]) {
  const db = makeFakeDb({
    users: [
      { _id: ASHOT, name: "Ashot" },
      {
        _id: JASON,
        name: "Jason",
        notifications_enabled: true,
        push_token: "push-jason",
      },
      {
        _id: SAM,
        name: "Sam",
        notifications_enabled: true,
        push_token: "push-sam",
      },
    ],
    conversations: [
      {
        _id: CONV,
        short_id: "jx7test",
        session_id: "session-test",
        user_id: JASON,
        owner_device_id: "jason-mac",
        team_id: "team",
        is_private: false,
        title: "Same-side grader eval",
        status: "active",
      },
    ],
    team_memberships: [ASHOT, JASON, SAM].map((id) => ({
      _id: `membership-${id}`,
      team_id: "team",
      user_id: id,
      visibility: "full",
    })),
    session_owners: ownerIds.map((id, i) => ({
      _id: `owner-${i}`,
      conversation_id: CONV,
      user_id: id,
      added_at: i,
    })),
    devices: [
      {
        _id: "device-jason",
        device_id: "jason-mac",
        user_id: JASON,
        label: "Jason’s MacBook",
      },
      {
        _id: "device-ashot",
        device_id: "ashot-mac",
        user_id: ASHOT,
        label: "Ashot’s MacBook",
      },
    ],
    notifications: [],
    push_outbox: [],
  });
  const scheduled: any[] = [];
  const ctx: any = {
    db,
    auth: {
      getUserIdentity: async () => ({
        subject: `${ASHOT}|session`,
        tokenIdentifier: "test",
      }),
    },
    scheduler: {
      runAfter: async (_delay: number, _fn: any, args: any) => {
        scheduled.push(args);
      },
    },
  };
  return { db, ctx, scheduled, notifications: () => db._tables.notifications };
}

const invoke = (fn: any, ctx: any, args: any) =>
  fn._handler(ctx, { session_id: CONV, ...args });

describe("ownership changes notify the people affected", () => {
  test("grouped pushes summarize by kind", () => {
    const batch = summarizePushBatch(
      [1, 2].map(() => ({
        type: "needs_you",
        title: "Session assigned to you",
        body: "Ashot assigned you",
      })),
    );
    expect(batch.body).toContain("items needing you");
  });

  test("assigning another person tells the assignee once with one mobile push", async () => {
    const { ctx, db, notifications, scheduled } = world([]);
    await invoke(addSessionOwner, ctx, { owner: SAM, note: "Please review" });
    const sam = notifications().filter((n: any) => n.recipient_user_id === SAM);
    expect(sam).toHaveLength(1);
    expect(sam[0].type).toBe("needs_you");
    expect(sam[0].actor_user_id).toBe(ASHOT);
    expect(sam[0].message).toContain("Ashot assigned you");
    expect(sam[0].message).toContain("Please review");
    expect(notifications()).toHaveLength(1);
    await performPushFlush(ctx, SAM);
    const pushes = scheduled.filter((s) => s.push_token);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].push_token).toBe("push-sam");
    expect(pushes[0].data.conversationId).toBe(CONV);
    await invoke(addSessionOwner, ctx, { owner: SAM });
    expect(notifications()).toHaveLength(1);
  });

  test("setSessionOwners and setSessionOwner notify only newly added owners", async () => {
    const { ctx, notifications } = world([JASON]);
    await invoke(setSessionOwners, ctx, { owners: [SAM] });
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0].recipient_user_id).toBe(SAM);
    await invoke(setSessionOwner, ctx, { owner: ASHOT });
    expect(notifications()).toHaveLength(1);
  });

  test("removing an owner sends no notification", async () => {
    const { ctx, notifications } = world([SAM, ASHOT]);
    await invoke(removeSessionOwner, ctx, { owner: SAM });
    expect(notifications()).toHaveLength(0);
  });

  test("notification preferences are honored", async () => {
    const { ctx, db, notifications } = world([]);
    db._tables.users.find((u: any) => u._id === SAM).notification_preferences =
      { needs_you: false };
    await invoke(addSessionOwner, ctx, { owner: SAM });
    expect(notifications()).toHaveLength(0);
    expect(db._tables.push_outbox).toHaveLength(0);
  });

  test("a share-link viewer cannot claim or generate assignment notifications", async () => {
    const { ctx, db, notifications } = world([]);
    db._tables.conversations[0].is_private = true;
    db._tables.conversations[0].share_token = "shared";
    db._tables.share_redemptions = [
      {
        _id: "redemption",
        conversation_id: CONV,
        user_id: ASHOT,
        share_token: "shared",
      },
    ];
    await expect(invoke(addSessionOwner, ctx, {})).rejects.toThrow(
      /No session found/,
    );
    expect(notifications()).toHaveLength(0);
    expect(db._tables.session_owners).toHaveLength(0);
  });

  test("taking over execution notifies session owners with needs_you", async () => {
    const { ctx, db, notifications } = world([ASHOT, SAM, JASON]);
    await performReparentSessionToDevice(ctx, ASHOT as any, {
      session_id: CONV,
      device_id: "ashot-mac",
    });
    const rows = notifications();
    expect(rows).toHaveLength(2);
    expect(rows.map((n: any) => n.recipient_user_id).sort()).toEqual(
      [JASON, SAM].sort(),
    );
    for (const row of rows) {
      expect(row.type).toBe("needs_you");
      expect(row.actor_user_id).toBe(ASHOT);
      expect(row.message).toContain("took over execution");
    }
    expect(db._tables.conversations[0].user_id).toBe(ASHOT);
    expect(db._tables.session_owners).toHaveLength(3);
  });
});
